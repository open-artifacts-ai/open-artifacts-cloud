import {
  IMPERSONATION_START_PATH,
  type InstallTelemetrySnapshot,
  maskEmail,
  parseTelemetrySnapshot,
  SUPPORT_ACCESS_LIST_PATH,
  signOperatorRequest,
  TELEMETRY_SNAPSHOT_PATH,
} from "@oa/provision/telemetry";
import { INSTALL_ID_RE } from "@oa/provisioning-contract";
import { z } from "zod";
import { audit } from "../audit.js";
import { bump, peek } from "../auth/counters.js";
import { hmac16 } from "../auth/crypto.js";
import { hasRecentAuth, reauthPath } from "../auth/reauth.js";
import { billingTiersOf } from "../billing-tiers.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import { loadInReach, type StatusRow } from "../model.js";
import type { Principal } from "../principal.js";
import { mayReadPii } from "../services/pii.js";

// Admin-panel install observability, live Refresh, on-demand broker check, and
// consent-based read-only "View as user" (cloud #1132).
//
//   GET  /api/v1/installs/:id/telemetry
//   POST /api/v1/installs/:id/telemetry/refresh
//   POST /api/v1/installs/:id/diagnostics/broker-check
//   POST /api/v1/installs/:id/impersonation/start

export const OBSERVABILITY_PATH_RE =
  /^\/api\/v1\/installs\/([^/%]+)\/(telemetry|telemetry\/refresh|diagnostics\/broker-check|impersonation\/start)$/;

export const REFRESH_WINDOW_MS = 60_000;
export const REFRESH_MAX_PER_WINDOW = 1;
const SNAPSHOT_TIMEOUT_MS = 8_000;
const SUPPORT_ACCESS_TIMEOUT_MS = 3_000;
const BROKER_CHECK_TIMEOUT_MS = 5_000;
const IMPERSONATION_TIMEOUT_MS = 8_000;

export type ObservabilityDeps = {
  fetch?: typeof fetch;
  now?: () => number;
};

type JsonResult = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

type TelemetryRow = {
  install_id: string;
  collected_at: number;
  source_version: string | null;
  status: "ok" | "unavailable" | "error";
  error_code: string | null;
  last_active_at: number | null;
  creators_30d: number | null;
  storage_bytes: number | null;
  members_total: number | null;
  artifacts_total: number | null;
  errors_24h: number | null;
  ai_credits_used_pct: number | null;
  snapshot_json: string;
  updated_at: number;
};

export interface SupportAccessMember {
  userId: string;
  label: string;
  grantId: string | null;
  allowed: boolean;
  allowedUntil: number | null;
}

const ImpersonationBodySchema = z
  .object({
    userId: z.string().trim().min(1).max(128),
    grantId: z.string().trim().min(1).max(128).optional(),
    reason: z.string().trim().min(4).max(500),
    ttlMinutes: z.union([z.literal(15), z.literal(30)]),
  })
  .strict();

const UPSERT_OK = `INSERT INTO install_telemetry (
  install_id, collected_at, source_version, status, error_code,
  last_active_at, creators_30d, storage_bytes,
  members_total, artifacts_total, errors_24h, ai_credits_used_pct,
  snapshot_json, updated_at
) VALUES (?1, ?2, ?3, 'ok', NULL, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
ON CONFLICT (install_id) DO UPDATE SET
  collected_at = excluded.collected_at,
  source_version = excluded.source_version,
  status = 'ok',
  error_code = NULL,
  last_active_at = excluded.last_active_at,
  creators_30d = excluded.creators_30d,
  storage_bytes = excluded.storage_bytes,
  members_total = excluded.members_total,
  artifacts_total = excluded.artifacts_total,
  errors_24h = excluded.errors_24h,
  ai_credits_used_pct = excluded.ai_credits_used_pct,
  snapshot_json = excluded.snapshot_json,
  updated_at = excluded.updated_at`;

const UPSERT_UNAVAILABLE = `INSERT INTO install_telemetry (
  install_id, collected_at, source_version, status, error_code,
  snapshot_json, updated_at
) VALUES (?1, ?2, ?3, 'unavailable', ?4, '{}', ?5)
ON CONFLICT (install_id) DO UPDATE SET
  collected_at = excluded.collected_at,
  source_version = excluded.source_version,
  status = CASE WHEN install_telemetry.status = 'ok' THEN install_telemetry.status ELSE 'unavailable' END,
  error_code = excluded.error_code,
  updated_at = excluded.updated_at`;

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function refreshCounterKey(
  env: Env,
  installId: string,
  p: Principal,
): Promise<string> {
  const actorHash = await hmac16(env.ADMIN_SESSION_KEY, p.actorKey);
  return `telemetry_refresh:${installId}:${actorHash}`;
}

async function refreshCooldownSeconds(
  env: Env,
  installId: string,
  p: Principal,
  now: number,
): Promise<number> {
  const key = await refreshCounterKey(env, installId, p);
  const count = await peek(env.PLATFORM_DB, key, REFRESH_WINDOW_MS, now);
  if (count < REFRESH_MAX_PER_WINDOW) return 0;
  const windowEnd =
    (Math.floor(now / REFRESH_WINDOW_MS) + 1) * REFRESH_WINDOW_MS;
  return Math.max(1, Math.ceil((windowEnd - now) / 1000));
}

function deepLinksFor(env: Env, row: StatusRow) {
  const appHost = row.app_host ?? `${row.slug}.${env.APP_DOMAIN}`;
  const quonfigEnv = env.OA_ENV === "prod" ? "production" : "staging";
  return {
    quonfigUrl: `https://quonfig.com/flags?env=${encodeURIComponent(quonfigEnv)}&install=${encodeURIComponent(appHost)}`,
    stripeUrl: env.BILLING
      ? `https://dashboard.stripe.com/${env.OA_ENV === "prod" ? "" : "test/"}search?query=${encodeURIComponent(row.install_id)}`
      : null,
    settingsUrl: `https://${appHost}/settings`,
  };
}

function parseStoredSnapshot(
  row: TelemetryRow | null,
  fallbackVersion: string | null,
): InstallTelemetrySnapshot | null {
  if (row?.status !== "ok") return null;
  try {
    const parsed: unknown = JSON.parse(row.snapshot_json);
    return parseTelemetrySnapshot(parsed, row.collected_at, fallbackVersion);
  } catch {
    return null;
  }
}

async function fetchSupportAccess(
  env: Env,
  row: StatusRow,
  p: Principal,
  doFetch: typeof fetch,
  now: number,
): Promise<{ available: boolean; members: SupportAccessMember[] }> {
  if (
    p.kind !== "admin" ||
    row.state !== "active" ||
    row.serving_mode !== "serving" ||
    !row.app_host
  ) {
    return { available: false, members: [] };
  }
  try {
    const sigHeaders = await signOperatorRequest({
      pkcs8Base64Url: env.ADMIN_BROKER_KEY,
      method: "GET",
      path: SUPPORT_ACCESS_LIST_PATH,
      installId: row.install_id,
      now,
    });
    const res = await withTimeout(
      doFetch(`https://${row.app_host}${SUPPORT_ACCESS_LIST_PATH}`, {
        method: "GET",
        redirect: "manual",
        headers: {
          accept: "application/json",
          ...sigHeaders,
        },
      }),
      SUPPORT_ACCESS_TIMEOUT_MS,
    );
    if (res.status !== 200) {
      await res.body?.cancel();
      return { available: false, members: [] };
    }
    const raw = (await res.json().catch(() => null)) as {
      members?: unknown;
    } | null;
    if (!raw || !Array.isArray(raw.members)) {
      return { available: false, members: [] };
    }
    const showMaskedEmail = mayReadPii(p);
    const members: SupportAccessMember[] = [];
    for (const m of raw.members.slice(0, 100)) {
      if (!m || typeof m !== "object" || Array.isArray(m)) continue;
      const o = m as Record<string, unknown>;
      if (typeof o.userId !== "string" || !o.userId) continue;
      const emailStr =
        typeof o.maskedEmail === "string" && o.maskedEmail
          ? o.maskedEmail
          : typeof o.email === "string" && o.email
            ? maskEmail(o.email)
            : null;
      const label =
        showMaskedEmail && emailStr
          ? emailStr
          : `Member ${o.userId.slice(0, 6)}`;
      const allowedUntil =
        typeof o.allowedUntil === "number" &&
        Number.isFinite(o.allowedUntil) &&
        o.allowedUntil > now
          ? Math.floor(o.allowedUntil)
          : null;
      const allowed = o.allowed === true && allowedUntil !== null;
      members.push({
        userId: o.userId,
        label,
        grantId:
          allowed && typeof o.grantId === "string" && o.grantId
            ? o.grantId
            : null,
        allowed,
        allowedUntil,
      });
    }
    return { available: true, members };
  } catch {
    return { available: false, members: [] };
  }
}

async function buildTelemetryResponse(
  env: Env,
  row: StatusRow,
  tel: TelemetryRow | null,
  p: Principal,
  doFetch: typeof fetch,
  now: number,
) {
  const snapshot = parseStoredSnapshot(tel, row.version);
  const billing = (
    await billingTiersOf(
      env,
      [row.install_id],
      new Map([[row.install_id, row.tier]]),
    )
  ).get(row.install_id);
  const cooldown = await refreshCooldownSeconds(env, row.install_id, p, now);
  const supportAccess = await fetchSupportAccess(env, row, p, doFetch, now);

  let status: "ok" | "unavailable" | "error" | "empty";
  let reason: string | undefined;
  if (snapshot) {
    status = "ok";
  } else if (row.state !== "active" || row.serving_mode !== "serving") {
    status = "unavailable";
    reason = `Install is ${row.state}`;
  } else if (tel?.status === "unavailable") {
    status = "unavailable";
    reason = tel.error_code ?? "unsupported";
  } else if (tel?.status === "error") {
    status = "error";
    reason = tel.error_code ?? "probe_failed";
  } else {
    status = "empty";
  }

  return {
    installId: row.install_id,
    state: row.state,
    version: row.version,
    servingMode: row.serving_mode ?? "unmapped",
    topology: row.topology ?? "dedicated",
    availability: {
      status,
      version: tel?.source_version ?? row.version,
      ...(reason ? { reason } : {}),
    },
    collectedAt: tel?.collected_at ?? null,
    refreshCooldownSeconds: cooldown,
    billing: {
      tier: billing?.billingTier ?? row.tier ?? null,
      status: billing?.billingStatus ?? null,
      seats: snapshot?.features.billing.seats ?? null,
    },
    links: deepLinksFor(env, row),
    snapshot,
    supportAccess,
  };
}

function canReadTelemetry(p: Principal): boolean {
  return (
    p.kind === "admin" ||
    (p.kind === "token" && p.scopes.includes("installs:read"))
  );
}

async function loadTelemetryRow(
  env: Env,
  installId: string,
): Promise<TelemetryRow | null> {
  return env.PLATFORM_DB.prepare(
    "SELECT * FROM install_telemetry WHERE install_id = ?1",
  )
    .bind(installId)
    .first<TelemetryRow>();
}

export async function getInstallTelemetry(
  env: Env,
  p: Principal,
  installId: string,
  ip: string,
  deps: ObservabilityDeps = {},
): Promise<JsonResult> {
  if (!canReadTelemetry(p)) {
    await audit(env, {
      action: "authz.refused",
      actor: p,
      outcome: "refused",
      code: "forbidden",
      installId,
      ip,
      detail: { action: "telemetry.read" },
    }).catch(() => {});
    throw new ApiError("forbidden");
  }
  const now = (deps.now ?? Date.now)();
  const doFetch = deps.fetch ?? fetch;
  const row = await loadInReach(env, installId, p, "all");
  const tel = await loadTelemetryRow(env, installId);
  const body = await buildTelemetryResponse(env, row, tel, p, doFetch, now);
  await audit(env, {
    action: "telemetry.read",
    actor: p,
    outcome: "ok",
    installId,
    ip,
    detail: { availability: body.availability.status },
  });
  return { status: 200, body };
}

export async function refreshInstallTelemetry(
  env: Env,
  p: Principal,
  installId: string,
  ip: string,
  deps: ObservabilityDeps = {},
): Promise<JsonResult> {
  if (!canReadTelemetry(p)) {
    await audit(env, {
      action: "authz.refused",
      actor: p,
      outcome: "refused",
      code: "forbidden",
      installId,
      ip,
      detail: { action: "telemetry.refresh" },
    }).catch(() => {});
    throw new ApiError("forbidden");
  }
  const now = (deps.now ?? Date.now)();
  const doFetch = deps.fetch ?? fetch;
  const row = await loadInReach(env, installId, p, "all");
  const existing = await loadTelemetryRow(env, installId);

  // Per-install + operator rate limit on live refresh (1 per 60s).
  const key = await refreshCounterKey(env, installId, p);
  const hits = await bump(env.PLATFORM_DB, key, REFRESH_WINDOW_MS, now);
  if (hits > REFRESH_MAX_PER_WINDOW) {
    const windowEnd =
      (Math.floor(now / REFRESH_WINDOW_MS) + 1) * REFRESH_WINDOW_MS;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowEnd - now) / 1000));
    await audit(env, {
      action: "telemetry.refresh",
      actor: p,
      outcome: "refused",
      code: "rate_limited",
      installId,
      ip,
      detail: { retryAfterSeconds },
    }).catch(() => {});
    throw new ApiError("rate_limited", "Refresh is rate limited.", {
      retryAfterSeconds,
      cachedAt: existing?.collected_at ?? null,
    });
  }

  if (
    row.state !== "active" ||
    row.serving_mode !== "serving" ||
    !row.app_host
  ) {
    await audit(env, {
      action: "telemetry.refresh",
      actor: p,
      outcome: "ok",
      installId,
      ip,
      detail: { availability: "unavailable", state: row.state },
    });
    const body = await buildTelemetryResponse(
      env,
      row,
      existing,
      p,
      doFetch,
      now,
    );
    return { status: 200, body };
  }

  let res: Response;
  try {
    const sigHeaders = await signOperatorRequest({
      pkcs8Base64Url: env.ADMIN_BROKER_KEY,
      method: "GET",
      path: TELEMETRY_SNAPSHOT_PATH,
      installId,
      now,
    });
    res = await withTimeout(
      doFetch(`https://${row.app_host}${TELEMETRY_SNAPSHOT_PATH}`, {
        method: "GET",
        redirect: "manual",
        headers: {
          accept: "application/json",
          ...sigHeaders,
        },
      }),
      SNAPSHOT_TIMEOUT_MS,
    );
  } catch {
    await audit(env, {
      action: "telemetry.refresh",
      actor: p,
      outcome: "error",
      code: "unavailable",
      installId,
      ip,
      detail: { reason: "network_error" },
    }).catch(() => {});
    throw new ApiError("unavailable", "Couldn't refresh telemetry.", {
      cachedAt: existing?.collected_at ?? null,
    });
  }

  if (res.status === 404 || res.status === 405 || res.status === 501) {
    await res.body?.cancel();
    await env.PLATFORM_DB.prepare(UPSERT_UNAVAILABLE)
      .bind(installId, now, row.version, `http_${res.status}`, now)
      .run();
    const updated = await loadTelemetryRow(env, installId);
    await audit(env, {
      action: "telemetry.refresh",
      actor: p,
      outcome: "ok",
      installId,
      ip,
      detail: { availability: "unavailable", status: res.status },
    });
    const body = await buildTelemetryResponse(
      env,
      row,
      updated,
      p,
      doFetch,
      now,
    );
    return { status: 200, body };
  }

  if (res.status !== 200) {
    await res.body?.cancel();
    await audit(env, {
      action: "telemetry.refresh",
      actor: p,
      outcome: "error",
      code: "unavailable",
      installId,
      ip,
      detail: { reason: `http_${res.status}` },
    }).catch(() => {});
    throw new ApiError("unavailable", "Couldn't refresh telemetry.", {
      cachedAt: existing?.collected_at ?? null,
    });
  }

  const raw: unknown = await res.json().catch(() => null);
  const snap = parseTelemetrySnapshot(raw, now, row.version);
  if (!snap) {
    await audit(env, {
      action: "telemetry.refresh",
      actor: p,
      outcome: "error",
      code: "unavailable",
      installId,
      ip,
      detail: { reason: "invalid_payload" },
    }).catch(() => {});
    throw new ApiError("unavailable", "Couldn't refresh telemetry.", {
      cachedAt: existing?.collected_at ?? null,
    });
  }

  await env.PLATFORM_DB.prepare(UPSERT_OK)
    .bind(
      installId,
      snap.collectedAt,
      snap.version ?? row.version,
      snap.overview.lastActiveAt,
      snap.overview.creators30d,
      snap.overview.storageBytes,
      snap.overview.membersTotal,
      snap.overview.artifactsTotal,
      snap.overview.errors24h,
      snap.overview.aiCreditsUsedPct,
      JSON.stringify(snap),
      now,
    )
    .run();

  const updated = await loadTelemetryRow(env, installId);
  await audit(env, {
    action: "telemetry.refresh",
    actor: p,
    outcome: "ok",
    installId,
    ip,
    detail: { availability: "ok" },
  });
  const body = await buildTelemetryResponse(env, row, updated, p, doFetch, now);
  return { status: 200, body };
}

export async function runBrokerCheck(
  env: Env,
  p: Principal,
  installId: string,
  ip: string,
  deps: ObservabilityDeps = {},
): Promise<JsonResult> {
  if (p.kind !== "admin") {
    await audit(env, {
      action: "authz.refused",
      actor: p,
      outcome: "refused",
      code: "forbidden",
      installId,
      ip,
      detail: { action: "diagnostics.broker_check" },
    }).catch(() => {});
    throw new ApiError("forbidden");
  }
  const now = (deps.now ?? Date.now)();
  await loadInReach(env, installId, p, "all");
  const t0 = Date.now();
  let reachable = false;
  let httpStatus: number | null = null;
  try {
    const res = await withTimeout(
      env.AUTH_BROKER.fetch(
        new Request("https://auth-broker.internal/healthz", {
          method: "GET",
          headers: { accept: "application/json" },
        }),
      ),
      BROKER_CHECK_TIMEOUT_MS,
    );
    httpStatus = res.status;
    reachable = res.status >= 200 && res.status < 300;
    await res.body?.cancel();
  } catch {
    reachable = false;
  }
  const latencyMs = Math.max(1, Date.now() - t0);
  await audit(env, {
    action: "diagnostics.broker_check",
    actor: p,
    outcome: reachable ? "ok" : "error",
    code: reachable ? undefined : "unavailable",
    installId,
    ip,
    detail: { reachable, latencyMs, httpStatus },
  });
  return {
    status: 200,
    body: {
      reachable,
      latencyMs,
      checkedAt: now,
      status: reachable ? "ok" : "failing",
    },
  };
}

export async function startImpersonation(
  env: Env,
  p: Principal,
  installId: string,
  rawBody: unknown,
  ip: string,
  deps: ObservabilityDeps = {},
): Promise<JsonResult> {
  const now = (deps.now ?? Date.now)();
  const doFetch = deps.fetch ?? fetch;

  const refuseImpersonation = async (
    code: ConstructorParameters<typeof ApiError>[0],
    message: string,
    detail: Record<string, unknown>,
    apiDetails?: unknown,
  ): Promise<never> => {
    await audit(env, {
      action: "impersonation.refused",
      actor: p,
      outcome: "refused",
      code,
      installId,
      ip,
      detail,
    }).catch(() => {});
    throw new ApiError(code, message, apiDetails);
  };

  if (p.kind !== "admin") {
    return refuseImpersonation("forbidden", "Admin session required.", {
      reason: "not_admin",
    });
  }
  if (!hasRecentAuth(p, now)) {
    return refuseImpersonation(
      "reauth_required",
      "Sign in again to start a View as user session.",
      { reason: "reauth_required" },
      { reauthUrl: reauthPath(`/installs/${installId}`) },
    );
  }
  const parsed = ImpersonationBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return refuseImpersonation(
      "invalid_input",
      "Reason and TTL are required.",
      {
        reason: "invalid_input",
      },
    );
  }
  const { userId, grantId, reason, ttlMinutes } = parsed.data;
  const row = await loadInReach(env, installId, p, "all");
  if (
    row.state !== "active" ||
    row.serving_mode !== "serving" ||
    !row.app_host
  ) {
    return refuseImpersonation(
      "invalid_state",
      "Install must be active and serving.",
      { reason: "invalid_state", state: row.state },
    );
  }

  const payload = JSON.stringify({
    userId,
    ...(grantId ? { grantId } : {}),
    operatorEmail: p.email ?? p.label,
    reason,
    ttlMinutes,
    readOnly: true,
  });

  let res: Response;
  try {
    const sigHeaders = await signOperatorRequest({
      pkcs8Base64Url: env.ADMIN_BROKER_KEY,
      method: "POST",
      path: IMPERSONATION_START_PATH,
      installId,
      body: payload,
      now,
    });
    res = await withTimeout(
      doFetch(`https://${row.app_host}${IMPERSONATION_START_PATH}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...sigHeaders,
        },
        body: payload,
      }),
      IMPERSONATION_TIMEOUT_MS,
    );
  } catch {
    return refuseImpersonation(
      "unavailable",
      "Could not reach the install to start View as user.",
      { reason: "network_error", targetUserId: userId },
    );
  }

  if (res.status === 403) {
    await res.body?.cancel();
    return refuseImpersonation(
      "forbidden",
      "This member has not allowed support access.",
      { reason: "no_support_access_grant", targetUserId: userId },
    );
  }
  if (res.status === 404 || res.status === 405 || res.status === 501) {
    await res.body?.cancel();
    return refuseImpersonation(
      "unavailable",
      "This install version does not support View as user.",
      { reason: "unsupported_version", targetUserId: userId },
    );
  }
  if (res.status !== 200 && res.status !== 201) {
    await res.body?.cancel();
    return refuseImpersonation(
      "unavailable",
      "Install refused to start View as user.",
      { reason: `http_${res.status}`, targetUserId: userId },
    );
  }

  const out = (await res.json().catch(() => null)) as {
    handoffUrl?: unknown;
    expiresAt?: unknown;
    sessionId?: unknown;
  } | null;
  const expectedPrefix = `https://${row.app_host}/`;
  if (
    !out ||
    typeof out.handoffUrl !== "string" ||
    !out.handoffUrl.startsWith(expectedPrefix) ||
    typeof out.expiresAt !== "number" ||
    !Number.isFinite(out.expiresAt) ||
    out.expiresAt <= now
  ) {
    return refuseImpersonation(
      "unavailable",
      "Install returned an invalid View as user handoff.",
      { reason: "invalid_handoff", targetUserId: userId },
    );
  }

  const sessionId =
    typeof out.sessionId === "string" && out.sessionId.length <= 128
      ? out.sessionId
      : null;

  await audit(env, {
    action: "impersonation.start",
    actor: p,
    outcome: "ok",
    installId,
    ip,
    detail: {
      reason,
      ttlMinutes,
      targetUserId: userId,
      ...(sessionId ? { sessionId } : {}),
    },
  });

  return {
    status: 200,
    body: {
      handoffUrl: out.handoffUrl,
      expiresAt: Math.floor(out.expiresAt),
      sessionId,
      readOnly: true,
    },
  };
}

/**
 * Serves admin observability routes under /api/v1/installs/:id/...
 * Called from app.ts on admin host after Origin, authn, CSRF, and rate limits.
 */
export async function observabilityApi(
  env: Env,
  p: Principal,
  req: {
    method: string;
    installId: string;
    sub: string;
    body: () => Promise<unknown>;
  },
  ip: string,
  deps: ObservabilityDeps = {},
): Promise<JsonResult> {
  if (!INSTALL_ID_RE.test(req.installId)) throw new ApiError("not_found");
  if (req.method === "GET" && req.sub === "telemetry") {
    return getInstallTelemetry(env, p, req.installId, ip, deps);
  }
  if (req.method === "POST" && req.sub === "telemetry/refresh") {
    return refreshInstallTelemetry(env, p, req.installId, ip, deps);
  }
  if (req.method === "POST" && req.sub === "diagnostics/broker-check") {
    return runBrokerCheck(env, p, req.installId, ip, deps);
  }
  if (req.method === "POST" && req.sub === "impersonation/start") {
    return startImpersonation(
      env,
      p,
      req.installId,
      await req.body(),
      ip,
      deps,
    );
  }
  throw new ApiError("not_found");
}
