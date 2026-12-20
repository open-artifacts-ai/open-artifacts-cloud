// ManageInstall (design v7 5.4-5.7, 3.6, 10.1) on fake-cf: every kind, the
// rechecks and purge preconditions, replays, upgrade outcome mapping, the
// fail and cleanup compensation, redline_creds sealing. Each install is made
// by ProvisionInstall first, as in production.
import {
  FLOOR_KEY,
  HOSTED_DOMAINS,
  leaseJobPart,
  NAMESPACES,
  parseTemplate,
} from "@oa/provision";
import { RESUME_JOB_MIN_VERSION } from "@oa/provision/versions";
import { bodyHash, testInstallActorKey } from "@oa/provisioning-contract";
import {
  FakeWorkflow,
  fakeProvisionerRpc,
} from "@oa/provisioning-contract/fakes";
import {
  FIXTURE_IDS,
  REDLINE_SCOPE_FIXTURE,
} from "@oa/provisioning-contract/fixtures";
import { SYSTEM_ACTOR } from "@oa/provisioning-contract/system";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  floorOf,
  signFloor,
  TEST_PUBKEY,
} from "../../../../packages/provision/test/fixtures/release.js";
import { seedRelease } from "../../../../packages/provision/test/r2-memory.js";
import type { Env } from "../../../provisioning/src/env.js";
import {
  createInstall,
  liveClaim,
} from "../../../provisioning/src/routes/create.js";
import {
  SLUG_REUSE_COOLDOWN_MS,
  slugState,
} from "../../../provisioning/src/routes/reads.js";
import {
  claimAccount,
  claimedByOther,
} from "../../../provisioning/src/routes/writes.js";
import { releaseRun } from "../../../provisioning/src/services/jobs.js";
import {
  DISPOSABLE_GRACE_MS,
  FIXTURE_OWNER,
  LEGACY_MS,
  REDLINE_ACTOR,
  REDLINE_OWNER,
  RUN_MS,
  renewFixture,
  STAGING_ORIGIN,
} from "../../../scheduler/src/provapi/fixture-expiry.js";
import {
  DAY,
  EXPIRY_SWITCH,
  FIXTURE_ACTOR,
  type Fixture,
  fixtureUpgradeHash,
  hopId,
  REHEARSED,
  STAGING_APP,
} from "../../../scheduler/src/provapi/fixture-registry.js";
import {
  FLEET_VERIFIED_PREFIX,
  fleetConditions,
  fleetRequestId,
} from "../../../scheduler/src/provapi/fleet.js";
import { fleetWake } from "../../../scheduler/src/provapi/wake.js";
import { wakeBatch } from "../../../scheduler/test/provapi/batch.js";
import { ERROR_MESSAGE_MAX, JOB_ERROR_TEXT } from "../../src/errors.js";
import {
  GRACE_MS,
  NEVER_ROUTED,
  PURGE_STEP,
  runManage,
} from "../../src/manage.js";
import {
  CLOSE_AUDIT_FAILED,
  CLOSE_SOCKETS_FAILED,
  CLOSE_SOCKETS_JOB,
  closeInstallSockets,
} from "../../src/ops.js";
import { jobHolder } from "../../src/provisioner.js";
import { KEY_LIVE_WAITS_MS, REDLINE_STEP } from "../../src/redline.js";
import { openSealed } from "../../src/seal.js";
import { runCreate } from "../../src/workflow.js";
import { policy } from "./expiry.js";
import {
  type CreateSeed,
  ENV,
  event,
  Failed,
  FIX,
  HELD,
  seedCreate,
  seedJob,
  stepRunner,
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

let w: World;
let warn: { mock: { calls: unknown[][] }; mockRestore(): void } | undefined;
beforeEach(async () => {
  w = await world();
  warn?.mockRestore();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
/** The failure log lines so far (console only). */
const logged = () =>
  (warn?.mock.calls ?? []).map((c) => String(c[0])).join("\n");

async function active(o: CreateSeed) {
  const s = seedCreate(w, o);
  await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step);
  expect(w.job(s.jobId)?.status).toBe("done");
  return s;
}

async function manage(
  kind: string,
  installId: string,
  o: Omit<Parameters<typeof seedJob>[1], "kind" | "installId"> & {
    twice?: boolean;
  } = {},
) {
  const id = seedJob(w, { kind, installId, ...o });
  const r = stepRunner(w.clock, { twice: o.twice });
  const error = await runManage(w.ctx, event(id), r.step).then(
    () => null,
    (x: unknown) => x as Error,
  );
  return { id, error, log: r.log, job: w.job(id) };
}

const closeAudit = () =>
  w.all(
    "SELECT actor_kind, action, install_id, job_id, outcome, code FROM admin_audit WHERE action = 'suspend.close_sockets'",
  );

const plain = (id: string, name: string) =>
  (
    w.fake
      .script(NAMESPACES[ENV], `oa-s-${id}`)
      ?.metadata.bindings.find((b: { name: string }) => b.name === name) as
      | { text?: string }
      | undefined
  )?.text;

/** The install's own D1 (its tokens table). */
const installDb = (installId: string) =>
  (
    [...w.fake.d1.values()].find((d) => d.name === `oa-s-${installId}`) as {
      db: import("node:sqlite").DatabaseSync;
    }
  ).db;

/** NOT NULL columns with no default, filled; foreign keys to a real row. */
function fill(
  db: import("node:sqlite").DatabaseSync,
  table: string,
  id: string,
): Record<string, unknown> {
  const row: Record<string, unknown> = Object.fromEntries(
    (
      db.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
      }[]
    )
      .filter((c) => c.notnull === 1 && c.dflt_value === null)
      .map((c) => [c.name, /INT/i.test(c.type) ? 1 : `x-${id}`]),
  );
  for (const fk of db.prepare(`PRAGMA foreign_key_list(${table})`).all() as {
    table: string;
    from: string;
    to: string;
  }[]) {
    const have = db
      .prepare(`SELECT ${fk.to} AS v FROM ${fk.table} LIMIT 1`)
      .get() as { v: unknown } | undefined;
    row[fk.from] = have
      ? have.v
      : insert(
          db,
          fk.table,
          `${id}-${fk.table}`,
          fk.table === "users" ? { role: "owner" } : {},
        );
  }
  return row;
}

function insert(
  db: import("node:sqlite").DatabaseSync,
  table: string,
  id: string,
  extra: Record<string, unknown> = {},
): unknown {
  const row = { ...fill(db, table, id), id, ...extra };
  const names = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
  ).run(...(Object.values(row) as never[]));
  return id;
}

/** A live owner PAT under `label` in the install's D1 (a crashed run's). */
function liveToken(installId: string, label: string, id: string) {
  const db = installDb(installId);
  insert(db, "tokens", id, { label, token_hash: `h-${id}` });
  return () =>
    db
      .prepare("SELECT 1 FROM tokens WHERE id = ? AND revoked_at IS NOT NULL")
      .all(id).length === 1;
}

describe("staging fixture expiry", () => {
  it.each(["finished", "lost runner", "interactive"])(
    "takes R4 through verified deletion with no CI cleanup (%s)",
    async (scenario) => {
      const p = policy(w);
      const interactive = scenario === "interactive";
      const actorKey = interactive
        ? testInstallActorKey("1444667242", "1234", "A".repeat(43))
        : REDLINE_ACTOR;
      const slug = interactive ? "t-no-ci" : "rl-n-1234-1";
      const caller = {
        env: {
          ...w.env,
          APP_DOMAIN: STAGING_APP,
          CF_VERSION_METADATA: { tag: "v" + V2 },
          PROVISION_INSTALL: new FakeWorkflow(),
          PROVISIONER: fakeProvisionerRpc({
            releases: [
              {
                version: V1,
                installable: true,
                latest: true,
                variants: ["redline"],
                publishedAt: 1,
              },
            ],
          }),
        } as unknown as Env,
        surface: {
          kind: "http",
          client: {
            host: new URL(STAGING_ORIGIN).host,
            origin: STAGING_ORIGIN,
            ip: "127.0.0.1",
          },
        },
        principal: {
          kind: "oidc",
          actorKey,
          rateKey: REDLINE_ACTOR,
          label: "redline",
          scopes: [],
          oidcWorkflow: interactive ? "test-install" : "redline",
          testInstallMode: interactive ? "create" : undefined,
          fixtureRun: "1234",
          fixtureAttempt: "1",
        },
      } as const;
      const request = {
        requestId: crypto.randomUUID(),
        slug,
        version: V1,
        ownerEmail: interactive ? FIXTURE_OWNER : REDLINE_OWNER,
        tier: "team",
        testHooks: true,
        auth: {
          providers: ["email"],
          domains: ["oa-redline-a.fyi"],
          domainCodes: true,
        },
      };
      const clock = vi.spyOn(Date, "now").mockImplementation(() => w.clock.t);
      try {
        const { status, body, headers } = await createInstall({
          ...caller,
          route: "R4",
          reach: "own",
          ctx: {} as ExecutionContext,
          input: { body: request },
        });
        expect(status).toBe(202);
        const { job } = body as { job: { id: string; installId: string } };
        const id = job.installId;
        const admitted = w.clock.t;
        expect(p.lookup(id)).toMatchObject({
          created_by: actorKey,
          signup_id: job.id,
          run_id: interactive ? "1234" : "1234-1",
          generation: 1,
        });
        expect(headers["oa-fixture-expires-at"]).toBe(
          String(admitted + (interactive ? DAY : RUN_MS)),
        );
        await runCreate(w.ctx, event(job.id), stepRunner(w.clock).step);
        expect(w.status(id)?.state).toBe("active");
        let end = admitted + (interactive ? DAY : RUN_MS);
        if (scenario === "finished") {
          end = w.clock.t + 1000;
          await releaseRun(caller, end);
          expect(p.lookup(id)?.lease_id).toBe("released-" + job.id);
        }
        expect(await p.tick(end - w.clock.t - 1)).toEqual([]);
        const close = await p.phase(1, id, "delete");
        const serialized = JSON.stringify(w.job(close));
        expect(serialized).not.toContain(actorKey);
        await p.execute(close);
        // Missing every tick for another day must not lose the due purge.
        await p.execute(await p.phase(DAY, id, "purge"));
        p.deleted(id);
        expect(await p.tick(DAY)).toEqual([]);
        expect(() =>
          w.db
            .prepare(
              "UPDATE staging_fixtures SET lease_id='resurrect' WHERE install_id=?",
            )
            .run(id),
        ).toThrow();
        expect(() =>
          w.db
            .prepare(`INSERT INTO staging_fixture_leases
        (lease_id,install_id,generation,run_id,purpose,created_at,expires_at) VALUES ('new',?,1,'1234','run',1,?)`)
            .run(id, w.clock.t + DAY),
        ).toThrow();
        if (interactive) {
          expect(await slugState(caller.env, slug)).toBe("cooling");
          w.clock.t += SLUG_REUSE_COOLDOWN_MS;
          // The fake provisioning token lasts 20 days, less than the cooldown.
          w.fake.tokenInfo = {
            ...w.fake.tokenInfo,
            expires_on: new Date(w.clock.t + 20 * DAY).toISOString(),
          };
          const fresh = await createInstall({
            ...caller,
            route: "R4",
            reach: "own",
            ctx: {} as ExecutionContext,
            principal: {
              ...caller.principal,
              fixtureRun: "4567",
              actorKey: testInstallActorKey(
                "1444667242",
                "4567",
                "B".repeat(42) + "A",
              ),
            },
            input: { body: { ...request, requestId: crypto.randomUUID() } },
          });
          const next = (
            fresh.body as { job: { id: string; installId: string } }
          ).job;
          expect(next.installId).not.toBe(id);
          expect(p.lookup(next.installId)).toMatchObject({
            generation: 2,
            run_id: "4567",
          });
          await runCreate(w.ctx, event(next.id), stepRunner(w.clock).step);
          expect(w.status(next.installId)?.state).toBe("active");
          const current = p.lookup(next.installId);
          await renewFixture(
            w.env.PLATFORM_DB,
            w.clock.t,
            id,
            slug,
            "workspace",
          ).run();
          await runManage(w.ctx, event(close), stepRunner(w.clock).step).catch(
            () => {},
          );
          expect(await p.tick(120000)).toEqual([]);
          expect(p.lookup(next.installId)).toEqual(current);
          expect(w.hosts(slug)).toEqual([next.installId, next.installId]);
          p.deleted(id);
        }
      } finally {
        clock.mockRestore();
      }
    },
  );
  const create = {
    slug: "rl-n-1234-1",
    actor: "oidc",
    actorKey: REDLINE_ACTOR,
    testHooks: true,
    email: REDLINE_OWNER,
    version: V1,
  } as const;
  it("retires a dedicated fixture with no CI, revokes credentials and resumes after unmap", async () => {
    const { installId: id } = await active(create);
    const revoked = liveToken(id, "fixture-access", "token1");
    const p = policy(w);
    expect(await p.tick()).toEqual([]);
    expect(p.lookup(id)).toMatchObject({
      purpose: "legacy",
      expires_at: w.clock.t + LEGACY_MS,
    });
    const remove = await p.phase(LEGACY_MS, id, "delete");
    await p.execute(remove);
    expect(revoked()).toBe(true);
    expect(w.status(id)).toMatchObject({
      state: "deleting",
      serving_mode: "closed",
      purge_at: w.clock.t + DISPOSABLE_GRACE_MS,
    });
    expect(w.hosts(create.slug)).toEqual(["closed:" + id, "closed:" + id]);
    expect(await p.tick(DISPOSABLE_GRACE_MS - 1)).toEqual([]);
    const purge = await p.phase(1, id, "purge");
    const revoker = w.fake.revoker;
    w.fake.revoker = () => {};
    await expect(p.execute(purge)).rejects.toThrow();
    expect(w.install(id)?.state).toBe("deleting");
    expect(w.hosts(create.slug)).toEqual([undefined, undefined]);
    expect(p.lookup(id)?.expiry_verified_at).toBeNull();
    w.fake.revoker = revoker;
    const retry = await p.phase(120000, id, "purge");
    expect(retry).not.toBe(purge);
    await p.execute(retry);
    p.deleted(id);
    expect(w.fake.script(NAMESPACES[ENV], "oa-s-" + id)).toBeFalsy();
    expect([...w.fake.d1.values()].some((d) => d.name === "oa-s-" + id)).toBe(
      false,
    );
    expect(await p.tick(LEGACY_MS)).toEqual([]);
  });
  it.each([
    "renew",
    "operator",
    "migration",
    "signup",
    "body",
    "origin",
    "prod",
    "database",
    "expiry-disabled",
    "claim",
  ])(
    "refuses a stale or forged expiry under the worker's lease (%s)",
    async (fault) => {
      const { installId: id } = await active(create);
      const p = policy(w);
      await p.tick();
      const job = await p.phase(LEGACY_MS, id, "delete");
      const r = stepRunner(w.clock, {
        onStep: (name) => {
          if (name !== "close") return;
          if (fault === "renew")
            w.db
              .prepare(
                "UPDATE staging_fixtures SET lease_id='new',expires_at=? WHERE install_id=?",
              )
              .run(w.clock.t + LEGACY_MS, id);
          if (fault === "operator")
            w.db
              .prepare(
                "UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?",
              )
              .run(id);
          if (fault === "migration")
            w.db
              .prepare(
                "UPDATE staging_fixtures SET migration_held=1 WHERE install_id=?",
              )
              .run(id);
          if (fault === "signup")
            w.db.prepare("UPDATE jobs SET signup_id=NULL WHERE id=?").run(job);
          if (fault === "body")
            w.db.prepare("UPDATE jobs SET body_hash='bad' WHERE id=?").run(job);
          if (fault === "origin")
            w.ctx.env.STAGING_FIXTURE_ORIGIN = "https://api.open-artifacts.app";
          if (fault === "prod") w.ctx.env.OA_ENV = "prod";
          if (fault === "database")
            w.db.exec(
              "UPDATE installs SET app_host='canary.open-artifacts.app' WHERE slug='canary'",
            );
          if (fault === "expiry-disabled")
            w.db
              .prepare("UPDATE platform_state SET value=0 WHERE key=?")
              .run(EXPIRY_SWITCH);
          if (fault === "claim")
            w.db.exec(`CREATE TRIGGER IF NOT EXISTS race AFTER UPDATE OF lease ON installs
          WHEN NEW.lease IS NOT NULL BEGIN UPDATE staging_fixtures SET lease_id='raced' WHERE install_id=NEW.id; END;`);
        },
      });
      const hosts = w.hosts(create.slug);
      const revoked = liveToken(id, "keep-access", "token2");
      await expect(runManage(w.ctx, event(job), r.step)).rejects.toThrow();
      expect(w.status(id)).toMatchObject({
        state: "active",
        serving_mode: "serving",
      });
      expect(w.hosts(create.slug)).toEqual(hosts);
      if (fault === "claim") expect(p.lookup(id)?.lease_id).toBe("raced");
      expect(revoked()).toBe(false);
      expect(p.lookup(id)?.expiry_started_at).toBeNull();
    },
  );
  it("an authenticated renewal beats a queued job, then the new expiry wins", async () => {
    const { installId: id } = await active(create);
    const p = policy(w);
    await p.tick();
    const job = await p.phase(LEGACY_MS, id, "delete");
    await renewFixture(
      w.env.PLATFORM_DB,
      w.clock.t,
      id,
      create.slug,
      "workspace",
    ).run();
    await expect(p.execute(job)).rejects.toThrow();
    expect(w.status(id)?.state).toBe("active");
    await p.execute(await p.phase(LEGACY_MS, id, "delete"));
    expect(
      (
        await renewFixture(
          w.env.PLATFORM_DB,
          w.clock.t,
          id,
          create.slug,
          "workspace",
        ).run()
      ).meta.changes,
    ).toBe(0);
    await p.execute(await p.phase(DISPOSABLE_GRACE_MS, id, "purge"));
    p.deleted(id);
  });
  it("discards a failed create only when no install exists", async () => {
    const s = seedCreate(w, { ...create, version: "0.30.0" });
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step).catch(
      () => {},
    );
    expect(w.status(s.installId)?.state).toBe("failed");
    const p = policy(w);
    await p.tick();
    await p.execute(await p.phase(LEGACY_MS, s.installId, "discard"));
    p.deleted(s.installId);
    expect(w.install(s.installId)).toBeFalsy();
  });
  it("refuses a discard if expiry is switched off after claiming the failed signup", async () => {
    const s = seedCreate(w, { ...create, version: "0.30.0" });
    await expect(
      runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step),
    ).rejects.toThrow();
    const p = policy(w);
    await p.tick();
    const job = await p.phase(LEGACY_MS, s.installId, "discard");
    w.db.exec(`CREATE TRIGGER stop_expiry AFTER UPDATE OF expiry_started_at ON staging_fixtures
      WHEN NEW.expiry_started_at IS NOT NULL BEGIN
      UPDATE platform_state SET value=0 WHERE key='${EXPIRY_SWITCH}'; END;`);
    await expect(
      runManage(w.ctx, event(job), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(p.lookup(s.installId)?.expiry_started_at).toBe(w.clock.t);
    expect(p.lookup(s.installId)?.expiry_verified_at).toBeNull();
    expect(w.status(s.installId)?.state).toBe("failed");
    expect(
      w.get("SELECT 1 FROM signup_secret WHERE signup_id=?", s.jobId),
    ).toBeTruthy();
  });
  it("uses managed purge when a failed create allocated resources", async () => {
    const s = seedCreate(w, create);
    w.fake.inject((m, path) => m === "PUT" && /\/scripts\/[^/]+$/.test(path), {
      status: 500,
      times: 100,
    });
    await expect(
      runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.install(s.installId)?.state).toBe("creating");
    const p = policy(w);
    await p.tick();
    await p.execute(await p.phase(LEGACY_MS, s.installId, "purge"));
    p.deleted(s.installId);
    expect(w.install(s.installId)?.state).toBe("deleted");
  });
  it("waits for the confirmed successor and the full ordinary grace for an outgoing role", async () => {
    const old = await active({ ...create, slug: "rl-a" });
    const next = seedCreate(w, { ...create, slug: "rl-a-g2", version: V2 });
    const p = policy(w);
    for (const [s, g, state] of [
      [old, 1, "retiring"],
      [next, 2, "retained"],
    ] as const)
      w.db
        .prepare(`INSERT INTO staging_fixtures
        (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,role,generation,
          lease_id,expires_at,created_at,updated_at,retire_at,replaces_id,verified_version)
        VALUES ('staging',?,?,?,?, 'create','redline','dedicated',?,'rl-a',?,'old',1,1,1,1,?,?)`)
        .run(
          s.installId,
          s.jobId,
          g === 1 ? "rl-a" : "rl-a-g2",
          REDLINE_ACTOR,
          state,
          g,
          g === 1 ? null : old.installId,
          V2,
        );
    await runCreate(w.ctx, event(next.jobId), stepRunner(w.clock).step);
    expect(await p.tick()).toEqual([]);
    w.db
      .prepare(`INSERT INTO staging_fixture_sets(environment,target,published_target,revision,bindings,updated_at)
      VALUES ('staging',?,?,2,?,1)`)
      .run(
        V2,
        V2,
        JSON.stringify({
          "rl-a": {
            installId: next.installId,
            generation: 2,
            slug: "rl-a-g2",
            topology: "dedicated",
          },
        }),
      );
    w.db
      .prepare(
        "UPDATE staging_fixtures SET verified_version=NULL WHERE install_id=?",
      )
      .run(next.installId);
    expect(await p.tick(120000)).toEqual([]);
    w.db
      .prepare(
        "UPDATE staging_fixtures SET verified_version=? WHERE install_id=?",
      )
      .run(V2, next.installId);
    await p.execute(await p.phase(120000, old.installId, "delete"));
    expect(await p.tick(GRACE_MS - 1)).toEqual([]);
    await p.execute(await p.phase(1, old.installId, "purge"));
    p.deleted(old.installId);
    expect(w.status(next.installId)).toMatchObject({
      state: "active",
      serving_mode: "serving",
    });
  });
});

describe("upgrade and rollback (5.4)", () => {
  it("upgrade: on `to`, google kept (brokerEnabled); a replay of every step changes nothing", async () => {
    const s = await active({ slug: "upco", version: V1 });
    const r = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
      twice: true,
    });
    expect(r.error).toBeNull();
    expect(r.job).toMatchObject({ status: "done", step: "done" });
    expect(r.log.map((l) => l.name)).toEqual([
      "load",
      "recheck",
      "release_gate",
      "upload",
      "done",
    ]);
    // jobs.args stays the request (8.3): no run state is written into it.
    expect(JSON.parse(r.job?.args as string)).toEqual({ from: V1, to: V2 });
    expect(w.install(s.installId)).toMatchObject({
      version: V2,
      previous_version: V1,
      state: "active",
      lease: null,
    });
    expect(plain(s.installId, "AUTH_BROKER_URL")).toBe(
      `https://auth.${HOSTED_DOMAINS[ENV].app}`,
    );
    expect(plain(s.installId, "GOOGLE_CLIENT_ID")).toMatch(
      /apps\.googleusercontent\.com$/,
    );
    // Already on `to`: done with no Cloudflare write.
    const writes = w.fake.writes().length;
    const again = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    expect(again.job?.status).toBe("done");
    expect(again.log.map((l) => l.name)).toEqual(["load", "recheck", "done"]);
    expect(w.fake.writes().length).toBe(writes);
  });

  it("an upgrade with codes on and the widget gone: turnstile_missing, still on from, no lease kept (#1088)", async () => {
    const s = await active({
      slug: "nowidget",
      version: V1,
      vars: {
        AUTH_PROVIDERS: "email",
        AUTH_DOMAINS: "finqore.test",
        EMAIL_CODE_DOMAIN: "on",
        TIER: "team",
      },
    });
    expect(plain(s.installId, "EMAIL_CODE_DOMAIN")).toBe("on");
    w.fake.turnstile.clear();
    const r = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    expect(r.job).toMatchObject({
      status: "failed",
      error_code: "turnstile_missing",
    });
    expect(w.install(s.installId)).toMatchObject({
      version: V1,
      state: "active",
      lease: null,
    });
    expect(logged()).toContain("Turnstile widgets are named");
  });

  function fleetUpgrade(installId: string) {
    return seedJob(w, {
      kind: "upgrade",
      installId,
      actor: "system",
      actorKey: SYSTEM_ACTOR.key,
      requestId: fleetRequestId(installId, V2),
      args: { from: V1, to: V2 },
    });
  }

  it.each(["upload", "mint", "retry"])(
    "an isolate lost at %s cannot leave an unused ss- PAT after fleet settlement",
    async (at) => {
      const s = await active({ slug: "lostpat", version: V1 });
      const id = fleetUpgrade(s.installId);
      const db = installDb(s.installId);
      const label = `ss-${s.signupId}`;
      const personal = liveToken(s.installId, label, "mine");
      const activeCount = () =>
        db
          .prepare("SELECT count(*) AS n FROM tokens WHERE revoked_at IS NULL")
          .get()?.n;
      const before = activeCount();
      const results = new Map<string, unknown>();
      let stop!: () => void;
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const ctx: typeof w.ctx = {
        ...w.ctx,
        io: {
          ...w.ctx.io,
          fetch: async (u, init) => {
            const res = await w.ctx.io.fetch(u, init);
            const cut =
              at === "upload"
                ? init?.method === "PUT" &&
                  /\/scripts\/[^/]+$/.test(new URL(String(u)).pathname)
                : String(init?.body).includes("INSERT INTO tokens");
            if (cut) {
              stop();
              return new Promise<never>(() => {});
            }
            return res;
          },
        },
      };
      // Drop the isolate after the remote write landed. Its finally never runs.
      const first = runManage(
        ctx,
        event(id),
        stepRunner(w.clock, { results }).step,
      );
      await Promise.race([first, stopped]);
      const stranded = db
        .prepare(
          "SELECT label, last_used_at FROM tokens WHERE revoked_at IS NULL AND id <> 'mine'",
        )
        .all();
      expect(stranded).toEqual(
        at === "upload" ? [] : [{ label, last_used_at: null }],
      );
      if (at === "retry") {
        await runManage(
          w.ctx,
          event(id),
          stepRunner(w.clock, { results }).step,
        );
        expect(w.job(id)?.status).toBe("done");
      } else {
        results.set(
          "upload",
          new Failed({ name: "Error", message: "internal" }),
        );
        await expect(
          runManage(w.ctx, event(id), stepRunner(w.clock, { results }).step),
        ).rejects.toThrow("internal");
        expect(w.job(id)?.status).toBe("failed");
      }
      expect(activeCount()).toBe(before);
      expect(personal()).toBe(false);
    },
  );

  it("a successful fleet upgrade uses its own PAT and cleans it up even when both in-memory revokes fail", async () => {
    const s = await active({ slug: "retryrevoke", version: V1 });
    const id = fleetUpgrade(s.installId);
    const db = installDb(s.installId);
    const live = () =>
      db
        .prepare("SELECT count(*) AS n FROM tokens WHERE revoked_at IS NULL")
        .get()?.n;
    const before = live();
    let failed = 0;
    const original = w.ctx.io.fetch;
    w.ctx.io.fetch = async (u, init) => {
      if (
        String(init?.body).includes("UPDATE tokens SET revoked_at") &&
        failed < 3
      ) {
        failed++;
        // The first durable cleanup acknowledges the write but leaves the
        // token live. Readback must force a retry before job.done.
        if (failed === 3)
          return Response.json({
            success: true,
            result: [{ results: [], meta: { changes: 0 } }],
          });
        return Response.json(
          { success: false, errors: [{ code: 7500, message: "lost revoke" }] },
          { status: 400 },
        );
      }
      return original(u, init);
    };
    await runManage(w.ctx, event(id), stepRunner(w.clock).step);
    expect(failed).toBe(3);
    expect(w.job(id)?.status).toBe("done");
    expect(
      w.all(
        "SELECT 1 FROM hosted_audit WHERE actor = ? AND action = 'ci_token.revoke' AND json_extract(detail, '$.recovered') = 1",
        jobHolder(id),
      ),
    ).toHaveLength(1);
    expect(live()).toBe(before);
    expect(
      db
        .prepare(
          "SELECT last_used_at, revoked_at FROM tokens WHERE scope = 'read' AND label = ?",
        )
        .all(`ss-${s.signupId}`),
    ).toEqual([
      { last_used_at: expect.any(Number), revoked_at: expect.any(Number) },
    ]);
  });

  it("fleet upgrades with all 50 owner slots occupied and preserves even matching labels", async () => {
    const s = await active({ slug: "fullowner", version: V1 });
    const db = installDb(s.installId);
    const id = fleetUpgrade(s.installId);
    for (let i = 0; i < 50; i++)
      liveToken(
        s.installId,
        i === 0 ? `ss-${s.signupId}` : "personal",
        `pat-${i}`,
      );
    const live = () =>
      db
        .prepare("SELECT * FROM tokens WHERE revoked_at IS NULL ORDER BY id")
        .all();
    const before = live();
    expect(before).toHaveLength(50);
    await runManage(w.ctx, event(id), stepRunner(w.clock).step);
    expect(w.job(id)?.status).toBe("done");
    expect(w.install(s.installId)).toMatchObject({
      version: V2,
      state: "active",
      lease: null,
    });
    expect(live()).toEqual(before);
    expect(
      db
        .prepare(
          "SELECT scope, revoked_at FROM tokens WHERE label = ? AND scope = 'read'",
        )
        .all(`ss-${s.signupId}`),
    ).toEqual([{ scope: "read", revoked_at: expect.any(Number) }]);
  });

  it.each([false, true])(
    "pre-scope schema at the token limit, earlier upload started: %s",
    async (started) => {
      // Prior to 0076 the selftest cannot be restricted to read-only.
      w = await world({ releases: [] });
      const migrations = FIX.MIGRATION_FILES.filter((f) => f.name < "0076");
      for (const version of [V1, V2])
        for (const variant of ["release", "redline"] as const)
          await seedRelease(
            w.r2,
            FIX.makeRelease({ migrations }),
            version,
            variant,
          );
      const s = await active({ slug: "oldowner", version: V1 });
      const db = installDb(s.installId);
      for (let i = 0; i < 50; i++)
        liveToken(s.installId, "personal", `pat-${i}`);
      const id = seedJob(w, {
        kind: "upgrade",
        installId: s.installId,
        actor: "system",
        actorKey: SYSTEM_ACTOR.key,
        requestId: fleetRequestId(s.installId, V2),
        args: { from: V1, to: V2 },
      });
      if (started)
        w.db
          .prepare(
            "INSERT INTO hosted_audit (at, install_id, actor, action) VALUES (?, ?, ?, 'upgrade.start')",
          )
          .run(w.clock.t, s.installId, `job:${id}`);
      await expect(
        runManage(w.ctx, event(id), stepRunner(w.clock).step),
      ).rejects.toThrow(/invalid_state/);
      expect(w.job(id)).toMatchObject({
        status: "failed",
        error_code: "invalid_state",
        step: "upload",
        fail_at: started ? null : "mint_token",
        error_message: expect.stringContaining("50 active tokens"),
      });
      expect(w.install(s.installId)).toMatchObject({
        version: V1,
        state: "active",
        lease: null,
      });
      expect(
        db.prepare("SELECT id FROM tokens WHERE revoked_at IS NULL").all(),
      ).toHaveLength(50);
      const c = await fleetConditions(
        {
          PLATFORM_DB: w.env.PLATFORM_DB,
          FLEET_CANARY: "iabcdefghijk",
          CF_VERSION_METADATA: { id: "x", tag: `v${V2}`, timestamp: "" },
        } as never,
        w.clock.t,
      );
      expect(c.fleet_halted.rows.map((r) => r.job_id)).toEqual(
        started ? [id] : [],
      );
      // With one free slot, the ordinary upgrade runs and releases its own token.
      db.prepare("UPDATE tokens SET revoked_at = 1 WHERE id = 'pat-0'").run();
      const next = await manage("upgrade", s.installId, {
        args: { from: V1, to: V2 },
      });
      expect(next.job?.status).toBe("done");
      expect(
        db.prepare("SELECT id FROM tokens WHERE revoked_at IS NULL").all(),
      ).toHaveLength(49);
    },
  );

  it("a held migration: refused without the flag, crossed with it (MIG-2)", async () => {
    w = await world({ held: true });
    const s = await active({ slug: "held", version: V1 });
    const no = await manage("upgrade", s.installId, {
      args: { from: V1, to: HELD },
    });
    expect(no.job).toMatchObject({
      status: "failed",
      error_code: "migration_held",
    });
    expect(w.install(s.installId)).toMatchObject({ version: V1 });
    const yes = await manage("upgrade", s.installId, {
      args: { from: V1, to: HELD, nonAdditive: true },
    });
    expect(yes.job).toMatchObject({ status: "done", error_code: null });
    expect(w.install(s.installId)).toMatchObject({ version: HELD });
  });

  it("the scheduler's fleet job crosses the reviewed release without an admin flag", async () => {
    w = await world({ held: true });
    const s = await active({ slug: "canary", version: V1 });
    const db = installDb(s.installId);
    db.exec(
      "CREATE TABLE held_probe (id INTEGER); INSERT INTO held_probe VALUES (1), (2)",
    );
    const r = await manage("upgrade", s.installId, {
      actor: "system",
      actorKey: SYSTEM_ACTOR.key,
      requestId: fleetRequestId(s.installId, HELD),
      args: { from: V1, to: HELD },
    });
    expect(r.job).toMatchObject({ status: "done", error_code: null });
    expect(db.prepare("SELECT id FROM held_probe").all()).toEqual([{ id: 2 }]);
    expect(
      w.all(
        "SELECT id FROM hosted_audit WHERE action = 'upgrade.restore_point'",
      ),
    ).toHaveLength(1);
  });

  it.each([FIXTURE_IDS.jobLeo, null])(
    "matches the contract's staging upgrade hash with signup %s",
    async (signupId) => {
      const lease = {
        environment: "staging",
        installId: signupId ? "izyonrguz25h" : FIXTURE_IDS.acme,
        signupId,
        slug: signupId ? "rl-agents-g2" : "rl-b",
        topology: "dedicated",
        createdBy: signupId ? "oidc:42" : "hosted-ops",
        generation: signupId ? 2 : 1,
        leaseId: "suite-123",
        expiresAt: 123,
        roleState: "retained",
        role: signupId ? "rl-agents" : "rl-b",
      } as const;
      const row = {
        ...lease,
        install_id: lease.installId,
        signup_id: signupId,
        created_by: lease.createdBy,
        lease_id: lease.leaseId,
        expires_at: lease.expiresAt,
        role_state: lease.roleState,
      };
      expect(await fixtureUpgradeHash(row, V1, V2)).toBe(
        await bodyHash(
          "system:staging-fixtures" as Parameters<typeof bodyHash>[0],
          lease.installId,
          { kind: "upgrade", lease, from: V1, to: V2 },
        ),
      );
    },
  );
  it.each([
    "ready",
    "operator hold",
    "changed lease",
    "lease",
    "stale row",
    "wrong signup",
    "override",
    "prod",
  ])(
    "staging fixtures: rechecks the physical claim before any upload (%s)",
    async (fault) => {
      const canary = await active({ slug: "fixture-check", version: V1 });
      w.db
        .prepare(
          "UPDATE installs SET slug='canary',app_host='canary.open-artifacts-staging.app',content_host='canary.open-artifacts-staging.page' WHERE id=?",
        )
        .run(canary.installId);
      const s = await active({
        slug: "rl-busa",
        actor: "oidc",
        actorKey: "oidc:42",
        testHooks: true,
        version: V1,
      });
      for (const key of [REHEARSED, "platform_verified:" + V2])
        w.db
          .prepare(
            "INSERT INTO platform_state(key,value,updated_at) VALUES (?,1,1)",
          )
          .run(key);
      w.db
        .prepare(
          "INSERT INTO staging_fixture_sets(environment,target,updated_at) VALUES ('staging',?,1)",
        )
        .run(V2);
      w.db
        .prepare(`INSERT INTO staging_fixtures
        (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,role,generation,lease_id,expires_at,created_at,updated_at,operator_hold)
        VALUES ('staging',?,?,'rl-busa','oidc:42','create','redline','dedicated','retained','rl-busa',1,'initial',0,1,1,?)`)
        .run(s.installId, s.jobId, Number(fault === "operator hold"));
      if (fault === "lease")
        w.db
          .prepare(`INSERT INTO staging_fixture_leases
        (lease_id,install_id,generation,run_id,purpose,created_at,expires_at) VALUES ('live',?,1,'run','nightly',1,?)`)
          .run(s.installId, w.clock.t + 100000);
      if (fault === "prod") (w.env as { OA_ENV: string }).OA_ENV = "prod";
      const before = w.fake.writes().length;
      const rowVersion =
        Number(w.install(s.installId)?.row_version) +
        Number(fault === "stale row");
      const registration = w.db
        .prepare("SELECT * FROM staging_fixtures WHERE install_id=?")
        .get(s.installId) as unknown as Fixture;
      const id = seedJob(w, {
        kind: "upgrade",
        installId: s.installId,
        args: {
          from: V1,
          to: V2,
          target: V2,
          generation: 1,
          rowVersion,
          ...(fault === "override" ? { nonAdditive: true } : {}),
        },
        actor: "system",
        actorKey: FIXTURE_ACTOR,
        signupId: fault === "wrong signup" ? canary.jobId : s.jobId,
        requestId: hopId(s.installId, 1, V1, V2),
      });
      w.db
        .prepare("UPDATE jobs SET body_hash=? WHERE id=?")
        .run(await fixtureUpgradeHash(registration, V1, V2), id);
      if (fault === "changed lease")
        w.db
          .prepare(
            "UPDATE staging_fixtures SET lease_id='changed' WHERE install_id=?",
          )
          .run(s.installId);
      const error = await runManage(
        w.ctx,
        event(id),
        stepRunner(w.clock).step,
      ).then(
        () => null,
        (e) => e,
      );
      const r = { job: w.job(id), error };
      if (fault === "ready") {
        expect(r.error).toBeNull();
        expect(r.job?.status).toBe("done");
        expect(w.install(s.installId)?.version).toBe(V2);
      } else {
        expect(r.job?.status).toBe("failed");
        expect(w.fake.writes()).toHaveLength(before);
        expect(w.install(s.installId)?.version).toBe(V1);
      }
    },
  );

  it("#1343: an install on DO tag v3, to a release binding BusHub: do_step_required names the step, and the fleet halt shows it", async () => {
    // The server template binds BusHub (#1425): the target. The step,
    // 0.24.5, is the same template with BusHub added but unbound. V2 binds
    // it too, so it is no step.
    const TARGET = "0.25.0";
    const STEP = "0.24.5";
    const tpl = parseTemplate(new TextDecoder().decode(FIX.TEMPLATE_BYTES));
    // The step unbinds BusHub and every class a later migration adds (public
    // v0.179.0 also binds DocRoom, v5), so it stays "the release just before
    // BusHub" for any future class.
    const migrations = (tpl.migrations ?? []) as {
      tag: string;
      new_sqlite_classes?: string[];
    }[];
    const busHubAt = migrations.findIndex((m) =>
      m.new_sqlite_classes?.includes("BusHub"),
    );
    expect(busHubAt).toBeGreaterThanOrEqual(0);
    const newer = new Set(
      migrations.slice(busHubAt).flatMap((m) => m.new_sqlite_classes ?? []),
    );
    const unbound = {
      ...tpl,
      durable_objects: {
        bindings: (tpl.durable_objects?.bindings ?? []).filter(
          (x: { class_name: string }) => !newer.has(x.class_name),
        ),
      },
    };
    for (const variant of ["release", "redline"] as const) {
      await seedRelease(w.r2, FIX.makeRelease(), TARGET, variant);
      await seedRelease(
        w.r2,
        FIX.makeRelease({ template: unbound }),
        STEP,
        variant,
      );
    }
    const s = await active({ slug: "stepco", version: V1 });
    // An install from before BusHub: its live tag is v3.
    w.db
      .prepare("UPDATE installs SET do_migration_tag = 'v3' WHERE id = ?")
      .run(s.installId);
    const writes = w.fake.writes().length;
    const r = await manage("upgrade", s.installId, {
      args: { from: V1, to: TARGET },
      actor: "system",
      actorKey: SYSTEM_ACTOR.key,
      requestId: fleetRequestId(s.installId, TARGET),
    });
    expect(r.job).toMatchObject({
      status: "failed",
      error_code: "do_step_required",
      intermediate_version: STEP,
    });
    // #461: the step's text first, then the refusal's redacted reason.
    const msg = String(r.job?.error_message ?? "");
    expect(
      msg.startsWith(
        `Upgrade this install to ${STEP} first: the target adds Durable Object classes it can't jump to. Reason: `,
      ),
    ).toBe(true);
    expect(msg).toContain("BusHub");
    // The install id is a request value: redacted.
    expect(msg).not.toContain(s.installId);
    expect(msg).toContain("Reason: install [value]");
    expect(msg.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    expect(w.fake.writes().length).toBe(writes);
    expect(w.install(s.installId)).toMatchObject({ version: V1, lease: null });
    // The fleet reads what was stored: the install from the row, the step
    // from the stored text.
    const c = await fleetConditions(
      {
        PLATFORM_DB: w.env.PLATFORM_DB,
        CF_VERSION_METADATA: { id: "x", tag: `v${TARGET}`, timestamp: "" },
        FLEET_CANARY: s.installId,
      } as never,
      w.clock.t,
    );
    expect(c.fleet_halted.open).toBe(true);
    expect(c.fleet_halted.rows).toContainEqual(
      expect.objectContaining({
        install_id: s.installId,
        job_id: r.id,
        code: "do_step_required",
        version: TARGET,
        message: expect.stringContaining(
          `Upgrade this install to ${STEP} first`,
        ),
      }),
    );
  });

  it("upgrade refusals: from moved is invalid_state; to at or below from is downgrade_refused", async () => {
    const s = await active({ slug: "refuseco" });
    const moved = await manage("upgrade", s.installId, {
      args: { from: V1, to: "0.25.0" },
    });
    expect(moved.job).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    const down = await manage("upgrade", s.installId, {
      args: { from: V2, to: V1 },
    });
    expect(down.job).toMatchObject({
      status: "failed",
      error_code: "downgrade_refused",
    });
    expect(w.install(s.installId)?.version).toBe(V2);
  });

  it.each(["deploy", "token completion"] as const)(
    "a %s wake starts the next system upgrade",
    async (trigger) => {
      const canary = await active({ slug: "wakecanary", version: V1 });
      const member = await active({ slug: "wakemember", version: V1 });
      w.db.prepare("UPDATE install_lifecycle SET health = 'ok'").run();
      w.db
        .prepare(
          "INSERT INTO platform_state (key, value, updated_at) VALUES (?, ?, ?)",
        )
        .run(FLEET_VERIFIED_PREFIX + V2, w.clock.t, w.clock.t);
      const tag = `v${V2}`;
      let body: unknown = { env: "staging", tag };
      if (trigger === "token completion") {
        const send = vi.fn(async (_message: { jobId: string }) => {});
        w.ctx.env.FLEET_WAKE = { send } as unknown as Queue<{ jobId: string }>;
        const completed = await manage("upgrade", canary.installId, {
          actor: "token",
          args: { from: V1, to: V2 },
        });
        expect(completed.job).toMatchObject({
          actor_kind: "token",
          status: "done",
        });
        expect(send.mock.calls).toEqual([[{ jobId: completed.id }]]);
        body = send.mock.calls[0]?.[0];
      }
      const { batch, acked, retried } = wakeBatch([1], w.clock.t);
      const smoke = vi.fn(async () => ({ ok: true as const, notes: [] }));
      const env = {
        OA_ENV: ENV,
        PLATFORM_DB: w.env.PLATFORM_DB,
        MANAGE_INSTALL: w.manage,
        FLEET_CANARY: canary.installId,
        FLEET_SMOKE: "required",
        CF_VERSION_METADATA: {
          id: "test",
          tag,
          timestamp: new Date(w.clock.t).toISOString(),
        },
        PROVISIONER: fakeProvisionerRpc({
          releases: [
            {
              version: V2,
              installable: true,
              latest: true,
              variants: ["release"],
              publishedAt: 1,
            },
          ],
        }),
      };
      const outcome = await fleetWake(
        { ...batch, messages: batch.messages.map((m) => ({ ...m, body })) },
        env,
        w.clock.t,
        {
          fleet: {
            probe: async (id) =>
              Response.json({
                ok: true,
                installId: id,
                version: w.install(id)?.version,
              }),
            smoke,
          },
        },
      );
      expect(outcome).toBe("ok");
      expect(acked).toEqual([0]);
      expect(retried).toEqual([]);
      expect(smoke).toHaveBeenCalledTimes(trigger === "deploy" ? 0 : 1);
      const next = trigger === "deploy" ? canary.installId : member.installId;
      expect(
        w.all(
          "SELECT install_id, request_id FROM jobs WHERE kind = 'upgrade' AND actor_kind = 'system'",
        ),
      ).toEqual([{ install_id: next, request_id: fleetRequestId(next, V2) }]);
      expect(w.manage.created).toHaveLength(1);
    },
  );

  // cloud #264, Leo: "Everything should be event-based, push, never PULL".
  // A job's end is the fleet's next event: { jobId } to oa-<p>-fleet-wake.
  it("cloud #264: a job's end posts { jobId } to FLEET_WAKE after done, or after fail before any lease wait; unbound, nothing", async () => {
    const sent: unknown[] = [];
    const order: string[] = [];
    const queue = {
      send: async (m: unknown) => {
        order.push("send");
        sent.push(m);
      },
    } as unknown as Queue<{ jobId: string }>;
    w.ctx.env.FLEET_WAKE = queue;
    const s = await active({ slug: "wakeco", version: V1 });
    const ok = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    expect(ok.job?.status).toBe("done");
    expect(ok.log.map((l) => l.name)).toEqual([
      "load",
      "recheck",
      "release_gate",
      "upload",
      "done",
      "fleet_wake",
    ]);
    expect(sent).toEqual([{ jobId: ok.id }]);
    // A failed job: the wake follows fail, so a failed fleet upgrade halts
    // its version on that event.
    await w.r2.put(FLOOR_KEY, JSON.stringify(signFloor(floorOf())));
    const t = await active({ slug: "wakefail", version: V1 });
    await w.r2.put(
      FLOOR_KEY,
      JSON.stringify(signFloor(floorOf({ revoked: [V2] }))),
    );
    const bad = await manage("upgrade", t.installId, {
      args: { from: V1, to: V2 },
    });
    expect(bad.job?.status).toBe("failed");
    const names = bad.log.map((l) => l.name);
    expect(names.indexOf("fleet_wake")).toBe(names.indexOf("fail") + 1);
    expect(sent).toEqual([{ jobId: ok.id }, { jobId: bad.id }]);
    // A send that keeps failing never changes the job's outcome.
    await w.r2.put(FLOOR_KEY, JSON.stringify(signFloor(floorOf())));
    w.ctx.env.FLEET_WAKE = {
      send: async () => {
        throw new Error("queue 503");
      },
    } as unknown as Queue<{ jobId: string }>;
    const u = await active({ slug: "wakedown", version: V1 });
    const down = await manage("upgrade", u.installId, {
      args: { from: V1, to: V2 },
    });
    expect(down.error).toBeNull();
    expect(down.job?.status).toBe("done");
    expect(logged()).toContain("provisioner fleet_wake failed");
    // Unbound (a config from before it): no step, no message.
    w.ctx.env.FLEET_WAKE = undefined;
    const v = await active({ slug: "wakenone", version: V1 });
    const none = await manage("upgrade", v.installId, {
      args: { from: V1, to: V2 },
    });
    expect(none.log.map((l) => l.name)).not.toContain("fleet_wake");
    expect(order).toEqual(["send", "send"]);
  });

  it("an upgrade to a below-floor or revoked version: release_unverified, still on from (3.5, #1029)", async () => {
    for (const [slug, floor] of [
      ["belowco", floorOf({ minVersion: "0.25.0" })],
      ["revokco", floorOf({ revoked: [V2] })],
    ] as const) {
      await w.r2.put(FLOOR_KEY, JSON.stringify(signFloor(floorOf())));
      const s = await active({ slug, version: V1 });
      await w.r2.put(FLOOR_KEY, JSON.stringify(signFloor(floor)));
      const r = await manage("upgrade", s.installId, {
        args: { from: V1, to: V2 },
      });
      expect(r.job).toMatchObject({
        status: "failed",
        error_code: "release_unverified",
      });
      expect(w.install(s.installId)?.version).toBe(V1);
    }
  });

  it("an upgrade whose health fails stays on `to`: upgrade_incomplete, never reverted (#1106)", async () => {
    const s = await active({ slug: "rbco", version: V1 });
    // Only the new version is unhealthy.
    w.fake.health = (sc) =>
      (sc.metadata.tags as string[]).includes(`v${V2}`)
        ? new Response(null, { status: 503 })
        : undefined;
    const r = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    w.fake.health = undefined;
    expect(r.job).toMatchObject({ status: "failed" });
    expect(r.job?.error_code).toBe("upgrade_incomplete");
    expect(w.install(s.installId)).toMatchObject({
      version: V2,
      previous_version: V1,
      lease: null,
      state: "active",
    });
    const audited = (action: string) =>
      w.all(
        "SELECT 1 FROM hosted_audit WHERE install_id = ? AND action = ?",
        s.installId,
        action,
      );
    expect(audited("upgrade.forward_fix")).toHaveLength(1);
    expect(audited("rollback.done")).toHaveLength(0);
  });

  describe("the #1106 failhealth test seam (request id prefix)", () => {
    const rid = "rl-failhealth-0123456789abcdef";
    const audited = (id: string, action: string) =>
      w.all(
        "SELECT 1 FROM hosted_audit WHERE install_id = ? AND action = ?",
        id,
        action,
      );

    it("on a staging rl-f- test-hooks install: upgrade_incomplete, on `to`, forward_fix, no rollback", async () => {
      const s = await active({
        slug: "rl-f-seam",
        testHooks: true,
        version: V1,
      });
      const r = await manage("upgrade", s.installId, {
        args: { from: V1, to: V2 },
        requestId: rid,
      });
      expect(r.job).toMatchObject({ status: "failed" });
      expect(r.job?.error_code).toBe("upgrade_incomplete");
      expect(w.install(s.installId)).toMatchObject({
        version: V2,
        state: "active",
        lease: null,
      });
      expect(audited(s.installId, "upgrade.failed")).toHaveLength(1);
      expect(audited(s.installId, "upgrade.forward_fix")).toHaveLength(1);
      expect(audited(s.installId, "rollback.start")).toHaveLength(0);
    });

    it.each([
      ["a non-rl- install", { slug: "seamco", testHooks: true }],
      [
        "an rl- install that is not rl-f-",
        { slug: "rl-a-seam", testHooks: true },
      ],
      ["an rl-f- install without test hooks", { slug: "rl-f-plain" }],
    ])("is refused on %s, nothing uploaded", async (_n, seed) => {
      const s = await active({ ...seed, version: V1 });
      const r = await manage("upgrade", s.installId, {
        args: { from: V1, to: V2 },
        requestId: rid,
      });
      expect(r.job).toMatchObject({ status: "failed" });
      expect(r.job?.error_code).toBe("invalid_state");
      expect(r.job?.step).toBe("recheck");
      expect(w.install(s.installId)).toMatchObject({ version: V1 });
      expect(audited(s.installId, "upgrade.start")).toHaveLength(0);
    });

    it("the #1501 kill seam is refused on a non-rl-f- install, nothing uploaded", async () => {
      const s = await active({
        slug: "rl-a-seam",
        testHooks: true,
        version: V1,
      });
      const r = await manage("upgrade", s.installId, {
        args: { from: V1, to: V2 },
        requestId: "rl-killupgrade-0123456789ab",
      });
      expect(r.job).toMatchObject({ status: "failed" });
      expect(r.job?.error_code).toBe("invalid_state");
      expect(r.job?.step).toBe("recheck");
      expect(w.install(s.installId)).toMatchObject({ version: V1 });
      expect(audited(s.installId, "upgrade.start")).toHaveLength(0);
    });

    it("is refused in prod, even on a test-hooks rl-f- row", async () => {
      const s = await active({
        slug: "rl-f-seam",
        testHooks: true,
        version: V1,
      });
      (w.ctx.env as { OA_ENV: string }).OA_ENV = "prod";
      const r = await manage("upgrade", s.installId, {
        args: { from: V1, to: V2 },
        requestId: rid,
      });
      expect(r.job).toMatchObject({ status: "failed" });
      expect(r.job?.error_code).toBe("invalid_state");
      expect(r.job?.step).toBe("recheck");
      expect(w.install(s.installId)).toMatchObject({ version: V1 });
      expect(audited(s.installId, "upgrade.start")).toHaveLength(0);
    });

    it("an ordinary request id on an rl- install is an ordinary upgrade", async () => {
      const s = await active({
        slug: "rl-f-seam",
        testHooks: true,
        version: V1,
      });
      const r = await manage("upgrade", s.installId, {
        args: { from: V1, to: V2 },
      });
      expect(r.job).toMatchObject({ status: "done" });
      expect(audited(s.installId, "upgrade.forward_fix")).toHaveLength(0);
    });
  });

  it("an upgrade whose script fails verify_clean: paused, prod_dirty, still on `to`", async () => {
    const s = await active({ slug: "dirtyup", version: V1 });
    w.fake.settingsEdit = (_x, b) => [...b, { name: "EXTRA", type: "service" }];
    const r = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    w.fake.settingsEdit = undefined;
    expect(r.job).toMatchObject({ status: "failed", error_code: "prod_dirty" });
    expect(w.hosts("dirtyup")).toEqual([
      `paused:${s.installId}`,
      `paused:${s.installId}`,
    ]);
    expect(w.lifecycle(s.installId)?.serving_mode).toBe("paused");
    expect(w.install(s.installId)).toMatchObject({
      version: V2,
      state: "active",
      lease: null,
    });
  });

  it("an upgrade with no rollback (the DO tag moved): upgrade_incomplete, on `to`", async () => {
    const s = await active({ slug: "fwdco", version: V1 });
    w.db
      .prepare(
        "UPDATE install_versions SET do_migration_tag = 'v-older' WHERE install_id = ? AND version = ?",
      )
      .run(s.installId, V1);
    w.fake.health = (sc) =>
      (sc.metadata.tags as string[]).includes(`v${V2}`)
        ? new Response(null, { status: 503 })
        : undefined;
    const r = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    w.fake.health = undefined;
    expect(r.job).toMatchObject({
      status: "failed",
      error_code: "upgrade_incomplete",
    });
    expect(w.install(s.installId)).toMatchObject({
      version: V2,
      lease: null,
    });
    expect(r.log.map((l) => l.name)).not.toContain("fail_release");
  });

  it("an upgrade whose lease was taken mid-run: fail goes by the lease this run claimed, never the newer one", async () => {
    const s = await active({ slug: "stolenco", version: V1 });
    const id = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      args: { from: V1, to: V2 },
    });
    // jobs.step = upload is written twice per attempt: by the step wrapper
    // before the body, then by the provisioner's report after its claim.
    // At that second write another holder takes the row (a lost lease).
    const db = w.env.PLATFORM_DB;
    const prepare = db.prepare.bind(db);
    let marks = 0;
    let mine: string | null = null;
    db.prepare = (sql: string) => {
      const st = prepare(sql);
      if (!sql.startsWith("UPDATE jobs SET step = ?2")) return st;
      const bind = st.bind.bind(st);
      st.bind = (...a: unknown[]) => {
        if (a[0] === id && a[1] === "upload" && ++marks === 2) {
          mine = w.install(s.installId)?.lease as string | null;
          w.db
            .prepare(
              "UPDATE installs SET lease = 'stolen', lease_until = ? WHERE id = ?",
            )
            .run(w.clock.t + 30 * 60_000, s.installId);
        }
        return bind(...a);
      };
      return st;
    };
    const r = stepRunner(w.clock);
    await runManage(w.ctx, event(id), r.step).catch(() => {});
    db.prepare = prepare;
    // A job's token: its job part, then this attempt's random part (#1326).
    expect(mine).toMatch(/^[0-9a-f]{16}\.[0-9a-f]{32}$/);
    expect(w.job(id)?.status).toBe("failed");
    // The stolen lease was claimed after the job started, so the started_at
    // rule alone would release it; the run's own claim says it is not ours.
    expect(r.log.map((l) => l.name)).not.toContain("fail_release");
    expect(w.install(s.installId)).toMatchObject({ lease: "stolen" });
    expect(JSON.parse(w.job(id)?.args as string)).toEqual({ from: V1, to: V2 });
  });

  it("an upgrade refused while another job's lease holds the row upgrading leaves that lease alone", async () => {
    const s = await active({ slug: "otherco", version: V1 });
    const until = w.clock.t + 20 * 60_000;
    w.db
      .prepare(
        "UPDATE installs SET state = 'upgrading', lease = 'theirs', lease_until = ? WHERE id = ?",
      )
      .run(until, s.installId);
    const r = await manage("upgrade", s.installId, {
      // A claimedLease in args is never read: args is the request (8.3).
      args: { from: V1, to: V2, claimedLease: "theirs" },
    });
    expect(r.job?.status).toBe("failed");
    expect(r.log.map((l) => l.name)).not.toContain("fail_release");
    expect(w.clock.t).toBeLessThan(until);
    expect(w.install(s.installId)).toMatchObject({
      state: "upgrading",
      lease: "theirs",
    });
  });

  describe("#1501: a row left upgrading on `to` by a killed attempt (it died after the version write)", () => {
    /** The row as a dead attempt left it, under `holder`'s lease. */
    const left = async (holder: string) => {
      const s = await active({ slug: "killco", version: V1 });
      const id = seedJob(w, {
        kind: "upgrade",
        installId: s.installId,
        args: { from: V1, to: V2 },
      });
      w.db
        .prepare(
          "UPDATE installs SET state = 'upgrading', version = ?, previous_version = ?, lease = ?, lease_until = ? WHERE id = ?",
        )
        .run(
          V2,
          V1,
          `${leaseJobPart(jobHolder(holder === "own" ? id : holder))}${"ab".repeat(16)}`,
          w.clock.t + 20 * 60_000,
          s.installId,
        );
      const error = await runManage(
        w.ctx,
        event(id),
        stepRunner(w.clock).step,
      ).then(
        () => null,
        (x: unknown) => x as Error,
      );
      return { s, id, error, job: w.job(id) };
    };

    it("the same job's retry renders again and finishes active on `to`", async () => {
      const { s, job } = await left("own");
      expect(job?.status).toBe("done");
      expect(w.install(s.installId)).toMatchObject({
        state: "active",
        version: V2,
        previous_version: V1,
        lease: null,
      });
    });

    it("another job's lease on the same row stays refused, the row untouched", async () => {
      const { s, job } = await left("someone-else");
      expect(job?.status).toBe("failed");
      expect(job?.error_code).toBe("invalid_state");
      expect(w.install(s.installId)).toMatchObject({
        state: "upgrading",
        version: V2,
        previous_version: V1,
      });
      expect(w.install(s.installId)?.lease).toBe(
        `${leaseJobPart(jobHolder("someone-else"))}${"ab".repeat(16)}`,
      );
    });
  });

  it("rollback: back on previous_version; a replay changes nothing", async () => {
    const s = await active({ slug: "backco", version: V1 });
    await manage("upgrade", s.installId, { args: { from: V1, to: V2 } });
    const r = await manage("rollback", s.installId, {
      args: { from: V2, to: V1 },
      twice: true,
    });
    expect(r.error).toBeNull();
    expect(w.install(s.installId)).toMatchObject({
      version: V1,
      state: "active",
    });
  });
});

describe("suspend, resume, delete, restore (5.5, 5.6)", () => {
  it("suspend pauses HOSTS and sign-in, then records; resume records, then serves", async () => {
    const s = await active({ slug: "pauseco" });
    const r = await manage("suspend", s.installId, {
      args: { reason: "billing" },
    });
    expect(r.error).toBeNull();
    expect(w.hosts("pauseco")).toEqual([
      `paused:${s.installId}`,
      `paused:${s.installId}`,
    ]);
    expect(w.signin(s.installId)?.disabled).toBe(true);
    expect(w.lifecycle(s.installId)).toMatchObject({
      serving_mode: "paused",
      suspended_at: expect.any(Number),
      suspend_reason: "billing",
    });
    expect(w.status(s.installId)?.state).toBe("suspended");
    // A second suspend is not a transition from suspended.
    expect(
      (await manage("suspend", s.installId, { args: { reason: "x" } })).job
        ?.error_code,
    ).toBe("invalid_state");
    const back = await manage("resume", s.installId, { twice: true });
    expect(back.error).toBeNull();
    expect(w.hosts("pauseco")).toEqual([s.installId, s.installId]);
    expect(w.signin(s.installId)?.disabled).toBeUndefined();
    expect(w.lifecycle(s.installId)).toMatchObject({
      serving_mode: "serving",
      suspended_at: null,
      suspend_reason: null,
    });
  });

  // #1182: suspend asks the install to close its open sockets, after the pause.
  it("suspend calls the install's oa:close-sockets once, after both HOSTS keys are paused", async () => {
    const s = await active({ slug: "sockco" });
    const before = w.fake.scheduledCalls.length;
    const r = await manage("suspend", s.installId, {
      args: { reason: "billing" },
    });
    expect(r.error).toBeNull();
    const calls = w.fake.scheduledCalls.slice(before);
    expect(calls).toEqual([
      {
        script: expect.stringMatching(new RegExp(`${s.installId}$`)),
        cron: CLOSE_SOCKETS_JOB,
        hosts: [`paused:${s.installId}`, `paused:${s.installId}`],
      },
    ]);
    expect(closeAudit()).toEqual([
      {
        actor_kind: "system",
        action: "suspend.close_sockets",
        install_id: s.installId,
        job_id: r.id,
        outcome: "ok",
        code: "ok",
      },
    ]);
    // Resume asks the install to clear the marker (#228).
    const n = w.fake.scheduledCalls.length;
    expect((await manage("resume", s.installId)).error).toBeNull();
    expect(w.fake.scheduledCalls.length - n).toBe(1);
  });

  it.each([
    ["throw", () => Promise.reject(new Error("unknown system job a@b.co"))],
    ["outcome", () => Promise.resolve({ outcome: "exception" })],
  ] as const)(
    "a close-sockets call that fails (%s) logs one fixed line and the suspend completes",
    async (cat, fail) => {
      const s = await active({ slug: `fail${cat}` });
      w.fake.onScheduled = fail;
      const r = await manage("suspend", s.installId, {
        args: { reason: "billing" },
      });
      expect(r.error).toBeNull();
      expect(w.fake.scheduledCalls.at(-1)?.cron).toBe(CLOSE_SOCKETS_JOB);
      expect(w.hosts(`fail${cat}`)).toEqual([
        `paused:${s.installId}`,
        `paused:${s.installId}`,
      ]);
      expect(w.lifecycle(s.installId)).toMatchObject({
        serving_mode: "paused",
        suspended_at: expect.any(Number),
      });
      expect(w.status(s.installId)?.state).toBe("suspended");
      expect(closeAudit()).toMatchObject([
        { outcome: "error", code: cat, job_id: r.id },
      ]);
      const lines = (warn?.mock.calls ?? []).filter(
        (c) => c[0] === CLOSE_SOCKETS_FAILED,
      );
      expect(lines).toEqual([[CLOSE_SOCKETS_FAILED, cat]]);
      // No id, no error text.
      expect(JSON.stringify(lines)).not.toContain(s.installId);
      expect(JSON.stringify(lines)).not.toContain("a@b.co");
    },
  );

  it("a failing audit write logs a fixed line and the suspend completes", async () => {
    const s = await active({ slug: "auditfail" });
    const db = w.ctx.env.PLATFORM_DB;
    const prepare = db.prepare.bind(db);
    db.prepare = ((q: string) => {
      if (q.includes("INTO admin_audit")) throw new Error("boom a@b.co");
      return prepare(q);
    }) as typeof db.prepare;
    const r = await manage("suspend", s.installId, {
      args: { reason: "billing" },
    });
    db.prepare = prepare;
    expect(r.error).toBeNull();
    expect(w.status(s.installId)?.state).toBe("suspended");
    expect(closeAudit()).toEqual([]);
    const lines = (warn?.mock.calls ?? []).filter(
      (c) => c[0] === CLOSE_AUDIT_FAILED,
    );
    expect(lines).toEqual([[CLOSE_AUDIT_FAILED]]);
  });

  it("a close-sockets call that never settles times out, logged; it never throws", async () => {
    const s = await active({ slug: "stallco" });
    w.fake.onScheduled = () => new Promise(() => {});
    expect(await closeInstallSockets(w.ctx, s.installId, 20)).toBe("timeout");
    expect(
      (warn?.mock.calls ?? []).filter((c) => c[0] === CLOSE_SOCKETS_FAILED),
    ).toEqual([[CLOSE_SOCKETS_FAILED, "timeout"]]);
  });

  describe("#228: resume clears the install's bus suspend marker", () => {
    const resumeAudit = () =>
      w.all(
        "SELECT action, install_id, job_id, outcome, code, detail FROM admin_audit WHERE action = 'resume.clear_suspended'",
      );

    it("calls oa:resume while HOSTS is still paused, and records ok", async () => {
      const s = await active({ slug: "resnew" });
      expect(
        (await manage("suspend", s.installId, { args: { reason: "billing" } }))
          .error,
      ).toBeNull();
      const n = w.fake.scheduledCalls.length;
      const r = await manage("resume", s.installId);
      expect(r.error).toBeNull();
      expect(w.fake.scheduledCalls.slice(n)).toEqual([
        {
          script: expect.stringMatching(new RegExp(`${s.installId}$`)),
          cron: "oa:resume",
          hosts: [`paused:${s.installId}`, `paused:${s.installId}`],
        },
      ]);
      expect(w.hosts("resnew")).toEqual([s.installId, s.installId]);
      expect(resumeAudit()).toEqual([
        {
          action: "resume.clear_suspended",
          install_id: s.installId,
          job_id: r.id,
          outcome: "ok",
          code: "ok",
          detail: "attempts=1",
        },
      ]);
    });

    const setVersion = (id: string, v: string) =>
      w.db.prepare("UPDATE installs SET version = ? WHERE id = ?").run(v, id);

    it("an install below 0.171.0 and a call that throws 3 times: the resume still completes, audit code throw", async () => {
      const s = await active({ slug: "resthrow" });
      setVersion(s.installId, "0.170.9");
      expect(
        (await manage("suspend", s.installId, { args: { reason: "billing" } }))
          .error,
      ).toBeNull();
      const n = w.fake.scheduledCalls.length;
      w.fake.onScheduled = () => Promise.reject(new Error("unknown job"));
      const r = await manage("resume", s.installId);
      expect(r.error).toBeNull();
      expect(w.fake.scheduledCalls.length - n).toBe(3);
      expect(w.hosts("resthrow")).toEqual([s.installId, s.installId]);
      expect(w.status(s.installId)?.state).toBe("active");
      expect(resumeAudit()).toMatchObject([
        { outcome: "error", code: "throw", detail: "attempts=3", job_id: r.id },
      ]);
    });

    it("an install at 0.171.0 and a call that throws 3 times: the step fails and HOSTS stays paused", async () => {
      const s = await active({ slug: "resloud" });
      setVersion(s.installId, RESUME_JOB_MIN_VERSION);
      expect(
        (await manage("suspend", s.installId, { args: { reason: "billing" } }))
          .error,
      ).toBeNull();
      w.fake.onScheduled = () => Promise.reject(new Error("marker write"));
      const r = await manage("resume", s.installId);
      expect(r.error).not.toBeNull();
      expect(r.job?.status).not.toBe("done");
      expect(w.hosts("resloud")).toEqual([
        `paused:${s.installId}`,
        `paused:${s.installId}`,
      ]);
      expect(resumeAudit()[0]).toMatchObject({
        outcome: "error",
        code: "throw",
        detail: "attempts=3",
      });
    });
  });

  it("suspend retries a failing close-sockets up to 3 times, then still completes", async () => {
    const s = await active({ slug: "retryco" });
    const before = w.fake.scheduledCalls.length;
    w.fake.onScheduled = () => Promise.reject(new Error("nope"));
    const r = await manage("suspend", s.installId, {
      args: { reason: "billing" },
    });
    expect(r.error).toBeNull();
    expect(w.fake.scheduledCalls.length - before).toBe(3);
    expect(w.status(s.installId)?.state).toBe("suspended");
    expect(closeAudit()).toMatchObject([{ outcome: "error", code: "throw" }]);
  });

  it("suspend stops retrying close-sockets at the first ok", async () => {
    const s = await active({ slug: "retryok" });
    const before = w.fake.scheduledCalls.length;
    let n = 0;
    w.fake.onScheduled = () =>
      ++n < 2 ? Promise.reject(new Error("once")) : Promise.resolve(undefined);
    const r = await manage("suspend", s.installId, {
      args: { reason: "billing" },
    });
    expect(r.error).toBeNull();
    expect(w.fake.scheduledCalls.length - before).toBe(2);
    expect(closeAudit()).toMatchObject([{ outcome: "ok", code: "ok" }]);
  });

  it("delete closes and starts the grace; restore reopens (paused if it was suspended)", async () => {
    const s = await active({ slug: "delco" });
    const d = await manage("delete", s.installId);
    expect(d.error).toBeNull();
    expect(w.hosts("delco")).toEqual([
      `closed:${s.installId}`,
      `closed:${s.installId}`,
    ]);
    const lc = w.lifecycle(s.installId) as {
      deleted_at: number;
      purge_at: number;
    };
    expect(lc.purge_at - lc.deleted_at).toBe(GRACE_MS);
    expect(w.status(s.installId)?.state).toBe("deleting");
    expect((await manage("restore", s.installId)).error).toBeNull();
    expect(w.hosts("delco")).toEqual([s.installId, s.installId]);
    expect(w.status(s.installId)?.state).toBe("active");

    await manage("suspend", s.installId, { args: { reason: "r" } });
    await manage("delete", s.installId);
    expect((await manage("restore", s.installId)).error).toBeNull();
    expect(w.hosts("delco")).toEqual([
      `paused:${s.installId}`,
      `paused:${s.installId}`,
    ]);
    expect(w.status(s.installId)?.state).toBe("suspended");
  });

  it("restore after purge_at is refused", async () => {
    const s = await active({ slug: "lateco" });
    await manage("delete", s.installId);
    w.clock.t += GRACE_MS + 1;
    const r = await manage("restore", s.installId);
    expect(r.job).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    expect(w.hosts("lateco")).toEqual([
      `closed:${s.installId}`,
      `closed:${s.installId}`,
    ]);
    // The fail step reconciled the mode from HOSTS.
    expect(w.lifecycle(s.installId)?.serving_mode).toBe("closed");
  });

  it("OIDC acts only on rl- test installs on staging, and never releases a lease (4.4)", async () => {
    const plainOne = await active({ slug: "notrl" });
    const up = await manage("upgrade", plainOne.installId, {
      actor: "oidc",
      args: { from: V2, to: V2 },
    });
    expect(up.job?.error_code).toBe("invalid_state");
    const del = await manage("delete", plainOne.installId, { actor: "oidc" });
    expect(del.job?.error_code).toBe("invalid_state");
    expect(w.status(plainOne.installId)?.state).toBe("active");
    const rl = await active({ slug: "rl-x", actor: "oidc", testHooks: true });
    expect(
      (await manage("release_lease", rl.installId, { actor: "oidc" })).job
        ?.error_code,
    ).toBe("invalid_state");
    // On a prod config the recheck refuses OIDC before anything else.
    (w.env as { OA_ENV: string }).OA_ENV = "prod";
    const prod = await manage("suspend", rl.installId, {
      actor: "oidc",
      args: { reason: "r" },
    });
    w.env.OA_ENV = ENV;
    expect(prod.log.find((l) => l.name === "recheck")?.error?.message).toBe(
      `invalid_state: ${JOB_ERROR_TEXT.invalid_state}`,
    );
    expect(logged()).toContain('"detail":"OIDC is staging only"');
    expect(w.status(rl.installId)?.state).toBe("active");
  });

  it("the staging test member's jobs act only on rl-agents (TEST_MEMBER)", async () => {
    const tm = { actor: "oidc" as const, actorKey: "oidc:42:test-member" };
    const other = await active({
      slug: "rl-y",
      actor: "oidc",
      testHooks: true,
    });
    const r = await manage("suspend", other.installId, {
      ...tm,
      args: { reason: "r" },
    });
    expect(r.job?.error_code).toBe("invalid_state");
    expect(logged()).toContain(
      '"detail":"the test member acts only on its own install"',
    );
    expect(w.status(other.installId)?.state).toBe("active");
    // Red-line's key on the same install is unchanged.
    expect(
      (
        await manage("suspend", other.installId, {
          actor: "oidc",
          actorKey: "oidc:42",
          args: { reason: "r" },
        })
      ).error,
    ).toBeNull();
    const mine = await active({
      slug: "rl-agents",
      actor: "oidc",
      testHooks: true,
    });
    expect(
      (
        await manage("suspend", mine.installId, {
          ...tm,
          args: { reason: "r" },
        })
      ).error,
    ).toBeNull();
    expect(w.status(mine.installId)?.state).toBe("suspended");
  });

  it("a token may not run an admin-only kind (TRANSITIONS)", async () => {
    const s = await active({ slug: "tokco" });
    const r = await manage("release_lease", s.installId, { actor: "token" });
    expect(r.job?.error_code).toBe("invalid_state");
  });
});

describe("purge and discard (5.6, 2.5 item 4)", () => {
  it("an admin purge of a deleting install tears it down; no HOSTS key is left", async () => {
    const s = await active({ slug: "purgeco" });
    await manage("delete", s.installId);
    const r = await manage("purge", s.installId);
    expect(r.error).toBeNull();
    expect(w.install(s.installId)?.state).toBe("deleted");
    expect(w.hosts("purgeco")).toEqual([undefined, undefined]);
    expect(w.lifecycle(s.installId)?.serving_mode).toBe("unmapped");
    expect(w.status(s.installId)?.state).toBe("deleted");
  });

  it("a purge deletes an install's OAuth namespace if it has one, and is not troubled when it has none (#1008)", async () => {
    const titles = () =>
      [...w.fake.kv.values()]
        .map((k) => k.title)
        .filter((t) => t.endsWith("-oauth"));
    const withNs = await active({ slug: "withns" });
    expect(titles()).toHaveLength(1);
    await manage("delete", withNs.installId);
    expect((await manage("purge", withNs.installId)).error).toBeNull();
    expect(w.install(withNs.installId)?.state).toBe("deleted");
    expect(titles()).toEqual([]);

    w.env.OAUTH_BORN_D1 = "1";
    const born = await active({ slug: "bornco" });
    expect(titles()).toEqual([]);
    expect(w.install(born.installId)?.kv_id).toBeNull();
    await manage("delete", born.installId);
    const r = await manage("purge", born.installId);
    expect(r.error).toBeNull();
    expect(r.job).toMatchObject({ status: "done" });
    expect(w.install(born.installId)?.state).toBe("deleted");
  });

  it("the scheduler's purge waits for purge_at", async () => {
    const s = await active({ slug: "graceco" });
    await manage("delete", s.installId);
    const early = await manage("purge", s.installId, { actor: "system" });
    expect(early.job?.error_code).toBe("invalid_state");
    expect(w.install(s.installId)?.state).toBe("active");
    w.clock.t += GRACE_MS;
    expect(
      (await manage("purge", s.installId, { actor: "system" })).error,
    ).toBeNull();
    expect(w.install(s.installId)?.state).toBe("deleted");
  });

  it("the scheduler never purges a suspended install in grace; an admin does (5.1)", async () => {
    const s = await active({ slug: "susdel" });
    await manage("suspend", s.installId, { args: { reason: "billing" } });
    await manage("delete", s.installId);
    w.clock.t += GRACE_MS + 1;
    const sys = await manage("purge", s.installId, { actor: "system" });
    expect(sys.job?.error_code).toBe("invalid_state");
    expect(w.install(s.installId)?.state).toBe("active");
    expect((await manage("purge", s.installId)).error).toBeNull();
    expect(w.install(s.installId)?.state).toBe("deleted");
  });

  it("skipDirectoryRevoke: R11's {reason} from an admin passes; from the scheduler it is refused", async () => {
    const s = await active({ slug: "skipco" });
    await manage("delete", s.installId);
    w.clock.t += GRACE_MS + 1;
    const skip = { reason: "directory broker down, ticket 42" };
    const sys = await manage("purge", s.installId, {
      actor: "system",
      args: { skipDirectoryRevoke: skip },
    });
    expect(sys.job?.error_code).toBe("invalid_state");
    const bad = await manage("purge", s.installId, {
      args: { skipDirectoryRevoke: { reason: 7 } },
    });
    expect(bad.job?.error_code).toBe("invalid_state");
    const r = await manage("purge", s.installId, {
      args: { skipDirectoryRevoke: skip },
    });
    expect(r.error).toBeNull();
    expect(w.install(s.installId)?.state).toBe("deleted");
  });

  // The provisioning API's own create-path queries, over the same platform D1
  // (R4: liveClaim refuses a second install; claimAccount takes the account).
  const papi = () => ({ PLATFORM_DB: w.ctx.env.PLATFORM_DB }) as unknown as Env;
  /** A re-sign-up as R4 runs it: "signup_limit" while a live claim holds, else "claimed" or "lost" (guard). */
  const signUpAgain = async (sub: string, signupId: string) => {
    if (await liveClaim(papi(), sub)) return "signup_limit";
    return w.ctx.env.PLATFORM_DB.batch(
      claimAccount(papi(), sub, signupId, w.clock.t),
    ).then(
      () => "claimed",
      () => "lost",
    );
  };
  const claim = (sub: string | null) =>
    w.get(
      "SELECT signup_id, freed_at FROM signup_accounts WHERE owner_sub = ?",
      sub,
    ) as { signup_id: string; freed_at: number | null } | undefined;

  it("purging a deleted self-serve install frees its account; the same account signs up again (#1046)", async () => {
    const s = await active({
      slug: "freeco",
      source: "self-serve",
      tier: "trial",
    });
    const sub = s.sub as string;
    expect(claim(sub)?.freed_at).toBeNull();
    await manage("delete", s.installId);
    // Deleted but not purged: the claim holds.
    expect(claim(sub)?.freed_at).toBeNull();
    expect(await signUpAgain(sub, "signup-2")).toBe("signup_limit");
    expect(await claimedByOther(papi(), sub, "signup-2")).toBe(true);
    w.clock.t += GRACE_MS;
    expect(
      (await manage("purge", s.installId, { actor: "system" })).error,
    ).toBeNull();
    expect(w.install(s.installId)?.state).toBe("deleted");
    expect(claim(sub)?.freed_at).toEqual(expect.any(Number));
    expect(await claimedByOther(papi(), sub, "signup-2")).toBe(false);
    expect(await signUpAgain(sub, "signup-2")).toBe("claimed");
    expect(claim(sub)).toEqual({ signup_id: "signup-2", freed_at: null });
  });

  it("an admin purge of a suspended self-serve install keeps its claim, and logs it (#1046)", async () => {
    const s = await active({
      slug: "banco",
      source: "self-serve",
      tier: "trial",
    });
    const sub = s.sub as string;
    await manage("suspend", s.installId, { args: { reason: "abuse" } });
    await manage("delete", s.installId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await manage("purge", s.installId)).error).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.any(String), s.installId);
    } finally {
      warn.mockRestore();
    }
    expect(w.install(s.installId)?.state).toBe("deleted");
    expect(claim(sub)?.freed_at).toBeNull();
    expect(await signUpAgain(sub, "signup-ban")).toBe("signup_limit");
  });

  it("purging one self-serve install leaves another install's live claim held", async () => {
    const a = await active({
      slug: "twina",
      source: "self-serve",
      tier: "trial",
    });
    const b = await active({
      slug: "twinb",
      source: "self-serve",
      tier: "trial",
    });
    expect(a.sub).not.toBe(b.sub);
    await manage("delete", a.installId);
    w.clock.t += GRACE_MS;
    expect(
      (await manage("purge", a.installId, { actor: "system" })).error,
    ).toBeNull();
    expect(claim(a.sub as string)?.freed_at).toEqual(expect.any(Number));
    expect(claim(b.sub as string)?.freed_at).toBeNull();
    expect(await signUpAgain(b.sub as string, "signup-b2")).toBe(
      "signup_limit",
    );
  });

  it("the purge's free step re-run after a new signup took the account does not free that claim", async () => {
    const s = await active({
      slug: "replayco",
      source: "self-serve",
      tier: "trial",
    });
    const sub = s.sub as string;
    await manage("delete", s.installId);
    w.clock.t += GRACE_MS;
    const id = seedJob(w, {
      kind: "purge",
      installId: s.installId,
      actor: "system",
    });
    // The isolate dies after the unroute step's body (which freed the claim),
    // before its result is stored.
    const results = new Map<string, unknown>();
    const first = stepRunner(w.clock, { results, evictAfter: "unroute" });
    void runManage(w.ctx, event(id), first.step);
    await first.evicted;
    expect(claim(sub)?.freed_at).toEqual(expect.any(Number));
    expect(await signUpAgain(sub, "signup-3")).toBe("claimed");
    // The engine replays the stored steps and runs unroute again from its
    // start: the free statement re-runs.
    const again = stepRunner(w.clock, { results });
    await runManage(w.ctx, event(id), again.step);
    expect(
      again.log.find((l) => l.name === "unroute")?.replayed,
    ).toBeUndefined();
    expect(w.job(id)?.status).toBe("done");
    expect(claim(sub)).toEqual({ signup_id: "signup-3", freed_at: null });
    // Same through a body run twice in one attempt (a lost result).
    const t = await active({
      slug: "twiceco",
      source: "self-serve",
      tier: "trial",
    });
    await manage("delete", t.installId);
    w.clock.t += GRACE_MS;
    await manage("purge", t.installId, { actor: "system", twice: true });
    expect(claim(t.sub)?.freed_at).toEqual(expect.any(Number));
    expect(await signUpAgain(t.sub as string, "signup-4")).toBe("claimed");
    expect(claim(t.sub)).toEqual({ signup_id: "signup-4", freed_at: null });
  });

  it("a purge whose delete fails for good (revoke_pending retries exhausted) leaves the claim held", async () => {
    const s = await active({
      slug: "stuckco",
      source: "self-serve",
      tier: "trial",
    });
    const sub = s.sub as string;
    await manage("delete", s.installId);
    w.clock.t += GRACE_MS;
    // The directory revoke never settles: every delete attempt ends in
    // revoke_pending until the step's retries run out.
    w.fake.revoker = () => {};
    const r = await manage("purge", s.installId, { actor: "system" });
    expect(r.error).not.toBeNull();
    expect(r.log.filter((l) => l.name === "unroute" && l.error)).toHaveLength(
      PURGE_STEP.retries.limit + 1,
    );
    expect(w.install(s.installId)?.state).toBe("deleting");
    expect(claim(sub)).toEqual({
      signup_id: expect.any(String),
      freed_at: null,
    });
    expect(await signUpAgain(sub, "signup-6")).toBe("signup_limit");
  });

  it("a self-serve create that failed WITH an installs row (prod_dirty) keeps its claim until its purge frees it", async () => {
    const s = seedCreate(w, {
      slug: "dirtyfree",
      source: "self-serve",
      tier: "trial",
    });
    const sub = s.sub as string;
    w.fake.settingsEdit = (_s, b) => [...b, { name: "EXTRA", type: "service" }];
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step).catch(
      () => {},
    );
    expect(w.job(s.jobId)?.error_code).toBe("prod_dirty");
    expect(w.install(s.installId)?.state).toBe("creating");
    // The settle keeps the claim: an installs row exists.
    expect(claim(sub)?.freed_at).toBeNull();
    expect(await signUpAgain(sub, "signup-5")).toBe("signup_limit");
    const purge = w.get<{ id: string }>(
      "SELECT id FROM jobs WHERE install_id = ? AND kind = 'purge'",
      s.installId,
    );
    expect(purge).toBeDefined();
    w.fake.settingsEdit = undefined;
    await runManage(
      w.ctx,
      event(purge?.id as string),
      stepRunner(w.clock).step,
    );
    expect(w.job(purge?.id as string)?.status).toBe("done");
    expect(w.install(s.installId)?.state).toBe("deleted");
    expect(claim(sub)?.freed_at).toEqual(expect.any(Number));
    expect(await signUpAgain(sub, "signup-5")).toBe("claimed");
  });

  it("a self-serve create that failed without an installs row frees its claim at once (settle's FREE_ACCOUNT, unchanged)", async () => {
    const s = seedCreate(w, {
      slug: "nover2",
      source: "self-serve",
      tier: "trial",
      version: "0.30.0",
    });
    const sub = s.sub as string;
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step).catch(
      () => {},
    );
    expect(w.job(s.jobId)?.error_code).toBe("release_not_published");
    expect(w.install(s.installId)).toBeUndefined();
    expect(claim(sub)?.freed_at).toEqual(expect.any(Number));
    expect(await signUpAgain(sub, "signup-6")).toBe("claimed");
  });

  it("purging an install whose account was never claimed is a no-op", async () => {
    const s = await active({ slug: "noclaimco" });
    expect(s.sub).toBeNull();
    w.db
      .prepare(
        "INSERT INTO signup_accounts (owner_sub, signup_id, created_at) VALUES ('other', 'other-signup', 1)",
      )
      .run();
    await manage("delete", s.installId);
    w.clock.t += GRACE_MS;
    expect(
      (await manage("purge", s.installId, { actor: "system" })).error,
    ).toBeNull();
    expect(w.install(s.installId)?.state).toBe("deleted");
    expect(w.all("SELECT * FROM signup_accounts")).toEqual([
      {
        owner_sub: "other",
        signup_id: "other-signup",
        created_at: 1,
        freed_at: null,
      },
    ]);
  });

  it("purge is refused on an active install (delete accepts active; the recheck is the guard)", async () => {
    const s = await active({ slug: "liveco" });
    const r = await manage("purge", s.installId);
    expect(r.job?.error_code).toBe("invalid_state");
    expect(w.install(s.installId)?.state).toBe("active");
  });

  it("a prod_dirty create's own purge runs (system, never_routed skip, audited)", async () => {
    const s = seedCreate(w, { slug: "dirtyco" });
    w.fake.settingsEdit = (_x, b) => [...b, { name: "EXTRA", type: "service" }];
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step).catch(
      () => {},
    );
    w.fake.settingsEdit = undefined;
    const purgeId = w.manage.created[0]?.id as string;
    const r = stepRunner(w.clock);
    await runManage(w.ctx, event(purgeId), r.step);
    expect(w.job(purgeId)?.status).toBe("done");
    expect(w.install(s.installId)?.state).toBe("deleted");
    expect(
      w.all(
        "SELECT detail FROM hosted_audit WHERE install_id = ? AND detail LIKE ?",
        s.installId,
        `%${NEVER_ROUTED}%`,
      ),
    ).not.toHaveLength(0);
  });

  it("discard: a failed create with no installs row is freed in D1 only", async () => {
    const s = seedCreate(w, { slug: "discardco", version: "0.30.0" });
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step).catch(
      () => {},
    );
    expect(w.status(s.installId)?.state).toBe("failed");
    const writes = w.fake.writes().length;
    const r = await manage("discard", s.installId);
    expect(r.error).toBeNull();
    expect(w.status(s.installId)?.state).toBe("deleted");
    expect(w.fake.writes().length).toBe(writes);
  });
});

describe("the member index is cleaned up (cloud #849)", () => {
  const H = "c".repeat(64);
  const seedIndex = (installId: string) => {
    w.db
      .prepare(
        "INSERT INTO member_index (store_hash, install_id, role, status, updated_at) VALUES (?, ?, 'member', 'active', 1)",
      )
      .run(H, installId);
    w.db
      .prepare(
        "INSERT INTO member_index_installs (install_id, methods, updated_at) VALUES (?, '[\"google\"]', 1)",
      )
      .run(installId);
  };
  const counts = (installId: string) => [
    (
      w.get<{ n: number }>(
        "SELECT count(*) AS n FROM member_index WHERE install_id = ?",
        installId,
      ) as { n: number }
    ).n,
    (
      w.get<{ n: number }>(
        "SELECT count(*) AS n FROM member_index_installs WHERE install_id = ?",
        installId,
      ) as { n: number }
    ).n,
  ];
  it("a purge deletes the install's rows and sync progress, and only that install's", async () => {
    const s = await active({ slug: "idxpurge" });
    const other = await active({ slug: "idxother" });
    seedIndex(s.installId);
    seedIndex(other.installId);
    await manage("delete", s.installId);
    expect((await manage("purge", s.installId)).error).toBeNull();
    expect(counts(s.installId)).toEqual([0, 0]);
    expect(counts(other.installId)).toEqual([1, 1]);
  });
  it("a soft delete then a restore keeps the rows", async () => {
    const s = await active({ slug: "idxrestore" });
    seedIndex(s.installId);
    await manage("delete", s.installId);
    expect(counts(s.installId)).toEqual([1, 1]);
    expect((await manage("restore", s.installId)).error).toBeNull();
    expect(counts(s.installId)).toEqual([1, 1]);
  });
  it("a discard deletes the rows", async () => {
    const s = seedCreate(w, { slug: "idxdiscard", version: "0.30.0" });
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step).catch(
      () => {},
    );
    seedIndex(s.installId);
    expect((await manage("discard", s.installId)).error).toBeNull();
    expect(counts(s.installId)).toEqual([0, 0]);
  });
});

describe("retry (5.2, kind retry)", () => {
  it("a failed create retried by R12 reaches done under the same install and owner token label", async () => {
    const s = seedCreate(w, { slug: "retryco", version: "0.30.0" });
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step).catch(
      () => {},
    );
    expect(w.status(s.installId)?.state).toBe("failed");
    // What R12 writes: a retry job, the signup queued again under it.
    const retry = seedJob(w, {
      kind: "retry",
      installId: s.installId,
      signupId: s.signupId,
    });
    w.db
      .prepare("UPDATE jobs SET workflow = 'provision_install' WHERE id = ?")
      .run(retry);
    w.db
      .prepare(
        "UPDATE signups SET job_id = ?, status = 'queued', version = NULL, error = NULL WHERE signup_id = ?",
      )
      .run(retry, s.signupId);
    await runCreate(w.ctx, event(retry), stepRunner(w.clock).step);
    expect(w.job(retry)?.status).toBe("done");
    expect(w.install(s.installId)?.state).toBe("active");
    expect(w.signup(s.signupId)?.status).toBe("ready");
  });
});

describe("retry resume (5.2, R12)", () => {
  it("a create that failed after its installs row resumes it; a leftover ss- token is swept", async () => {
    const s = seedCreate(w, { slug: "resumeco" });
    w.fake.health = () => new Response(null, { status: 503 });
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step).catch(
      () => {},
    );
    w.fake.health = undefined;
    expect(w.job(s.jobId)?.status).toBe("failed");
    expect(w.install(s.installId)?.state).toBe("creating");
    // A crashed attempt's owner PAT, still live.
    const revoked = liveToken(s.installId, `ss-${s.signupId}`, "left-pat");
    const retry = seedJob(w, {
      kind: "retry",
      installId: s.installId,
      signupId: s.signupId,
    });
    w.db
      .prepare("UPDATE jobs SET workflow = 'provision_install' WHERE id = ?")
      .run(retry);
    w.db
      .prepare(
        "UPDATE signups SET job_id = ?, status = 'queued', error = NULL WHERE signup_id = ?",
      )
      .run(retry, s.signupId);
    await runCreate(w.ctx, event(retry), stepRunner(w.clock).step);
    expect(w.job(retry)?.status).toBe("done");
    expect(w.install(s.installId)?.state).toBe("active");
    expect(revoked()).toBe(true);
  });
});

describe("release_lease and cleanup (3.6, R13, R25)", () => {
  it("release_lease drops an expired lease; a live one needs force", async () => {
    const s = await active({ slug: "leaseco" });
    w.db
      .prepare(
        "UPDATE installs SET lease = 'dead', lease_until = ? WHERE id = ?",
      )
      .run(w.clock.t + 60_000, s.installId);
    const live = await manage("release_lease", s.installId);
    expect(live.job?.status).toBe("failed");
    expect(
      (await manage("release_lease", s.installId, { args: { force: true } }))
        .error,
    ).toBeNull();
    expect(w.install(s.installId)?.lease).toBeNull();
  });

  it("cleanup of a canceled create: waits out the lease, releases it, settles the signup", async () => {
    const s = seedCreate(w, {
      slug: "cancelco",
      source: "self-serve",
      tier: "trial",
    });
    // R25: the job failed canceled, its cleanup inserted.
    w.db
      .prepare(
        "UPDATE jobs SET status = 'failed', error_code = 'canceled', finished_at = 1 WHERE id = ?",
      )
      .run(s.jobId);
    const r = await manage("cleanup", s.installId, {
      parentJobId: s.jobId,
      signupId: s.signupId,
    });
    expect(r.error).toBeNull();
    expect(r.log.map((l) => l.name)).toEqual([
      "load",
      "parent",
      "release_lease",
      "sweep_tokens",
      "settle",
      "done",
    ]);
    expect(r.job?.status).toBe("done");
    expect(w.signup(s.signupId)?.status).toBe("failed");
    expect(w.job(s.jobId)?.error_code).toBe("canceled");
    expect(
      w.get("SELECT freed_at FROM signup_accounts WHERE owner_sub = ?", s.sub),
    ).toEqual({
      freed_at: expect.any(Number),
    });
  });

  it("cleanup of a canceled upgrade left upgrading: sleeps to lease_until, then releases without force", async () => {
    const s = await active({ slug: "cupco" });
    const until = w.clock.t + 20 * 60_000;
    w.db
      .prepare(
        "UPDATE installs SET state = 'upgrading', lease = 'gone', lease_until = ? WHERE id = ?",
      )
      .run(until, s.installId);
    const parent = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      status: "failed",
    });
    w.db
      .prepare("UPDATE jobs SET error_code = 'canceled' WHERE id = ?")
      .run(parent);
    const r = await manage("cleanup", s.installId, { parentJobId: parent });
    expect(r.error).toBeNull();
    expect(w.clock.t).toBeGreaterThan(until);
    expect(w.install(s.installId)).toMatchObject({
      state: "active",
      lease: null,
    });
  });
});

describe("cleanup sweeps the parent's owner-token label (3.6, R25)", () => {
  it("a canceled upgrade's live ss- token is revoked", async () => {
    const s = await active({ slug: "sweepco", version: V1 });
    // The label the upgrade minted under: the install's signup (labelOf).
    // The isolate died before guarded()'s revoke: a live owner PAT.
    const revoked = liveToken(s.installId, `ss-${s.signupId}`, "live-pat");
    const parent = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      args: { from: V1, to: V2 },
      status: "failed",
    });
    w.db
      .prepare("UPDATE jobs SET error_code = 'canceled' WHERE id = ?")
      .run(parent);
    const r = await manage("cleanup", s.installId, { parentJobId: parent });
    expect(r.error).toBeNull();
    expect(revoked()).toBe(true);
  });
});

/** The rl- install's own API, as the CLI's test stubbed it. */
/**
 * The install's dispatch stub: its token API over `tokens` (live PATs;
 * DELETE removes one, POST adds `t-new`). Stubs chain, one per install, so
 * a test can hold two installs.
 */
function stubInstall(
  installId: string,
  tokens: { id: string; label: string }[] = [
    { id: "t1", label: "redline-old" },
    { id: "t2", label: "ci-1" },
  ],
  o: {
    failDelete?: (id: string, n: number) => boolean;
    /** A forced answer for `METHOD /path`, before the stub's own (#995). */
    respond?: (call: string) => Response | undefined;
    /** Key-live probes that see the old key before the new one (#1002). */
    staleProbes?: number;
  } = {},
) {
  const scriptName = `oa-s-${installId}`;
  const script = w.fake.script(NAMESPACES[ENV], scriptName);
  const deleted: string[] = [];
  const seen: string[] = [];
  const probes: string[] = [];
  let mints = 0;
  let deletes = 0;
  const real = w.env.DISPATCHER;
  w.env.DISPATCHER = {
    get: (name: string) => ({
      fetch: async (req: Request) => {
        if (name !== scriptName) return real.get(name).fetch(req);
        const u = new URL(req.url);
        // The key-live probe: a session POST whose body is `{}` (#1002).
        if (
          u.pathname === "/__test/session" &&
          (await req.clone().text()) === "{}"
        ) {
          probes.push(req.headers.get("authorization") ?? "");
          const key = script?.secrets.get("TEST_HOOK_KEY");
          const live =
            probes.length > (o.staleProbes ?? 0) &&
            req.headers.get("authorization") === `Bearer ${key}`;
          return live
            ? Response.json(
                {
                  error: {
                    code: "not_found",
                    details: { reason: "bad_input" },
                  },
                },
                { status: 404 },
              )
            : new Response(null, { status: 404 });
        }
        seen.push(`${req.method} ${u.pathname}`);
        const forced = o.respond?.(`${req.method} ${u.pathname}`);
        if (forced) return forced;
        const key = script?.secrets.get("TEST_HOOK_KEY");
        if (u.pathname === "/__test/session")
          return req.headers.get("authorization") === `Bearer ${key}`
            ? Response.json({ cookie: "sess" })
            : new Response(null, { status: 401 });
        if (u.pathname === "/api/v1/tokens" && req.method === "GET")
          return Response.json(tokens);
        if (
          u.pathname.startsWith("/api/v1/tokens/") &&
          req.method === "DELETE"
        ) {
          const id = u.pathname.split("/").at(-1) as string;
          if (o.failDelete?.(id, deletes++))
            return new Response(null, { status: 500 });
          deleted.push(id);
          const i = tokens.findIndex((t) => t.id === id);
          if (i < 0) return new Response(null, { status: 404 });
          tokens.splice(i, 1);
          return new Response(null, { status: 204 });
        }
        if (u.pathname === "/api/v1/tokens" && req.method === "POST") {
          const { label } = (await req.json()) as { label: string };
          // The first mint is `t-new`; a retried mint is `t-new-<n>`.
          const id = mints++ === 0 ? "t-new" : `t-new-${mints}`;
          tokens.push({ id, label });
          return Response.json(
            { id, label, token: "oa_pat_minted_secret_value" },
            { status: 201 },
          );
        }
        if (u.pathname === "/api/v1/me")
          return req.headers.get("authorization") ===
            "Bearer oa_pat_minted_secret_value"
            ? Response.json({})
            : new Response(null, { status: 401 });
        return real.get(name).fetch(req);
      },
    }),
  } as unknown as DispatchNamespace;
  return { script, deleted, seen, tokens, probes };
}

describe("job fail point (#995)", () => {
  const recipientKey = async () => {
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    return Buffer.from(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
      ),
    ).toString("base64url");
  };
  const refusal = (reason: unknown) =>
    Response.json(
      {
        error: { code: "not_found", message: "Not found", details: { reason } },
      },
      { status: 404 },
    );
  const failCols = (id: string) =>
    w.all(
      "SELECT fail_at, fail_status, fail_reason FROM jobs WHERE id = ?",
      id,
    )[0];
  const SECRET_TEXT = "leaky detail redline-admin@guests.oa-redline-a.fyi";

  type Case = {
    name: string;
    revoke?: boolean;
    setup: (installId: string) => void;
    want: {
      fail_at: string;
      fail_status: number | null;
      fail_reason: string | null;
    };
  };
  const at = (call: string, res: () => Response) => (installId: string) =>
    stubInstall(installId, undefined, {
      respond: (c) => (c === call ? res() : undefined),
    });
  const CASES: Case[] = [
    {
      name: "the token check (a Cloudflare 500)",
      setup: (id) => {
        stubInstall(id);
        w.fake.inject((_m, p) => p.endsWith("/user/tokens/verify"), {
          status: 500,
          times: 99,
        });
      },
      want: { fail_at: "token_check", fail_status: 500, fail_reason: null },
    },
    {
      name: "the TEST_HOOK_KEY put (a Cloudflare 500)",
      setup: (id) => {
        stubInstall(id);
        w.fake.inject((m, p) => m === "PUT" && p.endsWith("/secrets"), {
          status: 500,
          times: 99,
        });
      },
      want: { fail_at: "hook_key_put", fail_status: 500, fail_reason: null },
    },
    {
      name: "a test session 404 before the key (no reason)",
      setup: at(
        "POST /__test/session",
        () => new Response(null, { status: 404 }),
      ),
      want: { fail_at: "test_session", fail_status: 404, fail_reason: null },
    },
    {
      name: "a test session refusal (its fixed reason)",
      setup: at("POST /__test/session", () => refusal("user_refused")),
      want: {
        fail_at: "test_session",
        fail_status: 404,
        fail_reason: "user_refused",
      },
    },
    {
      name: "a test session 404 whose reason is not a known refusal (null)",
      setup: at("POST /__test/session", () => refusal(SECRET_TEXT)),
      want: { fail_at: "test_session", fail_status: 404, fail_reason: null },
    },
    {
      name: "a test session 200 without a cookie (no status)",
      setup: at("POST /__test/session", () =>
        Response.json({ note: SECRET_TEXT }),
      ),
      want: { fail_at: "test_session", fail_status: null, fail_reason: null },
    },
    {
      name: "the token list",
      setup: at(
        "GET /api/v1/tokens",
        () => new Response(SECRET_TEXT, { status: 500 }),
      ),
      want: { fail_at: "list_tokens", fail_status: 500, fail_reason: null },
    },
    {
      name: "the mint",
      setup: at(
        "POST /api/v1/tokens",
        () => new Response(SECRET_TEXT, { status: 503 }),
      ),
      want: { fail_at: "mint_token", fail_status: 503, fail_reason: null },
    },
    {
      name: "the new token check",
      setup: at("GET /api/v1/me", () => new Response(null, { status: 401 })),
      want: { fail_at: "new_token_check", fail_status: 401, fail_reason: null },
    },
    {
      name: "a redline token revoke",
      setup: (id) => stubInstall(id, undefined, { failDelete: () => true }),
      want: { fail_at: "revoke_token", fail_status: 500, fail_reason: null },
    },
    {
      name: "the seal (its D1 write throws)",
      setup: (id) => {
        stubInstall(id);
        const db = w.env.PLATFORM_DB;
        const prepare = db.prepare.bind(db);
        db.prepare = ((sql: string) => {
          if (sql.startsWith("UPDATE jobs SET sealed"))
            throw new Error(SECRET_TEXT);
          return prepare(sql);
        }) as typeof db.prepare;
      },
      want: { fail_at: "seal", fail_status: null, fail_reason: null },
    },
    {
      name: "revoke: a test session 404",
      revoke: true,
      setup: at(
        "POST /__test/session",
        () => new Response(null, { status: 404 }),
      ),
      want: { fail_at: "test_session", fail_status: 404, fail_reason: null },
    },
    {
      name: "revoke: a redline token revoke",
      revoke: true,
      setup: (id) =>
        stubInstall(id, [{ id: "r1", label: "redline-1" }], {
          failDelete: () => true,
        }),
      want: { fail_at: "revoke_token", fail_status: 500, fail_reason: null },
    },
  ];

  it.each(CASES)(
    "records $want.fail_at for $name, with no free text",
    async (c) => {
      const s = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
      c.setup(s.installId);
      const r = await manage("redline_creds", s.installId, {
        actor: "oidc",
        args: c.revoke
          ? { revoke: true }
          : { recipientKey: await recipientKey() },
      });
      expect(r.job?.status).toBe("failed");
      expect(failCols(r.id)).toEqual(c.want);
      // Only fixed values on the row: the code's own text, no body or detail.
      const row = JSON.stringify(r.job);
      expect(row).not.toContain("leaky detail");
      expect(row).not.toContain("redline-admin@");
      expect(row).not.toMatch(/HTTP \d{3}/);
    },
  );

  it("each failed attempt rewrites the point: the last attempt's stays", async () => {
    const s = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
    let sessions = 0;
    stubInstall(s.installId, undefined, {
      respond: (c) => {
        if (c === "POST /__test/session" && sessions++ === 0)
          return refusal("user_refused");
        if (c === "POST /api/v1/tokens")
          return new Response(null, { status: 503 });
        return undefined;
      },
    });
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { recipientKey: await recipientKey() },
    });
    expect(sessions).toBeGreaterThan(1);
    expect(r.job?.status).toBe("failed");
    expect(failCols(r.id)).toEqual({
      fail_at: "mint_token",
      fail_status: 503,
      fail_reason: null,
    });
  });
});

describe("the rotated hook key is live before use (#1002)", () => {
  const recipientKey = async () => {
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    return Buffer.from(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
      ),
    ).toString("base64url");
  };
  const keyPuts = () =>
    w.fake.log.filter(
      (l) =>
        l.method === "PUT" && l.path.endsWith("/secrets") && l.status === 200,
    ).length;
  const recordProbeIntervals = () => {
    const got: number[] = [];
    const advance = w.ctx.io.sleep;
    w.ctx.io.sleep = async (ms: number) => {
      got.push(ms);
      return advance(ms);
    };
    return got;
  };

  it("waits out a stale key with spaced probes, rotating once, then opens the session", async () => {
    const s = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
    const { probes, seen } = stubInstall(s.installId, undefined, {
      staleProbes: 3,
    });
    const waits = recordProbeIntervals();
    const puts = keyPuts();
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { recipientKey: await recipientKey() },
    });
    expect(r.job?.status).toBe("done");
    expect(keyPuts() - puts).toBe(1);
    expect(probes).toHaveLength(4);
    expect(new Set(probes).size).toBe(1);
    expect(waits).toEqual(KEY_LIVE_WAITS_MS.slice(0, 3));
    expect(seen.filter((c) => c === "POST /__test/session")).toHaveLength(1);
  });

  // cloud #264: R15 hands `sealed` out on its next read, so the seal write
  // is pushed to the held reads, while the job is still running.
  it("the sealed result is pushed to R15's held reads when it is written", async () => {
    const s = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
    stubInstall(s.installId);
    const pushed: { id: string; status?: string; sealed: boolean }[] = [];
    w.ctx.env.JOB_WAIT = {
      idFromName: (x: string) => x,
      get: (id: string) => ({
        changed: async () => {
          const j = w.get<{ status: string; sealed: string | null }>(
            "SELECT status, sealed FROM jobs WHERE id = ?",
            id,
          );
          pushed.push({ id, status: j?.status, sealed: j?.sealed != null });
          return 0;
        },
      }),
    } as unknown as NonNullable<typeof w.ctx.env.JOB_WAIT>;
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { recipientKey: await recipientKey() },
    });
    w.ctx.env.JOB_WAIT = undefined;
    expect(r.job?.status).toBe("done");
    expect(pushed.filter((p) => p.id === r.id)).toEqual([
      { id: r.id, status: "running", sealed: true },
      { id: r.id, status: "done", sealed: true },
    ]);
  });

  it("never rotates inside the wait: a key that never goes live fails at hook_key_live after 60 s, one PUT per attempt", async () => {
    const s = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
    const { probes, seen } = stubInstall(s.installId, undefined, {
      staleProbes: 999,
    });
    const waits = recordProbeIntervals();
    const puts = keyPuts();
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { recipientKey: await recipientKey() },
    });
    expect(r.job?.status).toBe("failed");
    expect(
      w.all(
        "SELECT fail_at, fail_status, fail_reason FROM jobs WHERE id = ?",
        r.id,
      )[0],
    ).toEqual({
      fail_at: "hook_key_live",
      fail_status: 404,
      fail_reason: null,
    });
    const attempts = REDLINE_STEP.retries.limit + 1;
    expect(keyPuts() - puts).toBe(attempts);
    const perAttempt = KEY_LIVE_WAITS_MS.length + 1;
    expect(probes).toHaveLength(attempts * perAttempt);
    // Each attempt probes one key only: rotating happens between attempts.
    for (let a = 0; a < attempts; a++)
      expect(
        new Set(probes.slice(a * perAttempt, (a + 1) * perAttempt)).size,
      ).toBe(1);
    expect(new Set(probes).size).toBe(attempts);
    expect(KEY_LIVE_WAITS_MS.reduce((x, y) => x + y)).toBe(60_000);
    expect(waits.filter((ms) => KEY_LIVE_WAITS_MS.includes(ms))).toHaveLength(
      attempts * KEY_LIVE_WAITS_MS.length,
    );
    expect(seen).not.toContain("POST /__test/session");
  });
});

describe("redline_creds (10.1, R26)", () => {
  it("rotates TEST_HOOK_KEY, mints one redline- PAT after revoking older ones, seals {pat, hookKey}", async () => {
    const s = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
    const { script, deleted, seen } = stubInstall(s.installId);
    const oldKey = script?.secrets.get("TEST_HOOK_KEY");
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const raw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    );
    const recipientKey = Buffer.from(raw).toString("base64url");
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { recipientKey },
    });
    expect(r.error).toBeNull();
    expect(r.log.map((l) => l.name)).toEqual([
      "load",
      "recheck",
      "rotate_hook_key",
      "done",
    ]);
    const newKey = script?.secrets.get("TEST_HOOK_KEY") as string;
    expect(newKey).not.toBe(oldKey);
    expect(deleted).toEqual(["t1"]);
    const sealed = r.job?.sealed as string;
    expect(sealed).toMatch(/^oa-seal-v1\./);
    expect(JSON.parse(await openSealed(pair, sealed))).toEqual({
      pat: "oa_pat_minted_secret_value",
      hookKey: newKey,
    });
    // No credential in any step output or the job row's other columns.
    const text =
      JSON.stringify(r.log) + JSON.stringify({ ...r.job, sealed: null });
    expect(text).not.toContain("oa_pat_minted");
    expect(text).not.toContain(newKey);
    expect(seen).toContain("POST /__test/session");
  });

  it("mint first, then revoke all older: a retry after a failed revoke leaves only the new PAT", async () => {
    const s = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
    // The second DELETE fails once: the first older PAT is gone, two remain.
    const { deleted, seen, tokens } = stubInstall(
      s.installId,
      [
        { id: "r1", label: "redline-101" },
        { id: "r2", label: "redline-102" },
        { id: "r3", label: "redline-103" },
        { id: "c1", label: "ci-1" },
      ],
      { failDelete: (_id, n) => n === 1 },
    );
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const recipientKey = Buffer.from(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
      ),
    ).toString("base64url");
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { recipientKey },
    });
    expect(r.error).toBeNull();
    expect(r.job).toMatchObject({ status: "done", step: "done" });
    // Each attempt mints before it revokes.
    const order = seen.filter((x) =>
      /^(POST|DELETE) \/api\/v1\/tokens/.test(x),
    );
    expect(order[0]).toBe("POST /api/v1/tokens");
    expect(order.filter((x) => x === "POST /api/v1/tokens")).toHaveLength(2);
    // The retry revoked every older redline-* PAT, the first attempt's mint
    // included; only the retry's mint and the non-redline PAT remain.
    expect(deleted).toEqual(["r1", "r2", "r3", "t-new"]);
    expect(tokens.map((t) => t.id)).toEqual(["c1", "t-new-2"]);
    expect(
      tokens.filter((t) => t.label.startsWith("redline-")).map((t) => t.id),
    ).toEqual(["t-new-2"]);
    expect(
      JSON.parse(await openSealed(pair, r.job?.sealed as string)),
    ).toMatchObject({
      pat: "oa_pat_minted_secret_value",
    });
  });

  it("revoke (C6): revokes the install's live redline-* PATs, mints and seals nothing; a repeat is a no-op done", async () => {
    const s = await active({ slug: "rl-b", actor: "oidc", testHooks: true });
    const { deleted, seen, tokens } = stubInstall(s.installId, [
      { id: "t1", label: "redline-101" },
      { id: "t2", label: "redline-102" },
      { id: "t3", label: "ci-1" },
    ]);
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { revoke: true },
    });
    expect(r.error).toBeNull();
    expect(r.log.map((l) => l.name)).toEqual([
      "load",
      "recheck",
      "revoke",
      "done",
    ]);
    // args.revoke is recorded on the rechecked job (never a key).
    expect(r.log.find((l) => l.name === "recheck")?.output).toMatchObject({
      args: { revoke: true },
    });
    expect(r.log.find((l) => l.name === "revoke")?.output).toEqual({
      revoked: 2,
    });
    expect(r.job).toMatchObject({ status: "done", step: "done" });
    expect(r.job?.sealed).toBeNull();
    expect(deleted).toEqual(["t1", "t2"]);
    expect(tokens).toEqual([{ id: "t3", label: "ci-1" }]);
    expect(seen).not.toContain("POST /api/v1/tokens");

    const again = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { revoke: true },
    });
    expect(again.error).toBeNull();
    expect(again.job).toMatchObject({ status: "done", step: "done" });
    expect(again.log.find((l) => l.name === "revoke")?.output).toEqual({
      revoked: 0,
    });
    expect(deleted).toEqual(["t1", "t2"]);
    expect(again.job?.sealed).toBeNull();
  });

  it("a seal that matches no row (the job closed): sealed false, the minted PAT revoked in the same step", async () => {
    const s = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
    const { deleted, tokens } = stubInstall(s.installId);
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const recipientKey = Buffer.from(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
      ),
    ).toString("base64url");
    // An R25 cancel lands just before the seal UPDATE.
    const db = w.env.PLATFORM_DB;
    const prepare = db.prepare.bind(db);
    let jobId = "";
    db.prepare = ((sql: string) => {
      if (sql.startsWith("UPDATE jobs SET sealed"))
        w.db
          .prepare(
            "UPDATE jobs SET status = 'failed', error_code = 'canceled' WHERE id = ?",
          )
          .run(jobId);
      return prepare(sql);
    }) as typeof db.prepare;
    jobId = seedJob(w, {
      kind: "redline_creds",
      installId: s.installId,
      actor: "oidc",
      args: { recipientKey },
    });
    const r = stepRunner(w.clock);
    await runManage(w.ctx, event(jobId), r.step).catch(() => {});
    db.prepare = prepare;
    expect(r.log.find((l) => l.name === "rotate_hook_key")?.output).toEqual({
      sealed: false,
    });
    expect(deleted).toEqual(["t1", "t-new"]);
    expect(tokens.filter((t) => t.id === "t-new")).toEqual([]);
    expect(w.job(jobId)).toMatchObject({
      status: "failed",
      error_code: "canceled",
      sealed: null,
    });
  });

  it("revoke rotates TEST_HOOK_KEY to a key nobody is given: not sealed, not in any output or job column", async () => {
    const s = await active({ slug: "rl-b", actor: "oidc", testHooks: true });
    const { script } = stubInstall(s.installId);
    const oldKey = script?.secrets.get("TEST_HOOK_KEY");
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { revoke: true },
    });
    expect(r.error).toBeNull();
    const newKey = script?.secrets.get("TEST_HOOK_KEY") as string;
    expect(newKey).toEqual(expect.any(String));
    expect(newKey).not.toBe(oldKey);
    expect(r.job?.sealed).toBeNull();
    expect(JSON.stringify(r.log) + JSON.stringify(r.job)).not.toContain(newKey);
    expect(
      JSON.stringify(
        w.all("SELECT * FROM hosted_audit WHERE install_id = ?", s.installId),
      ),
    ).not.toContain(newKey);
  });

  it("a repeat revoke stays harmless: it rotates again, no error, done", async () => {
    const s = await active({ slug: "rl-b", actor: "oidc", testHooks: true });
    const { script } = stubInstall(s.installId);
    const keys: unknown[] = [script?.secrets.get("TEST_HOOK_KEY")];
    for (let i = 0; i < 2; i++) {
      const r = await manage("redline_creds", s.installId, {
        actor: "oidc",
        args: { revoke: true },
      });
      expect(r.error).toBeNull();
      expect(r.job).toMatchObject({
        status: "done",
        step: "done",
        error_code: null,
        sealed: null,
      });
      keys.push(script?.secrets.get("TEST_HOOK_KEY"));
    }
    expect(new Set(keys).size).toBe(3);
  });

  it("absent revoke is a mint: a job with no recipientKey is refused at recheck, before any write", async () => {
    const s = await active({ slug: "rl-b", actor: "oidc", testHooks: true });
    const { deleted, seen } = stubInstall(s.installId);
    const script = w.fake.script(NAMESPACES[ENV], `oa-s-${s.installId}`);
    const oldKey = script?.secrets.get("TEST_HOOK_KEY");
    for (const args of [{}, { revoke: false }, { revoke: "yes" }]) {
      const r = await manage("redline_creds", s.installId, {
        actor: "oidc",
        args,
      });
      expect(r.job).toMatchObject({
        status: "failed",
        error_code: "invalid_state",
      });
      expect(r.log.map((l) => l.name)).toEqual(["load", "recheck", "fail"]);
      expect(r.job?.sealed).toBeNull();
    }
    expect(deleted).toEqual([]);
    expect(seen).toEqual([]);
    expect(script?.secrets.get("TEST_HOOK_KEY")).toBe(oldKey);
  });

  it("REDLINE_SCOPE_FIXTURE (C6): mint and revoke touch only the target install's live redline-* PATs", async () => {
    const F = REDLINE_SCOPE_FIXTURE;
    const t = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
    const o = await active({ slug: "rl-b", actor: "oidc", testHooks: true });
    // The fixture's installs are these two; its live PATs are what each
    // install's token API lists (the minted one appears once minted).
    const live = (installId: string, skip?: string) =>
      F.pats
        .filter(
          (p) =>
            p.installId === installId && p.revokedAt === null && p.id !== skip,
        )
        .map((p) => ({ id: p.id, label: p.label }));
    const target = stubInstall(t.installId, live(F.target, F.minted));
    const other = stubInstall(o.installId, live(F.other));
    const otherBefore = [...other.tokens];
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const recipientKey = Buffer.from(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
      ),
    ).toString("base64url");
    // The stub mints `t-new`; the fixture's minted PAT is F.minted.
    target.tokens.length = 0;
    target.tokens.push(...live(F.target, F.minted));
    const mint = await manage("redline_creds", t.installId, {
      actor: "oidc",
      args: { recipientKey },
    });
    expect(mint.error).toBeNull();
    expect(target.deleted).toEqual([...F.expect.mint]);
    expect(other.deleted).toEqual([]);
    expect(other.seen).toEqual([]);

    // Revoke: the target's live redline-* PATs, the minted one included.
    target.tokens.length = 0;
    target.tokens.push(...live(F.target));
    target.deleted.length = 0;
    const rev = await manage("redline_creds", t.installId, {
      actor: "oidc",
      args: { revoke: true },
    });
    expect(rev.error).toBeNull();
    expect(target.deleted).toEqual([...F.expect.revoke]);
    expect(target.tokens.map((p) => p.id)).toEqual([
      "pat-t-owner",
      "pat-t-human",
    ]);
    expect(other.deleted).toEqual([]);
    expect(other.tokens).toEqual(otherBefore);
  });

  // Red-line run 41272181391: rl-a and rl-b keep their hosted-ops TEST_DOMAINs.
  const withTestDomain = (installId: string, d: string) =>
    w.db.prepare("UPDATE installs SET vars = ? WHERE id = ?").run(
      JSON.stringify({
        AUTH_PROVIDERS: "google",
        AUTH_DOMAINS: "finqore.test",
        TIER: "business",
        TEST_DOMAIN: d,
      }),
      installId,
    );

  for (const d of [
    "oa-redline-a.fyi",
    "guests.oa-redline-a.fyi",
    "guests.oa-redline-c.fyi",
  ])
    it(`a stored TEST_DOMAIN of ${d} passes: the revoke rotates the hook key`, async () => {
      const s = await active({ slug: "rl-b", actor: "oidc", testHooks: true });
      withTestDomain(s.installId, d);
      const { script, seen } = stubInstall(s.installId);
      const oldKey = script?.secrets.get("TEST_HOOK_KEY");
      const r = await manage("redline_creds", s.installId, {
        actor: "oidc",
        args: { revoke: true },
      });
      expect(r.error).toBeNull();
      expect(r.job).toMatchObject({ status: "done", error_code: null });
      expect(script?.secrets.get("TEST_HOOK_KEY")).not.toBe(oldKey);
      expect(seen).toContain("POST /__test/session");
    });

  // Exact match only: no suffix, prefix or parent domain.
  for (const d of [
    "guests.oa-redline-a.fyi.evil",
    "oa-redline-c.fyi",
    "x.guests.oa-redline-a.fyi",
    "evil-oa-redline-a.fyi",
    "GUESTS.OA-REDLINE-A.FYI",
    "",
  ])
    it(`a stored TEST_DOMAIN of "${d}" is refused before any write`, async () => {
      const s = await active({ slug: "rl-b", actor: "oidc", testHooks: true });
      withTestDomain(s.installId, d);
      const { script, seen, deleted } = stubInstall(s.installId);
      const oldKey = script?.secrets.get("TEST_HOOK_KEY");
      const r = await manage("redline_creds", s.installId, {
        actor: "oidc",
        args: { revoke: true },
      });
      expect(r.job).toMatchObject({
        status: "failed",
        error_code: "invalid_state",
      });
      expect(script?.secrets.get("TEST_HOOK_KEY")).toBe(oldKey);
      expect(seen).toEqual([]);
      expect(deleted).toEqual([]);
    });

  it("a prod config refuses a row with a listed TEST_DOMAIN", async () => {
    const s = await active({ slug: "rl-b", actor: "oidc", testHooks: true });
    withTestDomain(s.installId, "guests.oa-redline-c.fyi");
    const { script, seen } = stubInstall(s.installId);
    const oldKey = script?.secrets.get("TEST_HOOK_KEY");
    (w.env as { OA_ENV: string }).OA_ENV = "prod";
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { revoke: true },
    });
    w.env.OA_ENV = ENV;
    expect(r.job?.error_code).toBe("invalid_state");
    expect(script?.secrets.get("TEST_HOOK_KEY")).toBe(oldKey);
    expect(seen).toEqual([]);
  });

  it("a listed TEST_DOMAIN on a row that is not active is still refused", async () => {
    const s = await active({ slug: "rl-b", actor: "oidc", testHooks: true });
    withTestDomain(s.installId, "guests.oa-redline-a.fyi");
    w.db
      .prepare("UPDATE installs SET state = 'upgrading' WHERE id = ?")
      .run(s.installId);
    const { seen } = stubInstall(s.installId);
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { revoke: true },
    });
    expect(r.job?.error_code).toBe("invalid_state");
    expect(seen).toEqual([]);
  });

  it("is refused for a non-test install, and for any actor but OIDC", async () => {
    const s = await active({ slug: "plainco" });
    const r = await manage("redline_creds", s.installId, {
      args: { recipientKey: "A".repeat(43) },
    });
    expect(r.job?.error_code).toBe("invalid_state");
    const rl = await active({ slug: "rl-c", actor: "oidc", testHooks: true });
    const admin = await manage("redline_creds", rl.installId, {
      args: { recipientKey: "A".repeat(43) },
    });
    expect(admin.job?.error_code).toBe("invalid_state");
  });

  it("hookKeyOnly rotates TEST_HOOK_KEY and seals {hookKey} with zero PAT creations, including on retry", async () => {
    const ownerKeyIdA = `${"A".repeat(42)}A`;
    const ownerKeyIdB = `${"B".repeat(42)}A`;
    const fixtureActorA = `oidc:42:test-install:1001:${ownerKeyIdA}`;
    const fixtureActorB = `oidc:42:test-install:1002:${ownerKeyIdB}`;
    const s = await active({
      slug: "t-hookonly",
      actor: "admin",
      testHooks: true,
    });
    w.db
      .prepare(
        "UPDATE jobs SET actor_kind = 'oidc', actor_key = ? WHERE id = ?",
      )
      .run(fixtureActorA, s.signupId);

    // First attempt exhausts key-live probes and retries via REDLINE_STEP;
    // also replay the step body (`twice: true`): zero sessions or PATs across all attempts.
    const { script, seen, tokens, probes } = stubInstall(
      s.installId,
      undefined,
      { staleProbes: KEY_LIVE_WAITS_MS.length + 1 },
    );
    const oldKey = script?.secrets.get("TEST_HOOK_KEY");
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const recipientKey = Buffer.from(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
      ),
    ).toString("base64url");

    const putsBefore = w.fake.log.filter(
      (l) =>
        l.method === "PUT" && l.path.endsWith("/secrets") && l.status === 200,
    ).length;
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      actorKey: fixtureActorA,
      args: { revoke: false, hookKeyOnly: true, recipientKey },
      twice: true,
    });
    const putsAfter = w.fake.log.filter(
      (l) =>
        l.method === "PUT" && l.path.endsWith("/secrets") && l.status === 200,
    ).length;

    expect(r.error).toBeNull();
    expect(r.job).toMatchObject({ status: "done", step: "done" });
    expect(putsAfter - putsBefore).toBe(3); // 1 failed attempt + 2 (twice replay)
    const newKey = script?.secrets.get("TEST_HOOK_KEY") as string;
    expect(newKey).not.toBe(oldKey);
    expect(probes.length).toBeGreaterThanOrEqual(KEY_LIVE_WAITS_MS.length + 3);
    expect(seen).toEqual([]);
    expect(tokens.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(JSON.parse(await openSealed(pair, r.job?.sealed as string))).toEqual(
      { hookKey: newKey },
    );

    // Refusals: redline/test-member cannot request hookKeyOnly; fixtures cannot
    // mint PATs, revoke, or touch another fixture's install.
    const rl = await active({
      slug: "rl-guard",
      actor: "oidc",
      testHooks: true,
    });
    const rlStub = stubInstall(rl.installId);
    const rlRefused = await manage("redline_creds", rl.installId, {
      actor: "oidc",
      actorKey: "oidc:42",
      args: { revoke: false, hookKeyOnly: true, recipientKey },
    });
    expect(rlRefused.job?.error_code).toBe("invalid_state");
    expect(rlStub.seen).toEqual([]);

    const mintRefused = await manage("redline_creds", s.installId, {
      actor: "oidc",
      actorKey: fixtureActorA,
      args: { revoke: false, recipientKey },
    });
    expect(mintRefused.job?.error_code).toBe("invalid_state");
    const revokeRefused = await manage("redline_creds", s.installId, {
      actor: "oidc",
      actorKey: fixtureActorA,
      args: { revoke: true },
    });
    expect(revokeRefused.job?.error_code).toBe("invalid_state");
    const crossRefused = await manage("redline_creds", s.installId, {
      actor: "oidc",
      actorKey: fixtureActorB,
      args: { revoke: false, hookKeyOnly: true, recipientKey },
    });
    expect(crossRefused.job?.error_code).toBe("invalid_state");
    expect(seen).toEqual([]);
  });
});

describe("near-expiry token mode per kind (5.7)", () => {
  // Within REFUSE_TOKEN_DAYS (5) of expiry.
  const nearExpiry = () => {
    w.fake.tokenInfo = {
      ...w.fake.tokenInfo,
      expires_on: new Date(w.clock.t + 2 * 86_400_000).toISOString(),
    };
  };
  // Past its end date: token_invalid, retried (3.5).
  const expiredToken = () => {
    w.fake.tokenInfo = {
      ...w.fake.tokenInfo,
      expires_on: new Date(w.clock.t - 86_400_000).toISOString(),
    };
  };

  it("warn: suspend goes on; refuse: upgrade fails invalid_state (terminal, #882), unchanged", async () => {
    const s = await active({ slug: "nearco", version: V1 });
    nearExpiry();
    expect(
      (await manage("suspend", s.installId, { args: { reason: "r" } })).error,
    ).toBeNull();
    await manage("resume", s.installId);
    const up = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    expect(up.job).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    expect(w.install(s.installId)?.version).toBe(V1);
  });

  it("every manage kind follows NEAR_EXPIRY_MODE: recovery warns, forward changes refuse", async () => {
    const sus = await active({ slug: "nx-sus" });
    await manage("suspend", sus.installId, { args: { reason: "r" } });
    const del = await active({ slug: "nx-del" });
    const gone = await active({ slug: "nx-gone" });
    const back = await active({ slug: "nx-back", version: V1 });
    await manage("upgrade", back.installId, { args: { from: V1, to: V2 } });
    const lease = await active({ slug: "nx-lease" });
    nearExpiry();
    const outcome = async (
      kind: string,
      installId: string,
      o: Parameters<typeof manage>[2] = {},
    ) => {
      const r = await manage(kind, installId, o);
      return r.job?.status === "done" ? "done" : r.job?.error_code;
    };
    expect(await outcome("resume", sus.installId)).toBe("invalid_state");
    // D1 went up first (5.5); HOSTS still pauses it, and the fail step's
    // reconcile says so.
    expect(w.hosts("nx-sus")[0]).toBe(`paused:${sus.installId}`);
    expect(w.lifecycle(sus.installId)?.serving_mode).toBe("paused");
    expect(await outcome("delete", del.installId)).toBe("done");
    expect(await outcome("restore", del.installId)).toBe("invalid_state");
    // A refused restore still cleared purge_at first (5.6); purge another.
    expect(await outcome("delete", gone.installId)).toBe("done");
    expect(await outcome("purge", gone.installId)).toBe("done");
    expect(
      await outcome("rollback", back.installId, { args: { from: V2, to: V1 } }),
    ).toBe("done");
    const expired = () =>
      w.db
        .prepare(
          "UPDATE installs SET lease = 'dead', lease_until = ? WHERE id = ?",
        )
        .run(w.clock.t - 1, lease.installId);
    expired();
    expect(await outcome("release_lease", lease.installId)).toBe("done");
    expired();
    const parent = seedJob(w, {
      kind: "suspend",
      installId: lease.installId,
      status: "failed",
    });
    expect(
      await outcome("cleanup", lease.installId, { parentJobId: parent }),
    ).toBe("done");
    expect(w.install(lease.installId)?.lease).toBeNull();
  });

  it("token_invalid retries every 15 minutes for 2 hours, then fails", async () => {
    const s = await active({ slug: "nxwait", version: V1 });
    expiredToken();
    const t0 = w.clock.t;
    const up = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    expect(up.job).toMatchObject({
      status: "failed",
      error_code: "token_invalid",
    });
    const names = up.log.map((l) => l.name);
    expect(new Set(names.filter((n) => /^upload_token\d$/.test(n))).size).toBe(
      8,
    );
    expect(names).toContain("upload_token8");
    expect(w.clock.t - t0).toBeGreaterThanOrEqual(2 * 3_600_000);
  });

  it("token_invalid: a token rolled during a wait lets the job finish", async () => {
    const s = await active({ slug: "nxroll", version: V1 });
    const good = w.fake.tokenInfo;
    expiredToken();
    const id = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      args: { from: V1, to: V2 },
    });
    const r = stepRunner(w.clock, {
      onStep: (n) => {
        if (n === "upload_token2") w.fake.tokenInfo = good;
      },
    });
    await runManage(w.ctx, event(id), r.step);
    expect(w.job(id)?.status).toBe("done");
    expect(r.log.find((l) => l.name === "upload")?.error?.message).toMatch(
      /^token_invalid: /,
    );
    expect(w.install(s.installId)?.version).toBe(V2);
  });

  it("refuse: redline_creds fails invalid_state before the hook key is rotated", async () => {
    const s = await active({ slug: "rl-n", actor: "oidc", testHooks: true });
    const { script } = stubInstall(s.installId);
    const key = script?.secrets.get("TEST_HOOK_KEY");
    nearExpiry();
    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      args: { recipientKey: "A".repeat(43) },
    });
    expect(r.job).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    expect(script?.secrets.get("TEST_HOOK_KEY")).toBe(key);
  });
});

describe("audit, lease and dirty-pause edges (4.9, 5.4, 3.6)", () => {
  const audits = (installId: string, action: string) =>
    w.all(
      "SELECT detail FROM hosted_audit WHERE install_id = ? AND action = ?",
      installId,
      action,
    );
  const jobAudits = (installId: string, kind: string, action: string) =>
    w.all(
      "SELECT actor, detail FROM hosted_audit WHERE install_id = ? AND action = ? AND json_extract(detail, '$.kind') = ?",
      installId,
      action,
      kind,
    );

  it("4.9: WfpProvisioner's own rows go to hosted_audit through auditAs, as job:<jobId>, never actorless", async () => {
    const s = await active({ slug: "actorco", version: V1 });
    const up = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    expect(up.job?.status).toBe("done");
    const rows = w.all(
      "SELECT actor, action FROM hosted_audit WHERE install_id = ? ORDER BY id",
      s.installId,
    ) as { actor: string | null; action: string }[];
    const by = (a: string) => rows.filter((x) => x.action === a);
    expect(by("create.start").map((x) => x.actor)).toEqual([`job:${s.jobId}`]);
    expect(by("upgrade.start").map((x) => x.actor)).toEqual([`job:${up.id}`]);
    expect(by("upgrade.done").map((x) => x.actor)).toEqual([`job:${up.id}`]);
    expect(rows.filter((x) => x.actor === null)).toEqual([]);
    // Nothing of provision's lands in admin_audit (4.9's table).
    expect(
      w.all("SELECT 1 FROM admin_audit WHERE detail LIKE ?", `%${up.id}%`),
    ).toEqual([]);
  });

  it("job.done is written once on a replay; job.failed once with its kind and code, as job:<id>", async () => {
    const s = await active({ slug: "auditco", version: V1 });
    expect(jobAudits(s.installId, "create", "job.done")).toHaveLength(1);
    const sus = await manage("suspend", s.installId, {
      args: { reason: "r" },
      twice: true,
    });
    expect(jobAudits(s.installId, "suspend", "job.done")).toEqual([
      {
        actor: `job:${sus.id}`,
        detail: JSON.stringify({ jobId: sus.id, kind: "suspend" }),
      },
    ]);
    const bad = await manage("upgrade", s.installId, {
      args: { from: V2, to: V2 },
    });
    expect(bad.job?.status).toBe("failed");
    expect(jobAudits(s.installId, "upgrade", "job.failed")).toEqual([
      {
        actor: `job:${bad.id}`,
        detail: JSON.stringify({
          code: bad.job?.error_code,
          jobId: bad.id,
          kind: "upgrade",
        }),
      },
    ]);
  });

  it("a rollback the product refuses (no previous version) fails invalid_state: one job.failed row with that code, as job:<id>, and the install unchanged", async () => {
    const s = await active({ slug: "norollco", version: V1 });
    const before = w.install(s.installId);
    const r = await manage("rollback", s.installId, {
      args: { from: V1, to: V2 },
    });
    expect(r.job).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    expect(jobAudits(s.installId, "rollback", "job.failed")).toEqual([
      {
        actor: `job:${r.id}`,
        detail: JSON.stringify({
          code: "invalid_state",
          jobId: r.id,
          kind: "rollback",
        }),
      },
    ]);
    expect(w.install(s.installId)).toEqual(before);
  });

  it("a failed create is audited job.failed", async () => {
    const s = seedCreate(w, { slug: "badrel", version: "9.9.9" });
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step).catch(
      () => {},
    );
    expect(w.job(s.jobId)?.status).toBe("failed");
    expect(jobAudits(s.installId, "create", "job.failed")).toHaveLength(1);
  });

  it("a dirty upgrade pauses in its own step; a replayed upload never renders again", async () => {
    const s = await active({ slug: "dirtyre", version: V1 });
    w.fake.settingsEdit = (_x, b) => [...b, { name: "EXTRA", type: "service" }];
    const r = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
      twice: true,
    });
    w.fake.settingsEdit = undefined;
    expect(r.job).toMatchObject({ status: "failed", error_code: "prod_dirty" });
    expect(r.log.map((l) => l.name)).toContain("pause_dirty");
    expect(r.log.find((l) => l.name === "upload")?.output).toEqual({
      version: V2,
      dirty: true,
    });
    expect(audits(s.installId, "upgrade.start")).toHaveLength(1);
    expect(w.lifecycle(s.installId)?.serving_mode).toBe("paused");
  });

  it("a dirty upgrade replayed after its upload result: pause_dirty from the step result, prod_dirty, args clean", async () => {
    const s = await active({ slug: "dirtylost", version: V1 });
    w.fake.settingsEdit = (_x, b) => [...b, { name: "EXTRA", type: "service" }];
    const id = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      args: { from: V1, to: V2 },
    });
    const results = new Map<string, unknown>();
    // The isolate dies after upload's result is stored, before the pause.
    const first = stepRunner(w.clock, { results, evictBefore: "pause_dirty" });
    void runManage(w.ctx, event(id), first.step);
    await first.evicted;
    w.fake.settingsEdit = undefined;
    const writes = w.fake.writes().length;
    const again = stepRunner(w.clock, { results });
    await runManage(w.ctx, event(id), again.step).catch(() => {});
    const replayed = again.log.filter((l) => l.replayed).map((l) => l.name);
    expect(replayed).toEqual(["load", "recheck", "release_gate", "upload"]);
    expect(w.job(id)).toMatchObject({
      status: "failed",
      error_code: "prod_dirty",
    });
    // Never rendered again: no script upload or settings write after it.
    expect(audits(s.installId, "upgrade.start")).toHaveLength(1);
    expect(
      w.fake
        .writes()
        .slice(writes)
        .filter((x) => x.includes("/scripts/")),
    ).toEqual([]);
    expect(w.lifecycle(s.installId)?.serving_mode).toBe("paused");
    expect(JSON.parse(w.job(id)?.args as string)).toEqual({ from: V1, to: V2 });
  });

  /** An upgrade whose isolate dies after upload's body, before its result is stored, then replayed. */
  async function lostUpload(slug: string, dirty?: true) {
    const s = await active({ slug, version: V1 });
    if (dirty)
      w.fake.settingsEdit = (_x, b) => [
        ...b,
        { name: "EXTRA", type: "service" },
      ];
    const id = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      args: { from: V1, to: V2 },
    });
    const results = new Map<string, unknown>();
    const first = stepRunner(w.clock, { results, evictAfter: "upload" });
    void runManage(w.ctx, event(id), first.step);
    await first.evicted;
    w.fake.settingsEdit = undefined;
    const writes = w.fake.writes().length;
    const again = stepRunner(w.clock, { results });
    await runManage(w.ctx, event(id), again.step).catch(() => {});
    expect(again.log.filter((l) => l.replayed).map((l) => l.name)).toEqual([
      "load",
      "recheck",
      "release_gate",
    ]);
    // Never rendered again: no script upload or settings write on the replay.
    expect(audits(s.installId, "upgrade.start")).toHaveLength(1);
    expect(
      w.fake
        .writes()
        .slice(writes)
        .filter((x) => x.includes("/scripts/")),
    ).toEqual([]);
    expect(JSON.parse(w.job(id)?.args as string)).toEqual({ from: V1, to: V2 });
    return { s, id, again };
  }

  it("a clean upgrade whose upload result was lost: the replay reads the job's audit trail, done, never paused", async () => {
    const { s, id, again } = await lostUpload("cleandied");
    expect(w.install(s.installId)).toMatchObject({
      version: V2,
      state: "active",
    });
    expect(w.job(id)?.status).toBe("done");
    expect(again.log.map((l) => l.name)).not.toContain("pause_dirty");
    expect(w.lifecycle(s.installId)?.serving_mode).not.toBe("paused");
  });

  it("a dirty `to` whose upload result was lost: the replay pauses it, prod_dirty", async () => {
    const { s, id, again } = await lostUpload("dirtydied", true);
    expect(w.install(s.installId)).toMatchObject({
      version: V2,
      state: "active",
    });
    expect(w.job(id)).toMatchObject({
      status: "failed",
      error_code: "prod_dirty",
    });
    expect(again.log.map((l) => l.name)).toContain("pause_dirty");
    expect(w.lifecycle(s.installId)?.serving_mode).toBe("paused");
  });

  it("a clean upgrade: done, never paused, args clean; a replay of the whole run changes nothing", async () => {
    const s = await active({ slug: "cleanmark", version: V1 });
    const id = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      args: { from: V1, to: V2 },
    });
    const results = new Map<string, unknown>();
    await runManage(
      w.ctx,
      event(id),
      stepRunner(w.clock, { results, twice: true }).step,
    );
    expect(w.job(id)?.status).toBe("done");
    expect(JSON.parse(w.job(id)?.args as string)).toEqual({ from: V1, to: V2 });
    expect(w.lifecycle(s.installId)?.serving_mode).not.toBe("paused");
    const writes = w.fake.writes().length;
    const again = stepRunner(w.clock, { results });
    await runManage(w.ctx, event(id), again.step);
    expect(again.log.every((l) => l.replayed)).toBe(true);
    expect(w.fake.writes().length).toBe(writes);
    expect(w.job(id)?.status).toBe("done");
  });

  it("the dirty pause warns near expiry (a suspend), whatever the parent kind", async () => {
    const s = await active({ slug: "dirtynear", version: V1 });
    w.fake.settingsEdit = (_x, b) => {
      // The token entered REFUSE_TOKEN_DAYS while the upgrade ran.
      w.fake.tokenInfo = {
        ...w.fake.tokenInfo,
        expires_on: new Date(w.clock.t + 2 * 86_400_000).toISOString(),
      };
      return [...b, { name: "EXTRA", type: "service" }];
    };
    const r = await manage("upgrade", s.installId, {
      args: { from: V1, to: V2 },
    });
    w.fake.settingsEdit = undefined;
    expect(r.job).toMatchObject({ status: "failed", error_code: "prod_dirty" });
    expect(w.hosts("dirtynear")[0]).toBe(`paused:${s.installId}`);
    expect(w.lifecycle(s.installId)?.serving_mode).toBe("paused");
  });

  it("an upgrade that died between its claim and the first report: fail still releases the lease", async () => {
    const s = await active({ slug: "earlyco", version: V1 });
    const id = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      args: { from: V1, to: V2 },
    });
    let until = 0;
    const r = stepRunner(w.clock, {
      onStep: (n) => {
        if (n !== "upload") return;
        // Claimed (30 minutes from now), no claimedLease recorded yet.
        until = w.clock.t + 30 * 60_000;
        w.db
          .prepare(
            "UPDATE installs SET state = 'upgrading', lease = 'early', lease_until = ? WHERE id = ?",
          )
          .run(until, s.installId);
        throw new Error("isolate evicted");
      },
    });
    await runManage(w.ctx, event(id), r.step).catch(() => {});
    expect(r.log.map((l) => l.name)).toContain("fail_release");
    expect(w.clock.t).toBeGreaterThan(until);
    expect(w.install(s.installId)).toMatchObject({
      state: "active",
      lease: null,
    });
  });

  it("fail_release in a new isolate goes by the lease the fail step stored, never a newer one", async () => {
    const s = await active({ slug: "sleptco", version: V1 });
    const id = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      args: { from: V1, to: V2 },
    });
    let until = 0;
    const results = new Map<string, unknown>();
    const first = stepRunner(w.clock, {
      results,
      evictBefore: "fail_release",
      onStep: (n) => {
        if (n !== "upload") return;
        until = w.clock.t + 30 * 60_000;
        w.db
          .prepare(
            "UPDATE installs SET state = 'upgrading', lease = 'early', lease_until = ? WHERE id = ?",
          )
          .run(until, s.installId);
        throw new Error("isolate evicted");
      },
    });
    void runManage(w.ctx, event(id), first.step);
    await first.evicted;
    expect(results.get("fail")).toMatchObject({ lease: "early" });
    // During the sleep, another holder claims the row (after the job started).
    w.db
      .prepare(
        "UPDATE installs SET state = 'upgrading', lease = 'other', lease_until = ? WHERE id = ?",
      )
      .run(until + 60 * 60_000, s.installId);
    const again = stepRunner(w.clock, { results });
    await runManage(w.ctx, event(id), again.step).catch(() => {});
    expect(again.log.find((l) => l.name === "fail_release")).toMatchObject({
      output: { released: false },
    });
    expect(w.install(s.installId)).toMatchObject({ lease: "other" });
  });

  it("cleanup of a canceled create holding its lease: sleeps it out, releases it, settles the signup", async () => {
    const s = seedCreate(w, {
      slug: "cleasco",
      source: "self-serve",
      tier: "trial",
    });
    await runCreate(w.ctx, event(s.jobId), stepRunner(w.clock).step);
    // Back to a create still under its lease, then R25.
    const until = w.clock.t + 20 * 60_000;
    w.db
      .prepare(
        "UPDATE installs SET state = 'creating', lease = 'create', lease_until = ? WHERE id = ?",
      )
      .run(until, s.installId);
    w.db
      .prepare(
        "UPDATE jobs SET status = 'failed', error_code = 'canceled' WHERE id = ?",
      )
      .run(s.jobId);
    w.db
      .prepare("UPDATE signups SET status = 'creating' WHERE signup_id = ?")
      .run(s.signupId);
    const r = await manage("cleanup", s.installId, {
      parentJobId: s.jobId,
      signupId: s.signupId,
    });
    expect(r.error).toBeNull();
    expect(w.clock.t).toBeGreaterThan(until);
    expect(r.log.find((l) => l.name === "release_lease")?.output).toEqual({
      released: true,
      until: null,
    });
    expect(w.install(s.installId)?.lease).toBeNull();
    expect(w.signup(s.signupId)?.status).toBe("failed");
  });

  it("cleanup: a lease renewed while it slept is slept out again; one never let go still settles the parent", async () => {
    const s = await active({ slug: "renewco" });
    const parent = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      status: "running",
    });
    const renew = () =>
      w.db
        .prepare(
          "UPDATE installs SET state = 'upgrading', lease = 'stuck', lease_until = ? WHERE id = ?",
        )
        .run(w.clock.t + 10 * 60_000, s.installId);
    renew();
    w.db
      .prepare(
        "UPDATE jobs SET status = 'failed', error_code = 'canceled' WHERE id = ?",
      )
      .run(parent);
    // Renewed once: the second wait releases it.
    let n = 0;
    const once = stepRunner(w.clock, {
      onStep: (name) => {
        if (name.startsWith("release_lease") && n++ === 0) renew();
      },
    });
    const id = seedJob(w, {
      kind: "cleanup",
      installId: s.installId,
      parentJobId: parent,
    });
    await runManage(w.ctx, event(id), once.step);
    expect(w.job(id)?.status).toBe("done");
    expect(once.log.map((l) => l.name)).toContain("release_lease_1");
    expect(w.install(s.installId)?.lease).toBeNull();

    // Renewed every time: lease_held, but the parent is settled first.
    renew();
    const p2 = seedJob(w, {
      kind: "upgrade",
      installId: s.installId,
      status: "failed",
    });
    const always = stepRunner(w.clock, {
      onStep: (name) => {
        if (name.startsWith("release_lease")) renew();
      },
    });
    const id2 = seedJob(w, {
      kind: "cleanup",
      installId: s.installId,
      parentJobId: p2,
    });
    await runManage(w.ctx, event(id2), always.step).catch(() => {});
    expect(always.log.find((l) => l.name === "settle")?.output).toEqual({
      settled: p2,
    });
    expect(w.job(id2)).toMatchObject({
      status: "failed",
      error_code: "lease_held",
    });
  });

  it("an OIDC purge may not skip the directory revoke (admin only)", async () => {
    const rl = await active({ slug: "rl-p", actor: "oidc", testHooks: true });
    await manage("delete", rl.installId, { actor: "oidc" });
    const r = await manage("purge", rl.installId, {
      actor: "oidc",
      args: { skipDirectoryRevoke: { reason: "broker down" } },
    });
    expect(r.job?.error_code).toBe("invalid_state");
    expect(r.log.find((l) => l.name === "recheck")?.error?.message).toBe(
      `invalid_state: ${JOB_ERROR_TEXT.invalid_state}`,
    );
    // Its args keys are request values: redacted in the log line.
    expect(logged()).toContain(
      `"detail":"[value] is an admin's, with a [value]"`,
    );
  });
});

describe("recheck: actor and restore edges (2.5, 5.6)", () => {
  it("a user job on an admin-sourced install is refused", async () => {
    const s = await active({ slug: "notmine" });
    const r = await manage("delete", s.installId, { actor: "user" });
    expect(r.job).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    expect(w.lifecycle(s.installId)?.deleted_at).toBeNull();
  });

  it("restore is refused once a purge job exists, inside the grace period", async () => {
    const s = await active({ slug: "purgeco" });
    expect((await manage("delete", s.installId)).job?.status).toBe("done");
    seedJob(w, { kind: "purge", installId: s.installId, status: "failed" });
    const r = await manage("restore", s.installId);
    expect(r.job).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    expect(w.lifecycle(s.installId)?.purge_at).toBeGreaterThan(w.clock.t);
  });
});

describe("a create's lease across its attempts (#1326)", () => {
  /**
   * Attempt 1 of create claims the install's lease, then its isolate dies
   * at the first script upload (the fetch never answers): no catch runs, so
   * the lease stays, as in red-line run 41804046654 (lease_held, attempt 4).
   */
  async function deadFirstAttempt(slug: string) {
    const s = seedCreate(w, { slug });
    let hung: () => void = () => {};
    const atUpload = new Promise<void>((r) => {
      hung = r;
    });
    const ctx = {
      ...w.ctx,
      io: {
        ...w.ctx.io,
        fetch: (async (u: string | URL | Request, init?: RequestInit) => {
          if (
            init?.method === "PUT" &&
            /\/scripts\/[^/]+$/.test(new URL(String(u)).pathname)
          ) {
            hung();
            return new Promise<never>(() => {});
          }
          return w.ctx.io.fetch(u, init);
        }) as typeof fetch,
      },
    };
    const results = new Map<string, unknown>();
    void runCreate(ctx, event(s.jobId), stepRunner(w.clock, { results }).step);
    await atUpload;
    const held = w.install(s.installId) as {
      lease: string | null;
      lease_until: number;
    };
    expect(held.lease?.startsWith(leaseJobPart(jobHolder(s.jobId)))).toBe(true);
    expect(held.lease_until).toBeGreaterThan(w.clock.t);
    return { s, results, held };
  }

  it("a retry of the same job re-enters the lease its dead attempt left, and the create reaches done", async () => {
    const { s, results, held } = await deadFirstAttempt("leaseco");
    w.clock.t += 60_000;
    // The engine's next attempt of the create step, in a new isolate.
    const again = stepRunner(w.clock, { results });
    const error = await runCreate(w.ctx, event(s.jobId), again.step).then(
      () => null,
      (x: unknown) => x as Error,
    );
    expect(error).toBeNull();
    expect(again.log.filter((l) => l.name === "create" && l.error)).toEqual([]);
    expect(w.clock.t).toBeLessThan(held.lease_until);
    expect(w.job(s.jobId)).toMatchObject({ status: "done" });
    expect(w.install(s.installId)).toMatchObject({
      state: "active",
      lease: null,
    });
  });

  it("a failed create keeps its lease until it expires (no early release); the purge after it retries lease_held, then succeeds once it expires", async () => {
    const { s, results, held } = await deadFirstAttempt("purgeleaseco");
    // The engine gave up on the create step (its last attempt died too).
    results.set("create", new Failed({ name: "Error", message: "internal" }));
    const again = stepRunner(w.clock, { results });
    await runCreate(w.ctx, event(s.jobId), again.step).catch(() => {});
    expect(w.job(s.jobId)?.status).toBe("failed");
    // Platform's call (#1326): the fail step frees nothing; the lease runs
    // out at its last renew + LEASE_MS.
    expect(w.install(s.installId)).toMatchObject({
      lease: held.lease,
      lease_until: held.lease_until,
      state: "creating",
    });
    expect(w.clock.t).toBeLessThan(held.lease_until);
    const r = await manage("purge", s.installId);
    expect(r.error).toBeNull();
    const refused = r.log.filter((l) => l.error);
    expect(refused.length).toBeGreaterThan(0);
    for (const l of refused) expect(l.error?.message).toMatch(/lease_held/);
    expect(w.clock.t).toBeGreaterThanOrEqual(held.lease_until);
    expect(w.status(s.installId)?.state).toBe("deleted");
  });
});

describe("disposable staging test-install (hookKeyOnly + authenticated delete/purge)", () => {
  const fixtureVars = () => ({
    AUTH_PROVIDERS: "email",
    AUTH_DOMAINS: "oa-redline-a.fyi",
    EMAIL_CODE_DOMAIN: "on",
    TEST_DOMAIN: "oa-redline-a.fyi",
    TIER: "team",
  });
  const keyIdA = `${"A".repeat(42)}A`;
  const keyIdB = `${"B".repeat(42)}A`;
  const createKeyA = `oidc:4242:test-install:1001:${keyIdA}`;
  const createKeyB = `oidc:4242:test-install:1002:${keyIdB}`;
  const deleteKeyA = (installId: string) =>
    `oidc:4242:test-install-delete:${keyIdA}:${installId}`;
  const deleteKeyB = (installId: string) =>
    `oidc:4242:test-install-delete:${keyIdB}:${installId}`;

  it("hookKeyOnly seals only {hookKey} with zero session or PAT calls, including on retry and replay", async () => {
    const s = await active({
      slug: "t-hook",
      actor: "oidc",
      actorKey: createKeyA,
      testHooks: true,
      vars: fixtureVars(),
    });
    const { script, seen, probes } = stubInstall(s.installId, undefined, {
      staleProbes: KEY_LIVE_WAITS_MS.length + 1,
    });
    const oldKey = script?.secrets.get("TEST_HOOK_KEY");
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const recipientKey = Buffer.from(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
      ),
    ).toString("base64url");

    const r = await manage("redline_creds", s.installId, {
      actor: "oidc",
      actorKey: createKeyA,
      args: { hookKeyOnly: true, recipientKey },
      twice: true,
    });
    expect(r.error).toBeNull();
    expect(r.job?.status).toBe("done");
    const newKey = script?.secrets.get("TEST_HOOK_KEY") as string;
    expect(newKey).not.toBe(oldKey);
    expect(probes.length).toBeGreaterThanOrEqual(KEY_LIVE_WAITS_MS.length + 3);
    // Never calls /__test/session (real session), /api/v1/tokens, or /api/v1/me.
    expect(seen).toEqual([]);
    const opened = JSON.parse(
      await openSealed(pair, r.job?.sealed as string),
    ) as Record<string, unknown>;
    expect(opened).toEqual({ hookKey: newKey });
    expect("pat" in opened).toBe(false);
  });

  it("refuses generic PAT mint, revoke, delete-mode R26, cross-fixture, admin-created t-, and rl- at recheck with zero CF writes", async () => {
    const alpha = await active({
      slug: "t-alpha",
      actor: "oidc",
      actorKey: createKeyA,
      testHooks: true,
      vars: fixtureVars(),
    });
    const beta = await active({
      slug: "t-beta",
      actor: "oidc",
      actorKey: createKeyB,
      testHooks: true,
      vars: fixtureVars(),
    });
    const adminT = await active({
      slug: "t-admin",
      actor: "admin",
      testHooks: true,
      vars: fixtureVars(),
    });
    const rlA = await active({ slug: "rl-a", actor: "oidc", testHooks: true });
    const recipientKey = `${"C".repeat(42)}A`;

    const cases: Array<{
      name: string;
      kind: string;
      installId: string;
      actorKey: string;
      args?: Record<string, unknown>;
    }> = [
      {
        name: "fixture generic PAT mint",
        kind: "redline_creds",
        installId: alpha.installId,
        actorKey: createKeyA,
        args: { recipientKey },
      },
      {
        name: "fixture revoke",
        kind: "redline_creds",
        installId: alpha.installId,
        actorKey: createKeyA,
        args: { revoke: true },
      },
      {
        name: "delete-mode actor calling hookKeyOnly R26",
        kind: "redline_creds",
        installId: alpha.installId,
        actorKey: deleteKeyA(alpha.installId),
        args: { hookKeyOnly: true, recipientKey },
      },
      {
        name: "redline caller requesting hookKeyOnly",
        kind: "redline_creds",
        installId: rlA.installId,
        actorKey: "oidc:4242",
        args: { hookKeyOnly: true, recipientKey },
      },
      {
        name: "cross-fixture create actor on R26",
        kind: "redline_creds",
        installId: beta.installId,
        actorKey: createKeyA,
        args: { hookKeyOnly: true, recipientKey },
      },
      {
        name: "cross-fixture delete actor with wrong owner key",
        kind: "delete",
        installId: alpha.installId,
        actorKey: deleteKeyB(alpha.installId),
      },
      {
        name: "cross-fixture delete actor with wrong target ID",
        kind: "delete",
        installId: beta.installId,
        actorKey: deleteKeyA(alpha.installId),
      },
      {
        name: "fixture deleting admin-created t- install",
        kind: "delete",
        installId: adminT.installId,
        actorKey: deleteKeyA(adminT.installId),
      },
      {
        name: "fixture deleting rl- install",
        kind: "delete",
        installId: rlA.installId,
        actorKey: deleteKeyA(rlA.installId),
      },
      {
        name: "fixture upgrading its own install",
        kind: "upgrade",
        installId: alpha.installId,
        actorKey: createKeyA,
        args: { from: V1, to: V2 },
      },
    ];

    for (const c of cases) {
      const writes = w.fake.writes().length;
      const r = await manage(c.kind, c.installId, {
        actor: "oidc",
        actorKey: c.actorKey,
        args: c.args,
      });
      expect(r.job, c.name).toMatchObject({
        status: "failed",
        error_code: "invalid_state",
      });
      expect(w.fake.writes().length, c.name).toBe(writes);
    }
  });

  it("authenticated delete and immediate purge remove only the target fixture and leave sibling intact", async () => {
    const alpha = await active({
      slug: "t-del-a",
      actor: "oidc",
      actorKey: createKeyA,
      testHooks: true,
      vars: fixtureVars(),
    });
    const beta = await active({
      slug: "t-del-b",
      actor: "oidc",
      actorKey: createKeyB,
      testHooks: true,
      vars: fixtureVars(),
    });

    const del = await manage("delete", alpha.installId, {
      actor: "oidc",
      actorKey: deleteKeyA(alpha.installId),
    });
    expect(del.error).toBeNull();
    expect(del.job?.status).toBe("done");
    expect(w.status(alpha.installId)?.state).toBe("deleting");

    const purge = await manage("purge", alpha.installId, {
      actor: "oidc",
      actorKey: deleteKeyA(alpha.installId),
    });
    expect(purge.error).toBeNull();
    expect(purge.job?.status).toBe("done");
    expect(w.status(alpha.installId)?.state).toBe("deleted");
    expect(w.status(beta.installId)?.state).toBe("active");
  });
});
