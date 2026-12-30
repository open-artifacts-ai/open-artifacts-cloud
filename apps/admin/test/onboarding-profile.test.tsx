import {
  ONBOARDING_COMPANY_SIZES,
  ONBOARDING_PRIMARY_ROLES,
  ONBOARDING_USE_CASES,
  type OnboardingProfile,
} from "@oa/provision/onboarding-profile";
import { fixtureSummary } from "@oa/provisioning-contract/fixtures";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { OnboardingProfileSchema } from "../src/api/client";
import {
  fmtProfileDate,
  hasRecordedOnboardingProfile,
  ONBOARDING_COMPANY_SIZE_LABELS,
  ONBOARDING_NOT_SET_LABEL,
  ONBOARDING_PRIMARY_ROLE_LABELS,
  ONBOARDING_USE_CASE_LABELS,
  parseCompanySizeFilter,
  parsePrimaryRoleFilter,
  parseUseCaseFilter,
} from "../src/components/onboardingProfile";
import { FIXTURE_IDS, installsByState } from "../src/mocks/fixtures";
import { http, json, renderApp, seen, use } from "./harness";

const installsCalls = () =>
  seen.filter((s) => s.path.startsWith("/api/v1/installs"));
const lastList = () => installsCalls().at(-1)?.path ?? "";

describe("onboarding profile label mapping & schema (cloud #1192)", () => {
  it("maps every canonical use case, primary role, and company size to DoR copy", () => {
    expect(
      ONBOARDING_USE_CASES.map((k) => ONBOARDING_USE_CASE_LABELS[k]),
    ).toEqual([
      "Personal notes & research",
      "Team docs & decisions",
      "Product & engineering",
      "Client deliverables",
      "Writing & knowledge base",
    ]);
    expect(
      ONBOARDING_PRIMARY_ROLES.map((k) => ONBOARDING_PRIMARY_ROLE_LABELS[k]),
    ).toEqual([
      "Founder / Exec",
      "Product",
      "Engineering",
      "Design",
      "Operations",
      "Research",
      "Other",
    ]);
    expect(
      ONBOARDING_COMPANY_SIZES.map((k) => ONBOARDING_COMPANY_SIZE_LABELS[k]),
    ).toEqual(["Just me", "2-10", "11-50", "51-200", "200+"]);
    expect(ONBOARDING_NOT_SET_LABEL).toBe("Not set");
  });

  it("parses valid filter values (including unset) and rejects unknown values", () => {
    expect(parseUseCaseFilter("team_docs")).toBe("team_docs");
    expect(parseUseCaseFilter("unset")).toBe("unset");
    expect(parseUseCaseFilter("bogus")).toBeUndefined();
    expect(parsePrimaryRoleFilter("engineering")).toBe("engineering");
    expect(parsePrimaryRoleFilter("unset")).toBe("unset");
    expect(parsePrimaryRoleFilter("")).toBeUndefined();
    expect(parseCompanySizeFilter("200_plus")).toBe("200_plus");
    expect(parseCompanySizeFilter("unset")).toBe("unset");
    expect(parseCompanySizeFilter(123)).toBeUndefined();
  });

  it("formats profile dates in UTC and detects recorded vs empty profiles", () => {
    const ts = Date.UTC(2026, 11, 30, 14, 0, 0);
    expect(fmtProfileDate(ts)).toBe("Dec 30, 2026");
    expect(hasRecordedOnboardingProfile(undefined)).toBe(false);
    expect(
      hasRecordedOnboardingProfile({
        useCase: null,
        primaryRole: null,
        companySize: null,
        updatedAt: ts,
      }),
    ).toBe(false);
    expect(
      hasRecordedOnboardingProfile({
        useCase: "personal_notes",
        primaryRole: null,
        companySize: null,
        updatedAt: ts,
      }),
    ).toBe(true);
    expect(
      OnboardingProfileSchema.parse({
        useCase: "team_docs",
        primaryRole: "engineering",
        companySize: "11_50",
        updatedAt: ts,
      }),
    ).toEqual({
      useCase: "team_docs",
      primaryRole: "engineering",
      companySize: "11_50",
      updatedAt: ts,
    });
  });
});

describe("InstallDetail Overview Onboarding profile card (cloud #1192)", () => {
  it("renders a completed onboarding profile matching DoR v1", async () => {
    const profile: OnboardingProfile = {
      useCase: "team_docs",
      primaryRole: "engineering",
      companySize: "11_50",
      updatedAt: Date.UTC(2026, 11, 30, 14, 0, 0),
    };
    const inst = { ...installsByState.active, onboardingProfile: profile };
    use(http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)));
    renderApp(`/installs/${inst.id}`);

    const card = await screen.findByTestId("onboarding-profile-card");
    const c = within(card);
    expect(
      c.getByRole("heading", { name: "Onboarding profile" }),
    ).toBeInTheDocument();
    expect(c.getByText("Screen 2")).toBeInTheDocument();
    expect(c.getByText("Team docs & decisions")).toBeInTheDocument();
    expect(c.getByText("Engineering")).toBeInTheDocument();
    const sizeVal = c.getByText("11-50");
    expect(sizeVal).toHaveClass("is-mono");
    expect(
      c.getByText("Captured from Screen 2 · Dec 30, 2026"),
    ).toBeInTheDocument();
    expect(c.queryByText("Not set")).toBeNull();
  });

  it("renders a partial onboarding profile with set values and Not set for missing fields", async () => {
    const profile: OnboardingProfile = {
      useCase: "personal_notes",
      primaryRole: "research",
      companySize: null,
      updatedAt: Date.UTC(2026, 11, 29, 10, 0, 0),
    };
    const inst = { ...installsByState.active, onboardingProfile: profile };
    use(http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)));
    renderApp(`/installs/${inst.id}`);

    const card = await screen.findByTestId("onboarding-profile-card");
    const c = within(card);
    expect(c.getByText("Screen 2")).toBeInTheDocument();
    expect(c.getByText("Personal notes & research")).toBeInTheDocument();
    expect(c.getByText("Research")).toBeInTheDocument();
    const notSet = c.getByText("Not set");
    expect(notSet).toHaveClass("is-not-set");
    expect(
      c.getByText("Captured from Screen 2 · Dec 29, 2026"),
    ).toBeInTheDocument();
  });

  it("renders graceful Not set state for legacy/skipped installs (omitted or all-null profile)", async () => {
    const inst = installsByState.active;
    use(http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)));
    const first = renderApp(`/installs/${inst.id}`);

    const card = await screen.findByTestId("onboarding-profile-card");
    const c = within(card);
    expect(c.getByText("Not recorded")).toBeInTheDocument();
    expect(c.getAllByText("Not set")).toHaveLength(3);
    for (const el of c.getAllByText("Not set")) {
      expect(el).toHaveClass("is-not-set");
    }
    expect(
      c.getByText("Legacy install or onboarding step skipped."),
    ).toBeInTheDocument();
    first.unmount();

    // All-null onboardingProfile object is treated identically to omitted.
    use(
      http.get(`*/api/v1/installs/${inst.id}`, () =>
        json({
          ...inst,
          onboardingProfile: {
            useCase: null,
            primaryRole: null,
            companySize: null,
            updatedAt: Date.UTC(2026, 11, 20, 0, 0, 0),
          },
        }),
      ),
    );
    renderApp(`/installs/${inst.id}`);
    const card2 = await screen.findByTestId("onboarding-profile-card");
    expect(within(card2).getByText("Not recorded")).toBeInTheDocument();
    expect(within(card2).getAllByText("Not set")).toHaveLength(3);
    expect(
      within(card2).getByText("Legacy install or onboarding step skipped."),
    ).toBeInTheDocument();
  });
});

describe("Installs list onboarding profile columns & filters (cloud #1192)", () => {
  it("renders completed, partial, and Not set profiles, Updated vs Created, and telemetry from the default mock fleet", async () => {
    renderApp("/installs");
    const leoRow = (await screen.findByRole("link", { name: "leo" })).closest(
      "tr",
    ) as HTMLElement;

    // Desktop table headers place Updated right after Size and keep Created at the far right.
    const headers = screen
      .getAllByRole("columnheader")
      .map((h) => h.textContent?.replace(/\s+/g, " ").trim());
    expect(headers.indexOf("Updated")).toBe(headers.indexOf("Size") + 1);
    expect(headers.at(-1)).toBe("Created");

    expect(
      within(leoRow).getByText("Team docs & decisions"),
    ).toBeInTheDocument();
    expect(within(leoRow).getByText("Engineering")).toHaveClass("oa-pill");
    expect(within(leoRow).getByText("11-50")).toHaveClass("oa-profile-size");
    const leoUpdated = leoRow.querySelector("td.oa-col-updated");
    const leoCreated = leoRow.querySelector("td.oa-col-created");
    expect(leoUpdated).toHaveTextContent("Dec 30, 2026");
    expect(leoCreated).toHaveTextContent("Sep 21");
    expect(leoUpdated?.textContent).not.toBe(leoCreated?.textContent);
    expect(leoRow.querySelector("td.oa-col-health")).toHaveTextContent("OK");
    expect(leoRow.querySelector("td.oa-col-release")).toHaveTextContent(
      "1.42.0",
    );
    expect(leoRow.querySelector("td.oa-col-active")).toHaveTextContent(
      /min ago|Just now/,
    );
    expect(leoRow.querySelector("td.oa-col-creators")).toHaveTextContent("18");
    expect(leoRow.querySelector("td.oa-col-storage")).toHaveTextContent(
      "3.9 GB",
    );

    const acmeRow = screen
      .getByRole("link", { name: "acme" })
      .closest("tr") as HTMLElement;
    expect(
      within(acmeRow).getByText("Personal notes & research"),
    ).toBeInTheDocument();
    expect(within(acmeRow).getByText("Research")).toHaveClass("oa-pill");
    expect(within(acmeRow).getAllByText("Not set")).toHaveLength(1);
    expect(acmeRow.querySelector("td.oa-col-updated")).toHaveTextContent(
      "Dec 29, 2026",
    );
    expect(acmeRow.querySelector("td.oa-col-created")).toHaveTextContent(
      "Sep 21",
    );

    const brokenRow = screen
      .getByRole("link", { name: "broken" })
      .closest("tr") as HTMLElement;
    expect(within(brokenRow).getAllByText("Not set")).toHaveLength(4);
    const brokenUpdated = brokenRow.querySelector(
      "td.oa-col-updated .oa-not-set",
    );
    expect(brokenUpdated).toHaveTextContent("Not set");
    expect(brokenRow.querySelector("td.oa-col-created")).toHaveTextContent(
      "Sep 21",
    );

    expect(screen.getByTestId("installs-count")).toHaveTextContent(
      "Showing 3 of 3 workspaces",
    );
  });

  it("keeps Updated (onboardingProfile.updatedAt) distinct from Created (createdAt) and renders Not set for all-null profiles", async () => {
    use(
      http.get("*/api/v1/installs", () =>
        json({
          items: [
            {
              ...fixtureSummary({
                id: "iupdated0001",
                slug: "updated-later",
                createdAt: Date.UTC(2026, 2, 10, 9, 0, 0),
              }),
              onboardingProfile: {
                useCase: "product_engineering",
                primaryRole: "founder_exec",
                companySize: "51_200",
                updatedAt: Date.UTC(2026, 11, 28, 16, 30, 0),
              },
            },
            {
              ...fixtureSummary({
                id: "iallnull0002",
                slug: "all-null-profile",
                createdAt: Date.UTC(2026, 4, 5, 12, 0, 0),
              }),
              onboardingProfile: {
                useCase: null,
                primaryRole: null,
                companySize: null,
                updatedAt: Date.UTC(2026, 11, 1, 0, 0, 0),
              },
            },
          ],
          nextCursor: null,
        }),
      ),
    );

    renderApp("/installs");
    const laterRow = (
      await screen.findByRole("link", { name: "updated-later" })
    ).closest("tr") as HTMLElement;
    expect(laterRow.querySelector("td.oa-col-updated")).toHaveTextContent(
      "Dec 28, 2026",
    );
    expect(laterRow.querySelector("td.oa-col-created")).toHaveTextContent(
      "Mar 10",
    );

    const nullRow = screen
      .getByRole("link", { name: "all-null-profile" })
      .closest("tr") as HTMLElement;
    expect(
      nullRow.querySelector("td.oa-col-updated .oa-not-set"),
    ).toHaveTextContent("Not set");
    expect(nullRow.querySelector("td.oa-col-created")).toHaveTextContent(
      "May 5",
    );
  });

  it("filters by use_case, primary_role, company_size, and unset, and clears all filters cleanly", async () => {
    const { router } = renderApp("/installs");
    await screen.findByRole("link", { name: "leo" });

    const useCaseSelect = screen.getByRole("combobox", { name: "Use case" });
    const roleSelect = screen.getByRole("combobox", { name: "Primary role" });
    const sizeSelect = screen.getByRole("combobox", { name: "Company size" });

    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();

    // Filter by use_case=team_docs -> only leo
    fireEvent.change(useCaseSelect, { target: { value: "team_docs" } });
    await waitFor(() =>
      expect(router.state.location.search).toEqual({ use_case: "team_docs" }),
    );
    await waitFor(() => expect(lastList()).toContain("use_case=team_docs"));
    expect(useCaseSelect).toHaveClass("is-active");
    expect(screen.getByRole("link", { name: "leo" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "acme" })).toBeNull();
    expect(screen.queryByRole("link", { name: "broken" })).toBeNull();
    expect(screen.getByTestId("installs-count")).toHaveTextContent(
      "Showing 1 of 3 workspaces",
    );
    expect(
      screen.getByRole("button", { name: "Clear filters" }),
    ).toBeInTheDocument();

    // Combine with company_size=200_plus -> filtered empty state with DoR copy + Clear filters
    fireEvent.change(sizeSelect, { target: { value: "200_plus" } });
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        use_case: "team_docs",
        company_size: "200_plus",
      }),
    );
    await waitFor(() => expect(lastList()).toContain("company_size=200_plus"));
    const empty = await screen.findByTestId("installs-filtered-empty");
    expect(empty).toHaveTextContent(
      "No workspaces match the selected filters.",
    );
    fireEvent.click(
      within(empty).getByRole("button", { name: "Clear filters" }),
    );
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    expect(
      await screen.findByRole("link", { name: "leo" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "acme" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "broken" })).toBeInTheDocument();

    // Filter by company_size=unset -> matches acme (partial null size) and broken (no profile)
    fireEvent.change(sizeSelect, { target: { value: "unset" } });
    await waitFor(() => expect(lastList()).toContain("company_size=unset"));
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "leo" })).toBeNull(),
    );
    expect(screen.getByRole("link", { name: "acme" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "broken" })).toBeInTheDocument();

    // Add primary_role=unset -> narrows to broken only
    fireEvent.change(roleSelect, { target: { value: "unset" } });
    await waitFor(() => expect(lastList()).toContain("primary_role=unset"));
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "acme" })).toBeNull(),
    );
    expect(screen.getByRole("link", { name: "broken" })).toBeInTheDocument();
  });

  it("resets pagination cursor to page 1 when an onboarding filter changes", async () => {
    use(
      http.get("*/api/v1/installs", ({ request }) => {
        const u = new URL(request.url);
        const c = u.searchParams.get("cursor");
        const uc = u.searchParams.get("use_case");
        if (c && uc) {
          return json(
            { error: { code: "invalid_input", message: "bad cursor" } },
            400,
          );
        }
        const mk = (slug: string, id: string) => ({
          ...fixtureSummary({ id, slug }),
          onboardingProfile: {
            useCase: "team_docs" as const,
            primaryRole: "engineering" as const,
            companySize: "11_50" as const,
            updatedAt: Date.UTC(2026, 11, 30, 14, 0, 0),
          },
        });
        return c
          ? json({ items: [mk("second", "isecond00002")], nextCursor: null })
          : json({ items: [mk("first", "ifirst000001")], nextCursor: "c2" });
      }),
    );

    renderApp("/installs");
    await screen.findByRole("link", { name: "first" });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("link", { name: "second" });

    fireEvent.change(screen.getByRole("combobox", { name: "Use case" }), {
      target: { value: "team_docs" },
    });
    await waitFor(() => expect(lastList()).toContain("use_case=team_docs"));
    await screen.findByRole("link", { name: "first" });
    expect(lastList()).not.toContain("cursor=");
    expect(
      installsCalls().filter(
        (s) => s.path.includes("cursor=") && s.path.includes("use_case="),
      ),
    ).toEqual([]);
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
  });

  it("ignores unknown onboarding query params in URL", async () => {
    renderApp(
      "/installs?use_case=invalid&primary_role=invalid&company_size=invalid",
    );
    await screen.findByRole("link", { name: "leo" });
    expect(lastList()).not.toContain("use_case=");
    expect(lastList()).not.toContain("primary_role=");
    expect(lastList()).not.toContain("company_size=");
    expect(screen.getByRole("combobox", { name: "Use case" })).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "Primary role" })).toHaveValue(
      "",
    );
    expect(screen.getByRole("combobox", { name: "Company size" })).toHaveValue(
      "",
    );
  });

  it("navigates from default mock installs into detail and shows onboarding profile", async () => {
    renderApp(`/installs/${FIXTURE_IDS.leo}`);
    const card = await screen.findByTestId("onboarding-profile-card");
    expect(within(card).getByText("Team docs & decisions")).toBeInTheDocument();
    expect(within(card).getByText("Engineering")).toBeInTheDocument();
    expect(within(card).getByText("11-50")).toBeInTheDocument();
  });
});
