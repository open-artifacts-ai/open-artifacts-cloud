// ProvisionInstall's solo_start step (self-serve only): billing's
// BillingProvisionerRpc.soloStart, ordered after create's registry write and
// before done (ready) and notify (welcome).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_PUBKEY } from "../../../../packages/provision/test/fixtures/release.js";
import { JOB_ERROR_TEXT } from "../../src/errors.js";
import {
  afterBoth,
  type BillingProvisionerRpc,
  runCreate,
  type SoloStartInstall,
  type SoloStartResult,
} from "../../src/workflow.js";
import {
  EMAIL,
  event,
  seedCreate,
  stepRunner,
  type World,
  world,
} from "./world.js";

vi.mock(
  "../../../../packages/provision/src/internal/gates.js",
  async (orig) => ({
    ...(await orig<
      typeof import("../../../../packages/provision/src/internal/gates.js")
    >()),
    get RELEASE_PUBKEY() {
      return { staging: TEST_PUBKEY, prod: TEST_PUBKEY };
    },
  }),
);

async function run(
  w: World,
  jobId: string,
  o: { twice?: boolean; onStep?: (name: string) => void } = {},
) {
  const r = stepRunner(w.clock, o);
  const e = await runCreate(w.ctx, event(jobId), r.step).then(
    () => null,
    (x: unknown) => x as Error,
  );
  return { ...r, error: e };
}

let w: World;
beforeEach(async () => {
  w = await world();
});

const OK: SoloStartResult = {
  ok: true,
  tier: "solo",
  status: "active",
  trialEndsAt: null,
  graceUntil: null,
  soloTrialEndsAt: 1,
  version: 1,
  asOf: 1,
};
type Answer = SoloStartResult | Error;
/** A BILLING binding that answers from `answers` in turn (the last repeats). */
function bind(answers: Answer[], seen: string[] = []) {
  const calls: string[] = seen;
  const soloStart = vi.fn(async (install: string): Promise<SoloStartResult> => {
    calls.push(install);
    const a = answers[Math.min(calls.length - 1, answers.length - 1)] as Answer;
    if (a instanceof Error) throw a;
    return a;
  });
  w.ctx.env.BILLING = { soloStart } as BillingProvisionerRpc;
  return { soloStart, calls };
}
const selfServe = (slug: string, sendWelcome = true) =>
  seedCreate(w, { slug, source: "self-serve", tier: "trial", sendWelcome });
const signup = (id: string) =>
  w.signup(id) as {
    status: string;
    solo_started_at: number | null;
    solo_skipped_at: number | null;
  };

describe("ProvisionInstall: solo_start", () => {
  it("runs after the registry write and before ready and the welcome", async () => {
    const s = selfServe("sord");
    const seen: Record<string, unknown> = {};
    const soloStart = vi.fn(async (id: string): Promise<SoloStartResult> => {
      seen.id = id;
      seen.registry = w.signin(id) !== undefined;
      seen.status = signup(s.signupId).status;
      seen.mail = w.mail.length;
      seen.jobDone = (w.job(s.jobId) as { status: string }).status;
      return OK;
    });
    w.ctx.env.BILLING = { soloStart } as BillingProvisionerRpc;
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(seen).toEqual({
      id: s.installId,
      registry: true,
      status: "creating",
      mail: 0,
      jobDone: "running",
    });
    const names = r.log.map((l) => l.name);
    expect(names.indexOf("create")).toBeLessThan(names.indexOf("solo_start"));
    expect(names.indexOf("solo_start")).toBeLessThan(names.indexOf("notify"));
    expect(names.indexOf("solo_start")).toBeLessThan(names.indexOf("done"));
    expect(signup(s.signupId)).toMatchObject({
      status: "ready",
      solo_skipped_at: null,
      solo_started_at: expect.any(Number),
    });
    expect(w.mail).toHaveLength(1);
  });

  it("a retryable answer retries the step, then succeeds", async () => {
    const s = selfServe("sretry");
    const b = bind([
      { ok: false, error: "unknown_install", retryable: true },
      { ok: false, error: "unknown_install", retryable: true },
      OK,
    ]);
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(b.calls).toEqual([s.installId, s.installId, s.installId]);
    expect(r.log.filter((l) => l.name === "solo_start")).toHaveLength(3);
    expect(signup(s.signupId).solo_started_at).not.toBeNull();
    expect(w.job(s.jobId)).toMatchObject({ status: "done" });
  });

  it("a thrown transport error is retried", async () => {
    const s = selfServe("sthrow");
    const b = bind([new Error("network lost"), OK]);
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(b.calls).toHaveLength(2);
    expect(signup(s.signupId).status).toBe("ready");
  });

  it("a retryable answer that never clears fails the job after the step's retries", async () => {
    const s = selfServe("sexhaust");
    const b = bind([{ ok: false, error: "unknown_install", retryable: true }]);
    const r = await run(w, s.jobId);
    expect(r.error).not.toBeNull();
    expect(b.calls).toHaveLength(7);
    expect(signup(s.signupId).status).toBe("failed");
    expect(w.mail).toHaveLength(0);
  });

  it("a malformed answer is never marked started and is retried", async () => {
    const s = selfServe("smal");
    const b = bind([
      {} as SoloStartResult,
      { ok: "yes" } as unknown as SoloStartResult,
      OK as SoloStartResult,
    ]);
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(b.calls).toHaveLength(3);
    expect(signup(s.signupId).solo_started_at).not.toBeNull();
  });

  it("a malformed answer that never clears fails without marking started", async () => {
    const s = selfServe("smal2");
    const b = bind([undefined as unknown as SoloStartResult]);
    const r = await run(w, s.jobId);
    expect(r.error).not.toBeNull();
    expect(b.calls).toHaveLength(7);
    expect(signup(s.signupId).solo_started_at).toBeNull();
  });

  it("a non-retryable answer fails the job once, runs fail and settles the signup failed", async () => {
    const s = selfServe("snonret");
    const b = bind([{ ok: false, error: "plan_conflict", retryable: false }]);
    const r = await run(w, s.jobId);
    expect(r.error?.name).toBe("NonRetryableError");
    expect(b.calls).toHaveLength(1);
    expect(r.log.some((l) => l.name === "fail")).toBe(true);
    expect(w.job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "internal",
    });
    // #461: the StepRefusal's detail (billing's code, sanitized) is the
    // stored reason after internal's fixed text.
    expect(w.job(s.jobId)?.error_message).toBe(
      `${JOB_ERROR_TEXT.internal} Reason: solo_start refused: plan_conflict`,
    );
    expect(signup(s.signupId)).toMatchObject({
      status: "failed",
      solo_started_at: null,
    });
    // The install exists by now, so settleFailed keeps the account claim
    // until purge (jobs.ts FREE_ACCOUNT); the job_failed alert owns the rest.
    expect(w.install(s.installId)).toBeDefined();
    expect(
      w.get("SELECT freed_at FROM signup_accounts WHERE owner_sub = ?", s.sub),
    ).toEqual({ freed_at: null });
    expect(w.mail).toHaveLength(0);
  });

  it("no BILLING binding: skipped, recorded, and the create succeeds", async () => {
    const s = selfServe("snobill");
    expect(w.ctx.env.BILLING).toBeUndefined();
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(r.log.find((l) => l.name === "solo_start")?.output).toEqual({
      skipped: "no_billing",
    });
    expect(signup(s.signupId)).toMatchObject({
      status: "ready",
      solo_started_at: null,
      solo_skipped_at: expect.any(Number),
    });
    expect(w.mail).toHaveLength(1);
  });

  it("an admin create never calls billing and has no solo_start step", async () => {
    const s = seedCreate(w, { slug: "sadmin" });
    const b = bind([OK]);
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(b.calls).toHaveLength(0);
    expect(r.log.some((l) => l.name === "solo_start")).toBe(false);
  });

  it("a replay of the step (twice, or an engine replay) is idempotent", async () => {
    const s = selfServe("sreplay");
    const b = bind([OK]);
    const r = await run(w, s.jobId, { twice: true });
    expect(r.error).toBeNull();
    // every body ran twice; the second call carries the same install id
    expect(new Set(b.calls)).toEqual(new Set([s.installId]));
    const first = signup(s.signupId).solo_started_at;
    expect(first).not.toBeNull();
    // a second full run with the steps' results replayed does not call billing
    const results = new Map<string, unknown>();
    const s2 = selfServe("sreplay2");
    const calls1 = bind([OK]);
    const r1 = stepRunner(w.clock, { results, evictAfter: "reachable" });
    void runCreate(w.ctx, event(s2.jobId), r1.step);
    await r1.evicted;
    expect(calls1.calls).toHaveLength(1);
    const r2 = stepRunner(w.clock, { results });
    await runCreate(w.ctx, event(s2.jobId), r2.step);
    expect(calls1.calls).toHaveLength(1);
    expect(r2.log.find((l) => l.name === "solo_start")?.replayed).toBe(true);
    expect(signup(s2.signupId).status).toBe("ready");
  });
});

/** A promise settled from outside: the test, not a timer, orders events. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

describe("#845 solo_start: the verified install, and reachable at once", () => {
  it("passes billing the install as PLATFORM_DB has it: active, at https://<app host>", async () => {
    const s = selfServe("sverif");
    const got: unknown[][] = [];
    const soloStart = vi.fn(async (...a: unknown[]) => {
      got.push([...a, (w.install(s.installId) as { state: string }).state]);
      return OK;
    });
    w.ctx.env.BILLING = { soloStart } as unknown as BillingProvisionerRpc;
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    const host = (w.install(s.installId) as { app_host: string }).app_host;
    expect(got).toEqual([
      [
        s.installId,
        {
          installId: s.installId,
          origin: `https://${host}`,
          email: EMAIL,
        } satisfies SoloStartInstall,
        "active",
      ],
    ]);
    // The origin is the registry entry's own (what billing would have read).
    expect(w.signin(s.installId)?.origin).toBe(`https://${host}`);
  });

  it("a row that is not active sends no record: billing reads its registry as before", async () => {
    const s = selfServe("snotact");
    const arity: number[] = [];
    const soloStart = vi.fn(async (...a: unknown[]) => {
      arity.push(a.length);
      return OK;
    });
    w.ctx.env.BILLING = { soloStart } as unknown as BillingProvisionerRpc;
    const r = await run(w, s.jobId, {
      onStep: (name) => {
        if (name === "solo_start")
          w.db
            .prepare("UPDATE installs SET state = 'upgrading' WHERE id = ?")
            .run(s.installId);
      },
    });
    expect(r.error).toBeNull();
    expect(arity).toEqual([1]);
  });

  it("reachable starts with solo_start, not after it, and both end before notify and done", async () => {
    const s = selfServe("spar");
    const started: string[] = [];
    let reachableFirst: boolean | undefined;
    const soloStart = vi.fn(async (): Promise<SoloStartResult> => {
      reachableFirst = started.includes("reachable");
      return OK;
    });
    w.ctx.env.BILLING = { soloStart } as unknown as BillingProvisionerRpc;
    const r = await run(w, s.jobId, { onStep: (n) => started.push(n) });
    expect(r.error).toBeNull();
    // A sequential run would call billing before reachable ever started.
    expect(reachableFirst).toBe(true);
    const names = r.log.map((l) => l.name);
    for (const later of ["notify", "done"])
      for (const both of ["solo_start", "reachable"])
        expect(names.indexOf(both)).toBeLessThan(names.indexOf(later));
    expect(w.lifecycle(s.installId)).toMatchObject({ health: "ok" });
    expect(signup(s.signupId)).toMatchObject({
      status: "ready",
      solo_started_at: expect.any(Number),
    });
  });

  it("a solo_start refusal fails the job only once reachable has ended", async () => {
    const s = selfServe("sparfail");
    bind([{ ok: false, error: "plan_conflict", retryable: false }]);
    const r = await run(w, s.jobId);
    expect(r.error?.name).toBe("NonRetryableError");
    const names = r.log.map((l) => l.name);
    expect(names.lastIndexOf("reachable")).toBeGreaterThanOrEqual(0);
    expect(names.lastIndexOf("reachable")).toBeLessThan(names.indexOf("fail"));
    expect(names.includes("notify")).toBe(false);
    expect(names.includes("done")).toBe(false);
    expect(w.job(s.jobId)).toMatchObject({ status: "failed" });
    expect(signup(s.signupId)).toMatchObject({
      status: "failed",
      solo_started_at: null,
    });
    expect(w.mail).toHaveLength(0);
  });

  it("an admin create still runs reachable alone", async () => {
    const s = seedCreate(w, { slug: "sparadm" });
    const b = bind([OK]);
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(b.calls).toHaveLength(0);
    expect(r.log.some((l) => l.name === "reachable")).toBe(true);
  });
});

describe("afterBoth", () => {
  it("waits for the second to settle before throwing the first's failure", async () => {
    const a = deferred<void>();
    const b = deferred<void>();
    let thrown: unknown;
    const p = afterBoth(a.promise, b.promise).catch((e) => {
      thrown = e;
    });
    a.reject(new Error("solo"));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(thrown).toBeUndefined();
    b.resolve();
    await p;
    expect((thrown as Error).message).toBe("solo");
  });

  it("throws the first argument's failure when both fail, whichever failed first", async () => {
    const a = deferred<void>();
    const b = deferred<void>();
    const p = afterBoth(a.promise, b.promise);
    b.reject(new Error("reachable"));
    a.reject(new Error("solo"));
    await expect(p).rejects.toThrow("solo");
  });

  it("throws the second's failure when only it fails", async () => {
    await expect(
      afterBoth(Promise.resolve(), Promise.reject(new Error("reachable"))),
    ).rejects.toThrow("reachable");
  });

  it("returns the second result when both succeed", async () => {
    await expect(
      afterBoth(Promise.resolve(1), Promise.resolve(2)),
    ).resolves.toBe(2);
  });
});

describe("#845 solo_start beside reachable: the jobs row (StepRole)", () => {
  type Job = {
    step: string;
    status: string;
    attempt: number;
    retry_at: number | null;
    last_error_code: string | null;
    error_code: string | null;
    error_message: string | null;
  };
  const job = (id: string) => w.job(id) as Job;
  /**
   * runCreate with `settled(name, ok)` heard as each step.do settles, so a
   * test can order one step against the other without a timer.
   */
  async function runHeard(
    jobId: string,
    settled: (name: string, ok: boolean) => void,
  ) {
    const r = stepRunner(w.clock);
    const inner = r.step;
    const step = new Proxy(inner, {
      get(t, k, rcv) {
        const v = Reflect.get(t, k, rcv);
        if (k !== "do") return typeof v === "function" ? v.bind(t) : v;
        return (name: string, ...a: unknown[]) =>
          (v as (...x: unknown[]) => Promise<unknown>).call(t, name, ...a).then(
            (out) => {
              settled(name, true);
              return out;
            },
            (e: unknown) => {
              settled(name, false);
              throw e;
            },
          );
      },
    });
    const e = await runCreate(w.ctx, event(jobId), step).then(
      () => null,
      (x: unknown) => x as Error,
    );
    return { ...r, error: e };
  }
  /** /healthz waits for `gate`; with `fail`, it answers 503 and the poll's sleep throws. */
  function holdHealth(gate: Promise<void>, fail = false) {
    const io = w.ctx.io;
    const fetch = io.fetch;
    const sleep = io.sleep;
    let polling = false;
    io.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
      if (String(u).endsWith("/healthz")) {
        await gate;
        if (fail) {
          polling = true;
          return new Response("down", { status: 503 });
        }
      }
      return fetch(u as string, init);
    }) as typeof io.fetch;
    io.sleep = async (ms: number) => {
      if (polling) throw new Error("poll failed");
      return sleep(ms);
    };
  }

  it("solo_start retrying while reachable succeeds: step stays reachable, solo_start's attempt and retry_at stay", async () => {
    const s = selfServe("sside");
    const second = deferred<void>();
    const release = deferred<void>();
    const reachableDone = deferred<void>();
    let calls = 0;
    w.ctx.env.BILLING = {
      soloStart: vi.fn(async (): Promise<SoloStartResult> => {
        calls++;
        if (calls === 1)
          return { ok: false, error: "unknown_install", retryable: true };
        second.resolve();
        await release.promise;
        return OK;
      }),
    } as unknown as BillingProvisionerRpc;
    // reachable runs only once solo_start's first attempt failed and its
    // retry started, so its success would land after that failure.
    holdHealth(second.promise);
    const run = runHeard(s.jobId, (name, ok) => {
      if (name === "reachable" && ok) reachableDone.resolve();
    });
    await reachableDone.promise;
    expect(job(s.jobId)).toMatchObject({
      status: "running",
      // reachable moved the step on; solo_start's retry never moved it back.
      step: "reachable",
      // solo_start's failure count and next try: reachable's success left them.
      attempt: 1,
      retry_at: expect.any(Number),
      last_error_code: "internal",
    });
    release.resolve();
    const r = await run;
    expect(r.error).toBeNull();
    expect(job(s.jobId)).toMatchObject({
      status: "done",
      step: "done",
      attempt: 0,
      retry_at: null,
    });
    expect(calls).toBe(2);
  });

  it("solo_start refused for good, then reachable fails: the job fails with solo_start's error", async () => {
    const s = selfServe("sboth1");
    bind([{ ok: false, error: "plan_conflict", retryable: false }]);
    const soloFailed = deferred<void>();
    holdHealth(soloFailed.promise, true);
    const r = await runHeard(s.jobId, (name, ok) => {
      if (name === "solo_start" && !ok) soloFailed.resolve();
    });
    expect(r.error?.name).toBe("NonRetryableError");
    // reachable failed too, after solo_start (every attempt).
    const names = r.log.map((l) => l.name);
    expect(
      r.log.filter((l) => l.name === "reachable" && "error" in l),
    ).not.toHaveLength(0);
    expect(names.lastIndexOf("reachable")).toBeLessThan(names.indexOf("fail"));
    expect(job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "internal",
      error_message: `${JOB_ERROR_TEXT.internal} Reason: solo_start refused: plan_conflict`,
    });
  });

  it("reachable fails first, then solo_start is refused for good: the job still fails with solo_start's error", async () => {
    const s = selfServe("sboth2");
    const reachableFailed = deferred<void>();
    w.ctx.env.BILLING = {
      soloStart: vi.fn(async (): Promise<SoloStartResult> => {
        await reachableFailed.promise;
        return { ok: false, error: "plan_conflict", retryable: false };
      }),
    } as unknown as BillingProvisionerRpc;
    holdHealth(Promise.resolve(), true);
    const r = await runHeard(s.jobId, (name, ok) => {
      if (name === "reachable" && !ok) reachableFailed.resolve();
    });
    expect(r.error?.name).toBe("NonRetryableError");
    expect(job(s.jobId)).toMatchObject({
      status: "failed",
      error_message: `${JOB_ERROR_TEXT.internal} Reason: solo_start refused: plan_conflict`,
    });
  });

  it("reachable fails while solo_start succeeds: the job fails with reachable's error, and step never went back", async () => {
    const s = selfServe("sreachfail");
    bind([OK]);
    holdHealth(Promise.resolve(), true);
    const r = await run(w, s.jobId);
    expect(r.error).not.toBeNull();
    expect(job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "internal",
      error_message: JOB_ERROR_TEXT.internal,
    });
    expect(signup(s.signupId).solo_started_at).toEqual(expect.any(Number));
  });
});
