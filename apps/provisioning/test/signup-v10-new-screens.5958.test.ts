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
import { stagingMultiWorkspaceEnabled } from "../src/facts.js";
import { claimAccount } from "../src/routes/writes.js";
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
    expect("pinnedSignup" in cfg).toBe(false);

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

  describe("staging multi-workspace creation (#1176)", () => {
    async function createWorkspace(
      e: ReturnType<typeof fakeEnv>,
      sid: string,
      slug: string,
      requestId: string,
    ) {
      const csrf = await csrfToken(e.env, `signup\n${sid}`);
      return call(e, `${SIGNUP}/api/v1/installs`, {
        method: "POST",
        headers: {
          cookie: `${SIGNUP_COOKIE}=${sid}`,
          origin: SIGNUP,
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({ requestId, slug, turnstile: "tok" }),
      });
    }

    let rlNs = 8000;
    async function markReady(
      signupId: string,
      installId: string,
      slug: string,
      ownerSub: string,
    ) {
      rlNs += 8;
      await insert("installs", {
        id: installId,
        slug,
        app_host: `${slug}.${APP}`,
        content_host: `${slug}.content.${APP}`,
        owner_email: "me@leourbina.com",
        rl_ns: rlNs,
        inputs_hash: "h",
        version: "0.661.0",
        state: "active",
        vars: "{}",
        created_at: NOW,
        updated_at: NOW,
      });
      await db
        .prepare(
          `UPDATE install_lifecycle SET owner_sub = ?2, serving_mode = 'serving', updated_at = ?3 WHERE install_id = ?1`,
        )
        .bind(installId, ownerSub, NOW)
        .run();
      await db
        .prepare(
          `UPDATE signups SET status = 'ready', install_id = ?2, updated_at = ?3 WHERE signup_id = ?1`,
        )
        .bind(signupId, installId, NOW)
        .run();
    }

    it("staging with SIGNUP_WORKSPACE_CHOOSER=1 and STAGING_MULTI_WORKSPACE=1 lets non-test users create 2nd and 3rd workspaces, lists all, polls newest, and opens each by installId", async () => {
      const e = fakeEnv({
        OA_ENV: "staging",
        SIGNUPS_ENABLED: "true",
        SIGNUP_WORKSPACE_CHOOSER: "1",
        STAGING_MULTI_WORKSPACE: "1",
      });
      expect(stagingMultiWorkspaceEnabled(e.env)).toBe(true);
      const { sid, cookie } = await signInGoogle(e, {
        sub: "g-leo",
        email: "me@leourbina.com",
        hd: "leourbina.com",
      });

      // Seed workspace 1 already owned with a live signup_accounts claim
      // (strictly older than Date.now() used by POST /api/v1/installs).
      const past = Date.now() - 60_000;
      const ws1 = await seedInstall({
        id: "i00000000101",
        slug: "m2-walk",
        state: "active",
        ownerSub: "g-leo",
        version: "0.661.0",
      });
      await insert("signups", {
        signup_id: "su-ws1",
        source: "self-serve",
        owner_sub: "g-leo",
        slug: "m2-walk",
        job_id: "su-ws1",
        vars: "{}",
        status: "ready",
        install_id: ws1.id,
        created_at: past,
        updated_at: past,
      });
      await insert("signup_accounts", {
        owner_sub: "g-leo",
        signup_id: "su-ws1",
        created_at: past,
      });

      // Even with a live claim on workspace 1, canCreate is true on staging.
      const beforeWs = (await (
        await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
          headers: { cookie },
        })
      ).json()) as {
        workspaces: Array<{ installId: string; slug: string }>;
        canCreate: boolean;
      };
      expect(beforeWs.canCreate).toBe(true);
      expect(beforeWs.workspaces.map((w) => w.slug)).toEqual(["m2-walk"]);

      // Create workspace 2 -> 202 (no 409 signup_limit or UNIQUE error).
      const r2 = await createWorkspace(
        e,
        sid,
        "qa-two",
        "su-req-multi-ws-00000002",
      );
      expect(r2.status).toBe(202);
      const b2 = (await r2.json()) as {
        job: { id: string };
        install: { id: string; slug: string };
      };
      expect(b2.install.slug).toBe("qa-two");

      // signup_accounts preserves workspace 1's live claim intact.
      const claimAfter2 = await db
        .prepare(
          "SELECT owner_sub, signup_id, freed_at FROM signup_accounts WHERE owner_sub = ?",
        )
        .bind("g-leo")
        .first<{
          owner_sub: string;
          signup_id: string;
          freed_at: number | null;
        }>();
      expect(claimAfter2).toEqual({
        owner_sub: "g-leo",
        signup_id: "su-ws1",
        freed_at: null,
      });

      // GET /api/v1/signup returns the newest signup (qa-two), not m2-walk.
      const st2 = (await (
        await call(e, `${SIGNUP}/api/v1/signup`, { headers: { cookie } })
      ).json()) as { stage: string; slug: string; host: string };
      expect(st2).toMatchObject({
        stage: "queued",
        slug: "qa-two",
        host: `qa-two.${APP}`,
      });

      await markReady(b2.job.id, b2.install.id, "qa-two", "g-leo");
      // Make ws2 strictly older than ws3 even if Date.now() is within the same ms.
      await db
        .prepare("UPDATE signups SET created_at = ? WHERE signup_id = ?")
        .bind(past + 10_000, b2.job.id)
        .run();

      const st2Ready = (await (
        await call(e, `${SIGNUP}/api/v1/signup`, { headers: { cookie } })
      ).json()) as {
        stage: string;
        slug: string;
        host: string;
        installId?: string;
      };
      expect(st2Ready).toMatchObject({
        stage: "ready",
        slug: "qa-two",
        host: `qa-two.${APP}`,
        installId: b2.install.id,
      });

      // Create workspace 3 -> 202 as well.
      const r3 = await createWorkspace(
        e,
        sid,
        "qa-three",
        "su-req-multi-ws-00000003",
      );
      expect(r3.status).toBe(202);
      const b3 = (await r3.json()) as {
        job: { id: string };
        install: { id: string; slug: string };
      };
      await markReady(b3.job.id, b3.install.id, "qa-three", "g-leo");

      // GET /api/v1/signup/workspaces lists all 3 active owned workspaces and canCreate stays true.
      const allWs = (await (
        await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
          headers: { cookie },
        })
      ).json()) as {
        workspaces: Array<{ installId: string; slug: string }>;
        canCreate: boolean;
      };
      expect(allWs.canCreate).toBe(true);
      expect(allWs.workspaces.map((w) => w.slug)).toEqual([
        "m2-walk",
        "qa-three",
        "qa-two",
      ]);

      // POST /auth/open with { installId } opens each requested workspace; empty body opens newest (qa-three).
      const csrf = await csrfToken(e.env, `signup\n${sid}`);
      const openWs = (installId?: string) =>
        call(e, `${SIGNUP}/auth/open`, {
          method: "POST",
          headers: {
            cookie,
            origin: SIGNUP,
            "x-csrf-token": csrf,
            ...(installId ? { "content-type": "application/json" } : {}),
          },
          ...(installId ? { body: JSON.stringify({ installId }) } : {}),
        });

      for (const [id, slug] of [
        [ws1.id, "m2-walk"],
        [b2.install.id, "qa-two"],
        [b3.install.id, "qa-three"],
      ] as const) {
        const res = await openWs(id);
        expect(res.status, slug).toBe(200);
        const body = (await res.json()) as { url: string; silent: boolean };
        expect(body.silent).toBe(true);
        expect(body.url).toContain(`https://${slug}.${APP}/auth/login/google`);
      }
      const newestOpen = await openWs();
      expect(newestOpen.status).toBe(200);
      expect(((await newestOpen.json()) as { url: string }).url).toContain(
        `https://qa-three.${APP}/auth/login/google`,
      );
    });

    it("reclaims a previously freed signup_accounts row cleanly under STAGING_MULTI_WORKSPACE=1", async () => {
      const e = fakeEnv({
        OA_ENV: "staging",
        SIGNUPS_ENABLED: "true",
        SIGNUP_WORKSPACE_CHOOSER: "1",
        STAGING_MULTI_WORKSPACE: "1",
      });
      const { sid } = await signInGoogle(e, {
        sub: "g-reclaim",
        email: "reclaim@acme.com",
      });
      await insert("signup_accounts", {
        owner_sub: "g-reclaim",
        signup_id: "su-old-freed",
        created_at: NOW - 20_000,
        freed_at: NOW - 10_000,
      });
      const r = await createWorkspace(
        e,
        sid,
        "fresh-after-free",
        "su-req-reclaim-00000001",
      );
      expect(r.status).toBe(202);
      const b = (await r.json()) as { job: { id: string } };
      const claim = await db
        .prepare(
          "SELECT signup_id, freed_at FROM signup_accounts WHERE owner_sub = ?",
        )
        .bind("g-reclaim")
        .first<{ signup_id: string; freed_at: number | null }>();
      expect(claim).toEqual({ signup_id: b.job.id, freed_at: null });
    });

    it("preserves redline P29: rl-test-* test users STILL get canCreate: false and 409 signup_limit on 2nd create even with STAGING_MULTI_WORKSPACE=1", async () => {
      const e = fakeEnv({
        OA_ENV: "staging",
        SIGNUPS_ENABLED: "true",
        SIGNUP_WORKSPACE_CHOOSER: "1",
        STAGING_MULTI_WORKSPACE: "1",
      });
      const { sid, cookie } = await signInGoogle(e, {
        sub: "rl-test-b",
        email: "b@test.open-artifacts-staging.app",
        hd: "test.open-artifacts-staging.app",
      });

      const first = await createWorkspace(
        e,
        sid,
        "rl-p29-one",
        "su-req-p29-000000000001",
      );
      expect(first.status).toBe(202);

      const wsRes = (await (
        await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
          headers: { cookie },
        })
      ).json()) as { canCreate: boolean };
      expect(wsRes.canCreate).toBe(false);

      const second = await createWorkspace(
        e,
        sid,
        "rl-p29-two",
        "su-req-p29-000000000002",
      );
      expect(second.status).toBe(409);
      expect(
        ((await second.json()) as { error: { code: string } }).error.code,
      ).toBe("signup_limit");
    });

    it("fails closed in prod even if SIGNUP_WORKSPACE_CHOOSER=1 and STAGING_MULTI_WORKSPACE=1 are both set", async () => {
      const e = fakeEnv({
        OA_ENV: "prod",
        SIGNUPS_ENABLED: "true",
        SIGNUP_WORKSPACE_CHOOSER: "1",
        STAGING_MULTI_WORKSPACE: "1",
      });
      expect(stagingMultiWorkspaceEnabled(e.env)).toBe(false);

      const { sid, cookie } = await signInGoogle(e, {
        sub: "g-prod-user",
        email: "prod@acme.com",
        aud: BROKER_GOOGLE_CLIENT_ID.prod,
      });

      // Seed existing live claim for workspace 1.
      await insert("signup_accounts", {
        owner_sub: "g-prod-user",
        signup_id: "su-prod-1",
        created_at: NOW - 5_000,
      });

      // canCreate MUST be false in prod.
      const wsRes = (await (
        await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
          headers: { cookie },
        })
      ).json()) as { canCreate: boolean };
      expect(wsRes.canCreate).toBe(false);

      // 2nd workspace MUST fail with 409 signup_limit in prod.
      const second = await createWorkspace(
        e,
        sid,
        "prod-ws-two",
        "su-req-prod-00000000002",
      );
      expect(second.status).toBe(409);
      expect(
        ((await second.json()) as { error: { code: string } }).error.code,
      ).toBe("signup_limit");

      // claimAccount itself enforces the single-claim guard in prod even when allowExisting: true is passed.
      const stmts = claimAccount(e.env, "g-prod-user", "su-prod-2", NOW, {
        allowExisting: true,
      });
      expect(stmts).toHaveLength(2);
      await expect(e.env.PLATFORM_DB.batch(stmts)).rejects.toThrow();
    });

    it("enforces 1-workspace cap on staging when STAGING_MULTI_WORKSPACE is unset or 0", async () => {
      for (const flag of [undefined, "0"] as const) {
        await resetDb();
        const e = fakeEnv({
          OA_ENV: "staging",
          SIGNUPS_ENABLED: "true",
          SIGNUP_WORKSPACE_CHOOSER: "1",
          ...(flag !== undefined ? { STAGING_MULTI_WORKSPACE: flag } : {}),
        });
        expect(stagingMultiWorkspaceEnabled(e.env)).toBe(false);
        const { sid, cookie } = await signInGoogle(e, {
          sub: "g-staging-off",
          email: "off@acme.com",
        });
        await insert("signup_accounts", {
          owner_sub: "g-staging-off",
          signup_id: "su-off-1",
          created_at: NOW - 5_000,
        });
        const wsRes = (await (
          await call(e, `${SIGNUP}/api/v1/signup/workspaces`, {
            headers: { cookie },
          })
        ).json()) as { canCreate: boolean };
        expect(wsRes.canCreate).toBe(false);

        const second = await createWorkspace(
          e,
          sid,
          "staging-off-two",
          "su-req-off-000000000002",
        );
        expect(second.status).toBe(409);
        expect(
          ((await second.json()) as { error: { code: string } }).error.code,
        ).toBe("signup_limit");
      }
    });

    it("scopes GET /api/v1/signup?installId=<id> strictly to that caller-owned signup and rejects invalid IDs with 400", async () => {
      const e = fakeEnv({
        OA_ENV: "staging",
        SIGNUPS_ENABLED: "true",
        SIGNUP_WORKSPACE_CHOOSER: "1",
        STAGING_MULTI_WORKSPACE: "1",
      });
      const { sid, cookie } = await signInGoogle(e, {
        sub: "g-pin-owner",
        email: "pin@acme.com",
        hd: "acme.com",
      });
      const { sid: otherSid } = await signInGoogle(e, {
        sub: "g-pin-other",
        email: "other@acme.com",
        hd: "acme.com",
      });

      // Create ws2 (in-flight: pending with signups.install_id IS NULL, linked via jobs.install_id).
      const r2 = await createWorkspace(
        e,
        sid,
        "ws-two",
        "su-req-pin-ws2-000000002",
      );
      expect(r2.status).toBe(202);
      const b2 = (await r2.json()) as {
        job: { id: string };
        install: { id: string; slug: string };
      };
      // Make ws2 strictly older than ws3.
      await db
        .prepare("UPDATE signups SET created_at = ? WHERE signup_id = ?")
        .bind(NOW - 10_000, b2.job.id)
        .run();

      // Create a newer ws3 for the same caller and mark ws3 ready immediately.
      const r3 = await createWorkspace(
        e,
        sid,
        "ws-three",
        "su-req-pin-ws3-000000003",
      );
      expect(r3.status).toBe(202);
      const b3 = (await r3.json()) as {
        job: { id: string };
        install: { id: string; slug: string };
      };
      await markReady(b3.job.id, b3.install.id, "ws-three", "g-pin-owner");
      await db
        .prepare("UPDATE signups SET created_at = ? WHERE signup_id = ?")
        .bind(NOW - 1_000, b3.job.id)
        .run();

      // Create another user's workspace (wsOther) to verify strict owner_sub isolation.
      const rOther = await createWorkspace(
        e,
        otherSid,
        "ws-other",
        "su-req-pin-oth-000000004",
      );
      expect(rOther.status).toBe(202);
      const bOther = (await rOther.json()) as {
        job: { id: string };
        install: { id: string; slug: string };
      };
      await markReady(
        bOther.job.id,
        bOther.install.id,
        "ws-other",
        "g-pin-other",
      );

      // Unpinned GET /api/v1/signup still returns caller's newest signup (ws-three).
      const unpinned = await call(e, `${SIGNUP}/api/v1/signup`, {
        headers: { cookie },
      });
      expect(unpinned.status).toBe(200);
      expect(await unpinned.json()).toEqual({
        gate: "allowed",
        stage: "ready",
        slug: "ws-three",
        host: `ws-three.${APP}`,
        installId: b3.install.id,
      });

      // Pinned GET /api/v1/signup?installId=<ws2> returns ws2 (queued via jobs.install_id), NOT ws3!
      const pinnedQueued = await call(
        e,
        `${SIGNUP}/api/v1/signup?installId=${b2.install.id}`,
        { headers: { cookie } },
      );
      expect(pinnedQueued.status).toBe(200);
      expect(await pinnedQueued.json()).toEqual({
        gate: "allowed",
        stage: "queued",
        slug: "ws-two",
        host: `ws-two.${APP}`,
        installId: b2.install.id,
      });

      // Once ws2 moves to creating (with signups.install_id set), pinned poll still returns ws2 (creating), NOT ws3!
      await db
        .prepare(
          "UPDATE signups SET status = 'creating', install_id = ?2 WHERE signup_id = ?1",
        )
        .bind(b2.job.id, b2.install.id)
        .run();
      const pinnedCreating = await call(
        e,
        `${SIGNUP}/api/v1/signup?installId=${b2.install.id}`,
        { headers: { cookie } },
      );
      expect(pinnedCreating.status).toBe(200);
      expect(await pinnedCreating.json()).toEqual({
        gate: "allowed",
        stage: "creating",
        slug: "ws-two",
        host: `ws-two.${APP}`,
        installId: b2.install.id,
      });

      // When SIGNUP_WORKSPACE_CHOOSER is off OR STAGING_MULTI_WORKSPACE is off on staging,
      // GET /api/v1/signup ignores ?installId= (including invalid) and omits installId.
      for (const disabledEnv of [
        fakeEnv({
          OA_ENV: "staging",
          SIGNUPS_ENABLED: "true",
          SIGNUP_WORKSPACE_CHOOSER: "0",
          STAGING_MULTI_WORKSPACE: "1",
        }),
        fakeEnv({
          OA_ENV: "staging",
          SIGNUPS_ENABLED: "true",
          SIGNUP_WORKSPACE_CHOOSER: "1",
          STAGING_MULTI_WORKSPACE: "0",
        }),
      ]) {
        const latestOff = await call(
          disabledEnv,
          `${SIGNUP}/api/v1/signup?installId=${b2.install.id}`,
          { headers: { cookie } },
        );
        expect(latestOff.status).toBe(200);
        const latestBody = (await latestOff.json()) as Record<string, unknown>;
        expect(latestBody).toEqual({
          gate: "allowed",
          stage: "ready",
          slug: "ws-three",
          host: `ws-three.${APP}`,
        });
        expect("installId" in latestBody).toBe(false);

        const invalidOff = await call(
          disabledEnv,
          `${SIGNUP}/api/v1/signup?installId=invalid`,
          { headers: { cookie } },
        );
        expect(invalidOff.status).toBe(200);
        expect(await invalidOff.json()).toEqual({
          gate: "allowed",
          stage: "ready",
          slug: "ws-three",
          host: `ws-three.${APP}`,
        });
      }

      // Once ws2 becomes ready, pinned poll returns ws2 (ready) with ws2's installId.
      await markReady(b2.job.id, b2.install.id, "ws-two", "g-pin-owner");
      const pinnedReady = await call(
        e,
        `${SIGNUP}/api/v1/signup?installId=${b2.install.id}`,
        { headers: { cookie } },
      );
      expect(pinnedReady.status).toBe(200);
      expect(await pinnedReady.json()).toEqual({
        gate: "allowed",
        stage: "ready",
        slug: "ws-two",
        host: `ws-two.${APP}`,
        installId: b2.install.id,
      });

      // Strict owner_sub isolation: another user's installId returns { stage: "none" } (never falls back to ws3!).
      const otherLookup = await call(
        e,
        `${SIGNUP}/api/v1/signup?installId=${bOther.install.id}`,
        { headers: { cookie } },
      );
      expect(otherLookup.status).toBe(200);
      expect(await otherLookup.json()).toEqual({
        gate: "allowed",
        stage: "none",
      });

      // Unknown valid installId also returns { stage: "none" } (never falls back to ws3!).
      const unknownLookup = await call(
        e,
        `${SIGNUP}/api/v1/signup?installId=i99999999999`,
        { headers: { cookie } },
      );
      expect(unknownLookup.status).toBe(200);
      expect(await unknownLookup.json()).toEqual({
        gate: "allowed",
        stage: "none",
      });

      // Malformed or empty installId returns 400 bad_request.
      for (const bad of ["bad!", "", "i123", "iZZZZZZZZZZZ"]) {
        const r = await call(
          e,
          `${SIGNUP}/api/v1/signup?installId=${encodeURIComponent(bad)}`,
          { headers: { cookie } },
        );
        expect(r.status, bad).toBe(400);
        expect(await r.json()).toEqual({ error: "bad_request" });
      }
    });

    it("keeps production GET /api/v1/signup unchanged after a 202 create: omits installId and ignores ?installId= with 200", async () => {
      for (const flags of [
        {},
        { SIGNUP_WORKSPACE_CHOOSER: "1", STAGING_MULTI_WORKSPACE: "1" },
      ] as const) {
        await resetDb();
        const e = fakeEnv({
          OA_ENV: "prod",
          SIGNUPS_ENABLED: "true",
          ...flags,
        });
        const { sid, cookie } = await signInGoogle(e, {
          sub: "g-prod-parity",
          email: "parity@acme.com",
          aud: BROKER_GOOGLE_CLIENT_ID.prod,
        });

        const created = await createWorkspace(
          e,
          sid,
          "prod-one",
          "su-req-prod-parity-00001",
        );
        expect(created.status).toBe(202);
        const createdBody = (await created.json()) as {
          job: { id: string };
          install: { id: string; slug: string };
        };

        const expectedQueued = {
          gate: "allowed",
          stage: "queued",
          slug: "prod-one",
          host: `prod-one.${APP}`,
        };
        for (const query of [
          "",
          "?installId=invalid",
          "?installId=",
          "?installId=i00000000000",
          `?installId=${createdBody.install.id}`,
        ]) {
          const res = await call(e, `${SIGNUP}/api/v1/signup${query}`, {
            headers: { cookie },
          });
          expect(res.status, query || "plain").toBe(200);
          const body = (await res.json()) as Record<string, unknown>;
          expect(body, query || "plain").toEqual(expectedQueued);
          expect("installId" in body, query || "plain").toBe(false);
        }

        await markReady(
          createdBody.job.id,
          createdBody.install.id,
          "prod-one",
          "g-prod-parity",
        );
        const expectedReady = {
          gate: "allowed",
          stage: "ready",
          slug: "prod-one",
          host: `prod-one.${APP}`,
        };
        for (const query of [
          "",
          "?installId=invalid",
          "?installId=i00000000000",
        ]) {
          const res = await call(e, `${SIGNUP}/api/v1/signup${query}`, {
            headers: { cookie },
          });
          expect(res.status, `ready:${query || "plain"}`).toBe(200);
          const body = (await res.json()) as Record<string, unknown>;
          expect(body, `ready:${query || "plain"}`).toEqual(expectedReady);
          expect("installId" in body, `ready:${query || "plain"}`).toBe(false);
        }
      }
    });

    it("exposes pinnedSignup: true on GET /api/v1/config only in staging when both SIGNUP_WORKSPACE_CHOOSER=1 and STAGING_MULTI_WORKSPACE=1, omitting it everywhere else (#1178)", async () => {
      const enabled = fakeEnv({
        OA_ENV: "staging",
        SIGNUP_WORKSPACE_CHOOSER: "1",
        STAGING_MULTI_WORKSPACE: "1",
      });
      const enabledRes = await call(enabled, `${SIGNUP}/api/v1/config`);
      expect(enabledRes.status).toBe(200);
      const enabledBody = (await enabledRes.json()) as Record<string, unknown>;
      expect(enabledBody.workspaceChooser).toBe(true);
      expect(enabledBody.pinnedSignup).toBe(true);

      const disabledCases: Array<[string, Partial<Env>, boolean]> = [
        ["prod flags off", { OA_ENV: "prod" }, false],
        [
          "prod chooser on only",
          { OA_ENV: "prod", SIGNUP_WORKSPACE_CHOOSER: "1" },
          true,
        ],
        [
          "prod both flags on",
          {
            OA_ENV: "prod",
            SIGNUP_WORKSPACE_CHOOSER: "1",
            STAGING_MULTI_WORKSPACE: "1",
          },
          true,
        ],
        [
          "staging both off",
          {
            OA_ENV: "staging",
            SIGNUP_WORKSPACE_CHOOSER: "0",
            STAGING_MULTI_WORKSPACE: "0",
          },
          false,
        ],
        [
          "staging chooser off, multi on",
          {
            OA_ENV: "staging",
            SIGNUP_WORKSPACE_CHOOSER: "0",
            STAGING_MULTI_WORKSPACE: "1",
          },
          false,
        ],
        [
          "staging chooser on, multi off",
          {
            OA_ENV: "staging",
            SIGNUP_WORKSPACE_CHOOSER: "1",
            STAGING_MULTI_WORKSPACE: "0",
          },
          true,
        ],
        [
          "staging chooser on, multi unset",
          {
            OA_ENV: "staging",
            SIGNUP_WORKSPACE_CHOOSER: "1",
          },
          true,
        ],
      ];

      for (const [label, overrides, expectedChooser] of disabledCases) {
        const res = await call(fakeEnv(overrides), `${SIGNUP}/api/v1/config`);
        expect(res.status, label).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body.workspaceChooser, label).toBe(expectedChooser);
        expect("pinnedSignup" in body, label).toBe(false);
      }
    });
  });
});
