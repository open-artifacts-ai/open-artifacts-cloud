// RL_ANON pacing for the lanes of one run (#1730, #1254). RL_ANON is a
// 30-per-60-s binding per key. Its IP keys carry no install (apps/server:
// `reg:ip:`, `tok:ip:`, `sub:ip:` ...), but every install has its own
// ratelimit namespaces (packages/provision/src/platform.ts takes a block of 8
// ids per install, metadata.ts binds namespace_id = rlNs + k), so rl-a's
// bucket is not rl-b's: the ledger key names the install (`tok:ip:<install>`).
// The lanes running side by side share each one. Hooks
// (`test:<install>:<ip>`) are paced by paceHook (src/http.ts) already; this
// paces the rest.
//
// anonKeys() maps a request to the keys it spends. Each key is paced with the
// public hook ledger (apps/dashboard/e2e/staging/hook-ledger.ts, through
// src/hook-ledger-compat.ts), one ledger per key, 25 per 60 s
// (SUITE_HOOK_LIMIT: 5 kept back, as for hooks), shared by
// every process on the runner. The wrapper (live/setup.ts) paces outside
// boundFetch, so a wait never counts against a request's timeout.
//
// Tripwire: a 429 from rl-a or rl-b on a request this table did not classify
// is an InfraError naming the route. Membership and matching come from the
// public export. Only cloud can decide pacing or waive a ledger claim.
import { retryBackoff } from "@oa/provision";
import { pacingFor } from "../../../packages/provision/contract/policy.ts";
import { pinnedContract } from "../../../packages/provision/contract/read.ts";
import type {
  HostedContract,
  RateLimit,
} from "../../../packages/provision/contract/schema.ts";
import { withinDeadline } from "./coordination.ts";
import { InfraError } from "./fetch-timeout.ts";
import { type ClaimOpts, claimCappedSlot } from "./hook-ledger-compat.ts";
import { holdsExclusive, withLock } from "./locks.ts";

/** The lock name for rl-b's member list and its member-user (state key `rl-b/members+member-user`). */
export const MEMBERS_LOCK = "rl-b-members";

/** The part of a target this module reads. */
export interface AnonTarget {
  name: string;
  installId: string;
  app: string;
  content: string;
}

export interface KeyRow {
  paced: boolean;
  why: string;
  scope: RateLimit["scope"];
  reserve: number;
}

export interface Classified {
  /** The ledger keys the request spends (without the `rl-anon/` prefix). */
  keys: string[];
  /** Some row of the table covers it (a paced key, hooks, or the codes bucket). */
  known: boolean;
}

const urlOf = (u: string): URL | null => {
  try {
    return new URL(u);
  } catch {
    return null;
  }
};

/** The target whose app or content origin `url` is on, and which origin. */
export function targetOf(
  url: URL,
  targets: readonly AnonTarget[],
): { t: AnonTarget; host: "app" | "content" } | null {
  for (const t of targets) {
    if (urlOf(t.app)?.origin === url.origin) return { t, host: "app" };
    if (urlOf(t.content)?.origin === url.origin) return { t, host: "content" };
  }
  return null;
}

export interface ReqLike {
  method: string;
  url: string;
  headers: Headers;
}

/** Anonymous: no cookie and no bearer (the embed header makes any call anonymous too). */
const isAnonymous = (h: Headers) =>
  h.get("x-oa-embed") === "1" || (!h.get("cookie") && !h.get("authorization"));

/** The schema restricts rate routes to these three segment shapes. */
function routeMatcher(route: string) {
  const [verb, ...pattern] = route.split("/");
  const method = verb.trim();
  return (m: string, path: string[]) => {
    if (method !== "ALL" && method !== m) return false;
    for (const [i, part] of pattern.entries()) {
      if (part === "*") return i < path.length;
      if (part.startsWith(":") ? !path[i] : part !== path[i]) return false;
    }
    return path.length === pattern.length;
  };
}

export function rateClassifier({ rateLimits }: HostedContract) {
  const table: Record<string, KeyRow> = Object.create(null);
  const rules = Object.entries(rateLimits).map(([id, rate]) => {
    const policy = pacingFor(id, rate);
    table[rate.prefix] = {
      ...policy,
      scope: rate.scope,
      // RL_AUTH has 20 slots, not RL_ANON's 30. Keep five in reserve
      // even when a fallback is the tighter of the two.
      reserve: [rate.binding, rate.fallback].includes("RL_AUTH") ? 10 : 0,
    };
    return { id, rate, policy, matches: rate.routes.map(routeMatcher) };
  });
  // Consistent ledger claim order across processes, independent of JSON order.
  rules.sort(
    (a, b) =>
      Number(b.rate.scope === "ip") - Number(a.rate.scope === "ip") ||
      a.id.localeCompare(b.id),
  );

  function classify(req: ReqLike, targets: readonly AnonTarget[]): Classified {
    const url = urlOf(req.url);
    if (!url) return { keys: [], known: false };
    const hit = targetOf(url, targets);
    if (!hit) return { keys: [], known: true };
    if (hit.host !== "app") return { keys: [], known: false };
    const m = req.method.toUpperCase();
    const path = url.pathname.split("/").slice(1);
    const anonymous = isAnonymous(req.headers);
    const keys: string[] = [];
    let known = false;
    for (const { id, rate, policy, matches } of rules) {
      if (rate.when === "anonymous" && !anonymous) continue;
      if (rate.scope === "user" && anonymous) continue;
      if (!matches.some((match) => match(m, path))) continue;
      // A fetch body can be streamed. Don't consume it to distinguish
      // step=code from step=decide. Reserve both possible charges.
      if (policy.paced) keys.push(rate.prefix + hit.t.installId);
      else if (id === "testHook" || id === "code") known = true;
    }
    return { keys, known: known || keys.length > 0 };
  }
  return { table, classify };
}

export const { table: KEY_TABLE, classify } = rateClassifier(
  pinnedContract().data,
);

/** The keys a request spends (see classify). */
export const anonKeys = (
  req: ReqLike,
  targets: readonly AnonTarget[],
): string[] => classify(req, targets).keys;

/**
 * Claims a slot for `key`. When `signal` aborts, the claim stops waiting and
 * rejects without taking a slot: the request it was for is never sent.
 */
export type Claim = (key: string, signal?: AbortSignal) => Promise<unknown>;

/**
 * What this process claimed, for the part's notes (#1730: the first real run
 * measures the pacing): each RL_ANON key's claims, the hook calls, and how
 * long the claims waited in all.
 */
const stats = {
  anon: new Map<string, number>(),
  hooks: 0,
  waitedMs: 0,
};
export const countHook = (waitedMs: number): void => {
  stats.hooks++;
  stats.waitedMs += waitedMs;
};
export function pacingNote(
  file: string,
  lane = process.env.REDLINE_LANE ?? "run",
): string {
  const anon = [...stats.anon].sort(([a], [b]) => a.localeCompare(b));
  const total = anon.reduce((n, [, c]) => n + c, 0);
  return `pacing (lane ${lane}, ${file}): ${stats.hooks} hook claim(s), ${total} RL_ANON claim(s)${anon.length ? ` (${anon.map(([k, c]) => `${k} ${c}`).join(", ")})` : ""}, waited ${(stats.waitedMs / 1000).toFixed(1)} s in all`;
}
/** @internal Test seam. */
export const resetPacingStats = (): void => {
  stats.anon.clear();
  stats.hooks = 0;
  stats.waitedMs = 0;
};

/** Thrown inside a claim that was told to stop; the guard has already failed the request. */
class PacingAborted extends Error {
  constructor() {
    super("pacing: aborted before a slot was taken");
    this.name = "PacingAborted";
  }
}

/**
 * `sleep` that rejects when `signal` aborts, so a claim never wakes up to take
 * a slot, and whose own timer is cleared then (an aborted wait leaves nothing
 * armed behind it). `sleep` is a test seam; without it a timer is used.
 */
const abortableSleep =
  (
    sleep: ((ms: number) => Promise<void>) | undefined,
    signal: AbortSignal | undefined,
  ): ((ms: number) => Promise<void>) =>
  (ms) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(new PacingAborted());
      if (!sleep)
        return void retryBackoff(ms, signal).then(resolve, () =>
          reject(new PacingAborted()),
        );
      const stop = () => {
        reject(new PacingAborted());
      };
      signal?.addEventListener("abort", stop, { once: true });
      const end =
        <T>(f: (v: T) => void) =>
        (v: T) => {
          signal?.removeEventListener("abort", stop);
          f(v);
        };
      sleep(ms).then(end(resolve), end(reject));
    });

/**
 * The public ledger claim for one key, one ledger per key (#24: a claim told
 * to stop while it waits never takes the slot it was waiting for). The
 * options are a test seam (ledger root, clock, sleep). From public #3200 the
 * ledger never waits (a full key is HookBudgetError at once), so `sleep` is
 * read only before it (src/hook-ledger-compat.ts claimCappedSlot).
 */
export const ledgerClaimWith =
  (o: Pick<ClaimOpts, "root" | "now" | "sleep"> = {}): Claim =>
  (key, signal) => {
    if (signal?.aborted) return Promise.reject(new PacingAborted());
    return claimCappedSlot(`rl-anon/${key}`, {
      ...o,
      reserve: KEY_TABLE[key.slice(0, key.lastIndexOf(":") + 1)]?.reserve,
      sleep: abortableSleep(o.sleep, signal),
    });
  };
export const ledgerClaim: Claim = ledgerClaimWith();

/** Waits until every key the request spends has room, recording each. */
export async function paceAnon(
  req: ReqLike,
  targets: readonly AnonTarget[],
  claim: Claim = ledgerClaim,
  signal?: AbortSignal,
): Promise<string[]> {
  const keys = anonKeys(req, targets);
  for (const k of keys) {
    // Told to stop (the case's wait budget ran out): no further slot is taken.
    if (signal?.aborted) throw new PacingAborted();
    const t0 = Date.now();
    await claim(k, signal);
    stats.waitedMs += Date.now() - t0;
    stats.anon.set(k, (stats.anon.get(k) ?? 0) + 1);
  }
  return keys;
}

/**
 * A 429 from an install of ours on a request the table did not classify:
 * throws an InfraError naming the route. Anything else passes.
 */
export function tripwire(
  req: ReqLike,
  status: number,
  targets: readonly AnonTarget[],
): void {
  if (status !== 429) return;
  const url = urlOf(req.url);
  if (!url || !targetOf(url, targets)) return;
  if (classify(req, targets).known) return;
  throw new InfraError(
    `unclassified 429 from ${url.host} on ${req.method.toUpperCase()} ${url.pathname}: check the hosted contract and cloud pacing policy`,
  );
}

/**
 * The targets REDLINE_TARGETS names, read without loading secrets. Lenient:
 * none when unset, not JSON, local mode or incomplete (unit tests, local pair).
 */
export function targetsFromEnv(
  env: Record<string, string | undefined> = process.env,
): AnonTarget[] {
  try {
    return liveTargetsFromEnv(env);
  } catch {
    return [];
  }
}

/**
 * The same read for a run against live installs: none only for local mode
 * (a wrangler pair whose limiter is not the account's). Anything else that
 * leaves a or b unnamed throws InfraError, so pacing, the members lock and
 * the 429 tripwire are never silently dropped.
 */
export function liveTargetsFromEnv(
  env: Record<string, string | undefined> = process.env,
): AnonTarget[] {
  const raw = env.REDLINE_TARGETS;
  if (!raw)
    throw new InfraError(
      "REDLINE_TARGETS is not set: RL_ANON pacing, the members lock and the 429 tripwire cannot run",
    );
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new InfraError(
      "REDLINE_TARGETS is not JSON: RL_ANON pacing, the members lock and the 429 tripwire cannot run",
    );
  }
  if (!v || typeof v !== "object")
    throw new InfraError("REDLINE_TARGETS is not a JSON object");
  if (v.mode === "local") return [];
  const out: AnonTarget[] = [];
  for (const k of ["a", "b"]) {
    const t = v[k] as Partial<AnonTarget> | undefined;
    if (!t || typeof t.app !== "string" || typeof t.content !== "string")
      throw new InfraError(
        `REDLINE_TARGETS.${k} needs app and content: RL_ANON pacing, the members lock and the 429 tripwire cannot run`,
      );
    out.push({
      name: typeof t.name === "string" ? t.name : k,
      installId: typeof t.installId === "string" ? t.installId : k,
      app: t.app,
      content: t.content,
    });
  }
  return out;
}

/**
 * Pacing and lock waits of one case may total this long: under the 180 s case
 * timeout. It is wall time per scope: requests of one case that wait at the
 * same moment (parallel fetches) are charged once for the time they overlap,
 * not once each (#24).
 */
export const WAIT_BUDGET_MS = 120_000;

/**
 * What a scope has spent waiting: closed intervals in `spent`, and while any
 * wait is open (`active`) the time since the first of them began, so
 * overlapping waits count their union, not their sum.
 */
interface Waited {
  spent: number;
  active: number;
  since: number;
}

/**
 * A fresh budget scope each time `reset` runs. The live setup file uses it
 * for code that runs outside any test (beforeAll and afterAll hooks): the
 * hooks before the first test share one scope, and each test's end starts a
 * new one, so the afterAll hooks never draw on the beforeAll hooks' budget (#24).
 */
export function phaseScopes(): { current: () => object; reset: () => void } {
  let cur: object = {};
  return {
    current: () => cur,
    reset: () => {
      cur = {};
    },
  };
}

export interface GuardDeps {
  targets: readonly AnonTarget[];
  claim?: Claim;
  /** rl-b's app origin takes the members lock shared for non-GET requests. */
  membersOrigin?: string;
  /** Total pacing and lock wait one scope (a case) may spend; default WAIT_BUDGET_MS. */
  waitBudgetMs?: number;
  /** The running case, as an object: the budget is per scope. Default: one scope. */
  scope?: () => object | undefined;
}

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * `inner` with this module's rules in front: the keys paced, the members lock
 * taken shared for a non-GET request to rl-b's app origin (unless this
 * process holds it exclusive: its own cases would deadlock), and the tripwire
 * on the answer. `inner` is called last, so its own timeout starts after the
 * waits.
 */
export function guardedFetch(inner: typeof fetch, d: GuardDeps): typeof fetch {
  // targetsFromEnv lists a then b: b is the second.
  const budget = d.waitBudgetMs ?? WAIT_BUDGET_MS;
  const waited = new WeakMap<object, Waited>();
  const global = {};
  const key = () => d.scope?.() ?? global;
  const state = (): Waited => {
    let w = waited.get(key());
    if (!w) {
      w = { spent: 0, active: 0, since: 0 };
      waited.set(key(), w);
    }
    return w;
  };
  const left = (what: string): number => {
    const w = state();
    const used = w.spent + (w.active > 0 ? Date.now() - w.since : 0);
    const r = budget - used;
    if (r <= 0)
      throw new InfraError(
        `${what}: this case has waited ${budget / 1000} s on pacing and locks, which would run it past its timeout`,
      );
    return r;
  };
  /** Opens a wait in the running scope; the returned function closes it (once). */
  const wait = (): (() => void) => {
    const w = state();
    if (w.active++ === 0) w.since = Date.now();
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      if (--w.active === 0) w.spent += Date.now() - w.since;
    };
  };
  const members = d.membersOrigin ?? urlOf(d.targets[1]?.app ?? "")?.origin;
  return async (input, init) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const req: ReqLike = { method, url, headers };
    if (d.targets.length === 0) return inner(input, init);
    const ms = left("pacing");
    const end = wait();
    const stop = new AbortController();
    try {
      await withinDeadline(
        paceAnon(req, d.targets, d.claim, stop.signal),
        ms,
        () => {
          stop.abort();
          return new InfraError(
            `pacing: this case has waited ${budget / 1000} s on pacing and locks, which would run it past its timeout`,
          );
        },
      );
    } catch (e) {
      // A request that gave up never leaves a claim running behind it.
      stop.abort();
      throw e;
    } finally {
      end();
    }
    const run = async () => {
      const res = await inner(input, init);
      tripwire(req, res.status, d.targets);
      return res;
    };
    if (
      members &&
      !READS.has(method) &&
      urlOf(url)?.origin === members &&
      !holdsExclusive(MEMBERS_LOCK)
    ) {
      const tl = left("members lock");
      // The wait ends when the lock is taken, however fast that was: the
      // request's own time is never charged as wait (#24).
      const endLock = wait();
      return withLock(
        MEMBERS_LOCK,
        "shared",
        () => {
          endLock();
          return run();
        },
        { deadlineMs: tl },
      ).finally(endLock);
    }
    return run();
  };
}
