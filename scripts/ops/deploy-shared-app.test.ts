import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox, write } from "../ci/stubs.ts";

const script = "scripts/ops/deploy-shared-app.sh";
const config = "apps/provisioner/shared/wrangler.jsonc";
const entry = "apps/server/src/multitenant/index.ts";
const recallService = "apps/server/src/services/user-word-recall.ts";
const guardedEntry = `export { purgeTenantRecall, reconcileTenantRecall } from "../page-reads/index.js";\n`;
const guardedRecallService = [
  'import { SEMANTIC_RECALL_FLAG } from "@oa/shared";',
  "export const RECALL_DAILY_LIMIT = 512;",
  "export async function recallEnabled() { return Boolean(SEMANTIC_RECALL_FLAG); }",
].join("\n");
const token = "fixture-local-token";
const vectorizeIndexInfo = JSON.stringify({
  success: true,
  result: {
    name: "oa-s-shared-recall",
    config: { dimensions: 256, metric: "cosine" },
  },
});
const vectorizeMetadataList = JSON.stringify({
  success: true,
  result: {
    metadataIndexes: [
      { propertyName: "u", indexType: "String" },
      { propertyName: "a", indexType: "String" },
      { propertyName: "t", indexType: "Number" },
      { propertyName: "s", indexType: "String" },
      { propertyName: "fa", indexType: "String" },
      { propertyName: "ga", indexType: "String" },
      { propertyName: "installId", indexType: "String" },
    ],
  },
});
const assistant = {
  name: "ASSISTANT_AGENT",
  type: "durable_object_namespace",
  class_name: "AssistantAgent",
};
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
const recallSettings = (...agents: unknown[]) =>
  JSON.stringify({
    success: true,
    result: {
      bindings: [
        { name: "FILES", bucket_name: "oa-s-shared-files" },
        {
          name: "TENANT_CONFIG",
          service: "oa-s-provisioner",
          entrypoint: "WorkspaceWakeConfig",
        },
        {
          name: "BROKER",
          type: "service",
          service: "oa-s-auth-broker",
        },
        { name: "WORKSPACE_DB", class_name: "WorkspaceDbDO" },
        ...agents,
        { name: "AI", type: "ai" },
        {
          name: "AI_GATEWAY_ID",
          type: "plain_text",
          text: "oa-staging",
        },
        {
          name: "RECALL_INDEX",
          type: "vectorize",
          index_name: "oa-s-shared-recall",
        },
      ],
    },
  });
const toProdSettings = (fx: string) =>
  fx.replaceAll("oa-s-", "oa-p-").replaceAll('"oa-staging"', '"oa-prod"');
const stagingRecallSettings = recallSettings(assistant);
type RunOpts = {
  runtime?: boolean;
  entryContent?: string;
  recallContent?: string | null;
  configContent?: string;
};
function run(
  mode: string,
  over: Record<string, string> = {},
  stage = "staging",
  runtimeOrOpts: boolean | RunOpts = true,
) {
  const opts: RunOpts =
    typeof runtimeOrOpts === "boolean"
      ? { runtime: runtimeOrOpts }
      : runtimeOrOpts;
  const runtime = opts.runtime ?? true;
  const sb = sandbox({
    pnpm: "exit 0",
    curl: `
  read -r line
  [ "$line" = 'header = "Authorization: Bearer ${token}"' ] || exit 9
  url="\${@: -1}"
  case "$url" in
    */metadata_index/list) printf '%s\\n%s' "$META_FX" "$META_CODE" ;;
    */vectorize/v2/indexes/*) printf '%s\\n%s' "$IDX_FX" "$IDX_CODE" ;;
    *) printf '%s\\n%s' "$FX" "$CODE" ;;
  esac`,
  });
  write(join(sb.dir, script), readFileSync(join(root, script), "utf8"));
  write(
    join(sb.dir, config),
    opts.configContent ?? readFileSync(join(root, config), "utf8"),
  );
  if (runtime) write(join(sb.dir, entry), opts.entryContent ?? guardedEntry);
  if (runtime && opts.recallContent !== null)
    write(
      join(sb.dir, recallService),
      opts.recallContent ?? guardedRecallService,
    );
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
      IDX_CODE: "200",
      IDX_FX: vectorizeIndexInfo,
      META_CODE: "200",
      META_FX: vectorizeMetadataList,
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
    expect(s.vars).toEqual({ AI_GATEWAY_ID: "oa-staging" });
    expect(s.vectorize).toEqual([
      { binding: "RECALL_INDEX", index_name: "oa-s-shared-recall" },
    ]);
    expect(c.env.prod.ai).toEqual({ binding: "AI" });
    expect(c.env.prod.vars).toEqual({ AI_GATEWAY_ID: "oa-prod" });
    expect(c.env.prod.vectorize).toEqual([
      { binding: "RECALL_INDEX", index_name: "oa-p-shared-recall" },
    ]);
    // LIBRARY_BENCH_INDEX (#5706) is strictly staging-only on oa-s-redline-app
    // and must never be bound on production (env.prod) or ordinary shared Apps.
    for (const target of [s, c.env.prod]) {
      expect(
        target.vectorize.some(
          (b: { binding: string; index_name: string }) =>
            b.binding === "LIBRARY_BENCH_INDEX" ||
            b.index_name === "oa-s-library-bench-bge-384",
        ),
      ).toBe(false);
    }
    expect(c.env.prod).toEqual(
      JSON.parse(
        JSON.stringify(s)
          .replaceAll("oa-s-", "oa-p-")
          .replaceAll('"oa-staging"', '"oa-prod"')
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
      {
        binding: "BROKER",
        service: "oa-s-auth-broker",
      },
    ]);
    for (const target of [s, c.env.prod]) {
      expect(target.durable_objects.bindings).toContainEqual({
        name: "ASSISTANT_AGENT",
        class_name: "AssistantAgent",
      });
      expect(target.migrations).toEqual([
        expect.objectContaining({ tag: "v1" }),
        { tag: "v2", new_sqlite_classes: ["AssistantAgent"] },
      ]);
    }
    const classes = s.migrations.flatMap(
      (m: { new_sqlite_classes: string[] }) => m.new_sqlite_classes,
    );
    expect(new Set(classes).size).toBe(8);
    expect(
      s.durable_objects.bindings
        .map((b: { class_name: string }) => b.class_name)
        .sort(),
    ).toEqual(classes.sort());
    expect(
      new Set(s.ratelimits.map((b: { namespace_id: string }) => b.namespace_id))
        .size,
    ).toBe(7);
  });
  it.each(
    [
      [],
      [{ ...assistant, class_name: "Other" }],
      [{ ...assistant, script_name: "oa-s-other" }],
      [{ ...assistant, type: "plain_text" }],
      [assistant, assistant],
    ].map((bindings) => ({ bindings })),
  )(
    "rejects invalid post-deploy assistant settings $bindings",
    ({ bindings }) => {
      const fx = { FX: recallSettings(...bindings) };
      expect(run("--probe", fx).code).toBe(0);
      expect(run("--release", fx).code).toBe(1);
    },
  );
  it("probes only prod and uses the prod target for bootstrap, prepare and release", () => {
    const prod = {
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      FX: settings.replaceAll("oa-s-", "oa-p-"),
    };
    const prodRecall = {
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      FX: toProdSettings(stagingRecallSettings),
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
    ).toBe(1);
    for (const mode of ["--bootstrap", "--prepare", "--release", "--dry-run"]) {
      const r = run(mode, prodRecall, "prod");
      expect(r.code).toBe(0);
      expect(r.log).toContainEqual(
        expect.stringContaining("wrangler deploy --env prod "),
      );
    }
    // Pre-rollout --probe still passes without AI/RECALL_INDEX/AI_GATEWAY_ID on prod,
    // while prod --release and --bootstrap require all three bindings.
    expect(run("--release", prod, "prod").code).toBe(1);
    expect(
      run("--release", { ...prodRecall, FX: stagingRecallSettings }, "prod")
        .code,
    ).toBe(1);
    expect(
      run(
        "--release",
        {
          ...prodRecall,
          FX: toProdSettings(stagingRecallSettings).replace(
            '"oa-prod"',
            '"oa-staging"',
          ),
        },
        "prod",
      ).code,
    ).toBe(1);
    expect(run("--bootstrap", prod, "prod").code).toBe(1);
  });
  it("never treats a missing Worker as permission to bootstrap", () => {
    expect(run("--probe").code).toBe(0);
    expect(
      run("--probe", {
        CODE: "404",
        FX: '{"success":false,"errors":[{"code":10007}]}',
      }).code,
    ).toBe(1);
    const missing = run("--release", {
      CODE: "404",
      FX: '{"success":false,"errors":[{"code":10007}]}',
    });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("after bootstrap");
    expect(missing.log.join("\n")).not.toContain("wrangler deploy");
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
      expect.stringContaining("/workers/scripts/oa-s-shared-app/settings"),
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
  it("refuses unguarded pins and invalid recall configs before build or deploy (P0-1)", () => {
    for (const mode of ["--prepare", "--dry-run", "--bootstrap", "--release"]) {
      // Missing user-word-recall.ts
      const missingFile = run(mode, { FX: stagingRecallSettings }, "staging", {
        recallContent: null,
      });
      expect(missingFile.code).toBe(2);
      expect(missingFile.log).toEqual([]);
      // Unguarded pre-#4998 pin (no SEMANTIC_RECALL_FLAG / recallEnabled / RECALL_DAILY_LIMIT)
      const unguarded = run(mode, { FX: stagingRecallSettings }, "staging", {
        recallContent: "export function recallBound() { return true; }\n",
      });
      expect(unguarded.code).toBe(2);
      expect(unguarded.log).toEqual([]);
      // Missing purgeTenantRecall / reconcileTenantRecall exports
      const noPurge = run(mode, { FX: stagingRecallSettings }, "staging", {
        entryContent: "export { WorkspaceDbDO } from './database.js';\n",
      });
      expect(noPurge.code).toBe(2);
      expect(noPurge.log).toEqual([]);
    }
    // Prod also enforces the P0-1 pin guard now that env.prod binds oa-p-shared-recall.
    const prod = {
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      FX: toProdSettings(stagingRecallSettings),
    };
    expect(run("--prepare", prod, "prod", { recallContent: null }).code).toBe(
      2,
    );
    // An env config without recall bindings still builds without recall guards.
    const rawCfg = JSON.parse(readFileSync(join(root, config), "utf8"));
    const unconfiguredProd = structuredClone(rawCfg);
    delete unconfiguredProd.env.prod.ai;
    delete unconfiguredProd.env.prod.vectorize;
    delete unconfiguredProd.env.prod.vars;
    expect(
      run("--prepare", prod, "prod", {
        recallContent: null,
        configContent: JSON.stringify(unconfiguredProd),
      }).code,
    ).toBe(0);
    // Reject half-bound or cross-environment recall config in wrangler.jsonc.
    const halfBound = structuredClone(rawCfg);
    delete halfBound.env.staging.vectorize;
    expect(
      run("--dry-run", {}, "staging", {
        configContent: JSON.stringify(halfBound),
      }).code,
    ).toBe(2);
    const wrongIndex = structuredClone(rawCfg);
    wrongIndex.env.staging.vectorize[0].index_name = "oa-p-shared-recall";
    expect(
      run("--dry-run", {}, "staging", {
        configContent: JSON.stringify(wrongIndex),
      }).code,
    ).toBe(2);
    const wrongGateway = structuredClone(rawCfg);
    wrongGateway.env.staging.vars.AI_GATEWAY_ID = "oa-prod";
    expect(
      run("--dry-run", {}, "staging", {
        configContent: JSON.stringify(wrongGateway),
      }).code,
    ).toBe(2);
    const wrongProdGateway = structuredClone(rawCfg);
    wrongProdGateway.env.prod.vars.AI_GATEWAY_ID = "oa-staging";
    expect(
      run("--dry-run", prod, "prod", {
        configContent: JSON.stringify(wrongProdGateway),
      }).code,
    ).toBe(2);
    // Reject staging-only LIBRARY_BENCH_INDEX on prod (and ordinary staging) wrangler.jsonc.
    for (const [stage, envOver] of [
      ["prod", prod],
      ["staging", {}],
    ] as const) {
      const withBench = structuredClone(rawCfg);
      withBench.env[stage].vectorize.push({
        binding: "LIBRARY_BENCH_INDEX",
        index_name: "oa-s-library-bench-bge-384",
      });
      expect(
        run("--dry-run", envOver, stage, {
          configContent: JSON.stringify(withBench),
        }).code,
      ).toBe(2);
    }
    // Reject unexpected live LIBRARY_BENCH_INDEX on prod post-deploy read-back.
    const prodWithBench = JSON.parse(toProdSettings(stagingRecallSettings));
    prodWithBench.result.bindings.push({
      name: "LIBRARY_BENCH_INDEX",
      type: "vectorize",
      index_name: "oa-s-library-bench-bge-384",
    });
    expect(
      run("--release", { ...prod, FX: JSON.stringify(prodWithBench) }, "prod")
        .code,
    ).toBe(1);
    const prodWithBenchPlain = JSON.parse(
      toProdSettings(stagingRecallSettings),
    );
    prodWithBenchPlain.result.bindings.push({
      name: "LIBRARY_BENCH_INDEX",
      type: "plain_text",
      text: "oa-s-library-bench-bge-384",
    });
    expect(
      run(
        "--release",
        { ...prod, FX: JSON.stringify(prodWithBenchPlain) },
        "prod",
      ).code,
    ).toBe(1);
  });
  it("verifies AI_GATEWAY_ID on post-deploy read-back and rejects unexpected values", () => {
    const parsed = JSON.parse(stagingRecallSettings);
    const withoutGateway = JSON.stringify({
      ...parsed,
      result: {
        bindings: parsed.result.bindings.filter(
          (b: { name: string }) => b.name !== "AI_GATEWAY_ID",
        ),
      },
    });
    const wrongTypeGateway = JSON.stringify({
      ...parsed,
      result: {
        bindings: parsed.result.bindings.map(
          (b: { name: string; [k: string]: unknown }) =>
            b.name === "AI_GATEWAY_ID" ? { ...b, type: "secret_text" } : b,
        ),
      },
    });
    const wrongEnvGateway = stagingRecallSettings.replace(
      '"oa-staging"',
      '"oa-prod"',
    );
    expect(run("--probe", { FX: withoutGateway }).code).toBe(0);
    expect(run("--release", { FX: withoutGateway }).code).toBe(1);
    expect(run("--bootstrap", { FX: withoutGateway }).code).toBe(1);
    expect(run("--release", { FX: wrongTypeGateway }).code).toBe(1);
    expect(run("--release", { FX: wrongEnvGateway }).code).toBe(1);

    const rawCfg = JSON.parse(readFileSync(join(root, config), "utf8"));
    const unconfiguredStaging = structuredClone(rawCfg);
    delete unconfiguredStaging.env.staging.vars;
    expect(
      run("--release", { FX: stagingRecallSettings }, "staging", {
        configContent: JSON.stringify(unconfiguredStaging),
      }).code,
    ).toBe(1);
    expect(
      run("--release", { FX: withoutGateway }, "staging", {
        configContent: JSON.stringify(unconfiguredStaging),
      }).code,
    ).toBe(0);
  });
  it("validates BROKER config, tolerates pre-rollout omission on --probe, and requires exact BROKER on post-deploy read-back", () => {
    const rawCfg = JSON.parse(readFileSync(join(root, config), "utf8"));
    const prod = {
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      FX: toProdSettings(stagingRecallSettings),
    };
    // Local wrangler.jsonc validation for both staging and prod.
    for (const [stage, envOver, wrongService] of [
      ["staging", {}, "oa-p-auth-broker"],
      ["prod", prod, "oa-s-auth-broker"],
    ] as const) {
      for (const mutate of [
        (c: typeof rawCfg) => {
          c.env[stage].services = c.env[stage].services.filter(
            (s: { binding: string }) => s.binding !== "BROKER",
          );
        },
        (c: typeof rawCfg) => {
          delete c.env[stage].services;
        },
        (c: typeof rawCfg) => {
          c.env[stage].services.find(
            (s: { binding: string }) => s.binding === "BROKER",
          ).service = wrongService;
        },
        (c: typeof rawCfg) => {
          c.env[stage].services.find(
            (s: { binding: string }) => s.binding === "BROKER",
          ).entrypoint = "BrokerGate";
        },
        (c: typeof rawCfg) => {
          c.env[stage].services.find(
            (s: { binding: string }) => s.binding === "BROKER",
          ).entrypoint = "";
        },
        (c: typeof rawCfg) => {
          c.env[stage].services.find(
            (s: { binding: string }) => s.binding === "BROKER",
          ).environment = "production";
        },
        (c: typeof rawCfg) => {
          c.env[stage].services.push({
            binding: "BROKER",
            service:
              stage === "staging" ? "oa-s-auth-broker" : "oa-p-auth-broker",
          });
        },
        (c: typeof rawCfg) => {
          c.services = [
            {
              binding: "BROKER",
              service:
                stage === "staging" ? "oa-s-auth-broker" : "oa-p-auth-broker",
            },
          ];
        },
      ]) {
        const drifted = structuredClone(rawCfg);
        mutate(drifted);
        const r = run("--dry-run", envOver, stage, {
          configContent: JSON.stringify(drifted),
        });
        expect(r.code).toBe(2);
        expect(r.err).toContain("Invalid BROKER binding");
        expect(r.log).toEqual([]);
      }
    }

    // Rollout-safe live read-back (pre allows absent or exact; post requires exact).
    const parsedStaging = JSON.parse(stagingRecallSettings);
    const editStaging = (
      fn: (b: Record<string, unknown>[]) => Record<string, unknown>[],
    ) =>
      JSON.stringify({
        ...parsedStaging,
        result: {
          bindings: fn(structuredClone(parsedStaging.result.bindings)),
        },
      });
    const withoutBroker = editStaging((bs) =>
      bs.filter((b) => b.name !== "BROKER"),
    );
    const withDefaultEnvBroker = editStaging((bs) =>
      bs.map((b) =>
        b.name === "BROKER" ? { ...b, environment: "production" } : b,
      ),
    );
    expect(run("--probe", { FX: withoutBroker }).code).toBe(0);
    expect(run("--probe", { FX: stagingRecallSettings }).code).toBe(0);
    expect(run("--probe", { FX: withDefaultEnvBroker }).code).toBe(0);
    expect(run("--release", { FX: withoutBroker }).code).toBe(1);
    expect(run("--bootstrap", { FX: withoutBroker }).code).toBe(1);
    expect(run("--release", { FX: withDefaultEnvBroker }).code).toBe(0);
    expect(run("--bootstrap", { FX: withDefaultEnvBroker }).code).toBe(0);

    // Prod rollout-safe pre without BROKER and post requiring oa-p-auth-broker.
    const prodWithoutBroker = toProdSettings(withoutBroker);
    const prodWithDefaultEnvBroker = toProdSettings(withDefaultEnvBroker);
    expect(
      run("--probe", { ...prod, FX: prodWithoutBroker }, "prod").code,
    ).toBe(0);
    expect(
      run("--release", { ...prod, FX: prodWithoutBroker }, "prod").code,
    ).toBe(1);
    expect(
      run("--bootstrap", { ...prod, FX: prodWithoutBroker }, "prod").code,
    ).toBe(1);
    expect(
      run("--release", { ...prod, FX: prodWithDefaultEnvBroker }, "prod").code,
    ).toBe(0);

    // Invalid live BROKER bindings fail closed on staging and prod.
    for (const bad of [
      editStaging((bs) =>
        bs.map((b) =>
          b.name === "BROKER" ? { ...b, service: "oa-p-auth-broker" } : b,
        ),
      ),
      editStaging((bs) =>
        bs.map((b) =>
          b.name === "BROKER" ? { ...b, entrypoint: "BrokerGate" } : b,
        ),
      ),
      editStaging((bs) =>
        bs.map((b) => (b.name === "BROKER" ? { ...b, entrypoint: "" } : b)),
      ),
      editStaging((bs) =>
        bs.map((b) => (b.name === "BROKER" ? { ...b, type: "plain_text" } : b)),
      ),
      editStaging((bs) =>
        bs.map((b) =>
          b.name === "BROKER" ? { ...b, environment: "staging" } : b,
        ),
      ),
      editStaging((bs) => [
        ...bs,
        { name: "BROKER", type: "service", service: "oa-s-auth-broker" },
      ]),
    ]) {
      expect(run("--probe", { FX: bad }).code).toBe(1);
      expect(run("--release", { FX: bad }).code).toBe(1);
      expect(run("--bootstrap", { FX: bad }).code).toBe(1);
    }
    const prodWrongService = toProdSettings(stagingRecallSettings).replace(
      "oa-p-auth-broker",
      "oa-s-auth-broker",
    );
    expect(run("--probe", { ...prod, FX: prodWrongService }, "prod").code).toBe(
      1,
    );
    expect(
      run("--release", { ...prod, FX: prodWrongService }, "prod").code,
    ).toBe(1);
    expect(
      run("--bootstrap", { ...prod, FX: prodWrongService }, "prod").code,
    ).toBe(1);
  });
  it("rejects unexpected recall bindings when unconfigured and verifies live index schema (P1-5)", () => {
    const rawCfg = JSON.parse(readFileSync(join(root, config), "utf8"));
    const unconfiguredProd = structuredClone(rawCfg);
    delete unconfiguredProd.env.prod.ai;
    delete unconfiguredProd.env.prod.vectorize;
    delete unconfiguredProd.env.prod.vars;
    const unconfiguredOpts = {
      configContent: JSON.stringify(unconfiguredProd),
    };
    const prodBase = {
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      FX: settings.replaceAll("oa-s-", "oa-p-"),
    };
    const prodWithAi = JSON.stringify({
      success: true,
      result: {
        bindings: [
          ...JSON.parse(prodBase.FX).result.bindings,
          assistant,
          { name: "AI", type: "ai" },
        ],
      },
    });
    const prodWithVec = JSON.stringify({
      success: true,
      result: {
        bindings: [
          ...JSON.parse(prodBase.FX).result.bindings,
          assistant,
          {
            name: "RECALL_INDEX",
            type: "vectorize",
            index_name: "oa-p-shared-recall",
          },
        ],
      },
    });
    expect(
      run(
        "--release",
        { ...prodBase, FX: prodWithAi },
        "prod",
        unconfiguredOpts,
      ).code,
    ).toBe(1);
    expect(
      run(
        "--bootstrap",
        { ...prodBase, FX: prodWithVec },
        "prod",
        unconfiguredOpts,
      ).code,
    ).toBe(1);
    // --verify-index checks 256d cosine and all 7 metadata indexes with exact types (staging & prod).
    const ok = run("--verify-index");
    expect(ok.code).toBe(0);
    expect(ok.log).toEqual([
      expect.stringContaining("/vectorize/v2/indexes/oa-s-shared-recall"),
      expect.stringContaining(
        "/vectorize/v2/indexes/oa-s-shared-recall/metadata_index/list",
      ),
    ]);
    const okProd = run(
      "--verify-index",
      {
        ...prodBase,
        IDX_FX: vectorizeIndexInfo.replace(
          "oa-s-shared-recall",
          "oa-p-shared-recall",
        ),
      },
      "prod",
    );
    expect(okProd.code).toBe(0);
    expect(okProd.log).toEqual([
      expect.stringContaining("/vectorize/v2/indexes/oa-p-shared-recall"),
      expect.stringContaining(
        "/vectorize/v2/indexes/oa-p-shared-recall/metadata_index/list",
      ),
    ]);
    // Unconfigured env refuses --verify-index cleanly.
    expect(run("--verify-index", prodBase, "prod", unconfiguredOpts).code).toBe(
      2,
    );
    // Wrong dimensions or metric fails.
    expect(
      run("--verify-index", {
        IDX_FX: vectorizeIndexInfo.replace("256", "768"),
      }).code,
    ).toBe(1);
    expect(
      run("--verify-index", {
        IDX_FX: vectorizeIndexInfo.replace("cosine", "euclidean"),
      }).code,
    ).toBe(1);
    // Missing installId metadata index fails.
    const withoutInstallId = JSON.parse(vectorizeMetadataList);
    withoutInstallId.result.metadataIndexes =
      withoutInstallId.result.metadataIndexes.filter(
        (m: { propertyName: string }) => m.propertyName !== "installId",
      );
    expect(
      run("--verify-index", { META_FX: JSON.stringify(withoutInstallId) }).code,
    ).toBe(1);
    // Wrong type for t (String instead of Number) fails.
    const wrongType = JSON.parse(vectorizeMetadataList);
    wrongType.result.metadataIndexes = wrongType.result.metadataIndexes.map(
      (m: { propertyName: string; indexType: string }) =>
        m.propertyName === "t" ? { ...m, indexType: "String" } : m,
    );
    expect(
      run("--verify-index", { META_FX: JSON.stringify(wrongType) }).code,
    ).toBe(1);
  });
});
describe("isolated staging release readback", () => {
  const script = "apps/provisioner/shared/verify-redline.sh";
  const config = "apps/provisioner/shared/wrangler.redline.jsonc";
  const staging = JSON.parse(readFileSync(join(root, config), "utf8")).env
    .staging;
  const bindings: { type: string; name: string; [k: string]: unknown }[] = [
    {
      type: "service",
      name: "TENANT_CONFIG",
      service: "oa-s-provisioner",
      entrypoint: "RedlineWakeConfig",
    },
    {
      type: "service",
      name: "BROKER",
      service: "oa-s-auth-broker",
    },
    { type: "r2_bucket", name: "FILES", bucket_name: "oa-s-redline-files" },
    { type: "ai", name: "AI" },
    { type: "plain_text", name: "AI_GATEWAY_ID", text: "oa-staging" },
    {
      type: "vectorize",
      name: "RECALL_INDEX",
      index_name: "oa-s-redline-recall",
    },
    {
      type: "vectorize",
      name: "LIBRARY_BENCH_INDEX",
      index_name: "oa-s-library-bench-bge-384",
    },
    { type: "assets", name: "ASSETS" },
    { type: "images", name: "IMAGES" },
    { type: "browser", name: "BROWSER" },
    { type: "send_email", name: "EMAIL" },
    ...staging.ratelimits.map(
      (b: { name: string; namespace_id: string; simple: object }) => ({
        ...b,
        type: "ratelimit",
        namespace_id: Number(b.namespace_id),
      }),
    ),
    ...staging.durable_objects.bindings.map(
      (b: { name: string; class_name: string }) => ({
        ...b,
        type: "durable_object_namespace",
      }),
    ),
  ];
  function read(
    mode: string,
    over: Record<string, string> = {},
    live: unknown[] = bindings,
    cfgContent?: string,
  ) {
    const sb = sandbox({
      curl: `
        [ "$#" = 4 ] && [ "$1 $2 $3" = "-sS -K -" ] || exit 9
        read -r line
        [ "$line" = 'header = "Authorization: Bearer ${token}"' ] || exit 9
        id=12345678-1111-2222-3333-444444444444
        case "$4" in
          */oa-s-redline-app/subdomain) printf '%s\\n200' "$SUBDOMAIN" ;;
          */oa-s-redline-app/settings) printf '%s\\n200' "$SETTINGS" ;;
          */deployments) printf '{"success":true,"result":{"deployments":[{"versions":[{"percentage":100,"version_id":"%s"}]}]}}\\n200' "$id" ;;
          */versions/"$id")
            tag="$DEPLOY_TAG"
            case "$4" in */"$STALE"/versions/*) tag=v0.556.0 ;; esac
            printf '{"success":true,"result":{"id":"%s","annotations":{"workers/tag":"%s"}}}\\n200' "$id" "$tag" ;;
          *) exit 8 ;;
        esac`,
    });
    for (const path of [
      script,
      config,
      "scripts/ci/hosted-cf.sh",
      "scripts/ci/worker-tag.sh",
    ])
      write(join(sb.dir, path), readFileSync(join(root, path), "utf8"));
    if (cfgContent !== undefined) write(join(sb.dir, config), cfgContent);
    write(
      join(sb.dir, "apps/server/src/version.gen.ts"),
      'export const VERSION = "0.911.0";',
    );
    write(
      join(sb.dir, ".github/hosted/staging.json"),
      JSON.stringify({ account_id: "f".repeat(32) }),
    );
    const r = sb.run(
      mode === "prod"
        ? ["bash", "scripts/ci/worker-tag.sh", "prod", "redline-app"]
        : ["bash", script, mode],
      {
        env: {
          DEPLOY_ENVIRONMENT: "hosted-staging-deploy",
          DEPLOY_TAG: "v0.911.0",
          CLOUDFLARE_ACCOUNT_ID: "f".repeat(32),
          CLOUDFLARE_API_TOKEN: token,
          SETTINGS: JSON.stringify({
            success: true,
            result: { bindings: live },
          }),
          SUBDOMAIN: JSON.stringify({
            success: true,
            result: { enabled: false, previews_enabled: false },
          }),
          STALE: "none",
          CF_RETRY_SLEEP: "0",
          ...over,
        },
      },
    );
    const log = sb.log();
    expect([...log, r.err, r.out].join("\n")).not.toContain(token);
    expect(
      log.every(
        (line) =>
          line.startsWith("curl -sS -K - https://api.cloudflare.com/") &&
          !line.includes("oa-p-"),
      ),
    ).toBe(true);
    return { ...r, log };
  }
  it("only requires the isolated release tag after rollover", () => {
    const stale = { STALE: "oa-s-redline-app" };
    expect(read("--before", stale).code).toBe(0);
    expect(read("--after", stale).code).toBe(1);
    expect(read("--after").code).toBe(0);
  });
  it.each([
    "scheduler",
    "provisioner",
    "provisioning",
    "dispatch",
    "shared-app",
  ])("rejects stale %s", (target) => {
    expect(read("--before", { STALE: `oa-s-${target}` }).code).toBe(1);
  });
  it.each([
    { enabled: true, previews_enabled: false },
    { enabled: false, previews_enabled: true },
    { enabled: false },
    { previews_enabled: false },
  ])("refuses a public or incomplete subdomain result %#", (result) => {
    const r = read("--after", {
      SUBDOMAIN: JSON.stringify({ success: true, result }),
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("subdomain");
  });
  it("refuses prod, another account and a stale build before any API reads", () => {
    for (const result of [
      read("prod"),
      read("--after", { DEPLOY_ENVIRONMENT: "hosted-prod-deploy" }),
      read("--before", { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32) }),
      read("--after", { DEPLOY_TAG: "v0.912.0" }),
    ]) {
      expect(result.code).not.toBe(0);
      expect(result.log).toEqual([]);
    }
  });
  const change = (name: string, extra: Record<string, unknown>) =>
    bindings.map((b) => (b.name === name ? { ...b, ...extra } : b));
  it("accepts the default environment only for the isolated staging service", () => {
    const live = change("TENANT_CONFIG", { environment: "production" });
    expect(read("--after", {}, live).code).toBe(0);
    for (const over of [
      { service: "oa-p-provisioner" },
      { entrypoint: "WorkspaceWakeConfig" },
    ]) {
      const wrong = change("TENANT_CONFIG", {
        environment: "production",
        ...over,
      });
      expect(read("--after", {}, wrong).code).toBe(1);
    }
  });
  it("allows pre-rollout omission of AI_GATEWAY_ID on --before and requires exact oa-staging on --after", () => {
    const withoutGateway = bindings.filter((b) => b.name !== "AI_GATEWAY_ID");
    expect(read("--before", {}, withoutGateway).code).toBe(0);
    expect(read("--before", {}, bindings).code).toBe(0);
    expect(read("--after", {}, withoutGateway).code).toBe(1);
    expect(read("--after", {}, bindings).code).toBe(0);
    for (const bad of [
      change("AI_GATEWAY_ID", { text: "oa-prod" }),
      change("AI_GATEWAY_ID", { text: "" }),
      bindings.map((b) =>
        b.name === "AI_GATEWAY_ID"
          ? { type: "plain_text", name: "AI_GATEWAY_ID" }
          : b,
      ),
      change("AI_GATEWAY_ID", { type: "secret_text" }),
      [
        ...bindings,
        { type: "plain_text", name: "EXTRA_VAR", text: "oa-staging" },
      ],
      [...bindings, { type: "secret_text", name: "EXTRA_SECRET" }],
    ]) {
      expect(read("--before", {}, bad).code).toBe(1);
      expect(read("--after", {}, bad).code).toBe(1);
    }
    const rawRedlineCfg = JSON.parse(readFileSync(join(root, config), "utf8"));
    for (const mutate of [
      (c: typeof rawRedlineCfg) => {
        delete c.env.staging.vars;
      },
      (c: typeof rawRedlineCfg) => {
        c.env.staging.vars = { AI_GATEWAY_ID: "oa-prod" };
      },
      (c: typeof rawRedlineCfg) => {
        c.env.staging.vars = { AI_GATEWAY_ID: "oa-staging", EXTRA: "1" };
      },
      (c: typeof rawRedlineCfg) => {
        c.vars = { AI_GATEWAY_ID: "oa-staging" };
      },
    ]) {
      const drifted = structuredClone(rawRedlineCfg);
      mutate(drifted);
      const serialized = JSON.stringify(drifted);
      expect(read("--before", {}, bindings, serialized).code).toBe(1);
      expect(read("--after", {}, bindings, serialized).code).toBe(1);
    }
  });
  it("allows pre-rollout omission of BROKER on --before and requires exact oa-s-auth-broker on --after", () => {
    const withoutBroker = bindings.filter((b) => b.name !== "BROKER");
    const withoutGatewayOrBroker = withoutBroker.filter(
      (b) => b.name !== "AI_GATEWAY_ID",
    );
    const withDefaultEnv = change("BROKER", { environment: "production" });
    expect(read("--before", {}, withoutBroker).code).toBe(0);
    expect(read("--before", {}, withoutGatewayOrBroker).code).toBe(0);
    expect(read("--before", {}, bindings).code).toBe(0);
    expect(read("--before", {}, withDefaultEnv).code).toBe(0);
    expect(read("--after", {}, withoutBroker).code).toBe(1);
    expect(read("--after", {}, withoutGatewayOrBroker).code).toBe(1);
    expect(read("--after", {}, bindings).code).toBe(0);
    expect(read("--after", {}, withDefaultEnv).code).toBe(0);
    for (const bad of [
      change("BROKER", { service: "oa-p-auth-broker" }),
      change("BROKER", { entrypoint: "BrokerGate" }),
      change("BROKER", { entrypoint: "" }),
      change("BROKER", { type: "plain_text" }),
      change("BROKER", { environment: "other" }),
      bindings.filter((b) => b.name !== "TENANT_CONFIG"),
      [
        ...bindings,
        { type: "service", name: "SHARED_APP", service: "oa-s-shared-app" },
      ],
    ]) {
      expect(read("--before", {}, bad).code).toBe(1);
      expect(read("--after", {}, bad).code).toBe(1);
    }
    const rawRedlineCfg = JSON.parse(readFileSync(join(root, config), "utf8"));
    for (const mutate of [
      (c: typeof rawRedlineCfg) => {
        c.env.staging.services = c.env.staging.services.filter(
          (s: { binding: string }) => s.binding !== "BROKER",
        );
      },
      (c: typeof rawRedlineCfg) => {
        c.env.staging.services.find(
          (s: { binding: string }) => s.binding === "BROKER",
        ).service = "oa-p-auth-broker";
      },
      (c: typeof rawRedlineCfg) => {
        c.env.staging.services.find(
          (s: { binding: string }) => s.binding === "BROKER",
        ).entrypoint = "BrokerGate";
      },
      (c: typeof rawRedlineCfg) => {
        c.env.staging.services.find(
          (s: { binding: string }) => s.binding === "BROKER",
        ).environment = "production";
      },
      (c: typeof rawRedlineCfg) => {
        c.services = [{ binding: "BROKER", service: "oa-s-auth-broker" }];
      },
    ]) {
      const drifted = structuredClone(rawRedlineCfg);
      mutate(drifted);
      const serialized = JSON.stringify(drifted);
      expect(read("--before", {}, bindings, serialized).code).toBe(1);
      expect(read("--after", {}, bindings, serialized).code).toBe(1);
    }
  });
  it.each(
    [
      ...[
        "d1",
        "kv_namespace",
        "dispatch_namespace",
        "secret_text",
        "plain_text",
      ].map((type) => [...bindings, { name: "OTHER", type }]),
      ...["assets", "images", "browser", "send_email", "ratelimit"].map(
        (type) => bindings.filter((b) => b.type !== type),
      ),
      change("ASSISTANT_AGENT", { dispatch_namespace: "oa-staging" }),
      change("WORKSPACE_DB", { environment: "other" }),
      change("FILES", { jurisdiction: "eu" }),
      change("TENANT_CONFIG", { environment: "other" }),
      change("RL_HOOKS", { namespace_id: "900105" }),
      change("RL_AUTH", { simple: { limit: 200, period: 60 } }),
      bindings.map((b) =>
        b.name === "TENANT_CONFIG"
          ? { ...b, entrypoint: "WorkspaceWakeConfig" }
          : b,
      ),
      bindings.map((b) =>
        b.name === "FILES" ? { ...b, bucket_name: "oa-s-shared-files" } : b,
      ),
      bindings.map((b) =>
        b.name === "RECALL_INDEX"
          ? { ...b, index_name: "oa-s-shared-recall" }
          : b,
      ),
      bindings.map((b) =>
        b.name === "LIBRARY_BENCH_INDEX"
          ? { ...b, index_name: "oa-s-shared-recall" }
          : b,
      ),
      bindings.map((b) =>
        b.name === "LIBRARY_BENCH_INDEX"
          ? { ...b, index_name: "oa-p-shared-recall" }
          : b,
      ),
      bindings.map((b) =>
        b.name === "LIBRARY_BENCH_INDEX"
          ? { ...b, index_name: "oa-s-redline-recall" }
          : b,
      ),
      bindings.filter((b) => b.name !== "LIBRARY_BENCH_INDEX"),
      bindings.map((b) =>
        b.name === "ASSISTANT_AGENT"
          ? { ...b, script_name: "oa-s-shared-app" }
          : b,
      ),
      bindings.filter((b) => b.name !== "AI"),
      bindings.filter((b) => b.name !== "ASSISTANT_AGENT"),
      [...bindings, bindings[0]],
      [
        ...bindings,
        { type: "r2_bucket", name: "OTHER", bucket_name: "oa-s-shared-files" },
      ],
    ].map((changed) => ({ changed })),
  )("rejects invalid isolated binding set %#", ({ changed }) => {
    const r = read("--before", {}, changed);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Check isolated staging Worker bindings");
  });
});
