import { describe, expect, it } from "vitest";
import {
  maskEmail,
  OPERATOR_SIG_HEADERS,
  parseTelemetrySnapshot,
  signOperatorRequest,
} from "../src/telemetry.js";

const NOW = Date.UTC(2026, 11, 25, 14, 0);

describe("parseTelemetrySnapshot", () => {
  it("keeps metadata-only counts/bytes/booleans/enums and drops customer content", () => {
    const raw = {
      schemaVersion: 1,
      version: "0.658.0",
      collectedAt: NOW,
      // Injected customer content that must be completely dropped:
      artifactTitles: ["Secret Roadmap"],
      comments: ["Private customer comment"],
      memoryText: "Do not store",
      ownerEmail: "secret@acme.example",
      token: "oat_secret_token",
      overview: {
        lastActiveAt: NOW - 12 * 60_000,
        creators30d: 18,
        membersTotal: 25,
        artifactsTotal: 1284,
        storageBytes: 4_200_000_000,
        errors24h: 3,
        aiCreditsUsedPct: 62,
        leakedBody: "never keep this",
      },
      features: {
        flags: [
          {
            key: "spaces.enabled",
            enabled: true,
            rule: "tier in Team, Business",
          },
          {
            key: "leaked.email.rule",
            enabled: true,
            rule: "email == owner@acme.example",
          },
          {
            key: "INVALID FLAG KEY!",
            enabled: true,
            rule: "default",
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
        billing: { seats: 25 },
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
            lastSeenAt: NOW - 19 * 60_000,
            stackTrace: "Error: secret path",
          },
        ],
      },
    };
    const parsed = parseTelemetrySnapshot(raw, NOW);
    expect(parsed).not.toBeNull();
    const json = JSON.stringify(parsed);
    expect(json).not.toContain("Secret Roadmap");
    expect(json).not.toContain("Private customer comment");
    expect(json).not.toContain("Do not store");
    expect(json).not.toContain("secret@acme.example");
    expect(json).not.toContain("oat_secret_token");
    expect(json).not.toContain("never keep this");
    expect(json).not.toContain("owner@acme.example");
    expect(json).not.toContain("INVALID FLAG KEY");
    expect(json).not.toContain("stackTrace");

    expect(parsed?.overview).toEqual({
      lastActiveAt: NOW - 12 * 60_000,
      creators30d: 18,
      membersTotal: 25,
      artifactsTotal: 1284,
      storageBytes: 4_200_000_000,
      errors24h: 3,
      aiCreditsUsedPct: 62,
    });
    expect(parsed?.features.flags).toEqual([
      { key: "spaces.enabled", enabled: true, rule: "tier in Team, Business" },
      // Rule containing an email is sanitized to "default"
      { key: "leaked.email.rule", enabled: true, rule: "default" },
    ]);
  });

  it("rejects non-object, wrong schemaVersion, or unrecognized payloads", () => {
    expect(parseTelemetrySnapshot(null, NOW)).toBeNull();
    expect(parseTelemetrySnapshot("html", NOW)).toBeNull();
    expect(
      parseTelemetrySnapshot({ schemaVersion: 2, overview: {} }, NOW),
    ).toBeNull();
    expect(parseTelemetrySnapshot({ ok: true }, NOW)).toBeNull();
  });
});

describe("maskEmail", () => {
  it("masks local part and preserves domain", () => {
    expect(maskEmail("maria@acme.example")).toBe("m•••@acme.example");
    expect(maskEmail("  Admin@Example.COM ")).toBe("a•••@example.com");
    expect(maskEmail("not-an-email")).toBe("member");
  });
});

describe("signOperatorRequest", () => {
  it("produces Ed25519 signature headers", async () => {
    const pkcs8 = Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.alloc(32, 7),
    ]).toString("base64url");
    const headers = await signOperatorRequest({
      pkcs8Base64Url: pkcs8,
      method: "GET",
      path: "/api/v1/internal/telemetry",
      installId: "i00000000001",
      now: NOW,
    });
    expect(headers[OPERATOR_SIG_HEADERS.installId]).toBe("i00000000001");
    expect(headers[OPERATOR_SIG_HEADERS.timestamp]).toBe(String(NOW));
    expect(headers[OPERATOR_SIG_HEADERS.nonce]).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(headers[OPERATOR_SIG_HEADERS.signature]).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
