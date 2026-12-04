// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// cloud #729 PR 2: one release is one run of release.yml at one commit. Every
// job checks out github.sha (or the public repo at the pinned commit, through
// the overlay), never main's head and never a copy of it. No step asks the
// GitHub API what another job of this run did: needs: says it. In a drill
// (inputs.drill) no job runs in a production Environment.
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = join(root, ".github/workflows");
const FILE = join(DIR, "release.yml");
// biome-ignore lint/suspicious/noExplicitAny: parsed workflow YAML
type Any = any;
const wf = (): Any => parse(readFileSync(FILE, "utf8"));
const jobsOf = (w: Any): [string, Any][] => Object.entries(w.jobs ?? {});
const stepsOf = (job: Any): Any[] => job.steps ?? [];
const needsOf = (job: Any): string[] =>
  job.needs === undefined ? [] : [job.needs].flat();
const text = (s: Any) =>
  [s.run ?? "", JSON.stringify(s.with ?? {}), JSON.stringify(s.env ?? {})].join(
    "\n",
  );

/** Checkouts that are not this run's commit nor the public pin. */
function badCheckouts(w: Any): string[] {
  const out: string[] = [];
  for (const [name, job] of jobsOf(w))
    for (const s of stepsOf(job)) {
      if (!String(s.uses ?? "").startsWith("actions/checkout@")) continue;
      const ref = s.with?.ref;
      const repo = s.with?.repository;
      if (repo === undefined && ref === "${{ github.sha }}") continue;
      if (
        repo === "open-artifacts-ai/open-artifacts" &&
        ref === "${{ needs.build.outputs.public_sha }}"
      )
        continue;
      out.push(`${name}: ${repo ?? "this repo"} at ${ref ?? "(default ref)"}`);
    }
  return out;
}

/**
 * Real job-list reads of a run: an API path to this run's jobs (by
 * GITHUB_RUN_ID or github.run_id), any attempt's jobs, `gh run view` and
 * `gh run watch`. GITHUB_RUN_ID in an artifact name or a download is fine.
 */
const SELF_READS = [
  /actions\/runs\/(\$\{?GITHUB_RUN_ID\}?|\$\{\{\s*github\.run_id\s*\}\})[^\s"']*\/jobs\b/,
  /\/attempts\/[^\s"'/]+\/jobs\b/,
  /\bgh\s+run\s+(view|watch)\b/,
];
function selfReads(w: Any): string[] {
  const out: string[] = [];
  for (const [name, job] of jobsOf(w))
    for (const s of stepsOf(job))
      if (SELF_READS.some((re) => re.test(text(s))))
        out.push(`${name}: ${s.name ?? s.uses ?? s.run}`);
  return out;
}

/** The workflows a workflow calls through `uses: ./.github/workflows/<f>.yml`, recursively. */
function calledWorkflows(
  w: Any,
  read: (f: string) => Any = (f) => parse(readFileSync(join(DIR, f), "utf8")),
  seen: Set<string> = new Set(),
): [string, Any][] {
  const out: [string, Any][] = [];
  for (const [, job] of jobsOf(w)) {
    const m = /^\.\/\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)$/.exec(
      String(job.uses ?? ""),
    );
    if (!m || seen.has(m[1] as string)) continue;
    seen.add(m[1] as string);
    const sub = read(m[1] as string);
    out.push([m[1] as string, sub], ...calledWorkflows(sub, read, seen));
  }
  return out;
}
/** selfReads over a workflow and everything it calls. */
function allSelfReads(w: Any, read?: (f: string) => Any): string[] {
  return [
    ...selfReads(w),
    ...calledWorkflows(w, read).flatMap(([f, sub]) =>
      selfReads(sub).map((r) => `${f}: ${r}`),
    ),
  ];
}

/**
 * The Environment a job runs in when inputs.drill is true, or null when the
 * job does not run in a drill. A literal name, or exactly
 * `${{ inputs.drill && 'A' || 'B' }}` (A in a drill), nothing else.
 */
function drillEnvironment(job: Any): string | null {
  if (/!\s*inputs\.drill\b/.test(String(job.if ?? ""))) return null;
  const e = job.environment;
  if (e === undefined) return "";
  const name = typeof e === "string" ? e : e.name;
  const m =
    /^\$\{\{ inputs\.drill && '([A-Za-z0-9-]+)' \|\| '([A-Za-z0-9-]+)' \}\}$/.exec(
      name,
    );
  if (m) return m[1] as string;
  if (/\$\{\{/.test(name)) throw new Error(`unreadable environment: ${name}`);
  return name;
}
function drillProd(w: Any): string[] {
  return jobsOf(w)
    .map(([n, j]) => [n, drillEnvironment(j)] as const)
    .filter(([, e]) => e !== null && /prod/.test(e))
    .map(([n, e]) => `${n}: ${e}`);
}

describe("release.yml: one run at one commit (cloud #729 PR 2)", () => {
  it("is dispatch only while switched off: no push, no workflow_run", () => {
    const on = wf().on;
    expect(Object.keys(on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(on.workflow_dispatch.inputs).sort()).toEqual([
      "drill",
      "fail_at",
    ]);
  });

  it("has the five stages, and prod needs redline and prod-preflight", () => {
    const w = wf();
    for (const j of ["build", "staging", "redline", "prod-preflight", "prod"])
      expect(w.jobs[j], j).toBeDefined();
    expect(needsOf(w.jobs.prod)).toEqual(
      expect.arrayContaining(["redline", "prod-preflight"]),
    );
    expect(needsOf(w.jobs.redline)).toContain("staging");
    expect(w.jobs.redline.uses).toBe("./.github/workflows/redline-staging.yml");
    expect(w.jobs.redline.secrets).not.toBe("inherit");
  });

  it("checks out github.sha or the public repo at the pinned commit only", () => {
    expect(badCheckouts(wf())).toEqual([]);
  });

  it("no step lists its own run's jobs, in release.yml or any workflow it calls", () => {
    expect(allSelfReads(wf())).toEqual([]);
    // The called red-line workflow is really reached.
    expect(calledWorkflows(wf()).map(([f]) => f)).toContain(
      "redline-staging.yml",
    );
  });

  it("with drill set, no job resolves to an Environment naming prod", () => {
    const w = wf();
    expect(drillProd(w)).toEqual([]);
    // Without a drill, prod and its preflight do run in prod's Environment.
    const prodEnv = String(w.jobs.prod.environment);
    expect(prodEnv).toMatch(/\|\| 'hosted-prod-deploy' \}\}$/);
    expect(String(w.jobs["prod-preflight"].environment)).toMatch(
      /\|\| 'hosted-prod-deploy' \}\}$/,
    );
    // The called red-line workflow runs in no prod Environment either.
    const callee: Any = parse(
      readFileSync(join(DIR, "redline-staging.yml"), "utf8"),
    );
    for (const [n, j] of jobsOf(callee))
      expect(String(j.environment ?? ""), n).not.toMatch(/prod/);
  });

  it("the prod deploy step always runs deploy-env.sh to its end", () => {
    const w = wf();
    const steps = stepsOf(w.jobs.prod).filter((s) =>
      /scripts\/ops\/deploy-env\.sh/.test(s.run ?? ""),
    );
    expect(steps).toHaveLength(1);
    const [s] = steps;
    expect(s.if).toBeUndefined();
    expect(s["continue-on-error"]).toBeUndefined();
    expect(s.run).not.toMatch(/--preflight|\|\|\s*true/);
    // No step after it may turn the job green on its own.
    for (const t of stepsOf(w.jobs.prod))
      expect(t["continue-on-error"], t.name).toBeUndefined();
    expect(w.jobs.prod["continue-on-error"]).toBeUndefined();
  });

  it("the preflight is read-only: deploy-env.sh --preflight, nothing else", () => {
    const steps = stepsOf(wf().jobs["prod-preflight"]).filter((s) =>
      /deploy-env\.sh/.test(s.run ?? ""),
    );
    expect(steps).toHaveLength(1);
    expect(steps[0].run).toMatch(/deploy-env\.sh "\$DEPLOY_ENV" --preflight/);
    expect(JSON.stringify(wf().jobs["prod-preflight"])).not.toMatch(
      /publish-release|attach-release/,
    );
  });

  it("the drill fault goes in only as DRILL_FAULT, never on a real run", () => {
    const w = wf();
    for (const [n, j] of jobsOf(w))
      for (const s of stepsOf(j)) {
        const t = text(s);
        if (!/DRILL_FAULT|FAIL_AT/.test(t)) continue;
        expect(`${n}: ${t}`).toMatch(/inputs\.(drill|fail_at)/);
      }
    // fail_at is checked once, up front, and refused without drill.
    const check = stepsOf(w.jobs.build).find((s) =>
      /drill input/i.test(s.name ?? ""),
    );
    expect(check?.run).toMatch(/prod-deploy:/);
  });

  it("every action is pinned to a full commit", () => {
    for (const [n, j] of jobsOf(wf()))
      for (const s of stepsOf(j)) {
        const u = String(s.uses ?? "");
        if (!u || u.startsWith("./")) continue;
        expect(u, n).toMatch(/@[0-9a-f]{40}$/);
      }
  });

  it("event and input values reach run text only through env", () => {
    for (const [n, j] of jobsOf(wf()))
      for (const s of stepsOf(j))
        expect(String(s.run ?? ""), `${n}: ${s.name}`).not.toMatch(
          /\$\{\{\s*(inputs|github\.event)\./,
        );
  });
});

describe("the shape checks catch what they claim", () => {
  const base = () => ({
    on: { workflow_dispatch: {} },
    jobs: {
      build: {
        steps: [
          { uses: "actions/checkout@x", with: { ref: "${{ github.sha }}" } },
        ],
      },
    },
  });
  it("a checkout of main or a tag is caught", () => {
    for (const ref of ["main", "refs/tags/v1.2.3", "${{ github.ref }}"]) {
      const w: Any = base();
      w.jobs.build.steps.push({ uses: "actions/checkout@x", with: { ref } });
      expect(badCheckouts(w), ref).toHaveLength(1);
    }
    const w: Any = base();
    w.jobs.build.steps.push({ uses: "actions/checkout@x" });
    expect(badCheckouts(w)).toHaveLength(1);
  });
  it("a step reading this run's jobs is caught", () => {
    for (const run of [
      'gh api "repos/$R/actions/runs/$GITHUB_RUN_ID/jobs"',
      'gh api "repos/$R/actions/runs/${GITHUB_RUN_ID}/attempts/2/jobs?per_page=100"',
      'gh api "repos/$R/actions/runs/${{ github.run_id }}/jobs"',
      'gh api "repos/$R/actions/runs/9/attempts/$N/jobs"',
      "gh run view 1 --json jobs",
      "gh run watch 1",
    ]) {
      const w: Any = base();
      w.jobs.build.steps.push({ run });
      expect(selfReads(w), run).toHaveLength(1);
    }
  });
  it("this run's id in an artifact name or a download, or its start time, is not a job-list read", () => {
    for (const run of [
      'gh run download "$GITHUB_RUN_ID" -R "$R" -n "t19-up-${GITHUB_RUN_ID}-1" -D d',
      'gh api "repos/$R/actions/runs/$GITHUB_RUN_ID" --jq .run_started_at',
      "echo ${{ github.run_id }}",
    ]) {
      const w: Any = base();
      w.jobs.build.steps.push({ run });
      expect(selfReads(w), run).toEqual([]);
    }
  });
  it("a job-list read inside a called workflow is caught, however deep", () => {
    const read = (f: string): Any =>
      f === "mid.yml"
        ? {
            on: { workflow_call: {} },
            jobs: { m: { uses: "./.github/workflows/leaf.yml" } },
          }
        : {
            on: { workflow_call: {} },
            jobs: {
              l: {
                steps: [
                  {
                    name: "peek",
                    run: 'gh api "repos/$R/actions/runs/$GITHUB_RUN_ID/attempts/$A/jobs"',
                  },
                ],
              },
            },
          };
    const w: Any = {
      ...base(),
      jobs: { c: { uses: "./.github/workflows/mid.yml" } },
    };
    expect(calledWorkflows(w, read).map(([f]) => f)).toEqual([
      "mid.yml",
      "leaf.yml",
    ]);
    expect(allSelfReads(w, read)).toEqual(["leaf.yml: l: peek"]);
    // A clean called workflow adds nothing.
    expect(
      allSelfReads(w, (f) => ({
        jobs:
          f === "mid.yml"
            ? { m: { uses: "./.github/workflows/ok.yml" } }
            : { o: { steps: [{ run: "echo hi" }] } },
      })),
    ).toEqual([]);
  });
  it("a prod Environment in a drill is caught", () => {
    const w: Any = base();
    w.jobs.p = { environment: "hosted-prod-deploy" };
    expect(drillProd(w)).toHaveLength(1);
    w.jobs.p = {
      environment: "${{ inputs.drill && 'hosted-prod' || 'hosted-staging' }}",
    };
    expect(drillProd(w)).toHaveLength(1);
    w.jobs.p = { if: "${{ !inputs.drill }}", environment: "hosted-prod" };
    expect(drillProd(w)).toEqual([]);
    w.jobs.p = { environment: "${{ vars.ENV }}" };
    expect(() => drillProd(w)).toThrow(/unreadable/);
  });
});
