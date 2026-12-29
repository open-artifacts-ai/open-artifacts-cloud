import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clean,
  DIRREG,
  ENV,
  IDS,
  OAUTH,
  provisioningBindings,
  puts,
  REG,
  ratelimits,
  root,
  SCRIPT,
  settings,
  setup,
  wrapperStub,
  write,
} from "./deploy-hosted-platform-harness.ts";

describe("deploy-hosted-platform.sh (provisioning)", () => {
  describe("provisioning", () => {
    const KEY = "install:i000000admin";
    const brokers = ["oa-p-provisioner", "oa-p-auth-broker"];
    const entry = (over: Record<string, unknown> = {}) =>
      JSON.stringify({
        installId: "i000000admin",
        origin: "https://admin.open-artifacts.app",
        keys: [{ kid: "k".repeat(16), x: "x".repeat(43) }],
        domains: [],
        ...over,
      });
    const live = {
      "kvns.json": JSON.stringify([
        { id: OAUTH, title: "oa-p-provisioning-oauth" },
      ]),
      [`kv-${REG}-${KEY}`]: entry(),
    };
    const liveSecrets = {
      "oa-p-provisioning": [
        "ADMIN_BROKER_KEY",
        "ADMIN_IDENTITIES",
        "ADMIN_SESSION_KEY",
        "MEMBER_STORE_KEY",
      ],
    };
    it("first run: builds the SPA, creates the OAuth KV, deploys, makes both keys and the admin entry, reads back", () => {
      const r = setup({ exists: brokers }).run("provisioning");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      // One build, by the Worker's dependency closure: @oa/admin is its
      // devDependency, so it builds too, straight into dist-assets (no copy).
      const build = r.log.indexOf("pnpm --filter @oa/provisioning... build");
      expect(r.log.filter((l) => l.startsWith("pnpm --filter"))).toEqual([
        "pnpm --filter @oa/provisioning... build",
      ]);
      expect(
        JSON.parse(
          readFileSync(join(root, "apps/provisioning/package.json"), "utf8"),
        ).devDependencies["@oa/admin"],
      ).toBe("workspace:*");
      expect(
        readFileSync(
          join(root, "scripts/ops/deploy-hosted-platform.sh"),
          "utf8",
        ),
      ).not.toMatch(/\bcp\b[^\n]*dist-assets/);
      const wrap = r.log.findIndex((l) =>
        l.startsWith("wrapper provisioning prod "),
      );
      expect(build).toBeGreaterThanOrEqual(0);
      expect(build).toBeLessThan(wrap);
      expect(r.writes[0]).toBe(
        'WRITE POST /storage/kv/namespaces {"title":"oa-p-provisioning-oauth"}',
      );
      // The entry carries only the public half, and is written before the secret.
      const put = r.writes.find((w) =>
        w.startsWith(`WRITE PUT /storage/kv/namespaces/${REG}/values/${KEY} `),
      ) as string;
      const body = JSON.parse(put.slice(put.indexOf("{")));
      expect(Object.keys(body)).toEqual([
        "installId",
        "origin",
        "keys",
        "domains",
      ]);
      expect(body).toMatchObject({
        installId: "i000000admin",
        origin: "https://admin.open-artifacts.app",
        domains: [],
      });
      expect(Object.keys(body.keys[0])).toEqual(["kid", "x"]);
      expect(r.writes).toHaveLength(2);
      expect(puts(r.log)).toEqual([
        "ADMIN_SESSION_KEY",
        "MEMBER_STORE_KEY",
        "ADMIN_BROKER_KEY",
        "ADMIN_IDENTITIES",
      ]);
      // Private secret is put BEFORE the public registry entry so an interrupted
      // creation/repair never leaves a registry entry paired with an old/missing secret.
      expect(
        r.log.findIndex(
          (l) =>
            l === "stdin-len ADMIN_BROKER_KEY" ||
            l.startsWith("stdin-len ADMIN_BROKER_KEY "),
        ) < r.log.indexOf(put),
      ).toBe(true);
      // An Ed25519 pkcs8 (base64url) never shows.
      expect([r.out, r.err, ...r.log].join("\n")).not.toContain(
        "MC4CAQAwBQYDK2Vw",
      );
      expect(r.out).toContain("prod provisioning: deployed and verified");
      clean(r);
    });
    // #264 step 6: the workflow builds provisioning beside the migrations and
    // says so with PROVISIONING_BUILT=1 (only once that build passed); then the
    // target skips its own build and deploys the same way. Any other value
    // builds as before.
    it("PROVISIONING_BUILT=1 skips the build and still deploys; anything else builds", () => {
      const built = setup({ exists: brokers }).run("provisioning", {
        PROVISIONING_BUILT: "1",
      });
      expect(built.err).toBe("");
      expect(built.code).toBe(0);
      expect(built.log.filter((l) => l.startsWith("pnpm --filter"))).toEqual(
        [],
      );
      expect(built.out).toContain(
        "provisioning: built earlier in this run (PROVISIONING_BUILT)",
      );
      expect(
        built.log.some((l) => l.startsWith("wrapper provisioning prod ")),
      ).toBe(true);
      expect(built.out).toContain("prod provisioning: deployed and verified");
      for (const v of ["", "0", "yes", "1 "]) {
        const r = setup({ exists: brokers }).run("provisioning", {
          PROVISIONING_BUILT: v,
        });
        expect(r.code, v).toBe(0);
        expect(
          r.log.filter((l) => l.startsWith("pnpm --filter")),
          v,
        ).toEqual(["pnpm --filter @oa/provisioning... build"]);
      }
    });
    it("prod sign-up steps are off by default: PROD_SIGNUP_DEPLOY unset, empty or anything but exactly on leaves no entry, key or sitekey (#40)", () => {
      for (const extra of [
        {},
        { PROD_SIGNUP_DEPLOY: "" },
        { PROD_SIGNUP_DEPLOY: "off" },
        { PROD_SIGNUP_DEPLOY: "1" },
        { PROD_SIGNUP_DEPLOY: "ON" },
      ] as Record<string, string>[]) {
        const r = setup({ exists: brokers }).run("provisioning", extra);
        expect(r.code, r.err).toBe(0);
        expect(r.writes.some((w) => w.includes("i00000signup"))).toBe(false);
        expect(puts(r.log)).toEqual([
          "ADMIN_SESSION_KEY",
          "MEMBER_STORE_KEY",
          "ADMIN_BROKER_KEY",
          "ADMIN_IDENTITIES",
        ]);
        expect(r.out).toContain("no SIGNUP_BROKER_KEY on prod");
      }
    });
    it("PROD_SIGNUP_DEPLOY=on: prod does what staging does, with the oa-p-turnstile sitekey (#40)", () => {
      const r = setup({
        exists: brokers,
        files: {
          "widgets.json": JSON.stringify([
            { name: "oa-s-turnstile", sitekey: "0xSTAGING" },
            { name: "oa-p-turnstile", sitekey: "0x4AAAAAAAprod_key-1" },
          ]),
        },
      }).run("provisioning", { PROD_SIGNUP_DEPLOY: "on" });
      expect(r.code, r.err).toBe(0);
      const sp = r.writes.find((w) =>
        w.includes("/values/install:i00000signup "),
      ) as string;
      expect(sp).toContain('"installId":"i00000signup"');
      expect(sp).toContain('"origin":"https://signup.open-artifacts.app"');
      expect(puts(r.log)).toEqual([
        "ADMIN_SESSION_KEY",
        "MEMBER_STORE_KEY",
        "ADMIN_BROKER_KEY",
        "ADMIN_IDENTITIES",
        "SIGNUP_BROKER_KEY",
        "TURNSTILE_SITEKEY",
      ]);
      expect(r.out).toContain("prod provisioning: deployed and verified");
      clean(r);
    });
    describe("signup_deploy off after on: each leftover fails closed, names its removal, deletes nothing (#40)", () => {
      const SKEY = "install:i00000signup";
      const signupEntry = JSON.stringify({
        installId: "i00000signup",
        origin: "https://signup.open-artifacts.app",
        keys: [{ kid: "k".repeat(16), x: "x".repeat(43) }],
        domains: [],
      });
      const cases: [
        string,
        Record<string, string>,
        string[],
        string,
        string,
      ][] = [
        [
          "the SIGNUP_BROKER_KEY secret",
          live,
          [...liveSecrets["oa-p-provisioning"], "SIGNUP_BROKER_KEY"],
          "wrangler secret delete SIGNUP_BROKER_KEY --name oa-p-provisioning",
          SKEY,
        ],
        [
          "the install:i00000signup registry entry",
          { ...live, [`kv-${REG}-${SKEY}`]: signupEntry },
          liveSecrets["oa-p-provisioning"],
          `wrangler kv key delete ${SKEY} --namespace-id ${REG}`,
          "SIGNUP_BROKER_KEY on",
        ],
      ];
      for (const [name, files, secrets, hint, other] of cases) {
        for (const extra of [{}, { VERIFY_ONLY: "1" }] as Record<
          string,
          string
        >[]) {
          it(`${name}${extra.VERIFY_ONLY ? " (verify only)" : ""}`, () => {
            const r = setup({
              exists: [...brokers, "oa-p-provisioning"],
              files,
              secrets: { "oa-p-provisioning": secrets },
            }).run("provisioning", { PROD_SIGNUP_DEPLOY: "off", ...extra });
            expect(r.code).toBe(1);
            expect(r.err).toContain("signup_deploy is off");
            expect(r.err).toContain(hint);
            expect(r.err).not.toContain(other);
            expect(r.writes).toEqual([]);
            expect(r.log.some((l) => l.startsWith("wrapper "))).toBe(false);
            expect(puts(r.log)).toEqual([]);
          });
        }
      }
      it("both at once are both named", () => {
        const r = setup({
          exists: [...brokers, "oa-p-provisioning"],
          files: { ...live, [`kv-${REG}-${SKEY}`]: signupEntry },
          secrets: {
            "oa-p-provisioning": [
              ...liveSecrets["oa-p-provisioning"],
              "SIGNUP_BROKER_KEY",
            ],
          },
        }).run("provisioning", { PROD_SIGNUP_DEPLOY: "off" });
        expect(r.code).toBe(1);
        expect(r.err).toContain("wrangler secret delete SIGNUP_BROKER_KEY");
        expect(r.err).toContain("wrangler kv key delete");
      });
    });
    it("a rerun writes nothing but the admin list; a missing entry gets a new key, entry first", () => {
      const again = setup({
        exists: brokers,
        files: live,
        secrets: liveSecrets,
      }).run("provisioning");
      expect(again.err).toBe("");
      expect(again.code).toBe(0);
      expect(again.writes).toEqual([]);
      expect(puts(again.log)).toEqual(["ADMIN_IDENTITIES"]);
      const { [`kv-${REG}-${KEY}`]: _, ...noEntry } = live;
      const r = setup({
        exists: brokers,
        files: noEntry,
        secrets: liveSecrets,
      }).run("provisioning");
      expect(r.code, r.err).toBe(0);
      expect(r.writes.map((w) => w.split(" ").slice(0, 3).join(" "))).toEqual([
        `WRITE PUT /storage/kv/namespaces/${REG}/values/${KEY}`,
      ]);
      expect(puts(r.log)).toEqual(["ADMIN_BROKER_KEY", "ADMIN_IDENTITIES"]);
    });
    it("a failed ADMIN_BROKER_KEY put leaves the registry entry absent, so the next run makes both again", () => {
      const { [`kv-${REG}-${KEY}`]: _, ...noEntry } = live;
      const s = setup({
        exists: brokers,
        files: { ...noEntry, "fail-put-ADMIN_BROKER_KEY": "" },
        secrets: liveSecrets,
      });
      const r = s.run("provisioning");
      expect(r.code).toBe(1);
      expect(r.err).toContain(`${KEY} left absent, rerun to make both`);
      expect(r.writes).toEqual([]);
      rmSync(join(s.state, "fail-put-ADMIN_BROKER_KEY"));
      const again = s.run("provisioning");
      expect(again.code, again.err).toBe(0);
      expect(puts(again.log).slice(-2)).toEqual([
        "ADMIN_BROKER_KEY",
        "ADMIN_IDENTITIES",
      ]);
    });
    it("refuses until the provisioner and the auth broker exist", () => {
      const r = setup({ exists: ["oa-p-auth-broker"] }).run("provisioning");
      expect(r.code).toBe(1);
      expect(r.err).toContain("oa-p-provisioner does not exist");
      expect(r.writes).toEqual([]);
      expect(r.log.some((l) => l.startsWith("wrapper"))).toBe(false);
    });
    it("a failed KV listing stops before any create; two namespaces of the name refuse", () => {
      const f = setup({ exists: brokers, files: { "fail-kvns": "" } }).run(
        "provisioning",
      );
      expect(f.code).toBe(1);
      expect(f.err).toContain("list KV namespaces failed");
      expect(f.writes).toEqual([]);
      const two = setup({
        exists: brokers,
        files: {
          "kvns.json": JSON.stringify([
            { id: OAUTH, title: "oa-p-provisioning-oauth" },
            { id: "b".repeat(32), title: "oa-p-provisioning-oauth" },
          ]),
        },
      }).run("provisioning");
      expect(two.code).toBe(1);
      expect(two.err).toContain("want exactly one");
      expect(two.log.some((l) => l.startsWith("wrapper"))).toBe(false);
    });
    it("verify only: builds, creates and sets nothing, and still reads everything back", () => {
      const r = setup({
        exists: [...brokers, "oa-p-provisioning"],
        files: live,
        secrets: liveSecrets,
      }).run("provisioning", { VERIFY_ONLY: "1" });
      expect(r.code, r.err).toBe(0);
      expect(r.writes).toEqual([]);
      expect(r.log.filter((l) => /^(pnpm|wrapper) /.test(l))).toEqual([]);
      const none = setup({ exists: brokers }).run("provisioning", {
        VERIFY_ONLY: "1",
      });
      expect(none.code).toBe(1);
      expect(none.writes).toEqual([]);
    });
    // One test per case: each is a whole provisioning run.
    {
      const b = provisioningBindings();
      const swap = (name: string, over: Record<string, unknown>) =>
        settings(b.map((x) => (x.name === name ? { ...x, ...over } : x)));
      const cases: [string, Record<string, string>, string][] = [
        [
          "oauth kv",
          { next: swap("OAUTH_KV", { namespace_id: "f".repeat(32) }) },
          "OAUTH_KV: got",
        ],
        [
          "rate limit",
          {
            next: swap("RL_PV_OAUTH_IP", {
              simple: { limit: 999, period: 60 },
            }),
          },
          "rate limits: got",
        ],
        [
          "rate limit id",
          { next: swap("RL_PV_OAUTH_IP", { namespace_id: "1146" }) },
          "rate limits: got",
        ],
        [
          "admin-escape id (staging's on prod)",
          { next: swap("RL_PV_ADMIN_ESCAPE", { namespace_id: "1147" }) },
          "rate limits: got",
        ],
        [
          "token-write missing",
          {
            next: settings(b.filter((x) => x.name !== "RL_PV_TOKEN_WRITE")),
          },
          "rate limits: got",
        ],
        [
          "redirects",
          {
            next: swap("MCP_REDIRECT_URIS", {
              text: "https://evil.example/cb",
            }),
          },
          "provisioning vars: got",
        ],
        [
          "identities as a var (#1007: a secret only)",
          {
            next: settings([
              ...b,
              { type: "plain_text", name: "ADMIN_IDENTITIES", text: "a@b.c:1" },
            ]),
          },
          "provisioning vars: got",
        ],
        [
          "entrypoint",
          { next: swap("PROVISIONER", { entrypoint: "Other" }) },
          "PROVISIONER: got",
        ],
        [
          "prod oidc",
          {
            next: settings([
              ...b,
              { type: "plain_text", name: "OIDC_AUDIENCE", text: "x" },
            ]),
          },
          "prod oa-p-provisioning binds OIDC_AUDIENCE",
        ],
        [
          "test-users",
          { next: swap("SIGNUPS_ENABLED", { text: "test-users" }) },
          "SIGNUPS_ENABLED (test-users is staging only)",
        ],
        [
          "prod staging-multi-workspace",
          {
            next: settings([
              ...b,
              {
                type: "plain_text",
                name: "STAGING_MULTI_WORKSPACE",
                text: "1",
              },
            ]),
          },
          "STAGING_MULTI_WORKSPACE (staging only)",
        ],
        [
          "bundle",
          { content: "x; fetch('/auth/test-signin')" },
          "bundle contains test-signin",
        ],
        [
          "bundle read 403",
          { "fail-content": "" },
          "read oa-p-provisioning content failed (HTTP 403)",
        ],
        [
          "bundle read JSON",
          { content: '{"success":false,"errors":[]}' },
          "a JSON answer, not a bundle",
        ],
        [
          "directory",
          { [`kv-${DIRREG}-${KEY}`]: entry() },
          "is in oa-p-directory-registry",
        ],
        [
          "entry origin",
          { [`kv-${REG}-${KEY}`]: entry({ origin: "https://evil.example" }) },
          "is not the admin entry",
        ],
        [
          "entry domains",
          { [`kv-${REG}-${KEY}`]: entry({ domains: ["leourbina.com"] }) },
          "is not the admin entry",
        ],
        [
          "entry disabled",
          { [`kv-${REG}-${KEY}`]: entry({ disabled: true }) },
          "is not the admin entry",
        ],
      ];
      for (const [label, over, msg] of cases)
        it(`refuses a read-back that differs: ${label}`, () => {
          const { next, content, ...files } = over;
          const s = setup({
            exists: brokers,
            files: {
              ...live,
              ...files,
              ...(content ? { "oa-p-provisioning.content": content } : {}),
            },
            secrets: liveSecrets,
            ...(next ? { next: { "oa-p-provisioning": next } } : {}),
          });
          const r = s.run("provisioning");
          expect(r.code, label).toBe(1);
          expect(r.err, label).toContain(msg);
        });
    }
    it("prod refuses a tag that commits an OIDC var or test-users, before anything is deployed", () => {
      const PV = readFileSync(
        join(root, "apps/provisioning/wrangler.jsonc"),
        "utf8",
      );
      // Prod's (staging's is test-users since #1012).
      const PROD_GATE = '"SIGNUPS_ENABLED": "{{SIGNUPS_ENABLED_PROD}}",';
      const at = PV.lastIndexOf(PROD_GATE);
      expect(at).toBeGreaterThan(PV.indexOf('"prod": {'));
      expect(PV.indexOf('"prod": {')).toBeGreaterThan(0);
      const prodVar = (v: string) =>
        PV.slice(0, at) + v + PV.slice(at + PROD_GATE.length);
      for (const [label, config, msg] of [
        [
          "oidc",
          prodVar(`${PROD_GATE} "OIDC_AUDIENCE": "x",`),
          "prod provisioning commits OIDC_AUDIENCE",
        ],
        [
          "test-users",
          prodVar('"SIGNUPS_ENABLED": "test-users",'),
          "commits SIGNUPS_ENABLED=test-users",
        ],
        [
          "staging-multi-workspace",
          prodVar(`${PROD_GATE} "STAGING_MULTI_WORKSPACE": "1",`),
          "prod provisioning commits STAGING_MULTI_WORKSPACE (staging only)",
        ],
      ] as const) {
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
        write(join(t, "apps/provisioning/wrangler.jsonc"), config);
        const s = setup({ exists: brokers, files: live, secrets: liveSecrets });
        const r = s.sb.run(
          [
            "bash",
            join(t, "scripts/ops/deploy-hosted-platform.sh"),
            "prod",
            "provisioning",
          ],
          {
            env: {
              ...ENV,
              STATE: s.state,
              DEPLOY_WRAPPER: wrapperStub(s.sb.dir),
              BROKER_PIN_FILE: "/dev/null",
            },
          },
        );
        expect(r.code, label).toBe(1);
        expect(r.err, label).toContain(msg);
        expect(
          s.sb.log().filter((l) => /^(pnpm|wrapper) /.test(l)),
          label,
        ).toEqual([]);
      }
    });
    // #1007: the admin allowlist is the deploy Environment's secret.
    describe("ADMIN_IDENTITIES", () => {
      const leaks = (r: { out: string; err: string; log: string[] }) =>
        [r.out, r.err, ...r.log].join("\n");
      it.each(["staging", "prod"])(
        "%s: refuses without it, before any build, write or deploy",
        (envName) => {
          for (const v of ["", " "]) {
            const r = setup({ exists: brokers }).run(
              "provisioning",
              { ADMIN_IDENTITIES: v },
              envName,
            );
            expect(r.code, JSON.stringify(v)).toBe(2);
            expect(r.err).toMatch(
              /ADMIN_IDENTITIES( is required for provisioning|: an entry is not email:sub)/,
            );
            expect(r.writes).toEqual([]);
            expect(puts(r.log)).toEqual([]);
            expect(r.log.filter((l) => /^(pnpm|wrapper) /.test(l))).toEqual([]);
          }
        },
      );
      it.each([
        ["no sub", "never-appear-a@example.com"],
        ["no email", ":111111"],
        [
          "a space",
          "never-appear-a@example.com:1, never-appear-b@example.com:2",
        ],
        ["an empty entry", "never-appear-a@example.com:1,,"],
        ["two colons", "never-appear-a@example.com:1:2"],
        ["no at", "never-appear-a.example.com:1"],
        ["a second line", "never-appear-a@example.com:1\nnever-appear-b@x.y:2"],
        [
          "a line after a comma",
          "never-appear-a@example.com:1,\nnever-appear-b@x.y:2",
        ],
        ["a carriage return", "never-appear-a@example.com:1\r"],
      ])("refuses a list with %s, never printing it", (_l, v) => {
        const r = setup({ exists: brokers }).run("provisioning", {
          ADMIN_IDENTITIES: v,
        });
        expect(r.code).toBe(2);
        expect(r.err).toContain("ADMIN_IDENTITIES");
        expect(leaks(r)).not.toContain("never-appear");
        expect(r.writes).toEqual([]);
        expect(puts(r.log)).toEqual([]);
      });
      it("is put on stdin on every deploy: never in argv, output or logs", () => {
        const r = setup({
          exists: brokers,
          files: live,
          secrets: liveSecrets,
        }).run("provisioning");
        expect(r.code, r.err).toBe(0);
        expect(r.log).toContain(`stdin-len ADMIN_IDENTITIES ${IDS.length}`);
        expect(leaks(r)).not.toContain("never-appear");
        expect(leaks(r)).not.toContain("111111");
      });
      it("refuses a tag that still commits ADMIN_IDENTITIES as a var, before any deploy", () => {
        const PV = readFileSync(
          join(root, "apps/provisioning/wrangler.jsonc"),
          "utf8",
        );
        const old = PV.replaceAll(
          '"OA_ENV": "',
          '"ADMIN_IDENTITIES": "", "OA_ENV": "',
        );
        expect(old).not.toBe(PV);
        for (const envName of ["staging", "prod"]) {
          const r = setup({
            exists: brokers,
            configs: { provisioning: old },
          }).run("provisioning", {}, envName);
          expect(r.code, envName).toBe(1);
          expect(r.err).toContain("this tag commits ADMIN_IDENTITIES as a var");
          expect(r.writes).toEqual([]);
          expect(r.log.filter((l) => /^(pnpm|wrapper) /.test(l))).toEqual([]);
        }
      });
      it("the read-back checks the secret by name only, and refuses when it is missing", () => {
        const script = readFileSync(SCRIPT, "utf8");
        // No call reads a secret's value; the list is only ever written.
        expect(script).not.toMatch(/secrets\/ADMIN_IDENTITIES/);
        expect(script.match(/\$ADMIN_IDENTITIES/g)).toHaveLength(3);
        const failed = setup({
          exists: brokers,
          files: { ...live, "fail-put-ADMIN_IDENTITIES": "" },
          secrets: {
            "oa-p-provisioning": [
              "ADMIN_BROKER_KEY",
              "ADMIN_SESSION_KEY",
              "MEMBER_STORE_KEY",
            ],
          },
        }).run("provisioning");
        expect(failed.code).toBe(1);
        expect(failed.err).toContain("putting ADMIN_IDENTITIES failed");
        const unset = setup({
          exists: [...brokers, "oa-p-provisioning"],
          files: live,
          secrets: {
            "oa-p-provisioning": [
              "ADMIN_BROKER_KEY",
              "ADMIN_SESSION_KEY",
              "MEMBER_STORE_KEY",
            ],
          },
        }).run("provisioning", { VERIFY_ONLY: "1" });
        expect(unset.code).toBe(1);
        expect(unset.err).toContain(
          "secrets are 'ADMIN_BROKER_KEY ADMIN_SESSION_KEY MEMBER_STORE_KEY '",
        );
        expect(leaks(unset)).not.toContain("never-appear");
      });
    });
    it("refuses a secret it doesn't make", () => {
      const extra = setup({
        exists: brokers,
        files: live,
        secrets: {
          "oa-p-provisioning": [...liveSecrets["oa-p-provisioning"], "X"],
        },
      }).run("provisioning");
      expect(extra.code).toBe(1);
      expect(extra.err).toContain(
        "secrets are 'ADMIN_BROKER_KEY ADMIN_IDENTITIES ADMIN_SESSION_KEY MEMBER_STORE_KEY X '",
      );
    });
    it("the read-back expects every committed rate limit, W5b's included", () => {
      const ids = (env: "staging" | "prod") =>
        Object.fromEntries(
          ratelimits(env).map((r) => [r.name, r.namespace_id]),
        );
      expect(ids("staging")).toMatchObject({
        RL_PV_ADMIN_ESCAPE: "1147",
        RL_PV_TOKEN_WRITE: "1148",
      });
      expect(ids("prod")).toMatchObject({
        RL_PV_ADMIN_ESCAPE: "1157",
        RL_PV_TOKEN_WRITE: "1158",
      });
    });
    it("staging: the staging names and OIDC vars, the staging admin origin", () => {
      const s = setup({
        // The staging tag declares BILLING (#66), so oa-s-billing must exist.
        exists: ["oa-s-provisioner", "oa-s-auth-broker", "oa-s-billing"],
        files: {
          "widgets.json": JSON.stringify([
            { name: "oa-s-turnstile", sitekey: "0x4AAAAAAAtest_key-1" },
          ]),
        },
        next: {
          "oa-s-provisioning": settings(provisioningBindings("s", "staging")),
        },
      });
      const r = s.run("provisioning", { NEW_KV: OAUTH }, "staging");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      const put = r.writes.find((w) => w.includes(`/values/${KEY} `)) as string;
      expect(put).toContain(
        '"origin":"https://admin.open-artifacts-staging.app"',
      );
    });
    it("staging also makes the sign-up host's key and entry and puts the env's one Turnstile widget's sitekey; prod gets neither (#40)", () => {
      const exists = ["oa-s-provisioner", "oa-s-auth-broker", "oa-s-billing"];
      const next = {
        "oa-s-provisioning": settings(provisioningBindings("s", "staging")),
      };
      const widgets = (l: { name: string; sitekey: string }[]) => ({
        files: { "widgets.json": JSON.stringify(l) },
      });
      const r = setup({
        exists,
        next,
        ...widgets([
          { name: "other", sitekey: "0xOTHER" },
          { name: "oa-s-turnstile", sitekey: "0x4AAAAAAAtest_key-1" },
        ]),
      }).run("provisioning", { NEW_KV: OAUTH }, "staging");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      const sp = r.writes.find((w) =>
        w.includes("/values/install:i00000signup "),
      ) as string;
      expect(sp).toContain('"installId":"i00000signup"');
      expect(sp).toContain(
        '"origin":"https://signup.open-artifacts-staging.app"',
      );
      expect(sp).toContain('"domains":[]');
      expect(puts(r.log)).toEqual([
        "ADMIN_SESSION_KEY",
        "OPTOUT_STORE_KEY",
        "OPTOUT_TOKEN_KEY",
        "MEMBER_STORE_KEY",
        "ADMIN_BROKER_KEY",
        "ADMIN_IDENTITIES",
        "SIGNUP_BROKER_KEY",
        "TURNSTILE_SITEKEY",
      ]);
      // Zero or two widgets of that name: said, left unset, the deploy goes on.
      for (const l of [
        [],
        [
          { name: "oa-s-turnstile", sitekey: "0xA" },
          { name: "oa-s-turnstile", sitekey: "0xB" },
        ],
      ]) {
        const none = setup({ exists, next, ...widgets(l) }).run(
          "provisioning",
          { NEW_KV: OAUTH },
          "staging",
        );
        expect(none.code, none.err).toBe(0);
        expect(puts(none.log)).not.toContain("TURNSTILE_SITEKEY");
        expect(none.err).toContain("TURNSTILE_SITEKEY not set");
      }
    });
  });
});
