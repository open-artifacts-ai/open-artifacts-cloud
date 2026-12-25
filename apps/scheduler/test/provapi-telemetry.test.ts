import {
  TELEMETRY_GATE_KEY,
  TELEMETRY_INTERVAL_MS,
  TELEMETRY_ROUND_KEY,
} from "@oa/provision/telemetry";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ProvapiEnv } from "../src/provapi/env.js";
import { getState } from "../src/provapi/state.js";
import { type TelemetryProbe, telemetryDue } from "../src/provapi/telemetry.js";
import {
  captureLogs,
  db,
  install,
  installId,
  lifecycle,
  migrate,
  reset,
  rows,
} from "./provapi/db.js";

beforeAll(migrate);
beforeEach(reset);
afterEach(() => vi.restoreAllMocks());

const NOW = Date.UTC(2026, 11, 25, 14, 0);
const LINE = /^provapi [a-z_]+( [A-Za-z0-9_=]+)*$/;
const env = { OA_ENV: "staging", PLATFORM_DB: db } as unknown as ProvapiEnv;

const validPayload = (version = "0.658.0") => ({
  schemaVersion: 1,
  version,
  collectedAt: NOW,
  leakedTitle: "Confidential doc title",
  overview: {
    lastActiveAt: NOW - 12 * 60_000,
    creators30d: 18,
    membersTotal: 25,
    artifactsTotal: 1284,
    storageBytes: 4_200_000_000,
    errors24h: 3,
    aiCreditsUsedPct: 62,
  },
  features: {
    flags: [{ key: "spaces.enabled", enabled: true, rule: "default" }],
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
      publishes30d: [10, 12, 15],
      activeMembers30d: [5, 6, 7],
      agentSessions30d: [20, 25, 30],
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
        lastSeenAt: NOW - 1000,
      },
    ],
  },
});

describe("telemetryDue (hourly rollup sync)", () => {
  it("syncs serving active installs, strips customer content, degrades on older 404 installs, and skips paused installs", async () => {
    const fresh = installId();
    const older = installId();
    const paused = installId();

    await install(fresh, { version: "0.658.0", state: "active" });
    await lifecycle(fresh, { serving_mode: "serving", health: "ok" });

    await install(older, { version: "0.640.0", state: "active" });
    await lifecycle(older, { serving_mode: "serving", health: "ok" });

    await install(paused, { version: "0.658.0", state: "active" });
    await lifecycle(paused, {
      serving_mode: "paused",
      health: "unknown",
      suspended_at: NOW - 10_000,
    });

    const probed: string[] = [];
    const probe: TelemetryProbe = async (id) => {
      probed.push(id);
      if (id === fresh) return Response.json(validPayload("0.658.0"));
      if (id === older) return new Response("not found", { status: 404 });
      throw new Error("should not probe paused");
    };

    const lines = captureLogs(vi.spyOn);
    expect(await telemetryDue(env, NOW, { probe })).toBe(true);
    expect(probed.sort()).toEqual([fresh, older].sort());
    expect(await getState(db, TELEMETRY_GATE_KEY)).toBe(NOW);
    expect(await getState(db, TELEMETRY_ROUND_KEY)).toBeNull();
    for (const l of lines) expect(l).toMatch(LINE);

    const stored = await rows(
      "SELECT install_id, status, source_version, creators_30d, storage_bytes, snapshot_json FROM install_telemetry ORDER BY install_id",
    );
    const byId = Object.fromEntries(stored.map((r) => [r.install_id, r]));
    expect(byId[fresh]).toMatchObject({
      status: "ok",
      source_version: "0.658.0",
      creators_30d: 18,
      storage_bytes: 4_200_000_000,
    });
    expect(String(byId[fresh]?.snapshot_json)).not.toContain("Confidential");
    expect(byId[older]).toMatchObject({
      status: "unavailable",
      source_version: "0.640.0",
    });
    expect(byId[paused]).toBeUndefined();

    // Within 1 hour: hourly gate skips cleanly.
    probed.length = 0;
    expect(await telemetryDue(env, NOW + 60_000, { probe })).toBe(false);
    expect(probed).toEqual([]);
  });

  it("preserves prior ok snapshot when a later probe fails transiently", async () => {
    const id = installId();
    await install(id, { version: "0.658.0", state: "active" });
    await lifecycle(id, { serving_mode: "serving", health: "ok" });

    await telemetryDue(env, NOW, {
      probe: async () => Response.json(validPayload("0.658.0")),
    });

    // Next hour: install returns 500
    const later = NOW + TELEMETRY_INTERVAL_MS + 1_000;
    await telemetryDue(env, later, {
      probe: async () => new Response("err", { status: 500 }),
    });

    const [row] = await rows(
      "SELECT status, collected_at, creators_30d, error_code FROM install_telemetry WHERE install_id = ?1",
      id,
    );
    expect(row).toMatchObject({
      status: "ok",
      collected_at: NOW,
      creators_30d: 18,
      error_code: "http_500",
    });
  });

  it("gives the gate back when cut short by budget", async () => {
    const a = installId();
    const b = installId();
    await install(a, { version: "0.658.0", state: "active" });
    await lifecycle(a, { serving_mode: "serving" });
    await install(b, { version: "0.658.0", state: "active" });
    await lifecycle(b, { serving_mode: "serving" });

    let t = 0;
    const clock = () => {
      const cur = t;
      t += 6_000;
      return cur;
    };
    const probed: string[] = [];
    const lines = captureLogs(vi.spyOn);
    expect(
      await telemetryDue(env, NOW, {
        budgetMs: 12_000,
        timeoutMs: 4_000,
        clock,
        probe: async (id) => {
          probed.push(id);
          return Response.json(validPayload());
        },
      }),
    ).toBe(true);
    expect(probed).toHaveLength(1);
    expect(await getState(db, TELEMETRY_GATE_KEY)).toBeNull();
    expect(await getState(db, TELEMETRY_ROUND_KEY)).toBe(NOW);
    for (const l of lines) expect(l).toMatch(LINE);
  });
});
