import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox } from "../ci/stubs.ts";

const ACCT = "26ac346086d4405f7a976d48747a2a75";
const TOKEN = "cf-token-SHOULD-NEVER-APPEAR";
const TAG = "v0.621.0";
const GW_DB = "8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e";
const PDB = "6ca9103e-507e-4541-b3bb-2485e699512b";

const curl = `cfg="$(cat)"
case "$cfg" in *"Bearer $TOK_EXPECT"*) ;; *) echo '{"success":false,"errors":[{"code":10000}]}'; exit 0 ;; esac
m=GET; body=""
for ((i = 1; i <= $#; i++)); do
  case "\${!i}" in
    -X) j=$((i + 1)); m="\${!j}" ;;
    --data-binary) j=$((i + 1)); body="\${!j}" ;;
  esac
done
url="\${@: -1}"
path="\${url#https://api.cloudflare.com/client/v4}"
[ "$m" = GET ] || echo "WRITE $m $path $body" >> "$STUB_LOG"
case "$m $path" in
  GET*/d1/database\\?*)
    cat "$STATE/d1.json" ;;
  POST*/d1/database)
    if [ -f "$STATE/fail-create" ]; then
      echo '{"success":false,"errors":[{"code":1,"message":"boom"}]}'
    else
      name="$(jq -r '.name' <<< "$body")"
      echo "{\\"success\\":true,\\"result\\":{\\"uuid\\":\\"$GW_DB\\",\\"name\\":\\"$name\\"}}"
    fi ;;
  *) echo "UNEXPECTED $m $path" >> "$STUB_LOG"; echo '{"success":false}' ;;
esac`;

const setupTree = (opts: {
  d1List: unknown[];
  liveTag?: string;
  failCreate?: boolean;
}) => {
  const sb = sandbox({
    curl,
    pnpm: `echo "pnpm $*" >> "$STUB_LOG"`,
  });
  const tree = mkdtempSync(join(tmpdir(), "oa-gw-bootstrap-"));
  mkdirSync(join(tree, "scripts/ops"), { recursive: true });
  mkdirSync(join(tree, "scripts/ci"), { recursive: true });
  mkdirSync(join(tree, "apps/mcp-gateway"), { recursive: true });
  mkdirSync(join(tree, ".github/hosted"), { recursive: true });
  cpSync(
    join(root, "scripts/ops/bootstrap-mcp-gateway.sh"),
    join(tree, "scripts/ops/bootstrap-mcp-gateway.sh"),
  );
  cpSync(
    join(root, "scripts/ci/hosted-cf.sh"),
    join(tree, "scripts/ci/hosted-cf.sh"),
  );
  cpSync(
    join(root, "apps/mcp-gateway/migration-lock.json"),
    join(tree, "apps/mcp-gateway/migration-lock.json"),
  );
  const stub = (rel: string, body: string) => {
    const p = join(tree, rel);
    writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(p, 0o755);
  };
  stub(
    "scripts/ci/deploy-token-identity.sh",
    `echo "token-identity $*" >> "$STUB_LOG"`,
  );
  stub(
    "scripts/ci/hosted-resource-ids.sh",
    `echo "resource-ids $* TARGETS=$TARGETS" >> "$STUB_LOG"
cat >> "$GITHUB_ENV" <<EOF
PLATFORM_DB_ID=${PDB}
GATEWAY_DB_ID=${GW_DB}
BROKER_REGISTRY_ID=126a6ed45b8842ccb42b8c55a9467760
HOSTS_KV_ID=32737a5cd6224418bf14e15fa2732bab
DIRECTORY_REGISTRY_ID=55d5f7d77ef240e5a2255fe43f2c5170
EMAIL_ZONE_TAGS=eb90975c0a329d0c743fa4f33f917934
EOF`,
  );
  stub(
    "scripts/ops/deploy-hosted-platform.sh",
    `echo "deploy-hosted-platform $* SHARED=$SHARED_RUNTIME_STAGE GW_DB=$GATEWAY_DB_ID PDB=$PLATFORM_DB_ID LOCK=$MAIN_GATEWAY_MIGRATION_LOCK" >> "$STUB_LOG"`,
  );
  stub("scripts/ops/hosted-zones.sh", `echo "hosted-zones $*" >> "$STUB_LOG"`);
  stub(
    "scripts/ci/worker-tag.sh",
    `echo "worker-tag $*" >> "$STUB_LOG"\necho "${opts.liveTag ?? TAG}"`,
  );

  writeFileSync(
    join(sb.dir, "d1.json"),
    JSON.stringify({
      success: true,
      result: opts.d1List,
      result_info: { total_pages: 1 },
    }),
  );
  if (opts.failCreate) writeFileSync(join(sb.dir, "fail-create"), "");

  const run = (
    args: string[] = ["staging"],
    env: Record<string, string> = {},
  ) => {
    const r = sb.run(
      ["bash", join(tree, "scripts/ops/bootstrap-mcp-gateway.sh"), ...args],
      {
        env: {
          STATE: sb.dir,
          TOK_EXPECT: TOKEN,
          GW_DB,
          DEPLOY_ENVIRONMENT: "hosted-staging-deploy",
          DEPLOY_TAG: TAG,
          CLOUDFLARE_API_TOKEN: TOKEN,
          CLOUDFLARE_ACCOUNT_ID: ACCT,
          EMAIL_ZONE: "open-artifacts-staging.app",
          WELCOME_FROM: "welcome@mail.open-artifacts-staging.app",
          ...env,
        },
      },
    );
    const log = sb.log();
    expect([r.out, r.err, ...log].join("\n")).not.toContain(TOKEN);
    return { ...r, log, writes: log.filter((l) => l.startsWith("WRITE ")) };
  };
  return { run };
};

describe("bootstrap-mcp-gateway.sh", () => {
  it("creates oa-s-mcp-gateway D1 when absent, deploys mcp-gateway, applies staging zones, and verifies the tag", () => {
    const r = setupTree({
      d1List: [{ uuid: PDB, name: "oa-s-platform" }],
    }).run();
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([
      `WRITE POST /accounts/${ACCT}/d1/database {"name":"oa-s-mcp-gateway"}`,
    ]);
    expect(r.log).toContain(
      "token-identity staging " +
        r.log
          .find((l) => l.startsWith("token-identity "))
          ?.slice("token-identity staging ".length),
    );
    expect(r.log).toContain("pnpm --filter @oa/provision build");
    expect(r.log).toContain(
      "resource-ids staging TARGETS=platform-db,mcp-gateway",
    );
    expect(
      r.log.some((l) =>
        l.includes(
          `deploy-hosted-platform staging mcp-gateway SHARED=1 GW_DB=${GW_DB} PDB=${PDB}`,
        ),
      ),
    ).toBe(true);
    expect(r.log).toContain("hosted-zones staging apply");
    expect(r.log).toContain("worker-tag staging mcp-gateway");
    expect(r.out).toContain(`staging mcp-gateway bootstrapped on ${TAG}`);
  });

  it("is idempotent when oa-s-mcp-gateway D1 already exists (creates nothing)", () => {
    const r = setupTree({
      d1List: [
        { uuid: PDB, name: "oa-s-platform" },
        { uuid: GW_DB, name: "oa-s-mcp-gateway" },
      ],
    }).run();
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("D1 database oa-s-mcp-gateway already exists");
  });

  it("prod: creates oa-p-mcp-gateway D1 when absent, deploys mcp-gateway, applies prod zones, and verifies the tag", () => {
    const r = setupTree({
      d1List: [{ uuid: PDB, name: "oa-p-platform" }],
    }).run(["prod"], {
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      PROD_MCP_GATEWAY_DEPLOY: "on",
      EMAIL_ZONE: "open-artifacts.app",
      WELCOME_FROM: "welcome@mail.open-artifacts.app",
    });
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([
      `WRITE POST /accounts/${ACCT}/d1/database {"name":"oa-p-mcp-gateway"}`,
    ]);
    expect(r.log).toContain(
      "token-identity prod " +
        r.log
          .find((l) => l.startsWith("token-identity "))
          ?.slice("token-identity prod ".length),
    );
    expect(r.log).toContain("pnpm --filter @oa/provision build");
    expect(r.log).toContain(
      "resource-ids prod TARGETS=platform-db,mcp-gateway",
    );
    expect(
      r.log.some((l) =>
        l.includes(
          `deploy-hosted-platform prod mcp-gateway SHARED=1 GW_DB=${GW_DB} PDB=${PDB}`,
        ),
      ),
    ).toBe(true);
    expect(r.log).toContain("hosted-zones prod apply");
    expect(r.log).toContain("worker-tag prod mcp-gateway");
    expect(r.out).toContain(`prod mcp-gateway bootstrapped on ${TAG}`);
  });

  it("prod: is idempotent when oa-p-mcp-gateway D1 already exists (creates nothing)", () => {
    const r = setupTree({
      d1List: [
        { uuid: PDB, name: "oa-p-platform" },
        { uuid: GW_DB, name: "oa-p-mcp-gateway" },
      ],
    }).run(["prod"], {
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      PROD_MCP_GATEWAY_DEPLOY: "on",
      EMAIL_ZONE: "open-artifacts.app",
      WELCOME_FROM: "welcome@mail.open-artifacts.app",
    });
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("D1 database oa-p-mcp-gateway already exists");
  });

  it("refuses bad env arg, wrong DEPLOY_ENVIRONMENT, prod with PROD_MCP_GATEWAY_DEPLOY != on, duplicate D1 databases, and tag mismatch", () => {
    expect(setupTree({ d1List: [] }).run(["dev"]).code).toBe(2);
    expect(setupTree({ d1List: [] }).run([]).code).toBe(2);
    expect(
      setupTree({ d1List: [] }).run(["staging"], {
        DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      }).code,
    ).toBe(2);
    const prodWrongEnv = setupTree({ d1List: [] }).run(["prod"], {
      DEPLOY_ENVIRONMENT: "hosted-staging-deploy",
      PROD_MCP_GATEWAY_DEPLOY: "on",
    });
    expect(prodWrongEnv.code).toBe(2);
    expect(prodWrongEnv.writes).toEqual([]);

    for (const val of ["off", "", "ON", "true"]) {
      const prodOff = setupTree({ d1List: [] }).run(["prod"], {
        DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
        PROD_MCP_GATEWAY_DEPLOY: val,
      });
      expect(prodOff.code, val).toBe(1);
      expect(prodOff.err).toContain("mcp_gateway_deploy is off");
      expect(prodOff.writes).toEqual([]);
      expect(prodOff.log).toEqual([]);
    }

    const dup = setupTree({
      d1List: [
        { uuid: GW_DB, name: "oa-s-mcp-gateway" },
        { uuid: PDB, name: "oa-s-mcp-gateway" },
      ],
    }).run();
    expect(dup.code).toBe(1);
    expect(dup.err).toContain("2 found, want 0 or 1");
    expect(dup.writes).toEqual([]);

    const mismatch = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-s-mcp-gateway" }],
      liveTag: "v0.1.0",
    }).run();
    expect(mismatch.code).toBe(1);
    expect(mismatch.err).toContain(
      `oa-s-mcp-gateway runs 'v0.1.0', want ${TAG}`,
    );

    const prodMismatch = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      liveTag: "v0.1.0",
    }).run(["prod"], {
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      PROD_MCP_GATEWAY_DEPLOY: "on",
    });
    expect(prodMismatch.code).toBe(1);
    expect(prodMismatch.err).toContain(
      `oa-p-mcp-gateway runs 'v0.1.0', want ${TAG}`,
    );
  });
});
