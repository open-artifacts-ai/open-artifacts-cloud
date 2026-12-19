import { applyD1Migrations } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { keyId, publicFromPkcs8, signRequest } from "@oa/auth-core";
import { clearRegistryCache } from "@oa/broker-core";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import billing, { type Env } from "../src/index.js";

// Cloud #721 (several owners, open-artifacts#3118): the instance hands the
// hosted billing contact to another owner with a signed POST /contact
// { requestId, fromEmail, toEmail } over BillingGate. Billing keeps the
// contact (compare-and-set on fromEmail, idempotent on requestId), moves the
// Stripe customer's email, and lists each change on GET /contacts (by seq)
// for the scheduler, which makes installs.owner_email follow. The baseline
// contact is the platform's installs.owner_email, seeded by the scheduler
// (POST /contacts/seed): billing never takes the caller's word for it.

const db = (testEnv as unknown as { BILLING_DB: D1Database }).BILLING_DB;
const registry = (testEnv as unknown as { BROKER_REGISTRY: KVNamespace })
  .BROKER_REGISTRY;
const SECRET = "sk_test_FAKEfakeFAKEfake0123456789";
const env = {
  BILLING_DB: db,
  BROKER_REGISTRY: registry,
  OA_ENV: "staging",
  STRIPE_SECRET_KEY: SECRET,
  STRIPE_PRICE_TEAM: "price_team1",
  STRIPE_PRICE_BUSINESS: "price_business1",
  STRIPE_PRICE_SOLO_MONTHLY: "price_soloM1",
  STRIPE_PRICE_SOLO_YEARLY: "price_soloY1",
  STRIPE_PRICE_TEAM_YEARLY: "",
  STRIPE_PRICE_BUSINESS_YEARLY: "",
} as Env;

const A = "iabc123def45";
const B = "izzz999yyy88";
const ORIGIN = "https://billing.oa.internal";
const OWNER = "founder@acme.test";
const SECOND = "second@acme.test";
const THIRD = "third@acme.test";
const B_OWNER = "b-owner@beta.test";

const pk = (fill: number) =>
  b64u(
    new Uint8Array([
      ...[0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65],
      ...[0x70, 0x04, 0x22, 0x04, 0x20],
      ...new Uint8Array(32).fill(fill),
    ]),
  );
function b64u(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const KEYS: Record<string, string> = { [A]: pk(1), [B]: pk(2) };

beforeAll(async () => {
  await applyD1Migrations(
    db,
    (testEnv as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS,
  );
});

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM tiers"),
    db.prepare("DELETE FROM contacts"),
    db.prepare("DELETE FROM contact_requests"),
  ]);
  clearRegistryCache();
  for (const [id, key] of Object.entries(KEYS)) {
    const x = await publicFromPkcs8(key);
    await registry.put(
      `install:${id}`,
      JSON.stringify({
        installId: id,
        origin: `https://${id}.example.test`,
        keys: [{ kid: await keyId(x), x }],
      }),
    );
  }
  const r = await seed([
    { installId: A, email: OWNER },
    { installId: B, email: B_OWNER },
  ]);
  expect(r.status).toBe(200);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Stripe's customer update, recorded. Like Stripe, a repeated
 * Idempotency-Key replays the first answer and changes nothing; `emails`
 * is each customer's email as Stripe holds it, in the order writes land.
 * `hold(email)` may return a promise the write waits on before it lands.
 */
function fakeStripe(
  fail?: (customer: string, method: string) => Response | undefined,
  hold?: (email: string | undefined) => Promise<void> | undefined,
  /** Awaited after a write is applied, before its answer (or a throw). */
  after?: (email: string | undefined) => Promise<void> | undefined,
) {
  // POST writes only; GETs (the read-back) are counted in `gets`.
  const calls: { path: string; key: string | null; email?: string }[] = [];
  const emails = new Map<string, string>();
  const seen = new Set<string>();
  let gets = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL
        ? input
        : (input as Request).url,
    );
    if (url.origin !== "https://api.stripe.com")
      throw new Error(`unexpected fetch ${url.origin}`);
    const id = url.pathname.split("/")[3] as string;
    const method = init?.method ?? "GET";
    if (method === "GET") {
      gets++;
      const f = fail?.(id, method);
      if (f) return f;
      return Response.json({
        id,
        object: "customer",
        email: emails.get(id) ?? null,
      });
    }
    const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
    calls.push({
      path: url.pathname,
      key: new Headers(init?.headers).get("idempotency-key"),
      ...(form.email === undefined ? {} : { email: form.email }),
    });
    const f = fail?.(id, method);
    if (f) return f;
    const key = new Headers(init?.headers).get("idempotency-key") ?? "";
    await hold?.(form.email);
    if (!seen.has(key)) {
      seen.add(key);
      if (form.email !== undefined) emails.set(id, form.email);
    }
    await after?.(form.email);
    return Response.json({ id, object: "customer", email: form.email });
  });
  // Not enumerable: toEqual on the calls still compares only the calls.
  Object.defineProperty(calls, "emails", { value: emails });
  Object.defineProperty(calls, "gets", { get: () => gets });
  return calls as typeof calls & {
    emails: Map<string, string>;
    readonly gets: number;
  };
}

/** A promise and its resolver: a signal, never a sleep. */
function signal() {
  let fire = () => {};
  const p = new Promise<void>((r) => {
    fire = r;
  });
  return { p, fire };
}

let n = 0;
const rid = () => `req${String(++n).padStart(13, "0")}`;

async function contact(
  body: Record<string, unknown>,
  o: { install?: string; signer?: string; env?: typeof env } = {},
) {
  const install = o.install ?? A;
  const text = JSON.stringify({ install, ts: Date.now(), ...body });
  const key = KEYS[o.signer ?? install] as string;
  const kid = await keyId(await publicFromPkcs8(key));
  return billing.fetch(
    new Request(`${ORIGIN}/contact`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-gate-install": install,
        "x-oa-kid": kid,
        "x-oa-sig": await signRequest(key, "/contact", kid, text),
      },
      body: text,
    }) as Parameters<typeof billing.fetch>[0],
    o.env ?? env,
  );
}

const hand = (requestId: string, fromEmail: string, toEmail: string, o = {}) =>
  contact({ requestId, fromEmail, toEmail }, o);

async function seedCustomer(install: string, customer: string | null) {
  await db
    .prepare(
      "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, version, updated_at) VALUES (?1, 'team', 'active', ?2, 1, 0)",
    )
    .bind(install, customer)
    .run();
}

const contactOf = (install: string) =>
  db
    .prepare("SELECT email FROM contacts WHERE install_id = ?1")
    .bind(install)
    .first<{ email: string }>()
    .then((r) => r?.email ?? null);

const seed = (contacts: unknown) =>
  billing.fetch(
    new Request(`${ORIGIN}/contacts/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contacts }),
    }) as Parameters<typeof billing.fetch>[0],
    env,
  );
const settle = () =>
  billing.fetch(
    new Request(`${ORIGIN}/contacts/settle`, {
      method: "POST",
    }) as Parameters<typeof billing.fetch>[0],
    env,
  );
const col = (c: string) => (install: string) =>
  db
    .prepare(`SELECT ${c} AS v FROM contacts WHERE install_id = ?1`)
    .bind(install)
    .first<{ v: number }>()
    .then((r) => r?.v);
const seqOf = col("seq");
const stripeSeq = col("stripe_seq");
const verifyAt = col("stripe_verify_at");
const requestCount = async () =>
  (
    await db
      .prepare("SELECT COUNT(*) AS n FROM contact_requests")
      .first<{ n: number }>()
  )?.n;

const list = async (qs = "") =>
  billing.fetch(
    new Request(`${ORIGIN}/contacts${qs}`) as Parameters<
      typeof billing.fetch
    >[0],
    env,
  );

describe("POST /contact (cloud #721)", () => {
  it("hands the contact over: answers { requestId, email }, stores it, and moves the Stripe customer's email", async () => {
    await seedCustomer(A, "cus_A1");
    const stripe = fakeStripe();
    const id = rid();
    const r = await hand(id, OWNER, SECOND);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ requestId: id, email: SECOND });
    expect(await contactOf(A)).toBe(SECOND);
    expect(stripe).toEqual([
      {
        path: "/v1/customers/cus_A1",
        key: expect.stringMatching(new RegExp(`^contact-${A}-${id}-`)),
        email: SECOND,
      },
    ]);
    expect(await stripeSeq(A)).toBe(await seqOf(A));
  });

  it("a repeat with the same requestId returns the first result and changes nothing", async () => {
    await seedCustomer(A, "cus_A1");
    const stripe = fakeStripe();
    const id = rid();
    expect((await hand(id, OWNER, SECOND)).status).toBe(200);
    const again = await hand(id, OWNER, SECOND);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ requestId: id, email: SECOND });
    expect(await contactOf(A)).toBe(SECOND);
    // Already settled: the repeat makes no Stripe call at all.
    expect(stripe).toHaveLength(1);
    expect(await requestCount()).toBe(1);
  });

  it("a stale fromEmail is refused 409 stale_contact, and nothing changes", async () => {
    await seedCustomer(A, "cus_A1");
    const stripe = fakeStripe();
    expect((await hand(rid(), OWNER, SECOND)).status).toBe(200);
    const stale = await hand(rid(), OWNER, THIRD);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "stale_contact" });
    expect(await contactOf(A)).toBe(SECOND);
    expect(stripe).toHaveLength(1);
  });

  it("the first handover compares against the seeded owner of record: a stale fromEmail writes nothing", async () => {
    await seedCustomer(A, "cus_A1");
    const stripe = fakeStripe();
    const r = await hand(rid(), "someone-else@acme.test", SECOND);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "stale_contact" });
    expect(await contactOf(A)).toBe(OWNER);
    expect(await requestCount()).toBe(0);
    expect(stripe).toEqual([]);
    expect(await (await list("?after=0")).json()).toEqual({
      contacts: [],
      next: null,
    });
  });

  it("an install not yet seeded is 409 contact_unknown and writes nothing", async () => {
    await db.prepare("DELETE FROM contacts").run();
    const stripe = fakeStripe();
    const r = await hand(rid(), OWNER, SECOND);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "contact_unknown" });
    expect(await contactOf(A)).toBeNull();
    expect(await requestCount()).toBe(0);
    expect(stripe).toEqual([]);
  });

  it("the next handover compares against the new contact", async () => {
    await seedCustomer(A, null);
    fakeStripe();
    expect((await hand(rid(), OWNER, SECOND)).status).toBe(200);
    expect((await hand(rid(), SECOND, THIRD)).status).toBe(200);
    expect(await contactOf(A)).toBe(THIRD);
  });

  it("a requestId reused with other addresses is 409 request_mismatch", async () => {
    fakeStripe();
    const id = rid();
    expect((await hand(id, OWNER, SECOND)).status).toBe(200);
    const r = await hand(id, OWNER, THIRD);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "request_mismatch" });
    expect(await contactOf(A)).toBe(SECOND);
  });

  it("an earlier request retried after a later handover answers its first result and never moves Stripe back", async () => {
    await seedCustomer(A, "cus_A1");
    const stripe = fakeStripe();
    const first = rid();
    expect((await hand(first, OWNER, SECOND)).status).toBe(200);
    expect((await hand(rid(), SECOND, THIRD)).status).toBe(200);
    const r = await hand(first, OWNER, SECOND);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ requestId: first, email: SECOND });
    expect(await contactOf(A)).toBe(THIRD);
    expect(stripe.emails.get("cus_A1")).toBe(THIRD);
  });

  it("overlapping handovers: the older Stripe write lands last, so the install is left dirty (503), and settle puts the newest back", async () => {
    await seedCustomer(A, "cus_A1");
    // A -> B's Stripe write starts and waits; B -> C runs to the end; then
    // A -> B's write lands (out of order) and its writer reads Stripe back.
    const started = signal();
    const release = signal();
    const stripe = fakeStripe(undefined, (email) => {
      if (email !== SECOND) return undefined;
      started.fire();
      return release.p;
    });
    const ab = hand(rid(), OWNER, SECOND);
    await started.p;
    const bc = await hand(rid(), SECOND, THIRD);
    expect(bc.status).toBe(200);
    expect(stripe.emails.get("cus_A1")).toBe(THIRD);
    release.fire();
    const late = await ab;
    expect(late.status).toBe(503);
    expect(await late.json()).toEqual({ error: "contact_pending" });
    // Stripe holds the stale B; the install is marked dirty, not settled.
    expect(stripe.emails.get("cus_A1")).toBe(SECOND);
    expect(await stripeSeq(A)).toBeLessThan((await seqOf(A)) as number);
    expect(await (await settle()).json()).toEqual({ settled: 1, pending: 0 });
    expect(stripe.emails.get("cus_A1")).toBe(THIRD);
    expect(await stripeSeq(A)).toBe(await seqOf(A));
  });

  it("a stale write whose answer is lost (the writer sees an error) still leaves the install dirty", async () => {
    await seedCustomer(A, "cus_A1");
    const started = signal();
    const release = signal();
    const stripe = fakeStripe(
      undefined,
      (email) => {
        if (email !== SECOND) return undefined;
        started.fire();
        return release.p;
      },
      async (email) => {
        if (email === SECOND) throw new Error("connection reset");
      },
    );
    const ab = hand(rid(), OWNER, SECOND);
    await started.p;
    expect((await hand(rid(), SECOND, THIRD)).status).toBe(200);
    release.fire();
    expect((await ab).ok).toBe(false);
    expect(stripe.emails.get("cus_A1")).toBe(SECOND);
    expect(await stripeSeq(A)).toBeLessThan((await seqOf(A)) as number);
    expect(await (await settle()).json()).toEqual({ settled: 1, pending: 0 });
    expect(stripe.emails.get("cus_A1")).toBe(THIRD);
  });

  it("a stale write that lands after a newer handover settled, its writer gone, is caught by settle's read-back once due", async () => {
    await seedCustomer(A, "cus_A1");
    const stripe = fakeStripe();
    expect((await hand(rid(), OWNER, SECOND)).status).toBe(200);
    expect((await hand(rid(), SECOND, THIRD)).status).toBe(200);
    expect(await stripeSeq(A)).toBe(await seqOf(A));
    // The older writer's request lands now and the writer has stopped: no
    // read-back, no dirty mark from it.
    stripe.emails.set("cus_A1", SECOND);
    // Before the read-back is due, settle leaves it alone.
    expect(await (await settle()).json()).toEqual({ settled: 0, pending: 0 });
    expect(stripe.emails.get("cus_A1")).toBe(SECOND);
    await db
      .prepare("UPDATE contacts SET stripe_verify_at = 1 WHERE install_id = ?1")
      .bind(A)
      .run();
    expect(await (await settle()).json()).toEqual({ settled: 1, pending: 0 });
    expect(stripe.emails.get("cus_A1")).toBe(THIRD);
    // Its own write gets a read-back too; once that passes, nothing is due.
    await db
      .prepare("UPDATE contacts SET stripe_verify_at = 1 WHERE install_id = ?1")
      .bind(A)
      .run();
    const writes = stripe.length;
    expect(await (await settle()).json()).toEqual({ settled: 1, pending: 0 });
    expect(stripe.length).toBe(writes);
    expect(await verifyAt(A)).toBeNull();
    expect(await (await settle()).json()).toEqual({ settled: 0, pending: 0 });
  });

  it("never answers 200 while Stripe is behind: a contact that moves during the write leaves it contact_pending, and settle finishes it", async () => {
    await seedCustomer(A, "cus_A1");
    let moving = true;
    const stripe = fakeStripe(undefined, async () => {
      if (!moving) return;
      moving = false;
      await db
        .prepare(
          "UPDATE contacts SET email = 'moved@acme.test', request_id = 'reqMOVE000000001', seq = seq + 1 WHERE install_id = ?1",
        )
        .bind(A)
        .run();
    });
    const r = await hand(rid(), OWNER, SECOND);
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "contact_pending" });
    expect(await stripeSeq(A)).toBeLessThan((await seqOf(A)) as number);
    expect(await (await settle()).json()).toEqual({ settled: 1, pending: 0 });
    expect(stripe.emails.get("cus_A1")).toBe("moved@acme.test");
    expect(await stripeSeq(A)).toBe(await seqOf(A));
  });

  it("settle never starves: 51 installs failing every time do not keep a healthy one from being reached", async () => {
    const ids = Array.from(
      { length: 51 },
      (_, i) => `inst_fail${String(i).padStart(4, "0")}`,
    );
    const healthy = "inst_zzhealthy";
    const all = [...ids, healthy];
    await db.batch(
      all.flatMap((id, i) => [
        db
          .prepare(
            "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, version, updated_at) VALUES (?1, 'team', 'active', ?2, 1, 0)",
          )
          .bind(id, `cus_S${i}`),
        db
          .prepare(
            "INSERT INTO contacts (install_id, email, from_email, request_id, changed_at, seq, stripe_seq) VALUES (?1, ?2, ?2, 'reqSEED000000001', 0, ?3, -1)",
          )
          .bind(id, `o${i}@acme.test`, 1000 + i),
      ]),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stripe = fakeStripe((customer) =>
      customer === "cus_S51" ? undefined : new Response("{}", { status: 500 }),
    );
    expect(await (await settle()).json()).toEqual({ settled: 0, pending: 50 });
    expect(await (await settle()).json()).toEqual({ settled: 1, pending: 49 });
    expect(stripe.emails.get("cus_S51")).toBe("o51@acme.test");
  }, 15_000);

  it("no Stripe customer yet: the contact is stored, no Stripe call", async () => {
    const stripe = fakeStripe();
    const id = rid();
    const r = await hand(id, OWNER, SECOND);
    expect(r.status).toBe(200);
    expect(await contactOf(A)).toBe(SECOND);
    expect(stripe).toEqual([]);
  });

  it("a handover before the Stripe customer exists reaches the customer once it is mapped, with no second handover", async () => {
    const stripe = fakeStripe();
    const id = rid();
    expect((await hand(id, OWNER, SECOND)).status).toBe(200);
    expect(stripe).toEqual([]);
    // First checkout maps a customer later (customerFor makes it with no
    // email; checkout may fill one in).
    await seedCustomer(A, "cus_A1");
    stripe.emails.set("cus_A1", OWNER);
    expect(await (await settle()).json()).toEqual({ settled: 1, pending: 0 });
    expect(stripe.emails.get("cus_A1")).toBe(SECOND);
    expect(await stripeSeq(A)).toBe(await seqOf(A));
    expect(await (await settle()).json()).toEqual({ settled: 0, pending: 0 });
  });

  it("the replayed request after the customer is mapped writes it too", async () => {
    const stripe = fakeStripe();
    const id = rid();
    expect((await hand(id, OWNER, SECOND)).status).toBe(200);
    await seedCustomer(A, "cus_A1");
    const r = await hand(id, OWNER, SECOND);
    expect(r.status).toBe(200);
    expect(stripe.emails.get("cus_A1")).toBe(SECOND);
  });

  it("a customer mapped while a no-customer confirmation is under way is not erased by it", async () => {
    const stripe = fakeStripe();
    // The customer is mapped right before the writer's confirmation runs.
    let mapped = false;
    const raced = {
      ...env,
      BILLING_DB: new Proxy(env.BILLING_DB, {
        get(t, k) {
          if (k !== "prepare") return Reflect.get(t, k).bind(t);
          return (sql: string) => {
            const st = t.prepare(sql);
            if (!/^UPDATE contacts SET stripe_seq = \?3/.test(sql) || mapped)
              return st;
            return {
              bind: (...a: unknown[]) => ({
                run: async () => {
                  mapped = true;
                  await seedCustomer(A, "cus_A1");
                  return st.bind(...a).run();
                },
              }),
            };
          };
        },
      }),
    } as typeof env;
    const r = await hand(rid(), OWNER, SECOND, { env: raced });
    expect(mapped).toBe(true);
    expect(r.status).toBe(503);
    expect(await (await settle()).json()).toEqual({ settled: 1, pending: 0 });
    expect(stripe.emails.get("cus_A1")).toBe(SECOND);
  });

  it("a seeded install that never handed over backfills a missing Stripe email on settle, preserves an existing Checkout email, and skips installs without a customer", async () => {
    const stripe = fakeStripe();
    // Neither A nor B has a Stripe customer yet: settle makes no Stripe calls.
    expect(await (await settle()).json()).toEqual({ settled: 0, pending: 0 });
    expect(stripe).toEqual([]);

    // A gets a Stripe customer with no email (no-card Solo trial); B has one with a Checkout email.
    await seedCustomer(A, "cus_A1");
    await seedCustomer(B, "cus_B1");
    stripe.emails.set("cus_B1", "billing@beta.test");

    expect(await (await settle()).json()).toEqual({ settled: 2, pending: 0 });
    // A's missing email is backfilled from its seeded owner_email.
    expect(stripe.emails.get("cus_A1")).toBe(OWNER);
    // B's existing Checkout email is preserved (never overwritten by seq 0).
    expect(stripe.emails.get("cus_B1")).toBe("billing@beta.test");
    expect(stripe.filter((c) => c.path === "/v1/customers/cus_B1")).toEqual([]);

    // Once settled, a second settle makes no further Stripe calls.
    stripe.length = 0;
    expect(await (await settle()).json()).toEqual({ settled: 0, pending: 0 });
    expect(stripe).toEqual([]);
  });

  it("addresses compare case-insensitively and are stored lowercased", async () => {
    fakeStripe();
    expect(
      (await hand(rid(), "Founder@Acme.test", "Second@ACME.test")).status,
    ).toBe(200);
    expect(await contactOf(A)).toBe(SECOND);
    expect((await hand(rid(), "SECOND@acme.test", THIRD)).status).toBe(200);
    expect(await contactOf(A)).toBe(THIRD);
  });

  it("a Stripe failure is not a confirmation; the retry with the same requestId finishes it", async () => {
    await seedCustomer(A, "cus_A1");
    let down = true;
    const stripe = fakeStripe(() =>
      down ? new Response("{}", { status: 500 }) : undefined,
    );
    const id = rid();
    const r = await hand(id, OWNER, SECOND);
    expect(r.ok).toBe(false);
    down = false;
    const retry = await hand(id, OWNER, SECOND);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ requestId: id, email: SECOND });
    expect(stripe.at(-1)).toEqual({
      path: "/v1/customers/cus_A1",
      key: expect.stringMatching(new RegExp(`^contact-${A}-${id}-`)),
      email: SECOND,
    });
    expect(stripe.emails.get("cus_A1")).toBe(SECOND);
  });

  it("one install never reads or moves another's contact", async () => {
    fakeStripe();
    expect((await hand(rid(), OWNER, SECOND)).status).toBe(200);
    expect((await hand(rid(), B_OWNER, THIRD, { install: B })).status).toBe(
      200,
    );
    expect(await contactOf(A)).toBe(SECOND);
    expect(await contactOf(B)).toBe(THIRD);
  });

  it("refuses a bad body: missing or extra fields, a bad requestId or address, from equal to to, another install's name", async () => {
    const stripe = fakeStripe();
    const bad = [
      { requestId: rid(), fromEmail: OWNER },
      { requestId: rid(), fromEmail: OWNER, toEmail: SECOND, extra: 1 },
      { requestId: "x", fromEmail: OWNER, toEmail: SECOND },
      { requestId: 7, fromEmail: OWNER, toEmail: SECOND },
      { requestId: rid(), fromEmail: "not-an-address", toEmail: SECOND },
      {
        requestId: rid(),
        fromEmail: OWNER,
        toEmail: `${"a".repeat(250)}@x.test`,
      },
      { requestId: rid(), fromEmail: OWNER, toEmail: "FOUNDER@acme.test" },
    ];
    for (const b of bad) {
      const r = await contact(b);
      expect(r.status, JSON.stringify(b)).toBe(400);
    }
    const other = await contact({
      install: B,
      requestId: rid(),
      fromEmail: OWNER,
      toEmail: SECOND,
    });
    expect(other.status).toBe(403);
    expect(await contactOf(A)).toBe(OWNER);
    expect(await requestCount()).toBe(0);
    expect(stripe).toEqual([]);
  });

  it("a signature by another install's key is 401 and changes nothing", async () => {
    fakeStripe();
    const r = await hand(rid(), OWNER, SECOND, { signer: B });
    expect(r.status).toBe(401);
    expect(await contactOf(A)).toBe(OWNER);
  });

  it("an internet request (cf-connecting-ip) is 404", async () => {
    const r = await billing.fetch(
      new Request(`${ORIGIN}/contact`, {
        method: "POST",
        headers: { "x-oa-gate-install": A, "cf-connecting-ip": "1.2.3.4" },
        body: "{}",
      }) as Parameters<typeof billing.fetch>[0],
      env,
    );
    expect(r.status).toBe(404);
  });
});

describe("GET /contacts and POST /contacts/seed: the scheduler's side (cloud #721)", () => {
  type Page = {
    contacts: {
      installId: string;
      email: string;
      fromEmail: string;
      seq: number;
    }[];
    next: number | null;
  };
  it("lists each handover by seq after a cursor, never a seeded row, paged", async () => {
    fakeStripe();
    expect((await hand(rid(), OWNER, SECOND)).status).toBe(200);
    expect((await hand(rid(), B_OWNER, THIRD, { install: B })).status).toBe(
      200,
    );
    const p1 = (await (await list("?after=0&limit=1")).json()) as Page;
    expect(p1.contacts).toEqual([
      { installId: A, email: SECOND, fromEmail: OWNER, seq: 1 },
    ]);
    expect(p1.next).toBe(1);
    const p2 = (await (await list("?after=1&limit=1")).json()) as Page;
    expect(p2.contacts).toEqual([
      { installId: B, email: THIRD, fromEmail: B_OWNER, seq: 2 },
    ]);
    // An install changed again moves to a new seq, past the cursor.
    expect((await hand(rid(), SECOND, OWNER)).status).toBe(200);
    const p3 = (await (await list("?after=2")).json()) as Page;
    expect(p3).toEqual({
      contacts: [{ installId: A, email: OWNER, fromEmail: SECOND, seq: 3 }],
      next: null,
    });
  });

  it("a seed never overwrites a stored contact, and refuses a bad body", async () => {
    fakeStripe();
    expect((await hand(rid(), OWNER, SECOND)).status).toBe(200);
    expect(
      (await seed([{ installId: A, email: "OTHER@acme.test" }])).status,
    ).toBe(200);
    expect(await contactOf(A)).toBe(SECOND);
    for (const bad of [
      [{ installId: "nope", email: OWNER }],
      [{ installId: A, email: "not an address" }],
      "x",
      Array.from({ length: 501 }, () => ({ installId: A, email: OWNER })),
    ])
      expect((await seed(bad)).status).toBe(400);
  });

  it("is never reachable from the internet, and refuses a bad query", async () => {
    for (const req of [
      new Request(`${ORIGIN}/contacts?after=0`, {
        headers: { "cf-connecting-ip": "1.2.3.4" },
      }),
      new Request(`${ORIGIN}/contacts/seed`, {
        method: "POST",
        headers: { "cf-connecting-ip": "1.2.3.4" },
        body: JSON.stringify({ contacts: [] }),
      }),
      new Request(`${ORIGIN}/contacts/settle`, {
        method: "POST",
        headers: { "cf-connecting-ip": "1.2.3.4" },
      }),
    ]) {
      const r = await billing.fetch(
        req as Parameters<typeof billing.fetch>[0],
        env,
      );
      expect(r.status).toBe(404);
    }
    expect((await list("?after=0&limit=0")).status).toBe(400);
    expect((await list("?after=nope")).status).toBe(400);
    expect((await list("")).status).toBe(400);
  });
});
