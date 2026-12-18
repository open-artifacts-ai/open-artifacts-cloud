// The release pipeline gate (cloud #264, #643): the few reads and pure rules
// that decide whether main may take a new pin while a release is still in
// flight. Used by pin-bump.ts's `land`, the only writer of main's pin. The plan
// deliberately does not read it (#643): a new pin's CI overlaps the previous
// release's deploys.
//
// This was the surviving part of pin-bump-arm.ts (cloud #643, Slice 3B). The
// arming rules went with direct mode: `land` in pin-bump.ts replaces them.
import { reading } from "./gh-reading.ts";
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

/** Workflows that must be idle before main's pin moves (#309, #642, #729). */
export const RELEASE_WORKFLOW = "release.yml";
export const RELEASE_WINDOW = 30;

// Gate, watcher and retry must agree on which run actually attempted a
// release. A manual policy check never builds a release or runs prod.
export function releaseAttempts<T extends { event: string }>(
  runs: T[],
  title: (r: T) => string,
): T[] {
  if (!Array.isArray(runs) || runs.length > RELEASE_WINDOW)
    throw new Error("unreadable release runs");
  const attempts = runs.filter(
    (r) =>
      r.event !== "workflow_dispatch" || title(r) !== "release (caller check)",
  );
  if (!attempts.length && runs.length === RELEASE_WINDOW)
    throw new Error("cannot determine latest release behind caller checks");
  return attempts;
}

export const GATE_WORKFLOWS = [RELEASE_WORKFLOW, "deploy-hosted-platform.yml"];
export const ACTIVE_STATUSES = [
  "waiting",
  "pending",
  "requested",
  "queued",
  "in_progress",
];
/** One workflow's newest completed run on main, as readGate reads it. */
export type ReleaseRun = {
  workflow: string;
  id: number;
  /** From readGate's completed query; anything but "completed" reads as unknown. */
  status: string | null;
  conclusion: string | null;
  attempt: number;
  event: string;
  title: string;
  branch: string;
  /** When the run (its latest attempt) last changed; newest wins. */
  at: string;
};
/**
 * Pure: whether `r` is a release run that failed on attempt 1 with its
 * automatic rerun still to come (release-watch.yml reruns the failed jobs of
 * every red release run on main once). A later failure never holds the pin:
 * while that rerun is queued or running, the busy rule holds it instead. A
 * manual deploy is not rerun, so its failure never holds it.
 */
export function rerunComing(r: ReleaseRun): boolean {
  // A cancelled run reads as failed, but the watcher reruns none, so none is
  // awaited here.
  return (
    r.workflow === RELEASE_WORKFLOW &&
    reading(r.status, r.conclusion) === "failed" &&
    r.conclusion !== "cancelled" &&
    r.branch === "main" &&
    r.attempt === 1
  );
}
export type Gate = {
  /** Gate workflows with a run still waiting, queued or running. */
  busy: string[];
  /** main's current PUBLIC_PIN tag. */
  mainTag: string;
  /** The newest completed release.yml run on main, or null when there is none. */
  newest: ReleaseRun | null;
};
/**
 * Pure: why a qualifying pin must wait, or undefined when main may move. A
 * failed release never parks the next one (cloud #727): the gate shuts only
 * while a release run is queued or in progress, or while the newest one failed
 * on attempt 1 and its automatic rerun is still to come. Whether the last release reached
 * prod is not asked: the next release deploys every target.
 */
export function gateRefusal(g: Gate): string | undefined {
  if (g.busy.length > 0)
    return `candidate open: ${g.busy.join(", ")} queued or in progress`;
  const n = g.newest;
  // An unknown run is still in flight as far as we can tell: never land.
  if (
    n &&
    (!Number.isSafeInteger(n.attempt) ||
      n.attempt < 1 ||
      reading(n.status, n.conclusion) === "unknown")
  )
    return `candidate open: ${n.workflow} run ${n.id} has no readable result yet (status ${String(n.status)}, conclusion ${String(n.conclusion)}); reading again later`;
  if (n && rerunComing(n))
    return `candidate open: ${n.workflow} run ${n.id} failed on attempt ${n.attempt}; its automatic rerun is still to come`;
  return undefined;
}

/** main's `tag=` line, or "" when the pin is unreadable. */
const tagOf = (pin: string) => /^tag=(\S+)$/m.exec(pin)?.[1] ?? "";

/** Read the active counts and the newest completed release. Never page through the full history. */
export function readGate(exec: Exec, repo: string, mainPin: string): Gate {
  const mainTag = tagOf(mainPin);
  if (!/^v\d+\.\d+\.\d+$/.test(mainTag))
    throw new Error("main's PUBLIC_PIN has no valid tag=");
  const busy: string[] = [];
  let newest: ReleaseRun | null = null;
  for (const wf of GATE_WORKFLOWS) {
    for (const status of ACTIVE_STATUSES) {
      const count = gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${wf}/runs?status=${status}&per_page=1`,
        "--jq",
        ".total_count",
      ]).trim();
      const n = Number(count);
      if (!/^\d+$/.test(count) || !Number.isSafeInteger(n))
        throw new Error(`no count for ${wf} ${status}`);
      if (n > 0 && !busy.includes(wf)) busy.push(wf);
    }
    if (wf !== RELEASE_WORKFLOW) continue;
    // A read-only rehearsal cannot supersede a failed real release. Its
    // own failure is never retried by release-watch.
    const rows = JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${wf}/runs?status=completed&branch=main&per_page=${RELEASE_WINDOW}`,
        "--jq",
        "[.workflow_runs[] | {id, status, conclusion, attempt: .run_attempt, event, title: .display_title, branch: .head_branch, at: .updated_at}]",
      ]),
    ) as Omit<ReleaseRun, "workflow">[];
    const [r] = releaseAttempts(rows, (row) => row.title);
    if (!r) continue;
    if (
      !Number.isSafeInteger(r.id) ||
      r.id < 1 ||
      !Number.isSafeInteger(r.attempt) ||
      r.attempt < 1 ||
      r.branch !== "main" ||
      typeof r.at !== "string" ||
      !Number.isFinite(Date.parse(r.at))
    )
      throw new Error(`unreadable ${wf} run`);
    if (!newest || r.at > newest.at) newest = { workflow: wf, ...r };
  }
  return { busy, mainTag, newest };
}
