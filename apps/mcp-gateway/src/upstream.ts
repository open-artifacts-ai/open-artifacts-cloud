// Forwarding one MCP request to one authorized workspace (cloud #849).
// Hosted: straight to the install's user Worker on this env's dispatch
// namespace (no public hop), with the caller's identity in ctx.props. Custom:
// to <origin>/mcp through the SSRF guard, with the grant's sealed upstream
// token. Never forwards the gateway's own bearer token or cookies, and never
// lets an upstream's cookies or auth challenge reach the client.

import { isInstallId, names } from "@oa/provision/names";
import { importTokenKey } from "./crypto.js";
import type { Env } from "./env.js";
import { type GuardOptions, guardedFetch, SsrfError } from "./ssrf.js";
import { type Grant, upstreamAccessToken, type Workspace } from "./store.js";

/** Injected I/O for custom upstreams (tests pass fakes; production uses fetch and DoH). */
export type Deps = GuardOptions;

/** What a hosted install receives in ctx.props for a gateway call. */
export interface GatewayProps {
  mcpGateway: { grantId: string; userId: string; workspaceId: string };
}

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Request headers that go upstream; everything else (auth, cookies, CF, forwarding) stays here. */
const FORWARD = [
  "accept",
  "content-type",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id",
];
/** Response headers that never come back to the client. */
const DROP_RESPONSE = new Set([
  "set-cookie",
  "www-authenticate",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
]);

export function forwardHeaders(
  from: Headers,
  opts: { dropSession: boolean },
): Headers {
  const h = new Headers();
  for (const k of FORWARD) {
    if (opts.dropSession && k === "mcp-session-id") continue;
    const v = from.get(k);
    if (v !== null) h.set(k, v);
  }
  return h;
}

/** Live install states that may serve; anything else is gone for the gateway. */
const SERVING = new Set(["active", "upgrading"]);

async function hostedTarget(
  env: Env,
  ws: Workspace,
): Promise<{ script: string; url: string }> {
  if (!ws.installId || !isInstallId(ws.installId))
    throw new GatewayError(
      403,
      "workspace_unavailable",
      "workspace is not available",
    );
  const row = await env.PLATFORM_DB.prepare(
    "SELECT state, app_host FROM installs WHERE id = ?",
  )
    .bind(ws.installId)
    .first<{ state: string; app_host: string }>();
  if (!row || !SERVING.has(row.state))
    throw new GatewayError(
      403,
      "workspace_unavailable",
      "workspace is not available",
    );
  return {
    script: names(ws.installId, env.OA_ENV).script,
    url: `https://${row.app_host}/mcp`,
  };
}

/**
 * Sends one request to a workspace's /mcp and returns its response with
 * hop-by-hop, cookie and auth-challenge headers removed. Throws GatewayError.
 */
export async function forward(
  env: Env,
  grant: Grant,
  ws: Workspace,
  init: { method: string; headers: Headers; body: BodyInit | null },
  deps: Deps = {},
): Promise<Response> {
  let res: Response;
  if (ws.kind === "hosted") {
    const t = await hostedTarget(env, ws);
    const props: GatewayProps = {
      mcpGateway: {
        grantId: grant.id,
        userId: grant.userId,
        workspaceId: ws.id,
      },
    };
    try {
      res = await env.DISPATCHER.get(t.script, { props }).fetch(
        new Request(t.url, {
          method: init.method,
          headers: init.headers,
          body: init.body,
        }),
      );
    } catch {
      throw new GatewayError(
        502,
        "upstream_unavailable",
        "workspace is unavailable",
      );
    }
  } else {
    let token: string | null;
    try {
      token = await upstreamAccessToken(
        env.GATEWAY_DB,
        await importTokenKey(env.GATEWAY_TOKEN_KEY),
        grant.id,
        ws.id,
      );
    } catch {
      throw new GatewayError(
        502,
        "upstream_unavailable",
        "workspace credentials are unavailable",
      );
    }
    if (!token)
      throw new GatewayError(
        502,
        "upstream_not_connected",
        "workspace is not connected",
      );
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    try {
      res = await guardedFetch(
        `${ws.origin}/mcp`,
        { method: init.method, headers, body: init.body },
        deps,
      );
    } catch (e) {
      if (e instanceof SsrfError && e.reason === "timeout")
        throw new GatewayError(504, "upstream_timeout", "workspace timed out");
      throw new GatewayError(
        502,
        "upstream_unavailable",
        "workspace is unavailable",
      );
    }
  }
  if (res.status === 401 || res.status === 403) {
    // The upstream refused the gateway's credential: never surface its
    // challenge (it would send the client to another authorization server).
    await res.body?.cancel();
    throw new GatewayError(
      502,
      "upstream_unauthorized",
      "workspace refused the gateway's credential",
    );
  }
  const headers = new Headers();
  res.headers.forEach((v, k) => {
    if (!DROP_RESPONSE.has(k.toLowerCase())) headers.set(k, v);
  });
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
