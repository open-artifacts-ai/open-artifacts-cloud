import type {
  DomainHealthReport,
  InstallTelemetrySnapshot,
} from "@oa/provision/telemetry";
import { HttpResponse, http } from "msw";
import type {
  BrokerCheckResult,
  ImpersonationStartResult,
  InstallTelemetryResponse,
} from "../api/observability";

const series = (s: number) =>
  Array.from({ length: 30 }, (_, i) =>
    Math.round(8 + 6 * Math.sin(i / 3 + s) + ((i * 7 + s * 5) % 9)),
  );

export function fixtureDomainHealth(
  installId: string,
  now: number,
  over: Partial<DomainHealthReport> = {},
): DomainHealthReport {
  return {
    checkedAt: now,
    dns: {
      status: "ok",
      detail: "Correct",
      domain: `${installId}.open-artifacts-staging.app`,
    },
    tls: {
      status: "ok",
      detail: "Active",
      domain: `${installId}.open-artifacts-staging.app`,
      validUntil: Date.UTC(2027, 2, 2),
    },
    emailDomain: {
      status: "degraded",
      detail: "Not verified",
      domain: "mail.acme.example",
    },
    ...over,
  };
}

export function fixtureTelemetrySnapshot(
  now: number,
  over: Partial<InstallTelemetrySnapshot> = {},
): InstallTelemetrySnapshot {
  return {
    schemaVersion: 1,
    collectedAt: now,
    version: "0.659.0",
    plan: "paid",
    hosted: true,
    tier: "business",
    lastActiveAt: now - 12 * 60_000,
    members: {
      total: 25,
      active: 23,
      suspended: 1,
      guests: 1,
      creatorsThisMonth: 18,
      creators30d: 18,
      viewersOnly30d: 5,
      active30d: 23,
    },
    content: {
      artifactsTotal: 1284,
      artifactsLive: 1240,
      artifactsInTrash: 44,
      artifacts7d: 96,
      artifacts30d: 402,
      versionsTotal: 4906,
      versions7d: 311,
      versions30d: 1377,
      commentsTotal: 2113,
      comments7d: 148,
      comments30d: 590,
      asksTotal: 280,
      asksAnsweredTotal: 240,
      asksAnswered7d: 22,
      asksAnswered30d: 87,
      auditEventsTotal: 38021,
      spacesShared: 4,
      foldersTotal: 36,
    },
    agents: {
      active7d: 9,
      active30d: 14,
      activeAllTime: 31,
      busMachinesTotal: 12,
      busMachinesActive: 9,
      oauthGrantsActive: 14,
      patsActive: 5,
      streamKeysActive: 2,
    },
    storage: {
      storedBytesTotal: 3_900_000_000,
      trashBytesTotal: 118_000_000,
      trashItemCount: 44,
      trashRetentionDays: 30,
      nextPurgeAt: now + 13 * 3_600_000,
      byFormat: {
        html: { count: 620, bytes: 1_900_000_000 },
        image: { count: 410, bytes: 1_300_000_000 },
        pdf: { count: 140, bytes: 520_000_000 },
        markdown: { count: 114, bytes: 180_000_000 },
      },
      sqlitePageCount: 51758,
      sqlitePageSize: 4096,
      sqliteBytes: 212_000_000,
      vectorCount: 18412,
      vectorDimensions: 768,
      vectorPendingCount: 0,
      lastIndexedAt: now - 4 * 60_000,
    },
    config: {
      defaultVisibility: "team",
      publicSharingEnabled: false,
      anonymousCommentsEnabled: false,
      domainJoinEnabled: true,
      outsideSharingEnabled: false,
      directoryMode: "sync_google",
      directoryStatus: "ok",
      emailEnabled: true,
      emailFromDomain: "mail.acme.example",
      byokConfiguredCount: 1,
      connectorsCount: 3,
      flags: {
        "spaces.enabled": { enabled: true, source: "rollout" },
        "onboarding.desktop-first": { enabled: false, source: "default" },
        "memory.context-bootstrap": { enabled: true, source: "operator" },
      },
    },
    aiCredits: {
      configured: true,
      balanceCents: 3800,
      monthlyLimitCents: 10000,
      used30dCents: 6200,
      byFeature: [
        { feature: "assistant", used30dCents: 3900, turns30d: 140 },
        { feature: "capture", used30dCents: 1500, turns30d: 52 },
        { feature: "memory", used30dCents: 800, turns30d: 28 },
      ],
    },
    errors: {
      total24h: 3,
      total7d: 15,
      byCode: [
        {
          code: "upload_too_large",
          count24h: 2,
          count7d: 11,
          lastSeenAt: now - 19 * 60_000,
        },
        {
          code: "rate_limited",
          count24h: 1,
          count7d: 4,
          lastSeenAt: now - 348 * 60_000,
        },
      ],
    },
    sparklines30d: {
      publishes: series(1),
      activeMembers: series(3),
      agentActivity: series(5),
    },
    supportAccess: {
      enabled: true,
      activeGrantCount: 1,
      liveSessionCount: 0,
      grants: [
        {
          grantId: "g_support_1",
          userId: "u_maria123",
          status: "active",
          createdAt: now - 30 * 60_000,
          expiresAt: now + 24 * 3_600_000,
          impersonationExpiresAt: null,
        },
      ],
      members: [],
    },
    ...over,
  };
}

export function fixtureTelemetryResponse(
  installId: string,
  now: number,
  over: Partial<InstallTelemetryResponse> = {},
): InstallTelemetryResponse {
  const snap = fixtureTelemetrySnapshot(now);
  return {
    installId,
    state: "active",
    version: "0.659.0",
    servingMode: "serving",
    topology: "dedicated",
    availability: { status: "ok", version: "0.659.0" },
    collectedAt: now,
    refreshCooldownSeconds: 0,
    billing: { tier: "business", status: "active", seats: 23 },
    links: {
      quonfigUrl: `https://quonfig.com/flags?env=staging&install=${installId}`,
      stripeUrl: `https://dashboard.stripe.com/test/search?query=${installId}`,
      settingsUrl: `https://${installId}.open-artifacts-staging.app/settings`,
    },
    domainHealth: fixtureDomainHealth(installId, now),
    snapshot: snap,
    supportAccess: {
      available: true,
      enabled: true,
      members: [
        {
          userId: "u_maria123",
          label: "m•••@acme.example",
          role: "owner",
          grantId: "g_support_1",
          status: "active",
          allowed: true,
          allowedUntil: now + 24 * 3_600_000,
          impersonationExpiresAt: null,
        },
        {
          userId: "u_james456",
          label: "j•••@acme.example",
          role: "member",
          grantId: null,
          status: "none",
          allowed: false,
          allowedUntil: null,
          impersonationExpiresAt: null,
        },
      ],
    },
    ...over,
  };
}

export function createObservabilityMock(opts: { now?: () => number } = {}) {
  const nowFn = opts.now ?? (() => Date.UTC(2026, 11, 25, 14, 0));
  const handlers = [
    http.get("*/api/v1/installs/:id/telemetry", ({ params }) => {
      const id = String(params.id);
      return HttpResponse.json(fixtureTelemetryResponse(id, nowFn()));
    }),
    http.post("*/api/v1/installs/:id/telemetry/refresh", ({ params }) => {
      const id = String(params.id);
      return HttpResponse.json(
        fixtureTelemetryResponse(id, nowFn(), { refreshCooldownSeconds: 60 }),
      );
    }),
    http.post("*/api/v1/installs/:id/diagnostics/broker-check", () => {
      const out: BrokerCheckResult = {
        reachable: true,
        latencyMs: 84,
        checkedAt: nowFn(),
        status: "ok",
      };
      return HttpResponse.json(out);
    }),
    http.post(
      "*/api/v1/installs/:id/diagnostics/domain-check",
      ({ params }) => {
        const id = String(params.id);
        return HttpResponse.json(fixtureDomainHealth(id, nowFn()));
      },
    ),
    http.post(
      "*/api/v1/installs/:id/impersonation/start",
      async ({ params }) => {
        const id = String(params.id);
        const now = nowFn();
        const out: ImpersonationStartResult = {
          handoffUrl: `https://${id}.open-artifacts-staging.app/auth/support-access/redeem?code=mock_code`,
          expiresAt: now + 15 * 60_000,
          handoffExpiresAt: now + 60_000,
          sessionId: "imp_mock_1",
          grantId: "g_support_1",
          readOnly: true,
        };
        return HttpResponse.json(out);
      },
    ),
  ];
  return { handlers };
}
