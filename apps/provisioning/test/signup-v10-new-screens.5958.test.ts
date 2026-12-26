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
import {
  SIGNUP_COOKIE,
  SIGNUP_FLOW_COOKIE,
} from "../src/auth/signup-session.js";
import type { SignupSigninDeps } from "../src/auth/signup-signin.js";
import type { Env } from "../src/env.js";
import { platformDb } from "./db.js";
import {
  APP,
  ctx,
  db,
  fakeEnv,
  resetDb,
  SIGNUP,
  seedInstall,
} from "./fakes.js";

// open-artifacts#5958: multi-provider signup (`signup-multi`) and
// multi-workspace chooser (`choose`), DoR dq3Yp4PywsnN2wrB v8.

const NOW = 1_800_000_000_000;
const CID = BROKER_GOOGLE_CLIENT_ID.staging;
const IP = { "cf-connecting-ip": "192.0.2.42" };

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
    ...deps,
  });
};

const cookieOf = (res: Response, name: string) =>
  res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? null;
const val = (c: string | null) => c?.split(";")[0]?.split("=")[1] ?? "";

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

  it("ignores extra providers listed in SIGNUP_PROVIDERS when credentials are missing", async () => {
    const e = fakeEnv({ SIGNUP_PROVIDERS: "google,microsoft,github,apple" });
    const cfg = (await (
      await call(e, `${SIGNUP}/api/v1/config`)
    ).json()) as Record<string, unknown>;
    expect(cfg.providers).toEqual(["google"]);
    expect((await call(e, `${SIGNUP}/auth/start/microsoft`)).status).toBe(404);
  });

  it("orders configured providers canonically: google, microsoft, github, apple", async () => {
    const e = fakeEnv(ALL_PROVIDER_CREDS);
    const cfg = (await (
      await call(e, `${SIGNUP}/api/v1/config`)
    ).json()) as Record<string, unknown>;
    expect(cfg.providers).toEqual(["google", "microsoft", "github", "apple"]);
  });

  it("runs Microsoft start + callback and refuses cross-provider flow replay", async () => {
    const e = fakeEnv(ALL_PROVIDER_CREDS);
    const start = await call(e, `${SIGNUP}/auth/start/microsoft`);
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location") ?? "");
    expect(loc.origin).toBe("https://login.microsoftonline.com");
    const state = loc.searchParams.get("state") ?? "";
    const flowCookie = `${SIGNUP_FLOW_COOKIE}=${val(cookieOf(start, SIGNUP_FLOW_COOKIE))}`;

    // Replaying a Microsoft flow cookie on GitHub or Google fails closed.
    const replayGh = await call(
      e,
      `${SIGNUP}/auth/callback/github?code=C&state=${state}`,
      { headers: { cookie: flowCookie } },
    );
    expect(replayGh.status).toBe(303);
    expect(replayGh.headers.get("location")).toContain("error=expired");
    expect(cookieOf(replayGh, SIGNUP_COOKIE)).toBeNull();

    const replayGoogle = await call(
      e,
      `${SIGNUP}/auth/callback/google?code=C&state=${state}&bstate=B`,
      { headers: { cookie: flowCookie } },
    );
    expect(replayGoogle.status).toBe(303);
    expect(replayGoogle.headers.get("location")).toContain("error=expired");
    expect(cookieOf(replayGoogle, SIGNUP_COOKIE)).toBeNull();

    // Valid Microsoft callback mints a host-only signup session.
    const cb = await call(
      e,
      `${SIGNUP}/auth/callback/microsoft?code=ms-code&state=${state}`,
      { headers: { cookie: flowCookie } },
      {
        exchange: async (provider) => {
          expect(provider).toBe("microsoft");
          return {
            sub: "ms:sub-1",
            email: "maya@acme.com",
            hd: null,
            authAt: Math.floor(NOW / 1000),
          };
        },
      },
    );
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toBe(`${SIGNUP}/`);
    expect(cookieOf(cb, SIGNUP_COOKIE)).toMatch(/^__Host-oa-signup=/);
  });

  it("supports Apple form_post callback when configured", async () => {
    const e = fakeEnv(ALL_PROVIDER_CREDS);
    const start = await call(e, `${SIGNUP}/auth/start/apple`);
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location") ?? "");
    expect(loc.origin).toBe("https://appleid.apple.com");
    expect(loc.searchParams.get("response_mode")).toBe("form_post");
    const state = loc.searchParams.get("state") ?? "";
    const flowCookie = `${SIGNUP_FLOW_COOKIE}=${val(cookieOf(start, SIGNUP_FLOW_COOKIE))}`;

    const cb = await call(
      e,
      `${SIGNUP}/auth/callback/apple`,
      {
        method: "POST",
        headers: {
          cookie: flowCookie,
          origin: "https://appleid.apple.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ code: "apple-code", state }).toString(),
      },
      {
        exchange: async (provider) => {
          expect(provider).toBe("apple");
          return {
            sub: "apple:sub-9",
            email: "maya@acme.com",
            hd: null,
            authAt: Math.floor(NOW / 1000),
          };
        },
      },
    );
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toBe(`${SIGNUP}/`);
    expect(cookieOf(cb, SIGNUP_COOKIE)).toMatch(/^__Host-oa-signup=/);
  });
});

describe("multi-workspace chooser (#5958)", () => {
  async function signInGoogle(
    e: ReturnType<typeof fakeEnv>,
    claims: Record<string, unknown> = {},
  ) {
    const start = await call(e, `${SIGNUP}/auth/start`);
    const loc = new URL(start.headers.get("location") ?? "");
    const idToken = await new SignJWT({
      iss: "https://accounts.google.com",
      aud: CID,
      sub: "g-maya",
      email: "maya@acme.com",
      email_verified: true,
      hd: "acme.com",
      iat: NOW / 1000,
      exp: NOW / 1000 + 3600,
      nonce: await brokerNonce(
        "i00000signup",
        loc.searchParams.get("nonce") ?? "",
      ),
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .sign(key);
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

  it("lists caller's owned active, paused, and member workspaces without leaking others or deleted ones", async () => {
    const h1 = "a".repeat(64);
    const storeKey = "store-secret-key-for-test";
    const h2 = await memberStoreHash(storeKey, h1);
    const e = fakeEnv({
      SIGNUP_WORKSPACE_CHOOSER: "1",
      MEMBER_INDEX: "1",
      MEMBER_STORE_KEY: storeKey,
      BROKER_REGISTRY: {} as KVNamespace,
      SHARING_EVIDENCE: {
        hashes: async (addrs) => addrs.map(() => h1),
      },
    });
    const { sid, cookie } = await signInGoogle(e);

    // Owned active workspace
    await seedInstall({
      id: "i00000000001",
      slug: "acme",
      state: "active",
      ownerSub: "g-maya",
      version: "0.661.0",
    });
    // Owned paused workspace with custom domain
    await seedInstall({
      id: "i00000000002",
      slug: "harbor-studio",
      state: "active",
      ownerSub: "g-maya",
      lifecycle: { serving_mode: "paused", suspended_at: NOW },
    });
    await db
      .prepare("UPDATE installs SET app_host = ? WHERE id = ?")
      .bind("docs.harbor.studio", "i00000000002")
      .run();
    // Member active workspace (owned by someone else, maya is active in member_index)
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
    // Unrelated private workspace belonging to someone else (MUST NOT appear)
    await seedInstall({
      id: "i00000000004",
      slug: "secret-other",
      state: "active",
      ownerSub: "g-stranger",
    });
    // Deleted workspace owned by maya (MUST NOT appear)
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
    const body = (await res.json()) as { workspaces: unknown[] };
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

    // POST /auth/open with installId mints a silent ticket for caller's own active workspace
    const csrf = await csrfToken(e.env, `signup\n${sid}`);
    const openOwn = await call(e, `${SIGNUP}/auth/open`, {
      method: "POST",
      headers: {
        cookie,
        origin: SIGNUP,
        "content-type": "application/json",
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({ installId: "i00000000001" }),
    });
    expect(openOwn.status).toBe(200);
    const opened = (await openOwn.json()) as { url: string; silent: boolean };
    expect(opened.silent).toBe(true);
    expect(opened.url).toContain(`https://acme.${APP}/auth/login/google`);

    // Refuses someone else's workspace and paused workspace
    for (const badId of ["i00000000004", "i00000000002"]) {
      const r = await call(e, `${SIGNUP}/auth/open`, {
        method: "POST",
        headers: {
          cookie,
          origin: SIGNUP,
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({ installId: badId }),
      });
      expect(r.status).toBe(404);
    }
  });
});
