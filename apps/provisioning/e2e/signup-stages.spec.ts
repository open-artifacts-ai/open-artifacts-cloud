import { createHmac } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { SIGNUP_CSP, signupStatic } from "../src/signup/index.js";

// The sign-up page in a real browser, with the API mocked: every stage renders
// a heading (no empty header), and nothing trips the page's own CSP (no inline
// styles). With SHOTS_DIR set it also writes one screenshot per state, light
// and dark, desktop and phone.

const ORIGIN = "https://signup.test";
// What POST /auth/open answers: the #2026 silent sign-in hand-off URL.
const HANDOFF = "https://acme.open-artifacts.app/welcome?ticket=t1";
type Sc = {
  open?: boolean;
  me?: boolean;
  stage?: string;
  slug?: string;
  avail?: string;
  // when set, only these names are free (others read as taken)
  free?: string[];
  // Hold the response until the test releases it.
  slugGate?: Promise<void>;
  createCode?: string;
  createReady?: boolean;
  // the beta gate in GET /api/v1/signup (absent: as while sign-ups are open)
  gate?: string;
  // POST /api/v1/signup/waitlist: response gate, status and what was sent
  joinGate?: Promise<void>;
  joinStatus?: number;
  joined?: unknown[];
  // create answers 403 forbidden with details.reason (the not_invited race)
  createReason?: string;
  path?: string;
  // GET /api/v1/config billing flag (absent: true, as on staging)
  billing?: boolean;
  // GET /api/v1/config providers list (absent: default Google only)
  providers?: string[];
  // per-request override of GET /api/v1/signup (n counts calls, from 1)
  signup?: (n: number) => { status: number; body?: unknown };
};

async function mount(page: Page, sc: Sc): Promise<string[]> {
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
        open: sc.open !== false,
        appDomain: "open-artifacts.app",
        turnstileSiteKey: "1x00000000000000000000AA",
        billing: sc.billing !== false,
        ...(sc.providers ? { providers: sc.providers } : {}),
        docsUrl: "https://open-artifacts.com",
        githubUrl: "https://github.com/open-artifacts-ai/open-artifacts",
      });
    if (url.pathname === "/api/v1/me")
      return sc.me
        ? json({ principal: "user", email: "ada@acme.com", csrf: "c" })
        : json({ error: { code: "unauthorized" } }, 401);
    if (url.pathname === "/auth/open" && req.method() === "POST")
      return json({ url: HANDOFF });
    if (url.pathname === "/api/v1/signup" && sc.signup) {
      const o = sc.signup(++signupCalls);
      return json(o.body ?? {}, o.status);
    }
    if (url.pathname === "/api/v1/signup/waitlist" && req.method() === "POST") {
      sc.joined?.push(req.postDataJSON());
      await sc.joinGate;
      return sc.joinStatus && sc.joinStatus !== 200
        ? json({ error: { code: "internal" } }, sc.joinStatus)
        : json({ gate: "waitlisted" });
    }
    if (url.pathname === "/api/v1/signup")
      return json(
        sc.stage
          ? {
              stage: sc.stage,
              slug: sc.slug ?? "acme",
              host: `${sc.slug ?? "acme"}.open-artifacts.app`,
            }
          : { stage: "none", ...(sc.gate ? { gate: sc.gate } : {}) },
      );
    if (url.pathname.startsWith("/api/v1/slugs/")) {
      await sc.slugGate;
      return json({
        status: sc.free
          ? sc.free.includes(url.pathname.split("/").pop() ?? "")
            ? "ok"
            : "taken"
          : (sc.avail ?? "ok"),
      });
    }
    if (
      url.pathname === "/api/v1/installs" &&
      req.method() === "POST" &&
      sc.createReady
    )
      return json(
        { job: { status: "done" }, install: { state: "active", slug: "acme" } },
        202,
      );
    if (url.pathname === "/api/v1/installs" && req.method() === "POST")
      return json(
        {
          error: {
            code: sc.createCode ?? "forbidden",
            ...(sc.createReason
              ? { details: { reason: sc.createReason } }
              : {}),
          },
        },
        403,
      );
    return route.fulfill({ status: 404, body: "" });
  });
  await page.goto(`${ORIGIN}${sc.path ?? "/"}`);
  return violations;
}

const STAGE_HEADING: Record<string, RegExp> = {
  queued: /^Setting up acme$/,
  waiting_cap: /^Setting up acme$/,
  creating: /^Setting up acme$/,
  ready: /^Log in$/,
  failed: /^We couldn't set up acme$/,
};

for (const [stage, heading] of Object.entries(STAGE_HEADING)) {
  test(`stage ${stage}: heading first, steps under it, no CSP violations`, async ({
    page,
  }) => {
    await blockNavigation(page);
    const v = await mount(page, { me: true, stage });
    const panel = page.locator(".panel");
    await expect(panel.locator("h1")).toHaveText(heading);
    // the heading is the panel's first child: nothing blank above the divider
    expect(await panel.evaluate((p) => p.firstElementChild?.tagName)).toBe(
      "H1",
    );
    if (stage !== "ready")
      await expect(panel.locator(".steps li")).toHaveCount(3);
    else await expect(panel.locator(".steps")).toHaveCount(0);
    if (stage === "failed") {
      await expect(
        page.getByRole("button", { name: "Try again" }),
      ).toBeVisible();
    }
    expect(await page.locator("[style]").count()).toBe(0);
    expect(v).toEqual([]);
  });
}

test("failed: Try again returns to the form", async ({ page }) => {
  await mount(page, { me: true, stage: "failed" });
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator("h1")).toHaveText("Choose your address");
});

const SETUP_LEAD =
  "This usually takes about 5 minutes. You can close this tab. We'll email you when it's ready.";

const creating = (stage: string) => ({
  status: 200,
  body: { stage, slug: "acme", host: "acme.open-artifacts.app" },
});
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((hd) => {
    Object.defineProperty(document, "hidden", {
      value: hd,
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);

// Advance one poll interval and wait for its response body.
const tick = async (page: Page) => {
  const response = page.waitForResponse(`${ORIGIN}/api/v1/signup`);
  await page.clock.runFor(5000);
  await (await response).finished();
};

test("poll: skips while hidden, polls at once when the tab returns", async ({
  page,
}) => {
  await page.clock.install();
  let stage = "queued";
  let calls = 0;
  await mount(page, {
    me: true,
    stage: "queued",
    signup: () => {
      calls++;
      return creating(stage);
    },
  });
  await expect(page.locator(".panel .lead")).toHaveText(SETUP_LEAD);
  await setHidden(page, true);
  const hiddenAt = calls;
  await page.clock.runFor(15000);
  expect(calls).toBe(hiddenAt);
  stage = "waiting_cap";
  await setHidden(page, false);
  await expect(page.locator(".panel .lead")).toHaveText(
    "Lots of people are signing up right now. You're in line, and it starts on its own.",
  );
});

test("poll: notice after 3 failures, cleared on the next success", async ({
  page,
}) => {
  await page.clock.install();
  let fail = false;
  await mount(page, {
    me: true,
    stage: "queued",
    signup: () => (fail ? { status: 503 } : creating("queued")),
  });
  await expect(page.locator(".panel .lead")).toHaveText(SETUP_LEAD);
  fail = true;
  await tick(page);
  await tick(page);
  await expect(page.getByRole("status")).toHaveText("");
  await tick(page);
  await expect(page.getByRole("status")).toHaveText(
    "Can't reach the server. Retrying\u2026",
  );
  fail = false;
  await tick(page);
  await expect(page.getByRole("status")).toHaveText("");
});

test("poll: a 429 counts as a failure and keeps the stage", async ({
  page,
}) => {
  await page.clock.install();
  let bad = false;
  await mount(page, {
    me: true,
    stage: "queued",
    signup: () => (bad ? { status: 429 } : creating("queued")),
  });
  await expect(page.locator("h1")).toHaveText("Setting up acme");
  bad = true;
  await tick(page);
  await tick(page);
  await tick(page);
  await expect(page.getByRole("status")).toHaveText(
    "Can't reach the server. Retrying\u2026",
  );
  await expect(page.locator("h1")).toHaveText("Setting up acme");
});

for (const [name, gonesResp] of [
  ["stage none", { status: 200, body: { stage: "none" } }],
  ["404", { status: 404 }],
] as const)
  test(`poll: ${name} (signup gone) returns to the form`, async ({ page }) => {
    await page.clock.install();
    let gone = false;
    await mount(page, {
      me: true,
      stage: "queued",
      signup: () => (gone ? gonesResp : creating("queued")),
    });
    await expect(page.locator("h1")).toHaveText("Setting up acme");
    gone = true;
    await tick(page);
    await expect(page.locator("h1")).toHaveText("Choose your address");
  });

test("poll: a 401 goes to sign-in", async ({ page }) => {
  await page.clock.install();
  let expired = false;
  await mount(page, {
    me: true,
    stage: "queued",
    signup: () => (expired ? { status: 401 } : creating("queued")),
  });
  await expect(page.locator(".panel .lead")).toHaveText(SETUP_LEAD);
  expired = true;
  await tick(page);
  await expect(page.locator("h1")).toHaveText("Sign up or log in");
  await expect(
    page.getByRole("link", { name: "Continue with Google" }),
  ).toBeVisible();
});

test("taken: suggestions appear once, as chips", async ({ page }) => {
  await mount(page, { me: true, avail: "taken" });
  await page.locator("#slug").fill("acme");
  await expect(page.locator(".help")).toHaveText(
    "acme.open-artifacts.app is taken.",
  );
  await expect(page.locator(".sugg button")).toHaveCount(2);
});

test("cooling: Product's copy, with suggestions as for taken (cloud #108)", async ({
  page,
}) => {
  await mount(page, { me: true, avail: "cooling" });
  await page.locator("#slug").fill("acme");
  await expect(page.locator(".help")).toHaveText(
    "acme.open-artifacts.app was used recently and isn't available yet. Pick another address.",
  );
  await expect(page.locator(".sugg button")).toHaveCount(2);
});

test("form and closed pages have no inline styles and no CSP violations", async ({
  page,
}) => {
  for (const sc of [{ open: false }, { me: false }, { me: true }] as Sc[]) {
    const v = await mount(page, sc);
    await expect(page.locator("h1")).toBeVisible();
    expect(await page.locator("[style]").count()).toBe(0);
    expect(v).toEqual([]);
  }
});

test("closed view reads exactly, newcomer first", async ({ page }) => {
  await mount(page, { open: false });
  await expect(page.locator("h1")).toHaveText("Sign-ups are closed for now");
  await expect(page.locator(".panel > p").first()).toHaveText(
    "We're not opening new workspaces yet. You can run Open Artifacts yourself today.",
  );
  const run = page.getByRole("link", { name: "Run it yourself" });
  await expect(run).toHaveAttribute(
    "href",
    "https://docs.open-artifacts.com/technical-details/self-hosting-set-up",
  );
  await expect(run).toHaveClass(/pri/);
  await expect(page.locator(".or")).toHaveText("or");
  await expect(page.getByLabel("Already have a workspace?")).toBeVisible();
  const go = page.getByRole("button", { name: "Go to it" });
  await expect(go).not.toHaveClass(/pri/);
  await expect(page.locator(".panel .muted.small")).toHaveText(
    "It's open source and runs on your own account.",
  );
  // The account line sits right under "Run it yourself", before "or".
  await expect(run.locator("xpath=../following-sibling::*[1]")).toHaveText(
    "It's open source and runs on your own account.",
  );
  // Focus order follows the visual order: link, field, button.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const order = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll(".panel a,.panel input,.panel button"),
    ).map((e) => e.textContent || e.id),
  );
  expect(order.slice(-3)).toEqual(["Run it yourself", "go", "Go to it"]);
  // Today's behaviour: a bad slug shows the hint and stays put.
  await page.locator("#go").fill("-bad-");
  await go.click();
  await expect(page.locator("#go-help")).toHaveText(
    "Use letters, numbers and hyphens.",
  );
});

test("closed view: the account line is left-aligned under the button, like the column", async ({
  page,
}) => {
  await mount(page, { open: false });
  const line = page.locator(".panel .muted.small");
  expect(await line.evaluate((e) => getComputedStyle(e).textAlign)).toBe(
    "left",
  );
});

test("footer links: Docs, Privacy and Terms; no support@ anywhere", async ({
  page,
}) => {
  await mount(page, { me: true, stage: "failed" });
  const links = page.locator(".foot a");
  await expect(links).toHaveText(["Docs", "Privacy", "Terms"]);
  await expect(links.nth(1)).toHaveAttribute(
    "href",
    "https://open-artifacts.com/privacy/",
  );
  // A half-filled form survives reading them.
  for (const link of await links.all()) {
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  }
  await expect(
    page.getByRole("link", { name: "Email support" }),
  ).toHaveAttribute("href", "mailto:hello@open-artifacts.com");
});

const JOIN_LEAD =
  "We're letting people in a few at a time. We'll email you when it's your turn.";

test("beta: waitlist shows the join screen, a note is sent, then on the list", async ({
  page,
}) => {
  const joined: unknown[] = [];
  const v = await mount(page, { me: true, gate: "waitlist", joined });
  await expect(page.locator("h1")).toHaveText(
    "Open Artifacts is in private beta",
  );
  await expect(page.locator(".panel .lead")).toHaveText(JOIN_LEAD);
  await expect(page.locator(".who")).toContainText("ada@acme.com");
  await expect(page.getByRole("button", { name: "Not you?" })).toBeVisible();
  await expect(
    page.getByLabel("What would you use it for? (optional)"),
  ).toHaveAttribute("maxlength", "280");
  await expect(page.locator("#use")).toHaveAttribute("rows", "2");
  await page.locator("#use").fill("Client status pages");
  await page.getByRole("button", { name: "Join the waitlist" }).click();
  await expect(page.locator("h1")).toHaveText("You're on the list");
  await expect(page.locator(".panel .lead")).toHaveText(
    "We'll email ada@acme.com when you're in. Nothing else to do for now.",
  );
  expect(joined).toEqual([{ note: "Client status pages" }]);
  expect(await page.locator("[style]").count()).toBe(0);
  expect(v).toEqual([]);
});

test("beta: joining with no note sends none", async ({ page }) => {
  const joined: unknown[] = [];
  await mount(page, { me: true, gate: "waitlist", joined });
  await page.getByRole("button", { name: "Join the waitlist" }).click();
  await expect(page.locator("h1")).toHaveText("You're on the list");
  expect(joined).toEqual([{}]);
});

test("beta: sending state disables the field and button", async ({ page }) => {
  let release!: () => void;
  const joinGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await mount(page, { me: true, gate: "waitlist", joinGate });
  await page.locator("#use").fill("x");
  await page.getByRole("button", { name: "Join the waitlist" }).click();
  const btn = page.locator(".btn.cta");
  await expect(btn).toHaveText("Joining\u2026");
  await expect(btn).toBeDisabled();
  await expect(page.locator("#use")).toBeDisabled();
  await expect(page.locator("#use")).toHaveValue("x");
  release();
  await expect(page.locator("h1")).toHaveText("You're on the list");
});

test("beta: a failed join shows the error and keeps the note", async ({
  page,
}) => {
  await mount(page, { me: true, gate: "waitlist", joinStatus: 500 });
  await page.locator("#use").fill("keep me");
  await page.getByRole("button", { name: "Join the waitlist" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "That didn't save. Try again.",
  );
  await expect(page.locator("#use")).toHaveValue("keep me");
  await expect(
    page.getByRole("button", { name: "Join the waitlist" }),
  ).toBeEnabled();
});

test("beta: the counter shows 40 left, warns at 0, and typing stops at 280", async ({
  page,
}) => {
  await mount(page, { me: true, gate: "waitlist" });
  const cnt = page.locator("#use-count");
  await page.locator("#use").fill("a".repeat(239));
  await expect(cnt).toHaveText("");
  await page.locator("#use").fill("a".repeat(240));
  await expect(cnt).toHaveText("40 left");
  await page.locator("#use").fill("a".repeat(280));
  await expect(cnt).toHaveText("0 left");
  await expect(cnt).toHaveClass(/near/);
  await page.locator("#use").pressSequentially("b");
  await expect(page.locator("#use")).toHaveValue("a".repeat(280));
});

test("beta: waitlisted goes straight to on the list", async ({ page }) => {
  await mount(page, { me: true, gate: "waitlisted" });
  await expect(page.locator("h1")).toHaveText("You're on the list");
  await expect(page.locator("textarea")).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Run it yourself, free" }),
  ).toHaveAttribute(
    "href",
    "https://docs.open-artifacts.com/technical-details/self-hosting-set-up",
  );
});

test("beta: allowed goes to the address step as today", async ({ page }) => {
  await mount(page, { me: true, gate: "allowed", free: ["acme"] });
  await expect(page.locator("h1")).toHaveText("Choose your address");
});

test("beta: create answering 403 not_invited (a race) shows the join screen", async ({
  page,
}) => {
  await mount(page, {
    me: true,
    gate: "allowed",
    free: ["acme"],
    createReason: "not_invited",
  });
  await page.getByRole("button", { name: "Create my workspace" }).click();
  await expect(page.locator("h1")).toHaveText(
    "Open Artifacts is in private beta",
  );
});

test("closed view: field and Go to it read as one group (8px)", async ({
  page,
}) => {
  for (const size of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await mount(page, { open: false });
    const f = await page.locator(".field .in").boundingBox();
    const b = await page
      .getByRole("button", { name: "Go to it" })
      .boundingBox();
    if (!f || !b) throw new Error("no boxes");
    expect(Math.round(b.y - (f.y + f.height))).toBe(8);
  }
});

test("sign-in screen shows no pricing fine print (billing on/off, multi-provider, error notice)", async ({
  page,
}) => {
  for (const sc of [
    { me: false, billing: true },
    { me: false, billing: false },
    {
      me: false,
      billing: true,
      providers: ["google", "microsoft", "github", "apple"],
    },
    { me: false, billing: true, path: "/?error=denied" },
  ] as Sc[]) {
    await mount(page, sc);
    await expect(page.locator("h1")).toHaveText("Sign up or log in");
    await expect(page.locator(".panel .fine")).toHaveCount(0);
    await expect(page.locator(".panel")).not.toContainText("Solo:");
    await expect(page.locator(".panel")).not.toContainText(
      "Free during the private beta.",
    );
    await expect(page.locator(".panel")).not.toContainText("No card needed.");
  }
});

test("address step price line reads exactly", async ({ page }) => {
  await mount(page, { me: true, billing: true, free: ["acme"] });
  await expect(page.locator("h1")).toHaveText("Choose your address");
  await expect(page.locator(".panel .muted.small")).toHaveText(
    "Solo: free for 30 days, then $50 a year ($4.16 a month) or $5 a month. No card needed.",
  );
});

test("address step price line reads the beta wording when billing is off", async ({
  page,
}) => {
  await mount(page, { me: true, billing: false, free: ["acme"] });
  await expect(page.locator("h1")).toHaveText("Choose your address");
  await expect(page.locator(".panel .muted.small")).toHaveText(
    "Free during the private beta. No card needed.",
  );
});

for (const scheme of ["light", "dark"] as const)
  test(`header: the real Open Artifacts mark, ${scheme}, no placeholder`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await mount(page, { me: false });
    const mark = page.locator(".entry svg.wm");
    await expect(mark).toBeVisible();
    await expect(mark).toHaveAttribute("aria-label", "Open Artifacts");
    expect((await mark.boundingBox())?.height).toBe(30);
    // letters and frame follow the text colour, corners and square the accent
    const fills = await mark.evaluate((m) =>
      [...m.querySelectorAll("path")]
        .slice(0, 2)
        .map((p) => getComputedStyle(p).fill),
    );
    expect(fills).toEqual(
      scheme === "light"
        ? ["rgb(21, 24, 28)", "rgb(35, 80, 208)"]
        : ["rgb(233, 235, 238)", "rgb(127, 156, 255)"],
    );
    const icon = signupStatic(
      new Request(`${ORIGIN}/favicon.svg`),
      "/favicon.svg",
    );
    expect(icon?.headers.get("content-type")).toMatch(/^image\/svg\+xml/);
    expect(await icon?.text()).toContain("Open Artifacts");
    await expect(page.locator('link[rel="icon"]')).toHaveAttribute(
      "href",
      "/favicon.svg",
    );
  });

test("first screen: only Google, no address field", async ({ page }) => {
  await mount(page, { me: false });
  await expect(page.locator("h1")).toHaveText("Sign up or log in");
  await expect(
    page.getByRole("link", { name: "Continue with Google" }),
  ).toBeVisible();
  await expect(page.locator("input")).toHaveCount(0);
  await expect(page.locator(".panel p.lead").first()).toHaveText(
    "Use your Google account. If you already have a workspace, we'll take you to it.",
  );
});

test("address step: only free suggestions show, the first is prefilled", async ({
  page,
}) => {
  await mount(page, { me: true, free: ["ada", "acme-team"] });
  await expect(page.locator("h1")).toHaveText("Choose your address");
  await expect(page.locator(".chips .chip")).toHaveText(["ada", "acme-team"]);
  await expect(page.locator("#slug")).toHaveValue("ada");
  await expect(page.locator(".help")).toHaveText("ada is available");
  await expect(page.locator(".chip.sel")).toHaveText("ada");
  await page.getByRole("button", { name: "acme-team" }).click();
  await expect(page.locator("#slug")).toHaveValue("acme-team");
});

test("address step: late suggestions never overwrite what you typed or cleared", async ({
  page,
}) => {
  let release!: () => void;
  const slugGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await mount(page, { me: true, free: ["acme", "ada"], slugGate });
  await page.locator("#slug").fill("mine");
  await page.locator("#slug").fill("");
  release();
  await expect(page.locator(".chips .chip")).toHaveCount(2);
  await expect(page.locator("#slug")).toHaveValue("");
});

test("address step: back keeps you signed in", async ({ page }) => {
  await mount(page, { me: true, free: ["acme"] });
  await expect(page.locator("#slug")).toHaveValue("acme");
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.locator("h1")).toHaveText("Continue to Open Artifacts");
  await expect(page.locator(".who")).toContainText("Logged in as ada@acme.com");
  await expect(page.locator(".panel .fine")).toHaveCount(0);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("h1")).toHaveText("Choose your address");
});

test("address step: create starts from here", async ({ page }) => {
  await mount(page, { me: true, free: ["acme"] });
  let posted: unknown = null;
  await page.route(`${ORIGIN}/api/v1/installs`, (r) => {
    posted = r.request().postDataJSON();
    return r.fulfill({
      status: 202,
      contentType: "application/json",
      body: "{}",
    });
  });
  const btn = page.getByRole("button", { name: "Create my workspace" });
  await expect(btn).toBeEnabled();
  await btn.click();
  await expect(page.locator("h1")).toHaveText("Setting up acme");
  expect(posted).toMatchObject({ slug: "acme", turnstile: "tok" });
});

test("loading: the lead follows the stage, the steps stay", async ({
  page,
}) => {
  await page.clock.install();
  let stage = "queued";
  await mount(page, {
    me: true,
    stage: "queued",
    signup: () => creating(stage),
  });
  await expect(page.locator(".panel .lead")).toHaveText(SETUP_LEAD);
  await expect(page.locator(".steps li")).toHaveText([
    "Done: Address reserved",
    "In progress: Creating your workspace",
    "Not started: Sending your welcome email",
  ]);
  stage = "waiting_cap";
  await tick(page);
  await expect(page.locator(".panel .lead")).toHaveText(
    "Lots of people are signing up right now. You're in line, and it starts on its own.",
  );
  await expect(page.locator(".steps li")).toHaveCount(3);
  stage = "queued";
  await tick(page);
  await expect(page.locator(".panel .lead")).toHaveText(SETUP_LEAD);
});

// open-artifacts#2350: go straight in when creation finishes.
// Records top-level navigations and cancels them, so the page stays put (as
// when a browser blocks the redirect) and the timers keep running.
const blockNavigation = (page: Page) =>
  page.addInitScript(() => {
    const w = window as unknown as { __nav: string[] };
    w.__nav = [];
    (
      window as unknown as { navigation: EventTarget }
    ).navigation.addEventListener("navigate", (e) => {
      w.__nav.push(
        (e as unknown as { destination: { url: string } }).destination.url,
      );
      e.preventDefault();
    });
  });
const instance = async (page: Page) => {
  const hits: string[] = [];
  await page.route("https://acme.open-artifacts.app/**", (r) => {
    hits.push(r.request().url());
    return r.fulfill({ contentType: "text/html", body: "<h1>instance</h1>" });
  });
  return hits;
};

test("a completed create opens the workspace directly without a status poll", async ({
  page,
}) => {
  const hits = await instance(page);
  let reads = 0;
  await mount(page, {
    me: true,
    free: ["acme"],
    createReady: true,
    signup: () => {
      reads++;
      return { status: 200, body: { stage: "none", gate: "allowed" } };
    },
  });
  await page.getByRole("button", { name: "Create my workspace" }).click();
  await page.waitForURL(HANDOFF);
  expect(hits).toEqual([HANDOFF]);
  expect(reads).toBe(1);
});

test("ready: the transition from in progress opens the instance by hand-off", async ({
  page,
}) => {
  await page.clock.install();
  let stage = "creating";
  const hits = await instance(page);
  await mount(page, {
    me: true,
    stage: "creating",
    signup: () => creating(stage),
  });
  await expect(page.locator("h1")).toHaveText("Setting up acme");
  stage = "ready";
  await tick(page);
  await page.waitForURL(HANDOFF);
  expect(hits).toEqual([HANDOFF]);
});

test("ready: the Open your workspace fallback shows only after 3 s on the page", async ({
  page,
}) => {
  await page.clock.install();
  let stage = "creating";
  await blockNavigation(page);
  await mount(page, {
    me: true,
    stage: "creating",
    signup: () => creating(stage),
  });
  await expect(page.locator("h1")).toHaveText("Setting up acme");
  stage = "ready";
  await tick(page);
  const dom = () =>
    page.evaluate(() => ({
      h1: document.querySelector("h1")?.textContent,
      btn: [...document.querySelectorAll("a.btn")].map((a) => a.textContent),
      nav: (window as unknown as { __nav: string[] }).__nav,
    }));
  await expect.poll(dom).toEqual({
    h1: "Ready. Opening acme\u2026",
    btn: [],
    nav: [HANDOFF],
  });
  await page.clock.runFor(2000);
  expect((await dom()).btn).toEqual([]);
  await page.clock.runFor(1000);
  expect((await dom()).btn).toEqual(["Open your workspace"]);
  expect(page.url()).toBe(`${ORIGIN}/`);
});

test("returning owner: goes straight in, no checklist, button after 3 s, once per session", async ({
  page,
}) => {
  await page.clock.install();
  await blockNavigation(page);
  await mount(page, { me: true, stage: "ready" });
  const dom = () =>
    page.evaluate(() => ({
      h1: document.querySelector("h1")?.textContent,
      line: document.querySelector(".panel .lead")?.textContent,
      who: document.querySelector(".panel .who")?.textContent,
      steps: document.querySelectorAll(".steps").length,
      btn: [...document.querySelectorAll("a.btn")].map((a) => a.textContent),
      nav: (window as unknown as { __nav: string[] }).__nav,
    }));
  await expect.poll(dom).toEqual({
    h1: "Log in",
    who: "Logged in as ada@acme.comNot you?",
    line: "You have acme.open-artifacts.app.",
    steps: 0,
    btn: [],
    nav: [HANDOFF],
  });
  await page.clock.runFor(2000);
  expect((await dom()).btn).toEqual([]);
  await page.clock.runFor(1000);
  expect((await dom()).btn).toEqual(["Open acme.open-artifacts.app"]);
  // a reload in the same tab session does not redirect again
  await page.reload();
  await expect(page.locator("h1")).toHaveText("Log in");
  await expect(
    page.getByRole("link", { name: "Open acme.open-artifacts.app" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as unknown as { __nav: string[] }).__nav),
  ).toEqual([]);
});

test("returning owner: the hand-off navigates to the instance", async ({
  page,
}) => {
  const hits = await instance(page);
  await mount(page, { me: true, stage: "ready" });
  await page.waitForURL(HANDOFF);
  expect(hits).toEqual([HANDOFF]);
});

// The v10 Layers picture (dq3Yp4PywsnN2wrB v5, "Motion" and "Phone").
const animations = (page: Page) =>
  page.evaluate(() =>
    (document.querySelector(".scene") as Element)
      .getAnimations({ subtree: true })
      .map((a) => a.playState),
  );

for (const size of [
  { width: 1280, height: 820 },
  { width: 390, height: 844 },
]) {
  test(`picture ${size.width}px: moves, pauses, and does not restart between steps`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    const v = await mount(page, { me: true, free: ["acme"] });
    await expect(page.locator(".scene")).toHaveClass(/\ban\b/);
    expect(await animations(page)).toContain("running");
    const scene = await page.locator(".scene svg").elementHandle();
    await page.getByRole("button", { name: "Back" }).click();
    await expect(page.locator("h1")).toHaveText("Continue to Open Artifacts");
    expect(await scene?.evaluate((e) => e.isConnected)).toBe(true);
    await page.getByRole("button", { name: "Pause animation" }).click();
    await expect.poll(() => animations(page)).not.toContain("running");
    await page.getByRole("button", { name: "Play animation" }).click();
    await expect.poll(() => animations(page)).toContain("running");
    expect(v).toEqual([]);
  });

  test(`picture ${size.width}px: reduced motion starts still, the button plays it`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mount(page, { me: false });
    const play = page.getByRole("button", { name: "Play animation" });
    await expect(play).toBeVisible();
    // Labelled on the desktop tile; a round icon button on the phone band.
    await expect(play.locator("span")).toBeVisible({
      visible: size.width > 720,
    });
    expect(await animations(page)).toEqual([]);
    await play.click();
    await expect.poll(() => animations(page)).toContain("running");
    await expect(
      page.getByRole("button", { name: "Pause animation" }),
    ).toBeVisible();
  });
}

test("phone: the sky is a 148px band above the form, without people or labels", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mount(page, { me: false });
  const sky = await page.locator(".sky").boundingBox();
  const h1 = await page.locator("h1").boundingBox();
  expect(sky?.height).toBe(148);
  expect(h1?.y).toBeGreaterThan(148);
  await expect(page.locator(".scene .lbl").first()).toBeHidden();
  await expect(page.locator(".scene .pop").first()).toBeHidden();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test("tablet 768px: the phone layout, form centred at 480px, nothing clipped", async ({
  page,
}) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await mount(page, { me: true, free: ["acme"] });
  expect((await page.locator(".sky").boundingBox())?.height).toBe(148);
  const body = await page.locator(".entry .body").boundingBox();
  expect(body?.width).toBe(480);
  // centred in the 8px-guttered tile
  expect(Math.abs((body?.x ?? 0) - (768 - 480) / 2)).toBeLessThanOrEqual(1);
  expect(
    await page
      .locator("#slug")
      .evaluate((e: HTMLInputElement) => e.scrollWidth <= e.clientWidth),
  ).toBe(true);
});

test("waitlist: an empty counter takes no height", async ({ page }) => {
  await mount(page, { me: true, gate: "waitlist" });
  const field = await page.locator(".field .in").boundingBox();
  const button = await page
    .getByRole("button", { name: "Join the waitlist" })
    .boundingBox();
  expect((button?.y ?? 0) - (field?.y ?? 0) - (field?.height ?? 0)).toBe(28);
});

for (const width of [320, 375]) {
  test(`phone ${width}px: the pitch never runs into the picture`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    await mount(page, { me: false });
    const scene = page.locator(".scene");
    if (width < 360) {
      await expect(scene).toBeHidden();
      await expect(page.locator(".hold0")).toBeHidden();
    } else {
      const tag = await page.locator(".tag").boundingBox();
      const art = await page.locator(".scene > svg").boundingBox();
      expect((tag?.x ?? 0) + (tag?.width ?? 0)).toBeLessThanOrEqual(
        art?.x ?? 0,
      );
    }
  });
}

for (const stage of ["ready", "failed"]) {
  test(`${stage}: the longest address wraps inside the column at 390px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const slug = "northwindresearchandanalysisgrp1";
    // Already opened this session, so "ready" stays on the page.
    await page.addInitScript((s) => {
      sessionStorage.setItem(`oa-signup-opened:${s}.open-artifacts.app`, "1");
    }, slug);
    await mount(page, {
      me: true,
      stage,
      signup: () => ({
        status: 200,
        body: { stage, slug, host: `${slug}.open-artifacts.app` },
      }),
    });
    await expect(page.locator("h1")).toBeVisible();
    expect(
      await page.locator("h1").evaluate((e) => e.scrollWidth <= e.clientWidth),
    ).toBe(true);
  });
}

const SHOTS = process.env.SHOTS_DIR;
const STATES: Record<string, Sc & { act?: (p: Page) => Promise<void> }> = {
  closed: { open: false },
  "form-signed-out": { me: false },
  "form-notice-expired": { me: false, path: "/?error=expired" },
  "form-continue": {
    me: true,
    free: ["acme"],
    act: (p) => p.getByRole("button", { name: "Back" }).click(),
  },
  "form-signed-in-empty": { me: true, free: [] },
  "address-suggestions": { me: true, free: ["acme", "ada", "acme-team"] },
  "form-invalid": { me: true, act: (p) => p.locator("#slug").fill("-bad-") },
  "form-available": {
    me: true,
    avail: "ok",
    act: (p) => p.locator("#slug").fill("acme"),
  },
  "form-taken": {
    me: true,
    avail: "taken",
    act: (p) => p.locator("#slug").fill("acme"),
  },
  "beta-join": { me: true, gate: "waitlist" },
  "beta-join-near": {
    me: true,
    gate: "waitlist",
    act: (p) => p.locator("#use").fill("a".repeat(262)),
  },
  "beta-listed": { me: true, gate: "waitlisted" },
  "setup-queued": { me: true, stage: "queued" },
  "setup-waiting-cap": { me: true, stage: "waiting_cap" },
  "setup-creating": { me: true, stage: "creating" },
  "setup-returning": {
    me: true,
    stage: "ready",
    act: (p) => p.locator("h1").filter({ hasText: "Log in" }).waitFor(),
  },
  "setup-returning-fallback": {
    me: true,
    stage: "ready",
    act: (p) =>
      p
        .getByRole("link", { name: "Open acme.open-artifacts.app" })
        .waitFor({ timeout: 8000 }),
  },
  // seen going from in progress to ready (open-artifacts#2350)
  "setup-opening": {
    me: true,
    signup: (n) => creating(n === 1 ? "creating" : "ready"),
    act: (p) =>
      p
        .locator("h1")
        .filter({ hasText: "Ready. Opening" })
        .waitFor({ timeout: 9000 }),
  },
  "setup-immediate": {
    me: true,
    free: ["acme"],
    createReady: true,
    signup: () => ({ status: 200, body: { stage: "none", gate: "allowed" } }),
    act: async (p) => {
      await p.getByRole("button", { name: "Create my workspace" }).click();
      await p.locator("h1").filter({ hasText: "Ready. Opening" }).waitFor();
    },
  },
  "setup-opening-fallback": {
    me: true,
    signup: (n) => creating(n === 1 ? "creating" : "ready"),
    act: async (p) => {
      await p
        .getByRole("link", { name: "Open your workspace" })
        .waitFor({ timeout: 15000 });
    },
  },
  "setup-failed": { me: true, stage: "failed" },
};
test.describe("screenshots", () => {
  test.skip(!SHOTS, "set SHOTS_DIR to write screenshots");
  for (const [name, sc] of Object.entries(STATES))
    for (const scheme of ["light", "dark"] as const)
      for (const [dev, size] of [
        ["desktop", { width: 1280, height: 800 }],
        ["phone", { width: 390, height: 844 }],
      ] as const)
        test(`${name} ${scheme} ${dev}`, async ({ page }) => {
          await page.setViewportSize(size);
          await page.emulateMedia({
            colorScheme: scheme,
            reducedMotion: "reduce",
          });
          await blockNavigation(page);
          await mount(page, sc);
          await page.locator("h1").first().waitFor();
          await sc.act?.(page);
          if (sc.avail)
            await expect(
              page
                .getByText(sc.avail === "ok" ? /is available/ : /is taken/)
                .first(),
            ).toBeVisible();
          if (name === "address-suggestions")
            await page.locator(".chips .chip").first().waitFor();
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await page.screenshot({
            path: `${SHOTS}/${name}-${scheme}-${dev}.png`,
            fullPage: true,
          });
        });
});

const nonce = "n".repeat(32);
const challenge = "c".repeat(43);
const desktopPath = `/#desktop=${nonce}.${challenge}`;
const silent =
  "https://acme.open-artifacts.app/auth/login/google?silent=ticket&next=%2F";

test("Desktop auto-opens once when workspace becomes ready and binds the PKCE callback", async ({
  page,
}) => {
  await page.clock.install();
  let stage = "creating";
  const hits = await instance(page);
  const violations = await mount(page, {
    me: true,
    path: desktopPath,
    signup: () => creating(stage),
  });
  await page.route(`${ORIGIN}/auth/open`, (route) =>
    route.fulfill({ json: { url: silent, silent: true } }),
  );
  await expect(page.getByText("Creating your workspace")).toBeVisible();
  expect(page.url()).toBe(`${ORIGIN}/`);
  expect(hits).toEqual([]);
  stage = "ready";
  await tick(page);
  await page.waitForURL("https://acme.open-artifacts.app/auth/login/google?**");
  const login = new URL(page.url());
  expect(login.searchParams.get("silent")).toBe("ticket");
  const next = new URL(login.searchParams.get("next") ?? "", login.origin);
  expect(next.pathname).toBe("/auth/desktop/authorize");
  const mac = createHmac("sha256", nonce).update("acme").digest("base64url");
  expect(Object.fromEntries(next.searchParams)).toEqual({
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: challenge,
    state: `${mac}.acme`,
    redirect_uri: "open-artifacts://auth/callback",
  });
  expect(page.url()).not.toContain(nonce);
  expect(violations).toEqual([]);
});

test("Desktop auto-open sessionStorage guard prevents reload/failure loops and keeps manual retry working", async ({
  page,
}) => {
  await page.clock.install();
  const hits = await instance(page);
  let stage = "creating";
  let openCalls = 0;
  let silentOk = false;
  await mount(page, {
    me: true,
    path: desktopPath,
    signup: () => creating(stage),
  });
  await page.route(`${ORIGIN}/auth/open`, (route) => {
    openCalls++;
    return route.fulfill({
      json: { url: silent, silent: silentOk },
    });
  });
  await expect(page.getByText("Creating your workspace")).toBeVisible();
  // Transition to ready with failing silent handoff: tries once, falls back to viewDesktop(true), never loops.
  stage = "ready";
  await tick(page);
  await expect(
    page.getByRole("heading", { name: "Didn’t open?" }),
  ).toBeVisible();
  await expect(page.getByText(/Choose Open when/)).toBeVisible();
  expect(openCalls).toBe(1);
  expect(hits).toEqual([]);
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("oa-signup-desktop-opened:acme"),
    ),
  ).toBe("1");

  // Reloading in the same tab session does not re-trigger auto-open and keeps all ready controls intact.
  silentOk = true;
  await page.reload();
  await expect(page.getByText("Your workspace is ready")).toBeVisible();
  await expect(page.getByText("Open in Open Artifacts Desktop")).toBeVisible();
  await expect(page.getByText("Continue in browser")).toBeVisible();
  await expect(page.getByText("Didn’t open?")).toBeVisible();
  expect(openCalls).toBe(1);
  expect(hits).toEqual([]);

  // Manual click on Open in Open Artifacts Desktop still retries and navigates.
  await page.getByText("Open in Open Artifacts Desktop").click();
  await page.waitForURL("https://acme.open-artifacts.app/auth/login/google?**");
  expect(openCalls).toBe(2);
  expect(hits).toHaveLength(1);
});

test("Desktop intent survives Google once and Continue in browser uses the normal handoff", async ({
  page,
}) => {
  await instance(page);
  await mount(page, { path: desktopPath });
  await page.route(`${ORIGIN}/auth/start`, (route) =>
    route.fulfill({ contentType: "text/html", body: "Google" }),
  );
  await page.getByText("Continue with Google").click();
  await page.waitForURL(`${ORIGIN}/auth/start`);
  await mount(page, { me: true, stage: "ready" });
  await expect(page.getByText(/Choose Open when/)).toBeVisible();
  await page.reload();
  await expect(page.getByText("Your workspace is ready")).toBeVisible();
  await page.getByText("Didn’t open?").click();
  await expect(page.getByText(/Choose Open when/)).toBeVisible();
  expect(
    await page.evaluate(() => sessionStorage.getItem("oa-signup-desktop")),
  ).toBeNull();
  await page.getByText("Continue in browser").click();
  await page.waitForURL(HANDOFF);
});

test("malformed Desktop parameters preserve ordinary automatic web signup", async ({
  page,
}) => {
  await instance(page);
  await mount(page, {
    me: true,
    stage: "ready",
    path: `${desktopPath}&redirect_uri=https://evil.example`,
  });
  await page.waitForURL(HANDOFF);
});

test("a mismatched ticket destination cannot receive the Desktop challenge", async ({
  page,
}) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("oa-signup-desktop-opened:acme", "1");
  });
  await mount(page, { me: true, stage: "ready", path: desktopPath });
  await page.route(`${ORIGIN}/auth/open`, (route) =>
    route.fulfill({
      json: { silent: true, url: silent.replace("acme.", "other.") },
    }),
  );
  await page.getByText("Open in Open Artifacts Desktop").click();
  await expect(page.getByText(/Choose Open when/)).toBeVisible();
  await expect(page.getByText("Continue in browser")).toBeVisible();
  expect(page.url()).toBe(`${ORIGIN}/`);
});

async function expectExpiredDesktop(page: Page, slug = "acme") {
  await expect(
    page.getByRole("heading", { name: "This link has expired" }),
  ).toBeVisible();
  await expect(page.locator(".webcase p")).toHaveText(
    "Return to Desktop and sign in again.",
  );
  const who = page.locator(".webcase .who");
  await expect(who).toBeVisible();
  await expect(who.locator("b")).toHaveText(slug);
  await expect(who.locator("span")).toHaveText(`${slug}.open-artifacts.app`);
  await expect(page.getByText("Open in Open Artifacts Desktop")).toHaveCount(0);
  await expect(page.locator(".webcase a, .webcase button")).toHaveText([
    "Continue in browser",
  ]);
}

test("Desktop ready expires after 30 minutes and keeps only the working browser link", async ({
  page,
}) => {
  await page.clock.install();
  await page.addInitScript(() => {
    sessionStorage.setItem("oa-signup-desktop-opened:acme", "1");
  });
  const hits = await instance(page);
  await mount(page, { me: true, stage: "ready", path: desktopPath });
  await expect(page.getByText("Your workspace is ready")).toBeVisible();
  await page.clock.fastForward(30 * 60_000);
  await expectExpiredDesktop(page);
  await page.reload();
  await expectExpiredDesktop(page);
  expect(hits).toEqual([]);
  await page.getByRole("link", { name: "Continue in browser" }).click();
  await page.waitForURL(HANDOFF);
});

test("expired Desktop ready state does not auto-invoke openDesktop", async ({
  page,
}) => {
  await page.clock.install();
  let stage = "creating";
  const attempts: string[] = [];
  await mount(page, {
    me: true,
    path: desktopPath,
    signup: () => creating(stage),
  });
  page.on("request", (req) => {
    if (req.url() === `${ORIGIN}/auth/open`) attempts.push(req.url());
  });
  await expect(page.getByText("Creating your workspace")).toBeVisible();
  await page.clock.setSystemTime(
    new Date(
      await page.evaluate(() => history.state.desktop.start + 30 * 60_000),
    ),
  );
  stage = "ready";
  await tick(page);
  await expectExpiredDesktop(page);
  expect(attempts).toEqual([]);
  expect(page.url()).toBe(`${ORIGIN}/`);
});

test("a click after expiry cannot start Desktop authorization even if the timer is delayed", async ({
  page,
}) => {
  await page.clock.install();
  await page.addInitScript(() => {
    sessionStorage.setItem("oa-signup-desktop-opened:acme", "1");
  });
  await mount(page, { me: true, stage: "ready", path: desktopPath });
  const open = page.getByText("Open in Open Artifacts Desktop");
  await expect(open).toBeVisible();
  const attempts: string[] = [];
  page.on("request", (req) => {
    if (req.url() === `${ORIGIN}/auth/open`) attempts.push(req.url());
  });
  // Change wall time without firing timers, as in a suspended tab.
  await page.clock.setSystemTime(
    new Date(
      await page.evaluate(() => history.state.desktop.start + 30 * 60_000),
    ),
  );
  await open.click();
  await expectExpiredDesktop(page);
  expect(attempts).toEqual([]);
  expect(page.url()).toBe(`${ORIGIN}/`);
});

test("a Desktop ticket arriving after expiry cannot start authorization", async ({
  page,
}) => {
  await page.clock.install();
  await page.addInitScript(() => {
    sessionStorage.setItem("oa-signup-desktop-opened:acme", "1");
  });
  await mount(page, { me: true, stage: "ready", path: desktopPath });
  await page.route(`${ORIGIN}/auth/open`, async (route) => {
    await page.clock.setSystemTime(
      new Date(await page.evaluate(() => Date.now() + 30 * 60_000)),
    );
    await route.fulfill({ json: { url: silent, silent: true } });
  });
  await page.getByText("Open in Open Artifacts Desktop").click();
  await expectExpiredDesktop(page);
  expect(page.url()).toBe(`${ORIGIN}/`);
});

for (const colorScheme of ["light", "dark"] as const) {
  for (const stage of ["creating", "ready", "expired"] as const) {
    test(`Desktop ${stage} fits a 32-character workspace at 390px in ${colorScheme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const slug = "w".repeat(32);
      if (stage === "expired") await page.clock.install();
      if (stage !== "creating") {
        await page.addInitScript((s) => {
          sessionStorage.setItem(`oa-signup-desktop-opened:${s}`, "1");
        }, slug);
      }
      await mount(page, {
        me: true,
        stage: stage === "expired" ? "ready" : stage,
        slug,
        path: desktopPath,
      });
      if (stage === "expired") {
        await expect(page.getByText("Your workspace is ready")).toBeVisible();
        await page.clock.fastForward(30 * 60_000);
        await expectExpiredDesktop(page, slug);
      }
      const panel = page.locator(".webcase .panel");
      await expect(panel).toContainText(slug);
      if (SHOTS)
        await page.screenshot({
          path: `${SHOTS}/desktop-${stage}-${colorScheme}-390.png`,
        });
      expect(
        await panel.evaluate((el) => {
          const root = document.documentElement;
          return {
            panel: el.scrollWidth - el.clientWidth,
            page: root.scrollWidth - root.clientWidth,
          };
        }),
      ).toEqual({ panel: 0, page: 0 });
    });
  }
}

for (const error of ["denied", "expired"]) {
  test(`Desktop launch survives reload after Google returns ${error}`, async ({
    page,
  }) => {
    await mount(page, { path: desktopPath });
    await page.route(`${ORIGIN}/auth/start`, (route) =>
      route.fulfill({ contentType: "text/html", body: "Google" }),
    );
    await page.getByText("Continue with Google").click();
    await page.waitForURL(`${ORIGIN}/auth/start`);
    await page.goto(`${ORIGIN}/?error=${error}`);
    await expect(page.getByRole("alert")).toBeVisible();
    expect(page.url()).toBe(`${ORIGIN}/`);
    await page.reload();
    expect(await page.evaluate(() => history.state?.desktop?.hash)).toBe(
      desktopPath.slice(1),
    );
  });
}
