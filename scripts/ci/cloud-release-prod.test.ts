// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const raw = read(".github/workflows/cloud-release-prod.yml");
// biome-ignore lint/suspicious/noExplicitAny: untyped workflow YAML
const wf: any = parse(raw);
// biome-ignore lint/suspicious/noExplicitAny: untyped workflow YAML
type Step = Record<string, any>;
const stepsOf = (j: string): Step[] => wf.jobs[j].steps;
const runOf = (j: string) =>
  stepsOf(j)
    .map((s) => s.run ?? "")
    .join("\n");

const SHA_PIN =
  /^(\.\/_cloud\/\.github\/actions\/overlay|(actions\/(checkout|setup-node)|pnpm\/action-setup)@[0-9a-f]{40})$/;

describe("cloud-release-prod.yml", () => {
  it("triggers on completed redline-staging on main and workflow_dispatch, with no workflow_call or timers", () => {
    expect(Object.keys(wf.on).sort()).toEqual([
      "workflow_dispatch",
      "workflow_run",
    ]);
    expect(wf.on.workflow_run).toEqual({
      workflows: ["redline-staging"],
      types: ["completed"],
      branches: ["main"],
    });
    expect(wf.permissions).toEqual({});
    for (const [name, job] of Object.entries(wf.jobs) as [string, Step][])
      expect(job.uses, name).toBeUndefined();
    expect(raw).not.toContain("staging-smoke-gate.sh");
    expect(raw).not.toMatch(/\bsleep\b/);
    expect(raw).not.toMatch(/\bcron:/);
  });

  it("uses release-pipeline concurrency without cancelling in-progress releases, isolating noop workflow_run events behind PROD_RELEASE_CHAIN=v2", () => {
    expect(wf.concurrency["cancel-in-progress"]).toBe(false);
    expect(wf.concurrency.group).toContain("vars.PROD_RELEASE_CHAIN != 'v2'");
    expect(wf.concurrency.group).toContain("release-pipeline");
    expect(wf.concurrency.group).toContain("cloud-release-prod-noop-");
    expect(wf.jobs["prod-gate"].if).toContain(
      "vars.PROD_RELEASE_CHAIN == 'v2'",
    );
  });

  it("pins every external action by 40-char commit SHA", () => {
    for (const [jobName, job] of Object.entries(wf.jobs) as [string, Step][]) {
      for (const s of job.steps as Step[]) {
        if (s.uses) expect(s.uses, `${jobName}: ${s.uses}`).toMatch(SHA_PIN);
      }
    }
  });

  it("prod-gate is read-only with no Environment and no secrets", () => {
    const job = wf.jobs["prod-gate"];
    expect(job.environment).toBeUndefined();
    expect(job.permissions).toEqual({ contents: "read", actions: "read" });
    expect(JSON.stringify(job)).not.toContain("secrets.");
    const run = runOf("prod-gate");
    expect(run).toContain("staging-first-gate.sh");
    expect(run).toContain("tag-passed-checks.sh prod");
    expect(run).toContain("tag-ci-green.sh");
    expect(run).toContain("cloud-release.ts fresh");
    expect(run).not.toContain("staging-smoke-gate.sh");
  });

  it("publish-and-deploy-prod inlines publish-prod inside hosted-prod-deploy before deploy waves, mark-verified, and fleet-wake", () => {
    const job = wf.jobs["publish-and-deploy-prod"];
    expect(job.needs).toEqual(["prod-gate"]);
    expect(job.environment).toBe("hosted-prod-deploy");
    expect(job.env).toEqual({ ALLOW_SIGNUPS: "", ALLOW_INVITE: "1" });
    const steps = stepsOf("publish-and-deploy-prod");
    const names = steps.map((s) => s.name ?? s.uses);
    const newerIdx = names.indexOf("The tag is newer than prod's");
    const pubIdx = names.indexOf("Publish release to prod R2");
    const deployIdx = names.indexOf("Deploy and verify");
    const markIdx = names.indexOf("Mark the platform verified");
    const wakeIdx = names.indexOf("Wake the fleet");
    expect(newerIdx).toBeGreaterThan(-1);
    expect(pubIdx).toBeGreaterThan(newerIdx);
    expect(deployIdx).toBeGreaterThan(pubIdx);
    expect(markIdx).toBeGreaterThan(deployIdx);
    expect(wakeIdx).toBeGreaterThan(markIdx);
    const run = runOf("publish-and-deploy-prod");
    expect(run).toContain('publish-release --env prod --tag "$TAG"');
    expect(run).not.toContain("--env staging");
    // The tag's own publish CLI, never a copy of main's (#727).
    expect(run).not.toContain(".deploy-logic");
    expect(run).toContain("mark-verified prod");
    expect(run).toContain("fleet-wake.sh");
  });

  it("the target list is the tag's prod.json, resolved after the tag's checkout; prod-gate hands on only main's locks (#727)", () => {
    expect(wf.jobs["prod-gate"].outputs).toEqual({
      tag: "${{ steps.tag.outputs.tag }}",
      go: "${{ steps.fresh.outputs.go }}",
      main_platform_lock: "${{ steps.locks.outputs.main_platform_lock }}",
      main_billing_lock: "${{ steps.locks.outputs.main_billing_lock }}",
    });
    expect(runOf("prod-gate")).not.toContain("cloud-release.ts targets");
    expect(raw).not.toContain("needs.prod-gate.outputs.targets");
    const steps = stepsOf("publish-and-deploy-prod");
    const tagAt = steps.findIndex(
      (s) => s.with?.ref === "refs/tags/${{ needs.prod-gate.outputs.tag }}",
    );
    const t = steps.findIndex((s) => s.id === "targets");
    const check = steps.findIndex((s) => s.name === "Check secrets and inputs");
    expect(tagAt).toBeGreaterThan(-1);
    expect(t).toBeGreaterThan(tagAt);
    expect(check).toBe(t + 1);
    expect(steps[t]?.run).toBe(
      "node --experimental-strip-types scripts/ci/cloud-release.ts targets --hosted-file .github/hosted/prod.json",
    );
    for (const s of steps.slice(0, t))
      expect(JSON.stringify(s)).not.toContain("steps.targets");
  });

  it("report delegates to cloud-release.ts report so cancelled and neutral skips are ignored", () => {
    const job = wf.jobs.report;
    expect(job.needs).toEqual(["prod-gate", "publish-and-deploy-prod"]);
    expect(job.permissions).toEqual({ contents: "read", issues: "write" });
    expect(runOf("report")).toContain("cloud-release.ts report");
  });

  it("keeps publish-and-deploy-prod job name exact and never redirects cloud-release.ts into GITHUB_OUTPUT", () => {
    expect(wf.jobs["publish-and-deploy-prod"].name).toBeUndefined();
    for (const [name, job] of Object.entries(wf.jobs) as [string, Step][]) {
      for (const s of job.steps as Step[]) {
        for (const line of String(s.run ?? "").split("\n")) {
          if (line.includes("cloud-release.ts")) {
            expect(line, name).not.toContain('>> "$GITHUB_OUTPUT"');
          }
        }
      }
    }
  });
});
