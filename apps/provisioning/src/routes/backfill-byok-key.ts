import { canonicalJson, sha256Hex } from "@oa/provision";
import { BACKFILL_BYOK_KEY_ACTION } from "@oa/provision/shared";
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

export const BACKFILL_BYOK_KEY_PATH_RE =
  /^\/api\/v1\/installs\/([^/%]+)\/backfill-byok-key$/;
export const BACKFILL_BYOK_KEY_TOOL = "backfill_shared_byok_key";
const action = "install.backfill_byok_key";

const bodySchema = z
  .object({
    confirmSlug: z.string(),
    reason: z.string().trim().min(8).max(500),
    requestId: z.string().regex(REQUEST_ID_RE),
  })
  .strict();

export const BackfillByokKeyInput = bodySchema.extend({
  id: z.string().regex(INSTALL_ID_RE),
});

export async function backfillByokKey(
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
    const { confirmSlug, reason, requestId } = parsed.data;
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
      row.test_hooks !== 0 ||
      row.topology !== "shared"
    )
      throw new ApiError("invalid_state");
    return await accept(w, {
      before: [
        guard(
          env,
          `SELECT 1 FROM install_status s JOIN installs i ON i.id=s.install_id
       WHERE i.id=? AND i.slug=? AND i.topology='shared' AND i.state='active' AND i.test_hooks=0
       AND s.state='active' AND s.active_job_id IS NULL`,
          installId,
          confirmSlug,
        ),
      ],
      job: {
        kind: "update",
        installId,
        args: {
          action: BACKFILL_BYOK_KEY_ACTION,
          reason,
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
