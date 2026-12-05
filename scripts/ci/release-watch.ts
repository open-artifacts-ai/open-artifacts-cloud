// The release watcher (release-watch.yml). A failed `release` run gets one
// automatic rerun of its failed jobs; a second failure gives up. One open
// issue per failed tag keeps the message; a green run closes it.
// A red pin-bump or pin-land run writes a message on one open issue, "pin
// failed: <workflow>"; nothing is rerun, and a later green run of the same
// workflow closes it.
//
// decide() is pure. collect() reads the jobs and the per-Worker versions
// artifact through an injected exec. The CLI joins them and writes the
// step outputs: action (rerun, gaveup, close, none), tag, title, body.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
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
  /** A pin run: whether any of its jobs ran (an idle run has none). Default true. */
  ranAJob?: boolean;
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
  if (r === "success") {
    if (i.ranAJob === false)
      return none("green but no job ran: nothing to close");
    return {
      action: "close",
      tag: "",
      title,
      body: `Green: ${i.runUrl}. Closing.`,
      log: "success: closing the issue if one is open",
    };
  }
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
      : `${workflow} failed (attempt ${i.attempt}); nothing is rerun. A person picks it up.\n\n${stages}\nrun: ${i.runUrl}`;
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
      body: `Green: ${i.runUrl} (attempt ${i.attempt}). Closing.`,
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
      body: `attempt 1 failed, rerunning the failed jobs once.\n\n${facts}`,
      log: "attempt 1 failed: rerunning the failed jobs once",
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
  if (!failedRun && !(pinRun && r === "success")) return out;
  const api = `repos/${c.repo}/actions/runs/${c.runId}`;
  const validAttempt = Number.isInteger(c.attempt) && c.attempt >= 1;
  const jobsPath = validAttempt
    ? `${api}/attempts/${c.attempt}/jobs?per_page=100`
    : `${api}/jobs?filter=latest&per_page=100`;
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
  if (!failedRun) {
    // A green pin run that ran no job (an idle event) closes nothing.
    out.ranAJob = jobs.some(
      (j) => reading(j.status, j.conclusion) === "success",
    );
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
      let context: PinLandTriageContext | undefined;
      try {
        const list = json<{
          artifacts?: { id: number; name: string; expired?: boolean }[];
        }>(gh(exec, ["api", `${api}/artifacts?per_page=100`]), "artifact list");
        const expectedName = triageContextArtifactName(c.attempt);
        const artifacts = Array.isArray(list.artifacts) ? list.artifacts : [];
        const scopedArt = artifacts.find(
          (x) => x.name === expectedName && !x.expired,
        );
        const legacyArt =
          !scopedArt && expectedName !== TRIAGE_CONTEXT_ARTIFACT
            ? artifacts.find(
                (x) => x.name === TRIAGE_CONTEXT_ARTIFACT && !x.expired,
              )
            : undefined;
        const ctxArt = scopedArt ?? legacyArt;
        if (ctxArt) {
          const parsed = parsePinLandTriageContext(
            readArtifact(ctxArt.id, TRIAGE_CONTEXT_FILE),
          );
          if (parsed) {
            const matchesAttempt =
              !validAttempt ||
              (scopedArt !== undefined
                ? parsed.runAttempt === undefined ||
                  parsed.runAttempt === c.attempt
                : parsed.runAttempt === c.attempt);
            if (matchesAttempt) context = parsed;
          }
        }
      } catch {
        // Triage context artifact is optional; fall back to API lookup.
      }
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
  try {
    const list = json<{
      artifacts?: { id: number; name: string; expired?: boolean }[];
    }>(gh(exec, ["api", `${api}/artifacts?per_page=100`]), "artifact list");
    if (!Array.isArray(list.artifacts))
      throw new Error("release-watch: unreadable artifact list");
    const texts: string[] = [];
    for (const j of failed) {
      const a = list.artifacts.find(
        (x) => x.name === `worker-versions-${String(j.name)}` && !x.expired,
      );
      if (a) texts.push(`${String(j.name)}:\n${readArtifact(a.id).trim()}`);
    }
    if (texts.length) out.versions = texts.join("\n");
  } catch {
    // Versions are a courtesy; the action never depends on them.
  }
  return out;
}

const realExec: Exec = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
};

/** Downloads the artifact zip and returns the requested file from it. */
function readArtifactReal(repo: string): (id: number, file?: string) => string {
  return (id, file = "worker-versions.txt") => {
    const dir = mkdtempSync(join(tmpdir(), "release-watch-"));
    const zip = join(dir, "a.zip");
    const dl = spawnSync(
      "gh",
      ["api", `repos/${repo}/actions/artifacts/${id}/zip`],
      {
        maxBuffer: 20 * 1024 * 1024,
      },
    );
    if (dl.status !== 0)
      throw new Error(`release-watch: artifact ${id} download failed`);
    writeFileSync(zip, dl.stdout);
    const un = spawnSync("unzip", ["-p", zip, file], {
      encoding: "utf8",
    });
    if (un.status !== 0)
      throw new Error(`release-watch: artifact ${id} has no ${file}`);
    return un.stdout;
  };
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`release-watch: ${name} is not set`);
  return v;
}

export function main(argv: string[]): void {
  if (argv[0] !== "decide") throw new Error("usage: release-watch.ts decide");
  const repo = need("REPO");
  const attempt = Number(process.env.ATTEMPT);
  const input = collect(
    {
      repo,
      runId: need("RUN_ID"),
      status: process.env.STATUS,
      conclusion: process.env.CONCLUSION,
      attempt,
      runName: need("RUN_NAME"),
      workflow: workflowOf(need("WORKFLOW_PATH")),
      runUrl: need("RUN_URL"),
      headSha: need("HEAD_SHA"),
    },
    realExec,
    readArtifactReal(repo),
  );
  const d = decide(input);
  process.stderr.write(`release-watch: ${d.action}: ${d.log}\n`);
  const bodyFile = process.env.BODY_FILE;
  if (bodyFile) {
    writeFileSync(bodyFile, d.body, "utf8");
  }
  const delim = `EOF_${Math.random().toString(36).slice(2)}`;
  const text = bodyFile
    ? `action=${d.action}\ntag=${d.tag}\ntitle=${d.title}\n`
    : `action=${d.action}\ntag=${d.tag}\ntitle=${d.title}\nbody<<${delim}\n${d.body}\n${delim}\n`;
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, text);
  else process.stdout.write(text);
}

if (import.meta.url === `file://${process.argv[1]}`)
  main(process.argv.slice(2));
