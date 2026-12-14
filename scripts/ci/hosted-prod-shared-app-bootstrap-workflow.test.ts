// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { root } from "./stubs.ts";

const workflow = "hosted-prod-shared-app-bootstrap.yml";
const w = parse(
  readFileSync(join(root, ".github/workflows", workflow), "utf8"),
);
const { gate, bootstrap } = w.jobs;
type Step = {
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
const steps: Step[] = bootstrap.steps;
const checks: Step[] = gate.steps;
const tag = "${{ needs.gate.outputs.tag }}";

describe(workflow, () => {
  it("only allows a confirmed dispatch serialized with prod deploys", () => {
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
    const inputs = w.on.workflow_dispatch.inputs;
    expect(Object.keys(inputs)).toEqual(["tag", "confirm"]);
    for (const input of Object.values(inputs))
      expect(input).toMatchObject({ required: true, type: "string" });
    expect(w.permissions).toEqual({ contents: "read", actions: "read" });
    expect(w.concurrency).toEqual({
      group: "hosted-platform-prod",
      "cancel-in-progress": false,
    });
    expect(bootstrap.needs).toEqual(["gate"]);
    expect(bootstrap.environment).toBe("hosted-prod-deploy");
  });

  for (const [job, first, source] of [
    ["gate", checks[0], "${{ inputs.tag }}"],
    ["bootstrap", steps[0], tag],
  ] as const) {
    it(`${job} checks main, confirmation and stable tag before checkout`, () => {
      expect(first?.env).toEqual({
        REF: "${{ github.ref }}",
        CONFIRM: "${{ inputs.confirm }}",
        TAG: source,
      });
      const run = (over: NodeJS.ProcessEnv) =>
        spawnSync("bash", ["-c", first?.run ?? "exit 2"], {
          env: {
            REF: "refs/heads/main",
            CONFIRM: "bootstrap prod shared-app",
            TAG: "v0.505.2",
            ...over,
          },
        }).status;
      expect(run({})).toBe(0);
      for (const over of [
        { REF: "refs/tags/v0.505.2" },
        { CONFIRM: "" },
        { CONFIRM: "bootstrap prod shared-app " },
        { TAG: "main" },
        { TAG: "v0.505.2-rc.1" },
        { TAG: "v0.505" },
      ])
        expect(run(over)).toBe(1);
    });
  }

  it("requires staging red-line and CI before emitting the tag without deploy credentials", () => {
    expect(gate.environment).toBeUndefined();
    expect(JSON.stringify(gate)).not.toContain("secrets.");
    expect(gate.outputs).toEqual({ tag: "${{ steps.gate.outputs.tag }}" });
    const checkout = checks.find((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.["sparse-checkout"]).toContain(
      "/scripts/ci/tag-redline-green.ts",
    );
    const verdict = checks.at(-1);
    expect(verdict?.id).toBe("gate");
    expect(verdict?.env?.TAG).toBe("${{ inputs.tag }}");
    expect(verdict?.run?.trim().split("\n")).toEqual([
      "set -euo pipefail",
      'node --experimental-strip-types scripts/ci/tag-redline-green.ts "$TAG"',
      'bash scripts/ci/tag-ci-green.sh "$TAG"',
      'echo "tag=$TAG" >> "$GITHUB_OUTPUT"',
    ]);
  });

  it("builds the exact tag and exposes the token only for identity verification and bootstrap", () => {
    for (const step of [...checks, ...steps]) {
      expect(step.run ?? "").not.toContain("${{");
      expect(step).not.toHaveProperty("continue-on-error");
      if (step.uses && !step.uses.startsWith("./"))
        expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
      if (step.uses?.startsWith("actions/checkout@"))
        expect(step.with?.["persist-credentials"]).toBe(false);
    }
    expect(steps[1]?.with?.ref).toBe(`refs/tags/${tag}`);
    expect(steps[2]).toMatchObject({
      uses: "./_cloud/.github/actions/overlay",
      with: { "exact-tag": tag },
    });
    expect(steps.slice(-3, -1).map((s) => s.run)).toEqual([
      "pnpm install --frozen-lockfile",
      "bash scripts/ci/hosted-constants.sh prod .github/hosted",
    ]);
    const deploy = steps.at(-1);
    expect(steps.filter((s) => JSON.stringify(s).includes("secrets."))).toEqual(
      [deploy],
    );
    expect(deploy?.env).toEqual({
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      DEPLOY_TAG: tag,
      CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
    });
    expect(deploy?.run?.trim().split("\n")).toEqual([
      "set -euo pipefail",
      "bash scripts/ci/deploy-token-identity.sh prod .github/hosted",
      "bash scripts/ops/deploy-shared-app.sh prod --bootstrap",
    ]);
  });
});
