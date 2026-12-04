// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// cloud #727 (after #725): a job that deploys or publishes a release runs
// everything from the tag it releases: scripts, helpers, the target list,
// constants, locks, migrations and code. Its only checkout is the tag. What it
// takes from main arrives as named outputs of a job that holds no deploy
// credentials: the tag, the go, and main's two migration locks as data (the
// guard that refuses a tag which edits or drops a migration main pins). The
// release gate, main's own check that the tag may release at all, runs in
// that other job, so none of its files can reach a deploy. Only the workflow
// file itself is main's (closed by the single release run, PR 3 of the plan
// on cloud #729).
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = join(root, ".github/workflows");
/** The workflows that release a tag to an env. */
const RELEASE = [
  "cloud-release-stage.yml",
  "cloud-release-prod.yml",
  "deploy-hosted-platform.yml",
];
/** Actions a releasing job may use besides the tag checkout. */
const USES = [
  "actions/checkout@",
  "./_cloud/.github/actions/overlay",
  "pnpm/action-setup@",
  "actions/setup-node@",
];
/** Outputs of other jobs a releasing job may read. */
const OUTPUTS = ["tag", "go", "main_platform_lock", "main_billing_lock"];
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
type Job = { environment?: unknown; steps?: Step[] };

/** Jobs that hold an env's deploy credentials (they deploy or publish). */
const releasingJobs = (jobs: Record<string, Job>): [string, Job][] =>
  Object.entries(jobs).filter(([, j]) =>
    /deploy/.test(String(j.environment ?? "")),
  );

/**
 * Pure: every way `job` could read a file that is not the tag's. A checkout
 * that is not refs/tags/<the tag> (whatever its path), an overlay without
 * exact-tag, any other action, a git or API read, or another job's output
 * that is not a named one.
 */
function leaks(job: Job): string[] {
  const out: string[] = [];
  const steps = job.steps ?? [];
  for (const [i, s] of steps.entries()) {
    const at = `step ${i + 1} (${s.name ?? s.uses ?? "run"})`;
    const uses = String(s.uses ?? "");
    if (uses && !USES.some((u) => uses.startsWith(u)))
      out.push(`${at}: uses ${uses}`);
    if (uses.startsWith("actions/checkout@")) {
      const ref = String(s.with?.ref ?? "");
      if (!/^refs\/tags\/\$\{\{ [^}]+ \}\}$/.test(ref))
        out.push(`${at}: checks out ${ref || "the event's commit"}`);
      if (s.with?.repository !== undefined)
        out.push(`${at}: checks out ${String(s.with.repository)}`);
    }
    if (
      uses.startsWith("./_cloud/.github/actions/overlay") &&
      !s.with?.["exact-tag"]
    )
      out.push(`${at}: overlay without exact-tag`);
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
        s.with?.["exact-tag"],
    )
  )
    out.push("no exact-tag overlay");
  return out;
}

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
  {
    name: "Keep main's migration locks (data only)",
    env: { LOCK: "${{ needs.gate.outputs.main_billing_lock }}" },
    run: 'printf %s "$LOCK" | base64 -d > "$RUNNER_TEMP/l.json"',
  },
  { run: "bash scripts/ci/hosted-constants.sh staging .github/hosted" },
];
const clean: Job = { environment: "hosted-staging-deploy", steps: cleanSteps };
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
        "cloud-release-prod.yml#publish-and-deploy-prod",
        "cloud-release-stage.yml#deploy-staging",
        "cloud-release-stage.yml#publish-staging",
        "deploy-hosted-platform.yml#deploy",
      ].sort(),
    );
  });

  it("every one of them reads only the tag", () => {
    const bad = RELEASE.flatMap((f) =>
      releasingJobs(load(f)).flatMap(([n, j]) =>
        leaks(j).map((l) => `${f}#${n}: ${l}`),
      ),
    );
    expect(bad).toEqual([]);
  });

  it("the guard passes a job that reads only the tag", () => {
    expect(leaks(clean)).toEqual([]);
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
      expect(leaks(withStep(s, 0))).not.toEqual([]);
      expect(leaks(withStep(s, 3))).not.toEqual([]);
    }
    // main by name, or another tag by name, is not the tag either.
    for (const ref of ["refs/heads/main", "main", "v0.327.0"])
      expect(
        leaks({
          ...clean,
          steps: [{ ...TAG_CHECKOUT, with: { ref } }, OVERLAY],
        }),
      ).toContain(`step 1 (${CHECKOUT}): checks out ${ref}`);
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
    const l = leaks(gated);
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
    expect(leaks(j)).toEqual(
      expect.arrayContaining([
        `step 1 (${CHECKOUT}): checks out \${{ github.sha }}`,
        "step 2 (./_cloud/.github/actions/overlay): overlay without exact-tag",
        "no exact-tag overlay",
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
    for (const s of cases) expect(leaks(withStep(s))).not.toEqual([]);
  });
});
