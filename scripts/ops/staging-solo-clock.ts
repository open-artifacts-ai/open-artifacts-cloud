#!/usr/bin/env node
// M2 exit test, step 8 (staging only): proves a self-serve install's 30-day
// Solo trial ends and the $5 Solo charge is paid, with a Stripe test clock.
// Runs only in CI (.github/workflows/staging-solo-clock.yml); the Stripe key
// never touches a laptop. The install must be listed in billing's
// STAGING_TEST_CLOCK_INSTALLS so its customer was made on a clock
// (apps/billing/src/test-clock.ts).
//
//   advance  attach pm_card_visa to the customer and make it the default,
//            advance the clock to trial_end + 1h, wait for the clock to be
//            ready, then print the proof.
//   cleanup  delete the install's clock (Stripe deletes its customers and
//            subscriptions) and reset its billing rows (the tiers row, which
//            holds the customer map) through the billing D1.
//
//   inspect  read-only (GET to Stripe, SELECT to D1): print the tiers row, the
//            customer's subscriptions, balance, last invoices and last events.
//            Works on any install with a customer, clock or not.
//
// Env: INSTALL_ID, ACTION (advance|cleanup|inspect), optional SOLO_PRICE_MODE
// (current-monthly|legacy-monthly|current-yearly|legacy-yearly; default
// current-monthly), STRIPE_SECRET_KEY (test key only), CLOUDFLARE_API_TOKEN,
// CLOUDFLARE_ACCOUNT_ID, BILLING_DB_ID. Secrets are never printed.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  SOLO_MONTHLY_CENTS,
  SOLO_MONTHLY_LEGACY_CENTS,
  SOLO_YEARLY_CENTS,
  SOLO_YEARLY_LEGACY_CENTS,
} from "../../packages/billing-core/src/catalog.ts";
import { type Db, d1, Refused } from "./platform-db.ts";

export { Refused };

export type SoloPriceMode =
  | "current-monthly"
  | "legacy-monthly"
  | "current-yearly"
  | "legacy-yearly";

export interface SoloPriceScenario {
  readonly mode: SoloPriceMode;
  readonly amountCents: number;
  readonly interval: "month" | "year";
  readonly legacy: boolean;
}

export const SOLO_PRICE_SCENARIOS: Readonly<
  Record<SoloPriceMode, SoloPriceScenario>
> = {
  "current-monthly": {
    mode: "current-monthly",
    amountCents: SOLO_MONTHLY_CENTS,
    interval: "month",
    legacy: false,
  },
  "legacy-monthly": {
    mode: "legacy-monthly",
    amountCents: SOLO_MONTHLY_LEGACY_CENTS,
    interval: "month",
    legacy: true,
  },
  "current-yearly": {
    mode: "current-yearly",
    amountCents: SOLO_YEARLY_CENTS,
    interval: "year",
    legacy: false,
  },
  "legacy-yearly": {
    mode: "legacy-yearly",
    amountCents: SOLO_YEARLY_LEGACY_CENTS,
    interval: "year",
    legacy: true,
  },
};

export function parseSoloPriceScenario(raw?: string): SoloPriceScenario {
  if (!raw) return SOLO_PRICE_SCENARIOS["current-monthly"];
  if (Object.hasOwn(SOLO_PRICE_SCENARIOS, raw))
    return SOLO_PRICE_SCENARIOS[raw as SoloPriceMode];
  throw new Refused(
    `SOLO_PRICE_MODE must be one of ${Object.keys(SOLO_PRICE_SCENARIOS).join(", ")}`,
  );
}

const STRIPE = "https://api.stripe.com";
const INSTALL = /^i[a-z0-9]{11}$/;
const TEST_KEY = /^(sk|rk)_test_[A-Za-z0-9]{8,255}$/;
/** Poll the clock every 3 s, for at most 5 minutes. */
export const POLL_MS = 3_000;
export const POLL_TIMEOUT_MS = 300_000;
/** The billing /tier answer follows the webhooks: wait up to 90 s for them. */
export const TIER_TIMEOUT_MS = 90_000;
const HOUR_S = 3600;

export interface Io {
  fetch: typeof fetch;
  db: Db;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (s: string) => void;
}

type Obj = Record<string, unknown>;

export function stripeClient(key: string, f: typeof fetch) {
  if (!TEST_KEY.test(key))
    throw new Refused("STRIPE_SECRET_KEY must be a Stripe test-mode key");
  return async (
    method: "GET" | "POST" | "DELETE",
    path: string,
    form?: Record<string, string>,
  ): Promise<Obj> => {
    const res = await f(`${STRIPE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(form
          ? { "content-type": "application/x-www-form-urlencoded" }
          : {}),
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      redirect: "manual",
    });
    let out: Obj = {};
    try {
      out = (await res.json()) as Obj;
    } catch {
      // Falls through to the status check.
    }
    if (!res.ok) {
      const e = out.error as
        | { type?: unknown; code?: unknown; message?: unknown }
        | undefined;
      // On a 403 name only the missing permissions (rak_*). The message also
      // holds a partly masked key, so it is never printed.
      const needs =
        res.status === 403 && typeof e?.message === "string"
          ? [...new Set(e.message.match(/\brak_[a-z_]+\b/g) ?? [])]
          : [];
      throw new Refused(
        `stripe ${method} ${path.replace(/\/(cus|sub|clock|pm|in)_[A-Za-z0-9]+/g, "/<id>")}: ${res.status} ${String(e?.code ?? e?.type ?? "error")}${needs.length > 0 ? ` (needs ${needs.join(", ")})` : ""}`,
      );
    }
    return out;
  };
}

const str = (o: Obj, k: string): string => {
  const v = o[k];
  if (typeof v !== "string" || v === "") throw new Refused(`no ${k} in answer`);
  return v;
};
const num = (o: Obj, k: string): number => {
  const v = o[k];
  if (typeof v !== "number") throw new Refused(`no ${k} in answer`);
  return v;
};

interface Row {
  customer: string | null;
  clock: string | null;
  subscription: string | null;
}

async function rowOf(db: Db, install: string): Promise<Row | null> {
  const r = (
    await db.all(
      "SELECT stripe_customer_id, stripe_test_clock_id, stripe_subscription_id FROM tiers WHERE install_id = ?1",
      [install],
    )
  )[0];
  if (!r) return null;
  const s = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    customer: s(r.stripe_customer_id),
    clock: s(r.stripe_test_clock_id),
    subscription: s(r.stripe_subscription_id),
  };
}

/** The tiers row as billing's GET /tier shows it (billing's view()). */
async function tierView(db: Db, install: string) {
  const r = (
    await db.all(
      "SELECT tier, status, trial_ends_at, grace_until, solo_trial_ends_at, solo_status, unit_amount_cents, price_interval, pricing_legacy, transition_ends_at, has_payment_method, version FROM tiers WHERE install_id = ?1",
      [install],
    )
  )[0];
  return r ?? null;
}

/** A fetch that refuses everything but GET (the inspect path's guard). */
export function getOnly(f: typeof fetch): typeof fetch {
  return ((url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") !== "GET")
      throw new Refused("inspect is read-only: only GET is allowed");
    return f(url, init);
  }) as unknown as typeof fetch;
}

/** A Db that refuses everything but SELECT. */
export function selectOnly(db: Db): Db {
  return {
    all: async (sql, params) => {
      if (!/^\s*SELECT\b/i.test(sql))
        throw new Refused("inspect is read-only: only SELECT is allowed");
      return db.all(sql, params);
    },
    exec: async () => {
      throw new Refused("inspect is read-only: no writes");
    },
  };
}

const iso = (v: unknown) =>
  typeof v === "number" ? new Date(v * 1000).toISOString() : String(v ?? null);

export async function inspect(
  io: Io,
  call: ReturnType<typeof stripeClient>,
  install: string,
): Promise<void> {
  const { log } = io;
  const db = selectOnly(io.db);
  const row = await rowOf(db, install);
  if (!row) {
    log("no billing row");
    return;
  }
  log(
    `tier row: ${JSON.stringify({ ...(await tierView(db, install)), stripe_subscription_id: row.subscription })}`,
  );
  log(`customer: ${row.customer ?? "none"} clock: ${row.clock ?? "none"}`);
  if (!row.customer) {
    log("no customer");
    return;
  }
  const cus = row.customer;
  const subs = await call(
    "GET",
    `/v1/subscriptions?customer=${cus}&status=all&limit=100`,
  );
  for (const s of (subs.data as Obj[] | undefined) ?? []) {
    const items = ((s.items as { data?: Obj[] } | undefined)?.data ?? []).map(
      (i) => {
        const p = (i.price ?? {}) as Obj;
        return `${String(p.id)} per ${String((p.recurring as Obj | undefined)?.interval)}`;
      },
    );
    const qty = ((s.items as { data?: Obj[] } | undefined)?.data ?? []).map(
      (i) => String(i.quantity),
    );
    log(
      `subscription ${String(s.id)}: status ${String(s.status)}, prices [${items.join(", ")}], quantity [${qty.join(", ")}], created ${iso(s.created)}, canceled_at ${iso(s.canceled_at)}, cancel_at_period_end ${String(s.cancel_at_period_end)}, metadata.tier ${String((s.metadata as Obj | undefined)?.tier ?? null)}`,
    );
  }
  const c = await call("GET", `/v1/customers/${cus}`);
  log(`customer balance: ${String(c.balance)} ${String(c.currency ?? "")}`);
  const invs = await call("GET", `/v1/invoices?customer=${cus}&limit=5`);
  for (const i of (invs.data as Obj[] | undefined) ?? [])
    log(
      `invoice ${String(i.id)}: status ${String(i.status)}, total ${String(i.total)}, amount_paid ${String(i.amount_paid)}, starting_balance ${String(i.starting_balance)}, ending_balance ${String(i.ending_balance)}, billing_reason ${String(i.billing_reason)}`,
    );
  let evs: Obj;
  try {
    evs = await call("GET", "/v1/events?limit=100");
  } catch (e) {
    if (e instanceof Refused && /: 403 /.test(e.message)) {
      log("events: not readable with this key (needs Events read); skipped");
      return;
    }
    throw e;
  }
  const mine = ((evs.data as Obj[] | undefined) ?? [])
    .filter((e) => {
      const o = ((e.data as Obj | undefined)?.object ?? {}) as Obj;
      return o.customer === cus || o.id === cus;
    })
    .slice(0, 15);
  for (const e of mine)
    log(
      `event ${String(e.type)} ${iso(e.created)} pending_webhooks ${String(e.pending_webhooks)}`,
    );
  if (mine.length === 0) log("no matching event in the account's last 100");
}

export async function advance(
  io: Io,
  call: ReturnType<typeof stripeClient>,
  install: string,
  scenario: SoloPriceScenario = SOLO_PRICE_SCENARIOS["current-monthly"],
): Promise<void> {
  const { db, log } = io;
  const row = await rowOf(db, install);
  if (!row?.customer || !row.clock || !row.subscription)
    throw new Refused(
      "the install has no clock customer and Solo trial subscription yet: list it in STAGING_TEST_CLOCK_INSTALLS, deploy billing, and let it start its trial",
    );
  const customer = await call("GET", `/v1/customers/${row.customer}`);
  if (customer.test_clock !== row.clock)
    throw new Refused("the customer is not on the install's test clock");
  const sub0 = await call("GET", `/v1/subscriptions/${row.subscription}`);
  if (sub0.status !== "trialing")
    throw new Refused(
      `the subscription is ${String(sub0.status)}, not trialing`,
    );
  const trialEnd = num(sub0, "trial_end");
  const clock0 = await call("GET", `/v1/test_helpers/test_clocks/${row.clock}`);
  const target = trialEnd + HOUR_S;
  if (num(clock0, "frozen_time") >= target)
    throw new Refused("the clock is already past the trial end");

  // A card for the first charge.
  const pm = await call("POST", "/v1/payment_methods/pm_card_visa/attach", {
    customer: row.customer,
  });
  await call("POST", `/v1/customers/${row.customer}`, {
    "invoice_settings[default_payment_method]": str(pm, "id"),
  });
  log("card attached and set as default");

  await call("POST", `/v1/test_helpers/test_clocks/${row.clock}/advance`, {
    frozen_time: String(target),
  });
  const deadline = io.now() + POLL_TIMEOUT_MS;
  for (;;) {
    const c = await call("GET", `/v1/test_helpers/test_clocks/${row.clock}`);
    if (c.status === "ready") break;
    if (c.status !== "advancing")
      throw new Refused(`the clock is ${String(c.status)}`);
    if (io.now() >= deadline)
      throw new Refused("the clock did not become ready in time");
    await io.sleep(POLL_MS);
  }
  log("clock ready");

  const sub = await call(
    "GET",
    `/v1/subscriptions/${row.subscription}?expand[]=latest_invoice`,
  );
  const inv = sub.latest_invoice as Obj | null;
  if (!inv || typeof inv !== "object")
    throw new Refused("the subscription has no invoice after the trial");
  const item = (sub.items as { data?: Obj[] } | undefined)?.data?.[0];
  const price = (item?.price ?? {}) as Obj;
  // The webhooks move the tiers row; give them a moment to land.
  let tier = await tierView(db, install);
  const until = io.now() + TIER_TIMEOUT_MS;
  while (tier?.solo_status !== "active" && io.now() < until) {
    await io.sleep(POLL_MS);
    tier = await tierView(db, install);
  }
  log(`subscription.status: ${String(sub.status)}`);
  log(`invoice.id: ${String(inv.id)}`);
  log(`invoice.amount_paid: ${String(inv.amount_paid)}`);
  log(`invoice.status: ${String(inv.status)}`);
  log(`invoice.currency: ${String(inv.currency)}`);
  const interval = (price.recurring as Obj | undefined)?.interval;
  log(
    `solo price: ${String(price.id)} unit_amount ${String(price.unit_amount)} ${String(price.currency)} per ${String(interval)}`,
  );
  log(`tier row (the /tier answer): ${JSON.stringify(tier)}`);
  const ok =
    sub.status === "active" &&
    inv.status === "paid" &&
    inv.amount_paid === scenario.amountCents &&
    inv.amount_paid === price.unit_amount &&
    interval === scenario.interval;
  log(
    ok
      ? `PROOF OK: trial ended, $${(scenario.amountCents / 100).toFixed(2)} Solo (${scenario.mode}) charge paid`
      : "PROOF FAILED",
  );
  if (!ok) throw new Refused("the proof did not hold");
}

export async function cleanup(
  io: Io,
  call: ReturnType<typeof stripeClient>,
  install: string,
): Promise<void> {
  const { db, log } = io;
  const row = await rowOf(db, install);
  // Never reset a row that is not a clock install's: it may be a real staging
  // install's customer map. No row at all is only the orphan-clock sweep.
  if (row && !row.clock)
    throw new Refused(
      "the install's billing row has no test clock: it is not a clock install, refusing to reset it",
    );
  const ids = new Set<string>();
  if (row?.clock) ids.add(row.clock);
  // Orphans too: a clock named for the install whose row never stored it
  // (a lost concurrent start). The list is paged.
  let after = "";
  for (;;) {
    const page = await call(
      "GET",
      `/v1/test_helpers/test_clocks?limit=100${after ? `&starting_after=${after}` : ""}`,
    );
    const data = (page.data as Obj[] | undefined) ?? [];
    for (const c of data)
      if (c.name === install && typeof c.id === "string") ids.add(c.id);
    const last = data.at(-1)?.id;
    if (page.has_more !== true || typeof last !== "string") break;
    after = last;
  }
  for (const id of ids) {
    try {
      await call("DELETE", `/v1/test_helpers/test_clocks/${id}`);
      log("clock deleted");
    } catch (e) {
      // Already gone is fine; anything else stops before the rows reset.
      if (!(e instanceof Refused && /: 404 /.test(e.message))) throw e;
      log("clock already gone");
    }
  }
  if (ids.size === 0) log("no clock found");
  if (!row) {
    log("no billing row: swept clocks only");
    return;
  }
  // Customer map and tiers row go together: the next trial start makes a
  // fresh clock and customer. (There is no billing route for this.)
  await db.all("DELETE FROM tiers WHERE install_id = ?1", [install]);
  log("billing rows reset");
}

if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const fail = (msg: string): never => {
    console.error(`staging-solo-clock: ${msg}`);
    process.exit(1);
  };
  const e = process.env;
  const install = e.INSTALL_ID ?? "";
  const action = e.ACTION ?? "";
  if (!INSTALL.test(install)) fail("INSTALL_ID is not an install id");
  if (action !== "advance" && action !== "cleanup" && action !== "inspect")
    fail("ACTION is advance, cleanup or inspect");
  if (!e.CLOUDFLARE_API_TOKEN) fail("CLOUDFLARE_API_TOKEN is required");
  if (!/^[0-9a-f]{32}$/.test(e.CLOUDFLARE_ACCOUNT_ID ?? ""))
    fail("CLOUDFLARE_ACCOUNT_ID must be 32 hex");
  if (
    !/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(e.BILLING_DB_ID ?? "")
  )
    fail("BILLING_DB_ID must be a uuid");
  try {
    const io: Io = {
      fetch,
      db: d1({
        token: e.CLOUDFLARE_API_TOKEN as string,
        accountId: e.CLOUDFLARE_ACCOUNT_ID as string,
        databaseId: e.BILLING_DB_ID as string,
      }),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      log: (s) => console.log(`staging-solo-clock: ${s}`),
    };
    const call = stripeClient(
      e.STRIPE_SECRET_KEY ?? "",
      action === "inspect" ? getOnly(fetch) : fetch,
    );
    const flagIdx = process.argv.indexOf("--scenario");
    const scenarioArg =
      flagIdx !== -1 ? process.argv[flagIdx + 1] : e.SOLO_PRICE_MODE;
    const scenario = parseSoloPriceScenario(scenarioArg);
    if (action === "inspect") await inspect(io, call, install);
    else if (action === "advance") await advance(io, call, install, scenario);
    else await cleanup(io, call, install);
  } catch (err) {
    fail(err instanceof Refused ? err.message : "failed");
  }
}
