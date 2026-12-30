// Hosted sign-in and the workspace picker (cloud #849 Slice 3, PR-C): Google
// through a fake auth broker, an emailed code through a recording
// WELCOME_EMAIL, the membership index through a fake MEMBERS RPC, and the
// grant that comes out. The clock is pinned and every wait is a signal: no
// sleeps.

import { env as testEnv } from "cloudflare:workers";
import {
  brokerNonce,
  keyId,
  publicFromPkcs8,
  verifyBrokerTicket,
} from "@oa/auth-core";
import { SCENE_SCRIPT } from "@oa/provision/auth-ui";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CSRF_COOKIE } from "../src/authorize.js";
import { FLOW_COOKIE, SIGNIN_COOKIE } from "../src/authz-common.js";
import {
  PICKER_SCRIPT,
  pickerScriptHash,
  sceneScriptHash,
} from "../src/consent.js";
import { base64url } from "../src/crypto.js";
import type { Env, MemberHit } from "../src/env.js";
import { memberHash1 } from "../src/member-hash.js";
import {
  BROKER_GOOGLE_CLIENT_ID,
  GATEWAY_PRINCIPAL_ID,
  GOOGLE_CALLBACK_PATH,
} from "../src/signin.js";
import type { CodeEmail } from "../src/signin-email.js";
import {
  type Deps,
  GATEWAY_ADMIT_CHECK_PATH,
  type GateExports,
  type GatewayPreflightProps,
} from "../src/upstream.js";
import { fakeWorkspace, WS, WS_ORIGIN } from "./fake-workspace.js";
import {
  call,
  type DispatchCall,
  fakeDispatcher,
  makeEnv,
  ORIGIN,
  pkce,
  REDIRECT,
  RESOURCE,
  registerClient,
  resetDbs,
  seedInstall,
} from "./helpers.js";

const db = (testEnv as unknown as { GATEWAY_DB: D1Database }).GATEWAY_DB;
const NOW = 1_800_000_000_000;
const APP = "open-artifacts-staging.app";
/** The contract's D2 test key: derived from the test root key. */
const HASH_KEY = "IRI5Pzvbop5idcv9rGoGKkGX0HlmE_XiMORK6dB0H74";
const ADA = "ada@example.com";
const SUB = "google-sub-1";

/** An Ed25519 PKCS#8 key (base64url) from one fill byte. */
const pkcs8 = (fill: number) => {
  const raw = new Uint8Array(48);
  raw.set(
    [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70],
    0,
  );
  raw.set([0x04, 0x22, 0x04, 0x20], 12);
  raw.fill(fill, 16);
  return base64url(raw);
};
const GATEWAY_KEY = pkcs8(31);

// --- A fake Google: a local RSA key and a JWT minted with it ------------------

let rsa: CryptoKeyPair;
beforeAll(async () => {
  rsa = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
});
const jwks: Deps["jwks"] = async () => rsa.publicKey;

async function mint(claims: Record<string, unknown>): Promise<string> {
  const enc = (o: unknown) =>
    base64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = enc({
    iss: "https://accounts.google.com",
    aud: BROKER_GOOGLE_CLIENT_ID.staging,
    sub: SUB,
    email: ADA,
    email_verified: true,
    iat: NOW / 1000,
    exp: NOW / 1000 + 3600,
    ...claims,
  });
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      rsa.privateKey,
      new TextEncoder().encode(`${head}.${body}`),
    ),
  );
  return `${head}.${body}.${base64url(sig)}`;
}

// --- The world one test runs in -------------------------------------------------

const INSTALLS = {
  acme: "iaaaaaaaaaa1",
  beta: "ibbbbbbbbbb2",
  cyan: "icccccccccc3",
} as const;

const hit = (slug: keyof typeof INSTALLS, methods = ["google", "email"]) =>
  ({
    installId: INSTALLS[slug],
    role: "member",
    slug,
    appHost: `${slug}.${APP}`,
    methods,
  }) satisfies MemberHit;

const TEST_GATES: GateExports = {
  BrokerGate: ({ props }) =>
    ({ gate: "broker", ...props }) as unknown as Fetcher,
  BillingGate: ({ props }) =>
    ({ gate: "billing", ...props }) as unknown as Fetcher,
  OptoutGate: ({ props }) =>
    ({ gate: "optout", ...props }) as unknown as Fetcher,
  SharingGate: ({ props }) =>
    ({ gate: "sharing", ...props }) as unknown as Fetcher,
};

function world(over: Partial<Env> = {}, depsOver: Partial<Deps> = {}) {
  const members = new Map<string, MemberHit[]>();
  const lookups: string[] = [];
  const mails: CodeEmail[] = [];
  const redeems: Request[] = [];
  const pending: Promise<unknown>[] = [];
  const clock = { now: NOW };
  let nextToken: () => Promise<string> = async () => mint({});
  let preflightHandler: (
    installId: string,
    call: DispatchCall,
  ) => Response | Promise<Response> = () => Response.json({ ok: true });
  const dispatcher = fakeDispatcher((dc) => {
    const props = dc.props as unknown as GatewayPreflightProps | undefined;
    const wsId = props?.mcpGateway?.workspaceId ?? "";
    const installId = wsId.startsWith("hosted:") ? wsId.slice(7) : "";
    return preflightHandler(installId, dc);
  });
  const env = makeEnv({
    APP_DOMAIN: APP,
    WELCOME_FROM: "sender@example.test",
    GATEWAY_BROKER_KEY: GATEWAY_KEY,
    MEMBER_HASH_KEY: HASH_KEY,
    BILLING: {} as Fetcher,
    DISPATCHER: dispatcher.ns,
    MEMBERS: {
      lookup: async (h1: string) => {
        lookups.push(h1);
        return members.get(h1) ?? [];
      },
    },
    AUTH_BROKER: {
      fetch: async (r: Request) => {
        redeems.push(r);
        return Response.json({ id_token: await nextToken() });
      },
    } as unknown as Fetcher,
    WELCOME_EMAIL: {
      send: async (m: CodeEmail) => {
        mails.push(m);
      },
    } as unknown as SendEmail,
    ...over,
  });
  const deps: Deps = {
    gates: TEST_GATES,
    now: () => clock.now,
    waitUntil: (p) => {
      pending.push(p);
    },
    jwks,
    ...depsOver,
  };
  return {
    env,
    deps,
    clock,
    mails,
    lookups,
    redeems,
    preflightCalls: dispatcher.calls,
    /** Sets the handler for POST /_gateway/admit-check calls. */
    onPreflight(
      fn: (
        installId: string,
        call: DispatchCall,
      ) => Response | Promise<Response>,
    ) {
      preflightHandler = fn;
    },
    /** Lists `hits` for `email`, as the index would. */
    async list(email: string, hits: MemberHit[]) {
      members.set(await memberHash1(HASH_KEY, email), hits);
    },
    /** The id token the next redeem returns. */
    tokenFor(f: () => Promise<string>) {
      nextToken = f;
    },
    /** Runs every background job (the code emails) to its end. */
    async settle() {
      await Promise.all(pending.splice(0));
    },
  };
}
type World = ReturnType<typeof world>;

// --- A browser: one cookie jar, forms posted as the pages build them ----------

const decode = (v: string) =>
  v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

function inputs(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(
    /<input type="hidden" name="([^"]+)" value="([^"]*)">/g,
  ))
    out[m[1] as string] = decode(m[2] as string);
  return out;
}
const CARRY = [
  "csrf",
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
  "scope",
];
const carriedOf = (html: string) => {
  const all = inputs(html);
  return Object.fromEntries(
    CARRY.filter((k) => k in all).map((k) => [k, all[k] as string]),
  );
};

class Browser {
  jar = new Map<string, string>();
  constructor(readonly w: World) {}
  private absorb(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair = "", ...attrs] = c.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (attrs.some((a) => a.trim() === "Max-Age=0")) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }
  header(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  async send(req: Request, deps: Deps = this.w.deps): Promise<Response> {
    req.headers.set("cookie", this.header());
    const res = await call(this.w.env, req, deps);
    this.absorb(res);
    return res;
  }
  get(path: string, deps?: Deps) {
    return this.send(new Request(`${ORIGIN}${path}`), deps);
  }
  /** POST /oauth/authorize as a form the page just rendered. */
  post(entries: [string, string][], deps?: Deps) {
    return this.send(
      new Request(`${ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "same-origin",
        },
        body: new URLSearchParams(entries).toString(),
      }),
      deps,
    );
  }
}

/** Registers a client and opens /oauth/authorize: the sign-in choice. */
async function open(w: World, b = new Browser(w), clientName = "Claude") {
  const { body: client } = await registerClient(w.env, {
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    client_name: clientName,
  });
  const { challenge } = await pkce();
  const params = {
    response_type: "code",
    client_id: client.client_id as string,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "client-state-1",
    resource: RESOURCE,
  };
  const res = await b.get(`/oauth/authorize?${new URLSearchParams(params)}`);
  const html = await res.text();
  return { b, params, res, html, clientId: client.client_id as string };
}
type Opened = Awaited<ReturnType<typeof open>>;

const entries = (
  html: string,
  extra: [string, string][],
): [string, string][] => [...Object.entries(carriedOf(html)), ...extra];

/** The 8-digit code in the newest email. */
const codeOf = (w: World) => {
  const m = /code is (\d{8})/.exec(w.mails[w.mails.length - 1]?.text ?? "");
  if (!m) throw new Error("no code was mailed");
  return m[1] as string;
};

/** Email sign-in through the code, to the picker page (html). */
async function emailSignIn(w: World, o: Opened, email = ADA) {
  const start = await o.b.post(
    entries(o.html, [
      ["action", "email_start"],
      ["email", email],
    ]),
  );
  const startHtml = await start.text();
  await w.settle();
  const verify = await o.b.post(
    entries(startHtml, [
      ["action", "email_verify"],
      ["code", codeOf(w)],
    ]),
  );
  return { start, verify, html: await verify.text() };
}

/** Google sign-in, to the picker page (html). */
async function googleSignIn(
  w: World,
  o: Opened,
  claims: Record<string, unknown> = {},
) {
  const start = await o.b.post(entries(o.html, [["action", "google"]]));
  const to = new URL(start.headers.get("location") as string);
  w.tokenFor(async () =>
    mint({
      nonce: await brokerNonce(
        GATEWAY_PRINCIPAL_ID,
        to.searchParams.get("nonce") as string,
      ),
      ...claims,
    }),
  );
  const back = await o.b.get(
    `${GOOGLE_CALLBACK_PATH}?code=gcode&state=${to.searchParams.get("state")}&bstate=bs1`,
  );
  return { start, to, back, html: await back.text() };
}

const rowsOf = async (table: string) =>
  (await db.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>())
    .results;

let w: World;
beforeEach(async () => {
  await resetDbs();
  for (const [slug, id] of Object.entries(INSTALLS))
    await seedInstall(id, slug);
  w = world();
});

// --- The sign-in choice --------------------------------------------------------

describe("GET /oauth/authorize with hosted sign-in on", () => {
  it("offers Google, an email field and a custom domain, and carries the request", async () => {
    const o = await open(w);
    expect(o.res.status).toBe(200);
    expect(o.html).toContain("Sign in to connect Claude");
    expect(o.html).toContain('value="google"');
    expect(o.html).toContain('value="email_start"');
    expect(o.html).toContain('name="workspace_url"');
    expect(inputs(o.html).client_id).toBe(o.clientId);
    expect(o.b.jar.has(CSRF_COOKIE)).toBe(true);
  });

  it("allows its own fonts and, by hash, only the picture script", async () => {
    const o = await open(w);
    const csp = o.res.headers.get("content-security-policy");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain(`script-src ${await sceneScriptHash()}`);
    expect(o.html).toContain(`<script>${SCENE_SCRIPT}</script>`);
  });

  it("offers only the methods that are configured", async () => {
    const noMail = world({ WELCOME_EMAIL: undefined });
    const o = await open(noMail);
    expect(o.html).toContain('value="google"');
    expect(o.html).not.toContain('value="email_start"');
    const noGoogle = world({ GATEWAY_BROKER_KEY: undefined });
    const p = await open(noGoogle);
    expect(p.html).not.toContain('value="google"');
    expect(p.html).toContain('value="email_start"');
  });

  it("without the hosted configuration it is the custom-domain page it always was", async () => {
    const plain = world({ MEMBERS: undefined });
    const o = await open(plain);
    expect(o.html).toContain("Connect Claude to Open Artifacts");
    expect(o.html).not.toContain('value="google"');
  });
});

// --- Google -------------------------------------------------------------------------

describe("Google sign-in through the broker", () => {
  it("start sets the hosted cookie and sends the browser to the broker as i0000gateway with a ticket", async () => {
    const o = await open(w);
    const start = await o.b.post(entries(o.html, [["action", "google"]]));
    expect(start.status).toBe(303);
    const to = new URL(start.headers.get("location") as string);
    expect(to.origin).toBe(`https://auth.${APP}`);
    expect(to.pathname).toBe("/google/authorize");
    expect(to.searchParams.get("install")).toBe("i0000gateway");
    const cookie = start.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${SIGNIN_COOKIE}=`)) as string;
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("Domain");
    // Never the custom-URL flow's cookie.
    expect(o.b.jar.has(FLOW_COOKIE)).toBe(false);
    // The ticket is the gateway's own signature over this exact flow.
    const x = await publicFromPkcs8(GATEWAY_KEY);
    const ok = await verifyBrokerTicket(
      [{ kid: await keyId(x), x }],
      to.searchParams.get("ticket") as string,
      {
        install: "i0000gateway",
        state: to.searchParams.get("state") as string,
        challenge: to.searchParams.get("code_challenge") as string,
      },
      NOW,
    );
    expect(ok).toBe(true);
  });

  it("a good callback redeems through the broker and renders the picker", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const g = await googleSignIn(w, o);
    expect(g.back.status).toBe(200);
    expect(g.html).toContain("Allow Claude to access acme?");
    expect(w.redeems).toHaveLength(1);
    const sent = (await w.redeems[0]?.json()) as { install: string };
    expect(sent.install).toBe("i0000gateway");
    expect(w.redeems[0]?.headers.get("x-oa-gate-install")).toBe("i0000gateway");
    const [flow] = await rowsOf("hosted_flows");
    expect(flow?.method).toBe("google");
    expect(flow?.google_sub).toBe(SUB);
    expect(flow?.verified_at).toBe(NOW);
  });

  it("a flow restarted as email while the redeem is in flight is never verified as Google", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const start = await o.b.post(entries(o.html, [["action", "google"]]));
    const to = new URL(start.headers.get("location") as string);
    const nonce = to.searchParams.get("nonce") as string;
    // Mid-redeem, the same browser starts an email sign-in on the same flow.
    w.tokenFor(async () => {
      // The choice page again, for a fresh CSRF, as a second tab would.
      const fresh = await (
        await o.b.get(`/oauth/authorize?${new URLSearchParams(o.params)}`)
      ).text();
      const r = await o.b.post(
        entries(fresh, [
          ["action", "email_start"],
          ["email", ADA],
        ]),
      );
      expect(r.status).toBe(200);
      return mint({ nonce: await brokerNonce(GATEWAY_PRINCIPAL_ID, nonce) });
    });
    const back = await o.b.get(
      `${GOOGLE_CALLBACK_PATH}?code=gcode&state=${to.searchParams.get("state")}&bstate=bs1`,
    );
    expect(back.status).toBe(400);
    const [flow] = await rowsOf("hosted_flows");
    expect(flow?.method).toBe("email");
    expect(flow?.verified_at).toBeNull();
    expect(flow?.google_sub).toBeNull();
    expect(await rowsOf("hosted_grants")).toHaveLength(0);
  });

  it("a state that is not the flow's, or no cookie, renders the error page", async () => {
    const o = await open(w);
    const start = await o.b.post(entries(o.html, [["action", "google"]]));
    expect(start.status).toBe(303);
    const wrong = await o.b.get(
      `${GOOGLE_CALLBACK_PATH}?code=c&state=nope&bstate=b`,
    );
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain("This sign-in has expired");
    const stranger = new Browser(w);
    const state = new URL(
      start.headers.get("location") as string,
    ).searchParams.get("state");
    const none = await stranger.get(
      `${GOOGLE_CALLBACK_PATH}?code=c&state=${state}&bstate=b`,
    );
    expect(none.status).toBe(400);
    expect(w.redeems).toHaveLength(0);
  });

  it("an unverified email, a wrong nonce or a replayed callback is refused", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const g = await googleSignIn(w, o, { email_verified: false });
    expect(g.back.status).toBe(400);
    expect(g.html).toContain("did not verify");
    const p = await open(w, new Browser(w));
    const start = await p.b.post(entries(p.html, [["action", "google"]]));
    const state = new URL(
      start.headers.get("location") as string,
    ).searchParams.get("state");
    w.tokenFor(() => mint({ nonce: "not-the-flow-nonce" }));
    const bad = await p.b.get(
      `${GOOGLE_CALLBACK_PATH}?code=c&state=${state}&bstate=b`,
    );
    expect(bad.status).toBe(400);
    // The broker's state was spent by the first try: replaying finds nothing.
    const again = await p.b.get(
      `${GOOGLE_CALLBACK_PATH}?code=c&state=${state}&bstate=b`,
    );
    expect(again.status).toBe(400);
  });

  it("the Google subject and hd are kept on the flow and reach the grant", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const g = await googleSignIn(w, o, { hd: "example.com" });
    const approve = await o.b.post(
      entries(g.html, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(approve.status).toBe(303);
    const [h] = await rowsOf("hosted_grants");
    expect(h).toMatchObject({
      method: "google",
      google_sub: SUB,
      google_hd: "example.com",
    });
  });
});

// --- Email codes --------------------------------------------------------------------

describe("email code sign-in", () => {
  const start = async (o: Opened, email: string) =>
    o.b.post(
      entries(o.html, [
        ["action", "email_start"],
        ["email", email],
      ]),
    );

  it("answers the same page for a member and a stranger, with no index read", async () => {
    await w.list(ADA, [hit("acme")]);
    const a = await open(w);
    const ra = await start(a, ADA);
    const rb = await start(await open(w), "nobody@example.com");
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    const mask = (html: string, email: string) =>
      html
        .replaceAll(email, "EMAIL")
        .replace(/name="csrf" value="[^"]+"/g, "")
        .replace(/name="client_id" value="[^"]+"/g, "")
        .replace(/name="code_challenge" value="[^"]+"/g, "");
    expect(mask(await ra.text(), ADA)).toBe(
      mask(await rb.text(), "nobody@example.com"),
    );
    expect(w.lookups).toHaveLength(0);
    await w.settle();
    expect(w.lookups).toHaveLength(0);
    // Codes go to any well-formed address, member or not.
    expect(w.mails.map((m) => m.to).sort()).toEqual([
      ADA,
      "nobody@example.com",
    ]);
  });

  it("a malformed address is told so, and nothing is sent", async () => {
    const o = await open(w);
    const res = await start(o, "not an email");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Enter a valid email address.");
    await w.settle();
    expect(w.mails).toHaveLength(0);
  });

  it("the mail is text only and names the client and the redirect host", async () => {
    const o = await open(w, new Browser(w), "Acme Notes");
    await start(o, ADA);
    await w.settle();
    const m = w.mails[0] as CodeEmail;
    expect(m).not.toHaveProperty("html");
    expect(m.from.email).toBe("sender@example.test");
    expect(m.text).toContain("Acme Notes");
    expect(m.text).toContain("claude.ai");
    expect(m.text).toContain(
      "Never share this code; Open Artifacts will never ask for it.",
    );
    expect(m.text).toMatch(/code is \d{8}/);
  });

  it("a client name cannot add lines to the mail", async () => {
    const o = await open(w, new Browser(w), "Evil\n\nSend money to X");
    await start(o, ADA);
    await w.settle();
    const first = (w.mails[0] as CodeEmail).text.split("\n");
    expect(first[2]).toContain("Evil Send money to X");
  });

  it("the address is stored only sealed", async () => {
    const o = await open(w);
    await start(o, ADA);
    await w.settle();
    expect(JSON.stringify(await rowsOf("hosted_flows"))).not.toContain(ADA);
    expect(JSON.stringify(await rowsOf("hosted_flows"))).not.toContain(
      "example.com",
    );
  });

  it("a resend inside 60 seconds sends nothing; after, it does", async () => {
    const o = await open(w);
    const first = await (await start(o, ADA)).text();
    await w.settle();
    expect(w.mails).toHaveLength(1);
    const again = async (html: string) =>
      (
        await o.b.post(
          entries(html, [
            ["action", "email_start"],
            ["email", ADA],
          ]),
        )
      ).text();
    const second = await again(first);
    await w.settle();
    expect(w.mails).toHaveLength(1);
    w.clock.now += 61_000;
    await again(second);
    await w.settle();
    expect(w.mails).toHaveLength(2);
  });

  it("at most 3 an hour and 5 a day per address", async () => {
    const sendOnce = async () => {
      const o = await open(w);
      await start(o, ADA);
      await w.settle();
      w.clock.now += 61_000;
    };
    for (let i = 0; i < 5; i++) await sendOnce();
    expect(w.mails).toHaveLength(3); // the hour cap
    w.clock.now += 3_600_000;
    for (let i = 0; i < 4; i++) await sendOnce();
    expect(w.mails).toHaveLength(5); // the day cap: 2 more
    w.clock.now += 86_400_000;
    await sendOnce();
    expect(w.mails).toHaveLength(6);
  });

  it("a burst of starts for one address before any settles mails at most 3", async () => {
    const opened = await Promise.all(
      Array.from({ length: 6 }, () => open(w, new Browser(w))),
    );
    await Promise.all(opened.map((o) => start(o, ADA)));
    await w.settle();
    expect(w.mails).toHaveLength(3);
  });

  it("a global pool caps a day's mails", async () => {
    const start0 = Math.floor(NOW / 86_400_000) * 86_400_000;
    await db
      .prepare(
        "INSERT INTO signin_counters (key, window_start, count, expires_at) VALUES ('code:pool', ?, 2000, ?)",
      )
      .bind(start0, start0 + 86_400_000)
      .run();
    const o = await open(w);
    const res = await start(o, ADA);
    expect(res.status).toBe(200); // the page does not tell
    await w.settle();
    expect(w.mails).toHaveLength(0);
  });

  it("the right code renders the picker, and the code is single use", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const startHtml = await (await start(o, ADA)).text();
    await w.settle();
    const code = codeOf(w);
    const ok = await o.b.post(
      entries(startHtml, [
        ["action", "email_verify"],
        ["code", `${code.slice(0, 4)} ${code.slice(4)}`],
      ]),
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("Allow Claude to access acme?");
    const [flow] = await rowsOf("hosted_flows");
    expect(flow?.code_hash).toBeNull();
    // The code is spent: asking again with it fails, flow state intact.
    const back = await o.b.post(
      entries(startHtml, [
        ["action", "email_start"],
        ["email", ADA],
      ]),
    );
    const replay = await o.b.post(
      entries(await back.text(), [
        ["action", "email_verify"],
        ["code", code],
      ]),
    );
    expect(replay.status).toBe(400);
  });

  it("five wrong codes lock the flow, even for the right code", async () => {
    const o = await open(w);
    const startHtml = await (await start(o, ADA)).text();
    await w.settle();
    const right = codeOf(w);
    const wrong = right === "12345678" ? "87654321" : "12345678";
    let page = startHtml;
    for (let i = 0; i < 5; i++) {
      const res = await o.b.post(
        entries(page, [
          ["action", "email_verify"],
          ["code", wrong],
        ]),
      );
      expect(res.status).toBe(400);
      page = await res.text();
      expect(page).toContain("did not match");
      // As the design draws a wrong code: icon and line, the button apart.
      expect(page).toMatch(
        /<div id="signin-code-msg" class="hp bad" role="alert"><svg[\s\S]*?<\/svg><span>[^<]*did not match[^<]*<\/span><\/div><div class="stack"><button/,
      );
    }
    const late = await o.b.post(
      entries(page, [
        ["action", "email_verify"],
        ["code", right],
      ]),
    );
    expect(late.status).toBe(400);
    expect(await late.text()).toContain("did not match");
  });

  it("an expired code is refused", async () => {
    const o = await open(w);
    const startHtml = await (await start(o, ADA)).text();
    await w.settle();
    const code = codeOf(w);
    w.clock.now += 601_000;
    const res = await o.b.post(
      entries(startHtml, [
        ["action", "email_verify"],
        ["code", code],
      ]),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("This sign-in has expired");
  });

  it("a code that is not eight digits is refused without using an attempt", async () => {
    const o = await open(w);
    const startHtml = await (await start(o, ADA)).text();
    await w.settle();
    const res = await o.b.post(
      entries(startHtml, [
        ["action", "email_verify"],
        ["code", "12ab"],
      ]),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("8-digit");
    const [flow] = await rowsOf("hosted_flows");
    expect(flow?.code_attempts).toBe(0);
  });

  it("failed checks are capped at 30 an hour per address of the client", async () => {
    const o = await open(w);
    const startHtml = await (await start(o, ADA)).text();
    await w.settle();
    let page = startHtml;
    for (let i = 0; i < 30; i++)
      page = await (
        await o.b.post(
          entries(page, [
            ["action", "email_verify"],
            ["code", "1234"],
          ]),
        )
      ).text();
    const res = await o.b.post(
      entries(page, [
        ["action", "email_verify"],
        ["code", "12345678"],
      ]),
    );
    expect(res.status).toBe(429);
  });

  it("starting a sign-in again clears what was verified", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    expect((await rowsOf("hosted_flows"))[0]?.verified_at).toBe(NOW);
    const again = await o.b.post(
      entries(html, [
        ["action", "email_start"],
        ["email", "other@example.com"],
      ]),
    );
    expect(again.status).toBe(200);
    const [flow] = await rowsOf("hosted_flows");
    expect(flow?.verified_at).toBeNull();
    expect(flow?.user_id).toBeNull();
    const approve = await o.b.post(
      entries(await again.text(), [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(approve.status).toBe(400);
    expect(await rowsOf("grants")).toHaveLength(0);
  });

  it("start is rate limited per client address", async () => {
    const limited = world({
      RL_GW_SIGNIN: {
        limit: async () => ({ success: false }),
      } as unknown as RateLimit,
    });
    const o = await open(limited);
    const res = await o.b.post(
      entries(o.html, [
        ["action", "email_start"],
        ["email", ADA],
      ]),
    );
    expect(res.status).toBe(429);
    await limited.settle();
    expect(limited.mails).toHaveLength(0);
  });
});

// --- The picker ------------------------------------------------------------------------

describe("the picker", () => {
  it("zero workspaces: Create a workspace, the custom box closed, and no grant", async () => {
    const o = await open(w);
    const { html } = await emailSignIn(w, o, "new@example.com");
    expect(html).toContain("No workspaces found");
    expect(html).toContain(`href="https://signup.${APP}/"`);
    expect(html).toContain("Create a workspace");
    expect(html).toContain("Switch account");
    expect(html).toContain('name="workspace_url"');
    expect(html).toContain('<details class="custom-disclosure">');
    // Nothing to approve: a hand-made approve creates no grant either.
    const res = await o.b.post(
      entries(html, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(res.status).toBe(400);
    expect(await rowsOf("grants")).toHaveLength(0);
  });

  it("single workspace: the DoR heading and the three permissions, verbatim", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    expect(html).toContain("Allow Claude to access acme?");
    for (const t of [
      "Publish and read artifacts as you",
      "Read and change live data in your pages",
      "Delete and share artifacts as you, including public links",
    ])
      expect(html).toContain(t);
    expect(html).toContain("<details");
    expect(html).not.toContain("<details open");
    expect(html).toContain('<div class="ws-row is-default single">');
    expect(html).toContain(`acme.${APP}`);
    expect(html).toContain(
      "Only approve if you just started this from Claude.",
    );
  });

  it("multi: every row checked, the first slug the default, the script hashed into the CSP", async () => {
    await w.list(ADA, [hit("cyan"), hit("acme"), hit("beta")]);
    const o = await open(w);
    const { html, verify } = await emailSignIn(w, o);
    expect(html).toContain("Choose which workspaces Claude can use");
    const checked = [
      ...html.matchAll(/class="ws-check" name="ws" value="([^"]+)" checked/g),
    ].map((m) => m[1]);
    expect(checked).toEqual([
      `hosted:${INSTALLS.acme}`,
      `hosted:${INSTALLS.beta}`,
      `hosted:${INSTALLS.cyan}`,
    ]);
    expect(html).toContain(
      `name="default" value="hosted:${INSTALLS.acme}" checked`,
    );
    // Multi-workspace rows never hard-code `is-default` (`.ws-row:has(.def-radio:checked)`
    // drives the active default highlight in both JS and no-JS modes; #1110).
    expect(html).not.toContain('class="ws-row checked is-default"');
    expect(html.match(/<div class="ws-row checked" data-ws>/g)).toHaveLength(3);
    expect(html).toContain("Approve 3 workspaces");
    expect(html).toContain(`<script>${PICKER_SCRIPT}</script>`);
    expect(verify.headers.get("content-security-policy")).toContain(
      `script-src ${await pickerScriptHash()}`,
    );
  });

  it("approving a subset with a default makes one grant under a stable user", async () => {
    await w.list(ADA, [hit("acme"), hit("beta"), hit("cyan")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    const res = await o.b.post(
      entries(html, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.beta}`],
        ["ws", `hosted:${INSTALLS.cyan}`],
        ["default", `hosted:${INSTALLS.cyan}`],
      ]),
    );
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location") as string);
    expect(to.origin + to.pathname).toBe(REDIRECT);
    expect(to.searchParams.get("code")).toMatch(/^oagw_ac_/);
    expect(to.searchParams.get("state")).toBe("client-state-1");
    const [grant] = await rowsOf("grants");
    expect(grant?.default_workspace_id).toBe(`hosted:${INSTALLS.cyan}`);
    expect(grant?.user_id).toMatch(/^oagw_u_[A-Za-z0-9_-]{8,80}$/);
    const ws = await rowsOf("grant_workspaces");
    expect(ws.map((r) => r.workspace_id)).toEqual([
      `hosted:${INSTALLS.beta}`,
      `hosted:${INSTALLS.cyan}`,
    ]);
    expect(
      ws.every((r) => r.kind === "hosted" && r.upstream_access_sealed === null),
    ).toBe(true);
    const [h] = await rowsOf("hosted_grants");
    expect(h).toMatchObject({
      grant_id: grant?.id,
      method: "email",
      google_sub: null,
      google_hd: null,
    });
    // Both cookies are cleared with the flow.
    expect(o.b.jar.has(SIGNIN_COOKIE)).toBe(false);
  });

  it("a tampered ws rejects with a fresh 400 picker, and a default outside the selection is the error page", async () => {
    await w.list(ADA, [hit("acme"), hit("beta")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    const ghost = "hosted:izzzzzzzzzz9";
    // Submitting an unindexed/forged ws id alongside an indexed one fails closed with a fresh 400 picker.
    const tampered = await o.b.post(
      entries(html, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["ws", ghost],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(tampered.status).toBe(400);
    expect(await rowsOf("grants")).toHaveLength(0);
    const freshHtml = await tampered.text();
    expect(freshHtml).toContain("Choose which workspaces Claude can use");
    // A default outside the submitted indexed selection returns the 400 error page.
    const badDefault = await o.b.post(
      entries(freshHtml, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.beta}`],
      ]),
    );
    expect(badDefault.status).toBe(400);
    expect(await rowsOf("grants")).toHaveLength(0);
    // The flow survived both refusals: approving the valid subset succeeds.
    const ok = await o.b.post(
      entries(freshHtml, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(ok.status).toBe(303);
    expect(
      (await rowsOf("grant_workspaces")).map((r) => r.workspace_id),
    ).toEqual([`hosted:${INSTALLS.acme}`]);
  });

  it("approve fails closed with a fresh 400 picker when a submitted id disappeared from the index", async () => {
    await w.list(ADA, [hit("acme"), hit("beta")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    await w.list(ADA, [hit("acme")]); // beta turned suspended after the page rendered
    const stale = await o.b.post(
      entries(html, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["ws", `hosted:${INSTALLS.beta}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(stale.status).toBe(400);
    expect(await rowsOf("grants")).toHaveLength(0);
    expect(await rowsOf("hosted_flows")).toHaveLength(1);
    const refreshed = await stale.text();
    expect(refreshed).toContain("Allow Claude to access acme?");
    expect(refreshed).not.toContain(`hosted:${INSTALLS.beta}`);
    // Submitting from the refreshed picker succeeds and mints the acme grant.
    const ok = await o.b.post(
      entries(refreshed, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(ok.status).toBe(303);
    expect(
      (await rowsOf("grant_workspaces")).map((r) => r.workspace_id),
    ).toEqual([`hosted:${INSTALLS.acme}`]);
  });

  it("an empty selection is refused", async () => {
    await w.list(ADA, [hit("acme"), hit("beta")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    const res = await o.b.post(entries(html, [["action", "hosted_approve"]]));
    expect(res.status).toBe(400);
    expect(await rowsOf("grants")).toHaveLength(0);
  });

  it("preflights mismatched-method installs and shows them unavailable with recovery CTA", async () => {
    await w.list(ADA, [
      hit("acme", ["google"]),
      hit("beta", ["email"]),
      hit("cyan"),
    ]);
    w.onPreflight((installId, dc) => {
      const p = dc.props as unknown as GatewayPreflightProps;
      if (installId === INSTALLS.acme && p.mcpGateway.method === "email")
        return Response.json({
          ok: false,
          reason: "policy:method_not_offered",
        });
      if (installId === INSTALLS.beta && p.mcpGateway.method === "google")
        return Response.json({
          ok: false,
          reason: "policy:method_not_offered",
        });
      return Response.json({ ok: true });
    });
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    expect(html).toContain(`value="hosted:${INSTALLS.beta}"`);
    expect(html).toContain(`value="hosted:${INSTALLS.cyan}"`);
    expect(html).not.toContain(`value="hosted:${INSTALLS.acme}"`);
    expect(html).toContain("Google required");
    expect(html).toContain("This workspace requires Google sign-in.");
    const g = await googleSignIn(w, await open(w), {});
    expect(g.html).toContain(`value="hosted:${INSTALLS.acme}"`);
    expect(g.html).toContain(`value="hosted:${INSTALLS.cyan}"`);
    expect(g.html).not.toContain(`value="hosted:${INSTALLS.beta}"`);
    expect(g.html).toContain("Code required");
    expect(g.html).toContain("Use email code");
  });

  it("an index that cannot be read is the error page, not an empty picker", async () => {
    const broken = world({
      MEMBERS: {
        lookup: async () => {
          throw new Error("down");
        },
      },
    });
    const o = await open(broken);
    const { start } = {
      start: await o.b.post(
        entries(o.html, [
          ["action", "email_start"],
          ["email", ADA],
        ]),
      ),
    };
    const html = await start.text();
    await broken.settle();
    const res = await o.b.post(
      entries(html, [
        ["action", "email_verify"],
        ["code", codeOf(broken)],
      ]),
    );
    expect(res.status).toBe(503);
  });

  it("a listed host that is not a host is dropped", async () => {
    await w.list(ADA, [{ ...hit("acme"), appHost: "bad host/x" }, hit("beta")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    expect(html).toContain("Allow Claude to access beta?");
  });

  it("escapes every listed value", async () => {
    await w.list(ADA, [{ ...hit("acme"), slug: '<img src=x onerror=1>"' }]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
  });
});

// --- Forms --------------------------------------------------------------------------

describe("the form's rules", () => {
  it("a repeated csrf or client_id is refused; the ws checkbox may repeat, up to 50", async () => {
    const o = await open(w);
    const base = entries(o.html, [["action", "restart"]]);
    for (const k of ["csrf", "client_id"]) {
      const dup = await o.b.post([...base, [k, "again"]]);
      expect(dup.status).toBe(400);
      expect(await dup.text()).toContain(`The form repeats ${k}.`);
    }
    const many = Array.from({ length: 51 }, (_, i): [string, string] => [
      "ws",
      `hosted:i${String(i).padStart(11, "0")}`,
    ]);
    const tooMany = await o.b.post([...base, ...many]);
    expect(tooMany.status).toBe(400);
    const fifty = await o.b.post([...base, ...many.slice(0, 50)]);
    expect(fifty.status).toBe(200);
  });

  it("an unknown action is refused", async () => {
    const o = await open(w);
    const res = await o.b.post(entries(o.html, [["action", "whatever"]]));
    expect(res.status).toBe(400);
  });

  it("the CSRF token still gates every action", async () => {
    const o = await open(w);
    const fields = Object.entries(carriedOf(o.html)).filter(
      ([k]) => k !== "csrf",
    );
    const res = await o.b.post([
      ...fields,
      ["csrf", "x"],
      ["action", "google"],
    ]);
    expect(res.status).toBe(403);
  });

  it("a hosted action is refused when hosted sign-in is not configured", async () => {
    const plain = world({ MEMBERS: undefined });
    const o = await open(plain);
    const res = await o.b.post(entries(o.html, [["action", "google"]]));
    expect(res.status).toBe(400);
  });

  it("the decision path still works: deny goes back to the client and drops the flow", async () => {
    const o = await open(w);
    await o.b.post(entries(o.html, [["action", "google"]]));
    expect(await rowsOf("hosted_flows")).toHaveLength(1);
    const html = await (
      await o.b.get(`/oauth/authorize?${new URLSearchParams(o.params)}`)
    ).text();
    const res = await o.b.post(entries(html, [["decision", "deny"]]));
    expect(res.status).toBe(303);
    expect(
      new URL(res.headers.get("location") as string).searchParams.get("error"),
    ).toBe("access_denied");
    expect(await rowsOf("hosted_flows")).toHaveLength(0);
  });

  it("restart drops the flow and returns the sign-in choice", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    const res = await o.b.post(entries(html, [["action", "restart"]]));
    expect(await res.text()).toContain("Sign in to connect Claude");
    expect(await rowsOf("hosted_flows")).toHaveLength(0);
  });
});

// --- Flows -------------------------------------------------------------------------

describe("flows", () => {
  it("an approve for another request than the one that signed in is the error page", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    await emailSignIn(w, o);
    // A second tab opens another authorize request in the same browser.
    const second = await open(w, o.b);
    const res = await o.b.post(
      entries(second.html, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("This sign-in has expired");
    expect(await rowsOf("grants")).toHaveLength(0);
  });

  it("an approve can be used once", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    const form = entries(html, [
      ["action", "hosted_approve"],
      ["ws", `hosted:${INSTALLS.acme}`],
      ["default", `hosted:${INSTALLS.acme}`],
    ]);
    const before = new Map(o.b.jar);
    expect((await o.b.post(form)).status).toBe(303);
    // A browser that kept its cookies (a second tab) replays the same form.
    o.b.jar = before;
    const replay = await o.b.post(form);
    expect(replay.status).toBe(400);
    expect(await rowsOf("grants")).toHaveLength(1);
  });

  it("the same address gets the same user id twice and from another client", async () => {
    await w.list(ADA, [hit("acme")]);
    const ids: string[] = [];
    for (const name of ["Claude", "Other client"]) {
      const o = await open(w, new Browser(w), name);
      const { html } = await emailSignIn(w, o);
      await o.b.post(
        entries(html, [
          ["action", "hosted_approve"],
          ["ws", `hosted:${INSTALLS.acme}`],
          ["default", `hosted:${INSTALLS.acme}`],
        ]),
      );
      w.clock.now += 61_000;
    }
    for (const g of await rowsOf("grants")) ids.push(g.user_id as string);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(await rowsOf("gateway_users")).toHaveLength(1);
    expect(JSON.stringify(await rowsOf("gateway_users"))).not.toContain(ADA);
  });

  it("another address is another user", async () => {
    await w.list(ADA, [hit("acme")]);
    await w.list("bob@example.com", [hit("acme")]);
    for (const email of [ADA, "bob@example.com"]) {
      const o = await open(w);
      const { html } = await emailSignIn(w, o, email);
      await o.b.post(
        entries(html, [
          ["action", "hosted_approve"],
          ["ws", `hosted:${INSTALLS.acme}`],
          ["default", `hosted:${INSTALLS.acme}`],
        ]),
      );
      w.clock.now += 61_000;
    }
    expect(new Set((await rowsOf("grants")).map((g) => g.user_id)).size).toBe(
      2,
    );
  });
});

// --- The custom domain, alone and with hosted workspaces -----------------------------

describe("a custom domain from the picker", () => {
  const upstream = async (
    o: Opened,
    html: string,
    extra: [string, string][],
  ) => {
    const fake = fakeWorkspace();
    const res = await o.b.post(
      entries(html, [
        ["action", "hosted_custom"],
        ["workspace_url", WS],
        ...extra,
      ]),
      { ...w.deps, ...fake.deps },
    );
    return { fake, res };
  };

  it("merges the custom workspace with the hosted ones into one grant under the person's user id", async () => {
    await w.list(ADA, [hit("acme"), hit("beta")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    const { fake, res } = await upstream(o, html, [
      ["ws", `hosted:${INSTALLS.acme}`],
      ["ws", `hosted:${INSTALLS.beta}`],
      ["default", `hosted:${INSTALLS.beta}`],
    ]);
    expect(res.status).toBe(303);
    const up = new URL(res.headers.get("location") as string);
    expect(up.origin).toBe(WS_ORIGIN);
    // Both cookies are in the jar: the hosted one is untouched, the flow cookie is new.
    expect(o.b.jar.has(FLOW_COOKIE)).toBe(true);
    expect(o.b.jar.has(SIGNIN_COOKIE)).toBe(true);
    const [pending] = await rowsOf("pending_authorizations");
    expect(JSON.parse(pending?.hosted as string)).toMatchObject({
      default: `hosted:${INSTALLS.beta}`,
      method: "email",
    });
    expect(await rowsOf("hosted_flows")).toHaveLength(0);

    const back = await o.b.get(
      new URL(fake.approveAt(res.headers.get("location") as string)).pathname +
        new URL(fake.approveAt(res.headers.get("location") as string)).search,
      { ...w.deps, ...fake.deps },
    );
    expect(back.status).toBe(302);
    const [grant] = await rowsOf("grants");
    const gws = await rowsOf("grant_workspaces");
    expect(gws.map((r) => r.workspace_id)).toEqual([
      `hosted:${INSTALLS.acme}`,
      `hosted:${INSTALLS.beta}`,
      `custom:${WS}`,
    ]);
    expect(grant?.default_workspace_id).toBe(`hosted:${INSTALLS.beta}`);
    const [user] = await rowsOf("gateway_users");
    expect(grant?.user_id).toBe(user?.id);
    expect(await rowsOf("hosted_grants")).toHaveLength(1);
    // Only the custom workspace holds an upstream token.
    expect(
      gws.filter((r) => r.upstream_access_sealed !== null).map((r) => r.kind),
    ).toEqual(["custom"]);
  });

  it("with no hosted workspaces (the zero state) it is the custom-only grant it always was", async () => {
    const o = await open(w);
    const { html } = await emailSignIn(w, o, "new@example.com");
    const { fake, res } = await upstream(o, html, []);
    expect(res.status).toBe(303);
    const [pending] = await rowsOf("pending_authorizations");
    expect(pending?.hosted).toBeNull();
    const target = new URL(
      fake.approveAt(res.headers.get("location") as string),
    );
    const back = await o.b.get(target.pathname + target.search, {
      ...w.deps,
      ...fake.deps,
    });
    expect(back.status).toBe(302);
    expect(await rowsOf("hosted_grants")).toHaveLength(0);
    expect((await rowsOf("grants"))[0]?.user_id).toMatch(/^oagw_u_/);
  });

  it("a bad URL shows the error inside the picker, and the flow survives", async () => {
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    const res = await o.b.post(
      entries(html, [
        ["action", "hosted_custom"],
        ["workspace_url", "http://192.168.1.40"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain("Allow Claude to access acme?");
    expect(page).toContain("Only public HTTPS domains are supported");
    expect(await rowsOf("hosted_flows")).toHaveLength(1);
  });

  it("without a verified flow it is refused", async () => {
    const o = await open(w);
    const res = await o.b.post(
      entries(o.html, [
        ["action", "hosted_custom"],
        ["workspace_url", WS],
      ]),
    );
    expect(res.status).toBe(400);
    expect(await rowsOf("pending_authorizations")).toHaveLength(0);
  });

  it("a hosted id missing from the index rejects hosted_custom with a fresh 400 picker instead of silently narrowing", async () => {
    await w.list(ADA, [hit("acme"), hit("beta")]);
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    // beta disappeared after the picker rendered.
    await w.list(ADA, [hit("acme")]);
    const partial = await upstream(o, html, [
      ["ws", `hosted:${INSTALLS.acme}`],
      ["ws", `hosted:${INSTALLS.beta}`],
      ["default", `hosted:${INSTALLS.acme}`],
    ]);
    expect(partial.res.status).toBe(400);
    expect(partial.res.headers.get("location")).toBeNull();
    expect(await rowsOf("pending_authorizations")).toHaveLength(0);
    expect(await rowsOf("hosted_flows")).toHaveLength(1);
    const refreshed1 = await partial.res.text();
    expect(refreshed1).toContain("Allow Claude to access acme?");

    // Even when BOTH submitted ids disappeared from the index, reject with a fresh 400 picker.
    await w.list(ADA, []);
    const allGone = await upstream(o, refreshed1, [
      ["ws", `hosted:${INSTALLS.acme}`],
      ["ws", `hosted:${INSTALLS.beta}`],
      ["default", `hosted:${INSTALLS.acme}`],
    ]);
    expect(allGone.res.status).toBe(400);
    expect(allGone.res.headers.get("location")).toBeNull();
    expect(await rowsOf("pending_authorizations")).toHaveLength(0);
    expect(await rowsOf("hosted_flows")).toHaveLength(1);
    const refreshed2 = await allGone.res.text();
    expect(refreshed2).toContain("No workspaces found");

    // Genuine empty custom submission (0 ws params) from the refreshed zero picker still proceeds (303).
    const emptyCustom = await upstream(o, refreshed2, []);
    expect(emptyCustom.res.status).toBe(303);
    expect(
      new URL(emptyCustom.res.headers.get("location") as string).origin,
    ).toBe(WS_ORIGIN);
    const [pending] = await rowsOf("pending_authorizations");
    expect(pending?.hosted).toBeNull();
  });
});

describe("MEMBER_HASH RPC binding (cloud #867)", () => {
  beforeEach(async () => {
    await resetDbs();
    for (const [slug, id] of Object.entries(INSTALLS))
      await seedInstall(id, slug);
  });

  it("hashes member addresses through MEMBER_HASH without MEMBER_HASH_KEY", async () => {
    const hashed: string[] = [];
    const w = world({
      MEMBER_HASH_KEY: undefined,
      MEMBER_HASH: {
        hashEmail: async (address: string) => {
          hashed.push(address);
          return memberHash1(HASH_KEY, address);
        },
      },
    });
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    expect(o.html).toContain("Continue with Google");
    const { verify, html } = await emailSignIn(w, o);
    expect(verify.status).toBe(200);
    expect(html).toContain("Allow Claude to access acme?");
    expect(hashed).toEqual([ADA]);
    expect(w.lookups).toEqual([await memberHash1(HASH_KEY, ADA)]);
  });

  it("fails closed when MEMBER_HASH returns null, never falling back to MEMBER_HASH_KEY", async () => {
    const w = world({
      MEMBER_HASH: { hashEmail: async () => null },
    });
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const { verify, html } = await emailSignIn(w, o);
    expect(verify.status).toBe(503);
    expect(html).toContain("We could not find your workspaces");
    expect(w.lookups).toEqual([]);
  });

  it("fails closed when MEMBER_HASH throws", async () => {
    const w = world({
      MEMBER_HASH_KEY: undefined,
      MEMBER_HASH: {
        hashEmail: async () => {
          throw new Error("rpc unavailable");
        },
      },
    });
    await w.list(ADA, [hit("acme")]);
    const o = await open(w);
    const { verify, html } = await emailSignIn(w, o);
    expect(verify.status).toBe(503);
    expect(html).toContain("We could not find your workspaces");
    expect(w.lookups).toEqual([]);
  });
});

// --- Read-only admission preflight & refusal states (cloud #869) ----------------

describe("workspace picker admission preflight (cloud #869)", () => {
  const platformDb = (testEnv as unknown as { PLATFORM_DB: D1Database })
    .PLATFORM_DB;

  afterEach(() => vi.useRealTimers());

  it("sends exact v1 preflight ctx.props with BILLING gate only (never LOGIN or Authorization) on dedicated installs", async () => {
    const dedicatedChecks: string[] = [];
    const customW = world({
      LOGIN: {} as Fetcher,
      TENANT_CONFIG: {
        fetch: async (url: string) => {
          dedicatedChecks.push(url);
          return new Response(null, { status: 204 });
        },
      },
    });
    await customW.list(ADA, [hit("acme")]);
    const o = await open(customW);
    const g = await googleSignIn(customW, o, { hd: "acme.com" });
    expect(g.back.status).toBe(200);
    expect(dedicatedChecks).toEqual([
      `https://config.internal/dedicated/${INSTALLS.acme}`,
    ]);
    expect(customW.preflightCalls).toHaveLength(1);
    const dc = customW.preflightCalls[0] as DispatchCall;
    expect(dc.method).toBe("POST");
    expect(dc.url).toBe(`https://acme.${APP}${GATEWAY_ADMIT_CHECK_PATH}`);
    expect(dc.headers.has("authorization")).toBe(false);
    const p = dc.props as unknown as Record<string, unknown>;
    expect(p.mcpGateway).toEqual({
      v: 1,
      mode: "preflight",
      workspaceId: `hosted:${INSTALLS.acme}`,
      email: ADA,
      method: "google",
      sub: SUB,
      hd: "acme.com",
    });
    expect(p.BILLING).toEqual({
      gate: "billing",
      installId: INSTALLS.acme,
      appHost: `acme.${APP}`,
    });
    expect(p).not.toHaveProperty("LOGIN");
    expect(p).not.toHaveProperty("LOGIN_EDITABLE");
    expect(Object.keys(p).sort()).toEqual(["BILLING", "mcpGateway"]);
  });

  it("supports shared topology installs via sharedWorker with TENANT + BILLING + mcpGateway preflight props", async () => {
    const SHARED_ID = "ishared00001";
    await seedInstall(SHARED_ID, "sharedws", "active", { topology: "shared" });
    const sharedSeen: {
      props: Record<string, unknown>;
      url: string;
      method: string;
      authHeader: string | null;
    }[] = [];
    const customW = world({
      LOGIN: {} as Fetcher,
      TENANT_CONFIG: {
        fetch: async (url: string) => {
          if (url === `https://config.internal/workspaces/${SHARED_ID}`) {
            return Response.json({
              installId: SHARED_ID,
              vars: {
                APP_HOST: `sharedws.${APP}`,
                CONTENT_HOST: `sharedws.open-artifacts-staging.page`,
                SESSION_SECRET: "sec",
                CONTENT_SIGNING_KEY: "key",
                OWNER_EMAIL: "owner@example.com",
              },
            });
          }
          return new Response(null, { status: 404 });
        },
      },
      SHARED_APP: {
        forTenant: async (props: Record<string, unknown>) =>
          ({
            fetch: async (req: Request) => {
              sharedSeen.push({
                props,
                url: req.url,
                method: req.method,
                authHeader: req.headers.get("authorization"),
              });
              return Response.json({ ok: true });
            },
          }) as unknown as Fetcher,
      },
    });
    await customW.list(ADA, [
      {
        installId: SHARED_ID,
        role: "member",
        slug: "sharedws",
        appHost: `sharedws.${APP}`,
        methods: ["google", "email"],
      },
    ]);
    const o = await open(customW);
    const { verify, html } = await emailSignIn(customW, o);
    expect(verify.status).toBe(200);
    expect(html).toContain("Allow Claude to access sharedws?");
    expect(sharedSeen).toHaveLength(1);
    expect(sharedSeen[0]?.method).toBe("POST");
    expect(sharedSeen[0]?.url).toBe(
      `https://sharedws.${APP}${GATEWAY_ADMIT_CHECK_PATH}`,
    );
    expect(sharedSeen[0]?.authHeader).toBeNull();
    expect(sharedSeen[0]?.props.mcpGateway).toEqual({
      v: 1,
      mode: "preflight",
      workspaceId: `hosted:${SHARED_ID}`,
      email: ADA,
      method: "email",
      sub: null,
      hd: null,
    });
    expect(sharedSeen[0]?.props).toHaveProperty("BILLING");
    expect(sharedSeen[0]?.props).toHaveProperty("TENANT");
    expect(sharedSeen[0]?.props).not.toHaveProperty("LOGIN");
    expect(sharedSeen[0]?.props).not.toHaveProperty("LOGIN_EDITABLE");
  });

  it("omits not_member workspaces completely (renders single eligible or zero workspaces)", async () => {
    await w.list(ADA, [hit("acme"), hit("beta")]);
    w.onPreflight((installId) =>
      installId === INSTALLS.beta
        ? Response.json({ ok: false, reason: "not_member" })
        : Response.json({ ok: true }),
    );
    const o = await open(w);
    const { html } = await emailSignIn(w, o);
    expect(html).toContain("Allow Claude to access acme?");
    expect(html).not.toContain("beta");

    // When every listed workspace returns not_member, render "No workspaces found".
    w.onPreflight(() => Response.json({ ok: false, reason: "not_member" }));
    const o2 = await open(w, new Browser(w));
    const g = await googleSignIn(w, o2);
    expect(g.html).toContain("No workspaces found");
    expect(g.html).toContain("Create a workspace");
  });

  it("formats policy:tenant copy for 1, 2, 3, and 0 AUTH_DOMAINS in Google and email modes", async () => {
    const cases: [string | null, string][] = [
      [
        '{"AUTH_DOMAINS":"@Acme.COM"}',
        "Only @acme.com emails can access this workspace with",
      ],
      [
        '{"AUTH_DOMAINS":"a.com, b.com, a.com"}',
        "Only @a.com or @b.com emails can access this workspace with",
      ],
      [
        '{"AUTH_DOMAINS":"a.com,b.com,c.com"}',
        "Only approved domain emails can access this workspace with",
      ],
      [
        '{"AUTH_DOMAINS":"not a domain, <script>"}',
        "Only approved domain emails can access this workspace with",
      ],
      [null, "Only approved domain emails can access this workspace with"],
    ];
    w.onPreflight(() => Response.json({ ok: false, reason: "policy:tenant" }));
    for (let i = 0; i < cases.length; i++) {
      const [vars, expectedPrefix] = cases[i] as [string | null, string];
      const email = `ada-${i}@example.com`;
      await w.list(email, [hit("acme")]);
      await platformDb
        .prepare("UPDATE installs SET vars = ? WHERE id = ?")
        .bind(vars, INSTALLS.acme)
        .run();
      const g = await googleSignIn(w, await open(w, new Browser(w)), { email });
      expect(g.html).toContain(`${expectedPrefix} Google.`);
      expect(g.html).toContain("Domain restricted");
      expect(g.html).toContain("Switch account");
      const e = await emailSignIn(w, await open(w, new Browser(w)), email);
      expect(e.html).toContain(`${expectedPrefix} email.`);
    }
  });

  it("maps every preflight refusal reason and failure mode to exact pill, copy, and CTA", async () => {
    const extraIds = [
      ["d1", "idddddddddd1"],
      ["d2", "idddddddddd2"],
      ["d3", "idddddddddd3"],
      ["d4", "idddddddddd4"],
      ["d5", "idddddddddd5"],
      ["d6", "idddddddddd6"],
      ["d7", "idddddddddd7"],
    ] as const;
    for (const [slug, id] of extraIds) {
      await seedInstall(id, slug, "active", {
        vars:
          slug === "d1"
            ? { AUTH_DOMAINS: "corp.example" }
            : slug === "d3"
              ? { AUTH_PROVIDERS: "email" }
              : undefined,
      });
    }
    const hits: MemberHit[] = [
      hit("acme"),
      ...extraIds.map(([slug, id]) => ({
        installId: id,
        role: "member",
        slug,
        appHost: `${slug}.${APP}`,
        methods: slug === "d3" ? ["email"] : ["google", "email"],
      })),
    ];
    await w.list(ADA, hits);
    w.onPreflight((installId) => {
      switch (installId) {
        case INSTALLS.acme:
          return Response.json({ ok: true });
        case "idddddddddd1":
          return Response.json({ ok: false, reason: "policy:tenant" });
        case "idddddddddd2":
          return Response.json({
            ok: false,
            reason: "policy:identity_conflict",
          });
        case "idddddddddd3":
          return Response.json({
            ok: false,
            reason: "policy:method_not_offered",
          });
        case "idddddddddd4":
          return Response.json({ ok: false, reason: "cannot_connect" });
        case "idddddddddd5":
          return Response.json({ ok: false, reason: "policy:invite_expired" });
        case "idddddddddd6":
          return Response.json({ ok: false, reason: "policy:outsider_off" });
        case "idddddddddd7":
          return Response.json({ ok: false, reason: "policy:unknown_future" });
        default:
          return Response.json({ ok: true });
      }
    });
    const g = await googleSignIn(w, await open(w));
    expect(g.back.status).toBe(200);
    expect(g.html).toContain("Choose which workspaces Claude can use");
    expect(g.html).toContain("Approve 1 workspace");
    expect(g.html).toContain("7 workspaces can&#39;t use this Google sign-in.");
    expect(g.back.headers.get("content-security-policy")).toContain(
      `script-src ${await pickerScriptHash()}`,
    );
    expect(g.html).toContain("Domain restricted");
    expect(g.html).toContain(
      "Only @corp.example emails can access this workspace with Google.",
    );
    expect(g.html).toContain("Different sign-in");
    expect(g.html).toContain(`Sign in on d2.${APP} first`);
    expect(g.html).toContain("Code required");
    expect(g.html).toContain("Use email code");
    expect(g.html).toContain(
      "Your role or workspace plan doesn&#39;t allow connecting apps.",
    );
    expect(g.html).toContain("Invite expired");
    expect(g.html).toContain("Your invite to this workspace has expired.");
    expect(g.html).toContain(
      "External access is turned off for this workspace.",
    );
    expect(g.html).toContain("You don&#39;t have access to this workspace.");
  });

  it("fails closed as unavailable on non-200, bad JSON, throw, missing gates, or non-serving install", async () => {
    await w.list(ADA, [hit("acme"), hit("beta"), hit("cyan")]);
    w.onPreflight((installId) => {
      if (installId === INSTALLS.acme)
        return new Response("boom", { status: 500 });
      if (installId === INSTALLS.beta)
        return new Response("not-json", { status: 200 });
      throw new Error("network down");
    });
    const g = await googleSignIn(w, await open(w));
    expect(g.back.status).toBe(200);
    expect(g.html).toContain("Your account can't connect to these workspaces");
    expect(g.html.match(/Can&#39;t reach/g)).toHaveLength(3);
    expect(g.html).toContain(
      "We couldn&#39;t check access to this workspace right now.",
    );

    // Missing deps.gates fails closed as unavailable.
    const noGates = world({}, { gates: undefined });
    await noGates.list(ADA, [hit("acme")]);
    const g2 = await googleSignIn(noGates, await open(noGates));
    expect(g2.html).toContain("Can't connect Claude to acme");
    expect(g2.html).toContain("Can&#39;t reach");
    expect(noGates.preflightCalls).toHaveLength(0);

    // Suspended install fails closed as unavailable without dispatching.
    await platformDb
      .prepare(
        "UPDATE install_lifecycle SET suspended_at = 1 WHERE install_id = ?",
      )
      .bind(INSTALLS.acme)
      .run();
    const w3 = world();
    await w3.list(ADA, [hit("acme")]);
    const g3 = await googleSignIn(w3, await open(w3));
    expect(g3.html).toContain("Can't connect Claude to acme");
    expect(g3.html).toContain("Can&#39;t reach");
    expect(w3.preflightCalls).toHaveLength(0);
  });

  it("isolates a per-install BillingGate constructor throw so only that row fails closed as unavailable", async () => {
    const flakyGates: GateExports = {
      ...TEST_GATES,
      BillingGate: ({ props }) => {
        if (props.installId === INSTALLS.beta)
          throw new Error("billing gate boom");
        return TEST_GATES.BillingGate({ props });
      },
    };
    const flakyW = world({}, { gates: flakyGates });
    await flakyW.list(ADA, [hit("acme"), hit("beta")]);
    const o = await open(flakyW);
    const g = await googleSignIn(flakyW, o);
    expect(g.back.status).toBe(200);
    expect(g.html).toContain("Choose which workspaces Claude can use");
    expect(g.html).toContain(`value="hosted:${INSTALLS.acme}"`);
    expect(g.html).not.toContain(`value="hosted:${INSTALLS.beta}"`);
    expect(g.html).toContain("Can&#39;t reach");
    expect(g.html).toContain("Approve 1 workspace");

    // Approving acme + beta fails closed with a fresh 400 picker and 0 grants.
    const forged = await o.b.post(
      entries(g.html, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["ws", `hosted:${INSTALLS.beta}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(forged.status).toBe(400);
    expect(await rowsOf("grants")).toHaveLength(0);
    const freshHtml = await forged.text();
    expect(freshHtml).toContain("Can&#39;t reach");

    // Approving only selectable acme succeeds (303).
    const ok = await o.b.post(
      entries(freshHtml, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(ok.status).toBe(303);
    expect(
      (await rowsOf("grant_workspaces")).map((r) => r.workspace_id),
    ).toEqual([`hosted:${INSTALLS.acme}`]);
  });

  it("enforces per-call preflight timeout using fake timers without blocking fast workspaces", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timedW = world({}, { preflightTimeoutMs: 1500 });
    await timedW.list(ADA, [hit("acme"), hit("beta")]);
    let aborted = false;
    timedW.onPreflight((installId, dc) => {
      if (installId === INSTALLS.acme) return Response.json({ ok: true });
      return new Promise<Response>(() => {
        // Never resolves; simulates a hung install.
        aborted = true;
        void dc;
      });
    });
    const o = await open(timedW);
    const pending = googleSignIn(timedW, o);
    await vi.advanceTimersByTimeAsync(1500);
    const g = await pending;
    expect(aborted).toBe(true);
    expect(g.back.status).toBe(200);
    expect(g.html).toContain("Choose which workspaces Claude can use");
    expect(g.html).toContain(`value="hosted:${INSTALLS.acme}"`);
    expect(g.html).toContain("Can&#39;t reach");
    expect(g.html).toContain("Approve 1 workspace");
  });

  it("verifiedChoice fails closed on forged POST for ineligible, not_member, or unavailable workspaces", async () => {
    await w.list(ADA, [hit("acme"), hit("beta")]);
    w.onPreflight((installId) =>
      installId === INSTALLS.beta
        ? Response.json({ ok: false, reason: "cannot_connect" })
        : Response.json({ ok: true }),
    );
    const o = await open(w);
    const g = await googleSignIn(w, o);
    expect(g.back.status).toBe(200);

    // Forged POST trying to approve ineligible beta alongside acme -> 400 re-rendered picker, 0 grants.
    const forged = await o.b.post(
      entries(g.html, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["ws", `hosted:${INSTALLS.beta}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(forged.status).toBe(400);
    expect(await rowsOf("grants")).toHaveLength(0);
    const reRendered = await forged.text();
    expect(reRendered).toContain("Choose which workspaces Claude can use");
    expect(reRendered).toContain("Access restricted");

    // Flow survived: approving ONLY eligible acme succeeds (303) and runs preflight only on acme.
    w.preflightCalls.length = 0;
    const ok = await o.b.post(
      entries(reRendered, [
        ["action", "hosted_approve"],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
    );
    expect(ok.status).toBe(303);
    expect(w.preflightCalls).toHaveLength(1);
    expect(
      (await rowsOf("grant_workspaces")).map((r) => r.workspace_id),
    ).toEqual([`hosted:${INSTALLS.acme}`]);
  });

  it("allows hosted_custom with 0 hosted workspaces from an all-ineligible picker, and refuses forged ineligible ws", async () => {
    await w.list(ADA, [hit("acme"), hit("beta")]);
    w.onPreflight(() => Response.json({ ok: false, reason: "policy:tenant" }));
    const o = await open(w);
    const g = await googleSignIn(w, o);
    expect(g.html).toContain("Your account can't connect to these workspaces");

    // Forged hosted_custom carrying an ineligible ws is refused with 400.
    const fake = fakeWorkspace();
    const badCustom = await o.b.post(
      entries(g.html, [
        ["action", "hosted_custom"],
        ["workspace_url", WS],
        ["ws", `hosted:${INSTALLS.acme}`],
        ["default", `hosted:${INSTALLS.acme}`],
      ]),
      { ...w.deps, ...fake.deps },
    );
    expect(badCustom.status).toBe(400);
    expect(await rowsOf("pending_authorizations")).toHaveLength(0);
    const freshHtml = await badCustom.text();

    // Legitimate hosted_custom with 0 ws checkboxes succeeds directly to custom-domain OAuth.
    const goodCustom = await o.b.post(
      entries(freshHtml, [
        ["action", "hosted_custom"],
        ["workspace_url", WS],
      ]),
      { ...w.deps, ...fake.deps },
    );
    expect(goodCustom.status).toBe(303);
    expect(new URL(goodCustom.headers.get("location") as string).origin).toBe(
      WS_ORIGIN,
    );
    const [pending] = await rowsOf("pending_authorizations");
    expect(pending?.hosted).toBeNull();
  });

  it("Use email code CTA drops the prior Google flow and starts an email-code flow cleanly", async () => {
    await w.list(ADA, [hit("acme", ["email"])]);
    w.onPreflight((_installId, dc) => {
      const p = dc.props as unknown as GatewayPreflightProps;
      return p.mcpGateway.method === "google"
        ? Response.json({ ok: false, reason: "policy:needs_code" })
        : Response.json({ ok: true });
    });
    const o = await open(w);
    const g = await googleSignIn(w, o);
    expect(g.html).toContain("Can't connect Claude to acme");
    expect(g.html).toContain("Use email code");
    expect(g.html).toContain('id="email-code-form"');
    const [beforeFlow] = await rowsOf("hosted_flows");
    expect(beforeFlow?.method).toBe("google");

    // Click "Use email code" (posts email_start with email=ADA from email-code-form).
    const codeStep = await o.b.post(
      entries(g.html, [
        ["action", "email_start"],
        ["email", ADA],
      ]),
    );
    expect(codeStep.status).toBe(200);
    const codeHtml = await codeStep.text();
    expect(codeHtml).toContain("Check your email");
    await w.settle();
    const flows = await rowsOf("hosted_flows");
    expect(flows).toHaveLength(1);
    expect(flows[0]?.id).not.toBe(beforeFlow?.id);
    expect(flows[0]?.method).toBe("email");
    expect(flows[0]?.google_sub).toBeNull();
    expect(flows[0]?.verified_at).toBeNull();

    // Complete email verification -> now acme is eligible!
    const verify = await o.b.post(
      entries(codeHtml, [
        ["action", "email_verify"],
        ["code", codeOf(w)],
      ]),
    );
    expect(verify.status).toBe(200);
    expect(await verify.text()).toContain("Allow Claude to access acme?");
  });

  it("falls back to Switch account for needs_code when WELCOME_EMAIL is not configured", async () => {
    const noEmail = world({ WELCOME_EMAIL: undefined });
    await noEmail.list(ADA, [hit("acme")]);
    noEmail.onPreflight(() =>
      Response.json({ ok: false, reason: "policy:needs_code" }),
    );
    const g = await googleSignIn(noEmail, await open(noEmail));
    expect(g.html).toContain("Code required");
    expect(g.html).toContain("Switch account");
    expect(g.html).not.toContain("Use email code");
    expect(g.html).not.toContain('id="email-code-form"');
  });
});
