// Phase 2D: Automated Two-Step DO Upload in WfpProvisioner (Step A unbound +
// migrations -> Step B keep_assets: true + full bindings + no migrations) with
// crash-safe retry recovery. Deterministic, zero real sleeps/timers.
import { describe, expect, it, vi } from "vitest";
import { DoStepRequired, LostLease, ProvisionRefused } from "../src/wfp.js";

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

import { expectReleaseBindings } from "./binding-manifest.ts";
import {
  introducedClasses,
  migrationsThrough,
  streamHubReleases,
} from "./fixtures/streamhub-releases.ts";
import {
  BASE_TAG,
  BASE_TEMPLATE,
  FOREIGN_TAG,
  fails,
  initLifecycleHarness,
  input,
  keep,
  LEDGER_TAG,
  metaOf,
  setup,
  uploads,
} from "./wfp-lifecycle-harness.ts";

initLifecycleHarness(H.SENSITIVE, G);

const doBindingClasses = (meta: {
  bindings: { type: string; class_name?: string }[];
}) =>
  meta.bindings
    .filter((b) => b.type === "durable_object_namespace")
    .map((b) => b.class_name as string);

const assetSessionsSince = (
  log: { method: string; path: string; status: number }[],
  from: number,
) =>
  log
    .slice(from)
    .filter(
      (e) => e.method === "POST" && e.path.endsWith("/assets-upload-session"),
    );

describe("Phase 2D: automated two-step DO upload", () => {
  it("normal release (no new bound DO class) keeps single-step upload unchanged", async () => {
    const s = setup();
    s.fake.enforceDoClassBeforeBind = true;
    const p = s.mk({ autoTwoStepDoUpload: true });
    const inst = keep(await p.create(input()));
    const from = s.fake.log.length;

    const r = keep(await p.upgrade(inst.id, "0.24.0"));
    expect(r).toMatchObject({ ok: true, rolledBack: false });

    const ups = uploads(s.fake, from).filter((u) => u.status === 200);
    expect(ups).toHaveLength(1);
    const meta = metaOf(ups[0]?.body as string);
    expect(meta.assets.jwt).toMatch(/^jwt-/);
    expect(meta.keep_assets).toBeUndefined();
    expect(meta.migrations).toBeUndefined();
    expect(assetSessionsSince(s.fake.log, from)).toHaveLength(1);
    expectReleaseBindings(meta.bindings);
  });

  it("unbound DO class addition keeps single-step upload unchanged", async () => {
    const s = setup();
    s.fake.enforceDoClassBeforeBind = true;
    const p = s.mk({ autoTwoStepDoUpload: true });
    const inst = keep(await p.create(input()));
    const from = s.fake.log.length;

    const r = keep(await p.upgrade(inst.id, "0.25.0"));
    expect(r).toMatchObject({ ok: true, rolledBack: false });

    const ups = uploads(s.fake, from).filter((u) => u.status === 200);
    expect(ups).toHaveLength(1);
    const meta = metaOf(ups[0]?.body as string);
    expect(meta.migrations).toEqual({
      old_tag: BASE_TAG,
      new_tag: LEDGER_TAG,
      steps: [{ new_sqlite_classes: ["Ledger"] }],
    });
    expect(meta.keep_assets).toBeUndefined();
    expect(s.row(inst.id).do_migration_tag).toBe(LEDGER_TAG);
  });

  it("default (autoTwoStepDoUpload unset/false) keeps DoStepRequired safety guard intact", async () => {
    const { v5, bridge, bound } = streamHubReleases(BASE_TEMPLATE);
    const s = setup({
      specs: {
        "0.23.0": { template: v5 },
        "0.24.0": { template: bridge },
        "0.25.0": { template: bound },
      },
    });
    s.fake.enforceDoClassBeforeBind = true;
    const p = s.mk({ releaseVersions: async () => ["0.24.0", "0.25.0"] });
    const { id } = keep(await p.create(input()));
    const e = await fails(p.upgrade(id, "0.25.0"));
    expect(e).toBeInstanceOf(DoStepRequired);
    expect((e as DoStepRequired).step).toBe("0.24.0");
  });

  it("new bound SQLite DO class (v5 -> v6 StreamHub) executes Step A unbound+migrations then Step B keep_assets+full bindings", async () => {
    const { v5, bound } = streamHubReleases(BASE_TEMPLATE);
    const s = setup({
      specs: {
        "0.23.0": { template: v5 },
        "0.25.0": { template: bound },
      },
    });
    s.fake.enforceDoClassBeforeBind = true;
    const p = s.mk({ autoTwoStepDoUpload: true });
    const { id } = keep(await p.create(input()));
    expect(s.row(id).do_migration_tag).toBe("v5");
    expect(s.scriptOf(id)?.migratedClasses.has("StreamHub")).toBe(false);

    const from = s.fake.log.length;
    const r = keep(await p.upgrade(id, "0.25.0"));
    expect(r).toMatchObject({ ok: true, rolledBack: false, to: "0.25.0" });

    // Step A (200) + Step B (200) (uploads() filters out 412 probes); only ONE assets upload session.
    const allUps = uploads(s.fake, from);
    expect(allUps.map((u) => u.status)).toEqual([200, 200]);
    expect(assetSessionsSince(s.fake.log, from)).toHaveLength(1);

    const stepA = metaOf(allUps[0]?.body as string);
    const stepB = metaOf(allUps[1]?.body as string);

    // Step A: migrates v5 -> v6, uploads assets, omits ONLY StreamHub while keeping live DOs bound.
    expect(stepA.migrations).toEqual({
      old_tag: "v5",
      new_tag: "v6",
      steps: [{ new_sqlite_classes: ["StreamHub"] }],
    });
    expect(stepA.assets.jwt).toMatch(/^jwt-/);
    expect(stepA.keep_assets).toBeUndefined();
    expect(doBindingClasses(stepA)).not.toContain("StreamHub");
    expect(doBindingClasses(stepA)).toEqual(
      expect.arrayContaining([
        "ArtifactRuntime",
        "DirectorySync",
        "UserPresence",
        "BusHub",
        "DocRoom",
      ]),
    );
    expectReleaseBindings(stepA.bindings);

    // Step B: keep_assets: true, NO migrations, FULL bindings including STREAM_HUB.
    expect(stepB.migrations).toBeUndefined();
    expect(stepB.assets.jwt).toBeUndefined();
    expect(stepB.keep_assets).toBe(true);
    expect(stepB.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(doBindingClasses(stepB)).toContain("StreamHub");
    expect(stepB.bindings).toContainEqual(
      expect.objectContaining({
        type: "durable_object_namespace",
        name: "STREAM_HUB",
        class_name: "StreamHub",
      }),
    );
    expectReleaseBindings(stepB.bindings);

    // Final live & Platform D1 state.
    expect(s.scriptOf(id)?.hasAssets).toBe(true);
    expect(s.scriptOf(id)?.migrationTag).toBe("v6");
    expect(s.scriptOf(id)?.migratedClasses.has("StreamHub")).toBe(true);
    expect(s.row(id)).toMatchObject({
      state: "active",
      version: "0.25.0",
      previous_version: "0.23.0",
      do_migration_tag: "v6",
      lease: null,
    });
    const storedMeta = JSON.parse(s.stored(id, "0.25.0")?.metadata as string);
    expect(doBindingClasses(storedMeta)).toContain("StreamHub");
    expect(storedMeta.keep_assets).toBeUndefined();
    expect(storedMeta.migrations).toBeUndefined();

    // Rollback across a DO tag move remains refused (forward-fix only).
    const rb = await fails(p.rollback(id));
    expect(rb).toBeInstanceOf(ProvisionRefused);
    expect(rb.message).toMatch(/forward-fix only/);
  });

  it("handles new_classes (KV-backed DO) and multi-tag jumps (v3 -> v6) in one two-step pair", async () => {
    const v3Migs = migrationsThrough(BASE_TEMPLATE, "v3");
    const v3Classes = introducedClasses(v3Migs);
    const v3Tpl = {
      ...BASE_TEMPLATE,
      migrations: v3Migs,
      durable_objects: {
        bindings: BASE_TEMPLATE.durable_objects.bindings.filter(
          (b: { class_name: string }) => v3Classes.has(b.class_name),
        ),
      },
    };
    const { bound: v6Bound } = streamHubReleases(BASE_TEMPLATE);
    const v7KvBound = {
      ...v6Bound,
      migrations: [
        ...v6Bound.migrations,
        { tag: "v7-kv", new_classes: ["EphemeralCache"] },
      ],
      durable_objects: {
        bindings: [
          ...v6Bound.durable_objects.bindings,
          { name: "EPHEMERAL_CACHE", class_name: "EphemeralCache" },
        ],
      },
    };
    const s = setup({
      specs: {
        "0.23.0": { template: v3Tpl },
        "0.25.0": { template: v7KvBound },
      },
    });
    s.fake.enforceDoClassBeforeBind = true;
    const p = s.mk({ autoTwoStepDoUpload: true });
    const { id } = keep(await p.create(input()));
    expect(s.row(id).do_migration_tag).toBe("v3");

    const from = s.fake.log.length;
    const r = keep(await p.upgrade(id, "0.25.0"));
    expect(r).toMatchObject({ ok: true, rolledBack: false });

    const allUps = uploads(s.fake, from);
    expect(allUps.map((u) => u.status)).toEqual([200, 200]);

    const stepA = metaOf(allUps[0]?.body as string);
    const stepB = metaOf(allUps[1]?.body as string);

    expect(stepA.migrations).toMatchObject({
      old_tag: "v3",
      new_tag: "v7-kv",
    });
    expect(stepA.migrations.steps).toHaveLength(4);
    for (const cls of ["BusHub", "DocRoom", "StreamHub", "EphemeralCache"])
      expect(doBindingClasses(stepA)).not.toContain(cls);
    for (const cls of ["ArtifactRuntime", "DirectorySync", "UserPresence"])
      expect(doBindingClasses(stepA)).toContain(cls);

    expect(stepB.keep_assets).toBe(true);
    expect(stepB.migrations).toBeUndefined();
    for (const cls of [
      "ArtifactRuntime",
      "DirectorySync",
      "UserPresence",
      "BusHub",
      "DocRoom",
      "StreamHub",
      "EphemeralCache",
    ])
      expect(doBindingClasses(stepB)).toContain(cls);

    expect(s.row(id).do_migration_tag).toBe("v7-kv");
    expect(s.scriptOf(id)?.hasAssets).toBe(true);
  });

  it("crash/retry between Step A and Step B (HTTP 500 on Step B) recovers idempotently with zero lost assets or duplicate migrations", async () => {
    const { v5, bound } = streamHubReleases(BASE_TEMPLATE);
    const s = setup({
      specs: {
        "0.23.0": { template: v5 },
        "0.25.0": { template: bound },
      },
    });
    s.fake.enforceDoClassBeforeBind = true;
    const p1 = s.mk({ autoTwoStepDoUpload: true });
    const { id } = keep(await p1.create(input()));

    // Fail Step B (skip probe PUT + Step A PUT, fail all 3 cfClient retries on Step B).
    s.fake.inject(
      (method, path) =>
        method === "PUT" &&
        path.includes(`/workers/dispatch/namespaces/${s.target.ns}/scripts/`) &&
        !path.endsWith("/secrets"),
      { status: 500, message: "simulated Step B outage", skip: 2, times: 3 },
    );

    const failFrom = s.fake.log.length;
    const first = keep(await p1.upgrade(id, "0.25.0"));
    expect(first).toMatchObject({
      ok: false,
      rolledBack: false,
      forwardFix: true,
    });
    expect(s.audit(id)).toContain("upgrade.incomplete");
    // Step A landed: Cloudflare migrated to v6, D1 recorded v6, version stays on 0.23.0 for clean retry.
    expect(s.scriptOf(id)?.migrationTag).toBe("v6");
    expect(s.scriptOf(id)?.hasAssets).toBe(true);
    expect(s.row(id)).toMatchObject({
      state: "active",
      version: "0.23.0",
      do_migration_tag: "v6",
      lease: null,
    });
    expect(uploads(s.fake, failFrom).map((u) => u.status)).toEqual([
      200, 500, 500, 500,
    ]);

    // Rollback across the already-migrated Step A tag is refused.
    await fails(s.mk({ autoTwoStepDoUpload: true }).rollback(id));

    // Retry the exact same upgrade: probes v6, skips Step A, sends NO migrations, attaches full bindings!
    const retryFrom = s.fake.log.length;
    const second = keep(
      await s.mk({ autoTwoStepDoUpload: true }).upgrade(id, "0.25.0"),
    );
    expect(second).toMatchObject({ ok: true, rolledBack: false, to: "0.25.0" });

    const retryUps = uploads(s.fake, retryFrom);
    expect(retryUps.map((u) => u.status)).toEqual([200]);
    const retryMeta = metaOf(retryUps[0]?.body as string);
    expect(retryMeta.migrations).toBeUndefined();
    expect(doBindingClasses(retryMeta)).toContain("StreamHub");
    expectReleaseBindings(retryMeta.bindings);
    // Zero 400/10061 errors across the entire run.
    expect(s.fake.log.some((e) => e.status === 400)).toBe(false);
    expect(s.scriptOf(id)?.hasAssets).toBe(true);
    expect(s.row(id)).toMatchObject({
      state: "active",
      version: "0.25.0",
      do_migration_tag: "v6",
    });
  });

  it("crash/retry between Step A and Step B when lease is lost (Workflow resume) recovers cleanly", async () => {
    const { v5, bound } = streamHubReleases(BASE_TEMPLATE);
    const s = setup({
      specs: {
        "0.23.0": { template: v5 },
        "0.25.0": { template: bound },
      },
    });
    s.fake.enforceDoClassBeforeBind = true;
    const JOB = "job:two-step-resume";
    const { id } = keep(await s.p.create(input()));

    // Simulate a Worker crash / lease takeover right after Step A persists do_migration_tag:
    // intercept Step B's PUT by rotating the lease to another attempt of the same job first.
    let scriptPuts = 0;
    const p1 = s.mk({
      autoTwoStepDoUpload: true,
      leaseHolder: JOB,
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        if (
          req.method === "PUT" &&
          req.url.includes(
            `/workers/dispatch/namespaces/${s.target.ns}/scripts/`,
          ) &&
          !req.url.endsWith("/secrets")
        ) {
          scriptPuts++;
          // Put 1 = probe (412), Put 2 = Step A (200); on Put 2 completion, bump lease so Step B hits LostLease.
          if (scriptPuts === 2) {
            const res = await s.fake.fetch(u, init);
            // Keep the job prefix on the lease (as a retry takeover would), invalidating p1's attempt token.
            const cur = s.row(id).lease as string;
            const prefix = cur.slice(0, cur.indexOf("."));
            s.db()
              .prepare("UPDATE installs SET lease = ? WHERE id = ?")
              .run(`${prefix}.${"b".repeat(32)}`, id);
            return res;
          }
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });

    const lost = await fails(p1.upgrade(id, "0.25.0"));
    expect(lost).toBeInstanceOf(LostLease);
    // Row stays upgrading with version still 0.23.0; Cloudflare already moved to v6.
    expect(s.row(id).state).toBe("upgrading");
    expect(s.row(id).version).toBe("0.23.0");
    expect(s.scriptOf(id)?.migrationTag).toBe("v6");

    // Workflow retries with the same leaseHolder: resumes upgrading, probes v6, completes Step B!
    const retryFrom = s.fake.log.length;
    const recovered = keep(
      await s
        .mk({ autoTwoStepDoUpload: true, leaseHolder: JOB })
        .upgrade(id, "0.25.0"),
    );
    expect(recovered).toMatchObject({ ok: true, to: "0.25.0" });
    const retryUps = uploads(s.fake, retryFrom);
    expect(retryUps.map((u) => u.status)).toEqual([200]);
    const retryMeta = metaOf(retryUps[0]?.body as string);
    expect(retryMeta.migrations).toBeUndefined();
    expect(doBindingClasses(retryMeta)).toContain("StreamHub");
    expect(s.scriptOf(id)?.hasAssets).toBe(true);
    expect(s.row(id)).toMatchObject({
      state: "active",
      version: "0.25.0",
      do_migration_tag: "v6",
      lease: null,
    });
  });

  it("crash BEFORE Platform D1 persists Step A tag still recovers cleanly via Cloudflare live probe", async () => {
    const { v5, bound } = streamHubReleases(BASE_TEMPLATE);
    const s = setup({
      specs: {
        "0.23.0": { template: v5 },
        "0.25.0": { template: bound },
      },
    });
    s.fake.enforceDoClassBeforeBind = true;
    const { id } = keep(await s.p.create(input()));

    // Fail the D1 UPDATE that writes do_migration_tag right after Step A lands.
    let failD1TagWrite = true;
    const p1 = s.mk({
      autoTwoStepDoUpload: true,
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        if (
          failD1TagWrite &&
          req.method === "POST" &&
          req.url.includes("/query")
        ) {
          const text = await req.clone().text();
          if (
            text.includes("do_migration_tag = ?") &&
            text.includes("UPDATE installs")
          ) {
            failD1TagWrite = false;
            return Response.json(
              {
                success: false,
                errors: [{ code: 7500, message: "d1 transient write fail" }],
              },
              { status: 400 },
            );
          }
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });

    const first = keep(await p1.upgrade(id, "0.25.0"));
    expect(first).toMatchObject({
      ok: false,
      rolledBack: false,
      forwardFix: true,
    });
    // D1 STILL has stale v5, while Cloudflare live script is already v6!
    expect(s.row(id).do_migration_tag).toBe("v5");
    expect(s.scriptOf(id)?.migrationTag).toBe("v6");

    // Retry probes Cloudflare -> sees live v6 (overrides stale D1 v5) -> skips Step A -> binds StreamHub!
    const retryFrom = s.fake.log.length;
    const p2 = s.mk({ autoTwoStepDoUpload: true });
    const recovered = keep(await p2.upgrade(id, "0.25.0"));
    expect(recovered).toMatchObject({ ok: true, to: "0.25.0" });
    expect(p2.notes.join("\n")).toMatch(
      /live migration tag is v6, the journal says v5/,
    );
    const retryUps = uploads(s.fake, retryFrom);
    expect(retryUps.map((u) => u.status)).toEqual([200]);
    const retryMeta = metaOf(retryUps[0]?.body as string);
    expect(retryMeta.migrations).toBeUndefined();
    expect(doBindingClasses(retryMeta)).toContain("StreamHub");
    expect(s.row(id)).toMatchObject({
      state: "active",
      version: "0.25.0",
      do_migration_tag: "v6",
      lease: null,
    });
  });

  it("failure in Step A fails cleanly with zero partial state corruption and never attempts Step B", async () => {
    const { v5, bound } = streamHubReleases(BASE_TEMPLATE);
    const s = setup({
      specs: {
        "0.23.0": { template: v5 },
        "0.25.0": { template: bound },
      },
    });
    s.fake.enforceDoClassBeforeBind = true;
    const p = s.mk({ autoTwoStepDoUpload: true });
    const { id } = keep(await p.create(input()));
    const beforeScriptUploads = s.scriptOf(id)?.uploads ?? 0;

    // Fail Step A with HTTP 400 (skip probe PUT).
    s.fake.inject(
      (method, path) =>
        method === "PUT" &&
        path.includes(`/workers/dispatch/namespaces/${s.target.ns}/scripts/`) &&
        !path.endsWith("/secrets"),
      { status: 400, message: "simulated Step A refusal", skip: 1, times: 1 },
    );

    const from = s.fake.log.length;
    const err = await fails(p.upgrade(id, "0.25.0"));
    expect(err.message).toMatch(/simulated Step A refusal/);
    // Step A (400); Step B was NEVER attempted (uploads() excludes 412 probe).
    expect(uploads(s.fake, from).map((u) => u.status)).toEqual([400]);
    expect(s.scriptOf(id)?.uploads).toBe(beforeScriptUploads);
    expect(s.scriptOf(id)?.migrationTag).toBe("v5");
    expect(s.row(id)).toMatchObject({
      state: "active",
      version: "0.23.0",
      do_migration_tag: "v5",
      lease: null,
    });
    expect(s.audit(id)).not.toContain("upgrade.incomplete");

    // Subsequent retry succeeds cleanly with full Step A -> Step B.
    const retryFrom = s.fake.log.length;
    const r = keep(
      await s.mk({ autoTwoStepDoUpload: true }).upgrade(id, "0.25.0"),
    );
    expect(r).toMatchObject({ ok: true, to: "0.25.0" });
    expect(uploads(s.fake, retryFrom).map((u) => u.status)).toEqual([200, 200]);
    expect(s.row(id)).toMatchObject({
      state: "active",
      version: "0.25.0",
      do_migration_tag: "v6",
    });
  });

  it("refuses an unknown/foreign live DO tag even when autoTwoStepDoUpload is enabled", async () => {
    const s = setup();
    s.fake.enforceDoClassBeforeBind = true;
    const p = s.mk({ autoTwoStepDoUpload: true });
    const inst = keep(await p.create(input()));

    // Pre-flight refusal when Platform D1 journal holds a foreign tag.
    s.db()
      .prepare("UPDATE installs SET do_migration_tag = ? WHERE id = ?")
      .run(FOREIGN_TAG, inst.id);
    const w = s.fake.writes().length;
    const preflight = await fails(p.upgrade(inst.id, "0.26.0"));
    expect(preflight).toBeInstanceOf(ProvisionRefused);
    expect(preflight.message).toMatch(/forward-fix only/);
    expect(s.fake.writes().length).toBe(w);

    // Post-probe refusal when Platform D1 journal is valid but Cloudflare live tag is foreign.
    s.db()
      .prepare("UPDATE installs SET do_migration_tag = ? WHERE id = ?")
      .run(BASE_TAG, inst.id);
    const sc = s.scriptOf(inst.id);
    if (sc) sc.migrationTag = FOREIGN_TAG;
    const probeFrom = s.fake.log.length;
    const probed = await fails(p.upgrade(inst.id, "0.26.0"));
    expect(probed).toBeInstanceOf(ProvisionRefused);
    expect(probed.message).toMatch(/forward-fix only/);
    expect(uploads(s.fake, probeFrom)).toHaveLength(0);
    expect(
      s.fake.log.slice(probeFrom).filter((e) => e.status === 412),
    ).toHaveLength(1);
  });

  it("FakeCf enforceDoClassBeforeBind proves a single-step bind-at-migration PUT fails with 10061", async () => {
    const { v5, bound } = streamHubReleases(BASE_TEMPLATE);
    const s = setup({
      specs: {
        "0.23.0": { template: v5 },
        "0.25.0": { template: bound },
      },
    });
    s.fake.enforceDoClassBeforeBind = true;
    const { id } = keep(await s.p.create(input()));
    const script = s.scriptOf(id);
    if (!script) throw new Error("expected script");
    const cf = s.cfWith();
    const { jwt } = await cf.assetsUpload(s.target, script.name, []);
    const badMeta = {
      ...script.metadata,
      assets: { config: {}, jwt },
      migrations: {
        old_tag: "v5",
        new_tag: "v6",
        steps: [{ new_sqlite_classes: ["StreamHub"] }],
      },
      bindings: [
        ...script.metadata.bindings,
        {
          type: "durable_object_namespace",
          name: "STREAM_HUB",
          class_name: "StreamHub",
        },
      ],
    };
    const e = await fails(
      cf.scriptUpload(s.target, script.name, badMeta, [
        {
          name: "index.js",
          type: "esm",
          bytes: new TextEncoder().encode("export default {};"),
        },
      ]),
    );
    expect(e.message).toMatch(/10061/);
    expect(e.message).toMatch(/StreamHub/);
  });
});
