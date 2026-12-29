import { expect, test } from "@playwright/test";

test("signed in: / shows the shell and Installs", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Platform admin").first()).toBeVisible();
  await expect(page.getByText("admin@example.com")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Installs" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Agent tokens" })).toBeVisible();
});

test("401 on /api/v1/me sends / to sign-in", async ({ page }) => {
  await page.goto("/installs?mock=unauth");
  await expect(page).toHaveURL(
    /\/sign-in\?return=%2Finstalls%3Fmock%3Dunauth$/,
  );
  await expect(
    page.getByRole("link", { name: "Sign in with Google" }),
  ).toBeVisible();
});

test("/sign-in renders its error state", async ({ page }) => {
  await page.goto("/sign-in?error=expired");
  await expect(page.getByRole("alert")).toContainText("took too long");
});

test("create an install, land on its job, open the install", async ({
  page,
}) => {
  await page.goto("/installs/new");
  await page.getByLabel("Slug").fill("e2e-fresh");
  await page.getByLabel("Owner email").fill("owner@example.com");
  await expect(
    page.getByText("e2e-fresh.open-artifacts-staging.app is available."),
  ).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Release" })).toHaveText(
    "1.42.0 (latest)",
  );
  await page.getByRole("button", { name: "Create install" }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9A-Z]{26}$/);
  await expect(
    page.getByRole("heading", { name: "Creating e2e-fresh" }),
  ).toBeVisible();
  // The dev mock moves the job on by itself: queued, running, then done.
  await expect(page.getByTestId("status")).toContainText("done", {
    timeout: 15_000,
  });
  await page.getByRole("link", { name: "e2e-fresh" }).click();
  await expect(page.getByRole("heading", { name: "e2e-fresh" })).toBeVisible();
  await expect(page.getByTestId("state")).toHaveText("Active");
});

test("mint a token and see its secret once", async ({ page }) => {
  await page.goto("/tokens");
  // Dev seeds one OAuth grant; both Kinds show once the token is minted.
  await expect(page.getByRole("row", { name: /Claude Code/ })).toContainText(
    "Signed in (OAuth)",
  );
  await page.getByRole("button", { name: "Mint token" }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Label").fill("e2e token");
  await form.getByRole("button", { name: "Mint token" }).click();
  const minted = page.getByTestId("secret");
  await expect(minted).toContainText("Token minted");
  await expect(minted).toContainText("Copy it now. It won't be shown again.");
  await expect(minted).toContainText("or when you sign out");
  await minted.getByRole("button", { name: "Done" }).click();
  await expect(minted).toHaveCount(0);
  await expect(page.getByRole("row", { name: /e2e token/ })).toContainText(
    "Token (oat_)",
  );
  await expect(
    page.getByText("2 of 5 live. Every token ends with your admin session."),
  ).toBeVisible();
});

// The dev mock keeps its state in the page: use in-app links, not page.goto, between steps.
test.describe("lifecycle", () => {
  // Each job takes about 3 s in the dev mock; a few tests run two.
  test.describe.configure({ timeout: 60_000 });
  const LEO = "ileoabcdefg2";
  const ACME = "iacmeabcdef3";
  const BROKEN_JOB = "01JD7Z9W5Q8X3N4M2K1H0G9F8F";
  // On a job page the only status is the header's screen-reader text, " · done".
  const jobDone = async (page: import("@playwright/test").Page) => {
    await expect(page).toHaveURL(/\/jobs\/[0-9A-Z]{26}$/);
    await expect(page.getByTestId("status")).toHaveText(/^\s*· done$/, {
      timeout: 15_000,
    });
  };

  test("upgrade to another release", async ({ page }) => {
    // Every seeded install is on the platform's release (1.42.0), which R5
    // would refuse to go below (downgrade_refused). So create one on 1.41.2,
    // then upgrade it to 1.42.0, a pair the real API accepts.
    await page.goto("/installs/new");
    await page.getByLabel("Slug").fill("e2e-upgrade");
    await page.getByLabel("Owner email").fill("owner@example.com");
    await expect(
      page.getByText("e2e-upgrade.open-artifacts-staging.app is available."),
    ).toBeVisible();
    const release = page.getByRole("combobox", { name: "Release" });
    await release.click();
    await page.getByRole("option", { name: "1.41.2", exact: true }).click();
    await expect(release).toHaveText("1.41.2");
    await page.getByRole("button", { name: "Create install" }).click();
    await jobDone(page);
    await page.getByRole("link", { name: "e2e-upgrade" }).first().click();
    await expect(
      page.getByRole("heading", { name: "e2e-upgrade" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Upgrade" }).click();
    const dialog = page.getByRole("dialog");
    const version = dialog.getByRole("combobox", { name: "Version" });
    await expect(version).toHaveText("The platform's release");
    await version.click();
    // Only releases above the install's own are offered.
    await expect(
      page.getByRole("option", { name: "1.41.2", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("option", { name: "1.42.0", exact: true }).click();
    await expect(version).toHaveText("1.42.0");
    await dialog.getByRole("button", { name: "Upgrade" }).click();
    await expect(
      page.getByRole("heading", { name: "Upgrading e2e-upgrade" }),
    ).toBeVisible();
    await jobDone(page);
    await page.getByRole("link", { name: "e2e-upgrade" }).first().click();
    await expect(page.getByText("1.42.0").first()).toBeVisible();
  });

  test("pause with a reason", async ({ page }) => {
    await page.goto(`/installs/${ACME}`);
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("button", { name: "Pause acme" }),
    ).toBeDisabled();
    await dialog.getByLabel("Reason").fill("Billing hold");
    await dialog.getByRole("button", { name: "Pause acme" }).click();
    await expect(
      page.getByRole("heading", { name: "Pausing acme" }),
    ).toBeVisible();
    await jobDone(page);
    await page.getByRole("link", { name: "acme" }).first().click();
    await expect(page.getByTestId("state")).toHaveText("Paused");
  });

  test("delete needs the slug typed", async ({ page }) => {
    await page.goto(`/installs/${LEO}`);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const go = dialog.getByRole("button", { name: "Delete leo" });
    await expect(go).toBeDisabled();
    await dialog.getByRole("textbox").fill("lea");
    await expect(go).toBeDisabled();
    await dialog.getByRole("textbox").fill("leo");
    await expect(go).toBeEnabled();
    await go.click();
    await expect(
      page.getByRole("heading", { name: "Deleting leo" }),
    ).toBeVisible();
    await jobDone(page);
    await page.getByRole("link", { name: "leo" }).first().click();
    await expect(page.getByTestId("state")).toHaveText("Deleted, restorable");
  });

  test("purge sends a stale sign-in to a fresh one, returning to the install", async ({
    page,
  }) => {
    let start = "";
    await page.route("**/auth/start*", (route) => {
      start = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: "<h1>Sign in</h1>",
      });
    });
    await page.goto(`/installs/${LEO}`);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("dialog").getByRole("textbox").fill("leo");
    await page.getByRole("button", { name: "Delete leo" }).click();
    await jobDone(page);
    await page.getByRole("link", { name: "leo" }).first().click();
    await page.getByRole("button", { name: "Purge" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Sign in again to continue.");
    await dialog.getByRole("button", { name: "Sign in again" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/auth/start\\?reauth=1&return=%2Finstalls%2F${LEO}$`),
    );
    expect(start).toContain("reauth=1");
  });

  test("purge after a fresh sign-in needs the slug typed", async ({ page }) => {
    await page.goto("/installs?mock=fresh");
    await page.getByRole("link", { name: "leo" }).first().click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("dialog").getByRole("textbox").fill("leo");
    await page.getByRole("button", { name: "Delete leo" }).click();
    await jobDone(page);
    await page.getByRole("link", { name: "leo" }).first().click();
    await page.getByRole("button", { name: "Purge" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).not.toContainText("Sign in again");
    const go = dialog.getByRole("button", { name: "Delete leo for good" });
    await expect(go).toBeDisabled();
    await dialog.getByRole("textbox").fill("lea");
    await expect(go).toBeDisabled();
    await dialog.getByRole("textbox").fill("leo");
    await expect(go).toBeEnabled();
    await go.click();
    await expect(page).toHaveURL(/\/jobs\/[0-9A-Z]{26}$/);
    await expect(
      page.getByRole("heading", { name: "Deleting for good leo" }),
    ).toBeVisible();
    await jobDone(page);
    await page.getByRole("link", { name: "leo" }).first().click();
    await expect(page.getByTestId("state")).toHaveText("Purged");
  });

  test("retry a failed create from its job", async ({ page }) => {
    await page.goto(`/jobs/${BROKEN_JOB}`);
    await expect(page.getByTestId("job-error")).toContainText("Create stopped");
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page).not.toHaveURL(new RegExp(`${BROKEN_JOB}$`));
    await expect(page.getByRole("heading", { name: /broken/ })).toBeVisible();
    await jobDone(page);
    await page.getByRole("link", { name: "broken" }).first().click();
    await expect(page.getByTestId("state")).toHaveText("Active");
  });
});

test("Beta: approve one, bulk approve with a confirm, an Add error, decline and remove", async ({
  page,
}) => {
  await page.goto("/beta");
  await expect(page.getByRole("heading", { name: "Beta" })).toBeVisible();
  await expect(
    page.getByText("Choose who can sign up while sign-ups are by invite."),
  ).toBeVisible();
  const waitlist = page.getByRole("table", { name: "Waitlist" });
  await expect(waitlist.getByRole("row")).toHaveCount(5);
  // One Approve is one click: no confirm.
  await waitlist
    .getByRole("row", { name: /sam.rivera@northwind.io/ })
    .getByRole("button", { name: "Approve" })
    .click();
  await expect(page.getByTestId("beta-toast")).toContainText(
    "Approved sam.rivera@northwind.io. We emailed them.",
  );
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Approve selected confirms.
  await page.getByLabel("Select maya@acme.com").click();
  await page.getByLabel("Select ines@studiolumen.co").click();
  await page.getByRole("button", { name: "Approve selected" }).click();
  await expect(
    page.getByRole("heading", { name: "Approve 2 people?" }),
  ).toBeVisible();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Approve" })
    .click();
  await expect(page.getByTestId("beta-toast")).toContainText(
    "Approved 2 people. We emailed them.",
  );
  // Add names the first bad entry and keeps the text.
  const box = page.getByLabel("Emails or domains to allow");
  const sendInvite = page.getByRole("checkbox", { name: "Send invite email" });
  await expect(sendInvite).toBeChecked();
  await box.fill("lee@initech.com, acme, @gmail.com");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByTestId("beta-add-err")).toHaveAttribute(
    "role",
    "alert",
  );
  await expect(page.getByTestId("beta-add-err")).toContainText(
    `"acme" isn't an email address or a domain like @acme.com.`,
  );
  await expect(box).toHaveValue("lee@initech.com, acme, @gmail.com");
  // Unchecking Send invite email allows adding without emailing.
  await sendInvite.click();
  await expect(sendInvite).not.toBeChecked();
  await box.fill("quiet@acme.com");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByTestId("beta-toast")).toHaveText(
    "Allowed quiet@acme.com.",
  );
  // Decline confirms.
  await page
    .getByRole("row", { name: /j.okafor@gmail.com/ })
    .getByRole("button", { name: "Decline" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Decline j.okafor@gmail.com?" }),
  ).toBeVisible();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Decline" })
    .click();
  await expect(page.getByTestId("beta-toast")).toContainText("Declined");
  await expect(page.getByText("Nobody is waiting.")).toBeVisible();
  await page.getByRole("button", { name: /Show declined/ }).click();
  await expect(page.getByTestId("beta-declined")).toContainText(
    "tomas@example.net",
  );
  // Resend email appears on individual email rows in Allowed, not @domain rows.
  const allowed = page.getByRole("table", { name: "Allowed" });
  await expect(
    allowed
      .getByRole("row", { name: /^@northwind\.io/ })
      .getByRole("button", { name: "Resend email" }),
  ).toHaveCount(0);
  const graceRow = allowed.getByRole("row", { name: /grace@hopper\.org/ });
  await graceRow.getByRole("button", { name: "Resend email" }).click();
  await expect(page.getByTestId("beta-toast")).toContainText(
    "Emailed grace@hopper.org.",
  );
  await expect(graceRow.locator("td.em").getByRole("status")).toHaveText(
    "Sent",
  );
  await expect(graceRow.getByRole("button", { name: "Sent" })).toBeDisabled();
  // Remove confirms.
  await page
    .getByRole("row", { name: /^@northwind\.io/ })
    .getByRole("button", { name: "Remove" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Remove @northwind.io?" }),
  ).toBeVisible();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Remove" })
    .click();
  await expect(page.getByTestId("beta-toast")).toContainText(
    "Removed @northwind.io.",
  );
});

test("Beta: a banner when sign-ups aren't by invite", async ({ page }) => {
  await page.goto("/beta?mock=beta-open");
  await expect(page.getByTestId("beta-banner")).toContainText(
    "Sign-ups are open to everyone right now, so this list isn't being used. It takes effect when sign-ups are set to invite only.",
  );
});

test("Beta: both empty states", async ({ page }) => {
  await page.goto("/beta?mock=beta-empty");
  await expect(page.getByText("Nobody is waiting.")).toBeVisible();
  await expect(
    page.getByText("Nobody is allowed yet. Add an email or a domain."),
  ).toBeVisible();
});

for (const { w, theme } of [
  { w: 1280, theme: "light" },
  { w: 1280, theme: "dark" },
  { w: 390, theme: "light" },
  { w: 390, theme: "dark" },
]) {
  test(`Beta DoR states (${w}px ${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: 800 });
    await page.goto("/beta");
    await page.evaluate(
      (t) => document.documentElement.setAttribute("data-theme", t),
      theme,
    );

    const allowed = page.getByRole("table", { name: "Allowed" });
    await expect(allowed).toBeVisible();

    // (1) @domain input handling: default, all @domains disabled/muted, mixed enabled.
    const box = page.getByLabel("Emails or domains to allow");
    const sendInvite = page.getByRole("checkbox", {
      name: "Send invite email",
    });
    const sendLabel = page.locator("label.oa-beta-check");
    const sendHint = page.locator("#beta-add-email-hint");

    await expect(sendInvite).toBeChecked();
    await expect(sendInvite).toBeEnabled();
    await expect(sendLabel).not.toHaveClass(/\bmuted\b/);
    await expect(sendHint).toHaveText(
      "Applies to individual emails; @domain entries never send email.",
    );

    await box.fill("@acme.co");
    await expect(sendInvite).toBeDisabled();
    await expect(sendLabel).toHaveClass(/\bmuted\b/);
    await expect(sendHint).toHaveText("Not sent for @domain entries.");

    await box.fill("@acme.co, @beta.org");
    await expect(sendInvite).toBeDisabled();
    await expect(sendLabel).toHaveClass(/\bmuted\b/);
    await expect(sendHint).toHaveText("Not sent for @domain entries.");

    await box.fill("alex@acme.co, @acme.co");
    await expect(sendInvite).toBeEnabled();
    await expect(sendLabel).not.toHaveClass(/\bmuted\b/);
    await expect(sendHint).toHaveText(
      "Applies to individual emails; @domain entries never send email.",
    );

    // @domain row never shows Resend email.
    await expect(
      allowed
        .getByRole("row", { name: /^@northwind\.io/ })
        .getByRole("button", { name: "Resend email" }),
    ).toHaveCount(0);

    // (2) Sending state & (3) Sent state with deterministic gate (zero sleeps).
    // Wrap window.fetch in-page because MSW's service worker intercepts fetch before page.route.
    await page.evaluate(() => {
      const orig = window.fetch.bind(window);
      let resolveGate: (() => void) | null = null;
      (window as unknown as { __releaseResend?: () => void }).__releaseResend =
        () => resolveGate?.();
      window.fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/api/v1/beta/resend")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            email?: string;
          };
          if (body.email === "grace@hopper.org") {
            await new Promise<void>((r) => {
              resolveGate = r;
            });
            return new Response(
              JSON.stringify({ email: "grace@hopper.org", emailSent: true }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              error: { code: "rate_limited", message: "Too many requests" },
            }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        return orig(input, init);
      };
    });

    const graceRow = allowed.getByRole("row", { name: /grace@hopper\.org/ });
    await graceRow.getByRole("button", { name: "Resend email" }).click();

    const sendingBtn = graceRow.getByRole("button", { name: "Sending…" });
    await expect(sendingBtn).toBeVisible();
    await expect(sendingBtn).toBeDisabled();
    await expect(sendingBtn).toHaveAttribute("aria-busy", "true");
    const spinner = sendingBtn.locator(".oa-beta-spin");
    await expect(spinner).toBeVisible();
    await expect(spinner).toHaveAttribute("aria-hidden", "true");

    await page.evaluate(() =>
      (
        window as unknown as { __releaseResend?: () => void }
      ).__releaseResend?.(),
    );
    const sentPill = graceRow.locator("td.em").getByRole("status");
    await expect(sentPill).toBeVisible();
    await expect(sentPill).toHaveText("Sent");
    await expect(sentPill).toHaveClass(/\boa-beta-tag-sent\b/);
    const sentBtn = graceRow
      .locator("td.act")
      .getByRole("button", { name: "Sent" });
    await expect(sentBtn).toBeVisible();
    await expect(sentBtn).toBeDisabled();
    await expect(sentBtn).not.toHaveAttribute("aria-busy", "true");

    // (4) Error state: red inline text under email address + retryable button.
    const adaRow = allowed.getByRole("row", { name: /ada@lovelace\.dev/ });
    await adaRow.getByRole("button", { name: "Resend email" }).click();
    const errEl = adaRow.locator("td.em").getByRole("alert");
    await expect(errEl).toBeVisible();
    await expect(errEl).toHaveClass(/\boa-beta-row-err\b/);
    await expect(errEl).toHaveText(
      "Couldn't send invite email (rate limited). Try again.",
    );
    await expect(
      adaRow.getByRole("button", { name: "Resend email" }),
    ).toBeEnabled();

    // (5) cloud#1168: Waitlist notes in Allowed, Declined, and Unsent + Allowed search filter.
    await expect(
      adaRow.getByText(
        "Design partner team evaluating shared plan reviews for six engineers.",
      ),
    ).toBeVisible();
    const priyaRow = allowed.getByRole("row", { name: /priya@foundry\.co/ });
    await expect(priyaRow.locator(".oa-beta-nt")).toHaveClass(/\bclamp\b/);
    await priyaRow.getByRole("button", { name: "more" }).click();
    await expect(priyaRow.locator(".oa-beta-nt")).not.toHaveClass(/\bclamp\b/);
    await priyaRow.getByRole("button", { name: "less" }).click();
    await expect(priyaRow.locator(".oa-beta-nt")).toHaveClass(/\bclamp\b/);
    await expect(
      allowed
        .getByRole("row", { name: /devon@brightloop\.co/ })
        .getByText("No note"),
    ).toBeVisible();
    await expect(graceRow.getByText("Not from waitlist")).toBeVisible();

    // Declined table shows subhead and Their note.
    await page.getByRole("button", { name: /Show declined/ }).click();
    const declined = page.getByTestId("beta-declined");
    await expect(
      declined.getByText(
        "Declined applicants stay hidden from the main Waitlist unless toggled on.",
      ),
    ).toBeVisible();
    await expect(
      declined.getByText("Testing solo note taking for personal bookmarks."),
    ).toBeVisible();

    // Allowed search filter matches note text and handles zero matches cleanly.
    const allowedSearch = page.getByLabel("Search allowed entries and notes");
    await allowedSearch.fill("synthesis sessions");
    await expect(
      allowed.getByRole("row", { name: /priya@foundry\.co/ }),
    ).toBeVisible();
    await expect(
      allowed.getByRole("row", { name: /ada@lovelace\.dev/ }),
    ).toHaveCount(0);
    await allowedSearch.fill("no-match-anywhere");
    await expect(
      allowed.getByText("No allowed entries match that search."),
    ).toBeVisible();
    await allowedSearch.fill("");
    await expect(
      allowed.getByRole("row", { name: /ada@lovelace\.dev/ }),
    ).toBeVisible();

    // No horizontal overflow at desktop or 390px mobile.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
}

test("Beta: Staging QA card mints link, clears on email edit, expires after 60s, handles error, and regenerates email", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/beta");
  const card = page.getByTestId("staging-qa-card");
  await expect(card).toBeVisible();
  await expect(card.getByText("STAGING ONLY")).toBeVisible();
  const emailInput = card.getByLabel("Test user email");
  await expect(emailInput).toHaveValue(
    /^qa-[a-z0-9]{5}@test\.open-artifacts-staging\.app$/,
  );

  // Stub window.open so the test stays on the page while verifying target + features.
  await page.evaluate(() => {
    const calls: [string, string, string][] = [];
    (
      window as unknown as { __openCalls?: [string, string, string][] }
    ).__openCalls = calls;
    window.open = (u?: string | URL, target?: string, features?: string) => {
      calls.push([
        String(u ?? ""),
        String(target ?? ""),
        String(features ?? ""),
      ]);
      return null;
    };
  });

  await emailInput.fill("qa-k8f2m@test.open-artifacts-staging.app");
  await card.getByRole("button", { name: "Open signup as test user" }).click();

  const minted = page.getByTestId("staging-qa-minted");
  const copyBtn = card.getByRole("button", { name: "Copy link" });
  await expect(minted).toBeVisible();
  await expect(minted).toContainText(
    "Link ready for qa-k8f2m@test.open-artifacts-staging.app.",
  );
  await expect(copyBtn).toBeVisible();

  const openCalls = await page.evaluate(
    () =>
      (window as unknown as { __openCalls?: [string, string, string][] })
        .__openCalls ?? [],
  );
  expect(openCalls).toHaveLength(1);
  expect(openCalls[0]?.[0]).toContain(
    "https://signup.open-artifacts-staging.app/auth/staging-test-handoff?t=",
  );
  expect(openCalls[0]?.[1]).toBe("_blank");
  expect(openCalls[0]?.[2]).toBe("noopener,noreferrer");

  // Editing the email immediately clears the minted state and hides Copy link.
  await emailInput.fill("qa-fresh@test.open-artifacts-staging.app");
  await expect(minted).toHaveCount(0);
  await expect(copyBtn).toHaveCount(0);

  // Mint again and fast-forward 65s: dead link and Copy link disappear, expired note appears.
  await card.getByRole("button", { name: "Open signup as test user" }).click();
  await expect(minted).toBeVisible();
  await expect(copyBtn).toBeVisible();
  await page.clock.fastForward(65_000);
  await expect(minted).toHaveCount(0);
  await expect(copyBtn).toHaveCount(0);
  const expired = page.getByTestId("staging-qa-expired");
  await expect(expired).toBeVisible();
  await expect(expired).toHaveText(
    "That link expired. Open a new one to try again.",
  );

  // Invalid email shows error banner cleanly and clears expired note.
  await emailInput.fill("not-staging@gmail.com");
  await expect(expired).toHaveCount(0);
  await card.getByRole("button", { name: "Open signup as test user" }).click();
  const err = page.getByTestId("staging-qa-error");
  await expect(err).toBeVisible();
  await expect(err).toContainText("Couldn't create a test signup link.");

  // New email resets back to ready state.
  await card.getByRole("button", { name: "New email" }).click();
  await expect(err).toHaveCount(0);
  await expect(minted).toHaveCount(0);
  await expect(expired).toHaveCount(0);
  await expect(emailInput).toHaveValue(
    /^qa-[a-z0-9]{5}@test\.open-artifacts-staging\.app$/,
  );
});

test("Business requests keeps shared .oa-beta styles untouched by Beta (#1168 CSS isolation)", async ({
  page,
}) => {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/business-requests");
    await expect(
      page.getByRole("heading", { name: "Business requests" }),
    ).toBeVisible();
    await expect(page.getByTestId("business-row").first()).toBeVisible();

    // /business-requests must never carry .oa-beta-page.
    await expect(page.locator(".oa-beta-page")).toHaveCount(0);
    await expect(page.getByTestId("business")).not.toHaveClass(
      /\boa-beta-page\b/,
    );

    // .oa-beta-nt keeps its exact unmodified table typography (14px / 1.55 = 21.7px).
    const ntStyles = await page
      .locator("[data-testid='business'] .oa-beta-nt")
      .first()
      .evaluate((el) => {
        const cs = getComputedStyle(el);
        return { fontSize: cs.fontSize, lineHeight: cs.lineHeight };
      });
    expect(ntStyles.fontSize).toBe("14px");
    expect(
      Math.abs(Number.parseFloat(ntStyles.lineHeight) - 21.7),
    ).toBeLessThan(0.2);

    if (viewport.width === 390) {
      // At 390px, /business-requests td.dt keeps 0px top margin (untouched by Beta's 2px)
      // and .oa-tablewrap keeps overflow-x: auto (untouched by Beta's hidden).
      const mobileStyles = await page.evaluate(() => {
        const root = document.querySelector("[data-testid='business']");
        const dt = root?.querySelector("td.dt");
        const nt = root?.querySelector("td.nt");
        const wrap = root?.querySelector(".oa-tablewrap");
        // Also verify shared .oa-beta-table td.nt-td (outside .oa-beta-page) keeps margin-top: 4px.
        const tbody = root?.querySelector(".oa-beta-table tbody");
        let sharedNtTdMarginTop = "";
        if (tbody) {
          const probeTr = document.createElement("tr");
          const probeTd = document.createElement("td");
          probeTd.className = "nt-td";
          probeTr.appendChild(probeTd);
          tbody.appendChild(probeTr);
          sharedNtTdMarginTop = getComputedStyle(probeTd).marginTop;
          probeTr.remove();
        }
        return {
          dtMarginTop: dt ? getComputedStyle(dt).marginTop : "",
          ntMarginTop: nt ? getComputedStyle(nt).marginTop : "",
          wrapOverflowX: wrap ? getComputedStyle(wrap).overflowX : "",
          sharedNtTdMarginTop,
        };
      });
      expect(mobileStyles.dtMarginTop).toBe("0px");
      expect(mobileStyles.ntMarginTop).toBe("0px");
      expect(mobileStyles.wrapOverflowX).toBe("auto");
      expect(mobileStyles.sharedNtTdMarginTop).toBe("4px");
    }
  }
});
