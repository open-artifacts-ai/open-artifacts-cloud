// ProvisionInstall (design v7 5.2, 5.3, 2.5, 3.6) on fake-cf: the create
// and retry steps against the real platform schema, the rechecks, the
// release gate, the 5.3 inputs, the step bookkeeping, the fail step.
import {
  CfError,
  FLOOR_KEY,
  HOSTED_DOMAINS,
  NAMESPACES,
  ProvisionRefused,
  ProvisionRetry,
  STAGING_TEST_DOMAIN,
} from "@oa/provision";
import { JOB_STEPS } from "@oa/provisioning-contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  floorOf,
  signFloor,
  TEST_PUBKEY,
} from "../../../../packages/provision/test/fixtures/release.js";
import {
  ERROR_MESSAGE_MAX,
  JOB_ERROR_TEXT,
  LOG_DETAIL_MAX,
} from "../../src/errors.js";
import { jobStep } from "../../src/steps.js";
import { welcomeEmail } from "../../src/welcome.js";
import {
  type BillingProvisionerRpc,
  REACHABLE_MS,
  REACHABLE_STEP,
  runCreate,
} from "../../src/workflow.js";
import {
  EMAIL,
  ENV,
  event,
  NOW,
  seedCreate,
  seedToken,
  stepRunner,
  TS,
  ulid,
  V1,
  V2,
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

vi.mock("../../src/welcome.js", async (orig) => {
  const m = await orig<typeof import("../../src/welcome.js")>();
  return { ...m, welcomeEmail: vi.fn(m.welcomeEmail) };
});

const app = (slug: string) => `${slug}.${HOSTED_DOMAINS[ENV].app}`;
const plain = (w: World, id: string, name: string) =>
  w.fake
    .script(NAMESPACES[ENV], `oa-s-${id}`)
    ?.metadata.bindings.find(
      (b: { name: string; type: string }) => b.name === name,
    ) as { text?: string } | undefined;

async function run(w: World, jobId: string, o: { twice?: boolean } = {}) {
  const r = stepRunner(w.clock, o);
  const e = await runCreate(w.ctx, event(jobId), r.step).then(
    () => null,
    (x: unknown) => x as Error,
  );
  return { ...r, error: e };
}

let w: World;
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
beforeEach(async () => {
  w = await world();
});

describe("ProvisionInstall: create", () => {
  it("an admin google create: active, routed, sign-in on, job done, nothing left behind", async () => {
    const s = seedCreate(w, { slug: "finqore" });
    const { error, log } = await run(w, s.jobId);
    expect(error).toBeNull();
    expect(log.map((l) => l.name)).toEqual([
      "admit",
      "recheck",
      "reserve",
      "release_gate",
      "create",
      "reachable",
      "notify",
      "done",
    ]);
    expect(w.job(s.jobId)).toMatchObject({
      status: "done",
      step: "done",
      finished_at: expect.any(Number),
      error_code: null,
    });
    expect(w.signup(s.signupId)).toMatchObject({
      status: "ready",
      install_id: s.installId,
    });
    expect(
      w.get("SELECT * FROM signup_secret WHERE signup_id = ?", s.signupId),
    ).toBeUndefined();
    expect(w.install(s.installId)).toMatchObject({
      state: "active",
      version: V2,
      slug: "finqore",
      lease: null,
    });
    expect(w.hosts("finqore")).toEqual([s.installId, s.installId]);
    expect(w.signin(s.installId)?.disabled).toBeUndefined();
    expect(w.lifecycle(s.installId)).toMatchObject({
      serving_mode: "serving",
      health: "ok",
    });
    expect(w.status(s.installId)?.state).toBe("active");
    // 5.3: brokerEnabled from the vars (google), AUTH_DOMAIN_JOIN forced.
    expect(plain(w, s.installId, "AUTH_BROKER_URL")?.text).toBe(
      `https://auth.${HOSTED_DOMAINS[ENV].app}`,
    );
    expect(plain(w, s.installId, "AUTH_DOMAIN_JOIN")?.text).toBe("invite");
    expect(plain(w, s.installId, "TIER")?.text).toBe("business");
    expect(w.mail).toEqual([]);
    expect(
      w.all(
        "SELECT action, actor, detail FROM hosted_audit WHERE install_id = ? AND action LIKE 'job.%'",
        s.installId,
      ),
    ).toEqual([
      {
        action: "job.done",
        actor: `job:${s.jobId}`,
        detail: JSON.stringify({ jobId: s.jobId, kind: "create" }),
      },
    ]);
    // No step output carries the owner's email.
    expect(JSON.stringify(log).toLowerCase()).not.toContain(
      EMAIL.toLowerCase(),
    );
  });

  describe("born on d1 (#1008)", () => {
    const kvTitles = () =>
      [...w.fake.kv.values()]
        .map((k) => k.title)
        .filter((t) => t.endsWith("-oauth"));
    const binding = (id: string, name: string) =>
      w.fake
        .script(NAMESPACES[ENV], `oa-s-${id}`)
        ?.metadata.bindings.find((b: { name: string }) => b.name === name);

    it("OAUTH_BORN_D1=1: the install has OAUTH_STORE=d1 stored and rendered, no OAUTH_KV binding, no namespace, no kv_id", async () => {
      w.env.OAUTH_BORN_D1 = "1";
      const s = seedCreate(w, { slug: "born" });
      const { error } = await run(w, s.jobId);
      expect(error).toBeNull();
      expect(w.job(s.jobId)?.status).toBe("done");
      expect(JSON.parse(w.install(s.installId)?.vars as string)).toMatchObject({
        OAUTH_STORE: "d1",
      });
      expect(plain(w, s.installId, "OAUTH_STORE")?.text).toBe("d1");
      expect(binding(s.installId, "OAUTH_KV")).toBeUndefined();
      expect(kvTitles()).toEqual([]);
      expect(w.install(s.installId)?.kv_id).toBeNull();
    });

    it("OAUTH_BORN_D1 off or absent: the namespace, the binding and no OAUTH_STORE, as before", async () => {
      for (const v of [undefined, "0"]) {
        w = await world();
        if (v !== undefined) w.env.OAUTH_BORN_D1 = v;
        const s = seedCreate(w, { slug: "plain" });
        const { error } = await run(w, s.jobId);
        expect(error).toBeNull();
        expect(binding(s.installId, "OAUTH_KV")).toBeDefined();
        expect(kvTitles()).toHaveLength(1);
        expect(plain(w, s.installId, "OAUTH_STORE")).toBeUndefined();
        expect(w.install(s.installId)?.kv_id).not.toBeNull();
      }
    });

    it("a replay of every step changes nothing", async () => {
      w.env.OAUTH_BORN_D1 = "1";
      const s = seedCreate(w, { slug: "born" });
      const { error } = await run(w, s.jobId, { twice: true });
      expect(error).toBeNull();
      expect(kvTitles()).toEqual([]);
      expect(w.install(s.installId)?.kv_id).toBeNull();
    });
  });

  it("the latest installable release unless the job names one; redline iff testHooks", async () => {
    const a = seedCreate(w, { slug: "pinned", version: V1 });
    expect((await run(w, a.jobId)).error).toBeNull();
    expect(w.install(a.installId)?.version).toBe(V1);
    const b = seedCreate(w, {
      slug: "rl-a",
      actor: "oidc",
      testHooks: true,
    });
    const r = await run(w, b.jobId);
    expect(r.error).toBeNull();
    expect(r.log.find((l) => l.name === "release_gate")?.output).toEqual({
      version: V2,
      bundle: "redline",
    });
    expect(w.install(b.installId)).toMatchObject({
      test_hooks: 1,
      version: V2,
    });
    // 5.2 step 4: the version a create with none actually installed.
    expect(JSON.parse(w.job(b.jobId)?.args as string)).toEqual({
      resolvedVersion: V2,
    });
  });

  it("jobs.step only ever holds JOB_STEPS.create values (pre-flight is upload)", async () => {
    const s = seedCreate(w, { slug: "stepco" });
    const during: unknown[] = [];
    w.fake.inject(
      (_m, p) => {
        if (p.endsWith("/user/tokens/verify"))
          during.push(w.job(s.jobId)?.step);
        return false;
      },
      { times: 1 },
    );
    expect((await run(w, s.jobId)).error).toBeNull();
    expect(during).not.toHaveLength(0);
    for (const step of during)
      expect(JOB_STEPS.create as readonly unknown[]).toContain(step);
  });

  it("sendWelcome: one email, and a replay of every step changes nothing", async () => {
    const s = seedCreate(w, { slug: "welcomeco", sendWelcome: true });
    const r = await run(w, s.jobId, { twice: true });
    expect(r.log.filter((l) => l.error)).toEqual([]);
    expect(r.error).toBeNull();
    expect(w.mail).toHaveLength(1);
    expect(w.mail[0]).toMatchObject({ to: EMAIL });
    expect(w.mail[0]?.text).toContain(`https://${app("welcomeco")}`);
    expect(w.mail[0]?.html).toContain(`https://${app("welcomeco")}/`);
    expect(w.mail[0]?.subject).toBe(`${app("welcomeco")} is ready`);
    expect(w.signup(s.signupId)).toMatchObject({
      status: "ready",
      welcome_claimed_at: expect.any(Number),
      welcome_sent_at: expect.any(Number),
    });
    expect(w.job(s.jobId)?.status).toBe("done");
    expect(
      w.all("SELECT id FROM installs WHERE slug = 'welcomeco'"),
    ).toHaveLength(1);
    // The second notify found the claim taken.
    expect(r.log.find((l) => l.name === "notify")?.output).toEqual({
      sent: false,
    });
  });

  it("welcomeEmail throws: no claim taken, install finishes, welcome_unsent can see it", async () => {
    const s = seedCreate(w, { slug: "badwel", sendWelcome: true });
    vi.mocked(welcomeEmail).mockImplementationOnce(() => {
      throw new Error("invalid app host");
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(w.mail).toHaveLength(0);
    expect(err).toHaveBeenCalledWith(
      "welcome email not built",
      expect.objectContaining({ signupId: s.signupId }),
    );
    err.mockRestore();
    // Owed (send_welcome = 1, ready, never sent) and the claim is free.
    expect(w.signup(s.signupId)).toMatchObject({
      status: "ready",
      send_welcome: 1,
      welcome_claimed_at: null,
      welcome_sent_at: null,
    });
  });

  it("admin create with sendWelcome gets neutral copy; self-serve gets Solo copy", async () => {
    const a = seedCreate(w, {
      slug: "adminwel",
      sendWelcome: true,
      vars: { AUTH_PROVIDERS: "email", AUTH_DOMAINS: "", TIER: "team" },
    });
    expect((await run(w, a.jobId)).error).toBeNull();
    const m = w.mail[0];
    expect(m?.text).not.toMatch(/Google|Solo|\$5|\$50|you created/);
    expect(m?.html).not.toMatch(/Google|Solo|\$5|\$50|you created/);
    const s = seedCreate(w, {
      slug: "ssowel",
      source: "self-serve",
      tier: "trial",
      sendWelcome: true,
    });
    expect((await run(w, s.jobId)).error).toBeNull();
    expect(w.mail.at(-1)?.text).toContain("You're in the private beta");
    expect(w.mail.at(-1)?.text).not.toContain("Solo");
    expect(w.mail.at(-1)?.text).toContain("Google account");
  });

  it("self-serve with a BILLING binding gets the Solo trial copy", async () => {
    w.ctx.env.BILLING = {
      soloStart: async () => ({
        ok: true,
        tier: "solo",
        status: "active",
        trialEndsAt: null,
        graceUntil: null,
        soloTrialEndsAt: 1,
        version: 1,
        asOf: 1,
      }),
    } as unknown as BillingProvisionerRpc;
    const s = seedCreate(w, {
      slug: "ssobill",
      source: "self-serve",
      tier: "trial",
      sendWelcome: true,
    });
    expect((await run(w, s.jobId)).error).toBeNull();
    expect(w.mail.at(-1)?.text).toContain("You're on Solo");
    expect(w.mail.at(-1)?.text).not.toContain("private beta");
  });

  it("codes on: the env widget's pair is passed (cf.turnstileList, cf.turnstileWidget)", async () => {
    const s = seedCreate(w, {
      slug: "codesco",
      vars: { AUTH_PROVIDERS: "email", AUTH_DOMAINS: "", TIER: "team" },
    });
    expect((await run(w, s.jobId)).error).toBeNull();
    expect(plain(w, s.installId, "TURNSTILE_SITE_KEY")?.text).toBe(TS.sitekey);
    expect(plain(w, s.installId, "AUTH_BROKER_URL")).toBeUndefined();
  });
});

describe("ProvisionInstall: code sign-in refusals (#1088)", () => {
  const CODES = {
    AUTH_PROVIDERS: "email",
    AUTH_DOMAINS: "finqore.test",
    EMAIL_CODE_DOMAIN: "on",
    TIER: "team",
  };
  const failsWith = async (jobId: string, code: string) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = await run(w, jobId);
    expect(r.error).not.toBeNull();
    expect(w.job(jobId)).toMatchObject({
      status: "failed",
      error_code: code,
    });
    // #461: the fixed text first, then the refusal's redacted reason.
    expect(w.job(jobId)?.error_message).toMatch(
      new RegExp(
        `^${reEscape(JOB_ERROR_TEXT[code as keyof typeof JOB_ERROR_TEXT])} Reason: \\S`,
      ),
    );
    const lines = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    return lines.join("\n");
  };

  it("a rule the provisioner re-checks: a named code and a readable log line", async () => {
    const s = seedCreate(w, {
      slug: "codesa",
      vars: { ...CODES, AUTH_PROVIDERS: "google" },
    });
    const before = w.fake.writes().length;
    const log = await failsWith(s.jobId, "domain_codes_refused");
    expect(log).toContain("EMAIL_CODE_DOMAIN=on needs");
    expect(log).not.toContain("finqore.test");
    expect(w.job(s.jobId)?.error_message).toContain(
      "Reason: EMAIL_CODE_DOMAIN=on needs",
    );
    expect(w.job(s.jobId)?.error_message).not.toContain("finqore.test");
    expect(w.fake.writes().length).toBe(before);
  });

  it("no Turnstile widget on the env: turnstile_missing, terminal, nothing written", async () => {
    w.fake.turnstile.clear();
    const s = seedCreate(w, { slug: "codesb", vars: CODES });
    const before = w.fake.writes().length;
    await failsWith(s.jobId, "turnstile_missing");
    expect(w.fake.writes().length).toBe(before);
  });

  it("two widgets of the env's name, or one with no secret: turnstile_missing", async () => {
    const one = w.fake.turnstile.get(TS.sitekey);
    if (!one) throw new Error("no seeded widget");
    w.fake.turnstile.set("0x4AAAAAAAtwin", {
      ...one,
      sitekey: "0x4AAAAAAAtwin",
    });
    const a = seedCreate(w, { slug: "codesc", vars: CODES });
    await failsWith(a.jobId, "turnstile_missing");
    w.fake.turnstile.delete("0x4AAAAAAAtwin");
    w.fake.turnstile.set(TS.sitekey, { ...one, secret: "" });
    const b = seedCreate(w, { slug: "codesd", vars: CODES });
    await failsWith(b.jobId, "turnstile_missing");
  });

  it("a test-hooks create (P50's shape) needs no widget: it takes the test pair", async () => {
    w.fake.turnstile.clear();
    const s = seedCreate(w, {
      slug: "rl-codes",
      actor: "oidc",
      testHooks: true,
      email: `redline-owner@${STAGING_TEST_DOMAIN}`,
      vars: {
        ...CODES,
        AUTH_DOMAINS: STAGING_TEST_DOMAIN,
        TEST_DOMAIN: STAGING_TEST_DOMAIN,
      },
    });
    expect((await run(w, s.jobId)).error).toBeNull();
    expect(plain(w, s.installId, "EMAIL_CODE_DOMAIN")?.text).toBe("on");
  });
});

describe("ProvisionInstall: rechecks (2.5)", () => {
  const refusedWith = async (s: {
    jobId: string;
    signupId: string;
    installId: string;
  }) => {
    const before = w.fake.writes().length;
    const r = await run(w, s.jobId);
    expect(r.error).not.toBeNull();
    expect(w.job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    expect(w.signup(s.signupId)?.status).toBe("failed");
    expect(w.install(s.installId)).toBeUndefined();
    expect(w.fake.writes().length).toBe(before);
    return r;
  };

  it("an extra var key is invalid_state, before any Cloudflare write", async () => {
    for (const extra of [
      "FEATURES",
      "EMAIL_DAILY_CAP",
      "AUTH_DOMAIN_JOIN",
      "TEST_DOMAIN",
    ]) {
      const s = seedCreate(w, {
        slug: `extra-${extra.toLowerCase().replace(/_/g, "")}`,
        vars: {
          AUTH_PROVIDERS: "google",
          AUTH_DOMAINS: "finqore.test",
          TIER: "team",
          [extra]: "x",
        },
      });
      const r = await refusedWith(s);
      expect(r.log.find((l) => l.name === "recheck")?.error?.name).toBe(
        "NonRetryableError",
      );
    }
  });

  it("self-serve: TIER must be SELF_SERVE_TIER, google or google+email, one domain", async () => {
    for (const [i, vars] of [
      {
        AUTH_PROVIDERS: "google",
        AUTH_DOMAINS: "finqore.test",
        TIER: "business",
      },
      {
        AUTH_PROVIDERS: "email",
        AUTH_DOMAINS: "finqore.test",
        TIER: "trial",
      },
      {
        AUTH_PROVIDERS: "google,email",
        AUTH_DOMAINS: "a.test,b.test",
        TIER: "trial",
      },
    ].entries())
      await refusedWith(
        seedCreate(w, { slug: `ss-bad-${i}`, source: "self-serve", vars }),
      );
  });

  it("creates and resumes a staging test-hooks install for an admin token, but refuses a separate token retry", async () => {
    w.ctx.env.STAGING_BUS_SLUGS = "rl-agents,bus1299-b,m2-walk,rl-busa,rl-busb";
    for (const slug of ["t-token", "bus1299-b", "m2-walk"]) {
      const seed = seedCreate(w, {
        slug,
        actor: "token",
        testHooks: true,
      });
      const r = await run(w, seed.jobId, { twice: true });
      expect(r.error, slug).toBeNull();
      expect(w.job(seed.jobId)?.status, slug).toBe("done");
      expect(plain(w, seed.installId, "TEST_DOMAIN")?.text, slug).toBe(
        "oa-redline-a.fyi",
      );
    }

    const failed = seedCreate(w, {
      slug: "t-token-retry",
      actor: "token",
      testHooks: true,
    });
    w.db
      .prepare(
        "UPDATE jobs SET status = 'failed', error_code = 'cf_error', finished_at = ? WHERE id = ?",
      )
      .run(w.clock.t, failed.jobId);
    const retryJobId = ulid();
    const tokenId = seedToken(w);
    w.db
      .prepare(
        `INSERT INTO jobs (id, kind, workflow, install_id, signup_id, actor_kind, actor_key, actor_label, token_id, request_id, body_hash, args, status, created_at, updated_at)
VALUES (?, 'retry', 'provision_install', ?, ?, 'token', ?, 'token', ?, ?, 'h', '{}', 'queued', ?, ?)`,
      )
      .run(
        retryJobId,
        failed.installId,
        failed.signupId,
        `token:${retryJobId}`,
        tokenId,
        `req-${retryJobId}`,
        w.clock.t,
        w.clock.t,
      );
    w.db
      .prepare(
        "UPDATE signups SET job_id = ?, status = 'queued', error = NULL WHERE signup_id = ?",
      )
      .run(retryJobId, failed.signupId);
    const rr = await refusedWith({
      jobId: retryJobId,
      signupId: failed.signupId,
      installId: failed.installId,
    });
    expect(rr.log.find((l) => l.name === "recheck")?.error?.name).toBe(
      "NonRetryableError",
    );
  });

  it("refuses a token test-hooks job on prod or on an ordinary staging slug before provisioning", async () => {
    await refusedWith(
      seedCreate(w, { slug: "m2-walk", actor: "token", testHooks: true }),
    );
    w.ctx.env.STAGING_BUS_SLUGS = "rl-agents,bus1299-b,m2-walk,rl-busa,rl-busb";
    for (const slug of [
      "acme",
      "business",
      "bus",
      "busy",
      "rl-agents",
      "rl-tok",
    ])
      await refusedWith(
        seedCreate(w, { slug, actor: "token", testHooks: true }),
      );
    w.ctx.env.OA_ENV = "prod";
    for (const slug of ["t-prod", "bus1299-b", "m2-walk"])
      await refusedWith(
        seedCreate(w, { slug, actor: "token", testHooks: true }),
      );
  });

  it("refuses self-serve test hooks and enforces the OIDC fixture rules", async () => {
    await refusedWith(
      seedCreate(w, {
        slug: "rl-ss",
        source: "self-serve",
        tier: "trial",
        testHooks: true,
      }),
    );
    await refusedWith(seedCreate(w, { slug: "rl-nohooks", actor: "oidc" }));
    await refusedWith(
      seedCreate(w, { slug: "plainrl", actor: "oidc", testHooks: true }),
    );
  });

  it("a self-serve create from a non-user actor, or a job already settled, is refused", async () => {
    await refusedWith(
      seedCreate(w, {
        slug: "ss-admin",
        source: "self-serve",
        actor: "admin",
        tier: "trial",
      }),
    );
    const s = seedCreate(w, { slug: "settled" });
    w.db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(s.jobId);
    const r = await run(w, s.jobId);
    expect(r.error).not.toBeNull();
    expect(w.install(s.installId)).toBeUndefined();
    expect(w.job(s.jobId)?.status).toBe("done");
  });

  it("a self-serve create the consumer admitted runs; one it did not is refused", async () => {
    const ok = seedCreate(w, {
      slug: "ssok",
      source: "self-serve",
      tier: "trial",
    });
    expect((await run(w, ok.jobId)).error).toBeNull();
    expect(w.job(ok.jobId)?.status).toBe("done");
    const no = seedCreate(w, {
      slug: "ssno",
      source: "self-serve",
      tier: "trial",
    });
    w.db
      .prepare(
        "UPDATE signups SET status = 'pending', admitted_at = NULL WHERE signup_id = ?",
      )
      .run(no.signupId);
    const r = await run(w, no.jobId);
    expect(r.log.find((l) => l.name === "admit")?.error?.message).toMatch(
      /^invalid_state/,
    );
  });
});

describe("ProvisionInstall: release gate and failures", () => {
  it("below the floor or revoked: release_unverified, terminal, nothing created (3.5, #1029)", async () => {
    for (const [slug, floor] of [
      ["belowfl", floorOf({ minVersion: V2 })],
      ["revoked", floorOf({ revoked: [V1] })],
    ] as const) {
      await w.r2.put(FLOOR_KEY, JSON.stringify(signFloor(floor)));
      const s = seedCreate(w, {
        slug,
        source: "self-serve",
        tier: "trial",
        version: V1,
      });
      const before = w.fake.writes().length;
      const r = await run(w, s.jobId);
      expect(r.error).not.toBeNull();
      expect(w.job(s.jobId)).toMatchObject({
        status: "failed",
        error_code: "release_unverified",
      });
      expect(w.fake.writes().length).toBe(before);
    }
  });

  it("an unpublished version: release_not_published, terminal, nothing created; the claim is freed", async () => {
    const s = seedCreate(w, {
      slug: "nover",
      source: "self-serve",
      tier: "trial",
      version: "0.30.0",
    });
    const before = w.fake.writes().length;
    const r = await run(w, s.jobId);
    expect(r.error).not.toBeNull();
    expect(r.log.filter((l) => l.name === "release_gate")).toHaveLength(1);
    expect(w.job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "release_not_published",
      last_error_code: "release_not_published",
      retry_at: null,
    });
    // #461: the reason follows, the requested version redacted.
    expect(w.job(s.jobId)?.error_message).toBe(
      `${JOB_ERROR_TEXT.release_not_published} Reason: no release release record for [value]`,
    );
    expect(w.signup(s.signupId)?.status).toBe("failed");
    expect(
      w.get("SELECT freed_at FROM signup_accounts WHERE owner_sub = ?", s.sub),
    ).toEqual({ freed_at: expect.any(Number) });
    expect(w.fake.writes().length).toBe(before);
  });

  it.each(["q", "qz"])(
    "stores the fixed conflict reason for short slug %s",
    async (slug) => {
      const s = seedCreate(w, { slug });
      w.db
        .prepare(
          "INSERT INTO installs (id, slug, app_host, content_host, owner_email, rl_ns, inputs_hash, state, created_at, updated_at) VALUES ('iabcdefghjkm', ?, ?, ?, 'owner@example.test', 8000008, 'h', 'active', 1, 1)",
        )
        .run(slug, app(slug), `${slug}.content.test`);
      await run(w, s.jobId);
      expect(w.job(s.jobId)).toMatchObject({
        status: "failed",
        error_code: "slug_taken",
        error_message: `${JOB_ERROR_TEXT.slug_taken} Reason: an active install already holds the requested slug`,
      });
    },
  );

  it.each(["LEAK_KEY_ACME", "QZ", "on"])(
    "redacts unexpected var %s in both the log and the stored refusal",
    async (key) => {
      const s = seedCreate(w, {
        slug: "leakyslug",
        vars: {
          AUTH_PROVIDERS: "google",
          AUTH_DOMAINS: "finqore.test",
          TIER: "business",
          [key]: "x",
        },
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const r = await run(w, s.jobId);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      warn.mockRestore();
      expect(r.error).not.toBeNull();
      expect(lines.join("\n")).toContain("var [value] is not allowed");
      expect(lines.join("\n")).not.toContain(`var ${key} is not allowed`);
      // The engine's record is the fixed text too: no detail.
      expect(r.log.find((l) => l.name === "recheck")?.error?.message).toBe(
        `invalid_state: ${JOB_ERROR_TEXT.invalid_state}`,
      );
      const job = w.job(s.jobId);
      expect(job).toMatchObject({
        status: "failed",
        error_code: "invalid_state",
      });
      // #461: the reason, redacted as in the log line.
      expect(job?.error_message).toBe(
        `${JOB_ERROR_TEXT.invalid_state} Reason: var [value] is not allowed`,
      );
      expect(job?.last_error_code).toBe("invalid_state");
    },
  );

  it("a failure logs one console line: code, step, job id, detail redacted and capped", async () => {
    const key = "LEAK_KEY_ACME";
    const s = seedCreate(w, {
      slug: "leakyslug",
      vars: {
        AUTH_PROVIDERS: "google",
        AUTH_DOMAINS: "finqore.test",
        TIER: "business",
        [key]: "leakvalue",
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const url = "https://evil.example/path?q=1";
    const ip = "203.0.113.77";
    const ip6 = "2001:db8::1";
    const other = "someone.else@elsewhere.example";
    const detail = `var ${key}=leakvalue for leakyslug by ${EMAIL} (${encodeURIComponent(EMAIL)}) ${other} at ${url} from ${ip} and ${ip6} ${"z".repeat(400)}`;
    const { step } = stepRunner(w.clock);
    const e = await jobStep(w.ctx, step, s.jobId, "recheck", undefined, () =>
      Promise.reject(new ProvisionRefused(detail, "invalid_state")),
    ).catch((x: unknown) => x as Error);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(e).toBeInstanceOf(Error);
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0] as string);
    expect(line).toMatchObject({
      evt: "job_step_failed",
      code: "invalid_state",
      step: "recheck",
      jobId: s.jobId,
    });
    expect(line.detail.length).toBeLessThanOrEqual(LOG_DETAIL_MAX);
    expect(line.detail).toContain("[value]");
    for (const leak of [
      key,
      "leakvalue",
      "leakyslug",
      EMAIL,
      EMAIL.toLowerCase(),
      encodeURIComponent(EMAIL),
      other,
      "evil.example",
      ip,
      ip6,
    ])
      expect(lines[0]).not.toContain(leak);
    // #461: D1 gets the same redaction, the whole within ERROR_MESSAGE_MAX.
    const stored = String(w.job(s.jobId)?.error_message ?? "");
    expect(stored.startsWith(`${JOB_ERROR_TEXT.invalid_state} Reason: `)).toBe(
      true,
    );
    expect(stored).toContain("[value]");
    expect(stored.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    for (const leak of [
      key,
      "leakvalue",
      "leakyslug",
      EMAIL,
      EMAIL.toLowerCase(),
      encodeURIComponent(EMAIL),
      other,
      "evil.example",
      ip,
      ip6,
    ])
      expect(stored).not.toContain(leak);
  });

  it("#461: the mit-ai refusal's reason reaches jobs.error_message; a domain, slug or email in it is redacted", async () => {
    const s = seedCreate(w, {
      slug: "mitslug",
      vars: {
        AUTH_PROVIDERS: "google",
        AUTH_DOMAINS: "finqore.test",
        TIER: "business",
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { step } = stepRunner(w.clock);
    const e = await jobStep(w.ctx, step, s.jobId, "create", undefined, () =>
      Promise.reject(
        new ProvisionRefused(
          `google needs AUTH_DOMAINS: the server refuses google when it is empty (mitslug, finqore.test, ${EMAIL})`,
          "invalid_state",
        ),
      ),
    ).catch((x: unknown) => x as Error);
    warn.mockRestore();
    // The engine's error stays the fixed text.
    expect(e.message).toBe(`invalid_state: ${JOB_ERROR_TEXT.invalid_state}`);
    expect(w.job(s.jobId)?.error_message).toBe(
      `${JOB_ERROR_TEXT.invalid_state} Reason: google needs AUTH_DOMAINS: the server refuses google when it is empty ([value], [value], [value])`,
    );
  });

  for (const read of [
    "SELECT args, signup_id, install_id FROM jobs",
    "SELECT slug, vars, owner_sub FROM signups",
    "SELECT owner_email AS email FROM signup_secret",
    "SELECT slug, vars FROM installs",
  ])
    it(`#461: a request-values read that throws (${read.split(" FROM ")[1]}) stores the fixed text alone`, async () => {
      const s = seedCreate(w, {
        slug: "readfail",
        vars: {
          AUTH_PROVIDERS: "google",
          AUTH_DOMAINS: "finqore.test",
          TIER: "business",
        },
      });
      const db = w.ctx.env.PLATFORM_DB;
      const prepare = db.prepare.bind(db);
      const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
        if (!sql.startsWith(read)) return prepare(sql);
        const fail = () => Promise.reject(new Error("D1 read failed"));
        const st = { bind: () => st, first: fail, all: fail, run: fail };
        return st as unknown as D1PreparedStatement;
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { step } = stepRunner(w.clock);
      await jobStep(w.ctx, step, s.jobId, "create", undefined, () =>
        Promise.reject(
          new ProvisionRefused(
            `readfail on finqore.test for ${EMAIL}`,
            "invalid_state",
          ),
        ),
      ).catch(() => {});
      spy.mockRestore();
      warn.mockRestore();
      expect(w.job(s.jobId)?.error_message).toBe(JOB_ERROR_TEXT.invalid_state);
    });

  it("#461: a retryable or Cloudflare failure stores the fixed text alone", async () => {
    const s = seedCreate(w, { slug: "retryco" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { step } = stepRunner(w.clock);
    for (const [err, code] of [
      [
        new ProvisionRetry("lease held by job retryco", "lease_held"),
        "lease_held",
      ],
      [new CfError("PUT", "/scripts/retryco", 500, "boom retryco"), "cf_error"],
      [new Error("anything retryco"), "internal"],
    ] as const) {
      await jobStep(
        w.ctx,
        step,
        s.jobId,
        "create",
        { retries: { limit: 0, delay: 1 } },
        () => Promise.reject(err),
      ).catch(() => {});
      expect(w.job(s.jobId)?.error_message).toBe(JOB_ERROR_TEXT[code]);
    }
    warn.mockRestore();
  });

  it("a retryable failure records attempt, last_error_code and retry_at on the job", async () => {
    const s = seedCreate(w, { slug: "flaky" });
    // Every script upload fails: create retries, then fails for good.
    w.fake.inject((m, p) => m === "PUT" && /\/scripts\/[^/]+$/.test(p), {
      status: 500,
      times: 100,
    });
    const seen: unknown[] = [];
    const r = stepRunner(w.clock, {
      onStep: (n) => {
        if (n === "create") seen.push({ ...w.job(s.jobId) });
      },
    });
    await runCreate(w.ctx, event(s.jobId), r.step).catch(() => {});
    // Attempts 2 and later start after the previous one's failure was noted.
    expect(seen[1]).toMatchObject({
      attempt: 1,
      last_error_code: "cf_error",
      retry_at: expect.any(Number),
    });
    expect(r.log.filter((l) => l.name === "create")).toHaveLength(5);
    expect(w.job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "cf_error",
      attempt: 5,
      retry_at: null,
    });
    expect(w.hosts("flaky")).toEqual([undefined, undefined]);
  });

  it("prod_dirty: never routed; snapshot (as the job), settle, then a purge job (system:provisioner) started", async () => {
    const s = seedCreate(w, { slug: "dirtyco" });
    w.fake.settingsEdit = (_s, b) => [...b, { name: "EXTRA", type: "service" }];
    const r = await run(w, s.jobId);
    expect(r.error).not.toBeNull();
    expect(w.job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "prod_dirty",
    });
    expect(w.hosts("dirtyco")).toEqual([undefined, undefined]);
    expect(w.install(s.installId)?.state).toBe("creating");
    const snap = w.get<{ detail: string; actor: string }>(
      "SELECT detail, actor FROM hosted_audit WHERE install_id = ? AND action = 'prod_dirty.snapshot'",
      s.installId,
    );
    expect(snap?.actor).toBe(`job:${s.jobId}`);
    const d = JSON.parse(snap?.detail ?? "{}");
    expect(d.bindings).toContain("EXTRA:service");
    expect(d.secrets).toContain("SESSION_SECRET");
    expect(d.metadata).toMatch(/^[0-9a-f]{64}$/);
    expect(d.record).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(d)).not.toMatch(/@/);
    const purge = w.get<{
      id: string;
      status: string;
      actor_key: string;
      parent_job_id: string;
    }>(
      "SELECT id, status, actor_key, parent_job_id FROM jobs WHERE install_id = ? AND kind = 'purge'",
      s.installId,
    );
    expect(purge).toMatchObject({
      status: "queued",
      actor_key: "system:provisioner",
      parent_job_id: s.jobId,
    });
    expect(w.manage.created).toEqual([
      { id: purge?.id, params: { jobId: purge?.id } },
    ]);
    expect(w.lifecycle(s.installId)?.serving_mode).toBe("unmapped");
  });

  it("prod_dirty purge (C6 extra): one job when this settle wrote prod_dirty, none for a parent canceled first", async () => {
    const purges = (installId: string) =>
      w.all(
        "SELECT id FROM jobs WHERE install_id = ? AND kind = 'purge'",
        installId,
      );
    const ok = seedCreate(w, { slug: "dirtyone" });
    w.fake.settingsEdit = (_s, b) => [...b, { name: "EXTRA", type: "service" }];
    await run(w, ok.jobId);
    expect(w.job(ok.jobId)?.error_code).toBe("prod_dirty");
    expect(purges(ok.installId)).toHaveLength(1);

    const c = seedCreate(w, { slug: "dirtycancel" });
    const r = stepRunner(w.clock, {
      onStep: (n) => {
        // An R25 cancel lands after create failed, before the fail step.
        if (n === "fail")
          w.db
            .prepare(
              "UPDATE jobs SET status = 'failed', error_code = 'canceled', finished_at = 1 WHERE id = ? AND status = 'running'",
            )
            .run(c.jobId);
      },
    });
    await runCreate(w.ctx, event(c.jobId), r.step).catch(() => {});
    expect(w.job(c.jobId)).toMatchObject({
      status: "failed",
      error_code: "canceled",
      last_error_code: "prod_dirty",
    });
    expect(purges(c.installId)).toHaveLength(0);
    expect(w.manage.created.map((x) => x.id)).toEqual(
      purges(ok.installId).map((p) => p.id),
    );
  });

  it("prod_dirty: a fail step replayed after its batch committed adds no second snapshot", async () => {
    const s = seedCreate(w, { slug: "dirtytwice" });
    w.fake.settingsEdit = (_s, b) => [...b, { name: "EXTRA", type: "service" }];
    await run(w, s.jobId, { twice: true });
    expect(w.job(s.jobId)?.error_code).toBe("prod_dirty");
    expect(
      w.all(
        "SELECT 1 FROM hosted_audit WHERE install_id = ? AND action = 'prod_dirty.snapshot'",
        s.installId,
      ),
    ).toHaveLength(1);
    expect(
      w.all(
        "SELECT 1 FROM jobs WHERE install_id = ? AND kind = 'purge'",
        s.installId,
      ),
    ).toHaveLength(1);
  });

  it.each(["self-serve", "admin"] as const)(
    "never welcomes %s signups when every public probe returns 503",
    async (source) => {
      const s = seedCreate(w, {
        slug: "farco",
        source,
        tier: "trial",
        sendWelcome: true,
      });
      const real = w.ctx.io.fetch;
      let polls = 0;
      w.ctx.io.fetch = (async (u: RequestInfo | URL, init?: RequestInit) => {
        if (String(u) === `https://${app("farco")}/healthz`) {
          polls++;
          return new Response(null, { status: 503 });
        }
        return real(u, init);
      }) as typeof fetch;
      const t0 = w.clock.t;
      const r = await run(w, s.jobId);
      expect(r.error).toBeInstanceOf(Error);
      const attempts = 1 + REACHABLE_STEP.retries.limit;
      expect(r.log.filter((l) => l.name === "reachable")).toHaveLength(
        attempts,
      );
      expect(polls).toBeGreaterThan(attempts);
      expect(w.clock.t - t0).toBeGreaterThanOrEqual(attempts * REACHABLE_MS);
      expect(r.log.map((l) => l.name)).not.toContain("notify");
      expect(r.log.map((l) => l.name)).not.toContain("done");
      expect(w.mail).toEqual([]);
      expect(w.job(s.jobId)).toMatchObject({
        status: "failed",
        step: "reachable",
      });
      expect(w.signup(s.signupId)).toMatchObject({
        status: "failed",
        welcome_claimed_at: null,
        welcome_sent_at: null,
      });
      expect(w.lifecycle(s.installId)?.health).toBe("failing");
    },
  );

  it("keeps a self-serve signup waiting through 503s, then welcomes it once on a verified retry", async () => {
    const s = seedCreate(w, {
      slug: "slowco",
      source: "self-serve",
      tier: "trial",
      sendWelcome: true,
    });
    const real = w.ctx.io.fetch;
    const seen: unknown[] = [];
    w.ctx.io.fetch = (async (u: RequestInfo | URL, init?: RequestInit) => {
      if (String(u) !== `https://${app("slowco")}/healthz`)
        return real(u, init);
      if (w.lifecycle(s.installId)?.health !== "failing")
        return new Response(null, { status: 503 });
      seen.push({ status: w.signup(s.signupId)?.status, mail: w.mail.length });
      if (seen.length === 1)
        return Response.json({ ok: true, installId: "another-install" });
      if (seen.length === 2)
        return Response.json({ ok: false, installId: s.installId });
      return Response.json({ ok: true, installId: s.installId });
    }) as typeof fetch;
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(r.log.filter((l) => l.name === "reachable")).toHaveLength(2);
    expect(seen).toEqual(Array(3).fill({ status: "creating", mail: 0 }));
    expect(w.lifecycle(s.installId)?.health).toBe("ok");
    expect(w.mail).toHaveLength(1);
    expect(w.mail[0]?.subject).toContain("is ready");
    expect(w.signup(s.signupId)).toMatchObject({
      status: "ready",
      welcome_sent_at: expect.any(Number),
    });
    expect(w.job(s.jobId)?.status).toBe("done");
  });

  it("does not accept a replayed negative reachable result from an older workflow", async () => {
    const s = seedCreate(w, {
      slug: "oldco",
      source: "self-serve",
      tier: "trial",
      sendWelcome: true,
    });
    const r = stepRunner(w.clock, {
      results: new Map([["reachable", { ok: false }]]),
    });
    await expect(runCreate(w.ctx, event(s.jobId), r.step)).rejects.toThrow();
    expect(w.mail).toEqual([]);
    expect(w.signup(s.signupId)?.status).toBe("failed");
  });

  it("a job canceled mid-run (R25) stops at its next step and keeps its code", async () => {
    const s = seedCreate(w, { slug: "cancelco" });
    const r = stepRunner(w.clock, {
      onStep: (n) => {
        if (n === "release_gate")
          w.db
            .prepare(
              "UPDATE jobs SET status = 'failed', error_code = 'canceled', error_message = 'canceled by an admin', finished_at = 1 WHERE id = ?",
            )
            .run(s.jobId);
      },
    });
    const e = await runCreate(w.ctx, event(s.jobId), r.step).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(r.log.find((l) => l.name === "release_gate")?.error?.message).toBe(
      "canceled",
    );
    expect(w.job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "canceled",
      error_message: "canceled by an admin",
      finished_at: 1,
    });
    expect(w.signup(s.signupId)?.status).toBe("failed");
    expect(w.install(s.installId)).toBeUndefined();
  });
});

void NOW;

describe("reserve frees a purged address (cloud #108)", () => {
  const DAY = 24 * 60 * 60 * 1000;
  /** A deleted install holding `slug`, purged `ago` ms before the world's clock. */
  const purged = (slug: string, sub: string | null, ago: number) => {
    const id = `i${Math.random().toString(36).slice(2, 13).padEnd(11, "0")}`;
    w.db
      .prepare(
        `INSERT INTO installs (id, slug, app_host, content_host, owner_email, rl_ns, inputs_hash, state, created_at, updated_at)
VALUES (?, ?, ?, ?, 'o@x.test', 8000008, 'h', 'deleted', 1, ?)`,
      )
      .run(id, slug, app(slug), `${slug}.content.test`, w.clock.t - ago);
    w.db
      .prepare(
        "INSERT INTO install_lifecycle (install_id, source, owner_sub, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
      )
      .run(id, sub ? "self-serve" : "admin", sub);
    return id;
  };

  it("the same account takes its old address back at once; the dead row keeps its id and state", async () => {
    const old = purged("finqore", "sub-a", 10 * 60 * 1000);
    const s = seedCreate(w, {
      slug: "finqore",
      source: "self-serve",
      tier: "trial",
      sub: "sub-a",
    });
    expect((await run(w, s.jobId)).error).toBeNull();
    expect(w.install(s.installId)).toMatchObject({
      state: "active",
      slug: "finqore",
    });
    expect(w.install(old)).toMatchObject({
      state: "deleted",
      slug: `finqore~${old}`,
      app_host: `${app("finqore")}~${old}`,
      content_host: `finqore.content.test~${old}`,
    });
  });

  it("another account is refused inside 30 days, and allowed after", async () => {
    const old = purged("finqore", "sub-a", 29 * DAY);
    const s = seedCreate(w, {
      slug: "finqore",
      source: "self-serve",
      tier: "trial",
      sub: "sub-b",
    });
    expect((await run(w, s.jobId)).error).not.toBeNull();
    expect(w.install(old)).toMatchObject({ slug: "finqore", state: "deleted" });
    expect(w.install(s.installId)?.state).not.toBe("active");
    w.db
      .prepare("UPDATE installs SET updated_at = ? WHERE id = ?")
      .run(w.clock.t - 31 * DAY, old);
    const t = seedCreate(w, {
      slug: "finqore",
      source: "self-serve",
      tier: "trial",
      sub: "sub-c",
    });
    expect((await run(w, t.jobId)).error).toBeNull();
    expect(w.install(t.installId)).toMatchObject({
      state: "active",
      slug: "finqore",
    });
  });

  it("a create that fails after reserve leaves the dead row renamed with its purge time", async () => {
    const old = purged("finqore", "sub-a", 10 * 60 * 1000);
    const at = w.clock.t - 10 * 60 * 1000;
    const s = seedCreate(w, {
      slug: "finqore",
      source: "self-serve",
      tier: "trial",
      sub: "sub-a",
    });
    const r = stepRunner(w.clock, {
      onStep: (n) => {
        if (n === "release_gate")
          w.db
            .prepare(
              "UPDATE jobs SET status = 'failed', error_code = 'canceled', error_message = 'x', finished_at = 1 WHERE id = ?",
            )
            .run(s.jobId);
      },
    });
    await runCreate(w.ctx, event(s.jobId), r.step).catch((x) => x);
    // The tombstone still says when it was purged, so the API's slugState
    // keeps another account in "cooling" for 30 days from `at`.
    expect(w.install(old)).toMatchObject({
      slug: `finqore~${old}`,
      state: "deleted",
      updated_at: at,
    });
    expect(w.install(s.installId)).toBeUndefined();
  });

  it("inside the 2 minute HOSTS settle nobody takes it, and an admin create has no owner to match", async () => {
    const old = purged("finqore", "sub-a", 30 * 1000);
    const s = seedCreate(w, {
      slug: "finqore",
      source: "self-serve",
      tier: "trial",
      sub: "sub-a",
    });
    expect((await run(w, s.jobId)).error).not.toBeNull();
    w.db
      .prepare("UPDATE installs SET updated_at = ? WHERE id = ?")
      .run(w.clock.t - 10 * 60 * 1000, old);
    w.db
      .prepare(
        "UPDATE install_lifecycle SET owner_sub = NULL WHERE install_id = ?",
      )
      .run(old);
    const t = seedCreate(w, { slug: "finqore" });
    expect((await run(w, t.jobId)).error).not.toBeNull();
    expect(w.install(old)).toMatchObject({ slug: "finqore" });
  });
});

describe("staging disposable test-install OIDC create", () => {
  const fixtureVars = () => ({
    AUTH_PROVIDERS: "email",
    AUTH_DOMAINS: STAGING_TEST_DOMAIN,
    EMAIL_CODE_DOMAIN: "on",
    TEST_DOMAIN: STAGING_TEST_DOMAIN,
    TIER: "team",
  });

  const fixtureActor = `oidc:4242:test-install:1001:${"A".repeat(42)}A`;
  const deleteActor = `oidc:4242:test-install-delete:${"A".repeat(42)}A:iabcdefgh234`;

  it("creates a staging t-* test-hooks install on the pinned version", async () => {
    const s = seedCreate(w, {
      slug: "t-fixture",
      actor: "oidc",
      actorKey: fixtureActor,
      testHooks: true,
      version: V1,
      vars: fixtureVars(),
    });
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(w.job(s.jobId)?.status).toBe("done");
    expect(w.install(s.installId)).toMatchObject({
      state: "active",
      slug: "t-fixture",
      version: V1,
      test_hooks: 1,
    });
  });

  it("creates a staging t-* invite-only email-code install with no sign-in domains", async () => {
    const s = seedCreate(w, {
      slug: "t-invite-only",
      actor: "oidc",
      actorKey: fixtureActor,
      testHooks: true,
      version: V1,
      vars: {
        AUTH_PROVIDERS: "email",
        AUTH_DOMAINS: "",
        TEST_DOMAIN: STAGING_TEST_DOMAIN,
        TIER: "team",
      },
    });
    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(w.job(s.jobId)?.status).toBe("done");
    expect(w.install(s.installId)).toMatchObject({
      state: "active",
      slug: "t-invite-only",
      version: V1,
      test_hooks: 1,
    });
  });

  it("refuses delete-mode actorKey, malformed actorKey, wrong auth, non-t- slug, or prod at recheck with zero CF writes", async () => {
    const cases = [
      {
        name: "delete-mode actorKey on create",
        seed: {
          slug: "t-bad1",
          actor: "oidc" as const,
          actorKey: deleteActor,
          testHooks: true,
          vars: fixtureVars(),
        },
      },
      {
        name: "legacy unbound actorKey on create",
        seed: {
          slug: "t-bad1b",
          actor: "oidc" as const,
          actorKey: "oidc:4242:test-install",
          testHooks: true,
          vars: fixtureVars(),
        },
      },
      {
        name: "rl- slug",
        seed: {
          slug: "rl-fixture",
          actor: "oidc" as const,
          actorKey: fixtureActor,
          testHooks: true,
          vars: fixtureVars(),
        },
      },
      {
        name: "google auth provider",
        seed: {
          slug: "t-bad2",
          actor: "oidc" as const,
          actorKey: fixtureActor,
          testHooks: true,
          vars: {
            AUTH_PROVIDERS: "google",
            AUTH_DOMAINS: STAGING_TEST_DOMAIN,
            TEST_DOMAIN: STAGING_TEST_DOMAIN,
            TIER: "team",
          },
        },
      },
      {
        name: "domain codes off",
        seed: {
          slug: "t-bad3",
          actor: "oidc" as const,
          actorKey: fixtureActor,
          testHooks: true,
          vars: {
            AUTH_PROVIDERS: "email",
            AUTH_DOMAINS: STAGING_TEST_DOMAIN,
            TEST_DOMAIN: STAGING_TEST_DOMAIN,
            TIER: "team",
          },
        },
      },
      {
        name: "non-test domain",
        seed: {
          slug: "t-bad4",
          actor: "oidc" as const,
          actorKey: fixtureActor,
          testHooks: true,
          vars: { ...fixtureVars(), AUTH_DOMAINS: "customer.test" },
        },
      },
      {
        name: "no domains with google provider",
        seed: {
          slug: "t-bad5",
          actor: "oidc" as const,
          actorKey: fixtureActor,
          testHooks: true,
          vars: {
            AUTH_PROVIDERS: "google",
            AUTH_DOMAINS: "",
            TEST_DOMAIN: STAGING_TEST_DOMAIN,
            TIER: "team",
          },
        },
      },
    ];
    for (const c of cases) {
      const writes = w.fake.writes().length;
      const s = seedCreate(w, c.seed);
      const r = await run(w, s.jobId);
      expect(r.error, c.name).not.toBeNull();
      expect(w.job(s.jobId), c.name).toMatchObject({
        status: "failed",
        error_code: "invalid_state",
      });
      expect(w.fake.writes().length, c.name).toBe(writes);
    }
    const writes = w.fake.writes().length;
    const s = seedCreate(w, {
      slug: "t-bad6",
      actor: "oidc",
      actorKey: fixtureActor,
      testHooks: true,
      vars: {
        AUTH_PROVIDERS: "email",
        AUTH_DOMAINS: "",
        EMAIL_CODE_DOMAIN: "on",
        TEST_DOMAIN: STAGING_TEST_DOMAIN,
        TIER: "team",
      },
    });
    const r = await run(w, s.jobId);
    expect(r.error).not.toBeNull();
    expect(w.job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "domain_codes_refused",
    });
    expect(w.fake.writes().length).toBe(writes);
  });
});

describe("#845 timing telemetry", () => {
  it("logs each step's and each create phase's duration: the job id, names and numbers only", async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a) => {
      lines.push(a.map(String).join(" "));
    });
    const s = seedCreate(w, { slug: "timing845" });
    const { error } = await run(w, s.jobId);
    log.mockRestore();
    expect(error).toBeNull();
    const events = lines
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const steps = events.filter((e) => e.evt === "job_step");
    expect(steps.map((e) => e.step)).toEqual([
      "admit",
      "recheck",
      "reserve",
      "release_gate",
      "create",
      "reachable",
      "notify",
      "done",
    ]);
    for (const e of steps) {
      expect(Object.keys(e).sort()).toEqual([
        "evt",
        "jobId",
        "ms",
        "ok",
        "step",
      ]);
      expect(e).toMatchObject({ jobId: s.jobId, ok: true });
      expect(e.ms).toBeGreaterThanOrEqual(0);
    }
    const phases = events.filter((e) => e.evt === "create_phase");
    expect(phases.map((e) => e.phase)).toEqual([
      "release_read",
      "resources",
      "migrate",
      "upload",
      "broker",
      "verify_clean",
      "health",
      "selftest",
      "route",
      "enable_signin",
    ]);
    for (const e of phases) {
      expect(Object.keys(e).sort()).toEqual(["evt", "jobId", "ms", "phase"]);
      expect(e.jobId).toBe(s.jobId);
    }
  });

  it("a failed attempt is logged with ok false", async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a) => {
      lines.push(a.map(String).join(" "));
    });
    const s = seedCreate(w, {
      slug: "timingbad",
      source: "self-serve",
      tier: "trial",
    });
    w.ctx.env.BILLING = {
      soloStart: async () => ({
        ok: false,
        error: "plan_conflict",
        retryable: false,
      }),
    } as unknown as BillingProvisionerRpc;
    const { error } = await run(w, s.jobId);
    log.mockRestore();
    expect(error).not.toBeNull();
    const solo = lines
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.evt === "job_step" && e.step === "solo_start");
    expect(solo).toEqual([
      {
        evt: "job_step",
        jobId: s.jobId,
        step: "solo_start",
        ok: false,
        ms: expect.any(Number),
      },
    ]);
  });
});
