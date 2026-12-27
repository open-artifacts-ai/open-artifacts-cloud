import { GATE_MAX_BODY } from "@oa/broker-core/gate";
import { describe, expect, it } from "vitest";
import {
  LOGIN_ORIGIN,
  OPTOUT_GATE_PATHS,
  type OptoutGateEnv,
  type OptoutGateProps,
  optoutProps,
  passOptoutGate,
} from "../src/optout-gate.js";

// OptoutGate is a hosted install's narrow opt-out-only capability over the MCP
// gateway (cloud #869): strictly POST /optouts/check and POST /optouts/mint.
// Never forwards /login-domains, /members/sync, /referrals/*, /email-events/*,
// or any other route.

const A = "iabc123def45";
const B = "izzz999yyy88";
const props: OptoutGateProps = { installId: A };

function world() {
  const got: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string;
  }[] = [];
  const env: OptoutGateEnv = {
    LOGIN: {
      fetch: async (req: Request) => {
        got.push({
          url: req.url,
          method: req.method,
          headers: Object.fromEntries(req.headers),
          body: await req.text(),
        });
        return Response.json({ optedOut: false }, { status: 200 });
      },
    } as unknown as Fetcher,
  };
  return { env, got };
}

const post = (
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  new Request(`https://anything.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const err = async (r: Response) => {
  expect(r.headers.get("x-oa-gate")).toBe("1");
  return { status: r.status, ...((await r.json()) as object) };
};

describe("OptoutGate", () => {
  it("allows POST /optouts/check and POST /optouts/mint, stamps x-oa-gate-install, and forwards only allowed headers", async () => {
    expect(OPTOUT_GATE_PATHS).toEqual(["/optouts/check", "/optouts/mint"]);
    for (const path of OPTOUT_GATE_PATHS) {
      const { env, got } = world();
      const payload = {
        ts: 1700000000000,
        nonce: "n".repeat(16),
        h1: "a".repeat(64),
      };
      const r = await passOptoutGate(
        post(path, payload, {
          "x-oa-kid": "kid1",
          "x-oa-sig": "sig1",
          "x-oa-gate-install": B,
          "x-oa-gate-app-host": "evil.example",
          "cf-connecting-ip": "1.2.3.4",
          authorization: "Bearer secret",
          cookie: "a=b",
          "x-extra": "drop-me",
        }),
        props,
        env,
      );
      expect(r.status).toBe(200);
      expect(got).toHaveLength(1);
      expect(got[0]?.url).toBe(`${LOGIN_ORIGIN}${path}`);
      expect(got[0]?.method).toBe("POST");
      expect(got[0]?.headers).toEqual({
        "content-type": "application/json",
        "x-oa-kid": "kid1",
        "x-oa-sig": "sig1",
        // Strictly from ctx.props.installId, overriding spoofed header.
        "x-oa-gate-install": A,
      });
      expect(JSON.parse(got[0]?.body ?? "")).toEqual(payload);
    }
  });

  it("refuses non-POST methods, query strings, fragments, and every non-optout path with 404 + x-oa-gate: 1", async () => {
    const cases: [string, () => Request][] = [
      [
        "GET /optouts/check",
        () => new Request("https://x.example/optouts/check"),
      ],
      [
        "GET /optouts/mint",
        () => new Request("https://x.example/optouts/mint"),
      ],
      [
        "PUT /optouts/check",
        () =>
          new Request("https://x.example/optouts/check", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
      ],
      [
        "DELETE /optouts/mint",
        () =>
          new Request("https://x.example/optouts/mint", {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
      ],
      ["query string on check", () => post("/optouts/check?foo=1", {})],
      ["empty query on mint", () => post("/optouts/mint?", {})],
      ["fragment on check", () => post("/optouts/check#frag", {})],
      ["bare trailing # on check", () => post("/optouts/check#", {})],
      ["bare trailing # on mint", () => post("/optouts/mint#", {})],
      ["trailing slash on check", () => post("/optouts/check/", {})],
      ["trailing slash on mint", () => post("/optouts/mint/", {})],
      ["/optouts", () => post("/optouts", {})],
      ["/optouts/add", () => post("/optouts/add", {})],
      ["/optouts/remove", () => post("/optouts/remove", {})],
      ["/login-domains", () => post("/login-domains", {})],
      ["/members/sync", () => post("/members/sync", {})],
      ["/referrals/list", () => post("/referrals/list", {})],
      ["/referrals/create", () => post("/referrals/create", {})],
      ["/referrals/revoke", () => post("/referrals/revoke", {})],
      ["/referrals/qualify", () => post("/referrals/qualify", {})],
      ["/email-events", () => post("/email-events", {})],
      ["/email-events/bounce", () => post("/email-events/bounce", {})],
      ["/xshare/v1/notes", () => post("/xshare/v1/notes", {})],
      [
        "/staging-fixture-activity",
        () => post("/staging-fixture-activity", {}),
      ],
    ];
    for (const [label, mk] of cases) {
      const { env, got } = world();
      expect(await err(await passOptoutGate(mk(), props, env)), label).toEqual({
        status: 404,
        error: "not_found",
      });
      expect(got, label).toHaveLength(0);
    }
  });

  it("refuses non-JSON content-type (415), oversized body > GATE_MAX_BODY (413), and invalid/non-object JSON (400)", async () => {
    const { env, got } = world();
    const text = new Request("https://x.example/optouts/check", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(await err(await passOptoutGate(text, props, env))).toEqual({
      status: 415,
      error: "json_only",
    });

    const big = post("/optouts/check", "x".repeat(GATE_MAX_BODY + 1));
    expect(await err(await passOptoutGate(big, props, env))).toEqual({
      status: 413,
      error: "too_large",
    });

    for (const bad of ["not-json", "[]", '"str"', "123", "null"]) {
      expect(
        await err(await passOptoutGate(post("/optouts/mint", bad), props, env)),
        bad,
      ).toEqual({
        status: 400,
        error: "bad_json",
      });
    }
    expect(got).toHaveLength(0);
  });

  it("returns 500 gate_misconfigured for missing/malformed props, platform principal ids (including i0000gateway), or unbound LOGIN", async () => {
    const { env, got } = world();
    for (const badProps of [
      undefined,
      { installId: "nope" },
      { installId: 7 },
      { installId: "i000000admin" },
      { installId: "i00000signup" },
      { installId: "i0000gateway" },
    ]) {
      expect(
        await err(
          await passOptoutGate(
            post("/optouts/check", {}),
            badProps as unknown as OptoutGateProps,
            env,
          ),
        ),
      ).toEqual({
        status: 500,
        error: "gate_misconfigured",
      });
    }
    expect(
      await err(await passOptoutGate(post("/optouts/check", {}), props, {})),
    ).toEqual({
      status: 500,
      error: "gate_misconfigured",
    });
    expect(got).toHaveLength(0);
  });

  it("rejects upstream 3xx redirects with 502 bad_upstream and scrubs arbitrary upstream headers on JSON responses", async () => {
    const redirectEnv: OptoutGateEnv = {
      LOGIN: {
        fetch: async () =>
          new Response("redirect", {
            status: 302,
            headers: {
              location: "https://evil.example/steal",
              "x-debug-secret": "leak",
            },
          }),
      } as unknown as Fetcher,
    };
    const redirRes = await passOptoutGate(
      post("/optouts/check", { h1: "a".repeat(64) }),
      props,
      redirectEnv,
    );
    expect(await err(redirRes)).toEqual({
      status: 502,
      error: "bad_upstream",
    });
    expect(redirRes.headers.get("location")).toBeNull();
    expect(redirRes.headers.get("x-debug-secret")).toBeNull();

    const noisyEnv: OptoutGateEnv = {
      LOGIN: {
        fetch: async () =>
          new Response(JSON.stringify({ optedOut: true }), {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "set-cookie": "sid=leak",
              "x-debug-info": "internal",
              "x-oa-gate": "1",
              location: "https://ignored.example",
            },
          }),
      } as unknown as Fetcher,
    };
    const okRes = await passOptoutGate(
      post("/optouts/check", { h1: "a".repeat(64) }),
      props,
      noisyEnv,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(okRes.headers.get("set-cookie")).toBeNull();
    expect(okRes.headers.get("x-debug-info")).toBeNull();
    expect(okRes.headers.get("x-oa-gate")).toBeNull();
    expect(okRes.headers.get("location")).toBeNull();
    expect(await okRes.json()).toEqual({ optedOut: true });

    const cappedEnv: OptoutGateEnv = {
      LOGIN: {
        fetch: async () =>
          new Response(JSON.stringify({ error: "rate_limited" }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "60",
              "x-internal": "drop",
            },
          }),
      } as unknown as Fetcher,
    };
    const capRes = await passOptoutGate(
      post("/optouts/mint", { h1: "a".repeat(64) }),
      props,
      cappedEnv,
    );
    expect(capRes.status).toBe(429);
    expect(capRes.headers.get("x-oa-gate")).toBeNull();
    expect(capRes.headers.get("retry-after")).toBe("60");
    expect(capRes.headers.get("x-internal")).toBeNull();
    expect(await capRes.json()).toEqual({ error: "rate_limited" });
  });

  it("optoutProps returns OPTOUT scoped to installId only when LOGIN and OptoutGate are present and installId is valid", () => {
    const made: OptoutGateProps[] = [];
    const exports = {
      OptoutGate: (o: { props: OptoutGateProps }) => {
        made.push(o.props);
        return { gate: "optout", ...o.props } as unknown as Fetcher;
      },
    };
    const envWithLogin = { LOGIN: {} as Fetcher };

    expect(optoutProps(exports, A, {})).toEqual({});
    expect(optoutProps({}, A, envWithLogin)).toEqual({});
    expect(optoutProps(exports, "not-an-id", envWithLogin)).toEqual({});
    expect(optoutProps(exports, "i000000admin", envWithLogin)).toEqual({});
    expect(optoutProps(exports, "i00000signup", envWithLogin)).toEqual({});
    expect(optoutProps(exports, "i0000gateway", envWithLogin)).toEqual({});
    expect(made).toHaveLength(0);

    const out = optoutProps(exports, A, envWithLogin);
    expect(Object.keys(out)).toEqual(["OPTOUT"]);
    expect(out.OPTOUT).toEqual({ gate: "optout", installId: A });
    expect(made).toEqual([{ installId: A }]);
  });
});
