import { keyId, publicFromPkcs8, signRequest } from "@oa/auth-core";
import { clearRegistryCache } from "@oa/broker-core";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import {
  INVITER_NAME_MAX,
  QUALIFY_CALLS_PER_MIN,
  REFERRAL_CALLS_PER_MIN,
  referralGate,
} from "../src/routes/referral-gate.js";
import {
  claimInvite,
  issueCredit,
  qualifyClaim,
} from "../src/routes/referrals.js";
import { db, fakeEnv, insert, pkcs8, resetDb, seedInstall } from "./fakes.js";

// open-artifacts-cloud#881: an install's referral invites through dispatch's
// LoginGate. Requests are what the gate forwards (install in
// x-oa-gate-install, body signed with an install registry key).

const KEY = pkcs8(61);
const OTHER_KEY = pkcs8(62);
const ORIGIN = "https://login.oa.internal";
const NOW = 1_800_000_000_000;
const OWNER_SUB = "g-owner-sub-1";
const OWNER_EMAIL = "owner@acme.test";
const LIST = "/referrals/list";
const CREATE = "/referrals/create";
const REVOKE = "/referrals/revoke";
const QUALIFY = "/referrals/qualify";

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

type Sent = { to: string; subject: string; text: string; html: string };
function mailer() {
  const sent: Sent[] = [];
  const rpc = {
    async send(m: Sent) {
      sent.push(m);
      return { messageId: "m1" };
    },
  } as unknown as SendEmail;
  return { sent, rpc };
}

let n = 0;
const nonce = () => `nonce-${String(++n).padStart(12, "0")}`;

async function req(
  path: string,
  b: Record<string, unknown> | string,
  o: {
    install: string;
    key?: string;
    signPath?: string;
    headers?: Record<string, string>;
    url?: string;
  },
): Promise<Request> {
  const text = typeof b === "string" ? b : JSON.stringify(b);
  const key = o.key ?? KEY;
  const kid = await keyId(await publicFromPkcs8(key));
  return new Request(o.url ?? `${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-oa-gate-install": o.install,
      "x-oa-kid": kid,
      "x-oa-sig": await signRequest(key, o.signPath ?? path, kid, text),
      ...o.headers,
    },
    body: text,
  });
}

let id: string;
let otherId: string;
type W = { env: Env; sent: Sent[] };
async function world(
  o: { ownerSub?: string | null; over?: Partial<Env> } = {},
): Promise<W> {
  const ownerSub = o.ownerSub === undefined ? OWNER_SUB : o.ownerSub;
  id = (
    await seedInstall({
      vars: {},
      ownerEmail: OWNER_EMAIL,
      ...(ownerSub ? { ownerSub, source: "self-serve" } : {}),
    })
  ).id;
  otherId = (await seedInstall({ vars: {}, ownerSub: "g-other-sub" })).id;
  const m = mailer();
  const env = fakeEnv({
    REFERRAL_INVITES: "1",
    WELCOME_EMAIL: m.rpc,
    WELCOME_FROM: "noreply@mail.hosted.test",
    BROKER_REGISTRY: await registry({ [id]: KEY, [otherId]: OTHER_KEY }),
    ...o.over,
  }).env;
  return { env, sent: m.sent };
}

const send = async (
  w: W,
  path: string,
  b: Record<string, unknown> = {},
  o: { install?: string; key?: string; now?: number; signPath?: string } = {},
) =>
  referralGate(
    await req(
      path,
      { ts: o.now ?? NOW, nonce: nonce(), ...b },
      { install: o.install ?? id, key: o.key, signPath: o.signPath },
    ),
    w.env,
    o.now ?? NOW,
  );
/** A valid body for each path (the schemas are strict). */
const minimal = (path: string): Record<string, unknown> =>
  path === CREATE
    ? { inviterName: "Ana" }
    : path === REVOKE
      ? { code: "OA-AAAA-BBBB-CCCC-DDDD" }
      : path === QUALIFY
        ? { event: "published_artifact" }
        : {};
const create = (w: W, b: Record<string, unknown> = {}) =>
  send(w, CREATE, { inviterName: "Ana Lima", ...b });
const body = async <T = Record<string, unknown>>(r: Response) =>
  (await r.json()) as T;
/** A claim precedes the invitee's install, so hide the seeded one for it. */
async function claimAsNew(input: Parameters<typeof claimInvite>[1]) {
  const owner = (sub: string | null) =>
    db.batch(
      ["install_lifecycle", "signups"].map((t) =>
        db
          .prepare(`UPDATE ${t} SET owner_sub = ?2 WHERE install_id = ?1`)
          .bind(id, sub),
      ),
    );
  const before = await db
    .prepare("SELECT owner_sub FROM install_lifecycle WHERE install_id = ?1")
    .bind(id)
    .first<string | null>("owner_sub");
  await owner(null);
  const c = await claimInvite(db, input, NOW);
  await owner(before);
  return c;
}
const invites = () =>
  db
    .prepare("SELECT * FROM referral_invites ORDER BY created_at, code")
    .all<Record<string, unknown>>()
    .then((r) => r.results);

beforeEach(async () => {
  await resetDb();
  clearRegistryCache();
});

describe("referral gate: refusals before any handler", () => {
  it("is the plain 404 for an internet request (cf-connecting-ip)", async () => {
    const w = await world();
    const ok = await req(LIST, { ts: NOW, nonce: nonce() }, { install: id });
    const r = await referralGate(
      new Request(ok, {
        headers: {
          ...Object.fromEntries(ok.headers),
          "cf-connecting-ip": "1.2.3.4",
        },
      }),
      w.env,
      NOW,
    );
    expect(r.status).toBe(404);
    expect(await r.text()).toBe("Not found");
  });

  it("answers 404 not_found on all three with the switch off, and writes nothing", async () => {
    for (const flag of [undefined, "0", "true"]) {
      await resetDb();
      const w = await world({ over: { REFERRAL_INVITES: flag } });
      for (const path of [LIST, CREATE, REVOKE, QUALIFY]) {
        const r = await send(w, path, minimal(path));
        expect(r.status, `${flag} ${path}`).toBe(404);
        expect(await body(r)).toEqual({ error: "not_found" });
      }
      expect(await invites()).toEqual([]);
    }
  });

  it("404s a wrong method, path, query or install id", async () => {
    const w = await world();
    const get = await referralGate(new Request(`${ORIGIN}${LIST}`), w.env, NOW);
    expect(get.status).toBe(404);
    for (const path of ["/referrals", "/referrals/list/", "/referrals/claim"]) {
      const r = await send(w, path);
      expect(r.status, path).toBe(404);
    }
    const q = await referralGate(
      await req(
        LIST,
        { ts: NOW, nonce: nonce() },
        { install: id, url: `${ORIGIN}${LIST}?x=1` },
      ),
      w.env,
      NOW,
    );
    expect(q.status).toBe(404);
    expect((await send(w, LIST, {}, { install: "not-an-id" })).status).toBe(
      404,
    );
  });

  it("refuses a forged, foreign, cross-path, stale or replayed assertion, and writes nothing", async () => {
    const w = await world();
    const refused = async (r: Response, status: number, error: string) => {
      expect(r.status).toBe(status);
      expect(await body(r)).toEqual({ error });
    };
    // Forged: a key no registry entry holds.
    await refused(
      await send(w, CREATE, { inviterName: "Ana" }, { key: pkcs8(99) }),
      401,
      "bad_signature",
    );
    const w2 = w;
    // Foreign: signed with another install's key, sent as this install.
    await refused(
      await send(w2, CREATE, { inviterName: "Ana" }, { key: OTHER_KEY }),
      401,
      "bad_signature",
    );
    // Cross-path: a list signature replayed on create.
    await refused(
      await send(w2, CREATE, { inviterName: "Ana" }, { signPath: LIST }),
      401,
      "bad_signature",
    );
    // Stale and future timestamps.
    for (const ts of [NOW - 10 * 60_000, NOW + 10 * 60_000]) {
      const r = await referralGate(
        await req(
          CREATE,
          { ts, nonce: nonce(), inviterName: "Ana" },
          { install: id },
        ),
        w2.env,
        NOW,
      );
      await refused(r, 401, "bad_signature");
    }
    // Missing signature headers.
    const bare = new Request(`${ORIGIN}${LIST}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-gate-install": id,
      },
      body: JSON.stringify({ ts: NOW, nonce: nonce() }),
    });
    await refused(await referralGate(bare, w2.env, NOW), 401, "bad_signature");
    expect(await invites()).toEqual([]);
    const nonces = await db
      .prepare("SELECT COUNT(*) AS c FROM login_change_nonces")
      .first<{ c: number }>();
    expect(nonces?.c).toBe(0);

    // Replay: the same signed request twice creates one invite.
    const once = await req(
      CREATE,
      { ts: NOW, nonce: nonce(), inviterName: "Ana" },
      { install: id },
    );
    const twice = once.clone() as unknown as Request;
    expect((await referralGate(once, w2.env, NOW)).status).toBe(201);
    await refused(await referralGate(twice, w2.env, NOW), 409, "replay");
    expect(await invites()).toHaveLength(1);
  });

  it("400 bad_body for extra keys, a bad nonce, a bad inviterName or a bad code", async () => {
    const w = await world();
    const bad = async (path: string, b: Record<string, unknown>) => {
      const r = await send(w, path, b);
      expect(r.status, JSON.stringify(b)).toBe(400);
      expect(await body(r)).toEqual({ error: "bad_body" });
    };
    await bad(LIST, { extra: 1 });
    await bad(LIST, { install: otherId });
    await bad(LIST, { owner_sub: "g-someone" });
    await bad(LIST, { nonce: "short" });
    await bad(CREATE, {});
    await bad(CREATE, { inviterName: "" });
    await bad(CREATE, { inviterName: "   " });
    await bad(CREATE, { inviterName: "x".repeat(INVITER_NAME_MAX + 1) });
    await bad(CREATE, { inviterName: "Ana\nBcc: evil@x.io" });
    await bad(CREATE, { inviterName: "<b>Ana</b>" });
    await bad(CREATE, { inviterName: 7 });
    await bad(CREATE, { inviterName: "Ana", email: 7 });
    await bad(REVOKE, {});
    await bad(REVOKE, { code: "OA AAAA" });
    await bad(REVOKE, { code: "x".repeat(65) });
    expect(await invites()).toEqual([]);
  });
});

describe("referral gate: owner lookup", () => {
  it("uses the install lifecycle's owner sub, never the body's", async () => {
    const w = await world();
    expect((await create(w)).status).toBe(201);
    const rows = await invites();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.owner_sub).toBe(OWNER_SUB);
    expect(rows[0]?.inviter_email).toBe(OWNER_EMAIL);
  });

  it("falls back to the signup's owner sub when the lifecycle has none", async () => {
    const w = await world({ ownerSub: null });
    await insert("signups", {
      signup_id: "job_signup_fallback",
      source: "self-serve",
      owner_sub: "g-signup-sub",
      slug: "fallback",
      install_id: id,
      job_id: "job_signup_fallback",
      vars: "{}",
      status: "ready",
      created_at: 1,
      updated_at: 1,
    });
    expect((await create(w)).status).toBe(201);
    expect((await invites())[0]?.owner_sub).toBe("g-signup-sub");
  });

  it("answers 404 no_owner for an admin-created install, and writes nothing", async () => {
    const w = await world({ ownerSub: null });
    for (const path of [LIST, CREATE, REVOKE, QUALIFY]) {
      const r = await send(w, path, minimal(path));
      expect(r.status, path).toBe(404);
      expect(await body(r)).toEqual({ error: "no_owner" });
    }
    expect(await invites()).toEqual([]);
  });

  it("answers 403 install_not_serving for a suspended or deleted install", async () => {
    const w = await world();
    await db
      .prepare(
        "UPDATE install_lifecycle SET suspended_at = 1 WHERE install_id = ?1",
      )
      .bind(id)
      .run();
    const r = await create(w);
    expect(r.status).toBe(403);
    expect(await body(r)).toEqual({ error: "install_not_serving" });
    expect(await invites()).toEqual([]);
  });

  it("keeps two installs' owners apart", async () => {
    const w = await world();
    expect((await create(w, { email: "sam@x.io" })).status).toBe(201);
    const other = await send(w, LIST, {}, { install: otherId, key: OTHER_KEY });
    expect(other.status).toBe(200);
    const b = await body<{ invites: unknown[]; quota: { used: number } }>(
      other,
    );
    expect(b.invites).toEqual([]);
    expect(b.quota.used).toBe(0);
  });
});

describe("referral gate: /referrals/list", () => {
  it("answers invites, claims with id, credits, quota and linkBase", async () => {
    const w = await world();
    const c = await body<{ code: string }>(
      await create(w, { email: "sam@x.io" }),
    );
    await create(w);
    const claim = await claimAsNew({
      code: c.code,
      inviteeSub: "g-sam",
      inviteeEmail: "sam@x.io",
    });
    if (!claim.ok) throw new Error(claim.error);
    await issueCredit(db, OWNER_SUB, claim.claimId, "solo", NOW);

    const r = await send(w, LIST);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const b = await body<{
      invites: { code: string; status: string }[];
      claims: { id: number; code: string; invitee_email: string }[];
      credits: { claim_id: number; amount_cents: number; status: string }[];
      quota: { max: number; used: number; left: number };
      linkBase: string;
    }>(r);
    expect(b.invites).toHaveLength(2);
    expect(b.claims).toHaveLength(1);
    expect(b.claims[0]?.id).toBe(claim.claimId);
    expect(b.claims[0]?.code).toBe(c.code);
    expect(b.credits[0]).toMatchObject({
      claim_id: claim.claimId,
      amount_cents: 500,
      status: "banked",
    });
    expect(b.quota).toEqual({ max: 6, used: 2, left: 4 });
    expect(b.linkBase).toBe("https://signup.hosted.test/i/");
  });
});

describe("referral gate: /referrals/create", () => {
  it("creates an invite, emails it under inviterName (never the owner's address) with a linkBase link, and audits the install", async () => {
    const w = await world();
    const r = await create(w, {
      email: " Sam@X.io ",
      inviterName: "  Ana Lima ",
    });
    expect(r.status).toBe(201);
    const b = await body<{
      code: string;
      email: string;
      quota: { max: number; used: number; left: number };
    }>(r);
    expect(b.code).toMatch(/^OA-[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    expect(b.email).toBe("sam@x.io");
    expect(b.quota).toEqual({ max: 6, used: 1, left: 5 });

    expect(w.sent).toHaveLength(1);
    const m = w.sent[0] as Sent;
    expect(m.to).toBe("sam@x.io");
    expect(m.subject).toContain("Ana Lima invited you");
    for (const part of [m.subject, m.text, m.html])
      expect(part).not.toContain(OWNER_EMAIL);
    expect(m.text).toContain(`https://signup.hosted.test/i/${b.code}`);

    const audit = await db
      .prepare(
        "SELECT actor_kind, actor_label, install_id, action FROM admin_audit WHERE install_id = ?1 AND action LIKE 'referral.%' ORDER BY id",
      )
      .bind(id)
      .all<Record<string, unknown>>();
    expect(audit.results.map((a) => a.action)).toEqual([
      "referral.create_invite",
      "referral.send_email",
    ]);
    for (const a of audit.results) {
      expect(a.actor_kind).toBe("system");
      expect(a.actor_label).toBe("referral-gate");
      expect(a.install_id).toBe(id);
    }
  });

  it("makes a link-only invite with no email, null or empty", async () => {
    const w = await world();
    for (const email of [undefined, null, ""]) {
      const r = await create(w, email === undefined ? {} : { email });
      expect(r.status).toBe(201);
      expect((await body(r)).email).toBeNull();
    }
    expect(w.sent).toHaveLength(0);
  });

  it("answers the fixed refusal codes: bad_email, self_invite, already_invited, invites_used", async () => {
    const w = await world();
    const refused = async (
      b: Record<string, unknown>,
      status: number,
      error: string,
    ) => {
      const r = await create(w, b);
      expect(r.status, JSON.stringify(b)).toBe(status);
      expect(await body(r)).toEqual({ error });
    };
    await refused({ email: "not-an-address" }, 400, "bad_email");
    await refused({ email: "OWNER@acme.test" }, 400, "self_invite");
    expect((await create(w, { email: "sam@x.io" })).status).toBe(201);
    await refused({ email: "SAM@x.io" }, 409, "already_invited");
    for (let i = 0; i < 5; i++) expect((await create(w)).status).toBe(201);
    await refused({}, 409, "invites_used");
    expect(await invites()).toHaveLength(6);
  });
});

describe("referral gate: /referrals/revoke", () => {
  it("revokes a pending invite and frees its slot", async () => {
    const w = await world();
    const { code } = await body<{ code: string }>(await create(w));
    const r = await send(w, REVOKE, { code });
    expect(r.status).toBe(200);
    expect(await body(r)).toEqual({
      ok: true,
      quota: { max: 6, used: 0, left: 6 },
    });
    expect((await invites())[0]?.status).toBe("revoked");
  });

  it("answers invite_not_found for an unknown code or another owner's, and not_pending for a claimed or revoked one", async () => {
    const w = await world();
    const refused = async (code: string, status: number, error: string) => {
      const r = await send(w, REVOKE, { code });
      expect(r.status, code).toBe(status);
      expect(await body(r)).toEqual({ error });
    };
    await refused("OA-0000-0000-0000-0000", 404, "invite_not_found");

    const theirs = await body<{ code: string }>(
      await send(
        w,
        CREATE,
        { inviterName: "Bo" },
        { install: otherId, key: OTHER_KEY },
      ),
    );
    await refused(theirs.code, 404, "invite_not_found");
    expect((await invites()).find((i) => i.code === theirs.code)?.status).toBe(
      "pending",
    );

    const claimed = await body<{ code: string }>(await create(w));
    await claimAsNew({
      code: claimed.code,
      inviteeSub: "g-sam",
      inviteeEmail: "sam@x.io",
    });
    await refused(claimed.code, 409, "not_pending");

    const revoked = await body<{ code: string }>(await create(w));
    expect((await send(w, REVOKE, { code: revoked.code })).status).toBe(200);
    await refused(revoked.code, 409, "not_pending");
  });
});

describe("referral gate: rate limit", () => {
  it("answers 429 rate_limited past the per-minute budget", async () => {
    const w = await world();
    for (let i = 0; i < REFERRAL_CALLS_PER_MIN; i++)
      expect((await send(w, LIST)).status).toBe(200);
    const r = await send(w, LIST);
    expect(r.status).toBe(429);
    expect(await body(r)).toEqual({ error: "rate_limited" });
  });
});

describe("referral gate: /referrals/qualify (cloud #883)", () => {
  /** The other install's owner invites this install's owner, who claims it. */
  async function referred(w: W, o: { tier?: string } = {}) {
    if (o.tier)
      await db
        .prepare("UPDATE install_lifecycle SET tier = ?2 WHERE install_id = ?1")
        .bind(otherId, o.tier)
        .run();
    const inv = await body<{ code: string }>(
      await send(
        w,
        CREATE,
        { inviterName: "Bo", email: "ana@studio.io" },
        { install: otherId, key: OTHER_KEY },
      ),
    );
    w.sent.length = 0;
    const c = await claimAsNew({
      code: inv.code,
      inviteeSub: OWNER_SUB,
      inviteeEmail: "ana@studio.io",
    });
    if (!c.ok) throw new Error(c.error);
    return c.claimId;
  }
  const credits = () =>
    db
      .prepare("SELECT * FROM referral_credits ORDER BY id")
      .all<Record<string, unknown>>()
      .then((r) => r.results);
  const qualify = async (w: W, event = "published_artifact") => {
    const r = await send(w, QUALIFY, { event });
    expect(r.status).toBe(200);
    return (await body<{ ok: boolean; result: string }>(r)).result;
  };

  it("answers not_referred for an owner who joined without an invite, and writes nothing", async () => {
    const w = await world();
    expect(await qualify(w)).toBe("not_referred");
    expect(await credits()).toEqual([]);
    expect(w.sent).toHaveLength(0);
  });

  it("qualifies the claim with the event, credits the inviter once at their Team plan, and emails them", async () => {
    const w = await world();
    const claimId = await referred(w);
    expect(await qualify(w, "connected_agent")).toBe("qualified");
    const claim = await db
      .prepare(
        "SELECT status, qualifying_event, qualified_at FROM referral_claims WHERE id = ?1",
      )
      .bind(claimId)
      .first<Record<string, unknown>>();
    expect(claim).toEqual({
      status: "qualified",
      qualifying_event: "connected_agent",
      qualified_at: NOW,
    });
    const cs = await credits();
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({
      owner_sub: "g-other-sub",
      claim_id: claimId,
      amount_cents: 1000,
      status: "banked",
    });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]?.to).toBe(OWNER_EMAIL);
    expect(w.sent[0]?.subject).toContain("You earned a free month");

    // Repeat calls are final and idempotent: no second credit or email.
    expect(await qualify(w)).toBe("already_qualified");
    expect(await qualify(w, "connected_agent")).toBe("already_qualified");
    expect(await credits()).toHaveLength(1);
    expect(w.sent).toHaveLength(1);
    const actions = await db
      .prepare(
        "SELECT action FROM admin_audit WHERE install_id = ?1 AND action IN ('referral.qualify', 'referral.credit') ORDER BY id",
      )
      .bind(id)
      .all<{ action: string }>();
    expect(actions.results.map((a) => a.action)).toEqual([
      "referral.qualify",
      "referral.credit",
    ]);
  });

  it("credits one Solo month when the inviter is not on Team or Business", async () => {
    const w = await world();
    await referred(w, { tier: "trial" });
    expect(await qualify(w)).toBe("qualified");
    expect((await credits())[0]?.amount_cents).toBe(500);
  });

  it("issues the missing credit for a claim qualified before a crash", async () => {
    const w = await world();
    const claimId = await referred(w);
    const q = await qualifyClaim(db, OWNER_SUB, "published_artifact", NOW);
    expect(q.ok).toBe(true);
    expect(await credits()).toEqual([]);
    expect(await qualify(w)).toBe("already_qualified");
    const cs = await credits();
    expect(cs).toHaveLength(1);
    expect(cs[0]?.claim_id).toBe(claimId);
  });

  it("400 bad_body for an unknown event or extra keys", async () => {
    const w = await world();
    await referred(w);
    for (const b of [
      { event: "publish" },
      { event: "signed_in" },
      {},
      { event: "published_artifact", inviteeSub: "g-x" },
    ]) {
      const r = await send(w, QUALIFY, b);
      expect(r.status, JSON.stringify(b)).toBe(400);
      expect(await body(r)).toEqual({ error: "bad_body" });
    }
    expect(await credits()).toEqual([]);
  });

  it("refuses a foreign assertion and qualifies nothing", async () => {
    const w = await world();
    await referred(w);
    const r = await send(
      w,
      QUALIFY,
      { event: "published_artifact" },
      { key: OTHER_KEY },
    );
    expect(r.status).toBe(401);
    expect(await credits()).toEqual([]);
    const claim = await db
      .prepare("SELECT status FROM referral_claims WHERE invitee_sub = ?1")
      .bind(OWNER_SUB)
      .first<{ status: string }>();
    expect(claim?.status).toBe("joined");
  });

  it("has its own rate budget, apart from list/create/revoke", async () => {
    const w = await world();
    for (let i = 0; i < REFERRAL_CALLS_PER_MIN; i++)
      expect((await send(w, LIST)).status).toBe(200);
    expect((await send(w, LIST)).status).toBe(429);
    for (let i = 0; i < QUALIFY_CALLS_PER_MIN; i++)
      expect(await qualify(w)).toBe("not_referred");
    const r = await send(w, QUALIFY, { event: "published_artifact" });
    expect(r.status).toBe(429);
    expect(await body(r)).toEqual({ error: "rate_limited" });
  });
});
