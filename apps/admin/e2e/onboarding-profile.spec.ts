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
    await expect(brokenRow.getByText("Not set")).toHaveCount(4);

    if (width >= 1000) {
      // Desktop: Updated appears immediately after Size (distinct from Created at far right).
      const headers = await page
        .locator(".oa-installs thead th")
        .evaluateAll((ths) =>
          ths.map((th) => th.textContent?.replace(/\s+/g, " ").trim()),
        );
      expect(headers.indexOf("Updated")).toBe(headers.indexOf("Size") + 1);
      expect(headers.at(-1)).toBe("Created");

      await expect(leoRow.locator("td.oa-col-updated")).toHaveText(
        "Dec 30, 2026",
      );
      await expect(leoRow.locator("td.oa-col-created")).toHaveText("Sep 21");
      await expect(acmeRow.locator("td.oa-col-updated")).toHaveText(
        "Dec 29, 2026",
      );
      await expect(acmeRow.locator("td.oa-col-created")).toHaveText("Sep 21");
      await expect(brokenRow.locator("td.oa-col-updated")).toHaveText(
        "Not set",
      );
      await expect(
        brokenRow.locator("td.oa-col-updated .oa-not-set"),
      ).toBeVisible();
      await expect(brokenRow.locator("td.oa-col-created")).toHaveText("Sep 21");
    } else {
      // 390px mobile stacked cards preserve #1134 operational & populated telemetry alongside profile fields.
      await expect(leoRow.locator("td.oa-col-health")).toBeVisible();
      await expect(leoRow.locator("td.oa-col-health")).toHaveText("OK");
      await expect(leoRow.locator("td.oa-col-release")).toBeVisible();
      await expect(leoRow.locator("td.oa-col-release")).toHaveText("1.42.0");
      await expect(leoRow.locator("td.oa-col-active")).toBeVisible();
      await expect(leoRow.locator("td.oa-col-active")).toContainText(
        /min ago|Just now/,
      );
      await expect(leoRow.locator("td.oa-col-creators")).toBeVisible();
      await expect(leoRow.locator("td.oa-col-creators")).toHaveText("18");
      await expect(leoRow.locator("td.oa-col-storage")).toBeVisible();
      await expect(leoRow.locator("td.oa-col-storage")).toHaveText("3.9 GB");

      // Telemetry sits together on its own row beneath State · Health · Release.
      const leoRowLayout = await leoRow.evaluate((tr) => {
        const box = (sel: string) =>
          tr.querySelector(sel)?.getBoundingClientRect();
        return {
          health: box("td.oa-col-health"),
          release: box("td.oa-col-release"),
          active: box("td.oa-col-active"),
          creators: box("td.oa-col-creators"),
          storage: box("td.oa-col-storage"),
        };
      });
      expect(leoRowLayout.active?.top).toBeGreaterThanOrEqual(
        (leoRowLayout.health?.bottom ?? 0) - 1,
      );
      expect(
        Math.abs(
          (leoRowLayout.active?.top ?? 0) - (leoRowLayout.creators?.top ?? 0),
        ),
      ).toBeLessThanOrEqual(4);
      expect(
        Math.abs(
          (leoRowLayout.active?.top ?? 0) - (leoRowLayout.storage?.top ?? 0),
        ),
      ).toBeLessThanOrEqual(4);

      // Unpopulated telemetry stays cleanly hidden on mobile (#1134 parity).
      await expect(acmeRow.locator("td.oa-col-health")).toBeVisible();
      await expect(acmeRow.locator("td.oa-col-release")).toBeVisible();
      await expect(acmeRow.locator("td.oa-col-active")).toBeHidden();
      await expect(acmeRow.locator("td.oa-col-creators")).toBeHidden();
      await expect(acmeRow.locator("td.oa-col-storage")).toBeHidden();

      // Failed install hides dash health/release/telemetry cleanly on mobile.
      await expect(brokenRow.locator("td.oa-col-health")).toBeHidden();
      await expect(brokenRow.locator("td.oa-col-release")).toBeHidden();
      await expect(brokenRow.locator("td.oa-col-active")).toBeHidden();
    }

    // Verify zero horizontal overflow and every control/container/card stays within viewport and card bounds.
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
        if (vpWidth <= 600) {
          for (const card of document.querySelectorAll(
            ".oa-installs tbody tr",
          )) {
            const cardRect = card.getBoundingClientRect();
            for (const child of card.querySelectorAll("*")) {
              const r = child.getBoundingClientRect();
              if (r.width === 0 && r.height === 0) continue;
              if (r.left < cardRect.left - 1 || r.right > cardRect.right + 1) {
                violations.push(
                  `card-child ${child.tagName}.${child.className}: left=${r.left.toFixed(1)} right=${r.right.toFixed(1)} card=[${cardRect.left.toFixed(1)},${cardRect.right.toFixed(1)}]`,
                );
              }
            }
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
