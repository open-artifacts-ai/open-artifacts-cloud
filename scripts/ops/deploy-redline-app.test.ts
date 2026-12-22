import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox, write } from "../ci/stubs.ts";

const script = "scripts/ops/deploy-redline-app.sh";
const config = "apps/provisioner/shared/wrangler.redline.jsonc";
const token = "fixture-local-token";
const bindings = [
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
const ok = (result: unknown) => JSON.stringify({ success: true, result });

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
        */accounts/${"f".repeat(32)}/workers/scripts/oa-s-redline-app/settings) printf '%s\\n%s' "$SETTINGS" "$CODE" ;;
        */accounts/${"f".repeat(32)}/workers/scripts/oa-s-redline-app/subdomain) printf '%s\\n200' "$SUBDOMAIN" ;;
        *) exit 8 ;;
      esac`,
  });
  for (const path of [script, "scripts/ci/hosted-cf.sh"])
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
      CLOUDFLARE_ACCOUNT_ID: "f".repeat(32),
      CLOUDFLARE_API_TOKEN: token,
      CF_RETRY_SLEEP: "0",
      CODE: "200",
      SETTINGS: ok({ bindings }),
      SUBDOMAIN: ok({ enabled: false, previews_enabled: false }),
      ...over,
    },
  });
  const log = sb.log();
  expect([...log, r.out, r.err].join("\n")).not.toContain(token);
  return { ...r, log, deploys: log.filter((l) => l.startsWith("pnpm ")) };
}

describe("the isolated red-line Worker's release", () => {
  it("probes read-only, bundles without deploying, then deploys the exact tag", () => {
    const probe = run("--probe");
    expect(probe.code, probe.err).toBe(0);
    expect(probe.deploys).toEqual([]);

    const prepare = run("--prepare");
    expect(prepare.code, prepare.err).toBe(0);
    expect(prepare.log).toHaveLength(1);
    expect(prepare.deploys[0]).toMatch(
      /wrangler deploy --env staging -c \S+wrangler\.redline\.jsonc --dry-run$/,
    );

    const release = run("--release");
    expect(release.code, release.err).toBe(0);
    expect(release.deploys).toHaveLength(1);
    expect(release.deploys[0]).toMatch(
      /wrangler deploy --env staging -c \S+wrangler\.redline\.jsonc --tag v0\.911\.0$/,
    );
    expect(release.log.at(-1)).toBe(release.deploys[0]);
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
    ["FILES", { bucket_name: "oa-s-shared-files" }],
    ["RECALL_INDEX", { index_name: "oa-s-shared-recall" }],
    ["TENANT_CONFIG", { entrypoint: "WorkspaceWakeConfig" }],
    ["TENANT_CONFIG", { service: "oa-p-provisioner" }],
    ["WORKSPACE_DB", { script_name: "oa-s-shared-app" }],
  ])("refuses to deploy over shared storage or config: %s %j", (name, over) => {
    const live = bindings.map((b) => (b.name === name ? { ...b, ...over } : b));
    for (const list of [live, [...bindings, { ...live[0], name }]]) {
      const r = run("--release", { SETTINGS: ok({ bindings: list }) });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("wrong bindings");
      expect(r.deploys).toEqual([]);
    }
  });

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

  it("refuses prod, a prod config, another environment, a bad tag, a stale build and a missing account before any call", () => {
    const prod = JSON.parse(readFileSync(join(root, config), "utf8"));
    prod.env.prod = prod.env.staging;
    for (const r of [
      run("--release", {}, "prod"),
      run("--bootstrap"),
      run("--release", {}, "staging", JSON.stringify(prod)),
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
