import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACCT,
  clean,
  committedConsumers,
  committedVars,
  DB,
  HOSTS,
  NEXT,
  noDeploy,
  OAUTH,
  puts,
  queueList,
  REG,
  REPO_ID,
  root,
  SCHED_CONFIG,
  SCHED_DEPS,
  SCRIPT,
  schedulerBindings,
  settings,
  setup,
} from "./deploy-hosted-platform-harness.ts";

describe("deploy-hosted-platform.sh (scheduler and gates)", () => {
  it("the scheduler refuses before any deploy until the provisioner exists", () => {
    for (const verify of ["", "1"]) {
      const r = setup({
        exists: ["oa-p-auth-broker", "oa-p-directory-broker"],
      }).run("scheduler", { VERIFY_ONLY: verify });
      expect(r.code, verify).toBe(1);
      expect(r.err).toContain(
        "oa-p-provisioner does not exist: deploy it first",
      );
      expect(noDeploy(r.log)).toEqual([]);
    }
  });
  // The scheduler refuses before any deploy unless exactly one oa-<p>-signups
  // queue is listed, on one page.
  const missing = "oa-p-signups queue does not exist: create it first";
  const paged = "more than one page of queues; refusing";
  for (const [label, queues, msg] of [
    ["only another queue", queueList(["other"]), missing],
    ["no queues", queueList([]), missing],
    // Staging's queue is not prod's.
    ["only staging's queue", queueList(["oa-s-signups"]), missing],
    ["two oa-p-signups", queueList(["oa-p-signups", "oa-p-signups"]), missing],
    ["total_count over a page", queueList(["oa-p-signups"], 101), paged],
    ["two pages", queueList(["oa-p-signups"], 1, 2), paged],
    // No result_info: can't tell the listing is whole.
    [
      "no result_info",
      JSON.stringify({
        success: true,
        result: [{ queue_name: "oa-p-signups" }],
      }),
      paged,
    ],
    ["a failed listing", null, "list queues failed"],
  ] as const) {
    for (const verify of ["", "1"]) {
      it(`the scheduler refuses before any deploy (${verify ? "verify only" : "deploy"}): ${label}`, () => {
        const r = setup({ exists: SCHED_DEPS("p"), queues }).run("scheduler", {
          VERIFY_ONLY: verify,
        });
        expect(r.code, `${msg} ${verify}`).toBe(1);
        expect(r.err).toContain(msg);
        expect(noDeploy(r.log)).toEqual([]);
        clean(r);
      });
    }
  }
  it("the scheduler lists queues on one page of 100 and deploys on exactly one oa-p-signups", () => {
    const ok = setup({ exists: SCHED_DEPS("p") }).run("scheduler");
    expect(ok.code, ok.err).toBe(0);
    expect(ok.log).toContain(
      `curl -sS -K - https://api.cloudflare.com/client/v4/accounts/${ACCT}/queues?per_page=100`,
    );
  });
  // cloud #264: the scheduler consumes oa-<p>-fleet-wake, so the target makes
  // sure that queue exists before the deploy attaches to it.
  const WAKE_CREATE = 'WRITE POST /queues {"queue_name":"oa-p-fleet-wake"}';
  it("the scheduler creates oa-p-fleet-wake when absent, before its deploy, and only then", () => {
    const r = setup({
      exists: SCHED_DEPS("p"),
      queues: queueList(["oa-p-signups", "oa-s-fleet-wake"]),
    }).run("scheduler");
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([WAKE_CREATE]);
    expect(r.out).toContain("queue oa-p-fleet-wake created");
    const created = r.log.indexOf(WAKE_CREATE);
    const deployed = r.log.findIndex((l) => l.startsWith("wrapper scheduler"));
    expect(created).toBeGreaterThan(-1);
    expect(created).toBeLessThan(deployed);
    clean(r);
    // Present: listed, never created again.
    const again = setup({ exists: SCHED_DEPS("p") }).run("scheduler");
    expect(again.code, again.err).toBe(0);
    expect(again.writes).toEqual([]);
    expect(again.log).toContain(
      `curl -sS -K - https://api.cloudflare.com/client/v4/accounts/${ACCT}/queues?per_page=100&page=1`,
    );
  });
  it("the scheduler, staging: creates oa-s-fleet-wake, never prod's", () => {
    const r = setup({
      exists: SCHED_DEPS("s"),
      queues: queueList(["oa-s-signups", "oa-p-fleet-wake"]),
    }).run("scheduler", {}, "staging");
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([
      'WRITE POST /queues {"queue_name":"oa-s-fleet-wake"}',
    ]);
  });
  it("the scheduler, verify only: a missing oa-p-fleet-wake refuses and nothing is created", () => {
    const s = setup({
      exists: SCHED_DEPS("p"),
      queues: queueList(["oa-p-signups"]),
    });
    writeFileSync(join(s.state, "oa-p-scheduler.exists"), "");
    writeFileSync(
      join(s.state, "oa-p-scheduler.settings.json"),
      NEXT["oa-p-scheduler"] as string,
    );
    const r = s.run("scheduler", { VERIFY_ONLY: "1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("queue oa-p-fleet-wake does not exist");
    expect(r.writes).toEqual([]);
    expect(noDeploy(r.log)).toEqual([]);
  });
  it("the scheduler: a failed queue creation stops the run before its deploy", () => {
    const r = setup({
      exists: SCHED_DEPS("p"),
      queues: queueList(["oa-p-signups"]),
      files: { "fail-queue-create": "" },
    }).run("scheduler");
    expect(r.code).toBe(1);
    expect(r.err).toContain("create queue oa-p-fleet-wake failed");
    expect(noDeploy(r.log)).toEqual([]);
    clean(r);
  });
  // cloud #264: the provisioner produces to oa-<p>-fleet-wake (FLEET_WAKE),
  // so its target makes sure the queue exists before the deploy binds it.
  const REAL_PROV = readFileSync(
    join(root, "apps/provisioner/wrangler.jsonc"),
    "utf8",
  );
  it("the provisioner creates oa-p-fleet-wake when absent, before its deploy, and reads FLEET_WAKE back", () => {
    const r = setup({
      queues: queueList(["oa-p-signups", "oa-p-signups-dlq"]),
    }).run("provisioner");
    expect(r.code, r.err).toBe(0);
    const queueWrites = (w: string[]) =>
      w.filter((l) => l.startsWith("WRITE POST /queues "));
    expect(queueWrites(r.writes)).toEqual([WAKE_CREATE]);
    const created = r.log.indexOf(WAKE_CREATE);
    const deployed = r.log.findIndex((l) =>
      l.startsWith("wrapper provisioner"),
    );
    expect(created).toBeGreaterThan(-1);
    expect(created).toBeLessThan(deployed);
    clean(r);
    // A FLEET_WAKE bound to another queue fails the read-back.
    const wrong = JSON.parse(NEXT["oa-p-provisioner"] as string);
    for (const b of wrong.result.bindings)
      if (b.name === "FLEET_WAKE") b.queue_name = "oa-s-fleet-wake";
    const bad = setup({
      next: { "oa-p-provisioner": JSON.stringify(wrong) },
    }).run("provisioner");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("FLEET_WAKE: got");
  });
  it("the provisioner: a tag that produces nothing wants no FLEET_WAKE; any other producer refuses", () => {
    const none = REAL_PROV.replace(/\n\s*"producers": \[[^\n]*\],/g, "");
    expect(none).not.toContain('"producers"');
    const old = JSON.parse(NEXT["oa-p-provisioner"] as string);
    old.result.bindings = old.result.bindings.filter(
      (b: { name: string }) => b.name !== "FLEET_WAKE",
    );
    const r = setup({
      configs: { provisioner: none },
      next: { "oa-p-provisioner": JSON.stringify(old) },
      queues: queueList(["oa-p-signups", "oa-p-signups-dlq"]),
    }).run("provisioner");
    expect(r.code, r.err).toBe(0);
    expect(r.writes.filter((l) => l.includes("fleet-wake"))).toEqual([]);
    const other = REAL_PROV.replaceAll(
      '"queue": "oa-p-fleet-wake"',
      '"queue": "oa-p-signups"',
    );
    const o = setup({ configs: { provisioner: other } }).run("provisioner");
    expect(o.code).toBe(1);
    expect(o.err).toContain(
      "the tag's prod provisioner produces to 'FLEET_WAKE oa-p-signups'; want none or FLEET_WAKE oa-p-fleet-wake; refusing",
    );
    expect(noDeploy(o.log)).toEqual([]);
  });
  it("the scheduler: a tag that consumes no queue lists and creates nothing; any other queue refuses", () => {
    const none = SCHED_CONFIG.replace(
      /"consumers": \[[\s\S]*?\n {8}\]/g,
      '"consumers": []',
    );
    expect(committedConsumers(none, "prod")).toEqual([]);
    const r = setup({
      exists: SCHED_DEPS("p"),
      configs: { scheduler: none },
      queues: queueList(["oa-p-signups"]),
    }).run("scheduler");
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.log.some((l) => l.includes("/queues?per_page=100&page="))).toBe(
      false,
    );
    const other = SCHED_CONFIG.replaceAll(
      '"queue": "oa-p-fleet-wake"',
      '"queue": "oa-p-signups"',
    );
    const o = setup({
      exists: SCHED_DEPS("p"),
      configs: { scheduler: other },
    }).run("scheduler");
    expect(o.code).toBe(1);
    expect(o.err).toContain(
      "the tag's prod scheduler consumes 'oa-p-signups'; want none or oa-p-fleet-wake; refusing",
    );
    expect(o.writes).toEqual([]);
    expect(noDeploy(o.log)).toEqual([]);
  });
  // The scheduler fails on a readback mismatch in each provisioning binding,
  // deployed or verify only. Its bindings with one changed (null: removed).
  const with_ = (name: string, v: Record<string, unknown> | null) =>
    settings(
      schedulerBindings("p").flatMap((b) =>
        b.name !== name ? [b] : v === null ? [] : [{ ...b, ...v }],
      ),
      true,
    );
  for (const [name, v, msg] of [
    ["PROVISIONER", { service: "oa-s-provisioner" }, "PROVISIONER: got"],
    ["PROVISIONER", { entrypoint: "default" }, "PROVISIONER entrypoint: got"],
    ["PROVISIONER", { type: "plain_text" }, "PROVISIONER type: got"],
    ["PROVISIONER", null, "PROVISIONER type: got ''"],
    ["SIGNUPS", { queue_name: "oa-s-signups" }, "SIGNUPS: got"],
    ["SIGNUPS", { type: "service" }, "SIGNUPS type: got"],
    ["SIGNUPS", null, "SIGNUPS type: got ''"],
    ["FLEET_WAKE", { queue_name: "oa-s-fleet-wake" }, "FLEET_WAKE: got"],
    ["PROVISION_INSTALL", { type: "service" }, "PROVISION_INSTALL: got"],
    ["PROVISION_INSTALL", null, "PROVISION_INSTALL: got ''"],
    ["MANAGE_INSTALL", { type: "queue" }, "MANAGE_INSTALL: got"],
    ["MANAGE_INSTALL", null, "MANAGE_INSTALL: got ''"],
    ["ALERT_EMAIL", { type: "plain_text" }, "ALERT_EMAIL: got"],
    ["ALERT_EMAIL", null, "ALERT_EMAIL: got ''"],
  ] as const) {
    it(`the scheduler fails on a readback mismatch, deployed or verify only: ${name} ${v === null ? "removed" : JSON.stringify(v)}`, () => {
      const bad = with_(name, v);
      const r = setup({
        exists: SCHED_DEPS("p"),
        next: { "oa-p-scheduler": bad },
      }).run("scheduler");
      expect(r.code, msg).toBe(1);
      expect(r.err).toContain(msg);
      // Verify only runs the same check against the live Worker.
      const live = setup({ exists: SCHED_DEPS("p") });
      writeFileSync(join(live.state, "oa-p-scheduler.exists"), "");
      writeFileSync(join(live.state, "oa-p-scheduler.settings.json"), bad);
      const vr = live.run("scheduler", { VERIFY_ONLY: "1" });
      expect(vr.code, `verify ${msg}`).toBe(1);
      expect(vr.err).toContain(msg);
      expect(noDeploy(vr.log)).toEqual([]);
    });
  }
  it("the scheduler, verify only: no deploy, every check passes on a matching live Worker", () => {
    const s = setup({ exists: SCHED_DEPS("p") });
    writeFileSync(join(s.state, "oa-p-scheduler.exists"), "");
    writeFileSync(
      join(s.state, "oa-p-scheduler.settings.json"),
      NEXT["oa-p-scheduler"] as string,
    );
    const r = s.run("scheduler", { VERIFY_ONLY: "1" });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(noDeploy(r.log)).toEqual([]);
    expect(r.out).toContain("prod scheduler: verified (verify only)");
  });
  it("the scheduler, staging: the oa-s provisioner, queue and bindings", () => {
    const r = setup({ exists: SCHED_DEPS("s") }).run(
      "scheduler",
      {},
      "staging",
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.log.some((l) => l.startsWith("wrapper scheduler staging "))).toBe(
      true,
    );
    expect(r.out).toContain("staging scheduler: deployed and verified");
    clean(r);
    // Prod's provisioner or queue don't stand in for staging's.
    const noProv = setup({
      exists: [...SCHED_DEPS("p"), "oa-s-auth-broker", "oa-s-directory-broker"],
    }).run("scheduler", {}, "staging");
    expect(noProv.code).toBe(1);
    expect(noProv.err).toContain("oa-s-provisioner does not exist");
    expect(noDeploy(noProv.log)).toEqual([]);
    const noQueue = setup({
      exists: SCHED_DEPS("s"),
      queues: queueList(["oa-p-signups"]),
    }).run("scheduler", {}, "staging");
    expect(noQueue.code).toBe(1);
    expect(noQueue.err).toContain(
      "oa-s-signups queue does not exist: create it first",
    );
    expect(noDeploy(noQueue.log)).toEqual([]);
    // A staging Worker bound to prod's provisioner fails the readback.
    const cross = setup({
      exists: SCHED_DEPS("s"),
      next: {
        "oa-s-scheduler": (NEXT["oa-s-scheduler"] as string).replace(
          '"name":"PROVISIONER","service":"oa-s-provisioner"',
          '"name":"PROVISIONER","service":"oa-p-provisioner"',
        ),
      },
    }).run("scheduler", {}, "staging");
    expect(cross.code).toBe(1);
    expect(cross.err).toContain(
      "PROVISIONER: got 'oa-p-provisioner', want 'oa-s-provisioner'",
    );
  });
  it("the scheduler checks its two schedules exactly", () => {
    const s = setup({ exists: SCHED_DEPS("p") });
    writeFileSync(
      join(s.state, "oa-p-scheduler.schedules.json"),
      JSON.stringify({
        success: true,
        result: { schedules: [{ cron: "17 3 * * *" }] },
      }),
    );
    const r = s.run("scheduler");
    expect(r.code).toBe(1);
    expect(r.err).toContain("schedules are '17 3 * * *'");
  });
  it("missing inputs, a bad account id or an unknown target refuse before any call", () => {
    for (const [t, env] of [
      ["auth-broker", { GOOGLE_CLIENT_ID: "" }],
      ["auth-broker", { CLOUDFLARE_ACCOUNT_ID: "nope" }],
      ["platform-db", { PLATFORM_DB_ID: "" }],
      ["platform-db", { MAIN_MIGRATION_LOCK: "" }],
      ["provision-token", { SECRETS_STORE_ID: "" }],
      ["provisioner", { WELCOME_FROM: "" }],
      ["provisioning", { GITHUB_REPOSITORY_ID: "" }],
      ["provisioning", { SIGNUP_DAILY_CAP: "" }],
      ["provisioning", { WELCOME_FROM: "" }],
      ["inventory", { GITHUB_REPOSITORY_ID: "" }],
      ["inventory", { GITHUB_REPOSITORY: "" }],
      ["inventory", { GITHUB_REPOSITORY: "o/r/x" }],
      ["inventory", { GITHUB_REPOSITORY_ID: "01" }],
      ["scheduler", { ALERT_TO: "" }],
      ["dispatch", { HOSTS_KV_ID: "" }],
      ["bogus", {}],
    ] as const) {
      const r = setup().run(t, env);
      expect(r.code, `${t} ${JSON.stringify(env)}`).toBe(2);
      expect(
        r.log.filter((l) => l.startsWith("pnpm") || l.startsWith("curl")),
      ).toEqual([]);
    }
  });
  it("staging: the oa-s names, the staging origin and --env staging", () => {
    const s = setup({
      next: {
        "oa-s-auth-broker": (NEXT["oa-p-auth-broker"] as string).replace(
          "https://auth.open-artifacts.app",
          "https://auth.open-artifacts-staging.app",
        ),
      },
    });
    const r = s.run("auth-broker", {}, "staging");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(
      r.log.some((l) => l.startsWith("wrapper auth-broker staging ")),
    ).toBe(true);
    expect(r.log).toContain(
      "pnpm exec wrangler secret put GOOGLE_CLIENT_SECRET --env staging",
    );
    expect(r.out).toContain("staging auth-broker: deployed and verified");
    clean(r);
  });
  describe("a secret the list wrongly misses is not generated again (#231)", () => {
    const KEY = "install:i000000admin";
    const SKEY = "install:i00000signup";
    const entry = (id: string, origin: string) =>
      JSON.stringify({
        installId: id,
        origin,
        keys: [{ kid: "k".repeat(16), x: "x".repeat(43) }],
        domains: [],
      });
    const brokers = ["oa-p-provisioner", "oa-p-auth-broker"];
    const live = {
      "kvns.json": JSON.stringify([
        { id: OAUTH, title: "oa-p-provisioning-oauth" },
      ]),
      [`kv-${REG}-${KEY}`]: entry(
        "i000000admin",
        "https://admin.open-artifacts.app",
      ),
      [`kv-${REG}-${SKEY}`]: entry(
        "i00000signup",
        "https://signup.open-artifacts.app",
      ),
    };
    const all = [
      "ADMIN_BROKER_KEY",
      "ADMIN_IDENTITIES",
      "ADMIN_SESSION_KEY",
      "MEMBER_STORE_KEY",
      "SIGNUP_BROKER_KEY",
    ];
    const gets = (log: string[]) =>
      log
        .filter((l) => l.startsWith("secret-get "))
        .map((l) => l.split(" ")[2]);
    const prov = (secrets: string[], files: Record<string, string> = {}) =>
      setup({
        exists: [...brokers, "oa-p-provisioning"],
        files: { ...live, ...files },
        secrets: { "oa-p-provisioning": secrets },
      }).run("provisioning", { PROD_SIGNUP_DEPLOY: "on" });

    for (const k of [
      "ADMIN_SESSION_KEY",
      "ADMIN_BROKER_KEY",
      "SIGNUP_BROKER_KEY",
    ]) {
      it(`provisioning ${k}: a list read wrongly empty but a GET of 200 means no put and no new registry entry`, () => {
        const r = prov(all, { "empty-secret-reads": "99" });
        expect(gets(r.log)).toContain(k);
        expect(puts(r.log)).not.toContain(k);
        expect(r.writes.filter((w) => w.includes("/values/install:"))).toEqual(
          [],
        );
      });
      it(`provisioning ${k}: a GET of 404 means a put`, () => {
        const r = prov(all.filter((n) => n !== k));
        expect(gets(r.log)).toContain(k);
        expect(puts(r.log)).toContain(k);
      });
      it(`provisioning ${k}: any other answer fails the run with no put`, () => {
        const r = prov(
          all.filter((n) => n !== k),
          { "fail-secret-get": "" },
        );
        expect(r.code).toBe(1);
        expect(r.err).toContain("not generating it");
        expect(puts(r.log)).not.toContain(k);
      });
    }
    it("a brand-new provisioning Worker still gets its keys", () => {
      const r = setup({ exists: brokers }).run("provisioning");
      expect(r.code, r.err).toBe(0);
      expect(puts(r.log)).toEqual([
        "ADMIN_SESSION_KEY",
        "MEMBER_STORE_KEY",
        "ADMIN_BROKER_KEY",
        "ADMIN_IDENTITIES",
      ]);
    });

    for (const [target, w, state, google] of [
      [
        "auth-broker",
        "oa-p-auth-broker",
        "BROKER_STATE_KEY",
        "GOOGLE_CLIENT_SECRET",
      ],
      [
        "directory-broker",
        "oa-p-directory-broker",
        "DIRECTORY_STATE_KEY",
        "GOOGLE_DIRECTORY_CLIENT_SECRET",
      ],
    ] as const) {
      const go = (secrets: string[], files: Record<string, string> = {}) =>
        setup({ exists: [w], secrets: { [w]: secrets }, files }).run(target, {
          [google]: "given",
        });
      it(`${target} ${state}: a list read wrongly empty but a GET of 200 means no put`, () => {
        const r = go([state, google], { "empty-secret-reads": "99" });
        expect(gets(r.log)).toContain(state);
        expect(puts(r.log)).not.toContain(state);
      });
      it(`${target} ${state}: a GET of 404 means a put`, () => {
        const r = go([google]);
        expect(gets(r.log)).toContain(state);
        expect(puts(r.log)).toContain(state);
      });
      it(`${target} ${state}: any other answer fails the run with no put`, () => {
        const r = go([google], { "fail-secret-get": "" });
        expect(r.code).toBe(1);
        expect(r.err).toContain("not generating it");
        expect(puts(r.log)).not.toContain(state);
      });
      it(`${target}: a brand-new Worker still gets its state key`, () => {
        const r = setup().run(target);
        expect(r.code, r.err).toBe(0);
        expect(puts(r.log)).toContain(state);
      });
    }
  });
  describe("a settings result with no bindings is read again (#238)", () => {
    const verify = (empty?: number) => {
      const s = setup({
        exists: ["oa-p-auth-broker"],
        secrets: {
          "oa-p-auth-broker": ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"],
        },
        files:
          empty === undefined ? {} : { "empty-settings-reads": `${empty}` },
      });
      const r = s.run("auth-broker", {
        VERIFY_ONLY: "1",
        GOOGLE_CLIENT_SECRET: "",
      });
      const reads = readFileSync(join(s.state, "settings-reads"), "utf8")
        .split("\n")
        .filter((l) => l === "oa-p-auth-broker").length;
      return { r, reads };
    };
    it("no bindings then full passes, with one more read", () => {
      const base = verify();
      expect(base.r.code, base.r.err).toBe(0);
      const once = verify(1);
      expect(once.r.code, once.r.err).toBe(0);
      expect(once.reads).toBe(base.reads + 1);
    });
    it("always without bindings still fails at the first expect, after three reads", () => {
      const base = verify();
      const always = verify(99);
      expect(always.r.code).toBe(1);
      expect(always.r.err).toContain("BROKER_REGISTRY: got");
      expect(always.reads).toBeGreaterThan(base.reads);
    });
  });
  describe("an empty secret list read is read again (#227)", () => {
    const verify = (empty?: number) => {
      const s = setup({
        exists: ["oa-p-auth-broker"],
        secrets: {
          "oa-p-auth-broker": ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"],
        },
        files: empty === undefined ? {} : { "empty-secret-reads": `${empty}` },
      });
      const r = s.run("auth-broker", {
        VERIFY_ONLY: "1",
        GOOGLE_CLIENT_SECRET: "",
      });
      const reads = readFileSync(join(s.state, "secret-reads"), "utf8")
        .split("\n")
        .filter(Boolean).length;
      return { r, reads };
    };
    it("an empty list then a full one passes, with one more read", () => {
      const base = verify();
      expect(base.r.code, base.r.err).toBe(0);
      const once = verify(1);
      expect(once.r.code, once.r.err).toBe(0);
      expect(once.reads).toBe(base.reads + 1);
    });
    it("always empty still fails closed, after three reads", () => {
      const always = verify(99);
      expect(always.r.code).toBe(1);
      expect(always.r.err).toContain("secrets are ''");
      // Each empty read is tried three times in all, then given up.
      expect(always.reads).toBeGreaterThan(verify().reads);
    });
  });
  it("verify only: no deploy and no secret written, every check still runs", () => {
    const s = setup({
      exists: ["oa-p-auth-broker"],
      secrets: {
        "oa-p-auth-broker": ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"],
      },
    });
    const r = s.run("auth-broker", {
      VERIFY_ONLY: "1",
      GOOGLE_CLIENT_SECRET: "",
    });
    expect(r.code).toBe(0);
    expect(
      r.log.filter((l) => l.startsWith("wrapper") || l.startsWith("pnpm")),
    ).toEqual([]);
    expect(r.out).toContain("prod auth-broker: verified (verify only)");
    const bad = setup({
      exists: ["oa-p-auth-broker"],
      next: {
        "oa-p-auth-broker": (NEXT["oa-p-auth-broker"] as string).replace(
          REG,
          "f".repeat(32),
        ),
      },
      secrets: {
        "oa-p-auth-broker": ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"],
      },
    });
    writeFileSync(
      join(bad.state, "oa-p-auth-broker.settings.json"),
      (NEXT["oa-p-auth-broker"] as string).replace(REG, "f".repeat(32)),
    );
    expect(bad.run("auth-broker", { VERIFY_ONLY: "1" }).code).toBe(1);
  });
  it("inventory: the repo's config: refused before deploying until it commits the OIDC refs (W8), then deployed with its two ids and 6.3's bindings required", () => {
    const real = readFileSync(
      join(root, "apps/inventory/wrangler.jsonc"),
      "utf8",
    );
    const repo = committedVars(real, "prod", {
      GITHUB_REPOSITORY_ID: REPO_ID,
    }).OIDC_REPOSITORY;
    const r = setup().run("inventory", repo ? { GITHUB_REPOSITORY: repo } : {});
    const w = r.log.find((l) => l.startsWith("wrapper inventory prod "));
    expect(r.code).toBe(1);
    if (!repo) {
      expect(w).toBeUndefined();
      expect(r.err).toContain("commits no OIDC_JOB_WORKFLOW_REFS");
      return;
    }
    expect(w).toContain(`hosts=${HOSTS}`);
    expect(w).toContain(`db=${DB}`);
    expect(r.err).toContain("bindings: got 'HOSTS,PLATFORM_DB'");
  });
  it("in CI, prod runs only from main in hosted-prod-deploy; staging is not held to that", () => {
    const ci = {
      GITHUB_ACTIONS: "true",
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
    };
    expect(
      setup().run("auth-broker", { ...ci, GITHUB_REF: "refs/heads/feature" })
        .code,
    ).toBe(2);
    expect(
      setup().run("auth-broker", {
        ...ci,
        GITHUB_REF: "refs/heads/main",
        DEPLOY_ENVIRONMENT: "hosted-staging-deploy",
      }).code,
    ).toBe(2);
    const ok = setup().run("auth-broker", {
      ...ci,
      GITHUB_REF: "refs/heads/main",
      DEPLOY_TAG: "v0.90.3",
    });
    expect(ok.code, ok.err).toBe(0);
    expect(
      ok.log.find((l) => l.startsWith("wrapper auth-broker prod ")),
    ).toContain("tag=v0.90.3");
  });
  it("in CI, a deploy needs a stable DEPLOY_TAG, refused before any change; verify only does not", () => {
    const ci = {
      GITHUB_ACTIONS: "true",
      GITHUB_REF: "refs/heads/main",
      DEPLOY_ENVIRONMENT: "hosted-prod-deploy",
    };
    for (const DEPLOY_TAG of ["", "0.90.3", "v0.90.3-rc.1"]) {
      const r = setup().run("auth-broker", { ...ci, DEPLOY_TAG });
      expect(r.code, DEPLOY_TAG).toBe(2);
      expect(r.err).toContain("DEPLOY_TAG must be a stable vX.Y.Z");
      expect(noDeploy(r.log)).toEqual([]);
      expect(puts(r.log)).toEqual([]);
    }
    const local = setup().run("auth-broker");
    expect(local.code, local.err).toBe(0);
    expect(
      local.log.find((l) => l.startsWith("wrapper auth-broker prod ")),
    ).toMatch(/ tag=$/);
  });
  it("refuses an env other than staging or prod", () => {
    expect(setup().run("auth-broker", {}, "dev").code).toBe(2);
  });
  it("deploys through the allowlisted wrapper by default; the token never in curl's argv", () => {
    const src = readFileSync(SCRIPT, "utf8");
    expect(src).toContain(
      'wrapper="${DEPLOY_WRAPPER:-$root/scripts/ops/deploy-platform-worker.sh}"',
    );
    expect(src).not.toMatch(/Bearer \$|-H "Authorization/);
  });

  describe("the signups gate: SIGNUPS_ENABLED true needs ALLOW_SIGNUPS=1, before and after the deploy", () => {
    const cfg = (app: string) =>
      readFileSync(join(root, "apps", app, "wrangler.jsonc"), "utf8");
    /** The prod block's SIGNUPS_ENABLED committed as a literal "true". */
    const literalAs = (app: string, src: string, v: string) => {
      const out = src.replace(
        '"SIGNUPS_ENABLED": "{{SIGNUPS_ENABLED_PROD}}"',
        `"SIGNUPS_ENABLED": "${v}"`,
      );
      expect(out, app).not.toBe(src);
      return out;
    };
    const literalTrue = (app: string, src: string) =>
      literalAs(app, src, "true");
    /** These settings with SIGNUPS_ENABLED deployed as `v`. */
    const deployedAs = (json: string, v: string) =>
      settings(
        JSON.parse(json).result.bindings.map((b: { name: string }) =>
          b.name === "SIGNUPS_ENABLED" ? { ...b, text: v } : b,
        ),
        JSON.parse(json).result.observability.enabled,
      );
    const provisioningReady = {
      "kvns.json": JSON.stringify([
        { id: OAUTH, title: "oa-p-provisioning-oauth" },
      ]),
      [`kv-${REG}-install:i000000admin`]: JSON.stringify({
        installId: "i000000admin",
        origin: "https://admin.open-artifacts.app",
        keys: [{ kid: "k".repeat(16), x: "x".repeat(43) }],
        domains: [],
      }),
      "queues.json": JSON.stringify([
        { queue_name: "oa-p-signups" },
        { queue_name: "oa-p-signups-dlq" },
        { queue_name: "oa-p-fleet-wake" },
      ]),
      "r2-oa-p-releases": "",
    };
    const TARGETS: [string, string, string[], Record<string, string[]>][] = [
      [
        "provisioner",
        cfg("provisioner"),
        [],
        { "oa-p-provisioner": ["OPTOUT_ROOT_KEY"] },
      ],
      [
        "provisioning",
        cfg("provisioning"),
        ["oa-p-provisioner", "oa-p-auth-broker"],
        {
          "oa-p-provisioning": [
            "ADMIN_BROKER_KEY",
            "ADMIN_SESSION_KEY",
            "MEMBER_STORE_KEY",
          ],
        },
      ],
      ["scheduler", SCHED_CONFIG, SCHED_DEPS("p"), {}],
    ];
    for (const [app, src, exists, secrets] of TARGETS) {
      const W = `oa-p-${app}`;
      const go = (
        config: string,
        deployed: string,
        env: Record<string, string> = {},
      ) =>
        setup({
          exists: [...exists],
          secrets: { ...secrets },
          files: app === "scheduler" ? {} : provisioningReady,
          configs: { [app]: config },
          next: { [W]: deployedAs(NEXT[W] as string, deployed) },
        }).run(app, env);
      it(`${app}: a tag that commits "true" (a literal; the scheduler's as filled) is refused before any deploy, and passes with ALLOW_SIGNUPS=1`, () => {
        // The scheduler pins its gate to {{SIGNUPS_ENABLED_PROD}}: a literal
        // is a half pin, refused before any deploy; its "true" comes from
        // SIGNUPS_ENABLED (the committed value as filled), the same rule.
        if (app === "scheduler") {
          const r = go(literalTrue(app, src), "true", { ALLOW_SIGNUPS: "1" });
          expect(r.code).toBe(1);
          expect(r.err).toContain("half pins the prod alerts; refusing");
          expect(noDeploy(r.log)).toEqual([]);
        }
        // Every app's committed gate is {{SIGNUPS_ENABLED_PROD}} (provisioning's
        // was a literal false until open-artifacts-cloud's fix for prod run
        // 43467891577): "true" comes from SIGNUPS_ENABLED.
        const yes = src;
        const want: Record<string, string> = { SIGNUPS_ENABLED: "true" };
        for (const VERIFY_ONLY of ["", "1"]) {
          const r = go(yes, "true", { ...want, VERIFY_ONLY });
          expect(r.code, `${app} ${VERIFY_ONLY}`).toBe(1);
          expect(r.err).toContain(
            `the tag's prod ${app} config: SIGNUPS_ENABLED=true opens self-serve signups and needs ALLOW_SIGNUPS=1; refusing`,
          );
          expect(noDeploy(r.log)).toEqual([]);
        }
        const ok = go(yes, "true", { ...want, ALLOW_SIGNUPS: "1" });
        expect(ok.err, app).toBe("");
        expect(ok.code, app).toBe(0);
        expect(ok.out).toContain(`prod ${app}: deployed and verified`);
        // The committed false still deploys as before.
        const closed = go(src, "false");
        expect(closed.code, closed.err).toBe(0);
      });
      it(`${app}: a deployed "invite" (#2096) needs ALLOW_SIGNUPS=1 or ALLOW_INVITE=1; ALLOW_INVITE never admits "true"`, () => {
        const r = go(src, "invite");
        expect(r.code, app).toBe(1);
        expect(r.err).toContain(
          `deployed ${W}: SIGNUPS_ENABLED=invite admits the allow list and needs ALLOW_SIGNUPS=1 or ALLOW_INVITE=1; refusing`,
        );
        // The scheduler's committed value comes from SIGNUPS_ENABLED as filled.
        const as = (v: string): Record<string, string> => ({
          SIGNUPS_ENABLED: v,
          ALLOW_INVITE: "1",
        });
        const ok = go(src, "invite", as("invite"));
        expect(ok.code, ok.err).toBe(0);
        for (const v of ["true", "test-users"]) {
          const no = go(src, v, as(v));
          expect(no.code, `${app} ${v}`).toBe(1);
        }
      });
      it(`${app}: a deployed "true" is refused on read-back unless ALLOW_SIGNUPS=1, verify only too`, () => {
        for (const VERIFY_ONLY of ["", "1"]) {
          const s = setup({
            exists: [...exists, W],
            secrets: { ...secrets },
            files: app === "scheduler" ? {} : provisioningReady,
            next: { [W]: deployedAs(NEXT[W] as string, "true") },
          });
          if (VERIFY_ONLY)
            writeFileSync(
              join(s.state, `${W}.settings.json`),
              deployedAs(NEXT[W] as string, "true"),
            );
          const r = s.run(app, { VERIFY_ONLY });
          expect(r.code, `${app} ${VERIFY_ONLY}`).toBe(1);
          expect(r.err).toContain(
            `deployed ${W}: SIGNUPS_ENABLED=true opens self-serve signups and needs ALLOW_SIGNUPS=1; refusing`,
          );
        }
        for (const [v, msg] of [
          ["", "SIGNUPS_ENABLED is '', want false"],
          ["test-users", "test-users is staging only"],
          ["yes", "SIGNUPS_ENABLED is 'yes', want false"],
        ] as const) {
          const r = go(src, v, { ALLOW_SIGNUPS: "1" });
          expect(r.code, `${app} ${v}`).toBe(1);
          expect(r.err, `${app} ${v}`).toContain(msg);
        }
      });
    }
  });
});
