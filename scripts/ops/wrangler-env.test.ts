import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stripJsonc as bundleStripJsonc } from "../../packages/bundle/src/template.ts";
import { brokerKey } from "./broker-key.ts";
import {
  alertPinProblems,
  committedBilling,
  committedConsumers,
  committedMigrationTag,
  committedRateLimits,
  committedSharingEvidence,
  committedSignups,
  committedVars,
  dedicatedConfig,
  docsPreviewInProd,
  stripJsonc,
} from "./wrangler-env.ts";

// The read-backs compare to the committed config through wrangler-env.ts;
// the provisioning target's admin broker key comes from broker-key.ts.
const root = join(import.meta.dirname, "../..");
const cfg = (app: string) =>
  readFileSync(join(root, "apps", app, "wrangler.jsonc"), "utf8");

describe("wrangler-env.ts", () => {
  it.each(["staging", "prod"] as const)(
    "strips only %s shared bindings before bootstrap",
    (env) => {
      for (const app of [
        "dispatch",
        "mcp-gateway",
        "scheduler",
        "provisioning",
        "provisioner",
      ]) {
        const src = cfg(app);
        const before = JSON.parse(stripJsonc(src)).env;
        const after = dedicatedConfig(src, env).env;
        const other = env === "prod" ? "staging" : "prod";
        expect(after[other]).toEqual(before[other]);
        expect(JSON.stringify(after[env])).not.toMatch(/SHARED_/);
        expect(JSON.stringify(after[env]).includes("TENANT_CONFIG")).toBe(
          ["dispatch", "mcp-gateway"].includes(app),
        );
        expect(after[env].kv_namespaces).toEqual(
          app === "provisioner" ? undefined : before[env].kv_namespaces,
        );
      }
    },
  );

  it("the provisioning vars: committed values, the repository id filled", () => {
    const v = committedVars(cfg("provisioning"), "staging", {
      GITHUB_REPOSITORY_ID: "123456",
      SIGNUP_DAILY_CAP: "20",
      SIGNUPS_ENABLED: "true",
      WELCOME_FROM: "welcome@mail.example.app",
    });
    expect(v.SIGNUP_DAILY_CAP).toBe("20");
    // The approval email's sender (#2096), the provisioner's value.
    expect(v.WELCOME_FROM).toBe("welcome@mail.example.app");
    // Staging's gate is the constant, not a literal (open for the M2 walk).
    expect(v.SIGNUPS_ENABLED).toBe("true");
    expect(v.OA_ENV).toBe("staging");
    expect(v.OIDC_REPOSITORY_ID).toBe("123456");
    expect(v.MCP_REDIRECT_URIS).toBe(
      "https://claude.ai/api/mcp/auth_callback,https://antigravity.google/oauth-callback,https://antigravity.google.com/oauth/callback",
    );
    expect(JSON.stringify(v)).not.toContain("{{");
    // Prod has no OIDC_* and needs only the cap.
    const p = committedVars(cfg("provisioning"), "prod", {
      SIGNUP_DAILY_CAP: "50",
      SIGNUPS_ENABLED: "invite",
      WELCOME_FROM: "welcome@mail.example.app",
    });
    expect(Object.keys(p).filter((k) => k.startsWith("OIDC_"))).toEqual([]);
    // Prod's gate is the constant too, not a literal (it was a literal false).
    expect(p.SIGNUPS_ENABLED).toBe("invite");
    expect(() =>
      committedVars(cfg("provisioning"), "prod", {
        SIGNUP_DAILY_CAP: "50",
        WELCOME_FROM: "welcome@mail.example.app",
      }),
    ).toThrow(/SIGNUPS_ENABLED/);
  });
  it("signups: the committed SIGNUPS_ENABLED, a literal or as filled; null when absent", () => {
    expect(
      committedSignups(cfg("provisioning"), "prod", {
        SIGNUPS_ENABLED: "invite",
      }),
    ).toBe("invite");
    expect(() => committedSignups(cfg("provisioning"), "prod", {})).toThrow(
      "has no value",
    );
    expect(
      committedSignups(cfg("provisioning"), "staging", {
        SIGNUPS_ENABLED: "true",
      }),
    ).toBe("true");
    expect(
      committedSignups(cfg("provisioner"), "prod", { SIGNUPS_ENABLED: "true" }),
    ).toBe("true");
    expect(() => committedSignups(cfg("provisioner"), "prod", {})).toThrow(
      "has no value",
    );
    expect(committedSignups(cfg("dispatch"), "prod", {})).toBeNull();
  });
  it("sharing-evidence: reads provisioning's SHARING_EVIDENCE binding per env", () => {
    expect(committedSharingEvidence(cfg("provisioning"), "staging")).toEqual({
      service: "oa-s-provisioner",
      entrypoint: "SharingEvidence",
    });
    expect(committedSharingEvidence(cfg("provisioning"), "prod")).toEqual({
      service: "oa-p-provisioner",
      entrypoint: "SharingEvidence",
    });
    expect(committedSharingEvidence(cfg("dispatch"), "prod")).toBeNull();
  });
  it("refuses a placeholder with no value, or another env's", () => {
    expect(() =>
      committedVars(cfg("provisioning"), "staging", {
        SIGNUP_DAILY_CAP: "20",
        SIGNUPS_ENABLED: "false",
        WELCOME_FROM: "welcome@mail.example.app",
      }),
    ).toThrow(
      /OIDC_REPOSITORY_ID: \{\{GITHUB_REPOSITORY_ID_STAGING\}\} has no value/,
    );
    const src = `{"env":{"prod":{"vars":{"A":"{{X_STAGING}}"}}}}`;
    expect(() => committedVars(src, "prod", { X: "1" })).toThrow(/no value/);
  });
  it("the rate limits, sorted by name, ids as strings", () => {
    // The expected list comes from the committed config, read here without
    // wrangler-env.ts, so a new binding needs no edit to this test.
    const raw = (env: "staging" | "prod") =>
      (
        JSON.parse(stripJsonc(cfg("provisioning"))).env[env].ratelimits as {
          name: string;
          namespace_id: string | number;
          simple: { limit: number; period: number };
        }[]
      )
        .map((x) => ({
          name: x.name,
          namespace_id: `${x.namespace_id}`,
          limit: x.simple.limit,
          period: x.simple.period,
        }))
        .sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const env of ["staging", "prod"] as const) {
      const want = raw(env);
      expect(want.length).toBeGreaterThan(0);
      expect(committedRateLimits(cfg("provisioning"), env)).toEqual(want);
    }
    expect(committedRateLimits(cfg("provisioning"), "prod")).toContainEqual({
      name: "RL_PV_OAUTH_IP",
      namespace_id: "1156",
      limit: 20,
      period: 60,
    });
    // Numeric ids and unsorted input come out as strings, sorted by name.
    const src = `{"env":{"prod":{"ratelimits":[
      {"name":"B","namespace_id":2,"simple":{"limit":1,"period":10}},
      {"name":"A","namespace_id":"1","simple":{"limit":3,"period":60}}]}}}`;
    expect(committedRateLimits(src, "prod")).toEqual([
      { name: "A", namespace_id: "1", limit: 3, period: 60 },
      { name: "B", namespace_id: "2", limit: 1, period: 10 },
    ]);
  });
  it("strips comments outside strings only, and trailing commas", () => {
    const src = `{
      // a comment
      "env": { "prod": { "vars": { "U": "https://x/y", /* b */ "V": "a//b", }, }, },
    }`;
    expect(committedVars(src, "prod", {})).toEqual({
      U: "https://x/y",
      V: "a//b",
    });
  });
});

describe("broker-key.ts", () => {
  it("kid derives from x as provision's brokerKid; pkcs8 is the matching private key", async () => {
    const k = brokerKey();
    // packages/provision/src/wfp.ts brokerKid.
    const kid = createHash("sha256")
      .update(Buffer.from(k.x, "base64url"))
      .digest("base64url")
      .slice(0, 16);
    expect(k.kid).toBe(kid);
    expect(k.x).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const priv = await crypto.subtle.importKey(
      "pkcs8",
      Buffer.from(k.pkcs8, "base64url"),
      { name: "Ed25519" },
      true,
      ["sign"],
    );
    const jwk = (await crypto.subtle.exportKey("jwk", priv)) as JsonWebKey;
    expect(jwk.x).toBe(k.x);
    expect(brokerKey().kid).not.toBe(k.kid);
  });
  it("alert pins: each var and ALERT_EMAIL's destination must be this env's placeholder", () => {
    const conf = (prod: Record<string, unknown>) =>
      JSON.stringify({ env: { prod } });
    const vars = {
      ALERT_TO: "{{ALERT_TO_PROD}}",
      ALERT_FROM: "{{ALERT_FROM_PROD}}",
      SIGNUP_DAILY_CAP: "{{SIGNUP_DAILY_CAP_PROD}}",
      SIGNUPS_ENABLED: "{{SIGNUPS_ENABLED_PROD}}",
    };
    const mail = [
      { name: "ALERT_EMAIL", destination_address: "{{ALERT_TO_PROD}}" },
    ];
    expect(alertPinProblems(conf({ vars, send_email: mail }), "prod")).toEqual(
      [],
    );
    expect(
      alertPinProblems(
        conf({ vars: { ...vars, ALERT_TO: "a@b.com" }, send_email: mail }),
        "prod",
      ),
    ).toEqual(["vars.ALERT_TO is not {{ALERT_TO_PROD}}"]);
    for (const send_email of [
      undefined,
      [{ name: "ALERT_EMAIL" }],
      [{ name: "ALERT_EMAIL", destination_address: "{{ALERT_TO_STAGING}}" }],
      [...mail, ...mail],
    ])
      expect(alertPinProblems(conf({ vars, send_email }), "prod")).toEqual([
        "send_email ALERT_EMAIL needs destination_address {{ALERT_TO_PROD}}",
      ]);
  });
});

describe("committedBilling", () => {
  const conf = (staging: unknown[] | undefined, prod?: unknown[]) =>
    JSON.stringify({
      env: { staging: { services: staging }, prod: { services: prod } },
    });
  it("reads the service and entrypoint of the env block's BILLING binding", () => {
    const src = conf([
      { binding: "OTHER", service: "oa-s-x" },
      { binding: "BILLING", service: "oa-s-billing", entrypoint: "E" },
    ]);
    expect(committedBilling(src, "staging")).toEqual({
      service: "oa-s-billing",
      entrypoint: "E",
    });
    expect(
      committedBilling(
        conf([{ binding: "BILLING", service: "oa-s-billing" }]),
        "staging",
      ),
    ).toEqual({ service: "oa-s-billing", entrypoint: null });
  });
  it("is null when the block declares none, per env", () => {
    expect(committedBilling(conf(undefined), "staging")).toBeNull();
    expect(
      committedBilling(
        conf([{ binding: "BILLING", service: "oa-s-billing" }]),
        "prod",
      ),
    ).toBeNull();
  });
  it("refuses two BILLING bindings", () => {
    const b = { binding: "BILLING", service: "oa-s-billing" };
    expect(() => committedBilling(conf([b, b]), "staging")).toThrow(
      /more than one/,
    );
  });
  it("the real apps: staging and prod both bind BILLING, each to its own Worker, with the same entrypoints", () => {
    const entry: Record<string, string | null> = {
      dispatch: null,
      scheduler: null,
      provisioner: "BillingProvisionerRpc",
      provisioning: "BillingOperatorRpc",
    };
    for (const app of Object.keys(entry)) {
      expect(committedBilling(cfg(app), "staging")?.service, app).toBe(
        "oa-s-billing",
      );
      expect(committedBilling(cfg(app), "prod")?.service, app).toBe(
        "oa-p-billing",
      );
      for (const env of ["staging", "prod"] as const)
        expect(
          committedBilling(cfg(app), env)?.entrypoint,
          `${app} ${env}`,
        ).toBe(entry[app]);
    }
  });
});

// cloud #264: the queues an env block consumes (the scheduler's fleet wake).
describe("committedConsumers", () => {
  it("reads the env block's consumer queues, sorted; none is []", () => {
    const src = JSON.stringify({
      env: {
        staging: {
          queues: {
            producers: [{ binding: "Q", queue: "oa-s-other" }],
            consumers: [{ queue: "oa-s-z" }, { queue: "oa-s-a" }],
          },
        },
        prod: { queues: { producers: [] } },
      },
    });
    expect(committedConsumers(src, "staging")).toEqual(["oa-s-a", "oa-s-z"]);
    expect(committedConsumers(src, "prod")).toEqual([]);
  });
  it("the real scheduler consumes exactly its env's fleet wake; the provisioner its signups", () => {
    for (const [env, p] of [
      ["staging", "s"],
      ["prod", "p"],
    ] as const) {
      expect(committedConsumers(cfg("scheduler"), env)).toEqual([
        `oa-${p}-fleet-wake`,
      ]);
      expect(committedConsumers(cfg("provisioner"), env)).toEqual([
        `oa-${p}-signups`,
      ]);
    }
  });
});

// open-artifacts#2641: DOCS_PREVIEW opens doc creation and is staging only.
describe("docsPreviewInProd", () => {
  const mk = (top: object, env: object) =>
    JSON.stringify({ name: "x", ...top, env });
  it("is true when the prod block or the top level names it, in vars or anywhere else", () => {
    expect(
      docsPreviewInProd(mk({}, { prod: { vars: { DOCS_PREVIEW: "1" } } })),
    ).toBe(true);
    expect(
      docsPreviewInProd(mk({ vars: { DOCS_PREVIEW: "1" } }, { prod: {} })),
    ).toBe(true);
    expect(
      docsPreviewInProd(mk({}, { prod: { vars: { A: "DOCS_PREVIEW" } } })),
    ).toBe(true);
    expect(
      docsPreviewInProd(
        `{ // c\n "env": { "prod": { "vars": { "DOCS_PREVIEW": "0", }, }, }, }`,
      ),
    ).toBe(true);
  });
  it("is false for a staging-only mention or none, and a config with no prod block", () => {
    expect(
      docsPreviewInProd(mk({}, { staging: { vars: { DOCS_PREVIEW: "1" } } })),
    ).toBe(false);
    expect(docsPreviewInProd(mk({ vars: { A: "1" } }, { prod: {} }))).toBe(
      false,
    );
    expect(docsPreviewInProd(JSON.stringify({ name: "x" }))).toBe(false);
  });
  it("refuses a config it cannot parse", () => {
    expect(() => docsPreviewInProd("{ not json")).toThrow();
  });
  it("no committed platform Worker config or prod constants file mentions it for prod", () => {
    for (const app of readdirSync(join(root, "apps")))
      for (const f of ["wrangler.jsonc", "wrangler.test.jsonc"]) {
        const p = join(root, "apps", app, f);
        if (existsSync(p))
          expect(docsPreviewInProd(readFileSync(p, "utf8")), p).toBe(false);
      }
    expect(
      readFileSync(join(root, ".github/hosted/prod.json"), "utf8"),
    ).not.toContain("DOCS_PREVIEW");
  });
});

describe("committedMigrationTag", () => {
  const withMigrations = (m: unknown) =>
    JSON.stringify({
      env: {
        staging: { migrations: m },
        prod: {},
      },
    });
  it("is the last migration's tag, null when the block has none", () => {
    const src = withMigrations([
      { tag: "v1", new_sqlite_classes: ["A"] },
      { tag: "v2", renamed_classes: [] },
    ]);
    expect(committedMigrationTag(src, "staging")).toBe("v2");
    expect(committedMigrationTag(src, "prod")).toBeNull();
    expect(committedMigrationTag(withMigrations([]), "staging")).toBeNull();
  });
  it("the real configs: only the provisioner has a Durable Object migration, v1 in both envs", () => {
    const apps = [
      "auth-broker",
      "directory-broker",
      "billing",
      "inventory",
      "provisioner",
      "provisioning",
      "dispatch",
      "scheduler",
    ];
    for (const app of apps)
      for (const env of ["staging", "prod"] as const)
        expect(committedMigrationTag(cfg(app), env), `${app} ${env}`).toBe(
          app === "provisioner" ? "v1" : null,
        );
  });
  it("inherits top-level migrations when env.<env>.migrations is omitted, and lets env.<env>.migrations override it", () => {
    const src = JSON.stringify({
      migrations: [
        { tag: "v1", new_sqlite_classes: ["A"] },
        { tag: "v2", new_sqlite_classes: ["B"] },
      ],
      env: {
        prod: {},
        staging: { migrations: [{ tag: "v3", new_sqlite_classes: ["C"] }] },
      },
    });
    expect(committedMigrationTag(src, "prod")).toBe("v2");
    expect(committedMigrationTag(src, "staging")).toBe("v3");
    const overriddenEmpty = JSON.stringify({
      migrations: [{ tag: "v1", new_sqlite_classes: ["A"] }],
      env: {
        staging: { migrations: [] },
        prod: {},
      },
    });
    expect(committedMigrationTag(overriddenEmpty, "staging")).toBeNull();
    expect(committedMigrationTag(overriddenEmpty, "prod")).toBe("v1");
  });
  it("refuses an ambiguous migration history even when the last tag is valid", () => {
    for (const tag of ["", "v2"])
      expect(() =>
        committedMigrationTag(
          withMigrations([{ tag }, { tag: "v2" }]),
          "staging",
        ),
      ).toThrow(/tag/);
  });
  it("refuses a migration with no tag", () => {
    expect(() =>
      committedMigrationTag(
        withMigrations([{ new_classes: ["A"] }]),
        "staging",
      ),
    ).toThrow(/tag/);
  });
});

describe("stripJsonc parity with @oa/bundle", () => {
  it("matches @oa/bundle's stripJsonc across tricky JSONC fixtures and committed configs", () => {
    const fixtures = [
      '{"a":"https://example.com/x//y","b":"/* not a comment */"}',
      '{"esc":"quote \\" // still string","bs":"path\\\\", // eol\n "c": 1,}',
      '{\r\n  // crlf line comment\r\n  "a": [1, 2, /* c */ ],\r\n}',
      '{"a":1 // bare cr comment\r"b":2}',
      '{"a":/* block comment preserves space */1,"b":2/*unterminated',
      '{"a":1, // trailing comma before comment\n /* block */ }',
      '{"a":[1,2,]}\n// eof comment without newline',
      cfg("provisioning"),
      cfg("provisioner"),
      cfg("dispatch"),
    ];
    for (const src of fixtures) {
      expect(stripJsonc(src), src.slice(0, 60)).toBe(bundleStripJsonc(src));
    }
  });
});
