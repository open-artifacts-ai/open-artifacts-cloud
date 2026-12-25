import { INSTALL_ID_RE } from "@oa/provisioning-contract";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import { guard } from "../services/jobs.js";

// #1118: Shared fleet-canary topology mismatch predicates and atomic D1 guards
// for admission (create.ts), retry (writes.ts R12), and topology migration
// (migrate-topology.ts). Both pre-checks and D1 batch `before` guards cover
// committed installs as well as in-flight signups and topology-migration jobs
// so concurrent admissions/migrations cannot create a mixed fleet under a
// shared canary.

const CANARY_SHARED_OR_MIGRATING_SQL = `(
  EXISTS (
    SELECT 1 FROM installs
    WHERE id = ?1 AND state <> 'deleted' AND topology = 'shared'
  )
  OR EXISTS (
    SELECT 1 FROM jobs
    WHERE install_id = ?1
      AND kind = 'update'
      AND status IN ('queued', 'running')
      AND json_valid(args)
      AND json_extract(args, '$.action') = 'migrate_to_shared'
  )
)`;

const OTHER_DEDICATED_OR_INFLIGHT_SQL = `(
  EXISTS (
    SELECT 1 FROM installs
    WHERE id <> ?1
      AND topology IS NOT 'shared'
      AND state <> 'deleted'
      AND COALESCE(test_hooks, 0) = 0
  )
  OR EXISTS (
    SELECT 1 FROM signups
    WHERE topology IS NOT 'shared'
      AND COALESCE(test_hooks, 0) = 0
      AND status IN ('pending', 'queued', 'waiting_cap', 'creating')
  )
  OR EXISTS (
    SELECT 1 FROM jobs
    WHERE install_id <> ?1
      AND kind = 'update'
      AND status IN ('queued', 'running')
      AND json_valid(args)
      AND json_extract(args, '$.action') = 'migrate_to_dedicated'
  )
)`;

/** Returns the configured FLEET_CANARY install id when valid, else null. */
export function configuredCanaryId(
  env: Pick<Env, "FLEET_CANARY">,
): string | null {
  const raw = env.FLEET_CANARY?.trim() ?? "";
  return INSTALL_ID_RE.test(raw) ? raw : null;
}

/** True when `canaryId` is a non-deleted shared install or has a queued/running migrate_to_shared job. */
export async function isCanarySharedOrMigrating(
  env: Env,
  canaryId: string,
): Promise<boolean> {
  return (
    (await env.PLATFORM_DB.prepare(
      `SELECT 1 AS x WHERE ${CANARY_SHARED_OR_MIGRATING_SQL}`,
    )
      .bind(canaryId)
      .first()) !== null
  );
}

/** Atomic D1 guard: fails the batch if `canaryId` is shared or migrating to shared. */
export function guardCanaryNotSharedOrMigrating(
  env: Env,
  canaryId: string,
): D1PreparedStatement {
  return guard(
    env,
    `SELECT 1 WHERE NOT ${CANARY_SHARED_OR_MIGRATING_SQL}`,
    canaryId,
  );
}

/**
 * True when any other non-deleted dedicated non-test install exists, any
 * dedicated non-test signup is in flight, or another install has a
 * queued/running migrate_to_dedicated job.
 */
export async function hasOtherDedicatedOrInFlight(
  env: Env,
  canaryId: string,
): Promise<boolean> {
  return (
    (await env.PLATFORM_DB.prepare(
      `SELECT 1 AS x WHERE ${OTHER_DEDICATED_OR_INFLIGHT_SQL}`,
    )
      .bind(canaryId)
      .first()) !== null
  );
}

/** Atomic D1 guard: fails the batch if any other dedicated non-test install or in-flight admission/migration exists. */
export function guardNoOtherDedicatedOrInFlight(
  env: Env,
  canaryId: string,
): D1PreparedStatement {
  return guard(
    env,
    `SELECT 1 WHERE NOT ${OTHER_DEDICATED_OR_INFLIGHT_SQL}`,
    canaryId,
  );
}

/** Operator-facing error for dedicated non-test admission (create/retry) blocked by a shared/migrating canary. */
export function dedicatedAdmissionCanaryError(
  canaryId: string,
  action: "create" | "retry",
): ApiError {
  const verb =
    action === "retry"
      ? "retry a dedicated non-test signup"
      : "admit a dedicated non-test install";
  return new ApiError(
    "invalid_state",
    `Cannot ${verb} while fleet canary ${canaryId} is shared or migrating to shared; fleet upgrades would stop (canary_topology_mismatch). Admit as shared, or configure an explicitly designated dedicated canary first.`,
    {
      reason: "canary_topology_mismatch",
      canaryId,
      canaryTopology: "shared",
      recovery:
        "Admit as shared (omit version while SHARED_NEW_SIGNUPS is enabled) or migrate/configure an explicitly designated dedicated FLEET_CANARY before admitting dedicated non-test installs.",
    },
  );
}

/** Operator-facing error for migrating a non-canary install to dedicated while the canary is shared or migrating to shared. */
export function migrateToDedicatedCanaryError(canaryId: string): ApiError {
  return new ApiError(
    "invalid_state",
    `Cannot migrate install to dedicated while fleet canary ${canaryId} is shared or migrating to shared; fleet upgrades would stop (canary_topology_mismatch). Migrate ${canaryId} to dedicated or explicitly configure a dedicated canary first.`,
    {
      reason: "canary_topology_mismatch",
      canaryId,
      canaryTopology: "shared",
      recovery:
        "Keep the install shared, or migrate/configure an explicitly designated dedicated FLEET_CANARY first (never auto-select a customer install).",
    },
  );
}

/** Operator-facing error for migrating the canary itself to shared while other dedicated non-test installs or admissions/migrations remain. */
export function migrateCanaryToSharedError(canaryId: string): ApiError {
  return new ApiError(
    "invalid_state",
    `Cannot migrate fleet canary ${canaryId} to shared while other dedicated non-test installs, signups, or migrations to dedicated remain; fleet upgrades would stop (canary_topology_mismatch). Migrate or delete the other dedicated non-test installs first, or explicitly configure another dedicated canary.`,
    {
      reason: "canary_topology_mismatch",
      canaryId,
      canaryTopology: "dedicated",
      recovery:
        "Migrate or delete all other dedicated non-test installs (and finish in-flight dedicated signups/migrations) before moving FLEET_CANARY to shared, or explicitly configure another dedicated canary first.",
    },
  );
}
