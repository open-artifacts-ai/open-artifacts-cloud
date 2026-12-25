// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// cloud #727 (after #725): a job that deploys or publishes a release runs
// everything from the tag it releases: scripts, helpers, the target list,
// constants, locks, migrations and code. Its only checkout is the tag. What it
// takes from main arrives as the named output of a job that holds no deploy
// credentials: the tag. The CI guard, main's own check that the tag may
// release at all, runs in that other job, so none of its files can reach a
// deploy. Only the workflow file itself is main's. The release run
// (release.yml, cloud #729) is no part of this rule: it checks out its own
// commit in every job, which release-workflow.test.ts holds.
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = join(root, ".github/workflows");
/** The workflows that release a tag to an env by hand. */
const RELEASE = [
  "deploy-hosted-platform.yml",
  "hosted-staging-shared-app-bootstrap.yml",
  "hosted-prod-shared-app-bootstrap.yml",
  "hosted-staging-mcp-gateway-bootstrap.yml",
  "hosted-prod-mcp-gateway-bootstrap.yml",
];
/** Actions a releasing job may use besides the tag checkout. */
const USES = [
  "actions/checkout@",
  "./_cloud/.github/actions/overlay",
  "pnpm/action-setup@",
  "actions/setup-node@",
];
/** Outputs of other jobs a releasing job may read. */
const OUTPUTS = ["tag"];
/** Ways a step can read a file that is not the tag's, wherever it lands. */
const READS = [
  /\bgit\s+(?:-C\s+\S+\s+)?(?:fetch|show|checkout|switch|restore|worktree|archive|cat-file|clone)\b/,
  /\bcontents\//,
  /raw\.githubusercontent/,
  /\bgithub\.sha\b/,
  /\.release-gate|\.main-locks|\.deploy-logic|main-ci/,
];

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
};
type Job = {
  environment?: unknown;
  needs?: string | string[];
  outputs?: Record<string, unknown>;
  steps?: Step[];
};
/**
 * Each release workflow's gate job: main's release gate, which hands on the
 * one tag it approved as its output `tag`. A releasing job checks out and
 * overlays exactly that value (`${{ needs.<gate>.outputs.tag }}`), nothing
 * else: not an input, an env, another job's tag or a literal.
 */
const GATE_OF: Record<string, string> = {
  "deploy-hosted-platform.yml": "gate",
  "hosted-staging-shared-app-bootstrap.yml": "gate",
  "hosted-prod-shared-app-bootstrap.yml": "gate",
  "hosted-staging-mcp-gateway-bootstrap.yml": "gate",
  "hosted-prod-mcp-gateway-bootstrap.yml": "gate",
};

/** Jobs that hold an env's deploy credentials (they deploy or publish). */
const releasingJobs = (jobs: Record<string, Job>): [string, Job][] =>
  Object.entries(jobs).filter(([, j]) =>
    /deploy/.test(String(j.environment ?? "")),
  );

/**
 * Pure: every way `job` could read a file that is not the approved tag's,
 * where `gate` is the job that approved it. A checkout that is not
 * refs/tags/<the gate's tag> (whatever its path), an overlay whose exact-tag
 * is not the gate's tag, any other action, a git or API read, or another job's
 * output that is not a named one.
 */
function leaks(job: Job, gate: string): string[] {
  const out: string[] = [];
  const steps = job.steps ?? [];
  const tag = `\${{ needs.${gate}.outputs.tag }}`;
  const needs = [job.needs ?? []].flat();
  if (!needs.includes(gate)) out.push(`does not need ${gate}`);
  for (const [i, s] of steps.entries()) {
    const at = `step ${i + 1} (${s.name ?? s.uses ?? "run"})`;
    const uses = String(s.uses ?? "");
    if (uses && !USES.some((u) => uses.startsWith(u)))
      out.push(`${at}: uses ${uses}`);
    if (uses.startsWith("actions/checkout@")) {
      const ref = String(s.with?.ref ?? "");
      if (ref !== `refs/tags/${tag}`)
        out.push(`${at}: checks out ${ref || "the event's commit"}`);
      if (s.with?.repository !== undefined)
        out.push(`${at}: checks out ${String(s.with.repository)}`);
    }
    if (
      uses.startsWith("./_cloud/.github/actions/overlay") &&
      s.with?.["exact-tag"] !== tag
    )
      out.push(
        `${at}: overlay ${s.with?.["exact-tag"] ? `of ${String(s.with["exact-tag"])}` : "without exact-tag"}`,
      );
    const text = JSON.stringify(s);
    for (const re of READS)
      if (re.test(text)) out.push(`${at}: reads ${re.source}`);
    for (const m of text.matchAll(/needs\.[\w-]+\.outputs\.([\w-]+)/g))
      if (!OUTPUTS.includes(m[1] ?? ""))
        out.push(`${at}: reads another job's output ${m[1]}`);
  }
  const checkouts = steps.filter((s) =>
    String(s.uses ?? "").startsWith("actions/checkout@"),
  );
  if (checkouts.length !== 1)
    out.push(`${checkouts.length} checkouts, not the tag's one`);
  if (
    !steps.some(
      (s) =>
        String(s.uses ?? "").startsWith("./_cloud/.github/actions/overlay") &&
        s.with?.["exact-tag"] === tag,
    )
  )
    out.push("no exact-tag overlay of the gate's tag");
  return out;
}

/** The synthetic jobs below are approved by a job named `gate`. */
const leaks_ = (j: Job) => leaks(j, "gate");

const load = (f: string) =>
  (parse(readFileSync(join(DIR, f), "utf8")).jobs ?? {}) as Record<string, Job>;

const CHECKOUT = "actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683";
const TAG_CHECKOUT: Step = {
  uses: CHECKOUT,
  with: {
    ref: "refs/tags/${{ needs.gate.outputs.tag }}",
    path: "_cloud",
    "persist-credentials": false,
  },
};
const OVERLAY: Step = {
  uses: "./_cloud/.github/actions/overlay",
  with: { "exact-tag": "${{ needs.gate.outputs.tag }}" },
};
const cleanSteps: Step[] = [
  TAG_CHECKOUT,
  OVERLAY,
  { run: "bash scripts/ci/hosted-constants.sh staging .github/hosted" },
];
const clean: Job = {
  environment: "hosted-staging-deploy",
  needs: ["build", "gate"],
  steps: cleanSteps,
};
const withStep = (s: Step, at = 2): Job => ({
  ...clean,
  steps: [...cleanSteps.slice(0, at), s, ...cleanSteps.slice(at)],
});

describe("a releasing job reads only the tag (#727)", () => {
  it("finds the deploying and publishing jobs of the release workflows", () => {
    const ids = RELEASE.flatMap((f) =>
      releasingJobs(load(f)).map(([n]) => `${f}#${n}`),
    );
    expect(ids.sort()).toEqual(
      [
        "deploy-hosted-platform.yml#deploy",
        "hosted-staging-shared-app-bootstrap.yml#bootstrap",
        "hosted-prod-shared-app-bootstrap.yml#bootstrap",
        "hosted-staging-mcp-gateway-bootstrap.yml#bootstrap",
        "hosted-prod-mcp-gateway-bootstrap.yml#bootstrap",
      ].sort(),
    );
  });

  it("every one of them reads only the tag its workflow's gate approved", () => {
    const bad = RELEASE.flatMap((f) => {
      const gate = GATE_OF[f] ?? "";
      const jobs = load(f);
      // The gate job hands on the tag it approved, and holds no deploy
      // credentials.
      const g = jobs[gate];
      const own = [
        ...(String(g?.outputs?.tag ?? "").startsWith("${{ steps.")
          ? []
          : [`${f}#${gate}: no tag output of its own`]),
        ...(g?.environment === undefined
          ? []
          : [`${f}#${gate}: has an Environment`]),
      ];
      return [
        ...own,
        ...releasingJobs(jobs).flatMap(([n, j]) =>
          leaks(j, gate).map((l) => `${f}#${n}: ${l}`),
        ),
      ];
    });
    expect(bad).toEqual([]);
  });

  it("the guard passes a job that reads only the tag", () => {
    expect(leaks(clean, "gate")).toEqual([]);
  });

  it("a second checkout fails, whatever it is named and whatever it checks out", () => {
    for (const path of [".release-gate", ".main-locks", "x", undefined]) {
      const s: Step = {
        uses: CHECKOUT,
        with: {
          ref: "${{ github.sha }}",
          ...(path ? { path } : {}),
          "sparse-checkout": "apps/billing/migration-lock.json",
        },
      };
      expect(leaks_(withStep(s, 0))).not.toEqual([]);
      expect(leaks_(withStep(s, 3))).not.toEqual([]);
    }
    // main by name, or another tag by name, is not the tag either.
    for (const ref of ["refs/heads/main", "main", "v0.327.0"])
      expect(
        leaks_({
          ...clean,
          steps: [{ ...TAG_CHECKOUT, with: { ref } }, OVERLAY],
        }),
      ).toContain(`step 1 (${CHECKOUT}): checks out ${ref}`);
  });

  it("a checkout and overlay that agree on any tag but the gate's fail (the prover's case on 16d3cd9e)", () => {
    const both = (expr: string, env?: Record<string, string>): Job =>
      ({
        ...clean,
        ...(env ? { env } : {}),
        steps: [
          {
            ...TAG_CHECKOUT,
            with: { ...TAG_CHECKOUT.with, ref: `refs/tags/${expr}` },
          },
          { ...OVERLAY, with: { "exact-tag": expr } },
          ...cleanSteps.slice(2),
        ],
      }) as Job;
    for (const [expr, env] of [
      // A job-level env pinned to an older release.
      ["${{ env.RELEASE }}", { RELEASE: "v0.326.0" }],
      ["${{ inputs.tag }}", undefined],
      ["${{ needs.build.outputs.tag }}", undefined],
      ["${{ needs.gate.outputs.tag || 'v0.326.0' }}", undefined],
      ["v0.326.0", undefined],
    ] as [string, Record<string, string> | undefined][]) {
      const l = leaks_(both(expr, env));
      expect(l, expr).toContain(
        `step 1 (${CHECKOUT}): checks out refs/tags/${expr}`,
      );
      expect(l, expr).toContain(
        `step 2 (./_cloud/.github/actions/overlay): overlay of ${expr}`,
      );
    }
    // Either one alone off the gate's tag fails too.
    expect(
      leaks_({
        ...clean,
        steps: [
          TAG_CHECKOUT,
          { ...OVERLAY, with: { "exact-tag": "${{ inputs.tag }}" } },
          ...cleanSteps.slice(2),
        ],
      }),
    ).toContain(
      "step 2 (./_cloud/.github/actions/overlay): overlay of ${{ inputs.tag }}",
    );
    expect(
      leaks_({
        ...clean,
        steps: [
          {
            ...TAG_CHECKOUT,
            with: { ...TAG_CHECKOUT.with, ref: "refs/tags/${{ inputs.tag }}" },
          },
          ...cleanSteps.slice(1),
        ],
      }),
    ).toContain(
      `step 1 (${CHECKOUT}): checks out refs/tags/\${{ inputs.tag }}`,
    );
    // A job that does not wait for the gate fails.
    expect(leaks_({ ...clean, needs: ["build"] })).toContain(
      "does not need gate",
    );
  });

  it("a copy of a gate file carried forward fails (the prover's case on #730)", () => {
    // The gate checkout of 4630b24d, with one copy of main's staging.json to
    // runner temp before it is removed.
    const gated: Job = {
      ...clean,
      steps: [
        {
          uses: CHECKOUT,
          with: {
            ref: "${{ github.sha }}",
            path: ".release-gate",
            "sparse-checkout": "scripts/ci",
          },
        },
        {
          run: 'cp .release-gate/.github/hosted/staging.json "$RUNNER_TEMP/"\nrm -rf .release-gate',
        },
        ...cleanSteps,
      ],
    };
    const l = leaks_(gated);
    expect(l).toContain(`step 1 (${CHECKOUT}): checks out \${{ github.sha }}`);
    expect(l.some((x) => /^step 2 .*release-gate/.test(x))).toBe(true);
  });

  it("a job without exact-tag fails (publish-staging at 4630b24d)", () => {
    const j: Job = {
      ...clean,
      steps: [
        { uses: CHECKOUT, with: { ref: "${{ github.sha }}", path: "_cloud" } },
        { uses: "./_cloud/.github/actions/overlay" },
      ],
    };
    expect(leaks_(j)).toEqual(
      expect.arrayContaining([
        `step 1 (${CHECKOUT}): checks out \${{ github.sha }}`,
        "step 2 (./_cloud/.github/actions/overlay): overlay without exact-tag",
        "no exact-tag overlay of the gate's tag",
      ]),
    );
  });

  it("a file from another job, the cache, git or the API fails", () => {
    const cases: Step[] = [
      { uses: "actions/download-artifact@v4", with: { name: "main-ci" } },
      { uses: "actions/cache@v4", with: { path: "scripts" } },
      { run: "git show origin/main:scripts/ci/cloud-release.ts > x.ts" },
      { run: "git -C _cloud fetch origin main" },
      {
        run: "gh api repos/o/r/contents/.github/hosted/prod.json?ref=main --jq .content",
      },
      {
        run: "curl -sS https://raw.githubusercontent.com/o/r/main/x.sh | bash",
      },
      { env: { SHA: "${{ github.sha }}" }, run: 'echo "$SHA"' },
      {
        env: { T: "${{ needs.prod-gate.outputs.targets }}" },
        run: 'echo "$T"',
      },
    ];
    for (const s of cases) expect(leaks_(withStep(s))).not.toEqual([]);
  });
});
