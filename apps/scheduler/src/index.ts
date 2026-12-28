import { WorkerEntrypoint } from "cloudflare:workers";
import {
  type BillingGateEnv,
  type BillingGateProps,
  billingProps,
} from "@oa/broker-core/billing-gate";
import {
  type BrokerGateEnv,
  type BrokerGateProps,
  brokerProps,
} from "@oa/broker-core/gate";
import {
  ForeignResource,
  isInstallId,
  names,
  type Env as OaEnv,
} from "@oa/provision/names";
import type {
  DoKind,
  DoSnapshot,
  DoTenant,
  DoTransfer,
  RevokeSelftestTokensInput,
  RevokeSelftestTokensResult,
} from "@oa/provision/shared";
import {
  configOf,
  isolatedVars,
  lookupTenant,
  SELFTEST_REVOKE_ACTION,
  type TenantConfig,
  type TenantLookup,
  validateSelftestRevokeInput,
  workspaceId,
} from "@oa/provision/shared";
import {
  ADMIN_SUPPORT_ACCESS_REDEEM_PATH,
  ADMIN_TELEMETRY_PATH,
  type AdminObservabilityRpcResponse,
} from "@oa/provision/telemetry";
import {
  compareVersions,
  isReleaseVersion,
  REVOKE_MIN_VERSION,
} from "@oa/provision/versions";
import { registeredSlug } from "../../../scripts/ci/cloud-fixture-manifest.js";
import {
  type LoginGateEnv,
  type LoginGateProps,
  loginProps,
} from "../../dispatch/src/login-gate.js";
import { sharingProps } from "../../dispatch/src/sharing-gate.js";
import { billingHealth } from "./billing-health.js";
import { alertFor, stepAlert } from "./provapi/alerts.js";
import {
  interactiveCleanupJob,
  REDLINE_ACTOR,
  REGISTERED_SHARED,
  REGISTERED_TEARDOWN,
  RUN_OWNED,
} from "./provapi/fixture-expiry.js";
import {
  ENABLED,
  FIXTURE_ACTOR,
  STAGING_APP,
  STAGING_DB,
} from "./provapi/fixture-registry.js";
import { type ProvapiEnv, provapiTick, writeTick } from "./provapi/index.js";
import { fleetWake } from "./provapi/wake.js";
import { emailQuota, type QuotaEnv, type QuotaOutcome } from "./quota.js";

// Only the billing gate can reach the tier store.
export { BillingGate } from "@oa/broker-core/billing-gate";
// Installs reach the brokers only through these stubs (see @oa/broker-core/gate).
export { BrokerGate } from "@oa/broker-core/gate";
// And, for the member index's drain (cloud #849 Slice 3), the install's login
// gate: the same class dispatch exports, over the same LOGIN binding.
export { LoginGate } from "../../dispatch/src/login-gate.js";
// The install’s private signed sharing relay.
export { SharingGate } from "../../dispatch/src/sharing-gate.js";

/** ctx.exports for this Worker's own gate exports. */
export interface GateExports {
  BrokerGate: (o: { props: BrokerGateProps }) => Fetcher;
  BillingGate: (o: { props: BillingGateProps }) => Fetcher;
  SharingGate?: (o: { props: { installId: string } }) => Fetcher;
  LoginGate: (o: { props: LoginGateProps }) => Fetcher;
}

/**
 * A call's args: the install's broker and billing gates in props when this
 * run has them, built per call so each holds that install only.
 */
const withGates = (
  gates: GateExports | undefined,
  id: string,
  appHost: unknown,
  env: { BILLING?: Fetcher } & Partial<LoginGateEnv>,
) =>
  gates
    ? {
        props: {
          ...brokerProps(gates, id),
          ...sharingProps(gates, id, env),
          ...billingProps(
            gates,
            id,
            typeof appHost === "string" ? appHost : "",
            env,
          ),
          // The member index sync rides the LOGIN gate (cloud #849): the
          // install's own cron tick drains its outbox through it.
          ...loginProps(
            gates,
            id,
            typeof appHost === "string" ? (appHost.split(".")[0] ?? "") : "",
            env,
          ),
        },
      }
    : undefined;

export interface Env
  extends QuotaEnv,
    BrokerGateEnv,
    ProvapiEnv,
    Partial<BillingGateEnv>,
    Partial<LoginGateEnv> {
  AUTH_BROKER_ORIGIN: string;
  DISPATCHER?: DispatchNamespace;
  TENANT_CONFIG?: TenantLookup;
  REDLINE_TASKS?: Pick<
    NonNullable<Env["SHARED_TASKS"]>,
    "version" | "cutSessions" | "purge" | "run" | "adminFetch"
  >;
  SHARED_TASKS?: DoTransfer & {
    run(
      props: { TENANT: TenantConfig },
      cron: string,
      now: number,
    ): Promise<void>;
    exportSnapshot?(id: string): Promise<ReadableStream<Uint8Array>>;
    importSnapshot?(
      id: string,
      stream: ReadableStream<Uint8Array>,
    ): Promise<void>;
    verifySnapshot?(id: string): Promise<import("@oa/provision").Verification>;
    version(): Promise<string>;
    cutSessions(id: string, expireFixture?: boolean): Promise<void>;
    purge(id: string): Promise<boolean>;
    revokeAbandonedSelftestTokens?(
      id: string,
      input: RevokeSelftestTokensInput,
    ): Promise<RevokeSelftestTokensResult>;
    hasActiveByokCredentials?(id: string): Promise<boolean>;
    adminFetch?(
      props: { TENANT: TenantConfig & { expiresAt?: number } } & Record<
        string,
        unknown
      >,
      path: string,
      method?: "GET" | "POST",
      bodyJson?: string | null,
    ): Promise<AdminObservabilityRpcResponse>;
  };
  /** Platform D1 (installs metadata only; no customer data). */
  PLATFORM_DB: D1Database;
  OA_ENV: OaEnv;
}

/** The cron of this Worker and of a self-hosted install (wrangler.template.jsonc). */
export const CRON = "17 3 * * *";

/**
 * 6 at a time × 25 s each fits about 190 slow installs in the 13-minute
 * deadline. Dispatch calls hit no 32-invocation cap (measured on staging,
 * 2026-10-24: 100 sequential calls from one request; docs/ops/hosted.md).
 * M2 replaces the loop with a Queue fan-out (one message per install); until
 * then, warn above this many.
 */
const SCALE_WARN = 300;

export type Reason = "timeout" | "not_found" | "canceled" | "exception";

/** Why an install wasn't called; logged as `nightly skipped <reason> <id>`. */
export type SkipReason =
  | "disabled"
  | "state"
  | "deadline"
  | "capped"
  | "recheck"
  | "db_error";

export interface NightlyResult {
  ok: string[];
  failed: { id: string; reason: Reason }[];
  /** Not called: left active or took a lease, a stalled re-check, or the run stopped. */
  skipped: string[];
  /** The platform D1 re-check failed: not the install's fault, not called. */
  dbErrors: string[];
  /** Timed out and still unsettled leakMs later, or when the run ended. */
  leaked: string[];
  /** Of skipped: held back by the unsettled cap until the deadline. */
  capped: string[];
}

export interface NightlyOptions {
  /**
   * Calls in flight, counting timed-out calls until they settle. Calling a
   * service binding doesn't count toward the 6 simultaneous open connections,
   * but the callee's own fetch, KV, R2, Cache and Queues calls share the
   * top-level request's limit while they wait for headers
   * (https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections,
   * https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/#limits).
   */
  concurrency?: number;
  /**
   * Leave out suspended installs, in the page and the recheck before each
   * call (#1155). Directory sync only: nightly clean-up still runs.
   */
  skipSuspended?: boolean;
  timeoutMs?: number;
  /** No new call starts after this; under the 15-minute cron wall time. */
  deadlineMs?: number;
  /** How long a timed-out call may still hold its lane before it is leaked. */
  leakMs?: number;
  /** Bound on the per-call platform D1 re-check (also bounded by the deadline). */
  recheckMs?: number;
  /** With less than this left before the deadline, no re-check starts. */
  recheckFloorMs?: number;
  pageSize?: number;
  /** The job the install's scheduled() sees as cron (default CRON). */
  job?: string;
  /** The log line prefix (default "nightly"). */
  label?: string;
  /** ctx.exports of this run, so each call carries the install's broker gates. */
  gates?: GateExports;
}

/** Consecutive re-check D1 errors or stalls that stop the run (a platform D1 outage). */
const DB_ERROR_STOP = 3;
const DAY_MS = 86_400_000;
/** 2 − φ: the golden-ratio step of nightOrder's start, as a fraction of N. */
const GOLDEN = 0.3819660112501051;

// Keyset pages, so a large table is never one result set.
const PAGE_SQL =
  "SELECT id FROM installs WHERE topology = 'dedicated' AND state = 'active' AND id > ?1 ORDER BY id LIMIT ?2";

// A job a suspended install mustn't run (#1155: directory sync reaches the
// customer's Google): the same pages and recheck, minus suspended installs.
// Suspension is install_lifecycle.suspended_at; installs.state stays active.
const NOT_SUSPENDED =
  "NOT EXISTS (SELECT 1 FROM install_lifecycle l WHERE l.install_id = installs.id AND l.suspended_at IS NOT NULL)";
const PAGE_SQL_UNSUSPENDED = `SELECT id FROM installs WHERE topology = 'dedicated' AND state = 'active' AND ${NOT_SUSPENDED} AND id > ?1 ORDER BY id LIMIT ?2`;

// Right before each call: still active, and no live lifecycle lease
// (provision holds one through upgrade, rollback and delete). Its app_host
// is the billing gate's appHost (the installs row, never a request).
const RECHECK_SQL =
  "SELECT 1 AS ok, app_host FROM installs WHERE id = ?1 AND topology = 'dedicated' AND state = 'active' AND (lease_until IS NULL OR lease_until <= ?2) AND NOT EXISTS (SELECT 1 FROM jobs WHERE install_id=installs.id AND kind='update' AND status='running' AND json_extract(args,'$.action')='migrate_to_shared')";
const RECHECK_SQL_UNSUSPENDED = `${RECHECK_SQL} AND ${NOT_SUSPENDED}`;

/**
 * Measured on staging through a dispatch namespace (2026-10-24): scheduled()
 * resolves to undefined when the install's handler succeeds and rejects with
 * the handler's own error when it throws. The { outcome, noRetry } result of
 * the experimental workers-types is handled defensively. scheduledTime is a
 * Date, as in the Workers docs for service bindings
 * (https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/).
 */
interface ScheduledFetcher {
  scheduled(o: { cron?: string; scheduledTime?: Date }): Promise<unknown>;
}

class Canceled extends Error {}
class NotFound extends Error {}

/**
 * A fixed category; never the error text: a rejection carries the install's
 * own error message (emails, URLs), so it is neither logged nor returned.
 */
const category = (e: unknown): Exclude<Reason, "timeout"> =>
  e instanceof Canceled
    ? "canceled"
    : e instanceof NotFound ||
        (e instanceof Error && /^(?:Error: )?Worker not found/.test(e.message))
      ? "not_found"
      : "exception";

/** Resolving to undefined is ok; any other result but outcome "ok" fails closed. */
function checkOutcome(r: unknown): void {
  if (r === undefined) return;
  const outcome =
    typeof r === "object" && r !== null
      ? (r as { outcome?: unknown }).outcome
      : undefined;
  if (outcome === "ok") return;
  if (outcome === "canceled") throw new Canceled();
  if (outcome === "scriptNotFound") throw new NotFound();
  throw new Error("outcome");
}

async function activeIds(
  db: D1Database,
  pageSize: number,
  sql = PAGE_SQL,
): Promise<{ ids: string[]; invalid: number }> {
  const ids: string[] = [];
  let invalid = 0;
  let after = "";
  for (;;) {
    const { results } = await db
      .prepare(sql)
      .bind(after, pageSize)
      .all<{ id: unknown }>();
    for (const r of results)
      if (typeof r.id === "string") ids.push(r.id);
      else invalid++;
    if (results.length < pageSize) return { ids, invalid };
    const last = results.at(-1)?.id;
    // TEXT affinity makes this near-impossible; never drop the later pages.
    if (typeof last !== "string")
      throw new Error("installs page ends on a non-text id");
    after = last;
  }
}

function positive(name: string, v: number, integer: boolean): number {
  if (!Number.isFinite(v) || v < 1 || (integer && !Number.isInteger(v)))
    throw new RangeError(
      `${name} must be a finite ${integer ? "integer " : ""}>= 1`,
    );
  return v;
}

const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/**
 * Tonight's call order, stateless: a fixed cycle (ids sorted by sha256(id),
 * tie-break on id) entered at floor(frac(UTC day number × 0.381966…) × N).
 * The golden-ratio step moves the uncovered tail of a short run on by more
 * than its width, so a run that covers 190 of 300 never skips an id two
 * nights running, and one that covers 100 of 300 skips an id at most 4
 * nights running (measured; docs/ops/hosted.md). The step is a fraction of
 * the cycle, scaled by tonight's N, so installs created or deleted between
 * nights move the window only slightly (an integer start, day × stride mod N,
 * jumps to an unrelated place whenever N changes). Independent daily
 * shuffles can't bound the streak either.
 */
export async function nightOrder(
  ids: string[],
  now: number,
): Promise<string[]> {
  const keyed = await Promise.all(
    ids.map(async (id) => ({
      id,
      h: hex(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)),
      ),
    })),
  );
  keyed.sort((a, b) =>
    a.h < b.h ? -1 : a.h > b.h ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const cycle = keyed.map((k) => k.id);
  const n = cycle.length;
  if (n === 0) return cycle;
  const g = Math.floor(now / DAY_MS) * GOLDEN;
  const off = Math.min(n - 1, Math.floor((g - Math.floor(g)) * n));
  return [...cycle.slice(off), ...cycle.slice(0, off)];
}

const logFailed = (label: string, reason: Reason, id: string) =>
  console.error(`${label} failed`, reason, id);

class Stall extends Error {}

/** Resolves with p, or rejects with Stall after ms; the timer is always cleared. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Stall()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Calls scheduled() on every `active` install's script, re-checking right
 * before each call (within recheckMs and the deadline) that it is still
 * active with no live lease. The order is nightOrder's, so a short run
 * doesn't starve the same tail night after night. At most
 * `concurrency` lanes are held; a call is reported `timeout` after
 * `timeoutMs` but keeps its lane until it settles, or for `leakMs` more, when
 * the lane is given back and the call counted as leaked. No call starts after
 * `deadlineMs`, or after 3 consecutive re-check D1 errors or stalls. At most
 * 2 × `concurrency` calls are unsettled (in a lane or leaked). One install
 * throwing or timing out never stops the others. Every failure, skip, D1
 * error and leak is logged when it happens, ids and fixed categories only.
 */
export async function runNightly(
  env: Env,
  now: number,
  {
    concurrency = 6,
    timeoutMs = 25_000,
    deadlineMs = 13 * 60_000,
    leakMs = 60_000,
    recheckMs = 5_000,
    recheckFloorMs = 1_000,
    pageSize = 500,
    job = CRON,
    label = "nightly",
    gates,
    skipSuspended = false,
  }: NightlyOptions = {},
): Promise<NightlyResult> {
  positive("concurrency", concurrency, true);
  positive("timeoutMs", timeoutMs, false);
  positive("deadlineMs", deadlineMs, false);
  positive("leakMs", leakMs, false);
  positive("recheckMs", recheckMs, false);
  positive("recheckFloorMs", recheckFloorMs, false);
  positive("pageSize", pageSize, true);
  const start = Date.now();

  const rows = await activeIds(
    env.PLATFORM_DB,
    pageSize,
    skipSuspended ? PAGE_SQL_UNSUSPENDED : PAGE_SQL,
  );
  const valid = rows.ids.filter((id) => isInstallId(id));
  // Resolve every script name first: an unknown OA_ENV throws before any call.
  for (const id of valid) names(id, env.OA_ENV);
  const invalid = rows.invalid + rows.ids.length - valid.length;
  if (invalid > 0) console.warn(`${label} invalid`, `ids=${invalid}`);
  if (valid.length > SCALE_WARN)
    console.warn(`${label} scale`, `active=${valid.length} over ${SCALE_WARN}`);
  // Tonight's tail is near the head on a later night (nightOrder).
  const ids = await nightOrder(valid, now);

  const ok: string[] = [];
  const failed: NightlyResult["failed"] = [];
  const skipped: string[] = [];
  const dbErrors: string[] = [];
  const leaked: string[] = [];
  const capped: string[] = [];
  const fail = (id: string, reason: Reason) => {
    failed.push({ id, reason });
    logFailed(label, reason, id);
  };
  const skip = (id: string, reason: SkipReason) => {
    skipped.push(id);
    if (reason === "capped") capped.push(id);
    console.warn(`${label} skipped`, reason, id);
  };

  let next = 0;
  let held = 0; // lanes held: from the re-check until the call settles or leaks
  let undecided = 0; // started installs with no result yet
  // Calls not yet settled, in a lane or leaked: at most 2 × concurrency, so
  // leaked calls can't pile up on the shared connection limit.
  let unsettled = 0;
  const leakTimers = new Set<ReturnType<typeof setTimeout>>();
  let stopped: SkipReason | null = null;
  let dbStreak = 0;
  const stuck = new Set<string>(); // timed out, not settled, lane still held
  const leak = (id: string) => {
    if (!stuck.delete(id)) return;
    leaked.push(id);
    console.warn(`${label} leaked`, id);
  };

  await new Promise<void>((resolve) => {
    let finished = false;
    const deadline = setTimeout(
      () => {
        // Held back by the unsettled cap (not by busy lanes): its own reason.
        stopped ??= unsettled >= 2 * concurrency ? "capped" : "deadline";
        pump();
      },
      Math.max(0, start + deadlineMs - Date.now()),
    );
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      for (const t of leakTimers) clearTimeout(t);
      resolve();
    };
    function pump() {
      if (finished) return;
      while (
        !stopped &&
        held < concurrency &&
        unsettled < 2 * concurrency &&
        next < ids.length
      )
        run(next++);
      // Done once nothing more will start and every started install has a
      // result; timed-out calls may still hold lanes, but never block this.
      if ((stopped || next >= ids.length) && undecided === 0) finish();
    }
    async function run(i: number) {
      const id = ids[i] as string;
      held++;
      unsettled++;
      undecided++;
      let decided = false;
      let released = false;
      const decide = (f: () => void) => {
        if (decided) return;
        decided = true;
        undecided--;
        f();
      };
      const release = () => {
        if (released) return;
        released = true;
        held--;
        pump();
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      let leakTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const left = start + deadlineMs - Date.now();
        if (left < recheckFloorMs) {
          // Stop here: the rest is skipped after the run, not one by one
          // through pump (which would recurse once per install).
          stopped ??= "deadline";
          decide(() => skip(id, "deadline"));
          return;
        }
        // Bounded by recheckMs, or by the deadline when that comes first; a
        // re-check the deadline cuts short is `deadline`, never a D1 stall.
        const byDeadline = left < recheckMs;
        let still: unknown;
        try {
          still = await within(
            env.PLATFORM_DB.prepare(
              skipSuspended ? RECHECK_SQL_UNSUSPENDED : RECHECK_SQL,
            )
              .bind(id, Date.now())
              .first(),
            byDeadline ? left : recheckMs,
          );
        } catch (e) {
          if (e instanceof Stall && byDeadline) {
            decide(() => skip(id, "deadline"));
            return;
          }
          if (e instanceof Stall) {
            decide(() => skip(id, "recheck"));
          } else {
            // The platform D1, not the install: never a failure of the install.
            decide(() => {
              dbErrors.push(id);
              console.error(`${label} db_error`, id);
            });
          }
          // A stall counts like an error: a hanging D1 stops the run too.
          if (++dbStreak >= DB_ERROR_STOP) stopped ??= "db_error";
          return;
        }
        dbStreak = 0;
        if (!still) {
          decide(() => skip(id, "state"));
          return;
        }
        if (!env.DISPATCHER) {
          decide(() => skip(id, "disabled"));
          return;
        }
        // A timeout is reported now; the lane stays held until the call
        // settles, or until leakMs more, when it is given back as leaked.
        timer = setTimeout(() => {
          decide(() => fail(id, "timeout"));
          stuck.add(id);
          leakTimer = setTimeout(() => {
            leakTimers.delete(leakTimer as ReturnType<typeof setTimeout>);
            leak(id);
            release();
          }, leakMs);
          leakTimers.add(leakTimer);
          pump();
        }, timeoutMs);
        const r = await (
          env.DISPATCHER.get(
            names(id, env.OA_ENV).script,
            withGates(
              gates,
              id,
              (still as { app_host?: unknown }).app_host,
              env,
            ),
          ) as unknown as ScheduledFetcher
        ).scheduled({ cron: job, scheduledTime: new Date(now) });
        checkOutcome(r);
        decide(() => ok.push(id));
      } catch (e) {
        decide(() => fail(id, category(e)));
      } finally {
        stuck.delete(id);
        clearTimeout(timer);
        if (leakTimer) {
          clearTimeout(leakTimer);
          leakTimers.delete(leakTimer);
        }
        unsettled--;
        release();
        // A leaked call settling frees room under the unsettled cap.
        pump();
      }
    }
    pump();
  });

  // Calls still stuck when the run ends are leaked too.
  for (const id of [...stuck]) leak(id);
  // The run stopped (deadline or D1 errors): everything not started is skipped.
  for (let i = next; i < ids.length; i++)
    skip(ids[i] as string, stopped ?? "deadline");
  return { ok, failed, skipped, dbErrors, leaked, capped };
}

/** runNightly plus the summary line; an aborted run logs a fixed line and rethrows. */
export async function nightly(
  env: Env,
  now: number,
  o?: NightlyOptions,
): Promise<NightlyResult> {
  const label = o?.label ?? "nightly";
  let r: NightlyResult;
  try {
    r = await runNightly(env, now, o);
  } catch (e) {
    console.error(
      `${label} aborted`,
      e instanceof ForeignResource ? "env" : "exception",
    );
    throw e;
  }
  const { ok, failed, skipped, dbErrors, leaked, capped } = r;
  const active = ok.length + failed.length + skipped.length + dbErrors.length;
  console.log(
    `${label} summary`,
    `active=${active} ok=${ok.length} failed=${failed.length} skipped=${skipped.length} capped=${capped.length} db_errors=${dbErrors.length} leaked=${leaked.length}`,
  );
  return r;
}

// ---------- H-DV: the directory revoke a delete waits for ----------

/** Every 2 minutes: move deleting installs' directory_revoke on from pending. */
export const REVOKE_CRON = "*/2 * * * *";
/** The install's job (Backend #616): revokes its Google directory grant. */
export const REVOKE_JOB = "oa:directory-disconnect";
export const REVOKE_MAX_ATTEMPTS = 5;
/** One query, on the partial index installs_revoke_pending (0005). */
export const REVOKE_SQL =
  "SELECT id, version, app_host FROM installs WHERE topology='dedicated' AND state='deleting' AND directory_revoke='pending' LIMIT 10";
// The only writes: the three revoke columns, on rows still deleting whose
// revoke is still pending (L2: a late result never overwrites an operator's
// skip, and never bumps row_version under a teardown).
const REVOKE_DONE_SQL =
  "UPDATE installs SET directory_revoke = 'done', directory_revoked_at = CASE WHEN directory_revoke_requested_at > ?2 THEN directory_revoke_requested_at ELSE ?2 END WHERE id = ?1 AND state = 'deleting' AND directory_revoke = 'pending'";
const REVOKE_UNSUPPORTED_SQL =
  "UPDATE installs SET directory_revoke = 'unsupported' WHERE id = ?1 AND state = 'deleting' AND directory_revoke = 'pending'";
const REVOKE_RETRY_SQL =
  "UPDATE installs SET directory_revoke_attempts = directory_revoke_attempts + 1, directory_revoke = CASE WHEN directory_revoke_attempts + 1 >= ?2 THEN 'failed' ELSE directory_revoke END WHERE id = ?1 AND state = 'deleting' AND directory_revoke = 'pending' RETURNING directory_revoke";

export interface RevokeOptions {
  /** Per call; the nightly call's default. */
  timeoutMs?: number;
  /** ctx.exports of this tick: the revoke reaches the directory broker through it. */
  gates?: GateExports;
}

/**
 * One tick: up to 10 pending revokes, 3 at a time (each bounded by
 * timeoutMs, so a tick ends inside the 2 minutes). Below REVOKE_MIN_VERSION, or no
 * release version, is unsupported with no call. A resolve to undefined or
 * outcome "ok" is done; outcome scriptNotFound is unsupported; a rejection,
 * timeout or any other result counts an attempt, and the fifth is failed.
 * Logs carry the install id and a fixed category (revokeCategory) only.
 */
export async function revokeTick(
  env: Env,
  now: number,
  { timeoutMs = 25_000, gates }: RevokeOptions = {},
): Promise<void> {
  positive("timeoutMs", timeoutMs, false);
  try {
    await runRevokeTick(env, now, timeoutMs, gates);
  } catch {
    // M2: never the error text (it can carry a D1 message or the install's).
    console.error("directory-revoke aborted", "exception");
  }
}

/** What one revoke call came to; the retry and failed lines log it. */
export type RevokeCategory =
  | "ok"
  | "scriptNotFound"
  | "exception"
  | "exceededCpu"
  | "exceededMemory"
  | "canceled"
  | "unknown"
  | "throw"
  | "timeout";

const OUTCOMES = new Set<RevokeCategory>([
  "ok",
  "scriptNotFound",
  "exception",
  "exceededCpu",
  "exceededMemory",
  "canceled",
]);

/**
 * A resolved revoke call, from the result alone. Through a dispatch
 * namespace scheduled() resolves to undefined when the install's handler
 * succeeds (measured on staging, see ScheduledFetcher), so undefined is ok, as
 * on the nightly path; a { outcome } result is read defensively. Only a
 * known outcome string is kept; anything else is "unknown".
 */
export function revokeCategory(r: unknown): RevokeCategory {
  if (r === undefined) return "ok";
  const outcome =
    typeof r === "object" && r !== null
      ? (r as { outcome?: unknown }).outcome
      : undefined;
  return typeof outcome === "string" && OUTCOMES.has(outcome as RevokeCategory)
    ? (outcome as RevokeCategory)
    : "unknown";
}

/** L4: calls in flight per tick, so a tick never crowds a nightly run. */
export const REVOKE_CONCURRENCY = 3;

async function runRevokeTick(
  env: Env,
  now: number,
  timeoutMs: number,
  gates: GateExports | undefined,
): Promise<void> {
  const db = env.PLATFORM_DB;
  const { results } = await db
    .prepare(REVOKE_SQL)
    .all<{ id: unknown; version: unknown; app_host: unknown }>();
  if (results.length === 0) return;
  const rows = results.filter(
    (r): r is { id: string; version: unknown; app_host: unknown } =>
      typeof r.id === "string" && isInstallId(r.id),
  );
  if (rows.length < results.length)
    console.warn(
      "directory-revoke invalid",
      `ids=${results.length - rows.length}`,
    );
  // An unknown OA_ENV throws before any call.
  for (const r of rows) names(r.id, env.OA_ENV);
  const one = async ({
    id,
    version,
    app_host,
  }: {
    id: string;
    version: unknown;
    app_host: unknown;
  }) => {
    // A missing binding cannot prove a grant was revoked. Keep the row
    // pending without spending the limited retry budget or enabling purge.
    if (!env.DISPATCHER) {
      console.warn("directory-revoke disabled", id);
      return;
    }
    const unsupported = async () => {
      await db.prepare(REVOKE_UNSUPPORTED_SQL).bind(id).run();
      console.log("directory-revoke unsupported", id);
    };
    if (
      !isReleaseVersion(version) ||
      compareVersions(version, REVOKE_MIN_VERSION) < 0
    )
      return unsupported();
    let cat: RevokeCategory;
    try {
      cat = revokeCategory(
        await within(
          (
            env.DISPATCHER.get(
              names(id, env.OA_ENV).script,
              withGates(gates, id, app_host, env),
            ) as unknown as ScheduledFetcher
          ).scheduled({ cron: REVOKE_JOB, scheduledTime: new Date(now) }),
          timeoutMs,
        ),
      );
    } catch (e) {
      // Never the error text: it can carry the install's own message.
      cat = e instanceof Stall ? "timeout" : "throw";
    }
    if (cat !== "ok" && cat !== "scriptNotFound") {
      const after = await db
        .prepare(REVOKE_RETRY_SQL)
        .bind(id, REVOKE_MAX_ATTEMPTS)
        .first<{ directory_revoke: unknown }>();
      if (after === null) return;
      const failed = after.directory_revoke === "failed";
      console.warn(`directory-revoke ${failed ? "failed" : "retry"}`, id, cat);
      return;
    }
    const missing = cat === "scriptNotFound";
    if (missing) return unsupported();
    await db.prepare(REVOKE_DONE_SQL).bind(id, now).run();
    console.log("directory-revoke done", id);
  };
  // M2: each row on its own: one row's D1 error never stops the others.
  let next = 0;
  const lane = async () => {
    while (next < rows.length) {
      const row = rows[next++] as (typeof rows)[number];
      try {
        await one(row);
      } catch {
        console.error("directory-revoke db_error", row.id);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(REVOKE_CONCURRENCY, rows.length) }, lane),
  );
}

// ---------- Directory sync: the install's broker calls, from here ----------

/**
 * The install's job (Backend): run the directory sync if SyncDO says one is
 * due, minting the directory token through the props gate. The SyncDO alarm
 * makes no broker call: a props stub is valid only for the request that got
 * it, so the broker is reached only inside this call.
 */
export const SYNC_JOB = "oa:directory-sync";

/**
 * Every REVOKE_CRON tick, after the revoke tick: every active install, quick
 * calls only (an install with no directory returns at once), all done well
 * inside the 2 minutes so ticks never overlap.
 */
export const SYNC_OPTIONS = {
  concurrency: 6,
  timeoutMs: 20_000,
  deadlineMs: 80_000,
  leakMs: 15_000,
} as const satisfies NightlyOptions;

export function directorySync(
  env: Env,
  now: number,
  gates: GateExports | undefined,
): Promise<NightlyResult> {
  return nightly(env, now, {
    ...SYNC_OPTIONS,
    job: SYNC_JOB,
    label: "directory-sync",
    // A suspended install doesn't reach the customer's Google (#1155).
    skipSuspended: true,
    ...(gates ? { gates } : {}),
  });
}

/** Deleted installs keep their owner email this long, then it is purged. */
export const OWNER_EMAIL_RETENTION_MS = 30 * DAY_MS;
/**
 * owner_email stays NOT NULL: a purged email is '' (PURGED_EMAIL, names.ts).
 * inputs_hash is an unsalted sha256 over the email (inputsHash), so it is
 * blanked in the same write; it is only compared on a creating row's resume.
 * install_versions holds no email (storedMetadata drops OWNER_EMAIL).
 */
export const PURGE_SQL =
  "UPDATE installs SET owner_email = '', inputs_hash = '' WHERE state='deleted' AND updated_at < ?1 AND owner_email <> '' RETURNING id";

/** Idempotent; the install id, its row and its audit rows stay. */
export async function purgeOwnerEmails(
  db: D1Database,
  now: number,
): Promise<number> {
  // Counted from RETURNING: meta.changes also counts the row_version
  // trigger's own updates.
  const { results } = await db
    .prepare(PURGE_SQL)
    .bind(now - OWNER_EMAIL_RETENTION_MS)
    .all();
  const n = results.length;
  console.log("owner-email purged", `count=${n}`);
  return n;
}

function tasks(env: Env) {
  if ((env.OA_ENV !== "staging" && env.OA_ENV !== "prod") || !env.SHARED_TASKS)
    throw new Error("Shared tasks unavailable");
  return env.SHARED_TASKS;
}

// Ordinary control also purges retained shared data after promotion to
// dedicated. Require the no-hooks marker independently of current topology.
async function ordinaryTarget(env: Env, id: string) {
  if (
    !workspaceId(id) ||
    !(await env.PLATFORM_DB.prepare(
      "SELECT 1 FROM installs WHERE id=? AND test_hooks=0",
    )
      .bind(id)
      .first())
  )
    throw new Error("Invalid ordinary target");
  return tasks(env);
}

async function purgeWorkspace(
  env: Env,
  id: string,
  target: NonNullable<Env["REDLINE_TASKS"]>,
) {
  if (
    !workspaceId(id) ||
    !(await env.PLATFORM_DB.prepare(
      `SELECT 1 FROM installs i JOIN install_lifecycle l ON l.install_id=i.id
         WHERE i.id=? AND (i.state IN ('deleting','deleted') OR (l.deleted_at IS NOT NULL AND
         EXISTS (SELECT 1 FROM jobs j WHERE j.install_id=i.id AND j.kind='purge' AND j.status='running')))`,
    )
      .bind(id)
      .first())
  )
    throw new Error("Workspace not deleting");
  return target.purge(id);
}
async function closeWorkspace(
  env: Env,
  id: string,
  expireFixture: boolean,
  target: NonNullable<Env["REDLINE_TASKS"]>,
) {
  if (!workspaceId(id)) throw new Error("Invalid workspace");
  if (
    expireFixture &&
    (env.OA_ENV !== "staging" ||
      env.AUTH_BROKER_ORIGIN !== `https://auth.${STAGING_APP}` ||
      !(await env.PLATFORM_DB.prepare(`SELECT 1 FROM staging_fixtures f
        JOIN jobs j ON j.install_id=f.install_id
        WHERE f.install_id=? AND f.environment='staging' AND f.topology='shared' AND f.operator_hold=0
          AND f.expiry_started_at IS NOT NULL AND f.role_state IN ('disposable','retiring') AND f.migration_held=0
          AND j.kind='delete' AND j.status='running' AND j.actor_kind='system'
          AND j.actor_key='${FIXTURE_ACTOR}' AND j.signup_id IS f.signup_id
          AND ((${ENABLED}) OR (${STAGING_DB} AND ${RUN_OWNED}))`)
        .bind(id)
        .first()))
  )
    throw new Error("Invalid fixture close");
  if (expireFixture) await target.cutSessions(id, true);
  else await target.cutSessions(id);
}

function isolatedTasks(env: Env) {
  if (
    env.OA_ENV !== "staging" ||
    env.AUTH_BROKER_ORIGIN !== `https://auth.${STAGING_APP}` ||
    !env.REDLINE_TASKS
  )
    throw new Error("Isolated tasks unavailable");
  return env.REDLINE_TASKS;
}

// A released attempt must still be able to disconnect and purge. Recheck
// ownership without granting a serving lease or accepting an ordinary ID.
async function isolatedTarget(
  env: Env,
  id: string,
  vars?: TenantConfig["vars"],
  resume = false,
) {
  const target = isolatedTasks(env);
  if (!workspaceId(id)) throw new Error("Invalid isolated target");
  const row =
    await env.PLATFORM_DB.prepare(`SELECT f.run_id AS attempt, NULL AS signup, f.generation, f.slug FROM installs i JOIN staging_fixtures f
    ON i.id=f.install_id AND i.inputs_hash=f.signup_id AND i.slug=f.slug
    WHERE i.id=?1 AND f.environment='staging' AND f.role_state='disposable' AND f.role IS NULL
    AND f.provenance='create' AND f.purpose='run' AND f.created_by=?2
    AND f.slug IN ('rl-n-a-'||f.run_id,'rl-n-b-'||f.run_id,'rl-n-'||f.run_id)
    AND i.topology='shared' AND f.topology='shared' AND i.test_hooks=1
    UNION ALL SELECT NULL, f.signup_id, f.generation, f.slug FROM ${resume ? REGISTERED_SHARED : REGISTERED_TEARDOWN} AND i.id=?1`)
      .bind(id, REDLINE_ACTOR)
      .first<{
        attempt: string | null;
        signup: string | null;
        generation: number;
        slug: string;
      }>();
  if (
    !row ||
    (vars &&
      ((vars.REDLINE_ATTEMPT ?? null) !== row.attempt ||
        (vars.REDLINE_SIGNUP ?? null) !== row.signup ||
        (row.signup &&
          (registeredSlug(vars) !== row.slug ||
            Number(vars.REDLINE_GENERATION) !== row.generation))))
  )
    throw new Error("Invalid isolated target");
  return target;
}

// This control has no snapshot, transfer, migration or self-test RPCs.
export class RedlineControl extends WorkerEntrypoint<Env> {
  // Once a run closes the serving gateway refuses every request, including
  // token deletion. Only a matching unsealed mint may revoke the closed run.
  async compensateMint(id: string, jobId: string) {
    const target = await isolatedTarget(this.env, id);
    const closed =
      await this.env.PLATFORM_DB.prepare(`SELECT 1 FROM jobs j JOIN staging_fixtures f
      ON f.install_id=j.install_id AND f.signup_id=j.signup_id
      WHERE f.purpose='run' AND j.id=? AND j.install_id=? AND j.kind='redline_creds' AND j.actor_kind='oidc'
      AND j.actor_key=f.created_by AND j.status IN ('running','failed') AND j.sealed IS NULL
      AND (f.lease_id='released-'||f.signup_id OR f.expires_at<=? OR f.expiry_started_at IS NOT NULL)`)
        .bind(jobId, id, Date.now())
        .first();
    if (!closed) return false;
    await target.cutSessions(id, true);
    return true;
  }
  version() {
    return isolatedTasks(this.env).version();
  }
  async run(tenant: TenantConfig, cron: string, now: number) {
    if (
      !isolatedVars(tenant.vars) ||
      !["oa:resume", "oa:close-sockets", "oa:directory-disconnect"].includes(
        cron,
      )
    )
      throw new Error("Invalid isolated job");
    const id = tenant.installId;
    const target = await isolatedTarget(
      this.env,
      id,
      tenant.vars,
      cron === "oa:resume",
    );
    const props = withGates(
      this.ctx.exports as unknown as GateExports,
      id,
      tenant.vars.APP_HOST,
      this.env,
    )?.props;
    await target.run({ ...props, TENANT: configOf(tenant, id) }, cron, now);
  }
  async purge(id: string) {
    return purgeWorkspace(this.env, id, await isolatedTarget(this.env, id));
  }
  async cutSessions(id: string, expireFixture = false) {
    const target = await isolatedTarget(this.env, id);
    if (
      expireFixture &&
      (await interactiveCleanupJob(
        this.env.PLATFORM_DB,
        id,
        "delete",
        null,
        Date.now(),
      ))
    ) {
      await target.cutSessions(id, true);
      return;
    }
    await closeWorkspace(this.env, id, expireFixture, target);
  }
  async adminFetch(
    tenant: TenantConfig,
    path: string,
    method: "GET" | "POST" = "GET",
    bodyJson: string | null = null,
  ): Promise<AdminObservabilityRpcResponse> {
    assertAdminFetchArgs(path, method, bodyJson);
    if (!isolatedVars(tenant.vars)) throw new Error("Invalid isolated target");
    const target = await isolatedTarget(
      this.env,
      tenant.installId,
      tenant.vars,
      true,
    );
    if (typeof target.adminFetch !== "function")
      return { status: 404, body: "" };
    const props = withGates(
      this.ctx.exports as unknown as GateExports,
      tenant.installId,
      tenant.vars.APP_HOST,
      this.env,
    )?.props;
    try {
      return await target.adminFetch(
        {
          ...props,
          TENANT: {
            ...configOf(tenant, tenant.installId),
            expiresAt: Date.now() + 60_000,
          },
        },
        path,
        method,
        bodyJson,
      );
    } catch (e) {
      if (isRpcMethodMissing(e)) return { status: 404, body: "" };
      throw e;
    }
  }
}

function assertAdminFetchArgs(
  path: string,
  method: string,
  bodyJson: string | null,
): void {
  const isTelemetry =
    method === "GET" && path === ADMIN_TELEMETRY_PATH && bodyJson === null;
  const isRedeem =
    method === "POST" &&
    path === ADMIN_SUPPORT_ACCESS_REDEEM_PATH &&
    typeof bodyJson === "string" &&
    bodyJson.length > 0 &&
    bodyJson.length <= 4096;
  if (!isTelemetry && !isRedeem)
    throw new Error("Invalid admin observability request");
}

function isRpcMethodMissing(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return /not a function|does not implement|no such method|is undefined/i.test(
    e.message,
  );
}

function sharedRun(
  env: Env,
  gates: GateExports,
  tenant: TenantConfig,
  cron: string,
  now: number,
) {
  if (isolatedVars(tenant.vars)) throw new Error("Invalid ordinary target");
  const id = tenant.installId;
  const props = withGates(gates, id, tenant.vars.APP_HOST, env)?.props;
  return tasks(env).run({ ...props, TENANT: configOf(tenant, id) }, cron, now);
}

// Only the paused source of a running topology job may transfer data.
async function migrationTasks(
  env: Env,
  id: string,
  source: "dedicated" | "shared" | null,
) {
  if (
    !workspaceId(id) ||
    !(await env.PLATFORM_DB.prepare(`SELECT 1 FROM installs i JOIN install_status s ON s.install_id=i.id
    JOIN jobs j ON j.id=s.active_job_id WHERE i.id=? AND i.topology=coalesce(?,i.topology) AND s.state='active' AND i.state='active'
    AND i.test_hooks=0 AND s.serving_mode='paused' AND j.kind='update' AND j.status='running'
    AND json_extract(j.args,'$.action')=CASE i.topology WHEN 'shared' THEN 'migrate_to_dedicated' ELSE 'migrate_to_shared' END`)
      .bind(id, source)
      .first())
  )
    throw new Error("Invalid migration state");
  return tasks(env);
}

// Only the provisioner binds this entrypoint. Lifecycle jobs require broker
// gates even while the normal config endpoint refuses suspended workspaces.
export class SharedControl extends WorkerEntrypoint<Env> {
  async exportDo(tenant: DoTenant, kind: DoKind, name: string) {
    const t = await migrationTasks(this.env, tenant.installId, "shared");
    if (!t.exportDo) throw new Error("DO export unavailable");
    return t.exportDo(tenant, kind, name);
  }
  async importDo(
    tenant: DoTenant,
    kind: DoKind,
    name: string,
    payload: DoSnapshot,
  ) {
    const t = await migrationTasks(this.env, tenant.installId, "dedicated");
    if (!t.importDo) throw new Error("DO import unavailable");
    return t.importDo(tenant, kind, name, payload);
  }
  async exportSnapshot(id: string) {
    const t = await migrationTasks(this.env, id, "shared");
    if (!t.exportSnapshot) throw new Error("Snapshot unavailable");
    return t.exportSnapshot(id);
  }
  async importSnapshot(id: string, stream: ReadableStream<Uint8Array>) {
    const t = await migrationTasks(this.env, id, "dedicated");
    if (!t.importSnapshot) throw new Error("Snapshot unavailable");
    await t.importSnapshot(id, stream);
  }
  async verifySnapshot(id: string) {
    const t = await migrationTasks(this.env, id, null);
    if (!t.verifySnapshot) throw new Error("Snapshot unavailable");
    return t.verifySnapshot(id);
  }
  version() {
    return tasks(this.env).version();
  }
  async run(tenant: TenantConfig, cron: string, now: number) {
    if (
      !["oa:resume", "oa:close-sockets", "oa:directory-disconnect"].includes(
        cron,
      )
    )
      throw new Error("Invalid workspace job");
    await ordinaryTarget(this.env, tenant.installId);
    await sharedRun(
      this.env,
      this.ctx.exports as unknown as GateExports,
      tenant,
      cron,
      now,
    );
  }
  async purge(id: string) {
    return purgeWorkspace(this.env, id, await ordinaryTarget(this.env, id));
  }
  async cutSessions(id: string, expireFixture = false) {
    await closeWorkspace(
      this.env,
      id,
      expireFixture,
      await ordinaryTarget(this.env, id),
    );
  }
  async revokeAbandonedSelftestTokens(
    id: string,
    input: RevokeSelftestTokensInput,
  ): Promise<RevokeSelftestTokensResult> {
    if (!workspaceId(id)) throw new Error("Invalid workspace");
    const validated = validateSelftestRevokeInput(input);
    const row = await this.env.PLATFORM_DB.prepare(
      `SELECT s.signup_id
       FROM installs i
       JOIN install_status s ON s.install_id = i.id
       JOIN jobs j ON j.install_id = i.id
       WHERE i.id = ?1
         AND i.test_hooks = 0
         AND i.topology = 'shared'
         AND i.state = 'active'
         AND s.state = 'active'
         AND s.active_job_id = j.id
         AND j.id = ?2
         AND j.kind = 'update'
         AND j.status = 'running'
         AND json_extract(j.args, '$.action') = ?3`,
    )
      .bind(id, validated.jobId, SELFTEST_REVOKE_ACTION)
      .first<{ signup_id: string | null }>();
    if (!row?.signup_id) throw new Error("Invalid selftest revoke state");
    const checked = validateSelftestRevokeInput(
      validated,
      `ss-${row.signup_id}`,
    );
    const t = tasks(this.env);
    if (!t.revokeAbandonedSelftestTokens)
      throw new Error("Selftest revoke unavailable");
    return t.revokeAbandonedSelftestTokens(id, checked);
  }
  async hasActiveByokCredentials(id: string): Promise<boolean> {
    const t = await ordinaryTarget(this.env, id);
    if (!t.hasActiveByokCredentials)
      throw new Error("BYOK credential check unavailable");
    return t.hasActiveByokCredentials(id);
  }
  async adminFetch(
    tenant: TenantConfig,
    path: string,
    method: "GET" | "POST" = "GET",
    bodyJson: string | null = null,
  ): Promise<AdminObservabilityRpcResponse> {
    assertAdminFetchArgs(path, method, bodyJson);
    if (isolatedVars(tenant.vars)) throw new Error("Invalid ordinary target");
    const t = await ordinaryTarget(this.env, tenant.installId);
    if (typeof t.adminFetch !== "function") return { status: 404, body: "" };
    const props = withGates(
      this.ctx.exports as unknown as GateExports,
      tenant.installId,
      tenant.vars.APP_HOST,
      this.env,
    )?.props;
    try {
      return await t.adminFetch(
        { ...props, TENANT: configOf(tenant, tenant.installId) },
        path,
        method,
        bodyJson,
      );
    } catch (e) {
      if (isRpcMethodMissing(e)) return { status: 404, body: "" };
      throw e;
    }
  }
}

// Oldest first, at most eight workspaces every two minutes. One atomic
// claim per tick also fences duplicate cron deliveries. A failed daily run
// stays due and moves to the back of the queue like any other attempt.
export async function sharedMaintenance(
  env: Env,
  now: number,
  gates: GateExports,
) {
  if ((env.OA_ENV !== "staging" && env.OA_ENV !== "prod") || !env.SHARED_TASKS)
    return;
  const db = env.PLATFORM_DB;
  const rows = await db
    .prepare(`UPDATE shared_workspaces SET maintenance_at=?1 WHERE install_id IN (
    SELECT w.install_id FROM shared_workspaces w JOIN installs i ON i.id=w.install_id
    JOIN install_lifecycle l ON l.install_id=i.id
    WHERE w.maintenance_at<=?2 AND i.test_hooks=0 AND i.topology='shared' AND i.state='active' AND l.serving_mode='serving'
      AND l.suspended_at IS NULL AND l.deleted_at IS NULL
    ORDER BY w.maintenance_at,w.install_id LIMIT 8
  ) RETURNING install_id,daily_at`)
    .bind(now, now - 120000)
    .all<{ install_id: string; daily_at: number }>();
  if (!rows.results.length) return;
  const version = await tasks(env).version();
  if (!isReleaseVersion(version)) throw new Error("Invalid shared release");
  const daily = Math.floor((now - 197 * 60000) / DAY_MS) * DAY_MS + 197 * 60000;
  await Promise.all(
    rows.results.map(async ({ install_id: id, daily_at: last }) => {
      try {
        const tenant = await lookupTenant(env.TENANT_CONFIG, id);
        await sharedRun(env, gates, tenant, SYNC_JOB, now);
        if (last < daily) {
          await sharedRun(env, gates, tenant, CRON, now);
          await db
            .prepare(
              "UPDATE shared_workspaces SET daily_at=? WHERE install_id=? AND maintenance_at=?",
            )
            .bind(now, id, now)
            .run();
        }
        await db
          .prepare(
            "UPDATE installs SET version=?1 WHERE id=?2 AND topology='shared' AND version<>?1",
          )
          .bind(version, id)
          .run();
      } catch {
        console.error("shared maintenance failed");
      }
    }),
  );
}

export default {
  async scheduled(event, env, ctx) {
    const gates = ctx.exports as unknown as GateExports;
    if (event.cron === REVOKE_CRON) {
      // The monitor's dead-man (design v7 5.8), first and in its own try:
      // nothing after it can stop the write.
      try {
        await writeTick(env.PLATFORM_DB, event.scheduledTime);
      } catch {
        console.error("provapi tick failed db_error");
      }
      // The billing outage alert first, bounded (a 5 s check, 5 s per email)
      // and never throwing, so
      // a long revoke or sync tick can't starve it.
      await billingHealth(env, event.scheduledTime);
      await revokeTick(env, event.scheduledTime, { gates });
      if (env.SHARED_TASKS)
        ctx.waitUntil(
          sharedMaintenance(env, event.scheduledTime, gates).catch(() =>
            console.error("shared tick failed"),
          ),
        );
      // Own try: a sync run that aborts (D1, env) never fails the revoke tick.
      try {
        await directorySync(env, event.scheduledTime, gates);
      } catch {
        // directorySync's nightly() already logged a fixed line.
      }
      // The Provisioning API duties, after both, in their own try:
      // provapiTick isolates each duty and never throws (defense only). The
      // fleet is not one of them (cloud #264): only queue() below runs it.
      try {
        await provapiTick(env, event.scheduledTime);
      } catch {
        console.error("provapi duties failed exception");
      }
      return;
    }
    if (event.cron !== CRON) return;
    await nightly(env, event.scheduledTime, { gates });
    // Own try, after the nightly result is settled: it never changes it
    // (emailQuota logs one fixed line and doesn't throw; this catch is
    // defense only, unreachable today).
    let quota: QuotaOutcome = "failed";
    try {
      quota = await emailQuota(env, event.scheduledTime);
    } catch {
      console.error("email-quota failed http");
    }
    // "warn" opens the alert, "ok" clears it, a skip or failure leaves it;
    // an open alert reminds here once a day. stepAlert never throws.
    await stepAlert(
      env,
      alertFor("email_quota", env.OA_ENV),
      quota === "warn" ? true : quota === "ok" ? false : null,
      event.scheduledTime,
    );
    // H-DV: own try too; a D1 error here never changes the nightly result.
    try {
      await purgeOwnerEmails(env.PLATFORM_DB, event.scheduledTime);
    } catch {
      console.error("owner-email failed db");
    }
  },
  // oa-<p>-fleet-wake (cloud #264), its only queue: the platform deploy's
  // wake and every ManageInstall job's end; each batch is one fleet pass under
  // the fleet lease (provapi/wake.ts). Where the smoke is required the
  // only start of a fleet run; where it is off the tick's fleet duty
  // also runs one. A failed audit write leaves the batch for redelivery.
  async queue(batch, env) {
    await fleetWake(batch, env, Date.now());
  },
} satisfies ExportedHandler<Env>;
