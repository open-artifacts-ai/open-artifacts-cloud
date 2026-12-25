import type {
  AdminObservabilityRpc,
  DomainHealthReport,
} from "@oa/provision/telemetry";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/errors.js";
import type { Principal } from "../src/principal.js";
import {
  getInstallTelemetry,
  refreshInstallTelemetry,
  runBrokerCheck,
  runDomainCheck,
  startImpersonation,
} from "../src/routes/observability.js";
import { listInstalls } from "../src/routes/reads.js";
import { APP, fakeEnv, resetDb, seedInstall, tokenP } from "./fakes.js";

const NOW = Date.UTC(2026, 11, 25, 14, 0, 0);
const ID = "iaaaaaaaaaaa";
const series30 = (v: number) => Array.from({ length: 30 }, () => v);

const admin = (over: Partial<Principal> = {}): Principal =>
  ({
    kind: "admin",
    actorKey: "admin:leo@open-artifacts.com",
    label: "leo@open-artifacts.com",
    email: "leo@open-artifacts.com",
    rateKey: "admin:leo",
    authAt: NOW - 2 * 60_000,
    scopes: [],
    sub: "123",
    ...over,
  }) as Principal;

function sampleDomainHealth(): DomainHealthReport {
  return {
    checkedAt: NOW,
    dns: { status: "ok", detail: "Correct", domain: `acme.${APP}` },
    tls: { status: "ok", detail: "Active", domain: `acme.${APP}` },
    emailDomain: {
      status: "degraded",
      detail: "Not verified",
      domain: "mail.acme.example",
    },
  };
}

function sampleSnapshot(now = NOW) {
  return {
    schemaVersion: 1,
    collectedAt: new Date(now).toISOString(),
    version: "0.659.0",
    plan: "paid",
    hosted: true,
    tier: "business",
    lastActiveAt: new Date(now - 5 * 60_000).toISOString(),
    members: {
      total: 12,
      active: 11,
      suspended: 1,
      guests: 0,
      creatorsThisMonth: 7,
      creators30d: 7,
      viewersOnly30d: 3,
      active30d: 10,
    },
    content: {
      artifactsTotal: 250,
      artifactsLive: 245,
      artifactsInTrash: 5,
      artifacts7d: 12,
      artifacts30d: 45,
      versionsTotal: 800,
      versions7d: 30,
      versions30d: 120,
      commentsTotal: 150,
      comments7d: 10,
      comments30d: 40,
      asksTotal: 25,
      asksAnsweredTotal: 20,
      asksAnswered7d: 3,
      asksAnswered30d: 12,
      auditEventsTotal: 4000,
      spacesShared: 2,
      foldersTotal: 15,
    },
    agents: {
      active7d: 3,
      active30d: 5,
      activeAllTime: 9,
      busMachinesTotal: 4,
      busMachinesActive: 3,
      oauthGrantsActive: 6,
      patsActive: 2,
      streamKeysActive: 1,
    },
    storage: {
      storedBytesTotal: 1_500_000_000,
      trashBytesTotal: 12_000_000,
      trashItemCount: 5,
      trashRetentionDays: 30,
      nextPurgeAt: new Date(now + 12 * 3_600_000).toISOString(),
      byFormat: {
        html: { count: 120, bytes: 900_000_000 },
        image: { count: 40, bytes: 600_000_000 },
      },
      sqlitePageCount: 25000,
      sqlitePageSize: 4096,
      sqliteBytes: 100_000_000,
      vectorCount: 5200,
      vectorDimensions: 768,
      vectorPendingCount: 0,
      lastIndexedAt: new Date(now - 60_000).toISOString(),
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
      connectorsCount: 2,
      flags: {
        "spaces.enabled": { enabled: true, source: "rollout" },
      },
    },
    aiCredits: {
      configured: true,
      balanceCents: 4000,
      monthlyLimitCents: 10000,
      used30dCents: 6000,
      byFeature: [
        { feature: "assistant", used30dCents: 3600, turns30d: 80 },
        { feature: "capture", used30dCents: 1600, turns30d: 35 },
        { feature: "memory", used30dCents: 800, turns30d: 20 },
      ],
    },
    errors: {
      total24h: 3,
      total7d: 15,
      byCode: [
        { code: "upload_too_large", count24h: 2, count7d: 11 },
        { code: "rate_limited", count24h: 1, count7d: 4 },
      ],
    },
    sparklines30d: {
      publishes: series30(4),
      activeMembers: series30(2),
      agentActivity: series30(1),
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
          createdAt: new Date(now - 60_000).toISOString(),
          expiresAt: new Date(now + 24 * 3_600_000).toISOString(),
          impersonationExpiresAt: null,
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
          grantExpiresAt: new Date(now + 24 * 3_600_000).toISOString(),
          impersonationExpiresAt: null,
        },
        {
          userId: "u_james456",
          maskedEmail: "j***@acme.example",
          role: "member",
          hasGrant: false,
          grantId: null,
          grantStatus: "none",
          grantExpiresAt: null,
          impersonationExpiresAt: null,
        },
      ],
    },
  };
}

describe("observability routes (cloud #1132)", () => {
  beforeEach(resetDb);

  it("refreshes telemetry, strips supportAccess.members from D1, returns live masked members & domainHealth, and enforces rate limit", async () => {
    const { env } = fakeEnv();
    await seedInstall({
      id: ID,
      slug: "acme",
      version: "0.659.0",
    });

    const obs: AdminObservabilityRpc = {
      fetchTelemetry: vi.fn(async () => ({
        status: 200,
        body: JSON.stringify({
          ...sampleSnapshot(),
          secretCustomerTitle: "DO NOT STORE THIS",
          ownerEmail: "secret@customer.example",
        }),
      })),
      redeemSupportAccess: vi.fn(async () => ({ status: 404, body: "" })),
      probeDomainHealth: vi.fn(async () => sampleDomainHealth()),
    };

    const res = await refreshInstallTelemetry(
      env,
      admin(),
      ID,
      "198.51.100.1",
      {
        observability: obs,
        now: () => NOW,
      },
    );
    expect(res.status).toBe(200);
    expect(obs.fetchTelemetry).toHaveBeenCalledWith(ID);
    const body = res.body as {
      availability: { status: string };
      domainHealth: DomainHealthReport;
      snapshot: {
        content: { artifactsTotal: number };
        errors: { total24h: number };
        supportAccess: { members: unknown[] };
      };
      supportAccess: {
        available: boolean;
        enabled: boolean;
        members: {
          userId: string;
          label: string;
          grantId: string | null;
          allowed: boolean;
        }[];
      };
    };
    expect(body.availability.status).toBe("ok");
    expect(body.snapshot.content.artifactsTotal).toBe(250);
    expect(body.snapshot.errors.total24h).toBe(3);
    expect(body.snapshot.supportAccess.members).toEqual([]);
    expect(body.domainHealth).toEqual(sampleDomainHealth());
    expect(body.supportAccess.members).toEqual([
      expect.objectContaining({
        userId: "u_maria123",
        label: "m•••@acme.example",
        grantId: "g_1",
        allowed: true,
      }),
      expect.objectContaining({
        userId: "u_james456",
        label: "j•••@acme.example",
        grantId: null,
        allowed: false,
      }),
    ]);

    // CRITICAL PRIVACY CHECK: D1 install_telemetry MUST NEVER hold masked emails or supportAccess.members!
    const dbRow = await env.PLATFORM_DB.prepare(
      "SELECT errors_24h, snapshot_json FROM install_telemetry WHERE install_id = ?1",
    )
      .bind(ID)
      .first<{ errors_24h: number; snapshot_json: string }>();
    expect(dbRow?.errors_24h).toBe(3);
    expect(dbRow?.snapshot_json).toContain('"members":[]');
    expect(dbRow?.snapshot_json).not.toContain("@acme.example");
    expect(dbRow?.snapshot_json).not.toContain("m***");
    expect(dbRow?.snapshot_json).not.toContain("DO NOT STORE THIS");
    expect(dbRow?.snapshot_json).not.toContain("secret@customer.example");
    expect(
      JSON.parse(dbRow?.snapshot_json ?? "{}").supportAccess.members,
    ).toEqual([]);

    // Non-pii token gets zero supportAccess.members on GET /telemetry.
    const noPii = await getInstallTelemetry(
      env,
      tokenP(["installs:read"]),
      ID,
      "198.51.100.1",
      { observability: obs, now: () => NOW },
    );
    expect(
      (noPii.body as { supportAccess: { members: unknown[] } }).supportAccess
        .members,
    ).toEqual([]);

    // Fleet list R2 includes Last active, Creators, Storage from install_telemetry.
    const fleet = await listInstalls({
      route: "R2",
      env,
      ctx: {} as ExecutionContext,
      principal: admin(),
      input: { params: {}, query: {}, body: undefined },
      surface: {
        kind: "http",
        client: { ip: "198.51.100.1", host: "admin.app.test" },
      },
      reach: "all",
    });
    const items = (
      fleet.body as { items: { id: string; telemetry?: unknown }[] }
    ).items;
    expect(items[0]?.telemetry).toEqual({
      lastActiveAt: NOW - 5 * 60_000,
      creators30d: 7,
      storageBytes: 1_600_000_000,
    });

    // Second refresh within 60s returns 429 rate_limited.
    await expect(
      refreshInstallTelemetry(env, admin(), ID, "198.51.100.1", {
        observability: obs,
        now: () => NOW + 10_000,
      }),
    ).rejects.toMatchObject({ code: "rate_limited" });

    // Audit log records ok refresh, read, and refused rate_limited refresh.
    const audits = await env.PLATFORM_DB.prepare(
      "SELECT action, outcome, code FROM admin_audit WHERE install_id = ?1 ORDER BY id",
    )
      .bind(ID)
      .all<{ action: string; outcome: string; code: string | null }>();
    expect(audits.results).toEqual([
      { action: "telemetry.refresh", outcome: "ok", code: null },
      { action: "telemetry.read", outcome: "ok", code: null },
      { action: "telemetry.refresh", outcome: "refused", code: "rate_limited" },
    ]);
  });

  it("handles 404 on older installs as unavailable, preserves existing ok collected_at, and maps 401/403 to error", async () => {
    const { env } = fakeEnv();
    await seedInstall({
      id: ID,
      slug: "legacy",
      version: "0.640.0",
    });

    const obs404: AdminObservabilityRpc = {
      fetchTelemetry: vi.fn(async () => ({ status: 404, body: "" })),
      redeemSupportAccess: vi.fn(async () => ({ status: 404, body: "" })),
      probeDomainHealth: vi.fn(async () => sampleDomainHealth()),
    };
    const r1 = await refreshInstallTelemetry(env, admin(), ID, "198.51.100.1", {
      observability: obs404,
      now: () => NOW,
    });
    expect(
      (r1.body as { availability: { status: string; version: string } })
        .availability,
    ).toMatchObject({ status: "unavailable", version: "0.640.0" });

    const okAt = NOW + 120_000;
    const obsOk: AdminObservabilityRpc = {
      fetchTelemetry: vi.fn(async () => ({
        status: 200,
        body: JSON.stringify(sampleSnapshot(okAt)),
      })),
      redeemSupportAccess: vi.fn(async () => ({ status: 404, body: "" })),
      probeDomainHealth: vi.fn(async () => sampleDomainHealth()),
    };
    await refreshInstallTelemetry(env, admin(), ID, "198.51.100.1", {
      observability: obsOk,
      now: () => okAt,
    });
    await refreshInstallTelemetry(env, admin(), ID, "198.51.100.1", {
      observability: obs404,
      now: () => okAt + 120_000,
    });
    const row = await env.PLATFORM_DB.prepare(
      "SELECT status, collected_at FROM install_telemetry WHERE install_id = ?1",
    )
      .bind(ID)
      .first<{ status: string; collected_at: number }>();
    expect(row).toEqual({ status: "ok", collected_at: okAt });

    const obs403: AdminObservabilityRpc = {
      fetchTelemetry: vi.fn(async () => ({ status: 403, body: "" })),
      redeemSupportAccess: vi.fn(async () => ({ status: 403, body: "" })),
      probeDomainHealth: vi.fn(async () => sampleDomainHealth()),
    };
    await expect(
      refreshInstallTelemetry(env, admin(), ID, "198.51.100.1", {
        observability: obs403,
        now: () => okAt + 240_000,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  it("checks authorization, runs broker check with deps.now, and runs audit-logged domain check", async () => {
    const { env } = fakeEnv();
    await seedInstall({ id: ID, slug: "acme" });
    await expect(
      getInstallTelemetry(env, tokenP([]), ID, "198.51.100.1", {
        now: () => NOW,
      }),
    ).rejects.toBeInstanceOf(ApiError);

    let t = NOW;
    env.AUTH_BROKER = {
      fetch: async () => {
        t += 42;
        return new Response("ok", { status: 200 });
      },
    } as unknown as Fetcher;
    const chk = await runBrokerCheck(env, admin(), ID, "198.51.100.1", {
      now: () => t,
    });
    expect(chk.body).toEqual({
      reachable: true,
      latencyMs: 42,
      checkedAt: NOW,
      status: "ok",
    });

    const obs: AdminObservabilityRpc = {
      fetchTelemetry: vi.fn(async () => ({ status: 404, body: "" })),
      redeemSupportAccess: vi.fn(async () => ({ status: 404, body: "" })),
      probeDomainHealth: vi.fn(async () => sampleDomainHealth()),
    };
    const dom = await runDomainCheck(env, admin(), ID, "198.51.100.1", {
      observability: obs,
    });
    expect(dom.status).toBe(200);
    expect(dom.body).toEqual(sampleDomainHealth());
  });

  it("enforces reauth, 200-char reason limit, exact OA redeem payload, consent 403, and strict handoffUrl/expiresAt validation", async () => {
    const { env } = fakeEnv();
    await seedInstall({
      id: ID,
      slug: "acme",
      version: "0.659.0",
    });
    const host = `acme.${APP}`;

    await expect(
      startImpersonation(
        env,
        admin({ authAt: NOW - 11 * 60_000 }),
        ID,
        { userId: "u_1", reason: "Ticket #100", ttlMinutes: 15 },
        "198.51.100.1",
        { now: () => NOW },
      ),
    ).rejects.toMatchObject({ code: "reauth_required" });

    await expect(
      startImpersonation(
        env,
        admin(),
        ID,
        { userId: "u_1", reason: "x".repeat(201), ttlMinutes: 15 },
        "198.51.100.1",
        { now: () => NOW },
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const obs403: AdminObservabilityRpc = {
      fetchTelemetry: vi.fn(async () => ({ status: 404, body: "" })),
      redeemSupportAccess: vi.fn(async () => ({ status: 403, body: "" })),
      probeDomainHealth: vi.fn(async () => sampleDomainHealth()),
    };
    await expect(
      startImpersonation(
        env,
        admin(),
        ID,
        { userId: "u_1", reason: "Ticket #100", ttlMinutes: 15 },
        "198.51.100.1",
        { observability: obs403, now: () => NOW },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    const obsBadUrl: AdminObservabilityRpc = {
      fetchTelemetry: vi.fn(async () => ({ status: 404, body: "" })),
      redeemSupportAccess: vi.fn(async () => ({
        status: 200,
        body: JSON.stringify({
          grantId: "g_1",
          userId: "u_1",
          impersonationSid: "imp_1",
          expiresAt: new Date(NOW + 15 * 60_000).toISOString(),
          handoffUrl: "https://evil.example/auth/support-access/redeem?code=1",
          handoffExpiresAt: new Date(NOW + 60_000).toISOString(),
        }),
      })),
      probeDomainHealth: vi.fn(async () => sampleDomainHealth()),
    };
    await expect(
      startImpersonation(
        env,
        admin(),
        ID,
        { userId: "u_1", reason: "Ticket #100", ttlMinutes: 15 },
        "198.51.100.1",
        { observability: obsBadUrl, now: () => NOW },
      ),
    ).rejects.toMatchObject({ code: "unavailable" });

    let sentBody = "";
    const obsOk: AdminObservabilityRpc = {
      fetchTelemetry: vi.fn(async () => ({ status: 404, body: "" })),
      redeemSupportAccess: vi.fn(async (_id, body) => {
        sentBody = body;
        return {
          status: 200,
          body: JSON.stringify({
            grantId: "g_1",
            userId: "u_1",
            impersonationSid: "imp_99",
            expiresAt: new Date(NOW + 15 * 60_000).toISOString(),
            handoffUrl: `https://${host}/auth/support-access/redeem?code=tok_abc`,
            handoffExpiresAt: new Date(NOW + 60_000).toISOString(),
          }),
        };
      }),
      probeDomainHealth: vi.fn(async () => sampleDomainHealth()),
    };
    const ok = await startImpersonation(
      env,
      admin(),
      ID,
      { userId: "u_1", grantId: "g_1", reason: "Ticket #100", ttlMinutes: 15 },
      "198.51.100.1",
      { observability: obsOk, now: () => NOW },
    );
    expect(JSON.parse(sentBody)).toEqual({
      userId: "u_1",
      grantId: "g_1",
      operator: "leo@open-artifacts.com",
      reason: "Ticket #100",
      ttlMinutes: 15,
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({
      handoffUrl: `https://${host}/auth/support-access/redeem?code=tok_abc`,
      expiresAt: NOW + 15 * 60_000,
      handoffExpiresAt: NOW + 60_000,
      sessionId: "imp_99",
      grantId: "g_1",
      readOnly: true,
    });
  });
});
