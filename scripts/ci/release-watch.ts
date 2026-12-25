// Event evidence and issue decisions. A pin workflow's conclusion describes
// the job only. Reconciliation checks the live pin independently of that job.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectPinLandTriage,
  formatPinLandTriageBody,
  type PinLandTriage,
  type PinLandTriageContext,
  parsePinLandTriageContext,
  TRIAGE_CONTEXT_ARTIFACT,
  TRIAGE_CONTEXT_FILE,
  triageContextArtifactName,
  withRunAttemptUrl,
} from "./cloud-pin-land-triage.ts";
import { type Reading, reading } from "./gh-reading.ts";
import { type Exec, gh } from "./gh-retry.ts";
import {
  compareTags,
  type Pin,
  PUBLIC_REPO,
  pinPair,
  reader,
  resolveSha,
} from "./pin-bump.ts";

export type FailedJob = { name: string; failedStep: string };
export type Watched = "release" | "pin-bump" | "pin-land";
export type DecideInput = {
  /** The watched workflow; release when omitted. */
  workflow?: Watched;
  status?: unknown;
  conclusion: unknown;
  /** Why collect() could not read the run; the run then reads as unknown. */
  note?: string;
  attempt: number;
  runName: string;
  tag: string;
  runUrl: string;
  failedJobs: FailedJob[];
  versions?: string;
  context?: PinLandTriageContext;
  /** Optional structured triage enrichment for a failed pin-land run. */
  pinLandTriage?: PinLandTriage;
};
export type Decision = {
  action: "rerun" | "gaveup" | "pinfailed" | "close" | "none";
  tag: string;
  title: string;
  body: string;
  /** One line for the step log: why nothing was done, when nothing was. */
  log: string;
};

export { type Reading, reading };

/** The run-name is `release` or `release (drill)` (it cannot hold the tag). */
export function parseRunName(name: string): { drill: boolean } {
  const m = /^release( \(drill\))?$/.exec(name.trim());
  if (!m) throw new Error(`release-watch: unreadable run name "${name}"`);
  return { drill: m[1] !== undefined };
}

/** The watched workflow of a run, from its file path. */
export function workflowOf(path: string): Watched {
  const m = /(?:^|\/)(release|pin-bump|pin-land)\.ya?ml$/.exec(path.trim());
  if (!m) throw new Error(`release-watch: unwatched workflow "${path}"`);
  return m[1] as Watched;
}

/** The `tag=vX.Y.Z` line of PUBLIC_PIN. Throws when missing or malformed. */
export function parsePin(text: string): string {
  const m = /^tag=(\S+)\s*$/m.exec(text);
  const tag = m?.[1];
  if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag))
    throw new Error("release-watch: unreadable tag in PUBLIC_PIN");
  return tag;
}

function describeFailure(i: DecideInput, tag: string): string {
  const jobs = i.failedJobs.length
    ? i.failedJobs
    : [{ name: "unknown", failedStep: "unknown" }];
  const stages = jobs
    .map((j) => `- stage: ${j.name}, failed step: ${j.failedStep}`)
    .join("\n");
  const versions = i.versions?.trim()
    ? `per-Worker versions:\n${i.versions.trim()}`
    : "per-Worker versions: not recorded";
  return `tag: ${tag}\n${stages}\nrun: ${i.runUrl}\n${versions}`;
}

function decidePin(i: DecideInput, workflow: Watched): Decision {
  const title = `pin failed: ${workflow}`;
  const none = (log: string): Decision => ({
    action: "none",
    tag: "",
    title,
    body: "",
    log,
  });
  const raw = `status=${String(i.status)} conclusion=${String(i.conclusion)}`;
  if (i.note) return none(`unknown: ${i.note} (${raw})`);
  const r = reading(i.status, i.conclusion);
  if (r === "success")
    return none(
      `pin job ${i.context?.action ?? "finished"}: only a verified main pin can close this issue`,
    );
  if (r === "skipped") return none(`skipped: nothing to do (${raw})`);
  if (r === "unknown") return none(`unknown: changing nothing (${raw})`);
  if (i.conclusion === "cancelled") return none("cancelled: left alone");
  const jobs = i.failedJobs.length
    ? i.failedJobs
    : [{ name: "unknown", failedStep: "unknown" }];
  const stages = jobs
    .map((j) => `- job: ${j.name}, failed step: ${j.failedStep}`)
    .join("\n");
  const body =
    workflow === "pin-land"
      ? formatPinLandTriageBody({
          attempt: i.attempt,
          runUrl: i.runUrl,
          pinLandFailedJobs: jobs,
          triage: i.pinLandTriage,
        })
      : `${workflow} failed (attempt ${i.attempt}).\n\n${stages}\nrun: ${i.runUrl}`;
  return {
    action: "pinfailed",
    tag: "",
    title,
    body,
    log: "pin run failed: one issue, nothing is rerun",
  };
}

export function decide(i: DecideInput): Decision {
  if (i.workflow && i.workflow !== "release") return decidePin(i, i.workflow);
  const { drill } = parseRunName(i.runName);
  const tag = parsePin(`tag=${i.tag}`);
  const title = `${drill ? "release drill failed" : "release failed"}: ${tag}`;
  const none = (log: string): Decision => ({
    action: "none",
    tag,
    title,
    body: "",
    log,
  });
  const raw = `status=${String(i.status)} conclusion=${String(i.conclusion)} attempt=${String(i.attempt)}`;
  if (!Number.isInteger(i.attempt) || i.attempt < 1)
    return none(`unknown: attempt is not a positive integer (${raw})`);
  if (i.note) return none(`unknown: ${i.note} (${raw})`);
  const r = reading(i.status, i.conclusion);
  if (r === "success")
    return {
      action: "close",
      tag,
      title,
      body: `Green: ${i.runUrl} (attempt ${i.attempt}). Platform deploy verified (fleet rollout coverage is tracked separately via fleet_done). Closing.`,
      log: "success: closing the issue if one is open",
    };
  if (r === "skipped") return none(`skipped: nothing to do (${raw})`);
  if (r === "unknown") return none(`unknown: changing nothing (${raw})`);
  if (i.conclusion === "cancelled") return none("cancelled: left alone");
  const facts = describeFailure(i, tag);
  if (i.attempt === 1)
    return {
      action: "rerun",
      tag,
      title,
      body: `Release attempt 1 failed. Only the failed jobs are eligible for a single retry.\n\n${facts}`,
      log: "attempt 1 failed, checking the run and gate before retry",
    };
  return {
    action: "gaveup",
    tag,
    title,
    body: `gave up: attempt ${i.attempt} failed too, nothing is rerun. A person picks it up.\n\n${facts}`,
    log: "gave up: nothing is rerun",
  };
}

type Job = {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  steps?: { name?: unknown; status?: unknown; conclusion?: unknown }[];
};

function json<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`release-watch: unreadable ${what}`);
  }
}

export type CollectInput = {
  workflow?: Watched;
  repo: string;
  runId: string;
  status: unknown;
  conclusion: unknown;
  attempt: number;
  runName: string;
  runUrl: string;
  headSha: string;
};

/**
 * Reads the tag, and for a failed run its failed jobs and versions text. Any
 * job list that is unreadable, wrongly shaped or has no job reading failed
 * gives a `note`, so decide() reads the run as unknown and reruns nothing. An
 * artifact error only makes versions "not recorded".
 */
export function collect(
  c: CollectInput,
  exec: Exec,
  readArtifact: (id: number, file?: string) => string,
): DecideInput {
  const workflow = c.workflow ?? "release";
  const pinRun = workflow !== "release";
  const out: DecideInput = {
    workflow,
    status: c.status,
    conclusion: c.conclusion,
    attempt: c.attempt,
    runName: c.runName,
    tag: pinRun
      ? ""
      : parsePin(
          gh(exec, [
            "api",
            "-H",
            "Accept: application/vnd.github.raw+json",
            `repos/${c.repo}/contents/PUBLIC_PIN?ref=${c.headSha}`,
          ]),
        ),
    runUrl: withRunAttemptUrl(c.runUrl, c.attempt),
    failedJobs: [],
  };
  const r = reading(c.status, c.conclusion);
  const failedRun = r === "failed" && c.conclusion !== "cancelled";
  if (workflow === "pin-land" && (failedRun || r === "success"))
    out.context = readContext(c, exec, readArtifact);
  if (!failedRun) return out;
  const api = `repos/${c.repo}/actions/runs/${c.runId}`;
  const jobsPath = `${api}/attempts/${c.attempt}/jobs?per_page=100`;
  let jobs: Job[];
  try {
    const jobsText = gh(exec, [
      "api",
      jobsPath,
      "--paginate",
      "--jq",
      "{jobs: .jobs}",
    ]);
    // --paginate with --jq prints one object per page.
    jobs = [];
    for (const page of jobsText.trim().split(/\n(?=\{)/)) {
      const parsed = json<{ jobs?: unknown }>(page, "jobs list");
      if (!parsed || !Array.isArray(parsed.jobs))
        throw new Error("release-watch: jobs list has the wrong shape");
      jobs.push(...(parsed.jobs as Job[]));
    }
  } catch (e) {
    out.note = `the job list is unreadable (${(e as Error).message})`;
    return out;
  }
  const failed = jobs.filter(
    (j) => reading(j.status, j.conclusion) === "failed",
  );
  if (failed.length === 0) {
    out.note = "the run failed but no job reads as failed";
    return out;
  }
  out.failedJobs = failed.map((j) => ({
    name: String(j.name),
    failedStep: String(
      j.steps?.find((s) => reading(s.status, s.conclusion) === "failed")
        ?.name ?? "unknown",
    ),
  }));
  if (pinRun) {
    if (workflow === "pin-land") {
      const context = out.context;
      try {
        out.pinLandTriage = collectPinLandTriage(
          {
            repo: c.repo,
            headSha: c.headSha,
            ...(context ? { context } : {}),
          },
          exec,
        );
      } catch {
        // Enrichment always fails open; never block issue reporting.
      }
    }
    return out;
  }
  // Parallel jobs can arrive in either order, even across pages. Keep
  // release signatures and version evidence stable without sorting steps
  // inside a job or dropping two failures with the same name.
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  out.failedJobs.sort(
    (a, b) => compare(a.name, b.name) || compare(a.failedStep, b.failedStep),
  );
  try {
    const list = json<{
      artifacts?: { id: number; name: string; expired?: boolean }[];
    }>(gh(exec, ["api", `${api}/artifacts?per_page=100`]), "artifact list");
    if (!Array.isArray(list.artifacts))
      throw new Error("release-watch: unreadable artifact list");
    const texts: string[] = [];
    for (const j of out.failedJobs) {
      const a = list.artifacts.find(
        (x) => x.name === `worker-versions-${j.name}` && !x.expired,
      );
      if (a) texts.push(`${j.name}:\n${readArtifact(a.id).trim()}`);
    }
    if (texts.length) out.versions = texts.join("\n");
  } catch {
    // Versions are a courtesy; the action never depends on them.
  }
  return out;
}

/** An artifact can explain a failure, never authorize a repair or close. */
function readContext(
  c: CollectInput,
  exec: Exec,
  readArtifact: (id: number, file?: string) => string,
): PinLandTriageContext | undefined {
  if (!Number.isSafeInteger(c.attempt) || c.attempt < 1) return;
  try {
    const list = json<{
      artifacts: { id: number; name: string; expired?: boolean }[];
    }>(
      gh(exec, [
        "api",
        `repos/${c.repo}/actions/runs/${c.runId}/artifacts?per_page=100`,
      ]),
      "artifact list",
    );
    const find = (name: string) =>
      list.artifacts.find((x) => x.name === name && !x.expired);
    const scoped = find(triageContextArtifactName(c.attempt));
    const artifact = scoped ?? find(TRIAGE_CONTEXT_ARTIFACT);
    if (!artifact || !Number.isSafeInteger(artifact.id)) return;
    const context = parsePinLandTriageContext(
      readArtifact(artifact.id, TRIAGE_CONTEXT_FILE),
    );
    if (
      context &&
      (context.runAttempt === c.attempt ||
        (scoped && context.runAttempt === undefined))
    )
      return context;
  } catch {
    // Includes expired, missing, rate-limited and corrupt archives.
  }
}

/** Read the file at an immutable head and resolve its *tag*, not a same-name branch. */
export function readMain(exec: Exec, repo: string) {
  const r = reader(exec, repo);
  const head = r.sha("git/ref/heads/main");
  const text = r.raw("PUBLIC_PIN", head);
  const pin = pinPair(text);
  if (resolveSha(exec, PUBLIC_REPO, pin.tag) !== pin.sha)
    throw new Error("main's PUBLIC_PIN disagrees with the public tag");
  return { head, text, pin };
}

/** Both endpoints must still resolve. A version number alone proves no ancestry. */
export function covers(exec: Exec, actual: Pin, target: Pin): boolean {
  const order = compareTags(actual.tag, target.tag);
  if (order < 0 || resolveSha(exec, PUBLIC_REPO, target.tag) !== target.sha)
    return false;
  if (actual.tag === target.tag) return actual.sha === target.sha;
  if (
    order === 0 ||
    actual.sha === target.sha ||
    resolveSha(exec, PUBLIC_REPO, actual.tag) !== actual.sha
  )
    return false;
  const result = JSON.parse(
    gh(exec, [
      "api",
      `repos/${PUBLIC_REPO}/compare/${target.sha}...${actual.sha}?per_page=1`,
      "--jq",
      "{status, ahead_by, behind_by, base: .base_commit.sha, merge: .merge_base_commit.sha}",
    ]),
  );
  return (
    result.status === "ahead" &&
    Number.isSafeInteger(result.ahead_by) &&
    result.ahead_by > 0 &&
    result.behind_by === 0 &&
    result.base === target.sha &&
    result.merge === target.sha
  );
}

/** Downloads the artifact zip and returns the requested file from it. */
export function readArtifactReal(
  repo: string,
): (id: number, file?: string) => string {
  return (id, file = "worker-versions.txt") => {
    const dl = spawnSync(
      "gh",
      ["api", `repos/${repo}/actions/artifacts/${id}/zip`],
      {
        maxBuffer: 20 * 1024 * 1024,
      },
    );
    if (dl.status !== 0)
      throw new Error(`release-watch: artifact ${id} download failed`);
    const dir = mkdtempSync(join(tmpdir(), "release-watch-"));
    const zip = join(dir, "a.zip");
    try {
      writeFileSync(zip, dl.stdout);
      const un = spawnSync("unzip", ["-p", zip, file], {
        encoding: "utf8",
      });
      if (un.status !== 0)
        throw new Error(`release-watch: artifact ${id} has no ${file}`);
      return un.stdout;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
