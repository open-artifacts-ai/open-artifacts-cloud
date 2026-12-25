import { describe, expect, it, vi } from "vitest";
import {
  AdminObservability,
  probeInstallDomainHealth,
} from "../src/admin-observability.js";
import type { OpsEnv } from "../src/ops.js";

const ID = "iaaaaaaaaaaa";
const NOW = Date.UTC(2026, 11, 25, 14, 0, 0);

function fakeDb(
  row: Record<string, unknown> | null,
  claim: Record<string, unknown> | null = null,
) {
  return {
    prepare: (sql: string) => ({
      bind: () => ({
        first: async () => (sql.includes("custom_domain_claims") ? claim : row),
      }),
    }),
  } as unknown as D1Database;
}

describe("AdminObservability entrypoint", () => {
  it("dispatches dedicated installs with unforgeable ADMIN_OBSERVABILITY: true props", async () => {
    const fetchSpy = vi.fn(
      async (req: Request) =>
        new Response(
          JSON.stringify({ ok: true, path: new URL(req.url).pathname }),
          { status: 200 },
        ),
    );
    const getSpy = vi.fn((_script: string, _opts: unknown) => ({
      fetch: fetchSpy,
    }));
    const env = {
      OA_ENV: "staging",
      PLATFORM_DB: fakeDb({
        id: ID,
        topology: "dedicated",
        app_host: "acme.open-artifacts-staging.app",
        state: "active",
        test_hooks: 0,
        serving_mode: "serving",
        suspended_at: null,
        deleted_at: null,
      }),
      DISPATCHER: { get: getSpy },
    } as unknown as OpsEnv;

    const res = await AdminObservability.prototype.fetchTelemetry.call(
      { env } as unknown as AdminObservability,
      ID,
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      ok: true,
      path: "/__oa/admin/telemetry",
    });
    expect(getSpy).toHaveBeenCalledWith(`oa-s-${ID}`, {
      props: { ADMIN_OBSERVABILITY: true },
    });
    const calledReq = fetchSpy.mock.calls[0]?.[0] as Request;
    expect(calledReq.method).toBe("GET");
    expect(calledReq.url).toBe(
      "https://acme.open-artifacts-staging.app/__oa/admin/telemetry",
    );
  });

  it("dispatches redeemSupportAccess as POST /__oa/admin/support-access/redeem", async () => {
    const fetchSpy = vi.fn(
      async (req: Request) => new Response(await req.text(), { status: 200 }),
    );
    const getSpy = vi.fn(() => ({ fetch: fetchSpy }));
    const env = {
      OA_ENV: "prod",
      PLATFORM_DB: fakeDb({
        id: ID,
        topology: "dedicated",
        app_host: "acme.open-artifacts.app",
        state: "active",
        test_hooks: 0,
        serving_mode: "serving",
        suspended_at: null,
        deleted_at: null,
      }),
      DISPATCHER: { get: getSpy },
    } as unknown as OpsEnv;

    const payload = JSON.stringify({
      userId: "u_1",
      operator: "ops@open-artifacts.com",
      reason: "Ticket #1",
      ttlMinutes: 15,
    });
    const res = await AdminObservability.prototype.redeemSupportAccess.call(
      { env } as unknown as AdminObservability,
      ID,
      payload,
    );
    expect(res.status).toBe(200);
    expect(res.body).toBe(payload);
    expect(getSpy).toHaveBeenCalledWith(`oa-p-${ID}`, {
      props: { ADMIN_OBSERVABILITY: true },
    });
  });

  it("refuses suspended, paused, deleted, or missing installs", async () => {
    const getSpy = vi.fn();
    for (const row of [
      null,
      {
        id: ID,
        topology: "dedicated",
        app_host: "acme.open-artifacts-staging.app",
        state: "active",
        test_hooks: 0,
        serving_mode: "paused",
        suspended_at: 1000,
        deleted_at: null,
      },
      {
        id: ID,
        topology: "dedicated",
        app_host: "acme.open-artifacts-staging.app",
        state: "deleting",
        test_hooks: 0,
        serving_mode: "paused",
        suspended_at: null,
        deleted_at: 1000,
      },
    ]) {
      const env = {
        OA_ENV: "staging",
        PLATFORM_DB: fakeDb(row),
        DISPATCHER: { get: getSpy },
      } as unknown as OpsEnv;
      const res = await AdminObservability.prototype.fetchTelemetry.call(
        { env } as unknown as AdminObservability,
        ID,
      );
      expect(res.status).toBe(row === null ? 404 : 503);
    }
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("probes DNS, TLS, and custom email domain SPF cleanly", async () => {
    const env = {
      OA_ENV: "staging",
      WELCOME_FROM: "welcome@open-artifacts-staging.app",
      PLATFORM_DB: fakeDb({
        id: ID,
        app_host: "acme.open-artifacts-staging.app",
        state: "active",
        serving_mode: "serving",
        suspended_at: null,
        deleted_at: null,
      }),
      HOSTS: {
        get: vi.fn(async () => JSON.stringify({ installId: ID })),
      },
    } as unknown as OpsEnv;

    const dohNoSpf = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      Response.json({ Answer: [{ data: '"other=1"' }] }),
    );
    const report = await probeInstallDomainHealth(
      env,
      ID,
      "mail.acme.example",
      dohNoSpf as unknown as typeof fetch,
      NOW,
    );
    expect(dohNoSpf).toHaveBeenCalledWith(
      "https://cloudflare-dns.com/dns-query?name=mail.acme.example&type=TXT",
      expect.objectContaining({ redirect: "manual" }),
    );
    expect(report).toEqual({
      checkedAt: NOW,
      dns: {
        status: "ok",
        detail: "Correct",
        domain: "acme.open-artifacts-staging.app",
      },
      tls: {
        status: "ok",
        detail: "Active",
        domain: "acme.open-artifacts-staging.app",
      },
      emailDomain: {
        status: "degraded",
        detail: "Not verified",
        domain: "mail.acme.example",
      },
    });
  });
});
