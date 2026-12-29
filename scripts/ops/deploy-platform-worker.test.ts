import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { root, sandbox, write } from "../ci/stubs.ts";
import { alertPinProblems, stripJsonc } from "./wrangler-env.ts";

// The platform Worker deploy wrapper: an allowlisted app and one env, always from the app's dir,
// this env's placeholders filled into a copy that is removed on exit, and
// exactly `pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env <env>`.
const SCRIPT = join(root, "scripts/ops/deploy-platform-worker.sh");
const APP = join(root, "apps/auth-broker");
const REG = "0123456789abcdef0123456789abcdef";
const CLIENT = "123456-abcdef.apps.googleusercontent.com";

// pnpm stub: records its cwd and whether the copy exists, and snapshots it.
const pnpm = `pwd >> "$STUB_LOG"; test -f wrangler.deploy.jsonc && echo copy-present >> "$STUB_LOG"; cp wrangler.deploy.jsonc "$SNAP" 2>/dev/null || true`;

// Every env var the wrapper reads (plus GITHUB_* from the runner) is blanked so
// host or CI environment variables never leak into a test case.
const WRAPPER_ENV_VARS = [
  "WRANGLER_MODE",
  "SHARED_RUNTIME_STAGE",
  "DEPLOY_TAG",
  "ALLOW_SIGNUPS",
  "ALLOW_INVITE",
  "WRANGLER_RETRY_SLEEP",
  "VERSION_ID",
  "RELEASE_NONCE",
  "VERSION_OUT",
  "SECRETS_FILE",
  "MIGRATION_LOCK",
  "BROKER_REGISTRY_ID",
  "GOOGLE_CLIENT_ID_PROD",
  "DIRECTORY_REGISTRY_ID",
  "GOOGLE_DIRECTORY_CLIENT_ID_PROD",
  "BILLING_DB_ID",
  "GATEWAY_DB_ID",
  "STRIPE_PRICE_TEAM",
  "STRIPE_PRICE_BUSINESS",
  "STRIPE_PRICE_SOLO_MONTHLY",
  "STRIPE_PRICE_SOLO_YEARLY",
  "STRIPE_PRICE_SOLO_MONTHLY_LEGACY",
  "STRIPE_PRICE_SOLO_YEARLY_LEGACY",
  "STRIPE_PRICE_TEAM_YEARLY",
  "STRIPE_PRICE_BUSINESS_YEARLY",
  "STRIPE_PRICE_AI_TOPUP_5",
  "STRIPE_PRICE_AI_TOPUP_20",
  "STRIPE_PRICE_AI_TOPUP_10",
  "STRIPE_PRICE_AI_TOPUP_24",
  "STRIPE_PORTAL_CONFIG",
  "HOSTS_KV_ID",
  "PLATFORM_DB_ID",
  "EMAIL_ZONE_TAGS",
  "EMAIL_DAILY_LIMIT",
  "ALERT_TO",
  "ALERT_FROM",
  "SIGNUP_DAILY_CAP",
  "SIGNUPS_ENABLED",
  "WELCOME_FROM",
  "CLOUDFLARE_ACCOUNT_ID",
  "SECRETS_STORE_ID",
  "PROVISIONING_OAUTH_KV_ID",
  "CUSTOM_DOMAINS_DEPLOY",
];
const HERMETIC: Record<string, string> = Object.fromEntries([
  ...Object.keys(process.env)
    .filter((k) => k.startsWith("GITHUB_"))
    .map((k) => [k, ""]),
  ...WRAPPER_ENV_VARS.map((k) => [k, ""]),
]);

const tempDirs: string[] = [];
const trackTemp = (dir: string) => {
  tempDirs.push(dir);
  return dir;
};
const makeTemp = (prefix: string) =>
  trackTemp(mkdtempSync(join(tmpdir(), prefix)));

// Each call runs the wrapper from its own temp mirror containing only the
// static files the wrapper reads (never recursive over apps/<app>, so transient
// files written by concurrent tests in the shared tree cannot cause ENOENT).
const mirror = (app: string | undefined) => {
  const t = makeTemp("oa-deploy-mirror-");
  for (const f of [
    "deploy-platform-worker.sh",
    "wrangler-env.ts",
    "check-migration-lock.mjs",
  ])
    cpSync(join(root, "scripts/ops", f), join(t, "scripts/ops", f));
  const prodJson = join(root, ".github/hosted/prod.json");
  if (existsSync(prodJson))
    cpSync(prodJson, join(t, ".github/hosted/prod.json"));
  if (app && /^[a-z-]+$/.test(app)) {
    const srcApp = join(root, "apps", app);
    const wrangler = join(srcApp, "wrangler.jsonc");
    if (existsSync(wrangler)) {
      mkdirSync(join(t, "apps", app), { recursive: true });
      cpSync(wrangler, join(t, "apps", app, "wrangler.jsonc"));
      if (app === "billing" || app === "mcp-gateway") {
        const lock = join(srcApp, "migration-lock.json");
        if (existsSync(lock))
          cpSync(lock, join(t, "apps", app, "migration-lock.json"));
        const migDir = join(srcApp, "migrations");
        if (existsSync(migDir)) {
          mkdirSync(join(t, "apps", app, "migrations"), { recursive: true });
          for (const f of readdirSync(migDir)) {
            if (f.endsWith(".sql"))
              cpSync(join(migDir, f), join(t, "apps", app, "migrations", f));
          }
        }
      }
    }
  }
  return t;
};
const run = (
  args: string[],
  env: Record<string, string> = {},
  script = SCRIPT,
) => {
  const sb = sandbox({ pnpm });
  trackTemp(sb.dir);
  const snap = join(sb.dir, "snap.jsonc");
  const mir = script === SCRIPT ? mirror(args[0]) : undefined;
  const targetScript = mir
    ? join(mir, "scripts/ops/deploy-platform-worker.sh")
    : script;
  const r = sb.run(["bash", targetScript, ...args], {
    cwd: sb.dir,
    env: { ...HERMETIC, SNAP: snap, ...env },
  });
  // Report the app's dir as the repo's, as the cases expect.
  const log = sb.log().map((l) => (mir ? l.split(mir).join(root) : l));
  const treeRoot = mir ?? join(dirname(script), "../..");
  const appDir =
    args[0] && /^[a-z-]+$/.test(args[0])
      ? join(treeRoot, "apps", args[0])
      : undefined;
  return { ...r, log, snap, appDir };
};

// The scheduler's alert wiring as placeholders the deploy fills (design
// v7 2.4, 4.8): Backend's #915 config (the vars and ALERT_EMAIL's pinned
// destination), and the repo's own once #915 lands (alertPinProblems).
const REAL = readFileSync(join(root, "apps/scheduler/wrangler.jsonc"), "utf8");
const pinned = (src: string) =>
  alertPinProblems(src, "staging").length === 0 &&
  alertPinProblems(src, "prod").length === 0;
const F915 = readFileSync(
  join(root, "scripts/ops/testdata/scheduler-915.wrangler.jsonc"),
  "utf8",
);
const PINNED = pinned(REAL) ? REAL : F915;

const outputOf = (r: { out: string; err: string }, ctx?: string) =>
  `${ctx ? `${ctx}\n` : ""}stdout:\n${r.out}\nstderr:\n${r.err}`;

const expectCode = (
  r: { code: number | null; out: string; err: string },
  n: number,
  ctx?: string,
) => expect(r.code, outputOf(r, ctx)).toBe(n);

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("deploy-platform-worker.sh", () => {
  it("staging: deploys from apps/auth-broker with exact argv, then removes the copy", () => {
    const r = run(["auth-broker", "staging"], { BROKER_REGISTRY_ID: REG });
    expectCode(r, 0);
    expect(r.log).toEqual([
      "pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env staging",
      APP,
      "copy-present",
    ]);
    const snap = readFileSync(r.snap, "utf8");
    expect(snap).toContain(`"id": "${REG}"`);
    expect(snap).not.toContain("{{BROKER_REGISTRY_ID_STAGING}}");
    expect(r.out + r.err).not.toContain(REG);
    expect(existsSync(join(r.appDir as string, "wrangler.deploy.jsonc"))).toBe(
      false,
    );
  });

  it("prod: fills the registry id and the prod client id", () => {
    const r = run(["auth-broker", "prod"], {
      BROKER_REGISTRY_ID: REG,
      GOOGLE_CLIENT_ID_PROD: CLIENT,
    });
    expectCode(r, 0);
    expect(r.log[0]).toBe(
      "pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env prod",
    );
    const snap = readFileSync(r.snap, "utf8");
    expect(snap).toContain(CLIENT);
    expect(snap).not.toMatch(/\{\{[A-Z0-9_]*_PROD\}\}/);
  });

  it("tags the version with DEPLOY_TAG (the workers/tag annotation, #1040)", () => {
    const r = run(["auth-broker", "staging"], {
      BROKER_REGISTRY_ID: REG,
      DEPLOY_TAG: "v0.90.3",
    });
    expectCode(r, 0);
    expect(r.log[0]).toBe(
      "pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env staging --tag v0.90.3",
    );
    const ci = run(["auth-broker", "prod"], {
      BROKER_REGISTRY_ID: REG,
      GOOGLE_CLIENT_ID_PROD: CLIENT,
      GITHUB_ACTIONS: "true",
      DEPLOY_TAG: "v1.2.3",
    });
    expectCode(ci, 0);
    expect(ci.log[0]).toBe(
      "pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env prod --tag v1.2.3",
    );
  });

  it("in CI, refuses without a stable DEPLOY_TAG, before deploying; outside CI a bad one is refused too", () => {
    for (const DEPLOY_TAG of [
      "",
      "0.90.3",
      "v0.90.3-rc.1",
      "main",
      "v0.90.3 --name x",
    ]) {
      const r = run(["auth-broker", "staging"], {
        BROKER_REGISTRY_ID: REG,
        GITHUB_ACTIONS: "true",
        DEPLOY_TAG,
      });
      expectCode(r, 2, DEPLOY_TAG);
      expect(r.err).toContain("DEPLOY_TAG must be a stable vX.Y.Z");
      expect(r.log).toEqual([]);
    }
    const bad = run(["auth-broker", "staging"], {
      BROKER_REGISTRY_ID: REG,
      DEPLOY_TAG: "latest",
    });
    expectCode(bad, 2);
    expect(bad.log).toEqual([]);
  });

  it("refuses a bad env, no env and extra args without deploying", () => {
    for (const args of [
      ["auth-broker", "dev"],
      ["auth-broker"],
      [],
      ["auth-broker", "staging", "x"],
      ["auth-broker", "staging", "--name"],
      ["staging"],
    ]) {
      const r = run(args, { BROKER_REGISTRY_ID: REG });
      expectCode(r, 2);
      expect(r.log).toEqual([]);
    }
  });

  it("refuses an app that isn't in the allowlist", () => {
    for (const a of ["landing", "../auth-broker", "apps/auth-broker", ""]) {
      const r = run([a, "staging"], { BROKER_REGISTRY_ID: REG });
      expectCode(r, 2);
      expect(r.log).toEqual([]);
    }
  });

  it("refuses a missing or malformed registry id", () => {
    for (const id of ["", "abc", `${REG}/x`, "../../etc"]) {
      const r = run(["auth-broker", "staging"], { BROKER_REGISTRY_ID: id });
      expectCode(r, 1);
      expect(r.log).toEqual([]);
    }
  });

  it("prod refuses while the client id placeholder is unfilled", () => {
    const r = run(["auth-broker", "prod"], { BROKER_REGISTRY_ID: REG });
    expectCode(r, 1);
    expect(r.log).toEqual([]);
    expect(r.err).toContain("{{GOOGLE_CLIENT_ID_PROD}}");
    expect(r.err).not.toContain(REG);
  });

  it("prod refuses a client id that isn't a Google client id", () => {
    const r = run(["auth-broker", "prod"], {
      BROKER_REGISTRY_ID: REG,
      GOOGLE_CLIENT_ID_PROD: "x/y&z",
    });
    expectCode(r, 1);
    expect(r.log).toEqual([]);
  });

  // open-artifacts#2641: DOCS_PREVIEW opens doc creation on an install and is
  // staging only. A prod deploy refuses a config that mentions it, before
  // anything is filled or deployed.
  describe("DOCS_PREVIEW is staging only", () => {
    const AB = readFileSync(join(APP, "wrangler.jsonc"), "utf8");
    const prodEnv = { BROKER_REGISTRY_ID: REG, GOOGLE_CLIENT_ID_PROD: CLIENT };
    const tree = (config: string, hosted?: string) => {
      const t = makeTemp("oa-deploy-tree-");
      for (const f of ["deploy-platform-worker.sh", "wrangler-env.ts"])
        write(
          join(t, "scripts/ops", f),
          readFileSync(join(root, "scripts/ops", f), "utf8"),
        );
      write(join(t, "apps/auth-broker/wrangler.jsonc"), config);
      if (hosted !== undefined)
        write(join(t, ".github/hosted/prod.json"), hosted);
      return join(t, "scripts/ops/deploy-platform-worker.sh");
    };
    const withVar = (block: "prod" | "staging" | "top") => {
      const c = JSON.parse(stripJsonc(AB));
      if (block === "top") c.vars = { ...c.vars, DOCS_PREVIEW: "1" };
      else c.env[block].vars = { ...c.env[block].vars, DOCS_PREVIEW: "1" };
      return JSON.stringify(c, null, 2);
    };
    const refused = (r: {
      code: number | null;
      out: string;
      err: string;
      log: string[];
    }) => {
      expectCode(r, 1);
      expect(r.log).toEqual([]);
      expect(r.err).toContain("DOCS_PREVIEW");
      expect(r.err).toContain("staging only");
    };
    it("the repo's own config deploys to prod", () => {
      expectCode(run(["auth-broker", "prod"], prodEnv), 0);
    });
    it("prod refuses a config whose prod block or top level sets it", () => {
      refused(run(["auth-broker", "prod"], prodEnv, tree(withVar("prod"))));
      refused(run(["auth-broker", "prod"], prodEnv, tree(withVar("top"))));
    });
    it("prod refuses a prod constants file that mentions it", () => {
      refused(
        run(
          ["auth-broker", "prod"],
          prodEnv,
          tree(AB, '{ "docs_preview": 1, "DOCS_PREVIEW": "1" }'),
        ),
      );
    });
    it("prod refuses a config it cannot parse", () => {
      expectCode(run(["auth-broker", "prod"], prodEnv, tree("{ not json")), 1);
    });
    it("a staging block that sets it deploys to staging, and does not stop prod", () => {
      const script = tree(withVar("staging"), '{ "app_zone": "x" }');
      expectCode(
        run(["auth-broker", "staging"], { BROKER_REGISTRY_ID: REG }, script),
        0,
      );
      expectCode(run(["auth-broker", "prod"], prodEnv, script), 0);
    });
  });

  describe("dispatch and scheduler", () => {
    const UUID = "6ca9103e-507e-4541-b3bb-2485e699512b";
    const SCHED = {
      PLATFORM_DB_ID: UUID,
      EMAIL_ZONE_TAGS: `${REG},${REG}`,
      EMAIL_DAILY_LIMIT: "1000",
      ALERT_TO: "ops@example.com",
      ALERT_FROM: "alerts@open-artifacts.app",
      SIGNUP_DAILY_CAP: "20",
      SIGNUPS_ENABLED: "false",
    };
    const schedTree = (config: string) => {
      const t = makeTemp("oa-deploy-tree-");
      for (const f of ["deploy-platform-worker.sh", "wrangler-env.ts"])
        write(
          join(t, "scripts/ops", f),
          readFileSync(join(root, "scripts/ops", f), "utf8"),
        );
      write(join(t, "apps/scheduler/wrangler.jsonc"), config);
      return join(t, "scripts/ops/deploy-platform-worker.sh");
    };

    it("the pinned fixture pins both envs (and is the repo's config once W7's pins land)", () => {
      expect(pinned(PINNED)).toBe(true);
    });

    it("#915's fixture pins both envs, and the real config is either pinned or holds none of the alert placeholders", () => {
      expect(pinned(F915)).toBe(true);
      expect(pinned(REAL) || !REAL.includes("{{ALERT_")).toBe(true);
    });

    it("scheduler: the repo's config deploys either way (before #915 the alert fills are no-ops; after, every one lands)", () => {
      for (const env of ["staging", "prod"]) {
        const r = run(["scheduler", env], {
          ...SCHED,
          ...(env === "staging" ? { SIGNUPS_ENABLED: "test-users" } : {}),
        });
        expect(r.err, env).toBe("");
        expectCode(r, 0, env);
        const snap = readFileSync(r.snap, "utf8");
        expect(snap).not.toMatch(
          new RegExp(`\\{\\{[A-Z0-9_]*_${env.toUpperCase()}\\}\\}`),
        );
        if (pinned(REAL))
          expect(snap).toContain('"destination_address": "ops@example.com"');
        else {
          expect(snap).not.toContain("ops@example.com");
          expect(snap).not.toContain(`"ALERT_TO":`);
        }
        expect(r.out + r.err).not.toContain("ops@example.com");
      }
    });

    it("scheduler: before #915 the alert values are still checked", () => {
      const BARE = F915.replace(
        /\n\s*"(ALERT_TO|ALERT_FROM|SIGNUP_DAILY_CAP|SIGNUPS_ENABLED)": "\{\{[A-Z_]+\}\}",/g,
        "",
      ).replace(
        /\{ "name": "ALERT_EMAIL", "destination_address": "\{\{ALERT_TO_[A-Z]+\}\}" \}/g,
        '{ "name": "ALERT_EMAIL" }',
      );
      expect(BARE).not.toContain("{{ALERT_");
      expectCode(run(["scheduler", "prod"], SCHED, schedTree(BARE)), 0);
      for (const bad of [
        { ALERT_TO: "" },
        { ALERT_FROM: "x" },
        { SIGNUP_DAILY_CAP: "0" },
        { SIGNUPS_ENABLED: "true" },
      ]) {
        const r = run(
          ["scheduler", "prod"],
          { ...SCHED, ...bad },
          schedTree(BARE),
        );
        expectCode(r, 1, JSON.stringify(bad));
        expect(r.log).toEqual([]);
      }
    });

    it("scheduler: any leftover placeholder, of this env or none, fails closed", () => {
      for (const extra of [
        "{{ALERT_TO}}",
        "{{ALERT_TO_DEV}}",
        "{{NEW_THING_PROD}}",
      ]) {
        const config = PINNED.replace(
          '"OA_ENV": "prod",',
          `"OA_ENV": "prod", "X": "${extra}",`,
        );
        expect(config).not.toBe(PINNED);
        const r = run(["scheduler", "prod"], SCHED, schedTree(config));
        expectCode(r, 1, extra);
        expect(r.log, extra).toEqual([]);
        expect(r.err, extra).toContain("a placeholder is still unfilled");
      }
    });

    it("scheduler: refuses a config missing any alert pin, before wrangler", () => {
      for (const [what, config] of [
        [
          "ALERT_TO var",
          PINNED.replace('"ALERT_TO": "{{ALERT_TO_PROD}}",', ""),
        ],
        [
          "ALERT_FROM var",
          PINNED.replace('"ALERT_FROM": "{{ALERT_FROM_PROD}}",', ""),
        ],
        [
          "SIGNUP_DAILY_CAP var",
          PINNED.replace(
            '"SIGNUP_DAILY_CAP": "{{SIGNUP_DAILY_CAP_PROD}}",',
            "",
          ),
        ],
        [
          "SIGNUPS_ENABLED var",
          PINNED.replace('"SIGNUPS_ENABLED": "{{SIGNUPS_ENABLED_PROD}}",', ""),
        ],
        [
          "the destination",
          PINNED.replace(
            '"name": "ALERT_EMAIL", "destination_address": "{{ALERT_TO_PROD}}"',
            '"name": "ALERT_EMAIL"',
          ),
        ],
        [
          "a hard-coded destination",
          PINNED.replace(
            '"destination_address": "{{ALERT_TO_PROD}}"',
            '"destination_address": "else@example.com"',
          ),
        ],
        [
          "the pin only in a comment",
          PINNED.replace(
            '"name": "ALERT_EMAIL", "destination_address": "{{ALERT_TO_PROD}}"',
            '"name": "ALERT_EMAIL" /* "destination_address": "{{ALERT_TO_PROD}}" */',
          ),
        ],
      ] as const) {
        expect(config, what).not.toBe(PINNED);
        const r = run(["scheduler", "prod"], SCHED, schedTree(config));
        expectCode(r, 1, what);
        expect(r.log, what).toEqual([]);
        expect(r.err, what).toContain("doesn't pin the prod alerts");
      }
    });

    it("dispatch: deploys from apps/dispatch with its HOSTS id, for either env", () => {
      for (const env of ["staging", "prod"]) {
        const r = run(["dispatch", env], { HOSTS_KV_ID: REG });
        expectCode(r, 0, env);
        expect(r.log).toEqual([
          `pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env ${env}`,
          join(root, "apps/dispatch"),
          "copy-present",
        ]);
        expect(readFileSync(r.snap, "utf8")).not.toContain(
          `{{HOSTS_KV_ID_${env.toUpperCase()}}}`,
        );
        expect(
          existsSync(join(r.appDir as string, "wrangler.deploy.jsonc")),
        ).toBe(false);
      }
    });

    it("scheduler: fills the D1 id, the zone tags and the daily limit", () => {
      const r = run(["scheduler", "prod"], SCHED, schedTree(PINNED));
      expectCode(r, 0);
      const snap = readFileSync(r.snap, "utf8");
      expect(snap).toContain(`"database_id": "${UUID}"`);
      expect(snap).toContain(`"EMAIL_QUOTA_ZONES": "${REG},${REG}"`);
      expect(snap).toContain(`"EMAIL_DAILY_LIMIT": "1000"`);
      expect(snap).not.toMatch(/\{\{[A-Z0-9_]*_PROD\}\}/);
      expect(
        existsSync(join(r.appDir as string, "wrangler.deploy.jsonc")),
      ).toBe(false);
    });

    it("scheduler: fills ALERT_TO (the vars and the destination), ALERT_FROM and the signup vars, per env", () => {
      for (const env of ["staging", "prod"]) {
        const r = run(
          ["scheduler", env],
          {
            ...SCHED,
            ...(env === "staging" ? { SIGNUPS_ENABLED: "test-users" } : {}),
          },
          schedTree(PINNED),
        );
        expect(r.err, env).toBe("");
        expectCode(r, 0, env);
        const snap = readFileSync(r.snap, "utf8");
        expect(snap).toContain('"ALERT_TO": "ops@example.com"');
        expect(snap).toContain('"destination_address": "ops@example.com"');
        expect(snap).toContain('"ALERT_FROM": "alerts@open-artifacts.app"');
        expect(snap).toContain('"SIGNUP_DAILY_CAP": "20"');
        expect(snap).toContain(
          `"SIGNUPS_ENABLED": "${env === "staging" ? "test-users" : "false"}"`,
        );
        expect(snap).not.toMatch(
          new RegExp(`\\{\\{[A-Z0-9_]*_${env.toUpperCase()}\\}\\}`),
        );
        expect(r.out + r.err).not.toContain("ops@example.com");
      }
    });

    it("refuses malformed or missing values without deploying", () => {
      for (const [app, env] of [
        ["dispatch", { HOSTS_KV_ID: "" }],
        ["dispatch", { HOSTS_KV_ID: `${REG}/x` }],
        ["scheduler", { ...SCHED, PLATFORM_DB_ID: "not-a-uuid" }],
        ["scheduler", { ...SCHED, EMAIL_ZONE_TAGS: "" }],
        [
          "scheduler",
          { ...SCHED, EMAIL_ZONE_TAGS: Array(11).fill(REG).join(",") },
        ],
        ["scheduler", { ...SCHED, EMAIL_DAILY_LIMIT: "0" }],
        ["scheduler", { ...SCHED, EMAIL_DAILY_LIMIT: "1e9" }],
        ["scheduler", { ...SCHED, EMAIL_DAILY_LIMIT: "1234567890" }],
        ["scheduler", { ...SCHED, ALERT_TO: "" }],
        ["scheduler", { ...SCHED, ALERT_TO: "A <a@b.com>" }],
        ["scheduler", { ...SCHED, ALERT_TO: "a@b.com,c@d.com" }],
        ["scheduler", { ...SCHED, ALERT_FROM: "" }],
        ["scheduler", { ...SCHED, SIGNUP_DAILY_CAP: "0" }],
        ["scheduler", { ...SCHED, SIGNUPS_ENABLED: "test-users" }],
        ["scheduler", { ...SCHED, SIGNUPS_ENABLED: "" }],
      ] as const) {
        const r = run(
          [app, "prod"],
          env,
          app === "scheduler" ? schedTree(PINNED) : SCRIPT,
        );
        expectCode(r, 1, `${app} ${JSON.stringify(env)}`);
        expect(r.log).toEqual([]);
      }
    });
  });

  describe("directory-broker", () => {
    const DIR = join(root, "apps/directory-broker");
    const DCLIENT = "654321-fedcba.apps.googleusercontent.com";

    it("staging: deploys from apps/directory-broker with exact argv and fills its registry id", () => {
      const r = run(["directory-broker", "staging"], {
        DIRECTORY_REGISTRY_ID: REG,
      });
      expectCode(r, 0);
      expect(r.log).toEqual([
        "pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env staging",
        DIR,
        "copy-present",
      ]);
      const snap = readFileSync(r.snap, "utf8");
      expect(snap).toContain(`"id": "${REG}"`);
      expect(snap).not.toContain("{{DIRECTORY_REGISTRY_ID_STAGING}}");
      expect(
        existsSync(join(r.appDir as string, "wrangler.deploy.jsonc")),
      ).toBe(false);
    });

    it("prod: fills the registry id and the Directory client id", () => {
      const r = run(["directory-broker", "prod"], {
        DIRECTORY_REGISTRY_ID: REG,
        GOOGLE_DIRECTORY_CLIENT_ID_PROD: DCLIENT,
      });
      expectCode(r, 0);
      const snap = readFileSync(r.snap, "utf8");
      expect(snap).toContain(DCLIENT);
      expect(snap).not.toMatch(/\{\{[A-Z0-9_]*_PROD\}\}/);
    });

    it("refuses a missing registry id, the auth broker's variable and an unfilled prod client", () => {
      for (const [args, env] of [
        [["directory-broker", "staging"], {}],
        [["directory-broker", "staging"], { BROKER_REGISTRY_ID: REG }],
        [["directory-broker", "prod"], { DIRECTORY_REGISTRY_ID: REG }],
        [
          ["directory-broker", "prod"],
          {
            DIRECTORY_REGISTRY_ID: REG,
            GOOGLE_DIRECTORY_CLIENT_ID_PROD: "x/y&z",
          },
        ],
      ] as [string[], Record<string, string>][]) {
        const r = run(args, env);
        expectCode(r, 1);
        expect(r.log).toEqual([]);
      }
    });
  });

  describe("provisioner", () => {
    const DIR = join(root, "apps/provisioner");
    const DB = "0123abcd-4567-89ef-0123-456789abcdef";
    const ACCT = "a".repeat(32);
    const OK = {
      SIGNUP_DAILY_CAP: "20",
      WELCOME_FROM: "welcome@mail.open-artifacts.app",
      CLOUDFLARE_ACCOUNT_ID: ACCT,
      SECRETS_STORE_ID: "c".repeat(32),
      PLATFORM_DB_ID: DB,
      SIGNUPS_ENABLED: "false",
    };
    /** A copy of the repo's wrapper beside an app config of our own. */
    const tree = (config: string, app = "provisioner") => {
      const t = makeTemp("oa-deploy-tree-");
      for (const f of ["deploy-platform-worker.sh", "wrangler-env.ts"])
        write(
          join(t, "scripts/ops", f),
          readFileSync(join(root, "scripts/ops", f), "utf8"),
        );
      write(join(t, `apps/${app}/wrangler.jsonc`), config);
      return join(t, "scripts/ops/deploy-platform-worker.sh");
    };
    const CONFIG = readFileSync(join(DIR, "wrangler.jsonc"), "utf8");

    for (const env of ["staging", "prod"] as const)
      it(`${env}: the wrapper fills and verifies provisioner placeholders`, () => {
        const r = run(["provisioner", env], OK);
        expectCode(r, 0, env);
        expect(r.log).toEqual([
          `pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env ${env}`,
          DIR,
          "copy-present",
        ]);
        const snap = readFileSync(r.snap, "utf8");
        const up = env.toUpperCase();
        expect(snap).toContain('"SIGNUP_DAILY_CAP": "20"');
        expect(snap).toContain(`"WELCOME_FROM": "${OK.WELCOME_FROM}"`);
        expect(snap).toContain(`"ACCOUNT_ID": "${ACCT}"`);
        expect(snap).toContain(`"store_id": "${OK.SECRETS_STORE_ID}"`);
        expect(snap).toContain(`"database_id": "${DB}"`);
        expect(snap).toContain('"SIGNUPS_ENABLED": "false"');
        // The release is a job argument (design v7 2.4), never a var.
        expect(snap).not.toContain("RELEASE_VERSION");
        // Unbootstrapped platforms keep the REST path.
        expect(JSON.parse(stripJsonc(snap)).env[env]).not.toHaveProperty(
          "kv_namespaces",
        );
        expect(snap).not.toMatch(new RegExp(`\\{\\{[A-Z0-9_]*_${up}\\}\\}`));
        // Only this env's placeholders are filled.
        const other = env === "staging" ? "PROD" : "STAGING";
        expect(snap).toContain(`{{SIGNUP_DAILY_CAP_${other}}}`);
        expect(snap).toContain(`{{SECRETS_STORE_ID_${other}}}`);
        expect(r.out + r.err).not.toContain(OK.WELCOME_FROM);
        expect(r.out + r.err).not.toContain(OK.SECRETS_STORE_ID);
        expect(
          existsSync(join(r.appDir as string, "wrangler.deploy.jsonc")),
        ).toBe(false);
      });

    it.each(["staging", "prod"])(
      "binds exactly the %s platform namespaces after the App bootstrap",
      (env) => {
        const values = {
          ...OK,
          SHARED_RUNTIME_STAGE: "1",
          HOSTS_KV_ID: "1".repeat(32),
          BROKER_REGISTRY_ID: "2".repeat(32),
          DIRECTORY_REGISTRY_ID: "3".repeat(32),
        };
        const r = run(["provisioner", env], values);
        expectCode(r, 0);
        const e = JSON.parse(stripJsonc(readFileSync(r.snap, "utf8"))).env;
        expect(e[env].kv_namespaces).toEqual([
          { binding: "HOSTS", id: values.HOSTS_KV_ID },
          { binding: "BROKER_REGISTRY", id: values.BROKER_REGISTRY_ID },
          { binding: "DIRECTORY_REGISTRY", id: values.DIRECTORY_REGISTRY_ID },
        ]);
        expectCode(
          run(["provisioner", env], { ...values, HOSTS_KV_ID: "" }),
          1,
        );
      },
    );

    it("SIGNUPS_ENABLED true needs ALLOW_SIGNUPS=1", () => {
      for (const env of ["staging", "prod"] as const) {
        const r = run(["provisioner", env], { ...OK, SIGNUPS_ENABLED: "true" });
        expectCode(r, 1, env);
        expect(r.log).toEqual([]);
        const ok = run(["provisioner", env], {
          ...OK,
          SIGNUPS_ENABLED: "true",
          ALLOW_SIGNUPS: "1",
        });
        expectCode(ok, 0, env);
        expect(readFileSync(ok.snap, "utf8")).toContain(
          '"SIGNUPS_ENABLED": "true"',
        );
      }
      const other = run(["provisioner", "prod"], {
        ...OK,
        SIGNUPS_ENABLED: "true",
        ALLOW_SIGNUPS: "yes",
      });
      expectCode(other, 1);
    });

    it("SIGNUPS_ENABLED test-users is staging only", () => {
      const s = run(["provisioner", "staging"], {
        ...OK,
        SIGNUPS_ENABLED: "test-users",
      });
      expectCode(s, 0);
      expect(readFileSync(s.snap, "utf8")).toContain(
        '"SIGNUPS_ENABLED": "test-users"',
      );
      const p = run(["provisioner", "prod"], {
        ...OK,
        SIGNUPS_ENABLED: "test-users",
      });
      expectCode(p, 1);
      expect(p.log).toEqual([]);
      expectCode(
        run(["provisioner", "prod"], { ...OK, SIGNUPS_ENABLED: "false" }),
        0,
      );
    });

    it("SIGNUPS_ENABLED invite (#2096) needs ALLOW_SIGNUPS=1, in both envs", () => {
      for (const env of ["staging", "prod"]) {
        const off = run(["provisioner", env], {
          ...OK,
          SIGNUPS_ENABLED: "invite",
        });
        expectCode(off, 1, env);
        expect(off.log).toEqual([]);
        const on = run(["provisioner", env], {
          ...OK,
          SIGNUPS_ENABLED: "invite",
          ALLOW_SIGNUPS: "1",
        });
        expectCode(on, 0, env);
        expect(readFileSync(on.snap, "utf8")).toContain(
          '"SIGNUPS_ENABLED": "invite"',
        );
      }
    });

    it("ALLOW_INVITE=1 (prod's allowance) admits invite and false, never true or test-users; staging is unchanged", () => {
      const inv = { ...OK, ALLOW_INVITE: "1" };
      const on = run(["provisioner", "prod"], {
        ...inv,
        SIGNUPS_ENABLED: "invite",
      });
      expectCode(on, 0);
      expect(readFileSync(on.snap, "utf8")).toContain(
        '"SIGNUPS_ENABLED": "invite"',
      );
      expectCode(
        run(["provisioner", "prod"], { ...inv, SIGNUPS_ENABLED: "false" }),
        0,
      );
      for (const v of ["true", "test-users"]) {
        const r = run(["provisioner", "prod"], { ...inv, SIGNUPS_ENABLED: v });
        expectCode(r, 1, v);
        expect(r.log).toEqual([]);
      }
      // Staging: invite needs one of the two; true still needs ALLOW_SIGNUPS=1.
      expectCode(
        run(["provisioner", "staging"], { ...inv, SIGNUPS_ENABLED: "true" }),
        1,
      );
      expectCode(
        run(["provisioner", "staging"], {
          ...inv,
          SIGNUPS_ENABLED: "test-users",
        }),
        0,
      );
      expectCode(
        run(["provisioner", "staging"], { ...OK, SIGNUPS_ENABLED: "invite" }),
        1,
      );
    });

    it("fills optional CUSTOM_DOMAINS_DEPLOY (empty by default, on/off when set) and refuses invalid values for provisioner", () => {
      for (const env of ["staging", "prod"] as const) {
        for (const [input, expected] of [
          [undefined, ""],
          ["", ""],
          ["off", "off"],
          ["on", "on"],
        ] as const) {
          const r = run(
            ["provisioner", env],
            input === undefined ? OK : { ...OK, CUSTOM_DOMAINS_DEPLOY: input },
          );
          expectCode(r, 0, `${env} ${String(input)}`);
          expect(readFileSync(r.snap, "utf8")).toContain(
            `"CUSTOM_DOMAINS_DEPLOY": "${expected}"`,
          );
        }
        for (const badVal of ["1", "true", "ON", "Off", "on;bad"]) {
          const r = run(["provisioner", env], {
            ...OK,
            CUSTOM_DOMAINS_DEPLOY: badVal,
          });
          expectCode(r, 1, `${env} ${badVal}`);
          expect(r.log).toEqual([]);
        }
      }
    });

    it("refuses an unfilled or invalid value", () => {
      const bad: Record<string, string[]> = {
        SIGNUP_DAILY_CAP: ["", "0", "10000", "020", "1e3", "-1", "20 "],
        WELCOME_FROM: ["", "welcome", "a@b", "a@b.com/x", "W <a@b.com>"],
        CLOUDFLARE_ACCOUNT_ID: ["", "abc", ACCT.toUpperCase(), `${ACCT}0`],
        SECRETS_STORE_ID: ["", DB, `${REG}/x`],
        PLATFORM_DB_ID: ["", REG, DB.toUpperCase()],
        SIGNUPS_ENABLED: [
          "",
          "1",
          "TRUE",
          "true ",
          "on",
          "false/x",
          "test-users ",
        ],
      };
      for (const [key, values] of Object.entries(bad)) {
        for (const v of [...values, `{{${key}_STAGING}}`]) {
          const r = run(["provisioner", "staging"], { ...OK, [key]: v });
          expectCode(r, 1, `${key}=${v}`);
          expect(r.log).toEqual([]);
        }
        const { [key as keyof typeof OK]: _, ...rest } = OK;
        const r = run(["provisioner", "staging"], { ...rest, [key]: "" });
        expectCode(r, 1, `${key} unset`);
        expect(r.log).toEqual([]);
      }
    });

    // main's wrapper deploys the tag's own config: a tag cut before the
    // approval email (#2096) has no WELCOME_FROM placeholder and needs no value.
    it("a tag before the approval email deploys without WELCOME_FROM; one that declares it still needs it", () => {
      const old = CONFIG.split("\n")
        .filter((l) => !l.includes("WELCOME_"))
        .join("\n");
      const { WELCOME_FROM: _, ...rest } = OK;
      for (const env of ["staging", "prod"]) {
        for (const w of [undefined, ""]) {
          const r = run(
            ["provisioner", env],
            w === undefined ? rest : { ...rest, WELCOME_FROM: w },
            tree(old),
          );
          expectCode(r, 0, `${env} ${w}`);
          expect(r.log[0]).toBe(
            `pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env ${env}`,
          );
          expect(readFileSync(r.snap, "utf8")).not.toContain("WELCOME_");
        }
        // A config with only the binding, or only the var, still requires a valid sender.
        for (const keep of ["WELCOME_FROM", "WELCOME_EMAIL"]) {
          const half = CONFIG.split("\n")
            .filter((l) => !l.includes("WELCOME_") || l.includes(keep))
            .join("\n");
          const r = run(["provisioner", env], rest, tree(half));
          expectCode(r, 1, `${env} only ${keep}`);
          expect(r.log).toEqual([]);
        }
        const cur = run(["provisioner", env], rest, tree(CONFIG));
        expectCode(cur, 1, env);
        expect(cur.log).toEqual([]);
      }
    });

    it("refuses a placeholder the fills don't cover", () => {
      const script = tree(
        CONFIG.replace(
          '"OA_ENV": "staging",',
          '"OA_ENV": "staging", "EXTRA": "{{EXTRA_STAGING}}",',
        ),
      );
      const r = run(["provisioner", "staging"], OK, script);
      expectCode(r, 1);
      expect(r.log).toEqual([]);
      expect(r.err).toContain("{{EXTRA_STAGING}}");
      expect(r.err).not.toContain(OK.SECRETS_STORE_ID);
    });

    it("a provisioner config binding another secret is refused", () => {
      for (const name of [
        "oa-s-billing-webhook-secret",
        "oa-p-provision-token",
        "oa-s-provision-token-2",
      ]) {
        const script = tree(
          CONFIG.replace(
            '"secret_name": "oa-s-provision-token"',
            `"secret_name": "oa-s-provision-token" }, { "binding": "X", "store_id": "{{SECRETS_STORE_ID_STAGING}}", "secret_name": "${name}"`,
          ),
        );
        const r = run(["provisioner", "staging"], OK, script);
        expectCode(r, 1, name);
        expect(r.log).toEqual([]);
        expect(r.err).toMatch(/secret/);
      }
      // The repo's own config passes the same check (both envs).
      for (const env of ["staging", "prod"])
        expectCode(run(["provisioner", env], OK, tree(CONFIG)), 0);
    });

    it("swapped tokens are refused: each env block binds its own env's token", () => {
      const swapped = tree(
        CONFIG.replace(
          '"secret_name": "oa-s-provision-token"',
          '"secret_name": "@S@"',
        )
          .replace(
            '"secret_name": "oa-p-provision-token"',
            '"secret_name": "oa-s-provision-token"',
          )
          .replace(
            '"secret_name": "@S@"',
            '"secret_name": "oa-p-provision-token"',
          ),
      );
      for (const env of ["staging", "prod"]) {
        const r = run(["provisioner", env], OK, swapped);
        expectCode(r, 1, env);
        expect(r.log).toEqual([]);
        expect(r.err).toMatch(/block must bind/);
      }
    });

    it("a config that names the provision token on any other target is refused", () => {
      const SCHED = PINNED;
      const script = tree(
        SCHED.replace(
          '"d1_databases"',
          '"secrets_store_secrets": [{ "binding": "T", "store_id": "x", "secret_name": "oa-s-provision-token" }], "d1_databases"',
        ),
        "scheduler",
      );
      const env = {
        PLATFORM_DB_ID: DB,
        EMAIL_ZONE_TAGS: REG,
        EMAIL_DAILY_LIMIT: "3000",
        ALERT_TO: "ops@example.com",
        ALERT_FROM: "alerts@open-artifacts-staging.app",
        SIGNUP_DAILY_CAP: "20",
        SIGNUPS_ENABLED: "test-users",
      };
      const r = run(["scheduler", "staging"], env, script);
      expectCode(r, 1);
      expect(r.log).toEqual([]);
      expect(r.err).toMatch(/provision token/);
      // The same tree without the binding deploys.
      expectCode(
        run(["scheduler", "staging"], env, tree(SCHED, "scheduler")),
        0,
      );
    });
  });

  describe("provisioning", () => {
    const DIR = join(root, "apps/provisioning");
    const DB = "0123abcd-4567-89ef-0123-456789abcdef";
    const KV = "d".repeat(32);
    const OK = {
      PLATFORM_DB_ID: DB,
      PROVISIONING_OAUTH_KV_ID: KV,
      // The install registry (#2520), read-only: staging declares it.
      BROKER_REGISTRY_ID: REG,
      GITHUB_REPOSITORY_ID: "1012345678",
      SIGNUP_DAILY_CAP: "20",
      SIGNUPS_ENABLED: "false",
      // The approval email's sender (#2096), the provisioner's value.
      WELCOME_FROM: "welcome@mail.open-artifacts.app",
      // Provisioning commits SHARED_ONLY="1" (#990), which requires the shared runtime.
      SHARED_RUNTIME_STAGE: "1",
    };
    /** A tree with this config and, unless `assets` is false, the admin build's index.html. */
    const tree = (config: string, assets = true) => {
      const t = makeTemp("oa-deploy-tree-");
      write(
        join(t, "scripts/ops/deploy-platform-worker.sh"),
        readFileSync(SCRIPT, "utf8"),
      );
      write(
        join(t, "scripts/ops/wrangler-env.ts"),
        readFileSync(join(root, "scripts/ops/wrangler-env.ts"), "utf8"),
      );
      write(join(t, "apps/provisioning/wrangler.jsonc"), config);
      if (assets)
        write(
          join(t, "apps/provisioning/dist-assets/index.html"),
          "<!doctype html>",
        );
      return join(t, "scripts/ops/deploy-platform-worker.sh");
    };
    const CONFIG = readFileSync(join(DIR, "wrangler.jsonc"), "utf8");
    const dirOf = (script: string) =>
      join(script, "../../../apps/provisioning");

    for (const env of ["staging", "prod"] as const)
      it(`${env}: fills the D1 id, the OAuth KV id and the repository id; none left`, () => {
        const script = tree(CONFIG);
        const r = run(["provisioning", env], OK, script);
        expect(r.err).toBe("");
        expectCode(r, 0, env);
        expect(r.log).toEqual([
          `pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env ${env}`,
          dirOf(script),
          "copy-present",
        ]);
        const snap = readFileSync(r.snap, "utf8");
        const up = env.toUpperCase();
        expect(snap).toContain(`"database_id": "${DB}"`);
        expect(snap).toContain(`"id": "${KV}"`);
        expect(snap).toContain('"SIGNUP_DAILY_CAP": "20"');
        expect(snap).toContain(
          '"WELCOME_FROM": "welcome@mail.open-artifacts.app"',
        );
        expect(snap).toContain('"SHARED_ONLY": "1"');
        expect(snap).not.toMatch(new RegExp(`\\{\\{[A-Z0-9_]*_${up}\\}\\}`));
        // The registry binding is filled where declared (#2520 / cross-instance sharing).
        expect(snap).toContain(`"id": "${REG}"`);
        if (env === "staging") {
          expect(snap).toContain('"OIDC_REPOSITORY_ID": "1012345678"');
        } else expect(snap).toContain("{{GITHUB_REPOSITORY_ID_STAGING}}");
        expect(r.out + r.err).not.toContain(KV);
      });

    it("refuses a missing or malformed value without deploying", () => {
      const bad: Record<string, string[]> = {
        PLATFORM_DB_ID: ["", KV],
        PROVISIONING_OAUTH_KV_ID: ["", DB, KV.toUpperCase()],
        GITHUB_REPOSITORY_ID: ["", "0123", "12a", "1/2"],
        SIGNUP_DAILY_CAP: ["", "0", "10000", "1e3"],
        WELCOME_FROM: ["", "a@b", "x y@mail.open-artifacts.app"],
        CUSTOM_DOMAINS_DEPLOY: ["1", "true", "ON", "Off", "on;bad"],
      };
      for (const env of ["staging", "prod"])
        for (const [key, values] of Object.entries(bad))
          for (const v of values) {
            const r = run(
              ["provisioning", env],
              { ...OK, [key]: v },
              tree(CONFIG),
            );
            expectCode(r, 1, `${env} ${key}=${v}`);
            expect(r.log).toEqual([]);
          }
    });

    it("fills optional CUSTOM_DOMAINS_DEPLOY (empty by default, on/off when set) for provisioning", () => {
      for (const env of ["staging", "prod"] as const) {
        for (const [input, expected] of [
          [undefined, ""],
          ["", ""],
          ["off", "off"],
          ["on", "on"],
        ] as const) {
          const r = run(
            ["provisioning", env],
            input === undefined ? OK : { ...OK, CUSTOM_DOMAINS_DEPLOY: input },
            tree(CONFIG),
          );
          expectCode(r, 0, `${env} ${String(input)}`);
          expect(readFileSync(r.snap, "utf8")).toContain(
            `"CUSTOM_DOMAINS_DEPLOY": "${expected}"`,
          );
        }
      }
    });

    // main's wrapper deploys the tag's own config: a tag cut before the
    // approval email (#2096) has no WELCOME_FROM placeholder and needs no value.
    it("a tag before the approval email deploys without WELCOME_FROM; one that declares it still needs it", () => {
      const old = CONFIG.split("\n")
        .filter((l) => !l.includes("WELCOME_"))
        .join("\n");
      const { WELCOME_FROM: _, ...rest } = OK;
      for (const env of ["staging", "prod"]) {
        for (const w of [undefined, ""]) {
          const r = run(
            ["provisioning", env],
            w === undefined ? rest : { ...rest, WELCOME_FROM: w },
            tree(old),
          );
          expectCode(r, 0, `${env} ${w}`);
          expect(r.log[0]).toBe(
            `pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env ${env}`,
          );
          expect(readFileSync(r.snap, "utf8")).not.toContain("WELCOME_");
        }
        // A config with only the binding, or only the var, still requires a valid sender.
        for (const keep of ["WELCOME_FROM", "WELCOME_EMAIL"]) {
          const half = CONFIG.split("\n")
            .filter((l) => !l.includes("WELCOME_") || l.includes(keep))
            .join("\n");
          const r = run(["provisioning", env], rest, tree(half));
          expectCode(r, 1, `${env} only ${keep}`);
          expect(r.log).toEqual([]);
        }
        const cur = run(["provisioning", env], rest, tree(CONFIG));
        expectCode(cur, 1, env);
        expect(cur.log).toEqual([]);
      }
    });

    it("refuses to deploy without the admin build's dist-assets/index.html", () => {
      for (const env of ["staging", "prod"]) {
        const r = run(["provisioning", env], OK, tree(CONFIG, false));
        expectCode(r, 1, env);
        expect(r.err).toContain("dist-assets/index.html");
        expect(r.log).toEqual([]);
      }
    });

    it("fails closed on any placeholder left for the env", () => {
      for (const env of ["staging", "prod"]) {
        const up = env.toUpperCase();
        const script = tree(
          CONFIG.replace(
            `"OA_ENV": "${env}",`,
            `"OA_ENV": "${env}", "EXTRA": "{{EXTRA_${up}}}",`,
          ),
        );
        const r = run(["provisioning", env], OK, script);
        expectCode(r, 1, env);
        expect(r.log).toEqual([]);
        expect(r.err).toContain(`{{EXTRA_${up}}}`);
        // An unsuffixed one too; the other env's are left for its own deploy.
        const bare = run(
          ["provisioning", env],
          OK,
          tree(
            CONFIG.replace(
              `"OA_ENV": "${env}",`,
              `"OA_ENV": "${env}", "EXTRA": "{{EXTRA}}",`,
            ),
          ),
        );
        expectCode(bare, 1, env);
        expect(bare.err).toContain("{{EXTRA}}");
        expect(bare.log).toEqual([]);
      }
    });

    it("staging fills SIGNUPS_ENABLED from the constant (true needs ALLOW_SIGNUPS=1); prod keeps its literal false", () => {
      const script = tree(CONFIG);
      const open = { ...OK, SIGNUPS_ENABLED: "true" };
      const no = run(["provisioning", "staging"], open, script);
      expectCode(no, 1);
      expect(no.log).toEqual([]);
      const ok = run(
        ["provisioning", "staging"],
        { ...open, ALLOW_SIGNUPS: "1" },
        script,
      );
      expectCode(ok, 0);
      expect(readFileSync(ok.snap, "utf8")).toContain(
        '"SIGNUPS_ENABLED": "true"',
      );
      const closed = run(["provisioning", "prod"], OK, script);
      expectCode(closed, 0);
      expect(readFileSync(closed.snap, "utf8")).toContain(
        '"SIGNUPS_ENABLED": "false"',
      );
    });

    it("refuses a provisioning config that names the provision token", () => {
      const script = tree(
        CONFIG.replace(
          '"kv_namespaces"',
          '"secrets_store_secrets": [{ "binding": "T", "store_id": "x", "secret_name": "oa-s-provision-token" }], "kv_namespaces"',
        ),
      );
      const r = run(["provisioning", "staging"], OK, script);
      expectCode(r, 1);
      expect(r.err).toMatch(/provision token/);
      expect(r.log).toEqual([]);
    });

    it("refuses to deploy SHARED_ONLY=1 without SHARED_RUNTIME_STAGE=1", () => {
      const { SHARED_RUNTIME_STAGE: _, ...dedicated } = OK;
      for (const env of ["staging", "prod"] as const) {
        const r = run(["provisioning", env], dedicated, tree(CONFIG));
        expectCode(r, 1, env);
        expect(r.err).toContain("SHARED_ONLY requires the shared runtime");
        expect(r.log).toEqual([]);
      }
    });
  });

  describe("inventory", () => {
    const DB = "0123abcd-4567-89ef-0123-456789abcdef";
    const OK = { PLATFORM_DB_ID: DB, HOSTS_KV_ID: "e".repeat(32) };
    const tree = (config: string) => {
      const t = makeTemp("oa-deploy-tree-");
      write(
        join(t, "scripts/ops/deploy-platform-worker.sh"),
        readFileSync(SCRIPT, "utf8"),
      );
      write(
        join(t, "scripts/ops/wrangler-env.ts"),
        readFileSync(join(root, "scripts/ops/wrangler-env.ts"), "utf8"),
      );
      write(join(t, "apps/inventory/wrangler.jsonc"), config);
      return join(t, "scripts/ops/deploy-platform-worker.sh");
    };
    const CONFIG = readFileSync(
      join(root, "apps/inventory/wrangler.jsonc"),
      "utf8",
    );
    // W8's OIDC vars pin the repository id per env.
    const OIDC = CONFIG.replace(
      /"name": "oa-(s|p)-inventory",/g,
      (m, p) =>
        `${m} "vars": { "OIDC_REPOSITORY_ID": "{{GITHUB_REPOSITORY_ID_${p === "s" ? "STAGING" : "PROD"}}}" },`,
    );

    it("always needs the repository id, and fills it into W8's OIDC vars", () => {
      expectCode(run(["inventory", "prod"], OK, tree(CONFIG)), 1);
      expectCode(
        run(
          ["inventory", "prod"],
          { ...OK, GITHUB_REPOSITORY_ID: "0" },
          tree(CONFIG),
        ),
        1,
      );
      for (const env of ["staging", "prod"]) {
        const r = run(
          ["inventory", env],
          { ...OK, GITHUB_REPOSITORY_ID: "42" },
          tree(OIDC),
        );
        expectCode(r, 0, env);
        expect(readFileSync(r.snap, "utf8")).toContain(
          '"OIDC_REPOSITORY_ID": "42"',
        );
        expectCode(run(["inventory", env], OK, tree(OIDC)), 1);
      }
    });
  });
  describe("billing", () => {
    const DIR = join(root, "apps/billing");
    // A frozen lock pinning the real migrations, so the deploy tests pass the
    // migration-lock check (the repo's own lock stays unfrozen until deploy).
    const MIG = join(DIR, "migrations");
    const lockDir = mkdtempSync(join(tmpdir(), "oa-lock-"));
    afterAll(() => rmSync(lockDir, { recursive: true, force: true }));
    const pinsOf = () =>
      Object.fromEntries(
        readdirSync(MIG)
          .filter((f) => f.endsWith(".sql"))
          .map((f) => [
            f,
            createHash("sha256")
              .update(readFileSync(join(MIG, f)))
              .digest("hex"),
          ]),
      );
    const lockAt = (name: string, lock: unknown) => {
      const f = join(lockDir, name);
      writeFileSync(f, JSON.stringify(lock));
      return f;
    };
    const FROZEN = lockAt("frozen.json", { frozen: true, pins: pinsOf() });
    const DB = "0123abcd-4567-89ef-0123-456789abcdef";
    const IDS = { BILLING_DB_ID: DB, BROKER_REGISTRY_ID: REG };
    const PRICES = {
      STRIPE_PRICE_TEAM: "price_1TeamAbc",
      STRIPE_PRICE_BUSINESS: "price_1BizXyz",
      STRIPE_PRICE_SOLO_MONTHLY: "price_1SoloMo",
      STRIPE_PRICE_SOLO_YEARLY: "price_1SoloYr",
    };

    for (const env of ["staging", "prod"] as const)
      it(`${env}: deploys from apps/billing with exact argv and fills its D1 and registry ids`, () => {
        const r = run(["billing", env], {
          ...PRICES,
          ...IDS,
          MIGRATION_LOCK: FROZEN,
        });
        expectCode(r, 0, env);
        expect(r.log).toEqual([
          `pnpm exec wrangler deploy -c wrangler.deploy.jsonc --env ${env}`,
          DIR,
          "copy-present",
        ]);
        const snap = readFileSync(r.snap, "utf8");
        const up = env.toUpperCase();
        expect(snap).toContain(`"database_id": "${DB}"`);
        expect(snap).toContain(`"id": "${REG}"`);
        expect(snap).not.toContain(`{{BILLING_DB_ID_${up}}}`);
        expect(snap).not.toContain(`{{BROKER_REGISTRY_ID_${up}}}`);
        expect(snap).toContain(
          `"STRIPE_PRICE_TEAM": "${PRICES.STRIPE_PRICE_TEAM}"`,
        );
        expect(snap).toContain(
          `"STRIPE_PRICE_BUSINESS": "${PRICES.STRIPE_PRICE_BUSINESS}"`,
        );
        expect(snap).toContain(
          `"STRIPE_PRICE_SOLO_MONTHLY": "${PRICES.STRIPE_PRICE_SOLO_MONTHLY}"`,
        );
        expect(snap).toContain(
          `"STRIPE_PRICE_SOLO_YEARLY": "${PRICES.STRIPE_PRICE_SOLO_YEARLY}"`,
        );
        // The optional yearly and AI top-up prices are deployed empty when unset.
        expect(snap).toContain('"STRIPE_PRICE_TEAM_YEARLY": ""');
        expect(snap).toContain('"STRIPE_PRICE_BUSINESS_YEARLY": ""');
        expect(snap).toContain('"STRIPE_PRICE_SOLO_MONTHLY_LEGACY": ""');
        expect(snap).toContain('"STRIPE_PRICE_SOLO_YEARLY_LEGACY": ""');
        expect(snap).toContain('"STRIPE_PRICE_AI_TOPUP_5": ""');
        expect(snap).toContain('"STRIPE_PRICE_AI_TOPUP_20": ""');
        expect(snap).toContain('"STRIPE_PRICE_AI_TOPUP_10": ""');
        expect(snap).toContain('"STRIPE_PRICE_AI_TOPUP_24": ""');
        expect(snap).not.toMatch(new RegExp(`\\{\\{[A-Z0-9_]*_${up}\\}\\}`));
        // Only this env's placeholders are filled.
        const other = env === "staging" ? "PROD" : "STAGING";
        expect(snap).toContain(`{{BILLING_DB_ID_${other}}}`);
        expect(snap).toContain(`{{BROKER_REGISTRY_ID_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_TEAM_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_BUSINESS_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_SOLO_MONTHLY_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_SOLO_YEARLY_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_SOLO_MONTHLY_LEGACY_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_SOLO_YEARLY_LEGACY_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_TEAM_YEARLY_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_BUSINESS_YEARLY_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_AI_TOPUP_5_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_AI_TOPUP_20_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_AI_TOPUP_10_${other}}}`);
        expect(snap).toContain(`{{STRIPE_PRICE_AI_TOPUP_24_${other}}}`);
        expect(r.out + r.err).not.toContain(DB);
        expect(r.out + r.err).not.toContain(REG);
        expect(
          existsSync(join(r.appDir as string, "wrangler.deploy.jsonc")),
        ).toBe(false);
      });

    it("fills the yearly and AI top-up prices when set and refuses a malformed one", () => {
      const r = run(["billing", "staging"], {
        ...PRICES,
        ...IDS,
        STRIPE_PRICE_TEAM_YEARLY: "price_1TeamYr",
        STRIPE_PRICE_BUSINESS_YEARLY: "price_1BizYr",
        STRIPE_PRICE_SOLO_MONTHLY_LEGACY: "price_1SoloMLegacy",
        STRIPE_PRICE_SOLO_YEARLY_LEGACY: "price_1SoloYLegacy",
        STRIPE_PRICE_AI_TOPUP_5: "price_1AiTop5",
        STRIPE_PRICE_AI_TOPUP_20: "price_1AiTop20",
        STRIPE_PRICE_AI_TOPUP_10: "price_1AiTop10",
        STRIPE_PRICE_AI_TOPUP_24: "price_1AiTop24",
        MIGRATION_LOCK: FROZEN,
      });
      expectCode(r, 0);
      const snap = readFileSync(r.snap, "utf8");
      expect(snap).toContain('"STRIPE_PRICE_TEAM_YEARLY": "price_1TeamYr"');
      expect(snap).toContain('"STRIPE_PRICE_BUSINESS_YEARLY": "price_1BizYr"');
      expect(snap).toContain(
        '"STRIPE_PRICE_SOLO_MONTHLY_LEGACY": "price_1SoloMLegacy"',
      );
      expect(snap).toContain(
        '"STRIPE_PRICE_SOLO_YEARLY_LEGACY": "price_1SoloYLegacy"',
      );
      expect(snap).toContain('"STRIPE_PRICE_AI_TOPUP_5": "price_1AiTop5"');
      expect(snap).toContain('"STRIPE_PRICE_AI_TOPUP_20": "price_1AiTop20"');
      expect(snap).toContain('"STRIPE_PRICE_AI_TOPUP_10": "price_1AiTop10"');
      expect(snap).toContain('"STRIPE_PRICE_AI_TOPUP_24": "price_1AiTop24"');
      for (const key of [
        "STRIPE_PRICE_TEAM_YEARLY",
        "STRIPE_PRICE_SOLO_MONTHLY_LEGACY",
        "STRIPE_PRICE_SOLO_YEARLY_LEGACY",
        "STRIPE_PRICE_AI_TOPUP_5",
        "STRIPE_PRICE_AI_TOPUP_20",
        "STRIPE_PRICE_AI_TOPUP_10",
        "STRIPE_PRICE_AI_TOPUP_24",
      ]) {
        const bad = run(["billing", "staging"], {
          ...PRICES,
          ...IDS,
          [key]: "prod_1",
          MIGRATION_LOCK: FROZEN,
        });
        expectCode(bad, 1);
      }
    });

    it("fills STRIPE_PORTAL_CONFIG when set, leaves it empty when unset, refuses a malformed one", () => {
      const set = run(["billing", "staging"], {
        ...PRICES,
        ...IDS,
        STRIPE_PORTAL_CONFIG: "bpc_1Abc",
        MIGRATION_LOCK: FROZEN,
      });
      expectCode(set, 0);
      expect(readFileSync(set.snap, "utf8")).toContain(
        '"STRIPE_PORTAL_CONFIG": "bpc_1Abc"',
      );
      const unset = run(["billing", "staging"], {
        ...PRICES,
        ...IDS,
        MIGRATION_LOCK: FROZEN,
      });
      expectCode(unset, 0);
      expect(readFileSync(unset.snap, "utf8")).toContain(
        '"STRIPE_PORTAL_CONFIG": ""',
      );
      const bad = run(["billing", "staging"], {
        ...PRICES,
        ...IDS,
        STRIPE_PORTAL_CONFIG: "price_1",
        MIGRATION_LOCK: FROZEN,
      });
      expectCode(bad, 1);
    });

    it("refuses a missing or malformed D1 or registry id", () => {
      for (const env of [
        {},
        { BROKER_REGISTRY_ID: REG },
        { BILLING_DB_ID: "", BROKER_REGISTRY_ID: REG },
        {
          BILLING_DB_ID: "0123456789abcdef0123456789abcdef",
          BROKER_REGISTRY_ID: REG,
        },
        { BILLING_DB_ID: DB.toUpperCase(), BROKER_REGISTRY_ID: REG },
        { BILLING_DB_ID: `${DB}/x`, BROKER_REGISTRY_ID: REG },
        { BILLING_DB_ID: "../../etc", BROKER_REGISTRY_ID: REG },
        { BILLING_DB_ID: DB },
        { BILLING_DB_ID: DB, BROKER_REGISTRY_ID: "" },
        { BILLING_DB_ID: DB, BROKER_REGISTRY_ID: DB },
        { BILLING_DB_ID: DB, BROKER_REGISTRY_ID: `${REG}/x` },
        { BILLING_DB_ID: DB, DIRECTORY_REGISTRY_ID: REG },
      ] as Record<string, string>[]) {
        const r = run(["billing", "staging"], {
          ...PRICES,
          ...env,
          MIGRATION_LOCK: FROZEN,
        });
        expectCode(r, 1);
        expect(r.log).toEqual([]);
      }
    });

    it("refuses a missing or malformed price id", () => {
      for (const p of [
        {},
        { STRIPE_PRICE_TEAM: PRICES.STRIPE_PRICE_TEAM },
        { STRIPE_PRICE_BUSINESS: PRICES.STRIPE_PRICE_BUSINESS },
        { ...PRICES, STRIPE_PRICE_SOLO_MONTHLY: "" },
        { ...PRICES, STRIPE_PRICE_SOLO_YEARLY: "prod_1Abc" },
        { ...PRICES, STRIPE_PRICE_SOLO_MONTHLY: "price_1Abc&x" },
        { ...PRICES, STRIPE_PRICE_TEAM: "" },
        { ...PRICES, STRIPE_PRICE_TEAM: "prod_1Abc" },
        { ...PRICES, STRIPE_PRICE_TEAM: "price_1Abc/x" },
        { ...PRICES, STRIPE_PRICE_BUSINESS: "price_" },
        { ...PRICES, STRIPE_PRICE_BUSINESS: "price_1Abc&x" },
        { ...PRICES, STRIPE_PRICE_BUSINESS: "price_1Abc x" },
      ] as Record<string, string>[]) {
        const r = run(["billing", "staging"], {
          ...IDS,
          ...p,
          MIGRATION_LOCK: FROZEN,
        });
        expectCode(r, 1);
        expect(r.log).toEqual([]);
      }
    });

    it("refuses to deploy billing with an unfrozen, unpinned or changed migration lock", () => {
      const pins = pinsOf();
      const first = Object.keys(pins)[0] as string;
      for (const [why, lock] of [
        ["not frozen", lockAt("open.json", { frozen: false, pins })],
        [
          "a migration not pinned",
          lockAt("missing.json", { frozen: true, pins: {} }),
        ],
        [
          "a pinned file changed",
          lockAt("changed.json", {
            frozen: true,
            pins: { ...pins, [first]: "0".repeat(64) },
          }),
        ],
        [
          "a pin for a missing file",
          lockAt("extra.json", {
            frozen: true,
            pins: { ...pins, "9999_gone.sql": "0".repeat(64) },
          }),
        ],
      ] as [string, string | undefined][]) {
        const r = run(["billing", "staging"], {
          ...PRICES,
          ...IDS,
          ...(lock ? { MIGRATION_LOCK: lock } : {}),
        });
        expectCode(r, 1, why);
        expect(r.log, why).toEqual([]);
      }
    });

    it("the repo's own lock is frozen and holds: the first deploy needs no other lock (#1568)", () => {
      const r = run(["billing", "staging"], { ...PRICES, ...IDS });
      expectCode(r, 0);
    });
  });

  describe("mcp-gateway (#867)", () => {
    const GW_ENV = {
      GATEWAY_DB_ID: "8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e",
      PLATFORM_DB_ID: "6ca9103e-507e-4541-b3bb-2485e699512b",
      HOSTS_KV_ID: "32737a5cd6224418bf14e15fa2732bab",
      WELCOME_FROM: "welcome@mail.open-artifacts-staging.app",
      SHARED_RUNTIME_STAGE: "1",
    };

    it("fills GATEWAY_DB_ID, PLATFORM_DB_ID, HOSTS_KV_ID and WELCOME_FROM, validates migration lock, and keeps MEMBER_HASH + SHARED_APP", () => {
      const r = run(["mcp-gateway", "staging"], GW_ENV);
      expectCode(r, 0);
      const snap = readFileSync(r.snap, "utf8");
      const parsed = JSON.parse(stripJsonc(snap));
      expect(parsed.env.staging.vars.WELCOME_FROM).toBe(GW_ENV.WELCOME_FROM);
      expect(parsed.env.staging.kv_namespaces).toEqual([
        { binding: "HOSTS", id: GW_ENV.HOSTS_KV_ID },
      ]);
      expect(parsed.env.staging.d1_databases).toEqual([
        {
          binding: "GATEWAY_DB",
          database_name: "oa-s-mcp-gateway",
          database_id: GW_ENV.GATEWAY_DB_ID,
        },
        {
          binding: "PLATFORM_DB",
          database_name: "oa-s-platform",
          database_id: GW_ENV.PLATFORM_DB_ID,
        },
      ]);
      expect(parsed.env.staging.services).toContainEqual({
        binding: "MEMBER_HASH",
        service: "oa-s-provisioner",
        entrypoint: "GatewayMemberHash",
      });
      expect(parsed.env.staging.services).toContainEqual({
        binding: "SHARED_APP",
        service: "oa-s-shared-app",
        entrypoint: "SharedGateway",
      });
      expect(snap).not.toContain("_STAGING}}");
    });

    it("refuses missing/malformed GATEWAY_DB_ID, PLATFORM_DB_ID, WELCOME_FROM or unfrozen migration lock", () => {
      const unfrozen = join(makeTemp("oa-gw-lock-"), "lock.json");
      writeFileSync(unfrozen, JSON.stringify({ frozen: false, pins: {} }));
      for (const [why, over] of [
        ["missing gateway db", { GATEWAY_DB_ID: "" }],
        ["bad gateway db", { GATEWAY_DB_ID: "not-a-uuid" }],
        ["missing platform db", { PLATFORM_DB_ID: "" }],
        ["missing hosts kv", { HOSTS_KV_ID: "" }],
        ["bad hosts kv", { HOSTS_KV_ID: "not-hex32" }],
        ["bad welcome_from", { WELCOME_FROM: "bad" }],
        ["unfrozen lock", { MIGRATION_LOCK: unfrozen }],
      ] as [string, Record<string, string>][]) {
        const r = run(["mcp-gateway", "staging"], { ...GW_ENV, ...over });
        expectCode(r, 1, why);
        expect(r.log, why).toEqual([]);
      }
    });

    it("refuses prod deploy, upload and promote while PROD_MCP_GATEWAY_DEPLOY is not on; allows prod when on and keeps rollback available", () => {
      const PROD_GW_ENV = {
        ...GW_ENV,
        WELCOME_FROM: "welcome@mail.open-artifacts.app",
      };
      const VID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      for (const mode of ["", "upload", "promote"] as const) {
        for (const extra of [
          {},
          { PROD_MCP_GATEWAY_DEPLOY: "off" },
          { PROD_MCP_GATEWAY_DEPLOY: "" },
        ] as Record<string, string>[]) {
          const r = run(["mcp-gateway", "prod"], {
            ...PROD_GW_ENV,
            ...(mode ? { WRANGLER_MODE: mode } : {}),
            DEPLOY_TAG: "v1.2.3",
            RELEASE_NONCE: "nonce-1",
            VERSION_OUT: "/tmp/unused",
            VERSION_ID: VID,
            ...extra,
          });
          expectCode(
            r,
            1,
            `mode=${mode || "deploy"} switch=${extra.PROD_MCP_GATEWAY_DEPLOY ?? "unset"}`,
          );
          expect(r.err).toContain("mcp_gateway_deploy is off");
          expect(r.log).toEqual([]);
        }
      }

      const ok = run(["mcp-gateway", "prod"], {
        ...PROD_GW_ENV,
        PROD_MCP_GATEWAY_DEPLOY: "on",
      });
      expectCode(ok, 0);

      const rb = run(["mcp-gateway", "prod"], {
        WRANGLER_MODE: "rollback",
        VERSION_ID: VID,
        DEPLOY_TAG: "v1.2.3",
        PROD_MCP_GATEWAY_DEPLOY: "off",
      });
      expectCode(rb, 0, "rollback must remain allowed when switch is off");
      expect(
        rb.log.some((l) => l.includes(`versions deploy ${VID}@100%`)),
      ).toBe(true);
    });
  });
});

// A wrangler deploy that prints "fetch failed" is retried once (a transient
// network error); any other failure fails at once. The pnpm stub plays one
// line of $STATE/seq per call: FETCH (prints it, exits 1), OTHER, OK.
describe("deploy-platform-worker.sh wrangler retry", () => {
  const retryPnpm = `n=$(( $(cat "$STATE/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/n"
step="$(sed -n "\${n}p" "$STATE/seq")"
case "$step" in
  FETCH) echo "TypeError: fetch failed"; exit 1 ;;
  OTHER) echo "Authentication error [code: 10000]" >&2; exit 1 ;;
  *) echo "deployed" ;;
esac`;
  const go = (seq: string[], env: Record<string, string> = {}) => {
    const sb = sandbox({ pnpm: retryPnpm });
    trackTemp(sb.dir);
    writeFileSync(join(sb.dir, "seq"), `${seq.join("\n")}\n`);
    const mir = mirror("auth-broker");
    const r = sb.run(
      [
        "bash",
        join(mir, "scripts/ops/deploy-platform-worker.sh"),
        "auth-broker",
        "staging",
      ],
      {
        cwd: sb.dir,
        env: {
          ...HERMETIC,
          STATE: sb.dir,
          BROKER_REGISTRY_ID: REG,
          WRANGLER_RETRY_SLEEP: "0",
          ...env,
        },
      },
    );
    return {
      ...r,
      calls: sb.log().filter((l) => l.startsWith("pnpm ")).length,
    };
  };

  it("fetch failed once, then success: the deploy passes with 2 deploy calls", () => {
    const r = go(["FETCH", "OK"]);
    expectCode(r, 0);
    expect(r.calls).toBe(2);
    expect(r.out).toContain("fetch failed");
    expect(r.out).toContain("deployed");
    expect(r.err).toContain("retry");
  });

  it("fetch failed twice: fails after 2 calls", () => {
    const r = go(["FETCH", "FETCH", "OK"]);
    expectCode(r, 1);
    expect(r.calls).toBe(2);
  });

  it("another wrangler error fails after 1 call", () => {
    const r = go(["OTHER", "OK"]);
    expectCode(r, 1);
    expect(r.calls).toBe(1);
    expect(r.out + r.err).toContain("Authentication error");
  });

  it("a bad WRANGLER_RETRY_SLEEP is refused before any deploy", () => {
    const r = go(["OK"], { WRANGLER_RETRY_SLEEP: "abc" });
    expectCode(r, 2);
    expect(r.err).toContain("WRANGLER_RETRY_SLEEP");
    expect(r.calls).toBe(0);
  });
});
