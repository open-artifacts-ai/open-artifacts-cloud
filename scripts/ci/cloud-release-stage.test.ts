// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { existsSync, readFileSync } from "node:fs";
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
  /^(\.\/_cloud\/\.github\/actions\/overlay|\.\/private\/\.github\/actions\/hosted-build|(actions\/(checkout|download-artifact|upload-artifact|setup-node|create-github-app-token)|pnpm\/action-setup)@[0-9a-f]{40})$/;
// The overlay never copies .github/actions/* (overlay.sh rule 5): in the
// overlay tree this repo's checkout sits beside it at ../private; run from this
// repo alone, the action is root's own.
const ACTION = ".github/actions/hosted-build/action.yml";
const actionPath = [join(root, "../private", ACTION), join(root, ACTION)].find(
  (f) => existsSync(f),
);
if (!actionPath) throw new Error(`${ACTION} not found in either layout`);
const composite: Step = parse(readFileSync(actionPath, "utf8"));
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
    // The install and build live in the shared composite action (#644); the
    // job's own steps hold no install, and the composite runs after the revoke.
    const installIdx = idx(
      (s) => s.uses === "./private/.github/actions/hosted-build",
    );
    expect(composite.runs.steps.map((s: Step) => s.name)).toContain(
      "pnpm install",
    );
    for (const s of steps) expect(String(s.run ?? "")).not.toMatch(INSTALL);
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
        "staging-gate",
      ]);
      expect(job.if).toContain("needs.staging-gate.result == 'success'");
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

  it("a dispatched release whose red-line dispatch is skipped for an existing run ends red (#727)", () => {
    const steps = stepsOf("dispatch-redline");
    const i = steps.findIndex(
      (s) =>
        s.name ===
        "A dispatched release is not skipped for an existing red-line run",
    );
    expect(i).toBe(steps.findIndex((s) => s.id === "check") + 1);
    const red = steps[i] as Step;
    expect(red.if).toBe(
      "${{ github.event_name == 'workflow_dispatch' && steps.check.outputs.go != 'true' && startsWith(steps.check.outputs.why, 'redline-staging already exists') }}",
    );
    expect(red.run).toMatch(/exit 1\s*$/);
    expect(red["continue-on-error"]).toBeUndefined();
  });

  it("staging-gate runs main's release gate with no deploy credentials and hands on only main's locks (#727)", () => {
    const job = wf.jobs["staging-gate"];
    expect(job.environment).toBeUndefined();
    expect(job.permissions).toEqual({ contents: "read", actions: "read" });
    expect(JSON.stringify(job)).not.toContain("secrets.");
    expect(job.needs).toEqual([
      "hosted-build-and-check",
      "hosted-attach-staging",
      "hosted-attach-prod",
    ]);
    expect(job.outputs).toEqual({
      tag: "${{ steps.gate.outputs.tag }}",
      main_platform_lock: "${{ steps.locks.outputs.main_platform_lock }}",
      main_billing_lock: "${{ steps.locks.outputs.main_billing_lock }}",
    });
    // The tag it hands on is the one it checked, only after both checks pass.
    const gate = stepsOf("staging-gate").find((s) => s.id === "gate") as Step;
    expect(gate.env.TAG).toBe(
      "${{ needs.hosted-build-and-check.outputs.tag }}",
    );
    expect(String(gate.run).trim().split("\n").at(-1)).toBe(
      'echo "tag=$TAG" >> "$GITHUB_OUTPUT"',
    );
    const co = stepsOf("staging-gate").filter((s) =>
      String(s.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(co).toHaveLength(1);
    expect(co[0]?.with).toEqual({
      ref: "${{ github.sha }}",
      "sparse-checkout":
        "/scripts/ci/tag-passed-checks.sh\n/scripts/ci/tag-ci-green.sh\n/apps/billing/migration-lock.json\n/apps/platform-db/migration-lock.json\n",
      "sparse-checkout-cone-mode": false,
      "persist-credentials": false,
    });
    const run = runOf("staging-gate");
    expect(run).toContain(
      'bash scripts/ci/tag-passed-checks.sh staging "$TAG"',
    );
    expect(run).toContain('bash scripts/ci/tag-ci-green.sh "$TAG"');
    // publish-staging no longer runs a gate of its own: it needs this one.
    expect(runOf("publish-staging")).not.toContain("tag-passed-checks.sh");
  });

  it("deploy-staging resolves its targets from the tag's staging.json, after the tag's checkout (#727)", () => {
    const steps = stepsOf("deploy-staging");
    const tagAt = steps.findIndex(
      (s) => s.with?.ref === "refs/tags/${{ needs.staging-gate.outputs.tag }}",
    );
    const t = steps.findIndex((s) => s.id === "targets");
    const check = steps.findIndex((s) => s.name === "Check secrets and inputs");
    expect(tagAt).toBeGreaterThan(-1);
    expect(t).toBeGreaterThan(tagAt);
    expect(check).toBe(t + 1);
    expect(steps[t]?.run).toBe(
      "node --experimental-strip-types scripts/ci/cloud-release.ts targets --hosted-file .github/hosted/staging.json",
    );
    expect(raw).not.toMatch(/release-gate\/\.github\/hosted/);
    for (const s of steps.slice(0, t))
      expect(JSON.stringify(s)).not.toContain("steps.targets");
  });

  it("keeps job names matching STAGE_STAGING_EXEMPT and never redirects cloud-release.ts into GITHUB_OUTPUT", () => {
    for (const name of [
      "staging-gate",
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

  it("reuses a finished pre-build only for the exact commit, without waiting", () => {
    const steps = stepsOf("hosted-build-and-check");
    const at = (id: string) => steps.findIndex((s) => s.id === id);
    const pre = steps[at("prebuilt")] as Step;
    expect(at("prebuilt")).toBeGreaterThan(at("resolve"));
    expect(pre.if).toContain("!inputs.dry_run");
    expect(pre.env.SHA).toBe("${{ steps.resolve.outputs.sha }}");
    expect(pre.env.GH_TOKEN).toBe("${{ github.token }}");
    const run = String(pre.run);
    expect(run).toContain("cloud-release-prebuild.yml/runs?head_sha=$SHA");
    expect(run).toContain("event=push&status=success");
    for (const f of [
      ".head_sha == $s",
      '.event == "push"',
      '.conclusion == "success"',
      ".path == $wf",
      ".repository.full_name == $repo",
      ".head_repository.full_name == $repo",
      'startswith("pin-land/")',
    ])
      expect(run, f).toContain(f);
    expect(run).toContain("hosted-release-prebuilt");
    expect(run).toContain(".expired == false");
    expect(run).not.toMatch(
      /\b(sleep|watch)\b|gh run (watch|view)|while |until /,
    );
    expect(JSON.stringify(steps.slice(at("prebuilt")))).not.toContain(
      "secrets.",
    );
  });

  it("the reuse path downloads by run id, re-verifies with check-hosted-release.ts and uploads the same hosted-release artifact", () => {
    const steps = stepsOf("hosted-build-and-check");
    const dl = steps.find((s) =>
      String(s.uses ?? "").includes("download-artifact"),
    );
    expect(dl?.uses).toBe(
      "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
    );
    expect(dl?.with).toMatchObject({
      name: "hosted-release-prebuilt",
      "run-id": "${{ steps.prebuilt.outputs.run_id }}",
    });
    const reused = steps.find((s) => s.id === "reused") as Step;
    const node = steps.findIndex((s) =>
      String(s.uses ?? "").startsWith("actions/setup-node@"),
    );
    expect(node).toBeGreaterThan(-1);
    expect(node).toBeLessThan(steps.indexOf(reused));
    expect(steps[node]?.if).toContain("steps.prebuilt.outputs.run_id != ''");
    expect(steps[node]?.with["node-version-file"]).toBe("private/.nvmrc");
    expect(reused.if).toContain("steps.prebuilt.outputs.run_id != ''");
    expect(reused.run).toContain("private/scripts/ci/check-hosted-release.ts");
    expect(reused.run).toContain(".variants.release.commit");
    expect(reused.run).toContain(".version");
    const ups = steps.filter((s) =>
      String(s.uses ?? "").includes("upload-artifact"),
    );
    expect(ups.map((s) => s.with.name)).toEqual(["hosted-release"]);
    expect(ups[0]?.if).toContain("steps.prebuilt.outputs.run_id != ''");
    const build = steps.find((s) => s.id === "build") as Step;
    expect(build.if).toContain("steps.prebuilt.outputs.run_id == ''");
    expect(build.with["artifact-name"]).toBe("hosted-release");
    expect(wf.jobs["hosted-build-and-check"].outputs.bundle_sha256).toContain(
      "steps.reused.outputs.bundle_sha256",
    );
    expect(wf.jobs["hosted-build-and-check"].outputs.manifest_sha256).toContain(
      "steps.reused.outputs.manifest_sha256",
    );
  });

  it("a dry run never reuses: the lookup is skipped, so the build runs here", () => {
    const steps = stepsOf("hosted-build-and-check");
    const pre = steps.find((s) => s.id === "prebuilt") as Step;
    expect(pre.if).toBe("${{ !inputs.dry_run }}");
    // No run_id output in a dry run, so the build step's condition holds.
    expect(steps.find((s) => s.id === "build")?.if).toBe(
      "${{ steps.prebuilt.outputs.run_id == '' }}",
    );
  });

  it("the shared composite builds with the same checks and is the only install path", () => {
    const run = composite.runs.steps.map((s: Step) => s.run ?? "").join("\n");
    expect(run).toContain("pnpm install --frozen-lockfile");
    expect(run).toContain("pnpm check-no-test-hooks");
    expect(run).toContain("pnpm check-no-fake-idp");
    expect(run).toContain("overlay.sh --auto-split public private");
    for (const s of composite.runs.steps as Step[]) {
      if (s.uses) expect(s.uses).toMatch(SHA_PIN);
      if (s.run) expect(s.shell).toBe("bash");
    }
    expect(JSON.stringify(composite)).not.toContain("secrets.");
  });
});
