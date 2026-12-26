import { brokerNonce } from "@oa/auth-core";
import { memberStoreHash } from "@oa/provision/member-hash";
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWK,
  SignJWT,
} from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handle as appHandle } from "../src/app.js";
import { csrfToken } from "../src/auth/csrf.js";
import { BROKER_GOOGLE_CLIENT_ID } from "../src/auth/google.js";
import { MSA_TENANT_ID } from "../src/auth/signup-providers.js";
import {
  SIGNUP_APPLE_FLOW_COOKIE,
  SIGNUP_COOKIE,
  SIGNUP_FLOW_COOKIE,
  signupPrincipal,
} from "../src/auth/signup-session.js";
import type { SignupSigninDeps } from "../src/auth/signup-signin.js";
import type { Env } from "../src/env.js";
import { platformDb } from "./db.js";
import {
  APP,
  ctx,
  db,
  fakeEnv,
  insert,
  resetDb,
  SIGNUP,
  seedInstall,
} from "./fakes.js";

// open-artifacts#5958: multi-provider signup (`signup-multi`) and
// multi-workspace chooser (`choose`), DoR dq3Yp4PywsnN2wrB v8.

const NOW = 1_800_000_000_000;
const CID = BROKER_GOOGLE_CLIENT_ID.staging;
const IP = { "cf-connecting-ip": "192.0.2.42" };
const ORG_TID = "11111111-2222-3333-4444-555555555555";

let key: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;
beforeAll(async () => {
  const kp = await generateKeyPair("RS256");
  key = kp.privateKey;
  const pub = (await exportJWK(kp.publicKey)) as JWK;
  jwks = createLocalJWKSet({ keys: [{ ...pub, kid: "k1", alg: "RS256" }] });
});
beforeEach(async () => {
  await platformDb();
  await resetDb();
});

const call = (
  e: ReturnType<typeof fakeEnv>,
  url: string,
  init: RequestInit = {},
  deps: Partial<SignupSigninDeps> = {},
) => {
  const h = new Headers(init.headers);
  for (const [k, v] of Object.entries(IP)) if (!h.has(k)) h.set(k, v);
  return appHandle(new Request(url, { ...init, headers: h }), e.env, ctx(), {
    now: () => NOW,
    jwks,
    microsoftJwks: jwks,
    appleJwks: jwks,
    ...deps,
  });
};

const cookieOf = (res: Response, name: string) =>
  res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? null;
const val = (c: string | null) => c?.split(";")[0]?.split("=")[1] ?? "";

const signJwt = (claims: Record<string, unknown>) =>
  new SignJWT({
    iat: Math.floor(NOW / 1000),
    exp: Math.floor(NOW / 1000) + 3600,
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .sign(key);

const ALL_PROVIDER_CREDS: Partial<Env> = {
  SIGNUP_PROVIDERS: "apple,github,microsoft,google",
  SIGNUP_MICROSOFT_CLIENT_ID: "ms-client",
  SIGNUP_MICROSOFT_CLIENT_SECRET: "ms-secret",
  SIGNUP_GITHUB_CLIENT_ID: "gh-client",
  SIGNUP_GITHUB_CLIENT_SECRET: "gh-secret",
  SIGNUP_APPLE_CLIENT_ID: "apple-client",
  SIGNUP_APPLE_CLIENT_SECRET: "apple-secret",
};

describe("multi-provider signup (#5958)", () => {
  it("fails closed when unconfigured: Google only in config and 404 on extra providers", async () => {
    const e = fakeEnv();
    const cfg = (await (
      await call(e, `${SIGNUP}/api/v1/config`)
    ).json()) as Record<string, unknown>;
    expect(cfg.providers).toEqual(["google"]);
    expect(cfg.workspaceChooser).toBe(false);

    for (const p of ["microsoft", "github", "apple"]) {
      expect((await call(e, `${SIGNUP}/auth/start/${p}`)).status).toBe(404);
      expect(
        (await call(e, `${SIGNUP}/auth/callback/${p}?code=C&state=S`)).status,
      ).toBe(404);
    }
    expect(
      (
        await call(e, `${SIGNUP}/auth/callback/apple`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "code=C&state=S",
        })
      ).status,
    ).toBe(404);
  });

  it("enforces explicit SIGNUP_PROVIDERS strictly without falling back to Google", async () => {
    // Explicit unusable list -> empty providers, Google routes 404.
    const bogus = fakeEnv({ SIGNUP_PROVIDERS: "bogus,microsoft" });
    const bogusCfg = (await (
      await call(bogus, `${SIGNUP}/api/v1/config`)
    ).json()) as Record<string, unknown>;
    expect(bogusCfg.providers).toEqual([]);
    expect((await call(bogus, `${SIGNUP}/auth/start`)).status).toBe(404);
    expect(
      (await call(bogus, `${SIGNUP}/auth/callback/google?code=C&state=S`))
        .status,
    ).toBe(404);

    // Explicit GitHub-only -> only GitHub works, Google routes 404.
    const ghOnly = fakeEnv({
      SIGNUP_PROVIDERS: "github",
      SIGNUP_GITHUB_CLIENT_ID: "gh-client",
      SIGNUP_GITHUB_CLIENT_SECRET: "gh-secret",
    });
    const ghCfg = (await (
      await call(ghOnly, `${SIGNUP}/api/v1/config`)
    ).json()) as Record<string, unknown>;
    expect(ghCfg.providers).toEqual(["github"]);
    expect((await call(ghOnly, `${SIGNUP}/auth/start/github`)).status).toBe(
      302,
    );
    expect((await call(ghOnly, `${SIGNUP}/auth/start`)).status).toBe(404);
    expect(
      (await call(ghOnly, `${SIGNUP}/auth/callback/google?code=C&state=S`))
        .status,
    ).toBe(404);

    // Explicit list containing Google + unconfigured extras -> only configured providers appear.
    const partial = fakeEnv({
      SIGNUP_PROVIDERS: "google,microsoft,github,apple",
    });
    const partialCfg = (await (
      await call(partial, `${SIGNUP}/api/v1/config`)
    ).json()) as Record<string, unknown>;
    expect(partialCfg.providers).toEqual(["google"]);
    expect((await call(partial, `${SIGNUP}/auth/start/microsoft`)).status).toBe(
      404,
    );
  });

  it("orders configured providers canonically: google, microsoft, github, apple", async () => {
    const e = fakeEnv(ALL_PROVIDER_CREDS);
    const cfg = (await (
      await call(e, `${SIGNUP}/api/v1/config`)
    ).json()) as Record<string, unknown>;
    expect(cfg.providers).toEqual(["google", "microsoft", "github", "apple"]);
  });

  it("validates Microsoft issuer, tenant, and verified email via the real verifier and isolates non-Google sessions from googleEvidenceStrong", async () => {
    const h1 = "b".repeat(64);
    const storeKey = "store-secret-key-for-ms-test";
    const h2 = await memberStoreHash(storeKey, h1);
    const e = fakeEnv({
      ...ALL_PROVIDER_CREDS,
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "1",
      MEMBER_INDEX: "1",
      MEMBER_STORE_KEY: storeKey,
      BROKER_REGISTRY: {} as KVNamespace,
      SHARING_EVIDENCE: {
        hashes: async (addrs) => addrs.map(() => h1),
      },
    });
    await seedInstall({
      id: "i00000000099",
      slug: "member-only-ws",
      state: "active",
      ownerSub: "g-other",
    });
    await db
      .prepare(
        "INSERT INTO member_index (store_hash, install_id, role, status, updated_at) VALUES (?, ?, 'member', 'active', ?)",
      )
      .bind(h2, "i00000000099", NOW)
      .run();

    async function runMsCallback(claims: Record<string, unknown>) {
      const start = await call(e, `${SIGNUP}/auth/start/microsoft`);
      expect(start.status).toBe(302);
      const loc = new URL(start.headers.get("location") ?? "");
      expect(loc.origin).toBe("https://login.microsoftonline.com");
      const state = loc.searchParams.get("state") ?? "";
      const nonce = loc.searchParams.get("nonce") ?? "";
      const flowCookie = `${SIGNUP_FLOW_COOKIE}=${val(cookieOf(start, SIGNUP_FLOW_COOKIE))}`;
      const idToken = await signJwt({
        aud: "ms-client",
        nonce,
        sub: "ms-user-1",
        tid: ORG_TID,
        iss: `https://login.microsoftonline.com/${ORG_TID}/v2.0`,
        email: "maya@acme.com",
        xms_edov: true,
        ...claims,
      });
      return {
        state,
        flowCookie,
        res: await call(
          e,
          `${SIGNUP}/auth/callback/microsoft?code=ms-code&state=${state}`,
          { headers: { cookie: flowCookie } },
          {
            fetch: (async () =>
              Response.json({ id_token: idToken })) as typeof fetch,
          },
        ),
      };
    }

    // Wrong issuer (e.g. /common/, wrong case path /V2.0, or mismatched tenant) -> refused.
    for (const bad of [
      { iss: "https://login.microsoftonline.com/common/v2.0" },
      { iss: `https://login.microsoftonline.com/${ORG_TID}/V2.0` },
      {
        iss: "https://login.microsoftonline.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/v2.0",
      },
      { tid: "not-a-uuid" },
      // preferred_username alone is mutable and not mailbox proof -> refused.
      { email: undefined, preferred_username: "maya@acme.com" },
      // Entra org token without xms_edov verification -> refused.
      { xms_edov: false },
      { xms_edov: undefined },
    ]) {
      const { res } = await runMsCallback(bad);
      expect(res.status, JSON.stringify(bad)).toBe(303);
      expect(res.headers.get("location")).toContain("error=denied");
      expect(cookieOf(res, SIGNUP_COOKIE)).toBeNull();
    }

    // Cross-provider flow replay fails closed.
    const start = await call(e, `${SIGNUP}/auth/start/microsoft`);
    const loc = new URL(start.headers.get("location") ?? "");
    const flowCookie = `${SIGNUP_FLOW_COOKIE}=${val(cookieOf(start, SIGNUP_FLOW_COOKIE))}`;
    const state = loc.searchParams.get("state") ?? "";
    const replayGh = await call(
      e,
      `${SIGNUP}/auth/callback/github?code=C&state=${state}`,
      { headers: { cookie: flowCookie } },
    );
    expect(replayGh.status).toBe(303);
    expect(replayGh.headers.get("location")).toContain("error=expired");
    expect(cookieOf(replayGh, SIGNUP_COOKIE)).toBeNull();

    // Valid Entra org token succeeds and records authProvider: "microsoft", emailVerified: false.
    const okOrg = await runMsCallback({});
    expect(okOrg.res.status).toBe(303);
    expect(okOrg.res.headers.get("location")).toBe(`${SIGNUP}/`);
    const orgSid = val(cookieOf(okOrg.res, SIGNUP_COOKIE));
    expect(orgSid).toBeTruthy();
    const principal = await signupPrincipal(
      new Request(`${SIGNUP}/api/v1/me`, {
        headers: { cookie: `${SIGNUP_COOKIE}=${orgSid}` },
      }),
      e.env,
      NOW,
    );
    expect(principal).toMatchObject({
      kind: "user",
      sub: `ms:${ORG_TID}:ms-user-1`,
      email: "maya@acme.com",
      authProvider: "microsoft",
      emailVerified: false,
    });
    expect("hd" in principal ? principal.hd : undefined).toBeUndefined();

    // In invite mode, a Microsoft session without independent mailbox proof is
    // NOT admitted by exact-email allowlist (nor shown canCreate: true).
    await db
      .prepare(
        "INSERT INTO signup_allowlist (entry, added_at, added_by) VALUES (?, ?, ?)",
      )
      .bind("maya@acme.com", NOW, "admin")
      .run();
    const inviteEnv = fakeEnv({
      ...ALL_PROVIDER_CREDS,
      SIGNUPS_ENABLED: "invite",
      SIGNUP_WORKSPACE_CHOOSER: "1",
    });
    const msSignupStatus = await call(inviteEnv, `${SIGNUP}/api/v1/signup`, {
      headers: { cookie: `${SIGNUP_COOKIE}=${orgSid}` },
    });
    expect(msSignupStatus.status).toBe(200);
    expect(await msSignupStatus.json()).toMatchObject({
      stage: "none",
      gate: "waitlist",
    });
    const msInviteWs = await call(
      inviteEnv,
      `${SIGNUP}/api/v1/signup/workspaces`,
      { headers: { cookie: `${SIGNUP_COOKIE}=${orgSid}` } },
    );
    expect(msInviteWs.status).toBe(200);
    expect(await msInviteWs.json()).toMatchObject({ canCreate: false });
    const msInviteCsrf = await csrfToken(inviteEnv.env, `signup\n${orgSid}`);
    const msInviteCreate = await call(inviteEnv, `${SIGNUP}/api/v1/installs`, {
      method: "POST",
      headers: {
        cookie: `${SIGNUP_COOKIE}=${orgSid}`,
        origin: SIGNUP,
        "content-type": "application/json",
        "x-csrf-token": msInviteCsrf,
      },
      body: JSON.stringify({
        requestId: "su-0123456789abcdef9999",
        slug: "acme-ms-blocked",
        turnstile: "tok",
      }),
    });
    expect(msInviteCreate.status).toBe(403);

    // Valid MSA consumer token with a gmail.com address succeeds at callback,
    // but MUST NOT trigger googleEvidenceStrong -> member_index lookup or sharing-home!
    const okMsa = await runMsCallback({
      tid: MSA_TENANT_ID,
      iss: `https://login.microsoftonline.com/${MSA_TENANT_ID}/v2.0`,
      email: "maya@gmail.com",
      xms_edov: undefined,
    });
    expect(okMsa.res.status).toBe(303);
    const msaSid = val(cookieOf(okMsa.res, SIGNUP_COOKIE));
    const msaCookie = `${SIGNUP_COOKIE}=${msaSid}`;
    const wsRes = await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
      headers: { cookie: msaCookie },
    });
    expect(wsRes.status).toBe(200);
    expect((await wsRes.json()) as { workspaces: unknown[] }).toMatchObject({
      workspaces: [],
      canCreate: false,
    });
    const sharingRes = await call(e, `${SIGNUP}/sharing/home`, {
      headers: { cookie: msaCookie },
    });
    expect(sharingRes.status).toBe(401);
  });

  it("refuses unverified Microsoft workspace creation in open and referral modes while allowing mailbox-verified Apple/GitHub creation", async () => {
    const e = fakeEnv({
      ...ALL_PROVIDER_CREDS,
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "1",
    });
    // 1. Unverified Microsoft session -> canCreate: false and 403 on POST /api/v1/installs in open signup!
    const msStart = await call(e, `${SIGNUP}/auth/start/microsoft`);
    const msLoc = new URL(msStart.headers.get("location") ?? "");
    const msState = msLoc.searchParams.get("state") ?? "";
    const msNonce = msLoc.searchParams.get("nonce") ?? "";
    const msFlowCookie = `${SIGNUP_FLOW_COOKIE}=${val(cookieOf(msStart, SIGNUP_FLOW_COOKIE))}`;
    const msIdToken = await signJwt({
      aud: "ms-client",
      nonce: msNonce,
      sub: "ms-builder-1",
      tid: ORG_TID,
      iss: `https://login.microsoftonline.com/${ORG_TID}/v2.0`,
      email: "maya@acme.com",
      xms_edov: true,
    });
    const msCb = await call(
      e,
      `${SIGNUP}/auth/callback/microsoft?code=ms-code&state=${msState}`,
      { headers: { cookie: msFlowCookie } },
      {
        fetch: (async () =>
          Response.json({ id_token: msIdToken })) as typeof fetch,
      },
    );
    expect(msCb.status).toBe(303);
    const msSid = val(cookieOf(msCb, SIGNUP_COOKIE));
    const msCsrf = await csrfToken(e.env, `signup\n${msSid}`);

    const msOpenWs = await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
      headers: { cookie: `${SIGNUP_COOKIE}=${msSid}` },
    });
    expect(msOpenWs.status).toBe(200);
    expect(await msOpenWs.json()).toMatchObject({ canCreate: false });

    const msOpenCreate = await call(e, `${SIGNUP}/api/v1/installs`, {
      method: "POST",
      headers: {
        cookie: `${SIGNUP_COOKIE}=${msSid}`,
        origin: SIGNUP,
        "content-type": "application/json",
        "x-csrf-token": msCsrf,
      },
      body: JSON.stringify({
        requestId: "su-0123456789abcdef0123",
        slug: "acme-ms",
        turnstile: "tok",
      }),
    });
    expect(msOpenCreate.status).toBe(403);
    expect(e.queued).toHaveLength(0);

    // Also refused in invite mode even WITH a valid pending referral invite code!
    await db
      .prepare(
        `INSERT INTO referral_invites (code, owner_sub, inviter_email, invited_email, status, created_at, updated_at)
         VALUES ('ref-ms-1', 'g-other', 'other@beta.test', NULL, 'pending', ?, ?)`,
      )
      .bind(NOW, NOW)
      .run();
    const refEnv = fakeEnv({
      ...ALL_PROVIDER_CREDS,
      SIGNUPS_ENABLED: "invite",
      REFERRAL_INVITES: "1",
      SIGNUP_WORKSPACE_CHOOSER: "1",
    });
    const msRefWs = await call(refEnv, `${SIGNUP}/api/v1/signup/workspaces`, {
      headers: {
        cookie: `${SIGNUP_COOKIE}=${msSid}`,
        "x-oa-invite-code": "ref-ms-1",
      },
    });
    expect(msRefWs.status).toBe(200);
    expect(await msRefWs.json()).toMatchObject({ canCreate: false });

    const msRefCsrf = await csrfToken(refEnv.env, `signup\n${msSid}`);
    const msRefCreate = await call(refEnv, `${SIGNUP}/api/v1/installs`, {
      method: "POST",
      headers: {
        cookie: `${SIGNUP_COOKIE}=${msSid}`,
        origin: SIGNUP,
        "content-type": "application/json",
        "x-csrf-token": msRefCsrf,
        "x-oa-invite-code": "ref-ms-1",
      },
      body: JSON.stringify({
        requestId: "su-0123456789abcdef0124",
        slug: "acme-ms-ref",
        turnstile: "tok",
      }),
    });
    expect(msRefCreate.status).toBe(403);
    expect(refEnv.queued).toHaveLength(0);

    // 2. Mailbox-verified Apple session -> canCreate: true and 202 on POST /api/v1/installs!
    const appleStart = await call(e, `${SIGNUP}/auth/start/apple`);
    const appleLoc = new URL(appleStart.headers.get("location") ?? "");
    const appleState = appleLoc.searchParams.get("state") ?? "";
    const appleNonce = appleLoc.searchParams.get("nonce") ?? "";
    const appleFlowCookie = `${SIGNUP_APPLE_FLOW_COOKIE}=${val(cookieOf(appleStart, SIGNUP_APPLE_FLOW_COOKIE))}`;
    const appleIdToken = await signJwt({
      iss: "https://appleid.apple.com",
      aud: "apple-client",
      sub: "apple-builder-1",
      nonce: appleNonce,
      email: "maya@privaterelay.appleid.com",
      email_verified: "true",
    });
    const appleCb = await call(
      e,
      `${SIGNUP}/auth/callback/apple`,
      {
        method: "POST",
        headers: {
          cookie: appleFlowCookie,
          origin: "https://appleid.apple.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          code: "apple-code",
          state: appleState,
        }).toString(),
      },
      {
        fetch: (async () =>
          Response.json({ id_token: appleIdToken })) as typeof fetch,
      },
    );
    expect(appleCb.status).toBe(303);
    const appleSid = val(cookieOf(appleCb, SIGNUP_COOKIE));
    const appleCsrf = await csrfToken(e.env, `signup\n${appleSid}`);

    const appleWs = await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
      headers: { cookie: `${SIGNUP_COOKIE}=${appleSid}` },
    });
    expect(appleWs.status).toBe(200);
    expect(await appleWs.json()).toMatchObject({ canCreate: true });

    const created = await call(e, `${SIGNUP}/api/v1/installs`, {
      method: "POST",
      headers: {
        cookie: `${SIGNUP_COOKIE}=${appleSid}`,
        origin: SIGNUP,
        "content-type": "application/json",
        "x-csrf-token": appleCsrf,
      },
      body: JSON.stringify({
        requestId: "su-0123456789abcdef0125",
        slug: "acme-apple",
        turnstile: "tok",
      }),
    });
    expect(created.status).toBe(202);
    expect(e.queued).toHaveLength(1);
    const s = await db
      .prepare("SELECT owner_sub, slug, status FROM signups WHERE slug = ?")
      .bind("acme-apple")
      .first<{ owner_sub: string; slug: string; status: string }>();
    expect(s).toEqual({
      owner_sub: "apple:apple-builder-1",
      slug: "acme-apple",
      status: "pending",
    });
  });

  it("uses a SameSite=None __Host- flow cookie for Apple form_post and verifies Apple ID tokens", async () => {
    const e = fakeEnv(ALL_PROVIDER_CREDS);
    const start = await call(e, `${SIGNUP}/auth/start/apple`);
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location") ?? "");
    expect(loc.origin).toBe("https://appleid.apple.com");
    expect(loc.searchParams.get("response_mode")).toBe("form_post");
    const state = loc.searchParams.get("state") ?? "";
    const nonce = loc.searchParams.get("nonce") ?? "";

    // Must set SameSite=None; Secure; HttpOnly; Path=/ on the dedicated Apple flow cookie.
    const appleSetCookie = cookieOf(start, SIGNUP_APPLE_FLOW_COOKIE);
    expect(appleSetCookie).toContain("SameSite=None");
    expect(appleSetCookie).toContain("Secure");
    expect(appleSetCookie).toContain("HttpOnly");
    expect(appleSetCookie).toContain("Path=/");
    expect(cookieOf(start, SIGNUP_FLOW_COOKIE)).toBeNull();
    const appleFlowCookie = `${SIGNUP_APPLE_FLOW_COOKIE}=${val(appleSetCookie)}`;

    // Rejects Lax flow cookie name on Apple callback.
    const wrongCookie = await call(e, `${SIGNUP}/auth/callback/apple`, {
      method: "POST",
      headers: {
        cookie: `${SIGNUP_FLOW_COOKIE}=${val(appleSetCookie)}`,
        origin: "https://appleid.apple.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: "apple-code", state }).toString(),
    });
    expect(wrongCookie.status).toBe(303);
    expect(wrongCookie.headers.get("location")).toContain("error=expired");

    const appleIdToken = await signJwt({
      iss: "https://appleid.apple.com",
      aud: "apple-client",
      sub: "apple-user-9",
      nonce,
      email: "maya@privaterelay.appleid.com",
      email_verified: "true",
    });
    const cb = await call(
      e,
      `${SIGNUP}/auth/callback/apple`,
      {
        method: "POST",
        headers: {
          cookie: appleFlowCookie,
          origin: "https://appleid.apple.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ code: "apple-code", state }).toString(),
      },
      {
        fetch: (async () =>
          Response.json({ id_token: appleIdToken })) as typeof fetch,
      },
    );
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toBe(`${SIGNUP}/`);
    expect(cookieOf(cb, SIGNUP_COOKIE)).toMatch(/^__Host-oa-signup=/);
    const cleared = cookieOf(cb, SIGNUP_APPLE_FLOW_COOKIE);
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).toContain("SameSite=None");
  });
});

describe("multi-workspace chooser (#5958)", () => {
  async function signInGoogle(
    e: ReturnType<typeof fakeEnv>,
    claims: Record<string, unknown> = {},
  ) {
    const start = await call(e, `${SIGNUP}/auth/start`);
    const loc = new URL(start.headers.get("location") ?? "");
    const idToken = await signJwt({
      iss: "https://accounts.google.com",
      aud: CID,
      sub: "g-maya",
      email: "maya@acme.com",
      email_verified: true,
      hd: "acme.com",
      nonce: await brokerNonce(
        "i00000signup",
        loc.searchParams.get("nonce") ?? "",
      ),
      ...claims,
    });
    (e.env as { AUTH_BROKER: Fetcher }).AUTH_BROKER = {
      fetch: async () => Response.json({ id_token: idToken }),
    } as unknown as Fetcher;
    const cb = await call(
      e,
      `${SIGNUP}/auth/callback/google?code=C&state=${loc.searchParams.get("state")}&bstate=BS`,
      {
        headers: {
          cookie: `${SIGNUP_FLOW_COOKIE}=${val(cookieOf(start, SIGNUP_FLOW_COOKIE))}`,
        },
      },
    );
    const sid = val(cookieOf(cb, SIGNUP_COOKIE));
    return { sid, cookie: `${SIGNUP_COOKIE}=${sid}` };
  }

  it("fails closed with 404 when SIGNUP_WORKSPACE_CHOOSER is off and 401 when unauthenticated", async () => {
    const off = fakeEnv();
    expect((await call(off, `${SIGNUP}/api/v1/signup/workspaces`)).status).toBe(
      404,
    );
    const on = fakeEnv({ SIGNUP_WORKSPACE_CHOOSER: "1" });
    expect((await call(on, `${SIGNUP}/api/v1/signup/workspaces`)).status).toBe(
      401,
    );
  });

  it("lists eligible active, permitted-paused, and member workspaces; excludes conflicting owners, suspended rows, and deleted rows; enforces liveClaim on canCreate and strict installId validation", async () => {
    const h1 = "a".repeat(64);
    const storeKey = "store-secret-key-for-test";
    const h2 = await memberStoreHash(storeKey, h1);
    const e = fakeEnv({
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "1",
      MEMBER_INDEX: "1",
      MEMBER_STORE_KEY: storeKey,
      BROKER_REGISTRY: {} as KVNamespace,
      SHARING_EVIDENCE: {
        hashes: async (addrs) => addrs.map(() => h1),
      },
    });
    const { sid, cookie } = await signInGoogle(e);

    // 1. Owned active workspace (also seeded as ready self-serve signup for fallback test)
    await seedInstall({
      id: "i00000000001",
      slug: "acme",
      state: "active",
      ownerSub: "g-maya",
      version: "0.661.0",
    });
    await insert("signups", {
      signup_id: "su-acme",
      source: "self-serve",
      owner_sub: "g-maya",
      slug: "acme",
      job_id: "su-acme",
      vars: "{}",
      status: "ready",
      install_id: "i00000000001",
      created_at: NOW - 5000,
      updated_at: NOW - 5000,
    });

    // 2. Owned permitted-paused workspace (serving_mode='paused', suspended_at=NULL)
    await seedInstall({
      id: "i00000000002",
      slug: "harbor-studio",
      state: "active",
      ownerSub: "g-maya",
      lifecycle: { serving_mode: "paused", suspended_at: null },
    });
    await db
      .prepare("UPDATE installs SET app_host = ? WHERE id = ?")
      .bind("docs.harbor.studio", "i00000000002")
      .run();

    // 3. Owned SUSPENDED workspace (suspended_at IS NOT NULL -> MUST NOT appear as paused!)
    await seedInstall({
      id: "i00000000006",
      slug: "suspended-own",
      state: "active",
      ownerSub: "g-maya",
      lifecycle: { serving_mode: "paused", suspended_at: NOW },
    });

    // 4. Member active workspace
    await seedInstall({
      id: "i00000000003",
      slug: "northwind-research",
      state: "active",
      ownerSub: "g-other",
    });
    await db
      .prepare(
        "INSERT INTO member_index (store_hash, install_id, role, status, updated_at) VALUES (?, ?, 'member', 'active', ?)",
      )
      .bind(h2, "i00000000003", NOW)
      .run();

    // 5. Member SUSPENDED workspace (MUST NOT appear!)
    await seedInstall({
      id: "i00000000007",
      slug: "suspended-member",
      state: "active",
      ownerSub: "g-other",
      lifecycle: { serving_mode: "paused", suspended_at: NOW },
    });
    await db
      .prepare(
        "INSERT INTO member_index (store_hash, install_id, role, status, updated_at) VALUES (?, ?, 'member', 'active', ?)",
      )
      .bind(h2, "i00000000007", NOW)
      .run();

    // 6. Conflicting owner: historical ready signup by g-maya, but lifecycle owner_sub transferred to g-new-owner!
    await seedInstall({
      id: "i00000000008",
      slug: "transferred-ws",
      state: "active",
      ownerSub: "g-new-owner",
      version: "0.661.0",
    });
    await insert("signups", {
      signup_id: "su-transferred",
      source: "self-serve",
      owner_sub: "g-maya",
      slug: "transferred-ws",
      job_id: "su-transferred",
      vars: "{}",
      status: "ready",
      install_id: "i00000000008",
      created_at: NOW - 1000,
      updated_at: NOW - 1000,
    });

    // 7. Unrelated private workspace belonging to someone else (MUST NOT appear)
    await seedInstall({
      id: "i00000000004",
      slug: "secret-other",
      state: "active",
      ownerSub: "g-stranger",
    });

    // 8. Deleted workspace owned by maya (MUST NOT appear)
    await seedInstall({
      id: "i00000000005",
      slug: "old-gone",
      state: "deleted",
      ownerSub: "g-maya",
      lifecycle: {
        serving_mode: "closed",
        deleted_at: NOW,
        purge_at: NOW + 1000,
      },
    });

    const res = await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      workspaces: unknown[];
      canCreate: boolean;
    };
    expect(body.canCreate).toBe(true);
    expect(body.workspaces).toEqual([
      {
        installId: "i00000000001",
        name: "Acme",
        slug: "acme",
        host: `acme.${APP}`,
        status: "active",
        owned: true,
      },
      {
        installId: "i00000000003",
        name: "Northwind Research",
        slug: "northwind-research",
        host: `northwind-research.${APP}`,
        status: "active",
        owned: false,
      },
      {
        installId: "i00000000002",
        name: "Harbor Studio",
        slug: "harbor-studio",
        host: "docs.harbor.studio",
        status: "paused",
        owned: true,
      },
    ]);

    // Adding a live claim flips canCreate to false.
    await insert("signup_accounts", {
      owner_sub: "g-maya",
      signup_id: "su-acme",
      created_at: NOW,
    });
    const withClaim = (await (
      await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
        headers: { cookie },
      })
    ).json()) as { canCreate: boolean };
    expect(withClaim.canCreate).toBe(false);

    // POST /auth/open with valid installId mints a silent ticket for caller's own active workspace.
    const csrf = await csrfToken(e.env, `signup\n${sid}`);
    const openReq = (payload?: string) =>
      call(e, `${SIGNUP}/auth/open`, {
        method: "POST",
        headers: {
          cookie,
          origin: SIGNUP,
          ...(payload !== undefined
            ? { "content-type": "application/json" }
            : {}),
          "x-csrf-token": csrf,
        },
        ...(payload !== undefined ? { body: payload } : {}),
      });

    const openOwn = await openReq(
      JSON.stringify({ installId: "i00000000001" }),
    );
    expect(openOwn.status).toBe(200);
    const opened = (await openOwn.json()) as { url: string; silent: boolean };
    expect(opened.silent).toBe(true);
    expect(opened.url).toContain(`https://acme.${APP}/auth/login/google`);

    // Refuses someone else's workspace, paused, suspended, AND transferred (conflicting owner) workspace!
    for (const badId of [
      "i00000000004",
      "i00000000002",
      "i00000000006",
      "i00000000008",
    ]) {
      expect((await openReq(JSON.stringify({ installId: badId }))).status).toBe(
        404,
      );
    }

    // Fallback (empty body) sees newest signup is i00000000008 (transferred to g-new-owner) -> refuses 404!
    expect((await openReq()).status).toBe(404);

    // Delete the transferred signup so g-maya's newest ready signup is her own active acme workspace.
    await db
      .prepare("DELETE FROM signups WHERE signup_id = 'su-transferred'")
      .run();
    expect((await openReq()).status).toBe(200);

    // Malformed explicit installId MUST return 400 (never silently fall back to her ready default!).
    for (const badPayload of [
      JSON.stringify({ installId: "not-valid!" }),
      JSON.stringify({ installId: 123 }),
      JSON.stringify({}),
      "{broken-json",
    ]) {
      const r = await openReq(badPayload);
      expect(r.status, badPayload).toBe(400);
      expect(await r.json()).toEqual({ error: "bad_request" });
    }
  });

  it("computes canCreate from real admission in invite and test-users modes (including referrals)", async () => {
    // 1. invite mode: ineligible user -> canCreate: false; valid referral -> true; allowlisted -> true.
    const inviteEnv = fakeEnv({
      SIGNUPS_ENABLED: "invite",
      SIGNUP_WORKSPACE_CHOOSER: "1",
      REFERRAL_INVITES: "1",
    });
    const { cookie } = await signInGoogle(inviteEnv);
    const uninvited = (await (
      await call(inviteEnv, `${SIGNUP}/api/v1/signup/workspaces`, {
        headers: { cookie },
      })
    ).json()) as { canCreate: boolean };
    expect(uninvited.canCreate).toBe(false);

    // Valid pending referral code from another user flips canCreate to true.
    await db
      .prepare(
        `INSERT INTO referral_invites (code, owner_sub, inviter_email, invited_email, status, created_at, updated_at)
         VALUES ('ref-valid-1', 'g-other', 'other@beta.test', NULL, 'pending', ?, ?)`,
      )
      .bind(NOW, NOW)
      .run();
    const withRef = (await (
      await call(inviteEnv, `${SIGNUP}/api/v1/signup/workspaces`, {
        headers: { cookie, "x-oa-invite-code": "ref-valid-1" },
      })
    ).json()) as { canCreate: boolean };
    expect(withRef.canCreate).toBe(true);

    // Allowlisting the Google user flips canCreate to true even without a referral.
    await db
      .prepare(
        "INSERT INTO signup_allowlist (entry, added_at, added_by) VALUES (?, ?, ?)",
      )
      .bind("maya@acme.com", NOW, "admin")
      .run();
    const allowlisted = (await (
      await call(inviteEnv, `${SIGNUP}/api/v1/signup/workspaces`, {
        headers: { cookie },
      })
    ).json()) as { canCreate: boolean };
    expect(allowlisted.canCreate).toBe(true);

    // 2. test-users mode: ordinary user -> canCreate: false; staging rl-test-* user -> true.
    const testUsersEnv = fakeEnv({
      OA_ENV: "staging",
      SIGNUPS_ENABLED: "test-users",
      SIGNUP_WORKSPACE_CHOOSER: "1",
    });
    const nonTest = (await (
      await call(testUsersEnv, `${SIGNUP}/api/v1/signup/workspaces`, {
        headers: { cookie },
      })
    ).json()) as { canCreate: boolean };
    expect(nonTest.canCreate).toBe(false);

    const { cookie: testCookie } = await signInGoogle(testUsersEnv, {
      sub: "rl-test-user-1",
    });
    const matchingTest = (await (
      await call(testUsersEnv, `${SIGNUP}/api/v1/signup/workspaces`, {
        headers: { cookie: testCookie },
      })
    ).json()) as { canCreate: boolean };
    expect(matchingTest.canCreate).toBe(true);
  });
});
