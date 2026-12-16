import { canonicalJson, sha256Hex } from "@oa/provision";
import {
  MAX_SELFTEST_REVOKE_TOKENS,
  SELFTEST_LABEL_RE,
  SELFTEST_REVOKE_ACTION,
  SELFTEST_TOKEN_ID_RE,
  SELFTEST_USER_ID_RE,
} from "@oa/provision/shared";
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
import { PURGE_REAUTH_MS } from "./writes.js";

export const REVOKE_SELFTEST_TOKENS_PATH_RE =
  /^\/api\/v1\/installs\/([^/%]+)\/revoke-selftest-tokens$/;
export const REVOKE_SELFTEST_TOKENS_TOOL = "revoke_abandoned_selftest_tokens";
const action = "install.revoke_selftest_tokens";

const tokenTargetSchema = z
  .object({
    id: z.string().regex(SELFTEST_TOKEN_ID_RE),
    userId: z.string().regex(SELFTEST_USER_ID_RE),
    label: z.string().regex(SELFTEST_LABEL_RE),
    createdAt: z.number().int().positive().safe(),
  })
  .strict();

const bodySchema = z
  .object({
    confirmSlug: z.string(),
    reason: z.string().trim().min(8).max(500),
    approvalRef: z.string().trim().min(1).max(200),
    requestId: z.string().regex(REQUEST_ID_RE),
    tokens: z
      .array(tokenTargetSchema)
      .min(1)
      .max(MAX_SELFTEST_REVOKE_TOKENS)
      .refine(
        (items) => new Set(items.map((t) => t.id)).size === items.length,
        "duplicate token id",
      ),
  })
  .strict();

export const RevokeSelftestTokensInput = bodySchema.extend({
  id: z.string().regex(INSTALL_ID_RE),
});

export async function revokeSelftestTokens(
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
    if (
      p.kind === "admin" &&
      (p.authAt == null || Date.now() - p.authAt > PURGE_REAUTH_MS)
    )
      throw new ApiError(
        "reauth_required",
        "sign in again to revoke selftest tokens",
        {
          reauthUrl: `https://admin.${env.APP_DOMAIN}/auth/start?reauth=1&return=${encodeURIComponent("/")}`,
        },
      );
    if (!installId) throw new ApiError("not_found");
    const parsed = bodySchema.safeParse(
      typeof body === "function" ? await body() : body,
    );
    if (!parsed.success) throw new ApiError("invalid_input");
    const { confirmSlug, reason, approvalRef, requestId, tokens } = parsed.data;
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
    if (row.active_job_id) throw new ApiError("job_in_progress");
    if (
      row.state !== "active" ||
      row.install_state !== "active" ||
      row.topology !== "shared" ||
      !row.signup_id
    )
      throw new ApiError("invalid_state");
    const expectedLabel = `ss-${row.signup_id}`;
    if (tokens.some((t) => t.label !== expectedLabel))
      throw new ApiError(
        "invalid_input",
        "token label does not match install signup",
      );
    return await accept(w, {
      before: [
        guard(
          env,
          `SELECT 1 FROM install_status s JOIN installs i ON i.id = s.install_id
           WHERE i.id = ? AND i.slug = ? AND i.topology = 'shared' AND i.state = 'active'
             AND s.state = 'active' AND s.signup_id = ? AND s.active_job_id IS NULL`,
          installId,
          confirmSlug,
          row.signup_id,
        ),
      ],
      job: {
        kind: "update",
        installId,
        args: {
          action: SELFTEST_REVOKE_ACTION,
          reason,
          approvalRef,
          tokens,
        },
      },
      async onConflict() {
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
