import { JOB_STEPS, redlineCredsJobArgs } from "@oa/provisioning-contract";
import {
  FAKE_RELEASES,
  fakeProvisionerRpc,
} from "@oa/provisioning-contract/fakes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isTokenTestHooksSlug, tokenTestHooksAllowlist } from "../src/facts.js";
import type { Principal } from "../src/principal.js";
import { call, type HTTP } from "./call.js";
import {
  ADMIN_P,
  db,
  fakeEnv,
  insert,
  jobId,
  OIDC_P,
  requestId,
  resetDb,
  seedFailedCreate,
  seedInstall,
  seedJob,
  tokenP,
  userP,
} from "./fakes.js";

// Every write route (3.4, 3.6): validation, idempotency (3.1), the 4.2
// check order, TRANSITIONS, Workflow starts and audit.

const NOW = Date.UTC(2026, 9, 31, 12);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const WRITE = tokenP(["installs:read", "installs:write", "installs:delete"]);

beforeEach(async () => {
  await resetDb();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => vi.restoreAllMocks());

const leo = (o: Record<string, unknown> = {}) => ({
  requestId: requestId(),
  slug: "leo",
  ownerEmail: "me@test.invalid",
  tier: "business",
  auth: { providers: ["google"], domains: ["test.invalid"] },
  sendWelcome: false,
  ...o,
});
const row = <T>(sql: string, ...b: unknown[]) =>
  db
    .prepare(sql)
    .bind(...b)
    .first<T>();
const auditRows = (requestId: string) =>
  db
    .prepare(
      "SELECT action, outcome, code, actor_kind, actor_label, token_id, install_id, job_id, detail FROM admin_audit WHERE request_id = ? ORDER BY id",
    )
    .bind(requestId)
    .all<Record<string, string | null>>()
    .then((r) => r.results);

describe("R4 topology selection", () => {
  it("pins a shared admission before calling the fast path once, with only the job id", async () => {
    const start = vi.fn(async (id: string) => {
      expect(
        await row("SELECT topology,version FROM signups WHERE signup_id=?", id),
      ).toEqual({ topology: "shared", version: null });
    });
    const e = fakeEnv({ SHARED_NEW_SIGNUPS: "1", SHARED_SIGNUPS: { start } });
    const body = leo();
    const r = await call(e, ADMIN_P, "R4", { body });
    expect(r.status).toBe(202);
    await call(e, ADMIN_P, "R4", { body });
    expect(start).toHaveBeenCalledExactlyOnceWith(r.body.job.id);
    expect(e.provisionInstall.created).toEqual([]);
    expect(e.queued).toEqual([]);
    expect(
      await row(
        "SELECT topology,version FROM signups WHERE signup_id=?",
        r.body.job.id,
      ),
    ).toEqual({ topology: "shared", version: null });
  });
  it.each([
    ["0", ADMIN_P, false],
    ["invalid", ADMIN_P, false],
    ["admin", ADMIN_P, true],
    ["admin", WRITE, true],
    ["1", ADMIN_P, true],
  ] as const)("prod switch %s for %s", async (mode, principal, shared) => {
    const start = vi.fn();
    const e = fakeEnv({
      OA_ENV: "prod",
      SHARED_NEW_SIGNUPS: mode,
      SHARED_SIGNUPS: { start },
    });
    const { sendWelcome: _welcome, ...body } = leo();
    const r = await call(e, principal, "R4", { body });
    expect(r.status).toBe(202);
    expect(start).toHaveBeenCalledTimes(shared ? 1 : 0);
    expect(e.provisionInstall.created).toHaveLength(shared ? 0 : 1);
    expect(
      await row(
        "SELECT topology FROM signups WHERE signup_id=?",
        r.body.job.id,
      ),
    ).toEqual({ topology: shared ? "shared" : "dedicated" });
  });

  it.each(["admin", "1"])(
    "keeps pinned creates dedicated in %s mode",
    async (mode) => {
      const e = fakeEnv({ OA_ENV: "prod", SHARED_NEW_SIGNUPS: mode });
      const r = await call(e, ADMIN_P, "R4", {
        body: leo({ version: "1.42.0" }),
      });
      expect(r.status).toBe(202);
      expect(e.provisionInstall.created).toHaveLength(1);
    },
  );

  it("refuses a dedicated create and lifecycle write before admission on a shared-only platform", async () => {
    const start = vi.fn();
    const e = fakeEnv({
      SHARED_ONLY: "1",
      SHARED_NEW_SIGNUPS: "1",
      SHARED_SIGNUPS: { start },
    });
    expect(
      (await call(e, ADMIN_P, "R4", { body: leo({ version: "1.42.0" }) })).code,
    ).toBe("invalid_state");
    expect(await row("SELECT 1 FROM signups")).toBeNull();
    expect(e.provisionInstall.created).toEqual([]);
    const { id } = await seedInstall();
    expect(
      (
        await call(e, ADMIN_P, "R7", {
          params: { id },
          body: { requestId: requestId(), reason: "unpaid" },
        })
      ).code,
    ).toBe("invalid_state");
    expect(e.manageInstall.created).toEqual([]);
    expect(start).not.toHaveBeenCalled();
    expect((await call(e, ADMIN_P, "R4", { body: leo() })).status).toBe(202);
    expect(start).toHaveBeenCalledTimes(1);
    await db
      .prepare("UPDATE installs SET topology='shared' WHERE id=?")
      .bind(id)
      .run();
    expect(
      (
        await call(e, ADMIN_P, "R7", {
          params: { id },
          body: { requestId: requestId(), reason: "unpaid" },
        })
      ).status,
    ).toBe(202);
  });
  it("rejects missing shared capability before committing a signup", async () => {
    const e = fakeEnv({ SHARED_NEW_SIGNUPS: "1" });
    expect((await call(e, ADMIN_P, "R4", { body: leo() })).code).toBe(
      "internal",
    );
    expect(await row("SELECT 1 FROM signups")).toBeNull();
    expect(e.provisionInstall.created).toHaveLength(0);
  });

  it("#1118: refuses explicit-version dedicated non-test admission while FLEET_CANARY is shared, allows test-hook-only and dedicated-canary controls", async () => {
    const start = vi.fn();
    const canary = await seedInstall({ slug: "canary" });
    await db
      .prepare("UPDATE installs SET topology = 'shared' WHERE id = ?")
      .bind(canary.id)
      .run();
    const e = fakeEnv({
      OA_ENV: "prod",
      SHARED_NEW_SIGNUPS: "1",
      SHARED_SIGNUPS: { start },
      FLEET_CANARY: canary.id,
    });
    // Explicit-version non-test create would land as dedicated and disqualify the shared canary.
    const refused = await call(e, ADMIN_P, "R4", {
      body: leo({ version: "1.42.0" }),
    });
    expect(refused.status).toBe(409);
    expect(refused.code).toBe("invalid_state");
    expect(refused.details).toMatchObject({
      reason: "canary_topology_mismatch",
      canaryId: canary.id,
      canaryTopology: "shared",
      recovery: expect.stringContaining("FLEET_CANARY"),
    });
    expect(await row("SELECT 1 FROM signups")).toBeNull();
    expect(e.provisionInstall.created).toEqual([]);

    // Omitting version admits on the shared runtime cleanly.
    const sharedOk = await call(e, ADMIN_P, "R4", { body: leo() });
    expect(sharedOk.status).toBe(202);
    expect(start).toHaveBeenCalledTimes(1);

    // Test-hook-only dedicated control on staging is allowed alongside a shared canary.
    const stg = fakeEnv({
      OA_ENV: "staging",
      SHARED_NEW_SIGNUPS: "1",
      SHARED_SIGNUPS: { start },
      FLEET_CANARY: canary.id,
    });
    const testHookOk = await call(stg, ADMIN_P, "R4", {
      body: leo({
        slug: "t-control",
        version: "1.42.0",
        testHooks: true,
        auth: { providers: ["google"], domains: ["test.open-artifacts.app"] },
      }),
    });
    expect(testHookOk.status).toBe(202);
    expect(stg.provisionInstall.created).toHaveLength(1);

    // Once the configured canary is dedicated, explicit-version dedicated admission succeeds.
    await db
      .prepare("UPDATE installs SET topology = 'dedicated' WHERE id = ?")
      .bind(canary.id)
      .run();
    const dedicatedOk = await call(e, ADMIN_P, "R4", {
      body: leo({ slug: "ded-ok", version: "1.42.0" }),
    });
    expect(dedicatedOk.status).toBe(202);
    expect(e.provisionInstall.created).toHaveLength(1);

    // In-flight migrate_to_shared job on a still-dedicated canary blocks new dedicated admission.
    await db
      .prepare(
        "INSERT INTO jobs (id, kind, workflow, install_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at) VALUES (?, 'update', 'manage_install', ?, 'admin', 'admin:me@example.com', 'me@example.com', ?, 'h', ?, 'queued', 1, 1)",
      )
      .bind(
        "01JCANARYMIG00000000000001",
        canary.id,
        requestId(),
        JSON.stringify({ action: "migrate_to_shared", reason: "moving" }),
      )
      .run();
    const inflightRefused = await call(e, ADMIN_P, "R4", {
      body: leo({ slug: "ded-race", version: "1.42.0" }),
    });
    expect(inflightRefused.status).toBe(409);
    expect(inflightRefused.code).toBe("invalid_state");
    expect(inflightRefused.details).toMatchObject({
      reason: "canary_topology_mismatch",
      canaryId: canary.id,
    });
  });

  it("#1118: self-serve create returns generic unavailable (never leaking canaryId or env details) when dedicated admission hits a shared canary", async () => {
    const canary = await seedInstall({ slug: "canary" });
    await db
      .prepare("UPDATE installs SET topology = 'shared' WHERE id = ?")
      .bind(canary.id)
      .run();
    const e = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      SHARED_NEW_SIGNUPS: "0",
      FLEET_CANARY: canary.id,
    });
    const r = await call(e, { ...userP("u-ss"), hd: "acme.test" }, "R4", {
      body: { requestId: requestId(), slug: "acme-ss", turnstile: "tok" },
    });
    expect(r.status).toBe(503);
    expect(r.code).toBe("unavailable");
    expect(r.details).toBeUndefined();
    expect(await row("SELECT 1 FROM signups")).toBeNull();
  });

  it("#1118: R12 retry refuses a failed dedicated non-test signup while FLEET_CANARY is shared or migrating to shared", async () => {
    const canary = await seedInstall({ slug: "canary" });
    await db
      .prepare("UPDATE installs SET topology = 'shared' WHERE id = ?")
      .bind(canary.id)
      .run();
    const failed = await seedFailedCreate({ slug: "ded-retry" });
    const e = fakeEnv({ OA_ENV: "prod", FLEET_CANARY: canary.id });

    // Blocked while canary is shared.
    const rShared = await call(e, ADMIN_P, "R12", {
      params: { id: failed.id },
      body: { requestId: requestId() },
    });
    expect(rShared.status).toBe(409);
    expect(rShared.code).toBe("invalid_state");
    expect(rShared.details).toMatchObject({
      reason: "canary_topology_mismatch",
      canaryId: canary.id,
    });
    expect(e.provisionInstall.created).toEqual([]);

    // Blocked while canary is dedicated in installs but has an in-flight migrate_to_shared job.
    await db
      .prepare("UPDATE installs SET topology = 'dedicated' WHERE id = ?")
      .bind(canary.id)
      .run();
    await db
      .prepare(
        "INSERT INTO jobs (id, kind, workflow, install_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at) VALUES (?, 'update', 'manage_install', ?, 'admin', 'admin:me@example.com', 'me@example.com', ?, 'h', ?, 'running', 1, 1)",
      )
      .bind(
        "01JCANARYMIG00000000000002",
        canary.id,
        requestId(),
        JSON.stringify({ action: "migrate_to_shared", reason: "moving" }),
      )
      .run();
    const rInflight = await call(e, ADMIN_P, "R12", {
      params: { id: failed.id },
      body: { requestId: requestId() },
    });
    expect(rInflight.status).toBe(409);
    expect(rInflight.code).toBe("invalid_state");
    expect(rInflight.details).toMatchObject({
      reason: "canary_topology_mismatch",
      canaryId: canary.id,
    });
    expect(e.provisionInstall.created).toEqual([]);

    // Allowed once canary is dedicated with no in-flight migrate_to_shared job.
    await db
      .prepare("UPDATE jobs SET status = 'failed' WHERE id = ?")
      .bind("01JCANARYMIG00000000000002")
      .run();
    const rOk = await call(e, ADMIN_P, "R12", {
      params: { id: failed.id },
      body: { requestId: requestId() },
    });
    expect(rOk.status).toBe(202);
    expect(e.provisionInstall.created).toHaveLength(1);
  });
});

describe("R4 create by an admin session", () => {
  it("accepts leo's body: one batch, then the Workflow with { jobId }", async () => {
    const e = fakeEnv();
    const body = leo();
    const r = await call(e, ADMIN_P, "R4", { body });
    expect(r.status).toBe(202);
    const { job, install } = r.body;
    expect(job).toMatchObject({
      kind: "create",
      status: "queued",
      steps: [...JOB_STEPS.create],
      stepIndex: 0,
      attempt: 0,
      sealed: null,
      actor: { kind: "admin", label: "admin", tokenId: null },
      createdAt: NOW,
    });
    expect(install).toMatchObject({
      id: job.installId,
      slug: "leo",
      state: "provisioning",
      source: "admin",
      tier: "business",
      auth: { providers: ["google"], domainCount: 1 },
      activeJobId: job.id,
    });
    expect(e.provisionInstall.created).toEqual([
      { id: job.id, params: { jobId: job.id } },
    ]);
    expect(e.manageInstall.created).toEqual([]);
    const s = await row<Record<string, unknown>>(
      "SELECT * FROM signups WHERE signup_id = ?",
      job.id,
    );
    expect(s).toMatchObject({
      source: "admin",
      slug: "leo",
      job_id: job.id,
      install_id: null,
      status: "queued",
      admitted_at: NOW,
      send_welcome: 0,
      test_hooks: 0,
    });
    expect(JSON.parse(s?.vars as string)).toEqual({
      AUTH_PROVIDERS: "google",
      AUTH_DOMAINS: "test.invalid",
      TIER: "business",
    });
    expect(
      await row(
        "SELECT owner_email FROM signup_secret WHERE signup_id = ?",
        job.id,
      ),
    ).toEqual({ owner_email: "me@test.invalid" });
    const j = await row<Record<string, string>>(
      "SELECT * FROM jobs WHERE id = ?",
      job.id,
    );
    expect(j?.args).not.toContain("@");
    expect(j?.workflow).toBe("provision_install");
    expect(j?.signup_id).toBe(job.id);
    expect(await auditRows(body.requestId)).toEqual([
      expect.objectContaining({
        action: "job.accepted",
        outcome: "ok",
        actor_kind: "admin",
        install_id: job.installId,
        job_id: job.id,
      }),
    ]);
  });

  it("replays the same requestId and body: same job, one Workflow, oa-idempotent-replay", async () => {
    const e = fakeEnv();
    const body = leo();
    const a = await call(e, ADMIN_P, "R4", { body });
    const b = await call(e, ADMIN_P, "R4", { body: { ...body } });
    expect(b.status).toBe(202);
    expect(b.body.job.id).toBe(a.body.job.id);
    expect(b.headers["oa-idempotent-replay"]).toBe("1");
    expect(a.headers["oa-idempotent-replay"]).toBeUndefined();
    expect(e.provisionInstall.created).toHaveLength(1);
    expect((await auditRows(body.requestId)).map((x) => x.action)).toEqual([
      "job.accepted",
      "job.replayed",
    ]);
  });

  it("a requestId reused with another body, route or install is 409 idempotency_conflict", async () => {
    const e = fakeEnv();
    const body = leo();
    await call(e, ADMIN_P, "R4", { body });
    expect(
      (await call(e, ADMIN_P, "R4", { body: { ...body, tier: "team" } })).code,
    ).toBe("idempotency_conflict");
    const { id } = await seedInstall();
    expect(
      (
        await call(e, ADMIN_P, "R7", {
          params: { id },
          body: { requestId: body.requestId, reason: "x" },
        })
      ).code,
    ).toBe("idempotency_conflict");
  });

  it("the same requestId is scoped to the actorKey", async () => {
    const e = fakeEnv();
    const body = leo();
    await call(e, ADMIN_P, "R4", { body });
    const other = { ...ADMIN_P, actorKey: "admin:other@example.com" };
    expect(
      (await call(e, other, "R4", { body: { ...body, slug: "leo2" } })).status,
    ).toBe(202);
  });

  it("two concurrent sends of one request make one job (race: re-read by request id)", async () => {
    const e = fakeEnv();
    const body = leo();
    const [a, b] = await Promise.all([
      call(e, ADMIN_P, "R4", { body }),
      call(e, ADMIN_P, "R4", { body }),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(a.body.job.id).toBe(b.body.job.id);
    const n = await row<{ n: number }>("SELECT COUNT(*) AS n FROM jobs");
    expect(n?.n).toBe(1);
  });

  it("two concurrent creates of one slug: one 202, one slug_taken", async () => {
    const e = fakeEnv();
    const got = await Promise.all([
      call(e, ADMIN_P, "R4", { body: leo() }),
      call(e, ADMIN_P, "R4", { body: leo() }),
    ]);
    expect(got.map((g) => g.code ?? g.status).sort()).toEqual([
      202,
      "slug_taken",
    ]);
  });

  it("slug_taken by an installs row or a live signup; a failed signup frees it", async () => {
    const e = fakeEnv();
    await seedInstall({ slug: "held" });
    expect(
      (await call(e, ADMIN_P, "R4", { body: leo({ slug: "held" }) })).code,
    ).toBe("slug_taken");
    await call(e, ADMIN_P, "R4", { body: leo({ slug: "live" }) });
    expect(
      (await call(e, ADMIN_P, "R4", { body: leo({ slug: "live" }) })).code,
    ).toBe("slug_taken");
    await seedFailedCreate({ slug: "freed" });
    expect(
      (await call(e, ADMIN_P, "R4", { body: leo({ slug: "freed" }) })).status,
    ).toBe(202);
  });

  it("slug rule: slug_invalid and slug_reserved (400), not invalid_input", async () => {
    const e = fakeEnv();
    for (const [slug, code] of [
      ["Bad", "slug_invalid"],
      ["ab--c", "slug_invalid"],
      ["-x", "slug_invalid"],
      ["admin", "slug_reserved"],
    ])
      expect((await call(e, ADMIN_P, "R4", { body: leo({ slug }) })).code).toBe(
        code,
      );
  });

  // Issue #1011: needs a public release carrying the names (PUBLIC_PIN bump).
  it.each([
    "admins",
    "administrator",
    "root",
    "superuser",
    "sysadmin",
    "owner",
    "team",
    "staff",
    "official",
    "support",
    "help",
    "helpdesk",
    "contact",
    "security",
    "abuse",
    "trust",
    "safety",
    "legal",
    "privacy",
    "compliance",
    "postmaster",
    "hostmaster",
    "webmaster",
    "noreply",
    "no-reply",
    "info",
    "smtp",
    "imap",
    "pop",
    "mx",
    "account",
    "accounts",
    "signin",
    "sign-in",
    "register",
    "password",
    "verify",
    "oauth",
    "id",
    "identity",
    "open-artifacts",
    "openartifacts",
    "artifacts",
    "dashboard",
    "console",
    "cdn",
    "assets",
    "static",
    "files",
    "health",
    "test",
    "dev",
    "internal",
    "ns1",
    "ns2",
    "signup",
    "status",
    "admin",
  ])("reserved name %s: slug_reserved (400)", async (slug) => {
    const e = fakeEnv();
    const r = await call(e, ADMIN_P, "R4", { body: leo({ slug }) });
    expect(r.code).toBe("slug_reserved");
    expect(r.status).toBe(400);
  });

  it("rl- is the red-line fixture prefix: an admin and a token create of rl-acme is slug_reserved (#297)", async () => {
    const e = fakeEnv();
    for (const p of [ADMIN_P, WRITE]) {
      const { sendWelcome: _s, ...body } = leo({ slug: "rl-acme" });
      const r = await call(e, p, "R4", {
        body: p === ADMIN_P ? { ...body, sendWelcome: true } : body,
      });
      expect(r.code).toBe("slug_reserved");
      expect(r.status).toBe(400);
    }
    expect(
      (await call(e, ADMIN_P, "R18", { params: { slug: "rl-acme" } })).body
        .status,
    ).toBe("reserved");
  });

  // cloud#677: SIGNUP_RESERVED_SLUGS block self-serve only. Admin and token
  // creates may claim a brand name (`hq.<app-domain>`), and R18 for them still
  // says ok.
  it.each(["hq", "oa", "blog", "cloud", "agents", "oa-team"])(
    "brand slug %s is not reserved for admin or token creates (#677)",
    async (slug) => {
      const first = fakeEnv();
      expect(
        (await call(first, ADMIN_P, "R18", { params: { slug } })).body.status,
      ).toBe("ok");
      for (const p of [ADMIN_P, WRITE]) {
        const e = fakeEnv();
        // One slug, two principals: the first create takes it, so the second
        // gets a clean platform first (slug state is the DB, not the env).
        await resetDb();
        const { sendWelcome: _s, ...body } = leo({ slug });
        const r = await call(e, p, "R4", {
          body: p === ADMIN_P ? { ...body, sendWelcome: true } : body,
        });
        expect(r.code, `${slug} as ${p.kind}`).toBeUndefined();
        expect(r.status).toBe(202);
      }
    },
  );

  it("the red-line fixture path (OIDC) still creates rl- installs, and R18 says ok", async () => {
    const e = fakeEnv();
    const r = await call(e, OIDC_P, "R4", {
      body: {
        requestId: requestId(),
        slug: "rl-a",
        ownerEmail: "a@oa-redline-a.fyi",
        tier: "team",
        auth: { providers: ["email"], domains: [] },
        testHooks: true,
      },
    });
    expect(r.status).toBe(202);
    expect(
      (await call(e, OIDC_P, "R18", { params: { slug: "rl-b" } })).body.status,
    ).toBe("ok");
  });

  it("the staging test admin may still create rl- installs (#1053)", async () => {
    const e = fakeEnv();
    expect(
      (
        await call(
          e,
          { ...OIDC_P, kind: "test-admin", actorKey: "admin:t@test.invalid" },
          "R18",
          { params: { slug: "rl-ta" } },
        )
      ).body.status,
    ).toBe("ok");
  });

  it.each(["leo", "demo", "url", "rlx"])(
    "existing install name %s is not reserved",
    async (slug) => {
      const e = fakeEnv();
      expect(
        (await call(e, ADMIN_P, "R4", { body: leo({ slug }) })).status,
      ).toBe(202);
    },
  );

  it("field rules (3.3): missing ownerEmail is 400; testHooks in prod is 403", async () => {
    const e = fakeEnv();
    const { ownerEmail: _o, ...noOwner } = leo();
    expect((await call(e, ADMIN_P, "R4", { body: noOwner })).code).toBe(
      "invalid_input",
    );
    const p = fakeEnv({ OA_ENV: "prod" });
    expect(
      (await call(p, ADMIN_P, "R4", { body: leo({ testHooks: true }) })).code,
    ).toBe("forbidden");
  });

  it("schema failures are invalid_input", async () => {
    const e = fakeEnv();
    for (const body of [
      undefined,
      {},
      leo({ requestId: "short" }),
      leo({ tier: "free" }),
      leo({ version: "1.42" }),
    ])
      expect((await call(e, ADMIN_P, "R4", { body })).code).toBe(
        "invalid_input",
      );
  });

  it("a version absent from GET /releases is 422 release_not_published", async () => {
    const e = fakeEnv();
    expect(
      (await call(e, ADMIN_P, "R4", { body: leo({ version: "9.9.9" }) })).code,
    ).toBe("release_not_published");
    const ok = await call(e, ADMIN_P, "R4", {
      body: leo({ version: "1.41.2" }),
    });
    expect(ok.body.job.args).toEqual({ version: "1.41.2" });
  });

  it("a failed Workflow start leaves the job queued for the sweep (still 202)", async () => {
    const e = fakeEnv();
    e.provisionInstall.failNextCreate(new Error("binding down"));
    const r = await call(e, ADMIN_P, "R4", { body: leo() });
    expect(r.status).toBe(202);
    expect(
      await row("SELECT status FROM jobs WHERE id = ?", r.body.job.id),
    ).toEqual({ status: "queued" });
  });
});

describe("R4 auth.domainCodes (#1088)", () => {
  const codes = {
    auth: {
      providers: ["email"],
      domains: ["test.invalid"],
      domainCodes: true,
    },
  };
  const vars = async (id: string) =>
    JSON.parse(
      (
        await row<{ vars: string }>(
          "SELECT vars FROM signups WHERE signup_id = ?",
          id,
        )
      )?.vars as string,
    );

  it("true stores EMAIL_CODE_DOMAIN=on with the signup's vars", async () => {
    const r = await call(fakeEnv(), ADMIN_P, "R4", { body: leo(codes) });
    expect(r.status).toBe(202);
    expect(await vars(r.body.job.id)).toEqual({
      AUTH_PROVIDERS: "email",
      AUTH_DOMAINS: "test.invalid",
      EMAIL_CODE_DOMAIN: "on",
      TIER: "business",
    });
  });

  it("false or absent stores nothing", async () => {
    const off = await call(fakeEnv(), ADMIN_P, "R4", {
      body: leo({
        auth: {
          providers: ["email"],
          domains: ["test.invalid"],
          domainCodes: false,
        },
      }),
    });
    expect(off.status).toBe(202);
    expect(await vars(off.body.job.id)).not.toHaveProperty("EMAIL_CODE_DOMAIN");
  });

  it("google with no domains is accepted: no AUTH_DOMAINS stored (#2520)", async () => {
    const r = await call(fakeEnv(), ADMIN_P, "R4", {
      body: leo({ auth: { providers: ["google"], domains: [] } }),
    });
    expect(r.status).toBe(202);
    expect(await vars(r.body.job.id)).toEqual({
      AUTH_PROVIDERS: "google",
      AUTH_DOMAINS: "",
      TIER: "business",
    });
  });

  it("email codes with no domain are still refused", async () => {
    const r = await call(fakeEnv(), ADMIN_P, "R4", {
      body: leo({
        auth: { providers: ["email"], domains: [], domainCodes: true },
      }),
    });
    expect(r.status).toBe(400);
  });

  it("with google: invalid_input naming the field", async () => {
    const r = await call(fakeEnv(), ADMIN_P, "R4", {
      body: leo({
        auth: {
          providers: ["google"],
          domains: ["test.invalid"],
          domainCodes: true,
        },
      }),
    });
    expect(r.code).toBe("invalid_input");
    expect(r.details).toEqual({ fields: ["body.auth.domainCodes"] });
  });
});

describe("R4 create by a token and by OIDC", () => {
  it("a token: owner domain must be in auth.domains and sendWelcome is forbidden", async () => {
    const e = fakeEnv();
    expect(
      (await call(e, WRITE, "R4", { body: leo({ ownerEmail: "x@evil.test" }) }))
        .code,
    ).toBe("forbidden");
    expect(
      (await call(e, WRITE, "R4", { body: leo({ sendWelcome: true }) })).code,
    ).toBe("forbidden");
    const { sendWelcome: _s, ...body } = leo();
    const prod = fakeEnv({ OA_ENV: "prod" });
    expect(
      (await call(prod, WRITE, "R4", { body: { ...body, testHooks: true } }))
        .code,
    ).toBe("forbidden");
    // Cloud #84: ordinary staging slugs and rl-* slugs never pass admin-token
    // testHooks admission; t-*, bus test slugs (e.g. bus1299-b) and exact
    // staging STAGING_BUS_SLUGS entries (e.g. m2-walk) are eligible.
    const busList = "rl-agents,bus1299-b,m2-walk,rl-busa,rl-busb";
    const allowlist = tokenTestHooksAllowlist({
      OA_ENV: "staging",
      STAGING_BUS_SLUGS: busList,
    });
    expect(allowlist).toEqual([
      "rl-agents",
      "bus1299-b",
      "m2-walk",
      "rl-busa",
      "rl-busb",
    ]);
    expect(
      tokenTestHooksAllowlist({ OA_ENV: "prod", STAGING_BUS_SLUGS: busList }),
    ).toEqual([]);
    for (const slug of ["t-smoke", "t-rehearsal", "bus1299-b", "bus-smoke"])
      expect(isTokenTestHooksSlug(slug), slug).toBe(true);
    expect(isTokenTestHooksSlug("m2-walk")).toBe(false);
    expect(isTokenTestHooksSlug("m2-walk", allowlist)).toBe(true);
    for (const slug of ["acme", "business", "bus", "busy", "rl-smoke", "t"])
      expect(isTokenTestHooksSlug(slug, allowlist), slug).toBe(false);
    expect(isTokenTestHooksSlug("rl-agents", allowlist)).toBe(false);
    const eWithList = fakeEnv({ STAGING_BUS_SLUGS: busList });
    for (const slug of ["acme", "business", "bus", "rl-agents", "rl-smoke"]) {
      const refused = await call(eWithList, WRITE, "R4", {
        body: { ...body, requestId: requestId(), slug, testHooks: true },
      });
      expect(refused.code, slug).toBe("forbidden");
    }
    expect(
      (
        await call(e, WRITE, "R4", {
          body: {
            ...body,
            requestId: requestId(),
            slug: "m2-walk",
            testHooks: true,
          },
        })
      ).code,
    ).toBe("forbidden");
    expect(
      await row<{ n: number }>(
        "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'create'",
      ),
    ).toEqual({ n: 0 });
    const r = await call(e, WRITE, "R4", { body });
    expect(r.status).toBe(202);
    expect(r.body.job.actor).toEqual({
      kind: "token",
      label: "ci-bot",
      tokenId: WRITE.tokenId,
    });
    const [a] = await auditRows(body.requestId);
    expect(a?.token_id).toBe(WRITE.tokenId);
    expect(JSON.parse(a?.detail as string)).toMatchObject({
      admin: "me@example.com",
    });
  });

  it("an MCP call records surface, tool and clientVersion in audit detail", async () => {
    const e = fakeEnv();
    const { sendWelcome: _s, ...body } = leo();
    await call(
      e,
      WRITE,
      "R4",
      { body },
      {
        kind: "mcp",
        tool: "create_install",
        clientVersion: "1.2.3",
      },
    );
    const [a] = await auditRows(body.requestId);
    expect(JSON.parse(a?.detail as string)).toMatchObject({
      surface: "mcp",
      tool: "create_install",
      clientVersion: "1.2.3",
    });
  });

  it("OIDC: rl- slug, testHooks true, @STAGING_TEST_DOMAIN owner; TEST_DOMAIN in vars", async () => {
    const e = fakeEnv({ SHARED_NEW_SIGNUPS: "1" });
    const body = {
      requestId: requestId(),
      slug: "rl-x1",
      ownerEmail: "a@oa-redline-a.fyi",
      tier: "team",
      auth: { providers: ["email"], domains: [] },
      testHooks: true,
    };
    expect(
      (await call(e, OIDC_P, "R4", { body: { ...body, slug: "x1" } })).code,
    ).toBe("forbidden");
    expect(
      (
        await call(e, OIDC_P, "R4", {
          body: { ...body, ownerEmail: "a@acme.test" },
        })
      ).code,
    ).toBe("forbidden");
    const r = await call(e, OIDC_P, "R4", { body });
    expect(r.status).toBe(202);
    const s = await row<{ vars: string; test_hooks: number }>(
      "SELECT vars, test_hooks FROM signups WHERE signup_id = ?",
      r.body.job.id,
    );
    expect(s?.test_hooks).toBe(1);
    expect(JSON.parse(s?.vars as string).TEST_DOMAIN).toBe("oa-redline-a.fyi");
  });
});

describe("R4 self-serve policy (4.2 order)", () => {
  const ss = (o: Record<string, unknown> = {}) => ({
    requestId: requestId(),
    slug: "acme",
    turnstile: "tok",
    ...o,
  });
  const u = (sub = "u1") => ({ ...userP(sub), hd: "acme.test" });

  it.each(["admin", "1"])(
    "selects shared self-serve only in full mode (%s)",
    async (mode) => {
      const start = vi.fn();
      const e = fakeEnv({
        OA_ENV: "prod",
        SIGNUPS_ENABLED: "true",
        SHARED_NEW_SIGNUPS: mode,
        SHARED_SIGNUPS: { start },
      });
      const r = await call(e, u(), "R4", { body: ss() });
      expect(r.status).toBe(202);
      expect(start).toHaveBeenCalledTimes(mode === "1" ? 1 : 0);
      expect(e.queued).toHaveLength(mode === "1" ? 0 : 1);
    },
  );

  it("forbidden fields first (403), before signups_closed", async () => {
    const e = fakeEnv();
    expect(
      (await call(e, u(), "R4", { body: ss({ tier: "team" }) })).code,
    ).toBe("forbidden");
    expect((await call(e, u(), "R4", { body: ss() })).code).toBe(
      "signups_closed",
    );
  });

  it("test-users admits only the staging OIDC test users", async () => {
    const e = fakeEnv({ SIGNUPS_ENABLED: "test-users" });
    expect((await call(e, u(), "R4", { body: ss() })).code).toBe(
      "signups_closed",
    );
    // W5b's staging OIDC test users carry sub `rl-test-<a|b|c>`.
    const tester = u("rl-test-a");
    expect((await call(e, tester, "R4", { body: ss() })).status).toBe(202);
  });

  it("Turnstile next: missing or refused is 403 turnstile_failed", async () => {
    const e = fakeEnv({ SIGNUPS_ENABLED: "true" });
    const { turnstile: _t, ...none } = ss();
    expect((await call(e, u(), "R4", { body: none })).code).toBe(
      "turnstile_failed",
    );
    expect(
      (await call(e, u(), "R4", { body: ss({ turnstile: "" }) })).code,
    ).toBe("turnstile_failed");
    expect(e.provisioner.calls.at(-1)).toEqual({
      method: "verifyTurnstile",
      arg: {
        token: "",
        remoteIp: "192.0.2.1",
        action: "signup",
        hostname: "api.hosted.test",
        testUser: false,
      },
    });
  });

  it("Turnstile next: a lookup that throws is 503 unavailable, not a raw 500; ok:false stays turnstile_failed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const e = fakeEnv({
      SIGNUPS_ENABLED: "true",
      PROVISIONER: fakeProvisionerRpc({
        turnstile: () => {
          throw Object.assign(new Error("cloudflare 403"), {
            code: "forbidden",
          });
        },
      }),
    });
    const r = await call(e, u(), "R4", {
      body: ss({ turnstile: "secret-token" }),
    });
    expect(r.status).toBe(503);
    expect(r.code).toBe("unavailable");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token");
    warn.mockRestore();
    const refused = fakeEnv({
      SIGNUPS_ENABLED: "true",
      PROVISIONER: fakeProvisionerRpc({ turnstile: () => false }),
    });
    expect((await call(refused, u(), "R4", { body: ss() })).code).toBe(
      "turnstile_failed",
    );
  });

  it("no hd (a personal account) is admitted; a second live install for the account is 409 signup_limit", async () => {
    const e = fakeEnv({ SIGNUPS_ENABLED: "true" });
    expect(
      (
        await call(e, userP("u9", "u9@gmail.com"), "R4", {
          body: ss({ slug: "acme9" }),
        })
      ).status,
    ).toBe(202);
    expect((await call(e, u("u2"), "R4", { body: ss() })).status).toBe(202);
    expect(
      (await call(e, u("u2"), "R4", { body: ss({ slug: "acme2" }) })).code,
    ).toBe("signup_limit");
  });

  it("no hd and a non-Gmail email is refused 403 with a message; googlemail.com and any hd pass", async () => {
    const e = fakeEnv({ SIGNUPS_ENABLED: "true" });
    const r = await call(e, userP("v1", "v1@corp.example"), "R4", {
      body: ss({ slug: "v1" }),
    });
    expect(r.status).toBe(403);
    expect(r.code).toBe("forbidden");
    expect(
      (
        await call(e, userP("v2", "V2@GoogleMail.com"), "R4", {
          body: ss({ slug: "v2" }),
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await call(
          e,
          { ...userP("v3", "v3@corp.example"), hd: "corp.example" },
          "R4",
          {
            body: ss({ slug: "v3" }),
          },
        )
      ).status,
    ).toBe(202);
  });

  it("server-set fields; the queue starts it, not the Workflow", async () => {
    const e = fakeEnv({ SIGNUPS_ENABLED: "true" });
    const r = await call(e, u("u3"), "R4", { body: ss({ slug: "acme3" }) });
    expect(r.status).toBe(202);
    const id = r.body.job.id;
    expect(e.provisionInstall.created).toEqual([]);
    // W1's parseSignup: exactly { signupId }, the job id (0007).
    expect(e.queued).toEqual([{ signupId: id }]);
    const s = await row<Record<string, unknown>>(
      "SELECT * FROM signups WHERE signup_id = ?",
      id,
    );
    expect(s).toMatchObject({
      source: "self-serve",
      owner_sub: "u3",
      status: "pending",
      admitted_at: null,
      send_welcome: 1,
    });
    expect(JSON.parse(s?.vars as string)).toEqual({
      AUTH_PROVIDERS: "google,email",
      AUTH_DOMAINS: "acme.test",
      TIER: "trial",
    });
    expect(
      await row(
        "SELECT owner_email FROM signup_secret WHERE signup_id = ?",
        id,
      ),
    ).toEqual({ owner_email: "u1@acme.test" });
    expect(
      await row("SELECT signup_id FROM signup_accounts WHERE owner_sub = 'u3'"),
    ).toEqual({ signup_id: id });
    expect(r.body.install).toMatchObject({
      source: "self-serve",
      tier: "trial",
    });
  });

  it("per-/64 create counter: the 4th in an hour is 429", async () => {
    const e = fakeEnv({ SIGNUPS_ENABLED: "true" });
    const v6: typeof HTTP = {
      kind: "http",
      client: { ip: "2001:db8:1:2::5", host: "api.hosted.test" },
    };
    const got: (number | string)[] = [];
    for (let i = 0; i < 4; i++) {
      const sib = { ...v6, client: { ...v6.client, ip: `2001:db8:1:2::${i}` } };
      const r = await call(
        e,
        u(`c${i}`),
        "R4",
        { body: ss({ slug: `c${i}x` }) },
        sib,
      );
      got.push(r.code ?? r.status);
    }
    expect(got).toEqual([202, 202, 202, "rate_limited"]);
  });
});

describe("lifecycle writes (R5-R13)", () => {
  it("only shared detail signals App-managed releases and refuses per-script upgrades and rollbacks", async () => {
    const e = fakeEnv();
    const { id, slug } = await seedInstall({
      version: "1.41.2",
      leaseUntil: NOW - 1,
    });
    const params = { id };
    expect((await call(e, ADMIN_P, "R3", { params })).body).not.toHaveProperty(
      "topology",
    );
    await db
      .prepare(
        "UPDATE installs SET topology='shared',previous_version='1.41.1' WHERE id=?",
      )
      .bind(id)
      .run();
    expect((await call(e, ADMIN_P, "R3", { params })).body.topology).toBe(
      "shared",
    );
    for (const route of ["R5", "R6"] as const) {
      expect(
        (
          await call(e, ADMIN_P, route, {
            params,
            body: { requestId: requestId() },
          })
        ).code,
      ).toBe("invalid_state");
    }
    expect(
      (
        await call(e, ADMIN_P, "R13", {
          params,
          body: { requestId: requestId(), confirmSlug: slug },
        })
      ).code,
    ).toBe("invalid_state");
    expect(e.manageInstall.created).toHaveLength(0);
    expect(
      (
        await call(e, ADMIN_P, "R7", {
          params,
          body: { requestId: requestId(), reason: "test" },
        })
      ).status,
    ).toBe(202);
  });
  it("R7 suspend: ManageInstall with { jobId }, args.reason, job.accepted", async () => {
    const e = fakeEnv();
    const { id } = await seedInstall();
    const body = { requestId: requestId(), reason: "unpaid" };
    const r = await call(e, ADMIN_P, "R7", { params: { id }, body });
    expect(r.status).toBe(202);
    expect(r.body.job).toMatchObject({
      kind: "suspend",
      installId: id,
      args: { reason: "unpaid" },
      steps: [...JOB_STEPS.suspend],
    });
    expect(r.body.install.activeJobId).toBe(r.body.job.id);
    expect(e.manageInstall.created).toEqual([
      { id: r.body.job.id, params: { jobId: r.body.job.id } },
    ]);
  });

  it("an unknown install is 404", async () => {
    const e = fakeEnv();
    const r = await call(e, ADMIN_P, "R7", {
      params: { id: "izzzzzzzzzzz" },
      body: { requestId: requestId(), reason: "x" },
    });
    expect(r.code).toBe("not_found");
  });

  it("job_in_progress (with details.jobId) is checked before invalid_state", async () => {
    const e = fakeEnv();
    const { id } = await seedInstall({ state: "deleting" });
    await db
      .prepare(
        "UPDATE install_lifecycle SET deleted_at = ?, purge_at = ? WHERE install_id = ?",
      )
      .bind(NOW, NOW + DAY, id)
      .run();
    const running = await seedJob(id, { kind: "delete", status: "running" });
    const r = await call(e, ADMIN_P, "R7", {
      params: { id },
      body: { requestId: requestId(), reason: "x" },
    });
    expect(r.code).toBe("job_in_progress");
    expect(r.details).toEqual({ jobId: running });
    await db
      .prepare("UPDATE jobs SET status = 'done' WHERE id = ?")
      .bind(running)
      .run();
    expect(
      (
        await call(e, ADMIN_P, "R7", {
          params: { id },
          body: { requestId: requestId(), reason: "x" },
        })
      ).code,
    ).toBe("invalid_state");
  });

  it("a refusal writes job.refused with the code", async () => {
    const e = fakeEnv();
    const { id } = await seedInstall();
    const body = { requestId: requestId() };
    expect((await call(e, ADMIN_P, "R8", { params: { id }, body })).code).toBe(
      "invalid_state",
    );
    expect(await auditRows(body.requestId)).toEqual([
      expect.objectContaining({
        action: "job.refused",
        outcome: "refused",
        code: "invalid_state",
        install_id: id,
      }),
    ]);
  });

  it("a schema refusal writes job.refused too, with only well-formed ids", async () => {
    const e = fakeEnv();
    const { id } = await seedInstall();
    const body = { requestId: requestId(), reason: 5 };
    expect((await call(e, ADMIN_P, "R7", { params: { id }, body })).code).toBe(
      "invalid_input",
    );
    expect(await auditRows(body.requestId)).toEqual([
      expect.objectContaining({
        action: "job.refused",
        code: "invalid_input",
        install_id: id,
      }),
    ]);
    const bad = { requestId: requestId(), reason: "x" };
    await call(e, ADMIN_P, "R7", { params: { id: "../x" }, body: bad });
    expect(await auditRows(bad.requestId)).toEqual([
      expect.objectContaining({ code: "invalid_input", install_id: null }),
    ]);
  });

  it("R9 delete: confirmSlug must match (400 confirm_mismatch, no job)", async () => {
    const e = fakeEnv();
    const { id, slug } = await seedInstall();
    const bad = await call(e, ADMIN_P, "R9", {
      params: { id },
      body: { requestId: requestId(), confirmSlug: `${slug}x` },
    });
    expect(bad.code).toBe("confirm_mismatch");
    expect(e.manageInstall.created).toEqual([]);
    const ok = await call(e, ADMIN_P, "R9", {
      params: { id },
      body: { requestId: requestId(), confirmSlug: slug },
    });
    expect(ok.body.job.kind).toBe("delete");
  });

  it("R9 by a user: own only (else 404), refused while suspended", async () => {
    const e = fakeEnv();
    const mine = await seedInstall({ source: "self-serve", ownerSub: "u1" });
    const theirs = await seedInstall({ source: "self-serve", ownerSub: "u2" });
    const del = (i: { id: string; slug: string }) =>
      call(e, userP("u1"), "R9", {
        params: { id: i.id },
        body: { requestId: requestId(), confirmSlug: i.slug },
      });
    expect((await del(theirs)).code).toBe("not_found");
    await db
      .prepare(
        "UPDATE install_lifecycle SET suspended_at = 1, suspend_reason = 'x' WHERE install_id = ?",
      )
      .bind(mine.id)
      .run();
    expect((await del(mine)).code).toBe("invalid_state");
  });

  it("OIDC reaches only rl- test installs (else 404)", async () => {
    const e = fakeEnv();
    const plain = await seedInstall({ slug: "rl-plain" });
    const test = await seedInstall({ slug: "rl-a", testHooks: true });
    const sus = (id: string) =>
      call(e, OIDC_P, "R7", {
        params: { id },
        body: { requestId: requestId(), reason: "x" },
      });
    expect((await sus(plain.id)).code).toBe("not_found");
    expect((await sus(test.id)).status).toBe(202);
  });

  it("R10 restore within grace; after purge_at or once a purge started: grace_expired", async () => {
    const e = fakeEnv();
    const restore = (id: string) =>
      call(e, ADMIN_P, "R10", {
        params: { id },
        body: { requestId: requestId() },
      });
    const grace = { deleted_at: NOW - DAY, purge_at: NOW + DAY };
    const a = await seedInstall({ state: "deleting", lifecycle: grace });
    expect((await restore(a.id)).body.job.kind).toBe("restore");
    const b = await seedInstall({
      state: "deleting",
      lifecycle: { deleted_at: NOW - 8 * DAY, purge_at: NOW - DAY },
    });
    expect((await restore(b.id)).code).toBe("grace_expired");
    const c = await seedInstall({ state: "deleting", lifecycle: grace });
    await seedJob(c.id, { kind: "purge", status: "failed", created_at: NOW });
    expect((await restore(c.id)).code).toBe("grace_expired");
  });

  it("R11 by a token on deleting: 403 forbidden with details.needs admin_session", async () => {
    const e = fakeEnv();
    const { id, slug } = await seedInstall({
      state: "deleting",
      lifecycle: { deleted_at: NOW, purge_at: NOW + DAY },
    });
    const r = await call(e, WRITE, "R11", {
      params: { id },
      body: { requestId: requestId(), confirmSlug: slug },
    });
    expect(r.code).toBe("forbidden");
    expect(r.details).toEqual({
      needs: "admin_session",
      url: `https://admin.hosted.test/installs/${id}`,
    });
  });

  it("R11 by a token: skipDirectoryRevoke forbidden; a failed create with no installs row is a discard", async () => {
    const e = fakeEnv();
    const f = await seedFailedCreate();
    expect(
      (
        await call(e, WRITE, "R11", {
          params: { id: f.id },
          body: {
            requestId: requestId(),
            confirmSlug: f.slug,
            skipDirectoryRevoke: { reason: "never_routed" },
          },
        })
      ).code,
    ).toBe("forbidden");
    const r = await call(e, WRITE, "R11", {
      params: { id: f.id },
      body: { requestId: requestId(), confirmSlug: f.slug },
    });
    expect(r.body.job.kind).toBe("discard");
    expect(r.body.job.steps).toEqual([...JOB_STEPS.discard]);
  });

  it("R11 by an admin on deleting needs authAt within 10 min (reauth_required)", async () => {
    const e = fakeEnv();
    const { id, slug } = await seedInstall({
      state: "deleting",
      lifecycle: { deleted_at: NOW, purge_at: NOW + DAY },
    });
    const purge = (authAt: number) =>
      call(e, { ...ADMIN_P, authAt }, "R11", {
        params: { id },
        body: { requestId: requestId(), confirmSlug: slug },
      });
    const old = await purge(NOW - 11 * MIN);
    expect(old.code).toBe("reauth_required");
    expect(old.details).toMatchObject({
      reauthUrl: expect.stringContaining("reauth=1"),
    });
    const fresh = await purge(NOW - 9 * MIN);
    expect(fresh.body.job.kind).toBe("purge");
  });

  it("R11 admin on a failed install with an installs row is a purge, skipDirectoryRevoke in args", async () => {
    const e = fakeEnv();
    const { id, slug } = await seedInstall({ state: "creating" });
    await seedJob(id, { status: "failed", error_code: "cf_error" });
    const r = await call(e, ADMIN_P, "R11", {
      params: { id },
      body: {
        requestId: requestId(),
        confirmSlug: slug,
        skipDirectoryRevoke: { reason: "never_routed" },
      },
    });
    expect(r.body.job).toMatchObject({
      kind: "purge",
      args: { skipDirectoryRevoke: "never_routed" },
    });
  });

  it("R5: nonAdditive reaches the job's args only when sent, and only as true (MIG-2)", async () => {
    const e = fakeEnv();
    const a = await seedInstall({ version: "1.41.2" });
    const up = await call(e, ADMIN_P, "R5", {
      params: { id: a.id },
      body: { requestId: requestId(), nonAdditive: true },
    });
    expect(up.body.job.args).toEqual({
      from: "1.41.2",
      to: "1.42.0",
      nonAdditive: true,
    });
    const b = await seedInstall({ version: "1.41.2" });
    expect(
      (
        await call(e, ADMIN_P, "R5", {
          params: { id: b.id },
          body: { requestId: requestId(), nonAdditive: false },
        })
      ).code,
    ).toBe("invalid_input");
  });

  it("R5: only an admin or red-line on a test install may send nonAdditive (MIG-2)", async () => {
    const e = fakeEnv();
    const send = async (p: Principal, testHooks = false) => {
      const { id } = await seedInstall({
        version: "1.41.2",
        slug: `rl-p-${requestId().slice(-8).toLowerCase()}`,
        testHooks,
      });
      return call(e, p, "R5", {
        params: { id },
        body: { requestId: requestId(), nonAdditive: true },
      });
    };
    const base = tokenP(["installs:write"]);
    const oauth: Principal = { ...base, tokenKind: "oauth" };
    const oat: Principal = { ...base, tokenKind: "oat" };
    const noKind: Principal = { ...base, tokenKind: undefined };
    const redline: Principal = { ...OIDC_P, oidcWorkflow: "redline" };
    expect((await send(ADMIN_P)).code).toBeUndefined();
    expect((await send(oauth)).code).toBeUndefined();
    expect((await send(oat)).code).toBe("forbidden");
    expect((await send(noKind)).code).toBe("forbidden");
    expect((await send(redline, true)).code).toBeUndefined();
    expect(
      (await send({ ...OIDC_P, oidcWorkflow: "test-admin" }, true)).code,
    ).toBe("forbidden");
    // Red-line's reach stops at test installs before this rule does.
    expect((await send(redline, false)).code).toBe("not_found");
    expect((await send({ ...OIDC_P, kind: "test-admin" }, true)).code).toBe(
      "forbidden",
    );
    const owned = await seedInstall({
      version: "1.41.2",
      source: "self-serve",
      ownerSub: "u1",
    });
    const asUser = await call(e, userP("u1"), "R5", {
      params: { id: owned.id },
      body: { requestId: requestId(), nonAdditive: true },
    });
    expect(asUser.code).toBe("forbidden");
  });

  describe("the default release is the platform's own (#1137)", () => {
    const at = (tag?: string) =>
      fakeEnv({ CF_VERSION_METADATA: tag === undefined ? undefined : { tag } });

    it("R5 with no version goes to the platform's release, not the newest", async () => {
      const e = at("v1.41.2");
      const { id } = await seedInstall({ version: "1.41.0" });
      const up = await call(e, ADMIN_P, "R5", {
        params: { id },
        body: { requestId: requestId() },
      });
      expect(up.body.job.args).toEqual({ from: "1.41.0", to: "1.41.2" });
    });

    it("an explicit version newer than the platform's is release_ahead_of_platform, with no job (#1176)", async () => {
      const e = at("v1.41.2");
      const { id } = await seedInstall({ version: "1.41.0" });
      const up = await call(e, ADMIN_P, "R5", {
        params: { id },
        body: { requestId: requestId(), version: "1.42.0" },
      });
      expect(up.status).toBe(409);
      expect(up.code).toBe("release_ahead_of_platform");
      const jobs = await db
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE install_id = ?")
        .bind(id)
        .first<{ n: number }>();
      expect(jobs?.n).toBe(0);
    });

    it("an explicit version at or below the platform's release still works (#1176)", async () => {
      const equal = await seedInstall({ version: "1.41.0" });
      const up = await call(at("v1.41.2"), ADMIN_P, "R5", {
        params: { id: equal.id },
        body: { requestId: requestId(), version: "1.41.2" },
      });
      expect(up.status).toBe(202);
      expect(up.body.job.args).toEqual({ from: "1.41.0", to: "1.41.2" });
      const below = await seedInstall({ version: "1.41.0" });
      const down = await call(at("v1.42.0"), ADMIN_P, "R5", {
        params: { id: below.id },
        body: { requestId: requestId(), version: "1.41.2" },
      });
      expect(down.status).toBe(202);
      expect(down.body.job.args).toEqual({ from: "1.41.0", to: "1.41.2" });
    });

    it("an explicit version with no stable platform tag fails closed (#1176)", async () => {
      for (const tag of [undefined, "", "main", "v1.42"]) {
        const { id } = await seedInstall({ version: "1.41.0" });
        const up = await call(at(tag), ADMIN_P, "R5", {
          params: { id },
          body: { requestId: requestId(), version: "1.41.2" },
        });
        expect(up.code, String(tag)).toBe("release_not_published");
      }
    });

    it("R4 with no version pins the platform's release on the signup", async () => {
      const e = at("v1.41.2");
      const r = await call(e, ADMIN_P, "R4", { body: leo({ slug: "pinned" }) });
      expect(r.status).toBe(202);
      const row = await db
        .prepare("SELECT version FROM signups WHERE slug = ?")
        .bind("pinned")
        .first<{ version: string | null }>();
      expect(row?.version).toBe("1.41.2");
    });

    it("R4 with an explicit version newer than the platform's is release_ahead_of_platform, with no signup; at or below it pins that version (#1176)", async () => {
      const ahead = await call(at("v1.41.2"), ADMIN_P, "R4", {
        body: leo({ slug: "ahead", version: "1.42.0" }),
      });
      expect(ahead.status).toBe(409);
      expect(ahead.code).toBe("release_ahead_of_platform");
      expect(
        await db
          .prepare("SELECT 1 AS x FROM signups WHERE slug = ?")
          .bind("ahead")
          .first(),
      ).toBeNull();
      for (const [tag, slug] of [
        ["v1.41.2", "equal"],
        ["v1.42.0", "below"],
      ] as const) {
        const r = await call(at(tag), ADMIN_P, "R4", {
          body: leo({ slug, version: "1.41.2" }),
        });
        expect(r.status, slug).toBe(202);
        const row = await db
          .prepare("SELECT version FROM signups WHERE slug = ?")
          .bind(slug)
          .first<{ version: string | null }>();
        expect(row?.version, slug).toBe("1.41.2");
      }
      const untagged = await call(at(undefined), ADMIN_P, "R4", {
        body: leo({ slug: "untagged", version: "1.41.2" }),
      });
      expect(untagged.code).toBe("release_not_published");
    });

    it("refuses a platform release that isn't installable, or lacks the variant", async () => {
      const PROVISIONER = fakeProvisionerRpc({
        releases: FAKE_RELEASES.map((r) =>
          r.version === "1.42.0" ? { ...r, installable: false } : r,
        ),
      });
      const e = fakeEnv({
        PROVISIONER,
        CF_VERSION_METADATA: { tag: "v1.42.0" },
      });
      const { id } = await seedInstall({ version: "1.41.0" });
      expect(
        (
          await call(e, ADMIN_P, "R5", {
            params: { id },
            body: { requestId: requestId() },
          })
        ).code,
      ).toBe("release_not_published");
      // 1.41.2 has no redline variant: a test install can't default to it.
      const t = at("v1.41.2");
      const rl = await seedInstall({
        version: "1.41.0",
        slug: "rl-p-variant",
        testHooks: true,
      });
      expect(
        (
          await call(t, ADMIN_P, "R5", {
            params: { id: rl.id },
            body: { requestId: requestId() },
          })
        ).code,
      ).toBe("release_not_published");
    });

    it("fails closed: no tag, a branch tag, or an unpublished one", async () => {
      for (const tag of [undefined, "", "main", "v1.42", "v9.9.9", "1.42.0"]) {
        const e = at(tag);
        const { id } = await seedInstall({ version: "1.41.0" });
        const up = await call(e, ADMIN_P, "R5", {
          params: { id },
          body: { requestId: requestId() },
        });
        expect(up.code, String(tag)).toBe("release_not_published");
        const r4 = await call(e, ADMIN_P, "R4", {
          body: leo({ slug: `n${requestId().slice(-6).toLowerCase()}` }),
        });
        expect(r4.code, String(tag)).toBe("release_not_published");
      }
    });
  });

  it("R5 upgrade: default latest installable; at or below current is downgrade_refused", async () => {
    const e = fakeEnv();
    const { id } = await seedInstall({ version: "1.41.2" });
    const up = await call(e, ADMIN_P, "R5", {
      params: { id },
      body: { requestId: requestId() },
    });
    expect(up.body.job.args).toEqual({ from: "1.41.2", to: "1.42.0" });
    const b = await seedInstall({ version: "1.42.0" });
    expect(
      (
        await call(e, ADMIN_P, "R5", {
          params: { id: b.id },
          body: { requestId: requestId(), version: "1.41.2" },
        })
      ).code,
    ).toBe("downgrade_refused");
    expect(
      (
        await call(e, ADMIN_P, "R5", {
          params: { id: b.id },
          body: { requestId: requestId(), version: "2.0.0" },
        })
      ).code,
    ).toBe("release_not_published");
  });

  it("a given version reads that version only, never the catalog (#1029)", async () => {
    const PROVISIONER = fakeProvisionerRpc();
    const e = fakeEnv({ PROVISIONER });
    const a = await seedInstall({ version: "1.41.2" });
    PROVISIONER.calls.length = 0;
    const up = await call(e, ADMIN_P, "R5", {
      params: { id: a.id },
      body: { requestId: requestId(), version: "1.42.0" },
    });
    expect(up.status).toBe(202);
    const r4 = await call(e, ADMIN_P, "R4", {
      body: leo({ version: "9.9.9" }),
    });
    expect(r4.code).toBe("release_not_published");
    expect(PROVISIONER.calls).toEqual([
      { method: "releases", arg: { version: "1.42.0" } },
      { method: "releases", arg: { version: "9.9.9" } },
    ]);
  });

  it("R5 and R4 accept a below-floor or revoked version alike; release_gate refuses it (3.5, P32)", async () => {
    // releases({ version }) lists it, not installable.
    const PROVISIONER = fakeProvisionerRpc();
    PROVISIONER.releases = async () => [
      {
        version: "1.42.0",
        publishedAt: 0,
        variants: ["release"],
        installable: false,
        latest: false,
      },
    ];
    const e = fakeEnv({ PROVISIONER });
    const a = await seedInstall({ version: "1.41.2" });
    const up = await call(e, ADMIN_P, "R5", {
      params: { id: a.id },
      body: { requestId: requestId(), version: "1.42.0" },
    });
    const cr = await call(e, ADMIN_P, "R4", {
      body: leo({ version: "1.42.0" }),
    });
    expect([up.status, cr.status]).toEqual([202, 202]);
    expect(up.body.job.args).toEqual({ from: "1.41.2", to: "1.42.0" });
    expect(cr.body.job.args).toEqual({ version: "1.42.0" });
  });

  it("R5 and R4 refuse a version the provisioner does not return alike", async () => {
    // The provisioner returns [] for a version with no verified record.
    const PROVISIONER = fakeProvisionerRpc();
    PROVISIONER.releases = async () => [];
    const e = fakeEnv({ PROVISIONER });
    const a = await seedInstall({ version: "1.41.2" });
    const up = await call(e, ADMIN_P, "R5", {
      params: { id: a.id },
      body: { requestId: requestId(), version: "1.42.0" },
    });
    const cr = await call(e, ADMIN_P, "R4", {
      body: leo({ version: "1.42.0" }),
    });
    expect([up.status, up.code]).toEqual([cr.status, cr.code]);
    expect(up.code).toBe("release_not_published");
  });

  it("R6 rollback goes to previous_version; none is invalid_state", async () => {
    const e = fakeEnv();
    const a = await seedInstall({
      version: "1.41.2",
      previousVersion: "1.40.0",
    });
    const r = await call(e, ADMIN_P, "R6", {
      params: { id: a.id },
      body: { requestId: requestId() },
    });
    expect(r.body.job.args).toEqual({ from: "1.41.2", to: "1.40.0" });
    const b = await seedInstall({ previousVersion: null });
    expect(
      (
        await call(e, ADMIN_P, "R6", {
          params: { id: b.id },
          body: { requestId: requestId() },
        })
      ).code,
    ).toBe("invalid_state");
  });

  it("R12 retry: failed creates only, on ProvisionInstall", async () => {
    const e = fakeEnv();
    const f = await seedFailedCreate();
    const r = await call(e, WRITE, "R12", {
      params: { id: f.id },
      body: { requestId: requestId() },
    });
    expect(r.body.job.kind).toBe("retry");
    expect(e.provisionInstall.created.map((c) => c.id)).toEqual([
      r.body.job.id,
    ]);
    expect(
      await row("SELECT signup_id FROM jobs WHERE id = ?", r.body.job.id),
    ).toEqual({ signup_id: f.jobId });
    const a = await seedInstall();
    expect(
      (
        await call(e, WRITE, "R12", {
          params: { id: a.id },
          body: { requestId: requestId() },
        })
      ).code,
    ).toBe("invalid_state");
  });

  it("R13 release-lease: force needs a live lease", async () => {
    const e = fakeEnv();
    const a = await seedInstall({ leaseUntil: NOW - 1 });
    const rl = (force?: boolean) =>
      call(e, ADMIN_P, "R13", {
        params: { id: a.id },
        body: { requestId: requestId(), confirmSlug: a.slug, force },
      });
    expect((await rl(true)).code).toBe("invalid_state");
    const ok = await rl();
    expect(ok.body.job).toMatchObject({ kind: "release_lease", args: {} });
  });
});

describe("R25 cancel and R26 redline-creds", () => {
  it.each(["migrate_to_shared", "migrate_to_dedicated"])(
    "does not terminate %s if drain wins the cancel race",
    async (action) => {
      const e = fakeEnv();
      const { id, slug } = await seedInstall();
      const target = await seedJob(id, {
        kind: "update",
        workflow: "manage_install",
        args: JSON.stringify({ action }),
      });
      const database = e.env.PLATFORM_DB;
      const batch = database.batch.bind(database);
      const terminate = vi.spyOn(e.manageInstall, "get");
      const spy = vi
        .spyOn(database, "batch")
        .mockImplementationOnce(async (statements) => {
          await database
            .prepare("UPDATE jobs SET status='running' WHERE id=?")
            .bind(target)
            .run();
          return batch(statements);
        });
      try {
        const response = await call(e, ADMIN_P, "R25", {
          params: { jobId: target },
          body: { requestId: requestId(), confirmSlug: slug },
        });
        expect(response.code).toBe("invalid_state");
        expect(await row("SELECT status FROM jobs WHERE id=?", target)).toEqual(
          { status: "running" },
        );
        expect(terminate).not.toHaveBeenCalled();
        expect(e.manageInstall.created).toHaveLength(0);
      } finally {
        spy.mockRestore();
        terminate.mockRestore();
      }
    },
  );
  it("R25: one batch fails the job canceled and inserts cleanup; then terminate", async () => {
    const e = fakeEnv();
    const { id, slug } = await seedInstall();
    const r1 = await call(e, ADMIN_P, "R7", {
      params: { id },
      body: { requestId: requestId(), reason: "x" },
    });
    const target = r1.body.job.id;
    expect(
      (
        await call(e, ADMIN_P, "R25", {
          params: { jobId: target },
          body: { requestId: requestId(), confirmSlug: "nope" },
        })
      ).code,
    ).toBe("confirm_mismatch");
    const body = { requestId: requestId(), confirmSlug: slug };
    const r = await call(e, ADMIN_P, "R25", {
      params: { jobId: target },
      body,
    });
    expect(r.status).toBe(202);
    expect(r.body.job).toMatchObject({
      kind: "cleanup",
      status: "queued",
      installId: id,
    });
    expect(
      await row(
        "SELECT status, error_code, finished_at FROM jobs WHERE id = ?",
        target,
      ),
    ).toEqual({ status: "failed", error_code: "canceled", finished_at: NOW });
    expect(
      await row("SELECT parent_job_id FROM jobs WHERE id = ?", r.body.job.id),
    ).toEqual({ parent_job_id: target });
    expect((await (await e.manageInstall.get(target)).status()).status).toBe(
      "terminated",
    );
    expect(e.manageInstall.created.map((c) => c.id)).toContain(r.body.job.id);
    expect((await auditRows(body.requestId)).map((a) => a.action)).toEqual([
      "job.canceled",
    ]);
    // Replay answers the same cleanup job.
    const again = await call(e, ADMIN_P, "R25", {
      params: { jobId: target },
      body,
    });
    expect(again.body.job.id).toBe(r.body.job.id);
  });

  it("R25 on a finished job is invalid_state; an unknown job is 404", async () => {
    const e = fakeEnv();
    const { id, slug } = await seedInstall();
    const done = await seedJob(id, { status: "done" });
    expect(
      (
        await call(e, ADMIN_P, "R25", {
          params: { jobId: done },
          body: { requestId: requestId(), confirmSlug: slug },
        })
      ).code,
    ).toBe("invalid_state");
    expect(
      (
        await call(e, ADMIN_P, "R25", {
          params: { jobId: jobId() },
          body: { requestId: requestId(), confirmSlug: slug },
        })
      ).code,
    ).toBe("not_found");
  });

  it("R26 mint: OIDC on its own active rl- test install; args from the helper", async () => {
    const e = fakeEnv();
    const t = await seedInstall({ slug: "rl-b", testHooks: true });
    const key = `${"A".repeat(42)}A`;
    const r = await call(e, OIDC_P, "R26", {
      params: { id: t.id },
      body: { requestId: requestId(), recipientKey: key },
    });
    expect(r.status).toBe(202);
    expect(r.body.job).toMatchObject({
      kind: "redline_creds",
      args: redlineCredsJobArgs({
        requestId: "x",
        revoke: false,
        recipientKey: key,
      }),
    });
    expect(r.body.job.args.revoke).toBe(false);
    expect(e.manageInstall.created).toHaveLength(1);
  });

  it("R26 revoke: accepted without recipientKey", async () => {
    const e = fakeEnv();
    const t = await seedInstall({ slug: "rl-b", testHooks: true });
    const r = await call(e, OIDC_P, "R26", {
      params: { id: t.id },
      body: { requestId: requestId(), revoke: true },
    });
    expect(r.status).toBe(202);
    expect(r.body.job).toMatchObject({
      kind: "redline_creds",
      args: { revoke: true },
    });
    expect(r.body.job.args).not.toHaveProperty("recipientKey");
  });

  it("R26: revoke with recipientKey, and unknown keys on either variant, are invalid_input", async () => {
    const e = fakeEnv();
    const t = await seedInstall({ slug: "rl-b", testHooks: true });
    const key = `${"A".repeat(42)}A`;
    for (const body of [
      { revoke: true, recipientKey: key },
      { recipientKey: key, extra: 1 },
      { revoke: false, recipientKey: key, extra: 1 },
      { revoke: true, extra: 1 },
    ]) {
      const r = await call(e, OIDC_P, "R26", {
        params: { id: t.id },
        body: { requestId: requestId(), ...body },
      });
      expect(r.code, JSON.stringify(body)).toBe("invalid_input");
    }
    expect(e.manageInstall.created).toHaveLength(0);
  });
});

describe("audit of authz refusals", () => {
  it("an authenticated authz refusal writes authz.refused with the route", async () => {
    const e = fakeEnv();
    const p = tokenP(["installs:read"], "01JD7Z9W5Q8X3N4M2K1H0G9F9Z");
    expect((await call(e, p, "R13", { params: {}, body: {} })).code).toBe(
      "forbidden",
    );
    const a = await row<Record<string, string>>(
      "SELECT action, code, detail FROM admin_audit WHERE token_id = ? ORDER BY id DESC",
      p.tokenId,
    );
    expect(a?.action).toBe("authz.refused");
    expect(a?.code).toBe("forbidden");
    expect(JSON.parse(a?.detail ?? "{}")).toMatchObject({ route: "R13" });
  });
});

describe("review round 1", () => {
  const EMAIL = /[^\s@"]+@[^\s@"]+\.[^\s@"]+/;

  it("an explicit version needs only presence in GET /releases (3.5); floor and variant are release_gate's", async () => {
    const PROVISIONER = fakeProvisionerRpc({
      releases: [
        {
          version: "1.42.0",
          publishedAt: 2,
          variants: ["release", "redline"],
          installable: true,
          latest: true,
        },
        {
          version: "1.41.2",
          publishedAt: 1,
          variants: ["release"],
          installable: true,
          latest: false,
        },
        {
          version: "1.30.0",
          publishedAt: 0,
          variants: ["release"],
          installable: false,
          latest: false,
        },
      ],
    });
    const e = fakeEnv({ PROVISIONER });
    const below = await call(e, ADMIN_P, "R4", {
      body: leo({ version: "1.30.0" }),
    });
    expect(below.status).toBe(202);
    expect(below.body.job.args).toEqual({ version: "1.30.0" });
    const oidc = await call(e, OIDC_P, "R4", {
      body: {
        requestId: requestId(),
        slug: "rl-v1",
        ownerEmail: "a@oa-redline-a.fyi",
        tier: "team",
        auth: { providers: ["email"], domains: [] },
        testHooks: true,
        version: "1.41.2",
      },
    });
    expect(oidc.status).toBe(202);
    expect(
      (await call(e, ADMIN_P, "R4", { body: leo({ version: "9.9.9" }) })).code,
    ).toBe("release_not_published");
  });

  it("job actors are never an email: admin and user creates, R14, R15 and R27", async () => {
    const e = fakeEnv({ SIGNUPS_ENABLED: "true" });
    const a = await call(e, ADMIN_P, "R4", { body: leo() });
    const u = await call(
      e,
      { ...userP("u7"), hd: "acme.test" } as never,
      "R4",
      {
        body: { requestId: requestId(), slug: "acme7", turnstile: "tok" },
      },
    );
    expect(a.body.job.actor.label).toBe("admin");
    expect(u.body.job.actor.label).toBe("user");
    const labels = await db
      .prepare("SELECT actor_label FROM jobs")
      .all<{ actor_label: string }>();
    for (const r of labels.results) expect(r.actor_label).not.toMatch(EMAIL);
    const w = await call(e, ADMIN_P, "R27");
    expect(JSON.stringify(w.body.jobs.recent)).not.toMatch(EMAIL);
    const j = await call(e, ADMIN_P, "R14", {
      params: { id: a.body.job.installId },
    });
    expect(JSON.stringify(j.body)).not.toMatch(EMAIL);
  });

  it("a lifecycle replay while its own job is queued is 202 replay, not job_in_progress", async () => {
    const e = fakeEnv();
    const { id } = await seedInstall();
    const body = { requestId: requestId(), reason: "unpaid" };
    const a = await call(e, ADMIN_P, "R7", { params: { id }, body });
    const b = await call(e, ADMIN_P, "R7", { params: { id }, body });
    expect(b.status).toBe(202);
    expect(b.headers["oa-idempotent-replay"]).toBe("1");
    expect(b.body.job.id).toBe(a.body.job.id);
    expect(e.manageInstall.created).toHaveLength(1);
  });

  it("R11 policy (token on deleting, admin reauth) comes before job_in_progress (4.2)", async () => {
    const e = fakeEnv();
    const { id, slug } = await seedInstall({
      state: "deleting",
      lifecycle: { deleted_at: NOW, purge_at: NOW + DAY },
    });
    await seedJob(id, { kind: "delete", status: "running" });
    const body = () => ({ requestId: requestId(), confirmSlug: slug });
    expect(
      (await call(e, WRITE, "R11", { params: { id }, body: body() })).code,
    ).toBe("forbidden");
    expect(
      (
        await call(e, { ...ADMIN_P, authAt: NOW - 11 * MIN }, "R11", {
          params: { id },
          body: body(),
        })
      ).code,
    ).toBe("reauth_required");
    expect(
      (
        await call(e, { ...ADMIN_P, authAt: NOW }, "R11", {
          params: { id },
          body: body(),
        })
      ).code,
    ).toBe("job_in_progress");
  });

  it("R12 retry points signups.job_id at the retry and holds the slug again", async () => {
    const e = fakeEnv();
    const f = await seedFailedCreate();
    const r = await call(e, WRITE, "R12", {
      params: { id: f.id },
      body: { requestId: requestId() },
    });
    expect(r.status).toBe(202);
    expect(
      await row(
        "SELECT job_id, status FROM signups WHERE signup_id = ?",
        f.jobId,
      ),
    ).toEqual({ job_id: r.body.job.id, status: "queued" });
    // The slug is live again: a new create cannot take it.
    expect(
      (await call(e, ADMIN_P, "R4", { body: leo({ slug: f.slug }) })).code,
    ).toBe("slug_taken");
  });

  it("R12 retry: slug_taken once another create holds the slug; signup_limit once the account is claimed", async () => {
    const e = fakeEnv();
    const f = await seedFailedCreate();
    expect(
      (await call(e, ADMIN_P, "R4", { body: leo({ slug: f.slug }) })).status,
    ).toBe(202);
    const r = await call(e, WRITE, "R12", {
      params: { id: f.id },
      body: { requestId: requestId() },
    });
    expect(r.code).toBe("slug_taken");
    expect(e.provisionInstall.created).toHaveLength(1);

    const s = await seedFailedCreate({ ownerSub: "u8" });
    await insert("signup_accounts", {
      owner_sub: "u8",
      signup_id: f.jobId,
      created_at: 1,
    });
    expect(
      (
        await call(e, ADMIN_P, "R12", {
          params: { id: s.id },
          body: { requestId: requestId() },
        })
      ).code,
    ).toBe("signup_limit");
  });

  it("R12 retry of a self-serve create re-claims its freed account", async () => {
    const e = fakeEnv();
    const s = await seedFailedCreate({ ownerSub: "u9" });
    await insert("signup_accounts", {
      owner_sub: "u9",
      signup_id: s.jobId,
      created_at: 1,
      freed_at: 2,
    });
    const r = await call(e, ADMIN_P, "R12", {
      params: { id: s.id },
      body: { requestId: requestId() },
    });
    expect(r.status).toBe(202);
    expect(
      await row(
        "SELECT signup_id, freed_at FROM signup_accounts WHERE owner_sub = 'u9'",
      ),
    ).toEqual({ signup_id: s.jobId, freed_at: null });
  });
});
