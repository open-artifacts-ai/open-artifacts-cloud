import { describe, expect, it } from "vitest";
import {
  ADMIN_SUPPORT_ACCESS_REDEEM_PATH,
  ADMIN_TELEMETRY_PATH,
  maskEmail,
  parseSupportAccessRedeemResponse,
  parseTelemetrySnapshot,
  stripTelemetryForStorage,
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
      nextPurgeAt: new Date(NOW + 13 * 3_600_000).toISOString(),
      byFormat: {
        html: { count: 620, bytes: 1_900_000_000 },
        pdf: { count: 140, bytes: 520_000_000 },
      },
      sqlitePageCount: 51758,
      sqlitePageSize: 4096,
      sqliteBytes: 212_000_000,
      vectorCount: 18412,
      vectorDimensions: 768,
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
      emailFromDomain: "mail.acme.example",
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
      byFeature: [
        { feature: "assistant", used30dCents: 3900, turns30d: 120 },
        { feature: "capture", used30dCents: 1500, turns30d: 45 },
        { feature: "memory", used30dCents: 800, turns30d: 30 },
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
          lastSeenAt: new Date(NOW - 19 * 60_000).toISOString(),
        },
        {
          code: "rate_limited",
          count24h: 1,
          count7d: 4,
          lastSeenAt: null,
        },
      ],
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
      members: [
        {
          userId: "u_maria123",
          maskedEmail: "maria@acme.example",
          role: "owner",
          hasGrant: true,
          grantId: "g_1",
          grantStatus: "active",
          grantExpiresAt: new Date(NOW + 24 * 3_600_000).toISOString(),
          impersonationExpiresAt: null,
        },
      ],
    },
    ...over,
  };
}

describe("telemetry contract (OA PR #5910 + Slice 2)", () => {
  it("pins exact internal platform paths", () => {
    expect(ADMIN_TELEMETRY_PATH).toBe("/__oa/admin/telemetry");
    expect(ADMIN_SUPPORT_ACCESS_REDEEM_PATH).toBe(
      "/__oa/admin/support-access/redeem",
    );
  });

  it("parses OA Slice 2 additive fields, re-masks member emails, and strips members before D1 storage", () => {
    const raw = validRawSnapshot({
      artifactTitles: ["Secret Roadmap"],
      ownerEmail: "ceo@acme.example",
      secretToken: "oa_pat_secret",
    });
    const parsed = parseTelemetrySnapshot(raw, NOW);
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("expected parsed snapshot");

    expect(parsed.errors).toEqual({
      total24h: 3,
      total7d: 15,
      byCode: [
        {
          code: "upload_too_large",
          count24h: 2,
          count7d: 11,
          lastSeenAt: NOW - 19 * 60_000,
        },
        {
          code: "rate_limited",
          count24h: 1,
          count7d: 4,
          lastSeenAt: null,
        },
      ],
    });
    expect(parsed.aiCredits.byFeature).toHaveLength(3);
    expect(parsed.storage.vectorDimensions).toBe(768);
    expect(parsed.storage.nextPurgeAt).toBe(NOW + 13 * 3_600_000);
    expect(parsed.config.emailFromDomain).toBe("mail.acme.example");
    // Unmasked email sent by install is forcibly re-masked via maskEmail().
    expect(parsed.supportAccess.members[0]?.maskedEmail).toBe(
      "m•••@acme.example",
    );

    const stored = stripTelemetryForStorage(parsed);
    expect(stored.supportAccess.members).toEqual([]);
    const storedJson = JSON.stringify(stored);
    expect(storedJson).not.toContain("Secret Roadmap");
    expect(storedJson).not.toContain("ceo@acme.example");
    expect(storedJson).not.toContain("secret@customer.example");
    expect(storedJson).not.toContain("m•••@acme.example");
    expect(storedJson).not.toContain("oa_pat_secret");

    expect(parseTelemetrySnapshot(JSON.parse(storedJson), NOW)).toEqual(stored);

    const cols = telemetryRollupColumns(parsed);
    expect(cols).toEqual({
      collectedAt: NOW,
      sourceVersion: "0.659.0",
      lastActiveAt: NOW - 12 * 60_000,
      creators30d: 18,
      storageBytes: 4_112_000_000,
      membersTotal: 25,
      artifactsTotal: 1284,
      errors24h: 3,
      aiCreditsUsedPct: 62,
    });
  });

  it("stays backward-compatible with OA Slice 1 snapshots without inventing defaults", () => {
    const raw = validRawSnapshot();
    const slice1 = {
      ...raw,
      storage: {
        ...raw.storage,
        nextPurgeAt: undefined,
        vectorDimensions: undefined,
      },
      config: { ...raw.config, emailFromDomain: undefined },
      aiCredits: { ...raw.aiCredits, byFeature: undefined },
      errors: undefined,
      supportAccess: { ...raw.supportAccess, members: undefined },
    };
    const parsed = parseTelemetrySnapshot(slice1, NOW);
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("expected parsed slice1 snapshot");
    expect(parsed.errors).toBeNull();
    expect(parsed.aiCredits.byFeature).toEqual([]);
    expect(parsed.storage.nextPurgeAt).toBeNull();
    expect(parsed.storage.vectorDimensions).toBeNull();
    expect(parsed.config.emailFromDomain).toBeNull();
    expect(parsed.supportAccess.members).toEqual([]);
    expect(telemetryRollupColumns(parsed).errors24h).toBeNull();

    // Preserves non-768 vectorDimensions verbatim (e.g. 256).
    const dims256 = parseTelemetrySnapshot(
      validRawSnapshot({
        storage: { ...raw.storage, vectorDimensions: 256 },
      }),
      NOW,
    );
    expect(dims256?.storage.vectorDimensions).toBe(256);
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

  it("masks emails safely, validates domains, and bounds length", () => {
    expect(maskEmail("Maria@Acme.Example")).toBe("m•••@acme.example");
    expect(maskEmail("m***@acme.example")).toBe("m•••@acme.example");
    expect(maskEmail("not-an-email")).toBe("member");
    expect(maskEmail("a@b@c")).toBe("member");
    expect(maskEmail("a@not a domain")).toBe("member");
    expect(maskEmail("")).toBe("member");
  });
});
