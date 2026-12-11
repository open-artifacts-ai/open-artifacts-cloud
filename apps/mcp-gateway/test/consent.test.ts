// /oauth/authorize (GET + POST) and /oauth/callback (cloud #849 Slice 2): the
// DoR consent screen, CSRF, the SSRF guard on the typed workspace URL, deny,
// the upstream OAuth handoff, and the end-to-end path to a working /mcp call.
// Every upstream is an in-memory fake; nothing sleeps.

import { env as testEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CALLBACK_PATH,
  CSRF_COOKIE,
  FLOW_COOKIE,
  normalizeWorkspaceUrl,
} from "../src/authorize.js";
import {
  BUSY_SCRIPT,
  busyScriptHash,
  esc,
  URL_PROBLEM_COPY,
} from "../src/consent.js";
import { base64url, sha256Hex } from "../src/crypto.js";
import type { Deps } from "../src/upstream.js";
import {
  call,
  form,
  makeEnv,
  mcpPost,
  ORIGIN,
  pkce,
  REDIRECT,
  RESOURCE,
  registerClient,
  resetDbs,
} from "./helpers.js";

const env = makeEnv();
const db = (testEnv as unknown as { GATEWAY_DB: D1Database }).GATEWAY_DB;
beforeEach(resetDbs);

const WS = "ws.example.com";
const WS_ORIGIN = `https://${WS}`;
const UP_AT = "upstream-access-SECRET-abc";
const UP_RT = "upstream-refresh-SECRET-def";

// --- A fake Open Artifacts workspace (RFC 9728 + RFC 8414 + DCR + token + /mcp)

interface FakeOpts {
  /** Protected-resource metadata; null answers 404 on both paths (not OA). */
  prm?: Record<string, unknown> | null;
  asMeta?: Record<string, unknown>;
  tokenStatus?: number;
}

function fakeWorkspace(o: FakeOpts = {}) {
  const seen: {
    method: string;
    url: string;
    body: string;
    headers: Headers;
  }[] = [];
  const codes = new Map<string, { challenge: string; clientId: string }>();
  let registrations = 0;
  const j = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetcher = (async (input: string, init: RequestInit = {}) => {
    const u = new URL(input);
    const body = init.body ? await new Response(init.body).text() : "";
    const headers = new Headers(init.headers);
    seen.push({ method: init.method ?? "GET", url: input, body, headers });
    if (u.origin !== WS_ORIGIN) return new Response("nope", { status: 404 });
    switch (u.pathname) {
      case "/.well-known/oauth-protected-resource/mcp":
      case "/.well-known/oauth-protected-resource":
        if (o.prm === null) return new Response("not found", { status: 404 });
        return j(
          o.prm ?? {
            resource: `${WS_ORIGIN}/mcp`,
            authorization_servers: [WS_ORIGIN],
          },
        );
      case "/.well-known/oauth-authorization-server":
        return j(
          o.asMeta ?? {
            issuer: WS_ORIGIN,
            authorization_endpoint: `${WS_ORIGIN}/oauth/authorize`,
            token_endpoint: `${WS_ORIGIN}/oauth/token`,
            registration_endpoint: `${WS_ORIGIN}/oauth/register`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          },
        );
      case "/oauth/register": {
        registrations++;
        const m = JSON.parse(body);
        expect(m.redirect_uris).toEqual([`${ORIGIN}${CALLBACK_PATH}`]);
        expect(m.token_endpoint_auth_method).toBe("none");
        return j({ client_id: `up-client-${registrations}`, ...m }, 201);
      }
      case "/oauth/token": {
        if (o.tokenStatus) return j({ error: "invalid_grant" }, o.tokenStatus);
        const f = new URLSearchParams(body);
        const c = codes.get(f.get("code") ?? "");
        const digest = new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(f.get("code_verifier") ?? ""),
          ),
        );
        if (
          !c ||
          f.get("grant_type") !== "authorization_code" ||
          f.get("client_id") !== c.clientId ||
          f.get("redirect_uri") !== `${ORIGIN}${CALLBACK_PATH}` ||
          f.get("resource") !== `${WS_ORIGIN}/mcp` ||
          base64url(digest) !== c.challenge
        )
          return j({ error: "invalid_grant" }, 400);
        codes.delete(f.get("code") as string);
        return j({
          access_token: UP_AT,
          refresh_token: UP_RT,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      case "/mcp": {
        if (headers.get("authorization") !== `Bearer ${UP_AT}`)
          return new Response("unauthorized", { status: 401 });
        const msg = JSON.parse(body);
        return j({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
      }
    }
    return new Response("nope", { status: 404 });
  }) as unknown as typeof fetch;
  /** The user signs in upstream and approves: the upstream's redirect back to the gateway. */
  const approveAt = (authorizeUrl: string) => {
    const a = new URL(authorizeUrl);
    const code = `up-code-${codes.size + 1}`;
    codes.set(code, {
      challenge: a.searchParams.get("code_challenge") as string,
      clientId: a.searchParams.get("client_id") as string,
    });
    const back = new URL(a.searchParams.get("redirect_uri") as string);
    back.searchParams.set("code", code);
    back.searchParams.set("state", a.searchParams.get("state") as string);
    back.searchParams.set("iss", WS_ORIGIN);
    return back.toString();
  };
  return {
    seen,
    approveAt,
    registrations: () => registrations,
    deps: {
      fetcher,
      resolve: async () => ["93.184.215.14"],
    } satisfies Deps,
  };
}

// --- Driving the browser side -------------------------------------------------

async function startAuthorize(over: Record<string, string> = {}) {
  const { body: client } = await registerClient(env, {
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    client_name: "Claude",
  });
  const { verifier, challenge } = await pkce();
  const params: Record<string, string> = {
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "client-state-1",
    resource: RESOURCE,
    ...over,
  };
  return { clientId: client.client_id, verifier, params };
}

const authorizeGet = (params: Record<string, string>, deps: Deps = {}) =>
  call(
    env,
    new Request(`${ORIGIN}/oauth/authorize?${new URLSearchParams(params)}`),
    deps,
  );

/** The cookie value a response sets, or null. */
function setCookie(res: Response, name: string): string | null {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    if (pair.slice(0, i) === name) return pair.slice(i + 1);
  }
  return null;
}

/** Every hidden input of the rendered form, as the browser would post it. */
function hiddenFields(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(
    /<input type="hidden" name="([^"]+)" value="([^"]*)">/g,
  ))
    out[m[1]] = m[2]
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  return out;
}

/** GET the consent page, then what the browser has to post it back. */
async function openConsent(over: Record<string, string> = {}) {
  const start = await startAuthorize(over);
  const res = await authorizeGet(start.params);
  expect(res.status).toBe(200);
  const html = await res.text();
  const nonce = setCookie(res, CSRF_COOKIE) as string;
  expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return { ...start, res, html, nonce, fields: hiddenFields(html) };
}

const submit = (
  c: { nonce: string; fields: Record<string, string> },
  extra: Record<string, string>,
  deps: Deps = {},
  headers: Record<string, string> = {},
) =>
  call(
    env,
    form(
      "/oauth/authorize",
      { ...c.fields, ...extra },
      {
        cookie: `${CSRF_COOKIE}=${c.nonce}`,
        "sec-fetch-site": "same-origin",
        origin: ORIGIN,
        ...headers,
      },
    ),
    deps,
  );

const callbackGet = (url: string, flow: string | null, deps: Deps = {}) =>
  call(
    env,
    new Request(url, {
      headers: flow ? { cookie: `${FLOW_COOKIE}=${flow}` } : {},
    }),
    deps,
  );

/** Consent → approve with the workspace URL → the upstream sign-in redirect. */
async function approveFlow(fake = fakeWorkspace(), workspaceUrl = WS) {
  const c = await openConsent();
  const res = await submit(
    c,
    { decision: "approve", workspace_url: workspaceUrl },
    fake.deps,
  );
  expect(res.status).toBe(303);
  return {
    ...c,
    fake,
    upstreamAuthorize: res.headers.get("location") as string,
    flow: setCookie(res, FLOW_COOKIE) as string,
    res,
  };
}

// --- GET /oauth/authorize -------------------------------------------------------

describe("GET /oauth/authorize: the DoR consent page", () => {
  it("renders the Default state with the DoR's card, permissions, note and actions", async () => {
    const c = await openConsent();
    const h = c.html;
    expect(h).toMatch(/^<!doctype html>/);
    for (const cls of [
      'class="oauth-viewport"',
      'class="oauth-header"',
      'class="consent-card"',
      'class="client-row"',
      'class="card-h1"',
      'class="custom-box"',
      'class="perm-list"',
      'class="sec-note"',
      'class="actions"',
      'class="foot-line"',
    ])
      expect(h).toContain(cls);
    expect(h).toContain("Connect Claude to Open Artifacts");
    expect(h).toContain('Redirects to <span class="mono">claude.ai</span>');
    expect(h).toContain('<use href="#logo-claude"/>');
    expect(h).toContain("Publish and read artifacts as you");
    expect(h).toContain("Manage live data");
    expect(h).toContain("Delete and share as you");
    expect(h).toContain("Only approve if you just started this from Claude.");
    expect(h).toContain("Custom or self-hosted domain");
    expect(h).toContain('name="decision" value="approve"');
    expect(h).toContain('name="decision" value="deny"');
    expect(h).toContain("Must be a public HTTPS Open Artifacts instance");
    expect(h).not.toContain('role="alert"');
    // Light and dark tokens, both.
    expect(h).toContain("--oa-bg: #eef0f3;");
    expect(h).toContain("@media (prefers-color-scheme: dark)");
    expect(h).toContain("--oa-bg: #131518;");
    expect(h).toContain("mcp.example-gateway.test");
  });

  it("carries the validated request back in hidden fields, with a CSRF token", async () => {
    const c = await openConsent();
    expect(c.fields).toMatchObject({
      response_type: "code",
      client_id: c.clientId,
      redirect_uri: REDIRECT,
      code_challenge: c.params.code_challenge,
      code_challenge_method: "S256",
      state: "client-state-1",
      resource: RESOURCE,
    });
    expect(c.fields.csrf).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(c.fields.csrf).not.toBe(c.nonce);
  });

  it("sets the CSRF cookie HttpOnly, Secure, SameSite=Lax, host-only, short-lived", async () => {
    const c = await openConsent();
    const raw = c.res.headers
      .getSetCookie()
      .find((s) => s.startsWith(`${CSRF_COOKIE}=`)) as string;
    expect(raw).toMatch(/; HttpOnly/);
    expect(raw).toMatch(/; Secure/);
    expect(raw).toMatch(/; SameSite=Lax/);
    expect(raw).toMatch(/; Path=\//);
    expect(raw).not.toMatch(/Domain=/i);
    expect(raw).toMatch(/; Max-Age=600/);
  });

  it("sends a strict CSP: nothing but inline styles and the one hashed script", async () => {
    const c = await openConsent();
    const csp = c.res.headers.get("content-security-policy") as string;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain(`script-src ${await busyScriptHash()}`);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'self' https:");
    expect(csp).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
    expect(c.res.headers.get("x-frame-options")).toBe("DENY");
    expect(c.res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(c.res.headers.get("cache-control")).toBe("no-store");
    expect(c.res.headers.get("x-content-type-options")).toBe("nosniff");
    // The page's only script is exactly the hashed one.
    const scripts = [...c.html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts.map((m) => m[1])).toEqual([BUSY_SCRIPT]);
    const d = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(BUSY_SCRIPT),
      ),
    );
    let bin = "";
    for (const b of d) bin += String.fromCharCode(b);
    expect(await busyScriptHash()).toBe(`'sha256-${btoa(bin)}'`);
    expect(c.html).not.toMatch(/\son[a-z]+=/i); // no inline handlers
  });

  it("has the Submitting state: a busy label the script switches to", async () => {
    const c = await openConsent();
    expect(c.html).toContain('<span class="busy-lbl">Connecting…</span>');
    expect(c.html).toContain('id="consent-form"');
    expect(c.html).toContain('.consent-card[data-busy="approve"] .busy-lbl');
  });

  it("a loopback (native app) redirect_uri is admitted to form-action by origin", async () => {
    const { body: client } = await registerClient(env, {
      redirect_uris: ["http://127.0.0.1:33418/cb"],
      token_endpoint_auth_method: "none",
    });
    const { challenge } = await pkce();
    const res = await authorizeGet({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "http://127.0.0.1:33418/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    expect(res.headers.get("content-security-policy")).toContain(
      "form-action 'self' https: http://127.0.0.1:33418",
    );
    // No client_name: the redirect host names the client, without Claude's mark.
    const h = await res.text();
    expect(h).toContain("Connect 127.0.0.1:33418 to Open Artifacts");
    expect(h).not.toContain('<use href="#logo-claude"/>');
  });

  it("escapes every client-controlled value (client_name, state, scope)", async () => {
    const evil = `"><script>alert(1)</script><img src=x onerror=alert(2)>`;
    const { body: client } = await registerClient(env, {
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      client_name: evil,
    });
    const { challenge } = await pkce();
    const res = await authorizeGet({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: evil,
      scope: evil,
    });
    expect(res.status).toBe(200);
    const h = await res.text();
    expect(h).not.toContain("<script>alert");
    expect(h).not.toContain("<img");
    expect(h).toContain(esc(evil));
    // The state still round-trips exactly through the form.
    expect(hiddenFields(h).state).toBe(evil);
  });

  it("Invalid OAuth request: an unknown client is the DoR error card, 400, no redirect", async () => {
    const res = await authorizeGet({
      response_type: "code",
      client_id: "oagw_c_nope",
      redirect_uri: REDIRECT,
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const h = await res.text();
    expect(h).toContain("This connection request isn&#39;t valid");
    expect(h).toContain('class="ws-err" role="alert"');
    expect(h).toContain("Unknown client_id.");
    expect(h).not.toContain("<form");
    expect(h).not.toContain("<script");
    expect(res.headers.get("content-security-policy")).toContain(
      "form-action 'none'",
    );
  });

  it("Invalid OAuth request: an unregistered redirect_uri is a 400 page, never a redirect", async () => {
    const s = await startAuthorize({ redirect_uri: "https://evil.example/cb" });
    const res = await authorizeGet(s.params);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("Redirect_uri is not registered");
  });

  it("missing PKCE, response_type other than code, or a foreign resource redirect with the error and state", async () => {
    const cases: [Record<string, string>, string][] = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ resource: "https://other.example.com/mcp" }, "invalid_target"],
    ];
    for (const [over, error] of cases) {
      const s = await startAuthorize(over);
      const res = await authorizeGet(s.params);
      expect(res.status).toBe(302);
      const to = new URL(res.headers.get("location") as string);
      expect(to.origin + to.pathname).toBe(REDIRECT);
      expect(to.searchParams.get("error")).toBe(error);
      expect(to.searchParams.get("state")).toBe("client-state-1");
      expect(res.headers.getSetCookie()).toEqual([]);
    }
  });

  it("refuses other methods", async () => {
    const res = await call(
      env,
      new Request(`${ORIGIN}/oauth/authorize`, { method: "PUT" }),
    );
    expect(res.status).toBe(405);
  });
});

// --- POST /oauth/authorize -----------------------------------------------------

describe("POST /oauth/authorize: CSRF and fetch metadata", () => {
  it("refuses a cross-site post (Sec-Fetch-Site) before anything else", async () => {
    const c = await openConsent();
    for (const site of ["cross-site", "same-site", "none"]) {
      const res = await submit(
        c,
        { decision: "deny" },
        {},
        { "sec-fetch-site": site },
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("refuses a foreign Origin", async () => {
    const c = await openConsent();
    const res = await submit(
      c,
      { decision: "deny" },
      {},
      { origin: "https://evil.example.com" },
    );
    expect(res.status).toBe(403);
  });

  it("refuses a missing or mismatched CSRF token or cookie", async () => {
    const c = await openConsent();
    const other = await openConsent();
    const cases = [
      { ...c, fields: { ...c.fields, csrf: "" } },
      { ...c, fields: { ...c.fields, csrf: other.fields.csrf } },
      { ...c, nonce: other.nonce },
      { ...c, nonce: "" },
    ];
    for (const k of cases) {
      const res = await submit(k, { decision: "deny" });
      expect(res.status).toBe(403);
      expect(res.headers.get("location")).toBeNull();
      expect(await res.text()).toContain("This page has expired");
    }
  });

  it("the CSRF token is bound to the request: a changed carried parameter fails", async () => {
    const c = await openConsent();
    for (const [k, v] of [
      ["state", "another-state"],
      ["code_challenge", (await pkce()).challenge],
    ]) {
      const res = await submit(
        { ...c, fields: { ...c.fields, [k]: v } },
        { decision: "deny" },
      );
      expect(res.status).toBe(403);
    }
  });

  it("re-validates the carried request: an unregistered redirect_uri is a 400 page", async () => {
    const c = await openConsent();
    const res = await submit(
      {
        ...c,
        fields: { ...c.fields, redirect_uri: "https://evil.example/cb" },
      },
      { decision: "deny" },
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("refuses a non-form body and repeated fields", async () => {
    const c = await openConsent();
    const json = await call(
      env,
      new Request(`${ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${CSRF_COOKIE}=${c.nonce}`,
        },
        body: "{}",
      }),
    );
    expect(json.status).toBe(400);
    const body = `${new URLSearchParams({ ...c.fields, decision: "deny" })}&decision=approve`;
    const rep = await call(
      env,
      new Request(`${ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `${CSRF_COOKIE}=${c.nonce}`,
        },
        body,
      }),
    );
    expect(rep.status).toBe(400);
  });
});

describe("POST /oauth/authorize: deny", () => {
  it("redirects back (303) with access_denied, the state and iss, and clears the CSRF cookie", async () => {
    const c = await openConsent();
    const res = await submit(c, { decision: "deny" });
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location") as string);
    expect(to.origin + to.pathname).toBe(REDIRECT);
    expect(to.searchParams.get("error")).toBe("access_denied");
    expect(to.searchParams.get("state")).toBe("client-state-1");
    expect(to.searchParams.get("iss")).toBe(ORIGIN);
    expect(to.searchParams.get("code")).toBeNull();
    expect(setCookie(res, CSRF_COOKIE)).toBe("");
  });
});

describe("POST /oauth/authorize: the workspace URL (SSRF guard + OA check)", () => {
  const expectProblem = async (
    res: Response,
    problem: keyof typeof URL_PROBLEM_COPY,
    typed: string,
  ) => {
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    const h = await res.text();
    expect(h).toContain(
      `<div id="custom-domain-msg" class="ws-err" role="alert">${esc(URL_PROBLEM_COPY[problem])}</div>`,
    );
    expect(h).toContain('class="inp err"');
    expect(h).toContain('aria-invalid="true"');
    expect(h).toContain(`value="${esc(typed)}"`);
    // Still a working form: a fresh submit with the same token is accepted.
    expect(hiddenFields(h).csrf).toBeTruthy();
  };

  it("Invalid URL: empty, or not a URL", async () => {
    const c = await openConsent();
    const fake = fakeWorkspace();
    await expectProblem(
      await submit(c, { decision: "approve", workspace_url: "  " }, fake.deps),
      "empty",
      "  ",
    );
    await expectProblem(
      await submit(
        c,
        { decision: "approve", workspace_url: "https://exa mple.com" },
        fake.deps,
      ),
      "invalid",
      "https://exa mple.com",
    );
    expect(fake.seen).toEqual([]);
  });

  it("Blocked URL: http, other ports, IP literals, private and internal names never leave the gateway", async () => {
    const fake = fakeWorkspace();
    const c = await openConsent();
    const cases: [string, keyof typeof URL_PROBLEM_COPY][] = [
      ["http://192.168.1.40", "insecure"],
      ["http://ws.example.com", "insecure"],
      ["https://ws.example.com:8443", "insecure"],
      ["https://192.168.1.40", "private"],
      ["https://127.0.0.1", "private"],
      ["https://[::1]", "private"],
      ["169.254.169.254", "private"],
      ["https://localhost", "private"],
      ["https://metadata.google.internal", "private"],
      ["https://intranet.corp", "private"],
    ];
    for (const [typed, problem] of cases)
      await expectProblem(
        await submit(
          c,
          { decision: "approve", workspace_url: typed },
          fake.deps,
        ),
        problem,
        typed,
      );
    expect(fake.seen).toEqual([]);
  });

  it("Blocked URL: a public name that resolves to a private address (DNS rebinding)", async () => {
    const fake = fakeWorkspace();
    const c = await openConsent();
    const res = await submit(
      c,
      { decision: "approve", workspace_url: WS },
      { ...fake.deps, resolve: async () => ["10.0.0.5"] },
    );
    await expectProblem(res, "private", WS);
    expect(fake.seen).toEqual([]);
  });

  it("Non-OA URL: no protected-resource metadata", async () => {
    const fake = fakeWorkspace({ prm: null });
    const c = await openConsent();
    await expectProblem(
      await submit(c, { decision: "approve", workspace_url: WS }, fake.deps),
      "not_open_artifacts",
      WS,
    );
  });

  it("Non-OA URL: metadata for another origin, a non-PKCE server, or a mismatched issuer", async () => {
    for (const opts of [
      {
        prm: {
          resource: "https://elsewhere.example.com/mcp",
          authorization_servers: [WS_ORIGIN],
        },
      },
      {
        asMeta: {
          issuer: WS_ORIGIN,
          authorization_endpoint: `${WS_ORIGIN}/oauth/authorize`,
          token_endpoint: `${WS_ORIGIN}/oauth/token`,
          registration_endpoint: `${WS_ORIGIN}/oauth/register`,
          code_challenge_methods_supported: ["plain"],
        },
      },
      {
        asMeta: {
          issuer: "https://attacker.example.com",
          authorization_endpoint: `${WS_ORIGIN}/oauth/authorize`,
          token_endpoint: `${WS_ORIGIN}/oauth/token`,
          registration_endpoint: `${WS_ORIGIN}/oauth/register`,
          code_challenge_methods_supported: ["S256"],
        },
      },
      {
        asMeta: {
          issuer: WS_ORIGIN,
          authorization_endpoint: `${WS_ORIGIN}/oauth/authorize`,
          token_endpoint: "https://10.0.0.1/token",
          registration_endpoint: `${WS_ORIGIN}/oauth/register`,
          code_challenge_methods_supported: ["S256"],
        },
      },
    ] satisfies FakeOpts[]) {
      const fake = fakeWorkspace(opts);
      const c = await openConsent();
      await expectProblem(
        await submit(c, { decision: "approve", workspace_url: WS }, fake.deps),
        "not_open_artifacts",
        WS,
      );
      expect(fake.registrations()).toBe(0);
    }
  });

  it("approvals are rate limited per IP, before any outbound hop", async () => {
    const limited = makeEnv({
      RL_GW_REGISTER: {
        limit: async () => ({ success: false }),
      } as unknown as RateLimit,
    });
    const c = await openConsent();
    const fake = fakeWorkspace();
    const res = await call(
      limited,
      form(
        "/oauth/authorize",
        { ...c.fields, decision: "approve", workspace_url: WS },
        {
          cookie: `${CSRF_COOKIE}=${c.nonce}`,
          "sec-fetch-site": "same-origin",
        },
      ),
      fake.deps,
    );
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("Too many attempts");
    expect(fake.seen).toEqual([]);
  });

  it("an unknown decision is refused", async () => {
    const c = await openConsent();
    const res = await submit(c, { decision: "maybe" });
    expect(res.status).toBe(400);
  });

  it("normalizes a bare domain to https, keeps an explicit scheme", () => {
    expect(normalizeWorkspaceUrl(" ws.example.com ")).toBe(
      "https://ws.example.com",
    );
    expect(normalizeWorkspaceUrl("http://x.example.com")).toBe(
      "http://x.example.com",
    );
  });
});

describe("POST /oauth/authorize: approve hands off to the workspace's sign-in", () => {
  it("redirects (303) to the upstream authorize endpoint with PKCE S256, state and resource", async () => {
    const a = await approveFlow();
    const to = new URL(a.upstreamAuthorize);
    expect(to.origin + to.pathname).toBe(`${WS_ORIGIN}/oauth/authorize`);
    expect(to.searchParams.get("response_type")).toBe("code");
    expect(to.searchParams.get("client_id")).toBe("up-client-1");
    expect(to.searchParams.get("redirect_uri")).toBe(
      `${ORIGIN}${CALLBACK_PATH}`,
    );
    expect(to.searchParams.get("code_challenge_method")).toBe("S256");
    expect(to.searchParams.get("code_challenge")).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    expect(to.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(to.searchParams.get("resource")).toBe(`${WS_ORIGIN}/mcp`);
    // Nothing of the caller's request leaks to the upstream.
    expect(a.upstreamAuthorize).not.toContain(a.params.code_challenge);
    expect(a.upstreamAuthorize).not.toContain("client-state-1");
    expect(a.flow).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(setCookie(a.res, CSRF_COOKIE)).toBe("");
  });

  it("stores the pending consent with only hashes and a sealed verifier", async () => {
    const a = await approveFlow();
    const state = new URL(a.upstreamAuthorize).searchParams.get(
      "state",
    ) as string;
    const row = await db
      .prepare("SELECT * FROM pending_authorizations")
      .first<Record<string, unknown>>();
    expect(row?.state_hash).toBe(await sha256Hex(state));
    expect(row?.browser_hash).toBe(await sha256Hex(a.flow));
    expect(row?.upstream_verifier_sealed).toMatch(/^v1\./);
    expect(JSON.stringify(row)).not.toContain(state);
    expect(JSON.stringify(row)).not.toContain(a.flow);
    expect(row?.client_state).toBe("client-state-1");
    expect(row?.workspace_origin).toBe(WS_ORIGIN);
  });

  it("registers the gateway at an upstream once, then reuses it", async () => {
    const fake = fakeWorkspace();
    await approveFlow(fake);
    await approveFlow(fake, `https://${WS}/`);
    expect(fake.registrations()).toBe(1);
    const n = await db
      .prepare("SELECT COUNT(*) AS n FROM upstream_clients")
      .first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("every server-side hop went through the guard to the typed workspace only", async () => {
    const a = await approveFlow();
    expect(a.fake.seen.map((s) => new URL(s.url).origin)).toEqual(
      a.fake.seen.map(() => WS_ORIGIN),
    );
  });
});

// --- GET /oauth/callback -----------------------------------------------------------

describe("GET /oauth/callback", () => {
  it("an unknown state is the expired page: 400, no redirect, no code", async () => {
    const a = await approveFlow();
    const back = new URL(a.fake.approveAt(a.upstreamAuthorize));
    back.searchParams.set("state", "not-the-state");
    const res = await callbackGet(back.toString(), a.flow, a.fake.deps);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("This sign-in has expired");
  });

  it("a missing state or a repeated parameter is refused", async () => {
    const a = await approveFlow();
    const res = await callbackGet(
      `${ORIGIN}${CALLBACK_PATH}?code=x`,
      a.flow,
      a.fake.deps,
    );
    expect(res.status).toBe(400);
    const back = a.fake.approveAt(a.upstreamAuthorize);
    const rep = await callbackGet(`${back}&code=y`, a.flow, a.fake.deps);
    expect(rep.status).toBe(400);
  });

  it("an expired pending consent is refused", async () => {
    const a = await approveFlow();
    await db
      .prepare("UPDATE pending_authorizations SET expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    const res = await callbackGet(
      a.fake.approveAt(a.upstreamAuthorize),
      a.flow,
      a.fake.deps,
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("another browser (no or wrong flow cookie) cannot complete it, and it is spent", async () => {
    const a = await approveFlow();
    const back = a.fake.approveAt(a.upstreamAuthorize);
    expect((await callbackGet(back, null, a.fake.deps)).status).toBe(400);
    // Spent by the failed attempt: the right browser cannot replay it either.
    expect((await callbackGet(back, a.flow, a.fake.deps)).status).toBe(400);
    const b = await approveFlow();
    const res = await callbackGet(
      b.fake.approveAt(b.upstreamAuthorize),
      a.flow,
      b.fake.deps,
    );
    expect(res.status).toBe(400);
  });

  it("an upstream error (the user declined there) returns access_denied with the caller's state", async () => {
    const a = await approveFlow();
    const back = new URL(`${ORIGIN}${CALLBACK_PATH}`);
    back.searchParams.set("error", "access_denied");
    back.searchParams.set(
      "state",
      new URL(a.upstreamAuthorize).searchParams.get("state") as string,
    );
    const res = await callbackGet(back.toString(), a.flow, a.fake.deps);
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location") as string);
    expect(to.origin + to.pathname).toBe(REDIRECT);
    expect(to.searchParams.get("error")).toBe("access_denied");
    expect(to.searchParams.get("state")).toBe("client-state-1");
    expect(to.searchParams.get("code")).toBeNull();
  });

  it("a mismatched iss (RFC 9207 mix-up) is refused", async () => {
    const a = await approveFlow();
    const back = new URL(a.fake.approveAt(a.upstreamAuthorize));
    back.searchParams.set("iss", "https://attacker.example.com");
    const res = await callbackGet(back.toString(), a.flow, a.fake.deps);
    const to = new URL(res.headers.get("location") as string);
    expect(to.searchParams.get("error")).toBe("access_denied");
    expect(to.searchParams.get("code")).toBeNull();
  });

  it("a failed upstream token exchange returns server_error, no code, no grant", async () => {
    const fake = fakeWorkspace({ tokenStatus: 400 });
    const a = await approveFlow(fake);
    const res = await callbackGet(
      fake.approveAt(a.upstreamAuthorize),
      a.flow,
      fake.deps,
    );
    const to = new URL(res.headers.get("location") as string);
    expect(to.searchParams.get("error")).toBe("server_error");
    expect(to.searchParams.get("state")).toBe("client-state-1");
    expect(to.searchParams.get("code")).toBeNull();
    const n = await db
      .prepare("SELECT COUNT(*) AS n FROM grants")
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("happy path: code → /oauth/token → /mcp reaches the workspace with the sealed upstream token", async () => {
    const a = await approveFlow();
    const res = await callbackGet(
      a.fake.approveAt(a.upstreamAuthorize),
      a.flow,
      a.fake.deps,
    );
    expect(res.status).toBe(302);
    expect(setCookie(res, FLOW_COOKIE)).toBe("");
    const loc = res.headers.get("location") as string;
    const to = new URL(loc);
    expect(to.origin + to.pathname).toBe(REDIRECT);
    expect(to.searchParams.get("state")).toBe("client-state-1");
    expect(to.searchParams.get("iss")).toBe(ORIGIN);
    const code = to.searchParams.get("code") as string;
    expect(code).toMatch(/^oagw_ac_/);
    // No upstream secret in the URL.
    for (const secret of [UP_AT, UP_RT]) expect(loc).not.toContain(secret);

    // The upstream tokens are sealed at rest.
    const ws = await db
      .prepare("SELECT * FROM grant_workspaces")
      .first<Record<string, unknown>>();
    expect(ws?.kind).toBe("custom");
    expect(ws?.workspace_id).toBe(`custom:${WS}`);
    expect(ws?.origin).toBe(WS_ORIGIN);
    expect(ws?.upstream_access_sealed).toMatch(/^v1\./);
    expect(ws?.upstream_refresh_sealed).toMatch(/^v1\./);
    expect(ws?.upstream_expires_at).toBeGreaterThan(Date.now());
    const dump = JSON.stringify(
      (
        await db
          .prepare(
            "SELECT * FROM grant_workspaces, pending_authorizations, upstream_clients",
          )
          .all()
      ).results,
    );
    expect(dump).not.toContain(UP_AT);
    expect(dump).not.toContain(UP_RT);

    // The caller redeems the gateway code with its own PKCE verifier.
    const tok = await call(
      env,
      form("/oauth/token", {
        grant_type: "authorization_code",
        code,
        code_verifier: a.verifier,
        redirect_uri: REDIRECT,
        client_id: a.clientId,
        resource: RESOURCE,
      }),
    );
    expect(tok.status).toBe(200);
    const t = (await tok.json()) as { access_token: string };
    expect(t.access_token).toMatch(/^oagw_at_/);
    expect(t.access_token).not.toBe(UP_AT);

    // /mcp forwards to the workspace with the upstream token, never the gateway's.
    const mcp = await call(
      env,
      mcpPost(t.access_token, { jsonrpc: "2.0", id: 7, method: "tools/list" }),
      a.fake.deps,
    );
    expect(mcp.status).toBe(200);
    expect(await mcp.json()).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { tools: [] },
    });
    const hop = a.fake.seen.at(-1);
    expect(hop?.url).toBe(`${WS_ORIGIN}/mcp`);
    expect(hop?.headers.get("authorization")).toBe(`Bearer ${UP_AT}`);

    // The pending consent is single use.
    const again = await callbackGet(
      a.fake.approveAt(a.upstreamAuthorize),
      a.flow,
      a.fake.deps,
    );
    expect(again.status).toBe(400);
  });

  it("refuses other methods", async () => {
    const res = await call(
      env,
      new Request(`${ORIGIN}${CALLBACK_PATH}`, { method: "POST" }),
    );
    expect(res.status).toBe(405);
  });
});
