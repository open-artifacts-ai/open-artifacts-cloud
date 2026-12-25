// Metadata-only install observability contract and strict sanitizer (cloud #1132).
// Zero external dependencies so apps/scheduler stays zod-free and under 1 MB.
//
// Privacy invariant: ONLY counts, bytes, booleans, enums, semver versions,
// timestamps, flag keys/rule labels, and error codes are accepted. Customer
// content (titles, bodies, comments, Memory text, emails, tokens) is never
// accepted or stored in platform-db.

export const TELEMETRY_SNAPSHOT_PATH = "/api/v1/internal/telemetry";
export const SUPPORT_ACCESS_LIST_PATH = "/api/v1/internal/support-access";
export const IMPERSONATION_START_PATH = "/api/v1/internal/impersonation/start";

export const OPERATOR_SIG_HEADERS = {
  installId: "x-oa-install-id",
  timestamp: "x-oa-operator-timestamp",
  nonce: "x-oa-operator-nonce",
  signature: "x-oa-operator-signature",
} as const;

export const TELEMETRY_GATE_KEY = "telemetry_gate";
export const TELEMETRY_ROUND_KEY = "telemetry_round";
export const TELEMETRY_INTERVAL_MS = 60 * 60_000;

export type TelemetryStatus = "ok" | "unavailable" | "error";
export type CheckStatus = "ok" | "warning" | "failing" | "unknown";

export interface TelemetryWindowCount {
  d7: number;
  d30: number;
  allTime: number;
}

export interface TelemetryFlagEntry {
  key: string;
  enabled: boolean;
  rule: string;
}

export interface TelemetryErrorCodeEntry {
  code: string;
  count24h: number;
  count7d: number;
  lastSeenAt: number | null;
}

export interface InstallTelemetrySnapshot {
  schemaVersion: 1;
  version: string | null;
  collectedAt: number;
  overview: {
    lastActiveAt: number | null;
    creators30d: number;
    membersTotal: number;
    artifactsTotal: number;
    storageBytes: number;
    errors24h: number;
    aiCreditsUsedPct: number | null;
  };
  features: {
    flags: TelemetryFlagEntry[];
    settings: {
      publicSharing: boolean;
      anonymousComments: boolean;
      joinByDomain: boolean;
      trashRetentionDays: number;
    };
    connections: {
      connectorsConnected: number;
      connectorsFailing: number;
      byokKeysSet: number;
      busAgents: number;
      busNamespaces: number;
    };
    billing: {
      seats: number | null;
    };
  };
  usage: {
    members: number;
    creators30d: number;
    viewersOnly30d: number;
    counts: {
      artifactsCreated: TelemetryWindowCount;
      versionsPublished: TelemetryWindowCount;
      comments: TelemetryWindowCount;
      asksAnswered: TelemetryWindowCount;
      activeAgents: TelemetryWindowCount;
    };
    sparklines: {
      publishes30d: number[];
      publishes30dTotal: number;
      activeMembers30d: number[];
      activeMembers30dTotal: number;
      agentSessions30d: number[];
      agentSessions30dTotal: number;
    };
    aiCredits: {
      searchAndAnswers: number;
      autoFiling: number;
      memory: number;
      remaining: number;
    } | null;
  };
  storage: {
    databaseBytes: number;
    filesBytes: number;
    vectorsCount: number;
    trashItems: number;
    trashBytes: number;
    databaseRows: {
      artifacts: number;
      versions: number;
      comments: number;
      auditEvents: number;
    };
    searchIndex: {
      vectors: number;
      dimensions: number;
      waitingToIndex: number;
      lastIndexedAt: number | null;
    };
    trash: {
      items: number;
      bytes: number;
      purgedAfterDays: number;
      nextPurgeAt: number | null;
    };
    fileBytesByType: {
      html: number;
      images: number;
      pdf: number;
      other: number;
    };
  };
  diagnostics: {
    dnsStatus: CheckStatus;
    tlsValidUntil: number | null;
    emailDomainVerified: boolean | null;
    errorsByCode: TelemetryErrorCodeEntry[];
  };
}

export interface FleetTelemetrySummary {
  lastActiveAt: number | null;
  creators30d: number | null;
  storageBytes: number | null;
}

const SEMVER_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const FLAG_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const RULE_RE = /^[A-Za-z0-9 .,_:-]{1,64}$/;
const ERROR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const CHECK_STATUSES = new Set<CheckStatus>([
  "ok",
  "warning",
  "failing",
  "unknown",
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const nnInt = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0
    ? Math.floor(v)
    : fallback;

const optNnInt = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;

const optEpochMs = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v < 10_000_000_000_000
    ? Math.floor(v)
    : null;

const optPct = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100
    ? Math.round(v)
    : null;

const bool = (v: unknown, fallback = false): boolean =>
  typeof v === "boolean" ? v : fallback;

const optBool = (v: unknown): boolean | null =>
  typeof v === "boolean" ? v : null;

const optVersion = (v: unknown): string | null =>
  typeof v === "string" && SEMVER_RE.test(v) ? v : null;

const checkStatus = (v: unknown): CheckStatus =>
  typeof v === "string" && CHECK_STATUSES.has(v as CheckStatus)
    ? (v as CheckStatus)
    : "unknown";

const windowCount = (v: unknown): TelemetryWindowCount => {
  const o = isObj(v) ? v : {};
  return {
    d7: nnInt(o.d7),
    d30: nnInt(o.d30),
    allTime: nnInt(o.allTime),
  };
};

const intSeries = (v: unknown, maxLen = 30): number[] =>
  Array.isArray(v) ? v.slice(0, maxLen).map((x) => nnInt(x)) : [];

const sanitizeFlags = (v: unknown): TelemetryFlagEntry[] => {
  if (!Array.isArray(v)) return [];
  const out: TelemetryFlagEntry[] = [];
  for (const item of v.slice(0, 100)) {
    if (!isObj(item)) continue;
    if (typeof item.key !== "string" || !FLAG_KEY_RE.test(item.key)) continue;
    if (typeof item.enabled !== "boolean") continue;
    const rawRule = typeof item.rule === "string" ? item.rule.trim() : "";
    const rule =
      rawRule && !rawRule.includes("@") && RULE_RE.test(rawRule)
        ? rawRule
        : "default";
    out.push({ key: item.key, enabled: item.enabled, rule });
  }
  return out;
};

const sanitizeErrors = (v: unknown): TelemetryErrorCodeEntry[] => {
  if (!Array.isArray(v)) return [];
  const out: TelemetryErrorCodeEntry[] = [];
  for (const item of v.slice(0, 50)) {
    if (!isObj(item)) continue;
    if (typeof item.code !== "string" || !ERROR_CODE_RE.test(item.code))
      continue;
    out.push({
      code: item.code,
      count24h: nnInt(item.count24h),
      count7d: nnInt(item.count7d),
      lastSeenAt: optEpochMs(item.lastSeenAt),
    });
  }
  return out;
};

/**
 * Strictly validates and reconstructs a metadata-only telemetry snapshot.
 * Drops every unknown field so customer content, emails, or tokens can never
 * enter platform-db or admin UI. Returns null if the top-level payload is not
 * a valid v1 snapshot object.
 */
export function parseTelemetrySnapshot(
  raw: unknown,
  now: number,
  fallbackVersion: string | null = null,
): InstallTelemetrySnapshot | null {
  if (!isObj(raw)) return null;
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) return null;
  // Require at least one recognized section so arbitrary JSON (e.g. HTML error
  // pages or unrelated endpoints) never parses as a valid snapshot.
  if (
    !isObj(raw.overview) &&
    !isObj(raw.usage) &&
    !isObj(raw.storage) &&
    !isObj(raw.features) &&
    !isObj(raw.diagnostics)
  )
    return null;

  const ov = isObj(raw.overview) ? raw.overview : {};
  const ft = isObj(raw.features) ? raw.features : {};
  const ftSet = isObj(ft.settings) ? ft.settings : {};
  const ftConn = isObj(ft.connections) ? ft.connections : {};
  const ftBill = isObj(ft.billing) ? ft.billing : {};
  const us = isObj(raw.usage) ? raw.usage : {};
  const usCnt = isObj(us.counts) ? us.counts : {};
  const usSp = isObj(us.sparklines) ? us.sparklines : {};
  const usAi = isObj(us.aiCredits) ? us.aiCredits : null;
  const st = isObj(raw.storage) ? raw.storage : {};
  const stRows = isObj(st.databaseRows) ? st.databaseRows : {};
  const stIdx = isObj(st.searchIndex) ? st.searchIndex : {};
  const stTr = isObj(st.trash) ? st.trash : {};
  const stTypes = isObj(st.fileBytesByType) ? st.fileBytesByType : {};
  const dg = isObj(raw.diagnostics) ? raw.diagnostics : {};

  const membersTotal = nnInt(ov.membersTotal, nnInt(us.members));
  const creators30d = nnInt(ov.creators30d, nnInt(us.creators30d));
  const databaseBytes = nnInt(st.databaseBytes);
  const filesBytes = nnInt(st.filesBytes);
  const storageBytes = nnInt(ov.storageBytes, databaseBytes + filesBytes);
  const artifactsTotal = nnInt(
    ov.artifactsTotal,
    nnInt(
      stRows.artifacts,
      nnInt(isObj(usCnt.artifactsCreated) ? usCnt.artifactsCreated.allTime : 0),
    ),
  );
  const errorsByCode = sanitizeErrors(dg.errorsByCode);
  const errors24h = nnInt(
    ov.errors24h,
    errorsByCode.reduce((acc, e) => acc + e.count24h, 0),
  );

  const publishes30d = intSeries(usSp.publishes30d);
  const activeMembers30d = intSeries(usSp.activeMembers30d);
  const agentSessions30d = intSeries(usSp.agentSessions30d);

  const aiCredits = usAi
    ? {
        searchAndAnswers: nnInt(usAi.searchAndAnswers),
        autoFiling: nnInt(usAi.autoFiling),
        memory: nnInt(usAi.memory),
        remaining: nnInt(usAi.remaining),
      }
    : null;
  let aiCreditsUsedPct = optPct(ov.aiCreditsUsedPct);
  if (aiCreditsUsedPct === null && aiCredits) {
    const used =
      aiCredits.searchAndAnswers + aiCredits.autoFiling + aiCredits.memory;
    const total = used + aiCredits.remaining;
    if (total > 0) aiCreditsUsedPct = Math.round((used / total) * 100);
  }

  return {
    schemaVersion: 1,
    version: optVersion(raw.version) ?? optVersion(fallbackVersion),
    collectedAt: optEpochMs(raw.collectedAt) ?? now,
    overview: {
      lastActiveAt: optEpochMs(ov.lastActiveAt),
      creators30d,
      membersTotal,
      artifactsTotal,
      storageBytes,
      errors24h,
      aiCreditsUsedPct,
    },
    features: {
      flags: sanitizeFlags(ft.flags),
      settings: {
        publicSharing: bool(ftSet.publicSharing),
        anonymousComments: bool(ftSet.anonymousComments),
        joinByDomain: bool(ftSet.joinByDomain),
        trashRetentionDays: nnInt(ftSet.trashRetentionDays, 30),
      },
      connections: {
        connectorsConnected: nnInt(ftConn.connectorsConnected),
        connectorsFailing: nnInt(ftConn.connectorsFailing),
        byokKeysSet: nnInt(ftConn.byokKeysSet),
        busAgents: nnInt(ftConn.busAgents),
        busNamespaces: nnInt(ftConn.busNamespaces),
      },
      billing: {
        seats: optNnInt(ftBill.seats),
      },
    },
    usage: {
      members: nnInt(us.members, membersTotal),
      creators30d,
      viewersOnly30d: nnInt(us.viewersOnly30d),
      counts: {
        artifactsCreated: windowCount(usCnt.artifactsCreated),
        versionsPublished: windowCount(usCnt.versionsPublished),
        comments: windowCount(usCnt.comments),
        asksAnswered: windowCount(usCnt.asksAnswered),
        activeAgents: windowCount(usCnt.activeAgents),
      },
      sparklines: {
        publishes30d,
        publishes30dTotal: nnInt(
          usSp.publishes30dTotal,
          publishes30d.reduce((a, b) => a + b, 0),
        ),
        activeMembers30d,
        activeMembers30dTotal: nnInt(usSp.activeMembers30dTotal, creators30d),
        agentSessions30d,
        agentSessions30dTotal: nnInt(
          usSp.agentSessions30dTotal,
          agentSessions30d.reduce((a, b) => a + b, 0),
        ),
      },
      aiCredits,
    },
    storage: {
      databaseBytes,
      filesBytes,
      vectorsCount: nnInt(st.vectorsCount, nnInt(stIdx.vectors)),
      trashItems: nnInt(st.trashItems, nnInt(stTr.items)),
      trashBytes: nnInt(st.trashBytes, nnInt(stTr.bytes)),
      databaseRows: {
        artifacts: nnInt(stRows.artifacts, artifactsTotal),
        versions: nnInt(stRows.versions),
        comments: nnInt(stRows.comments),
        auditEvents: nnInt(stRows.auditEvents),
      },
      searchIndex: {
        vectors: nnInt(stIdx.vectors, nnInt(st.vectorsCount)),
        dimensions: nnInt(stIdx.dimensions, 1024),
        waitingToIndex: nnInt(stIdx.waitingToIndex),
        lastIndexedAt: optEpochMs(stIdx.lastIndexedAt),
      },
      trash: {
        items: nnInt(stTr.items, nnInt(st.trashItems)),
        bytes: nnInt(stTr.bytes, nnInt(st.trashBytes)),
        purgedAfterDays: nnInt(
          stTr.purgedAfterDays,
          nnInt(ftSet.trashRetentionDays, 30),
        ),
        nextPurgeAt: optEpochMs(stTr.nextPurgeAt),
      },
      fileBytesByType: {
        html: nnInt(stTypes.html),
        images: nnInt(stTypes.images),
        pdf: nnInt(stTypes.pdf),
        other: nnInt(stTypes.other),
      },
    },
    diagnostics: {
      dnsStatus: checkStatus(dg.dnsStatus),
      tlsValidUntil: optEpochMs(dg.tlsValidUntil),
      emailDomainVerified: optBool(dg.emailDomainVerified),
      errorsByCode,
    },
  };
}

/**
 * Masks an email address for support access displays: `m•••@acme.example`.
 * Non-email values degrade to a short anonymized label.
 */
export function maskEmail(raw: string): string {
  const s = raw.trim().toLowerCase();
  const at = s.indexOf("@");
  if (at <= 0 || at === s.length - 1) return "member";
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  return `${local[0]}•••@${domain}`;
}

function fromB64Url(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/") + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toB64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * Signs an operator-only internal request to an install using Ed25519
 * (PKCS#8 base64url key, such as ADMIN_BROKER_KEY). Returns headers to attach.
 * Never caches Promises at module scope.
 */
export async function signOperatorRequest(args: {
  pkcs8Base64Url: string;
  method: string;
  path: string;
  installId: string;
  body?: string;
  now?: number;
}): Promise<Record<string, string>> {
  const timestamp = String(args.now ?? Date.now());
  const nonceBytes = crypto.getRandomValues(new Uint8Array(16));
  const nonce = toB64Url(nonceBytes);
  const payload = [
    args.method.toUpperCase(),
    args.path,
    args.installId,
    timestamp,
    nonce,
    args.body ?? "",
  ].join("\n");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    fromB64Url(args.pkcs8Base64Url),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      key,
      new TextEncoder().encode(payload),
    ),
  );
  return {
    [OPERATOR_SIG_HEADERS.installId]: args.installId,
    [OPERATOR_SIG_HEADERS.timestamp]: timestamp,
    [OPERATOR_SIG_HEADERS.nonce]: nonce,
    [OPERATOR_SIG_HEADERS.signature]: toB64Url(sig),
  };
}
