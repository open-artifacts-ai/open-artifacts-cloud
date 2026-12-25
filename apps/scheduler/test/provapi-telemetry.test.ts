import {
  ADMIN_TELEMETRY_PATH,
  TELEMETRY_INTERVAL_MS,
} from "@oa/provision/telemetry";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProvapiEnv } from "../src/provapi/env.js";
import {
  platformTelemetryProbe,
  probeTelemetry,
  telemetryDue,
  writeTelemetryOutcome,
} from "../src/provapi/telemetry.js";
import { db, install, lifecycle, migrate, reset } from "./provapi/db.js";

const NOW = Date.UTC(2026, 11, 25, 14, 0, 0);
const series30 = (v: number) => Array.from({ length: 30 }, () => v);

function rawSnap(now = NOW) {
  return {
    schemaVersion: 1,
    collectedAt: new Date(now).toISOString(),
    version: "0.659.0",
    plan: "paid",
    hosted: true,
    tier: "business",
    lastActiveAt: new Date(now - 60_000).toISOString(),
    members: {
      total: 10,
      active: 9,
      suspended: 1,
      guests: 0,
      creatorsThisMonth: 5,
      creators30d: 5,
      viewersOnly30d: 2,
      active30d: 7,
    },
    content: {
      artifactsTotal: 100,
      artifactsLive: 98,
      artifactsInTrash: 2,
      artifacts7d: 8,
      artifacts30d: 25,
      versionsTotal: 300,
      versions7d: 20,
      versions30d: 70,
      commentsTotal: 80,
      comments7d: 5,
      comments30d: 20,
      asksTotal: 10,
      asksAnsweredTotal: 8,
      asksAnswered7d: 1,
      asksAnswered30d: 4,
      auditEventsTotal: 1200,
      spacesShared: 1,
      foldersTotal: 8,
    },
    agents: {
      active7d: 2,
      active30d: 3,
      activeAllTime: 6,
      busMachinesTotal: 2,
      busMachinesActive: 2,
      oauthGrantsActive: 4,
      patsActive: 1,
      streamKeysActive: 0,
    },
    storage: {
      storedBytesTotal: 1_000_000,
      trashBytesTotal: 5_000,
      trashItemCount: 2,
      trashRetentionDays: 30,
      byFormat: { html: { count: 50, bytes: 1_000_000 } },
      sqlitePageCount: 100,
      sqlitePageSize: 4096,
      sqliteBytes: 409_600,
      vectorCount: 300,
      vectorPendingCount: 0,
      lastIndexedAt: new Date(now - 30_000).toISOString(),
    },
    config: {
      defaultVisibility: "team",
      publicSharingEnabled: false,
      anonymousCommentsEnabled: false,
      domainJoinEnabled: true,
      outsideSharingEnabled: false,
      directoryMode: "off",
      directoryStatus: null,
      emailEnabled: true,
      byokConfiguredCount: 0,
      connectorsCount: 1,
      flags: { "spaces.enabled": { enabled: true, source: "default" } },
    },
    aiCredits: {
      configured: true,
      balanceCents: 2000,
      monthlyLimitCents: 5000,
      used30dCents: 3000,
    },
    sparklines30d: {
      publishes: series30(2),
      activeMembers: series30(1),
      agentActivity: series30(1),
    },
    supportAccess: {
      enabled: true,
      activeGrantCount: 0,
      liveSessionCount: 0,
      grants: [],
      members: [
        {
          userId: "u_1",
          maskedEmail: "alice@customer.example",
          role: "owner",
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

describe("provapi telemetry rollup (cloud #1132)", () => {
  beforeAll(migrate);
  beforeEach(reset);

  it("routes dedicated via ADMIN_OBSERVABILITY and shared via TENANT_CONFIG + SHARED_TASKS.adminFetch", async () => {
    const dedicatedSpy = vi.fn(async () => ({
      status: 200,
      body: JSON.stringify(rawSnap()),
    }));
    const sharedSpy = vi.fn(async () => ({
      status: 200,
      body: JSON.stringify(rawSnap()),
    }));
    const tenantConfig = {
      fetch: vi.fn(async () =>
        Response.json({
          installId: "ibbbbbbbbbbb",
          vars: {
            APP_HOST: "shared.open-artifacts-staging.app",
            CONTENT_HOST: "shared.open-artifacts-staging.page",
            OWNER_EMAIL: "owner@shared.test",
            CONTENT_SIGNING_KEY: "c".repeat(32),
            SESSION_SECRET: "s".repeat(32),
          },
        }),
      ),
    };
    const env = {
      OA_ENV: "staging",
      PLATFORM_DB: db,
      ADMIN_OBSERVABILITY: {
        fetchTelemetry: dedicatedSpy,
        redeemSupportAccess: vi.fn(),
        probeDomainHealth: vi.fn(),
      },
      TENANT_CONFIG: tenantConfig,
      SHARED_TASKS: {
        version: async () => "0.659.0",
        adminFetch: sharedSpy,
      },
    } as unknown as ProvapiEnv;

    const probe = platformTelemetryProbe(env, NOW);
    const rDed = await probe({
      id: "iaaaaaaaaaaa",
      appHost: "ded.open-artifacts-staging.app",
      version: "0.659.0",
      topology: "dedicated",
      testHooks: false,
    });
    expect(rDed.status).toBe(200);
    expect(dedicatedSpy).toHaveBeenCalledWith("iaaaaaaaaaaa");

    const rShared = await probe({
      id: "ibbbbbbbbbbb",
      appHost: "shared.open-artifacts-staging.app",
      version: "0.659.0",
      topology: "shared",
      testHooks: false,
    });
    expect(rShared.status).toBe(200);
    expect(sharedSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        TENANT: expect.objectContaining({ installId: "ibbbbbbbbbbb" }),
      }),
      ADMIN_TELEMETRY_PATH,
      "GET",
      null,
    );
  });

  it("maps 401/403 to error (never unavailable) and 404/405/501 to unavailable", async () => {
    const target = {
      id: "iaaaaaaaaaaa",
      appHost: "a.open-artifacts-staging.app",
      version: "0.640.0",
      topology: "dedicated" as const,
      testHooks: false,
    };
    for (const status of [401, 403, 500]) {
      const out = await probeTelemetry(
        async () => ({ status, body: "" }),
        target,
        1000,
        NOW,
      );
      expect(out).toEqual({ kind: "error", code: `http_${status}` });
    }
    for (const status of [404, 405, 501]) {
      const out = await probeTelemetry(
        async () => ({ status, body: "" }),
        target,
        1000,
        NOW,
      );
      expect(out).toEqual({ kind: "unavailable", code: `http_${status}` });
    }
  });

  it("syncs serving installs hourly, skips paused installs, and preserves ok collected_at on subsequent unavailable/error", async () => {
    await install("iaaaaaaaaaaa", {
      slug: "acme",
      version: "0.659.0",
      state: "active",
    });
    await lifecycle("iaaaaaaaaaaa", { serving_mode: "serving" });
    await install("ibbbbbbbbbbb", {
      slug: "legacy",
      version: "0.640.0",
      state: "active",
    });
    await lifecycle("ibbbbbbbbbbb", { serving_mode: "serving" });
    await install("iccccccccccc", {
      slug: "paused",
      version: "0.659.0",
      state: "active",
    });
    await lifecycle("iccccccccccc", {
      serving_mode: "paused",
      suspended_at: NOW - 10_000,
    });

    const probed: string[] = [];
    const env = { PLATFORM_DB: db, OA_ENV: "staging" } as unknown as ProvapiEnv;

    const ran = await telemetryDue(env, NOW, {
      probe: async (t) => {
        probed.push(t.id);
        if (t.id === "iaaaaaaaaaaa")
          return { status: 200, body: JSON.stringify(rawSnap(NOW)) };
        return { status: 404, body: "" };
      },
    });
    expect(ran).toBe(true);
    expect(probed.sort()).toEqual(["iaaaaaaaaaaa", "ibbbbbbbbbbb"]);

    // Gate blocks immediate second pass within the hour.
    const ranAgain = await telemetryDue(env, NOW + 60_000, {
      probe: async () => ({ status: 200, body: "{}" }),
    });
    expect(ranAgain).toBe(false);

    // Subsequent unavailable on an already-ok install must preserve status='ok' and collected_at!
    await writeTelemetryOutcome(
      db,
      "iaaaaaaaaaaa",
      "0.659.0",
      { kind: "unavailable", code: "http_404" },
      NOW + TELEMETRY_INTERVAL_MS,
    );
    const row = await db
      .prepare(
        "SELECT status, collected_at, storage_bytes, creators_30d, snapshot_json FROM install_telemetry WHERE install_id = ?1",
      )
      .bind("iaaaaaaaaaaa")
      .first<{
        status: string;
        collected_at: number;
        storage_bytes: number;
        creators_30d: number;
        snapshot_json: string;
      }>();
    expect(row).toMatchObject({
      status: "ok",
      collected_at: NOW,
      storage_bytes: 1_409_600,
      creators_30d: 5,
    });
    expect(row?.snapshot_json).not.toContain("customer.example");
    expect(
      JSON.parse(row?.snapshot_json ?? "{}").supportAccess.members,
    ).toEqual([]);
  });
});
