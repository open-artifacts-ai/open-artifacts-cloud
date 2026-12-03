// The release pipeline gate (cloud #264, #643): the few reads and pure rules
// that decide whether main may take a new pin while a release is still in
// flight. Used by pin-bump.ts's `land`, the only writer of main's pin. The plan
// deliberately does not read it (#643): a new pin's CI overlaps the previous
// release's deploys.
//
// This was the surviving part of pin-bump-arm.ts (cloud #643, Slice 3B). The
// arming rules went with direct mode: `land` in pin-bump.ts replaces them.
import { type Exec, gh } from "./gh-retry.ts";

export const BOT = "open-artifacts-release[bot]";
/** Files a pin-only bump may touch, each as a plain modification. */
export const PIN_FILES = ["PUBLIC_PIN", "SYNCED_FROM", "pnpm-lock.yaml"];
/** Required check names from GET /repos/{repo}/rules/branches/main; [] when unreadable (fails closed). */
export function requiredChecks(json: string): string[] {
  try {
    const rules = JSON.parse(json) as {
      type?: string;
      parameters?: { required_status_checks?: { context?: string }[] };
    }[];
    const names = rules
      .filter((r) => r.type === "required_status_checks")
      .flatMap((r) => r.parameters?.required_status_checks ?? [])
      .map((c) => String(c.context ?? ""))
      .filter(Boolean);
    return [...new Set(names)];
  } catch {
    return [];
  }
}
/** The committer GitHub records for a commit made through the API with an App token. */
export const WEB_FLOW = "web-flow";
export type Commit = { author: string; committer: string; verified: boolean };
/**
 * Pure: a commit the bot made and GitHub verified. The committer is the bot, or
 * web-flow (what GitHub records for an API-made App commit), but web-flow is
 * accepted only for a verified commit authored by exactly the bot.
 */
export const commitOk = (c: Commit) =>
  c.verified &&
  c.author === BOT &&
  (c.committer === BOT || c.committer === WEB_FLOW);

/** Workflows that must be idle before main's pin moves (#309, #642). */
export const GATE_WORKFLOWS = [
  "deploy-hosted-platform.yml",
  "redline-staging.yml",
  "cloud-release-stage.yml",
  "cloud-release-prod.yml",
];
export const CLOUD_PROD_WORKFLOW = "cloud-release-prod.yml";
export const CLOUD_PROD_TITLE = "cloud-release-prod redline-staging ";
/** Pages of 100 successful dispatched deploy runs to look through for the pin's prod deploy. */
export const DEPLOY_PAGES = 5;
export const GATE_WORKFLOW = "redline-staging.yml";
/** The newest completed gate runs to look through for main's pin. */
export const GATE_RUNS = 20;
type GateRun = { t: string; c: string | null; a: number };
/**
 * Pure: main's pin `tag` was rejected by the gate. The newest completed run titled
 * `redline-staging <tag>` (the API lists newest first) failed on attempt 2 or later:
 * redline-retry has already rerun it once, so nothing will deploy it. A first-attempt
 * failure is not a rejection: the retry may still pass.
 */
export function gateRejected(runs: GateRun[], tag: string): boolean {
  const run = runs.find((r) => r.t === `redline-staging ${tag}`);
  return run !== undefined && run.c === "failure" && run.a >= 2;
}
/**
 * A full prod deploy of `tag` via cloud-release-prod.yml (#642): its run-name
 * on a green redline-staging workflow_run is `cloud-release-prod redline-staging vX.Y.Z`.
 */
export function isCloudProdDeploy(title: string, tag: string): boolean {
  return title === `${CLOUD_PROD_TITLE}${tag}`;
}
export type Gate = {
  /** Gate workflows with a queued or in_progress run. */
  busy: string[];
  /** A successful full prod deploy exists for main's current pin tag. */
  prodDeployed: boolean;
  /** main's current PUBLIC_PIN tag. */
  mainTag: string;
  /**
   * main's pin was rejected: its latest redline-staging run failed on a rerun (the
   * retry is spent), so it never reaches prod and must not hold the next bump (#448).
   */
  rejected?: boolean;
};
/** Pure: why a qualifying pin must wait, or undefined when main may move. */
export function gateRefusal(g: Gate): string | undefined {
  if (g.busy.length > 0)
    return `candidate open: ${g.busy.join(", ")} queued or in progress`;
  if (!g.prodDeployed && !g.rejected)
    return `candidate open: main's pin ${g.mainTag} has no successful prod deploy yet`;
  return undefined;
}

/** main's `tag=` line, or "" when the pin is unreadable. */
const tagOf = (pin: string) => /^tag=(\S+)$/m.exec(pin)?.[1] ?? "";

/** Small reads only: one count per workflow and status, one short title list. Throws on any error. */
export function readGate(exec: Exec, repo: string, mainPin: string): Gate {
  const mainTag = tagOf(mainPin);
  if (!/^v\d+\.\d+\.\d+$/.test(mainTag))
    throw new Error("main's PUBLIC_PIN has no valid tag=");
  const busy: string[] = [];
  for (const wf of GATE_WORKFLOWS)
    for (const status of ["queued", "in_progress"]) {
      const n = Number(
        gh(exec, [
          "api",
          `repos/${repo}/actions/workflows/${wf}/runs?status=${status}&per_page=1`,
          "--jq",
          ".total_count",
        ]).trim(),
      );
      if (!Number.isInteger(n)) throw new Error(`no count for ${wf} ${status}`);
      if (n > 0 && !busy.includes(wf)) busy.push(wf);
    }
  // The API cannot filter by title, so page through successful runs
  // (--jq keeps each page small) until main's pin tag shows up, up to a cap.
  // Only cloud-release-prod.yml deploys prod now (#642), and its
  // publish-and-deploy-prod job must have succeeded: a run skipped when the
  // chain is off never counts.
  let prodDeployed = false;
  for (let page = 1; page <= DEPLOY_PAGES && !prodDeployed; page++) {
    const r = JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${CLOUD_PROD_WORKFLOW}/runs?status=success&event=workflow_run&per_page=100&page=${page}`,
        "--jq",
        `{n: (.workflow_runs | length), r: [.workflow_runs[] | select(.display_title | startswith("${CLOUD_PROD_TITLE}")) | {id, t: .display_title}]}`,
      ]),
    ) as { n: number; r: { id: number; t: string }[] };
    if (!Array.isArray(r.r) || !Number.isInteger(r.n))
      throw new Error("unreadable cloud prod deploy runs");
    for (const run of r.r) {
      if (!isCloudProdDeploy(run.t, mainTag)) continue;
      if (!Number.isSafeInteger(run.id) || run.id <= 0)
        throw new Error("unreadable cloud prod deploy run id");
      const ok = Number(
        gh(exec, [
          "api",
          `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
          "--jq",
          '[.jobs[] | select(.name == "publish-and-deploy-prod" and .conclusion == "success")] | length',
        ]).trim(),
      );
      if (!Number.isInteger(ok))
        throw new Error("unreadable cloud prod deploy jobs");
      if (ok > 0) {
        prodDeployed = true;
        break;
      }
    }
    if (r.n < 100) break;
  }
  let rejected = false;
  if (!prodDeployed) {
    const runs = JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${GATE_WORKFLOW}/runs?status=completed&event=workflow_dispatch&per_page=${GATE_RUNS}`,
        "--jq",
        "[.workflow_runs[] | {t: .display_title, c: .conclusion, a: .run_attempt}]",
      ]),
    ) as GateRun[];
    if (!Array.isArray(runs)) throw new Error("unreadable gate runs");
    rejected = gateRejected(runs, mainTag);
  }
  return { busy, mainTag, prodDeployed, rejected };
}

// Parked-release report (cloud #709). When `land` waits because main's pin has
// no successful prod deploy (not because the gate is merely busy), say so: the
// run is green, and nothing else ties the waiting pin to the failed release
// that holds it. Reporting only: nothing here retries, reruns or dispatches.
export const STAGE_WORKFLOW = "cloud-release-stage.yml";
/** The command a person may run to recover; printed, never executed. */
export const RECOVERY_COMMAND = `gh workflow run ${STAGE_WORKFLOW} -R open-artifacts-ai/open-artifacts-cloud --ref main -f dry_run=false`;
export const PARKED_TITLE_PREFIX = "release parked:";
export type ParkedRun = {
  workflow: string;
  id: number;
  url: string;
  conclusion: string | null;
  status: string;
};
export type ParkedReport = {
  summary: string;
  warning: string;
  issue: {
    /** open: keep one open blocker; keep: leave any open one alone; none: no issue. */
    action: "open" | "keep" | "none";
    title: string;
    body: string;
  };
};
const FAILED_CONCLUSIONS = ["failure", "cancelled", "timed_out"];
/**
 * Pure: the report for a pin `parkedTag` that waits behind main's pin `mainTag`,
 * which has no successful prod deploy. `latestRun` is the newest stage or prod
 * run for main's pin, or null when none was found.
 */
export function parkedReport(o: {
  parkedTag: string;
  mainTag: string;
  latestRun: ParkedRun | null;
}): ParkedReport {
  const { parkedTag, mainTag, latestRun: run } = o;
  const title = `${PARKED_TITLE_PREFIX} ${parkedTag} behind ${mainTag}`;
  const state = run ? (run.conclusion ?? run.status) : "none found";
  const latest = run
    ? `${run.workflow} run ${run.id} (${state}): ${run.url}`
    : "no cloud-release-stage or cloud-release-prod run found for it";
  const head = `${parkedTag} is parked: main's pin ${mainTag} has no successful prod deploy. Latest release run for ${mainTag}: ${latest}.`;
  const recovery = `To recover, a person decides and runs: ${RECOVERY_COMMAND}`;
  const failed =
    run !== null &&
    run.conclusion !== null &&
    FAILED_CONCLUSIONS.includes(run.conclusion);
  const action = failed
    ? "open"
    : run !== null && run.conclusion === null
      ? "keep"
      : "none";
  return {
    summary: `## pin-land: release parked\n\n${head}\n\n${recovery}\n`,
    warning: `${head} ${recovery}`,
    issue: {
      action,
      title,
      body: `${head}\n\nThe latest run did not succeed, so every later release waits behind it. Recovery is a human pick (see #707). It links the failed run above and, when one exists, the "hosted-release failed" blocker (the release failure). pin-land never retries, reruns or dispatches anything.\n\n${recovery}\n\nThis issue closes when pin-land next lands a pin.`,
    },
  };
}

type RunRow = ParkedRun & { at: string; event?: string; head_sha?: string };
/** Pure: the newest row by creation time, or null. */
export function newestRun(rows: RunRow[]): ParkedRun | null {
  const top = [...rows].sort((a, b) =>
    a.at < b.at ? 1 : a.at > b.at ? -1 : 0,
  )[0];
  if (!top) return null;
  const { at: _at, ...run } = top;
  return run;
}

/**
 * One read per workflow (stage, prod, red-line) plus one jobs read per dispatched
 * stage run: the newest real (non-dry-run) stage run on main, and the newest prod
 * deploy or red-line run titled for main's pin tag. Stage run titles carry no tag, and
 * main's pin is the newest, so the newest stage run is the best match. Throws on
 * an unreadable answer.
 */
export function readLatestRelease(
  exec: Exec,
  repo: string,
  mainTag: string,
): ParkedRun | null {
  if (!/^v\d+\.\d+\.\d+$/.test(mainTag))
    throw new Error("main's PUBLIC_PIN has no valid tag=");
  const row = (wf: string, filter: string) =>
    `[.workflow_runs[] | select(${filter}) | {workflow: "${wf}", id, url: .html_url, conclusion, status, at: .created_at, event, head_sha}]`;
  const read = (wf: string, filter: string): RunRow[] => {
    const rows = JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${wf}/runs?branch=main&per_page=20`,
        "--jq",
        row(wf, filter),
      ]),
    ) as RunRow[];
    if (!Array.isArray(rows)) throw new Error(`unreadable ${wf} runs`);
    return rows;
  };
  // A dispatched stage run may be a dry run: it is titled the same, succeeds and
  // deploys nothing, so it would hide a failed release. A real run has its
  // hosted-dry-run job skipped; any other run of it is dropped.
  const real = (r: RunRow): boolean =>
    r.event !== "workflow_dispatch" ||
    gh(exec, [
      "api",
      `repos/${repo}/actions/runs/${r.id}/jobs?filter=latest&per_page=100`,
      "--jq",
      '[.jobs[] | select(.name == "hosted-dry-run") | .conclusion][0] // ""',
    ]).trim() === "skipped";
  // Stage run titles carry no tag: a run belongs to main's pin only when
  // PUBLIC_PIN at its head sha names mainTag.
  const samePin = (r: RunRow): boolean => {
    if (!r.head_sha || !/^[0-9a-f]{40}$/.test(r.head_sha)) return false;
    const b64 = gh(exec, [
      "api",
      `repos/${repo}/contents/PUBLIC_PIN?ref=${r.head_sha}`,
      "--jq",
      ".content",
    ]);
    return (
      tagOf(Buffer.from(b64.replace(/\s/g, ""), "base64").toString("utf8")) ===
      mainTag
    );
  };
  // Newest first, at most the 20 rows read; stop at the first real run of this pin.
  const stage = read(STAGE_WORKFLOW, `.display_title == "cloud-release-stage"`)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    .find((r) => real(r) && samePin(r));
  return newestRun([
    ...(stage ? [stage] : []),
    ...read(
      CLOUD_PROD_WORKFLOW,
      `.display_title == "${CLOUD_PROD_TITLE}${mainTag}" or .display_title == "cloud-release-prod ${mainTag}"`,
    ),
    ...read(GATE_WORKFLOW, `.display_title == "redline-staging ${mainTag}"`),
  ]);
}
