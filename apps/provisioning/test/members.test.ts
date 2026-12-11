import { keyId, publicFromPkcs8, signRequest } from "@oa/auth-core";
import { clearRegistryCache } from "@oa/broker-core";
import { memberStoreHash } from "@oa/provision/member-hash";
import { beforeEach, describe, expect, it } from "vitest";
import {
  lookupMembers,
  memberSync,
  SYNCS_PER_DAY,
  SYNCS_PER_MIN,
} from "../src/routes/members.js";
import { db, fakeEnv, pkcs8, resetDb, seedInstall } from "./fakes.js";

// open-artifacts-cloud#849 Slice 3: the member index, platform side. Requests
// are what dispatch's LoginGate forwards (install in x-oa-gate-install, body
// signed with an install registry key).

const KEY = pkcs8(51);
const OTHER_KEY = pkcs8(52);
const ORIGIN = "https://login.oa.internal";
const NOW = 1_800_000_000_000;
const STORE = "oa-test-member-store-key-00000000000";
const hx = (c: string) => c.repeat(64);
const A = hx("a");
const B = hx("b");
const C = hx("c");

async function registry(keys: Record<string, string>) {
  const entries = new Map<string, unknown>();
  for (const [id, key] of Object.entries(keys)) {
    const x = await publicFromPkcs8(key);
    entries.set(`install:${id}`, {
      installId: id,
      origin: `https://${id}.example.test`,
      keys: [{ kid: await keyId(x), x }],
    });
  }
  return {
    get: async (k: string) => entries.get(k) ?? null,
  } as unknown as KVNamespace;
}

let n = 0;
const nonce = () => `nonce-${String(++n).padStart(12, "0")}`;

async function req(
  b: Record<string, unknown> | string,
  o: { install: string; key?: string; headers?: Record<string, string> },
): Promise<Request> {
  const text = typeof b === "string" ? b : JSON.stringify(b);
  const key = o.key ?? KEY;
  const kid = await keyId(await publicFromPkcs8(key));
  return new Request(`${ORIGIN}/members/sync`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-oa-gate-install": o.install,
      "x-oa-kid": kid,
      "x-oa-sig": await signRequest(key, "/members/sync", kid, text),
      ...o.headers,
    },
    body: text,
  });
}

let id: string;
let otherId: string;
type E = Awaited<ReturnType<typeof world>>;
async function world(over: Record<string, unknown> = {}) {
  id = (await seedInstall({ vars: {} })).id;
  otherId = (await seedInstall({ vars: {} })).id;
  return fakeEnv({
    MEMBER_INDEX: "1",
    MEMBER_STORE_KEY: STORE,
    BROKER_REGISTRY: await registry({ [id]: KEY, [otherId]: OTHER_KEY }),
    ...over,
  }).env;
}

const delta = (o: Record<string, unknown> = {}) => ({
  mode: "delta",
  gen: null,
  page: null,
  last: null,
  methods: ["google"],
  upserts: [],
  removes: [],
  ...o,
});
const full = (
  page: number,
  last: boolean,
  o: Record<string, unknown> = {},
) => ({
  mode: "full",
  gen: "0123456789abcdef",
  page,
  last,
  methods: ["google", "email"],
  upserts: [],
  removes: [],
  ...o,
});
const up = (h1: string, role = "member", status = "active") => ({
  h1,
  role,
  status,
});

const send = async (
  e: E,
  b: Record<string, unknown>,
  o: { install?: string; key?: string; now?: number } = {},
) =>
  memberSync(
    await req(
      { ts: o.now ?? NOW, nonce: nonce(), ...b },
      { install: o.install ?? id, key: o.key },
    ),
    e,
    o.now ?? NOW,
  );
const rows = (install?: string) =>
  db
    .prepare(
      `SELECT * FROM member_index ${install ? "WHERE install_id = ?1" : ""} ORDER BY store_hash`,
    )
    .bind(...(install ? [install] : []))
    .all<Record<string, unknown>>()
    .then((r) => r.results);
const h2 = (h: string) => memberStoreHash(STORE, h);

beforeEach(async () => {
  await resetDb();
  clearRegistryCache();
});

describe("POST /members/sync refusals", () => {
  it("is the plain 404 for the internet, the switch off, a wrong method, path, query or install id", async () => {
    const e = await world();
    const ok = await req(
      { ts: NOW, nonce: nonce(), ...delta() },
      { install: id },
    );
    expect(
      (
        await memberSync(
          new Request(ok, {
            headers: {
              ...Object.fromEntries(ok.headers),
              "cf-connecting-ip": "1.2.3.4",
            },
          }),
          e,
          NOW,
        )
      ).status,
    ).toBe(404);
    const off = await world({ MEMBER_INDEX: "0" });
    expect((await send(off, delta())).status).toBe(404);
    expect(
      (await memberSync(new Request(`${ORIGIN}/members/sync`), e, NOW)).status,
    ).toBe(404);
    expect(
      (
        await memberSync(
          new Request(`${ORIGIN}/members/other`, { method: "POST" }),
          e,
          NOW,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await memberSync(
          new Request(`${ORIGIN}/members/sync?x=1`, { method: "POST" }),
          e,
          NOW,
        )
      ).status,
    ).toBe(404);
    expect((await send(e, delta(), { install: "not-an-id" })).status).toBe(404);
  });

  it("400 for a bad body: extra keys, bad h1, removes in full mode, over 60 entries, over 7680 bytes, bad methods", async () => {
    const e = await world();
    const bad = async (b: Record<string, unknown>) => {
      const r = await send(e, b);
      expect(r.status, JSON.stringify(b).slice(0, 80)).toBe(400);
      expect(await r.json()).toEqual({ error: "bad_body" });
    };
    await bad({ ...delta(), extra: 1 });
    await bad(delta({ upserts: [{ ...up(A), extra: 1 }] }));
    await bad(delta({ upserts: [up("A".repeat(64))] }));
    await bad(delta({ upserts: [up("a".repeat(63))] }));
    await bad(delta({ upserts: [up(A, "guest")] }));
    await bad(delta({ upserts: [up(A, "member", "removed")] }));
    await bad(full(0, true, { removes: [A] }));
    await bad(delta({ gen: "0123456789abcdef", page: 0, last: false }));
    await bad({ ...full(0, true), gen: null });
    await bad(delta({ methods: ["google", "google"] }));
    await bad(delta({ methods: ["sms"] }));
    await bad(delta({ upserts: [up(A), up(A)] }));
    const many = Array.from({ length: 61 }, (_, i) =>
      up(i.toString(16).padStart(64, "0")),
    );
    await bad(delta({ upserts: many }));
    await bad(
      delta({
        upserts: many.slice(0, 30),
        removes: many.slice(30).map((u) => u.h1),
      }),
    );
    const padded = await req(
      `${JSON.stringify({ ts: NOW, nonce: nonce(), ...delta() })}${" ".repeat(8000)}`,
      { install: id },
    );
    expect((await memberSync(padded, e, NOW)).status).toBe(400);
    const wrongType = await req("{}", {
      install: id,
      headers: { "content-type": "text/plain" },
    });
    expect((await memberSync(wrongType, e, NOW)).status).toBe(400);
  });

  it("accepts exactly 60 entries", async () => {
    const e = await world();
    const sixty = Array.from({ length: 60 }, (_, i) =>
      up(i.toString(16).padStart(64, "0")),
    );
    const r = await send(e, delta({ upserts: sixty }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, applied: 60 });
    expect(await rows(id)).toHaveLength(60);
  });

  it("401 for a missing kid or sig, a wrong key, a skewed ts", async () => {
    const e = await world();
    const text = JSON.stringify({ ts: NOW, nonce: nonce(), ...delta() });
    const base = await req(text, { install: id });
    const without = (h: string) => {
      const hs = new Headers(base.headers);
      hs.delete(h);
      return new Request(base, { headers: hs, body: text });
    };
    expect((await memberSync(without("x-oa-sig"), e, NOW)).status).toBe(401);
    expect((await memberSync(without("x-oa-kid"), e, NOW)).status).toBe(401);
    expect((await send(e, delta(), { key: OTHER_KEY })).status).toBe(401);
    expect((await send(e, delta(), { now: NOW })).status).toBe(200);
    const skew = await memberSync(
      await req(
        { ts: NOW - 3_600_000, nonce: nonce(), ...delta() },
        { install: id },
      ),
      e,
      NOW,
    );
    expect(skew.status).toBe(401);
  });

  it("503 when the registry or the store key is unset", async () => {
    const e = await world({ MEMBER_STORE_KEY: undefined });
    expect((await send(e, delta())).status).toBe(503);
    const e2 = await world({ BROKER_REGISTRY: undefined });
    expect((await send(e2, delta())).status).toBe(503);
  });

  it("409 replay for a nonce seen before", async () => {
    const e = await world();
    const r = await req(
      { ts: NOW, nonce: nonce(), ...delta() },
      { install: id },
    );
    const again = r.clone() as unknown as Request;
    expect((await memberSync(r, e, NOW)).status).toBe(200);
    const second = await memberSync(again, e, NOW);
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "replay" });
  });

  it("403 install_not_serving for a suspended, closed or deleting install", async () => {
    const e = await world();
    await db
      .prepare(
        "UPDATE install_lifecycle SET suspended_at = 5 WHERE install_id = ?",
      )
      .bind(id)
      .run();
    const r = await send(e, delta({ upserts: [up(A)] }));
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "install_not_serving" });
    expect(await rows()).toHaveLength(0);
    await db
      .prepare(
        "UPDATE install_lifecycle SET suspended_at = NULL, serving_mode = 'closed' WHERE install_id = ?",
      )
      .bind(id)
      .run();
    expect((await send(e, delta())).status).toBe(403);
    await db
      .prepare(
        "UPDATE install_lifecycle SET serving_mode = 'serving' WHERE install_id = ?",
      )
      .bind(id)
      .run();
    await db
      .prepare("UPDATE installs SET state = 'deleting' WHERE id = ?")
      .bind(id)
      .run();
    expect((await send(e, delta())).status).toBe(403);
  });

  it("429 rate_limited past the per-minute and per-day caps", async () => {
    const e = await world();
    const minute = NOW - (NOW % 60_000);
    await db
      .prepare(
        "INSERT OR REPLACE INTO rate_counters (key, window_start, count) VALUES (?, ?, ?)",
      )
      .bind(`members:min:${id}`, minute, SYNCS_PER_MIN)
      .run();
    const r = await send(e, delta());
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ error: "rate_limited" });
    // Another install is not affected.
    expect(
      (await send(e, delta(), { install: otherId, key: OTHER_KEY })).status,
    ).toBe(200);
    const day = NOW - (NOW % 86_400_000);
    await db
      .prepare(
        "INSERT OR REPLACE INTO rate_counters (key, window_start, count) VALUES (?, ?, ?)",
      )
      .bind(`members:day:${otherId}`, day, SYNCS_PER_DAY)
      .run();
    expect(
      (await send(e, delta(), { install: otherId, key: OTHER_KEY })).status,
    ).toBe(429);
  });
});

describe("delta writes", () => {
  it("upserts and removes, stores only h2, and records the methods", async () => {
    const e = await world();
    const r = await send(
      e,
      delta({
        methods: ["google", "email"],
        upserts: [up(A, "owner"), up(B, "member", "restricted")],
      }),
    );
    expect(await r.json()).toEqual({ ok: true, applied: 2 });
    const got = await rows(id);
    expect(got.map((x) => x.store_hash).sort()).toEqual(
      [await h2(A), await h2(B)].sort(),
    );
    const hA = await h2(A);
    expect(got.find((x) => x.store_hash === hA)).toMatchObject({
      role: "owner",
      status: "active",
      install_id: id,
      updated_at: NOW,
    });
    // Neither an address marker nor any submitted h1 is stored.
    const dump = JSON.stringify(await rows());
    expect(dump).not.toContain("@");
    for (const h of [A, B]) expect(dump).not.toContain(h);
    const inst = await db
      .prepare("SELECT methods FROM member_index_installs WHERE install_id = ?")
      .bind(id)
      .first<{ methods: string }>();
    expect(JSON.parse(inst?.methods ?? "null")).toEqual(["google", "email"]);

    await send(
      e,
      delta({ upserts: [up(A, "admin", "suspended")], removes: [B] }),
      { now: NOW + 1 },
    );
    const after = await rows(id);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      role: "admin",
      status: "suspended",
      updated_at: NOW + 1,
    });
  });

  it("an install touches only its own install_id", async () => {
    const e = await world();
    await send(e, delta({ upserts: [up(A)] }));
    await send(e, delta({ upserts: [up(A, "admin")] }), {
      install: otherId,
      key: OTHER_KEY,
    });
    expect((await rows(id))[0]?.role).toBe("member");
    expect((await rows(otherId))[0]?.role).toBe("admin");
    // The other install's remove of the same h1 never touches this install's row.
    await send(e, delta({ removes: [A] }), {
      install: otherId,
      key: OTHER_KEY,
    });
    expect(await rows(id)).toHaveLength(1);
    expect(await rows(otherId)).toHaveLength(0);
  });
});

describe("full sync", () => {
  it("sweeps stale rows but keeps a delta row written mid-sync", async () => {
    const e = await world();
    await send(e, delta({ upserts: [up(A), up(C)] }), { now: NOW - 10 });
    const p0 = await send(e, full(0, false, { upserts: [up(B)] }), {
      now: NOW,
    });
    expect(await p0.json()).toEqual({ ok: true, page: 0, done: false });
    // A delta row written mid-sync survives the sweep.
    await send(e, delta({ upserts: [up(C, "admin")] }), { now: NOW + 1 });
    const p1 = await send(e, full(1, true, { upserts: [] }), { now: NOW + 2 });
    expect(await p1.json()).toEqual({ ok: true, page: 1, done: true });
    const left = (await rows(id)).map((r) => r.store_hash).sort();
    expect(left).toEqual([await h2(B), await h2(C)].sort());
    const inst = await db
      .prepare("SELECT * FROM member_index_installs WHERE install_id = ?")
      .bind(id)
      .first<Record<string, unknown>>();
    expect(inst).toMatchObject({
      gen: "0123456789abcdef",
      completed_at: NOW + 2,
    });
    expect(JSON.parse(inst?.methods as string)).toEqual(["google", "email"]);
  });

  it("an empty last page on page 0 sweeps everything of that install only", async () => {
    const e = await world();
    await send(e, delta({ upserts: [up(A)] }), { now: NOW - 5 });
    await send(e, delta({ upserts: [up(A)] }), {
      install: otherId,
      key: OTHER_KEY,
      now: NOW - 5,
    });
    const r = await send(e, full(0, true));
    expect(await r.json()).toEqual({ ok: true, page: 0, done: true });
    expect(await rows(id)).toHaveLength(0);
    expect(await rows(otherId)).toHaveLength(1);
  });

  it("an out-of-order page is a 409; page 0 restarts a generation", async () => {
    const e = await world();
    const unknown = await send(e, full(1, false));
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toEqual({ error: "sync_out_of_order" });
    await send(e, full(0, false));
    expect((await send(e, full(2, false))).status).toBe(409);
    expect(
      (await send(e, full(1, false, { gen: "fedcba9876543210" }))).status,
    ).toBe(409);
    expect((await send(e, full(1, false))).status).toBe(200);
    // Page 1 again is now out of order (next_page is 2).
    expect((await send(e, full(1, false))).status).toBe(409);
    // A new generation restarts at page 0.
    expect(
      (await send(e, full(0, false, { gen: "fedcba9876543210" }))).status,
    ).toBe(200);
    expect(
      (await send(e, full(1, true, { gen: "fedcba9876543210" }))).status,
    ).toBe(200);
  });
});

describe("MemberLookup", () => {
  const seed = async (
    e: E,
    h: string,
    over: Partial<ReturnType<typeof up>> = {},
    inst = id,
    key = KEY,
  ) =>
    send(
      e,
      delta({ methods: ["google", "email"], upserts: [{ ...up(h), ...over }] }),
      { install: inst, key },
    );

  it("returns the serving workspaces an active member belongs to, ordered by slug, with methods", async () => {
    const e = await world();
    await seed(e, A, { role: "admin" });
    await seed(e, A, {}, otherId, OTHER_KEY);
    const hits = await lookupMembers(e, A);
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => h.slug)).toEqual(
      [...hits.map((h) => h.slug)].sort(),
    );
    const mine = hits.find((h) => h.installId === id);
    expect(mine).toMatchObject({ role: "admin", methods: ["google", "email"] });
    expect(mine?.appHost).toMatch(/\./);
    expect(await lookupMembers(e, B)).toEqual([]);
  });

  it("excludes suspended and restricted members, and a bad h1", async () => {
    const e = await world();
    await seed(e, A, { status: "suspended" });
    await seed(e, B, { status: "restricted" });
    expect(await lookupMembers(e, A)).toEqual([]);
    expect(await lookupMembers(e, B)).toEqual([]);
    expect(await lookupMembers(e, "nope")).toEqual([]);
  });

  it("excludes suspended, deleting and non-serving installs, includes upgrading", async () => {
    const e = await world();
    await seed(e, A);
    const set = (sql: string) => db.prepare(sql).bind(id).run();
    await set(
      "UPDATE install_lifecycle SET suspended_at = 5 WHERE install_id = ?",
    );
    expect(await lookupMembers(e, A)).toEqual([]);
    await set(
      "UPDATE install_lifecycle SET suspended_at = NULL, deleted_at = 5, purge_at = 9 WHERE install_id = ?",
    );
    expect(await lookupMembers(e, A)).toEqual([]);
    await set(
      "UPDATE install_lifecycle SET deleted_at = NULL, purge_at = NULL, serving_mode = 'paused' WHERE install_id = ?",
    );
    expect(await lookupMembers(e, A)).toEqual([]);
    await set(
      "UPDATE install_lifecycle SET serving_mode = 'serving' WHERE install_id = ?",
    );
    await set("UPDATE installs SET state = 'deleting' WHERE id = ?");
    expect(await lookupMembers(e, A)).toEqual([]);
    await set("UPDATE installs SET state = 'upgrading' WHERE id = ?");
    expect(await lookupMembers(e, A)).toHaveLength(1);
    await set("UPDATE installs SET state = 'active' WHERE id = ?");
    expect(await lookupMembers(e, A)).toHaveLength(1);
  });

  it("is [] when the index is off or the store key is unset", async () => {
    const e = await world();
    await seed(e, A);
    expect(
      await lookupMembers({ ...e, MEMBER_INDEX: "0" } as typeof e, A),
    ).toEqual([]);
    expect(
      await lookupMembers({ ...e, MEMBER_STORE_KEY: undefined } as typeof e, A),
    ).toEqual([]);
  });
});
