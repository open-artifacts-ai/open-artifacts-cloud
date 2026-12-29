// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
// deploy-hosted-platform.yml: one env's whole hosted platform deploys by hand
// only, from a stable tag whose commit has a finished green CI run, in that
// env's main-only Environment (no approval step), with the tag's own code and
// scripts. The deploy is scripts/ops/deploy-env.sh, the same script the release
// run uses (cloud #729); its loop, read-backs, mark and wake are tested in
// scripts/ops/deploy-env.test.ts, not copied here.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { root } from "./stubs.ts";

const text = readFileSync(
  join(root, ".github/workflows/deploy-hosted-platform.yml"),
  "utf8",
);
// biome-ignore lint/suspicious/noExplicitAny: untyped YAML
const w: any = parse(text);
const job = w.jobs.deploy;
// biome-ignore lint/suspicious/noExplicitAny: untyped YAML
type Step = Record<string, any>;
const steps: Step[] = job.steps;
const named = (n: string) => steps.find((s) => s.name === n) as Step;
// The CI guard's own job (cloud #727): no deploy credentials.
const gateJob = w.jobs.gate;
const gateSteps: Step[] = gateJob.steps;

const FULL =
  "platform-db,auth-broker,directory-broker,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler";
const FULL_BILLING =
  "platform-db,auth-broker,directory-broker,billing,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler";

describe("deploy-hosted-platform.yml", () => {
  it("runs by dispatch on main, with issue writes confined to deploy, one at a time, in the env's Environment", () => {
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
    const inputs = w.on.workflow_dispatch.inputs;
    expect(Object.keys(inputs).sort()).toEqual(["env", "tag", "targets"]);
    expect(inputs.tag.required).toBe(true);
    expect(inputs.env).toMatchObject({
      type: "choice",
      options: ["staging", "prod"],
      required: true,
    });
    expect(inputs.targets.default).toBe(FULL);
    expect(w.permissions).toEqual({
      contents: "read",
      actions: "read",
    });
    expect(gateJob.permissions).toBeUndefined();
    expect(job.permissions).toEqual({ ...w.permissions, issues: "write" });
    for (const j of [gateJob, job])
      expect(j.if).toBe("github.ref == 'refs/heads/main'");
    expect(job.environment).toBe(
      "${{ inputs.env == 'prod' && 'hosted-prod-deploy' || 'hosted-staging-deploy' }}",
    );
    // The release run holds the same group for prod, so the two never overlap.
    expect(w.concurrency).toEqual({
      group: "hosted-platform-${{ inputs.env }}",
      "cancel-in-progress": false,
    });
    expect(job["timeout-minutes"]).toBeLessThanOrEqual(45);
  });

  it("names each run after its env and tag", () => {
    expect(w["run-name"]).toBe(
      "deploy-hosted-platform ${{ inputs.env }} ${{ inputs.tag }}",
    );
  });

  it("pins every action by SHA and keeps no git credentials", () => {
    const local = "./_cloud/.github/actions/overlay";
    for (const l of text
      .split("\n")
      .filter((l) => /^\s*- uses: /.test(l) && !l.endsWith(local)))
      expect(l).toMatch(/@[0-9a-f]{40} # v\d/);
    for (const s of [...steps, ...gateSteps].filter(
      (s) => s.uses && s.uses !== local,
    )) {
      expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
      if (String(s.uses).startsWith("actions/checkout@"))
        expect(s.with["persist-credentials"]).toBe(false);
    }
  });

  it("the CI guard runs in its own job, before the deploy, with no Environment and no secret", () => {
    expect(gateJob.environment).toBeUndefined();
    expect(JSON.stringify(gateJob)).not.toContain("secrets.");
    expect(job.needs).toEqual(["gate"]);
    const g = gateSteps.find((s) => s.id === "gate") as Step;
    expect(g.run).toContain('bash scripts/ci/tag-ci-green.sh "$TAG"');
    expect(g.run).toContain('echo "tag=$TAG" >> "$GITHUB_OUTPUT"');
    expect(g.run).not.toMatch(/tag-passed-checks|staging-first-gate/);
    // The tag is the only thing the deploy takes from it.
    expect(Object.keys(gateJob.outputs)).toEqual(["tag"]);
  });

  it("a prod deploy of a tag refuses unless the tag's staging red-line is green (staging first)", () => {
    const rl = gateSteps.find(
      (s) => s.name === "The tag has a green staging red-line",
    ) as Step;
    expect(rl).toBeDefined();
    // Prod only, in the credential-free gate job, before the tag is handed on.
    expect(rl.if).toBe("${{ inputs.env == 'prod' }}");
    expect(rl.run).toContain(
      'node --experimental-strip-types scripts/ci/tag-redline-green.ts "$TAG"',
    );
    expect(gateSteps.indexOf(rl)).toBeLessThan(
      gateSteps.findIndex((s) => s.id === "gate"),
    );
    expect(rl.env.GH_TOKEN).toBe("${{ github.token }}");
    // The gate checks out the check and what it imports.
    const co = gateSteps.find((s) =>
      String(s.uses).startsWith("actions/checkout@"),
    ) as Step;
    for (const f of [
      "/scripts/ci/ci-green-at-sha.ts",
      "/scripts/ci/pin-only-step.ts",
      "/scripts/ci/tag-redline-green.ts",
      "/scripts/ci/gh-retry.ts",
      "/scripts/ci/gh-reading.ts",
    ])
      expect(co.with["sparse-checkout"]).toContain(f);
    // It is not a continue-on-error step, and the old gates stay gone.
    expect(rl["continue-on-error"]).toBeUndefined();
    expect(text).not.toMatch(
      /staging-first-gate|tag-passed-checks|verify_only|require_newer/,
    );
  });

  it("deploys the tag's code: its only checkout is the tag, overlaid exactly", () => {
    const checkouts = steps.filter((s) =>
      String(s.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.with.ref).toBe(
      "refs/tags/${{ needs.gate.outputs.tag }}",
    );
    const overlay = steps.find(
      (s) => s.uses === "./_cloud/.github/actions/overlay",
    ) as Step;
    expect(overlay.with["exact-tag"]).toBe("${{ needs.gate.outputs.tag }}");
    expect(text).not.toMatch(/main-ci|\.deploy-logic|\.release-gate/);
  });

  it("prod runs only from main", () => {
    const s = named("Prod runs only from main");
    expect(s.if).toBe("${{ inputs.env == 'prod' }}");
    expect(s.run).toBe('test "$REF" = refs/heads/main');
  });

  it("the whole deploy is one deploy-env.sh call, the last step, run to its end", () => {
    const calls = steps.filter((s) =>
      /scripts\/ops\/deploy-env\.sh/.test(s.run ?? ""),
    );
    expect(calls).toHaveLength(1);
    const [c] = calls as [Step];
    expect(c.run).toBe('bash scripts/ops/deploy-env.sh "$DEPLOY_ENV"');
    expect(steps.at(-1)).toBe(c);
    expect(c.if).toBeUndefined();
    for (const s of steps) expect(s["continue-on-error"]).toBeUndefined();
    // The tag is the gate's, never an input.
    expect(c.env.DEPLOY_TAG).toBe("${{ needs.gate.outputs.tag }}");
    expect(c.env.TARGETS).toBe("${{ inputs.targets }}");
    // Nothing of the old inline deploy is left in the file.
    expect(text).not.toMatch(
      /mkfifo|deploy-waves\.sh|deploy-hosted-platform\.sh|platform-tags\.sh|fleet-wake\.sh|mark-verified|dry_run|verify_only|require_newer|chain_id/,
    );
  });

  it("the secrets reach the deploy step through env, and no other step", () => {
    const withSecrets = steps.filter((s) =>
      JSON.stringify(s).includes("secrets."),
    );
    expect(withSecrets.map((s) => s.id)).toEqual(["deploy"]);
    const env = (withSecrets[0] as Step).env as Record<string, string>;
    const names = Object.keys(env)
      .filter((k) => String(env[k]).includes("secrets."))
      .sort();
    expect(names).toEqual([
      "ADMIN_IDENTITIES",
      "APPLE_CLIENT_ID",
      "APPLE_KEY_ID",
      "APPLE_PRIVATE_KEY",
      "APPLE_TEAM_ID",
      "CLOUDFLARE_API_TOKEN",
      "FLEET_SMOKE_SHARE_TO",
      "FLEET_SMOKE_TOKEN",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      "GITHUB_MCP_CLIENT_ID",
      "GITHUB_MCP_CLIENT_SECRET",
      "GOOGLE_CLIENT_SECRET",
      "GOOGLE_DIRECTORY_CLIENT_SECRET",
      "GOOGLE_MCP_CLIENT_ID",
      "GOOGLE_MCP_CLIENT_SECRET",
      "MICROSOFT_CLIENT_ID",
      "MICROSOFT_CLIENT_SECRET",
      "OA_OWNER_EMAIL",
      "QUONFIG_SDK_KEY",
      "SLACK_MCP_CLIENT_ID",
      "SLACK_MCP_CLIENT_SECRET",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
    ]);
    // The connector presets' optional OAuth apps (#1080, open-artifacts#6066):
    // the Environment's own secrets, passed as they are (an unset one is empty,
    // so the preset stays not_configured). GitHub Actions forbids the reserved
    // GITHUB_ secret prefix, so the GitHub MCP connector maps
    // CONNECTOR_GITHUB_CLIENT_{ID,SECRET} -> GITHUB_MCP_CLIENT_*.
    for (const [envName, secretName] of [
      ["GITHUB_MCP_CLIENT_ID", "CONNECTOR_GITHUB_CLIENT_ID"],
      ["GITHUB_MCP_CLIENT_SECRET", "CONNECTOR_GITHUB_CLIENT_SECRET"],
      ["SLACK_MCP_CLIENT_ID", "SLACK_MCP_CLIENT_ID"],
      ["SLACK_MCP_CLIENT_SECRET", "SLACK_MCP_CLIENT_SECRET"],
      ["GOOGLE_MCP_CLIENT_ID", "GOOGLE_MCP_CLIENT_ID"],
      ["GOOGLE_MCP_CLIENT_SECRET", "GOOGLE_MCP_CLIENT_SECRET"],
    ])
      expect(env[envName]).toBe(`\${{ secrets.${secretName} }}`);
    // Optional brokered sign-in providers (open-artifacts#3087): passed as
    // they are so unset groups fail closed or preserve complete live Worker
    // secrets. GitHub Actions forbids the reserved GITHUB_ secret prefix, so
    // GitHub sign-in maps SIGNIN_GITHUB_CLIENT_{ID,SECRET} -> GITHUB_CLIENT_*.
    for (const [envName, secretName] of [
      ["GITHUB_CLIENT_ID", "SIGNIN_GITHUB_CLIENT_ID"],
      ["GITHUB_CLIENT_SECRET", "SIGNIN_GITHUB_CLIENT_SECRET"],
      ["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_ID"],
      ["MICROSOFT_CLIENT_SECRET", "MICROSOFT_CLIENT_SECRET"],
      ["APPLE_CLIENT_ID", "APPLE_CLIENT_ID"],
      ["APPLE_TEAM_ID", "APPLE_TEAM_ID"],
      ["APPLE_KEY_ID", "APPLE_KEY_ID"],
      ["APPLE_PRIVATE_KEY", "APPLE_PRIVATE_KEY"],
    ])
      expect(env[envName]).toBe(`\${{ secrets.${secretName} }}`);
    // Billing's Stripe secrets only on a run that includes the billing target.
    for (const k of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"])
      expect(String(env[k])).toMatch(
        /^\$\{\{ contains\(format\(',\{0\},', inputs\.targets\), ',billing,'\) && secrets\.\w+ \|\| '' \}\}$/,
      );
    // Event and input values reach run text only through env.
    for (const s of steps) expect(String(s.run ?? "")).not.toContain("${{");
  });

  describe("the input check", () => {
    const check = named("Check the inputs").run as string;
    const run = (env: Record<string, string>) => {
      const r = spawnSync("bash", ["-eo", "pipefail", "-c", check], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          DEPLOY_ENV: "staging",
          TAG: "v1.2.3",
          TARGETS: FULL,
          ...env,
        },
      });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };

    it("accepts the whole release, with or without billing, and nothing else", () => {
      expect(run({}).code).toBe(0);
      expect(run({ TARGETS: FULL_BILLING }).code).toBe(0);
      for (const TARGETS of [
        "scheduler",
        "zones",
        "platform-db,auth-broker",
        "scheduler,zones",
        `${FULL},billing`,
        "",
      ]) {
        const r = run({ TARGETS });
        expect(r.code, TARGETS).toBe(1);
        expect(r.out).toContain("targets must be the whole release");
      }
    });

    it("refuses an env that is not staging or prod, and a tag that is not a stable release", () => {
      expect(run({ DEPLOY_ENV: "dev" }).out).toContain(
        "env must be staging or prod",
      );
      for (const TAG of ["v1.2", "v1.2.3-rc.1", "main", "1.2.3", ""])
        expect(run({ TAG }).out, TAG).toContain("tag must be a stable vX.Y.Z");
    });
  });
});
