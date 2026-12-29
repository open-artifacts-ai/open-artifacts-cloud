import { describe, expect, it } from "vitest";
import {
  cancelSubscription,
  createAiTopupCheckoutSession,
  createCheckoutSession,
  createCustomer,
  createPortalSession,
  createSoloTrialSubscription,
  expireCheckoutSession,
  listCheckoutSessionsForCustomer,
  retrieveSubscription,
  SOLO_TRIAL_DAYS,
  StripeApiError,
  StripeConfigError,
  setSubscriptionQuantity,
} from "../src/index.js";

// Checkout and Portal against a fake fetch: no Stripe call leaves the test,
// and no real key exists anywhere (a made-up test-mode key).
const KEY = "sk_test_notarealkey0000";

type Seen = { url: string; init: RequestInit };
const fake = (answer: unknown, status = 200) => {
  const seen: Seen[] = [];
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return Response.json(answer, { status });
  }) as unknown as typeof fetch;
  return { seen, f };
};
const form = (s: Seen) =>
  Object.fromEntries(new URLSearchParams(String(s.init.body)));
const header = (s: Seen, h: string) => new Headers(s.init.headers).get(h);

const checkout = {
  customerId: "cus_Test1",
  priceId: "price_Team1",
  successUrl: "https://app.example.com/settings/billing?done=1",
  cancelUrl: "https://app.example.com/settings/billing",
  idempotencyKey: "checkout:iabc123def45:team:1",
  tier: "team" as const,
};

describe("createCheckoutSession", () => {
  it("one form POST with the Idempotency-Key; answers the id and URL", async () => {
    const { seen, f } = fake({
      id: "cs_test_1",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
    });
    expect(
      await createCheckoutSession(checkout, { secretKey: KEY, fetch: f }),
    ).toEqual({
      id: "cs_test_1",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
    });
    expect(seen).toHaveLength(1);
    const s = seen[0] as Seen;
    expect(s.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(header(s, "idempotency-key")).toBe(checkout.idempotencyKey);
    expect(header(s, "authorization")).toBe(`Bearer ${KEY}`);
    expect(form(s)).toEqual({
      mode: "subscription",
      customer: "cus_Test1",
      "line_items[0][price]": "price_Team1",
      "line_items[0][quantity]": "1",
      success_url: checkout.successUrl,
      cancel_url: checkout.cancelUrl,
      "metadata[tier]": "team",
      "subscription_data[metadata][tier]": "team",
    });
  });

  it("refuses live keys, bad ids and non-https URLs before any call", async () => {
    const { seen, f } = fake({});
    const bad = [
      [
        { ...checkout },
        { secretKey: "sk_live_abcdefghij", fetch: f },
        "secretKey",
      ],
      [
        { ...checkout },
        { secretKey: "rk_live_abcdefghij", fetch: f },
        "secretKey",
      ],
      [
        { ...checkout, successUrl: "http://app.example.com/" },
        { secretKey: KEY, fetch: f },
        "successUrl",
      ],
      [
        { ...checkout, cancelUrl: "javascript:alert(1)" },
        { secretKey: KEY, fetch: f },
        "cancelUrl",
      ],
      [
        { ...checkout, customerId: "cus_x&mode=payment" },
        { secretKey: KEY, fetch: f },
        "customerId",
      ],
      [
        { ...checkout, idempotencyKey: "short" },
        { secretKey: KEY, fetch: f },
        "idempotencyKey",
      ],
      [{ ...checkout, quantity: 0 }, { secretKey: KEY, fetch: f }, "quantity"],
      [
        { ...checkout, tier: "enterprise" as "team" },
        { secretKey: KEY, fetch: f },
        "tier",
      ],
    ] as const;
    for (const [input, cfg, field] of bad) {
      let e: unknown;
      try {
        await createCheckoutSession(input, cfg);
      } catch (x) {
        e = x;
      }
      expect(e).toBeInstanceOf(StripeConfigError);
      expect((e as StripeConfigError).field).toBe(field);
    }
    expect(seen).toEqual([]);
  });

  it("a Stripe error keeps its status and type only; a non-Stripe URL is refused", async () => {
    const err = fake(
      {
        error: {
          type: "invalid_request_error",
          message: "No such customer: cus_Test1",
        },
      },
      400,
    );
    const e = await createCheckoutSession(checkout, {
      secretKey: KEY,
      fetch: err.f,
    }).catch((x) => x);
    expect(e).toBeInstanceOf(StripeApiError);
    expect([e.status, e.type]).toEqual([400, "invalid_request_error"]);
    expect(String(e.message)).not.toContain("cus_Test1");
    const odd = fake({ id: "cs_test_1", url: "https://evil.example/pay" });
    await expect(
      createCheckoutSession(checkout, { secretKey: KEY, fetch: odd.f }),
    ).rejects.toBeInstanceOf(StripeApiError);
  });
});

describe("createPortalSession", () => {
  it("one form POST with the Idempotency-Key; answers the portal URL", async () => {
    const { seen, f } = fake({
      id: "bps_test_1",
      url: "https://billing.stripe.com/p/session/test_1",
    });
    const out = await createPortalSession(
      {
        customerId: "cus_Test1",
        returnUrl: "https://app.example.com/settings/billing",
        idempotencyKey: "portal:iabc123def45:1",
      },
      { secretKey: KEY, fetch: f },
    );
    expect(out.url).toBe("https://billing.stripe.com/p/session/test_1");
    const s = seen[0] as Seen;
    expect(s.url).toBe("https://api.stripe.com/v1/billing_portal/sessions");
    expect(header(s, "idempotency-key")).toBe("portal:iabc123def45:1");
    expect(form(s)).toEqual({
      customer: "cus_Test1",
      return_url: "https://app.example.com/settings/billing",
    });
  });
});

describe("createPortalSession configuration", () => {
  const base = {
    customerId: "cus_Test1",
    returnUrl: "https://app.example.com/settings/billing",
    idempotencyKey: "portal:iabc123def45:1",
  };
  it("passes a bpc_ configuration id when given", async () => {
    const { seen, f } = fake({
      id: "bps_1",
      url: "https://billing.stripe.com/p/session/test_1",
    });
    await createPortalSession(
      { ...base, configuration: "bpc_1ABcd" },
      { secretKey: KEY, fetch: f },
    );
    expect(form(seen[0] as Seen)).toEqual({
      customer: "cus_Test1",
      return_url: "https://app.example.com/settings/billing",
      configuration: "bpc_1ABcd",
    });
  });
  it("omits it when unset or empty", async () => {
    for (const configuration of [undefined, ""]) {
      const { seen, f } = fake({
        id: "bps_1",
        url: "https://billing.stripe.com/p/session/test_1",
      });
      await createPortalSession(
        { ...base, configuration },
        { secretKey: KEY, fetch: f },
      );
      expect(form(seen[0] as Seen)).not.toHaveProperty("configuration");
    }
  });
  it("refuses a malformed id before any call", async () => {
    for (const configuration of ["pc_1", "bpc_", "bpc_1 2", "bpc_1&x=y"]) {
      const { seen, f } = fake({});
      let e: unknown;
      try {
        await createPortalSession(
          { ...base, configuration },
          { secretKey: KEY, fetch: f },
        );
      } catch (x) {
        e = x;
      }
      expect(e).toBeInstanceOf(StripeConfigError);
      expect((e as StripeConfigError).field).toBe("configuration");
      expect(seen).toHaveLength(0);
    }
  });
});

describe("createCustomer", () => {
  const input = {
    installId: "iabc123def45",
    idempotencyKey: "cust-iabc123def45",
  };

  it("one form POST with metadata[install_id] and the Idempotency-Key; answers the cus_ id only", async () => {
    const { seen, f } = fake({
      id: "cus_Test1",
      object: "customer",
      email: null,
      metadata: { install_id: "iabc123def45" },
    });
    expect(await createCustomer(input, { secretKey: KEY, fetch: f })).toEqual({
      id: "cus_Test1",
    });
    expect(seen).toHaveLength(1);
    const s = seen[0] as Seen;
    expect(s.url).toBe("https://api.stripe.com/v1/customers");
    expect(s.init.method).toBe("POST");
    expect(header(s, "idempotency-key")).toBe("cust-iabc123def45");
    expect(header(s, "authorization")).toBe(`Bearer ${KEY}`);
    expect(form(s)).toEqual({ "metadata[install_id]": "iabc123def45" });
  });

  it("includes email when provided", async () => {
    const { seen, f } = fake({
      id: "cus_Test2",
      object: "customer",
      email: "founder@acme.test",
      metadata: { install_id: "iabc123def45" },
    });
    expect(
      await createCustomer(
        { ...input, email: "founder@acme.test" },
        { secretKey: KEY, fetch: f },
      ),
    ).toEqual({ id: "cus_Test2" });
    expect(form(seen[0] as Seen)).toEqual({
      "metadata[install_id]": "iabc123def45",
      email: "founder@acme.test",
    });
  });

  it("refuses a live key, a bad install id or key before any call", async () => {
    const { seen, f } = fake({ id: "cus_Test1" });
    const bad = [
      [input, "sk_live_abcdefghij", "secretKey"],
      [input, "rk_live_abcdefghij", "secretKey"],
      [{ ...input, installId: "Iabc123def45" }, KEY, "installId"],
      [{ ...input, installId: "iabc123def4" }, KEY, "installId"],
      [{ ...input, installId: "iabc123def45&x=1" }, KEY, "installId"],
      [{ ...input, idempotencyKey: "short" }, KEY, "idempotencyKey"],
    ] as const;
    for (const [i, secretKey, field] of bad) {
      const e = await createCustomer(i, { secretKey, fetch: f }).catch(
        (x) => x,
      );
      expect(e).toBeInstanceOf(StripeConfigError);
      expect((e as StripeConfigError).field).toBe(field);
    }
    expect(seen).toEqual([]);
  });

  it("an answer without a cus_ id is bad_answer; a Stripe error keeps status and type only", async () => {
    for (const answer of [{ id: "acct_1" }, {}, { id: 7 }, ["cus_x"]]) {
      const e = await createCustomer(input, {
        secretKey: KEY,
        fetch: fake(answer).f,
      }).catch((x) => x);
      expect(e).toBeInstanceOf(StripeApiError);
      expect([e.status, e.type]).toEqual([200, "bad_answer"]);
    }
    const e = await createCustomer(input, {
      secretKey: KEY,
      fetch: fake(
        {
          error: {
            type: "idempotency_error",
            message: "Keys for idempotent requests ... iabc123def45",
          },
        },
        400,
      ).f,
    }).catch((x) => x);
    expect(e).toBeInstanceOf(StripeApiError);
    expect([e.status, e.type]).toEqual([400, "idempotency_error"]);
    expect(String(e.message)).toBe("stripe 400 idempotency_error");
  });
});

describe("Solo (#1568)", () => {
  it("a Solo Checkout is a plain subscription session tagged tier solo", async () => {
    const { seen, f } = fake({
      id: "cs_test_9",
      url: "https://checkout.stripe.com/c/pay/cs_test_9",
    });
    await createCheckoutSession(
      { ...checkout, tier: "solo", priceId: "price_Solo1" },
      { secretKey: KEY, fetch: f },
    );
    const body = form(seen[0] as Seen);
    expect(body["line_items[0][price]"]).toBe("price_Solo1");
    expect(body["metadata[tier]"]).toBe("solo");
    expect(body["subscription_data[metadata][tier]"]).toBe("solo");
    expect(body["line_items[0][quantity]"]).toBe("1");
    // No trial through Checkout: the no-card trial is made through the API.
    expect(Object.keys(body).filter((k) => /trial/.test(k))).toEqual([]);
  });

  const trial = {
    customerId: "cus_Test1",
    priceId: "price_SoloM1",
    idempotencyKey: "solo-trial-iabc123def45",
  };

  it("the no-card trial: 30 days, canceled if no card is added, keyed, tagged solo", async () => {
    const { seen, f } = fake({ id: "sub_Test1", object: "subscription" });
    expect(
      await createSoloTrialSubscription(trial, { secretKey: KEY, fetch: f }),
    ).toEqual({ id: "sub_Test1" });
    expect(SOLO_TRIAL_DAYS).toBe(30);
    expect(seen).toHaveLength(1);
    const s = seen[0] as Seen;
    expect(s.url).toBe("https://api.stripe.com/v1/subscriptions");
    expect(s.init.method).toBe("POST");
    expect(header(s, "idempotency-key")).toBe(trial.idempotencyKey);
    expect(header(s, "authorization")).toBe(`Bearer ${KEY}`);
    expect(form(s)).toEqual({
      customer: "cus_Test1",
      "items[0][price]": "price_SoloM1",
      trial_period_days: "30",
      "trial_settings[end_behavior][missing_payment_method]": "cancel",
      "metadata[tier]": "solo",
    });
  });

  it("refuses a live key, a bad customer, price or key before any call", async () => {
    const { seen, f } = fake({ id: "sub_Test1" });
    const bad = [
      [trial, "sk_live_abcdefghij", "secretKey"],
      [trial, "rk_live_abcdefghij", "secretKey"],
      [
        { ...trial, customerId: "cus_x&trial_period_days=0" },
        KEY,
        "customerId",
      ],
      [{ ...trial, priceId: "prod_1" }, KEY, "priceId"],
      [{ ...trial, priceId: "price_1&x=1" }, KEY, "priceId"],
      [{ ...trial, idempotencyKey: "short" }, KEY, "idempotencyKey"],
    ] as const;
    for (const [i, secretKey, field] of bad) {
      const e = await createSoloTrialSubscription(i, {
        secretKey,
        fetch: f,
      }).catch((x) => x);
      expect(e).toBeInstanceOf(StripeConfigError);
      expect((e as StripeConfigError).field).toBe(field);
    }
    expect(seen).toEqual([]);
  });

  it("an answer without a sub_ id is bad_answer; a Stripe error keeps status and type only", async () => {
    for (const answer of [{ id: "cus_1" }, {}, { id: 7 }]) {
      const e = await createSoloTrialSubscription(trial, {
        secretKey: KEY,
        fetch: fake(answer).f,
      }).catch((x) => x);
      expect(e).toBeInstanceOf(StripeApiError);
      expect([e.status, e.type]).toEqual([200, "bad_answer"]);
    }
    const e = await createSoloTrialSubscription(trial, {
      secretKey: KEY,
      fetch: fake(
        { error: { type: "invalid_request_error", message: "cus_Test1" } },
        400,
      ).f,
    }).catch((x) => x);
    expect([e.status, e.type, String(e.message)]).toEqual([
      400,
      "invalid_request_error",
      "stripe 400 invalid_request_error",
    ]);
  });
});

describe("cancelSubscription (#1568)", () => {
  const calls: {
    method: string;
    url: string;
    auth: string | null;
    body: unknown;
  }[] = [];
  /** A fetch that answers per method: the subscription's state, then the delete. */
  const stripe = (o: {
    get?: [unknown, number?];
    del?: [unknown, number?];
  }) => {
    calls.length = 0;
    return (async (url: string, init: RequestInit) => {
      const method = String(init.method);
      calls.push({
        method,
        url,
        auth: new Headers(init.headers).get("authorization"),
        body: init.body,
      });
      const [b, st] = (method === "GET" ? o.get : o.del) ?? [{ id: "sub_X1" }];
      return Response.json(b, { status: st ?? 200 });
    }) as unknown as typeof fetch;
  };

  it("reads the subscription, then cancels it: the DELETE carries invoice_now and prorate in the query string, no body", async () => {
    const f = stripe({ get: [{ id: "sub_Old1", status: "active" }] });
    expect(
      await cancelSubscription(
        { subscriptionId: "sub_Old1" },
        { secretKey: KEY, fetch: f },
      ),
    ).toEqual({ id: "sub_Old1" });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", "https://api.stripe.com/v1/subscriptions/sub_Old1"],
      [
        "DELETE",
        "https://api.stripe.com/v1/subscriptions/sub_Old1?invoice_now=true&prorate=true",
      ],
    ]);
    for (const c of calls) {
      expect(c.auth).toBe(`Bearer ${KEY}`);
      expect(c.body).toBeUndefined();
    }
  });

  it("only an active subscription is prorated: trialing (nothing paid to credit) and past_due (delinquent) are cancelled plain", async () => {
    for (const [status, query] of [
      ["active", "?invoice_now=true&prorate=true"],
      ["trialing", ""],
      ["past_due", ""],
      ["unpaid", ""],
      ["paused", ""],
    ] as const) {
      const f = stripe({
        get: [{ id: "sub_Old1", status }],
        del: [{ id: "sub_Old1", status: "canceled" }],
      });
      expect(
        await cancelSubscription(
          { subscriptionId: "sub_Old1" },
          { secretKey: KEY, fetch: f },
        ),
      ).toEqual({ id: "sub_Old1" });
      expect(
        calls.map((c) => c.url),
        status,
      ).toEqual([
        "https://api.stripe.com/v1/subscriptions/sub_Old1",
        `https://api.stripe.com/v1/subscriptions/sub_Old1${query}`,
      ]);
    }
  });

  it("a repeat for an already-canceled subscription makes no DELETE (no second credit)", async () => {
    for (let i = 0; i < 2; i++)
      await cancelSubscription(
        { subscriptionId: "sub_Old1" },
        {
          secretKey: KEY,
          fetch: stripe({ get: [{ id: "sub_Old1", status: "canceled" }] }),
        },
      );
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("already canceled, or gone (404 on either call): done, and no second delete", async () => {
    await cancelSubscription(
      { subscriptionId: "sub_Old1" },
      {
        secretKey: KEY,
        fetch: stripe({ get: [{ id: "sub_Old1", status: "canceled" }] }),
      },
    );
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    await cancelSubscription(
      { subscriptionId: "sub_Old1" },
      {
        secretKey: KEY,
        fetch: stripe({
          get: [{ error: { type: "invalid_request_error" } }, 404],
        }),
      },
    );
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    await cancelSubscription(
      { subscriptionId: "sub_Old1" },
      {
        secretKey: KEY,
        fetch: stripe({
          get: [{ id: "sub_Old1", status: "active" }],
          del: [{ error: { type: "invalid_request_error" } }, 404],
        }),
      },
    );
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
  });

  it("an incomplete_expired subscription is done too: it can't be cancelled and bills nothing", async () => {
    await cancelSubscription(
      { subscriptionId: "sub_Old1" },
      {
        secretKey: KEY,
        fetch: stripe({
          get: [{ id: "sub_Old1", status: "incomplete_expired" }],
        }),
      },
    );
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("another Stripe error keeps status and type only", async () => {
    const e = await cancelSubscription(
      { subscriptionId: "sub_Old1" },
      {
        secretKey: KEY,
        fetch: stripe({
          get: [{ id: "sub_Old1", status: "active" }],
          del: [
            { error: { type: "api_error", message: "sub_Old1 cus_1" } },
            500,
          ],
        }),
      },
    ).catch((x) => x);
    expect([e.status, e.type, String(e.message)]).toEqual([
      500,
      "api_error",
      "stripe 500 api_error",
    ]);
  });

  it("refuses a live key or a bad id before any call", async () => {
    const f = stripe({});
    for (const [id, key, field] of [
      ["sub_Old1", "sk_live_abcdefghij", "secretKey"],
      ["sub_Old1", "rk_live_abcdefghij", "secretKey"],
      ["sub_Old1/../x", KEY, "subscriptionId"],
      ["cus_1", KEY, "subscriptionId"],
    ] as const) {
      const e = await cancelSubscription(
        { subscriptionId: id },
        { secretKey: key, fetch: f },
      ).catch((x) => x);
      expect(e).toBeInstanceOf(StripeConfigError);
      expect((e as StripeConfigError).field).toBe(field);
    }
    expect(calls).toEqual([]);
  });
});

describe("createCheckoutSession trialEnd (#1568)", () => {
  const solo = { ...checkout, tier: "solo" as const, priceId: "price_Solo1" };
  const out = {
    id: "cs_test_1",
    url: "https://checkout.stripe.com/c/pay/cs_test_1",
  };

  it("trialEnd (epoch seconds) becomes subscription_data[trial_end]; collection stays at its default", async () => {
    const { seen, f } = fake(out);
    await createCheckoutSession(
      { ...solo, trialEnd: 1_800_000_000 },
      { secretKey: KEY, fetch: f },
    );
    const body = form(seen[0] as Seen);
    expect(body["subscription_data[trial_end]"]).toBe("1800000000");
    expect(
      Object.keys(body).filter((k) => /payment_method_collection/.test(k)),
    ).toEqual([]);
  });

  it("without it the session carries no trial at all", async () => {
    const { seen, f } = fake(out);
    await createCheckoutSession(solo, { secretKey: KEY, fetch: f });
    expect(
      Object.keys(form(seen[0] as Seen)).filter((k) => /trial/.test(k)),
    ).toEqual([]);
  });

  it("refuses a non-integer, zero, negative or non-finite trialEnd before any call", () => {
    const { seen, f } = fake(out);
    for (const trialEnd of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      let e: unknown;
      try {
        createCheckoutSession(
          { ...solo, trialEnd },
          { secretKey: KEY, fetch: f },
        );
      } catch (x) {
        e = x;
      }
      expect((e as StripeConfigError).field, String(trialEnd)).toBe("trialEnd");
    }
    expect(seen).toEqual([]);
  });
});

describe("expireCheckoutSession (#1568)", () => {
  const calls: { method: string; path: string; key: string | null }[] = [];
  const stripe = (o: {
    get?: [unknown, number?];
    post?: [unknown, number?];
  }) => {
    calls.length = 0;
    return (async (url: string, init: RequestInit) => {
      const method = String(init.method);
      calls.push({
        method,
        path: new URL(url).pathname,
        key: new Headers(init.headers).get("idempotency-key"),
      });
      const [b, st] = (method === "GET" ? o.get : o.post) ?? [
        { id: "cs_test_1" },
      ];
      return Response.json(b, { status: st ?? 200 });
    }) as unknown as typeof fetch;
  };
  const cfg = (f: typeof fetch) => ({ secretKey: KEY, fetch: f });

  it("reads the session; an open one is expired, with no Idempotency-Key (Stripe would replay a saved 500 for 24 hours)", async () => {
    await expireCheckoutSession(
      { sessionId: "cs_test_1" },
      cfg(stripe({ get: [{ id: "cs_test_1", status: "open" }] })),
    );
    expect(calls).toEqual([
      { method: "GET", path: "/v1/checkout/sessions/cs_test_1", key: null },
      {
        method: "POST",
        path: "/v1/checkout/sessions/cs_test_1/expire",
        key: null,
      },
    ]);
  });

  it("a session that is complete or expired already, or gone, is left alone", async () => {
    for (const status of ["complete", "expired"]) {
      await expireCheckoutSession(
        { sessionId: "cs_test_1" },
        cfg(stripe({ get: [{ id: "cs_test_1", status }] })),
      );
      expect(
        calls.map((c) => c.method),
        status,
      ).toEqual(["GET"]);
    }
    await expireCheckoutSession(
      { sessionId: "cs_test_1" },
      cfg(stripe({ get: [{ error: { type: "invalid_request_error" } }, 404] })),
    );
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("an expire that loses a race (400 or 404 after the read) is fine; any other error keeps status and type only", async () => {
    for (const st of [400, 404])
      await expireCheckoutSession(
        { sessionId: "cs_test_1" },
        cfg(
          stripe({
            get: [{ id: "cs_test_1", status: "open" }],
            post: [{ error: { type: "invalid_request_error" } }, st],
          }),
        ),
      );
    const e = await expireCheckoutSession(
      { sessionId: "cs_test_1" },
      cfg(
        stripe({
          get: [{ id: "cs_test_1", status: "open" }],
          post: [{ error: { type: "api_error", message: "cs_test_1" } }, 500],
        }),
      ),
    ).catch((x) => x);
    expect([e.status, e.type, String(e.message)]).toEqual([
      500,
      "api_error",
      "stripe 500 api_error",
    ]);
  });

  it("refuses a live key or a bad id before any call", async () => {
    const f = stripe({});
    for (const [id, key, field] of [
      ["cs_test_1", "sk_live_abcdefghij", "secretKey"],
      ["cs_test_1", "rk_live_abcdefghij", "secretKey"],
      ["cs_test_1/expire", KEY, "sessionId"],
      ["sub_1", KEY, "sessionId"],
    ] as const) {
      const e = await expireCheckoutSession(
        { sessionId: id },
        { secretKey: key, fetch: f },
      ).catch((x) => x);
      expect((e as StripeConfigError).field).toBe(field);
    }
    expect(calls).toEqual([]);
  });
});

describe("retrieveSubscription (#1568)", () => {
  const seen: { method: string; url: string; body: unknown }[] = [];
  const stripe = (b: unknown, st = 200) =>
    (async (url: string, init: RequestInit) => {
      seen.length = 0;
      seen.push({ method: String(init.method), url, body: init.body });
      return Response.json(b, { status: st });
    }) as unknown as typeof fetch;

  it("one GET; answers the id, status and Stripe's object", async () => {
    expect(
      await retrieveSubscription(
        { subscriptionId: "sub_Test1" },
        {
          secretKey: KEY,
          fetch: stripe({
            id: "sub_Test1",
            status: "past_due",
            customer: "cus_1",
            items: {},
          }),
        },
      ),
    ).toEqual({
      id: "sub_Test1",
      status: "past_due",
      subscription: {
        id: "sub_Test1",
        status: "past_due",
        customer: "cus_1",
        items: {},
      },
    });
    expect(seen).toEqual([
      {
        method: "GET",
        url: "https://api.stripe.com/v1/subscriptions/sub_Test1",
        body: undefined,
      },
    ]);
  });

  it("a 404 is status missing; another error keeps status and type only", async () => {
    expect(
      await retrieveSubscription(
        { subscriptionId: "sub_Test1" },
        {
          secretKey: KEY,
          fetch: stripe({ error: { type: "invalid_request_error" } }, 404),
        },
      ),
    ).toEqual({ id: "sub_Test1", status: "missing" });
    const e = await retrieveSubscription(
      { subscriptionId: "sub_Test1" },
      {
        secretKey: KEY,
        fetch: stripe(
          { error: { type: "api_error", message: "sub_Test1" } },
          500,
        ),
      },
    ).catch((x) => x);
    expect([e.status, e.type, String(e.message)]).toEqual([
      500,
      "api_error",
      "stripe 500 api_error",
    ]);
  });

  it("a live key, a bad id or an answer with no status is refused", async () => {
    for (const [id, key, field] of [
      ["sub_Test1", "sk_live_abcdefghij", "secretKey"],
      ["sub_1/../x", KEY, "subscriptionId"],
      ["cus_1", KEY, "subscriptionId"],
    ] as const) {
      const e = await retrieveSubscription(
        { subscriptionId: id },
        { secretKey: key, fetch: stripe({}) },
      ).catch((x) => x);
      expect((e as StripeConfigError).field).toBe(field);
    }
    const e = await retrieveSubscription(
      { subscriptionId: "sub_Test1" },
      { secretKey: KEY, fetch: stripe({ id: "sub_Test1" }) },
    ).catch((x) => x);
    expect([e.status, e.type]).toEqual([200, "bad_answer"]);
  });
});

describe("setSubscriptionQuantity (#2123)", () => {
  type Call = { method: string; url: string; init: RequestInit };
  const sub = (
    o: Record<string, unknown> = {},
    item: Record<string, unknown> = {},
  ) => ({
    id: "sub_Test1",
    status: "active",
    items: {
      data: [
        {
          id: "si_Item1",
          quantity: 1,
          price: { id: "price_Team1", recurring: { interval: "month" } },
          ...item,
        },
      ],
    },
    ...o,
  });
  const stripe = (get: unknown, getStatus = 200, postStatus = 200) => {
    const calls: Call[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ method: String(init.method), url, init });
      return init.method === "GET"
        ? Response.json(get, { status: getStatus })
        : Response.json(
            postStatus === 200 ? { id: "si_Item1" } : { error: { type: "x" } },
            { status: postStatus },
          );
    }) as unknown as typeof fetch;
    return { calls, f };
  };
  const input = {
    subscriptionId: "sub_Test1",
    quantity: 4,
    monthlyPriceIds: ["price_Team1"],
    idempotencyKey: "qty-iabc123def45-2026-10-4",
  };

  it("reads, then POSTs the item's quantity with proration_behavior none and the key", async () => {
    const { calls, f } = stripe(sub());
    expect(
      await setSubscriptionQuantity(input, { secretKey: KEY, fetch: f }),
    ).toEqual({
      outcome: "updated",
      previous: 1,
    });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", "https://api.stripe.com/v1/subscriptions/sub_Test1"],
      ["POST", "https://api.stripe.com/v1/subscription_items/si_Item1"],
    ]);
    const post = calls[1] as Call;
    expect(
      Object.fromEntries(new URLSearchParams(String(post.init.body))),
    ).toEqual({
      quantity: "4",
      proration_behavior: "none",
    });
    expect(new Headers(post.init.headers).get("idempotency-key")).toBe(
      input.idempotencyKey,
    );
  });

  it("an item already at the quantity is not written", async () => {
    const { calls, f } = stripe(sub({}, { quantity: 4 }));
    expect(
      await setSubscriptionQuantity(input, { secretKey: KEY, fetch: f }),
    ).toEqual({
      outcome: "unchanged",
      previous: 4,
    });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("a yearly, unlisted or multi-item subscription is not_monthly; canceled, trialing or gone is not_live; no write", async () => {
    const yearly = { id: "price_Team1", recurring: { interval: "year" } };
    for (const [answer, status, outcome] of [
      [sub({}, { price: yearly }), 200, "not_monthly"],
      [
        sub(
          {},
          { price: { id: "price_TeamY1", recurring: { interval: "year" } } },
        ),
        200,
        "not_monthly",
      ],
      [
        sub(
          {},
          { price: { id: "price_Other1", recurring: { interval: "month" } } },
        ),
        200,
        "not_monthly",
      ],
      [
        sub({ items: { data: [sub().items.data[0], sub().items.data[0]] } }),
        200,
        "not_monthly",
      ],
      [sub({ status: "canceled" }), 200, "not_live"],
      [sub({ status: "trialing" }), 200, "not_live"],
      [sub({ status: "incomplete" }), 200, "not_live"],
      [{ error: { type: "invalid_request_error" } }, 404, "not_live"],
    ] as const) {
      const { calls, f } = stripe(answer, status);
      expect(
        (await setSubscriptionQuantity(input, { secretKey: KEY, fetch: f }))
          .outcome,
      ).toBe(outcome);
      expect(calls.map((c) => c.method)).toEqual(["GET"]);
    }
  });

  it("refuses a bad quantity, id, price or key before any call; a Stripe error keeps status and type", async () => {
    const { calls, f } = stripe(sub());
    for (const [bad, field] of [
      [{ quantity: 0 }, "quantity"],
      [{ quantity: 10_001 }, "quantity"],
      [{ quantity: 1.5 }, "quantity"],
      [{ subscriptionId: "si_x" }, "subscriptionId"],
      [{ monthlyPriceIds: ["nope"] }, "monthlyPriceIds"],
      [{ idempotencyKey: "short" }, "idempotencyKey"],
    ] as const) {
      const e = await setSubscriptionQuantity(
        { ...input, ...bad },
        { secretKey: KEY, fetch: f },
      ).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(StripeConfigError);
      expect((e as StripeConfigError).field).toBe(field);
    }
    expect(calls).toEqual([]);
    for (const [g, p, status] of [
      [500, 200, 500],
      [200, 400, 400],
    ] as const) {
      const s = stripe(sub(), g, p);
      const e = await setSubscriptionQuantity(input, {
        secretKey: KEY,
        fetch: s.f,
      }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(StripeApiError);
      expect((e as StripeApiError).status).toBe(status);
    }
    const odd = stripe({ status: "active" });
    const e = await setSubscriptionQuantity(input, {
      secretKey: KEY,
      fetch: odd.f,
    }).catch((x: unknown) => x);
    expect((e as StripeApiError).type).toBe("bad_answer");
  });
});

// Live mode (prod only): the caller sets live: true from OA_ENV=prod. The key
// is a made-up one; a live key never appears in code.
describe("live mode (prod)", () => {
  const LIVE = "rk_live_notarealkey0000";
  const ok = { id: "cus_Test1" };
  const customer = {
    installId: "iabc123def45",
    idempotencyKey: "cust-iabc123def45",
  };
  it("accepts a restricted live key, and only that", async () => {
    const { seen, f } = fake(ok);
    await createCustomer(customer, { secretKey: LIVE, live: true, fetch: f });
    expect(seen).toHaveLength(1);
    expect(header(seen[0] as Seen, "authorization")).toBe(`Bearer ${LIVE}`);
  });
  it("refuses sk_live_ and a test key before any call", async () => {
    const { seen, f } = fake(ok);
    for (const secretKey of [
      "sk_live_notarealkey0000",
      KEY,
      "rk_test_notarealkey0000",
    ]) {
      const e = await createCustomer(customer, {
        secretKey,
        live: true,
        fetch: f,
      }).catch((x) => x);
      expect(e).toBeInstanceOf(StripeConfigError);
    }
    expect(seen).toEqual([]);
  });
  it("test mode (the default, staging) still refuses every live key", async () => {
    const { seen, f } = fake(ok);
    for (const live of [undefined, false]) {
      const e = await createCustomer(customer, {
        secretKey: LIVE,
        ...(live === undefined ? {} : { live }),
        fetch: f,
      }).catch((x) => x);
      expect(e).toBeInstanceOf(StripeConfigError);
    }
    expect(seen).toEqual([]);
  });
});

describe("Checkout line-item verification (#1089)", () => {
  it("createCheckoutSession expands line_items and verifies price, amount, currency, and quantity", async () => {
    const { seen, f } = fake({
      id: "cs_test_verified",
      url: "https://checkout.stripe.com/c/pay/cs_test_verified",
      line_items: {
        data: [
          {
            quantity: 2,
            price: { id: "price_Team1", unit_amount: 1000, currency: "usd" },
          },
        ],
      },
    });
    const out = await createCheckoutSession(
      {
        ...checkout,
        quantity: 2,
        expectedAmountCents: 1000,
        expectedCurrency: "usd",
      },
      { secretKey: KEY, fetch: f },
    );
    expect(out.id).toBe("cs_test_verified");
    expect(form(seen[0] as Seen)["expand[0]"]).toBe("line_items");

    // Missing or mismatched line_items fail closed with bad_answer.
    for (const badAnswer of [
      { id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" },
      {
        id: "cs_1",
        url: "https://checkout.stripe.com/c/pay/cs_1",
        line_items: { data: [] },
      },
      {
        id: "cs_1",
        url: "https://checkout.stripe.com/c/pay/cs_1",
        line_items: {
          data: [
            {
              quantity: 1,
              price: { id: "price_Team1", unit_amount: 100, currency: "usd" },
            },
          ],
        },
      },
      {
        id: "cs_1",
        url: "https://checkout.stripe.com/c/pay/cs_1",
        line_items: {
          data: [
            {
              quantity: 1,
              price: { id: "price_Other", unit_amount: 1000, currency: "usd" },
            },
          ],
        },
      },
      {
        id: "cs_1",
        url: "https://checkout.stripe.com/c/pay/cs_1",
        line_items: {
          data: [
            {
              quantity: 1,
              price: { id: "price_Team1", unit_amount: 1000, currency: "eur" },
            },
          ],
        },
      },
    ]) {
      const bad = fake(badAnswer);
      const err = await createCheckoutSession(
        { ...checkout, expectedAmountCents: 1000, expectedCurrency: "usd" },
        { secretKey: KEY, fetch: bad.f },
      ).catch((x) => x);
      expect(err).toBeInstanceOf(StripeApiError);
      expect((err as StripeApiError).type).toBe("bad_answer");
    }
  });

  it("createAiTopupCheckoutSession expands line_items and fails closed on mismatch", async () => {
    const base = {
      customerId: "cus_Test1",
      installId: "iabc123def45",
      priceId: "price_Top10",
      packUsd: 10 as const,
      creditMicroUsd: 7_500_000,
      scopeId: "workspace",
      successUrl: "https://app.example.com/settings/plan?ai_topup=done",
      cancelUrl: "https://app.example.com/settings/plan?ai_topup=cancel",
      idempotencyKey: "ai-topup-iabc123def45-10-1",
      expectedAmountCents: 1000,
      expectedCurrency: "usd",
    };
    const ok = fake({
      id: "cs_ai_1",
      url: "https://checkout.stripe.com/c/pay/cs_ai_1",
      line_items: {
        data: [
          {
            quantity: 1,
            price: { id: "price_Top10", unit_amount: 1000, currency: "usd" },
          },
        ],
      },
    });
    const out = await createAiTopupCheckoutSession(base, {
      secretKey: KEY,
      fetch: ok.f,
    });
    expect(out.id).toBe("cs_ai_1");
    expect(form(ok.seen[0] as Seen)["expand[0]"]).toBe("line_items");

    const bad = fake({
      id: "cs_ai_bad",
      url: "https://checkout.stripe.com/c/pay/cs_ai_bad",
      line_items: {
        data: [
          {
            quantity: 1,
            price: { id: "price_Top10", unit_amount: 500, currency: "usd" },
          },
        ],
      },
    });
    const err = await createAiTopupCheckoutSession(base, {
      secretKey: KEY,
      fetch: bad.f,
    }).catch((x) => x);
    expect(err).toBeInstanceOf(StripeApiError);
    expect((err as StripeApiError).type).toBe("bad_answer");
  });
});

describe("listCheckoutSessionsForCustomer", () => {
  it("lists sessions with has_more, rawCount, and empty for a customer and rejects invalid customerId, limit, or non-array data", async () => {
    const { seen, f } = fake({
      data: [{ id: "cs_test_1", status: "open" }],
      has_more: false,
    });
    const list = await listCheckoutSessionsForCustomer(
      { customerId: "cus_List1", limit: 10 },
      { secretKey: KEY, fetch: f },
    );
    expect(list).toEqual({
      data: [{ id: "cs_test_1", status: "open" }],
      has_more: false,
      rawCount: 1,
      empty: false,
    });
    expect(seen[0]?.url).toBe(
      "https://api.stripe.com/v1/checkout/sessions?customer=cus_List1&limit=10",
    );
    expect(seen[0]?.init.method).toBe("GET");

    const genuineEmpty = fake({ data: [], has_more: false });
    expect(
      await listCheckoutSessionsForCustomer(
        { customerId: "cus_List1" },
        { secretKey: KEY, fetch: genuineEmpty.f },
      ),
    ).toEqual({ data: [], has_more: false, rawCount: 0, empty: true });

    const more = fake({ data: [], has_more: true });
    expect(
      await listCheckoutSessionsForCustomer(
        { customerId: "cus_List1" },
        { secretKey: KEY, fetch: more.f },
      ),
    ).toEqual({ data: [], has_more: true, rawCount: 0, empty: false });

    const missingHasMore = fake({ data: [] });
    expect(
      await listCheckoutSessionsForCustomer(
        { customerId: "cus_List1" },
        { secretKey: KEY, fetch: missingHasMore.f },
      ),
    ).toEqual({ data: [], has_more: null, rawCount: 0, empty: false });

    const nullEntry = fake({ data: [null], has_more: false });
    expect(
      await listCheckoutSessionsForCustomer(
        { customerId: "cus_List1" },
        { secretKey: KEY, fetch: nullEntry.f },
      ),
    ).toEqual({ data: [], has_more: false, rawCount: 1, empty: false });

    const missingId = fake({
      data: [{ customer: "cus_List1", status: "open" }],
      has_more: false,
    });
    expect(
      await listCheckoutSessionsForCustomer(
        { customerId: "cus_List1" },
        { secretKey: KEY, fetch: missingId.f },
      ),
    ).toEqual({ data: [], has_more: false, rawCount: 1, empty: false });

    const emptyId = fake({
      data: [{ id: "   ", customer: "cus_List1", status: "open" }],
      has_more: false,
    });
    expect(
      await listCheckoutSessionsForCustomer(
        { customerId: "cus_List1" },
        { secretKey: KEY, fetch: emptyId.f },
      ),
    ).toEqual({ data: [], has_more: false, rawCount: 1, empty: false });

    for (const bad of [
      { customerId: "not_a_cus" },
      { customerId: "cus_List1", limit: 0 },
      { customerId: "cus_List1", limit: 101 },
    ]) {
      const e = await listCheckoutSessionsForCustomer(bad, {
        secretKey: KEY,
        fetch: f,
      }).catch((x) => x);
      expect(e).toBeInstanceOf(StripeConfigError);
    }

    const badBody = fake({ data: "not_an_array" });
    const apiErr = await listCheckoutSessionsForCustomer(
      { customerId: "cus_List1" },
      { secretKey: KEY, fetch: badBody.f },
    ).catch((x) => x);
    expect(apiErr).toBeInstanceOf(StripeApiError);
    expect((apiErr as StripeApiError).type).toBe("bad_answer");
  });
});
