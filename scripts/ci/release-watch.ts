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
  conclusion: string;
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
};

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
  const none: Decision = { action: "none", tag, title, body: "" };
  if (i.conclusion === "success")
    return {
      action: "close",
      tag,
      title,
      body: `Green: ${i.runUrl} (attempt ${i.attempt}). Closing.`,
    };
  if (i.conclusion !== "failure" && i.conclusion !== "timed_out") return none;
  const facts = describeFailure(i, tag);
  if (i.attempt <= 1)
    return {
      action: "rerun",
      tag,
      title,
      body: `attempt 1 failed, rerunning the failed jobs once.\n\n${facts}`,
    };
  return {
    action: "gaveup",
    tag,
    title,
    body: `gave up: attempt ${i.attempt} failed too, nothing is rerun. A person picks it up.\n\n${facts}`,
  };
}

type Job = {
  name: string;
  conclusion: string | null;
  steps?: { name: string; conclusion: string | null }[];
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
  conclusion: string;
  attempt: number;
  runName: string;
  runUrl: string;
  headSha: string;
};

/** Reads failed jobs and the versions text. A success reads nothing. */
export function collect(
  c: CollectInput,
  exec: Exec,
  readArtifact: (id: number) => string,
): DecideInput {
  const out: DecideInput = {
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
  if (c.conclusion !== "failure" && c.conclusion !== "timed_out") return out;
  const api = `repos/${c.repo}/actions/runs/${c.runId}`;
  const jobsText = gh(exec, [
    "api",
    `${api}/jobs?filter=latest&per_page=100`,
    "--paginate",
    "--jq",
    "{jobs: .jobs}",
  ]);
  // --paginate with --jq prints one object per page; accept either shape.
  const pages = jobsText
    .trim()
    .split(/\n(?=\{)/)
    .map((p) => json<{ jobs?: Job[] }>(p, "jobs list"));
  const jobs = pages.flatMap((p) => p.jobs ?? []);
  const failed = jobs.filter(
    (j) => j.conclusion === "failure" || j.conclusion === "timed_out",
  );
  if (failed.length === 0)
    throw new Error("release-watch: the run failed but no job did");
  out.failedJobs = failed.map((j) => ({
    name: j.name,
    failedStep:
      j.steps?.find((s) => s.conclusion === "failure")?.name ?? "unknown",
  }));
  const list = json<{
    artifacts?: { id: number; name: string; expired?: boolean }[];
  }>(gh(exec, ["api", `${api}/artifacts?per_page=100`]), "artifact list");
  if (!Array.isArray(list.artifacts))
    throw new Error("release-watch: unreadable artifact list");
  const texts: string[] = [];
  for (const j of failed) {
    const a = list.artifacts.find(
      (x) => x.name === `worker-versions-${j.name}` && !x.expired,
    );
    if (a) texts.push(`${j.name}:\n${readArtifact(a.id).trim()}`);
  }
  if (texts.length) out.versions = texts.join("\n");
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
  const attempt = Number(need("ATTEMPT"));
  if (!Number.isInteger(attempt) || attempt < 1)
    throw new Error("release-watch: unreadable ATTEMPT");
  const input = collect(
    {
      repo,
      runId: need("RUN_ID"),
      conclusion: need("CONCLUSION"),
      attempt,
      runName: need("RUN_NAME"),
      runUrl: need("RUN_URL"),
      headSha: need("HEAD_SHA"),
    },
    realExec,
    readArtifactReal(repo),
  );
  const d = decide(input);
  const delim = `EOF_${Math.random().toString(36).slice(2)}`;
  const text = `action=${d.action}\ntag=${d.tag}\ntitle=${d.title}\nbody<<${delim}\n${d.body}\n${delim}\n`;
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, text);
  else process.stdout.write(text);
}

if (import.meta.url === `file://${process.argv[1]}`)
  main(process.argv.slice(2));
