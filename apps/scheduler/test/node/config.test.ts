import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOSTED_DOMAINS, NAMESPACES, platformNames } from "@oa/provision";
import { describe, expect, it } from "vitest";
import { HOSTED_BUS_LIFTED } from "../../../../tests/redline/src/bus-gate.ts";
import { FLEET_WAKE_MAX_RETRIES } from "../../src/provapi/wake.ts";

const app = join(dirname(fileURLToPath(import.meta.url)), "../..");
// Strip // and /* */ comments outside strings.
const strip = (s: string) =>
  s.replace(
    /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_m, str) => str ?? "",
  );
// biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
const cfg: any = JSON.parse(
  strip(readFileSync(join(app, "wrangler.jsonc"), "utf8")),
);
const ENVS = ["staging", "prod"] as const;

/** Keys that would attach the Worker to a hostname from the repo config. */
const ROUTING = ["route", "routes", "custom_domain", "custom_domains"];

describe("wrangler.jsonc", () => {
  it("names each env's Worker, cron and PLATFORM_DB binding (dispatch_namespaces retired in cloud #990)", () => {
    expect(Object.keys(cfg.env).sort()).toEqual(["prod", "staging"]);
    for (const env of ENVS) {
      const e = cfg.env[env];
      expect(e.name).toBe(platformNames(env).scheduler);
      expect(e.main).toBe("src/worker.ts");
      // The quota config is per env, filled at deploy like PLATFORM_DB. The
      // token is a secret (wrangler secret put), never a var.
      expect(e.vars).toEqual({
        OA_ENV: env,
        // Release gates run on their own workspaces: staging only.
        ...(env === "staging" ? { REDLINE_SHARED_RUNS: "1" } : {}),
        EMAIL_QUOTA_ZONES: `{{EMAIL_ZONE_TAG_${env.toUpperCase()}}}`,
        EMAIL_DAILY_LIMIT: `{{EMAIL_DAILY_LIMIT_${env.toUpperCase()}}}`,
        AUTH_BROKER_ORIGIN: `https://auth.${HOSTED_DOMAINS[env].app}`,
        DIRECTORY_BROKER_ORIGIN: `https://directory.${HOSTED_DOMAINS[env].app}`,
        // Platform's deploy wiring (W9a fills these, failing closed on any
        // leftover).
        ALERT_TO: `{{ALERT_TO_${env.toUpperCase()}}}`,
        ALERT_FROM: `{{ALERT_FROM_${env.toUpperCase()}}}`,
        SIGNUP_DAILY_CAP: `{{SIGNUP_DAILY_CAP_${env.toUpperCase()}}}`,
        SIGNUPS_ENABLED: `{{SIGNUPS_ENABLED_${env.toUpperCase()}}}`,
        // #1343: prod's fleet is on, its canary first.
        FLEET_CANARY: env === "staging" ? "i33m6mbc3zuz" : "ifhx5rpmrhwh",
        // The smoke's token and share target are secrets, never vars: no
        // address is ever committed. No install goes second (cloud #433).
        // #1343: required on both, each env's smoke secrets set (staging's
        // since 2026-11-26, cloud #264).
        FLEET_SMOKE: "required",
        // The share check is on in both: an explicit, committed choice.
        FLEET_SMOKE_SHARE: "on",
        // #1299: on exactly when red-line's flag says the /bus routes are
        // lifted on hosted installs (tests/redline/src/bus-gate.ts), so part 6
        // can't flip one and forget the other.
        FLEET_SMOKE_BUS: HOSTED_BUS_LIFTED ? "on" : "off",
        // ... and keeps the passive soak: 15 min on staging, 60 on prod.
        FLEET_SOAK_MIN: env === "staging" ? "15" : "60",
      });
      // The fleet target is this version's tag (provapi/fleet.ts).
      expect(e.version_metadata).toEqual({ binding: "CF_VERSION_METADATA" });
      const names = platformNames(env);
      const provisioner = names.provisioner;
      // BrokerGate's bindings: this env's two brokers, never the other env's;
      // and the provisioner's ProvisionerRpc entrypoint (tokenStatus).
      // BILLING on both envs (#1568), with dispatch's: the calls then carry
      // the billing gate and the */2 health check runs.
      // LOGIN (cloud #849 Slice 3): STAGING ONLY, provisioning's
      // LoginChangeGate, so the member index drains from the install's cron.
      expect(e.services).toEqual([
        {
          binding: "SHARED_TASKS",
          service: `oa-${env === "staging" ? "s" : "p"}-shared-app`,
          entrypoint: "SharedTasks",
        },
        // The red-line fixtures' isolated Worker: staging only.
        ...(env === "staging"
          ? [
              {
                binding: "REDLINE_TASKS",
                service: "oa-s-redline-app",
                entrypoint: "SharedTasks",
              },
            ]
          : []),
        {
          binding: "TENANT_CONFIG",
          service: `oa-${env === "staging" ? "s" : "p"}-provisioner`,
          entrypoint: "TenantConfigService",
        },
        { binding: "AUTH_BROKER", service: platformNames(env).broker },
        {
          binding: "DIRECTORY_BROKER",
          service: platformNames(env).directoryBroker,
        },
        { binding: "BILLING", service: platformNames(env).billing },
        {
          binding: "LOGIN",
          service: `oa-${env === "staging" ? "s" : "p"}-provisioning`,
          entrypoint: "LoginChangeGate",
        },
        {
          binding: "PROVISIONER",
          service: provisioner,
          entrypoint: "ProvisionerRpc",
        },
        {
          binding: "ADMIN_OBSERVABILITY",
          service: provisioner,
          entrypoint: "AdminObservability",
        },
      ]);
      // The provisioner's two Workflows, on its script, this env's only.
      expect(e.workflows).toEqual([
        {
          name: names.provisionInstall,
          binding: "PROVISION_INSTALL",
          class_name: "ProvisionInstall",
          script_name: provisioner,
        },
        {
          name: names.manageInstall,
          binding: "MANAGE_INSTALL",
          class_name: "ManageInstall",
          script_name: provisioner,
        },
      ]);
      // The signups duty's producer (src/provapi/signups.ts), this env's
      // queue only; and the consumer of this env's fleet wake (cloud #264,
      // src/provapi/wake.ts): delivered at once, one batch at a time.
      expect(e.queues).toEqual({
        producers: [
          { binding: "SIGNUPS", queue: names.signups },
          { binding: "FLEET_WAKE", queue: names.fleetWake },
        ],
        consumers: [
          {
            queue: names.fleetWake,
            max_batch_size: 1,
            max_batch_timeout: 0,
            // The backoff's budget (wake.ts), pinned to the code's.
            max_retries: FLEET_WAKE_MAX_RETRIES,
            max_concurrency: 1,
          },
        ],
      });
      expect(names.fleetWake).toBe(
        env === "staging" ? "oa-s-fleet-wake" : "oa-p-fleet-wake",
      );
      // The operator alerts' one sending binding (src/provapi/alerts.ts),
      // restricted to the env's ALERT_TO (the same placeholder as the var).
      expect(e.send_email).toEqual([
        {
          name: "ALERT_EMAIL",
          destination_address: `{{ALERT_TO_${env.toUpperCase()}}}`,
        },
      ]);
      expect(e.vars).not.toHaveProperty("EMAIL_QUOTA_TOKEN");
      // The nightly run, and H-DV's directory revoke tick every 2 minutes.
      expect(e.triggers).toEqual({ crons: ["17 3 * * *", "*/2 * * * *"] });
      // WfP dispatch_namespaces retired (cloud #990).
      expect(e).not.toHaveProperty("dispatch_namespaces");
      // One placeholder per env, so filling one env can't bind the other's DB.
      expect(e.d1_databases).toEqual([
        {
          binding: "PLATFORM_DB",
          database_name: platformNames(env).db,
          database_id: `{{PLATFORM_DB_ID_${env.toUpperCase()}}}`,
        },
      ]);
      // On for this Worker only: it serves no public requests (only its own
      // BrokerGate calls, whose bodies are never logged), and its logs carry
      // install ids, fixed categories and counts (pinned in scheduler.test.ts).
      expect(e.observability).toEqual({ enabled: true });
      // Only what the brief lists: no KV, R2 or other bindings.
      for (const k of ["kv_namespaces", "r2_buckets", "secrets", "migrations"])
        expect(e).not.toHaveProperty(k);
      // The one Durable Object binding (cloud #264): the provisioner's
      // JobWait, no class of its own.
      expect(e.durable_objects).toEqual({
        bindings: [
          {
            name: "JOB_WAIT",
            class_name: "JobWait",
            script_name: platformNames(env).provisioner,
          },
        ],
      });
    }
    expect(platformNames("staging").scheduler).toBe("oa-s-scheduler");
    expect(platformNames("prod").scheduler).toBe("oa-p-scheduler");
    expect(NAMESPACES).toEqual({ staging: "oa-staging", prod: "oa-prod" });
  });

  it("has no routes, custom domains or workers.dev, at the top or in any env", () => {
    for (const c of [cfg, ...ENVS.map((e) => cfg.env[e])]) {
      for (const k of ROUTING) expect(c).not.toHaveProperty(k);
      expect(c.workers_dev).toBe(false);
      expect(c.preview_urls).toBe(false);
    }
    expect(JSON.stringify(cfg)).not.toMatch(/custom_domain|"pattern"|zone_/);
    // The quota token is a secret, never in the repo config.
    expect(JSON.stringify(cfg)).not.toContain("EMAIL_QUOTA_TOKEN");
  });

  it("has no top-level name, bindings, vars or cron (a deploy without --env can't run)", () => {
    for (const k of [
      "name",
      "main",
      "vars",
      "triggers",
      "d1_databases",
      "dispatch_namespaces",
      "services",
      "workflows",
      "send_email",
      "queues",
    ])
      expect(cfg).not.toHaveProperty(k);
  });
});

const wrangler = (args: string[]) =>
  execFileSync("pnpm", ["exec", "wrangler", "deploy", "--dry-run", ...args], {
    cwd: app,
    stdio: "pipe",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  });

describe("bundle", () => {
  it("wrangler deploy without --env is refused", () => {
    const out = mkdtempSync(join(tmpdir(), "oa-scheduler-"));
    expect(() => wrangler(["--outdir", out])).toThrow(
      /name of your worker|entry-point/,
    );
  });

  it("wrangler deploy --name without --env is refused too (no top-level main)", () => {
    const out = mkdtempSync(join(tmpdir(), "oa-scheduler-"));
    expect(() =>
      wrangler(["--name", platformNames("prod").scheduler, "--outdir", out]),
    ).toThrow(/entry-point/);
  });

  // Only the zod-free provisioning subpaths: the root brings zod with its
  // locales (about 850 KB unminified).
  it("wrangler deploy --dry-run is under 1 MB per env, with no zod", () => {
    for (const env of ENVS) {
      const out = mkdtempSync(join(tmpdir(), "oa-scheduler-"));
      wrangler(["--env", env, "--outdir", out]);
      const bytes = readdirSync(out)
        .filter((f) => f.endsWith(".js"))
        .reduce((n, f) => n + statSync(join(out, f)).size, 0);
      console.log(`scheduler bundle (${env}): ${bytes} bytes`);
      for (const f of readdirSync(out).filter((x) => x.endsWith(".js")))
        expect(readFileSync(join(out, f), "utf8")).not.toMatch(
          /node_modules\/(?:\.pnpm\/zod@|zod\/)/,
        );
      expect(bytes).toBeGreaterThan(0);
      expect(bytes).toBeLessThan(1024 * 1024);
    }
  });
});

// #1514: the server treats a call without the BILLING gate as having no plan,
// and the directory sync's pause flag is last-writer-wins across calls. So a
// platform that binds BILLING on dispatch (every fetch and MCP request) but
// not on the scheduler (every cron call), or the reverse, would flap the sync
// during a lock. Both Workers bind it, or neither, in each env.
describe("BILLING is bound on dispatch and the scheduler together (#1514)", () => {
  // biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
  const dispatch: any = JSON.parse(
    strip(readFileSync(join(app, "../dispatch/wrangler.jsonc"), "utf8")),
  );
  for (const env of ENVS)
    it(`${env}: both Workers bind this env's billing Worker as BILLING, or neither does`, () => {
      const bound = (c: { env: Record<string, { services?: unknown }> }) =>
        // biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
        ((c.env[env]?.services ?? []) as any[]).filter(
          (x) => x.binding === "BILLING",
        );
      const d = bound(dispatch);
      const s = bound(cfg);
      expect(d).toEqual(s);
      expect(d.length).toBeLessThanOrEqual(1);
      // Both envs bind it on both (#1568).
      expect(d.length).toBe(1);
      for (const b of [...d, ...s])
        expect(b).toEqual({
          binding: "BILLING",
          service: platformNames(env).billing,
        });
    });
});
