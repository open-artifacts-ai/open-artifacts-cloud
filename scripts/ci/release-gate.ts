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
  "hosted-publish.yml",
  "staging-release-chain.yml",
  "deploy-hosted-platform.yml",
  "redline-staging.yml",
  "prod-release-chain.yml",
  "cloud-release-stage.yml",
  "cloud-release-prod.yml",
];
export const PROD_DEPLOY_WORKFLOW = "deploy-hosted-platform.yml";
export const PROD_TITLE = "deploy-hosted-platform prod ";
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
 * A full prod deploy of `tag`: the legacy chain's run (prod-release-chain
 * dispatches the full target list, verify_only false, and puts its id in the
 * run-name): `deploy-hosted-platform prod vX.Y.Z [c<digits>-<n>]`. A title
 * without the chain id (a manual or partial run) never counts, and the tag must
 * match whole: v0.18.0 is not v0.18.0x, and a prefix of a longer tag never
 * matches.
 */
export function isChainProdDeploy(title: string, tag: string): boolean {
  const head = `${PROD_TITLE}${tag} [`;
  return title.startsWith(head) && /^c\d+-\d+]$/.test(title.slice(head.length));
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
  // Check cloud-release-prod.yml first (verifying publish-and-deploy-prod
  // succeeded so a skipped run when PROD_RELEASE_CHAIN != 'on' never counts),
  // then fall back to legacy deploy-hosted-platform.yml chain runs.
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
  for (let page = 1; page <= DEPLOY_PAGES && !prodDeployed; page++) {
    const r = JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${PROD_DEPLOY_WORKFLOW}/runs?status=success&event=workflow_dispatch&per_page=100&page=${page}`,
        "--jq",
        `{n: (.workflow_runs | length), t: [.workflow_runs[].display_title | select(startswith("${PROD_TITLE}"))]}`,
      ]),
    ) as { n: number; t: string[] };
    if (!Array.isArray(r.t) || !Number.isInteger(r.n))
      throw new Error("unreadable deploy runs");
    prodDeployed = r.t.some((t) => isChainProdDeploy(t, mainTag));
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
