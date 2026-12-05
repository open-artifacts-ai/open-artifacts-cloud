import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
const ACCT = "26ac346086d4405f7a976d48747a2a75";
const PDB = "6ca9103e-507e-4541-b3bb-2485e699512b";
const BDB = "7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d";
const FULL =
  "platform-db,auth-broker,directory-broker,billing,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler";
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
  GET*/workers/scripts/*/deployments)
    ok '{"deployments":[{"created_on":"2026-01-01T00:00:00Z","versions":[{"version_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","percentage":100}]}]}' ;;
  GET*/workers/scripts/*/versions/*)
    w="\${path#*/workers/scripts/}"; w="\${w%%/*}"
    t="$DEPLOY_TAG"; [ ! -f "$STATE/tag-$w" ] || t="$(cat "$STATE/tag-$w")"
    ok "{\\"annotations\\":{\\"workers/tag\\":\\"$t\\"}}" ;;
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
  const which = id === process.env.STUB_PDB ? "platform" : "billing";
  db.exec("CREATE TABLE platform_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
  const f = state + "/" + which + "-tracker.json";
  if (existsSync(f)) {
    const t = which + "_migrations";
    db.exec("CREATE TABLE " + t + " (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    for (const [n, s] of JSON.parse(readFileSync(f, "utf8")))
      db.prepare("INSERT INTO " + t + " VALUES (?1, ?2, 1)").run(n, s);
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
    return json({ livemode: !test });
  }
  log("UNSTUBBED fetch " + u);
  throw new Error("unstubbed fetch");
};
`;

const ci = (name: string, body = "") =>
  `#!/usr/bin/env bash\necho "${name} $*" >> "$STUB_LOG"\n${body}\n`;
const FAKE: Record<string, string> = {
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
EOF`,
  ),
  "scripts/ci/deploy-token-identity.sh": ci("deploy-token-identity"),
  "scripts/ci/hosted-resource-ids.sh": ci(
    "hosted-resource-ids",
    `{
  echo "PLATFORM_DB_ID=${PDB}"
  echo "HOSTS_KV_ID=11111111111111111111111111111111"
  case ",$TARGETS," in *,billing,*) echo "BILLING_DB_ID=${BDB}" ;; esac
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
exec bash "$REAL_ROOT/scripts/ci/worker-tag.sh" "$@"
`,
  "scripts/ops/hosted-zones.sh": ci(
    "zones",
    `[ ! -f "$STATE/fail-zones" ] || exit 1`,
  ),
  "scripts/ops/deploy-hosted-platform.sh": `#!/usr/bin/env bash
echo "target $1 $2" >> "$STUB_LOG"
{
  for v in ALLOW_SIGNUPS ALLOW_INVITE DEPLOY_ENVIRONMENT DEPLOY_TAG VERIFY_ONLY MAIN_MIGRATION_LOCK MAIN_BILLING_MIGRATION_LOCK BROKER_PIN_FILE PROVISIONING_BUILT FLEET_SMOKE_TOKEN FLEET_SMOKE_SHARE_TO GITHUB_REPOSITORY_ID; do
    echo "$v=\${!v-}"
  done
} > "$STATE/env-$2.txt"
[ ! -f "$STATE/fail-target-$2" ] || exit 1
exit 0
`,
};

type Env = "staging" | "prod";
interface Opts {
  env?: Env;
  args?: string[];
  targets?: string;
  /** Env vars: a value overrides, undefined removes. */
  env_?: Record<string, string | undefined>;
  platformTracker?: string[][] | null;
  billingTracker?: string[][] | null;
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
  if (billing && o.billingTracker !== null)
    put(
      "billing-tracker.json",
      JSON.stringify(o.billingTracker ?? rows(billingPins)),
    );
  if (o.priceMode) put("price-mode", o.priceMode);
  if (o.noMark) put("no-mark", "");
  if (o.wakeFail) put("wake-fail", "");
  if (o.notCapable) put("not-capable", "");
  if (o.failZones) put("fail-zones", "");
  if (o.failWorkerTag) put("fail-worker-tag", "");
  for (const [w, t] of Object.entries(o.tags ?? {}))
    put(`tag-oa-${env === "prod" ? "p" : "s"}-${w}`, t);
  for (const [w, names] of Object.entries(o.workerSecrets ?? {}))
    for (const s of names) put(`secret-${w}-${s}`, "");
  for (const t of o.failTargets ?? []) put(`fail-target-${t}`, "");
  const fake = join(sb.dir, "fake");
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
  it("the same call sequence on staging and prod, apart from names", () => {
    const seq = (env: Env) => {
      const r = go({ env });
      expect(r.err).not.toContain("UNSTUBBED");
      expect(r.code, r.err + r.out).toBe(0);
      expect(r.all).not.toContain("UNSTUBBED");
      const lines = r.log.map(norm);
      // The wave deploy runs in parallel: its lines are a set, the rest an order.
      const from = lines.findIndex((l) =>
        /^(target |pnpm --filter @oa\/provisioning\.\.\. build)/.test(l),
      );
      const to = lines.findIndex((l) => l.startsWith("zones "));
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
    // And it is the whole release, in order.
    expect(s.before.map((l) => l.split(" ")[0])).toEqual([
      "pnpm",
      "hosted-constants",
      "deploy-token-identity",
      "hosted-resource-ids",
      "provapi-token-verify",
    ]);
    expect(s.wave).toHaveLength(10);
    const tail = s.after.map((l) => l.split(" ").slice(0, 2).join(" "));
    expect(tail[0]).toBe("zones ENV");
    expect(tail[1]).toBe("target ENV");
    expect(s.after[1]).toBe("target ENV scheduler");
    const rest = s.after.slice(2);
    const idx = (re: RegExp) => rest.findIndex((l) => re.test(l));
    expect(
      idx(/\/workers\/scripts\/oa-X-auth-broker\/deployments/),
    ).toBeGreaterThan(-1);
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

  it("deploys every target even when every Worker already runs the tag (no skip)", () => {
    const r = go();
    expect(r.code, r.err).toBe(0);
    expect(targetsRun(r.log).sort()).toEqual(
      FULL.split(",")
        .filter((t) => t !== "zones")
        .sort(),
    );
    expect(called(r.log, "zones ")).toHaveLength(1);
    expect(marks(r.log)).toHaveLength(1);
    expect(wakes(r.log)).toHaveLength(1);
    clean(r);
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

  it("writes one line per target to WORKER_VERSIONS_FILE: the tag when deployed", () => {
    const r = go();
    expect(r.code, r.err).toBe(0);
    expect(r.versions).toEqual(FULL.split(",").map((t) => `${t}: ${TAG}`));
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
    expect(Object.keys(v)).toEqual(FULL.split(","));
    // A Worker that failed or did not start also says what is live there now;
    // zones is no Worker.
    expect(v.provisioner).toBe(`failed; live ${TAG}`);
    for (const t of ["dispatch", "scheduler"])
      expect(v[t]).toBe(`not started; live ${TAG}`);
    expect(v.zones).toBe("not started");
    expect(r.versions).toContain(`platform-db: ${TAG}`);
    // Nothing after the wave deploy ran.
    expect(called(r.log, "zones ")).toEqual([]);
    expect(targetsRun(r.log)).not.toContain("scheduler");
    expect(marks(r.log)).toEqual([]);
    expect(wakes(r.log)).toEqual([]);
  });

  it("an unreadable live version is written as such and never changes the exit code", () => {
    const a = go({ failTargets: ["provisioner"] });
    const b = go({ failTargets: ["provisioner"], failWorkerTag: true });
    expect(b.code).toBe(a.code);
    expect(b.code).not.toBe(0);
    expect(b.versions).toContain("provisioner: failed; live unreadable");
    expect(b.versions).toContain("dispatch: not started; live unreadable");
    expect(b.versions).toContain(`platform-db: ${TAG}`);
  });

  it("a failing zones step stops before the scheduler and the final step", () => {
    const r = go({ failZones: true });
    expect(r.code).not.toBe(0);
    expect(targetsRun(r.log)).not.toContain("scheduler");
    expect(marks(r.log)).toEqual([]);
    expect(wakes(r.log)).toEqual([]);
    expect(r.versions).toContain("zones: failed");
    expect(r.versions).toContain(`scheduler: not started; live ${TAG}`);
    // A full deploy that fails still reports the token's end date.
    expect(called(r.log, "deploy-token-expiry")).toHaveLength(1);
  });

  it("a failing scheduler leaves no mark and no wake", () => {
    const r = go({ failTargets: ["scheduler"] });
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
      expect(r.log.some((l) => l.includes("/workers/scripts/"))).toBe(false);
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
  });

  describe("the drill fault", () => {
    const drill = (fault: string, attempt: string | undefined, o: Opts = {}) =>
      go({
        env: "staging",
        ...o,
        env_: { DRILL_FAULT: fault, GITHUB_RUN_ATTEMPT: attempt, ...o.env_ },
      });

    it("is refused on prod, before anything", () => {
      for (const fault of ["start", "deploy:3"]) {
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
        "deploy:",
        "deploy:0",
        "deploy:x",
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
        const r = drill("start", attempt);
        expect(r.code, r.err).toBe(0);
        expect(r.all).not.toContain("drill fault");
        expect(marks(r.log)).toHaveLength(1);
      });
    }
    it("does not fire when the attempt is unknown", () => {
      const r = drill("deploy:3", undefined);
      expect(r.code, r.err).toBe(0);
      expect(r.all).not.toContain("drill fault");
    });

    // The Workers that deploy in order of readiness: auth-broker,
    // directory-broker, billing and inventory need only platform-db; the
    // provisioner needs billing; provisioning needs the provisioner.
    const WAVE_WORKERS = [
      "auth-broker",
      "directory-broker",
      "billing",
      "provisioner",
      "provisioning",
      "dispatch",
      "inventory",
    ];
    for (const [n, want] of [
      [1, ["auth-broker"]],
      [3, ["auth-broker", "directory-broker", "billing"]],
      [
        5,
        [
          "auth-broker",
          "directory-broker",
          "billing",
          "inventory",
          "provisioner",
        ],
      ],
    ] as const) {
      for (const attempt of ["1", "2"]) {
        it(`deploy:${n} on attempt ${attempt}: exactly ${n} Workers finish, no later step, no mark`, () => {
          const r = drill(`deploy:${n}`, attempt);
          expect(r.code).not.toBe(0);
          expect(r.all).toContain("drill fault");
          // No Worker starts once N have started, so exactly N ran.
          const ran = targetsRun(r.log).filter((t) => WAVE_WORKERS.includes(t));
          expect([...ran].sort()).toEqual([...want].sort());
          const done = (r.versions ?? [])
            .filter((l) => l.endsWith(`: ${TAG}`))
            .map((l) => l.split(":")[0] as string)
            .filter((t) => WAVE_WORKERS.includes(t));
          expect([...done].sort()).toEqual([...want].sort());
          // The other Workers did not start, and say what is live.
          for (const t of WAVE_WORKERS.filter(
            (w) => !want.includes(w as never),
          ))
            expect(r.versions).toContain(`${t}: not started; live ${TAG}`);
          expect(r.versions).toContain(`scheduler: not started; live ${TAG}`);
          expect(called(r.log, "zones ")).toEqual([]);
          expect(targetsRun(r.log)).not.toContain("scheduler");
          expect(marks(r.log)).toEqual([]);
          expect(wakes(r.log)).toEqual([]);
          expect(called(r.log, "fleet-wake-capable")).toEqual([]);
        });
      }
    }
    it("deploy:8 fails after the scheduler, before the final check", () => {
      const r = drill("deploy:8", "1");
      expect(r.code).not.toBe(0);
      expect(r.all).toContain("drill fault");
      expect(targetsRun(r.log)).toContain("scheduler");
      expect(marks(r.log)).toEqual([]);
      expect(wakes(r.log)).toEqual([]);
    });
    // Every N up to the target list's Worker count fires before the final
    // check: the last Worker is the scheduler, 8 with billing, 7 without.
    for (const [list, targets, count] of [
      ["with billing", FULL, 8],
      ["without billing", NOBILLING, 7],
    ] as const) {
      for (let n = 1; n <= count; n++) {
        it(`${list}: deploy:${n} never reaches the mark or the wake`, () => {
          const r = drill(`deploy:${n}`, "1", { targets });
          expect(r.code).not.toBe(0);
          expect(r.all).toContain("drill fault");
          expect(marks(r.log)).toEqual([]);
          expect(wakes(r.log)).toEqual([]);
          expect(called(r.log, "fleet-wake-capable")).toEqual([]);
          if (n === count) expect(targetsRun(r.log)).toContain("scheduler");
          else expect(targetsRun(r.log)).not.toContain("scheduler");
        });
      }
      it(`${list}: deploy:${count + 1} is refused before any call`, () => {
        const r = drill(`deploy:${count + 1}`, "1", { targets });
        expect(r.code).not.toBe(0);
        expect(r.err).toContain("DRILL_FAULT");
        expect(r.log).toEqual([]);
      });
    }
    it("deploy:3 does not fire on attempt 3", () => {
      const r = drill("deploy:3", "3");
      expect(r.code, r.err).toBe(0);
      expect(marks(r.log)).toHaveLength(1);
    });
  });
});
