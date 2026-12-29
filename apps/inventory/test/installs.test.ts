import { InventoryInstallsSchema } from "@oa/provisioning-contract";
import { describe, expect, it, vi } from "vitest";
// The real platform schema (every migration) in node:sqlite.
import {
  install,
  job,
  lifecycle,
  platformDb,
  signup,
} from "../../../packages/provision/test/platform-db.ts";
import { INSTALLS_SQL, UNTRACKED_SQL } from "../src/installs.ts";
import { SCHEMA_SQL } from "../src/schema.ts";
import {
  BEARER,
  getJson,
  makeDb,
  makeEnv,
  makeKv,
  req,
  sqliteD1,
  worker,
} from "./support.ts";

const id = (c: string) => `i${c.repeat(11)}`;

describe("GET /installs", () => {
  it("an installs row with no lifecycle row fails closed, so prodClean cannot pass over it", async () => {
    const sq = platformDb();
    install(sq, id("a"), {
      app_host: "a.test",
      content_host: "a-c.test",
      version: "1.2.3",
    });
    lifecycle(sq, id("a"));
    // Created outside the Provisioning API (no install_lifecycle row): the
    // install_status view never lists it.
    install(sq, id("b"), {
      app_host: "b.test",
      content_host: "b-c.test",
      test_hooks: 1,
    });
    const r = await worker().w.fetch(
      req("/installs", {}, BEARER),
      makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: makeKv({}).kv }),
    );
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: "internal" });
  });

  it("projects topology from the install before falling back to the signup", async () => {
    const { db, sqls } = makeDb([]);
    await getJson(makeEnv({ PLATFORM_DB: db }), "/installs");
    expect(sqls).toEqual([SCHEMA_SQL, UNTRACKED_SQL, INSTALLS_SQL]);
    expect(INSTALLS_SQL).toContain("LEFT JOIN installs");
    expect(INSTALLS_SQL).toContain("LEFT JOIN signups");
    expect(INSTALLS_SQL).not.toMatch(/sealed|owner_email|vars/);
  });

  it("all six states and every mode, on the real view", async () => {
    const sq = platformDb();
    // active, serving
    install(sq, id("a"), {
      app_host: "a.test",
      content_host: "a-c.test",
      version: "1.2.3",
    });
    lifecycle(sq, id("a"));
    // suspended, paused
    install(sq, id("b"), {
      app_host: "b.test",
      content_host: "b-c.test",
      test_hooks: 1,
    });
    lifecycle(sq, id("b"), { suspended_at: 5, suspend_reason: "admin" });
    // deleting, closed
    install(sq, id("c"), { app_host: "c.test", content_host: "c-c.test" });
    lifecycle(sq, id("c"), { deleted_at: 5, purge_at: 9 });
    // deleted, HOSTS names another install: mode null
    install(sq, id("d"), {
      app_host: "d.test",
      content_host: "d-c.test",
      state: "deleted",
    });
    lifecycle(sq, id("d"), { discarded_at: 5 });
    // provisioning (an open job), unmapped
    install(sq, id("e"), {
      app_host: "e.test",
      content_host: "e-c.test",
      state: "creating",
    });
    lifecycle(sq, id("e"));
    job(sq, id("e"), { status: "running" });
    // failed (no job, never active), unmapped
    install(sq, id("f"), {
      app_host: "f.test",
      content_host: "f-c.test",
      state: "creating",
    });
    lifecycle(sq, id("f"));
    const kv = makeKv({
      "a.test": id("a"),
      "a-c.test": id("a"),
      "b.test": `paused:${id("b")}`,
      "b-c.test": `paused:${id("b")}`,
      "c.test": `closed:${id("c")}`,
      "c-c.test": `closed:${id("c")}`,
      "d.test": id("a"),
    });
    const body = await getJson(
      makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: kv.kv }),
      "/installs",
    );
    expect(InventoryInstallsSchema.safeParse(body).success).toBe(true);
    const row = (
      c: string,
      state: string,
      mode: string | null,
      hooks = false,
    ) => ({
      id: id(c),
      appHost: `${c}.test`,
      contentHost: `${c}-c.test`,
      state,
      testHooks: hooks,
      topology: "dedicated",
      ...(mode === "serving" ? { version: "1.2.3" } : {}),
      mode,
    });
    expect(body).toEqual({
      topologyVersion: 1,
      installs: [
        row("a", "active", "serving"),
        row("b", "suspended", "paused", true),
        row("c", "deleting", "closed"),
        row("d", "deleted", null),
        row("e", "provisioning", null),
        row("f", "failed", null),
      ],
    });
    // A deployed reader on the previous public schema still accepts every row.
    expect(InventoryInstallsSchema.parse(body).installs).toHaveLength(6);
    expect(kv.calls.writes).toBe(0);
  });

  it("a hostless install_status row (a signup, no installs row) is listed with null hosts and mode, no HOSTS lookup", async () => {
    const sq = platformDb();
    install(sq, id("a"), {
      app_host: "a.test",
      content_host: "a-c.test",
      version: "1.2.3",
    });
    lifecycle(sq, id("a"));
    lifecycle(sq, id("g"));
    signup(sq, { install_id: id("g"), status: "creating", topology: "shared" });
    const kv = makeKv({ "a.test": id("a"), "a-c.test": id("a") });
    const body = await getJson(
      makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: kv.kv }),
      "/installs",
    );
    expect(InventoryInstallsSchema.safeParse(body).success).toBe(true);
    const installs = body.installs as Record<string, unknown>[];
    expect(installs.map((i) => i.id)).toEqual([id("a"), id("g")]);
    expect(installs[0]).toMatchObject({ appHost: "a.test", mode: "serving" });
    expect(installs[1]).toMatchObject({
      id: id("g"),
      topology: "shared",
      appHost: null,
      contentHost: null,
      mode: null,
    });
    for (const i of installs)
      expect(
        InventoryInstallsSchema.shape.installs.element.safeParse(i).success,
      ).toBe(true);
    // Only the routed host is read.
    expect(kv.calls.keys).toEqual(["a.test", "a-c.test"]);
  });

  it.each(["serving", "paused"] as const)(
    "uses the migrated topology on both %s hosts and omits the stale shared snapshot",
    async (mode) => {
      const sq = platformDb();
      install(sq, id("a"), {
        app_host: "a.test",
        content_host: "a-c.test",
        version: "0.507.1",
        topology: "shared",
      });
      lifecycle(sq, id("a"), { serving_mode: mode });
      signup(sq, { install_id: id("a"), topology: "dedicated" });
      const v = `${mode === "paused" ? "paused:" : ""}shared:${id("a")}`;
      const body = await getJson(
        makeEnv({
          PLATFORM_DB: sqliteD1(sq),
          HOSTS: makeKv({ "a.test": v, "a-c.test": v }).kv,
        }),
        "/installs",
      );
      expect(body).toEqual({
        topologyVersion: 1,
        installs: [
          {
            id: id("a"),
            appHost: "a.test",
            contentHost: "a-c.test",
            state: "active",
            mode,
            testHooks: false,
            topology: "shared",
          },
        ],
      });
    },
  );

  it("rejects a stale topology, cross-tenant key, missing route or unknown value", async () => {
    const sq = platformDb();
    install(sq, id("a"), {
      app_host: "a.test",
      content_host: "a-c.test",
      topology: "shared",
    });
    lifecycle(sq, id("a"), { serving_mode: "serving" });
    const v = `shared:${id("a")}`;
    for (const value of [id("a"), `shared:${id("b")}`, "junk", ""]) {
      for (const host of ["a.test", "a-c.test"]) {
        const kv = makeKv({ "a.test": v, "a-c.test": v, [host]: value });
        const r = await worker().w.fetch(
          req("/installs", {}, BEARER),
          makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: kv.kv }),
        );
        expect(r.status).toBe(500);
        expect(await r.json()).toEqual({ error: "internal" });
      }
    }
  });

  it("distinguishes an unmapped create from an unknown or foreign route even before activation", async () => {
    const sq = platformDb();
    install(sq, id("a"), {
      state: "creating",
      app_host: "a.test",
      content_host: "a-c.test",
    });
    lifecycle(sq, id("a"));
    for (const value of ["junk", "shared:", id("b")]) {
      const kv = makeKv({ "a.test": value });
      const r = await worker().w.fetch(
        req("/installs", {}, BEARER),
        makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: kv.kv }),
      );
      expect(r.status).toBe(500);
      expect(await r.json()).toEqual({ error: "internal" });
    }
  });

  it("one host null and the other set is refused by the schema, and the listing fails closed", async () => {
    const El = InventoryInstallsSchema.shape.installs.element;
    const base = {
      id: id("a"),
      state: "active",
      testHooks: false,
      mode: null,
    };
    expect(
      El.safeParse({ ...base, appHost: "a.test", contentHost: null }).success,
    ).toBe(false);
    expect(
      El.safeParse({ ...base, appHost: null, contentHost: "c.test" }).success,
    ).toBe(false);
    for (const [app_host, content_host] of [
      ["a.test", null],
      [null, "c.test"],
    ])
      await expect(
        getJson(
          makeEnv({
            PLATFORM_DB: makeDb([
              {
                install_id: id("a"),
                app_host,
                content_host,
                state: "active",
                test_hooks: 0,
              },
            ]).db,
          }),
          "/installs",
        ),
      ).rejects.toThrow("/installs: 500");
  });

  it("an empty table is an empty list", async () => {
    expect(
      await getJson(
        makeEnv({ PLATFORM_DB: sqliteD1(platformDb()) }),
        "/installs",
      ),
    ).toEqual({ topologyVersion: 1, installs: [] });
  });

  it("an unknown (NULL) test_hooks reads as true, so prodClean fails closed", async () => {
    const { db } = makeDb([
      {
        install_id: id("a"),
        app_host: "a.test",
        content_host: "c.test",
        state: "failed",
        topology: "dedicated",
        test_hooks: null,
      },
    ]);
    const body = await getJson(makeEnv({ PLATFORM_DB: db }), "/installs");
    expect(
      (body.installs as { testHooks: boolean }[]).map((i) => i.testHooks),
    ).toEqual([true]);
  });

  it("a row the schema refuses is a fixed 500, never a partial list", async () => {
    const { db } = makeDb([
      {
        install_id: "not-an-id",
        app_host: "a.test",
        content_host: "c.test",
        state: "active",
        test_hooks: 0,
      },
    ]);
    await expect(
      getJson(makeEnv({ PLATFORM_DB: db }), "/installs"),
    ).rejects.toThrow("/installs: 500");
  });

  describe("transient mode_lag vs hard integrity errors and redacted telemetry", () => {
    const captureErrors = async (fn: () => Promise<Response>) => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const res = await fn();
        const logs = spy.mock.calls.map((c) => c.map(String).join(" "));
        return { res, logs };
      } finally {
        spy.mockRestore();
      }
    };

    const assertNoSecrets = (logs: string[]) => {
      for (const line of logs) {
        expect(line).not.toMatch(/i[a-z]{11}/);
        expect(line).not.toMatch(/\.test/);
        expect(line).not.toMatch(/secret/);
      }
    };

    it("returns 503 mode_lag with redacted telemetry on delayed D1/KV mode updates and split KV modes", async () => {
      const cases: {
        name: string;
        setup: () => {
          db: ReturnType<typeof sqliteD1>;
          kv: Record<string, string>;
        };
      }[] = [
        {
          name: "D1 suspended+paused while KV still serving",
          setup: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"), {
              suspended_at: 5,
              suspend_reason: "admin",
              serving_mode: "paused",
            });
            return {
              db: sqliteD1(sq),
              kv: { "a.test": id("a"), "a-c.test": id("a") },
            };
          },
        },
        {
          name: "D1 serving_mode=serving while KV still paused (resume in flight)",
          setup: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"), { serving_mode: "serving" });
            return {
              db: sqliteD1(sq),
              kv: {
                "a.test": `paused:${id("a")}`,
                "a-c.test": `paused:${id("a")}`,
              },
            };
          },
        },
        {
          name: "D1 deleting+closed while KV still serving (delete in flight)",
          setup: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"), {
              deleted_at: 5,
              purge_at: 9,
              serving_mode: "closed",
            });
            return {
              db: sqliteD1(sq),
              kv: { "a.test": id("a"), "a-c.test": id("a") },
            };
          },
        },
        {
          name: "D1 suspended (serving_mode null) while KV still serving",
          setup: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"), {
              suspended_at: 5,
              suspend_reason: "admin",
            });
            return {
              db: sqliteD1(sq),
              kv: { "a.test": id("a"), "a-c.test": id("a") },
            };
          },
        },
        {
          name: "two-key KV split mode (app paused, content serving)",
          setup: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              topology: "shared",
            });
            lifecycle(sq, id("a"), { serving_mode: "serving" });
            return {
              db: sqliteD1(sq),
              kv: {
                "a.test": `paused:shared:${id("a")}`,
                "a-c.test": `shared:${id("a")}`,
              },
            };
          },
        },
        {
          name: "two-key KV split mode (app serving, content paused)",
          setup: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              topology: "shared",
            });
            lifecycle(sq, id("a"), { serving_mode: "serving" });
            return {
              db: sqliteD1(sq),
              kv: {
                "a.test": `shared:${id("a")}`,
                "a-c.test": `paused:shared:${id("a")}`,
              },
            };
          },
        },
      ];

      for (const tc of cases) {
        const { db, kv } = tc.setup();
        const { res, logs } = await captureErrors(() =>
          worker().w.fetch(
            req("/installs", {}, BEARER),
            makeEnv({ PLATFORM_DB: db, HOSTS: makeKv(kv).kv }),
          ),
        );
        expect(res.status, tc.name).toBe(503);
        expect(res.headers.get("cache-control"), tc.name).toBe("no-store");
        expect(await res.json(), tc.name).toEqual({ error: "mode_lag" });
        expect(logs, tc.name).toEqual(["inventory installs mode_lag"]);
        assertNoSecrets(logs);
      }
    });

    it("hard integrity errors always outrank mode_lag on another row", async () => {
      const scenarios: {
        name: string;
        cause: string;
        setup: () => {
          db: ReturnType<typeof sqliteD1>;
          kv: Record<string, string>;
        };
      }[] = [
        {
          name: "mode_lag + topology_mismatch",
          cause: "topology_mismatch",
          setup: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"), { serving_mode: "paused" });
            install(sq, id("b"), {
              app_host: "b.test",
              content_host: "b-c.test",
              topology: "shared",
            });
            lifecycle(sq, id("b"), { serving_mode: "serving" });
            return {
              db: sqliteD1(sq),
              kv: {
                "a.test": id("a"),
                "a-c.test": id("a"),
                "b.test": id("b"),
                "b-c.test": `shared:${id("b")}`,
              },
            };
          },
        },
        {
          name: "mode_lag + id_mismatch",
          cause: "id_mismatch",
          setup: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"), { serving_mode: "paused" });
            install(sq, id("b"), {
              app_host: "b.test",
              content_host: "b-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("b"), { serving_mode: "serving" });
            return {
              db: sqliteD1(sq),
              kv: {
                "a.test": id("a"),
                "a-c.test": id("a"),
                "b.test": id("b"),
                "b-c.test": id("c"),
              },
            };
          },
        },
        {
          name: "mode_lag + missing_route",
          cause: "missing_route",
          setup: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"), { serving_mode: "paused" });
            install(sq, id("b"), {
              app_host: "b.test",
              content_host: "b-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("b"), { serving_mode: "serving" });
            return {
              db: sqliteD1(sq),
              kv: {
                "a.test": id("a"),
                "a-c.test": id("a"),
                "b.test": id("b"),
              },
            };
          },
        },
      ];

      for (const s of scenarios) {
        const { db, kv } = s.setup();
        const { res, logs } = await captureErrors(() =>
          worker().w.fetch(
            req("/installs", {}, BEARER),
            makeEnv({ PLATFORM_DB: db, HOSTS: makeKv(kv).kv }),
          ),
        );
        expect(res.status, s.name).toBe(500);
        expect(await res.json(), s.name).toEqual({ error: "internal" });
        expect(logs, s.name).toEqual([`inventory installs ${s.cause}`]);
        assertNoSecrets(logs);
      }
    });

    it("logs only fixed redacted cause categories for every hard integrity failure", async () => {
      const cases: {
        cause: string;
        env: () => ReturnType<typeof makeEnv>;
      }[] = [
        {
          cause: "untracked",
          env: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            return makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: makeKv({}).kv });
          },
        },
        {
          cause: "missing_topology",
          env: () =>
            makeEnv({
              PLATFORM_DB: makeDb([
                {
                  install_id: id("a"),
                  app_host: "a.test",
                  content_host: "a-c.test",
                  state: "active",
                  test_hooks: 0,
                  topology: null,
                  version: "1.2.3",
                  serving_mode: "serving",
                },
              ]).db,
              HOSTS: makeKv({ "a.test": id("a"), "a-c.test": id("a") }).kv,
            }),
        },
        {
          cause: "unknown_route",
          env: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"));
            return makeEnv({
              PLATFORM_DB: sqliteD1(sq),
              HOSTS: makeKv({ "a.test": "junk", "a-c.test": id("a") }).kv,
            });
          },
        },
        {
          cause: "missing_route",
          env: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"));
            return makeEnv({
              PLATFORM_DB: sqliteD1(sq),
              HOSTS: makeKv({ "a.test": id("a") }).kv,
            });
          },
        },
        {
          cause: "id_mismatch",
          env: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"));
            return makeEnv({
              PLATFORM_DB: sqliteD1(sq),
              HOSTS: makeKv({ "a.test": id("a"), "a-c.test": id("b") }).kv,
            });
          },
        },
        {
          cause: "redirect_route",
          env: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"));
            return makeEnv({
              PLATFORM_DB: sqliteD1(sq),
              HOSTS: makeKv({
                "a.test": JSON.stringify({
                  id: id("a"),
                  mode: "redirect",
                  redirectTo: "docs.acme.com",
                }),
                "a-c.test": id("a"),
              }).kv,
            });
          },
        },
        {
          cause: "topology_mismatch",
          env: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              topology: "shared",
            });
            lifecycle(sq, id("a"));
            return makeEnv({
              PLATFORM_DB: sqliteD1(sq),
              HOSTS: makeKv({
                "a.test": id("a"),
                "a-c.test": `shared:${id("a")}`,
              }).kv,
            });
          },
        },
        {
          cause: "deleted_serving",
          env: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              state: "deleted",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"), { discarded_at: 5 });
            return makeEnv({
              PLATFORM_DB: sqliteD1(sq),
              HOSTS: makeKv({ "a.test": id("a"), "a-c.test": id("a") }).kv,
            });
          },
        },
        {
          cause: "missing_version",
          env: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "not-a-version",
            });
            lifecycle(sq, id("a"));
            return makeEnv({
              PLATFORM_DB: sqliteD1(sq),
              HOSTS: makeKv({ "a.test": id("a"), "a-c.test": id("a") }).kv,
            });
          },
        },
        {
          cause: "schema_invalid",
          env: () =>
            makeEnv({
              PLATFORM_DB: makeDb([
                {
                  install_id: "not-an-id",
                  app_host: "a.test",
                  content_host: "a-c.test",
                  state: "failed",
                  test_hooks: 0,
                  topology: "dedicated",
                  version: null,
                  serving_mode: null,
                },
              ]).db,
              HOSTS: makeKv({}).kv,
            }),
        },
        {
          cause: "d1_error",
          env: () =>
            makeEnv({
              PLATFORM_DB: {
                prepare(sql: string) {
                  const stmt = () => ({
                    async all() {
                      if (sql === SCHEMA_SQL)
                        return {
                          results: [
                            { name: "installs" },
                            { name: "install_lifecycle" },
                            { name: "platform_state" },
                          ],
                        };
                      throw new Error(
                        `D1 failure for ${id("a")} at secret.test`,
                      );
                    },
                    async run() {
                      return {};
                    },
                  });
                  return { bind: () => stmt(), ...stmt() };
                },
              },
            }),
        },
        {
          cause: "kv_error",
          env: () => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("a"));
            return makeEnv({
              PLATFORM_DB: sqliteD1(sq),
              HOSTS: {
                ...makeKv({}).kv,
                async get() {
                  throw new Error(`KV failure for ${id("a")} at secret.test`);
                },
              },
            });
          },
        },
        {
          cause: "unexpected",
          env: () =>
            makeEnv({
              PLATFORM_DB: {
                prepare() {
                  const stmt = () => ({
                    async all() {
                      throw new Error(
                        `schemaCheck failure for ${id("a")} at secret.test`,
                      );
                    },
                    async run() {
                      return {};
                    },
                  });
                  return { bind: () => stmt(), ...stmt() };
                },
              },
            }),
        },
      ];

      for (const tc of cases) {
        const { res, logs } = await captureErrors(() =>
          worker().w.fetch(req("/installs", {}, BEARER), tc.env()),
        );
        expect(res.status, tc.cause).toBe(500);
        expect(await res.json(), tc.cause).toEqual({ error: "internal" });
        expect(logs, tc.cause).toEqual([`inventory installs ${tc.cause}`]);
        assertNoSecrets(logs);
      }
    });

    it("handles staging-scale inventory (~1,750 rows, ~1,715 deleted, >3,100 distinct hosts across >=32 KV chunks)", async () => {
      const sq = platformDb();
      const kvEntries: Record<string, string> = {};
      const makeId = (n: number) => `i${String(n).padStart(11, "0")}`;
      // 1,715 deleted installs (3,430 distinct host keys, all unmapped in KV)
      for (let i = 0; i < 1715; i++) {
        const instId = makeId(i);
        install(sq, instId, {
          app_host: `d${i}.test`,
          content_host: `d${i}-c.test`,
          state: "deleted",
        });
        lifecycle(sq, instId, { discarded_at: 5 });
      }
      // 35 active installs (70 distinct host keys, all mapped in KV)
      for (let i = 1715; i < 1750; i++) {
        const instId = makeId(i);
        install(sq, instId, {
          app_host: `a${i}.test`,
          content_host: `a${i}-c.test`,
          version: "1.2.3",
        });
        lifecycle(sq, instId, { serving_mode: "serving" });
        kvEntries[`a${i}.test`] = instId;
        kvEntries[`a${i}-c.test`] = instId;
      }

      // Clean read across 35 KV bulk chunks (3,500 distinct hosts / 100 per chunk)
      const kvClean = makeKv(kvEntries);
      const okRes = await worker().w.fetch(
        req("/installs", {}, BEARER),
        makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: kvClean.kv }),
      );
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as { installs: unknown[] };
      expect(okBody.installs).toHaveLength(1750);
      expect(kvClean.calls.get).toBe(35);

      // Delayed mode update on one active install -> 503 mode_lag
      const kvLag = makeKv({
        ...kvEntries,
        "a1749.test": `paused:${makeId(1749)}`,
        "a1749-c.test": `paused:${makeId(1749)}`,
      });
      const lag = await captureErrors(() =>
        worker().w.fetch(
          req("/installs", {}, BEARER),
          makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: kvLag.kv }),
        ),
      );
      expect(lag.res.status).toBe(503);
      expect(await lag.res.json()).toEqual({ error: "mode_lag" });
      expect(lag.logs).toEqual(["inventory installs mode_lag"]);
      assertNoSecrets(lag.logs);

      // Deleted install still serving in KV -> still detected as 500 deleted_serving
      const kvDeletedServing = makeKv({
        ...kvEntries,
        "d42.test": makeId(42),
        "d42-c.test": makeId(42),
      });
      const delSrv = await captureErrors(() =>
        worker().w.fetch(
          req("/installs", {}, BEARER),
          makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: kvDeletedServing.kv }),
        ),
      );
      expect(delSrv.res.status).toBe(500);
      expect(await delSrv.res.json()).toEqual({ error: "internal" });
      expect(delSrv.logs).toEqual(["inventory installs deleted_serving"]);
      assertNoSecrets(delSrv.logs);
    });

    it("rejects malformed/non-array or explicitly failed D1 reads as 500 d1_error while preserving empty 200", async () => {
      const schemaOk = {
        results: [
          { name: "installs" },
          { name: "install_lifecycle" },
          { name: "platform_state" },
        ],
      };
      const dbWith = (untrackedRes: unknown, installsRes: unknown) => ({
        prepare(sql: string) {
          const stmt = () => ({
            async all() {
              if (sql === SCHEMA_SQL) return schemaOk;
              if (sql === UNTRACKED_SQL) return untrackedRes;
              if (sql === INSTALLS_SQL) return installsRes;
              return { results: [] };
            },
            async run() {
              return {};
            },
          });
          return { bind: () => stmt(), ...stmt() };
        },
      });

      const badCases: {
        name: string;
        untrackedRes: unknown;
        installsRes: unknown;
      }[] = [
        {
          name: "UNTRACKED_SQL returns {}",
          untrackedRes: {},
          installsRes: { success: true, results: [] },
        },
        {
          name: "UNTRACKED_SQL returns { success: false, results: [] }",
          untrackedRes: { success: false, results: [] },
          installsRes: { success: true, results: [] },
        },
        {
          name: "INSTALLS_SQL returns {}",
          untrackedRes: { success: true, results: [] },
          installsRes: {},
        },
        {
          name: "INSTALLS_SQL returns { success: false, results: [] }",
          untrackedRes: { success: true, results: [] },
          installsRes: { success: false, results: [] },
        },
      ];

      for (const tc of badCases) {
        const { res, logs } = await captureErrors(() =>
          worker().w.fetch(
            req("/installs", {}, BEARER),
            makeEnv({
              PLATFORM_DB: dbWith(tc.untrackedRes, tc.installsRes) as never,
              HOSTS: makeKv({}).kv,
            }),
          ),
        );
        expect(res.status, tc.name).toBe(500);
        expect(await res.json(), tc.name).toEqual({ error: "internal" });
        expect(logs, tc.name).toEqual(["inventory installs d1_error"]);
        assertNoSecrets(logs);
      }

      // Real empty DB ({ success: true, results: [] }) remains valid 200 empty list.
      const ok = await worker().w.fetch(
        req("/installs", {}, BEARER),
        makeEnv({
          PLATFORM_DB: dbWith(
            { success: true, results: [] },
            { success: true, results: [] },
          ) as never,
          HOSTS: makeKv({}).kv,
        }),
      );
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ topologyVersion: 1, installs: [] });
    });

    it("returns 503 mode_lag for mid-purge split KV key on deleting/deleted installs with closed/unmapped serving_mode", async () => {
      for (const state of ["deleting", "deleted"] as const) {
        for (const serving_mode of ["closed", "unmapped"] as const) {
          for (const dir of ["app_missing", "content_missing"] as const) {
            for (const topology of ["dedicated", "shared"] as const) {
              const label = `${state} serving_mode=${String(serving_mode)} ${dir} ${topology}`;
              const sq = platformDb();
              install(sq, id("a"), {
                app_host: "a.test",
                content_host: "a-c.test",
                topology,
                state: state === "deleted" ? "deleted" : "active",
              });
              lifecycle(sq, id("a"), {
                ...(state === "deleting"
                  ? { deleted_at: 5, purge_at: 9 }
                  : { discarded_at: 5 }),
                serving_mode,
              });
              const closedVal =
                topology === "shared"
                  ? `closed:shared:${id("a")}`
                  : `closed:${id("a")}`;
              const kv: Record<string, string> =
                dir === "app_missing"
                  ? { "a-c.test": closedVal }
                  : { "a.test": closedVal };
              const { res, logs } = await captureErrors(() =>
                worker().w.fetch(
                  req("/installs", {}, BEARER),
                  makeEnv({ PLATFORM_DB: sqliteD1(sq), HOSTS: makeKv(kv).kv }),
                ),
              );
              expect(res.status, label).toBe(503);
              expect(res.headers.get("cache-control"), label).toBe("no-store");
              expect(await res.json(), label).toEqual({ error: "mode_lag" });
              expect(logs, label).toEqual(["inventory installs mode_lag"]);
              assertNoSecrets(logs);
            }
          }
        }
      }
    });

    it("preserves hard 500 missing_route for split KV keys on non-purge states, active/null serving_mode, or non-closed remaining route", async () => {
      const cases: {
        name: string;
        db: ReturnType<typeof makeDb>["db"] | ReturnType<typeof sqliteD1>;
        kv: Record<string, string>;
      }[] = [];

      const bothDirs = (
        namePrefix: string,
        db: ReturnType<typeof makeDb>["db"] | ReturnType<typeof sqliteD1>,
        val: string,
      ) => {
        cases.push(
          { name: `${namePrefix} (app missing)`, db, kv: { "a-c.test": val } },
          {
            name: `${namePrefix} (content missing)`,
            db,
            kv: { "a.test": val },
          },
        );
      };

      // provisioning with one null + one route (both directions)
      {
        const sq = platformDb();
        install(sq, id("a"), {
          app_host: "a.test",
          content_host: "a-c.test",
          state: "creating",
        });
        lifecycle(sq, id("a"));
        job(sq, id("a"), { status: "running" });
        bothDirs("provisioning closed", sqliteD1(sq), `closed:${id("a")}`);
        bothDirs("provisioning serving", sqliteD1(sq), id("a"));
      }

      // active with one null + one route (both directions)
      {
        const sq = platformDb();
        install(sq, id("a"), {
          app_host: "a.test",
          content_host: "a-c.test",
          version: "1.2.3",
        });
        lifecycle(sq, id("a"), { serving_mode: "serving" });
        bothDirs("active serving", sqliteD1(sq), id("a"));
        bothDirs("active closed", sqliteD1(sq), `closed:${id("a")}`);
      }

      // suspended with one null + one route (both directions)
      {
        const sq = platformDb();
        install(sq, id("a"), {
          app_host: "a.test",
          content_host: "a-c.test",
          version: "1.2.3",
        });
        lifecycle(sq, id("a"), {
          suspended_at: 5,
          suspend_reason: "admin",
          serving_mode: "paused",
        });
        bothDirs("suspended paused", sqliteD1(sq), `paused:${id("a")}`);
        bothDirs("suspended closed", sqliteD1(sq), `closed:${id("a")}`);
      }

      // deleting / deleted with serving_mode = "serving", "paused", or null
      for (const state of ["deleting", "deleted"] as const) {
        for (const serving_mode of ["serving", "paused", null] as const) {
          const sq = platformDb();
          install(sq, id("a"), {
            app_host: "a.test",
            content_host: "a-c.test",
            state: state === "deleted" ? "deleted" : "active",
          });
          lifecycle(sq, id("a"), {
            ...(state === "deleting"
              ? { deleted_at: 5, purge_at: 9 }
              : { discarded_at: 5 }),
            serving_mode,
          });
          bothDirs(
            `${state} serving_mode=${String(serving_mode)}`,
            sqliteD1(sq),
            `closed:${id("a")}`,
          );
        }
      }

      // deleting with one null + one serving or paused route
      {
        const sq = platformDb();
        install(sq, id("a"), {
          app_host: "a.test",
          content_host: "a-c.test",
        });
        lifecycle(sq, id("a"), {
          deleted_at: 5,
          purge_at: 9,
          serving_mode: "closed",
        });
        bothDirs("deleting serving route", sqliteD1(sq), id("a"));
        bothDirs("deleting paused route", sqliteD1(sq), `paused:${id("a")}`);
      }

      // deleted with one null + one paused route
      {
        const sq = platformDb();
        install(sq, id("a"), {
          app_host: "a.test",
          content_host: "a-c.test",
          state: "deleted",
        });
        lifecycle(sq, id("a"), { discarded_at: 5, serving_mode: "closed" });
        bothDirs("deleted paused route", sqliteD1(sq), `paused:${id("a")}`);
      }

      for (const tc of cases) {
        const { res, logs } = await captureErrors(() =>
          worker().w.fetch(
            req("/installs", {}, BEARER),
            makeEnv({ PLATFORM_DB: tc.db, HOSTS: makeKv(tc.kv).kv }),
          ),
        );
        expect(res.status, tc.name).toBe(500);
        expect(await res.json(), tc.name).toEqual({ error: "internal" });
        expect(logs, tc.name).toEqual(["inventory installs missing_route"]);
        assertNoSecrets(logs);
      }
    });

    it("preserves hard 500 deleted_serving, id_mismatch, redirect_route, topology_mismatch, and half-null DB host on split KV keys", async () => {
      const cases: {
        name: string;
        cause: string;
        db: ReturnType<typeof makeDb>["db"] | ReturnType<typeof sqliteD1>;
        kv: Record<string, string>;
      }[] = [];

      // deleted + one null + one serving route -> deleted_serving (both directions)
      {
        const sq = platformDb();
        install(sq, id("a"), {
          app_host: "a.test",
          content_host: "a-c.test",
          state: "deleted",
        });
        lifecycle(sq, id("a"), { discarded_at: 5, serving_mode: "closed" });
        cases.push(
          {
            name: "deleted_serving (app missing, content serving)",
            cause: "deleted_serving",
            db: sqliteD1(sq),
            kv: { "a-c.test": id("a") },
          },
          {
            name: "deleted_serving (app serving, content missing)",
            cause: "deleted_serving",
            db: sqliteD1(sq),
            kv: { "a.test": id("a") },
          },
        );
      }

      // deleting + single present route with wrong installId -> id_mismatch (both directions)
      {
        const sq = platformDb();
        install(sq, id("a"), {
          app_host: "a.test",
          content_host: "a-c.test",
        });
        lifecycle(sq, id("a"), {
          deleted_at: 5,
          purge_at: 9,
          serving_mode: "closed",
        });
        cases.push(
          {
            name: "deleting id_mismatch (app missing)",
            cause: "id_mismatch",
            db: sqliteD1(sq),
            kv: { "a-c.test": `closed:${id("b")}` },
          },
          {
            name: "deleting id_mismatch (content missing)",
            cause: "id_mismatch",
            db: sqliteD1(sq),
            kv: { "a.test": `closed:${id("b")}` },
          },
        );
      }

      // deleting/deleted + single present redirect route -> redirect_route (both directions)
      for (const state of ["deleting", "deleted"] as const) {
        const sq = platformDb();
        install(sq, id("a"), {
          app_host: "a.test",
          content_host: "a-c.test",
          state: state === "deleted" ? "deleted" : "active",
        });
        lifecycle(sq, id("a"), {
          ...(state === "deleting"
            ? { deleted_at: 5, purge_at: 9 }
            : { discarded_at: 5 }),
          serving_mode: "closed",
        });
        const redirectVal = JSON.stringify({
          id: id("a"),
          mode: "redirect",
          redirectTo: "docs.acme.com",
        });
        cases.push(
          {
            name: `${state} redirect_route (app missing)`,
            cause: "redirect_route",
            db: sqliteD1(sq),
            kv: { "a-c.test": redirectVal },
          },
          {
            name: `${state} redirect_route (content missing)`,
            cause: "redirect_route",
            db: sqliteD1(sq),
            kv: { "a.test": redirectVal },
          },
        );
      }

      // deleting/deleted + single present route with wrong topology -> topology_mismatch (both directions)
      for (const state of ["deleting", "deleted"] as const) {
        const sq = platformDb();
        install(sq, id("a"), {
          app_host: "a.test",
          content_host: "a-c.test",
          topology: "shared",
          state: state === "deleted" ? "deleted" : "active",
        });
        lifecycle(sq, id("a"), {
          ...(state === "deleting"
            ? { deleted_at: 5, purge_at: 9 }
            : { discarded_at: 5 }),
          serving_mode: "closed",
        });
        cases.push(
          {
            name: `${state} topology_mismatch (app missing)`,
            cause: "topology_mismatch",
            db: sqliteD1(sq),
            kv: { "a-c.test": `closed:${id("a")}` },
          },
          {
            name: `${state} topology_mismatch (content missing)`,
            cause: "topology_mismatch",
            db: sqliteD1(sq),
            kv: { "a.test": `closed:${id("a")}` },
          },
        );
      }

      // One DB hostname null (app_host = null or content_host = null) -> hard 500
      for (const [app_host, content_host, kv] of [
        ["a.test", null, { "a.test": `closed:${id("a")}` }],
        [null, "a-c.test", { "a-c.test": `closed:${id("a")}` }],
      ] as const) {
        cases.push({
          name: `half-null DB host (app_host=${String(app_host)}, content_host=${String(content_host)})`,
          cause: "missing_route",
          db: makeDb([
            {
              install_id: id("a"),
              app_host,
              content_host,
              state: "deleted",
              test_hooks: 0,
              topology: "dedicated",
              version: null,
              serving_mode: "closed",
            },
          ]).db,
          kv: { ...kv },
        });
      }

      for (const tc of cases) {
        const { res, logs } = await captureErrors(() =>
          worker().w.fetch(
            req("/installs", {}, BEARER),
            makeEnv({ PLATFORM_DB: tc.db, HOSTS: makeKv(tc.kv).kv }),
          ),
        );
        expect(res.status, tc.name).toBe(500);
        expect(await res.json(), tc.name).toEqual({ error: "internal" });
        expect(logs, tc.name).toEqual([`inventory installs ${tc.cause}`]);
        assertNoSecrets(logs);
      }
    });

    it("hard-error precedence outranks mid-purge split mode_lag on another row", async () => {
      const scenarios: {
        name: string;
        cause: string;
        db: ReturnType<typeof makeDb>["db"] | ReturnType<typeof sqliteD1>;
        kv: Record<string, string>;
      }[] = [
        {
          name: "split purge mode_lag + missing_route",
          cause: "missing_route",
          db: (() => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              state: "deleted",
            });
            lifecycle(sq, id("a"), { discarded_at: 5, serving_mode: "closed" });
            install(sq, id("b"), {
              app_host: "b.test",
              content_host: "b-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("b"), { serving_mode: "serving" });
            return sqliteD1(sq);
          })(),
          kv: {
            "a.test": `closed:${id("a")}`,
            "b.test": id("b"),
          },
        },
        {
          name: "split purge mode_lag + id_mismatch",
          cause: "id_mismatch",
          db: (() => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
            });
            lifecycle(sq, id("a"), {
              deleted_at: 5,
              purge_at: 9,
              serving_mode: "closed",
            });
            install(sq, id("b"), {
              app_host: "b.test",
              content_host: "b-c.test",
              version: "1.2.3",
            });
            lifecycle(sq, id("b"), { serving_mode: "serving" });
            return sqliteD1(sq);
          })(),
          kv: {
            "a-c.test": `closed:${id("a")}`,
            "b.test": id("b"),
            "b-c.test": id("c"),
          },
        },
        {
          name: "split purge mode_lag + topology_mismatch",
          cause: "topology_mismatch",
          db: (() => {
            const sq = platformDb();
            install(sq, id("a"), {
              app_host: "a.test",
              content_host: "a-c.test",
              state: "deleted",
            });
            lifecycle(sq, id("a"), {
              discarded_at: 5,
              serving_mode: "unmapped",
            });
            install(sq, id("b"), {
              app_host: "b.test",
              content_host: "b-c.test",
              topology: "shared",
            });
            lifecycle(sq, id("b"), { serving_mode: "serving" });
            return sqliteD1(sq);
          })(),
          kv: {
            "a.test": `closed:${id("a")}`,
            "b.test": id("b"),
            "b-c.test": `shared:${id("b")}`,
          },
        },
        {
          name: "split purge mode_lag + schema_invalid",
          cause: "schema_invalid",
          db: makeDb([
            {
              install_id: id("a"),
              app_host: "a.test",
              content_host: "a-c.test",
              state: "deleted",
              test_hooks: 0,
              topology: "dedicated",
              version: null,
              serving_mode: "closed",
            },
            {
              install_id: "not-an-id",
              app_host: "b.test",
              content_host: "b-c.test",
              state: "failed",
              test_hooks: 0,
              topology: "dedicated",
              version: null,
              serving_mode: null,
            },
          ]).db,
          kv: {
            "a-c.test": `closed:${id("a")}`,
          },
        },
      ];

      for (const s of scenarios) {
        const { res, logs } = await captureErrors(() =>
          worker().w.fetch(
            req("/installs", {}, BEARER),
            makeEnv({ PLATFORM_DB: s.db, HOSTS: makeKv(s.kv).kv }),
          ),
        );
        expect(res.status, s.name).toBe(500);
        expect(await res.json(), s.name).toEqual({ error: "internal" });
        expect(logs, s.name).toEqual([`inventory installs ${s.cause}`]);
        assertNoSecrets(logs);
      }
    });
  });
});
