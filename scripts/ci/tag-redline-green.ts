// Staging first (cloud #729): a prod deploy of a tag refuses unless that exact
// tag has a green staging red-line. One check, two callers: the hand path
// (deploy-hosted-platform.yml's gate job) and release.yml's prod job.
//
// Green means a release.yml push run whose head sha is the tag's commit, whose
// `redline` job (or called `redline / *` jobs) all read as success through
// reading(). A missing run, a missing job, a running, skipped, cancelled or
// unreadable job, or any API error is a refusal, never a pass. Nothing waits.
//
// Reading ANOTHER run's jobs is fine; a run must not read its own. release.yml's
// prod job therefore passes `--needs <needs.redline.result>`: the same verdict
// function judges the result the run was handed, and no API is called.
//
// Usage: tag-redline-green.ts vX.Y.Z [--needs <result>]   (GH_TOKEN, GITHUB_REPOSITORY)
import { spawnSync } from "node:child_process";
import { reading } from "./gh-reading.ts";
import { type Exec, gh } from "./gh-retry.ts";

export type Job = {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
};
export type Verdict = { ok: true; run?: number } | { ok: false; why: string };

const isRedline = (n: unknown) =>
  typeof n === "string" && (n === "redline" || n.startsWith("redline / "));

/** Pure: green only when there is a redline job and every one reads success. */
export function redlineVerdict(jobs: Job[]): Verdict {
  const rl = jobs.filter((j) => isRedline(j.name));
  if (rl.length === 0) return { ok: false, why: "the run has no redline job" };
  for (const j of rl) {
    const r = reading(j.status, j.conclusion);
    if (r !== "success")
      return {
        ok: false,
        why: `${String(j.name)} reads ${r} (status ${String(j.status)}, conclusion ${String(j.conclusion)})`,
      };
  }
  return { ok: true };
}

const TAG = /^v\d+\.\d+\.\d+$/;
const SHA = /^[0-9a-f]{40}$/;
const json = (s: string): unknown => JSON.parse(s);

/** The tag's commit through its ref, peeling an annotated tag. Throws on any doubt. */
function tagCommit(exec: Exec, repo: string, tag: string): string {
  const ref = json(gh(exec, ["api", `repos/${repo}/git/ref/tags/${tag}`])) as {
    object?: { type?: string; sha?: string };
  };
  let o = ref.object;
  for (let i = 0; i < 3 && o?.type === "tag"; i++)
    o = (
      json(gh(exec, ["api", `repos/${repo}/git/tags/${o.sha}`])) as {
        object?: { type?: string; sha?: string };
      }
    ).object;
  if (o?.type !== "commit" || !SHA.test(o.sha ?? ""))
    throw new Error(`tag ${tag} does not resolve to a commit`);
  return o.sha as string;
}

export function checkTagRedline(
  exec: Exec,
  repo: string,
  tag: string,
): Verdict {
  if (!TAG.test(tag)) return { ok: false, why: "tag must be a stable vX.Y.Z" };
  try {
    const sha = tagCommit(exec, repo, tag);
    const runs = (
      json(
        gh(exec, [
          "api",
          `repos/${repo}/actions/workflows/release.yml/runs?event=push&head_sha=${sha}&per_page=20`,
        ]),
      ) as {
        workflow_runs?: { id?: number; head_sha?: string; event?: string }[];
      }
    ).workflow_runs;
    if (!Array.isArray(runs)) return { ok: false, why: "unreadable run list" };
    const at = runs.filter(
      (r) =>
        r.event === "push" && r.head_sha === sha && Number.isSafeInteger(r.id),
    );
    if (at.length === 0)
      return {
        ok: false,
        why: `no release.yml push run at ${tag}'s commit ${sha}`,
      };
    const whys: string[] = [];
    for (const r of at) {
      const jobs = (
        json(
          gh(exec, [
            "api",
            `repos/${repo}/actions/runs/${r.id}/jobs?filter=latest&per_page=100`,
          ]),
        ) as { jobs?: Job[] }
      ).jobs;
      if (!Array.isArray(jobs)) {
        whys.push(`run ${r.id}: unreadable jobs`);
        continue;
      }
      const v = redlineVerdict(jobs);
      if (v.ok) return { ok: true, run: r.id };
      whys.push(`run ${r.id}: ${v.why}`);
    }
    return { ok: false, why: whys.join("; ") };
  } catch (e) {
    return { ok: false, why: `unreadable: ${(e as Error).message}` };
  }
}

const realExec: Exec = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
};

/** Exit code: 0 green, 1 refused, 2 usage. */
export function main(
  argv: string[],
  exec: Exec = realExec,
  repo = process.env.GITHUB_REPOSITORY ?? "",
): number {
  const [tag, flag, result, ...rest] = argv;
  const usage =
    !tag ||
    rest.length > 0 ||
    (flag !== undefined && (flag !== "--needs" || result === undefined));
  if (usage) {
    console.error("usage: tag-redline-green.ts vX.Y.Z [--needs <result>]");
    return 2;
  }
  if (!TAG.test(tag)) {
    console.error("tag must be a stable vX.Y.Z");
    return 2;
  }
  const v: Verdict =
    flag === "--needs"
      ? redlineVerdict([
          { name: "redline", status: "completed", conclusion: result },
        ])
      : checkTagRedline(exec, repo, tag);
  if (v.ok) {
    console.log(
      `staging red-line is green for ${tag}${v.run ? ` (run ${v.run})` : ""}`,
    );
    return 0;
  }
  console.error(`staging first: no green red-line for ${tag}: ${v.why}`);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`)
  process.exit(main(process.argv.slice(2)));
