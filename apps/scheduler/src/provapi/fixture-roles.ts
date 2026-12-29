// One pass, no polling. A verified deploy, a job's terminal wake, the tick
// and preflight all converge on the same target and idempotent jobs. Only
// the locked runner publishes a prepared set (fixture-set.ts).
import { compareVersions } from "@oa/provision/versions";
import type { ProvapiEnv } from "./env.js";
import { REGISTERED_SHARED } from "./fixture-expiry.js";
import {
  type Binding,
  type Bindings,
  BUS_TEST_SUSPENSION,
  bindingOf,
  checkSet,
  DAY,
  ENABLED,
  FIXTURE_ACTOR,
  FIXTURES,
  type Fixture,
  fixtureMode,
  IDLE,
  isRole,
  MAX_HOPS,
  MAY_VERIFY,
  optionalRoles,
  pendingId,
  type Role,
  type RoleSet,
  RUNNABLE,
  retainedRoles,
  roles,
  STAGING_APP,
  STAGING_CONTENT,
  spec,
  stable,
  successorProof,
  targetSet,
  VERIFIED,
  validBinding,
} from "./fixture-registry.js";
import { insertFixtureUpgrade, startJob } from "./jobs.js";

type FixtureEnv = Pick<
  ProvapiEnv,
  "OA_ENV" | "PLATFORM_DB" | "MANAGE_INSTALL" | "REDLINE_SHARED_RUNS"
> & {
  CF_VERSION_METADATA?: { tag?: string };
  REDLINE_TASKS?: { version(): Promise<string> };
};

interface Live extends Fixture {
  version: string | null;
  tier: string | null;
  vars: string;
  metadata: string | null;
  row_version: number;
  shared: number;
}
interface Hop {
  status: string;
  error_code: string | null;
  intermediate_version: string | null;
  from_version: string;
  to_version: string;
}

export type Activity = "observe" | "blocked" | "pending" | "ready";

export type Policy = {
  tier: "team" | "business" | "trial";
  providers: ("email" | "google")[];
  domains: string[];
  domainCodes: boolean;
};

export function policyFor(
  role: Role,
  raw: string,
  tier: string | null,
): Policy {
  const v = JSON.parse(raw);
  const r = spec(role);
  const providers = (v.AUTH_PROVIDERS as string).split(",");
  const domains = (v.AUTH_DOMAINS ?? "").split(",").filter(Boolean);
  if (
    !["trial", "team", "business"].includes(v.TIER) ||
    (tier && tier !== v.TIER) ||
    (r.tier !== "inherit" && v.TIER !== r.tier) ||
    v.TEST_DOMAIN !== r.testDomain ||
    (v.AUTH_DOMAIN_JOIN ?? "invite") !== "invite" ||
    v.AUTH_DOMAIN_JOIN_SOURCE ||
    !["email", "google,email", "google", "email,google"].includes(
      v.AUTH_PROVIDERS,
    ) ||
    (r.tenant &&
      (!providers.includes("google") ||
        !providers.includes("email") ||
        domains.length !== 1 ||
        domains[0] !== r.tenant)) ||
    (!r.tenant && domains.some((d: string) => d !== r.testDomain)) ||
    (v.EMAIL_CODE_DOMAIN !== undefined &&
      !["on", "off"].includes(v.EMAIL_CODE_DOMAIN))
  ) {
    throw new Error("fixture access policy mismatch");
  }
  return {
    tier: v.TIER,
    providers: providers.sort().reverse() as Policy["providers"],
    domains,
    domainCodes: v.EMAIL_CODE_DOMAIN === "on",
  };
}

// Discover only the original five exact staging installs. A generated
// install must already be registered atomically with its create.
async function enroll(db: D1Database, role: Role, now: number) {
  const r = await db
    .prepare(`SELECT i.id, i.vars,i.topology,st.signup_id,st.tier,
    j.actor_key, a.actor FROM installs i JOIN install_status st ON st.install_id=i.id
    LEFT JOIN jobs j ON j.id=st.signup_id AND j.signup_id=st.signup_id AND j.install_id=i.id
      AND j.kind='create' AND j.status='done' AND j.actor_kind IN ('oidc','admin','token')
    LEFT JOIN hosted_audit a ON a.install_id=i.id AND a.action='create.active'
    WHERE i.topology='dedicated' AND i.slug=?1 AND i.app_host=?2 AND i.content_host=?3 AND i.test_hooks=1
      AND st.source='admin' AND st.owner_sub IS NULL AND (st.state='active'
        OR (?1='rl-busb' AND st.state='suspended' AND st.suspend_reason=?4))
      AND (j.actor_key IS NOT NULL OR (?1 IN ('rl-a','rl-b') AND st.signup_id IS NULL AND a.id IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM staging_fixtures WHERE role=?1)`)
    .bind(
      role,
      role + "." + STAGING_APP,
      role + "." + STAGING_CONTENT,
      BUS_TEST_SUSPENSION,
    )
    .first<{
      id: string;
      vars: string;
      topology: string;
      tier: string | null;
      signup_id: string | null;
      actor_key: string | null;
      actor: string | null;
    }>();
  if (!r) return;
  policyFor(role, r.vars, r.tier);
  await db
    .prepare(`INSERT INTO staging_fixtures
    (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,role,generation,lease_id,expires_at,created_at,updated_at)
    SELECT 'staging',?1,?2,?3,?4,?5,'redline',?6,'retained',?3,1,?7,0,?8,?8
    WHERE ${ENABLED} AND NOT EXISTS (SELECT 1 FROM staging_fixtures WHERE role=?3)
    ON CONFLICT DO NOTHING`)
    .bind(
      r.id,
      r.signup_id,
      role,
      r.actor_key ?? r.actor ?? "hosted-ops",
      r.signup_id ? "create" : "hosted-ops",
      r.topology,
      "initial-" + r.id,
      now,
    )
    .run();
}

export async function readLive(
  db: D1Database,
  id: string,
  now: number,
  verifyOnly = false,
) {
  return db
    .prepare(`SELECT f.*, i.version,i.vars,i.row_version, st.tier,
      v.metadata, EXISTS (SELECT 1 FROM shared_workspaces w WHERE w.install_id=f.install_id) AS shared
    FROM ${FIXTURES} LEFT JOIN install_versions v ON v.install_id=i.id AND v.version=i.version
    WHERE f.install_id=?2 AND f.role_state IN ('preparing','retained') AND ${RUNNABLE}
      AND (f.topology='dedicated' OR EXISTS (SELECT 1 FROM ${REGISTERED_SHARED} AND f.install_id=?2))
      AND ${verifyOnly ? MAY_VERIFY : IDLE}`)
    .bind(now, id)
    .first<Live>();
}

export type Probe = (app: string) => Promise<Response>;
const publicProbe: Probe = (app) =>
  fetch(app + "/healthz", {
    redirect: "manual",
    signal: AbortSignal.timeout(4500),
    cache: "no-store",
  });

async function readback(
  f: Live,
  target: string,
  env: FixtureEnv,
  probe: Probe,
): Promise<string | null> {
  const app = "https://" + f.slug + "." + STAGING_APP;
  const shared = f.topology === "shared";
  if (!!f.shared !== shared) return null;
  // The target and the ordinary shared Worker can both be ahead of the
  // isolated app. Only the latter's own RPC and matching HTTP read count.
  const version = shared ? await env.REDLINE_TASKS?.version() : f.version;
  if (!stable(version) || (shared && version !== target)) return null;
  const res = await probe(app);
  if (
    res.status !== 200 ||
    res.redirected ||
    (res.url && res.url !== app + "/healthz")
  ) {
    await res.body?.cancel();
    return null;
  }
  const health = (await res.json()) as {
    ok?: unknown;
    installId?: unknown;
    testHooks?: unknown;
    version?: unknown;
  };
  return health?.ok === true &&
    health.testHooks === true &&
    health.installId === f.install_id &&
    health.version === version
    ? version
    : null;
}

// A failed direct hop can only supply a *typed* forward intermediate. A
// successful hop must have become the live version before another can start.
export function nextHop(current: string, target: string, history: Hop[]) {
  if (
    !stable(current) ||
    !stable(target) ||
    compareVersions(current, target) > 0
  )
    return "blocked";
  const last = history[0];
  if (
    last &&
    (last.status === "done"
      ? last.to_version !== current
      : last.status !== "failed" || last.from_version !== current)
  )
    return "blocked";
  if (current === target) return "ready";
  if (
    history.length >= MAX_HOPS * 2 ||
    history.filter((h) => h.status === "done").length >= MAX_HOPS
  )
    return "replace";
  let to = target;
  if (last?.status === "failed") {
    if (last.error_code === "migration_held") return "held";
    if (last.error_code !== "do_step_required") return "blocked";
    if (last.intermediate_version === null) return "replace";
    to = last.intermediate_version;
    if (
      !stable(to) ||
      !stable(last.to_version) ||
      compareVersions(to, current) <= 0 ||
      compareVersions(to, last.to_version) >= 0 ||
      compareVersions(to, target) >= 0
    )
      return "blocked";
  }
  if (history.some((h) => h.from_version === current && h.to_version === to))
    return "blocked";
  return to;
}

async function prepareOne(
  env: FixtureEnv,
  f: Live,
  set: RoleSet,
  now: number,
  probe: Probe,
): Promise<Binding | null> {
  const db = env.PLATFORM_DB;
  const b = bindingOf(f);
  if (!validBinding(f.role, b) || f.migration_held || f.repair === "replace")
    return null;
  const policy = policyFor(f.role, f.vars, f.tier);
  const current = await readback(f, set.target, env, probe);
  if (!current) return null;
  const hist = await db
    .prepare(`SELECT status,error_code,intermediate_version,
      json_extract(args,'$.from') AS from_version, json_extract(args,'$.to') AS to_version
    FROM jobs WHERE install_id=?1 AND actor_kind='system' AND actor_key=?2 AND kind='upgrade'
      AND json_extract(args,'$.generation')=?3 AND json_extract(args,'$.target')=?4
    ORDER BY created_at DESC,id DESC LIMIT ?5`)
    .bind(f.install_id, FIXTURE_ACTOR, f.generation, set.target, MAX_HOPS * 2)
    .all<Hop>();
  // Only retained installs receive system upgrades. An unpublished
  // generation overtaken by a verified target is replaced at the new tag.
  const action =
    f.role_state === "preparing" && compareVersions(current, set.target) < 0
      ? "replace"
      : nextHop(current, set.target, hist.results);
  if (action === "blocked") return null;
  if (action === "replace" || action === "held") {
    if (f.topology === "dedicated")
      await db
        .prepare(`UPDATE staging_fixtures AS f SET repair='replace',migration_held=?2,
        verified_at=NULL, updated_at=?1 WHERE install_id=?3 AND role_state=?7
        AND operator_hold=0 AND ${IDLE} AND ${ENABLED}
        AND EXISTS (SELECT 1 FROM staging_fixture_sets WHERE target=?4 AND revision=?5 AND ${VERIFIED})
        AND EXISTS (SELECT 1 FROM installs WHERE id=?3 AND row_version=?6)`)
        .bind(
          now,
          action === "held" ? 1 : 0,
          f.install_id,
          set.target,
          set.revision,
          f.row_version,
          f.role_state,
        )
        .run();
    return null;
  }
  if (action !== "ready") {
    if (f.topology !== "dedicated" || !env.MANAGE_INSTALL) return null;
    const job = await insertFixtureUpgrade(
      db,
      f,
      current,
      action,
      set.target,
      f.row_version,
      now,
    );
    if (job) await startJob(env.MANAGE_INSTALL, job.id);
    return null;
  }
  if (f.topology === "dedicated") {
    const meta = JSON.parse(f.metadata ?? "null");
    const text = (name: string) =>
      meta?.bindings?.find((x: { name: string }) => x.name === name)?.text;
    const features = text("FEATURES")?.split(",") ?? [];
    const values = JSON.parse(f.vars);
    if (
      text("INSTALL_ID") !== b.installId ||
      text("TEST_HOOKS") !== "1" ||
      text("TEST_DOMAIN") !== b.testDomain ||
      text("TIER") !== policy.tier ||
      text("AUTH_DOMAIN_JOIN") !== "invite" ||
      text("AUTH_DOMAIN_JOIN_SOURCE") !== undefined ||
      text("AUTH_PROVIDERS") !== values.AUTH_PROVIDERS ||
      (text("AUTH_DOMAINS") ?? "") !== (values.AUTH_DOMAINS ?? "") ||
      text("EMAIL_CODE_DOMAIN") !== (policy.domainCodes ? "on" : undefined) ||
      !features.includes("spaces") ||
      !features.includes(
        policy.tier === "business" ? "sync_google" : "sync_frozen",
      ) ||
      features.includes("bus") !== spec(f.role).bus
    )
      return null;
  }
  let predecessorRow: number | null = null;
  if (f.role_state === "preparing") {
    if (!f.replaces_id) return null;
    const prev = await readLive(db, f.replaces_id, now);
    if (
      !prev ||
      prev.role !== f.role ||
      (prev.topology !== f.topology &&
        !(prev.topology === "dedicated" && f.topology === "shared")) ||
      prev.slug === f.slug ||
      prev.role_state !== "retained" ||
      prev.repair !== "replace" ||
      JSON.stringify(policyFor(prev.role, prev.vars, prev.tier)) !==
        JSON.stringify(policy)
    )
      return null;
    // R26 revoke-only rotated the key, proved an admin session, checked the
    // tenant prerequisites and revoked all PATs. Acceptance alone proves none.
    predecessorRow = prev.row_version;
    const proof =
      f.topology === "shared"
        ? await db.prepare(successorProof).bind(f.install_id, current).first()
        : await db
            .prepare(`SELECT 1 FROM jobs WHERE install_id=?1 AND kind='redline_creds'
      AND actor_key=?2 AND request_id=?3 AND status='done' AND json_extract(args,'$.revoke')=1`)
            .bind(
              f.install_id,
              f.created_by,
              pendingId(f.install_id, f.generation, current),
            )
            .first();
    if (!proof) return null;
  }
  // R3 and the leased bus runner read installs.version. Ordinary shared
  // maintenance excludes test hooks. Only advance a retained fixture after
  // both the isolated version RPC and the exact tenant health probe agree.
  const advance =
    f.topology === "shared" &&
    f.role_state === "retained" &&
    f.version !== current;
  const verify = db
    .prepare(`UPDATE staging_fixtures AS f SET verified_version=?2,
    progress_at=CASE WHEN verified_version IS NOT ?2 THEN ?1 ELSE progress_at END,
    verified_at=?1, verified_row_version=?3+?8,verified_predecessor_row=?7,updated_at=?1 WHERE install_id=?4
      AND role_state=?5 AND operator_hold=0 AND repair IS NULL AND ${MAY_VERIFY}
      AND coalesce(verified_at,0)<=?1 AND ${ENABLED}
      AND EXISTS (SELECT 1 FROM staging_fixture_sets WHERE target=?2 AND revision=?6 AND ${VERIFIED})
      AND EXISTS (SELECT 1 FROM installs WHERE id=?4 AND row_version=?3)
      AND (f.topology='dedicated' OR EXISTS (SELECT 1 FROM ${REGISTERED_SHARED} AND f.install_id=?4))
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE install_id=?4 AND status IN ('queued','running'))
    RETURNING install_id`)
    .bind(
      now,
      current,
      f.row_version,
      f.install_id,
      f.role_state,
      set.revision,
      predecessorRow,
      Number(advance),
    );
  if (!advance) return (await verify.first()) ? b : null;
  // The verification CAS checks the exact row version and signed create.
  // An intervening hold, active job or lost registration must skip both writes.
  const changes = await db.batch([
    verify,
    db
      .prepare(`UPDATE installs SET version=?1, row_version=row_version+1
      WHERE id=?2 AND row_version=?3 AND topology='shared' AND test_hooks=1 AND changes()=1`)
      .bind(current, f.install_id, f.row_version),
  ]);
  return changes.every((r) => r.meta.changes === 1) ? b : null;
}

type SetupResult =
  | { status: "blocked" | "observe" }
  | {
      status: "active";
      target: string;
      isolated: boolean;
      required: Set<Role>;
      set: RoleSet;
      active: Bindings;
    };

async function setupFixtures(
  env: FixtureEnv,
  now: number,
  options: { manifest?: unknown } = {},
): Promise<SetupResult> {
  const target = env.CF_VERSION_METADATA?.tag?.replace(/^v(?=\d)/, "");
  if (
    env.OA_ENV !== "staging" ||
    !stable(target) ||
    env.CF_VERSION_METADATA?.tag !== "v" + target
  )
    return { status: "blocked" };
  const db = env.PLATFORM_DB;
  const mode = await fixtureMode(db, target);
  if (mode === "blocked") return { status: mode };
  const isolated = env.REDLINE_SHARED_RUNS === "1";
  let required: Set<Role>;
  try {
    required = retainedRoles(isolated, options.manifest);
  } catch (e) {
    // A prior successful scan must not survive a missing or invalid consumer.
    if (mode === "active")
      await db
        .prepare(`UPDATE staging_fixture_sets
      SET prepared=NULL,prepared_at=NULL,updated_at=?1
      WHERE target=?2 AND updated_at<=?1 AND ${ENABLED}`)
        .bind(now, target)
        .run();
    throw e;
  }
  if (mode === "observe") {
    const { results } = await db
      .prepare(`SELECT slug,version,topology FROM installs
      WHERE test_hooks=1 AND slug IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify([...required]))
      .all<{ slug: string; version: string; topology: string }>();
    console.log(
      "staging fixture observation",
      target,
      results.length,
      required.size,
      results.filter((i) => i.version === target).length,
    );
    return { status: mode };
  }
  const set = await targetSet(db, target, now);
  if (!set) return { status: "blocked" };
  const active = checkSet(set.bindings, new Set());
  return { status: "active", target, isolated, required, set, active };
}

// DB-only setup + role enrollment for zone-routed callers (oa-s-provisioning).
// Never issues public /healthz probes or invalidates scheduler-owned proofs.
export async function ensureFixtures(
  env: FixtureEnv,
  now: number,
  options: { manifest?: unknown } = {},
): Promise<"blocked" | "observe" | "active"> {
  const setup = await setupFixtures(env, now, options);
  if (setup.status !== "active") return setup.status;
  const db = env.PLATFORM_DB;
  await Promise.all(
    roles.map(async (role) => {
      if (!setup.active[role] && setup.required.has(role)) {
        try {
          await enroll(db, role, now);
        } catch {
          console.warn("staging fixture enrollment failed", role);
        }
      }
    }),
  );
  return "active";
}

export async function reconcileFixtures(
  env: FixtureEnv,
  now: number,
  options: { probe?: Probe; manifest?: unknown } = {},
): Promise<Activity> {
  const setup = await setupFixtures(env, now, options);
  if (setup.status !== "active") return setup.status;
  const db = env.PLATFORM_DB;
  const { target, isolated, required, set, active } = setup;
  const selected: Bindings = {};
  let complete = true;
  const prepare = async (role: Role) => {
    try {
      if (!active[role] && required.has(role)) await enroll(db, role, now);
      const { results } = await db
        .prepare(`SELECT * FROM staging_fixtures
        WHERE role=?1 AND role_state IN ('preparing','retained') ORDER BY generation DESC`)
        .bind(role)
        .all<Fixture>();
      const old = results.find((f) => f.role_state === "retained");
      const original = active[role];
      if (
        (original &&
          (old?.install_id !== original.installId ||
            old.generation !== original.generation)) ||
        (old && (!isRole(old.role) || !validBinding(role, bindingOf(old))))
      ) {
        complete = false;
        return;
      }
      // Run-owned roles have no retained dependency. Preserve any old
      // physical generation for rollback without probing or retiring it.
      if (isolated && (role === "rl-a" || role === "rl-b")) {
        if (old) selected[role] = bindingOf(old);
        return;
      }
      if (!required.has(role)) {
        if (!old) return;
        // The second scan can remove only after the first was itself
        // complete. Active leases are checked again by the publication CAS.
        if (
          old.unreferenced_at !== null &&
          now - old.unreferenced_at >= DAY &&
          results.length === 1
        )
          return;
        if (original) {
          selected[role] = original;
          return;
        }
      }
      const f = results[0];
      if (!f) {
        complete = false;
        return;
      }
      const live = await readLive(db, f.install_id, now, true);
      const b =
        live &&
        (await prepareOne(env, live, set, now, options.probe ?? publicProbe));
      if (b) selected[role] = b;
      else {
        complete = false;
        // Invalidate only our own or older proof. A failed public read must
        // never leave a recently prepared but now wrong identity selectable.
        await db
          .prepare(`UPDATE staging_fixtures AS f SET verified_at=NULL
          WHERE install_id=?2 AND verified_at<=?1 AND ${IDLE} AND ${ENABLED}`)
          .bind(now, f.install_id)
          .run();
      }
    } catch {
      complete = false;
      console.warn("staging fixture verification failed", role);
      await db
        .prepare(`UPDATE staging_fixtures AS f SET verified_at=NULL
        WHERE role=?2 AND verified_at<=?1 AND ${IDLE} AND ${ENABLED}`)
        .bind(now, role)
        .run();
    }
  };
  // Smoke's install gets the first Workflow slot even under a fleet wake.
  await prepare("rl-a");
  await Promise.all(roles.filter((r) => r !== "rl-a").map(prepare));
  const prepared = JSON.stringify(
    Object.fromEntries(
      roles.filter((r) => selected[r]).map((r) => [r, selected[r]]),
    ),
  );
  if (complete) checkSet(prepared, required);
  const statements = [
    db
      .prepare(`UPDATE staging_fixture_sets SET prepared=?1, prepared_at=?2, updated_at=?3
      WHERE target=?4 AND revision=?5 AND updated_at<=?3 AND ${ENABLED} AND ${VERIFIED}`)
      .bind(
        complete ? prepared : null,
        complete ? now : null,
        now,
        target,
        set.revision,
      ),
    // A reference always cancels a prior removal even if a probe failed.
    db
      .prepare(`UPDATE staging_fixtures SET unreferenced_at=NULL,last_scan_at=?1
      WHERE role_state='retained' AND role IN (SELECT value FROM json_each(?2))
        AND coalesce(last_scan_at,0)<=?1 AND ${ENABLED}`)
      .bind(now, JSON.stringify([...required])),
  ];
  if (complete)
    statements.push(
      db
        .prepare(`UPDATE staging_fixtures SET
    unreferenced_at=coalesce(unreferenced_at,?1),last_scan_at=?1
    WHERE role_state='retained' AND role IN (SELECT value FROM json_each(?5))
      AND role NOT IN (SELECT value FROM json_each(?2))
      AND coalesce(last_scan_at,0)<?1 AND ${ENABLED}
      AND EXISTS (SELECT 1 FROM staging_fixture_sets WHERE prepared_at=?1 AND target=?3 AND revision=?4)`)
        .bind(
          now,
          JSON.stringify([...required]),
          target,
          set.revision,
          JSON.stringify(optionalRoles),
        ),
    );
  const [written] = await db.batch(statements);
  return complete && written.meta.changes === 1 ? "ready" : "pending";
}
