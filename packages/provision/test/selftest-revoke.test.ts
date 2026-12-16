import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  MAX_SELFTEST_REVOKE_TOKENS,
  parseSelftestRevokeTargets,
  revokeAbandonedSelftestTokensInSql,
  type SqlStorageLike,
  validateSelftestRevokeInput,
} from "../src/selftest-revoke.js";

function makeWorkspaceSql() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE tokens (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER,
      scope TEXT NOT NULL DEFAULT 'full',
      versions_published INTEGER NOT NULL DEFAULT 0,
      github_reads INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE audit_events (
      id TEXT PRIMARY KEY NOT NULL,
      at INTEGER NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT,
      actor_cred_kind TEXT,
      actor_cred_id TEXT,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      space_id TEXT,
      detail TEXT NOT NULL
    );
    CREATE TABLE desktop_connections (
      token_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      client TEXT NOT NULL,
      attempt TEXT NOT NULL UNIQUE
    );
    CREATE TABLE bus_machines (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER,
      desktop_token_id TEXT
    );
  `);

  const sql: SqlStorageLike = {
    exec(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      const trimmed = query.trimStart().toUpperCase();
      if (trimmed.startsWith("SELECT")) {
        const rows = stmt.all(
          ...(params as (string | number | null | Uint8Array)[]),
        ) as Record<string, unknown>[];
        return {
          one() {
            const first = rows[0];
            if (rows.length !== 1 || !first)
              throw new Error(`Expected 1 row, got ${rows.length}`);
            return first;
          },
          toArray() {
            return rows;
          },
        };
      }
      stmt.run(...(params as (string | number | null | Uint8Array)[]));
      return {
        one() {
          throw new Error("No rows from DML");
        },
        toArray() {
          return [];
        },
      };
    },
  };

  const insertToken = (o: {
    id: string;
    userId?: string;
    label?: string;
    createdAt?: number;
    lastUsedAt?: number | null;
    revokedAt?: number | null;
    scope?: string;
    versionsPublished?: number;
    githubReads?: number;
  }) => {
    db.prepare(
      `INSERT INTO tokens (id, user_id, label, token_hash, created_at, last_used_at, revoked_at, scope, versions_published, github_reads)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      o.id,
      o.userId ?? "owner-1",
      o.label ?? "ss-01M7SIGNUP",
      `hash-${o.id}`,
      o.createdAt ?? 1796000000000,
      o.lastUsedAt ?? null,
      o.revokedAt ?? null,
      o.scope ?? "full",
      o.versionsPublished ?? 0,
      o.githubReads ?? 0,
    );
  };

  return { db, sql, insertToken };
}

describe("revokeAbandonedSelftestTokensInSql", () => {
  const JOB_ID = "01M9ZTESTJOB00000000000001";
  const APPROVAL = "yJsisfwiR2pCHjsj#Zrzttex5gzZnJkKA";
  const NOW = 1797442000000;
  const LABEL = "ss-01M7SIGNUP";

  it("revokes exact strict matches, writes conditional system audit rows, and skips non-matches in the same batch", () => {
    const { db, sql, insertToken } = makeWorkspaceSql();

    // 1. Exact abandoned legacy selftest token -> MUST revoke
    insertToken({ id: "tok-abandoned-1", createdAt: 1796000001000 });
    // 2. Used token (like excluded mit-ai / terrazul rows) -> MUST skip
    insertToken({
      id: "tok-used",
      createdAt: 1796000002000,
      lastUsedAt: 1796000003000,
    });
    // 3. Second abandoned legacy selftest token -> MUST revoke
    insertToken({ id: "tok-abandoned-2", createdAt: 1796000004000 });
    // 4. User-created PAT with the exact same ss- label (has token.create audit) -> MUST skip
    insertToken({ id: "tok-owner-same-label", createdAt: 1796000005000 });
    db.prepare(
      `INSERT INTO audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail)
       VALUES ('a1', 1796000005000, 'user', 'owner-1', 'session', 's1', 'token.create', 'token', 'tok-owner-same-label', NULL, '{}')`,
    ).run();
    // 5. Token that acted as a PAT credential in audit_events -> MUST skip
    insertToken({ id: "tok-cred-audited", createdAt: 1796000006000 });
    db.prepare(
      `INSERT INTO audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail)
       VALUES ('a2', 1796000006500, 'user', 'owner-1', 'pat', 'tok-cred-audited', 'artifact.create', 'artifact', 'art1', NULL, '{}')`,
    ).run();
    // 6. Read-scope token -> MUST skip
    insertToken({
      id: "tok-read-scope",
      createdAt: 1796000007000,
      scope: "read",
    });
    // 7. Token with versions_published > 0 -> MUST skip
    insertToken({
      id: "tok-published",
      createdAt: 1796000008000,
      versionsPublished: 1,
    });
    // 8. Token with github_reads > 0 -> MUST skip
    insertToken({
      id: "tok-gh-reads",
      createdAt: 1796000009000,
      githubReads: 1,
    });
    // 9. Token linked in desktop_connections -> MUST skip
    insertToken({ id: "tok-desktop", createdAt: 1796000010000 });
    db.prepare(
      `INSERT INTO desktop_connections (token_id, user_id, origin, client, attempt)
       VALUES ('tok-desktop', 'owner-1', 'oa://desktop', 'desktop', 'att-1')`,
    ).run();
    // 10. Token linked in bus_machines -> MUST skip
    insertToken({ id: "tok-bus", createdAt: 1796000011000 });
    db.prepare(
      `INSERT INTO bus_machines (id, user_id, label, token_hash, created_at, desktop_token_id)
       VALUES ('m1', 'owner-1', 'macbook', 'h', 1796000011000, 'tok-bus')`,
    ).run();
    // 11. Token with mismatched userId / createdAt / already revoked -> MUST skip
    insertToken({
      id: "tok-other-user",
      userId: "owner-2",
      createdAt: 1796000012000,
    });
    insertToken({ id: "tok-wrong-ts", createdAt: 1796000013000 });
    insertToken({
      id: "tok-already-revoked",
      createdAt: 1796000014000,
      revokedAt: 1796000015000,
    });

    const targets = [
      {
        id: "tok-abandoned-1",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000001000,
      },
      {
        id: "tok-used",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000002000,
      },
      {
        id: "tok-abandoned-2",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000004000,
      },
      {
        id: "tok-owner-same-label",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000005000,
      },
      {
        id: "tok-cred-audited",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000006000,
      },
      {
        id: "tok-read-scope",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000007000,
      },
      {
        id: "tok-published",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000008000,
      },
      {
        id: "tok-gh-reads",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000009000,
      },
      {
        id: "tok-desktop",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000010000,
      },
      {
        id: "tok-bus",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000011000,
      },
      {
        id: "tok-other-user",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000012000,
      },
      {
        id: "tok-wrong-ts",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000099999,
      },
      {
        id: "tok-already-revoked",
        userId: "owner-1",
        label: LABEL,
        createdAt: 1796000014000,
      },
    ];

    const res = revokeAbandonedSelftestTokensInSql(sql, {
      tokens: targets,
      now: NOW,
      approvalRef: APPROVAL,
      jobId: JOB_ID,
    });

    expect(res.revokedIds).toEqual(["tok-abandoned-1", "tok-abandoned-2"]);
    expect(res.skippedIds).toHaveLength(11);
    expect(res.activeBefore).toBe(12);
    expect(res.activeAfter).toBe(10);

    // Exactly 2 system token.revoke audit events written (none for skipped rows!)
    const auditRows = db
      .prepare(
        "SELECT id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, detail FROM audit_events WHERE action = 'token.revoke' ORDER BY target_id",
      )
      .all() as Record<string, unknown>[];
    expect(auditRows).toHaveLength(2);
    expect(auditRows[0]).toEqual({
      id: `ssrev:${JOB_ID}:tok-abandoned-1`,
      at: NOW,
      actor_kind: "system",
      actor_id: null,
      actor_cred_kind: "system",
      actor_cred_id: null,
      action: "token.revoke",
      target_type: "token",
      target_id: "tok-abandoned-1",
      detail: JSON.stringify({
        label: LABEL,
        approvalRef: APPROVAL,
        jobId: JOB_ID,
      }),
    });

    // Replay is idempotent: 0 revoked, 0 duplicate audit rows
    const replay = revokeAbandonedSelftestTokensInSql(sql, {
      tokens: targets,
      now: NOW + 5000,
      approvalRef: APPROVAL,
      jobId: "01M9ZTESTJOB00000000000002",
    });
    expect(replay.revokedIds).toEqual([]);
    expect(replay.skippedIds).toHaveLength(13);
    expect(replay.activeBefore).toBe(10);
    expect(replay.activeAfter).toBe(10);
    expect(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM audit_events WHERE action = 'token.revoke'",
          )
          .get() as { n: number }
      ).n,
    ).toBe(2);
  });

  it("rejects malformed inputs, duplicate ids, non-ss labels, and oversized batches", () => {
    const valid = {
      id: "tok1",
      userId: "owner-1",
      label: LABEL,
      createdAt: 1796000001000,
    };
    expect(parseSelftestRevokeTargets([])).toBeNull();
    expect(parseSelftestRevokeTargets([valid, valid])).toBeNull();
    expect(
      parseSelftestRevokeTargets([{ ...valid, label: "my-personal-pat" }]),
    ).toBeNull();
    expect(parseSelftestRevokeTargets([valid], "ss-OTHER")).toBeNull();
    expect(
      parseSelftestRevokeTargets(
        Array.from({ length: MAX_SELFTEST_REVOKE_TOKENS + 1 }, (_, i) => ({
          ...valid,
          id: `tok-${i}`,
        })),
      ),
    ).toBeNull();
    expect(() =>
      validateSelftestRevokeInput({
        tokens: [valid],
        now: 0,
        approvalRef: APPROVAL,
        jobId: JOB_ID,
      }),
    ).toThrow(/Invalid selftest revoke input/);
    expect(() =>
      validateSelftestRevokeInput({
        tokens: [valid],
        now: NOW,
        approvalRef: "   ",
        jobId: JOB_ID,
      }),
    ).toThrow(/Invalid selftest revoke input/);
  });
});
