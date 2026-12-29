import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertReadOnlySql,
  DISPATCH_NAMESPACES,
  ENV_ZONES,
  evaluateWfpReadiness,
  loadHostedConfig,
  type NamespaceSnapshot,
  PLATFORM_DB_NAMES,
  RETENTION_WINDOW_MS,
  ReadinessError,
  type ReadOnlyDb,
  type Row,
  readOnlyD1,
  readOnlyDispatchNamespace,
  run,
  type TargetEnv,
  verifyPlatformDatabase,
} from "./wfp-retire-readiness.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const MIGRATIONS_DIR = join(ROOT, "apps/platform-db/migrations");
const HOSTED_ACCOUNT_ID = loadHostedConfig("prod").accountId;
const WRONG_ACCT = "b".repeat(32);
const PROD_DB_ID = "11111111-2222-4333-8444-555555555555";
const STAGING_DB_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TOKEN = "secret-cf-token-never-printed";

const T0 = Date.parse("2026-12-20T16:30:32.000Z");
const AFTER_168H = T0 + RETENTION_WINDOW_MS; // 2026-12-27T16:30:32.000Z

/** Creates an in-memory SQLite DB with every real platform-db migration applied. */
function makePlatformDb(): {
  sqlite: DatabaseSync;
  db: ReadOnlyDb;
  queries: string[];
} {
  const sqlite = new DatabaseSync(":memory:");
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const f of files) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  }
  const queries: string[] = [];
  const db: ReadOnlyDb = {
    all: async (sql: string, params?: unknown[]): Promise<Row[]> => {
      assertReadOnlySql(sql);
      queries.push(sql);
      return sqlite
        .prepare(sql)
        .all(...((params ?? []) as SQLInputValue[])) as Row[];
    },
  };
  return { sqlite, db, queries };
}

let rlCounter = 0;

function insertInstall(
  sqlite: DatabaseSync,
  o: {
    id: string;
    slug: string;
    env?: TargetEnv;
    topology?: "dedicated" | "shared";
    state?: "creating" | "active" | "upgrading" | "deleting" | "deleted";
    version?: string;
    testHooks?: 0 | 1;
    ownerEmail?: string;
    inputsHash?: string;
    d1Id?: string | null;
    kvId?: string | null;
    rlNs?: number;
    lease?: string | null;
    leaseUntil?: number | null;
  },
) {
  const topology = o.topology ?? "shared";
  const zones = ENV_ZONES[o.env ?? "staging"];
  const rlNs =
    o.rlNs !== undefined
      ? o.rlNs
      : topology === "shared"
        ? -8 * ++rlCounter
        : 8 * ++rlCounter;
  sqlite
    .prepare(
      `INSERT INTO installs
       (id, slug, app_host, content_host, owner_email, d1_id, kv_id, version, rl_ns,
        test_hooks, inputs_hash, state, created_at, updated_at, topology, lease, lease_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      o.id,
      o.slug,
      `${o.slug}.${zones.app}`,
      `${o.slug}.${zones.content}`,
      o.ownerEmail ?? "owner@example.test",
      o.d1Id ?? null,
      o.kvId ?? null,
      o.version ?? "0.623.0",
      rlNs,
      o.testHooks ?? 0,
      o.inputsHash ?? "hash",
      o.state ?? "active",
      T0 - 10_000,
      T0 - 10_000,
      topology,
      o.lease ?? null,
      o.leaseUntil ?? null,
    );
}

function insertSignup(
  sqlite: DatabaseSync,
  o: {
    signupId: string;
    slug: string;
    installId: string | null;
    jobId?: string;
    source?: "admin" | "self-serve";
    ownerSub?: string | null;
    vars?: Record<string, unknown>;
    version?: string | null;
    testHooks?: 0 | 1;
    sendWelcome?: 0 | 1;
    status?:
      | "pending"
      | "queued"
      | "waiting_cap"
      | "creating"
      | "ready"
      | "failed";
    topology?: "dedicated" | "shared";
  },
) {
  sqlite
    .prepare(
      `INSERT INTO signups
       (signup_id, source, owner_sub, slug, install_id, job_id, vars, version,
        test_hooks, send_welcome, status, topology, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      o.signupId,
      o.source ?? "admin",
      o.ownerSub ?? null,
      o.slug,
      o.installId,
      o.jobId ?? o.signupId,
      JSON.stringify(o.vars ?? { TEST_DOMAIN: "oa-redline-a.fyi" }),
      o.version ?? "0.623.0",
      o.testHooks ?? 1,
      o.sendWelcome ?? 0,
      o.status ?? "ready",
      o.topology ?? "shared",
      T0 - 10_000,
      T0 - 10_000,
    );
}

function insertLifecycle(
  sqlite: DatabaseSync,
  o: {
    installId: string;
    servingMode?: "serving" | "paused" | "closed" | "unmapped";
    suspendedAt?: number | null;
    deletedAt?: number | null;
    purgeAt?: number | null;
    discardedAt?: number | null;
  },
) {
  sqlite
    .prepare(
      `INSERT INTO install_lifecycle
       (install_id, source, serving_mode, suspended_at, deleted_at, purge_at, discarded_at, created_at, updated_at)
       VALUES (?, 'admin', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      o.installId,
      o.servingMode ?? "serving",
      o.suspendedAt ?? null,
      o.deletedAt ?? null,
      o.purgeAt ?? null,
      o.discardedAt ?? null,
      T0 - 10_000,
      T0 - 10_000,
    );
}

function insertSharedWorkspace(
  sqlite: DatabaseSync,
  installId: string,
  o: { sealed?: string; loginChange?: string | null } = {},
) {
  sqlite
    .prepare(
      `INSERT INTO shared_workspaces (install_id, sealed, login_change)
       VALUES (?, ?, ?)`,
    )
    .run(installId, o.sealed ?? "sealed-v1-ciphertext", o.loginChange ?? null);
}

function insertMigrationAudit(
  sqlite: DatabaseSync,
  installId: string,
  at: number,
  jobId = `job_${installId}`,
) {
  sqlite
    .prepare(
      `INSERT INTO hosted_audit (at, actor, install_id, action, detail)
       VALUES (?, ?, ?, 'job.done', ?)`,
    )
    .run(
      at,
      `job:${jobId}`,
      installId,
      JSON.stringify({
        doCopied: 1,
        jobId,
        kind: "migrate_to_shared",
        target: "shared",
      }),
    );
}

function insertJob(
  sqlite: DatabaseSync,
  o: {
    id: string;
    installId: string;
    signupId?: string | null;
    kind?: string;
    workflow?: "provision_install" | "manage_install" | "none";
    actorKind?: "admin" | "token" | "user" | "oidc" | "system";
    actorKey?: string;
    actorLabel?: string;
    requestId?: string;
    status: "queued" | "running" | "done" | "failed";
    args?: Record<string, unknown>;
    finishedAt?: number | null;
  },
) {
  sqlite
    .prepare(
      `INSERT INTO jobs
       (id, kind, workflow, install_id, signup_id, actor_kind, actor_key, actor_label,
        request_id, body_hash, args, status, created_at, finished_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'bh', ?, ?, ?, ?, ?)`,
    )
    .run(
      o.id,
      o.kind ?? "update",
      o.workflow ?? "manage_install",
      o.installId,
      o.signupId ?? null,
      o.actorKind ?? "admin",
      o.actorKey ?? "admin:a@example.test",
      o.actorLabel ?? "a@example.test",
      o.requestId ?? `req_${o.id}`,
      JSON.stringify(o.args ?? {}),
      o.status,
      T0 - 5_000,
      o.finishedAt ?? null,
      o.finishedAt ?? T0 - 5_000,
    );
}

const STAGING_SUCCESSOR_ROLES = [
  {
    role: "rl-busa",
    id: "isharedbusa1",
    signupId: "01J0000000000000000000BUSA",
    slug: "rl-busa-g2",
    generation: 2,
    testDomain: "oa-redline-a.fyi",
  },
  {
    role: "rl-busb",
    id: "isharedbusb1",
    signupId: "01J0000000000000000000BUSB",
    slug: "rl-busb-g2",
    generation: 2,
    testDomain: "oa-redline-a.fyi",
  },
  {
    role: "rl-agents",
    id: "isharedagnt1",
    signupId: "01J0000000000000000000AGNT",
    slug: "rl-agents-g2",
    generation: 2,
    testDomain: "oa-redline-a.fyi",
  },
] as const;

function seedProvenStagingSuccessors(
  sqlite: DatabaseSync,
  version = "0.623.0",
) {
  // Active staging canary with test_hooks = 0 (scheduler STAGING_DB).
  insertInstall(sqlite, {
    id: "icanary00001",
    slug: "canary",
    env: "staging",
    topology: "shared",
    state: "active",
    version,
    testHooks: 0,
  });
  // Platform verification + combined rehearsal marker (scheduler VERIFIED + ENABLED).
  // Deliberately omits staging_fixture_expiry_enabled:v1 and any active suite lease.
  sqlite
    .prepare(
      `INSERT INTO platform_state (key, value, updated_at)
       VALUES (?, ?, ?)`,
    )
    .run(`platform_verified:${version}`, T0, T0);
  sqlite
    .prepare(
      `INSERT INTO platform_state (key, value, updated_at)
       VALUES ('staging_fixtures_rehearsed:v1', ?, ?)`,
    )
    .run(T0, T0);

  const bindings: Record<string, unknown> = {};
  for (const r of STAGING_SUCCESSOR_ROLES) {
    insertInstall(sqlite, {
      id: r.id,
      slug: r.slug,
      env: "staging",
      topology: "shared",
      state: "active",
      version,
      testHooks: 1,
      ownerEmail: "redline-owner@oa-redline-a.fyi",
      inputsHash: r.signupId,
    });
    insertLifecycle(sqlite, {
      installId: r.id,
      servingMode: "serving",
    });
    insertSharedWorkspace(sqlite, r.id);
    insertSignup(sqlite, {
      signupId: r.signupId,
      slug: r.slug,
      installId: r.id,
      version,
      testHooks: 1,
      sendWelcome: 0,
      status: "ready",
      topology: "shared",
    });
    insertJob(sqlite, {
      id: r.signupId,
      installId: r.id,
      signupId: r.signupId,
      kind: "create",
      workflow: "provision_install",
      actorKind: "oidc",
      actorKey: "oidc:1444667242",
      actorLabel: "open-artifacts-ai/open-artifacts-cloud",
      requestId: `create-${r.signupId}`,
      status: "done",
      finishedAt: T0 - 9_000,
    });
    sqlite
      .prepare(
        `INSERT INTO staging_fixtures
         (environment, install_id, signup_id, slug, created_by, provenance, purpose,
          topology, role_state, role, run_id, generation, lease_id, expires_at,
          created_at, updated_at, operator_hold, migration_held, retire_at,
          verified_version, verified_at, repair, expiry_started_at, expiry_verified_at)
         VALUES ('staging', ?, ?, ?, 'oidc:1444667242', 'create', 'redline',
                 'shared', 'retained', ?, NULL, ?, 'bootstrap-g2', ?,
                 ?, ?, 0, 0, NULL, ?, ?, NULL, NULL, NULL)`,
      )
      .run(
        r.id,
        r.signupId,
        r.slug,
        r.role,
        r.generation,
        T0,
        T0 - 10_000,
        T0,
        version,
        T0,
      );
    bindings[r.role] = {
      installId: r.id,
      generation: r.generation,
      slug: r.slug,
      topology: "shared",
      testDomain: r.testDomain,
    };
  }
  sqlite
    .prepare(
      `INSERT INTO staging_fixture_sets
       (environment, target, published_target, revision, bindings, updated_at)
       VALUES ('staging', ?, ?, 4, ?, ?)`,
    )
    .run(version, version, JSON.stringify(bindings), T0);
}

const emptyNs = (
  snap: NamespaceSnapshot = { scriptCount: 0, listedScripts: [] },
) => ({
  read: async () => snap,
});

describe("assertReadOnlySql & readOnlyD1", () => {
  it("accepts SELECT and WITH queries and rejects all mutating or multi-statement SQL", async () => {
    expect(() => assertReadOnlySql("SELECT 1")).not.toThrow();
    expect(() =>
      assertReadOnlySql(
        "-- comment\nWITH x AS (SELECT 'DELETE FROM installs') SELECT * FROM x;",
      ),
    ).not.toThrow();

    const rejected = [
      "",
      "   ",
      "DELETE FROM installs",
      "UPDATE installs SET state='deleted'",
      "INSERT INTO hosted_audit VALUES (1,2,3,4,5)",
      "DROP TABLE installs",
      "PRAGMA writable_schema = ON",
      "SELECT 1; DELETE FROM installs",
      "WITH x AS (SELECT 1) DELETE FROM installs",
    ];
    for (const sql of rejected) {
      expect(() => assertReadOnlySql(sql), sql).toThrow(ReadinessError);
    }

    let fetchCalls = 0;
    const client = readOnlyD1({
      token: TOKEN,
      accountId: HOSTED_ACCOUNT_ID,
      databaseId: PROD_DB_ID,
      fetch: async () => {
        fetchCalls++;
        return Response.json({
          success: true,
          result: [{ success: true, results: [] }],
        });
      },
    });
    await expect(client.all("DELETE FROM installs")).rejects.toThrow(
      ReadinessError,
    );
    expect(fetchCalls).toBe(0);
  });

  it("enforces HTTP 2xx, exactly one successful statement, and an actual results array while accepting valid zero-row SELECTs", async () => {
    const okClient = readOnlyD1({
      token: TOKEN,
      accountId: HOSTED_ACCOUNT_ID,
      databaseId: PROD_DB_ID,
      fetch: async () =>
        Response.json({
          success: true,
          result: [{ success: true, results: [] }],
        }),
    });
    expect(await okClient.all("SELECT 1 WHERE 0")).toEqual([]);

    const badReplies: Array<{ label: string; response: () => Response }> = [
      {
        label: "empty result array",
        response: () => Response.json({ success: true, result: [] }),
      },
      {
        label: "missing results array on statement",
        response: () =>
          Response.json({ success: true, result: [{ success: true }] }),
      },
      {
        label: "HTTP 503 with success-shaped body",
        response: () =>
          Response.json(
            { success: true, result: [{ success: true, results: [] }] },
            { status: 503 },
          ),
      },
      {
        label: "missing statement success=true",
        response: () =>
          Response.json({ success: true, result: [{ results: [] }] }),
      },
      {
        label: "multiple statement results",
        response: () =>
          Response.json({
            success: true,
            result: [
              { success: true, results: [] },
              { success: true, results: [] },
            ],
          }),
      },
    ];

    for (const tc of badReplies) {
      const client = readOnlyD1({
        token: TOKEN,
        accountId: HOSTED_ACCOUNT_ID,
        databaseId: PROD_DB_ID,
        fetch: async () => tc.response(),
      });
      await expect(client.all("SELECT 1"), tc.label).rejects.toThrow(
        ReadinessError,
      );
    }
  });
});

describe("evaluateWfpReadiness", () => {
  it("returns ready: true on staging when all prerequisites pass (including real successor evidence and migrated installs at >= 168h)", async () => {
    const { sqlite, db, queries } = makePlatformDb();
    seedProvenStagingSuccessors(sqlite);
    // Native shared install (negative rl_ns, no d1_id/kv_id) needs no migration audit.
    insertInstall(sqlite, {
      id: "inativeshrd1",
      slug: "native-shared",
      env: "staging",
      topology: "shared",
    });
    // Migrated shared install with retained d1_id, completed at T0 -> eligible at exact AFTER_168H.
    insertInstall(sqlite, {
      id: "imigrated001",
      slug: "finqore",
      env: "staging",
      topology: "shared",
      d1Id: "d1-old-finqore",
      rlNs: 10000,
    });
    insertMigrationAudit(sqlite, "imigrated001", T0, "job_finqore");
    insertJob(sqlite, {
      id: "job_finqore",
      installId: "imigrated001",
      status: "done",
      args: { action: "migrate_to_shared" },
      finishedAt: T0,
    });
    // Deleted dedicated install and expired lease do not block.
    insertInstall(sqlite, {
      id: "ideletedded1",
      slug: "old-deleted",
      env: "staging",
      topology: "dedicated",
      state: "deleted",
      lease: "old-lease",
      leaseUntil: AFTER_168H - 1,
    });
    // Retired staging fixture row does not block.
    sqlite
      .prepare(
        `INSERT INTO staging_fixtures
         (environment, install_id, signup_id, slug, created_by, provenance, purpose,
          topology, role_state, run_id, generation, lease_id, expires_at, created_at,
          updated_at, expiry_verified_at)
         VALUES ('staging', 'iretired0001', 'sg_ret1', 't-retired', 'oidc:test', 'create',
                 'interactive', 'shared', 'retired', 'run-1', 1, 'lease-1', ?, ?, ?, ?)`,
      )
      .run(AFTER_168H + 60_000, T0, T0, T0);

    const report = await evaluateWfpReadiness({
      env: "staging",
      db,
      namespaceReader: emptyNs(),
      now: AFTER_168H,
    });

    expect(report.ready).toBe(true);
    expect(report.blockers).toEqual([]);
    expect(report.retentionPending).toEqual([]);
    expect(report.stagingSuccessors).toEqual({
      checked: true,
      ok: true,
      target: "0.623.0",
      publishedTarget: "0.623.0",
      targetVerified: true,
      canaryActive: true,
      rehearsed: true,
      revision: 4,
      requiredRoles: ["rl-agents", "rl-busa", "rl-busb"],
      missingOrUnprovenRoles: [],
      dedicatedBoundRoles: [],
      invalidBoundRoles: [],
      duplicateInstallIds: [],
    });
    expect(report.counts).toEqual({
      dedicatedTotal: 0,
      dedicatedNonFixture: 0,
      dedicatedRetainedOrUntrackedFixtures: 0,
      dedicatedDisposableFixtures: 0,
      openJobs: 0,
      activeInstallLeases: 0,
      unexpiredFixtureLeases: 0,
      unexpiredFixtureLeaseRows: 0,
      retainedDedicatedResources: 1,
      retentionPending: 0,
      namespaceScriptCount: 0,
      namespaceListedScripts: 0,
    });
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) expect(() => assertReadOnlySql(q)).not.toThrow();
  });

  it("returns ready: true on prod without requiring staging_fixture_sets", async () => {
    const { sqlite, db } = makePlatformDb();
    insertInstall(sqlite, {
      id: "iprodshared1",
      slug: "hq",
      env: "prod",
      topology: "shared",
      d1Id: "d1-old-hq",
      rlNs: 20000,
    });
    insertMigrationAudit(sqlite, "iprodshared1", T0);

    const report = await evaluateWfpReadiness({
      env: "prod",
      db,
      namespaceReader: emptyNs(),
      now: AFTER_168H,
    });

    expect(report.ready).toBe(true);
    expect(report.namespace).toBe(DISPATCH_NAMESPACES.prod);
    expect(report.stagingSuccessors.checked).toBe(false);
    expect(report.stagingSuccessors.ok).toBe(true);
  });

  describe("staging successor invariants (one broken invariant per negative test)", () => {
    const runBroken = async (mutate: (sqlite: DatabaseSync) => void) => {
      const { sqlite, db } = makePlatformDb();
      seedProvenStagingSuccessors(sqlite);
      mutate(sqlite);
      return evaluateWfpReadiness({
        env: "staging",
        db,
        namespaceReader: emptyNs(),
        now: AFTER_168H,
      });
    };

    it("blocks when target advances past published_target", async () => {
      const report = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE staging_fixture_sets SET target = '0.624.0' WHERE environment = 'staging'",
          )
          .run();
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.target).toBe("0.624.0");
      expect(report.stagingSuccessors.publishedTarget).toBe("0.623.0");
      expect(report.blockers.join("\n")).toContain(
        "target (0.624.0) !== published_target (0.623.0)",
      );
    });

    it("blocks when platform_verified:<published_target> is missing or not positive", async () => {
      const missing = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "DELETE FROM platform_state WHERE key = 'platform_verified:0.623.0'",
          )
          .run();
      });
      expect(missing.ready).toBe(false);
      expect(missing.stagingSuccessors.ok).toBe(false);
      expect(missing.stagingSuccessors.targetVerified).toBe(false);

      const zero = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE platform_state SET value = 0 WHERE key = 'platform_verified:0.623.0'",
          )
          .run();
      });
      expect(zero.ready).toBe(false);
      expect(zero.stagingSuccessors.ok).toBe(false);
      expect(zero.stagingSuccessors.targetVerified).toBe(false);
    });

    it("blocks when a bound role install is deleting", async () => {
      const report = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE installs SET state = 'deleting' WHERE id = 'isharedagnt1'",
          )
          .run();
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-agents",
      ]);
    });

    it("blocks when a bound role install has test_hooks = 0", async () => {
      const report = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE installs SET test_hooks = 0 WHERE id = 'isharedagnt1'",
          )
          .run();
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-agents",
      ]);
    });

    it("blocks when all roles are bound to a single installId", async () => {
      const report = await runBroken((sqlite) => {
        const dupBindings = {
          "rl-busa": {
            installId: "isharedbusa1",
            generation: 2,
            slug: "rl-busa-g2",
            topology: "shared",
            testDomain: "oa-redline-a.fyi",
          },
          "rl-busb": {
            installId: "isharedbusa1",
            generation: 2,
            slug: "rl-busb-g2",
            topology: "shared",
            testDomain: "oa-redline-a.fyi",
          },
          "rl-agents": {
            installId: "isharedbusa1",
            generation: 2,
            slug: "rl-agents-g2",
            topology: "shared",
            testDomain: "oa-redline-a.fyi",
          },
        };
        sqlite
          .prepare(
            "UPDATE staging_fixture_sets SET bindings = ? WHERE environment = 'staging'",
          )
          .run(JSON.stringify(dupBindings));
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.duplicateInstallIds).toEqual([
        "isharedbusa1",
      ]);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-agents",
        "rl-busa",
        "rl-busb",
      ]);
    });

    it("blocks when binding generation or slug disagrees with registry", async () => {
      const report = await runBroken((sqlite) => {
        const row = sqlite
          .prepare(
            "SELECT bindings FROM staging_fixture_sets WHERE environment = 'staging'",
          )
          .get() as { bindings: string };
        const bindings = JSON.parse(row.bindings) as Record<
          string,
          Record<string, unknown>
        >;
        bindings["rl-busb"].generation = 3;
        bindings["rl-busb"].slug = "rl-busb-g3";
        sqlite
          .prepare(
            "UPDATE staging_fixture_sets SET bindings = ? WHERE environment = 'staging'",
          )
          .run(JSON.stringify(bindings));
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busb",
      ]);
    });

    it("blocks when a bound role is missing its staging_fixtures row", async () => {
      const report = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "DELETE FROM staging_fixtures WHERE install_id = 'isharedbusa1'",
          )
          .run();
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busa",
      ]);
    });

    it("blocks when a bound role is missing its shared_workspaces row", async () => {
      const report = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "DELETE FROM shared_workspaces WHERE install_id = 'isharedbusb1'",
          )
          .run();
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busb",
      ]);
    });

    it("blocks when a bound role install_lifecycle has serving_mode='closed'", async () => {
      const report = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE install_lifecycle SET serving_mode = 'closed' WHERE install_id = 'isharedagnt1'",
          )
          .run();
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-agents",
      ]);
    });

    it("blocks when a bound role has operator_hold = 1", async () => {
      const report = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE staging_fixtures SET operator_hold = 1 WHERE install_id = 'isharedbusa1'",
          )
          .run();
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busa",
      ]);
    });

    it("blocks when a bound role has migration_held = 1", async () => {
      const report = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE staging_fixtures SET migration_held = 1 WHERE install_id = 'isharedbusb1'",
          )
          .run();
      });
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busb",
      ]);
    });

    it("blocks when a bound role has retire_at or expiry_started_at set", async () => {
      const retiring = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE staging_fixtures SET retire_at = ? WHERE install_id = 'isharedbusa1'",
          )
          .run(AFTER_168H);
      });
      expect(retiring.ready).toBe(false);
      expect(retiring.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busa",
      ]);

      const expiring = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE staging_fixtures SET expiry_started_at = ? WHERE install_id = 'isharedbusb1'",
          )
          .run(AFTER_168H);
      });
      expect(expiring.ready).toBe(false);
      expect(expiring.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busb",
      ]);
    });

    it("blocks when verified_version or installs.version lags behind published_target", async () => {
      const staleVerified = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE staging_fixtures SET verified_version = '0.622.0' WHERE install_id = 'isharedbusa1'",
          )
          .run();
      });
      expect(staleVerified.ready).toBe(false);
      expect(staleVerified.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busa",
      ]);

      const staleInstall = await runBroken((sqlite) => {
        sqlite
          .prepare(
            "UPDATE installs SET version = '0.622.0' WHERE id = 'isharedagnt1'",
          )
          .run();
      });
      expect(staleInstall.ready).toBe(false);
      expect(staleInstall.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-agents",
      ]);
    });
  });

  describe("scheduler retainedAccess + checkSet parity", () => {
    const loadSchedulerHelpers = async () => {
      const credsUrl = new URL(
        "../../apps/scheduler/src/provapi/fixture-credentials.ts",
        import.meta.url,
      ).href;
      const registryUrl = new URL(
        "../../apps/scheduler/src/provapi/fixture-registry.ts",
        import.meta.url,
      ).href;
      const { retainedAccess } = (await import(credsUrl)) as {
        retainedAccess: (revoke: string) => string;
      };
      const { checkSet } = (await import(registryUrl)) as {
        checkSet: (text: string, required?: Set<string>) => unknown;
      };
      return { retainedAccess, checkSet };
    };

    const runParity = async (mutate?: (sqlite: DatabaseSync) => void) => {
      const { retainedAccess, checkSet } = await loadSchedulerHelpers();
      const { sqlite, db } = makePlatformDb();
      seedProvenStagingSuccessors(sqlite);
      mutate?.(sqlite);

      const schedulerRoles = (
        sqlite
          .prepare(`SELECT f.role FROM ${retainedAccess("0")} ORDER BY f.role`)
          .all() as Array<{ role: string }>
      ).map((r) => r.role);

      const setRow = sqlite
        .prepare(
          "SELECT bindings FROM staging_fixture_sets WHERE environment = 'staging'",
        )
        .get() as { bindings: string } | undefined;
      let checkSetOk = false;
      if (setRow) {
        try {
          checkSet(setRow.bindings, new Set());
          checkSetOk = true;
        } catch {
          checkSetOk = false;
        }
      }

      const report = await evaluateWfpReadiness({
        env: "staging",
        db,
        namespaceReader: emptyNs(),
        now: AFTER_168H,
      });
      return { sqlite, schedulerRoles, checkSetOk, report };
    };

    it("1. positive working 3-role seed passes scheduler retainedAccess, checkSet, and readiness without active lease or expiry switch", async () => {
      const { sqlite, schedulerRoles, checkSetOk, report } = await runParity();

      const leaseCount = (
        sqlite
          .prepare("SELECT count(*) AS n FROM staging_fixture_leases")
          .get() as { n: number }
      ).n;
      const expirySwitch = sqlite
        .prepare(
          "SELECT value FROM platform_state WHERE key = 'staging_fixture_expiry_enabled:v1'",
        )
        .get();
      expect(leaseCount).toBe(0);
      expect(expirySwitch).toBeUndefined();

      expect(schedulerRoles).toEqual(["rl-agents", "rl-busa", "rl-busb"]);
      expect(checkSetOk).toBe(true);
      expect(report.ready).toBe(true);
      expect(report.stagingSuccessors.ok).toBe(true);
    });

    it("2. removing ONLY canary drops scheduler to 0 roles and readiness to false", async () => {
      const { schedulerRoles, checkSetOk, report } = await runParity(
        (sqlite) => {
          sqlite.prepare("DELETE FROM installs WHERE slug = 'canary'").run();
        },
      );
      expect(schedulerRoles).toEqual([]);
      expect(checkSetOk).toBe(true);
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.canaryActive).toBe(false);
    });

    it("3. removing ONLY rehearsal marker drops scheduler to 0 roles and readiness to false", async () => {
      const { schedulerRoles, checkSetOk, report } = await runParity(
        (sqlite) => {
          sqlite
            .prepare(
              "DELETE FROM platform_state WHERE key = 'staging_fixtures_rehearsed:v1'",
            )
            .run();
        },
      );
      expect(schedulerRoles).toEqual([]);
      expect(checkSetOk).toBe(true);
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.rehearsed).toBe(false);
    });

    it("4. changing ONLY rl-agents signup send_welcome to 1 drops scheduler to 2 roles and readiness to false", async () => {
      const { schedulerRoles, checkSetOk, report } = await runParity(
        (sqlite) => {
          sqlite
            .prepare(
              "UPDATE signups SET send_welcome = 1 WHERE install_id = 'isharedagnt1'",
            )
            .run();
        },
      );
      expect(schedulerRoles).toEqual(["rl-busa", "rl-busb"]);
      expect(checkSetOk).toBe(true);
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-agents",
      ]);
    });

    it("5. failing ONLY rl-busa create job drops scheduler to 2 roles and readiness to false", async () => {
      const { schedulerRoles, checkSetOk, report } = await runParity(
        (sqlite) => {
          sqlite
            .prepare(
              "UPDATE jobs SET status = 'failed' WHERE id = '01J0000000000000000000BUSA'",
            )
            .run();
        },
      );
      expect(schedulerRoles).toEqual(["rl-agents", "rl-busb"]);
      expect(checkSetOk).toBe(true);
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busa",
      ]);
    });

    it("6. removing ONLY rl-busb signup drops scheduler to 2 roles and readiness to false", async () => {
      const { schedulerRoles, checkSetOk, report } = await runParity(
        (sqlite) => {
          sqlite
            .prepare(
              "DELETE FROM signups WHERE signup_id = '01J0000000000000000000BUSB'",
            )
            .run();
        },
      );
      expect(schedulerRoles).toEqual(["rl-agents", "rl-busa"]);
      expect(checkSetOk).toBe(true);
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busb",
      ]);
    });

    it("7. adding an unknown key with topology='shared' to bindings fails checkSet and readiness", async () => {
      const { schedulerRoles, checkSetOk, report } = await runParity(
        (sqlite) => {
          const row = sqlite
            .prepare(
              "SELECT bindings FROM staging_fixture_sets WHERE environment = 'staging'",
            )
            .get() as { bindings: string };
          const bindings = JSON.parse(row.bindings) as Record<string, unknown>;
          bindings["rl-unknown"] = {
            installId: "iunknown0001",
            generation: 1,
            slug: "rl-unknown",
            topology: "shared",
            testDomain: "oa-redline-a.fyi",
          };
          sqlite
            .prepare(
              "UPDATE staging_fixture_sets SET bindings = ? WHERE environment = 'staging'",
            )
            .run(JSON.stringify(bindings));
        },
      );
      expect(schedulerRoles).toEqual(["rl-agents", "rl-busa", "rl-busb"]);
      expect(checkSetOk).toBe(false);
      expect(report.ready).toBe(false);
      expect(report.stagingSuccessors.ok).toBe(false);
      expect(report.stagingSuccessors.invalidBoundRoles).toEqual([
        "rl-unknown",
      ]);
    });

    it("also rejects platform principal installId on an extra known role and owner_email/inputs_hash drift", async () => {
      const principal = await runParity((sqlite) => {
        const row = sqlite
          .prepare(
            "SELECT bindings FROM staging_fixture_sets WHERE environment = 'staging'",
          )
          .get() as { bindings: string };
        const bindings = JSON.parse(row.bindings) as Record<string, unknown>;
        bindings["rl-a"] = {
          installId: "i000000admin",
          generation: 1,
          slug: "rl-a",
          topology: "shared",
          testDomain: "guests.oa-redline-a.fyi",
        };
        sqlite
          .prepare(
            "UPDATE staging_fixture_sets SET bindings = ? WHERE environment = 'staging'",
          )
          .run(JSON.stringify(bindings));
      });
      expect(principal.checkSetOk).toBe(false);
      expect(principal.report.ready).toBe(false);
      expect(principal.report.stagingSuccessors.invalidBoundRoles).toEqual([
        "rl-a",
      ]);

      const badOwner = await runParity((sqlite) => {
        sqlite
          .prepare(
            "UPDATE installs SET owner_email = 'other@example.test' WHERE id = 'isharedbusa1'",
          )
          .run();
      });
      expect(badOwner.schedulerRoles).toEqual(["rl-agents", "rl-busb"]);
      expect(badOwner.report.ready).toBe(false);
      expect(badOwner.report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busa",
      ]);

      const badHash = await runParity((sqlite) => {
        sqlite
          .prepare(
            "UPDATE installs SET inputs_hash = 'wrong-hash' WHERE id = 'isharedbusb1'",
          )
          .run();
      });
      expect(badHash.schedulerRoles).toEqual(["rl-agents", "rl-busa"]);
      expect(badHash.report.ready).toBe(false);
      expect(badHash.report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
        "rl-busb",
      ]);
    });
  });

  it("blocks at 167h59m59s and 1ms short of 168h, naming exact install & eligibleAt, and passes at exact 168h00m00s", async () => {
    const { sqlite, db } = makePlatformDb();
    seedProvenStagingSuccessors(sqlite);
    insertInstall(sqlite, {
      id: "imigwindow01",
      slug: "leo-1click",
      env: "staging",
      topology: "shared",
      d1Id: "d1-leo-1click",
      rlNs: 10008,
    });
    insertMigrationAudit(sqlite, "imigwindow01", T0, "job_leo");
    insertJob(sqlite, {
      id: "job_leo",
      installId: "imigwindow01",
      status: "done",
      args: { action: "migrate_to_shared" },
      finishedAt: T0,
    });

    // 167h59m59s (1 second short)
    const oneSecShort = await evaluateWfpReadiness({
      env: "staging",
      db,
      namespaceReader: emptyNs(),
      now: AFTER_168H - 1_000,
    });
    expect(oneSecShort.ready).toBe(false);
    expect(oneSecShort.counts.retentionPending).toBe(1);
    expect(oneSecShort.retentionPending).toEqual([
      {
        installId: "imigwindow01",
        slug: "leo-1click",
        state: "active",
        reason: "retention_window_active",
        completedAt: T0,
        completedAtIso: "2026-12-20T16:30:32.000Z",
        eligibleAt: AFTER_168H,
        eligibleAtIso: "2026-12-27T16:30:32.000Z",
        remainingMs: 1_000,
        retainedResources: { d1Id: true, kvId: false, rlNs: true },
      },
    ]);
    expect(oneSecShort.blockers.join("\n")).toContain("leo-1click");
    expect(oneSecShort.blockers.join("\n")).toContain("imigwindow01");
    expect(oneSecShort.blockers.join("\n")).toContain(
      "2026-12-27T16:30:32.000Z",
    );

    // 1ms short of 168h
    const oneMsShort = await evaluateWfpReadiness({
      env: "staging",
      db,
      namespaceReader: emptyNs(),
      now: AFTER_168H - 1,
    });
    expect(oneMsShort.ready).toBe(false);
    expect(oneMsShort.retentionPending[0]?.remainingMs).toBe(1);

    // Exact 168h00m00s -> passes!
    const exact168h = await evaluateWfpReadiness({
      env: "staging",
      db,
      namespaceReader: emptyNs(),
      now: AFTER_168H,
    });
    expect(exact168h.ready).toBe(true);
    expect(exact168h.retentionPending).toEqual([]);
  });

  it("blocks when a migrated shared install with retained dedicated resources lacks a hosted_audit migration timestamp", async () => {
    const { sqlite, db } = makePlatformDb();
    insertInstall(sqlite, {
      id: "imissingaud1",
      slug: "orphan-mig",
      env: "prod",
      topology: "shared",
      d1Id: "d1-orphan",
      kvId: "kv-orphan",
      rlNs: 10016,
    });
    // Even if a jobs row exists, missing hosted_audit job.done fails closed.
    insertJob(sqlite, {
      id: "job_orphan",
      installId: "imissingaud1",
      status: "done",
      args: { action: "migrate_to_shared" },
      finishedAt: T0,
    });

    const report = await evaluateWfpReadiness({
      env: "prod",
      db,
      namespaceReader: emptyNs(),
      now: AFTER_168H + 86_400_000,
    });

    expect(report.ready).toBe(false);
    expect(report.counts.retainedDedicatedResources).toBe(1);
    expect(report.counts.retentionPending).toBe(1);
    expect(report.retentionPending).toEqual([
      {
        installId: "imissingaud1",
        slug: "orphan-mig",
        state: "active",
        reason: "missing_migration_audit",
        completedAt: null,
        completedAtIso: null,
        eligibleAt: null,
        eligibleAtIso: null,
        remainingMs: null,
        retainedResources: { d1Id: true, kvId: true, rlNs: true },
      },
    ]);
    expect(report.blockers[0]).toContain("missing hosted_audit");
  });

  it("classifies registered dedicated rl-n-* disposable fixtures from the registry while keeping untracked roles conservative", async () => {
    const { sqlite, db } = makePlatformDb();
    seedProvenStagingSuccessors(sqlite);

    // Registered dedicated rl-n-a-500-1 with role_state='disposable', purpose='run' -> disposable.
    insertInstall(sqlite, {
      id: "idedrln50001",
      slug: "rl-n-a-500-1",
      env: "staging",
      topology: "dedicated",
      testHooks: 1,
    });
    sqlite
      .prepare(
        `INSERT INTO staging_fixtures
         (environment, install_id, signup_id, slug, created_by, provenance, purpose,
          topology, role_state, role, run_id, generation, lease_id, expires_at, created_at, updated_at)
         VALUES ('staging', 'idedrln50001', 'sg_rln5001', 'rl-n-a-500-1', 'oidc:1444667242', 'create',
                 'run', 'dedicated', 'disposable', NULL, '500-1', 1, 'released-sg_rln5001', ?, ?, ?)`,
      )
      .run(T0, T0, T0);

    const onlyDisposable = await evaluateWfpReadiness({
      env: "staging",
      db,
      namespaceReader: emptyNs(),
      now: AFTER_168H,
    });
    expect(onlyDisposable.ready).toBe(false);
    expect(onlyDisposable.counts.dedicatedTotal).toBe(1);
    expect(onlyDisposable.counts.dedicatedDisposableFixtures).toBe(1);
    expect(onlyDisposable.counts.dedicatedRetainedOrUntrackedFixtures).toBe(0);

    // Adding an untracked dedicated rl-a stays conservative (retainedOrUntrackedFixtures: 1).
    insertInstall(sqlite, {
      id: "idedrlauntr1",
      slug: "rl-a",
      env: "staging",
      topology: "dedicated",
      testHooks: 1,
    });

    const withUntracked = await evaluateWfpReadiness({
      env: "staging",
      db,
      namespaceReader: emptyNs(),
      now: AFTER_168H,
    });
    expect(withUntracked.ready).toBe(false);
    expect(withUntracked.counts.dedicatedTotal).toBe(2);
    expect(withUntracked.counts.dedicatedDisposableFixtures).toBe(1);
    expect(withUntracked.counts.dedicatedRetainedOrUntrackedFixtures).toBe(1);
  });

  it("blocks on dedicated installs (ordinary, retained/untracked, disposable), open jobs, leases, missing staging successors, and non-empty namespace", async () => {
    const { sqlite, db } = makePlatformDb();

    // 1. Dedicated installs: 1 non-fixture, 2 retained/untracked fixtures (rl-a + untracked), 1 disposable fixture.
    insertInstall(sqlite, {
      id: "idedord00001",
      slug: "legacy-team",
      env: "staging",
      topology: "dedicated",
      testHooks: 0,
      lease: "job:lease1",
      leaseUntil: AFTER_168H + 60_000,
    });
    insertInstall(sqlite, {
      id: "idedrla00001",
      slug: "rl-a",
      env: "staging",
      topology: "dedicated",
      testHooks: 1,
    });
    insertInstall(sqlite, {
      id: "ideduntrk001",
      slug: "t-untracked",
      env: "staging",
      topology: "dedicated",
      testHooks: 1,
    });
    insertInstall(sqlite, {
      id: "ideddisp0001",
      slug: "t-disposable",
      env: "staging",
      topology: "dedicated",
      testHooks: 1,
    });
    sqlite
      .prepare(
        `INSERT INTO staging_fixtures
         (environment, install_id, signup_id, slug, created_by, provenance, purpose,
          topology, role_state, run_id, generation, lease_id, expires_at, created_at, updated_at)
         VALUES ('staging', 'ideddisp0001', 'sg_disp1', 't-disposable', 'oidc:test', 'create',
                 'interactive', 'dedicated', 'disposable', 'run-2', 1, 'lease-disp-1', ?, ?, ?)`,
      )
      .run(AFTER_168H + 120_000, T0, T0);

    // 2. Unexpired row in staging_fixture_leases.
    sqlite
      .prepare(
        `INSERT INTO staging_fixture_leases
         (lease_id, install_id, generation, run_id, purpose, created_at, expires_at, released_at)
         VALUES ('suite-run-2', 'ideddisp0001', 1, 'run-2', 'nightly', ?, ?, NULL)`,
      )
      .run(T0, AFTER_168H + 120_000);

    // 3. Open job.
    insertJob(sqlite, {
      id: "job_open_1",
      installId: "idedord00001",
      kind: "upgrade",
      status: "running",
    });

    // 4. Staging fixture set with dedicated binding and missing rl-agents.
    sqlite
      .prepare(
        `INSERT INTO staging_fixture_sets
         (environment, target, published_target, revision, bindings, updated_at)
         VALUES ('staging', '0.623.0', '0.623.0', 2, ?, ?)`,
      )
      .run(
        JSON.stringify({
          "rl-a": {
            installId: "idedrla00001",
            generation: 1,
            slug: "rl-a",
            topology: "dedicated",
            testDomain: "guests.oa-redline-a.fyi",
          },
          "rl-busa": {
            installId: "idedrla00001",
            generation: 1,
            slug: "rl-busa",
            topology: "dedicated",
            testDomain: "guests.oa-redline-a.fyi",
          },
        }),
        T0,
      );

    // 5. Non-empty Cloudflare dispatch namespace.
    const report = await evaluateWfpReadiness({
      env: "staging",
      db,
      namespaceReader: emptyNs({
        scriptCount: 3,
        listedScripts: ["oa-s-idedord00001", "oa-s-idedrla00001"],
      }),
      now: AFTER_168H,
    });

    expect(report.ready).toBe(false);
    expect(report.counts).toEqual({
      dedicatedTotal: 4,
      dedicatedNonFixture: 1,
      dedicatedRetainedOrUntrackedFixtures: 2,
      dedicatedDisposableFixtures: 1,
      openJobs: 1,
      activeInstallLeases: 1,
      unexpiredFixtureLeases: 1,
      unexpiredFixtureLeaseRows: 1,
      retainedDedicatedResources: 0,
      retentionPending: 0,
      namespaceScriptCount: 3,
      namespaceListedScripts: 2,
    });
    expect(report.stagingSuccessors.ok).toBe(false);
    expect(report.stagingSuccessors.dedicatedBoundRoles).toEqual([
      "rl-a",
      "rl-busa",
    ]);
    expect(report.stagingSuccessors.duplicateInstallIds).toEqual([
      "idedrla00001",
    ]);
    expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
      "rl-agents",
      "rl-busa",
      "rl-busb",
    ]);
    expect(report.blockers).toHaveLength(7);
  });

  it("rejects cross-environment namespace mismatch and cross-environment database contents", async () => {
    const { db } = makePlatformDb();
    await expect(
      evaluateWfpReadiness({
        env: "prod",
        db,
        namespaceReader: emptyNs(),
        namespace: "oa-staging",
        now: AFTER_168H,
      }),
    ).rejects.toThrow(ReadinessError);

    // Defense-in-depth: prod pointed at a DB with a staging install host fails closed.
    const stagingInProd = makePlatformDb();
    insertInstall(stagingInProd.sqlite, {
      id: "istgshared01",
      slug: "canary",
      env: "staging",
      topology: "shared",
    });
    await expect(
      evaluateWfpReadiness({
        env: "prod",
        db: stagingInProd.db,
        namespaceReader: emptyNs(),
        now: AFTER_168H,
      }),
    ).rejects.toThrow(ReadinessError);

    // Defense-in-depth: prod pointed at a DB with staging_fixture_sets populated fails closed.
    const setsInProd = makePlatformDb();
    setsInProd.sqlite
      .prepare(
        `INSERT INTO staging_fixture_sets
         (environment, target, published_target, revision, bindings, updated_at)
         VALUES ('staging', '0.623.0', '0.623.0', 1, '{}', ?)`,
      )
      .run(T0);
    await expect(
      evaluateWfpReadiness({
        env: "prod",
        db: setsInProd.db,
        namespaceReader: emptyNs(),
        now: AFTER_168H,
      }),
    ).rejects.toThrow(ReadinessError);
  });
});

describe("verifyPlatformDatabase, readOnlyDispatchNamespace & CLI run()", () => {
  it("uses only GET requests for dispatch namespace checks and paginates scripts", async () => {
    const requests: Array<{ method: string; url: string; auth: string }> = [];
    const fakeFetch = async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      requests.push({
        method: init.method ?? "GET",
        url,
        auth: headers.get("authorization") ?? "",
      });
      if (url.endsWith("/workers/dispatch/namespaces/oa-staging")) {
        return Response.json({
          success: true,
          result: { namespace_name: "oa-staging", script_count: 2 },
        });
      }
      if (url.includes("/scripts?per_page=100&page=1")) {
        return Response.json({
          success: true,
          result: [{ id: "oa-s-iaaaaaaaaaa1" }],
          result_info: { total_pages: 2 },
        });
      }
      if (url.includes("/scripts?per_page=100&page=2")) {
        return Response.json({
          success: true,
          result: [{ id: "oa-s-ibbbbbbbbbb2" }, { id: "oa-s-iaaaaaaaaaa1" }],
          result_info: { total_pages: 2 },
        });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const ns = readOnlyDispatchNamespace({
      token: TOKEN,
      accountId: HOSTED_ACCOUNT_ID,
      namespace: "oa-staging",
      fetch: fakeFetch,
    });
    const snap = await ns.read();
    expect(snap).toEqual({
      scriptCount: 2,
      listedScripts: ["oa-s-iaaaaaaaaaa1", "oa-s-ibbbbbbbbbb2"],
    });
    expect(requests).toHaveLength(3);
    for (const req of requests) {
      expect(req.method).toBe("GET");
      expect(req.auth).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("verifies exact D1 metadata UUID and name via GET and rejects crossed or failing metadata", async () => {
    const methods: string[] = [];
    const okMeta = await verifyPlatformDatabase({
      token: TOKEN,
      accountId: HOSTED_ACCOUNT_ID,
      databaseId: PROD_DB_ID,
      env: "prod",
      fetch: async (url, init) => {
        methods.push(init.method ?? "GET");
        expect(url).toBe(
          `https://api.cloudflare.com/client/v4/accounts/${HOSTED_ACCOUNT_ID}/d1/database/${PROD_DB_ID}`,
        );
        return Response.json({
          success: true,
          result: { uuid: PROD_DB_ID, name: PLATFORM_DB_NAMES.prod },
        });
      },
    });
    expect(okMeta).toEqual({ uuid: PROD_DB_ID, name: "oa-p-platform" });
    expect(methods).toEqual(["GET"]);

    // Wrong DB name (oa-s-platform for prod)
    await expect(
      verifyPlatformDatabase({
        token: TOKEN,
        accountId: HOSTED_ACCOUNT_ID,
        databaseId: STAGING_DB_ID,
        env: "prod",
        fetch: async () =>
          Response.json({
            success: true,
            result: { uuid: STAGING_DB_ID, name: PLATFORM_DB_NAMES.staging },
          }),
      }),
    ).rejects.toThrow(/oa-p-platform/);

    // Wrong UUID in body
    await expect(
      verifyPlatformDatabase({
        token: TOKEN,
        accountId: HOSTED_ACCOUNT_ID,
        databaseId: PROD_DB_ID,
        env: "prod",
        fetch: async () =>
          Response.json({
            success: true,
            result: { uuid: STAGING_DB_ID, name: PLATFORM_DB_NAMES.prod },
          }),
      }),
    ).rejects.toThrow(/UUID mismatch/);

    // HTTP 503 with success-shaped body
    await expect(
      verifyPlatformDatabase({
        token: TOKEN,
        accountId: HOSTED_ACCOUNT_ID,
        databaseId: PROD_DB_ID,
        env: "prod",
        fetch: async () =>
          Response.json(
            {
              success: true,
              result: { uuid: PROD_DB_ID, name: PLATFORM_DB_NAMES.prod },
            },
            { status: 503 },
          ),
      }),
    ).rejects.toThrow(/HTTP 503/);
  });

  it("run() fails closed before any inventory queries when staging/prod DB IDs or account IDs are crossed", async () => {
    const dbMetaByUuid: Record<string, string> = {
      [STAGING_DB_ID]: PLATFORM_DB_NAMES.staging,
      [PROD_DB_ID]: PLATFORM_DB_NAMES.prod,
    };

    const makeIdentityOnlyFetch = () => {
      let queryCalls = 0;
      let nsCalls = 0;
      let metaCalls = 0;
      const fakeFetch = async (url: string, init: RequestInit) => {
        if (url.endsWith("/query")) {
          queryCalls++;
          throw new Error("inventory query must not execute on identity fail");
        }
        if (url.includes("/workers/dispatch/namespaces/")) {
          nsCalls++;
          throw new Error(
            "dispatch namespace read must not execute on identity fail",
          );
        }
        const m = /\/d1\/database\/([0-9a-f-]+)$/.exec(url);
        if (m) {
          expect(init.method).toBe("GET");
          metaCalls++;
          const uuid = m[1];
          return Response.json({
            success: true,
            result: { uuid, name: dbMetaByUuid[uuid] },
          });
        }
        throw new Error(`unexpected URL ${url}`);
      };
      return {
        fakeFetch,
        counts: () => ({ metaCalls, queryCalls, nsCalls }),
      };
    };

    // 1. prod pointed at oa-s-platform UUID -> fails closed, 0 inventory queries.
    const prodCrossed = makeIdentityOnlyFetch();
    const prodCrossedErr: string[] = [];
    const r1 = await run(
      ["prod"],
      {
        CLOUDFLARE_API_TOKEN: TOKEN,
        CLOUDFLARE_ACCOUNT_ID: HOSTED_ACCOUNT_ID,
        PLATFORM_DB_ID: STAGING_DB_ID,
      },
      {
        fetch: prodCrossed.fakeFetch,
        now: () => AFTER_168H,
        stdout: () => {},
        stderr: (s) => prodCrossedErr.push(s),
      },
    );
    expect(r1.exitCode).toBe(1);
    expect(prodCrossedErr.join("\n")).toContain("oa-p-platform");
    expect(prodCrossedErr.join("\n")).toContain("oa-s-platform");
    expect(prodCrossed.counts()).toEqual({
      metaCalls: 1,
      queryCalls: 0,
      nsCalls: 0,
    });

    // 2. staging pointed at oa-p-platform UUID -> fails closed, 0 inventory queries.
    const stagingCrossed = makeIdentityOnlyFetch();
    const stagingCrossedErr: string[] = [];
    const r2 = await run(
      ["staging"],
      {
        CLOUDFLARE_API_TOKEN: TOKEN,
        CLOUDFLARE_ACCOUNT_ID: HOSTED_ACCOUNT_ID,
        PLATFORM_DB_ID: PROD_DB_ID,
      },
      {
        fetch: stagingCrossed.fakeFetch,
        now: () => AFTER_168H,
        stdout: () => {},
        stderr: (s) => stagingCrossedErr.push(s),
      },
    );
    expect(r2.exitCode).toBe(1);
    expect(stagingCrossedErr.join("\n")).toContain("oa-s-platform");
    expect(stagingCrossedErr.join("\n")).toContain("oa-p-platform");
    expect(stagingCrossed.counts()).toEqual({
      metaCalls: 1,
      queryCalls: 0,
      nsCalls: 0,
    });

    // 3. wrong accountId -> fails closed with 0 fetch calls at all.
    const wrongAcct = makeIdentityOnlyFetch();
    const wrongAcctErr: string[] = [];
    const r3 = await run(
      ["prod"],
      {
        CLOUDFLARE_API_TOKEN: TOKEN,
        CLOUDFLARE_ACCOUNT_ID: WRONG_ACCT,
        PLATFORM_DB_ID: PROD_DB_ID,
      },
      {
        fetch: wrongAcct.fakeFetch,
        now: () => AFTER_168H,
        stdout: () => {},
        stderr: (s) => wrongAcctErr.push(s),
      },
    );
    expect(r3.exitCode).toBe(1);
    expect(wrongAcctErr.join("\n")).toContain("CLOUDFLARE_ACCOUNT_ID mismatch");
    expect(wrongAcct.counts()).toEqual({
      metaCalls: 0,
      queryCalls: 0,
      nsCalls: 0,
    });
  });

  it("loadHostedConfig supports retired configs without dispatch_namespace and rejects wrong present values", () => {
    for (const env of ["staging", "prod"] as const) {
      const real = loadHostedConfig(env);
      expect(real.dispatchNamespace).toBe(DISPATCH_NAMESPACES[env]);
      expect(real.appZone).toBe(ENV_ZONES[env].app);
      expect(real.contentZone).toBe(ENV_ZONES[env].content);
    }
    const dir = mkdtempSync(join(tmpdir(), "oa-wfp-cfg-"));
    try {
      const base = {
        account_id: HOSTED_ACCOUNT_ID,
        app_zone: ENV_ZONES.prod.app,
        content_zone: ENV_ZONES.prod.content,
      };
      // Absent dispatch_namespace (retired config) -> defaults to DISPATCH_NAMESPACES[env].
      writeFileSync(join(dir, "prod.json"), JSON.stringify(base));
      expect(loadHostedConfig("prod", dir).dispatchNamespace).toBe("oa-prod");
      // Explicit matching dispatch_namespace -> accepted.
      writeFileSync(
        join(dir, "prod.json"),
        JSON.stringify({ ...base, dispatch_namespace: "oa-prod" }),
      );
      expect(loadHostedConfig("prod", dir).dispatchNamespace).toBe("oa-prod");
      // Present but wrong values -> fail closed.
      for (const bad of [null, "", "oa-staging", 123]) {
        writeFileSync(
          join(dir, "prod.json"),
          JSON.stringify({ ...base, dispatch_namespace: bad }),
        );
        expect(() => loadHostedConfig("prod", dir), String(bad)).toThrow(
          ReadinessError,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("run() returns exitCode 0 when ready, 1 when blocked or D1 reply is malformed, asserts zero non-SELECT SQL and zero non-GET metadata/namespace HTTP", async () => {
    const { sqlite } = makePlatformDb();
    insertInstall(sqlite, {
      id: "iprodok00001",
      slug: "hq",
      env: "prod",
      topology: "shared",
      d1Id: "d1-old",
      rlNs: 10000,
    });
    insertMigrationAudit(sqlite, "iprodok00001", T0);

    const makeFetch = (
      scriptCount: number,
      overrideD1Response?: () => Response,
    ) => {
      const sqlSeen: string[] = [];
      const readMethods: string[] = [];
      const fakeFetch = async (url: string, init: RequestInit) => {
        if (url.endsWith(`/d1/database/${PROD_DB_ID}`)) {
          readMethods.push(init.method ?? "GET");
          return Response.json({
            success: true,
            result: { uuid: PROD_DB_ID, name: PLATFORM_DB_NAMES.prod },
          });
        }
        if (url.includes(`/d1/database/${PROD_DB_ID}/query`)) {
          expect(init.method).toBe("POST");
          const body = JSON.parse(String(init.body)) as {
            sql: string;
            params?: SQLInputValue[];
          };
          assertReadOnlySql(body.sql);
          sqlSeen.push(body.sql);
          if (overrideD1Response) return overrideD1Response();
          const rows = sqlite
            .prepare(body.sql)
            .all(...(body.params ?? [])) as Row[];
          return Response.json({
            success: true,
            result: [{ success: true, results: rows }],
          });
        }
        if (url.includes("/workers/dispatch/namespaces/")) {
          readMethods.push(init.method ?? "GET");
          if (url.endsWith("/oa-prod")) {
            return Response.json({
              success: true,
              result: { script_count: scriptCount },
            });
          }
          return Response.json({
            success: true,
            result: scriptCount > 0 ? [{ id: "oa-p-ileftover001" }] : [],
            result_info: { total_pages: 1 },
          });
        }
        throw new Error(`unexpected URL ${url}`);
      };
      return { fakeFetch, sqlSeen, readMethods };
    };

    const envVars: NodeJS.ProcessEnv = {
      CLOUDFLARE_API_TOKEN: TOKEN,
      CLOUDFLARE_ACCOUNT_ID: HOSTED_ACCOUNT_ID,
      PLATFORM_DB_ID: PROD_DB_ID,
    };

    // Ready -> exitCode 0
    const okOut: string[] = [];
    const okErr: string[] = [];
    const okMock = makeFetch(0);
    const okRes = await run(["prod"], envVars, {
      fetch: okMock.fakeFetch,
      now: () => AFTER_168H,
      stdout: (s) => okOut.push(s),
      stderr: (s) => okErr.push(s),
    });
    expect(okRes.exitCode).toBe(0);
    expect(okRes.report?.ready).toBe(true);
    expect(okErr).toEqual([]);
    expect(okOut.join("\n")).not.toContain(TOKEN);
    expect(okMock.sqlSeen.length).toBeGreaterThan(0);
    expect(okMock.readMethods).toEqual(["GET", "GET", "GET"]);

    // Blocked by script_count > 0 -> exitCode 1
    const blockedOut: string[] = [];
    const blockedMock = makeFetch(1);
    const blockedRes = await run(["prod"], envVars, {
      fetch: blockedMock.fakeFetch,
      now: () => AFTER_168H,
      stdout: (s) => blockedOut.push(s),
      stderr: () => {},
    });
    expect(blockedRes.exitCode).toBe(1);
    expect(blockedRes.report?.ready).toBe(false);
    expect(blockedMock.readMethods).toEqual(["GET", "GET", "GET"]);

    // Broken D1 replies with empty namespace -> all exit 1 (never 0)
    for (const makeBad of [
      () => Response.json({ success: true, result: [] }),
      () => Response.json({ success: true, result: [{ success: true }] }),
      () =>
        Response.json(
          { success: true, result: [{ success: true, results: [] }] },
          { status: 503 },
        ),
    ]) {
      const badMock = makeFetch(0, makeBad);
      const res = await run(["prod"], envVars, {
        fetch: badMock.fakeFetch,
        now: () => AFTER_168H,
        stdout: () => {},
        stderr: () => {},
      });
      expect(res.exitCode).toBe(1);
    }

    // Bad usage / env mismatch -> exitCode 2
    const badRes = await run(
      ["prod"],
      { ...envVars, DISPATCH_NAMESPACE: "oa-staging" },
      { stdout: () => {}, stderr: () => {} },
    );
    expect(badRes.exitCode).toBe(2);
  });
});
