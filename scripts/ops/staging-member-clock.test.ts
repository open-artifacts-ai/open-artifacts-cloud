import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  getOnly,
  type Input,
  type Io,
  invoiceLines,
  proration,
  Refused,
  run,
  stripeClient,
} from "./staging-member-clock.ts";

const KEY = "sk_test_FAKEfakeFAKEfake0123";
const A = "iabc123def45";
const NOW = 1_800_000_000;
const END = NOW + 30 * 86_400;

type Call = { method: string; path: string; form: Record<string, string> };

function world(
  over: {
    clock?: string | null;
    customerClock?: string;
    subs?: Record<string, unknown>[];
    members?: number | null;
    clockStatus?: string[];
  } = {},
) {
  const calls: Call[] = [];
  const sql: string[] = [];
  const lines: string[] = [];
  const statuses = over.clockStatus ?? ["advancing", "ready"];
  let polls = -1;
  const f = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const method = String(init.method);
    const form = Object.fromEntries(
      new URLSearchParams(String(init.body ?? "")),
    );
    calls.push({ method, path, form });
    const j = (o: unknown) => Response.json(o);
    if (path === "/v1/customers/cus_1" && method === "GET")
      return j({
        id: "cus_1",
        test_clock: over.customerClock ?? "clock_1",
        balance: -500,
      });
    if (path.startsWith("/v1/subscriptions?customer=cus_1"))
      return j({ data: over.subs ?? [] });
    if (path === "/v1/test_helpers/test_clocks/clock_1") {
      if (polls < 0) return j({ status: "ready", frozen_time: NOW });
      return j({
        status: statuses[Math.min(polls++, statuses.length - 1)],
        frozen_time: NOW,
      });
    }
    if (path.endsWith("/advance")) {
      polls = 0;
      return j({ status: "advancing" });
    }
    if (path.endsWith("/attach")) return j({ id: "pm_9" });
    if (path === "/v1/subscriptions" && method === "POST")
      return j({ id: "sub_9", status: "active", created: NOW });
    if (path.startsWith("/v1/subscriptions/") && method === "DELETE")
      return j({ id: "sub_1", status: "canceled" });
    if (path.startsWith("/v1/invoices?"))
      return j({
        data: [
          {
            id: "in_1",
            billing_reason: "subscription_cycle",
            status: "paid",
            total: 2000,
            amount_paid: 2000,
            lines: {
              data: [
                {
                  amount: 500,
                  quantity: 1,
                  description: "Remaining time",
                  period: { start: NOW, end: END },
                  parent: { subscription_item_details: { proration: true } },
                },
              ],
            },
          },
        ],
      });
    if (path.startsWith("/v1/invoiceitems?")) return j({ data: [] });
    return j({});
  }) as unknown as typeof fetch;
  const io: Io = {
    db: {
      all: async (q: string) => {
        sql.push(q);
        if (q.includes("stripe_test_clock_id"))
          return [
            {
              stripe_customer_id: "cus_1",
              stripe_test_clock_id:
                over.clock === undefined ? "clock_1" : over.clock,
            },
          ];
        if (q.startsWith("SELECT members FROM seats"))
          return over.members === null ? [] : [{ members: over.members ?? 3 }];
        return [];
      },
      exec: async () => {},
    },
    sleep: async () => {},
    now: () => 0,
    log: (s) => lines.push(s),
  };
  return { f, io, calls, sql, lines };
}

const input = (o: Partial<Input>): Input => ({
  install: A,
  action: "inspect",
  priceTeam: "price_team",
  priceTeamYearly: "price_teamYear",
  ...o,
});

const LIVE = {
  id: "sub_1",
  status: "active",
  metadata: { proof: "2580" },
  items: { data: [{ quantity: 3, current_period_end: END }] },
};

describe("staging-member-clock", () => {
  it("subscribe: Team monthly at billing's member count, marked as the proof", async () => {
    const w = world({ members: 3 });
    await run(
      w.io,
      stripeClient(KEY, w.f),
      input({ action: "subscribe", interval: "month" }),
    );
    const sub = w.calls.find(
      (c) => c.path === "/v1/subscriptions" && c.method === "POST",
    );
    expect(sub?.form).toMatchObject({
      customer: "cus_1",
      "items[0][price]": "price_team",
      "items[0][quantity]": "3",
      "metadata[tier]": "team",
      "metadata[proof]": "2580",
    });
    expect(
      w.lines.some((l) => l.includes("billing_reason subscription_cycle")),
    ).toBe(true);
    expect(w.lines.some((l) => l.includes("proration true"))).toBe(true);
  });

  it("subscribe: yearly takes the yearly price; no seats row bills 1", async () => {
    const w = world({ members: null });
    await run(
      w.io,
      stripeClient(KEY, w.f),
      input({ action: "subscribe", interval: "year" }),
    );
    const sub = w.calls.find(
      (c) => c.path === "/v1/subscriptions" && c.method === "POST",
    );
    expect(sub?.form["items[0][price]"]).toBe("price_teamYear");
    expect(sub?.form["items[0][quantity]"]).toBe("1");
  });

  it("subscribe refuses a second live proof subscription", async () => {
    const w = world({ subs: [LIVE] });
    await expect(
      run(
        w.io,
        stripeClient(KEY, w.f),
        input({ action: "subscribe", interval: "month" }),
      ),
    ).rejects.toThrow(/cancel it first/);
    expect(w.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses an install whose customer is not on its clock", async () => {
    const w = world({ clock: null });
    await expect(
      run(
        w.io,
        stripeClient(KEY, w.f),
        input({ action: "subscribe", interval: "month" }),
      ),
    ).rejects.toThrow(/not on a test clock/);
    const v = world({ customerClock: "clock_other" });
    await expect(
      run(v.io, stripeClient(KEY, v.f), input({ action: "cancel" })),
    ).rejects.toThrow(/not on the install's test clock/);
  });

  it("advance with no days goes to the renewal + 1h and polls until ready", async () => {
    const w = world({
      subs: [LIVE],
      clockStatus: ["advancing", "advancing", "ready"],
    });
    await run(w.io, stripeClient(KEY, w.f), input({ action: "advance" }));
    const adv = w.calls.find((c) => c.path.endsWith("/advance"));
    expect(adv?.form.frozen_time).toBe(String(END + 3600));
  });

  it("advance by days; bad days refused before any write", async () => {
    const w = world();
    await run(
      w.io,
      stripeClient(KEY, w.f),
      input({ action: "advance", days: "10" }),
    );
    expect(
      w.calls.find((c) => c.path.endsWith("/advance"))?.form.frozen_time,
    ).toBe(String(NOW + 10 * 86_400));
    for (const days of ["0", "401", "1.5"]) {
      const v = world();
      await expect(
        run(v.io, stripeClient(KEY, v.f), input({ action: "advance", days })),
      ).rejects.toBeInstanceOf(Refused);
      expect(v.calls.some((c) => c.method === "POST")).toBe(false);
    }
  });

  it("cancel deletes only the live proof subscription", async () => {
    const other = { ...LIVE, id: "sub_x", metadata: {} };
    const w = world({ subs: [other, LIVE] });
    await run(w.io, stripeClient(KEY, w.f), input({ action: "cancel" }));
    const del = w.calls.filter((c) => c.method === "DELETE");
    expect(del.map((c) => c.path)).toEqual(["/v1/subscriptions/sub_1"]);
  });

  it("inspect is read-only on Stripe and D1", async () => {
    const w = world({ subs: [LIVE] });
    await run(w.io, stripeClient(KEY, getOnly(w.f)), input({}));
    expect(w.calls.every((c) => c.method === "GET")).toBe(true);
    expect(w.sql.every((q) => /^\s*SELECT\b/i.test(q))).toBe(true);
    expect(w.lines).toContain("customer balance: -500");
  });

  it("refuses a live key and a bad install id", () => {
    expect(() => stripeClient("sk_live_abcdefgh123", fetch)).toThrow(
      /test-mode/,
    );
    const w = world();
    return expect(
      run(w.io, stripeClient(KEY, w.f), input({ install: "nope" })),
    ).rejects.toThrow(/install id/);
  });
});

describe("staging-member-clock.yml", () => {
  // biome-ignore lint/suspicious/noExplicitAny: untyped workflow YAML
  const w: any = parse(
    readFileSync(
      join(
        import.meta.dirname,
        "../../.github/workflows/staging-member-clock.yml",
      ),
      "utf8",
    ),
  );
  it("is dispatch only, staging only, main only", () => {
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(w.on.workflow_dispatch.inputs)).toEqual([
      "install_id",
      "action",
      "interval",
      "days",
    ]);
    expect(w.permissions).toEqual({ contents: "read" });
    expect(w.jobs.clock.environment).toBe("hosted-staging-deploy");
    expect(w.jobs.clock.steps[0].run).toContain("refs/heads/main");
  });
});

describe("invoice lines", () => {
  it("follows the line cursor: a proration only on page two is printed", async () => {
    const paths: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      paths.push(
        `${String(init.method)} ${new URL(url).pathname}${new URL(url).search}`,
      );
      return Response.json({
        data: [
          {
            id: "il_3",
            amount: 250,
            parent: { subscription_item_details: { proration: true } },
          },
        ],
        has_more: false,
      });
    }) as unknown as typeof fetch;
    const inv = {
      id: "in_1",
      lines: { data: [{ id: "il_1" }, { id: "il_2" }], has_more: true },
    };
    const lines = await invoiceLines(stripeClient(KEY, getOnly(f)), inv);
    expect(lines.map((l) => l.id)).toEqual(["il_1", "il_2", "il_3"]);
    expect(proration(lines[2] as Record<string, unknown>)).toBe(true);
    expect(paths).toEqual([
      "GET /v1/invoices/in_1/lines?limit=100&starting_after=il_2",
    ]);
  });

  it("one page makes no extra call", async () => {
    const f = (async () => {
      throw new Error("no call expected");
    }) as unknown as typeof fetch;
    const lines = await invoiceLines(stripeClient(KEY, f), {
      id: "in_1",
      lines: { data: [{ id: "il_1" }], has_more: false },
    });
    expect(lines).toHaveLength(1);
  });

  it("reads every proration shape and keeps an explicit false", () => {
    expect(proration({ proration: false })).toBe(false);
    expect(
      proration({ parent: { subscription_item_details: { proration: true } } }),
    ).toBe(true);
    expect(
      proration({
        parent: { subscription_item_details: { proration: false } },
      }),
    ).toBe(false);
    expect(
      proration({ parent: { invoice_item_details: { proration: true } } }),
    ).toBe(true);
    expect(
      proration({ parent: { invoice_item_details: { proration: false } } }),
    ).toBe(false);
    expect(proration({})).toBe(null);
  });
});
