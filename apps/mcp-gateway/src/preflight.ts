// Read-only MCP gateway admission preflight (cloud #869).
// Kept free of cloudflare:workers runtime imports so src/signin.ts stays
// importable in Node tests (test/node/config.test.ts).

import { isInstallId, names } from "@oa/provision/names";
import { checkDedicated, sharedWorker } from "@oa/provision/shared";
import type { Env } from "./env.js";
import { readBody } from "./http.js";
import type { Deps } from "./upstream.js";

/** Default per-install timeout for read-only picker admission preflight (cloud #869). */
export const PREFLIGHT_TIMEOUT_MS = 1500;
/** Internal read-only admission preflight endpoint on hosted installs (cloud #869). */
export const GATEWAY_ADMIT_CHECK_PATH = "/_gateway/admit-check";

/**
 * Trusted ctx.props for read-only picker admission preflight (cloud #869).
 * Carries mode: "preflight" (never grantId/userId) and BILLING gate only —
 * never LOGIN, LOGIN_EDITABLE, or an Authorization header.
 */
export interface GatewayPreflightProps {
  mcpGateway: {
    v: 1;
    mode: "preflight";
    /** "hosted:" + installId. */
    workspaceId: string;
    /** Verified, normalized email address. */
    email: string;
    method: "google" | "email";
    /** Google subject; non-null iff method is google. */
    sub: string | null;
    /** Google hd claim, or null (always null for email). */
    hd: string | null;
  };
  BILLING?: Fetcher;
}

export interface PreflightIdentity {
  email: string;
  method: "google" | "email";
  sub: string | null;
  hd: string | null;
}

export type PreflightResult =
  | {
      status: "ok";
      authDomains: string[];
      authProviders: ("google" | "email")[];
    }
  | {
      status: "refused";
      reason: string;
      authDomains: string[];
      authProviders: ("google" | "email")[];
    };

const SERVING = new Set(["active", "upgrading"]);

const AUTH_DOMAIN_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Parses comma-separated AUTH_DOMAINS from installs.vars safely: trimmed, lowercase, deduped hostnames. */
export function parseAuthDomains(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const cleaned = part.trim().replace(/^@+/, "").toLowerCase();
    if (cleaned && AUTH_DOMAIN_RE.test(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

/** Parses comma-separated AUTH_PROVIDERS from installs.vars (only "google" and "email"). */
export function parseAuthProviders(raw: unknown): ("google" | "email")[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const seen = new Set<"google" | "email">();
  for (const part of raw.split(",")) {
    const p = part.trim().toLowerCase();
    if (p === "google" || p === "email") seen.add(p);
  }
  return [...seen];
}

function parseInstallVars(raw: string | null): {
  authDomains: string[];
  authProviders: ("google" | "email")[];
} {
  if (!raw) return { authDomains: [], authProviders: [] };
  try {
    const obj = JSON.parse(raw) as Record<string, unknown> | null;
    if (!obj || typeof obj !== "object" || Array.isArray(obj))
      return { authDomains: [], authProviders: [] };
    return {
      authDomains: parseAuthDomains(obj.AUTH_DOMAINS),
      authProviders: parseAuthProviders(obj.AUTH_PROVIDERS),
    };
  } catch {
    return { authDomains: [], authProviders: [] };
  }
}

interface PreflightTargetRow {
  id: string;
  state: string;
  app_host: string;
  topology: string;
  vars: string | null;
}

/**
 * Read-only admission preflight across a batch of hosted workspaces (cloud #869).
 * Looks up serving targets + vars in ONE PLATFORM_DB query, then calls
 * POST https://<app_host>/_gateway/admit-check in parallel with a bounded
 * per-call timeout (default 1500ms). Strictly fail-closed: missing gates,
 * non-serving installs, non-200 responses, bad JSON, network throws, or
 * timeouts all resolve to { status: "refused", reason: "unavailable" }.
 */
export async function preflightWorkspaces(
  env: Env,
  installIds: readonly string[],
  identity: PreflightIdentity,
  deps: Deps = {},
): Promise<Map<string, PreflightResult>> {
  const out = new Map<string, PreflightResult>();
  const uniqueIds = [...new Set(installIds)].filter((id) => isInstallId(id));
  if (uniqueIds.length === 0) return out;

  const unavailable = (
    authDomains: string[] = [],
    authProviders: ("google" | "email")[] = [],
  ): PreflightResult => ({
    status: "refused",
    reason: "unavailable",
    authDomains,
    authProviders,
  });

  // Identity shape check: Google requires a non-empty sub; email carries null sub & hd.
  if (
    (identity.method === "google" && !identity.sub) ||
    (identity.method === "email" &&
      (identity.sub !== null || identity.hd !== null))
  ) {
    for (const id of uniqueIds) out.set(id, unavailable());
    return out;
  }

  let rows: PreflightTargetRow[];
  try {
    const placeholders = uniqueIds.map(() => "?").join(", ");
    const res = await env.PLATFORM_DB.prepare(
      `SELECT i.id, i.state, i.app_host, i.topology, i.vars FROM installs i JOIN install_lifecycle l ON l.install_id = i.id WHERE i.id IN (${placeholders}) AND l.serving_mode = 'serving' AND l.suspended_at IS NULL AND l.deleted_at IS NULL`,
    )
      .bind(...uniqueIds)
      .all<PreflightTargetRow>();
    rows = res.results ?? [];
  } catch {
    for (const id of uniqueIds) out.set(id, unavailable());
    return out;
  }

  const byId = new Map<string, PreflightTargetRow>();
  for (const r of rows) byId.set(r.id, r);

  const timeoutMs = deps.preflightTimeoutMs ?? PREFLIGHT_TIMEOUT_MS;
  const gates = deps.gates;

  const checkOne = async (installId: string): Promise<PreflightResult> => {
    let authDomains: string[] = [];
    let authProviders: ("google" | "email")[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const row = byId.get(installId);
      if (!row || !SERVING.has(row.state)) return unavailable();
      ({ authDomains, authProviders } = parseInstallVars(row.vars));
      if (!gates) return unavailable(authDomains, authProviders);
      const shared = row.topology === "shared";
      if (!shared && (row.topology !== "dedicated" || !env.DISPATCHER))
        return unavailable(authDomains, authProviders);

      const props: GatewayPreflightProps = {
        mcpGateway: {
          v: 1,
          mode: "preflight",
          workspaceId: `hosted:${installId}`,
          email: identity.email,
          method: identity.method,
          sub: identity.method === "google" ? identity.sub : null,
          hd: identity.method === "google" ? identity.hd : null,
        },
        ...(env.BILLING
          ? {
              BILLING: gates.BillingGate({
                props: { installId, appHost: row.app_host },
              }),
            }
          : {}),
      };

      const controller = new AbortController();
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve("timeout");
        }, timeoutMs);
      });

      const run = (async (): Promise<PreflightResult> => {
        if (!shared) await checkDedicated(env.TENANT_CONFIG, installId);
        const worker = shared
          ? await sharedWorker(env, installId, row.app_host, props)
          : (env.DISPATCHER as DispatchNamespace).get(
              names(installId, env.OA_ENV).script,
              { props },
            );
        const res = await worker.fetch(
          new Request(`https://${row.app_host}${GATEWAY_ADMIT_CHECK_PATH}`, {
            method: "POST",
            signal: controller.signal,
          }),
        );
        if (res.status !== 200) {
          await res.body?.cancel();
          return unavailable(authDomains, authProviders);
        }
        const text = await readBody(res, 2048);
        if (text === null) return unavailable(authDomains, authProviders);
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return unavailable(authDomains, authProviders);
        }
        if (!body || typeof body !== "object" || Array.isArray(body))
          return unavailable(authDomains, authProviders);
        const rec = body as { ok?: unknown; reason?: unknown };
        if (rec.ok === true)
          return { status: "ok", authDomains, authProviders };
        if (
          rec.ok === false &&
          typeof rec.reason === "string" &&
          rec.reason.length > 0
        )
          return {
            status: "refused",
            reason: rec.reason,
            authDomains,
            authProviders,
          };
        return unavailable(authDomains, authProviders);
      })();
      // Prevent unhandled rejection if timeout wins before `run` settles.
      run.catch(() => {});

      const winner = await Promise.race([run, timeoutPromise]);
      if (winner === "timeout") return unavailable(authDomains, authProviders);
      return winner;
    } catch {
      return unavailable(authDomains, authProviders);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const results = await Promise.all(
    uniqueIds.map(async (id) => [id, await checkOne(id)] as const),
  );
  for (const [id, result] of results) out.set(id, result);
  return out;
}
