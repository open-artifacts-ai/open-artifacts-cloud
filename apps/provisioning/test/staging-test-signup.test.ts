import { beforeEach, describe, expect, it } from "vitest";
import { handle as appHandle } from "../src/app.js";
import { randomToken, sha256Hex } from "../src/auth/crypto.js";
import { csrfToken } from "../src/auth/csrf.js";
import { createSession, SESSION_COOKIE } from "../src/auth/session.js";
import {
  createSignupSession,
  SIGNUP_COOKIE,
} from "../src/auth/signup-session.js";
import { mintTestAdminSession } from "../src/auth/test-admin.js";
import type { Env } from "../src/env.js";
import type { ApiError } from "../src/errors.js";
import { isTestUser } from "../src/facts.js";
import {
  HANDOFF_KEY_PREFIX,
  HANDOFF_SESSION_HOST,
  HANDOFF_TTL_MS,
  mintStagingTestSignup,
  normalizeStagingTestEmail,
  redeemStagingTestHandoff,
  STAGING_TEST_HANDOFF_PATH,
  STAGING_TEST_SIGNUP_DOMAIN,
  STAGING_TEST_SIGNUP_MINT_ACTION,
  STAGING_TEST_SIGNUP_PATH,
  STAGING_TEST_SIGNUP_REDEEM_ACTION,
  stagingTestSignupSub,
} from "../src/routes/staging-test-signup.js";
import {
  ADMIN,
  ADMIN_P,
  API,
  ctx,
  db,
  fakeEnv,
  resetDb,
  SIGNUP,
} from "./fakes.js";

const IP = { "cf-connecting-ip": "192.0.2.42" };

beforeEach(async () => {
  await resetDb();
  await db.prepare("DELETE FROM sessions").run();
});

type E = ReturnType<typeof fakeEnv>;

function call(
  e: E,
  url: string,
  init: RequestInit = {},
  now?: () => number,
): Promise<Response> {
  const h = new Headers(init.headers);
  for (const [k, v] of Object.entries(IP)) if (!h.has(k)) h.set(k, v);
  return appHandle(
    new Request(url, { ...init, headers: h }),
    e.env,
    ctx(),
    now ? { now } : {},
  );
}

async function seedAdminHeaders(env: Env, now: number = Date.now()) {
  const { sid } = await createSession(
    env,
    { email: "me@example.com", sub: "123", authAt: now },
    now,
  );
  const csrf = await csrfToken(env, sid);
  return {
    sid,
    csrf,
    headers: {
      origin: ADMIN,
      "content-type": "application/json",
      cookie: `${SESSION_COOKIE}=${sid}`,
      "x-csrf-token": csrf,
    },
  };
}

const handoffRows = () =>
  db
    .prepare(
      "SELECT id_hash, host, email, sub, expires_at FROM sessions WHERE host = ?",
    )
    .bind(HANDOFF_SESSION_HOST)
    .all<{
      id_hash: string;
      host: string;
      email: string;
      sub: string;
      expires_at: number;
    }>()
    .then((r) => r.results);

const auditsByAction = (action: string) =>
  db
    .prepare("SELECT * FROM admin_audit WHERE action = ? ORDER BY id")
    .bind(action)
    .all<Record<string, unknown>>()
    .then((r) => r.results);

const errorCode = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;

const cookieVal = (res: Response, name: string) => {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return raw ? (raw.split(";")[0]?.slice(name.length + 1) ?? null) : null;
};

describe("staging test signup helpers", () => {
  it("normalizes and validates only @test.open-artifacts-staging.app addresses", () => {
    expect(
      normalizeStagingTestEmail(
        "  QA-01.User_2@TEST.OPEN-ARTIFACTS-STAGING.APP ",
      ),
    ).toBe("qa-01.user_2@test.open-artifacts-staging.app");
    expect(normalizeStagingTestEmail("a@test.open-artifacts-staging.app")).toBe(
      "a@test.open-artifacts-staging.app",
    );

    for (const bad of [
      "",
      "   ",
      "me@leourbina.com",
      "a@gmail.com",
      "foo@test.open-artifacts-staging.app.evil.com",
      "foo@sub.test.open-artifacts-staging.app",
      "@test.open-artifacts-staging.app",
      ".a@test.open-artifacts-staging.app",
      "a.@test.open-artifacts-staging.app",
      "a..b@test.open-artifacts-staging.app",
      "a b@test.open-artifacts-staging.app",
      `${"a".repeat(42)}@test.open-artifacts-staging.app`,
    ]) {
      expect(normalizeStagingTestEmail(bad), bad).toBeNull();
    }
  });

  it("derives a deterministic rl-test:<24-hex> subject that does not collide with isTestUser", async () => {
    const email = "qa-01@test.open-artifacts-staging.app";
    const sub1 = await stagingTestSignupSub(email);
    const sub2 = await stagingTestSignupSub(email);
    expect(sub1).toBe(sub2);
    expect(sub1).toMatch(/^rl-test:[0-9a-f]{24}$/);
    expect(
      isTestUser(
        {
          kind: "user",
          actorKey: `user:${sub1}`,
          rateKey: `user:${sub1}`,
          label: email,
          scopes: [],
          email,
          sub: sub1,
        },
        { OA_ENV: "staging" },
      ),
    ).toBe(false);
  });
});

describe("prod fail-closed (OA_ENV !== staging)", () => {
  it("POST mint returns 404 in prod even with a valid admin session, CSRF, and Origin; writes zero D1 rows", async () => {
    const e = fakeEnv({ OA_ENV: "prod" });
    const now = Date.now();
    const { headers } = await seedAdminHeaders(e.env, now);
    const beforeAudits = (await auditsByAction(STAGING_TEST_SIGNUP_MINT_ACTION))
      .length;

    const res = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        email: "qa-prod@test.open-artifacts-staging.app",
      }),
    });

    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("not_found");
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await handoffRows()).toHaveLength(0);
    expect((await auditsByAction(STAGING_TEST_SIGNUP_MINT_ACTION)).length).toBe(
      beforeAudits,
    );

    // Non-POST in prod also returns 404 (never 405).
    const getRes = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
      method: "GET",
    });
    expect(getRes.status).toBe(404);
  });

  it("GET redeem returns 404 in prod, sets zero cookies, and leaves D1 untouched", async () => {
    const e = fakeEnv({ OA_ENV: "prod" });
    const token = randomToken(32);
    const idHash = `${HANDOFF_KEY_PREFIX}${await sha256Hex(token)}`;
    const now = Date.now();
    const email = "qa-prod@test.open-artifacts-staging.app";
    // Seed a handoff row directly to prove prod never even touches or redeems it.
    await db
      .prepare(
        `INSERT INTO sessions (id_hash, kind, host, email, sub, auth_at, created_at, expires_at, hd)
         VALUES (?1, 'user', ?2, ?3, ?4, ?5, ?5, ?6, ?7)`,
      )
      .bind(
        idHash,
        HANDOFF_SESSION_HOST,
        email,
        await stagingTestSignupSub(email),
        now,
        now + HANDOFF_TTL_MS,
        STAGING_TEST_SIGNUP_DOMAIN,
      )
      .run();
    const beforeAudits = (
      await auditsByAction(STAGING_TEST_SIGNUP_REDEEM_ACTION)
    ).length;

    const res = await call(
      e,
      `${SIGNUP}${STAGING_TEST_HANDOFF_PATH}?t=${token}`,
      { method: "GET" },
    );
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("not_found");
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await handoffRows()).toHaveLength(1);
    expect(
      await db
        .prepare(
          "SELECT COUNT(*) AS n FROM sessions WHERE kind = 'user' AND host <> ?",
        )
        .bind(HANDOFF_SESSION_HOST)
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });
    expect(
      (await auditsByAction(STAGING_TEST_SIGNUP_REDEEM_ACTION)).length,
    ).toBe(beforeAudits);

    // Non-GET in prod also returns 404 (never 405).
    const postRes = await call(e, `${SIGNUP}${STAGING_TEST_HANDOFF_PATH}`, {
      method: "POST",
      headers: { origin: SIGNUP },
    });
    expect(postRes.status).toBe(404);
  });

  it("direct handler functions also fail closed when OA_ENV !== staging", async () => {
    const e = fakeEnv({ OA_ENV: "prod" });
    await expect(
      mintStagingTestSignup(
        e.env,
        ADMIN_P,
        { email: "qa-1@test.open-artifacts-staging.app" },
        "192.0.2.1",
      ),
    ).rejects.toMatchObject({ code: "not_found" } satisfies Partial<ApiError>);

    const redeemRes = await redeemStagingTestHandoff(
      new Request(`${SIGNUP}${STAGING_TEST_HANDOFF_PATH}?t=${randomToken(32)}`),
      e.env,
      "192.0.2.1",
    );
    expect(redeemRes.status).toBe(404);
  });
});

describe("wrong host and method enforcement (staging)", () => {
  it("mint on signup or api host returns 404; redeem on admin or api host returns 404", async () => {
    const e = fakeEnv({ OA_ENV: "staging" });
    const body = JSON.stringify({
      email: "qa-host@test.open-artifacts-staging.app",
    });

    const mintOnSignup = await call(e, `${SIGNUP}${STAGING_TEST_SIGNUP_PATH}`, {
      method: "POST",
      headers: { origin: SIGNUP, "content-type": "application/json" },
      body,
    });
    expect(mintOnSignup.status).toBe(404);

    for (const apiPath of [
      STAGING_TEST_SIGNUP_PATH,
      "/v1/staging/test-signup-session",
    ]) {
      const mintOnApi = await call(e, `${API}${apiPath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(mintOnApi.status, apiPath).toBe(404);
    }

    const tok = randomToken(32);
    const redeemOnAdmin = await call(
      e,
      `${ADMIN}${STAGING_TEST_HANDOFF_PATH}?t=${tok}`,
    );
    expect(redeemOnAdmin.status).toBe(404);

    const redeemOnApi = await call(
      e,
      `${API}${STAGING_TEST_HANDOFF_PATH}?t=${tok}`,
    );
    expect(redeemOnApi.status).toBe(404);
  });

  it("enforces 405 with Allow header for wrong methods on staging hosts", async () => {
    const e = fakeEnv({ OA_ENV: "staging" });

    const mintGet = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
      method: "GET",
    });
    expect(mintGet.status).toBe(405);
    expect(mintGet.headers.get("allow")).toBe("POST");

    const redeemPost = await call(e, `${SIGNUP}${STAGING_TEST_HANDOFF_PATH}`, {
      method: "POST",
      headers: { origin: SIGNUP },
    });
    expect(redeemPost.status).toBe(405);
    expect(redeemPost.headers.get("allow")).toBe("GET");
  });
});

describe("authn, CSRF, Origin, and principal enforcement on staging admin", () => {
  it("refuses unauthenticated, bearer auth, signup cookie, test-admin session, bad CSRF, bad Origin, and rate limit", async () => {
    const e = fakeEnv({ OA_ENV: "staging" });
    const now = Date.now();
    const payload = JSON.stringify({
      email: "qa-auth@test.open-artifacts-staging.app",
    });

    // Missing Origin -> 403 csrf_failed.
    const noOrigin = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    expect([noOrigin.status, await errorCode(noOrigin)]).toEqual([
      403,
      "csrf_failed",
    ]);

    // Wrong Origin -> 403 csrf_failed.
    for (const badOrigin of [SIGNUP, "https://evil.test"]) {
      const r = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
        method: "POST",
        headers: { origin: badOrigin, "content-type": "application/json" },
        body: payload,
      });
      expect([r.status, await errorCode(r)], badOrigin).toEqual([
        403,
        "csrf_failed",
      ]);
    }

    // Unauthenticated (valid Origin, no cookie) -> 401.
    const unauth = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
      method: "POST",
      headers: { origin: ADMIN, "content-type": "application/json" },
      body: payload,
    });
    expect([unauth.status, await errorCode(unauth)]).toEqual([
      401,
      "unauthenticated",
    ]);

    // Bearer header on admin host -> 401.
    const bearer = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
      method: "POST",
      headers: {
        origin: ADMIN,
        authorization: "Bearer oat_test",
        "content-type": "application/json",
      },
      body: payload,
    });
    expect(bearer.status).toBe(401);

    // Signup session cookie (non-admin) -> 401.
    const signupSid = await createSignupSession(
      e.env,
      {
        email: "qa-existing@test.open-artifacts-staging.app",
        sub: "rl-test:0123456789abcdef01234567",
        hd: STAGING_TEST_SIGNUP_DOMAIN,
        authAt: now,
      },
      now,
    );
    const withSignupCookie = await call(
      e,
      `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`,
      {
        method: "POST",
        headers: {
          origin: ADMIN,
          "content-type": "application/json",
          cookie: `${SIGNUP_COOKIE}=${signupSid}`,
          "x-csrf-token": await csrfToken(e.env, `signup\n${signupSid}`),
        },
        body: payload,
      },
    );
    expect([
      withSignupCookie.status,
      await errorCode(withSignupCookie),
    ]).toEqual([401, "unauthenticated"]);

    // Missing or wrong CSRF with valid admin cookie -> 403 csrf_failed.
    const { sid, csrf } = await seedAdminHeaders(e.env, now);
    for (const badCsrf of [undefined, "", `${csrf}x`, "wrong"]) {
      const r = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
        method: "POST",
        headers: {
          origin: ADMIN,
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${sid}`,
          ...(badCsrf === undefined ? {} : { "x-csrf-token": badCsrf }),
        },
        body: payload,
      });
      expect([r.status, await errorCode(r)], String(badCsrf)).toEqual([
        403,
        "csrf_failed",
      ]);
    }

    // Staging test-admin session (kind: "test-admin") -> 403 forbidden.
    const testAdmin = await mintTestAdminSession(e.env, now);
    const testAdminRes = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
      method: "POST",
      headers: {
        origin: ADMIN,
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${testAdmin.sid}`,
        "x-csrf-token": await csrfToken(e.env, testAdmin.sid),
      },
      body: payload,
    });
    expect([testAdminRes.status, await errorCode(testAdminRes)]).toEqual([
      403,
      "forbidden",
    ]);

    // Write rate limit -> 429.
    e.limits.RL_PV_WRITE.allow = false;
    const limited = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
      method: "POST",
      headers: {
        origin: ADMIN,
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${sid}`,
        "x-csrf-token": csrf,
      },
      body: payload,
    });
    expect([limited.status, await errorCode(limited)]).toEqual([
      429,
      "rate_limited",
    ]);

    expect(await handoffRows()).toHaveLength(0);
  });
});

describe("input validation on staging admin mint", () => {
  it("rejects non-throwaway domains, malformed emails, unknown keys, and non-string bodies with 400 and zero D1 writes", async () => {
    const e = fakeEnv({ OA_ENV: "staging" });
    const { headers } = await seedAdminHeaders(e.env);

    const badBodies: unknown[] = [
      {},
      { email: "" },
      { email: 123 },
      { email: "me@leourbina.com" },
      { email: "a@gmail.com" },
      { email: "foo@test.open-artifacts-staging.app.evil.com" },
      { email: "foo@sub.test.open-artifacts-staging.app" },
      { email: "foo..bar@test.open-artifacts-staging.app" },
      { email: "foo.@test.open-artifacts-staging.app" },
      { email: ".foo@test.open-artifacts-staging.app" },
      { email: "qa-1@test.open-artifacts-staging.app", extra: true },
    ];

    for (const body of badBodies) {
      const r = await call(e, `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      expect([r.status, await errorCode(r)], JSON.stringify(body)).toEqual([
        400,
        "invalid_input",
      ]);
    }

    expect(await handoffRows()).toHaveLength(0);
  });
});

describe("happy path, single-use replay protection, concurrency, expiry, and downstream signup APIs", () => {
  it("mints, redeems once into a working __Host-oa-signup session, audits without PII/token leaks, and works with /me, /signup, /signup/workspaces, and POST /installs", async () => {
    const e = fakeEnv({
      OA_ENV: "staging",
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "1",
    });
    const now = Date.now();
    const { headers } = await seedAdminHeaders(e.env, now);
    const targetEmail = "qa-flow-1@test.open-artifacts-staging.app";
    const expectedSub = await stagingTestSignupSub(targetEmail);

    // Seed an already-expired handoff row to verify opportunistic pruning only
    // removes expired handoffs and leaves live admin sessions untouched.
    await db
      .prepare(
        `INSERT INTO sessions (id_hash, kind, host, email, sub, auth_at, created_at, expires_at, hd)
         VALUES (?1, 'user', ?2, ?3, ?4, ?5, ?5, ?6, ?7)`,
      )
      .bind(
        `${HANDOFF_KEY_PREFIX}stale000`,
        HANDOFF_SESSION_HOST,
        targetEmail,
        expectedSub,
        now - 120_000,
        now - 1,
        STAGING_TEST_SIGNUP_DOMAIN,
      )
      .run();

    // 1. Mint handoff URL on staging admin.
    const mintRes = await call(
      e,
      `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ email: `  ${targetEmail.toUpperCase()}  ` }),
      },
      () => now,
    );

    expect(mintRes.status).toBe(201);
    expect(mintRes.headers.get("cache-control")).toBe("no-store");
    const minted = (await mintRes.json()) as {
      url: string;
      email: string;
      expiresAt: number;
    };
    expect(minted.email).toBe(targetEmail);
    expect(minted.expiresAt).toBe(now + HANDOFF_TTL_MS);

    const handoffUrl = new URL(minted.url);
    expect(handoffUrl.origin).toBe(SIGNUP);
    expect(handoffUrl.pathname).toBe(STAGING_TEST_HANDOFF_PATH);
    const token = handoffUrl.searchParams.get("t") ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Verify D1 stores ONLY sha256(token), pruned the stale handoff, and a
    // handoff token cannot be used directly as a __Host-oa-signup cookie.
    const rowsAfterMint = await handoffRows();
    expect(rowsAfterMint).toHaveLength(1);
    expect(rowsAfterMint[0]?.id_hash).toBe(
      `${HANDOFF_KEY_PREFIX}${await sha256Hex(token)}`,
    );
    expect(JSON.stringify(rowsAfterMint)).not.toContain(token);
    const directCookieRes = await call(e, `${SIGNUP}/api/v1/me`, {
      headers: { cookie: `${SIGNUP_COOKIE}=${token}` },
    });
    expect(directCookieRes.status).toBe(401);

    // Verify mint audit row: no raw target email and no raw token.
    const mintAudits = await auditsByAction(STAGING_TEST_SIGNUP_MINT_ACTION);
    const lastMintAudit = mintAudits[mintAudits.length - 1];
    expect(lastMintAudit).toMatchObject({
      actor_kind: "admin",
      actor_label: "me@example.com",
      outcome: "ok",
    });
    expect(lastMintAudit?.email_hmac).toMatch(/^[0-9a-f]{32}$/);
    const mintDetail = JSON.parse(String(lastMintAudit?.detail ?? "{}")) as {
      emailHmac?: string;
      sub?: string;
      expiresAt?: number;
    };
    expect(mintDetail).toEqual({
      emailHmac: lastMintAudit?.email_hmac,
      sub: expectedSub,
      expiresAt: now + HANDOFF_TTL_MS,
    });
    expect(JSON.stringify(lastMintAudit)).not.toContain(targetEmail);
    expect(JSON.stringify(lastMintAudit)).not.toContain(token);

    // 2. Redeem handoff URL on staging signup.
    const redeemRes = await call(e, minted.url, { method: "GET" }, () => now);
    expect(redeemRes.status).toBe(303);
    expect(redeemRes.headers.get("location")).toBe("/");
    expect(redeemRes.headers.get("cache-control")).toBe("no-store");
    expect(redeemRes.headers.get("referrer-policy")).toBe("no-referrer");

    const setCookies = redeemRes.headers.getSetCookie();
    expect(setCookies).toHaveLength(1);
    const rawCookie = setCookies[0] ?? "";
    expect(rawCookie).toMatch(
      /^__Host-oa-signup=[A-Za-z0-9_-]{43}; Max-Age=\d+; Path=\/; HttpOnly; Secure; SameSite=Strict$/,
    );
    expect(rawCookie.toLowerCase()).not.toContain("domain=");
    const signupSid = cookieVal(redeemRes, SIGNUP_COOKIE);
    expect(signupSid).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Handoff row is gone after atomic consumption.
    expect(await handoffRows()).toHaveLength(0);

    // Verify redeem audit row: no raw email and no raw token.
    const redeemAudits = await auditsByAction(
      STAGING_TEST_SIGNUP_REDEEM_ACTION,
    );
    const lastRedeemAudit = redeemAudits[redeemAudits.length - 1];
    expect(lastRedeemAudit).toMatchObject({
      actor_kind: "system",
      actor_label: "staging-test-signup",
      outcome: "ok",
    });
    expect(lastRedeemAudit?.email_hmac).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(String(lastRedeemAudit?.detail ?? "{}"))).toEqual({
      emailHmac: lastRedeemAudit?.email_hmac,
      sub: expectedSub,
    });
    expect(JSON.stringify(lastRedeemAudit)).not.toContain(targetEmail);
    expect(JSON.stringify(lastRedeemAudit)).not.toContain(token);

    // 3. Replay of the exact same handoff URL fails and sets NO cookie.
    const replayRes = await call(e, minted.url, { method: "GET" }, () => now);
    expect(replayRes.status).toBe(404);
    expect(replayRes.headers.getSetCookie()).toEqual([]);
    expect(replayRes.headers.get("cache-control")).toBe("no-store");
    expect(replayRes.headers.get("referrer-policy")).toBe("no-referrer");

    // 4. Resulting __Host-oa-signup cookie authenticates /me, /signup,
    // /signup/workspaces, and POST /installs on signup.<app>.
    const meRes = await call(e, `${SIGNUP}/api/v1/me`, {
      headers: { cookie: `${SIGNUP_COOKIE}=${signupSid}` },
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as {
      principal: string;
      email: string;
      csrf: string;
    };
    expect(meBody).toMatchObject({
      principal: "user",
      email: targetEmail,
    });
    expect(meBody.csrf).toBeTruthy();

    const statusRes = await call(e, `${SIGNUP}/api/v1/signup`, {
      headers: { cookie: `${SIGNUP_COOKIE}=${signupSid}` },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({ stage: "none", gate: "allowed" });

    const wsRes = await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
      headers: { cookie: `${SIGNUP_COOKIE}=${signupSid}` },
    });
    expect(wsRes.status).toBe(200);
    expect(await wsRes.json()).toEqual({ workspaces: [], canCreate: true });

    // Fixture rl-* slug is still refused (not an OIDC isTestUser).
    const rlSlugRes = await call(e, `${SIGNUP}/api/v1/installs`, {
      method: "POST",
      headers: {
        origin: SIGNUP,
        "content-type": "application/json",
        cookie: `${SIGNUP_COOKIE}=${signupSid}`,
        "x-csrf-token": meBody.csrf,
      },
      body: JSON.stringify({
        requestId: "qa-req-rl-000000000001",
        slug: "rl-blocked",
        turnstile: "tok",
      }),
    });
    expect([rlSlugRes.status, await errorCode(rlSlugRes)]).toEqual([
      400,
      "slug_reserved",
    ]);

    // Normal self-serve create succeeds (202 queued).
    const createRes = await call(e, `${SIGNUP}/api/v1/installs`, {
      method: "POST",
      headers: {
        origin: SIGNUP,
        "content-type": "application/json",
        cookie: `${SIGNUP_COOKIE}=${signupSid}`,
        "x-csrf-token": meBody.csrf,
      },
      body: JSON.stringify({
        requestId: "qa-req-ok-000000000001",
        slug: "qa-demo-ws",
        turnstile: "tok",
      }),
    });
    expect(createRes.status).toBe(202);
    const createdSignup = await db
      .prepare("SELECT owner_sub, slug, vars FROM signups WHERE slug = ?")
      .bind("qa-demo-ws")
      .first<{ owner_sub: string; slug: string; vars: string }>();
    expect(createdSignup?.owner_sub).toBe(expectedSub);
    expect(JSON.parse(createdSignup?.vars ?? "{}")).toMatchObject({
      AUTH_DOMAINS: STAGING_TEST_SIGNUP_DOMAIN,
    });
  });

  it("handles concurrent redeems atomically: at most one succeeds", async () => {
    const e = fakeEnv({ OA_ENV: "staging" });
    const now = Date.now();
    const { headers } = await seedAdminHeaders(e.env, now);

    const mintRes = await call(
      e,
      `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          email: "qa-race@test.open-artifacts-staging.app",
        }),
      },
      () => now,
    );
    expect(mintRes.status).toBe(201);
    const { url } = (await mintRes.json()) as { url: string };

    const [a, b] = await Promise.all([
      call(e, url, { method: "GET" }, () => now),
      call(e, url, { method: "GET" }, () => now),
    ]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    expect(statuses).toEqual([303, 404]);
    const winner = a.status === 303 ? a : b;
    const loser = a.status === 303 ? b : a;
    expect(winner.headers.getSetCookie()).toHaveLength(1);
    expect(loser.headers.getSetCookie()).toEqual([]);
  });

  it("enforces the 60s TTL boundary and rejects expired, malformed, or forged tokens without setting cookies", async () => {
    const e = fakeEnv({ OA_ENV: "staging" });
    const t0 = Date.now();
    const { headers } = await seedAdminHeaders(e.env, t0);

    // Mint token 1 and redeem right at t0 + 60_000 (inclusive boundary -> succeeds).
    const mint1 = await call(
      e,
      `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          email: "qa-edge@test.open-artifacts-staging.app",
        }),
      },
      () => t0,
    );
    const { url: url1 } = (await mint1.json()) as { url: string };
    const atBoundary = await call(
      e,
      url1,
      { method: "GET" },
      () => t0 + HANDOFF_TTL_MS,
    );
    expect(atBoundary.status).toBe(303);
    expect(atBoundary.headers.getSetCookie()).toHaveLength(1);

    // Mint token 2 and attempt redeem at t0 + 60_001 (past TTL -> 404, no cookie).
    const mint2 = await call(
      e,
      `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          email: "qa-expired@test.open-artifacts-staging.app",
        }),
      },
      () => t0,
    );
    const { url: url2 } = (await mint2.json()) as { url: string };
    const expired = await call(
      e,
      url2,
      { method: "GET" },
      () => t0 + HANDOFF_TTL_MS + 1,
    );
    expect(expired.status).toBe(404);
    expect(expired.headers.getSetCookie()).toEqual([]);
    expect(await handoffRows()).toHaveLength(0);

    // Malformed / missing / forged tokens -> 400 or 404, zero cookies.
    for (const [query, wantStatus] of [
      ["", 400],
      ["?t=", 400],
      ["?t=short", 400],
      [`?t=${"!".repeat(43)}`, 400],
      [`?t=${randomToken(32)}`, 404],
    ] as const) {
      const r = await call(
        e,
        `${SIGNUP}${STAGING_TEST_HANDOFF_PATH}${query}`,
        { method: "GET" },
        () => t0,
      );
      expect(r.status, query).toBe(wantStatus);
      expect(r.headers.getSetCookie(), query).toEqual([]);
      expect(r.headers.get("cache-control"), query).toBe("no-store");
      expect(r.headers.get("referrer-policy"), query).toBe("no-referrer");
    }
  });

  it("revokes an existing __Host-oa-signup session when redeeming a new handoff", async () => {
    const e = fakeEnv({ OA_ENV: "staging" });
    const now = Date.now();
    const { headers } = await seedAdminHeaders(e.env, now);

    const oldSid = await createSignupSession(
      e.env,
      {
        email: "qa-old@test.open-artifacts-staging.app",
        sub: await stagingTestSignupSub(
          "qa-old@test.open-artifacts-staging.app",
        ),
        hd: STAGING_TEST_SIGNUP_DOMAIN,
        authAt: now,
      },
      now,
    );

    const mintRes = await call(
      e,
      `${ADMIN}${STAGING_TEST_SIGNUP_PATH}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          email: "qa-new@test.open-artifacts-staging.app",
        }),
      },
      () => now,
    );
    const { url } = (await mintRes.json()) as { url: string };

    const redeemRes = await call(
      e,
      url,
      {
        method: "GET",
        headers: { cookie: `${SIGNUP_COOKIE}=${oldSid}` },
      },
      () => now,
    );
    expect(redeemRes.status).toBe(303);

    // Old session is now revoked; /me rejects it.
    const oldMe = await call(e, `${SIGNUP}/api/v1/me`, {
      headers: { cookie: `${SIGNUP_COOKIE}=${oldSid}` },
    });
    expect(oldMe.status).toBe(401);
  });
});
