import { expect, type Page, test } from "@playwright/test";
import { SIGNUP_CSP } from "../src/signup/index.js";
import { sharingAsset } from "../src/signup/sharing.js";

const origin = "https://signup.test";
const from = { installId: "iaaaaaaaaaaa", appHost: "bob.example" };
const to = { installId: "ibbbbbbbbbbb", appHost: "acme.example" };
async function openSignup(page: Page, initial = false) {
  const writes: unknown[] = [];
  const state = {
    email: "bob@acme.example",
    generation: initial ? 0 : 1,
    options: [from, to],
    status: 204,
  };
  await page.route(`${origin}/**`, async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.pathname === "/api/v1/me")
      return route.fulfill({
        json: { principal: "user", email: state.email, csrf: "proof" },
      });
    if (url.pathname === "/auth/start")
      return route.fulfill({
        contentType: "text/html",
        body: '<script>location.replace("/sharing?signed")</script>',
      });
    if (url.pathname === "/sharing/home") {
      if (req.method() === "PUT") {
        writes.push({
          body: req.postDataJSON(),
          csrf: req.headers()["x-csrf-token"],
        });
        return route.fulfill({ status: state.status });
      }
      return route.fulfill({
        json: {
          options: state.options,
          installId: initial ? null : from.installId,
          generation: state.generation,
        },
      });
    }
    if (url.pathname === "/favicon.svg") return route.fulfill({ status: 204 });
    const response = sharingAsset(url.pathname);
    return route.fulfill({
      body: await response.text(),
      headers: {
        "content-type": response.headers.get("content-type") ?? "",
        "content-security-policy": SIGNUP_CSP,
      },
    });
  });
  await page.route("https://bob.example/**", (route) =>
    route.fulfill({ body: "Confirmed by the current workspace" }),
  );
  await page.goto(`${origin}/sharing`);
  const click = (name: string) =>
    page.getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("radio")).toHaveCount(0);
  return { click, state, writes };
}

async function setup(page: Page, initial = false) {
  const { click, state, writes } = await openSignup(page, initial);
  await click("Continue with Google");
  await page.getByRole("radio", { name: to.appHost }).check();
  return { click, state, writes };
}

test("a move needs a second sign-in and an explicit save", async ({ page }) => {
  const { click, writes } = await setup(page);
  await click("Review move");
  await click("Open current home");
  await expect(page).toHaveURL(/^https:\/\/bob.example\/settings\/profile#/);
  const params = new URLSearchParams(new URL(page.url()).hash.slice(1));
  expect(Object.fromEntries(params)).toEqual({
    installId: to.installId,
    generation: "1",
    appHost: to.appHost,
  });
  await page.goto(`${origin}/sharing#finish`);
  await click("Continue with Google");
  await expect(
    page.getByRole("heading", { name: "Save your sharing home" }),
  ).toBeVisible();
  expect(writes).toEqual([]);
  await click("Save home");
  await expect(page.getByText("Sharing home saved")).toBeVisible();
  expect(writes).toEqual([
    { csrf: "proof", body: { installId: to.installId, generation: 1 } },
  ]);
});
for (const changed of ["email", "generation", "destination"] as const) {
  test(`requires review on changed ${changed}`, async ({ page }) => {
    const { click, writes, state } = await setup(page);
    await click("Review move");
    await click("Open current home");
    if (changed === "email") state.email = "other@example.org";
    if (changed === "generation") state.generation++;
    if (changed === "destination") state.options = [from];
    await page.goto(`${origin}/sharing#finish`);
    await click("Continue with Google");
    await expect(
      page.getByText("Review your sharing home again"),
    ).toBeVisible();
    expect(writes).toEqual([]);
  });
}
test("a first choice can retry without losing the destination", async ({
  page,
}) => {
  const { click, writes, state } = await setup(page, true);
  state.status = 503;
  await click("Save home");
  await expect(page.getByRole("alert")).toBeVisible();
  state.status = 204;
  await click("Retry");
  await expect(page.getByText("Sharing home saved")).toBeVisible();
  expect(writes[0]).toEqual(writes[1]);
});
test("an expired session requires a fresh sign-in and a conflict reloads choices", async ({
  page,
}) => {
  const { click, writes, state } = await setup(page, true);
  state.status = 401;
  await click("Save home");
  await expect(page.getByText(/Your sign-in expired/)).toBeVisible();
  await click("Continue with Google");
  await page.getByRole("radio", { name: to.appHost }).check();
  state.status = 409;
  await click("Save home");
  await click("Reload choices");
  await expect(page.getByRole("button", { name: "Save home" })).toBeDisabled();
  expect(writes).toHaveLength(2);
});
test("a return without a matching move cannot save", async ({ page }) => {
  const { writes } = await setup(page);
  await page.goto(`${origin}/sharing#finish`);
  await expect(page.getByText("Review your sharing home again")).toBeVisible();
  expect(writes).toEqual([]);
});

function holdRequest() {
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

test("loading shows only the freshly verified account, including on Retry", async ({
  page,
}) => {
  const { click, state } = await openSignup(page);
  const identity = page.locator(".hm-note");
  for (const [index, email] of [state.email, "changed@example.org"].entries()) {
    const me = holdRequest();
    const choices = holdRequest();
    state.email = email;
    await page.route(
      `${origin}/api/v1/me`,
      async (route) => {
        await me.pending;
        await route.fallback();
      },
      { times: 1 },
    );
    await page.route(
      `${origin}/sharing/home`,
      async (route) => {
        await choices.pending;
        if (index === 0) await route.fulfill({ status: 503 });
        else await route.fallback();
      },
      { times: 1 },
    );
    const verifying = page.waitForRequest(`${origin}/api/v1/me`);
    await click(index === 0 ? "Continue with Google" : "Retry");
    await verifying;
    await expect(page.getByText("Loading workspaces")).toBeVisible();
    await expect(identity).toHaveCount(0);
    const loading = page.waitForRequest(`${origin}/sharing/home`);
    me.release();
    await loading;
    await expect(identity).toHaveText(email);
    await expect(identity).toBeVisible();
    await expect(page.getByText("Loading workspaces")).toBeVisible();
    choices.release();
    if (index === 0) await expect(page.getByRole("alert")).toBeVisible();
    else await expect(page.getByRole("radiogroup")).toBeVisible();
    await expect(identity).toHaveText(email);
  }
});
