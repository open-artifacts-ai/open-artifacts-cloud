import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox, write } from "../ci/stubs.ts";

const script = "scripts/ops/deploy-redline-app.sh";
const config = "apps/provisioner/shared/wrangler.redline.jsonc";
const stagingJson = ".github/hosted/staging.json";
const accountId = JSON.parse(readFileSync(join(root, stagingJson), "utf8"))
  .account_id as string;
const token = "fixture-local-token";
const coreBindings = [
  { name: "FILES", type: "r2_bucket", bucket_name: "oa-s-redline-files" },
  {
    name: "RECALL_INDEX",
    type: "vectorize",
    index_name: "oa-s-redline-recall",
  },
  {
    name: "TENANT_CONFIG",
    type: "service",
    service: "oa-s-provisioner",
    entrypoint: "RedlineWakeConfig",
  },
  {
    name: "WORKSPACE_DB",
    type: "durable_object_namespace",
    class_name: "WorkspaceDbDO",
  },
];
const parsedCfg = JSON.parse(readFileSync(join(root, config), "utf8"));
const fullBindings = [
  ...coreBindings,
  {
    name: "BROKER",
    type: "service",
    service: "oa-s-auth-broker",
  },
  {
    name: "LIBRARY_BENCH_INDEX",
    type: "vectorize",
    index_name: "oa-s-library-bench-bge-384",
  },
  { name: "AI", type: "ai" },
  { name: "AI_GATEWAY_ID", type: "plain_text", text: "oa-staging" },
  { name: "ASSETS", type: "assets" },
  { name: "BROWSER", type: "browser" },
  { name: "IMAGES", type: "images" },
  { name: "EMAIL", type: "send_email" },
  ...parsedCfg.env.staging.durable_objects.bindings
    .filter((b: { name: string }) => b.name !== "WORKSPACE_DB")
    .map((b: { name: string; class_name: string }) => ({
      name: b.name,
      type: "durable_object_namespace",
      class_name: b.class_name,
    })),
  ...parsedCfg.env.staging.ratelimits.map(
    (r: { name: string; namespace_id: string; simple: unknown }) => ({
      name: r.name,
      type: "ratelimit",
      namespace_id: r.namespace_id,
      simple: r.simple,
    }),
  ),
];
const ok = (result: unknown) => JSON.stringify({ success: true, result });
const cloneCfg = () => JSON.parse(readFileSync(join(root, config), "utf8"));

function run(
  mode: string,
  over: Record<string, string> = {},
  stage = "staging",
  cfg = readFileSync(join(root, config), "utf8"),
) {
  const sb = sandbox({
    pnpm: "exit 0",
    curl: `
      read -r line
      [ "$line" = 'header = "Authorization: Bearer ${token}"' ] || exit 9
      case "\${@: -1}" in
        */accounts/${accountId}/workers/scripts/oa-s-redline-app/settings) printf '%s\\n%s' "$SETTINGS" "$CODE" ;;
        */accounts/${accountId}/workers/scripts/oa-s-redline-app/subdomain) printf '%s\\n200' "$SUBDOMAIN" ;;
        *) exit 8 ;;
      esac`,
  });
  for (const path of [script, "scripts/ci/hosted-cf.sh", stagingJson])
    write(join(sb.dir, path), readFileSync(join(root, path), "utf8"));
  write(join(sb.dir, config), cfg);
  write(
    join(sb.dir, "apps/server/src/version.gen.ts"),
    'export const VERSION = "0.911.0";',
  );
  const r = sb.run(["bash", script, stage, mode], {
    env: {
      DEPLOY_ENVIRONMENT: "hosted-staging-deploy",
      DEPLOY_TAG: "v0.911.0",
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_API_TOKEN: token,
      CF_RETRY_SLEEP: "0",
      CODE: "200",
      SETTINGS: ok({ bindings: coreBindings }),
      SUBDOMAIN: ok({ enabled: false, previews_enabled: false }),
      ...over,
    },
  });
  const log = sb.log();
  expect([...log, r.out, r.err].join("\n")).not.toContain(token);
  return { ...r, log, deploys: log.filter((l) => l.startsWith("pnpm ")) };
}

describe("the isolated red-line Worker's release", () => {
  it("probes read-only, bundles without deploying, then deploys the exact tag (both bootstrap subset and full bindings)", () => {
    const preRolloutWithoutGateway = fullBindings.filter(
      (b) => b.name !== "AI_GATEWAY_ID",
    );
    const preRolloutWithoutBroker = fullBindings.filter(
      (b) => b.name !== "BROKER",
    );
    const preRolloutWithoutGatewayOrBroker = fullBindings.filter(
      (b) => b.name !== "AI_GATEWAY_ID" && b.name !== "BROKER",
    );
    for (const live of [
      coreBindings,
      preRolloutWithoutGateway,
      preRolloutWithoutBroker,
      preRolloutWithoutGatewayOrBroker,
      fullBindings,
      fullBindings.map((b) =>
        b.type === "service" ? { ...b, environment: "production" } : b,
      ),
    ]) {
      const probe = run("--probe", { SETTINGS: ok({ bindings: live }) });
      expect(probe.code, probe.err).toBe(0);
      expect(probe.deploys).toEqual([]);

      const release = run("--release", { SETTINGS: ok({ bindings: live }) });
      expect(release.code, release.err).toBe(0);
      expect(release.deploys).toHaveLength(1);
      expect(release.deploys[0]).toMatch(
        /wrangler deploy --env staging -c \S+wrangler\.redline\.jsonc --tag v0\.911\.0$/,
      );
      expect(release.log.at(-1)).toBe(release.deploys[0]);
    }

    const prepare = run("--prepare");
    expect(prepare.code, prepare.err).toBe(0);
    expect(prepare.log).toHaveLength(1);
    expect(prepare.deploys[0]).toMatch(
      /wrangler deploy --env staging -c \S+wrangler\.redline\.jsonc --dry-run$/,
    );
  });

  it("never creates the Worker: a missing one refuses the release", () => {
    for (const mode of ["--probe", "--release"]) {
      const r = run(mode, {
        CODE: "404",
        SETTINGS: '{"success":false,"errors":[{"code":10007}]}',
      });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("oa-s-redline-app settings failed");
      expect(r.deploys).toEqual([]);
    }
  });

  it.each([
    ["FILES shared bucket", "FILES", { bucket_name: "oa-s-shared-files" }],
    ["FILES wrong type", "FILES", { type: "kv_namespace" }],
    ["FILES jurisdiction", "FILES", { jurisdiction: "eu" }],
    [
      "RECALL_INDEX shared index",
      "RECALL_INDEX",
      { index_name: "oa-s-shared-recall" },
    ],
    ["RECALL_INDEX wrong type", "RECALL_INDEX", { type: "r2_bucket" }],
    [
      "TENANT_CONFIG wrong entrypoint",
      "TENANT_CONFIG",
      { entrypoint: "WorkspaceWakeConfig" },
    ],
    [
      "TENANT_CONFIG wrong service",
      "TENANT_CONFIG",
      { service: "oa-p-provisioner" },
    ],
    [
      "TENANT_CONFIG qualified environment",
      "TENANT_CONFIG",
      { environment: "prod" },
    ],
    ["TENANT_CONFIG wrong type", "TENANT_CONFIG", { type: "kv_namespace" }],
    [
      "WORKSPACE_DB remote script",
      "WORKSPACE_DB",
      { script_name: "oa-s-shared-app" },
    ],
    [
      "WORKSPACE_DB dispatch-qualified",
      "WORKSPACE_DB",
      { dispatch_namespace: "oa-staging" },
    ],
    [
      "WORKSPACE_DB environment-qualified",
      "WORKSPACE_DB",
      { environment: "staging" },
    ],
    ["WORKSPACE_DB wrong class", "WORKSPACE_DB", { class_name: "OtherDO" }],
  ])(
    "refuses to deploy over drifted live binding (%s) with zero deploy calls",
    (_label, name, over) => {
      const live = coreBindings.map((b) =>
        b.name === name ? { ...b, ...over } : b,
      );
      for (const list of [live, [...coreBindings, { ...live[0], name }]]) {
        const r = run("--release", { SETTINGS: ok({ bindings: list }) });
        expect(r.code).not.toBe(0);
        expect(r.err).toContain("wrong bindings");
        expect(r.deploys).toEqual([]);
      }
    },
  );

  it.each([
    ["extra KV", { name: "HOSTS", type: "kv_namespace", namespace_id: "x" }],
    ["extra D1", { name: "PLATFORM_DB", type: "d1", id: "x" }],
    [
      "extra dispatch namespace",
      {
        name: "DISPATCHER",
        type: "dispatch_namespace",
        namespace: "oa-staging",
      },
    ],
    ["extra secret", { name: "SECRET_KEY", type: "secret_text" }],
    ["extra plain_text var", { name: "OA_ENV", type: "plain_text", text: "x" }],
    [
      "AI_GATEWAY_ID points at prod",
      { name: "AI_GATEWAY_ID", type: "plain_text", text: "oa-prod" },
    ],
    [
      "AI_GATEWAY_ID empty text",
      { name: "AI_GATEWAY_ID", type: "plain_text", text: "" },
    ],
    [
      "AI_GATEWAY_ID missing text",
      { name: "AI_GATEWAY_ID", type: "plain_text" },
    ],
    [
      "AI_GATEWAY_ID as secret_text",
      { name: "AI_GATEWAY_ID", type: "secret_text" },
    ],
    [
      "extra R2 bucket",
      {
        name: "OTHER_FILES",
        type: "r2_bucket",
        bucket_name: "oa-s-shared-files",
      },
    ],
    [
      "extra Vectorize index",
      {
        name: "OTHER_RECALL",
        type: "vectorize",
        index_name: "oa-s-shared-recall",
      },
    ],
    [
      "LIBRARY_BENCH_INDEX points at shared recall",
      {
        name: "LIBRARY_BENCH_INDEX",
        type: "vectorize",
        index_name: "oa-s-shared-recall",
      },
    ],
    [
      "LIBRARY_BENCH_INDEX points at prod recall",
      {
        name: "LIBRARY_BENCH_INDEX",
        type: "vectorize",
        index_name: "oa-p-shared-recall",
      },
    ],
    [
      "LIBRARY_BENCH_INDEX points at redline recall",
      {
        name: "LIBRARY_BENCH_INDEX",
        type: "vectorize",
        index_name: "oa-s-redline-recall",
      },
    ],
    [
      "LIBRARY_BENCH_INDEX wrong type",
      {
        name: "LIBRARY_BENCH_INDEX",
        type: "r2_bucket",
        bucket_name: "oa-s-redline-files",
      },
    ],
    [
      "foreign service",
      { name: "SHARED_APP", type: "service", service: "oa-s-shared-app" },
    ],
    [
      "BROKER points at prod auth-broker",
      { name: "BROKER", type: "service", service: "oa-p-auth-broker" },
    ],
    [
      "BROKER has unexpected entrypoint",
      {
        name: "BROKER",
        type: "service",
        service: "oa-s-auth-broker",
        entrypoint: "BrokerGate",
      },
    ],
    [
      "BROKER has empty entrypoint",
      {
        name: "BROKER",
        type: "service",
        service: "oa-s-auth-broker",
        entrypoint: "",
      },
    ],
    [
      "BROKER has non-default environment",
      {
        name: "BROKER",
        type: "service",
        service: "oa-s-auth-broker",
        environment: "prod",
      },
    ],
    [
      "BROKER wrong type",
      { name: "BROKER", type: "plain_text", text: "oa-s-auth-broker" },
    ],
    [
      "wrong ratelimit namespace",
      { name: "RL_ANON", type: "ratelimit", namespace_id: "900101" },
    ],
  ])(
    "rejects any extra or forbidden live binding (%s) before deploy",
    (_label, extra) => {
      for (const mode of ["--probe", "--release"]) {
        const r = run(mode, {
          SETTINGS: ok({ bindings: [...coreBindings, extra] }),
        });
        expect(r.code).not.toBe(0);
        expect(r.err).toContain("wrong bindings");
        expect(r.deploys).toEqual([]);
      }
    },
  );

  it.each([
    [
      "FILES points at shared storage",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.r2_buckets[0].bucket_name = "oa-s-shared-files";
      },
    ],
    [
      "RECALL_INDEX points at shared recall",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.vectorize[0].index_name = "oa-s-shared-recall";
      },
    ],
    [
      "LIBRARY_BENCH_INDEX missing",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.vectorize = c.env.staging.vectorize.filter(
          (v: { binding: string }) => v.binding !== "LIBRARY_BENCH_INDEX",
        );
      },
    ],
    [
      "LIBRARY_BENCH_INDEX points at shared recall",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.vectorize[1].index_name = "oa-s-shared-recall";
      },
    ],
    [
      "LIBRARY_BENCH_INDEX points at prod recall",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.vectorize[1].index_name = "oa-p-shared-recall";
      },
    ],
    [
      "TENANT_CONFIG service has environment",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.services[0].environment = "production";
      },
    ],
    [
      "BROKER service missing",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.services = c.env.staging.services.filter(
          (s: { binding: string }) => s.binding !== "BROKER",
        );
      },
    ],
    [
      "BROKER points at prod auth-broker",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.services.find(
          (s: { binding: string }) => s.binding === "BROKER",
        ).service = "oa-p-auth-broker";
      },
    ],
    [
      "BROKER has entrypoint",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.services.find(
          (s: { binding: string }) => s.binding === "BROKER",
        ).entrypoint = "BrokerGate";
      },
    ],
    [
      "BROKER has environment",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.services.find(
          (s: { binding: string }) => s.binding === "BROKER",
        ).environment = "production";
      },
    ],
    [
      "extra staging service",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.services.push({
          binding: "SHARED_APP",
          service: "oa-s-shared-app",
        });
      },
    ],
    [
      "top-level services present",
      (c: ReturnType<typeof cloneCfg>) => {
        c.services = [{ binding: "BROKER", service: "oa-s-auth-broker" }];
      },
    ],
    [
      "top-level workers_dev true",
      (c: ReturnType<typeof cloneCfg>) => {
        c.workers_dev = true;
      },
    ],
    [
      "env.staging workers_dev true",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.workers_dev = true;
      },
    ],
    [
      "env.staging preview_urls true",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.preview_urls = true;
      },
    ],
    [
      "routes set on staging",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.routes = [{ pattern: "example.test/*" }];
      },
    ],
    [
      "route set at top level",
      (c: ReturnType<typeof cloneCfg>) => {
        c.route = "example.test/*";
      },
    ],
    [
      "test hooks disabled",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.define.__OA_TEST_HOOKS_ALLOWED__ = "false";
      },
    ],
    [
      "remote DO script_name",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.durable_objects.bindings[0].script_name =
          "oa-s-shared-app";
      },
    ],
    [
      "dispatch-qualified DO",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.durable_objects.bindings[0].dispatch_namespace =
          "oa-staging";
      },
    ],
    [
      "wrong ratelimit namespace",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.ratelimits[0].namespace_id = "900101";
      },
    ],
    [
      "local kv_namespaces present",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.kv_namespaces = [{ binding: "HOSTS", id: "abc" }];
      },
    ],
    [
      "local d1_databases present",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.d1_databases = [{ binding: "DB", database_id: "abc" }];
      },
    ],
    [
      "local dispatch_namespaces present",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.dispatch_namespaces = [
          { binding: "DISPATCHER", namespace: "oa-staging" },
        ];
      },
    ],
    [
      "AI_GATEWAY_ID missing (vars deleted)",
      (c: ReturnType<typeof cloneCfg>) => {
        delete c.env.staging.vars;
      },
    ],
    [
      "AI_GATEWAY_ID missing (empty vars)",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.vars = {};
      },
    ],
    [
      "AI_GATEWAY_ID points at prod",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.vars.AI_GATEWAY_ID = "oa-prod";
      },
    ],
    [
      "extra staging var",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.staging.vars.EXTRA_VAR = "1";
      },
    ],
    [
      "top-level vars present",
      (c: ReturnType<typeof cloneCfg>) => {
        c.vars = { AI_GATEWAY_ID: "oa-staging" };
      },
    ],
    [
      "prod env block present",
      (c: ReturnType<typeof cloneCfg>) => {
        c.env.prod = c.env.staging;
      },
    ],
  ])(
    "refuses drifted local wrangler.redline.jsonc (%s) before any Cloudflare call or deploy",
    (_label, mutate) => {
      const c = cloneCfg();
      mutate(c);
      for (const mode of ["--probe", "--prepare", "--release"]) {
        const r = run(mode, {}, "staging", JSON.stringify(c));
        expect(r.code).not.toBe(0);
        expect(r.err).toContain("Invalid isolated Worker config");
        expect(r.log).toEqual([]);
        expect(r.deploys).toEqual([]);
      }
    },
  );

  it.each([
    { enabled: true, previews_enabled: false },
    { enabled: false, previews_enabled: true },
    {},
  ])("refuses a public or unreadable URL state %j", (state) => {
    const r = run("--release", { SUBDOMAIN: ok(state) });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("no public URL");
    expect(r.deploys).toEqual([]);
  });

  it("pins CLOUDFLARE_ACCOUNT_ID to .github/hosted/staging.json before any Cloudflare call or deploy", () => {
    for (const mode of ["--probe", "--release"]) {
      const r = run(mode, { CLOUDFLARE_ACCOUNT_ID: "0".repeat(32) });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("Unexpected staging account");
      expect(r.log).toEqual([]);
      expect(r.deploys).toEqual([]);
    }
  });

  it("refuses live bindings that drop TENANT_CONFIG even when BROKER is present", () => {
    const onlyBroker = [
      ...coreBindings.filter((b) => b.name !== "TENANT_CONFIG"),
      {
        name: "BROKER",
        type: "service",
        service: "oa-s-auth-broker",
      },
    ];
    for (const mode of ["--probe", "--release"]) {
      const r = run(mode, { SETTINGS: ok({ bindings: onlyBroker }) });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("wrong bindings");
      expect(r.deploys).toEqual([]);
    }
  });

  it("refuses live bindings that drop RECALL_INDEX even when LIBRARY_BENCH_INDEX is present", () => {
    const onlyBench = [
      ...coreBindings.filter((b) => b.name !== "RECALL_INDEX"),
      {
        name: "LIBRARY_BENCH_INDEX",
        type: "vectorize",
        index_name: "oa-s-library-bench-bge-384",
      },
    ];
    const r = run("--release", { SETTINGS: ok({ bindings: onlyBench }) });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("wrong bindings");
    expect(r.deploys).toEqual([]);
  });

  it("refuses prod, another environment, a bad tag, a stale build and a missing account before any call", () => {
    for (const r of [
      run("--release", {}, "prod"),
      run("--bootstrap"),
      run("--release", { DEPLOY_ENVIRONMENT: "hosted-prod-deploy" }),
      run("--release", { DEPLOY_TAG: "main" }),
      run("--prepare", { DEPLOY_TAG: "v0.912.0" }),
      run("--release", { CLOUDFLARE_ACCOUNT_ID: "" }),
    ]) {
      expect(r.code).not.toBe(0);
      expect(r.log).toEqual([]);
    }
    expect(run("--release", { DEPLOY_TAG: "v0.912.0" }).deploys).toEqual([]);
  });
});
