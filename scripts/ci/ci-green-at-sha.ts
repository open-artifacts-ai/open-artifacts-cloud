// Cloud CI is green at a commit when ANY completed ci.yml run at that exact
// sha, on any branch or event (the pin-land/* run that put the commit on main
// included), has every required job reading success through gh-reading.ts
// (cloud #729). A flake on main's push run then cannot strand a commit that
// already passed CI in full. A fast-forward lands the very same commit, so the
// proof is the same. Unknown or missing refuses; a red run at the sha refuses
// unless another run at the same sha is fully green. Read-only, no waiting.
//
// Usage: ci-green-at-sha.ts <owner/repo> <sha> <required job>...   (GH_TOKEN)
import { spawnSync } from "node:child_process";
import { reading } from "./gh-reading.ts";
import { type Exec, gh } from "./gh-retry.ts";
import { PIN_ONLY_STEP } from "./pin-only-step.ts";

export type Result = { ok: true; run: number } | { ok: false; why: string };

type Run = {
  id?: number;
  head_sha?: string;
  status?: string;
  conclusion?: string | null;
  created_at?: string;
  /** The latest attempt's number and start. */
  run_attempt?: number;
  run_started_at?: string;
};
type Job = {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  run_attempt?: unknown;
  started_at?: unknown;
  steps?: { name?: unknown; status?: unknown; conclusion?: unknown }[];
};

const SHA = /^[0-9a-f]{40}$/;

function jobsProblem(
  exec: Exec,
  repo: string,
  run: Run,
  required: string[],
): string | undefined {
  const id = run.id as number;
  let body: { total_count?: number; jobs?: Job[] };
  try {
    body = JSON.parse(
      gh(exec, [
        "api",
        "-X",
        "GET",
        `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`,
      ]),
    );
  } catch (e) {
    return `jobs unreadable (${(e as Error).message})`;
  }
  const jobs = body.jobs;
  if (!Array.isArray(jobs) || !Number.isInteger(body.total_count))
    return "jobs unreadable";
  if ((body.total_count as number) > jobs.length)
    return "jobs span more than one page";
  for (const n of required) {
    const hit = jobs.filter((j) => j.name === n);
    if (hit.length !== 1)
      return `job ${n}: ${hit.length === 0 ? "missing" : "more than one"}`;
    const j = hit[0] as Job;
    const r = reading(j.status, j.conclusion);
    if (r !== "success")
      return `job ${n} reads ${r} (status ${String(j.status)}, conclusion ${String(j.conclusion)})`;
    // A whole-workflow rerun counts; a failed-only rerun does not: it carries
    // the earlier attempt's green jobs, which the run's latest attempt never
    // ran. Such a job has an older run_attempt and started before the latest
    // attempt did.
    if (j.run_attempt !== run.run_attempt)
      return `job ${n} ran in attempt ${String(j.run_attempt)}, the run's latest is ${String(run.run_attempt)} (a failed-only rerun)`;
    if (
      typeof j.started_at !== "string" ||
      typeof run.run_started_at !== "string" ||
      j.started_at < run.run_started_at
    )
      return `job ${n} did not start in the run's latest attempt (a failed-only rerun, or unreadable times)`;
  }
  // Full CI only: a job whose pin-only step ran means the short path (skipped
  // means it did not; anything else is not known yet), pin-bump.ts's rule.
  for (const j of jobs)
    for (const st of j.steps ?? []) {
      if (st.name !== PIN_ONLY_STEP) continue;
      const sr = reading(st.status, st.conclusion);
      if (sr === "skipped") continue;
      if (sr === "unknown")
        return `job ${String(j.name)}'s ${PIN_ONLY_STEP} step is ${String(st.status)}/${String(st.conclusion)}: not known yet`;
      return `job ${String(j.name)} took the pin-only short path, not a full run`;
    }
  return undefined;
}

export function ciGreenAtSha(
  exec: Exec,
  repo: string,
  sha: string,
  required: string[],
): Result {
  if (!SHA.test(sha)) return { ok: false, why: "not a full commit sha" };
  let runs: Run[];
  try {
    const body = JSON.parse(
      gh(exec, [
        "api",
        "-X",
        "GET",
        `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`,
      ]),
    ) as { workflow_runs?: Run[] };
    if (!Array.isArray(body.workflow_runs))
      return { ok: false, why: "run list unreadable" };
    runs = body.workflow_runs;
  } catch (e) {
    return { ok: false, why: `run list unreadable (${(e as Error).message})` };
  }
  const at = runs
    .filter((r) => r.head_sha === sha && Number.isSafeInteger(r.id))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  if (at.length === 0) return { ok: false, why: `no ci.yml run at ${sha}` };
  const whys: string[] = [];
  for (const r of at) {
    if (r.status !== "completed") {
      whys.push(`run ${r.id} is ${String(r.status)}, not finished`);
      continue;
    }
    // Every cloud job is required, so the run's own result counts as well.
    if (reading(r.status, r.conclusion) !== "success") {
      whys.push(`run ${r.id}: conclusion ${String(r.conclusion)}`);
      continue;
    }
    const p = jobsProblem(exec, repo, r, required);
    if (!p) return { ok: true, run: r.id as number };
    whys.push(`run ${r.id}: ${p}`);
  }
  return { ok: false, why: whys.join("; ") };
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
export function main(argv: string[], exec: Exec = realExec): number {
  const [repo, sha, ...required] = argv;
  if (!repo || !sha || required.length === 0 || !SHA.test(sha)) {
    console.error(
      "usage: ci-green-at-sha.ts <owner/repo> <sha> <required job>...",
    );
    return 2;
  }
  const r = ciGreenAtSha(exec, repo, sha, required);
  if (r.ok) {
    console.log(`ci.yml run ${r.run} is green at ${sha}`);
    return 0;
  }
  console.error(r.why);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`)
  process.exit(main(process.argv.slice(2)));
