import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertReadOnlySql,
  DISPATCH_NAMESPACES,
  evaluateWfpReadiness,
  type NamespaceSnapshot,
  RETENTION_WINDOW_MS,
  ReadinessError,
  type ReadOnlyDb,
  type Row,
  readOnlyD1,
  readOnlyDispatchNamespace,
  run,
} from "./wfp-retire-readiness.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const MIGRATIONS_DIR = join(ROOT, "apps/platform-db/migrations");
const ACCT = "a".repeat(32);
const DB_ID = "11111111-2222-4333-8444-555555555555";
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
    topology?: "dedicated" | "shared";
    state?: "creating" | "active" | "upgrading" | "deleting" | "deleted";
    testHooks?: 0 | 1;
    d1Id?: string | null;
    kvId?: string | null;
    rlNs?: number;
    lease?: string | null;
    leaseUntil?: number | null;
  },
) {
  const topology = o.topology ?? "shared";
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
       VALUES (?, ?, ?, ?, 'owner@example.test', ?, ?, '0.623.0', ?, ?, 'hash', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      o.id,
      o.slug,
      `${o.slug}.open-artifacts-staging.app`,
      `${o.slug}.open-artifacts-staging.page`,
      o.d1Id ?? null,
      o.kvId ?? null,
      rlNs,
      o.testHooks ?? 0,
      o.state ?? "active",
      T0 - 10_000,
      T0 - 10_000,
      topology,
      o.lease ?? null,
      o.leaseUntil ?? null,
    );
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
    kind?: string;
    status: "queued" | "running" | "done" | "failed";
    args?: Record<string, unknown>;
    finishedAt?: number | null;
  },
) {
  sqlite
    .prepare(
      `INSERT INTO jobs
       (id, kind, workflow, install_id, actor_kind, actor_key, actor_label,
        request_id, body_hash, args, status, created_at, finished_at, updated_at)
       VALUES (?, ?, 'manage_install', ?, 'admin', 'admin:a@example.test', 'a@example.test',
               ?, 'bh', ?, ?, ?, ?, ?)`,
    )
    .run(
      o.id,
      o.kind ?? "update",
      o.installId,
      `req_${o.id}`,
      JSON.stringify(o.args ?? {}),
      o.status,
      T0 - 5_000,
      o.finishedAt ?? null,
      o.finishedAt ?? T0 - 5_000,
    );
}

function seedProvenStagingSuccessors(sqlite: DatabaseSync) {
  const roles = [
    {
      role: "rl-busa",
      id: "isharedbusa1",
      slug: "rl-busa-g2",
      testDomain: "guests.oa-redline-a.fyi",
    },
    {
      role: "rl-busb",
      id: "isharedbusb1",
      slug: "rl-busb-g2",
      testDomain: "guests.oa-redline-a.fyi",
    },
    {
      role: "rl-agents",
      id: "isharedagnt1",
      slug: "rl-agents-g2",
      testDomain: "guests.oa-redline-a.fyi",
    },
  ] as const;
  const bindings: Record<string, unknown> = {};
  for (const r of roles) {
    insertInstall(sqlite, {
      id: r.id,
      slug: r.slug,
      topology: "shared",
      testHooks: 1,
    });
    bindings[r.role] = {
      installId: r.id,
      generation: 2,
      slug: r.slug,
      topology: "shared",
      testDomain: r.testDomain,
    };
  }
  sqlite
    .prepare(
      `INSERT INTO staging_fixture_sets
       (environment, target, published_target, revision, bindings, updated_at)
       VALUES ('staging', '0.623.0', '0.623.0', 4, ?, ?)`,
    )
    .run(JSON.stringify(bindings), T0);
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
      accountId: ACCT,
      databaseId: DB_ID,
      fetch: async () => {
        fetchCalls++;
        return Response.json({ success: true, result: [{ results: [] }] });
      },
    });
    await expect(client.all("DELETE FROM installs")).rejects.toThrow(
      ReadinessError,
    );
    expect(fetchCalls).toBe(0);
  });
});

describe("evaluateWfpReadiness", () => {
  it("returns ready: true on staging when all prerequisites pass (including migrated installs at >= 168h)", async () => {
    const { sqlite, db, queries } = makePlatformDb();
    seedProvenStagingSuccessors(sqlite);
    // Native shared install (negative rl_ns, no d1_id/kv_id) needs no migration audit.
    insertInstall(sqlite, {
      id: "inativeshrd1",
      slug: "native-shared",
      topology: "shared",
    });
    // Migrated shared install with retained d1_id, completed at T0 -> eligible at exact AFTER_168H.
    insertInstall(sqlite, {
      id: "imigrated001",
      slug: "finqore",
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
      topology: "dedicated",
      state: "deleted",
      lease: "old-lease",
      leaseUntil: AFTER_168H - 1,
    });
    // Retired and released staging fixture rows do not block.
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
    expect(report.stagingSuccessors).toMatchObject({
      checked: true,
      ok: true,
      publishedTarget: "0.623.0",
      revision: 4,
      missingOrUnprovenRoles: [],
      dedicatedBoundRoles: [],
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

  it("blocks at 167h59m59s and 1ms short of 168h, naming exact install & eligibleAt, and passes at exact 168h00m00s", async () => {
    const { sqlite, db } = makePlatformDb();
    seedProvenStagingSuccessors(sqlite);
    insertInstall(sqlite, {
      id: "imigwindow01",
      slug: "leo-1click",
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

  it("blocks on dedicated installs (ordinary, rl-* / retained, disposable), open jobs, leases, missing staging successors, and non-empty namespace", async () => {
    const { sqlite, db } = makePlatformDb();

    // 1. Dedicated installs: 1 non-fixture, 2 retained/untracked fixtures (rl-a + untracked), 1 disposable fixture.
    insertInstall(sqlite, {
      id: "idedord00001",
      slug: "legacy-team",
      topology: "dedicated",
      testHooks: 0,
      lease: "job:lease1",
      leaseUntil: AFTER_168H + 60_000,
    });
    insertInstall(sqlite, {
      id: "idedrla00001",
      slug: "rl-a",
      topology: "dedicated",
      testHooks: 1,
    });
    insertInstall(sqlite, {
      id: "ideduntrk001",
      slug: "t-untracked",
      topology: "dedicated",
      testHooks: 1,
    });
    insertInstall(sqlite, {
      id: "ideddisp0001",
      slug: "t-disposable",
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
    expect(report.stagingSuccessors.missingOrUnprovenRoles).toEqual([
      "rl-agents",
      "rl-busa",
      "rl-busb",
    ]);
    expect(report.blockers).toHaveLength(7);
  });

  it("rejects cross-environment namespace mismatch", async () => {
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
  });
});

describe("readOnlyDispatchNamespace & CLI run()", () => {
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
      accountId: ACCT,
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

  it("run() returns exitCode 0 when ready, 1 when blocked, asserts zero non-SELECT SQL and zero non-GET namespace HTTP", async () => {
    const { sqlite } = makePlatformDb();
    insertInstall(sqlite, {
      id: "iprodok00001",
      slug: "hq",
      topology: "shared",
      d1Id: "d1-old",
      rlNs: 10000,
    });
    insertMigrationAudit(sqlite, "iprodok00001", T0);

    const makeFetch = (scriptCount: number) => {
      const sqlSeen: string[] = [];
      const nsMethods: string[] = [];
      const fakeFetch = async (url: string, init: RequestInit) => {
        if (url.includes(`/d1/database/${DB_ID}/query`)) {
          expect(init.method).toBe("POST");
          const body = JSON.parse(String(init.body)) as {
            sql: string;
            params?: SQLInputValue[];
          };
          assertReadOnlySql(body.sql);
          sqlSeen.push(body.sql);
          const rows = sqlite
            .prepare(body.sql)
            .all(...(body.params ?? [])) as Row[];
          return Response.json({
            success: true,
            result: [{ success: true, results: rows }],
          });
        }
        if (url.includes("/workers/dispatch/namespaces/")) {
          nsMethods.push(init.method ?? "GET");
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
      return { fakeFetch, sqlSeen, nsMethods };
    };

    const envVars: NodeJS.ProcessEnv = {
      CLOUDFLARE_API_TOKEN: TOKEN,
      CLOUDFLARE_ACCOUNT_ID: ACCT,
      PLATFORM_DB_ID: DB_ID,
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
    expect(okMock.nsMethods).toEqual(["GET", "GET"]);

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
    expect(blockedMock.nsMethods).toEqual(["GET", "GET"]);

    // Bad usage / env mismatch -> exitCode 2
    const badRes = await run(
      ["prod"],
      { ...envVars, DISPATCH_NAMESPACE: "oa-staging" },
      { stdout: () => {}, stderr: () => {} },
    );
    expect(badRes.exitCode).toBe(2);
  });
});
