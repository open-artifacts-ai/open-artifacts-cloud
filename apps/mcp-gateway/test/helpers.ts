import { applyD1Migrations } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { base64url, importTokenKey, seal } from "../src/crypto.js";
import type { Env } from "../src/env.js";
import { handle } from "../src/index.js";
import { completeAuthorization, parseAuthorizeRequest } from "../src/oauth.js";
import type { HostedProof, WorkspaceInput } from "../src/store.js";
import type { Deps, GatewayProps } from "../src/upstream.js";

const raw = testEnv as unknown as {
  GATEWAY_DB: D1Database;
  PLATFORM_DB: D1Database;
  GATEWAY_ORIGIN: string;
  GATEWAY_TOKEN_KEY: string;
  GATEWAY_MIGRATIONS: D1Migration[];
  PLATFORM_MIGRATIONS: D1Migration[];
};

export const ORIGIN = raw.GATEWAY_ORIGIN;
export const RESOURCE = `${ORIGIN}/mcp`;
export const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

let migrated: Promise<void> | null = null;

/** Applies both schemas once, then empties every gateway and platform table. */
export async function resetDbs(): Promise<void> {
  migrated ??= (async () => {
    await applyD1Migrations(raw.GATEWAY_DB, raw.GATEWAY_MIGRATIONS);
    await applyD1Migrations(raw.PLATFORM_DB, raw.PLATFORM_MIGRATIONS);
  })();
  await migrated;
  const g = raw.GATEWAY_DB;
  await g.batch(
    [
      "tokens",
      "auth_codes",
      "grant_workspaces",
      "grants",
      "oauth_clients",
      "pending_authorizations",
      "upstream_clients",
      "hosted_flows",
      "hosted_grants",
      "gateway_users",
      "signin_counters",
    ].map((t) => g.prepare(`DELETE FROM ${t}`)),
  );
  const p = raw.PLATFORM_DB;
  await p.batch([
    p.prepare("DELETE FROM hosts"),
    p.prepare("DELETE FROM install_lifecycle"),
    p.prepare("DELETE FROM installs"),
  ]);
}

export interface DispatchCall {
  script: string;
  props: GatewayProps;
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** A DISPATCHER whose scripts answer with `handler`, recording every call. */
export function fakeDispatcher(
  handler: (call: DispatchCall) => Response | Promise<Response>,
): { ns: DispatchNamespace; calls: DispatchCall[] } {
  const calls: DispatchCall[] = [];
  const ns = {
    get(script: string, args?: { props?: GatewayProps }) {
      return {
        async fetch(req: Request) {
          const call: DispatchCall = {
            script,
            props: args?.props as GatewayProps,
            url: req.url,
            method: req.method,
            headers: req.headers,
            body: req.body ? await req.text() : "",
          };
          calls.push(call);
          return handler(call);
        },
      } as unknown as Fetcher;
    },
  } as DispatchNamespace;
  return { ns, calls };
}

export function makeEnv(over: Partial<Env> = {}): Env {
  return {
    OA_ENV: "staging",
    GATEWAY_ORIGIN: ORIGIN,
    GATEWAY_DB: raw.GATEWAY_DB,
    PLATFORM_DB: raw.PLATFORM_DB,
    GATEWAY_TOKEN_KEY: raw.GATEWAY_TOKEN_KEY,
    TENANT_CONFIG: { fetch: async () => new Response(null, { status: 204 }) },
    DISPATCHER: fakeDispatcher(
      () => new Response("no dispatcher in this test", { status: 500 }),
    ).ns,
    ...over,
  };
}

let rlNs = 1_000_000;
/** One platform installs row (the real schema), in `state`. */
export async function seedInstall(
  id: string,
  slug: string,
  state = "active",
  opts: {
    topology?: "dedicated" | "shared";
    vars?: Record<string, string> | string | null;
    servingMode?: string;
    suspendedAt?: number | null;
    deletedAt?: number | null;
  } = {},
) {
  const t = Date.now();
  rlNs += 8;
  const varsStr =
    typeof opts.vars === "string"
      ? opts.vars
      : opts.vars
        ? JSON.stringify(opts.vars)
        : null;
  await raw.PLATFORM_DB.prepare(
    "INSERT INTO installs (id, slug, app_host, content_host, owner_email, rl_ns, inputs_hash, state, topology, vars, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      slug,
      `${slug}.open-artifacts-staging.app`,
      `${slug}.open-artifacts-staging.page`,
      "owner@example.com",
      rlNs,
      "h",
      state,
      opts.topology ?? "dedicated",
      varsStr,
      t,
      t,
    )
    .run();
  // The gateway only serves an install its lifecycle row routes (serving).
  await raw.PLATFORM_DB.prepare(
    "INSERT INTO install_lifecycle (install_id, source, serving_mode, suspended_at, deleted_at, created_at, updated_at) VALUES (?, 'admin', ?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      opts.servingMode ?? "serving",
      opts.suspendedAt ?? null,
      opts.deletedAt ?? null,
      t,
      t,
    )
    .run();
}

export async function setInstallState(id: string, state: string) {
  await raw.PLATFORM_DB.prepare("UPDATE installs SET state = ? WHERE id = ?")
    .bind(state, id)
    .run();
}

export const hosted = (installId: string, slug: string): WorkspaceInput => ({
  id: `hosted:${installId}`,
  kind: "hosted",
  slug,
  origin: `https://${slug}.open-artifacts-staging.app`,
  installId,
});

export const custom = (
  host: string,
  upstreamAccessToken = "upstream-at-secret",
): WorkspaceInput => ({
  id: `custom:${host}`,
  kind: "custom",
  slug: host,
  origin: `https://${host}`,
  installId: null,
  upstreamAccessToken,
  upstreamRefreshToken: "upstream-rt-secret",
});

export async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return { verifier, challenge: base64url(digest) };
}

export const call = (env: Env, req: Request, deps: Deps = {}) =>
  handle(req, env, deps);

export function form(
  path: string,
  body: Record<string, string>,
  headers: Record<string, string> = {},
) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(body).toString(),
  });
}

export async function registerClient(
  env: Env,
  meta: Record<string, unknown> = {
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
  },
) {
  const res = await call(
    env,
    new Request(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(meta),
    }),
  );
  return { res, body: (await res.json()) as Record<string, string> };
}

/** What a hosted sign-in leaves behind: a user row (sealed address) and the proof. */
export interface TestIdentity extends Partial<HostedProof> {
  email?: string;
}

export const TEST_EMAIL = "ada@example.com";

async function seedUser(userId: string, email: string): Promise<void> {
  const key = await importTokenKey(raw.GATEWAY_TOKEN_KEY);
  await raw.GATEWAY_DB.prepare(
    "INSERT OR REPLACE INTO gateway_users (id, email_key, email_sealed, created_at, last_signin_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(
      userId,
      `key-of-${userId}`,
      await seal(key, email, `oagw:user:${userId}`),
      1,
      1,
    )
    .run();
}

/** Register (public client), consent to `workspaces`, return the code and verifier. */
export async function authorizeCode(
  env: Env,
  workspaces: WorkspaceInput[],
  defaultWorkspaceId = workspaces[0].id,
  userId = "user-1",
  clientMeta?: Record<string, unknown>,
  identity: TestIdentity = {},
) {
  // A grant with hosted workspaces always has a hosted user and proof.
  const hostedGrant = workspaces.some((w) => w.kind === "hosted");
  if (hostedGrant) await seedUser(userId, identity.email ?? TEST_EMAIL);
  const { body: client } = await registerClient(env, clientMeta);
  const { verifier, challenge } = await pkce();
  const u = new URL(`${ORIGIN}/oauth/authorize`);
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    resource: RESOURCE,
  }).toString();
  const parsed = await parseAuthorizeRequest(u, env);
  if (!parsed.ok) throw new Error("authorize request did not parse");
  const to = new URL(
    await completeAuthorization(env, parsed.request, {
      userId,
      workspaces,
      defaultWorkspaceId,
      hosted: hostedGrant
        ? {
            method: identity.method ?? "email",
            sub: identity.sub ?? null,
            hd: identity.hd ?? null,
          }
        : null,
    }),
  );
  return {
    clientId: client.client_id,
    code: to.searchParams.get("code") as string,
    verifier,
    redirect: to,
  };
}

/** The full flow: a live access/refresh pair for `workspaces`. */
export async function tokensFor(
  env: Env,
  workspaces: WorkspaceInput[],
  defaultWorkspaceId?: string,
  identity?: TestIdentity,
  clientMeta?: Record<string, unknown>,
) {
  const a = await authorizeCode(
    env,
    workspaces,
    defaultWorkspaceId,
    undefined,
    clientMeta,
    identity,
  );
  const res = await call(
    env,
    form("/oauth/token", {
      grant_type: "authorization_code",
      code: a.code,
      code_verifier: a.verifier,
      redirect_uri: REDIRECT,
      client_id: a.clientId,
      resource: RESOURCE,
    }),
  );
  if (res.status !== 200)
    throw new Error(`token exchange failed: ${res.status} ${await res.text()}`);
  const t = (await res.json()) as {
    access_token: string;
    refresh_token: string;
  };
  return { ...t, clientId: a.clientId };
}

export function mcpPost(
  accessToken: string | null,
  msg: unknown,
  headers: Record<string, string> = {},
) {
  return new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      ...headers,
    },
    body: typeof msg === "string" ? msg : JSON.stringify(msg),
  });
}

/** Every address resolves public, so the SSRF guard lets the fake upstream through. */
export const publicResolver = async () => ["93.184.215.14"];
