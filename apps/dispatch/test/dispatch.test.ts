import { formatHostsRedirect, formatHostsValue } from "@oa/provision/names";
import { WORKSPACE_MODE_HEADER } from "@oa/provision/shared";
import { normalizeHost } from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import dispatch, {
  CLOSED_COPY,
  type Env,
  hostOf,
  PAUSED_COPY,
} from "../src/index.js";
import { passSharingGate } from "../src/sharing-gate.js";

// P1 Task 6: a hostname that isn't mapped must get the generic 404 and never
// reach another install. The fakes record every HOSTS read and every script
// the dispatcher was asked for.

const A = "iabc123def45";
const B = "izzz999yyy88";

type Fetcher = (req: Request) => Promise<Response>;

function fakes(
  map: Record<string, string> = {},
  opts: {
    get?: () => never;
    fetch?: Fetcher;
    kvThrows?: boolean;
    noBilling?: boolean;
  } = {},
) {
  const reads: { key: string; opts: unknown }[] = [];
  const scripts: string[] = [];
  const args: unknown[] = [];
  const seen: Request[] = [];
  const env = {
    OA_ENV: "staging",
    // The billing Worker's binding; absent until billing is deployed.
    ...(opts.noBilling
      ? {}
      : { BILLING: { fetch: async () => Response.json({}) } }),
    HOSTS: {
      get: async (key: string, o: unknown) => {
        reads.push({ key, opts: o });
        if (opts.kvThrows) throw new Error(`kv down for ${key}`);
        return map[key] ?? null;
      },
    },
    TENANT_CONFIG: { fetch: async () => new Response(null, { status: 204 }) },
    DISPATCHER: {
      get: (name: string, a?: unknown) => {
        scripts.push(name);
        args.push(a);
        if (opts.get) opts.get();
        return {
          fetch: async (req: Request) => {
            seen.push(req);
            return opts.fetch
              ? opts.fetch(req)
              : new Response(`hello from ${name}`, { status: 200 });
          },
        };
      },
    },
  } as unknown as Env;
  return { env, reads, scripts, seen, args };
}

/** ctx.exports.BrokerGate as the runtime gives it: each call is one stub with its props. */
const gates: { props: unknown }[] = [];
const ctx = {
  exports: {
    BrokerGate: (o: { props: unknown }) => {
      gates.push(o);
      return { gate: o.props };
    },
    LoginGate: (o: { props: unknown }) => ({ loginGate: o.props }),
    SharingGate: (o: { props: unknown }) => ({ sharingGate: o.props }),
    BillingGate: (o: { props: unknown }) => {
      gates.push(o);
      return { billingGate: o.props };
    },
  },
} as unknown as ExecutionContext;

const MAP = {
  "acme.open-artifacts-staging.app": A,
  "acme.open-artifacts-staging.page": A,
  "beta.open-artifacts-staging.app": B,
  // A test mapping on neither domain (red-line's strayHost).
  "stray.example.test": B,
};

/** An incoming request as the handler types it (cf properties unused). */
type In = Parameters<typeof dispatch.fetch>[0];

const call = (env: Env, input: string | Request, init?: RequestInit) =>
  dispatch.fetch(
    (typeof input === "string" ? new Request(input, init) : input) as In,
    env,
    ctx,
  );

/** Status, every header and the body bytes: what the client can observe. */
async function observe(r: Response) {
  return {
    status: r.status,
    headers: [...r.headers],
    body: [...new Uint8Array(await r.arrayBuffer())],
  };
}

const NOT_FOUND = {
  status: 404,
  headers: [["content-type", "text/plain;charset=UTF-8"]],
  body: [...new TextEncoder().encode("Not found")],
};

const UNAVAILABLE = {
  status: 503,
  headers: [
    ["cache-control", "no-store"],
    ["content-type", "text/plain;charset=UTF-8"],
    ["retry-after", "5"],
  ],
  body: [...new TextEncoder().encode("Service unavailable")],
};

describe("dispatch", () => {
  it("unmapped host → 404 with a generic body and nothing dispatched", async () => {
    const f = fakes(MAP);
    for (const url of [
      "https://acme.open-artifacts-staging.ap/", // typo
      "https://gone.open-artifacts-staging.app/", // an old install's host
      "https://acmee.open-artifacts-staging.app/",
      "https://open-artifacts-staging.app/", // bare apex
      "https://open-artifacts-staging.page/",
      "https://www.open-artifacts-staging.app/",
      "https://acme.open-artifacts.app/", // the other env's zone
    ]) {
      expect(await observe(await call(f.env, url))).toEqual(NOT_FOUND);
    }
    expect(f.scripts).toEqual([]);
  });

  it("uppercase, trailing dot and explicit port map to the same install", async () => {
    const f = fakes(MAP);
    for (const url of [
      "https://ACME.OPEN-ARTIFACTS-STAGING.APP/",
      "https://acme.open-artifacts-staging.app./",
      "https://acme.open-artifacts-staging.app:8443/",
      "https://Acme.Open-Artifacts-Staging.App.:443/x",
    ]) {
      expect((await call(f.env, url)).status).toBe(200);
    }
    expect(f.scripts).toEqual(Array(4).fill(`oa-s-${A}`));
    expect(new Set(f.reads.map((r) => r.key))).toEqual(
      new Set(["acme.open-artifacts-staging.app"]),
    );
  });

  it("reads HOSTS with a 60 s edge cache", async () => {
    const f = fakes(MAP);
    await call(f.env, "https://acme.open-artifacts-staging.app/");
    expect(f.reads).toEqual([
      { key: "acme.open-artifacts-staging.app", opts: { cacheTtl: 60 } },
    ]);
  });

  it("app and content hosts of one install dispatch to the same script", async () => {
    const f = fakes(MAP);
    await call(f.env, "https://acme.open-artifacts-staging.app/");
    await call(f.env, "https://acme.open-artifacts-staging.page/a/x");
    await call(f.env, "https://beta.open-artifacts-staging.app/");
    expect(f.scripts).toEqual([`oa-s-${A}`, `oa-s-${A}`, `oa-s-${B}`]);
  });

  it("prod uses the prod script prefix", async () => {
    const f = fakes({ "acme.open-artifacts.app": A });
    (f.env as { OA_ENV: string }).OA_ENV = "prod";
    expect((await call(f.env, "https://acme.open-artifacts.app/")).status).toBe(
      200,
    );
    expect(f.scripts).toEqual([`oa-p-${A}`]);
  });

  it("a HOSTS value that isn't an install id → 404 (no script name injection)", async () => {
    const bad = [
      "",
      " iabc123def45",
      "iabc123def45 ",
      "iabc123def45\n",
      "IABC123DEF45",
      "iabc123def45/x",
      "../iabc123def45",
      "iabc123def4..",
      "iabc123def456",
      "oa-s-iabc123def45",
      "oa-p-iabc123def45",
      `{"id":"${A}"}`,
    ];
    for (const v of bad) {
      const f = fakes({ "acme.open-artifacts-staging.app": v });
      expect(
        await observe(
          await call(f.env, "https://acme.open-artifacts-staging.app/"),
        ),
      ).toEqual(NOT_FOUND);
      expect(f.scripts).toEqual([]);
    }
  });

  it("an unknown OA_ENV (a misconfigured deploy) → 503, nothing dispatched", async () => {
    const f = fakes(MAP);
    (f.env as { OA_ENV: string }).OA_ENV = "dev";
    expect(
      await observe(
        await call(f.env, "https://acme.open-artifacts-staging.app/"),
      ),
    ).toEqual(UNAVAILABLE);
    expect(f.scripts).toEqual([]);
  });

  it("the request reaches the user Worker byte-for-byte", async () => {
    let got: {
      method: string;
      url: string;
      headers: string[][];
      body: string;
    } = { method: "", url: "", headers: [], body: "" };
    const f = fakes(MAP, {
      fetch: async (req) => {
        got = {
          method: req.method,
          url: req.url,
          headers: [...req.headers],
          body: await req.text(),
        };
        return new Response("ok");
      },
    });
    const headers = {
      cookie: "oa_session=s1; other=x",
      authorization: "Bearer oa_pat_0123456789abcdef",
      "x-forwarded-host": "beta.open-artifacts-staging.app",
      "content-type": "application/json",
    };
    const req = new Request(
      "https://acme.open-artifacts-staging.app:8443/api/v1/x?q=1#f",
      {
        method: "PUT",
        headers,
        body: '{"a":1}',
      },
    );
    const r = await call(f.env, req);
    expect(r.status).toBe(200);
    expect(f.seen).toEqual([req]);
    expect(f.seen[0]).toBe(req);
    // X-Forwarded-Host names beta: routing still follows the URL (acme).
    expect(f.scripts).toEqual([`oa-s-${A}`]);
    expect(got).toEqual({
      method: "PUT",
      url: req.url,
      headers: [...new Headers(headers)],
      body: '{"a":1}',
    });
  });

  it("routes on the URL host only, never a Host or X-Forwarded-Host header", async () => {
    const f = fakes(MAP);
    const req = new Request("https://acme.open-artifacts-staging.app/", {
      headers: {
        host: "beta.open-artifacts-staging.app",
        "x-forwarded-host": "beta.open-artifacts-staging.app",
      },
    });
    expect((await call(f.env, req)).status).toBe(200);
    expect(f.scripts).toEqual([`oa-s-${A}`]);
    expect(f.reads.map((r) => r.key)).toEqual([
      "acme.open-artifacts-staging.app",
    ]);
  });

  it("the user Worker's response is returned unchanged", async () => {
    const res = new Response("teapot", {
      status: 418,
      headers: { "set-cookie": "a=b", "x-custom": "1" },
    });
    const f = fakes(MAP, { fetch: async () => res });
    expect(await call(f.env, "https://acme.open-artifacts-staging.app/")).toBe(
      res,
    );
  });

  it("a HEAD request and a streaming body are forwarded unread", async () => {
    const f = fakes(MAP, { fetch: async () => new Response(null) });
    const head = new Request("https://acme.open-artifacts-staging.app/", {
      method: "HEAD",
    });
    await call(f.env, head);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("chunk"));
        c.close();
      },
    });
    const post = new Request("https://acme.open-artifacts-staging.app/upload", {
      method: "POST",
      body: stream,
      // @ts-expect-error: duplex is required for a stream body, not yet in the types
      duplex: "half",
    });
    await call(f.env, post);
    expect(f.seen).toEqual([head, post]);
    expect(f.seen[0]).toBe(head);
    expect(f.seen[1]).toBe(post);
    expect(post.bodyUsed).toBe(false);
    expect(post.body).toBe(stream);
    expect(await post.text()).toBe("chunk");
  });

  it("a WebSocket upgrade passes through unchanged", async () => {
    const f = fakes(MAP, {
      fetch: async (req) => {
        expect(req.headers.get("upgrade")).toBe("websocket");
        const [client, server] = Object.values(new WebSocketPair());
        server.accept();
        return new Response(null, { status: 101, webSocket: client });
      },
    });
    const req = new Request(
      "https://acme.open-artifacts-staging.app/api/v1/live",
      {
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      },
    );
    const r = await call(f.env, req);
    expect(f.seen[0]).toBe(req);
    expect(r.status).toBe(101);
    expect(r.webSocket).not.toBeNull();
  });

  it("a throwing DISPATCHER.get → 503, not 500 with a stack", async () => {
    const f = fakes(MAP, {
      get: () => {
        throw new Error("namespace binding broken");
      },
    });
    const r = await call(f.env, "https://acme.open-artifacts-staging.app/");
    expect(await observe(r)).toEqual(UNAVAILABLE);
  });

  it("a rejected .fetch() (the install's script was deleted) → 503 with Retry-After", async () => {
    const f = fakes(MAP, {
      fetch: async () => {
        throw new Error(`Worker not found: oa-s-${A}`);
      },
    });
    const r = await call(f.env, "https://acme.open-artifacts-staging.app/");
    expect(await observe(r)).toEqual(UNAVAILABLE);
    expect(f.scripts).toEqual([`oa-s-${A}`]);
  });

  it("a HOSTS.get that throws → 503 with Retry-After", async () => {
    const f = fakes(MAP, { kvThrows: true });
    const r = await call(f.env, "https://acme.open-artifacts-staging.app/");
    expect(await observe(r)).toEqual(UNAVAILABLE);
    expect(f.scripts).toEqual([]);
  });

  it("IP literals and single-label hosts → 404 without a HOSTS read", async () => {
    const f = fakes({ ...MAP, "127.0.0.1": A, "[::1]": A, localhost: A });
    for (const url of [
      "http://127.0.0.1/",
      "http://10.0.0.1:8787/",
      "http://[::1]/",
      "http://[2001:db8::1]:443/",
      "http://localhost/",
    ])
      expect(await observe(await call(f.env, url))).toEqual(NOT_FOUND);
    expect(f.reads).toEqual([]);
    expect(f.scripts).toEqual([]);
  });

  it("a request whose url isn't a URL → 404", async () => {
    const f = fakes(MAP);
    const req = { url: "not a url", headers: new Headers() } as Request;
    expect(await observe(await call(f.env, req))).toEqual(NOT_FOUND);
    expect(f.scripts).toEqual([]);
  });

  it("every unmapped or bad-host kind is the same byte-identical 404, a served-host failure the same 503", async () => {
    const throwGet = fakes(MAP, {
      get: () => {
        throw new Error("x");
      },
    });
    const rejectFetch = fakes(MAP, {
      fetch: async () => {
        throw new Error("x");
      },
    });
    const UNAVAILABLE_KINDS = new Set([
      "get throws",
      "dispatcher throws",
      "fetch rejects",
    ]);
    const kinds: [string, Env, string | Request][] = [
      ["miss", fakes(MAP).env, "https://nope.open-artifacts-staging.app/"],
      [
        "invalid value",
        fakes({ "acme.open-artifacts-staging.app": "../x" }).env,
        "https://acme.open-artifacts-staging.app/",
      ],
      [
        "get throws",
        fakes(MAP, { kvThrows: true }).env,
        "https://acme.open-artifacts-staging.app/",
      ],
      [
        "dispatcher throws",
        throwGet.env,
        "https://acme.open-artifacts-staging.app/",
      ],
      [
        "fetch rejects",
        rejectFetch.env,
        "https://acme.open-artifacts-staging.app/",
      ],
      ["non-URL", fakes(MAP).env, { url: "::" } as Request],
      ["IP literal", fakes(MAP).env, "http://192.168.1.1/"],
      ["bare apex", fakes(MAP).env, "https://open-artifacts-staging.app/"],
      ["www", fakes(MAP).env, "https://www.open-artifacts-staging.app/"],
    ];
    const seen = [];
    for (const [, env, input] of kinds)
      seen.push(await observe(await call(env, input)));
    for (const [i, o] of seen.entries())
      expect({ kind: kinds[i]?.[0], ...o }).toEqual({
        kind: kinds[i]?.[0],
        ...(UNAVAILABLE_KINDS.has(kinds[i]?.[0] ?? "")
          ? UNAVAILABLE
          : NOT_FOUND),
      });
  });

  it("logs only the host and a fixed category, and only on a dispatch error", async () => {
    const logs: unknown[][] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (m) =>
        vi.spyOn(console, m).mockImplementation((...a) => {
          logs.push(a);
        }),
    );
    const host = "acme.open-artifacts-staging.app";
    const reject = (msg: string) =>
      fakes(MAP, {
        fetch: async () => {
          throw new Error(msg);
        },
      }).env;
    const prodEnv = fakes(MAP).env;
    (prodEnv as { OA_ENV: string }).OA_ENV = "dev";
    try {
      const ok = fakes(MAP);
      await call(ok.env, `https://${host}/`);
      await call(ok.env, "https://nope.open-artifacts-staging.app/");
      await call(fakes({ [host]: "../x" }).env, `https://${host}/`);
      expect(logs).toEqual([]);
      const kinds: [Env, string][] = [
        [fakes(MAP, { kvThrows: true }).env, "kv"],
        [reject(`Worker not found: oa-s-${A} secret detail`), "not_found"],
        [reject("secret detail: uncaught in user Worker"), "exception"],
        [
          fakes(MAP, {
            get: () => {
              throw new Error("Worker not found secret detail");
            },
          }).env,
          "not_found",
        ],
        [prodEnv, "exception"],
      ];
      for (const [env, category] of kinds) {
        logs.length = 0;
        await call(
          env,
          new Request(`https://${host}/p?token=t1`, {
            headers: { cookie: "oa_session=s1", authorization: "Bearer b1" },
          }),
        );
        expect(logs).toEqual([["dispatch failed", category, host]]);
      }
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

// The server routes and setup compare hosts with @oa/shared's normalizeHost
// (#518). Dispatch keeps its own copy to stay a ~2 KB bundle, so pin that
// both reach the same key for every tenant host a URL can carry.
describe("host normalization matches @oa/shared normalizeHost", () => {
  const urls = [
    "https://acme.open-artifacts-staging.app/",
    "https://ACME.Open-Artifacts-Staging.APP/x",
    "https://acme.open-artifacts-staging.app./",
    "https://acme.open-artifacts-staging.app:443/",
    "https://acme.open-artifacts-staging.page.:8443/a?b=c",
    "https://xn--bcher-kva.open-artifacts.app/",
    "https://a.b.open-artifacts.app/",
  ];
  for (const u of urls)
    it(u, () => {
      expect(hostOf(new Request(u))).toBe(normalizeHost(new URL(u).host));
    });
});

describe("broker gates in props", () => {
  it("no BILLING binding: the install gets its broker gates and no BILLING gate at all", async () => {
    const f = fakes(MAP, { noBilling: true });
    gates.length = 0;
    expect(
      (await call(f.env, "https://beta.open-artifacts-staging.app/x")).status,
    ).toBe(200);
    expect(f.args).toEqual([
      {
        props: {
          AUTH_BROKER: { gate: { installId: B, kind: "auth" } },
          DIRECTORY_BROKER: { gate: { installId: B, kind: "directory" } },
        },
      },
    ]);
    expect(Object.keys((f.args[0] as { props: object }).props)).not.toContain(
      "BILLING",
    );
    expect(gates.map((g) => g.props)).toEqual([
      { installId: B, kind: "auth" },
      { installId: B, kind: "directory" },
    ]);
  });

  it("a mapped host gets one auth, one directory and one billing gate, for that install only", async () => {
    const f = fakes(MAP);
    gates.length = 0;
    expect(
      (await call(f.env, "https://beta.open-artifacts-staging.app/x")).status,
    ).toBe(200);
    expect(f.args).toEqual([
      {
        props: {
          AUTH_BROKER: { gate: { installId: B, kind: "auth" } },
          DIRECTORY_BROKER: { gate: { installId: B, kind: "directory" } },
          BILLING: {
            billingGate: {
              installId: B,
              appHost: "beta.open-artifacts-staging.app",
            },
          },
        },
      },
    ]);
    expect(gates.map((g) => g.props)).toEqual([
      { installId: B, kind: "auth" },
      { installId: B, kind: "directory" },
      { installId: B, appHost: "beta.open-artifacts-staging.app" },
    ]);
  });

  it("every request shape carries the same install's billing gate: a page, an MCP POST, an MCP event stream (#1514)", async () => {
    const f = fakes(MAP);
    const host = "https://beta.open-artifacts-staging.app";
    await call(f.env, `${host}/`);
    await call(
      f.env,
      new Request(`${host}/mcp`, {
        method: "POST",
        headers: {
          authorization: "Bearer t",
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
    await call(
      f.env,
      new Request(`${host}/mcp`, {
        headers: { accept: "text/event-stream", authorization: "Bearer t" },
      }),
    );
    expect(f.args).toHaveLength(3);
    for (const a of f.args)
      expect((a as { props: { BILLING: unknown } }).props.BILLING).toEqual({
        billingGate: {
          installId: B,
          appHost: "beta.open-artifacts-staging.app",
        },
      });
    // Unbound: none of them carries one.
    const g = fakes(MAP, { noBilling: true });
    await call(g.env, `${host}/`);
    await call(
      g.env,
      new Request(`${host}/mcp`, { method: "POST", body: "{}" }),
    );
    for (const a of g.args)
      expect(Object.keys((a as { props: object }).props)).not.toContain(
        "BILLING",
      );
  });

  it("each request builds its own gates: two installs never share one", async () => {
    const f = fakes(MAP);
    gates.length = 0;
    await call(f.env, "https://acme.open-artifacts-staging.app/");
    await call(f.env, "https://beta.open-artifacts-staging.app/");
    expect(
      f.args.map((a) => (a as { props: { BILLING: unknown } }).props.BILLING),
    ).toEqual([
      {
        billingGate: {
          installId: A,
          appHost: "acme.open-artifacts-staging.app",
        },
      },
      {
        billingGate: {
          installId: B,
          appHost: "beta.open-artifacts-staging.app",
        },
      },
    ]);
    expect(gates).toHaveLength(6);
  });

  it("the billing gate's appHost is the mapped install's app host: the content host maps to it, no header or query moves it", async () => {
    const f = fakes(MAP);
    await call(
      f.env,
      new Request(
        "https://acme.open-artifacts-staging.page/x?appHost=evil.open-artifacts-staging.app",
        {
          headers: {
            "x-forwarded-host": "beta.open-artifacts-staging.app",
            origin: "https://beta.open-artifacts-staging.app",
            "x-oa-gate-app-host": "beta.open-artifacts-staging.app",
          },
        },
      ),
    );
    await call(f.env, "https://stray.example.test/");
    expect(
      f.args.map((a) => (a as { props: { BILLING: unknown } }).props.BILLING),
    ).toEqual([
      {
        billingGate: {
          installId: A,
          appHost: "acme.open-artifacts-staging.app",
        },
      },
      // Neither domain: no app host, so the gate refuses /checkout and /portal.
      { billingGate: { installId: B, appHost: "" } },
    ]);
  });

  it("an unmapped host or a bad HOSTS value gets no gate and no dispatch", async () => {
    const f = fakes({ "evil.open-artifacts-staging.app": "../iabc123def45" });
    gates.length = 0;
    for (const u of [
      "https://nobody.open-artifacts-staging.app/",
      "https://evil.open-artifacts-staging.app/",
      "https://open-artifacts-staging.app/",
    ])
      expect((await call(f.env, u)).status).toBe(404);
    expect(gates).toEqual([]);
    expect(f.args).toEqual([]);
  });
});

describe("shared and dedicated routing", () => {
  const host = "acme.open-artifacts-staging.app";
  const vars = {
    APP_HOST: host,
    CONTENT_HOST: "acme.open-artifacts-staging.page",
    OWNER_EMAIL: "owner@example.test",
    SESSION_SECRET: "session",
    CONTENT_SIGNING_KEY: "sign",
  };
  const tenant = { installId: A, vars };
  it.each(["dedicated", "shared"])(
    "advertises signup only for a live home on the current %s install",
    async (topology) => {
      const f = fakes({
        ...MAP,
        [host]: topology === "shared" ? `shared:${A}` : A,
      });
      const probe = vi.fn(
        async (_req: Request) => new Response(null, { status: 204 }),
      );
      const shared: unknown[] = [];
      Object.assign(f.env, {
        LOGIN: { fetch: probe },
        TENANT_CONFIG: {
          fetch: async () =>
            topology === "shared"
              ? Response.json(tenant)
              : new Response(null, { status: 204 }),
        },
        SHARED_APP: {
          async forTenant(props: unknown) {
            shared.push(props);
            return { fetch: async () => new Response("ok") };
          },
        },
      });
      const request = async (method: string, path: string) => {
        const req = new Request(`https://${host}${path}`, {
          method,
          headers: { cookie: "session=private", "x-oa-gate-install": B },
          body: method !== "GET" ? "private" : undefined,
        });
        expect((await call(f.env, req)).status).toBe(200);
        expect(req.bodyUsed).toBe(false);
        const props =
          shared.at(-1) ?? (f.args.at(-1) as { props: unknown }).props;
        expect(props).toMatchObject({
          SHARING: { sharingGate: { installId: A } },
        });
        return props;
      };
      for (const [method, path] of [
        ["GET", "/api/v1/me"],
        ["PATCH", "/api/v1/me"],
        ["POST", "/api/v1/xshare/home/confirm"],
      ] as const) {
        expect(await request(method, path)).toHaveProperty(
          "SHARING_HOME_URL",
          "https://signup.open-artifacts-staging.app/sharing",
        );
        const check = probe.mock.calls.at(-1)?.[0];
        if (!check) throw new Error("Missing home capability check");
        expect(check.url).toBe(
          "https://sharing.oa.internal/xshare/v1/home-capability",
        );
        expect(check.headers.get("x-oa-gate-install")).toBe(A);
        expect(check.headers.has("cookie")).toBe(false);
        expect(await check.text()).toBe("{}");
      }
      probe
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockRejectedValueOnce(new Error("provisioning down"));
      for (let i = 0; i < 3; i++)
        expect(await request("GET", "/api/v1/me")).not.toHaveProperty(
          "SHARING_HOME_URL",
        );
      expect(await request("GET", "/api/v1/xshare/inbox")).not.toHaveProperty(
        "SHARING_HOME_URL",
      );
      expect(probe).toHaveBeenCalledTimes(6);
    },
  );
  it("probes signup on prod, and never probes the content host or an install without a relay", async () => {
    const prod = "acme.open-artifacts.app";
    const f = fakes({ ...MAP, [prod]: A });
    const probe = vi.fn(async () => new Response(null, { status: 204 }));
    await call(f.env, `https://${host}/api/v1/me`);
    Object.assign(f.env, { LOGIN: { fetch: probe } });
    await call(f.env, `https://${vars.CONTENT_HOST}/api/v1/me`);
    expect(probe).not.toHaveBeenCalled();
    f.env.OA_ENV = "prod";
    await call(f.env, `https://${prod}/api/v1/me`);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(f.args).toHaveLength(3);
    expect(f.args[0]).not.toHaveProperty("props.SHARING_HOME_URL");
    expect(f.args[1]).not.toHaveProperty("props.SHARING_HOME_URL");
    expect(f.args[2]).toHaveProperty(
      "props.SHARING_HOME_URL",
      "https://signup.open-artifacts.app/sharing",
    );
  });
  it("serves shared hosts without a namespace and refuses stale dedicated hosts before tenant lookup", async () => {
    const f = fakes({ ...MAP, [host]: "shared:" + A });
    delete f.env.DISPATCHER;
    const lookup = vi.fn(async () => Response.json(tenant));
    const receive = vi.fn(async () => new Response("shared"));
    Object.assign(f.env, {
      TENANT_CONFIG: { fetch: lookup },
      SHARED_APP: { forTenant: async () => ({ fetch: receive }) },
    });
    const stale = await call(f.env, "https://beta.open-artifacts-staging.app/");
    expect(await observe(stale)).toEqual(UNAVAILABLE);
    expect(lookup).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
    expect(await (await call(f.env, "https://" + host)).text()).toBe("shared");
    expect(receive).toHaveBeenCalledTimes(1);
  });
  it("fails closed with 503 for dedicated app and content hosts when DISPATCHER is undefined while serving shared 200", async () => {
    const f = fakes({
      [host]: "shared:" + A,
      [vars.CONTENT_HOST]: "shared:" + A,
      "beta.open-artifacts-staging.app": B,
      "beta.open-artifacts-staging.page": B,
    });
    f.env.DISPATCHER = undefined;
    const lookup = vi.fn(async () => Response.json(tenant));
    const receive = vi.fn(
      async () => new Response("shared-ok", { status: 200 }),
    );
    Object.assign(f.env, {
      TENANT_CONFIG: { fetch: lookup },
      SHARED_APP: { forTenant: async () => ({ fetch: receive }) },
    });
    for (const url of [
      "https://beta.open-artifacts-staging.app/",
      "https://beta.open-artifacts-staging.page/p/abc",
    ]) {
      const res = await call(f.env, url);
      expect(res.status).toBe(503);
      expect(await observe(res)).toEqual(UNAVAILABLE);
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
    for (const url of [
      `https://${host}/api/v1/health`,
      `https://${vars.CONTENT_HOST}/p/abc`,
    ]) {
      const res = await call(f.env, url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("shared-ok");
    }
    expect(receive).toHaveBeenCalledTimes(2);
  });
  it("uses only the permitted recipient's gates and config for shared deliveries", async () => {
    const f = fakes();
    const proof = {
      source: "https://beta.open-artifacts-staging.app",
      destination: "https://" + host,
      expires: Math.floor(Date.now() / 1000) + 60,
      x: "fixture",
      digest: "fixture",
      home: false,
    };
    const receive = vi.fn(
      async (_req: Request) => new Response(null, { status: 204 }),
    );
    const forTenant = vi.fn(async (_props: unknown) => ({ fetch: receive }));
    const lookup = vi.fn(async () => Response.json(tenant));
    Object.assign(f.env, {
      LOGIN: {
        fetch: async () =>
          Response.json({
            proof,
            op: "accept",
            installId: A,
            topology: "shared",
          }),
      },
      TENANT_CONFIG: { fetch: lookup },
      SHARED_APP: { forTenant },
    });
    const send = () =>
      passSharingGate(
        new Request("https://sharing.oa.internal/xshare/v1/requests", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: "source=only",
          },
          body: "{}",
        }),
        f.env,
        { installId: B },
        ctx.exports as Parameters<typeof passSharingGate>[3],
        ctx,
      );
    expect((await send()).status).toBe(204);
    expect(forTenant).toHaveBeenCalledWith({
      TENANT: tenant,
      SHARING_PROOF: proof,
      BILLING: { billingGate: { installId: A, appHost: host } },
      SHARING: { sharingGate: { installId: A } },
    });
    const target = receive.mock.calls[0]?.[0];
    expect(target?.url).toBe(proof.destination + "/xshare/v1/requests");
    expect(target?.headers.has("cookie")).toBe(false);
    lookup.mockImplementationOnce(async () =>
      Response.json({ ...tenant, installId: B }),
    );
    expect((await send()).status).toBe(503);
    expect(receive).toHaveBeenCalledTimes(1);
    delete f.env.DISPATCHER;
    expect((await send()).status).toBe(204);
    Object.assign(f.env, {
      LOGIN: {
        fetch: async () => Response.json({ proof, op: "accept", installId: A }),
      },
    });
    lookup.mockClear();
    expect((await send()).status).toBe(503);
    expect(lookup).not.toHaveBeenCalled();
    expect(receive).toHaveBeenCalledTimes(2);
    expect(f.scripts).toEqual([]);
  });
  it("preserves the original request and scoped gates and never crosses the two dispatch paths", async () => {
    const f = fakes({
      ...MAP,
      [host]: "shared:" + A,
      [vars.CONTENT_HOST]: "shared:" + A,
    });
    const received: Request[] = [];
    const props: unknown[] = [];
    const lookup = vi.fn(async () => Response.json(tenant));
    Object.assign(f.env, {
      LOGIN: {},
      LOGIN_CHANGE: "1",
      TENANT_CONFIG: { fetch: lookup },
      SHARED_APP: {
        async forTenant(p: unknown) {
          props.push(p);
          return {
            async fetch(r: Request) {
              expect(r.bodyUsed).toBe(false);
              received.push(r);
              return new Response("shared");
            },
          };
        },
      },
    });
    const request = new Request("https://" + host + "/nested?x=3", {
      method: "POST",
      body: "unchanged",
      headers: { cookie: "oa=test", "x-test": "a" },
    });
    const upgrade = new Request("https://" + vars.CONTENT_HOST + "/socket", {
      headers: { Upgrade: "websocket" },
    });
    expect(await (await call(f.env, request)).text()).toBe("shared");
    expect(await (await call(f.env, upgrade)).text()).toBe("shared");
    expect(received[0]).toBe(request);
    expect(received[1]).toBe(upgrade);
    expect(await received[0]?.text()).toBe("unchanged");
    expect(lookup).toHaveBeenCalledWith(
      "https://config.internal/workspaces/" + A,
      { redirect: "manual" },
    );
    expect(props[0]).toEqual({
      TENANT: tenant,
      AUTH_BROKER: { gate: { installId: A, kind: "auth" } },
      DIRECTORY_BROKER: { gate: { installId: A, kind: "directory" } },
      BILLING: { billingGate: { installId: A, appHost: host } },
      LOGIN: { loginGate: { installId: A } },
      LOGIN_EDITABLE: true,
      SHARING: { sharingGate: { installId: A } },
    });
    expect(f.scripts).toEqual([]);
    expect(
      (await call(f.env, "https://beta.open-artifacts-staging.app")).status,
    ).toBe(200);
    expect(f.scripts).toEqual(["oa-s-" + B]);
    expect(props).toHaveLength(2);
    expect(f.args[0]).not.toHaveProperty("props.TENANT");
  });
  it.each([
    null,
    { installId: B, vars },
    { installId: A, vars: { ...vars, APP_HOST: "other.test" } },
    { installId: A, vars: {} },
    { installId: A },
  ] as unknown[])(
    "fails closed on missing or inconsistent config %#",
    async (config) => {
      const f = fakes({ [host]: "shared:" + A });
      const target = vi.fn();
      Object.assign(f.env, {
        SHARED_APP: { forTenant: target },
        TENANT_CONFIG: {
          fetch: async () =>
            config
              ? Response.json(config)
              : new Response(null, { status: 404 }),
        },
      });
      const r = await call(f.env, "https://" + host);
      expect(r.status).toBe(503);
      expect(await r.text()).toBe("Service unavailable");
      expect(target).not.toHaveBeenCalled();
      expect(f.scripts).toEqual([]);
    },
  );
  it("refuses either missing binding without trying WfP", async () => {
    const f = fakes({ [host]: "shared:" + A });
    const lookup = vi.fn(async () => Response.json(tenant));
    f.env.TENANT_CONFIG = { fetch: lookup };
    expect((await call(f.env, "https://" + host)).status).toBe(503);
    expect(lookup).not.toHaveBeenCalled();
    delete f.env.TENANT_CONFIG;
    const target = vi.fn();
    f.env.SHARED_APP = { forTenant: target };
    expect((await call(f.env, "https://" + host)).status).toBe(503);
    expect(target).not.toHaveBeenCalled();
    expect(f.scripts).toEqual([]);
  });
  it.each(["paused:", "closed:", "paused:shared:", "closed:shared:"])(
    "answers %s before config or compute",
    async (prefix) => {
      const f = fakes({ [host]: prefix + A });
      const lookup = vi.fn();
      f.env.TENANT_CONFIG = { fetch: lookup };
      expect((await call(f.env, "https://" + host)).status).toBe(503);
      expect(lookup).not.toHaveBeenCalled();
      expect(f.scripts).toEqual([]);
    },
  );
  it("routes an interactive shared t-* fixture to REDLINE_APP and returns 503 on version mismatch without touching SHARED_APP", async () => {
    const tHost = "t-proof.open-artifacts-staging.app";
    const tTenant = {
      installId: A,
      vars: {
        ...tenant.vars,
        APP_HOST: tHost,
        CONTENT_HOST: "t-proof.open-artifacts-staging.page",
        REDLINE_SIGNUP: "0" + "A".repeat(25),
        REDLINE_GENERATION: "1",
        REDLINE_VERSION: "0.504.0",
        TEST_HOOKS: "1",
        TEST_HOOK_KEY: "k".repeat(48),
      },
    };
    let liveVersion = "0.504.0";
    const f = fakes({ [tHost]: "shared:" + A });
    const ordinary = vi.fn();
    f.env.TENANT_CONFIG = {
      fetch: vi.fn(async () => Response.json(tTenant)),
    };
    f.env.SHARED_APP = { forTenant: ordinary };
    f.env.REDLINE_APP = {
      forTenant: vi.fn(async ({ TENANT }) => {
        if (TENANT.vars.REDLINE_VERSION !== liveVersion)
          throw new Error("red-line identity changed");
        return {
          fetch: async () =>
            Response.json({
              installId: TENANT.installId,
              version: liveVersion,
              testHooks: true,
            }),
        } as unknown as Awaited<
          ReturnType<NonNullable<Env["REDLINE_APP"]>["forTenant"]>
        >;
      }),
    };
    const ok = await call(f.env, "https://" + tHost + "/healthz");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      installId: A,
      version: "0.504.0",
      testHooks: true,
    });
    liveVersion = "0.505.0";
    const mismatch = await call(f.env, "https://" + tHost + "/healthz");
    expect(await observe(mismatch)).toEqual(UNAVAILABLE);
    expect(ordinary).not.toHaveBeenCalled();
    expect(f.scripts).toEqual([]);
  });

  it.each([
    ["paused", PAUSED_COPY],
    ["closed", CLOSED_COPY],
  ] as const)(
    "returns %s 503 copy when HOSTS is stale serving and TENANT_CONFIG returns 404 with matching x-oa-workspace-mode",
    async (mode, copy) => {
      const f = fakes({ [host]: "shared:" + A });
      const sharedApp = vi.fn();
      const redlineApp = vi.fn();
      f.env.SHARED_APP = { forTenant: sharedApp };
      f.env.REDLINE_APP = { forTenant: redlineApp };
      f.env.TENANT_CONFIG = {
        fetch: vi.fn(
          async () =>
            new Response(null, {
              status: 404,
              headers: {
                "cache-control": "private, no-store",
                [WORKSPACE_MODE_HEADER]: mode,
              },
            }),
        ),
      };

      const plain = await call(f.env, "https://" + host + "/api/v1/health");
      expect(plain.status).toBe(503);
      expect(plain.headers.get("content-type")).toBe(
        "text/plain; charset=utf-8",
      );
      expect(plain.headers.get("cache-control")).toBe("no-store");
      expect(plain.headers.get("retry-after")).toBeNull();
      expect(await plain.text()).toBe(`${copy.title}. ${copy.body}\n`);

      const html = await call(f.env, "https://" + host + "/", {
        headers: { accept: "text/html,application/xhtml+xml" },
      });
      expect(html.status).toBe(503);
      expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(html.headers.get("cache-control")).toBe("no-store");
      expect(html.headers.get("retry-after")).toBeNull();
      const htmlBody = await html.text();
      expect(htmlBody).toContain(`<h1>${copy.title}</h1>`);
      expect(htmlBody).toContain(`<p>${copy.body}</p>`);

      expect(sharedApp).not.toHaveBeenCalled();
      expect(redlineApp).not.toHaveBeenCalled();
      expect(f.scripts).toEqual([]);
    },
  );

  it("still returns generic 503 Service unavailable when TENANT_CONFIG returns plain 404 without x-oa-workspace-mode", async () => {
    const f = fakes({ [host]: "shared:" + A });
    const sharedApp = vi.fn();
    f.env.SHARED_APP = { forTenant: sharedApp };
    f.env.TENANT_CONFIG = {
      fetch: vi.fn(async () => new Response(null, { status: 404 })),
    };
    const r = await call(f.env, "https://" + host + "/");
    expect(await observe(r)).toEqual(UNAVAILABLE);
    expect(sharedApp).not.toHaveBeenCalled();
  });
});

describe("staging fixture activity", () => {
  const host = "t-work.open-artifacts-staging.app";
  it.each([
    ["GET", "/api/v1/me", 200, "session", true],
    ["GET", "/api/v1/artifacts", 200, "bearer", true],
    ["POST", "/__test/session", 200, "bearer", true],
    ["GET", "/api/v1/me", 401, "bearer", false],
    ["GET", "/api/v1/me", 200, "other", false],
    ["GET", "/api/v1/health", 200, "bearer", false],
    ["GET", "/api/v1/notifications", 200, "session", false],
    ["POST", "/__test/session", 200, "session", false],
    ["GET", "/api/v1/me", 200, "prod", false],
  ] as const)(
    "selects only authenticated test use (%s %s %s %s)",
    async (method, path, status, auth, accepted) => {
      const { env } = fakes(
        { [host]: A },
        { fetch: async () => Response.json({ ok: true }, { status }) },
      );
      if (auth === "prod") env.OA_ENV = "prod";
      env.AUTH_BROKER_ORIGIN = "https://auth.open-artifacts-staging.app";
      const calls: Request[] = [];
      env.LOGIN = {
        fetch: async (r: Request) => {
          if (new URL(r.url).pathname !== "/xshare/v1/home-capability")
            calls.push(r);
          return new Response(null, { status: 204 });
        },
      } as unknown as Env["LOGIN"];
      const bg: Promise<unknown>[] = [];
      const headers = {
        "x-oa-gate-install": B,
        "x-oa-fixture-host": "other",
        ...(auth === "session"
          ? { cookie: "__Host-oa_session=private" }
          : auth === "other"
            ? { cookie: "unused=private" }
            : { authorization: "Bearer private" }),
      };
      const req = new Request("https://" + host + path + "?private=1", {
        method,
        headers,
      });
      const result = await dispatch.fetch(req as In, env, {
        ...ctx,
        waitUntil: (p) => {
          bg.push(p);
        },
      });
      await Promise.all(bg);
      expect(result.status).toBe(status);
      expect(calls).toHaveLength(accepted ? 1 : 0);
      if (accepted) {
        expect(calls[0].url).toBe(
          "https://login.oa.internal/staging-fixture-activity",
        );
        expect(calls[0].body).toBeNull();
        expect(Object.fromEntries(calls[0].headers)).toEqual({
          "x-oa-gate-install": A,
          "x-oa-fixture-host": host,
        });
      }
    },
  );
});

describe("custom subdomains (cloud #1090)", () => {
  const customHost = "artifacts.finqore.com";
  const contentHost = "finqore.open-artifacts-staging.page";
  const legacyHost = "finqore.open-artifacts-staging.app";

  it("308 permanently redirects legacy <slug>.<app> with path & query, cache-control: no-store, never calling tenant", async () => {
    const f = fakes({
      [legacyHost]: formatHostsRedirect({ id: A, redirectTo: customHost }),
    });
    const res = await call(
      f.env,
      `https://${legacyHost}/a/123?tab=preview&x=1`,
      {
        headers: {
          cookie: "__Host-oa_session=secret",
          authorization: "Bearer secret",
        },
      },
    );
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe(
      `https://${customHost}/a/123?tab=preview&x=1`,
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(f.scripts).toEqual([]);
    expect(f.seen).toEqual([]);
  });

  it("fails closed 404 when serving JSON carries an appHost from another env", async () => {
    const f = fakes({
      [customHost]: formatHostsValue({
        id: A,
        topology: "shared",
        mode: "serving",
        appHost: "finqore.open-artifacts.app",
        slug: "finqore",
      }),
    });
    const res = await call(f.env, `https://${customHost}/api/v1/me`);
    expect(res.status).toBe(404);
    expect(f.scripts).toEqual([]);
  });

  it("propagates canonical appHost and slug (not appHost.split('.')[0]) to BillingGate, LoginGate, and requestSharingProps", async () => {
    const servingVal = formatHostsValue({
      id: A,
      topology: "shared",
      mode: "serving",
      appHost: customHost,
      slug: "finqore",
    });
    const seenProps: Record<string, unknown>[] = [];
    const f = fakes({
      [customHost]: servingVal,
      [contentHost]: servingVal,
    });
    f.env.LOGIN = {
      fetch: async () => new Response(null, { status: 204 }),
    } as unknown as Env["LOGIN"];
    f.env.LOGIN_CHANGE_SLUGS = "finqore";
    f.env.TENANT_CONFIG = {
      fetch: async () =>
        Response.json({
          installId: A,
          vars: {
            APP_HOST: customHost,
            CONTENT_HOST: contentHost,
            SESSION_SECRET: "s",
            CONTENT_SIGNING_KEY: "c",
            OWNER_EMAIL: "owner@finqore.com",
          },
        }),
    };
    f.env.SHARED_APP = {
      forTenant: async (props: Record<string, unknown>) => {
        seenProps.push(props);
        return { fetch: async () => Response.json({ ok: true }) };
      },
    } as unknown as Env["SHARED_APP"];

    // 1. Request on custom app host gets canonical appHost, slug="finqore" (LOGIN_EDITABLE), AND SHARING_HOME_URL.
    const rApp = await call(f.env, `https://${customHost}/api/v1/me`);
    expect(rApp.status).toBe(200);
    expect(seenProps[0]).toMatchObject({
      BILLING: { billingGate: { installId: A, appHost: customHost } },
      LOGIN_EDITABLE: true,
      SHARING_HOME_URL: "https://signup.open-artifacts-staging.app/sharing",
    });

    // 2. Request on <slug>.open-artifacts-staging.page gets canonical appHost & slug="finqore", but NO SHARING_HOME_URL.
    const rContent = await call(f.env, `https://${contentHost}/api/v1/me`);
    expect(rContent.status).toBe(200);
    expect(seenProps[1]).toMatchObject({
      BILLING: { billingGate: { installId: A, appHost: customHost } },
      LOGIN_EDITABLE: true,
    });
    expect(seenProps[1]).not.toHaveProperty("SHARING_HOME_URL");
  });

  it("SharingGate delivers to a verified custom subdomain via HOSTS KV and rejects unmapped/mismatched hosts", async () => {
    const servingVal = formatHostsValue({
      id: B,
      topology: "shared",
      mode: "serving",
      appHost: customHost,
      slug: "finqore",
    });
    let deliveredTo: string | null = null;
    const makeEnv = (hostsMap: Record<string, string>) => {
      const f = fakes(hostsMap);
      f.env.LOGIN = {
        fetch: async () =>
          Response.json({
            installId: B,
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
      } as unknown as Env["LOGIN"];
      f.env.TENANT_CONFIG = {
        fetch: async () =>
          Response.json({
            installId: B,
            vars: {
              APP_HOST: customHost,
              CONTENT_HOST: contentHost,
              SESSION_SECRET: "s",
              CONTENT_SIGNING_KEY: "c",
              OWNER_EMAIL: "owner@finqore.com",
            },
          }),
      };
      f.env.SHARED_APP = {
        forTenant: async () => ({
          fetch: async (req: Request) => {
            deliveredTo = req.url;
            return new Response(null, { status: 204 });
          },
        }),
      } as unknown as Env["SHARED_APP"];
      return f.env;
    };

    const gateReq = () =>
      new Request("https://sharing.oa.internal/xshare/v1/requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    const gateExports = ctx.exports as unknown as Parameters<
      typeof passSharingGate
    >[3];
    const wait = { waitUntil: () => {} };

    // Verified custom host serving B -> 204 delivered.
    const ok = await passSharingGate(
      gateReq(),
      makeEnv({ [customHost]: servingVal }),
      { installId: A },
      gateExports,
      wait,
    );
    expect(ok.status).toBe(204);
    expect(deliveredTo).toBe(`https://${customHost}/xshare/v1/requests`);

    // Missing in HOSTS KV -> 404.
    deliveredTo = null;
    const missing = await passSharingGate(
      gateReq(),
      makeEnv({}),
      { installId: A },
      gateExports,
      wait,
    );
    expect(missing.status).toBe(404);
    expect(deliveredTo).toBeNull();

    // Mapped to a different install (A instead of B) -> 404.
    const wrongOwner = await passSharingGate(
      gateReq(),
      makeEnv({
        [customHost]: formatHostsValue({
          id: A,
          topology: "shared",
          mode: "serving",
          appHost: customHost,
          slug: "acme",
        }),
      }),
      { installId: A },
      gateExports,
      wait,
    );
    expect(wrongOwner.status).toBe(404);
    expect(deliveredTo).toBeNull();
  });
});
