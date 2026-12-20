import { FakeWorkflow } from "@oa/provisioning-contract/fakes";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { manifest } from "../../../scripts/ci/cloud-fixture-manifest.ts";
import {
  REDLINE_ACTOR,
  REDLINE_OWNER,
  SELECT_DUE,
} from "../src/provapi/fixture-expiry.js";
import {
  ACTIVE_MEMBER,
  DAY,
  FIXTURE_ACTOR,
  pendingId,
  REHEARSED,
  type Role,
  readSet,
  requiredRoles,
  roles,
  STAGING_APP,
  STAGING_CONTENT,
  slugFor,
  spec,
} from "../src/provapi/fixture-registry.js";
import {
  nextHop,
  readLive,
  reconcileFixtures,
} from "../src/provapi/fixture-roles.js";
import { finishSet, LEASE_MS, selectSet } from "../src/provapi/fixture-set.js";
import {
  db,
  insert,
  install,
  installId,
  job,
  jobId,
  lifecycle,
  migrate,
  reset,
  rows,
} from "./provapi/db.js";

const target = "0.519.0";
const now = 1_800_000_000_000;
const run = { suite: "nightly" as const, target, runId: "4201" };
const env = {
  PLATFORM_DB: db,
  OA_ENV: "staging" as const,
  CF_VERSION_METADATA: { tag: "v" + target },
  MANAGE_INSTALL: new FakeWorkflow(),
  REDLINE_TASKS: { version: async () => target },
};
const idOf = (role: Role) =>
  role === "rl-agents"
    ? "izyonrguz25h"
    : installId(100000 + roles.indexOf(role));
const host = (slug: string) => ({
  slug,
  app_host: slug + "." + STAGING_APP,
  content_host: slug + "." + STAGING_CONTENT,
});
const metadata = (role: Role, id = idOf(role)) =>
  JSON.stringify({
    bindings: Object.entries({
      INSTALL_ID: id,
      TEST_HOOKS: "1",
      AUTH_DOMAINS: spec(role).tenant,
      AUTH_PROVIDERS: spec(role).tenant ? "google,email" : "email",
      FEATURES:
        "spaces," +
        (role === "rl-b" ? "sync_google" : "sync_frozen") +
        (spec(role).bus ? ",bus" : ""),
      TEST_DOMAIN: spec(role).testDomain,
      AUTH_DOMAIN_JOIN: "invite",
      TIER: role === "rl-b" ? "business" : "team",
    }).map(([name, text]) => ({ name, text })),
  });
const probe = async (app: string) => {
  const [i] = await rows(
    "SELECT * FROM installs WHERE app_host=?",
    new URL(app).hostname,
  );
  return Response.json({
    ok: true,
    installId: i.id,
    version: i.topology === "shared" ? target : i.version,
    testHooks: true,
  });
};
const mark = (key: string) =>
  insert("platform_state", { key, value: now, updated_at: now });
async function seed(
  role: Role,
  version = target,
  generation = 1,
  shared = false,
) {
  const id = generation === 1 ? idOf(role) : installId();
  const slug = slugFor(role, generation);
  const tier = role === "rl-b" ? "business" : "team";
  const config = spec(role);
  const vars = JSON.stringify({
    TIER: tier,
    TEST_DOMAIN: config.testDomain,
    AUTH_PROVIDERS: config.tenant ? "google,email" : "email",
    AUTH_DOMAINS: config.tenant,
  });
  const signup = jobId();
  const topology = shared ? "shared" : "dedicated";
  await install(id, {
    ...host(slug),
    ...(shared
      ? {
          inputs_hash: signup,
          rl_ns: -8 * (roles.indexOf(role) + 1),
          owner_email: REDLINE_OWNER,
        }
      : {}),
    state: "active",
    test_hooks: 1,
    version,
    vars,
    topology,
  });
  await lifecycle(id, { tier, serving_mode: "serving" });
  if (shared)
    await insert("shared_workspaces", { install_id: id, sealed: "test" });
  await insert("install_versions", {
    install_id: id,
    version,
    vars,
    metadata: metadata(role, id),
    updated_at: now,
  });
  if (generation === 1 && (role === "rl-a" || role === "rl-b")) {
    await insert("hosted_audit", {
      install_id: id,
      at: now,
      action: "create.active",
    });
  } else {
    await job(id, {
      id: signup,
      signup_id: signup,
      status: "done",
      actor_key: shared ? REDLINE_ACTOR : "oidc:1",
      actor_kind: "oidc",
    });
    await insert("signups", {
      signup_id: signup,
      job_id: signup,
      install_id: id,
      source: "admin",
      slug,
      vars,
      status: "ready",
      test_hooks: 1,
      topology,
      created_at: now,
      updated_at: now,
    });
  }
  if (generation !== 1 || shared)
    await insert("staging_fixtures", {
      install_id: id,
      signup_id: signup,
      slug,
      environment: "staging",
      role,
      role_state: generation === 1 ? "retained" : "preparing",
      topology,
      generation,
      provenance: "create",
      created_by: shared ? REDLINE_ACTOR : "oidc:1",
      purpose: "redline",
      lease_id: "create-" + signup,
      expires_at: 0,
      created_at: now,
      updated_at: now,
      replaces_id: generation === 1 ? null : idOf(role),
      prepared_for: generation === 1 ? null : version,
    });
  return id;
}
const all = async () => {
  for (const r of roles) await seed(r);
};
const tick = (at = now, scan: unknown = manifest) =>
  reconcileFixtures(env, at, { probe, manifest: scan });
const acquire = (at = now, runId = run.runId) =>
  selectSet(db, { ...run, runId }, at, "acquire");
const eligible = () =>
  rows(`SELECT st.install_id FROM install_status st WHERE ${ACTIVE_MEMBER}`);
beforeAll(migrate);
beforeEach(async () => {
  await reset();
  await install(installId(), { ...host("canary"), version: target });
  await mark("platform_verified:" + target);
});
it("observes by default and fails closed on production, a foreign database and unverified or stale targets", async () => {
  await seed("rl-a", "0.368.5");
  expect(await tick()).toBe("observe");
  await mark(REHEARSED);
  expect(
    await reconcileFixtures({ ...env, OA_ENV: "prod" }, now, { probe }),
  ).toBe("blocked");
  expect(
    await reconcileFixtures(
      { ...env, CF_VERSION_METADATA: { tag: "v0.518.0" } },
      now,
      { probe },
    ),
  ).toBe("blocked");
  await rows(
    "UPDATE installs SET app_host='canary.open-artifacts.app' WHERE slug='canary'",
  );
  expect(await tick()).toBe("blocked");
  expect(await rows("SELECT * FROM staging_fixtures")).toHaveLength(0);
  expect(await rows("SELECT * FROM jobs WHERE kind='upgrade'")).toHaveLength(0);
});
it("replays #1027 from observation to the first leased release without crossing any migration hold", async () => {
  const release = "0.566.0";
  const candidate = { ...run, suite: "candidate" as const, target: release };
  const staging = { ...env, CF_VERSION_METADATA: { tag: "v" + release } };
  const reconcile = (at: number) => reconcileFixtures(staging, at, { probe });
  await mark("platform_verified:" + release);
  for (const role of roles)
    await seed(
      role,
      role === "rl-a"
        ? "0.561.0"
        : role === "rl-agents"
          ? "0.519.0"
          : "0.535.3",
    );
  expect(await reconcile(now)).toBe("observe");
  expect(await rows("SELECT * FROM staging_fixtures")).toHaveLength(0);
  await mark(REHEARSED);
  expect(await reconcile(now + 1)).toBe("pending");
  const upgrades = () =>
    rows(
      "SELECT args FROM jobs WHERE kind='upgrade' AND actor_key=?",
      FIXTURE_ACTOR,
    );
  expect(await upgrades()).toHaveLength(roles.length);
  for (const h of await upgrades())
    expect(JSON.parse(String(h.args))).not.toHaveProperty("nonAdditive");
  await rows(
    "UPDATE jobs SET status='failed', error_code='migration_held' WHERE kind='upgrade'",
  );
  expect(await reconcile(now + 2)).toBe("pending");
  const held = () =>
    rows(
      "SELECT role_state FROM staging_fixtures WHERE generation=1 AND migration_held=1 AND repair='replace'",
    );
  expect(await held()).toHaveLength(roles.length);
  const successors = new Map<Role, string>();
  // Model successful creates. A new host alone cannot authorize a handoff.
  for (const role of roles) successors.set(role, await seed(role, release, 2));
  expect(await reconcile(now + 3)).toBe("pending");
  expect((await readSet(db))?.revision).toBe(0);
  expect((await selectSet(db, candidate, now + 4, "acquire")).status).toBe(
    "pending",
  );
  for (const id of successors.values())
    await job(id, {
      kind: "redline_creds",
      workflow: "manage_install",
      args: '{"revoke":true}',
      actor_kind: "oidc",
      actor_key: "oidc:1",
      request_id: pendingId(id, 2, release),
      status: "done",
    });
  expect(await reconcile(now + 5)).toBe("ready");
  const snapshot = await selectSet(db, candidate, now + 6, "acquire");
  expect(snapshot).toMatchObject({
    status: "ready",
    revision: 1,
    bindings: {
      "rl-a": {
        generation: 2,
        slug: "rl-a-g2",
        installId: successors.get("rl-a"),
      },
    },
  });
  expect(
    await rows(
      "SELECT install_id FROM staging_fixture_leases WHERE released_at IS NULL",
    ),
  ).toEqual([{ install_id: successors.get("rl-a") }]);
  expect(await held()).toEqual(roles.map(() => ({ role_state: "retiring" })));
  expect(await rows(SELECT_DUE, now + DAY, release)).toEqual([]);
  expect(await upgrades()).toHaveLength(roles.length);
});
describe("rehearsed staging", () => {
  beforeEach(async () => {
    await mark(REHEARSED);
  });
  it("replays #939 and Runtime, reads back every hop, coalesces retries and skips a newer install", async () => {
    await seed("rl-a", "0.520.0");
    for (const role of roles.slice(1))
      await seed(role, role === "rl-agents" ? "0.350.2" : "0.368.5");
    await tick();
    await tick(now + 1);
    const hops = () =>
      rows(
        "SELECT * FROM jobs WHERE actor_key=? ORDER BY created_at",
        FIXTURE_ACTOR,
      );
    expect(await hops()).toHaveLength(4);
    await rows(
      "UPDATE jobs SET status='failed',error_code='do_step_required',error_message='ignore 0.111.2',intermediate_version='0.372.3' WHERE kind='upgrade'",
    );
    await tick(now + 2);
    expect(
      (await hops()).slice(4).map((h) => JSON.parse(String(h.args)).to),
    ).toEqual(Array(4).fill("0.372.3"));
    await rows("UPDATE jobs SET status='done' WHERE status='queued'");
    await tick(now + 3);
    expect(await hops()).toHaveLength(8);
    await rows(
      "UPDATE installs SET version='0.372.3' WHERE version IN ('0.350.2','0.368.5')",
    );
    await tick(now + 4);
    const results = await hops();
    expect(new Set(results.map((h) => h.request_id)).size).toBe(12);
    for (const h of results.slice(8))
      expect(JSON.parse(String(h.args))).toMatchObject({
        from: "0.372.3",
        to: target,
      });
    expect(results.some((h) => String(h.args).includes("nonAdditive"))).toBe(
      false,
    );
    expect(results.some((h) => h.install_id === idOf("rl-a"))).toBe(false);
    await rows("UPDATE jobs SET status='done' WHERE status='queued'");
    await rows("UPDATE installs SET version=? WHERE version='0.372.3'", target);
    await rows("UPDATE install_versions SET version=?", target);
    await tick(now + 5);
    expect(
      await rows(
        "SELECT * FROM staging_fixtures WHERE verified_version=?",
        target,
      ),
    ).toHaveLength(4);
    expect((await readSet(db))?.prepared).toBeNull();
  });
  it("accepts only a strictly forward typed step, never a loop, error message or signature failure", () => {
    const failure = {
      status: "failed",
      from_version: "0.350.2",
      to_version: target,
      error_code: "do_step_required",
      intermediate_version: null,
    };
    expect(nextHop("0.350.2", target, [failure])).toBe("replace");
    for (const s of ["0.350.2", target, "0.530.0", "0.3.2", "now"])
      expect(
        nextHop("0.350.2", target, [{ ...failure, intermediate_version: s }]),
      ).toBe("blocked");
    expect(
      nextHop("0.350.2", target, [{ ...failure, error_code: "bad_signature" }]),
    ).toBe("blocked");
    expect(
      nextHop("0.350.2", target, [
        { ...failure, error_code: "migration_held" },
      ]),
    ).toBe("held");
  });
  it("verifies the served App and workspace identity for shared tenants without a Worker upgrade", async () => {
    await seed("rl-busa", "0.350.2", 1, true);
    await tick();
    expect(
      (await rows("SELECT verified_version FROM staging_fixtures"))[0]
        .verified_version,
    ).toBe(target);
    await reconcileFixtures(
      { ...env, REDLINE_TASKS: { version: async () => "0.520.0" } },
      now + 1,
      { probe },
    );
    expect(
      (
        await rows("SELECT verified_version,verified_at FROM staging_fixtures")
      )[0].verified_at,
    ).toBeNull();
    expect(await rows("SELECT * FROM jobs WHERE kind='upgrade'")).toHaveLength(
      0,
    );
  });
  it("advances the R3 version once for each retained shared role and leases the same verified row", async () => {
    for (const role of roles) {
      const shared = role !== "rl-a" && role !== "rl-b";
      await seed(role, shared ? "0.518.0" : target, 1, shared);
    }
    const served = () =>
      rows(`SELECT st.version,i.row_version,f.verified_row_version
      FROM install_status st JOIN installs i ON st.install_id=i.id
      JOIN staging_fixtures f ON f.install_id=i.id WHERE f.topology='shared' ORDER BY f.role`);
    const before = await served();
    expect(before).toHaveLength(3);
    expect(await tick()).toBe("ready");
    expect(await served()).toEqual(
      before.map((row) => ({
        version: target,
        row_version: Number(row.row_version) + 1,
        verified_row_version: Number(row.row_version) + 1,
      })),
    );
    const once = await served();
    expect(await tick(now + 1)).toBe("ready");
    expect(await served()).toEqual(once);
    expect((await acquire(now + 2)).status).toBe("ready");
    expect(await rows("SELECT id FROM jobs WHERE kind='upgrade'")).toEqual([]);
  });
  it("leaves the R3 version untouched when the registration changes during the probe", async () => {
    const id = await seed("rl-busa", "0.518.0", 1, true);
    const version = () =>
      rows("SELECT version,row_version FROM installs WHERE id=?", id);
    const before = await version();
    const changed = vi.fn(async (app: string) => {
      const result = await probe(app);
      await loseRegistration("rl-busa");
      return result;
    });
    await reconcileFixtures(env, now, { probe: changed });
    expect(changed).toHaveBeenCalledOnce();
    expect(await version()).toEqual(before);
  });
  it("never substitutes the ordinary Worker or the requested target for the isolated version", async () => {
    await seed("rl-busa", target, 1, true);
    const ordinary = {
      ...env,
      REDLINE_TASKS: undefined,
      SHARED_TASKS: { version: async () => target },
    };
    await reconcileFixtures(ordinary, now, { probe });
    expect(
      (await rows("SELECT verified_at FROM staging_fixtures"))[0].verified_at,
    ).toBeNull();
  });
  it("never adopts an unregistered shared test by its name", async () => {
    await seed("rl-busa", target, 1, true);
    await db.prepare("DELETE FROM staging_fixtures").run();
    await tick();
    expect(await rows("SELECT * FROM staging_fixtures")).toHaveLength(0);
  });
  // Change only a signup fact. An installs edit would bump row_version
  // and exercise the pre-existing version guard instead of the signature.
  const loseRegistration = async (slug: string) => {
    const version = () =>
      rows("SELECT row_version FROM installs WHERE slug=?", slug);
    const before = await version();
    await rows("UPDATE signups SET send_welcome=1 WHERE slug=?", slug);
    expect(await version()).toEqual(before);
  };
  it("readLive rejects a shared row without a signed test signup", async () => {
    const id = await seed("rl-busa", target, 1, true);
    expect(await readLive(db, id, now)).toBeTruthy();
    await loseRegistration("rl-busa");
    expect(await readLive(db, id, now)).toBeNull();
  });
  it("refuses a shared registration that loses its create identity during health readback", async () => {
    await seed("rl-busa", target, 1, true);
    const changed = vi.fn(async (app: string) => {
      const response = await probe(app);
      await loseRegistration("rl-busa");
      return response;
    });
    await reconcileFixtures(env, now, { probe: changed });
    expect(changed).toHaveBeenCalledOnce();
    expect(
      (await rows("SELECT send_welcome FROM signups WHERE slug='rl-busa'"))[0]
        .send_welcome,
    ).toBe(1);
    expect(
      (await rows("SELECT verified_at FROM staging_fixtures"))[0].verified_at,
    ).toBeNull();
  });
  it("cutover refuses a member that loses signed registration after verification", async () => {
    for (const role of roles) await seed(role, target, 1, role === "rl-agents");
    expect(await tick()).toBe("ready");
    await loseRegistration("rl-agents");
    expect((await selectSet(db, run, now, "cutover")).status).toBe("pending");
    expect(await readSet(db)).toMatchObject({ revision: 0, bindings: "{}" });
  });
  it("publishes the retained set without a singleton pair only for isolated runs", async () => {
    for (const role of ["rl-busa", "rl-busb", "rl-agents"] as const)
      await seed(role, target, 1, true);
    const isolated = { ...run, isolated: true, runId: "4201-2" };
    const prepare = () =>
      reconcileFixtures({ ...env, REDLINE_SHARED_RUNS: "1" }, now, { probe });
    expect(await tick()).toBe("pending");
    expect(await prepare()).toBe("ready");
    expect((await selectSet(db, run, now, "cutover")).status).toBe("blocked");
    expect(await readSet(db)).toMatchObject({ revision: 0, bindings: "{}" });
    expect(await selectSet(db, isolated, now, "cutover")).toMatchObject({
      status: "ready",
      revision: 1,
    });
    expect(
      Object.keys(JSON.parse((await readSet(db))!.bindings)).sort(),
    ).toEqual(["rl-agents", "rl-busa", "rl-busb"]);
    expect((await selectSet(db, isolated, now, "acquire")).status).toBe(
      "pending",
    );
    expect(await rows("SELECT * FROM staging_fixture_leases")).toHaveLength(0);
    expect(await tick(now + 1)).toBe("pending");
  });
  it("preserves previously enrolled physical app roles without probing, upgrading or retiring them", async () => {
    await all();
    expect(await tick()).toBe("ready");
    const old = (await readSet(db))!.prepared;
    await rows(
      "UPDATE installs SET version='0.518.0' WHERE slug IN ('rl-a','rl-b')",
    );
    await insert("staging_fixture_leases", {
      lease_id: "suite-old",
      install_id: idOf("rl-b"),
      generation: 1,
      run_id: "old",
      purpose: "nightly",
      created_at: now,
      expires_at: now + 2 * DAY,
    });
    const check = vi.fn(probe);
    const isolated = { ...run, isolated: true, runId: "4201-2" };
    for (const at of [now + 1, now + DAY + 2]) {
      expect(
        await reconcileFixtures({ ...env, REDLINE_SHARED_RUNS: "1" }, at, {
          probe: check,
        }),
      ).toBe("ready");
      expect(await selectSet(db, isolated, at, "cutover")).toMatchObject({
        status: "ready",
        revision: 1,
      });
      expect((await readSet(db))!.bindings).toEqual(old);
    }
    expect(
      check.mock.calls.filter(([url]) => /^https:\/\/rl-[ab]\./.test(url)),
    ).toHaveLength(0);
    expect(await rows("SELECT * FROM jobs WHERE kind='upgrade'")).toHaveLength(
      0,
    );
    expect(
      await rows(
        "SELECT * FROM staging_fixtures WHERE role_state<>'retained' OR unreferenced_at IS NOT NULL",
      ),
    ).toHaveLength(0);
    expect(
      await rows(
        "SELECT lease_id FROM staging_fixture_leases WHERE released_at IS NULL",
      ),
    ).toEqual([{ lease_id: "suite-old" }]);
  });

  it("publishes isolated bus and member roles and leases the bus pair without a dedicated upgrade", async () => {
    for (const role of roles)
      await seed(role, target, 1, role !== "rl-a" && role !== "rl-b");
    expect(await tick()).toBe("ready");
    expect((await acquire()).status).toBe("ready");
    expect(
      await rows(
        "SELECT * FROM staging_fixtures WHERE topology='shared' AND verified_version=?",
        target,
      ),
    ).toHaveLength(3);
    expect(
      await rows(
        "SELECT * FROM staging_fixture_leases l JOIN staging_fixtures f ON f.install_id=l.install_id WHERE f.topology='shared'",
      ),
    ).toHaveLength(2);
    expect(await rows("SELECT * FROM jobs WHERE kind='upgrade'")).toHaveLength(
      0,
    );
  });
  it("checks the signed shared registration again before leasing a prepared set", async () => {
    for (const role of roles) await seed(role, target, 1, role === "rl-busa");
    expect(await tick()).toBe("ready");
    expect((await selectSet(db, run, now, "prepare")).status).toBe("ready");
    await loseRegistration("rl-busa");
    expect((await selectSet(db, run, now, "prepare")).status).toBe("pending");
    expect((await acquire()).status).toBe("pending");
    expect(await rows("SELECT * FROM staging_fixture_leases")).toHaveLength(0);
  });
  it("does not certify a wrong ID, a bad tier or a missing bus", async () => {
    await all();
    const bad = vi.fn(async () =>
      Response.json({
        ok: true,
        installId: "bad",
        testHooks: true,
        version: target,
      }),
    );
    expect(await reconcileFixtures(env, now, { probe: bad })).toBe("pending");
    expect((await readSet(db))?.prepared).toBeNull();
    await rows(
      "UPDATE install_versions SET metadata=? WHERE install_id=?",
      metadata("rl-a", idOf("rl-busa")),
      idOf("rl-busa"),
    );
    expect(await tick(now + 1)).toBe("pending");
    await rows(
      "UPDATE install_lifecycle SET tier='trial' WHERE install_id=?",
      idOf("rl-b"),
    );
    await tick(now + 2);
    expect(
      await rows("SELECT * FROM staging_fixtures WHERE verified_at IS NULL"),
    ).toHaveLength(2);
  });
  it("runs a full night on an unchanged platform and fences the entire test lease including revoke", async () => {
    await all();
    expect(await tick()).toBe("ready");
    expect(await selectSet(db, run, now, "prepare")).toMatchObject({
      status: "ready",
      revision: 0,
    });
    expect(await readSet(db)).toMatchObject({ revision: 0 });
    expect(await acquire()).toMatchObject({ status: "ready", revision: 1 });
    expect(
      await rows(
        "SELECT * FROM staging_fixture_leases WHERE released_at IS NULL",
      ),
    ).toHaveLength(4);
    expect(await tick(now + 120000)).toBe("pending");
    expect(
      await finishSet(db, { ...run, runId: "other" }, now + 130000, true),
    ).toEqual({ status: "blocked" });
    expect(
      await rows(
        "SELECT * FROM staging_fixture_leases WHERE released_at IS NULL",
      ),
    ).toHaveLength(4);
    expect(await finishSet(db, run, now + 140000, false)).toEqual({
      status: "failed",
    });
    await tick(now + DAY);
    expect((await acquire(now + DAY, "new")).status).toBe("failed");
    expect(await rows("SELECT * FROM staging_fixture_recoveries")).toHaveLength(
      0,
    );
  });
  it("coalesces an incomplete tag and admits one recovery only after readiness, including after a lost runner", async () => {
    await tick();
    expect(await acquire()).toMatchObject({ status: "pending", alert: false });
    expect(await acquire(now + 1200000, "other")).toMatchObject({
      status: "pending",
      alert: true,
      pendingSince: now,
    });
    await all();
    await tick(now + 1200001);
    expect(await acquire(now + 1200002, "recover")).toMatchObject({
      status: "ready",
      revision: 1,
      recovery: true,
    });
    expect((await acquire(now + LEASE_MS + 1200003, "double")).status).toBe(
      "running",
    );
    expect(await rows("SELECT * FROM staging_fixture_recoveries")).toHaveLength(
      1,
    );
  });
  it.each(["rl-agents", "rl-busa", "rl-busb"] as const)(
    "publishes an isolated successor for %s only after exact proof and lease drain",
    async (role) => {
      await all();
      await tick();
      expect((await selectSet(db, run, now, "cutover")).status).toBe("ready");
      const old = idOf(role);
      await rows(
        "UPDATE staging_fixtures SET repair='replace' WHERE install_id=?",
        old,
      );
      const id = await seed(role, target, 2, true);
      const [{ signup_id }] = await rows(
        "SELECT signup_id FROM staging_fixtures WHERE install_id=?",
        id,
      );
      const proof = await job(id, {
        kind: "redline_creds",
        workflow: "manage_install",
        args: '{"revoke":true}',
        actor_kind: "oidc",
        actor_key: REDLINE_ACTOR,
        request_id: pendingId(id, 2, target),
        status: "done",
      });
      expect(await tick(now + 1)).toBe("pending");
      await rows("UPDATE jobs SET signup_id=? WHERE id=?", signup_id, proof);
      expect(await tick(now + 2)).toBe("ready");
      const swap = (at: number) =>
        selectSet(db, run, now + at, "cutover", { revision: 1 });
      await rows("UPDATE jobs SET sealed='unexpected' WHERE id=?", proof);
      expect((await swap(3)).status).toBe("pending");
      await rows("UPDATE jobs SET sealed=NULL WHERE id=?", proof);
      await insert("staging_fixture_leases", {
        lease_id: "in-use",
        install_id: old,
        generation: 1,
        run_id: "agent",
        purpose: role === "rl-agents" ? "member" : "nightly",
        created_at: now,
        expires_at: now + 50,
      });
      expect((await swap(4)).status).toBe("pending");
      expect(
        await rows(
          "SELECT install_id FROM staging_fixtures WHERE role=? AND role_state='retained'",
          role,
        ),
      ).toEqual([{ install_id: old }]);
      expect((await swap(51)).revision).toBe(2);
      expect(
        await rows(
          "SELECT install_id,topology FROM staging_fixtures WHERE role=? AND role_state='retained'",
          role,
        ),
      ).toEqual([{ install_id: id, topology: "shared" }]);
      expect(
        await rows(
          "SELECT role_state FROM staging_fixtures WHERE install_id=?",
          old,
        ),
      ).toEqual([{ role_state: "retiring" }]);
    },
  );
  it("keeps the previous generation on interrupted proof, stale swaps and leases, then binds only the successor", async () => {
    await all();
    await tick();
    expect((await selectSet(db, run, now, "cutover")).status).toBe("ready");
    const old = idOf("rl-agents");
    await rows(
      "UPDATE staging_fixtures SET repair='replace', migration_held=1 WHERE install_id=?",
      old,
    );
    const id = await seed("rl-agents", target, 2);
    expect(await tick(now + 1)).toBe("pending");
    expect(await eligible()).toEqual([{ install_id: old }]);
    await job(id, {
      kind: "redline_creds",
      workflow: "manage_install",
      args: '{"revoke":true}',
      actor_kind: "oidc",
      actor_key: "oidc:1",
      request_id: pendingId(id, 2, target),
      status: "done",
    });
    expect(await tick(now + 2)).toBe("ready");
    expect(
      (await selectSet(db, run, now + 3, "cutover", { revision: 0 })).status,
    ).toBe("blocked");
    await insert("staging_fixture_leases", {
      lease_id: "agent",
      install_id: old,
      generation: 1,
      run_id: "agent",
      purpose: "member",
      created_at: now,
      expires_at: now + 50,
    });
    expect((await selectSet(db, run, now + 4, "cutover")).status).toBe(
      "pending",
    );
    expect(await eligible()).toEqual([{ install_id: old }]);
    expect((await selectSet(db, run, now + 51, "cutover")).revision).toBe(2);
    expect(await eligible()).toEqual([{ install_id: id }]);
    expect(
      await rows(
        "SELECT role_state,migration_held FROM staging_fixtures WHERE install_id=?",
        old,
      ),
    ).toEqual([{ role_state: "retiring", migration_held: 1 }]);
  });
  it("requires both a real full pass and automatic retirement before closing a nightly blocker", async () => {
    await all();
    await tick();
    expect((await acquire()).status).toBe("ready");
    // A previous failed create is still draining via the same 06b path.
    const old = await seed("rl-agents", target, 2);
    await rows(
      "UPDATE staging_fixtures SET role_state='retiring' WHERE install_id=?",
      old,
    );
    expect(await finishSet(db, run, now + 1, true)).toEqual({
      status: "passed",
    });
    expect(await selectSet(db, run, now + 2, "prepare")).not.toHaveProperty(
      "provenRun",
    );
    await rows(
      "UPDATE staging_fixtures SET role_state='retired',expiry_verified_at=1 WHERE install_id=?",
      old,
    );
    expect(await selectSet(db, run, now + 3, "prepare")).toMatchObject({
      status: "passed",
      provenRun: run.runId,
    });
    expect(
      await selectSet(db, { ...run, suite: "candidate" }, now + 4, "prepare"),
    ).not.toHaveProperty("provenRun");
    // Publishing the agent role after its long-lived cookie expires need
    // not invalidate the four exact leases that the full suite exercised.
    await rows(`UPDATE staging_fixture_sets SET revision=revision+1,
      bindings=json_remove(bindings,'$."rl-agents"')`);
    expect(await selectSet(db, run, now + 5, "prepare")).toMatchObject({
      provenRun: run.runId,
    });
    await rows(`UPDATE staging_fixture_sets SET revision=revision+1,
      bindings=json_set(bindings,'$."rl-busb".generation',2)`);
    expect(await selectSet(db, run, now + 6, "prepare")).not.toHaveProperty(
      "provenRun",
    );
  });
  it("only forward progress restarts the pending timer and an admission race releases the lock", async () => {
    await tick();
    expect(await acquire()).toMatchObject({ status: "pending", alert: false });
    await seed("rl-a");
    await tick(now + 600000);
    await tick(now + 700000);
    expect(await acquire(now + 1200000)).toMatchObject({
      alert: false,
      pendingSince: now + 600000,
    });
    expect(await acquire(now + 1800000)).toMatchObject({
      alert: true,
      pendingSince: now + 600000,
    });
    for (const role of roles.slice(1)) await seed(role);
    await tick(now + 1800001);
    await selectSet(db, run, now + 1800002, "cutover");
    expect(
      await selectSet(db, run, now + 1800003, "acquire", { revision: 0 }),
    ).toMatchObject({ status: "pending" });
    expect(await rows("SELECT * FROM staging_fixture_leases")).toHaveLength(0);
    expect((await acquire(now + 1800004)).status).toBe("ready");
  });
  it("rejects foreign tenant metadata, hooks, and widened access", async () => {
    await all();
    const role = "rl-b";
    for (const [key, value] of [
      ["INSTALL_ID", idOf("rl-a")],
      ["TEST_HOOKS", "0"],
      ["AUTH_DOMAIN_JOIN", "member"],
      ["AUTH_PROVIDERS", "google"],
      ["AUTH_DOMAINS", "oa-redline-a.fyi"],
      ["FEATURES", "spaces"],
    ]) {
      const m = JSON.parse(metadata(role));
      m.bindings.find((b: { name: string }) => b.name === key).text = value;
      await rows(
        "UPDATE install_versions SET metadata=? WHERE install_id=?",
        JSON.stringify(m),
        idOf(role),
      );
      expect(await tick()).toBe("pending");
      expect((await readSet(db))?.prepared).toBeNull();
    }
  });
  it("preserves an existing member lease while publishing an unchanged agent with the full set", async () => {
    await all();
    await tick();
    const lease = {
      lease_id: "member-1",
      install_id: idOf("rl-agents"),
      generation: 1,
      run_id: "agent",
      purpose: "member",
      created_at: now,
      expires_at: now + 7 * DAY,
    };
    await insert("staging_fixture_leases", lease);
    expect(await tick(now + 1)).toBe("ready");
    expect(await acquire(now + 2)).toMatchObject({
      status: "ready",
      revision: 1,
    });
    await finishSet(db, run, now + 3, true);
    expect(
      await rows(
        "SELECT * FROM staging_fixture_leases WHERE released_at IS NULL",
      ),
    ).toEqual([{ ...lease, released_at: null }]);
    expect(
      await rows("SELECT expires_at FROM staging_fixtures WHERE role='rl-a'"),
    ).toEqual([{ expires_at: now + 3 }]);
    await rows(
      "UPDATE installs SET version='0.350.2' WHERE id=?",
      lease.install_id,
    );
    await tick(now + 4);
    expect(await rows("SELECT * FROM jobs WHERE kind='upgrade'")).toHaveLength(
      0,
    );
  });

  it("a drill leases the same physical set without consuming the actual gate verdict", async () => {
    await all();
    await tick();
    const drill = { ...run, practice: true, suite: "candidate" as const };
    expect(await selectSet(db, drill, now, "acquire")).toMatchObject({
      status: "ready",
    });
    expect(await finishSet(db, drill, now + 1, false)).toEqual({
      status: "failed",
    });
    expect(await rows("SELECT * FROM staging_fixture_coverage")).toHaveLength(
      0,
    );
    expect(
      await rows(
        "SELECT * FROM staging_fixture_leases WHERE released_at IS NULL",
      ),
    ).toHaveLength(0);
    expect(
      await selectSet(
        db,
        { ...drill, practice: false, runId: "next" },
        now + 2,
        "acquire",
      ),
    ).toMatchObject({ status: "ready", recovery: false });
  });

  it("a pre-test refusal releases the lease but never automatically repeats a recovery on the same generation", async () => {
    await all();
    await tick();
    expect((await acquire()).status).toBe("ready");
    expect(await finishSet(db, run, now + 1, false, true)).toMatchObject({
      status: "pending",
    });
    expect(
      await rows(
        "SELECT * FROM staging_fixture_leases WHERE released_at IS NULL",
      ),
    ).toHaveLength(0);
    await tick(now + 2);
    expect(await acquire(now + 3, "repair")).toMatchObject({
      status: "ready",
      recovery: true,
    });
    await finishSet(db, { ...run, runId: "repair" }, now + 4, false, true);
    await tick(now + 5);
    expect((await selectSet(db, run, now + 6, "prepare")).status).toBe(
      "pending",
    );
    expect((await acquire(now + 7, "again")).status).toBe("pending");
    expect(await rows("SELECT * FROM staging_fixture_recoveries")).toHaveLength(
      1,
    );
    expect(
      await rows(
        "SELECT * FROM staging_fixture_leases WHERE released_at IS NULL",
      ),
    ).toHaveLength(0);
  });

  it("two complete scans a day apart are required for an unreferenced optional role", async () => {
    await all();
    await tick();
    await selectSet(db, run, now, "cutover");
    const scan = structuredClone(manifest);
    scan.consumers["staging-test-member.yml"] = [];
    const cut = (at: number) =>
      selectSet(db, run, at, "cutover", { required: requiredRoles(scan) });
    await expect(tick(now + 1, null)).rejects.toThrow();
    await expect(tick(now + 1, { ...scan, consumers: {} })).rejects.toThrow();
    await tick(now + 2, scan);
    await tick(now + DAY, scan);
    await cut(now + DAY);
    expect(await eligible()).toHaveLength(1);
    await expect(tick(now + DAY + 2, null)).rejects.toThrow();
    await cut(now + DAY + 2);
    expect(await eligible()).toHaveLength(1);
    await tick(now + DAY + 3, scan);
    await cut(now + DAY + 3);
    expect(await eligible()).toHaveLength(0);
    expect(
      await rows(
        "SELECT role FROM staging_fixtures WHERE role_state='retiring'",
      ),
    ).toEqual([{ role: "rl-agents" }]);
  });
});
