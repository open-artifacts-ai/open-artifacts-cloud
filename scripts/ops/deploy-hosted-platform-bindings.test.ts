import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clean,
  committedVars,
  DB,
  ENV,
  F915,
  HOSTS,
  NEXT,
  noDeploy,
  pinned,
  REAL_SCHED,
  REPO_ID,
  root,
  SCHED_DEPS,
  schedulerBindings,
  settings,
  settingsOff,
  setup,
  tree,
  wrapperStub,
} from "./deploy-hosted-platform-harness.ts";

describe("deploy-hosted-platform.sh (bindings and alerts)", () => {
  describe("the approval email follows the tag's own wrangler (#2096): required only when the tag declares it", () => {
    // main's scripts run against the tag's Workers: a tag cut before the
    // approval email (no WELCOME_FROM, no send_email WELCOME_EMAIL) must deploy
    // and verify, and a tag that declares it keeps every strict check.
    const WDEPS = {
      provisioner: [] as string[],
      provisioning: ["oa-p-provisioner", "oa-p-auth-broker"],
    } as const;
    const withoutWelcome = (src: string) =>
      src
        .split("\n")
        .filter((l) => !l.includes("WELCOME_"))
        .join("\n");
    const liveEdit = (
      key: string,
      f: (b: { name: string; type: string }[]) => unknown[],
    ) => {
      const next = JSON.parse(NEXT[key] as string);
      next.result.bindings = f(next.result.bindings);
      return JSON.stringify(next);
    };
    const liveWithoutWelcome = (key: string) =>
      liveEdit(key, (b) => b.filter((x) => !x.name.startsWith("WELCOME_")));
    for (const app of ["provisioner", "provisioning"] as const) {
      const real = readFileSync(
        join(root, "apps", app, "wrangler.jsonc"),
        "utf8",
      );
      const old = withoutWelcome(real);

      it(`${app}, a tag before the approval email: deploys and verifies without WELCOME_FROM or the binding`, () => {
        expect(old).not.toMatch(/WELCOME_/);
        const r = setup({
          configs: { [app]: old },
          exists: WDEPS[app],
          next: { [`oa-p-${app}`]: liveWithoutWelcome(`oa-p-${app}`) },
        }).run(app, { WELCOME_FROM: "" });
        expect(r.err).toBe("");
        expect(r.code).toBe(0);
        expect(r.out).toContain(`prod ${app}: deployed and verified`);
        clean(r);
      });

      it(`${app}, a tag before the approval email: a WELCOME_EMAIL binding it never declared still fails`, () => {
        const bad = setup({
          configs: { [app]: old },
          exists: WDEPS[app],
        }).run(app, { WELCOME_FROM: "" });
        expect(bad.code).toBe(1);
        expect(bad.err).toContain("WELCOME_EMAIL: got 'send_email', want ''");
      });

      it(`${app}, a current tag: WELCOME_FROM is required, and the binding must be live as send_email`, () => {
        const need = setup({ exists: WDEPS[app] }).run(app, {
          WELCOME_FROM: "",
        });
        expect(need.code).toBe(2);
        expect(need.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
        for (const [why, live] of [
          ["missing", liveWithoutWelcome(`oa-p-${app}`)],
          [
            "wrong type",
            liveEdit(`oa-p-${app}`, (b) =>
              b.map((x) =>
                x.name === "WELCOME_EMAIL" ? { ...x, type: "plain_text" } : x,
              ),
            ),
          ],
        ] as const) {
          const bad = setup({
            exists: WDEPS[app],
            next: { [`oa-p-${app}`]: live },
          }).run(app);
          expect(bad.code, why).toBe(1);
          expect(bad.err, why).toContain("WELCOME_EMAIL: got");
        }
      });
    }
  });

  describe("the observability read-back follows the tag's own wrangler (#164): strict only when the tag turns it on", () => {
    const WDEPS = {
      provisioner: [] as string[],
      provisioning: ["oa-p-provisioner", "oa-p-auth-broker"],
    } as const;
    // The same config as a tag cut before #164 had it: observability off.
    const offConfig = (src: string) =>
      src.replace(
        /"observability": \{[\s\S]*?"head_sampling_rate": 1\s*\}\s*\}/g,
        '"observability": { "enabled": false }',
      );
    const bindingsOf = (key: string) =>
      JSON.parse(NEXT[key] as string).result.bindings;
    for (const app of ["provisioner", "provisioning"] as const) {
      const real = readFileSync(
        join(root, "apps", app, "wrangler.jsonc"),
        "utf8",
      );
      const old = offConfig(real);
      const key = `oa-p-${app}`;

      it(`${app}, a tag with observability off: deploys and verifies with it off; a live-on Worker fails`, () => {
        expect(old).not.toContain("invocation_logs");
        const ok = setup({
          configs: { [app]: old },
          exists: WDEPS[app],
          next: { [key]: settingsOff(bindingsOf(key)) },
        }).run(app);
        expect(ok.err).toBe("");
        expect(ok.code).toBe(0);
        const bad = setup({ configs: { [app]: old }, exists: WDEPS[app] }).run(
          app,
        );
        expect(bad.code).toBe(1);
        expect(bad.err).toContain("observability: got 'true', want 'false'");
      });

      it(`${app}, a tag with observability on: off, or invocation logs on or unset, still fails`, () => {
        for (const [why, live, msg] of [
          [
            "off",
            settingsOff(bindingsOf(key)),
            "observability: got 'false', want 'true'",
          ],
          [
            "invocation on",
            settings(bindingsOf(key), true, true),
            "observability invocation_logs",
          ],
          [
            "invocation unset",
            settings(bindingsOf(key), true, null),
            "observability invocation_logs",
          ],
        ] as const) {
          const bad = setup({
            exists: WDEPS[app],
            next: { [key]: live },
          }).run(app);
          expect(bad.code, why).toBe(1);
          expect(bad.err, why).toContain(msg);
        }
      });
    }
  });

  describe("the real v0.154.0 tag (fixtures): main's scripts deploy and verify every prod target", () => {
    // The tag's own configs (scripts/ops/test-fixtures/v0.154.0/README.md),
    // with the live state that tag produced: observability off, and no
    // WELCOME_EMAIL on the provisioning Worker (its config predates #154).
    const FIX = (app: string) =>
      readFileSync(
        join(
          root,
          "scripts/ops/test-fixtures/v0.154.0",
          `${app}.wrangler.jsonc`,
        ),
        "utf8",
      );
    const APPS = [
      "auth-broker",
      "directory-broker",
      "dispatch",
      "inventory",
      "provisioner",
      "provisioning",
      "scheduler",
    ];
    // billing is staging only: the script refuses it on prod.
    const configs = Object.fromEntries(APPS.map((a) => [a, FIX(a)]));
    const PROD_WORKERS = [
      "oa-p-auth-broker",
      "oa-p-directory-broker",
      "oa-p-provisioner",
      "oa-p-provisioning",
    ];
    // v0.154.0 predates prod's BILLING, JOB_WAIT (cloud #264), LOGIN and shared runtime
    // bindings, and still bound DISPATCHER on dispatch/provisioner/scheduler.
    const live = (key: string) => {
      const next = JSON.parse(NEXT[key] as string);
      next.result.observability = { enabled: false };
      next.result.bindings = next.result.bindings.filter(
        (b: { name: string }) =>
          b.name !== "BILLING" &&
          b.name !== "JOB_WAIT" &&
          b.name !== "LOGIN" &&
          b.name !== "ADMIN_OBSERVABILITY" &&
          b.name !== "TENANT_CONFIG" &&
          !b.name.startsWith("SHARED_") &&
          !b.name.startsWith("REDLINE_") &&
          b.name !== "DISPATCH_NAMESPACE_RETIRED",
      );
      if (
        key === "oa-p-dispatch" ||
        key === "oa-p-provisioner" ||
        key === "oa-p-scheduler"
      ) {
        next.result.bindings.push({
          type: "dispatch_namespace",
          name: "DISPATCHER",
          namespace: "oa-prod",
        });
      }
      return JSON.stringify(next);
    };
    const tagLive = (app: "provisioner" | "provisioning" | "scheduler") => {
      const key = `oa-p-${app}`;
      const next = JSON.parse(live(key));
      if (app === "provisioning")
        next.result.bindings = next.result.bindings
          .filter(
            // v0.154.0 predates WELCOME_*, BUSINESS_REQUESTS_TO (open-artifacts#2404)
            // and LOGIN_CHANGE, LOGIN_CHANGE_SLUGS (#2520) and OPTOUT_LIST (#2652), and POSTHOG_HOST (open-artifacts#2879).
            (b: { name: string }) =>
              !b.name.startsWith("WELCOME_") &&
              b.name !== "BUSINESS_REQUESTS_TO" &&
              b.name !== "LOGIN_CHANGE" &&
              b.name !== "LOGIN_CHANGE_SLUGS" &&
              b.name !== "OPTOUT_LIST" &&
              b.name !== "MEMBER_INDEX" &&
              b.name !== "MEMBER_STORE_KEY" &&
              b.name !== "BROKER_REGISTRY" &&
              b.name !== "SHARING_EVIDENCE" &&
              b.name !== "POSTHOG_HOST" &&
              b.name !== "CUSTOM_DOMAINS_DEPLOY" &&
              b.name !== "FLEET_CANARY",
          )
          // v0.154.0 predates Antigravity redirect URIs (cloud #678).
          .map((b: { name: string; text?: string }) =>
            b.name === "MCP_REDIRECT_URIS"
              ? { ...b, text: "https://claude.ai/api/mcp/auth_callback" }
              : b,
          );
      // v0.154.0 predates PROD_BUS_ALL (open-artifacts#2325) and OAUTH_BORN_D1
      // (open-artifacts#1008): its provisioner has neither var.
      // It predates FLEET_WAKE too (cloud #264).
      if (app === "provisioner")
        next.result.bindings = next.result.bindings.filter(
          (b: { name: string }) =>
            b.name !== "FLEET_WAKE" &&
            b.name !== "PROD_BUS_ALL" &&
            b.name !== "OAUTH_BORN_D1" &&
            b.name !== "OPTOUT_LIST" &&
            b.name !== "MEMBER_INDEX" &&
            b.name !== "OPTOUT_ROOT_KEY" &&
            b.name !== "POSTHOG_HOST" &&
            b.name !== "CUSTOM_DOMAINS_DEPLOY" &&
            b.name !== "HOSTS" &&
            b.name !== "BROKER_REGISTRY" &&
            b.name !== "DIRECTORY_REGISTRY",
        );
      return JSON.stringify(next);
    };
    const invVars = committedVars(FIX("inventory"), "prod", {
      GITHUB_REPOSITORY_ID: REPO_ID,
    });
    const invLive = settingsOff([
      { type: "d1", name: "PLATFORM_DB", id: DB },
      { type: "kv_namespace", name: "HOSTS", namespace_id: HOSTS },
      ...Object.entries(invVars).map(([name, text]) => ({
        type: "plain_text",
        name,
        text,
      })),
    ]);
    for (const target of APPS) {
      it(`${target}`, () => {
        const next: Record<string, string> = {};
        if (target === "provisioner" || target === "provisioning")
          next[`oa-p-${target}`] = tagLive(target);
        if (target === "inventory") next["oa-p-inventory"] = invLive;
        if (target === "dispatch")
          next["oa-p-dispatch"] = live("oa-p-dispatch");
        if (target === "scheduler")
          next["oa-p-scheduler"] = live("oa-p-scheduler");
        const r = setup({
          configs,
          exists: [...PROD_WORKERS, ...SCHED_DEPS("p")],
          next,
        }).run(target, {
          SHARED_RUNTIME_STAGE: "0",
          ...(target === "inventory"
            ? { GITHUB_REPOSITORY: invVars.OIDC_REPOSITORY ?? "o/r" }
            : {}),
        });
        expect(r.err).toBe("");
        expect(r.code).toBe(0);
        expect(r.out).toContain(`prod ${target}: deployed and verified`);
      });
    }
  });

  // cloud #264: R15's held read. The provisioner hosts JobWait and the API
  // binds it; main's scripts deploy a tag with or without it.
  describe("the JOB_WAIT binding follows the tag's own wrangler (cloud #264)", () => {
    const withoutJobWait = (
      app: "provisioner" | "provisioning" | "scheduler",
    ) =>
      readFileSync(join(root, "apps", app, "wrangler.jsonc"), "utf8")
        .replace(/"durable_objects":\s*\{[\s\S]*?\]\s*\},/g, "")
        .replace(/"migrations":\s*\[[^\]]*\]\s*\}\],/g, "");
    const liveWithout = (key: string) => {
      const next = JSON.parse(NEXT[key] as string);
      next.result.bindings = next.result.bindings.filter(
        (x: { name: string }) => x.name !== "JOB_WAIT",
      );
      return JSON.stringify(next);
    };
    const liveWrong = (key: string) => {
      const next = JSON.parse(NEXT[key] as string);
      next.result.bindings = next.result.bindings.map(
        (x: { name: string; class_name?: string }) =>
          x.name === "JOB_WAIT" ? { ...x, class_name: "Other" } : x,
      );
      return JSON.stringify(next);
    };
    const DEPS = {
      scheduler: SCHED_DEPS("s"),
      provisioner: ["oa-s-billing"],
      provisioning: ["oa-s-provisioner", "oa-s-auth-broker", "oa-s-billing"],
    } as const;
    for (const app of ["provisioner", "provisioning", "scheduler"] as const) {
      const key = `oa-s-${app}`;
      it(`${app}: the repo's config declares it; deployed with it, verified`, () => {
        expect(
          readFileSync(join(root, "apps", app, "wrangler.jsonc"), "utf8"),
        ).toMatch(/"name": "JOB_WAIT"/);
        const ok = setup({ exists: DEPS[app] }).run(app, {}, "staging");
        expect(ok.err, app).toBe("");
        expect(ok.code, app).toBe(0);
      });

      it(`${app}: a tag that declares it fails the read-back without it, or with another class`, () => {
        const none = setup({
          exists: DEPS[app],
          next: { [key]: liveWithout(key) },
        }).run(app, {}, "staging");
        expect(none.code, app).toBe(1);
        expect(none.err, app).toContain("JOB_WAIT");
        const wrong = setup({
          exists: DEPS[app],
          next: { [key]: liveWrong(key) },
        }).run(app, {}, "staging");
        expect(wrong.code, app).toBe(1);
        expect(wrong.err, app).toContain("JOB_WAIT");
      });

      it(`${app}: an older tag without it deploys without it; a live one it did not declare fails`, () => {
        const config = withoutJobWait(app);
        expect(config).not.toMatch(/"JOB_WAIT"|"JobWait"/);
        const old = setup({
          configs: { [app]: config },
          exists: DEPS[app],
          next: { [key]: liveWithout(key) },
        }).run(app, {}, "staging");
        expect(old.err, app).toBe("");
        expect(old.code, app).toBe(0);
        const extra = setup({
          configs: { [app]: config },
          exists: DEPS[app],
        }).run(app, {}, "staging");
        expect(extra.code, app).toBe(1);
        expect(extra.err, app).toContain("JOB_WAIT: got");
      });
    }
  });

  describe("the scheduler's alert wiring (#915's placeholders, or none before it)", () => {
    // #915's config, and the repo's own once it carries the placeholders.
    const PINNED = [
      ["#915's config", F915],
      ...(pinned(REAL_SCHED) ? [["apps/scheduler", REAL_SCHED] as const] : []),
    ] as const;
    const ALERTS = {
      ALERT_TO: "me@test.invalid",
      ALERT_FROM: "alerts@open-artifacts.app",
      SIGNUP_DAILY_CAP: "50",
      SIGNUPS_ENABLED: "false",
    };
    // The deployed scheduler with its alert wiring filled.
    const wired = (
      p: "s" | "p",
      over: Record<string, string | null> = {},
      dest: string | null = ALERTS.ALERT_TO,
    ) =>
      settings(
        [
          ...schedulerBindings(p, null).map((b) =>
            b.name === "ALERT_EMAIL" && dest !== null
              ? { ...b, destination_address: dest }
              : b,
          ),
          ...Object.entries({ ...ALERTS, ...over }).flatMap(([name, text]) =>
            text === null ? [] : [{ type: "plain_text", name, text }],
          ),
        ],
        true,
      );
    const go = (
      config: string,
      env: "staging" | "prod",
      next: string,
      vars: Record<string, string> = {},
    ) => {
      const p = env[0] as "s" | "p";
      // Historical scheduler configs predate these bindings and still bind DISPATCHER.
      const isLegacy = config.includes('"dispatch_namespaces"');
      const live = JSON.parse(next);
      for (const name of [
        "BILLING",
        "JOB_WAIT",
        "LOGIN",
        "ADMIN_OBSERVABILITY",
        ...(isLegacy
          ? [
              "SHARED_TASKS",
              "TENANT_CONFIG",
              "REDLINE_TASKS",
              "REDLINE_SHARED_RUNS",
            ]
          : []),
      ]) {
        if (!config.includes(JSON.stringify(name)))
          live.result.bindings = live.result.bindings.filter(
            (b: { name: string }) => b.name !== name,
          );
      }
      if (isLegacy) {
        live.result.bindings.push({
          type: "dispatch_namespace",
          name: "DISPATCHER",
          namespace: `oa-${env}`,
        });
      }
      const s = setup({
        exists: [...SCHED_DEPS(p), `oa-${p}-provisioning`],
        next: { [`oa-${p}-scheduler`]: JSON.stringify(live) },
      });
      const r = s.sb.run(
        ["bash", tree({ scheduler: config }), env, "scheduler"],
        {
          env: {
            ...ENV,
            ...(isLegacy ? { SHARED_RUNTIME_STAGE: "0" } : {}),
            ...ALERTS,
            STATE: s.state,
            DEPLOY_WRAPPER: wrapperStub(s.sb.dir),
            BROKER_PIN_FILE: "/dev/null",
            ...vars,
          },
        },
      );
      const log = s.sb.log();
      return { ...r, log };
    };
    // Before #915 (no placeholders): #915's config with its alert lines cut,
    // and the repo's own until #915.
    const strip = (c: string) =>
      c
        .replace(
          /\n\s*"(ALERT_TO|ALERT_FROM|SIGNUP_DAILY_CAP|SIGNUPS_ENABLED)": "\{\{[A-Z_]+\}\}",/g,
          "",
        )
        .replace(
          /\{ "name": "ALERT_EMAIL", "destination_address": "\{\{ALERT_TO_[A-Z]+\}\}" \}/g,
          '{ "name": "ALERT_EMAIL" }',
        );
    const BARES = [
      ["#915's config, cut", strip(F915)],
      ...(pinned(REAL_SCHED) ? [] : [["apps/scheduler", REAL_SCHED] as const]),
    ] as const;
    for (const [label, BARE] of BARES)
      for (const env of ["prod", "staging"] as const)
        for (const VERIFY_ONLY of ["", "1"])
          it(`before #915 (${label}), ${env}${VERIFY_ONLY ? ", verify only" : ""}: refuses before any deploy (4.8: an alert needs a destination)`, () => {
            expect(BARE).not.toContain("{{ALERT_");
            const p = env[0] as "s" | "p";
            const r = go(
              BARE,
              env,
              settings(schedulerBindings(p, null), true),
              {
                VERIFY_ONLY,
              },
            );
            expect(r.code).toBe(1);
            expect(r.err).toContain(
              `the tag's scheduler config doesn't pin the ${env} alerts`,
            );
            expect(noDeploy(r.log)).toEqual([]);
            expect(r.out).not.toContain("verified");
          });
    for (const [label, config] of PINNED) {
      for (const env of ["prod", "staging"] as const) {
        const p = env[0] as "s" | "p";
        it(`${label}, ${env}: reads back every alert var and ALERT_EMAIL's destination`, () => {
          const ok = go(config, env, wired(p));
          expect(ok.err).toBe("");
          expect(ok.code).toBe(0);
          expect(ok.out).toContain(`${env} scheduler: deployed and verified`);
        });
        for (const [what, over, dest, msg] of [
          [
            "a wrong destination",
            {},
            "x@example.com",
            "ALERT_EMAIL destination",
          ],
          ["no destination", {}, null, "ALERT_EMAIL destination"],
          [
            "a wrong ALERT_TO",
            { ALERT_TO: "x@example.com" },
            ALERTS.ALERT_TO,
            "ALERT_TO",
          ],
          ["no ALERT_TO", { ALERT_TO: null }, ALERTS.ALERT_TO, "ALERT_TO"],
          [
            "a wrong ALERT_FROM",
            { ALERT_FROM: "x@open-artifacts.app" },
            ALERTS.ALERT_TO,
            "ALERT_FROM",
          ],
          [
            "a wrong cap",
            { SIGNUP_DAILY_CAP: "51" },
            ALERTS.ALERT_TO,
            "SIGNUP_DAILY_CAP",
          ],
        ] as const)
          it(`${label}, ${env}: refuses ${what} read back`, () => {
            const r = go(config, env, wired(p, over, dest));
            expect(r.code).toBe(1);
            // #1084: the owner's address is never printed, old or new.
            if (msg === "ALERT_FROM" || msg === "SIGNUP_DAILY_CAP") {
              expect(r.err).toContain(`${msg}: got`);
            } else {
              expect(r.err).toContain(`${msg}: not the expected value`);
              expect(r.err).not.toContain("@");
            }
          });
        // A deployed gate other than the env's (true allowed here, so the
        // signups rule isn't what refuses it).
        it(`${label}, ${env}: refuses a deployed SIGNUPS_ENABLED other than the env's`, () => {
          const gate = go(config, env, wired(p, { SIGNUPS_ENABLED: "true" }), {
            ALLOW_SIGNUPS: "1",
          });
          expect(gate.code).toBe(1);
          expect(gate.err).toContain(
            "SIGNUPS_ENABLED: got 'true', want 'false'",
          );
        });
        for (const k of Object.keys(ALERTS))
          it(`${label}, ${env}: ${k} is required before any deploy`, () => {
            const r = go(config, env, wired(p), { [k]: "" });
            expect(r.code).toBe(2);
            expect(r.err).toContain(`${k} is required for scheduler`);
            expect(r.log.some((l) => l.startsWith("wrapper"))).toBe(false);
          });
      }
      for (const [what, cut] of [
        [
          "no ALERT_FROM",
          (c: string) => c.replace('"ALERT_FROM": "{{ALERT_FROM_PROD}}",', ""),
        ],
        [
          "a fixed destination",
          (c: string) =>
            c.replace(
              '"destination_address": "{{ALERT_TO_PROD}}"',
              '"destination_address": "ops@example.com"',
            ),
        ],
        [
          "a fixed SIGNUPS_ENABLED",
          (c: string) =>
            c.replace(
              '"SIGNUPS_ENABLED": "{{SIGNUPS_ENABLED_PROD}}"',
              '"SIGNUPS_ENABLED": "false"',
            ),
        ],
      ] as const)
        it(`${label}: a half-pinned config (${what}) refuses before any deploy`, () => {
          const half = cut(config);
          expect(half).not.toBe(config);
          const r = go(half, "prod", wired("p"));
          expect(r.code).toBe(1);
          expect(r.err).toContain("half pins the prod alerts; refusing");
          expect(r.log.some((l) => l.startsWith("wrapper"))).toBe(false);
        });
    }
  });
});
