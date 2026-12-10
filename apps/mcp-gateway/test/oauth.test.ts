import { beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto.js";
import {
  completeAuthorization,
  parseAuthorizeRequest,
  redirectUriProblem,
} from "../src/oauth.js";
import {
  authorizeCode,
  call,
  form,
  hosted,
  makeEnv,
  mcpPost,
  ORIGIN,
  pkce,
  REDIRECT,
  RESOURCE,
  registerClient,
  resetDbs,
  seedInstall,
  tokensFor,
} from "./helpers.js";

const env = makeEnv();
beforeEach(resetDbs);

const get = (path: string) => call(env, new Request(`${ORIGIN}${path}`));

describe("discovery", () => {
  it("serves RFC 9728 protected-resource metadata at the root and the /mcp path form", async () => {
    for (const p of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await get(p);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource: RESOURCE,
        authorization_servers: [ORIGIN],
        bearer_methods_supported: ["header"],
        resource_name: "Open Artifacts",
      });
    }
  });

  it("serves RFC 8414 authorization-server metadata: S256 only, DCR, rotation, revocation", async () => {
    const res = await get("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const m = (await res.json()) as Record<string, unknown>;
    expect(m).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
    });
    expect(m.token_endpoint_auth_methods_supported).toContain("none");
  });

  it("takes the origin from GATEWAY_ORIGIN (a rebrand is config only)", async () => {
    const other = makeEnv({ GATEWAY_ORIGIN: "https://mcp.rebrand.example/" });
    const m = (await (
      await call(
        other,
        new Request(
          "https://mcp.rebrand.example/.well-known/oauth-authorization-server",
        ),
      )
    ).json()) as { issuer: string; token_endpoint: string };
    expect(m.issuer).toBe("https://mcp.rebrand.example");
    expect(m.token_endpoint).toBe("https://mcp.rebrand.example/oauth/token");
  });

  it("refuses other methods on discovery and OAuth endpoints, and 404s unknown paths", async () => {
    expect(
      (
        await call(
          env,
          new Request(`${ORIGIN}/.well-known/oauth-authorization-server`, {
            method: "POST",
          }),
        )
      ).status,
    ).toBe(405);
    expect((await get("/oauth/token")).status).toBe(405);
    expect((await get("/nope")).status).toBe(404);
  });
});

describe("unauthenticated /mcp", () => {
  it.each(["GET", "POST", "DELETE"])(
    "%s answers 401 with the resource_metadata challenge",
    async (method) => {
      const res = await call(
        env,
        new Request(`${ORIGIN}/mcp`, {
          method,
          body: method === "POST" ? "{}" : undefined,
        }),
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      );
    },
  );

  it("an unknown or malformed token is invalid_token, with the same discovery pointer", async () => {
    for (const authorization of [
      "Bearer oagw_at_nope",
      "Bearer ",
      "Basic Zm9vOmJhcg==",
      "Bearer a b",
    ]) {
      const res = await call(
        env,
        new Request(`${ORIGIN}/mcp`, {
          method: "POST",
          headers: { authorization },
          body: "{}",
        }),
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer error="invalid_token", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      );
    }
  });
});

describe("dynamic client registration (RFC 7591)", () => {
  it("registers a public client and stores no secret", async () => {
    const { res, body } = await registerClient(env, {
      redirect_uris: [REDIRECT, "http://localhost:6274/oauth/callback"],
      token_endpoint_auth_method: "none",
      client_name: "Claude",
    });
    expect(res.status).toBe(201);
    expect(body.client_id).toMatch(/^oagw_c_/);
    expect(body.client_secret).toBeUndefined();
    expect(body).toMatchObject({
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  });

  it("registers a confidential client; only the secret's SHA-256 is stored", async () => {
    const { res, body } = await registerClient(env, {
      redirect_uris: [REDIRECT],
    });
    expect(res.status).toBe(201);
    expect(body.token_endpoint_auth_method).toBe("client_secret_basic");
    expect(body.client_secret).toMatch(/^oagw_cs_/);
    const row = await env.GATEWAY_DB.prepare(
      "SELECT secret_hash FROM oauth_clients WHERE client_id = ?",
    )
      .bind(body.client_id)
      .first<{ secret_hash: string }>();
    expect(row?.secret_hash).toBe(await sha256Hex(body.client_secret));
  });

  it("persists grant_types: the default pair, or authorization_code alone", async () => {
    const { body: both } = await registerClient(env);
    const { res, body: codeOnly } = await registerClient(env, {
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
    });
    expect(res.status).toBe(201);
    expect(codeOnly.grant_types).toEqual(["authorization_code"]);
    const row = (id: string) =>
      env.GATEWAY_DB.prepare(
        "SELECT grant_types FROM oauth_clients WHERE client_id = ?",
      )
        .bind(id)
        .first<{ grant_types: string }>();
    expect(JSON.parse((await row(both.client_id))?.grant_types ?? "")).toEqual([
      "authorization_code",
      "refresh_token",
    ]);
    expect(
      JSON.parse((await row(codeOnly.client_id))?.grant_types ?? ""),
    ).toEqual(["authorization_code"]);
  });

  it.each([
    ["no redirect_uris", {}],
    ["empty redirect_uris", { redirect_uris: [] }],
    ["http on a public host", { redirect_uris: ["http://claude.ai/cb"] }],
    ["a fragment", { redirect_uris: ["https://claude.ai/cb#x"] }],
    ["userinfo", { redirect_uris: ["https://u:p@claude.ai/cb"] }],
    ["a wildcard", { redirect_uris: ["https://*.claude.ai/cb"] }],
    ["a custom scheme", { redirect_uris: ["myapp://cb"] }],
    ["javascript:", { redirect_uris: ["javascript:alert(1)"] }],
    ["a relative URI", { redirect_uris: ["/cb"] }],
    [
      "too many URIs",
      {
        redirect_uris: Array.from(
          { length: 11 },
          (_, i) => `https://claude.ai/cb${i}`,
        ),
      },
    ],
  ])("refuses %s as invalid_redirect_uri", async (_name, meta) => {
    const { res, body } = await registerClient(env, meta);
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_redirect_uri");
  });

  it.each([
    ["implicit grant", { grant_types: ["implicit"] }],
    [
      "client_credentials",
      { grant_types: ["authorization_code", "client_credentials"] },
    ],
    ["token response type", { response_types: ["token"] }],
    ["private_key_jwt", { token_endpoint_auth_method: "private_key_jwt" }],
    ["plain PKCE", { code_challenge_method: "plain" }],
    ["a non-string client_name", { client_name: 5 }],
  ])("refuses %s as invalid_client_metadata", async (_name, extra) => {
    const { res, body } = await registerClient(env, {
      redirect_uris: [REDIRECT],
      ...extra,
    });
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_client_metadata");
  });

  it("refuses a non-JSON body", async () => {
    const res = await call(
      env,
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        body: "redirect_uris=x",
      }),
    );
    expect(res.status).toBe(400);
  });

  it("is rate limited per IP", async () => {
    const keys: string[] = [];
    const limited = makeEnv({
      RL_GW_REGISTER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: false };
        },
      } as RateLimit,
    });
    const res = await call(
      limited,
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.9",
        },
        body: JSON.stringify({ redirect_uris: [REDIRECT] }),
      }),
    );
    expect(res.status).toBe(429);
    expect(keys).toEqual(["register:203.0.113.9"]);
    expect(
      await env.GATEWAY_DB.prepare(
        "SELECT COUNT(*) AS n FROM oauth_clients",
      ).first("n"),
    ).toBe(0);
  });

  it("redirectUriProblem allows loopback http for native clients only", () => {
    expect(redirectUriProblem("http://127.0.0.1:33418/cb")).toBeNull();
    expect(redirectUriProblem("http://[::1]:33418/cb")).toBeNull();
    expect(redirectUriProblem("http://localhost/cb")).toBeNull();
    expect(redirectUriProblem("http://localhost.evil.com/cb")).not.toBeNull();
  });
});

describe("/oauth/authorize (Slice 1: validated contract, 501 until the DoR UI)", () => {
  const authorizeUrl = (q: Record<string, string>) =>
    `/oauth/authorize?${new URLSearchParams(q)}`;

  it("a valid request is a clean 501 JSON, no HTML", async () => {
    const { body: c } = await registerClient(env);
    const { challenge } = await pkce();
    const res = await get(
      authorizeUrl({
        response_type: "code",
        client_id: c.client_id,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }),
    );
    expect(res.status).toBe(501);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toMatchObject({
      error: "temporarily_unavailable",
    });
  });

  it("an unknown client or unregistered redirect_uri is a 400 here, never a redirect", async () => {
    const { body: c } = await registerClient(env);
    const unknown = await get(
      authorizeUrl({ client_id: "oagw_c_nope", redirect_uri: REDIRECT }),
    );
    expect(unknown.status).toBe(400);
    const evil = await get(
      authorizeUrl({
        client_id: c.client_id,
        redirect_uri: "https://evil.example/cb",
      }),
    );
    expect(evil.status).toBe(400);
    expect(evil.headers.get("location")).toBeNull();
  });

  it("missing or plain PKCE redirects back with invalid_request and the state", async () => {
    const { body: c } = await registerClient(env);
    const cases: Record<string, string>[] = [
      {},
      { code_challenge: "abc", code_challenge_method: "plain" },
    ];
    for (const extra of cases) {
      const res = await get(
        authorizeUrl({
          response_type: "code",
          client_id: c.client_id,
          redirect_uri: REDIRECT,
          state: "s9",
          ...extra,
        }),
      );
      expect(res.status).toBe(302);
      const to = new URL(res.headers.get("location") as string);
      expect(to.origin + to.pathname).toBe(REDIRECT);
      expect(to.searchParams.get("error")).toBe("invalid_request");
      expect(to.searchParams.get("state")).toBe("s9");
      expect(to.searchParams.get("iss")).toBe(ORIGIN);
    }
  });

  it("a resource other than this gateway's /mcp is invalid_target", async () => {
    const { body: c } = await registerClient(env);
    const { challenge } = await pkce();
    const res = await get(
      authorizeUrl({
        response_type: "code",
        client_id: c.client_id,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "https://other.example/mcp",
      }),
    );
    expect(
      new URL(res.headers.get("location") as string).searchParams.get("error"),
    ).toBe("invalid_target");
  });

  it("completeAuthorization (the Slice 2 contract) redirects with code, state and iss", async () => {
    await seedInstall("iaaaaaaaaaa1", "acme");
    const a = await authorizeCode(env, [hosted("iaaaaaaaaaa1", "acme")]);
    expect(a.code).toMatch(/^oagw_ac_/);
    expect(a.redirect.searchParams.get("state")).toBe("st-1");
    expect(a.redirect.searchParams.get("iss")).toBe(ORIGIN);
  });

  it("refuses a default workspace outside the consented set", async () => {
    const { body: c } = await registerClient(env);
    const { challenge } = await pkce();
    const u = new URL(
      `${ORIGIN}${authorizeUrl({ response_type: "code", client_id: c.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" })}`,
    );
    const p = await parseAuthorizeRequest(u, env);
    if (!p.ok) throw new Error("did not parse");
    await expect(
      completeAuthorization(env, p.request, {
        userId: "u",
        workspaces: [hosted("iaaaaaaaaaa1", "acme")],
        defaultWorkspaceId: "iaaaaaaaaaa2",
      }),
    ).rejects.toThrow(/default workspace/);
  });
});

describe("token endpoint: authorization_code + PKCE S256", () => {
  beforeEach(() => seedInstall("iaaaaaaaaaa1", "acme"));
  const ws = () => [hosted("iaaaaaaaaaa1", "acme")];

  const exchange = (
    a: { clientId: string; code: string; verifier: string },
    over: Record<string, string> = {},
  ) =>
    call(
      env,
      form("/oauth/token", {
        grant_type: "authorization_code",
        code: a.code,
        code_verifier: a.verifier,
        redirect_uri: REDIRECT,
        client_id: a.clientId,
        ...over,
      }),
    );

  it("issues opaque Bearer tokens, stored only as SHA-256", async () => {
    const a = await authorizeCode(env, ws());
    const res = await exchange(a);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const t = (await res.json()) as Record<string, unknown>;
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(t.access_token).toMatch(/^oagw_at_[A-Za-z0-9_-]{43}$/);
    expect(t.refresh_token).toMatch(/^oagw_rt_[A-Za-z0-9_-]{43}$/);
    const rows = await env.GATEWAY_DB.prepare(
      "SELECT token_hash FROM tokens",
    ).all<{ token_hash: string }>();
    const hashes = rows.results.map((r) => r.token_hash).sort();
    expect(hashes).toEqual(
      [
        await sha256Hex(t.access_token as string),
        await sha256Hex(t.refresh_token as string),
      ].sort(),
    );
    const dump = JSON.stringify(
      (
        await env.GATEWAY_DB.prepare(
          "SELECT * FROM tokens UNION ALL SELECT code_hash, grant_id, client_id, redirect_uri, code_challenge, resource, expires_at, used_at FROM auth_codes",
        ).all()
      ).results,
    );
    expect(dump).not.toContain(t.access_token);
    expect(dump).not.toContain(a.code);
  });

  it("refuses a wrong verifier, and the code is spent by the attempt", async () => {
    const a = await authorizeCode(env, ws());
    const { verifier: wrong } = await pkce();
    const bad = await exchange({ ...a, verifier: wrong });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_grant" });
    expect((await exchange(a)).status).toBe(400);
  });

  it("requires code_verifier", async () => {
    const a = await authorizeCode(env, ws());
    const res = await call(
      env,
      form("/oauth/token", {
        grant_type: "authorization_code",
        code: a.code,
        redirect_uri: REDIRECT,
        client_id: a.clientId,
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("refuses a mismatched redirect_uri, another client and another resource", async () => {
    const a1 = await authorizeCode(env, ws());
    expect(
      (await exchange(a1, { redirect_uri: "http://localhost/cb" })).status,
    ).toBe(400);
    const a2 = await authorizeCode(env, ws());
    const { body: other } = await registerClient(env);
    expect((await exchange({ ...a2, clientId: other.client_id })).status).toBe(
      400,
    );
    const a3 = await authorizeCode(env, ws());
    const r3 = await exchange(a3, {
      resource: "https://elsewhere.example/mcp",
    });
    expect(await r3.json()).toMatchObject({ error: "invalid_target" });
  });

  it("a replayed code revokes every token already issued from it", async () => {
    const a = await authorizeCode(env, ws());
    const first = (await (await exchange(a)).json()) as {
      access_token: string;
    };
    const fake = makeEnv({
      DISPATCHER: {
        get: () => ({
          fetch: async () =>
            Response.json({ jsonrpc: "2.0", id: 1, result: {} }),
        }),
      } as unknown as DispatchNamespace,
    });
    expect(
      (
        await call(
          fake,
          mcpPost(first.access_token, {
            jsonrpc: "2.0",
            id: 1,
            method: "ping",
          }),
        )
      ).status,
    ).toBe(200);
    expect((await exchange(a)).status).toBe(400);
    expect(
      (
        await call(
          fake,
          mcpPost(first.access_token, {
            jsonrpc: "2.0",
            id: 1,
            method: "ping",
          }),
        )
      ).status,
    ).toBe(401);
  });

  it("refuses an unknown grant_type, a JSON body and repeated parameters", async () => {
    const { body: c } = await registerClient(env);
    expect(
      await (
        await call(
          env,
          form("/oauth/token", {
            grant_type: "password",
            client_id: c.client_id,
          }),
        )
      ).json(),
    ).toMatchObject({
      error: "unsupported_grant_type",
    });
    const asJson = await call(
      env,
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(asJson.status).toBe(400);
    const repeated = await call(
      env,
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=authorization_code&client_id=${c.client_id}&client_id=${c.client_id}`,
      }),
    );
    expect(await repeated.json()).toMatchObject({ error: "invalid_request" });
  });

  it("authenticates confidential clients by Basic or post, and refuses a wrong secret", async () => {
    const { body: c } = await registerClient(env, {
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "client_secret_post",
    });
    const noSecret = await call(
      env,
      form("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: "x",
        client_id: c.client_id,
      }),
    );
    expect(noSecret.status).toBe(401);
    const wrong = await call(
      env,
      form("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: "x",
        client_id: c.client_id,
        client_secret: "oagw_cs_wrong",
      }),
    );
    expect(wrong.status).toBe(401);
    const right = await call(
      env,
      form("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: "x",
        client_id: c.client_id,
        client_secret: c.client_secret,
      }),
    );
    expect(await right.json()).toMatchObject({ error: "invalid_grant" }); // authenticated, then a bad token
    // A post client may not switch to Basic.
    const basic = await call(
      env,
      form(
        "/oauth/token",
        { grant_type: "refresh_token", refresh_token: "x" },
        { authorization: `Basic ${btoa(`${c.client_id}:${c.client_secret}`)}` },
      ),
    );
    expect(basic.status).toBe(401);
  });

  it("is rate limited by caller IP before client auth: an untrusted client_id never picks the key", async () => {
    const keys: string[] = [];
    const limited = makeEnv({
      RL_GW_TOKEN: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: false };
        },
      } as RateLimit,
    });
    for (const clientId of ["oagw_c_x", "oagw_c_random1", "oagw_c_random2"]) {
      const res = await call(
        limited,
        form(
          "/oauth/token",
          {
            grant_type: "refresh_token",
            refresh_token: "x",
            client_id: clientId,
          },
          { "cf-connecting-ip": "203.0.113.9" },
        ),
      );
      expect(res.status).toBe(429);
    }
    // A fresh client_id per request does not dodge the limit: one IP key.
    expect(keys).toEqual([
      "token:ip:203.0.113.9",
      "token:ip:203.0.113.9",
      "token:ip:203.0.113.9",
    ]);
    keys.length = 0;
    const rv = await call(
      limited,
      form(
        "/oauth/revoke",
        { token: "x", client_id: "oagw_c_x" },
        { "cf-connecting-ip": "203.0.113.9" },
      ),
    );
    expect(rv.status).toBe(429);
    expect(keys).toEqual(["token:ip:203.0.113.9"]);
  });

  it("spends a client's own quota only after it authenticates, so naming its client_id cannot exhaust it", async () => {
    const { body: victim } = await registerClient(env, {
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "client_secret_post",
    });
    const keys: string[] = [];
    const limited = makeEnv({
      RL_GW_TOKEN: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          // IPs pass; every per-client bucket is already empty.
          return { success: key.startsWith("token:ip:") };
        },
      } as RateLimit,
    });
    // An attacker naming the victim's public client_id without its secret.
    const forged = await call(
      limited,
      form(
        "/oauth/token",
        {
          grant_type: "refresh_token",
          refresh_token: "x",
          client_id: victim.client_id,
          client_secret: "oagw_cs_guess",
        },
        { "cf-connecting-ip": "198.51.100.7" },
      ),
    );
    expect(forged.status).toBe(401);
    expect(keys).toEqual(["token:ip:198.51.100.7"]);
    // The real client, authenticated, is limited on its own key.
    keys.length = 0;
    const real = await call(
      limited,
      form(
        "/oauth/token",
        {
          grant_type: "refresh_token",
          refresh_token: "x",
          client_id: victim.client_id,
          client_secret: victim.client_secret,
        },
        { "cf-connecting-ip": "192.0.2.1" },
      ),
    );
    expect(real.status).toBe(429);
    expect(keys).toEqual([
      "token:ip:192.0.2.1",
      `token:client:${victim.client_id}`,
    ]);
    keys.length = 0;
    const rv = await call(
      limited,
      form(
        "/oauth/revoke",
        {
          token: "x",
          client_id: victim.client_id,
          client_secret: victim.client_secret,
        },
        { "cf-connecting-ip": "192.0.2.1" },
      ),
    );
    expect(rv.status).toBe(429);
    expect(keys).toEqual([
      "token:ip:192.0.2.1",
      `token:client:${victim.client_id}`,
    ]);
  });

  it("malformed percent-encoding in Basic credentials is 401 invalid_client, not a 500", async () => {
    const { body: c } = await registerClient(env, {
      redirect_uris: [REDIRECT],
    });
    for (const creds of ["foo%ZZ:bar", `${c.client_id}:bad%E0%A4%A`, "%:%"]) {
      for (const path of ["/oauth/token", "/oauth/revoke"]) {
        const res = await call(
          env,
          form(
            path,
            { grant_type: "refresh_token", refresh_token: "x", token: "x" },
            { authorization: `Basic ${btoa(creds)}` },
          ),
        );
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ error: "invalid_client" });
      }
    }
    // Well-formed Basic still authenticates.
    const ok = await call(
      env,
      form(
        "/oauth/token",
        { grant_type: "refresh_token", refresh_token: "x" },
        {
          authorization: `Basic ${btoa(`${encodeURIComponent(c.client_id)}:${encodeURIComponent(c.client_secret)}`)}`,
        },
      ),
    );
    expect(await ok.json()).toMatchObject({ error: "invalid_grant" });
  });
});

describe("refresh_token rotation and revocation", () => {
  beforeEach(() => seedInstall("iaaaaaaaaaa1", "acme"));
  const refresh = (clientId: string, rt: string) =>
    call(
      env,
      form("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: rt,
        client_id: clientId,
      }),
    );
  const okDispatcher = () =>
    makeEnv({
      DISPATCHER: {
        get: () => ({
          fetch: async () =>
            Response.json({ jsonrpc: "2.0", id: 1, result: {} }),
        }),
      } as unknown as DispatchNamespace,
    });
  const ping = (e: ReturnType<typeof makeEnv>, at: string) =>
    call(e, mcpPost(at, { jsonrpc: "2.0", id: 1, method: "ping" }));

  it("rotates: a new pair each time; the old refresh token is spent", async () => {
    const t = await tokensFor(env, [hosted("iaaaaaaaaaa1", "acme")]);
    const r1 = await refresh(t.clientId, t.refresh_token);
    expect(r1.status).toBe(200);
    const n1 = (await r1.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(n1.refresh_token).not.toBe(t.refresh_token);
    expect(n1.access_token).not.toBe(t.access_token);
    const r2 = await refresh(t.clientId, n1.refresh_token);
    expect(r2.status).toBe(200);
  });

  it("replaying a rotated refresh token revokes the whole grant", async () => {
    const e = okDispatcher();
    const t = await tokensFor(e, [hosted("iaaaaaaaaaa1", "acme")]);
    const n1 = (await (await refresh(t.clientId, t.refresh_token)).json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect((await ping(e, n1.access_token)).status).toBe(200);
    expect((await refresh(t.clientId, t.refresh_token)).status).toBe(400); // replay
    expect((await ping(e, n1.access_token)).status).toBe(401);
    expect((await refresh(t.clientId, n1.refresh_token)).status).toBe(400);
  });

  it("a client registered for authorization_code only gets no refresh token and cannot use the grant", async () => {
    const a = await authorizeCode(
      env,
      [hosted("iaaaaaaaaaa1", "acme")],
      undefined,
      "user-1",
      {
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
      },
    );
    const res = await call(
      env,
      form("/oauth/token", {
        grant_type: "authorization_code",
        code: a.code,
        code_verifier: a.verifier,
        redirect_uri: REDIRECT,
        client_id: a.clientId,
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.access_token).toMatch(/^oagw_at_/);
    expect(body.refresh_token).toBeUndefined();
    const rows = await env.GATEWAY_DB.prepare(
      "SELECT kind FROM tokens WHERE client_id = ?",
    )
      .bind(a.clientId)
      .all<{ kind: string }>();
    expect(rows.results.map((r) => r.kind)).toEqual(["access"]);
    const r = await refresh(a.clientId, "oagw_rt_anything");
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: "unauthorized_client" });
  });

  it("another client cannot use the refresh token", async () => {
    const t = await tokensFor(env, [hosted("iaaaaaaaaaa1", "acme")]);
    const { body: other } = await registerClient(env);
    expect((await refresh(other.client_id, t.refresh_token)).status).toBe(400);
    expect((await refresh(t.clientId, t.refresh_token)).status).toBe(200);
  });

  it("revoking the access token stops it on the very next /mcp call", async () => {
    const e = okDispatcher();
    const t = await tokensFor(e, [hosted("iaaaaaaaaaa1", "acme")]);
    expect((await ping(e, t.access_token)).status).toBe(200);
    const r = await call(
      e,
      form("/oauth/revoke", {
        token: t.access_token,
        token_type_hint: "access_token",
        client_id: t.clientId,
      }),
    );
    expect(r.status).toBe(200);
    expect((await ping(e, t.access_token)).status).toBe(401);
    // The refresh token still works: only the access token was revoked.
    expect((await refresh(t.clientId, t.refresh_token)).status).toBe(200);
  });

  it("revoking the refresh token revokes the grant and its access tokens", async () => {
    const e = okDispatcher();
    const t = await tokensFor(e, [hosted("iaaaaaaaaaa1", "acme")]);
    await call(
      e,
      form("/oauth/revoke", { token: t.refresh_token, client_id: t.clientId }),
    );
    expect((await ping(e, t.access_token)).status).toBe(401);
    expect((await refresh(t.clientId, t.refresh_token)).status).toBe(400);
  });

  it("revocation of an unknown or another client's token is a silent 200 no-op", async () => {
    const e = okDispatcher();
    const t = await tokensFor(e, [hosted("iaaaaaaaaaa1", "acme")]);
    const { body: other } = await registerClient(e);
    expect(
      (
        await call(
          e,
          form("/oauth/revoke", {
            token: "oagw_at_unknown",
            client_id: t.clientId,
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          e,
          form("/oauth/revoke", {
            token: t.access_token,
            client_id: other.client_id,
          }),
        )
      ).status,
    ).toBe(200);
    expect((await ping(e, t.access_token)).status).toBe(200);
  });

  it("an expired access token is refused", async () => {
    const e = okDispatcher();
    const t = await tokensFor(e, [hosted("iaaaaaaaaaa1", "acme")]);
    await e.GATEWAY_DB.prepare(
      "UPDATE tokens SET expires_at = ? WHERE kind = 'access'",
    )
      .bind(Date.now() - 1)
      .run();
    expect((await ping(e, t.access_token)).status).toBe(401);
  });
});
