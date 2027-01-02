import { createHash } from "node:crypto";
import {
  appHostFor,
  bundleSha256,
  type Cf,
  CfError,
  cfClient,
  ENV_PREFIX,
  isAppHost,
  isInstallId,
  isReleaseVersion,
  NAMESPACES,
  names,
  openFloor,
  openReleaseRecord,
  parseStrictJson,
  parseTemplate,
  platformNames,
  RECORD_FILE,
  r2ReleaseReader,
  retryBackoff,
  sha256Hex,
  TEST_HOOKS_DEFINE,
} from "@oa/provision";
import { InventoryInstallsSchema } from "@oa/provisioning-contract";
// The node-readable copy of RELEASE_PUBKEY (provision keeps its own in
// src/internal/gates.ts, not exported; a test there pins the two equal).
import {
  RELEASE_PUBKEY,
  RELEASE_RETIRED_PUBKEYS,
} from "../../../scripts/ci/release-pubkeys.mjs";
import {
  FETCH_TIMEOUT_MS,
  InfraError,
  noResponseCode,
  notResolved,
} from "./fetch-timeout.ts";
import { describeRes } from "./http.ts";
import {
  type RetryModeLagOpts,
  retryModeLag,
  retryTimeoutMs,
} from "./inventory-retry.ts";
import { note } from "./notes.ts";
import {
  NO_PROD_REASON,
  PRE_PROD_GUARD_REASON,
  RECOVERED_SUFFIX,
  RETRIED_REQUEST_PREFIX,
} from "./report.ts";
import { hostOf, routeOf } from "./resets.ts";
import {
  type ProdProbe,
  prodInventoryBearer,
  prodSecretsOf,
} from "./targets.ts";
import { callerRetries, freshAgent } from "./transport.ts";

// prodClean (manager-approved spec, 2026-10-26). The positive proof that no
// prod install can run test hooks: every published prod release is the
// signed `release` variant with the hooks define false, its bytes match the
// signed sha, and they hold none of the hook SQL; every prod install's
// /healthz has no testHooks and its script lists no hook secret or var, and
// no staging-only var (DOCS_PREVIEW).
// Configured with zero releases or zero installs is a pass (Manager, user's
// decision 2026-10-30); a probe missing its R2 or inventory config, or a
// missing releases bucket, is a fail, never not-applicable.

const API = "https://api.cloudflare.com/client/v4";
const PREFIX = "releases/";
/** Most record-less (staged) versions a clean prod bucket may hold. */
const MAX_STAGED = 5;
const FLOOR = "releases/floor.json";
const FLOOR_MAX_BYTES = 16 * 1024 * 1024;
const HOOK_NAMES = ["TEST_HOOK_KEY", "TEST_HOOKS"];
/** Staging-only names (open-artifacts#2641 DOCS_PREVIEW; #5706 LIBRARY_BENCH_INDEX). */
const STAGING_ONLY_NAMES = ["DOCS_PREVIEW", "LIBRARY_BENCH_INDEX"];
const SHARED_APP_SCRIPT = `${ENV_PREFIX.prod}shared-app`;
const MAX_KEYS = 200_000;

/**
 * How many releases, and how many installs, are checked at once. The probe
 * made every request one after another: 168 s and 139 s in the runs before
 * the guard's 180 s case timeout was hit (run 42707092416), and the time grows
 * with every release ever published (each costs a signed record, a template,
 * a module listing and every module, about one second) and with every
 * install (a script's secret list, /healthz, its settings). Concurrency
 * changes only how those same requests are spread in time: each is still made
 * once, so the total against the Cloudflare API is the same, and the limit
 * keeps the burst small.
 */
export const PROD_CLEAN_CONCURRENCY = 4;

/**
 * Newest recorded releases always full-verified by `releaseCheck: "sampled"`.
 */
export const PROD_CLEAN_RECENT_RELEASES = 5;

/**
 * Number of hourly UTC shards (0..23) across which older recorded releases
 * rotate under `releaseCheck: "sampled"`, guaranteeing 100% cryptographic
 * verification of every historical release every 24 hours.
 */
export const PROD_CLEAN_SAMPLE_SHARDS = 24;

/**
 * Stable UTC hour shard (`0..PROD_CLEAN_SAMPLE_SHARDS - 1`) derived solely
 * from `version` so publishing a new release mid-day never shifts older
 * versions across hours.
 */
export function releaseSampleShard(version: string): number {
  return (
    createHash("sha256").update(version).digest().readUInt32BE(0) %
    PROD_CLEAN_SAMPLE_SHARDS
  );
}

/**
 * Per-case vitest timeout for the full `guard > prod is clean` case in
 * `live/guard.test.ts` (Refs #990). Full historical release scans in
 * `oa-p-releases` at `PROD_CLEAN_CONCURRENCY = 4` took 8m 02s in
 * `prodclean-monitor` run 52428895372, exceeding `LIVE_TEST_TIMEOUT_MS`
 * (180 s). Matches `prodclean-monitor.yml`'s 15-minute job timeout and fits
 * cleanly inside the guard lane alongside `BUS_LANE_WORST_MS` (31m 05s) and
 * the `redline` job's 150-minute timeout.
 */
export const PROD_CLEAN_GUARD_TIMEOUT_MS = 15 * 60_000;

/**
 * Runs fn over every item, at most `limit` at once, in the order given. Every
 * item is run or the call throws: after the first failure nothing new starts,
 * the ones in flight finish, and one failure is thrown, by kind then index: a
 * finding (isVerdict) first, then any other failure, then infra (InfraError,
 * or a Cloudflare read with no response). A partial result is never returned.
 */
export async function forEachLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
  isVerdict: (error: unknown) => boolean = () => false,
): Promise<void> {
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError(
      `forEachLimit: limit must be a positive integer, not ${limit}`,
    );
  let next = 0;
  let stop = false;
  const failures: { at: number; error: unknown }[] = [];
  const worker = async () => {
    while (!stop && next < items.length) {
      const at = next++;
      try {
        await fn(items[at] as T);
      } catch (error) {
        failures.push({ at, error });
        stop = true;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  // Rank by kind, then by index: a finding (the probe found something dirty)
  // first, then any other failure, then infra (no verdict either way: an
  // InfraError, or a Cloudflare read that got no response, which includes a
  // 429 cfClient saw as "network"). Never trade a known dirty result for an
  // infra one.
  const tier = (e: unknown) =>
    isVerdict(e)
      ? 0
      : e instanceof InfraError || (e instanceof CfError && e.status === 0)
        ? 2
        : 1;
  failures.sort((a, b) => tier(a.error) - tier(b.error) || a.at - b.at);
  const first = failures[0];
  if (first) throw first.error;
}

/** A failure that is the probe's verdict: a dirty release or a dirty install. */
const isDirty = (e: unknown): boolean =>
  e instanceof ProdDirty &&
  (e.code === "release_dirty" || e.code === "install_dirty");

/**
 * Hook SQL only the redline bundle carries. Same strings as
 * apps/server/test/node/test-hooks-strip.test.ts MARKERS (a unit test pins
 * them equal).
 */
export const HOOK_SQL_MARKERS = [
  "substr(fu.email, length(fu.email) - length(?5)) <> '@' || ?5",
  "where substr(?1, 1, 5) = 'test-'",
  "and exists (select 1 from spaces where id = ?1 and kind = 'shared' and deleted_at is null)",
];

/** Every way prodClean fails; the only text a public log may carry. */
export const PROD_CLEAN_CODES = [
  "not_configured",
  "inventory_unconfigured",
  "bucket_missing",
  "release_dirty",
  "install_dirty",
  "inventory_bad",
  "unreachable",
] as const;
export type ProdCleanCode = (typeof PROD_CLEAN_CODES)[number];

/** The detail (`message`, at most 200) goes only to inventory's POST /prodclean. */
export class ProdDirty extends Error {
  override name = "ProdDirty";
  readonly code: ProdCleanCode;
  readonly installId?: string;
  constructor(code: ProdCleanCode, message: string, installId?: string) {
    super(message.slice(0, 200));
    this.code = code;
    if (installId !== undefined) this.installId = installId;
  }
}

/**
 * The prod inventory's one fixed answer to a verified caller while the
 * platform schema is absent (before the prod platform deploy): HTTP 503,
 * body exactly {"error":"schema_missing"}. prodClean still fails it
 * (inventory_bad); only the red-line guard, and only while the prod admin
 * host does not resolve, reads it as pre-prod.
 */
export class InventorySchemaMissing extends ProdDirty {
  override name = "InventorySchemaMissing";
  constructor() {
    super("inventory_bad", "prodClean inventory: 503 schema_missing");
  }
}

/** True only for 503 with a JSON body that is exactly {"error":"schema_missing"}. */
export function isSchemaMissing(status: number, text: string): boolean {
  if (status !== 503) return false;
  try {
    const v = JSON.parse(text);
    return (
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      Object.keys(v).length === 1 &&
      v.error === "schema_missing"
    );
  } catch {
    return false;
  }
}

/** The one line a public log shows: `prod-clean: pass` or `prod-clean: fail (<code>)`. */
export const prodCleanLine = (failCode?: string) =>
  failCode === undefined
    ? "prod-clean: pass"
    : `prod-clean: fail (${failCode})`;
export const PROD_CLEAN_LINE_RE =
  /^prod-clean: (pass|fail \([a-z][a-z0-9_]{0,39}\))$/;

export type ProdResult = {
  level: "pass";
  releases: number;
  installs: number;
  /** Versions with files but no record: staged before the gate (cloud #329), skipped. */
  staged?: string[];
};

/** A 429 is retried this many times per request (Retry-After honoured). */
export const CF_429_RETRIES = 3;
/** Every 429 wait is at least this long, whatever Retry-After says. */
export const CF_429_MIN_WAIT_MS = 1000;
/** One 429 wait never exceeds this, whatever Retry-After says. */
export const CF_429_MAX_WAIT_MS = 20_000;
/**
 * All 429 waits of one scan together never exceed this: with the guard's
 * 180 s case limit (LIVE_TEST_TIMEOUT_MS) a scan that waits longer would
 * time out as a plain failure, so past the budget a 429 is infra at once.
 */
export const CF_429_WAIT_BUDGET_MS = 40_000;

const HTTP_DATE_RE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Retry-After as milliseconds: only digits (delta-seconds) or an HTTP date
 * (IMF-fixdate); anything else, a sign or a fraction included, is undefined.
 */
export function retryAfterMs(
  v: string | null,
  now: number = Date.now(),
): number | undefined {
  if (v === null) return undefined;
  const t = v.trim();
  if (/^\d{1,9}$/.test(t)) return Number(t) * 1000;
  if (!HTTP_DATE_RE.test(t)) return undefined;
  const at = Date.parse(t);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Sleeps `ms`; true if `signal` aborted first (or already had). */
async function retryAborted(
  advance: ((ms: number) => Promise<void>) | undefined,
  ms: number,
  signal: AbortSignal | null | undefined,
): Promise<boolean> {
  if (!advance)
    return retryBackoff(ms, signal).then(
      () => false,
      () => true,
    );
  if (!signal) return advance(ms).then(() => false);
  if (signal.aborted) return true;
  let onAbort = () => {};
  const aborted = new Promise<true>((r) => {
    onAbort = () => r(true);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      advance(ms).then(() => false as const),
      aborted,
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * The fetch every prodClean request goes through. On a 429 from the
 * Cloudflare API it waits Retry-After (else 1 s, 2 s, 4 s; never under 1 s,
 * never over a cap, and within a budget for the whole scan) and retries. The
 * wait honours the caller's abort signal. When the retries or the budget run
 * out, or the signal aborts during a wait, it throws an InfraError and
 * refuses every later Cloudflare request unsent, so the scan stops at once
 * instead of hammering a limited API: a 429 is no verdict on prod.
 */
export function cfApiFetch(
  f: typeof fetch,
  o: { sleep?: (ms: number) => Promise<void>; waitBudgetMs?: number } = {},
) {
  let budget = o.waitBudgetMs ?? CF_429_WAIT_BUDGET_MS;
  let limited: InfraError | undefined;
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (!url.startsWith(`${API}/`)) return f(input, init);
    for (let i = 0; ; i++) {
      if (limited) throw limited;
      const res = await f(input, init);
      if (res.status !== 429) return res;
      await res.body?.cancel().catch(() => {});
      const asked = retryAfterMs(res.headers.get("retry-after"));
      const wait = Math.max(
        CF_429_MIN_WAIT_MS,
        Math.min(asked ?? 1000 * 2 ** i, CF_429_MAX_WAIT_MS),
      );
      if (i >= CF_429_RETRIES || wait > budget) {
        limited = new InfraError(
          `prodClean Cloudflare API answered 429 (rate limited) after ${i} ${i === 1 ? "retry" : "retries"}`,
        );
        throw limited;
      }
      budget -= wait;
      note(`${RETRIED_REQUEST_PREFIX}429 GET (prodClean Cloudflare API)`);
      if (await retryAborted(o.sleep, wait, init?.signal)) {
        limited = new InfraError(
          "prodClean Cloudflare API answered 429 (rate limited) and the read's time ran out while waiting",
        );
        throw limited;
      }
    }
  }) as typeof fetch;
  return {
    fetch: wrapped,
    /** The InfraError a spent 429 budget raised, if one did. */
    limited: () => limited,
  };
}

export interface ProdCleanOpts {
  /** Every request (Cloudflare API, inventory, /healthz) goes through this (tests). */
  fetch?: typeof fetch;
  /** The prod release public key (tests sign with their own). */
  pubkey?: string | readonly string[];
  /**
   * The inventory's GitHub OIDC bearer (a JWT the caller minted for the prod
   * inventory's audience). The only inventory credential (inventory accepts
   * no stored key); without it the probe is inventory_unconfigured. A
   * function is called right before /installs, after the release scan, so a
   * short-lived JWT is fresh when used.
   */
  inventoryBearer?: string | (() => Promise<string>);
  /** Each try's bound on an inventory, /healthz or settings read (tests). */
  readMs?: number;
  /** The 429 and mode_lag waits (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Clock for bounded mode_lag waits (tests). */
  now?: () => number;
  /** All 429 waits of the scan together (tests; default CF_429_WAIT_BUDGET_MS). */
  waitBudgetMs?: number;
  /**
   * Release-bucket check scope:
   * - `"all"` (default, used by nightly guard) lists and verifies every
   *   historical prod release;
   * - `"sampled"` (used by hourly prodclean-monitor, cloud #1204) verifies
   *   the signed floor, enforces all bucket-wide key/variant/staged invariants,
   *   and cryptographically verifies the newest `PROD_CLEAN_RECENT_RELEASES`
   *   recorded versions + an hourly rotating `1 / PROD_CLEAN_SAMPLE_SHARDS`
   *   slice of older versions (100% coverage every 24 hours) + any recorded
   *   version currently running on a live prod install;
   * - `"floor"` (per-release staging smoke, cloud #641) verifies only the
   *   signed prod `releases/floor.json` in O(1) with no bucket listing.
   */
  releaseCheck?: "all" | "sampled" | "floor";
}

async function checkFloor(
  cf: Cf,
  bucket: string,
  pubkey: string | readonly string[],
): Promise<void> {
  const got = await cf.r2ObjectGet(bucket, FLOOR, {
    maxBytes: FLOOR_MAX_BYTES,
  });
  if (!got) {
    // r2ObjectGet turns both a missing bucket and a missing object into null;
    // a single exact-prefix list distinguishes bucket_missing from a missing floor.
    try {
      await cf.r2ObjectList(bucket, FLOOR);
    } catch (e) {
      if (e instanceof CfError && e.status === 404)
        throw new ProdDirty(
          "bucket_missing",
          `releases bucket ${bucket} missing`,
        );
      throw e;
    }
    throw new ProdDirty("release_dirty", `release floor (${FLOOR}) is missing`);
  }
  try {
    const stored = parseStrictJson(
      new TextDecoder("utf-8", { fatal: true }).decode(got.bytes),
    );
    openFloor(stored, pubkey, "prod");
  } catch {
    throw new ProdDirty(
      "release_dirty",
      "release floor: the signed floor does not verify",
    );
  }
}

async function listKeys(cf: Cf, bucket: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    let page: Awaited<ReturnType<Cf["r2ObjectList"]>>;
    try {
      page = await cf.r2ObjectList(bucket, PREFIX, cursor);
    } catch (e) {
      // A configured probe whose releases bucket is missing: fail.
      if (e instanceof CfError && e.status === 404)
        throw new ProdDirty(
          "bucket_missing",
          `releases bucket ${bucket} missing`,
        );
      throw e;
    }
    for (const o of page.objects) out.push(o.key);
    if (out.length > MAX_KEYS)
      throw new ProdDirty("release_dirty", "releases bucket: too many keys");
    if (!page.truncated || !page.cursor) return out;
    cursor = page.cursor;
  }
}

/** The (version, variant) pairs under releases/; any other key shape is dirty. */
function releasesOf(keys: string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const k of keys) {
    if (k === FLOOR) continue;
    const m = /^releases\/([^/]+)\/([^/]+)\/.+$/.exec(k);
    if (!m)
      throw new ProdDirty(
        "release_dirty",
        `releases bucket: unexpected key ${k.slice(0, 80)}`,
      );
    const [, version = "", variant = ""] = m;
    const s = out.get(version) ?? new Set<string>();
    s.add(variant);
    out.set(version, s);
  }
  return out;
}

async function verifiedRecord(
  cf: Cf,
  version: string,
  pubkey: string | readonly string[],
) {
  const reader = r2ReleaseReader(cf, "prod");
  const what = `release ${version.slice(0, 40)}`;
  const signed = await reader.record(version, "release");
  if (!signed)
    throw new ProdDirty("release_dirty", `${what}: no ${RECORD_FILE}`);
  let rec: ReturnType<typeof openReleaseRecord>;
  try {
    rec = openReleaseRecord(signed, pubkey, "prod");
  } catch {
    throw new ProdDirty(
      "release_dirty",
      `${what}: the signed record does not verify`,
    );
  }
  if (rec.version !== version || rec.variant !== "release")
    throw new ProdDirty(
      "release_dirty",
      `${what}: the record is not this version's release variant`,
    );
  if (rec.defines[TEST_HOOKS_DEFINE] !== false)
    throw new ProdDirty(
      "release_dirty",
      `${what}: ${TEST_HOOKS_DEFINE} is not false`,
    );
  return { reader, rec, what };
}

async function checkRelease(
  cf: Cf,
  version: string,
  pubkey: string | readonly string[],
): Promise<void> {
  const { reader, rec, what } = await verifiedRecord(cf, version, pubkey);
  const bundle = await reader.modules(version, "release");
  if (bundleSha256(bundle) !== rec.sha256)
    throw new ProdDirty(
      "release_dirty",
      `${what}: the bundle sha does not match the record`,
    );
  scanModules(bundle, what);
}

function scanModules(
  bundle: { modules: { name: string; bytes: Uint8Array }[] },
  what: string,
): void {
  const dec = new TextDecoder();
  for (const m of bundle.modules) {
    const text = dec.decode(m.bytes);
    for (const marker of HOOK_SQL_MARKERS)
      if (text.includes(marker))
        throw new ProdDirty(
          "release_dirty",
          `${what}: module ${m.name.slice(0, 60)} holds hook SQL`,
        );
  }
}

/** Dotted-numeric order; a non-numeric part sorts as 0 (never throws). */
function versionCmp(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Deterministic newest-first ordering by versionCmp, tie-breaking lexicographically. */
function sortVersionsNewestFirst(versions: readonly string[]): string[] {
  return [...versions].sort(
    (a, b) => versionCmp(b, a) || (a < b ? -1 : a > b ? 1 : 0),
  );
}

/** True when the staged version's files could not all be read yet (an upload may still be in flight). */
async function checkStaged(cf: Cf, version: string): Promise<boolean> {
  let bundle: Awaited<
    ReturnType<ReturnType<typeof r2ReleaseReader>["modules"]>
  >;
  try {
    bundle = await r2ReleaseReader(cf, "prod").modules(version, "release");
  } catch {
    return true;
  }
  // Scan what was read; a missing main module means the upload is unfinished.
  scanModules(bundle, `release ${version.slice(0, 40)} (staged)`);
  return !bundle.modules.some((m) => m.name === bundle.mainModule);
}

/**
 * One read, with one retry on a new connection when it got no HTTP response
 * (a timeout, or a socket code: noResponseCode). Run 41914116734's guard
 * failed on a timeout while prod was clean (#1133). No response twice is
 * InfraError: never a pass, never a verdict. Any HTTP response is returned
 * as is, a 5xx included (never retried here). Each retry is a note, counted
 * on the report's Resets line.
 */
async function read(
  f: typeof fetch,
  url: string,
  init: RequestInit,
  what: string,
  ms: number,
  maxTries = 2,
): Promise<{ res: Response; text: string }> {
  const u = new URL(url);
  const where = `GET ${routeOf(u.pathname)} host ${hostOf(u.origin)} (prodClean ${what})`;
  let first = "";
  for (let i = 0; i < maxTries; i++) {
    const timeout = AbortSignal.timeout(ms);
    const agent = i > 0 ? freshAgent() : undefined;
    try {
      const res = await f(
        url,
        callerRetries({
          ...init,
          signal: timeout,
          ...(agent ? { dispatcher: agent } : {}),
        } as RequestInit),
      );
      // The bound covers the body: a body that stalls is no response too.
      const text = await res.text();
      if (i > 0)
        note(`${RETRIED_REQUEST_PREFIX}${first} ${where}${RECOVERED_SUFFIX}`);
      return { res, text };
    } catch (e) {
      const name = (e as Error)?.name;
      const why =
        timeout.aborted || name === "TimeoutError"
          ? "timeout"
          : noResponseCode(e);
      if (!why) throw e;
      if (i < maxTries - 1) {
        first = why;
        continue;
      }
      if (maxTries === 1)
        throw new InfraError(`prodClean ${what} got no response (${why})`, {
          cause: e,
        });
      note(`${RETRIED_REQUEST_PREFIX}${first} ${where}; failed again (${why})`);
      throw new InfraError(
        `prodClean ${what} got no response twice (${first}, then ${why})`,
        { cause: e },
      );
    } finally {
      agent?.close().catch(() => {});
    }
  }
  throw new Error("unreachable");
}

async function getJson(
  f: typeof fetch,
  url: string,
  token: string | null | (() => Promise<string>),
  what: string,
  fail: { code: ProdCleanCode; installId?: string },
  ms: number = FETCH_TIMEOUT_MS,
  modeLagRetry?: RetryModeLagOpts,
): Promise<Record<string, unknown>> {
  const attempt = async (remainingMs?: () => number) => {
    const bearer = typeof token === "function" ? await token() : token;
    const timeoutMs = retryTimeoutMs(ms, remainingMs);
    const { res, text } = await read(
      f,
      url,
      {
        redirect: "manual",
        ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}),
      },
      what,
      timeoutMs,
      remainingMs === undefined ? 2 : 1,
    );
    return { res, status: res.status, text };
  };
  const { res, text } = modeLagRetry
    ? await retryModeLag(attempt, modeLagRetry)
    : await attempt();
  if (fail.code === "inventory_bad" && isSchemaMissing(res.status, text))
    throw new InventorySchemaMissing();
  if (res.status !== 200)
    throw new ProdDirty(
      fail.code,
      `prodClean ${what}: ${describeRes(res, text)}`,
      fail.installId,
    );
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object") throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new ProdDirty(
      fail.code,
      `prodClean ${what}: not JSON (${describeRes(res, text)})`,
      fail.installId,
    );
  }
}

/** The script's secret names and settings bindings hold no hook or staging-only name. */
type Get = (
  url: string,
  token: string | null,
  what: string,
  fail: { code: ProdCleanCode; installId?: string },
) => Promise<Record<string, unknown>>;

type Binding = Record<string, unknown> & { name: string };
type ClassBinding = { name: string; class_name: string };

type ScriptTarget = { kind: "namespace"; ns: string } | { kind: "account" };

async function checkScript(
  get: Get,
  accountId: string,
  token: string,
  target: ScriptTarget,
  script: string,
  label: string,
  secretNames: string[],
  installId?: string,
): Promise<Binding[]> {
  const dirty = (msg: string) =>
    new ProdDirty("install_dirty", `prodClean ${label}: ${msg}`, installId);
  const base =
    target.kind === "account"
      ? `${API}/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}`
      : `${API}/accounts/${accountId}/workers/dispatch/namespaces/${encodeURIComponent(target.ns)}/scripts/${encodeURIComponent(script)}`;
  const set = await get(`${base}/settings`, token, `${label} settings`, {
    code: "unreachable",
    ...(installId !== undefined ? { installId } : {}),
  });
  const bindings = (set.result as { bindings?: Binding[] } | undefined)
    ?.bindings;
  if (
    set.success !== true ||
    !Array.isArray(bindings) ||
    bindings.some((b) => !b || typeof b.name !== "string" || !b.name) ||
    new Set(bindings.map((b) => b.name)).size !== bindings.length
  )
    throw dirty("settings unreadable");
  for (const n of [...secretNames, ...bindings.map((b) => b.name)])
    if (HOOK_NAMES.includes(String(n)))
      throw dirty(`script lists ${String(n)}`);
    else if (STAGING_ONLY_NAMES.includes(String(n)))
      throw dirty(`script lists ${String(n)} (staging only)`);
  return bindings;
}

// The public schema intentionally strips newer keys on older pins. Read the
// additive fields from the same raw rows, after validating the base schema.
// Never switch an individual row back to legacy on missing/bad evidence.
function readInstalls(body: Record<string, unknown>) {
  const inv = InventoryInstallsSchema.safeParse(body);
  const bad = () =>
    new ProdDirty(
      "inventory_bad",
      "prodClean inventory: invalid deployment mapping",
    );
  if (!inv.success)
    throw new ProdDirty(
      "inventory_bad",
      "prodClean inventory: not the installs schema",
    );
  const raw = body.installs as Record<string, unknown>[];
  if (Object.hasOwn(body, "topologyVersion") && body.topologyVersion !== 1)
    throw bad();
  const legacy =
    body.topologyVersion === undefined &&
    raw.every(
      (r) => !Object.hasOwn(r, "topology") && !Object.hasOwn(r, "version"),
    );
  return inv.data.installs.map((row, i) => {
    const { topology, version } = raw[i];
    // Both wire formats already expose the two hosts. Never turn a
    // mismatched pair or a foreign origin into a health probe.
    if (
      row.mode === "serving" &&
      (!isAppHost(row.appHost, "prod") ||
        !row.contentHost ||
        row.contentHost === row.appHost ||
        appHostFor(row.contentHost, "prod") !== row.appHost)
    )
      throw bad();
    if (!legacy) {
      if (
        topology !== "dedicated" &&
        topology !== "shared" &&
        !(row.appHost === null && topology === undefined)
      )
        throw bad();
      if (
        (row.state === "active" && row.mode === null) ||
        (row.state === "suspended" && row.mode !== "paused") ||
        (row.state === "deleted" && row.mode === "serving")
      )
        throw bad();
      if (
        row.mode === "serving" &&
        topology === "dedicated" &&
        !isReleaseVersion(version)
      )
        throw bad();
    }
    return { ...row, topology, version, legacy };
  });
}

// A tag on an uploaded version says nothing about which version serves.
// Require one active version at 100%, then read that exact version's tag.
async function liveVersion(
  get: Get,
  accountId: string,
  token: string,
  script: string,
): Promise<string> {
  const base = `${API}/accounts/${accountId}/workers/scripts/${script}`;
  const api = async (path: string) => {
    const response = await get(`${base}/${path}`, token, `${script} ${path}`, {
      code: "unreachable",
    });
    if (response.success !== true)
      throw new ProdDirty(
        "unreachable",
        `prodClean ${script}: version unreadable`,
      );
    return response.result as Record<string, unknown> | undefined;
  };
  const deployments = (await api("deployments"))?.deployments;
  const bad = () =>
    new ProdDirty(
      "install_dirty",
      `prodClean ${script}: missing, split or untagged deployment`,
    );
  if (
    !Array.isArray(deployments) ||
    !deployments.length ||
    deployments.some(
      (d) =>
        typeof d?.created_on !== "string" ||
        !Number.isFinite(Date.parse(d.created_on)),
    )
  )
    throw bad();
  const [current, previous] = deployments.sort(
    (a, b) => Date.parse(b.created_on) - Date.parse(a.created_on),
  );
  const versions = current.versions;
  if (
    (previous &&
      Date.parse(previous.created_on) === Date.parse(current.created_on)) ||
    !Array.isArray(versions) ||
    versions.length !== 1 ||
    versions[0]?.percentage !== 100
  )
    throw bad();
  const id = versions[0].version_id;
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
  )
    throw bad();
  const version = await api(`versions/${id}`);
  const tag = (version?.annotations as Record<string, unknown> | undefined)?.[
    "workers/tag"
  ];
  if (
    version?.id !== id ||
    typeof tag !== "string" ||
    !/^v\d+\.\d+\.\d+$/.test(tag)
  )
    throw bad();
  return tag.slice(1);
}

function checkClasses(
  bindings: Binding[],
  classes: ClassBinding[],
  script: string,
  installId?: string,
) {
  const local = bindings.filter((b) => b.type === "durable_object_namespace");
  if (
    !classes.length ||
    local.length !== classes.length ||
    classes.some(
      (c) =>
        !local.some(
          (b) =>
            b.name === c.name &&
            b.class_name === c.class_name &&
            (b.script_name == null || b.script_name === script),
        ),
    )
  )
    throw new ProdDirty(
      "install_dirty",
      `prodClean ${script}: wrong Durable Object class path`,
      installId,
    );
}

// A dedicated install can legitimately trail the platform. Use the template
// signed for its own version, never the classes in the candidate checkout.
async function dedicatedClasses(
  cf: Cf,
  version: string,
  pubkey: string | readonly string[],
): Promise<ClassBinding[]> {
  const { reader, rec, what } = await verifiedRecord(cf, version, pubkey);
  const bytes = await reader.template(version, "release");
  if (sha256Hex(bytes) !== rec.templateSha256)
    throw new ProdDirty("release_dirty", `${what}: template hash mismatch`);
  const classes = parseTemplate(new TextDecoder().decode(bytes)).durable_objects
    ?.bindings;
  if (
    !Array.isArray(classes) ||
    !classes.every(
      (c) => typeof c?.name === "string" && typeof c.class_name === "string",
    )
  )
    throw new ProdDirty("release_dirty", `${what}: invalid class bindings`);
  return classes;
}

/**
 * pass, or throws ProdDirty (fail). An undefined probe (no R2 config) and a
 * probe without its inventory URL or bearer fail before any request.
 */
export async function prodClean(
  p: ProdProbe | undefined,
  o: ProdCleanOpts = {},
): Promise<ProdResult> {
  if (!p) throw new ProdDirty("not_configured", "prod probe not configured");
  const api = cfApiFetch(o.fetch ?? fetch, {
    ...(o.sleep ? { sleep: o.sleep } : {}),
    ...(o.waitBudgetMs !== undefined ? { waitBudgetMs: o.waitBudgetMs } : {}),
  });
  try {
    const r = await scan(p, o, api.fetch);
    // A 429 that was swallowed on the way must not leave a pass behind.
    const spent = api.limited();
    if (spent) throw spent;
    return r;
  } catch (e) {
    // A spent 429 budget is infra, whatever error it caused on the way
    // (cfClient turns a throwing fetch into "network"); a finding outranks it.
    const infra = api.limited();
    if (infra && !(e instanceof ProdDirty)) throw infra;
    throw e;
  }
}

async function scan(
  p: ProdProbe,
  o: ProdCleanOpts,
  f: typeof fetch,
): Promise<ProdResult> {
  const s = prodSecretsOf(p);
  const get: Get = (url, token, what, fail) =>
    getJson(f, url, token, what, fail, o.readMs);
  const pubkey = o.pubkey ?? [
    RELEASE_PUBKEY.prod,
    ...RELEASE_RETIRED_PUBKEYS.prod,
  ];
  // Only a GitHub OIDC JWT for the prod inventory's audience (the caller's,
  // else the one the red-line job wrote to the secrets dir); never the
  // stored inventory key, which inventory rejects.
  const bearer = async () =>
    typeof o.inventoryBearer === "function"
      ? await o.inventoryBearer()
      : (o.inventoryBearer ??
        (await prodInventoryBearer(p)) ??
        s.inventoryBearer);
  const configured =
    typeof o.inventoryBearer === "function" || (await bearer()) !== undefined;
  if (!p.inventoryUrl || !configured)
    throw new ProdDirty(
      "inventory_unconfigured",
      "prod probe: inventory not configured",
    );

  // 1. Releases: full scan (`"all"`, default) checks every historical prod
  // release; `"sampled"` (hourly prodclean-monitor, cloud #1204) checks the
  // signed floor, all bucket-wide key/variant/staged invariants, the newest
  // PROD_CLEAN_RECENT_RELEASES versions, an hourly 1/24 rotating slice of
  // older versions, and any recorded version currently serving live prod
  // installs; `"floor"` (per-release staging smoke, cloud #641) checks only
  // the signed prod floor in O(1) without listing the bucket.
  const r2 = cfClient({ accountId: p.accountId, token: s.r2Token, fetch: f });
  const bucket = platformNames("prod").releases;
  let releaseCount = 0;
  let staged: string[] = [];
  const recordedSet = new Set<string>();
  const checkedReleases = new Set<string>();
  if (o.releaseCheck === "floor") {
    await checkFloor(r2, bucket, pubkey);
  } else {
    const keys = await listKeys(r2, bucket);
    if (o.releaseCheck === "sampled" && keys.length > 0) {
      await checkFloor(r2, bucket, pubkey);
    }
    const releases = releasesOf(keys);
    for (const [version, variants] of releases)
      for (const v of variants)
        if (v !== "release")
          throw new ProdDirty(
            "release_dirty",
            `release ${version.slice(0, 40)}: variant ${v.slice(0, 20)} in prod`,
          );
    // A version with files but no record is staged: skipped and listed. A record
    // without its files, or any other odd shape, still fails in checkRelease.
    const recorded = new Set(keys);
    staged = [...releases.keys()].filter(
      (v) => !recorded.has(`releases/${v}/release/${RECORD_FILE}`),
    );
    const recordedVs = [...releases.keys()].filter((v) => !staged.includes(v));
    if (staged.length > MAX_STAGED)
      throw new ProdDirty(
        "release_dirty",
        `releases bucket: ${staged.length} staged versions (max ${MAX_STAGED})`,
      );
    for (const v of staged) {
      const vs = releases.get(v);
      if (vs?.size !== 1 || !vs.has("release"))
        throw new ProdDirty(
          "release_dirty",
          `release ${v.slice(0, 40)}: a staged version holds only the release variant`,
        );
    }
    for (const v of staged)
      if (recordedVs.some((r) => versionCmp(v, r) <= 0))
        throw new ProdDirty(
          "release_dirty",
          `release ${v.slice(0, 40)}: no ${RECORD_FILE} and not newer than every recorded version`,
        );
    const incomplete: string[] = [];
    await forEachLimit(
      staged,
      PROD_CLEAN_CONCURRENCY,
      async (v) => {
        if (await checkStaged(r2, v)) incomplete.push(v);
      },
      isDirty,
    );
    if (incomplete.length)
      console.log(
        `prodClean: staged, incomplete: ${incomplete
          .map((v) => v.slice(0, 40))
          .sort()
          .join(", ")}`,
      );
    if (staged.length)
      console.log(
        `prodClean: staged (no record): ${staged
          .map((v) => v.slice(0, 40))
          .sort()
          .join(", ")}`,
      );
    if (o.releaseCheck === "sampled") {
      for (const v of recordedVs) recordedSet.add(v);
      const sorted = sortVersionsNewestFirst(recordedVs);
      const recent = sorted.slice(0, PROD_CLEAN_RECENT_RELEASES);
      const older = sorted.slice(PROD_CLEAN_RECENT_RELEASES);
      const utcHour = new Date((o.now ?? Date.now)()).getUTCHours();
      const sampledOlder = older.filter(
        (version) => releaseSampleShard(version) === utcHour,
      );
      const toVerify = [...recent, ...sampledOlder];
      for (const v of toVerify) checkedReleases.add(v);
      await forEachLimit(
        toVerify,
        PROD_CLEAN_CONCURRENCY,
        (version) => checkRelease(r2, version, pubkey),
        isDirty,
      );
      releaseCount = checkedReleases.size;
    } else {
      await forEachLimit(
        recordedVs,
        PROD_CLEAN_CONCURRENCY,
        (version) => checkRelease(r2, version, pubkey),
        isDirty,
      );
      releaseCount = releases.size - staged.length;
    }
  }

  // 2. Installs: no hooks reachable, no hook secret or var. The bearer is
  // read now, not before the scan: the JWT lives 5 minutes (re-minted near
  // expiry by the red-line job).
  const bearerNow = async () => {
    const b = await bearer();
    if (!b)
      throw new ProdDirty(
        "inventory_unconfigured",
        "prod probe: inventory not configured",
      );
    return b;
  };
  const rows = readInstalls(
    await getJson(
      f,
      `${p.inventoryUrl}/installs`,
      bearerNow,
      "inventory",
      { code: "inventory_bad" },
      o.readMs,
      { wait: o.sleep, now: o.now },
    ),
  );
  const scripts = cfClient({
    accountId: p.accountId,
    token: s.scriptsToken,
    fetch: f,
  });
  const ns = NAMESPACES.prod;
  const classes = new Map<string, Promise<ClassBinding[]>>();
  let sharedAppChecked: Promise<string> | undefined;
  const checkSharedApp = () => {
    sharedAppChecked ??= (async () => {
      const account = { kind: "account" } as const;
      const inspect = (script: string, secrets: string[]) =>
        checkScript(
          get,
          p.accountId,
          s.scriptsToken,
          account,
          script,
          script,
          secrets,
        );
      const app = await inspect(
        SHARED_APP_SCRIPT,
        await scripts
          .secretList(account, SHARED_APP_SCRIPT)
          .catch((e: unknown) => {
            if (e instanceof CfError && e.status === 404)
              throw new ProdDirty(
                "install_dirty",
                "prodClean shared App: missing Worker (404)",
              );
            throw e;
          }),
      );
      checkClasses(
        app,
        [
          { name: "WORKSPACE_DB", class_name: "WorkspaceDbDO" },
          { name: "BUS_HUB", class_name: "BusHub" },
          { name: "ARTIFACT_RUNTIME", class_name: "ArtifactRuntime" },
          { name: "DIRECTORY_SYNC", class_name: "DirectorySync" },
          { name: "USER_PRESENCE", class_name: "UserPresence" },
          { name: "STREAM_HUB", class_name: "StreamHub" },
          // prodClean runs before deploy. Accept v1 until the post-deploy
          // probe requires v2, but validate any binding already using this name.
          ...(app.some((b) => b.name === "ASSISTANT_AGENT")
            ? [{ name: "ASSISTANT_AGENT", class_name: "AssistantAgent" }]
            : []),
          { name: "DOC_ROOM", class_name: "DocRoom" },
        ],
        SHARED_APP_SCRIPT,
      );
      const platform = platformNames("prod");
      const dispatch = await inspect(platform.dispatch, []);
      const service = (
        bindings: Binding[],
        name: string,
        target: string,
        entrypoint: string,
      ) =>
        bindings.some(
          (b) =>
            b.name === name &&
            b.type === "service" &&
            b.service === target &&
            b.entrypoint === entrypoint,
        );
      if (
        !service(dispatch, "SHARED_APP", SHARED_APP_SCRIPT, "SharedGateway") ||
        !service(
          dispatch,
          "TENANT_CONFIG",
          platform.provisioner,
          "TenantConfigService",
        ) ||
        !service(
          app,
          "TENANT_CONFIG",
          platform.provisioner,
          "WorkspaceWakeConfig",
        ) ||
        !app.some(
          (b) =>
            b.name === "FILES" &&
            b.type === "r2_bucket" &&
            b.bucket_name === "oa-p-shared-files",
        )
      )
        throw new ProdDirty(
          "install_dirty",
          "prodClean shared App: incorrect bindings or route",
        );
      const active = (script: string) =>
        liveVersion(get, p.accountId, s.scriptsToken, script);
      const [version, expected] = await Promise.all([
        active(SHARED_APP_SCRIPT),
        active(platform.scheduler),
      ]);
      if (version !== expected)
        throw new ProdDirty(
          "install_dirty",
          "prodClean shared App: platform version differs",
        );
      return version;
    })();
    return sharedAppChecked;
  };
  const liveVersions = new Set<string>();
  const checkInstall = async (r: (typeof rows)[number]): Promise<void> => {
    const id = r.id;
    if (!isInstallId(id))
      throw new ProdDirty(
        "inventory_bad",
        "prodClean: an inventory row has a bad id",
      );
    const dirty = (msg: string) =>
      new ProdDirty("install_dirty", `prodClean ${id}: ${msg}`, id);
    if (r.testHooks !== false) throw dirty("inventory testHooks is not false");
    if (isReleaseVersion(r.version)) liveVersions.add(r.version);
    const serving = r.mode === "serving" && r.appHost !== null;
    let expected: string | undefined;
    if (r.topology === "shared" && r.appHost !== null) {
      // Migrated tenants can still have a retained WfP script. It does not
      // serve them. Paused tenants still share the App but have no health URL.
      expected = await checkSharedApp();
    } else {
      const script = names(id, "prod").script;
      const target = { kind: "namespace", ns } as const;
      const secrets = await scripts
        .secretList(target, script)
        .catch((e: unknown) => {
          if (e instanceof CfError && e.status === 404) return null;
          throw e;
        });
      if (secrets === null) {
        if (!serving) return; // Not created yet, or already purged.
        if (!r.legacy) throw dirty("dedicated script missing (404)");
        // Bridge only an entirely old inventory during the reader-first
        // rollout (#923). A 404 alone never proves a shared tenant.
        expected = await checkSharedApp();
      } else {
        const bindings = await checkScript(
          get,
          p.accountId,
          s.scriptsToken,
          target,
          script,
          id,
          secrets,
          id,
        );
        if (serving && r.topology === "dedicated") {
          if (!isReleaseVersion(r.version)) throw dirty("missing version");
          expected = r.version;
          const plain = (name: string, value: string | null) =>
            bindings.some(
              (b) =>
                b.name === name && b.type === "plain_text" && b.text === value,
            );
          if (
            !plain("INSTALL_ID", id) ||
            !plain("APP_HOST", r.appHost) ||
            !plain("CONTENT_HOST", r.contentHost) ||
            !bindings.some((b) => b.name === "DB" && b.type === "d1")
          )
            throw dirty("dedicated script identity or route differs");
          let plan = classes.get(expected);
          if (!plan) {
            plan = dedicatedClasses(r2, expected, pubkey);
            classes.set(expected, plan);
          }
          checkClasses(bindings, await plan, script, id);
        }
      }
    }
    if (expected !== undefined && isReleaseVersion(expected)) {
      liveVersions.add(expected);
    }
    if (!serving) return;
    const h = await get(
      `https://${r.appHost}/healthz`,
      null,
      `${id} /healthz`,
      {
        code: "unreachable",
        installId: id,
      },
    );
    if (h.testHooks === true) throw dirty("/healthz testHooks is true");
    if (h.testHooks !== undefined && h.testHooks !== false)
      throw dirty("/healthz testHooks is malformed");
    if (h.installId !== id) throw dirty("/healthz installId differs");
    if (h.ok !== true) throw dirty("/healthz is not healthy");
    if (expected !== undefined && h.version !== expected)
      throw dirty("/healthz version differs");
    if (isReleaseVersion(h.version)) liveVersions.add(h.version);
  };
  await forEachLimit(rows, PROD_CLEAN_CONCURRENCY, checkInstall, isDirty);

  if (o.releaseCheck === "sampled") {
    const extraLive = sortVersionsNewestFirst(
      [...liveVersions].filter(
        (v) => recordedSet.has(v) && !checkedReleases.has(v),
      ),
    );
    if (extraLive.length) {
      await forEachLimit(
        extraLive,
        PROD_CLEAN_CONCURRENCY,
        (version) => checkRelease(r2, version, pubkey),
        isDirty,
      );
      for (const v of extraLive) checkedReleases.add(v);
      releaseCount = checkedReleases.size;
    }
  }

  return {
    level: "pass",
    releases: releaseCount,
    installs: rows.length,
    ...(staged.length
      ? { staged: staged.map((v) => v.slice(0, 40)).sort() }
      : {}),
  };
}

/** The prod admin origin, as the provisioning probes read it (REDLINE_PROD_PROV_ADMIN). */
export const PROD_ADMIN_ORIGIN = "https://admin.open-artifacts.app";

export function prodAdminOrigin(
  env: Record<string, string | undefined> = process.env,
): string {
  const u = new URL(env.REDLINE_PROD_PROV_ADMIN || PROD_ADMIN_ORIGIN);
  if (u.protocol !== "https:" || u.pathname !== "/" || u.search)
    throw new Error("REDLINE_PROD_PROV_ADMIN must be a bare https origin");
  return u.origin;
}

/** The guard's frozen pre-prod answer (see report.ts PRE_PROD_GUARD). */
export type PreProdNa = {
  level: "not-applicable";
  reason: typeof PRE_PROD_GUARD_REASON | typeof NO_PROD_REASON;
};

export interface GuardOpts {
  /** The DNS probe's fetch (tests). */
  fetch?: typeof fetch;
  /** The prod admin origin (default prodAdminOrigin()). */
  adminOrigin?: string;
}

/**
 * The red-line guard's case: local mode has no prod (not-applicable); staging
 * always runs prodClean, so a missing prod probe fails (not_configured) and
 * a probe with no OIDC inventory bearer (no REDLINE_PROD_INVENTORY_OIDC in the
 * secrets dir) fails (inventory_unconfigured).
 *
 * Pre-prod (before #1014): the prod inventory answers 503 schema_missing.
 * That is not-applicable only while the prod admin host does not resolve
 * (ENOTFOUND, the signal prodLive uses for P7/P46). A resolving host, any
 * other DNS or network error, or any other inventory answer keeps the fail.
 */
export async function guardProdClean(
  t: { mode: "local" | "staging"; prod?: ProdProbe; noProd?: true },
  check: (p: ProdProbe | undefined) => Promise<ProdResult> = prodClean,
  o: GuardOpts = {},
): Promise<"not-applicable" | PreProdNa | ProdResult> {
  if (t.mode !== "staging") return "not-applicable";
  // The prod probe is off (a release drill, #729): no request, no verdict.
  if (t.noProd) return { level: "not-applicable", reason: NO_PROD_REASON };
  try {
    return await check(t.prod);
  } catch (e) {
    // A Cloudflare API read that got no response on any of cfClient's tries
    // (status 0): no verdict either way, so infra (#1133). Never a pass.
    if (e instanceof CfError && e.status === 0)
      throw new InfraError(
        `prodClean Cloudflare ${e.method} got no response after its tries (${e.cfMessage})`,
        { cause: e },
      );
    if (!(e instanceof InventorySchemaMissing)) throw e;
    const f = o.fetch ?? fetch;
    const admin = o.adminOrigin ?? prodAdminOrigin();
    try {
      const r = await f(`${admin}/api/v1/me`, { redirect: "manual" });
      await r.body?.cancel();
    } catch (d) {
      if (notResolved(d))
        return { level: "not-applicable", reason: PRE_PROD_GUARD_REASON };
    }
    throw e;
  }
}
