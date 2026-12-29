// Runs only from main, before any tag checkout. No deployment credentials,
// caller-selected host or outputs containing tokens.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const audience = "https://api.open-artifacts-staging.app";
type Action = "prepare" | "recovery" | "acquire" | "finish" | "cutover";
type Reply = {
  status: string;
  revision?: number;
  bindings?: unknown;
  attempt?: string;
  alert?: boolean;
  recovery?: boolean;
  maintenance?: boolean;
  provenRun?: string;
};
type Inputs = {
  action: Action;
  tag: string;
  full: boolean;
  passed?: boolean;
  setupFailed?: boolean;
  practice?: boolean;
  revision?: number;
};

export async function exchange(
  i: Inputs,
  request: (body: unknown) => Promise<Reply>,
  now = Date.now,
) {
  if (
    !/^v\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(i.tag) ||
    !["prepare", "recovery", "acquire", "finish", "cutover"].includes(i.action)
  )
    throw new Error("invalid fixture action or tag");
  const body = {
    target: i.tag.slice(1),
    suite: i.full ? "nightly" : "candidate",
    action: i.action,
    passed: i.passed,
    setupFailed: i.setupFailed,
    revision: i.revision,
    practice: i.practice,
  };
  // Each waiting answer has already held on one real job notification.
  // Never do this in the redline group. An idle repair goes pending at once.
  const canWait = i.action === "prepare" || i.action === "recovery";
  const until = now() + 17 * 60_000;
  for (let n = 0; ; n++) {
    const final = n >= 48 || now() >= until;
    const r = await request({
      ...body,
      wait: !final && canWait,
    });
    if (r?.status === "waiting" && canWait && !final) continue;
    if (
      ![
        "observe",
        "ready",
        "pending",
        "running",
        "passed",
        "failed",
        "blocked",
      ].includes(r?.status)
    )
      throw new Error("unknown staging fixture state");
    // Observation means the retained rl-a and rl-b. Only the nightly may
    // still run on those; a release gate has a workspace of its own or none.
    if (!i.full && r.status === "observe")
      throw new Error("staging offers no workspace of this run's own");
    if (
      i.action === "finish" &&
      r.status !== (i.setupFailed ? "pending" : i.passed ? "passed" : "failed")
    )
      throw new Error("fixture lease was not finalized");
    if (
      i.action === "acquire" &&
      r.status === "ready" &&
      (!r.bindings ||
        !Number.isSafeInteger(r.revision) ||
        (i.full ? (r.revision ?? 0) < 1 : !r.attempt))
    )
      throw new Error("missing leased fixture set");
    return r;
  }
}

/**
 * A release gate creates (or finds) this attempt's workspace, then leases it:
 * a rerun is a new attempt, and nothing before it prepared one. The nightly
 * leases what its own preparation published.
 */
export async function admit(
  i: Inputs,
  request: (body: unknown) => Promise<Reply>,
  now = Date.now,
) {
  if (i.action !== "acquire" || i.full) return exchange(i, request, now);
  const { revision: _, ...run } = i;
  const ready = await exchange({ ...run, action: "prepare" }, request, now);
  if (ready.status !== "ready") return ready;
  return exchange({ ...run, revision: ready.revision }, request, now);
}

async function request(body: unknown): Promise<Reply> {
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "");
  url.searchParams.set("audience", audience);
  const grant = await fetch(url, {
    headers: {
      authorization: "Bearer " + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    },
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!grant.ok) throw new Error("redline OIDC unavailable");
  const { value } = (await grant.json()) as { value?: string };
  if (!value) throw new Error("missing redline OIDC grant");
  const response = await fetch(audience + "/v1/staging-fixtures", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(45_000),
    headers: {
      authorization: "Bearer " + value,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("fixture control HTTP " + response.status);
  return (await response.json()) as Reply;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const e = process.env;
  if (e.GITHUB_REF !== "refs/heads/main")
    throw new Error("redline fixtures require main");
  const action = (e.FIXTURE_ACTION || "acquire") as Action;
  const r = await admit(
    {
      tag: e.TAG ?? "",
      action,
      full: e.FULL === "true",
      practice: e.PRACTICE === "true",
      ...(e.REVISION ? { revision: Number(e.REVISION) } : {}),
      ...(action === "finish"
        ? {
            passed: e.PASSED === "true",
            setupFailed: e.SETUP_FAILED === "true",
          }
        : {}),
    },
    request,
  );
  if (
    r.attempt !== undefined &&
    (!e.GITHUB_RUN_ID ||
      !e.GITHUB_RUN_ATTEMPT ||
      r.attempt !== e.GITHUB_RUN_ID + "-" + e.GITHUB_RUN_ATTEMPT)
  )
    throw new Error("fixture attempt mismatch");
  const snapshot = r.bindings
    ? JSON.stringify({
        revision: r.revision,
        bindings: r.bindings,
        attempt: r.attempt,
      })
    : "";
  if (r.provenRun && !/^\d{1,32}$/.test(r.provenRun))
    throw new Error("malformed fixture proof");
  const values = {
    status: r.status,
    snapshot,
    proven_run: r.provenRun ?? "",
    revision: String(r.revision ?? ""),
    alert: String(!!r.alert),
    recovery: String(!!r.recovery),
    maintenance: String(!!r.maintenance),
  };
  for (const [key, value] of Object.entries(values)) {
    if (/[\r\n]/.test(value)) throw new Error("malformed fixture output");
    appendFileSync(e.GITHUB_OUTPUT!, key + "=" + value + "\n");
  }
  console.log(`staging fixtures ${r.status} for ${e.TAG}`);
  if (
    (action === "acquire" && !["observe", "ready"].includes(r.status)) ||
    // A pending release already has a D1 record. Do not enter the global
    // redline queue or the deployment gate to rediscover the same failure.
    // The nightly selector can skip a moving or unverified staging tag.
    (action === "prepare" &&
      e.FULL !== "true" &&
      !["observe", "ready"].includes(r.status)) ||
    (action === "cutover" && r.status !== "ready")
  )
    throw new Error("incomplete staging coverage");
}
