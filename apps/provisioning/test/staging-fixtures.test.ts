import { TEST_MEMBER } from "@oa/provisioning-contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  BUS_TEST_SUSPENSION,
  generatedRole,
  REHEARSED,
  STAGING_APP,
  STAGING_CONTENT,
  spec,
} from "../../scheduler/src/provapi/fixture-registry.js";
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
it("restores only a stranded #1954 suspension after its test lease and any holds end", async () => {
  const { a } = await seed();
  await mark(REHEARSED);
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
    actor_key: principal.actorKey,
    actor_kind: "admin",
    request_id: "rl1234-1-busb-suspend",
    args: JSON.stringify({ reason: BUS_TEST_SUSPENSION }),
    created_at: 9,
    updated_at: 11,
  });
  const resumes = async () => {
    await fixtureRoute(a, body);
    return (
      await db.prepare("SELECT request_id FROM jobs WHERE kind='resume'").all()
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
});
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
