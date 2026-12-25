import { canonicalJson, sha256Hex } from "@oa/provision";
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

export const MIGRATE_TOPOLOGY_PATH_RE =
  /^\/api\/v1\/installs\/([^/%]+)\/topology$/;
export const MIGRATE_TOOL = "migrate_install_topology";
const action = "install.migrate_topology";
const bodySchema = z
  .object({
    target: z.enum(["shared", "dedicated"]),
    confirmSlug: z.string(),
    reason: z.string().trim().min(8).max(500),
    requestId: z.string().regex(REQUEST_ID_RE),
    allowDirectoryReset: z.boolean().optional(),
  })
  .strict();
export const MigrateTopologyInput = bodySchema.extend({
  id: z.string().regex(INSTALL_ID_RE),
});

export async function migrateTopology(
  env: Env,
  p: Principal,
  id: unknown,
  body: unknown,
  surface: Surface,
) {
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
    const { target, requestId, reason, confirmSlug, allowDirectoryReset } =
      parsed.data;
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
    // Both directions need a live dedicated namespace for the transfer.
    if (env.SHARED_ONLY === "1")
      throw new ApiError("invalid_state", "Dedicated hosting is disabled");
    if (row.active_job_id) throw new ApiError("job_in_progress");
    if (
      row.state !== "active" ||
      row.install_state !== "active" ||
      row.test_hooks !== 0 ||
      row.topology === target ||
      row.serving_mode !== "serving"
    )
      throw new ApiError("invalid_state");
    // #1118: Prevent topology migrations from creating a mixed fleet with a
    // shared canary. Migrating the canary itself to dedicated is allowed (it
    // prepares a dedicated canary); migrating the canary to shared requires all
    // other dedicated non-test installs to be migrated or deleted first.
    const rawCanary = env.FLEET_CANARY?.trim() ?? "";
    const canaryId = INSTALL_ID_RE.test(rawCanary) ? rawCanary : null;
    const sharedCanaryActive = async () =>
      canaryId !== null &&
      (await env.PLATFORM_DB.prepare(
        "SELECT 1 AS x FROM installs WHERE id = ?1 AND state <> 'deleted' AND topology = 'shared'",
      )
        .bind(canaryId)
        .first()) !== null;
    const otherDedicatedNonTest = async () =>
      (await env.PLATFORM_DB.prepare(
        "SELECT 1 AS x FROM installs WHERE id <> ?1 AND topology IS NOT 'shared' AND state <> 'deleted' AND COALESCE(test_hooks, 0) = 0 LIMIT 1",
      )
        .bind(installId)
        .first()) !== null;
    const sharedCanaryMismatchError = () =>
      new ApiError(
        "invalid_state",
        `Cannot migrate install to dedicated while fleet canary ${canaryId} is shared; fleet upgrades would stop (canary_topology_mismatch). Migrate ${canaryId} to dedicated or explicitly configure a dedicated canary first.`,
        {
          reason: "canary_topology_mismatch",
          canaryId,
          canaryTopology: "shared",
          recovery:
            "Keep the install shared, or migrate/configure an explicitly designated dedicated FLEET_CANARY first (never auto-select a customer install).",
        },
      );
    const canaryToSharedMismatchError = () =>
      new ApiError(
        "invalid_state",
        `Cannot migrate fleet canary ${canaryId} to shared while other dedicated non-test installs remain; fleet upgrades would stop (canary_topology_mismatch). Migrate or delete the other dedicated non-test installs first, or explicitly configure another dedicated canary.`,
        {
          reason: "canary_topology_mismatch",
          canaryId,
          canaryTopology: "dedicated",
          recovery:
            "Migrate or delete all other dedicated non-test installs before moving FLEET_CANARY to shared, or explicitly configure another dedicated canary first.",
        },
      );
    const checkDedicatedWithSharedCanary =
      target === "dedicated" && canaryId !== null && installId !== canaryId;
    const checkCanaryToSharedWithDedicated =
      target === "shared" && canaryId !== null && installId === canaryId;
    if (checkDedicatedWithSharedCanary && (await sharedCanaryActive()))
      throw sharedCanaryMismatchError();
    if (checkCanaryToSharedWithDedicated && (await otherDedicatedNonTest()))
      throw canaryToSharedMismatchError();
    return await accept(w, {
      before: [
        guard(
          env,
          `SELECT 1 FROM install_status s JOIN installs i ON i.id=s.install_id
       WHERE i.id=? AND i.slug=? AND i.topology<>? AND i.state='active' AND i.test_hooks=0
       AND s.state='active' AND s.serving_mode='serving' AND s.active_job_id IS NULL`,
          installId,
          confirmSlug,
          target,
        ),
        ...(checkDedicatedWithSharedCanary
          ? [
              guard(
                env,
                "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM installs WHERE id=? AND state<>'deleted' AND topology='shared')",
                canaryId,
              ),
            ]
          : []),
        ...(checkCanaryToSharedWithDedicated
          ? [
              guard(
                env,
                "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM installs WHERE id<>? AND topology IS NOT 'shared' AND state<>'deleted' AND COALESCE(test_hooks, 0)=0)",
                installId,
              ),
            ]
          : []),
      ],
      job: {
        kind: "update",
        installId,
        args: {
          action: `migrate_to_${target}`,
          reason,
          allowDirectoryReset: allowDirectoryReset === true,
        },
      },
      async onConflict() {
        if (checkDedicatedWithSharedCanary && (await sharedCanaryActive()))
          throw sharedCanaryMismatchError();
        if (checkCanaryToSharedWithDedicated && (await otherDedicatedNonTest()))
          throw canaryToSharedMismatchError();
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
