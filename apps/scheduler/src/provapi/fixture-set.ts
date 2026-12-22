// The staging red-line lock holder publishes and leases in one D1 batch.
// No fetches, creates, job waits or upgrades on this path.
import {
  runSlug,
  spec,
} from "../../../../scripts/ci/cloud-fixture-manifest.js";
import {
  REDLINE_ACTOR,
  REDLINE_OWNER,
  REGISTERED_SHARED,
} from "./fixture-expiry.js";
import {
  type Binding,
  type Bindings,
  checkSet,
  consumers,
  DAY,
  ENABLED,
  FIXTURES,
  fixtureMode,
  IDLE,
  MAY_VERIFY,
  optionalRoles,
  type Role,
  type RoleSet,
  RUNNABLE,
  readSet,
  retainedRoles,
  STAGING_APP,
  STAGING_CONTENT,
  STAGING_DB,
  STALE_MS,
  successorProof,
  VERIFIED,
} from "./fixture-registry.js";

export type Suite = "nightly" | "candidate";
export type Run = {
  runId: string;
  suite: Suite;
  target: string;
  practice?: boolean;
  isolated?: boolean;
};
type Coverage = {
  state: "pending" | "running" | "passed" | "failed";
  revision: number;
  run_id: string;
  pending_since: number | null;
};
export type Snapshot = {
  status:
    | "waiting"
    | "pending"
    | "observe"
    | "ready"
    | "running"
    | "passed"
    | "failed"
    | "blocked";
  revision?: number;
  bindings?: Bindings;
  attempt?: string;
  alert?: boolean;
  maintenance?: boolean;
  recovery?: boolean;
  pendingSince?: number;
  provenRun?: string;
};
const FRESH_MS = 5 * 60_000;
// redline timeout 150 min, plus the finish job. A lost runner is fenced
// through the maximum run, even when the next workflow already holds the lock.
export const LEASE_MS = 165 * 60_000;
const needed = (suite: Suite) =>
  new Set(
    consumers[
      suite === "candidate" ? "redline-staging.yml" : "redline-nightly.yml"
    ] as Role[],
  );
// A candidate on its own workspace reads and writes no retained role.
export const runsOnly = (r: Pick<Run, "isolated" | "suite">) =>
  r.isolated === true && r.suite === "candidate";
const gateOf = (r: Run) => (runsOnly(r) ? STAGING_DB : ENABLED);
function parseAttempt(id: string): [string, number] | null {
  const m = /^(\d+)-(\d+)$/.exec(id);
  return m ? [m[1], Number(m[2])] : null;
}

export function sameRunNotNewer(current: string, prior: string) {
  if (current === prior) return true;
  const a = parseAttempt(current);
  const b = parseAttempt(prior);
  return !!a && !!b && a[0] === b[0] && b[1] <= a[1];
}

// GitHub starts attempt N+1 of a run only after attempt N has ended. A signed
// rerun may therefore replace its own earlier verdict, on a new workspace.
// Another run, or an older attempt, can never replace one.
export function earlierAttempt(r: Run, previous: string) {
  const a = parseAttempt(r.runId);
  const b = parseAttempt(previous);
  return runsOnly(r) && !!a && !!b && b[0] === a[0] && b[1] < a[1];
}
const coverage = (db: D1Database, r: Run) =>
  db
    .prepare("SELECT * FROM staging_fixture_coverage WHERE tag=?1 AND suite=?2")
    .bind(r.target, r.suite)
    .first<Coverage>();

// A full, passing run stays recorded even when cleanup has a grace period.
// Only 06b can complete retirement. A later selection can report that same
// proof without rerunning tests or crediting a candidate, drill or observation.
// A later agent-only cutover is harmless. Every actual nightly binding must
// still match its own released lease, including both bus endpoints.
async function provenRun(db: D1Database, r: Run) {
  if (r.suite !== "nightly" || r.practice) return {};
  if (r.isolated) {
    // Retired disposable rows retain their immutable identity. Proof belongs
    // to the exact attempt and both current bus generations, never a drill.
    const passed = await db
      .prepare(`SELECT c.run_id FROM staging_fixture_coverage c
      JOIN staging_fixture_sets ON c.revision<=staging_fixture_sets.revision
      WHERE c.tag=?1 AND c.suite='nightly' AND c.state='passed' AND target=?1
      AND ${VERIFIED} AND ${ENABLED}
      AND NOT EXISTS(SELECT 1 FROM json_each(?2) entry WHERE NOT EXISTS(
        SELECT 1 FROM staging_fixture_leases l JOIN staging_fixtures f ON f.install_id=l.install_id
        WHERE l.lease_id='suite-'||c.run_id AND l.run_id=c.run_id AND l.purpose='nightly'
        AND l.released_at IS NOT NULL AND l.generation=f.generation
        AND CASE WHEN entry.value IN ('rl-a','rl-b') THEN
          f.run_id=c.run_id AND f.purpose='run' AND f.topology='shared' AND f.created_by=?3
          AND f.slug='rl-n-'||substr(entry.value,-1)||'-'||c.run_id
        ELSE f.role=entry.value AND f.role_state='retained' AND f.verified_version=?1 AND f.repair IS NULL
          AND EXISTS (SELECT 1 FROM json_each(staging_fixture_sets.bindings) b WHERE b.key=entry.value
             AND json_extract(b.value,'$.installId')=l.install_id AND json_extract(b.value,'$.generation')=l.generation)
        END))`)
      .bind(r.target, JSON.stringify([...needed("nightly")]), REDLINE_ACTOR)
      .first<{ run_id: string }>();
    return passed ? { provenRun: passed.run_id.split("-")[0] } : {};
  }
  const row = await db
    .prepare(`SELECT c.run_id FROM staging_fixture_coverage c
    JOIN staging_fixture_sets ON c.revision<=staging_fixture_sets.revision
    WHERE c.tag=?1 AND c.suite='nightly' AND c.state='passed'
      AND target=?1 AND published_target=?1 AND ${VERIFIED} AND ${ENABLED}
      AND NOT EXISTS (SELECT 1 FROM json_each(?2) role WHERE NOT EXISTS (
        SELECT 1 FROM staging_fixture_leases l JOIN json_each(staging_fixture_sets.bindings) b
          ON l.install_id=json_extract(b.value,'$.installId') AND l.generation=json_extract(b.value,'$.generation')
        WHERE b.key=role.value AND l.purpose='nightly' AND l.run_id=c.run_id
          AND l.lease_id='suite-'||c.run_id AND l.released_at IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM staging_fixtures
        WHERE role IS NOT NULL AND (role_state IN ('preparing','retiring')
          OR (role_state='retained' AND (repair IS NOT NULL OR verified_version IS NOT ?1))))`)
    .bind(r.target, JSON.stringify([...needed("nightly")]))
    .first<{ run_id: string }>();
  return row ? { provenRun: row.run_id } : {};
}

// Same abort-on-false primitive as the provisioning API's job guard.
function expect(db: D1Database, exists: string, ...args: unknown[]) {
  return db
    .prepare(`INSERT INTO jobs(id) SELECT NULL WHERE NOT EXISTS (${exists})`)
    .bind(...args);
}

const current = (gate: string) =>
  `SELECT 1 FROM staging_fixture_sets WHERE target=?1 AND revision=?2 AND ${VERIFIED} AND ${gate}`;
const verified = `SELECT 1 FROM ${FIXTURES} WHERE f.install_id=?2 AND f.role=?3
  AND f.generation=?4 AND f.slug=?5 AND f.topology=?6 AND f.verified_version=?7
  AND f.role_state IN ('preparing','retained') AND f.migration_held=0 AND f.repair IS NULL
  AND f.verified_at BETWEEN ?1-${FRESH_MS} AND ?1 AND i.row_version=f.verified_row_version
  AND (i.version=?7 OR (i.topology='shared' AND EXISTS (SELECT 1 FROM shared_workspaces w WHERE w.install_id=i.id)))
  AND ${RUNNABLE} AND ${MAY_VERIFY}`;
// Keep the signed create separate from the deep install_status view. Both
// predicates must still pass in the same D1 batch before a lease can start.
const signedShared = `SELECT 1 FROM ${REGISTERED_SHARED} AND f.install_id=?1
  AND EXISTS (SELECT 1 FROM shared_workspaces w WHERE w.install_id=i.id)`;
const params = (now: number, role: Role, b: Binding, target: string) => [
  now,
  b.installId,
  role,
  b.generation,
  b.slug,
  b.topology,
  target,
];

function swapStatements(
  db: D1Database,
  set: RoleSet,
  next: Bindings,
  now: number,
  required: Set<Role>,
) {
  const ops = [
    expect(
      db,
      current(ENABLED) +
        ` AND prepared=?3 AND prepared_at BETWEEN ?4-${FRESH_MS} AND ?4
      AND bindings=?5`,
      set.target,
      set.revision,
      set.prepared,
      now,
      set.bindings,
    ),
  ];
  for (const [key, b] of Object.entries(next)) {
    const role = key as Role;
    if (b.topology === "shared") {
      ops.push(expect(db, signedShared, b.installId));
      ops.push(
        expect(
          db,
          `SELECT 1 FROM staging_fixtures WHERE install_id=?1 AND
        (role_state='retained' OR EXISTS (${successorProof}))`,
          b.installId,
          set.target,
        ),
      );
    }
    if (required.has(role))
      ops.push(expect(db, verified, ...params(now, role, b, set.target)));
    else
      ops.push(
        expect(
          db,
          `SELECT 1 FROM staging_fixtures WHERE role=?1 AND role_state='retained'
      AND install_id=?2 AND generation=?3`,
          role,
          b.installId,
          b.generation,
        ),
      );
  }
  // All outgoing rows, including a bootstrap generation before the first
  // publication, must have a proven successor or a completed removal scan.
  ops.push(
    expect(
      db,
      `SELECT 1 WHERE NOT EXISTS (
    SELECT 1 FROM staging_fixtures f LEFT JOIN json_each(?2) n ON n.key=f.role
    LEFT JOIN installs i ON i.id=f.install_id
    WHERE f.role_state='retained' AND f.install_id IS NOT json_extract(n.value,'$.installId')
      AND (f.operator_hold<>0 OR NOT (${IDLE}) OR coalesce(i.lease_until,0)>?1
        OR EXISTS (SELECT 1 FROM jobs WHERE install_id=f.install_id AND status IN ('queued','running'))
        OR CASE WHEN n.key IS NULL THEN
          f.role NOT IN (SELECT value FROM json_each(?4))
          OR f.unreferenced_at IS NULL OR f.last_scan_at IS NULL OR f.last_scan_at-f.unreferenced_at<${DAY}
          OR f.role IN (SELECT value FROM json_each(?3))
        ELSE NOT EXISTS (SELECT 1 FROM staging_fixtures p WHERE p.role=f.role AND p.role_state='preparing'
          AND p.replaces_id=f.install_id AND p.generation>f.generation AND p.verified_predecessor_row=i.row_version
          AND p.install_id=json_extract(n.value,'$.installId') AND f.repair='replace') END))`,
      now,
      set.prepared,
      JSON.stringify([...required]),
      JSON.stringify(optionalRoles),
    ),
  );
  ops.push(
    db
      .prepare(`UPDATE staging_fixtures AS f SET role_state='retiring',retire_at=?1,
      expires_at=max(?1,coalesce((SELECT max(coalesce(l.released_at,l.expires_at)) FROM staging_fixture_leases l
        WHERE l.install_id=f.install_id AND l.generation=f.generation),0)),updated_at=?1
    WHERE role_state='retained' AND NOT EXISTS (SELECT 1 FROM json_each(?2) n
      WHERE n.key=f.role AND f.install_id=json_extract(n.value,'$.installId'))`)
      .bind(now, set.prepared),
  );
  ops.push(
    db
      .prepare(`UPDATE staging_fixtures AS f SET role_state='retained',updated_at=?1
      WHERE role_state='preparing' AND EXISTS (SELECT 1 FROM json_each(?2) n
        WHERE n.key=f.role AND f.install_id=json_extract(n.value,'$.installId'))`)
      .bind(now, set.prepared),
  );
  ops.push(
    db
      .prepare(`UPDATE staging_fixture_sets SET revision=revision+1,bindings=prepared,
      published_target=target,prepared=NULL,prepared_at=NULL,updated_at=?1
      WHERE environment='staging' AND revision=?2 AND target=?3`)
      .bind(now, set.revision, set.target),
  );
  return ops;
}

export async function pending(
  db: D1Database,
  r: Run,
  now: number,
): Promise<Snapshot> {
  if (r.practice) return { status: "pending" };
  const row = await db
    .prepare(`INSERT INTO staging_fixture_coverage
    (tag,suite,state,revision,run_id,pending_since,updated_at)
    SELECT target,?1,'pending',revision,?2,?3,?3 FROM staging_fixture_sets
    WHERE target=?4 AND ${gateOf(r)} AND ${VERIFIED}
    ON CONFLICT(tag,suite) DO UPDATE SET updated_at=?3 WHERE state='pending' RETURNING *`)
    .bind(r.suite, r.runId, now, r.target)
    .first<Coverage>();
  if (!row) {
    const old = await coverage(db, r);
    if (old && earlierAttempt(r, old.run_id)) return { status: "pending" };
    return { status: old?.state ?? "blocked" };
  }
  // Tick timestamps are not progress. Only a first verified readback of
  // this tag or a successful hop/create/proof for a required role counts.
  const progress = await db
    .prepare(`SELECT max(at) AS at FROM (
      SELECT progress_at AS at FROM staging_fixtures WHERE verified_version=?1
        AND role IN (SELECT value FROM json_each(?2))
      UNION ALL SELECT j.updated_at FROM jobs j JOIN staging_fixtures f ON f.install_id=j.install_id
        WHERE f.role IN (SELECT value FROM json_each(?2)) AND j.status='done'
          AND ((j.kind='upgrade' AND json_extract(j.args,'$.target')=?1 AND j.actor_key='system:staging-fixtures')
            OR (f.prepared_for=?1 AND (j.id=f.signup_id OR
                (j.kind='redline_creds' AND j.request_id LIKE 'fixture-proof-%'))))
    ) WHERE at BETWEEN ?3 AND ?4`)
    .bind(
      r.target,
      JSON.stringify([...needed(r.suite)]),
      row.pending_since ?? now,
      now,
    )
    .first<{ at: number | null }>();
  const since = progress?.at ?? row.pending_since ?? now;
  return {
    status: "pending",
    pendingSince: since,
    alert: now - since >= STALE_MS,
  };
}

// Creation and lease acquisition are separate D1 transactions. Recheck
// the authenticated signup, active routing and exact run again in the CAS.
// Group predicates by record to stay within D1's expression depth limit
// when the batch guard wraps this query and expands install_status.
const readyRun = `SELECT i.id FROM ${FIXTURES} JOIN signups s ON s.signup_id=f.signup_id
  JOIN jobs j ON j.id=s.signup_id JOIN shared_workspaces w ON w.install_id=i.id
  WHERE (f.environment='staging' AND f.slug=?2 AND f.run_id=?3 AND f.role IS NULL
    AND f.role_state='disposable' AND f.purpose='run' AND f.generation=1 AND f.provenance='create'
    AND f.created_by=?4 AND f.topology='shared' AND f.operator_hold=0 AND f.migration_held=0)
    AND (f.expiry_started_at IS NULL AND f.expires_at>?1 AND f.lease_id<>'released-'||f.signup_id
    AND s.install_id=i.id AND s.status='ready' AND s.slug=f.slug AND s.source='admin'
    AND s.owner_sub IS NULL AND s.topology='shared' AND s.test_hooks=1 AND s.version=?5)
    AND (s.job_id=j.id AND j.actor_key=f.created_by AND j.actor_kind='oidc' AND j.kind='create'
    AND j.status='done' AND j.signup_id=s.signup_id AND j.install_id=i.id
    AND i.topology='shared' AND i.inputs_hash=s.signup_id)
    AND i.owner_email=?6
    AND (i.version=?5 AND i.test_hooks=1 AND i.slug=f.slug AND i.state='active'
    AND i.app_host=f.slug||'.${STAGING_APP}' AND i.content_host=f.slug||'.${STAGING_CONTENT}'
    AND json_extract(i.vars,'$.TIER')=?7 AND json_extract(i.vars,'$.AUTH_DOMAINS')=?8
    AND json_extract(i.vars,'$.AUTH_PROVIDERS')='google,email')
    AND (st.state='active' AND st.active_job_id IS NULL AND st.serving_mode='serving'
    AND w.login_change IS NULL) AND ${IDLE}`;

export async function selectSet(
  db: D1Database,
  r: Run,
  now: number,
  action: "prepare" | "acquire" | "cutover",
  options: { revision?: number; required?: Set<Role> } = {},
): Promise<Snapshot> {
  // Publishing the retained set always needs the rehearsal, whoever asks.
  const mode = await fixtureMode(
    db,
    r.target,
    runsOnly(r) && action !== "cutover" ? "runs" : "roles",
  );
  if (mode !== "active") return { status: mode };
  const set = await readSet(db);
  if (!set || set.target !== r.target) return { status: "blocked" };
  const last = r.practice ? null : await coverage(db, r);
  const replaced = last && earlierAttempt(r, last.run_id) ? last.run_id : null;
  const old = replaced ? null : last;
  const maint =
    !!set.prepared &&
    (set.bindings !== set.prepared || set.published_target !== set.target);
  if (action !== "cutover" && old && old.state !== "pending")
    return {
      status: old.state,
      maintenance: maint,
      revision: set.revision,
      ...(old.state === "passed" && !maint ? await provenRun(db, r) : {}),
    };
  if (options.revision !== undefined && set.revision !== options.revision)
    return action === "cutover" ? { status: "blocked" } : pending(db, r, now);
  const required = options.required ?? retainedRoles(r.isolated === true);
  // Nightly acquisition swaps the verified retained set under the lock
  // before leasing its bus pair. Run-owned entries only enter the snapshot.
  // Candidate smoke never publishes or waits for the retained set.
  const isolated = r.isolated && action !== "cutover";
  const publish = maint && !(isolated && r.suite === "candidate");
  let entries: Bindings;
  const revision = set.revision + Number(publish);
  // A persistent runner refusal cannot send the same repaired generation
  // back to the lock repeatedly. A new complete generation can recover.
  if (
    action !== "cutover" &&
    r.suite === "nightly" &&
    old?.state === "pending" &&
    (await db
      .prepare(
        "SELECT 1 FROM staging_fixture_recoveries WHERE tag=?1 AND revision=?2",
      )
      .bind(r.target, revision)
      .first())
  )
    return pending(db, r, now);
  const wants = needed(r.suite);
  if (publish) {
    entries = checkSet(set.prepared!, new Set());
    // During rollback an isolated scheduler may have staged only the bus
    // and member roles. A legacy reader cannot publish an incomplete set.
    for (const role of required)
      if (!entries[role]) return { status: "blocked" };
  } else {
    entries = checkSet(set.bindings, new Set());
    // Selection may proceed for a current smoke install while other roles
    // are still catching up. It never publishes an incomplete set.
    if (
      (!set.revision && !(isolated && r.suite === "candidate")) ||
      action === "cutover"
    )
      return action === "cutover"
        ? { status: set.revision ? "ready" : "pending", revision: set.revision }
        : pending(db, r, now);
  }
  const ops = publish
    ? swapStatements(db, set, entries, now, required)
    : [
        expect(
          db,
          current(gateOf(r)) + " AND bindings=?3",
          set.target,
          set.revision,
          set.bindings,
        ),
      ];
  const selected: Bindings = {};
  if (action !== "cutover")
    for (const role of wants) {
      if (isolated && (role === "rl-a" || role === "rl-b")) {
        const slug = runSlug(role, r.runId);
        const policy = spec(role);
        const args = [
          now,
          slug,
          r.runId,
          REDLINE_ACTOR,
          r.target,
          REDLINE_OWNER,
          policy.tier,
          policy.tenant,
        ];
        const live = await db
          .prepare(readyRun)
          .bind(...args)
          .first<{ id: string }>();
        if (!live) return pending(db, r, now);
        selected[role] = {
          installId: live.id,
          slug,
          generation: 1,
          testDomain: policy.testDomain,
          topology: "shared",
        };
        ops.push(expect(db, readyRun + " AND i.id=?9", ...args, live.id));
        continue;
      }
      const b = entries[role];
      if (
        !b ||
        !(await db
          .prepare(verified)
          .bind(...params(now, role, b, r.target))
          .first())
      )
        return pending(db, r, now);
      if (b.topology === "shared") {
        if (!(await db.prepare(signedShared).bind(b.installId).first()))
          return pending(db, r, now);
        ops.push(expect(db, signedShared, b.installId));
      }
      selected[role] = b;
      ops.push(
        expect(
          db,
          verified + " AND f.role_state='retained'",
          ...params(now, role, b, r.target),
        ),
      );
    }
  if (action === "prepare")
    return {
      status: "ready",
      revision: set.revision,
      recovery: old?.state === "pending",
    };
  if (action === "acquire") {
    // Only the nightly workflow schedules automatic recovery. A manually
    // retried gate must not consume the full-suite recovery reservation.
    if (r.suite === "nightly" && old?.state === "pending")
      ops.push(
        db
          .prepare(`INSERT INTO staging_fixture_recoveries(tag,revision,run_id,created_at)
      VALUES (?1,?2,?3,?4)`)
          .bind(r.target, revision, r.runId, now),
      );
    if (!r.practice)
      ops.push(
        db
          .prepare(`INSERT INTO staging_fixture_coverage (tag,suite,state,revision,run_id,updated_at)
      VALUES (?1,?2,'running',?3,?4,?5)
      ON CONFLICT(tag,suite) DO UPDATE SET state='running',revision=?3,run_id=?4,updated_at=?5
      WHERE state='pending' OR run_id=?6`)
          .bind(r.target, r.suite, revision, r.runId, now, replaced),
      );
    if (!r.practice)
      ops.push(
        expect(
          db,
          "SELECT 1 FROM staging_fixture_coverage WHERE tag=?1 AND suite=?2 AND state='running' AND run_id=?3",
          r.target,
          r.suite,
          r.runId,
        ),
      );
    for (const b of Object.values(selected)) {
      ops.push(
        db
          .prepare(`UPDATE staging_fixtures SET lease_id=?1,expires_at=?2,
        last_activity_at=?3,updated_at=?3 WHERE install_id=?4 AND generation=?5`)
          .bind(
            "suite-" + r.runId,
            now + LEASE_MS,
            now,
            b.installId,
            b.generation,
          ),
      );
      ops.push(
        db
          .prepare(`INSERT INTO staging_fixture_leases
        (lease_id,install_id,generation,run_id,purpose,created_at,expires_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7)`)
          .bind(
            "suite-" + r.runId,
            b.installId,
            b.generation,
            r.runId,
            r.suite,
            now,
            now + LEASE_MS,
          ),
      );
    }
  }
  try {
    await db.batch(ops);
  } catch (e) {
    if (!/constraint/i.test(String(e))) throw e;
    return action === "cutover" ? { status: "pending" } : pending(db, r, now);
  }
  return {
    status: "ready",
    revision,
    bindings: selected,
    ...(isolated ? { attempt: r.runId } : {}),
    recovery: old?.state === "pending",
  };
}

export async function finishSet(
  db: D1Database,
  r: Run,
  now: number,
  passed: boolean,
  setupFailed = false,
  onRun?: (runId: string) => void,
): Promise<Snapshot> {
  if (setupFailed && passed) return { status: "blocked" };
  const state = setupFailed ? "pending" : passed ? "passed" : "failed";
  const settled = (leaseRun: string) =>
    db
      .prepare(`UPDATE staging_fixtures AS f SET
      expires_at=min(expires_at,?1),last_activity_at=?1,updated_at=?1
      WHERE lease_id=?2 AND f.expiry_started_at IS NULL AND f.role_state<>'retired' AND ${IDLE}
        AND EXISTS (SELECT 1 FROM staging_fixture_leases l
          WHERE l.install_id=f.install_id AND l.generation=f.generation AND l.lease_id=?2
            AND l.released_at=?1 AND l.run_id=?3 AND l.purpose=?4)`)
      .bind(now, "suite-" + leaseRun, leaseRun, r.suite);
  const allLeasesReleased = async (leaseRun: string, practiceOnly: boolean) => {
    const row = await db
      .prepare(`SELECT count(*) AS total,
        sum(CASE WHEN released_at IS NOT NULL THEN 1 ELSE 0 END) AS released
        FROM staging_fixture_leases
        WHERE lease_id=?1 AND run_id=?2 AND purpose=?3${
          practiceOnly
            ? " AND NOT EXISTS(SELECT 1 FROM staging_fixture_coverage WHERE run_id=?2)"
            : ""
        }`)
      .bind("suite-" + leaseRun, leaseRun, r.suite)
      .first<{ total: number; released: number | null }>();
    return !!row && row.total > 0 && row.released === row.total;
  };
  if (r.practice) {
    let leaseRun = r.runId;
    if (r.isolated) {
      const current = parseAttempt(r.runId);
      if (!current) return { status: "blocked" };
      const rows = (
        await db
          .prepare(`SELECT run_id,
            min(CASE WHEN released_at IS NULL THEN 0 ELSE 1 END) AS all_released
            FROM staging_fixture_leases
            WHERE purpose=?1 AND lease_id='suite-'||run_id AND (run_id=?2 OR run_id LIKE ?3)
            GROUP BY run_id`)
          .bind(r.suite, r.runId, current[0] + "-%")
          .all<{ run_id: string; all_released: number }>()
      ).results
        .map((row) => ({
          row,
          parsed: parseAttempt(row.run_id),
        }))
        .filter(
          (
            entry,
          ): entry is {
            row: { run_id: string; all_released: number };
            parsed: [string, number];
          } => !!entry.parsed && entry.parsed[0] === current[0],
        );
      const exactActive = rows.find(
        (entry) => entry.row.run_id === r.runId && entry.row.all_released === 0,
      );
      if (exactActive) {
        leaseRun = exactActive.row.run_id;
      } else {
        if (rows.some((entry) => entry.parsed[1] > current[1]))
          return { status: "blocked" };
        const latest = rows
          .filter((entry) => entry.parsed[1] <= current[1])
          .sort((a, b) => b.parsed[1] - a.parsed[1])[0];
        if (!latest) return { status: "blocked" };
        leaseRun = latest.row.run_id;
      }
    }
    const [done] = await db.batch([
      db
        .prepare(`UPDATE staging_fixture_leases SET released_at=?1
      WHERE lease_id=?2 AND run_id=?3 AND purpose=?4 AND released_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM staging_fixture_coverage WHERE run_id=?3)`)
        .bind(now, "suite-" + leaseRun, leaseRun, r.suite),
      settled(leaseRun),
    ]);
    if (done.meta.changes || (await allLeasesReleased(leaseRun, true))) {
      onRun?.(leaseRun);
      return { status: state };
    }
    return { status: "blocked" };
  }
  const cov = await coverage(db, r);
  if (!cov) return { status: "blocked" };
  const owned = r.isolated
    ? sameRunNotNewer(r.runId, cov.run_id)
    : cov.run_id === r.runId;
  if (!owned) return { status: "blocked" };
  const leaseRun = cov.run_id;
  if (cov.state === "running") {
    const [result] = await db.batch([
      db
        .prepare(`UPDATE staging_fixture_coverage SET state=?1,updated_at=?2,
        pending_since=CASE WHEN ?1='pending' THEN ?2 ELSE pending_since END
        WHERE tag=?3 AND suite=?4 AND run_id=?5 AND state='running'`)
        .bind(state, now, r.target, r.suite, leaseRun),
      db
        .prepare(`UPDATE staging_fixture_leases SET released_at=?1
        WHERE lease_id=?2 AND run_id=?3 AND purpose=?4 AND released_at IS NULL
        AND EXISTS(SELECT 1 FROM staging_fixture_coverage
          WHERE tag=?5 AND suite=?4 AND run_id=?3 AND state=?6)`)
        .bind(now, "suite-" + leaseRun, leaseRun, r.suite, r.target, state),
      settled(leaseRun),
    ]);
    if (result.meta.changes) {
      onRun?.(leaseRun);
      if (setupFailed) return pending(db, r, now);
      return { status: state, ...(passed ? await provenRun(db, r) : {}) };
    }
  }
  const after = cov.state === "running" ? await coverage(db, r) : cov;
  if (
    after &&
    after.run_id === leaseRun &&
    after.state === state &&
    (await allLeasesReleased(leaseRun, false))
  ) {
    onRun?.(leaseRun);
    if (setupFailed) return pending(db, r, now);
    return { status: state, ...(passed ? await provenRun(db, r) : {}) };
  }
  return { status: "blocked" };
}
