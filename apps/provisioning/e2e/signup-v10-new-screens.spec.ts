import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  callbackExtraProvider,
  startExtraProvider,
} from "../src/auth/signup-providers.js";
import {
  SIGNUP_APPLE_FLOW_COOKIE,
  SIGNUP_COOKIE,
  SIGNUP_FLOW_COOKIE,
  signupFlowCookie,
} from "../src/auth/signup-session.js";
import type { Env } from "../src/env.js";
import { SIGNUP_CSP, signupStatic } from "../src/signup/index.js";

// open-artifacts#5958: Playwright E2E for `signup-multi` (several providers),
// Apple cross-site form_post cookie round trip, and `choose` (multi-workspace
// chooser) in desktop (1280px) and phone (390px), light and dark, with strict
// CSP verification.

const ORIGIN = "https://signup.test";

type Scenario = {
  providers?: string[];
  workspaceChooser?: boolean;
  pinnedSignup?: boolean;
  canCreate?: boolean;
  me?: boolean;
  urlQuery?: string;
  signupStage?: {
    stage: string;
    slug?: string;
    host?: string;
    installId?: string;
  };
  signupHandler?: (
    url: URL,
    callIndex: number,
  ) => { status?: number; body: unknown };
  createReady?: { id: string; slug: string };
  createQueued?: { id: string; slug: string };
  openBodies?: unknown[];
  holdOpen?: Promise<void>;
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
  let signupCalls = 0;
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
        ...(sc.pinnedSignup ? { pinnedSignup: true } : {}),
      });
    if (url.pathname === "/api/v1/me")
      return sc.me
        ? json({ principal: "user", email: "maya@acme.com", csrf: "c" })
        : json({ error: { code: "unauthorized" } }, 401);
    if (url.pathname === "/api/v1/signup") {
      if (sc.signupHandler) {
        const out = sc.signupHandler(url, ++signupCalls);
        return json(out.body, out.status ?? 200);
      }
      return json(sc.signupStage ?? { stage: "none" });
    }
    if (url.pathname === "/api/v1/signup/workspaces")
      return sc.workspaceChooser
        ? json({
            workspaces: sc.workspaces ?? [],
            canCreate: sc.canCreate ?? true,
          })
        : json({ error: { code: "not_found" } }, 404);
    if (url.pathname.startsWith("/api/v1/slugs/"))
      return json({ status: "ok" });
    if (
      url.pathname === "/api/v1/installs" &&
      req.method() === "POST" &&
      sc.createReady
    )
      return json(
        {
          job: { status: "done" },
          install: {
            id: sc.createReady.id,
            state: "active",
            slug: sc.createReady.slug,
          },
        },
        202,
      );
    if (
      url.pathname === "/api/v1/installs" &&
      req.method() === "POST" &&
      sc.createQueued
    )
      return json(
        {
          job: { status: "queued" },
          install: {
            id: sc.createQueued.id,
            state: "provisioning",
            slug: sc.createQueued.slug,
          },
        },
        202,
      );
    if (url.pathname === "/auth/open" && req.method() === "POST") {
      const text = req.postData() ?? "";
      sc.openBodies?.push(text ? JSON.parse(text) : null);
      if (sc.holdOpen) await sc.holdOpen;
      return json({ url: "https://opened.open-artifacts.app/", silent: true });
    }
    return route.abort();
  });
  await page.goto(`${ORIGIN}/${sc.urlQuery ? `?${sc.urlQuery}` : ""}`);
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
      await expect(page.locator(".panel .fine")).toHaveCount(0);
      await expect(page.locator(".panel")).not.toContainText("Solo:");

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

    test(`queued create for workspace two stays pinned when a newer signup three is ready at ${width}px ${colorScheme} (#1178)`, async ({
      page,
    }) => {
      await page.clock.install();
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.setViewportSize({ width, height });
      const openBodies: unknown[] = [];
      const pollUrls: string[] = [];
      let pollCount = 0;

      await page.route("https://opened.open-artifacts.app/**", (r) =>
        r.fulfill({ contentType: "text/html", body: "<h1>Opened</h1>" }),
      );
      const violations = await mount(page, {
        me: true,
        workspaceChooser: true,
        pinnedSignup: true,
        canCreate: true,
        workspaces: SAMPLE_WORKSPACES.slice(0, 1),
        createQueued: { id: "i22222222222", slug: "ws-two" },
        openBodies,
        signupHandler: (url, n) => {
          // Call 1 is boot(): user already has workspace 1 ready.
          if (n === 1) {
            return {
              body: {
                stage: "ready",
                slug: "acme",
                host: "acme.open-artifacts.app",
                installId: "i00000000001",
              },
            };
          }
          pollUrls.push(`${url.pathname}${url.search}`);
          pollCount++;
          // Poll 1: simulate a newer signup three ready (even if a server ignores ?installId).
          if (pollCount === 1) {
            return {
              body: {
                stage: "ready",
                slug: "ws-three",
                host: "ws-three.open-artifacts.app",
                installId: "i33333333333",
              },
            };
          }
          // Poll 2: simulate a mismatched response with installId omitted altogether.
          if (pollCount === 2) {
            return {
              body: {
                stage: "ready",
                slug: "ws-three",
                host: "ws-three.open-artifacts.app",
              },
            };
          }
          // Poll 3: pinned workspace two is still creating.
          if (pollCount === 3) {
            return {
              body: {
                stage: "creating",
                slug: "ws-two",
                host: "ws-two.open-artifacts.app",
                installId: "i22222222222",
              },
            };
          }
          // Poll 4: pinned workspace two finishes and becomes ready.
          return {
            body: {
              stage: "ready",
              slug: "ws-two",
              host: "ws-two.open-artifacts.app",
              installId: "i22222222222",
            },
          };
        },
      });

      const tickPoll = async () => {
        const res = page.waitForResponse(
          (r) => new URL(r.url()).pathname === "/api/v1/signup",
        );
        await page.clock.runFor(5000);
        await (await res).finished();
      };

      await expect(
        page.getByRole("heading", { name: "Choose a workspace" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Create a workspace" }).click();
      await expect(
        page.getByRole("heading", { name: "Choose your address" }),
      ).toBeVisible();
      await expect(page.locator("#slug")).toHaveValue("acme");

      await page.locator("#slug").fill("ws-two");
      await page.clock.runFor(350);
      const submit = page.getByRole("button", { name: "Create my workspace" });
      await expect(submit).toBeEnabled();
      await submit.click();

      await expect(
        page.getByRole("heading", { name: "Setting up ws-two" }),
      ).toBeVisible();

      // Polls 1-3: mismatched newer signup three (with or without installId) and creating ws-two
      // must NEVER switch UI to ws-three or trigger /auth/open with i33333333333.
      for (let i = 1; i <= 3; i++) {
        await tickPoll();
        expect(pollUrls[i - 1]).toBe("/api/v1/signup?installId=i22222222222");
        await expect(
          page.getByRole("heading", { name: "Setting up ws-two" }),
        ).toBeVisible();
        expect(openBodies).toEqual([]);
      }

      // Poll 4: ws-two becomes ready -> POST /auth/open receives i22222222222.
      await tickPoll();
      expect(pollUrls[3]).toBe("/api/v1/signup?installId=i22222222222");
      await expect
        .poll(() => openBodies)
        .toEqual([{ installId: "i22222222222" }]);
      expect(violations).toEqual([]);
    });
  }
}

test("GitHub-only and empty provider configs render neutral copy with zero Google mentions", async ({
  page,
}) => {
  await mount(page, { providers: ["github"], urlQuery: "error=denied" });
  await expect(
    page.getByRole("link", { name: "Continue with GitHub" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Continue with Google" }),
  ).toHaveCount(0);
  await expect(
    page.getByText("If you already have a workspace, we'll take you to it."),
  ).toBeVisible();
  await expect(page.getByText(/Google/)).toHaveCount(0);
  await expect(
    page.getByText("Sign-in did not finish. Try again."),
  ).toBeVisible();

  await mount(page, { providers: [] });
  await expect(
    page.getByText("Sign-in is not available right now."),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: /Continue with/ })).toHaveCount(
    0,
  );
});

test("workspace chooser hides Create a workspace when caller has a live claim (canCreate: false)", async ({
  page,
}) => {
  await mount(page, {
    me: true,
    workspaceChooser: true,
    canCreate: false,
    workspaces: SAMPLE_WORKSPACES,
  });
  await expect(
    page.getByRole("heading", { name: "Choose a workspace" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create a workspace" }),
  ).toHaveCount(0);
});

test("1-workspace user with canCreate: true lands on Choose a workspace, can move to address and Back, and opens newly created workspace by installId (#1176)", async ({
  page,
}) => {
  const openBodies: unknown[] = [];
  await page.route("https://opened.open-artifacts.app/**", (r) =>
    r.fulfill({ contentType: "text/html", body: "<h1>Opened</h1>" }),
  );
  await mount(page, {
    me: true,
    workspaceChooser: true,
    pinnedSignup: true,
    canCreate: true,
    signupStage: {
      stage: "ready",
      slug: "acme",
      host: "acme.open-artifacts.app",
      installId: "i00000000001",
    },
    workspaces: SAMPLE_WORKSPACES.slice(0, 1),
    createReady: { id: "i00000000099", slug: "qa-two" },
    openBodies,
  });

  await expect(
    page.getByRole("heading", { name: "Choose a workspace" }),
  ).toBeVisible();
  await expect(page.getByText("Acme", { exact: true })).toBeVisible();
  const createBtn = page.getByRole("button", { name: "Create a workspace" });
  await expect(createBtn).toBeVisible();

  await createBtn.click();
  await expect(
    page.getByRole("heading", { name: "Choose your address" }),
  ).toBeVisible();

  // Clicking Back returns to Choose a workspace (not signin).
  await page.getByRole("button", { name: "Back" }).click();
  await expect(
    page.getByRole("heading", { name: "Choose a workspace" }),
  ).toBeVisible();

  // Create a 2nd workspace and confirm POST /auth/open receives its new installId.
  await createBtn.click();
  const input = page.locator("#slug");
  await expect(input).toHaveValue("acme");
  await input.fill("qa-two");
  const submit = page.getByRole("button", { name: "Create my workspace" });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect.poll(() => openBodies).toEqual([{ installId: "i00000000099" }]);
});

test("1-workspace user with canCreate: false keeps production single-workspace setup flow (no chooser)", async ({
  page,
}) => {
  let releaseOpen!: () => void;
  const holdOpen = new Promise<void>((resolve) => {
    releaseOpen = resolve;
  });
  const openBodies: unknown[] = [];
  await page.route("https://opened.open-artifacts.app/**", (r) =>
    r.fulfill({ contentType: "text/html", body: "<h1>Opened</h1>" }),
  );
  await mount(page, {
    me: true,
    workspaceChooser: true,
    pinnedSignup: true,
    canCreate: false,
    signupStage: {
      stage: "ready",
      slug: "acme",
      host: "acme.open-artifacts.app",
      installId: "i00000000001",
    },
    workspaces: SAMPLE_WORKSPACES.slice(0, 1),
    openBodies,
    holdOpen,
  });
  // While /auth/open is held in flight, the returning-owner view stays
  // mounted on signup.test so the heading assertion cannot race navigation.
  await expect(
    page.getByRole("heading", { name: "Choose a workspace" }),
  ).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
  await expect.poll(() => openBodies).toHaveLength(1);
  releaseOpen();
  await expect(page.getByRole("heading", { name: "Opened" })).toBeVisible();
});

test("prod mode (workspaceChooser: false) after a 202 create polls plain /api/v1/signup without ?installId and opens with no installId body (#1178)", async ({
  page,
}) => {
  await page.clock.install();
  const openBodies: unknown[] = [];
  const pollUrls: string[] = [];
  let pollCount = 0;

  await page.route("https://opened.open-artifacts.app/**", (r) =>
    r.fulfill({ contentType: "text/html", body: "<h1>Opened</h1>" }),
  );
  const violations = await mount(page, {
    me: true,
    workspaceChooser: false,
    createQueued: { id: "i22222222222", slug: "prod-one" },
    openBodies,
    signupHandler: (url, n) => {
      if (n === 1) return { body: { stage: "none" } };
      pollUrls.push(`${url.pathname}${url.search}`);
      pollCount++;
      if (pollCount === 1) {
        return {
          body: {
            stage: "creating",
            slug: "prod-one",
            host: "prod-one.open-artifacts.app",
          },
        };
      }
      return {
        body: {
          stage: "ready",
          slug: "prod-one",
          host: "prod-one.open-artifacts.app",
        },
      };
    },
  });

  const tickPoll = async () => {
    const res = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/v1/signup",
    );
    await page.clock.runFor(5000);
    await (await res).finished();
  };

  await expect(
    page.getByRole("heading", { name: "Choose your address" }),
  ).toBeVisible();
  await expect(page.locator("#slug")).toHaveValue("acme");
  await page.locator("#slug").fill("prod-one");
  await page.clock.runFor(350);
  const submit = page.getByRole("button", { name: "Create my workspace" });
  await expect(submit).toBeEnabled();
  await submit.click();

  await expect(
    page.getByRole("heading", { name: "Setting up prod-one" }),
  ).toBeVisible();

  await tickPoll();
  await expect(
    page.getByRole("heading", { name: "Setting up prod-one" }),
  ).toBeVisible();
  expect(openBodies).toEqual([]);

  await tickPoll();
  expect(pollUrls).toEqual(["/api/v1/signup", "/api/v1/signup"]);
  await expect.poll(() => openBodies).toEqual([null]);
  expect(violations).toEqual([]);
});

test("chooser enabled WITHOUT pinnedSignup (prod or staging multi off) after a 202 create polls plain /api/v1/signup without hanging and opens with no body (#1178)", async ({
  page,
}) => {
  await page.clock.install();
  const openBodies: unknown[] = [];
  const pollUrls: string[] = [];
  let pollCount = 0;

  await page.route("https://opened.open-artifacts.app/**", (r) =>
    r.fulfill({ contentType: "text/html", body: "<h1>Opened</h1>" }),
  );
  const violations = await mount(page, {
    me: true,
    workspaceChooser: true,
    createQueued: { id: "i22222222222", slug: "prod-one" },
    openBodies,
    signupHandler: (url, n) => {
      if (n === 1) return { body: { stage: "none" } };
      pollUrls.push(`${url.pathname}${url.search}`);
      pollCount++;
      if (pollCount === 1) {
        return {
          body: {
            stage: "creating",
            slug: "prod-one",
            host: "prod-one.open-artifacts.app",
          },
        };
      }
      return {
        body: {
          stage: "ready",
          slug: "prod-one",
          host: "prod-one.open-artifacts.app",
        },
      };
    },
  });

  const tickPoll = async () => {
    const res = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/v1/signup",
    );
    await page.clock.runFor(5000);
    await (await res).finished();
  };

  await expect(
    page.getByRole("heading", { name: "Choose your address" }),
  ).toBeVisible();
  await expect(page.locator("#slug")).toHaveValue("acme");
  await page.locator("#slug").fill("prod-one");
  await page.clock.runFor(350);
  const submit = page.getByRole("button", { name: "Create my workspace" });
  await expect(submit).toBeEnabled();
  await submit.click();

  await expect(
    page.getByRole("heading", { name: "Setting up prod-one" }),
  ).toBeVisible();

  await tickPoll();
  await expect(
    page.getByRole("heading", { name: "Setting up prod-one" }),
  ).toBeVisible();
  expect(openBodies).toEqual([]);

  await tickPoll();
  expect(pollUrls).toEqual(["/api/v1/signup", "/api/v1/signup"]);
  await expect(
    page.getByRole("heading", { name: "Setting up prod-one" }),
  ).toHaveCount(0);
  await expect.poll(() => openBodies).toEqual([null]);
  expect(violations).toEqual([]);
});

test("chooser enabled WITHOUT pinnedSignup keeps single-workspace flow even with canCreate: true, while multi-workspace explicit click still sends { installId } (#1178)", async ({
  page,
}) => {
  await page.route("https://opened.open-artifacts.app/**", (r) =>
    r.fulfill({ contentType: "text/html", body: "<h1>Opened</h1>" }),
  );

  // 1. Single workspace with canCreate: true and no pinnedSignup keeps existing setup flow (no chooser, no open body).
  const singleOpenBodies: unknown[] = [];
  await mount(page, {
    me: true,
    workspaceChooser: true,
    canCreate: true,
    signupStage: {
      stage: "ready",
      slug: "acme",
      host: "acme.open-artifacts.app",
    },
    workspaces: SAMPLE_WORKSPACES.slice(0, 1),
    openBodies: singleOpenBodies,
  });
  await expect(
    page.getByRole("heading", { name: "Choose a workspace" }),
  ).toHaveCount(0);
  await expect.poll(() => singleOpenBodies).toEqual([null]);
  // Wait for the first location.assign to settle before mounting the next scenario.
  await expect(page.getByRole("heading", { name: "Opened" })).toBeVisible();

  // 2. Multi-workspace chooser without pinnedSignup STILL opens clicked owned workspace with explicit { installId }.
  const multiOpenBodies: unknown[] = [];
  await mount(page, {
    me: true,
    workspaceChooser: true,
    canCreate: false,
    workspaces: SAMPLE_WORKSPACES,
    openBodies: multiOpenBodies,
  });
  await expect(
    page.getByRole("heading", { name: "Choose a workspace" }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Acme/ }).click();
  await expect
    .poll(() => multiOpenBodies)
    .toEqual([{ installId: "i00000000001" }]);
  await expect(page.getByRole("heading", { name: "Opened" })).toBeVisible();
});

test("toggling between workspace chooser and Create a workspace preserves Layers animation state (paused and running)", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1280, height: 820 });
  const violations = await mount(page, {
    me: true,
    workspaceChooser: true,
    workspaces: SAMPLE_WORKSPACES,
  });

  const sceneState = () =>
    page.evaluate(() => {
      const anims = (document.querySelector(".scene") as Element).getAnimations(
        { subtree: true },
      );
      const times = anims.map((a) => Number(a.currentTime ?? 0));
      return {
        states: anims.map((a) => a.playState),
        maxTime: times.length ? Math.max(...times) : 0,
      };
    });

  // While on the quiet chooser, #split-shell stays in layout (visibility:hidden)
  // so its CSS animations keep running without resetting, and its controls are hidden.
  await expect(
    page.getByRole("heading", { name: "Choose a workspace" }),
  ).toBeVisible();
  await expect(page.locator("#split-shell")).toBeHidden();
  await expect(
    page.locator("#split-shell").evaluate((el) => ({
      display: getComputedStyle(el).display,
      visibility: getComputedStyle(el).visibility,
    })),
  ).resolves.toEqual({ display: "grid", visibility: "hidden" });

  // Open Create a workspace and wait until animation progress is well past 0.
  await page.getByRole("button", { name: "Create a workspace" }).click();
  await expect(
    page.getByRole("heading", { name: "Choose your address" }),
  ).toBeVisible();
  await expect
    .poll(async () => (await sceneState()).maxTime)
    .toBeGreaterThan(200);

  // 1. Pause the Layers picture, go Back to chooser, then return to Create a workspace:
  // animation must remain paused at its saved frame (not reset to 0 / collapsed).
  await page.getByRole("button", { name: "Pause animation" }).click();
  await expect
    .poll(async () => (await sceneState()).states)
    .not.toContain("running");
  const pausedBefore = (await sceneState()).maxTime;
  expect(pausedBefore).toBeGreaterThan(200);

  await page.getByRole("button", { name: "Back" }).click();
  await expect(
    page.getByRole("heading", { name: "Choose a workspace" }),
  ).toBeVisible();
  await expect(page.locator("#split-shell")).toBeHidden();

  await page.getByRole("button", { name: "Create a workspace" }).click();
  await expect(
    page.getByRole("heading", { name: "Choose your address" }),
  ).toBeVisible();
  const pausedAfter = await sceneState();
  expect(pausedAfter.states).not.toContain("running");
  expect(pausedAfter.maxTime).toBeGreaterThanOrEqual(pausedBefore - 1);

  // 2. Resume the Layers picture, go Back to chooser, then return to Create a workspace:
  // animation must stay running and continue advancing (never restart from 0).
  await page.getByRole("button", { name: "Play animation" }).click();
  await expect
    .poll(async () => (await sceneState()).states)
    .toContain("running");
  const runningBefore = (await sceneState()).maxTime;
  expect(runningBefore).toBeGreaterThanOrEqual(pausedBefore - 1);

  await page.getByRole("button", { name: "Back" }).click();
  await expect(
    page.getByRole("heading", { name: "Choose a workspace" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Create a workspace" }).click();
  await expect(
    page.getByRole("heading", { name: "Choose your address" }),
  ).toBeVisible();
  const runningAfter = await sceneState();
  expect(runningAfter.states).toContain("running");
  expect(runningAfter.maxTime).toBeGreaterThanOrEqual(runningBefore);
  expect(violations).toEqual([]);
});

test("Apple cross-site form_post browser round trip attaches SameSite=None __Host- flow cookie and completes sign-in", async ({
  browser,
}) => {
  // Generate an ephemeral self-signed TLS cert for localhost + 127.0.0.1 so
  // real Chromium enforces HTTPS, __Host- cookie prefix rules, and cross-site
  // SameSite=None vs SameSite=Lax cookie rules across two distinct sites.
  const certDir = mkdtempSync(join(tmpdir(), "oa-apple-e2e-"));
  const keyPath = join(certDir, "key.pem");
  const certPath = join(certDir, "cert.pem");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  const tls = {
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
  };

  const stubDb = {
    prepare: () => ({
      bind: () => ({
        first: async () => null,
        all: async () => ({ results: [] }),
        run: async () => ({ success: true }),
      }),
    }),
  };
  const fakeSignupEnv = {
    APP_DOMAIN: "signup-e2e.test",
    ADMIN_SESSION_KEY: "0123456789abcdef0123456789abcdef",
    SIGNUP_PROVIDERS: "apple",
    SIGNUP_APPLE_CLIENT_ID: "apple-client",
    SIGNUP_APPLE_CLIENT_SECRET: "apple-secret",
    RL_PV_SIGNIN_IP: { limit: async () => ({ success: true }) },
    PLATFORM_DB: stubDb,
  } as unknown as Env;
  const VIRTUAL_SIGNUP_ORIGIN = "https://signup.signup-e2e.test";
  const NOW = 1_800_000_000_000;
  let callbackCookiesSeen = "";
  let landingCookiesSeen = "";
  let sessionSet = false;
  let signupOrigin = "";
  let appleOrigin = "";

  // Cross-site Apple IdP server on 127.0.0.1
  const appleServer = https.createServer(tls, (req, res) => {
    const url = new URL(req.url ?? "/", appleOrigin);
    const state = url.searchParams.get("state") ?? "";
    const redirectUri = (url.searchParams.get("redirect_uri") ?? "").replace(
      VIRTUAL_SIGNUP_ORIGIN,
      signupOrigin,
    );
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <form id="f" method="POST" action="${redirectUri}">
        <input type="hidden" name="code" value="apple-auth-code" />
        <input type="hidden" name="state" value="${state}" />
      </form>
      <script>document.getElementById("f").submit();</script>
    </body></html>`);
  });

  // Signup server on localhost — delegates verbatim to startExtraProvider & callbackExtraProvider
  const signupServer = https.createServer(tls, async (req, res) => {
    const url = new URL(req.url ?? "/", signupOrigin);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = Buffer.concat(chunks).toString("utf8");
    const fwdHeaders = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") fwdHeaders.set(k, v);
      else if (Array.isArray(v)) fwdHeaders.set(k, v.join("; "));
    }
    fwdHeaders.set("cf-connecting-ip", "192.0.2.99");

    if (url.pathname === "/auth/start/apple") {
      const out = await startExtraProvider(
        "apple",
        new Request(`${VIRTUAL_SIGNUP_ORIGIN}${url.pathname}${url.search}`, {
          method: "GET",
          headers: fwdHeaders,
        }),
        fakeSignupEnv,
        { now: () => NOW },
      );
      const loc = (out.headers.get("location") ?? "").replace(
        "https://appleid.apple.com",
        appleOrigin,
      );
      res.writeHead(out.status, {
        location: loc,
        // Emit the exact Apple SameSite=None __Host- cookie from startExtraProvider,
        // plus a SameSite=Lax probe cookie to prove Chromium drops Lax on cross-site POST.
        "set-cookie": [
          ...out.headers.getSetCookie(),
          signupFlowCookie("lax-probe"),
        ],
      });
      res.end();
      return;
    }

    if (url.pathname === "/auth/callback/apple" && req.method === "POST") {
      callbackCookiesSeen = req.headers.cookie ?? "";
      const out = await callbackExtraProvider(
        "apple",
        new Request(`${VIRTUAL_SIGNUP_ORIGIN}${url.pathname}`, {
          method: "POST",
          headers: fwdHeaders,
          body,
        }),
        fakeSignupEnv,
        {
          now: () => NOW,
          exchange: async () => ({
            sub: "apple:e2e-user-1",
            email: "maya@privaterelay.appleid.com",
            hd: null,
            authAt: Math.floor(NOW / 1000),
            provider: "apple",
            emailVerified: true,
          }),
        },
      );
      const setCookies = out.headers.getSetCookie();
      sessionSet = setCookies.some((c) => c.startsWith(`${SIGNUP_COOKIE}=`));
      const loc = (out.headers.get("location") ?? "").replace(
        VIRTUAL_SIGNUP_ORIGIN,
        signupOrigin,
      );
      res.writeHead(out.status, {
        location: loc,
        "set-cookie": setCookies,
      });
      res.end();
      return;
    }

    if (url.pathname === "/") {
      landingCookiesSeen = req.headers.cookie ?? "";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><body><h1>Signed in via Apple</h1></body></html>",
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await Promise.all([
    new Promise<void>((r) => signupServer.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => appleServer.listen(0, "127.0.0.1", () => r())),
  ]);
  const signupPort = (signupServer.address() as AddressInfo).port;
  const applePort = (appleServer.address() as AddressInfo).port;
  signupOrigin = `https://localhost:${signupPort}`;
  appleOrigin = `https://127.0.0.1:${applePort}`;

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  try {
    await page.goto(`${signupOrigin}/auth/start/apple`);
    await expect(
      page.getByRole("heading", { name: "Signed in via Apple" }),
    ).toBeVisible();
    expect(page.url()).toBe(`${signupOrigin}/`);
    // Real Chromium attached the SameSite=None __Host- Apple flow cookie on
    // the cross-site POST from 127.0.0.1 -> localhost, and dropped SameSite=Lax!
    expect(callbackCookiesSeen).toContain(`${SIGNUP_APPLE_FLOW_COOKIE}=`);
    expect(callbackCookiesSeen).not.toContain(`${SIGNUP_FLOW_COOKIE}=`);
    expect(sessionSet).toBe(true);
    // After the 303 redirect to /, the cleared Apple flow cookie is gone.
    expect(landingCookiesSeen).not.toContain(`${SIGNUP_APPLE_FLOW_COOKIE}=`);
  } finally {
    await context.close();
    await Promise.all([
      new Promise<void>((r) => signupServer.close(() => r())),
      new Promise<void>((r) => appleServer.close(() => r())),
    ]);
    rmSync(certDir, { recursive: true, force: true });
  }
});
