// Staging-only evidence shared by admission, the scheduler, its read-only
// monitor and ManageInstall. No schema runtime on the scheduler import path.
import {
  isInstallId,
  isPlatformPrincipalId,
  isValidSlug,
  PLATFORM_PRINCIPAL_IDS,
  STAGING_TEST_DOMAIN,
} from "@oa/provision/names";
import { ULID_RE } from "@oa/provisioning-contract/constants";
import {
  PURGE_MAX_TRIES,
  SYSTEM_ACTOR,
} from "@oa/provisioning-contract/system";
import {
  DAY,
  EXPIRY_ENABLED,
  FIXTURE_ACTOR,
  fixtureJobHash,
  IDLE,
  optionalRoles,
  requiredRoles,
  roles,
  STAGING_APP,
  STAGING_CONTENT,
  STAGING_DB,
  stable,
  VERIFIED,
} from "./fixture-registry.js";

export const STAGING_ORIGIN = `https://api.${STAGING_APP}`;
// The immutable GitHub repository ID of open-artifacts-ai/open-artifacts-cloud.
// The test-install suffix is a signed create run and public-key fingerprint.
// Never persist the owner key or send a creator identity in jobs.args.
export const REDLINE_ACTOR = "oidc:1444667242";
const TEST_INSTALL = REDLINE_ACTOR + ":test-install:";
export const RUN_MS = 2 * 60 * 60_000;
export const LEGACY_MS = 7 * DAY;
export const DISPOSABLE_GRACE_MS = 10 * 60_000;
export const MAX_ATTEMPTS = PURGE_MAX_TRIES;
export const EXPIRY_CONCURRENCY = 3;
export const EXPIRY_TICK_MS = 120_000;
export function expiryVersion(env: {
  CF_VERSION_METADATA?: { tag?: string };
}): string | null {
  const tag = env.CF_VERSION_METADATA?.tag;
  return tag?.startsWith("v") && stable(tag.slice(1)) ? tag.slice(1) : null;
}
export const FIXTURE_OWNER = `fixture-owner@${STAGING_TEST_DOMAIN}`;
export const REDLINE_OWNER = `redline-owner@${STAGING_TEST_DOMAIN}`;
export const TEST_ADMIN = "admin:rl-test-admin@test.invalid";
const names = (values: string[]) =>
  values.map((v) => `'${v}'`).join(",") || "NULL";
export const KEEP = [
  ...roles,
  "canary",
  "leo",
  "leo-1click",
  "m2-walk",
  "mt-stage1-a",
];

// Never expand rl-* or mt-* wholesale. A dedicated test bundle must also
// have the server-stamped test domain. A shared App has no hooks, so it
// needs a privileged create with the reserved test owner and exact signup.
export const disposableName = (slug: string) =>
  isValidSlug(slug) &&
  /^(?:t-|rl-n-|mt-test-)/.test(slug) &&
  !KEEP.includes(slug);

export type ExpiryPhase = "delete" | "purge" | "discard";
export type ExpiryRow = {
  install_id: string;
  signup_id: string | null;
  slug: string;
  created_by: string;
  purpose: string;
  topology: "dedicated" | "shared";
  role: string | null;
  role_state: "disposable" | "retiring";
  run_id: string | null;
  generation: number;
  lease_id: string;
  expires_at: number;
  expiry_started_at: number | null;
  actor_kind: "admin" | "token" | "oidc";
  create_status: "done" | "failed";
  install_state: string | null;
  state: string;
  version: string | null;
  deleted_at: number | null;
  purge_at: number | null;
  phase: ExpiryPhase;
  tries: number;
  release: string;
};

export function expiryClaim(f: ExpiryRow) {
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
    ...(f.role_state === "disposable" ? { runId: f.run_id } : { role: f.role }),
  };
  return { kind: f.phase, lease };
}

export const expiryHash = (f: ExpiryRow) =>
  fixtureJobHash(f.install_id, expiryClaim(f));
export const expiryRequest = (f: ExpiryRow) =>
  `ttl-${f.install_id}-${f.generation}-${f.phase}-${f.tries}`;
export const expiryArgs = (f: ExpiryRow) =>
  JSON.stringify({
    generation: f.generation,
    leaseId: f.lease_id,
    expiresAt: f.expires_at,
    attempt: f.tries,
    release: f.release,
  });

export function validExpiry(f: ExpiryRow): boolean {
  return (
    isInstallId(f.install_id) &&
    !isPlatformPrincipalId(f.install_id) &&
    (f.signup_id === null || ULID_RE.test(f.signup_id)) &&
    isValidSlug(f.slug) &&
    stable(f.release) &&
    Number.isSafeInteger(f.tries) &&
    f.tries >= 0 &&
    (f.actor_kind !== "token" || ULID_RE.test(f.created_by.slice(6))) &&
    Number.isSafeInteger(f.generation) &&
    f.generation > 0 &&
    /^[A-Za-z0-9_-]{1,128}$/.test(f.lease_id) &&
    Number.isSafeInteger(f.expires_at) &&
    f.expires_at >= 0 &&
    (f.role_state === "retiring" ||
      (disposableName(f.slug) &&
        !!f.run_id &&
        /^[A-Za-z0-9_-]{1,128}$/.test(f.run_id))) &&
    (!f.created_by.startsWith(TEST_INSTALL) ||
      (f.created_by.split(":")[3] === f.run_id &&
        /^\d{1,32}:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(
          f.created_by.slice(TEST_INSTALL.length),
        )))
  );
}

// One signed attempt's own workspace, registered at its create (the identity
// columns are immutable). Its teardown is part of the gate, so it does not wait
// for the switch that lets the scheduler expire anything else. DUE still checks
// the owner, holds, leases and signup at every step.
export const RUN_OWNED = `(f.environment='staging' AND f.provenance='create' AND f.purpose='run'
  AND f.topology='shared' AND f.role_state='disposable' AND f.role IS NULL
  AND f.created_by='${REDLINE_ACTOR}' AND f.slug IN ('rl-n-a-'||f.run_id,'rl-n-b-'||f.run_id,'rl-n-'||f.run_id))`;
export const EXPIRY_ALLOWED = `((${EXPIRY_ENABLED}) OR (${STAGING_DB} AND ${RUN_OWNED}))`;

// c is always the first create. A retry can only supply the outcome of that
// same signup on that same physical install. Before reserve, s.install_id
// may be NULL. The view falls back to the job's signup in that case.
const SOURCE = `install_status st
  LEFT JOIN installs i ON i.id=st.install_id
  LEFT JOIN signups s ON s.signup_id=st.signup_id
  LEFT JOIN jobs c ON c.id=s.signup_id AND c.kind='create' AND c.workflow='provision_install'
    AND c.signup_id=s.signup_id AND c.install_id=st.install_id
  LEFT JOIN jobs result ON result.id=s.job_id AND result.install_id=st.install_id
    AND result.signup_id=s.signup_id AND (result.id=c.id OR result.kind='retry')`;
const CANDIDATE = `(st.slug GLOB 't-?*' OR st.slug GLOB 'rl-n-?*' OR st.slug GLOB 'mt-test-?*')
    AND st.slug NOT IN (${names(KEEP)})`;
// Filter malformed identities before LIMIT. One corrupt row must neither
// authorize an operation nor displace a later, healthy candidate from a page.
const ULID = (id: string) => `(length(${id})=26 AND ${id} GLOB '[0-7]*'
  AND ${id} NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*')`;
const IDENTITY = `length(st.install_id)=12 AND st.install_id GLOB 'i*'
  AND st.install_id NOT GLOB '*[^a-z0-9]*' AND st.install_id NOT IN (${names([...PLATFORM_PRINCIPAL_IDS])})
  AND length(st.slug)<=32 AND st.slug NOT GLOB '*[^a-z0-9-]*' AND st.slug NOT GLOB '*-'`;
const ORIGINS = `(i.id IS NULL OR (i.app_host=st.slug||'.${STAGING_APP}' AND i.content_host=st.slug||'.${STAGING_CONTENT}'))`;
const OWNED = `${IDENTITY} AND ${ULID("s.signup_id")}
  AND st.source='admin' AND st.owner_sub IS NULL AND s.source='admin' AND s.owner_sub IS NULL
  AND s.slug=st.slug AND s.test_hooks=st.test_hooks AND s.send_welcome=0
  AND ((s.install_id=st.install_id AND (i.id IS NULL OR i.topology=s.topology))
    OR (s.install_id IS NULL AND i.id IS NULL AND s.status='failed'))
  AND c.status IN ('done','failed')
  AND ((result.status='done' AND s.status='ready' AND i.id IS NOT NULL)
    OR (result.status='failed' AND s.status='failed'))
  AND ${ORIGINS}`;
// Shared test hooks are only eligible on an already registered red-line
// attempt. No name match or inferred legacy activity can enroll one.
// Group the shared registration checks so discovery and renewal can nest
// this predicate below D1's expression depth limit.
const SHARED_RUN = `s.topology='shared' AND c.actor_kind='oidc' AND c.actor_key='${REDLINE_ACTOR}'
  AND (i.id IS NULL OR (i.inputs_hash=s.signup_id AND i.rl_ns<0 AND i.d1_id IS NULL AND i.kv_id IS NULL))
  AND EXISTS (SELECT 1 FROM staging_fixtures r WHERE
    ((r.install_id=st.install_id AND r.signup_id=s.signup_id AND r.environment='staging')
    AND (r.topology='shared' AND r.role_state='disposable' AND r.role IS NULL))
    AND (r.provenance='create' AND r.purpose='run' AND r.created_by=c.actor_key AND r.slug=st.slug)
    AND (r.slug IN ('rl-n-a-'||r.run_id,'rl-n-b-'||r.run_id,'rl-n-'||r.run_id)
    AND r.run_id NOT GLOB '*[^0-9-]*' AND r.run_id GLOB '[1-9]*-[1-9]*')
    AND (r.run_id NOT GLOB '*-*-*' AND length(r.run_id)-instr(r.run_id,'-')<=8))`;
const ADMIN_CREATE = `((c.actor_kind='admin' AND c.actor_key GLOB 'admin:?*@?*.?*')
    OR (c.actor_kind='token' AND c.actor_key='token:'||c.token_id AND ${ULID("c.token_id")}))`;
const RUN = `substr(c.actor_key,${TEST_INSTALL.length + 1},length(c.actor_key)-${TEST_INSTALL.length + 44})`;
const TEST_INSTALL_CREATE = `(c.actor_kind='oidc' AND c.actor_key GLOB '${TEST_INSTALL}*')
  AND (length(${RUN}) BETWEEN 1 AND 32 AND ${RUN} NOT GLOB '*[^0-9]*')
  AND (substr(c.actor_key,-44,1)=':' AND substr(c.actor_key,-43) NOT GLOB '*[^A-Za-z0-9_-]*')
  AND substr(c.actor_key,-1) GLOB '[AEIMQUYcgkosw048]'`;
// A signed t-* create must have its original registration even on a
// failed provision. Never backfill or adopt an unregistered shared test.
const SHARED_INTERACTIVE = `s.topology='shared' AND ${TEST_INSTALL_CREATE}
  AND (i.id IS NULL OR (i.inputs_hash=s.signup_id AND i.rl_ns<0 AND i.d1_id IS NULL AND i.kv_id IS NULL))
  AND EXISTS (SELECT 1 FROM staging_fixtures r WHERE
    ((r.install_id=st.install_id AND r.signup_id=s.signup_id AND r.environment='staging')
    AND (r.topology='shared' AND r.role_state='disposable' AND r.role IS NULL))
    AND (r.provenance='create' AND r.purpose='interactive' AND r.created_by=c.actor_key AND r.slug=st.slug)
    AND (r.slug GLOB 't-?*' AND r.run_id=${RUN}))`;
const TEST_BUNDLE = `s.test_hooks=1 AND (s.topology='dedicated' OR (${SHARED_RUN}) OR (${SHARED_INTERACTIVE}))
  AND json_extract(CASE WHEN json_valid(s.vars) THEN s.vars END,'$.TEST_DOMAIN')='${STAGING_TEST_DOMAIN}'`;
// Shared identity for signed, registered creates. Teardown can also
// reopen an allocation left behind by a failed create.
const REGISTERED_IDENTITY = `staging_fixtures f
  JOIN installs i ON i.id=f.install_id AND i.inputs_hash=f.signup_id AND i.slug=f.slug
  JOIN signups s ON s.signup_id=f.signup_id AND s.install_id=i.id AND s.slug=f.slug
  JOIN jobs c ON c.id=s.signup_id AND c.install_id=i.id AND c.signup_id=s.signup_id
  JOIN install_lifecycle l ON l.install_id=i.id
  WHERE ((f.environment='staging' AND f.provenance='create'
    AND i.topology='shared' AND f.topology='shared' AND s.topology='shared')
    AND (i.test_hooks=1 AND s.test_hooks=1 AND i.rl_ns<0 AND i.d1_id IS NULL AND i.kv_id IS NULL))
    AND ((i.app_host=f.slug||'.${STAGING_APP}' AND i.content_host=f.slug||'.${STAGING_CONTENT}'
    AND s.source='admin' AND s.owner_sub IS NULL AND s.send_welcome=0)
    AND (l.source='admin' AND l.owner_sub IS NULL
    AND c.kind='create' AND c.workflow='provision_install' AND c.actor_kind='oidc'
    AND c.actor_key=f.created_by))
    AND ((f.purpose='redline' AND f.role IN ('rl-busa','rl-busb','rl-agents')
      AND f.run_id IS NULL AND f.role_state IN ('retained','preparing','retiring')
      AND f.slug=CASE f.generation WHEN 1 THEN f.role ELSE f.role||'-g'||f.generation END
      AND c.actor_key='${REDLINE_ACTOR}' AND i.owner_email='${REDLINE_OWNER}')
    OR (f.purpose='interactive' AND f.role IS NULL AND f.role_state='disposable'
      AND f.slug GLOB 't-?*' AND f.run_id=${RUN} AND ${TEST_INSTALL_CREATE}
      AND i.owner_email='${FIXTURE_OWNER}'))`;
export const REGISTERED_READY = "c.status='done' AND s.status='ready'";
export const REGISTERED_SHARED = `${REGISTERED_IDENTITY} AND ${REGISTERED_READY}`;
export const REGISTERED_TEARDOWN = `${REGISTERED_IDENTITY} AND
  ((${REGISTERED_READY}) OR (c.status='failed' AND s.status='failed'))`;
// Shared test-install may rotate only its own hook. Use the same live
// registration when accepting, rotating, sealing and consuming the key.
export const interactiveAccess = (now: string) => `${REGISTERED_SHARED}
  AND ((f.purpose='interactive' AND f.operator_hold=0 AND f.migration_held=0)
    AND (f.expiry_started_at IS NULL AND f.lease_id<>'released-'||f.signup_id AND f.expires_at>${now}))
  AND (i.state='active' AND l.serving_mode='serving' AND l.deleted_at IS NULL AND l.suspended_at IS NULL)
  AND ${STAGING_DB}`;
export const interactiveJob = (now: string) => `${interactiveAccess(now)}
  AND (f.install_id=jobs.install_id AND f.signup_id=jobs.signup_id AND f.created_by=jobs.actor_key)
  AND (jobs.kind='redline_creds' AND jobs.actor_kind='oidc' AND json_extract(jobs.args,'$.hookKeyOnly')=1)`;
export const interactiveCredential = (now: string) =>
  `EXISTS (SELECT 1 FROM ${interactiveJob(now)})`;
const REDLINE_CREATE = `c.actor_kind='oidc' AND c.actor_key IN ('${REDLINE_ACTOR}','${TEST_ADMIN}')`;
// SQL equality only, never read either address out. Pre-reserve failures
// still have the signup secret. A blank or missing owner never matches.
const TEST_OWNED = `coalesce(i.owner_email,(SELECT ss.owner_email FROM signup_secret ss WHERE ss.signup_id=s.signup_id)) =
  CASE WHEN s.slug GLOB 'rl-n-?*' THEN '${REDLINE_OWNER}' ELSE '${FIXTURE_OWNER}' END`;
const TEST_AUTHORIZED = `${TEST_OWNED} AND (((
  (st.slug GLOB 'rl-n-?*' AND ${REDLINE_CREATE}) OR
  (st.slug GLOB 't-?*' AND ${TEST_INSTALL_CREATE})
  ) AND ${TEST_BUNDLE}
  OR (${ADMIN_CREATE} AND (st.slug GLOB 'mt-test-?*' OR st.slug GLOB 't-?*')
    AND ((${TEST_BUNDLE}) OR (s.topology='shared' AND s.test_hooks=0
      AND (i.id IS NULL OR (i.inputs_hash=s.signup_id AND i.rl_ns<0 AND i.d1_id IS NULL AND i.kv_id IS NULL)))))))`;
// Only successful, creator-authenticated calls are legacy activity. Health
// probes, cron, the install row's updated_at and a supplied label never count.
const ACTIVITY = `(SELECT max(a.finished_at) FROM jobs a
  WHERE a.install_id=st.install_id AND a.actor_key=c.actor_key AND a.actor_kind=c.actor_kind
  AND a.status='done' AND a.kind IN ('redline_creds','upgrade','rollback','resume','restore','update'))`;
const UNCLASSIFIED = `FROM ${SOURCE} WHERE ${CANDIDATE} AND st.state NOT IN ('deleted','provisioning')
  AND NOT EXISTS (SELECT 1 FROM staging_fixtures existing WHERE existing.install_id=st.install_id)`;
const PROVEN = `(${OWNED} AND ${TEST_AUTHORIZED} AND NOT EXISTS
  (SELECT 1 FROM staging_fixtures other WHERE other.signup_id=st.signup_id AND other.install_id<>st.install_id)
  AND (i.id IS NULL OR (i.topology='dedicated' AND NOT EXISTS (SELECT 1 FROM shared_workspaces sw WHERE sw.install_id=i.id))
    OR (i.topology='shared' AND EXISTS (SELECT 1 FROM shared_workspaces sw WHERE sw.install_id=i.id))))`;

// The registration and every source row are compared again in one statement.
// Start the fallback grace once, at discovery, if history has no timestamp.
export const BACKFILL = `INSERT INTO staging_fixtures
  (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,run_id,
    generation,lease_id,expires_at,last_activity_at,created_at,updated_at)
  SELECT 'staging',st.install_id,s.signup_id,st.slug,c.actor_key,'create','legacy',s.topology,'disposable',
    CASE WHEN ${TEST_INSTALL_CREATE} THEN ${RUN} ELSE s.signup_id END,
    coalesce((SELECT max(generation) FROM staging_fixtures old WHERE old.slug=st.slug),0)+1,
    'legacy-'||s.signup_id,coalesce(${ACTIVITY},?1)+${LEGACY_MS},${ACTIVITY},?1,?1
  ${UNCLASSIFIED} AND ${PROVEN} AND ${EXPIRY_ENABLED} ORDER BY st.created_at,st.install_id LIMIT 20
  ON CONFLICT DO NOTHING`;

export const DISCOVERY = `SELECT count(*) AS missing,
  (SELECT count(*) FROM installs st WHERE ${CANDIDATE} AND st.state<>'deleted'
    AND NOT EXISTS (SELECT 1 FROM install_lifecycle WHERE install_id=st.id)) AS orphans,
  (SELECT count(*) FROM ${SOURCE} JOIN staging_fixtures f ON f.install_id=st.install_id
    WHERE ${CANDIDATE} AND f.role_state='disposable' AND st.state NOT IN ('deleted','provisioning')
      AND NOT coalesce((${PROVEN} AND c.actor_key=f.created_by AND f.slug=st.slug
        AND f.signup_id=st.signup_id AND f.topology=s.topology),0)) AS mismatches,
  count(*) FILTER (WHERE ${PROVEN}) AS proven,
  count(*) FILTER (WHERE ${PROVEN} AND ${ACTIVITY}<=?1-${LEGACY_MS}) AS legacyDue
  ${UNCLASSIFIED}`;

const REGISTERED = `f.role_state='disposable' AND f.role IS NULL AND f.provenance='create'
  AND ${CANDIDATE} AND ${PROVEN} AND c.actor_key=f.created_by AND f.topology=s.topology
  AND f.purpose IN ('legacy','interactive','run')
  AND length(f.run_id) BETWEEN 1 AND 128 AND f.run_id NOT GLOB '*[^A-Za-z0-9_-]*'
  AND (c.actor_key NOT GLOB '${TEST_INSTALL}*' OR f.run_id=${RUN})`;
const DISPOSABLE = `${REGISTERED}
  AND (f.purpose<>'legacy' OR coalesce(${ACTIVITY},f.created_at)+${LEGACY_MS}<=?1)
  AND (f.last_activity_at IS NULL OR f.last_activity_at<=?1-CASE f.purpose
    WHEN 'legacy' THEN ${LEGACY_MS} WHEN 'interactive' THEN ${DAY} ELSE ${RUN_MS} END
    OR (f.purpose='run' AND f.lease_id='released-'||f.signup_id))`;

// The only exception for a former role is PR 06's explicit, completed
// cutover or failed preparation. Active, unpublished and referenced IDs
// are protected, including original pre-signup hosted-ops generations.
const REMOVED = optionalRoles.filter((role) => !requiredRoles().has(role));
const RETIRING = `f.role_state='retiring' AND f.purpose='redline' AND f.retire_at<=?1
  AND f.role IN (${names(roles)}) AND f.slug=CASE f.generation WHEN 1 THEN f.role ELSE f.role||'-g'||f.generation END
  AND st.source='admin' AND st.owner_sub IS NULL AND st.test_hooks=1 AND ${ORIGINS}
  AND ((f.provenance='create' AND ${OWNED} AND f.topology=s.topology AND c.actor_key=f.created_by
      AND ((${REDLINE_CREATE}) OR ${ADMIN_CREATE}))
    OR (f.provenance='hosted-ops' AND f.signup_id IS NULL AND f.generation=1 AND f.role IN ('rl-a','rl-b')
      AND EXISTS (SELECT 1 FROM hosted_audit a WHERE a.install_id=f.install_id AND a.action='create.active'
        AND coalesce(a.actor,'hosted-ops')=f.created_by)))
  AND EXISTS (SELECT 1 FROM staging_fixture_sets WHERE environment='staging' AND ${VERIFIED}
    AND revision>0 AND published_target IS NOT NULL
    AND (EXISTS (SELECT 1 FROM staging_fixtures current
        JOIN install_status live ON live.install_id=current.install_id AND live.signup_id IS current.signup_id
        JOIN installs successor ON successor.id=current.install_id AND successor.topology=current.topology
        JOIN json_each(staging_fixture_sets.bindings) b
          ON b.key=current.role AND json_extract(b.value,'$.installId')=current.install_id
          AND json_extract(b.value,'$.generation')=current.generation
          AND json_extract(b.value,'$.slug')=current.slug AND json_extract(b.value,'$.topology')=current.topology
        WHERE current.role=f.role AND current.role_state='retained' AND current.install_id<>f.install_id
        AND current.verified_version=published_target AND live.state='active' AND live.serving_mode='serving'
        AND successor.state='active' AND successor.slug=current.slug AND live.test_hooks=1
        AND successor.app_host=current.slug||'.${STAGING_APP}' AND successor.content_host=current.slug||'.${STAGING_CONTENT}'
        AND ((current.generation>f.generation)
          OR (f.replaces_id=current.install_id AND f.prepared_for IS NOT NULL)))
      OR (f.role IN (${names(REMOVED)}) AND f.last_scan_at-f.unreferenced_at>=${DAY} AND revision>0)))`;

const SAFE = `f.environment='staging' AND f.operator_hold=0 AND f.migration_held=0
  AND length(f.lease_id) BETWEEN 1 AND 128 AND f.lease_id NOT GLOB '*[^A-Za-z0-9_-]*'
  AND f.expires_at>=0 AND f.expiry_verified_at IS NULL
  AND f.install_id=st.install_id AND f.slug=st.slug AND f.signup_id IS st.signup_id
  AND st.suspended_at IS NULL AND f.expires_at<=?1 AND ${IDLE}
  AND (i.id IS NULL OR (i.topology=f.topology AND i.session_cut IS NULL AND i.state<>'upgrading'))
  AND NOT EXISTS (SELECT 1 FROM staging_fixture_sets x, json_each(x.bindings) b
    WHERE json_extract(b.value,'$.installId')=f.install_id)
  AND NOT EXISTS (SELECT 1 FROM staging_fixture_sets x, json_each(x.prepared) b
    WHERE json_extract(b.value,'$.installId')=f.install_id)
  AND NOT EXISTS (SELECT 1 FROM jobs m WHERE m.install_id=f.install_id
    AND m.status='failed' AND (m.error_code='migration_held' OR (m.kind='update'
      AND json_extract(CASE WHEN json_valid(m.args) THEN m.args END,'$.action') IN ('migrate_to_shared','migrate_to_dedicated')))
    AND NOT EXISTS (SELECT 1 FROM jobs fixed WHERE fixed.install_id=m.install_id
      AND fixed.status='done' AND fixed.kind=m.kind AND fixed.created_at>m.created_at
      AND (m.kind<>'update' OR json_extract(CASE WHEN json_valid(fixed.args) THEN fixed.args END,'$.action')=
        json_extract(CASE WHEN json_valid(m.args) THEN m.args END,'$.action'))))
  AND ((${DISPOSABLE}) OR (${RETIRING}))`;

const PHASE = `CASE
  WHEN result.status='failed' AND s.status='failed' AND st.state='failed' AND i.id IS NULL THEN 'discard'
  WHEN result.status='failed' AND s.status='failed' AND (i.state='creating' OR
    (i.state='deleting' AND (f.expiry_started_at IS NOT NULL OR
      (f.purpose='interactive' AND f.topology='shared' AND st.deleted_at IS NULL)))) THEN 'purge'
  WHEN st.state='active' AND i.state='active' AND
    (st.serving_mode='serving' OR (f.expiry_started_at IS NOT NULL AND st.serving_mode='closed')) THEN 'delete'
  WHEN st.state='deleting' AND st.deleted_at>=f.expires_at AND f.expiry_started_at IS NOT NULL
    AND st.purge_at<=?1 AND st.purge_at>=st.deleted_at+CASE f.role_state WHEN 'disposable'
      THEN ${DISPOSABLE_GRACE_MS} ELSE ${LEGACY_MS} END
    AND st.serving_mode IN ('closed','unmapped') AND i.state IN ('active','deleting') THEN 'purge'
  END`;

// Reuse the complete predicate for selection, INSERT ... SELECT and the
// provisioner's compare-and-swap. ?1 is always the worker's own clock.
export const EXPIRY_FROM = `${SOURCE} JOIN staging_fixtures f ON f.install_id=st.install_id`;
// Only the signed creator or the independently verified delete proof for
// that creator's key and physical ID may request early cleanup. The same
// proof also covers failed creates before an installs row was allocated.
const ownsInteractive = (actor: string) => `(${actor}=f.created_by OR
  ${actor}='${REDLINE_ACTOR}:test-install-delete:'||substr(f.created_by,-43)||':'||f.install_id)`;
// Keep the full install_status view out of the admission transaction.
// Use the original signed create, even before allocation or after failure.
const cleanupFrom = `staging_fixtures f JOIN install_lifecycle l ON l.install_id=f.install_id
  JOIN signups s ON s.signup_id=f.signup_id AND s.job_id=s.signup_id AND s.slug=f.slug
  JOIN jobs c ON c.id=s.signup_id AND c.install_id=f.install_id AND c.signup_id=c.id AND c.actor_key=f.created_by
  LEFT JOIN installs i ON i.id=f.install_id`;
// Group predicates to leave room for the D1 write guard's outer EXISTS.
const cleanupScope = `((f.environment='staging' AND f.provenance='create' AND f.purpose='interactive' AND f.role IS NULL)
    AND (f.role_state='disposable' AND f.topology='shared' AND s.topology=f.topology AND f.slug GLOB 't-?*'))
  AND ((f.run_id=${RUN} AND ${TEST_INSTALL_CREATE}) AND ${STAGING_DB}
    AND (c.kind='create' AND c.workflow='provision_install' AND ${TEST_OWNED}))
  AND ((l.source='admin' AND l.owner_sub IS NULL AND s.source='admin' AND s.owner_sub IS NULL)
    AND (s.send_welcome=0 AND s.test_hooks=1 AND (s.install_id=f.install_id OR (s.install_id IS NULL AND i.id IS NULL))))
  AND ((c.status='done' AND s.status='ready' AND i.id IS NOT NULL) OR (c.status='failed' AND s.status='failed'))
  AND json_extract(CASE WHEN json_valid(s.vars) THEN s.vars END,'$.TEST_DOMAIN')='${STAGING_TEST_DOMAIN}'
  AND ((i.id IS NULL AND NOT EXISTS (SELECT 1 FROM shared_workspaces w WHERE w.install_id=f.install_id)
    AND NOT EXISTS (SELECT 1 FROM hosts h WHERE h.install_id=f.install_id))
    OR ((i.inputs_hash=f.signup_id AND i.slug=f.slug AND i.topology=f.topology AND i.test_hooks=1)
      AND (i.app_host=f.slug||'.${STAGING_APP}' AND i.content_host=f.slug||'.${STAGING_CONTENT}')
      AND (i.rl_ns<0 AND i.d1_id IS NULL AND i.kv_id IS NULL AND i.session_cut IS NULL)
      AND EXISTS (SELECT 1 FROM shared_workspaces sw WHERE sw.install_id=i.id)))
  AND (f.operator_hold=0 AND f.migration_held=0 AND f.expiry_started_at IS NULL AND l.suspended_at IS NULL)`;
export const INTERACTIVE_CLEANUP = `SELECT f.signup_id FROM ${cleanupFrom}
  WHERE f.install_id=?1 AND f.slug=?2 AND ${ownsInteractive("?3")} AND ${cleanupScope}`;

// Revalidate at each destructive checkpoint. An abandoned owner delete
// can only be completed by the ordinary scheduler after the full grace.
const cleanupJob = `SELECT 1 FROM ${cleanupFrom}
    JOIN jobs cleanup ON cleanup.install_id=f.install_id
    AND cleanup.signup_id=f.signup_id AND cleanup.workflow='manage_install'
    WHERE f.install_id=?1 AND cleanup.kind=?2 AND cleanup.kind IN ('delete','purge','discard')
    AND cleanup.status IN ('queued','running') AND ((?3 IS NULL AND cleanup.status='running') OR cleanup.id=?3)
    AND ((cleanup.actor_kind='oidc' AND ${ownsInteractive("cleanup.actor_key")})
      OR (cleanup.actor_kind='system' AND cleanup.actor_key='${SYSTEM_ACTOR.key}'
        AND cleanup.kind='purge' AND l.deleted_at IS NOT NULL AND l.purge_at<=?4
        AND EXISTS(SELECT 1 FROM jobs d WHERE d.install_id=f.install_id AND d.signup_id=f.signup_id
          AND d.kind='delete' AND d.status='done' AND d.actor_kind='oidc' AND ${ownsInteractive("d.actor_key")})))
    AND ${cleanupScope}`;
// Recheck the job, owner, holds and absence of every allocation at the write.
export const DISCARD_INTERACTIVE = `UPDATE install_lifecycle SET
  deleted_at=coalesce(deleted_at,?4),purge_at=coalesce(purge_at,?4),discarded_at=coalesce(discarded_at,?4),
  serving_mode='unmapped',updated_at=?4 WHERE install_id=?1
  AND EXISTS (${cleanupJob} AND (cleanup.kind='discard' AND cleanup.status='running'
    AND i.id IS NULL AND c.status='failed'))`;

export async function interactiveCleanupJob(
  db: D1Database,
  id: string,
  kind: string,
  jobId: string | null,
  now: number,
) {
  return !!(await db.prepare(cleanupJob).bind(id, kind, jobId, now).first());
}
export const EXPIRY_COLUMNS = `f.*,c.actor_kind,result.status AS create_status,
  st.install_state,st.state,st.version,st.deleted_at,st.purge_at,(${PHASE}) AS phase`;
export const DUE = `${SAFE} AND (${PHASE}) IS NOT NULL`;
const failures = (
  phase: string,
) => `FROM jobs prev WHERE prev.install_id=f.install_id
  AND prev.actor_key='${FIXTURE_ACTOR}' AND prev.actor_kind='system' AND prev.kind=${phase}
  AND prev.status='failed' AND prev.request_id GLOB 'ttl-'||f.install_id||'-'||f.generation||'-'||${phase}||'-*'`;
export const FAILED = (phase: string) => `(SELECT count(*) ${failures(phase)})`;
// Keep the lifetime attempt number. After isolation allow just one more
// attempt per distinct worker version verified *after* the latest failure.
// The platform deploy writes each proof once, after all Worker readbacks.
export const retryAllowed = (phase: string, version: string) => `EXISTS (
  SELECT 1 FROM platform_state proof WHERE proof.key='platform_verified:'||${version}
  AND (SELECT count(*)=0 OR (
      max(coalesce(prev.finished_at,prev.updated_at))<=?1-${EXPIRY_TICK_MS}*CASE count(*) WHEN 1 THEN 1 WHEN 2 THEN 2 ELSE 4 END
      AND (count(*)<${MAX_ATTEMPTS} OR (proof.value>max(coalesce(prev.finished_at,prev.updated_at))
        AND proof.value<=?1 AND count(*) FILTER (WHERE json_extract(CASE WHEN json_valid(prev.args)
          THEN prev.args END,'$.release')=${version})=0)))
    ${failures(phase)}))`;
const selectDue = (
  only: string,
) => `SELECT ${EXPIRY_COLUMNS}, ${FAILED(`(${PHASE})`)} AS tries, ?2 AS release
  FROM ${EXPIRY_FROM} WHERE ${only}${DUE} AND st.active_job_id IS NULL AND coalesce(i.lease_until,0)<=?1
  AND ${retryAllowed(`(${PHASE})`, "?2")} ORDER BY coalesce(st.purge_at,f.expires_at),f.install_id LIMIT 20`;
export const SELECT_DUE = selectDue("");
// In observation the preview page can fill with rows nothing may claim yet.
// Page the claimable runs on their own so those rows never starve them.
export const SELECT_DUE_RUNS = selectDue(`${RUN_OWNED} AND `);
// This query returns counts only. Claims that are waiting for an install
// lease, delayed by backoff, or beyond the first page still count as due.
export const BACKLOG = `SELECT
    count(*) AS due,
    count(*) FILTER (WHERE st.active_job_id IS NULL) AS waiting,
    coalesce(max(?1-coalesce(st.purge_at,f.expires_at)) FILTER (WHERE st.active_job_id IS NULL),0) AS oldestOverdueMs,
    count(*) FILTER (WHERE st.active_job_id IS NULL AND ${FAILED(`(${PHASE})`)}>=${MAX_ATTEMPTS}
      AND NOT ${retryAllowed(`(${PHASE})`, "?2")}) AS exhausted,
    (SELECT count(*) FROM jobs pending WHERE pending.actor_key='${FIXTURE_ACTOR}'
      AND pending.kind IN ('delete','purge','discard') AND pending.status IN ('queued','running')) AS pending
  FROM ${EXPIRY_FROM} WHERE ${DUE}`;
export const INVENTORY = `SELECT
    count(*) FILTER (WHERE st.state<>'deleted' AND f.signup_id IS st.signup_id AND f.slug=st.slug
      AND ((${REGISTERED}) OR (${RETIRING}))) AS eligible,
    count(*) FILTER (WHERE f.role_state='retired') AS retired,
    count(*) FILTER (WHERE f.expiry_verified_at IS NOT NULL AND st.state='deleted'
      AND st.serving_mode='unmapped' AND NOT EXISTS (SELECT 1 FROM hosts h WHERE h.install_id=f.install_id)
      AND NOT EXISTS (SELECT 1 FROM shared_workspaces sw WHERE sw.install_id=f.install_id)) AS verifiedPurged,
    count(*) FILTER (WHERE f.expiry_started_at IS NOT NULL AND f.expiry_verified_at IS NULL
      AND coalesce(st.purge_at,f.expiry_started_at)<?1-3600000
      AND (st.purge_at IS NOT NULL OR st.signup_status='failed')) AS unverifiedPurges,
    (SELECT count(*) FROM jobs j WHERE j.actor_key='${FIXTURE_ACTOR}' AND j.kind='upgrade' AND j.status='failed') AS failedHops
  FROM ${EXPIRY_FROM}`;
// Only known logical role names leave the worker. Measure latency since
// verification of the currently deployed platform version, not signup age.
export const ROLE_LAG = `SELECT f.role, max(0,?1-proof.value) AS lagMs FROM staging_fixtures f
  JOIN platform_state proof ON proof.key='platform_verified:'||?2
  WHERE f.role_state='retained' AND f.verified_version IS NOT ?2 AND f.role IN (${names(roles)})`;
// Keep the identity comparisons grouped. The exact phase match also
// excludes rows whose phase is NULL, as required by DUE.
export const GUARDED_PHASE = `(${SAFE} AND (${PHASE})=?3)
  AND ((f.install_id=?2 AND f.generation=?4 AND f.lease_id=?5)
    AND (f.expires_at=?6 AND f.signup_id IS ?7 AND ${EXPIRY_ALLOWED}))`;
export const expiryParams = (f: ExpiryRow, now: number) => [
  now,
  f.install_id,
  f.phase,
  f.generation,
  f.lease_id,
  f.expires_at,
  f.signup_id,
];

export const RENEW_FIXTURE = `UPDATE staging_fixtures AS f SET
    last_activity_at=?1,updated_at=?1,lease_id=?2,
    expires_at=max(CASE WHEN f.topology='shared' AND f.purpose='run' THEN f.expires_at ELSE 0 END,
      ?1+CASE purpose WHEN 'legacy' THEN ${LEGACY_MS} WHEN 'run' THEN ${RUN_MS} ELSE ${DAY} END)
    WHERE install_id=?3 AND slug=?4 AND role_state='disposable' AND expiry_started_at IS NULL
    AND lease_id<>'released-'||signup_id AND coalesce(last_activity_at,0)<=?1
    AND (topology<>'shared' OR purpose<>'interactive' OR
      (expires_at>?1 AND operator_hold=0 AND migration_held=0))
    AND ((?5 IS NULL AND purpose IN ('interactive','legacy')) OR
      (created_by=?5 AND (purpose<>'run' OR run_id=?6)))
    AND EXISTS (SELECT 1 FROM ${SOURCE} WHERE ${PROVEN}
      AND (i.id=f.install_id AND i.slug=f.slug AND s.signup_id=f.signup_id AND c.actor_key=f.created_by)
      AND (i.topology=f.topology AND i.state='active' AND st.state='active' AND st.serving_mode='serving'))
    AND ${STAGING_DB}`;

// Renew only a proved generation. Authenticated activity may beat a queued
// job. Once the provisioner claims retirement the compare-and-swap cannot
// succeed, even if the workflow is replayed or another run reuses the slug.
export function renewFixture(
  db: D1Database,
  now: number,
  id: string,
  slug: string,
  by: { actor: string; run: string | null } | "workspace",
) {
  return db
    .prepare(RENEW_FIXTURE)
    .bind(
      now,
      crypto.randomUUID(),
      id,
      slug,
      by === "workspace" ? null : by.actor,
      by === "workspace" ? null : by.run,
    );
}
