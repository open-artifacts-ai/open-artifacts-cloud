import { describe, expect, it, vi } from "vitest";
import { hostedVarProblem } from "../src/metadata.js";
import {
  HOSTED_DEFAULT_VARS,
  registryKey,
  withDefaultVars,
} from "../src/names.js";
import { canonicalJson, holderLease, leaseJobPart } from "../src/platform.js";
import type { ReleaseRecord } from "../src/release.js";
import {
  HOSTED_DOMAINS,
  LostLease,
  ProvisionRefused,
  ProvisionRetry,
  provisionErrorCode,
  VERIFY_CLEAN_ATTEMPTS,
  VERIFY_CLEAN_INTERVAL_MS,
  type VerifyCleanInput,
  verifyCleanProblems,
  verifyCleanRefusal,
  type WfpOptions,
  type WfpProvisioner,
  type WfpStep,
} from "../src/wfp.js";

const H = vi.hoisted(() => ({ SENSITIVE: new Set<string>() }));
const G = vi.hoisted(() => ({
  PROD_UNLOCKED: true,
  ALLOW_ACCOUNT_TARGET: true,
  RELEASE_PUBKEY: { staging: "", prod: "" } as Record<string, string>,
  FLOOR_MIN_SEQ: { staging: 1, prod: 1 } as Record<string, number>,
}));
const FSW = vi.hoisted(() => ({ WRITES: [] as string[] }));
vi.mock("node:fs", async (orig) =>
  (await import("./wfp-lifecycle-mocks.ts")).recordWrites(
    await orig(),
    FSW.WRITES,
  ),
);
vi.mock("../src/internal/gates.js", async (orig) =>
  (await import("./wfp-lifecycle-mocks.ts")).wrapGates(await orig(), G),
);
vi.mock("@oa/shared", async (orig) =>
  (await import("./wfp-lifecycle-mocks.ts")).wrapShared(
    await orig(),
    H.SENSITIVE,
  ),
);

import {
  CODES,
  callsTo,
  directOf,
  dirOf,
  epochOf,
  fails,
  hostsOfInstall,
  initLifecycleHarness,
  input,
  keep,
  kvPuts,
  LEASE,
  metaOf,
  NOW,
  type S,
  setup,
  signFloor,
  signinOf,
  uploads,
  W2_ID,
} from "./wfp-lifecycle-harness.ts";

initLifecycleHarness(H.SENSITIVE, G);

describe("W2 pause and unpause (5.5)", () => {
  it("pauses and restores each owned SITE_HOSTS entry", async () => {
    const s = setup();
    const { id } = keep(await s.p.create(input()));
    const site = "site.example.org";
    s.db()
      .prepare("INSERT INTO hosts(host,install_id) VALUES(?,?)")
      .run(site, id);
    s.db()
      .prepare(
        "UPDATE installs SET vars=json_set(vars,'$.SITE_HOSTS',?) WHERE id=?",
      )
      .run(site, id);
    await s.mk().pause(id, "paused", { kind: "suspend" });
    expect(s.fake.kvValues(s.hostsId).get(site)).toBe(`paused:${id}`);
    await s.mk().unpause(id, { kind: "restore" });
    expect(s.fake.kvValues(s.hostsId).get(site)).toBe(id);
  });
  it("pause: both HOSTS keys to paused:<id>, sign-in copy off, directory copy on; idempotent; unpause restores", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const dirBefore = dirOf(s, inst.id);
    expect(
      keep(await s.mk().pause(inst.id, "paused", { kind: "suspend" })),
    ).toEqual({
      id: inst.id,
      mode: "paused",
    });
    expect(hostsOfInstall(s)).toEqual([
      `paused:${inst.id}`,
      `paused:${inst.id}`,
    ]);
    expect(signinOf(s, inst.id).disabled).toBe(true);
    expect(dirOf(s, inst.id)).toEqual(dirBefore);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
    expect(s.audit(inst.id)).toContain("suspend.hosts");
    // The paused page, not the install, answers on the public route.
    expect((await s.fake.fetch(`https://${inst.appHost}/healthz`)).status).toBe(
      404,
    );
    // Again: the same end state. HOSTS is rewritten (a REST read can be
    // stale, so the PUT is never skipped), the values do not change.
    const n = s.fake.log.length;
    await s.mk().pause(inst.id, "paused", { kind: "suspend" });
    expect(kvPuts(s, n).filter((e) => e.path.includes(s.hostsId))).toHaveLength(
      2,
    );
    expect(hostsOfInstall(s)).toEqual([
      `paused:${inst.id}`,
      `paused:${inst.id}`,
    ]);
    // closed from paused: the same install's value in another mode.
    await s.mk().pause(inst.id, "closed", { kind: "delete" });
    expect(hostsOfInstall(s)).toEqual([
      `closed:${inst.id}`,
      `closed:${inst.id}`,
    ]);
    expect(keep(await s.mk().unpause(inst.id, { kind: "restore" }))).toEqual({
      id: inst.id,
      mode: "serving",
    });
    expect(hostsOfInstall(s)).toEqual([inst.id, inst.id]);
    expect(signinOf(s, inst.id)).toEqual(dirOf(s, inst.id));
    expect(signinOf(s, inst.id).disabled).toBeUndefined();
    expect((await s.fake.fetch(`https://${inst.appHost}/healthz`)).status).toBe(
      200,
    );
    expect(await s.p.status(inst.id)).toMatchObject({ registryDrift: null });
  });

  it("writes HOSTS before the sign-in copy (exposure drops first)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const n = s.fake.log.length;
    await s.mk().pause(inst.id, "paused", { kind: "suspend" });
    const puts = kvPuts(s, n).map((e) =>
      e.path.includes(s.hostsId)
        ? "hosts"
        : e.path.includes(s.regId)
          ? "signin"
          : "other",
    );
    expect(puts).toEqual(["hosts", "hosts", "signin"]);
  });

  it("a host held by another id is refused (slug_taken), the sign-in copy untouched, the lease released", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.kvValues(s.hostsId).set(inst.contentHost, "paused:iw2otheraaaa");
    const e = await fails(s.mk().pause(inst.id, "paused", { kind: "suspend" }));
    expect(provisionErrorCode(e)).toBe("slug_taken");
    expect(signinOf(s, inst.id).disabled).toBeUndefined();
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("P22 (#1593): a stale REST read equal to the target does not skip the HOSTS write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.mk().pause(inst.id, "closed", { kind: "delete" });
    expect(hostsOfInstall(s)).toEqual([
      `closed:${inst.id}`,
      `closed:${inst.id}`,
    ]);
    // Every HOSTS read returns the serving value, as a stale read would
    // right after the delete wrote closed.
    const p = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        if (
          req.method === "GET" &&
          req.url.includes(`/storage/kv/namespaces/${s.hostsId}/values/`)
        )
          return new Response(inst.id, { status: 200 });
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });
    const n = s.fake.log.length;
    await p.unpause(inst.id, { kind: "restore" });
    expect(kvPuts(s, n).filter((e) => e.path.includes(s.hostsId))).toHaveLength(
      2,
    );
    expect(hostsOfInstall(s)).toEqual([inst.id, inst.id]);
  });

  it("P22 (#1593): stale HOSTS and registry reads equal to the target do not skip the writes; sign-in ends enabled", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const servingEntry = s.fake.kvValues(s.regId).get(registryKey(inst.id));
    expect(servingEntry).toBeDefined();
    await s.mk().pause(inst.id, "closed", { kind: "delete" });
    expect(signinOf(s, inst.id).disabled).toBe(true);
    // Reads return the serving values, as stale reads would right after
    // the delete wrote closed and disabled.
    const p = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        if (req.method === "GET") {
          if (req.url.includes(`/storage/kv/namespaces/${s.hostsId}/values/`))
            return new Response(inst.id, { status: 200 });
          if (req.url.includes(`/storage/kv/namespaces/${s.regId}/values/`))
            return new Response(servingEntry as string, { status: 200 });
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });
    await p.unpause(inst.id, { kind: "restore" });
    expect(hostsOfInstall(s)).toEqual([inst.id, inst.id]);
    expect(signinOf(s, inst.id).disabled).toBeFalsy();
  });

  it("near expiry: suspend warns and goes on; resume refuses before any write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.tokenInfo.expires_on = new Date(NOW + 86_400_000).toISOString();
    const p = s.mk();
    await p.pause(inst.id, "paused", { kind: "suspend" });
    expect(p.notes.join("\n")).toMatch(/WARNING/);
    const n = s.fake.log.length;
    const e = await fails(s.mk().unpause(inst.id, { kind: "resume" }));
    expect(e).not.toBeInstanceOf(ProvisionRetry);
    expect(provisionErrorCode(e)).toBe("invalid_state");
    expect(kvPuts(s, n)).toEqual([]);
    expect(hostsOfInstall(s)).toEqual([
      `paused:${inst.id}`,
      `paused:${inst.id}`,
    ]);
  });

  it("an install with no broker entry pauses its hosts only", async () => {
    const s = setup();
    const inst = keep(await s.mk({ brokerEnabled: false }).create(input()));
    expect(signinOf(s, inst.id)).toBeUndefined();
    await s
      .mk({ brokerEnabled: false })
      .pause(inst.id, "paused", { kind: "suspend" });
    expect(hostsOfInstall(s)).toEqual([
      `paused:${inst.id}`,
      `paused:${inst.id}`,
    ]);
    expect(signinOf(s, inst.id)).toBeUndefined();
  });

  it("a purge after pause(closed) deletes both HOSTS keys; the deleted sweep clears a stale paused: value", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.mk().pause(inst.id, "closed", { kind: "delete" });
    const r = keep(await s.mk().delete(inst.id, inst.id));
    expect(r).toMatchObject({ ok: true, state: "deleted" });
    expect(hostsOfInstall(s)).toEqual([undefined, undefined]);
    s.fake.kvValues(s.hostsId).set(inst.appHost, `paused:${inst.id}`);
    await s.mk().delete(inst.id, inst.id);
    expect(hostsOfInstall(s)).toEqual([undefined, undefined]);
    expect(s.audit(inst.id)).toContain("delete.unmap_stale");
  });

  it("updateVars with registryDisabled keeps a paused install's sign-in copy off; the directory copy follows the domains", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(
        input("finqore", { vars: { AUTH_DOMAINS: "a.example" } }),
      ),
    );
    await s.mk().pause(inst.id, "paused", { kind: "suspend" });
    await s
      .mk({ registryDisabled: true })
      .updateVars(inst.id, { AUTH_DOMAINS: "b.example" });
    expect(signinOf(s, inst.id)).toMatchObject({
      disabled: true,
      domains: ["b.example"],
    });
    expect(dirOf(s, inst.id)).toMatchObject({ domains: ["b.example"] });
    expect(dirOf(s, inst.id).disabled).toBeUndefined();
  });

  it("registryDisabled on a serving install's updateVars turns the sign-in copy off", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(
        input("finqore", { vars: { AUTH_DOMAINS: "a.example" } }),
      ),
    );
    await s
      .mk({ registryDisabled: true })
      .updateVars(inst.id, { AUTH_DOMAINS: "b.example" });
    expect(signinOf(s, inst.id).disabled).toBe(true);
    expect(dirOf(s, inst.id).disabled).toBeUndefined();
  });
});

describe("verify_clean retries Cloudflare read lag, nothing else (#1352)", () => {
  const BROKER = "BROKER_SIGNING_KEY";
  /** The settings and secret list GETs since `from` in the fake's log. */
  const reads = (s: S, from: number) => {
    const gets = s.fake.log.slice(from).filter((e) => e.method === "GET");
    return {
      settings: gets.filter((e) => /\/settings(\?|$)/.test(e.path)).length,
      secrets: gets.filter((e) => /\/secrets(\?|$)/.test(e.path)).length,
    };
  };
  const audited = (s: S, action: string) =>
    (
      s
        .db()
        .prepare("SELECT detail FROM hosted_audit WHERE action = ? ORDER BY id")
        .all(action) as { detail: string }[]
    ).map((r) => JSON.parse(r.detail) as Record<string, unknown>);
  /**
   * A provisioner whose secret list and settings GETs pass through `secrets`
   * and `settings` from the verify_clean step on, counting reads from there
   * and every sleep.
   */
  const lagged = (
    s: S,
    edits: {
      secrets?: (names: string[], read: number) => string[];
      settings?: (
        bs: { name: string; type: string; [k: string]: unknown }[],
        read: number,
      ) => { name: string; type: string; [k: string]: unknown }[];
    },
    over: Partial<WfpOptions> = {},
  ) => {
    const t = { on: false, from: 0, secretReads: 0, settingReads: 0 };
    const waits: number[] = [];
    /** At each secret list read: how far the lease runs past now. */
    const leaseLeft: number[] = [];
    s.fake.secretsEdit = (_sc, names) => {
      if (!t.on) return names;
      const r = s.db().prepare("SELECT lease_until FROM installs").get() as {
        lease_until: number;
      };
      leaseLeft.push(r.lease_until - s.clock.now());
      return edits.secrets ? edits.secrets(names, ++t.secretReads) : names;
    };
    s.fake.settingsEdit = (_sc, bs) =>
      t.on && edits.settings ? edits.settings(bs, ++t.settingReads) : bs;
    const p = s.mk({
      onStep: (st) => {
        if (st !== "verify_clean") return;
        t.on = true;
        t.from = s.fake.log.length;
      },
      sleep: async (ms) => {
        if (t.on) waits.push(ms);
        await s.clock.sleep(ms);
      },
      ...over,
    });
    return { p, waits, leaseLeft, reads: () => reads(s, t.from) };
  };
  const without =
    (name: string, upTo = Number.POSITIVE_INFINITY) =>
    (names: string[], read: number) =>
      read <= upTo ? names.filter((n) => n !== name) : names;

  it("a secret missing on the first read, then present: passes, no prod_dirty", async () => {
    const s = setup();
    const l = lagged(s, { secrets: without(BROKER, 1) });
    const inst = keep(await l.p.create(input()));
    expect(l.reads()).toEqual({ settings: 2, secrets: 2 });
    expect(l.waits).toEqual([VERIFY_CLEAN_INTERVAL_MS]);
    expect(audited(s, "verify_clean.retry")).toEqual([
      { read: 1, missing: BROKER },
    ]);
    expect(s.audit(inst.id)).not.toContain("verify_clean.refused");
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("a binding missing on the first two reads, then present: passes", async () => {
    const s = setup();
    const l = lagged(s, {
      settings: (bs, read) =>
        read <= 2 ? bs.filter((b) => b.name !== "PLAN") : bs,
    });
    keep(await l.p.create(input()));
    expect(l.reads()).toEqual({ settings: 3, secrets: 3 });
    expect(audited(s, "verify_clean.retry")).toEqual([
      { read: 1, missing: "PLAN (plain_text)" },
      { read: 2, missing: "PLAN (plain_text)" },
    ]);
  });

  it("a secret missing on every read: prod_dirty with today's reason, after the bounded reads", async () => {
    const s = setup();
    const l = lagged(s, { secrets: without(BROKER) });
    const e = await fails(l.p.create(input()));
    expect(provisionErrorCode(e)).toBe("prod_dirty");
    expect(e.message).toMatch(
      `verify_clean refused: secret ${BROKER} is missing`,
    );
    expect(l.reads()).toEqual({
      settings: VERIFY_CLEAN_ATTEMPTS,
      secrets: VERIFY_CLEAN_ATTEMPTS,
    });
    expect(VERIFY_CLEAN_ATTEMPTS).toBe(6);
    expect(VERIFY_CLEAN_INTERVAL_MS).toBe(10_000);
    expect(l.waits).toEqual(
      Array(VERIFY_CLEAN_ATTEMPTS - 1).fill(VERIFY_CLEAN_INTERVAL_MS),
    );
    // The lease is renewed right before every read, the re-reads included.
    expect(l.leaseLeft).toEqual(Array(VERIFY_CLEAN_ATTEMPTS).fill(LEASE));
    // Far below the lease (30 minutes).
    expect(VERIFY_CLEAN_ATTEMPTS * VERIFY_CLEAN_INTERVAL_MS).toBeLessThan(
      2 * 60_000,
    );
    expect(audited(s, "verify_clean.retry")).toHaveLength(
      VERIFY_CLEAN_ATTEMPTS - 1,
    );
    expect(audited(s, "verify_clean.refused")).toEqual([
      { reason: `secret ${BROKER} is missing` },
    ]);
    expect(s.fake.kvValues(s.hostsId).size).toBe(0);
  });

  it("the reads and their spacing are options", async () => {
    const s = setup();
    const l = lagged(
      s,
      { secrets: without(BROKER) },
      { verifyCleanAttempts: 2, verifyCleanIntervalMs: 7 },
    );
    expect(provisionErrorCode(await fails(l.p.create(input())))).toBe(
      "prod_dirty",
    );
    expect(l.reads()).toEqual({ settings: 2, secrets: 2 });
    expect(l.waits).toEqual([7]);
  });

  it.each([
    [
      "an extra secret",
      { secrets: (n: string[]) => [...n, "EXTRA_KEY"] },
      "secret EXTRA_KEY is not expected",
    ],
    [
      "a refused binding type",
      {
        settings: (bs: { name: string; type: string }[]) => [
          ...bs,
          { name: "PEER", type: "service" },
        ],
      },
      "binding PEER is a service binding",
    ],
    [
      "a hook secret on a non-test install",
      { secrets: (n: string[]) => [...n, "TEST_HOOK_KEY"] },
      "TEST_HOOK_KEY is set on a non-test install",
    ],
    [
      "a missing secret plus an extra one",
      {
        secrets: (n: string[]) => [
          ...n.filter((x) => x !== BROKER),
          "EXTRA_KEY",
        ],
      },
      "secret EXTRA_KEY is not expected",
    ],
    [
      "a missing binding plus an extra one",
      {
        settings: (bs: { name: string; type: string; text?: string }[]) =>
          bs
            .filter((b) => b.name !== "PLAN")
            .concat([{ name: "EXTRA", type: "plain_text", text: "x" }]),
      },
      "binding EXTRA (plain_text) is not in the render",
    ],
    [
      "a changed plain_text value",
      {
        settings: (bs: { name: string; type: string; text?: string }[]) =>
          bs.map((b) => (b.name === "PLAN" ? { ...b, text: "free" } : b)),
      },
      "binding PLAN (plain_text) has another value than the render",
    ],
    [
      "a duplicated secret name",
      { secrets: (n: string[]) => [...n, BROKER] },
      "a secret is listed twice",
    ],
  ] as const)(
    "%s: refused on the first read, never retried",
    async (_n, edits, why) => {
      const s = setup();
      const l = lagged(s, edits as never);
      const e = await fails(l.p.create(input()));
      expect(provisionErrorCode(e)).toBe("prod_dirty");
      expect(l.reads()).toEqual({ settings: 1, secrets: 1 });
      expect(l.waits).toEqual([]);
      expect(audited(s, "verify_clean.retry")).toEqual([]);
      expect(audited(s, "verify_clean.refused")).toEqual([{ reason: why }]);
    },
  );

  it("an upgrade rides out a lagging secret list; one missing on every read is prodDirty", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const a = lagged(s, { secrets: without(BROKER, 1) });
    expect(keep(await a.p.upgrade(inst.id, "0.24.0"))).toMatchObject({
      ok: true,
    });
    expect(a.reads()).toEqual({ settings: 2, secrets: 2 });
    const b = lagged(s, { secrets: without(BROKER) });
    const r = keep(await b.p.rollback(inst.id));
    expect(r).toMatchObject({ ok: false, prodDirty: true });
    expect(r.reason).toMatch(`secret ${BROKER} is missing`);
    expect(b.reads()).toEqual({
      settings: VERIFY_CLEAN_ATTEMPTS,
      secrets: VERIFY_CLEAN_ATTEMPTS,
    });
  });

  it("verifyCleanProblems: kinds, and verifyCleanRefusal is the first reason", async () => {
    const { CREATE_SECRETS } = await import("../src/wfp.js");
    const v: VerifyCleanInput = {
      id: W2_ID,
      sent: { bindings: [{ name: "PLAN", type: "plain_text", text: "paid" }] },
      rec: { variant: "release" } as unknown as ReleaseRecord,
      broker: true,
      codes: false,
      testHooks: false,
      lastTag: null,
      tag: null,
    };
    const missingOnly = { bindings: [], secrets: [...CREATE_SECRETS] };
    expect(verifyCleanProblems(missingOnly, v)).toEqual([
      {
        kind: "missing",
        name: "PLAN (plain_text)",
        reason: "binding PLAN (plain_text) is missing",
      },
      { kind: "missing", name: BROKER, reason: `secret ${BROKER} is missing` },
    ]);
    const mixed = { ...missingOnly, secrets: [...CREATE_SECRETS, "X"] };
    expect(verifyCleanProblems(mixed, v).map((p) => p.kind)).toEqual([
      "missing",
      "other",
      "missing",
    ]);
    expect(verifyCleanRefusal(mixed, v)).toBe(
      "binding PLAN (plain_text) is missing",
    );
    // Each of these is `other` (refused on the first read), never `missing`.
    const clean: {
      bindings: { name: string; type: string; text?: string }[];
      secrets: string[];
    } = {
      bindings: [{ name: "PLAN", type: "plain_text", text: "paid" }],
      secrets: [...CREATE_SECRETS, BROKER],
    };
    const others: [string, typeof clean, VerifyCleanInput, string][] = [
      [
        "wrong variant",
        clean,
        { ...v, rec: { variant: "redline" } as unknown as ReleaseRecord },
        "the release variant is redline",
      ],
      [
        "wrong DO tag",
        clean,
        { ...v, tag: "v8" },
        "the Durable Object tag is v8, not none",
      ],
      [
        "value mismatch",
        {
          ...clean,
          bindings: [{ name: "PLAN", type: "plain_text", text: "free" }],
        },
        v,
        "binding PLAN (plain_text) has another value than the render",
      ],
      [
        "duplicate secret",
        { ...clean, secrets: [...clean.secrets, BROKER] },
        v,
        "a secret is listed twice",
      ],
      [
        "refused binding type",
        {
          ...clean,
          bindings: [...clean.bindings, { name: "PEER", type: "service" }],
        },
        v,
        "binding PEER is a service binding",
      ],
      [
        "hook name on a non-test install",
        {
          ...clean,
          bindings: [
            ...clean.bindings,
            { name: "TEST_DOMAIN", type: "plain_text", text: "x" },
          ],
        },
        v,
        "TEST_DOMAIN is set on a non-test install",
      ],
    ];
    for (const [what, live, input, reason] of others) {
      const ps = verifyCleanProblems(live, input);
      expect(ps[0], what).toEqual({ kind: "other", reason });
      expect(
        ps.every((p) => p.kind === "other"),
        what,
      ).toBe(true);
    }
    expect(
      verifyCleanProblems(
        {
          bindings: [{ name: "PLAN", type: "plain_text", text: "paid" }],
          secrets: [...CREATE_SECRETS, BROKER],
        },
        v,
      ),
    ).toEqual([]);
    // #1048: RL_GITHUB_WEBHOOK is clean only as a planned ratelimit binding;
    // a same-name secret or non-ratelimit binding is still refused.
    const withWebhookRl = {
      ...v,
      sent: {
        bindings: [
          ...v.sent.bindings,
          { name: "RL_GITHUB_WEBHOOK", type: "ratelimit" },
        ],
      },
    };
    expect(
      verifyCleanProblems(
        {
          bindings: [
            { name: "PLAN", type: "plain_text", text: "paid" },
            { name: "RL_GITHUB_WEBHOOK", type: "ratelimit" },
          ],
          secrets: [...CREATE_SECRETS, BROKER],
        },
        withWebhookRl,
      ),
    ).toEqual([]);
    expect(
      verifyCleanProblems(
        {
          bindings: [{ name: "PLAN", type: "plain_text", text: "paid" }],
          secrets: [...CREATE_SECRETS, BROKER, "RL_GITHUB_WEBHOOK"],
        },
        v,
      ),
    ).toEqual(
      expect.arrayContaining([
        {
          kind: "other",
          reason: "RL_GITHUB_WEBHOOK is set on a non-test install",
        },
      ]),
    );
    expect(
      verifyCleanProblems(
        {
          bindings: [
            { name: "PLAN", type: "plain_text", text: "paid" },
            { name: "RL_GITHUB_WEBHOOK", type: "plain_text", text: "x" },
          ],
          secrets: [...CREATE_SECRETS, BROKER],
        },
        v,
      ),
    ).toEqual(
      expect.arrayContaining([
        {
          kind: "other",
          reason: "RL_GITHUB_WEBHOOK is set on a non-test install",
        },
      ]),
    );
  });
});

describe("W2 upgrade and rollback: verify_clean and onStep (5.4)", () => {
  const dirtyAt = (s: S, version?: string) => {
    s.fake.settingsEdit = (sc, bs) =>
      version === undefined ||
      (sc.metadata.tags as string[]).includes(`v${version}`)
        ? [...bs, { name: "PEER", type: "service" }]
        : bs;
  };

  it("upgrade reports upload, verify_clean and health", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const seen: WfpStep[] = [];
    const r = keep(
      await s
        .mk({ onStep: (st) => void seen.push(st) })
        .upgrade(inst.id, "0.24.0"),
    );
    expect(r).toMatchObject({ ok: true });
    expect(seen).toEqual(["upload", "verify_clean", "health"]);
  });

  it("a dirty upgrade stays on the new version and is prodDirty (#1106)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    dirtyAt(s, "0.24.0");
    const r = keep(await s.mk().upgrade(inst.id, "0.24.0"));
    expect(r).toMatchObject({
      ok: false,
      rolledBack: false,
      forwardFix: true,
      prodDirty: true,
    });
    expect(r.reason).toMatch(/verify_clean refused/);
    expect(s.row(inst.id)).toMatchObject({
      version: "0.24.0",
      state: "active",
      lease: null,
    });
    expect(s.audit(inst.id)).toContain("verify_clean.refused");
  });

  it("a dirty upgrade with no rollback (previous version revoked) is prodDirty", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.rel.st.floor = signFloor("staging", { seq: 2, revoked: ["0.23.0"] });
    dirtyAt(s, "0.24.0");
    const r = keep(await s.mk().upgrade(inst.id, "0.24.0"));
    expect(r).toMatchObject({
      ok: false,
      rolledBack: false,
      forwardFix: true,
      prodDirty: true,
    });
  });

  it("rollback reports upload, verify_clean and health, and a dirty rollback is prodDirty", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    const seen: WfpStep[] = [];
    const ok = keep(
      await s.mk({ onStep: (st) => void seen.push(st) }).rollback(inst.id),
    );
    expect(ok).toMatchObject({ ok: true, rolledBack: true });
    expect(seen).toEqual(["upload", "verify_clean", "health"]);
    await s.mk().upgrade(inst.id, "0.24.0");
    dirtyAt(s, "0.23.0");
    const r = keep(await s.mk().rollback(inst.id));
    expect(r).toMatchObject({ ok: false, rolledBack: true, prodDirty: true });
    expect(r.reason).toMatch(/verify_clean refused/);
  });

  it("an upgrade through directFetch checks health on the script, with testHooks", async () => {
    const s = setup();
    const inst = keep(
      await s.mk().create(input("finqore", { installId: W2_ID })),
    );
    const n = s.fake.dispatched.length;
    const r = keep(
      await s.mk({ fetch: directOf(s) }).upgrade(inst.id, "0.24.0"),
    );
    expect(r).toMatchObject({ ok: true });
    expect(s.fake.dispatched.slice(n).map((d) => d.path)).toContain("/healthz");
  });
});

describe("the binding id audit, stage 1 (#1137)", () => {
  const AUDIT = "verify_clean.binding_ids";
  const lines = (s: S, id: string) =>
    (
      s
        .db()
        .prepare(
          "SELECT detail FROM hosted_audit WHERE install_id = ? AND action = ? ORDER BY id",
        )
        .all(id, AUDIT) as { detail: string }[]
    ).map(
      (r) =>
        JSON.parse(r.detail) as {
          problems: number;
          detail: string;
          shape: string;
          bookmark: string;
        },
    );
  /** A provisioner whose Cloudflare client misbehaves during verify_clean. */
  const faulty = (
    s: S,
    edit: (cf: ReturnType<S["cfWith"]>, during: () => boolean) => object,
  ) => {
    const cf = s.cfWith();
    let step = "";
    return s.mk({
      cf: { ...cf, ...edit(cf, () => step === "verify_clean") },
      onStep: (x: string) => {
        step = x;
      },
      bindingIdAuditMs: 5,
    });
  };

  it("writes a clean line at create, upgrade, rollback and a var change", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    expect(lines(s, inst.id)).toHaveLength(1);
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    expect(lines(s, inst.id)).toHaveLength(2);
    await s.p.rollback(inst.id);
    expect(lines(s, inst.id)).toHaveLength(3);
    await s.p.updateVars(inst.id, {});
    expect(lines(s, inst.id)).toHaveLength(4);
    for (const l of lines(s, inst.id)) {
      expect(l).toMatchObject({ problems: 0, detail: "", bookmark: "ok" });
      expect(l.shape).toContain("d1:");
    }
  });

  it("reports a foreign binding and refuses nothing", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.settingsEdit = (_s, bindings) =>
      bindings.map((b) =>
        b.type === "d1" ? { ...b, id: "another-install" } : b,
      );
    expect(keep(await s.p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
    const last = lines(s, inst.id).at(-1);
    expect(last?.problems).toBe(1);
    expect(last?.detail).toBe("DB:d1_foreign");
    expect(JSON.stringify(last)).not.toContain("another-install");
  });

  it("a token that can't read a bookmark is reported, and refuses nothing", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.bookmarkFails = true;
    expect(keep(await s.p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
    const last = lines(s, inst.id).at(-1);
    expect(last?.bookmark).not.toBe("ok");
    expect(last?.problems).toBe(0);
  });

  it("a bookmark call that throws is in the line, and the job carries on", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const p = faulty(s, (cf, during) => ({
      d1Bookmark: (id: string) =>
        during() ? Promise.reject(new TypeError("down")) : cf.d1Bookmark(id),
    }));
    expect(keep(await p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
    expect(lines(s, inst.id).at(-1)?.bookmark).toBe("TypeError");
  });

  it("fails open when the settings read throws in a var change", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const base = s.cfWith();
    let reads = 0;
    const p = s.mk({
      cf: {
        ...base,
        scriptSettings: (target, script) => {
          reads++;
          // First read is pre-flight liveInstall; second read is bindingIdAudit.
          if (reads === 1) return base.scriptSettings(target, script);
          return Promise.reject(new TypeError("down"));
        },
      },
    });
    await p.updateVars(inst.id, {});
    expect(reads).toBe(2);
    expect(lines(s, inst.id)).toHaveLength(1);
  });

  it("gives up on a bookmark call that never answers, and writes no line", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const p = faulty(s, (cf, during) => ({
      d1Bookmark: (id: string) =>
        during() ? new Promise(() => {}) : cf.d1Bookmark(id),
    }));
    expect(keep(await p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
    expect(lines(s, inst.id)).toHaveLength(1);
  });

  it("gives up on an audit write that never answers", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const cf = s.cfWith();
    const p = s.mk({
      cf: {
        ...cf,
        d1Query: (id, sql, params) =>
          (params ?? []).includes("verify_clean.binding_ids")
            ? new Promise(() => {})
            : cf.d1Query(id, sql, params),
      },
      bindingIdAuditMs: 5,
    });
    expect(keep(await p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
    expect(lines(s, inst.id)).toHaveLength(1);
  });

  it("a timed-out check that answers late writes nothing", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    let late: ((v: string) => void) | undefined;
    const p = faulty(s, (cf, during) => ({
      d1Bookmark: (id: string) =>
        during()
          ? new Promise<string>((r) => {
              late = r;
            })
          : cf.d1Bookmark(id),
    }));
    keep(await p.upgrade(inst.id, "0.24.0"));
    late?.("x");
    // Drain the late bookmark and its audit continuation before querying.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(lines(s, inst.id)).toHaveLength(1);
  });

  it.each(["secretList", "d1Bookmark"] as const)(
    "a lease lost at %s, before or in the audit, still stops the job",
    async (call) => {
      const s = setup();
      const inst = keep(await s.p.create(input()));
      const p = faulty(s, (cf, during) => ({
        [call]: (...a: [never, never]) => {
          if (during())
            s.db()
              .prepare(
                "UPDATE installs SET lease = 'someone-else' WHERE id = ?",
              )
              .run(inst.id);
          return (cf[call] as (...x: [never, never]) => unknown)(...a);
        },
      }));
      const e = await fails(p.upgrade(inst.id, "0.24.0"));
      expect(e).toBeInstanceOf(LostLease);
      expect(s.row(inst.id).lease).toBe("someone-else");
    },
  );
});

describe("MIG-2: a migration that can lose data is held (#1137)", () => {
  const applied = (s: S, id: string) =>
    s
      .installDb(id)
      .prepare("SELECT name FROM d1_migrations ORDER BY id")
      .all()
      .map((x) => (x as { name: string }).name);
  const detail = (s: S, id: string, action: string) =>
    (
      s
        .db()
        .prepare(
          "SELECT detail FROM hosted_audit WHERE install_id = ? AND action = ?",
        )
        .all(id, action) as { detail: string }[]
    ).map((r) => JSON.parse(r.detail));

  it.each([
    ["0.24.5", "9002_rebuild.sql (drop_table)"],
    ["0.24.6", "9003_marked.sql (marker)"],
  ])("%s without the flag: held, nothing touched", async (to, files) => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const before = applied(s, inst.id);
    const w = uploads(s.fake, 0).length;
    const e = await fails(s.p.upgrade(inst.id, to));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.code).toBe("migration_held");
    expect(applied(s, inst.id)).toEqual(before);
    expect(uploads(s.fake, 0)).toHaveLength(w);
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.23.0",
      lease: null,
    });
    expect(detail(s, inst.id, "upgrade.held")).toEqual([
      { to, migrations: files },
    ]);
  });

  it("fleet crosses a reviewed migration with a restore point and holds an unmarked rebuild", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const db = s.installDb(inst.id);
    db.exec(
      "CREATE TABLE t5_marked (id INTEGER); INSERT INTO t5_marked VALUES (1), (2)",
    );
    const opts = { reviewedFleetMigration: true };
    const held = await fails(s.p.upgrade(inst.id, "0.24.5", opts));
    expect(held.code).toBe("migration_held");
    s.fake.bookmarkFails = true;
    expect((await fails(s.p.upgrade(inst.id, "0.24.6", opts))).code).toBe(
      "restore_point_failed",
    );
    expect(db.prepare("SELECT id FROM t5_marked ORDER BY id").all()).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
    s.fake.bookmarkFails = false;
    expect(keep(await s.p.upgrade(inst.id, "0.24.6", opts)).ok).toBe(true);
    expect(detail(s, inst.id, "upgrade.restore_point")).toHaveLength(1);
    expect(db.prepare("SELECT id FROM t5_marked").all()).toEqual([{ id: 2 }]);
  });

  it("with the flag: a restore point first, then the upgrade", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const r = keep(await s.p.upgrade(inst.id, "0.24.6", { nonAdditive: true }));
    expect(r).toMatchObject({ ok: true, to: "0.24.6" });
    expect(applied(s, inst.id)).toContain("9003_marked.sql");
    expect(detail(s, inst.id, "upgrade.restore_point")).toEqual([
      {
        bookmark: `bookmark-${s.row(inst.id).d1_id}`,
        migrations: "9003_marked.sql (marker)",
      },
    ]);
    // The bookmark, then the audit row that keeps it, then the migration.
    const at = (re: RegExp) =>
      s.fake.raw.findIndex((x) => re.test(x.path + x.body));
    const bookmark = at(/time_travel\/bookmark/);
    const audit = at(/upgrade\.restore_point/);
    const migrated = at(/INSERT INTO d1_migrations[\s\S]*9003_marked/);
    expect(bookmark).toBeGreaterThanOrEqual(0);
    expect(audit).toBeGreaterThan(bookmark);
    expect(migrated).toBeGreaterThan(audit);
  });

  it("with the flag but no bookmark: refused, nothing touched", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const before = applied(s, inst.id);
    s.fake.bookmarkFails = true;
    const e = await fails(
      s.p.upgrade(inst.id, "0.24.6", { nonAdditive: true }),
    );
    expect(e.code).toBe("restore_point_failed");
    expect(applied(s, inst.id)).toEqual(before);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
    expect(detail(s, inst.id, "upgrade.held")).toEqual([
      {
        to: "0.24.6",
        migrations: "9003_marked.sql (marker)",
        reason: "no_restore_point",
      },
    ]);
  });

  it("an additive upgrade needs no flag and no restore point", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.bookmarkFails = true;
    keep(await s.p.upgrade(inst.id, "0.24.0", { nonAdditive: true }));
    expect(s.audit(inst.id)).not.toContain("upgrade.restore_point");
  });

  it("a held file this install already ran isn't pending", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.6", { nonAdditive: true }));
    const r = keep(await s.p.upgrade(inst.id, "0.24.7"));
    expect(r.ok).toBe(true);
    expect(s.audit(inst.id)).not.toContain("upgrade.held");
  });

  it("create runs a held file: there's no data to lose", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(input("finqore", { version: "0.24.6" })),
    );
    expect(applied(s, inst.id)).toContain("9003_marked.sql");
  });
});

describe("SS1e: the free-plan caps and the per-env create defaults", () => {
  const CAPS = [
    "FREE_STORAGE_BYTES",
    "FREE_DATA_DOCS",
    "FREE_DATA_DAILY_WRITES",
    "FREE_DATA_DAILY_WRITES_TOTAL",
  ] as const;
  const DEFAULTS = {
    FREE_STORAGE_BYTES: "1073741824",
    FREE_DATA_DOCS: "10000",
    FREE_DATA_DAILY_WRITES: "1000",
    FREE_DATA_DAILY_WRITES_TOTAL: "5000",
  };
  const plainOf = (s: S, from = 0) => {
    const meta = metaOf(uploads(s.fake, from).at(-1)?.body as string);
    return (n: string) =>
      meta.bindings.find(
        (b: { name: string; type: string }) =>
          b.name === n && b.type === "plain_text",
      )?.text as string | undefined;
  };

  it("each cap is a hosted var: 1 and 2^53-1 pass; 0, -1, 1.5 and 2^53 are refused", () => {
    for (const n of CAPS) {
      for (const ok of ["1", String(2 ** 53 - 1), ""])
        expect(hostedVarProblem(n, ok), `${n}=${ok}`).toBeUndefined();
      for (const bad of ["0", "-1", "1.5", String(2 ** 53)])
        expect(hostedVarProblem(n, bad), `${n}=${bad}`).toMatch(
          new RegExp(`invalid var ${n}`),
        );
    }
  });

  it("the defaults are the hosted Solo caps in both envs", () => {
    for (const e of ["staging", "prod"] as const) {
      expect(Object.keys(HOSTED_DEFAULT_VARS[e]).sort()).toEqual(
        [...CAPS].sort(),
      );
      expect(HOSTED_DEFAULT_VARS[e]).toEqual(DEFAULTS);
      expect(withDefaultVars({ A: "1" }, HOSTED_DEFAULT_VARS[e])).toEqual({
        A: "1",
        ...DEFAULTS,
      });
    }
  });

  it("create renders the env default when the caller passes none, and stores it", async () => {
    const s = setup();
    const p = s.mk({ defaultVars: DEFAULTS });
    const inst = keep(await p.create(input()));
    const plain = plainOf(s);
    for (const [k, v] of Object.entries(DEFAULTS)) expect(plain(k)).toBe(v);
    expect(JSON.parse(s.row(inst.id).vars)).toEqual(DEFAULTS);
  });

  it("a caller value wins over the default", async () => {
    const s = setup();
    const p = s.mk({ defaultVars: DEFAULTS });
    const inst = keep(
      await p.create(input("finqore", { vars: { FREE_DATA_DOCS: "7" } })),
    );
    const plain = plainOf(s);
    expect(plain("FREE_DATA_DOCS")).toBe("7");
    expect(plain("FREE_STORAGE_BYTES")).toBe(DEFAULTS.FREE_STORAGE_BYTES);
    expect(JSON.parse(s.row(inst.id).vars).FREE_DATA_DOCS).toBe("7");
  });

  it("updateVars changes or clears them, and a default never comes back", async () => {
    const s = setup();
    const p = s.mk({ defaultVars: DEFAULTS });
    const inst = keep(await p.create(input()));
    let from = s.fake.log.length;
    await p.updateVars(inst.id, { ...DEFAULTS, FREE_DATA_DOCS: "9" });
    expect(plainOf(s, from)("FREE_DATA_DOCS")).toBe("9");
    from = s.fake.log.length;
    await p.updateVars(inst.id, { FREE_DATA_DOCS: "" });
    const plain = plainOf(s, from);
    expect(plain("FREE_DATA_DOCS")).toBe("");
    expect(plain("FREE_STORAGE_BYTES")).toBeUndefined();
    expect(plain("FREE_DATA_DAILY_WRITES")).toBeUndefined();
    expect(JSON.parse(s.row(inst.id).vars)).toEqual({ FREE_DATA_DOCS: "" });
  });

  it("an install that never had them renders none, on create and on upgrade", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    for (const n of CAPS) expect(plainOf(s)(n)).toBeUndefined();
    // A default set later never reaches an existing install.
    const from = s.fake.log.length;
    await s.mk({ defaultVars: DEFAULTS }).upgrade(inst.id, "0.24.0");
    for (const n of CAPS) expect(plainOf(s, from)(n)).toBeUndefined();
    expect(JSON.parse(s.row(inst.id).vars)).toEqual({});
  });
});

describe("every same-state claim: the holding job re-takes, another job is refused (#1326)", () => {
  const A = "job:01JOBAAAAAAAAAAAAAAAAAAAAA";
  const B = "job:01JOBBBBBBBBBBBBBBBBBBBBBB";
  type S = ReturnType<typeof setup>;
  /** A dead attempt of job A left its lease on the row, live for 10 min. */
  const plant = (s: S, id: string) => {
    const lease = holderLease(A);
    s.db()
      .prepare("UPDATE installs SET lease = ?, lease_until = ? WHERE id = ?")
      .run(lease, s.clock.now() + 10 * 60_000, id);
    return lease;
  };
  const cases: [
    string,
    (s: S, id: string) => Promise<void>,
    (p: WfpProvisioner, id: string) => Promise<unknown>,
  ][] = [
    ["owner_token", async () => {}, (p, id) => p.reissueOwnerToken(id, id)],
    [
      "suspend (pause)",
      async () => {},
      (p, id) => p.pause(id, "paused", { kind: "suspend" }),
    ],
    [
      "resume (unpause)",
      async (s, id) => {
        await s.p.pause(id, "paused", { kind: "suspend" });
      },
      (p, id) => p.unpause(id, { kind: "resume" }),
    ],
    ["delete phase 1", async () => {}, (p, id) => p.delete(id, id)],
    [
      "delete phase 2 (a retry after phase 1 settled)",
      async (s, id) => {
        s.fake.inject((m, p) => m === "DELETE" && /\/scripts\/oa-s-/.test(p), {
          status: 400,
          message: "boom",
        });
        await fails(s.p.delete(id, id));
        expect(s.row(id)).toMatchObject({ state: "deleting", lease: null });
      },
      (p, id) => p.delete(id, id),
    ],
  ];
  for (const [name, before, op] of cases)
    it(name, async () => {
      const s = setup();
      const inst = keep(await s.p.create(input()));
      await before(s, inst.id);
      const lease = plant(s, inst.id);
      const other = await fails(op(s.mk({ leaseHolder: B }), inst.id));
      expect(other.code, name).toBe("lease_held");
      expect(s.row(inst.id).lease, name).toBe(lease);
      keep(await op(s.mk({ leaseHolder: A }), inst.id));
      expect(s.row(inst.id).lease, name).toBeNull();
    });

  it("turnstile rotation", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const lease = plant(s, inst.id);
    const other = keep(
      await s.mk({ leaseHolder: B }).rotateTurnstileSecret("staging"),
    );
    expect(other[0]).toMatchObject({ ok: false });
    expect(s.row(inst.id).lease).toBe(lease);
    const mine = keep(
      await s.mk({ leaseHolder: A }).rotateTurnstileSecret("staging"),
    );
    expect(mine[0]).toMatchObject({ ok: true });
    expect(s.row(inst.id).lease).toBeNull();
  });
});

describe("a killed upgrade, rollback or vars change: its own job's retry re-takes the upgrading row (#1501)", () => {
  const A = "job:01JOBAAAAAAAAAAAAAAAAAAAAA";
  const B = "job:01JOBBBBBBBBBBBBBBBBBBBBBB";
  type S = ReturnType<typeof setup>;
  /** Job A's dead attempt left the row upgrading under its lease. */
  const kill = (
    s: S,
    id: string,
    o: { expired?: boolean; row?: Record<string, string> } = {},
  ) => {
    const lease = holderLease(A);
    s.db()
      .prepare(
        "UPDATE installs SET state = 'upgrading', lease = ?, lease_until = ? WHERE id = ?",
      )
      .run(lease, s.clock.now() + (o.expired ? -60_000 : 10 * 60_000), id);
    for (const [k, v] of Object.entries(o.row ?? {}))
      s.db().prepare(`UPDATE installs SET ${k} = ? WHERE id = ?`).run(v, id);
    return lease;
  };
  const startMarker = (
    s: S,
    id: string,
    job: string,
    from: string,
    to: string,
  ) =>
    s
      .db()
      .prepare(
        "INSERT INTO hosted_audit (at, install_id, action, detail) VALUES (?, ?, 'rollback.start', ?)",
      )
      .run(
        s.clock.now(),
        id,
        canonicalJson({ from, to, job: leaseJobPart(job) }),
      );
  const refusedAndUntouched = async (
    s: S,
    id: string,
    lease: string,
    op: (p: WfpProvisioner) => Promise<unknown>,
  ) => {
    const before = s.row(id);
    await fails(op(s.mk({ leaseHolder: B })));
    await fails(op(s.p));
    expect(s.row(id)).toEqual(before);
    expect(s.row(id).lease).toBe(lease);
  };

  it("upgrade killed before the version write: the retry runs it again", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const lease = kill(s, inst.id);
    await refusedAndUntouched(s, inst.id, lease, (p) =>
      p.upgrade(inst.id, "0.24.0"),
    );
    expect(
      keep(await s.mk({ leaseHolder: A }).upgrade(inst.id, "0.24.0")),
    ).toMatchObject({ from: "0.23.0", to: "0.24.0", ok: true });
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.0",
      previous_version: "0.23.0",
      lease: null,
    });
  });

  it("upgrade killed after the version write, lease long expired: the retry finishes it from the recorded from", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    s.db()
      .prepare(
        "UPDATE installs SET version = '0.24.2', previous_version = '0.24.0' WHERE id = ?",
      )
      .run(inst.id);
    kill(s, inst.id, { expired: true });
    expect(
      keep(await s.mk({ leaseHolder: A }).upgrade(inst.id, "0.24.2")),
    ).toMatchObject({ from: "0.24.0", to: "0.24.2", ok: true });
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.2",
      previous_version: "0.24.0",
      lease: null,
    });
  });

  it("upgrade: a row past the retry's target is refused as a downgrade, still upgrading", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.2"));
    kill(s, inst.id);
    const e = await fails(s.mk({ leaseHolder: A }).upgrade(inst.id, "0.24.0"));
    expect(e.code).toBe("downgrade_refused");
    expect(s.row(inst.id).state).toBe("upgrading");
  });

  it("rollback killed before its upload (marker or none): the retry rolls back", async () => {
    for (const marked of [false, true]) {
      const s = setup();
      const inst = keep(await s.p.create(input()));
      keep(await s.p.upgrade(inst.id, "0.24.0"));
      const lease = kill(s, inst.id);
      if (marked) startMarker(s, inst.id, A, "0.24.0", "0.23.0");
      await refusedAndUntouched(s, inst.id, lease, (p) => p.rollback(inst.id));
      expect(
        keep(await s.mk({ leaseHolder: A }).rollback(inst.id)),
      ).toMatchObject({ from: "0.24.0", to: "0.23.0", ok: true });
      expect(s.row(inst.id)).toMatchObject({
        state: "active",
        version: "0.23.0",
        previous_version: "0.24.0",
        lease: null,
      });
    }
  });

  it("rollback killed after the version swap: the retry finishes it, never swaps back", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    startMarker(s, inst.id, A, "0.24.0", "0.23.0");
    kill(s, inst.id, {
      row: { version: "0.23.0", previous_version: "0.24.0" },
    });
    expect(
      keep(await s.mk({ leaseHolder: A }).rollback(inst.id)),
    ).toMatchObject({ from: "0.24.0", to: "0.23.0", ok: true });
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.23.0",
      previous_version: "0.24.0",
      lease: null,
    });
  });

  it("rollback: another job's marker is not this job's", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    startMarker(s, inst.id, B, "0.24.0", "0.23.0");
    kill(s, inst.id);
    expect(
      keep(await s.mk({ leaseHolder: A }).rollback(inst.id)),
    ).toMatchObject({ from: "0.24.0", to: "0.23.0", ok: true });
  });

  it("vars change killed: the retry applies it; the row ends active with the vars", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const lease = kill(s, inst.id);
    const op = (p: WfpProvisioner) =>
      p.updateVars(inst.id, { AUTH_DOMAINS: "finqore.test" });
    await refusedAndUntouched(s, inst.id, lease, op);
    expect(keep(await op(s.mk({ leaseHolder: A })))).toMatchObject({
      ok: true,
    });
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
    expect(JSON.parse(s.row(inst.id).vars)).toEqual({
      AUTH_DOMAINS: "finqore.test",
    });
  });

  it("rollback: a row at neither version of the job's marker is refused, nothing written", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    startMarker(s, inst.id, A, "0.24.0", "0.23.0");
    kill(s, inst.id, {
      row: { version: "0.24.2", previous_version: "0.24.0" },
    });
    const before = s.row(inst.id);
    const e = await fails(s.mk({ leaseHolder: A }).rollback(inst.id));
    expect(e.code).toBe("invalid_state");
    expect(e.message).toMatch(
      /not where the rollback from 0\.24\.0 to 0\.23\.0 left it/,
    );
    expect(s.row(inst.id)).toEqual(before);
  });

  it("vars change killed after its vars write with google newly on: the retry cuts sessions exactly once", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const epoch = epochOf(s, inst.id);
    const next = {
      AUTH_PROVIDERS: "email,google",
      AUTH_DOMAINS: "finqore.test",
    };
    expect(epoch()).toBe(0);
    // The dead attempt armed the cut, uploaded, wrote the vars, then died
    // before the cut: the row holds the new vars and the owed, armed cut.
    const cut = "ab".repeat(16);
    kill(s, inst.id, {
      row: {
        vars: canonicalJson(next),
        session_cut: cut,
        session_cut_base: canonicalJson(CODES),
        session_cut_armed: "1",
      },
    });
    const r = keep(await s.mk({ leaseHolder: A }).updateVars(inst.id, next));
    expect(r).toMatchObject({ ok: true, sessionCut: true });
    expect(epoch()).toBe(1);
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      lease: null,
      session_cut: null,
    });
    // Another run finds google already on and no cut owed: still once.
    keep(await s.p.updateVars(inst.id, next));
    expect(epoch()).toBe(1);
    const applied = s
      .installDb(inst.id)
      .prepare("SELECT id FROM oa_session_cuts")
      .all();
    expect(applied).toEqual([{ id: cut }]);
  });

  it("a live duplicate: the retry takes over a live attempt and the first is refused at its next step, writing nothing more", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    let taken = false;
    const second = s.mk({ leaseHolder: A });
    const first = s.mk({
      leaseHolder: A,
      fetch: (async (u: RequestInfo | URL, init?: RequestInit) => {
        if (
          !taken &&
          String(u).endsWith("/mcp") &&
          String(init?.body).includes("list_artifacts")
        ) {
          taken = true;
          // The same job's second attempt, while the first is mid-run: its
          // claim re-takes the live lease through the resume path.
          keep(await second.updateVars(inst.id, { FEATURES: "beta" }));
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch,
    });
    const e = await fails(first.updateVars(inst.id, { FEATURES: "beta" }));
    expect(taken).toBe(true);
    expect(e).toBeInstanceOf(LostLease);
    const log = s.audit(inst.id);
    expect(log).toContain("vars.lost_lease");
    expect(log.filter((a) => a === "vars.done")).toHaveLength(1);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("a live duplicate upgrade with a non-additive migration: the second takes over and reuses the first's restore point; the first is refused", async () => {
    const s = setup();
    s.fake.bookmarkNumbered = true;
    const inst = keep(await s.p.create(input()));
    let taken = false;
    const second = s.mk({ leaseHolder: A });
    const first = s.mk({
      leaseHolder: A,
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        if (
          !taken &&
          String(init?.body).includes(
            "CREATE TABLE IF NOT EXISTS d1_migrations",
          )
        ) {
          taken = true;
          keep(await second.upgrade(inst.id, "0.24.6", { nonAdditive: true }));
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });
    const e = await fails(
      first.upgrade(inst.id, "0.24.6", { nonAdditive: true }),
    );
    expect(taken).toBe(true);
    expect(e).toBeInstanceOf(LostLease);
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.6",
      lease: null,
    });
    const rows = restorePoints(s, inst.id).map((r) => r.bookmark);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toBe(rows[0]);
    const log = s.audit(inst.id);
    expect(log).toContain("upgrade.lost_lease");
    expect(log).not.toContain("upgrade.restore_point_first_missing");
  });

  it("restorePointOf is not crowded out by more than 50 older rows of other jobs", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    for (let i = 0; i < 60; i++)
      restorePointRow(s, inst.id, B, `bookmark-b${i}`);
    restorePointRow(s, inst.id, A, "bookmark-first");
    kill(s, inst.id);
    const w = s.fake.log.length;
    keep(
      await s
        .mk({ leaseHolder: A })
        .upgrade(inst.id, "0.24.6", { nonAdditive: true }),
    );
    expect(bookmarkCalls(s, w)).toBe(1);
    expect(restorePoints(s, inst.id).at(-1)?.bookmark).toBe("bookmark-first");
  });

  it("with two matching rows, the oldest wins", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    restorePointRow(s, inst.id, A, "bookmark-oldest");
    restorePointRow(s, inst.id, A, "bookmark-newer");
    kill(s, inst.id);
    keep(
      await s
        .mk({ leaseHolder: A })
        .upgrade(inst.id, "0.24.6", { nonAdditive: true }),
    );
    expect(restorePoints(s, inst.id).at(-1)?.bookmark).toBe("bookmark-oldest");
  });

  it("a different job's retry is refused and writes no restore-point audit", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    kill(s, inst.id);
    const before = s.audit(inst.id);
    await fails(
      s
        .mk({ leaseHolder: B })
        .upgrade(inst.id, "0.24.6", { nonAdditive: true }),
    );
    expect(s.audit(inst.id)).toEqual(before);
  });

  const restorePointRow = (
    s: S,
    id: string,
    job: string,
    bookmark: string,
    to = "0.24.6",
  ) =>
    s
      .db()
      .prepare(
        "INSERT INTO hosted_audit (at, install_id, action, detail) VALUES (?, ?, 'upgrade.restore_point', ?)",
      )
      .run(
        s.clock.now(),
        id,
        canonicalJson({
          bookmark,
          migrations: "9003_marked.sql (marker)",
          to,
          job: leaseJobPart(job),
        }),
      );
  // The binding id audit reads the bookmark once itself, so a run that takes
  // a restore point reads it twice and one that reuses a bookmark, once.
  const bookmarkCalls = (s: S, from: number) =>
    callsTo(s.fake, /time_travel\/bookmark/, from).length;
  const restorePoints = (s: S, id: string) =>
    (
      s
        .db()
        .prepare(
          "SELECT detail FROM hosted_audit WHERE install_id = ? AND action = 'upgrade.restore_point' ORDER BY id",
        )
        .all(id) as { detail: string }[]
    ).map((r) => JSON.parse(r.detail) as { bookmark: string });

  it("an upgrade retry after a partly applied non-additive migration reuses the first attempt's restore point", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    restorePointRow(s, inst.id, A, "bookmark-first");
    kill(s, inst.id);
    const w = s.fake.log.length;
    keep(
      await s
        .mk({ leaseHolder: A })
        .upgrade(inst.id, "0.24.6", { nonAdditive: true }),
    );
    expect(bookmarkCalls(s, w)).toBe(1);
    expect(restorePoints(s, inst.id).map((r) => r.bookmark)).toEqual([
      "bookmark-first",
      "bookmark-first",
    ]);
    expect(s.audit(inst.id)).not.toContain(
      "upgrade.restore_point_first_missing",
    );
  });

  it("a retry with no first bookmark (or another job's, or another target's) takes a new one and logs that", async () => {
    for (const seed of ["none", "other-job", "other-to"] as const) {
      const s = setup();
      const inst = keep(await s.p.create(input()));
      if (seed === "other-job") restorePointRow(s, inst.id, B, "bookmark-b");
      if (seed === "other-to")
        restorePointRow(s, inst.id, A, "bookmark-old", "0.24.5");
      kill(s, inst.id);
      const w = s.fake.log.length;
      keep(
        await s
          .mk({ leaseHolder: A })
          .upgrade(inst.id, "0.24.6", { nonAdditive: true }),
      );
      expect(bookmarkCalls(s, w), seed).toBe(2);
      expect(s.audit(inst.id), seed).toContain(
        "upgrade.restore_point_first_missing",
      );
      expect(restorePoints(s, inst.id).at(-1)?.bookmark, seed).toBe(
        `bookmark-${s.row(inst.id).d1_id}`,
      );
    }
  });

  it("a first attempt (active row) takes its own bookmark, never an older job's", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    restorePointRow(s, inst.id, A, "bookmark-stale");
    const w = s.fake.log.length;
    keep(
      await s
        .mk({ leaseHolder: A })
        .upgrade(inst.id, "0.24.6", { nonAdditive: true }),
    );
    expect(bookmarkCalls(s, w)).toBe(2);
    expect(s.audit(inst.id)).not.toContain(
      "upgrade.restore_point_first_missing",
    );
  });

  it("any other operation is still refused on the upgrading row, even for the same job", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const lease = kill(s, inst.id);
    const p = s.mk({ leaseHolder: A });
    for (const op of [
      () => p.delete(inst.id, inst.id),
      () => p.reissueOwnerToken(inst.id, inst.id),
      () => p.pause(inst.id, "paused", { kind: "suspend" }),
    ]) {
      await fails(op());
      expect(s.row(inst.id)).toMatchObject({ state: "upgrading", lease });
    }
  });
});

describe("stagingBusSlugs reaches the rendered metadata (#1299 part 6)", () => {
  const featuresOf = (s: S, id: string): string =>
    String(
      (
        (s.scriptOf(id)?.metadata.bindings ?? []) as {
          name: string;
          text?: string;
        }[]
      ).find((b) => b.name === "FEATURES")?.text,
    );

  it("staging and listed: a real create and a var change send bus; unlisted does not", async () => {
    const s = setup();
    const p = s.mk({ stagingBusSlugs: ["finqore"] });
    const inst = keep(await p.create(input("finqore")));
    expect(featuresOf(s, inst.id).split(",")).toContain("bus");
    expect((await p.updateVars(inst.id, { FEATURES: "beta" })).ok).toBe(true);
    expect(featuresOf(s, inst.id).split(",")).toContain("bus");
    const other = keep(await p.create(input("other")));
    expect(featuresOf(s, other.id).split(",")).not.toContain("bus");
  });

  it("stagingBusAll: any slug gets bus on staging, never on prod (#2325)", async () => {
    const s = setup();
    const p = s.mk({ stagingBusAll: true });
    const inst = keep(await p.create(input("unlisted")));
    expect(featuresOf(s, inst.id).split(",")).toContain("bus");
    const prod = setup({ env: "prod" });
    const pp = prod.mk({ stagingBusAll: true });
    const pi = keep(await pp.create(input("unlisted")));
    expect(featuresOf(prod, pi.id).split(",")).not.toContain("bus");
  });

  it("prodBusAll: bus on prod; ignored on staging; stagingBusAll never turns prod on (#2325)", async () => {
    const prod = setup({ env: "prod" });
    const pi = keep(await prod.mk({ prodBusAll: true }).create(input("x")));
    expect(featuresOf(prod, pi.id).split(",")).toContain("bus");
    const off = setup({ env: "prod" });
    const oi = keep(
      await off
        .mk({ prodBusAll: false, stagingBusAll: true })
        .create(input("x")),
    );
    expect(featuresOf(off, oi.id).split(",")).not.toContain("bus");
    const s = setup();
    const si = keep(await s.mk({ prodBusAll: true }).create(input("x")));
    expect(featuresOf(s, si.id).split(",")).not.toContain("bus");
  });

  it("without the option, or on prod with it, no bus", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore")));
    expect(featuresOf(s, inst.id).split(",")).not.toContain("bus");
    const prod = setup({ env: "prod" });
    const pp = prod.mk({ stagingBusSlugs: ["finqore"] });
    const pi = keep(await pp.create(input("finqore")));
    expect(featuresOf(prod, pi.id).split(",")).not.toContain("bus");
  });
});

// open-artifacts#1008: installs born on d1, and the namespace's removal.
describe("OAuth namespace: born on d1, and its removal (#1008)", () => {
  const bindingsOf = (s: S, id: string) =>
    (s.scriptOf(id)?.metadata.bindings ?? []) as {
      type: string;
      name: string;
      text?: string;
    }[];
  const hasKvBinding = (s: S, id: string) =>
    bindingsOf(s, id).some(
      (b) => b.type === "kv_namespace" && b.name === "OAUTH_KV",
    );
  const oauthStore = (s: S, id: string) =>
    bindingsOf(s, id).find((b) => b.name === "OAUTH_STORE")?.text;
  const oauthNamespaces = (s: S) =>
    [...s.fake.kv.values()].filter((k) => k.title.endsWith("-oauth"));
  const storedVars = (s: S, id: string) => JSON.parse(s.row(id).vars);

  it("flag on: a new install has OAUTH_STORE=d1 stored and rendered, no OAUTH_KV binding, no namespace, no kv_id", async () => {
    const s = setup();
    const p = s.mk({ oauthBornD1: true });
    const inst = keep(await p.create(input("born")));
    expect(storedVars(s, inst.id).OAUTH_STORE).toBe("d1");
    expect(oauthStore(s, inst.id)).toBe("d1");
    expect(hasKvBinding(s, inst.id)).toBe(false);
    expect(oauthNamespaces(s)).toEqual([]);
    expect(s.row(inst.id).kv_id).toBeNull();
    expect(s.row(inst.id).state).toBe("active");
  });

  it("every later render keeps it: an upgrade, a var change and a rollback add no binding and make no namespace, even with the flag off", async () => {
    const s = setup();
    const inst = keep(await s.mk({ oauthBornD1: true }).create(input("born")));
    const off = s.mk({ oauthBornD1: false });
    await off.upgrade(inst.id, "0.24.0");
    expect(hasKvBinding(s, inst.id)).toBe(false);
    await off.updateVars(inst.id, {
      ...storedVars(s, inst.id),
      EMAIL_DAILY_CAP: "50",
    });
    expect(hasKvBinding(s, inst.id)).toBe(false);
    expect(oauthStore(s, inst.id)).toBe("d1");
    await off.rollback(inst.id);
    expect(hasKvBinding(s, inst.id)).toBe(false);
    expect(oauthNamespaces(s)).toEqual([]);
    expect(s.row(inst.id).kv_id).toBeNull();
    expect(s.row(inst.id).state).toBe("active");
  });

  describe("the hosted opt-out key and vars (open-artifacts#2652)", () => {
    const HK = "optout-hash-key-0123456789abcdefghijklmnop";
    const optoutBits = (s: S, id: string) => ({
      key: s.scriptOf(id)?.secrets.get("OPTOUT_HASH_KEY"),
      url: bindingsOf(s, id).find((b) => b.name === "OPTOUT_UNSUBSCRIBE_URL")
        ?.text,
      platform: bindingsOf(s, id).find((b) => b.name === "OPTOUT_PLATFORM")
        ?.text,
      names: bindingsOf(s, id).map((b) => b.name),
    });
    it("set: create and upgrade render the key, the unsubscribe URL and OPTOUT_PLATFORM=on, the same key on every install", async () => {
      const s = setup();
      const p = s.mk({ optoutHashKey: HK });
      const a = keep(await p.create(input("opta")));
      const b = keep(await p.create(input("optb")));
      for (const i of [a, b]) {
        const o = optoutBits(s, i.id);
        expect(o.key).toBe(HK);
        expect(o.url).toBe(
          `https://signup.${HOSTED_DOMAINS.staging.app}/unsubscribe`,
        );
        expect(o.platform).toBe("on");
      }
      await p.upgrade(a.id, "0.24.0");
      const o = optoutBits(s, a.id);
      expect(o.key).toBe(HK);
      expect(o.url).toBe(
        `https://signup.${HOSTED_DOMAINS.staging.app}/unsubscribe`,
      );
      expect(o.platform).toBe("on");
      expect(s.scriptOf(a.id)?.secrets.get("OPTOUT_HASH_KEY")).toBe(
        s.scriptOf(b.id)?.secrets.get("OPTOUT_HASH_KEY"),
      );
    });
    it("unset: no key, no URL, no OPTOUT_PLATFORM, on create or upgrade", async () => {
      const s = setup();
      const p = s.mk({});
      const a = keep(await p.create(input("optoff")));
      await p.upgrade(a.id, "0.24.0");
      const o = optoutBits(s, a.id);
      expect(o.key).toBeUndefined();
      expect(o.names.filter((n) => n.startsWith("OPTOUT"))).toEqual([]);
    });
    it("the key is never in the stored row, the audit or the stored vars", async () => {
      const s = setup();
      const p = s.mk({ optoutHashKey: HK });
      const a = keep(await p.create(input("optlog")));
      await p.upgrade(a.id, "0.24.0");
      expect(JSON.stringify(s.row(a.id))).not.toContain(HK);
      expect(JSON.stringify(s.audit(a.id))).not.toContain(HK);
    });
  });

  // open-artifacts#3621: the switch makes the install call the platform's
  // opt-out list, and that call is signed with BROKER_SIGNING_KEY. An install
  // without the key (direct sign-in: email codes, no Google) that got the
  // switch anyway had every outside share email fail closed as "skipped".
  describe("the opt-out switch needs the signing key (open-artifacts#3621)", () => {
    const HK = "optout-hash-key-0123456789abcdefghijklmnop";
    const bits = (s: S, id: string) => ({
      key: s.scriptOf(id)?.secrets.get("OPTOUT_HASH_KEY"),
      signing: s.scriptOf(id)?.secrets.get("BROKER_SIGNING_KEY"),
      url: bindingsOf(s, id).find((b) => b.name === "OPTOUT_UNSUBSCRIBE_URL")
        ?.text,
      platform: bindingsOf(s, id).find((b) => b.name === "OPTOUT_PLATFORM")
        ?.text,
      names: bindingsOf(s, id).map((b) => b.name),
    });
    const url = `https://signup.${HOSTED_DOMAINS.staging.app}/unsubscribe`;

    it("direct sign-in: no signing key, so no switch, no key and no link, on create or upgrade", async () => {
      const s = setup();
      const p = s.mk({ brokerEnabled: false, optoutHashKey: HK });
      const a = keep(await p.create(input("optdirect", { vars: CODES })));
      expect(bits(s, a.id).signing).toBeUndefined();
      expect(bits(s, a.id).key).toBeUndefined();
      expect(bits(s, a.id).platform).toBeUndefined();
      expect(bits(s, a.id).url).toBeUndefined();
      expect(bits(s, a.id).names.filter((n) => n.startsWith("OPTOUT"))).toEqual(
        [],
      );
      expect(s.row(a.id).state).toBe("active");
      await p.upgrade(a.id, "0.24.0");
      expect(bits(s, a.id).names.filter((n) => n.startsWith("OPTOUT"))).toEqual(
        [],
      );
      expect(s.scriptOf(a.id)?.secrets.has("OPTOUT_HASH_KEY")).toBe(false);
      expect(s.row(a.id).state).toBe("active");
    });

    it("broker sign-in: the signing key, the opt-out key, the link and the switch, create and upgrade", async () => {
      const s = setup();
      const p = s.mk({ optoutHashKey: HK });
      const a = keep(await p.create(input("optbroker", { vars: CODES })));
      expect(bits(s, a.id).signing).toEqual(expect.any(String));
      expect(bits(s, a.id).key).toBe(HK);
      expect(bits(s, a.id).url).toBe(url);
      expect(bits(s, a.id).platform).toBe("on");
      expect(s.row(a.id).state).toBe("active");
      await p.upgrade(a.id, "0.24.0");
      expect(bits(s, a.id).key).toBe(HK);
      expect(bits(s, a.id).url).toBe(url);
      expect(bits(s, a.id).platform).toBe("on");
      expect(s.row(a.id).state).toBe("active");
    });

    it("an install that already held the key from an older render loses it on the next one, and stays active", async () => {
      const s = setup();
      const p = s.mk({ brokerEnabled: false, optoutHashKey: HK });
      const a = keep(await p.create(input("optold", { vars: CODES })));
      // What a platform rendering the switch on every install left behind.
      s.scriptOf(a.id)?.secrets.set("OPTOUT_HASH_KEY", HK);
      await p.upgrade(a.id, "0.24.0");
      expect(s.scriptOf(a.id)?.secrets.has("OPTOUT_HASH_KEY")).toBe(false);
      expect(s.row(a.id).state).toBe("active");
      await s.mk({ brokerEnabled: false }).rollback(a.id);
      expect(s.scriptOf(a.id)?.secrets.has("OPTOUT_HASH_KEY")).toBe(false);
      expect(s.row(a.id).state).toBe("active");
    });

    it("a rollback is not refused when the platform turns the list off between renders", async () => {
      const s = setup();
      const on = s.mk({ optoutHashKey: HK });
      const a = keep(await on.create(input("optrb")));
      await on.upgrade(a.id, "0.24.0");
      expect(s.scriptOf(a.id)?.secrets.get("OPTOUT_HASH_KEY")).toBe(HK);
      const r = keep(await s.mk({}).rollback(a.id));
      expect(r.ok).toBe(true);
      expect(s.row(a.id).state).toBe("active");
      expect(s.scriptOf(a.id)?.secrets.has("OPTOUT_HASH_KEY")).toBe(false);
      expect(bits(s, a.id).names.filter((n) => n.startsWith("OPTOUT"))).toEqual(
        [],
      );
    });
  });

  describe("the member index key (cloud #849)", () => {
    const MK = "member-hash-key-0123456789abcdefghijklmnopq";
    const has = (s: S, id: string) =>
      s.scriptOf(id)?.secrets.get("MEMBER_HASH_KEY");

    it("broker sign-in: create, upgrade and rollback render the same key on every install", async () => {
      const s = setup();
      const p = s.mk({ memberHashKey: MK });
      const a = keep(await p.create(input("membera", { vars: CODES })));
      const b = keep(await p.create(input("memberb", { vars: CODES })));
      expect(has(s, a.id)).toBe(MK);
      expect(has(s, b.id)).toBe(MK);
      await p.upgrade(a.id, "0.24.0");
      expect(has(s, a.id)).toBe(MK);
      expect(s.row(a.id).state).toBe("active");
      expect(JSON.stringify(s.row(a.id))).not.toContain(MK);
      expect(JSON.stringify(s.audit(a.id))).not.toContain(MK);
    });

    it("unset: no key on create or upgrade", async () => {
      const s = setup();
      const p = s.mk({});
      const a = keep(await p.create(input("membernone", { vars: CODES })));
      await p.upgrade(a.id, "0.24.0");
      expect(s.scriptOf(a.id)?.secrets.has("MEMBER_HASH_KEY")).toBe(false);
    });

    it("direct sign-in (no signing key): no key, and one left by an older render is dropped, staying active", async () => {
      const s = setup();
      const p = s.mk({ brokerEnabled: false, memberHashKey: MK });
      const a = keep(await p.create(input("memberdirect", { vars: CODES })));
      expect(s.scriptOf(a.id)?.secrets.has("MEMBER_HASH_KEY")).toBe(false);
      s.scriptOf(a.id)?.secrets.set("MEMBER_HASH_KEY", MK);
      await p.upgrade(a.id, "0.24.0");
      expect(s.scriptOf(a.id)?.secrets.has("MEMBER_HASH_KEY")).toBe(false);
      expect(s.row(a.id).state).toBe("active");
    });

    it("a rollback is not refused when the platform turns the index off between renders, and drops the key", async () => {
      const s = setup();
      const on = s.mk({ memberHashKey: MK });
      const a = keep(await on.create(input("memberrb")));
      await on.upgrade(a.id, "0.24.0");
      expect(has(s, a.id)).toBe(MK);
      const r = keep(await s.mk({}).rollback(a.id));
      expect(r.ok).toBe(true);
      expect(s.row(a.id).state).toBe("active");
      expect(s.scriptOf(a.id)?.secrets.has("MEMBER_HASH_KEY")).toBe(false);
    });
  });

  describe("the platform PostHog key (open-artifacts#2479)", () => {
    const PK = "phc_platform_key_0123456789";
    const bits = (s: S, id: string) => ({
      key: s.scriptOf(id)?.secrets.get("POSTHOG_KEY"),
      host: bindingsOf(s, id).find((b) => b.name === "POSTHOG_HOST")?.text,
      names: bindingsOf(s, id).map((b) => b.name),
    });
    it("create renders the key as a secret and the host as a var, on every install", async () => {
      const s = setup();
      const p = s.mk({
        posthogKey: PK,
        posthogHost: "https://eu.i.posthog.com",
      });
      const a = keep(await p.create(input("pha")));
      const b = keep(await p.create(input("phb")));
      for (const i of [a, b]) {
        expect(bits(s, i.id).key).toBe(PK);
        expect(bits(s, i.id).host).toBe("https://eu.i.posthog.com");
      }
    });
    it("a key without a host renders no POSTHOG_HOST", async () => {
      const s = setup();
      const a = keep(await s.mk({ posthogKey: PK }).create(input("phc")));
      expect(bits(s, a.id).key).toBe(PK);
      expect(bits(s, a.id).names).not.toContain("POSTHOG_HOST");
    });
    it("absent on the platform is absent on the install: no secret, no var, create or upgrade", async () => {
      const s = setup();
      const p = s.mk({});
      const a = keep(await p.create(input("phoff")));
      await p.upgrade(a.id, "0.24.0");
      const o = bits(s, a.id);
      expect(o.key).toBeUndefined();
      expect(s.scriptOf(a.id)?.secrets.has("POSTHOG_KEY")).toBe(false);
      expect(o.names).not.toContain("POSTHOG_HOST");
    });
    it("a host with no key renders nothing", async () => {
      const s = setup();
      const a = keep(
        await s
          .mk({ posthogHost: "https://eu.i.posthog.com" })
          .create(input("phd")),
      );
      expect(bits(s, a.id).names).not.toContain("POSTHOG_HOST");
    });
    it("an upgrade passes a rotated platform key, and removing it deletes the install's", async () => {
      const s = setup();
      const a = keep(await s.mk({ posthogKey: PK }).create(input("phrot")));
      await s
        .mk({ posthogKey: "phc_rotated_key_9876543210" })
        .upgrade(a.id, "0.24.0");
      expect(bits(s, a.id).key).toBe("phc_rotated_key_9876543210");
      await s.mk({}).upgrade(a.id, "0.24.1");
      expect(s.scriptOf(a.id)?.secrets.has("POSTHOG_KEY")).toBe(false);
      expect(s.row(a.id).state).toBe("active");
    });
    it("verify_clean accepts an install with and without it (upgrade to a new platform state stays active)", async () => {
      const s = setup();
      const a = keep(await s.mk({}).create(input("phv")));
      await s.mk({ posthogKey: PK }).upgrade(a.id, "0.24.0");
      expect(bits(s, a.id).key).toBe(PK);
      expect(s.row(a.id).state).toBe("active");
    });
    it("the key is never in the stored row, the audit or the stored metadata", async () => {
      const s = setup();
      const a = keep(await s.mk({ posthogKey: PK }).create(input("phlog")));
      await s.mk({ posthogKey: PK }).upgrade(a.id, "0.24.0");
      expect(JSON.stringify(s.row(a.id))).not.toContain(PK);
      expect(JSON.stringify(s.audit(a.id))).not.toContain(PK);
    });
  });

  describe("the platform Quonfig SDK key (open-artifacts#3947)", () => {
    const QK = "qf_sk_platform_key_0123456789";
    const bits = (s: S, id: string) => ({
      secret: s.scriptOf(id)?.secrets.get("QUONFIG_SDK_KEY"),
      plainKey: bindingsOf(s, id).find(
        (b) => b.name === "QUONFIG_SDK_KEY" && b.type === "plain_text",
      ),
      env: bindingsOf(s, id).find(
        (b) => b.name === "QUONFIG_ENV" && b.type === "plain_text",
      )?.text,
      names: bindingsOf(s, id).map((b) => b.name),
    });

    it("create binds QUONFIG_SDK_KEY as a secret (not plaintext) and QUONFIG_ENV=staging in staging", async () => {
      const s = setup();
      const p = s.mk({ quonfigSdkKey: QK });
      const a = keep(await p.create(input("qfa")));
      const b = keep(await p.create(input("qfb")));
      for (const i of [a, b]) {
        const o = bits(s, i.id);
        expect(o.secret).toBe(QK);
        expect(o.plainKey).toBeUndefined();
        expect(o.env).toBe("staging");
      }
    });

    it("create binds QUONFIG_ENV=production in prod", async () => {
      const s = setup({ env: "prod" });
      const a = keep(await s.mk({ quonfigSdkKey: QK }).create(input("qfprod")));
      const o = bits(s, a.id);
      expect(o.secret).toBe(QK);
      expect(o.plainKey).toBeUndefined();
      expect(o.env).toBe("production");
    });

    it("absent on the platform is absent on the install: no secret, no var, create or upgrade", async () => {
      const s = setup();
      const p = s.mk({});
      const a = keep(await p.create(input("qfoff")));
      await p.upgrade(a.id, "0.24.0");
      const o = bits(s, a.id);
      expect(o.secret).toBeUndefined();
      expect(s.scriptOf(a.id)?.secrets.has("QUONFIG_SDK_KEY")).toBe(false);
      expect(o.names).not.toContain("QUONFIG_SDK_KEY");
      expect(o.names).not.toContain("QUONFIG_ENV");
    });

    it("upgrade propagates a rotated key, and unsetting it deletes the secret and drops QUONFIG_ENV", async () => {
      const s = setup();
      const a = keep(await s.mk({ quonfigSdkKey: QK }).create(input("qfrot")));
      const rotated = "qf_sk_rotated_key_9876543210";
      await s.mk({ quonfigSdkKey: rotated }).upgrade(a.id, "0.24.0");
      expect(bits(s, a.id).secret).toBe(rotated);
      expect(bits(s, a.id).plainKey).toBeUndefined();
      expect(bits(s, a.id).env).toBe("staging");
      await s.mk({}).upgrade(a.id, "0.24.1");
      expect(s.scriptOf(a.id)?.secrets.has("QUONFIG_SDK_KEY")).toBe(false);
      expect(bits(s, a.id).names).not.toContain("QUONFIG_ENV");
      expect(s.row(a.id).state).toBe("active");
    });

    it("verify_clean accepts toggling QUONFIG_SDK_KEY on during upgrade and rollback stays clean", async () => {
      const s = setup();
      const a = keep(await s.mk({}).create(input("qfv")));
      await s.mk({ quonfigSdkKey: QK }).upgrade(a.id, "0.24.0");
      expect(bits(s, a.id).secret).toBe(QK);
      expect(bits(s, a.id).env).toBe("staging");
      expect(s.row(a.id).state).toBe("active");
      await s.mk({ quonfigSdkKey: QK }).rollback(a.id);
      expect(bits(s, a.id).secret).toBe(QK);
      expect(bits(s, a.id).env).toBe("staging");
      expect(s.row(a.id).state).toBe("active");
    });

    it("rollback with quonfigSdkKey unset deletes QUONFIG_SDK_KEY and drops QUONFIG_ENV so verify_clean passes", async () => {
      const s = setup();
      const a = keep(await s.mk({ quonfigSdkKey: QK }).create(input("qfrb")));
      await s.mk({ quonfigSdkKey: QK }).upgrade(a.id, "0.24.0");
      expect(bits(s, a.id).secret).toBe(QK);
      expect(bits(s, a.id).env).toBe("staging");
      await s.mk({}).rollback(a.id);
      expect(s.scriptOf(a.id)?.secrets.has("QUONFIG_SDK_KEY")).toBe(false);
      expect(bits(s, a.id).names).not.toContain("QUONFIG_ENV");
      expect(s.row(a.id).state).toBe("active");
    });

    it("verifyCleanRefusal checks QUONFIG_SDK_KEY presence matches quonfig", async () => {
      const { CREATE_SECRETS } = await import("../src/wfp.js");
      const base: VerifyCleanInput = {
        id: W2_ID,
        sent: {
          bindings: [{ name: "PLAN", type: "plain_text", text: "paid" }],
        },
        rec: { variant: "release" } as unknown as ReleaseRecord,
        broker: false,
        codes: false,
        testHooks: false,
        lastTag: "v1",
        tag: "v1",
      };
      const liveBindings = [{ name: "PLAN", type: "plain_text", text: "paid" }];
      const withKey = [...CREATE_SECRETS, "QUONFIG_SDK_KEY"];
      const withoutKey = [...CREATE_SECRETS];
      expect(
        verifyCleanRefusal(
          { bindings: liveBindings, secrets: withKey },
          { ...base, quonfig: true },
        ),
      ).toBeNull();
      expect(
        verifyCleanRefusal(
          { bindings: liveBindings, secrets: withoutKey },
          { ...base, quonfig: true },
        ),
      ).toBe("secret QUONFIG_SDK_KEY is missing");
      expect(
        verifyCleanRefusal(
          { bindings: liveBindings, secrets: withKey },
          { ...base, quonfig: false },
        ),
      ).toBe("secret QUONFIG_SDK_KEY is not expected");
      expect(
        verifyCleanRefusal(
          { bindings: liveBindings, secrets: withoutKey },
          { ...base, quonfig: false },
        ),
      ).toBeNull();
    });

    it("never leaks QUONFIG_SDK_KEY in the stored row, audit, stored metadata, or errors", async () => {
      const s = setup();
      const a = keep(await s.mk({ quonfigSdkKey: QK }).create(input("qflog")));
      await s.mk({ quonfigSdkKey: QK }).upgrade(a.id, "0.24.0");
      expect(JSON.stringify(s.row(a.id))).not.toContain(QK);
      expect(JSON.stringify(s.audit(a.id))).not.toContain(QK);
      expect(JSON.stringify(s.stored(a.id, a.version))).not.toContain(QK);
      expect(JSON.stringify(s.stored(a.id, "0.24.0"))).not.toContain(QK);
    });
  });

  it("flag off: a new install is as before (namespace, binding, no OAUTH_STORE)", async () => {
    const s = setup();
    const inst = keep(await s.mk({ oauthBornD1: false }).create(input("kv")));
    expect(hasKvBinding(s, inst.id)).toBe(true);
    expect(oauthNamespaces(s)).toHaveLength(1);
    expect(s.row(inst.id).kv_id).toBe(
      [...s.fake.kv.entries()].find(([, k]) => k.title.endsWith("-oauth"))?.[0],
    );
    expect(storedVars(s, inst.id).OAUTH_STORE).toBeUndefined();
    expect(oauthStore(s, inst.id)).toBeUndefined();
  });

  it("existing installs are unchanged when the flag turns on: they keep the namespace and the binding through an upgrade", async () => {
    const s = setup();
    const inst = keep(await s.mk({ oauthBornD1: false }).create(input("old")));
    await s.mk({ oauthBornD1: true }).upgrade(inst.id, "0.24.0");
    expect(hasKvBinding(s, inst.id)).toBe(true);
    expect(oauthNamespaces(s)).toHaveLength(1);
    expect(storedVars(s, inst.id).OAUTH_STORE).toBeUndefined();
  });

  it("a create started before the flag flipped still resumes (its inputs hash is the other side's)", async () => {
    const s = setup();
    const first = keep(
      await s
        .mk({ oauthBornD1: false })
        .create(input("flip", { installId: undefined })),
    );
    // The same inputs again, flag now on: a replay of the finished create, not a refusal.
    const again = await s
      .mk({ oauthBornD1: true })
      .create(input("flip", { installId: first.id }));
    expect(again.id).toBe(first.id);
    expect(oauthNamespaces(s)).toHaveLength(1);
  });

  it("an interrupted 1 -> 0 create retry allocates no KV namespace and keeps OAUTH_STORE=d1", async () => {
    for (const [label, failAt, retryKey] of [
      [
        "before upload",
        (m: string, p: string) => m === "PUT" && /\/scripts\/[^/?]+$/.test(p),
        "installId",
      ],
      [
        "after upload",
        (m: string, p: string) =>
          m === "PUT" && /\/storage\/kv\/namespaces\/[^/]+\/values\//.test(p),
        "resumeId",
      ],
    ] as const) {
      const s = setup();
      s.fake.inject(failAt, { status: 403, times: 1 });
      const err = await fails(
        s
          .mk({ oauthBornD1: true })
          .create(input("rollback", { installId: W2_ID })),
      );
      expect(err, label).toBeInstanceOf(Error);
      const creating = s.row(W2_ID);
      expect(creating.state, label).toBe("creating");
      expect(creating.kv_id, label).toBeNull();
      if (label === "after upload")
        expect(JSON.parse(creating.vars).OAUTH_STORE).toBe("d1");
      expect(oauthNamespaces(s), label).toEqual([]);

      // Retry after OAUTH_BORN_D1 rolled back to 0: must not allocate OAUTH_KV.
      const inst = keep(
        await s
          .mk({ oauthBornD1: false })
          .create(input("rollback", { [retryKey]: W2_ID })),
      );
      expect(inst.id, label).toBe(W2_ID);
      expect(s.row(inst.id).state, label).toBe("active");
      expect(s.row(inst.id).kv_id, label).toBeNull();
      expect(oauthNamespaces(s), label).toEqual([]);
      expect(hasKvBinding(s, inst.id), label).toBe(false);
      expect(storedVars(s, inst.id).OAUTH_STORE, label).toBe("d1");
      expect(oauthStore(s, inst.id), label).toBe("d1");
    }
  });

  describe("updateVars dropKv", () => {
    const onD1WithNamespace = async () => {
      const s = setup();
      const inst = keep(
        await s
          .mk({ oauthBornD1: false })
          .create(input("drop", { vars: { OAUTH_STORE: "d1" } })),
      );
      expect(hasKvBinding(s, inst.id)).toBe(true);
      return { s, inst };
    };

    it("renders without the binding, then deletes the namespace and forgets the id", async () => {
      const { s, inst } = await onD1WithNamespace();
      const from = s.fake.log.length;
      const r = await s.p.updateVars(inst.id, storedVars(s, inst.id), {
        dropKv: true,
      });
      expect(r).toMatchObject({ ok: true });
      expect(hasKvBinding(s, inst.id)).toBe(false);
      expect(oauthStore(s, inst.id)).toBe("d1");
      expect(oauthNamespaces(s)).toEqual([]);
      expect(s.row(inst.id)).toMatchObject({
        kv_id: null,
        state: "active",
        lease: null,
      });
      // The upload comes first; the namespace's delete is after it.
      const log = s.fake.log.slice(from);
      const upload = log.findIndex(
        (e) => e.method === "PUT" && /\/scripts\/[^/?]+$/.test(e.path),
      );
      const del = log.findIndex(
        (e) =>
          e.method === "DELETE" &&
          /\/storage\/kv\/namespaces\/[^/]+$/.test(e.path),
      );
      expect(upload).toBeGreaterThanOrEqual(0);
      expect(del).toBeGreaterThan(upload);
    });

    it("a second run finds nothing to drop and changes nothing", async () => {
      const { s, inst } = await onD1WithNamespace();
      await s.p.updateVars(inst.id, storedVars(s, inst.id), { dropKv: true });
      const r = await s.p.updateVars(inst.id, storedVars(s, inst.id), {
        dropKv: true,
      });
      expect(r).toMatchObject({ ok: true });
      expect(hasKvBinding(s, inst.id)).toBe(false);
      expect(s.row(inst.id).kv_id).toBeNull();
    });

    it("refuses an install that is not on d1, before any write", async () => {
      const s = setup();
      const inst = keep(await s.p.create(input("kvmode")));
      const w = s.fake.writes().length;
      const e = await fails(
        s.p.updateVars(inst.id, storedVars(s, inst.id), { dropKv: true }),
      );
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toMatch(/only dropped from an install on d1/);
      expect(s.fake.writes().length).toBe(w);
      expect(oauthNamespaces(s)).toHaveLength(1);
      expect(hasKvBinding(s, inst.id)).toBe(true);
    });

    it("refuses next vars that leave d1", async () => {
      const { s, inst } = await onD1WithNamespace();
      const e = await fails(
        s.p.updateVars(inst.id, { OAUTH_STORE: "dual" }, { dropKv: true }),
      );
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(oauthNamespaces(s)).toHaveLength(1);
    });

    it("a namespace that will not delete leaves the Worker without the binding, the row without the id, and the next run finishes", async () => {
      const { s, inst } = await onD1WithNamespace();
      s.fake.inject(
        (m, p) => m === "DELETE" && /\/storage\/kv\/namespaces\/[^/]+$/.test(p),
        { status: 403, times: 1 },
      );
      const r = await s.p
        .updateVars(inst.id, storedVars(s, inst.id), { dropKv: true })
        .catch((e) => e);
      expect(r instanceof Error || r?.ok === false).toBe(true);
      expect(hasKvBinding(s, inst.id)).toBe(false);
      expect(s.row(inst.id).kv_id).toBeNull();
      expect(oauthNamespaces(s)).toHaveLength(1);
      const again = await s.p.updateVars(inst.id, storedVars(s, inst.id), {
        dropKv: true,
      });
      expect(again).toMatchObject({ ok: true });
      expect(oauthNamespaces(s)).toEqual([]);
    });
  });

  describe("delete", () => {
    it("deletes the namespace of an install that still has one", async () => {
      const s = setup();
      const inst = keep(await s.p.create(input("withns")));
      expect(oauthNamespaces(s)).toHaveLength(1);
      expect(await s.p.delete(inst.id, inst.id)).toMatchObject({
        ok: true,
        state: "deleted",
      });
      expect(oauthNamespaces(s)).toEqual([]);
    });

    it("is not troubled by an install born on d1, which has none", async () => {
      const s = setup();
      const inst = keep(
        await s.mk({ oauthBornD1: true }).create(input("born")),
      );
      const r = await s.p.delete(inst.id, inst.id);
      expect(r).toEqual({ id: inst.id, ok: true, state: "deleted" });
      expect(oauthNamespaces(s)).toEqual([]);
    });

    it("is not troubled by an install whose namespace was removed", async () => {
      const s = setup();
      const inst = keep(
        await s
          .mk({ oauthBornD1: false })
          .create(input("gone", { vars: { OAUTH_STORE: "d1" } })),
      );
      await s.p.updateVars(inst.id, storedVars(s, inst.id), { dropKv: true });
      const r = await s.p.delete(inst.id, inst.id);
      expect(r).toEqual({ id: inst.id, ok: true, state: "deleted" });
    });
  });
});
