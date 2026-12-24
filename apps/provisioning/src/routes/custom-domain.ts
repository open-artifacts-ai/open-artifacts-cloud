import { canonicalJson, isCustomAppHost, sha256Hex } from "@oa/provision";
import { CUSTOM_DOMAIN_ACTION } from "@oa/provision/shared";
import { INSTALL_ID_RE, REQUEST_ID_RE } from "@oa/provisioning-contract";
import { z } from "zod";
import { audit } from "../audit.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import { limit } from "../limits.js";
import { loadStatus } from "../model.js";
import type { Principal } from "../principal.js";
import { accept, guard, replay } from "../services/jobs.js";
import type { Surface } from "./invoke.js";

export const CUSTOM_DOMAIN_PATH_RE =
  /^\/api\/v1\/installs\/([^/%]+)\/custom-domain$/;
export const CUSTOM_DOMAIN_API_PATH_RE =
  /^\/v1\/installs\/([^/%]+)\/custom-domain$/;
export const CUSTOM_DOMAIN_TOOL = "set_install_custom_domain";
const action = "install.set_custom_domain";

const bodySchema = z
  .object({
    customHost: z.string().nullable(),
    attachOnly: z.boolean().optional(),
    confirmSlug: z.string(),
    reason: z.string().trim().min(8).max(500),
    requestId: z.string().regex(REQUEST_ID_RE),
  })
  .strict();

export const SetCustomDomainInput = bodySchema.extend({
  id: z.string().regex(INSTALL_ID_RE),
});

export async function setCustomDomain(
  env: Env,
  p: Principal,
  id: unknown,
  body: unknown,
  surface: Surface,
) {
  if (env.CUSTOM_DOMAINS_DEPLOY !== "on")
    throw new ApiError("not_found", "custom domains are disabled");
  const rl = await limit(env, "write", p.rateKey);
  if (rl) throw new ApiError(rl.code);
  const installId =
    typeof id === "string" && INSTALL_ID_RE.test(id) ? id : undefined;
  try {
    if (
      p.kind !== "admin" &&
      !(
        p.kind === "token" &&
        p.tokenKind === "oauth" &&
        p.scopes.includes("installs:write")
      )
    )
      throw new ApiError("forbidden");
    if (!installId) throw new ApiError("not_found");
    const parsed = bodySchema.safeParse(
      typeof body === "function" ? await body() : body,
    );
    if (!parsed.success) throw new ApiError("invalid_input");
    const { customHost, attachOnly, confirmSlug, reason, requestId } =
      parsed.data;
    if (attachOnly && customHost === null)
      throw new ApiError(
        "invalid_input",
        "attachOnly requires a non-null customHost",
      );
    if (customHost !== null && !isCustomAppHost(customHost, env.OA_ENV))
      throw new ApiError(
        "invalid_input",
        "customHost is not a valid subdomain",
      );
    const w = {
      env,
      principal: p,
      surface,
      requestId,
      hash: sha256Hex(
        canonicalJson({ route: action, installId, body: parsed.data }),
      ),
    };
    const prior = await replay(w);
    if (prior) return prior;
    const row = await loadStatus(env, installId);
    if (!row) throw new ApiError("not_found");
    if (confirmSlug !== row.slug) throw new ApiError("confirm_mismatch");
    if (row.active_job_id)
      throw new ApiError("job_in_progress", "a job is running", {
        jobId: row.active_job_id,
      });
    if (
      row.state !== "active" ||
      row.install_state !== "active" ||
      row.topology !== "shared" ||
      row.test_hooks !== 0
    )
      throw new ApiError("invalid_state");
    const defaultAppHost = `${row.slug}.${env.APP_DOMAIN}`;
    const claim = await env.PLATFORM_DB.prepare(
      "SELECT host, state FROM custom_domain_claims WHERE install_id = ?1",
    )
      .bind(installId)
      .first<{ host: string; state: string }>();
    if (customHost !== null) {
      if (
        (row.app_host &&
          row.app_host !== defaultAppHost &&
          row.app_host !== customHost) ||
        (claim !== null &&
          (claim.host !== customHost || claim.state === "unbinding"))
      )
        throw new ApiError(
          "invalid_state",
          "unbind the current custom domain before attaching a new one",
        );
      const claimOwner = await env.PLATFORM_DB.prepare(
        "SELECT install_id FROM custom_domain_claims WHERE host = ?1",
      )
        .bind(customHost)
        .first<{ install_id: string }>();
      if (claimOwner && claimOwner.install_id !== installId)
        throw new ApiError(
          "slug_taken",
          "customHost is owned by another install",
        );
      const taken = await env.PLATFORM_DB.prepare(
        "SELECT install_id FROM hosts WHERE host = ?",
      )
        .bind(customHost)
        .first<{ install_id: string }>();
      if (taken && taken.install_id !== installId)
        throw new ApiError(
          "slug_taken",
          "customHost is owned by another install",
        );
      const installOwner = await env.PLATFORM_DB.prepare(
        "SELECT id FROM installs WHERE app_host = ?",
      )
        .bind(customHost)
        .first<{ id: string }>();
      if (installOwner && installOwner.id !== installId)
        throw new ApiError(
          "slug_taken",
          "customHost is owned by another install",
        );
    }
    return await accept(w, {
      before: [
        guard(
          env,
          `SELECT 1 FROM install_status s JOIN installs i ON i.id = s.install_id
           WHERE i.id = ? AND i.slug = ? AND i.topology = 'shared' AND i.state = 'active'
             AND i.test_hooks = 0 AND s.state = 'active' AND s.active_job_id IS NULL`,
          installId,
          confirmSlug,
        ),
        ...(customHost !== null
          ? [
              guard(
                env,
                `SELECT 1 WHERE NOT EXISTS (
                   SELECT 1 FROM custom_domain_claims c
                   WHERE c.install_id = ? AND (c.host != ? OR c.state = 'unbinding')
                 ) AND NOT EXISTS (
                   SELECT 1 FROM custom_domain_claims c
                   WHERE c.host = ? AND c.install_id != ?
                 ) AND NOT EXISTS (
                   SELECT 1 FROM hosts h
                   WHERE h.host = ? AND h.install_id != ?
                 ) AND NOT EXISTS (
                   SELECT 1 FROM installs i
                   WHERE i.app_host = ? AND i.id != ?
                 )`,
                installId,
                customHost,
                customHost,
                installId,
                customHost,
                installId,
                customHost,
                installId,
              ),
            ]
          : []),
      ],
      job: {
        kind: "update",
        installId,
        args: {
          action: CUSTOM_DOMAIN_ACTION,
          customHost,
          ...(attachOnly ? { attachOnly: true } : {}),
          reason,
        },
      },
      async onConflict() {
        const open = await env.PLATFORM_DB.prepare(
          "SELECT id FROM jobs WHERE install_id = ? AND status IN ('queued', 'running') LIMIT 1",
        )
          .bind(installId)
          .first<{ id: string }>();
        if (open)
          throw new ApiError("job_in_progress", "a job is running", {
            jobId: open.id,
          });
        throw new ApiError("invalid_state");
      },
    });
  } catch (e) {
    await audit(env, {
      action: "job.refused",
      detail: { action },
      actor: p,
      installId,
      surface,
      outcome: "refused",
      code: e instanceof ApiError ? e.code : "internal",
      ip: surface.kind === "http" ? surface.client.ip : undefined,
    });
    throw e;
  }
}
