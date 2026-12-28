import { STAGING_TEST_DOMAIN } from "@oa/provision/names";
import {
  authorize,
  fixtureOwnerKeyId,
  isApiRoute,
  ROUTE_IDS,
  TEST_INSTALL,
  TEST_MEMBER,
  testInstallActorKey,
  testInstallDeleteActorKey,
} from "@oa/provisioning-contract";
import { beforeEach, describe, expect, it } from "vitest";
import {
  interactiveCleanupJob,
  REDLINE_ACTOR,
  RUN_MS,
  STAGING_ORIGIN,
} from "../../scheduler/src/provapi/fixture-expiry.js";
import {
  DAY,
  fixtureMode,
  STAGING_APP,
  STAGING_CONTENT,
} from "../../scheduler/src/provapi/fixture-registry.js";
import { fixtureUse } from "../src/index.js";
import type { Principal } from "../src/principal.js";
import { releaseRun } from "../src/services/jobs.js";
import { call } from "./call.js";
import {
  db,
  fakeEnv,
  insert,
  next,
  OIDC_P,
  requestId,
  resetDb,
  seedInstall,
  seedJob,
} from "./fakes.js";

// The disposable staging test-install workflow (staging-test-install.yml):
// R3, R4, R9, R11, R15 and R26 (hookKeyOnly only) in create mode, and R3, R9,
// R11, R15 in verified delete mode (staging only). Ownership is bound to the
// original create's GitHub-signed run_id + Ed25519 owner key fingerprint, and
// later cleanup requires a verified Ed25519 delete proof.

beforeEach(resetDb);

const ALLOWED = TEST_INSTALL.routes;
const DELETE_ALLOWED = TEST_INSTALL.deleteRoutes;
const REPO_ID = REDLINE_ACTOR.slice("oidc:".length);
const surface = {
  kind: "http",
  client: {
    ip: "192.0.2.1",
    host: "api." + STAGING_APP,
    origin: STAGING_ORIGIN,
  },
} as const;
async function staging() {
  const { id } = await seedInstall({ slug: "canary" });
  await db
    .prepare("UPDATE installs SET app_host=?1, content_host=?2 WHERE id=?3")
    .bind("canary." + STAGING_APP, "canary." + STAGING_CONTENT, id)
    .run();
  return fakeEnv({ APP_DOMAIN: STAGING_APP });
}
const OWNER_PUB_A = `${"A".repeat(42)}A`;
const OWNER_PUB_B = `${"B".repeat(42)}A`;
const KEY_ID_A = await fixtureOwnerKeyId(OWNER_PUB_A);
const KEY_ID_B = await fixtureOwnerKeyId(OWNER_PUB_B);

const tiCreate = (
  runId: string,
  ownerKeyId: string,
  repoId = REPO_ID,
): Principal => ({
  ...OIDC_P,
  actorKey: testInstallActorKey(repoId, runId, ownerKeyId),
  rateKey: `oidc:${repoId}${TEST_INSTALL.actorSuffix}`,
  oidcWorkflow: "test-install",
  testInstallMode: "create",
});

const tiDelete = (
  ownerKeyId: string,
  installId: string,
  repoId = REPO_ID,
): Principal => ({
  ...OIDC_P,
  actorKey: testInstallDeleteActorKey(repoId, ownerKeyId, installId),
  rateKey: `oidc:${repoId}${TEST_INSTALL.actorSuffix}`,
  oidcWorkflow: "test-install",
  testInstallMode: "delete",
});

const TI_CREATE_A = tiCreate("1001", KEY_ID_A);
const TI_CREATE_B = tiCreate("1002", KEY_ID_B);
const RL: Principal = { ...OIDC_P, oidcWorkflow: "redline" };
const TM: Principal = {
  ...OIDC_P,
  actorKey: `${OIDC_P.actorKey}${TEST_MEMBER.actorSuffix}`,
  rateKey: `${OIDC_P.actorKey}${TEST_MEMBER.actorSuffix}`,
  oidcWorkflow: "test-member",
};
const KEY = `${"C".repeat(42)}A`;

const createBody = (slug: string, over: Record<string, unknown> = {}) => ({
  requestId: requestId(),
  slug,
  ownerEmail: `fixture-owner@${STAGING_TEST_DOMAIN}`,
  tier: "team",
  testHooks: true,
  auth: {
    providers: ["email"],
    domains: [STAGING_TEST_DOMAIN],
    domainCodes: true,
  },
  ...over,
});

/** Marks an R4-created fixture active in D1 so lifecycle routes see it live. */
async function activateFixture(
  installId: string,
  slug: string,
  createJobId: string,
) {
  await insert("installs", {
    id: installId,
    slug,
    app_host: `${slug}.${STAGING_APP}`,
    content_host: `${slug}.${STAGING_CONTENT}`,
    owner_email: `${slug.startsWith("rl-n-") ? "redline" : "fixture"}-owner@${STAGING_TEST_DOMAIN}`,
    rl_ns: 8 * next(),
    inputs_hash: "h",
    version: "1.42.0",
    previous_version: null,
    test_hooks: 1,
    state: "active",
    vars: JSON.stringify({
      AUTH_PROVIDERS: "email",
      AUTH_DOMAINS: STAGING_TEST_DOMAIN,
      EMAIL_CODE_DOMAIN: "on",
      TEST_DOMAIN: STAGING_TEST_DOMAIN,
      TIER: "team",
    }),
    lease_until: null,
    created_at: 1,
    updated_at: 1,
  });
  await db
    .prepare(
      "UPDATE signups SET install_id = ?, status = 'ready' WHERE signup_id = ?",
    )
    .bind(installId, createJobId)
    .run();
  await db
    .prepare("UPDATE jobs SET status = 'done', finished_at = 2 WHERE id = ?")
    .bind(createJobId)
    .run();
  await db
    .prepare(
      "UPDATE install_lifecycle SET serving_mode = 'serving', health = 'ok' WHERE install_id = ?",
    )
    .bind(installId)
    .run();
}

describe("authz: test-install allowlist", () => {
  it("pins prefix, suffixes, headers and routes (no R2; delete mode drops R4 and R26)", () => {
    expect(TEST_INSTALL.slugPrefix).toBe("t-");
    expect(TEST_INSTALL.actorSuffix).toBe(":test-install");
    expect(TEST_INSTALL.deleteActorSuffix).toBe(":test-install-delete");
    expect(TEST_INSTALL.ownerKeyHeader).toBe("x-oa-fixture-owner-key");
    expect(TEST_INSTALL.deleteProofHeader).toBe("x-oa-fixture-delete-proof");
    expect(TEST_INSTALL.routes).toEqual([
      "R3",
      "R4",
      "R9",
      "R11",
      "R15",
      "R26",
    ]);
    expect(TEST_INSTALL.deleteRoutes).toEqual(["R3", "R9", "R11", "R15"]);
  });

  it("staging admits only TEST_INSTALL routes with own reach; prod is 401", () => {
    const delP = tiDelete(KEY_ID_A, "iabcdefgh234");
    for (const route of ROUTE_IDS) {
      const st = authorize(route, TI_CREATE_A, "staging");
      if ((ALLOWED as readonly string[]).includes(route))
        expect(st, route).toEqual({ ok: true, reach: "own" });
      else expect(st, route).toEqual({ ok: false, code: "forbidden" });
      const dst = authorize(route, delP, "staging");
      if ((DELETE_ALLOWED as readonly string[]).includes(route))
        expect(dst, route).toEqual({ ok: true, reach: "own" });
      else expect(dst, route).toEqual({ ok: false, code: "forbidden" });
      expect(authorize(route, TI_CREATE_A, "prod"), route).toEqual({
        ok: false,
        code: "unauthenticated",
      });
      expect(authorize(route, delP, "prod"), route).toEqual({
        ok: false,
        code: "unauthenticated",
      });
    }
  });

  it("through invokeRoute: every API route off the allowlist (including R2) is 403", async () => {
    const e = fakeEnv();
    const { id } = await seedInstall({ slug: "t-any", testHooks: true });
    for (const route of ROUTE_IDS.filter(isApiRoute)) {
      if ((ALLOWED as readonly string[]).includes(route)) continue;
      const r = await call(e, TI_CREATE_A, route, { params: { id } });
      expect(r.status, route).toBe(403);
      expect(r.code, route).toBe("forbidden");
    }
  });
});

describe("R4 create validation for test-install", () => {
  it("refuses R4 when authenticated with a delete-mode proof", async () => {
    const e = fakeEnv();
    const r = await call(e, tiDelete(KEY_ID_A, "iabcdefgh234"), "R4", {
      body: createBody("t-bound"),
    });
    expect(r.status).toBe(403);
    expect(r.code).toBe("forbidden");
  });

  it("returns 400 invalid_input when auth is omitted, 403 forbidden for disallowed auth/slug/testHooks", async () => {
    const e = fakeEnv();
    const missingAuth = createBody("t-noauth");
    delete (missingAuth as { auth?: unknown }).auth;
    const r400 = await call(e, TI_CREATE_A, "R4", { body: missingAuth });
    expect(r400.status).toBe(400);
    expect(r400.code).toBe("invalid_input");

    for (const bad of [
      createBody("t-badprov", {
        auth: {
          providers: ["google"],
          domains: [STAGING_TEST_DOMAIN],
        },
      }),
      createBody("t-baddom", {
        auth: {
          providers: ["email"],
          domains: ["acme.test"],
          domainCodes: true,
        },
      }),
      createBody("t-nocodes", {
        auth: {
          providers: ["email"],
          domains: [STAGING_TEST_DOMAIN],
          domainCodes: false,
        },
      }),
      createBody("t-nohooks", { testHooks: false }),
      createBody("rl-agents"),
      createBody("customer1"),
    ]) {
      const res = await call(e, TI_CREATE_A, "R4", { body: bad });
      expect(res.status, String(bad.slug)).toBe(403);
      expect(res.code, String(bad.slug)).toBe("forbidden");
    }
  });
});

describe("two same-repo staging fixtures: create-run & cleanup isolation, hookKeyOnly R26", () => {
  it("isolates t-alpha and t-beta across create runs and later cleanup with zero cross-fixture writes", async () => {
    const e = await staging();
    const adminT = await seedInstall({ slug: "t-admin", testHooks: true });
    const rlAgents = await seedInstall({ slug: "rl-agents", testHooks: true });

    // Two independent creates in the same repository produce distinct creator keys.
    const aCreate = await call(
      e,
      TI_CREATE_A,
      "R4",
      {
        body: createBody("t-alpha"),
      },
      surface,
    );
    const bCreate = await call(
      e,
      TI_CREATE_B,
      "R4",
      {
        body: createBody("t-beta"),
      },
      surface,
    );
    expect(aCreate.status).toBe(202);
    expect(bCreate.status).toBe(202);
    const alphaId = aCreate.body.job.installId as string;
    const betaId = bCreate.body.job.installId as string;
    await activateFixture(alphaId, "t-alpha", aCreate.body.job.id as string);
    await activateFixture(betaId, "t-beta", bCreate.body.job.id as string);

    const aDelP = tiDelete(KEY_ID_A, alphaId);
    const bDelP = tiDelete(KEY_ID_B, betaId);
    // Owner B signing alpha's install ID gets a delete scope with KEY_ID_B (mismatched).
    const bForgingA = tiDelete(KEY_ID_B, alphaId);

    // During create run, each sees ONLY its own fixture, never the other or admin/rl installs.
    expect(
      (await call(e, TI_CREATE_A, "R3", { params: { id: alphaId } })).status,
    ).toBe(200);
    expect(
      (await call(e, TI_CREATE_B, "R3", { params: { id: betaId } })).status,
    ).toBe(200);
    const jobsBeforeCross = await db
      .prepare("SELECT COUNT(*) AS n FROM jobs")
      .first<{ n: number }>();
    for (const foreignId of [betaId, adminT.id, rlAgents.id]) {
      expect(
        (await call(e, TI_CREATE_A, "R3", { params: { id: foreignId } }))
          .status,
        foreignId,
      ).toBe(404);
      expect(
        (
          await call(e, TI_CREATE_A, "R26", {
            params: { id: foreignId },
            body: {
              requestId: requestId(),
              hookKeyOnly: true,
              recipientKey: KEY,
            },
          })
        ).status,
        foreignId,
      ).toBe(404);
    }
    // Same owner key in a DIFFERENT create run (1099 !== 1001) cannot reach alphaId.
    expect(
      (
        await call(e, tiCreate("1099", KEY_ID_A), "R3", {
          params: { id: alphaId },
        })
      ).status,
    ).toBe(404);
    // Wrong repo cannot reach alphaId even with matching run/owner key.
    expect(
      (
        await call(e, tiCreate("1001", KEY_ID_A, "99"), "R3", {
          params: { id: alphaId },
        })
      ).status,
    ).toBe(404);
    // Delete-mode principal cannot call R26 even on its own fixture.
    expect(
      (
        await call(e, aDelP, "R26", {
          params: { id: alphaId },
          body: {
            requestId: requestId(),
            hookKeyOnly: true,
            recipientKey: KEY,
          },
        })
      ).status,
    ).toBe(403);
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM jobs").first<{ n: number }>(),
    ).toEqual(jobsBeforeCross);

    // Generic R26 PAT mint and revoke are 403 for test-install; zero jobs started.
    for (const badCreds of [
      { requestId: requestId(), recipientKey: KEY },
      { requestId: requestId(), revoke: true },
    ]) {
      const r = await call(e, TI_CREATE_A, "R26", {
        params: { id: alphaId },
        body: badCreds,
      });
      expect(r.status).toBe(403);
      expect(r.code).toBe("forbidden");
    }
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM jobs").first<{ n: number }>(),
    ).toEqual(jobsBeforeCross);

    // Non-fixture workflows (redline, test-member) cannot request hookKeyOnly.
    for (const otherP of [RL, TM]) {
      const r = await call(e, otherP, "R26", {
        params: { id: rlAgents.id },
        body: { requestId: requestId(), hookKeyOnly: true, recipientKey: KEY },
      });
      expect(r.status).toBe(403);
      expect(r.code).toBe("forbidden");
    }

    // hookKeyOnly R26 succeeds on alphaId and delivers sealed once to TI_CREATE_A only
    // (never to TI_CREATE_B or even aDelP).
    const aCreds = await call(e, TI_CREATE_A, "R26", {
      params: { id: alphaId },
      body: { requestId: requestId(), hookKeyOnly: true, recipientKey: KEY },
    });
    expect(aCreds.status).toBe(202);
    expect(aCreds.body.job.args).toEqual({
      revoke: false,
      hookKeyOnly: true,
      recipientKey: KEY,
    });
    const credsJobId = aCreds.body.job.id as string;
    await db
      .prepare(
        "UPDATE jobs SET status = 'done', sealed = 'sealed-hook-only', finished_at = 3 WHERE id = ?",
      )
      .bind(credsJobId)
      .run();
    expect(
      (await call(e, TI_CREATE_B, "R15", { params: { jobId: credsJobId } }))
        .status,
    ).toBe(404);
    expect(
      (await call(e, aDelP, "R15", { params: { jobId: credsJobId } })).body
        .sealed,
    ).toBeNull();
    expect(
      (await call(e, TI_CREATE_A, "R15", { params: { jobId: credsJobId } }))
        .body.sealed,
    ).toBe("sealed-hook-only");
    expect(
      (await call(e, TI_CREATE_A, "R15", { params: { jobId: credsJobId } }))
        .body.sealed,
    ).toBeNull();

    // Later cleanup: cross-fixture delete creates ZERO jobs; own signed delete+purge succeed.
    const jobsBeforeDel = await db
      .prepare("SELECT COUNT(*) AS n FROM jobs")
      .first<{ n: number }>();
    for (const [p, targetId, slug] of [
      [aDelP, betaId, "t-beta"],
      [bDelP, alphaId, "t-alpha"],
      [bForgingA, alphaId, "t-alpha"],
      [TI_CREATE_A, betaId, "t-beta"],
    ] as const) {
      expect(
        (
          await call(e, p, "R9", {
            params: { id: targetId },
            body: { requestId: requestId(), confirmSlug: slug },
          })
        ).status,
      ).toBe(404);
    }
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM jobs").first<{ n: number }>(),
    ).toEqual(jobsBeforeDel);

    const aDel = await call(e, aDelP, "R9", {
      params: { id: alphaId },
      body: { requestId: requestId(), confirmSlug: "t-alpha" },
    });
    expect(aDel.status).toBe(202);
    await db
      .prepare("UPDATE jobs SET status = 'done', finished_at = 4 WHERE id = ?")
      .bind(aDel.body.job.id)
      .run();
    await db
      .prepare("UPDATE installs SET state = 'deleting' WHERE id = ?")
      .bind(alphaId)
      .run();
    await db
      .prepare(
        "UPDATE install_lifecycle SET deleted_at = 4, purge_at = 9999999999999 WHERE install_id = ?",
      )
      .bind(alphaId)
      .run();
    expect(
      (
        await call(e, bForgingA, "R11", {
          params: { id: alphaId },
          body: { requestId: requestId(), confirmSlug: "t-alpha" },
        })
      ).status,
    ).toBe(404);
    const aPurge = await call(e, aDelP, "R11", {
      params: { id: alphaId },
      body: { requestId: requestId(), confirmSlug: "t-alpha" },
    });
    expect(aPurge.status).toBe(202);
    expect(aPurge.body.job.kind).toBe("purge");

    // t-beta independently runs hookKeyOnly R26 and later cleanup R9 delete.
    const bCreds = await call(e, TI_CREATE_B, "R26", {
      params: { id: betaId },
      body: { requestId: requestId(), hookKeyOnly: true, recipientKey: KEY },
    });
    expect(bCreds.status).toBe(202);
    await db
      .prepare("UPDATE jobs SET status = 'done', finished_at = 5 WHERE id = ?")
      .bind(bCreds.body.job.id)
      .run();
    const bDel = await call(e, bDelP, "R9", {
      params: { id: betaId },
      body: { requestId: requestId(), confirmSlug: "t-beta" },
    });
    expect(bDel.status).toBe(202);

    // Stray job on admin-created t-* install is 404.
    const strayJob = await seedJob(adminT.id, {
      kind: "redline_creds",
      workflow: "manage_install",
      status: "done",
      actor_kind: "oidc",
      actor_key: TI_CREATE_A.actorKey,
    });
    expect(
      (await call(e, TI_CREATE_A, "R15", { params: { jobId: strayJob } }))
        .status,
    ).toBe(404);
  });
});

describe("staging fixture registration in R4", () => {
  const lookup = (id: string) =>
    db
      .prepare("SELECT * FROM staging_fixtures WHERE install_id=?")
      .bind(id)
      .first<{
        lease_id: string;
        expires_at: number;
        created_at: number;
        last_activity_at: number;
      }>();
  it("binds the signed creator at admission and renews only on authenticated use", async () => {
    const e = await staging();
    const body = createBody("t-admission");
    const result = await call(e, TI_CREATE_A, "R4", { body }, surface);
    expect(result.status).toBe(202);
    const { installId: id, id: signup } = result.body.job;
    const lease = (await lookup(id))!;
    expect(lease).toMatchObject({
      environment: "staging",
      install_id: id,
      signup_id: signup,
      created_by: TI_CREATE_A.actorKey,
      provenance: "create",
      purpose: "interactive",
      role_state: "disposable",
      run_id: "1001",
      topology: "dedicated",
      generation: 1,
      lease_id: "create-" + signup,
      expires_at: lease.created_at + DAY,
    });
    expect(result.headers["oa-fixture-expires-at"]).toBe(
      String(lease.expires_at),
    );
    const replay = await call(e, TI_CREATE_A, "R4", { body }, surface);
    expect(replay.body.job.id).toBe(signup);
    expect(await lookup(id)).toEqual(lease);
    await activateFixture(id, body.slug, signup);
    await call(e, TI_CREATE_B, "R3", { params: { id } }, surface);
    await call(e, tiDelete(KEY_ID_A, id), "R3", { params: { id } }, surface);
    expect(await lookup(id)).toEqual(lease);
    expect(
      (await call(e, TI_CREATE_A, "R3", { params: { id } }, surface)).status,
    ).toBe(200);
    const renewed = (await lookup(id))!;
    expect(renewed.lease_id).not.toBe(lease.lease_id);
    expect(renewed.expires_at).toBe(renewed.last_activity_at + DAY);
    const activity = (slug: string) =>
      new Request("https://login.oa.internal/staging-fixture-activity", {
        method: "POST",
        headers: {
          "x-oa-gate-install": id,
          "x-oa-fixture-host": slug + "." + STAGING_APP,
        },
      });
    expect(
      (await fixtureUse(activity(body.slug), { ...e.env, OA_ENV: "prod" }))
        .status,
    ).toBe(404);
    await fixtureUse(activity("t-other"), e.env);
    expect(await lookup(id)).toEqual(renewed);
    expect((await fixtureUse(activity(body.slug), e.env)).status).toBe(204);
    expect((await lookup(id))?.lease_id).not.toBe(renewed.lease_id);
  });

  it("rejects foreign identities and origins and rolls back every row on a wrong DB", async () => {
    const e = fakeEnv({ APP_DOMAIN: STAGING_APP });
    const body = createBody("t-refused");
    expect(
      (
        await call(
          e,
          tiCreate("1001", KEY_ID_A, "999"),
          "R4",
          { body },
          surface,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          e,
          TI_CREATE_A,
          "R4",
          { body },
          {
            ...surface,
            client: {
              ...surface.client,
              origin: "http://" + surface.client.host,
            },
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(e, TI_CREATE_A, "R4", { body }, surface)).status,
    ).not.toBe(202);
    for (const table of [
      "jobs",
      "signups",
      "signup_secret",
      "install_lifecycle",
      "staging_fixtures",
    ])
      expect(await db.prepare("SELECT 1 FROM " + table).first()).toBeNull();
  });

  it("a label grants no rights; only signed progress or finish for the owning attempt changes its lease", async () => {
    const e = await staging();
    const principal: Principal = {
      ...RL,
      actorKey: REDLINE_ACTOR,
      fixtureRun: "900",
      fixtureAttempt: "2",
      label: "not-an-identity",
    };
    const other = { ...principal, fixtureAttempt: "3" };
    const body = {
      ...createBody("rl-n-900-2"),
      ownerEmail: `redline-owner@${STAGING_TEST_DOMAIN}`,
    };
    expect(
      (await call(e, { ...RL, label: REDLINE_ACTOR }, "R4", { body }, surface))
        .status,
    ).toBe(403);
    const r = await call(e, principal, "R4", { body }, surface);
    expect(r.status).toBe(202);
    const { installId: id, id: signup } = r.body.job;
    const lease = (await lookup(id))!;
    expect(lease).toMatchObject({
      purpose: "run",
      run_id: "900-2",
      expires_at: lease.created_at + RUN_MS,
    });
    await activateFixture(id, body.slug, signup);
    await call(e, other, "R3", { params: { id } }, surface);
    await releaseRun(
      { env: e.env, principal: other, surface },
      lease.created_at + 5,
    );
    expect(await lookup(id)).toEqual(lease);
    await call(e, principal, "R3", { params: { id } }, surface);
    const renewed = (await lookup(id))!;
    expect(renewed.lease_id).not.toBe(lease.lease_id);
    const now = renewed.last_activity_at + 10;
    await releaseRun({ env: e.env, principal, surface }, now);
    await call(e, principal, "R3", { params: { id } }, surface);
    expect(await lookup(id)).toMatchObject({
      lease_id: "released-" + signup,
      expires_at: now,
    });
  });
});

async function isolatedStaging() {
  const e = await staging();
  const starts: string[] = [];
  e.env.REDLINE_SHARED_INTERACTIVE = "1";
  e.env.REDLINE_TASKS = { version: async () => "1.42.0" };
  e.env.SHARED_SIGNUPS = {
    start: async (id) => {
      starts.push(id);
    },
  };
  await insert("platform_state", {
    key: "platform_verified:1.42.0",
    value: 1,
    updated_at: 1,
  });
  return { e, starts };
}

describe("isolated staging test-install admission", () => {
  it("pins the signed interactive create and replays without a second start after flags or release change", async () => {
    const { e, starts } = await isolatedStaging();
    e.env.SHARED_ONLY = "1";
    for (const version of [undefined, "1.42.0"]) {
      const body = createBody(version ? "t-pinned" : "t-default", { version });
      const first = await call(e, TI_CREATE_A, "R4", { body }, surface);
      expect(first.status).toBe(202);
      const job = first.body.job;
      expect(job.args).toEqual({ version: "1.42.0" });
      expect(starts.at(-1)).toBe(job.id);
      expect(
        await db
          .prepare(`SELECT s.version,s.topology,f.purpose,f.created_by,f.run_id,f.expires_at-f.created_at AS ttl
      FROM signups s JOIN staging_fixtures f ON f.signup_id=s.signup_id AND f.topology=s.topology
      WHERE s.signup_id=? AND f.install_id=?`)
          .bind(job.id, job.installId)
          .first(),
      ).toEqual({
        version: "1.42.0",
        topology: "shared",
        purpose: "interactive",
        created_by: TI_CREATE_A.actorKey,
        run_id: "1001",
        ttl: DAY,
      });
      const replay = await call(
        {
          ...e,
          env: {
            ...e.env,
            REDLINE_SHARED_INTERACTIVE: undefined,
            REDLINE_TASKS: undefined,
            SHARED_SIGNUPS: undefined,
            CF_VERSION_METADATA: { tag: "v1.43.0" },
          },
        },
        TI_CREATE_A,
        "R4",
        { body },
        surface,
      );
      expect(replay.status).toBe(202);
      expect(replay.body.job.id).toBe(job.id);
    }
    expect(starts).toHaveLength(2);
  });

  it("never allocates or falls back to dedicated without a live, verified isolated target", async () => {
    const { e, starts } = await isolatedStaging();
    for (const env of [
      { SHARED_SIGNUPS: undefined },
      { REDLINE_TASKS: undefined },
      { REDLINE_TASKS: { version: async () => "1.41.2" } },
      {
        REDLINE_TASKS: {
          version: async () => {
            throw new Error("offline");
          },
        },
      },
      {
        REDLINE_TASKS: {
          version: async () => {
            await db
              .prepare(
                "DELETE FROM platform_state WHERE key='platform_verified:1.42.0'",
              )
              .run();
            return "1.42.0";
          },
        },
      },
    ]) {
      const r = await call(
        { ...e, env: { ...e.env, ...env } },
        TI_CREATE_A,
        "R4",
        { body: createBody("t-stale") },
        surface,
      );
      expect(r.code).toBe("unavailable");
    }
    expect(starts).toEqual([]);
    for (const table of ["jobs", "signups", "staging_fixtures"])
      expect(
        await db.prepare("SELECT count(*) AS n FROM " + table).first("n"),
      ).toBe(0);
  });

  it("requires the signed repository, staging request and staging canary, without waiting for retained-role rehearsal", async () => {
    const { e, starts } = await isolatedStaging();
    const input = { body: createBody("t-guards") };
    expect(await fixtureMode(db, "1.42.0", "roles")).toBe("observe");
    expect(await fixtureMode(db, "1.42.0", "expiry")).toBe("observe");
    expect(await fixtureMode(db, "1.42.0", "interactive")).toBe("active");
    expect(
      (await call(e, tiCreate("1001", KEY_ID_A, "9999"), "R4", input, surface))
        .code,
    ).toBe("forbidden");
    expect((await call(e, TI_CREATE_A, "R4", input)).code).toBe("forbidden");
    await db.prepare("DELETE FROM installs WHERE slug='canary'").run();
    expect(await fixtureMode(db, "1.42.0", "interactive")).toBe("blocked");
    const blocked = await call(e, TI_CREATE_A, "R4", input, surface);
    expect(blocked).toMatchObject({ status: 503, code: "unavailable" });
    expect(await db.prepare("SELECT count(*) AS n FROM jobs").first("n")).toBe(
      0,
    );
    expect(starts).toEqual([]);
  });

  it("rejects older and newer pins before allocation even if dedicated hosting is available", async () => {
    const { e, starts } = await isolatedStaging();
    for (const sharedOnly of [undefined, "1"]) {
      e.env.SHARED_ONLY = sharedOnly;
      for (const version of ["1.41.2", "1.43.0"]) {
        const input = { body: createBody("t-wrong", { version }) };
        const refused = await call(e, TI_CREATE_A, "R4", input, surface);
        expect(refused).toMatchObject({
          code: "invalid_state",
          status: 409,
          details: { reason: "current_release_only", currentVersion: "1.42.0" },
        });
      }
      e.env.REDLINE_TASKS = undefined;
    }
    expect(starts).toEqual([]);
    for (const table of ["jobs", "signups", "staging_fixtures"])
      expect(
        await db.prepare("SELECT count(*) AS n FROM " + table).first("n"),
      ).toBe(0);
  });

  it("refuses an untagged platform and checks the staging origin before reporting a version", async () => {
    const { e, starts } = await isolatedStaging();
    const input = { body: createBody("t-untagged", { version: "1.41.2" }) };
    expect((await call(e, TI_CREATE_A, "R4", input)).code).toBe("forbidden");
    e.env.CF_VERSION_METADATA = { tag: "preview" };
    expect((await call(e, TI_CREATE_A, "R4", input, surface)).code).toBe(
      "release_not_published",
    );
    expect(starts).toEqual([]);
  });

  it("preserves dedicated admission before activation", async () => {
    const { e, starts } = await isolatedStaging();
    e.env.REDLINE_TASKS = undefined;
    e.env.REDLINE_SHARED_INTERACTIVE = undefined;
    const body = createBody("t-older", { version: "1.41.2" });
    const older = await call(e, TI_CREATE_A, "R4", { body }, surface);
    expect(older.status).toBe(202);
    expect(older.body.job.args).toEqual({ version: "1.41.2" });
    const off = await call(
      e,
      TI_CREATE_A,
      "R4",
      { body: createBody("t-off") },
      surface,
    );
    expect(off.status).toBe(202);
    expect(
      await db
        .prepare("SELECT count(*) AS n FROM signups WHERE topology='dedicated'")
        .first("n"),
    ).toBe(2);
    expect(starts).toEqual([]);
  });
});

async function sharedInteractive() {
  const { e } = await isolatedStaging();
  const slug = "t-isolated";
  const created = await call(
    e,
    TI_CREATE_A,
    "R4",
    { body: createBody(slug) },
    surface,
  );
  expect(created.status).toBe(202);
  const { installId: id, id: signup } = created.body.job;
  await activateFixture(id, slug, signup);
  await db.batch([
    db
      .prepare(
        "INSERT INTO shared_workspaces(install_id,sealed) VALUES (?,'test')",
      )
      .bind(id),
    db
      .prepare(
        "UPDATE installs SET topology='shared',inputs_hash=?,rl_ns=-8 WHERE id=?",
      )
      .bind(signup, id),
  ]);
  return { e, id, signup, slug };
}

it("binds shared interactive R26 and sealed R15 to the same live signed creator", async () => {
  const { e, id, signup } = await sharedInteractive();
  const body = { requestId: requestId(), hookKeyOnly: true, recipientKey: KEY };
  const issue = (p: Principal) =>
    call(e, p, "R26", { params: { id }, body }, surface);
  expect((await issue(TI_CREATE_B)).status).toBe(404);
  const accepted = await issue(TI_CREATE_A);
  expect(accepted.status).toBe(202);
  const jobId = accepted.body.job.id;
  const read = async (p: Principal) =>
    call(e, p, "R15", { params: { jobId } }, surface);
  const hold = (value: number) =>
    db
      .prepare("UPDATE staging_fixtures SET operator_hold=? WHERE install_id=?")
      .bind(value, id)
      .run();
  await db
    .prepare(
      "UPDATE jobs SET status='done',sealed='blob',finished_at=3 WHERE id=? AND signup_id=?",
    )
    .bind(jobId, signup)
    .run();
  await hold(1);
  expect((await issue(TI_CREATE_A)).status).toBe(403);
  expect((await read(TI_CREATE_A)).body.sealed).toBeNull();
  await hold(0);
  expect((await read(TI_CREATE_B)).status).toBe(404);
  expect((await read(TI_CREATE_A)).body.sealed).toBe("blob");
  expect((await read(TI_CREATE_A)).body.sealed).toBeNull();
  await db
    .prepare("UPDATE staging_fixtures SET expires_at=1 WHERE install_id=?")
    .bind(id)
    .run();
  await call(e, TI_CREATE_A, "R3", { params: { id } }, surface);
  expect((await issue(TI_CREATE_A)).status).toBe(403);
});

it("stamps the verified interactive signup on signed delete and purge", async () => {
  const { e, id, signup, slug } = await sharedInteractive();
  const owner = tiDelete(KEY_ID_A, id);
  const action = (p: Principal, route: "R9" | "R11") =>
    call(
      e,
      p,
      route,
      { params: { id }, body: { requestId: requestId(), confirmSlug: slug } },
      surface,
    );
  expect((await action(tiDelete(KEY_ID_B, id), "R9")).status).toBe(404);
  const hold = (v: number) =>
    db
      .prepare("UPDATE staging_fixtures SET operator_hold=? WHERE install_id=?")
      .bind(v, id)
      .run();
  await hold(1);
  expect((await action(owner, "R9")).status).toBe(403);
  await hold(0);
  const del = await action(owner, "R9");
  expect(del.status).toBe(202);
  const check = async (jobId: string) =>
    expect(
      await db
        .prepare("SELECT signup_id FROM jobs WHERE id=?")
        .bind(jobId)
        .first(),
    ).toEqual({ signup_id: signup });
  await check(del.body.job.id);
  // Only a running delete can authorize the scheduler's session cut.
  const canCut = () =>
    interactiveCleanupJob(db, id, "delete", null, Date.now());
  expect(await canCut()).toBe(false);
  await db
    .prepare("UPDATE jobs SET status='running' WHERE id=?")
    .bind(del.body.job.id)
    .run();
  expect(await canCut()).toBe(true);
  expect(
    await interactiveCleanupJob(db, id, "delete", del.body.job.id, Date.now()),
  ).toBe(true);
  await hold(1);
  expect(
    await interactiveCleanupJob(db, id, "delete", del.body.job.id, Date.now()),
  ).toBe(false);
  await hold(0);
  await db
    .prepare("UPDATE jobs SET status='done',finished_at=3 WHERE id=?")
    .bind(del.body.job.id)
    .run();
  await db
    .prepare(
      "UPDATE install_lifecycle SET serving_mode='closed',deleted_at=4,purge_at=9999999999999 WHERE install_id=?",
    )
    .bind(id)
    .run();
  expect((await action(tiDelete(KEY_ID_B, id), "R11")).status).toBe(404);
  const purge = await action(owner, "R11");
  expect(purge.status).toBe(202);
  await check(purge.body.job.id);
});

it("still admits signed delete and purge of an active interactive shared fixture after a release change", async () => {
  const { e, id, signup, slug } = await sharedInteractive();
  const newer = {
    ...e,
    env: {
      ...e.env,
      CF_VERSION_METADATA: { tag: "v1.43.0" },
      REDLINE_TASKS: { version: async () => "1.43.0" },
    },
  };
  const owner = tiDelete(KEY_ID_A, id);
  const del = await call(
    newer,
    owner,
    "R9",
    { params: { id }, body: { requestId: requestId(), confirmSlug: slug } },
    surface,
  );
  expect(del.status).toBe(202);
  expect(
    await db
      .prepare("SELECT signup_id FROM jobs WHERE id=?")
      .bind(del.body.job.id)
      .first(),
  ).toEqual({ signup_id: signup });
  await db
    .prepare("UPDATE jobs SET status='done',finished_at=3 WHERE id=?")
    .bind(del.body.job.id)
    .run();
  await db
    .prepare(
      "UPDATE install_lifecycle SET serving_mode='closed',deleted_at=4,purge_at=9999999999999 WHERE install_id=?",
    )
    .bind(id)
    .run();
  const purge = await call(
    newer,
    owner,
    "R11",
    { params: { id }, body: { requestId: requestId(), confirmSlug: slug } },
    surface,
  );
  expect(purge.status).toBe(202);
  expect(
    await db
      .prepare("SELECT signup_id FROM jobs WHERE id=?")
      .bind(purge.body.job.id)
      .first(),
  ).toEqual({ signup_id: signup });
});

describe("isolated staging fresh smoke (rl-n-<attempt>) admission (cloud #990)", () => {
  const freshPrincipal = (attempt = "901-2"): Principal => {
    const [fixtureRun, fixtureAttempt] = attempt.split("-");
    return {
      ...RL,
      actorKey: REDLINE_ACTOR,
      fixtureRun,
      fixtureAttempt,
      label: "redline",
    };
  };
  const freshBody = (slug: string, extra: Record<string, unknown> = {}) => ({
    requestId: requestId(),
    slug,
    ownerEmail: `redline-owner@${STAGING_TEST_DOMAIN}`,
    tier: "team",
    auth: { providers: ["email"], domains: [] },
    testHooks: true,
    ...extra,
  });

  it("admits rl-n-<attempt> as shared on oa-s-redline-app under SHARED_ONLY=1, supports R26/R15 sealed creds, and releases on finish", async () => {
    const { e, starts } = await isolatedStaging();
    e.env.REDLINE_SHARED_RUNS = "1";
    e.env.SHARED_ONLY = "1";
    const principal = freshPrincipal("901-2");
    const slug = "rl-n-901-2";
    const body = freshBody(slug, { version: "1.42.0" });
    const created = await call(e, principal, "R4", { body }, surface);
    expect(created.status).toBe(202);
    const { id: signup, installId: id } = created.body.job;
    expect(starts).toEqual([signup]);
    expect(e.provisionInstall.created).toEqual([]);
    expect(
      await db
        .prepare(
          `SELECT s.version, s.topology, f.purpose, f.role, f.role_state, f.created_by, f.run_id
           FROM signups s JOIN staging_fixtures f ON f.signup_id=s.signup_id AND f.topology=s.topology
           WHERE s.signup_id=?`,
        )
        .bind(signup)
        .first(),
    ).toEqual({
      version: "1.42.0",
      topology: "shared",
      purpose: "run",
      role: null,
      role_state: "disposable",
      created_by: REDLINE_ACTOR,
      run_id: "901-2",
    });

    // Idempotent replay returns the same 202 without starting a second job.
    const replayRes = await call(e, principal, "R4", { body }, surface);
    expect(replayRes.status).toBe(202);
    expect(replayRes.body.job.id).toBe(signup);
    expect(starts).toEqual([signup]);

    // Activate the shared fresh workspace and verify R26 + one-time R15 sealed read.
    await db
      .prepare(
        `INSERT INTO installs (id,slug,app_host,content_host,owner_email,version,rl_ns,inputs_hash,broker_kid,state,created_at,updated_at,vars,topology,test_hooks)
         VALUES (?1,?2,?2||'.open-artifacts-staging.app',?2||'.open-artifacts-staging.page',?3,'1.42.0',-8,?4,'kid','active',1,1,'{}','shared',1)`,
      )
      .bind(id, slug, `redline-owner@${STAGING_TEST_DOMAIN}`, signup)
      .run();
    await db
      .prepare(
        "UPDATE install_lifecycle SET serving_mode='serving' WHERE install_id=?",
      )
      .bind(id)
      .run();
    await db
      .prepare(
        "UPDATE signups SET status='ready',install_id=?1 WHERE signup_id=?2",
      )
      .bind(id, signup)
      .run();
    await db
      .prepare("UPDATE jobs SET status='done',finished_at=2 WHERE id=?")
      .bind(signup)
      .run();

    const r26 = await call(
      e,
      principal,
      "R26",
      {
        params: { id },
        body: {
          requestId: requestId(),
          recipientKey: "A".repeat(43),
        },
      },
      surface,
    );
    expect(r26.status).toBe(202);
    const credJobId = r26.body.job.id as string;
    await db
      .prepare("UPDATE jobs SET sealed='sealed-fresh-creds' WHERE id=?")
      .bind(credJobId)
      .run();
    // Another attempt cannot read the sealed credentials.
    const foreignRead = await call(
      e,
      freshPrincipal("901-3"),
      "R15",
      { params: { jobId: credJobId } },
      surface,
    );
    expect(foreignRead.status).toBe(200);
    expect(foreignRead.body.sealed).toBeNull();
    // Owning attempt reads sealed credentials once.
    const ownRead = await call(
      e,
      principal,
      "R15",
      { params: { jobId: credJobId } },
      surface,
    );
    expect(ownRead.status).toBe(200);
    expect(ownRead.body.sealed).toBe("sealed-fresh-creds");

    // Releasing the run closes the fresh smoke lease so RUN_OWNED expiry can purge it.
    const releaseAt = Date.now() + 10;
    await releaseRun({ env: e.env, principal, surface }, releaseAt);
    expect(
      await db
        .prepare(
          "SELECT lease_id, expires_at FROM staging_fixtures WHERE install_id=?",
        )
        .bind(id)
        .first(),
    ).toEqual({
      lease_id: "released-" + signup,
      expires_at: releaseAt,
    });
  });

  it("refuses wrong version or non-matching fresh smoke policy without falling back to dedicated", async () => {
    const { e, starts } = await isolatedStaging();
    e.env.REDLINE_SHARED_RUNS = "1";
    const principal = freshPrincipal("902-1");
    const wrongVersion = await call(
      e,
      principal,
      "R4",
      { body: freshBody("rl-n-902-1", { version: "1.41.0" }) },
      surface,
    );
    expect(wrongVersion.status).toBe(409);
    expect(wrongVersion.code).toBe("invalid_state");

    const wrongAuth = await call(
      e,
      principal,
      "R4",
      {
        body: freshBody("rl-n-902-1", {
          version: "1.42.0",
          auth: { providers: ["google", "email"], domains: [] },
        }),
      },
      surface,
    );
    expect(wrongAuth.status).toBe(403);
    expect(starts).toEqual([]);
    expect(e.provisionInstall.created).toEqual([]);
  });

  it("refuses mismatched signed attempts and unsigned/non-redline callers in the rl-n-<digits>-<digits> namespace without dedicated fallback, while keeping lettered nightly slugs working when SHARED_ONLY is unset", async () => {
    const { e, starts } = await isolatedStaging();
    e.env.REDLINE_SHARED_RUNS = "1";
    expect(e.env.SHARED_ONLY).toBeUndefined();
    const principal = freshPrincipal("902-1");

    // Signed attempt 902-1 requesting a different numeric fresh slug 903-1 -> 403, zero workflows.
    const mismatched = await call(
      e,
      principal,
      "R4",
      { body: freshBody("rl-n-903-1", { version: "1.42.0" }) },
      surface,
    );
    expect(mismatched.status).toBe(403);

    // Unsigned redline OIDC caller requesting a numeric fresh slug -> 403, zero workflows.
    const unsigned = await call(
      e,
      { ...RL, actorKey: REDLINE_ACTOR, label: "redline" },
      "R4",
      { body: freshBody("rl-n-903-1", { version: "1.42.0" }) },
      surface,
    );
    expect(unsigned.status).toBe(403);

    expect(starts).toEqual([]);
    expect(e.provisionInstall.created).toEqual([]);

    // Non-numeric lettered nightly slugs (e.g. rl-n-p-902-1) remain unaffected when SHARED_ONLY is unset.
    const nightlyProbe = await call(
      e,
      principal,
      "R4",
      { body: freshBody("rl-n-p-902-1", { version: "1.42.0" }) },
      surface,
    );
    expect(nightlyProbe.status).toBe(202);
    expect(e.provisionInstall.created).toHaveLength(1);
    expect(starts).toEqual([]);
  });
});
