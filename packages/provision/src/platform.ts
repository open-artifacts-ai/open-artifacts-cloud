// Platform D1 (`platformNames(env).db`): install metadata and the append-only
// audit trail. Schema: apps/platform-db/migrations/0001_installs.sql. Holds no
// customer data and no secret; every write checks the env prefix first.
import { createHash } from "node:crypto";
import { type Cf, D1MalformedResponseError, type D1Result } from "./cf.js";
import { type CfAuditDetail, canonicalJson } from "./jobs.js";
import {
  assertOwnResource,
  type Env,
  isPlatformPrincipalId,
  type Topology,
} from "./names.js";
import {
  BACKFILL_BYOK_KEY_ACTION,
  HOSTED_BACKFILL_ACTOR_KEY,
} from "./shared.js";
import type { InstallId } from "./types.js";

/** Thrown when reading hosted_audit for BYOK backfill fails. */
export class AuditReadError extends Error {
  override name = "AuditReadError";
  constructor(message = "audit_read_failed") {
    super(message);
  }
}

/**
 * Validates a `vars.done` hosted_audit detail payload for an apply
 * `backfill_byok_key` job. Rejects any `dryRun: true` or non-apply status.
 */
function parseApplyByokReceipt(
  detail: unknown,
): "already_present" | "backfilled" | null {
  if (typeof detail !== "string") return null;
  try {
    const parsed = JSON.parse(detail) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return null;
    if (parsed.action !== BACKFILL_BYOK_KEY_ACTION) return null;
    if (parsed.dryRun !== undefined && parsed.dryRun !== false) return null;
    if (parsed.status === "already_present" || parsed.status === "backfilled") {
      return parsed.status;
    }
  } catch {}
  return null;
}

export interface SharedByokDryRunInfo {
  hasSealed: boolean;
  hasActiveJob: boolean;
  hasBackfillReceipt: boolean;
}

export interface ByokBackfillJobIdentity {
  id: string;
  install_id: string;
  kind: string;
  workflow: string;
  status: string;
  actor_kind: string;
  actor_key: string;
  token_id: string | null;
  request_id: string;
  body_hash: string;
  args: string;
}

export interface InstallRow {
  id: InstallId;
  slug: string;
  app_host: string;
  content_host: string;
  owner_email: string | null;
  d1_id: string | null;
  kv_id: string | null;
  version: string | null;
  previous_version: string | null;
  rl_ns: number;
  do_migration_tag: string | null;
  test_hooks: number;
  inputs_hash: string;
  broker_kid: string | null;
  state: InstallState;
  created_at: number | null;
  updated_at: number | null;
  /** The operation lock (0003): set by claim, cleared by finish. */
  lease: string | null;
  lease_until: number | null;
  /** A session cut still owed to the install's D1 (0003). */
  session_cut: string | null;
  /** The install's current vars, canonical JSON (0003). */
  vars: string | null;
  /** Bumped on every write (0003 trigger); claims compare it. */
  row_version: number;
  /** The vars a pending session_cut was minted against (0003). */
  session_cut_base: string | null;
  /** 1 once an upload turning google on may have gone live (0003). */
  session_cut_armed: number;
  /** H-DV (0005): the Google directory revoke a delete waits for. */
  directory_revoke: DirectoryRevoke | null;
  directory_revoked_at: number | null;
  directory_revoke_attempts: number;
  /** When this delete attempt began; a done older than it is stale (0005). */
  directory_revoke_requested_at: number | null;
  /** Shared vs dedicated workspace topology (0023). */
  topology?: Topology;
}

/** pending: the scheduler's revoke tick owns it; the rest are final for delete. */
export type DirectoryRevoke =
  | "pending"
  | "done"
  | "unsupported"
  | "skipped"
  | "failed";

export type InstallState =
  | "creating"
  | "active"
  | "upgrading"
  | "deleting"
  | "deleted";

/** What install_versions keeps per install and version (0003). */
export interface StoredVersion {
  vars: Record<string, string>;
  metadata: Record<string, unknown>;
  do_migration_tag: string | null;
}

export { canonicalJson } from "./jobs.js";

/**
 * The job part of a holder's lease tokens (`job:<jobId>`): 16 hex, then a
 * dot. Every attempt of one job shares it; another job's differs.
 */
export function leaseJobPart(holder: string): string {
  return `${createHash("sha256")
    .update(`lease\0${holder}`)
    .digest("hex")
    .slice(0, 16)}.`;
}

/**
 * A new lease token for one attempt of a holder: its job part, then 32
 * random hex. A retry of the same job re-takes the lease with a token of its
 * own (claim matches the job part), so the attempt before it, if it still
 * runs, fails its next renew or finish: the full token is the fence.
 */
export function holderLease(holder: string): string {
  const r = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
    "hex",
  );
  return `${leaseJobPart(holder)}${r}`;
}

/** The job part of a token holderLease made, or null (the CLI's hex16). */
const jobPartOf = (lease: string): string | null =>
  /^[0-9a-f]{16}\.[0-9a-f]{32}$/.test(lease) ? lease.slice(0, 17) : null;

/**
 * sha256 of the canonical JSON of what a resume or a replay must not change:
 * owner, vars and testHooks. Not the version: a `creating` resume may move up
 * (never down, F2/I1), and a replay compares installs.version itself (5.7).
 */
export function inputsHash(o: {
  ownerEmail: string;
  vars?: Record<string, string>;
  testHooks?: boolean;
}): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        ownerEmail: o.ownerEmail,
        vars: o.vars ?? {},
        testHooks: o.testHooks === true,
      }),
    )
    .digest("hex");
}

/** First ratelimit namespace id per env; installs take blocks of 8 above it. */
export const RL_BASE: Record<Env, number> = {
  staging: 1_000_000,
  prod: 2_000_000,
};

/**
 * A CAS write won when its `RETURNING id` gave back exactly one row. Not
 * meta.changes: D1 counts rows a trigger writes too, so a one-row UPDATE of
 * installs reports 2 (installs_row_version, 0003_lifecycle.sql).
 */
const one = (r: D1Result[]): boolean => r[0]?.results?.length === 1;

const UPDATABLE = new Set([
  "d1_id",
  "kv_id",
  "version",
  "previous_version",
  "do_migration_tag",
  "broker_kid",
  "state",
  "session_cut",
  "vars",
  "session_cut_base",
  "session_cut_armed",
  "directory_revoke",
  "directory_revoke_attempts",
  "directory_revoked_at",
  "directory_revoke_requested_at",
]);

export class PlatformDb {
  constructor(
    private readonly cf: Cf,
    private readonly db: { id: string; name: string },
    private readonly env: Env,
    private readonly now: () => number,
    /**
     * Who the operation's own hosted_audit rows are written as (design v7
     * 4.9: the provisioner's `job:<jobId>`, through auditAs); none for the
     * CLI, which writes its before and after rows with auditAs itself.
     */
    private readonly actor: string | null = null,
  ) {
    if (actor !== null && (actor === "" || actor.length > 300))
      throw new Error("an audit actor is one to 300 characters");
  }

  private async read(sql: string, params: unknown[]): Promise<InstallRow[]> {
    const r = await this.cf.d1Query(this.db.id, sql, params);
    return (r[0]?.results ?? []) as unknown as InstallRow[];
  }

  private async write(sql: string, params: unknown[]) {
    assertOwnResource(this.db.name, this.env);
    return this.cf.d1Query(this.db.id, sql, params);
  }

  private async strictQuery(
    sql: string,
    params: unknown[],
    o?: { once?: boolean },
  ): Promise<Record<string, unknown>[]> {
    const r = await this.cf.d1Query(this.db.id, sql, params, {
      ...o,
      strict: true,
    });
    if (
      !Array.isArray(r) ||
      r.length !== 1 ||
      r[0]?.success !== true ||
      !Array.isArray(r[0]?.results)
    ) {
      throw new D1MalformedResponseError();
    }
    return r[0].results;
  }

  private async strictWrite(
    sql: string,
    params: unknown[],
    o?: { once?: boolean },
  ): Promise<Record<string, unknown>[]> {
    assertOwnResource(this.db.name, this.env);
    return this.strictQuery(sql, params, o);
  }

  async byId(id: string): Promise<InstallRow | undefined> {
    return (await this.read("SELECT * FROM installs WHERE id = ?1", [id]))[0];
  }

  async bySlug(slug: string): Promise<InstallRow | undefined> {
    return (
      await this.read("SELECT * FROM installs WHERE slug = ?1", [slug])
    )[0];
  }

  /**
   * Installs, in any state (deleted included), that hold any of these hosts
   * as app host, content host or in the hosts table.
   */
  async holdersOf(hosts: [string, string]): Promise<InstallRow[]> {
    return this.read(
      "SELECT * FROM installs WHERE app_host IN (?1, ?2) OR content_host IN (?1, ?2) OR id IN (SELECT install_id FROM hosts WHERE host IN (?1, ?2))",
      hosts,
    );
  }

  /**
   * One batch (all or nothing): the `creating` row with the next free block
   * of 8 ratelimit ids, both hosts, and the create.start audit row.
   */
  async insertCreating(r: {
    id: InstallId;
    slug: string;
    appHost: string;
    contentHost: string;
    ownerEmail: string;
    testHooks: boolean;
    inputsHash: string;
  }): Promise<InstallRow> {
    // 4.1: a platform principal's id is never an install.
    if (isPlatformPrincipalId(r.id))
      throw new Error(`${r.id} is a platform principal id, never an install`);
    const base = RL_BASE[this.env];
    const now = this.now();
    assertOwnResource(this.db.name, this.env);
    await this.cf.d1Batch(this.db.id, [
      {
        sql: `INSERT INTO installs (id, slug, app_host, content_host, owner_email, inputs_hash, test_hooks, state, rl_ns, created_at, updated_at)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'creating', COALESCE(MAX(rl_ns) + 8, ?8), ?9, ?9
FROM installs WHERE rl_ns >= ?8 AND rl_ns < ?10`,
        params: [
          r.id,
          r.slug,
          r.appHost,
          r.contentHost,
          r.ownerEmail,
          r.inputsHash,
          r.testHooks ? 1 : 0,
          base,
          now,
          base + 1_000_000,
        ],
      },
      {
        sql: "INSERT INTO hosts (host, install_id) VALUES (?1, ?2)",
        params: [r.appHost, r.id],
      },
      {
        sql: "INSERT INTO hosts (host, install_id) VALUES (?1, ?2)",
        params: [r.contentHost, r.id],
      },
      {
        sql: "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?1, ?4, ?2, 'create.start', ?3)",
        params: [now, r.id, canonicalJson({ slug: r.slug }), this.actor],
      },
    ]);
    const row = await this.byId(r.id);
    if (!row) throw new Error(`install ${r.id}: row missing after insert`);
    if (row.rl_ns >= base + 1_000_000 || row.rl_ns % 8 !== 0)
      throw new Error(
        `install ${r.id}: ratelimit block ${row.rl_ns} is outside the ${this.env} range`,
      );
    return row;
  }

  /**
   * Updates the row. With `lease`, only while that lease still holds it;
   * false when it does not (the caller lost the lease).
   */
  async update(
    id: InstallId,
    fields: Partial<InstallRow>,
    lease?: string,
  ): Promise<boolean> {
    const keys = Object.keys(fields);
    for (const k of keys)
      if (!UPDATABLE.has(k)) throw new Error(`installs.${k} is not updatable`);
    if (keys.length === 0) return true;
    const set = keys.map((k, i) => `${k} = ?${i + 1}`).join(", ");
    const r = await this.write(
      `UPDATE installs SET ${set}, updated_at = ?${keys.length + 1} WHERE id = ?${keys.length + 2}${lease === undefined ? "" : ` AND lease = ?${keys.length + 3}`} RETURNING id`,
      [
        ...keys.map((k) => (fields as Record<string, unknown>)[k] ?? null),
        this.now(),
        id,
        ...(lease === undefined ? [] : [lease]),
      ],
    );
    return lease === undefined || one(r);
  }

  async ownedHosts(id: InstallId) {
    const [r] = await this.cf.d1Query(
      this.db.id,
      "SELECT host FROM hosts WHERE install_id=?",
      [id],
    );
    return new Set(r?.results?.map((h) => h.host));
  }

  /** Hosts rows held by another install (any state). */
  async hostsHeldByOthers(id: string, hosts: [string, string]) {
    const r = await this.cf.d1Query(
      this.db.id,
      "SELECT host, install_id FROM hosts WHERE host IN (?1, ?2) AND install_id <> ?3",
      [hosts[0], hosts[1], id],
    );
    return (r[0]?.results ?? []) as { host: string; install_id: string }[];
  }

  /**
   * One batch on resume: re-insert both hosts rows (INSERT OR IGNORE heals a
   * first batch that was not atomic) and the create.resume audit row.
   */
  async resume(r: {
    id: InstallId;
    slug: string;
    appHost: string;
    contentHost: string;
  }): Promise<void> {
    assertOwnResource(this.db.name, this.env);
    const now = this.now();
    await this.cf.d1Batch(this.db.id, [
      {
        sql: "INSERT OR IGNORE INTO hosts (host, install_id) VALUES (?1, ?2)",
        params: [r.appHost, r.id],
      },
      {
        sql: "INSERT OR IGNORE INTO hosts (host, install_id) VALUES (?1, ?2)",
        params: [r.contentHost, r.id],
      },
      {
        sql: "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?1, ?4, ?2, 'create.resume', ?3)",
        params: [now, r.id, canonicalJson({ slug: r.slug }), this.actor],
      },
    ]);
  }

  /** Rows of every install in one of `states`. */
  async inStates(states: InstallState[]): Promise<InstallRow[]> {
    return this.read(
      `SELECT * FROM installs WHERE state IN (${states.map((_, i) => `?${i + 1}`).join(", ")}) ORDER BY id`,
      states,
    );
  }

  /**
   * Active (and in-flight upgrading) non-test-hook installs eligible for
   * BYOK_ENCRYPTION_KEY backfill (open-artifacts#5711), including paused
   * shared installs while excluding deleting/discarded/suspended-shared rows.
   * Validates the D1 envelope strictly so a malformed response never looks
   * like an empty fleet.
   */
  async activeInstallsForByokBackfill(): Promise<InstallRow[]> {
    const rows = await this.strictQuery(
      `SELECT i.*
FROM installs i
LEFT JOIN install_lifecycle l ON l.install_id = i.id
WHERE i.state IN ('active', 'upgrading')
  AND i.test_hooks = 0
  AND l.deleted_at IS NULL
  AND l.discarded_at IS NULL
  AND (COALESCE(i.topology, 'dedicated') = 'dedicated' OR l.suspended_at IS NULL)
ORDER BY i.id`,
      [],
    );
    return rows as unknown as InstallRow[];
  }

  /**
   * Pure read-only inspection of active non-test-hook shared installs for
   * `--dry-run` (open-artifacts#5711): checks `shared_workspaces`, active
   * `jobs`, and prior apply `vars.done` `backfill_byok_key` receipts in
   * `hosted_audit` with ZERO D1 writes and ZERO workflow starts.
   */
  async sharedByokDryRunSnapshot(): Promise<
    Map<InstallId, SharedByokDryRunInfo>
  > {
    const stateRows = await this.strictQuery(
      `SELECT
  i.id AS install_id,
  CASE WHEN sw.install_id IS NOT NULL AND length(sw.sealed) > 0 THEN 1 ELSE 0 END AS has_sealed,
  CASE WHEN EXISTS (
    SELECT 1 FROM jobs j
    WHERE j.install_id = i.id AND j.status IN ('queued', 'running')
  ) THEN 1 ELSE 0 END AS has_active_job
FROM installs i
LEFT JOIN shared_workspaces sw ON sw.install_id = i.id
LEFT JOIN install_lifecycle l ON l.install_id = i.id
WHERE i.state = 'active'
  AND i.topology = 'shared'
  AND i.test_hooks = 0
  AND l.deleted_at IS NULL
  AND l.discarded_at IS NULL
  AND l.suspended_at IS NULL
ORDER BY i.id`,
      [],
    );
    let auditRows: Record<string, unknown>[];
    try {
      auditRows = await this.strictQuery(
        `SELECT a.install_id, a.detail
FROM hosted_audit a
JOIN installs i ON i.id = a.install_id
LEFT JOIN install_lifecycle l ON l.install_id = i.id
WHERE a.action = 'vars.done'
  AND i.state = 'active'
  AND i.topology = 'shared'
  AND i.test_hooks = 0
  AND l.deleted_at IS NULL
  AND l.discarded_at IS NULL
  AND l.suspended_at IS NULL
ORDER BY a.id DESC`,
        [],
      );
    } catch (e) {
      if (e instanceof D1MalformedResponseError) throw e;
      throw new AuditReadError();
    }
    const confirmed = new Set<string>();
    for (const r of auditRows) {
      if (
        typeof r.install_id === "string" &&
        parseApplyByokReceipt(r.detail) !== null
      ) {
        confirmed.add(r.install_id);
      }
    }
    const out = new Map<InstallId, SharedByokDryRunInfo>();
    for (const r of stateRows) {
      if (typeof r.install_id !== "string") continue;
      const id = r.install_id as InstallId;
      out.set(id, {
        hasSealed: Number(r.has_sealed) === 1,
        hasActiveJob: Number(r.has_active_job) === 1,
        hasBackfillReceipt: confirmed.has(id),
      });
    }
    return out;
  }

  /**
   * Atomically queues a system `backfill_byok_key` ManageInstall job while
   * respecting `jobs_one_active`. Returns false if zero rows were returned
   * (either a competing active job or a retry after an already-committed insert).
   */
  async enqueueByokBackfillJob(o: {
    jobId: string;
    installId: InstallId;
    requestId: string;
    bodyHash: string;
    args: string;
  }): Promise<boolean> {
    const now = this.now();
    const rows = await this.strictWrite(
      `INSERT INTO jobs (id, kind, workflow, install_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at)
SELECT ?1, 'update', 'manage_install', ?2, 'system', ?7, 'hosted-backfill', ?3, ?4, ?5, 'queued', ?6, ?6
WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE install_id = ?2 AND status IN ('queued', 'running'))
ON CONFLICT DO NOTHING
RETURNING id`,
      [
        o.jobId,
        o.installId,
        o.requestId,
        o.bodyHash,
        o.args,
        now,
        HOSTED_BACKFILL_ACTOR_KEY,
      ],
    );
    return rows.length === 1;
  }

  /**
   * Reads a BYOK backfill job's immutable identity fields by exact job ID for
   * uncertain-enqueue reconciliation.
   */
  async readByokBackfillJobIdentity(
    jobId: string,
  ): Promise<ByokBackfillJobIdentity | null> {
    const rows = await this.strictQuery(
      "SELECT id, install_id, kind, workflow, status, actor_kind, actor_key, token_id, request_id, body_hash, args FROM jobs WHERE id = ?1",
      [jobId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: String(r.id ?? ""),
      install_id: String(r.install_id ?? ""),
      kind: String(r.kind ?? ""),
      workflow: String(r.workflow ?? ""),
      status: String(r.status ?? ""),
      actor_kind: String(r.actor_kind ?? ""),
      actor_key: String(r.actor_key ?? ""),
      token_id:
        r.token_id === null || r.token_id === undefined
          ? null
          : String(r.token_id),
      request_id: String(r.request_id ?? ""),
      body_hash: String(r.body_hash ?? ""),
      args: String(r.args ?? ""),
    };
  }

  /** Returns the ID of any currently queued or running job for `installId`, or null. */
  async activeJobIdForInstall(installId: InstallId): Promise<string | null> {
    const rows = await this.strictQuery(
      "SELECT id FROM jobs WHERE install_id = ?1 AND status IN ('queued', 'running') LIMIT 1",
      [installId],
    );
    return typeof rows[0]?.id === "string" ? rows[0].id : null;
  }

  /**
   * Settles a queued BYOK backfill job as failed when workflow start fails,
   * so `jobs_one_active` is never wedged. Returns false if the job already
   * moved past `queued` (the workflow actually started).
   */
  async failQueuedByokBackfillJob(jobId: string): Promise<boolean> {
    const now = this.now();
    const rows = await this.strictWrite(
      `UPDATE jobs
SET status = 'failed', error_code = 'cf_error', error_message = 'Workflow start failed', finished_at = ?2, updated_at = ?2
WHERE id = ?1 AND status = 'queued'
RETURNING id`,
      [jobId, now],
    );
    return rows.length === 1;
  }

  /** Reads a queued/running/terminal BYOK backfill job's status and error fields. */
  async readByokBackfillJob(jobId: string): Promise<{
    status: string;
    error_code: string | null;
    error_message: string | null;
  } | null> {
    const rows = await this.strictQuery(
      "SELECT status, error_code, error_message FROM jobs WHERE id = ?1",
      [jobId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      status: String(r.status ?? ""),
      error_code:
        typeof r.error_code === "string" && r.error_code !== ""
          ? r.error_code
          : null,
      error_message:
        typeof r.error_message === "string" && r.error_message !== ""
          ? r.error_message
          : null,
    };
  }

  /**
   * Reads the `vars.done` apply audit outcome recorded by ManageInstall for a
   * completed `backfill_byok_key` job. Rejects `dryRun: true` and non-apply
   * statuses.
   */
  async readByokBackfillOutcome(
    installId: InstallId,
    jobId: string,
  ): Promise<"already_present" | "backfilled" | null> {
    let rows: Record<string, unknown>[];
    try {
      rows = await this.strictQuery(
        "SELECT detail FROM hosted_audit WHERE install_id = ?1 AND actor = ?2 AND action = 'vars.done' ORDER BY id DESC LIMIT 1",
        [installId, `job:${jobId}`],
      );
    } catch (e) {
      if (e instanceof D1MalformedResponseError) throw e;
      throw new AuditReadError();
    }
    return parseApplyByokReceipt(rows[0]?.detail);
  }

  /**
   * Compare-and-swap: moves the row from one of `from` to `to` and takes the
   * operation lock, only when no live lock is held, or the live lock is the
   * same job's (its job part matches `lease`'s: a retry of the holding job,
   * holderLease). The row then holds `lease`, this attempt's own token.
   * False when another operation got there first (or the row is in another
   * state). `resume` (#1501) lists states a killed attempt of this same job
   * may have left: such a row is re-taken, live lock or expired, only when
   * its lease carries this job's part; any other holder is refused.
   */
  async claim(
    id: InstallId,
    from: InstallState[],
    to: InstallState,
    lease: string,
    until: number,
    rowVersion: number,
    resume: InstallState[] = [],
  ): Promise<boolean> {
    const now = this.now();
    const fromAt = (i: number) => `?${i + 8}`;
    const resumeAt = (i: number) => `?${i + 8 + from.length}`;
    const r = await this.write(
      `UPDATE installs SET state = ?1, lease = ?2, lease_until = ?3, updated_at = ?4 WHERE id = ?5 AND row_version = ?6 AND ((state IN (${from.map((_, i) => fromAt(i)).join(", ")}) AND (lease_until IS NULL OR lease_until <= ?4 OR (?7 IS NOT NULL AND substr(lease, 1, 17) = ?7)))${resume.length === 0 ? "" : ` OR (state IN (${resume.map((_, i) => resumeAt(i)).join(", ")}) AND ?7 IS NOT NULL AND substr(lease, 1, 17) = ?7)`}) RETURNING id`,
      [
        to,
        lease,
        until,
        now,
        id,
        rowVersion,
        jobPartOf(lease),
        ...from,
        ...resume,
      ],
    );
    return one(r);
  }

  /** Renews the lock, a CAS on its value; false when another holds the row now. */
  async renew(id: InstallId, lease: string, until: number): Promise<boolean> {
    const r = await this.write(
      "UPDATE installs SET lease_until = ?1 WHERE id = ?2 AND lease = ?3 RETURNING id",
      [until, id, lease],
    );
    return one(r);
  }

  /** Sets the final state and drops the lock, if this lease still holds it. */
  async finish(
    id: InstallId,
    lease: string,
    state: InstallState,
  ): Promise<boolean> {
    const r = await this.write(
      "UPDATE installs SET state = ?1, lease = NULL, lease_until = NULL, updated_at = ?2 WHERE id = ?3 AND lease = ?4 RETURNING id",
      [state, this.now(), id, lease],
    );
    return one(r);
  }

  /** The stored render of one version, or undefined. */
  async version(
    id: InstallId,
    version: string,
  ): Promise<StoredVersion | undefined> {
    const r = await this.cf.d1Query(
      this.db.id,
      "SELECT vars, metadata, do_migration_tag FROM install_versions WHERE install_id = ?1 AND version = ?2",
      [id, version],
    );
    const row = r[0]?.results?.[0];
    if (!row) return undefined;
    return {
      vars: JSON.parse(String(row.vars)),
      metadata: JSON.parse(String(row.metadata)),
      do_migration_tag: (row.do_migration_tag ?? null) as string | null,
    };
  }

  /** Stores (or replaces) the render of one version; never a secret value. */
  async putVersion(
    id: InstallId,
    version: string,
    v: StoredVersion,
  ): Promise<void> {
    await this.write(
      "INSERT INTO install_versions (install_id, version, vars, metadata, do_migration_tag, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (install_id, version) DO UPDATE SET vars = excluded.vars, metadata = excluded.metadata, do_migration_tag = excluded.do_migration_tag, updated_at = excluded.updated_at",
      [
        id,
        version,
        canonicalJson(v.vars),
        canonicalJson(v.metadata),
        v.do_migration_tag,
        this.now(),
      ],
    );
  }

  /** Drops the install's hosts rows (delete's first step, with HOSTS). The installs row keeps both hosts held. */
  async unmapHosts(id: InstallId): Promise<void> {
    await this.write("DELETE FROM hosts WHERE install_id = ?1", [id]);
  }

  /** The highest signed floor seq this env has accepted (0 before any). A cache only. */
  async floorSeq(): Promise<number> {
    const r = await this.cf.d1Query(
      this.db.id,
      "SELECT floor_seq FROM release_floor WHERE id = 1",
      [],
    );
    const row = r[0]?.results?.[0];
    if (!row) return 0;
    // N1: a row that is not a whole number is refused, never read as 0.
    const v = row.floor_seq;
    if (!Number.isSafeInteger(v) || (v as number) < 0)
      throw new Error(
        "platform D1 release_floor.floor_seq is not a whole number",
      );
    return v as number;
  }

  /** Raises the floor_seq cache; MAX, so it never goes down. */
  async raiseFloorSeq(seq: number): Promise<void> {
    if (!Number.isSafeInteger(seq) || seq < 1)
      throw new Error("floor seq must be a positive integer");
    await this.write(
      "INSERT INTO release_floor (id, floor_seq) VALUES (1, ?1) ON CONFLICT (id) DO UPDATE SET floor_seq = MAX(floor_seq, excluded.floor_seq)",
      [seq],
    );
  }

  /**
   * Appends an audit row with its actor (the operator's git email, or the CI
   * run URL): the oa:hosted CLI's before and after rows. `detail` must never
   * carry a secret or an email.
   */
  async auditAs(
    actor: string,
    id: InstallId | "-",
    action: string,
    detail: Record<string, string | number | CfAuditDetail> = {},
    lease?: string,
  ): Promise<boolean> {
    if (typeof actor !== "string" || actor === "" || actor.length > 300)
      throw new Error("an audit actor is required");
    if (lease !== undefined) {
      // #1930: the row lands only while this lease still holds the install.
      const r = await this.write(
        "INSERT INTO hosted_audit (at, actor, install_id, action, detail) SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM installs WHERE id = ?3 AND lease = ?6) RETURNING id",
        [this.now(), actor, id, action, canonicalJson(detail), lease],
      );
      return one(r);
    }
    await this.write(
      "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?1, ?2, ?3, ?4, ?5)",
      [this.now(), actor, id, action, canonicalJson(detail)],
    );
    return true;
  }

  /**
   * #1501: the newest `rollback.start` this job (its job part) wrote for the
   * install: the from and to a dead attempt meant, or null.
   */
  async rollbackStartOf(
    id: InstallId,
    jobPart: string,
  ): Promise<{ from: string; to: string } | null> {
    const r = await this.cf.d1Query(
      this.db.id,
      "SELECT detail FROM hosted_audit WHERE install_id = ?1 AND action = 'rollback.start' ORDER BY id DESC LIMIT 50",
      [id],
    );
    for (const x of r[0]?.results ?? []) {
      try {
        const d = JSON.parse(String(x.detail)) as Record<string, unknown>;
        if (
          d.job === jobPart &&
          typeof d.from === "string" &&
          typeof d.to === "string"
        )
          return { from: d.from, to: d.to };
      } catch {}
    }
    return null;
  }

  /**
   * #1931: the oldest `upgrade.restore_point` bookmark this job (its job part)
   * recorded for an upgrade to `to`: the true pre-upgrade restore point, taken
   * before the first attempt applied any file (later rows only repeat it).
   * Filtered in SQL, so older rows of other jobs never crowd it out. Null if none.
   */
  async restorePointOf(
    id: InstallId,
    jobPart: string,
    to: string,
  ): Promise<string | null> {
    const r = await this.cf.d1Query(
      this.db.id,
      "SELECT json_extract(detail, '$.bookmark') AS bookmark FROM hosted_audit WHERE install_id = ?1 AND action = 'upgrade.restore_point' AND json_extract(detail, '$.job') = ?2 AND json_extract(detail, '$.to') = ?3 AND json_type(detail, '$.bookmark') = 'text' AND json_extract(detail, '$.bookmark') != '' ORDER BY id ASC LIMIT 1",
      [id, jobPart, to],
    );
    const b = r[0]?.results?.[0]?.bookmark;
    return typeof b === "string" && b !== "" ? b : null;
  }

  /** H-DV: one install's revoke state, read only (delete's phase-2 poll). */
  async revokeState(id: InstallId): Promise<{
    state: DirectoryRevoke | null;
    attempts: number;
    revokedAt: number | null;
    requestedAt: number | null;
  } | null> {
    const r = (
      await this.cf.d1Query(
        this.db.id,
        "SELECT directory_revoke, directory_revoke_attempts, directory_revoked_at, directory_revoke_requested_at FROM installs WHERE id = ?1",
        [id],
      )
    )[0]?.results?.[0];
    if (!r) return null;
    return {
      state: (r.directory_revoke ?? null) as DirectoryRevoke | null,
      attempts: Number(r.directory_revoke_attempts ?? 0),
      revokedAt:
        r.directory_revoked_at === null || r.directory_revoked_at === undefined
          ? null
          : Number(r.directory_revoked_at),
      requestedAt:
        r.directory_revoke_requested_at === null ||
        r.directory_revoke_requested_at === undefined
          ? null
          : Number(r.directory_revoke_requested_at),
    };
  }

  /**
   * M1b: a stale done goes back to pending so the scheduler revokes afresh.
   * Only a still-deleting row whose done predates this attempt's start.
   */
  async redispatchRevoke(id: InstallId): Promise<void> {
    await this.write(
      "UPDATE installs SET directory_revoke = 'pending', directory_revoke_attempts = 0 WHERE id = ?1 AND state = 'deleting' AND directory_revoke = 'done' AND (directory_revoked_at IS NULL OR directory_revoke_requested_at IS NULL OR directory_revoked_at < directory_revoke_requested_at)",
      [id],
    );
  }

  /** H-DV M1: whether a delete recorded its skip reason for this install. */
  async hasSkipAudit(id: InstallId): Promise<boolean> {
    const r = await this.cf.d1Query(
      this.db.id,
      "SELECT 1 AS ok FROM hosted_audit WHERE install_id = ?1 AND action = 'delete.revoke_skipped' LIMIT 1",
      [id],
    );
    return (r[0]?.results ?? []).length > 0;
  }

  /**
   * Appends an audit row, as the operation's actor when it has one (auditAs);
   * `detail` must never carry a secret or an email.
   */
  async audit(
    id: InstallId,
    action: string,
    detail: Record<string, string | number | CfAuditDetail> = {},
    lease?: string,
  ): Promise<boolean> {
    if (this.actor !== null)
      return this.auditAs(this.actor, id, action, detail, lease);
    if (lease !== undefined) {
      const r = await this.write(
        "INSERT INTO hosted_audit (at, install_id, action, detail) SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM installs WHERE id = ?2 AND lease = ?5) RETURNING id",
        [this.now(), id, action, canonicalJson(detail), lease],
      );
      return one(r);
    }
    await this.write(
      "INSERT INTO hosted_audit (at, install_id, action, detail) VALUES (?1, ?2, ?3, ?4)",
      [this.now(), id, action, canonicalJson(detail)],
    );
    return true;
  }
}
