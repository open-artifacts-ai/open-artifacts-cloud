import { fixtureMe } from "@oa/provisioning-contract/fixtures";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { installsByState } from "../src/mocks/fixtures";
import { fixtureTelemetryResponse } from "../src/mocks/observability";
import { http, json, renderApp, use } from "./harness";

const NOW = Date.UTC(2026, 11, 25, 14, 0, 0);

describe("InstallDetail observability (cloud #1132)", () => {
  it("renders all 5 tabs, live Refresh cooldown, strictly read-only Features & Config, and consent-based View as user modal", async () => {
    const inst = installsByState.active;
    let refreshHits = 0;
    let redeemBody: unknown = null;
    use(
      http.get("*/api/v1/me", () =>
        json(
          fixtureMe({
            principal: "admin",
            csrf: "mock-csrf",
            tokenId: null,
            tokenKind: null,
            tokenExpiresAt: null,
            authAt: Date.now() - 60_000,
          }),
        ),
      ),
      http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)),
      http.get("*/api/v1/installs/:id/telemetry", ({ params }) =>
        json(fixtureTelemetryResponse(String(params.id), NOW)),
      ),
      http.post("*/api/v1/installs/:id/telemetry/refresh", ({ params }) => {
        refreshHits++;
        return json(
          fixtureTelemetryResponse(String(params.id), NOW + 5000, {
            refreshCooldownSeconds: 60,
          }),
        );
      }),
      http.post(
        "*/api/v1/installs/:id/impersonation/start",
        async ({ request, params }) => {
          redeemBody = await request.json();
          return json({
            handoffUrl: `https://${String(params.id)}.open-artifacts-staging.app/auth/support-access/redeem?code=abc`,
            expiresAt: NOW + 15 * 60_000,
            handoffExpiresAt: NOW + 60_000,
            sessionId: "imp_test_1",
            grantId: "g_support_1",
            readOnly: true,
          });
        },
      ),
    );

    renderApp(`/installs/${inst.id}`);
    expect(await screen.findByText("1,284")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Refresh triggers POST and engages cooldown.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(refreshHits).toBe(1));
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();

    // Features & Config tab is strictly read-only with external links (no switches/checkboxes).
    fireEvent.click(screen.getByRole("tab", { name: "Features & Config" }));
    expect(
      await screen.findByText("Read only. Change these where they live."),
    ).toBeInTheDocument();
    expect(screen.getByText("spaces.enabled")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getAllByText("Quonfig ↗").length).toBeGreaterThan(0);

    // Usage & Activity tab + View as user dialog.
    fireEvent.click(screen.getByRole("tab", { name: "Usage & Activity" }));
    expect(await screen.findByText("Member u_maria1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View as user" }));
    const reasonBox = await screen.findByLabelText("Reason");
    expect(reasonBox).toHaveAttribute("maxlength", "200");
    fireEvent.change(reasonBox, {
      target: { value: "Investigating ticket #42" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start viewing" }));
    expect(
      await screen.findByText("Open read-only session ↗"),
    ).toBeInTheDocument();
    expect(redeemBody).toEqual({
      userId: "u_maria123",
      grantId: "g_support_1",
      reason: "Investigating ticket #42",
      ttlMinutes: 15,
    });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    // Storage & Resources tab.
    fireEvent.click(screen.getByRole("tab", { name: "Storage & Resources" }));
    expect(await screen.findByText("File storage by type")).toBeInTheDocument();
    expect(screen.getByText("HTML")).toBeInTheDocument();

    // Diagnostics & Audit tab.
    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics & Audit" }));
    expect(await screen.findByText("Operator audit log")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Run check" }));
    expect(await screen.findByText(/Reachable, \d+ ms/)).toBeInTheDocument();
  });

  it("replaces Overview metric tiles with an UnavailableCard on older installs while keeping Status, Facts, and Recent jobs (Design HOLD fix)", async () => {
    const inst = { ...installsByState.active, version: "0.640.0" };
    use(
      http.get("*/api/v1/me", () =>
        json(
          fixtureMe({
            principal: "admin",
            csrf: "mock-csrf",
            tokenId: null,
            tokenKind: null,
            tokenExpiresAt: null,
            authAt: Date.now() - 60_000,
          }),
        ),
      ),
      http.get(`*/api/v1/installs/${inst.id}`, () => json(inst)),
      http.get("*/api/v1/installs/:id/telemetry", ({ params }) =>
        json(
          fixtureTelemetryResponse(String(params.id), NOW, {
            version: "0.640.0",
            availability: {
              status: "unavailable",
              version: "0.640.0",
              reason: "http_404",
            },
            snapshot: null,
            supportAccess: { available: false, enabled: false, members: [] },
          }),
        ),
      ),
    );

    renderApp(`/installs/${inst.id}`);
    const unavailable = await screen.findByTestId("telemetry-unavailable");
    expect(unavailable).toHaveTextContent("Overview");
    expect(unavailable).toHaveTextContent(
      "Unavailable on 0.640.0. Upgrade the install to see this.",
    );
    expect(
      screen.queryByRole("region", { name: "Key metrics" }),
    ).not.toBeInTheDocument();
    // Status strip, Facts, and Recent jobs remain visible.
    expect(screen.getByRole("region", { name: "Status" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Facts" })).toBeInTheDocument();
    expect(screen.getByText("Recent jobs")).toBeInTheDocument();
  });
});
