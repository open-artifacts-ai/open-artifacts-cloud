// Metadata-only install observability contract and strict sanitizer (cloud #1132).
// Zero external dependencies so apps/scheduler stays zod-free and under 1 MB.
//
// Wire contract matches OA PR #5910 + Slice 2 (`packages/shared/src/support-access.ts`):
//   GET  /__oa/admin/telemetry
//   POST /__oa/admin/support-access/redeem
//
// Privacy invariant: ONLY counts, bytes, booleans, enums, semver versions,
// timestamps, opaque IDs, flag keys/sources, and error codes are persisted in
// platform-db. `supportAccess.members` (masked emails) is NEVER persisted to
// D1 (`stripTelemetryForStorage`) and is only returned live to sessions with
// the `pii` scope after passing through `maskEmail`.

export const ADMIN_TELEMETRY_PATH = "/__oa/admin/telemetry" as const;
export const ADMIN_SUPPORT_ACCESS_REDEEM_PATH =
  "/__oa/admin/support-access/redeem" as const;

export const TELEMETRY_GATE_KEY = "telemetry_gate";
export const TELEMETRY_ROUND_KEY = "telemetry_round";
export const TELEMETRY_INTERVAL_MS = 60 * 60_000;

export type TelemetryStatus = "ok" | "unavailable" | "error";

export type TelemetryTier = "free" | "solo" | "trial" | "team" | "business";
export type TelemetryPlan = "free" | "paid";
export type TelemetryFlagSource =
  | "operator"
  | "kill"
  | "rollout"
  | "default"
  | "workspace"
  | "off";
export type TelemetryAiFeature = "assistant" | "memory" | "capture" | "other";
export type TelemetryMemberRole = "owner" | "admin" | "member" | "guest";
export type TelemetryGrantStatus = "none" | "active" | "live";

export interface TelemetryFormatBucket {
  count: number;
  bytes: number;
}

export interface TelemetryFlagValue {
  enabled: boolean;
  source: TelemetryFlagSource;
}

export interface TelemetryErrorCodeBucket {
  code: string;
  count24h: number;
  count7d: number;
  lastSeenAt: number | null;
}

export interface TelemetryAiFeatureUsage {
  feature: TelemetryAiFeature;
  used30dCents: number;
  turns30d: number;
}

export interface TelemetrySupportGrant {
  grantId: string;
  userId: string;
  status: "active" | "live";
  createdAt: number;
  expiresAt: number;
  impersonationExpiresAt: number | null;
}

export interface TelemetrySupportMember {
  userId: string;
  maskedEmail: string;
  role: TelemetryMemberRole;
  hasGrant: boolean;
  grantId: string | null;
  grantStatus: TelemetryGrantStatus;
  grantExpiresAt: number | null;
  impersonationExpiresAt: number | null;
}

export interface InstallTelemetrySnapshot {
  schemaVersion: 1;
  collectedAt: number;
  version: string;
  plan: TelemetryPlan;
  hosted: boolean;
  tier: TelemetryTier | null;
  lastActiveAt: number | null;
  members: {
    total: number;
    active: number;
    suspended: number;
    guests: number;
    creatorsThisMonth: number;
    creators30d: number;
    viewersOnly30d: number;
    active30d: number;
  };
  content: {
    artifactsTotal: number;
    artifactsLive: number;
    artifactsInTrash: number;
    artifacts7d: number;
    artifacts30d: number;
    versionsTotal: number;
    versions7d: number;
    versions30d: number;
    commentsTotal: number;
    comments7d: number;
    comments30d: number;
    asksTotal: number;
    asksAnsweredTotal: number;
    asksAnswered7d: number;
    asksAnswered30d: number;
    auditEventsTotal: number;
    spacesShared: number;
    foldersTotal: number;
  };
  agents: {
    active7d: number;
    active30d: number;
    activeAllTime: number;
    busMachinesTotal: number;
    busMachinesActive: number;
    oauthGrantsActive: number;
    patsActive: number;
    streamKeysActive: number;
  };
  storage: {
    storedBytesTotal: number;
    trashBytesTotal: number;
    trashItemCount: number;
    trashRetentionDays: number;
    nextPurgeAt: number | null;
    byFormat: Record<string, TelemetryFormatBucket>;
    sqlitePageCount: number | null;
    sqlitePageSize: number | null;
    sqliteBytes: number | null;
    vectorCount: number;
    vectorDimensions: number | null;
    vectorPendingCount: number;
    lastIndexedAt: number | null;
  };
  config: {
    defaultVisibility: "private" | "team";
    publicSharingEnabled: boolean;
    anonymousCommentsEnabled: boolean;
    domainJoinEnabled: boolean;
    outsideSharingEnabled: boolean;
    directoryMode: "off" | "sync_google" | "sync_frozen";
    directoryStatus: string | null;
    emailEnabled: boolean;
    emailFromDomain: string | null;
    byokConfiguredCount: number;
    connectorsCount: number;
    flags: Record<string, TelemetryFlagValue>;
  };
  aiCredits: {
    configured: boolean;
    balanceCents: number;
    monthlyLimitCents: number | null;
    used30dCents: number;
    byFeature: TelemetryAiFeatureUsage[];
  };
  errors: {
    total24h: number;
    total7d: number;
    byCode: TelemetryErrorCodeBucket[];
  } | null;
  sparklines30d: {
    publishes: number[];
    activeMembers: number[];
    agentActivity: number[];
  };
  supportAccess: {
    enabled: boolean;
    activeGrantCount: number;
    liveSessionCount: number;
    grants: TelemetrySupportGrant[];
    members: TelemetrySupportMember[];
  };
}

export interface TelemetryRollupColumns {
  collectedAt: number;
  sourceVersion: string | null;
  lastActiveAt: number | null;
  creators30d: number;
  storageBytes: number;
  membersTotal: number;
  artifactsTotal: number;
  errors24h: number | null;
  aiCreditsUsedPct: number | null;
}

export interface FleetTelemetrySummary {
  lastActiveAt: number | null;
  creators30d: number | null;
  storageBytes: number | null;
}

export type DomainCheckState =
  | "ok"
  | "pending"
  | "degraded"
  | "error"
  | "not_configured";

export interface DomainCheckItem {
  status: DomainCheckState;
  detail: string;
  domain?: string | null;
  validUntil?: number | null;
}

export interface DomainHealthReport {
  checkedAt: number;
  dns: DomainCheckItem;
  tls: DomainCheckItem;
  emailDomain: DomainCheckItem;
}

export interface AdminObservabilityRpcResponse {
  status: number;
  body: string;
}

export interface AdminObservabilityRpc {
  fetchTelemetry(installId: string): Promise<AdminObservabilityRpcResponse>;
  redeemSupportAccess(
    installId: string,
    bodyJson: string,
  ): Promise<AdminObservabilityRpcResponse>;
  probeDomainHealth(
    installId: string,
    emailFromDomain?: string | null,
  ): Promise<DomainHealthReport>;
}

export interface ParsedSupportAccessRedeem {
  grantId: string;
  userId: string;
  impersonationSid: string;
  expiresAt: number;
  handoffUrl: string;
  handoffExpiresAt: number;
}

const MAX_EPOCH_MS = 10_000_000_000_000;
const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[+-][A-Za-z0-9._-]{1,40})?$/;
const FLAG_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const FORMAT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;
const OPAQUE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DIR_STATUS_RE = /^[A-Za-z0-9 .,_:-]{1,64}$/;
const ERROR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const TIERS = new Set<TelemetryTier>([
  "free",
  "solo",
  "trial",
  "team",
  "business",
]);
const PLANS = new Set<TelemetryPlan>(["free", "paid"]);
const FLAG_SOURCES = new Set<TelemetryFlagSource>([
  "operator",
  "kill",
  "rollout",
  "default",
  "workspace",
  "off",
]);
const VISIBILITIES = new Set<"private" | "team">(["private", "team"]);
const DIR_MODES = new Set<"off" | "sync_google" | "sync_frozen">([
  "off",
  "sync_google",
  "sync_frozen",
]);
const AI_FEATURES = new Set<TelemetryAiFeature>([
  "assistant",
  "memory",
  "capture",
  "other",
]);
const MEMBER_ROLES = new Set<TelemetryMemberRole>([
  "owner",
  "admin",
  "member",
  "guest",
]);
const GRANT_STATUSES = new Set<TelemetryGrantStatus>([
  "none",
  "active",
  "live",
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const strictNnInt = (v: unknown): number | null =>
  typeof v === "number" &&
  Number.isInteger(v) &&
  v >= 0 &&
  v <= Number.MAX_SAFE_INTEGER
    ? v
    : null;

const strictInt = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v)
    ? v
    : null;

const optNnInt = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  return strictNnInt(v);
};

const optInt = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  return strictInt(v);
};

const parseTimestampMs = (v: unknown): number | null => {
  if (typeof v === "number") {
    return Number.isFinite(v) && v > 0 && v < MAX_EPOCH_MS
      ? Math.floor(v)
      : null;
  }
  if (typeof v === "string" && v.length >= 10 && v.length <= 64) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > 0 && ms < MAX_EPOCH_MS) return ms;
  }
  return null;
};

const optTimestampMs = (v: unknown): number | null | "invalid" => {
  if (v === null || v === undefined) return null;
  const ms = parseTimestampMs(v);
  return ms === null ? "invalid" : ms;
};

const parseDomain = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (!s || s.length > 253 || s.includes("@") || !DOMAIN_RE.test(s))
    return null;
  return s;
};

const parseSparkline30 = (v: unknown): number[] | null => {
  if (!Array.isArray(v) || v.length !== 30) return null;
  const out: number[] = [];
  for (const item of v) {
    const n = strictNnInt(item);
    if (n === null) return null;
    out.push(n);
  }
  return out;
};

const parseByFormat = (
  v: unknown,
): Record<string, TelemetryFormatBucket> | null => {
  if (!isObj(v)) return null;
  const out: Record<string, TelemetryFormatBucket> = {};
  let entries = 0;
  for (const [key, val] of Object.entries(v)) {
    if (entries >= 32) break;
    if (!FORMAT_KEY_RE.test(key) || !isObj(val)) continue;
    const count = strictNnInt(val.count);
    const bytes = strictNnInt(val.bytes);
    if (count === null || bytes === null) continue;
    out[key] = { count, bytes };
    entries++;
  }
  return out;
};

const parseFlags = (v: unknown): Record<string, TelemetryFlagValue> | null => {
  if (!isObj(v)) return null;
  const out: Record<string, TelemetryFlagValue> = {};
  let entries = 0;
  for (const [key, val] of Object.entries(v)) {
    if (entries >= 100) break;
    if (!FLAG_KEY_RE.test(key) || !isObj(val)) continue;
    if (typeof val.enabled !== "boolean") continue;
    if (
      typeof val.source !== "string" ||
      !FLAG_SOURCES.has(val.source as TelemetryFlagSource)
    )
      continue;
    out[key] = {
      enabled: val.enabled,
      source: val.source as TelemetryFlagSource,
    };
    entries++;
  }
  return out;
};

const parseAiByFeature = (v: unknown): TelemetryAiFeatureUsage[] => {
  if (!Array.isArray(v)) return [];
  const out: TelemetryAiFeatureUsage[] = [];
  for (const item of v.slice(0, 16)) {
    if (!isObj(item)) continue;
    if (
      typeof item.feature !== "string" ||
      !AI_FEATURES.has(item.feature as TelemetryAiFeature)
    )
      continue;
    const used30dCents = strictNnInt(item.used30dCents);
    const turns30d = strictNnInt(item.turns30d);
    if (used30dCents === null || turns30d === null) continue;
    out.push({
      feature: item.feature as TelemetryAiFeature,
      used30dCents,
      turns30d,
    });
  }
  return out;
};

const parseErrors = (
  v: unknown,
): {
  total24h: number;
  total7d: number;
  byCode: TelemetryErrorCodeBucket[];
} | null => {
  if (v === undefined || v === null) return null;
  if (!isObj(v)) return null;
  const byCode: TelemetryErrorCodeBucket[] = [];
  if (Array.isArray(v.byCode)) {
    for (const item of v.byCode.slice(0, 50)) {
      if (!isObj(item)) continue;
      if (typeof item.code !== "string" || !ERROR_CODE_RE.test(item.code))
        continue;
      const count24h = strictNnInt(item.count24h);
      const count7d = strictNnInt(item.count7d);
      if (count24h === null || count7d === null) continue;
      const rawLastSeen = optTimestampMs(item.lastSeenAt);
      const lastSeenAt = rawLastSeen === "invalid" ? null : rawLastSeen;
      byCode.push({ code: item.code, count24h, count7d, lastSeenAt });
    }
  }
  const sum24 = byCode.reduce((acc, e) => acc + e.count24h, 0);
  const sum7 = byCode.reduce((acc, e) => acc + e.count7d, 0);
  return {
    total24h: strictNnInt(v.total24h) ?? sum24,
    total7d: strictNnInt(v.total7d) ?? sum7,
    byCode,
  };
};

const parseGrants = (v: unknown): TelemetrySupportGrant[] | null => {
  if (!Array.isArray(v)) return null;
  const out: TelemetrySupportGrant[] = [];
  for (const item of v.slice(0, 100)) {
    if (!isObj(item)) continue;
    if (
      typeof item.grantId !== "string" ||
      !OPAQUE_ID_RE.test(item.grantId) ||
      typeof item.userId !== "string" ||
      !OPAQUE_ID_RE.test(item.userId)
    )
      continue;
    if (item.status !== "active" && item.status !== "live") continue;
    const createdAt = parseTimestampMs(item.createdAt);
    const expiresAt = parseTimestampMs(item.expiresAt);
    const impExp = optTimestampMs(item.impersonationExpiresAt);
    if (createdAt === null || expiresAt === null || impExp === "invalid")
      continue;
    out.push({
      grantId: item.grantId,
      userId: item.userId,
      status: item.status,
      createdAt,
      expiresAt,
      impersonationExpiresAt: impExp,
    });
  }
  return out;
};

const parseSupportMembers = (v: unknown): TelemetrySupportMember[] => {
  if (!Array.isArray(v)) return [];
  const out: TelemetrySupportMember[] = [];
  for (const item of v.slice(0, 200)) {
    if (!isObj(item)) continue;
    if (typeof item.userId !== "string" || !OPAQUE_ID_RE.test(item.userId))
      continue;
    if (
      typeof item.role !== "string" ||
      !MEMBER_ROLES.has(item.role as TelemetryMemberRole)
    )
      continue;
    if (typeof item.hasGrant !== "boolean") continue;
    if (
      typeof item.grantStatus !== "string" ||
      !GRANT_STATUSES.has(item.grantStatus as TelemetryGrantStatus)
    )
      continue;
    const grantId =
      typeof item.grantId === "string" && OPAQUE_ID_RE.test(item.grantId)
        ? item.grantId
        : null;
    const grantExpiresAt = optTimestampMs(item.grantExpiresAt);
    const impExp = optTimestampMs(item.impersonationExpiresAt);
    if (grantExpiresAt === "invalid" || impExp === "invalid") continue;
    // Always re-mask through maskEmail() and cap length <= 120 so an unmasked
    // address or arbitrary text can never pass through.
    const maskedEmail =
      typeof item.maskedEmail === "string"
        ? maskEmail(item.maskedEmail.slice(0, 120))
        : "member";
    out.push({
      userId: item.userId,
      maskedEmail,
      role: item.role as TelemetryMemberRole,
      hasGrant: item.hasGrant,
      grantId,
      grantStatus: item.grantStatus as TelemetryGrantStatus,
      grantExpiresAt,
      impersonationExpiresAt: impExp,
    });
  }
  return out;
};

/**
 * Strictly validates and reconstructs OA PR #5910 + Slice 2's metadata-only
 * `AdminTelemetrySnapshot` (schemaVersion 1). Drops every unknown field so
 * customer content, emails, names, or tokens can never enter platform-db or
 * the admin UI. Backward-compatible with OA Slice 1 snapshots (additive fields
 * default cleanly when absent). Returns null on any malformed payload.
 */
export function parseTelemetrySnapshot(
  raw: unknown,
  now: number,
  fallbackVersion: string | null = null,
): InstallTelemetrySnapshot | null {
  if (!isObj(raw)) return null;
  if (raw.schemaVersion !== 1) return null;

  const collectedAt = parseTimestampMs(raw.collectedAt) ?? now;
  const rawVer =
    typeof raw.version === "string" && VERSION_RE.test(raw.version)
      ? raw.version
      : typeof fallbackVersion === "string" && VERSION_RE.test(fallbackVersion)
        ? fallbackVersion
        : null;
  if (!rawVer) return null;

  if (typeof raw.plan !== "string" || !PLANS.has(raw.plan as TelemetryPlan))
    return null;
  if (typeof raw.hosted !== "boolean") return null;

  let tier: TelemetryTier | null = null;
  if (raw.tier !== null && raw.tier !== undefined) {
    if (typeof raw.tier !== "string" || !TIERS.has(raw.tier as TelemetryTier))
      return null;
    tier = raw.tier as TelemetryTier;
  }

  const lastActiveAt = optTimestampMs(raw.lastActiveAt);
  if (lastActiveAt === "invalid") return null;

  if (
    !isObj(raw.members) ||
    !isObj(raw.content) ||
    !isObj(raw.agents) ||
    !isObj(raw.storage) ||
    !isObj(raw.config) ||
    !isObj(raw.aiCredits) ||
    !isObj(raw.sparklines30d) ||
    !isObj(raw.supportAccess)
  )
    return null;

  const m = raw.members;
  const mTotal = strictNnInt(m.total);
  const mActive = strictNnInt(m.active);
  const mSuspended = strictNnInt(m.suspended);
  const mGuests = strictNnInt(m.guests);
  const mCreatorsMonth = strictNnInt(m.creatorsThisMonth);
  const mCreators30d = strictNnInt(m.creators30d);
  const mViewers30d = strictNnInt(m.viewersOnly30d);
  const mActive30d = strictNnInt(m.active30d);
  if (
    mTotal === null ||
    mActive === null ||
    mSuspended === null ||
    mGuests === null ||
    mCreatorsMonth === null ||
    mCreators30d === null ||
    mViewers30d === null ||
    mActive30d === null
  )
    return null;

  const c = raw.content;
  const cArtTotal = strictNnInt(c.artifactsTotal);
  const cArtLive = strictNnInt(c.artifactsLive);
  const cArtTrash = strictNnInt(c.artifactsInTrash);
  const cArt7d = strictNnInt(c.artifacts7d);
  const cArt30d = strictNnInt(c.artifacts30d);
  const cVerTotal = strictNnInt(c.versionsTotal);
  const cVer7d = strictNnInt(c.versions7d);
  const cVer30d = strictNnInt(c.versions30d);
  const cComTotal = strictNnInt(c.commentsTotal);
  const cCom7d = strictNnInt(c.comments7d);
  const cCom30d = strictNnInt(c.comments30d);
  const cAskTotal = strictNnInt(c.asksTotal);
  const cAskAnsTotal = strictNnInt(c.asksAnsweredTotal);
  const cAskAns7d = strictNnInt(c.asksAnswered7d);
  const cAskAns30d = strictNnInt(c.asksAnswered30d);
  const cAuditTotal = strictNnInt(c.auditEventsTotal);
  const cSpacesShared = strictNnInt(c.spacesShared);
  const cFoldersTotal = strictNnInt(c.foldersTotal);
  if (
    cArtTotal === null ||
    cArtLive === null ||
    cArtTrash === null ||
    cArt7d === null ||
    cArt30d === null ||
    cVerTotal === null ||
    cVer7d === null ||
    cVer30d === null ||
    cComTotal === null ||
    cCom7d === null ||
    cCom30d === null ||
    cAskTotal === null ||
    cAskAnsTotal === null ||
    cAskAns7d === null ||
    cAskAns30d === null ||
    cAuditTotal === null ||
    cSpacesShared === null ||
    cFoldersTotal === null
  )
    return null;

  const a = raw.agents;
  const a7d = strictNnInt(a.active7d);
  const a30d = strictNnInt(a.active30d);
  const aAll = strictNnInt(a.activeAllTime);
  const aBusTotal = strictNnInt(a.busMachinesTotal);
  const aBusActive = strictNnInt(a.busMachinesActive);
  const aOauth = strictNnInt(a.oauthGrantsActive);
  const aPats = strictNnInt(a.patsActive);
  const aStream = strictNnInt(a.streamKeysActive);
  if (
    a7d === null ||
    a30d === null ||
    aAll === null ||
    aBusTotal === null ||
    aBusActive === null ||
    aOauth === null ||
    aPats === null ||
    aStream === null
  )
    return null;

  const s = raw.storage;
  const sStored = strictNnInt(s.storedBytesTotal);
  const sTrashBytes = strictNnInt(s.trashBytesTotal);
  const sTrashItems = strictNnInt(s.trashItemCount);
  const sRetention = strictNnInt(s.trashRetentionDays);
  const sNextPurge = optTimestampMs(s.nextPurgeAt);
  const sByFormat = parseByFormat(s.byFormat);
  const sPageCount = optNnInt(s.sqlitePageCount);
  const sPageSize = optNnInt(s.sqlitePageSize);
  const sSqliteBytes = optNnInt(s.sqliteBytes);
  const sVectors = strictNnInt(s.vectorCount);
  const sVectorDimsRaw = optNnInt(s.vectorDimensions);
  const sVectorDims =
    sVectorDimsRaw !== null && sVectorDimsRaw >= 1 ? sVectorDimsRaw : null;
  const sPending = strictNnInt(s.vectorPendingCount);
  const sLastIndexed = optTimestampMs(s.lastIndexedAt);
  if (
    sStored === null ||
    sTrashBytes === null ||
    sTrashItems === null ||
    sRetention === null ||
    sNextPurge === "invalid" ||
    sByFormat === null ||
    sVectors === null ||
    sPending === null ||
    sLastIndexed === "invalid" ||
    (s.vectorDimensions !== null &&
      s.vectorDimensions !== undefined &&
      sVectorDims === null) ||
    (s.sqlitePageCount !== null &&
      s.sqlitePageCount !== undefined &&
      sPageCount === null) ||
    (s.sqlitePageSize !== null &&
      s.sqlitePageSize !== undefined &&
      sPageSize === null) ||
    (s.sqliteBytes !== null &&
      s.sqliteBytes !== undefined &&
      sSqliteBytes === null)
  )
    return null;

  const cfg = raw.config;
  if (
    typeof cfg.defaultVisibility !== "string" ||
    !VISIBILITIES.has(cfg.defaultVisibility as "private" | "team") ||
    typeof cfg.publicSharingEnabled !== "boolean" ||
    typeof cfg.anonymousCommentsEnabled !== "boolean" ||
    typeof cfg.domainJoinEnabled !== "boolean" ||
    typeof cfg.outsideSharingEnabled !== "boolean" ||
    typeof cfg.directoryMode !== "string" ||
    !DIR_MODES.has(
      cfg.directoryMode as "off" | "sync_google" | "sync_frozen",
    ) ||
    typeof cfg.emailEnabled !== "boolean"
  )
    return null;
  const cfgByok = strictNnInt(cfg.byokConfiguredCount);
  const cfgConn = strictNnInt(cfg.connectorsCount);
  const cfgFlags = parseFlags(cfg.flags);
  if (cfgByok === null || cfgConn === null || cfgFlags === null) return null;
  const rawDirStatus =
    typeof cfg.directoryStatus === "string" ? cfg.directoryStatus.trim() : "";
  const directoryStatus =
    rawDirStatus &&
    !rawDirStatus.includes("@") &&
    DIR_STATUS_RE.test(rawDirStatus)
      ? rawDirStatus
      : null;
  const emailFromDomain = parseDomain(cfg.emailFromDomain);

  const ai = raw.aiCredits;
  if (typeof ai.configured !== "boolean") return null;
  const aiBal = strictInt(ai.balanceCents);
  const aiLimit = optInt(ai.monthlyLimitCents);
  const aiUsed = strictNnInt(ai.used30dCents);
  if (
    aiBal === null ||
    aiUsed === null ||
    (ai.monthlyLimitCents !== null &&
      ai.monthlyLimitCents !== undefined &&
      aiLimit === null)
  )
    return null;
  const aiByFeature = parseAiByFeature(ai.byFeature);

  const errors = parseErrors(raw.errors);

  const sp = raw.sparklines30d;
  const spPub = parseSparkline30(sp.publishes);
  const spMem = parseSparkline30(sp.activeMembers);
  const spAgent = parseSparkline30(sp.agentActivity);
  if (!spPub || !spMem || !spAgent) return null;

  const sa = raw.supportAccess;
  if (typeof sa.enabled !== "boolean") return null;
  const saActive = strictNnInt(sa.activeGrantCount);
  const saLive = strictNnInt(sa.liveSessionCount);
  const saGrants = parseGrants(sa.grants);
  if (saActive === null || saLive === null || saGrants === null) return null;
  const saMembers = parseSupportMembers(sa.members);

  return {
    schemaVersion: 1,
    collectedAt,
    version: rawVer,
    plan: raw.plan as TelemetryPlan,
    hosted: raw.hosted,
    tier,
    lastActiveAt,
    members: {
      total: mTotal,
      active: mActive,
      suspended: mSuspended,
      guests: mGuests,
      creatorsThisMonth: mCreatorsMonth,
      creators30d: mCreators30d,
      viewersOnly30d: mViewers30d,
      active30d: mActive30d,
    },
    content: {
      artifactsTotal: cArtTotal,
      artifactsLive: cArtLive,
      artifactsInTrash: cArtTrash,
      artifacts7d: cArt7d,
      artifacts30d: cArt30d,
      versionsTotal: cVerTotal,
      versions7d: cVer7d,
      versions30d: cVer30d,
      commentsTotal: cComTotal,
      comments7d: cCom7d,
      comments30d: cCom30d,
      asksTotal: cAskTotal,
      asksAnsweredTotal: cAskAnsTotal,
      asksAnswered7d: cAskAns7d,
      asksAnswered30d: cAskAns30d,
      auditEventsTotal: cAuditTotal,
      spacesShared: cSpacesShared,
      foldersTotal: cFoldersTotal,
    },
    agents: {
      active7d: a7d,
      active30d: a30d,
      activeAllTime: aAll,
      busMachinesTotal: aBusTotal,
      busMachinesActive: aBusActive,
      oauthGrantsActive: aOauth,
      patsActive: aPats,
      streamKeysActive: aStream,
    },
    storage: {
      storedBytesTotal: sStored,
      trashBytesTotal: sTrashBytes,
      trashItemCount: sTrashItems,
      trashRetentionDays: sRetention,
      nextPurgeAt: sNextPurge,
      byFormat: sByFormat,
      sqlitePageCount: sPageCount,
      sqlitePageSize: sPageSize,
      sqliteBytes: sSqliteBytes,
      vectorCount: sVectors,
      vectorDimensions: sVectorDims,
      vectorPendingCount: sPending,
      lastIndexedAt: sLastIndexed,
    },
    config: {
      defaultVisibility: cfg.defaultVisibility as "private" | "team",
      publicSharingEnabled: cfg.publicSharingEnabled,
      anonymousCommentsEnabled: cfg.anonymousCommentsEnabled,
      domainJoinEnabled: cfg.domainJoinEnabled,
      outsideSharingEnabled: cfg.outsideSharingEnabled,
      directoryMode: cfg.directoryMode as "off" | "sync_google" | "sync_frozen",
      directoryStatus,
      emailEnabled: cfg.emailEnabled,
      emailFromDomain,
      byokConfiguredCount: cfgByok,
      connectorsCount: cfgConn,
      flags: cfgFlags,
    },
    aiCredits: {
      configured: ai.configured,
      balanceCents: aiBal,
      monthlyLimitCents: aiLimit,
      used30dCents: aiUsed,
      byFeature: aiByFeature,
    },
    errors,
    sparklines30d: {
      publishes: spPub,
      activeMembers: spMem,
      agentActivity: spAgent,
    },
    supportAccess: {
      enabled: sa.enabled,
      activeGrantCount: saActive,
      liveSessionCount: saLive,
      grants: saGrants,
      members: saMembers,
    },
  };
}

/**
 * Strips `supportAccess.members` (masked emails) before writing a snapshot to
 * `platform-db` `install_telemetry.snapshot_json`. Enforces the zero-email
 * privacy invariant in `0027_install_telemetry.sql`.
 */
export function stripTelemetryForStorage(
  snap: InstallTelemetrySnapshot,
): InstallTelemetrySnapshot {
  return {
    ...snap,
    supportAccess: {
      ...snap.supportAccess,
      members: [],
    },
  };
}

/**
 * Extracts flat D1 rollup columns for `install_telemetry` from a validated
 * snapshot.
 */
export function telemetryRollupColumns(
  snap: InstallTelemetrySnapshot,
): TelemetryRollupColumns {
  const storageBytes =
    snap.storage.storedBytesTotal + (snap.storage.sqliteBytes ?? 0);
  const aiCreditsUsedPct =
    snap.aiCredits.configured &&
    snap.aiCredits.monthlyLimitCents !== null &&
    snap.aiCredits.monthlyLimitCents > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(
              (snap.aiCredits.used30dCents / snap.aiCredits.monthlyLimitCents) *
                100,
            ),
          ),
        )
      : null;
  return {
    collectedAt: snap.collectedAt,
    sourceVersion: snap.version,
    lastActiveAt: snap.lastActiveAt,
    creators30d: snap.members.creators30d,
    storageBytes,
    membersTotal: snap.members.total,
    artifactsTotal: snap.content.artifactsTotal,
    errors24h: snap.errors ? snap.errors.total24h : null,
    aiCreditsUsedPct,
  };
}

/**
 * Strictly validates OA PR #5910's `SupportAccessRedeemResponse` before
 * returning a handoff URL to an operator. Enforces exact origin, empty URL
 * credentials, exact `/auth/support-access/redeem` pathname, presence of
 * `code` query parameter, and bounded `expiresAt` within `ttlMinutes + 1m`.
 */
export function parseSupportAccessRedeemResponse(
  raw: unknown,
  expectedHost: string,
  ttlMinutes: 15 | 30,
  now: number,
): ParsedSupportAccessRedeem | null {
  if (!isObj(raw)) return null;
  if (
    typeof raw.grantId !== "string" ||
    !OPAQUE_ID_RE.test(raw.grantId) ||
    typeof raw.userId !== "string" ||
    !OPAQUE_ID_RE.test(raw.userId) ||
    typeof raw.impersonationSid !== "string" ||
    !OPAQUE_ID_RE.test(raw.impersonationSid) ||
    typeof raw.handoffUrl !== "string" ||
    raw.handoffUrl.length > 2048
  )
    return null;

  const expiresAt = parseTimestampMs(raw.expiresAt);
  const handoffExpiresAt = parseTimestampMs(raw.handoffExpiresAt);
  if (expiresAt === null || handoffExpiresAt === null) return null;
  if (expiresAt <= now || expiresAt > now + (ttlMinutes + 1) * 60_000)
    return null;
  if (handoffExpiresAt <= now || handoffExpiresAt > now + 5 * 60_000)
    return null;

  let u: URL;
  try {
    u = new URL(raw.handoffUrl);
  } catch {
    return null;
  }
  const code = u.searchParams.get("code");
  if (
    u.protocol !== "https:" ||
    u.username !== "" ||
    u.password !== "" ||
    u.host !== expectedHost ||
    u.pathname !== "/auth/support-access/redeem" ||
    !code ||
    code.length === 0
  )
    return null;

  return {
    grantId: raw.grantId,
    userId: raw.userId,
    impersonationSid: raw.impersonationSid,
    expiresAt,
    handoffUrl: u.toString(),
    handoffExpiresAt,
  };
}

/**
 * Masks an email address: `m•••@acme.example`. Bounds input length, validates
 * the domain portion strictly, and degrades non-email values to `"member"`.
 */
export function maskEmail(raw: string): string {
  const s = raw.trim().slice(0, 120).toLowerCase();
  const at = s.indexOf("@");
  if (at <= 0 || at === s.length - 1) return "member";
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  if (
    !local ||
    !/^[a-z0-9]/.test(local) ||
    !domain ||
    domain.includes("@") ||
    !DOMAIN_RE.test(domain)
  )
    return "member";
  return `${local[0]}•••@${domain}`;
}
