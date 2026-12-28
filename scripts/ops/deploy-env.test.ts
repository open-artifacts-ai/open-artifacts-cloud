import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sandbox, write } from "../ci/stubs.ts";
import { loadMigrations } from "./platform-db.ts";

// deploy-env.sh <staging|prod> [--preflight]: one script for a whole env's
// platform deploy (cloud #729). Every Cloudflare, D1, Stripe and GitHub call
// goes to a stub: curl and pnpm on PATH, and a fetch stub preloaded into node
// (D1 over an in-memory SQLite, Stripe prices). Steps that only read and need
// a lot of Cloudflare shape (constants, token identity, resource ids, the
// sender check, the per-target script, zones, the expiry issue) are stubbed
// through DEPLOY_ENV_OVERRIDE, a tree laid over this one for single files;
// the wave planner, platform-tags.sh, fleet-wake.sh, platform-db.ts,
// billing-db.ts and stripe-price-livemode.ts run for real.
const root = join(import.meta.dirname, "../..");
const SCRIPT = join(root, "scripts/ops/deploy-env.sh");

const TAG = "v1.2.3";
// The release every Worker runs before this one.
const OLD = "v1.2.2";
// The version id the stub upload leaves for a target; the promote is handed the same.
const IDX = [
  "auth-broker",
  "directory-broker",
  "billing",
  "provisioner",
  "provisioning",
  "dispatch",
  "inventory",
  "scheduler",
];
const vid = (t: string) =>
  `bbbbbbbb-bbbb-4bbb-8bbb-${String(IDX.indexOf(t) + 1).padStart(12, "0")}`;
// The dependency order of the promote; the scheduler comes last (after the zones).
const PROMOTE_ORDER = [
  "auth-broker",
  "directory-broker",
  "billing",
  "inventory",
  "provisioner",
  "provisioning",
  "dispatch",
  "scheduler",
];
const ACCT = "26ac346086d4405f7a976d48747a2a75";
const PDB = "6ca9103e-507e-4541-b3bb-2485e699512b";
const BDB = "7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d";
const GDB = "8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e";
const FULL =
  "platform-db,auth-broker,directory-broker,billing,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler";
const FULL_GW = FULL.replace(",zones,", ",mcp-gateway,zones,");
const NOBILLING = FULL.replace("billing,", "");
const WORKERS = [
  "auth-broker",
  "directory-broker",
  "provisioner",
  "dispatch",
  "scheduler",
  "inventory",
  "provisioning",
];
// Marked secrets: a leak shows.
const SECRETS = {
  CLOUDFLARE_API_TOKEN: "cf-token-SHOULD-NEVER-APPEAR",
  OA_OWNER_EMAIL: "owner@example.com",
  GOOGLE_CLIENT_SECRET: "google-secret-SHOULD-NEVER-APPEAR",
  GOOGLE_DIRECTORY_CLIENT_SECRET: "directory-secret-SHOULD-NEVER-APPEAR",
  ADMIN_IDENTITIES: "never-appear@example.com:111111",
  STRIPE_WEBHOOK_SECRET: "whsec_NEVERAPPEARwebhooksecret0123456789",
};
const STRIPE = {
  staging: "rk_test_NEVERAPPEARstripekey0123456789",
  prod: "rk_live_NEVERAPPEAR01234",
};

const platformPins = loadMigrations(
  join(root, "apps/platform-db/migrations"),
  join(root, "apps/platform-db/migration-lock.json"),
);
const billingPins = loadMigrations(
  join(root, "apps/billing/migrations"),
  join(root, "apps/billing/migration-lock.json"),
);
const gatewayPins = loadMigrations(
  join(root, "apps/mcp-gateway/migrations"),
  join(root, "apps/mcp-gateway/migration-lock.json"),
);
const rows = (m: typeof platformPins, n = m.length) =>
  m.slice(0, n).map((x) => [x.name, x.sha256]);

// The stubs. Each logs "name argv" to $STUB_LOG first (sandbox()).
const curl = `cfg="$(cat)"
case "$cfg" in *"Bearer $CLOUDFLARE_API_TOKEN"*) ;; *) echo '{"success":false,"errors":[{"code":10000}]}'; exit 0 ;; esac
m=GET; body=""
for ((i = 1; i <= $#; i++)); do
  case "\${!i}" in
    -X) j=$((i + 1)); m="\${!j}" ;;
    --data-binary) j=$((i + 1)); body="\${!j}" ;;
  esac
done
url="\${@: -1}"
path="\${url#*/client/v4}"
[ "$m" = GET ] || echo "WRITE $m $path $body" >> "$STUB_LOG"
code=""; case "$cfg" in *write-out*) code=$'\\n200' ;; esac
ok() { printf '%s%s' "{\\"success\\":true,\\"result\\":$1}" "$code"; }
case "$m $path" in
  GET*/workers/scripts/*/settings)
    w="\${path#*/workers/scripts/}"; w="\${w%%/*}"
    if [ -f "$STATE/exists-$w" ]; then
      ok '{}'
    else
      echo '{"success":false,"errors":[{"code":10007,"message":"not found"}]}'
    fi ;;
  GET*/workers/scripts/*/deployments)
    ok '{"deployments":[{"created_on":"2026-01-01T00:00:00Z","versions":[{"version_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","percentage":100}]}]}' ;;
  GET*/workers/scripts/*/versions/*)
    w="\${path#*/workers/scripts/}"; w="\${w%%/*}"
    # An explicit tag wins; else what a promote or rollback stub left; else the old release.
    t="${OLD}"
    [ ! -f "$STATE/promoted-$w" ] || t="$DEPLOY_TAG"
    [ ! -f "$STATE/rolled-$w" ] || t="${OLD}"
    [ ! -f "$STATE/tag-$w" ] || t="$(cat "$STATE/tag-$w")"
    ok "{\\"id\\":\\"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\\",\\"annotations\\":{\\"workers/tag\\":\\"$t\\"}}" ;;
  GET*/workers/scripts/*/secrets/*)
    w="\${path#*/workers/scripts/}"; s="\${w#*/secrets/}"; w="\${w%%/secrets/*}"
    if [ -f "$STATE/secret-$w-$s" ]; then
      printf '%s\\n200' "{\\"success\\":true,\\"result\\":{\\"name\\":\\"$s\\",\\"type\\":\\"secret_text\\"}}"
    else
      printf '%s\\n404' '{"success":false,"errors":[{"code":10056}]}'
    fi ;;
  GET*/queues\\?*)
    printf '%s%s' '{"success":true,"result":[{"queue_name":"oa-s-fleet-wake","queue_id":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"},{"queue_name":"oa-p-fleet-wake","queue_id":"0123456789abcdef0123456789abcdef"}],"result_info":{"total_pages":1}}' "$code" ;;
  POST*/queues/*/messages)
    if [ -f "$STATE/wake-fail" ]; then echo '{"success":false,"errors":[{"code":1}]}'; else ok 'null'; fi ;;
  *) echo "UNSTUBBED curl $m $path" >> "$STUB_LOG"; echo '{"success":false,"errors":[{"code":1}]}' ;;
esac`;

// Preloaded into every node: D1 (in-memory SQLite, seeded from the state dir)
// and Stripe prices. A statement that is not a pure SELECT, and any other
// non-GET, is logged as WRITE.
const FETCH_STUB = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const log = (l) => appendFileSync(process.env.STUB_LOG, l + "\\n");
const state = process.env.STATE;
const dbs = new Map();
const open = (id) => {
  if (dbs.has(id)) return dbs.get(id);
  const db = new DatabaseSync(":memory:");
  const which = id === process.env.STUB_PDB ? "platform" : id === process.env.STUB_GDB ? "gateway" : "billing";
  db.exec("CREATE TABLE platform_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
  const f = state + "/" + which + "-tracker.json";
  if (existsSync(f)) {
    const t = which + "_migrations";
    db.exec("CREATE TABLE " + t + " (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    for (const [n, s] of JSON.parse(readFileSync(f, "utf8")))
      db.prepare("INSERT INTO " + t + " VALUES (?1, ?2, 1)").run(n, s);
  }
  const inst = state + "/" + which + "-installs.json";
  if (existsSync(inst)) {
    db.exec("CREATE TABLE installs (id TEXT PRIMARY KEY, state TEXT NOT NULL, topology TEXT NOT NULL, test_hooks INTEGER NOT NULL DEFAULT 0)");
    for (const r of JSON.parse(readFileSync(inst, "utf8")))
      db.prepare("INSERT INTO installs VALUES (?1, ?2, ?3, ?4)").run(r.id, r.state, r.topology, r.test_hooks ?? 0);
  }
  dbs.set(id, { db, which });
  return dbs.get(id);
};
const json = (b) => new Response(JSON.stringify(b), { status: 200 });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const d1 = /\\/d1\\/database\\/([^/]+)\\/query$/.exec(u);
  if (d1) {
    const { db, which } = open(d1[1]);
    const { sql, params = [] } = JSON.parse(init.body);
    if (!/^\\s*select\\b/i.test(sql)) {
      log("WRITE POST d1 " + which + " " + sql.slice(0, 60).replace(/\\s+/g, " "));
      if (existsSync(state + "/no-mark")) return json({ success: true, result: [{ success: true, results: [] }] });
      if (/^\\s*insert\\b/i.test(sql) || /^\\s*delete\\b/i.test(sql)) db.prepare(sql).run(...params);
      return json({ success: true, result: [{ success: true, results: [] }] });
    }
    log("d1 " + which + " read");
    return json({ success: true, result: [{ success: true, results: db.prepare(sql).all(...params) }] });
  }
  const price = /^https:\\/\\/api\\.stripe\\.com\\/v1\\/prices\\/(.+)$/.exec(u);
  if (price) {
    if ((init.method ?? "GET") !== "GET") log("WRITE " + init.method + " stripe prices");
    log("stripe GET prices/" + price[1]);
    const test = existsSync(state + "/price-mode") && readFileSync(state + "/price-mode", "utf8") === "test";
    const specs = {
      price_1TeamAbc: { unit_amount: 1000, interval: "month" },
      price_1BizXyz: { unit_amount: 2500, interval: "month" },
      price_1SoloMo: { unit_amount: 500, interval: "month" },
      price_1SoloYr: { unit_amount: 5000, interval: "year" },
    };
    const spec = specs[price[1]] ?? { unit_amount: 0, interval: "month" };
    return json({
      livemode: !test,
      active: true,
      currency: "usd",
      unit_amount: spec.unit_amount,
      type: "recurring",
      recurring: { interval: spec.interval, interval_count: 1 },
    });
  }
  log("UNSTUBBED fetch " + u);
  throw new Error("unstubbed fetch");
};
`;

const ci = (name: string, body = "") =>
  `#!/usr/bin/env bash\necho "${name} $*" >> "$STUB_LOG"\n${body}\n`;
const FAKE: Record<string, string> = {
  "scripts/ops/deploy-shared-app.sh": `#!/usr/bin/env bash
[ -f "$STATE/shared" ] || exit 3
[ "$DEPLOY_ENVIRONMENT" = "hosted-$1-deploy" ] || exit 2
echo "shared $*" >> "$STUB_LOG"
case "$2" in
  --probe) exit "$(cat "$STATE/shared")" ;;
  --release)
    [ ! -f "$STATE/interrupt-before" ] || exit 1
    touch "$STATE/promoted-oa-\${1:0:1}-shared-app"
    [ ! -f "$STATE/interrupt-after" ] || exit 1 ;;

esac
`,
  "scripts/ops/deploy-redline-app.sh": `#!/usr/bin/env bash
echo "redline-app $*" >> "$STUB_LOG"
[ "$1" = staging ] && [ "$DEPLOY_ENVIRONMENT" = hosted-staging-deploy ] || exit 2
[ ! -f "$STATE/fail-redline$2" ] || exit 1
[ "$2" != --release ] || touch "$STATE/promoted-oa-s-redline-app"
`,
  "apps/provisioner/shared/verify-redline.sh": ci(
    "verify-redline",
    `[ ! -f "$STATE/fail-verify-redline" ] || exit 1`,
  ),
  "scripts/ci/hosted-constants.sh": ci(
    "hosted-constants",
    `cat >> "$GITHUB_ENV" <<EOF
CLOUDFLARE_ACCOUNT_ID=${ACCT}
EMAIL_ZONE=example.com
STRIPE_PRICE_TEAM=price_1TeamAbc
STRIPE_PRICE_BUSINESS=price_1BizXyz
STRIPE_PRICE_SOLO_MONTHLY=price_1SoloMo
STRIPE_PRICE_SOLO_YEARLY=price_1SoloYr
ALERT_TO=$OA_OWNER_EMAIL
EOF
if [ "$1" = prod ]; then
  echo "PROD_MCP_GATEWAY_DEPLOY=$(cat "$STATE/prod-mcp-gateway" 2>/dev/null || echo off)" >> "$GITHUB_ENV"
fi`,
  ),
  "scripts/ci/deploy-token-identity.sh": ci("deploy-token-identity"),
  "scripts/ci/hosted-resource-ids.sh": ci(
    "hosted-resource-ids",
    `{
  echo "PLATFORM_DB_ID=${PDB}"
  echo "HOSTS_KV_ID=11111111111111111111111111111111"
  case ",$TARGETS," in *,billing,*) echo "BILLING_DB_ID=${BDB}" ;; esac
  case ",$TARGETS," in *,mcp-gateway,*) echo "GATEWAY_DB_ID=${GDB}" ;; esac
} >> "$GITHUB_ENV"`,
  ),
  "scripts/ci/provapi-token-verify.sh": ci("provapi-token-verify"),
  "scripts/ci/deploy-token-expiry.sh": ci("deploy-token-expiry"),
  "scripts/ci/fleet-wake-capable.sh": `#!/usr/bin/env bash
echo "fleet-wake-capable $*" >> "$STUB_LOG"
if [ -f "$STATE/not-capable" ]; then
  echo "capable=false" >> "\${GITHUB_OUTPUT:-/dev/null}"; echo "the tag's scheduler does not consume the queue"; exit 0
fi
exec bash "$REAL_ROOT/scripts/ci/fleet-wake-capable.sh" "$@"
`,
  // The live read of a Worker's release: the real script, unless told to fail.
  "scripts/ci/worker-tag.sh": `#!/usr/bin/env bash
echo "worker-tag $*" >> "$STUB_LOG"
[ ! -f "$STATE/fail-worker-tag" ] || exit 1
[ ! -f "$STATE/fail-worker-tag-$2" ] || exit 1
exec bash "$REAL_ROOT/scripts/ci/worker-tag.sh" "$@"
`,
  "scripts/ops/hosted-zones.sh": ci(
    "zones",
    `[ ! -f "$STATE/fail-zones" ] || exit 1`,
  ),
  "scripts/ops/deploy-hosted-platform.sh": `#!/usr/bin/env bash
if [ "\${DEPLOY_MODE:-}" = post-promote ]; then
  echo "post-promote $1 $2" >> "$STUB_LOG"
  [ ! -f "$STATE/fail-post-$2" ] || exit 1
  exit 0
fi
echo "target $1 $2" >> "$STUB_LOG"
{
  for v in ALLOW_SIGNUPS ALLOW_INVITE DEPLOY_ENVIRONMENT SHARED_RUNTIME_STAGE DEPLOY_TAG VERIFY_ONLY MAIN_MIGRATION_LOCK MAIN_BILLING_MIGRATION_LOCK BROKER_PIN_FILE PROVISIONING_BUILT FLEET_SMOKE_TOKEN FLEET_SMOKE_SHARE_TO GITHUB_REPOSITORY_ID DEPLOY_MODE RELEASE_NONCE; do
    echo "$v=\${!v-}"
  done
  echo "VERSIONS_DIR_SET=$([ -d "\${VERSIONS_DIR:-/nonexistent}" ] && echo 1)"
} > "$STATE/env-$2.txt"
[ ! -f "$STATE/fail-target-$2" ] || exit 1
# In order (no DEPLOY_MODE), a Worker's deploy is live at once.
case "$2" in
  platform-db | provision-token | zones) ;;
  *) [ -n "\${DEPLOY_MODE:-}" ] || touch "$STATE/promoted-oa-$([ "$1" = staging ] && echo s || echo p)-$2" ;;
esac
# A Worker's upload leaves its version id for the promote (in-order: nothing).
case "$2" in
  platform-db | provision-token) ;;
  *) [ -n "\${VERSIONS_DIR:-}" ] || exit 0 ;;
esac
case "$2" in
  platform-db | provision-token) ;;
  *)
    n=0; i=0
    for w in auth-broker directory-broker billing provisioner provisioning dispatch inventory scheduler mcp-gateway; do i=$((i + 1)); [ "$w" != "$2" ] || n=$i; done
    printf '%s' "bbbbbbbb-bbbb-4bbb-8bbb-$(printf '%012d' "$n")" > "$VERSIONS_DIR/$2" ;;
esac
exit 0
`,
  // The promote and the rollback: logged, and they move what the live read says.
  "scripts/ops/promote-worker.sh": `#!/usr/bin/env bash
echo "promote $1 $2 $3" >> "$STUB_LOG"
[ ! -f "$STATE/fail-promote-$2" ] || exit 1
touch "$STATE/promoted-oa-$([ "$1" = staging ] && echo s || echo p)-$2"
echo "oa-$2 is on $3"
`,
  // --read is a read only (the recorded target, taken in prepare); the other form rolls back to it.
  "scripts/ops/rollback-worker.sh": `#!/usr/bin/env bash
w="oa-$([ "$1" = staging ] && echo s || echo p)-$2"
if [ "$3" = "--read" ]; then
  echo "rollback-read $1 $2" >> "$STUB_LOG"
  if [ -f "$STATE/unknown-rollback-$2" ]; then
    echo "$w: previous release unknown ($(cat "$STATE/unknown-rollback-$2"))" >&2
    exit 3
  fi
  echo "$w aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa ${OLD}"
  exit 0
fi
echo "rollback $1 $2 $3 $4" >> "$STUB_LOG"
[ ! -f "$STATE/fail-rollback-$2" ] || { echo "rollback of $2 failed" >&2; exit 1; }
touch "$STATE/rolled-$w"
echo "ROLLED_BACK_TO $4 $3"
`,
  // The Durable Object class check: a node script (deploy-env.sh runs it with node).
  // Exit 0 no change, 4 a change (the line on stdout), 1 a read error.
  "scripts/ops/do-class-check.ts": `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(process.env.STUB_LOG, "do-class-check " + process.argv.slice(2).join(" ") + "\\n");
if (existsSync(process.env.STATE + "/do-read-error")) {
  console.error("do-class-check: oa-p-dispatch: can't read its deployments");
  process.exit(1);
}
if (existsSync(process.env.STATE + "/do-change")) {
  console.log("DO class change in oa-p-provisioner: this release deploys in order (no prepare) (live migration tag none, this release v1)");
  process.exit(4);
}
`,
};

type Env = "staging" | "prod";
interface Opts {
  env?: Env;
  sharedProbe?: number;
  interruptApp?: "before" | "after";
  args?: string[];
  targets?: string;
  /** Env vars: a value overrides, undefined removes. */
  env_?: Record<string, string | undefined>;
  platformTracker?: string[][] | null;
  platformInstalls?: {
    id: string;
    state: string;
    topology: string;
    test_hooks?: number;
  }[];
  billingTracker?: string[][] | null;
  gatewayTracker?: string[][] | null;
  gatewayExists?: boolean;
  prodMcpGatewayDeploy?: "on" | "off";
  priceMode?: "test";
  noMark?: boolean;
  wakeFail?: boolean;
  notCapable?: boolean;
  /** Worker -> the tag it reports. */
  tags?: Record<string, string>;
  /** Live Worker secrets: worker name -> secret names already set on Cloudflare. */
  workerSecrets?: Record<string, string[]>;
  /** Target scripts that fail. */
  failTargets?: string[];
  failZones?: boolean;
  failWorkerTag?: boolean;
  /** Workers whose live tag can't be read. */
  failWorkerTagFor?: string[];
  /** Workers whose promote fails. */
  failPromote?: string[];
  /** Workers whose rollback fails. */
  failRollback?: string[];
  /** Targets whose post-promote step fails. */
  failPost?: string[];
  /** The isolated red-line Worker's step that fails. */
  failRedline?: "--probe" | "--prepare" | "--release" | "verify";
  /** The Durable Object class check finds a change. */
  doChange?: boolean;
  /** The Durable Object class check can't read a Worker. */
  doReadError?: boolean;
  /** Workers whose rollback target can't be read (the reason given). */
  unknownRollback?: Record<string, string>;
}
const go = (o: Opts = {}) => {
  const env = o.env ?? "prod";
  const sb = sandbox({
    pnpm: "exit 0",
    curl,
  });
  const state = join(sb.dir, "state");
  mkdirSync(state);
  const put = (f: string, v: string) => writeFileSync(join(state, f), v);
  const billing = (o.targets ?? FULL).includes("billing");
  // null: no tracker table at all.
  if (o.platformTracker !== null)
    put(
      "platform-tracker.json",
      JSON.stringify(o.platformTracker ?? rows(platformPins)),
    );
  if (o.platformInstalls)
    put("platform-installs.json", JSON.stringify(o.platformInstalls));
  if (billing && o.billingTracker !== null)
    put(
      "billing-tracker.json",
      JSON.stringify(o.billingTracker ?? rows(billingPins)),
    );
  if (o.gatewayTracker !== null)
    put(
      "gateway-tracker.json",
      JSON.stringify(o.gatewayTracker ?? rows(gatewayPins)),
    );
  if (o.gatewayExists)
    put(`exists-oa-${env === "prod" ? "p" : "s"}-mcp-gateway`, "");
  if (o.prodMcpGatewayDeploy) put("prod-mcp-gateway", o.prodMcpGatewayDeploy);
  if (o.priceMode) put("price-mode", o.priceMode);
  if (o.noMark) put("no-mark", "");
  if (o.wakeFail) put("wake-fail", "");
  if (o.notCapable) put("not-capable", "");
  if (o.failZones) put("fail-zones", "");
  if (o.failWorkerTag) put("fail-worker-tag", "");
  for (const w of o.failWorkerTagFor ?? []) put(`fail-worker-tag-${w}`, "");
  for (const [w, t] of Object.entries(o.tags ?? {}))
    put(`tag-oa-${env === "prod" ? "p" : "s"}-${w}`, t);
  for (const [w, names] of Object.entries(o.workerSecrets ?? {}))
    for (const s of names) put(`secret-${w}-${s}`, "");
  for (const t of o.failTargets ?? []) put(`fail-target-${t}`, "");
  for (const t of o.failPromote ?? []) put(`fail-promote-${t}`, "");
  for (const t of o.failRollback ?? []) put(`fail-rollback-${t}`, "");
  for (const t of o.failPost ?? []) put(`fail-post-${t}`, "");
  if (o.failRedline)
    put(
      o.failRedline === "verify"
        ? "fail-verify-redline"
        : `fail-redline${o.failRedline}`,
      "",
    );
  if (o.doChange) put("do-change", "");
  if (o.doReadError) put("do-read-error", "");
  for (const [w, why] of Object.entries(o.unknownRollback ?? {}))
    put(`unknown-rollback-${w}`, why);
  const fake = join(sb.dir, "fake");
  put("shared", String(o.sharedProbe ?? 0));
  if (o.interruptApp) put(`interrupt-${o.interruptApp}`, "");
  for (const [f, body] of Object.entries(FAKE)) {
    write(join(fake, f), body);
    chmodSync(join(fake, f), 0o755);
  }
  const preload = join(sb.dir, "fetch-stub.mjs");
  writeFileSync(preload, FETCH_STUB);
  const versions = join(sb.dir, "versions.txt");
  const base: Record<string, string | undefined> = {
    ...SECRETS,
    STRIPE_SECRET_KEY: STRIPE[env],
    TARGETS: o.targets ?? FULL,
    DEPLOY_TAG: TAG,
    STATE: state,
    REAL_ROOT: root,
    STUB_PDB: PDB,
    STUB_GDB: GDB,
    NODE_OPTIONS: `--import=${preload}`,
    DEPLOY_ENV_OVERRIDE: fake,
    WORKER_VERSIONS_FILE: versions,
    // Waits cost nothing here.
    CF_RETRY_SLEEP: "0",
    PLATFORM_TAGS_ATTEMPTS: "1",
    PLATFORM_TAGS_SLEEP: "0",
    WAKE_TRIES: "1",
    WAKE_RETRY_SLEEP: "0",
    MARK_SLEEP_MS: "0",
    GITHUB_RUN_ATTEMPT: "",
    DRILL_FAULT: "",
    ...o.env_,
  };
  // An undefined value is set empty, never dropped: sb.run adds the runner's
  // own env, and CI's GITHUB_RUN_ATTEMPT=1 must not reach the script.
  // The runner's other GITHUB_* and RUNNER_* vars are blanked the same way
  // unless a test sets them.
  const envv = {
    ...Object.fromEntries(
      Object.keys(process.env)
        .filter((k) => /^(GITHUB_|RUNNER_)/.test(k))
        .map((k) => [k, ""]),
    ),
    ...Object.fromEntries(Object.entries(base).map(([k, v]) => [k, v ?? ""])),
  } as Record<string, string>;
  const r = sb.run(["bash", SCRIPT, env, ...(o.args ?? [])], { env: envv });
  const log = sb.log();
  return {
    ...r,
    log,
    writes: log.filter((l) => l.startsWith("WRITE")),
    state,
    versions: existsSync(versions)
      ? readFileSync(versions, "utf8").split("\n").filter(Boolean)
      : null,
    all: [r.out, r.err, ...log].join("\n"),
    targetEnv: (t: string) =>
      Object.fromEntries(
        readFileSync(join(state, `env-${t}.txt`), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => [
            l.slice(0, l.indexOf("=")),
            l.slice(l.indexOf("=") + 1),
          ]),
      ),
  };
};
const called = (log: string[], prefix: string) =>
  log.filter((l) => l.startsWith(prefix));
const targetsRun = (log: string[]) =>
  called(log, "target ").map((l) => l.split(" ")[2] as string);
const promoted = (log: string[]) =>
  called(log, "promote ").map((l) => l.split(" ")[2] as string);
const rolledBack = (log: string[]) =>
  called(log, "rollback ").map((l) => l.split(" ")[2] as string);
const WORKER_TARGETS = PROMOTE_ORDER;
const marks = (log: string[]) =>
  log.filter((l) =>
    /^WRITE POST d1 platform INSERT INTO platform_state/.test(l),
  );
const wakes = (log: string[]) =>
  log.filter((l) => /^WRITE POST .*\/queues\/.*\/messages/.test(l));
// Nothing secret in any output or log.
const clean = (r: { all: string }) => {
  for (const s of [
    ...Object.values(SECRETS).filter((v) => v.length > 20),
    ...Object.values(STRIPE),
  ])
    expect(r.all).not.toContain(s);
};
const norm = (l: string) =>
  l
    .replace(/\boa-[sp]-/g, "oa-X-")
    .replace(/\/queues\/[0-9a-f]{32}\//g, "/queues/QID/")
    .replace(/\b(staging|prod)\b/g, "ENV");

describe("deploy-env.sh", () => {
  describe.each(["staging", "prod"] as const)("%s shared App", (env) => {
    it("prepares and releases once after promotion and before verification", () => {
      const r = go({ env, sharedProbe: 0 });
      expect(r.code, r.err + r.out).toBe(0);
      expect(called(r.log, "shared ")).toEqual([
        `shared ${env} --probe`,
        `shared ${env} --prepare`,
        `shared ${env} --release`,
      ]);
      expect(r.targetEnv("provisioner").SHARED_RUNTIME_STAGE).toBe("1");
      const released = r.log.indexOf(`shared ${env} --release`);
      expect(released).toBeGreaterThan(
        r.log.lastIndexOf(called(r.log, "promote ").at(-1) ?? ""),
      );
      expect(released).toBeLessThan(r.log.indexOf(marks(r.log)[0] ?? ""));
    });
    it.each([1, 3])(
      "refuses a failed or missing App after bootstrap (exit %i)",
      (sharedProbe) => {
        for (const args of [[], ["--preflight"]]) {
          const failed = go({ env, sharedProbe, args });
          expect(failed.code).not.toBe(0);
          expect(targetsRun(failed.log)).toEqual([]);
          expect(called(failed.log, "shared ")).toEqual([
            `shared ${env} --probe`,
          ]);
          expect(marks(failed.log)).toEqual([]);
          expect(wakes(failed.log)).toEqual([]);
          expect(failed.writes).toEqual([]);
        }
      },
    );
    it("preflight only probes", () => {
      const r = go({ env, args: ["--preflight"] });
      expect(r.code, r.err + r.out).toBe(0);
      expect(called(r.log, "shared ")).toEqual([`shared ${env} --probe`]);
      expect(targetsRun(r.log)).toEqual([]);
      expect(marks(r.log)).toEqual([]);
    });
  });
  it.each(["before", "after"] as const)(
    "records interruption %s App promotion and repairs forward at the same tag",
    (interruptApp) => {
      const failed = go({
        interruptApp,
        doChange: true,
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(failed.code).not.toBe(0);
      expect(failed.versions).toContain(`scheduler: ${TAG}`);
      expect(failed.versions).toContain(
        `shared-app: failed; live ${interruptApp === "before" ? OLD : TAG}`,
      );
      expect(marks(failed.log)).toEqual([]);
      expect(wakes(failed.log)).toEqual([]);
      expect(rolledBack(failed.log)).toEqual([]);
      expect(failed.writes).toEqual([]);
      const tags: Record<string, string> =
        interruptApp === "before"
          ? { scheduler: TAG }
          : { scheduler: TAG, "shared-app": TAG };
      const repaired = go({ tags, env_: { GITHUB_RUN_ATTEMPT: "3" } });
      expect(repaired.code, repaired.err).toBe(0);
      expect(repaired.versions).toContain(`scheduler: ${TAG}`);
      expect(repaired.versions).toContain(`shared-app: ${TAG}`);
      expect(rolledBack(repaired.log)).toEqual([]);
      expect(marks(repaired.log)).toHaveLength(1);
      expect(wakes(repaired.log)).toHaveLength(1);
    },
  );
  it.each(["shared-app", "scheduler"])(
    "refuses to downgrade prod after %s promotion",
    (worker) => {
      const stale = go({ tags: { [worker]: "v1.10.0" } });
      expect(stale.code).not.toBe(0);
      expect(stale.err).toContain("refusing downgrade");
      expect(targetsRun(stale.log)).toEqual([]);
      expect(stale.writes).toEqual([]);
      const retry = go({
        tags: { [worker]: TAG },
        failPromote: ["provisioning"],
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(retry.code).not.toBe(0);
      expect(retry.out).toContain("Repair forward");
      expect(rolledBack(retry.log)).toEqual([]);
      expect(marks(retry.log)).toEqual([]);
      expect(wakes(retry.log)).toEqual([]);
    },
  );
  it("reports a stale App read-back alongside the promoted scheduler", () => {
    const r = go({ tags: { "shared-app": OLD } });
    expect(r.code).not.toBe(0);
    expect(r.versions).toContain(`shared-app: attempted ${TAG}; live ${OLD}`);
    expect(r.versions).toContain(`scheduler: ${TAG}`);
    expect(marks(r.log)).toEqual([]);
    expect(wakes(r.log)).toEqual([]);
  });
  it("the same call sequence on staging and prod, apart from names", () => {
    const seq = (env: Env) => {
      const r = go({ env });
      expect(r.err).not.toContain("UNSTUBBED");
      expect(r.code, r.err + r.out).toBe(0);
      expect(r.all).not.toContain("UNSTUBBED");
      const all = r.log.map(norm);
      // The isolated red-line Worker and the staging-only mcp-gateway probe
      // (prod leaves mcp_gateway_deploy off by default) are staging's alone.
      const own = /redline|mcp-gateway\/settings/;
      if (env === "prod") expect(all.filter((l) => own.test(l))).toEqual([]);
      const lines = all.filter((l) => !own.test(l));
      if (env === "prod") {
        const start = lines.indexOf("worker-tag ENV scheduler");
        expect(start).toBeGreaterThan(0);
        expect(lines.splice(start, 6).map((l) => l.split(" ")[0])).toEqual([
          "worker-tag",
          "curl",
          "curl",
          "worker-tag",
          "curl",
          "curl",
        ]);
      }
      // The upload wave runs in parallel: its lines are a set, the rest an order.
      const from = lines.findIndex((l) =>
        /^(target |pnpm --filter @oa\/provisioning\.\.\. build)/.test(l),
      );
      const to = lines.findIndex((l) => l.startsWith("rollback-read "));
      expect(from).toBeGreaterThan(0);
      expect(to).toBeGreaterThan(from);
      return {
        before: lines.slice(0, from),
        wave: lines.slice(from, to).sort(),
        after: lines.slice(to),
      };
    };
    const s = seq("staging");
    const p = seq("prod");
    expect(p.before).toEqual(s.before);
    expect(p.wave).toEqual(s.wave);
    expect(p.after).toEqual(s.after);
    // And it is the whole release, in order: the read-only checks (including
    // the 8 optional auth-broker sign-in secret presence lookups), then the
    // Durable Object class check, before anything is prepared.
    expect(s.before.map((l) => l.split(" ")[0])).toEqual([
      "pnpm",
      "hosted-constants",
      "deploy-token-identity",
      "hosted-resource-ids",
      "provapi-token-verify",
      ...Array(8).fill("curl"),
      "shared",
      "do-class-check",
      "shared",
    ]);
    expect(
      s.before
        .slice(5, 13)
        .every((l) => l.includes("/workers/scripts/oa-X-auth-broker/secrets/")),
    ).toBe(true);
    // Then the rollback targets, read once per Worker (prepare, read-only),
    // before the first promote.
    expect(
      s.after.slice(0, 8).map((l) => l.split(" ").slice(0, 3).join(" ")),
    ).toEqual(
      [
        "auth-broker",
        "directory-broker",
        "billing",
        "inventory",
        "provisioner",
        "provisioning",
        "dispatch",
        "scheduler",
      ].map((w) => `rollback-read ENV ${w}`),
    );
    s.after.splice(0, 8);
    p.after.splice(0, 8);
    // The provisioning build and the 10 targets (every one but the zones, the scheduler in).
    expect(s.wave).toHaveLength(11);
    expect(s.wave).toContain("target ENV scheduler");
    // Then one promote per Worker in dependency order, the inventory's
    // cleanup, the zones, the scheduler last, then the final check.
    const after = s.after.map((l) => l.split(" ").slice(0, 3).join(" "));
    const order = [
      "promote ENV auth-broker",
      "promote ENV directory-broker",
      "promote ENV billing",
      "promote ENV inventory",
      "promote ENV provisioner",
      "promote ENV provisioning",
      "promote ENV dispatch",
      "post-promote ENV inventory",
      "zones ENV apply",
      "promote ENV scheduler",
    ];
    expect(after.slice(0, order.length)).toEqual(order);
    const rest = s.after.slice(order.length);
    const idx = (re: RegExp) => rest.findIndex((l) => re.test(l));
    // The post-promote checks of the Workers that need the live state.
    expect(rest.slice(0, 5)).toEqual([
      "post-promote ENV billing",
      "post-promote ENV provisioner",
      "post-promote ENV provisioning",
      "post-promote ENV dispatch",
      "post-promote ENV scheduler",
    ]);
    expect(
      idx(/\/workers\/scripts\/oa-X-auth-broker\/deployments/),
    ).toBeGreaterThan(2);
    expect(
      idx(/^WRITE POST d1 platform INSERT INTO platform_state/),
    ).toBeGreaterThan(idx(/\/workers\/scripts\/oa-X-provisioning\/versions/));
    expect(idx(/^fleet-wake-capable /)).toBeGreaterThan(
      idx(/^WRITE POST d1 platform INSERT/),
    );
    expect(idx(/^WRITE POST .*\/queues\/.*\/messages/)).toBeGreaterThan(
      idx(/^fleet-wake-capable /),
    );
    expect(rest.at(-1)).toBe("deploy-token-expiry ENV");
  });

  describe("the isolated red-line Worker, staging only", () => {
    const own = (log: string[]) =>
      log.filter((l) => /^(redline-app|verify-redline) /.test(l));
    it("is probed before anything is prepared, then deployed and read back before the release is marked verified", () => {
      const r = go({ env: "staging" });
      expect(r.code, r.err).toBe(0);
      expect(own(r.log)).toEqual([
        "redline-app staging --probe",
        "redline-app staging --prepare",
        "redline-app staging --release",
        "verify-redline --after",
      ]);
      const at = (l: string) => r.log.indexOf(l);
      const first = (re: RegExp) => r.log.findIndex((l) => re.test(l));
      expect(at("redline-app staging --probe")).toBeLessThan(first(/^target /));
      expect(at("redline-app staging --release")).toBeGreaterThan(
        at("shared staging --release"),
      );
      const read = first(/scripts\/oa-s-redline-app\/deployments/);
      expect(read).toBeGreaterThan(at("redline-app staging --release"));
      expect(at("verify-redline --after")).toBeGreaterThan(read);
      expect(
        first(/^WRITE POST d1 platform INSERT INTO platform_state/),
      ).toBeGreaterThan(at("verify-redline --after"));
      expect(r.versions).toContain(`redline-app: ${TAG}`);
      expect(go().versions?.join("|")).not.toContain("redline-app");
    });
    it.each(["--probe", "--prepare", "--release", "verify"] as const)(
      "%s failing never marks the release verified or wakes the fleet",
      (failRedline) => {
        const r = go({ env: "staging", failRedline });
        expect(r.code).not.toBe(0);
        expect(marks(r.log)).toEqual([]);
        expect(wakes(r.log)).toEqual([]);
        const early = failRedline === "--probe" || failRedline === "--prepare";
        expect(targetsRun(r.log).length === 0).toBe(early);
        if (early) expect(r.writes).toEqual([]);
      },
    );
    it("a stale read-back fails the release", () => {
      const r = go({ env: "staging", tags: { "redline-app": OLD } });
      expect(r.code).not.toBe(0);
      expect(r.versions).toContain(
        `redline-app: attempted ${TAG}; live ${OLD}`,
      );
      expect(own(r.log)).not.toContain("verify-redline --after");
      expect(marks(r.log)).toEqual([]);
    });
  });

  describe("prepare: every Worker is uploaded, none promoted", () => {
    it("uploads each target once, with the mode, the versions dir and one nonce for the run; nothing live runs before the first promote", () => {
      const r = go();
      expect(r.code, r.err).toBe(0);
      expect(targetsRun(r.log).sort()).toEqual(
        FULL.split(",")
          .filter((t) => t !== "zones")
          .sort(),
      );
      const firstPromote = r.log.findIndex((l) => l.startsWith("promote "));
      const before = r.log.slice(0, firstPromote);
      for (const live of [
        "zones ",
        "post-promote ",
        "rollback ",
        "fleet-wake-capable",
        "fleet-wake ",
      ])
        expect(called(before, live), live).toEqual([]);
      expect(
        before.filter((l) => l.startsWith("WRITE POST d1 platform INSERT")),
      ).toEqual([]);
      expect(before.filter((l) => /^WRITE POST .*\/messages/.test(l))).toEqual(
        [],
      );
      // Upload mode and one nonce, the same for every target of one run.
      const nonces = new Set<string>();
      for (const t of FULL.split(",").filter((x) => x !== "zones")) {
        const e = r.targetEnv(t);
        expect(e.DEPLOY_MODE, t).toBe("upload");
        expect(e.VERSIONS_DIR_SET, t).toBe("1");
        expect(e.RELEASE_NONCE, t).toMatch(/^[A-Za-z0-9._-]{8,60}$/);
        nonces.add(e.RELEASE_NONCE as string);
      }
      expect(nonces.size).toBe(1);
      // A second run has its own.
      const again = go();
      expect(again.targetEnv("dispatch").RELEASE_NONCE).not.toBe(
        [...nonces][0],
      );
      clean(r);
    });

    it("a failing upload promotes nothing, and says what is live", () => {
      const r = go({ failTargets: ["dispatch"] });
      expect(r.code).not.toBe(0);
      expect(promoted(r.log)).toEqual([]);
      expect(called(r.log, "zones ")).toEqual([]);
      expect(r.versions).toContain(`dispatch: failed; live ${OLD}`);
      expect(marks(r.log)).toEqual([]);
    });

    it("the scheduler uploads in the wave, with the smoke secrets it alone sees", () => {
      const r = go({
        env_: {
          FLEET_SMOKE_TOKEN: "smoke-tok",
          FLEET_SMOKE_SHARE_TO: "a@b.co",
        },
      });
      expect(r.code, r.err).toBe(0);
      expect(r.targetEnv("scheduler").FLEET_SMOKE_TOKEN).toBe("smoke-tok");
      expect(r.targetEnv("auth-broker").FLEET_SMOKE_TOKEN).toBe("");
    });
  });

  describe("promote: one step per Worker, in dependency order", () => {
    it("promotes the id each upload left, in the stated order, the scheduler last, then the final check", () => {
      const r = go();
      expect(r.code, r.err).toBe(0);
      expect(promoted(r.log)).toEqual(PROMOTE_ORDER);
      for (const w of PROMOTE_ORDER)
        expect(r.log).toContain(`promote prod ${w} ${vid(w)}`);
      // The cleanup of the inventory is after the inventory's promote, before the zones.
      const at = (l: string) => r.log.indexOf(l);
      expect(at("post-promote prod inventory")).toBeGreaterThan(
        at(`promote prod dispatch ${vid("dispatch")}`),
      );
      expect(at("post-promote prod inventory")).toBeLessThan(
        r.log.findIndex((l) => l.startsWith("zones ")),
      );
      expect(r.log.findIndex((l) => l.startsWith("zones "))).toBeLessThan(
        at(`promote prod scheduler ${vid("scheduler")}`),
      );
      // The final check comes after the last promote.
      expect(
        r.log.findIndex((l) => /\/oa-p-auth-broker\/deployments/.test(l)),
      ).toBeGreaterThan(at(`promote prod scheduler ${vid("scheduler")}`));
      expect(marks(r.log)).toHaveLength(1);
      expect(wakes(r.log)).toHaveLength(1);
      expect(rolledBack(r.log)).toEqual([]);
      clean(r);
    });

    it("without billing: seven Workers, billing neither uploaded nor promoted", () => {
      const r = go({ targets: NOBILLING });
      expect(r.code, r.err).toBe(0);
      expect(promoted(r.log)).toEqual(
        PROMOTE_ORDER.filter((w) => w !== "billing"),
      );
      expect(targetsRun(r.log)).not.toContain("billing");
    });

    it("prints the promote window and adds it to the step summary", () => {
      const summary = join(
        mkdtempSync(join(tmpdir(), "oa-summary-")),
        "summary.md",
      );
      const r = go({ env_: { GITHUB_STEP_SUMMARY: summary } });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toMatch(
        /^promote window: \d+ s \(first versions deploy to last promote end\)$/m,
      );
      expect(readFileSync(summary, "utf8")).toMatch(
        /promote window: \d+ s \(first versions deploy to last promote end\)/,
      );
    });

    it("the window is printed when a promote fails too", () => {
      const r = go({ failPromote: ["directory-broker"] });
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(
        /^promote window: \d+ s \(first versions deploy to last promote end\)$/m,
      );
    });

    it("the Workers' promoted tag is what the versions file says, and the rest says the id it uploaded", () => {
      const r = go();
      expect(r.versions).toEqual(
        [...FULL.split(","), "shared-app"].map((t) => `${t}: ${TAG}`),
      );
      const f = go({ failZones: true });
      expect(f.versions).toContain(`zones: failed`);
      expect(f.versions).toContain(`scheduler: uploaded ${vid("scheduler")}`);
      expect(f.versions).toContain(`dispatch: ${TAG}`);
    });
  });

  describe("recovery between promotes", () => {
    const recover = (o: Opts) => go({ env: "staging", ...o });
    it("attempt 1: a failed promote rolls nothing back, names who is promoted and who is not, and says the rerun finishes forward", () => {
      const r = recover({
        failPromote: ["provisioner"],
        env_: { GITHUB_RUN_ATTEMPT: "1" },
      });
      expect(r.code).toBe(1);
      expect(promoted(r.log)).toEqual([
        "auth-broker",
        "directory-broker",
        "billing",
        "inventory",
        "provisioner",
      ]);
      expect(rolledBack(r.log)).toEqual([]);
      expect(r.all).toContain("the rerun finishes forward");
      expect(r.all).toMatch(
        /promoted: auth-broker directory-broker billing inventory/,
      );
      expect(r.all).toMatch(
        /not promoted: provisioner provisioning dispatch scheduler/,
      );
      expect(called(r.log, "zones ")).toEqual([]);
      expect(marks(r.log)).toEqual([]);
      expect(r.versions).toContain(`billing: ${TAG}`);
      expect(r.versions).toContain(`provisioner: failed; live ${OLD}`);
      expect(r.versions).toContain(
        `provisioning: uploaded ${vid("provisioning")}`,
      );
    });

    it("attempt 2: it rolls back every Worker promoted in this attempt, in reverse order, the failed one first", () => {
      const r = recover({
        failPromote: ["provisioner"],
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).toEqual([
        "provisioner",
        "inventory",
        "billing",
        "directory-broker",
        "auth-broker",
      ]);
      expect(r.versions).toContain(`billing: rolled back to ${OLD}`);
      expect(r.versions).toContain(`auth-broker: rolled back to ${OLD}`);
      expect(r.versions).toContain(
        `provisioning: uploaded ${vid("provisioning")}`,
      );
      expect(called(r.log, "zones ")).toEqual([]);
      expect(marks(r.log)).toEqual([]);
    });

    it("takes each Worker's rollback target in prepare: one read per Worker, after the uploads and before the first promote", () => {
      const r = recover({ env_: { GITHUB_RUN_ATTEMPT: "1" } });
      expect(r.code, r.err).toBe(0);
      const reads = called(r.log, "rollback-read ").map((l) => l.split(" ")[2]);
      expect(reads.sort()).toEqual([...PROMOTE_ORDER].sort());
      const firstPromote = r.log.findIndex((l) => l.startsWith("promote "));
      const lastRead = r.log
        .map((l) => l.startsWith("rollback-read "))
        .lastIndexOf(true);
      const lastUpload = r.log
        .map((l) => l.startsWith("target "))
        .lastIndexOf(true);
      expect(lastRead).toBeLessThan(firstPromote);
      expect(lastRead).toBeGreaterThan(lastUpload);
      expect(called(r.log, "rollback ")).toEqual([]);
    });

    it("attempt 2: a positive read rolls back to exactly the recorded version and tag", () => {
      const r = recover({
        failPromote: ["billing"],
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(called(r.log, "rollback ")).toEqual([
        `rollback staging billing aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa ${OLD}`,
        `rollback staging directory-broker aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa ${OLD}`,
        `rollback staging auth-broker aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa ${OLD}`,
      ]);
    });

    it("attempt 2: a Worker promoted in attempt 1 (its live version carries the tag) is rolled back too, strictly in reverse dependency order", () => {
      const r = recover({
        failPromote: ["billing"],
        tags: { dispatch: TAG, inventory: TAG },
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).toEqual([
        "dispatch",
        "inventory",
        "billing",
        "directory-broker",
        "auth-broker",
      ]);
    });

    it("attempt 1 promoted three and failed; attempt 2 promotes one and fails: all four roll back in strict reverse dependency order, none to the release's own tag", () => {
      // Live on the tag from attempt 1: billing, inventory and (below) the
      // failed Worker's neighbours; attempt 2 promotes auth-broker, then
      // directory-broker fails.
      const r = recover({
        failPromote: ["directory-broker"],
        tags: { billing: TAG, inventory: TAG },
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).toEqual([
        "inventory",
        "billing",
        "directory-broker",
        "auth-broker",
      ]);
      const calls = called(r.log, "rollback ");
      expect(calls).toHaveLength(4);
      for (const c of calls) {
        const [, , , id, tag] = c.split(" ");
        expect(tag, c).not.toBe(TAG);
        expect(tag, c).toMatch(/^v\d+\.\d+\.\d+$/);
        expect(id, c).toMatch(/^[0-9a-f-]{36}$/);
      }
    });

    it("attempt 2: failing during upload_wave rolls back Workers already live on DEPLOY_TAG from attempt 1", () => {
      const r = recover({
        failTargets: ["billing"],
        tags: { "auth-broker": TAG, "directory-broker": TAG },
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).toEqual(["directory-broker", "auth-broker"]);
      expect(r.versions).toContain(`directory-broker: rolled back to ${OLD}`);
      expect(r.versions).toContain(`auth-broker: rolled back to ${OLD}`);
      expect(called(r.log, "promote ")).toEqual([]);
    });

    it("attempt 2: failing during upload_wave with an unknown .prev reports ROLLBACK INCOMPLETE", () => {
      const r = recover({
        failTargets: ["billing"],
        tags: { "auth-broker": TAG },
        unknownRollback: { "auth-broker": "deployments read failed" },
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).toEqual([]);
      expect(r.all).toContain("ROLLBACK INCOMPLETE");
      expect(r.all).toContain(
        "auth-broker: rollback target unknown; left as is",
      );
    });

    it("attempt 2: one of those with no positive read is left as is and said; the run still fails", () => {
      const r = recover({
        failPromote: ["billing"],
        tags: { dispatch: TAG },
        unknownRollback: { dispatch: "deployments read failed" },
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).not.toContain("dispatch");
      expect(r.all).toContain("dispatch: rollback target unknown; left as is");
    });

    it("attempt 2: this attempt's own promotes are rolled back even when the live tag can't be read", () => {
      const r = recover({
        failPromote: ["billing"],
        failWorkerTag: true,
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).toEqual([
        "billing",
        "directory-broker",
        "auth-broker",
      ]);
    });

    it("attempt 2: the failed-promote Worker with a known target is rolled back to it; with an unknown one nothing changes and it is said", () => {
      const known = recover({
        failPromote: ["provisioner"],
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(rolledBack(known.log)[0]).toBe("provisioner");
      expect(called(known.log, "rollback staging provisioner ")).toEqual([
        `rollback staging provisioner aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa ${OLD}`,
      ]);
      const unknown = recover({
        failPromote: ["provisioner"],
        unknownRollback: { provisioner: "version aaaaaaaa read failed" },
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(unknown.code).toBe(1);
      expect(rolledBack(unknown.log)).not.toContain("provisioner");
      expect(unknown.all).toContain(
        "provisioner: rollback target unknown; left as is",
      );
    });

    it("attempt 2: an unknown target (a failed deployments read) changes nothing for that Worker, is logged, and the run still fails", () => {
      const r = recover({
        failPromote: ["provisioner"],
        unknownRollback: { provisioner: "deployments read failed" },
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      // The Worker whose promote failed is covered too: nothing for it.
      expect(rolledBack(r.log)).toEqual([
        "inventory",
        "billing",
        "directory-broker",
        "auth-broker",
      ]);
      expect(r.all).toContain(
        "rollback skipped for provisioner: previous release unknown (deployments read failed)",
      );
      expect(r.versions).not.toContain(`provisioner: rolled back to ${OLD}`);
      expect(r.versions).toContain(`billing: rolled back to ${OLD}`);
    });

    it("attempt 2: a Worker with a missing tag is skipped the same way, a promoted one included", () => {
      const r = recover({
        failPromote: ["provisioner"],
        unknownRollback: {
          billing: "version aaaaaaaa tag 'missing' is not a release tag",
        },
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).toEqual([
        "provisioner",
        "inventory",
        "directory-broker",
        "auth-broker",
      ]);
      expect(r.all).toContain(
        "rollback skipped for billing: previous release unknown (version aaaaaaaa tag 'missing' is not a release tag)",
      );
      expect(r.versions).toContain(`billing: ${TAG}`);
    });

    it("an unknown read does not stop attempt 1 or the run: nothing is rolled back there anyway", () => {
      const r = recover({
        unknownRollback: { scheduler: "no earlier release version found" },
        env_: { GITHUB_RUN_ATTEMPT: "1" },
      });
      expect(r.code, r.err).toBe(0);
      expect(rolledBack(r.log)).toEqual([]);
    });

    it("a rollback that fails is said loudly, with every Worker's live tag, the others are still rolled back, and the run fails", () => {
      const r = recover({
        failPromote: ["dispatch"],
        failRollback: ["billing"],
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).toHaveLength(7);
      expect(r.all).toContain("ROLLBACK FAILED");
      expect(r.all).toMatch(/oa-s-billing[^\n]*v1\.2\.3|billing[^\n]*v1\.2\.3/);
      expect(r.versions).toContain(`billing: failed; live ${TAG}`);
      expect(r.versions).toContain(`auth-broker: rolled back to ${OLD}`);
    });

    it("the scheduler is in the loop: its failure rolls back the seven before it and the scheduler itself", () => {
      const r = recover({
        failPromote: ["scheduler"],
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(rolledBack(r.log)).toEqual([
        "scheduler",
        "dispatch",
        "provisioning",
        "provisioner",
        "inventory",
        "billing",
        "directory-broker",
        "auth-broker",
      ]);
      expect(marks(r.log)).toEqual([]);
    });

    const SEVEN = [
      "dispatch",
      "provisioning",
      "provisioner",
      "inventory",
      "billing",
      "directory-broker",
      "auth-broker",
    ];
    it("a failed inventory cleanup is recovered like a failed promote: attempt 2 rolls the seven back, attempt 1 finishes forward", () => {
      const a2 = recover({
        failPost: ["inventory"],
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(a2.code).toBe(1);
      expect(rolledBack(a2.log)).toEqual(SEVEN);
      expect(called(a2.log, "zones ")).toEqual([]);
      expect(promoted(a2.log)).not.toContain("scheduler");
      const a1 = recover({
        failPost: ["inventory"],
        env_: { GITHUB_RUN_ATTEMPT: "1" },
      });
      expect(a1.code).toBe(1);
      expect(rolledBack(a1.log)).toEqual([]);
      expect(a1.all).toContain("the rerun finishes forward");
    });

    it("a failed zones apply before the scheduler is recovered the same way", () => {
      const a2 = recover({
        failZones: true,
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(a2.code).toBe(1);
      expect(rolledBack(a2.log)).toEqual(SEVEN);
      expect(promoted(a2.log)).not.toContain("scheduler");
      const a1 = recover({
        failZones: true,
        env_: { GITHUB_RUN_ATTEMPT: "1" },
      });
      expect(a1.code).toBe(1);
      expect(rolledBack(a1.log)).toEqual([]);
      expect(a1.all).toContain("the rerun finishes forward");
    });

    it("an incomplete rollback says so in the log and the step summary, naming every Worker left as is with its live state, and never claims it rolled back", () => {
      const summary = join(
        mkdtempSync(join(tmpdir(), "oa-summary-")),
        "summary.md",
      );
      const r = recover({
        failPromote: ["dispatch"],
        failRollback: ["billing"],
        unknownRollback: { inventory: "deployments read failed" },
        env_: { GITHUB_RUN_ATTEMPT: "2", GITHUB_STEP_SUMMARY: summary },
      });
      expect(r.code).toBe(1);
      const text = readFileSync(summary, "utf8");
      for (const t of [r.all, text]) {
        expect(t).toContain("ROLLBACK INCOMPLETE");
        expect(t).toMatch(/billing[^\n]*live/);
        expect(t).toMatch(/inventory[^\n]*live/);
      }
      expect(r.all).not.toContain("promotes were rolled back");
    });

    it("a Worker whose live tag can't be read is left as is and makes the rollback INCOMPLETE, named, in the log and the step summary", () => {
      const summary = join(
        mkdtempSync(join(tmpdir(), "oa-summary-")),
        "summary.md",
      );
      // Attempt 1 promoted through inventory; attempt 2 promotes two Workers
      // and fails at billing. Inventory's live tag can't be read.
      const r = recover({
        failPromote: ["billing"],
        tags: { inventory: TAG },
        failWorkerTagFor: ["inventory"],
        env_: { GITHUB_RUN_ATTEMPT: "2", GITHUB_STEP_SUMMARY: summary },
      });
      expect(r.code).toBe(1);
      // No write for inventory; the known Workers are still rolled back.
      expect(rolledBack(r.log)).toEqual([
        "billing",
        "directory-broker",
        "auth-broker",
      ]);
      const text = readFileSync(summary, "utf8");
      for (const t of [r.all, text]) {
        expect(t).toContain("ROLLBACK INCOMPLETE");
        expect(t).toContain("inventory: live release unreadable; left as is");
      }
      expect(r.all).not.toContain("promotes were rolled back");
    });

    it("a complete rollback says so, and no INCOMPLETE line is printed", () => {
      const r = recover({
        failPromote: ["dispatch"],
        env_: { GITHUB_RUN_ATTEMPT: "2" },
      });
      expect(r.code).toBe(1);
      expect(r.all).not.toContain("ROLLBACK INCOMPLETE");
      expect(r.all).toContain("promotes were rolled back");
    });

    it("a failed final check finishes forward: no rollback", () => {
      const r = recover({ wakeFail: true, env_: { GITHUB_RUN_ATTEMPT: "2" } });
      expect(r.code).not.toBe(0);
      expect(rolledBack(r.log)).toEqual([]);
    });
  });

  describe("the kept promote configs (ids only) are removed by the EXIT trap, whatever the exit", () => {
    // A leftover in the checkout, as an upload leaves it for the promote.
    const keep = () => {
      const files = ["auth-broker", "scheduler"].map((a) =>
        join(root, "apps", a, "wrangler.promote.jsonc"),
      );
      for (const f of files) writeFileSync(f, '{"name": "kept"}');
      return files;
    };
    const gone = (files: string[]) => {
      for (const f of files) expect(existsSync(f), f).toBe(false);
    };
    afterEach(() => {
      for (const a of ["auth-broker", "scheduler"])
        rmSync(join(root, "apps", a, "wrangler.promote.jsonc"), {
          force: true,
        });
    });

    it("after a green run", () => {
      const files = keep();
      const r = go();
      expect(r.code, r.err).toBe(0);
      gone(files);
    });
    it("after a failed upload, a failed promote, a failed rollback and a failed final check", () => {
      for (const o of [
        { failTargets: ["dispatch"] },
        { failPromote: ["billing"] },
        {
          failPromote: ["billing"],
          failRollback: ["auth-broker"],
          env_: { GITHUB_RUN_ATTEMPT: "2" },
        },
        { wakeFail: true },
        { doReadError: true },
      ] as Opts[]) {
        const files = keep();
        const r = go(o);
        expect(r.code, JSON.stringify(o)).not.toBe(0);
        gone(files);
      }
    });
    it("after a drill fault, and a preflight", () => {
      for (const o of [
        {
          env: "staging",
          env_: { DRILL_FAULT: "start", GITHUB_RUN_ATTEMPT: "1" },
        },
        {
          env: "staging",
          env_: { DRILL_FAULT: "upload:last", GITHUB_RUN_ATTEMPT: "1" },
        },
        { args: ["--preflight"] },
      ] as Opts[]) {
        const files = keep();
        go(o);
        gone(files);
      }
    });
  });

  describe("a Durable Object class change", () => {
    const LINE =
      "DO class change in oa-p-provisioner: this release deploys in order (no prepare)";
    const NOPREP = FULL.split(",").filter((t) => t !== "zones");

    it("prints the line, with both migration tags, and takes the in-order path to a green run", () => {
      const r = go({ doChange: true });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain(LINE);
      expect(r.out).toContain("live migration tag none, this release v1");
      // Read-only first: the check ran once, with the env.
      expect(called(r.log, "do-class-check")).toEqual(["do-class-check prod"]);
    });

    it("deploys in order: wrangler deploy (no versions upload), no prepare and no promote, then zones, the scheduler last, the same final check", () => {
      const r = go({
        doChange: true,
        env_: {
          FLEET_SMOKE_TOKEN: "smoke-tok",
          FLEET_SMOKE_SHARE_TO: "a@b.co",
        },
      });
      expect(r.code, r.err).toBe(0);
      expect(targetsRun(r.log).sort()).toEqual(
        NOPREP.filter(() => true).sort(),
      );
      for (const t of NOPREP) {
        const e = r.targetEnv(t);
        // Today's mode: DEPLOY_MODE unset, so wrangler deploy plus secret puts.
        expect(e.DEPLOY_MODE, t).toBe("");
        expect(e.RELEASE_NONCE, t).toBe("");
        expect(e.VERSIONS_DIR_SET, t).toBe("");
      }
      expect(promoted(r.log)).toEqual([]);
      expect(called(r.log, "post-promote ")).toEqual([]);
      expect(called(r.log, "rollback")).toEqual([]);
      const at = (l: string) => r.log.indexOf(l);
      const zones = r.log.findIndex((l) => l.startsWith("zones "));
      const last = r.log.findIndex((l) => l === "target prod scheduler");
      expect(zones).toBeGreaterThan(-1);
      for (const t of NOPREP.filter((x) => x !== "scheduler"))
        expect(at(`target prod ${t}`), t).toBeLessThan(zones);
      expect(last).toBeGreaterThan(zones);
      // The same final check, after the scheduler.
      expect(marks(r.log)).toHaveLength(1);
      expect(wakes(r.log)).toHaveLength(1);
      expect(
        r.log.findIndex((l) => l.startsWith("fleet-wake-capable ")),
      ).toBeGreaterThan(last);
      expect(r.versions).toEqual(
        [...FULL.split(","), "shared-app"].map((t) => `${t}: ${TAG}`),
      );
      // The canary smoke's secrets reach the scheduler alone, as before.
      expect(r.targetEnv("scheduler").FLEET_SMOKE_TOKEN).not.toBe("");
      expect(r.targetEnv("billing").FLEET_SMOKE_TOKEN).toBe("");
    });

    it("a failed in-order Worker stops the release, with no rollback and no final check", () => {
      const r = go({ doChange: true, failTargets: ["dispatch"] });
      expect(r.code).not.toBe(0);
      expect(called(r.log, "zones ")).toEqual([]);
      expect(marks(r.log)).toEqual([]);
      expect(rolledBack(r.log)).toEqual([]);
      expect(r.versions?.join("|")).toMatch(/dispatch: failed/);
    });

    it("no change takes the prepare and promote path: uploads, then one promote per Worker", () => {
      const r = go();
      expect(r.code, r.err).toBe(0);
      expect(r.out).not.toContain("DO class change");
      expect(r.targetEnv("provisioner").DEPLOY_MODE).toBe("upload");
      expect(promoted(r.log)).toEqual(PROMOTE_ORDER);
      expect(called(r.log, "do-class-check")).toEqual(["do-class-check prod"]);
    });

    it("a read error fails the run before anything: it never picks a path", () => {
      const r = go({ doReadError: true });
      expect(r.code).toBe(1);
      expect(r.err).toContain("can't read its deployments");
      expect(r.out).not.toContain("DO class change");
      expect(targetsRun(r.log)).toEqual([]);
      expect(promoted(r.log)).toEqual([]);
      expect(r.writes).toEqual([]);
    });

    it("the preflight: a change is reported and the preflight passes (it only reads); a read error fails it", () => {
      const c = go({ args: ["--preflight"], doChange: true });
      expect(c.code, c.err).toBe(0);
      expect(c.out).toContain(LINE);
      expect(c.writes).toEqual([]);
      expect(targetsRun(c.log)).toEqual([]);
      const e = go({ args: ["--preflight"], doReadError: true });
      expect(e.code).toBe(1);
      expect(e.writes).toEqual([]);
    });
  });

  it("hands each target this commit's own files, one scoped secret and VERIFY_ONLY off", () => {
    const r = go({
      env_: {
        FLEET_SMOKE_TOKEN: "smoke-tok",
        FLEET_SMOKE_SHARE_TO: "a@b.co",
        VERIFY_ONLY: "1",
      },
    });
    expect(r.code, r.err).toBe(0);
    const t = r.targetEnv("platform-db");
    expect(t.MAIN_MIGRATION_LOCK).toBe(
      join(root, "apps/platform-db/migration-lock.json"),
    );
    expect(t.MAIN_BILLING_MIGRATION_LOCK).toBe(
      join(root, "apps/billing/migration-lock.json"),
    );
    expect(t.BROKER_PIN_FILE).toBe(join(root, "packages/provision/src/wfp.ts"));
    expect(t.VERIFY_ONLY).toBe("");
    expect(t.DEPLOY_ENVIRONMENT).toBe("hosted-prod-deploy");
    expect(t.DEPLOY_TAG).toBe(TAG);
    expect(t.ALLOW_INVITE).toBe("1");
    expect(t.ALLOW_SIGNUPS).toBe("");
    // The canary smoke's two secrets reach the scheduler alone.
    expect(r.targetEnv("auth-broker").FLEET_SMOKE_TOKEN).toBe("");
    expect(r.targetEnv("scheduler").FLEET_SMOKE_TOKEN).toBe("smoke-tok");
    expect(r.targetEnv("scheduler").FLEET_SMOKE_SHARE_TO).toBe("a@b.co");
    // provisioning's build ran first and is not run again.
    expect(r.targetEnv("provisioning").PROVISIONING_BUILT).toBe("1");
    const s = go({ env: "staging" });
    expect(s.targetEnv("platform-db").ALLOW_SIGNUPS).toBe("1");
    expect(s.targetEnv("platform-db").ALLOW_INVITE).toBe("");
    expect(s.targetEnv("platform-db").DEPLOY_ENVIRONMENT).toBe(
      "hosted-staging-deploy",
    );
  });

  it("writes one line per target to WORKER_VERSIONS_FILE: the tag when promoted", () => {
    const r = go();
    expect(r.code, r.err).toBe(0);
    expect(r.versions).toEqual(
      [...FULL.split(","), "shared-app"].map((t) => `${t}: ${TAG}`),
    );
  });

  it("writes failed and not started to WORKER_VERSIONS_FILE when a target fails", () => {
    const r = go({ failTargets: ["provisioner"] });
    expect(r.code).not.toBe(0);
    const v = Object.fromEntries(
      (r.versions ?? []).map(
        (l) =>
          [l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2)] as [
            string,
            string,
          ],
      ),
    );
    expect(Object.keys(v)).toEqual([...FULL.split(","), "shared-app"]);
    // A Worker that failed or did not start also says what is live there now;
    // zones is no Worker.
    expect(v.provisioner).toBe(`failed; live ${OLD}`);
    for (const t of ["dispatch", "scheduler"])
      expect(v[t]).toBe(`not started; live ${OLD}`);
    expect(v.zones).toBe("not started");
    expect(r.versions).toContain(`platform-db: ${TAG}`);
    // Nothing after the upload wave ran.
    expect(called(r.log, "zones ")).toEqual([]);
    expect(promoted(r.log)).toEqual([]);
    expect(marks(r.log)).toEqual([]);
    expect(wakes(r.log)).toEqual([]);
  });

  it("an unreadable live version is written as such and never changes the exit code", () => {
    const a = go({ env: "staging", failTargets: ["provisioner"] });
    const b = go({
      env: "staging",
      failTargets: ["provisioner"],
      failWorkerTag: true,
    });
    expect(b.code).toBe(a.code);
    expect(b.code).not.toBe(0);
    expect(b.versions).toContain("provisioner: failed; live unreadable");
    expect(b.versions).toContain("dispatch: not started; live unreadable");
    expect(b.versions).toContain(`platform-db: ${TAG}`);
  });

  it("a failing zones step stops before the scheduler's promote and the final step", () => {
    const r = go({ failZones: true });
    expect(r.code).not.toBe(0);
    expect(promoted(r.log)).not.toContain("scheduler");
    expect(marks(r.log)).toEqual([]);
    expect(wakes(r.log)).toEqual([]);
    expect(r.versions).toContain("zones: failed");
    // Uploaded and verified, not promoted: its version id is the status.
    expect(r.versions).toContain(`scheduler: uploaded ${vid("scheduler")}`);
    // A full deploy that fails still reports the token's end date.
    expect(called(r.log, "deploy-token-expiry")).toHaveLength(1);
  });

  it("a failing scheduler promote leaves no mark and no wake", () => {
    const r = go({ failPromote: ["scheduler"] });
    expect(r.code).not.toBe(0);
    expect(marks(r.log)).toEqual([]);
    expect(wakes(r.log)).toEqual([]);
  });

  it("refuses a target list that is not a whole release", () => {
    for (const targets of [
      "zones,scheduler",
      "platform-db",
      "scheduler,zones",
    ]) {
      const r = go({ targets });
      expect(r.code, targets).not.toBe(0);
      expect(r.writes).toEqual([]);
      expect(targetsRun(r.log)).toEqual([]);
    }
  });

  it("refuses a half connector pair before any target runs, and takes whole or absent pairs (#1080, open-artifacts#6066)", () => {
    for (const half of [
      { GITHUB_MCP_CLIENT_ID: "gh-id" },
      { GITHUB_MCP_CLIENT_SECRET: "gh-secret" },
      { SLACK_MCP_CLIENT_ID: "sl-id" },
      { SLACK_MCP_CLIENT_SECRET: "sl-secret" },
      { GOOGLE_MCP_CLIENT_ID: "g-id" },
      { GOOGLE_MCP_CLIENT_SECRET: "g-secret" },
    ]) {
      const r = go({ env_: half });
      const name = Object.keys(half)[0] as string;
      expect(r.code, name).not.toBe(0);
      expect(r.err, name).toContain("must be set together");
      expect(r.writes, name).toEqual([]);
      expect(targetsRun(r.log), name).toEqual([]);
    }
    const ok = go({
      env_: {
        GITHUB_MCP_CLIENT_ID: "gh-id",
        GITHUB_MCP_CLIENT_SECRET: "gh-secret",
        SLACK_MCP_CLIENT_ID: "",
        SLACK_MCP_CLIENT_SECRET: "",
        GOOGLE_MCP_CLIENT_ID: "g-id",
        GOOGLE_MCP_CLIENT_SECRET: "g-secret",
      },
    });
    expect(ok.err).not.toContain("must be set together");
    const emptyGoogle = go({
      env_: {
        GITHUB_MCP_CLIENT_ID: "",
        GITHUB_MCP_CLIENT_SECRET: "",
        SLACK_MCP_CLIENT_ID: "",
        SLACK_MCP_CLIENT_SECRET: "",
        GOOGLE_MCP_CLIENT_ID: "",
        GOOGLE_MCP_CLIENT_SECRET: "",
      },
    });
    expect(emptyGoogle.err).not.toContain("must be set together");
  });

  it("refuses a partial sign-in provider group when missing secrets are not on oa-<p>-auth-broker, and allows complete or live-backed groups (open-artifacts#3087)", () => {
    for (const partial of [
      { GITHUB_CLIENT_ID: "gh-signin-id" },
      { GITHUB_CLIENT_SECRET: "gh-signin-secret" },
      { MICROSOFT_CLIENT_ID: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da" },
      { APPLE_CLIENT_ID: "com.openartifacts.signin" },
      {
        APPLE_CLIENT_ID: "com.openartifacts.signin",
        APPLE_TEAM_ID: "TEAM123456",
        APPLE_KEY_ID: "KEY1234567",
      },
    ]) {
      const r = go({ env_: partial });
      const label = Object.keys(partial).join("+");
      expect(r.code, label).not.toBe(0);
      expect(r.err, label).toContain(
        "provider credentials must be set together",
      );
      expect(r.writes, label).toEqual([]);
      expect(targetsRun(r.log), label).toEqual([]);
    }
    const partialLiveOnly = go({
      workerSecrets: { "oa-p-auth-broker": ["APPLE_KEY_ID"] },
    });
    expect(partialLiveOnly.code).not.toBe(0);
    expect(partialLiveOnly.err).toContain(
      "incomplete sign-in provider credentials",
    );
    expect(partialLiveOnly.err).toContain("APPLE_CLIENT_ID");
    expect(partialLiveOnly.err).toContain("APPLE_TEAM_ID");
    expect(partialLiveOnly.err).toContain("APPLE_PRIVATE_KEY");
    expect(partialLiveOnly.writes).toEqual([]);
    expect(targetsRun(partialLiveOnly.log)).toEqual([]);

    const completeLiveOnly = go({
      workerSecrets: {
        "oa-p-auth-broker": ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"],
      },
    });
    expect(completeLiveOnly.code).toBe(0);
    expect(completeLiveOnly.err).not.toContain(
      "provider credentials must be set together",
    );

    const liveMicrosoftWithCommittedId = go({
      workerSecrets: { "oa-p-auth-broker": ["MICROSOFT_CLIENT_SECRET"] },
      env_: {
        BROKER_MICROSOFT_CLIENT_ID: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
      },
    });
    expect(liveMicrosoftWithCommittedId.code).toBe(0);
    expect(liveMicrosoftWithCommittedId.err).not.toContain(
      "provider credentials must be set together",
    );

    const whole = go({
      env_: {
        GITHUB_CLIENT_ID: "gh-signin-id",
        GITHUB_CLIENT_SECRET: "gh-signin-secret",
        MICROSOFT_CLIENT_ID: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
        MICROSOFT_CLIENT_SECRET: "ms-signin-secret",
        APPLE_CLIENT_ID: "com.openartifacts.signin",
        APPLE_TEAM_ID: "TEAM123456",
        APPLE_KEY_ID: "KEY1234567",
        APPLE_PRIVATE_KEY:
          "-----BEGIN PRIVATE KEY-----\nLINE1\nLINE2\n-----END PRIVATE KEY-----\n",
      },
    });
    expect(whole.code).toBe(0);
    expect(whole.err).not.toContain(
      "provider credentials must be set together",
    );
  });

  it("refuses a bad tag and a bad env", () => {
    const r = go({ env_: { DEPLOY_TAG: "v1.2" } });
    expect(r.code).not.toBe(0);
    expect(r.writes).toEqual([]);
    const sb = sandbox({});
    const e = sb.run(["bash", SCRIPT, "dev"], { env: {} });
    expect(e.code).not.toBe(0);
  });

  it("the source has no early success exit", () => {
    const src = readFileSync(SCRIPT, "utf8");
    expect(src).not.toMatch(/\bexit 0\b/);
    expect(src).not.toMatch(/already deployed|skipping/i);
  });

  describe("the final step", () => {
    for (const billing of [false, true]) {
      const targets = billing ? FULL : NOBILLING;
      const workers = billing ? [...WORKERS, "billing"] : WORKERS;
      for (const w of workers) {
        it(`prod fails when ${w} reports another tag (${billing ? "billing is a target" : "no billing"})`, () => {
          const r = go({ targets, tags: { [w]: "v9.9.9" } });
          expect(r.code).not.toBe(0);
          expect(r.err).toContain(`oa-p-${w} runs v9.9.9`);
          expect(marks(r.log)).toEqual([]);
          expect(wakes(r.log)).toEqual([]);
        });
      }
    }

    it("billing's tag is read only when billing is a target", () => {
      const r = go({ targets: NOBILLING, tags: { billing: "v9.9.9" } });
      expect(r.code, r.err).toBe(0);
    });

    it("prod fails when the verified mark is missing on read back", () => {
      const r = go({ noMark: true });
      expect(r.code).not.toBe(0);
      expect(r.all).toContain("read back: the mark is not there");
      expect(wakes(r.log)).toEqual([]);
    });

    it("prod fails when the wake is not accepted", () => {
      const r = go({ wakeFail: true });
      expect(r.code).not.toBe(0);
      expect(r.all).toContain("fleet wake not sent");
      expect(wakes(r.log)).toHaveLength(1);
    });

    it("prod fails when the commit's scheduler would not take the wake", () => {
      const r = go({ notCapable: true });
      expect(r.code).not.toBe(0);
      expect(wakes(r.log)).toEqual([]);
    });

    it("runs platform-tags, then the mark, then the wake, and passes when all hold", () => {
      const r = go({ env: "staging" });
      expect(r.code, r.err).toBe(0);
      expect(marks(r.log)).toHaveLength(1);
      expect(wakes(r.log)).toHaveLength(1);
      expect(r.out).toContain(`fleet wake sent to oa-s-fleet-wake for ${TAG}`);
    });
  });

  describe("--preflight (prod, before red-line)", () => {
    const pre = (o: Opts = {}) => go({ ...o, args: ["--preflight"] });

    it("passes, reads the databases and Stripe, and makes only read-only SQL and GET calls", () => {
      const r = pre();
      expect(r.code, r.err + r.out).toBe(0);
      expect(r.writes).toEqual([]);
      expect(called(r.log, "d1 platform read").length).toBeGreaterThan(0);
      expect(called(r.log, "d1 billing read").length).toBeGreaterThan(0);
      expect(called(r.log, "stripe GET prices/")).toHaveLength(4);
      // No target, zones, final step or expiry issue; the versions file is untouched.
      expect(targetsRun(r.log)).toEqual([]);
      expect(called(r.log, "zones ")).toEqual([]);
      expect(called(r.log, "deploy-token-expiry")).toEqual([]);
      expect(called(r.log, "worker-tag ")).toEqual([
        "worker-tag prod scheduler",
        "worker-tag prod shared-app",
      ]);
      expect(r.versions).toBeNull();
      // prepare's own steps did run.
      for (const n of [
        "hosted-constants",
        "deploy-token-identity",
        "hosted-resource-ids",
        "provapi-token-verify",
      ])
        expect(called(r.log, `${n} `)).toHaveLength(1);
      clean(r);
    });

    it("a pending additive migration passes", () => {
      const r = pre({
        platformTracker: rows(platformPins, platformPins.length - 1),
        billingTracker: rows(billingPins, billingPins.length - 1),
      });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("1 pending");
      expect(r.writes).toEqual([]);
    });

    it("an empty database (first bring-up) passes", () => {
      const r = pre({ platformTracker: [], billingTracker: [] });
      expect(r.code, r.err).toBe(0);
      expect(r.writes).toEqual([]);
    });

    it("(a) fails on a platform tracker row the commit lacks, with read-only SQL and no write call", () => {
      const r = pre({
        platformTracker: [
          ...rows(platformPins),
          ["9999_newer.sql", "a".repeat(64)],
        ],
      });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("9999_newer.sql, which is not pinned");
      expect(r.writes).toEqual([]);
      // A failed preflight never reaches the expiry helper (it can open an issue).
      expect(called(r.log, "deploy-token-expiry")).toEqual([]);
    });

    it("(a) fails on a billing tracker row the commit lacks, with read-only SQL and no write call", () => {
      const r = pre({
        billingTracker: [
          ...rows(billingPins),
          ["9999_newer.sql", "a".repeat(64)],
        ],
      });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("9999_newer.sql, which is not pinned");
      expect(r.writes).toEqual([]);
    });

    it("(a) fails on a sha256 that is not the pin", () => {
      const bad = rows(platformPins);
      bad[1] = [bad[1]?.[0] as string, "b".repeat(64)];
      const r = pre({ platformTracker: bad });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("sha256");
      expect(r.writes).toEqual([]);
    });

    for (const name of [
      "CLOUDFLARE_API_TOKEN",
      "OA_OWNER_EMAIL",
      "GOOGLE_CLIENT_SECRET",
      "GOOGLE_DIRECTORY_CLIENT_SECRET",
      "ADMIN_IDENTITIES",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
    ]) {
      it(`(b) fails naming ${name} when it is missing, with read-only SQL and no write call`, () => {
        const r = pre({ env_: { [name]: undefined } });
        expect(r.code).not.toBe(0);
        expect(r.err).toContain(name);
        expect(r.writes).toEqual([]);
        expect(called(r.log, "d1 ")).toEqual([]);
        clean(r);
      });
      it(`(b) fails naming ${name} when it is empty`, () => {
        const r = pre({ env_: { [name]: "" } });
        expect(r.code).not.toBe(0);
        expect(r.err).toContain(name);
        expect(r.writes).toEqual([]);
      });
    }

    it("(b) passes when Google broker secrets are unset in env but already on the live Workers (preflight and deploy)", () => {
      for (const env of ["staging", "prod"] as const) {
        const p = env === "prod" ? "p" : "s";
        const workerSecrets = {
          [`oa-${p}-auth-broker`]: ["GOOGLE_CLIENT_SECRET"],
          [`oa-${p}-directory-broker`]: ["GOOGLE_DIRECTORY_CLIENT_SECRET"],
        };
        const env_ = {
          GOOGLE_CLIENT_SECRET: "",
          GOOGLE_DIRECTORY_CLIENT_SECRET: "",
        };
        const preRes = go({ env, args: ["--preflight"], env_, workerSecrets });
        expect(preRes.code, `${env} preflight: ${preRes.err}`).toBe(0);
        expect(preRes.writes).toEqual([]);
        clean(preRes);

        const depRes = go({ env, env_, workerSecrets });
        expect(depRes.code, `${env} deploy: ${depRes.err}`).toBe(0);
        clean(depRes);
      }
    });

    it("(b) does not ask for the Stripe secrets when billing is not a target", () => {
      const r = pre({
        targets: NOBILLING,
        env_: {
          STRIPE_SECRET_KEY: undefined,
          STRIPE_WEBHOOK_SECRET: undefined,
        },
      });
      expect(r.code, r.err).toBe(0);
      expect(called(r.log, "stripe ")).toEqual([]);
    });

    it("(b) refuses prod's test-mode Stripe key and staging's live key", () => {
      const a = pre({ env_: { STRIPE_SECRET_KEY: STRIPE.staging } });
      expect(a.code).not.toBe(0);
      expect(a.err).toContain("STRIPE_SECRET_KEY");
      expect(a.writes).toEqual([]);
      const b = go({
        env: "staging",
        args: ["--preflight"],
        env_: { STRIPE_SECRET_KEY: STRIPE.prod },
      });
      expect(b.code).not.toBe(0);
      expect(b.err).toContain("STRIPE_SECRET_KEY");
    });

    it("(c) fails on a test-mode price, naming the variable, with read-only SQL and no write call", () => {
      const r = pre({ priceMode: "test" });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("STRIPE_PRICE_TEAM: the price is not live mode");
      expect(r.writes).toEqual([]);
      expect(called(r.log, "deploy-token-expiry")).toEqual([]);
      clean(r);
    });

    it("staging's preflight does not run the live-mode price check", () => {
      const r = go({
        env: "staging",
        args: ["--preflight"],
        priceMode: "test",
      });
      expect(r.code, r.err).toBe(0);
      expect(called(r.log, "stripe ")).toEqual([]);
      expect(r.writes).toEqual([]);
    });

    it("a failed prepare check stops the preflight", () => {
      const r = pre({ env_: { DEPLOY_TAG: "nope" } });
      expect(r.code).not.toBe(0);
      expect(r.writes).toEqual([]);
    });

    it("#1118: fails read-only preflight when shared FLEET_CANARY faces a dedicated non-test install, and passes with a test-hook-only control", () => {
      const ok = pre({
        platformInstalls: [
          { id: "ifhx5rpmrhwh", state: "active", topology: "shared" },
          {
            id: "itesthook001",
            state: "active",
            topology: "dedicated",
            test_hooks: 1,
          },
        ],
      });
      expect(ok.code, ok.err).toBe(0);
      expect(ok.out).toContain("canary ok (shared)");
      expect(ok.writes).toEqual([]);

      const mismatch = pre({
        platformInstalls: [
          { id: "ifhx5rpmrhwh", state: "active", topology: "shared" },
          {
            id: "icustded0001",
            state: "active",
            topology: "dedicated",
            test_hooks: 0,
          },
        ],
      });
      expect(mismatch.code).not.toBe(0);
      expect(mismatch.err).toContain("canary_topology_mismatch");
      expect(mismatch.err).toContain("ifhx5rpmrhwh");
      expect(mismatch.err).toContain("Recovery:");
      expect(mismatch.writes).toEqual([]);
    });

    it("#1118: deploy completion reporting distinguishes platform verification from fleet_done coverage", () => {
      const r = go({ env: "prod" });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("platform verified");
      expect(r.out).toContain(`fleet_done:${TAG.slice(1)}`);
      expect(r.out).not.toContain("\u2014");
      clean(r);
    });
  });

  describe("the drill fault", () => {
    const drill = (fault: string, attempt: string | undefined, o: Opts = {}) =>
      go({
        env: "staging",
        ...o,
        env_: { DRILL_FAULT: fault, GITHUB_RUN_ATTEMPT: attempt, ...o.env_ },
      });

    it("is refused on prod, before anything", () => {
      for (const fault of ["start", "upload:last", "promote:3"]) {
        const r = go({
          env: "prod",
          env_: { DRILL_FAULT: fault, GITHUB_RUN_ATTEMPT: "1" },
        });
        expect(r.code, fault).not.toBe(0);
        expect(r.err).toContain("DRILL_FAULT");
        expect(r.log).toEqual([]);
        expect(r.versions).toBeNull();
      }
      const p = go({
        env: "prod",
        args: ["--preflight"],
        env_: { DRILL_FAULT: "start", GITHUB_RUN_ATTEMPT: "1" },
      });
      expect(p.code).not.toBe(0);
      expect(p.log).toEqual([]);
    });

    it("refuses a form it does not know", () => {
      for (const fault of [
        "bogus",
        "promote:",
        "promote:0",
        "promote:9",
        "promote:x",
        "upload:1",
        "upload:",
        "deploy:",
        "deploy:0",
        "deploy:9",
        "start:1",
      ]) {
        const r = drill(fault, "1");
        expect(r.code, fault).not.toBe(0);
        expect(r.log, fault).toEqual([]);
      }
    });

    for (const attempt of ["1", "2"]) {
      it(`start fires on attempt ${attempt}, before any call`, () => {
        const r = drill("start", attempt);
        expect(r.code).not.toBe(0);
        expect(r.all).toContain("drill fault");
        // Nothing ran; only the exit's read of what is live (no write).
        expect(r.log.filter((l) => !l.startsWith("worker-tag "))).toEqual([]);
        expect(r.writes).toEqual([]);
      });
    }
    for (const attempt of ["3", "4", "10"]) {
      it(`does not fire on attempt ${attempt}`, () => {
        for (const fault of ["start", "upload:last", "promote:3"]) {
          const r = drill(fault, attempt);
          expect(r.code, `${fault}: ${r.err}`).toBe(0);
          expect(r.all).not.toContain("drill fault");
          expect(marks(r.log)).toHaveLength(1);
        }
      });
    }
    it("does not fire when the attempt is unknown", () => {
      const r = drill("promote:3", undefined);
      expect(r.code, r.err).toBe(0);
      expect(r.all).not.toContain("drill fault");
    });

    for (const attempt of ["1", "2"]) {
      it(`upload:last on attempt ${attempt}: every Worker uploaded, none promoted, production wholly on the old release`, () => {
        const r = drill("upload:last", attempt);
        expect(r.code).toBe(1);
        expect(r.all).toContain("drill fault");
        expect(targetsRun(r.log).sort()).toEqual(
          FULL.split(",")
            .filter((t) => t !== "zones")
            .sort(),
        );
        expect(promoted(r.log)).toEqual([]);
        expect(rolledBack(r.log)).toEqual([]);
        expect(called(r.log, "zones ")).toEqual([]);
        expect(called(r.log, "post-promote ")).toEqual([]);
        expect(marks(r.log)).toEqual([]);
        expect(wakes(r.log)).toEqual([]);
        // The live tag every Worker reads through the stubs is still the old one:
        // nothing marked a Worker promoted.
        expect(
          readdirSync(r.state).filter((f) => f.startsWith("promoted-")),
        ).toEqual([]);
        for (const w of WORKER_TARGETS)
          expect(r.versions).toContain(`${w}: uploaded ${vid(w)}`);
      });
    }

    // promote:N: the Nth Worker of the promote order, the scheduler last.
    for (const n of [1, 3, 5, 7]) {
      it(`promote:${n} on attempt 1: ${n} promoted, the rest not, no rollback, exit 1`, () => {
        const r = drill(`promote:${n}`, "1");
        expect(r.code).toBe(1);
        expect(r.all).toContain("drill fault");
        expect(promoted(r.log)).toEqual(PROMOTE_ORDER.slice(0, n));
        expect(rolledBack(r.log)).toEqual([]);
        expect(r.all).toContain("the rerun finishes forward");
        expect(called(r.log, "zones ")).toEqual(n < 7 ? [] : []);
        expect(marks(r.log)).toEqual([]);
        expect(wakes(r.log)).toEqual([]);
        expect(called(r.log, "fleet-wake-capable")).toEqual([]);
        for (const w of PROMOTE_ORDER.slice(0, n))
          expect(r.versions).toContain(`${w}: ${TAG}`);
        for (const w of PROMOTE_ORDER.slice(n))
          expect(r.versions).toContain(`${w}: uploaded ${vid(w)}`);
      });
    }

    it("deploy:N is an alias of promote:N", () => {
      for (const attempt of ["1", "2"]) {
        const a = drill("deploy:3", attempt);
        const b = drill("promote:3", attempt);
        expect(a.code, attempt).toBe(b.code);
        expect(a.code).toBe(1);
        expect(promoted(a.log)).toEqual(PROMOTE_ORDER.slice(0, 3));
        expect(rolledBack(a.log)).toEqual(rolledBack(b.log));
        expect(a.all).toContain("drill fault");
        expect(a.versions).toEqual(b.versions);
      }
      const late = drill("deploy:3", "3");
      expect(late.code, late.err).toBe(0);
      expect(late.all).not.toContain("drill fault");
      const prod = go({
        env: "prod",
        env_: { DRILL_FAULT: "deploy:3", GITHUB_RUN_ATTEMPT: "1" },
      });
      expect(prod.code).not.toBe(0);
      expect(prod.log).toEqual([]);
    });

    it("promote:3 on attempt 2: the three roll back, in reverse order, to the previous release; exit 1", () => {
      const r = drill("promote:3", "2");
      expect(r.code).toBe(1);
      expect(promoted(r.log)).toEqual(PROMOTE_ORDER.slice(0, 3));
      expect(rolledBack(r.log)).toEqual([
        "billing",
        "directory-broker",
        "auth-broker",
      ]);
      for (const w of ["auth-broker", "directory-broker", "billing"])
        expect(r.versions).toContain(`${w}: rolled back to ${OLD}`);
      expect(marks(r.log)).toEqual([]);
      expect(wakes(r.log)).toEqual([]);
    });

    it("promote:3 on attempt 3: the drill does not fire, everything is promoted and the final check passes", () => {
      const r = drill("promote:3", "3");
      expect(r.code, r.err).toBe(0);
      expect(r.all).toContain("attempt 3 ignores DRILL_FAULT");
      expect(promoted(r.log)).toEqual(PROMOTE_ORDER);
      expect(marks(r.log)).toHaveLength(1);
      expect(wakes(r.log)).toHaveLength(1);
    });

    it("the whole drill: attempt 1 promotes three, attempt 2 rolls them back, attempt 3 finishes", () => {
      const a1 = drill("promote:3", "1");
      expect(promoted(a1.log)).toHaveLength(3);
      const a2 = drill("promote:3", "2");
      expect(rolledBack(a2.log)).toHaveLength(3);
      const a3 = drill("promote:3", "3");
      expect(a3.code, a3.err).toBe(0);
    });

    // Every N up to the target list's Worker count fires before the final
    // check: the last Worker is the scheduler, 8 with billing, 7 without.
    for (const [list, targets, count] of [
      ["with billing", FULL, 8],
      ["without billing", NOBILLING, 7],
    ] as const) {
      for (let n = 1; n <= count; n++) {
        it(`${list}: promote:${n} never reaches the mark or the wake`, () => {
          const r = drill(`promote:${n}`, "1", { targets });
          expect(r.code).not.toBe(0);
          expect(r.all).toContain("drill fault");
          expect(marks(r.log)).toEqual([]);
          expect(wakes(r.log)).toEqual([]);
          expect(called(r.log, "fleet-wake-capable")).toEqual([]);
          expect(promoted(r.log)).toHaveLength(n);
          if (n === count) expect(promoted(r.log)).toContain("scheduler");
          else expect(promoted(r.log)).not.toContain("scheduler");
        });
      }
      it(`${list}: promote:${count + 1} is refused before any call`, () => {
        const r = drill(`promote:${count + 1}`, "1", { targets });
        expect(r.code).not.toBe(0);
        expect(r.err).toContain("DRILL_FAULT");
        expect(r.log).toEqual([]);
      });
    }
  });

  it("cleanup terminates and reaps TERM-resistant nested background upload process trees via SIGKILL within bounded timeout", async () => {
    const sb = sandbox({ pnpm: "exit 0", curl });
    const state = join(sb.dir, "state");
    mkdirSync(state);
    writeFileSync(join(state, "shared"), "0");
    const fake = join(sb.dir, "fake");
    for (const [f, body] of Object.entries(FAKE)) {
      write(join(fake, f), body);
      chmodSync(join(fake, f), 0o755);
    }
    const ready = join(state, "upload-started");
    const promoteCfg = join(root, "apps/auth-broker/wrangler.promote.jsonc");
    rmSync(promoteCfg, { force: true });
    // Override deploy-hosted-platform.sh so auth-broker spawns a nested child
    // process (simulating a TERM-resistant deploy-platform-worker.sh /
    // wrangler grandchild) that traps/ignores SIGTERM, signals readiness with
    // its PID, and blocks on a FIFO for up to 10s before writing wrangler.promote.jsonc. If
    // reap_pgid called blocking wait before the SIGKILL deadline, cleanup
    // would hang for 10s; with bounded polling + SIGKILL escalation it exits
    // promptly (~2s) and kills the grandchild.
    write(
      join(fake, "scripts/ops/deploy-hosted-platform.sh"),
      `#!/usr/bin/env bash
trap "" TERM
if [ "$2" = auth-broker ]; then
  bash -c '
    trap "" TERM
    mkfifo "${ready}.hold"
    echo $$ > "${ready}.tmp" && mv "${ready}.tmp" "${ready}"
    read -r -t 10 _ <>"${ready}.hold"
    echo "{\\"leaked\\":true}" > "${promoteCfg}"
  '
  exit 0
fi
exit 0
`,
    );
    chmodSync(join(fake, "scripts/ops/deploy-hosted-platform.sh"), 0o755);
    const preload = join(sb.dir, "fetch-stub.mjs");
    writeFileSync(preload, FETCH_STUB);
    const envv = {
      ...process.env,
      PATH: `${sb.dir}/bin:${process.env.PATH ?? ""}`,
      STUB_LOG: join(sb.dir, "log"),
      ...Object.fromEntries(
        Object.keys(process.env)
          .filter((k) => /^(GITHUB_|RUNNER_)/.test(k))
          .map((k) => [k, ""]),
      ),
      ...SECRETS,
      STRIPE_SECRET_KEY: STRIPE.staging,
      TARGETS: FULL,
      DEPLOY_TAG: TAG,
      STATE: state,
      REAL_ROOT: root,
      STUB_PDB: PDB,
      STUB_GDB: GDB,
      NODE_OPTIONS: `--import=${preload}`,
      DEPLOY_ENV_OVERRIDE: fake,
      CF_RETRY_SLEEP: "0",
      GITHUB_RUN_ATTEMPT: "1",
      DRILL_FAULT: "",
    };
    try {
      const child = spawn("bash", [SCRIPT, "staging"], {
        env: envv,
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((resolve) =>
        child.once("exit", (code) => resolve(code)),
      );
      // Subscribe before checking the file to cover either ordering of
      // the child's atomic rename and the parent starting its watcher.
      const watcher = watch(state);
      const signal = AbortSignal.timeout(10_000);
      try {
        while (!existsSync(ready)) {
          const ended = await Promise.race([
            exited.then(() => true),
            once(watcher, "change", { signal }).then(() => false),
          ]);
          if (ended) break;
        }
      } catch (e) {
        child.kill("SIGTERM");
        throw e;
      } finally {
        watcher.close();
      }
      expect(existsSync(ready)).toBe(true);
      const grandchildPid = Number(readFileSync(ready, "utf8").trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      const killedAt = Date.now();
      child.kill("SIGTERM");
      const code = await exited;
      const elapsedMs = Date.now() - killedAt;
      expect(code).not.toBe(0);
      // Must finish via SIGKILL escalation well before the grandchild's 10s FIFO deadline.
      expect(elapsedMs).toBeLessThan(6_000);
      // Grandchild must already be dead (SIGKILL'd).
      expect(() => process.kill(grandchildPid, 0)).toThrow();
      expect(existsSync(promoteCfg)).toBe(false);
    } finally {
      rmSync(promoteCfg, { force: true });
    }
  }, 15_000);

  describe("mcp-gateway deployment wiring (#867)", () => {
    it("staging: auto-includes mcp-gateway when oa-s-mcp-gateway exists and skips it when absent", () => {
      const absent = go({ env: "staging" });
      expect(absent.code, absent.err).toBe(0);
      expect(targetsRun(absent.log)).not.toContain("mcp-gateway");
      expect(absent.out).toContain(
        "oa-s-mcp-gateway does not exist yet: left out until bootstrapped",
      );

      const present = go({ env: "staging", gatewayExists: true });
      expect(present.code, present.err).toBe(0);
      expect(present.out).toContain(
        "oa-s-mcp-gateway exists: including mcp-gateway in staging deploy",
      );
      expect(targetsRun(present.log)).toContain("mcp-gateway");
      expect(
        present.log
          .filter((l) => l.startsWith("promote "))
          .map((l) => l.split(" ")[2]),
      ).toEqual([
        "auth-broker",
        "directory-broker",
        "billing",
        "inventory",
        "provisioner",
        "provisioning",
        "dispatch",
        "mcp-gateway",
        "scheduler",
      ]);
      expect(present.log).toContain("post-promote staging mcp-gateway");
      expect(present.versions).toContain(`mcp-gateway: ${TAG}`);
    });

    it("staging: explicit FULL_GW --preflight checks gateway_migrations read-only with zero writes", () => {
      const r = go({
        env: "staging",
        targets: FULL_GW,
        args: ["--preflight"],
      });
      expect(r.code, r.err).toBe(0);
      expect(r.writes).toEqual([]);
      expect(r.log).toContain("d1 gateway read");
      expect(r.out).toContain("oa-s-mcp-gateway: preflight ok");
    });

    it("prod: skips mcp-gateway while mcp_gateway_deploy is off (even if Worker exists), refuses explicit mcp-gateway, and includes it when on", () => {
      const offAuto = go({ env: "prod", gatewayExists: true });
      expect(offAuto.code, offAuto.err).toBe(0);
      expect(targetsRun(offAuto.log)).not.toContain("mcp-gateway");

      const offExplicit = go({ env: "prod", targets: FULL_GW });
      expect(offExplicit.code).toBe(1);
      expect(offExplicit.err).toContain("mcp_gateway_deploy is off");
      expect(targetsRun(offExplicit.log)).toEqual([]);

      const onAuto = go({
        env: "prod",
        gatewayExists: true,
        prodMcpGatewayDeploy: "on",
      });
      expect(onAuto.code, onAuto.err).toBe(0);
      expect(targetsRun(onAuto.log)).toContain("mcp-gateway");
      expect(onAuto.log).toContain("post-promote prod mcp-gateway");
    });
  });
});
