import { FIXTURE_IDS } from "@oa/provisioning-contract/fixtures";
import { expect, test } from "@playwright/test";

const VIEWPORTS = [
  { width: 1280, height: 800, theme: "light" as const },
  { width: 1280, height: 800, theme: "dark" as const },
  { width: 390, height: 844, theme: "light" as const },
  { width: 390, height: 844, theme: "dark" as const },
];

for (const { width, height, theme } of VIEWPORTS) {
  test(`Onboarding profile Fleet filters + Detail Overview (${width}px ${theme})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/installs");
    await page.evaluate(
      (t) => document.documentElement.setAttribute("data-theme", t),
      theme,
    );

    await expect(page.getByRole("link", { name: "leo" })).toBeVisible();
    await expect(page.getByTestId("installs-count")).toHaveText(
      "Showing 3 of 3 workspaces",
    );

    // Completed (leo), partial (acme), and Not set (broken) all render visibly.
    const leoRow = page.getByRole("row", { name: /leo/ });
    await expect(leoRow.getByText("Team docs & decisions")).toBeVisible();
    await expect(leoRow.getByText("Engineering")).toBeVisible();
    await expect(leoRow.getByText("11-50")).toBeVisible();

    const acmeRow = page.getByRole("row", { name: /acme/ });
    await expect(
      acmeRow.getByText("Personal notes & research", { exact: true }),
    ).toBeVisible();
    await expect(acmeRow.getByText("Research", { exact: true })).toBeVisible();
    await expect(acmeRow.getByText("Not set", { exact: true })).toBeVisible();

    const brokenRow = page.getByRole("row", { name: /broken/ });
    await expect(brokenRow.getByText("Not set")).toHaveCount(3);

    // Verify zero horizontal overflow and every control/container/card stays within viewport bounds.
    const assertWithinBounds = async () => {
      const report = await page.evaluate((vpWidth) => {
        const vw = document.documentElement.clientWidth;
        const sw = document.documentElement.scrollWidth;
        const violations: string[] = [];
        const selector =
          vpWidth <= 600
            ? ".oa-list-tools select, .oa-list-tools button, .oa-list-tools input, .oa-list-tools a, .oa-installs tbody tr, .oa-profile-card, .oa-profile-card dd"
            : ".oa-list-tools select, .oa-list-tools button, .oa-list-tools input, .oa-list-tools a, .oa-tablewrap.oa-installs, .oa-profile-card, .oa-profile-card dd";
        const nodes = document.querySelectorAll(selector);
        for (const el of nodes) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          if (rect.left < -1 || rect.right > vw + 1) {
            violations.push(
              `${el.tagName}.${el.className}: left=${rect.left.toFixed(1)} right=${rect.right.toFixed(1)} vw=${vw}`,
            );
          }
        }
        return { overflow: sw - vw, violations };
      }, width);
      expect(report.overflow).toBeLessThanOrEqual(0);
      expect(report.violations).toEqual([]);
    };

    await assertWithinBounds();

    // Filter selects are keyboard-focusable and update URL + API filtering.
    const useCaseSel = page.getByLabel("Use case");
    const roleSel = page.getByLabel("Primary role");
    const sizeSel = page.getByLabel("Company size");

    await useCaseSel.focus();
    await expect(useCaseSel).toBeFocused();
    await useCaseSel.selectOption("team_docs");
    await expect(page).toHaveURL(/use_case=team_docs/);
    await expect(useCaseSel).toHaveClass(/\bis-active\b/);
    await expect(page.getByRole("link", { name: "leo" })).toBeVisible();
    await expect(page.getByRole("link", { name: "acme" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "broken" })).toHaveCount(0);
    await expect(page.getByTestId("installs-count")).toHaveText(
      "Showing 1 of 3 workspaces",
    );
    await assertWithinBounds();

    // Combine with an incompatible company_size -> filtered-empty state + Clear filters.
    await sizeSel.selectOption("200_plus");
    await expect(page).toHaveURL(/company_size=200_plus/);
    const empty = page.getByTestId("installs-filtered-empty");
    await expect(empty).toContainText(
      "No workspaces match the selected filters.",
    );
    await empty.getByRole("button", { name: "Clear filters" }).click();
    await expect(page).toHaveURL(/\/installs$/);
    await expect(page.getByRole("link", { name: "leo" })).toBeVisible();
    await expect(page.getByRole("link", { name: "acme" })).toBeVisible();
    await expect(page.getByRole("link", { name: "broken" })).toBeVisible();

    // Filter by unset -> shows partial (acme) + legacy (broken) for company_size=unset.
    await sizeSel.selectOption("unset");
    await expect(page).toHaveURL(/company_size=unset/);
    await expect(page.getByRole("link", { name: "leo" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "acme" })).toBeVisible();
    await expect(page.getByRole("link", { name: "broken" })).toBeVisible();

    // Narrow with primary_role=unset -> broken only.
    await roleSel.selectOption("unset");
    await expect(page.getByRole("link", { name: "acme" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "broken" })).toBeVisible();

    // Toolbar Clear filters resets everything.
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(page.getByRole("link", { name: "leo" })).toBeVisible();

    // Navigate to InstallDetail Overview: completed profile on leo.
    await page.getByRole("link", { name: "leo" }).click();
    await expect(page).toHaveURL(new RegExp(`/installs/${FIXTURE_IDS.leo}$`));
    const leoCard = page.getByTestId("onboarding-profile-card");
    await expect(leoCard).toBeVisible();
    await expect(leoCard.getByText("Screen 2", { exact: true })).toBeVisible();
    await expect(
      leoCard.getByText("Team docs & decisions", { exact: true }),
    ).toBeVisible();
    await expect(
      leoCard.getByText("Engineering", { exact: true }),
    ).toBeVisible();
    await expect(leoCard.getByText("11-50", { exact: true })).toBeVisible();
    await expect(
      leoCard.getByText("Captured from Screen 2 · Dec 30, 2026"),
    ).toBeVisible();
    await assertWithinBounds();

    // InstallDetail Overview: Not set state on broken.
    await page.goto(`/installs/${FIXTURE_IDS.broken}`);
    await page.evaluate(
      (t) => document.documentElement.setAttribute("data-theme", t),
      theme,
    );
    const brokenCard = page.getByTestId("onboarding-profile-card");
    await expect(brokenCard).toBeVisible();
    await expect(brokenCard.getByText("Not recorded")).toBeVisible();
    await expect(brokenCard.getByText("Not set")).toHaveCount(3);
    await expect(
      brokenCard.getByText("Legacy install or onboarding step skipped."),
    ).toBeVisible();
    await assertWithinBounds();
  });
}

test("390px mobile wraps long workspace slugs and hosts inside stacked cards without overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/installs");
  await expect(page.getByRole("link", { name: "leo" })).toBeVisible();

  // Inject a long slug/host into the first card to verify wrapping & bounds.
  await page.evaluate(() => {
    const link = document.querySelector(".oa-installs td.oa-col-install a");
    const host = document.querySelector(
      ".oa-installs td.oa-col-install .oa-mut",
    );
    if (link)
      link.textContent = "very-long-enterprise-workspace-slug-for-bounds-check";
    if (host)
      host.textContent =
        "very-long-enterprise-workspace-slug-for-bounds-check.open-artifacts-staging.app";
  });

  const bounds = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const sw = document.documentElement.scrollWidth;
    const row = document.querySelector(".oa-installs tbody tr");
    const rect = row?.getBoundingClientRect();
    return {
      overflow: sw - vw,
      rowLeft: rect?.left ?? 0,
      rowRight: rect?.right ?? 0,
      vw,
    };
  });
  expect(bounds.overflow).toBeLessThanOrEqual(0);
  expect(bounds.rowLeft).toBeGreaterThanOrEqual(0);
  expect(bounds.rowRight).toBeLessThanOrEqual(bounds.vw + 1);
});
