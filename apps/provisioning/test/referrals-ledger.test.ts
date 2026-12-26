import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import type { Principal } from "../src/principal.js";
import {
  claimInvite,
  creditEarnedEmail,
  flushReferralCredits,
  qualifyReferral,
  referralApi,
  releaseInviteClaim,
} from "../src/routes/referrals.js";
import { ADMIN_P, db, fakeEnv, resetDb, userP } from "./fakes.js";

const NOW = 1_800_000_000_000;

const call = (
  env: Env,
  p: Principal,
  method: string,
  sub: string,
  body?: unknown,
) => referralApi(env, p, { method, sub, body: async () => body }, NOW);

const on = (over: Partial<Env> = {}) =>
  fakeEnv({ REFERRAL_INVITES: "1", ...over }).env;

const create = async (env: Env, p: Principal = ADMIN_P) =>
  (await call(env, p, "POST", "/create", {})).body as { code: string };

const claim = async (env: Env, sub = "sub-new", email = "new@gmail.com") => {
  const { code } = await create(env);
  return claimInvite(db, { code, inviteeSub: sub, inviteeEmail: email }, NOW);
};

const rows = async (table: string) =>
  (await db.prepare(`SELECT * FROM ${table}`).all()).results;

const install = (id: string, ownerSub: string, deletedAt: number | null) =>
  db
    .prepare(
      "INSERT INTO install_lifecycle (install_id, source, owner_sub, deleted_at, purge_at, created_at, updated_at) VALUES (?1, 'self-serve', ?2, ?3, ?3, 1, 1)",
    )
    .bind(id, ownerSub, deletedAt)
    .run();

const billing = (answer: unknown) => {
  const creditReferral = vi.fn(async () => answer);
  return {
    creditReferral,
    rpc: { creditReferral } as unknown as NonNullable<Env["BILLING"]>,
  };
};

const by = { actor: "system:referral-gate" as const };

beforeEach(resetDb);

describe("quota", () => {
  it("never passes 6 under concurrent creates", async () => {
    const env = on();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(env, ADMIN_P, "POST", "/create", {}),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(6);
    expect(await rows("referral_invites")).toHaveLength(6);
  });
});

describe("admin grants", () => {
  const owner = userP();
  const grant = (env: Env, p: Principal, amount: unknown) =>
    call(env, p, "POST", "/grant", { ownerSub: owner.sub, amount });

  it("adds invites to one owner and audits it", async () => {
    const env = on();
    await create(env, owner);
    const r = await grant(env, ADMIN_P, 2);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ quota: { max: 8, used: 1, left: 7 } });
    const audit = await db
      .prepare("SELECT 1 FROM admin_audit WHERE action = 'referral.grant'")
      .first();
    expect(audit).not.toBeNull();
  });

  it("refuses a user, a bad amount and an unknown owner", async () => {
    const env = on();
    expect((await grant(env, owner, 2)).status).toBe(403);
    expect((await grant(env, ADMIN_P, 2)).status).toBe(404);
    await create(env, owner);
    for (const amount of [0, -1, 1.5, 101, "2"])
      expect((await grant(env, ADMIN_P, amount)).status).toBe(400);
    expect(await rows("referral_quota_grants")).toHaveLength(0);
  });

  it("is 404 and writes nothing when off", async () => {
    const env = fakeEnv().env;
    expect((await grant(env, ADMIN_P, 2)).status).toBe(404);
    expect(await rows("referral_quota_grants")).toHaveLength(0);
  });
});

describe("one reward per new person", () => {
  it("refuses someone who had a workspace before, even deleted", async () => {
    const env = on();
    await install("iold00000001", "sub-back", 5);
    expect(await claim(env, "sub-back")).toEqual({
      ok: false,
      error: "already_claimed",
    });
  });
});

describe("invitee's extra month", () => {
  it("is banked at signup at the Solo price, and undone with the claim", async () => {
    const env = on();
    const c = await claim(env);
    expect(c.ok).toBe(true);
    expect(await rows("referral_invitee_credits")).toMatchObject([
      { owner_sub: "sub-new", amount_cents: 500, status: "banked" },
    ]);
    const code = (await rows("referral_claims"))[0]?.code as string;
    await releaseInviteClaim(db, code, "sub-new", NOW);
    expect(await rows("referral_invitee_credits")).toHaveLength(0);
    expect(await rows("referral_claims")).toHaveLength(0);
  });
});

describe("inviter's month", () => {
  it("is one Solo month", async () => {
    const env = on();
    await claim(env);
    await qualifyReferral(env, "sub-new", "published_artifact", NOW, by);
    expect(await rows("referral_credits")).toMatchObject([
      { amount_cents: 500 },
    ]);
  });

  it("email says what the invitee did", () => {
    const base = {
      from: "n@x.test",
      to: "o@x.test",
      inviteeName: "Sam",
      monthsBanked: 1,
      invitesLeft: 4,
    };
    const agent = creditEarnedEmail({ ...base, event: "connected_agent" });
    expect(agent.text).toContain("connected an agent");
    expect(agent.text).not.toContain("published");
    expect(agent.text).toContain("1 free month banked");
  });
});

describe("Stripe credit", () => {
  const seed = async (env: Env) => {
    await claim(env);
    await qualifyReferral(env, "sub-new", "published_artifact", NOW, by);
    const owner = (await rows("referral_credits"))[0]?.owner_sub as string;
    await install("ilive0000001", owner, null);
    await install("inew00000001", "sub-new", null);
  };

  it("applies banked months once billing takes them", async () => {
    await seed(on());
    const b = billing({ ok: true, transactionId: "cbtxn_1" });
    const env = on({ BILLING: b.rpc });
    expect(await flushReferralCredits(env, NOW)).toBe(2);
    expect(await flushReferralCredits(env, NOW)).toBe(0);
    expect(b.creditReferral).toHaveBeenCalledTimes(2);
    expect(b.creditReferral).toHaveBeenCalledWith(
      "ilive0000001",
      500,
      expect.stringMatching(/^earned-\d+$/),
    );
    expect(b.creditReferral).toHaveBeenCalledWith(
      "inew00000001",
      500,
      expect.stringMatching(/^welcome-\d+$/),
    );
    for (const t of ["referral_credits", "referral_invitee_credits"])
      expect(await rows(t)).toMatchObject([
        { status: "applied", stripe_credit_id: "cbtxn_1", applied_at: NOW },
      ]);
  });

  it("stays banked while there is no subscription", async () => {
    await seed(on());
    const b = billing({ ok: false, error: "not_subscribed" });
    expect(await flushReferralCredits(on({ BILLING: b.rpc }), NOW)).toBe(0);
    expect(await rows("referral_credits")).toMatchObject([
      { status: "banked" },
    ]);
  });

  it("calls nothing when off", async () => {
    await seed(on());
    const b = billing({ ok: true, transactionId: "cbtxn_1" });
    const env = fakeEnv({ BILLING: b.rpc }).env;
    expect(await flushReferralCredits(env, NOW)).toBe(0);
    expect(b.creditReferral).not.toHaveBeenCalled();
  });
});

describe("live tier", () => {
  const seed = async (env: Env) => {
    await claim(env);
    await install("iown00000002", ADMIN_P.sub as string, null);
    await install("iown00000001", ADMIN_P.sub as string, null);
  };
  /** Billing says `team` for the listed installs, solo for the rest. */
  const tiers = (team: string[], answer: unknown) => {
    const b = billing(answer);
    const tiersOf = async (ids: string[]) => ({
      ok: true,
      tiers: Object.fromEntries(
        ids.map((id) => [
          id,
          { tier: team.includes(id) ? "team" : "solo", status: "active" },
        ]),
      ),
    });
    return {
      ...b,
      rpc: {
        creditReferral: b.creditReferral,
        tiersOf,
      } as unknown as NonNullable<Env["BILLING"]>,
    };
  };
  const qualify = (env: Env) =>
    qualifyReferral(env, "sub-new", "published_artifact", NOW, by);
  const ok = { ok: true, transactionId: "cbtxn_1" };
  const banked = { ok: false, error: "not_subscribed" };

  it("credits an upgraded Team owner 1000 cents", async () => {
    await seed(on());
    const b = tiers(["iown00000002"], banked);
    await qualify(on({ BILLING: b.rpc }));
    expect(await rows("referral_credits")).toMatchObject([
      { amount_cents: 1000, status: "banked" },
    ]);
  });

  it("applies a month banked on Solo at the Team price after an upgrade", async () => {
    await seed(on());
    await qualify(on());
    const b = tiers(["iown00000002"], ok);
    await flushReferralCredits(
      on({ BILLING: b.rpc }),
      NOW,
      ADMIN_P.sub as string,
    );
    expect(b.creditReferral).toHaveBeenCalledWith(
      "iown00000002",
      1000,
      expect.stringMatching(/^earned-/),
    );
    expect(await rows("referral_credits")).toMatchObject([
      { amount_cents: 1000, status: "applied" },
    ]);
  });

  it("tries installs in a fixed order", async () => {
    await seed(on());
    await qualify(on());
    const b = billing(banked);
    await flushReferralCredits(
      on({ BILLING: b.rpc }),
      NOW,
      ADMIN_P.sub as string,
    );
    const called = b.creditReferral.mock.calls.map((c) => (c as unknown[])[0]);
    expect(called).toEqual(["iown00000001", "iown00000002"]);
  });
});

describe("fail closed", () => {
  it("qualifyReferral writes nothing when off", async () => {
    await claim(on());
    const r = await qualifyReferral(
      fakeEnv().env,
      "sub-new",
      "published_artifact",
      NOW,
      by,
    );
    expect(r).toEqual({ result: "not_referred" });
    expect(await rows("referral_claims")).toMatchObject([{ status: "joined" }]);
    expect(await rows("referral_credits")).toHaveLength(0);
  });
});

describe("self-referral by email", () => {
  it("refuses the inviter's own address under another sub", async () => {
    const env = on();
    const { code } = await create(env);
    expect(
      await claimInvite(
        db,
        {
          code,
          inviteeSub: "sub-second",
          inviteeEmail: ` ${(ADMIN_P.email as string).toUpperCase()} `,
        },
        NOW,
      ),
    ).toEqual({ ok: false, error: "self_referral" });
  });
});

describe("ledger dates", () => {
  it("lists applied_at", async () => {
    const env = on();
    await claim(env);
    await qualifyReferral(env, "sub-new", "published_artifact", NOW, by);
    const r = await call(env, ADMIN_P, "GET", "/");
    expect((r.body as { credits: object[] }).credits[0]).toHaveProperty(
      "applied_at",
      null,
    );
  });
});
