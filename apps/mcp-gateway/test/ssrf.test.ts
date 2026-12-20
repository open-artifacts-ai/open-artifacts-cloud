import { describe, expect, it } from "vitest";
import {
  assertPublicResolution,
  customOrigin,
  dohResolver,
  guardedFetch,
  isBlockedAddress,
  MAX_TIMEOUT_MS,
  SsrfError,
  validatePublicHttpsUrl,
  verifyUpstreamResource,
} from "../src/ssrf.js";

const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof SsrfError ? e.reason : `not SsrfError: ${e}`;
  }
  return "allowed";
};
const reasonAsync = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof SsrfError ? e.reason : `not SsrfError: ${e}`;
  }
  return "allowed";
};

const publicDns = async () => [
  "93.184.215.14",
  "2606:2800:21f:cb07:6820:80da:af6b:8b2c",
];

describe("validatePublicHttpsUrl", () => {
  it("accepts public https hosts and normalizes the origin", () => {
    expect(customOrigin("https://Artifacts.Example.com/")).toBe(
      "https://artifacts.example.com",
    );
    expect(customOrigin("https://artifacts.example.com:443/mcp")).toBe(
      "https://artifacts.example.com",
    );
    expect(customOrigin("https://artifacts.example.com./")).toBe(
      "https://artifacts.example.com",
    );
  });

  it("blocks a separate gateway origin and matches only whole DNS labels", () => {
    const platform = { GATEWAY_ORIGIN: "https://gateway.example.com/" };
    expect(
      reason(() => customOrigin("https://GATEWAY.example.com./", platform)),
    ).toBe("internal_name");
    for (const host of [
      "notopen-artifacts.app",
      "open-artifacts.app.example.com",
      "mygateway.example.com",
    ])
      expect(customOrigin(`https://${host}`, platform)).toBe(`https://${host}`);
  });

  it("allows a DNS name that merely starts with 0x (0x.org), and still blocks hex IPv4", () => {
    expect(customOrigin("https://0x.org")).toBe("https://0x.org");
    expect(customOrigin("https://0xproject.example.com")).toBe(
      "https://0xproject.example.com",
    );
    for (const u of [
      "https://0x7f000001",
      "https://0x7f.0.0.1",
      "https://0x7F.0x0.0x0.0x1",
      "https://0xa9fea9fe", // 169.254.169.254
    ])
      expect(reason(() => validatePublicHttpsUrl(u))).toBe("ip_literal");
  });

  it.each([
    ["http://artifacts.example.com", "scheme"],
    ["ftp://artifacts.example.com", "scheme"],
    ["javascript:alert(1)", "scheme"],
    ["file:///etc/passwd", "scheme"],
    ["https://user:pass@artifacts.example.com", "userinfo"],
    ["https://user@artifacts.example.com", "userinfo"],
    ["https://artifacts.example.com:8443", "port"],
    ["https://artifacts.example.com:80", "port"],
    ["https://127.0.0.1", "ip_literal"],
    ["https://2130706433", "ip_literal"], // decimal 127.0.0.1
    ["https://0x7f000001", "ip_literal"], // hex 127.0.0.1
    ["https://0177.0.0.1", "ip_literal"], // octal 127.0.0.1
    ["https://169.254.169.254/latest/meta-data", "ip_literal"],
    ["https://[::1]", "ip_literal"],
    ["https://[::ffff:127.0.0.1]", "ip_literal"],
    ["https://[fd00::1]", "ip_literal"],
    ["https://93.184.215.14", "ip_literal"], // public, but still not a name
    ["https://localhost", "internal_name"],
    ["https://foo.localhost", "internal_name"],
    ["https://metadata.google.internal", "internal_name"],
    ["https://printer.local", "internal_name"],
    ["https://router.lan", "internal_name"],
    ["https://intranet", "internal_name"],
    ["https://host.home.arpa", "internal_name"],
    ["https://x.onion", "internal_name"],
    ["https://artifacts.example.com\\@evil.com", "bad_url"],
    ["https://artifacts.example.com/\u0000", "bad_url"],
    [" https://artifacts.example.com", "bad_url"],
    ["not a url", "bad_url"],
  ])("refuses %s (%s)", (url, why) => {
    expect(reason(() => validatePublicHttpsUrl(url))).toBe(why);
  });
});

describe("isBlockedAddress", () => {
  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1", // CGNAT
    "100.127.255.255",
    "127.0.0.1",
    "169.254.169.254", // cloud metadata
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.170",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1", // IPv4-mapped
    "::ffff:7f00:1", // IPv4-mapped, hex form
    "::ffff:93.184.215.14", // mapped is refused even when the v4 is public
    "::127.0.0.1", // IPv4-compatible
    "64:ff9b::a9fe:a9fe", // NAT64 of 169.254.169.254
    "2002:7f00:1::", // 6to4 of 127.0.0.1
    "fc00::1", // ULA
    "fd12:3456::1", // ULA
    "fe80::1", // link-local
    "fec0::1", // site-local
    "ff02::1", // multicast
    "2001:db8::1", // documentation
    "[::1]",
    "fe80::1%eth0",
    "not-an-ip",
  ])("blocks %s", (a) => {
    expect(isBlockedAddress(a)).toBe(true);
  });
  it.each([
    "93.184.215.14",
    "1.1.1.1",
    "100.63.255.255",
    "172.32.0.1",
    "2606:4700::1111",
    "64:ff9b::5db8:d70e",
  ])("allows public %s", (a) => {
    expect(isBlockedAddress(a)).toBe(false);
  });
});

describe("assertPublicResolution", () => {
  it("passes when every address is public", async () => {
    await expect(
      assertPublicResolution("a.example.com", publicDns),
    ).resolves.toBeUndefined();
  });
  it("refuses a host with any private answer (DNS rebinding to metadata)", async () => {
    expect(
      await reasonAsync(
        assertPublicResolution("a.example.com", async () => [
          "93.184.215.14",
          "169.254.169.254",
        ]),
      ),
    ).toBe("private_address");
  });
  it("refuses a host with no answer", async () => {
    expect(
      await reasonAsync(
        assertPublicResolution("a.example.com", async () => []),
      ),
    ).toBe("unresolved");
  });
});

describe("dohResolver", () => {
  const answer = (type: number, data: string) =>
    Response.json({ Answer: [{ type, data }] });

  it("asks for A and AAAA at once, under the caller's one signal", async () => {
    const asked: { type: string; signal: AbortSignal }[] = [];
    let openA!: () => void;
    const aaaaAsked = new Promise<void>((r) => {
      openA = r;
    });
    const fetcher = (async (u: string, init: RequestInit) => {
      const type = new URL(u).searchParams.get("type") as string;
      asked.push({ type, signal: init.signal as AbortSignal });
      if (type === "A") {
        // A answers only once AAAA was asked too: a sequential resolver
        // would never get here.
        await aaaaAsked;
        return answer(1, "93.184.215.14");
      }
      openA();
      return answer(28, "2606:2800:21f:cb07:6820:80da:af6b:8b2c");
    }) as unknown as typeof fetch;
    const signal = new AbortController().signal;
    const addrs = await dohResolver(fetcher)("a.example.com", signal);
    expect(addrs.sort()).toEqual([
      "2606:2800:21f:cb07:6820:80da:af6b:8b2c",
      "93.184.215.14",
    ]);
    expect(asked.map((a) => a.type).sort()).toEqual(["A", "AAAA"]);
    for (const a of asked) expect(a.signal).toBe(signal);
  });

  it("wraps a DoH timeout, network error, HTTP error or bad JSON in an SsrfError", async () => {
    const cases: [() => Promise<Response>, string][] = [
      [
        async () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
        "timeout",
      ],
      [
        async () => {
          throw new DOMException("aborted", "AbortError");
        },
        "timeout",
      ],
      [
        async () => {
          throw new TypeError("Network connection lost.");
        },
        "unresolved",
      ],
      [async () => new Response("busy", { status: 503 }), "unresolved"],
      [async () => new Response("<html>"), "unresolved"],
    ];
    for (const [impl, why] of cases)
      expect(
        await reasonAsync(
          dohResolver(impl as unknown as typeof fetch)("a.example.com"),
        ),
      ).toBe(why);
  });
});

describe("guardedFetch", () => {
  it("DNS and the fetch share one deadline: the same signal, no second timer", async () => {
    let dnsSignal: AbortSignal | undefined;
    let fetchSignal: AbortSignal | undefined;
    const fetcher = (async (_u: string, init: RequestInit) => {
      fetchSignal = init.signal as AbortSignal;
      return new Response("ok");
    }) as unknown as typeof fetch;
    await guardedFetch(
      "https://a.example.com/x",
      {},
      {
        fetcher,
        resolve: async (_h, signal) => {
          dnsSignal = signal;
          return ["93.184.215.14"];
        },
      },
    );
    expect(dnsSignal).toBeInstanceOf(AbortSignal);
    expect(fetchSignal).toBe(dnsSignal);
  });

  it("a DoH failure is an SsrfError (timeout or unresolved) and never reaches the upstream", async () => {
    const seen: string[] = [];
    const dohTimesOut = (async (u: string) => {
      seen.push(new URL(u).host);
      if (new URL(u).host === "cloudflare-dns.com")
        throw new DOMException("The operation timed out.", "TimeoutError");
      return new Response("upstream");
    }) as unknown as typeof fetch;
    expect(
      await reasonAsync(
        guardedFetch("https://a.example.com/", {}, { fetcher: dohTimesOut }),
      ),
    ).toBe("timeout");
    const dohDown = (async (u: string) => {
      seen.push(new URL(u).host);
      if (new URL(u).host === "cloudflare-dns.com")
        throw new TypeError("Network connection lost.");
      return new Response("upstream");
    }) as unknown as typeof fetch;
    expect(
      await reasonAsync(
        guardedFetch("https://a.example.com/", {}, { fetcher: dohDown }),
      ),
    ).toBe("unresolved");
    expect(seen.every((h) => h === "cloudflare-dns.com")).toBe(true);
  });

  it("gives up at the deadline even when the resolver ignores it", async () => {
    const ctrl = new AbortController();
    let called = 0;
    const fetcher = (async () => {
      called++;
      return new Response("x");
    }) as unknown as typeof fetch;
    const p = guardedFetch(
      "https://a.example.com/",
      {},
      {
        fetcher,
        signal: ctrl.signal,
        resolve: () => {
          // The budget runs out while DNS hangs forever.
          ctrl.abort(new DOMException("deadline", "TimeoutError"));
          return new Promise<string[]>(() => {});
        },
      },
    );
    expect(await reasonAsync(p)).toBe("timeout");
    expect(called).toBe(0);
  });

  it("never follows redirects, and asks fetch not to", async () => {
    const seen: RequestInit[] = [];
    const fetcher = (async (_u: string, init: RequestInit) => {
      seen.push(init);
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/" },
      });
    }) as unknown as typeof fetch;
    expect(
      await reasonAsync(
        guardedFetch(
          "https://a.example.com/mcp",
          {},
          { fetcher, resolve: publicDns },
        ),
      ),
    ).toBe("redirect");
    expect(seen[0].redirect).toBe("manual");
  });

  it("does not call fetch at all for a refused URL or a private resolution", async () => {
    let called = 0;
    const fetcher = (async () => {
      called++;
      return new Response("x");
    }) as unknown as typeof fetch;
    expect(
      await reasonAsync(
        guardedFetch("https://127.0.0.1/", {}, { fetcher, resolve: publicDns }),
      ),
    ).toBe("ip_literal");
    expect(
      await reasonAsync(
        guardedFetch(
          "https://rebind.example.com/",
          {},
          { fetcher, resolve: async () => ["10.0.0.5"] },
        ),
      ),
    ).toBe("private_address");
    expect(called).toBe(0);
  });

  it("maps an aborted fetch to a timeout, and caps the budget at 10 s", async () => {
    const signals: AbortSignal[] = [];
    const fetcher = (async (_u: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;
    expect(
      await reasonAsync(
        guardedFetch(
          "https://slow.example.com/",
          {},
          { fetcher, resolve: publicDns, timeoutMs: 60_000 },
        ),
      ),
    ).toBe("timeout");
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(MAX_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it("returns a 2xx response as is", async () => {
    const fetcher = (async () =>
      new Response("ok", { status: 200 })) as unknown as typeof fetch;
    const res = await guardedFetch(
      "https://a.example.com/x",
      {},
      { fetcher, resolve: publicDns },
    );
    expect(await res.text()).toBe("ok");
  });
});

describe("verifyUpstreamResource", () => {
  const serve = (
    routes: Record<string, Response | (() => Response)>,
    seen: string[] = [],
  ) =>
    (async (u: string) => {
      seen.push(u);
      const r = routes[u];
      if (!r) return new Response("nope", { status: 404 });
      return typeof r === "function" ? r() : r;
    }) as unknown as typeof fetch;
  const meta = (o: Record<string, unknown>) => () => Response.json(o);

  it("accepts a same-origin resource with public https authorization servers", async () => {
    const seen: string[] = [];
    const fetcher = serve(
      {
        "https://artifacts.example.com/.well-known/oauth-protected-resource/mcp":
          meta({
            resource: "https://artifacts.example.com/mcp",
            authorization_servers: ["https://artifacts.example.com"],
          }),
      },
      seen,
    );
    await expect(
      verifyUpstreamResource("https://artifacts.example.com/", {
        fetcher,
        resolve: publicDns,
      }),
    ).resolves.toEqual({
      origin: "https://artifacts.example.com",
      resource: "https://artifacts.example.com/mcp",
      authorizationServers: ["https://artifacts.example.com"],
    });
    expect(seen).toEqual([
      "https://artifacts.example.com/.well-known/oauth-protected-resource/mcp",
    ]);
  });

  it("falls back to the root metadata path", async () => {
    const fetcher = serve({
      "https://artifacts.example.com/.well-known/oauth-protected-resource":
        meta({
          resource: "https://artifacts.example.com",
          authorization_servers: ["https://auth.example.com"],
        }),
    });
    const r = await verifyUpstreamResource("https://artifacts.example.com", {
      fetcher,
      resolve: publicDns,
    });
    expect(r.authorizationServers).toEqual(["https://auth.example.com"]);
  });

  it.each([
    [
      "another origin's resource",
      {
        resource: "https://evil.example.net/mcp",
        authorization_servers: ["https://artifacts.example.com"],
      },
    ],
    [
      "no authorization server",
      {
        resource: "https://artifacts.example.com/mcp",
        authorization_servers: [],
      },
    ],
    [
      "a private authorization server",
      {
        resource: "https://artifacts.example.com/mcp",
        authorization_servers: ["https://10.0.0.1"],
      },
    ],
    [
      "an http authorization server",
      {
        resource: "https://artifacts.example.com/mcp",
        authorization_servers: ["http://auth.example.com"],
      },
    ],
    [
      "no resource",
      { authorization_servers: ["https://artifacts.example.com"] },
    ],
  ])("refuses %s", async (_name, body) => {
    const fetcher = serve({
      "https://artifacts.example.com/.well-known/oauth-protected-resource/mcp":
        meta(body),
    });
    expect(
      await reasonAsync(
        verifyUpstreamResource("https://artifacts.example.com", {
          fetcher,
          resolve: publicDns,
        }),
      ),
    ).toBe("upstream");
  });

  it.each([
    ["userinfo", "https://u:p@artifacts.example.com/mcp"],
    ["a username only", "https://u@artifacts.example.com/mcp"],
    ["http", "http://artifacts.example.com/mcp"],
  ])(
    "refuses a same-origin metadata resource with %s",
    async (_n, resource) => {
      const fetcher = serve({
        "https://artifacts.example.com/.well-known/oauth-protected-resource/mcp":
          meta({
            resource,
            authorization_servers: ["https://artifacts.example.com"],
          }),
      });
      expect(
        await reasonAsync(
          verifyUpstreamResource("https://artifacts.example.com", {
            fetcher,
            resolve: publicDns,
          }),
        ),
      ).toBe("upstream");
    },
  );

  it("both metadata paths (and their DNS) share one deadline", async () => {
    const ctrl = new AbortController();
    const seen: string[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const fetcher = (async (u: string, init: RequestInit) => {
      seen.push(u);
      signals.push(init.signal ?? undefined);
      // The first path spends the whole budget, then 404s.
      ctrl.abort(new DOMException("deadline", "TimeoutError"));
      return new Response("nope", { status: 404 });
    }) as unknown as typeof fetch;
    let resolves = 0;
    expect(
      await reasonAsync(
        verifyUpstreamResource("https://artifacts.example.com", {
          fetcher,
          signal: ctrl.signal,
          resolve: async (_h, signal) => {
            resolves++;
            signals.push(signal);
            return ["93.184.215.14"];
          },
        }),
      ),
    ).toBe("timeout");
    // DNS and fetch of the first hop used one signal; the second hop never ran.
    expect(signals).toHaveLength(2);
    expect(signals[1]).toBe(signals[0]);
    expect(resolves).toBe(1);
    expect(seen).toEqual([
      "https://artifacts.example.com/.well-known/oauth-protected-resource/mcp",
    ]);
  });

  it("refuses a host that is not an MCP resource, a redirecting one and an oversized body", async () => {
    expect(
      await reasonAsync(
        verifyUpstreamResource("https://plain.example.com", {
          fetcher: serve({}),
          resolve: publicDns,
        }),
      ),
    ).toBe("upstream");
    const redirecting = serve({
      "https://artifacts.example.com/.well-known/oauth-protected-resource/mcp":
        () =>
          new Response(null, {
            status: 301,
            headers: { location: "https://127.0.0.1/" },
          }),
    });
    expect(
      await reasonAsync(
        verifyUpstreamResource("https://artifacts.example.com", {
          fetcher: redirecting,
          resolve: publicDns,
        }),
      ),
    ).toBe("redirect");
    const huge = serve({
      "https://artifacts.example.com/.well-known/oauth-protected-resource/mcp":
        () =>
          new Response("x".repeat(70 * 1024), {
            headers: { "content-type": "application/json" },
          }),
    });
    expect(
      await reasonAsync(
        verifyUpstreamResource("https://artifacts.example.com", {
          fetcher: huge,
          resolve: publicDns,
        }),
      ),
    ).toBe("too_large");
  });

  it("refuses a private URL before any request", async () => {
    let called = 0;
    const fetcher = (async () => {
      called++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    expect(
      await reasonAsync(
        verifyUpstreamResource("https://192.168.0.10", {
          fetcher,
          resolve: publicDns,
        }),
      ),
    ).toBe("ip_literal");
    expect(called).toBe(0);
  });
});
