import { TEST_MEMBER } from "@oa/provisioning-contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ADVANCE_RETAINED_VERSION } from "../../scheduler/src/provapi/fixture-credentials.js";
import { REDLINE_OWNER } from "../../scheduler/src/provapi/fixture-expiry.js";
import {
  BUS_TEST_SUSPENSION,
  generatedRole,
  pendingId,
  REHEARSED,
  STAGING_APP,
  STAGING_CONTENT,
  spec,
} from "../../scheduler/src/provapi/fixture-registry.js";
import { reconcileFixtures } from "../../scheduler/src/provapi/fixture-roles.js";
import { fixtureRoute } from "../src/routes/staging-fixtures.js";
import { call, HTTP } from "./call.js";
import {
  ctx,
  db,
  fakeEnv,
  insert,
  OIDC_P,
  requestId,
  resetDb,
  seedInstall,
  seedJob,
} from "./fakes.js";

const target = "1.42.0";
const principal = {
  ...OIDC_P,
  oidcWorkflow: "redline" as const,
  fixtureRun: "123",
};
const member = {
  ...principal,
  oidcWorkflow: "test-member" as const,
  actorKey: principal.actorKey + TEST_MEMBER.actorSuffix,
};
const body = { action: "prepare", target, suite: "nightly" };
const host = async (id: string, slug: string) =>
  db
    .prepare("UPDATE installs SET app_host=?,content_host=? WHERE id=?")
    .bind(slug + "." + STAGING_APP, slug + "." + STAGING_CONTENT, id)
    .run();
const mark = (key: string) =>
  insert("platform_state", { key, value: 1234, updated_at: 1234 });
const seed = async () => {
  const canary = await seedInstall({ slug: "canary" });
  await host(canary.id, canary.slug);
  await mark("platform_verified:" + target);
  const e = fakeEnv({ APP_DOMAIN: STAGING_APP });
  return { e, a: { env: e.env, principal, ctx: ctx(), surface: HTTP } };
};
beforeEach(async () => {
  await resetDb();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 503 })),
  );
});
afterEach(() => vi.unstubAllGlobals());

it("requires staging, a verified release, the pinned redline workflow and its signed run", async () => {
  const { a } = await seed();
  expect(await fixtureRoute(a, body)).toEqual({ status: "observe" });
  expect(await fixtureRoute(a, { ...body, target: "1.41.2" })).toEqual({
    status: "blocked",
  });
  await expect(
    fixtureRoute({ ...a, env: { ...a.env, OA_ENV: "prod" } }, body),
  ).rejects.toMatchObject({ code: "forbidden" });
  for (const p of [member, OIDC_P, { ...principal, fixtureRun: undefined }]) {
    await expect(
      fixtureRoute({ ...a, principal: p }, body),
    ).rejects.toMatchObject({ code: "forbidden" });
  }
  await expect(
    fixtureRoute(a, { ...body, installId: "bad" }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  expect(fetch).not.toHaveBeenCalled();
});
it("reserves one equivalent replacement in the create batch and resumes a lost start without a duplicate", async () => {
  const { e, a } = await seed();
  await mark(REHEARSED);
  const role = "rl-b";
  const prev = await seedInstall({
    slug: role,
    testHooks: true,
    lifecycle: { tier: "business" },
    vars: {
      TIER: "business",
      AUTH_DOMAINS: spec(role).tenant,
      AUTH_PROVIDERS: "google,email",
      TEST_DOMAIN: spec(role).testDomain,
    },
  });
  await host(prev.id, role);
  await insert("hosted_audit", {
    install_id: prev.id,
    at: 1,
    action: "create.active",
  });
  expect((await fixtureRoute(a, body)).status).toBe("pending");
  await db
    .prepare(
      "UPDATE staging_fixtures SET repair='replace',migration_held=1 WHERE install_id=?",
    )
    .bind(prev.id)
    .run();
  expect((await fixtureRoute(a, body)).status).toBe("pending");
  expect((await fixtureRoute(a, body)).status).toBe("pending");
  const fresh = (
    await db
      .prepare(`SELECT f.role_state,f.replaces_id,f.install_id,f.generation,
    f.slug,f.created_by,s.test_hooks,s.version,s.vars,j.actor_kind,j.status FROM staging_fixtures f
    JOIN signups s ON s.signup_id=f.signup_id JOIN jobs j ON j.id=f.signup_id WHERE f.generation=2`)
      .all()
  ).results;
  expect(fresh).toHaveLength(1);
  expect(fresh[0]).toMatchObject({
    slug: "rl-b-g2",
    role_state: "preparing",
    replaces_id: prev.id,
    created_by: principal.actorKey,
    actor_kind: "oidc",
    test_hooks: 1,
    status: "queued",
    version: target,
  });
  expect(JSON.parse(String(fresh[0].vars))).toMatchObject({
    TIER: "business",
    AUTH_DOMAINS: spec(role).tenant,
    AUTH_PROVIDERS: "google,email",
  });
  expect(await generatedRole(db, String(fresh[0].install_id), "rl-b-g2")).toBe(
    role,
  );
  expect(await generatedRole(db, prev.id, "rl-b-g2")).toBeNull();
  const direct = await call(e, principal, "R4", {
    body: {
      requestId: requestId(),
      slug: "rl-busa-g2",
      auth: { providers: ["email"], domains: [] },
      testHooks: true,
      tier: "team",
      ownerEmail: "redline-owner@oa-redline-a.fyi",
    },
  });
  expect(direct.code).toBe("slug_reserved");

  // A crash before allocation leaves a failed reservation. Retry only with
  // a new identity, never promote or discard the old generation here.
  const failCreate = async () => {
    await db
      .prepare(
        "UPDATE jobs SET status='failed' WHERE kind='create' AND status='queued'",
      )
      .run();
    await db
      .prepare("UPDATE signups SET status='failed' WHERE status='queued'")
      .run();
  };
  await failCreate();
  await fixtureRoute(a, body);
  await fixtureRoute(a, body);
  const generations = () =>
    db
      .prepare(
        "SELECT slug,role_state FROM staging_fixtures WHERE role='rl-b' ORDER BY generation",
      )
      .all();
  expect((await generations()).results).toEqual([
    { slug: role, role_state: "retained" },
    { slug: "rl-b-g2", role_state: "retiring" },
    { slug: "rl-b-g3", role_state: "preparing" },
  ]);
  await failCreate();
  await fixtureRoute(a, body);
  await fixtureRoute(a, body);
  expect((await generations()).results.map((r) => r.role_state)).toEqual([
    "retained",
    "retiring",
    "retiring",
  ]);
});
it.each([false, true])(
  "restores only a stranded #1954 suspension after its test lease and any holds end (isolated %s)",
  async (isolated) => {
    const { caller, start } = await runEnvironment();
    const a = isolated
      ? caller
      : { ...caller, env: { ...caller.env, REDLINE_SHARED_RUNS: "0" } };
    if (isolated)
      await insert("staging_fixture_coverage", {
        tag: target,
        suite: "nightly",
        state: "passed",
        revision: 7,
        run_id: "123-1",
        updated_at: 1,
      });
    const role = "rl-busb";
    const vars = {
      TIER: "team",
      TEST_DOMAIN: spec(role).testDomain,
      AUTH_PROVIDERS: "email",
    };
    const bus = await seedInstall({
      slug: role,
      testHooks: true,
      vars,
      lifecycle: { suspended_at: 10, suspend_reason: BUS_TEST_SUSPENSION },
    });
    await host(bus.id, bus.slug);
    const create = await seedJob(bus.id, { status: "done" });
    await db
      .prepare("UPDATE jobs SET signup_id=id WHERE id=?")
      .bind(create)
      .run();
    await insert("signups", {
      signup_id: create,
      job_id: create,
      install_id: bus.id,
      source: "admin",
      slug: role,
      vars: JSON.stringify(vars),
      status: "ready",
      test_hooks: 1,
      topology: "dedicated",
      created_at: 1,
      updated_at: 1,
    });
    const suspend = await seedJob(bus.id, {
      kind: "suspend",
      status: "done",
      actor_key: a.principal.actorKey,
      actor_kind: "admin",
      request_id: "rl1234-1-busb-suspend",
      args: JSON.stringify({ reason: BUS_TEST_SUSPENSION }),
      created_at: 9,
      updated_at: 11,
    });
    const resumes = async () => {
      await fixtureRoute(a, body);
      return (
        await db
          .prepare("SELECT request_id FROM jobs WHERE kind='resume'")
          .all()
      ).results;
    };
    expect(await resumes()).toEqual([]);
    await db
      .prepare("UPDATE jobs SET actor_kind='oidc' WHERE id=?")
      .bind(suspend)
      .run();
    await db
      .prepare("UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?")
      .bind(bus.id)
      .run();
    expect(await resumes()).toEqual([]);
    await db
      .prepare("UPDATE staging_fixtures SET operator_hold=0 WHERE install_id=?")
      .bind(bus.id)
      .run();
    await insert("staging_fixture_leases", {
      lease_id: "held",
      install_id: bus.id,
      generation: 1,
      run_id: "1234",
      purpose: "nightly",
      created_at: 1,
      expires_at: Date.now() + 60_000,
    });
    expect(await resumes()).toEqual([]);
    await db
      .prepare(
        "UPDATE staging_fixture_leases SET released_at=12 WHERE lease_id='held'",
      )
      .run();
    expect(await resumes()).toEqual([
      { request_id: "fixture-resume-" + suspend },
    ]);
    expect(await resumes()).toHaveLength(1);
    expect(start).not.toHaveBeenCalled();
  },
);
it("test-member loses list, detail, upgrade, credentials, replay and sealed job reach on its predecessor", async () => {
  const { e } = await seed();
  await mark(REHEARSED);
  const old = await seedInstall({ slug: "rl-agents", testHooks: true });
  const fresh = await seedInstall({ slug: "rl-agents-g2", testHooks: true });
  await host(fresh.id, fresh.slug);
  const stale = await seedJob(old.id, {
    kind: "redline_creds",
    actor_kind: "oidc",
    actor_key: member.actorKey,
    status: "done",
    sealed: "never-return",
  });
  await insert("staging_fixtures", {
    install_id: fresh.id,
    signup_id: "signup",
    slug: fresh.slug,
    created_by: principal.actorKey,
    purpose: "redline",
    generation: 2,
    topology: "dedicated",
    provenance: "create",
    role: "rl-agents",
    role_state: "retained",
    environment: "staging",
    lease_id: "initial",
    expires_at: 0,
    created_at: 1,
    updated_at: 1,
    replaces_id: old.id,
  });
  await insert("staging_fixture_sets", {
    environment: "staging",
    target,
    revision: 2,
    updated_at: 1,
    bindings: JSON.stringify({
      "rl-agents": { installId: fresh.id, slug: fresh.slug, generation: 2 },
    }),
  });
  const listed = await call(e, member, "R2", { query: { q: "rl-agents" } });
  expect(listed.body.items.map((i: { id: string }) => i.id)).toEqual([
    fresh.id,
  ]);
  expect((await call(e, member, "R3", { params: { id: old.id } })).code).toBe(
    "not_found",
  );
  expect(
    (
      await call(e, member, "R5", {
        params: { id: old.id },
        body: { version: target, requestId: requestId() },
      })
    ).code,
  ).toBe("not_found");
  expect(
    (
      await call(e, member, "R26", {
        params: { id: old.id },
        body: { revoke: true, requestId: requestId() },
      })
    ).code,
  ).toBe("not_found");
  expect(
    (await call(e, member, "R15", { params: { jobId: stale } })).code,
  ).toBe("not_found");
  expect(
    await db
      .prepare("SELECT sealed FROM jobs WHERE id=?")
      .bind(stale)
      .first("sealed"),
  ).toBe("never-return");
  const mint = () =>
    call(e, member, "R26", {
      params: { id: fresh.id },
      body: { requestId: requestId(), recipientKey: "A".repeat(43) },
    });
  expect((await mint()).code).toBe("invalid_state");
  expect(
    await db.prepare("SELECT 1 FROM staging_fixture_leases").first(),
  ).toBeNull();
  await db
    .prepare("UPDATE installs SET version=? WHERE id=?")
    .bind(target, fresh.id)
    .run();
  await db
    .prepare(`UPDATE staging_fixtures SET verified_version=?1, verified_at=?2,
    verified_row_version=(SELECT row_version FROM installs WHERE id=?3) WHERE install_id=?3`)
    .bind(target, Date.now(), fresh.id)
    .run();
  expect((await mint()).status).toBe(202);
  expect(
    await db
      .prepare(
        "SELECT install_id,generation,purpose FROM staging_fixture_leases",
      )
      .first(),
  ).toEqual({ install_id: fresh.id, generation: 2, purpose: "member" });
});
it("R15 returns only a validated typed intermediate, independent of job text", async () => {
  const { e } = await seed();
  const old = await seedInstall({ slug: "rl-b", testHooks: true });
  for (const [code, step] of [
    ["do_step_required", "0.372.3"],
    ["do_step_required", null],
    ["do_step_required", "0.372.3\n"],
    ["migration_held", "0.372.3"],
  ]) {
    const jobId = await seedJob(old.id, {
      kind: "upgrade",
      workflow: "manage_install",
      actor_kind: "oidc",
      actor_key: principal.actorKey,
      status: "failed",
      error_code: code,
      error_message: "upgrade to 0.111.1",
      intermediate_version: step,
    });
    const result = await call(e, principal, "R15", { params: { jobId } });
    expect(result.status).toBe(200);
    const error = (result.body as { error: { intermediateVersion?: string } })
      .error;
    expect(error.intermediateVersion).toBe(
      code === "do_step_required" && step === "0.372.3" ? step : undefined,
    );
  }
});

it("R26 requires the signed attempt even on replay and refuses released runs", async () => {
  const { e } = await seed();
  const slug = "rl-n-a-123-2";
  const { id } = await seedInstall({ slug, testHooks: true });
  const signup = await seedJob(id, { status: "done" });
  await db
    .prepare("UPDATE installs SET topology='shared',inputs_hash=? WHERE id=?")
    .bind(signup, id)
    .run();
  const actorKey = "oidc:1444667242";
  const p = { ...principal, actorKey, fixtureAttempt: "2" };
  const surface = {
    kind: "http" as const,
    client: {
      ip: "192.0.2.1",
      host: "api." + STAGING_APP,
      origin: "https://api." + STAGING_APP,
    },
  };
  await insert("staging_fixtures", {
    install_id: id,
    signup_id: signup,
    slug,
    created_by: actorKey,
    purpose: "run",
    generation: 1,
    topology: "shared",
    provenance: "create",
    role_state: "disposable",
    environment: "staging",
    lease_id: "create-" + signup,
    run_id: "123-2",
    expires_at: Date.now() + 60000,
    created_at: 1,
    updated_at: 1,
  });
  const issue = (fixtureAttempt: string) =>
    call(
      e,
      { ...p, fixtureAttempt },
      "R26",
      {
        params: { id },
        body: { requestId: "attempt-credentials-1", revoke: true },
      },
      surface,
    );
  expect((await issue("1")).code).toBe("forbidden");
  const accepted = await issue("2");
  expect(accepted.status).toBe(202);
  expect(
    await db
      .prepare("SELECT signup_id FROM jobs WHERE id=?")
      .bind(accepted.body.job.id)
      .first(),
  ).toEqual({ signup_id: signup });
  expect((await issue("1")).code).toBe("forbidden");
  expect((await issue("2")).status).toBe(202);
  const jobId = accepted.body.job.id;
  const deliver = async (fixtureAttempt: string) =>
    (
      await call(
        e,
        { ...p, fixtureAttempt },
        "R15",
        { params: { jobId } },
        surface,
      )
    ).body.sealed;
  const seal = () =>
    db.prepare("UPDATE jobs SET sealed='blob' WHERE id=?").bind(jobId).run();
  const stored = () =>
    db
      .prepare("SELECT sealed FROM jobs WHERE id=?")
      .bind(jobId)
      .first("sealed");
  await seal();
  expect(await deliver("1")).toBeFalsy();
  expect(await stored()).toBe("blob");
  expect(await deliver("2")).toBe("blob");
  expect(await stored()).toBeNull();
  await seal();
  await db
    .prepare("UPDATE staging_fixtures SET expires_at=1 WHERE install_id=?")
    .bind(id)
    .run();
  expect(await deliver("2")).toBeFalsy();
  expect(await stored()).toBe("blob");
  await db
    .prepare("UPDATE staging_fixtures SET expires_at=? WHERE install_id=?")
    .bind(Date.now() + 60000, id)
    .run();
  await db
    .prepare(
      "UPDATE staging_fixtures SET lease_id='released-'||signup_id WHERE install_id=?",
    )
    .bind(id)
    .run();
  expect((await issue("2")).code).toBe("forbidden");
  expect(await deliver("2")).toBeFalsy();
  expect(await stored()).toBe("blob");
  expect(e.manageInstall.created).toHaveLength(1);
});

async function runEnvironment(rehearsed = true) {
  const { a, e } = await seed();
  if (rehearsed) await mark(REHEARSED);
  await insert("staging_fixture_sets", {
    environment: "staging",
    target,
    revision: 7,
    bindings: "{}",
    updated_at: 1,
  });
  // Simulate the shared provisioner's atomic activation. All admission rows,
  // role bindings, leases and coverage use the real API and local D1.
  const start = vi.fn(async (id: string) => {
    const rec = await db
      .prepare("SELECT install_id,slug FROM staging_fixtures WHERE signup_id=?")
      .bind(id)
      .first<{ install_id: string; slug: string }>();
    if (!rec) throw new Error("no run");
    await db.batch([
      db
        .prepare(`INSERT INTO installs(id,slug,app_host,content_host,owner_email,rl_ns,inputs_hash,version,test_hooks,state,vars,topology,created_at,updated_at)
       SELECT ?1,s.slug,?2,?3,x.owner_email,(SELECT min(0,min(rl_ns))-8 FROM installs),s.signup_id,s.version,s.test_hooks,'active',s.vars,s.topology,1,1
       FROM signups s JOIN signup_secret x ON s.signup_id=x.signup_id WHERE s.signup_id=?4`)
        .bind(
          rec.install_id,
          rec.slug + "." + STAGING_APP,
          rec.slug + "." + STAGING_CONTENT,
          id,
        ),
      db
        .prepare(
          "INSERT INTO shared_workspaces(install_id,sealed) VALUES (?,'test')",
        )
        .bind(rec.install_id),
      db
        .prepare(
          "UPDATE install_lifecycle SET serving_mode='serving',health='ok' WHERE install_id=?",
        )
        .bind(rec.install_id),
      db
        .prepare(
          "UPDATE signups SET status='ready',install_id=? WHERE signup_id=?",
        )
        .bind(rec.install_id, id),
      db.prepare("UPDATE jobs SET status='done' WHERE id=?").bind(id),
    ]);
  });
  const principal = {
    ...a.principal,
    actorKey: "oidc:1444667242",
    fixtureAttempt: "1",
  };
  const surface = {
    kind: "http" as const,
    client: {
      ip: "192.0.2.1",
      host: "api." + STAGING_APP,
      origin: "https://api." + STAGING_APP,
    },
  };
  const caller = {
    ...a,
    surface,
    principal,
    env: {
      ...a.env,
      REDLINE_SHARED_RUNS: "1",
      SHARED_SIGNUPS: { start },
      REDLINE_TASKS: { version: async () => target },
    },
  };
  const go = (
    action: string,
    fixtureAttempt = "1",
    extra: Record<string, unknown> = {},
  ) =>
    fixtureRoute(
      { ...caller, principal: { ...principal, fixtureAttempt } },
      { action, target, suite: "candidate", ...extra },
    );
  return { go, caller, start, e };
}

it("admits a signed shared candidate when dedicated hosting is disabled", async () => {
  const { caller } = await runEnvironment();
  const result = await fixtureRoute(
    { ...caller, env: { ...caller.env, SHARED_ONLY: "1" } },
    { action: "acquire", target, suite: "candidate" },
  );
  expect(result).toMatchObject({
    status: "ready",
    attempt: "123-1",
    bindings: { "rl-a": { topology: "shared", slug: "rl-n-a-123-1" } },
  });
});

it("creates one isolated attempt without a retained pair, rejects foreign finish and releases only its own run", async () => {
  const { go, caller, start } = await runEnvironment();
  expect(await go("prepare")).toMatchObject({ status: "ready", revision: 7 });
  expect(await go("prepare")).toMatchObject({ status: "ready" });
  const leased = await go("acquire");
  expect(leased).toMatchObject({
    status: "ready",
    attempt: "123-1",
    bindings: {
      "rl-a": {
        slug: "rl-n-a-123-1",
        generation: 1,
        topology: "shared",
        testDomain: spec("rl-a").testDomain,
      },
    },
  });
  expect(start).toHaveBeenCalledTimes(1);
  expect(
    (
      await fixtureRoute(
        {
          ...caller,
          principal: {
            ...caller.principal,
            fixtureRun: "124",
            fixtureAttempt: "1",
          },
        },
        { action: "finish", target, suite: "candidate", passed: true },
      )
    ).status,
  ).toBe("blocked");
  expect(
    await db
      .prepare("SELECT state,run_id FROM staging_fixture_coverage")
      .first(),
  ).toEqual({ state: "running", run_id: "123-1" });
  expect((await go("finish", "1", { passed: true })).status).toBe("passed");
  expect(
    await db
      .prepare(
        "SELECT lease_id='released-'||signup_id AS released FROM staging_fixtures",
      )
      .first(),
  ).toEqual({ released: 1 });
  expect(
    await db.prepare("SELECT bindings FROM staging_fixture_sets").first(),
  ).toEqual({ bindings: "{}" });
});

// The held singleton must survive a gate run byte for byte.
const heldRow = (id: string) =>
  db
    .prepare(`SELECT i.version,i.state,i.row_version,l.serving_mode,
      (SELECT count(*) FROM staging_fixtures WHERE install_id=i.id) AS enrolled,
      (SELECT count(*) FROM jobs WHERE install_id=i.id) AS jobs
      FROM installs i JOIN install_lifecycle l ON l.install_id=i.id WHERE i.id=?`)
    .bind(id)
    .first();

it("gates a release on its own workspace before any rehearsal, and never reads or writes the held rl-a", async () => {
  const { go, start } = await runEnvironment(false);
  await db.prepare("DELETE FROM staging_fixture_sets").run();
  const held = await seedInstall({
    slug: "rl-a",
    testHooks: true,
    version: "1.41.0",
  });
  await host(held.id, "rl-a");
  const before = await heldRow(held.id);
  expect(await go("prepare")).toMatchObject({ status: "ready", revision: 0 });
  const leased = await go("acquire", "1", { revision: 0 });
  expect(leased).toMatchObject({
    status: "ready",
    attempt: "123-1",
    bindings: { "rl-a": { slug: "rl-n-a-123-1", topology: "shared" } },
  });
  expect(leased.bindings?.["rl-a"]?.installId).not.toBe(held.id);
  expect(start).toHaveBeenCalledTimes(1);
  expect((await go("finish", "1", { passed: true })).status).toBe("passed");
  expect(
    await db
      .prepare(
        "SELECT lease_id='released-'||signup_id AS released FROM staging_fixtures",
      )
      .first(),
  ).toEqual({ released: 1 });
  expect(await heldRow(held.id)).toEqual(before);
  // The rehearsal marker was neither needed nor written.
  expect(
    await db
      .prepare("SELECT 1 FROM platform_state WHERE key=?")
      .bind(REHEARSED)
      .first(),
  ).toBeNull();
});

it("keeps every retained role duty in observation until the combined rehearsal", async () => {
  const { go, start } = await runEnvironment(false);
  const nightly = { suite: "nightly" };
  for (const action of ["prepare", "acquire", "cutover"])
    expect(await go(action, "1", nightly)).toEqual({ status: "observe" });
  expect(await go("recovery", "1", nightly)).toEqual({ status: "blocked" });
  // A candidate can lease its run but can never publish the retained set.
  expect(await go("cutover")).toEqual({ status: "blocked" });
  expect(await go("recovery")).toEqual({ status: "blocked" });
  expect(start).not.toHaveBeenCalled();
  expect(
    await db.prepare("SELECT 1 FROM staging_fixture_coverage").first(),
  ).toBeNull();
});

it("fails closed without a staging database, a verified release or a matching isolated Worker", async () => {
  const { go, caller, start } = await runEnvironment(false);
  for (const version of [
    async () => "1.41.0",
    async () => {
      throw new Error("no Worker");
    },
    undefined,
  ]) {
    for (const action of ["prepare", "acquire"])
      expect(
        await fixtureRoute(
          {
            ...caller,
            env: {
              ...caller.env,
              REDLINE_TASKS: version ? { version } : undefined,
            },
          },
          { action, target, suite: "candidate" },
        ),
      ).toEqual({ status: "blocked" });
  }
  await db
    .prepare("DELETE FROM platform_state WHERE key=?")
    .bind("platform_verified:" + target)
    .run();
  expect(await go("prepare")).toEqual({ status: "blocked" });
  await mark("platform_verified:" + target);
  await db
    .prepare("UPDATE installs SET test_hooks=1 WHERE slug='canary'")
    .run();
  expect(await go("prepare")).toEqual({ status: "blocked" });
  expect(start).not.toHaveBeenCalled();
  expect(await db.prepare("SELECT 1 FROM signups").first()).toBeNull();
});

it.each([true, false])(
  "a rerun leases its own workspace, and only a later attempt of the same run can (rehearsed %s)",
  async (rehearsed) => {
    const { go, caller, start } = await runEnvironment(rehearsed);
    const first = await go("acquire");
    expect(first.status).toBe("ready");
    expect((await go("finish", "1", { passed: false })).status).toBe("failed");
    // The same attempt is spent.
    expect((await go("acquire")).status).toBe("failed");
    // Another run of the same tag cannot turn a red verdict green.
    const other = await fixtureRoute(
      { ...caller, principal: { ...caller.principal, fixtureRun: "124" } },
      { action: "acquire", target, suite: "candidate" },
    );
    expect(other.status).toBe("failed");
    expect(start).toHaveBeenCalledTimes(1);
    const second = await go("acquire", "2");
    expect(second).toMatchObject({
      status: "ready",
      attempt: "123-2",
      bindings: { "rl-a": { slug: "rl-n-a-123-2" } },
    });
    expect(second.bindings?.["rl-a"]?.installId).not.toBe(
      first.bindings?.["rl-a"]?.installId,
    );
    // The older attempt can neither finish nor take the newer verdict back.
    expect((await go("finish", "1", { passed: true })).status).toBe("blocked");
    expect((await go("acquire", "1")).status).toBe("running");
    expect((await go("finish", "2", { passed: true })).status).toBe("passed");
    expect(
      await db
        .prepare("SELECT state,run_id FROM staging_fixture_coverage")
        .first(),
    ).toEqual({ state: "passed", run_id: "123-2" });
    // Both attempts stay on record.
    expect(
      (
        await db
          .prepare(
            "SELECT run_id FROM staging_fixture_leases WHERE released_at IS NOT NULL ORDER BY run_id",
          )
          .all()
      ).results,
    ).toEqual([{ run_id: "123-1" }, { run_id: "123-2" }]);
  },
);

it("keeps overlapping staging rehearsals on different workspaces and never credits coverage", async () => {
  const { go } = await runEnvironment();
  const first = await go("acquire", "1", { practice: true });
  const second = await go("acquire", "2", { practice: true });
  expect(first.status).toBe("ready");
  expect(second.status).toBe("ready");
  expect(first.bindings?.["rl-a"]?.installId).not.toEqual(
    second.bindings?.["rl-a"]?.installId,
  );
  expect(
    (await go("finish", "1", { passed: true, practice: true })).status,
  ).toBe("passed");
  expect(
    await db
      .prepare(
        "SELECT count(*) AS n FROM staging_fixture_leases WHERE released_at IS NULL AND run_id='123-2'",
      )
      .first(),
  ).toEqual({ n: 1 });
  expect(
    await db.prepare("SELECT 1 FROM staging_fixture_coverage").first(),
  ).toBeNull();
});

it.each([false, true])(
  "recovers finish-only reruns before and after commit for practice=%s without letting stale attempts finish a newer lease",
  async (practice) => {
    const { go, caller } = await runEnvironment(false);
    const opts = practice ? { practice: true } : {};

    // 1. Acquire on attempt 1 (123-1). Simulate finish-fixtures failing BEFORE commit:
    // attempt 2 (123-2) reruns only finish-fixtures and must commit + release both
    // the lease and the disposable staging_fixtures row for 123-1.
    const first = await go("acquire", "1", opts);
    expect(first).toMatchObject({ status: "ready", attempt: "123-1" });
    const firstId = first.bindings?.["rl-a"]?.installId;
    expect(firstId).toBeTruthy();

    // A foreign run cannot finish 123-1.
    expect(
      (
        await fixtureRoute(
          {
            ...caller,
            principal: {
              ...caller.principal,
              fixtureRun: "124",
              fixtureAttempt: "2",
            },
          },
          {
            action: "finish",
            target,
            suite: "candidate",
            passed: true,
            ...opts,
          },
        )
      ).status,
    ).toBe("blocked");

    // Attempt 2 finishes 123-1 before commit.
    expect((await go("finish", "2", { passed: true, ...opts })).status).toBe(
      "passed",
    );
    expect(
      await db
        .prepare(
          "SELECT count(*) AS n FROM staging_fixture_leases WHERE run_id='123-1' AND released_at IS NOT NULL",
        )
        .first(),
    ).toEqual({ n: 1 });
    expect(
      await db
        .prepare(
          "SELECT lease_id='released-'||signup_id AS released FROM staging_fixtures WHERE install_id=?",
        )
        .bind(firstId)
        .first(),
    ).toEqual({ released: 1 });
    if (!practice) {
      expect(
        await db
          .prepare("SELECT state,run_id FROM staging_fixture_coverage")
          .first(),
      ).toEqual({ state: "passed", run_id: "123-1" });
      // A conflicting verdict on replay is refused.
      expect((await go("finish", "3", { passed: false, ...opts })).status).toBe(
        "blocked",
      );
      // A practice finish cannot spoof/replay a coverage-tracked run.
      expect(
        (await go("finish", "3", { passed: true, practice: true })).status,
      ).toBe("blocked");
    } else {
      expect(
        await db.prepare("SELECT 1 FROM staging_fixture_coverage").first(),
      ).toBeNull();
    }

    // 2. Simulate failure AFTER commit (response lost before returning to runner,
    // or crash between finishSet and releaseRun): attempt 3 replays idempotently.
    expect((await go("finish", "3", { passed: true, ...opts })).status).toBe(
      "passed",
    );
    // Even if staging_fixtures had not been released yet on the prior attempt
    // (crashed right after finishSet committed), replay completes releaseRun.
    await db
      .prepare(
        "UPDATE staging_fixtures SET lease_id='suite-123-1' WHERE install_id=?",
      )
      .bind(firstId)
      .run()
      .catch(() => {
        // Trigger protects released rows; test the unreleased-between-calls path
        // directly below on a fresh acquire.
      });

    // 3. Fresh acquire on attempt 4 (123-4), commit finishSet directly without
    // releaseRun, then replay on attempt 5 (123-5) to prove releaseRun completes.
    const { finishSet } = await import(
      "../../scheduler/src/provapi/fixture-set.js"
    );
    const fourth = await go("acquire", "4", opts);
    expect(fourth).toMatchObject({ status: "ready", attempt: "123-4" });
    const fourthId = fourth.bindings?.["rl-a"]?.installId;
    expect(fourthId).not.toBe(firstId);

    // Stale attempt 1 or 3 can NEVER finish active attempt 4's lease!
    for (const stale of ["1", "3"]) {
      expect(
        (await go("finish", stale, { passed: true, ...opts })).status,
      ).toBe("blocked");
    }
    expect(
      await db
        .prepare(
          "SELECT count(*) AS n FROM staging_fixture_leases WHERE run_id='123-4' AND released_at IS NULL",
        )
        .first(),
    ).toEqual({ n: 1 });

    // Commit finishSet for 123-4 directly (simulating crash before releaseRun / response loss).
    const committed = await finishSet(
      db,
      {
        runId: "123-4",
        isolated: true,
        target,
        suite: "candidate",
        practice,
      },
      Date.now(),
      false,
    );
    expect(committed.status).toBe("failed");
    expect(
      await db
        .prepare(
          "SELECT lease_id='released-'||signup_id AS released FROM staging_fixtures WHERE install_id=?",
        )
        .bind(fourthId)
        .first(),
    ).toEqual({ released: 0 });

    // Attempt 5 replays finish with matching verdict (passed: false) and completes releaseRun!
    expect((await go("finish", "5", { passed: false, ...opts })).status).toBe(
      "failed",
    );
    expect(
      await db
        .prepare(
          "SELECT lease_id='released-'||signup_id AS released FROM staging_fixtures WHERE install_id=?",
        )
        .bind(fourthId)
        .first(),
    ).toEqual({ released: 1 });

    // And stale attempt 3 is STILL refused after 123-4 finalized.
    expect((await go("finish", "3", { passed: false, ...opts })).status).toBe(
      "blocked",
    );
  },
);

it("recovers setupFailed finish-only retries before and after commit, while refusing prepare-only rows with no lease", async () => {
  const { go } = await runEnvironment(false);
  // Prepare-only writes no lease; finish(setupFailed) must stay blocked.
  await insert("staging_fixture_coverage", {
    tag: target,
    suite: "candidate",
    state: "pending",
    revision: 0,
    run_id: "123-1",
    pending_since: 1,
    updated_at: 1,
  });
  expect(
    (await go("finish", "2", { passed: false, setupFailed: true })).status,
  ).toBe("blocked");

  const acquired = await go("acquire", "2");
  expect(acquired).toMatchObject({ status: "ready", attempt: "123-2" });
  const id = acquired.bindings?.["rl-a"]?.installId;
  // Finish-only retry on attempt 3 before commit sets pending and releases lease + workspace.
  expect(
    (await go("finish", "3", { passed: false, setupFailed: true })).status,
  ).toBe("pending");
  expect(
    await db
      .prepare(
        "SELECT lease_id='released-'||signup_id AS released FROM staging_fixtures WHERE install_id=?",
      )
      .bind(id)
      .first(),
  ).toEqual({ released: 1 });
  // Finish-only replay on attempt 4 after commit succeeds idempotently.
  expect(
    (await go("finish", "4", { passed: false, setupFailed: true })).status,
  ).toBe("pending");
});

it("does not accept an unsigned runner, direct R4 name claim, missing service or stale revision", async () => {
  const { go, caller, start, e } = await runEnvironment();
  await expect(go("prepare", "")).rejects.toMatchObject({ code: "forbidden" });
  await expect(go("prepare", "bad")).rejects.toMatchObject({
    code: "forbidden",
  });
  const direct = await call(
    e,
    caller.principal,
    "R4",
    {
      body: {
        slug: "rl-n-a-123-1",
        requestId: requestId(),
        testHooks: true,
        ownerEmail: "redline-owner@oa-redline-a.fyi",
        tier: "team",
        auth: {
          providers: ["google", "email"],
          domains: [spec("rl-a").tenant],
        },
      },
    },
    caller.surface,
  );
  expect(direct.code).toBe("slug_reserved");
  expect(
    await fixtureRoute(
      { ...caller, env: { ...caller.env, SHARED_SIGNUPS: undefined } },
      { action: "prepare", suite: "candidate", target },
    ),
  ).toEqual({ status: "blocked" });
  expect((await go("acquire", "1", { revision: 6 })).status).toBe("pending");
  expect(start).not.toHaveBeenCalled();
});

it("can bootstrap candidate coverage with no published fixture set", async () => {
  const { go } = await runEnvironment();
  await db.prepare("DELETE FROM staging_fixture_sets").run();
  expect(await go("prepare")).toMatchObject({ status: "ready", revision: 0 });
  expect(await go("acquire", "1", { revision: 0 })).toMatchObject({
    status: "ready",
    revision: 0,
    attempt: "123-1",
  });
});

async function verifiedRole(
  role: Parameters<typeof spec>[0],
  predecessor?: string,
  shared = false,
) {
  const topology = shared ? "shared" : "dedicated";
  const actor = shared ? "oidc:1444667242" : "oidc:1";
  const generation = predecessor ? 2 : 1;
  const slug = predecessor ? role + "-g2" : role;
  const policy = spec(role);
  const vars = {
    TIER: policy.tier === "inherit" ? "team" : policy.tier,
    TEST_DOMAIN: policy.testDomain,
    AUTH_PROVIDERS: policy.tenant ? "google,email" : "email",
    ...(policy.tenant ? { AUTH_DOMAINS: policy.tenant } : {}),
  };
  const { id } = await seedInstall({
    slug,
    vars,
    testHooks: true,
    version: target,
  });
  await host(id, slug);
  const signup = await seedJob(id, {
    actor_kind: "oidc",
    actor_key: actor,
    status: "done",
  });
  await db
    .prepare("UPDATE jobs SET signup_id=id WHERE id=?")
    .bind(signup)
    .run();
  await insert("signups", {
    signup_id: signup,
    job_id: signup,
    install_id: id,
    slug,
    source: "admin",
    vars: JSON.stringify(vars),
    test_hooks: 1,
    status: "ready",
    topology,
    created_at: 1,
    updated_at: 1,
  });
  await insert("staging_fixtures", {
    install_id: id,
    signup_id: signup,
    slug,
    environment: "staging",
    role,
    role_state: predecessor ? "preparing" : "retained",
    ...(predecessor
      ? {
          replaces_id: predecessor,
          prepared_for: target,
          verified_predecessor_row: await db
            .prepare("SELECT row_version FROM installs WHERE id=?")
            .bind(predecessor)
            .first("row_version"),
        }
      : {}),
    topology,
    generation,
    provenance: "create",
    created_by: actor,
    purpose: "redline",
    lease_id: "test",
    expires_at: 0,
    created_at: 1,
    updated_at: 1,
    verified_version: target,
    verified_at: Date.now(),
  });
  return {
    installId: id,
    generation,
    slug,
    topology,
    testDomain: spec(role).testDomain,
  };
}

it("skips stale singleton repair requests when the nightly uses run-owned app roles", async () => {
  const { go, start } = await runEnvironment();
  const old = await verifiedRole("rl-a");
  await db
    .prepare(
      "UPDATE staging_fixtures SET repair='replace',migration_held=1 WHERE install_id=?",
    )
    .bind(old.installId)
    .run();
  await insert("staging_fixture_coverage", {
    tag: target,
    suite: "nightly",
    state: "passed",
    revision: 7,
    run_id: "123-1",
    updated_at: 1,
  });
  expect(await go("prepare", "2", { suite: "nightly" })).toMatchObject({
    status: "passed",
  });
  expect(start).not.toHaveBeenCalled();
  expect(
    (
      await db
        .prepare("SELECT slug,repair,role_state FROM staging_fixtures")
        .all()
    ).results,
  ).toEqual([{ slug: "rl-a", repair: "replace", role_state: "retained" }]);
});

it.each([0, 7])(
  "nightly publishes the verified retained set at revision %i and leases only run-owned app roles",
  async (revision) => {
    const { go } = await runEnvironment();
    const entries = {
      ...(revision
        ? {
            "rl-a": await verifiedRole("rl-a"),
            "rl-b": await verifiedRole("rl-b"),
          }
        : {}),
      "rl-busa": await verifiedRole("rl-busa"),
      "rl-busb": await verifiedRole("rl-busb"),
      "rl-agents": await verifiedRole("rl-agents"),
    };
    const old = entries["rl-busb"].installId;
    const next = { ...entries };
    if (revision) {
      await db
        .prepare(
          "UPDATE staging_fixtures SET repair='replace' WHERE install_id=?",
        )
        .bind(old)
        .run();
      next["rl-busb"] = await verifiedRole("rl-busb", old);
    }
    await db
      .prepare(
        "UPDATE staging_fixtures SET verified_row_version=(SELECT row_version FROM installs WHERE id=install_id)",
      )
      .run();
    await db
      .prepare(
        "UPDATE staging_fixture_sets SET revision=?, bindings=?, prepared=?, prepared_at=?",
      )
      .bind(
        revision,
        revision ? JSON.stringify(entries) : "{}",
        JSON.stringify(next),
        Date.now(),
      )
      .run();
    const leased = await go("acquire", "2", { suite: "nightly", revision });
    expect(leased).toMatchObject({
      status: "ready",
      revision: revision + 1,
      attempt: "123-2",
      bindings: {
        "rl-a": { slug: "rl-n-a-123-2" },
        "rl-b": { slug: "rl-n-b-123-2" },
        "rl-busb": next["rl-busb"],
      },
    });
    expect(
      await db
        .prepare("SELECT bindings FROM staging_fixture_sets")
        .first("bindings"),
    ).toBe(JSON.stringify(next));
    if (revision)
      expect(
        await db
          .prepare("SELECT role_state FROM staging_fixtures WHERE install_id=?")
          .bind(old)
          .first("role_state"),
      ).toBe("retiring");
  },
);

it("keeps isolated replacement off by default and requires the signed staging workflow", async () => {
  const { caller } = await runEnvironment();
  await verifiedRole("rl-busa");
  const version = vi.fn(async () => target);
  const env = { ...caller.env, REDLINE_TASKS: { version } };
  await fixtureRoute({ ...caller, env }, body);
  const on = { ...env, REDLINE_SHARED_ROLES: "1" };
  for (const bad of [
    { ...caller, env: { ...on, REDLINE_SHARED_RUNS: "0" } },
    {
      ...caller,
      env: on,
      principal: { ...caller.principal, fixtureAttempt: undefined },
    },
    { ...caller, env: on, surface: HTTP },
  ]) {
    await expect(fixtureRoute(bad, body)).rejects.toMatchObject({
      code: "forbidden",
    });
  }
  expect(version).not.toHaveBeenCalled();
  expect(
    (
      await db
        .prepare("SELECT repair FROM staging_fixtures WHERE role='rl-busa'")
        .all()
    ).results,
  ).toEqual([{ repair: null }]);
});

it.each(["rl-busa", "rl-busb", "rl-agents"] as const)(
  "reserves exactly one isolated replacement for %s and preserves its predecessor",
  async (role) => {
    const { caller, start } = await runEnvironment();
    const old = await verifiedRole(role);
    await db
      .prepare(
        "UPDATE staging_fixture_sets SET bindings=?,published_target=target",
      )
      .bind(JSON.stringify({ [role]: old }))
      .run();
    const version = vi.fn(async () => target);
    const env = {
      ...caller.env,
      REDLINE_SHARED_ROLES: "1",
      REDLINE_TASKS: { version },
      SHARED_ONLY: "1",
    };
    const prepare = () => fixtureRoute({ ...caller, env }, body);
    const rows = async () =>
      (
        await db
          .prepare(`SELECT f.install_id,f.repair,f.role_state,f.topology,f.slug,f.replaces_id,f.prepared_for,
      s.topology AS signup,s.version,s.send_welcome,s.test_hooks,j.actor_key,j.status
    FROM staging_fixtures f JOIN signups s ON s.signup_id=f.signup_id JOIN jobs j ON j.id=f.signup_id
    WHERE f.role=? ORDER BY f.generation`)
          .bind(role)
          .all()
      ).results;
    await insert("staging_fixture_leases", {
      lease_id: "busy",
      install_id: old.installId,
      generation: 1,
      run_id: "123-0",
      purpose: role === "rl-agents" ? "member" : "nightly",
      created_at: 1,
      expires_at: Date.now() + 60000,
    });
    await prepare();
    expect(await rows()).toMatchObject([
      { role_state: "retained", repair: null },
    ]);
    await db
      .prepare(
        "UPDATE staging_fixture_leases SET released_at=? WHERE install_id=?",
      )
      .bind(Date.now(), old.installId)
      .run();
    await prepare();
    expect(await rows()).toMatchObject([
      {
        install_id: old.installId,
        role_state: "retained",
        repair: "replace",
        topology: "dedicated",
      },
      {
        role_state: "preparing",
        topology: "shared",
        signup: "shared",
        slug: role + "-g2",
        replaces_id: old.installId,
        prepared_for: target,
        version: target,
        send_welcome: 0,
        test_hooks: 1,
        actor_key: caller.principal.actorKey,
        status: "done",
      },
    ]);
    expect(version).toHaveBeenCalled();
    expect(
      await db
        .prepare("SELECT bindings FROM staging_fixture_sets")
        .first("bindings"),
    ).toBe(JSON.stringify({ [role]: old }));
    expect(start).toHaveBeenCalledTimes(3);
  },
);

it("refuses isolated replacement when the staging Worker is stale or ownership changes during readback", async () => {
  const { caller } = await runEnvironment();
  const old = await verifiedRole("rl-busa");
  const noChange = async () =>
    expect(
      (
        await db
          .prepare("SELECT repair FROM staging_fixtures WHERE role='rl-busa'")
          .all()
      ).results,
    ).toEqual([{ repair: null }]);
  const check = async (version: () => Promise<string>) =>
    fixtureRoute(
      {
        ...caller,
        env: {
          ...caller.env,
          REDLINE_SHARED_ROLES: "1",
          REDLINE_TASKS: { version },
        },
      },
      body,
    );
  await check(async () => "1.41.0");
  await noChange();
  await expect(
    check(async () => {
      await db
        .prepare(
          "UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?",
        )
        .bind(old.installId)
        .run();
      return target;
    }),
  ).rejects.toMatchObject({ code: "slug_taken" });
  await noChange();
  expect(
    await db
      .prepare("SELECT count(*) AS n FROM signups WHERE slug='rl-busa-g2'")
      .first("n"),
  ).toBe(0);
});

it.each(["failed", "overtaken", "proof failed"] as const)(
  "retries an isolated replacement only after its interrupted generation can retire (%s)",
  async (scenario) => {
    const { caller, start } = await runEnvironment();
    const prev = await verifiedRole("rl-busa");
    const prior = scenario === "overtaken" ? "1.41.2" : target;
    if (prior !== target) await mark("platform_verified:" + prior);
    await db
      .prepare(
        "UPDATE staging_fixture_sets SET target=?,bindings=?,published_target=?",
      )
      .bind(prior, JSON.stringify({ "rl-busa": prev }), prior)
      .run();
    const prepare = (tag: string, attempt: string) =>
      fixtureRoute(
        {
          ...caller,
          principal: { ...caller.principal, fixtureAttempt: attempt },
          env: {
            ...caller.env,
            CF_VERSION_METADATA: { tag: "v" + tag },
            REDLINE_SHARED_ROLES: "1",
            REDLINE_TASKS: { version: async () => tag },
          },
        },
        { ...body, target: tag },
      );
    if (scenario === "failed")
      start.mockImplementationOnce(async (id) => {
        await db
          .prepare("UPDATE jobs SET status='failed' WHERE id=?")
          .bind(id)
          .run();
        await db
          .prepare("UPDATE signups SET status='failed' WHERE signup_id=?")
          .bind(id)
          .run();
      });
    await prepare(prior, "1");
    const roles = async () =>
      (
        await db
          .prepare(
            "SELECT role_state,slug,prepared_for,topology FROM staging_fixtures WHERE role='rl-busa' ORDER BY generation",
          )
          .all()
      ).results;
    expect(await roles()).toHaveLength(2);
    if (scenario === "proof failed") {
      const rec = await db
        .prepare(
          "SELECT install_id,signup_id FROM staging_fixtures WHERE slug='rl-busa-g2'",
        )
        .first<{ install_id: string; signup_id: string }>();
      if (!rec) throw new Error("no successor");
      await seedJob(rec.install_id, {
        kind: "redline_creds",
        workflow: "manage_install",
        signup_id: rec.signup_id,
        status: "failed",
        actor_kind: "oidc",
        actor_key: caller.principal.actorKey,
        args: JSON.stringify({ revoke: true }),
        request_id: "fixture-proof-" + rec.install_id + "-2-1_42_0",
      });
    }
    await db
      .prepare(
        "UPDATE staging_fixtures SET operator_hold=1 WHERE slug='rl-busa-g2'",
      )
      .run();
    await prepare(target, "2");
    expect(await roles()).toMatchObject([
      { role_state: "retained" },
      { role_state: "preparing" },
    ]);
    await db
      .prepare(
        "UPDATE staging_fixtures SET operator_hold=0 WHERE slug='rl-busa-g2'",
      )
      .run();
    await prepare(target, "3");
    expect(await roles()).toMatchObject([
      { role_state: "retained", slug: "rl-busa" },
      { role_state: "retiring", slug: "rl-busa-g2", prepared_for: prior },
      {
        role_state: "preparing",
        slug: "rl-busa-g3",
        topology: "shared",
        prepared_for: target,
      },
    ]);
  },
);

it("nightly proves both attempts and both retained bus endpoints, and invalidates drift", async () => {
  const { go, start } = await runEnvironment();
  const bindings = {
    "rl-busa": await verifiedRole("rl-busa"),
    "rl-busb": await verifiedRole("rl-busb"),
  };
  await db
    .prepare(
      "UPDATE staging_fixtures SET verified_row_version=(SELECT row_version FROM installs WHERE id=install_id)",
    )
    .run();
  await db
    .prepare("UPDATE staging_fixture_sets SET bindings=?")
    .bind(JSON.stringify(bindings))
    .run();
  const leased = await go("acquire", "2", { suite: "nightly" });
  expect(leased).toMatchObject({
    status: "ready",
    attempt: "123-2",
    bindings: {
      ...bindings,
      "rl-a": { slug: "rl-n-a-123-2" },
      "rl-b": { slug: "rl-n-b-123-2" },
    },
  });
  expect(
    await go("finish", "2", { suite: "nightly", passed: true }),
  ).toMatchObject({ status: "passed", provenRun: "123" });
  await db
    .prepare(
      "UPDATE staging_fixtures SET repair='replace' WHERE role='rl-busb'",
    )
    .run();
  start.mockClear();
  expect(await go("prepare", "3", { suite: "nightly" })).not.toHaveProperty(
    "provenRun",
  );
  expect(start).not.toHaveBeenCalled();
  expect(
    await db
      .prepare(
        "SELECT slug,role_state FROM staging_fixtures WHERE replaces_id=?",
      )
      .bind(bindings["rl-busb"].installId)
      .first(),
  ).toEqual({ slug: "rl-busb-g2", role_state: "preparing" });
});

async function sharedRole(role: "rl-busa" | "rl-busb" | "rl-agents") {
  const { e, a } = await seed();
  await mark(REHEARSED);
  const binding = await verifiedRole(role, undefined, true);
  const id = binding.installId;
  const actor = "oidc:1444667242";
  const isMember = role === "rl-agents";
  const p = {
    ...(isMember ? member : principal),
    fixtureAttempt: "2",
    actorKey: actor + (isMember ? TEST_MEMBER.actorSuffix : ""),
  };
  const surface = {
    kind: "http" as const,
    client: {
      ip: "192.0.2.1",
      host: "api." + STAGING_APP,
      origin: "https://api." + STAGING_APP,
    },
  };
  const expiry = Date.now() + 60000;
  await db
    .prepare(
      "UPDATE installs SET topology='shared',owner_email=?,rl_ns=-8,inputs_hash=(SELECT signup_id FROM signups WHERE install_id=?) WHERE id=?",
    )
    .bind(REDLINE_OWNER, id, id)
    .run();
  await insert("shared_workspaces", { install_id: id, sealed: "test" });
  await db
    .prepare(
      "UPDATE staging_fixtures SET verified_row_version=(SELECT row_version FROM installs WHERE id=?),lease_id='suite-123-2',expires_at=? WHERE install_id=?",
    )
    .bind(id, expiry, id)
    .run();
  await insert("staging_fixture_sets", {
    environment: "staging",
    revision: 1,
    target,
    published_target: target,
    bindings: JSON.stringify({ [role]: binding }),
    updated_at: 1,
  });
  return { e, a, id, binding, p, surface, expiry, isMember };
}
it.each(["rl-busa", "rl-busb", "rl-agents"] as const)(
  "fences %s shared R26 and sealed R15 by signed attempt, published generation and live lease",
  async (role) => {
    const { e, id, binding, p, surface, expiry, isMember } =
      await sharedRole(role);
    const requestId = isMember ? "test-member-123-2" : "rl123-2-creds-" + role;
    const issue = (fixtureAttempt: string, request = requestId) =>
      call(
        e,
        { ...p, fixtureAttempt },
        "R26",
        {
          params: { id },
          body: { requestId: request, recipientKey: "A".repeat(43) },
        },
        surface,
      );
    if (!isMember) {
      expect((await issue("2")).code).toBe("forbidden");
      await insert("staging_fixture_leases", {
        lease_id: "suite-123-2",
        install_id: id,
        generation: 1,
        run_id: "123-2",
        purpose: "nightly",
        created_at: 1,
        expires_at: expiry,
      });
    }
    if (!isMember)
      expect((await issue("1", "rl123-1-creds-" + role)).code).toBe(
        "forbidden",
      );
    expect((await issue("1")).code).toBe("forbidden");
    expect((await issue("2", requestId + "-forged")).code).toBe("forbidden");
    const publish = (generation: number) =>
      db
        .prepare("UPDATE staging_fixture_sets SET bindings=?")
        .bind(JSON.stringify({ [role]: { ...binding, generation } }))
        .run();
    await publish(2);
    expect((await issue("2")).status).toBeGreaterThanOrEqual(400);
    await publish(1);
    const issued = await issue("2");
    expect(issued.status, issued.code).toBe(202);
    const jobId = issued.body.job.id;
    const deliver = async (fixtureAttempt: string, status = 200) => {
      const result = await call(
        e,
        { ...p, fixtureAttempt },
        "R15",
        { params: { jobId } },
        surface,
      );
      expect(result.status).toBe(status);
      return result.body?.sealed;
    };
    const seal = () =>
      db.prepare("UPDATE jobs SET sealed='blob' WHERE id=?").bind(jobId).run();
    await seal();
    expect(await deliver("1")).toBeFalsy();
    await publish(2);
    expect(await deliver("2", isMember ? 404 : 200)).toBeFalsy();
    await publish(1);
    expect(await deliver("2")).toBe("blob");
    expect(await deliver("2")).toBeFalsy();
    await seal();
    await db
      .prepare("UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?")
      .bind(id)
      .run();
    expect(await deliver("2")).toBeFalsy();
    await db
      .prepare("UPDATE staging_fixtures SET operator_hold=0 WHERE install_id=?")
      .bind(id)
      .run();
    await db
      .prepare("UPDATE jobs SET status='done' WHERE id=?")
      .bind(jobId)
      .run();
    await db.prepare("UPDATE staging_fixture_sets SET target='1.43.0'").run();
    expect((await issue("2")).code).toBe("forbidden");
    const revoke = await call(
      e,
      { ...p, fixtureAttempt: isMember ? "3" : "2" },
      "R26",
      {
        params: { id },
        body: {
          revoke: true,
          requestId: isMember ? "test-member-123-3" : "rl123-2-revoke-" + role,
        },
      },
      surface,
    );
    expect(revoke.status, revoke.code).toBe(202);
    expect(
      await db
        .prepare(
          "SELECT count(*) AS n FROM staging_fixture_leases WHERE install_id=?",
        )
        .bind(id)
        .first("n"),
    ).toBe(1);
    await db
      .prepare("UPDATE staging_fixture_sets SET target=?")
      .bind(target)
      .run();
    expect(await deliver("2")).toBe("blob");
    await seal();
    await db
      .prepare(
        "UPDATE staging_fixture_leases SET released_at=? WHERE install_id=?",
      )
      .bind(Date.now(), id)
      .run();
    expect(await deliver("2")).toBeFalsy();
    expect(
      await db
        .prepare("SELECT sealed FROM jobs WHERE id=?")
        .bind(jobId)
        .first("sealed"),
    ).toBe("blob");
    if (isMember) {
      // Model rotateShared's hook-only row bump and sealed write on D1.
      // No reconcile tick occurs before either subsequent signed mint.
      const rotate = async (job: string) => {
        const before = await db
          .prepare("SELECT row_version FROM installs WHERE id=?")
          .bind(id)
          .first<number>("row_version");
        await db.batch([
          db
            .prepare(
              "UPDATE installs SET row_version=row_version+1 WHERE id=? AND row_version=?",
            )
            .bind(id, before),
          db
            .prepare(
              "UPDATE shared_workspaces SET sealed=? WHERE install_id=? AND changes()=1",
            )
            .bind(job, id),
          db.prepare(ADVANCE_RETAINED_VERSION).bind(before, id),
          db.prepare("UPDATE jobs SET status='done' WHERE id=?").bind(job),
        ]);
      };
      await rotate(revoke.body.job.id);
      const again = await issue("4", "test-member-123-4");
      expect(again.status, again.code).toBe(202);
      await rotate(again.body.job.id);
      const next = await issue("5", "test-member-123-5");
      expect(next.status, next.code).toBe(202);
    }
  },
);

it.each(["resume", "cleanup", "recovery"])(
  "only resumes a signed shared bus suspension via %s",
  async (mode) => {
    const { a, e, id, p, surface, expiry } = await sharedRole("rl-busb");
    const suspend = (attempt = "2", reason = BUS_TEST_SUSPENSION) =>
      call(
        e,
        { ...p, fixtureAttempt: attempt },
        "R7",
        { params: { id }, body: { requestId: "rl123-2-busb-suspend", reason } },
        surface,
      );
    const resume = (requestId: string) =>
      call(e, p, "R8", { params: { id }, body: { requestId } }, surface);
    expect((await suspend()).code).toBe("forbidden");
    await insert("staging_fixture_leases", {
      lease_id: "suite-123-2",
      install_id: id,
      generation: 1,
      run_id: "123-2",
      purpose: "nightly",
      created_at: 1,
      expires_at: expiry,
    });
    expect((await suspend("1")).code).toBe("forbidden");
    expect((await suspend("2", "other reason")).code).toBe("forbidden");
    const pause = await suspend();
    expect(pause.status, pause.code).toBe(202);
    const jobId = pause.body.job.id;
    const now = Date.now();
    await db
      .prepare(
        "UPDATE install_lifecycle SET serving_mode='paused',suspended_at=?,suspend_reason=? WHERE install_id=?",
      )
      .bind(now, BUS_TEST_SUSPENSION, id)
      .run();
    await db
      .prepare("UPDATE jobs SET status=?,updated_at=? WHERE id=?")
      .bind(mode === "recovery" ? "failed" : "done", now, jobId)
      .run();
    const recovery = "resume-" + jobId + "-123-3";
    expect((await resume(recovery)).code).toBe("forbidden");
    expect((await resume("rl123-1-busb-resume")).code).toBe("forbidden");
    if (mode === "recovery") {
      const repair = async (attempt = "3") => {
        await fixtureRoute(
          { ...a, principal: { ...p, fixtureAttempt: attempt }, surface },
          body,
        );
        return (
          await db
            .prepare("SELECT request_id FROM jobs WHERE kind='resume'")
            .all()
        ).results;
      };
      expect(await repair()).toEqual([]);
      await db
        .prepare(
          "UPDATE staging_fixture_leases SET released_at=? WHERE install_id=?",
        )
        .bind(now, id)
        .run();
      await db
        .prepare(
          "UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?",
        )
        .bind(id)
        .run();
      expect(await repair()).toEqual([]);
      await db
        .prepare(
          "UPDATE staging_fixtures SET operator_hold=0 WHERE install_id=?",
        )
        .bind(id)
        .run();
      expect((await resume(recovery)).code).toBe("forbidden");
      await db
        .prepare(
          "UPDATE install_lifecycle SET serving_mode='serving' WHERE install_id=?",
        )
        .bind(id)
        .run();
      expect(await repair()).toEqual([]);
      await db
        .prepare(
          "UPDATE install_lifecycle SET serving_mode='paused' WHERE install_id=?",
        )
        .bind(id)
        .run();
      expect(await repair()).toEqual([{ request_id: recovery }]);
      expect(await repair()).toHaveLength(1);
      await db
        .prepare("UPDATE jobs SET status='failed' WHERE request_id=?")
        .bind(recovery)
        .run();
      expect(await repair()).toHaveLength(1);
      expect(await repair("4")).toHaveLength(2);
    } else {
      const rid =
        mode === "resume"
          ? "rl123-2-busb-resume"
          : "rl123-2-rl-busb-cleanup-resume";
      await db
        .prepare(
          "UPDATE install_lifecycle SET suspend_reason='operator' WHERE install_id=?",
        )
        .bind(id)
        .run();
      expect((await resume(rid)).code).toBe("forbidden");
      await db
        .prepare(
          "UPDATE install_lifecycle SET suspend_reason=? WHERE install_id=?",
        )
        .bind(BUS_TEST_SUSPENSION, id)
        .run();
      const restarted = await resume(rid);
      expect(restarted.status, restarted.code).toBe(202);
      await db
        .prepare("UPDATE jobs SET status='running' WHERE id=?")
        .bind(restarted.body.job.id)
        .run();
      await db
        .prepare(
          "UPDATE install_lifecycle SET serving_mode='serving',suspended_at=NULL,suspend_reason=NULL WHERE install_id=?",
        )
        .bind(id)
        .run();
      const replay = await resume(rid);
      expect(replay.status, replay.code).toBe(202);
      expect(replay.body.job.id).toBe(restarted.body.job.id);
      await db
        .prepare("UPDATE jobs SET status='done' WHERE id=?")
        .bind(restarted.body.job.id)
        .run();
      expect((await resume(rid)).body.job.id).toBe(restarted.body.job.id);
    }
  },
);

it("only internal signed repairs can request a revoke-only proof for a shared successor", async () => {
  const { e, a } = await seed();
  await mark(REHEARSED);
  const role = "rl-busa";
  const prev = await verifiedRole(role);
  const fresh = await verifiedRole(role, prev.installId, true);
  const id = fresh.installId;
  const p = { ...principal, actorKey: "oidc:1444667242", fixtureAttempt: "3" };
  const surface = {
    kind: "http" as const,
    client: {
      ip: "192.0.2.1",
      host: "api." + STAGING_APP,
      origin: "https://api." + STAGING_APP,
    },
  };
  await db
    .prepare(
      "UPDATE staging_fixtures SET repair='replace',migration_held=1 WHERE install_id=?",
    )
    .bind(prev.installId)
    .run();
  await db
    .prepare(
      "UPDATE staging_fixtures SET verified_version=NULL,verified_at=NULL WHERE install_id=?",
    )
    .bind(id)
    .run();
  await db
    .prepare(
      "UPDATE installs SET topology='shared',owner_email=?,rl_ns=-8,inputs_hash=(SELECT signup_id FROM signups WHERE install_id=?) WHERE id=?",
    )
    .bind(REDLINE_OWNER, id, id)
    .run();
  await insert("shared_workspaces", { install_id: id, sealed: "test" });
  const requestId = "fixture-proof-" + id + "-2-1_42_0";
  const direct = () =>
    call(
      e,
      p,
      "R26",
      { params: { id }, body: { requestId, revoke: true } },
      surface,
    );
  expect((await direct()).code).toBe("forbidden");
  const proof = async () => {
    await fixtureRoute({ ...a, principal: p, surface }, body);
    return (
      await db
        .prepare(
          "SELECT signup_id,request_id,json_extract(args,'$.revoke') AS revoked FROM jobs WHERE install_id=? AND kind='redline_creds'",
        )
        .bind(id)
        .all()
    ).results;
  };
  const signup = await db
    .prepare("SELECT signup_id FROM staging_fixtures WHERE install_id=?")
    .bind(id)
    .first("signup_id");
  expect(await proof()).toEqual([
    { signup_id: signup, request_id: requestId, revoked: 1 },
  ]);
  expect((await direct()).code).toBe("forbidden");
  expect(await proof()).toHaveLength(1);
});

it.each(["prepare", "recovery"] as const)(
  "waits for queued/running nightly shared run workspaces on %s, respects wait=false, and never waits on acquire",
  async (action) => {
    const { caller, start } = await runEnvironment();
    const activate = start.getMockImplementation();
    if (!activate) throw new Error("missing start implementation");
    const pendingJobs: string[] = [];
    start.mockImplementation(async (id: string) => {
      pendingJobs.push(id);
    });
    const hold = vi.fn(async () => true);
    const JOB_WAIT = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({ hold, changed: async () => 0 }),
    };
    const env = { ...caller.env, JOB_WAIT };
    const bindings = {
      "rl-busa": await verifiedRole("rl-busa", undefined, true),
      "rl-busb": await verifiedRole("rl-busb", undefined, true),
      "rl-agents": await verifiedRole("rl-agents", undefined, true),
    };
    let ns = -8;
    for (const b of Object.values(bindings)) {
      ns -= 8;
      await db
        .prepare(
          "UPDATE installs SET topology='shared',owner_email=?,rl_ns=?,inputs_hash=(SELECT signup_id FROM signups WHERE install_id=?) WHERE id=?",
        )
        .bind(REDLINE_OWNER, ns, b.installId, b.installId)
        .run();
      await insert("shared_workspaces", {
        install_id: b.installId,
        sealed: "test",
      });
    }
    const now = Date.now();
    await db
      .prepare(
        "UPDATE staging_fixtures SET verified_at=?, verified_row_version=(SELECT row_version FROM installs WHERE id=install_id)",
      )
      .bind(now)
      .run();
    await db
      .prepare(
        "UPDATE staging_fixture_sets SET bindings=?, prepared=?, prepared_at=?, published_target=target",
      )
      .bind(JSON.stringify(bindings), JSON.stringify(bindings), now)
      .run();
    if (action === "recovery") {
      await insert("staging_fixture_coverage", {
        tag: target,
        suite: "nightly",
        state: "pending",
        revision: 7,
        run_id: "123-0",
        pending_since: 1,
        updated_at: 1,
      });
    }

    const req = (act: string, wait: boolean) =>
      fixtureRoute(
        { ...caller, env },
        { action: act, target, suite: "nightly", wait },
      );

    // First call queues rl-n-a-123-1 and holds on JOB_WAIT (with fetch still 503).
    expect(await req(action, true)).toEqual({ status: "waiting" });
    expect(hold).toHaveBeenCalledTimes(1);
    expect(pendingJobs).toHaveLength(1);

    // Exhausted cap (wait: false) returns pending without holding.
    expect(await req(action, false)).toMatchObject({ status: "pending" });
    expect(hold).toHaveBeenCalledTimes(1);

    // Acquire NEVER waits even when wait=true is passed and the job is running.
    await db
      .prepare("UPDATE jobs SET status='running' WHERE id=?")
      .bind(pendingJobs[0])
      .run();
    expect(await req("acquire", true)).toMatchObject({ status: "pending" });
    expect(hold).toHaveBeenCalledTimes(1);

    // Running job still waits on prepare/recovery.
    expect(await req(action, true)).toEqual({ status: "waiting" });
    expect(hold).toHaveBeenCalledTimes(2);

    // Finish rl-a; next call queues rl-n-b-123-1 and waits.
    await activate(pendingJobs[0]);
    expect(await req(action, true)).toEqual({ status: "waiting" });
    expect(hold).toHaveBeenCalledTimes(3);
    expect(pendingJobs).toHaveLength(2);

    // Finish rl-b; next call reaches selectSet and returns ready without probing.
    await activate(pendingJobs[1]);
    expect(await req(action, true)).toMatchObject({
      status: "ready",
      revision: 7,
    });
    expect(hold).toHaveBeenCalledTimes(3);
    expect(fetch).not.toHaveBeenCalled();
    expect(
      (
        await db
          .prepare(
            "SELECT verified_at FROM staging_fixtures WHERE role IN ('rl-busa','rl-busb','rl-agents')",
          )
          .all<{ verified_at: number | null }>()
      ).results.every((r) => r.verified_at === now),
    ).toBe(true);
    expect(
      await db
        .prepare("SELECT prepared FROM staging_fixture_sets")
        .first("prepared"),
    ).toBe(JSON.stringify(bindings));
  },
);

it.each(["prepare", "recovery"] as const)(
  "preserves scheduler-verified g2 replacements at rev 0 on %s with zero public probes and publishes rev 1 on acquire",
  async (action) => {
    const { caller } = await runEnvironment();
    const now = Date.now();
    const retainedRoles = ["rl-busa", "rl-busb", "rl-agents"] as const;
    const oldBindings: Record<
      string,
      Awaited<ReturnType<typeof verifiedRole>>
    > = {};
    const nextBindings: Record<
      string,
      Awaited<ReturnType<typeof verifiedRole>>
    > = {};
    let ns = -8;
    for (const role of retainedRoles) {
      const old = await verifiedRole(role);
      oldBindings[role] = old;
      await db
        .prepare(
          "UPDATE staging_fixtures SET repair='replace' WHERE install_id=?",
        )
        .bind(old.installId)
        .run();
      const fresh = await verifiedRole(role, old.installId, true);
      nextBindings[role] = fresh;
      ns -= 8;
      await db
        .prepare(
          "UPDATE installs SET topology='shared',owner_email=?,rl_ns=?,inputs_hash=(SELECT signup_id FROM signups WHERE install_id=?) WHERE id=?",
        )
        .bind(REDLINE_OWNER, ns, fresh.installId, fresh.installId)
        .run();
      await insert("shared_workspaces", {
        install_id: fresh.installId,
        sealed: "test",
      });
      const signupId = await db
        .prepare("SELECT signup_id FROM staging_fixtures WHERE install_id=?")
        .bind(fresh.installId)
        .first<string>("signup_id");
      await db
        .prepare("UPDATE signups SET send_welcome=0 WHERE signup_id=?")
        .bind(signupId)
        .run();
      await db
        .prepare("UPDATE jobs SET workflow='provision_install' WHERE id=?")
        .bind(signupId)
        .run();
      await seedJob(fresh.installId, {
        signup_id: signupId,
        kind: "redline_creds",
        workflow: "manage_install",
        status: "done",
        actor_kind: "oidc",
        actor_key: caller.principal.actorKey,
        request_id: pendingId(fresh.installId, 2, target),
        args: JSON.stringify({ revoke: true }),
      });
    }
    await db
      .prepare(
        "UPDATE staging_fixtures SET verified_at=?, verified_row_version=(SELECT row_version FROM installs WHERE id=install_id)",
      )
      .bind(now)
      .run();
    await db
      .prepare(
        "UPDATE staging_fixture_sets SET revision=0, bindings='{}', prepared=?, prepared_at=?",
      )
      .bind(JSON.stringify(nextBindings), now)
      .run();
    if (action === "recovery") {
      await insert("staging_fixture_coverage", {
        tag: target,
        suite: "nightly",
        state: "pending",
        revision: 0,
        run_id: "123-0",
        pending_since: 1,
        updated_at: 1,
      });
    }

    // fetch remains stubbed to 503: fixtureRoute must never probe or wipe proof.
    const prepared = await fixtureRoute(caller, {
      action,
      target,
      suite: "nightly",
    });
    expect(prepared).toMatchObject({ status: "ready", revision: 0 });
    expect(fetch).not.toHaveBeenCalled();

    const acquired = await fixtureRoute(caller, {
      action: "acquire",
      target,
      suite: "nightly",
      revision: 0,
    });
    expect(acquired).toMatchObject({
      status: "ready",
      revision: 1,
      attempt: "123-1",
      bindings: {
        "rl-a": { slug: "rl-n-a-123-1" },
        "rl-b": { slug: "rl-n-b-123-1" },
        "rl-busa": nextBindings["rl-busa"],
        "rl-busb": nextBindings["rl-busb"],
      },
    });
    expect(
      await db
        .prepare("SELECT bindings FROM staging_fixture_sets")
        .first("bindings"),
    ).toBe(JSON.stringify(nextBindings));
    expect(fetch).not.toHaveBeenCalled();
    expect(
      (
        await db
          .prepare(
            "SELECT role, role_state FROM staging_fixtures WHERE install_id IN (?,?,?) ORDER BY role",
          )
          .bind(
            oldBindings["rl-busa"].installId,
            oldBindings["rl-busb"].installId,
            oldBindings["rl-agents"].installId,
          )
          .all()
      ).results,
    ).toEqual([
      { role: "rl-agents", role_state: "retiring" },
      { role: "rl-busa", role_state: "retiring" },
      { role: "rl-busb", role_state: "retiring" },
    ]);
  },
);

it("fails closed when scheduler proof is stale or cleared until scheduler reconcileFixtures refreshes it", async () => {
  const { caller } = await runEnvironment();
  const now = Date.now();
  const staleAt = now - 6 * 60_000;
  const bindings = {
    "rl-busa": await verifiedRole("rl-busa", undefined, true),
    "rl-busb": await verifiedRole("rl-busb", undefined, true),
    "rl-agents": await verifiedRole("rl-agents", undefined, true),
  };
  let ns = -8;
  for (const b of Object.values(bindings)) {
    ns -= 8;
    await db
      .prepare(
        "UPDATE installs SET topology='shared',owner_email=?,rl_ns=?,inputs_hash=(SELECT signup_id FROM signups WHERE install_id=?) WHERE id=?",
      )
      .bind(REDLINE_OWNER, ns, b.installId, b.installId)
      .run();
    await insert("shared_workspaces", {
      install_id: b.installId,
      sealed: "test",
    });
    const signupId = await db
      .prepare("SELECT signup_id FROM staging_fixtures WHERE install_id=?")
      .bind(b.installId)
      .first<string>("signup_id");
    await db
      .prepare("UPDATE signups SET send_welcome=0 WHERE signup_id=?")
      .bind(signupId)
      .run();
    await db
      .prepare("UPDATE jobs SET workflow='provision_install' WHERE id=?")
      .bind(signupId)
      .run();
  }
  await db
    .prepare(
      "UPDATE staging_fixtures SET verified_at=?, verified_row_version=(SELECT row_version FROM installs WHERE id=install_id)",
    )
    .bind(staleAt)
    .run();
  await db
    .prepare(
      "UPDATE staging_fixture_sets SET revision=0, bindings='{}', prepared=?, prepared_at=?",
    )
    .bind(JSON.stringify(bindings), staleAt)
    .run();

  // Stale (> FRESH_MS) proof fails closed on prepare and acquire.
  expect(
    await fixtureRoute(caller, {
      action: "prepare",
      target,
      suite: "nightly",
    }),
  ).toMatchObject({ status: "pending" });
  expect(
    await fixtureRoute(caller, {
      action: "acquire",
      target,
      suite: "nightly",
      revision: 0,
    }),
  ).toMatchObject({ status: "pending" });
  expect(fetch).not.toHaveBeenCalled();

  // Cleared (NULL) proof also fails closed.
  await db
    .prepare(
      "UPDATE staging_fixtures SET verified_at=NULL WHERE role IN ('rl-busa','rl-busb','rl-agents')",
    )
    .run();
  await db
    .prepare("UPDATE staging_fixture_sets SET prepared=NULL, prepared_at=NULL")
    .run();
  expect(
    await fixtureRoute(caller, {
      action: "prepare",
      target,
      suite: "nightly",
    }),
  ).toMatchObject({ status: "pending" });
  expect(fetch).not.toHaveBeenCalled();

  // Routeless scheduler reconcileFixtures refreshes proof via its own public probe.
  const byApp = new Map(
    Object.values(bindings).map((b) => [
      `https://${b.slug}.${STAGING_APP}`,
      b.installId,
    ]),
  );
  const schedulerProbe = vi.fn(async (app: string) => {
    const installId = byApp.get(app);
    return installId
      ? Response.json({
          ok: true,
          testHooks: true,
          installId,
          version: target,
        })
      : new Response(null, { status: 503 });
  });
  expect(
    await reconcileFixtures(caller.env, Date.now(), { probe: schedulerProbe }),
  ).toBe("ready");
  expect(schedulerProbe).toHaveBeenCalledTimes(3);

  // Now fixtureRoute succeeds without making any fetch() call of its own.
  expect(
    await fixtureRoute(caller, {
      action: "prepare",
      target,
      suite: "nightly",
    }),
  ).toMatchObject({ status: "ready", revision: 0 });
  expect(
    await fixtureRoute(caller, {
      action: "acquire",
      target,
      suite: "nightly",
      revision: 0,
    }),
  ).toMatchObject({ status: "ready", revision: 1 });
  expect(fetch).not.toHaveBeenCalled();
});

it("legacy candidate path preserves observe without mutations and only waits on JOB_WAIT when a job is active", async () => {
  const { a } = await seed();
  const hold = vi.fn(async () => true);
  const JOB_WAIT = {
    idFromName: (name: string) => name as unknown as DurableObjectId,
    get: () => ({ hold, changed: async () => 0 }),
  };
  const caller = { ...a, env: { ...a.env, JOB_WAIT } };

  // Unrehearsed => observe, zero mutations, zero fetches, zero holds.
  expect(
    await fixtureRoute(caller, {
      action: "prepare",
      target,
      suite: "candidate",
      wait: true,
    }),
  ).toEqual({ status: "observe" });
  expect(
    await db
      .prepare("SELECT count(*) AS n FROM staging_fixture_sets")
      .first("n"),
  ).toBe(0);
  expect(hold).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();

  // Rehearsed + ready rl-a with no active job => ready without holding.
  await mark(REHEARSED);
  const rla = await verifiedRole("rl-a");
  const now = Date.now();
  await db
    .prepare(
      "UPDATE staging_fixtures SET verified_at=?, verified_row_version=(SELECT row_version FROM installs WHERE id=install_id)",
    )
    .bind(now)
    .run();
  const setBindings = JSON.stringify({ "rl-a": rla });
  await insert("staging_fixture_sets", {
    environment: "staging",
    target,
    revision: 1,
    bindings: setBindings,
    prepared: setBindings,
    prepared_at: now,
    published_target: target,
    updated_at: now,
  });
  expect(
    await fixtureRoute(caller, {
      action: "prepare",
      target,
      suite: "candidate",
      wait: true,
    }),
  ).toMatchObject({ status: "ready", revision: 1 });
  expect(hold).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();

  // Active queued job on rl-a => holds on JOB_WAIT and returns waiting.
  await seedJob(rla.installId, { kind: "upgrade", status: "queued" });
  expect(
    await fixtureRoute(caller, {
      action: "prepare",
      target,
      suite: "candidate",
      wait: true,
    }),
  ).toEqual({ status: "waiting" });
  expect(hold).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});

it("blocks isolated nightly prepare, recovery, acquire, and cutover at rev 0 when REDLINE_TASKS.version() mismatches, throws, or is missing, while keeping finish available", async () => {
  const { caller, start } = await runEnvironment();
  const now = Date.now();
  const retainedRoles = ["rl-busa", "rl-busb", "rl-agents"] as const;
  const nextBindings: Record<
    string,
    Awaited<ReturnType<typeof verifiedRole>>
  > = {};
  let ns = -8;
  for (const role of retainedRoles) {
    const old = await verifiedRole(role);
    await db
      .prepare(
        "UPDATE staging_fixtures SET repair='replace' WHERE install_id=?",
      )
      .bind(old.installId)
      .run();
    const fresh = await verifiedRole(role, old.installId, true);
    nextBindings[role] = fresh;
    ns -= 8;
    await db
      .prepare(
        "UPDATE installs SET topology='shared',owner_email=?,rl_ns=?,inputs_hash=(SELECT signup_id FROM signups WHERE install_id=?) WHERE id=?",
      )
      .bind(REDLINE_OWNER, ns, fresh.installId, fresh.installId)
      .run();
    await insert("shared_workspaces", {
      install_id: fresh.installId,
      sealed: "test",
    });
    const signupId = await db
      .prepare("SELECT signup_id FROM staging_fixtures WHERE install_id=?")
      .bind(fresh.installId)
      .first<string>("signup_id");
    await db
      .prepare("UPDATE signups SET send_welcome=0 WHERE signup_id=?")
      .bind(signupId)
      .run();
    await db
      .prepare("UPDATE jobs SET workflow='provision_install' WHERE id=?")
      .bind(signupId)
      .run();
    await seedJob(fresh.installId, {
      signup_id: signupId,
      kind: "redline_creds",
      workflow: "manage_install",
      status: "done",
      actor_kind: "oidc",
      actor_key: caller.principal.actorKey,
      request_id: pendingId(fresh.installId, 2, target),
      args: JSON.stringify({ revoke: true }),
    });
  }
  await db
    .prepare(
      "UPDATE staging_fixtures SET verified_at=?, verified_row_version=(SELECT row_version FROM installs WHERE id=install_id)",
    )
    .bind(now)
    .run();
  await db
    .prepare(
      "UPDATE staging_fixture_sets SET revision=0, bindings='{}', prepared=?, prepared_at=?",
    )
    .bind(JSON.stringify(nextBindings), now)
    .run();
  await insert("staging_fixture_coverage", {
    tag: target,
    suite: "nightly",
    state: "pending",
    revision: 0,
    run_id: "123-0",
    pending_since: 1,
    updated_at: 1,
  });

  for (const version of [
    async () => "1.41.0",
    async () => {
      throw new Error("no Worker");
    },
    undefined,
  ]) {
    const env = {
      ...caller.env,
      REDLINE_SHARED_ROLES: "1",
      REDLINE_TASKS: version ? { version } : undefined,
    };
    for (const action of [
      "prepare",
      "recovery",
      "acquire",
      "cutover",
    ] as const) {
      expect(
        await fixtureRoute(
          { ...caller, env },
          {
            action,
            target,
            suite: "nightly",
            ...(action === "acquire" || action === "cutover"
              ? { revision: 0 }
              : {}),
          },
        ),
      ).toEqual({ status: "blocked" });
    }
  }
  expect(start).not.toHaveBeenCalled();
  expect(
    await db
      .prepare("SELECT count(*) AS n FROM signups WHERE slug LIKE 'rl-n-%'")
      .first("n"),
  ).toBe(0);
  expect(
    await db
      .prepare("SELECT revision FROM staging_fixture_sets")
      .first("revision"),
  ).toBe(0);
  expect(fetch).not.toHaveBeenCalled();

  // Once REDLINE_TASKS matches, acquire publishes rev 1 and leases the run;
  // finish still works afterwards even if REDLINE_TASKS is missing/unavailable.
  const acquired = await fixtureRoute(
    {
      ...caller,
      env: { ...caller.env, REDLINE_SHARED_ROLES: "1" },
    },
    { action: "acquire", target, suite: "nightly", revision: 0 },
  );
  expect(acquired).toMatchObject({ status: "ready", revision: 1 });

  const finished = await fixtureRoute(
    {
      ...caller,
      env: {
        ...caller.env,
        REDLINE_SHARED_ROLES: "1",
        REDLINE_TASKS: undefined,
      },
    },
    { action: "finish", target, suite: "nightly", passed: false },
  );
  expect(finished).toMatchObject({ status: "failed" });
  expect(
    await db
      .prepare(
        "SELECT count(*) AS n FROM staging_fixture_leases WHERE released_at IS NULL",
      )
      .first("n"),
  ).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});
