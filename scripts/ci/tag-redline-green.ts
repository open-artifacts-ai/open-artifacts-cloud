// Staging first (cloud #729): a prod deploy of a tag refuses unless that exact
// tag has a green staging red-line. One check, two callers: the hand path
// (deploy-hosted-platform.yml's gate job) and release.yml's prod job.
//
// Green means either:
//   1. a non-drill release.yml run (push or workflow_dispatch, display_title
//      "release") whose head sha is the tag's commit and whose required called
//      jobs (`redline / platform-tags`, `redline / t19`, `redline / redline`,
//      plus any other `redline / *` job) all read as success through reading(),
//      except `redline / caller` may read skipped iff `caller / caller` is
//      present once and reads success (release.yml runs the OIDC check in the
//      pre-build `caller` job and skips it in the post-staging `redline` job); or
//   2. for pre-cutover tags staged before release.yml existed, a completed
//      successful legacy redline-staging.yml workflow_dispatch run on main
//      whose display_title is `redline-staging <tag>` and whose required jobs
//      (`platform-tags`, `t19`, `redline`) all read as success through reading().
// A missing run, a missing job, a drill run, a running, skipped, cancelled or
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

export const REQUIRED_RELEASE_REDLINE_JOBS = [
  "redline / platform-tags",
  "redline / t19",
  "redline / redline",
] as const;

export const REQUIRED_LEGACY_REDLINE_JOBS = [
  "platform-tags",
  "t19",
  "redline",
] as const;

const isRedline = (n: unknown) =>
  typeof n === "string" && (n === "redline" || n.startsWith("redline / "));

/** Pure: green only when every required redline job (and any other redline job, except `redline / caller` skipped when `caller / caller` succeeded in a release run) reads success. */
export function redlineVerdict(
  jobs: Job[],
  required: readonly string[] = REQUIRED_RELEASE_REDLINE_JOBS,
): Verdict {
  for (const name of required) {
    const hit = jobs.filter((j) => j.name === name);
    if (hit.length !== 1)
      return {
        ok: false,
        why: `${name}: ${hit.length === 0 ? "missing" : "more than one"}`,
      };
    const j = hit[0] as Job;
    const r = reading(j.status, j.conclusion);
    if (r !== "success")
      return {
        ok: false,
        why: `${name} reads ${r} (status ${String(j.status)}, conclusion ${String(j.conclusion)})`,
      };
  }
  for (const j of jobs) {
    if (isRedline(j.name) && !required.includes(j.name as string)) {
      const r = reading(j.status, j.conclusion);
      if (r === "success") continue;
      if (
        required === REQUIRED_RELEASE_REDLINE_JOBS &&
        j.name === "redline / caller" &&
        r === "skipped"
      ) {
        const callers = jobs.filter((c) => c.name === "caller / caller");
        if (callers.length !== 1)
          return {
            ok: false,
            why: `redline / caller reads skipped and caller / caller is ${callers.length === 0 ? "missing" : "more than one"}`,
          };
        const caller = callers[0] as Job;
        const cr = reading(caller.status, caller.conclusion);
        if (cr === "success") continue;
        return {
          ok: false,
          why: `redline / caller reads skipped and caller / caller reads ${cr} (status ${String(caller.status)}, conclusion ${String(caller.conclusion)})`,
        };
      }
      return {
        ok: false,
        why: `${String(j.name)} reads ${r} (status ${String(j.status)}, conclusion ${String(j.conclusion)})`,
      };
    }
  }
  return { ok: true };
}

const TAG = /^v\d+\.\d+\.\d+$/;
const SHA = /^[0-9a-f]{40}$/;
const json = (s: string): unknown => JSON.parse(s);

type WorkflowRun = {
  id?: number;
  head_sha?: string;
  head_branch?: string;
  event?: string;
  display_title?: string;
  status?: unknown;
  conclusion?: unknown;
  head_repository?: { full_name?: string };
};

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

function checkRunJobs(
  exec: Exec,
  repo: string,
  runId: number,
  required: readonly string[],
): Verdict {
  const body = json(
    gh(exec, [
      "api",
      `repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
    ]),
  ) as { total_count?: number; jobs?: Job[] };
  if (!Array.isArray(body.jobs))
    return { ok: false, why: `run ${runId}: unreadable jobs` };
  if (
    Number.isInteger(body.total_count) &&
    (body.total_count as number) > body.jobs.length
  )
    return { ok: false, why: `run ${runId}: jobs span more than one page` };
  const v = redlineVerdict(body.jobs, required);
  return v.ok
    ? { ok: true, run: runId }
    : { ok: false, why: `run ${runId}: ${v.why}` };
}

const RELEASE_PER_PAGE = 100;
const MAX_RELEASE_PAGES = 10;
const LEGACY_PER_PAGE = 100;
const MAX_LEGACY_PAGES = 10;

export function checkTagRedline(
  exec: Exec,
  repo: string,
  tag: string,
): Verdict {
  if (!TAG.test(tag)) return { ok: false, why: "tag must be a stable vX.Y.Z" };
  try {
    const sha = tagCommit(exec, repo, tag);
    const whys: string[] = [];

    // 1. release.yml: non-drill push or workflow_dispatch at the tag's commit.
    let releaseLookupOk = false;
    let releaseListComplete = false;
    let nonDrillReleaseCount = 0;
    try {
      let seen = 0;
      let unreadable = false;
      for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
        const body = json(
          gh(exec, [
            "api",
            `repos/${repo}/actions/workflows/release.yml/runs?head_sha=${sha}&per_page=${RELEASE_PER_PAGE}&page=${page}`,
          ]),
        ) as { total_count?: number; workflow_runs?: WorkflowRun[] };
        const runs = body.workflow_runs;
        if (!Array.isArray(runs)) {
          whys.push("release.yml: unreadable run list");
          unreadable = true;
          break;
        }
        seen += runs.length;
        const at = runs.filter(
          (r) =>
            (r.event === "push" || r.event === "workflow_dispatch") &&
            r.head_sha === sha &&
            r.display_title === "release" &&
            Number.isSafeInteger(r.id),
        );
        nonDrillReleaseCount += at.length;
        for (const r of at) {
          const v = checkRunJobs(
            exec,
            repo,
            r.id as number,
            REQUIRED_RELEASE_REDLINE_JOBS,
          );
          if (v.ok) return v;
          whys.push(v.why);
        }
        if (
          runs.length < RELEASE_PER_PAGE ||
          (typeof body.total_count === "number" && seen >= body.total_count)
        ) {
          releaseListComplete = true;
          break;
        }
      }
      if (!unreadable) {
        releaseLookupOk = true;
        if (!releaseListComplete) {
          whys.push(
            `release.yml: run list exceeded ${MAX_RELEASE_PAGES} pages without exhausting runs`,
          );
        } else if (nonDrillReleaseCount === 0) {
          whys.push(`no non-drill release.yml run at ${tag}'s commit ${sha}`);
        }
      }
    } catch (e) {
      releaseLookupOk = false;
      releaseListComplete = false;
      whys.push(`release.yml unreadable: ${(e as Error).message}`);
    }

    // 2. Legacy recovery: genuine pre-cutover tags (zero non-drill release.yml
    //    runs at the tag's commit) staged under redline-staging.yml.
    if (releaseLookupOk && releaseListComplete && nonDrillReleaseCount === 0) {
      try {
        const title = `redline-staging ${tag}`;
        for (let page = 1; page <= MAX_LEGACY_PAGES; page++) {
          const body = json(
            gh(exec, [
              "api",
              `repos/${repo}/actions/workflows/redline-staging.yml/runs?event=workflow_dispatch&branch=main&per_page=${LEGACY_PER_PAGE}&page=${page}`,
            ]),
          ) as { total_count?: number; workflow_runs?: WorkflowRun[] };
          const legacy = body.workflow_runs;
          if (!Array.isArray(legacy)) break;
          const matching = legacy.filter(
            (r) =>
              r.event === "workflow_dispatch" &&
              r.head_branch === "main" &&
              r.display_title === title &&
              reading(r.status, r.conclusion) === "success" &&
              (r.head_repository === undefined ||
                r.head_repository?.full_name === repo) &&
              Number.isSafeInteger(r.id),
          );
          for (const r of matching) {
            const v = checkRunJobs(
              exec,
              repo,
              r.id as number,
              REQUIRED_LEGACY_REDLINE_JOBS,
            );
            if (v.ok) return v;
            whys.push(`legacy ${v.why}`);
          }
          if (legacy.length < LEGACY_PER_PAGE) break;
          if (
            Number.isInteger(body.total_count) &&
            page * LEGACY_PER_PAGE >= (body.total_count as number)
          )
            break;
        }
      } catch {
        // Legacy fallback is optional; keep release.yml's reason.
      }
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
      ? redlineVerdict(
          REQUIRED_RELEASE_REDLINE_JOBS.map((name) => ({
            name,
            status: "completed",
            conclusion: result,
          })),
        )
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
