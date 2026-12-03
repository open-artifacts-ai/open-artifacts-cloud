// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { GATE_WORKFLOWS } from "./release-gate.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const raw = read(".github/workflows/cloud-release-prebuild.yml");
// biome-ignore lint/suspicious/noExplicitAny: untyped workflow YAML
type Any = Record<string, any>;
const wf: Any = parse(raw);
const stage: Any = parse(read(".github/workflows/cloud-release-stage.yml"));
const steps: Any[] = wf.jobs.prebuild.steps;

const SHA_PIN =
  /^(\.\/private\/\.github\/actions\/hosted-build|actions\/(checkout|upload-artifact)@[0-9a-f]{40})$/;

describe("cloud-release-prebuild.yml", () => {
  it("triggers only on pin-land/** pushes, with no paths filter, no timers", () => {
    expect(Object.keys(wf.on)).toEqual(["push"]);
    expect(wf.on.push).toEqual({ branches: ["pin-land/**"] });
    expect(wf.permissions).toEqual({});
    expect(raw).not.toMatch(/\bsleep\b/);
    expect(raw).not.toMatch(/\bcron:/);
  });

  it("has one job, no environment, no secrets, read-only permissions", () => {
    expect(Object.keys(wf.jobs)).toEqual(["prebuild"]);
    const job = wf.jobs.prebuild;
    expect(job.environment).toBeUndefined();
    expect(job.permissions).toEqual({ contents: "read", actions: "read" });
    expect(raw).not.toMatch(/secrets\./);
    expect(raw).not.toMatch(/environment:/);
  });

  it("runs only in the cloud repo, on pin-land branches, and not on branch deletion", () => {
    const cond = wf.jobs.prebuild.if as string;
    expect(cond).toContain(
      "github.repository == 'open-artifacts-ai/open-artifacts-cloud'",
    );
    expect(cond).toContain("startsWith(github.ref, 'refs/heads/pin-land/')");
    expect(cond).toContain("github.event.deleted != true");
  });

  it("cancels a superseded pre-build of the same branch", () => {
    expect(wf.concurrency).toEqual({
      group: "cloud-release-prebuild-${{ github.ref }}",
      "cancel-in-progress": true,
    });
  });

  it("checks out private at the pushed sha without credentials and pins every action", () => {
    expect(steps[0].with).toEqual({
      ref: "${{ github.sha }}",
      path: "private",
      "persist-credentials": false,
    });
    for (const s of steps) if (s.uses) expect(s.uses).toMatch(SHA_PIN);
  });

  it("uses the same pin read and public-release guard as cloud-release-stage, then the shared build into hosted-release-prebuilt", () => {
    const stageSteps: Any[] = stage.jobs["hosted-build-and-check"].steps;
    for (const id of ["pin"]) {
      expect(steps.find((s) => s.id === id)?.run).toBe(
        stageSteps.find((s) => s.id === id)?.run,
      );
    }
    const name = "The public release is published, on public main, and green";
    expect(steps.find((s) => s.name === name)?.run).toBe(
      stageSteps.find((s) => s.name === name)?.run,
    );
    const build = steps.at(-1) as Any;
    expect(build.uses).toBe("./private/.github/actions/hosted-build");
    expect(build.with["artifact-name"]).toBe("hosted-release-prebuilt");
    expect(build.with["retention-days"]).toBe("1");
    // The guard runs before the build.
    expect(steps.findIndex((s) => s.name === name)).toBeLessThan(
      steps.indexOf(build),
    );
  });

  it("is not a release gate and wakes neither pin-bump nor pin-land", () => {
    expect(GATE_WORKFLOWS).not.toContain("cloud-release-prebuild.yml");
    for (const f of ["pin-bump.yml", "pin-land.yml"]) {
      const w: Any = parse(read(`.github/workflows/${f}`));
      expect(w.on.workflow_run.workflows, f).not.toContain(
        "cloud-release-prebuild",
      );
    }
  });
});
