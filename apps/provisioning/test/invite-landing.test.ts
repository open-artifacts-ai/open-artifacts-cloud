import { beforeEach, describe, expect, it } from "vitest";
import { handle as appHandle } from "../src/app.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/errors.js";
import type { Principal } from "../src/principal.js";
import { createInstall } from "../src/routes/create.js";
import {
  claimInvite,
  referralApi,
  releaseInviteClaim,
} from "../src/routes/referrals.js";
import { CLIENT_JS } from "../src/signup/client.js";
import {
  INVITE_PATH_RE,
  inviteLanding,
  validateInvitePublic,
} from "../src/signup/invite-landing.js";
import { ADMIN_P, ctx, db, fakeEnv, resetDb, SIGNUP } from "./fakes.js";

const NOW = 1_800_000_000_000;
const IP = { "cf-connecting-ip": "192.0.2.10" };

function envWith(over: Partial<Env> = {}) {
  return fakeEnv({
    REFERRAL_INVITES: "1",
    WELCOME_FROM: "noreply@mail.hosted.test",
    ...over,
  });
}

const call = (
  env: ReturnType<typeof fakeEnv>["env"],
  p: Principal,
  method: string,
  sub: string,
  body?: unknown,
) => referralApi(env, p, { method, sub, body: async () => body }, NOW);

async function createCode(env: ReturnType<typeof fakeEnv>["env"]) {
  const r = await call(env, ADMIN_P, "POST", "/create", {});
  return (r.body as { code: string }).code;
}

const appCall = (
  e: ReturnType<typeof fakeEnv>,
  url: string,
  init: RequestInit = {},
) => {
  const h = new Headers(init.headers);
  for (const [k, v] of Object.entries(IP)) if (!h.has(k)) h.set(k, v);
  return appHandle(new Request(url, { ...init, headers: h }), e.env, ctx());
};

beforeEach(resetDb);

// --- INVITE_PATH_RE ---
describe("INVITE_PATH_RE", () => {
  it("matches /i/<code>", () => {
    const m = INVITE_PATH_RE.exec("/i/OA-1234-5678-9ABC-DEF0");
    expect(m).not.toBeNull();
    expect(m?.[1]).toBe("OA-1234-5678-9ABC-DEF0");
  });
  it("matches /invite/<code>", () => {
    const m = INVITE_PATH_RE.exec("/invite/OA-1234-5678-9ABC-DEF0");
    expect(m).not.toBeNull();
    expect(m?.[1]).toBe("OA-1234-5678-9ABC-DEF0");
  });
  it("does not match /i/ without code", () => {
    expect(INVITE_PATH_RE.exec("/i/")).toBeNull();
  });
  it("does not match /invitations/<code>", () => {
    expect(INVITE_PATH_RE.exec("/invitations/OA-1234")).toBeNull();
  });
});

// --- inviteLanding (unit) ---
describe("inviteLanding", () => {
  it("returns 404 when REFERRAL_INVITES is not 1", async () => {
    const { env } = fakeEnv();
    const r = await inviteLanding(env, "OA-FAKE-CODE");
    expect(r.status).toBe(404);
  });

  it("returns valid page HTML with inviter name for a pending code", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    const r = await inviteLanding(env, code);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("sent you 2 free months");
    expect(html).toContain("This invite skips the waitlist.");
    expect(html).toContain(code);
    expect(html).toContain("Continue with Google");
    expect(r.headers.get("content-security-policy")).toBeTruthy();
  });

  it("HTML-escapes inviter name to prevent XSS", async () => {
    const { env } = envWith();
    const xssP: Principal = {
      ...ADMIN_P,
      label: '<script>alert("xss")</script>',
      email: '<script>alert("xss")</script>@evil.test',
    };
    const r = await call(env, xssP, "POST", "/create", {});
    const code = (r.body as { code: string }).code;
    const page = await inviteLanding(env, code);
    const html = await page.text();
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain("&lt;script&gt;");
  });

  it("does not leak inviter email in the landing page", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    const page = await inviteLanding(env, code);
    const html = await page.text();
    expect(html).not.toContain("me@example.com");
  });

  it("returns invalid page for a claimed code", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    await claimInvite(
      db,
      { code, inviteeSub: "s1", inviteeEmail: "s1@other.test" },
      NOW,
    );
    const r = await inviteLanding(env, code);
    const html = await r.text();
    expect(html).toContain("isn't active");
    expect(html).toContain("Join the waitlist");
  });

  it("returns invalid page for a revoked code", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    await call(env, ADMIN_P, "POST", "/revoke", { code });
    const r = await inviteLanding(env, code);
    const html = await r.text();
    expect(html).toContain("isn't active");
  });

  it("returns invalid page for a nonexistent code", async () => {
    const { env } = envWith();
    const r = await inviteLanding(env, "OA-DOES-NOT-EXIST");
    const html = await r.text();
    expect(html).toContain("isn't active");
  });

  it("valid page includes light and dark CSS tokens", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    const r = await inviteLanding(env, code);
    const html = await r.text();
    expect(html).toContain("color-scheme:light");
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).not.toMatch(/[–—]|&mdash;/);
    expect(html).not.toMatch(/\sstyle="/);
  });
});

// --- validateInvitePublic (unit) ---
describe("validateInvitePublic", () => {
  it("returns 404 when REFERRAL_INVITES is not 1", async () => {
    const { env } = fakeEnv();
    const r = await validateInvitePublic(env, "FAKE");
    expect(r.status).toBe(404);
  });

  it("returns inviterName for a valid code", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    const r = await validateInvitePublic(env, code);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { inviterName: string };
    expect(body.inviterName).toBeTruthy();
  });

  it("returns 404 for an invalid code", async () => {
    const { env } = envWith();
    const r = await validateInvitePublic(env, "FAKE-CODE");
    expect(r.status).toBe(404);
  });

  it("does not leak inviter email in the response", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    const r = await validateInvitePublic(env, code);
    const text = await r.text();
    expect(text).not.toContain("me@example.com");
  });
});

// --- Signup host routes (integration via appHandle) ---
describe("signup host /i/:code route", () => {
  it("serves the invite landing page at /i/:code on signup host with its own CSP", async () => {
    const e = envWith();
    const code = await createCode(e.env);
    const r = await appCall(e, `${SIGNUP}/i/${code}`);
    expect(r.status).toBe(200);
    const csp = r.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).not.toContain("style-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("font-src 'self'");
    const html = await r.text();
    expect(html).toContain("sent you 2 free months");
    expect(html).toContain(code);
  });

  it("returns 404 for /i/:code when REFERRAL_INVITES is off", async () => {
    const e = fakeEnv();
    const r = await appCall(e, `${SIGNUP}/i/OA-FAKE-CODE`);
    expect(r.status).toBe(404);
  });

  it("serves the validation endpoint at /api/v1/referrals/validate/:code on signup host", async () => {
    const e = envWith();
    const code = await createCode(e.env);
    const r = await appCall(e, `${SIGNUP}/api/v1/referrals/validate/${code}`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { inviterName: string };
    expect(body.inviterName).toBeTruthy();
  });

  it("returns 404 for validation endpoint when REFERRAL_INVITES is off", async () => {
    const e = fakeEnv();
    const r = await appCall(e, `${SIGNUP}/api/v1/referrals/validate/OA-FAKE`);
    expect(r.status).toBe(404);
  });

  it("returns 404 for validation endpoint with invalid code", async () => {
    const e = envWith();
    const r = await appCall(e, `${SIGNUP}/api/v1/referrals/validate/BAD-CODE`);
    expect(r.status).toBe(404);
  });
});

// --- Waitlist-skip gate integration ---
describe("waitlist-skip gate with invite code", () => {
  it("claimInvite prevents self-referral", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    const result = await claimInvite(
      db,
      { code, inviteeSub: ADMIN_P.sub ?? "", inviteeEmail: "me@example.com" },
      NOW,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("self_referral");
  });

  it("claimInvite prevents reuse of a code", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    const r1 = await claimInvite(
      db,
      { code, inviteeSub: "first", inviteeEmail: "first@a.test" },
      NOW,
    );
    expect(r1.ok).toBe(true);
    const r2 = await claimInvite(
      db,
      { code, inviteeSub: "second", inviteeEmail: "second@b.test" },
      NOW,
    );
    expect(r2.ok).toBe(false);
  });

  it("claimInvite rejects already-claimed invitee sub", async () => {
    const { env } = envWith();
    const c1 = await createCode(env);
    const c2 = await createCode(env);
    await claimInvite(
      db,
      { code: c1, inviteeSub: "dup", inviteeEmail: "dup@x.test" },
      NOW,
    );
    const r2 = await claimInvite(
      db,
      { code: c2, inviteeSub: "dup", inviteeEmail: "dup@x.test" },
      NOW,
    );
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toBe("already_claimed");
  });

  it("claimInvite records the claim on success", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    const result = await claimInvite(
      db,
      { code, inviteeSub: "new-user", inviteeEmail: "new@other.test" },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.inviterSub).toBe(ADMIN_P.sub);
      expect(result.claimId).toBeGreaterThan(0);
    }
    const invite = await db
      .prepare("SELECT status FROM referral_invites WHERE code = ?1")
      .bind(code)
      .first<{ status: string }>();
    expect(invite?.status).toBe("claimed");
  });

  it("end-to-end createInstall: failed Turnstile or reserved slug does NOT burn the invite code, then valid create succeeds and claims it", async () => {
    const e = envWith({ SIGNUPS_ENABLED: "invite" });
    const code = await createCode(e.env);
    const invitee: Principal = {
      kind: "user",
      sub: "g-invitee-1",
      email: "friend@gmail.com",
      label: "Friend One",
      actorKey: "user:g-invitee-1",
      rateKey: "user:g-invitee-1",
      scopes: [],
    };

    const runCreate = (
      p: Principal,
      inviteCode: string | undefined,
      body: Record<string, unknown>,
    ) =>
      createInstall({
        env: e.env,
        ctx: ctx(),
        principal: p,
        route: "R4",
        reach: "own",
        surface: {
          kind: "http",
          client: {
            ip: "192.0.2.10",
            host: "signup.hosted.test",
            inviteCode,
          },
        },
        input: { params: {}, query: {}, body },
      });

    // 1. Without invite code -> rejected with not_invited
    await expect(
      runCreate(invitee, undefined, {
        requestId: "req-no-code-0000000001",
        slug: "friend-one",
        turnstile: "tok",
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "not_invited" },
    });

    // 2. With valid invite code but missing Turnstile -> fails WITHOUT burning code
    await expect(
      runCreate(invitee, code, {
        requestId: "req-no-ts-000000000002",
        slug: "friend-one",
      }),
    ).rejects.toMatchObject({ code: "turnstile_failed" });
    const afterTs = await db
      .prepare("SELECT status FROM referral_invites WHERE code = ?1")
      .bind(code)
      .first<{ status: string }>();
    expect(afterTs?.status).toBe("pending");

    // 3. With valid invite code but reserved slug -> fails WITHOUT burning code
    await expect(
      runCreate(invitee, code, {
        requestId: "req-bad-slug-000000003",
        slug: "rl-friend",
        turnstile: "tok",
      }),
    ).rejects.toMatchObject({ code: "slug_reserved" });
    const afterSlug = await db
      .prepare("SELECT status FROM referral_invites WHERE code = ?1")
      .bind(code)
      .first<{ status: string }>();
    expect(afterSlug?.status).toBe("pending");

    // 4. Self-referral rejected WITHOUT burning code
    const inviterAsUser: Principal = {
      kind: "user",
      sub: ADMIN_P.sub,
      email: "me@gmail.com",
      label: "Inviter",
      actorKey: `user:${ADMIN_P.sub}`,
      rateKey: `user:${ADMIN_P.sub}`,
      scopes: [],
    };
    await expect(
      runCreate(inviterAsUser, code, {
        requestId: "req-self-ref-000000004",
        slug: "inviter-own",
        turnstile: "tok",
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "not_invited" },
    });
    const afterSelf = await db
      .prepare("SELECT status FROM referral_invites WHERE code = ?1")
      .bind(code)
      .first<{ status: string }>();
    expect(afterSelf?.status).toBe("pending");

    // 5. Valid invite + Turnstile + slug -> 202 Accepted & claims invite
    const ok = await runCreate(invitee, code, {
      requestId: "req-valid-000000000005",
      slug: "friend-one",
      turnstile: "tok",
    });
    expect(ok.status).toBe(202);
    const afterOk = await db
      .prepare("SELECT status FROM referral_invites WHERE code = ?1")
      .bind(code)
      .first<{ status: string }>();
    expect(afterOk?.status).toBe("claimed");

    // 6. Second user attempting to reuse the claimed code -> rejected
    const secondInvitee: Principal = {
      kind: "user",
      sub: "g-invitee-2",
      email: "second@gmail.com",
      label: "Friend Two",
      actorKey: "user:g-invitee-2",
      rateKey: "user:g-invitee-2",
      scopes: [],
    };
    await expect(
      runCreate(secondInvitee, code, {
        requestId: "req-reuse-000000000006",
        slug: "friend-two",
        turnstile: "tok",
      }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it("releaseInviteClaim rolls back a freshly claimed invite cleanly", async () => {
    const { env } = envWith();
    const code = await createCode(env);
    const claimed = await claimInvite(
      db,
      { code, inviteeSub: "rollback-u", inviteeEmail: "rb@other.test" },
      NOW,
    );
    expect(claimed.ok).toBe(true);
    await releaseInviteClaim(db, code, "rollback-u", NOW + 1);
    const invite = await db
      .prepare("SELECT status FROM referral_invites WHERE code = ?1")
      .bind(code)
      .first<{ status: string }>();
    expect(invite?.status).toBe("pending");
    const claimRow = await db
      .prepare("SELECT 1 FROM referral_claims WHERE code = ?1")
      .bind(code)
      .first();
    expect(claimRow).toBeNull();
  });

  it("signup client gates invite bypass on referralInvites config and clears invalid codes on 403", () => {
    expect(CLIENT_JS).toContain("S.cfg.referralInvites && S.inviteCode");
    expect(CLIENT_JS).toContain('sessionStorage.removeItem("oa_invite")');
  });
});
