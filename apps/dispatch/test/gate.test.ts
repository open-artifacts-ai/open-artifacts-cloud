import {
  type BrokerGateEnv,
  type BrokerGateProps,
  GATE_MAX_BODY,
  GATE_ROUTES,
  passGate,
} from "@oa/broker-core/gate";
import { describe, expect, it } from "vitest";

// BrokerGate is an install's only path to the brokers. Each case below is one
// of the gate's refusals, or proof that an allowed call reaches only the
// fixed broker with the body and the three allowed headers.

const A = "iabc123def45";
const B = "izzz999yyy88";
const AUTH = "https://auth.open-artifacts-staging.app";
const DIR = "https://directory.open-artifacts-staging.app";

function broker() {
  const got: {
    url: string;
    method: string;
    headers: [string, string][];
    body: string;
  }[] = [];
  const f = {
    fetch: async (req: Request) => {
      got.push({
        url: req.url,
        method: req.method,
        headers: [...req.headers],
        body: await req.text(),
      });
      return Response.json({ id_token: "t" }, { status: 200 });
    },
  } as unknown as Fetcher;
  return { f, got };
}

function world() {
  const auth = broker();
  const dir = broker();
  const env: BrokerGateEnv = {
    AUTH_BROKER: auth.f,
    DIRECTORY_BROKER: dir.f,
    AUTH_BROKER_ORIGIN: AUTH,
    DIRECTORY_BROKER_ORIGIN: DIR,
  };
  return { env, auth: auth.got, dir: dir.got };
}

const auth: BrokerGateProps = { installId: A, kind: "auth" };
const dir: BrokerGateProps = { installId: A, kind: "directory" };

const post = (
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** A gate refusal: its status and body, and it carries the gate's marker. */
const err = async (r: Response) => {
  expect(r.headers.get("x-oa-gate")).toBe("1");
  return { status: r.status, ...((await r.json()) as object) };
};

describe("BrokerGate: allowed calls", () => {
  it("redeem goes to the auth broker at its fixed origin, body unchanged, three headers only", async () => {
    const w = world();
    const body = JSON.stringify({ install: A, code: "c", ts: 1 });
    const r = await passGate(
      post("https://anything.example/google/redeem", body, {
        "x-oa-kid": "k1",
        "x-oa-sig": "s1",
        host: "evil.example",
        "x-forwarded-host": "evil.example",
        "cf-connecting-ip": "1.2.3.4",
        cookie: "a=b",
        authorization: "Bearer x",
        "x-oa-gate-install": B,
      }),
      auth,
      w.env,
    );
    expect(r.status).toBe(200);
    expect(w.dir).toEqual([]);
    expect(w.auth).toHaveLength(1);
    const g = w.auth[0];
    expect(g?.url).toBe(`${AUTH}/google/redeem`);
    expect(g?.method).toBe("POST");
    expect(g?.body).toBe(body);
    expect(Object.fromEntries(g?.headers ?? [])).toEqual({
      "content-type": "application/json",
      "x-oa-kid": "k1",
      "x-oa-sig": "s1",
      // The broker's rate key for gate traffic: this gate's install only.
      "x-oa-gate-install": A,
    });
  });

  it("both directory routes go to the directory broker only", async () => {
    const w = world();
    for (const path of GATE_ROUTES.directory) {
      const r = await passGate(
        post(`${DIR}${path}`, { install: A }),
        dir,
        w.env,
      );
      expect(r.status).toBe(200);
    }
    expect(w.dir.map((g) => g.url)).toEqual(
      GATE_ROUTES.directory.map((p) => `${DIR}${p}`),
    );
    expect(w.auth).toEqual([]);
  });

  it("the allowlist is exactly the server's POST routes", () => {
    // Pin-transition compatibility: accept the current v0.688.0 base list,
    // with open-artifacts#3087 (GitHub/Microsoft/Apple sign-in redeems), with
    // open-artifacts#6066 (Google Workspace MCP connectors), or with both.
    const connectorsBase = [
      "/connectors/github/redeem",
      "/connectors/github/refresh",
      "/connectors/github/status",
      "/connectors/slack/redeem",
      "/connectors/slack/refresh",
      "/connectors/slack/status",
    ];
    const signIn3087 = ["/github/redeem", "/microsoft/redeem", "/apple/redeem"];
    const googleWorkspace = [
      "/connectors/google-drive/redeem",
      "/connectors/google-drive/refresh",
      "/connectors/google-drive/status",
      "/connectors/gmail/redeem",
      "/connectors/gmail/refresh",
      "/connectors/gmail/status",
      "/connectors/google-calendar/redeem",
      "/connectors/google-calendar/refresh",
      "/connectors/google-calendar/status",
    ];
    const base = ["/google/redeem", ...connectorsBase];
    const withSignIn = ["/google/redeem", ...signIn3087, ...connectorsBase];
    const withGoogleWorkspace = [...base, ...googleWorkspace];
    const withBoth = [...withSignIn, ...googleWorkspace];
    expect(new Set(GATE_ROUTES.auth).size).toBe(GATE_ROUTES.auth.length);
    expect([base, withSignIn, withGoogleWorkspace, withBoth]).toContainEqual(
      GATE_ROUTES.auth,
    );
    expect(GATE_ROUTES.directory).toEqual([
      "/google/directory/token",
      "/google/directory/revoke",
    ]);
    expect(Object.keys(GATE_ROUTES).sort()).toEqual(["auth", "directory"]);
  });

  it("handles /github/redeem, /microsoft/redeem, and /apple/redeem consistently with GATE_ROUTES.auth (open-artifacts#3087)", async () => {
    for (const path of [
      "/github/redeem",
      "/microsoft/redeem",
      "/apple/redeem",
    ]) {
      const w = world();
      const body = JSON.stringify({ install: A, code: "c", ts: 1 });
      const r = await passGate(
        post(`https://anything.example${path}`, body, {
          "x-oa-kid": "k1",
          "x-oa-sig": "s1",
          host: "evil.example",
          cookie: "a=b",
          "x-oa-gate-install": B,
        }),
        auth,
        w.env,
      );
      if (GATE_ROUTES.auth.includes(path)) {
        expect(r.status, path).toBe(200);
        expect(w.dir, path).toEqual([]);
        expect(w.auth, path).toHaveLength(1);
        expect(w.auth[0]?.url, path).toBe(`${AUTH}${path}`);
        expect(w.auth[0]?.body, path).toBe(body);
        expect(Object.fromEntries(w.auth[0]?.headers ?? []), path).toEqual({
          "content-type": "application/json",
          "x-oa-kid": "k1",
          "x-oa-sig": "s1",
          "x-oa-gate-install": A,
        });
      } else {
        expect(await err(r), path).toEqual({ status: 404, error: "not_found" });
        expect([...w.auth, ...w.dir], path).toEqual([]);
      }
    }
  });

  it("forwards every allowlisted auth route to the auth broker only, with install stamped", async () => {
    const w = world();
    for (const path of GATE_ROUTES.auth) {
      const r = await passGate(
        post(`${AUTH}${path}`, { install: A }),
        auth,
        w.env,
      );
      expect(r.status, path).toBe(200);
    }
    expect(w.auth.map((g) => g.url)).toEqual(
      GATE_ROUTES.auth.map((p) => `${AUTH}${p}`),
    );
    expect(w.dir).toEqual([]);
  });
});

describe("BrokerGate: refusals (nothing reaches a broker)", () => {
  it("a route of the other broker, an unknown path, a query or a non-POST → 404", async () => {
    const w = world();
    const cases: [Request, BrokerGateProps][] = [
      [post(`${AUTH}/google/directory/token`, { install: A }), auth],
      [post(`${DIR}/google/redeem`, { install: A }), dir],
      [post(`${AUTH}/google/redeem/`, { install: A }), auth],
      [post(`${AUTH}/google/authorize`, { install: A }), auth],
      [post(`${AUTH}/github/authorize`, { install: A }), auth],
      [post(`${AUTH}/github/callback`, { install: A }), auth],
      [post(`${AUTH}/microsoft/authorize`, { install: A }), auth],
      [post(`${AUTH}/microsoft/callback`, { install: A }), auth],
      [post(`${AUTH}/apple/authorize`, { install: A }), auth],
      [post(`${AUTH}/apple/callback`, { install: A }), auth],
      [post(`${DIR}/github/redeem`, { install: A }), dir],
      [post(`${DIR}/microsoft/redeem`, { install: A }), dir],
      [post(`${DIR}/apple/redeem`, { install: A }), dir],
      [post(`${AUTH}/github/redeem?x=1`, { install: A }), auth],
      [new Request(`${AUTH}/github/redeem`), auth],
      [post(`${AUTH}/microsoft/redeem?x=1`, { install: A }), auth],
      [new Request(`${AUTH}/microsoft/redeem`), auth],
      [post(`${AUTH}/apple/redeem?x=1`, { install: A }), auth],
      [new Request(`${AUTH}/apple/redeem`), auth],
      [post(`${AUTH}/connectors/github/authorize`, { install: A }), auth],
      [post(`${AUTH}/connectors/github/callback`, { install: A }), auth],
      [post(`${AUTH}/connectors/slack/authorize`, { install: A }), auth],
      [post(`${AUTH}/connectors/slack/callback`, { install: A }), auth],
      [post(`${AUTH}/connectors/google-drive/authorize`, { install: A }), auth],
      [post(`${AUTH}/connectors/google-drive/callback`, { install: A }), auth],
      [post(`${AUTH}/connectors/gmail/authorize`, { install: A }), auth],
      [post(`${AUTH}/connectors/gmail/callback`, { install: A }), auth],
      [
        post(`${AUTH}/connectors/google-calendar/authorize`, { install: A }),
        auth,
      ],
      [
        post(`${AUTH}/connectors/google-calendar/callback`, { install: A }),
        auth,
      ],
      [post(`${DIR}/connectors/github/redeem`, { install: A }), dir],
      [post(`${DIR}/connectors/slack/refresh`, { install: A }), dir],
      [post(`${DIR}/connectors/github/status`, { install: A }), dir],
      [post(`${DIR}/connectors/slack/status`, { install: A }), dir],
      [post(`${DIR}/connectors/google-drive/redeem`, { install: A }), dir],
      [post(`${DIR}/connectors/gmail/refresh`, { install: A }), dir],
      [post(`${DIR}/connectors/google-calendar/status`, { install: A }), dir],
      [post(`${AUTH}/connectors/unknown/status`, { install: A }), auth],
      [post(`${AUTH}/connectors/github/status?x=1`, { install: A }), auth],
      [new Request(`${AUTH}/connectors/slack/status`), auth],
      [
        post(`${AUTH}/connectors/google-drive/status?x=1`, { install: A }),
        auth,
      ],
      [new Request(`${AUTH}/connectors/gmail/status`), auth],
      [new Request(`${AUTH}/connectors/google-calendar/redeem`), auth],
      [post(`${AUTH}/google/redeem?x=1`, { install: A }), auth],
      [new Request(`${AUTH}/google/redeem`), auth],
      [
        new Request(`${AUTH}/google/redeem`, { method: "PUT", body: "{}" }),
        auth,
      ],
    ];
    for (const [req, p] of cases)
      expect(await err(await passGate(req, p, w.env))).toEqual({
        status: 404,
        error: "not_found",
      });
    expect([...w.auth, ...w.dir]).toEqual([]);
  });

  it("a body for another install → 403", async () => {
    const w = world();
    for (const body of [
      { install: B },
      { install: A.toUpperCase() },
      {},
      { install: [A] },
    ])
      expect(
        await err(
          await passGate(post(`${AUTH}/google/redeem`, body), auth, w.env),
        ),
      ).toEqual({
        status: 403,
        error: "install_mismatch",
      });
    expect(w.auth).toEqual([]);
  });

  it("not JSON → 415; JSON that isn't an object → 400", async () => {
    const w = world();
    const text = new Request(`${AUTH}/google/redeem`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ install: A }),
    });
    expect(await err(await passGate(text, auth, w.env))).toEqual({
      status: 415,
      error: "json_only",
    });
    for (const body of ["{", "", "null", "[]", '"x"', "1"])
      expect(
        await err(
          await passGate(post(`${AUTH}/google/redeem`, body), auth, w.env),
        ),
      ).toEqual({
        status: 400,
        error: "bad_json",
      });
    expect(w.auth).toEqual([]);
  });

  it("a body over the cap → 413, by Content-Length or by the bytes read", async () => {
    const w = world();
    const big = JSON.stringify({ install: A, pad: "x".repeat(GATE_MAX_BODY) });
    expect(
      await err(
        await passGate(post(`${AUTH}/google/redeem`, big), auth, w.env),
      ),
    ).toEqual({
      status: 413,
      error: "too_large",
    });
    // A stream with no Content-Length is cut off at the cap too.
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const req = new Request(`${AUTH}/google/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      // @ts-expect-error duplex is required for a streamed body in workerd
      duplex: "half",
    });
    expect(await err(await passGate(req, auth, w.env))).toEqual({
      status: 413,
      error: "too_large",
    });
    // Right at the cap is fine.
    const at = JSON.stringify({ install: A, p: "" });
    const fits = at.replace(
      '"p":""',
      `"p":"${"y".repeat(GATE_MAX_BODY - at.length)}"`,
    );
    expect(fits.length).toBe(GATE_MAX_BODY);
    expect(
      (await passGate(post(`${AUTH}/google/redeem`, fits), auth, w.env)).status,
    ).toBe(200);
    expect(w.auth).toHaveLength(1);
  });

  it("bad bytes in the body → 400", async () => {
    const w = world();
    const req = new Request(`${AUTH}/google/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array([0x7b, 0xff, 0x7d]),
    });
    expect(await err(await passGate(req, auth, w.env))).toEqual({
      status: 400,
      error: "bad_body",
    });
    expect(w.auth).toEqual([]);
  });

  it("missing or malformed props → 500, never a call", async () => {
    const w = world();
    for (const p of [
      undefined,
      { installId: "../x", kind: "auth" },
      { installId: A, kind: "other" },
      { installId: A, kind: "__proto__" },
    ] as unknown as BrokerGateProps[])
      expect(
        await err(
          await passGate(
            post(`${AUTH}/google/redeem`, { install: A }),
            p,
            w.env,
          ),
        ),
      ).toEqual({ status: 500, error: "gate_misconfigured" });
    expect([...w.auth, ...w.dir]).toEqual([]);
  });

  it("the broker's own response passes through without the gate's marker", async () => {
    const w = world();
    w.env.AUTH_BROKER = {
      fetch: async () => Response.json({ error: "not_found" }, { status: 404 }),
    } as unknown as Fetcher;
    const r = await passGate(
      post(`${AUTH}/google/redeem`, { install: A }),
      auth,
      w.env,
    );
    expect(r.status).toBe(404);
    expect(r.headers.get("x-oa-gate")).toBeNull();
  });
});
