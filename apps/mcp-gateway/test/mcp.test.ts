import { beforeEach, describe, expect, it, vi } from "vitest";
import { LIST_WORKSPACES_TOOL } from "../src/mcp.js";
import {
  call,
  custom,
  type DispatchCall,
  fakeDispatcher,
  form,
  hosted,
  makeEnv,
  mcpPost,
  ORIGIN,
  publicResolver,
  resetDbs,
  seedInstall,
  setInstallState,
  tokensFor,
} from "./helpers.js";

beforeEach(async () => {
  await resetDbs();
  await seedInstall("iaaaaaaaaaa1", "acme");
  await seedInstall("ibbbbbbbbbb2", "beta");
  await seedInstall("icccccccccc3", "gamma");
});

const UPSTREAM_TOOLS = [
  {
    name: "publish_artifact",
    title: "Publish Artifact",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
    },
    annotations: {
      title: "Publish Artifact",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  { name: "list_artifacts", inputSchema: { type: "object" } },
];

/** A hosted upstream: answers tools/list with UPSTREAM_TOOLS and echoes tools/call. */
function upstream(call: DispatchCall): Response {
  const msg = call.body ? JSON.parse(call.body) : null;
  if (msg?.method === "tools/list")
    return Response.json({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: UPSTREAM_TOOLS },
    });
  if (msg?.method === "tools/call")
    return Response.json(
      {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [
            {
              type: "text",
              text: `${call.script}:${JSON.stringify(msg.params.arguments)}`,
            },
          ],
        },
      },
      { headers: { "set-cookie": "upstream=1", "mcp-session-id": "sess-up" } },
    );
  return Response.json({ jsonrpc: "2.0", id: msg?.id ?? null, result: {} });
}

const toolsList = (id = 1, params?: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/list",
  ...(params ? { params } : {}),
});
const toolsCall = (name: string, args: unknown, id = 2) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("one authorized workspace: transparent passthrough", () => {
  it("tools/list and tools/call reach the install's script byte for byte, with zero schema changes", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted("iaaaaaaaaaa1", "acme")]);

    const listBody = JSON.stringify(toolsList());
    const list = await call(
      env,
      mcpPost(t.access_token, listBody, {
        "mcp-session-id": "sess-1",
        "mcp-protocol-version": "2025-06-18",
      }),
    );
    expect(list.status).toBe(200);
    expect(((await list.json()) as { result: unknown }).result).toEqual({
      tools: UPSTREAM_TOOLS,
    });

    const callBody = JSON.stringify(
      toolsCall("publish_artifact", { title: "x", workspace: "kept-as-is" }),
    );
    const res = await call(env, mcpPost(t.access_token, callBody));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();

    expect(d.calls.map((c) => c.script)).toEqual([
      "oa-s-iaaaaaaaaaa1",
      "oa-s-iaaaaaaaaaa1",
    ]);
    expect(d.calls[0].body).toBe(listBody);
    expect(d.calls[1].body).toBe(callBody); // no stripping with one workspace
    expect(d.calls[0].url).toBe("https://acme.open-artifacts-staging.app/mcp");
    expect(d.calls[0].headers.get("mcp-session-id")).toBe("sess-1");
    expect(d.calls[0].headers.get("mcp-protocol-version")).toBe("2025-06-18");
    // The gateway's bearer token never reaches the install; its identity goes in props.
    expect(d.calls[0].headers.get("authorization")).toBeNull();
    expect(d.calls[0].props).toEqual({
      mcpGateway: {
        v: 1,
        grantId: expect.stringMatching(/^oagw_g_/),
        userId: "user-1",
        workspaceId: "hosted:iaaaaaaaaaa1",
        email: "ada@example.com",
        issuedAt: expect.any(Number),
        method: "email",
        sub: null,
        hd: null,
      },
    });
  });

  it("uses the shared App with the same verified MCP identity and no bearer, refusing stale tenant config", async () => {
    const id = "iaaaaaaaaaa1";
    const d = fakeDispatcher(upstream);
    const target = fakeDispatcher(upstream);
    let tenant = id;
    const env = makeEnv({
      DISPATCHER: d.ns,
      TENANT_CONFIG: {
        fetch: async () =>
          Response.json({
            installId: tenant,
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
        forTenant: async (props) => target.ns.get("shared", { props }),
      },
    });
    await env.PLATFORM_DB.prepare(
      "UPDATE installs SET topology='shared' WHERE id=?",
    )
      .bind(id)
      .run();
    const t = await tokensFor(env, [hosted(id, "acme")]);
    const req = () => mcpPost(t.access_token, JSON.stringify(toolsList()));
    expect((await call(env, req())).status).toBe(200);
    expect(target.calls[0].props).toMatchObject({
      TENANT: { installId: id },
      mcpGateway: { workspaceId: "hosted:" + id, email: "ada@example.com" },
    });
    expect(target.calls[0].headers.get("authorization")).toBeNull();
    tenant = "ibbbbbbbbbb2";
    expect((await call(env, req())).status).toBe(502);
    expect(target.calls).toHaveLength(1);
    expect(d.calls).toEqual([]);
  });

  it("GET (SSE) and DELETE pass through too", async () => {
    const d = fakeDispatcher(
      () =>
        new Response("event: ping\ndata: {}\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted("iaaaaaaaaaa1", "acme")]);
    const get = await call(
      env,
      new Request(`${ORIGIN}/mcp`, {
        headers: {
          authorization: `Bearer ${t.access_token}`,
          accept: "text/event-stream",
        },
      }),
    );
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toBe("text/event-stream");
    await call(
      env,
      new Request(`${ORIGIN}/mcp`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${t.access_token}` },
      }),
    );
    expect(d.calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
  });

  it("an install that is deleting or deleted stops at the next call (403), without dispatch", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted("iaaaaaaaaaa1", "acme")]);
    expect((await call(env, mcpPost(t.access_token, toolsList()))).status).toBe(
      200,
    );
    await setInstallState("iaaaaaaaaaa1", "deleting");
    const res = await call(env, mcpPost(t.access_token, toolsList()));
    expect(res.status).toBe(403);
    expect(d.calls).toHaveLength(1);
  });

  it("an upstream that refuses the gateway's credential is a 502, never its challenge", async () => {
    const d = fakeDispatcher(
      () =>
        new Response("no", {
          status: 401,
          headers: {
            "www-authenticate": 'Bearer resource_metadata="https://acme/x"',
          },
        }),
    );
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, [hosted("iaaaaaaaaaa1", "acme")]);
    const res = await call(env, mcpPost(t.access_token, toolsList()));
    expect(res.status).toBe(502);
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("refuses a stale dedicated workspace without a namespace and serves its shared mapping", async () => {
    const id = "iaaaaaaaaaa1";
    const target = fakeDispatcher(upstream);
    const lookup = vi.fn(async () =>
      Response.json({
        installId: id,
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
      TENANT_CONFIG: { fetch: lookup },
      SHARED_APP: {
        forTenant: async (props) => target.ns.get("shared", { props }),
      },
    });
    delete env.DISPATCHER;
    const t = await tokensFor(env, [hosted(id, "acme")]);
    const send = () => call(env, mcpPost(t.access_token, toolsList()));
    const refused = await send();
    expect(refused.status).toBe(503);
    expect(refused.headers.get("www-authenticate")).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    expect(target.calls).toHaveLength(0);
    await env.PLATFORM_DB.prepare(
      "UPDATE installs SET topology='shared' WHERE id=?",
    )
      .bind(id)
      .run();
    expect((await send()).status).toBe(200);
    expect(target.calls).toHaveLength(1);
  });

  it("a dispatch failure (deleted script) is a 502", async () => {
    const env = makeEnv({
      DISPATCHER: {
        get: () => ({
          fetch: async () => {
            throw new Error("Worker not found");
          },
        }),
      } as unknown as DispatchNamespace,
    });
    const t = await tokensFor(env, [hosted("iaaaaaaaaaa1", "acme")]);
    expect((await call(env, mcpPost(t.access_token, toolsList()))).status).toBe(
      502,
    );
  });

  it("is rate limited per grant", async () => {
    const keys: string[] = [];
    const env = makeEnv({
      DISPATCHER: fakeDispatcher(upstream).ns,
      RL_GW_MCP: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: false };
        },
      } as RateLimit,
    });
    const t = await tokensFor(env, [hosted("iaaaaaaaaaa1", "acme")]);
    expect((await call(env, mcpPost(t.access_token, toolsList()))).status).toBe(
      429,
    );
    expect(keys[0]).toMatch(/^mcp:oagw_g_/);
  });
});

describe("custom / self-hosted workspace forwarding", () => {
  function fakeUpstream() {
    const seen: { url: string; init: RequestInit; body: string }[] = [];
    const fetcher = (async (u: string, init: RequestInit) => {
      const body = init.body ? await new Response(init.body).text() : "";
      seen.push({ url: u, init, body });
      const msg = body ? JSON.parse(body) : null;
      if (msg?.method === "tools/list")
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [{ name: "custom_tool", inputSchema: { type: "object" } }],
          },
        });
      return Response.json({
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        result: { content: [{ type: "text", text: "custom" }] },
      });
    }) as unknown as typeof fetch;
    return { seen, fetcher };
  }

  it("forwards to <origin>/mcp with the decrypted upstream token, through the SSRF guard, never following redirects", async () => {
    const env = makeEnv();
    const t = await tokensFor(env, [
      custom("artifacts.example.com", "upstream-at-123"),
    ]);
    // At rest, the upstream token is sealed (AES-256-GCM), never in the clear.
    const row = await env.GATEWAY_DB.prepare(
      "SELECT upstream_access_sealed, upstream_refresh_sealed FROM grant_workspaces",
    ).first<{
      upstream_access_sealed: string;
      upstream_refresh_sealed: string;
    }>();
    expect(row?.upstream_access_sealed).toMatch(/^v1\./);
    expect(JSON.stringify(row)).not.toContain("upstream-at-123");
    expect(JSON.stringify(row)).not.toContain("upstream-rt-secret");

    const u = fakeUpstream();
    const body = JSON.stringify(toolsList());
    const res = await call(env, mcpPost(t.access_token, body), {
      fetcher: u.fetcher,
      resolve: publicResolver,
    });
    expect(res.status).toBe(200);
    expect(u.seen).toHaveLength(1);
    expect(u.seen[0].url).toBe("https://artifacts.example.com/mcp");
    expect(u.seen[0].body).toBe(body);
    expect(new Headers(u.seen[0].init.headers).get("authorization")).toBe(
      "Bearer upstream-at-123",
    );
    expect(u.seen[0].init.redirect).toBe("manual");
  });

  it("refuses to reach a custom host that resolves to a private address", async () => {
    const env = makeEnv();
    const t = await tokensFor(env, [custom("rebind.example.com")]);
    const u = fakeUpstream();
    const res = await call(env, mcpPost(t.access_token, toolsList()), {
      fetcher: u.fetcher,
      resolve: async () => ["169.254.169.254"],
    });
    expect(res.status).toBe(502);
    expect(u.seen).toHaveLength(0);
  });

  it("an upstream timeout is a 504", async () => {
    const env = makeEnv();
    const t = await tokensFor(env, [custom("slow.example.com")]);
    const fetcher = (async () => {
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof fetch;
    expect(
      (
        await call(env, mcpPost(t.access_token, toolsList()), {
          fetcher,
          resolve: publicResolver,
        })
      ).status,
    ).toBe(504);
  });

  it("a wrong GATEWAY_TOKEN_KEY cannot open the sealed token (502, nothing sent)", async () => {
    const env = makeEnv();
    const t = await tokensFor(env, [custom("artifacts.example.com")]);
    const u = fakeUpstream();
    const rotated = makeEnv({
      GATEWAY_TOKEN_KEY: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
    });
    const res = await call(rotated, mcpPost(t.access_token, toolsList()), {
      fetcher: u.fetcher,
      resolve: publicResolver,
    });
    expect(res.status).toBe(502);
    expect(u.seen).toHaveLength(0);
  });
});

describe("two or more authorized workspaces", () => {
  const three = () => [
    hosted("iaaaaaaaaaa1", "acme"),
    hosted("ibbbbbbbbbb2", "beta"),
    custom("artifacts.example.com", "up-tok"),
  ];

  it("tools/list: list_workspaces first, with all 5 annotations, and an optional workspace selector on every tool", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, three(), "hosted:ibbbbbbbbbb2");
    const res = await call(env, mcpPost(t.access_token, toolsList(7)));
    const out = (await res.json()) as {
      id: number;
      // biome-ignore lint/suspicious/noExplicitAny: an untyped MCP tools/list payload
      result: { tools: Array<Record<string, any>> };
    };
    expect(out.id).toBe(7);
    expect(d.calls.map((c) => c.script)).toEqual(["oa-s-ibbbbbbbbbb2"]); // the default workspace
    const [lw, ...rest] = out.result.tools;
    expect(lw.name).toBe("list_workspaces");
    expect(lw.title).toBe("List Workspaces");
    expect(lw.annotations).toEqual({
      title: "List Workspaces",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(rest.map((x) => x.name)).toEqual([
      "publish_artifact",
      "list_artifacts",
    ]);
    for (const tool of rest) {
      expect(tool.inputSchema.properties.workspace.type).toBe("string");
      expect(tool.inputSchema.required ?? []).not.toContain("workspace");
    }
    // Upstream schema and annotations otherwise untouched.
    expect(rest[0].inputSchema.properties.title).toEqual({ type: "string" });
    expect(rest[0].inputSchema.required).toEqual(["title"]);
    expect(rest[0].annotations).toEqual(UPSTREAM_TOOLS[0].annotations);
  });

  it("tools/list over SSE is decorated too; a later page gets no second list_workspaces", async () => {
    const d = fakeDispatcher((c) => {
      const msg = JSON.parse(c.body);
      return new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: UPSTREAM_TOOLS } })}\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    });
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, three());
    const sse = await (
      await call(env, mcpPost(t.access_token, toolsList(3)))
    ).text();
    const data = JSON.parse(
      sse
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) as string,
    );
    expect(data.result.tools[0].name).toBe("list_workspaces");
    expect(sse).toContain("event: message");
    const page2 = await (
      await call(env, mcpPost(t.access_token, toolsList(4, { cursor: "c2" })))
    ).text();
    const d2 = JSON.parse(
      page2
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) as string,
    );
    expect(d2.result.tools.map((x: { name: string }) => x.name)).toEqual([
      "publish_artifact",
      "list_artifacts",
    ]);
  });

  it("list_workspaces is answered by the gateway with every authorized workspace and the default", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, three(), "hosted:ibbbbbbbbbb2");
    const out = (await (
      await call(env, mcpPost(t.access_token, toolsCall("list_workspaces", {})))
    ).json()) as {
      result: {
        structuredContent: { workspaces: unknown[] };
        content: { text: string }[];
      };
    };
    expect(out.result.structuredContent.workspaces).toEqual([
      {
        slug: "acme",
        origin: "https://acme.open-artifacts-staging.app",
        kind: "hosted",
        default: false,
      },
      {
        slug: "beta",
        origin: "https://beta.open-artifacts-staging.app",
        kind: "hosted",
        default: true,
      },
      {
        slug: "artifacts.example.com",
        origin: "https://artifacts.example.com",
        kind: "custom",
        default: false,
      },
    ]);
    expect(JSON.parse(out.result.content[0].text)).toEqual(
      out.result.structuredContent,
    );
    expect(d.calls).toHaveLength(0);
    expect(LIST_WORKSPACES_TOOL.annotations.readOnlyHint).toBe(true);
  });

  it("a call without workspace goes to the default; with a slug or origin, to that workspace, selector stripped", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, three(), "hosted:ibbbbbbbbbb2");
    const text = async (args: unknown) =>
      (
        (await (
          await call(
            env,
            mcpPost(t.access_token, toolsCall("publish_artifact", args), {
              "mcp-session-id": "s-default",
            }),
          )
        ).json()) as {
          result: { content: { text: string }[] };
        }
      ).result.content[0].text;

    expect(await text({ title: "a" })).toBe('oa-s-ibbbbbbbbbb2:{"title":"a"}');
    expect(await text({ title: "b", workspace: "acme" })).toBe(
      'oa-s-iaaaaaaaaaa1:{"title":"b"}',
    );
    expect(
      await text({
        title: "c",
        workspace: "https://acme.open-artifacts-staging.app/",
      }),
    ).toBe('oa-s-iaaaaaaaaaa1:{"title":"c"}');
    expect(
      await text({ title: "d", workspace: "ACME.open-artifacts-staging.app" }),
    ).toBe('oa-s-iaaaaaaaaaa1:{"title":"d"}');
    expect(await text({ title: "e", workspace: "" })).toBe(
      'oa-s-ibbbbbbbbbb2:{"title":"e"}',
    );
    // The default workspace keeps the client's session; another workspace never sees it.
    const toAcme = d.calls.filter((c) => c.script === "oa-s-iaaaaaaaaaa1");
    expect(toAcme.every((c) => c.headers.get("mcp-session-id") === null)).toBe(
      true,
    );
    expect(
      d.calls
        .find((c) => c.script === "oa-s-ibbbbbbbbbb2")
        ?.headers.get("mcp-session-id"),
    ).toBe("s-default");
  });

  it("routes a selector naming the custom workspace through the SSRF-guarded upstream", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, three());
    const seen: { url: string; body: string; auth: string | null }[] = [];
    const fetcher = (async (u: string, init: RequestInit) => {
      seen.push({
        url: u,
        body: await new Response(init.body).text(),
        auth: new Headers(init.headers).get("authorization"),
      });
      return Response.json({ jsonrpc: "2.0", id: 2, result: { content: [] } });
    }) as unknown as typeof fetch;
    const res = await call(
      env,
      mcpPost(
        t.access_token,
        toolsCall("publish_artifact", {
          title: "x",
          workspace: "https://artifacts.example.com",
        }),
      ),
      {
        fetcher,
        resolve: publicResolver,
      },
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      {
        url: "https://artifacts.example.com/mcp",
        body: JSON.stringify(toolsCall("publish_artifact", { title: "x" })),
        auth: "Bearer up-tok",
      },
    ]);
    expect(d.calls).toHaveLength(0);
  });

  it("rejects a workspace outside the grant with 403, reaching nothing", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    // gamma exists and is active, but this grant covers acme and beta only.
    const t = await tokensFor(env, [
      hosted("iaaaaaaaaaa1", "acme"),
      hosted("ibbbbbbbbbb2", "beta"),
    ]);
    for (const workspace of [
      "gamma",
      "icccccccccc3",
      "https://gamma.open-artifacts-staging.app",
      "https://evil.example.com",
      "acme.evil.com",
      42,
      { slug: "acme" },
    ]) {
      const res = await call(
        env,
        mcpPost(
          t.access_token,
          toolsCall("publish_artifact", { workspace }, 9),
        ),
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as {
        id: number;
        error: { code: number };
      };
      expect(body.id).toBe(9);
      expect(body.error.code).toBe(-32003);
    }
    expect(d.calls).toHaveLength(0);
  });

  it("two users' grants are isolated: one token never reaches the other's workspace", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const a = await tokensFor(env, [
      hosted("iaaaaaaaaaa1", "acme"),
      hosted("ibbbbbbbbbb2", "beta"),
    ]);
    await tokensFor(env, [
      hosted("icccccccccc3", "gamma"),
      hosted("ibbbbbbbbbb2", "beta"),
    ]);
    expect(
      (
        await call(
          env,
          mcpPost(
            a.access_token,
            toolsCall("publish_artifact", { workspace: "gamma" }),
          ),
        )
      ).status,
    ).toBe(403);
    expect(d.calls).toHaveLength(0);
  });

  it("a rewritten tools/list drops the upstream's content-encoding and content-length", async () => {
    for (const type of ["application/json", "text/event-stream"]) {
      const d = fakeDispatcher((c) => {
        const msg = JSON.parse(c.body);
        const payload = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: UPSTREAM_TOOLS },
        });
        const body =
          type === "application/json" ? payload : `data: ${payload}\n\n`;
        return new Response(body, {
          headers: {
            "content-type": type,
            "content-encoding": "gzip",
            "content-length": "17",
          },
        });
      });
      const env = makeEnv({ DISPATCHER: d.ns });
      const t = await tokensFor(env, three());
      const res = await call(env, mcpPost(t.access_token, toolsList(3)));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(res.headers.get("content-length")).toBeNull();
      expect(res.headers.get("content-type")).toBe(type);
      const text = await res.text();
      expect(text).toContain('"list_workspaces"');
    }
  });

  it("caps a chunked body with no Content-Length at 4 MiB, without reading the rest", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, three());
    const MiB = new Uint8Array(1024 * 1024).fill(0x20); // spaces: valid JSON padding
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulls++;
        ctrl.enqueue(MiB); // endless: only a cap ends this read
      },
    });
    const req = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${t.access_token}`,
      },
      body,
    });
    expect(req.headers.get("content-length")).toBeNull();
    const res = await call(env, req);
    expect(res.status).toBe(413);
    expect(pulls).toBeLessThan(10);
    expect(d.calls).toHaveLength(0);
  });

  it("refuses JSON-RPC batches and unparsable bodies", async () => {
    const env = makeEnv({ DISPATCHER: fakeDispatcher(upstream).ns });
    const t = await tokensFor(env, three());
    expect(
      (
        await call(
          env,
          mcpPost(t.access_token, [
            toolsCall("publish_artifact", { workspace: "gamma" }),
          ]),
        )
      ).status,
    ).toBe(400);
    expect((await call(env, mcpPost(t.access_token, "{not json"))).status).toBe(
      400,
    );
  });

  it("other methods (initialize, ping, resources/*) go to the default workspace unchanged", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, three(), "hosted:iaaaaaaaaaa1");
    const init = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    await call(env, mcpPost(t.access_token, init));
    expect(d.calls[0]).toMatchObject({
      script: "oa-s-iaaaaaaaaaa1",
      body: init,
    });
  });

  it("revoking the grant's refresh token stops every workspace on the next call", async () => {
    const d = fakeDispatcher(upstream);
    const env = makeEnv({ DISPATCHER: d.ns });
    const t = await tokensFor(env, three());
    expect(
      (
        await call(
          env,
          mcpPost(
            t.access_token,
            toolsCall("publish_artifact", { workspace: "beta" }),
          ),
        )
      ).status,
    ).toBe(200);
    await call(
      env,
      form("/oauth/revoke", { token: t.refresh_token, client_id: t.clientId }),
    );
    expect(
      (
        await call(
          env,
          mcpPost(
            t.access_token,
            toolsCall("publish_artifact", { workspace: "beta" }),
          ),
        )
      ).status,
    ).toBe(401);
    expect(d.calls).toHaveLength(1);
  });
});
