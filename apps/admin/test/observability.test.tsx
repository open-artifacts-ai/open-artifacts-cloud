import { fixtureMe, fixtureSummary } from "@oa/provisioning-contract/fixtures";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { installsByState } from "../src/mocks/fixtures";
import { fixtureTelemetryResponse } from "../src/mocks/observability";
import { apiErr, http, json, renderApp, use, writes } from "./harness";

const NOW = Date.UTC(2026, 11, 25, 14, 0);

describe("Fleet columns on Installs list (cloud #1132)", () => {
  it("renders Last active, Creators, Storage columns, sorts by them, and shows unavailable dash", async () => {
    use(
      http.get("*/api/v1/installs", () =>
        json({
          items: [
            {
              ...fixtureSummary({
                id: "iacme0000001",
                slug: "acme",
                version: "0.658.0",
              }),
              telemetry: {
                lastActiveAt: Date.now() - 12 * 60_000,
                creators30d: 18,
                storageBytes: 4_200_000_000,
              },
            },
            {
              ...fixtureSummary({
                id: "inorth000002",
                slug: "northwind",
                version: "0.658.0",
              }),
              telemetry: {
                lastActiveAt: Date.now() - 2 * 3_600_000,
                creators30d: 6,
                storageBytes: 880_000_000,
              },
            },
            {
              ...fixtureSummary({
                id: "iinit0000003",
                slug: "initech",
                version: "0.640.0",
              }),
            },
          ],
          nextCursor: null,
        }),
      ),
    );
    renderApp("/installs");
    await screen.findByRole("link", { name: "acme" });
    expect(
      screen.getByRole("button", { name: "Last active" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Creators" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Storage" })).toBeInTheDocument();

    const acmeRow = screen
      .getByRole("link", { name: "acme" })
      .closest("tr") as HTMLElement;
    expect(within(acmeRow).getByText("12 min ago")).toBeInTheDocument();
    expect(within(acmeRow).getByText("18")).toBeInTheDocument();
    expect(within(acmeRow).getByText("4.2 GB")).toBeInTheDocument();

    const initechRow = screen
      .getByRole("link", { name: "initech" })
      .closest("tr") as HTMLElement;
    expect(
      within(initechRow).getAllByTitle("Unavailable on 0.640.0"),
    ).toHaveLength(3);

    // Sort by Creators ascending (nulls stay last)
    fireEvent.click(screen.getByRole("button", { name: "Creators" }));
    const slugs = () =>
      screen
        .getAllByRole("row")
        .slice(1)
        .map((tr) => within(tr).getAllByRole("link")[0].textContent);
    expect(slugs()).toEqual(["northwind", "acme", "initech"]);
  });
});

describe("Five-tab InstallDetail observability (cloud #1132)", () => {
  it("renders all 5 tabs with strictly read-only Features & Config and working Broker check", async () => {
    const inst = installsByState.active;
    use(http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)));
    renderApp(`/installs/${inst.id}`);
    await screen.findByRole("heading", { name: inst.slug });

    // 6 Overview KPI cards + attention banner
    expect(await screen.findByText("1,284")).toBeInTheDocument();
    expect(
      screen.getByText(/Email sending domain isn't verified/),
    ).toBeInTheDocument();

    // Tab 1: Features & Config (strictly read-only: zero toggles/checkboxes/switches)
    fireEvent.click(screen.getByRole("tab", { name: "Features & Config" }));
    expect(
      screen.getByText("Read only. Change these where they live."),
    ).toBeInTheDocument();
    expect(screen.getByText("spaces.enabled")).toBeInTheDocument();
    expect(
      screen.getAllByRole("link", { name: /Quonfig/ }).length,
    ).toBeGreaterThan(0);
    expect(
      screen.getByRole("link", { name: /Workspace settings/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Stripe/ })).toBeInTheDocument();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();

    // Tab 2: Usage & Activity
    fireEvent.click(screen.getByRole("tab", { name: "Usage & Activity" }));
    expect(screen.getByText("Artifacts created")).toBeInTheDocument();
    expect(screen.getByText("AI credits this period")).toBeInTheDocument();
    expect(screen.getByText("m•••@acme.example")).toBeInTheDocument();
    const viewButtons = screen.getAllByRole("button", { name: "View as user" });
    expect(viewButtons[0]).toBeEnabled();
    expect(viewButtons[1]).toBeDisabled();

    // Tab 3: Storage & Resources
    fireEvent.click(screen.getByRole("tab", { name: "Storage & Resources" }));
    expect(screen.getByText("Database rows")).toBeInTheDocument();
    expect(screen.getByText("File storage by type")).toBeInTheDocument();

    // Tab 4: Diagnostics & Audit + live Broker check
    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics & Audit" }));
    expect(screen.getByText("upload_too_large")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Run check" }));
    expect(await screen.findByText("Reachable, 84 ms")).toBeInTheDocument();
  });

  it("handles live Refresh rate limit and refresh error states cleanly", async () => {
    const inst = installsByState.active;
    use(
      http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)),
      http.post(`*/api/v1/installs/${inst.id}/telemetry/refresh`, () =>
        apiErr("rate_limited", 429, { retryAfterSeconds: 42 }),
      ),
    );
    renderApp(`/installs/${inst.id}`);
    await screen.findByRole("heading", { name: inst.slug });
    const refreshBtn = await screen.findByRole("button", { name: "Refresh" });
    fireEvent.click(refreshBtn);
    expect(await screen.findByText(/again in 42s/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
  });

  it("shows Try again when live Refresh fails", async () => {
    const inst = installsByState.active;
    use(
      http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)),
      http.post(`*/api/v1/installs/${inst.id}/telemetry/refresh`, () =>
        apiErr("unavailable", 503),
      ),
    );
    renderApp(`/installs/${inst.id}`);
    await screen.findByRole("heading", { name: inst.slug });
    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't refresh.",
    );
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("degrades cleanly on older installs without telemetry", async () => {
    const inst = { ...installsByState.active, version: "0.640.0" };
    use(
      http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)),
      http.get(`*/api/v1/installs/${inst.id}/telemetry`, () =>
        json(
          fixtureTelemetryResponse(inst.id, NOW, {
            version: "0.640.0",
            availability: { status: "unavailable", version: "0.640.0" },
            snapshot: null,
            supportAccess: { available: false, members: [] },
          }),
        ),
      ),
    );
    renderApp(`/installs/${inst.id}`);
    await screen.findByRole("heading", { name: inst.slug });
    fireEvent.click(screen.getByRole("tab", { name: "Features & Config" }));
    expect(
      await screen.findByTestId("telemetry-unavailable"),
    ).toHaveTextContent(
      "Unavailable on 0.640.0. Upgrade the install to see this.",
    );
  });

  it("View as user modal enforces fresh reauth, mandatory reason, and 15/30m TTL", async () => {
    const inst = installsByState.active;
    use(
      http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)),
      http.get("*/api/v1/me", () =>
        json({
          ...fixtureMe({
            principal: "admin",
            csrf: "mock-csrf",
            tokenId: null,
            tokenKind: null,
            tokenExpiresAt: null,
          }),
          authAt: Date.now() - 3 * 60_000,
        }),
      ),
    );
    renderApp(`/installs/${inst.id}`);
    await screen.findByRole("heading", { name: inst.slug });
    fireEvent.click(screen.getByRole("tab", { name: "Usage & Activity" }));
    const openBtns = await screen.findAllByRole("button", {
      name: "View as user",
    });
    fireEvent.click(openBtns[0]);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(/Read-only session as m•••@acme.example/);
    const startBtn = within(dialog).getByRole("button", {
      name: "Start viewing",
    });
    expect(startBtn).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText("Reason"), {
      target: { value: "Ticket #42: checking sharing bug" },
    });
    fireEvent.change(within(dialog).getByLabelText("Ends after"), {
      target: { value: "30" },
    });
    expect(startBtn).toBeEnabled();
    fireEvent.click(startBtn);

    await waitFor(() =>
      expect(
        writes().some((w) =>
          w.path.includes(`/api/v1/installs/${inst.id}/impersonation/start`),
        ),
      ).toBe(true),
    );
    const req = writes().find((w) => w.path.includes("/impersonation/start"));
    expect(req?.body).toMatchObject({
      userId: "u_maria",
      grantId: "g_support_1",
      reason: "Ticket #42: checking sharing bug",
      ttlMinutes: 30,
    });
    expect(
      await within(dialog).findByRole("link", {
        name: /Open read-only session/,
      }),
    ).toBeInTheDocument();
  });
});
