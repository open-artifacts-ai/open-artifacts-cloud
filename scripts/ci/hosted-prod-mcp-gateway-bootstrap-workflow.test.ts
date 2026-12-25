// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { root } from "./stubs.ts";

const text = readFileSync(
  join(root, ".github/workflows/hosted-prod-mcp-gateway-bootstrap.yml"),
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
const tag = "${{ needs.gate.outputs.tag }}";

describe("hosted-prod-mcp-gateway-bootstrap.yml", () => {
  it("runs by confirmed dispatch only, prod only, serialized with prod platform deploys", () => {
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
    const inputs = w.on.workflow_dispatch.inputs;
    expect(Object.keys(inputs)).toEqual(["tag", "confirm"]);
    for (const input of Object.values(inputs))
      expect(input).toMatchObject({ required: true, type: "string" });
    expect(w.permissions).toEqual({
      contents: "read",
      actions: "read",
    });
    expect(job.environment).toBe("hosted-prod-deploy");
    expect(text).not.toContain("hosted-staging-deploy");
    expect(w.concurrency).toEqual({
      group: "hosted-platform-prod",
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

  it("requires staging red-line and CI without deploy credentials and checks out only the gated tag", () => {
    expect(gateJob.environment).toBeUndefined();
    expect(JSON.stringify(gateJob)).not.toContain("secrets.");
    expect(job.needs).toEqual(["gate"]);
    expect(gateJob.outputs).toEqual({ tag: "${{ steps.gate.outputs.tag }}" });
    const gateCheckout = gateSteps.find((s) =>
      String(s.uses ?? "").startsWith("actions/checkout@"),
    ) as Step;
    expect(gateCheckout.with["sparse-checkout"]).toContain(
      "/scripts/ci/tag-redline-green.ts",
    );
    expect(gateCheckout.with["sparse-checkout"]).toContain(
      "/scripts/ci/tag-ci-green.sh",
    );
    const g = gateSteps.find((s) => s.id === "gate") as Step;
    expect(g.run.trim().split("\n")).toEqual([
      "set -euo pipefail",
      'node --experimental-strip-types scripts/ci/tag-redline-green.ts "$TAG"',
      'bash scripts/ci/tag-ci-green.sh "$TAG"',
      'echo "tag=$TAG" >> "$GITHUB_OUTPUT"',
    ]);

    const checkouts = steps.filter((s) =>
      String(s.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.with.ref).toBe(`refs/tags/${tag}`);
    const overlay = steps.find(
      (s) => s.uses === "./_cloud/.github/actions/overlay",
    ) as Step;
    expect(overlay.with["exact-tag"]).toBe(tag);
  });

  it("exposes CLOUDFLARE_API_TOKEN only to the bootstrap step, invoking bootstrap-mcp-gateway.sh prod", () => {
    expect(steps.slice(-3, -1).map((s) => s.run)).toEqual([
      "pnpm install --frozen-lockfile",
      "bash scripts/ci/hosted-constants.sh prod .github/hosted",
    ]);
    const withSecrets = steps.filter((s) =>
      JSON.stringify(s).includes("secrets."),
    );
    expect(withSecrets.map((s) => s.id)).toEqual(["bootstrap"]);
    const b = withSecrets[0] as Step;
    expect(b.env).toEqual({
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      DEPLOY_TAG: tag,
      CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
    });
    expect(b.run).toContain("bash scripts/ops/bootstrap-mcp-gateway.sh prod");
    expect(steps.at(-1)).toBe(b);
    for (const s of [...gateSteps, ...steps]) {
      expect(String(s.run ?? "")).not.toContain("${{");
      expect(s["continue-on-error"]).toBeUndefined();
    }
  });

  for (const [name, first, source] of [
    ["gate", gateSteps[0], "${{ inputs.tag }}"],
    ["bootstrap", steps[0], tag],
  ] as const) {
    it(`${name} rejects non-main refs, wrong confirmation, and non-stable tags`, () => {
      expect(first?.env).toEqual({
        REF: "${{ github.ref }}",
        CONFIRM: "${{ inputs.confirm }}",
        TAG: source,
      });
      const run = (env: Record<string, string>) =>
        spawnSync("bash", ["-eo", "pipefail", "-c", String(first?.run ?? "")], {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "",
            REF: "refs/heads/main",
            CONFIRM: "bootstrap prod mcp-gateway",
            TAG: "v0.647.0",
            ...env,
          },
        });
      expect(run({}).status).toBe(0);
      expect(run({ REF: "refs/heads/feature" }).status).toBe(1);
      for (const CONFIRM of [
        "",
        "bootstrap prod mcp-gateway ",
        "bootstrap prod shared-app",
      ])
        expect(run({ CONFIRM }).status, CONFIRM).toBe(1);
      for (const TAG of ["v0.647", "v0.647.0-rc.1", "main", ""])
        expect(run({ TAG }).status, TAG).toBe(1);
    });
  }
});
