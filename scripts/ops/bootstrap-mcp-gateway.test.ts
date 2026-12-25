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
const TAG = "v0.648.0";
const GW_DB = "8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e";
const PDB = "6ca9103e-507e-4541-b3bb-2485e699512b";
const VER_ID = "11111111-2222-4333-8444-555555555555";
const VER_ID_2 = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const APPZ = "a".repeat(32);
const PAGEZ = "b".repeat(32);

// Integrated test harness: runs the REAL bootstrap-mcp-gateway.sh, REAL
// worker-tag.sh, REAL hosted-cf.sh, and REAL hosted-zones.sh against a stubbed
// Cloudflare HTTP API (`curl`).
const curl = `cfg="$(cat)"
case "$cfg" in *"Bearer $TOK_EXPECT"*) ;; *) echo '{"success":false,"errors":[{"code":10000}]}'; exit 0 ;; esac
has_wo=0
case "$cfg" in *write-out*) has_wo=1 ;; esac
emit() {
  if [ "$has_wo" -eq 1 ]; then
    printf '%s\n%s\n' "$1" "\${2:-200}"
  else
    printf '%s' "$1"
  fi
}
m=GET; body=""
for ((i = 1; i <= $#; i++)); do
  case "\${!i}" in
    -X) j=$((i + 1)); m="\${!j}" ;;
    -d|--data-binary) j=$((i + 1)); body="\${!j}" ;;
  esac
done
url="\${@: -1}"
path="\${url#https://api.cloudflare.com/client/v4}"
echo "CALL $m $path" >> "$STUB_LOG"
[ "$m" = GET ] || echo "WRITE $m $path $body" >> "$STUB_LOG"
case "$m $path" in
  GET*/d1/database\\?*)
    emit "$(cat "$STATE/d1.json")" 200 ;;
  POST*/d1/database)
    if [ -f "$STATE/fail-create" ]; then
      emit '{"success":false,"errors":[{"code":1,"message":"boom"}]}' 400
    else
      name="$(jq -r '.name' <<< "$body")"
      emit "{\\"success\\":true,\\"result\\":{\\"uuid\\":\\"$GW_DB\\",\\"name\\":\\"$name\\"}}" 200
    fi ;;
  GET*/workers/scripts/*/deployments)
    if [ -f "$STATE/fail-deployments" ]; then
      emit '{"success":false,"errors":[{"code":10001,"message":"deployments boom"}]}' 500
    else
      emit "$(cat "$STATE/deployments.json")" 200
    fi ;;
  GET*/workers/scripts/*/versions/*)
    if [ -f "$STATE/fail-version" ]; then
      emit '{"success":false,"errors":[{"code":10001,"message":"version boom"}]}' 500
    else
      emit "$(cat "$STATE/version.json")" 200
    fi ;;
  GET*/workers/scripts/*/settings)
    w="\${path#*/workers/scripts/}"; w="\${w%%/*}"
    if [ -f "$STATE/settings-10007-$w" ]; then
      emit '{"success":false,"errors":[{"code":10007,"message":"workers.api.error.script_not_found"}]}' 404
    elif [ -f "$STATE/settings-err-$w" ]; then
      emit '{"success":false,"errors":[{"code":10001,"message":"boom"}]}' 500
    elif grep -qx "$w" "$STATE/workers" 2>/dev/null; then
      emit '{"success":true,"result":{}}' 200
    else
      emit '{"success":false,"errors":[{"code":10007,"message":"not found"}]}' 404
    fi ;;
  GET*/user/tokens/verify)
    emit '{"success":true,"result":{"status":"active"}}' 200 ;;
  "GET /zones?name="*)
    q="\${path#*name=}"; n="\${q%%&*}"
    case "$q" in *"&account.id=$STUB_ACCT") ;; *) emit '{"success":false}' 400; exit 0 ;; esac
    case "$n" in *.page) id="$PAGEZ" ;; *) id="$APPZ" ;; esac
    emit "{\\"success\\":true,\\"result\\":[{\\"id\\":\\"$id\\",\\"name\\":\\"$n\\",\\"account\\":{\\"id\\":\\"$STUB_ACCT\\"}}]}" 200 ;;
  GET*/zones/*/workers/routes)
    z="\${path#/zones/}"; z="\${z%%/*}"
    emit "{\\"success\\":true,\\"result\\":$(cat "$STATE/routes-$z.json" 2>/dev/null || echo '[]')}" 200 ;;
  POST*/zones/*/workers/routes)
    z="\${path#/zones/}"; z="\${z%%/*}"
    f="$STATE/routes-$z.json"
    if [ ! -f "$STATE/drop-route-write" ]; then
      [ -f "$f" ] || echo '[]' > "$f"
      if [ -f "$STATE/wrong-route-readback" ]; then
        wrong="$(cat "$STATE/wrong-route-readback")"
        jq -c --argjson r "$body" --arg s "$wrong" '. + [$r + {script: $s}]' "$f" > "$f.new" && mv "$f.new" "$f"
      elif [ -f "$STATE/readback-inject-route.json" ]; then
        extra="$(cat "$STATE/readback-inject-route.json")"
        jq -c --argjson r "$body" --argjson extra "$extra" '. + [$r, $extra]' "$f" > "$f.new" && mv "$f.new" "$f"
      else
        jq -c --argjson r "$body" '. + [$r]' "$f" > "$f.new" && mv "$f.new" "$f"
      fi
    fi
    emit '{"success":true,"result":{}}' 200 ;;
  GET*/zones/*/settings/*)
    z="\${path#/zones/}"; z="\${z%%/*}"; k="\${path##*/}"
    emit "{\\"success\\":true,\\"result\\":{\\"value\\":$(cat "$STATE/setting-$z-$k.json" 2>/dev/null || echo '"1.0"')}}" 200 ;;
  PATCH*/zones/*/settings/*)
    emit '{"success":true,"result":{"value":"1.2"}}' 200 ;;
  GET*/zones/*/dns_records*)
    z="\${path#/zones/}"; z="\${z%%/*}"
    emit "{\\"success\\":true,\\"result\\":$(cat "$STATE/dns-$z.json" 2>/dev/null || echo '[]')}" 200 ;;
  POST*/zones/*/dns_records)
    emit '{"success":true,"result":{}}' 200 ;;
  *) echo "UNEXPECTED $m $path" >> "$STUB_LOG"; emit '{"success":false}' 404 ;;
esac`;

type SetupOpts = {
  d1List: unknown[];
  workers?: string[];
  routesApp?: Array<{ pattern: string; script: string | null }>;
  routesPage?: Array<{ pattern: string; script: string | null }>;
  liveTag?: string;
  splitDeployment?: boolean;
  failDeployments?: boolean;
  failVersion?: boolean;
  failCreate?: boolean;
  settings10007?: string[];
  dropRouteWrite?: boolean;
  wrongRouteReadback?: string;
  readbackInjectRoute?: { pattern: string; script: string | null };
  extraFiles?: Record<string, string>;
};

const setupTree = (opts: SetupOpts) => {
  const sb = sandbox({
    curl,
    pnpm: `echo "pnpm $*" >> "$STUB_LOG"`,
  });
  const tree = mkdtempSync(join(tmpdir(), "oa-gw-bootstrap-"));
  mkdirSync(join(tree, "scripts/ops"), { recursive: true });
  mkdirSync(join(tree, "scripts/ci"), { recursive: true });
  mkdirSync(join(tree, "apps/mcp-gateway"), { recursive: true });
  mkdirSync(join(tree, ".github/hosted"), { recursive: true });

  // Real scripts under test (never stub hosted-zones.sh or worker-tag.sh).
  cpSync(
    join(root, "scripts/ops/bootstrap-mcp-gateway.sh"),
    join(tree, "scripts/ops/bootstrap-mcp-gateway.sh"),
  );
  cpSync(
    join(root, "scripts/ops/hosted-zones.sh"),
    join(tree, "scripts/ops/hosted-zones.sh"),
  );
  cpSync(
    join(root, "scripts/ci/worker-tag.sh"),
    join(tree, "scripts/ci/worker-tag.sh"),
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

  writeFileSync(
    join(sb.dir, "d1.json"),
    JSON.stringify({
      success: true,
      result: opts.d1List,
      result_info: { total_pages: 1 },
    }),
  );
  writeFileSync(
    join(sb.dir, "workers"),
    `${(opts.workers ?? ["oa-s-mcp-gateway", "oa-p-mcp-gateway"]).join("\n")}\n`,
  );
  writeFileSync(
    join(sb.dir, `routes-${APPZ}.json`),
    JSON.stringify(opts.routesApp ?? []),
  );
  writeFileSync(
    join(sb.dir, `routes-${PAGEZ}.json`),
    JSON.stringify(opts.routesPage ?? []),
  );
  writeFileSync(
    join(sb.dir, "deployments.json"),
    JSON.stringify({
      success: true,
      result: {
        deployments: [
          {
            created_on: "2026-12-25T00:00:00Z",
            versions: opts.splitDeployment
              ? [
                  { version_id: VER_ID, percentage: 50 },
                  { version_id: VER_ID_2, percentage: 50 },
                ]
              : [{ version_id: VER_ID, percentage: 100 }],
          },
        ],
      },
    }),
  );
  writeFileSync(
    join(sb.dir, "version.json"),
    JSON.stringify({
      success: true,
      result: {
        id: VER_ID,
        annotations: { "workers/tag": opts.liveTag ?? TAG },
      },
    }),
  );
  if (opts.failCreate) writeFileSync(join(sb.dir, "fail-create"), "");
  if (opts.failDeployments) writeFileSync(join(sb.dir, "fail-deployments"), "");
  if (opts.failVersion) writeFileSync(join(sb.dir, "fail-version"), "");
  if (opts.dropRouteWrite) writeFileSync(join(sb.dir, "drop-route-write"), "");
  if (opts.wrongRouteReadback) {
    writeFileSync(
      join(sb.dir, "wrong-route-readback"),
      opts.wrongRouteReadback,
    );
  }
  if (opts.readbackInjectRoute) {
    writeFileSync(
      join(sb.dir, "readback-inject-route.json"),
      JSON.stringify(opts.readbackInjectRoute),
    );
  }
  for (const w of opts.settings10007 ?? []) {
    writeFileSync(join(sb.dir, `settings-10007-${w}`), "");
  }
  for (const [k, v] of Object.entries(opts.extraFiles ?? {})) {
    writeFileSync(join(sb.dir, k), v);
  }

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
          STUB_ACCT: ACCT,
          APPZ,
          PAGEZ,
          GW_DB,
          CF_RETRY_SLEEP: "0",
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
    return {
      ...r,
      log,
      calls: log.filter((l) => l.startsWith("CALL ")),
      writes: log.filter((l) => l.startsWith("WRITE ")),
    };
  };
  return { run };
};

const PROD_ENV = {
  DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
  PROD_MCP_GATEWAY_DEPLOY: "on",
  EMAIL_ZONE: "open-artifacts.app",
  WELCOME_FROM: "welcome@mail.open-artifacts.app",
};

describe("bootstrap-mcp-gateway.sh (integrated with real hosted-zones.sh and worker-tag.sh)", () => {
  it("staging clean control: creates D1, deploys, verifies 100% serving tag BEFORE route write, writes only mcp route, reads back positively", () => {
    const r = setupTree({
      d1List: [{ uuid: PDB, name: "oa-s-platform" }],
      workers: ["oa-s-mcp-gateway"],
    }).run();
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([
      `WRITE POST /accounts/${ACCT}/d1/database {"name":"oa-s-mcp-gateway"}`,
      `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"mcp.open-artifacts-staging.app/*","script":"oa-s-mcp-gateway"}`,
    ]);
    const tagCheckIdx = r.log.findIndex((l) =>
      l.includes("/workers/scripts/oa-s-mcp-gateway/versions/"),
    );
    const routeCallIdx = r.log.findIndex((l) =>
      l.includes(`/zones/${APPZ}/workers/routes`),
    );
    expect(tagCheckIdx).toBeGreaterThan(-1);
    expect(routeCallIdx).toBeGreaterThan(tagCheckIdx);
    expect(
      r.log.some((l) =>
        l.includes(
          `deploy-hosted-platform staging mcp-gateway SHARED=1 GW_DB=${GW_DB} PDB=${PDB}`,
        ),
      ),
    ).toBe(true);
    expect(r.out).toContain(`staging mcp-gateway bootstrapped on ${TAG}`);
  });

  it("prod clean control: creates D1, deploys, verifies 100% serving tag BEFORE any route call, writes only mcp.open-artifacts.app/*, reads back positively", () => {
    const r = setupTree({
      d1List: [{ uuid: PDB, name: "oa-p-platform" }],
      workers: ["oa-p-mcp-gateway"],
    }).run(["prod"], PROD_ENV);
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([
      `WRITE POST /accounts/${ACCT}/d1/database {"name":"oa-p-mcp-gateway"}`,
      `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"mcp.open-artifacts.app/*","script":"oa-p-mcp-gateway"}`,
    ]);
    const deployIdx = r.log.findIndex((l) =>
      l.startsWith("deploy-hosted-platform prod mcp-gateway"),
    );
    const deploymentsCheckIdx = r.log.indexOf(
      `CALL GET /accounts/${ACCT}/workers/scripts/oa-p-mcp-gateway/deployments`,
    );
    const versionCheckIdx = r.log.indexOf(
      `CALL GET /accounts/${ACCT}/workers/scripts/oa-p-mcp-gateway/versions/${VER_ID}`,
    );
    const firstZoneCallIdx = r.log.findIndex((l) => l.includes("/zones"));
    const routeWriteIdx = r.log.findIndex((l) =>
      l.startsWith(`WRITE POST /zones/${APPZ}/workers/routes`),
    );
    const routeReadbackIdx = r.log.lastIndexOf(
      `CALL GET /zones/${APPZ}/workers/routes`,
    );
    expect(deployIdx).toBeGreaterThan(-1);
    expect(deploymentsCheckIdx).toBeGreaterThan(deployIdx);
    expect(versionCheckIdx).toBeGreaterThan(deploymentsCheckIdx);
    expect(firstZoneCallIdx).toBeGreaterThan(versionCheckIdx);
    expect(routeWriteIdx).toBeGreaterThan(firstZoneCallIdx);
    expect(routeReadbackIdx).toBeGreaterThan(routeWriteIdx);
    expect(r.out).toContain(`prod mcp-gateway bootstrapped on ${TAG}`);
  });

  it("prod & staging serving tag mismatch, split deployment, and tag read failure: exits non-zero with ZERO route/zone writes", () => {
    const prodMismatch = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      liveTag: "v0.1.0",
    }).run(["prod"], PROD_ENV);
    expect(prodMismatch.code).toBe(1);
    expect(prodMismatch.err).toContain(
      `oa-p-mcp-gateway runs 'v0.1.0', want ${TAG}`,
    );
    expect(prodMismatch.writes).toEqual([]);
    expect(prodMismatch.calls.some((c) => c.includes("/zones"))).toBe(false);
    expect(prodMismatch.out).not.toContain("bootstrapped");

    const stgMismatch = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-s-mcp-gateway" }],
      workers: ["oa-s-mcp-gateway"],
      liveTag: "v0.1.0",
    }).run();
    expect(stgMismatch.code).toBe(1);
    expect(stgMismatch.err).toContain(
      `oa-s-mcp-gateway runs 'v0.1.0', want ${TAG}`,
    );
    expect(stgMismatch.writes).toEqual([]);
    expect(stgMismatch.calls.some((c) => c.includes("/zones"))).toBe(false);

    const split = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      splitDeployment: true,
    }).run(["prod"], PROD_ENV);
    expect(split.code).toBe(1);
    expect(split.err).toContain("split deployment");
    expect(split.writes).toEqual([]);
    expect(split.calls.some((c) => c.includes("/zones"))).toBe(false);

    const failDep = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      failDeployments: true,
    }).run(["prod"], PROD_ENV);
    expect(failDep.code).toBe(1);
    expect(failDep.writes).toEqual([]);
    expect(failDep.calls.some((c) => c.includes("/zones"))).toBe(false);

    const failVer = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      failVersion: true,
    }).run(["prod"], PROD_ENV);
    expect(failVer.code).toBe(1);
    expect(failVer.writes).toEqual([]);
    expect(failVer.calls.some((c) => c.includes("/zones"))).toBe(false);
  });

  it("prod transient 10007 on gateway settings lookup after tag check: exits non-zero, writes zero routes, never prints bootstrapped", () => {
    const r = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      settings10007: ["oa-p-mcp-gateway"],
    }).run(["prod"], PROD_ENV);
    expect(r.code).toBe(1);
    expect(r.err).toContain("oa-p-mcp-gateway does not exist");
    expect(r.writes).toEqual([]);
    expect(r.calls.some((c) => c.includes("/workers/routes"))).toBe(false);
    expect(r.out).not.toContain("prod mcp-gateway bootstrapped");
  });

  it("prod missing or wrong-script route on post-write readback (and existing wrong-script route): exits non-zero, never prints bootstrapped", () => {
    const dropped = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      dropRouteWrite: true,
    }).run(["prod"], PROD_ENV);
    expect(dropped.code).toBe(1);
    expect(dropped.err).toContain("readback failed");
    expect(dropped.out).not.toContain("prod mcp-gateway bootstrapped");

    const wrongReadback = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      wrongRouteReadback: "other-worker",
    }).run(["prod"], PROD_ENV);
    expect(wrongReadback.code).toBe(1);
    expect(wrongReadback.err).toContain(
      "mcp.open-artifacts.app/* -> other-worker",
    );
    expect(wrongReadback.out).not.toContain("prod mcp-gateway bootstrapped");

    const existingWrong = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      routesApp: [
        { pattern: "mcp.open-artifacts.app/*", script: "other-worker" },
      ],
    }).run(["prod"], PROD_ENV);
    expect(existingWrong.code).toBe(1);
    expect(existingWrong.err).toContain(
      "mcp.open-artifacts.app/* -> other-worker",
    );
    expect(existingWrong.writes).toEqual([]);
    expect(existingWrong.out).not.toContain("prod mcp-gateway bootstrapped");
  });

  it("prod scheme-qualified and mixed-case gateway host routes fail closed on initial, repeat, and readback runs while preserving wildcard and unrelated HTTPS controls", () => {
    const conflicts = [
      {
        label: "https sub-route with script",
        route: {
          pattern: "https://mcp.open-artifacts.app/mcp",
          script: "old-worker",
        },
        expectedErr: "https://mcp.open-artifacts.app/mcp -> old-worker",
      },
      {
        label: "https oauth sub-route with null script",
        route: {
          pattern: "https://mcp.open-artifacts.app/oauth/*",
          script: null,
        },
        expectedErr: "https://mcp.open-artifacts.app/oauth/* -> <none>",
      },
      {
        label: "mixed-case host oauth sub-route with null script",
        route: {
          pattern: "MCP.open-artifacts.app/oauth/*",
          script: null,
        },
        expectedErr: "MCP.open-artifacts.app/oauth/* -> <none>",
      },
      {
        label: "https catch-all on gateway worker",
        route: {
          pattern: "https://mcp.open-artifacts.app/*",
          script: "oa-p-mcp-gateway",
        },
        expectedErr: "https://mcp.open-artifacts.app/* -> oa-p-mcp-gateway",
      },
    ] as const;

    const controls = [
      { pattern: "*.open-artifacts.app/*", script: "oa-p-dispatch" },
      {
        pattern: "https://other.open-artifacts.app/mcp",
        script: "other-worker",
      },
    ];

    // Controls pass cleanly on initial and repeat runs.
    const ctrlInitial = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      routesApp: controls,
    }).run(["prod"], PROD_ENV);
    expect(ctrlInitial.code, ctrlInitial.err).toBe(0);
    expect(ctrlInitial.writes).toEqual([
      `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"mcp.open-artifacts.app/*","script":"oa-p-mcp-gateway"}`,
    ]);
    expect(ctrlInitial.out).toContain(
      `prod mcp-gateway bootstrapped on ${TAG}`,
    );

    const ctrlRepeat = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      routesApp: [
        ...controls,
        { pattern: "mcp.open-artifacts.app/*", script: "oa-p-mcp-gateway" },
      ],
    }).run(["prod"], PROD_ENV);
    expect(ctrlRepeat.code, ctrlRepeat.err).toBe(0);
    expect(ctrlRepeat.writes).toEqual([]);
    expect(ctrlRepeat.out).toContain(`prod mcp-gateway bootstrapped on ${TAG}`);

    for (const { label, route, expectedErr } of conflicts) {
      // (a) Initial run: refuses with zero route writes.
      const initial = setupTree({
        d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
        workers: ["oa-p-mcp-gateway"],
        routesApp: [...controls, route],
      }).run(["prod"], PROD_ENV);
      expect(initial.code, `initial ${label}`).toBe(1);
      expect(initial.err, `initial ${label}`).toContain(expectedErr);
      expect(initial.writes, `initial ${label}`).toEqual([]);
      expect(initial.out, `initial ${label}`).not.toContain(
        "prod mcp-gateway bootstrapped",
      );

      // (b) Repeat run: canonical route already present alongside conflict -> refuses with zero route writes.
      const repeat = setupTree({
        d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
        workers: ["oa-p-mcp-gateway"],
        routesApp: [
          ...controls,
          { pattern: "mcp.open-artifacts.app/*", script: "oa-p-mcp-gateway" },
          route,
        ],
      }).run(["prod"], PROD_ENV);
      expect(repeat.code, `repeat ${label}`).toBe(1);
      expect(repeat.err, `repeat ${label}`).toContain(expectedErr);
      expect(repeat.writes, `repeat ${label}`).toEqual([]);
      expect(repeat.out, `repeat ${label}`).not.toContain(
        "prod mcp-gateway bootstrapped",
      );

      // (c) Readback-only conflict: clean before POST, conflict appears on readback -> fails closed, never prints bootstrapped.
      const readback = setupTree({
        d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
        workers: ["oa-p-mcp-gateway"],
        routesApp: controls,
        readbackInjectRoute: route,
      }).run(["prod"], PROD_ENV);
      expect(readback.code, `readback ${label}`).toBe(1);
      expect(readback.err, `readback ${label}`).toContain(
        "after apply-mcp-gateway",
      );
      expect(readback.err, `readback ${label}`).toContain(expectedErr);
      expect(readback.out, `readback ${label}`).not.toContain(
        "prod mcp-gateway bootstrapped",
      );
    }
  });

  it("prod unrelated zone drift (content-zone min_tls_version, DNS, unrelated/foreign routes) is left completely untouched", () => {
    const r = setupTree({
      d1List: [{ uuid: GW_DB, name: "oa-p-mcp-gateway" }],
      workers: ["oa-p-mcp-gateway"],
      routesApp: [
        { pattern: "*.open-artifacts.app/*", script: "oa-p-dispatch" },
        { pattern: "drifted.open-artifacts.app/*", script: "someone-else" },
      ],
      routesPage: [
        { pattern: "*.open-artifacts.page/*", script: "wrong-worker" },
      ],
      extraFiles: {
        [`setting-${PAGEZ}-min_tls_version.json`]: '"1.0"',
        [`setting-${APPZ}-min_tls_version.json`]: '"1.0"',
        [`dns-${PAGEZ}.json`]:
          '[{"type":"A","content":"192.0.2.1","proxied":false}]',
        [`dns-${APPZ}.json`]:
          '[{"type":"A","content":"192.0.2.2","proxied":false}]',
      },
    }).run(["prod"], PROD_ENV);
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([
      `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"mcp.open-artifacts.app/*","script":"oa-p-mcp-gateway"}`,
    ]);
    expect(r.calls.some((c) => c.includes(PAGEZ))).toBe(false);
    expect(r.calls.some((c) => c.includes("open-artifacts.page"))).toBe(false);
    expect(r.calls.some((c) => c.includes("/settings/"))).toBe(false);
    expect(r.calls.some((c) => c.includes("/dns_records"))).toBe(false);
    expect(r.calls.some((c) => c.includes("/custom_hostnames"))).toBe(false);
    expect(r.out).toContain(`prod mcp-gateway bootstrapped on ${TAG}`);
  });

  it("idempotency (prod & staging): existing D1 and exact mcp route perform ZERO writes and exit 0", () => {
    const prod = setupTree({
      d1List: [
        { uuid: PDB, name: "oa-p-platform" },
        { uuid: GW_DB, name: "oa-p-mcp-gateway" },
      ],
      workers: ["oa-p-mcp-gateway"],
      routesApp: [
        { pattern: "mcp.open-artifacts.app/*", script: "oa-p-mcp-gateway" },
      ],
    }).run(["prod"], PROD_ENV);
    expect(prod.code, prod.err).toBe(0);
    expect(prod.writes).toEqual([]);
    expect(prod.out).toContain("D1 database oa-p-mcp-gateway already exists");
    expect(prod.out).toContain(
      "route mcp.open-artifacts.app/* -> oa-p-mcp-gateway ok",
    );
    expect(prod.out).toContain(`prod mcp-gateway bootstrapped on ${TAG}`);

    const stg = setupTree({
      d1List: [
        { uuid: PDB, name: "oa-s-platform" },
        { uuid: GW_DB, name: "oa-s-mcp-gateway" },
      ],
      workers: ["oa-s-mcp-gateway"],
      routesApp: [
        {
          pattern: "mcp.open-artifacts-staging.app/*",
          script: "oa-s-mcp-gateway",
        },
      ],
    }).run();
    expect(stg.code, stg.err).toBe(0);
    expect(stg.writes).toEqual([]);
    expect(stg.out).toContain("D1 database oa-s-mcp-gateway already exists");
    expect(stg.out).toContain(`staging mcp-gateway bootstrapped on ${TAG}`);
  });

  it("refuses bad env arg, wrong DEPLOY_ENVIRONMENT, prod with PROD_MCP_GATEWAY_DEPLOY != on, and duplicate D1 databases", () => {
    expect(setupTree({ d1List: [] }).run(["dev"]).code).toBe(2);
    expect(setupTree({ d1List: [] }).run([]).code).toBe(2);
    expect(
      setupTree({ d1List: [] }).run(["staging"], {
        DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
      }).code,
    ).toBe(2);
    const prodWrongEnv = setupTree({ d1List: [] }).run(["prod"], {
      ...PROD_ENV,
      DEPLOY_ENVIRONMENT: "hosted-staging-deploy",
    });
    expect(prodWrongEnv.code).toBe(2);
    expect(prodWrongEnv.writes).toEqual([]);

    for (const val of ["off", "", "ON", "true"]) {
      const prodOff = setupTree({ d1List: [] }).run(["prod"], {
        ...PROD_ENV,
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
  });
});
