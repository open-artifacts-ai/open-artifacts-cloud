// What a hosted install is told on every gateway call (cloud #849 Slice 3,
// contract 1.1 and 4): the person's identity as props v1, next to the broker
// and billing gates; and what the gateway does with the install's refusals.

import { env as testEnv } from "cloudflare:workers";
import { formatHostsValue } from "@oa/provision/names";
import { stripNameControls } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { passSharingGate } from "../../dispatch/src/sharing-gate.js";
import { resolveWorkspace } from "../src/mcp.js";
import { passOptoutGate } from "../src/optout-gate.js";
import { authenticate } from "../src/store.js";
import {
  GATEWAY_CLIENT_NAME_MAX,
  type GateExports,
  normalizeGatewayClientName,
} from "../src/upstream.js";
import {
  call,
  fakeDispatcher,
  hosted,
  makeEnv,
  mcpPost,
  REDIRECT,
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
    // When the OAuth client registered without client_name, clientName is omitted
    // entirely (exact 9 keys in mcpGateway, never empty/null/undefined).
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

describe("clientName propagation in props v1 (cloud #869)", () => {
  const BASE_PROPS_KEYS = [
    "email",
    "grantId",
    "hd",
    "issuedAt",
    "method",
    "sub",
    "userId",
    "v",
    "workspaceId",
  ].sort();

  /** Mirrors v0.686.0 apps/server/src/mcp/gateway-entry.ts GatewayPropsSchema.clientName checks. */
  const assertValidServerClientName = (clientName: string | undefined) => {
    expect(typeof clientName).toBe("string");
    const s = clientName as string;
    // Raw UTF-16 length <= GATEWAY_CLIENT_NAME_MAX * 2 (Zod .max(240) pre-transform).
    expect(s.length).toBeLessThanOrEqual(GATEWAY_CLIENT_NAME_MAX * 2);
    // Idempotent under server stripGatewayClientName (no bidi/invisible/Cc/leading/trailing spaces).
    const stripped = stripNameControls(s)
      .replace(/\p{Cc}/gu, "")
      .trim();
    expect(stripped).toBe(s);
    expect(s.length).toBeGreaterThanOrEqual(1);
    expect([...s].length).toBeLessThanOrEqual(GATEWAY_CLIENT_NAME_MAX);
    // No lone surrogate halves from naive UTF-16 slicing.
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        s,
      ),
    ).toBe(false);
  };

  const clientMetaWithName = (client_name: string) => ({
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    client_name,
  });

  it("propagates registered client_name on both dedicated and shared hosted installs", async () => {
    const dedicated = fakeDispatcher(ok);
    const dedEnv = makeEnv({ DISPATCHER: dedicated.ns });
    const dedTokens = await tokensFor(
      dedEnv,
      [hosted(ID, "acme")],
      undefined,
      undefined,
      clientMetaWithName("Claude Desktop"),
    );
    const grant = await authenticate(gateway, dedTokens.access_token);
    expect(grant?.clientName).toBe("Claude Desktop");

    const dedRes = await call(dedEnv, mcpPost(dedTokens.access_token, LIST), {
      gates,
    });
    expect(dedRes.status).toBe(200);
    const dedProps = dedicated.calls[0]?.props.mcpGateway;
    expect(dedProps?.clientName).toBe("Claude Desktop");
    assertValidServerClientName(dedProps?.clientName);
    expect(Object.keys(dedProps ?? {}).sort()).toEqual(
      [...BASE_PROPS_KEYS, "clientName"].sort(),
    );

    await platform
      .prepare("UPDATE installs SET topology = 'shared' WHERE id = ?")
      .bind(ID)
      .run();
    const shared = fakeDispatcher(ok);
    const sharedEnv = makeEnv({
      DISPATCHER: undefined,
      TENANT_CONFIG: {
        fetch: async () =>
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
      },
      SHARED_APP: {
        forTenant: async (props) => shared.ns.get("shared", { props }),
      },
    });
    const sharedTokens = await tokensFor(
      sharedEnv,
      [hosted(ID, "acme")],
      undefined,
      undefined,
      clientMetaWithName("ChatGPT"),
    );
    const sharedRes = await call(
      sharedEnv,
      mcpPost(sharedTokens.access_token, LIST),
      { gates },
    );
    expect(sharedRes.status).toBe(200);
    const sharedProps = shared.calls[0]?.props.mcpGateway;
    expect(sharedProps?.clientName).toBe("ChatGPT");
    assertValidServerClientName(sharedProps?.clientName);
    expect(Object.keys(sharedProps ?? {}).sort()).toEqual(
      [...BASE_PROPS_KEYS, "clientName"].sort(),
    );
  });

  it("omits clientName entirely when missing, empty, whitespace-only, or control-only", async () => {
    const cases: Array<[string, Record<string, unknown> | undefined]> = [
      ["missing client_name", undefined],
      ["empty string", clientMetaWithName("")],
      ["whitespace-only", clientMetaWithName("   \t\n  ")],
      [
        "control-and-bidi-only",
        clientMetaWithName("\u202e\u0007\u0085  \u200b\ufeff"),
      ],
    ];
    for (const [label, meta] of cases) {
      await resetDbs();
      await seedInstall(ID, "acme");
      const d = fakeDispatcher(ok);
      const env = makeEnv({ DISPATCHER: d.ns });
      const t = await tokensFor(
        env,
        [hosted(ID, "acme")],
        undefined,
        undefined,
        meta,
      );
      const res = await call(env, mcpPost(t.access_token, LIST), { gates });
      expect(res.status, label).toBe(200);
      const gw = d.calls[0]?.props.mcpGateway;
      expect(gw, label).toBeDefined();
      expect("clientName" in (gw ?? {}), label).toBe(false);
      expect(Object.keys(gw ?? {}).sort(), label).toEqual(BASE_PROPS_KEYS);
    }
  });

  it("strips embedded bidi, invisible, C0, DEL, and C1 control characters before sending", async () => {
    const d = fakeDispatcher(ok);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(
      env,
      [hosted(ID, "acme")],
      undefined,
      undefined,
      clientMetaWithName(
        "  \u202eClaude\u0007\u0085 \u200bDesktop\u007f\u2066  ",
      ),
    );
    const res = await call(env, mcpPost(t.access_token, LIST), { gates });
    expect(res.status).toBe(200);
    const clientName = d.calls[0]?.props.mcpGateway.clientName;
    expect(clientName).toBe("Claude Desktop");
    assertValidServerClientName(clientName);
  });

  it("truncates long client_name (>120 code points, including astral emoji) safely for v0.686.0 GatewayPropsSchema", async () => {
    // 1. DCR max 200 ASCII characters -> truncated to 120.
    const d1 = fakeDispatcher(ok);
    const env1 = makeEnv({ DISPATCHER: d1.ns });
    const t1 = await tokensFor(
      env1,
      [hosted(ID, "acme")],
      undefined,
      undefined,
      clientMetaWithName("A".repeat(200)),
    );
    expect((await call(env1, mcpPost(t1.access_token, LIST))).status).toBe(200);
    const n1 = d1.calls[0]?.props.mcpGateway.clientName;
    expect(n1).toBe("A".repeat(GATEWAY_CLIENT_NAME_MAX));
    assertValidServerClientName(n1);

    // 2. Boundary with surrogate pair at code point 120 (119 ASCII + rocket emoji + extra).
    const d2 = fakeDispatcher(ok);
    const env2 = makeEnv({ DISPATCHER: d2.ns });
    const t2 = await tokensFor(
      env2,
      [hosted(ID, "acme")],
      undefined,
      undefined,
      clientMetaWithName(`${"a".repeat(119)}🚀Z`),
    );
    expect((await call(env2, mcpPost(t2.access_token, LIST))).status).toBe(200);
    const n2 = d2.calls[0]?.props.mcpGateway.clientName;
    expect(n2).toBe(`${"a".repeat(119)}🚀`);
    expect([...(n2 ?? "")].length).toBe(GATEWAY_CLIENT_NAME_MAX);
    assertValidServerClientName(n2);

    // 3. 150 astral emoji (300 UTF-16 code units) directly in oauth_clients -> 120 emoji (240 UTF-16 units).
    const d3 = fakeDispatcher(ok);
    const env3 = makeEnv({ DISPATCHER: d3.ns });
    const t3 = await tokensFor(
      env3,
      [hosted(ID, "acme")],
      undefined,
      undefined,
      clientMetaWithName("placeholder"),
    );
    await gateway
      .prepare("UPDATE oauth_clients SET client_name = ? WHERE client_id = ?")
      .bind("🚀".repeat(150), t3.clientId)
      .run();
    expect((await call(env3, mcpPost(t3.access_token, LIST))).status).toBe(200);
    const n3 = d3.calls[0]?.props.mcpGateway.clientName;
    expect(n3).toBe("🚀".repeat(GATEWAY_CLIENT_NAME_MAX));
    expect([...(n3 ?? "")].length).toBe(GATEWAY_CLIENT_NAME_MAX);
    expect(n3?.length).toBe(GATEWAY_CLIENT_NAME_MAX * 2);
    assertValidServerClientName(n3);

    // 4. Trailing whitespace at the 120-code-point cut boundary is trimmed cleanly.
    const d4 = fakeDispatcher(ok);
    const env4 = makeEnv({ DISPATCHER: d4.ns });
    const t4 = await tokensFor(
      env4,
      [hosted(ID, "acme")],
      undefined,
      undefined,
      clientMetaWithName(`${"a".repeat(119)}   tail`),
    );
    expect((await call(env4, mcpPost(t4.access_token, LIST))).status).toBe(200);
    const n4 = d4.calls[0]?.props.mcpGateway.clientName;
    expect(n4).toBe("a".repeat(119));
    assertValidServerClientName(n4);
  });

  it("normalizeGatewayClientName handles edge inputs directly", () => {
    expect(normalizeGatewayClientName(undefined)).toBeUndefined();
    expect(normalizeGatewayClientName(null)).toBeUndefined();
    expect(normalizeGatewayClientName("")).toBeUndefined();
    expect(normalizeGatewayClientName("   \r\n\t  ")).toBeUndefined();
    expect(
      normalizeGatewayClientName("\u202e\u0007\u0085\u009f\u200b\ufeff"),
    ).toBeUndefined();
    expect(normalizeGatewayClientName("  Cursor  ")).toBe("Cursor");
    expect(normalizeGatewayClientName("x".repeat(120))).toBe("x".repeat(120));
    expect(normalizeGatewayClientName("x".repeat(121))).toBe("x".repeat(120));
    const emojis = normalizeGatewayClientName("🎉".repeat(130));
    expect(emojis).toBe("🎉".repeat(120));
    assertValidServerClientName(emojis);
  });
});
