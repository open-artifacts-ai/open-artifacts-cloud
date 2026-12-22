// An independent */2 duty. Workflow.create takes exactly {jobId}. A lost
// start stays queued for the normal sweep. Nothing in CI runs a transition.
import { bound, DutyFailure, lanes, type ProvapiEnv, Stall } from "./env.js";
import {
  BACKFILL,
  BACKLOG,
  DISCOVERY,
  EXPIRY_CONCURRENCY,
  EXPIRY_TICK_MS,
  type ExpiryRow,
  expiryVersion,
  INVENTORY,
  ROLE_LAG,
  SELECT_DUE,
  SELECT_DUE_RUNS,
  STAGING_ORIGIN,
  validExpiry,
} from "./fixture-expiry.js";
import { fixtureMode, STAGING_APP } from "./fixture-registry.js";
import { insertFixtureExpiry, startJob } from "./jobs.js";
import { claimState, getState, raiseState, unclaimState } from "./state.js";

export const EXPIRY_TIMEOUT_MS = 15_000;
export const EXPIRY_PASS_KEY = "staging_fixture_expiry_pass_at";
export const EXPIRY_STALE_MS = 3 * EXPIRY_TICK_MS;
const PASS_LEASE = "staging_fixture_expiry_lease";

type MonitorEnv = {
  OA_ENV: string;
  PLATFORM_DB: D1Database;
  CF_VERSION_METADATA?: { tag?: string };
};

async function inspect(db: D1Database, now: number, version: string) {
  const [discovery, due, backlog] = await db.batch([
    db.prepare(DISCOVERY).bind(now),
    db.prepare(SELECT_DUE).bind(now, version),
    db.prepare(BACKLOG).bind(now, version),
  ]);
  const { missing, proven, orphans, mismatches, legacyDue } = discovery
    .results[0] as Record<string, number>;
  const {
    exhausted,
    pending,
    waiting,
    due: total,
    oldestOverdueMs,
  } = backlog.results[0] as Record<string, number>;
  const page = (due.results as unknown as ExpiryRow[]).filter(validExpiry);
  const capacity = Math.max(0, EXPIRY_CONCURRENCY - pending);
  const unclassifiedByReason = {
    unprovenLegacy: missing - proven,
    missingLifecycle: orphans,
    mismatchedRegistration: mismatches,
    invalidPageRows: due.results.length - page.length,
  };
  return {
    page,
    capacity,
    legacyDue,
    due: total,
    oldestOverdueMs,
    deferred: waiting - Math.min(page.length, capacity),
    unclassified: Object.values(unclassifiedByReason).reduce(
      (sum, n) => sum + n,
      0,
    ),
    unclassifiedByReason,
    backfill: proven,
    exhausted,
  };
}

/** The monitor sees counts only. No flags, identities or clocks from CI. */
export async function dryRunExpiry(
  env: MonitorEnv,
  origin: string,
  now: number,
) {
  const version = expiryVersion(env);
  if (env.OA_ENV !== "staging" || origin !== STAGING_ORIGIN || !version)
    return { mode: "blocked" } as const;
  const mode = await fixtureMode(env.PLATFORM_DB, version, "expiry");
  if (mode === "blocked") return { mode } as const;
  const db = env.PLATFORM_DB;
  const lastPass = await getState(db, EXPIRY_PASS_KEY);
  const {
    page,
    unclassified,
    unclassifiedByReason,
    backfill,
    exhausted,
    legacyDue,
    due,
    oldestOverdueMs,
    deferred,
  } = await inspect(db, now, version);
  const [inventory, lag] = await db.batch([
    db.prepare(INVENTORY).bind(now),
    db.prepare(ROLE_LAG).bind(now, version),
  ]);
  const { eligible, retired, verifiedPurged, unverifiedPurges, failedHops } =
    inventory.results[0] as Record<string, number>;
  const versionLagMs = Object.fromEntries(
    (lag.results as { role: string; lagMs: number }[]).map(
      ({ role, lagMs }) => [role, lagMs],
    ),
  );
  const phases = { delete: 0, purge: 0, discard: 0 };
  for (const f of page) phases[f.phase]++;
  return {
    mode,
    lastPass,
    now,
    unclassified,
    unclassifiedByReason,
    backfill,
    phases,
    exhausted,
    eligible,
    legacyDue,
    due,
    deferred,
    retired,
    verifiedPurged,
    oldestOverdueMs,
    unverifiedPurges,
    failedHops,
    versionLagMs,
    missed:
      lastPass === null || lastPass > now || now - lastPass >= EXPIRY_STALE_MS,
  };
}

/** Claims expire independently of releases. Never report a timed-out pass
 * as successful, even if a slow D1 call eventually completes. */
export async function expiryPass(
  env: ProvapiEnv,
  now: number,
  options: { budgetMs?: number; ifMissed?: boolean; clock?: () => number } = {},
) {
  const clock = options.clock ?? Date.now;
  const deadline = clock() + (options.budgetMs ?? EXPIRY_TIMEOUT_MS);
  const checkTime = () => {
    if (clock() >= deadline) throw new Stall();
  };
  if (
    env.OA_ENV !== "staging" ||
    env.AUTH_BROKER_ORIGIN !== `https://auth.${STAGING_APP}`
  )
    return "blocked";
  const version = expiryVersion(env);
  if (!version) return "blocked";
  const mode = await fixtureMode(env.PLATFORM_DB, version, "expiry");
  if (mode === "blocked") return mode;
  const db = env.PLATFORM_DB;
  checkTime();
  if (!(await claimState(db, PASS_LEASE, now, now - EXPIRY_TIMEOUT_MS)))
    return "overlap";
  try {
    // Read under the pass lease. A queue wake racing a scheduled pass
    // must not run again after the first caller commits its heartbeat.
    const prev = await getState(db, EXPIRY_PASS_KEY);
    if (
      prev !== null &&
      (prev >= now || (options.ifMissed && now - prev < EXPIRY_STALE_MS))
    )
      return "recent";
    checkTime();
    if (mode === "active") await db.prepare(BACKFILL).bind(now).run();
    checkTime();
    const { page, unclassified, exhausted, capacity } = await inspect(
      db,
      now,
      version,
    );
    // The scheduled monitor also fails on missing provenance. Never log an
    // actor, a slug or a credential. Re-evaluate the blocked set every tick.
    if (unclassified)
      console.error("provapi fixture_expiry unclassified", unclassified);
    if (exhausted)
      console.error("provapi fixture_expiry attempts exhausted", exhausted);
    // Without the expiry switch only a run's own workspace can be claimed.
    // insertFixtureExpiry checks that again in the same statement.
    const claimable =
      mode === "active"
        ? page
        : (
            await db
              .prepare(SELECT_DUE_RUNS)
              .bind(now, version)
              .all<ExpiryRow>()
          ).results.filter(validExpiry);
    if (capacity && claimable.length) {
      const manage = bound(env.MANAGE_INSTALL);
      // Claim in page order, then start the Workflows concurrently. The
      // INSERT also caps outstanding jobs across ticks and lost starts.
      const ids: string[] = [];
      for (const f of claimable) {
        checkTime();
        const id = await insertFixtureExpiry(env, f, now);
        if (id) ids.push(id);
        if (ids.length === capacity) break;
      }
      let failure = false;
      await lanes(ids, EXPIRY_CONCURRENCY, async (id) => {
        checkTime();
        try {
          await startJob(manage, id);
        } catch {
          failure = true;
        }
      });
      if (failure) throw new DutyFailure("exception");
    }
    checkTime();
    await raiseState(db, EXPIRY_PASS_KEY, now);
    return mode;
  } finally {
    await unclaimState(db, PASS_LEASE, now, null);
  }
}
