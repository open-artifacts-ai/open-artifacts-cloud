import { beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "../src/errors.js";
import type { Principal } from "../src/principal.js";
import {
  getInstallTelemetry,
  refreshInstallTelemetry,
  runBrokerCheck,
  startImpersonation,
} from "../src/routes/observability.js";
import { call } from "./call.js";
import { ADMIN_P, db, fakeEnv, insert, installId, resetDb } from "./fakes.js";

const NOW = Date.UTC(2026, 11, 25, 14, 0);

const validSnapshot = (now = NOW) => ({
  schemaVersion: 1,
  version: "0.658.0",
  collectedAt: now,
  secretBody: "MUST_BE_STRIPPED",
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
      { key: "spaces.enabled", enabled: true, rule: "tier in Team, Business" },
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
      publishes30d: [10, 20, 30],
      activeMembers30d: [4, 5, 6],
      agentSessions30d: [12, 18, 24],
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
        lastSeenAt: now - 1000,
      },
    ],
  },
});

async function seedInstall(
  id: string,
  opts: {
    state?: string;
    servingMode?: string;
    version?: string;
    slug?: string;
  } = {},
) {
  const slug = opts.slug ?? "acme";
  await insert("installs", {
    id,
    slug,
    app_host: `${slug}.hosted.test`,
    content_host: `${slug}.content.test`,
    owner_email: "owner@acme.example",
    rl_ns: 8,
    inputs_hash: "h",
    version: opts.version ?? "0.658.0",
    test_hooks: 0,
    state: opts.state ?? "active",
    vars: JSON.stringify({
      AUTH_PROVIDERS: "google",
      AUTH_DOMAINS: "acme.example",
      TIER: "business",
    }),
    created_at: NOW - 86_400_000,
    updated_at: NOW - 86_400_000,
  });
  await insert("install_lifecycle", {
    install_id: id,
    source: "admin",
    tier: "business",
    serving_mode: opts.servingMode ?? "serving",
    health: "ok",
    created_at: NOW - 86_400_000,
    updated_at: NOW - 86_400_000,
  });
}

const freshAdmin: Principal = {
  ...ADMIN_P,
  authAt: NOW - 3 * 60_000,
};

const staleAdmin: Principal = {
  ...ADMIN_P,
  authAt: NOW - 20 * 60_000,
};

const noPiiToken: Principal = {
  kind: "token",
  label: "bot",
  actorKey: "token:tok_1",
  rateKey: "token:tok_1",
  tokenId: "tok_1",
  tokenKind: "oat",
  scopes: ["installs:read"],
  email: "admin@example.com",
};

beforeEach(() => resetDb());

describe("observability routes (cloud #1132)", () => {
  it("refreshes telemetry live, strips content, rate-limits second refresh, populates R2 fleet columns, and audits reads", async () => {
    const f = fakeEnv();
    const { env } = f;
    const id = installId();
    await seedInstall(id);

    const fakeFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.endsWith("/api/v1/internal/telemetry")) {
        return Response.json(validSnapshot(NOW));
      }
      if (url.endsWith("/api/v1/internal/support-access")) {
        return Response.json({
          members: [
            {
              userId: "u_maria",
              email: "maria@acme.example",
              grantId: "g_1",
              allowed: true,
              allowedUntil: NOW + 3_600_000,
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    };

    // Live refresh stores rollup + returns snapshot
    const refreshed = await refreshInstallTelemetry(
      env,
      freshAdmin,
      id,
      "1.2.3.4",
      {
        fetch: fakeFetch,
        now: () => NOW,
      },
    );
    expect(refreshed.status).toBe(200);
    const body = refreshed.body as Record<string, unknown>;
    expect(JSON.stringify(body)).not.toContain("MUST_BE_STRIPPED");
    expect(JSON.stringify(body)).not.toContain("maria@acme.example");
    expect(JSON.stringify(body)).toContain("m•••@acme.example");

    // Second live refresh within 60s is rate-limited
    await expect(
      refreshInstallTelemetry(env, freshAdmin, id, "1.2.3.4", {
        fetch: fakeFetch,
        now: () => NOW + 10_000,
      }),
    ).rejects.toMatchObject({ code: "rate_limited" });

    // Read telemetry logs telemetry.read audit event
    const readRes = await getInstallTelemetry(env, freshAdmin, id, "1.2.3.4", {
      fetch: fakeFetch,
      now: () => NOW + 10_000,
    });
    expect(readRes.status).toBe(200);
    expect(
      (readRes.body as { refreshCooldownSeconds: number })
        .refreshCooldownSeconds,
    ).toBeGreaterThan(0);

    // Non-pii token gets no support-access emails
    const tokenRes = await getInstallTelemetry(env, noPiiToken, id, "1.2.3.4", {
      fetch: fakeFetch,
      now: () => NOW + 10_000,
    });
    expect(
      (tokenRes.body as { supportAccess: { available: boolean } }).supportAccess
        .available,
    ).toBe(false);

    // R2 listInstalls attaches fleet rollup columns
    const r2 = await call(f, freshAdmin, "R2", {});
    expect(r2.status).toBe(200);
    const item = (
      r2.body as { items: Array<{ id: string; telemetry?: unknown }> }
    ).items.find((x) => x.id === id);
    expect(item?.telemetry).toEqual({
      lastActiveAt: NOW - 12 * 60_000,
      creators30d: 18,
      storageBytes: 4_200_000_000,
    });

    // Audit rows recorded for telemetry.refresh + telemetry.read
    const audits = (
      await db
        .prepare(
          "SELECT action, outcome FROM admin_audit WHERE install_id = ?1 ORDER BY id",
        )
        .bind(id)
        .all<{ action: string; outcome: string }>()
    ).results;
    expect(audits.map((a) => `${a.action}:${a.outcome}`)).toEqual([
      "telemetry.refresh:ok",
      "telemetry.refresh:refused",
      "telemetry.read:ok",
      "telemetry.read:ok",
    ]);
  });

  it("degrades cleanly on older installs returning 404", async () => {
    const { env } = fakeEnv();
    const id = installId();
    await seedInstall(id, { version: "0.640.0", slug: "initech" });

    const res = await refreshInstallTelemetry(env, freshAdmin, id, "1.2.3.4", {
      fetch: async () => new Response("not found", { status: 404 }),
      now: () => NOW,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      availability: { status: "unavailable", version: "0.640.0" },
      snapshot: null,
    });
  });

  it("runs on-demand broker check and writes audit log", async () => {
    const { env } = fakeEnv({
      AUTH_BROKER: {
        fetch: async () => Response.json({ ok: true }),
      } as unknown as Fetcher,
    });
    const id = installId();
    await seedInstall(id);

    const res = await runBrokerCheck(env, freshAdmin, id, "1.2.3.4", {
      now: () => NOW,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reachable: true, status: "ok" });
    const row = await db
      .prepare(
        "SELECT action, outcome FROM admin_audit WHERE install_id = ?1 AND action = 'diagnostics.broker_check'",
      )
      .bind(id)
      .first<{ action: string; outcome: string }>();
    expect(row).toEqual({ action: "diagnostics.broker_check", outcome: "ok" });
  });

  it("enforces fresh reauth, reason, TTL, active consent grant, and safe handoff URL for View as user", async () => {
    const { env } = fakeEnv();
    const id = installId();
    await seedInstall(id);

    // 1. Non-admin token refused
    await expect(
      startImpersonation(
        env,
        noPiiToken,
        id,
        { userId: "u_1", reason: "Check sharing issue", ttlMinutes: 15 },
        "1.2.3.4",
        { now: () => NOW },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    // 2. Stale admin auth (> 10 min) requires reauth
    await expect(
      startImpersonation(
        env,
        staleAdmin,
        id,
        { userId: "u_1", reason: "Check sharing issue", ttlMinutes: 15 },
        "1.2.3.4",
        { now: () => NOW },
      ),
    ).rejects.toMatchObject({ code: "reauth_required" });

    // 3. Invalid TTL (not 15 or 30) refused
    await expect(
      startImpersonation(
        env,
        freshAdmin,
        id,
        { userId: "u_1", reason: "Check sharing issue", ttlMinutes: 60 },
        "1.2.3.4",
        { now: () => NOW },
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // 4. Fails closed when install says no customer support access grant (403)
    await expect(
      startImpersonation(
        env,
        freshAdmin,
        id,
        { userId: "u_1", reason: "Check sharing issue", ttlMinutes: 15 },
        "1.2.3.4",
        {
          now: () => NOW,
          fetch: async () => new Response("no grant", { status: 403 }),
        },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    // 5. Fails closed on cross-origin handoffUrl
    await expect(
      startImpersonation(
        env,
        freshAdmin,
        id,
        { userId: "u_1", reason: "Check sharing issue", ttlMinutes: 15 },
        "1.2.3.4",
        {
          now: () => NOW,
          fetch: async () =>
            Response.json({
              handoffUrl: "https://evil.example/hijack",
              expiresAt: NOW + 15 * 60_000,
              sessionId: "imp_bad",
            }),
        },
      ),
    ).rejects.toMatchObject({ code: "unavailable" });

    // 6. Succeeds with fresh admin + valid consent grant + same-host handoff URL
    const okRes = await startImpersonation(
      env,
      freshAdmin,
      id,
      {
        userId: "u_maria",
        grantId: "g_1",
        reason: "Support ticket: sharing not working",
        ttlMinutes: 30,
      },
      "1.2.3.4",
      {
        now: () => NOW,
        fetch: async () =>
          Response.json({
            handoffUrl:
              "https://acme.hosted.test/support-session/handoff?t=xyz",
            expiresAt: NOW + 30 * 60_000,
            sessionId: "imp_ok_1",
          }),
      },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({
      handoffUrl: "https://acme.hosted.test/support-session/handoff?t=xyz",
      expiresAt: NOW + 30 * 60_000,
      sessionId: "imp_ok_1",
      readOnly: true,
    });

    const startAudit = await db
      .prepare(
        "SELECT outcome, detail FROM admin_audit WHERE install_id = ?1 AND action = 'impersonation.start'",
      )
      .bind(id)
      .first<{ outcome: string; detail: string }>();
    expect(startAudit?.outcome).toBe("ok");
    expect(JSON.parse(startAudit?.detail ?? "{}")).toMatchObject({
      reason: "Support ticket: sharing not working",
      ttlMinutes: 30,
      targetUserId: "u_maria",
      sessionId: "imp_ok_1",
    });

    // Verify ApiError type usage stays clean
    expect(ApiError).toBeDefined();
  });
});
