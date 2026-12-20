// Scheduled Actions only. No target, clock, lease, run id or job arguments.
// The authenticated endpoint previews the policy. Only a missed heartbeat
// causes it to ask the staging scheduler for another guarded pass.
import { pathToFileURL } from "node:url";
import { isRole } from "../ci/cloud-fixture-manifest.ts";

const API = "https://api.open-artifacts-staging.app";
const REPO = "open-artifacts-ai/open-artifacts-cloud";
const MAX_AGE = 3 * 120_000;
const count = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

// Only fixed local diagnostics and numeric HTTP statuses may reach CI.
// In particular, a network exception can contain the signed OIDC URL.
class MonitorFailure extends Error {}
export const monitorDiagnostic = (error: unknown) =>
  error instanceof MonitorFailure
    ? error.message
    : "Could not verify the staging scheduler pass.";

// The monitor on main can precede the staging release that adds the breakdown.
function classificationCounts(value: unknown, total: number) {
  if (value === undefined) return undefined;
  const invalid = new MonitorFailure("Invalid staging classification counts");
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid;
  const {
    unprovenLegacy,
    missingLifecycle,
    mismatchedRegistration,
    invalidPageRows,
  } = value as Record<string, unknown>;
  if (
    !count(unprovenLegacy) ||
    !count(missingLifecycle) ||
    !count(mismatchedRegistration) ||
    !count(invalidPageRows) ||
    unprovenLegacy +
      missingLifecycle +
      mismatchedRegistration +
      invalidPageRows !==
      total
  )
    throw invalid;
  return {
    unprovenLegacy,
    missingLifecycle,
    mismatchedRegistration,
    invalidPageRows,
  };
}

export async function inspectStaging(
  env: NodeJS.ProcessEnv,
  request: typeof fetch = fetch,
  clock = Date.now,
) {
  if (
    env.GITHUB_REPOSITORY !== REPO ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_EVENT_NAME !== "schedule" ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  )
    throw new MonitorFailure("Missing staging monitor identity");
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".actions.githubusercontent.com") ||
    url.port ||
    url.username ||
    url.password
  )
    throw new MonitorFailure("Invalid Actions OIDC origin");
  url.searchParams.set("audience", API);
  const auth = await request(url, {
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: { authorization: "Bearer " + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
  });
  if (!auth.ok)
    throw new MonitorFailure(`Actions OIDC failed (HTTP ${auth.status})`);
  const { value } = await auth.json();
  if (typeof value !== "string" || !value)
    throw new MonitorFailure("Missing OIDC token");
  const res = await request(API + "/v1/staging-install-ttl", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: { authorization: "Bearer " + value },
  });
  if (!res.ok)
    throw new MonitorFailure(
      `Staging policy check refused (HTTP ${res.status})`,
    );
  const {
    mode,
    now,
    lastPass,
    missed,
    wakeRequested,
    unclassified,
    unclassifiedByReason,
    backfill,
    exhausted,
    phases,
    eligible,
    legacyDue,
    due,
    deferred,
    retired,
    verifiedPurged,
    oldestOverdueMs,
    unverifiedPurges,
    failedHops,
    versionLagMs,
  } = await res.json();
  if (
    (mode !== "observe" && mode !== "active") ||
    !count(now) ||
    Math.abs(clock() - now) > 120_000 ||
    (lastPass !== null && !count(lastPass)) ||
    !count(unclassified) ||
    !count(backfill) ||
    !count(exhausted) ||
    ![
      eligible,
      legacyDue,
      due,
      deferred,
      retired,
      verifiedPurged,
      oldestOverdueMs,
      unverifiedPurges,
      failedHops,
    ].every(count) ||
    !versionLagMs ||
    typeof versionLagMs !== "object" ||
    Array.isArray(versionLagMs) ||
    !Object.entries(versionLagMs).every(
      ([role, ms]) => isRole(role) && count(ms),
    ) ||
    deferred > due ||
    legacyDue > backfill ||
    verifiedPurged > retired ||
    !count(phases?.delete) ||
    !count(phases?.purge) ||
    !count(phases?.discard) ||
    phases.delete + phases.purge + phases.discard > 20
  )
    throw new MonitorFailure("Invalid staging preview");
  const stale =
    lastPass === null || lastPass > now || now - lastPass >= MAX_AGE;
  if (missed !== stale || wakeRequested !== stale)
    throw new MonitorFailure("Inconsistent staging heartbeat");
  // Print only validated counts and timestamps, never the API response.
  return {
    mode,
    lastPass,
    missed: stale,
    wakeRequested: stale,
    unclassified,
    unclassifiedByReason: classificationCounts(
      unclassifiedByReason,
      unclassified,
    ),
    backfill,
    exhausted,
    eligible,
    legacyDue,
    due,
    deferred,
    retired,
    verifiedPurged,
    oldestOverdueMs,
    unverifiedPurges,
    failedHops,
    versionLagMs,
    phases: {
      delete: phases.delete,
      purge: phases.purge,
      discard: phases.discard,
    },
    ok:
      !stale &&
      unclassified === 0 &&
      exhausted === 0 &&
      unverifiedPurges === 0 &&
      verifiedPurged === retired &&
      (mode === "observe" || oldestOverdueMs <= 10 * 60_000),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const report = await inspectStaging(process.env);
    console.log(JSON.stringify(report));
    if (!report.ok) {
      console.error(
        "::error::Check the staging TTL heartbeat, provenance, overdue claims, failed attempts and purge receipts.",
      );
      process.exitCode = 1;
    }
  } catch (error) {
    console.error("::error::" + monitorDiagnostic(error));
    process.exitCode = 1;
  }
}
