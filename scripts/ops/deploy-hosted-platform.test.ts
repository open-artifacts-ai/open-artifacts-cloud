import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CLIENT,
  clean,
  NEXT,
  noDeploy,
  OAUTH,
  puts,
  queueList,
  REG,
  root,
  SCHED_CONFIG,
  SCHED_DEPS,
  setup,
} from "./deploy-hosted-platform-harness.ts";
import { stripJsonc } from "./wrangler-env.ts";

// The red-line fixtures' isolated Worker: staging only.
const REDLINE = {
  dispatch: [["REDLINE_APP", "oa-s-redline-app", "RedlineGateway"]],
  provisioner: [
    ["REDLINE_APP", "oa-s-redline-app", "RedlineGateway"],
    ["REDLINE_CONTROL", "oa-s-scheduler", "RedlineControl"],
  ],
  scheduler: [["REDLINE_TASKS", "oa-s-redline-app", "SharedTasks"]],
  provisioning: [["REDLINE_TASKS", "oa-s-redline-app", "SharedTasks"]],
} as const;

describe("deploy-hosted-platform.sh", () => {
  describe.each(["staging", "prod"] as const)(
    "bootstrapped %s runtime",
    (env) => {
      const p = env === "prod" ? "p" : "s";
      const exists = [
        ...SCHED_DEPS(p),
        `oa-${p}-shared-app`,
        `oa-${p}-scheduler`,
        ...(env === "staging" ? ["oa-s-redline-app"] : []),
      ];
      const stage = { SHARED_RUNTIME_STAGE: "1" };
      for (const [app, names] of [
        ["dispatch", ["SHARED_APP", "TENANT_CONFIG"]],
        ["provisioner", ["SHARED_CONTROL"]],
        ["scheduler", ["SHARED_TASKS", "TENANT_CONFIG"]],
        ["provisioning", ["SHARED_SIGNUPS"]],
      ] as const) {
        function readback() {
          const key = `oa-${p}-${app}`;
          const settings = JSON.parse(NEXT[key] as string);
          const bindings = settings.result.bindings;
          const deploy = (
            configs?: Record<string, string>,
            runtime = stage,
            extraSetup: Parameters<typeof setup>[0] = {},
          ) =>
            setup({
              configs,
              exists,
              next: { [key]: JSON.stringify(settings) },
              ...extraSetup,
            }).run(app, runtime, env);
          return { bindings, deploy };
        }

        it(`requires the private service entrypoints on ${app}`, () => {
          const { bindings, deploy } = readback();
          const ok = deploy();
          expect(ok.code, ok.err).toBe(0);
          const targetName = names.at(-1);
          const target = bindings.find(
            (b: { name: string }) => b.name === targetName,
          );
          expect(target, targetName).toBeDefined();
          target.entrypoint = "WrongEntrypoint";
          const bad = deploy();
          expect(bad.code).not.toBe(0);
          expect(bad.err).toContain(`wrong ${env} ${targetName} binding`);
        });

        it(`reads back ${app}'s red-line bindings, none on prod`, () => {
          const { bindings, deploy } = readback();
          const refused = (why: string) => {
            const r = deploy();
            expect(r.code, why).not.toBe(0);
            expect(r.err, why).toContain(`${app} REDLINE_ bindings`);
          };
          bindings.push({
            name: "REDLINE_EXTRA",
            type: "service",
            service: "oa-s-redline-app",
            entrypoint: "RedlineGateway",
          });
          refused("an extra binding");
          bindings.pop();
          if (env === "prod") {
            bindings.push({
              name: "REDLINE_SHARED_RUNS",
              type: "plain_text",
              text: "1",
            });
            refused("a plain_text REDLINE_ var on prod");
            bindings.pop();
            bindings.push({
              name: "REDLINE_SHARED_ROLES",
              type: "plain_text",
              text: "1",
            });
            refused("REDLINE_SHARED_ROLES on prod");
            bindings.pop();
            bindings.push({
              name: "REDLINE_SHARED_INTERACTIVE",
              type: "plain_text",
              text: "1",
            });
            refused("REDLINE_SHARED_INTERACTIVE on prod");
            bindings.pop();
            bindings.push({
              name: "REDLINE_SECRET",
              type: "secret_text",
            });
            refused("a secret_text REDLINE_ binding on prod");
            bindings.pop();
            return;
          }
          const at = bindings.findIndex(
            (b: { name: string }) => b.name === REDLINE[app][0]?.[0],
          );
          const good = { ...bindings[at], environment: "production" };
          bindings[at] = good;
          const live = deploy();
          expect(live.code, live.err).toBe(0);
          for (const over of [
            { service: "oa-s-shared-app" },
            { service: "oa-p-redline-app" },
            { entrypoint: "Other" },
            { environment: "prod" },
          ]) {
            bindings[at] = { ...good, ...over };
            refused(JSON.stringify(over));
          }
          bindings.splice(at, 1);
          refused("a missing binding");
        });

        if (app === "provisioning") continue;
        it(`verifies ${app} without a namespace only when live provisioning already serves SHARED_ONLY=1`, () => {
          const { bindings, deploy } = readback();
          const source = readFileSync(
            join(root, "apps", app, "wrangler.jsonc"),
            "utf8",
          );
          const tag = JSON.parse(stripJsonc(source));
          delete tag.env[env].dispatch_namespaces;
          const configs = {
            [app]: JSON.stringify(tag),
            provisioning: JSON.stringify({
              env: { [env]: { vars: { SHARED_ONLY: "1" } } },
            }),
          };
          const index = bindings.findIndex(
            (b: { name: string }) => b.name === "DISPATCHER",
          );
          expect(index).toBeGreaterThanOrEqual(0);
          const [old] = bindings.splice(index, 1);

          // Live provisioning missing SHARED_ONLY=1 or holding a non-exact value
          // (such as "1\n", which Bash command substitution would strip) refuses
          // BEFORE deploying so deploy-env.sh can never promote provisioner without
          // DISPATCHER while provisioning still allows dedicated admissions.
          for (const [label, mutate] of [
            [
              "missing",
              (bs: { name: string }[]) =>
                bs.filter((b) => b.name !== "SHARED_ONLY"),
            ],
            [
              "trailing newline",
              (bs: { name: string; text?: string }[]) =>
                bs.map((b) =>
                  b.name === "SHARED_ONLY" ? { ...b, text: "1\n" } : b,
                ),
            ],
          ] as const) {
            const provBad = JSON.parse(NEXT[`oa-${p}-provisioning`] as string);
            provBad.result.bindings = mutate(provBad.result.bindings);
            const notLiveYet = deploy(configs, stage, {
              exists: [...exists, `oa-${p}-provisioning`],
              files: {
                [`oa-${p}-provisioning.settings.json`]: JSON.stringify(provBad),
              },
            });
            expect(notLiveYet.code, label).not.toBe(0);
            expect(notLiveYet.err, label).toContain(
              `requires live oa-${p}-provisioning with SHARED_ONLY=1`,
            );
            expect(notLiveYet.writes, label).toEqual([]);
            expect(
              notLiveYet.log.some((line) => line.startsWith("wrapper ")),
              label,
            ).toBe(false);
          }

          // Missing live provisioning Worker also refuses before deploying.
          const missingProv = deploy(configs, stage, {
            exists: exists.filter((w) => w !== `oa-${p}-provisioning`),
            noProvisioning: true,
          });
          expect(missingProv.code).not.toBe(0);
          expect(missingProv.err).toContain(
            `requires live oa-${p}-provisioning with SHARED_ONLY=1`,
          );
          expect(
            missingProv.log.some((line) => line.startsWith("wrapper ")),
          ).toBe(false);

          // Live provisioning already serving SHARED_ONLY=1 succeeds cleanly.
          const ok = deploy(configs, stage, {
            exists: [...exists, `oa-${p}-provisioning`],
          });
          expect(ok.code, ok.err).toBe(0);
          bindings.push({ ...old, name: "STALE" });
          const drift = deploy(configs, stage, {
            exists: [...exists, `oa-${p}-provisioning`],
          });
          expect(drift.code).not.toBe(0);
          expect(drift.err).toContain("DISPATCHER");
        });
        if (app === "dispatch") {
          it("rejects accidental loss of dispatch before deploying", () => {
            const { bindings, deploy } = readback();
            const tag = JSON.parse(
              stripJsonc(
                readFileSync(
                  join(root, "apps/dispatch/wrangler.jsonc"),
                  "utf8",
                ),
              ),
            );
            delete tag.env[env].dispatch_namespaces;
            for (const enabled of ["0", "1"]) {
              const refusal = deploy(
                {
                  dispatch: JSON.stringify(tag),
                  provisioning: JSON.stringify({
                    env: { [env]: { vars: { SHARED_ONLY: enabled } } },
                  }),
                },
                { SHARED_RUNTIME_STAGE: enabled === "1" ? "0" : "1" },
              );
              expect(refusal.code).not.toBe(0);
              expect(refusal.err).toContain("without DISPATCHER");
              expect(refusal.writes).toEqual([]);
              expect(
                refusal.log.some((line) => line.startsWith("wrapper ")),
              ).toBe(false);
            }
            bindings.splice(
              bindings.findIndex(
                (b: { name: string }) => b.name === "DISPATCHER",
              ),
              1,
            );
            const missing = deploy();
            expect(missing.code).not.toBe(0);
            expect(missing.err).toContain("DISPATCHER");
          });
        }
      }
    },
  );
  // Each script run spawns dozens of stub processes (about 0.5 s on an idle
  // machine, several times that under load). So each case below is its own
  // test, bounded by its own one or two runs rather than by the case count
  // (a 26-run test took 13 s idle and hit the 30 s testTimeout under load).
  for (const [pins, msg] of [
    [
      { prod: "other.apps.googleusercontent.com" },
      "differs from provision's BROKER_GOOGLE_CLIENT_ID[prod]",
    ],
    [{ prod: null }, "BROKER_GOOGLE_CLIENT_ID[prod] is null in provision"],
  ] as const) {
    for (const verify of ["", "1"]) {
      it(`auth-broker refuses before any wrangler call (${verify ? "verify only" : "deploy"}): ${msg}`, () => {
        const r = setup({ pins }).run("auth-broker", { VERIFY_ONLY: verify });
        expect(r.code, msg).toBe(1);
        expect(r.err).toContain(msg);
        expect(r.log.filter((l) => /^(pnpm|wrapper|curl) /.test(l))).toEqual(
          [],
        );
      });
    }
  }
  it("auth-broker checks staging's own pin for staging only", () => {
    const r = setup({ pins: { staging: "other" } }).run("auth-broker");
    expect(r.code, r.err).toBe(0);
  });
  it("auth-broker refuses when the pin can't be read", () => {
    for (const BROKER_PIN_FILE of ["/nonexistent/wfp.ts", ""]) {
      const r = setup().run("auth-broker", { BROKER_PIN_FILE });
      expect(r.code).not.toBe(0);
      expect(r.log.filter((l) => /^(pnpm|wrapper) /.test(l))).toEqual([]);
    }
  });
  it("auth-broker, first run: deploys prod, sets the Google secret and a new state key, verifies", () => {
    const s = setup();
    const r = s.run("auth-broker");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const w = r.log.find((l) => l.startsWith("wrapper auth-broker prod "));
    expect(w).toContain(`reg=${REG}`);
    expect(w).toContain(`client=${CLIENT}`);
    expect(puts(r.log)).toEqual(["GOOGLE_CLIENT_SECRET", "BROKER_STATE_KEY"]);
    expect(
      r.log
        .filter((l) => l.startsWith("stdin-len"))
        .every((l) => !l.endsWith(" 0")),
    ).toBe(true);
    expect(r.out).toContain("prod auth-broker: deployed and verified");
    clean(r);
  });
  it("a re-run keeps the state key (sets only the Google secret)", () => {
    const s = setup({
      secrets: {
        "oa-p-auth-broker": ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"],
      },
    });
    const r = s.run("auth-broker");
    expect(r.code).toBe(0);
    expect(puts(r.log)).toEqual(["GOOGLE_CLIENT_SECRET"]);
  });
  it("a failed secrets listing stops before any state key is made", () => {
    const s = setup({ failSecrets: true });
    const r = s.run("auth-broker");
    expect(r.code).toBe(1);
    expect(puts(r.log)).toEqual([]);
    expect(r.err).toContain("list oa-p-auth-broker secrets failed");
    clean(r);
  });
  it("provisioner: a failed secrets listing fails the read-back instead of passing on an empty read", () => {
    const r = setup({
      exists: ["oa-p-billing", "oa-p-provisioner"],
      failSecrets: true,
    }).run("provisioner");
    expect(r.code).toBe(1);
    expect(r.err).toContain("list oa-p-provisioner secrets failed");
  });
  it("a deployed binding that doesn't match fails the run", () => {
    const bad = NEXT["oa-p-auth-broker"]?.replace(
      REG,
      "f".repeat(32),
    ) as string;
    const s = setup({ next: { "oa-p-auth-broker": bad } });
    const r = s.run("auth-broker");
    expect(r.code).toBe(1);
    expect(r.err).toContain("BROKER_REGISTRY: got");
  });
  it("directory-broker: its own secret and state key", () => {
    const s = setup();
    const r = s.run("directory-broker");
    expect(r.code).toBe(0);
    expect(puts(r.log)).toEqual([
      "GOOGLE_DIRECTORY_CLIENT_SECRET",
      "DIRECTORY_STATE_KEY",
    ]);
    clean(r);
  });
  for (const t of ["dispatch", "scheduler"]) {
    it(`${t} refuses until both brokers exist, then deploys and verifies`, () => {
      const none = setup().run(t);
      expect(none.code, t).toBe(1);
      expect(none.err).toContain("oa-p-auth-broker does not exist");
      expect(none.log.some((l) => l.startsWith("wrapper"))).toBe(false);
      const ok = setup({ exists: SCHED_DEPS("p") }).run(t);
      expect(ok.err, t).toBe("");
      expect(ok.code, t).toBe(0);
      expect(ok.out).toContain(`prod ${t}: deployed and verified`);
      clean(ok);
    });
  }
  describe("the BILLING binding (#1568): staging and prod", () => {
    for (const [p, env, other] of [
      ["s", "staging", "oa-p-billing"],
      ["p", "prod", "oa-s-billing"],
    ] as const) {
      const DEPS_E = [`oa-${p}-auth-broker`, `oa-${p}-directory-broker`];
      it(`${env} dispatch and scheduler refuse until oa-${p}-billing exists, before any deploy`, () => {
        for (const t of ["dispatch", "scheduler"]) {
          const exists =
            t === "scheduler"
              ? SCHED_DEPS(p).filter((w) => w !== `oa-${p}-billing`)
              : DEPS_E;
          const r = setup({ exists, noBilling: true }).run(t, {}, env);
          expect(r.code, t).toBe(1);
          expect(r.err).toContain(
            `oa-${p}-billing does not exist: deploy it first`,
          );
          expect(r.log.some((l) => l.startsWith("wrapper"))).toBe(false);
        }
      });
      it(`${env} dispatch deploys and verifies its BILLING service binding`, () => {
        const ok = setup({ exists: [...DEPS_E, `oa-${p}-billing`] }).run(
          "dispatch",
          {},
          env,
        );
        expect(ok.err).toBe("");
        expect(ok.code).toBe(0);
        expect(ok.out).toContain(`${env} dispatch: deployed and verified`);
        // A missing, wrong or non-service BILLING binding fails the read-back.
        for (const [why, mut] of [
          [
            "missing",
            (b: Record<string, unknown>[]) =>
              b.filter((x) => x.name !== "BILLING"),
          ],
          [
            "the wrong Worker",
            (b: Record<string, unknown>[]) =>
              b.map((x) =>
                x.name === "BILLING" ? { ...x, service: other } : x,
              ),
          ],
        ] as const) {
          const next = JSON.parse(NEXT[`oa-${p}-dispatch`] as string);
          next.result.bindings = mut(next.result.bindings);
          const bad = setup({
            exists: [...DEPS_E, `oa-${p}-billing`],
            next: { [`oa-${p}-dispatch`]: JSON.stringify(next) },
          }).run("dispatch", {}, env);
          expect(bad.code, why).toBe(1);
          expect(bad.err, why).toContain("dispatch BILLING binding: got");
        }
      });
      it(`${env} scheduler verifies its BILLING binding too`, () => {
        const next = JSON.parse(NEXT[`oa-${p}-scheduler`] as string);
        next.result.bindings = next.result.bindings.filter(
          (x: { name: string }) => x.name !== "BILLING",
        );
        const bad = setup({
          exists: SCHED_DEPS(p),
          next: { [`oa-${p}-scheduler`]: JSON.stringify(next) },
        }).run("scheduler", {}, env);
        expect(bad.code).toBe(1);
        expect(bad.err).toContain("scheduler BILLING binding: got");
      });
    }
    // Prod only: no BILLING is bound while an active install lacks a TIER
    // (the guard script, stubbed here, exits 1).
    for (const app of [
      "dispatch",
      "scheduler",
      "provisioner",
      "provisioning",
    ]) {
      it(`prod ${app}: the TIER guard runs before anything is bound or deployed, and a refusal stops the target; verify only never runs it`, () => {
        const deps =
          app === "scheduler"
            ? SCHED_DEPS("p")
            : app === "provisioning"
              ? ["oa-p-provisioner", "oa-p-auth-broker"]
              : app === "dispatch"
                ? ["oa-p-auth-broker", "oa-p-directory-broker"]
                : [];
        const ran = (l: string[]) =>
          l.filter((x) => x.includes("billing-tier-check.ts"));
        const refused = setup({ exists: deps }).run(
          app,
          { TIER_CHECK_EXIT: "1" },
          "prod",
        );
        expect(refused.code, app).toBe(1);
        expect(refused.err).toContain("refusing to bind BILLING on prod");
        expect(ran(refused.log), app).toHaveLength(1);
        expect(noDeploy(refused.log), app).toEqual([]);
        const ok = setup({ exists: deps }).run(app, {}, "prod");
        expect(ok.code, `${app} ${ok.err}`).toBe(0);
        expect(ran(ok.log), app).toHaveLength(1);
        // Verify only binds nothing: the guard does not run.
        if (app !== "provisioning") {
          const v = setup({
            exists: [...deps, `oa-p-${app}`],
            queues: queueList(["oa-p-signups", "oa-p-signups-dlq"]),
            files: { "r2-oa-p-releases": "" },
          }).run(app, { VERIFY_ONLY: "1", TIER_CHECK_EXIT: "1" }, "prod");
          expect(ran(v.log), app).toEqual([]);
        }
      });
    }
    it("dispatch, a tag that declares LOGIN: refuses until oa-<p>-provisioning exists, before any deploy, in staging and prod (#2520)", () => {
      for (const [p, env] of [
        ["s", "staging"],
        ["p", "prod"],
      ] as const) {
        const deps = [
          `oa-${p}-auth-broker`,
          `oa-${p}-directory-broker`,
          `oa-${p}-billing`,
        ];
        const none = setup({ exists: deps, noProvisioning: true }).run(
          "dispatch",
          {},
          env,
        );
        expect(none.code, env).toBe(1);
        expect(none.err, env).toContain(
          `oa-${p}-provisioning does not exist: deploy it first`,
        );
        expect(
          none.log.some((l) => l.startsWith("wrapper")),
          env,
        ).toBe(false);
        const ok = setup({ exists: deps }).run("dispatch", {}, env);
        expect(ok.err, env).toBe("");
        expect(ok.code, env).toBe(0);
      }
    });
    it("staging never runs the TIER guard", () => {
      const stg = setup({
        exists: ["oa-s-auth-broker", "oa-s-directory-broker", "oa-s-billing"],
      }).run("dispatch", { TIER_CHECK_EXIT: "1" }, "staging");
      expect(stg.code, stg.err).toBe(0);
      expect(stg.log.some((l) => l.includes("billing-tier-check"))).toBe(false);
    });
    it("dispatch refuses observability off, invocation logs on, or the field missing", () => {
      for (const [why, obs, msg] of [
        ["off", { enabled: false }, "observability"],
        [
          "invocation logs on",
          { enabled: true, logs: { invocation_logs: true } },
          "observability invocation_logs",
        ],
        ["field missing", { enabled: true }, "observability invocation_logs"],
      ] as const) {
        const next = JSON.parse(NEXT["oa-p-dispatch"] as string);
        next.result.observability = obs;
        const bad = setup({
          exists: SCHED_DEPS("p"),
          next: { "oa-p-dispatch": JSON.stringify(next) },
        }).run("dispatch");
        expect(bad.code, why).toBe(1);
        expect(bad.err, why).toContain(msg);
      }
    });
  });

  describe("the BILLING binding follows the tag's own wrangler (#1568): required only when the tag declares it", () => {
    // main's scripts run against the tag's Workers: an older tag whose wrangler
    // has no BILLING must deploy on staging as before, and a tag that declares
    // it must not deploy without it.
    const DEPS = {
      dispatch: ["oa-s-auth-broker", "oa-s-directory-broker"],
      scheduler: SCHED_DEPS("s").filter((w) => w !== "oa-s-billing"),
      provisioner: [] as string[],
      provisioning: ["oa-s-provisioner", "oa-s-auth-broker"],
    } as const;
    const APP_CONFIG = (app: string) =>
      app === "scheduler"
        ? SCHED_CONFIG
        : readFileSync(join(root, "apps", app, "wrangler.jsonc"), "utf8");
    // The same config with its staging BILLING binding taken out (an older tag).
    const withoutBilling = (src: string) =>
      src.replace(/,?\s*\{\s*"binding":\s*"BILLING"[^}]*\}/g, "");
    // The same config with the binding replaced.
    const withBilling = (src: string, binding: string) =>
      src.replace(/\{\s*"binding":\s*"BILLING"[^}]*\}/g, binding);
    const liveWithout = (key: string) => {
      const next = JSON.parse(NEXT[key] as string);
      next.result.bindings = next.result.bindings.filter(
        (x: { name: string }) => x.name !== "BILLING",
      );
      return JSON.stringify(next);
    };
    const _ENTRY = {
      dispatch: "",
      scheduler: "",
      provisioner: "BillingProvisionerRpc",
      provisioning: "BillingOperatorRpc",
    } as const;
    const APPS = [
      "dispatch",
      "scheduler",
      "provisioner",
      "provisioning",
    ] as const;
    // The staging provisioner's verify-only run reads an existing bucket.
    const VERIFY_FILES = { "r2-oa-s-releases": "" };

    it("the repo's configs declare it in both envs: dispatch and scheduler on the default entrypoint, the provisioner on BillingProvisionerRpc, provisioning on BillingOperatorRpc", () => {
      for (const app of APPS) {
        const src = APP_CONFIG(app);
        const staging = src.slice(
          src.indexOf('"staging"'),
          src.indexOf('"prod"'),
        );
        expect(staging, app).toMatch(/"binding": "BILLING"/);
        expect(staging, app).toMatch(/"service": "oa-s-billing"/);
        expect(/BillingProvisionerRpc/.test(staging), app).toBe(
          app === "provisioner",
        );
        expect(/BillingOperatorRpc/.test(staging), app).toBe(
          app === "provisioning",
        );
        const prod = src.slice(src.indexOf('"prod"'));
        expect(prod, app).toMatch(/"binding": "BILLING"/);
        expect(prod, app).toMatch(/"service": "oa-p-billing"/);
        expect(/BillingProvisionerRpc/.test(prod), app).toBe(
          app === "provisioner",
        );
        expect(/BillingOperatorRpc/.test(prod), app).toBe(
          app === "provisioning",
        );
      }
    });

    for (const app of APPS) {
      it(`${app}, a tag that declares it: refuses until oa-s-billing exists (before any deploy), then deploys and verifies`, () => {
        const none = setup({ exists: DEPS[app] }).run(app, {}, "staging");
        expect(none.code, app).toBe(1);
        expect(none.err).toContain(
          "oa-s-billing does not exist: deploy it first",
        );
        expect(none.log.some((l) => l.startsWith("wrapper"))).toBe(false);
        const ok = setup({ exists: [...DEPS[app], "oa-s-billing"] }).run(
          app,
          {},
          "staging",
        );
        expect(ok.err, app).toBe("");
        expect(ok.code, app).toBe(0);
        expect(ok.out).toContain(`staging ${app}: deployed and verified`);
      });

      it(`${app}, a tag that declares it but deploys without the binding fails the read-back`, () => {
        const bad = setup({
          exists: [...DEPS[app], "oa-s-billing"],
          next: { [`oa-s-${app}`]: liveWithout(`oa-s-${app}`) },
        }).run(app, {}, "staging");
        expect(bad.code, app).toBe(1);
        expect(bad.err).toContain(`${app} BILLING binding: got`);
      });

      it(`${app}, an older tag with no BILLING in its wrangler: no oa-s-billing needed, deploys and verifies; a BILLING binding the tag did not declare fails`, () => {
        const configs = { [app]: withoutBilling(APP_CONFIG(app)) };
        // oa-s-billing does not exist, and none is asked for.
        // The provisioning target also needs its OAuth KV namespace id.
        const extra: Record<string, string> =
          app === "provisioning" ? { NEW_KV: OAUTH } : {};
        const ok = setup({
          configs,
          exists: DEPS[app],
          next: { [`oa-s-${app}`]: liveWithout(`oa-s-${app}`) },
        }).run(app, extra, "staging");
        expect(ok.err, app).toBe("");
        expect(ok.code, app).toBe(0);
        expect(ok.log.some((l) => l.startsWith(`wrapper ${app} staging`))).toBe(
          true,
        );
        // A live BILLING the tag never declared is not tolerated either.
        const bound = setup({ configs, exists: DEPS[app] }).run(
          app,
          extra,
          "staging",
        );
        expect(bound.code, app).toBe(1);
        expect(bound.err).toContain(`${app} BILLING binding: got`);
      });

      // The provisioning target's verify-only run also reads its KV namespace,
      // admin key and secrets, which its own describe fixtures; the deploy
      // read-back tests above cover its BILLING binding.
      it.skipIf(app === "provisioning")(
        `${app}, verify only: a tag that declares it needs it live; an older one needs none`,
        () => {
          // Verify only reads the live Worker (its settings file), deploys nothing.
          const base = {
            exists: [...DEPS[app], "oa-s-billing", `oa-s-${app}`],
            queues: queueList([
              "oa-s-signups",
              "oa-s-signups-dlq",
              "oa-s-fleet-wake",
            ]),
            // Staging's tag turns the opt-out list on: the provisioner's root key.
            secrets: { "oa-s-provisioner": ["OPTOUT_ROOT_KEY"] },
          };
          const live = setup({ ...base, files: VERIFY_FILES }).run(
            app,
            { VERIFY_ONLY: "1" },
            "staging",
          );
          expect(live.code, `${app} ${live.err}`).toBe(0);
          expect(noDeploy(live.log)).toEqual([]);
          const missing = setup({
            ...base,
            files: {
              ...VERIFY_FILES,
              [`oa-s-${app}.settings.json`]: liveWithout(`oa-s-${app}`),
            },
          }).run(app, { VERIFY_ONLY: "1" }, "staging");
          expect(missing.code, app).toBe(1);
          expect(missing.err).toContain(`${app} BILLING binding: got`);
          // An older tag: no BILLING declared, none live: verified without oa-s-billing.
          const old = setup({
            configs: { [app]: withoutBilling(APP_CONFIG(app)) },
            exists: [...DEPS[app], `oa-s-${app}`],
            queues: base.queues,
            secrets: base.secrets,
            files: {
              ...VERIFY_FILES,
              [`oa-s-${app}.settings.json`]: liveWithout(`oa-s-${app}`),
            },
          }).run(app, { VERIFY_ONLY: "1" }, "staging");
          expect(old.code, `${app} ${old.err}`).toBe(0);
        },
      );

      it(`${app}, a tag that binds the wrong service or entrypoint is refused before any deploy`, () => {
        for (const [why, binding] of [
          [
            "wrong service",
            '{ "binding": "BILLING", "service": "oa-p-billing" }',
          ],
          [
            "wrong entrypoint",
            `{ "binding": "BILLING", "service": "oa-s-billing", "entrypoint": "${app === "provisioner" || app === "provisioning" ? "Other" : "BillingProvisionerRpc"}" }`,
          ],
        ] as const) {
          const configs = { [app]: withBilling(APP_CONFIG(app), binding) };
          const r = setup({
            configs,
            exists: [...DEPS[app], "oa-s-billing"],
          }).run(app, {}, "staging");
          expect(r.code, `${app} ${why}`).toBe(1);
          expect(r.err).toMatch(/BILLING binding (is|has)/);
          expect(noDeploy(r.log)).toEqual([]);
        }
      });

      it(`${app}, prod: a tag that declares BILLING refuses until oa-p-billing exists (before any deploy), then deploys and verifies; no live binding fails the read-back`, () => {
        const deps = DEPS[app].map((w) => w.replace("oa-s-", "oa-p-"));
        const none = setup({ exists: deps, noBilling: true }).run(
          app,
          {},
          "prod",
        );
        expect(none.code, app).toBe(1);
        expect(none.err).toContain(
          "oa-p-billing does not exist: deploy it first",
        );
        expect(noDeploy(none.log)).toEqual([]);
        const ok = setup({ exists: [...deps, "oa-p-billing"] }).run(
          app,
          {},
          "prod",
        );
        expect(ok.err, app).toBe("");
        expect(ok.code, app).toBe(0);
        expect(ok.out).toContain(`prod ${app}: deployed and verified`);
        const bad = setup({
          exists: [...deps, "oa-p-billing"],
          next: { [`oa-p-${app}`]: liveWithout(`oa-p-${app}`) },
        }).run(app, {}, "prod");
        expect(bad.code, app).toBe(1);
        expect(bad.err).toContain(`${app} BILLING binding: got`);
      });

      it(`${app}, prod: a tag whose prod config binds the staging Worker is refused before any deploy`, () => {
        // Splice the staging Worker into the prod block of the tag's config.
        const src = APP_CONFIG(app);
        const at = src.indexOf('"prod"');
        const rest = src.slice(at).replace(/"oa-p-billing"/, '"oa-s-billing"');
        const deps = DEPS[app].map((w) => w.replace("oa-s-", "oa-p-"));
        const r = setup({
          configs: { [app]: src.slice(0, at) + rest },
          exists: [...deps, "oa-p-billing"],
        }).run(app, {}, "prod");
        expect(r.code, app).toBe(1);
        expect(r.err).toMatch(/BILLING binding (is|has)/);
        expect(noDeploy(r.log)).toEqual([]);
      });
    }

    it("the provisioner's read-back also confirms the entrypoint, and a staging binding to another entrypoint fails", () => {
      const wrongEntry = JSON.parse(NEXT["oa-s-provisioner"] as string);
      for (const b of wrongEntry.result.bindings)
        if (b.name === "BILLING") b.entrypoint = "default";
      const r = setup({
        exists: ["oa-s-billing"],
        next: { "oa-s-provisioner": JSON.stringify(wrongEntry) },
      }).run("provisioner", {}, "staging");
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        "provisioner BILLING binding: got 'service oa-s-billing default', want 'service oa-s-billing BillingProvisionerRpc'",
      );
    });

    it("prod's provisioner read-back confirms the entrypoint too", () => {
      const ok = setup({ exists: ["oa-p-billing"] }).run("provisioner");
      expect(ok.code, ok.err).toBe(0);
      const next = JSON.parse(NEXT["oa-p-provisioner"] as string);
      for (const b of next.result.bindings)
        if (b.name === "BILLING") b.entrypoint = "default";
      const bad = setup({
        exists: ["oa-p-billing"],
        next: { "oa-p-provisioner": JSON.stringify(next) },
      }).run("provisioner");
      expect(bad.code).toBe(1);
      expect(bad.err).toContain(
        "provisioner BILLING binding: got 'service oa-p-billing default', want 'service oa-p-billing BillingProvisionerRpc'",
      );
    });
  });

  it("the scheduler also refuses until the provisioner exists", () => {
    const noProv = setup({
      exists: ["oa-p-auth-broker", "oa-p-directory-broker"],
    }).run("scheduler");
    expect(noProv.code).toBe(1);
    expect(noProv.err).toContain("oa-p-provisioner does not exist");
    expect(noProv.log.some((l) => l.startsWith("wrapper"))).toBe(false);
  });
});
