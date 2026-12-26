import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import type { Principal } from "../src/principal.js";
import {
  claimInvite,
  creditEarnedEmail,
  issueCredit,
  qualifyClaim,
  REFERRAL_PATH_RE,
  referralApi,
  validateInviteCode,
} from "../src/routes/referrals.js";
import { ADMIN_P, db, fakeEnv, resetDb, userP } from "./fakes.js";

const NOW = 1_800_000_000_000;

type Sent = {
  from: { email: string; name: string };
  replyTo: string;
  to: string;
  subject: string;
  text: string;
  html: string;
};

function mailer(fail?: Error) {
  const sent: Sent[] = [];
  const rpc = {
    async send(m: Sent) {
      if (fail) throw fail;
      sent.push(m);
      return { messageId: "m1" };
    },
  } as unknown as SendEmail;
  return { sent, rpc };
}

const envWith = (over: Partial<Env> = {}) => {
  const m = mailer();
  return {
    ...fakeEnv({
      REFERRAL_INVITES: "1",
      WELCOME_EMAIL: m.rpc,
      WELCOME_FROM: "noreply@mail.hosted.test",
      ...over,
    }),
    mailer: m,
  };
};

const call = (
  env: ReturnType<typeof envWith>["env"],
  p: Principal,
  method: string,
  sub: string,
  body?: unknown,
) => referralApi(env, p, { method, sub, body: async () => body }, NOW);

beforeEach(resetDb);

// --- Feature gate ---
describe("feature gate (REFERRAL_INVITES)", () => {
  it("returns 404 when REFERRAL_INVITES is not set", async () => {
    const { env } = fakeEnv();
    const r = await call(env, ADMIN_P, "GET", "/");
    expect(r.status).toBe(404);
  });

  it("returns 404 when REFERRAL_INVITES is 0", async () => {
    const { env } = fakeEnv({ REFERRAL_INVITES: "0" } as Partial<Env>);
    const r = await call(env, ADMIN_P, "GET", "/");
    expect(r.status).toBe(404);
  });

  it("works when REFERRAL_INVITES is 1", async () => {
    const { env } = envWith();
    const r = await call(env, ADMIN_P, "GET", "/");
    expect(r.status).toBe(200);
  });
});

// --- REFERRAL_PATH_RE ---
describe("REFERRAL_PATH_RE", () => {
  it("matches /api/v1/referrals", () => {
    expect(REFERRAL_PATH_RE.test("/api/v1/referrals")).toBe(true);
    expect(REFERRAL_PATH_RE.test("/api/v1/referrals/create")).toBe(true);
    expect(
      REFERRAL_PATH_RE.test("/api/v1/referrals/validate/OA-1234-5678"),
    ).toBe(true);
  });
  it("does not match other paths", () => {
    expect(REFERRAL_PATH_RE.test("/api/v1/beta")).toBe(false);
    expect(REFERRAL_PATH_RE.test("/api/v1/referrals-extra")).toBe(false);
  });
});

// --- Create invite ---
describe("create invite", () => {
  it("creates a code-only invite", async () => {
    const { env } = envWith();
    const r = await call(env, ADMIN_P, "POST", "/create", {});
    expect(r.status).toBe(201);
    const body = r.body as {
      code: string;
      quota: { used: number; left: number };
    };
    expect(body.code).toMatch(
      /^OA-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/,
    );
    expect(body.quota.used).toBe(1);
    expect(body.quota.left).toBe(5);
  });

  it("creates an email invite and sends an email", async () => {
    const e = envWith();
    const r = await call(e.env, ADMIN_P, "POST", "/create", {
      email: "friend@acme.test",
    });
    expect(r.status).toBe(201);
    const body = r.body as { code: string; email: string };
    expect(body.email).toBe("friend@acme.test");
    expect(e.mailer.sent).toHaveLength(1);
    expect(e.mailer.sent[0].to).toBe("friend@acme.test");
    expect(e.mailer.sent[0].subject).toContain("invited you to Open Artifacts");
  });

  it("enforces quota of 6", async () => {
    const { env } = envWith();
    for (let i = 0; i < 6; i++) {
      const r = await call(env, ADMIN_P, "POST", "/create", {});
      expect(r.status).toBe(201);
    }
    const r7 = await call(env, ADMIN_P, "POST", "/create", {});
    expect(r7.status).toBeGreaterThanOrEqual(400);
    expect((r7.body as { error: string }).error).toBe("signup_limit");
  });

  it("prevents self-invite", async () => {
    const { env } = envWith();
    const r = await call(env, ADMIN_P, "POST", "/create", {
      email: "me@example.com",
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((r.body as { error: string }).error).toBe("invalid_input");
  });

  it("prevents duplicate email invite", async () => {
    const { env } = envWith();
    await call(env, ADMIN_P, "POST", "/create", { email: "dup@acme.test" });
    const r2 = await call(env, ADMIN_P, "POST", "/create", {
      email: "dup@acme.test",
    });
    expect(r2.status).toBeGreaterThanOrEqual(400);
  });

  it("validates email format", async () => {
    const { env } = envWith();
    const r = await call(env, ADMIN_P, "POST", "/create", {
      email: "not-an-email",
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
  });

  it("rejects principals without sub", async () => {
    const { env } = envWith();
    const noSub: Principal = { ...ADMIN_P, sub: undefined };
    const r = await call(env, noSub, "POST", "/create", {});
    expect(r.status).toBe(403);
  });
});

// --- Revoke ---
describe("revoke invite", () => {
  it("revokes an unused pending invite and restores quota", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;

    const rev = await call(env, ADMIN_P, "POST", "/revoke", { code });
    expect(rev.status).toBe(200);
    const body = rev.body as { ok: boolean; quota: { left: number } };
    expect(body.ok).toBe(true);
    expect(body.quota.left).toBe(6);
  });

  it("cannot revoke a claimed invite", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;

    await claimInvite(
      db,
      { code, inviteeSub: "s1", inviteeEmail: "s1@other.test" },
      NOW,
    );

    const rev = await call(env, ADMIN_P, "POST", "/revoke", { code });
    expect(rev.status).toBeGreaterThanOrEqual(400);
  });

  it("cannot revoke someone else's invite", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;

    const other = userP("other-sub", "other@acme.test");
    const rev = await call(env, other, "POST", "/revoke", { code });
    expect(rev.status).toBeGreaterThanOrEqual(400);
  });
});

// --- List ---
describe("list invites", () => {
  it("returns all invites, claims, credits and quota", async () => {
    const { env } = envWith();
    await call(env, ADMIN_P, "POST", "/create", {});
    await call(env, ADMIN_P, "POST", "/create", { email: "a@b.test" });

    const r = await call(env, ADMIN_P, "GET", "/");
    expect(r.status).toBe(200);
    const body = r.body as {
      invites: unknown[];
      claims: unknown[];
      credits: unknown[];
      quota: { max: number; used: number; left: number };
    };
    expect(body.invites).toHaveLength(2);
    expect(body.quota.max).toBe(6);
    expect(body.quota.used).toBe(2);
    expect(body.quota.left).toBe(4);
  });
});

// --- Claim ---
describe("claimInvite", () => {
  it("claims a pending invite", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;

    const result = await claimInvite(
      db,
      { code, inviteeSub: "invitee1", inviteeEmail: "invitee1@other.test" },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.inviterSub).toBe(ADMIN_P.sub);
      expect(result.claimId).toBeGreaterThan(0);
    }
  });

  it("prevents self-referral", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;

    const result = await claimInvite(
      db,
      { code, inviteeSub: ADMIN_P.sub ?? "", inviteeEmail: "me@example.com" },
      NOW,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("self_referral");
  });

  it("prevents duplicate claim (same invitee sub)", async () => {
    const { env } = envWith();
    const cr1 = await call(env, ADMIN_P, "POST", "/create", {});
    const cr2 = await call(env, ADMIN_P, "POST", "/create", {});
    const code1 = (cr1.body as { code: string }).code;
    const code2 = (cr2.body as { code: string }).code;

    await claimInvite(
      db,
      { code: code1, inviteeSub: "dup", inviteeEmail: "dup@x.test" },
      NOW,
    );
    const r2 = await claimInvite(
      db,
      { code: code2, inviteeSub: "dup", inviteeEmail: "dup@x.test" },
      NOW,
    );
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toBe("already_claimed");
  });

  it("prevents claiming a used code", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;

    await claimInvite(
      db,
      { code, inviteeSub: "first", inviteeEmail: "first@a.test" },
      NOW,
    );
    const r2 = await claimInvite(
      db,
      { code, inviteeSub: "second", inviteeEmail: "second@b.test" },
      NOW,
    );
    expect(r2.ok).toBe(false);
  });

  it("prevents claim with invalid code", async () => {
    const r = await claimInvite(
      db,
      { code: "FAKE-CODE", inviteeSub: "s1", inviteeEmail: "s1@t.test" },
      NOW,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_code");
  });

  it("enforces domain abuse limit (3 same-domain claims per inviter)", async () => {
    const { env } = envWith();
    for (let i = 0; i < 4; i++) {
      await call(env, ADMIN_P, "POST", "/create", {});
    }
    const invites = await db
      .prepare(
        "SELECT code FROM referral_invites WHERE owner_sub = ?1 ORDER BY created_at",
      )
      .bind(ADMIN_P.sub ?? "")
      .all<{ code: string }>();

    for (let i = 0; i < 3; i++) {
      const r = await claimInvite(
        db,
        {
          code: invites.results[i].code,
          inviteeSub: `dom${i}`,
          inviteeEmail: `user${i}@example.com`,
        },
        NOW,
      );
      expect(r.ok).toBe(true);
    }
    const r4 = await claimInvite(
      db,
      {
        code: invites.results[3].code,
        inviteeSub: "dom3",
        inviteeEmail: "user3@example.com",
      },
      NOW,
    );
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.error).toBe("domain_abuse");
  });

  it("concurrent claimInvite on the same code leaves only one claim", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;

    const [r1, r2] = await Promise.all([
      claimInvite(
        db,
        { code, inviteeSub: "race1", inviteeEmail: "race1@a.test" },
        NOW,
      ),
      claimInvite(
        db,
        { code, inviteeSub: "race2", inviteeEmail: "race2@b.test" },
        NOW,
      ),
    ]);
    expect([r1.ok, r2.ok].filter(Boolean)).toHaveLength(1);
    const cnt = await db
      .prepare("SELECT COUNT(*) AS cnt FROM referral_claims WHERE code = ?1")
      .bind(code)
      .first<{ cnt: number }>();
    expect(cnt?.cnt).toBe(1);
  });
});

// --- Qualify ---
describe("qualifyClaim", () => {
  it("qualifies a joined claim", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;
    await claimInvite(
      db,
      { code, inviteeSub: "q1", inviteeEmail: "q1@t.test" },
      NOW,
    );

    const r = await qualifyClaim(db, "q1", "published_artifact", NOW + 1000);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.inviterSub).toBe(ADMIN_P.sub);
      expect(r.inviteeEmail).toBe("q1@t.test");
    }
  });

  it("is idempotent (already qualified returns error)", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;
    await claimInvite(
      db,
      { code, inviteeSub: "q2", inviteeEmail: "q2@t.test" },
      NOW,
    );
    await qualifyClaim(db, "q2", "published_artifact", NOW + 1000);

    const r2 = await qualifyClaim(db, "q2", "published_artifact", NOW + 2000);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toBe("already_qualified");
  });

  it("returns error for unknown invitee", async () => {
    const r = await qualifyClaim(db, "nobody", "published_artifact", NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("no_claim");
  });
});

// --- Credit ---
describe("issueCredit", () => {
  it("issues a banked credit for solo tier", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;
    const claim = await claimInvite(
      db,
      { code, inviteeSub: "c1", inviteeEmail: "c1@t.test" },
      NOW,
    );
    if (!claim.ok) throw new Error("claim failed");

    const r = await issueCredit(
      db,
      ADMIN_P.sub ?? "",
      claim.claimId,
      "solo",
      NOW,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.creditId).toBeGreaterThan(0);

    const row = await db
      .prepare("SELECT * FROM referral_credits WHERE claim_id = ?1")
      .bind(claim.claimId)
      .first();
    expect(row).not.toBeNull();
    expect((row as Record<string, unknown>).amount_cents).toBe(500);
    expect((row as Record<string, unknown>).status).toBe("banked");
  });

  it("issues a team credit ($10)", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;
    const claim = await claimInvite(
      db,
      { code, inviteeSub: "c2", inviteeEmail: "c2@t.test" },
      NOW,
    );
    if (!claim.ok) throw new Error("claim failed");

    const r = await issueCredit(
      db,
      ADMIN_P.sub ?? "",
      claim.claimId,
      "team",
      NOW,
    );
    expect(r.ok).toBe(true);
    const row = await db
      .prepare("SELECT * FROM referral_credits WHERE claim_id = ?1")
      .bind(claim.claimId)
      .first();
    expect((row as Record<string, unknown>).amount_cents).toBe(1000);
  });

  it("is idempotent (duplicate credit for same claim fails)", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;
    const claim = await claimInvite(
      db,
      { code, inviteeSub: "c3", inviteeEmail: "c3@t.test" },
      NOW,
    );
    if (!claim.ok) throw new Error("claim failed");

    await issueCredit(db, ADMIN_P.sub ?? "", claim.claimId, "solo", NOW);
    const r2 = await issueCredit(
      db,
      ADMIN_P.sub ?? "",
      claim.claimId,
      "solo",
      NOW,
    );
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toBe("already_credited");
  });

  it("records stripe_credit_id when provided", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;
    const claim = await claimInvite(
      db,
      { code, inviteeSub: "c4", inviteeEmail: "c4@t.test" },
      NOW,
    );
    if (!claim.ok) throw new Error("claim failed");

    await issueCredit(
      db,
      ADMIN_P.sub ?? "",
      claim.claimId,
      "solo",
      NOW,
      "txn_123",
    );
    const row = await db
      .prepare("SELECT * FROM referral_credits WHERE claim_id = ?1")
      .bind(claim.claimId)
      .first();
    expect((row as Record<string, unknown>).stripe_credit_id).toBe("txn_123");
    expect((row as Record<string, unknown>).status).toBe("applied");
  });
});

// --- Validate invite code ---
describe("validateInviteCode", () => {
  it("validates a pending code", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;

    const r = await validateInviteCode(db, code);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.inviterName).toBeTruthy();
  });

  it("rejects an invalid code", async () => {
    const r = await validateInviteCode(db, "FAKE-CODE");
    expect(r.ok).toBe(false);
  });

  it("rejects a claimed code", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;
    await claimInvite(
      db,
      { code, inviteeSub: "v1", inviteeEmail: "v1@t.test" },
      NOW,
    );

    const r = await validateInviteCode(db, code);
    expect(r.ok).toBe(false);
  });
});

// --- Validate route (HTTP GET) ---
describe("validate route", () => {
  it("returns inviter name for valid code", async () => {
    const { env } = envWith();
    const cr = await call(env, ADMIN_P, "POST", "/create", {});
    const code = (cr.body as { code: string }).code;

    const r = await call(env, ADMIN_P, "GET", `/validate/${code}`);
    expect(r.status).toBe(200);
    expect((r.body as { inviterName: string }).inviterName).toBeTruthy();
  });

  it("returns 404 for invalid code", async () => {
    const { env } = envWith();
    const r = await call(env, ADMIN_P, "GET", "/validate/FAKE-CODE");
    expect(r.status).toBe(404);
  });
});

// --- Email templates ---
describe("email templates", () => {
  it("creditEarnedEmail has correct structure", () => {
    const email = creditEarnedEmail({
      from: "noreply@mail.test",
      to: "owner@acme.test",
      inviteeName: "Sam Rivera",
      monthsBanked: 2,
      invitesLeft: 4,
      event: "published_artifact",
    });
    expect(email.subject).toBe(
      "Sam Rivera joined Open Artifacts. You earned a free month.",
    );
    expect(email.text).toContain("Sam Rivera");
    expect(email.text).toContain("2 free months banked");
    expect(email.html).toContain("Sam Rivera");
    expect(email.to).toBe("owner@acme.test");
    expect(email.from.name).toBe("Open Artifacts");
  });
});

// --- Full flow: create -> claim -> qualify -> credit ---
describe("full referral flow", () => {
  it("end-to-end: invite, claim, qualify, credit", async () => {
    const { env } = envWith();

    const cr = await call(env, ADMIN_P, "POST", "/create", {
      email: "new@other.test",
    });
    expect(cr.status).toBe(201);
    const code = (cr.body as { code: string }).code;

    const claim = await claimInvite(
      db,
      { code, inviteeSub: "newuser", inviteeEmail: "new@other.test" },
      NOW,
    );
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;

    const qual = await qualifyClaim(
      db,
      "newuser",
      "published_artifact",
      NOW + 86400000,
    );
    expect(qual.ok).toBe(true);
    if (!qual.ok) return;

    const credit = await issueCredit(
      db,
      ADMIN_P.sub ?? "",
      qual.claimId,
      "solo",
      NOW + 86400000,
    );
    expect(credit.ok).toBe(true);

    const list = await call(env, ADMIN_P, "GET", "/");
    expect(list.status).toBe(200);
    const body = list.body as {
      invites: unknown[];
      claims: unknown[];
      credits: unknown[];
      quota: { used: number; left: number };
    };
    expect(body.invites).toHaveLength(1);
    expect(body.claims).toHaveLength(1);
    expect(body.credits).toHaveLength(1);
    expect(body.quota.used).toBe(1);
    expect(body.quota.left).toBe(5);
  });
});
