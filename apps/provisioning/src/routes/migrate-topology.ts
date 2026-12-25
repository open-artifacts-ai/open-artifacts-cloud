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
import {
  configuredCanaryId,
  guardCanaryNotSharedOrMigrating,
  guardNoOtherDedicatedOrInFlight,
  hasOtherDedicatedOrInFlight,
  isCanarySharedOrMigrating,
  migrateCanaryToSharedError,
  migrateToDedicatedCanaryError,
} from "./canary-guard.js";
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
    // shared canary (covering committed rows and in-flight jobs/signups).
    // Migrating the canary itself to dedicated is allowed; migrating the canary
    // to shared requires no other dedicated non-test installs, signups, or
    // migrations to dedicated.
    const canaryId = configuredCanaryId(env);
    const checkDedicatedWithSharedCanary =
      target === "dedicated" && canaryId !== null && installId !== canaryId;
    const checkCanaryToSharedWithDedicated =
      target === "shared" && canaryId !== null && installId === canaryId;
    if (
      checkDedicatedWithSharedCanary &&
      (await isCanarySharedOrMigrating(env, canaryId))
    )
      throw migrateToDedicatedCanaryError(canaryId);
    if (
      checkCanaryToSharedWithDedicated &&
      (await hasOtherDedicatedOrInFlight(env, canaryId))
    )
      throw migrateCanaryToSharedError(canaryId);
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
          ? [guardCanaryNotSharedOrMigrating(env, canaryId)]
          : []),
        ...(checkCanaryToSharedWithDedicated
          ? [guardNoOtherDedicatedOrInFlight(env, canaryId)]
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
        if (
          checkDedicatedWithSharedCanary &&
          (await isCanarySharedOrMigrating(env, canaryId))
        )
          throw migrateToDedicatedCanaryError(canaryId);
        if (
          checkCanaryToSharedWithDedicated &&
          (await hasOtherDedicatedOrInFlight(env, canaryId))
        )
          throw migrateCanaryToSharedError(canaryId);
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
