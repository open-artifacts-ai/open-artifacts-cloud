import { fixtureMe } from "@oa/provisioning-contract/fixtures";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { installsByState } from "../src/mocks/fixtures";
import {
  fixtureDomainHealth,
  fixtureTelemetryResponse,
  fixtureTelemetrySnapshot,
} from "../src/mocks/observability";
import { http, json, renderApp, use } from "./harness";

const NOW = Date.UTC(2026, 11, 25, 14, 0, 0);

describe("InstallDetail observability (cloud #1132, DoR v3 = v1)", () => {
  it("renders all 5 tabs matching DoR v3: Errors 24h + email warning, read-only Features, AI breakdown + masked View as user, human-readable Storage + 768 dims + Next purge, and Diagnostics DNS/TLS/Email + Errors by code", async () => {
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
        "*/api/v1/installs/:id/diagnostics/domain-check",
        ({ params }) =>
          json(
            fixtureDomainHealth(String(params.id), NOW, {
              emailDomain: {
                status: "ok",
                detail: "Verified",
                domain: "mail.acme.example",
              },
            }),
          ),
      ),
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
    expect(screen.getByText("Errors, 24h")).toBeInTheDocument();
    expect(screen.queryByText("Active agents")).not.toBeInTheDocument();
    expect(
      screen.getByText("Email sending domain isn't verified."),
    ).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Refresh triggers POST and engages cooldown.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(refreshHits).toBe(1));
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();

    // Features & Config tab is strictly read-only with external links (no switches/checkboxes)
    // and omits rows not in DoR v3 (Default visibility, Outside sharing, Directory sync).
    fireEvent.click(screen.getByRole("tab", { name: "Features & Config" }));
    expect(
      await screen.findByText("Read only. Change these where they live."),
    ).toBeInTheDocument();
    expect(screen.getByText("spaces.enabled")).toBeInTheDocument();
    expect(screen.queryByText("Default visibility")).not.toBeInTheDocument();
    expect(screen.queryByText("Outside sharing")).not.toBeInTheDocument();
    expect(screen.queryByText("Directory sync")).not.toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getAllByText("Quonfig ↗").length).toBeGreaterThan(0);

    // Usage & Activity tab: AI credits by feature + masked member list + View as user dialog.
    fireEvent.click(screen.getByRole("tab", { name: "Usage & Activity" }));
    expect(await screen.findByText("Search and answers")).toBeInTheDocument();
    expect(screen.getByText("Auto filing")).toBeInTheDocument();
    expect(screen.getByText("Memory")).toBeInTheDocument();
    expect(screen.getByText("m•••@acme.example")).toBeInTheDocument();
    expect(screen.getByText("j•••@acme.example")).toBeInTheDocument();
    expect(screen.getByText("No access grant")).toBeInTheDocument();

    const viewButtons = screen.getAllByRole("button", { name: "View as user" });
    expect(viewButtons).toHaveLength(2);
    expect(viewButtons[0]).toBeEnabled();
    expect(viewButtons[1]).toBeDisabled();

    fireEvent.click(viewButtons[0] as HTMLElement);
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

    // Storage & Resources tab: human-readable format labels, 768 dimensions, and Next purge.
    fireEvent.click(screen.getByRole("tab", { name: "Storage & Resources" }));
    expect(await screen.findByText("File storage by type")).toBeInTheDocument();
    expect(screen.getByText("HTML")).toBeInTheDocument();
    expect(screen.getByText("Images")).toBeInTheDocument();
    expect(screen.getByText("Markdown")).toBeInTheDocument();
    expect(screen.getByText("PDF")).toBeInTheDocument();
    expect(screen.queryByText("IMAGE")).not.toBeInTheDocument();
    expect(screen.queryByText("MARKDOWN")).not.toBeInTheDocument();
    expect(screen.getByText("Dimensions")).toBeInTheDocument();
    expect(screen.getByText("768")).toBeInTheDocument();
    expect(screen.getByText("Next purge")).toBeInTheDocument();

    // Diagnostics & Audit tab: single Run check triggers broker + domain checks, Errors by code has Last seen column.
    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics & Audit" }));
    expect(await screen.findByText("Errors by code")).toBeInTheDocument();
    expect(screen.getByText("Last seen")).toBeInTheDocument();
    expect(screen.getByText("13:41")).toBeInTheDocument();
    expect(screen.getByText("08:12")).toBeInTheDocument();
    expect(screen.getByText("upload_too_large")).toBeInTheDocument();
    expect(screen.getByText("rate_limited")).toBeInTheDocument();
    expect(screen.getByText("Correct")).toBeInTheDocument();
    expect(screen.getByText("Not verified")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Check domains" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Run check" }));
    expect(await screen.findByText(/Reachable, \d+ ms/)).toBeInTheDocument();
    expect(await screen.findByText("Verified")).toBeInTheDocument();
  });

  it("renders – without invented defaults when Slice 1 snapshot omits errors and vectorDimensions", async () => {
    const inst = { ...installsByState.active, version: "0.659.0" };
    const slice1Snap = fixtureTelemetrySnapshot(NOW);
    slice1Snap.errors = null;
    slice1Snap.storage.vectorDimensions = null;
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
            snapshot: slice1Snap,
          }),
        ),
      ),
    );

    renderApp(`/installs/${inst.id}`);
    const errLabel = await screen.findByText("Errors, 24h");
    expect(errLabel.closest(".oa-tile")).toHaveTextContent("–");

    fireEvent.click(screen.getByRole("tab", { name: "Storage & Resources" }));
    const dimsLabel = await screen.findByText("Dimensions");
    expect(dimsLabel.closest("div")).toHaveTextContent("–");

    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics & Audit" }));
    expect(await screen.findByText("Errors by code")).toBeInTheDocument();
    expect(
      screen.getByText(/Upgrade the install to see this\./),
    ).toBeInTheDocument();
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
    expect(screen.getByRole("region", { name: "Status" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Facts" })).toBeInTheDocument();
    expect(screen.getByText("Recent jobs")).toBeInTheDocument();
  });
});
