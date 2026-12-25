import type { InstallTelemetrySnapshot } from "@oa/provision/telemetry";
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

export function fixtureTelemetrySnapshot(
  now: number,
  over: Partial<InstallTelemetrySnapshot> = {},
): InstallTelemetrySnapshot {
  return {
    schemaVersion: 1,
    version: "0.658.0",
    collectedAt: now,
    overview: {
      lastActiveAt: now - 12 * 60_000,
      creators30d: 18,
      membersTotal: 25,
      artifactsTotal: 1284,
      storageBytes: 4_200_000_000,
      errors24h: 3,
      aiCreditsUsedPct: 62,
    },
    features: {
      flags: [
        {
          key: "spaces.enabled",
          enabled: true,
          rule: "tier in Team, Business",
        },
        { key: "onboarding.desktop-first", enabled: false, rule: "default" },
        {
          key: "memory.context-bootstrap",
          enabled: true,
          rule: "install.host match",
        },
      ],
      settings: {
        publicSharing: false,
        anonymousComments: false,
        joinByDomain: true,
        trashRetentionDays: 30,
      },
      connections: {
        connectorsConnected: 3,
        connectorsFailing: 0,
        byokKeysSet: 1,
        busAgents: 12,
        busNamespaces: 2,
      },
      billing: {
        seats: 25,
      },
    },
    usage: {
      members: 25,
      creators30d: 18,
      viewersOnly30d: 5,
      counts: {
        artifactsCreated: { d7: 96, d30: 402, allTime: 1284 },
        versionsPublished: { d7: 311, d30: 1377, allTime: 4906 },
        comments: { d7: 148, d30: 590, allTime: 2113 },
        asksAnswered: { d7: 22, d30: 87, allTime: 240 },
        activeAgents: { d7: 9, d30: 14, allTime: 31 },
      },
      sparklines: {
        publishes30d: series(1),
        publishes30dTotal: 1377,
        activeMembers30d: series(3),
        activeMembers30dTotal: 18,
        agentSessions30d: series(5),
        agentSessions30dTotal: 642,
      },
      aiCredits: {
        searchAndAnswers: 3900,
        autoFiling: 1500,
        memory: 800,
        remaining: 3800,
      },
    },
    storage: {
      databaseBytes: 212_000_000,
      filesBytes: 3_900_000_000,
      vectorsCount: 18412,
      trashItems: 44,
      trashBytes: 118_000_000,
      databaseRows: {
        artifacts: 1284,
        versions: 4906,
        comments: 2113,
        auditEvents: 38021,
      },
      searchIndex: {
        vectors: 18412,
        dimensions: 1024,
        waitingToIndex: 0,
        lastIndexedAt: now - 4 * 60_000,
      },
      trash: {
        items: 44,
        bytes: 118_000_000,
        purgedAfterDays: 30,
        nextPurgeAt: now + 13 * 3_600_000,
      },
      fileBytesByType: {
        html: 1_900_000_000,
        images: 1_300_000_000,
        pdf: 520_000_000,
        other: 190_000_000,
      },
    },
    diagnostics: {
      dnsStatus: "ok",
      tlsValidUntil: Date.UTC(2027, 2, 2),
      emailDomainVerified: false,
      errorsByCode: [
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
    version: "0.658.0",
    servingMode: "serving",
    topology: "dedicated",
    availability: { status: "ok", version: "0.658.0" },
    collectedAt: now,
    refreshCooldownSeconds: 0,
    billing: { tier: "business", status: "active", seats: 25 },
    links: {
      quonfigUrl: `https://quonfig.com/flags?env=staging&install=${installId}`,
      stripeUrl: `https://dashboard.stripe.com/test/search?query=${installId}`,
      settingsUrl: `https://${installId}.open-artifacts-staging.app/settings`,
    },
    snapshot: snap,
    supportAccess: {
      available: true,
      members: [
        {
          userId: "u_maria",
          label: "m•••@acme.example",
          grantId: "g_support_1",
          allowed: true,
          allowedUntil: now + 24 * 3_600_000,
        },
        {
          userId: "u_james",
          label: "j•••@acme.example",
          grantId: null,
          allowed: false,
          allowedUntil: null,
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
      "*/api/v1/installs/:id/impersonation/start",
      async ({ params }) => {
        const id = String(params.id);
        const out: ImpersonationStartResult = {
          handoffUrl: `https://${id}.open-artifacts-staging.app/support-session/handoff?token=mock`,
          expiresAt: nowFn() + 15 * 60_000,
          sessionId: "imp_mock_1",
          readOnly: true,
        };
        return HttpResponse.json(out);
      },
    ),
  ];
  return { handlers };
}
