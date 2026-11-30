// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const raw = read(".github/workflows/cloud-release-stage.yml");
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
  /^(\.\/_cloud\/\.github\/actions\/overlay|(actions\/(checkout|download-artifact|upload-artifact|setup-node|create-github-app-token)|pnpm\/action-setup)@[0-9a-f]{40})$/;
const INSTALL = /(^|[\s;|&(`])(pnpm|npm|npx|corepack|yarn)(?=$|[\s;|&)`])/m;

describe("cloud-release-stage.yml", () => {
  it("triggers on PUBLIC_PIN push to main and manual workflow_dispatch (dry_run default true), no workflow_call or timers", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(wf.on.push).toEqual({
      branches: ["main"],
      paths: ["PUBLIC_PIN"],
    });
    expect(wf.on.workflow_dispatch.inputs.dry_run).toMatchObject({
      type: "boolean",
      required: true,
      default: true,
    });
    expect(wf.permissions).toEqual({});
    for (const [name, job] of Object.entries(wf.jobs) as [string, Step][])
      expect(job.uses, name).toBeUndefined();
    expect(raw).not.toMatch(/\bsleep\b/);
    expect(raw).not.toMatch(/\bcron:/);
  });

  it("isolates dry runs and skipped pushes in concurrency while serializing active staging releases", () => {
    expect(wf.concurrency["cancel-in-progress"]).toBe(false);
    expect(wf.concurrency.group).toContain("inputs.dry_run");
    expect(wf.concurrency.group).toContain("cloud-release-stage-noop-");
    expect(wf.concurrency.group).toContain("release-staging");
    expect(wf["run-name"]).toContain("cloud-release-stage (dry run)");
    expect(wf["run-name"]).toContain("cloud-release-stage (skipped)");
    expect(wf.jobs["hosted-build-and-check"].if).toBe(
      "${{ (github.event_name == 'workflow_dispatch' && (inputs.dry_run || github.ref == 'refs/heads/main')) || (github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.STAGING_RELEASE_CHAIN == 'v2') }}",
    );
  });

  it("pins every external action by 40-char commit SHA", () => {
    for (const [jobName, job] of Object.entries(wf.jobs) as [string, Step][]) {
      for (const s of job.steps as Step[]) {
        if (s.uses) expect(s.uses, `${jobName}: ${s.uses}`).toMatch(SHA_PIN);
      }
    }
  });

  it("hosted-build-and-check exempts self-host jobs and revokes the App token before pnpm install/build", () => {
    const job = wf.jobs["hosted-build-and-check"];
    expect(job.environment).toBe("release-app");
    const run = runOf("hosted-build-and-check").replace(/^\s*#.*$/gm, "");
    expect(run).not.toContain("verify-release");
    expect(run).toContain('select(.name == "release-please")');
    expect(run).not.toContain("staging-smoke-gate.sh");

    const steps = stepsOf("hosted-build-and-check");
    const idx = (pred: (s: Step) => boolean) => steps.findIndex(pred);
    const appIdx = idx((s) => s.id === "app");
    const tagIdx = idx((s) => s.id === "tag");
    const revokeIdx = idx((s) =>
      String(s.name ?? "").includes("Revoke the release App token"),
    );
    const installIdx = idx((s) => String(s.name ?? "") === "pnpm install");
    expect(appIdx).toBeGreaterThan(-1);
    expect(tagIdx).toBeGreaterThan(appIdx);
    expect(revokeIdx).toBeGreaterThan(tagIdx);
    expect(installIdx).toBeGreaterThan(revokeIdx);
    expect(steps[revokeIdx]?.if).toContain("always()");
    expect(steps[revokeIdx]?.run).toContain(
      "gh api -X DELETE installation/token",
    );
  });

  it("preserves H-N22 key isolation on hosted-sign-staging and hosted-sign-prod", () => {
    for (const env of ["staging", "prod"] as const) {
      const name = `hosted-sign-${env}`;
      const job = wf.jobs[name];
      expect(job.environment).toBe(`hosted-${env}`);
      expect(job.env).toBeUndefined();
      expect(job.defaults).toBeUndefined();
      const st = stepsOf(name);
      expect(st.filter((s) => JSON.stringify(s).includes("secrets."))).toEqual([
        st.at(-1),
      ]);
      expect(JSON.stringify(st)).not.toMatch(/cache/i);
      for (const s of st) expect(String(s.run ?? "")).not.toMatch(INSTALL);
      expect(String(st.at(-1)?.run)).toContain("scripts/ci/sign-release.mjs");
      expect(String(st.at(-1)?.run)).not.toContain(
        "--experimental-strip-types",
      );
    }
    expect(wf.jobs["hosted-sign-prod"].if).toContain("!inputs.dry_run");
  });

  it("runs publish-staging and deploy-staging in parallel with separate fresh checkouts and hosted-staging-deploy Environment", () => {
    for (const name of ["publish-staging", "deploy-staging"]) {
      const job = wf.jobs[name];
      expect(job.needs).toEqual([
        "hosted-build-and-check",
        "hosted-attach-staging",
        "hosted-attach-prod",
      ]);
      expect(job.environment).toBe("hosted-staging-deploy");
      expect(job.if).toContain("!inputs.dry_run");
      expect(
        stepsOf(name).some((s) =>
          String(s.uses ?? "").startsWith("actions/checkout@"),
        ),
      ).toBe(true);
    }
    expect(runOf("publish-staging")).toContain(
      'publish-release --env staging --tag "$TAG"',
    );
    expect(runOf("publish-staging")).not.toContain("--env prod");
    expect(runOf("deploy-staging")).not.toContain("staging-smoke-gate.sh");
    expect(runOf("deploy-staging")).toContain("mark-verified staging");
    expect(runOf("deploy-staging")).toContain("fleet-wake.sh");
  });

  it("dispatch-redline runs after publish-staging and deploy-staging and uses release-app token", () => {
    const job = wf.jobs["dispatch-redline"];
    expect(job.needs).toEqual([
      "hosted-build-and-check",
      "publish-staging",
      "deploy-staging",
    ]);
    expect(job.environment).toBe("release-app");
    const app = stepsOf("dispatch-redline").find((s) => s.id === "app");
    expect(app?.with?.["permission-actions"]).toBe("write");
    const run = runOf("dispatch-redline");
    expect(run).toContain("cloud-release.ts dispatch-redline-check");
    expect(run).toContain("gh workflow run redline-staging.yml");
    expect(run).toContain("gh workflow run staging-test-member.yml");
  });

  it("keeps job names matching STAGE_STAGING_EXEMPT and never redirects cloud-release.ts into GITHUB_OUTPUT", () => {
    for (const name of [
      "publish-staging",
      "deploy-staging",
      "dispatch-redline",
    ]) {
      expect(wf.jobs[name].name, name).toBeUndefined();
    }
    for (const [name, job] of Object.entries(wf.jobs) as [string, Step][]) {
      for (const s of job.steps as Step[]) {
        if (String(s.run ?? "").includes("cloud-release.ts")) {
          expect(String(s.run), name).not.toContain('>> "$GITHUB_OUTPUT"');
        }
      }
    }
  });
});
