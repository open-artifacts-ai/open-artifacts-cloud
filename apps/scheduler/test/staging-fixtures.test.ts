import { FakeWorkflow } from "@oa/provisioning-contract/fakes";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKFILL,
  DISPOSABLE_GRACE_MS,
  type ExpiryRow,
  FIXTURE_OWNER,
  KEEP,
  LEGACY_MS,
  MAX_ATTEMPTS,
  REDLINE_ACTOR,
  REDLINE_OWNER,
  RUN_MS,
  renewFixture,
  SELECT_DUE,
  STAGING_ORIGIN,
} from "../src/provapi/fixture-expiry.js";
import {
  DAY,
  EXPIRY_SWITCH,
  FIXTURE_ACTOR,
  fixtureMode,
  REHEARSED,
  STAGING_APP,
  STAGING_CONTENT,
} from "../src/provapi/fixture-registry.js";
import { insertFixtureExpiry } from "../src/provapi/jobs.js";
import { purgeDue } from "../src/provapi/purge.js";
import {
  dryRunExpiry,
  EXPIRY_PASS_KEY,
  expiryPass,
} from "../src/provapi/staging-fixtures.js";
import { getState } from "../src/provapi/state.js";
import { sweep } from "../src/provapi/sweep.js";
import { fleetWake } from "../src/provapi/wake.js";
import { wakeBatch } from "./provapi/batch.js";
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

const NOW = 1_800_000_000_000;
const host = (slug: string) => ({
  slug,
  app_host: slug + "." + STAGING_APP,
  content_host: slug + "." + STAGING_CONTENT,
});
const env = {
  OA_ENV: "staging" as const,
  PLATFORM_DB: db,
  AUTH_BROKER_ORIGIN: "https://auth." + STAGING_APP,
  CF_VERSION_METADATA: { id: "test", tag: "v1.2.3", timestamp: "" },
  MANAGE_INSTALL: new FakeWorkflow(),
  PROVISION_INSTALL: new FakeWorkflow(),
};
const tick = (now = NOW) => expiryPass(env, now);
const mark = (key: string) =>
  insert("platform_state", { key, value: NOW, updated_at: NOW });
const jobs = () =>
  rows(
    "SELECT * FROM jobs WHERE actor_key=? ORDER BY created_at",
    FIXTURE_ACTOR,
  );
const due = async (now = NOW) =>
  (await db.prepare(SELECT_DUE).bind(now, "1.2.3").all<ExpiryRow>()).results;

async function seed(
  slug: string,
  opts: {
    legacy?: boolean;
    shared?: boolean;
    failed?: "allocated" | "unallocated";
    expires?: number;
    actor?: string;
    purpose?: string;
    hooks?: boolean;
    run?: string;
  } = {},
) {
  const id = installId();
  const signup = jobId();
  const shared = opts.shared ?? slug.startsWith("mt-");
  const hooks = Number(opts.hooks ?? !shared);
  const topology = shared ? "shared" : "dedicated";
  const actor =
    opts.actor ??
    (shared
      ? "admin:test@example.com"
      : slug.startsWith("t-")
        ? REDLINE_ACTOR + ":test-install:123:" + "A".repeat(43)
        : REDLINE_ACTOR);
  const created = NOW - 30 * DAY;
  const vars = JSON.stringify(hooks ? { TEST_DOMAIN: "oa-redline-a.fyi" } : {});
  if (opts.failed !== "unallocated") {
    await install(id, {
      ...host(slug),
      state: opts.failed ? "creating" : "active",
      topology,
      test_hooks: hooks,
      vars,
      owner_email: slug.startsWith("rl-") ? REDLINE_OWNER : FIXTURE_OWNER,
      inputs_hash: signup,
      version: "1.2.3",
      ...(shared ? { rl_ns: -8 * Number.parseInt(id.slice(1), 36) } : {}),
    });
    if (shared)
      await insert("shared_workspaces", { install_id: id, sealed: "private" });
  }
  await lifecycle(id, {
    serving_mode: opts.failed ? "unmapped" : "serving",
    created_at: created,
  });
  await insert("signups", {
    signup_id: signup,
    job_id: signup,
    source: "admin",
    slug,
    vars,
    topology,
    install_id: opts.failed === "unallocated" ? null : id,
    test_hooks: hooks,
    status: opts.failed ? "failed" : "ready",
    created_at: created,
    updated_at: created,
  });
  await job(id, {
    id: signup,
    signup_id: signup,
    actor_key: actor,
    actor_kind: actor.split(":")[0],
    status: opts.failed ? "failed" : "done",
    created_at: created,
  });
  if (opts.failed)
    await insert("signup_secret", {
      signup_id: signup,
      owner_email: slug.startsWith("rl-") ? REDLINE_OWNER : FIXTURE_OWNER,
    });
  const expires = opts.expires ?? NOW - 1;
  if (!opts.legacy)
    await insert("staging_fixtures", {
      environment: "staging",
      install_id: id,
      signup_id: signup,
      slug,
      topology,
      created_by: actor,
      provenance: "create",
      purpose: opts.purpose ?? (slug.startsWith("rl-") ? "run" : "interactive"),
      run_id: opts.run ?? (slug.startsWith("rl-") ? "123-1" : "123"),
      generation: 1,
      lease_id: "admitted-" + signup,
      expires_at: expires,
      created_at: created,
      updated_at: created,
      role_state: "disposable",
    });
  return { id, signup, actor };
}

beforeAll(migrate);
beforeEach(async () => {
  await reset();
  env.MANAGE_INSTALL = new FakeWorkflow();
  await install(installId(), host("canary"));
  await mark("platform_verified:1.2.3");
  await mark(REHEARSED);
  await insert("platform_state", {
    key: EXPIRY_SWITCH,
    value: 1,
    updated_at: NOW,
  });
});

describe("staging fixture expiry", () => {
  it("observes exactly the three test families without mutation, then starts once even under overlapping ticks", async () => {
    for (const slug of ["t-foo", "rl-n-123-1", "mt-test-bar"]) await seed(slug);
    expect(await dryRunExpiry(env, STAGING_ORIGIN, NOW)).toMatchObject({
      mode: "active",
      missed: true,
      unclassified: 0,
      backfill: 0,
      eligible: 3,
      due: 3,
      deferred: 0,
      oldestOverdueMs: 1,
      retired: 0,
      verifiedPurged: 0,
      unverifiedPurges: 0,
      phases: { delete: 3, purge: 0, discard: 0 },
    });
    expect(await jobs()).toEqual([]);
    expect(await getState(db, EXPIRY_PASS_KEY)).toBeNull();
    await Promise.all([tick(), tick()]);
    expect((await jobs()).map((j) => j.kind)).toEqual([
      "delete",
      "delete",
      "delete",
    ]);
    expect(env.MANAGE_INSTALL.created).toHaveLength(3);
    expect(await getState(db, EXPIRY_PASS_KEY)).toBe(NOW);
    expect(await dryRunExpiry(env, STAGING_ORIGIN, NOW + 1)).toMatchObject({
      missed: false,
    });
    expect(await tick()).toBe("recent");
    expect(await dryRunExpiry(env, STAGING_ORIGIN, NOW + 360000)).toMatchObject(
      { missed: true, oldestOverdueMs: 0 },
    );
  });
  it("keeps expiry in preview while rehearsed roles are active, even on a missed-pass wake", async () => {
    const { id } = await seed("t-registered");
    const legacy = await seed("t-legacy", { legacy: true });
    const [candidate] = await due();
    await rows("DELETE FROM platform_state WHERE key=?", EXPIRY_SWITCH);
    expect(await fixtureMode(db, "1.2.3")).toBe("active");
    expect(await dryRunExpiry(env, STAGING_ORIGIN, NOW)).toMatchObject({
      mode: "observe",
      due: 1,
      backfill: 1,
      missed: true,
    });
    const wake = wakeBatch([1], NOW, { kind: "staging_install_ttl" });
    expect(await fleetWake(wake.batch, env, NOW)).toBe("ok");
    expect(await getState(db, EXPIRY_PASS_KEY)).toBe(NOW);
    expect(await insertFixtureExpiry(env, candidate, NOW)).toBeNull();
    await db.prepare(BACKFILL).bind(NOW).run();
    expect(
      await rows(
        "SELECT 1 FROM staging_fixtures WHERE install_id=?",
        legacy.id,
      ),
    ).toEqual([]);
    expect(await jobs()).toEqual([]);
    expect(env.MANAGE_INSTALL.created).toHaveLength(0);
    for (const value of [0, 2]) {
      await rows(
        "INSERT OR REPLACE INTO platform_state(key,value,updated_at) VALUES (?,?,?)",
        EXPIRY_SWITCH,
        value,
        NOW,
      );
      expect(await tick(NOW + value + 1)).toBe("observe");
    }
    expect(await jobs()).toEqual([]);
    await rows("UPDATE platform_state SET value=1 WHERE key=?", EXPIRY_SWITCH);
    expect(await tick(NOW + 120000)).toBe("active");
    expect(await jobs()).toMatchObject([{ install_id: id, kind: "delete" }]);
    expect(
      await rows(
        "SELECT install_id FROM staging_fixtures WHERE install_id=?",
        legacy.id,
      ),
    ).toEqual([{ install_id: legacy.id }]);
  });
  it("retires only signed, registered run workspaces while every other duty observes", async () => {
    const run = { shared: true, hooks: true, actor: REDLINE_ACTOR };
    // Older due rows of every other family fill more than one page.
    for (let i = 0; i < 21; i++)
      await seed("t-old" + i, { expires: NOW - 10 * DAY });
    await seed("rl-n-dedicated");
    await seed("rl-n-c-123-1", run);
    await seed("rl-n-a-123-2", run);
    await seed("rl-n-b-7-1", { ...run, run: "7-1", expires: NOW + 1 });
    const { id } = await seed("rl-n-a-123-1", run);
    const fresh = await seed("rl-n-123-1", run);
    await rows(
      "DELETE FROM platform_state WHERE key<>'platform_verified:1.2.3'",
    );
    expect(await fixtureMode(db, "1.2.3", "roles")).toBe("observe");
    expect(await fixtureMode(db, "1.2.3", "expiry")).toBe("observe");
    expect(await fixtureMode(db, "1.2.3", "runs")).toBe("active");
    expect(await fixtureMode(db, "1.2.3", "interactive")).toBe("active");
    expect(await tick()).toBe("observe");
    expect(
      (await jobs()).map((j) => ({ install_id: j.install_id, kind: j.kind })),
    ).toEqual(
      expect.arrayContaining([
        { install_id: id, kind: "delete" },
        { install_id: fresh.id, kind: "delete" },
      ]),
    );
    expect(await jobs()).toHaveLength(2);
    expect(env.MANAGE_INSTALL.created).toHaveLength(2);
    const page = await due();
    expect(page.length).toBe(20);
    for (const f of page) {
      if (f.install_id !== id && f.install_id !== fresh.id)
        expect(await insertFixtureExpiry(env, f, NOW)).toBeNull();
    }
    expect(await jobs()).toHaveLength(2);
  });
  it.each([
    ["staging_fixtures", "operator_hold=1"],
    ["staging_fixtures", "migration_held=1"],
    ["installs", "owner_email='ordinary@example.test'"],
    ["installs", "test_hooks=0"],
    ["signups", "owner_sub='a'"],
    ["install_lifecycle", "suspended_at=1"],
  ])("never retires a run workspace after %s SET %s", async (table, set) => {
    const { id } = await seed("rl-n-a-123-1", {
      shared: true,
      hooks: true,
      actor: REDLINE_ACTOR,
    });
    await rows(
      "DELETE FROM platform_state WHERE key<>'platform_verified:1.2.3'",
    );
    const [f] = await due();
    expect(f.install_id).toBe(id);
    await rows(
      `UPDATE ${table} SET ${set} WHERE ${table === "installs" ? "id" : "install_id"}=?`,
      id,
    );
    expect(await insertFixtureExpiry(env, f, NOW)).toBeNull();
    await tick();
    expect(await jobs()).toEqual([]);
  });
  it("never enrolls a personal shared workspace by prefix when expiry is enabled", async () => {
    const token = jobId();
    const opts = { shared: true, legacy: true, actor: "token:" + token };
    const personal = await seed("t-personal", opts);
    const fixture = await seed("t-fixture", opts);
    await rows(
      "UPDATE jobs SET token_id=? WHERE id IN (?,?)",
      token,
      personal.signup,
      fixture.signup,
    );
    await rows(
      "UPDATE installs SET owner_email='personal@example.test' WHERE id=?",
      personal.id,
    );
    expect(await dryRunExpiry(env, STAGING_ORIGIN, NOW)).toMatchObject({
      mode: "active",
      backfill: 1,
      unclassified: 1,
      unclassifiedByReason: { unprovenLegacy: 1 },
    });
    await db.prepare(BACKFILL).bind(NOW).run();
    expect(await rows("SELECT install_id FROM staging_fixtures")).toEqual([
      { install_id: fixture.id },
    ]);
    expect((await due(NOW + LEGACY_MS)).map((f) => f.install_id)).toEqual([
      fixture.id,
    ]);
  });
  it("refuses a production mt decoy, wrong origin, wrong DB, missing rehearsal and stale platform", async () => {
    await seed("mt-test-decoy");
    expect(await expiryPass({ ...env, OA_ENV: "prod" }, NOW)).toBe("blocked");
    expect(
      await expiryPass(
        { ...env, AUTH_BROKER_ORIGIN: "https://auth.open-artifacts.app" },
        NOW,
      ),
    ).toBe("blocked");
    expect(
      await expiryPass(
        {
          ...env,
          CF_VERSION_METADATA: { ...env.CF_VERSION_METADATA, tag: "v9.9.9" },
        },
        NOW,
      ),
    ).toBe("blocked");
    await rows("DELETE FROM platform_state WHERE key=?", REHEARSED);
    expect(await tick()).toBe("observe");
    await mark(REHEARSED);
    await rows(
      "UPDATE installs SET app_host='canary.open-artifacts.app' WHERE slug='canary'",
    );
    expect(await tick(NOW + 1)).toBe("blocked");
    expect(await jobs()).toEqual([]);
  });
  it("releases a stalled pass without a heartbeat and resumes on the next tick", async () => {
    const { id } = await seed("t-budget");
    let ms = 0;
    await expect(
      expiryPass(env, NOW, { budgetMs: 3, clock: () => ms++ }),
    ).rejects.toThrow();
    expect(await getState(db, EXPIRY_PASS_KEY)).toBeNull();
    expect(await jobs()).toEqual([]);
    await tick(NOW + 120000);
    expect(await jobs()).toMatchObject([{ install_id: id, kind: "delete" }]);
  });
  it("deduplicates monitor requests and retries only a missed scheduler pass, with no supplied target", async () => {
    const { id } = await seed("t-wake");
    const request = { kind: "staging_install_ttl" };
    for (const bound of [{ ...env, OA_ENV: "prod" as const }, env]) {
      const { batch, acked } = wakeBatch(
        [1, 1],
        NOW,
        bound === env ? { ...request, id } : request,
      );
      await fleetWake(batch, bound, NOW);
      expect(acked).toEqual([0, 1]);
      expect(await jobs()).toEqual([]);
    }
    const { batch, acked } = wakeBatch([1, 1], NOW, request);
    expect(await fleetWake(batch, env, NOW)).toBe("ok");
    expect(acked).toEqual([0, 1]);
    expect(await jobs()).toMatchObject([{ install_id: id, kind: "delete" }]);
    await seed("rl-n-1234");
    await fleetWake(wakeBatch([1], NOW + 1, request).batch, env, NOW + 1);
    expect(await jobs()).toHaveLength(1);
    await fleetWake(
      wakeBatch([1], NOW + 600000, request).batch,
      env,
      NOW + 600000,
    );
    expect(await jobs()).toHaveLength(2);
  });
  it("blocks all protected names and loose prefixes, even with fabricated registry entries", async () => {
    expect(KEEP).toEqual([
      "rl-a",
      "rl-b",
      "rl-busa",
      "rl-busb",
      "rl-agents",
      "canary",
      "leo",
      "leo-1click",
      "m2-walk",
      "mt-stage1-a",
    ]);
    for (const slug of [
      ...KEEP.filter((s) => s !== "canary"),
      "mt-real",
      "mt-test",
      "rl-name",
      "rl-a-g2",
      "t",
      "bus123",
      "tenant",
    ])
      await seed(slug);
    await seed("t-other", { actor: "user:ordinary" });
    await seed("t-bad", { actor: "oidc:1:test-install:123:" + "A".repeat(43) });
    await seed("rl-n-test", { actor: "oidc:11" });
    const ordinary = await seed("mt-test-user");
    await rows(
      "UPDATE installs SET owner_email='me@example.com' WHERE id=?",
      ordinary.id,
    );
    await tick();
    expect(await jobs()).toEqual([]);
  });
  it("separates missing evidence from invalid due rows without starting expiry", async () => {
    await rows("DELETE FROM platform_state WHERE key=?", REHEARSED);
    await seed("rl-n-123-1");
    await seed("t-unknown", { legacy: true, actor: "user:untested" });
    await install(installId(), host("t-orphan"));
    expect(await dryRunExpiry(env, STAGING_ORIGIN, NOW)).toMatchObject({
      mode: "observe",
      unclassified: 2,
      unclassifiedByReason: {
        unprovenLegacy: 1,
        missingLifecycle: 1,
        mismatchedRegistration: 0,
        invalidPageRows: 0,
      },
      phases: { delete: 1 },
    });
    const mismatch = await seed("t-drift");
    await rows(
      "UPDATE signups SET send_welcome=1 WHERE signup_id=?",
      mismatch.signup,
    );
    await seed("t-invalid", { expires: NOW - 0.5 });
    expect(await dryRunExpiry(env, STAGING_ORIGIN, NOW)).toMatchObject({
      unclassified: 4,
      unclassifiedByReason: { mismatchedRegistration: 1, invalidPageRows: 1 },
      phases: { delete: 1 },
    });
    expect(await jobs()).toEqual([]);
  });
  it("revisits unknown provenance and backfills from creator activity, never creation, probes or the label", async () => {
    const old = await seed("t-old", { legacy: true });
    const fresh = await seed("t-no-activity", { legacy: true });
    const unknown = await seed("rl-n-unknown", {
      legacy: true,
      actor: "user:not-a-test",
    });
    await job(old.id, {
      kind: "redline_creds",
      actor_key: old.actor,
      actor_kind: "oidc",
      status: "done",
      finished_at: NOW - LEGACY_MS,
    });
    await rows(
      "UPDATE install_lifecycle SET health_at=?,updated_at=?",
      NOW,
      NOW,
    );
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await dryRunExpiry(env, STAGING_ORIGIN, NOW)).toMatchObject({
        legacyDue: 1,
        backfill: 2,
        unclassified: 1,
        unclassifiedByReason: { unprovenLegacy: 1 },
      });
      await tick();
      expect(warn).toHaveBeenCalledWith(
        "provapi fixture_expiry unclassified",
        1,
      );
      expect((await jobs()).map((j) => j.install_id)).toEqual([old.id]);
      expect(
        await rows(
          "SELECT expires_at FROM staging_fixtures WHERE install_id=?",
          fresh.id,
        ),
      ).toEqual([{ expires_at: NOW + LEGACY_MS }]);
      expect(
        await rows(
          "SELECT 1 FROM staging_fixtures WHERE install_id=?",
          unknown.id,
        ),
      ).toEqual([]);
      await rows(
        "UPDATE jobs SET actor_key=?,actor_kind='oidc' WHERE id=?",
        REDLINE_ACTOR,
        unknown.signup,
      );
      await tick(NOW + 1);
      expect(
        await rows(
          "SELECT expires_at FROM staging_fixtures WHERE install_id=?",
          unknown.id,
        ),
      ).toEqual([{ expires_at: NOW + 1 + LEGACY_MS }]);
      await tick(NOW + LEGACY_MS);
      expect((await jobs()).map((j) => j.install_id)).toEqual([
        old.id,
        fresh.id,
      ]);
    } finally {
      warn.mockRestore();
    }
  });
  it("compares the lease, holds, job, signup, topology and migration again inside insertion", async () => {
    const { id } = await seed("t-cas");
    const [f] = await due();
    expect(
      await insertFixtureExpiry({ ...env, OA_ENV: "prod" }, f, NOW),
    ).toBeNull();
    expect(
      await insertFixtureExpiry(
        { ...env, AUTH_BROKER_ORIGIN: "https://auth.open-artifacts.app" },
        f,
        NOW,
      ),
    ).toBeNull();
    await rows(
      "DELETE FROM platform_state WHERE key='platform_verified:1.2.3'",
    );
    expect(await insertFixtureExpiry(env, f, NOW)).toBeNull();
    await mark("platform_verified:1.2.3");
    for (const [table, set, undo] of [
      ["staging_fixtures", "operator_hold=1", "operator_hold=0"],
      ["staging_fixtures", "migration_held=1", "migration_held=0"],
      ["staging_fixtures", "lease_id='new'", `lease_id='${f.lease_id}'`],
      ["installs", "topology='shared'", "topology='dedicated'"],
      [
        "installs",
        "owner_email='ordinary@example.test'",
        `owner_email='${FIXTURE_OWNER}'`,
      ],
      [
        "installs",
        "app_host='foreign.test'",
        `app_host='t-cas.${STAGING_APP}'`,
      ],
      ["signups", "owner_sub='a'", "owner_sub=NULL"],
    ]) {
      await rows(
        `UPDATE ${table} SET ${set} WHERE ${table === "installs" ? "id" : "install_id"}=?`,
        id,
      );
      expect(await insertFixtureExpiry(env, f, NOW)).toBeNull();
      await rows(
        `UPDATE ${table} SET ${undo} WHERE ${table === "installs" ? "id" : "install_id"}=?`,
        id,
      );
    }
    await job(id, { kind: "upgrade" });
    expect(await insertFixtureExpiry(env, f, NOW)).toBeNull();
    await rows(
      "UPDATE jobs SET status='failed',error_code='migration_held' WHERE kind='upgrade'",
    );
    expect(await due()).toHaveLength(0);
    await rows("UPDATE jobs SET error_code=NULL WHERE kind='upgrade'");
    await renewFixture(db, NOW, id, "t-cas", "workspace").run();
    expect(await insertFixtureExpiry(env, f, NOW)).toBeNull();
    expect(await due(NOW + DAY - 1)).toHaveLength(0);
    expect(await due(NOW + DAY)).toHaveLength(1);
  });
  it("isolates three failures and permits one recovery only after a new verified worker, preserving the counter", async () => {
    const { id } = await seed("t-recover");
    let now = NOW;
    await tick(now);
    for (const delay of [120000, 240000, 480000]) {
      await rows(
        "UPDATE jobs SET status='failed',finished_at=? WHERE actor_key=? AND status='queued'",
        now,
        FIXTURE_ACTOR,
      );
      now += delay;
      expect(await due(now - 1)).toEqual([]);
      if (delay < 480000) await tick(now);
    }
    expect(await dryRunExpiry(env, STAGING_ORIGIN, now)).toMatchObject({
      exhausted: 1,
      due: 1,
      deferred: 1,
      oldestOverdueMs: 840001,
    });
    expect(await due(now)).toEqual([]);
    const fixed = {
      ...env,
      CF_VERSION_METADATA: { ...env.CF_VERSION_METADATA, tag: "v1.2.4" },
    };
    expect(await expiryPass(fixed, now)).toBe("blocked");
    await insert("platform_state", {
      key: "platform_verified:1.2.4",
      value: now,
      updated_at: now,
    });
    await rows(
      "UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?",
      id,
    );
    await expiryPass(fixed, now);
    expect(await jobs()).toHaveLength(3);
    await rows(
      "UPDATE staging_fixtures SET operator_hold=0 WHERE install_id=?",
      id,
    );
    await expiryPass(fixed, now + 1);
    expect((await jobs()).map((j) => j.request_id)).toEqual(
      [0, 1, 2, 3].map((n) => `ttl-${id}-1-delete-${n}`),
    );
    await rows(
      "UPDATE jobs SET status='failed',finished_at=? WHERE actor_key=? AND status='queued'",
      now + 2,
      FIXTURE_ACTOR,
    );
    expect(await dryRunExpiry(fixed, STAGING_ORIGIN, now + DAY)).toMatchObject({
      exhausted: 1,
    });
  });
  it("orders the first twenty, skips exhausted jobs and drains the next page without another release", async () => {
    for (let i = 0; i < 23; i++)
      await seed("t-page-" + i, { expires: NOW - i });
    const page = await due();
    expect(page).toHaveLength(20);
    expect(page[0].slug).toBe("t-page-22");
    await tick();
    expect(await jobs()).toHaveLength(3);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await rows(
        "UPDATE jobs SET status='failed',finished_at=? WHERE actor_key=? AND status='queued'",
        NOW + (attempt - 1) * 240_000,
        FIXTURE_ACTOR,
      );
      await tick(NOW + attempt * 240_000);
    }
    const ids = (await jobs()).filter(
      (j) => j.install_id === page[0].install_id,
    );
    expect(ids.map((j) => j.request_id)).toEqual(
      [0, 1, 2].map((n) => `ttl-${page[0].install_id}-1-delete-${n}`),
    );
    expect((await due(NOW + 1_000_000)).at(-1)?.slug).toBe("t-page-0");
  });
  it("uses discard only before allocation, and lets the sweep restart a lost workflow start", async () => {
    const a = await seed("t-none", { failed: "unallocated" });
    const b = await seed("t-some", { failed: "allocated" });
    const create = vi
      .spyOn(env.MANAGE_INSTALL, "create")
      .mockRejectedValueOnce(new Error("lost"));
    await expect(tick()).rejects.toThrow();
    expect(await getState(db, EXPIRY_PASS_KEY)).toBeNull();
    expect(await jobs()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "discard", install_id: a.id }),
        expect.objectContaining({ kind: "purge", install_id: b.id }),
      ]),
    );
    await sweep(env, NOW + DAY);
    expect(env.MANAGE_INSTALL.created).toHaveLength(2);
    create.mockRestore();
  });
  it("does not grant ordinary scheduler purge authority over a closed generation", async () => {
    const { id } = await seed("t-close");
    await rows("UPDATE staging_fixtures SET expiry_started_at=?", NOW);
    await rows(
      "UPDATE install_lifecycle SET deleted_at=?,purge_at=?,serving_mode='closed'",
      NOW,
      NOW + DISPOSABLE_GRACE_MS,
    );
    await purgeDue(env, NOW + DAY);
    expect(env.MANAGE_INSTALL.created).toHaveLength(0);
    expect(
      await dryRunExpiry(
        env,
        STAGING_ORIGIN,
        NOW + DISPOSABLE_GRACE_MS + 3600001,
      ),
    ).toMatchObject({ due: 1, unverifiedPurges: 1, oldestOverdueMs: 3600001 });
    await tick(NOW + DISPOSABLE_GRACE_MS - 1);
    expect(await jobs()).toEqual([]);
    await tick(NOW + DISPOSABLE_GRACE_MS);
    expect(await jobs()).toMatchObject([{ kind: "purge", install_id: id }]);
  });
  it("does a final idle read for legacy rows, including a creator action after enrollment", async () => {
    const { id, actor } = await seed("t-final", { legacy: true });
    await db
      .prepare(BACKFILL)
      .bind(NOW - LEGACY_MS)
      .run();
    const [f] = await due();
    await job(id, {
      kind: "redline_creds",
      actor_kind: "oidc",
      actor_key: actor,
      status: "done",
      finished_at: NOW,
    });
    expect(await insertFixtureExpiry(env, f, NOW)).toBeNull();
    expect(
      await renewFixture(db, NOW, id, "t-final", "workspace").run(),
    ).toMatchObject({ success: true });
    expect(await due(NOW + RUN_MS)).toHaveLength(0);
  });
});
