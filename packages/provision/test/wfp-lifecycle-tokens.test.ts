import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { directFetch } from "../src/direct-fetch.js";
import { loadTemplate } from "../src/internal/template.js";
import {
  HOSTED_ADDED,
  TEMPLATE_BINDINGS_EXCLUDED,
  type Template,
} from "../src/metadata.js";
import {
  ENV_PREFIX,
  isPurgedEmail,
  ownerEmailOf,
  PURGED_EMAIL,
  registryKey,
} from "../src/names.js";
import type { ReleaseRecord } from "../src/release.js";
import { REVOKE_MIN_VERSION } from "../src/versions.js";
import {
  DIRECTORY_REVOKE_SKIPPED_NOTE,
  ProvisionRefused,
  ProvisionRetry,
  provisionErrorCode,
  TURNSTILE_TEST_KEYS,
  VERIFY_CLEAN_REASON_MAX,
  type VerifyCleanInput,
  verifyCleanRefusal,
  WFP_STEPS,
  type WfpOptions,
  WfpProvisioner,
  type WfpStep,
} from "../src/wfp.js";
import { testOnlyNames } from "./binding-manifest.js";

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
  appOf,
  CODES,
  directOf,
  dirOf,
  fails,
  HOOK_VARS,
  hostsOfInstall,
  initLifecycleHarness,
  input,
  keep,
  metaOf,
  NOW,
  OWNER,
  PROVS,
  type S,
  scriptName,
  setRevoke,
  setup,
  signinOf,
  TS,
  TS_NEXT,
  unhealthyAt,
  uploads,
  W2_ID,
} from "./wfp-lifecycle-harness.ts";

initLifecycleHarness(H.SENSITIVE, G);

describe("H-DV: delete revokes the directory grant first", () => {
  const POLL_MS = 15_000;
  const revokeRow = (s: S, id: string) =>
    s
      .db()
      .prepare(
        "SELECT state, directory_revoke, directory_revoked_at, directory_revoke_attempts, directory_revoke_requested_at, lease FROM installs WHERE id = ?",
      )
      .get(id) as {
      state: string;
      directory_revoke: string | null;
      directory_revoked_at: number | null;
      directory_revoke_attempts: number;
      directory_revoke_requested_at: number | null;
      lease: string | null;
    };

  it("phase 1 marks the row deleting + pending, unmaps the hosts and drops the lease; phase 2 waits, then tears down", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const seen: unknown[] = [];
    s.fake.revoker = (_db, id) => {
      seen.push({
        ...revokeRow(s, id),
        mapped: [inst.appHost, inst.contentHost].filter((h) =>
          s.fake.kvValues(s.hostsId).has(h),
        ),
        script: s.scriptOf(id) !== undefined,
      });
      if (seen.length === 3) setRevoke(s, id, "done");
    };
    const t0 = s.clock.now();
    const r = keep(await s.p.delete(inst.id, inst.id));
    expect(r).toEqual({ id: inst.id, ok: true, state: "deleted" });
    expect(seen[0]).toEqual({
      state: "deleting",
      directory_revoke: "pending",
      directory_revoked_at: null,
      directory_revoke_attempts: 0,
      directory_revoke_requested_at: expect.any(Number),
      lease: null,
      // M1a: unmapped before any revoke resolves (the job needs no HOSTS).
      mapped: [],
      script: true,
    });
    expect(seen).toHaveLength(3);
    // Polled every 15 s on the injected clock.
    expect(s.clock.now() - t0).toBeGreaterThanOrEqual(2 * POLL_MS);
    expect(s.fake.kvValues(s.hostsId).has(inst.appHost)).toBe(false);
    expect(s.scriptOf(inst.id)).toBeUndefined();
    const a = s.audit(inst.id);
    expect(a.indexOf("delete.revoke_pending")).toBeLessThan(
      a.indexOf("delete.done"),
    );
  });

  it("M2: an unsupported revoke refuses (it never tears down) and names the skip flag", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.revoker = (_db, id) => setRevoke(s, id, "unsupported");
    const e = await fails(s.p.delete(inst.id, inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toBe(
      `install ${inst.id} is below ${REVOKE_MIN_VERSION} and can't confirm the Google revoke; upgrade it or pass --skip-directory-revoke <reason>`,
    );
    expect(revokeRow(s, inst.id).state).toBe("deleting");
    expect(s.scriptOf(inst.id)).toBeDefined();
    expect(s.audit(inst.id)).not.toContain("delete.done");
  });

  it("times out after 10 minutes with the row left deleting, then a rerun resumes at phase 2", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    let polls = 0;
    s.fake.revoker = () => {
      polls++;
    };
    const t0 = s.clock.now();
    const e = await fails(s.p.delete(inst.id, inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(
      /still pending after 10 minutes; rerun delete to resume/,
    );
    expect(e).toBeInstanceOf(ProvisionRetry);
    expect(e.code).toBe("revoke_pending");
    expect(s.clock.now() - t0).toBeGreaterThanOrEqual(10 * 60_000);
    expect(polls).toBe(41);
    expect(revokeRow(s, inst.id)).toMatchObject({
      state: "deleting",
      directory_revoke: "pending",
      lease: null,
    });
    expect(s.scriptOf(inst.id)).toBeDefined();
    expect(s.fake.kvValues(s.hostsId).has(inst.appHost)).toBe(false);
    s.fake.revoker = (_db, id) => setRevoke(s, id, "done");
    expect(keep(await s.mk().delete(inst.id, inst.id)).state).toBe("deleted");
    // M1b: each attempt records its own start.
    expect(
      s.audit(inst.id).filter((x) => x === "delete.revoke_pending"),
    ).toHaveLength(2);
  });

  it("a failed revoke refuses, leaving the row deleting and everything in place", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.revoker = (_db, id) => setRevoke(s, id, "failed");
    const e = await fails(s.p.delete(inst.id, inst.id));
    expect(e.message).toMatch(/directory revoke failed/);
    expect(e.message).toMatch(/--skip-directory-revoke/);
    // 5.6: a failed revoke needs an admin; never an automatic retry.
    expect(provisionErrorCode(e)).toBe("invalid_state");
    expect(revokeRow(s, inst.id).state).toBe("deleting");
    expect(s.scriptOf(inst.id)).toBeDefined();
  });

  it("skipDirectoryRevoke needs a reason, records it, says the grant stays live, and tears down without waiting", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    let polls = 0;
    s.fake.revoker = () => {
      polls++;
    };
    for (const bad of ["", "   ", "mail ops@example.com", "x".repeat(201)]) {
      const w = s.fake.writes().length;
      const e = await fails(
        s.mk().delete(inst.id, inst.id, { skipDirectoryRevoke: bad }),
      );
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(s.fake.writes().length).toBe(w);
    }
    const p = s.mk();
    const r = keep(
      await p.delete(inst.id, inst.id, {
        skipDirectoryRevoke: "customer Google tenant closed",
      }),
    );
    expect(r.state).toBe("deleted");
    expect(polls).toBe(0);
    expect(revokeRow(s, inst.id).directory_revoke).toBe("skipped");
    expect(p.notes).toContain(DIRECTORY_REVOKE_SKIPPED_NOTE);
    expect(DIRECTORY_REVOKE_SKIPPED_NOTE).toMatch(
      /^the Google grant stays live; revoke it in the customer's Google Admin console: Security > Access and data control > API controls > /,
    );
    const row = s
      .db()
      .prepare(
        "SELECT detail FROM hosted_audit WHERE install_id = ? AND action = 'delete.revoke_skipped'",
      )
      .get(inst.id) as { detail: string };
    expect(JSON.parse(row.detail)).toEqual({
      reason: "customer Google tenant closed",
    });
  });

  it("a rerun with skipDirectoryRevoke while pending skips and tears down", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.revoker = null;
    await fails(s.p.delete(inst.id, inst.id));
    const r = keep(
      await s
        .mk()
        .delete(inst.id, inst.id, { skipDirectoryRevoke: "broker down" }),
    );
    expect(r.state).toBe("deleted");
    expect(revokeRow(s, inst.id).directory_revoke).toBe("skipped");
  });

  it("onPoll reports each poll; status shows the revoke state", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    let n = 0;
    s.fake.revoker = (_db, id) => {
      if (++n === 2) {
        s.db()
          .prepare(
            "UPDATE installs SET directory_revoke_attempts = 1 WHERE id = ?",
          )
          .run(id);
      }
      if (n === 3) setRevoke(s, id, "done");
    };
    const polls: {
      state: string | null;
      attempts: number;
      waitedMs: number;
    }[] = [];
    let mid: unknown;
    await s.p.delete(inst.id, inst.id, {
      onPoll: async (p) => {
        polls.push(p);
        if (polls.length === 2)
          mid = (await s.mk().status(inst.id)).directoryRevoke;
      },
    });
    expect(polls.map((p) => p.state)).toEqual(["pending", "pending", "done"]);
    expect(polls.map((p) => p.waitedMs)).toEqual([0, POLL_MS, 2 * POLL_MS]);
    expect(polls[1]?.attempts).toBe(1);
    expect(mid).toEqual({ state: "pending", attempts: 1, revokedAt: null });
  });
});

describe("H-DV fix 2: delete unmaps first and needs a fresh confirmed revoke", () => {
  const row = (s: S, id: string) =>
    s
      .db()
      .prepare(
        "SELECT state, directory_revoke, directory_revoked_at, directory_revoke_requested_at, directory_revoke_attempts FROM installs WHERE id = ?",
      )
      .get(id) as {
      state: string;
      directory_revoke: string | null;
      directory_revoked_at: number | null;
      directory_revoke_requested_at: number | null;
      directory_revoke_attempts: number;
    };
  const mapped = (s: S, i: { appHost: string; contentHost: string }) =>
    [i.appHost, i.contentHost].filter((h) => s.fake.kvValues(s.hostsId).has(h));
  const pendingAudits = (s: S, id: string) =>
    s.audit(id).filter((x) => x === "delete.revoke_pending").length;

  it("M1a: after phase 1, before any revoke resolves, no HOSTS key maps to the install", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    expect(mapped(s, inst)).toHaveLength(2);
    const seen: string[][] = [];
    s.fake.revoker = () => {
      seen.push(mapped(s, inst));
    };
    await fails(s.p.delete(inst.id, inst.id));
    expect(seen.length).toBeGreaterThan(0);
    for (const m of seen) expect(m).toEqual([]);
    expect(row(s, inst.id).directory_revoke).toBe("pending");
  });

  it("ordering: the DIRECTORY_REGISTRY entry stays until the revoke is done, and goes only after", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const inDir = () => s.fake.kvValues(s.dirId).has(registryKey(inst.id));
    expect(inDir()).toBe(true);
    const seen: boolean[] = [];
    let n = 0;
    s.fake.revoker = (_db, id) => {
      // The broker's /revoke resolves the install through this entry.
      seen.push(inDir());
      if (++n === 3) setRevoke(s, id, "done");
    };
    expect(keep(await s.p.delete(inst.id, inst.id)).state).toBe("deleted");
    expect(seen).toEqual([true, true, true]);
    expect(inDir()).toBe(false);
  });

  it("ordering: a failed or still-pending revoke never removes the DIRECTORY_REGISTRY entry", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const inDir = () => s.fake.kvValues(s.dirId).has(registryKey(inst.id));
    s.fake.revoker = null;
    await fails(s.p.delete(inst.id, inst.id));
    expect(row(s, inst.id).directory_revoke).toBe("pending");
    expect(inDir()).toBe(true);
    setRevoke(s, inst.id, "failed");
    await fails(s.mk().delete(inst.id, inst.id));
    expect(inDir()).toBe(true);
    expect(s.scriptOf(inst.id)).toBeDefined();
  });

  it("M1b: a stale done from an earlier attempt does not unlock teardown", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.db()
      .prepare(
        "UPDATE installs SET state = 'deleting', directory_revoke = 'done', directory_revoke_requested_at = 1000, directory_revoked_at = 500 WHERE id = ?",
      )
      .run(inst.id);
    s.fake.revoker = null;
    const e = await fails(s.mk().delete(inst.id, inst.id));
    expect(e.message).toMatch(/still pending/);
    const r = row(s, inst.id);
    expect(r.directory_revoke).toBe("pending");
    expect(r.directory_revoke_requested_at).toBeGreaterThan(1000);
    expect(s.scriptOf(inst.id)).toBeDefined();
  });

  it("M1b: a done newer than the attempt's start unlocks teardown, with no new attempt", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.db()
      .prepare(
        "UPDATE installs SET state = 'deleting', directory_revoke = 'done', directory_revoke_requested_at = 1000, directory_revoked_at = 1001 WHERE id = ?",
      )
      .run(inst.id);
    s.fake.revoker = null;
    expect(keep(await s.mk().delete(inst.id, inst.id)).state).toBe("deleted");
    expect(pendingAudits(s, inst.id)).toBe(0);
  });

  it("M1b: a stale done seen on a poll re-dispatches (pending) and waits for a fresh one", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const states: (string | null)[] = [];
    let n = 0;
    s.fake.revoker = (db, id) => {
      states.push(row(s, id).directory_revoke);
      n++;
      if (n === 1)
        db.prepare(
          "UPDATE installs SET directory_revoke = 'done', directory_revoked_at = directory_revoke_requested_at - 1 WHERE id = ?",
        ).run(id);
      if (n === 3) setRevoke(s, id, "done");
    };
    expect(keep(await s.p.delete(inst.id, inst.id)).state).toBe("deleted");
    // The poll after the stale done finds it re-dispatched.
    expect(states).toEqual(["pending", "pending", "pending"]);
  });

  it("M1b: teardown refuses and re-dispatches when the done is stale at its re-read", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.revoker = (_db, id) => setRevoke(s, id, "done");
    let armed = true;
    const p = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const res = await s.fake.fetch(u, init);
        const body = init?.body ? String(init.body) : "";
        if (armed && body.includes("SELECT directory_revoke")) {
          armed = false;
          s.db()
            .prepare(
              "UPDATE installs SET directory_revoked_at = directory_revoke_requested_at - 1 WHERE id = ?",
            )
            .run(inst.id);
        }
        return res;
      }) as typeof fetch),
    });
    const e = await fails(p.delete(inst.id, inst.id));
    expect(e.message).toMatch(/not confirmed for this attempt/);
    expect(e).toBeInstanceOf(ProvisionRetry);
    expect(provisionErrorCode(e)).toBe("revoke_pending");
    expect(row(s, inst.id).directory_revoke).toBe("pending");
    expect(s.scriptOf(inst.id)).toBeDefined();
  });

  it("M2: a rerun after failed starts a fresh attempt (attempts reset, pending)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.revoker = (_db, id) => {
      s.db()
        .prepare(
          "UPDATE installs SET directory_revoke = 'failed', directory_revoke_attempts = 5 WHERE id = ?",
        )
        .run(id);
    };
    const e = await fails(s.p.delete(inst.id, inst.id));
    expect(e.message).toMatch(/directory revoke failed after 5 attempts/);
    expect(provisionErrorCode(e)).toBe("invalid_state");
    expect(e.message).toMatch(/--skip-directory-revoke/);
    s.fake.revoker = null;
    await fails(s.mk().delete(inst.id, inst.id));
    expect(row(s, inst.id)).toMatchObject({
      directory_revoke: "pending",
      directory_revoke_attempts: 0,
    });
  });
});

describe("H-DV: a purged owner email ('') is never used as an address", () => {
  const purge = (s: S, id: string) =>
    s.db().prepare("UPDATE installs SET owner_email = '' WHERE id = ?").run(id);

  it("isPurgedEmail and ownerEmailOf", () => {
    expect(PURGED_EMAIL).toBe("");
    expect(isPurgedEmail("")).toBe(true);
    for (const v of ["o@x.test", null, undefined, " "])
      expect(isPurgedEmail(v)).toBe(false);
    expect(ownerEmailOf({ owner_email: "o@x.test" })).toBe("o@x.test");
    expect(ownerEmailOf({ owner_email: "" })).toBeNull();
    expect(ownerEmailOf({ owner_email: null })).toBeNull();
  });

  it.each([
    ["upgrade", (p: WfpProvisioner, id: string) => p.upgrade(id, "0.24.0")],
    [
      "updateVars",
      (p: WfpProvisioner, id: string) =>
        p.updateVars(id, { EMAIL_DAILY_CAP: "5" }),
    ],
  ] as const)(
    "%s on an install whose owner email is purged refuses before any write, and never renders it",
    async (_n, op) => {
      const s = setup();
      const inst = keep(await s.p.create(input()));
      purge(s, inst.id);
      const ups = uploads(s.fake).length;
      const w = s.fake.writes().length;
      const e = await fails(op(s.mk(), inst.id));
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toMatch(
        new RegExp(`install ${inst.id}: the owner email is purged`),
      );
      expect(s.fake.writes().length).toBe(w);
      expect(uploads(s.fake).length).toBe(ups);
    },
  );

  it("a purged email never enters the redaction set (an error message stays readable)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    purge(s, inst.id);
    const e = await fails(s.mk().upgrade(inst.id, "0.24.0"));
    expect(e.message).not.toContain("[redacted]");
    expect(e.message).toContain("purged");
  });

  it("status says owner (purged) or (set), never the address", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const st = await s.p.status(inst.id);
    expect(st.owner).toBe("(set)");
    expect(JSON.stringify(st)).not.toContain(OWNER);
    purge(s, inst.id);
    expect((await s.mk().status(inst.id)).owner).toBe("(purged)");
  });

  it("delete of an install whose email is purged still tears down (it needs no address)", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    purge(s, inst.id);
    expect(keep(await s.mk().delete(inst.id, inst.id)).state).toBe("deleted");
  });
});

describe("H-DV review fixes", () => {
  const failNext = (s: S, match: (body: string) => boolean) => {
    let armed = true;
    return s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(u, init);
      const body = req.method === "POST" ? await req.clone().text() : "";
      if (armed && match(body)) {
        armed = false;
        return Response.json(
          { success: false, errors: [{ code: 7500, message: "boom" }] },
          { status: 400 },
        );
      }
      return s.fake.fetch(u, init);
    }) as typeof fetch);
  };
  const revokeOf = (s: S, id: string) =>
    (
      s
        .db()
        .prepare("SELECT directory_revoke FROM installs WHERE id = ?")
        .get(id) as {
        directory_revoke: string | null;
      }
    ).directory_revoke;

  it("M1: the skip reason is audited before the row says skipped; a failed audit leaves no skipped row, and a plain rerun never tears down", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.revoker = null;
    const p = s.mk({
      cf: failNext(s, (b) => b.includes("delete.revoke_skipped")),
    });
    await fails(
      p.delete(inst.id, inst.id, { skipDirectoryRevoke: "tenant closed" }),
    );
    expect(revokeOf(s, inst.id)).not.toBe("skipped");
    expect(s.audit(inst.id)).not.toContain("delete.revoke_skipped");
    // A rerun without the flag waits for the revoke: it never tears down.
    const e = await fails(s.mk().delete(inst.id, inst.id));
    expect(e.message).toMatch(/still pending/);
    expect(s.scriptOf(inst.id)).toBeDefined();
  });

  it("M1: a skipped row with no recorded reason refuses until the flag is given again", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.db()
      .prepare(
        "UPDATE installs SET state = 'deleting', directory_revoke = 'skipped' WHERE id = ?",
      )
      .run(inst.id);
    const e = await fails(s.mk().delete(inst.id, inst.id));
    expect(e.message).toMatch(
      /skipped with no recorded reason; rerun with --skip-directory-revoke/,
    );
    expect(s.scriptOf(inst.id)).toBeDefined();
    const r = keep(
      await s
        .mk()
        .delete(inst.id, inst.id, { skipDirectoryRevoke: "tenant closed" }),
    );
    expect(r.state).toBe("deleted");
    expect(s.audit(inst.id)).toContain("delete.revoke_skipped");
  });

  it("L6: skip from failed tears down; skip on an install already revoked prints no note and audits no reason", async () => {
    const s = setup();
    const a = keep(await s.p.create(input("alpha")));
    s.fake.revoker = (db, id) => {
      db.prepare(
        "UPDATE installs SET directory_revoke = 'failed' WHERE id = ?",
      ).run(id);
    };
    await fails(s.mk().delete(a.id, a.id));
    const p = s.mk();
    expect(
      keep(
        await p.delete(a.id, a.id, {
          skipDirectoryRevoke: "grant revoked by hand",
        }),
      ).state,
    ).toBe("deleted");
    expect(p.notes).toContain(DIRECTORY_REVOKE_SKIPPED_NOTE);
    const b = keep(await s.mk().create(input("beta")));
    s.fake.revoker = (_db, id) => setRevoke(s, id, "done");
    // A done with no attempt start is stale: phase 1 runs (pending), the
    // revoke lands, so the skip is moot.
    s.db()
      .prepare(
        "UPDATE installs SET state = 'deleting', directory_revoke = 'done' WHERE id = ?",
      )
      .run(b.id);
    const q = s.mk();
    expect(
      keep(await q.delete(b.id, b.id, { skipDirectoryRevoke: "not needed" }))
        .state,
    ).toBe("deleted");
    expect(q.notes).not.toContain(DIRECTORY_REVOKE_SKIPPED_NOTE);
    expect(s.audit(b.id)).not.toContain("delete.revoke_skipped");
  });

  it("M2: unsupported, then skip with a reason, tears down with the audited note", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.fake.revoker = (_db, id) => setRevoke(s, id, "unsupported");
    await fails(s.p.delete(inst.id, inst.id));
    const p = s.mk();
    expect(
      keep(
        await p.delete(inst.id, inst.id, {
          skipDirectoryRevoke: "old release",
        }),
      ).state,
    ).toBe("deleted");
    expect(s.audit(inst.id)).toContain("delete.revoke_skipped");
    expect(p.notes).toContain(DIRECTORY_REVOKE_SKIPPED_NOTE);
  });

  it("nit: teardown rechecks that the revoke is settled", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    // The poll sees done, then the row flips back before the teardown re-read.
    let n = 0;
    s.fake.revoker = (_db, id) => {
      if (++n === 1) setRevoke(s, id, "done");
    };
    const p = s.mk({
      cf: s.cfWith((async (u: RequestInfo | URL, init?: RequestInit) => {
        const res = await s.fake.fetch(u, init);
        const body = init?.body ? String(init.body) : "";
        if (body.includes("SELECT directory_revoke"))
          s.db()
            .prepare(
              "UPDATE installs SET directory_revoke = 'pending' WHERE id = ?",
            )
            .run(inst.id);
        return res;
      }) as typeof fetch),
    });
    const e = await fails(p.delete(inst.id, inst.id));
    expect(e.message).toMatch(/no longer settled/);
    expect(e).toBeInstanceOf(ProvisionRetry);
    expect(provisionErrorCode(e)).toBe("revoke_pending");
    expect(s.scriptOf(inst.id)).toBeDefined();
  });

  it("L6: rollback on an install whose owner email is purged refuses before any write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    await s.p.upgrade(inst.id, "0.24.0");
    s.db()
      .prepare("UPDATE installs SET owner_email = '' WHERE id = ?")
      .run(inst.id);
    const w = s.fake.writes().length;
    const e = await fails(s.mk().rollback(inst.id));
    expect(e.message).toMatch(/owner email is purged/);
    expect(s.fake.writes().length).toBe(w);
  });
});

describe("H-DV: the stored row a create writes (the scheduler's purge fixture)", () => {
  // apps/scheduler/test/revoke.test.ts seeds install_versions and
  // inputs_hash from this file, so its "nothing holds the email" check runs
  // on what create really stores. Regenerate with UPDATE_FIXTURES=1.
  const FIXTURE = new URL("./fixtures/stored-install.json", import.meta.url);
  type StoredBinding = {
    name: string;
    type: string;
    text?: string;
    class_name?: string;
    namespace_id?: string;
    simple?: { limit: number; period: number };
    [k: string]: unknown;
  };
  type StoredSnapshot = {
    ownerEmail: string;
    inputsHash: string;
    version: string;
    vars: Record<string, string>;
    metadata: {
      assets: unknown;
      bindings: StoredBinding[];
      compatibility_date: string;
      compatibility_flags: string[];
      keep_bindings: string[];
      main_module: string;
      observability: unknown;
      tags: string[];
    };
  };
  const CLOUD_OWNED_PLAIN_VARS = new Set<string>([
    ...HOSTED_ADDED,
    "APP_HOST",
    "CONTENT_HOST",
    "EMAIL_FROM",
    "SERVER_THUMBNAILS",
    "ENVIRONMENT",
    "PLAN",
    "WORKER_NAME",
  ]);
  const CLOUD_OWNED_RESOURCE_TYPES = new Set<string>([
    "d1",
    "r2_bucket",
    "kv_namespace",
  ]);
  const isCloudOwnedBinding = (b: StoredBinding) =>
    CLOUD_OWNED_RESOURCE_TYPES.has(b.type) ||
    (b.type === "plain_text" && CLOUD_OWNED_PLAIN_VARS.has(b.name));
  const projectCloud = (snap: StoredSnapshot) => ({
    ownerEmail: snap.ownerEmail,
    inputsHash: snap.inputsHash,
    version: snap.version,
    vars: snap.vars,
    metadata: {
      bindings: snap.metadata.bindings.filter(isCloudOwnedBinding),
      keep_bindings: snap.metadata.keep_bindings,
      main_module: snap.metadata.main_module,
      observability: snap.metadata.observability,
      tags: snap.metadata.tags,
    },
  });
  const assertLivePrivacy = (
    raw: { metadata: string; vars: string },
    got: StoredSnapshot,
  ) => {
    // Live PII/security invariants: the stored copy holds no email, sha256(email), or OWNER_EMAIL binding.
    const ownerHash = createHash("sha256").update(OWNER).digest("hex");
    expect(raw.metadata + raw.vars).not.toContain(OWNER);
    expect(raw.metadata + raw.vars).not.toContain(ownerHash);
    expect(got.metadata.bindings.some((b) => b.name === "OWNER_EMAIL")).toBe(
      false,
    );
  };
  const maybeUpdateFixture = (
    path: URL | string,
    raw: { metadata: string; vars: string },
    got: StoredSnapshot,
    update: boolean,
  ) => {
    // Always run live privacy checks BEFORE any fixture write so UPDATE_FIXTURES=1
    // can never leave disallowed PII in the checkout on a failing run.
    assertLivePrivacy(raw, got);
    if (update) writeFileSync(path, `${JSON.stringify(got, null, 2)}\n`);
  };
  const assertStoredInstall = (
    raw: { metadata: string; vars: string },
    got: StoredSnapshot,
    fixture: StoredSnapshot,
    template: Template,
  ) => {
    assertLivePrivacy(raw, got);
    expect(got.inputsHash).toBe(fixture.inputsHash);

    // Cloud-owned overrides (including cloud-supplied resource IDs) match stored-install.json exactly.
    expect(projectCloud(got)).toEqual(projectCloud(fixture));

    // Public template passthroughs are verified dynamically from loadTemplate().
    expect(got.metadata.compatibility_date).toBe(template.compatibility_date);
    expect(got.metadata.compatibility_flags).toEqual(
      template.compatibility_flags ?? [],
    );

    const expectedAssetsConfig: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(template.assets ?? {})) {
      if (k === "directory" || k === "binding") continue;
      expectedAssetsConfig[k] = v;
    }
    expect(got.metadata.assets).toEqual({ config: expectedAssetsConfig });

    const expectedBrowser: StoredBinding[] = template.browser
      ? [{ name: template.browser.binding, type: "browser" }]
      : [];
    expect(got.metadata.bindings.filter((b) => b.type === "browser")).toEqual(
      expectedBrowser,
    );

    const expectedSendEmail: StoredBinding[] = (
      (template.send_email ?? []) as { name: string }[]
    ).map((e) => ({ name: e.name, type: "send_email" }));
    expect(
      got.metadata.bindings.filter((b) => b.type === "send_email"),
    ).toEqual(expectedSendEmail);

    const expectedAssetsBinding: StoredBinding[] = template.assets
      ? [{ name: template.assets.binding, type: "assets" }]
      : [];
    expect(got.metadata.bindings.filter((b) => b.type === "assets")).toEqual(
      expectedAssetsBinding,
    );

    const expectedPassthroughVars: StoredBinding[] = Object.entries(
      template.vars ?? {},
    )
      .filter(
        ([name]) =>
          name !== "OWNER_EMAIL" &&
          !(name in TEMPLATE_BINDINGS_EXCLUDED) &&
          !CLOUD_OWNED_PLAIN_VARS.has(name),
      )
      .map(([name, val]) => ({
        name,
        text: String(val),
        type: "plain_text",
      }));
    const gotPassthroughVars = got.metadata.bindings.filter(
      (b) => b.type === "plain_text" && !CLOUD_OWNED_PLAIN_VARS.has(b.name),
    );
    expect(gotPassthroughVars).toEqual(expectedPassthroughVars);

    const expectedDos: StoredBinding[] = (
      (template.durable_objects?.bindings ?? []) as {
        name: string;
        class_name: string;
      }[]
    ).map((d) => ({
      class_name: d.class_name,
      name: d.name,
      type: "durable_object_namespace",
    }));
    expect(
      got.metadata.bindings.filter(
        (b) => b.type === "durable_object_namespace",
      ),
    ).toEqual(expectedDos);

    const templateRls = (template.ratelimits ?? []) as {
      name: string;
      simple: { limit: number; period: number };
    }[];
    const expectedRls: StoredBinding[] = templateRls
      .map((r, idx) => ({ r, idx }))
      .filter(({ r }) => !testOnlyNames.has(r.name))
      .map(({ r, idx }) => ({
        name: r.name,
        namespace_id: String(1_000_000 + idx),
        simple: r.simple,
        type: "ratelimit",
      }));
    expect(got.metadata.bindings.filter((b) => b.type === "ratelimit")).toEqual(
      expectedRls,
    );

    // Completeness: no unexpected binding outside cloud-owned + template passthroughs.
    const accounted =
      projectCloud(got).metadata.bindings.length +
      expectedBrowser.length +
      expectedSendEmail.length +
      expectedAssetsBinding.length +
      expectedPassthroughVars.length +
      expectedDos.length +
      expectedRls.length;
    expect(got.metadata.bindings).toHaveLength(accounted);
  };
  const createNormalized = async (template?: Template) => {
    const s = setup(template ? { specs: { "0.23.0": { template } } } : {});
    const inst = keep(
      await s.p.create(
        input("finqore", {
          vars: { AUTH_PROVIDERS: "google", AUTH_DOMAINS: "finqore.test" },
        }),
      ),
    );
    const row = s.row(inst.id);
    const st = s.stored(inst.id, "0.23.0") as {
      metadata: string;
      vars: string;
    };
    const norm = (t: string) =>
      t
        .split(inst.id)
        .join("{{INSTALL_ID}}")
        .split(String(row.d1_id))
        .join("{{D1_ID}}")
        .split(String(row.kv_id))
        .join("{{KV_ID}}");
    const got: StoredSnapshot = {
      ownerEmail: OWNER,
      inputsHash: String(row.inputs_hash),
      version: "0.23.0",
      vars: JSON.parse(norm(st.vars)),
      metadata: JSON.parse(norm(st.metadata)),
    };
    return { st, got };
  };

  it("matches a fresh google create (cloud-owned overrides + dynamic template passthroughs)", async () => {
    const { st, got } = await createNormalized();
    maybeUpdateFixture(FIXTURE, st, got, process.env.UPDATE_FIXTURES === "1");
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as StoredSnapshot;
    assertStoredInstall(st, got, fixture, loadTemplate());
  });

  it("passes without fixture edits when the public template adds passthrough fields (#633)", async () => {
    const synthetic = structuredClone(loadTemplate());
    synthetic.vars = {
      ...synthetic.vars,
      SYNTHETIC_PASSTHROUGH_VAR: "synthetic-default",
    };
    synthetic.compatibility_flags = [
      ...(synthetic.compatibility_flags ?? []),
      "synthetic_passthrough_flag",
    ];
    if (synthetic.assets) {
      (synthetic.assets as Record<string, unknown>).html_handling =
        "auto-trailing-slash";
    }
    synthetic.send_email = [
      ...((synthetic.send_email ?? []) as { name: string }[]),
      { name: "EMAIL_SYNTHETIC" },
    ];
    synthetic.durable_objects = {
      bindings: [
        ...(synthetic.durable_objects?.bindings ?? []),
        { name: "SYNTHETIC_DO", class_name: "SyntheticDo" },
      ],
    };
    synthetic.ratelimits = [
      ...((synthetic.ratelimits ?? []) as {
        name: string;
        namespace_id: string;
        simple: { limit: number; period: number };
      }[]),
      {
        name: "RL_SYNTHETIC",
        namespace_id: "99",
        simple: { limit: 15, period: 60 },
      },
    ];
    const { st, got } = await createNormalized(synthetic);
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as StoredSnapshot;
    assertStoredInstall(st, got, fixture, synthetic);

    const noAssets = structuredClone(loadTemplate());
    delete noAssets.assets;
    const { st: noAssetsSt, got: noAssetsGot } =
      await createNormalized(noAssets);
    assertStoredInstall(noAssetsSt, noAssetsGot, fixture, noAssets);
    expect(noAssetsGot.metadata.assets).toEqual({ config: {} });
  });

  it("fails loudly if OWNER leaks or a cloud-owned field drifts, and never writes invalid fixture (#633)", async () => {
    const { st, got } = await createNormalized();
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as StoredSnapshot;
    const tmpDir = mkdtempSync(join(tmpdir(), "oa-hdv-fixture-"));
    const tmpFixture = join(tmpDir, "stored-install.json");
    writeFileSync(tmpFixture, "ORIGINAL\n");
    try {
      expect(() =>
        maybeUpdateFixture(
          tmpFixture,
          { metadata: `${st.metadata}${OWNER}`, vars: st.vars },
          got,
          true,
        ),
      ).toThrow();
      expect(readFileSync(tmpFixture, "utf8")).toBe("ORIGINAL\n");

      const withOwnerBinding = structuredClone(got);
      withOwnerBinding.metadata.bindings.push({
        name: "OWNER_EMAIL",
        text: "redacted",
        type: "plain_text",
      });
      expect(() =>
        maybeUpdateFixture(tmpFixture, st, withOwnerBinding, true),
      ).toThrow();
      expect(readFileSync(tmpFixture, "utf8")).toBe("ORIGINAL\n");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    const drifted = structuredClone(got);
    const hosted = drifted.metadata.bindings.find((b) => b.name === "HOSTED");
    if (hosted) hosted.text = "0";
    expect(() =>
      assertStoredInstall(st, drifted, fixture, loadTemplate()),
    ).toThrow();
  });
});

describe("Turnstile test keys (red-line installs only)", () => {
  const RL_VARS = { ...HOOK_VARS, ...CODES };
  const siteKeyOf = (meta: { bindings: { name: string; text?: string }[] }) =>
    meta.bindings.find((b) => b.name === "TURNSTILE_SITE_KEY")?.text;

  it("are Cloudflare's always-pass pair", () => {
    expect(TURNSTILE_TEST_KEYS).toEqual({
      sitekey: "1x00000000000000000000AA",
      secret: "1x0000000000000000000000000000000AA",
    });
  });

  it("a test-hooks install with codes on gets the test pair, never the env widget", async () => {
    const s = setup();
    const from = s.fake.log.length;
    const inst = keep(
      await s.p.create(
        input("rl-a", { testHooks: true, bundle: "redline", vars: RL_VARS }),
      ),
    );
    const meta = metaOf(uploads(s.fake, from)[0]?.body as string);
    expect(siteKeyOf(meta)).toBe(TURNSTILE_TEST_KEYS.sitekey);
    expect(s.scriptOf(inst.id)?.secrets.get("TURNSTILE_SECRET")).toBe(
      TURNSTILE_TEST_KEYS.secret,
    );
    expect(JSON.stringify(s.fake.raw)).not.toContain(TS.secret);
    // No widget lookup: the test sitekey is not an account widget.
    expect(
      s.fake.log
        .slice(from)
        .some((l) => String(l.path).includes("/challenges/widgets/")),
    ).toBe(false);
  });

  it("an install without test hooks refuses a test key as the env's widget, before any write", async () => {
    for (const k of [
      TURNSTILE_TEST_KEYS,
      { sitekey: "2x00000000000000000000AB", secret: TS.secret },
      { sitekey: TS.sitekey, secret: "3x0000000000000000000000000000000AA" },
    ]) {
      const s = setup();
      const p = s.mk({ turnstile: k });
      const n = s.fake.writes().length;
      const e = await fails(p.create(input("acme", { vars: CODES })));
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e.message).toMatch(/test Turnstile key/);
      expect(s.fake.writes().length).toBe(n);
    }
  });

  it("prod refuses a test key as its widget", async () => {
    const s = setup({ env: "prod" });
    const p = s.mk({ turnstile: TURNSTILE_TEST_KEYS });
    const e = await fails(p.create(input("acme", { vars: CODES })));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/test Turnstile key/);
  });

  it("updateVars on a test-hooks install re-sends the test secret even when one is set, and renders the test sitekey", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(
        input("rl-a", { testHooks: true, bundle: "redline", vars: HOOK_VARS }),
      ),
    );
    // As on staging today: the env's real secret is already on the install.
    s.scriptOf(inst.id)?.secrets.set("TURNSTILE_SECRET", TS.secret);
    const from = s.fake.log.length;
    keep(await s.p.updateVars(inst.id, RL_VARS));
    const meta = metaOf(uploads(s.fake, from)[0]?.body as string);
    expect(siteKeyOf(meta)).toBe(TURNSTILE_TEST_KEYS.sitekey);
    expect(s.scriptOf(inst.id)?.secrets.get("TURNSTILE_SECRET")).toBe(
      TURNSTILE_TEST_KEYS.secret,
    );
  });

  it("rotation never touches a test-hooks install", async () => {
    const s = setup();
    const rl = keep(
      await s.p.create(
        input("rl-a", { testHooks: true, bundle: "redline", vars: RL_VARS }),
      ),
    );
    const a = keep(await s.p.create(input("alpha", { vars: CODES })));
    const p = s.mk({ turnstile: { sitekey: TS.sitekey, secret: TS_NEXT } });
    const out = keep(await p.rotateTurnstileSecret("staging"));
    const byId = Object.fromEntries(out.map((x) => [x.id, x]));
    expect(byId[rl.id]).toMatchObject({ ok: true, rotated: false });
    expect(byId[a.id]).toMatchObject({ ok: true, rotated: true });
    expect(s.scriptOf(rl.id)?.secrets.get("TURNSTILE_SECRET")).toBe(
      TURNSTILE_TEST_KEYS.secret,
    );
  });
});

describe("reissueOwnerToken", () => {
  const patPath = (s: ReturnType<typeof setup>, appHost: string) =>
    join(s.patDir, `${appHost}-pat-token`);

  it("mints a fresh provision PAT under the lease, writes it 0600, and retires the earlier provision ones only", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const idb = s.installDb(inst.id);
    // A token the owner made by hand stays; the revoked provision one is the old state.
    idb
      .prepare(
        "INSERT INTO tokens (id, user_id, label, token_hash, created_at) SELECT 'tmine', id, 'my laptop', 'h', 1 FROM users WHERE role = 'owner'",
      )
      .run();
    idb
      .prepare("UPDATE tokens SET revoked_at = 1 WHERE label = 'provision'")
      .run();
    rmSync(patPath(s, inst.appHost));
    const r = keep(await s.p.reissueOwnerToken(inst.id, inst.id));
    expect(r).toEqual({ id: inst.id, patFile: patPath(s, inst.appHost) });
    expect(statSync(r.patFile).mode & 0o777).toBe(0o600);
    const live = idb
      .prepare(
        "SELECT label FROM tokens WHERE revoked_at IS NULL ORDER BY label",
      )
      .all() as { label: string }[];
    expect(live.map((t) => t.label)).toEqual(["my laptop", "provision"]);
    expect(s.audit(inst.id)).toContain("owner_token.reissue");
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
    // The install is upgradable again (the pre-flight uses the new token).
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    const pat = readFileSync(r.patFile, "utf8").trim();
    expect(JSON.stringify(s.p.notes)).not.toContain(pat);
    expect(
      JSON.stringify(s.db().prepare("SELECT * FROM hosted_audit").all()),
    ).not.toContain(pat);
  });

  it("a second reissue retires the first", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.reissueOwnerToken(inst.id, inst.id));
    keep(await s.p.reissueOwnerToken(inst.id, inst.id));
    const n = s
      .installDb(inst.id)
      .prepare(
        "SELECT count(*) AS n FROM tokens WHERE label = 'provision' AND revoked_at IS NULL",
      )
      .get() as { n: number };
    expect(n.n).toBe(1);
  });

  it("refuses a wrong confirm or an install that is not active with no write, and a held lease with no token minted", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const w = s.fake.writes().length;
    expect(
      (await fails(s.p.reissueOwnerToken(inst.id, "ibbbbbbbbbbb"))).message,
    ).toMatch(/confirm/);
    s.db()
      .prepare("UPDATE installs SET state = 'upgrading' WHERE id = ?")
      .run(inst.id);
    expect(await fails(s.p.reissueOwnerToken(inst.id, inst.id))).toBeInstanceOf(
      ProvisionRefused,
    );
    expect(s.fake.writes().length).toBe(w);
    s.db()
      .prepare(
        "UPDATE installs SET state = 'active', lease = 'x', lease_until = ? WHERE id = ?",
      )
      .run(Date.now() + 1e12, inst.id);
    const tokens = () =>
      s.installDb(inst.id).prepare("SELECT id, revoked_at FROM tokens").all();
    const before = tokens();
    // Busy is the claim's compare-and-swap losing: it changes nothing.
    expect(
      (await fails(s.p.reissueOwnerToken(inst.id, inst.id))).message,
    ).toMatch(/busy/);
    expect(tokens()).toEqual(before);
    expect(s.row(inst.id).lease).toBe("x");
  });
});

describe("OPS-B: the CI owner token (ciOwnerToken)", () => {
  const CI = { ciOwnerToken: { label: "ci-42" } };
  const tokens = (s: S, id: string) =>
    s
      .installDb(id)
      .prepare("SELECT id, label, revoked_at FROM tokens ORDER BY created_at")
      .all() as { id: string; label: string; revoked_at: number | null }[];
  const ciTokens = (s: S, id: string) =>
    tokens(s, id).filter((t) => t.label === "ci-42");
  const patFiles = (s: S) =>
    readdirSync(s.patDir).filter((f) => f.endsWith("-pat-token"));
  /** Raw request index of the first body matching `re`, from `from`. */
  const at = (s: S, re: RegExp, from = 0) =>
    s.fake.raw.findIndex((r, i) => i >= from && re.test(r.body));
  const MINT = /INSERT INTO tokens/;
  const REVOKE = /UPDATE tokens SET revoked_at = \?1 WHERE id = \?2/;
  const CLAIM = /UPDATE installs SET state = \?1, lease = \?2/;
  const FINISH = /lease = NULL, lease_until = NULL/;
  /** Mint after the claim, revoke before the lease is dropped. */
  const underLease = (s: S, from: number) => {
    const claim = at(s, CLAIM, from);
    const mint = at(s, MINT, from);
    const revoke = at(s, REVOKE, from);
    const finish = at(s, FINISH, from);
    expect(claim).toBeGreaterThanOrEqual(0);
    expect(mint).toBeGreaterThan(claim);
    expect(revoke).toBeGreaterThan(mint);
    expect(finish).toBeGreaterThan(revoke);
  };
  /** MCP never answers: the process "crashes" between mint and revoke. */
  const hangMcp =
    (s: S): typeof fetch =>
    (u, init) =>
      String(u).endsWith("/mcp")
        ? new Promise<Response>(() => {})
        : s.fake.fetch(u, init);

  it("create: the selftest runs on a ci-<run> PAT minted under the lease and revoked before it is released; no PAT file, no provision token", async () => {
    const s = setup();
    const from = s.fake.raw.length;
    const inst = keep(await s.mk(CI).create(input()));
    expect(inst.patFile).toBeUndefined();
    expect(patFiles(s)).toEqual([]);
    const ts = tokens(s, inst.id);
    expect(ts.map((t) => t.label)).toEqual(["ci-42"]);
    expect(ts[0]?.revoked_at).not.toBeNull();
    // The selftest published the welcome artifact with it.
    expect(s.fake.artifacts.size).toBe(1);
    underLease(s, from);
    expect(s.audit(inst.id)).toEqual(
      expect.arrayContaining([
        "ci_token.mint",
        "ci_token.revoke",
        "create.active",
      ]),
    );
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("upgrade, rollback and updateVars: no PAT file is read; each mints its own ci token under the lease and revokes it", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    // The laptop PAT file is gone: CI never has one.
    rmSync(join(s.patDir, `${inst.appHost}-pat-token`));
    let from = s.fake.raw.length;
    expect(keep(await s.mk(CI).upgrade(inst.id, "0.24.0"))).toMatchObject({
      ok: true,
    });
    underLease(s, from);
    from = s.fake.raw.length;
    const back = keep(await s.mk(CI).rollback(inst.id));
    expect(back).toMatchObject({ ok: true, rolledBack: true });
    // The selftest ran (not skipped as with a refused PAT).
    expect(back.note).toBeUndefined();
    underLease(s, from);
    from = s.fake.raw.length;
    expect(
      keep(await s.mk(CI).updateVars(inst.id, { FEATURES: "beta" })),
    ).toMatchObject({ ok: true });
    underLease(s, from);
    const ci = ciTokens(s, inst.id);
    expect(ci).toHaveLength(3);
    expect(ci.every((t) => t.revoked_at !== null)).toBe(true);
    // The owner's provision token from the laptop create is untouched.
    expect(
      tokens(s, inst.id).filter(
        (t) => t.label === "provision" && t.revoked_at === null,
      ),
    ).toHaveLength(1);
    // Without the flag, the same upgrade still needs the PAT file.
    expect((await fails(s.p.upgrade(inst.id, "0.24.0"))).message).toMatch(
      /owner token file .* is missing/,
    );
  });

  it("an upgrade failing health never mints a ci token", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    unhealthyAt(s, "0.24.0");
    const r = keep(await s.mk(CI).upgrade(inst.id, "0.24.0"));
    expect(r).toMatchObject({ ok: false, rolledBack: false, forwardFix: true });
    expect(ciTokens(s, inst.id)).toHaveLength(0);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("an upload refusal never mints a ci token", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const from = s.fake.raw.length;
    s.fake.inject((m, p) => m === "PUT" && /\/scripts\/oa-s-[^/]+$/.test(p));
    await fails(s.mk(CI).upgrade(inst.id, "0.24.0"));
    expect(at(s, MINT, from)).toBe(-1);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("a failed MCP check revokes its ci token before the lease is dropped", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const from = s.fake.raw.length;
    const fetch: typeof globalThis.fetch = async (u, init) =>
      String(u).endsWith("/mcp")
        ? new Response(null, { status: 503 })
        : s.fake.fetch(u, init);
    expect(
      keep(await s.mk({ ...CI, fetch }).upgrade(inst.id, "0.24.0")).ok,
    ).toBe(false);
    const ci = ciTokens(s, inst.id);
    expect(ci).toHaveLength(1);
    expect(ci[0]?.revoked_at).not.toBeNull();
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
    underLease(s, from);
  });

  const withFailedRevoke = (s: S, fail = () => true) => {
    const flaky: typeof fetch = async (u, init) => {
      if (REVOKE.test(String(init?.body)) && fail())
        return Response.json(
          { success: false, errors: [{ code: 7500, message: "boom" }] },
          { status: 400 },
        );
      return s.fake.fetch(u, init);
    };
    return s.mk({ ...CI, cf: s.cfWith(flaky) });
  };

  it("a concurrent selftest occupying the slot after preflight is neither duplicated nor revoked", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const db = s.installDb(inst.id);
    const rival = "wfp-selftest:123456789ABCDEFG";
    const race: typeof fetch = async (u, init) => {
      if (MINT.test(String(init?.body)))
        db.prepare(`INSERT INTO tokens (id, user_id, label, token_hash, created_at, scope)
           SELECT ?, id, 'ci-43', 'rival', 1, 'read' FROM users WHERE role = 'owner'`).run(
          rival,
        );
      return s.fake.fetch(u, init);
    };
    const p = s.mk({ ...CI, cf: s.cfWith(race) });
    expect(keep(await p.upgrade(inst.id, "0.24.0"))).toMatchObject({
      ok: false,
      forwardFix: true,
      reason: expect.stringContaining("could not mint"),
    });
    expect(ciTokens(s, inst.id)).toHaveLength(0);
    expect(tokens(s, inst.id)).toContainEqual({
      id: rival,
      label: "ci-43",
      revoked_at: null,
    });
  });

  it("a failed release-time revoke is retried by id at operation exit", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    let attempts = 0;
    const p = withFailedRevoke(s, () => ++attempts === 1);
    expect(keep(await p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
    expect(attempts).toBe(2);
    expect(ciTokens(s, inst.id)).toMatchObject([
      { revoked_at: expect.any(Number) },
    ]);
    expect(p.notes.join("\n")).not.toContain("was not revoked");
  });

  it("the next lease recovers a stranded selftest even with 50 active owner PATs", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const db = s.installDb(inst.id);
    // The provision PAT and 49 personal keys fill the quota. User-selected
    // labels and read scope alone must never qualify a key for cleanup.
    for (let i = 0; i < 49; i++)
      db.prepare(`INSERT INTO tokens (id, user_id, label, token_hash, created_at, scope)
        SELECT ?, id, 'ci-42', ?, 1, 'read' FROM users WHERE role = 'owner'`).run(
        `personal-${i}`,
        `hash-${i}`,
      );
    const live = () => tokens(s, inst.id).filter((t) => t.revoked_at === null);
    const before = live();
    expect(before).toHaveLength(50);
    const p = withFailedRevoke(s);
    expect(keep(await p.upgrade(inst.id, "0.24.0")).ok).toBe(true);
    expect(live()).toHaveLength(51);
    const next = s.mk({ ciOwnerToken: { label: "ci-43" } });
    expect(keep(await next.rollback(inst.id)).ok).toBe(true);
    expect(live()).toEqual(before);
    expect(
      db
        .prepare(
          "SELECT scope, revoked_at FROM tokens WHERE id GLOB 'wfp-selftest:*'",
        )
        .all(),
    ).toEqual(Array(2).fill({ scope: "read", revoked_at: expect.any(Number) }));
  });

  it("a revoke that fails is a note naming the sweep, never the token; the sweep then revokes and verifies it", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const p = withFailedRevoke(s);
    expect(keep(await p.upgrade(inst.id, "0.24.0"))).toMatchObject({
      ok: true,
    });
    expect(p.notes.join("\n")).toMatch(
      /CI owner token was not revoked .*ci-token-sweep revokes it/,
    );
    expect(
      ciTokens(s, inst.id).filter((t) => t.revoked_at === null),
    ).toHaveLength(1);
    expect(keep(await s.mk().ciTokenSweep(inst.id, "ci-42"))).toEqual({
      id: inst.id,
      label: "ci-42",
      revoked: 1,
      active: 0,
    });
    expect(ciTokens(s, inst.id).every((t) => t.revoked_at !== null)).toBe(true);
  });

  it("a crash between mint and revoke leaves the token live; ci-token-sweep revokes it, and a second sweep finds none", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    void s.mk({ ...CI, fetch: hangMcp(s) }).upgrade(inst.id, "0.24.0");
    // Wait until the upgrade is past the mint and stuck (the hang is at
    // the pre-upload MCP-free path's end: the health check or selftest).
    for (let i = 0; i < 5000 && s.row(inst.id).version !== "0.24.0"; i++)
      await new Promise((r) => setImmediate(r));
    expect(s.row(inst.id).version).toBe("0.24.0");
    const live = ciTokens(s, inst.id).filter((t) => t.revoked_at === null);
    expect(live).toHaveLength(1);
    // Another run's ci token and the owner's own tokens are left alone.
    s.installDb(inst.id)
      .prepare(
        "INSERT INTO tokens (id, user_id, label, token_hash, created_at) SELECT 'tother', id, 'ci-7', 'h7', 1 FROM users WHERE role = 'owner'",
      )
      .run();
    const r = keep(await s.mk().ciTokenSweep(inst.id, "ci-42"));
    expect(r).toEqual({ id: inst.id, label: "ci-42", revoked: 1, active: 0 });
    expect(
      ciTokens(s, inst.id).filter((t) => t.revoked_at === null),
    ).toHaveLength(0);
    const rest = tokens(s, inst.id).filter((t) => t.label !== "ci-42");
    expect(rest.every((t) => t.revoked_at === null)).toBe(true);
    expect(rest.map((t) => t.label).sort()).toEqual(["ci-7", "provision"]);
    expect(s.audit(inst.id)).toContain("ci_token.sweep");
    expect(keep(await s.mk().ciTokenSweep(inst.id, "ci-42")).revoked).toBe(0);
  });

  it("the sweep verifies by reading again: a revoke that silently did nothing fails the sweep", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    s.installDb(inst.id)
      .prepare(
        "INSERT INTO tokens (id, user_id, label, token_hash, created_at) SELECT 'tleft', id, 'ci-42', 'h42', 1 FROM users WHERE role = 'owner'",
      )
      .run();
    // The label UPDATE "succeeds" but changes nothing.
    const lossy: typeof fetch = async (u, init) => {
      const body = String(init?.body ?? "");
      if (/UPDATE tokens SET revoked_at = \?1 WHERE label = \?2/.test(body))
        return s.fake.fetch(u, {
          ...init,
          body: JSON.stringify({ sql: "SELECT 1", params: [] }),
        });
      return s.fake.fetch(u, init);
    };
    const e = await fails(
      s.mk({ cf: s.cfWith(lossy) }).ciTokenSweep(inst.id, "ci-42"),
    );
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(
      /1 owner token\(s\) labelled ci-42 are still active after the sweep/,
    );
  });

  it("the sweep refuses a malformed label or id, and a deleted install has nothing to sweep", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    for (const bad of ["ci-", "ci-0", "provision", "ci-42 OR 1=1", "ci-4x"])
      expect((await fails(s.p.ciTokenSweep(inst.id, bad))).message).toMatch(
        /ci-<run id>/,
      );
    expect(await fails(s.p.ciTokenSweep("not-an-id", "ci-42"))).toBeInstanceOf(
      ProvisionRefused,
    );
    keep(await s.p.delete(inst.id, inst.id, { skipDirectoryRevoke: "test" }));
    expect(keep(await s.p.ciTokenSweep(inst.id, "ci-42"))).toEqual({
      id: inst.id,
      label: "ci-42",
      revoked: 0,
      active: 0,
    });
  });

  it("a malformed ciOwnerToken label is refused before any call", async () => {
    const s = setup();
    for (const label of ["ci-", "provision", "ci-1;DROP", ""]) {
      const n = s.fake.log.length;
      const e = await fails(s.mk({ ciOwnerToken: { label } }).create(input()));
      expect(e.message).toMatch(/ci-<run id>/);
      expect(s.fake.log.length).toBe(n);
    }
  });

  // SS3: the hosted provisioner's label (ss-<signup ULID>) and no patDir.
  const SS_A = "ss-01JBQ4ZKXW5V9R3M2N8P6T7Y0A";
  const SS_B = "ss-01JBQ4ZKXW5V9R3M2N8P6T7Y0B";
  /** The options with no patDir at all (the provisioner Worker has no disk). */
  const noPatDir = (s: S, over: Partial<WfpOptions> = {}) => {
    const o = s.opts(over);
    delete (o as { patDir?: string }).patDir;
    const p = new WfpProvisioner(o);
    PROVS.push(p);
    return p;
  };

  it("no patDir with ciOwnerToken: create succeeds and nothing is written under any directory", async () => {
    const s = setup();
    const before = readdirSync(s.patDir);
    FSW.WRITES.length = 0;
    const inst = keep(
      await noPatDir(s, { ciOwnerToken: { label: SS_A } }).create(input()),
    );
    expect(inst.patFile).toBeUndefined();
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
    // A delete with no patDir has no file to remove.
    expect(
      keep(
        await noPatDir(s).delete(inst.id, inst.id, {
          skipDirectoryRevoke: "test",
        }),
      ),
    ).toMatchObject({ ok: true, state: "deleted" });
    // No node:fs write at all (no mkdir, open, write or rm), anywhere.
    expect(FSW.WRITES).toEqual([]);
    expect(readdirSync(s.patDir)).toEqual(before);
  });

  it("the file hook sees a laptop create's PAT write (the hook is live)", async () => {
    const s = setup();
    FSW.WRITES.length = 0;
    const inst = keep(await s.p.create(input()));
    expect(FSW.WRITES).toContain(
      `openSync ${join(s.patDir, `${inst.appHost}-pat-token`)}`,
    );
  });

  it("reissueOwnerToken with no patDir is refused before any write", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    const rows = tokens(s, inst.id);
    const n = s.fake.log.length;
    const e = await fails(noPatDir(s).reissueOwnerToken(inst.id, inst.id));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/patDir is required/);
    expect(s.fake.log.length).toBe(n);
    expect(tokens(s, inst.id)).toEqual(rows);
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
  });

  it("upgrade, rollback and updateVars of a test-hook install with ciOwnerToken need no patDir and write no file", async () => {
    const s = setup();
    const inst = keep(
      await s.p.create(
        input("redqa", { testHooks: true, bundle: "redline", vars: HOOK_VARS }),
      ),
    );
    FSW.WRITES.length = 0;
    const ci = { ciOwnerToken: { label: SS_A } };
    expect(
      keep(await noPatDir(s, ci).upgrade(inst.id, "0.24.0")),
    ).toMatchObject({ ok: true });
    expect(keep(await noPatDir(s, ci).rollback(inst.id))).toMatchObject({
      ok: true,
      rolledBack: true,
    });
    expect(
      keep(
        await noPatDir(s, ci).updateVars(inst.id, {
          ...HOOK_VARS,
          FEATURES: "beta",
        }),
      ),
    ).toMatchObject({ ok: true });
    expect(FSW.WRITES).toEqual([]);
  });

  it("no patDir and no ciOwnerToken is refused before any call", async () => {
    const s = setup();
    const n = s.fake.log.length;
    const e = await fails(noPatDir(s).create(input()));
    expect(e).toBeInstanceOf(ProvisionRefused);
    expect(e.message).toMatch(/patDir is required/);
    expect(s.fake.log.length).toBe(n);
  });

  it("a ciOwnerToken redline create with no patDir succeeds and writes no file", async () => {
    const s = setup();
    const before = readdirSync(s.patDir);
    FSW.WRITES.length = 0;
    const inst = keep(
      await noPatDir(s, { ciOwnerToken: { label: SS_A } }).create(
        input("redqa", { testHooks: true, bundle: "redline", vars: HOOK_VARS }),
      ),
    );
    expect(inst.patFile).toBeUndefined();
    expect(s.row(inst.id)).toMatchObject({ state: "active", lease: null });
    expect(FSW.WRITES).toEqual([]);
    expect(readdirSync(s.patDir)).toEqual(before);
  });

  it("ss-<ULID> labels mint and sweep; other labels are refused", async () => {
    const s = setup();
    const inst = keep(
      await s.mk({ ciOwnerToken: { label: SS_A } }).create(input()),
    );
    const ss = tokens(s, inst.id).filter((t) => t.label === SS_A);
    expect(ss).toHaveLength(1);
    expect(ss[0]?.revoked_at).not.toBeNull();
    s.installDb(inst.id)
      .prepare(
        `INSERT INTO tokens (id, user_id, label, token_hash, created_at) SELECT 'tss', id, '${SS_A}', 'hss', 1 FROM users WHERE role = 'owner'`,
      )
      .run();
    expect(keep(await s.p.ciTokenSweep(inst.id, SS_A))).toEqual({
      id: inst.id,
      label: SS_A,
      revoked: 1,
      active: 0,
    });
    for (const bad of [
      "ss-short",
      `ss-${"a".repeat(26)}`,
      "ci-abc",
      `ss-${"0".repeat(25)}I`,
      `${SS_A}0`,
    ]) {
      const n = s.fake.log.length;
      const e = await fails(
        s.mk({ ciOwnerToken: { label: bad } }).create(input("other")),
      );
      expect(e.message, bad).toMatch(/ci-<run id> or ss-<ULID>/);
      expect(s.fake.log.length).toBe(n);
      expect(
        (await fails(s.p.ciTokenSweep(inst.id, bad))).message,
        bad,
      ).toMatch(/ci-<run id> or ss-<ULID>/);
    }
  });

  it("a sweep revokes only its own exact label", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    for (const [id, label] of [
      ["t1", "ci-123"],
      ["t2", "ci-1234"],
      ["t3", SS_A],
      ["t4", SS_B],
    ])
      s.installDb(inst.id)
        .prepare(
          `INSERT INTO tokens (id, user_id, label, token_hash, created_at) SELECT '${id}', id, '${label}', 'h${id}', 1 FROM users WHERE role = 'owner'`,
        )
        .run();
    const live = () =>
      tokens(s, inst.id)
        .filter((t) => t.revoked_at === null)
        .map((t) => t.label)
        .sort();
    expect(keep(await s.p.ciTokenSweep(inst.id, "ci-123")).revoked).toBe(1);
    expect(live()).toEqual(["ci-1234", "provision", SS_A, SS_B].sort());
    expect(keep(await s.p.ciTokenSweep(inst.id, SS_A)).revoked).toBe(1);
    expect(live()).toEqual(["ci-1234", "provision", SS_B].sort());
  });
});

// C3's surface, W2's bodies: argument checks first, before any call.
describe("pause, unpause and the W2 options (5.4, 5.5)", () => {
  const ID = "iabcdefghjkm";

  it("pause refuses a bad id or a mode other than paused or closed", async () => {
    const s = setup();
    const n = s.fake.log.length;
    const kind = { kind: "suspend" } as const;
    expect((await fails(s.p.pause("nope", "paused", kind))).message).toMatch(
      /not an install id/,
    );
    for (const mode of ["serving", "unmapped", ""])
      expect(
        (await fails(s.p.pause(ID, mode as "paused", kind))).message,
      ).toMatch(/mode must be paused or closed/);
    expect(
      (await fails(s.p.unpause("nope", { kind: "resume" }))).message,
    ).toMatch(/not an install id/);
    for (const bad of [undefined, {}, { kind: "nope" }]) {
      expect(
        (await fails(s.p.pause(ID, "paused", bad as never))).message,
      ).toMatch(/unknown job kind/);
      expect((await fails(s.p.unpause(ID, bad as never))).message).toMatch(
        /unknown job kind/,
      );
    }
    expect(s.fake.log.length).toBe(n);
  });

  it("onStep must be a function and registryDisabled a boolean, checked before any call", async () => {
    const s = setup();
    const n = s.fake.log.length;
    for (const over of [
      { onStep: "upload" },
      { onStep: 1 },
      { registryDisabled: "yes" },
      { registryDisabled: 1 },
    ]) {
      const e = await fails(
        s.mk(over as unknown as Partial<WfpOptions>).create(input()),
      );
      expect(e.message).toMatch(/onStep|registryDisabled/);
    }
    expect(s.fake.log.length).toBe(n);
  });

  it("a create with registryDisabled: false still succeeds", async () => {
    const s = setup();
    expect(
      keep(await s.mk({ registryDisabled: false }).create(input())),
    ).toMatchObject({ slug: "finqore" });
  });
});

// ---------- W2: create order and lifecycle (design v7 5.2 to 5.5, 5.7) ----------

describe("W2 directFetch (5.2 f)", () => {
  it("reaches the install's script for its own app host and throws for anything else", async () => {
    const seen: { name: string; url: string }[] = [];
    const f = directFetch(
      {
        get: (name) => ({
          fetch: async (req) => {
            seen.push({ name, url: req.url });
            return new Response("ok");
          },
        }),
      },
      {
        appHost: "finqore.open-artifacts-staging.app",
        script: "oa-s-iw2createaaa",
      },
    );
    expect(
      await (
        await f("https://finqore.open-artifacts-staging.app/healthz")
      ).text(),
    ).toBe("ok");
    expect(seen).toEqual([
      {
        name: "oa-s-iw2createaaa",
        url: "https://finqore.open-artifacts-staging.app/healthz",
      },
    ]);
    for (const bad of [
      "https://other.open-artifacts-staging.app/healthz",
      "http://finqore.open-artifacts-staging.app/healthz",
      "https://finqore.open-artifacts-staging.app:8443/healthz",
      "https://api.cloudflare.com/client/v4/user",
    ])
      await expect(f(bad)).rejects.toThrow(/reaches finqore/);
    expect(seen).toHaveLength(1);
  });

  it("refuses a missing binding, a bad host or a script that is not an install's", () => {
    const d = { get: () => ({ fetch: async () => new Response() }) };
    const app = "finqore.open-artifacts-staging.app";
    expect(() =>
      directFetch(undefined as never, {
        appHost: app,
        script: "oa-s-iw2createaaa",
      }),
    ).toThrow(/binding/);
    expect(() =>
      directFetch(d, { appHost: "x", script: "oa-s-iw2createaaa" }),
    ).toThrow(/app host/);
    expect(() =>
      directFetch(d, { appHost: app, script: "oa-provisioner" }),
    ).toThrow(/script/);
  });
});

describe("W2 directFetch on upgrade and rollback (5.2 f, 5.4)", () => {
  it("a directFetch for another install's script is refused before any write or fetch", async () => {
    const s = setup();
    const inst = keep(await s.p.create(input()));
    keep(await s.p.upgrade(inst.id, "0.24.0"));
    const other = directOf(s, "iw2otheraaaa");
    for (const run of [
      () => s.mk({ fetch: other }).upgrade(inst.id, "0.25.0"),
      () => s.mk({ fetch: other }).rollback(inst.id),
    ]) {
      const w = s.fake.writes().length;
      const e = await fails(run());
      expect(provisionErrorCode(e)).toBe("invalid_state");
      expect(e.message).toMatch(/directFetch/);
      expect(s.fake.writes().length).toBe(w);
    }
  });
});

describe("W2 create order (5.2)", () => {
  it("with directFetch: health and the selftest reach the script before HOSTS; sign-in is disabled until enable_signin", async () => {
    const s = setup();
    const seen: WfpStep[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: per-step snapshots
    const at: Record<string, any> = {};
    const p = s.mk({
      fetch: directOf(s),
      requireInstallId: true,
      onStep: (st) => {
        seen.push(st);
        at[st] = {
          hosts: hostsOfInstall(s),
          signin: signinOf(s, W2_ID),
          dir: dirOf(s, W2_ID),
          dispatched: s.fake.dispatched.map((d) => d.path),
        };
      },
    });
    const inst = keep(await p.create(input("finqore", { installId: W2_ID })));
    expect(inst.id).toBe(W2_ID);
    expect(seen).toEqual([...WFP_STEPS]);
    // Before route: unrouted, sign-in off, the directory copy on, and the
    // health check and selftest already answered through the dispatcher.
    expect(at.route.hosts).toEqual([undefined, undefined]);
    expect(at.route.signin.disabled).toBe(true);
    expect(at.route.dir.disabled).toBeUndefined();
    expect(at.route.dispatched).toContain("/healthz");
    expect(at.route.dispatched).toContain("/mcp");
    expect(at.verify_clean.dispatched).toEqual([]);
    expect(at.enable_signin.hosts).toEqual([W2_ID, W2_ID]);
    expect(at.enable_signin.signin.disabled).toBe(true);
    expect(at.active.signin.disabled).toBeUndefined();
    expect(at.active.signin).toEqual(at.active.dir);
    expect(s.row(W2_ID)).toMatchObject({ state: "active", lease: null });
  });

  it("with the public route (the CLI): verify_clean, then HOSTS, then health", async () => {
    const s = setup();
    const seen: WfpStep[] = [];
    await s.mk({ onStep: (st) => void seen.push(st) }).create(input());
    expect(seen).toEqual([
      "upload",
      "verify_clean",
      "route",
      "health",
      "enable_signin",
      "active",
    ]);
  });

  it("a throwing onStep fails the create, unrouted, lease released", async () => {
    const s = setup();
    const e = await fails(
      s
        .mk({
          onStep: (st) => {
            if (st === "verify_clean") throw new Error("step store down");
          },
        })
        .create(input()),
    );
    expect(e.message).toMatch(/step store down/);
    const [r] = s.db().prepare("SELECT state, lease FROM installs").all();
    expect(r).toEqual({ state: "creating", lease: null });
    expect(s.fake.kvValues(s.hostsId).size).toBe(0);
  });

  it("a directFetch for another install, or with no fixed installId, is refused before any write", async () => {
    const s = setup();
    const w = s.fake.writes().length;
    for (const [fetch, i] of [
      [directOf(s, "iw2otheraaaa"), input("finqore", { installId: W2_ID })],
      [directOf(s, W2_ID, "other"), input("finqore", { installId: W2_ID })],
      [directOf(s), input("finqore")],
    ] as const) {
      const e = await fails(s.mk({ fetch }).create(i));
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(provisionErrorCode(e)).toBe("invalid_state");
      expect(e.message).toMatch(/directFetch/);
    }
    expect(s.fake.writes().length).toBe(w);
  });

  it("with directFetch, /healthz must report this install's testHooks", async () => {
    const s = setup();
    s.fake.health = (sc) => ({
      ok: true,
      plan: "paid",
      version: "0.23.0",
      installId: sc.name.slice(ENV_PREFIX[s.env].length),
      testHooks: true,
    });
    const e = await fails(
      s
        .mk({ fetch: directOf(s) })
        .create(input("finqore", { installId: W2_ID })),
    );
    expect(e.message).toMatch(/testHooks is not false/);
    expect(s.fake.kvValues(s.hostsId).size).toBe(0);
  });

  describe("verify_clean refuses prod_dirty: terminal, never routed, sign-in off", () => {
    const add =
      (b: { name: string; type: string; [k: string]: unknown }) =>
      (_s: unknown, bs: { name: string; type: string }[]) => [...bs, b];
    it.each([
      [
        "a service binding",
        add({ name: "PEER", type: "service", service: "x" }),
        /PEER is a service binding/,
      ],
      [
        "a secrets_store_secret binding",
        add({ name: "STORE", type: "secrets_store_secret" }),
        /secrets_store_secret/,
      ],
      [
        "a dispatch_namespace binding",
        add({ name: "NS", type: "dispatch_namespace" }),
        /dispatch_namespace/,
      ],
      [
        "a binding the render never sent",
        add({ name: "EXTRA", type: "plain_text", text: "x" }),
        /EXTRA \(plain_text\) is not in the render/,
      ],
      [
        "TEST_HOOKS on a non-test install",
        add({ name: "TEST_HOOKS", type: "plain_text", text: "1" }),
        /TEST_HOOKS is set on a non-test install/,
      ],
      [
        "a plain_text value changed",
        (_s: unknown, bs: { name: string; type: string; text?: string }[]) =>
          bs.map((b) => (b.name === "PLAN" ? { ...b, text: "free" } : b)),
        /PLAN \(plain_text\) has another value/,
      ],
      [
        "a binding missing",
        (_s: unknown, bs: { name: string; type: string }[]) =>
          bs.filter((b) => b.name !== "PLAN"),
        /PLAN \(plain_text\) is missing/,
      ],
    ] as const)("%s", async (_n, edit, why) => {
      const s = setup();
      s.fake.settingsEdit = edit as never;
      const e = await fails(s.p.create(input()));
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(e).not.toBeInstanceOf(ProvisionRetry);
      expect(provisionErrorCode(e)).toBe("prod_dirty");
      expect(e.message).toMatch(why);
      const [r] = s
        .db()
        .prepare("SELECT id, state, lease FROM installs")
        .all() as {
        id: string;
        state: string;
        lease: string | null;
      }[];
      expect(r).toMatchObject({ state: "creating", lease: null });
      expect(s.fake.kvValues(s.hostsId).size).toBe(0);
      expect(signinOf(s, r?.id as string).disabled).toBe(true);
      expect(s.audit(r?.id as string)).toContain("verify_clean.refused");
    });

    it.each([
      [
        "an extra secret",
        (sc: { secrets: Map<string, string> }) =>
          sc.secrets.set("EXTRA_KEY", "x"),
        /secret EXTRA_KEY is not expected/,
      ],
      [
        "a missing secret",
        (sc: { secrets: Map<string, string> }) =>
          sc.secrets.delete("SESSION_SECRET"),
        /secret SESSION_SECRET is missing/,
      ],
    ])("%s", async (_n, edit, why) => {
      const s = setup();
      const p = s.mk({
        onStep: (st) => {
          if (st !== "verify_clean") return;
          const sc = [...s.fake.scripts.values()][0];
          if (sc) edit(sc);
        },
      });
      const e = await fails(p.create(input()));
      expect(provisionErrorCode(e)).toBe("prod_dirty");
      expect(e.message).toMatch(why);
      expect(s.fake.kvValues(s.hostsId).size).toBe(0);
    });

    // #1060: the audit row says why, with binding and secret names only.
    const refusedDetail = (s: ReturnType<typeof setup>) => {
      const rows = s
        .db()
        .prepare(
          "SELECT detail FROM hosted_audit WHERE action = 'verify_clean.refused'",
        )
        .all() as { detail: string }[];
      expect(rows).toHaveLength(1);
      return rows[0]?.detail as string;
    };

    it("verify_clean.refused audits the reason, never a binding value", async () => {
      const s = setup();
      const value = "plain-value-must-not-leak-7f3a";
      s.fake.settingsEdit = ((
        _s: unknown,
        bs: { name: string; type: string; text?: string }[],
      ) =>
        bs.map((b) =>
          b.name === "PLAN" ? { ...b, text: value } : b,
        )) as never;
      const e = await fails(s.p.create(input()));
      expect(provisionErrorCode(e)).toBe("prod_dirty");
      const d = refusedDetail(s);
      expect(JSON.parse(d)).toEqual({
        reason: "binding PLAN (plain_text) has another value than the render",
      });
      expect(d).not.toContain(value);
    });

    it("verify_clean.refused audits the reason, never a secret value", async () => {
      const s = setup();
      const value = "secret-value-must-not-leak-9c1e";
      const p = s.mk({
        onStep: (st) => {
          if (st !== "verify_clean") return;
          [...s.fake.scripts.values()][0]?.secrets.set("EXTRA_KEY", value);
        },
      });
      const e = await fails(p.create(input()));
      expect(provisionErrorCode(e)).toBe("prod_dirty");
      const d = refusedDetail(s);
      expect(JSON.parse(d)).toEqual({
        reason: "secret EXTRA_KEY is not expected",
      });
      expect(d).not.toContain(value);
    });

    it("verify_clean.refused caps the audited reason", async () => {
      const s = setup();
      const long = `B${"X".repeat(VERIFY_CLEAN_REASON_MAX)}`;
      s.fake.settingsEdit = add({
        name: long,
        type: "plain_text",
        text: "x",
      }) as never;
      await fails(s.p.create(input()));
      const r = JSON.parse(refusedDetail(s)) as { reason: string };
      expect(r.reason).toHaveLength(VERIFY_CLEAN_REASON_MAX);
      expect(r.reason.startsWith(`binding ${long.slice(0, 20)}`)).toBe(true);
    });

    it("a resumed attempt compares with the stored render of the version", async () => {
      const s = setup();
      // Unhealthy once (CLI order: verify, route, health): the rerun skips the upload.
      s.fake.health = () => ({ ok: false });
      await fails(s.p.create(input()));
      s.fake.health = undefined;
      const uploadsBefore = uploads(s.fake).length;
      s.fake.settingsEdit = add({ name: "PEER", type: "service" }) as never;
      const e = await fails(s.mk().create(input()));
      expect(uploads(s.fake)).toHaveLength(uploadsBefore);
      expect(provisionErrorCode(e)).toBe("prod_dirty");
      s.fake.settingsEdit = undefined;
      expect(keep(await s.mk().create(input()))).toMatchObject({
        slug: "finqore",
      });
    });
  });

  describe("route (5.2 g) and parseHostsValue at create", () => {
    it("a value that does not parse is slug_taken before any write, with no row yet", async () => {
      for (const v of ["garbage", "i000000admin", "paused:i00000signup"]) {
        const s = setup();
        s.fake.kvValues(s.hostsId).set(appOf(s), v);
        const e = await fails(s.p.create(input()));
        expect(provisionErrorCode(e), v).toBe("slug_taken");
        expect(s.fake.writes(), v).toEqual([]);
      }
    });

    it("a host held by another id in any mode is slug_taken before any write", async () => {
      for (const v of [
        "iw2otheraaaa",
        "paused:iw2otheraaaa",
        "closed:iw2otheraaaa",
      ]) {
        const s = setup();
        s.fake.kvValues(s.hostsId).set(appOf(s), v);
        const e = await fails(s.p.create(input()));
        expect(provisionErrorCode(e), v).toBe("slug_taken");
        expect(s.fake.writes(), v).toEqual([]);
      }
    });

    it("this install's own paused: value is its own: a resume passes and route leaves it", async () => {
      const s = setup();
      s.fake.health = () => ({ ok: false });
      await fails(s.p.create(input()));
      s.fake.health = undefined;
      const [r] = s.db().prepare("SELECT id FROM installs").all() as {
        id: string;
      }[];
      const id = r?.id as string;
      s.fake.kvValues(s.hostsId).set(appOf(s), `paused:${id}`);
      const inst = await s
        .mk({
          fetch: directFetch(s.fake.dispatcher(s.target.ns), {
            appHost: appOf(s),
            script: scriptName(s, id),
          }),
        })
        .create(input("finqore", { installId: id }));
      expect(inst.id).toBe(id);
      expect(hostsOfInstall(s)).toEqual([`paused:${id}`, id]);
    });
  });

  describe("#882 replay (5.7)", () => {
    it("a replay after the release is pulled returns the finished install, reading no release", async () => {
      const s = setup();
      const inst = keep(
        await s.mk().create(input("finqore", { installId: W2_ID })),
      );
      const records = s.rel.st.records.length;
      const writes = s.fake.writes().length;
      s.rel.reader.record = async () => null as never;
      s.rel.reader.assetBytes = async () => {
        throw new Error("no asset read on a replay");
      };
      const again = keep(
        await s.mk().create(input("finqore", { installId: W2_ID })),
      );
      expect(again).toEqual({
        id: inst.id,
        slug: inst.slug,
        appHost: inst.appHost,
        contentHost: inst.contentHost,
        version: inst.version,
      });
      expect(s.rel.st.records.length).toBe(records);
      expect(s.fake.writes().length).toBe(writes);
    });

    it("a replay with another version is refused (the replay check compares installs.version)", async () => {
      const s = setup();
      await s.mk().create(input("finqore", { installId: W2_ID }));
      const e = await fails(
        s
          .mk()
          .create(input("finqore", { installId: W2_ID, version: "0.24.0" })),
      );
      expect(e).toBeInstanceOf(ProvisionRefused);
      expect(provisionErrorCode(e)).toBe("invalid_state");
      expect(e.message).toMatch(/inputs differ.*version/);
    });

    it("a replay with other vars is refused", async () => {
      const s = setup();
      await s.mk().create(input("finqore", { installId: W2_ID }));
      const e = await fails(
        s.mk().create(
          input("finqore", {
            installId: W2_ID,
            vars: { AUTH_DOMAINS: "x.example" },
          }),
        ),
      );
      expect(provisionErrorCode(e)).toBe("invalid_state");
    });
  });

  it("ProvisionRetry at the retryable token sites; near expiry is terminal", async () => {
    const cases: [string, (s: S) => void, boolean][] = [
      [
        "inactive",
        (s) => {
          s.fake.tokenInfo.status = "disabled";
        },
        true,
      ],
      [
        "not yet valid",
        (s) => {
          s.fake.tokenInfo.not_before = new Date(
            NOW + 86_400_000,
          ).toISOString();
        },
        true,
      ],
      [
        "expired",
        (s) => {
          s.fake.tokenInfo.expires_on = new Date(NOW - 1000).toISOString();
        },
        true,
      ],
      [
        "near expiry",
        (s) => {
          s.fake.tokenInfo.expires_on = new Date(
            NOW + 86_400_000,
          ).toISOString();
        },
        false,
      ],
    ];
    for (const [n, edit, retry] of cases) {
      const s = setup();
      edit(s);
      const e = await fails(s.p.create(input("finqore", { installId: W2_ID })));
      expect(e instanceof ProvisionRetry, n).toBe(retry);
      expect(provisionErrorCode(e), n).toBe(
        retry ? "token_invalid" : "invalid_state",
      );
    }
  });

  it("registryDisabled: true skips enable_signin, so the sign-in copy stays off", async () => {
    const s = setup();
    const inst = await s.mk({ registryDisabled: true }).create(input());
    expect(signinOf(s, inst.id).disabled).toBe(true);
    expect(dirOf(s, inst.id).disabled).toBeUndefined();
    expect(await s.p.status(inst.id)).toMatchObject({ registryDrift: null });
  });
});

describe("verifyCleanRefusal (5.2 e, pure)", () => {
  const rec = { variant: "release" } as unknown as ReleaseRecord;
  const base = (o: Partial<VerifyCleanInput> = {}): VerifyCleanInput => ({
    id: W2_ID,
    sent: {
      bindings: [
        { name: "PLAN", type: "plain_text", text: "paid" },
        { name: "OWNER_EMAIL", type: "plain_text", text: OWNER },
        { name: "CFG", type: "json", json: { a: 1, b: [2] } },
        { name: "DB", type: "d1" },
        { name: "SESSION_SECRET", type: "secret_text" },
      ],
    },
    rec,
    broker: false,
    codes: false,
    testHooks: false,
    lastTag: "v9",
    tag: "v9",
    ...o,
  });
  const live = (
    bindings: { name: string; type: string; [k: string]: unknown }[],
  ) => ({
    bindings,
    secrets: [] as string[],
  });
  const clean = [
    { name: "PLAN", type: "plain_text", text: "paid" },
    { name: "CFG", type: "json", json: { b: [2], a: 1 } },
    { name: "DB", type: "d1", id: "x" },
    { name: "SESSION_SECRET", type: "secret_text" },
  ];

  it("is null for a clean script; OWNER_EMAIL is skipped on both sides; json compares canonically", async () => {
    const { CREATE_SECRETS } = await import("../src/wfp.js");
    const l = { ...live(clean), secrets: [...CREATE_SECRETS] };
    expect(verifyCleanRefusal(l, base())).toBeNull();
    expect(
      verifyCleanRefusal(
        {
          ...l,
          bindings: [
            ...clean,
            {
              name: "OWNER_EMAIL",
              type: "plain_text",
              text: "someone@else.test",
            },
          ],
        },
        base(),
      ),
    ).toBeNull();
  });

  it("no refusal ever carries a var or secret value, only names (every branch; #1060 audits it)", async () => {
    const { CREATE_SECRETS } = await import("../src/wfp.js");
    const V = "value-must-not-leak";
    const sentB = [
      { name: "PLAN", type: "plain_text", text: `${V}-plan` },
      { name: "CFG", type: "json", json: { k: `${V}-json` } },
      { name: "DB", type: "d1" },
    ];
    const liveB = [
      { name: "PLAN", type: "plain_text", text: `${V}-plan` },
      { name: "CFG", type: "json", json: { k: `${V}-json` } },
      { name: "DB", type: "d1", id: `${V}-id` },
    ];
    const ok = { bindings: liveB, secrets: [...CREATE_SECRETS] };
    const b = base({ sent: { bindings: sentB } });
    const cases: [
      string,
      Parameters<typeof verifyCleanRefusal>[0],
      VerifyCleanInput,
    ][] = [
      [
        "refused type",
        {
          ...ok,
          bindings: [
            ...liveB,
            { name: "S", type: "service", service: `${V}-svc` },
          ],
        },
        b,
      ],
      [
        "hook on non-test",
        {
          ...ok,
          bindings: [
            ...liveB,
            { name: "TEST_DOMAIN", type: "plain_text", text: `${V}-dom` },
          ],
        },
        b,
      ],
      [
        "not in render",
        {
          ...ok,
          bindings: [
            ...liveB,
            { name: "EXTRA", type: "plain_text", text: `${V}-extra` },
          ],
        },
        b,
      ],
      [
        "missing",
        { ...ok, bindings: liveB.filter((x) => x.name !== "PLAN") },
        b,
      ],
      [
        "plain_text value",
        {
          ...ok,
          bindings: liveB.map((x) =>
            x.name === "PLAN" ? { ...x, text: `${V}-other` } : x,
          ),
        },
        b,
      ],
      [
        "json value",
        {
          ...ok,
          bindings: liveB.map((x) =>
            x.name === "CFG" ? { ...x, json: { k: `${V}-other` } } : x,
          ),
        },
        b,
      ],
      [
        "secret not expected",
        { ...ok, secrets: [...CREATE_SECRETS, "LEAKY"] },
        b,
      ],
      ["secret missing", { ...ok, secrets: CREATE_SECRETS.slice(1) }, b],
      [
        "secret twice",
        { ...ok, secrets: [...CREATE_SECRETS, CREATE_SECRETS[0] as string] },
        b,
      ],
    ];
    for (const [what, live, input] of cases) {
      const why = verifyCleanRefusal(live, input);
      expect(why, what).not.toBeNull();
      expect(why, what).not.toContain(V);
    }
  });

  it("refuses another variant or a tag that is not the template's last (rule 6)", async () => {
    const { CREATE_SECRETS } = await import("../src/wfp.js");
    const l = { ...live(clean), secrets: [...CREATE_SECRETS] };
    expect(
      verifyCleanRefusal(l, base({ rec: { variant: "redline" } as never })),
    ).toMatch(/variant is redline/);
    expect(verifyCleanRefusal(l, base({ tag: "v8" }))).toMatch(
      /tag is v8, not v9/,
    );
    expect(verifyCleanRefusal(l, base({ tag: null }))).toMatch(/tag is none/);
    // A test-hook install runs the redline variant, with TEST_HOOK_KEY.
    expect(
      verifyCleanRefusal(
        { ...l, secrets: [...CREATE_SECRETS, "TEST_HOOK_KEY"] },
        base({ testHooks: true, rec: { variant: "redline" } as never }),
      ),
    ).toBeNull();
  });

  it("refuses a json value change, a duplicate binding and a duplicate secret", async () => {
    const { CREATE_SECRETS } = await import("../src/wfp.js");
    const l = { ...live(clean), secrets: [...CREATE_SECRETS] };
    expect(
      verifyCleanRefusal(
        {
          ...l,
          bindings: clean.map((b) =>
            b.name === "CFG" ? { ...b, json: { a: 2, b: [2] } } : b,
          ),
        },
        base(),
      ),
    ).toMatch(/CFG \(json\) has another value/);
    expect(
      verifyCleanRefusal(
        { ...l, bindings: [...clean, { name: "DB", type: "d1" }] },
        base(),
      ),
    ).toMatch(/DB \(d1\) is not in the render/);
    expect(
      verifyCleanRefusal(
        { ...l, secrets: [...CREATE_SECRETS, "SESSION_SECRET"] },
        base(),
      ),
    ).toMatch(/listed twice/);
    // Hook names are refused as secrets too, keyed on testHooks.
    expect(
      verifyCleanRefusal(
        { ...l, secrets: [...CREATE_SECRETS, "TEST_HOOK_KEY"] },
        base(),
      ),
    ).toMatch(/TEST_HOOK_KEY is set on a non-test install/);
  });

  it("names bindings and secrets only, never a value", async () => {
    const { CREATE_SECRETS } = await import("../src/wfp.js");
    const l = {
      ...live(
        clean.map((b) =>
          b.name === "PLAN" ? { ...b, text: "s3cr3t-value" } : b,
        ),
      ),
      secrets: [...CREATE_SECRETS],
    };
    const why = verifyCleanRefusal(l, base()) as string;
    expect(why).toMatch(/PLAN/);
    expect(why).not.toMatch(/s3cr3t|paid/);
  });
});
