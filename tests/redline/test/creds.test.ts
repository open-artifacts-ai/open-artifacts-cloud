import { describe, expect, it, vi } from "vitest";
import {
  authorizeCode,
  authorizeRefused,
  checkMcpMemoryTokenIsolation,
  checkPairMcpMemoryTokenIsolation,
  expectMcpOk,
  expectStatus401,
  KV_CACHE_TTL_MS,
  KV_SETTLE_SLACK_MS,
  kvCaseTimeout,
  type McpMemoryIsolationResult,
  MEMORY_MCP_MIN_VERSION,
  oauthStoreMode,
  once,
  slot,
  slotValue,
  targetVersion,
  tokenRefused,
  untilKvSettled,
} from "../src/creds.ts";
import { LIVE_TEST_TIMEOUT_MS } from "../src/fetch-timeout.ts";
import { HookError, RETRY_BACKOFF_MS } from "../src/http.ts";
import { NotRefused, registerMarker } from "../src/refused.ts";
import {
  MEMORY_MCP_FLAG_OFF_REASON,
  MEMORY_MCP_PRE_MIN_REASON,
} from "../src/report.ts";
import type { Target } from "../src/targets.ts";

const B = {
  name: "rl-b",
  app: "https://rl-b.example.app",
  content: "https://rl-b.example.page",
} as Target;

const json = (status: number, body: unknown, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

describe("tokenRefused", () => {
  const r = tokenRefused(["invalid_grant"]);
  it("accepts a 400 invalid_grant with no token", async () => {
    await expect(
      r(json(400, { error: "invalid_grant" }), B),
    ).resolves.toBeUndefined();
  });
  it("rejects a 200", async () => {
    await expect(r(json(200, { access_token: "x" }), B)).rejects.toThrow(
      NotRefused,
    );
  });
  it("rejects an error response that carries a token", async () => {
    await expect(
      r(json(400, { error: "invalid_grant", access_token: "x" }), B),
    ).rejects.toThrow(/a token was issued/);
  });
  it("rejects an error outside the allowed set", async () => {
    await expect(r(json(401, { error: "invalid_client" }), B)).rejects.toThrow(
      /error is not/,
    );
  });
  it("rejects a 403 (only 400 or 401)", async () => {
    await expect(r(json(403, { error: "invalid_grant" }), B)).rejects.toThrow(
      NotRefused,
    );
  });
  it("rejects a non-JSON body", async () => {
    await expect(r(new Response("nope", { status: 400 }), B)).rejects.toThrow(
      /not an OAuth error/,
    );
  });
});

describe("authorizeRefused", () => {
  it("accepts a 400 page", async () => {
    await expect(
      authorizeRefused(new Response("bad client", { status: 400 }), B),
    ).resolves.toBeUndefined();
  });
  it("rejects a redirect carrying a code", async () => {
    const res = new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1/cb?code=abc&state=s" },
    });
    await expect(authorizeRefused(res, B)).rejects.toThrow(/with a code/);
  });
  it("rejects a 200", async () => {
    await expect(
      authorizeRefused(new Response("<p>hi</p>", { status: 200 }), B),
    ).rejects.toThrow(NotRefused);
  });
  const consentPage =
    '<form><input type="hidden" name="csrf" value="1.x">' +
    '<input type="hidden" name="request" value="h"></form>';
  it("rejects a consent page (B resolved A's client)", async () => {
    await expect(
      authorizeRefused(new Response(consentPage, { status: 200 }), B),
    ).rejects.toThrow(NotRefused);
  });
  it("rejects a 400 that still carries a consent form", async () => {
    await expect(
      authorizeRefused(new Response(consentPage, { status: 400 }), B),
    ).rejects.toThrow(/consent form/);
  });
  it("rejects a body holding a seeded marker", async () => {
    registerMarker(B, "REDLINE-rl-b-authz");
    await expect(
      authorizeRefused(
        new Response("x REDLINE-rl-b-authz", { status: 400 }),
        B,
      ),
    ).rejects.toThrow(/marker/);
  });
});

describe("slots", () => {
  it("resolve per host, and once() hands out each value once", () => {
    const A = { ...B, name: "rl-a" } as Target;
    const c = slot((t) => t.name);
    expect(slotValue(c, A)).toBe("rl-a");
    expect(slotValue(c, B)).toBe("rl-b");
    const next = once(1, 2);
    expect([next(), next()]).toEqual([1, 2]);
    expect(next).toThrow(/already used/);
  });
});

describe("kvCaseTimeout", () => {
  it("is the live budget plus every settle wait, so KV waits never time a case out", () => {
    const wait = KV_CACHE_TTL_MS + KV_SETTLE_SLACK_MS;
    expect(kvCaseTimeout(0)).toBe(LIVE_TEST_TIMEOUT_MS);
    expect(kvCaseTimeout(4)).toBe(LIVE_TEST_TIMEOUT_MS + 4 * wait);
    // The revoke case's four waits alone exceed the default budget (#826).
    expect(4 * wait).toBeGreaterThan(LIVE_TEST_TIMEOUT_MS);
  });

  it("is what the live config uses as its default", async () => {
    const cfg = (await import("../vitest.live.config.ts")).default as {
      test: { testTimeout: number; hookTimeout: number };
    };
    expect(cfg.test.testTimeout).toBe(LIVE_TEST_TIMEOUT_MS);
    expect(cfg.test.hookTimeout).toBe(LIVE_TEST_TIMEOUT_MS);
  });
});

describe("untilKvSettled (#769)", () => {
  it("the window is derived from KV's 60 s cache TTL plus slack", () => {
    expect(KV_CACHE_TTL_MS).toBe(60_000);
    expect(KV_SETTLE_SLACK_MS).toBeGreaterThan(0);
  });

  it("waits until TTL + slack past the timestamp, on a deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const since = Date.now();
      let done = false;
      const p = untilKvSettled(since).then((d) => {
        done = true;
        return d;
      });
      await vi.advanceTimersByTimeAsync(KV_CACHE_TTL_MS);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(KV_SETTLE_SLACK_MS);
      expect(await p).toBe(since + KV_CACHE_TTL_MS + KV_SETTLE_SLACK_MS);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns at once when the deadline has passed", async () => {
    const t0 = Date.now();
    await untilKvSettled(t0 - KV_CACHE_TTL_MS - KV_SETTLE_SLACK_MS - 1);
    expect(Date.now() - t0).toBeLessThan(50);
  });
});

describe("authorizeCode", () => {
  const cookie = { kind: "cookie", name: "oa_session", value: "v" } as const;
  const pkce = { verifier: "v", challenge: "c" };
  const form = () =>
    new Response(
      '<input name="csrf" value="x"><input name="request" value="r">',
      { status: 200 },
    );
  const approved = () =>
    new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1/p5-redline-callback?code=fresh" },
    });
  const reset = () =>
    Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNRESET" },
    });

  it("re-runs the whole flow once after no response, minting a fresh code", async () => {
    const calls: string[] = [];
    const f = vi.fn(async (u: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init?.method ?? "GET");
      if (calls.length === 2) throw reset();
      return (init?.method ?? "GET") === "POST" ? approved() : form();
    });
    vi.stubGlobal("fetch", f);
    try {
      await expect(
        authorizeCode(B, cookie as never, "client", pkce as never, "res"),
      ).resolves.toBe("fresh");
      // GET, POST (reset), then a fresh GET and POST: never a resent code.
      expect(calls).toEqual(["GET", "POST", "GET", "POST"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a second no-response is infra, never a fail or a pass", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw reset();
      }),
    );
    try {
      await expect(
        authorizeCode(B, cookie as never, "client", pkce as never, "res"),
      ).rejects.toThrow(
        /^infra: setup OAuth code flow got no response on rl-b/,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("an HTTP refusal is not retried", async () => {
    const f = vi.fn(async () => new Response("no", { status: 403 }));
    vi.stubGlobal("fetch", f);
    try {
      await expect(
        authorizeCode(B, cookie as never, "client", pkce as never, "res"),
      ).rejects.not.toThrow(/^infra/);
      expect(f).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("oauthStoreMode", () => {
  const healthz = (body: unknown, status = 200) =>
    vi.fn(async () => json(status, body));
  it("reads /healthz oauthStore.mode; absent or unknown is kv", async () => {
    for (const [body, want] of [
      [{ ok: true, oauthStore: { mode: "d1" } }, "d1"],
      [{ ok: true, oauthStore: { mode: "dual" } }, "dual"],
      [{ ok: true, oauthStore: { mode: "kv" } }, "kv"],
      [{ ok: true }, "kv"],
      [{ ok: true, oauthStore: { mode: "D1" } }, "kv"],
    ] as const) {
      vi.stubGlobal("fetch", healthz(body));
      try {
        await expect(oauthStoreMode(B)).resolves.toBe(want);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });
  it("a non-200 /healthz throws", async () => {
    vi.stubGlobal(
      "fetch",
      healthz({ error: "oauth_store_misconfigured" }, 503),
    );
    try {
      await expect(oauthStoreMode(B)).rejects.toThrow(/healthz/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("checkMcpMemoryTokenIsolation (#3847)", () => {
  const hookErr = (status: number, reason: string) =>
    new HookError(
      B,
      "/__test/oauth-client",
      json(status, { error: { code: "not_found", details: { reason } } }),
      JSON.stringify({ error: { code: "not_found", details: { reason } } }),
    );

  const mkSend = (
    handlers: Partial<{
      version: string | undefined;
      mcpMain: () => Response;
      mcpMemory: () => Response;
      memMain: () => Response;
      memMemory: () => Response;
      memMeta: () => Response;
    }> = {},
  ) => {
    const version = "version" in handlers ? handlers.version : "0.411.0";
    return vi.fn(async (req: Request): Promise<Response> => {
      const path = new URL(req.url).pathname;
      const auth = req.headers.get("authorization");
      if (path === "/healthz")
        return json(200, {
          ok: true,
          ...(version !== undefined ? { version } : {}),
        });
      if (path === "/.well-known/oauth-protected-resource/memory/mcp")
        return handlers.memMeta
          ? handlers.memMeta()
          : json(404, { error: { code: "not_found" } });
      if (path === "/mcp") {
        if (auth === "Bearer tok-main")
          return handlers.mcpMain
            ? handlers.mcpMain()
            : json(200, { jsonrpc: "2.0", id: 1, result: { tools: [] } });
        if (auth === "Bearer tok-memory")
          return handlers.mcpMemory
            ? handlers.mcpMemory()
            : json(401, { error: "invalid_token" });
      }
      if (path === "/memory/mcp") {
        if (auth === "Bearer tok-memory")
          return handlers.memMemory
            ? handlers.memMemory()
            : json(200, { jsonrpc: "2.0", id: 1, result: { tools: [] } });
        if (auth === "Bearer tok-main")
          return handlers.memMain
            ? handlers.memMain()
            : json(401, { error: "invalid_token" });
      }
      return json(500, { error: "unexpected" });
    });
  };

  const mkHook = (memoryFail?: Error) =>
    vi.fn(async (_t: Target, path: string, body?: unknown) => {
      expect(path).toBe("/__test/oauth-client");
      const resource = (body as { resource?: string } | undefined)?.resource;
      if (resource === "/memory/mcp") {
        if (memoryFail) throw memoryFail;
        return { clientId: "c-mem", accessToken: "tok-memory" };
      }
      expect(resource).toBeUndefined();
      return { clientId: "c-main", accessToken: "tok-main" };
    });

  it("passes when main /mcp token works at /mcp (200) and gets 401 at /memory/mcp, and the reverse", async () => {
    const h = mkHook();
    const s = mkSend();
    await expect(
      checkMcpMemoryTokenIsolation(B, { hook: h, send: s }),
    ).resolves.toEqual({ kind: "isolated" });
    expect(h).toHaveBeenCalledTimes(2);
    expect(h).toHaveBeenNthCalledWith(1, B, "/__test/oauth-client", undefined);
    expect(h).toHaveBeenNthCalledWith(2, B, "/__test/oauth-client", {
      resource: "/memory/mcp",
    });
  });

  it("version-gates installs below 0.400.0 (before #3843) without calling oauth-client", async () => {
    expect(MEMORY_MCP_MIN_VERSION).toBe("0.400.0");
    const h = mkHook();
    const s = mkSend({ version: "0.399.9" });
    await expect(
      checkMcpMemoryTokenIsolation(B, { hook: h, send: s }),
    ).resolves.toEqual({ kind: "below-min-version", version: "0.399.9" });
    expect(h).not.toHaveBeenCalled();

    // Exact minimum version runs the check.
    await expect(
      checkMcpMemoryTokenIsolation(B, {
        hook: mkHook(),
        send: mkSend({ version: "0.400.0" }),
      }),
    ).resolves.toEqual({ kind: "isolated" });
  });

  it("fails with NotRefused if main /mcp token is accepted or gets non-401 at /memory/mcp", async () => {
    for (const status of [200, 403, 404]) {
      await expect(
        checkMcpMemoryTokenIsolation(B, {
          hook: mkHook(),
          send: mkSend({ memMain: () => json(status, { ok: true }) }),
        }),
      ).rejects.toThrow(NotRefused);
    }
  });

  it("fails with NotRefused if /memory/mcp token is accepted or gets non-401 at /mcp", async () => {
    for (const status of [200, 403, 404]) {
      await expect(
        checkMcpMemoryTokenIsolation(B, {
          hook: mkHook(),
          send: mkSend({ mcpMemory: () => json(status, { ok: true }) }),
        }),
      ).rejects.toThrow(NotRefused);
    }
  });

  it("fails when either positive control is broken (200 required on own endpoint)", async () => {
    await expect(
      checkMcpMemoryTokenIsolation(B, {
        hook: mkHook(),
        send: mkSend({ mcpMain: () => json(401, { error: "invalid_token" }) }),
      }),
    ).rejects.toThrow(/\/mcp token at \/mcp failed/);

    await expect(
      checkMcpMemoryTokenIsolation(B, {
        hook: mkHook(),
        send: mkSend({
          memMemory: () => json(401, { error: "invalid_token" }),
        }),
      }),
    ).rejects.toThrow(/\/memory\/mcp token at \/memory\/mcp failed/);
  });

  it("fails closed when HTTP 200 carries a JSON-RPC error or malformed body on /mcp or /memory/mcp", async () => {
    const rpcErr = () =>
      json(200, {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32600, message: "Unauthorized" },
      });
    const sse = (payload: string) =>
      new Response(payload, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    const sseErr = () =>
      sse(
        'event: message\ndata: {"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"denied"}}\n\n',
      );
    const sseOk = () =>
      sse(
        ': keepalive\n\nevent: message\ndata: {"jsonrpc":"2.0","method":"notifications/ping","params":{"ok":true}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":"req-1","method":"ping","params":[1]}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"memory_search"}]}}\n\n',
      );

    // Valid SSE positive controls pass.
    await expect(
      checkMcpMemoryTokenIsolation(B, {
        hook: mkHook(),
        send: mkSend({ mcpMain: sseOk, memMemory: sseOk }),
      }),
    ).resolves.toEqual({ kind: "isolated" });

    // HTTP 200 with JSON-RPC error fails on /mcp positive control (JSON and SSE).
    for (const bad of [rpcErr, sseErr]) {
      await expect(
        checkMcpMemoryTokenIsolation(B, {
          hook: mkHook(),
          send: mkSend({ mcpMain: bad }),
        }),
      ).rejects.toThrow(/\/mcp token at \/mcp failed: JSON-RPC error response/);
    }

    // HTTP 200 with JSON-RPC error fails on /memory/mcp positive control (JSON and SSE).
    for (const bad of [rpcErr, sseErr]) {
      await expect(
        checkMcpMemoryTokenIsolation(B, {
          hook: mkHook(),
          send: mkSend({ memMemory: bad }),
        }),
      ).rejects.toThrow(
        /\/memory\/mcp token at \/memory\/mcp failed: JSON-RPC error response/,
      );
    }

    // Malformed bodies, wrong id, missing result.tools, or empty SSE fail closed.
    for (const res of [
      new Response("not json", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      sse("event: message\ndata: \n\n"),
      sse("event: message\ndata: not-json\n\n"),
      // Unterminated SSE events at EOF (no trailing blank line) must not be dispatched.
      sse(
        'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}',
      ),
      sse(
        'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n',
      ),
      // Empty SSE data event before a valid response must not be silently dropped.
      sse(
        'data:\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      ),
      sse(
        'data\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      ),
      // Malformed or unexpected JSON events before a valid response must fail closed.
      sse(
        'event: message\ndata: {}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      ),
      sse(
        'event: message\ndata: {"jsonrpc":"2.0"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      ),
      sse(
        'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      ),
      // JSON-RPC method messages with invalid params (primitive/null) or invalid id (object/array/boolean) must fail closed.
      sse(
        'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/ping","params":false}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      ),
      sse(
        'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/ping","params":null}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      ),
      sse(
        'event: message\ndata: {"jsonrpc":"2.0","id":{},"method":"ping"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      ),
      sse(
        'event: message\ndata: {"jsonrpc":"2.0","id":[],"method":"ping"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      ),
      json(200, { jsonrpc: "2.0", id: 2, result: { tools: [] } }),
      json(200, { jsonrpc: "1.0", id: 1, result: { tools: [] } }),
      json(200, { jsonrpc: "2.0", id: 1, result: {} }),
      json(200, { jsonrpc: "2.0", id: 1, error: null, result: { tools: [] } }),
    ]) {
      await expect(expectMcpOk(res, B, "probe")).rejects.toThrow(
        /rl-b probe failed/,
      );
    }
  });

  it("verifies fail-closed 404s when memory.enabled is off (oauth-client 404 bad_input)", async () => {
    const res = await checkMcpMemoryTokenIsolation(B, {
      hook: mkHook(hookErr(404, "bad_input")),
      send: mkSend({
        memMeta: () => json(404, { error: { code: "not_found" } }),
        memMain: () => json(404, { error: { code: "not_found" } }),
      }),
    });
    expect(res).toEqual({ kind: "flag-off" });

    // Fails if protected-resource metadata is still live when oauth-client refused.
    await expect(
      checkMcpMemoryTokenIsolation(B, {
        hook: mkHook(hookErr(404, "bad_input")),
        send: mkSend({
          memMeta: () => json(200, { resource: `${B.app}/memory/mcp` }),
          memMain: () => json(404, { error: { code: "not_found" } }),
        }),
      }),
    ).rejects.toThrow(/oauth-protected-resource\/memory\/mcp/);

    // Fails if POST /memory/mcp does not fail closed with 404.
    await expect(
      checkMcpMemoryTokenIsolation(B, {
        hook: mkHook(hookErr(404, "bad_input")),
        send: mkSend({
          memMeta: () => json(404, { error: { code: "not_found" } }),
          memMain: () => json(200, { ok: true }),
        }),
      }),
    ).rejects.toThrow(NotRefused);

    // Rethrows unexpected hook errors instead of treating them as flag-off.
    await expect(
      checkMcpMemoryTokenIsolation(B, {
        hook: mkHook(hookErr(404, "user_refused")),
        send: mkSend(),
      }),
    ).rejects.toThrow(HookError);
  });

  it("expectStatus401 rejects a 401 carrying a seeded marker or session cookie", async () => {
    registerMarker(B, "REDLINE-rl-b-mem401");
    await expect(
      expectStatus401(
        new Response("leak REDLINE-rl-b-mem401", { status: 401 }),
        B,
        "test",
      ),
    ).rejects.toThrow(/marker/);
    await expect(
      expectStatus401(
        new Response("no", {
          status: 401,
          headers: { "set-cookie": "__Host-oa_session=abc; Path=/" },
        }),
        B,
        "test",
      ),
    ).rejects.toThrow(/session cookie/);
  });

  it("targetVersion reads /healthz version and throws on non-200", async () => {
    await expect(
      targetVersion(B, mkSend({ version: "0.411.0" })),
    ).resolves.toBe("0.411.0");
    await expect(
      targetVersion(B, mkSend({ version: undefined })),
    ).resolves.toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const send503 = vi.fn(async () => json(503, { ok: false }));
      const rejection = expect(targetVersion(B, send503)).rejects.toThrow(
        /healthz/,
      );
      await vi.advanceTimersByTimeAsync(
        RETRY_BACKOFF_MS.reduce((a, b) => a + b, 0),
      );
      await rejection;
      expect(send503).toHaveBeenCalledTimes(RETRY_BACKOFF_MS.length + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("checkPairMcpMemoryTokenIsolation (#3847)", () => {
  const A = {
    name: "rl-a",
    app: "https://rl-a.example.app",
    content: "https://rl-a.example.page",
  } as Target;

  const stub = (
    a: McpMemoryIsolationResult,
    b: McpMemoryIsolationResult,
  ): ((t: Target) => Promise<McpMemoryIsolationResult>) =>
    vi.fn(async (t: Target) => (t === A ? a : b));

  it("passes cleanly when both targets are isolated", async () => {
    const fn = stub({ kind: "isolated" }, { kind: "isolated" });
    await expect(checkPairMcpMemoryTokenIsolation([A, B], fn)).resolves.toEqual(
      { kind: "pass" },
    );
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("A isolated + B below-min -> passes and does not let B overwrite A", async () => {
    const fn = stub(
      { kind: "isolated" },
      { kind: "below-min-version", version: "0.399.0" },
    );
    const out = await checkPairMcpMemoryTokenIsolation([A, B], fn);
    expect(out.kind).toBe("pass");
    expect(out).toMatchObject({
      kind: "pass",
      label: expect.stringContaining("proven on rl-a"),
    });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("A below-min + B isolated -> checks B (never skips B) and passes", async () => {
    const fn = stub(
      { kind: "below-min-version", version: "0.399.0" },
      { kind: "isolated" },
    );
    const out = await checkPairMcpMemoryTokenIsolation([A, B], fn);
    expect(out.kind).toBe("pass");
    expect(out).toMatchObject({
      kind: "pass",
      label: expect.stringContaining("proven on rl-b"),
    });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("A isolated + B flag-off (and reverse) -> passes", async () => {
    for (const [ra, rb, proven] of [
      [{ kind: "isolated" }, { kind: "flag-off" }, "rl-a"],
      [{ kind: "flag-off" }, { kind: "isolated" }, "rl-b"],
    ] as const) {
      const fn = stub(ra, rb);
      const out = await checkPairMcpMemoryTokenIsolation([A, B], fn);
      expect(out).toMatchObject({
        kind: "pass",
        label: expect.stringContaining(`proven on ${proven}`),
      });
      expect(fn).toHaveBeenCalledTimes(2);
    }
  });

  it("both flag-off (or flag-off + below-min) -> unproven-live, NOT pass", async () => {
    for (const [ra, rb] of [
      [{ kind: "flag-off" }, { kind: "flag-off" }],
      [{ kind: "flag-off" }, { kind: "below-min-version", version: "0.399.0" }],
      [{ kind: "below-min-version", version: "0.399.0" }, { kind: "flag-off" }],
    ] as const) {
      const fn = stub(ra, rb);
      const out = await checkPairMcpMemoryTokenIsolation([A, B], fn);
      expect(out.kind).toBe("unproven-live");
      expect(out).toMatchObject({
        kind: "unproven-live",
        reason: MEMORY_MCP_FLAG_OFF_REASON,
      });
      expect(fn).toHaveBeenCalledTimes(2);
    }
  });

  it("both below-min -> not-applicable with fixed pre-0.400.0 reason", async () => {
    const fn = stub(
      { kind: "below-min-version", version: "0.398.0" },
      { kind: "below-min-version", version: "0.399.0" },
    );
    const out = await checkPairMcpMemoryTokenIsolation([A, B], fn);
    expect(out).toMatchObject({
      kind: "not-applicable",
      reason: MEMORY_MCP_PRE_MIN_REASON,
    });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("A below-min + B failing check still checks B and propagates the failure", async () => {
    const fn = vi.fn(async (t: Target): Promise<McpMemoryIsolationResult> => {
      if (t === A) return { kind: "below-min-version", version: "0.399.0" };
      throw new NotRefused("rl-b accepted /mcp token at /memory/mcp");
    });
    await expect(checkPairMcpMemoryTokenIsolation([A, B], fn)).rejects.toThrow(
      NotRefused,
    );
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("A throwing still exercises B and surfaces A's error", async () => {
    const fn = vi.fn(async (t: Target): Promise<McpMemoryIsolationResult> => {
      if (t === A)
        throw new NotRefused("rl-a accepted /mcp token at /memory/mcp");
      return { kind: "isolated" };
    });
    await expect(checkPairMcpMemoryTokenIsolation([A, B], fn)).rejects.toThrow(
      NotRefused,
    );
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenNthCalledWith(1, A);
    expect(fn).toHaveBeenNthCalledWith(2, B);
  });

  it("both targets throwing exercises both and throws AggregateError with both errors", async () => {
    const errA = new Error("infra: rl-a timeout");
    const errB = new NotRefused("rl-b accepted /memory/mcp token at /mcp");
    const fn = vi.fn(async (t: Target): Promise<McpMemoryIsolationResult> => {
      throw t === A ? errA : errB;
    });
    const caught = await checkPairMcpMemoryTokenIsolation([A, B], fn).catch(
      (e: unknown) => e,
    );
    expect(fn).toHaveBeenCalledTimes(2);
    expect(caught).toBeInstanceOf(AggregateError);
    const agg = caught as AggregateError;
    expect(agg.errors).toEqual([errA, errB]);
    expect(agg.message).not.toMatch(/^infra: /);
    expect(agg.message).toContain("rl-a timeout");
    expect(agg.message).toContain("rl-b accepted /memory/mcp token at /mcp");

    // When both failures are infra, preserve the infra: prefix.
    const infraBoth = await checkPairMcpMemoryTokenIsolation(
      [A, B],
      async (t) => {
        throw new Error(`infra: ${t.name} unreachable`);
      },
    ).catch((e: unknown) => e);
    expect(infraBoth).toBeInstanceOf(AggregateError);
    expect((infraBoth as AggregateError).message).toMatch(/^infra: /);
  });
});
