export const SELFTEST_REVOKE_ACTION = "revoke_abandoned_selftest_tokens";
export const MAX_SELFTEST_REVOKE_TOKENS = 64;
export const SELFTEST_LABEL_RE = /^ss-[A-Za-z0-9_-]{1,76}$/;
export const SELFTEST_TOKEN_ID_RE = /^[A-Za-z0-9:_-]{1,64}$/;
export const SELFTEST_USER_ID_RE = /^[A-Za-z0-9:_-]{1,64}$/;
export const SELFTEST_JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface SelftestRevokeTarget {
  id: string;
  userId: string;
  label: string;
  createdAt: number;
}

export interface RevokeSelftestTokensInput {
  tokens: SelftestRevokeTarget[];
  now: number;
  approvalRef: string;
  jobId: string;
}

export interface RevokeSelftestTokensResult {
  revokedIds: string[];
  skippedIds: string[];
  activeBefore: number;
  activeAfter: number;
}

export interface SqlCursorLike {
  one(): Record<string, unknown>;
  toArray(): Record<string, unknown>[];
}

export interface SqlStorageLike {
  exec(sql: string, ...params: unknown[]): SqlCursorLike;
}

const isPositiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

export function parseSelftestRevokeTargets(
  raw: unknown,
  expectedLabel?: string,
): SelftestRevokeTarget[] | null {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_SELFTEST_REVOKE_TOKENS
  )
    return null;
  if (expectedLabel !== undefined && !SELFTEST_LABEL_RE.test(expectedLabel))
    return null;
  const seen = new Set<string>();
  const out: SelftestRevokeTarget[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length !== 4) return null;
    const { id, userId, label, createdAt } = rec;
    if (
      typeof id !== "string" ||
      !SELFTEST_TOKEN_ID_RE.test(id) ||
      seen.has(id) ||
      typeof userId !== "string" ||
      !SELFTEST_USER_ID_RE.test(userId) ||
      typeof label !== "string" ||
      !SELFTEST_LABEL_RE.test(label) ||
      (expectedLabel !== undefined && label !== expectedLabel) ||
      !isPositiveInt(createdAt)
    )
      return null;
    seen.add(id);
    out.push({ id, userId, label, createdAt });
  }
  return out;
}

export function validateSelftestRevokeInput(
  raw: unknown,
  expectedLabel?: string,
): RevokeSelftestTokensInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid selftest revoke input");
  const rec = raw as Record<string, unknown>;
  const tokens = parseSelftestRevokeTargets(rec.tokens, expectedLabel);
  const approvalRef =
    typeof rec.approvalRef === "string" ? rec.approvalRef.trim() : "";
  const jobId = typeof rec.jobId === "string" ? rec.jobId.trim() : "";
  if (
    !tokens ||
    !isPositiveInt(rec.now) ||
    approvalRef.length < 1 ||
    approvalRef.length > 200 ||
    !SELFTEST_JOB_ID_RE.test(jobId)
  )
    throw new Error("Invalid selftest revoke input");
  return { tokens, now: rec.now, approvalRef, jobId };
}

// Guarded cloud#909 predicate: revokes only an exact approved abandoned
// legacy ss-<signupId> selftest token that is active, unused, full-scope,
// has zero publish/github reads, zero audit history, and no desktop/bus links.
const GUARDED_REVOKE_SQL = `UPDATE tokens
SET revoked_at = ?1
WHERE id = ?2
  AND user_id = ?3
  AND label = ?4
  AND created_at = ?5
  AND revoked_at IS NULL
  AND last_used_at IS NULL
  AND scope = 'full'
  AND versions_published = 0
  AND github_reads = 0
  AND NOT EXISTS (
    SELECT 1 FROM audit_events a
    WHERE (a.target_type = 'token' AND a.target_id = tokens.id)
       OR (a.actor_cred_kind = 'pat' AND a.actor_cred_id = tokens.id)
  )
  AND NOT EXISTS (
    SELECT 1 FROM desktop_connections dc
    WHERE dc.token_id = tokens.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM bus_machines bm
    WHERE bm.desktop_token_id = tokens.id
  )`;

const CONDITIONAL_AUDIT_SQL = `INSERT OR IGNORE INTO audit_events
  (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail)
SELECT ?1, ?2, 'system', NULL, 'system', NULL, 'token.revoke', 'token', ?3, NULL, ?4
WHERE changes() = 1`;

/**
 * Executes the guarded revocation batch inside an existing SQLite transaction
 * (WorkspaceDbDO storage.transactionSync). Rolls back on any readback or
 * active-count invariant mismatch.
 */
export function revokeAbandonedSelftestTokensInSql(
  sql: SqlStorageLike,
  rawInput: RevokeSelftestTokensInput,
): RevokeSelftestTokensResult {
  const { tokens, now, approvalRef, jobId } =
    validateSelftestRevokeInput(rawInput);

  const activeBefore = Number(
    sql.exec("SELECT COUNT(*) AS n FROM tokens WHERE revoked_at IS NULL").one()
      .n,
  );
  const revokedIds: string[] = [];
  const skippedIds: string[] = [];

  for (const token of tokens) {
    const beforeTotal = Number(sql.exec("SELECT total_changes() AS n").one().n);
    sql.exec(
      GUARDED_REVOKE_SQL,
      now,
      token.id,
      token.userId,
      token.label,
      token.createdAt,
    );
    const afterUpdate = Number(sql.exec("SELECT total_changes() AS n").one().n);
    const updateDelta = afterUpdate - beforeTotal;

    if (updateDelta === 0) {
      skippedIds.push(token.id);
      continue;
    }
    if (updateDelta !== 1) throw new Error("Unexpected revoke change count");

    const auditId = `ssrev:${jobId}:${token.id}`;
    sql.exec(
      CONDITIONAL_AUDIT_SQL,
      auditId,
      now,
      token.id,
      JSON.stringify({ label: token.label, approvalRef, jobId }),
    );
    const afterAudit = Number(sql.exec("SELECT total_changes() AS n").one().n);
    if (afterAudit - afterUpdate !== 1)
      throw new Error("Audit insert did not record change");

    const tokenRow = sql
      .exec("SELECT revoked_at FROM tokens WHERE id = ?1", token.id)
      .toArray();
    if (tokenRow.length !== 1 || Number(tokenRow[0]?.revoked_at) !== now)
      throw new Error("Revoke readback mismatch");
    const auditRow = sql
      .exec(
        "SELECT 1 AS ok FROM audit_events WHERE id = ?1 AND action = 'token.revoke' AND target_type = 'token' AND target_id = ?2",
        auditId,
        token.id,
      )
      .toArray();
    if (auditRow.length !== 1) throw new Error("Audit readback mismatch");
    revokedIds.push(token.id);
  }

  const activeAfter = Number(
    sql.exec("SELECT COUNT(*) AS n FROM tokens WHERE revoked_at IS NULL").one()
      .n,
  );
  if (activeBefore - activeAfter !== revokedIds.length)
    throw new Error("Active token count mismatch");

  return { revokedIds, skippedIds, activeBefore, activeAfter };
}
