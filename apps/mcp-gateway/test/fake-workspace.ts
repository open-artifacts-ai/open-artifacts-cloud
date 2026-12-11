// A fake Open Artifacts workspace (RFC 9728 + RFC 8414 + DCR + token + /mcp),
// shared by the consent and hosted sign-in tests. In memory; nothing sleeps.

import { expect } from "vitest";
import { CALLBACK_PATH } from "../src/authorize.js";
import { base64url } from "../src/crypto.js";
import type { Deps } from "../src/upstream.js";
import { ORIGIN } from "./helpers.js";

export const WS = "ws.example.com";
export const WS_ORIGIN = `https://${WS}`;
export const UP_AT = "upstream-access-SECRET-abc";
export const UP_RT = "upstream-refresh-SECRET-def";

// --- A fake Open Artifacts workspace (RFC 9728 + RFC 8414 + DCR + token + /mcp)

export interface FakeOpts {
  /** Protected-resource metadata; null answers 404 on both paths (not OA). */
  prm?: Record<string, unknown> | null;
  asMeta?: Record<string, unknown>;
  tokenStatus?: number;
}

export function fakeWorkspace(o: FakeOpts = {}) {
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
