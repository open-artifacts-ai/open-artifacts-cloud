// What a hosted install is told on every gateway call (cloud #849 Slice 3,
// contract 1.1 and 4): the person's identity as props v1, next to the broker
// and billing gates; and what the gateway does with the install's refusals.

import { env as testEnv } from "cloudflare:workers";
import { formatHostsValue } from "@oa/provision/names";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { passSharingGate } from "../../dispatch/src/sharing-gate.js";
import { resolveWorkspace } from "../src/mcp.js";
import { passOptoutGate } from "../src/optout-gate.js";
import type { GateExports } from "../src/upstream.js";
import {
  call,
  fakeDispatcher,
  hosted,
  makeEnv,
  mcpPost,
  resetDbs,
  seedInstall,
  tokensFor,
} from "./helpers.js";

const platform = (testEnv as unknown as { PLATFORM_DB: D1Database })
  .PLATFORM_DB;
const gateway = (testEnv as unknown as { GATEWAY_DB: D1Database }).GATEWAY_DB;
const ID = "iaaaaaaaaaa1";
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

beforeEach(async () => {
  await resetDbs();
  await seedInstall(ID, "acme");
});

afterEach(() => vi.useRealTimers());

const T = Date.parse("2026-12-11T12:00:00Z");

/** Gates that say whom they were built for. */
const gates: GateExports = {
  BrokerGate: ({ props }) =>
    ({ gate: "broker", ...props }) as unknown as Fetcher,
  BillingGate: ({ props }) =>
    ({ gate: "billing", ...props }) as unknown as Fetcher,
  OptoutGate: ({ props }) =>
    ({ gate: "optout", ...props }) as unknown as Fetcher,
  SharingGate: ({ props }) =>
    ({ gate: "sharing", ...props }) as unknown as Fetcher,
};

const ok = () =>
  Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });

describe("props v1 for a hosted install", () => {
  it("carries the verified identity, how it was proved, and issuedAt from the grant", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T });
    const d = fakeDispatcher(ok);
    const env = makeEnv({ DISPATCHER: d.ns, BILLING: {} as Fetcher });
    const t = await tokensFor(env, [hosted(ID, "acme")], undefined, {
      email: "ada@example.com",
      method: "google",
      sub: "google-sub-1",
      hd: "example.com",
    });
    vi.setSystemTime(T + 60_000);
    const res = await call(env, mcpPost(t.access_token, LIST), { gates });
    expect(res.status).toBe(200);
    const g = await gateway
      .prepare("SELECT id, user_id, created_at FROM grants")
      .first<{ id: string; user_id: string; created_at: number }>();
    expect(g?.created_at).toBe(T);
    expect(d.calls[0]?.props.mcpGateway).toEqual({
      v: 1,
      grantId: g?.id,
      userId: g?.user_id,
      workspaceId: `hosted:${ID}`,
      email: "ada@example.com",
      // The grant's own clock, never the time of the call.
      issuedAt: T,
      method: "google",
      sub: "google-sub-1",
      hd: "example.com",
    });
  });

  it("an email sign-in sends no Google subject or hd", async () => {
    const d = fakeDispatcher(ok);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    await call(env, mcpPost(t.access_token, LIST));
    expect(d.calls[0]?.props.mcpGateway).toMatchObject({
      method: "email",
      sub: null,
      hd: null,
    });
  });

  it("is the same on every call: issuedAt does not move", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T });
    const d = fakeDispatcher(ok);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    vi.setSystemTime(T + 60_000);
    await call(env, mcpPost(t.access_token, LIST));
    vi.setSystemTime(T + 120_000);
    await call(env, mcpPost(t.access_token, LIST));
    expect(d.calls[0]?.props.mcpGateway.issuedAt).toBe(T);
    expect(d.calls[1]?.props.mcpGateway.issuedAt).toBe(T);
  });

  it("hands the install its broker, billing, optout, and sharing gates, and never LOGIN or LOGIN_EDITABLE", async () => {
    const d = fakeDispatcher(ok);
    const env = makeEnv({
      DISPATCHER: d.ns,
      BILLING: {} as Fetcher,
      LOGIN: {} as Fetcher,
    });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    await call(env, mcpPost(t.access_token, LIST), { gates });
    const p = d.calls[0]?.props as unknown as Record<string, unknown>;
    expect(p.AUTH_BROKER).toEqual({
      gate: "broker",
      installId: ID,
      kind: "auth",
    });
    expect(p.DIRECTORY_BROKER).toEqual({
      gate: "broker",
      installId: ID,
      kind: "directory",
    });
    expect(p.BILLING).toEqual({
      gate: "billing",
      installId: ID,
      appHost: "acme.open-artifacts-staging.app",
    });
    expect(p.OPTOUT).toEqual({
      gate: "optout",
      installId: ID,
    });
    expect(p.SHARING).toEqual({
      gate: "sharing",
      installId: ID,
    });
    expect(p).not.toHaveProperty("LOGIN");
    expect(p).not.toHaveProperty("LOGIN_EDITABLE");
    expect(Object.keys(p).sort()).toEqual(
      [
        "AUTH_BROKER",
        "BILLING",
        "DIRECTORY_BROKER",
        "OPTOUT",
        "SHARING",
        "mcpGateway",
      ].sort(),
    );
    // Backward compatibility with v0.684.2 installs (z.strictObject on mcpGateway):
    // no extra keys such as clientName inside mcpGateway.
    expect(Object.keys(d.calls[0]?.props.mcpGateway ?? {}).sort()).toEqual(
      [
        "email",
        "grantId",
        "hd",
        "issuedAt",
        "method",
        "sub",
        "userId",
        "v",
        "workspaceId",
      ].sort(),
    );
  });

  it("sends no BILLING, OPTOUT, or SHARING when those bindings are absent on the gateway", async () => {
    const d = fakeDispatcher(ok);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    await call(env, mcpPost(t.access_token, LIST), { gates });
    const p = d.calls[0]?.props as unknown as Record<string, unknown>;
    expect(p).not.toHaveProperty("BILLING");
    expect(p).not.toHaveProperty("OPTOUT");
    expect(p).not.toHaveProperty("SHARING");
    expect(p).not.toHaveProperty("LOGIN");
    expect(p).not.toHaveProperty("LOGIN_EDITABLE");
    expect(Object.keys(p).sort()).toEqual(
      ["AUTH_BROKER", "DIRECTORY_BROKER", "mcpGateway"].sort(),
    );
  });

  it("SharingGate forwards signed /xshare/v1/notes with x-oa-gate-install and schedules background delivery", async () => {
    const seen: {
      url: string;
      install: string | null;
      delivery: string | null;
    }[] = [];
    const waited: Promise<unknown>[] = [];
    const env = makeEnv({
      BILLING: {} as Fetcher,
      LOGIN: {
        fetch: async (req: Request) => {
          seen.push({
            url: req.url,
            install: req.headers.get("x-oa-gate-install"),
            delivery: req.headers.get("x-oa-delivery"),
          });
          if (!req.headers.get("x-oa-delivery")) {
            return new Response(null, { status: 202 });
          }
          // Delivery probe returning 404 (no home) still keeps initial 202 private.
          return new Response(null, { status: 404 });
        },
      } as unknown as Fetcher,
    });
    const res = await passSharingGate(
      new Request("https://sharing.oa.internal/xshare/v1/notes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-oa-gate-install": "izzz999yyy88",
        },
        body: JSON.stringify({ note: "signed" }),
      }),
      env,
      { installId: ID },
      gates,
      { waitUntil: (p) => waited.push(p) },
    );
    expect(res.status).toBe(202);
    await Promise.all(waited);
    expect(seen).toEqual([
      {
        url: "https://sharing.oa.internal/xshare/v1/notes",
        install: ID,
        delivery: null,
      },
      {
        url: "https://sharing.oa.internal/xshare/v1/notes",
        install: ID,
        delivery: "1",
      },
    ]);
  });

  it("SharingGate delivers to a verified custom subdomain via gateway HOSTS KV and rejects unmapped/mismatched hosts", async () => {
    const TARGET_ID = "ibbbbbbbbbb2";
    const customHost = "artifacts.finqore.com";
    const contentHost = "finqore.open-artifacts-staging.page";
    const servingVal = formatHostsValue({
      id: TARGET_ID,
      topology: "shared",
      mode: "serving",
      appHost: customHost,
      slug: "finqore",
    });
    let deliveredTo: string | null = null;
    const makeSharingEnv = (hostsMap: Record<string, string>) =>
      makeEnv({
        BILLING: {} as Fetcher,
        HOSTS: {
          get: async (k: string) => hostsMap[k] ?? null,
        } as unknown as KVNamespace,
        LOGIN: {
          fetch: async () =>
            Response.json({
              installId: TARGET_ID,
              topology: "shared",
              op: "accept",
              proof: {
                source: "https://acme.open-artifacts-staging.app",
                destination: `https://${customHost}`,
                x: "pub",
                digest: "dig",
                expires: Math.floor(Date.now() / 1000) + 60,
                home: true,
              },
            }),
        } as unknown as Fetcher,
        TENANT_CONFIG: {
          fetch: async () =>
            Response.json({
              installId: TARGET_ID,
              vars: {
                APP_HOST: customHost,
                CONTENT_HOST: contentHost,
                SESSION_SECRET: "s",
                CONTENT_SIGNING_KEY: "c",
                OWNER_EMAIL: "owner@finqore.com",
              },
            }),
        },
        SHARED_APP: {
          forTenant: async () => ({
            fetch: async (req: Request) => {
              deliveredTo = req.url;
              return new Response(null, { status: 204 });
            },
          }),
        } as unknown as NonNullable<ReturnType<typeof makeEnv>["SHARED_APP"]>,
      });

    const gateReq = () =>
      new Request("https://sharing.oa.internal/xshare/v1/requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    const wait = { waitUntil: () => {} };

    // Verified custom host serving TARGET_ID -> 204 delivered.
    const delivered = await passSharingGate(
      gateReq(),
      makeSharingEnv({ [customHost]: servingVal }),
      { installId: ID },
      gates,
      wait,
    );
    expect(delivered.status).toBe(204);
    expect(deliveredTo).toBe(`https://${customHost}/xshare/v1/requests`);

    // Missing in HOSTS KV -> 404.
    deliveredTo = null;
    const missing = await passSharingGate(
      gateReq(),
      makeSharingEnv({}),
      { installId: ID },
      gates,
      wait,
    );
    expect(missing.status).toBe(404);
    expect(deliveredTo).toBeNull();

    // Mapped to a different install -> 404.
    const wrongOwner = await passSharingGate(
      gateReq(),
      makeSharingEnv({
        [customHost]: formatHostsValue({
          id: ID,
          topology: "shared",
          mode: "serving",
          appHost: customHost,
          slug: "acme",
        }),
      }),
      { installId: ID },
      gates,
      wait,
    );
    expect(wrongOwner.status).toBe(404);
    expect(deliveredTo).toBeNull();
  });

  it("forward() hands out wired SHARING and OPTOUT stubs that execute custom-domain delivery via HOSTS and narrow opt-out checks", async () => {
    const TARGET_ID = "ibbbbbbbbbb2";
    const customHost = "artifacts.finqore.com";
    const contentHost = "finqore.open-artifacts-staging.page";
    const servingVal = formatHostsValue({
      id: TARGET_ID,
      topology: "shared",
      mode: "serving",
      appHost: customHost,
      slug: "finqore",
    });
    let deliveredTo: string | null = null;
    const optoutCalls: { url: string; install: string | null }[] = [];

    let envRef!: ReturnType<typeof makeEnv>;
    const wiredGates: GateExports = {
      BrokerGate: ({ props }) =>
        ({ gate: "broker", ...props }) as unknown as Fetcher,
      BillingGate: ({ props }) =>
        ({ gate: "billing", ...props }) as unknown as Fetcher,
      OptoutGate: ({ props }) =>
        ({
          fetch: (req: Request) => passOptoutGate(req, props, envRef),
        }) as unknown as Fetcher,
      SharingGate: ({ props }) =>
        ({
          fetch: (req: Request) =>
            passSharingGate(req, envRef, props, wiredGates, {
              waitUntil: () => {},
            }),
        }) as unknown as Fetcher,
    };

    const d = fakeDispatcher(async (c) => {
      const shareRes = await c.props.SHARING?.fetch(
        new Request("https://sharing.oa.internal/xshare/v1/requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      const optoutOk = await c.props.OPTOUT?.fetch(
        new Request("https://login.oa.internal/optouts/check", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-oa-kid": "kid1",
            "x-oa-sig": "sig1",
          },
          body: JSON.stringify({
            ts: 1,
            nonce: "n".repeat(16),
            h1: "a".repeat(64),
          }),
        }),
      );
      const optoutBlocked = await c.props.OPTOUT?.fetch(
        new Request("https://login.oa.internal/login-domains", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          shareStatus: shareRes?.status,
          optoutStatus: optoutOk?.status,
          blockedStatus: optoutBlocked?.status,
          blockedGate: optoutBlocked?.headers.get("x-oa-gate"),
        },
      });
    });

    envRef = makeEnv({
      DISPATCHER: d.ns,
      BILLING: {} as Fetcher,
      HOSTS: {
        get: async (k: string) => (k === customHost ? servingVal : null),
      } as unknown as KVNamespace,
      LOGIN: {
        fetch: async (req: Request) => {
          const path = new URL(req.url).pathname;
          if (path === "/optouts/check") {
            optoutCalls.push({
              url: req.url,
              install: req.headers.get("x-oa-gate-install"),
            });
            return Response.json({ optedOut: false });
          }
          return Response.json({
            installId: TARGET_ID,
            topology: "shared",
            op: "accept",
            proof: {
              source: "https://acme.open-artifacts-staging.app",
              destination: `https://${customHost}`,
              x: "pub",
              digest: "dig",
              expires: Math.floor(Date.now() / 1000) + 60,
              home: true,
            },
          });
        },
      } as unknown as Fetcher,
      TENANT_CONFIG: {
        fetch: async () =>
          Response.json({
            installId: TARGET_ID,
            vars: {
              APP_HOST: customHost,
              CONTENT_HOST: contentHost,
              SESSION_SECRET: "s",
              CONTENT_SIGNING_KEY: "c",
              OWNER_EMAIL: "owner@finqore.com",
            },
          }),
      },
      SHARED_APP: {
        forTenant: async () => ({
          fetch: async (req: Request) => {
            deliveredTo = req.url;
            return new Response(null, { status: 204 });
          },
        }),
      } as unknown as NonNullable<ReturnType<typeof makeEnv>["SHARED_APP"]>,
    });

    const t = await tokensFor(envRef, [hosted(ID, "acme")]);
    const res = await call(envRef, mcpPost(t.access_token, LIST), {
      gates: wiredGates,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        shareStatus: 204,
        optoutStatus: 200,
        blockedStatus: 404,
        blockedGate: "1",
      },
    });
    expect(deliveredTo).toBe(`https://${customHost}/xshare/v1/requests`);
    expect(optoutCalls).toEqual([
      { url: "https://login.oa.internal/optouts/check", install: ID },
    ]);
  });
});

describe("what stops a hosted call at the gateway", () => {
  const rpcMessage = async (res: Response) =>
    ((await res.json()) as { error: { message: string } }).error.message;

  it("an install that is suspended, paused or deleting is 403 workspace_unavailable", async () => {
    for (const sql of [
      "UPDATE install_lifecycle SET suspended_at = 5",
      "UPDATE install_lifecycle SET serving_mode = 'paused'",
      "UPDATE install_lifecycle SET deleted_at = 5, purge_at = 9",
    ]) {
      await resetDbs();
      await seedInstall(ID, "acme");
      const d = fakeDispatcher(ok);
      const env = makeEnv({ DISPATCHER: d.ns });
      const t = await tokensFor(env, [hosted(ID, "acme")]);
      await platform.prepare(sql).run();
      const res = await call(env, mcpPost(t.access_token, LIST));
      expect(res.status, sql).toBe(403);
      expect(d.calls, sql).toHaveLength(0);
    }
  });

  it("an install with no lifecycle row is not served", async () => {
    const d = fakeDispatcher(ok);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    await platform.prepare("DELETE FROM install_lifecycle").run();
    const res = await call(env, mcpPost(t.access_token, LIST));
    expect(res.status).toBe(403);
    expect(d.calls).toHaveLength(0);
  });

  it("a grant whose user is gone is 401 and the install is never called", async () => {
    const d = fakeDispatcher(ok);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    await gateway.prepare("DELETE FROM gateway_users").run();
    const res = await call(env, mcpPost(t.access_token, LIST));
    expect(res.status).toBe(401);
    expect(await rpcMessage(res)).toContain("connect again");
    expect(d.calls).toHaveLength(0);
  });

  it("a grant with no proof row is 401 too", async () => {
    const d = fakeDispatcher(ok);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    await gateway.prepare("DELETE FROM hosted_grants").run();
    expect((await call(env, mcpPost(t.access_token, LIST))).status).toBe(401);
  });

  it("the install refusing the identity is 403, and its words do not reach the client", async () => {
    const d = fakeDispatcher(() =>
      Response.json(
        { error: "gateway_identity_refused", reason: "policy:tenant" },
        { status: 401, headers: { "www-authenticate": "Bearer realm=x" } },
      ),
    );
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    const res = await call(env, mcpPost(t.access_token, LIST));
    expect(res.status).toBe(403);
    const text = JSON.stringify(await res.json());
    expect(text).toContain("did not accept your sign-in");
    expect(text).not.toContain("policy:tenant");
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("an install without its gates is 503 workspace_unavailable", async () => {
    const d = fakeDispatcher(() =>
      Response.json({ error: "gateway_gates_missing" }, { status: 503 }),
    );
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    const res = await call(env, mcpPost(t.access_token, LIST));
    expect(res.status).toBe(503);
    expect(await rpcMessage(res)).toBe("workspace is not available");
  });

  it("any other 401 from the install is still 502 upstream_unauthorized", async () => {
    const d = fakeDispatcher(() => new Response("nope", { status: 401 }));
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted(ID, "acme")]);
    const res = await call(env, mcpPost(t.access_token, LIST));
    expect(res.status).toBe(502);
  });

  it("with DISPATCHER undefined, dedicated fails closed with 503 upstream_unavailable while shared serves 200 via SHARED_APP", async () => {
    const sharedTarget = fakeDispatcher(ok);
    const lookup = vi.fn(async () =>
      Response.json({
        installId: ID,
        vars: {
          APP_HOST: "acme.open-artifacts-staging.app",
          CONTENT_HOST: "acme.open-artifacts-staging.page",
          SESSION_SECRET: "s",
          CONTENT_SIGNING_KEY: "c",
          OWNER_EMAIL: "owner@example.test",
        },
      }),
    );
    const env = makeEnv({
      DISPATCHER: undefined,
      TENANT_CONFIG: { fetch: lookup },
      SHARED_APP: {
        forTenant: async (props) => sharedTarget.ns.get("shared", { props }),
      },
    });
    const t = await tokensFor(env, [hosted(ID, "acme")]);

    const dedRes = await call(env, mcpPost(t.access_token, LIST), { gates });
    expect(dedRes.status).toBe(503);
    expect(dedRes.headers.get("www-authenticate")).toBeNull();
    expect(await rpcMessage(dedRes)).toBe("workspace is unavailable");
    expect(lookup).not.toHaveBeenCalled();
    expect(sharedTarget.calls).toHaveLength(0);

    await platform
      .prepare("UPDATE installs SET topology = 'shared' WHERE id = ?")
      .bind(ID)
      .run();
    const sharedRes = await call(env, mcpPost(t.access_token, LIST), { gates });
    expect(sharedRes.status).toBe(200);
    expect(sharedTarget.calls).toHaveLength(1);
    expect(sharedTarget.calls[0]?.props.mcpGateway.workspaceId).toBe(
      `hosted:${ID}`,
    );
  });

  it("routes a hosted shared workspace on a custom subdomain (cloud #1090) with its custom appHost", async () => {
    const customHost = "artifacts.finqore.com";
    await platform
      .prepare(
        "UPDATE installs SET topology = 'shared', slug = 'finqore', app_host = ?1, content_host = 'finqore.open-artifacts-staging.page' WHERE id = ?2",
      )
      .bind(customHost, ID)
      .run();
    const sharedTarget = fakeDispatcher(ok);
    const env = makeEnv({
      DISPATCHER: undefined,
      BILLING: {} as Fetcher,
      TENANT_CONFIG: {
        fetch: async () =>
          Response.json({
            installId: ID,
            vars: {
              APP_HOST: customHost,
              CONTENT_HOST: "finqore.open-artifacts-staging.page",
              SESSION_SECRET: "s",
              CONTENT_SIGNING_KEY: "c",
              OWNER_EMAIL: "owner@finqore.com",
            },
          }),
      },
      SHARED_APP: {
        forTenant: async (props) => sharedTarget.ns.get("shared", { props }),
      },
    });
    const ws = {
      id: `hosted:${ID}`,
      kind: "hosted" as const,
      slug: "finqore",
      origin: `https://${customHost}`,
      installId: ID,
    };
    const t = await tokensFor(env, [ws]);
    const res = await call(env, mcpPost(t.access_token, LIST), { gates });
    expect(res.status).toBe(200);
    expect(sharedTarget.calls).toHaveLength(1);
    expect(sharedTarget.calls[0]?.url).toBe(`https://${customHost}/mcp`);
    expect(sharedTarget.calls[0]?.props.BILLING).toEqual({
      gate: "billing",
      installId: ID,
      appHost: customHost,
    });
    const fakeGrant = {
      id: "g1",
      clientId: "c1",
      userId: "u1",
      defaultWorkspaceId: ws.id,
      workspaces: [ws],
      createdAt: T,
    };
    expect(resolveWorkspace(fakeGrant, "finqore")?.id).toBe(ws.id);
    expect(resolveWorkspace(fakeGrant, customHost)?.id).toBe(ws.id);
    expect(resolveWorkspace(fakeGrant, `https://${customHost}`)?.id).toBe(
      ws.id,
    );
  });
});
