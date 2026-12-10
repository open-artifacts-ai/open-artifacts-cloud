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
  await expect(graceRow.getByText("Sent")).toBeVisible();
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
