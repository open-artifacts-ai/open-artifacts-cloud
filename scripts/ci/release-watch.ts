// The release watcher (release-watch.yml). A failed `release` run gets one
// automatic rerun of its failed jobs; a second failure gives up. One open
// issue per failed tag keeps the message; a green run closes it.
//
// decide() is pure. collect() reads the jobs and the per-Worker versions
// artifact through an injected exec. The CLI joins them and writes the
// step outputs: action (rerun, gaveup, close, none), tag, title, body.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Exec, gh } from "./gh-retry.ts";

export type FailedJob = { name: string; failedStep: string };
export type DecideInput = {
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
};
export type Decision = {
  action: "rerun" | "gaveup" | "close" | "none";
  tag: string;
  title: string;
  body: string;
  /** One line for the step log: why nothing was done, when nothing was. */
  log: string;
};

export type Reading = "success" | "failed" | "skipped" | "unknown";
const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
]);
/**
 * The one reading of a run, job or step result. Mirrors pin-bump.ts's
 * reading() (cloud #739, 229213a1); it should become one shared module once
 * #739 lands. Only an explicit result acts. Anything else is unknown: change
 * nothing, say so, and leave it to the next event.
 */
export function reading(status: unknown, conclusion: unknown): Reading {
  if (status !== "completed") return "unknown";
  if (conclusion === "success") return "success";
  if (conclusion === "skipped") return "skipped";
  if (typeof conclusion === "string" && FAILED_CONCLUSIONS.has(conclusion))
    return "failed";
  return "unknown";
}

/** The run-name is `release` or `release (drill)` (it cannot hold the tag). */
export function parseRunName(name: string): { drill: boolean } {
  const m = /^release( \(drill\))?$/.exec(name.trim());
  if (!m) throw new Error(`release-watch: unreadable run name "${name}"`);
  return { drill: m[1] !== undefined };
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

export function decide(i: DecideInput): Decision {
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
  readArtifact: (id: number) => string,
): DecideInput {
  const out: DecideInput = {
    status: c.status,
    conclusion: c.conclusion,
    attempt: c.attempt,
    runName: c.runName,
    tag: parsePin(
      gh(exec, [
        "api",
        "-H",
        "Accept: application/vnd.github.raw+json",
        `repos/${c.repo}/contents/PUBLIC_PIN?ref=${c.headSha}`,
      ]),
    ),
    runUrl: c.runUrl,
    failedJobs: [],
  };
  if (
    reading(c.status, c.conclusion) !== "failed" ||
    c.conclusion === "cancelled"
  )
    return out;
  const api = `repos/${c.repo}/actions/runs/${c.runId}`;
  let failed: Job[];
  try {
    const jobsText = gh(exec, [
      "api",
      `${api}/jobs?filter=latest&per_page=100`,
      "--paginate",
      "--jq",
      "{jobs: .jobs}",
    ]);
    // --paginate with --jq prints one object per page.
    const jobs: Job[] = [];
    for (const page of jobsText.trim().split(/\n(?=\{)/)) {
      const parsed = json<{ jobs?: unknown }>(page, "jobs list");
      if (!parsed || !Array.isArray(parsed.jobs))
        throw new Error("release-watch: jobs list has the wrong shape");
      jobs.push(...(parsed.jobs as Job[]));
    }
    failed = jobs.filter((j) => reading(j.status, j.conclusion) === "failed");
  } catch (e) {
    out.note = `the job list is unreadable (${(e as Error).message})`;
    return out;
  }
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

/** Downloads the artifact zip and returns worker-versions.txt from it. */
function readArtifactReal(repo: string): (id: number) => string {
  return (id) => {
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
    const un = spawnSync("unzip", ["-p", zip, "worker-versions.txt"], {
      encoding: "utf8",
    });
    if (un.status !== 0)
      throw new Error(
        `release-watch: artifact ${id} has no worker-versions.txt`,
      );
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
      runUrl: need("RUN_URL"),
      headSha: need("HEAD_SHA"),
    },
    realExec,
    readArtifactReal(repo),
  );
  const d = decide(input);
  process.stderr.write(`release-watch: ${d.action}: ${d.log}\n`);
  const delim = `EOF_${Math.random().toString(36).slice(2)}`;
  const text = `action=${d.action}\ntag=${d.tag}\ntitle=${d.title}\nbody<<${delim}\n${d.body}\n${delim}\n`;
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, text);
  else process.stdout.write(text);
}

if (import.meta.url === `file://${process.argv[1]}`)
  main(process.argv.slice(2));
