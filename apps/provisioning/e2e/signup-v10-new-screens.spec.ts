import { expect, type Page, test } from "@playwright/test";
import { SIGNUP_CSP, signupStatic } from "../src/signup/index.js";

// open-artifacts#5958: Playwright E2E for `signup-multi` (several providers)
// and `choose` (multi-workspace chooser) in desktop (1280px) and phone (390px),
// light and dark, with strict CSP verification.

const ORIGIN = "https://signup.test";

type Scenario = {
  providers?: string[];
  workspaceChooser?: boolean;
  me?: boolean;
  workspaces?: Array<{
    installId: string;
    name: string;
    slug: string;
    host: string;
    status: "active" | "paused";
    owned: boolean;
  }>;
};

async function mount(page: Page, sc: Scenario): Promise<string[]> {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text()))
      violations.push(m.text());
  });
  await page.route("https://challenges.cloudflare.com/**", (r) =>
    r.fulfill({
      contentType: "text/javascript",
      body: `window.turnstile={render:function(_,o){queueMicrotask(function(){o.callback("tok")});return 1},reset:function(){}};window.__oaTsLoaded&&window.__oaTsLoaded();`,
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
        providers: sc.providers ?? ["google"],
        workspaceChooser: sc.workspaceChooser ?? false,
      });
    if (url.pathname === "/api/v1/me")
      return sc.me
        ? json({ principal: "user", email: "maya@acme.com", csrf: "c" })
        : json({ error: { code: "unauthorized" } }, 401);
    if (url.pathname === "/api/v1/signup") return json({ stage: "none" });
    if (url.pathname === "/api/v1/signup/workspaces")
      return sc.workspaceChooser
        ? json({ workspaces: sc.workspaces ?? [] })
        : json({ error: { code: "not_found" } }, 404);
    if (url.pathname.startsWith("/api/v1/slugs/"))
      return json({ status: "ok" });
    return route.abort();
  });
  await page.goto(`${ORIGIN}/`);
  return violations;
}

const SAMPLE_WORKSPACES = [
  {
    installId: "i00000000001",
    name: "Acme",
    slug: "acme",
    host: "acme.open-artifacts.app",
    status: "active" as const,
    owned: true,
  },
  {
    installId: "i00000000002",
    name: "Northwind Research",
    slug: "northwind-research",
    host: "northwind.open-artifacts.app",
    status: "active" as const,
    owned: false,
  },
  {
    installId: "i00000000003",
    name: "Harbor Studio",
    slug: "harbor-studio",
    host: "docs.harbor.studio",
    status: "paused" as const,
    owned: true,
  },
];

for (const colorScheme of ["light", "dark"] as const) {
  for (const [width, height] of [
    [1280, 820],
    [390, 844],
  ] as const) {
    test(`multi-provider signup renders all 4 providers in order at ${width}px ${colorScheme}`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.setViewportSize({ width, height });
      const violations = await mount(page, {
        providers: ["google", "microsoft", "github", "apple"],
      });
      await expect(
        page.getByRole("heading", { name: "Sign up or log in" }),
      ).toBeVisible();
      await expect(
        page.getByText(
          "If you already have a workspace, we'll take you to it.",
        ),
      ).toBeVisible();
      await expect(page.getByText("Use your Google account.")).toHaveCount(0);

      const google = page.getByRole("link", { name: "Continue with Google" });
      const ms = page.getByRole("link", { name: "Continue with Microsoft" });
      const gh = page.getByRole("link", { name: "Continue with GitHub" });
      const apple = page.getByRole("link", { name: "Continue with Apple" });
      await expect(google).toHaveClass(/\bpri\b/);
      await expect(google).toHaveAttribute("href", "/auth/start");
      await expect(ms).toHaveClass(/\bsec\b/);
      await expect(ms).toHaveAttribute("href", "/auth/start/microsoft");
      await expect(gh).toHaveClass(/\bsec\b/);
      await expect(gh).toHaveAttribute("href", "/auth/start/github");
      await expect(apple).toHaveClass(/\bsec\b/);
      await expect(apple).toHaveAttribute("href", "/auth/start/apple");

      for (const btn of [google, ms, gh, apple]) {
        expect((await btn.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(
          48,
        );
      }
      await expect(
        page.locator("body").evaluate((el) => el.scrollWidth),
      ).resolves.toBeLessThanOrEqual(width);
      expect(violations).toEqual([]);
      if (process.env.SHOTS_DIR) {
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: `${process.env.SHOTS_DIR}/built-signup-multi-${width}-${colorScheme}.png`,
        });
      }
    });

    test(`workspace chooser renders quiet shell with active and paused rows at ${width}px ${colorScheme}`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.setViewportSize({ width, height });
      const violations = await mount(page, {
        me: true,
        workspaceChooser: true,
        workspaces: SAMPLE_WORKSPACES,
      });
      await expect(
        page.getByRole("heading", { name: "Choose a workspace" }),
      ).toBeVisible();
      await expect(page.locator("#quiet-shell")).toBeVisible();
      await expect(page.locator("#split-shell")).toBeHidden();
      await expect(page.getByText("Acme", { exact: true })).toBeVisible();
      await expect(
        page.getByText("Northwind Research", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("Harbor Studio", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Paused", { exact: true })).toBeVisible();
      await expect(
        page.getByText("maya@acme.com", { exact: true }),
      ).toBeVisible();

      const createBtn = page.getByRole("button", {
        name: "Create a workspace",
      });
      await expect(createBtn).toBeVisible();
      expect(
        (await createBtn.boundingBox())?.height ?? 0,
      ).toBeGreaterThanOrEqual(48);
      await expect(
        page.locator("body").evaluate((el) => el.scrollWidth),
      ).resolves.toBeLessThanOrEqual(width);
      if (process.env.SHOTS_DIR) {
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: `${process.env.SHOTS_DIR}/built-choose-${width}-${colorScheme}.png`,
        });
      }

      // Clicking "Create a workspace" transitions to the split address step.
      await createBtn.click();
      await expect(
        page.getByRole("heading", { name: "Choose your address" }),
      ).toBeVisible();
      await expect(page.locator("#split-shell")).toBeVisible();
      await expect(page.locator("#quiet-shell")).toHaveCount(0);
      expect(violations).toEqual([]);
    });
  }
}
