import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox, write } from "../ci/stubs.ts";

const script = "scripts/ops/deploy-shared-app.sh";
const config = "apps/provisioner/shared/wrangler.jsonc";
const entry = "apps/server/src/multitenant/index.ts";
const token = "fixture-local-token";
const settings = JSON.stringify({
  success: true,
  result: {
    bindings: [
      { name: "FILES", bucket_name: "oa-s-shared-files" },
      {
        name: "TENANT_CONFIG",
        service: "oa-s-provisioner",
        entrypoint: "WorkspaceWakeConfig",
      },
      { name: "WORKSPACE_DB", class_name: "WorkspaceDbDO" },
    ],
  },
});
const stagingRecallSettings = JSON.stringify({
  success: true,
  result: {
    bindings: [
      { name: "FILES", bucket_name: "oa-s-shared-files" },
      {
        name: "TENANT_CONFIG",
        service: "oa-s-provisioner",
        entrypoint: "WorkspaceWakeConfig",
      },
      { name: "WORKSPACE_DB", class_name: "WorkspaceDbDO" },
      { name: "AI", type: "ai" },
      {
        name: "RECALL_INDEX",
        type: "vectorize",
        index_name: "oa-s-shared-recall",
      },
    ],
  },
});
function run(
  mode: string,
  over: Record<string, string> = {},
  stage = "staging",
  runtime = true,
) {
  const sb = sandbox({
    pnpm: "exit 0",
    curl: `
  read -r line
  [ "$line" = 'header = "Authorization: Bearer ${token}"' ] || exit 9
  printf '%s\\n%s' "$FX" "$CODE"`,
  });
  for (const name of [script, config])
    write(join(sb.dir, name), readFileSync(join(root, name), "utf8"));
  if (runtime) write(join(sb.dir, entry), "");
  write(
    join(sb.dir, "apps/server/src/version.gen.ts"),
    'export const VERSION = "0.911.0";',
  );
  const r = sb.run(["bash", script, stage, mode], {
    env: {
      DEPLOY_ENVIRONMENT: "hosted-staging-deploy",
      DEPLOY_TAG: "v0.911.0",
      CLOUDFLARE_ACCOUNT_ID: "f".repeat(32),
      CLOUDFLARE_API_TOKEN: token,
      CODE: "200",
      FX: settings,
      ...over,
    },
  });
  const log = sb.log();
  expect([...log, r.out, r.err].join("\n")).not.toContain(token);
  return { ...r, log };
}
describe("shared App release", () => {
  it("has no public target and binds every SQLite class once", () => {
    const c = JSON.parse(readFileSync(join(root, config), "utf8"));
    expect(Object.keys(c.env)).toEqual(["staging", "prod"]);
    const s = c.env.staging;
    expect(s.ai).toEqual({ binding: "AI" });
    expect(s.vectorize).toEqual([
      { binding: "RECALL_INDEX", index_name: "oa-s-shared-recall" },
    ]);
    // Prod recall bindings (oa-p-shared-recall) stay off until staging
    // verification passes and owner approval lands on an Ask card (cloud #744).
    expect(c.env.prod.ai).toBeUndefined();
    expect(c.env.prod.vectorize).toBeUndefined();
    const { ai: _ai, vectorize: _vec, ...stagingWithoutRecall } = s;
    expect(c.env.prod).toEqual(
      JSON.parse(
        JSON.stringify(stagingWithoutRecall)
          .replaceAll("oa-s-", "oa-p-")
          .replaceAll("90010", "90020"),
      ),
    );
    expect(s).toMatchObject({
      name: "oa-s-shared-app",
      workers_dev: false,
      preview_urls: false,
      define: { __OA_TEST_HOOKS_ALLOWED__: "false" },
      observability: {
        enabled: true,
        redact_query_string: true,
        logs: { enabled: true, invocation_logs: false },
      },
    });
    expect(s.routes).toBeUndefined();
    expect(s.route).toBeUndefined();
    expect(s.services).toEqual([
      {
        binding: "TENANT_CONFIG",
        service: "oa-s-provisioner",
        entrypoint: "WorkspaceWakeConfig",
      },
    ]);
    expect(
      s.durable_objects.bindings
        .map((b: { class_name: string }) => b.class_name)
        .sort(),
    ).toEqual([...s.migrations[0].new_sqlite_classes].sort());
    expect(s.durable_objects.bindings).toHaveLength(7);
    expect(
      new Set(s.ratelimits.map((b: { namespace_id: string }) => b.namespace_id))
        .size,
    ).toBe(7);
  });
  it("probes only prod and uses the prod target for bootstrap, prepare and release", () => {
    const prod = {
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      FX: settings.replaceAll("oa-s-", "oa-p-"),
    };
    const probe = run("--probe", prod, "prod");
    expect(probe.code).toBe(0);
    expect(probe.log).toEqual([
      expect.stringContaining("/workers/scripts/oa-p-shared-app/settings"),
    ]);
    expect(run("--probe", { ...prod, FX: settings }, "prod").code).toBe(1);
    expect(
      run(
        "--probe",
        {
          ...prod,
          CODE: "404",
          FX: '{"success":false,"errors":[{"code":10007}]}',
        },
        "prod",
      ).code,
    ).toBe(3);
    for (const mode of ["--bootstrap", "--prepare", "--release", "--dry-run"]) {
      const r = run(mode, prod, "prod");
      expect(r.code).toBe(0);
      expect(r.log).toContainEqual(
        expect.stringContaining("wrangler deploy --env prod "),
      );
    }
  });
  it("only treats an absent Worker as pre-bootstrap", () => {
    expect(run("--probe").code).toBe(0);
    expect(
      run("--probe", {
        CODE: "404",
        FX: '{"success":false,"errors":[{"code":10007}]}',
      }).code,
    ).toBe(3);
    const invalid: Record<string, string>[] = [
      { CODE: "404" },
      { CODE: "403" },
      { FX: "bad json" },
      { FX: settings.replace("oa-s-", "oa-p-") },
      { FX: settings.replace("WorkspaceWakeConfig", "TenantConfigService") },
    ];
    for (const over of invalid) {
      expect(run("--probe", over).code).toBe(1);
    }
  });
  it("refuses other targets, wrong environments, missing public runtime and mismatched releases", () => {
    for (const r of [
      run("--bootstrap", {}, "prod"),
      run("--probe", {}, "prod"),
      run("--bootstrap", {}, "dev"),
      run("--release", { DEPLOY_ENVIRONMENT: "hosted-prod-deploy" }),
      run("--release", { DEPLOY_TAG: "v0.912.0" }),
      run("--bootstrap", {}, "staging", false),
      run("--release", { CLOUDFLARE_API_TOKEN: "" }),
    ]) {
      expect(r.code).not.toBe(0);
      expect(r.log).toEqual([]);
    }
  });
  it("builds during prepare, then deploys exactly once and verifies the private bindings", () => {
    const p = run("--prepare");
    expect(p.code).toBe(0);
    expect(p.log).toEqual([
      "pnpm run test:prep",
      "pnpm --filter @oa/server build",
      expect.stringMatching(/--env staging .*--dry-run$/),
    ]);
    const r = run("--release", { FX: stagingRecallSettings });
    expect(r.code).toBe(0);
    expect(r.log).toEqual([
      expect.stringMatching(/wrangler deploy --env staging .*--tag v0.911.0$/),
      expect.stringContaining("/workers/scripts/oa-s-shared-app/settings"),
    ]);
    // Pre-rollout --probe still passes without AI/RECALL_INDEX, while staging
    // --release and --bootstrap require both bindings on oa-s-shared-recall.
    expect(run("--probe", { FX: settings }).code).toBe(0);
    expect(run("--release", { FX: settings }).code).toBe(1);
    expect(
      run("--release", {
        FX: stagingRecallSettings.replace(
          "oa-s-shared-recall",
          "oa-p-shared-recall",
        ),
      }).code,
    ).toBe(1);
    expect(run("--release", { FX: "{}" }).code).toBe(1);
    expect(run("--bootstrap", { FX: stagingRecallSettings }).code).toBe(0);
    expect(run("--bootstrap", { FX: settings }).code).toBe(1);
  });
});
