import {
  type AdminObservabilityRpc,
  type AdminObservabilityRpcResponse,
  type DomainHealthReport,
  type InstallTelemetrySnapshot,
  maskEmail,
  parseSupportAccessRedeemResponse,
  parseTelemetrySnapshot,
  stripTelemetryForStorage,
  type TelemetryMemberRole,
  telemetryRollupColumns,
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

// Admin-panel install observability, live Refresh, on-demand broker/domain
// checks, and consent-based read-only "View as user" (cloud #1132).
//
//   GET  /api/v1/installs/:id/telemetry
//   POST /api/v1/installs/:id/telemetry/refresh
//   POST /api/v1/installs/:id/diagnostics/broker-check
//   POST /api/v1/installs/:id/diagnostics/domain-check
//   POST /api/v1/installs/:id/impersonation/start

export const OBSERVABILITY_PATH_RE =
  /^\/api\/v1\/installs\/([^/%]+)\/(telemetry|telemetry\/refresh|diagnostics\/broker-check|diagnostics\/domain-check|impersonation\/start)$/;

export const REFRESH_WINDOW_MS = 60_000;
export const REFRESH_MAX_PER_WINDOW = 1;
const SNAPSHOT_TIMEOUT_MS = 8_000;
const LIVE_MEMBERS_TIMEOUT_MS = 3_000;
const DOMAIN_CHECK_TIMEOUT_MS = 4_000;
const BROKER_CHECK_TIMEOUT_MS = 5_000;
const IMPERSONATION_TIMEOUT_MS = 8_000;

export type ObservabilityDeps = {
  observability?: AdminObservabilityRpc;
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
  role: TelemetryMemberRole | null;
  grantId: string | null;
  status: "none" | "active" | "live";
  allowed: boolean;
  allowedUntil: number | null;
  impersonationExpiresAt: number | null;
}

const ImpersonationBodySchema = z
  .object({
    userId: z.string().trim().min(1).max(128),
    grantId: z.string().trim().min(1).max(128).optional(),
    reason: z.string().trim().min(4).max(200),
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
  collected_at = CASE WHEN install_telemetry.status = 'ok' THEN install_telemetry.collected_at ELSE excluded.collected_at END,
  source_version = COALESCE(excluded.source_version, install_telemetry.source_version),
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
    const snap = parseTelemetrySnapshot(
      parsed,
      row.collected_at,
      fallbackVersion,
    );
    return snap ? stripTelemetryForStorage(snap) : null;
  } catch {
    return null;
  }
}

function projectSupportAccess(
  liveSnapshot: InstallTelemetrySnapshot | null,
  cachedSnapshot: InstallTelemetrySnapshot | null,
  row: StatusRow,
  p: Principal,
  now: number,
): { available: boolean; enabled: boolean; members: SupportAccessMember[] } {
  const source = liveSnapshot ?? cachedSnapshot;
  if (
    p.kind !== "admin" ||
    !source ||
    row.state !== "active" ||
    row.serving_mode !== "serving"
  ) {
    return { available: false, enabled: false, members: [] };
  }
  const sa = source.supportAccess;
  // Masked member emails are gated strictly behind the `pii` scope and come
  // only from a live fetch (never persisted to install_telemetry D1).
  if (!mayReadPii(p)) {
    return { available: true, enabled: sa.enabled, members: [] };
  }

  const liveMembers = liveSnapshot?.supportAccess.members ?? [];
  if (liveMembers.length > 0) {
    const members: SupportAccessMember[] = liveMembers.map((m) => {
      const activeValid =
        m.grantStatus === "active" &&
        m.hasGrant &&
        m.grantExpiresAt !== null &&
        m.grantExpiresAt > now;
      const liveValid =
        m.grantStatus === "live" &&
        (m.impersonationExpiresAt === null || m.impersonationExpiresAt > now);
      const status: "none" | "active" | "live" = liveValid
        ? "live"
        : activeValid
          ? "active"
          : "none";
      return {
        userId: m.userId,
        label: maskEmail(m.maskedEmail.slice(0, 120)),
        role: m.role,
        grantId: status === "none" ? null : m.grantId,
        status,
        allowed: status === "active",
        allowedUntil: status === "none" ? null : m.grantExpiresAt,
        impersonationExpiresAt:
          status === "live" ? m.impersonationExpiresAt : null,
      };
    });
    // Sort active grants first, then live sessions, then no-grant members.
    const rank = { active: 0, live: 1, none: 2 } as const;
    members.sort((a, b) => rank[a.status] - rank[b.status]);
    return { available: true, enabled: sa.enabled, members };
  }

  // Fallback for OA Slice 1 installs that expose `grants` without `members`.
  const members: SupportAccessMember[] = [];
  for (const g of sa.grants) {
    const activeValid = g.status === "active" && g.expiresAt > now;
    const liveValid =
      g.status === "live" &&
      (g.impersonationExpiresAt === null || g.impersonationExpiresAt > now);
    if (!activeValid && !liveValid) continue;
    members.push({
      userId: g.userId,
      label: `Member ${g.userId.slice(0, 8)}`,
      role: null,
      grantId: g.grantId,
      status: g.status,
      allowed: activeValid,
      allowedUntil: g.expiresAt,
      impersonationExpiresAt: g.impersonationExpiresAt,
    });
  }
  return { available: true, enabled: sa.enabled, members };
}

async function fetchLiveSnapshotBestEffort(
  obs: AdminObservabilityRpc | undefined,
  row: StatusRow,
  now: number,
): Promise<InstallTelemetrySnapshot | null> {
  if (
    !obs ||
    row.state !== "active" ||
    row.serving_mode !== "serving" ||
    !row.app_host
  ) {
    return null;
  }
  try {
    const res = await withTimeout(
      obs.fetchTelemetry(row.install_id),
      LIVE_MEMBERS_TIMEOUT_MS,
    );
    if (res.status !== 200) return null;
    const raw: unknown = JSON.parse(res.body);
    return parseTelemetrySnapshot(raw, now, row.version);
  } catch {
    return null;
  }
}

async function probeDomainBestEffort(
  obs: AdminObservabilityRpc | undefined,
  installId: string,
  emailFromDomain: string | null,
): Promise<DomainHealthReport | null> {
  if (!obs || typeof obs.probeDomainHealth !== "function") return null;
  try {
    return await withTimeout(
      obs.probeDomainHealth(installId, emailFromDomain),
      DOMAIN_CHECK_TIMEOUT_MS,
    );
  } catch {
    return null;
  }
}

async function buildTelemetryResponse(
  env: Env,
  row: StatusRow,
  tel: TelemetryRow | null,
  p: Principal,
  now: number,
  opts: {
    obs?: AdminObservabilityRpc;
    liveSnapshot?: InstallTelemetrySnapshot | null;
    fetchLiveMembers?: boolean;
  } = {},
) {
  const storedSnapshot = parseStoredSnapshot(tel, row.version);
  const liveSnapshot =
    opts.liveSnapshot !== undefined
      ? opts.liveSnapshot
      : opts.fetchLiveMembers && p.kind === "admin" && mayReadPii(p)
        ? await fetchLiveSnapshotBestEffort(opts.obs, row, now)
        : null;

  // Never include supportAccess.members inside the generic snapshot object;
  // it is surfaced exclusively via the `pii`-gated `supportAccess.members` field.
  const snapshot = storedSnapshot
    ? stripTelemetryForStorage(storedSnapshot)
    : liveSnapshot
      ? stripTelemetryForStorage(liveSnapshot)
      : null;

  const [billingMap, cooldown, domainHealth] = await Promise.all([
    billingTiersOf(
      env,
      [row.install_id],
      new Map([[row.install_id, row.tier]]),
    ),
    refreshCooldownSeconds(env, row.install_id, p, now),
    probeDomainBestEffort(
      opts.obs,
      row.install_id,
      snapshot?.config.emailFromDomain ?? null,
    ),
  ]);
  const billing = billingMap.get(row.install_id);
  const supportAccess = projectSupportAccess(
    liveSnapshot,
    snapshot,
    row,
    p,
    now,
  );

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
      tier: billing?.billingTier ?? snapshot?.tier ?? row.tier ?? null,
      status: billing?.billingStatus ?? null,
      seats: snapshot ? snapshot.members.active : null,
    },
    links: deepLinksFor(env, row),
    domainHealth,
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

function observabilityClient(
  env: Env,
  deps: ObservabilityDeps,
): AdminObservabilityRpc | undefined {
  return deps.observability ?? env.ADMIN_OBSERVABILITY;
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
  const obs = observabilityClient(env, deps);
  const row = await loadInReach(env, installId, p, "all");
  const tel = await loadTelemetryRow(env, installId);
  const body = await buildTelemetryResponse(env, row, tel, p, now, {
    obs,
    fetchLiveMembers: true,
  });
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
  const obs = observabilityClient(env, deps);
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
    const body = await buildTelemetryResponse(env, row, existing, p, now, {
      obs,
      liveSnapshot: null,
    });
    return { status: 200, body };
  }

  if (!obs) {
    await audit(env, {
      action: "telemetry.refresh",
      actor: p,
      outcome: "error",
      code: "unavailable",
      installId,
      ip,
      detail: { reason: "unbound" },
    }).catch(() => {});
    throw new ApiError("unavailable", "Couldn't refresh telemetry.", {
      cachedAt: existing?.collected_at ?? null,
    });
  }

  let res: AdminObservabilityRpcResponse;
  try {
    res = await withTimeout(obs.fetchTelemetry(installId), SNAPSHOT_TIMEOUT_MS);
  } catch {
    await audit(env, {
      action: "telemetry.refresh",
      actor: p,
      outcome: "error",
      code: "unavailable",
      installId,
      ip,
      detail: { reason: "rpc_error" },
    }).catch(() => {});
    throw new ApiError("unavailable", "Couldn't refresh telemetry.", {
      cachedAt: existing?.collected_at ?? null,
    });
  }

  if (res.status === 404 || res.status === 405 || res.status === 501) {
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
    const body = await buildTelemetryResponse(env, row, updated, p, now, {
      obs,
      liveSnapshot: null,
    });
    return { status: 200, body };
  }

  if (res.status !== 200) {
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

  let raw: unknown = null;
  try {
    raw = JSON.parse(res.body);
  } catch {
    raw = null;
  }
  const liveSnap = parseTelemetrySnapshot(raw, now, row.version);
  if (!liveSnap) {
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

  // Strip supportAccess.members before persisting to platform-db D1.
  const storedSnap = stripTelemetryForStorage(liveSnap);
  const cols = telemetryRollupColumns(storedSnap);
  await env.PLATFORM_DB.prepare(UPSERT_OK)
    .bind(
      installId,
      cols.collectedAt,
      cols.sourceVersion ?? row.version,
      cols.lastActiveAt,
      cols.creators30d,
      cols.storageBytes,
      cols.membersTotal,
      cols.artifactsTotal,
      cols.errors24h,
      cols.aiCreditsUsedPct,
      JSON.stringify(storedSnap),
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
  const body = await buildTelemetryResponse(env, row, updated, p, now, {
    obs,
    liveSnapshot: liveSnap,
  });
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
  const clock = deps.now ?? Date.now;
  const now = clock();
  await loadInReach(env, installId, p, "all");
  const t0 = clock();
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
  const latencyMs = Math.max(1, clock() - t0);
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

export async function runDomainCheck(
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
      detail: { action: "diagnostics.domain_check" },
    }).catch(() => {});
    throw new ApiError("forbidden");
  }
  const row = await loadInReach(env, installId, p, "all");
  const tel = await loadTelemetryRow(env, installId);
  const snap = parseStoredSnapshot(tel, row.version);
  const obs = observabilityClient(env, deps);
  const report = await probeDomainBestEffort(
    obs,
    installId,
    snap?.config.emailFromDomain ?? null,
  );
  if (!report) {
    await audit(env, {
      action: "diagnostics.domain_check",
      actor: p,
      outcome: "error",
      code: "unavailable",
      installId,
      ip,
      detail: { reason: "unavailable" },
    }).catch(() => {});
    throw new ApiError("unavailable", "Domain health probe unavailable.");
  }
  await audit(env, {
    action: "diagnostics.domain_check",
    actor: p,
    outcome: "ok",
    installId,
    ip,
    detail: {
      dns: report.dns.status,
      tls: report.tls.status,
      emailDomain: report.emailDomain.status,
    },
  });
  return { status: 200, body: report };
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
      "Reason (4 to 200 characters) and TTL are required.",
      { reason: "invalid_input" },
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

  const obs = observabilityClient(env, deps);
  if (!obs) {
    return refuseImpersonation(
      "unavailable",
      "Could not reach the install to start View as user.",
      { reason: "unbound", targetUserId: userId },
    );
  }

  // Exact strict JSON contract of OA PR #5910 (`SupportAccessRedeemInputSchema`).
  const payload = JSON.stringify({
    userId,
    ...(grantId ? { grantId } : {}),
    operator: (p.email ?? p.label).slice(0, 160),
    reason,
    ttlMinutes,
  });

  let res: AdminObservabilityRpcResponse;
  try {
    res = await withTimeout(
      obs.redeemSupportAccess(installId, payload),
      IMPERSONATION_TIMEOUT_MS,
    );
  } catch {
    return refuseImpersonation(
      "unavailable",
      "Could not reach the install to start View as user.",
      { reason: "rpc_error", targetUserId: userId },
    );
  }

  if (res.status === 403) {
    return refuseImpersonation(
      "forbidden",
      "This member has not allowed support access.",
      { reason: "no_support_access_grant", targetUserId: userId },
    );
  }
  if (res.status === 404 || res.status === 405 || res.status === 501) {
    return refuseImpersonation(
      "unavailable",
      "This install version does not support View as user.",
      { reason: "unsupported_version", targetUserId: userId },
    );
  }
  if (res.status !== 200 && res.status !== 201) {
    return refuseImpersonation(
      "unavailable",
      "Install refused to start View as user.",
      { reason: `http_${res.status}`, targetUserId: userId },
    );
  }

  let out: unknown = null;
  try {
    out = JSON.parse(res.body);
  } catch {
    out = null;
  }
  const redeemed = parseSupportAccessRedeemResponse(
    out,
    row.app_host,
    ttlMinutes,
    now,
  );
  if (!redeemed) {
    return refuseImpersonation(
      "unavailable",
      "Install returned an invalid View as user handoff.",
      { reason: "invalid_handoff", targetUserId: userId },
    );
  }

  await audit(env, {
    action: "impersonation.start",
    actor: p,
    outcome: "ok",
    installId,
    ip,
    detail: {
      reason,
      ttlMinutes,
      targetUserId: redeemed.userId,
      grantId: redeemed.grantId,
      sessionId: redeemed.impersonationSid,
    },
  });

  return {
    status: 200,
    body: {
      handoffUrl: redeemed.handoffUrl,
      expiresAt: redeemed.expiresAt,
      handoffExpiresAt: redeemed.handoffExpiresAt,
      sessionId: redeemed.impersonationSid,
      grantId: redeemed.grantId,
      readOnly: true as const,
    },
  };
}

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
  if (!INSTALL_ID_RE.test(req.installId)) {
    throw new ApiError("not_found", "Install not found.");
  }
  if (req.method === "GET" && req.sub === "telemetry") {
    return getInstallTelemetry(env, p, req.installId, ip, deps);
  }
  if (req.method === "POST" && req.sub === "telemetry/refresh") {
    return refreshInstallTelemetry(env, p, req.installId, ip, deps);
  }
  if (req.method === "POST" && req.sub === "diagnostics/broker-check") {
    return runBrokerCheck(env, p, req.installId, ip, deps);
  }
  if (req.method === "POST" && req.sub === "diagnostics/domain-check") {
    return runDomainCheck(env, p, req.installId, ip, deps);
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
