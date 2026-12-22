// Shared by the scheduler and the authenticated staging runner. No network,
// lifecycle transition or authority to delete anything in this module.
import { canonicalJson } from "@oa/provision/jobs";
import { isInstallId, isPlatformPrincipalId } from "@oa/provision/names";
import { compareVersions } from "@oa/provision/versions";
import {
  isRole,
  type Role,
  requiredRoles,
  roles,
  slugFor,
  spec,
} from "../../../../scripts/ci/cloud-fixture-manifest.js";

export {
  consumers,
  isRole,
  type Role,
  requiredRoles,
  roles,
  slugFor,
  spec,
} from "../../../../scripts/ci/cloud-fixture-manifest.js";

export const STAGING_APP = "open-artifacts-staging.app";
export const STAGING_CONTENT = "open-artifacts-staging.page";
export const FIXTURE_ACTOR = "system:staging-fixtures";
export const REHEARSED = "staging_fixtures_rehearsed:v1";
export const EXPIRY_SWITCH = "staging_fixture_expiry_enabled:v1";
export const BUS_TEST_SUSPENSION = "red-line hosted bus (#1954)";
export const MAX_HOPS = 4;
export const DAY = 86_400_000;
export const STALE_MS = 20 * 60_000;
export const stable = (v: unknown): v is string =>
  typeof v === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v);

export interface Binding {
  installId: string;
  generation: number;
  slug: string;
  topology: "dedicated" | "shared";
  testDomain: string;
}
export type Bindings = Partial<Record<Role, Binding>>;
export interface RoleSet {
  target: string;
  published_target: string | null;
  revision: number;
  bindings: string;
  prepared: string | null;
  prepared_at: number | null;
}

export function validBinding(role: Role, b: Binding): boolean {
  return (
    !!b &&
    isInstallId(b.installId) &&
    !isPlatformPrincipalId(b.installId) &&
    Number.isSafeInteger(b.generation) &&
    b.generation > 0 &&
    b.slug === slugFor(role, b.generation) &&
    b.testDomain === spec(role).testDomain &&
    (b.topology === "dedicated" || b.topology === "shared")
  );
}

export function checkSet(text: string, required = requiredRoles()): Bindings {
  const items = JSON.parse(text) as Bindings;
  const ids = new Set<string>();
  for (const [k, item] of Object.entries(items)) {
    if (!isRole(k) || !validBinding(k, item) || ids.has(item.installId))
      throw new Error("invalid fixture binding");
    ids.add(item.installId);
  }
  for (const key of required)
    if (!items[key]) throw new Error("incomplete role set");
  return items;
}

// The existing verified mark comes from the platform deploy after all
// readbacks. Verify the DB independently via its staging canary and hosts.
// Only a successful combined 06/06b rehearsal can enable mutations.
export const STAGING_DB = `EXISTS (
  SELECT 1 FROM installs WHERE slug='canary'
  AND app_host='canary.${STAGING_APP}' AND content_host='canary.${STAGING_CONTENT}'
  AND state='active' AND test_hooks=0
)`;
export const ENABLED = `${STAGING_DB} AND EXISTS (
  SELECT 1 FROM platform_state WHERE key='${REHEARSED}' AND value>0
)`;
// The combined rehearsal permits signed role maintenance. Automatic cleanup
// additionally needs an explicit opt-in, including on every renewed claim.
export const EXPIRY_ENABLED = `${ENABLED} AND EXISTS (
  SELECT 1 FROM platform_state WHERE key='${EXPIRY_SWITCH}' AND value=1
)`;
export const VERIFIED = `EXISTS (SELECT 1 FROM platform_state
  WHERE key='platform_verified:' || staging_fixture_sets.target)`;

// "runs" covers only a signed release gate on a workspace it created itself.
// "interactive" covers only a signed test-install on a t-* workspace it created
// itself. Neither touches a retained role, so they need the staging database
// and a verified release, not the replacement rehearsal. The committed staging
// switches REDLINE_SHARED_RUNS and REDLINE_SHARED_INTERACTIVE turn them on.
// Roles and expiry keep their markers.
export async function fixtureMode(
  db: D1Database,
  version: string,
  duty: "roles" | "expiry" | "runs" | "interactive" = "roles",
) {
  if (!stable(version)) return "blocked";
  const gate = {
    roles: ENABLED,
    expiry: EXPIRY_ENABLED,
    runs: STAGING_DB,
    interactive: STAGING_DB,
  }[duty];
  const r = await db
    .prepare(`SELECT (${gate}) AS enabled
    WHERE ${STAGING_DB} AND EXISTS (SELECT 1 FROM platform_state WHERE key='platform_verified:' || ?1)`)
    .bind(version)
    .first<{ enabled: number }>();
  return !r ? "blocked" : r.enabled === 1 ? "active" : "observe";
}

export const readSet = (db: D1Database) =>
  db
    .prepare("SELECT * FROM staging_fixture_sets WHERE environment='staging'")
    .first<RoleSet>();

/** Coalesce interleaving wakes and ticks. A stale isolate can never lower the target. */
export async function targetSet(
  db: D1Database,
  target: string,
  now: number,
): Promise<RoleSet | null> {
  const prev = await readSet(db);
  if (prev && compareVersions(prev.target, target) > 0) return null;
  if (prev?.target === target) return prev;
  return db
    .prepare(`INSERT INTO staging_fixture_sets (environment,target,updated_at)
    VALUES ('staging',?1,?2)
    ON CONFLICT(environment) DO UPDATE SET target=?1, prepared=NULL, prepared_at=NULL, updated_at=?2
    WHERE target=?3 RETURNING *`)
    .bind(target, now, prev?.target ?? null)
    .first<RoleSet>();
}

// Guard against active leases even while waiting to promote a replacement.
// Expired rows are history, never resurrected or transferred to another id.
export const IDLE = `NOT EXISTS (SELECT 1 FROM staging_fixture_leases l
  WHERE l.install_id=f.install_id AND l.generation=f.generation
  AND l.released_at IS NULL AND l.expires_at>?1)`;

// A long-lived browser session must not block a read-only health check of
// the same generation. Every job, removal and successor still requires IDLE.
export const MAY_VERIFY = `(${IDLE} OR (f.role='rl-agents' AND f.role_state='retained'
  AND NOT EXISTS (SELECT 1 FROM staging_fixture_leases l
    WHERE l.install_id=f.install_id AND l.generation=f.generation
      AND l.released_at IS NULL AND l.expires_at>?1 AND l.purpose<>'member')))`;

// Always validate the complete logical manifest, including both app roles.
// In isolated mode the runner leases those two from its signed attempt.
export function retainedRoles(isolated: boolean, scan?: unknown) {
  const required = requiredRoles(scan);
  if (isolated) {
    required.delete("rl-a");
    required.delete("rl-b");
  }
  return required;
}

export const optionalRoles = roles.filter((role) => {
  const r = spec(role);
  return "optional" in r && r.optional;
});

// Used by R2, R3, R5, R15, R26 and the worker's independent recheck.
// Once a set is published the bootstrap slug can never grant reach again,
// even when an optional role has gone away.
export const ACTIVE_MEMBER = `(
  (NOT EXISTS (SELECT 1 FROM staging_fixture_sets WHERE revision>0)
    AND st.slug='rl-agents' AND NOT EXISTS (SELECT 1 FROM staging_fixtures f
      WHERE f.role='rl-agents' AND f.generation=1 AND (f.install_id<>st.install_id OR f.role_state<>'retained')))
  OR EXISTS (SELECT 1 FROM staging_fixture_sets s JOIN staging_fixtures f
    ON f.install_id=st.install_id AND f.role='rl-agents' AND f.role_state='retained'
    WHERE s.environment='staging' AND s.revision>0 AND f.slug=st.slug
      AND f.install_id=json_extract(s.bindings,'$."rl-agents".installId')
      AND f.slug=json_extract(s.bindings,'$."rl-agents".slug')
      AND f.generation=json_extract(s.bindings,'$."rl-agents".generation')
      AND st.app_host=f.slug||'.${STAGING_APP}' AND st.content_host=f.slug||'.${STAGING_CONTENT}')
) AND st.test_hooks=1`;

interface FixtureClaim {
  lease_id: string;
  expires_at: number;
  created_by: string;
  install_id: string;
  signup_id: string | null;
  slug: string;
  role: Role;
  generation: number;
  topology: Binding["topology"];
  role_state: "retained" | "preparing";
}

export interface Fixture extends FixtureClaim {
  replaces_id: string | null;
  operator_hold: number;
  migration_held: number;
  unreferenced_at: number | null;
  last_scan_at: number | null;
  repair: string | null;
  verified_version: string | null;
  verified_at: number | null;
  verified_row_version: number | null;
}

// Same canonical claim as open-artifacts#5065. The public pin before
// that release lacks the staging route in SystemRouteKey. Original 0008
// installs use their audited null signup, never a synthesized signup id.
export async function fixtureUpgradeHash(
  f: FixtureClaim,
  from: string,
  to: string,
) {
  const lease = {
    environment: "staging",
    installId: f.install_id,
    signupId: f.signup_id,
    slug: f.slug,
    topology: f.topology,
    createdBy: f.created_by,
    generation: f.generation,
    leaseId: f.lease_id,
    expiresAt: f.expires_at,
    roleState: f.role_state,
    role: f.role,
  };
  // The pinned contract's root brings the entire schema runtime into the
  // scheduler. Its job hash is SHA-256 over this canonical envelope.
  return fixtureJobHash(f.install_id, { kind: "upgrade", lease, from, to });
}

/** PR 03's canonical staging-fixtures envelope, without a schema runtime. */
export async function fixtureJobHash(installId: string, body: unknown) {
  const data = canonicalJson({
    route: FIXTURE_ACTOR,
    installId,
    body,
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(data),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export const bindingOf = (f: Fixture): Binding => ({
  installId: f.install_id,
  generation: f.generation,
  slug: f.slug,
  topology: f.topology,
  testDomain: spec(f.role).testDomain,
});

// Recheck the two independent records at every write. Even the original
// staging pair (0008) needs the immutable successful hosted create audit.
export const PROVEN = `f.purpose='redline' AND f.role IN ('rl-a','rl-b','rl-busa','rl-busb','rl-agents')
  AND f.slug=CASE f.generation WHEN 1 THEN f.role ELSE f.role||'-g'||f.generation END
  AND st.source='admin' AND st.owner_sub IS NULL
  AND st.test_hooks=1 AND st.slug=f.slug AND i.topology=f.topology
  AND st.app_host=f.slug||'.${STAGING_APP}' AND st.content_host=f.slug||'.${STAGING_CONTENT}'
  AND st.signup_id IS f.signup_id
  AND ((f.provenance='hosted-ops' AND f.role IN ('rl-a','rl-b') AND f.generation=1
      AND f.signup_id IS NULL AND EXISTS (SELECT 1 FROM hosted_audit a
        WHERE a.action='create.active' AND a.install_id=f.install_id))
    OR (f.provenance='create' AND EXISTS (SELECT 1 FROM signups s JOIN jobs j ON j.id=s.signup_id
      WHERE s.install_id=f.install_id AND s.signup_id=f.signup_id AND s.status='ready'
        AND s.owner_sub IS NULL AND s.source='admin' AND s.test_hooks=1 AND s.slug=f.slug
        AND s.topology=f.topology AND j.kind='create' AND j.install_id=f.install_id
        AND j.signup_id=s.signup_id AND j.actor_key=f.created_by AND j.status='done'
        AND j.actor_kind IN ('oidc','admin','token'))))`;
export const FIXTURES = `staging_fixtures f JOIN installs i ON i.id=f.install_id
  JOIN install_status st ON st.install_id=f.install_id`;
export const RUNNABLE = `${PROVEN} AND f.operator_hold=0 AND st.state='active'
  AND st.install_state='active' AND st.serving_mode='serving'
  AND coalesce(st.lease_until,0)<=?1 AND st.active_job_id IS NULL`;
export const pendingId = (id: string, generation: number, version: string) =>
  `fixture-proof-${id}-${generation}-${version.replaceAll(".", "_")}`;
// A shared successor needs a completed revoke-only proof on this exact
// signup and target. Repeat it in the swap batch before retiring the old
// generation. Once published, later Worker releases use normal readback.
export const successorProof = `SELECT 1 FROM staging_fixtures f JOIN jobs j
  ON j.install_id=f.install_id AND j.signup_id=f.signup_id
  WHERE (f.install_id=?1 AND f.role_state='preparing' AND f.topology='shared')
    AND (f.prepared_for=?2 AND f.replaces_id IS NOT NULL AND f.generation>1)
    AND (j.workflow='manage_install' AND j.kind='redline_creds' AND j.status='done')
    AND (j.actor_kind='oidc' AND j.actor_key=f.created_by AND j.sealed IS NULL)
    AND j.request_id='fixture-proof-'||f.install_id||'-'||f.generation||'-'||replace(f.prepared_for,'.','_')
    AND (json_type(j.args,'$.revoke')='true' AND json_type(j.args,'$.hookKeyOnly') IS NULL
      AND json_type(j.args,'$.recipientKey') IS NULL)`;
const compact = (v: string) =>
  v
    .split(".")
    .map((x) => Number(x).toString(36))
    .join("_");
export const hopId = (
  id: string,
  generation: number,
  from: string,
  to: string,
) => `hop-${id}-${generation.toString(36)}-${compact(from)}-${compact(to)}`;

// A generated host gains the staging bus only for this exact registration.
// The allowlist for ordinary creates and updates is unchanged.
export async function generatedRole(
  db: D1Database,
  installId: string,
  slug: string,
  topology: "dedicated" | "shared" = "dedicated",
): Promise<Role | null> {
  const match = /^(rl-(?:a|b|busa|busb|agents))-g([1-9]\d*)$/.exec(slug);
  if (!match || !isRole(match[1]) || Number(match[2]) < 2) return null;
  const row = await db
    .prepare(`SELECT 1 FROM staging_fixtures f
    JOIN signups s ON s.signup_id=f.signup_id JOIN jobs j ON j.id=s.signup_id
    WHERE f.install_id=?1 AND f.role=?2 AND f.generation=?3 AND f.slug=?4
    AND f.provenance='create' AND f.environment='staging' AND f.topology=?5 AND (f.topology='dedicated'
      OR (f.topology='shared' AND f.role IN ('rl-busa','rl-busb','rl-agents')))
    AND f.role_state IN ('preparing','retained') AND f.replaces_id IS NOT NULL
    AND s.test_hooks=1 AND s.slug=f.slug AND s.source='admin' AND s.owner_sub IS NULL
    AND (s.install_id IS NULL OR s.install_id=f.install_id) AND s.topology=f.topology
    AND j.signup_id=f.signup_id AND j.install_id=f.install_id
    AND j.actor_kind='oidc' AND j.actor_key=f.created_by AND j.kind='create' AND ${ENABLED}`)
    .bind(installId, match[1], Number(match[2]), slug, topology)
    .first();
  return row ? match[1] : null;
}
