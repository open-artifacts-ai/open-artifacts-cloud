// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { root } from "./stubs.ts";

const text = readFileSync(
  join(root, ".github/workflows/hosted-staging-shared-app-bootstrap.yml"),
  "utf8",
);
// biome-ignore lint/suspicious/noExplicitAny: untyped YAML
const w: any = parse(text);
// biome-ignore lint/suspicious/noExplicitAny: untyped YAML
type Step = Record<string, any>;
const gateJob = w.jobs.gate;
const gateSteps: Step[] = gateJob.steps;
const job = w.jobs.bootstrap;
const steps: Step[] = job.steps;

describe("hosted-staging-shared-app-bootstrap.yml", () => {
  it("runs by dispatch only, staging only, serialized with staging platform deploys", () => {
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
    const inputs = w.on.workflow_dispatch.inputs;
    expect(Object.keys(inputs)).toEqual(["tag"]);
    expect(inputs.tag.required).toBe(true);
    expect(w.permissions).toEqual({
      contents: "read",
      actions: "read",
    });
    expect(job.environment).toBe("hosted-staging-deploy");
    expect(text).not.toContain("hosted-prod-deploy");
    expect(w.concurrency).toEqual({
      group: "hosted-platform-staging",
      "cancel-in-progress": false,
    });
    expect(job["timeout-minutes"]).toBeLessThanOrEqual(25);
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

  it("gates the tag without deploy credentials and checks out only that tag", () => {
    expect(gateJob.environment).toBeUndefined();
    expect(JSON.stringify(gateJob)).not.toContain("secrets.");
    expect(job.needs).toEqual(["gate"]);
    expect(Object.keys(gateJob.outputs)).toEqual(["tag"]);
    const g = gateSteps.find((s) => s.id === "gate") as Step;
    expect(g.run).toContain('bash scripts/ci/tag-ci-green.sh "$TAG"');
    expect(g.run).toContain('echo "tag=$TAG" >> "$GITHUB_OUTPUT"');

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
  });

  it("exposes CLOUDFLARE_API_TOKEN only to the bootstrap step, with token identity check", () => {
    const withSecrets = steps.filter((s) =>
      JSON.stringify(s).includes("secrets."),
    );
    expect(withSecrets.map((s) => s.id)).toEqual(["bootstrap"]);
    const b = withSecrets[0] as Step;
    expect(b.env).toEqual({
      DEPLOY_ENVIRONMENT: "hosted-staging-deploy",
      DEPLOY_TAG: "${{ needs.gate.outputs.tag }}",
      CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
    });
    expect(b.run).toContain(
      "bash scripts/ci/deploy-token-identity.sh staging .github/hosted",
    );
    expect(b.run).toContain(
      "bash scripts/ops/deploy-shared-app.sh staging --bootstrap",
    );
    expect(steps.at(-1)).toBe(b);
    for (const s of [...gateSteps, ...steps]) {
      expect(String(s.run ?? "")).not.toContain("${{");
      expect(s["continue-on-error"]).toBeUndefined();
    }
  });

  it("rejects non-main refs and non-stable tags in the input check", () => {
    const check = (steps.find((s) => s.name === "Check main and tag") as Step)
      .run as string;
    const run = (env: Record<string, string>) =>
      spawnSync("bash", ["-eo", "pipefail", "-c", check], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          REF: "refs/heads/main",
          TAG: "v0.505.0",
          ...env,
        },
      });
    expect(run({}).status).toBe(0);
    expect(run({ REF: "refs/heads/feature" }).status).toBe(1);
    for (const TAG of ["v0.505", "v0.505.0-rc.1", "main", ""])
      expect(run({ TAG }).status, TAG).toBe(1);
  });
});
