#!/usr/bin/env node
// #2580 done-when (staging, Stripe test mode only): proves per-member billing
// on a Team subscription with a Stripe test clock. The install must be in
// billing's STAGING_TEST_CLOCK_INSTALLS and already have its clock customer
// (billing made it: a /checkout or trial start on a listed install).
// Runs only in CI (.github/workflows/staging-member-clock.yml); the Stripe
// key never touches a laptop.
//
//   subscribe  attach pm_card_visa as the default card and create a Team
//              subscription (INTERVAL month or year) on the clock customer,
//              quantity max(1, the install's last /seats count), as Checkout
//              would (metadata tier=team), marked metadata proof=2580.
//   advance    advance the clock DAYS days, or with no DAYS to the live proof
//              subscription's period end + 1h (its renewal); wait for the
//              clock, then print what inspect prints.
//   cancel     cancel the live proof subscription at once (no proration).
//   inspect    read-only (GET to Stripe, SELECT to D1): the tiers and seats
//              rows, the clock, the subscriptions, balance, the last
//              invoices with billing_reason and every line (proration or
//              not), and the pending invoice items.
// Cleanup is staging-solo-clock's (it deletes the clock and the tiers row).
//
// Env: INSTALL_ID, ACTION, INTERVAL (subscribe), DAYS (advance, optional),
// STRIPE_SECRET_KEY (test key only), STRIPE_PRICE_TEAM,
// STRIPE_PRICE_TEAM_YEARLY, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID,
// BILLING_DB_ID. Secrets are never printed.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Db, d1, Refused } from "./platform-db.ts";
import {
  getOnly,
  POLL_MS,
  POLL_TIMEOUT_MS,
  selectOnly,
  stripeClient,
} from "./staging-solo-clock.ts";

export { getOnly, Refused, selectOnly, stripeClient };

const INSTALL = /^i[a-z0-9]{11}$/;
const PRICE = /^price_[A-Za-z0-9]+$/;
/** Marks the subscriptions this script makes (and the only ones it touches). */
export const PROOF = "2580";
const HOUR_S = 3600;
const DAY_S = 86_400;
export const MAX_DAYS = 400;
const LIVE = new Set([
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "incomplete",
]);
export const ACTIONS = ["subscribe", "advance", "cancel", "inspect"] as const;

export interface Io {
  db: Db;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (s: string) => void;
}

type Obj = Record<string, unknown>;
type Call = ReturnType<typeof stripeClient>;

export interface Input {
  install: string;
  action: string;
  interval?: string;
  days?: string;
  priceTeam: string;
  priceTeamYearly: string;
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
const iso = (v: unknown) =>
  typeof v === "number" ? new Date(v * 1000).toISOString() : String(v ?? null);
const items = (s: Obj): Obj[] =>
  (s.items as { data?: Obj[] } | undefined)?.data ?? [];

interface Row {
  customer: string;
  clock: string;
}

/** The install's clock customer, checked against Stripe. */
async function clockRow(db: Db, call: Call, install: string): Promise<Row> {
  const r = (
    await db.all(
      "SELECT stripe_customer_id, stripe_test_clock_id FROM tiers WHERE install_id = ?1",
      [install],
    )
  )[0];
  const customer = r?.stripe_customer_id;
  const clock = r?.stripe_test_clock_id;
  if (typeof customer !== "string" || !customer)
    throw new Refused("the install has no Stripe customer yet");
  if (typeof clock !== "string" || !clock)
    throw new Refused(
      "the install's customer is not on a test clock: list it in STAGING_TEST_CLOCK_INSTALLS first",
    );
  const c = await call("GET", `/v1/customers/${customer}`);
  if (c.test_clock !== clock)
    throw new Refused("the customer is not on the install's test clock");
  return { customer, clock };
}

async function proofSubs(call: Call, customer: string): Promise<Obj[]> {
  const out = await call(
    "GET",
    `/v1/subscriptions?customer=${customer}&status=all&limit=100`,
  );
  return ((out.data as Obj[] | undefined) ?? []).filter(
    (s) => (s.metadata as Obj | undefined)?.proof === PROOF,
  );
}

const liveProof = async (call: Call, customer: string) =>
  (await proofSubs(call, customer)).find((s) => LIVE.has(String(s.status)));

/** A period bound: the subscription's own, else its first item's (newer API versions). */
const periodEnd = (s: Obj): number => {
  const v = s.current_period_end ?? items(s)[0]?.current_period_end;
  if (typeof v !== "number") throw new Refused("no current_period_end");
  return v;
};

export async function subscribe(io: Io, call: Call, i: Input): Promise<void> {
  if (i.interval !== "month" && i.interval !== "year")
    throw new Refused("INTERVAL is month or year");
  const price = i.interval === "month" ? i.priceTeam : i.priceTeamYearly;
  if (!PRICE.test(price)) throw new Refused("no Team price for that interval");
  const row = await clockRow(io.db, call, i.install);
  if (await liveProof(call, row.customer))
    throw new Refused("a live proof subscription exists: cancel it first");
  const seats = (
    await io.db.all("SELECT members FROM seats WHERE install_id = ?1", [
      i.install,
    ])
  )[0]?.members;
  const quantity = Math.max(1, typeof seats === "number" ? seats : 0);
  io.log(
    `members billing holds: ${typeof seats === "number" ? seats : "none"}; quantity ${quantity}`,
  );
  const clock = await call("GET", `/v1/test_helpers/test_clocks/${row.clock}`);
  const pm = await call("POST", "/v1/payment_methods/pm_card_visa/attach", {
    customer: row.customer,
  });
  const pmId = str(pm, "id");
  await call("POST", `/v1/customers/${row.customer}`, {
    "invoice_settings[default_payment_method]": pmId,
  });
  const sub = await call("POST", "/v1/subscriptions", {
    customer: row.customer,
    "items[0][price]": price,
    "items[0][quantity]": String(quantity),
    default_payment_method: pmId,
    "metadata[tier]": "team",
    "metadata[proof]": PROOF,
  });
  io.log(
    `subscribed ${str(sub, "id")} ${i.interval}ly, status ${String(sub.status)}, quantity ${quantity}, created ${iso(sub.created)} (clock ${iso(num(clock, "frozen_time"))})`,
  );
}

export async function advance(io: Io, call: Call, i: Input): Promise<void> {
  const row = await clockRow(io.db, call, i.install);
  const clock0 = await call("GET", `/v1/test_helpers/test_clocks/${row.clock}`);
  const from = num(clock0, "frozen_time");
  let target: number;
  if (i.days) {
    const d = Number(i.days);
    if (!Number.isInteger(d) || d < 1 || d > MAX_DAYS)
      throw new Refused(`DAYS is a whole number 1..${MAX_DAYS}`);
    target = from + d * DAY_S;
  } else {
    const live = await liveProof(call, row.customer);
    if (!live) throw new Refused("no live proof subscription to renew");
    target = periodEnd(live) + HOUR_S;
  }
  if (target <= from) throw new Refused("the clock is already past that");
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
  io.log(`clock advanced ${iso(from)} -> ${iso(target)}`);
}

export async function cancel(io: Io, call: Call, i: Input): Promise<void> {
  const row = await clockRow(io.db, call, i.install);
  const live = await liveProof(call, row.customer);
  if (!live) throw new Refused("no live proof subscription");
  const s = await call("DELETE", `/v1/subscriptions/${str(live, "id")}`);
  io.log(`cancelled ${str(s, "id")}: status ${String(s.status)}`);
}

/**
 * A line's proration flag in any of Stripe's shapes: the legacy top-level
 * `proration`, or the newer `parent.subscription_item_details` or
 * `parent.invoice_item_details`. An explicit false is kept; null only when no
 * shape has a boolean.
 */
export const proration = (l: Obj): boolean | null => {
  const parent = (l.parent ?? {}) as Obj;
  for (const v of [
    l.proration,
    (parent.subscription_item_details as Obj | undefined)?.proration,
    (parent.invoice_item_details as Obj | undefined)?.proration,
  ])
    if (typeof v === "boolean") return v;
  return null;
};

const lineText = (l: Obj) => {
  const p = (l.period ?? {}) as Obj;
  return `amount ${String(l.amount)}, quantity ${String(l.quantity ?? null)}, proration ${String(proration(l))}, period ${iso(p.start)}..${iso(p.end)}, "${String(l.description ?? "")}"`;
};

/** Every line of an invoice: the embedded page, then the line cursor (GET only). */
export async function invoiceLines(call: Call, inv: Obj): Promise<Obj[]> {
  const first = (inv.lines ?? {}) as { data?: Obj[]; has_more?: unknown };
  const out = [...(first.data ?? [])];
  let more = first.has_more === true;
  while (more) {
    const last = out.at(-1)?.id;
    if (typeof last !== "string") throw new Refused("no line id to page from");
    const page = await call(
      "GET",
      `/v1/invoices/${str(inv, "id")}/lines?limit=100&starting_after=${last}`,
    );
    out.push(...((page.data as Obj[] | undefined) ?? []));
    more = page.has_more === true;
  }
  return out;
}

export async function inspect(io: Io, call: Call, i: Input): Promise<void> {
  const db = selectOnly(io.db);
  const { log } = io;
  const tier = (
    await db.all(
      "SELECT tier, status, stripe_subscription_id, trial_ends_at FROM tiers WHERE install_id = ?1",
      [i.install],
    )
  )[0];
  log(`tier row: ${JSON.stringify(tier ?? null)}`);
  const seats = (
    await db.all(
      "SELECT members, applied_quantity, apply_outcome, per_member, jump_from, jump_to FROM seats WHERE install_id = ?1",
      [i.install],
    )
  )[0];
  log(`seats row: ${JSON.stringify(seats ?? null)}`);
  const row = await clockRow(db, call, i.install);
  const clock = await call("GET", `/v1/test_helpers/test_clocks/${row.clock}`);
  log(`clock: ${String(clock.status)} at ${iso(clock.frozen_time)}`);
  for (const s of await proofSubs(call, row.customer)) {
    const it = items(s)[0] ?? {};
    const p = (it.price ?? {}) as Obj;
    const start = s.current_period_start ?? it.current_period_start;
    log(
      `subscription ${String(s.id)}: status ${String(s.status)}, price ${String(p.id)} ${String(p.unit_amount)} per ${String((p.recurring as Obj | undefined)?.interval)}, quantity ${String(it.quantity)}, period ${iso(start)}..${iso(s.current_period_end ?? it.current_period_end)}, created ${iso(s.created)}`,
    );
  }
  const c = await call("GET", `/v1/customers/${row.customer}`);
  log(`customer balance: ${String(c.balance)}`);
  const invs = await call(
    "GET",
    `/v1/invoices?customer=${row.customer}&limit=10`,
  );
  for (const inv of (invs.data as Obj[] | undefined) ?? []) {
    log(
      `invoice ${String(inv.id)}: billing_reason ${String(inv.billing_reason)}, status ${String(inv.status)}, total ${String(inv.total)}, amount_paid ${String(inv.amount_paid)}, starting_balance ${String(inv.starting_balance)}, created ${iso(inv.created)}`,
    );
    for (const l of await invoiceLines(call, inv)) log(`  line ${lineText(l)}`);
  }
  const pending = await call(
    "GET",
    `/v1/invoiceitems?customer=${row.customer}&pending=true&limit=100`,
  );
  const pi = (pending.data as Obj[] | undefined) ?? [];
  for (const l of pi) log(`pending item ${lineText(l)}`);
  if (pi.length === 0) log("no pending invoice items");
}

export async function run(io: Io, call: Call, i: Input): Promise<void> {
  if (!INSTALL.test(i.install))
    throw new Refused("INSTALL_ID is not an install id");
  if (i.action === "subscribe") await subscribe(io, call, i);
  else if (i.action === "advance") await advance(io, call, i);
  else if (i.action === "cancel") await cancel(io, call, i);
  else if (i.action !== "inspect")
    throw new Refused(`ACTION is ${ACTIONS.join(", ")}`);
  // Every action ends with the read-back.
  await inspect(io, call, i);
}

if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const fail = (msg: string): never => {
    console.error(`staging-member-clock: ${msg}`);
    process.exit(1);
  };
  const e = process.env;
  if (!e.CLOUDFLARE_API_TOKEN) fail("CLOUDFLARE_API_TOKEN is required");
  if (!/^[0-9a-f]{32}$/.test(e.CLOUDFLARE_ACCOUNT_ID ?? ""))
    fail("CLOUDFLARE_ACCOUNT_ID must be 32 hex");
  if (
    !/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(e.BILLING_DB_ID ?? "")
  )
    fail("BILLING_DB_ID must be a uuid");
  try {
    const staging = JSON.parse(
      readFileSync(
        new URL("../../.github/hosted/staging.json", import.meta.url),
        "utf8",
      ),
    ) as Obj;
    const priceTeam = e.STRIPE_PRICE_TEAM ?? "";
    const priceTeamYearly = e.STRIPE_PRICE_TEAM_YEARLY ?? "";
    if (
      priceTeam !== staging.stripe_price_team ||
      priceTeamYearly !== staging.stripe_price_team_yearly
    )
      throw new Refused("the Team prices are not staging's");
    const action = e.ACTION ?? "";
    const io: Io = {
      db: d1({
        token: e.CLOUDFLARE_API_TOKEN as string,
        accountId: e.CLOUDFLARE_ACCOUNT_ID as string,
        databaseId: e.BILLING_DB_ID as string,
      }),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      log: (s) => console.log(`staging-member-clock: ${s}`),
    };
    await run(
      io,
      stripeClient(
        e.STRIPE_SECRET_KEY ?? "",
        action === "inspect" ? getOnly(fetch) : fetch,
      ),
      {
        install: e.INSTALL_ID ?? "",
        action,
        interval: e.INTERVAL ?? "",
        days: e.DAYS ?? "",
        priceTeam,
        priceTeamYearly,
      },
    );
  } catch (err) {
    fail(err instanceof Refused ? err.message : "failed");
  }
}
