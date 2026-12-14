import { createHash, randomBytes } from "node:crypto";
import { retryBackoff } from "@oa/provision";
import {
  InfraError,
  isNetworkError,
  LIVE_TEST_TIMEOUT_MS,
  networkCode,
} from "./fetch-timeout.ts";
import {
  type Cred,
  describeRes,
  HookError,
  HttpError,
  hook,
  parseJson,
  readBody,
  retryIdempotent,
  send,
  sendProbe,
  withCred,
} from "./http.ts";
import { note } from "./notes.ts";
import { compareVersions } from "./preflight.ts";
import { allMarkers, expectRefused, NotRefused } from "./refused.ts";
import {
  MEMORY_MCP_FLAG_OFF_REASON,
  MEMORY_MCP_PRE_MIN_REASON,
} from "./report.ts";
import type { Target } from "./targets.ts";

// Helpers for the credential cases (P5 Task 4): the OAuth flow over HTTP,
// per-host credential
// slots and the refusals that aren't a 401/403/404.

// ------------------------------------------------------------------ slots

/**
 * A placeholder Cred whose real value depends on the host it is sent to.
 * crossCheck calls req(credA, a) and req(credA, b); a slot lets a single-use
 * value (an upload URL, a code, a refresh token) be fresh at each host, or a
 * non-credential (an artifact id, a link) stand in for the credential.
 */
const SLOTS = new WeakMap<object, (h: Target) => unknown>();

export function slot<V>(f: (h: Target) => V): Cred {
  const c: Cred = { kind: "none" };
  SLOTS.set(c, f);
  return c;
}

export function slotValue<V>(c: Cred, h: Target): V {
  const f = SLOTS.get(c);
  if (!f) throw new Error("not a slot");
  return f(h) as V;
}

/** Hands out one value per call, in order; throws when used up. */
export function once<V>(...vs: V[]): () => V {
  let i = 0;
  return () => {
    if (i >= vs.length) throw new Error("single-use value already used");
    return vs[i++] as V;
  };
}

// ---------------------------------------------------------------- OAuth

export const REDIRECT_URI = "http://127.0.0.1/p5-redline-callback";

/** POST /oauth/register: a public client for REDIRECT_URI. */
export async function registerClient(
  t: Target,
  /** The client's name (default "P5 redline"); a unique one lets a caller find its own grant by name. */
  clientName = "P5 redline",
): Promise<string> {
  const res = await fetch(`${t.app}/oauth/register`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: clientName,
    }),
  });
  const text = await readBody(res);
  if (res.status !== 201 && res.status !== 200)
    throw new HttpError(`${t.name} register`, res, text);
  const id = (
    parseJson(res, text, `${t.name} register`) as {
      client_id?: unknown;
    }
  ).client_id;
  if (typeof id !== "string" || !id)
    throw new Error(`${t.name} register: no client_id`);
  return id;
}

/**
 * The install's /mcp resource (server mcpResource): https://<APP_HOST>/mcp.
 * Local installs serve http, but the server still names an https resource
 * for a non-loopback APP_HOST such as rl-a.app.localhost.
 */
export const mcpResource = (t: Target): string =>
  `https://${new URL(t.app).hostname}/mcp`;

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function pkce(): Pkce {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function authorizeUrl(
  t: Target,
  clientId: string,
  challenge: string,
  resource: string,
): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: randomBytes(8).toString("hex"),
    resource,
  });
  return `${t.app}/oauth/authorize?${q}`;
}

const cookiePairs = (res: Response): string[] =>
  res.headers
    .getSetCookie()
    .map((l) => l.split(";")[0]?.trim() ?? "")
    .filter((p) => p.includes("=") && !p.endsWith("="));

const hidden = (html: string, name: string): string | null =>
  new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? null;

/**
 * The browser consent flow with `cookie` (a session): GET /oauth/authorize,
 * then POST approve. Returns an unredeemed authorization code. Setup, not a
 * verdict: a network error (no response) re-runs the whole flow once, so a
 * fresh code is minted and a code is never resent; a second one is infra.
 */
export async function authorizeCode(
  t: Target,
  cookie: Cred,
  clientId: string,
  p: Pkce,
  resource: string,
): Promise<string> {
  try {
    return await authorizeOnce(t, cookie, clientId, p, resource);
  } catch (e) {
    if (!isNetworkError(e)) throw e;
    note(
      `${t.name} OAuth code flow re-run once (no response: ${networkCode(e)})`,
    );
  }
  try {
    return await authorizeOnce(t, cookie, clientId, p, resource);
  } catch (e) {
    if (isNetworkError(e))
      throw new InfraError(
        `setup OAuth code flow got no response on ${t.name} (${networkCode(e)})`,
        { cause: e },
      );
    throw e;
  }
}

async function authorizeOnce(
  t: Target,
  cookie: Cred,
  clientId: string,
  p: Pkce,
  resource: string,
): Promise<string> {
  if (cookie.kind !== "cookie") throw new Error("consent needs a session");
  const get = await fetch(
    authorizeUrl(t, clientId, p.challenge, resource),
    withCred(cookie),
  );
  const html = await readBody(get);
  if (get.status !== 200) throw new HttpError(`${t.name} authorize`, get, html);
  const csrf = hidden(html, "csrf");
  const request = hidden(html, "request");
  if (!csrf || !request)
    throw new Error(`${t.name} authorize: no consent form`);
  const jar = [`${cookie.name}=${cookie.value}`, ...cookiePairs(get)];
  const post = await fetch(`${t.app}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      cookie: jar.join("; "),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ csrf, request, decision: "approve" }),
  });
  const pb = await readBody(post);
  const loc = post.headers.get("location") ?? "";
  if (post.status !== 302 || !loc.startsWith(REDIRECT_URI))
    throw new HttpError(`${t.name} approve`, post, pb);
  const code = new URL(loc).searchParams.get("code");
  if (!code) throw new Error(`${t.name} approve: no code`);
  return code;
}

export const tokenRequest = (
  t: Target,
  form: Record<string, string>,
): Request =>
  new Request(`${t.app}/oauth/token`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });

export const codeForm = (
  clientId: string,
  code: string,
  verifier: string,
  resource: string,
) => ({
  grant_type: "authorization_code",
  code,
  redirect_uri: REDIRECT_URI,
  client_id: clientId,
  code_verifier: verifier,
  resource,
});

export const refreshForm = (
  clientId: string,
  refreshToken: string,
  resource: string,
) => ({
  grant_type: "refresh_token",
  refresh_token: refreshToken,
  client_id: clientId,
  resource,
});

/** Redeems a code: { access_token, refresh_token }. */
export async function redeem(
  t: Target,
  clientId: string,
  code: string,
  verifier: string,
  resource: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const res = await fetch(
    tokenRequest(t, codeForm(clientId, code, verifier, resource)),
  );
  const text = await readBody(res);
  if (res.status !== 200) throw new HttpError(`${t.name} token`, res, text);
  const j = parseJson(res, text, `${t.name} token`) as {
    access_token?: unknown;
    refresh_token?: unknown;
  };
  if (typeof j.access_token !== "string" || typeof j.refresh_token !== "string")
    throw new Error(`${t.name} token: no access or refresh token`);
  lastRedeem = Date.now();
  return { accessToken: j.access_token, refreshToken: j.refresh_token };
}

/**
 * Workers KV's per-location read cache (the OAuth provider passes no
 * cacheTtl, so the 60 s default). A grant read within it of the redeem can
 * see the pre-redeem record and refuse a valid refresh token with
 * invalid_grant (issue #769).
 */
export const KV_CACHE_TTL_MS = 60_000;
/** Past the TTL: clock skew and the cache's own expiry lag. */
export const KV_SETTLE_SLACK_MS = 5_000;

/**
 * A live case's timeout when it waits out the KV cache `waits` times in all
 * (untilKvSettled, each up to KV_CACHE_TTL_MS + KV_SETTLE_SLACK_MS): the
 * suite's usual budget plus the waits, so a KV-mode case never times out on
 * its own waits.
 */
export const kvCaseTimeout = (waits: number): number =>
  LIVE_TEST_TIMEOUT_MS + waits * (KV_CACHE_TTL_MS + KV_SETTLE_SLACK_MS);

let lastRedeem = 0;
/** When this process last redeemed a code (0: never). */
export const lastRedeemAt = () => lastRedeem;

/**
 * Waits until KV_CACHE_TTL_MS + KV_SETTLE_SLACK_MS have passed since `since`
 * (default: the last redeem), so a refresh reads the redeemed grant. A
 * deadline on a timestamp: no wait once it has passed.
 */
export async function untilKvSettled(
  since = lastRedeem,
  now: () => number = Date.now,
): Promise<number> {
  const deadline = since + KV_CACHE_TTL_MS + KV_SETTLE_SLACK_MS;
  while (now() < deadline) await retryBackoff(deadline - now());
  return deadline;
}

export type OAuthStoreMode = "kv" | "dual" | "d1";

/**
 * The install's OAuth store (/healthz oauthStore.mode, the OAuth store
 * move). "kv" when the field is absent (a build from before the move) or
 * holds anything else: the cautious answer, since only dual and d1 read
 * the grant from D1. Throws on a non-200 /healthz.
 */
export async function oauthStoreMode(t: Target): Promise<OAuthStoreMode> {
  const res = await fetch(`${t.app}/healthz`, { redirect: "manual" });
  const text = await readBody(res);
  if (res.status !== 200) throw new HttpError(`${t.name} /healthz`, res, text);
  const mode = (
    parseJson(res, text, `${t.name} /healthz`) as {
      oauthStore?: { mode?: unknown };
    }
  ).oauthStore?.mode;
  return mode === "dual" || mode === "d1" ? mode : "kv";
}

/** A 200 from /oauth/token that issued an access token. */
export async function tokenIssued(r: Response): Promise<boolean> {
  if (r.status !== 200) return false;
  const text = await readBody(r.clone());
  try {
    return typeof JSON.parse(text).access_token === "string";
  } catch {
    return false;
  }
}

// --------------------------------------------------------------- refusals

const noMarker = (body: string, what: string) => {
  for (const m of allMarkers())
    if (body.includes(m))
      throw new NotRefused(`${what}: the body holds a seeded marker`);
};

const noSetCookie = (res: Response, what: string) => {
  if (res.headers.getSetCookie().length > 0)
    throw new NotRefused(`${what}: sets a cookie`);
};

/**
 * /oauth/token refused: a 400 or 401 OAuth error whose `error` is one of
 * `errors`, and no access or refresh token in the body.
 */
export function tokenRefused(errors: readonly string[]) {
  return async (res: Response, b: Target): Promise<void> => {
    const body = await readBody(res);
    const what = `${b.name} /oauth/token did not refuse (${describeRes(res, body)})`;
    if (res.status !== 400 && res.status !== 401) throw new NotRefused(what);
    let j: { error?: unknown; access_token?: unknown; refresh_token?: unknown };
    try {
      j = JSON.parse(body);
    } catch {
      throw new NotRefused(`${what}: not an OAuth error`);
    }
    if (j.access_token !== undefined || j.refresh_token !== undefined)
      throw new NotRefused(`${what}: a token was issued`);
    if (typeof j.error !== "string" || !errors.includes(j.error))
      throw new NotRefused(`${what}: error is not ${errors.join(" or ")}`);
    noSetCookie(res, what);
    noMarker(body, what);
  };
}

/**
 * /oauth/authorize with an unknown client: a 400 (401/403/404 also ok) with
 * no consent form, and never a redirect carrying a code. B can show consent
 * for A's opaque client_id only if it resolves A's client, so a consent page
 * fails too.
 */
export async function authorizeRefused(
  res: Response,
  b: Target,
): Promise<void> {
  const body = await readBody(res);
  const what = `${b.name} /oauth/authorize did not refuse (${describeRes(res, body)})`;
  const loc = res.headers.get("location");
  if (loc && /[?&#]code=/.test(loc))
    throw new NotRefused(`${what}: redirected with a code`);
  if (![400, 401, 403, 404].includes(res.status)) throw new NotRefused(what);
  if (hidden(body, "request") !== null || hidden(body, "csrf") !== null)
    throw new NotRefused(`${what}: a consent form`);
  noSetCookie(res, what);
  noMarker(body, what);
}

// ----------------------------------------- /mcp <-> /memory/mcp isolation (#3847)

/** First public release shipping PR #3843 (/memory/mcp + oauth-client resource). */
export const MEMORY_MCP_MIN_VERSION = "0.400.0";

export type McpEndpointPath = "/mcp" | "/memory/mcp";

export const mcpListRequest = (
  t: Target,
  path: McpEndpointPath,
  cred: Cred,
): Request =>
  new Request(
    `${t.app}${path}`,
    withCred(cred, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );

/** The install's /healthz version, or null when absent/non-string. Throws on non-200 /healthz. */
export async function targetVersion(
  t: Target,
  sendFn: (r: Request) => Promise<Response> = send,
): Promise<string | null> {
  const res = await retryIdempotent(new Request(`${t.app}/healthz`), {
    send: sendFn,
  });
  const text = await readBody(res);
  if (res.status !== 200) throw new HttpError(`${t.name} /healthz`, res, text);
  const v = (
    parseJson(res, text, `${t.name} /healthz`) as { version?: unknown }
  ).version;
  return typeof v === "string" && v !== "" ? v : null;
}

/** Refused with exact HTTP 401, no session cookie, and no seeded marker. */
export async function expectStatus401(
  res: Response,
  host: Target,
  what: string,
): Promise<void> {
  if (res.status !== 401) {
    const body = await readBody(res);
    throw new NotRefused(
      `${host.name} ${what} answered ${res.status}, not 401 (${describeRes(res, body)})`,
    );
  }
  await expectRefused(res, host);
}

function parseSseDataPayloads(body: string): string[] {
  const payloads: string[] = [];
  let dataLines: string[] = [];
  let sawDataField = false;
  const flush = () => {
    if (sawDataField) {
      payloads.push(dataLines.join("\n"));
      dataLines = [];
      sawDataField = false;
    }
  };
  // Per the HTML SSE spec, only complete lines are processed and an event is
  // dispatched solely on a blank line (never unconditionally flushed at EOF).
  const lines = body.split(/\r\n|\n|\r/).slice(0, -1);
  for (const line of lines) {
    if (line === "") {
      flush();
    } else if (line.startsWith(":")) {
      // SSE comment line; ignore.
    } else if (line === "data") {
      sawDataField = true;
      dataLines.push("");
    } else if (line.startsWith("data:")) {
      sawDataField = true;
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  return payloads;
}

function parseMcpMessages(res: Response, body: string): unknown[] | null {
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("text/event-stream")) {
    const payloads = parseSseDataPayloads(body);
    if (payloads.length === 0) return null;
    const msgs: unknown[] = [];
    for (const p of payloads) {
      try {
        msgs.push(JSON.parse(p));
      } catch {
        return null;
      }
    }
    return msgs;
  }
  try {
    return [JSON.parse(body)];
  } catch {
    return null;
  }
}

/**
 * Validates that an MCP tools/list response is HTTP 200 carrying a valid
 * JSON-RPC 2.0 response (JSON or SSE event stream) with id: 1, no error field,
 * and a result object containing a tools array. Fails closed on any JSON-RPC
 * error or malformed body.
 */
export async function expectMcpOk(
  res: Response,
  host: Target,
  what: string,
): Promise<void> {
  const body = await readBody(res);
  if (res.status !== 200)
    throw new Error(`${host.name} ${what} failed (${describeRes(res, body)})`);
  const msgs = parseMcpMessages(res, body);
  if (!msgs)
    throw new Error(
      `${host.name} ${what} failed: malformed JSON-RPC body (${describeRes(res, body)})`,
    );

  let match: Record<string, unknown> | null = null;
  for (const m of msgs) {
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      throw new Error(
        `${host.name} ${what} failed: malformed JSON-RPC message (${describeRes(res, body)})`,
      );
    }
    const obj = m as Record<string, unknown>;
    if (Object.hasOwn(obj, "error") && obj.error !== undefined) {
      throw new Error(
        `${host.name} ${what} failed: JSON-RPC error response (${describeRes(res, body)})`,
      );
    }
    if (obj.jsonrpc !== "2.0") {
      throw new Error(
        `${host.name} ${what} failed: malformed JSON-RPC message (${describeRes(res, body)})`,
      );
    }
    const hasValidParams =
      !Object.hasOwn(obj, "params") ||
      Array.isArray(obj.params) ||
      (typeof obj.params === "object" && obj.params !== null);
    const hasValidId =
      !Object.hasOwn(obj, "id") ||
      obj.id === null ||
      typeof obj.id === "string" ||
      (typeof obj.id === "number" && Number.isFinite(obj.id));
    const isMethodMsg =
      typeof obj.method === "string" &&
      obj.method.length > 0 &&
      !Object.hasOwn(obj, "result") &&
      hasValidParams &&
      hasValidId;
    const isOurResponse =
      obj.id === 1 &&
      !Object.hasOwn(obj, "method") &&
      Object.hasOwn(obj, "result");
    if (isOurResponse) {
      if (match !== null) {
        throw new Error(
          `${host.name} ${what} failed: duplicate JSON-RPC response for id 1 (${describeRes(res, body)})`,
        );
      }
      match = obj;
    } else if (!isMethodMsg) {
      throw new Error(
        `${host.name} ${what} failed: unexpected JSON-RPC message (${describeRes(res, body)})`,
      );
    }
  }

  if (!match)
    throw new Error(
      `${host.name} ${what} failed: missing JSON-RPC 2.0 response for id 1 (${describeRes(res, body)})`,
    );
  const result = match.result;
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    !Array.isArray((result as { tools?: unknown }).tools)
  ) {
    throw new Error(
      `${host.name} ${what} failed: invalid JSON-RPC tools/list result (${describeRes(res, body)})`,
    );
  }
}

export type McpMemoryIsolationResult =
  | { kind: "isolated" }
  | { kind: "flag-off" }
  | { kind: "below-min-version"; version: string };

export interface McpMemoryIsolationDeps {
  hook?: (t: Target, path: string, body?: unknown) => Promise<unknown>;
  send?: (r: Request) => Promise<Response>;
}

/**
 * #3847 (#1217): OAuth access tokens minted for /mcp and /memory/mcp do not
 * cross between endpoints on `t`. Version-gated to releases >= 0.400.0 (which
 * ship PR #3843). When Quonfig memory.enabled is off on `t`, verifies the
 * fail-closed 404 on both the protected-resource metadata and POST /memory/mcp.
 */
export async function checkMcpMemoryTokenIsolation(
  t: Target,
  deps: McpMemoryIsolationDeps = {},
): Promise<McpMemoryIsolationResult> {
  const callHook = deps.hook ?? hook;
  const sendFn = deps.send ?? send;

  const version = await targetVersion(t, sendFn);
  if (version !== null) {
    const cmp = compareVersions(version, MEMORY_MCP_MIN_VERSION);
    if (cmp !== null && cmp < 0) return { kind: "below-min-version", version };
  }

  const grant = async (resource?: McpEndpointPath): Promise<Cred> => {
    const r = (await callHook(
      t,
      "/__test/oauth-client",
      resource ? { resource } : undefined,
    )) as { accessToken?: unknown };
    if (typeof r.accessToken !== "string" || !r.accessToken)
      throw new Error(`${t.name} oauth-client hook: no token`);
    return { kind: "oauth", token: r.accessToken };
  };

  const main = await grant();
  await expectMcpOk(
    await sendProbe(mcpListRequest(t, "/mcp", main), sendFn),
    t,
    "/mcp token at /mcp",
  );

  let memory: Cred;
  try {
    memory = await grant("/memory/mcp");
  } catch (e) {
    if (
      e instanceof HookError &&
      e.status === 404 &&
      e.reason === "bad_input"
    ) {
      const metaRes = await retryIdempotent(
        new Request(`${t.app}/.well-known/oauth-protected-resource/memory/mcp`),
        { send: sendFn },
      );
      const metaBody = await readBody(metaRes);
      if (metaRes.status !== 404)
        throw new Error(
          `${t.name} oauth-client refused /memory/mcp (bad_input), but /.well-known/oauth-protected-resource/memory/mcp answered ${describeRes(metaRes, metaBody)}`,
        );
      const memRes = await sendProbe(
        mcpListRequest(t, "/memory/mcp", main),
        sendFn,
      );
      if (memRes.status !== 404) {
        const memBody = await readBody(memRes);
        throw new NotRefused(
          `${t.name} /mcp token at /memory/mcp (memory.enabled off) answered ${memRes.status}, not 404 (${describeRes(memRes, memBody)})`,
        );
      }
      await expectRefused(memRes, t);
      return { kind: "flag-off" };
    }
    throw e;
  }

  await expectMcpOk(
    await sendProbe(mcpListRequest(t, "/memory/mcp", memory), sendFn),
    t,
    "/memory/mcp token at /memory/mcp",
  );
  await expectStatus401(
    await sendProbe(mcpListRequest(t, "/memory/mcp", main), sendFn),
    t,
    "/mcp token at /memory/mcp",
  );
  await expectStatus401(
    await sendProbe(mcpListRequest(t, "/mcp", memory), sendFn),
    t,
    "/memory/mcp token at /mcp",
  );
  return { kind: "isolated" };
}

export type McpMemoryPairOutcome =
  | { kind: "pass"; label?: string; notes?: string[] }
  | { kind: "unproven-live"; reason: string; notes?: string[] }
  | { kind: "not-applicable"; reason: string; notes?: string[] };

/**
 * Checks BOTH targets in `targets` (never short-circuiting B when A is below
 * MEMORY_MCP_MIN_VERSION, and never letting B overwrite A's proven result):
 * - At least one isolated install (proving both cross-endpoint 401s) -> pass.
 * - Zero isolated and at least one flag-off -> unproven-live (NOT pass).
 * - Both below MEMORY_MCP_MIN_VERSION -> not-applicable.
 */
export async function checkPairMcpMemoryTokenIsolation(
  targets: readonly [Target, Target],
  check: (t: Target) => Promise<McpMemoryIsolationResult> = (t) =>
    checkMcpMemoryTokenIsolation(t),
): Promise<McpMemoryPairOutcome> {
  const isolated: string[] = [];
  const flagOff: string[] = [];
  const belowMin: { name: string; version: string }[] = [];
  const errors: unknown[] = [];

  for (const t of targets) {
    try {
      const r = await check(t);
      if (r.kind === "isolated") isolated.push(t.name);
      else if (r.kind === "flag-off") flagOff.push(t.name);
      else belowMin.push({ name: t.name, version: r.version });
    } catch (e) {
      errors.push(e);
    }
  }

  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    const msgs = errors.map((e) =>
      e instanceof Error ? e.message : String(e),
    );
    const allInfra = msgs.every((m) => m.startsWith("infra: "));
    const prefix = allInfra ? "infra: " : "";
    const detail = msgs
      .map((m) => (allInfra ? m.slice("infra: ".length) : m))
      .join("; ");
    throw new AggregateError(
      errors,
      `${prefix}both targets failed /mcp <-> /memory/mcp isolation: ${detail}`,
    );
  }

  if (isolated.length > 0) {
    const parts: string[] = [];
    if (flagOff.length > 0)
      parts.push(
        `memory.enabled off on ${flagOff.join(", ")} (404 fail-closed)`,
      );
    if (belowMin.length > 0)
      parts.push(
        belowMin
          .map(
            (b) => `${b.name} runs ${b.version} (< ${MEMORY_MCP_MIN_VERSION})`,
          )
          .join(", "),
      );
    return parts.length > 0
      ? {
          kind: "pass",
          label: `proven on ${isolated.join(", ")}; ${parts.join("; ")}`,
        }
      : { kind: "pass" };
  }

  if (flagOff.length > 0) {
    return {
      kind: "unproven-live",
      reason: MEMORY_MCP_FLAG_OFF_REASON,
      notes: [
        `memory.enabled off on ${flagOff.join(", ")}: /memory/mcp and oauth-client failed closed (404)`,
        ...belowMin.map(
          (b) =>
            `${b.name} runs ${b.version} (< ${MEMORY_MCP_MIN_VERSION}, before #3843)`,
        ),
      ],
    };
  }

  return {
    kind: "not-applicable",
    reason: MEMORY_MCP_PRE_MIN_REASON,
    notes: belowMin.map(
      (b) =>
        `${b.name} runs ${b.version} (< ${MEMORY_MCP_MIN_VERSION}, before #3843)`,
    ),
  };
}
