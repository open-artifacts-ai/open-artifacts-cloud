import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { epochBumpSql } from "../src/metadata.js";
import {
  HOSTED_DEFAULT_VARS,
  platformNames,
  registryKey,
} from "../src/names.js";
import { canonicalJson } from "../src/platform.js";
import {
  BROKER_GOOGLE_CLIENT_ID,
  HOSTED_DOMAINS,
  ProvisionRefused,
  ProvisionRetry,
  provisionErrorCode,
  type WfpProvisioner,
} from "../src/wfp.js";
import { scheduleFields } from "./schedule-fields.js";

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
  BASE_TEMPLATE,
  CODES,
  callsTo,
  EMAILS,
  enc,
  epochOf,
  FOREIGN_TAG,
  fails,
  HOOK_VARS,
  haystacks,
  initLifecycleHarness,
  input,
  keep,
  LEASE,
  LEDGER_TAG,
  metaOf,
  modulesText,
  NOW,
  OWNER,
  probes,
  ROOT,
  type S,
  setup,
  unhealthyAt,
  uploads,
  versionRows,
} from "./wfp-lifecycle-harness.ts";

const SENSITIVE = initLifecycleHarness(H.SENSITIVE, G);

describe("fix round 2", () => {
  it("H1/L9: two callers both pass pre-flight; exactly one wins the claim and the other is refused before any upload", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const p2 = s.mk();
    let hooked = false;
    let second: Awaited<ReturnType<WfpProvisioner["updateVars"]>> | undefined;
    const p1 = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        const body = req.method === "POST" ? await req.clone().text() : "";
        // p1's claim is about to run: p2 passes pre-flight, claims and finishes first.
        if (!hooked && body.includes("UPDATE installs SET state = ?1, lease")) {
          hooked = true;
          second = await p2.updateVars(inst.id, {
            ...CODES,
            AUTH_DOMAINS: "finqore.test",
          });
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });
    const from = s.fake.log.length;
    const e = await fails(p1.upgrade(inst.id, "0.24.0"));
    expect(hooked).toBe(true);
    expect(second?.ok).toBe(true);
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/changed since pre-flight/);
    // Only p2's one upload; p1 uploaded nothing and the install keeps p2's vars.
    expect(uploads(s.fake, from)).toHaveLength(1);
    expect(s.row(inst.id)).toMatchObject({
      version: "0.23.0",
      state: "active",
      lease: null,
    });
    expect(JSON.parse(s.row(inst.id).vars).AUTH_DOMAINS).toBe("finqore.test");
    expect(s.row(inst.id).row_version).toBeGreaterThan(0);
  });

  it("M2: no lifecycle operation calls publish_artifact; the selftest is read-only against the recorded welcome artifact", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const from = s.fake.raw.length;
    await s.p.upgrade(inst.id, "0.24.0");
    await s.p.rollback(inst.id);
    await s.p.updateVars(inst.id, { ...CODES, FEATURES: "beta" });
    unhealthyAt(s, "0.24.0");
    await s.p.upgrade(inst.id, "0.24.0").catch(() => undefined);
    s.fake.health = undefined;
    expect(s.fake.artifacts.size).toBe(1);
    const mcp = s.fake.raw
      .slice(from)
      .filter((x) => x.path.endsWith("/mcp"))
      .map((x) => x.body);
    expect(mcp.length).toBeGreaterThan(0);
    expect(mcp.some((b) => b.includes("publish_artifact"))).toBe(false);
    expect(mcp.some((b) => b.includes('"list_artifacts"'))).toBe(true);
    expect(mcp.some((b) => b.includes('"get_artifact"'))).toBe(false);
  });

  it("M2: a revoked owner PAT is refused in pre-flight with zero writes", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.installDb(inst.id).prepare("UPDATE tokens SET revoked_at = 1").run();
    const w = s.fake.writes().length;
    for (const op of [
      () => s.p.upgrade(inst.id, "0.24.0"),
      () => s.p.updateVars(inst.id, {}),
    ]) {
      const e = await fails(op());
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toMatch(/owner token .* was refused/);
    }
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("M3: a lease that expires mid-delete and is taken by a second claimant stops the first with 'lost the lease'", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const bucket = `oa-s-${inst.id}`;
    for (let k = 0; k < 3; k++) s.fake.r2Seed(bucket, `files/${k}`, enc("x"));
    s.fake.r2PerPage = 1;
    const p2 = s.mk();
    let second: unknown;
    let hooked = false;
    const p1 = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        if (
          !hooked &&
          req.method === "DELETE" &&
          req.url.includes("/objects/")
        ) {
          hooked = true;
          await s.clock.sleep(LEASE + 1);
          second = await p2.delete(inst.id, inst.id);
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });
    const e = await fails(p1.delete(inst.id, inst.id));
    expect(e.message).toMatch(/lost the lease/);
    expect(second).toEqual({ id: inst.id, ok: true, state: "deleted" });
    expect(s.row(inst.id)).toMatchObject({ state: "deleted", lease: null });
    expect(s.audit(inst.id)).toContain("delete.lost_lease");
  });

  it("M3: finish() that finds the lease gone is an error, audited, not a success", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const p1 = s.mk({
      fetch: (async (u: RequestInfo | URL, init?: RequestInit) => {
        if (
          String(u).endsWith("/mcp") &&
          String(init?.body).includes("list_artifacts")
        )
          s.db()
            .prepare("UPDATE installs SET lease = 'other' WHERE id = ?")
            .run(inst.id);
        return s.fake.fetch(u, init);
      }) as typeof fetch,
    });
    const e = await fails(p1.updateVars(inst.id, { FEATURES: "beta" }));
    expect(e.message).toMatch(/lost the lease/);
    expect(s.audit(inst.id)).toContain("vars.lost_lease");
  });

  it("L1: the D1 actually deleted is resolved by id and must be names(id)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const d1 = s.row(inst.id).d1_id as string;
    const p = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        if (req.method === "GET" && req.url.endsWith(`/d1/database/${d1}`))
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: { uuid: d1, name: "oa-s-platform" },
          });
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });
    const e = await fails(p.delete(inst.id, inst.id));
    expect(e.name).toBe("ForeignResource");
    expect(s.fake.d1.has(d1)).toBe(true);
    expect(s.row(inst.id).state).toBe("deleting");
  });

  it("L2: a creating install whose create ended can be deleted, unmapping first", async () => {
    const s = setup();
    s.fake.health = () => ({ ok: false });
    await fails(s.p.create(input()));
    s.fake.health = undefined;
    const id = (
      s.db().prepare("SELECT id FROM installs").get() as { id: string }
    ).id;
    expect(s.row(id)).toMatchObject({ state: "creating", lease: null });
    const from = s.fake.log.length;
    expect(await s.p.delete(id, id)).toEqual({
      id,
      ok: true,
      state: "deleted",
    });
    const dels = s.fake.log.slice(from).filter((e) => e.method === "DELETE");
    expect(dels[0]?.path).toContain(`/namespaces/${s.hostsId}/values/`);
    expect(s.fake.kvValues(s.hostsId).size).toBe(0);
  });

  it("L3: a rollback that would move forward is refused (use upgrade)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    expect(keep(await s.p.rollback(inst.id))).toMatchObject({ ok: true });
    const from = s.fake.log.length;
    const e = await fails(s.p.rollback(inst.id));
    expect(e.message).toMatch(/newer than 0\.23\.0; use upgrade/);
    expect(uploads(s.fake, from)).toHaveLength(0);
  });

  it("L4: an unapplied migration that sorts before an applied one is refused before any write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const w = s.fake.writes().length;
    const e = await fails(s.p.upgrade(inst.id, "0.27.0"));
    expect(e.message).toMatch(/0002_zz_out_of_order\.sql sorts before/);
    expect(s.fake.writes().length).toBe(w);
  });

  it("L5: the live tag is probed; a rollback whose live tag differs from the journal is refused, and an upgrade re-runs the DO rule on the live tag", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    const sc = s.scriptOf(inst.id);
    if (!sc) throw new Error("no script");
    sc.migrationTag = FOREIGN_TAG;
    let from = s.fake.log.length;
    const e = await fails(s.p.rollback(inst.id));
    expect(e.message).toMatch(
      new RegExp(`live Durable Object migration tag is ${FOREIGN_TAG}`),
    );
    expect(probes(s.fake, from)).toHaveLength(1);
    expect(uploads(s.fake, from)).toHaveLength(0);
    sc.migrationTag = "v9";
    from = s.fake.log.length;
    const u = await fails(s.p.upgrade(inst.id, "0.28.0"));
    expect(u.message).toMatch(/v9 is not in this release/);
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(s.row(inst.id)).toMatchObject({
      version: "0.24.0",
      state: "active",
      lease: null,
    });
  });

  it("L7: a failure after the upload gives a structured result and an audit row", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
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
    const r = keep(await p.upgrade(inst.id, "0.24.0"));
    expect(r).toMatchObject({ ok: false, rolledBack: false, forwardFix: true });
    expect(r.reason).toMatch(/boom/);
    expect(s.audit(inst.id)).toContain("upgrade.incomplete");
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("L8: delete removes the PAT and hook-key files", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(
        input("redqa", { testHooks: true, bundle: "redline", vars: HOOK_VARS }),
      ),
    );
    const dir = s.patDir;
    const files = [`${inst.appHost}-pat-token`, `${inst.appHost}-hook-key`];
    for (const f of files) expect(existsSync(join(dir, f))).toBe(true);
    await s.p.delete(inst.id, inst.id);
    for (const f of files) expect(existsSync(join(dir, f))).toBe(false);
  });

  it("N2: rotation reports a codes-off install that is not active as nothing to rotate", async () => {
    const s = setup();
    const off = keep(await s.p.create(input("gamma")));
    s.db()
      .prepare("UPDATE installs SET state = 'upgrading' WHERE id = ?")
      .run(off.id);
    const out = keep(await s.p.rotateTurnstileSecret("staging"));
    expect(out).toEqual([{ id: off.id, ok: true, rotated: false }]);
  });

  it("N3: rollback runs checkFloorSeq", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    s.db().prepare("UPDATE release_floor SET floor_seq = 5").run();
    expect((await fails(s.p.rollback(inst.id))).message).toMatch(/below 5/);
  });

  it("N4: stored metadata holds no email", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    expect(s.stored(inst.id, "0.23.0")?.metadata).not.toContain(OWNER);
  });
});

describe("fix round 3", () => {
  /** A create that fails at /healthz leaves a creating row with its lease released. */
  const halfCreate = async (s: S) => {
    s.fake.health = () => ({ ok: false });
    await fails(s.p.create(input()));
    s.fake.health = undefined;
    return (s.db().prepare("SELECT id FROM installs").get() as { id: string })
      .id;
  };
  const hostsPuts = (s: S, from: number) =>
    s.fake.log
      .slice(from)
      .filter(
        (e) =>
          e.method === "PUT" &&
          e.path.includes(`/namespaces/${s.hostsId}/values/`),
      );
  const claimHook = (s: S, run: () => Promise<unknown>) =>
    (() => {
      let hooked = false;
      return (async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        const body = req.method === "POST" ? await req.clone().text() : "";
        if (!hooked && body.includes("UPDATE installs SET state = ?1, lease")) {
          hooked = true;
          await run();
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch;
    })();

  it("R-M1: a create resume racing a delete of the same row: the delete wins the claim, the resume does no HOSTS put and no state write", async () => {
    const s = setup();
    const id = await halfCreate(s);
    let del: unknown;
    const resumer = s.mk({
      cf: s.cfWith(
        claimHook(s, async () => {
          del = await s.mk().delete(id, id);
        }),
      ),
    });
    const from = s.fake.log.length;
    const e = await fails(resumer.create(input()));
    expect(del).toEqual({ id, ok: true, state: "deleted" });
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/is deleting|is deleted|another operation/);
    expect(hostsPuts(s, from)).toHaveLength(0);
    expect(s.row(id)).toMatchObject({ state: "deleted", lease: null });
    expect(s.fake.kvValues(s.hostsId).size).toBe(0);
  });

  it("R-M1: ... and when the resume wins the claim, the delete is refused and the create completes", async () => {
    const s = setup();
    const id = await halfCreate(s);
    const errs: Error[] = [];
    const deleter = s.mk({
      cf: s.cfWith(
        claimHook(s, async () => {
          keep(await s.mk().create(input()));
        }),
      ),
    });
    errs.push(await fails(deleter.delete(id, id)));
    expect(errs[0]).toBeInstanceOf(ProvisionRefused);
    expect(s.row(id)).toMatchObject({ state: "active", lease: null });
    expect(s.fake.kvValues(s.hostsId).size).toBe(2);
  });

  it("R-M1: a delete of a creating row whose create lease is live is refused", async () => {
    const s = setup();
    const id = await halfCreate(s);
    s.db()
      .prepare("UPDATE installs SET lease = 'c', lease_until = ? WHERE id = ?")
      .run(s.clock.now() + 60_000, id);
    const held = await fails(s.p.delete(id, id));
    expect(held.message).toMatch(/create still holds the lease/);
    expect(held.code).toBe("lease_held");
    s.db()
      .prepare("UPDATE installs SET lease_until = ? WHERE id = ?")
      .run(s.clock.now() - 1, id);
    expect((await s.p.delete(id, id)).state).toBe("deleted");
  });

  it("R-M1: a create that loses its lease mid-way stops before HOSTS", async () => {
    const s = setup();
    let armed = true;
    const p = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const r = await s.fake.fetch(u, init);
        const req = new Request(u, init);
        if (
          armed &&
          req.method === "PUT" &&
          /\/scripts\/oa-s-[^/]+$/.test(req.url) &&
          r.status === 200
        ) {
          armed = false;
          s.db().prepare("UPDATE installs SET lease = 'other'").run();
        }
        return r;
      }) as typeof fetch),
    });
    const e = await fails(p.create(input()));
    expect(e.message).toMatch(/lost the lease/);
    expect(s.fake.kvValues(s.hostsId).size).toBe(0);
    expect(
      (s.db().prepare("SELECT state FROM installs").get() as { state: string })
        .state,
    ).toBe("creating");
    expect(
      s
        .db()
        .prepare("SELECT action FROM hosted_audit")
        .all()
        .map((r) => (r as { action: string }).action),
    ).toContain("create.lost_lease");
  });

  it("R-M2: an install whose owner deleted every artifact still passes the selftest", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.artifacts.clear();
    expect((await s.p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
    expect((await s.p.updateVars(inst.id, { FEATURES: "beta" })).ok).toBe(true);
  });

  it("R-L1: a manual rollback on a refused PAT proceeds with /healthz only, noted and audited", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    s.installDb(inst.id).prepare("UPDATE tokens SET revoked_at = 1").run();
    const r = keep(await s.p.rollback(inst.id));
    expect(r).toMatchObject({ ok: true, rolledBack: true, to: "0.23.0" });
    expect(r.note).toMatch(/was refused .*selftest was skipped/);
    expect(s.audit(inst.id)).toContain("rollback.selftest_skipped");
    expect(modulesText(s, inst.id)).toContain("0.23.0");
  });

  it("R-L2: a transient bump failure keeps the cut pending, audited, and the upgrade goes on to health", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const epoch = epochOf(s, inst.id);
    await s.p.updateVars(inst.id, {
      AUTH_PROVIDERS: "email,google",
      AUTH_DOMAINS: "finqore.test",
    });
    s.db()
      .prepare(
        "UPDATE installs SET session_cut = ?, session_cut_base = ? WHERE id = ?",
      )
      .run("cd".repeat(16), canonicalJson(CODES), inst.id);
    let armed = true;
    const p = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(u, init);
        const body = req.method === "POST" ? await req.clone().text() : "";
        if (armed && body.includes(epochBumpSql())) {
          armed = false;
          return Response.json(
            { success: false, errors: [{ code: 7500, message: "busy" }] },
            { status: 400 },
          );
        }
        return s.fake.fetch(u, init);
      }) as typeof fetch),
    });
    const from = s.fake.log.length;
    const r = keep(await p.upgrade(inst.id, "0.24.0"));
    expect(r.ok).toBe(true);
    expect(callsTo(s.fake, /GET .*\/healthz$/, from).length).toBeGreaterThan(0);
    expect(epoch()).toBe(1);
    expect(s.row(inst.id).session_cut).toBe("cd".repeat(16));
    expect(s.audit(inst.id)).toContain("vars.session_cut_failed");
    expect((await s.p.status(inst.id)).sessionCut).toEqual({
      pending: true,
      armed: false,
      owedRelativeToRecordedVars: true,
    });
    await s.p.updateVars(inst.id, {
      AUTH_PROVIDERS: "email,google",
      AUTH_DOMAINS: "finqore.test",
    });
    expect(epoch()).toBe(2);
  });

  it("R-L3: an accepted probe is treated as an upload: structured result and audit", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.ignoreMigrationTag = true;
    const r = keep(await s.p.upgrade(inst.id, "0.24.0"));
    expect(r).toMatchObject({ ok: false, rolledBack: false, forwardFix: true });
    expect(r.reason).toMatch(/probe was accepted/);
    expect(s.audit(inst.id)).toContain("upgrade.incomplete");
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("R-N1: status reads state, versions, the lease and a pending cut without taking a lease", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const w = s.fake.writes().length;
    expect(await s.p.status(inst.id)).toEqual({
      id: inst.id,
      state: "active",
      version: "0.23.0",
      previous_version: null,
      lease_until: null,
      leaseLive: false,
      sessionCut: null,
      registryDrift: null,
      directoryRevoke: { state: null, attempts: 0, revokedAt: null },
      owner: "(set)",
    });
    s.db()
      .prepare(
        "UPDATE installs SET session_cut = ?, session_cut_base = ?, lease = 'x', lease_until = ? WHERE id = ?",
      )
      .run("ef".repeat(16), canonicalJson(CODES), s.clock.now() + 5, inst.id);
    expect(await s.p.status(inst.id)).toMatchObject({
      leaseLive: true,
      sessionCut: { pending: true, owedRelativeToRecordedVars: false },
    });
    expect(s.fake.writes().length).toBe(w);
    expect(await fails(s.p.status("nope"))).toBeInstanceOf(ProvisionRefused);
  });
});

describe("fix round 4", () => {
  const patOf = (s: S, appHost: string) =>
    readFileSync(join(s.patDir, `${appHost}-pat-token`), "utf8").trim();

  it("R2-L1: status() during a running op leaves its lease and redaction intact; a later error from the op is still scrubbed", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const token = patOf(s, inst.appHost);
    let p: WfpProvisioner | undefined;
    let mid: Awaited<ReturnType<WfpProvisioner["status"]>> | undefined;
    p = s.mk({
      fetch: (async (u: RequestInfo | URL, init?: RequestInit) => {
        const url = String(u);
        if (url.endsWith("/healthz") && !mid)
          mid = await (p as WfpProvisioner).status(inst.id);
        // After status() ran: the selftest fails with an error that echoes the PAT.
        if (mid && url.endsWith("/mcp"))
          throw new Error(`socket closed after Bearer ${token}`);
        return s.fake.fetch(u, init);
      }) as typeof fetch,
    });
    const r = keep(await p.updateVars(inst.id, { FEATURES: "beta" }));
    expect(mid).toMatchObject({ state: "upgrading", leaseLive: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("[redacted]");
    expect(r.reason).not.toContain(token);
    expect(s.audit(inst.id)).toContain("vars.failed");
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("R2-L1: a second operation started on the same instance while one is in flight is refused", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    let second: Error | undefined;
    let p: WfpProvisioner | undefined;
    p = s.mk({
      fetch: (async (u: RequestInfo | URL, init?: RequestInit) => {
        if (String(u).endsWith("/healthz") && !second)
          second = await fails(
            (p as WfpProvisioner).updateVars(inst.id, { FEATURES: "x" }),
          );
        return s.fake.fetch(u, init);
      }) as typeof fetch,
    });
    const r = keep(await p.upgrade(inst.id, "0.24.0"));
    expect(second).toBeInstanceOf(ProvisionRefused);
    expect(second?.message).toMatch(/already running an operation/);
    expect(r.ok).toBe(true);
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.0",
      lease: null,
    });
  });

  it("R2-N2: re-running delete on a deleted install removes a HOSTS entry a stalled create put back", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.delete(inst.id, inst.id);
    // The TOCTOU window: a stalled create's HOSTS put lands after the delete.
    s.fake.kvValues(s.hostsId).set(inst.appHost, inst.id);
    s.fake.kvValues(s.hostsId).set(inst.contentHost, "iother0000000");
    const r = keep(await s.p.delete(inst.id, inst.id));
    expect(r).toEqual({ id: inst.id, ok: true, state: "deleted" });
    expect(s.fake.kvValues(s.hostsId).has(inst.appHost)).toBe(false);
    // Another install's entry is never touched.
    expect(s.fake.kvValues(s.hostsId).get(inst.contentHost)).toBe(
      "iother0000000",
    );
    expect(s.audit(inst.id)).toContain("delete.unmap_stale");
  });

  it("cloud #108: a reused address renames the row's hosts to <host>~<id>; the stale-HOSTS cleanup still finds the real host", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.delete(inst.id, inst.id);
    s.db()
      .prepare(
        "UPDATE installs SET slug = slug || '~' || id, app_host = app_host || '~' || id, content_host = content_host || '~' || id WHERE id = ?",
      )
      .run(inst.id);
    s.fake.kvValues(s.hostsId).set(inst.appHost, inst.id);
    const r = keep(await s.p.delete(inst.id, inst.id));
    expect(r).toEqual({ id: inst.id, ok: true, state: "deleted" });
    expect(s.fake.kvValues(s.hostsId).has(inst.appHost)).toBe(false);
    expect(s.audit(inst.id)).toContain("delete.unmap_stale");
  });

  it("R2-N1: status reports a pending cut as the alarm, with owed relative to the recorded vars", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    // A crash between the upload and write(vars): google is live, the
    // recorded vars do not show it, so only `pending` tells the truth.
    s.db()
      .prepare(
        "UPDATE installs SET session_cut = ?, session_cut_base = ? WHERE id = ?",
      )
      .run("aa".repeat(16), canonicalJson(CODES), inst.id);
    expect((await s.p.status(inst.id)).sessionCut).toEqual({
      pending: true,
      armed: false,
      owedRelativeToRecordedVars: false,
    });
  });
});

describe("fix round 5 (security review)", () => {
  const failOnce = (s: S, match: (body: string, req: Request) => boolean) => {
    let armed = true;
    return s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(u, init);
      const body =
        req.method === "POST" || req.method === "PUT"
          ? await req.clone().text()
          : "";
      if (armed && match(body, req)) {
        armed = false;
        return Response.json(
          { success: false, errors: [{ code: 7500, message: "boom" }] },
          { status: 400 },
        );
      }
      return s.fake.fetch(u, init);
    }) as typeof fetch);
  };

  it("1: tampered install_versions.metadata refuses the rollback with zero uploads", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    const m = JSON.parse(s.stored(inst.id, "0.23.0")?.metadata as string);
    m.compatibility_date = "2020-01-01";
    s.db()
      .prepare(
        "UPDATE install_versions SET metadata = ? WHERE install_id = ? AND version = ?",
      )
      .run(canonicalJson(m), inst.id, "0.23.0");
    const from = s.fake.log.length;
    const e = await fails(s.p.rollback(inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/no longer renders the metadata stored/);
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(probes(s.fake, from)).toHaveLength(0);
  });

  it("1: tampered installs.vars refuses upgrade and rollback with zero uploads", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    const from = s.fake.log.length;
    const notStrings = /installs\.vars is not an object of strings/;
    for (const [bad, onUpgrade, onRollback] of [
      // A var that fails the render: the upgrade's is a plain Error (it
      // reaches the render; 0.24.0 used to carry a migration 0.25.0 lacks,
      // which refused it first), the rollback wraps it as a refusal.
      [
        canonicalJson({ NOPE: "1" }),
        /unknown var "NOPE"/,
        /current vars do not fit 0\.23\.0: unknown var "NOPE"/,
      ],
      ["{not json", notStrings, notStrings],
      ["[]", notStrings, notStrings],
    ] as const) {
      s.db()
        .prepare("UPDATE installs SET vars = ? WHERE id = ?")
        .run(bad, inst.id);
      expect((await fails(s.p.upgrade(inst.id, "0.25.0"))).message).toMatch(
        onUpgrade,
      );
      const e = await fails(s.p.rollback(inst.id));
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toMatch(onRollback);
    }
    expect(uploads(s.fake, from)).toHaveLength(0);
    expect(probes(s.fake, from)).toHaveLength(0);
    expect(s.row(inst.id)).toMatchObject({ version: "0.24.0", lease: null });
  });

  it("2: every early exit after the claim leaves an <op>.aborted audit row", async () => {
    // Manual rollback failing after rollback.start (live tag differs).
    const s = setup();
    const a = keep(await s.p.create(input("alpha")));
    await s.p.upgrade(a.id, "0.24.0");
    (s.scriptOf(a.id) as { migrationTag: string | null }).migrationTag =
      FOREIGN_TAG;
    await fails(s.p.rollback(a.id));
    expect(s.audit(a.id)).toEqual(
      expect.arrayContaining(["rollback.start", "rollback.aborted"]),
    );
    // Upgrade failing before the upload (the probe finds a tag not in the release).
    (s.scriptOf(a.id) as { migrationTag: string | null }).migrationTag = "v9";
    await fails(s.p.upgrade(a.id, "0.28.0"));
    expect(s.audit(a.id)).toContain("upgrade.aborted");
    // updateVars failing before the upload.
    const b = keep(await s.p.create(input("beta")));
    s.fake.inject((m, p) => m === "PUT" && /\/scripts\/oa-s-/.test(p));
    await fails(s.p.updateVars(b.id, { FEATURES: "x" }));
    expect(s.audit(b.id)).toContain("vars.aborted");
    // delete failing mid-way.
    s.fake.inject((m, p) => m === "DELETE" && /\/scripts\/oa-s-/.test(p));
    await fails(s.p.delete(b.id, b.id));
    expect(s.audit(b.id)).toContain("delete.aborted");
    // create failing after its claim.
    s.fake.health = () => ({ ok: false });
    await fails(s.p.create(input("gamma")));
    const g = (
      s.db().prepare("SELECT id FROM installs WHERE slug = 'gamma'").get() as {
        id: string;
      }
    ).id;
    expect(s.audit(g)).toContain("create.aborted");
  });

  it("2b: an upgrade aborted by a Cloudflare error records the call that failed", async () => {
    const s = setup();
    const a = keep(await s.p.create(input("alpha")));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    s.fake.inject((m, p) => m === "PUT" && /\/scripts\/oa-s-/.test(p), {
      status: 400,
      message: `boom leo@example.com Bearer xyz ?token=abc ${"x".repeat(900)}`,
    });
    await fails(s.p.upgrade(a.id, "0.24.0"));
    const r = s
      .db()
      .prepare(
        "SELECT detail FROM hosted_audit WHERE install_id = ? AND action = 'upgrade.aborted'",
      )
      .get(a.id) as { detail: string };
    const d = JSON.parse(r.detail);
    expect(d.error).toBe("CfError");
    expect(d.cf).toMatchObject({ method: "PUT", status: 400 });
    expect(d.cf.route).toMatch(
      /^\/accounts\/[0-9a-f]{32}\/workers\/dispatch\/namespaces\/[^?]+\/scripts\/oa-s-/,
    );
    expect(d.cf.message.length).toBeLessThanOrEqual(300);
    expect(d.cf.message).toContain("boom <email> ");
    expect(JSON.stringify(d)).not.toContain("@");
    const line = warn.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('"cf_error"'));
    expect(line).not.toContain("@");
    expect(JSON.parse(line as string)).toMatchObject({
      evt: "cf_error",
      method: "PUT",
      status: 400,
      route: d.cf.route,
    });
    warn.mockRestore();
  });

  it("3: the DO tag actually reached is stored in installs and install_versions", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const from = s.fake.log.length;
    await s.p.upgrade(inst.id, "0.25.0");
    const sent = metaOf(uploads(s.fake, from)[0]?.body as string);
    expect(sent.migrations?.new_tag).toBe(LEDGER_TAG);
    expect(s.scriptOf(inst.id)?.migrationTag).toBe(LEDGER_TAG);
    expect(s.row(inst.id).do_migration_tag).toBe(LEDGER_TAG);
    expect(s.stored(inst.id, "0.25.0")?.do_migration_tag).toBe(LEDGER_TAG);
    await s.p.updateVars(inst.id, { FEATURES: "beta" });
    expect(s.row(inst.id).do_migration_tag).toBe(LEDGER_TAG);
    expect(s.stored(inst.id, "0.25.0")?.do_migration_tag).toBe(LEDGER_TAG);
  });

  it("4: a google-on upload accepted before a crash: the next op applies the cut even when it renders google off, exactly once", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const epoch = epochOf(s, inst.id);
    // The upload lands, then the vars write fails (stands in for a crash).
    const p = s.mk({
      cf: failOnce(s, (body) => body.includes("UPDATE installs SET vars")),
    });
    const r = keep(
      await p.updateVars(inst.id, {
        AUTH_PROVIDERS: "email,google",
        AUTH_DOMAINS: "finqore.test",
      }),
    );
    expect(r.ok).toBe(false);
    expect(s.row(inst.id).session_cut).not.toBeNull();
    expect(s.row(inst.id).session_cut_armed).toBe(1);
    expect(JSON.parse(s.row(inst.id).vars)).toEqual(CODES);
    expect(epoch()).toBe(0);
    // The next op renders google off: it still cuts the sessions minted while google was live.
    const r2 = keep(
      await s.p.updateVars(inst.id, { ...CODES, FEATURES: "beta" }),
    );
    expect(r2).toMatchObject({ ok: true, sessionCut: true });
    expect(epoch()).toBe(1);
    expect(s.row(inst.id)).toMatchObject({
      session_cut: null,
      session_cut_armed: 0,
    });
    await s.p.updateVars(inst.id, { ...CODES, FEATURES: "gamma" });
    expect(epoch()).toBe(1);
  });

  it("4: no google-on upload ever accepted: the cut is dropped", async () => {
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
    expect(s.row(inst.id)).toMatchObject({ session_cut_armed: 0 });
    expect(s.row(inst.id).session_cut).not.toBeNull();
    const r = keep(
      await s.p.updateVars(inst.id, { ...CODES, FEATURES: "beta" }),
    );
    expect(r).toMatchObject({ ok: true, sessionCut: false });
    expect(epoch()).toBe(0);
    expect(s.audit(inst.id)).toContain("vars.session_cut_dropped");
  });
});

describe("no secret in any error, result, audit row or platform row", () => {
  it("collected values", () => {
    expect(SENSITIVE.size).toBeGreaterThan(20);
    const { all, rows } = haystacks();
    for (const v of [...SENSITIVE, ...EMAILS])
      if (v.length >= 8)
        expect(all.includes(v), "a sensitive value leaked").toBe(false);
    for (const v of SENSITIVE)
      if (v.length >= 8)
        expect(rows.includes(v), "a secret is in a platform row").toBe(false);
    // N4: install_versions holds no email either (installs.owner_email does, by design).
    for (const v of EMAILS) expect(versionRows().includes(v)).toBe(false);
  });
});

describe("no per-install cron (T7: the central scheduler is the only nightly caller)", () => {
  it("create, upgrade and rollback upload no triggers and never call a schedules API", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore")));
    await s.p.upgrade(inst.id, "0.24.0");
    keep(await s.p.rollback(inst.id));
    const up = uploads(s.fake);
    // create, upgrade and rollback each upload once.
    expect(up.length).toBeGreaterThanOrEqual(3);
    for (const u of up) {
      const m = metaOf(u.body);
      expect(scheduleFields(m)).toEqual([]);
    }
    expect(s.fake.log.some((e) => /schedules/i.test(e.path))).toBe(false);
  });
});

// Manager ruling 2026-10-24: within 5 days of expiry, forward changes are
// refused, but an incident rollback (or a delete) never waits on a token
// roll: it runs with a loud note naming the date. An expired token still fails.
describe("token within 5 days of expiry", () => {
  const soon = () => new Date(NOW + 2 * 86_400_000).toISOString();

  it("refuses upgrade and var changes before any write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.tokenInfo.expires_on = soon();
    const from = s.fake.log.length;
    for (const op of [
      () => s.p.upgrade(inst.id, "0.24.0"),
      () => s.p.updateVars(inst.id, { EMAIL_DAILY_CAP: "50" }),
    ]) {
      const e = await fails(op());
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toContain(soon().slice(0, 10));
      expect(e.message).toMatch(/roll it/);
    }
    expect(s.fake.log.slice(from).filter((e) => e.method !== "GET")).toEqual(
      [],
    );
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.23.0",
    });
  });

  it("lets a rollback run, with a warning that names the date", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    s.fake.tokenInfo.expires_on = soon();
    const r = keep(await s.p.rollback(inst.id));
    expect(r).toMatchObject({ ok: true, rolledBack: true, to: "0.23.0" });
    expect(s.p.notes.join("\n")).toContain(
      `WARNING: the Cloudflare token expires on ${soon().slice(0, 10)}`,
    );
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.23.0",
    });
  });

  it("lets a delete run, with the same warning", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.tokenInfo.expires_on = soon();
    const r = keep(await s.p.delete(inst.id, inst.id));
    expect(r).toMatchObject({ ok: true, state: "deleted" });
    expect(s.p.notes.join("\n")).toContain(soon().slice(0, 10));
  });

  it("an expired token still refuses a rollback", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    s.fake.tokenInfo.expires_on = new Date(NOW - 1000).toISOString();
    const e = await fails(s.p.rollback(inst.id));
    expect(e.message).toMatch(/expired/);
    expect(e).toBeInstanceOf(ProvisionRetry);
    expect(e.code).toBe("token_invalid");
    expect(s.row(inst.id)).toMatchObject({ version: "0.24.0" });
  });
});

describe("P1 Task 8 follow-ups", () => {
  it("status reports sessionCut.armed as well as pending", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    s.db()
      .prepare(
        "UPDATE installs SET session_cut = ?, session_cut_base = ?, session_cut_armed = 1 WHERE id = ?",
      )
      .run("ab".repeat(16), canonicalJson(CODES), inst.id);
    expect((await s.p.status(inst.id)).sessionCut).toEqual({
      pending: true,
      armed: true,
      owedRelativeToRecordedVars: false,
    });
    s.db()
      .prepare("UPDATE installs SET session_cut_armed = 0 WHERE id = ?")
      .run(inst.id);
    expect((await s.p.status(inst.id)).sessionCut).toMatchObject({
      pending: true,
      armed: false,
    });
  });

  it("refuses a rollback whose stored metadata is not a render of that release, before any write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    // The stored 0.23.0 render names a bundle the signed 0.23.0 release does not have.
    const st = s.stored(inst.id, "0.23.0");
    const meta = JSON.parse(st?.metadata as string);
    s.db()
      .prepare(
        "UPDATE install_versions SET metadata = ? WHERE install_id = ? AND version = ?",
      )
      .run(
        JSON.stringify({ ...meta, main_module: "other.js" }),
        inst.id,
        "0.23.0",
      );
    const w = s.fake.writes().length;
    const e = await fails(s.p.rollback(inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/is not a render of that release/);
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id)).toMatchObject({
      state: "active",
      version: "0.24.0",
      lease: null,
    });
  });

  it("verifyToken runs the token checks with no write; near expiry refuses or warns", async () => {
    const s = setup();
    const w = s.fake.writes().length;
    await s.p.verifyToken("refuse");
    expect(s.fake.writes().length).toBe(w);
    s.fake.tokenInfo.expires_on = new Date(NOW + 2 * 86_400_000).toISOString();
    const p = s.mk();
    const near = await fails(p.verifyToken("refuse"));
    expect(near.message).toMatch(/within 5 days/);
    // #882: terminal (3.5, 5.7), not a retryable token_invalid.
    expect(near).not.toBeInstanceOf(ProvisionRetry);
    expect(provisionErrorCode(near)).toBe("invalid_state");
    const q = s.mk();
    await q.verifyToken("warn");
    expect(q.notes.join("\n")).toMatch(/WARNING/);
    s.fake.tokenInfo.status = "disabled";
    const inactive = await fails(s.mk().verifyToken("warn"));
    expect(inactive.message).toMatch(/not active/);
    expect(inactive).toBeInstanceOf(ProvisionRetry);
    expect(inactive.code).toBe("token_invalid");
  });

  it("an actor audit row lands in hosted_audit.actor, and the table refuses UPDATE and DELETE", async () => {
    const s = setup();
    const { PlatformDb } = await import("../src/platform.js");
    const pdb = new PlatformDb(
      s.cfWith(),
      { id: s.pdb, name: platformNames("staging").db },
      "staging",
      () => NOW,
    );
    await pdb.auditAs("ops@example.com", "-", "cli.status.start", {
      cmd: "status",
    });
    const rows = s
      .db()
      .prepare("SELECT actor, install_id, action FROM hosted_audit")
      .all();
    expect(rows).toEqual([
      { actor: "ops@example.com", install_id: "-", action: "cli.status.start" },
    ]);
    expect(() =>
      s.db().prepare("UPDATE hosted_audit SET action = 'x'").run(),
    ).toThrow(/append-only/);
    expect(() => s.db().prepare("DELETE FROM hosted_audit").run()).toThrow(
      /append-only/,
    );
  });
});

describe("P1 Task 8: domains", () => {
  it("DOMAINS[env] equals the decided suffixes", () => {
    expect(HOSTED_DOMAINS).toEqual({
      staging: {
        app: "open-artifacts-staging.app",
        content: "open-artifacts-staging.page",
      },
      prod: { app: "open-artifacts.app", content: "open-artifacts.page" },
    });
  });
});

describe("fix round 2 (T8 review M1, M2): the broker URL and google", () => {
  const GOOGLE = { AUTH_PROVIDERS: "google", AUTH_DOMAINS: "finqore.test" };
  const brokerUrlOf = (s: S, id: string) =>
    (
      (s.scriptOf(id)?.metadata.bindings ?? []) as {
        name: string;
        text?: string;
      }[]
    ).find((b) => b.name === "AUTH_BROKER_URL")?.text;

  it.each([["staging", "https://auth.open-artifacts-staging.app"]] as const)(
    "with the broker on, %s create renders AUTH_BROKER_URL as %s",
    async (env, want) => {
      const s = setup({ env });
      const p = s.mk({ brokerEnabled: true });
      const inst = keep(await p.create(input("finqore", { vars: GOOGLE })));
      expect(brokerUrlOf(s, inst.id)).toBe(want);
      // The same value from the caller is accepted.
      const q = s.mk({ brokerEnabled: true });
      const b = keep(
        await q.create(
          input("acme", { vars: { ...GOOGLE, AUTH_BROKER_URL: want } }),
        ),
      );
      expect(brokerUrlOf(s, b.id)).toBe(want);
    },
  );

  it.each([
    ["the other env's broker", "https://auth.open-artifacts.app"],
    ["a lookalike host", "https://auth.open-artifacts-staging.app.evil.test"],
    ["a path", "https://auth.open-artifacts-staging.app/x"],
  ])(
    "a caller AUTH_BROKER_URL of %s is refused before any write, naming the expected value",
    async (_n, url) => {
      const s = setup();
      const w = s.fake.writes().length;
      const e = await fails(
        s
          .mk({ brokerEnabled: true })
          .create(
            input("finqore", { vars: { ...GOOGLE, AUTH_BROKER_URL: url } }),
          ),
      );
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toContain("https://auth.open-artifacts-staging.app");
      expect(s.fake.writes().length).toBe(w);
    },
  );

  it("a google create with the broker off is refused before any write", async () => {
    const s = setup();
    const w = s.fake.writes().length;
    const e = await fails(
      s.mk({ brokerEnabled: false }).create(input("finqore", { vars: GOOGLE })),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/broker/);
    expect(s.fake.writes().length).toBe(w);
  });

  it("update-vars refuses a mismatching AUTH_BROKER_URL before any write", async () => {
    const s = setup();
    const p = s.mk({ brokerEnabled: true });
    const inst = keep(await p.create(input("finqore", { vars: GOOGLE })));
    const w = s.fake.writes().length;
    const e = await fails(
      s.mk({ brokerEnabled: true }).updateVars(inst.id, {
        ...GOOGLE,
        AUTH_BROKER_URL: "https://auth.open-artifacts.app",
      }),
    );
    expect(e.message).toContain("https://auth.open-artifacts-staging.app");
    expect(s.fake.writes().length).toBe(w);
  });

  it("turning google on for an install with no broker key is refused before any write, and no session is cut", async () => {
    const s = setup();
    const inst = keep(
      await s
        .mk({ brokerEnabled: false })
        .create(input("finqore", { vars: CODES })),
    );
    expect(s.row(inst.id).broker_kid).toBeNull();
    const epoch = epochOf(s, inst.id);
    const w = s.fake.writes().length;
    const e = await fails(
      s.mk({ brokerEnabled: true }).updateVars(inst.id, {
        ...CODES,
        AUTH_PROVIDERS: "email,google",
        AUTH_DOMAINS: "finqore.test",
      }),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/broker key is only issued at create/);
    expect(s.fake.writes().length).toBe(w);
    expect(epoch()).toBe(0);
    expect(s.row(inst.id)).toMatchObject({ session_cut: null, lease: null });
  });
});

describe("fix round 3 (T8): the env's broker Google client id", () => {
  const GOOGLE = { AUTH_PROVIDERS: "google", AUTH_DOMAINS: "finqore.test" };
  const BROKER_WRANGLER = readFileSync(
    new URL("apps/auth-broker/wrangler.jsonc", ROOT),
    "utf8",
  );
  // The broker's own staging client, read from its config so the two can't drift.
  const STAGING_CLIENT = JSON.parse(
    BROKER_WRANGLER.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"),
  ).env.staging.vars.GOOGLE_CLIENT_ID as string;
  const plainOf = (s: S, id: string, name: string) =>
    (
      (s.scriptOf(id)?.metadata.bindings ?? []) as {
        name: string;
        type: string;
        text?: string;
      }[]
    ).find((b) => b.name === name);

  it("the pinned staging client is the broker's", () => {
    expect(STAGING_CLIENT).toBe(
      "1032390278908-nmf0n63n51u57dtvanu7bphes1lpi6pk.apps.googleusercontent.com",
    );
    expect(BROKER_GOOGLE_CLIENT_ID.staging).toBe(STAGING_CLIENT);
    expect(BROKER_GOOGLE_CLIENT_ID.prod).toBe(
      "206295999771-ntbp6nlf5ospa45ovc73aur4f05fpp5s.apps.googleusercontent.com",
    );
  });

  it("with the broker on, a staging create renders GOOGLE_CLIENT_ID as the broker's client; the same caller value is accepted", async () => {
    const s = setup();
    const a = keep(
      await s
        .mk({ brokerEnabled: true })
        .create(input("finqore", { vars: GOOGLE })),
    );
    expect(plainOf(s, a.id, "GOOGLE_CLIENT_ID")).toMatchObject({
      type: "plain_text",
      text: STAGING_CLIENT,
    });
    const b = keep(
      await s.mk({ brokerEnabled: true }).create(
        input("acme", {
          vars: { ...GOOGLE, GOOGLE_CLIENT_ID: STAGING_CLIENT },
        }),
      ),
    );
    expect(plainOf(s, b.id, "GOOGLE_CLIENT_ID")?.text).toBe(STAGING_CLIENT);
  });

  it("a caller GOOGLE_CLIENT_ID that differs is refused before any write, at create and updateVars", async () => {
    const s = setup();
    const other = "999-other.apps.googleusercontent.com";
    let w = s.fake.writes().length;
    const e = await fails(
      s
        .mk({ brokerEnabled: true })
        .create(
          input("finqore", { vars: { ...GOOGLE, GOOGLE_CLIENT_ID: other } }),
        ),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toContain(STAGING_CLIENT);
    expect(s.fake.writes().length).toBe(w);
    const inst = keep(
      await s
        .mk({ brokerEnabled: true })
        .create(input("acme", { vars: GOOGLE })),
    );
    w = s.fake.writes().length;
    const u = await fails(
      s
        .mk({ brokerEnabled: true })
        .updateVars(inst.id, { ...GOOGLE, GOOGLE_CLIENT_ID: other }),
    );
    expect(u.message).toContain(STAGING_CLIENT);
    expect(s.fake.writes().length).toBe(w);
  });

  it("with the broker on, a prod create renders GOOGLE_CLIENT_ID as prod's broker client, never staging's", async () => {
    const s = setup({ env: "prod" });
    const inst = keep(
      await s
        .mk({ brokerEnabled: true })
        .create(input("leo", { vars: GOOGLE })),
    );
    expect(plainOf(s, inst.id, "GOOGLE_CLIENT_ID")).toMatchObject({
      type: "plain_text",
      text: BROKER_GOOGLE_CLIENT_ID.prod,
    });
    expect(plainOf(s, inst.id, "AUTH_BROKER_URL")?.text).toBe(
      "https://auth.open-artifacts.app",
    );
    const w = s.fake.writes().length;
    const e = await fails(
      s.mk({ brokerEnabled: true }).create(
        input("acme", {
          vars: { ...GOOGLE, GOOGLE_CLIENT_ID: STAGING_CLIENT },
        }),
      ),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toContain(BROKER_GOOGLE_CLIENT_ID.prod as string);
    expect(s.fake.writes().length).toBe(w);
  });

  it("GOOGLE_CLIENT_SECRET is never rendered, and a caller one is refused before any write", async () => {
    const s = setup();
    const inst = keep(
      await s
        .mk({ brokerEnabled: true })
        .create(input("finqore", { vars: GOOGLE })),
    );
    expect(plainOf(s, inst.id, "GOOGLE_CLIENT_SECRET")).toBeUndefined();
    expect(s.scriptOf(inst.id)?.secrets.has("GOOGLE_CLIENT_SECRET")).toBe(
      false,
    );
    for (const p of [
      s.mk({ brokerEnabled: true }),
      s.mk({ brokerEnabled: false }),
    ]) {
      const w = s.fake.writes().length;
      const e = await fails(
        p.create(
          input("acme", { vars: { GOOGLE_CLIENT_SECRET: "GOCSPX-shh" } }),
        ),
      );
      expect(e.message).toMatch(/GOOGLE_CLIENT_SECRET/);
      expect(s.fake.writes().length).toBe(w);
    }
  });
});

describe("fix round 4 (T8): every server precondition for hosted google", () => {
  const GOOGLE = { AUTH_PROVIDERS: "google", AUTH_DOMAINS: "finqore.test" };
  const STAGING_CLIENT = BROKER_GOOGLE_CLIENT_ID.staging as string;
  const regEntry = (s: S, id: string) =>
    s.fake.kvValues(s.regId).get(registryKey(id));

  // An empty or separator-only AUTH_DOMAINS was already refused by its
  // HOSTED_VARS list check; an absent one reached the server until M3.
  it.each([
    [
      "no AUTH_DOMAINS",
      { AUTH_PROVIDERS: "google" },
      /google needs AUTH_DOMAINS/,
    ],
    [
      "no AUTH_DOMAINS (email, google)",
      { AUTH_PROVIDERS: "email, google" },
      /google needs AUTH_DOMAINS/,
    ],
    [
      "an empty AUTH_DOMAINS",
      { AUTH_PROVIDERS: "google", AUTH_DOMAINS: "" },
      /AUTH_DOMAINS/,
    ],
    [
      "only separators",
      { AUTH_PROVIDERS: "google", AUTH_DOMAINS: " , ," },
      /AUTH_DOMAINS/,
    ],
  ])(
    "M3: a google create with %s is refused before any write (no entry, no key)",
    async (_n, vars, why) => {
      const s = setup();
      const w = s.fake.writes().length;
      const e = await fails(s.p.create(input("finqore", { vars })));
      expect(e.message).toMatch(why);
      expect(s.fake.writes().length).toBe(w);
      expect([...s.fake.kvValues(s.regId).keys()]).toEqual([]);
      expect(s.fake.scripts.size).toBe(0);
    },
  );

  it("a self-serve create (googleWithoutDomains) may use google with no AUTH_DOMAINS: an empty-domain registry entry", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create({
        ...input("gmailowner", { vars: { AUTH_PROVIDERS: "google" } }),
        googleWithoutDomains: true,
      }),
    );
    expect(JSON.parse(regEntry(s, inst.id) as string).domains).toEqual([]);
  });

  it("dedicated renderer enables only pinned brokerAuthProviders (microsoft enabled, github/apple fail closed while pinned null) (open-artifacts#3087)", async () => {
    const s = setup();
    const p = s.mk({
      brokerAuthProviders: ["microsoft", "github", "apple"],
    });
    const inst = keep(
      await p.create({
        ...input("brokersignin", { vars: { AUTH_PROVIDERS: "google" } }),
        googleWithoutDomains: true,
      }),
    );
    const env = renderedEnv(s, inst.id);
    expect(env.AUTH_PROVIDERS).toBe("google,microsoft");
    expect(env.MICROSOFT_CLIENT_ID).toBe(
      "78b66828-72ef-4d3d-ba00-49a7c33f1bac",
    );
    expect(env.GITHUB_CLIENT_ID).toBeUndefined();
    expect(env.APPLE_CLIENT_ID).toBeUndefined();
  });

  it("a google install with no AUTH_DOMAINS (mit-ai's shape) can change vars: email on, then off, no session cut", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create({
        ...input("gmailowner", { vars: { AUTH_PROVIDERS: "google" } }),
        googleWithoutDomains: true,
      }),
    );
    keep(await s.p.updateVars(inst.id, { AUTH_PROVIDERS: "google,email" }));
    expect(renderedEnv(s, inst.id).AUTH_PROVIDERS).toBe("google,email");
    expect(JSON.parse(regEntry(s, inst.id) as string).domains).toEqual([]);
    expect(s.row(inst.id).session_cut).toBeNull();
    keep(await s.p.updateVars(inst.id, { AUTH_PROVIDERS: "google" }));
    expect(renderedEnv(s, inst.id).AUTH_PROVIDERS).toBe("google");
  });

  it("an install with no google and no AUTH_DOMAINS still can't turn google on", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create({
        ...input("codesonly", { vars: CODES }),
        googleWithoutDomains: true,
      }),
    );
    const w = s.fake.writes().length;
    const e = await fails(
      s.p.updateVars(inst.id, { AUTH_PROVIDERS: "email,google" }),
    );
    expect(e.message).toMatch(/google needs AUTH_DOMAINS/);
    expect(s.fake.writes().length).toBe(w);
  });

  it.each([
    [
      "keeps google and drops AUTH_DOMAINS",
      { AUTH_PROVIDERS: "google" },
      /google needs AUTH_DOMAINS/,
    ],
    [
      "keeps google and empties AUTH_DOMAINS",
      { AUTH_PROVIDERS: "google", AUTH_DOMAINS: "" },
      /AUTH_DOMAINS/,
    ],
  ])(
    "M3: an update-vars that %s is refused before any write, with no session cut",
    async (_n, next, why) => {
      const s = setup();
      const inst = keep(await s.p.create(input("finqore", { vars: GOOGLE })));
      const before = regEntry(s, inst.id);
      const epoch = epochOf(s, inst.id);
      const w = s.fake.writes().length;
      const e = await fails(s.p.updateVars(inst.id, next));
      expect(e.message).toMatch(why);
      expect(s.fake.writes().length).toBe(w);
      expect(regEntry(s, inst.id)).toBe(before);
      expect(epoch()).toBe(0);
      expect(s.row(inst.id)).toMatchObject({ session_cut: null, lease: null });
    },
  );

  it("M3: an update-vars that adds google with no AUTH_DOMAINS is refused before any write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: CODES })));
    const w = s.fake.writes().length;
    const e = await fails(
      s.p.updateVars(inst.id, { ...CODES, AUTH_PROVIDERS: "email,google" }),
    );
    expect(e.message).toMatch(/google needs AUTH_DOMAINS/);
    expect(s.fake.writes().length).toBe(w);
    expect(s.row(inst.id).session_cut).toBeNull();
  });

  // apps/server/src/auth/config.ts googleConfig, precondition by precondition:
  // each is either rendered by provision (removing it from the rendered env
  // makes the server refuse google) or refused by provision before any write.
  type Server = {
    authConfig(env: Record<string, unknown>): {
      google: {
        clientId: string;
        transport: { kind: string; url?: string };
      } | null;
      problems: string[];
    };
  };
  // importActual with a type argument: the specifier stays a literal the
  // import audit can read, and the server's Env stays out of this typecheck.
  const server = () => vi.importActual<Server>("@oa/server/src/auth/config.ts");
  const renderedEnv = (s: S, id: string) => {
    const sc = s.scriptOf(id);
    const env: Record<string, unknown> = {};
    for (const b of (sc?.metadata.bindings ?? []) as {
      name: string;
      type: string;
      text?: string;
    }[])
      if (b.type === "plain_text") env[b.name] = b.text;
    for (const [k, v] of sc?.secrets ?? []) env[k] = v;
    return env;
  };

  const RENDERED: [string, string, RegExp][] = [
    ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_ID", /GOOGLE_CLIENT_ID isn't set/],
    [
      "HOSTED=1 needs the broker transport",
      "AUTH_BROKER_URL",
      /needs the broker transport/,
    ],
    ["INSTALL_ID", "INSTALL_ID", /INSTALL_ID isn't set/],
    [
      "BROKER_SIGNING_KEY (PKCS#8 Ed25519)",
      "BROKER_SIGNING_KEY",
      /BROKER_SIGNING_KEY isn't/,
    ],
    // No AUTH_DOMAINS row: the server stopped refusing google on an empty
    // list (public #1825, owner and invites only). Provision still refuses to
    // render it; that is the "google needs AUTH_DOMAINS" tests above.
  ];
  it.each(RENDERED)(
    "rendered by provision: %s (without %s the server refuses google)",
    async (_n, key, why) => {
      const s = setup();
      const inst = keep(await s.p.create(input("finqore", { vars: GOOGLE })));
      const { authConfig } = await server();
      const env = renderedEnv(s, inst.id);
      const ok = authConfig({ ...env });
      expect(ok.problems).toEqual([]);
      expect(ok.google).toEqual({
        clientId: STAGING_CLIENT,
        transport: expect.objectContaining({
          kind: "broker",
          url: "https://auth.open-artifacts-staging.app",
        }),
      });
      expect(env.HOSTED).toBe("1");
      expect(env.GOOGLE_CLIENT_SECRET).toBeUndefined();
      const { [key]: _gone, ...without } = env;
      const bad = authConfig(without);
      expect(bad.google).toBeNull();
      expect(bad.problems.join("\n")).toMatch(why);
    },
  );

  // Review item 6: on HOSTED=1 the server's directory transport is "none"
  // unless DIRECTORY_BROKER_URL is set. Provision renders it with the broker,
  // so a hosted google install resolves to the broker transport.
  it("the rendered env resolves the server's directory transport to the env's directory broker", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: GOOGLE })));
    const env = renderedEnv(s, inst.id);
    expect(env.DIRECTORY_BROKER_URL).toBe(
      "https://directory.open-artifacts-staging.app",
    );
    const { directoryTransport, HOSTED_NEEDS_BROKER } = await vi.importActual<{
      directoryTransport(env: Record<string, unknown>): {
        kind: string;
        brokerUrl?: string;
        installId?: string;
        problem?: string;
      };
      HOSTED_NEEDS_BROKER: string;
    }>("@oa/server/src/directory/transport.ts");
    expect(directoryTransport({ ...env })).toMatchObject({
      kind: "broker",
      brokerUrl: "https://directory.open-artifacts-staging.app",
      installId: inst.id,
    });
    // Without it (every hosted install before this fix): none, by design.
    const { DIRECTORY_BROKER_URL: _gone, ...without } = env;
    expect(directoryTransport(without)).toEqual({
      kind: "none",
      problem: HOSTED_NEEDS_BROKER,
    });
  });

  it.each([
    [
      "the other env's directory broker",
      "https://directory.open-artifacts.app",
    ],
    ["the sign-in broker", "https://auth.open-artifacts-staging.app"],
    [
      "a lookalike host",
      "https://directory.open-artifacts-staging.app.evil.test",
    ],
  ])(
    "a caller DIRECTORY_BROKER_URL of %s is refused before any write, naming the expected value",
    async (_n, url) => {
      const s = setup();
      const w = s.fake.writes().length;
      const e = await fails(
        s.mk({ brokerEnabled: true }).create(
          input("finqore", {
            vars: { ...GOOGLE, DIRECTORY_BROKER_URL: url },
          }),
        ),
      );
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toContain(
        "https://directory.open-artifacts-staging.app",
      );
      expect(s.fake.writes().length).toBe(w);
    },
  );

  it("upgrade adds DIRECTORY_BROKER_URL to an install created before it (re-render, no refusal)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: GOOGLE })));
    s.db()
      .prepare("UPDATE installs SET vars = ? WHERE id = ?")
      .run(canonicalJson(GOOGLE), inst.id);
    const up = keep(await s.mk().upgrade(inst.id, "0.24.0"));
    expect(up.ok).toBe(true);
    expect(renderedEnv(s, inst.id).DIRECTORY_BROKER_URL).toBe(
      "https://directory.open-artifacts-staging.app",
    );
  });

  const REFUSED: [string, Record<string, string>, RegExp][] = [
    [
      "AUTH_DOMAINS empty",
      { AUTH_PROVIDERS: "google" },
      /google needs AUTH_DOMAINS/,
    ],
    [
      "an invalid AUTH_DOMAINS entry",
      { ...GOOGLE, AUTH_DOMAINS: "finqore.test,not a domain" },
      /AUTH_DOMAINS/,
    ],
    [
      "AUTH_BROKER_URL not the env's broker",
      { ...GOOGLE, AUTH_BROKER_URL: "http://auth.open-artifacts-staging.app" },
      /AUTH_BROKER_URL/,
    ],
    [
      "GOOGLE_CLIENT_ID not the broker's",
      { ...GOOGLE, GOOGLE_CLIENT_ID: "1-x.apps.googleusercontent.com" },
      /GOOGLE_CLIENT_ID must be/,
    ],
    [
      "the direct transport (GOOGLE_CLIENT_SECRET)",
      { ...GOOGLE, GOOGLE_CLIENT_SECRET: "GOCSPX-x" },
      /GOOGLE_CLIENT_SECRET/,
    ],
    [
      "AUTH_DOMAIN_JOIN=member",
      { ...GOOGLE, AUTH_DOMAIN_JOIN: "member" },
      /invite/,
    ],
  ];
  it.each(REFUSED)(
    "refused by provision before any write: %s",
    async (_n, vars, why) => {
      const s = setup();
      const w = s.fake.writes().length;
      const e = await fails(s.p.create(input("finqore", { vars })));
      expect(e.message).toMatch(why);
      expect(s.fake.writes().length).toBe(w);
    },
  );

  it("L7: upgrade and rollback re-render a stale stored broker URL or client id, never refuse on it", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input("finqore", { vars: GOOGLE })));
    const stale = {
      ...GOOGLE,
      AUTH_BROKER_URL: "https://auth.old.example",
      GOOGLE_CLIENT_ID: "1-old.apps.googleusercontent.com",
    };
    s.db()
      .prepare("UPDATE installs SET vars = ? WHERE id = ?")
      .run(canonicalJson(stale), inst.id);
    const up = keep(await s.mk().upgrade(inst.id, "0.24.0"));
    expect(up.ok).toBe(true);
    const env = renderedEnv(s, inst.id);
    expect(env.AUTH_BROKER_URL).toBe("https://auth.open-artifacts-staging.app");
    expect(env.GOOGLE_CLIENT_ID).toBe(STAGING_CLIENT);
    const p = s.mk();
    const rb = keep(await p.rollback(inst.id));
    expect(rb).toMatchObject({ ok: true, rolledBack: true });
    expect(renderedEnv(s, inst.id).GOOGLE_CLIENT_ID).toBe(STAGING_CLIENT);
  });
});

describe("validateHostedEnv across install variants", () => {
  const OPTOUT_KEY = "optout-hash-key-0123456789abcdefghijklmnop";
  const renderedEnv = (s: S, id: string): Record<string, unknown> => {
    const sc = s.scriptOf(id);
    const env: Record<string, unknown> = {};
    for (const b of (sc?.metadata.bindings ?? []) as {
      name: string;
      type: string;
      text?: string;
    }[]) {
      if (b.type === "plain_text" || b.type === "secret_text") {
        env[b.name] = b.text;
      } else {
        // Preserve every real uploaded resource binding (d1, r2_bucket,
        // kv_namespace, durable_object_namespace, ratelimit, browser,
        // send_email, assets, and any accidental ai/vectorize binding).
        env[b.name] = b;
      }
    }
    for (const [k, v] of sc?.secrets ?? []) env[k] = v;
    return env;
  };
  const loadValidator = () =>
    vi.importActual<{
      validateHostedEnv(env: Record<string, unknown>): string[];
    }>("@oa/server/src/hosted-env.ts");

  const withRecallAndAccess = (plan: "free" | "paid") => ({
    ...BASE_TEMPLATE,
    ai: { binding: "AI" },
    vectorize: [{ binding: "RECALL_INDEX", index_name: "{{RECALL_INDEX}}" }],
    vars: {
      ...BASE_TEMPLATE.vars,
      PLAN: plan,
      // Survives metadata.ts rendering (which normalizes PLAN to "paid") so
      // tests can prove free/trial vs paid release fixtures are distinct on
      // both create and upgrade.
      RELEASE_FIXTURE_KIND: plan,
      ACCESS_TEAM_DOMAIN: "{{ACCESS_TEAM_DOMAIN}}",
      ACCESS_CLIENT_ID: "{{ACCESS_CLIENT_ID}}",
    },
  });
  const FREE_TRIAL_SPECS = {
    "0.23.0": { template: withRecallAndAccess("free") },
    "0.24.0": {
      template: withRecallAndAccess("free"),
      assets: [
        { path: "index.html", bytes: enc("<!doctype html><p>free-v24</p>") },
      ],
    },
  };
  const PAID_SPECS = {
    "0.23.0": { template: withRecallAndAccess("paid") },
    "0.24.0": {
      template: withRecallAndAccess("paid"),
      assets: [
        { path: "index.html", bytes: enc("<!doctype html><p>paid-v24</p>") },
      ],
    },
  };

  const assertHostedBindingsAndExclusions = (
    s: S,
    id: string,
    env: Record<string, unknown>,
    label: string,
  ) => {
    const bindings = (s.scriptOf(id)?.metadata.bindings ?? []) as {
      name: string;
      type: string;
    }[];
    // Required resource bindings are preserved on env, not discarded.
    for (const req of [
      "DB",
      "FILES",
      "ASSETS",
      "ARTIFACT_RUNTIME",
      "RL_ANON",
      "RL_AUTH",
    ]) {
      expect(
        env[req],
        `${label}: missing resource binding ${req}`,
      ).toBeDefined();
    }
    // Hosted-excluded recall bindings must never be uploaded.
    expect(env.AI, `${label}: AI must stay absent`).toBeUndefined();
    expect(
      env.RECALL_INDEX,
      `${label}: RECALL_INDEX must stay absent`,
    ).toBeUndefined();
    expect(
      bindings.filter((b) => b.type === "ai" || b.type === "vectorize"),
      `${label}: no ai/vectorize binding types`,
    ).toEqual([]);
    // Hosted-excluded Cloudflare Access bindings must never be uploaded.
    expect(
      env.ACCESS_TEAM_DOMAIN,
      `${label}: ACCESS_TEAM_DOMAIN must stay absent`,
    ).toBeUndefined();
    expect(
      env.ACCESS_CLIENT_ID,
      `${label}: ACCESS_CLIENT_ID must stay absent`,
    ).toBeUndefined();
    expect(
      env.ACCESS_CLIENT_SECRET,
      `${label}: ACCESS_CLIENT_SECRET must stay absent`,
    ).toBeUndefined();
  };

  type Variant = {
    name: string;
    env?: "staging" | "prod";
    releaseKind: "free" | "trial" | "paid";
    brokerEnabled?: boolean;
    optoutHashKey?: string;
    vars: Record<string, string>;
    googleWithoutDomains?: boolean;
    expectDirBroker: boolean;
    expectOptout: boolean;
  };

  const VARIANTS: Variant[] = [
    {
      name: "free (solo defaults) / email / optout off / broker off",
      releaseKind: "free",
      brokerEnabled: false,
      vars: { ...CODES },
      expectDirBroker: false,
      expectOptout: false,
    },
    {
      name: "free (solo defaults) / google without domains / optout on",
      releaseKind: "free",
      brokerEnabled: true,
      optoutHashKey: OPTOUT_KEY,
      vars: { AUTH_PROVIDERS: "google" },
      googleWithoutDomains: true,
      expectDirBroker: false,
      expectOptout: true,
    },
    {
      name: "trial / email / optout off / broker off",
      releaseKind: "trial",
      brokerEnabled: false,
      vars: { ...CODES, TIER: "trial" },
      expectDirBroker: false,
      expectOptout: false,
    },
    {
      name: "trial / email / optout on / broker on",
      releaseKind: "trial",
      brokerEnabled: true,
      optoutHashKey: OPTOUT_KEY,
      vars: { ...CODES, TIER: "trial" },
      expectDirBroker: false,
      expectOptout: true,
    },
    {
      name: "team (paid) / email / optout on / broker on",
      releaseKind: "paid",
      brokerEnabled: true,
      optoutHashKey: OPTOUT_KEY,
      vars: { ...CODES, TIER: "team" },
      expectDirBroker: false,
      expectOptout: true,
    },
    {
      name: "trial / google + domains / optout off / directory broker on",
      releaseKind: "trial",
      brokerEnabled: true,
      vars: {
        AUTH_PROVIDERS: "google",
        AUTH_DOMAINS: "finqore.test",
        TIER: "trial",
      },
      expectDirBroker: true,
      expectOptout: false,
    },
    {
      name: "team (paid) / google + domains / optout on / directory broker on",
      releaseKind: "paid",
      brokerEnabled: true,
      optoutHashKey: OPTOUT_KEY,
      vars: {
        AUTH_PROVIDERS: "google",
        AUTH_DOMAINS: "finqore.test",
        TIER: "team",
      },
      expectDirBroker: true,
      expectOptout: true,
    },
    {
      name: "business (paid) / google,email + domains / optout on / directory broker on",
      releaseKind: "paid",
      brokerEnabled: true,
      optoutHashKey: OPTOUT_KEY,
      vars: {
        AUTH_PROVIDERS: "google,email",
        AUTH_DOMAINS: "finqore.test",
        TIER: "business",
      },
      expectDirBroker: true,
      expectOptout: true,
    },
    {
      name: "trial / google without domains (Gmail self-serve) / optout off",
      releaseKind: "trial",
      brokerEnabled: true,
      vars: { AUTH_PROVIDERS: "google", TIER: "trial" },
      googleWithoutDomains: true,
      expectDirBroker: false,
      expectOptout: false,
    },
    {
      name: "trial / google,email without domains (Gmail self-serve) / optout on",
      releaseKind: "trial",
      brokerEnabled: true,
      optoutHashKey: OPTOUT_KEY,
      vars: { AUTH_PROVIDERS: "google,email", TIER: "trial" },
      googleWithoutDomains: true,
      expectDirBroker: false,
      expectOptout: true,
    },
    {
      name: "prod / team (paid) / google + domains / optout on / directory broker on",
      env: "prod",
      releaseKind: "paid",
      brokerEnabled: true,
      optoutHashKey: OPTOUT_KEY,
      vars: {
        AUTH_PROVIDERS: "google",
        AUTH_DOMAINS: "finqore.test",
        TIER: "team",
      },
      expectDirBroker: true,
      expectOptout: true,
    },
  ];

  it.each(VARIANTS)(
    "rendered env passes validateHostedEnv(): $name",
    async (v) => {
      const { validateHostedEnv } = await loadValidator();
      const targetEnv = v.env ?? "staging";
      const s = setup({
        env: targetEnv,
        specs: v.releaseKind === "paid" ? PAID_SPECS : FREE_TRIAL_SPECS,
      });
      const p = s.mk({
        brokerEnabled: v.brokerEnabled,
        optoutHashKey: v.optoutHashKey,
        defaultVars:
          v.releaseKind === "paid" ? {} : HOSTED_DEFAULT_VARS[targetEnv],
      });
      const inst = keep(
        await p.create({
          ...input("variant", { vars: v.vars }),
          ...(v.googleWithoutDomains ? { googleWithoutDomains: true } : {}),
        }),
      );
      const expectedFixtureKind = v.releaseKind === "paid" ? "paid" : "free";
      const env = renderedEnv(s, inst.id);
      expect(env.HOSTED).toBe("1");
      expect(env.RELEASE_FIXTURE_KIND).toBe(expectedFixtureKind);
      if (v.releaseKind === "free") {
        expect(env.TIER).toBeUndefined();
        expect(env.FREE_STORAGE_BYTES).toBe(
          HOSTED_DEFAULT_VARS[targetEnv].FREE_STORAGE_BYTES,
        );
      } else if (v.releaseKind === "trial") {
        expect(env.TIER).toBe("trial");
        expect(env.FREE_STORAGE_BYTES).toBe(
          HOSTED_DEFAULT_VARS[targetEnv].FREE_STORAGE_BYTES,
        );
      } else {
        expect(["team", "business"]).toContain(env.TIER);
        expect(env.FREE_STORAGE_BYTES).toBeUndefined();
      }
      if (v.expectDirBroker) {
        expect(env.DIRECTORY_BROKER_URL).toBeTruthy();
      } else {
        expect(env.DIRECTORY_BROKER_URL).toBeUndefined();
      }
      if (v.expectOptout) {
        expect(env.OPTOUT_PLATFORM).toBe("on");
      } else {
        expect(env.OPTOUT_PLATFORM).toBeUndefined();
      }
      assertHostedBindingsAndExclusions(s, inst.id, env, v.name);
      expect(validateHostedEnv(env), v.name).toEqual([]);

      // Re-rendering via upgrade keeps the hosted env valid and exclusions intact too.
      const up = keep(await p.upgrade(inst.id, "0.24.0"));
      expect(up.ok).toBe(true);
      const upgradedEnv = renderedEnv(s, inst.id);
      expect(upgradedEnv.RELEASE_FIXTURE_KIND).toBe(expectedFixtureKind);
      assertHostedBindingsAndExclusions(
        s,
        inst.id,
        upgradedEnv,
        `${v.name} (after upgrade)`,
      );
      expect(
        validateHostedEnv(upgradedEnv),
        `${v.name} (after upgrade)`,
      ).toEqual([]);
    },
  );

  it("refuses hosted-excluded Access and recall vars, and preserves resource bindings so accidental uploads are caught", async () => {
    const s = setup({ specs: FREE_TRIAL_SPECS });
    const p = s.mk({ brokerEnabled: false });

    // Caller attempting to pass hosted-excluded Access or recall vars is refused.
    for (const forbidden of [
      "ACCESS_TEAM_DOMAIN",
      "ACCESS_CLIENT_ID",
      "ACCESS_CLIENT_SECRET",
      "AI",
      "RECALL_INDEX",
    ]) {
      const err = await fails(
        p.create(
          input(`forbid-${forbidden.toLowerCase().replace(/_/g, "")}`, {
            vars: { ...CODES, [forbidden]: "forbidden-value" },
          }),
        ),
      );
      expect(err.message, forbidden).toMatch(/unknown var/);
    }

    // Release template with recall ON and Access vars present uploads neither.
    const inst = keep(
      await p.create(input("recall-access-off", { vars: CODES })),
    );
    const env = renderedEnv(s, inst.id);
    assertHostedBindingsAndExclusions(s, inst.id, env, "recall-access-off");

    // Prove renderedEnv() preserves non-plain_text resource bindings: an
    // accidental ai/vectorize binding on the uploaded script is surfaced, not discarded.
    const sc = s.scriptOf(inst.id);
    expect(sc).toBeDefined();
    sc?.metadata.bindings.push(
      { type: "ai", name: "AI" },
      { type: "vectorize", name: "RECALL_INDEX", index_name: "leaked-idx" },
    );
    const polluted = renderedEnv(s, inst.id);
    expect(polluted.AI).toEqual({ type: "ai", name: "AI" });
    expect(polluted.RECALL_INDEX).toEqual({
      type: "vectorize",
      name: "RECALL_INDEX",
      index_name: "leaked-idx",
    });
  });

  it("catches cross-field hosted config mismatches when a required binding is missing or forbidden", async () => {
    const { validateHostedEnv } = await loadValidator();
    const s = setup();
    const p = s.mk({ brokerEnabled: true, optoutHashKey: OPTOUT_KEY });
    const inst = keep(
      await p.create(
        input("mismatch", {
          vars: {
            AUTH_PROVIDERS: "google",
            AUTH_DOMAINS: "finqore.test",
            TIER: "team",
          },
        }),
      ),
    );
    const env = renderedEnv(s, inst.id);
    expect(validateHostedEnv(env)).toEqual([]);

    const { BROKER_SIGNING_KEY: _k, ...noBrokerKey } = env;
    expect(validateHostedEnv(noBrokerKey).length).toBeGreaterThan(0);

    const { OPTOUT_HASH_KEY: _o, ...noOptoutKey } = env;
    expect(validateHostedEnv(noOptoutKey)).toContain(
      "OPTOUT_PLATFORM=on requires OPTOUT_HASH_KEY",
    );

    const { DIRECTORY_TOKEN_KEY: _d, ...noDirKey } = env;
    expect(
      validateHostedEnv(noDirKey).some((e) => /DIRECTORY_TOKEN_KEY/.test(e)),
    ).toBe(true);

    expect(
      validateHostedEnv({ ...env, GOOGLE_DIRECTORY_CLIENT_ID: "leaked" }).some(
        (e) => /GOOGLE_DIRECTORY_CLIENT_ID/.test(e),
      ),
    ).toBe(true);
  });
});
