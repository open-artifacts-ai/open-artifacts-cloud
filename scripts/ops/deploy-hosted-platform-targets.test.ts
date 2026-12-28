import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BDB,
  clean,
  committedVars,
  DB,
  DIRREG,
  deletes,
  ENV,
  HOSTS,
  NEXT,
  noDeploy,
  OAUTH,
  PRICES,
  puts,
  queueList,
  REG,
  REPO_ID,
  root,
  SCHED_DEPS,
  STORE,
  STRIPE_KEY,
  STRIPE_LIVE,
  settings,
  settingsOff,
  setup,
  wrapperStub,
  write,
} from "./deploy-hosted-platform-harness.ts";

describe("deploy-hosted-platform.sh (targets)", () => {
  describe("platform-db", () => {
    it("runs main's platform-db.ts for the env, passing its exit code", () => {
      const r = setup({ node: true }).run("platform-db");
      expect(r.code).toBe(0);
      expect(r.log).toContain(
        `node --experimental-strip-types --no-warnings ${join(root, "scripts/ops/platform-db.ts")} prod`,
      );
      expect(r.out).toContain("prod platform-db: deployed and verified");
      const bad = setup({ node: true }).run("platform-db", { NODE_EXIT: "1" });
      expect(bad.code).toBe(1);
      expect(bad.out).not.toContain("verified");
    });
  });

  describe("billing (staging only)", () => {
    const stg = (opts: Parameters<typeof setup>[0] = {}) =>
      setup({ node: "billing", ...opts });
    const BAD = (r: { log: string[]; err: string }) => {
      // Nothing was deployed, set or migrated.
      expect(noDeploy(r.log)).toEqual([]);
      expect(
        r.log.filter((l) => l.startsWith("node") && l.includes("billing-db")),
      ).toEqual([]);
    };

    describe("prod (live mode)", () => {
      const live = { STRIPE_SECRET_KEY: STRIPE_LIVE };
      const prod = (opts: Parameters<typeof setup>[0] = {}) =>
        setup({ node: "billing", ...opts });
      it("migrates the empty D1 first, deploys oa-p-billing, puts both secrets, deploys again, then verifies; the live key is never printed", () => {
        const r = prod().run("billing", live, "prod");
        expect(r.err).toBe("");
        expect(r.code).toBe(0);
        const order = r.log.filter((l) =>
          /^(node .*billing-db|wrapper|stdin-len)/.test(l),
        );
        expect(order[0]).toBe(
          `node --experimental-strip-types --no-warnings ${join(root, "scripts/ops/billing-db.ts")} prod`,
        );
        expect(order.slice(1).map((l) => l.split(" ")[0])).toEqual([
          "wrapper",
          "stdin-len",
          "stdin-len",
          "wrapper",
        ]);
        expect(puts(r.log)).toEqual([
          "STRIPE_SECRET_KEY",
          "STRIPE_WEBHOOK_SECRET",
        ]);
        expect(r.out).toContain("prod billing: deployed and verified");
        clean(r);
      });
      it("a test key, sk_live_ or no key is refused before anything is migrated, deployed or put; staging refuses the live key", () => {
        for (const [env, k, v, want] of [
          ["prod", "STRIPE_SECRET_KEY", STRIPE_KEY, "restricted live key"],
          [
            "prod",
            "STRIPE_SECRET_KEY",
            "sk_live_abcdefgh12345678",
            "restricted live key",
          ],
          ["prod", "STRIPE_SECRET_KEY", "", "STRIPE_SECRET_KEY is required"],
          ["staging", "STRIPE_SECRET_KEY", STRIPE_LIVE, "test-mode key"],
        ] as const) {
          const r = prod().run("billing", { [k]: v }, env);
          expect(r.code, `${env} ${k}=${v}`).toBe(2);
          expect(r.err).toContain(want);
          BAD(r);
          expect(puts(r.log)).toEqual([]);
          clean(r);
        }
      });
      it("a missing price (prod's are empty until filled) fails before anything changes", () => {
        const r = prod().run(
          "billing",
          { ...live, STRIPE_PRICE_TEAM: "" },
          "prod",
        );
        expect(r.code).toBe(2);
        expect(r.err).toContain("STRIPE_PRICE_TEAM is required for billing");
        BAD(r);
      });
      it("the prices must resolve livemode true: a refusal stops the run before anything is migrated, deployed or put; staging and verify only never run the check", () => {
        const ran = (l: string[]) =>
          l.filter((x) => x.includes("stripe-price-livemode.ts"));
        const bad = prod().run(
          "billing",
          { ...live, PRICE_CHECK_EXIT: "1" },
          "prod",
        );
        expect(bad.code).toBe(2);
        expect(bad.err).toContain("the Stripe prices are not live mode");
        expect(ran(bad.log)).toHaveLength(1);
        BAD(bad);
        expect(puts(bad.log)).toEqual([]);
        clean(bad);
        const ok = prod().run("billing", live, "prod");
        expect(ok.code, ok.err).toBe(0);
        expect(ran(ok.log)).toHaveLength(1);
        // The check comes after the key is validated, so a test key never reaches it.
        const testKey = prod().run(
          "billing",
          { STRIPE_SECRET_KEY: STRIPE_KEY },
          "prod",
        );
        expect(testKey.code).toBe(2);
        expect(ran(testKey.log)).toEqual([]);
        const stg = prod().run("billing", { PRICE_CHECK_EXIT: "1" }, "staging");
        expect(stg.code, stg.err).toBe(0);
        expect(ran(stg.log)).toEqual([]);
        const v = prod({
          exists: ["oa-p-billing"],
          secrets: {
            "oa-p-billing": ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"],
          },
        }).run(
          "billing",
          {
            VERIFY_ONLY: "1",
            STRIPE_SECRET_KEY: "",
            STRIPE_WEBHOOK_SECRET: "",
            PRICE_CHECK_EXIT: "1",
          },
          "prod",
        );
        expect(ran(v.log)).toEqual([]);
      });
      it("verify only: nothing deployed or put, no secret needed, every check runs", () => {
        const r = prod({
          exists: ["oa-p-billing"],
          secrets: {
            "oa-p-billing": ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"],
          },
        }).run(
          "billing",
          {
            VERIFY_ONLY: "1",
            STRIPE_SECRET_KEY: "",
            STRIPE_WEBHOOK_SECRET: "",
          },
          "prod",
        );
        expect(r.err).toBe("");
        expect(r.code).toBe(0);
        expect(noDeploy(r.log)).toEqual([]);
        expect(r.out).toContain("prod billing: verified (verify only)");
      });
    });

    it("migrates the D1 first, deploys with its ids and the four prices, puts both secrets, deploys again, then verifies", () => {
      const r = stg().run("billing", {}, "staging");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      // The schema before the Worker.
      const order = r.log.filter((l) =>
        /^(node .*billing-db|wrapper|stdin-len)/.test(l),
      );
      expect(order[0]).toBe(
        `node --experimental-strip-types --no-warnings ${join(root, "scripts/ops/billing-db.ts")} staging`,
      );
      expect(order.slice(1).map((l) => l.split(" ")[0])).toEqual([
        "wrapper",
        "stdin-len",
        "stdin-len",
        "wrapper",
      ]);
      const w = r.log.filter((l) => l.startsWith("wrapper billing staging "));
      expect(w).toHaveLength(2);
      expect(w[0]).toContain(`bdb=${BDB}`);
      expect(w[0]).toContain(`reg=${REG}`);
      expect(puts(r.log)).toEqual([
        "STRIPE_SECRET_KEY",
        "STRIPE_WEBHOOK_SECRET",
      ]);
      expect(r.out).toContain("staging billing: deployed and verified");
      clean(r);
    });

    it("a run without the Stripe key, the webhook secret or a price fails clearly before anything is migrated, deployed or put", () => {
      for (const k of [
        "STRIPE_SECRET_KEY",
        "STRIPE_WEBHOOK_SECRET",
        ...Object.keys(PRICES),
        "BILLING_DB_ID",
        "MAIN_BILLING_MIGRATION_LOCK",
      ])
        for (const v of ["", "unset"]) {
          const env: Record<string, string> = { [k]: "" };
          const r = stg().run("billing", env, "staging");
          expect(r.code, `${k} ${v}`).toBe(2);
          expect(r.err).toContain(`${k} is required for billing`);
          BAD(r);
          expect(puts(r.log)).toEqual([]);
          clean(r);
        }
    });

    it("a live key, a non-test key or a malformed secret or price is refused without printing it", () => {
      for (const [k, v, want] of [
        ["STRIPE_SECRET_KEY", "sk_live_abcdefgh12345678", "test-mode key"],
        ["STRIPE_SECRET_KEY", "rk_live_abcdefgh12345678", "test-mode key"],
        ["STRIPE_SECRET_KEY", "pk_test_abcdefgh12345678", "test-mode key"],
        ["STRIPE_SECRET_KEY", "sk_test_short", "test-mode key"],
        [
          "STRIPE_WEBHOOK_SECRET",
          "NEVERAPPEARnoprefix0123456789",
          "signing secret",
        ],
        ["STRIPE_PRICE_TEAM", "prod_1Abc", "price id"],
        ["STRIPE_PRICE_SOLO_YEARLY", "price_1 Abc", "price id"],
        ["STRIPE_PRICE_TEAM_YEARLY", "prod_1Abc", "price id"],
        ["STRIPE_PRICE_SOLO_MONTHLY_LEGACY", "prod_1Abc", "price id"],
        ["STRIPE_PRICE_SOLO_YEARLY_LEGACY", "prod_1Abc", "price id"],
        ["STRIPE_PRICE_AI_TOPUP_5", "prod_1Abc", "price id"],
        ["STRIPE_PRICE_AI_TOPUP_20", "prod_1Abc", "price id"],
        ["STRIPE_PRICE_AI_TOPUP_10", "prod_1Abc", "price id"],
        ["STRIPE_PRICE_AI_TOPUP_24", "prod_1Abc", "price id"],
        ["STRIPE_PORTAL_CONFIG", "bpc_1 Abc", "portal configuration id"],
      ] as const) {
        const r = stg().run("billing", { [k]: v }, "staging");
        expect(r.code, `${k}=${v}`).toBe(2);
        expect(r.err).toContain(want);
        BAD(r);
        expect([r.out, r.err, ...r.log].join("\n")).not.toContain(v);
      }
    });

    it("a migration that fails stops the run before the Worker is deployed", () => {
      const r = stg().run("billing", { NODE_EXIT: "1" }, "staging");
      expect(r.code).toBe(1);
      expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
      expect(puts(r.log)).toEqual([]);
    });

    it("verify only: migrations are only verified, nothing deployed or put, no secret needed, every check runs", () => {
      const env = {
        VERIFY_ONLY: "1",
        STRIPE_SECRET_KEY: "",
        STRIPE_WEBHOOK_SECRET: "",
      };
      const s = stg({
        exists: ["oa-s-billing"],
        secrets: {
          "oa-s-billing": ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"],
        },
      });
      const r = s.run("billing", env, "staging");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(noDeploy(r.log)).toEqual([]);
      expect(puts(r.log)).toEqual([]);
      expect(r.log.filter((l) => l.includes("billing-db"))).toHaveLength(1);
      expect(r.out).toContain("staging billing: verified (verify only)");
    });

    it("the read-back refuses a wrong D1, registry, var or price, an extra or missing secret, and a wrong schedule", () => {
      const live = (mut: (b: Record<string, unknown>[]) => void) => {
        const b = JSON.parse(NEXT["oa-s-billing"] as string).result.bindings;
        mut(b);
        return settingsOff(b);
      };
      for (const [why, next, want] of [
        [
          "D1",
          live((b) => {
            (b[0] as { id: string }).id = DB;
          }),
          "BILLING_DB: got",
        ],
        [
          "registry",
          live((b) => {
            (b[1] as { namespace_id: string }).namespace_id = DIRREG;
          }),
          "BROKER_REGISTRY: got",
        ],
        [
          "price",
          live((b) => {
            (
              b.find((x) => x.name === "STRIPE_PRICE_TEAM") as { text: string }
            ).text = "price_1Other";
          }),
          "billing vars: got",
        ],
        [
          "extra binding",
          live((b) => {
            b.push({
              type: "kv_namespace",
              name: "HOSTS",
              namespace_id: HOSTS,
            });
          }),
          "bindings: got",
        ],
      ] as const) {
        const s = stg({ next: { "oa-s-billing": next } });
        const r = s.run("billing", {}, "staging");
        expect(r.code, why).toBe(1);
        expect(r.err, why).toContain(want);
      }
      const extra = stg({ secrets: { "oa-s-billing": ["EXTRA_SECRET"] } }).run(
        "billing",
        {},
        "staging",
      );
      expect(extra.code).toBe(1);
      expect(extra.err).toContain("oa-s-billing secrets are");
      const sched = stg();
      writeFileSync(
        join(sched.state, "oa-s-billing.schedules.json"),
        JSON.stringify({
          success: true,
          result: { schedules: [{ cron: "*/5 * * * *" }] },
        }),
      );
      const bad = sched.run("billing", {}, "staging");
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("oa-s-billing schedules are");
    });
  });

  describe("provision-token", () => {
    const secret = (over: Record<string, unknown> = {}) =>
      JSON.stringify([
        {
          id: "x",
          name: "oa-p-provision-token",
          modified: "2026-10-30T10:00:00Z",
          ...over,
        },
      ]);
    it("reads back the secret's name and modified time, and writes nothing", () => {
      for (const verify of ["", "1"]) {
        const r = setup({ files: { "store-secrets.json": secret() } }).run(
          "provision-token",
          { VERIFY_ONLY: verify },
        );
        expect(r.err).toBe("");
        expect(r.code).toBe(0);
        expect(r.out).toContain(
          "oa-p-provision-token: present in Secrets Store, modified 2026-10-30T10:00:00Z",
        );
        expect(r.writes).toEqual([]);
        expect(r.log.filter((l) => /^(pnpm|wrapper) /.test(l))).toEqual([]);
        expect(
          r.log.some((l) =>
            l.includes(
              `/secrets_store/stores/${STORE}/secrets?search=oa-p-provision-token&`,
            ),
          ),
        ).toBe(true);
        clean(r);
      }
    });
    it("a missing secret fails with the Secrets Store link; a failed listing or a twin fails", () => {
      const none = setup().run("provision-token");
      expect(none.code).toBe(1);
      expect(none.err).toContain(
        "oa-p-provision-token is not in Secrets Store",
      );
      expect(none.err).toContain(
        "https://dash.cloudflare.com/?to=/:account/secrets-store",
      );
      // Another env's secret is not this one.
      expect(
        setup({
          files: {
            "store-secrets.json": secret({ name: "oa-s-provision-token" }),
          },
        }).run("provision-token").code,
      ).toBe(1);
      const failed = setup({ files: { "fail-store": "" } }).run(
        "provision-token",
      );
      expect(failed.code).toBe(1);
      expect(failed.err).toContain("list Secrets Store secrets failed");
      const two = JSON.stringify([
        ...JSON.parse(secret()),
        ...JSON.parse(secret()),
      ]);
      expect(
        setup({ files: { "store-secrets.json": two } }).run("provision-token")
          .code,
      ).toBe(1);
    });
  });

  describe("provisioner", () => {
    const ready = {
      "queues.json": JSON.stringify([
        { queue_name: "oa-p-signups" },
        { queue_name: "oa-p-signups-dlq" },
        { queue_name: "oa-p-fleet-wake" },
      ]),
      "r2-oa-p-releases": "",
    };
    it("first run: creates the queues and the releases bucket, deploys, reads every binding back", () => {
      const r = setup({ queues: queueList([]) }).run("provisioner");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.writes).toEqual([
        'WRITE POST /queues {"queue_name":"oa-p-signups"}',
        'WRITE POST /queues {"queue_name":"oa-p-signups-dlq"}',
        'WRITE POST /queues {"queue_name":"oa-p-fleet-wake"}',
        'WRITE POST /r2/buckets {"name":"oa-p-releases"}',
      ]);
      const w = r.log.find((l) => l.startsWith("wrapper provisioner prod "));
      expect(w).toContain(`db=${DB}`);
      expect(r.out).toContain("prod provisioner: deployed and verified");
      clean(r);
    });
    it("a rerun creates nothing; verify only refuses a missing queue and writes nothing", () => {
      const again = setup({ files: ready }).run("provisioner");
      expect(again.code, again.err).toBe(0);
      expect(again.writes).toEqual([]);
      const v = setup({
        exists: ["oa-p-provisioner"],
        queues: queueList([]),
      }).run("provisioner", {
        VERIFY_ONLY: "1",
      });
      expect(v.code).toBe(1);
      expect(v.err).toContain("queue oa-p-signups does not exist");
      expect(v.writes).toEqual([]);
    });
    it("a failed queue or bucket read stops before any create or deploy", () => {
      for (const f of ["fail-queues", "fail-r2"]) {
        const r = setup({ files: { [f]: "" } }).run("provisioner");
        expect(r.code, f).toBe(1);
        expect(r.writes.filter((w) => w.includes("/r2/buckets "))).toEqual([]);
        expect(r.log.some((l) => l.startsWith("wrapper"))).toBe(false);
      }
    });
    it("refuses a deployed binding, var or secret that isn't the committed one", () => {
      const base = NEXT["oa-p-provisioner"] as string;
      for (const [label, next, msg] of [
        ["store", base.replace(STORE, "f".repeat(32)), "PROVISION_TOKEN: got"],
        [
          "workflow",
          base.replace("oa-p-manage-install", "oa-p-other"),
          "MANAGE_INSTALL: got",
        ],
        [
          "var",
          base.replace('"text":"20"', '"text":"21"'),
          "provisioner vars: got",
        ],
        [
          "extra",
          settings([
            ...JSON.parse(base).result.bindings,
            { type: "kv_namespace", name: "X", namespace_id: "y" },
          ]),
          "bindings: got",
        ],
        [
          "observability",
          settings(JSON.parse(base).result.bindings, false),
          "observability",
        ],
        [
          "invocation logs missing",
          settings(JSON.parse(base).result.bindings, true, null),
          "observability invocation_logs",
        ],
        [
          "invocation logs",
          settings(JSON.parse(base).result.bindings, true, true),
          "observability invocation_logs",
        ],
      ] as const) {
        const r = setup({
          files: ready,
          next: { "oa-p-provisioner": next },
        }).run("provisioner");
        expect(r.code, label).toBe(1);
        expect(r.err, label).toContain(msg);
      }
      const sec = setup({
        files: ready,
        secrets: { "oa-p-provisioner": ["LEAK"] },
      }).run("provisioner");
      expect(sec.code).toBe(1);
      expect(sec.err).toContain(
        "oa-p-provisioner has secrets 'LEAK OPTOUT_ROOT_KEY '",
      );
    });
  });

  describe("the opt-out keys (open-artifacts#2652): only where the tag's config turns the list on", () => {
    const KEYS = ["OPTOUT_STORE_KEY", "OPTOUT_TOKEN_KEY", "MEMBER_STORE_KEY"];
    const stg = ["oa-s-provisioner", "oa-s-auth-broker", "oa-s-billing"];
    const widgets = {
      "widgets.json": JSON.stringify([
        { name: "oa-s-turnstile", sitekey: "0x4AAAAAAAtest_key-1" },
      ]),
    };
    const base = ["ADMIN_BROKER_KEY", "ADMIN_IDENTITIES", "ADMIN_SESSION_KEY"];
    const live = [...base, ...KEYS, "SIGNUP_BROKER_KEY"];
    const SKEY = "install:i00000signup";
    const AKEY = "install:i000000admin";
    const entry = (id: string, origin: string) =>
      JSON.stringify({
        installId: id,
        origin,
        keys: [{ kid: "k".repeat(16), x: "x".repeat(43) }],
        domains: [],
      });
    const files = {
      ...widgets,
      "kvns.json": JSON.stringify([
        { id: OAUTH, title: "oa-s-provisioning-oauth" },
      ]),
      [`kv-${REG}-${AKEY}`]: entry(
        "i000000admin",
        "https://admin.open-artifacts-staging.app",
      ),
      [`kv-${REG}-${SKEY}`]: entry(
        "i00000signup",
        "https://signup.open-artifacts-staging.app",
      ),
    };
    const go = (
      secrets: string[],
      extra: Record<string, string> = {},
      env: Record<string, string> = {},
    ) =>
      setup({
        exists: stg,
        secrets: { "oa-s-provisioning": secrets },
        files: { ...files, ...extra },
      }).run("provisioning", { NEW_KV: OAUTH, ...env }, "staging");

    it("staging: both are generated once when absent, never printed", () => {
      const r = go(base.concat("SIGNUP_BROKER_KEY"));
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      for (const k of KEYS) expect(puts(r.log)).toContain(k);
      clean(r);
    });
    it("staging: present keys are never overwritten, even when the list is read wrongly empty", () => {
      const r = go(live);
      expect(r.code, r.err).toBe(0);
      for (const k of KEYS) expect(puts(r.log)).not.toContain(k);
      const again = go(live, { "empty-secret-reads": "99" });
      for (const k of KEYS) expect(puts(again.log)).not.toContain(k);
    });
    it("staging: an optional POSTHOG_KEY (open-artifacts#2479, signed_up) passes the read-back", () => {
      const r = go(live.concat("POSTHOG_KEY"), {}, { VERIFY_ONLY: "1" });
      expect(r.code, r.err).toBe(0);
    });
    it("staging: the read-back requires them", () => {
      const r = go(
        live.filter((n) => n !== "OPTOUT_TOKEN_KEY"),
        {},
        { VERIFY_ONLY: "1" },
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain("secrets are");
    });
    it("prod (OPTOUT_LIST 0, MEMBER_INDEX 1): MEMBER_STORE_KEY is made, neither opt-out key is", () => {
      const r = setup({
        exists: ["oa-p-provisioner", "oa-p-auth-broker"],
      }).run("provisioning");
      expect(r.code, r.err).toBe(0);
      expect(puts(r.log)).toContain("MEMBER_STORE_KEY");
      for (const k of ["OPTOUT_STORE_KEY", "OPTOUT_TOKEN_KEY"])
        expect(puts(r.log)).not.toContain(k);
    });
    it("provisioner: OPTOUT_ROOT_KEY is made once, before the one deploy, in staging and prod", () => {
      for (const [p, env] of [
        ["s", "staging"],
        ["p", "prod"],
      ] as const) {
        const r = setup({ exists: [`oa-${p}-billing`] }).run(
          "provisioner",
          {},
          env,
        );
        expect(r.code, `${env}: ${r.err}`).toBe(0);
        expect(puts(r.log), env).toEqual(["OPTOUT_ROOT_KEY"]);
        // Put before the one deploy: the Worker never serves without it.
        const w = r.log.flatMap((l, i) =>
          l.startsWith("wrapper provisioner") ? [i] : [],
        );
        expect(w, env).toHaveLength(1);
        const put = r.log.findIndex((l) =>
          l.startsWith("stdin-len OPTOUT_ROOT_KEY"),
        );
        expect(put, env).toBeGreaterThanOrEqual(0);
        expect(put, env).toBeLessThan(w[0] as number);
        clean(r);
        const kept = setup({
          exists: [`oa-${p}-billing`, `oa-${p}-provisioner`],
          secrets: { [`oa-${p}-provisioner`]: ["OPTOUT_ROOT_KEY"] },
        }).run("provisioner", {}, env);
        expect(kept.code, `${env}: ${kept.err}`).toBe(0);
        expect(puts(kept.log), env).toEqual([]);
      }
    });
    // open-artifacts#2479: POSTHOG_KEY is set by hand, present or absent is clean.
    it("provisioner: an optional POSTHOG_KEY secret (binding and name) passes the read-back", () => {
      const next = JSON.parse(NEXT["oa-s-provisioner"] as string);
      next.result.bindings.push({ type: "secret_text", name: "POSTHOG_KEY" });
      const r = setup({
        exists: ["oa-s-billing", "oa-s-provisioner"],
        secrets: { "oa-s-provisioner": ["OPTOUT_ROOT_KEY", "POSTHOG_KEY"] },
        next: { "oa-s-provisioner": JSON.stringify(next) },
      }).run("provisioner", {}, "staging");
      expect(r.code, r.err).toBe(0);
      expect(puts(r.log)).toEqual([]);
    });
    // open-artifacts#3947: QUONFIG_SDK_KEY is optional; trimmed when set,
    // stripped from child wrangler env, deleted when unset, and redacted on
    // plain_text var drift.
    it("provisioner: optional QUONFIG_SDK_KEY is put (trimmed) when non-empty, stripped from wrangler child env, passes read-back, and never leaks", () => {
      const key = "qf_sk_NEVER_LEAK_IN_LOGS_0123456789";
      const next = JSON.parse(NEXT["oa-s-provisioner"] as string);
      next.result.bindings.push({
        type: "secret_text",
        name: "QUONFIG_SDK_KEY",
      });
      const s = setup({
        exists: ["oa-s-billing", "oa-s-provisioner"],
        secrets: {
          "oa-s-provisioner": ["OPTOUT_ROOT_KEY", "QUONFIG_SDK_KEY"],
        },
        next: { "oa-s-provisioner": JSON.stringify(next) },
      });
      const r = s.run(
        "provisioner",
        { QUONFIG_SDK_KEY: `  ${key}\n` },
        "staging",
      );
      expect(r.code, r.err).toBe(0);
      expect(puts(r.log)).toEqual(["QUONFIG_SDK_KEY"]);
      expect(deletes(r.log)).toEqual([]);
      expect(
        readFileSync(
          join(s.state, "oa-s-provisioner.secret-val-QUONFIG_SDK_KEY"),
          "utf8",
        ),
      ).toBe(key);
      // Neither wrangler secret put nor deploy wrapper inherited QUONFIG_SDK_KEY in env.
      expect(r.log.filter((l) => l.startsWith("leaked-env"))).toEqual([]);
      expect(r.out).not.toContain(key);
      expect(r.err).not.toContain(key);
    });
    it("provisioner: empty or whitespace-only QUONFIG_SDK_KEY does not put and passes read-back when absent", () => {
      for (const val of ["", "   \t\n  "]) {
        const r = setup({
          exists: ["oa-s-billing", "oa-s-provisioner"],
          secrets: { "oa-s-provisioner": ["OPTOUT_ROOT_KEY"] },
        }).run("provisioner", { QUONFIG_SDK_KEY: val }, "staging");
        expect(r.code, r.err).toBe(0);
        expect(puts(r.log)).toEqual([]);
        expect(deletes(r.log)).toEqual([]);
        expect(r.log.filter((l) => l.startsWith("leaked-env"))).toEqual([]);
      }
    });
    it("provisioner: unset or whitespace-only QUONFIG_SDK_KEY deletes an existing stale key via CF API and verifies absence", () => {
      const envs: Record<string, string>[] = [
        {},
        { QUONFIG_SDK_KEY: "  \t\n " },
      ];
      for (const env of envs) {
        const next = JSON.parse(NEXT["oa-s-provisioner"] as string);
        next.result.bindings.push({
          type: "secret_text",
          name: "QUONFIG_SDK_KEY",
        });
        const r = setup({
          exists: ["oa-s-billing", "oa-s-provisioner"],
          secrets: {
            "oa-s-provisioner": ["OPTOUT_ROOT_KEY", "QUONFIG_SDK_KEY"],
          },
          next: { "oa-s-provisioner": JSON.stringify(next) },
        }).run("provisioner", env, "staging");
        expect(r.code, r.err).toBe(0);
        expect(puts(r.log)).toEqual([]);
        expect(deletes(r.log)).toEqual([]);
        expect(r.writes).toContain(
          "WRITE DELETE /workers/scripts/oa-s-provisioner/secrets/QUONFIG_SDK_KEY ",
        );
        expect(r.log.filter((l) => l.startsWith("leaked-env"))).toEqual([]);
      }
    });
    it("provisioner: read-back fails when QUONFIG_SDK_KEY was supplied but is absent after deploy", () => {
      const r = setup({
        exists: ["oa-s-billing", "oa-s-provisioner"],
        secrets: { "oa-s-provisioner": ["OPTOUT_ROOT_KEY"] },
      }).run(
        "provisioner",
        { QUONFIG_SDK_KEY: "qf_sk_missing_readback" },
        "staging",
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain("want 'OPTOUT_ROOT_KEY,QUONFIG_SDK_KEY'");
    });
    it("provisioner: vars_are redacts drifted plaintext QUONFIG_SDK_KEY and TURNSTILE_SITEKEY bindings", () => {
      const leakedQuonfig = "qf_sk_PLAINTEXT_DRIFT_SECRET_999";
      const leakedTurnstile = "0x4AAAAAAA_PLAINTEXT_DRIFT_SITEKEY_999";
      const next = JSON.parse(NEXT["oa-s-provisioner"] as string);
      next.result.bindings.push(
        {
          type: "plain_text",
          name: "QUONFIG_SDK_KEY",
          text: leakedQuonfig,
        },
        {
          type: "plain_text",
          name: "TURNSTILE_SITEKEY",
          text: leakedTurnstile,
        },
      );
      const r = setup({
        exists: ["oa-s-billing", "oa-s-provisioner"],
        secrets: { "oa-s-provisioner": ["OPTOUT_ROOT_KEY"] },
        next: { "oa-s-provisioner": JSON.stringify(next) },
      }).run("provisioner", {}, "staging");
      expect(r.code).toBe(1);
      expect(r.err).toContain('"QUONFIG_SDK_KEY":"<redacted>"');
      expect(r.err).toContain('"TURNSTILE_SITEKEY":"<redacted>"');
      expect(r.err).not.toContain(leakedQuonfig);
      expect(r.err).not.toContain(leakedTurnstile);
      expect(r.out).not.toContain(leakedQuonfig);
      expect(r.out).not.toContain(leakedTurnstile);
    });
    it("provisioner: any other extra secret is still refused", () => {
      const r = setup({
        exists: ["oa-s-billing", "oa-s-provisioner"],
        secrets: { "oa-s-provisioner": ["OPTOUT_ROOT_KEY", "OTHER_KEY"] },
      }).run("provisioner", {}, "staging");
      expect(r.code).toBe(1);
    });
  });

  describe("auth-broker connector presets (#1080, open-artifacts#6066)", () => {
    const BASE = ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"];
    const GH = {
      GITHUB_MCP_CLIENT_ID: "gh-client-id",
      GITHUB_MCP_CLIENT_SECRET: "gh-client-secret-MARK",
    };
    const SL = {
      SLACK_MCP_CLIENT_ID: "slack-client-id",
      SLACK_MCP_CLIENT_SECRET: "slack-client-secret-MARK",
    };
    const GOOG = {
      GOOGLE_MCP_CLIENT_ID: "google-client-id",
      GOOGLE_MCP_CLIENT_SECRET: "google-client-secret-MARK",
    };
    const NONE = {
      GITHUB_MCP_CLIENT_ID: "",
      GITHUB_MCP_CLIENT_SECRET: "",
      SLACK_MCP_CLIENT_ID: "",
      SLACK_MCP_CLIENT_SECRET: "",
      GOOGLE_MCP_CLIENT_ID: "",
      GOOGLE_MCP_CLIENT_SECRET: "",
    };
    const GH_NAMES = ["GITHUB_MCP_CLIENT_ID", "GITHUB_MCP_CLIENT_SECRET"];
    const SL_NAMES = ["SLACK_MCP_CLIENT_ID", "SLACK_MCP_CLIENT_SECRET"];
    const GOOG_NAMES = ["GOOGLE_MCP_CLIENT_ID", "GOOGLE_MCP_CLIENT_SECRET"];

    it("no pair set: nothing extra is put and the deploy passes", () => {
      const r = setup().run("auth-broker", NONE);
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(puts(r.log)).toEqual(["GOOGLE_CLIENT_SECRET", "BROKER_STATE_KEY"]);
      expect(r.out).toContain("prod auth-broker: deployed and verified");
      clean(r);
    });

    it("GitHub pair only: both are put as secrets, ids included, and read back", () => {
      const r = setup().run("auth-broker", { ...NONE, ...GH });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(puts(r.log)).toEqual([
        "GOOGLE_CLIENT_SECRET",
        "BROKER_STATE_KEY",
        ...GH_NAMES,
      ]);
      expect(r.out).not.toContain("MARK");
      expect(r.err).not.toContain("MARK");
      clean(r);
    });

    it("Slack pair only: both are put as secrets and read back", () => {
      const r = setup().run("auth-broker", { ...NONE, ...SL });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(puts(r.log)).toEqual([
        "GOOGLE_CLIENT_SECRET",
        "BROKER_STATE_KEY",
        ...SL_NAMES,
      ]);
      clean(r);
    });

    it("Google pair only: both are put as secrets on oa-p-auth-broker, redacted, and read back", () => {
      const r = setup().run("auth-broker", { ...NONE, ...GOOG });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(puts(r.log)).toEqual([
        "GOOGLE_CLIENT_SECRET",
        "BROKER_STATE_KEY",
        ...GOOG_NAMES,
      ]);
      expect(r.out).not.toContain("MARK");
      expect(r.err).not.toContain("MARK");
      clean(r);
    });

    it("all pairs: all six are put and the read-back is the exact eight", () => {
      const r = setup().run("auth-broker", { ...GH, ...SL, ...GOOG });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(puts(r.log)).toEqual([
        "GOOGLE_CLIENT_SECRET",
        "BROKER_STATE_KEY",
        ...GH_NAMES,
        ...SL_NAMES,
        ...GOOG_NAMES,
      ]);
      expect(r.out).not.toContain("MARK");
      expect(r.err).not.toContain("MARK");
      clean(r);
    });

    it("a re-run on a Worker that has the pairs puts them again (rotation) and passes", () => {
      const r = setup({
        exists: ["oa-p-auth-broker"],
        secrets: {
          "oa-p-auth-broker": [
            ...BASE,
            ...GH_NAMES,
            ...SL_NAMES,
            ...GOOG_NAMES,
          ],
        },
      }).run("auth-broker", { ...GH, ...SL, ...GOOG });
      expect(r.code, r.err).toBe(0);
      expect(puts(r.log)).toEqual([
        "GOOGLE_CLIENT_SECRET",
        ...GH_NAMES,
        ...SL_NAMES,
        ...GOOG_NAMES,
      ]);
      expect(r.out).not.toContain("MARK");
      expect(r.err).not.toContain("MARK");
    });

    for (const [label, half] of [
      ["GitHub id without its secret", { GITHUB_MCP_CLIENT_ID: "gh-id" }],
      [
        "GitHub secret without its id",
        { GITHUB_MCP_CLIENT_SECRET: "gh-secret" },
      ],
      ["Slack id without its secret", { SLACK_MCP_CLIENT_ID: "sl-id" }],
      ["Slack secret without its id", { SLACK_MCP_CLIENT_SECRET: "sl-secret" }],
      ["Google id without its secret", { GOOGLE_MCP_CLIENT_ID: "g-id" }],
      [
        "Google secret without its id",
        { GOOGLE_MCP_CLIENT_SECRET: "g-secret-MARK" },
      ],
    ] as const) {
      for (const verify of ["", "1"]) {
        it(`refuses ${label} before any wrangler call (${verify ? "verify only" : "deploy"})`, () => {
          const r = setup().run("auth-broker", {
            ...NONE,
            ...half,
            VERIFY_ONLY: verify,
          });
          expect(r.code).toBe(1);
          expect(r.err).toContain("must be set together");
          expect(r.log.filter((l) => /^(pnpm|wrapper) /.test(l))).toEqual([]);
          expect(puts(r.log)).toEqual([]);
          expect(r.out + r.err).not.toMatch(/-secret|MARK/);
        });
      }
    }

    it("a half pair beside a whole one still refuses, and puts nothing", () => {
      const r = setup().run("auth-broker", {
        ...NONE,
        ...GH,
        SLACK_MCP_CLIENT_ID: "sl-id",
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        "SLACK_MCP_CLIENT_ID and SLACK_MCP_CLIENT_SECRET must be set together",
      );
      expect(puts(r.log)).toEqual([]);
      expect(r.log.some((l) => l.startsWith("wrapper"))).toBe(false);

      const g = setup().run("auth-broker", {
        ...NONE,
        ...GH,
        ...SL,
        GOOGLE_MCP_CLIENT_ID: "g-id",
      });
      expect(g.code).toBe(1);
      expect(g.err).toContain(
        "GOOGLE_MCP_CLIENT_ID and GOOGLE_MCP_CLIENT_SECRET must be set together",
      );
      expect(puts(g.log)).toEqual([]);
      expect(g.log.some((l) => l.startsWith("wrapper"))).toBe(false);
    });

    it("the read-back refuses an unexpected secret name", () => {
      const r = setup({
        exists: ["oa-p-auth-broker"],
        secrets: { "oa-p-auth-broker": [...BASE, "EXTRA_SECRET"] },
      }).run("auth-broker", { GOOGLE_CLIENT_SECRET: "", ...NONE });
      expect(r.code).toBe(1);
      expect(r.err).toContain("oa-p-auth-broker secrets are");
      expect(r.err).toContain("EXTRA_SECRET");
    });

    it("the read-back refuses a configured preset's secrets on a Worker when none is configured", () => {
      const r = setup({
        exists: ["oa-p-auth-broker"],
        secrets: { "oa-p-auth-broker": [...BASE, ...GH_NAMES] },
      }).run("auth-broker", { ...NONE, GOOGLE_CLIENT_SECRET: "" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("oa-p-auth-broker secrets are");
      expect(r.err).toContain("GITHUB_MCP_CLIENT_ID");

      const g = setup({
        exists: ["oa-p-auth-broker"],
        secrets: { "oa-p-auth-broker": [...BASE, ...GOOG_NAMES] },
      }).run("auth-broker", { ...NONE, GOOGLE_CLIENT_SECRET: "" });
      expect(g.code).toBe(1);
      expect(g.err).toContain("oa-p-auth-broker secrets are");
      expect(g.err).toContain("GOOGLE_MCP_CLIENT_ID");
    });

    it("the read-back refuses an extra name beside a configured pair", () => {
      const r = setup({
        exists: ["oa-p-auth-broker"],
        secrets: {
          "oa-p-auth-broker": [...BASE, ...GH_NAMES, "SLACK_MCP_CLIENT_ID"],
        },
      }).run("auth-broker", { ...NONE, ...GH });
      expect(r.code).toBe(1);
      expect(r.err).toContain("oa-p-auth-broker secrets are");
      expect(r.err).toContain("SLACK_MCP_CLIENT_ID");
    });

    it("verify only: a given pair must already be on the Worker, and is not put", () => {
      const ok = setup({
        exists: ["oa-p-auth-broker"],
        secrets: { "oa-p-auth-broker": [...BASE, ...GH_NAMES, ...GOOG_NAMES] },
      }).run("auth-broker", { ...NONE, ...GH, ...GOOG, VERIFY_ONLY: "1" });
      expect(ok.code, ok.err).toBe(0);
      expect(puts(ok.log)).toEqual([]);
      const missing = setup({
        exists: ["oa-p-auth-broker"],
        secrets: { "oa-p-auth-broker": [...BASE, ...GH_NAMES] },
      }).run("auth-broker", { ...NONE, ...GH, ...GOOG, VERIFY_ONLY: "1" });
      expect(missing.code).toBe(1);
      expect(missing.err).toContain("oa-p-auth-broker secrets are");
    });
  });

  describe("auth-broker optional sign-in providers (open-artifacts#3087)", () => {
    const BASE = ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"];
    const APPLE_PEM =
      "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgMARK1\nSECONDLINEofPEMpayloadMARK2\n-----END PRIVATE KEY-----\n";
    const GH = {
      GITHUB_CLIENT_ID: "gh-signin-id",
      GITHUB_CLIENT_SECRET: "gh-signin-secret-MARK",
    };
    const MS = {
      MICROSOFT_CLIENT_ID: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
      MICROSOFT_CLIENT_SECRET: "ms-signin-secret-MARK",
    };
    const APPLE = {
      APPLE_CLIENT_ID: "com.openartifacts.signin",
      APPLE_TEAM_ID: "TEAM123456",
      APPLE_KEY_ID: "KEY1234567",
      APPLE_PRIVATE_KEY: APPLE_PEM,
    };
    const NONE = {
      GITHUB_CLIENT_ID: "",
      GITHUB_CLIENT_SECRET: "",
      MICROSOFT_CLIENT_ID: "",
      MICROSOFT_CLIENT_SECRET: "",
      BROKER_MICROSOFT_CLIENT_ID: "",
      APPLE_CLIENT_ID: "",
      APPLE_TEAM_ID: "",
      APPLE_KEY_ID: "",
      APPLE_PRIVATE_KEY: "",
    };

    it("puts complete GitHub, Microsoft, and Apple groups via stdin, preserving multi-line PEM intact and redacting values", () => {
      const s = setup();
      const r = s.run("auth-broker", { ...NONE, ...GH, ...MS, ...APPLE });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(puts(r.log)).toEqual([
        "GOOGLE_CLIENT_SECRET",
        "BROKER_STATE_KEY",
        "GITHUB_CLIENT_ID",
        "GITHUB_CLIENT_SECRET",
        "MICROSOFT_CLIENT_ID",
        "MICROSOFT_CLIENT_SECRET",
        "APPLE_CLIENT_ID",
        "APPLE_TEAM_ID",
        "APPLE_KEY_ID",
        "APPLE_PRIVATE_KEY",
      ]);
      expect(r.log).toContain("secret-bulk APPLE_PRIVATE_KEY");
      expect(
        JSON.parse(
          readFileSync(
            join(
              s.state,
              "oa-p-auth-broker.secret-bulk-json-APPLE_PRIVATE_KEY",
            ),
            "utf8",
          ),
        ),
      ).toEqual({ APPLE_PRIVATE_KEY: APPLE_PEM });
      expect(
        readFileSync(
          join(s.state, "oa-p-auth-broker.secret-val-APPLE_PRIVATE_KEY"),
          "utf8",
        ),
      ).toBe(APPLE_PEM);
      expect(r.out + r.err).not.toContain("MARK");
      expect(r.out + r.err).not.toContain("BEGIN PRIVATE KEY");
      clean(r);
    });

    it("refuses a partial live-only sign-in credential group (e.g. only APPLE_KEY_ID live) before any wrangler call in deploy and verify-only modes", () => {
      for (const verify of ["", "1"]) {
        const r = setup({
          exists: ["oa-p-auth-broker"],
          secrets: {
            "oa-p-auth-broker": [...BASE, "APPLE_KEY_ID"],
          },
        }).run("auth-broker", { ...NONE, VERIFY_ONLY: verify });
        expect(r.code, verify).toBe(1);
        expect(r.err, verify).toContain(
          "incomplete sign-in provider credentials",
        );
        expect(r.err, verify).toContain("APPLE_CLIENT_ID");
        expect(r.err, verify).toContain("APPLE_PRIVATE_KEY");
        expect(puts(r.log), verify).toEqual([]);
        expect(
          r.log.some((l) => l.startsWith("wrapper")),
          verify,
        ).toBe(false);
      }
    });

    it("fails closed on non-404 Worker settings lookup errors instead of treating the broker as absent and bootstrapping", () => {
      const r = setup({
        exists: ["oa-p-auth-broker"],
        secrets: {
          "oa-p-auth-broker": [...BASE, "APPLE_KEY_ID"],
        },
        files: { "fail-settings": "" },
      }).run("auth-broker", { ...NONE });
      expect(r.code).toBe(1);
      expect(r.err).toContain("read oa-p-auth-broker settings failed");
      expect(r.err).toContain("HTTP 403");
      expect(puts(r.log)).toEqual([]);
      expect(r.log.some((l) => l.startsWith("wrapper"))).toBe(false);
    });

    it("fails closed on empty HTTP 404 settings body and malformed or string-true HTTP 200 settings responses", () => {
      for (const [label, code, body] of [
        ["empty 404", "404", ""],
        ["200 string true", "200", '{"success":"true"}'],
        ["200 trailing garbage", "200", '{"success":true} trailing'],
      ] as const) {
        const r = setup({
          exists: ["oa-p-auth-broker"],
          secrets: {
            "oa-p-auth-broker": [...BASE, "APPLE_KEY_ID"],
          },
          files: { "settings-raw": body, "settings-code": code },
        }).run("auth-broker", { ...NONE });
        expect(r.code, label).toBe(1);
        expect(r.err, label).toContain("read oa-p-auth-broker settings failed");
        expect(r.err, label).toContain(`HTTP ${code}`);
        expect(puts(r.log), label).toEqual([]);
        expect(
          r.log.some((l) => l.startsWith("wrapper")),
          label,
        ).toBe(false);
      }
    });

    it("leaves a complete live-only Microsoft group untouched with zero Microsoft secret writes even when BROKER_MICROSOFT_CLIENT_ID is set", () => {
      const r = setup({
        exists: ["oa-p-auth-broker"],
        secrets: {
          "oa-p-auth-broker": [
            ...BASE,
            "MICROSOFT_CLIENT_ID",
            "MICROSOFT_CLIENT_SECRET",
          ],
        },
      }).run("auth-broker", {
        ...NONE,
        GOOGLE_CLIENT_SECRET: "",
        BROKER_MICROSOFT_CLIENT_ID: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
      });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(puts(r.log)).toEqual([]);
      clean(r);
    });

    it("preserves an existing live MICROSOFT_CLIENT_SECRET untouched and auto-wires BROKER_MICROSOFT_CLIENT_ID", () => {
      const s = setup({
        exists: ["oa-p-auth-broker"],
        secrets: {
          "oa-p-auth-broker": [...BASE, "MICROSOFT_CLIENT_SECRET"],
        },
      });
      const r = s.run("auth-broker", {
        ...NONE,
        GOOGLE_CLIENT_SECRET: "",
        BROKER_MICROSOFT_CLIENT_ID: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
      });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(puts(r.log)).toEqual(["MICROSOFT_CLIENT_ID"]);
      expect(
        readFileSync(
          join(s.state, "oa-p-auth-broker.secret-val-MICROSOFT_CLIENT_ID"),
          "utf8",
        ),
      ).toBe("4bfc38c5-8a0c-468f-b312-eff7ed71d5da");
      clean(r);
    });

    it("omits BROKER_MICROSOFT_CLIENT_ID cleanly when MICROSOFT_CLIENT_SECRET is absent from both env and live Worker", () => {
      const r = setup().run("auth-broker", {
        ...NONE,
        BROKER_MICROSOFT_CLIENT_ID: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
      });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(puts(r.log)).toEqual(["GOOGLE_CLIENT_SECRET", "BROKER_STATE_KEY"]);
      clean(r);
    });

    for (const [label, partial] of [
      ["GitHub id without secret", { GITHUB_CLIENT_ID: "gh-id" }],
      ["GitHub secret without id", { GITHUB_CLIENT_SECRET: "gh-secret-MARK" }],
      ["Microsoft id without secret", { MICROSOFT_CLIENT_ID: "ms-id" }],
      [
        "Microsoft secret without id",
        { MICROSOFT_CLIENT_SECRET: "ms-secret-MARK" },
      ],
      ["Apple client id only", { APPLE_CLIENT_ID: "com.openartifacts.signin" }],
      [
        "Apple 3 of 4 missing private key",
        {
          APPLE_CLIENT_ID: "com.openartifacts.signin",
          APPLE_TEAM_ID: "TEAM123456",
          APPLE_KEY_ID: "KEY1234567",
        },
      ],
    ] as const) {
      it(`refuses ${label} before any wrangler call when live Worker lacks the missing secret`, () => {
        const r = setup().run("auth-broker", { ...NONE, ...partial });
        expect(r.code).toBe(1);
        expect(r.err).toContain("must be set together");
        expect(puts(r.log)).toEqual([]);
        expect(r.log.some((l) => l.startsWith("wrapper"))).toBe(false);
        expect(r.out + r.err).not.toContain("MARK");
      });
    }
  });

  it("auth-broker: the Google secret only when given or absent", () => {
    const keep = setup({
      exists: ["oa-p-auth-broker"],
      secrets: {
        "oa-p-auth-broker": ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"],
      },
    }).run("auth-broker", { GOOGLE_CLIENT_SECRET: "" });
    expect(keep.err).toBe("");
    expect(keep.code).toBe(0);
    expect(puts(keep.log)).toEqual([]);
    const absent = setup().run("auth-broker", { GOOGLE_CLIENT_SECRET: "" });
    expect(absent.code).toBe(1);
    expect(absent.err).toContain(
      "oa-p-auth-broker has no GOOGLE_CLIENT_SECRET",
    );
    expect(puts(absent.log)).toEqual([]);
    // Refused before the deploy: a new env never gets a broker without it,
    // nor does a live Worker that lost it.
    expect(absent.log.some((l) => l.startsWith("wrapper"))).toBe(false);
    const lost = setup({
      exists: ["oa-p-auth-broker"],
      secrets: { "oa-p-auth-broker": ["BROKER_STATE_KEY"] },
    }).run("auth-broker", { GOOGLE_CLIENT_SECRET: "" });
    expect(lost.code).toBe(1);
    expect(lost.log.some((l) => l.startsWith("wrapper"))).toBe(false);
  });

  it("a Worker that takes secrets deploys again after them, so the serving version is tagged (#1040)", () => {
    for (const [t, exists] of [
      ["auth-broker", []],
      ["directory-broker", []],
      ["provisioning", ["oa-p-provisioner", "oa-p-auth-broker"]],
    ] as const) {
      const r = setup({ exists: [...exists] }).run(t);
      expect(r.err, t).toBe("");
      expect(r.code, t).toBe(0);
      const wrappers = r.log.flatMap((l, i) =>
        l.startsWith("wrapper") ? [i] : [],
      );
      const lastPut = r.log.reduce(
        (m, l, i) => (l.startsWith("stdin-len") ? i : m),
        -1,
      );
      expect(wrappers.length, t).toBe(2);
      expect(lastPut, t).toBeGreaterThan(wrappers[0] as number);
      expect(wrappers[1], t).toBeGreaterThan(lastPut);
    }
  });

  it("directory-broker: the Google secret only when given or absent", () => {
    const keep = setup({
      exists: ["oa-p-directory-broker"],
      secrets: {
        "oa-p-directory-broker": [
          "DIRECTORY_STATE_KEY",
          "GOOGLE_DIRECTORY_CLIENT_SECRET",
        ],
      },
    }).run("directory-broker", { GOOGLE_DIRECTORY_CLIENT_SECRET: "" });
    expect(keep.err).toBe("");
    expect(keep.code).toBe(0);
    expect(puts(keep.log)).toEqual([]);
    const absent = setup().run("directory-broker", {
      GOOGLE_DIRECTORY_CLIENT_SECRET: "",
    });
    expect(absent.code).toBe(1);
    expect(absent.err).toContain(
      "oa-p-directory-broker has no GOOGLE_DIRECTORY_CLIENT_SECRET",
    );
    expect(puts(absent.log)).toEqual([]);
    expect(absent.log.some((l) => l.startsWith("wrapper"))).toBe(false);
    const lost = setup({
      exists: ["oa-p-directory-broker"],
      secrets: { "oa-p-directory-broker": ["DIRECTORY_STATE_KEY"] },
    }).run("directory-broker", { GOOGLE_DIRECTORY_CLIENT_SECRET: "" });
    expect(lost.code).toBe(1);
    expect(lost.log.some((l) => l.startsWith("wrapper"))).toBe(false);
  });

  describe("inventory read-back (6.3, the tag's committed OIDC vars)", () => {
    type Env = "staging" | "prod";
    const W8 = readFileSync(
      join(root, "scripts/ops/testdata/inventory-w8.wrangler.jsonc"),
      "utf8",
    );
    const REAL = readFileSync(
      join(root, "apps/inventory/wrangler.jsonc"),
      "utf8",
    );
    const commits = (src: string, env: Env) =>
      "OIDC_JOB_WORKFLOW_REFS" in
      committedVars(src, env, { GITHUB_REPOSITORY_ID: REPO_ID });
    // W8's config verbatim, and the repo's own once it commits the refs (W8
    // merged): the read-back's expectation comes from the config, never a
    // list of our own.
    const CONFIGS = [
      ["W8's config", W8],
      ...(commits(REAL, "prod") ? [["apps/inventory", REAL] as const] : []),
    ] as const;
    const varsFor = (src: string, env: Env) =>
      committedVars(src, env, { GITHUB_REPOSITORY_ID: REPO_ID });
    /** The repo's deploy script and wrangler-env.ts beside this inventory config. */
    const tree = (config: string) => {
      const t = mkdtempSync(join(tmpdir(), "oa-hosted-tree-"));
      for (const f of ["deploy-hosted-platform.sh", "wrangler-env.ts"])
        write(
          join(t, "scripts/ops", f),
          readFileSync(join(root, "scripts/ops", f), "utf8"),
        );
      write(
        join(t, "packages/bundle/src/template.ts"),
        readFileSync(join(root, "packages/bundle/src/template.ts"), "utf8"),
      );
      write(join(t, "apps/inventory/wrangler.jsonc"), config);
      return join(t, "scripts/ops/deploy-hosted-platform.sh");
    };
    const deployed = (
      vars: Record<string, string>,
      extra: Record<string, unknown>[] = [],
    ) =>
      settings([
        { type: "d1", name: "PLATFORM_DB", id: DB },
        { type: "kv_namespace", name: "HOSTS", namespace_id: HOSTS },
        ...Object.entries(vars).map(([name, text]) => ({
          type: "plain_text",
          name,
          text,
        })),
        ...extra,
      ]);
    const go = (
      config: string,
      env: Env,
      next: string,
      opts: {
        secrets?: Record<string, string[]>;
        verifyOnly?: boolean;
        failDelete?: boolean;
      } = {},
    ) => {
      const w = `oa-${env[0]}-inventory`;
      const s = setup({
        next: { [w]: next },
        secrets: opts.secrets,
        // Verify only reads the live Worker: it already holds `next`.
        exists: opts.verifyOnly ? [w] : [],
        files: {
          ...(opts.verifyOnly ? { [`${w}.settings.json`]: next } : {}),
          ...(opts.failDelete ? { "fail-delete": "" } : {}),
        },
      });
      const r = s.sb.run(["bash", tree(config), env, "inventory"], {
        env: {
          ...ENV,
          VERIFY_ONLY: opts.verifyOnly ? "1" : "",
          GITHUB_REPOSITORY: varsFor(config, env).OIDC_REPOSITORY ?? "o/r",
          STATE: s.state,
          DEPLOY_WRAPPER: wrapperStub(s.sb.dir),
          BROKER_PIN_FILE: "/dev/null",
        },
      });
      return {
        ...r,
        deployedIt: s.sb.log().some((l) => l.startsWith("wrapper inventory")),
        writes: s.sb.log().filter((l) => l.startsWith("WRITE ")),
      };
    };

    for (const [label, config] of CONFIGS)
      for (const env of ["staging", "prod"] as const) {
        const VARS = varsFor(config, env);
        const refs = (VARS.OIDC_JOB_WORKFLOW_REFS as string).split(",");
        const repo = VARS.OIDC_REPOSITORY as string;
        const ref = (f: string, b = "main") =>
          `${repo}/.github/workflows/${f}@refs/heads/${b}`;

        it(`${label}, ${env}: the deployed vars equal the committed ones exactly`, () => {
          const ok = go(config, env, deployed(VARS));
          expect(ok.err).toBe("");
          expect(ok.code).toBe(0);
          // W8's refs as the Manager approved them (6.3 amended).
          const base =
            "open-artifacts-ai/open-artifacts-cloud/.github/workflows";
          expect(VARS.OIDC_JOB_WORKFLOW_REFS).toBe(
            env === "prod"
              ? `${base}/redline-staging.yml@refs/heads/main,${base}/prodclean-monitor.yml@refs/heads/main`
              : `${base}/redline-staging.yml@refs/heads/main`,
          );
          expect(VARS.OIDC_AUDIENCE).toBe(`https://oa-${env[0]}-inventory`);
          // The string the tag commits, exactly, even reordered.
          if (refs.length > 1) {
            const reordered = go(
              config,
              env,
              deployed({
                ...VARS,
                OIDC_JOB_WORKFLOW_REFS: [...refs].reverse().join(","),
              }),
            );
            expect(reordered.code).toBe(1);
            expect(reordered.err).toContain("OIDC_JOB_WORKFLOW_REFS: got");
          }
        });

        it(`${label}, ${env}: refuses a var that differs, a missing one, or any secret`, () => {
          for (const [what, next] of [
            ["repo id", deployed({ ...VARS, OIDC_REPOSITORY_ID: "1" })],
            [
              "missing",
              deployed({
                OIDC_AUDIENCE: VARS.OIDC_AUDIENCE as string,
                OIDC_REPOSITORY_ID: REPO_ID,
              }),
            ],
            [
              "secret",
              deployed(VARS, [{ type: "secret_text", name: "OTHER_KEY" }]),
            ],
            [
              "extra binding",
              deployed(VARS, [
                { type: "r2_bucket", name: "EXTRA", bucket_name: "x" },
              ]),
            ],
          ] as const) {
            const r = go(config, env, next);
            expect(r.code, what).toBe(1);
            expect(r.err, what).toMatch(
              /inventory vars: got|has secret bindings|bindings: got|OIDC_[A-Z_]+: got/,
            );
          }
        });

        it(`${label}, ${env}: refuses an OIDC value that isn't 6.3's or the tag's`, () => {
          // A 6.3 workflow the tag doesn't commit for this env, else any other.
          const other =
            [ref("prodclean-monitor.yml"), ref("redline-staging.yml")].find(
              (r) => !refs.includes(r),
            ) ?? ref("x.yml");
          for (const [what, vars, msg] of [
            [
              "audience",
              {
                OIDC_AUDIENCE: `https://oa-${env === "prod" ? "s" : "p"}-inventory`,
              },
              "OIDC_AUDIENCE",
            ],
            ["repository", { OIDC_REPOSITORY: "o/x" }, "OIDC_REPOSITORY"],
            [
              "environment",
              { OIDC_ENVIRONMENT: "hosted-prod-deploy" },
              "OIDC_ENVIRONMENT",
            ],
            [
              "short ref",
              { OIDC_JOB_WORKFLOW_REFS: "prodclean-monitor.yml" },
              "OIDC_JOB_WORKFLOW_REFS",
            ],
            [
              "branch",
              {
                OIDC_JOB_WORKFLOW_REFS: refs
                  .map((r) => r.replace("@refs/heads/main", "@refs/heads/dev"))
                  .join(","),
              },
              "OIDC_JOB_WORKFLOW_REFS",
            ],
            [
              "a ref the tag doesn't commit",
              { OIDC_JOB_WORKFLOW_REFS: [...refs, other].join(",") },
              "OIDC_JOB_WORKFLOW_REFS",
            ],
            [
              "one ref short",
              {
                OIDC_JOB_WORKFLOW_REFS:
                  refs.length > 1 ? refs.slice(1).join(",") : other,
              },
              "OIDC_JOB_WORKFLOW_REFS",
            ],
          ] as const) {
            const r = go(config, env, deployed({ ...VARS, ...vars }));
            expect(r.code, what).toBe(1);
            expect(r.err, what).toContain(`${msg}: got`);
          }
        });
      }

    it("refuses before deploying a tag whose committed refs aren't exactly W8's", () => {
      const prodRefs = varsFor(W8, "prod").OIDC_JOB_WORKFLOW_REFS as string;
      const stagingRefs = varsFor(W8, "staging")
        .OIDC_JOB_WORKFLOW_REFS as string;
      const repo = varsFor(W8, "prod").OIDC_REPOSITORY as string;
      const ref = (f: string) =>
        `${repo}/.github/workflows/${f}@refs/heads/main`;
      const swap = (from: string, to: string) => W8.replace(from, to);
      const differs = "committed OIDC_JOB_WORKFLOW_REFS is";
      for (const [what, config, env, msg] of [
        [
          "prod without the monitor",
          swap(prodRefs, ref("redline-staging.yml")),
          "prod",
          differs,
        ],
        [
          "prod without red-line",
          swap(prodRefs, ref("prodclean-monitor.yml")),
          "prod",
          differs,
        ],
        [
          "prod reordered",
          swap(prodRefs, prodRefs.split(",").reverse().join(",")),
          "prod",
          differs,
        ],
        [
          "staging with the monitor",
          swap(stagingRefs, `${stagingRefs},${ref("prodclean-monitor.yml")}`),
          "staging",
          differs,
        ],
        [
          "staging, the monitor instead",
          swap(stagingRefs, ref("prodclean-monitor.yml")),
          "staging",
          differs,
        ],
        [
          "another workflow",
          swap(prodRefs, `${prodRefs},${ref("x.yml")}`),
          "prod",
          differs,
        ],
        [
          "a branch ref",
          swap(
            prodRefs,
            prodRefs.replaceAll("refs/heads/main", "refs/heads/dev"),
          ),
          "prod",
          differs,
        ],
        [
          "no refs",
          swap(`"OIDC_JOB_WORKFLOW_REFS": "${prodRefs}",`, ""),
          "prod",
          "commits no OIDC_JOB_WORKFLOW_REFS",
        ],
      ] as const) {
        expect(config, what).not.toBe(W8);
        const r = go(config, env, deployed(varsFor(W8, env)));
        expect(r.code, what).toBe(1);
        expect(r.err, what).toContain(msg);
        expect(r.deployedIt, what).toBe(false);
      }
    });

    it("verify only refuses INVENTORY_KEY like any other secret, as a binding or a listed secret", () => {
      const VARS = varsFor(W8, "prod");
      const asBinding = go(
        W8,
        "prod",
        deployed(VARS, [{ type: "secret_text", name: "INVENTORY_KEY" }]),
        { verifyOnly: true },
      );
      expect(asBinding.code).toBe(1);
      expect(asBinding.err).toContain("has secret bindings (INVENTORY_KEY)");
      const listed = go(W8, "prod", deployed(VARS), {
        secrets: { "oa-p-inventory": ["INVENTORY_KEY"] },
        verifyOnly: true,
      });
      expect(listed.code).toBe(1);
      expect(listed.err).toContain("has secrets 'INVENTORY_KEY '");
      expect(listed.writes).toEqual([]);
    });

    // Run 41267716910: staging's inventory still had the retired key.
    it("staging: a deploy deletes the retired INVENTORY_KEY, then verifies", () => {
      const r = go(
        W8,
        "staging",
        deployed(varsFor(W8, "staging"), [
          { type: "secret_text", name: "INVENTORY_KEY" },
        ]),
        { secrets: { "oa-s-inventory": ["INVENTORY_KEY"] } },
      );
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.writes).toEqual([
        "WRITE DELETE /workers/scripts/oa-s-inventory/secrets/INVENTORY_KEY ",
      ]);
      expect(r.out).toContain("oa-s-inventory: retired INVENTORY_KEY deleted");
      expect(r.out).toContain("staging inventory: deployed and verified");
    });

    it("prod: a deploy never deletes a secret; INVENTORY_KEY still stops it (#968)", () => {
      const r = go(W8, "prod", deployed(varsFor(W8, "prod")), {
        secrets: { "oa-p-inventory": ["INVENTORY_KEY"] },
      });
      expect(r.code).toBe(1);
      expect(r.writes).toEqual([]);
      expect(r.err).toContain("has secrets 'INVENTORY_KEY '");
    });

    it("staging deletes only INVENTORY_KEY: any other secret still stops it", () => {
      const r = go(W8, "staging", deployed(varsFor(W8, "staging")), {
        secrets: { "oa-s-inventory": ["INVENTORY_KEY", "LEAK"] },
      });
      expect(r.code).toBe(1);
      expect(r.writes).toEqual([
        "WRITE DELETE /workers/scripts/oa-s-inventory/secrets/INVENTORY_KEY ",
      ]);
      expect(r.err).toContain("has secrets 'LEAK '");
    });

    it("a failed delete stops the deploy", () => {
      // The listing names it but the delete is refused: no "deleted" line.
      const r = go(W8, "staging", deployed(varsFor(W8, "staging")), {
        secrets: { "oa-s-inventory": ["INVENTORY_KEY"] },
        failDelete: true,
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("delete oa-s-inventory INVENTORY_KEY failed");
      expect(r.out).not.toContain("retired INVENTORY_KEY deleted");
    });
  });
});

// The wrapper runs `pnpm exec wrangler` in apps/<app>, so every app the
// script deploys must have wrangler as its own dependency: run 41262364898
// stopped at inventory on "Command "wrangler" not found".
describe("every deployed app has its own wrangler", () => {
  const script = readFileSync(
    join(root, "scripts/ops/deploy-hosted-platform.sh"),
    "utf8",
  );
  const apps = [
    ...new Set([...script.matchAll(/\bdeploy ([a-z-]+)$/gm)].map((m) => m[1])),
  ];
  it("finds the deployed apps", () => {
    expect(apps).toEqual(
      expect.arrayContaining(["inventory", "provisioner", "scheduler"]),
    );
  });
  for (const app of apps) {
    it(`apps/${app} depends on wrangler`, () => {
      const pkg = JSON.parse(
        readFileSync(join(root, "apps", app as string, "package.json"), "utf8"),
      ) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      expect(
        pkg.devDependencies?.wrangler ?? pkg.dependencies?.wrangler,
      ).toBeTruthy();
    });
  }
});

// #1343: the canary smoke's secrets, smoke's PAT and the share target's address,
// reach the scheduler only: put on oa-<p>-scheduler when the Environment has
// them, never printed, never on any other Worker.
describe("the canary smoke's secrets (#1343)", () => {
  const PAT = "oat_smokeA_never_printed_0123456789";
  const TO = "target@example.test";
  const SMOKE = { FLEET_SMOKE_TOKEN: PAT, FLEET_SMOKE_SHARE_TO: TO };
  const hidden = (r: { out: string; err: string; log: string[] }) => {
    const all = [r.out, r.err, ...r.log].join("\n");
    for (const s of [PAT, TO]) expect(all).not.toContain(s);
  };

  it("given: both put on the scheduler, then a second deploy tags the serving version", () => {
    const r = setup({ exists: SCHED_DEPS("p") }).run("scheduler", SMOKE);
    expect(r.code, r.err).toBe(0);
    expect(puts(r.log)).toEqual(["FLEET_SMOKE_TOKEN", "FLEET_SMOKE_SHARE_TO"]);
    expect(r.log).toContain(`stdin-len FLEET_SMOKE_TOKEN ${PAT.length}`);
    expect(r.log).toContain(`stdin-len FLEET_SMOKE_SHARE_TO ${TO.length}`);
    const wrappers = r.log.flatMap((l, i) =>
      l.startsWith("wrapper") ? [i] : [],
    );
    const lastPut = r.log.reduce(
      (m, l, i) => (l.startsWith("stdin-len") ? i : m),
      -1,
    );
    expect(wrappers).toHaveLength(2);
    expect(wrappers[1]).toBeGreaterThan(lastPut);
    hidden(r);
    clean(r);
  });

  // #55: run 42647320740's put failed after the tagged deploy and the run went
  // red. The order stays deploy, puts, deploy (#1040: a put makes an untagged
  // version, and the chain reads the scheduler's tag, so it may never be left
  // untagged): a put that still fails after its retries is followed by the
  // last tagged deploy anyway, and then the run is red.
  describe("the smoke secrets' retry and the last tagged deploy (#55)", () => {
    const wrappers = (log: string[]) =>
      log.flatMap((l, i) => (l.startsWith("wrapper") ? [i] : []));
    const lastPut = (log: string[]) =>
      log.reduce((m, l, i) => (l.startsWith("stdin-len") ? i : m), -1);
    const live = () => ({ exists: SCHED_DEPS("p") });

    it("one transient put failure is retried: the second try succeeds and the run goes on", () => {
      const r = setup({
        ...live(),
        files: { "fail-put-once-FLEET_SMOKE_TOKEN": "" },
      }).run("scheduler", SMOKE);
      expect(r.code, r.err).toBe(0);
      expect(puts(r.log)).toEqual([
        "FLEET_SMOKE_TOKEN",
        "FLEET_SMOKE_TOKEN",
        "FLEET_SMOKE_SHARE_TO",
      ]);
      // Every try carried the whole value.
      expect(
        r.log.filter((l) => l === `stdin-len FLEET_SMOKE_TOKEN ${PAT.length}`),
      ).toHaveLength(2);
      expect(wrappers(r.log)).toHaveLength(2);
      hidden(r);
    });

    it("put 1 ok, put 2 fails every try: the last tagged deploy still runs, then the run is red", () => {
      const r = setup({
        ...live(),
        files: { "fail-put-FLEET_SMOKE_SHARE_TO": "" },
      }).run("scheduler", SMOKE);
      expect(r.code).toBe(1);
      expect(puts(r.log)).toEqual([
        "FLEET_SMOKE_TOKEN",
        "FLEET_SMOKE_SHARE_TO",
        "FLEET_SMOKE_SHARE_TO",
        "FLEET_SMOKE_SHARE_TO",
      ]);
      const w = wrappers(r.log);
      expect(w).toHaveLength(2);
      expect(w[1]).toBeGreaterThan(lastPut(r.log));
      expect(r.err).toContain(
        "putting FLEET_SMOKE_SHARE_TO failed (attempt 1 of 3)",
      );
      expect(r.err).toContain(
        "putting FLEET_SMOKE_SHARE_TO failed; the tagged deploy ran again, so the scheduler serves the tag, and the run stays red",
      );
      hidden(r);
    });

    it("all puts ok, the last deploy fails: three bounded tries, then red, naming it", () => {
      const r = setup({
        ...live(),
        files: { "fail-wrapper-from": "2" },
      }).run("scheduler", SMOKE);
      expect(r.code).toBe(1);
      // The first deploy, then three tries of the last one.
      expect(wrappers(r.log)).toHaveLength(4);
      expect(r.err).toContain(
        "the tagged deploy after the secrets failed (attempt 2 of 3)",
      );
      expect(r.err).toContain(
        "the tagged deploy after the secrets failed: the scheduler may serve an untagged version",
      );
      hidden(r);
    });

    it("a last deploy that fails once is retried and the run is green", () => {
      const r = setup({
        ...live(),
        files: { "fail-wrapper-at": "2" },
      }).run("scheduler", SMOKE);
      expect(r.code, r.err).toBe(0);
      expect(wrappers(r.log)).toHaveLength(3);
    });

    it("a put and the last deploy both fail: both are named, the run is red", () => {
      const r = setup({
        ...live(),
        files: {
          "fail-put-FLEET_SMOKE_TOKEN": "",
          "fail-wrapper-from": "2",
        },
      }).run("scheduler", SMOKE);
      expect(r.code).toBe(1);
      expect(wrappers(r.log)).toHaveLength(4);
      expect(r.err).toContain(
        "oa-p-scheduler: putting FLEET_SMOKE_TOKEN failed\n",
      );
      expect(r.err).toContain(
        "putting FLEET_SMOKE_TOKEN failed, and the tagged deploy after it failed too: the scheduler may serve an untagged version",
      );
      hidden(r);
    });

    it("a bad PUT_RETRY_SLEEP is refused before any deploy or put", () => {
      const r = setup(live()).run("scheduler", {
        ...SMOKE,
        PUT_RETRY_SLEEP: "soon",
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("PUT_RETRY_SLEEP must be 0 to 999 seconds");
      expect(noDeploy(r.log)).toEqual([]);
    });
  });

  it("absent: nothing put, one deploy (the smoke then reports itself unconfigured)", () => {
    const r = setup({ exists: SCHED_DEPS("p") }).run("scheduler");
    expect(r.code, r.err).toBe(0);
    expect(puts(r.log)).toEqual([]);
    expect(r.log.filter((l) => l.startsWith("wrapper"))).toHaveLength(1);
  });

  it("scheduler's LOGIN binding must be exactly oa-<p>-provisioning LoginChangeGate in staging and prod (cloud #849)", () => {
    for (const [p, env] of [
      ["s", "staging"],
      ["p", "prod"],
    ] as const) {
      const ok = setup({ exists: SCHED_DEPS(p) }).run("scheduler", {}, env);
      expect(ok.err, env).toBe("");
      expect(ok.code, env).toBe(0);
      for (const [why, patch] of [
        ["wrong service", { service: `oa-${p}-dispatch` }],
        ["wrong entrypoint", { entrypoint: "BrokerGate" }],
        ["no entrypoint", { entrypoint: undefined }],
      ] as const) {
        const next = JSON.parse(NEXT[`oa-${p}-scheduler`] as string);
        next.result.bindings = next.result.bindings.map(
          (b: { name: string }) =>
            b.name === "LOGIN" ? { ...b, ...patch } : b,
        );
        const bad = setup({
          exists: SCHED_DEPS(p),
          next: { [`oa-${p}-scheduler`]: JSON.stringify(next) },
        }).run("scheduler", {}, env);
        expect(bad.code, `${env} ${why}`).toBe(1);
        expect(bad.err, `${env} ${why}`).toContain("scheduler LOGIN binding");
      }
    }
  });

  it("scheduler refuses before any deploy when oa-<p>-provisioning does not exist in staging and prod", () => {
    for (const [p, env] of [
      ["s", "staging"],
      ["p", "prod"],
    ] as const) {
      const r = setup({ exists: SCHED_DEPS(p), noProvisioning: true }).run(
        "scheduler",
        {},
        env,
      );
      expect(r.code, env).toBe(1);
      expect(r.err, env).toContain(
        `oa-${p}-provisioning does not exist: deploy it first`,
      );
      expect(
        r.log.some((l) => l.startsWith("wrapper")),
        env,
      ).toBe(false);
    }
  });

  it("verify only: nothing put or deployed", () => {
    const sv = setup({ exists: SCHED_DEPS("p") });
    writeFileSync(join(sv.state, "oa-p-scheduler.exists"), "");
    writeFileSync(
      join(sv.state, "oa-p-scheduler.settings.json"),
      NEXT["oa-p-scheduler"] as string,
    );
    const r = sv.run("scheduler", {
      ...SMOKE,
      VERIFY_ONLY: "1",
    });
    expect(r.code, r.err).toBe(0);
    expect(puts(r.log)).toEqual([]);
    expect(noDeploy(r.log)).toEqual([]);
    hidden(r);
  });

  it("malformed: refused before any deploy, without printing the value", () => {
    for (const [k, v] of [
      ["FLEET_SMOKE_TOKEN", "short"],
      ["FLEET_SMOKE_TOKEN", `${PAT} x`],
      ["FLEET_SMOKE_SHARE_TO", "Target@Example.test"],
      ["FLEET_SMOKE_SHARE_TO", `${TO},other@example.test`],
      ["FLEET_SMOKE_SHARE_TO", "not-an-address"],
    ] as const) {
      const r = setup({ exists: SCHED_DEPS("p") }).run("scheduler", {
        ...SMOKE,
        [k]: v,
      });
      expect(r.code, `${k}=${v}`).toBe(1);
      expect(r.err).toContain(k);
      expect(r.err).not.toContain(v);
      expect(noDeploy(r.log)).toEqual([]);
    }
  });

  it("every other target leaves them alone, even with them in its env", () => {
    for (const [t, exists] of [
      ["auth-broker", []],
      ["directory-broker", []],
      ["provisioning", ["oa-p-provisioner", "oa-p-auth-broker"]],
    ] as const) {
      const r = setup({ exists: [...exists] }).run(t, SMOKE);
      expect(r.code, `${t}: ${r.err}`).toBe(0);
      expect(
        puts(r.log).filter((n) => n.startsWith("FLEET_SMOKE")),
        t,
      ).toEqual([]);
      hidden(r);
    }
  });

  it("the read-back fails closed: a failed secrets listing fails the run", () => {
    const r = setup({ exists: SCHED_DEPS("p"), failSecrets: true }).run(
      "scheduler",
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("list oa-p-scheduler secrets");
  });

  it("the read-back refuses a secret the scheduler shouldn't hold", () => {
    const ok = setup({
      exists: SCHED_DEPS("p"),
      secrets: {
        "oa-p-scheduler": [
          "EMAIL_QUOTA_TOKEN",
          "FLEET_SMOKE_TOKEN",
          "FLEET_SMOKE_SHARE_TO",
        ],
      },
    }).run("scheduler");
    expect(ok.code, ok.err).toBe(0);
    const bad = setup({
      exists: SCHED_DEPS("p"),
      secrets: { "oa-p-scheduler": ["FLEET_SMOKE_TOKEN", "ADMIN_IDENTITIES"] },
    }).run("scheduler");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain(
      "oa-p-scheduler has a secret it shouldn't: ADMIN_IDENTITIES",
    );
  });

  it("single-deploy when Worker already exists: auth-broker, directory-broker, provisioning, and scheduler deploy once after secrets (#644)", () => {
    // 1. Existing auth-broker deploys once.
    const ab = setup({
      exists: ["oa-p-auth-broker"],
      secrets: {
        "oa-p-auth-broker": ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"],
      },
    }).run("auth-broker", { DEPLOY_TAG: "v0.295.0" });
    expect(ab.code, ab.err).toBe(0);
    expect(
      ab.log.filter((l) => l.startsWith("wrapper auth-broker prod ")),
    ).toHaveLength(1);

    // 2. Existing directory-broker deploys once.
    const db = setup({
      exists: ["oa-p-directory-broker"],
      secrets: {
        "oa-p-directory-broker": [
          "DIRECTORY_STATE_KEY",
          "GOOGLE_DIRECTORY_CLIENT_SECRET",
        ],
      },
    }).run("directory-broker", { DEPLOY_TAG: "v0.295.0" });
    expect(db.code, db.err).toBe(0);
    expect(
      db.log.filter((l) => l.startsWith("wrapper directory-broker prod ")),
    ).toHaveLength(1);

    // 3. Existing provisioning deploys once.
    const pv = setup({
      exists: ["oa-p-provisioner", "oa-p-auth-broker", "oa-p-provisioning"],
      secrets: {
        "oa-p-provisioning": [
          "ADMIN_SESSION_KEY",
          "ADMIN_BROKER_KEY",
          "ADMIN_IDENTITIES",
          "MEMBER_STORE_KEY",
        ],
      },
    }).run("provisioning", { DEPLOY_TAG: "v0.295.0" });
    expect(pv.code, pv.err).toBe(0);
    expect(
      pv.log.filter((l) => l.startsWith("wrapper provisioning prod ")),
    ).toHaveLength(1);

    // 4. Existing scheduler with smoke secret deploys once (after secret put).
    const sc = setup({
      exists: [...SCHED_DEPS("p"), "oa-p-scheduler"],
      secrets: {
        "oa-p-scheduler": ["FLEET_SMOKE_SHARE_TO"],
      },
    }).run("scheduler", {
      FLEET_SMOKE_SHARE_TO: TO,
      DEPLOY_TAG: "v0.295.0",
    });
    expect(sc.code, sc.err).toBe(0);
    expect(
      sc.log.filter((l) => l.startsWith("wrapper scheduler prod ")),
    ).toHaveLength(1);
    const lastPut = sc.log.reduce(
      (m, l, i) => (l.startsWith("stdin-len") ? i : m),
      -1,
    );
    const deployIdx = sc.log.findIndex((l) =>
      l.startsWith("wrapper scheduler prod "),
    );
    expect(lastPut).toBeGreaterThan(-1);
    expect(deployIdx).toBeGreaterThan(lastPut);
  });
});

describe("deploy-hosted-platform.sh mcp-gateway target (#867)", () => {
  const DEPS = (p: "s" | "p") => [
    `oa-${p}-provisioner`,
    `oa-${p}-provisioning`,
    `oa-${p}-auth-broker`,
    `oa-${p}-directory-broker`,
    `oa-${p}-billing`,
    `oa-${p}-shared-app`,
  ];

  it("staging bootstrap: runs migrations, deploys, generates GATEWAY_TOKEN_KEY + GATEWAY_BROKER_KEY + install:i0000gateway, and verifies bindings + observability=false + exact secrets", () => {
    const s = setup({ exists: DEPS("s"), node: "billing" });
    const r = s.run(
      "mcp-gateway",
      { SHARED_RUNTIME_STAGE: "1", DEPLOY_TAG: "v0.621.0" },
      "staging",
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(puts(r.log)).toEqual(["GATEWAY_TOKEN_KEY", "GATEWAY_BROKER_KEY"]);
    const regWrite = r.writes.find((w) =>
      w.includes("/values/install:i0000gateway "),
    );
    expect(regWrite).toBeDefined();
    expect(regWrite).toContain('"installId":"i0000gateway"');
    expect(regWrite).toContain(
      '"origin":"https://mcp.open-artifacts-staging.app"',
    );
    expect(regWrite).toContain('"domains":[]');
    expect(r.out).toContain("staging mcp-gateway: deployed and verified");
    clean(r);
  });

  it("refuses prod deploy while PROD_MCP_GATEWAY_DEPLOY is not on, and allows prod when on", () => {
    for (const extra of [
      {},
      { PROD_MCP_GATEWAY_DEPLOY: "off" },
      { PROD_MCP_GATEWAY_DEPLOY: "" },
    ] as Record<string, string>[]) {
      const r = setup({ exists: DEPS("p"), node: "billing" }).run(
        "mcp-gateway",
        { SHARED_RUNTIME_STAGE: "1", ...extra },
        "prod",
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain("mcp_gateway_deploy is off");
      expect(noDeploy(r.log)).toEqual([]);
    }

    const ok = setup({ exists: DEPS("p"), node: "billing" }).run(
      "mcp-gateway",
      { SHARED_RUNTIME_STAGE: "1", PROD_MCP_GATEWAY_DEPLOY: "on" },
      "prod",
    );
    expect(ok.err).toBe("");
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("prod mcp-gateway: deployed and verified");
  });

  it("refuses extra secrets such as MEMBER_HASH_KEY or missing required Workers", () => {
    const extraSecret = setup({
      exists: [...DEPS("s"), "oa-s-mcp-gateway"],
      secrets: {
        "oa-s-mcp-gateway": [
          "GATEWAY_TOKEN_KEY",
          "GATEWAY_BROKER_KEY",
          "MEMBER_HASH_KEY",
        ],
      },
      node: "billing",
    }).run("mcp-gateway", { SHARED_RUNTIME_STAGE: "1" }, "staging");
    expect(extraSecret.code).toBe(1);
    expect(extraSecret.err).toContain("MEMBER_HASH_KEY");

    const missingDep = setup({
      exists: DEPS("s").filter((w) => w !== "oa-s-shared-app"),
      node: "billing",
    }).run("mcp-gateway", { SHARED_RUNTIME_STAGE: "1" }, "staging");
    expect(missingDep.code).toBe(1);
    expect(missingDep.err).toContain("oa-s-shared-app does not exist");
  });

  describe("gateway service bindings", () => {
    const SERVICES = [
      {
        name: "SHARED_APP",
        service: "oa-s-shared-app",
        entrypoint: "SharedGateway",
      },
      {
        name: "TENANT_CONFIG",
        service: "oa-s-provisioner",
        entrypoint: "TenantConfigService",
      },
      {
        name: "MEMBER_HASH",
        service: "oa-s-provisioner",
        entrypoint: "GatewayMemberHash",
      },
      {
        name: "MEMBERS",
        service: "oa-s-provisioning",
        entrypoint: "MemberLookup",
      },
      {
        name: "LOGIN",
        service: "oa-s-provisioning",
        entrypoint: "LoginChangeGate",
      },
      {
        name: "AUTH_BROKER",
        service: "oa-s-auth-broker",
        entrypoint: null,
      },
      {
        name: "DIRECTORY_BROKER",
        service: "oa-s-directory-broker",
        entrypoint: null,
      },
      {
        name: "BILLING",
        service: "oa-s-billing",
        entrypoint: null,
      },
    ] as const;

    const runWithBindings = (
      mutate: (bindings: Record<string, unknown>[]) => void,
    ) => {
      const parsed = JSON.parse(NEXT["oa-s-mcp-gateway"] as string) as {
        result: { bindings: Record<string, unknown>[] };
      };
      mutate(parsed.result.bindings);
      return setup({
        exists: [...DEPS("s"), "oa-s-mcp-gateway"],
        secrets: {
          "oa-s-mcp-gateway": ["GATEWAY_TOKEN_KEY", "GATEWAY_BROKER_KEY"],
        },
        next: { "oa-s-mcp-gateway": JSON.stringify(parsed) },
        node: "billing",
      }).run("mcp-gateway", { SHARED_RUNTIME_STAGE: "1" }, "staging");
    };

    it("accepts the default production environment for every service", () => {
      const withDefaultEnv = runWithBindings((bindings) => {
        for (const svc of SERVICES) {
          const b = bindings.find((x) => x.name === svc.name);
          expect(b, svc.name).toBeDefined();
          if (b) b.environment = "production";
        }
      });
      expect(withDefaultEnv.code, withDefaultEnv.err).toBe(0);
    });

    // Each case runs the deploy harness. Give each service its own test budget.
    it.each(SERVICES)("rejects incorrect $name bindings", (svc) => {
      const badCases: [string, Record<string, unknown>][] = [
        ["wrong environment", { environment: "wrong" }],
        ["empty environment", { environment: "" }],
        ["wrong service", { service: "oa-p-wrong" }],
        [
          "wrong entrypoint",
          svc.entrypoint === null
            ? { entrypoint: "UnexpectedRpc" }
            : { entrypoint: "WrongEntrypoint" },
        ],
        ...(svc.entrypoint !== null
          ? ([["missing entrypoint", { entrypoint: null }]] as [
              string,
              Record<string, unknown>,
            ][])
          : []),
        ["wrong type", { type: "kv_namespace" }],
      ];
      for (const [why, patch] of badCases) {
        const r = runWithBindings((bindings) => {
          const idx = bindings.findIndex((x) => x.name === svc.name);
          expect(idx, `${svc.name} (${why})`).toBeGreaterThanOrEqual(0);
          bindings[idx] = { ...bindings[idx], ...patch };
        });
        expect(r.code, `${svc.name} (${why})`).toBe(1);
        expect(r.err, `${svc.name} (${why})`).toContain(
          `wrong staging ${svc.name} binding`,
        );
      }
    });

    it("permits optional directory verification secrets and rejects unknown secrets", () => {
      const ok = setup({
        exists: [...DEPS("s"), "oa-s-mcp-gateway"],
        secrets: {
          "oa-s-mcp-gateway": [
            "GATEWAY_TOKEN_KEY",
            "GATEWAY_BROKER_KEY",
            "OPENAI_APPS_CHALLENGE",
            "GOOGLE_CONNECTED_APPS_CHALLENGE",
          ],
        },
        node: "billing",
      }).run("mcp-gateway", { SHARED_RUNTIME_STAGE: "1" }, "staging");
      expect(ok.code, ok.err).toBe(0);

      const bad = setup({
        exists: [...DEPS("s"), "oa-s-mcp-gateway"],
        secrets: {
          "oa-s-mcp-gateway": [
            "GATEWAY_TOKEN_KEY",
            "GATEWAY_BROKER_KEY",
            "UNEXPECTED_SECRET",
          ],
        },
        node: "billing",
      }).run("mcp-gateway", { SHARED_RUNTIME_STAGE: "1" }, "staging");
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("UNEXPECTED_SECRET");

      const spliced = setup({
        exists: [...DEPS("s"), "oa-s-mcp-gateway"],
        secrets: {
          "oa-s-mcp-gateway": [
            "GATEWAY_BROKER_KEY",
            "GATEWAY_OPENAI_APPS_CHALLENGE",
            "TOKEN_KEY",
          ],
        },
        node: "billing",
      }).run("mcp-gateway", { SHARED_RUNTIME_STAGE: "1" }, "staging");
      expect(spliced.code).toBe(1);
      expect(spliced.err).toContain("GATEWAY_OPENAI_APPS_CHALLENGE");

      const missingRequired = setup({
        exists: [...DEPS("s"), "oa-s-mcp-gateway"],
        secrets: {
          "oa-s-mcp-gateway": [
            "GATEWAY_BROKER_KEY",
            "OPENAI_APPS_CHALLENGE",
            "GOOGLE_CONNECTED_APPS_CHALLENGE",
          ],
        },
        node: "billing",
      }).run(
        "mcp-gateway",
        { SHARED_RUNTIME_STAGE: "1", VERIFY_ONLY: "1" },
        "staging",
      );
      expect(missingRequired.code).toBe(1);
      expect(missingRequired.err).toContain(
        "want 'GATEWAY_BROKER_KEY GATEWAY_TOKEN_KEY'",
      );
    });

    it("rejects missing or mismatched HOSTS KV binding on mcp-gateway", () => {
      const missingHosts = runWithBindings((bindings) => {
        const idx = bindings.findIndex((x) => x.name === "HOSTS");
        expect(idx).toBeGreaterThanOrEqual(0);
        bindings.splice(idx, 1);
      });
      expect(missingHosts.code).toBe(1);
      expect(missingHosts.err).toContain("HOSTS");

      const wrongHosts = runWithBindings((bindings) => {
        const b = bindings.find((x) => x.name === "HOSTS");
        expect(b).toBeDefined();
        if (b) b.namespace_id = "f".repeat(32);
      });
      expect(wrongHosts.code).toBe(1);
      expect(wrongHosts.err).toContain("HOSTS");
    });
  });
});
