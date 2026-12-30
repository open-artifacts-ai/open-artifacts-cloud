// #1187: axe over every admin page on the mock, at 1280 and 390, light and
// dark. Same setup and rules as the dashboard's m1-a11y.spec.ts: axe-core
// from @oa/ui, default rules, serious and critical violations fail.
import { createRequire } from "node:module";
import { FIXTURE_IDS } from "@oa/provisioning-contract/fixtures";
import { expect, type Page, test } from "@playwright/test";

const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});

const ROUTES = [
  "/installs",
  "/installs?use_case=team_docs&primary_role=engineering",
  "/installs?use_case=client_deliverables&company_size=200_plus",
  `/installs/${FIXTURE_IDS.leo}`,
  `/installs/${FIXTURE_IDS.broken}`,
  `/jobs/${FIXTURE_IDS.jobLeo}`,
  "/installs/new",
  "/installs/new?mock=test-admin",
  "/beta",
  "/beta?mock=beta-open",
  "/beta?mock=beta-empty",
  "/business-requests",
  "/audit",
  "/audit?mock=test-admin",
  "/tokens",
  "/no-access",
  "/sign-in",
  "/sign-in?error=expired",
];

/**
 * Waits until every CSS transition and animation has finished: switching
 * data-theme starts color transitions, and axe measuring mid-way reads
 * blended colors and fails contrast.
 */
const settled = (page: Page) =>
  page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );

const open = async (page: Page, path: string, theme: string, w: number) => {
  await page.setViewportSize({ width: w, height: 800 });
  await page.goto(path);
  await page.waitForLoadState("networkidle");
  await page.evaluate(
    (t) => document.documentElement.setAttribute("data-theme", t),
    theme,
  );
  await settled(page);
};

/** Serious and critical axe violations on the current page. */
export const axeViolations = async (page: Page) => {
  await page.addScriptTag({ path: AXE });
  return page.evaluate(async () => {
    // @ts-expect-error injected
    const r = await axe.run(document, { resultTypes: ["violations"] });
    return r.violations
      .filter(
        (x: { impact: string }) =>
          x.impact === "serious" || x.impact === "critical",
      )
      .map(
        (x: { id: string; impact: string; nodes: { target: string[] }[] }) =>
          `${x.impact} ${x.id}: ${x.nodes
            .map((n) => n.target.join(" "))
            .slice(0, 4)
            .join(" | ")}`,
      );
  });
};

for (const path of ROUTES)
  for (const theme of ["light", "dark"])
    for (const w of [1280, 390])
      test(`axe ${path} ${theme} ${w}`, async ({ page }) => {
        await open(page, path, theme, w);
        const v = await axeViolations(page);
        expect(v, v.join("\n")).toEqual([]);
      });

for (const theme of ["light", "dark"])
  for (const w of [1280, 390])
    test(`axe /beta DoR states ${theme} ${w}`, async ({ page }) => {
      await page.clock.install();
      await open(page, "/beta", theme, w);
      await page.evaluate(() => {
        const orig = window.fetch.bind(window);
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
              return new Response(
                JSON.stringify({ email: "grace@hopper.org", emailSent: true }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return new Response(
              JSON.stringify({
                error: { code: "rate_limited", message: "Too many requests" },
              }),
              {
                status: 429,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return orig(input, init);
        };
      });

      const allowed = page.getByRole("table", { name: "Allowed" });
      await page.getByLabel("Emails or domains to allow").fill("@acme.co");
      await expect(
        page.getByRole("checkbox", { name: "Send invite email" }),
      ).toBeDisabled();

      const graceRow = allowed.getByRole("row", { name: /grace@hopper\.org/ });
      await graceRow.getByRole("button", { name: "Resend email" }).click();
      await expect(graceRow.locator("td.em").getByRole("status")).toHaveText(
        "Sent",
      );

      const adaRow = allowed.getByRole("row", { name: /ada@lovelace\.dev/ });
      await adaRow.getByRole("button", { name: "Resend email" }).click();
      await expect(adaRow.locator("td.em").getByRole("alert")).toHaveText(
        "Couldn't send invite email (rate limited). Try again.",
      );

      // Expand Declined table and long note on Allowed so cloud#1168 surfaces are audited by axe.
      await page.getByRole("button", { name: /Show declined/ }).click();
      await expect(page.getByTestId("beta-declined")).toBeVisible();
      const priyaRow = allowed.getByRole("row", { name: /priya@foundry\.co/ });
      await priyaRow.getByRole("button", { name: "more" }).click();
      await expect(
        priyaRow.getByRole("button", { name: "less" }),
      ).toBeVisible();

      // Staging QA card minted state also passes axe in light & dark at 1280 & 390.
      await page.evaluate(() => {
        window.open = () => null;
      });
      const qaCard = page.getByTestId("staging-qa-card");
      await qaCard
        .getByRole("button", { name: "Open signup as test user" })
        .click();
      await expect(page.getByTestId("staging-qa-minted")).toBeVisible();

      await settled(page);
      const vMinted = await axeViolations(page);
      expect(vMinted, vMinted.join("\n")).toEqual([]);

      // Allowed search zero-match state also passes axe.
      await page
        .getByLabel("Search allowed entries and notes")
        .fill("no-match-anywhere");
      await expect(
        allowed.getByText("No allowed entries match that search."),
      ).toBeVisible();

      // Staging QA card expired state also passes axe in light & dark at 1280 & 390.
      await page.clock.fastForward(65_000);
      await expect(page.getByTestId("staging-qa-expired")).toBeVisible();
      await settled(page);
      const vExpired = await axeViolations(page);
      expect(vExpired, vExpired.join("\n")).toEqual([]);
    });
