import { describe, expect, it } from "vitest";
import {
  ADMIN_SUPPORT_ACCESS_REDEEM_PATH,
  ADMIN_TELEMETRY_PATH,
  maskEmail,
  parseSupportAccessRedeemResponse,
  parseTelemetrySnapshot,
  telemetryRollupColumns,
} from "../src/telemetry.js";

const NOW = Date.UTC(2026, 11, 25, 14, 0, 0);
const series30 = (v: number) => Array.from({ length: 30 }, () => v);

function validRawSnapshot(over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    collectedAt: new Date(NOW).toISOString(),
    version: "0.659.0",
    plan: "paid",
    hosted: true,
    tier: "business",
    lastActiveAt: new Date(NOW - 12 * 60_000).toISOString(),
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
      byFormat: {
        html: { count: 620, bytes: 1_900_000_000 },
        pdf: { count: 140, bytes: 520_000_000 },
      },
      sqlitePageCount: 51758,
      sqlitePageSize: 4096,
      sqliteBytes: 212_000_000,
      vectorCount: 18412,
      vectorPendingCount: 0,
      lastIndexedAt: new Date(NOW - 4 * 60_000).toISOString(),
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
      byokConfiguredCount: 1,
      connectorsCount: 3,
      flags: {
        "spaces.enabled": { enabled: true, source: "rollout" },
        "INVALID KEY!": { enabled: true, source: "operator" },
      },
    },
    aiCredits: {
      configured: true,
      balanceCents: 3800,
      monthlyLimitCents: 10000,
      used30dCents: 6200,
    },
    sparklines30d: {
      publishes: series30(4),
      activeMembers: series30(2),
      agentActivity: series30(3),
    },
    supportAccess: {
      enabled: true,
      activeGrantCount: 1,
      liveSessionCount: 0,
      grants: [
        {
          grantId: "g_1",
          userId: "u_maria123",
          status: "active",
          createdAt: new Date(NOW - 60_000).toISOString(),
          expiresAt: new Date(NOW + 24 * 3_600_000).toISOString(),
          impersonationExpiresAt: null,
          email: "secret@customer.example",
        },
      ],
    },
    ...over,
  };
}

describe("telemetry contract (OA PR #5910)", () => {
  it("pins exact internal platform paths", () => {
    expect(ADMIN_TELEMETRY_PATH).toBe("/__oa/admin/telemetry");
    expect(ADMIN_SUPPORT_ACCESS_REDEEM_PATH).toBe(
      "/__oa/admin/support-access/redeem",
    );
  });

  it("parses valid OA v1 snapshot and strips all unknown/customer-content fields", () => {
    const raw = validRawSnapshot({
      artifactTitles: ["Secret Roadmap"],
      ownerEmail: "ceo@acme.example",
      secretToken: "oa_pat_secret",
    });
    const parsed = parseTelemetrySnapshot(raw, NOW);
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("expected parsed snapshot");
    expect(parsed?.version).toBe("0.659.0");
    expect(parsed?.collectedAt).toBe(NOW);
    expect(parsed?.lastActiveAt).toBe(NOW - 12 * 60_000);
    expect(parsed?.config.flags).toEqual({
      "spaces.enabled": { enabled: true, source: "rollout" },
    });
    expect(parsed?.supportAccess.grants).toHaveLength(1);
    expect(parsed?.supportAccess.grants[0]).not.toHaveProperty("email");

    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("Secret Roadmap");
    expect(serialized).not.toContain("ceo@acme.example");
    expect(serialized).not.toContain("secret@customer.example");
    expect(serialized).not.toContain("oa_pat_secret");

    // Re-parsing our own serialized snapshot (with numeric epoch timestamps) succeeds.
    expect(parseTelemetrySnapshot(JSON.parse(serialized), NOW)).toEqual(parsed);

    const cols = telemetryRollupColumns(parsed);
    expect(cols).toEqual({
      collectedAt: NOW,
      sourceVersion: "0.659.0",
      lastActiveAt: NOW - 12 * 60_000,
      creators30d: 18,
      storageBytes: 4_112_000_000,
      membersTotal: 25,
      artifactsTotal: 1284,
      errors24h: null,
      aiCreditsUsedPct: 62,
    });
  });

  it("rejects malformed snapshots, wrong schemaVersion, or non-30-day sparklines", () => {
    expect(parseTelemetrySnapshot(null, NOW)).toBeNull();
    expect(parseTelemetrySnapshot({}, NOW)).toBeNull();
    expect(
      parseTelemetrySnapshot(validRawSnapshot({ schemaVersion: 2 }), NOW),
    ).toBeNull();
    expect(
      parseTelemetrySnapshot(
        validRawSnapshot({
          sparklines30d: {
            publishes: [1, 2],
            activeMembers: series30(1),
            agentActivity: series30(1),
          },
        }),
        NOW,
      ),
    ).toBeNull();
  });

  it("strictly validates support-access redeem response handoffUrl and expiry bounds", () => {
    const valid = {
      grantId: "g_1",
      userId: "u_1",
      impersonationSid: "imp_1",
      expiresAt: new Date(NOW + 15 * 60_000).toISOString(),
      handoffUrl:
        "https://acme.open-artifacts-staging.app/auth/support-access/redeem?code=abc123",
      handoffExpiresAt: new Date(NOW + 60_000).toISOString(),
    };
    const ok = parseSupportAccessRedeemResponse(
      valid,
      "acme.open-artifacts-staging.app",
      15,
      NOW,
    );
    expect(ok).toEqual({
      grantId: "g_1",
      userId: "u_1",
      impersonationSid: "imp_1",
      expiresAt: NOW + 15 * 60_000,
      handoffUrl: valid.handoffUrl,
      handoffExpiresAt: NOW + 60_000,
    });

    // Rejects wrong host, embedded userinfo, wrong path, missing code, or out-of-bound TTL.
    for (const bad of [
      {
        ...valid,
        handoffUrl:
          "https://evil.example/auth/support-access/redeem?code=abc123",
      },
      {
        ...valid,
        handoffUrl:
          "https://user:pass@acme.open-artifacts-staging.app/auth/support-access/redeem?code=abc123",
      },
      {
        ...valid,
        handoffUrl: "https://acme.open-artifacts-staging.app/other?code=abc123",
      },
      {
        ...valid,
        handoffUrl:
          "https://acme.open-artifacts-staging.app/auth/support-access/redeem",
      },
      {
        ...valid,
        expiresAt: new Date(NOW + 45 * 60_000).toISOString(),
      },
      {
        ...valid,
        expiresAt: new Date(NOW - 1000).toISOString(),
      },
    ]) {
      expect(
        parseSupportAccessRedeemResponse(
          bad,
          "acme.open-artifacts-staging.app",
          15,
          NOW,
        ),
      ).toBeNull();
    }
  });

  it("masks emails safely and bounds length", () => {
    expect(maskEmail("Maria@Acme.Example")).toBe("m•••@acme.example");
    expect(maskEmail("not-an-email")).toBe("member");
    expect(maskEmail("a@b@c")).toBe("member");
    expect(maskEmail("")).toBe("member");
  });
});
