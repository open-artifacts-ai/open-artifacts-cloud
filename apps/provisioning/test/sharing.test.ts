import { keyId, publicFromPkcs8 } from "@oa/auth-core";
import {
  NOTES_PATH,
  type OnBehalfOf,
  REQUESTS_PATH,
  type ShareNote,
  sharingNonce,
  signSharing,
} from "@oa/auth-core/sharing";
import { clearRegistryCache } from "@oa/broker-core";
import { memberHash1, memberStoreHash } from "@oa/provision/member-hash";
import { beforeEach, describe, expect, it } from "vitest";
import { passSharingGate } from "../../dispatch/src/sharing-gate.js";
import { sha256Hex } from "../src/auth/crypto.js";
import { csrfToken } from "../src/auth/csrf.js";
import {
  createSignupSession,
  SIGNUP_COOKIE,
} from "../src/auth/signup-session.js";
import { authorizeSharing, sweepSharing } from "../src/routes/sharing.js";
import { registerOwner, sharingHome } from "../src/routes/sharing-home.js";
import { db, fakeEnv, insert, pkcs8, resetDb, seedInstall } from "./fakes.js";

const ORIGIN = "https://sharing.oa.internal";
const zone = "open-artifacts-staging.app";
const A = "alice@example.net",
  B = "bob@example.net",
  OTHER = "other@example.net";
const t = Math.floor(Date.now() / 1000);
const k = "t".repeat(32);
const hash = async (email: string) =>
  memberStoreHash(k, await memberHash1(k, email));
const GRANT = "3R8W9tZx4jYq2KmN";
const ARTIFACT = "Zm2yFg3kMAVXtAHz";
const BASE = {
  v: 1,
  grant: GRANT,
  artifact: ARTIFACT,
  iat: t,
  rev: 1,
} as const;

async function person(slug: string, email: string, n: number) {
  const { id } = await seedInstall({
    slug,
    source: "self-serve",
    ownerEmail: email,
    ownerSub: email,
  });
  const key = pkcs8(n),
    x = await publicFromPkcs8(key),
    kid = await keyId(x);
  const host = `${slug}.${zone}`;
  await db
    .prepare("UPDATE installs SET app_host=?, broker_kid=? WHERE id=?")
    .bind(host, kid, id)
    .run();
  await insert("member_index", {
    store_hash: await hash(email),
    install_id: id,
    role: "owner",
    status: "active",
    updated_at: t * 1000,
  });
  return { id, email, key, kid, x, origin: `https://${host}` };
}
type Person = Awaited<ReturnType<typeof person>>;
let a: Person, b: Person, c: Person;
let enabled = true;
const mail = (actor: Person) => ({
  email: actor.email,
  sub: actor.email,
  hd: "example.net",
});
const note = (over: Partial<ShareNote> = {}) =>
  signSharing(
    {
      ...BASE,
      iss: a.origin,
      kid: a.kid,
      nonce: sharingNonce(),
      aud: B,
      type: "ShareNote",
      sender: A,
      event: "grant",
      title: "Plan",
      role: "editor",
      ...over,
    } as ShareNote,
    a.key,
  );
const request = (as: Person = b, over: Partial<OnBehalfOf> = {}) =>
  signSharing(
    {
      ...BASE,
      iss: as.origin,
      kid: as.kid,
      nonce: sharingNonce(),
      aud: a.origin,
      type: "OnBehalfOf",
      subject: B,
      op: "read",
      agent: null,
      path: null,
      version: null,
      ...over,
    } as OnBehalfOf,
    as.key,
  );
const world = () =>
  fakeEnv({
    APP_DOMAIN: zone,
    MEMBER_INDEX: "1",
    MEMBER_STORE_KEY: k,
    SHARING_EVIDENCE: {
      hashes: async (emails) =>
        enabled ? Promise.all(emails.map((e) => memberHash1(k, e))) : null,
    },
    BROKER_REGISTRY: {
      get: async (key: string) => {
        const p = [a, b, c].find((x) => key === `install:${x.id}`);
        return p
          ? {
              origin: p.origin,
              installId: p.id,
              keys: [{ kid: p.kid, x: p.x }],
            }
          : null;
      },
    } as unknown as KVNamespace,
  }).env;
let env: ReturnType<typeof world>;
beforeEach(async () => {
  enabled = true;
  await resetDb();
  clearRegistryCache();
  a = await person("alice", A, 42);
  b = await person("bob", B, 43);
  c = await person("third", OTHER, 44);
  env = world();
});
const register = async (...people: Person[]) => {
  for (const p of people) await registerOwner(env, mail(p), t * 1000);
};
const call = (id: string, path: string, body: string, delivery = false) =>
  authorizeSharing(
    new Request(ORIGIN + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-gate-install": id,
        ...(delivery ? { "x-oa-delivery": "1" } : {}),
      },
      body,
    }),
    env,
    t,
  );
const auth = (body: string, delivery = false) =>
  call(a.id, NOTES_PATH, body, delivery);
const filter = async (p: Person, id = GRANT) => {
  const response = await call(
    p.id,
    "/xshare/v1/home",
    JSON.stringify({ grants: [{ id, email: B, issuer: a.origin }] }),
  );
  return response.json();
};

describe("platform sharing", () => {
  it("admits home discovery only for a serving install while signup is active", async () => {
    const check = () => call(a.id, "/xshare/v1/home-capability", "{}");
    const active = await check();
    expect(active.status).toBe(204);
    expect(await active.text()).toBe("");
    expect(
      await db.prepare("SELECT count(*) n FROM sharing_key").first("n"),
    ).toBe(0);
    enabled = false;
    expect((await check()).status).toBe(404);
    enabled = true;
    for (const field of [
      "MEMBER_INDEX",
      "SHARING_EVIDENCE",
      "MEMBER_STORE_KEY",
      "BROKER_REGISTRY",
    ] as const) {
      env = { ...world(), [field]: undefined };
      expect((await check()).status).toBe(404);
    }
    env = { ...world(), OA_ENV: "prod" };
    expect((await check()).status).toBe(404);
    env = { ...world(), OA_ENV: "prod", APP_DOMAIN: "open-artifacts.app" };
    expect((await check()).status).toBe(204);
    env = { ...world(), OA_ENV: "dev" as typeof env.OA_ENV };
    expect((await check()).status).toBe(404);
    env = { ...world(), APP_DOMAIN: "wrong.example.org" };
    expect((await check()).status).toBe(404);
    env = world();
    await db
      .prepare("UPDATE install_lifecycle SET suspended_at=? WHERE install_id=?")
      .bind(t * 1000, a.id)
      .run();
    expect((await check()).status).toBe(404);
  });
  it("withdraws discovery for an unregistered or revoked broker key", async () => {
    const check = () => call(a.id, "/xshare/v1/home-capability", "{}");
    const original = a.x;
    a.x = b.x;
    expect((await check()).status).toBe(404);
    a.x = original;
    clearRegistryCache();
    expect((await auth(await note())).status).toBe(202);
    expect((await check()).status).toBe(204);
    await db.prepare("UPDATE sharing_key SET revoked_s=?").bind(t).run();
    expect((await check()).status).toBe(404);
  });
  it("requires platform enablement, registered source, live key, route, fresh bytes and nonce", async () => {
    const text = await note();
    enabled = false;
    expect((await auth(text)).status).toBe(404);
    expect(
      await db.prepare("SELECT count(*) n FROM sharing_key").first("n"),
    ).toBe(0);
    enabled = true;
    expect((await call(b.id, NOTES_PATH, text)).status).toBe(404);
    expect((await call(a.id, REQUESTS_PATH, text)).status).toBe(404);
    expect((await auth(text.replace("Plan", "Changed"))).status).toBe(404);
    expect((await auth(await note({ iat: t - 61 }))).status).toBe(404);
    expect((await auth(text, true)).status).toBe(404);
    const attempts = await Promise.all([auth(text), auth(text)]);
    expect(attempts.map((r) => r.status).sort()).toEqual([202, 404]);
    await db.prepare("UPDATE sharing_key SET revoked_s=?").bind(t).run();
    expect((await auth(await note())).status).toBe(404);
  });
  it("closes old keys after the rotation overlap, even with a cached registry", async () => {
    await auth(await note());
    await db
      .prepare("UPDATE installs SET broker_kid=? WHERE id=?")
      .bind(c.kid, a.id)
      .run();
    const until = await db
      .prepare("SELECT end_s FROM sharing_key WHERE install_id=?")
      .bind(a.id)
      .first<number>("end_s");
    expect(until).toBeGreaterThan(t);
    expect((await auth(await note())).status).toBe(202);
    const now = until as number;
    const body = await note({ iat: now });
    const result = await authorizeSharing(
      new Request(ORIGIN + NOTES_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-oa-gate-install": a.id,
        },
        body,
      }),
      env,
      now,
    );
    expect(result.status).toBe(404);
  });
  it("returns indistinguishable admissions and routes only to independently verified members", async () => {
    const unknown = await note({
      aud: "unknown@example.net",
      grant: "A".repeat(16),
    });
    const first = await note();
    const r1 = await auth(unknown),
      r2 = await auth(first);
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    expect([...r1.headers]).toEqual([...r2.headers]);
    expect(await r1.text()).toBe("");
    expect(await r2.text()).toBe("");
    expect((await auth(first, true)).status).toBe(404);
    await register(b);
    expect((await auth(unknown, true)).status).toBe(404);
    const next = await note();
    expect((await auth(next)).status).toBe(202);
    const permit = await auth(next, true);
    expect(await permit.json()).toMatchObject({
      installId: b.id,
      proof: {
        home: false,
        source: a.origin,
        destination: b.origin,
        digest: await sha256Hex(next),
        x: a.x,
      },
    });
    expect((await auth(next, true)).status).toBe(404);
    expect(await filter(c)).toEqual({ eligible: [false] });
    expect(await filter(b, "X".repeat(16))).toEqual({ eligible: [false] });
    expect(await filter(b)).toEqual({ eligible: [true] });
    expect(
      JSON.stringify(
        (await db.prepare("SELECT * FROM sharing_route").all()).results,
      ),
    ).not.toContain(B);
  });
  it("rejects a forged reader, stale revision, wrong issuer and suspended receiver", async () => {
    await register(a, b, c);
    await auth(await note());
    expect((await call(c.id, REQUESTS_PATH, await request(c))).status).toBe(
      404,
    );
    expect(
      (await call(b.id, REQUESTS_PATH, await request(b, { aud: c.origin })))
        .status,
    ).toBe(404);
    expect(
      (await call(b.id, REQUESTS_PATH, await request(b, { rev: 2 }))).status,
    ).toBe(404);
    expect(
      await (await call(b.id, REQUESTS_PATH, await request())).json(),
    ).toMatchObject({ installId: a.id, proof: { home: true } });
    await db
      .prepare("UPDATE install_lifecycle SET suspended_at=1 WHERE install_id=?")
      .bind(b.id)
      .run();
    expect((await call(b.id, REQUESTS_PATH, await request())).status).toBe(404);
    expect((await call(b.id, "/xshare/v1/home", "{}")).status).toBe(404);
  });
  it("holds tombstones, refuses stale grants and cleans expired rows", async () => {
    await register(a, b);
    await auth(await note());
    const revoke = await note({
      event: "revoke",
      rev: 2,
      role: null,
      title: "",
    });
    expect((await auth(revoke)).status).toBe(202);
    expect((await auth(revoke, true)).status).toBe(200);
    expect((await auth(await note({ rev: 3 }))).status).toBe(429);
    expect(
      (await call(b.id, REQUESTS_PATH, await request(b, { rev: 2 }))).status,
    ).toBe(404);
    expect(await filter(b)).toEqual({ eligible: [true] });
    await sweepSharing(env, (t + 31 * 86400) * 1000);
    expect(await filter(b)).toEqual({ eligible: [false] });
    expect(
      await db.prepare("SELECT count(*) n FROM sharing_seen").first("n"),
    ).toBe(0);
  });
  it("deduplicates retries before quota checks", async () => {
    await auth(await note());
    await db
      .prepare(`INSERT INTO sharing_route
   SELECT source,hex(randomblob(32)),store_hash,sender_hash,domain_hash,created_s,rev,terminal,expires_s
   FROM sharing_route CROSS JOIN (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<59) SELECT i FROM n)`)
      .run();
    expect((await auth(await note())).status).toBe(202);
    expect((await auth(await note({ grant: "A".repeat(16) }))).status).toBe(
      429,
    );
  });
  it("binds home selection to fresh account proof, old-home consent and generation", async () => {
    await db
      .prepare("UPDATE member_index SET role='member' WHERE install_id=?")
      .bind(b.id)
      .run();
    await insert("member_index", {
      store_hash: await hash(B),
      install_id: c.id,
      role: "member",
      status: "active",
      updated_at: t * 1000,
    });
    await register(b);
    const sid = await createSignupSession(
      env,
      { ...mail(b), authAt: t * 1000 },
      t * 1000,
    );
    const origin = `https://signup.${zone}`;
    const csrf = await csrfToken(env, `signup\n${sid}`);
    const home = (body?: unknown, token = csrf, now = t) =>
      sharingHome(
        new Request(`${origin}/sharing/home`, {
          method: body ? "PUT" : "GET",
          headers: {
            origin,
            cookie: `${SIGNUP_COOKIE}=${sid}`,
            "x-csrf-token": token,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
        env,
        now * 1000,
      );
    expect(await (await home()).json()).toMatchObject({
      generation: 0,
      installId: null,
    });
    const choice = { installId: b.id, generation: 0 };
    expect((await home(choice, "wrong")).status).toBe(403);
    expect((await home(choice, csrf, t + 301)).status).toBe(401);
    expect((await home(choice)).status).toBe(204);
    const move = { installId: c.id, generation: 1 };
    expect((await home(move)).status).toBe(409);
    // A forged display host must never approve a different destination ID.
    expect(
      (
        await call(
          b.id,
          "/xshare/v1/confirm-home",
          JSON.stringify({ ...move, email: B, appHost: "different.example" }),
        )
      ).status,
    ).toBe(204);
    expect((await home(move)).status).toBe(409);
    expect(
      (
        await call(
          b.id,
          "/xshare/v1/confirm-home",
          JSON.stringify({
            ...move,
            email: B,
            appHost: new URL(c.origin).host,
          }),
        )
      ).status,
    ).toBe(204);
    expect((await home(move)).status).toBe(204);
    expect((await home(move)).status).toBe(409);
    expect(await (await home()).json()).toMatchObject({
      generation: 2,
      installId: c.id,
    });
    expect(await filter(b)).toEqual({ eligible: [false] });
    enabled = false;
    expect((await home()).status).toBe(404);
  });
  it("lists non-owned member workspaces alongside owned workspaces with owned first", async () => {
    // Bob owns `bob` and is also an active member of `alice` (sorts before `bob`)
    // and `third` (sorts after `bob`).
    const bobHash = await hash(B);
    await insert("member_index", {
      store_hash: bobHash,
      install_id: a.id,
      role: "member",
      status: "active",
      updated_at: t * 1000,
    });
    await insert("member_index", {
      store_hash: bobHash,
      install_id: c.id,
      role: "admin",
      status: "active",
      updated_at: t * 1000,
    });
    // Fresh sign-in still auto-registers the sole platform-verified owned workspace.
    await register(b);
    const sid = await createSignupSession(
      env,
      { ...mail(b), authAt: t * 1000 },
      t * 1000,
    );
    const origin = `https://signup.${zone}`;
    const csrf = await csrfToken(env, `signup\n${sid}`);
    const home = (body?: unknown) =>
      sharingHome(
        new Request(`${origin}/sharing/home`, {
          method: body ? "PUT" : "GET",
          headers: {
            origin,
            cookie: `${SIGNUP_COOKIE}=${sid}`,
            "x-csrf-token": csrf,
            "content-type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
        env,
        t * 1000,
      );
    // Owned workspace stays first, followed by non-owned workspaces sorted by appHost.
    expect(await (await home()).json()).toEqual({
      options: [
        { installId: b.id, appHost: `bob.${zone}`, owned: 1 },
        { installId: a.id, appHost: `alice.${zone}`, owned: 0 },
        { installId: c.id, appHost: `third.${zone}`, owned: 0 },
      ],
      installId: b.id,
      generation: 1,
    });
    // Bob can confirm on his owned home and move his sharing home to a non-owned workspace.
    const move = { installId: c.id, generation: 1 };
    expect(
      (
        await call(
          b.id,
          "/xshare/v1/confirm-home",
          JSON.stringify({
            ...move,
            email: B,
            appHost: `third.${zone}`,
          }),
        )
      ).status,
    ).toBe(204);
    expect((await home(move)).status).toBe(204);
    expect(await (await home()).json()).toEqual({
      options: [
        { installId: b.id, appHost: `bob.${zone}`, owned: 1 },
        { installId: a.id, appHost: `alice.${zone}`, owned: 0 },
        { installId: c.id, appHost: `third.${zone}`, owned: 0 },
      ],
      installId: c.id,
      generation: 2,
    });
    // A share admitted before/after the move routes to the newly selected member workspace.
    const next = await note();
    expect((await auth(next)).status).toBe(202);
    expect(await (await auth(next, true)).json()).toMatchObject({
      installId: c.id,
      proof: { destination: c.origin },
    });
  });
  it("keeps all destination proof and transport headers inside the gate", async () => {
    await register(a, b);
    const delivered: { script: string; props: unknown; req: Request }[] = [];
    const jobs: Promise<unknown>[] = [];
    const gate = (source: Person, path: string, body: string) =>
      passSharingGate(
        new Request(ORIGIN + path, {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            cookie: "local",
            "x-oa-gate-install": c.id,
            "x-oa-delivery": "1",
          },
        }),
        {
          OA_ENV: "staging",
          BILLING: {} as Fetcher,
          LOGIN: {
            fetch: (req: Request) => authorizeSharing(req, env, t),
          } as Fetcher,
          TENANT_CONFIG: {
            fetch: async () => new Response(null, { status: 204 }),
          },
          DISPATCHER: {
            get: (script: string, o: { props: unknown }) => ({
              fetch: async (req: Request) => {
                delivered.push({ script, props: o.props, req });
                return new Response("result", {
                  headers: { "set-cookie": "leak", "x-secret": "leak" },
                });
              },
            }),
          } as unknown as DispatchNamespace,
        },
        { installId: source.id },
        {
          SharingGate: () => ({}) as Fetcher,
          BillingGate: ({ props }) =>
            ({ target: props.installId }) as unknown as Fetcher,
        },
        {
          waitUntil: (p) => {
            jobs.push(p);
          },
        },
      );
    expect((await gate(a, "/arbitrary", "")).status).toBe(404);
    expect((await gate(a, "/xshare/v1/home-capability", "{}")).status).toBe(
      404,
    );
    expect((await gate(a, `${NOTES_PATH}?x=1`, "")).status).toBe(404);
    const signed = await note();
    const receipt = await gate(a, NOTES_PATH, signed);
    expect(receipt.status).toBe(202);
    expect(await receipt.text()).toBe("");
    await Promise.all(jobs);
    expect(delivered).toHaveLength(1);
    const item = delivered[0];
    expect(item.script).toContain(b.id);
    expect(item.props).toMatchObject({
      BILLING: { target: b.id },
      SHARING_PROOF: { source: a.origin, destination: b.origin, home: true },
    });
    expect(item.req.url).toBe(b.origin + NOTES_PATH);
    expect(item.req.headers.has("cookie")).toBe(false);
    expect(item.req.headers.has("x-oa-gate-install")).toBe(false);
    expect(await item.req.text()).toBe(signed);
    const read = await gate(b, REQUESTS_PATH, await request());
    expect(read.status).toBe(200);
    expect(read.headers.has("set-cookie")).toBe(false);
    expect(read.headers.has("x-secret")).toBe(false);
    enabled = false;
    expect((await gate(b, REQUESTS_PATH, await request())).status).toBe(404);
  });
});
