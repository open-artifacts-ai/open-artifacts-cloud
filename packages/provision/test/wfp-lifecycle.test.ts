import { describe, expect, it, vi } from "vitest";
import { D1MalformedResponseError } from "../src/cf.js";
import { epochBumpSql } from "../src/metadata.js";
import { type Env, registryKey } from "../src/names.js";
import { canonicalJson } from "../src/platform.js";
import {
  DoStepRequired,
  LostLease,
  ProdLocked,
  ProvisionRefused,
  provisionErrorCode,
} from "../src/wfp.js";
import type { FakeCf as Fake } from "./fake-cf.js";

import {
  introducedClasses,
  migrationsThrough,
  streamHubReleases,
} from "./fixtures/streamhub-releases.js";

const H = vi.hoisted(() => ({ SENSITIVE: new Set<string>() }));
const G = vi.hoisted(() => ({
  PROD_UNLOCKED: true,
  ALLOW_ACCOUNT_TARGET: true,
  RELEASE_PUBKEY: { staging: "", prod: "" } as Record<string, string>,
  FLOOR_MIN_SEQ: { staging: 1, prod: 1 } as Record<string, number>,
}));
const FSW = vi.hoisted(() => ({ WRITES: [] as string[] }));
vi.mock("node:fs", async (orig) =>
  (await import("./wfp-lifecycle-mocks.ts")).recordWrites(
    await orig(),
    FSW.WRITES,
  ),
);
vi.mock("../src/internal/gates.js", async (orig) =>
  (await import("./wfp-lifecycle-mocks.ts")).wrapGates(await orig(), G),
);
vi.mock("@oa/shared", async (orig) =>
  (await import("./wfp-lifecycle-mocks.ts")).wrapShared(
    await orig(),
    H.SENSITIVE,
  ),
);

import {
  BASE_TAG,
  BASE_TEMPLATE,
  CODES,
  callsTo,
  enc,
  epochOf,
  FOREIGN_TAG,
  fails,
  HOOK_VARS,
  initLifecycleHarness,
  input,
  keep,
  LEDGER_TAG,
  metaOf,
  modulesText,
  NEW_MIGRATION,
  NOW,
  OWNER,
  probes,
  type S,
  SERVER_MIGRATIONS,
  setup,
  signFloor,
  TS,
  TS_NEXT,
  unhealthyAt,
  uploads,
  V25_TAG,
} from "./wfp-lifecycle-harness.ts";

initLifecycleHarness(H.SENSITIVE, G);

describe("create stores per-version metadata", () => {
  it("each successful upload stores the rendered metadata (no secret values) keyed by install and version", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const st = s.stored(inst.id, "0.23.0");
    expect(st).toBeDefined();
    expect(st?.do_migration_tag).toBe(BASE_TAG);
    const m = JSON.parse(st?.metadata as string);
    expect(m.main_module).toBe("index.js");
    expect(m.compatibility_date).toBe(BASE_TEMPLATE.compatibility_date);
    expect(m.tags).toEqual([inst.id, "v0.23.0"]);
    expect(m.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(m.assets.jwt).toBeUndefined();
    expect(m.migrations).toBeUndefined();
    expect(
      m.bindings.filter((b: { type: string }) => b.type.startsWith("secret")),
    ).toEqual([]);
    expect(JSON.parse(st?.vars as string)).toEqual({});
  });
});

describe("fix round 1: create writes install_versions and vars for every new install", () => {
  it("every create (fresh, hooks, codes on, resumed after a failed upload) leaves an install_versions row and installs.vars", async () => {
    const s = setup();
    const made = [
      keep(await s.p.create(input("one"))),
      keep(await s.p.create(input("two", { vars: CODES }))),
      keep(
        await s.p.create(
          input("red", { testHooks: true, bundle: "redline", vars: HOOK_VARS }),
        ),
      ),
    ];
    s.fake.inject((m, p) => m === "PUT" && /\/scripts\/oa-s-[^/]+$/.test(p));
    await fails(s.p.create(input("resumed")));
    made.push(keep(await s.p.create(input("resumed"))));
    const varsOf = [{}, CODES, HOOK_VARS, {}];
    made.forEach((inst, k) => {
      const st = s.stored(inst.id, "0.23.0");
      expect(st, inst.slug).toBeDefined();
      expect(JSON.parse(st?.vars as string)).toEqual(varsOf[k]);
      expect(JSON.parse(s.row(inst.id).vars)).toEqual(varsOf[k]);
    });
    expect(
      s.db().prepare("SELECT count(*) AS n FROM install_versions").get(),
    ).toEqual({ n: 4 });
  });

  it("an upgrade of a row without its install_versions row is refused with a clear message, before any write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.db().prepare("DELETE FROM install_versions").run();
    const w = s.fake.writes().length;
    const e = await fails(s.p.upgrade(inst.id, "0.24.0"));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(
      /no stored metadata for 0\.23\.0.*created before per-version metadata/,
    );
    expect(s.fake.writes().length).toBe(w);
  });
});

describe("upgrade", () => {
  it("upgrade applies only new migrations and keeps bindings", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const before = s.scriptOf(inst.id);
    const secretsBefore = new Map(before?.secrets);
    const from = s.fake.log.length;
    const r = keep(await s.p.upgrade(inst.id, "0.24.2"));
    expect(r).toEqual({
      id: inst.id,
      from: "0.23.0",
      to: "0.24.2",
      ok: true,
      rolledBack: false,
    });
    // Only the new migration file ran against the install's D1.
    const applied = s
      .installDb(inst.id)
      .prepare("SELECT name FROM d1_migrations ORDER BY id")
      .all()
      .map((x) => (x as { name: string }).name);
    expect(applied).toEqual([...SERVER_MIGRATIONS, NEW_MIGRATION.name]);
    const migCalls = s.fake.raw
      .slice(from)
      .filter((x) => x.body.includes("INSERT INTO d1_migrations"));
    expect(migCalls).toHaveLength(1);
    expect(migCalls[0]?.body).toContain(NEW_MIGRATION.name);
    // One upload: keep_bindings, no secret value, no migrations (same tag).
    const up = uploads(s.fake, from);
    expect(up).toHaveLength(1);
    const meta = metaOf(up[0]?.body as string);
    expect(meta.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(
      meta.bindings.filter((b: { type: string }) => b.type === "secret_text"),
    ).toEqual([]);
    expect(meta.migrations).toBeUndefined();
    expect(meta.tags).toEqual([inst.id, "v0.24.2"]);
    expect(s.scriptOf(inst.id)?.secrets).toEqual(secretsBefore);
    expect(modulesText(s, inst.id)).toContain("0.24.2");
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.2",
      previous_version: "0.23.0",
      do_migration_tag: BASE_TAG,
      lease: null,
    });
    expect(s.stored(inst.id, "0.24.2")).toBeDefined();
    expect(s.audit(inst.id)).toEqual(
      expect.arrayContaining(["upgrade.start", "upgrade.done"]),
    );
  });

  it("a failed healthcheck after upgrade stays on the new version and reports forward-fix, leaving other installs alone (#1106)", async () => {
    const s = setup();
    const a = keep(await s.p.create(input("alpha")));
    const b = keep(await s.p.create(input("beta")));
    const bUploads = s.scriptOf(b.id)?.uploads;
    unhealthyAt(s, "0.24.2");
    const aUploads = s.scriptOf(a.id)?.uploads ?? 0;
    const r = keep(await s.p.upgrade(a.id, "0.24.2"));
    expect(r).toMatchObject({
      id: a.id,
      from: "0.23.0",
      to: "0.24.2",
      ok: false,
      rolledBack: false,
      forwardFix: true,
    });
    expect(r.reason).toMatch(/healthz/);
    // Only the upgrade's own upload: the old code is never put back.
    expect(s.scriptOf(a.id)?.uploads).toBe(aUploads + 1);
    expect(modulesText(s, a.id)).toContain("0.24.2");
    expect(s.row(a.id)).toMatchObject({
      state: "active",
      version: "0.24.2",
      previous_version: "0.23.0",
    });
    expect(s.audit(a.id)).toEqual(
      expect.arrayContaining(["upgrade.failed", "upgrade.forward_fix"]),
    );
    expect(s.audit(a.id)).not.toContain("rollback.done");
    // 0.24.2 carries a D1 migration: code and schema still match.
    expect(
      s
        .installDb(a.id)
        .prepare("SELECT name FROM d1_migrations WHERE name = ?")
        .get(NEW_MIGRATION.name),
    ).toBeDefined();
    expect(s.scriptOf(b.id)?.uploads).toBe(bUploads);
    expect(s.row(b.id)).toMatchObject({ version: "0.23.0", state: "active" });
  });

  it("H-DR: upgrade and rollback keep the broker and directory registry entries equal", async () => {
    const s = setup();
    const p = s.mk({ brokerEnabled: true });
    const inst = keep(await p.create(input()));
    const raw = s.fake.kvValues(s.regId).get(registryKey(inst.id)) as string;
    expect(raw).toBeTruthy();
    const up = keep(
      await s.mk({ brokerEnabled: true }).upgrade(inst.id, "0.24.0"),
    );
    expect(up).toMatchObject({ ok: true });
    expect(s.fake.kvValues(s.regId).get(registryKey(inst.id))).toBe(raw);
    expect(s.fake.kvValues(s.dirId).get(registryKey(inst.id))).toBe(raw);
    keep(await s.mk({ brokerEnabled: true }).rollback(inst.id));
    expect(s.fake.kvValues(s.dirId).get(registryKey(inst.id))).toBe(
      s.fake.kvValues(s.regId).get(registryKey(inst.id)),
    );
    expect((await s.p.status(inst.id)).registryDrift).toBeNull();
  });

  it("upgrade to an older version, or to the installed one, is refused before any write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const w = s.fake.writes().length;
    const older = await fails(s.p.upgrade(inst.id, "0.22.0"));
    expect(older).toBeInstanceOf(ProvisionRefused);
    expect(older.message).toMatch(/downgrade/);
    expect(provisionErrorCode(older)).toBe("downgrade_refused");
    const same = await fails(s.p.upgrade(inst.id, "0.23.0"));
    expect(same.message).toMatch(/already at 0\.23\.0/);
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("an upgrade whose release adds a DO class and binds it in the same version succeeds by default via automated two-step upload (and legacy autoTwoStepDoUpload: false refuses)", async () => {
    const s = setup();
    s.fake.enforceDoClassBeforeBind = true;
    const inst = keep(await s.p.create(input()));
    // Legacy opt-out still refuses pre-flight without writes.
    const w = s.fake.writes().length;
    const e = await fails(
      s.mk({ autoTwoStepDoUpload: false }).upgrade(inst.id, "0.26.0"),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/Ledger/);
    expect(e.message).toMatch(/one release before/);
    expect(s.fake.writes().length).toBe(w);
    // Default WfpProvisioner upgrades directly via automated two-step upload.
    const r = keep(await s.p.upgrade(inst.id, "0.26.0"));
    expect(r.ok).toBe(true);
    expect(s.row(inst.id)).toMatchObject({
      version: "0.26.0",
      do_migration_tag: LEDGER_TAG,
    });
  });

  it("#1343 (legacy opt-out): the DO rule's refusal names the install and the release to step through first", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const all = Object.keys(s.rel.st.specs);
    let listed = 0;
    const p = s.mk({
      autoTwoStepDoUpload: false,
      releaseVersions: async () => {
        listed++;
        return all;
      },
    });
    const w = s.fake.writes().length;
    const e = await fails(p.upgrade(inst.id, "0.26.0"));
    expect(e).toBeInstanceOf(DoStepRequired);
    expect(provisionErrorCode(e)).toBe("do_step_required");
    expect((e as DoStepRequired).step).toBe("0.25.0");
    // 0.24.x take the live tag but leave 0.26.0 refused; 0.28.0 is above it.
    expect(e.message).toMatch(
      new RegExp(`^install ${inst.id}: upgrade it to 0\\.25\\.0 first; `),
    );
    expect(e.message).toMatch(/Ledger/);
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({ version: "0.23.0", lease: null });
    // The named step, then the release: the normal path, with no listing.
    listed = 0;
    expect(keep(await p.upgrade(inst.id, "0.25.0")).ok).toBe(true);
    expect(keep(await p.upgrade(inst.id, "0.26.0")).ok).toBe(true);
    expect(listed).toBe(0);
    expect(s.row(inst.id)).toMatchObject({
      version: "0.26.0",
      do_migration_tag: LEDGER_TAG,
    });
  });

  it("#1343 (legacy opt-out): with no release to step through, or no listing, the refusal still names the install", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const none = await fails(
      s
        .mk({
          autoTwoStepDoUpload: false,
          releaseVersions: async () => ["0.24.0", "0.24.2", "0.26.0"],
        })
        .upgrade(inst.id, "0.26.0"),
    );
    expect(none.message).toMatch(
      new RegExp(`^install ${inst.id}: this release adds Durable Object`),
    );
    expect(none.message).not.toMatch(/first;/);
    expect(provisionErrorCode(none)).toBe("do_step_required");
    expect((none as DoStepRequired).step).toBeNull();
    const down = await fails(
      s
        .mk({
          autoTwoStepDoUpload: false,
          releaseVersions: async () => {
            throw new Error("r2 down");
          },
        })
        .upgrade(inst.id, "0.26.0"),
    );
    expect(provisionErrorCode(down)).toBe("do_step_required");
    expect((down as DoStepRequired).step).toBeNull();
    expect(down.message).toMatch(new RegExp(`^install ${inst.id}: `));
  });

  it("#1343 (legacy opt-out): of two releases the install could step through, the newer is named", async () => {
    // 0.25.5 adds Ledger unbound too, so 0.25.0 and 0.25.5 both qualify.
    const s = setup({ specs: { "0.25.5": V25_TAG } });
    const inst = keep(await s.p.create(input()));
    const all = Object.keys(s.rel.st.specs);
    const e = await fails(
      s
        .mk({ autoTwoStepDoUpload: false, releaseVersions: async () => all })
        .upgrade(inst.id, "0.26.0"),
    );
    expect((e as DoStepRequired).step).toBe("0.25.5");
    expect(e.message).toMatch(
      new RegExp(`^install ${inst.id}: upgrade it to 0\\.25\\.5 first; `),
    );
  });

  it("#1427: an install on v3 upgrading to the real template succeeds by default via two-step DO upload (and legacy opt-out still refuses)", async () => {
    const liveV3 = introducedClasses(migrationsThrough(BASE_TEMPLATE, "v3"));
    const bindings = BASE_TEMPLATE.durable_objects.bindings as {
      class_name: string;
    }[];
    const missing = bindings
      .map((b) => b.class_name)
      .filter((cls) => !liveV3.has(cls));
    expect(missing).toEqual(expect.arrayContaining(["BusHub", "DocRoom"]));
    const s = setup();
    s.fake.enforceDoClassBeforeBind = true;
    const inst = keep(await s.p.create(input()));
    s.db()
      .prepare("UPDATE installs SET do_migration_tag = 'v3' WHERE id = ?")
      .run(inst.id);
    const script = s.scriptOf(inst.id);
    if (script) {
      script.migrationTag = "v3";
      for (const cls of missing) script.migratedClasses.delete(cls);
    }
    const w = s.fake.writes().length;
    const from = s.fake.log.length;
    const e = await fails(
      s.mk({ autoTwoStepDoUpload: false }).upgrade(inst.id, "0.24.0"),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    // #1343: the legacy DO rule's refusal is do_step_required.
    expect(e.code).toBe("do_step_required");
    const named = e.message.match(
      /adds Durable Object class (.+) and binds it.*upgrade first to a release that adds it unbound/,
    )?.[1];
    expect(named?.split(", ").sort()).toEqual(missing.sort());
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });

    // Default WfpProvisioner upgrades directly from v3 via Step A + Step B.
    const upFrom = s.fake.log.length;
    const r = keep(await s.p.upgrade(inst.id, "0.24.0"));
    expect(r.ok).toBe(true);
    expect(uploads(s.fake, upFrom).map((u) => u.status)).toEqual([200, 200]);
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.0",
      do_migration_tag: BASE_TAG,
      lease: null,
    });
  });

  it("#1315: a v5 install upgrades directly to StreamHub via default two-step DO upload (legacy opt-out still requires bridge)", async () => {
    const { v5, bridge, bound } = streamHubReleases(BASE_TEMPLATE);
    const s = setup({
      specs: {
        "0.23.0": { template: v5 },
        "0.24.0": { template: bridge },
        "0.25.0": { template: bound },
      },
    });
    const p = s.mk({
      autoTwoStepDoUpload: false,
      releaseVersions: async () => ["0.24.0", "0.25.0"],
    });
    const { id } = keep(await p.create(input()));
    const before = s.row(id);
    expect(before).toMatchObject({
      state: "active",
      lease: null,
      do_migration_tag: "v5",
    });
    expect(s.scriptOf(id)?.migrationTag).toBe("v5");
    const from = s.fake.log.length;
    const writes = s.fake.writes().length;

    const error = await fails(p.upgrade(id, "0.25.0"));
    expect(error).toBeInstanceOf(DoStepRequired);
    expect(error).toMatchObject({ code: "do_step_required", step: "0.24.0" });
    expect(error.message).toContain("upgrade it to 0.24.0 first");
    expect(error.message).toContain("StreamHub");
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(s.fake.writes()).toHaveLength(writes);
    expect(s.row(id)).toEqual(before);

    expect(keep(await p.upgrade(id, "0.24.0")).ok).toBe(true);
    expect(s.row(id)).toMatchObject({
      version: "0.24.0",
      do_migration_tag: "v6",
    });
    expect(s.scriptOf(id)?.migrationTag).toBe("v6");
    const afterBridge = s.fake.log.length;
    expect(keep(await p.upgrade(id, "0.25.0")).ok).toBe(true);
    expect(s.row(id)).toMatchObject({
      version: "0.25.0",
      do_migration_tag: "v6",
    });
    const [upload] = uploads(s.fake, afterBridge);
    expect(metaOf(upload?.body as string).bindings).toContainEqual(
      expect.objectContaining({ name: "STREAM_HUB", class_name: "StreamHub" }),
    );
  });

  it("sends migrations only when the target tag differs from the live one", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const from = s.fake.log.length;
    await s.p.upgrade(inst.id, "0.25.0");
    const meta = metaOf(uploads(s.fake, from)[0]?.body as string);
    expect(meta.migrations).toEqual({
      old_tag: BASE_TAG,
      new_tag: LEDGER_TAG,
      steps: [{ new_sqlite_classes: ["Ledger"] }],
    });
    expect(s.scriptOf(inst.id)?.migrationTag).toBe(LEDGER_TAG);
    expect(s.stored(inst.id, "0.25.0")?.do_migration_tag).toBe(LEDGER_TAG);
  });

  it("a release below the floor's minVersion, or revoked, is refused on upgrade", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const w = s.fake.writes().length;
    s.rel.st.floor = signFloor("staging", { seq: 2, minVersion: "0.25.0" });
    const low = await fails(s.p.upgrade(inst.id, "0.24.0"));
    expect(low.message).toMatch(/below the release floor/);
    expect(provisionErrorCode(low)).toBe("release_unverified");
    s.rel.st.floor = signFloor("staging", { seq: 2, revoked: ["0.24.0"] });
    const rev = await fails(s.p.upgrade(inst.id, "0.24.0"));
    expect(rev.message).toMatch(/revoked/);
    expect(s.fake.writes().length).toBe(w);
  });

  it("upgrade to a version with no release record is release_not_published; a bad signature on it is release_unverified", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const w = s.fake.writes().length;
    const good = s.rel.reader.record;
    s.rel.reader.record = async (v, variant) =>
      v === "0.24.0" ? null : good(v, variant);
    const none = await fails(s.p.upgrade(inst.id, "0.24.0"));
    expect(none.message).toMatch(/no release record/);
    expect(provisionErrorCode(none)).toBe("release_not_published");
    s.rel.reader.record = async (v, variant) => {
      const r = await good(v, variant);
      return v === "0.24.0" && r ? { ...r, signature: "" } : r;
    };
    const bad = await fails(s.p.upgrade(inst.id, "0.24.0"));
    expect(bad.message).toMatch(/signature/);
    expect(provisionErrorCode(bad)).toBe("release_unverified");
    expect(s.fake.writes().length).toBe(w);
  });

  it("upgrade runs checkFloorSeq: a floor below the env's cached seq is refused, a higher one raises it", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.db().prepare("UPDATE release_floor SET floor_seq = 5").run();
    const e = await fails(s.p.upgrade(inst.id, "0.24.0"));
    expect(e.message).toMatch(/below 5/);
    s.rel.st.floor = signFloor("staging", { seq: 7 });
    await s.p.upgrade(inst.id, "0.24.0");
    expect(s.db().prepare("SELECT floor_seq FROM release_floor").get()).toEqual(
      { floor_seq: 7 },
    );
  });

  it("a test-hook install gets only redline and a release install only release", async () => {
    const s = setup();
    const red = keep(
      await s.p.create(
        input("redqa", { testHooks: true, bundle: "redline", vars: HOOK_VARS }),
      ),
    );
    const rel = keep(await s.p.create(input("plain")));
    s.rel.st.records.length = 0;
    expect((await s.p.upgrade(red.id, "0.24.0")).ok).toBe(true);
    expect(new Set(s.rel.st.records.map((x) => x.variant))).toEqual(
      new Set(["redline"]),
    );
    expect(modulesText(s, red.id)).toContain("hooksAllowed = true");
    s.rel.st.records.length = 0;
    expect((await s.p.upgrade(rel.id, "0.24.0")).ok).toBe(true);
    expect(new Set(s.rel.st.records.map((x) => x.variant))).toEqual(
      new Set(["release"]),
    );
    expect(modulesText(s, rel.id)).toContain("hooksAllowed = false");
  });

  it("every operation keeps ProdLocked", async () => {
    const s = setup({ env: "prod" });
    const inst = keep(await s.p.create(input()));
    await withGate(false, async () => {
      for (const op of [
        () => s.p.upgrade(inst.id, "0.24.0"),
        () => s.p.rollback(inst.id),
        () => s.p.updateVars(inst.id, {}),
        () => s.p.rotateTurnstileSecret("prod"),
        () => s.p.delete(inst.id, inst.id),
      ])
        expect(await fails(op())).toBeInstanceOf(ProdLocked);
    });
    expect(s.row(inst.id).state).toBe("active");
  });
});

describe("#1106: the test seam that fails an upgrade's health check", () => {
  const rl = (slug = "rl-f-seam") =>
    input(slug, { testHooks: true, bundle: "redline", vars: HOOK_VARS });

  it("on a staging rl-f- test-hooks install, fails after the upload and stays on `to`", async () => {
    const s = setup();
    const inst = keep(await s.p.create(rl()));
    const r = keep(
      await s.p.upgrade(inst.id, "0.24.0", { testFailCheck: "health" }),
    );
    expect(r).toMatchObject({ ok: false, rolledBack: false, forwardFix: true });
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.0",
      previous_version: "0.23.0",
      lease: null,
    });
    expect(modulesText(s, inst.id)).toContain("0.24.0");
    const a = s.audit(inst.id);
    expect(a).toContain("upgrade.failed");
    expect(a).toContain("upgrade.forward_fix");
    expect(a).not.toContain("rollback.start");
    expect(a).not.toContain("upgrade.done");
  });

  it("is refused, with nothing uploaded, on a non-rl- install", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(
        input("redqa", { testHooks: true, bundle: "redline", vars: HOOK_VARS }),
      ),
    );
    const w = s.fake.writes().length;
    const e = await fails(
      s.p.upgrade(inst.id, "0.24.0", { testFailCheck: "health" }),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.code).toBe("invalid_state");
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({ version: "0.23.0", lease: null });
  });

  it("is refused on a shared rl- install that is not rl-f-", async () => {
    const s = setup();
    const inst = keep(await s.p.create(rl("rl-p-seam")));
    const e = await fails(
      s.p.upgrade(inst.id, "0.24.0", { testFailCheck: "health" }),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.code).toBe("invalid_state");
    expect(s.row(inst.id)).toMatchObject({ version: "0.23.0", lease: null });
  });

  it("is refused on an rl-f- install without test hooks", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("rl-f-plain")));
    const e = await fails(
      s.p.upgrade(inst.id, "0.24.0", { testFailCheck: "health" }),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.code).toBe("invalid_state");
    expect(s.row(inst.id)).toMatchObject({ version: "0.23.0", lease: null });
  });

  it("is refused on prod", async () => {
    const s = setup({ env: "prod" });
    const inst = keep(await s.p.create(input("rl-f-prod")));
    // Hooks and slug fit, so only the env refuses.
    s.db()
      .prepare("UPDATE installs SET test_hooks = 1 WHERE id = ?")
      .run(inst.id);
    const w = s.fake.writes().length;
    const e = await fails(
      s.p.upgrade(inst.id, "0.24.0", { testFailCheck: "health" }),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.code).toBe("invalid_state");
    expect(e.message).toContain("testFailCheck");
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({ version: "0.23.0", lease: null });
  });

  it("kill (#1501): the first attempt dies upgrading, the same job's retry finishes on `to`", async () => {
    const s = setup();
    const inst = keep(await s.p.create(rl()));
    const J = "job:01JOBKILLAAAAAAAAAAAAAAAAA";
    const e = await fails(
      s.mk({ leaseHolder: J }).upgrade(inst.id, "0.24.0", {
        testFailCheck: "kill",
      }),
    );
    expect(e).toBeInstanceOf(LostLease);
    expect(s.row(inst.id)).toMatchObject({
      state: "upgrading",
      version: "0.23.0",
    });
    expect(s.row(inst.id).lease).not.toBeNull();
    expect(s.audit(inst.id)).not.toContain("upgrade.done");
    // The retry carries the option again and is not killed: the row is upgrading.
    expect(
      keep(
        await s.mk({ leaseHolder: J }).upgrade(inst.id, "0.24.0", {
          testFailCheck: "kill",
        }),
      ),
    ).toMatchObject({ ok: true, to: "0.24.0" });
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.0",
      previous_version: "0.23.0",
      lease: null,
    });
  });

  it("kill_after_write (#1501): dies upgrading on `to`; the same job's retry finishes from previous_version", async () => {
    const s = setup();
    const inst = keep(await s.p.create(rl()));
    const J = "job:01JOBKILLWAAAAAAAAAAAAAAAA";
    const e = await fails(
      s.mk({ leaseHolder: J }).upgrade(inst.id, "0.24.0", {
        testFailCheck: "kill_after_write",
      }),
    );
    expect(e).toBeInstanceOf(LostLease);
    expect(s.row(inst.id)).toMatchObject({
      state: "upgrading",
      version: "0.24.0",
      previous_version: "0.23.0",
    });
    // Another job is refused the row; its lease stays.
    const lease = s.row(inst.id).lease;
    const other = await fails(
      s
        .mk({ leaseHolder: "job:01JOBOTHERAAAAAAAAAAAAAAAA" })
        .upgrade(inst.id, "0.24.0"),
    );
    expect(other.code).toBe("invalid_state");
    expect(s.row(inst.id).lease).toBe(lease);
    expect(
      keep(
        await s.mk({ leaseHolder: J }).upgrade(inst.id, "0.24.0", {
          testFailCheck: "kill_after_write",
        }),
      ),
    ).toMatchObject({ ok: true, from: "0.23.0", to: "0.24.0" });
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.0",
      previous_version: "0.23.0",
      lease: null,
    });
  });

  it("kill is refused on a shared rl- install that is not rl-f-, nothing uploaded", async () => {
    const s = setup();
    const inst = keep(await s.p.create(rl("rl-p-seam")));
    const w = s.fake.writes().length;
    const e = await fails(
      s.p.upgrade(inst.id, "0.24.0", { testFailCheck: "kill" }),
    );
    expect(e.code).toBe("invalid_state");
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("without the option an upgrade is unchanged", async () => {
    const s = setup();
    const inst = keep(await s.p.create(rl()));
    expect(keep(await s.p.upgrade(inst.id, "0.24.0"))).toMatchObject({
      ok: true,
      to: "0.24.0",
    });
    expect(s.audit(inst.id)).toContain("upgrade.done");
  });
});

async function withGate(v: boolean, fn: () => Promise<void>) {
  const before = G.PROD_UNLOCKED;
  G.PROD_UNLOCKED = v;
  try {
    await fn();
  } finally {
    G.PROD_UNLOCKED = before;
  }
}

describe("rollback", () => {
  it("rollback with no previous version is a clear error, not a re-upload", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const from = s.fake.log.length;
    const e = await fails(s.p.rollback(inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/no previous version/);
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("rollback across a Durable Object migration tag is refused, and a failed upgrade across one reports forward-fix instead of rolling back", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    unhealthyAt(s, "0.25.0");
    const r = keep(await s.p.upgrade(inst.id, "0.25.0"));
    expect(r).toMatchObject({
      ok: false,
      rolledBack: false,
      forwardFix: true,
    });
    expect(r.reason).toMatch(/healthz/);
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.25.0",
      previous_version: "0.23.0",
      do_migration_tag: LEDGER_TAG,
    });
    expect(s.audit(inst.id)).toContain("upgrade.forward_fix");
    s.fake.health = undefined;
    const from = s.fake.log.length;
    const e = await fails(s.p.rollback(inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/forward-fix only/);
    expect(uploads(s.fake, from)).toHaveLength(0);
  });

  it("#1106: after an upgrade applied a D1 migration, a rollback to a release without it is refused with nothing uploaded", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    unhealthyAt(s, "0.24.2");
    const r = keep(await s.p.upgrade(inst.id, "0.24.2"));
    expect(r).toMatchObject({ ok: false, forwardFix: true });
    // The upgrade applied the migration 0.23.0 does not know.
    expect(
      s
        .installDb(inst.id)
        .prepare("SELECT name FROM d1_migrations WHERE name = ?")
        .get(NEW_MIGRATION.name),
    ).toBeDefined();
    s.fake.health = undefined;
    const from = s.fake.log.length;
    const w = s.fake.writes().length;
    const uploadsBefore = s.scriptOf(inst.id)?.uploads;
    const e = await fails(s.p.rollback(inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.code).toBe("invalid_state");
    expect(e.message).toContain(NEW_MIGRATION.name);
    expect(e.message).toMatch(
      /which 0\.23\.0 does not; rollback is refused \(forward-fix only\)/,
    );
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(s.scriptOf(inst.id)?.uploads).toBe(uploadsBefore);
    expect(s.fake.writes().length).toBe(w);
    expect(modulesText(s, inst.id)).toContain("0.24.2");
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.2",
      previous_version: "0.23.0",
      lease: null,
    });
    expect(s.audit(inst.id)).not.toContain("rollback.start");
  });

  it("#1106: a rollback with no migration applied since the previous version runs as before", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    const from = s.fake.log.length;
    expect(keep(await s.p.rollback(inst.id))).toMatchObject({
      from: "0.24.0",
      to: "0.23.0",
      ok: true,
      rolledBack: true,
    });
    expect(uploads(s.fake, from)).toHaveLength(1);
    expect(modulesText(s, inst.id)).toContain("0.23.0");
  });

  it("#1106: an upgrade that applied its migration but left the row on its from version: the rollback is still refused", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    let armed = true;
    const p = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        const body = req.method === "POST" ? await req.clone().text() : "";
        if (armed && body.includes("INSERT INTO install_versions")) {
          armed = false;
          return Response.json(
            { success: false, errors: [{ code: 7500, message: "boom" }] },
            { status: 400 },
          );
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });
    const r = keep(await p.upgrade(inst.id, "0.24.2"));
    expect(r).toMatchObject({ ok: false, forwardFix: true });
    expect(s.audit(inst.id)).toContain("upgrade.incomplete");
    // The migration ran and 0.24.2 is live, but the row still says 0.24.0.
    expect(s.row(inst.id)).toMatchObject({
      version: "0.24.0",
      previous_version: "0.23.0",
      lease: null,
    });
    expect(
      s
        .installDb(inst.id)
        .prepare("SELECT name FROM d1_migrations WHERE name = ?")
        .get(NEW_MIGRATION.name),
    ).toBeDefined();
    const from = s.fake.log.length;
    const uploadsBefore = s.scriptOf(inst.id)?.uploads;
    const e = await fails(s.p.rollback(inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.code).toBe("invalid_state");
    expect(e.message).toContain(NEW_MIGRATION.name);
    expect(e.message).toMatch(/which 0\.23\.0 does not; rollback is refused/);
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(probes(s.fake, from)).toHaveLength(0);
    expect(s.scriptOf(inst.id)?.uploads).toBe(uploadsBefore);
    expect(modulesText(s, inst.id)).toContain("0.24.2");
  });

  it("#1106: a Durable Object tag the target release does not have refuses the rollback, even when the stored tag agrees", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    // Journal and stored tag agree, on a tag 0.23.0's template lacks.
    s.db()
      .prepare("UPDATE installs SET do_migration_tag = ? WHERE id = ?")
      .run(FOREIGN_TAG, inst.id);
    s.db()
      .prepare(
        "UPDATE install_versions SET do_migration_tag = ? WHERE install_id = ? AND version = ?",
      )
      .run(FOREIGN_TAG, inst.id, "0.23.0");
    const from = s.fake.log.length;
    const w = s.fake.writes().length;
    const e = await fails(s.p.rollback(inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.code).toBe("invalid_state");
    expect(e.message).toContain(
      `migration tag ${FOREIGN_TAG} is not in 0.23.0; rollback is refused (forward-fix only)`,
    );
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(probes(s.fake, from)).toHaveLength(0);
    expect(s.fake.writes().length).toBe(w);
    expect(s.audit(inst.id)).not.toContain("rollback.start");
  });

  it("rollback uploads exactly the stored metadata of the previous version", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    await s.p.upgrade(inst.id, "0.24.0");
    const stored = JSON.parse(s.stored(inst.id, "0.23.0")?.metadata as string);
    const from = s.fake.log.length;
    const r = keep(await s.p.rollback(inst.id));
    expect(r).toEqual({
      id: inst.id,
      from: "0.24.0",
      to: "0.23.0",
      ok: true,
      rolledBack: true,
    });
    const up = uploads(s.fake, from);
    expect(up).toHaveLength(1);
    const sent = metaOf(up[0]?.body as string);
    const { jwt, ...assets } = sent.assets;
    expect(typeof jwt).toBe("string");
    // N4: the email is not stored; it is re-injected from installs.owner_email.
    const email = sent.bindings.find(
      (b: { name: string }) => b.name === "OWNER_EMAIL",
    );
    expect(email?.text).toBe(OWNER);
    expect(
      stored.bindings.some((b: { name: string }) => b.name === "OWNER_EMAIL"),
    ).toBe(false);
    expect({
      ...sent,
      assets,
      bindings: sent.bindings.filter(
        (b: { name: string }) => b.name !== "OWNER_EMAIL",
      ),
    }).toEqual(stored);
    // The previous release's verified bytes, and no D1 rollback.
    expect(modulesText(s, inst.id)).toContain("0.23.0");
    expect(
      s.fake.raw
        .slice(from)
        .some((x) => /DROP|DELETE FROM d1_migrations/i.test(x.body)),
    ).toBe(false);
    expect(s.row(inst.id)).toMatchObject({
      version: "0.23.0",
      previous_version: "0.24.0",
      state: "active",
    });
  });

  it("rollback checks the bytes it uploads again: a file read for upload is re-verified, not kept (#697)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    // Cloudflare asks for app.js again, so the apply sends it in a bucket.
    s.fake.assetHashes.clear();
    const good = s.rel.reader.assetBytes;
    const reads = new Map<string, number>();
    s.rel.reader.assetBytes = async (version, variant, path) => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      return good(version, variant, path);
    };
    const r = keep(await s.p.rollback(inst.id));
    expect(r).toMatchObject({ ok: true, rolledBack: true, to: "0.23.0" });
    expect(Object.fromEntries(reads)).toEqual({ "index.html": 2, "app.js": 2 });
  });

  it("#882: rollback reads each asset once (the plan's verify), not again at apply", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    const good = s.rel.reader.assetBytes;
    const reads = new Map<string, number>();
    s.rel.reader.assetBytes = async (version, variant, path) => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      return good(version, variant, path);
    };
    const r = keep(await s.p.rollback(inst.id));
    expect(r).toMatchObject({ ok: true, rolledBack: true, to: "0.23.0" });
    // Cloudflare still has 0.23.0's files: no bucket read either.
    expect(Object.fromEntries(reads)).toEqual({ "index.html": 1, "app.js": 1 });
  });

  it("rollback refuses a previous version below the floor or revoked", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    const from = s.fake.log.length;
    s.rel.st.floor = signFloor("staging", { seq: 2, revoked: ["0.23.0"] });
    expect((await fails(s.p.rollback(inst.id))).message).toMatch(/revoked/);
    s.rel.st.floor = signFloor("staging", { seq: 3, minVersion: "0.24.0" });
    expect((await fails(s.p.rollback(inst.id))).message).toMatch(
      /below the release floor/,
    );
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(s.row(inst.id)).toMatchObject({
      version: "0.24.0",
      state: "active",
    });
  });

  it("a failed upgrade whose previous version is revoked stays on the new version and reports forward-fix", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.rel.st.floor = signFloor("staging", { seq: 2, revoked: ["0.23.0"] });
    unhealthyAt(s, "0.24.0");
    const r = keep(await s.p.upgrade(inst.id, "0.24.0"));
    expect(r).toMatchObject({ ok: false, rolledBack: false, forwardFix: true });
    expect(r.reason).toMatch(/healthz/);
    expect(s.row(inst.id)).toMatchObject({
      version: "0.24.0",
      state: "active",
    });
  });
});

describe("EMAIL_CODE_DOMAIN across versions (#1088)", () => {
  const DOMAIN_CODES = {
    EMAIL_CODE_DOMAIN: "on",
    AUTH_PROVIDERS: "email",
    AUTH_DOMAINS: "finqore.test",
  };
  const onIn = (fake: Fake, from: number) => {
    const b = metaOf(uploads(fake, from)[0]?.body as string).bindings as {
      name: string;
      text?: string;
    }[];
    return b.find((x) => x.name === "EMAIL_CODE_DOMAIN")?.text;
  };

  it("an upgrade renders it, and a rollback's upload still has it", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(input("finqore", { vars: DOMAIN_CODES })),
    );
    expect(onIn(s.fake, 0)).toBe("on");
    let from = s.fake.log.length;
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    expect(onIn(s.fake, from)).toBe("on");
    expect(JSON.parse(s.row(inst.id).vars as string)).toMatchObject({
      EMAIL_CODE_DOMAIN: "on",
    });
    from = s.fake.log.length;
    expect(keep(await s.p.rollback(inst.id))).toMatchObject({
      rolledBack: true,
      to: "0.23.0",
    });
    expect(onIn(s.fake, from)).toBe("on");
    expect(JSON.parse(s.row(inst.id).vars as string)).toMatchObject({
      EMAIL_CODE_DOMAIN: "on",
    });
  });

  it("a refusal on upgrade carries the codes' own job code", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(input("finqore", { vars: DOMAIN_CODES })),
    );
    const e = await fails(
      s.mk({ turnstile: undefined }).upgrade(inst.id, "0.24.0"),
    );
    expect((e as ProvisionRefused).code).toBe("turnstile_missing");
  });
});

describe("fix round 1: rollback keeps the current vars", () => {
  it("a var change after an upgrade survives a rollback, with no epoch bump", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    await s.p.upgrade(inst.id, "0.24.0");
    const next = {
      AUTH_PROVIDERS: "email,google",
      AUTH_DOMAINS: "finqore.test",
      EMAIL_DAILY_CAP: "50",
    };
    await s.p.updateVars(inst.id, next);
    const epoch = () =>
      (
        s
          .installDb(inst.id)
          .prepare("SELECT session_epoch FROM users WHERE email = ?")
          .get(OWNER) as { session_epoch: number }
      ).session_epoch;
    expect(epoch()).toBe(1);
    const stored = JSON.parse(s.stored(inst.id, "0.23.0")?.metadata as string);
    const from = s.fake.log.length;
    const r = keep(await s.p.rollback(inst.id));
    expect(r).toMatchObject({ ok: true, rolledBack: true, to: "0.23.0" });
    const meta = metaOf(uploads(s.fake, from)[0]?.body as string);
    const plain = (n: string) =>
      meta.bindings.find((b: { name: string }) => b.name === n)?.text;
    expect(plain("AUTH_PROVIDERS")).toBe("email,google");
    expect(plain("EMAIL_DAILY_CAP")).toBe("50");
    expect(modulesText(s, inst.id)).toContain("0.23.0");
    // Everything not rendered from vars is the previous version's metadata.
    const notVars = (m: typeof meta) => ({
      ...m,
      assets: { config: m.assets.config },
      bindings: m.bindings.filter(
        (b: { name: string }) =>
          ![
            "AUTH_PROVIDERS",
            "AUTH_DOMAINS",
            "DIRECTORY_BROKER_URL",
            "EMAIL_DAILY_CAP",
            "OWNER_EMAIL",
          ].includes(b.name),
      ),
    });
    expect(notVars(meta)).toEqual(notVars(stored));
    expect(JSON.parse(s.row(inst.id).vars)).toEqual(next);
    expect(epoch()).toBe(1);
    expect(
      s.fake.raw.slice(from).some((x) => x.body.includes(epochBumpSql())),
    ).toBe(false);
  });

  it("current vars that do not validate against the previous version refuse the rollback, before any write", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(input("finqore", { version: "0.21.0" })),
    );
    await s.p.upgrade(inst.id, "0.24.0");
    await s.p.updateVars(inst.id, { AUTH_DOMAINS: "finqore.test" });
    const w = s.fake.writes().length;
    const e = await fails(s.p.rollback(inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/current vars do not fit 0\.21\.0/);
    expect(e.message).toMatch(/duplicate binding name "AUTH_DOMAINS"/);
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({
      version: "0.24.0",
      state: "active",
      lease: null,
    });
  });

  it("current vars whose conditions fail (codes on, no Turnstile pair) refuse the rollback", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    await s.p.upgrade(inst.id, "0.24.0");
    const e = await fails(s.mk({ turnstile: undefined }).rollback(inst.id));
    expect(e.message).toMatch(/Turnstile sitekey and secret are missing/);
    expect(s.row(inst.id).version).toBe("0.24.0");
  });
});

describe("fix round 1: releaseLease", () => {
  const hold = (s: S, id: string, until: number) =>
    s
      .db()
      .prepare(
        "UPDATE installs SET state = 'upgrading', lease = 'dead', lease_until = ? WHERE id = ?",
      )
      .run(until, id);

  it("needs confirm === id", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    hold(s, inst.id, NOW - 1);
    const n = s.fake.log.length;
    expect((await fails(s.p.releaseLease(inst.id, "nope"))).message).toMatch(
      /confirm/,
    );
    expect(s.fake.log.length).toBe(n);
    expect(s.row(inst.id).lease).toBe("dead");
  });

  it("a held, unexpired lease is refused without force; with force it is released and audited", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    hold(s, inst.id, s.clock.now() + 60_000);
    const e = await fails(s.p.releaseLease(inst.id, inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/has not expired.*force/);
    expect(s.row(inst.id)).toMatchObject({ lease: "dead", state: "upgrading" });
    expect(s.audit(inst.id)).toContain("lease.release_refused");
    const r = keep(await s.p.releaseLease(inst.id, inst.id, { force: true }));
    expect(r).toEqual({
      id: inst.id,
      released: true,
      forced: true,
      state: "active",
    });
    expect(s.row(inst.id)).toMatchObject({
      lease: null,
      lease_until: null,
      state: "active",
    });
    expect(s.audit(inst.id)).toContain("lease.force_release");
    // The install works again.
    expect((await s.p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
  });

  it("an expired lease is released without force (a deleting row stays deleting)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    hold(s, inst.id, s.clock.now() - 1);
    const r = keep(await s.p.releaseLease(inst.id, inst.id));
    expect(r).toEqual({
      id: inst.id,
      released: true,
      forced: false,
      state: "active",
    });
    expect(s.audit(inst.id)).toContain("lease.release");
    s.db()
      .prepare(
        "UPDATE installs SET state = 'deleting', lease = 'dead', lease_until = ? WHERE id = ?",
      )
      .run(s.clock.now() - 1, inst.id);
    const d = keep(await s.p.releaseLease(inst.id, inst.id));
    expect(d.state).toBe("deleting");
    expect(s.row(inst.id)).toMatchObject({ state: "deleting", lease: null });
    // No lease at all: nothing to release.
    expect((await fails(s.p.releaseLease(inst.id, inst.id))).message).toMatch(
      /holds no lease/,
    );
  });
});

describe("concurrency", () => {
  it("a second concurrent upgrade or delete is refused (compare-and-swap on the row state)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const second: Error[] = [];
    let fired = false;
    const p2 = s.mk();
    const p1 = s.mk({
      fetch: (async (u: RequestInfo | URL, init?: RequestInit) => {
        if (!fired && String(u).endsWith("/healthz")) {
          fired = true;
          second.push(await fails(p2.upgrade(inst.id, "0.24.0")));
          second.push(await fails(p2.delete(inst.id, inst.id)));
          second.push(await fails(p2.rollback(inst.id)));
          second.push(await fails(p2.updateVars(inst.id, {})));
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch,
    });
    const r = keep(await p1.upgrade(inst.id, "0.24.0"));
    expect(r.ok).toBe(true);
    expect(second).toHaveLength(4);
    for (const e of second) {
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toMatch(/upgrading|busy/);
    }
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("a second delete while one is running is refused; a delete left by a crash resumes once its lease is cleared", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const second: Error[] = [];
    let fired = false;
    const p2 = s.mk();
    const p1 = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        if (
          !fired &&
          req.method === "DELETE" &&
          /\/scripts\/oa-s-/.test(req.url)
        ) {
          fired = true;
          second.push(await fails(p2.delete(inst.id, inst.id)));
          second.push(await fails(p2.upgrade(inst.id, "0.24.0")));
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });
    keep(await p1.delete(inst.id, inst.id));
    expect(second).toHaveLength(2);
    for (const e of second) expect(e).toBeInstanceOf(ProvisionRefused);
    expect(second[0]?.message).toMatch(/busy/);
    expect((second[0] as ProvisionRefused).code).toBe("lease_held");
    expect(s.row(inst.id).state).toBe("deleted");
  });
});

describe("updateVars: DOCS_PREVIEW is staging only (open-artifacts#2641)", () => {
  it("a prod install refuses it with no write, and the row stays active", async () => {
    const s = setup({ env: "prod" });
    const inst = keep(await s.p.create(input()));
    const w = s.fake.writes().length;
    const e = await fails(s.p.updateVars(inst.id, { DOCS_PREVIEW: "1" }));
    expect(e.message).toMatch(/DOCS_PREVIEW is staging only/);
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });
  it("a staging install takes it, and drops it again when the next vars omit it", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.updateVars(inst.id, { DOCS_PREVIEW: "1" });
    const on = s
      .scriptOf(inst.id)
      ?.metadata.bindings.find(
        (b: { name: string }) => b.name === "DOCS_PREVIEW",
      );
    expect(on).toMatchObject({ type: "plain_text", text: "1" });
    await s.p.updateVars(inst.id, {});
    expect(
      s
        .scriptOf(inst.id)
        ?.metadata.bindings.some(
          (b: { name: string }) => b.name === "DOCS_PREVIEW",
        ),
    ).toBe(false);
  });
});

describe("updateVars and the session cut", () => {
  it("re-validates vars exactly as create does", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const w = s.fake.writes().length;
    expect(
      (await fails(s.p.updateVars(inst.id, { NOPE: "1" }))).message,
    ).toMatch(/unknown var/);
    expect(
      (
        await fails(
          s.p.updateVars(inst.id, {
            AUTH_PROVIDERS: "email,google",
            EMAIL_CODE_DOMAIN: "on",
            AUTH_DOMAINS: "finqore.test",
          }),
        )
      ).message,
    ).toMatch(/google out of AUTH_PROVIDERS/);
    expect(
      (
        await fails(
          s.p.updateVars(inst.id, {
            AUTH_PROVIDERS: "email",
            EMAIL_CODE_DOMAIN: "on",
          }),
        )
      ).message,
    ).toMatch(/needs AUTH_DOMAINS/);
    const noTs = s.mk({ turnstile: undefined });
    expect((await fails(noTs.updateVars(inst.id, CODES))).message).toMatch(
      /Turnstile sitekey and secret are missing/,
    );
    expect(
      (await fails(s.p.updateVars(inst.id, { TEST_DOMAIN: "x.test" }))).message,
    ).toMatch(/TEST_DOMAIN/);
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  describe("H-RD: the registry copies follow AUTH_DOMAINS and google on/off", () => {
    const entries = (s: S, id: string) => {
      const reg = s.fake.kvValues(s.regId).get(registryKey(id)) as string;
      const dir = s.fake.kvValues(s.dirId).get(registryKey(id)) as string;
      return { reg, dir, entry: JSON.parse(reg) };
    };
    const brokered = async () => {
      const s = setup();
      const p = s.mk({ brokerEnabled: true });
      const inst = keep(
        await p.create(
          input("finqore", { vars: { AUTH_DOMAINS: "a.example" } }),
        ),
      );
      return { s, p, inst };
    };

    it("updateVars rewrites both copies with the new domains, same keys, in the op's lease", async () => {
      const { s, p, inst } = await brokered();
      const keys = entries(s, inst.id).entry.keys;
      const r = await p.updateVars(inst.id, {
        AUTH_DOMAINS: "c.example,B.example",
      });
      expect(r).toMatchObject({ ok: true });
      const { reg, dir, entry } = entries(s, inst.id);
      expect(entry.domains).toEqual(["b.example", "c.example"]);
      expect(entry.keys).toEqual(keys);
      expect(dir).toBe(reg);
      expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
      expect((await p.status(inst.id)).registryDrift).toBeNull();
    });

    it("google on, then off: both copies follow the domains each time", async () => {
      const { s, p, inst } = await brokered();
      await p.updateVars(inst.id, {
        AUTH_PROVIDERS: "email,google",
        AUTH_DOMAINS: "g.example",
      });
      let e = entries(s, inst.id);
      expect(e.entry.domains).toEqual(["g.example"]);
      expect(e.dir).toBe(e.reg);
      await p.updateVars(inst.id, { AUTH_PROVIDERS: "email" });
      e = entries(s, inst.id);
      expect(e.entry.domains).toEqual([]);
      expect(e.dir).toBe(e.reg);
    });

    it("updateVars refuses more than 50 domains before any write", async () => {
      const { s, p, inst } = await brokered();
      const w = s.fake.writes().length;
      const e = await fails(
        p.updateVars(inst.id, {
          AUTH_DOMAINS: Array.from(
            { length: 51 },
            (_, i) => `d${i}.example`,
          ).join(","),
        }),
      );
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toMatch(/more than 50 domains/);
      expect(s.fake.writes().length).toBe(w);
    });

    it("a failed directory write in updateVars is reported, and a rerun makes both equal", async () => {
      const { s, p, inst } = await brokered();
      s.fake.inject(
        (m, q) => m === "PUT" && q.includes(`/namespaces/${s.dirId}/values/`),
        { status: 400 },
      );
      const next = { AUTH_DOMAINS: "n.example" };
      const r = await p.updateVars(inst.id, next);
      expect(r).toMatchObject({ ok: false });
      expect((await p.status(inst.id)).registryDrift).toEqual({
        id: inst.id,
        kind: "mismatch",
      });
      expect(await p.updateVars(inst.id, next)).toMatchObject({ ok: true });
      const e = entries(s, inst.id);
      expect(e.entry.domains).toEqual(["n.example"]);
      expect(e.dir).toBe(e.reg);
    });

    it("upgrade and rollback never refuse on the registry domain check (they never write the registry)", async () => {
      const { s, p, inst } = await brokered();
      const before = entries(s, inst.id).reg;
      // Passes HOSTED_VARS, fails the registry check (more than 50).
      const bad = {
        AUTH_DOMAINS: Array.from(
          { length: 51 },
          (_, i) => `d${i}.example`,
        ).join(","),
      };
      s.db()
        .prepare("UPDATE installs SET vars = ? WHERE id = ?")
        .run(canonicalJson(bad), inst.id);
      expect(keep(await p.upgrade(inst.id, "0.24.0"))).toMatchObject({
        ok: true,
      });
      expect(keep(await p.rollback(inst.id))).toMatchObject({
        ok: true,
        rolledBack: true,
      });
      expect(entries(s, inst.id).reg).toBe(before);
      expect(entries(s, inst.id).dir).toBe(before);
      // updateVars does write the registry, so it still refuses.
      expect((await fails(p.updateVars(inst.id, bad))).message).toMatch(
        /more than 50 domains/,
      );
    });

    it("upgrade and rollback keep the domains (they reuse the current vars)", async () => {
      const { s, p, inst } = await brokered();
      const before = entries(s, inst.id).reg;
      keep(await p.upgrade(inst.id, "0.24.0"));
      keep(await p.rollback(inst.id));
      const e = entries(s, inst.id);
      expect(e.reg).toBe(before);
      expect(e.dir).toBe(before);
    });
  });

  it("turning google on bumps the epoch in the install's own D1 after the new vars are live, once per enablement", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const idb = s.installDb(inst.id);
    const epoch = () =>
      (
        idb
          .prepare("SELECT session_epoch FROM users WHERE email = ?")
          .get(OWNER) as { session_epoch: number }
      ).session_epoch;
    expect(epoch()).toBe(0);
    const next = {
      AUTH_PROVIDERS: "email,google",
      AUTH_DOMAINS: "finqore.test",
    };
    const from = s.fake.log.length;
    keep(await s.p.updateVars(inst.id, next));
    expect(epoch()).toBe(1);
    // Ordering (M1): the bump runs as soon as the upload is accepted, before /healthz.
    const d1 = s.row(inst.id).d1_id as string;
    const bump = s.fake.raw
      .map((x, i) => ({ x, i }))
      .slice(from)
      .filter(
        ({ x }) =>
          x.path.includes(`/d1/database/${d1}/`) &&
          x.body.includes(epochBumpSql()),
      )
      .map(({ i }) => i);
    expect(bump).toHaveLength(1);
    const up = uploads(s.fake, from).map((x) => x.i);
    const health = callsTo(s.fake, /GET .*\/healthz$/, from);
    expect(up).toHaveLength(1);
    expect(up[0]).toBeLessThan(bump[0] as number);
    const after = health.filter((h) => h > (up[0] as number));
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((h) => h > (bump[0] as number))).toBe(true);
    const plain = metaOf(
      uploads(s.fake, from)[0]?.body as string,
    ).bindings.find((b: { name: string }) => b.name === "AUTH_PROVIDERS");
    expect(plain.text).toBe("email,google");
    expect(s.audit(inst.id)).toContain("vars.session_cut");
    expect(JSON.parse(s.stored(inst.id, "0.23.0")?.vars as string)).toEqual(
      next,
    );
    // A rerun with google already on does not bump again.
    await s.p.updateVars(inst.id, next);
    expect(epoch()).toBe(1);
    // A crash after the bump but before the platform cleared its marker:
    // the rerun finds the marker in the install's D1 and does not bump twice.
    const cut = (
      idb.prepare("SELECT id FROM oa_session_cuts").get() as { id: string }
    ).id;
    s.db()
      .prepare(
        "UPDATE installs SET session_cut = ?, session_cut_base = ? WHERE id = ?",
      )
      .run(cut, canonicalJson(CODES), inst.id);
    await s.p.updateVars(inst.id, next);
    expect(epoch()).toBe(1);
    expect(s.row(inst.id).session_cut).toBeNull();
    // Off, then on again: a second enablement, a second bump.
    await s.p.updateVars(inst.id, CODES);
    expect(epoch()).toBe(1);
    await s.p.updateVars(inst.id, next);
    expect(epoch()).toBe(2);
  });

  it("M1: a failed check after the upload still bumps (the vars are live), audited, and a rerun does not bump again", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const epoch = epochOf(s, inst.id);
    const next = {
      AUTH_PROVIDERS: "email,google",
      AUTH_DOMAINS: "finqore.test",
    };
    s.fake.health = () => ({ ok: false });
    const r = keep(await s.p.updateVars(inst.id, next));
    expect(r).toMatchObject({ ok: false, sessionCut: true });
    expect(r.reason).toMatch(/healthz/);
    expect(epoch()).toBe(1);
    expect(s.audit(inst.id)).toEqual(
      expect.arrayContaining(["vars.session_cut", "vars.failed"]),
    );
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      lease: null,
      session_cut: null,
    });
    s.fake.health = undefined;
    expect((await s.p.updateVars(inst.id, next)).ok).toBe(true);
    expect(epoch()).toBe(1);
  });

  it("M1: a var change that fails before the upload keeps the cut pending with its base; the rerun bumps exactly once", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const epoch = epochOf(s, inst.id);
    const next = {
      AUTH_PROVIDERS: "email,google",
      AUTH_DOMAINS: "finqore.test",
    };
    s.fake.inject((m, p) => m === "PUT" && /\/scripts\/oa-s-/.test(p));
    await fails(s.p.updateVars(inst.id, next));
    expect(epoch()).toBe(0);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
    expect(s.row(inst.id).session_cut).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(s.row(inst.id).session_cut_base)).toEqual(CODES);
    await s.p.updateVars(inst.id, next);
    expect(epoch()).toBe(1);
    expect(s.row(inst.id).session_cut).toBeNull();
    await s.p.updateVars(inst.id, next);
    expect(epoch()).toBe(1);
  });

  it("L10: a cut from an abandoned enable is dropped, not run, when the live vars do not have google newly on", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const epoch = epochOf(s, inst.id);
    s.fake.inject((m, p) => m === "PUT" && /\/scripts\/oa-s-/.test(p));
    await fails(
      s.p.updateVars(inst.id, {
        AUTH_PROVIDERS: "email,google",
        AUTH_DOMAINS: "finqore.test",
      }),
    );
    expect(s.row(inst.id).session_cut).not.toBeNull();
    const r = keep(
      await s.p.updateVars(inst.id, { ...CODES, FEATURES: "beta" }),
    );
    expect(r).toMatchObject({ ok: true, sessionCut: false });
    expect(epoch()).toBe(0);
    expect(s.row(inst.id).session_cut).toBeNull();
    expect(s.audit(inst.id)).toContain("vars.session_cut_dropped");
  });

  it("M1: the next upgrade applies a pending cut right after its upload; rotation refuses while one is pending", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const epoch = epochOf(s, inst.id);
    const next = {
      AUTH_PROVIDERS: "email,google",
      AUTH_DOMAINS: "finqore.test",
    };
    await s.p.updateVars(inst.id, next);
    expect(epoch()).toBe(1);
    // A cut owed for vars that are live (a crash after the upload).
    s.db()
      .prepare(
        "UPDATE installs SET session_cut = ?, session_cut_base = ? WHERE id = ?",
      )
      .run("ab".repeat(16), canonicalJson(CODES), inst.id);
    const rot = keep(await s.p.rotateTurnstileSecret("staging"));
    expect(rot[0]).toMatchObject({ ok: false });
    expect(rot[0]?.reason).toMatch(/pending session cut: re-run updateVars/);
    const from = s.fake.log.length;
    expect((await s.p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
    expect(epoch()).toBe(2);
    expect(s.row(inst.id).session_cut).toBeNull();
    const up = uploads(s.fake, from).map((x) => x.i);
    const bump = s.fake.raw.findIndex(
      (x, i) => i >= from && x.body.includes(epochBumpSql()),
    );
    expect(bump).toBeGreaterThan(up[0] as number);
  });

  it("N1: a non-object is refused before anything", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const n = s.fake.writes().length;
    for (const v of [null, undefined, [], "x"])
      expect(await fails(s.p.updateVars(inst.id, v as never))).toBeInstanceOf(
        ProvisionRefused,
      );
    expect(s.fake.writes().length).toBe(n);
  });

  it("codes newly on sends only TURNSTILE_SECRET, with keep_bindings", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const from = s.fake.log.length;
    await s.p.updateVars(inst.id, CODES);
    const meta = metaOf(uploads(s.fake, from)[0]?.body as string);
    expect(
      meta.bindings
        .filter((b: { type: string }) => b.type === "secret_text")
        .map((b: { name: string }) => b.name),
    ).toEqual(["TURNSTILE_SECRET"]);
    expect(meta.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(s.scriptOf(inst.id)?.secrets.get("TURNSTILE_SECRET")).toBe(
      TS.secret,
    );
  });
});

describe("rotateTurnstileSecret", () => {
  it("re-uploads TURNSTILE_SECRET to every active codes-on install of the env and reports per install", async () => {
    const s = setup();
    const a = keep(await s.p.create(input("alpha", { vars: CODES })));
    const b = keep(await s.p.create(input("beta", { vars: CODES })));
    const off = keep(await s.p.create(input("gamma")));
    const c = keep(await s.p.create(input("delta", { vars: CODES })));
    s.db()
      .prepare("UPDATE installs SET state = 'upgrading' WHERE id = ?")
      .run(c.id);
    const p = s.mk({ turnstile: { sitekey: TS.sitekey, secret: TS_NEXT } });
    const out = keep(await p.rotateTurnstileSecret("staging"));
    const byId = Object.fromEntries(out.map((x) => [x.id, x]));
    expect(byId[a.id]).toMatchObject({ ok: true, rotated: true });
    expect(byId[b.id]).toMatchObject({ ok: true, rotated: true });
    expect(byId[off.id]).toMatchObject({ ok: true, rotated: false });
    expect(byId[c.id]?.ok).toBe(false);
    expect(byId[c.id]?.reason).toMatch(/upgrading/);
    expect(s.scriptOf(a.id)?.secrets.get("TURNSTILE_SECRET")).toBe(TS_NEXT);
    expect(s.scriptOf(b.id)?.secrets.get("TURNSTILE_SECRET")).toBe(TS_NEXT);
    expect(s.scriptOf(off.id)?.secrets.has("TURNSTILE_SECRET")).toBe(false);
    expect(s.scriptOf(c.id)?.secrets.get("TURNSTILE_SECRET")).toBe(TS.secret);
    expect(s.audit(a.id)).toContain("turnstile.rotate");
    expect(JSON.stringify(out)).not.toContain(TS_NEXT);
    expect(JSON.stringify(p.notes)).not.toContain(TS_NEXT);
    expect(
      JSON.stringify(s.db().prepare("SELECT * FROM hosted_audit").all()),
    ).not.toContain(TS_NEXT);
    expect(s.row(a.id).lease).toBeNull();
  });

  it("refuses another env", async () => {
    const s = setup();
    expect(
      await fails(s.p.rotateTurnstileSecret("prod" as Env)),
    ).toBeInstanceOf(ProvisionRefused);
  });
});

describe("install opt-out key (open-artifacts#2820)", () => {
  const K = "INSTALL_OPTOUT_KEY";
  const keyOf = (s: ReturnType<typeof setup>, id: string) =>
    s.scriptOf(id)?.secrets.get(K);

  it("create mints 48 random bytes, base64url, per install, kept out of notes and audit", async () => {
    const s = setup();
    const a = keep(await s.p.create(input("alpha")));
    const b = keep(await s.p.create(input("beta")));
    const ka = keyOf(s, a.id) as string;
    expect(ka).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(Buffer.from(ka, "base64url").length).toBe(48);
    expect(keyOf(s, b.id)).not.toBe(ka);
    const said = JSON.stringify([
      a,
      s.p.notes,
      s.db().prepare("SELECT * FROM hosted_audit").all(),
    ]);
    expect(said).not.toContain(ka);
  });

  it("backfill adds a key where none is, keeps one that is there, reports a busy install, and a rerun changes nothing", async () => {
    const s = setup();
    const old = keep(await s.p.create(input("alpha")));
    const kept = keep(await s.p.create(input("beta")));
    const busy = keep(await s.p.create(input("gamma")));
    for (const id of [old.id, busy.id]) s.scriptOf(id)?.secrets.delete(K);
    s.db()
      .prepare("UPDATE installs SET state = 'upgrading' WHERE id = ?")
      .run(busy.id);
    const before = keyOf(s, kept.id);
    const out = keep(await s.p.backfillOptoutKey("staging"));
    const byId = Object.fromEntries(out.map((x) => [x.id, x]));
    expect(byId[old.id]).toMatchObject({ ok: true, rotated: true });
    expect(byId[kept.id]).toMatchObject({ ok: true, rotated: false });
    expect(byId[busy.id]?.ok).toBe(false);
    expect(byId[busy.id]?.reason).toMatch(/upgrading/);
    const got = keyOf(s, old.id) as string;
    expect(Buffer.from(got, "base64url").length).toBe(48);
    expect(keyOf(s, kept.id)).toBe(before);
    expect(keyOf(s, busy.id)).toBeUndefined();
    expect(s.audit(old.id)).toContain("optout_key.backfill");
    expect(s.audit(kept.id)).not.toContain("optout_key.backfill");
    expect(
      JSON.stringify([
        out,
        s.p.notes,
        s.db().prepare("SELECT * FROM hosted_audit").all(),
      ]),
    ).not.toContain(got);
    expect(s.row(old.id).lease).toBeNull();
    const again = keep(await s.p.backfillOptoutKey("staging"));
    expect(again.find((x) => x.id === old.id)).toMatchObject({
      ok: true,
      rotated: false,
    });
    expect(keyOf(s, old.id)).toBe(got);
  });

  it("an install without the key still upgrades clean, and an upgrade never rotates it", async () => {
    const s = setup();
    const old = keep(await s.p.create(input("alpha")));
    const kept = keep(await s.p.create(input("beta")));
    s.scriptOf(old.id)?.secrets.delete(K);
    const before = keyOf(s, kept.id);
    for (const id of [old.id, kept.id])
      expect(keep(await s.p.upgrade(id, "0.24.2"))).toMatchObject({
        ok: true,
        rolledBack: false,
      });
    expect(keyOf(s, old.id)).toBeUndefined();
    expect(keyOf(s, kept.id)).toBe(before);
  });

  it("refuses another env", async () => {
    const s = setup();
    expect(await fails(s.p.backfillOptoutKey("prod" as Env))).toBeInstanceOf(
      ProvisionRefused,
    );
  });
});

describe("BYOK encryption key (open-artifacts#5711)", () => {
  const K = "BYOK_ENCRYPTION_KEY";
  const keyOf = (s: ReturnType<typeof setup>, id: string) =>
    s.scriptOf(id)?.secrets.get(K);
  const lastUploadMeta = (s: ReturnType<typeof setup>) =>
    metaOf(uploads(s.fake).at(-1)?.body as string) as {
      bindings?: { type: string; name: string }[];
      keep_bindings?: string[];
    };

  it("create mints 48 random bytes, base64url, per install, kept out of notes and audit", async () => {
    const s = setup();
    const a = keep(await s.p.create(input("alpha")));
    const b = keep(await s.p.create(input("beta")));
    const ka = keyOf(s, a.id) as string;
    expect(ka).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(Buffer.from(ka, "base64url").length).toBe(48);
    expect(keyOf(s, b.id)).not.toBe(ka);
    const said = JSON.stringify([
      a,
      s.p.notes,
      s.db().prepare("SELECT * FROM hosted_audit").all(),
    ]);
    expect(said).not.toContain(ka);
  });

  it("upgrade backfills BYOK_ENCRYPTION_KEY with keep_bindings when missing and never rotates it when present", async () => {
    const s = setup();
    const legacy = keep(await s.p.create(input("alpha")));
    const current = keep(await s.p.create(input("beta")));
    const legacyBefore = new Map(s.scriptOf(legacy.id)?.secrets);
    s.scriptOf(legacy.id)?.secrets.delete(K);
    const currentBefore = new Map(s.scriptOf(current.id)?.secrets);

    expect(keep(await s.p.upgrade(legacy.id, "0.24.2"))).toMatchObject({
      ok: true,
      rolledBack: false,
    });
    const legacyMeta = lastUploadMeta(s);
    expect(
      (legacyMeta.bindings ?? [])
        .filter((b) => b.type === "secret_text")
        .map((b) => b.name),
    ).toEqual([K]);
    expect(legacyMeta.keep_bindings).toEqual(
      expect.arrayContaining(["secret_text"]),
    );
    const legacyAfter = s.scriptOf(legacy.id)?.secrets as Map<string, string>;
    expect(legacyAfter.get(K)).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(legacyAfter.get(K)).not.toBe(legacyBefore.get(K));
    for (const kept of [
      "SESSION_SECRET",
      "CONTENT_SIGNING_KEY",
      "DIRECTORY_TOKEN_KEY",
      "INSTALL_OPTOUT_KEY",
    ]) {
      expect(legacyAfter.get(kept)).toBe(legacyBefore.get(kept));
    }
    expect(
      JSON.stringify([
        s.p.notes,
        s.db().prepare("SELECT * FROM hosted_audit").all(),
      ]),
    ).not.toContain(legacyAfter.get(K));

    expect(keep(await s.p.upgrade(current.id, "0.24.2"))).toMatchObject({
      ok: true,
      rolledBack: false,
    });
    const currentMeta = lastUploadMeta(s);
    expect(
      (currentMeta.bindings ?? [])
        .filter((b) => b.type === "secret_text")
        .map((b) => b.name),
    ).toEqual([]);
    expect(keyOf(s, current.id)).toBe(currentBefore.get(K));
  });

  it("updateVars and rollback backfill BYOK_ENCRYPTION_KEY when missing and preserve it when present", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("gamma")));
    const before = new Map(s.scriptOf(inst.id)?.secrets);
    s.scriptOf(inst.id)?.secrets.delete(K);

    expect(
      keep(await s.p.updateVars(inst.id, { EMAIL_DAILY_CAP: "50" })),
    ).toMatchObject({ ok: true });
    const varsMeta = lastUploadMeta(s);
    expect(
      (varsMeta.bindings ?? [])
        .filter((b) => b.type === "secret_text")
        .map((b) => b.name),
    ).toEqual([K]);
    const minted = keyOf(s, inst.id) as string;
    expect(minted).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(s.scriptOf(inst.id)?.secrets.get("SESSION_SECRET")).toBe(
      before.get("SESSION_SECRET"),
    );

    // Subsequent upgrade + rollback preserve the existing key verbatim.
    expect(keep(await s.p.upgrade(inst.id, "0.24.0"))).toMatchObject({
      ok: true,
    });
    expect(keyOf(s, inst.id)).toBe(minted);
    expect(keep(await s.p.rollback(inst.id))).toMatchObject({ ok: true });
    expect(keyOf(s, inst.id)).toBe(minted);

    // Rollback on a legacy script lacking BYOK_ENCRYPTION_KEY also backfills it cleanly.
    expect(keep(await s.p.upgrade(inst.id, "0.24.0"))).toMatchObject({
      ok: true,
    });
    s.scriptOf(inst.id)?.secrets.delete(K);
    expect(keep(await s.p.rollback(inst.id))).toMatchObject({ ok: true });
    expect(keyOf(s, inst.id)).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(s.scriptOf(inst.id)?.secrets.get("SESSION_SECRET")).toBe(
      before.get("SESSION_SECRET"),
    );
  });

  const KV = "BYOK_ENCRYPTION_KEY_VERSION";
  const KP = "BYOK_ENCRYPTION_KEY_PREVIOUS";
  const KPV = "BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION";
  const BYOK_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ai_byok_credentials (
    scope_owner TEXT PRIMARY KEY NOT NULL,
    provider TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    model TEXT NOT NULL,
    key_ciphertext TEXT,
    key_version TEXT,
    key_last4 TEXT,
    fallback_to_oa_credits INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL,
    tombstone INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;
  const installDb = (s: ReturnType<typeof setup>, id: string) => {
    const row = s
      .db()
      .prepare("SELECT d1_id FROM installs WHERE id = ?")
      .get(id) as { d1_id: string };
    const entry = s.fake.d1.get(row.d1_id);
    if (!entry) throw new Error(`missing D1 for ${id}`);
    return entry.db;
  };

  it("preserves supported BYOK rotation secrets through upgrade (0.23.0 -> 0.24.0 -> 0.24.2), updateVars, and rollback while still refusing unrelated secrets", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("rotsec")));
    const origKey = s.scriptOf(inst.id)?.secrets.get(K) as string;
    const prevKey = "p".repeat(64);
    const seedRotation = () => {
      const sc = s.scriptOf(inst.id);
      if (!sc) throw new Error("missing script");
      sc.secrets.set(KV, "2");
      sc.secrets.set(KP, prevKey);
      sc.secrets.set(KPV, "1");
    };
    const expectRotation = () => {
      const sc = s.scriptOf(inst.id);
      expect(sc?.secrets.get(K)).toBe(origKey);
      expect(sc?.secrets.get(KV)).toBe("2");
      expect(sc?.secrets.get(KP)).toBe(prevKey);
      expect(sc?.secrets.get(KPV)).toBe("1");
    };
    seedRotation();

    // Upgrade 0.23.0 -> 0.24.0 (same schema, rollbackable) preserves all 4 rotation secrets.
    const up0 = keep(await s.p.upgrade(inst.id, "0.24.0"));
    expect(up0).toMatchObject({ ok: true, rolledBack: false });
    expect(up0.prodDirty).toBeUndefined();
    expectRotation();

    // updateVars preserves all 4 rotation secrets intact.
    expect(
      keep(await s.p.updateVars(inst.id, { EMAIL_DAILY_CAP: "60" })),
    ).toMatchObject({ ok: true });
    expectRotation();

    // Rollback 0.24.0 -> 0.23.0 succeeds cleanly and preserves all 4 rotation secrets.
    const rb = keep(await s.p.rollback(inst.id));
    expect(rb).toMatchObject({ ok: true, rolledBack: true });
    expect(rb.prodDirty).toBeUndefined();
    expectRotation();

    // Upgrade 0.23.0 -> 0.24.2 (with migration, matching R1 repro) succeeds cleanly.
    const up2 = keep(await s.p.upgrade(inst.id, "0.24.2"));
    expect(up2).toMatchObject({ ok: true, rolledBack: false });
    expect(up2.prodDirty).toBeUndefined();
    expectRotation();

    // An unrelated extra secret MUST still fail verify_clean with prodDirty: true.
    const s2 = setup();
    const inst2 = keep(await s2.p.create(input("rotdirty")));
    const sc2 = s2.scriptOf(inst2.id);
    if (!sc2) throw new Error("missing script");
    sc2.secrets.set(KV, "2");
    sc2.secrets.set(KP, prevKey);
    sc2.secrets.set(KPV, "1");
    sc2.secrets.set("UNRELATED_SECRET", "nope");
    const dirty = keep(await s2.p.upgrade(inst2.id, "0.24.2"));
    expect(dirty).toMatchObject({
      ok: false,
      rolledBack: false,
      forwardFix: true,
      prodDirty: true,
    });
    expect(dirty.reason).toContain("secret UNRELATED_SECRET is not expected");
  });

  it("preserves plain_text BYOK rotation version bindings alongside secret_text keys through upgrade, updateVars, and rollback", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("rotplain")));
    const sc0 = s.scriptOf(inst.id);
    if (!sc0) throw new Error("missing script");
    const origKey = sc0.secrets.get(K) as string;
    const prevKey = "q".repeat(64);
    sc0.secrets.set(KP, prevKey);
    (
      sc0.metadata.bindings as { type: string; name: string; text?: string }[]
    ).push(
      { type: "plain_text", name: KV, text: "2" },
      { type: "plain_text", name: KPV, text: "1" },
    );

    const checkPlain = () => {
      const sc = s.scriptOf(inst.id);
      if (!sc) throw new Error("missing script");
      const bs = sc.metadata.bindings as {
        type: string;
        name: string;
        text?: string;
      }[];
      expect(bs.find((b) => b.name === KV)).toEqual({
        type: "plain_text",
        name: KV,
        text: "2",
      });
      expect(bs.find((b) => b.name === KPV)).toEqual({
        type: "plain_text",
        name: KPV,
        text: "1",
      });
      expect(sc.secrets.get(K)).toBe(origKey);
      expect(sc.secrets.get(KP)).toBe(prevKey);
    };

    expect(keep(await s.p.upgrade(inst.id, "0.24.0"))).toMatchObject({
      ok: true,
      rolledBack: false,
    });
    checkPlain();

    expect(
      keep(await s.p.updateVars(inst.id, { EMAIL_DAILY_CAP: "75" })),
    ).toMatchObject({ ok: true });
    checkPlain();

    expect(keep(await s.p.rollback(inst.id))).toMatchObject({
      ok: true,
      rolledBack: true,
    });
    checkPlain();

    expect(keep(await s.p.upgrade(inst.id, "0.24.2"))).toMatchObject({
      ok: true,
      rolledBack: false,
    });
    checkPlain();
  });

  it("refuses unsupported BYOK binding types and invalid rotation combinations BEFORE any mutation", async () => {
    const cases: {
      label: string;
      mutate: (
        sc: NonNullable<ReturnType<ReturnType<typeof setup>["scriptOf"]>>,
      ) => void;
      match: RegExp;
    }[] = [
      {
        label: "BYOK_ENCRYPTION_KEY_PREVIOUS as plain_text",
        mutate: (sc) => {
          sc.secrets.set(KV, "2");
          (
            sc.metadata.bindings as {
              type: string;
              name: string;
              text?: string;
            }[]
          ).push({
            type: "plain_text",
            name: KP,
            text: "p".repeat(64),
          });
        },
        match: /BYOK_ENCRYPTION_KEY_PREVIOUS must be a secret_text binding/,
      },
      {
        label: "BYOK_ENCRYPTION_KEY_VERSION as kv_namespace",
        mutate: (sc) => {
          (
            sc.metadata.bindings as {
              type: string;
              name: string;
              namespace_id?: string;
            }[]
          ).push({
            type: "kv_namespace",
            name: KV,
            namespace_id: "0".repeat(32),
          });
        },
        match:
          /BYOK_ENCRYPTION_KEY_VERSION has unsupported binding type kv_namespace/,
      },
      {
        label: "BYOK_ENCRYPTION_KEY_PREVIOUS without BYOK_ENCRYPTION_KEY",
        mutate: (sc) => {
          sc.secrets.delete(K);
          sc.secrets.set(KV, "2");
          sc.secrets.set(KP, "p".repeat(64));
        },
        match:
          /BYOK rotation bindings cannot be set without BYOK_ENCRYPTION_KEY/,
      },
      {
        label:
          "BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION without BYOK_ENCRYPTION_KEY_PREVIOUS",
        mutate: (sc) => {
          sc.secrets.set(KV, "2");
          sc.secrets.set(KPV, "1");
        },
        match:
          /BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION requires BYOK_ENCRYPTION_KEY_PREVIOUS/,
      },
      {
        label:
          "BYOK_ENCRYPTION_KEY_PREVIOUS without BYOK_ENCRYPTION_KEY_VERSION",
        mutate: (sc) => {
          sc.secrets.set(KP, "p".repeat(64));
        },
        match:
          /BYOK_ENCRYPTION_KEY_PREVIOUS requires BYOK_ENCRYPTION_KEY_VERSION/,
      },
      {
        label: "identical plain_text current and previous rotation versions",
        mutate: (sc) => {
          sc.secrets.set(KP, "p".repeat(64));
          (
            sc.metadata.bindings as {
              type: string;
              name: string;
              text?: string;
            }[]
          ).push(
            { type: "plain_text", name: KV, text: "2" },
            { type: "plain_text", name: KPV, text: "2" },
          );
        },
        match: /must differ during rotation/,
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const s = setup();
      const inst = keep(await s.p.create(input(`badrot${i}`)));
      const sc = s.scriptOf(inst.id);
      if (!sc) throw new Error("missing script");
      c.mutate(sc);
      const uploadsBefore = uploads(s.fake).length;
      const err = await fails(s.p.upgrade(inst.id, "0.24.2"));
      expect(err, c.label).toBeInstanceOf(ProvisionRefused);
      expect(err.message, c.label).toMatch(c.match);
      // Zero script uploads occurred (refused before mutation, not prodDirty).
      expect(uploads(s.fake).length, c.label).toBe(uploadsBefore);
      expect(
        s
          .db()
          .prepare("SELECT version, state FROM installs WHERE id = ?")
          .get(inst.id) as { version: string; state: string },
        c.label,
      ).toEqual({ version: "0.23.0", state: "active" });
    }
  });

  it("refuses dedicated backfill before mutation when active ai_byok_credentials exist, across upgrade, updateVars, and rollback", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("byokguard")));
    // Upgrade once so rollback also has a valid previous version.
    expect(keep(await s.p.upgrade(inst.id, "0.24.0"))).toMatchObject({
      ok: true,
    });
    const sc = s.scriptOf(inst.id);
    if (!sc) throw new Error("missing script");
    sc.secrets.delete(K);

    const db = installDb(s, inst.id);
    db.exec(BYOK_TABLE_SQL);
    db.exec(`INSERT INTO ai_byok_credentials
      (scope_owner, provider, endpoint, model, key_ciphertext, key_version, key_last4, fallback_to_oa_credits, revision, tombstone, created_at, updated_at)
      VALUES ('org', 'openai', 'https://api.openai.com/v1', 'gpt-4o', '1.sealed', '1', '1234', 0, 1, 0, 1, 1)`);

    const uploadsBefore = uploads(s.fake).length;
    for (const op of [
      () => s.p.upgrade(inst.id, "0.24.2"),
      () => s.p.updateVars(inst.id, { EMAIL_DAILY_CAP: "40" }),
      () => s.p.rollback(inst.id),
    ]) {
      const err = await fails(op());
      expect(err).toBeInstanceOf(ProvisionRefused);
      expect(err.message).toContain("byok_key_missing_with_active_credentials");
      expect(uploads(s.fake).length).toBe(uploadsBefore);
      expect(sc.secrets.has(K)).toBe(false);
    }

    // Tombstone row with non-null key_ciphertext is ALSO refused fail-closed.
    db.exec("DROP TABLE ai_byok_credentials");
    db.exec(BYOK_TABLE_SQL);
    db.exec(`INSERT INTO ai_byok_credentials
      (scope_owner, provider, endpoint, model, key_ciphertext, key_version, key_last4, fallback_to_oa_credits, revision, tombstone, created_at, updated_at)
      VALUES ('org', 'openai', 'https://api.openai.com/v1', 'gpt-4o', '1.dangling', '1', '1234', 0, 2, 1, 1, 2)`);
    const errDangling = await fails(s.p.upgrade(inst.id, "0.24.2"));
    expect(errDangling).toBeInstanceOf(ProvisionRefused);
    expect(errDangling.message).toContain(
      "byok_key_missing_with_active_credentials",
    );
    expect(uploads(s.fake).length).toBe(uploadsBefore);
  });

  it("allows dedicated BYOK backfill for missing-table, empty-table, and tombstone-only fixtures", async () => {
    for (const fixture of [
      "missing_table",
      "empty_table",
      "tombstone_only",
    ] as const) {
      const s = setup();
      const inst = keep(await s.p.create(input(`leg${fixture.slice(0, 5)}`)));
      const sc = s.scriptOf(inst.id);
      if (!sc) throw new Error("missing script");
      sc.secrets.delete(K);
      const db = installDb(s, inst.id);
      if (fixture === "missing_table") {
        db.exec("DROP TABLE IF EXISTS ai_byok_credentials");
      } else {
        db.exec(BYOK_TABLE_SQL);
        db.exec("DELETE FROM ai_byok_credentials");
      }
      if (fixture === "tombstone_only") {
        db.exec(`INSERT INTO ai_byok_credentials
          (scope_owner, provider, endpoint, model, key_ciphertext, key_version, key_last4, fallback_to_oa_credits, revision, tombstone, created_at, updated_at)
          VALUES ('org', 'openai', 'https://api.openai.com/v1', 'gpt-4o', NULL, NULL, NULL, 0, 2, 1, 1, 2)`);
      }
      const up = keep(await s.p.upgrade(inst.id, "0.24.2"));
      expect(up, fixture).toMatchObject({ ok: true, rolledBack: false });
      expect(s.scriptOf(inst.id)?.secrets.get(K), fixture).toMatch(
        /^[A-Za-z0-9_-]{64}$/,
      );
    }
  });
});

describe("push keys (#3024 step 7)", () => {
  it("create puts no browser push pair on a new install", async () => {
    const s = setup();
    const a = keep(await s.p.create(input("alpha")));
    const names = [...(s.scriptOf(a.id)?.secrets.keys() ?? [])];
    expect(names).not.toContain("VAPID_PUBLIC_KEY");
    expect(names).not.toContain("VAPID_PRIVATE_KEY");
    expect(names).toContain("INSTALL_OPTOUT_KEY");
  });

  it("an old install that still holds the pair upgrades clean and keeps it", async () => {
    const s = setup();
    const a = keep(await s.p.create(input("alpha")));
    s.scriptOf(a.id)?.secrets.set("VAPID_PUBLIC_KEY", "old-pub");
    s.scriptOf(a.id)?.secrets.set("VAPID_PRIVATE_KEY", "old-priv");
    expect(keep(await s.p.upgrade(a.id, "0.24.2"))).toMatchObject({
      ok: true,
      rolledBack: false,
    });
    expect(s.scriptOf(a.id)?.secrets.get("VAPID_PUBLIC_KEY")).toBe("old-pub");
    expect(s.scriptOf(a.id)?.secrets.get("VAPID_PRIVATE_KEY")).toBe("old-priv");
  });

  it("the backfill is gone from the provisioner", () => {
    const s = setup();
    expect(
      (s.p as unknown as Record<string, unknown>).backfillPushKeys,
    ).toBeUndefined();
  });
});

describe("delete", () => {
  it("delete requires confirm === id and unmaps hosts before anything else", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const w = s.fake.log.length;
    for (const bad of ["", "finqore", `${inst.id} `, inst.id.toUpperCase()])
      expect((await fails(s.p.delete(inst.id, bad))).message).toMatch(
        /confirm/,
      );
    expect(s.fake.log.length).toBe(w);
    // Objects in the install's bucket, more than one list page.
    const bucket = `oa-s-${inst.id}`;
    for (let k = 0; k < 5; k++) s.fake.r2Seed(bucket, `files/${k}`, enc("x"));
    s.fake.r2PerPage = 2;
    const from = s.fake.log.length;
    const r = keep(await s.p.delete(inst.id, inst.id));
    expect(r).toEqual({ id: inst.id, ok: true, state: "deleted" });
    const order = s.fake.log
      .slice(from)
      .filter((e) => e.method === "DELETE")
      .map((e) => e.path);
    const hostsDel = order.findIndex((p) =>
      p.includes(`/storage/kv/namespaces/${s.hostsId}/values/`),
    );
    expect(hostsDel).toBe(0);
    expect(order[1]).toContain(`/storage/kv/namespaces/${s.hostsId}/values/`);
    // The platform hosts rows go before any resource delete too.
    const hostsRows = s.fake.raw
      .map((x, i) => ({ x, i }))
      .slice(from)
      .find(({ x }) => x.body.includes("DELETE FROM hosts"))?.i as number;
    const firstResource = s.fake.log.findIndex(
      (e, i) =>
        i >= from &&
        e.method === "DELETE" &&
        !e.path.includes(`/storage/kv/namespaces/${s.hostsId}/values/`),
    );
    expect(hostsRows).toBeLessThan(firstResource);
    const seq = order
      .slice(2)
      .map((p) =>
        p.includes(`/namespaces/${s.regId}/values/`)
          ? "registry"
          : p.includes(`/namespaces/${s.dirId}/values/`)
            ? "directory"
            : /\/scripts\//.test(p)
              ? "script"
              : /\/storage\/kv\/namespaces\/[^/]+$/.test(p)
                ? "kv"
                : /\/r2\/buckets\/[^/]+\/objects\//.test(p)
                  ? "r2-object"
                  : /\/r2\/buckets\/[^/]+$/.test(p)
                    ? "r2"
                    : /\/d1\/database\/[^/]+$/.test(p)
                      ? "d1"
                      : p,
      );
    expect(seq).toEqual([
      "directory",
      "registry",
      "script",
      "kv",
      ...Array(5).fill("r2-object"),
      "r2",
      "d1",
    ]);
    expect(s.fake.kvValues(s.hostsId).size).toBe(0);
    expect(s.scriptOf(inst.id)).toBeUndefined();
    expect(s.fake.r2.has(bucket)).toBe(false);
    expect([...s.fake.d1.values()].some((d) => d.name === bucket)).toBe(false);
    expect(
      [...s.fake.kv.values()].some((k) => k.title === `${bucket}-oauth`),
    ).toBe(false);
    // The row stays, terminal, and keeps the slug held.
    expect(s.row(inst.id)).toMatchObject({ state: "deleted", lease: null });
    expect(
      s.db().prepare("SELECT * FROM hosts WHERE install_id = ?").all(inst.id),
    ).toEqual([]);
    expect(s.audit(inst.id)).toEqual(
      expect.arrayContaining(["delete.start", "delete.done"]),
    );
    const again = await fails(s.p.create(input()));
    expect(again.message).toMatch(/deleted|taken/);
  });

  const DELETE_STEPS: [string, (m: string, p: string) => boolean][] = [
    ["hosts", (m, p) => m === "DELETE" && p.includes("/values/")],
    ["script", (m, p) => m === "DELETE" && /\/scripts\/oa-s-/.test(p)],
    [
      "kv",
      (m, p) => m === "DELETE" && /\/storage\/kv\/namespaces\/[^/]+$/.test(p),
    ],
    ["r2-object", (m, p) => m === "DELETE" && /\/objects\//.test(p)],
    ["r2", (m, p) => m === "DELETE" && /\/r2\/buckets\/[^/]+$/.test(p)],
    ["d1", (m, p) => m === "DELETE" && /\/d1\/database\/[^/]+$/.test(p)],
  ];
  // Each step is real work, not waits (the clock and every sleep are
  // injected): a full create, then three deletes against the fake. The
  // slowest measured step: 5123 ms / 6 steps on a CI runner (queue run
  // 41640977874), so 900 ms per step, with 3x headroom. The budget grows
  // with the steps instead of hitting the 5 s default as the list grows.
  const PARTIAL_STEP_MS = 900;
  const PARTIAL_HEADROOM = 3;
  it("delete is idempotent after a partial failure at any step", {
    timeout: DELETE_STEPS.length * PARTIAL_STEP_MS * PARTIAL_HEADROOM,
  }, async () => {
    for (const [name, when] of DELETE_STEPS) {
      const s = setup();
      const inst = keep(await s.p.create(input()));
      s.fake.r2Seed(`oa-s-${inst.id}`, "files/a", enc("x"));
      s.fake.inject(when, { status: 400, message: `boom ${name}` });
      const e = await fails(s.p.delete(inst.id, inst.id));
      expect(e.message, name).toMatch(/boom/);
      expect(s.row(inst.id), name).toMatchObject({
        state: "deleting",
        lease: null,
      });
      const r = keep(await s.p.delete(inst.id, inst.id));
      expect(r, name).toEqual({ id: inst.id, ok: true, state: "deleted" });
      expect(s.fake.kvValues(s.hostsId).size, name).toBe(0);
      expect(s.scriptOf(inst.id), name).toBeUndefined();
      expect(s.fake.r2.has(`oa-s-${inst.id}`), name).toBe(false);
      // A third call is a no-op.
      const n = s.fake.writes().length;
      const r3 = keep(await s.p.delete(inst.id, inst.id));
      expect(r3, name).toEqual({ id: inst.id, ok: true, state: "deleted" });
      expect(s.fake.writes().length, name).toBe(n);
    }
  });

  it("H-DR: delete removes the directory copy, then the broker entry, and resumes after a failure between them", async () => {
    const s = setup();
    const p = s.mk({ brokerEnabled: true });
    const inst = keep(await p.create(input()));
    const key = registryKey(inst.id);
    expect(s.fake.kvValues(s.regId).has(key)).toBe(true);
    expect(s.fake.kvValues(s.dirId).get(key)).toBe(
      s.fake.kvValues(s.regId).get(key),
    );
    s.fake.inject(
      (m, q) => m === "DELETE" && q.includes(`/namespaces/${s.regId}/values/`),
      { status: 400, message: "boom broker" },
    );
    const e = await fails(
      s.mk({ brokerEnabled: true }).delete(inst.id, inst.id),
    );
    expect(e.message).toMatch(/boom broker/);
    expect(s.row(inst.id)).toMatchObject({ state: "deleting", lease: null });
    // L1: the directory is never ahead of sign-in.
    expect(s.fake.kvValues(s.dirId).has(key)).toBe(false);
    expect(s.fake.kvValues(s.regId).has(key)).toBe(true);
    expect(await s.p.status(inst.id)).toMatchObject({
      registryDrift: { id: inst.id, kind: "missing_directory" },
    });
    const r = keep(
      await s.mk({ brokerEnabled: true }).delete(inst.id, inst.id),
    );
    expect(r).toEqual({ id: inst.id, ok: true, state: "deleted" });
    expect(s.fake.kvValues(s.regId).has(key)).toBe(false);
    expect(s.fake.kvValues(s.dirId).has(key)).toBe(false);
    expect((await s.p.status(inst.id)).registryDrift).toBeNull();
  });

  it("delete removes the registry entry under install:<id>, the key the broker reads", async () => {
    const s = setup();
    const inst = keep(await s.mk({ brokerEnabled: true }).create(input()));
    expect([...s.fake.kvValues(s.regId).keys()]).toEqual([
      registryKey(inst.id),
    ]);
    keep(await s.mk({ brokerEnabled: true }).delete(inst.id, inst.id));
    expect(s.fake.kvValues(s.regId).size).toBe(0);
  });

  it("refuses to delete anything whose name isn't names(id)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    // The row's kv_id points at the platform HOSTS namespace.
    s.db()
      .prepare("UPDATE installs SET kv_id = ? WHERE id = ?")
      .run(s.hostsId, inst.id);
    const w = s.fake.writes().length;
    const e = await fails(s.p.delete(inst.id, inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/refusing to touch another/);
    expect(s.fake.writes().length).toBe(w);
    expect(s.fake.kvValues(s.hostsId).size).toBe(2);
    expect(s.row(inst.id).state).toBe("active");
    // An id that is not an install id never reaches Cloudflare.
    const n = s.fake.log.length;
    expect(await fails(s.p.delete("platform", "platform"))).toBeInstanceOf(
      ProvisionRefused,
    );
    expect(s.fake.log.length).toBe(n);
  });
});

describe("signed staging fixture hops", () => {
  const { v5, bridge, bound } = streamHubReleases(BASE_TEMPLATE);
  const target = "0.519.0";
  const versions = [
    "0.369.0",
    "0.370.0",
    "0.372.3",
    ...Array.from({ length: 146 }, (_, i) => `0.${373 + i}.0`),
    target,
  ];
  const releases = () =>
    setup({
      specs: Object.fromEntries(
        versions
          .map((v, i) => [
            v,
            { template: i < 2 ? v5 : i === 2 ? bridge : bound },
          ])
          .concat([
            ["0.368.5", { template: v5 }],
            ["0.350.2", { template: v5 }],
          ]),
      ),
    });

  it.each([
    ["rl-b", "0.368.5"],
    ["rl-busa", "0.368.5"],
    ["rl-busb", "0.368.5"],
    ["rl-agents", "0.350.2"],
  ])(
    "replays %s using the signed class introduction outside the newest 20",
    async (slug, from) => {
      const s = releases();
      const seen: string[] = [];
      const p = s.mk({
        autoTwoStepDoUpload: false,
        releaseVersions: async () => versions,
        fixtureSteps: {
          find: async () => [],
          remember: async (name, version, tag) => {
            seen.push(`${name}/${version}/${tag}`);
          },
        },
      });
      const { id } = keep(
        await p.create(
          input(slug, {
            version: from,
            testHooks: true,
            bundle: "redline",
            vars: HOOK_VARS,
            ...(slug === "rl-agents" ? { installId: "izyonrguz25h" } : {}),
          }),
        ),
      );
      if (slug === "rl-agents") expect(id).toBe("izyonrguz25h");
      const refusal = await fails(p.upgrade(id, target));
      expect(refusal).toBeInstanceOf(DoStepRequired);
      const step = (refusal as DoStepRequired).step;
      expect(step).toBe("0.372.3");
      expect(seen).toEqual(["StreamHub/0.372.3/v6"]);
      expect(s.rel.st.records.length).toBeLessThan(20);
      for (const to of [step as string, target]) {
        expect(keep(await p.upgrade(id, to))).toMatchObject({
          ok: true,
          id,
          to,
        });
        expect(s.row(id)).toMatchObject({
          id,
          slug,
          version: to,
          do_migration_tag: "v6",
        });
        expect(s.scriptOf(id)?.migrationTag).toBe("v6");
      }
    },
  );

  it.each(["signature", "template", "revoked", "absent"])(
    "cannot step via a %s failure, even with an indexed hint",
    async (kind) => {
      const s = releases();
      const v = "0.372.3";
      const reader = s.opts().release;
      const p = s.mk({
        autoTwoStepDoUpload: false,
        release: {
          ...reader,
          record: async (version, variant) =>
            version === v && kind === "signature"
              ? { record: "{}", signature: "invalid" }
              : reader.record(version, variant),
          template: async (version, variant) =>
            version === v && kind === "template"
              ? enc("{}")
              : reader.template(version, variant),
        },
        releaseVersions: async () =>
          versions.filter((x) => x !== v || kind !== "absent"),
        fixtureSteps: { find: async () => [v], remember: async () => {} },
      });
      const { id } = keep(
        await p.create(
          input("rl-b", {
            version: "0.368.5",
            testHooks: true,
            bundle: "redline",
            vars: HOOK_VARS,
          }),
        ),
      );
      if (kind === "revoked")
        s.rel.st.floor = signFloor("staging", { revoked: [v] });
      const error = await fails(p.upgrade(id, target));
      if (kind === "signature" || kind === "template")
        expect(error.code).toBe("release_unverified");
      else
        expect(error).toMatchObject({ code: "do_step_required", step: null });
      expect(s.row(id).version).toBe("0.368.5");
    },
  );
});

describe("backfillByokKey (open-artifacts#5711)", () => {
  const K = "BYOK_ENCRYPTION_KEY";
  const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
  const keyOf = (s: S, id: string) => s.scriptOf(id)?.secrets.get(K);

  let nextRlNs = 1_100_000;
  function seedShared(
    s: S,
    id: string,
    slug: string,
    o: {
      servingMode?: "serving" | "paused";
      testHooks?: number;
      sealed?: string | null;
    } = {},
  ) {
    const now = NOW;
    const rlNs = nextRlNs;
    nextRlNs += 8;
    s.db()
      .prepare(
        `INSERT INTO installs (id, slug, app_host, content_host, owner_email, inputs_hash, test_hooks, state, topology, rl_ns, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, 'h', ?, 'active', 'shared', ?, ?, ?)`,
      )
      .run(
        id,
        slug,
        `${slug}.open-artifacts-staging.app`,
        `${slug}.open-artifacts-staging.page`,
        "owner@example.com",
        o.testHooks ?? 0,
        rlNs,
        now,
        now,
      );
    s.db()
      .prepare(
        `INSERT INTO install_lifecycle (install_id, source, serving_mode, created_at, updated_at)
VALUES (?, 'admin', ?, ?, ?)`,
      )
      .run(id, o.servingMode ?? "serving", now, now);
    if (o.sealed !== null) {
      s.db()
        .prepare(
          "INSERT INTO shared_workspaces (install_id, sealed) VALUES (?, ?)",
        )
        .run(id, o.sealed ?? "v1.sealed-opaque-payload");
    }
  }

  it("handles dedicated installs (already_present, would_backfill, backfilled, refused_active_credentials) with vars.done audit and skips test_hooks fixtures", async () => {
    const s = setup();
    const missing = keep(await s.p.create(input("ded-missing")));
    const present = keep(await s.p.create(input("ded-present")));
    const activeCreds = keep(await s.p.create(input("ded-active-creds")));
    const fixture = keep(
      await s.p.create(
        input("rl-a", { testHooks: true, bundle: "redline", vars: HOOK_VARS }),
      ),
    );
    s.scriptOf(missing.id)?.secrets.delete(K);
    s.scriptOf(activeCreds.id)?.secrets.delete(K);
    s.scriptOf(fixture.id)?.secrets.delete(K);
    s.installDb(activeCreds.id).exec(
      `INSERT INTO ai_byok_credentials
        (scope_owner, provider, endpoint, model, key_ciphertext, key_version, key_last4, fallback_to_oa_credits, revision, tombstone, created_at, updated_at)
        VALUES ('org', 'openai', 'https://api.openai.com/v1', 'gpt-4o', '1.sealed', '1', '1234', 0, 1, 0, 1, 1);`,
    );

    const keptKey = keyOf(s, present.id);
    const writesBefore = s.fake.writes().length;

    // Dry-run writes nothing, takes no lease, skips fixture.
    const dry = keep(await s.p.backfillByokKey("staging", { dryRun: true }));
    const dryById = Object.fromEntries(dry.map((r) => [r.id, r]));
    expect(dryById[missing.id]).toEqual({
      id: missing.id,
      topology: "dedicated",
      outcome: "would_backfill",
    });
    expect(dryById[present.id]).toEqual({
      id: present.id,
      topology: "dedicated",
      outcome: "already_present",
    });
    expect(dryById[activeCreds.id]).toEqual({
      id: activeCreds.id,
      topology: "dedicated",
      outcome: "refused_active_credentials",
      reason: "byok_key_missing_with_active_credentials",
    });
    expect(dryById[fixture.id]).toBeUndefined();
    expect(s.fake.writes().length).toBe(writesBefore);
    expect(keyOf(s, missing.id)).toBeUndefined();
    expect(keyOf(s, fixture.id)).toBeUndefined();

    // Apply writes only missing, keeps present untouched, refuses activeCreds, skips fixture.
    const applied = keep(await s.p.backfillByokKey("staging"));
    const appById = Object.fromEntries(applied.map((r) => [r.id, r]));
    expect(appById[missing.id]).toEqual({
      id: missing.id,
      topology: "dedicated",
      outcome: "backfilled",
    });
    expect(appById[present.id]).toEqual({
      id: present.id,
      topology: "dedicated",
      outcome: "already_present",
    });
    expect(appById[activeCreds.id]).toEqual({
      id: activeCreds.id,
      topology: "dedicated",
      outcome: "refused_active_credentials",
      reason: "byok_key_missing_with_active_credentials",
    });
    expect(appById[fixture.id]).toBeUndefined();
    const minted = keyOf(s, missing.id) as string;
    expect(minted).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(Buffer.from(minted, "base64url").length).toBe(48);
    expect(keyOf(s, present.id)).toBe(keptKey);
    expect(keyOf(s, activeCreds.id)).toBeUndefined();
    expect(keyOf(s, fixture.id)).toBeUndefined();
    // Uses existing labelled 'vars.done' audit action (not unlabelled 'byok_key.*').
    expect(s.audit(missing.id)).toContain("vars.done");
    expect(s.audit(missing.id)).not.toContain("byok_key.backfill");
    const varsDone = s
      .db()
      .prepare(
        "SELECT detail FROM hosted_audit WHERE install_id = ? AND action = 'vars.done' ORDER BY id DESC LIMIT 1",
      )
      .get(missing.id) as { detail: string };
    expect(JSON.parse(varsDone.detail)).toEqual({
      action: "backfill_byok_key",
    });
    expect(s.row(missing.id).lease).toBeNull();
    expect(
      JSON.stringify([
        applied,
        s.db().prepare("SELECT * FROM hosted_audit").all(),
      ]),
    ).not.toContain(minted);

    // Rerun is idempotent and never rotates.
    const rerun = keep(await s.p.backfillByokKey("staging"));
    expect(rerun.find((r) => r.id === missing.id)).toEqual({
      id: missing.id,
      topology: "dedicated",
      outcome: "already_present",
    });
    expect(keyOf(s, missing.id)).toBe(minted);
  });

  it("shared --dry-run is strictly read-only (ZERO INSERT/UPDATE/DELETE SQL, ZERO jobs, ZERO hosted_audit, ZERO workflow starts)", async () => {
    const s = setup();
    const shPending = "ishareddry01";
    const shConfirmed = "ishareddry02";
    const shDryReceiptOnly = "ishareddry03";
    const shPaused = "ishareddry04";
    const shBusy = "ishareddry05";
    const shNoSealed = "ishareddry06";
    const shFixture = "ishareddry07";
    seedShared(s, shPending, "sh-dry-pending");
    seedShared(s, shConfirmed, "sh-dry-confirmed");
    seedShared(s, shDryReceiptOnly, "sh-dry-stale-receipt");
    seedShared(s, shPaused, "sh-dry-paused", { servingMode: "paused" });
    seedShared(s, shBusy, "sh-dry-busy");
    seedShared(s, shNoSealed, "sh-dry-nosealed", { sealed: null });
    seedShared(s, shFixture, "sh-dry-fixture", { testHooks: 1 });

    // shConfirmed has a valid prior apply receipt; shDryReceiptOnly has only a dryRun:true receipt (must NOT count).
    s.db()
      .prepare(
        "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?, 'job:01JPRIORAPPLY00000000000001', ?, 'vars.done', ?)",
      )
      .run(
        NOW,
        shConfirmed,
        JSON.stringify({ action: "backfill_byok_key", status: "backfilled" }),
      );
    s.db()
      .prepare(
        "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?, 'job:01JPRIORDRY0000000000000001', ?, 'vars.done', ?)",
      )
      .run(
        NOW,
        shDryReceiptOnly,
        JSON.stringify({
          action: "backfill_byok_key",
          status: "already_present",
          dryRun: true,
        }),
      );
    // Pre-existing active job on shBusy.
    const existingJobId = "01JEBUSYDRY000000000000001";
    s.db()
      .prepare(
        `INSERT INTO jobs (id, kind, workflow, install_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at)
VALUES (?, 'update', 'manage_install', ?, 'admin', 'admin:x', 'admin', 'req-dry-busy', 'h', '{}', 'running', ?, ?)`,
      )
      .run(existingJobId, shBusy, NOW, NOW);

    const jobsBefore = (
      s.db().prepare("SELECT count(*) AS n FROM jobs").get() as { n: number }
    ).n;
    const auditBefore = (
      s.db().prepare("SELECT count(*) AS n FROM hosted_audit").get() as {
        n: number;
      }
    ).n;
    const writesBefore = s.fake.writes().length;
    const workflowsBefore = s.fake.workflowInstances.length;
    const sqlSeen: string[] = [];
    const wrappedFetch: typeof fetch = async (inputArg, init) => {
      const url = typeof inputArg === "string" ? inputArg : inputArg.toString();
      if (
        url.includes("/d1/database/") &&
        url.endsWith("/query") &&
        init?.body
      ) {
        const parsed = JSON.parse(String(init.body)) as { sql?: string };
        if (typeof parsed.sql === "string") sqlSeen.push(parsed.sql);
      }
      return s.fake.fetch(inputArg, init);
    };
    const p = s.mk({ cf: s.cfWith(wrappedFetch) });

    const dry = keep(
      await p.backfillByokKey("staging", {
        dryRun: true,
        pollMs: 1,
        timeoutMs: 5,
      }),
    );
    const byId = Object.fromEntries(dry.map((r) => [r.id, r]));
    expect(byId[shPending]).toEqual({
      id: shPending,
      topology: "shared",
      outcome: "pending_check",
    });
    expect(byId[shConfirmed]).toEqual({
      id: shConfirmed,
      topology: "shared",
      outcome: "already_present",
    });
    expect(byId[shDryReceiptOnly]).toEqual({
      id: shDryReceiptOnly,
      topology: "shared",
      outcome: "pending_check",
    });
    expect(byId[shPaused]).toEqual({
      id: shPaused,
      topology: "shared",
      outcome: "pending_check",
    });
    expect(byId[shBusy]).toEqual({
      id: shBusy,
      topology: "shared",
      outcome: "busy",
      reason: "job_in_progress",
    });
    expect(byId[shNoSealed]).toEqual({
      id: shNoSealed,
      topology: "shared",
      outcome: "failed",
      reason: "invalid_state",
    });
    expect(byId[shFixture]).toBeUndefined();

    // Strictly read-only proof: ZERO INSERT/UPDATE/DELETE SQL, ZERO jobs, ZERO hosted_audit, ZERO workflow starts.
    expect(sqlSeen.length).toBeGreaterThan(0);
    for (const sql of sqlSeen) {
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i);
    }
    expect(s.fake.writes().length).toBe(writesBefore);
    expect(s.fake.workflowInstances.length).toBe(workflowsBefore);
    expect(
      (s.db().prepare("SELECT count(*) AS n FROM jobs").get() as { n: number })
        .n,
    ).toBe(jobsBefore);
    expect(
      (
        s.db().prepare("SELECT count(*) AS n FROM hosted_audit").get() as {
          n: number;
        }
      ).n,
    ).toBe(auditBefore);
  });

  it("handles shared apply via ManageInstall (backfilled, already_present, busy conflict, workflow start rollback, refused_active_credentials) and post-apply dry-run", async () => {
    const s = setup();
    const shMissing = "isharedaaaa1";
    const shPresent = "isharedbbbb2";
    const shPaused = "isharedcccc3";
    const shBusy = "ishareddddd4";
    const shActiveCreds = "isharedeeee5";
    const shStartFail = "isharedffff6";
    const shFixture = "isharedgggg7";
    seedShared(s, shMissing, "sh-missing");
    seedShared(s, shPresent, "sh-present");
    seedShared(s, shPaused, "sh-paused", { servingMode: "paused" });
    seedShared(s, shBusy, "sh-busy");
    seedShared(s, shActiveCreds, "sh-active-creds");
    seedShared(s, shStartFail, "sh-start-fail");
    seedShared(s, shFixture, "sh-fixture", { testHooks: 1 });

    // Pre-existing active job on shBusy (jobs_one_active conflict).
    const existingJobId = "01JEEXISTING00000000000001";
    s.db()
      .prepare(
        `INSERT INTO jobs (id, kind, workflow, install_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at)
VALUES (?, 'update', 'manage_install', ?, 'admin', 'admin:x', 'admin', 'req-existing', 'h', '{}', 'running', ?, ?)`,
      )
      .run(existingJobId, shBusy, NOW, NOW);

    const keyPresent = new Set<string>([shPresent]);
    let failStartOnce = true;

    s.fake.onWorkflowCreate = (workflow, body) => {
      expect(workflow).toBe("oa-s-manage-install");
      expect(body.id).toMatch(ULID_RE);
      expect(body.params).toEqual({ jobId: body.id });
      const row = s
        .db()
        .prepare(
          "SELECT install_id, actor_kind, actor_key, token_id, args FROM jobs WHERE id = ?",
        )
        .get(body.id) as {
        install_id: string;
        actor_kind: string;
        actor_key: string;
        token_id: string | null;
        args: string;
      };
      expect(row.actor_kind).toBe("system");
      expect(row.actor_key).toBe("system:hosted-backfill");
      expect(row.token_id).toBeNull();
      const args = JSON.parse(row.args) as { action: string; dryRun?: boolean };
      expect(args).toEqual({ action: "backfill_byok_key" });

      if (row.install_id === shActiveCreds) {
        s.db()
          .prepare(
            "UPDATE jobs SET status='failed', error_code='invalid_state', error_message='The install is not in a state that allows this job. Reason: byok_key_missing_with_active_credentials', updated_at=? WHERE id=?",
          )
          .run(NOW, body.id);
        return;
      }

      const status = keyPresent.has(row.install_id)
        ? "already_present"
        : "backfilled";
      if (status === "backfilled") keyPresent.add(row.install_id);
      s.db()
        .prepare(
          "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?, ?, ?, 'vars.done', ?)",
        )
        .run(
          NOW,
          `job:${body.id}`,
          row.install_id,
          JSON.stringify({
            action: "backfill_byok_key",
            status,
          }),
        );
      s.db()
        .prepare(
          "UPDATE jobs SET status='done', finished_at=?, updated_at=? WHERE id=?",
        )
        .run(NOW, NOW, body.id);
    };

    // Inject a one-shot 500 on workflow start for shStartFail.
    s.fake.inject(
      (method, path) => {
        if (
          method !== "POST" ||
          !/\/workflows\/oa-s-manage-install\/instances$/.test(path)
        )
          return false;
        const queuedForFail = s
          .db()
          .prepare(
            "SELECT 1 FROM jobs WHERE install_id = ? AND status = 'queued'",
          )
          .get(shStartFail);
        if (queuedForFail && failStartOnce) {
          failStartOnce = false;
          return true;
        }
        return false;
      },
      { status: 500, message: "sentinel-cf-workflow-500-error", times: 1 },
    );

    const firstApply = keep(
      await s.p.backfillByokKey("staging", {
        dryRun: false,
        pollMs: 1,
        timeoutMs: 5,
      }),
    );
    const firstById = Object.fromEntries(firstApply.map((r) => [r.id, r]));
    expect(firstById[shMissing]).toEqual({
      id: shMissing,
      topology: "shared",
      outcome: "backfilled",
    });
    expect(firstById[shPresent]).toEqual({
      id: shPresent,
      topology: "shared",
      outcome: "already_present",
    });
    expect(firstById[shPaused]).toEqual({
      id: shPaused,
      topology: "shared",
      outcome: "backfilled",
    });
    expect(firstById[shBusy]).toEqual({
      id: shBusy,
      topology: "shared",
      outcome: "busy",
      reason: "job_in_progress",
    });
    expect(firstById[shActiveCreds]).toEqual({
      id: shActiveCreds,
      topology: "shared",
      outcome: "refused_active_credentials",
      reason: "byok_key_missing_with_active_credentials",
    });
    expect(firstById[shStartFail]).toEqual({
      id: shStartFail,
      topology: "shared",
      outcome: "failed",
      reason: "workflow_start_failed",
    });
    expect(firstById[shFixture]).toBeUndefined();
    expect(JSON.stringify(firstApply)).not.toContain(
      "sentinel-cf-workflow-500-error",
    );

    // Verify shBusy's pre-existing running job was untouched.
    expect(
      s.db().prepare("SELECT status FROM jobs WHERE id = ?").get(existingJobId),
    ).toEqual({ status: "running" });
    // Verify shStartFail's queued job was cleanly rolled back to 'failed' (NOT wedging jobs_one_active!).
    expect(
      s
        .db()
        .prepare(
          "SELECT count(*) AS n FROM jobs WHERE install_id = ? AND status IN ('queued', 'running')",
        )
        .get(shStartFail),
    ).toEqual({ n: 0 });

    // Second apply now succeeds on shStartFail (proving jobs_one_active wasn't wedged).
    const secondApply = keep(
      await s.p.backfillByokKey("staging", {
        dryRun: false,
        pollMs: 1,
        timeoutMs: 5,
      }),
    );
    const secondById = Object.fromEntries(secondApply.map((r) => [r.id, r]));
    expect(secondById[shStartFail]?.outcome).toBe("backfilled");
    expect(secondById[shMissing]?.outcome).toBe("already_present");
    expect(secondById[shPaused]?.outcome).toBe("already_present");
    expect(secondById[shPresent]?.outcome).toBe("already_present");

    // Subsequent read-only dry-run now sees all backfilled/verified installs as already_present.
    const postDry = keep(
      await s.p.backfillByokKey("staging", {
        dryRun: true,
        pollMs: 1,
        timeoutMs: 5,
      }),
    );
    const postDryById = Object.fromEntries(postDry.map((r) => [r.id, r]));
    expect(postDryById[shMissing]?.outcome).toBe("already_present");
    expect(postDryById[shPresent]?.outcome).toBe("already_present");
    expect(postDryById[shPaused]?.outcome).toBe("already_present");
    expect(postDryById[shStartFail]?.outcome).toBe("already_present");
    expect(postDryById[shBusy]?.outcome).toBe("busy");
  });

  it("validates D1 envelopes strictly (fails on malformed HTTP 200; keeps genuine empty SELECT valid)", async () => {
    const s = setup();
    seedShared(s, "isharedenv01", "sh-env-01");

    const badPayloads: unknown[] = [
      { success: true, result: [] },
      { success: true, result: [{ success: false, results: [] }] },
      { success: true, result: [{ success: true }] },
      { success: false, result: [{ success: true, results: [] }] },
      {},
    ];
    for (const bad of badPayloads) {
      const wrappedFetch: typeof fetch = async (inputArg, init) => {
        const url =
          typeof inputArg === "string" ? inputArg : inputArg.toString();
        if (
          url.includes("/d1/database/") &&
          url.endsWith("/query") &&
          init?.body &&
          String(init.body).includes("FROM installs i")
        ) {
          return new Response(JSON.stringify(bad), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return s.fake.fetch(inputArg, init);
      };
      const p = s.mk({ cf: s.cfWith(wrappedFetch) });
      const err = await fails(p.backfillByokKey("staging", { dryRun: true }));
      expect(err).toBeInstanceOf(D1MalformedResponseError);
    }

    // Genuine empty SELECT ({ success: true, result: [{ success: true, results: [] }] }) is valid empty.
    const emptySetup = setup();
    const emptyRes = keep(
      await emptySetup.p.backfillByokKey("staging", { dryRun: true }),
    );
    expect(emptyRes).toEqual([]);
  });

  it("rejects dryRun:true and non-apply vars.done receipts on apply", async () => {
    for (const badReceipt of [
      { action: "backfill_byok_key", status: "would_backfill", dryRun: true },
      { action: "backfill_byok_key", status: "already_present", dryRun: true },
      { action: "backfill_byok_key", status: "would_backfill" },
      { action: "other_action", status: "backfilled" },
    ]) {
      const s = setup();
      const id = "isharedrcpt1";
      seedShared(s, id, "sh-rcpt");
      s.fake.onWorkflowCreate = (_workflow, body) => {
        s.db()
          .prepare(
            "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?, ?, ?, 'vars.done', ?)",
          )
          .run(NOW, `job:${body.id}`, id, JSON.stringify(badReceipt));
        s.db()
          .prepare(
            "UPDATE jobs SET status='done', finished_at=?, updated_at=? WHERE id=?",
          )
          .run(NOW, NOW, body.id);
      };
      const res = keep(
        await s.p.backfillByokKey("staging", {
          dryRun: false,
          pollMs: 1,
          timeoutMs: 5,
        }),
      );
      expect(res).toEqual([
        {
          id,
          topology: "shared",
          outcome: "failed",
          reason: "missing_outcome",
        },
      ]);
    }
  });

  it("reconciles uncertain enqueue after dropped HTTP response without duplicating workflow instances, distinguishes competing active jobs, and rejects malformed workflow-create replies", async () => {
    // 1. Exact reviewer reproduction: SQLite INSERT commits, then HTTP response is dropped so automatic D1 retry hits ON CONFLICT DO NOTHING (changes === 0).
    const s = setup();
    const id = "isharedrec01";
    seedShared(s, id, "sh-reconcile");
    let dropInsertOnce = true;
    const wrappedFetch: typeof fetch = async (inputArg, init) => {
      const url = typeof inputArg === "string" ? inputArg : inputArg.toString();
      if (
        dropInsertOnce &&
        url.includes("/d1/database/") &&
        url.endsWith("/query") &&
        init?.body &&
        String(init.body).includes("INSERT INTO jobs")
      ) {
        dropInsertOnce = false;
        // Let SQLite actually commit the INSERT, then drop the HTTP response!
        await s.fake.fetch(inputArg, init);
        throw new TypeError("simulated dropped HTTP response after commit");
      }
      return s.fake.fetch(inputArg, init);
    };
    s.fake.onWorkflowCreate = (_workflow, body) => {
      s.db()
        .prepare(
          "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?, ?, ?, 'vars.done', ?)",
        )
        .run(
          NOW,
          `job:${body.id}`,
          id,
          JSON.stringify({ action: "backfill_byok_key", status: "backfilled" }),
        );
      s.db()
        .prepare(
          "UPDATE jobs SET status='done', finished_at=?, updated_at=? WHERE id=?",
        )
        .run(NOW, NOW, body.id);
    };
    const p = s.mk({ cf: s.cfWith(wrappedFetch) });
    const res = keep(
      await p.backfillByokKey("staging", {
        dryRun: false,
        pollMs: 1,
        timeoutMs: 5,
      }),
    );
    expect(res).toEqual([{ id, topology: "shared", outcome: "backfilled" }]);
    // Workflow was started ONCE (no duplicate instance, no stranded queued job).
    expect(s.fake.workflowInstances.length).toBe(1);
    expect(dropInsertOnce).toBe(false);

    // 2. Real competing active job returns busy without touching the competing job or starting a workflow.
    const sBusy = setup();
    const busyId = "isharedcmp01";
    seedShared(sBusy, busyId, "sh-competing");
    const competingJobId = "01JECOMPETING0000000000001";
    sBusy
      .db()
      .prepare(
        `INSERT INTO jobs (id, kind, workflow, install_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at)
VALUES (?, 'update', 'manage_install', ?, 'admin', 'admin:x', 'admin', 'req-competing', 'h', '{}', 'running', ?, ?)`,
      )
      .run(competingJobId, busyId, NOW, NOW);
    const busyRes = keep(
      await sBusy.p.backfillByokKey("staging", {
        dryRun: false,
        pollMs: 1,
        timeoutMs: 5,
      }),
    );
    expect(busyRes).toEqual([
      {
        id: busyId,
        topology: "shared",
        outcome: "busy",
        reason: "job_in_progress",
      },
    ]);
    expect(sBusy.fake.workflowInstances.length).toBe(0);
    expect(
      sBusy
        .db()
        .prepare("SELECT status FROM jobs WHERE id = ?")
        .get(competingJobId),
    ).toEqual({ status: "running" });

    // 3. Malformed workflowCreateInstance replies ({}, { success: true, result: {} }, mismatched ID) roll back the queued job and report workflow_start_failed.
    for (const badReply of [
      {},
      { success: true, result: {} },
      { success: true, result: { id: "wrong-instance-id" } },
      { success: false, result: { id: "any" } },
    ]) {
      const sBad = setup();
      const badId = "isharedmal01";
      seedShared(sBad, badId, "sh-malformed-wf");
      const badWfFetch: typeof fetch = async (inputArg, init) => {
        const url =
          typeof inputArg === "string" ? inputArg : inputArg.toString();
        if (url.includes("/workflows/oa-s-manage-install/instances")) {
          return new Response(JSON.stringify(badReply), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return sBad.fake.fetch(inputArg, init);
      };
      const pBad = sBad.mk({ cf: sBad.cfWith(badWfFetch) });
      const badRes = keep(
        await pBad.backfillByokKey("staging", {
          dryRun: false,
          pollMs: 1,
          timeoutMs: 5,
        }),
      );
      expect(badRes).toEqual([
        {
          id: badId,
          topology: "shared",
          outcome: "failed",
          reason: "workflow_start_failed",
        },
      ]);
      // Queued job was rolled back to 'failed' so jobs_one_active is not wedged.
      expect(
        sBad
          .db()
          .prepare(
            "SELECT count(*) AS n FROM jobs WHERE install_id = ? AND status IN ('queued', 'running')",
          )
          .get(badId),
      ).toEqual({ n: 0 });
    }

    // 4. Workflow create HTTP 409 (already exists on reconciled retry) polls to completion cleanly without duplicating an instance.
    const s409 = setup();
    const id409 = "ishared40901";
    seedShared(s409, id409, "sh-409");
    const fetch409: typeof fetch = async (inputArg, init) => {
      const url = typeof inputArg === "string" ? inputArg : inputArg.toString();
      if (
        url.includes("/workflows/oa-s-manage-install/instances") &&
        init?.body
      ) {
        const parsed = JSON.parse(String(init.body)) as {
          instance_id?: string;
          id?: string;
        };
        expect(typeof parsed.instance_id).toBe("string");
        expect(parsed.instance_id).not.toBe("");
        expect(parsed.id).toBeUndefined();
        const instanceId = parsed.instance_id as string;
        // Simulate instance already existing and completing the job.
        s409
          .db()
          .prepare(
            "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?, ?, ?, 'vars.done', ?)",
          )
          .run(
            NOW,
            `job:${instanceId}`,
            id409,
            JSON.stringify({
              action: "backfill_byok_key",
              status: "backfilled",
            }),
          );
        s409
          .db()
          .prepare(
            "UPDATE jobs SET status='done', finished_at=?, updated_at=? WHERE id=?",
          )
          .run(NOW, NOW, instanceId);
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10405, message: "already exists" }],
            messages: [],
            result: null,
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      return s409.fake.fetch(inputArg, init);
    };
    const p409 = s409.mk({ cf: s409.cfWith(fetch409) });
    expect(
      keep(
        await p409.backfillByokKey("staging", {
          dryRun: false,
          pollMs: 1,
          timeoutMs: 5,
        }),
      ),
    ).toEqual([{ id: id409, topology: "shared", outcome: "backfilled" }]);

    // 5. Committed INSERT INTO jobs + malformed HTTP 200 {"success":true,"result":[]} response:
    // reconciles by exact job ID + immutable identity/args, starts workflow ONCE, and verifies outcome
    // with zero stranded queued jobs.
    const sMalCommit = setup();
    const idMalCommit = "isharedmc001";
    seedShared(sMalCommit, idMalCommit, "sh-mal-commit");
    let malCommitOnce = true;
    const malCommitFetch: typeof fetch = async (inputArg, init) => {
      const url = typeof inputArg === "string" ? inputArg : inputArg.toString();
      if (
        malCommitOnce &&
        url.includes("/d1/database/") &&
        url.endsWith("/query") &&
        init?.body &&
        String(init.body).includes("INSERT INTO jobs")
      ) {
        malCommitOnce = false;
        // Let SQLite actually commit INSERT INTO jobs, then return a malformed HTTP 200 envelope.
        await sMalCommit.fake.fetch(inputArg, init);
        return new Response(JSON.stringify({ success: true, result: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return sMalCommit.fake.fetch(inputArg, init);
    };
    sMalCommit.fake.onWorkflowCreate = (_workflow, body) => {
      sMalCommit
        .db()
        .prepare(
          "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?, ?, ?, 'vars.done', ?)",
        )
        .run(
          NOW,
          `job:${body.id}`,
          idMalCommit,
          JSON.stringify({
            action: "backfill_byok_key",
            status: "backfilled",
          }),
        );
      sMalCommit
        .db()
        .prepare(
          "UPDATE jobs SET status='done', finished_at=?, updated_at=? WHERE id=?",
        )
        .run(NOW, NOW, body.id);
    };
    const pMalCommit = sMalCommit.mk({ cf: sMalCommit.cfWith(malCommitFetch) });
    expect(
      keep(
        await pMalCommit.backfillByokKey("staging", {
          dryRun: false,
          pollMs: 1,
          timeoutMs: 5,
        }),
      ),
    ).toEqual([{ id: idMalCommit, topology: "shared", outcome: "backfilled" }]);
    expect(sMalCommit.fake.workflowInstances.length).toBe(1);
    expect(malCommitOnce).toBe(false);
    expect(
      sMalCommit
        .db()
        .prepare(
          "SELECT count(*) AS n FROM jobs WHERE install_id = ? AND status IN ('queued', 'running')",
        )
        .get(idMalCommit),
    ).toEqual({ n: 0 });

    // 6. Uncommitted INSERT INTO jobs + malformed HTTP 200 {"success":true,"result":[]} response:
    // reconciles (row absent), fails cleanly with d1_malformed_response and ZERO workflow starts.
    const sMalNoCommit = setup();
    const idMalNoCommit = "isharedmn001";
    seedShared(sMalNoCommit, idMalNoCommit, "sh-mal-nocommit");
    const malNoCommitFetch: typeof fetch = async (inputArg, init) => {
      const url = typeof inputArg === "string" ? inputArg : inputArg.toString();
      if (
        url.includes("/d1/database/") &&
        url.endsWith("/query") &&
        init?.body &&
        String(init.body).includes("INSERT INTO jobs")
      ) {
        // Return malformed HTTP 200 envelope WITHOUT committing INSERT INTO jobs.
        return new Response(JSON.stringify({ success: true, result: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return sMalNoCommit.fake.fetch(inputArg, init);
    };
    const pMalNoCommit = sMalNoCommit.mk({
      cf: sMalNoCommit.cfWith(malNoCommitFetch),
    });
    expect(
      keep(
        await pMalNoCommit.backfillByokKey("staging", {
          dryRun: false,
          pollMs: 1,
          timeoutMs: 5,
        }),
      ),
    ).toEqual([
      {
        id: idMalNoCommit,
        topology: "shared",
        outcome: "failed",
        reason: "d1_malformed_response",
      },
    ]);
    expect(sMalNoCommit.fake.workflowInstances.length).toBe(0);
    expect(
      sMalNoCommit
        .db()
        .prepare("SELECT count(*) AS n FROM jobs WHERE install_id = ?")
        .get(idMalNoCommit),
    ).toEqual({ n: 0 });
  });

  it("refuses another env", async () => {
    const s = setup();
    expect(await fails(s.p.backfillByokKey("prod" as Env))).toBeInstanceOf(
      ProvisionRefused,
    );
  });
});
