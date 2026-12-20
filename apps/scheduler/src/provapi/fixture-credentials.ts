// The caller supplies the request ID. It is never a grant. Accept only the
// existing runner's exact spelling for the signed attempt, then require the
// independently recorded lease for that same attempt at every checkpoint.
import { REDLINE_ACTOR, REGISTERED_SHARED } from "./fixture-expiry.js";
import { ENABLED, VERIFIED } from "./fixture-registry.js";

export const retainedSlug = (slug: string | null) =>
  !!slug && /^rl-(busa|busb|agents)(?:-g[0-9]+)?$/.test(slug);
export const MEMBER_ACTOR = REDLINE_ACTOR + ":test-member";
// A release can advance during a suite. Permit its final revoke on the
// still-published physical binding, but freeze new mints until verification.
export const retainedBinding = (allowStale: string) => `${REGISTERED_SHARED}
  AND (f.purpose='redline' AND f.role_state='retained' AND f.expiry_started_at IS NULL)
  AND (f.operator_hold=0 AND f.migration_held=0)
  AND (i.state='active' AND l.deleted_at IS NULL)
  AND ${ENABLED} AND EXISTS (SELECT 1 FROM shared_workspaces w WHERE w.install_id=i.id AND w.login_change IS NULL)
  AND EXISTS (SELECT 1 FROM staging_fixture_sets, json_each(bindings) b
    WHERE (environment='staging' AND revision>0 AND b.key=f.role)
    AND ((${allowStale}) OR (f.repair IS NULL AND target=published_target AND target=f.verified_version AND ${VERIFIED}))
    AND (json_extract(b.value,'$.installId')=i.id AND json_extract(b.value,'$.generation')=f.generation)
    AND (json_extract(b.value,'$.slug')=f.slug AND json_extract(b.value,'$.topology')='shared'))`;

export const retainedAccess = (revoke: string) => `${retainedBinding(revoke)}
  AND l.serving_mode='serving' AND l.suspended_at IS NULL`;

const liveLease = (now: string) => `staging_fixture_leases g WHERE
  (g.install_id=i.id AND g.generation=f.generation AND g.lease_id=f.lease_id)
  AND (g.created_at<=${now} AND g.expires_at>${now} AND g.released_at IS NULL)`;
export const busLease = (now: string) => `${liveLease(now)}
  AND (g.purpose='nightly' AND g.lease_id='suite-'||g.run_id AND f.role IN ('rl-busa','rl-busb'))`;

// For a member mint the admission batch creates a job-specific browser
// lease. A member revoke needs only the current published binding and must
// never acquire or extend a browser lease.
export const retainedJob = (
  now: string,
  attempt?: string,
) => `${retainedAccess("json_extract(jobs.args,'$.revoke')=1")}
  AND (jobs.install_id=i.id AND jobs.signup_id=f.signup_id AND jobs.workflow='manage_install')
  AND (jobs.kind='redline_creds' AND jobs.actor_kind='oidc' AND json_type(jobs.args,'$.hookKeyOnly') IS NULL)
  AND ((jobs.actor_key='${REDLINE_ACTOR}' AND EXISTS (
    SELECT 1 FROM ${busLease(now)} AND g.created_at<=jobs.created_at
    AND jobs.request_id='rl'||g.run_id||CASE json_extract(jobs.args,'$.revoke') WHEN 1 THEN '-revoke-' ELSE '-creds-' END||f.role
    ${attempt ? "AND g.run_id=" + attempt : ""}))
  OR (jobs.actor_key='${MEMBER_ACTOR}' AND f.role='rl-agents' AND (
    json_extract(jobs.args,'$.revoke')=1 OR EXISTS (
      SELECT 1 FROM ${liveLease(now)} AND g.purpose='member' AND g.lease_id='member-'||jobs.id
      AND jobs.request_id='test-member-'||g.run_id ${attempt ? "AND g.run_id=" + attempt : ""}))))`;
export const retainedCredential = (now: string, attempt?: string) =>
  `EXISTS (SELECT 1 FROM ${retainedJob(now, attempt)} AND json_extract(jobs.args,'$.revoke')=0)`;

// A hook-only rotation changes the wake cache version but none of the
// properties checked by the role probe. Carry forward only a matching
// proof, immediately after the sealed write in the same D1 batch.
export const ADVANCE_RETAINED_VERSION = `UPDATE staging_fixtures
  SET verified_row_version=?1+1 WHERE install_id=?2 AND verified_row_version=?1
  AND topology='shared' AND role_state='retained' AND changes()=1`;

// Before publication, only the maintenance path can exercise a successor.
// The proof rotates the hook and verifies an admin session without minting
// credentials. Recheck both generations, the release and the absence of a
// published binding or live lease at acceptance and at key rotation.
export const replacementAccess = (
  now: string,
  request: string,
) => `${REGISTERED_SHARED}
  AND (f.purpose='redline' AND f.role_state='preparing' AND f.generation>1 AND f.repair IS NULL)
  AND (f.operator_hold=0 AND f.migration_held=0 AND f.expiry_started_at IS NULL)
  AND (i.state='active' AND l.serving_mode='serving' AND l.deleted_at IS NULL AND l.suspended_at IS NULL)
  AND (i.version=f.prepared_for AND ${request}='fixture-proof-'||i.id||'-'||f.generation||'-'||replace(f.prepared_for,'.','_'))
  AND ${ENABLED} AND EXISTS (SELECT 1 FROM shared_workspaces w WHERE w.install_id=i.id AND w.login_change IS NULL)
  AND EXISTS (SELECT 1 FROM staging_fixtures prev
    WHERE (prev.install_id=f.replaces_id AND prev.role=f.role AND prev.generation<f.generation)
    AND (prev.role_state='retained' AND prev.repair='replace' AND prev.environment='staging')
    AND (prev.operator_hold=0 AND prev.expiry_started_at IS NULL))
  AND NOT EXISTS (SELECT 1 FROM staging_fixture_leases g WHERE g.install_id=i.id
    AND g.released_at IS NULL AND g.expires_at>${now})
  AND EXISTS (SELECT 1 FROM staging_fixture_sets WHERE environment='staging' AND target=f.prepared_for AND ${VERIFIED}
    AND NOT EXISTS (SELECT 1 FROM json_each(bindings) WHERE json_extract(value,'$.installId')=i.id))`;

export const replacementJob = (
  now: string,
) => `${replacementAccess(now, "jobs.request_id")}
  AND (jobs.install_id=i.id AND jobs.signup_id=f.signup_id AND jobs.workflow='manage_install')
  AND (jobs.kind='redline_creds' AND jobs.actor_kind='oidc' AND jobs.actor_key=f.created_by)
  AND (json_type(jobs.args,'$.revoke')='true' AND json_type(jobs.args,'$.hookKeyOnly') IS NULL
    AND json_type(jobs.args,'$.recipientKey') IS NULL)`;
