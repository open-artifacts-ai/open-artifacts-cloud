import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// cloud #727 (after #725): a deploy runs everything from the tag it deploys:
// scripts, locks, migrations and config. Only the workflow file comes from
// main, main's two migration locks, read as data by the edited or dropped
// migration guard, and the release gate (.release-gate: main's checks that
// the tag may deploy at all, run and removed before the tag is checked out;
// a tag can't vouch for itself). A job that builds a tag's workspace (the
// overlay action with exact-tag) may check out main for nothing else.
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = join(root, ".github/workflows");
const MAIN_LOCKS = [
  "apps/billing/migration-lock.json",
  "apps/platform-db/migration-lock.json",
];
const GATE = ["scripts/ci", ".github/hosted", ".nvmrc"];

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
};
type Job = { steps?: Step[] };

const workflows = readdirSync(DIR)
  .filter((f) => f.endsWith(".yml"))
  .map((f) => ({
    file: f,
    text: readFileSync(join(DIR, f), "utf8"),
    jobs: (parse(readFileSync(join(DIR, f), "utf8")).jobs ?? {}) as Record<
      string,
      Job
    >,
  }));

/** Jobs that build a tag's workspace (they deploy or publish that tag). */
const tagJobs = workflows.flatMap(({ file, jobs }) =>
  Object.entries(jobs)
    .filter(([, j]) =>
      (j.steps ?? []).some(
        (s) =>
          String(s.uses ?? "").endsWith("/.github/actions/overlay") &&
          s.with?.["exact-tag"] !== undefined,
      ),
    )
    .map(([name, j]) => ({ id: `${file}#${name}`, steps: j.steps ?? [] })),
);

describe("deploys run the tag's own scripts (#727)", () => {
  it("finds the deploying jobs of the release and deploy workflows", () => {
    const ids = tagJobs.map((j) => j.id.split("#")[0]);
    for (const f of [
      "cloud-release-prod.yml",
      "cloud-release-stage.yml",
      "deploy-hosted-platform.yml",
    ])
      expect(ids).toContain(f);
  });

  it("no workflow copies main's scripts, helpers, pins or constants", () => {
    const bad = workflows.flatMap(({ file, text }) =>
      [
        /\$RUNNER_TEMP\/main-ci|runner\.temp \}\}\/main-ci/,
        /main-wfp\.ts/,
        /Use main's deploy/,
        /cp [^\n]*\.deploy-logic\/(?!apps\/(?:billing|platform-db)\/migration-lock\.json)/,
      ]
        .filter((re) => re.test(text))
        .map((re) => `${file}: ${re.source}`),
    );
    expect(bad).toEqual([]);
  });

  it("a deploying job checks out main only for main's two migration locks", () => {
    const bad = tagJobs.flatMap(({ id, steps }) =>
      steps
        .filter(
          (s) =>
            String(s.uses ?? "").startsWith("actions/checkout@") &&
            s.with?.path !== "_cloud",
        )
        .flatMap((s) => {
          const sparse = String(s.with?.["sparse-checkout"] ?? "")
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean);
          const locks =
            s.with?.["sparse-checkout-cone-mode"] === false &&
            sparse.length > 0 &&
            sparse.every((p) => MAIN_LOCKS.includes(p));
          // The gate: removed before the tag's checkout, so nothing after it
          // can run main's copy.
          const tagAt = steps.findIndex((x) => x.with?.path === "_cloud");
          const gate =
            s.with?.path === ".release-gate" &&
            sparse.every((p) => GATE.includes(p)) &&
            steps
              .slice(0, tagAt)
              .some((x) =>
                String(x.run ?? "").includes("rm -rf .release-gate"),
              );
          const ok = locks || gate;
          return ok ? [] : [`${id}: ${s.name ?? s.with?.path ?? s.uses}`];
        }),
    );
    expect(bad).toEqual([]);
  });
});
