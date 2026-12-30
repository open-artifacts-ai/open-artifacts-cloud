// Forwarding one MCP request to one authorized workspace (cloud #849).
// Hosted: straight to the install's user Worker on this env's dispatch
// namespace (no public hop), with the caller's identity in ctx.props. Custom:
// to <origin>/mcp through the SSRF guard, with the grant's sealed upstream
// token. Never forwards the gateway's own bearer token or cookies, and never
// lets an upstream's cookies or auth challenge reach the client.

import type { verifyGoogleIdTokenAnyDomain } from "@oa/auth-core";
import {
  type BillingGateProps,
  billingProps,
} from "@oa/broker-core/billing-gate";
import { type BrokerGateProps, brokerProps } from "@oa/broker-core/gate";
import { isInstallId, names } from "@oa/provision/names";
import { checkDedicated, sharedWorker } from "@oa/provision/shared";
import { stripNameControls } from "@oa/shared";
import { sharingProps } from "../../dispatch/src/sharing-gate.js";
import { importTokenKey } from "./crypto.js";
import type { Env } from "./env.js";
import { readBody } from "./http.js";
import { type OptoutGateProps, optoutProps } from "./optout-gate.js";
import { type GuardOptions, guardedFetch, SsrfError } from "./ssrf.js";
import {
  type Grant,
  hostedIdentity,
  upstreamAccessToken,
  type Workspace,
} from "./store.js";

/** What ctx.exports holds for this Worker's own gate exports (never LoginGate). */
export interface GateExports {
  BrokerGate: (o: { props: BrokerGateProps }) => Fetcher;
  BillingGate: (o: { props: BillingGateProps }) => Fetcher;
  OptoutGate?: (o: { props: OptoutGateProps }) => Fetcher;
  SharingGate?: (o: { props: { installId: string } }) => Fetcher;
}

/**
 * Injected I/O (tests pass fakes; production uses fetch and DoH): the SSRF
 * guard's options for custom upstreams, plus the gateway's own gates, clock,
 * waitUntil and Google key set.
 */
export type Deps = GuardOptions & {
  /** ctx.exports: the gates a hosted install reaches the brokers and billing through. */
  gates?: GateExports;
  /** Epoch ms; tests pin it. */
  now?: () => number;
  /** ctx.waitUntil: work that must not delay a response (sign-in code emails). */
  waitUntil?: (p: Promise<unknown>) => void;
  /** Google's key set for the ID token check (tests pass a local one). */
  jwks?: Parameters<typeof verifyGoogleIdTokenAnyDomain>[0]["jwks"];
  /** Per-install timeout (ms) for picker admission preflight (default PREFLIGHT_TIMEOUT_MS). */
  preflightTimeoutMs?: number;
};

export {
  GATEWAY_ADMIT_CHECK_PATH,
  type GatewayPreflightProps,
  PREFLIGHT_TIMEOUT_MS,
  type PreflightIdentity,
  type PreflightResult,
  parseAuthDomains,
  parseAuthProviders,
  preflightWorkspaces,
} from "./preflight.js";

/** Max Unicode code points for ctx.props.mcpGateway.clientName (matches server GATEWAY_CLIENT_NAME_MAX). */
export const GATEWAY_CLIENT_NAME_MAX = 120;

/**
 * Normalizes an OAuth client's registered client_name for ctx.props.mcpGateway.clientName:
 * strips bidi/invisible and all Unicode Cc controls (including C1), trims, caps at
 * GATEWAY_CLIENT_NAME_MAX Unicode code points without splitting surrogate pairs,
 * and returns undefined when absent or empty after stripping.
 */
export function normalizeGatewayClientName(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripNameControls(raw)
    .replace(/\p{Cc}/gu, "")
    .trim();
  if (!cleaned) return undefined;
  const bounded = [...cleaned]
    .slice(0, GATEWAY_CLIENT_NAME_MAX)
    .join("")
    .trim();
  return bounded || undefined;
}

/**
 * What a hosted install receives in ctx.props for a gateway call (contract
 * 1.1, version 1), next to the broker, billing, opt-out, and sharing gates.
 * Never LOGIN or LOGIN_EDITABLE.
 */
export interface GatewayProps {
  mcpGateway: {
    v: 1;
    grantId: string;
    userId: string;
    /** "hosted:" + installId. */
    workspaceId: string;
    /** Verified, normalized. */
    email: string;
    /** grants.created_at (ms), never the clock. */
    issuedAt: number;
    method: "google" | "email";
    /** Google subject; non-null iff method is google. */
    sub: string | null;
    /** Google hd claim, or null (always null for the email method). */
    hd: string | null;
    /** Optional sanitized OAuth client_name (cloud #869); omitted when absent/empty. */
    clientName?: string;
  };
  AUTH_BROKER?: Fetcher;
  DIRECTORY_BROKER?: Fetcher;
  BILLING?: Fetcher;
  OPTOUT?: Fetcher;
  SHARING?: Fetcher;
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

async function hostedTarget(env: Env, ws: Workspace) {
  if (!ws.installId || !isInstallId(ws.installId))
    throw new GatewayError(
      403,
      "workspace_unavailable",
      "workspace is not available",
    );
  // The install must be serving now: live state, routed, not suspended or
  // deleted. A workspace the index still lists but that stopped serving is gone.
  const row = await env.PLATFORM_DB.prepare(
    "SELECT i.state, i.app_host, i.topology FROM installs i JOIN install_lifecycle l ON l.install_id = i.id WHERE i.id = ? AND l.serving_mode = 'serving' AND l.suspended_at IS NULL AND l.deleted_at IS NULL",
  )
    .bind(ws.installId)
    .first<{ state: string; app_host: string; topology: string }>();
  if (!row || !SERVING.has(row.state))
    throw new GatewayError(
      403,
      "workspace_unavailable",
      "workspace is not available",
    );
  const target = { url: `https://${row.app_host}/mcp`, appHost: row.app_host };
  if (row.topology === "shared") return { ...target, shared: true as const };
  if (row.topology !== "dedicated" || !env.DISPATCHER)
    throw new GatewayError(
      503,
      "upstream_unavailable",
      "workspace is unavailable",
    );
  return {
    ...target,
    shared: false as const,
    dispatcher: env.DISPATCHER,
    script: names(ws.installId, env.OA_ENV).script,
  };
}

/** The install's own refusal of a gateway identity, read from its small JSON body. */
async function installError(res: Response): Promise<string | null> {
  try {
    const text = await readBody(res.clone(), 2048);
    if (text === null) return null;
    const j = JSON.parse(text) as { error?: unknown };
    return typeof j.error === "string" ? j.error : null;
  } catch {
    return null;
  }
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
    const who = await hostedIdentity(
      env.GATEWAY_DB,
      env.GATEWAY_TOKEN_KEY,
      grant,
    );
    if (!who)
      throw new GatewayError(
        401,
        "identity_unavailable",
        "your sign-in is no longer available; connect again",
      );
    const installId = ws.installId as string;
    const gates = deps.gates;
    const clientName = normalizeGatewayClientName(grant.clientName);
    const props: GatewayProps = {
      mcpGateway: {
        v: 1,
        grantId: grant.id,
        userId: grant.userId,
        workspaceId: ws.id,
        email: who.email,
        issuedAt: grant.createdAt,
        method: who.method,
        sub: who.sub,
        hd: who.hd,
        ...(clientName ? { clientName } : {}),
      },
      // The same plan limits, billing, opt-out check/mint, and cross-instance
      // sharing relay as on the dispatch path — never LOGIN or LOGIN_EDITABLE.
      ...(gates ? brokerProps(gates, installId) : {}),
      ...(gates ? billingProps(gates, installId, t.appHost, env) : {}),
      ...(gates ? optoutProps(gates, installId, env) : {}),
      ...(gates ? sharingProps(gates, installId, env) : {}),
    };
    try {
      if (!t.shared) await checkDedicated(env.TENANT_CONFIG, installId);
      const worker = t.shared
        ? await sharedWorker(env, installId, t.appHost, props)
        : t.dispatcher.get(t.script, { props });
      res = await worker.fetch(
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
        { ...deps, platform: env },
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
  if (ws.kind === "hosted") {
    // The install's own, named refusals of a gateway call.
    if (
      res.status === 401 &&
      (await installError(res)) === "gateway_identity_refused"
    ) {
      await res.body?.cancel();
      throw new GatewayError(
        403,
        "workspace_access_refused",
        "this workspace did not accept your sign-in",
      );
    }
    if (
      res.status === 503 &&
      (await installError(res)) === "gateway_gates_missing"
    ) {
      await res.body?.cancel();
      throw new GatewayError(
        503,
        "workspace_unavailable",
        "workspace is not available",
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
