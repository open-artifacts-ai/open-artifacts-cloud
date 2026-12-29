import { expect, type Page, test } from "@playwright/test";
import { SIGNUP_CSP, signupStatic } from "../src/signup/index.js";

// open-artifacts-cloud#1175 Slice 4: Playwright E2E for Phase 2 paid
// multi-workspace signup UI on signup.<app> matching Design of Record
// HT1D41UweK1f8uqv v4, plus flag-OFF parity and flag-outage ?paid_intent=
// reconciliation resilience.

const ORIGIN = "https://signup.test";

type WorkspaceRow = {
  installId: string;
  name: string;
  slug: string;
  host: string;
  status: "active" | "paused";
  owned: boolean;
  tier?: "solo" | "team" | "business" | null;
};

type PaidIntentResponse = {
  status?: number;
  body: Record<string, unknown>;
};

type CheckoutRequest = {
  body: Record<string, unknown>;
  csrf: string | null;
};

type Scenario = {
  paidMultiWorkspace?: boolean;
  workspaceChooser?: boolean;
  pinnedSignup?: boolean;
  canCreate?: boolean;
  trialEligible?: boolean;
  ownedCount?: number;
  me?: boolean;
  email?: string;
  urlQuery?: string;
  urlHash?: string;
  signupStage?: {
    stage: string;
    slug?: string;
    host?: string;
    installId?: string;
  };
  workspaces?: WorkspaceRow[];
  slugStatus?: (slug: string) => { status: string; slug?: string };
  checkoutHandler?: (
    req: CheckoutRequest,
  ) =>
    | { status: number; body: Record<string, unknown> }
    | Promise<{ status: number; body: Record<string, unknown> }>;
  checkoutRequests?: CheckoutRequest[];
  paidIntentHandler?: (
    intentId: string,
    callIndex: number,
  ) => PaidIntentResponse | Promise<PaidIntentResponse>;
  openBodies?: unknown[];
  holdOpen?: Promise<void>;
  onLogout?: () => void;
};

async function mount(page: Page, sc: Scenario): Promise<string[]> {
  const violations: string[] = [];
  let paidIntentCalls = 0;
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text()))
      violations.push(m.text());
  });
  await page.route("https://challenges.cloudflare.com/**", (r) =>
    r.fulfill({
      contentType: "text/javascript",
      body: `window.turnstile={render:function(_,o){queueMicrotask(function(){o.callback("tok-paid")});return 1},reset:function(){}};window.__oaTsLoaded&&window.__oaTsLoaded();`,
    }),
  );
  await page.route("https://checkout.stripe.com/**", (r) =>
    r.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><html><body><h1 id='checkout-stub'>Checkout</h1></body></html>",
    }),
  );
  await page.route("https://*.open-artifacts.app/**", (r) =>
    r.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><html><body><h1 id='ws-stub'>Workspace</h1></body></html>",
    }),
  );
  await page.route(`${ORIGIN}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    const s = signupStatic(new Request(req.url()), url.pathname);
    if (s)
      return route.fulfill({
        status: s.status,
        contentType: s.headers.get("content-type") ?? "text/plain",
        headers: { "content-security-policy": SIGNUP_CSP },
        body: Buffer.from(await s.arrayBuffer()),
      });
    if (url.pathname === "/api/v1/config")
      return json({
        open: true,
        appDomain: "open-artifacts.app",
        turnstileSiteKey: "1x00000000000000000000AA",
        billing: true,
        docsUrl: "https://docs.open-artifacts.com",
        githubUrl: "https://github.com/open-artifacts-ai/open-artifacts",
        providers: ["google"],
        workspaceChooser: sc.workspaceChooser ?? true,
        ...(sc.pinnedSignup ? { pinnedSignup: true } : {}),
        ...(sc.paidMultiWorkspace ? { paidMultiWorkspace: true } : {}),
      });
    if (url.pathname === "/api/v1/me")
      return sc.me !== false
        ? json({
            principal: "user",
            email: sc.email ?? "leo@acme.dev",
            csrf: "csrf-paid-1",
          })
        : json({ error: { code: "unauthorized" } }, 401);
    if (url.pathname === "/api/v1/signup")
      return json(sc.signupStage ?? { stage: "none" });
    if (url.pathname === "/api/v1/signup/workspaces") {
      if (sc.workspaceChooser === false)
        return json({ error: { code: "not_found" } }, 404);
      const workspaces = sc.workspaces ?? [];
      return json({
        workspaces,
        canCreate: sc.canCreate ?? true,
        ...(sc.paidMultiWorkspace
          ? {
              trialEligible: sc.trialEligible ?? false,
              ownedCount:
                sc.ownedCount ?? workspaces.filter((w) => w.owned).length,
            }
          : {}),
      });
    }
    if (url.pathname.startsWith("/api/v1/slugs/")) {
      const slug = decodeURIComponent(
        url.pathname.slice("/api/v1/slugs/".length),
      );
      return json(sc.slugStatus ? sc.slugStatus(slug) : { status: "ok" });
    }
    if (
      url.pathname === "/api/v1/signup/paid-checkout" &&
      req.method() === "POST"
    ) {
      const raw = req.postData() ?? "{}";
      const captured: CheckoutRequest = {
        body: JSON.parse(raw) as Record<string, unknown>,
        csrf: req.headers()["x-csrf-token"] ?? null,
      };
      sc.checkoutRequests?.push(captured);
      if (sc.checkoutHandler) {
        const res = await sc.checkoutHandler(captured);
        return json(res.body, res.status);
      }
      return json(
        {
          intentId: "pi_0123456789abcdef01234567",
          checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
          expiresAt: Date.now() + 30 * 60_000,
        },
        201,
      );
    }
    if (url.pathname.startsWith("/api/v1/signup/paid-intent/")) {
      const intentId = decodeURIComponent(
        url.pathname.slice("/api/v1/signup/paid-intent/".length),
      );
      if (sc.paidIntentHandler) {
        const res = await sc.paidIntentHandler(intentId, ++paidIntentCalls);
        return json(res.body, res.status ?? 200);
      }
      return json({ error: { code: "not_found" } }, 404);
    }
    if (url.pathname === "/auth/open" && req.method() === "POST") {
      const text = req.postData() ?? "";
      sc.openBodies?.push(text ? JSON.parse(text) : null);
      if (sc.holdOpen) await sc.holdOpen;
      return json({
        url: "https://acme.open-artifacts.app/",
        silent: true,
      });
    }
    if (url.pathname === "/auth/logout" && req.method() === "POST") {
      sc.onLogout?.();
      return json({ ok: true });
    }
    return route.abort();
  });
  const query = sc.urlQuery ? `?${sc.urlQuery}` : "";
  const hash = sc.urlHash ? `#${sc.urlHash}` : "";
  await page.goto(`${ORIGIN}/${query}${hash}`);
  return violations;
}

const ONE_WORKSPACE: WorkspaceRow[] = [
  {
    installId: "i00000000001",
    name: "Acme",
    slug: "acme",
    host: "acme.open-artifacts.app",
    status: "active",
    owned: true,
    tier: "solo",
  },
];

const THREE_WORKSPACES: WorkspaceRow[] = [
  {
    installId: "i00000000001",
    name: "Acme",
    slug: "acme",
    host: "acme.open-artifacts.app",
    status: "active",
    owned: true,
    tier: "solo",
  },
  {
    installId: "i00000000002",
    name: "Acme Labs",
    slug: "acme-labs",
    host: "acme-labs.open-artifacts.app",
    status: "active",
    owned: true,
    tier: "team",
  },
  {
    installId: "i00000000003",
    name: "Northstar Design",
    slug: "northstar",
    host: "northstar.open-artifacts.app",
    status: "active",
    owned: false,
    tier: "team",
  },
];

async function assertCleanCopyAndLayout(page: Page, width: number) {
  const bodyText = await page.locator("body").innerText();
  expect(bodyText).not.toContain("\u2014");
  expect(bodyText).not.toMatch(/\b(stripe|cloudflare)\b/i);
  await expect(
    page.locator("body").evaluate((el) => el.scrollWidth),
  ).resolves.toBeLessThanOrEqual(width);
}

test.describe("flag-OFF parity regression guard", () => {
  test("when paidMultiWorkspace is absent, 2+ workspace chooser keeps legacy quiet shell without .pmw or Sign out pill", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const violations = await mount(page, {
      paidMultiWorkspace: false,
      workspaceChooser: true,
      workspaces: THREE_WORKSPACES,
    });
    await expect(
      page.getByRole("heading", { name: "Choose a workspace" }),
    ).toBeVisible();
    await expect(page.locator("#quiet-shell.pmw")).toHaveCount(0);
    await expect(page.locator(".pmw-aside")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Create a workspace" }),
    ).toBeVisible();
    await expect(page.getByText("Logged in as")).toBeVisible();
    expect(violations).toEqual([]);
  });

  test("when paidMultiWorkspace is absent, 1-workspace user keeps legacy setup flow (no Welcome back screen)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const openBodies: unknown[] = [];
    let releaseOpen!: () => void;
    const holdOpen = new Promise<void>((r) => {
      releaseOpen = r;
    });
    const violations = await mount(page, {
      paidMultiWorkspace: false,
      workspaceChooser: true,
      workspaces: ONE_WORKSPACE,
      signupStage: {
        stage: "ready",
        slug: "acme",
        host: "acme.open-artifacts.app",
      },
      openBodies,
      holdOpen,
    });
    await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Welcome back" }),
    ).toHaveCount(0);
    await expect.poll(() => openBodies.length).toBe(1);
    expect(openBodies[0]).toBeNull();
    releaseOpen();
    expect(violations).toEqual([]);
  });
});

for (const colorScheme of ["light", "dark"] as const) {
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    test(`Returning (1 workspace) matches DoR at ${width}px ${colorScheme}`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.setViewportSize({ width, height });
      const openBodies: unknown[] = [];
      let releaseOpen!: () => void;
      const holdOpen = new Promise<void>((r) => {
        releaseOpen = r;
      });
      const violations = await mount(page, {
        paidMultiWorkspace: true,
        workspaceChooser: true,
        trialEligible: false,
        workspaces: ONE_WORKSPACE,
        signupStage: {
          stage: "ready",
          slug: "acme",
          host: "acme.open-artifacts.app",
        },
        openBodies,
        holdOpen,
      });

      await expect(
        page.getByRole("heading", { name: "Welcome back" }),
      ).toBeVisible();
      await expect(page.locator("#quiet-shell.pmw")).toBeVisible();
      await expect(page.locator(".pmw-signout")).toHaveText("Sign out");
      await expect(
        page.getByText(
          "You are signed in as leo@acme.dev. Open your workspace to pick up where you left off.",
        ),
      ).toBeVisible();
      await expect(page.locator(".w .n")).toHaveText("Acme");
      await expect(page.locator(".w .h")).toHaveText("acme.open-artifacts.app");
      if (width >= 900) {
        await expect(page.locator(".pmw-badge")).toHaveText("Solo · Owner");
      }
      await expect(
        page.getByRole("button", {
          name: "Continue to acme.open-artifacts.app",
        }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Create another workspace" }),
      ).toBeVisible();

      await assertCleanCopyAndLayout(page, width);
      expect(violations).toEqual([]);

      await page
        .getByRole("button", { name: "Continue to acme.open-artifacts.app" })
        .click();
      await expect.poll(() => openBodies.length).toBe(1);
      expect(openBodies[0]).toEqual({ installId: "i00000000001" });
      releaseOpen();
    });

    test(`Chooser (2+ workspaces) matches DoR at ${width}px ${colorScheme}`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.setViewportSize({ width, height });
      const openBodies: unknown[] = [];
      let releaseOpen!: () => void;
      const holdOpen = new Promise<void>((r) => {
        releaseOpen = r;
      });
      const workspaces: WorkspaceRow[] = [
        ...THREE_WORKSPACES,
        {
          installId: "i00000000004",
          name: "Harbor Studio",
          slug: "harbor-studio",
          host: "harbor-studio.open-artifacts.app",
          status: "paused",
          owned: true,
          tier: "solo",
        },
      ];
      const violations = await mount(page, {
        paidMultiWorkspace: true,
        workspaceChooser: true,
        trialEligible: false,
        workspaces,
        openBodies,
        holdOpen,
      });

      await expect(
        page.getByRole("heading", { name: "Choose a workspace" }),
      ).toBeVisible();
      await expect(
        page.getByText("You belong to 4 workspaces as leo@acme.dev."),
      ).toBeVisible();
      await expect(page.getByRole("listitem")).toHaveCount(4);
      await expect(page.getByText("Paused", { exact: true })).toBeVisible();
      if (width >= 900) {
        await expect(page.getByText("Solo · Owner")).toBeVisible();
        await expect(page.getByText("Team · Owner")).toBeVisible();
        await expect(page.getByText("Team · Member")).toBeVisible();
      }
      await expect(
        page.getByRole("button", { name: "Create another workspace" }),
      ).toBeVisible();

      await assertCleanCopyAndLayout(page, width);
      expect(violations).toEqual([]);

      await page.getByRole("listitem").nth(1).click();
      await expect.poll(() => openBodies.length).toBe(1);
      expect(openBodies[0]).toEqual({ installId: "i00000000002" });
      releaseOpen();
    });
  }
}

test("Returning handles null tier cleanly and routes Create another workspace by trialEligible", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const violations = await mount(page, {
    paidMultiWorkspace: true,
    workspaceChooser: true,
    trialEligible: true,
    workspaces: [
      {
        installId: "i00000000009",
        name: "Northstar",
        slug: "northstar",
        host: "northstar.open-artifacts.app",
        status: "active",
        owned: false,
        tier: null,
      },
    ],
  });
  await expect(page.locator(".pmw-badge")).toHaveText("Member");

  // trialEligible: true -> clicking Create another workspace opens the free first-workspace address screen!
  await page.getByRole("button", { name: "Create another workspace" }).click();
  await expect(
    page.getByRole("heading", { name: "Choose your address" }),
  ).toBeVisible();
  await expect(page.locator("#split-shell")).toBeVisible();
  // Clicking Back returns to Returning (1 workspace)
  await page.getByRole("button", { name: "Back" }).click();
  await expect(
    page.getByRole("heading", { name: "Welcome back" }),
  ).toBeVisible();
  expect(violations).toEqual([]);
});

test("Paid create flow: Monthly/Yearly pricing (NO $4.16/$8.33), Team Creators stepper, checkout POST & errors", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const checkoutRequests: CheckoutRequest[] = [];
  const violations = await mount(page, {
    paidMultiWorkspace: true,
    workspaceChooser: true,
    trialEligible: false,
    workspaces: ONE_WORKSPACE,
    slugStatus: (slug) =>
      slug === "taken-ws" ? { status: "taken" } : { status: "ok" },
    checkoutRequests,
    checkoutHandler: () => ({
      status: 409,
      body: { error: { code: "slug_taken" } },
    }),
  });

  await page.getByRole("button", { name: "Create another workspace" }).click();
  await expect(
    page.getByRole("heading", { name: "Create a new workspace" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Your free trial has already been used on this account. Additional workspaces start billed immediately.",
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Your address is held for 30 minutes while you complete checkout. Each workspace is billed separately so canceling one never affects another.",
    ),
  ).toBeVisible();

  // Back to workspaces returns to Returning (1 workspace)
  await page.getByRole("button", { name: "Back to workspaces" }).click();
  await expect(
    page.getByRole("heading", { name: "Welcome back" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Create another workspace" }).click();

  // Monthly pricing defaults
  const soloRadio = page.getByRole("radio", { name: /Solo/ });
  const teamRadio = page.getByRole("radio", { name: /Team/ });
  await expect(soloRadio).toContainText("$5");
  await expect(soloRadio).toContainText("/mo");
  await expect(soloRadio).toContainText("Billed monthly");
  await expect(teamRadio).toContainText("$10");
  await expect(teamRadio).toContainText("/creator/mo");
  await expect(teamRadio).toContainText("Billed monthly");
  await expect(page.locator(".pmw-seat-row")).toBeHidden();
  await expect(page.locator(".pmw-summary")).toContainText("Solo · Monthly");
  await expect(page.locator(".pmw-summary")).toContainText(
    "$5/mo billed today",
  );

  // Switch to Yearly: verify exact annual prices and NO monthly equivalents ($4.16 / $8.33)
  await page.getByRole("button", { name: /Yearly/ }).click();
  await expect(soloRadio).toContainText("$50");
  await expect(soloRadio).toContainText("/yr");
  await expect(soloRadio).toContainText("Billed yearly");
  await expect(teamRadio).toContainText("$100");
  await expect(teamRadio).toContainText("/creator/yr");
  await expect(teamRadio).toContainText("Billed yearly");
  await expect(page.locator("body")).not.toContainText("4.16");
  await expect(page.locator("body")).not.toContainText("8.33");
  await expect(page.locator(".pmw-summary")).toContainText("Solo · Yearly");
  await expect(page.locator(".pmw-summary")).toContainText(
    "$50/yr billed today",
  );

  // Select Team -> Creators stepper appears
  await teamRadio.click();
  await expect(page.locator(".pmw-seat-row")).toBeVisible();
  await expect(page.locator(".pmw-summary")).toContainText(
    "Team · Yearly · 1 creator",
  );
  await expect(page.locator(".pmw-summary")).toContainText(
    "$100/yr billed today",
  );
  const incBtn = page.getByRole("button", { name: "Increase creators" });
  await incBtn.click();
  await incBtn.click();
  await expect(page.locator(".pmw-summary")).toContainText(
    "Team · Yearly · 3 creators",
  );
  await expect(page.locator(".pmw-summary")).toContainText(
    "$300/yr billed today",
  );

  // Slug availability: taken then available
  const slugInput = page.getByLabel("Workspace address");
  const submitBtn = page.getByRole("button", { name: "Continue to checkout" });
  await expect(submitBtn).toBeDisabled();

  await slugInput.fill("taken-ws");
  await expect(
    page.getByText("taken-ws.open-artifacts.app is already taken."),
  ).toBeVisible();
  await expect(submitBtn).toBeDisabled();

  await slugInput.fill("acme-labs");
  await expect(
    page.getByText("acme-labs.open-artifacts.app is available"),
  ).toBeVisible();
  await expect(submitBtn).toBeEnabled();

  await assertCleanCopyAndLayout(page, 1280);

  // Error 1: 409 slug_taken
  await submitBtn.click();
  await expect(
    page.getByText("That address is already taken. Try a different one."),
  ).toBeVisible();
  expect(checkoutRequests).toHaveLength(1);
  expect(checkoutRequests[0]).toEqual({
    csrf: "csrf-paid-1",
    body: {
      slug: "acme-labs",
      tier: "team",
      interval: "year",
      seatCount: 3,
      turnstile: "tok-paid",
    },
  });
  expect(violations).toEqual([]);
});

test("Paid create 503 unavailable banner & successful 201 checkout redirect + mobile 390px light/dark layout", async ({
  page,
}) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 844 });
    let returnOk = false;
    const checkoutRequests: CheckoutRequest[] = [];
    // Mock Turnstile reset to re-emit a fresh token automatically (mirrors real Turnstile auto-rechallenge)
    const violations = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: [],
      checkoutRequests,
      checkoutHandler: () =>
        returnOk
          ? {
              status: 201,
              body: {
                intentId: "pi_abcdef0123456789abcdef01",
                checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_ok",
                expiresAt: Date.now() + 30 * 60_000,
              },
            }
          : { status: 503, body: { error: { code: "unavailable" } } },
    });
    // 0 workspaces + trialEligible: false -> lands directly on Create a new workspace with NO Back link
    await expect(
      page.getByRole("heading", { name: "Create a new workspace" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Back to workspaces" }),
    ).toHaveCount(0);

    await page.getByLabel("Workspace address").fill("acme-next");
    await expect(
      page.getByText("acme-next.open-artifacts.app is available"),
    ).toBeVisible();
    await assertCleanCopyAndLayout(page, 390);

    if (colorScheme === "light") {
      await page.getByRole("button", { name: "Continue to checkout" }).click();
      await expect(
        page.getByText(
          "Checkout is temporarily unavailable. Please try again in a moment.",
        ),
      ).toBeVisible();
      expect(checkoutRequests).toHaveLength(1);
    } else {
      returnOk = true;
      await page.getByRole("button", { name: "Continue to checkout" }).click();
      await expect(page.locator("#checkout-stub")).toBeVisible();
      expect(page.url()).toBe("https://checkout.stripe.com/c/pay/cs_test_ok");
    }
    expect(violations).toEqual([]);
  }
});

test("Checkout return ?paid_intent=...&cancelled=1 prefills slug & plan, shows exact cancelled banner, and cleans URL", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const violations = await mount(page, {
    paidMultiWorkspace: true,
    workspaceChooser: true,
    trialEligible: false,
    workspaces: ONE_WORKSPACE,
    urlQuery: "paid_intent=pi_cancel1234567890abcd&cancelled=1",
    paidIntentHandler: () => ({
      status: 200,
      body: {
        intentId: "pi_cancel1234567890abcd",
        status: "checkout_open",
        slug: "acme-labs",
        tier: "team",
        interval: "year",
        seatCount: 4,
      },
    }),
  });

  await expect(
    page.getByRole("heading", { name: "Create a new workspace" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Checkout was cancelled. Your address isn't charged; pick a plan to try again.",
    ),
  ).toBeVisible();
  await expect(page.getByLabel("Workspace address")).toHaveValue("acme-labs");
  await expect(
    page.getByText("acme-labs.open-artifacts.app is available"),
  ).toBeVisible();
  await expect(page.getByRole("radio", { name: /Team/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(page.locator(".pmw-summary")).toContainText(
    "Team · Yearly · 4 creators",
  );
  await expect(page.locator(".pmw-summary")).toContainText(
    "$400/yr billed today",
  );
  expect(new URL(page.url()).search).toBe("");
  await assertCleanCopyAndLayout(page, 1280);
  expect(violations).toEqual([]);
});

test("Checkout return ?paid_intent=... transitions payment_pending -> provisioning -> ready and calls POST /auth/open { installId }", async ({
  page,
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  const openBodies: unknown[] = [];
  let releaseOpen!: () => void;
  const holdOpen = new Promise<void>((r) => {
    releaseOpen = r;
  });
  const violations = await mount(page, {
    paidMultiWorkspace: true,
    workspaceChooser: true,
    trialEligible: false,
    workspaces: ONE_WORKSPACE,
    urlQuery: "paid_intent=pi_async1234567890abcde",
    openBodies,
    holdOpen,
    paidIntentHandler: (_id, callIndex) => {
      if (callIndex === 1) {
        return {
          body: {
            intentId: "pi_async1234567890abcde",
            status: "payment_pending",
            slug: "acme-labs",
            tier: "solo",
            interval: "month",
            seatCount: 1,
          },
        };
      }
      if (callIndex === 2) {
        return {
          body: {
            intentId: "pi_async1234567890abcde",
            status: "provisioning",
            slug: "acme-labs",
            tier: "solo",
            interval: "month",
            seatCount: 1,
            installId: "i00000000099",
          },
        };
      }
      return {
        body: {
          intentId: "pi_async1234567890abcde",
          status: "ready",
          slug: "acme-labs",
          host: "acme-labs.open-artifacts.app",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          installId: "i00000000099",
        },
      };
    },
  });

  await expect(
    page.getByRole("heading", { name: "Confirming your payment" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Your workspace will open automatically as soon as payment clears. You can safely close this tab and check back later.",
    ),
  ).toBeVisible();
  await assertCleanCopyAndLayout(page, 1280);

  await page.clock.runFor(5000);
  await expect(
    page.getByRole("heading", { name: "Setting up acme-labs" }),
  ).toBeVisible();

  await page.clock.runFor(5000);
  await expect(
    page.getByRole("heading", { name: /Ready\. Opening acme-labs/ }),
  ).toBeVisible();
  await expect.poll(() => openBodies.length).toBe(1);
  expect(openBodies[0]).toEqual({ installId: "i00000000099" });
  expect(new URL(page.url()).search).toBe("");
  releaseOpen();
  expect(violations).toEqual([]);
});

test("Flag-OFF outage resilience: ?paid_intent=... STILL reconciles and opens workspace even when paidMultiWorkspace is false", async ({
  page,
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  const openBodies: unknown[] = [];
  let releaseOpen!: () => void;
  const holdOpen = new Promise<void>((r) => {
    releaseOpen = r;
  });
  const violations = await mount(page, {
    paidMultiWorkspace: false,
    workspaceChooser: true,
    workspaces: ONE_WORKSPACE,
    urlQuery: "paid_intent=pi_outage1234567890abcd",
    openBodies,
    holdOpen,
    paidIntentHandler: (_id, callIndex) =>
      callIndex === 1
        ? {
            body: {
              intentId: "pi_outage1234567890abcd",
              status: "payment_pending",
              slug: "acme-labs",
              tier: "solo",
              interval: "month",
              seatCount: 1,
            },
          }
        : {
            body: {
              intentId: "pi_outage1234567890abcd",
              status: "ready",
              slug: "acme-labs",
              host: "acme-labs.open-artifacts.app",
              tier: "solo",
              interval: "month",
              seatCount: 1,
              installId: "i00000000077",
            },
          },
  });

  await expect(
    page.getByRole("heading", { name: "Confirming your payment" }),
  ).toBeVisible();
  await page.clock.runFor(5000);
  await expect(
    page.getByRole("heading", { name: /Ready\. Opening acme-labs/ }),
  ).toBeVisible();
  await expect.poll(() => openBodies.length).toBe(1);
  expect(openBodies[0]).toEqual({ installId: "i00000000077" });
  releaseOpen();
  expect(violations).toEqual([]);
});

test("Checkout return failed status shows inline support error without em dashes or vendor names", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const violations = await mount(page, {
    paidMultiWorkspace: true,
    workspaceChooser: true,
    workspaces: ONE_WORKSPACE,
    urlQuery: "paid_intent=pi_failed1234567890abcd",
    paidIntentHandler: () => ({
      body: {
        intentId: "pi_failed1234567890abcd",
        status: "failed",
        slug: "acme-labs",
        tier: "solo",
        interval: "month",
        seatCount: 1,
      },
    }),
  });
  await expect(
    page.getByText(
      "We couldn't finish setting up your workspace. Please contact support.",
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Back to workspaces" }),
  ).toBeVisible();
  await assertCleanCopyAndLayout(page, 1280);
  expect(violations).toEqual([]);
});

test("Desktop OAuth launch (#desktop=...) is unaffected when paidMultiWorkspace is enabled", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const nonce = "A".repeat(32);
  const challenge = "B".repeat(43);
  const violations = await mount(page, {
    paidMultiWorkspace: true,
    workspaceChooser: true,
    trialEligible: false,
    workspaces: ONE_WORKSPACE,
    signupStage: {
      stage: "ready",
      slug: "acme",
      host: "acme.open-artifacts.app",
    },
    urlHash: `desktop=${nonce}.${challenge}`,
  });
  await expect(
    page.getByRole("heading", { name: "Your workspace is ready" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open in Open Artifacts Desktop" }),
  ).toBeVisible();
  expect(violations).toEqual([]);
});

test.describe("Audit R2 client-state fixes", () => {
  test("Owner resume on held slug: R18 taken enables exact-order resume, changing order disables submit, and another owner stays disabled", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const checkoutRequests: CheckoutRequest[] = [];
    const violations = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      urlQuery: "paid_intent=pi_held1234567890abcde&cancelled=1",
      slugStatus: (slug) =>
        slug === "acme-labs"
          ? { slug: "acme-labs", status: "taken" }
          : { slug, status: "ok" },
      paidIntentHandler: () => ({
        status: 200,
        body: {
          intentId: "pi_held1234567890abcde",
          status: "checkout_open",
          slug: "acme-labs",
          tier: "team",
          interval: "year",
          seatCount: 2,
        },
      }),
      checkoutRequests,
      checkoutHandler: () => ({
        status: 201,
        body: {
          intentId: "pi_held1234567890abcde",
          checkoutUrl: "https://checkout.stripe.com/c/pay/cs_resumed_owner",
          expiresAt: Date.now() + 25 * 60_000,
        },
      }),
    });

    const submitBtn = page.getByRole("button", {
      name: "Continue to checkout",
    });
    await expect(
      page.getByText("acme-labs.open-artifacts.app is held for your checkout"),
    ).toBeVisible();
    await expect(submitBtn).toBeEnabled();
    await assertCleanCopyAndLayout(page, 1280);

    // Changing seatCount (2 -> 3) on the held slug breaks exact-match resume -> disabled & taken
    await page.getByRole("button", { name: "Increase creators" }).click();
    await expect(
      page.getByText("acme-labs.open-artifacts.app is already taken."),
    ).toBeVisible();
    await expect(submitBtn).toBeDisabled();

    // Restoring seatCount (3 -> 2) restores held-for-your-checkout & re-enables submit
    await page.getByRole("button", { name: "Decrease creators" }).click();
    await expect(
      page.getByText("acme-labs.open-artifacts.app is held for your checkout"),
    ).toBeVisible();
    await expect(submitBtn).toBeEnabled();

    // Changing interval (Yearly -> Monthly) disables submit
    await page.getByRole("button", { name: "Monthly" }).click();
    await expect(
      page.getByText("acme-labs.open-artifacts.app is already taken."),
    ).toBeVisible();
    await expect(submitBtn).toBeDisabled();
    await page.getByRole("button", { name: /Yearly/ }).click();
    await expect(submitBtn).toBeEnabled();

    // Changing tier (Team -> Solo) disables submit
    await page.getByRole("radio", { name: /Solo/ }).click();
    await expect(
      page.getByText("acme-labs.open-artifacts.app is already taken."),
    ).toBeVisible();
    await expect(submitBtn).toBeDisabled();
    await page.getByRole("radio", { name: /Team/ }).click();
    await expect(
      page.getByText("acme-labs.open-artifacts.app is held for your checkout"),
    ).toBeVisible();
    await expect(submitBtn).toBeEnabled();

    // Submitting exact held order hits idempotent owner-resume path and redirects
    await submitBtn.click();
    await expect(page.locator("#checkout-stub")).toBeVisible();
    expect(page.url()).toBe(
      "https://checkout.stripe.com/c/pay/cs_resumed_owner",
    );
    expect(checkoutRequests).toHaveLength(1);
    expect(checkoutRequests[0]?.body).toEqual({
      slug: "acme-labs",
      tier: "team",
      interval: "year",
      seatCount: 2,
      turnstile: "tok-paid",
    });
    expect(violations).toEqual([]);
  });

  test("Another owner (no server-verified hold) and cancelled intents do not bypass R18 taken", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // Part 1: Another owner typing the held slug from a fresh form
    const violations1 = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      slugStatus: (slug) =>
        slug === "acme-labs"
          ? { slug: "acme-labs", status: "taken" }
          : { slug, status: "ok" },
    });
    await page
      .getByRole("button", { name: "Create another workspace" })
      .click();
    await page.getByLabel("Workspace address").fill("acme-labs");
    await expect(
      page.getByText("acme-labs.open-artifacts.app is already taken."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Continue to checkout" }),
    ).toBeDisabled();
    expect(violations1).toEqual([]);

    // Part 2: Already-cancelled intent does NOT set S.paidResume
    const violations2 = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      urlQuery: "paid_intent=pi_cancelled1234567890&cancelled=1",
      slugStatus: () => ({ slug: "acme-labs", status: "taken" }),
      paidIntentHandler: () => ({
        status: 200,
        body: {
          intentId: "pi_cancelled1234567890",
          status: "cancelled",
          slug: "acme-labs",
          tier: "solo",
          interval: "month",
          seatCount: 1,
        },
      }),
    });
    await expect(
      page.getByText("acme-labs.open-artifacts.app is already taken."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Continue to checkout" }),
    ).toBeDisabled();
    expect(violations2).toEqual([]);
  });

  test("Unverified 503 on ?paid_intent=...&cancelled=1 shows Checking your checkout, keeps URL, and polls to paid -> ready", async ({
    page,
  }) => {
    await page.clock.install();
    await page.setViewportSize({ width: 1280, height: 800 });
    const openBodies: unknown[] = [];
    let releaseOpen!: () => void;
    const holdOpen = new Promise<void>((r) => {
      releaseOpen = r;
    });
    const violations = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      urlQuery: "paid_intent=pi_transient503abcd12&cancelled=1",
      openBodies,
      holdOpen,
      paidIntentHandler: (_id, callIndex) => {
        if (callIndex === 1) {
          return {
            status: 503,
            body: { error: { code: "unavailable" } },
          };
        }
        if (callIndex === 2) {
          return {
            status: 200,
            body: {
              intentId: "pi_transient503abcd12",
              status: "paid",
              slug: "acme-labs",
              tier: "solo",
              interval: "month",
              seatCount: 1,
            },
          };
        }
        return {
          status: 200,
          body: {
            intentId: "pi_transient503abcd12",
            status: "ready",
            slug: "acme-labs",
            host: "acme-labs.open-artifacts.app",
            tier: "solo",
            interval: "month",
            seatCount: 1,
            installId: "i00000000088",
          },
        };
      },
    });

    await expect(
      page.getByRole("heading", { name: "Checking your checkout" }),
    ).toBeVisible();
    await expect(
      page.getByText(
        "We're confirming your checkout status. This will update automatically.",
      ),
    ).toBeVisible();
    const initialBody = await page.locator("body").innerText();
    expect(initialBody).not.toContain("Checkout was cancelled");
    expect(initialBody).not.toContain("isn't charged");
    expect(new URL(page.url()).searchParams.get("paid_intent")).toBe(
      "pi_transient503abcd12",
    );
    await assertCleanCopyAndLayout(page, 1280);

    await page.clock.runFor(5000);
    await expect(
      page.getByRole("heading", { name: "Setting up acme-labs" }),
    ).toBeVisible();

    await page.clock.runFor(5000);
    await expect(
      page.getByRole("heading", { name: /Ready\. Opening acme-labs/ }),
    ).toBeVisible();
    await expect.poll(() => openBodies.length).toBe(1);
    expect(openBodies[0]).toEqual({ installId: "i00000000088" });
    expect(new URL(page.url()).search).toBe("");
    releaseOpen();
    expect(violations).toEqual([]);
  });

  test("503 on ?paid_intent=...&cancelled=1 that later confirms checkout_open prefills paid-create with owner-resume hold", async ({
    page,
  }) => {
    await page.clock.install();
    await page.setViewportSize({ width: 1280, height: 800 });
    const violations = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      urlQuery: "paid_intent=pi_retry_cancel123456&cancelled=1",
      slugStatus: () => ({ slug: "acme-labs", status: "taken" }),
      paidIntentHandler: (_id, callIndex) =>
        callIndex === 1
          ? { status: 503, body: { error: { code: "unavailable" } } }
          : {
              status: 200,
              body: {
                intentId: "pi_retry_cancel123456",
                status: "checkout_open",
                slug: "acme-labs",
                tier: "team",
                interval: "year",
                seatCount: 2,
              },
            },
    });

    await expect(
      page.getByRole("heading", { name: "Checking your checkout" }),
    ).toBeVisible();
    await page.clock.runFor(5000);
    await expect(
      page.getByRole("heading", { name: "Create a new workspace" }),
    ).toBeVisible();
    await expect(
      page.getByText(
        "Checkout was cancelled. Your address isn't charged; pick a plan to try again.",
      ),
    ).toBeVisible();
    await expect(
      page.getByText("acme-labs.open-artifacts.app is held for your checkout"),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Continue to checkout" }),
    ).toBeEnabled();
    expect(new URL(page.url()).search).toBe("");
    expect(violations).toEqual([]);
  });

  test("404 on ?paid_intent=...&cancelled=1 shows neutral not-found error and never claims cancellation", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const violations = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      urlQuery: "paid_intent=pi_missing404abcdef1&cancelled=1",
      paidIntentHandler: () => ({
        status: 404,
        body: { error: { code: "not_found" } },
      }),
    });

    await expect(
      page.getByText(
        "We couldn't find that checkout. Return to your workspaces or start a new checkout.",
      ),
    ).toBeVisible();
    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain("Checkout was cancelled");
    expect(bodyText).not.toContain("isn't charged");
    expect(new URL(page.url()).search).toBe("");
    await expect(
      page.getByRole("button", { name: "Back to workspaces" }),
    ).toBeVisible();
    await assertCleanCopyAndLayout(page, 1280);
    expect(violations).toEqual([]);
  });

  test("Server status always overrides &cancelled=1 for payment_pending and ready", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // Case 1: payment_pending with &cancelled=1
    const violations1 = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      urlQuery: "paid_intent=pi_pending1234567890&cancelled=1",
      paidIntentHandler: () => ({
        status: 200,
        body: {
          intentId: "pi_pending1234567890",
          status: "payment_pending",
          slug: "acme-labs",
          tier: "solo",
          interval: "month",
          seatCount: 1,
        },
      }),
    });
    await expect(
      page.getByRole("heading", { name: "Confirming your payment" }),
    ).toBeVisible();
    const pendingBody = await page.locator("body").innerText();
    expect(pendingBody).not.toContain("Checkout was cancelled");
    expect(pendingBody).not.toContain("isn't charged");
    expect(violations1).toEqual([]);

    // Case 2: ready with &cancelled=1 opens workspace directly
    const openBodies: unknown[] = [];
    let releaseOpen!: () => void;
    const holdOpen = new Promise<void>((r) => {
      releaseOpen = r;
    });
    const violations2 = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      urlQuery: "paid_intent=pi_ready123456789012&cancelled=1",
      openBodies,
      holdOpen,
      paidIntentHandler: () => ({
        status: 200,
        body: {
          intentId: "pi_ready123456789012",
          status: "ready",
          slug: "acme-labs",
          host: "acme-labs.open-artifacts.app",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          installId: "i00000000055",
        },
      }),
    });
    await expect(
      page.getByRole("heading", { name: /Ready\. Opening acme-labs/ }),
    ).toBeVisible();
    await expect.poll(() => openBodies.length).toBe(1);
    expect(openBodies[0]).toEqual({ installId: "i00000000055" });
    releaseOpen();
    expect(violations2).toEqual([]);
  });

  test("In-flight POST /paid-checkout locks all order-edit controls and Back to workspaces discards stale 201 redirect", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let notifySent!: () => void;
    const requestSent = new Promise<void>((r) => {
      notifySent = r;
    });
    let resolveCheckout!: (res: {
      status: number;
      body: Record<string, unknown>;
    }) => void;
    const deferredCheckout = new Promise<{
      status: number;
      body: Record<string, unknown>;
    }>((r) => {
      resolveCheckout = r;
    });

    const violations = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      checkoutHandler: () => {
        notifySent();
        return deferredCheckout;
      },
    });

    await page
      .getByRole("button", { name: "Create another workspace" })
      .click();
    // Select Team so Creators stepper controls are also visible and verified disabled
    await page.getByRole("radio", { name: /Team/ }).click();
    await page.getByRole("button", { name: "Increase creators" }).click();
    await page.getByLabel("Workspace address").fill("acme-lock");
    await expect(
      page.getByText("acme-lock.open-artifacts.app is available"),
    ).toBeVisible();

    const respPromise = page.waitForResponse((r) =>
      r.url().includes("/api/v1/signup/paid-checkout"),
    );
    await page.getByRole("button", { name: "Continue to checkout" }).click();
    await requestSent;

    // ALL order-edit controls must be disabled while submitting
    await expect(page.getByLabel("Workspace address")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Monthly" })).toBeDisabled();
    await expect(page.getByRole("button", { name: /Yearly/ })).toBeDisabled();
    await expect(page.getByRole("radio", { name: /Solo/ })).toBeDisabled();
    await expect(page.getByRole("radio", { name: /Team/ })).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Decrease creators" }),
    ).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Increase creators" }),
    ).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Opening checkout..." }),
    ).toBeDisabled();

    // Navigation escape hatches stay enabled
    const backBtn = page.getByRole("button", { name: "Back to workspaces" });
    await expect(backBtn).toBeEnabled();
    await expect(page.locator(".pmw-signout")).toBeEnabled();

    await backBtn.click();
    await expect(
      page.getByRole("heading", { name: "Welcome back" }),
    ).toBeVisible();

    // Resolve the stale 201 after navigating away: MUST NOT redirect
    resolveCheckout({
      status: 201,
      body: {
        intentId: "pi_stale_back1234567890",
        checkoutUrl: "https://checkout.stripe.com/c/pay/cs_stale_back",
        expiresAt: Date.now() + 30 * 60_000,
      },
    });
    await respPromise;
    await page.evaluate(
      () => new Promise<void>((r) => queueMicrotask(() => queueMicrotask(r))),
    );

    expect(page.url()).toBe(`${ORIGIN}/`);
    await expect(
      page.getByRole("heading", { name: "Welcome back" }),
    ).toBeVisible();
    await expect(page.locator("#checkout-stub")).toHaveCount(0);
    expect(violations).toEqual([]);
  });

  test("Sign out while POST /paid-checkout is in flight discards stale 201 redirect", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let notifySent!: () => void;
    const requestSent = new Promise<void>((r) => {
      notifySent = r;
    });
    let resolveCheckout!: (res: {
      status: number;
      body: Record<string, unknown>;
    }) => void;
    const deferredCheckout = new Promise<{
      status: number;
      body: Record<string, unknown>;
    }>((r) => {
      resolveCheckout = r;
    });
    let loggedOut = false;

    const violations = await mount(page, {
      paidMultiWorkspace: true,
      workspaceChooser: true,
      trialEligible: false,
      workspaces: ONE_WORKSPACE,
      onLogout: () => {
        loggedOut = true;
      },
      checkoutHandler: () => {
        notifySent();
        return deferredCheckout;
      },
    });

    await page
      .getByRole("button", { name: "Create another workspace" })
      .click();
    await page.getByLabel("Workspace address").fill("acme-signout");
    await expect(
      page.getByText("acme-signout.open-artifacts.app is available"),
    ).toBeVisible();

    const respPromise = page.waitForResponse((r) =>
      r.url().includes("/api/v1/signup/paid-checkout"),
    );
    await page.getByRole("button", { name: "Continue to checkout" }).click();
    await requestSent;

    await expect(page.getByLabel("Workspace address")).toBeDisabled();
    await expect(page.locator(".pmw-signout")).toBeEnabled();
    await page.locator(".pmw-signout").click();
    await expect(
      page.getByRole("heading", { name: "Sign up or log in" }),
    ).toBeVisible();
    expect(loggedOut).toBe(true);

    // Resolve the stale 201 after sign-out: MUST NOT redirect
    resolveCheckout({
      status: 201,
      body: {
        intentId: "pi_stale_out12345678901",
        checkoutUrl: "https://checkout.stripe.com/c/pay/cs_stale_signout",
        expiresAt: Date.now() + 30 * 60_000,
      },
    });
    await respPromise;
    await page.evaluate(
      () => new Promise<void>((r) => queueMicrotask(() => queueMicrotask(r))),
    );

    expect(page.url()).toBe(`${ORIGIN}/`);
    await expect(
      page.getByRole("heading", { name: "Sign up or log in" }),
    ).toBeVisible();
    await expect(page.locator("#checkout-stub")).toHaveCount(0);
    expect(violations).toEqual([]);
  });
});
