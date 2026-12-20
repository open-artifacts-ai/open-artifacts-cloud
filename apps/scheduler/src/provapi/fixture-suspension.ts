// Only the leased rl-busb role participates in the hosted bus suspend test.
// Recovery is a separate internal path after a runner loses its finally step.
import { busLease, retainedBinding } from "./fixture-credentials.js";
import { REDLINE_ACTOR } from "./fixture-expiry.js";
import { BUS_TEST_SUSPENSION } from "./fixture-registry.js";

const physicalBus = `${retainedBinding("1")} AND f.role='rl-busb'`;
const idle = (
  now: string,
) => `NOT EXISTS (SELECT 1 FROM staging_fixture_leases busy
    WHERE busy.install_id=f.install_id AND busy.generation=f.generation
      AND busy.released_at IS NULL AND busy.expires_at>${now})`;

// Bind the reason and timestamp to the exact suspend committed for this
// generation. A failed job may already have committed the pause before
// HOSTS propagation failed. A later successful resume invalidates the proof.
const paused = (
  request: string,
  now: string,
) => `(l.suspended_at IS NOT NULL AND l.serving_mode='paused'
  AND l.suspend_reason='${BUS_TEST_SUSPENSION}' AND EXISTS (
    SELECT 1 FROM jobs prior JOIN staging_fixture_leases old ON old.install_id=prior.install_id
    WHERE (prior.install_id=f.install_id AND prior.signup_id=f.signup_id AND prior.workflow='manage_install')
      AND (prior.kind='suspend' AND prior.status IN ('done','failed') AND prior.actor_kind='oidc' AND prior.actor_key=f.created_by)
      AND (prior.request_id='rl'||old.run_id||'-busb-suspend' AND json_extract(prior.args,'$.reason')=l.suspend_reason)
      AND (l.suspended_at BETWEEN prior.created_at AND prior.updated_at AND prior.created_at>=old.created_at AND l.suspended_at<old.expires_at
        AND (old.released_at IS NULL OR old.released_at>=l.suspended_at))
      AND (old.generation=f.generation AND old.lease_id=f.lease_id AND old.lease_id='suite-'||old.run_id AND old.purpose='nightly')
      AND NOT EXISTS (SELECT 1 FROM jobs later WHERE later.install_id=f.install_id AND later.status='done'
        AND later.kind IN ('suspend','resume') AND (later.created_at, later.id)>(prior.created_at,prior.id))
      AND (((old.released_at IS NULL AND old.expires_at>${now}) AND
        ${request} IN ('rl'||old.run_id||'-busb-resume','rl'||old.run_id||'-rl-busb-cleanup-resume'))
        OR (${request} GLOB 'resume-'||prior.id||'-[1-9]*-[1-9]*'
          AND (substr(${request},length('resume-'||prior.id||'-')+1) NOT GLOB '*[^0-9-]*'
            AND substr(${request},length('resume-'||prior.id||'-')+1) NOT GLOB '*-*-*'
            AND ${request} NOT GLOB '*-') AND ${idle(now)}))))`;

const transition = (suspend: boolean, request: string, now: string) =>
  suspend
    ? `EXISTS (SELECT 1 FROM ${busLease(now)} AND ${request}='rl'||g.run_id||'-busb-suspend')`
    : paused(request, now);

export const busAdmission = (
  suspend: boolean,
) => `SELECT f.signup_id FROM ${physicalBus}
  AND i.id=?1 AND f.slug=?2 AND (${transition(suspend, "?3", "?4")}
    ${
      suspend
        ? ""
        : `OR EXISTS (SELECT 1 FROM jobs done WHERE done.install_id=i.id AND done.signup_id=f.signup_id
      AND done.kind='resume' AND done.status IN ('running','done') AND done.request_id=?3 AND done.actor_key=f.created_by
      AND EXISTS (SELECT 1 FROM ${busLease("?4")} AND ?3 IN ('rl'||g.run_id||'-busb-resume','rl'||g.run_id||'-rl-busb-cleanup-resume')))`
    })`;

export function busJob(suspend: boolean) {
  return `SELECT 1 FROM jobs op, ${physicalBus} AND (i.id=?1 AND op.id=?2 AND op.status='running')
    AND (op.workflow='manage_install' AND op.install_id=i.id AND op.signup_id=f.signup_id)
    AND (op.actor_kind='oidc' AND op.actor_key='${REDLINE_ACTOR}')
    AND ${
      suspend
        ? `(op.kind='suspend' AND json_extract(op.args,'$.reason')='${BUS_TEST_SUSPENSION}')
        AND ((l.suspended_at IS NULL AND l.serving_mode='serving') OR (l.serving_mode='paused'
        AND l.suspend_reason='${BUS_TEST_SUSPENSION}' AND l.suspended_at BETWEEN op.created_at AND ?3))`
        : "op.kind='resume'"
    }
    AND ${transition(suspend, "op.request_id", "?3")}`;
}
export const busUpdate = (
  suspend: boolean,
) => `UPDATE install_lifecycle SET updated_at=?3,
  ${
    suspend
      ? `serving_mode='paused',suspended_at=coalesce(suspended_at,?3),suspend_reason='${BUS_TEST_SUSPENSION}'`
      : "serving_mode='serving',suspended_at=NULL,suspend_reason=NULL"
  }
  WHERE install_id=?1 AND EXISTS (${busJob(suspend)})`;
