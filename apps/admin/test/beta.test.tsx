import { fixtureMe } from "@oa/provisioning-contract/fixtures";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
  cleanNote,
  formatStagingLinkTtl,
  randomStagingTestEmail,
  resendErrorText,
  splitEntries,
  stagingTestSignupErrorText,
} from "../src/api/beta";
import { ApiError } from "../src/api/client";
import { createBetaMock } from "../src/mocks/beta";
import { fmtJoined } from "../src/pages/Beta";
import { apiErr, http, json, renderApp, use, writes } from "./harness";

// #2096: the Beta tab. The API is the stateful createBetaMock (the real
// refusal strings); the design is jL29NAp7gLQFqT9U.

const swap = (m: ReturnType<typeof createBetaMock>) => use(...m.handlers);
const waitRows = () =>
  within(screen.getByRole("table", { name: "Waitlist" })).getAllByRole("row");

it("shows the waitlist oldest first, the tiles and the intro; nav badge counts those waiting", async () => {
  renderApp("/beta");
  expect(
    await screen.findByText(
      "Choose who can sign up while sign-ups are by invite.",
    ),
  ).toBeInTheDocument();
  await screen.findByText("maya@acme.com");
  const emails = waitRows()
    .slice(1)
    .map((r) => within(r).getAllByRole("cell")[1]?.textContent);
  // oldest first: 6, 4 and 2 days ago, then yesterday
  expect(emails).toEqual([
    "maya@acme.com",
    "sam.rivera@northwind.io",
    "j.okafor@gmail.com",
    "ines@studiolumen.co",
  ]);
  expect(screen.getByTestId("beta-tile-waiting")).toHaveTextContent("4");
  expect(screen.getByTestId("beta-tile-allowed")).toHaveTextContent(
    "4 emails · 1 domain",
  );
  expect(screen.getByTestId("beta-tile-today")).toHaveTextContent("7 of 20");
  expect(screen.getByTestId("beta-tile-mode")).toHaveTextContent("Invite");
  await waitFor(() =>
    expect(screen.getByTestId("beta-count")).toHaveTextContent("4"),
  );
  expect(screen.queryByTestId("beta-banner")).toBeNull();
});

it("a banner shows when the mode isn't invite", async () => {
  swap(createBetaMock({ mode: "true" }));
  renderApp("/beta");
  const b = await screen.findByTestId("beta-banner");
  expect(b).toHaveTextContent(
    "Sign-ups are open to everyone right now, so this list isn't being used. It takes effect when sign-ups are set to invite only.",
  );
});

it("a single Approve needs no confirm; it posts one sub and says we emailed them", async () => {
  renderApp("/beta");
  const row = (await screen.findByText("sam.rivera@northwind.io")).closest(
    "tr",
  ) as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "Approve" }));
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Approved sam.rivera@northwind.io. We emailed them.",
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(writes().map((w) => [w.path, w.body])).toEqual([
    ["/api/v1/beta/waitlist/approve", { subs: ["sub-sam"] }],
  ]);
  await waitFor(() =>
    expect(
      waitRows()
        .map((r) => r.textContent)
        .join(),
    ).not.toContain("sam.rivera"),
  );
  // now in Allowed, from the waitlist
  // ada, priya, devon (fixtures) and now sam
  await waitFor(() =>
    expect(screen.getAllByText(/from the waitlist/)).toHaveLength(4),
  );
});

it("Approve selected confirms: 'Approve 1 person?' for one, 'Approve 3 people?' for more", async () => {
  renderApp("/beta");
  await screen.findByText("maya@acme.com");
  const pick = (email: string) =>
    fireEvent.click(screen.getByLabelText(`Select ${email}`));
  pick("maya@acme.com");
  fireEvent.click(screen.getByRole("button", { name: "Approve selected" }));
  expect(
    await screen.findByRole("heading", { name: "Approve 1 person?" }),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(writes()).toEqual([]);
  pick("sam.rivera@northwind.io");
  pick("ines@studiolumen.co");
  fireEvent.click(screen.getByRole("button", { name: "Approve selected" }));
  const dlg = await screen.findByRole("dialog");
  expect(
    within(dlg).getByRole("heading", { name: "Approve 3 people?" }),
  ).toBeInTheDocument();
  expect(
    within(dlg).getByText("We'll email each of them."),
  ).toBeInTheDocument();
  fireEvent.click(within(dlg).getByRole("button", { name: "Approve" }));
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Approved 3 people. We emailed them.",
  );
  expect(writes()).toHaveLength(1);
  const body = writes()[0]?.body as { subs: string[] };
  expect([...body.subs].sort()).toEqual(["sub-ines", "sub-maya", "sub-sam"]);
});

it("an email that didn't send is shown, and the person stays approved", async () => {
  swap(createBetaMock({ failEmailFor: ["sub-sam"] }));
  renderApp("/beta");
  const row = (await screen.findByText("sam.rivera@northwind.io")).closest(
    "tr",
  ) as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "Approve" }));
  const t = await screen.findByTestId("beta-toast");
  expect(t).toHaveTextContent(
    "sam.rivera@northwind.io is allowed, but the email telling them didn't send (E_SENDER_NOT_VERIFIED). Send it again below, or tell them yourself.",
  );
  expect(t).toHaveAttribute("role", "alert");
});

it("Decline confirms, then is quiet; Show declined lists them and Approve still works", async () => {
  renderApp("/beta");
  const row = (await screen.findByText("maya@acme.com")).closest(
    "tr",
  ) as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "Decline" }));
  const dlg = await screen.findByRole("dialog");
  expect(
    within(dlg).getByRole("heading", { name: "Decline maya@acme.com?" }),
  ).toBeInTheDocument();
  expect(
    within(dlg).getByText(
      "They aren't told, and they still see 'You're on the list'.",
    ),
  ).toBeInTheDocument();
  expect(writes()).toEqual([]);
  fireEvent.click(within(dlg).getByRole("button", { name: "Decline" }));
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Declined maya@acme.com.",
  );
  expect(writes().map((w) => w.path)).toEqual([
    "/api/v1/beta/waitlist/decline",
  ]);
  fireEvent.click(
    await screen.findByRole("button", { name: "Show declined (2)" }),
  );
  const declined = await screen.findByTestId("beta-declined");
  expect(within(declined).getByText("maya@acme.com")).toBeInTheDocument();
  expect(within(declined).getByText("tomas@example.net")).toBeInTheDocument();
  fireEvent.click(
    within(
      within(declined)
        .getByText("tomas@example.net")
        .closest("tr") as HTMLElement,
    ).getByRole("button", { name: "Approve" }),
  );
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Approved tomas@example.net.",
  );
});

it("Remove confirms and says installs are kept", async () => {
  renderApp("/beta");
  const row = (await screen.findByText("@northwind.io")).closest(
    "tr",
  ) as HTMLElement;
  expect(within(row).getByText("whole domain")).toBeInTheDocument();
  fireEvent.click(within(row).getByRole("button", { name: "Remove" }));
  const dlg = await screen.findByRole("dialog");
  expect(
    within(dlg).getByRole("heading", { name: "Remove @northwind.io?" }),
  ).toBeInTheDocument();
  expect(
    within(dlg).getByText("People who already made an instance keep it."),
  ).toBeInTheDocument();
  fireEvent.click(within(dlg).getByRole("button", { name: "Remove" }));
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Removed @northwind.io.",
  );
  expect(writes().map((w) => w.path)).toEqual([
    "/api/v1/beta/allowlist/%40northwind.io",
  ]);
});

it("the Add box takes several entries and names the first bad one, keeping the text", async () => {
  renderApp("/beta");
  const box = await screen.findByLabelText("Emails or domains to allow");
  expect(
    screen.getByText(
      "Emails or @domains, separated by commas, spaces or new lines.",
    ),
  ).toBeInTheDocument();
  const alert = screen.getByTestId("beta-add-err");
  expect(alert).toHaveAttribute("role", "alert");
  expect(alert).toHaveTextContent("");
  fireEvent.change(box, {
    target: { value: "lee@initech.com, acme, @gmail.com" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  // every bad entry, one line each
  await waitFor(() =>
    expect(
      Array.from(alert.querySelectorAll("p")).map((x) => x.textContent),
    ).toEqual([
      `"acme" isn't an email address or a domain like @acme.com.`,
      "@gmail.com would let in anyone with a Gmail address. Add emails one at a time instead.",
    ]),
  );
  expect(writes()).toHaveLength(1);
  expect(box).toHaveAttribute("aria-invalid", "true");
  expect(box).toHaveValue("lee@initech.com, acme, @gmail.com");
  fireEvent.change(box, { target: { value: "@gmail.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(
    await screen.findByText(
      "@gmail.com would let in anyone with a Gmail address. Add emails one at a time instead.",
    ),
  ).toBeInTheDocument();
  fireEvent.change(box, { target: { value: "ada@lovelace.dev" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(
    await screen.findByText("ada@lovelace.dev is already on the list."),
  ).toBeInTheDocument();
  fireEvent.change(box, {
    target: { value: "lee@initech.com, @acme.com\nzed@x.io" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  const toast = await screen.findByTestId("beta-toast");
  expect(toast).toHaveTextContent(
    "Allowed lee@initech.com, @acme.com, zed@x.io. We emailed lee@initech.com, zed@x.io. 1 person on the waitlist has an address at this domain. Approve them to tell them they're in.",
  );
  expect(box).toHaveValue("");
  // it asks for an action: it stays, and a click searches the domain
  fireEvent.click(
    within(toast).getByRole("button", { name: /1 person on the waitlist/ }),
  );
  expect(screen.getByLabelText("Search the waitlist")).toHaveValue("@acme.com");
  await waitFor(() =>
    expect(screen.queryByText("sam.rivera@northwind.io")).toBeNull(),
  );
  expect(screen.getAllByText("maya@acme.com").length).toBeGreaterThan(0);
  fireEvent.click(
    within(screen.getByTestId("beta-toast")).getByRole("button", {
      name: "Dismiss",
    }),
  );
  expect(screen.queryByTestId("beta-toast")).toBeNull();
  expect(writes().at(-1)?.body).toEqual({
    entries: ["lee@initech.com", "@acme.com", "zed@x.io"],
    sendEmail: true,
  });
});

it("Send invite email is checked by default; unchecking sends sendEmail: false and skips emailing", async () => {
  renderApp("/beta");
  const box = await screen.findByLabelText("Emails or domains to allow");
  const cb = screen.getByRole("checkbox", { name: "Send invite email" });
  expect(cb).toBeChecked();
  expect(cb).toBeEnabled();
  expect(document.getElementById("beta-add-email-hint")).toHaveTextContent(
    "Applies to individual emails; @domain entries never send email.",
  );

  // Default checked: sends sendEmail: true and emails direct address.
  fireEvent.change(box, { target: { value: "emailed@acme.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Allowed emailed@acme.com. We emailed them.",
  );
  expect(writes().at(-1)?.body).toEqual({
    entries: ["emailed@acme.com"],
    sendEmail: true,
  });

  // Uncheck: sends sendEmail: false for both direct and waitlisted emails without emailing or erroring.
  fireEvent.click(cb);
  expect(cb).not.toBeChecked();
  fireEvent.change(box, {
    target: { value: "silent@acme.com, sam.rivera@northwind.io" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  const t = await screen.findByTestId("beta-toast");
  await waitFor(() =>
    expect(t).toHaveTextContent(
      "Allowed silent@acme.com, sam.rivera@northwind.io.",
    ),
  );
  expect(t.textContent).not.toContain("We emailed");
  expect(t).toHaveAttribute("role", "status");
  expect(writes().at(-1)?.body).toEqual({
    entries: ["silent@acme.com", "sam.rivera@northwind.io"],
    sendEmail: false,
  });
});

it("Send invite email disables with muted label and swapped hint when all entries are @domains, and stays enabled on mixed entries", async () => {
  renderApp("/beta");
  const box = await screen.findByLabelText("Emails or domains to allow");
  const cb = screen.getByRole("checkbox", { name: "Send invite email" });
  const label = cb.closest("label") as HTMLElement;
  const hint = document.getElementById("beta-add-email-hint") as HTMLElement;

  // Default empty input: enabled, unmuted, clarifying hint.
  expect(cb).toBeChecked();
  expect(cb).toBeEnabled();
  expect(label).not.toHaveClass("muted");
  expect(hint).toHaveTextContent(
    "Applies to individual emails; @domain entries never send email.",
  );

  // Single @domain entry: disabled, muted label, swapped hint.
  fireEvent.change(box, { target: { value: "@acme.co" } });
  expect(cb).toBeDisabled();
  expect(label).toHaveClass("muted");
  expect(hint).toHaveTextContent("Not sent for @domain entries.");

  // Multiple @domain entries: still disabled, muted, swapped hint.
  fireEvent.change(box, {
    target: { value: "  @acme.co, @northwind.io\n@beta.org  " },
  });
  expect(cb).toBeDisabled();
  expect(label).toHaveClass("muted");
  expect(hint).toHaveTextContent("Not sent for @domain entries.");

  // Mixed email + @domain entries: enabled, unmuted, clarifying hint visible.
  fireEvent.change(box, { target: { value: "ada@acme.co, @acme.co" } });
  expect(cb).toBeEnabled();
  expect(label).not.toHaveClass("muted");
  expect(hint).toHaveTextContent(
    "Applies to individual emails; @domain entries never send email.",
  );

  fireEvent.change(box, { target: { value: "@acme.co, ada@acme.co" } });
  expect(cb).toBeEnabled();
  expect(label).not.toHaveClass("muted");
  expect(hint).toHaveTextContent(
    "Applies to individual emails; @domain entries never send email.",
  );

  // Whitespace/commas only: enabled, unmuted, default hint.
  fireEvent.change(box, { target: { value: " , \n " } });
  expect(cb).toBeEnabled();
  expect(label).not.toHaveClass("muted");
  expect(hint).toHaveTextContent(
    "Applies to individual emails; @domain entries never send email.",
  );
});

it("adding an exact email on the waitlist approves and emails them; a failed email says so", async () => {
  renderApp("/beta");
  const box = await screen.findByLabelText("Emails or domains to allow");
  await screen.findByText("sam.rivera@northwind.io");
  fireEvent.change(box, { target: { value: "sam.rivera@northwind.io" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Allowed sam.rivera@northwind.io. We emailed them.",
  );
});

it("adding an exact email whose approval email fails keeps them approved and says so", async () => {
  swap(createBetaMock({ failEmailFor: ["sub-sam"] }));
  renderApp("/beta");
  const box = await screen.findByLabelText("Emails or domains to allow");
  fireEvent.change(box, { target: { value: "sam.rivera@northwind.io" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  const t = await screen.findByTestId("beta-toast");
  expect(t).toHaveTextContent(
    "sam.rivera@northwind.io is allowed, but the email telling them didn't send (E_SENDER_NOT_VERIFIED). Send it again below, or tell them yourself.",
  );
  expect(t).toHaveAttribute("role", "alert");
});

it("adding an exact email not on the waitlist emails them, and a failed send keeps them allowed", async () => {
  swap(createBetaMock({ failEmailFor: ["fail@gmail.com"] }));
  renderApp("/beta");
  const box = await screen.findByLabelText("Emails or domains to allow");
  fireEvent.change(box, { target: { value: "zackbloom@gmail.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Allowed zackbloom@gmail.com. We emailed them.",
  );
  expect(await screen.findByText("zackbloom@gmail.com")).toBeInTheDocument();

  fireEvent.change(box, { target: { value: "fail@gmail.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => {
    const t = screen.getByTestId("beta-toast");
    expect(t).toHaveTextContent(
      "fail@gmail.com is allowed, but the email telling them didn't send (E_SENDER_NOT_VERIFIED). Send it again below, or tell them yourself.",
    );
    expect(t).toHaveAttribute("role", "alert");
  });
  expect(await screen.findByText("fail@gmail.com")).toBeInTheDocument();
});

it("Resend email shows on approved waitlist and direct email rows in Allowed (not @domains), with loading and sent feedback", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  use(
    http.post("*/api/v1/beta/resend", async ({ request }) => {
      const { email } = (await request.json()) as { email: string };
      await gate;
      return json({ email, emailSent: true });
    }),
  );
  renderApp("/beta");
  const allowedTable = await screen.findByRole("table", { name: "Allowed" });
  const domainRow = (
    await within(allowedTable).findByText("@northwind.io")
  ).closest("tr") as HTMLElement;
  expect(
    within(domainRow).queryByRole("button", { name: "Resend email" }),
  ).toBeNull();
  expect(within(domainRow).queryByRole("status")).toBeNull();
  expect(within(domainRow).queryByRole("alert")).toBeNull();

  // Approved waitlist row (fromWaitlist: true) has Resend email
  const waitlistAllowedRow = within(allowedTable)
    .getByText("ada@lovelace.dev")
    .closest("tr") as HTMLElement;
  expect(
    within(waitlistAllowedRow).getByRole("button", { name: "Resend email" }),
  ).toBeInTheDocument();

  // Direct email row (fromWaitlist: false): live regions are mounted in email cell before clicking Resend
  const directRow = within(allowedTable)
    .getByText("grace@hopper.org")
    .closest("tr") as HTMLElement;
  const emailCell = directRow.querySelector("td.em") as HTMLElement;
  expect(within(emailCell).getByRole("status")).toHaveTextContent("");
  expect(within(emailCell).getByRole("alert")).toHaveTextContent("");
  fireEvent.click(
    within(directRow).getByRole("button", { name: "Resend email" }),
  );
  const sendingBtn = await within(directRow).findByRole("button", {
    name: "Sending…",
  });
  expect(sendingBtn).toBeDisabled();
  expect(sendingBtn).toHaveAttribute("aria-busy", "true");
  const spinner = sendingBtn.querySelector(".oa-beta-spin");
  expect(spinner).not.toBeNull();
  expect(spinner).toHaveAttribute("aria-hidden", "true");
  expect(
    within(waitlistAllowedRow).getByRole("button", { name: "Resend email" }),
  ).toBeDisabled();

  release();
  await waitFor(() => {
    const pill = within(emailCell).getByRole("status");
    expect(pill).toHaveTextContent("Sent");
    expect(pill).toHaveClass("oa-beta-tag-sent");
  });
  const sentBtn = within(directRow).getByRole("button", { name: "Sent" });
  expect(sentBtn).toBeDisabled();
  expect(sentBtn).not.toHaveAttribute("aria-busy");
  expect(sentBtn.querySelector(".oa-beta-spin")).toBeNull();
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Emailed grace@hopper.org.",
  );
  expect(writes().map((w) => [w.path, w.body])).toEqual([
    ["/api/v1/beta/resend", { email: "grace@hopper.org" }],
  ]);
});

it("Resend email works on approved waitlist rows and reports send or HTTP errors inline", async () => {
  swap(createBetaMock({ failEmailFor: ["grace@hopper.org"] }));
  renderApp("/beta");
  const allowedTable = await screen.findByRole("table", { name: "Allowed" });

  // Approved waitlist row succeeds: green Sent pill next to email + disabled Sent button
  const adaRow = (
    await within(allowedTable).findByText("ada@lovelace.dev")
  ).closest("tr") as HTMLElement;
  const adaEmailCell = adaRow.querySelector("td.em") as HTMLElement;
  fireEvent.click(within(adaRow).getByRole("button", { name: "Resend email" }));
  await waitFor(() => {
    const pill = within(adaEmailCell).getByRole("status");
    expect(pill).toHaveTextContent("Sent");
    expect(pill).toHaveClass("oa-beta-tag-sent");
  });
  expect(within(adaRow).getByRole("button", { name: "Sent" })).toBeDisabled();
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Emailed ada@lovelace.dev.",
  );

  // Email send failure (HTTP 200, emailSent: false) shows DoR inline alert under email
  const graceRow = within(allowedTable)
    .getByText("grace@hopper.org")
    .closest("tr") as HTMLElement;
  const graceEmailCell = graceRow.querySelector("td.em") as HTMLElement;
  fireEvent.click(
    within(graceRow).getByRole("button", { name: "Resend email" }),
  );
  await waitFor(() => {
    const err = within(graceEmailCell).getByRole("alert");
    expect(err).toHaveClass("oa-beta-row-err");
    expect(err).toHaveTextContent(
      "Couldn't send invite email (sender not verified). Try again.",
    );
  });
  expect(
    within(graceRow).getByRole("button", { name: "Resend email" }),
  ).toBeEnabled();
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "grace@hopper.org is allowed, but the email telling them didn't send (E_SENDER_NOT_VERIFIED).",
  );

  // HTTP 429 rate_limited shows exact DoR error wording
  use(
    http.post("*/api/v1/beta/resend", () =>
      json(
        {
          error: {
            code: "rate_limited",
            message: "Too many requests",
          },
        },
        429,
      ),
    ),
  );
  fireEvent.click(
    within(graceRow).getByRole("button", { name: "Resend email" }),
  );
  await waitFor(() =>
    expect(within(graceEmailCell).getByRole("alert")).toHaveTextContent(
      "Couldn't send invite email (rate limited). Try again.",
    ),
  );
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "Couldn't send invite email (rate limited). Try again.",
  );

  // HTTP 404 not_found maps cleanly instead of raw e.message
  use(
    http.post("*/api/v1/beta/resend", () =>
      json(
        {
          error: {
            code: "not_found",
            message: "grace@hopper.org is not on the allow list",
          },
        },
        404,
      ),
    ),
  );
  fireEvent.click(
    within(graceRow).getByRole("button", { name: "Resend email" }),
  );
  await waitFor(() =>
    expect(within(graceEmailCell).getByRole("alert")).toHaveTextContent(
      "Couldn't send invite email (not on allowlist). Try again.",
    ),
  );

  // Retry succeeds: clears inline error, shows green Sent pill and disabled Sent button
  use(
    http.post("*/api/v1/beta/resend", async ({ request }) => {
      const { email } = (await request.json()) as { email: string };
      return json({ email, emailSent: true });
    }),
  );
  fireEvent.click(
    within(graceRow).getByRole("button", { name: "Resend email" }),
  );
  await waitFor(() => {
    expect(within(graceEmailCell).getByRole("alert")).toHaveTextContent("");
    expect(within(graceEmailCell).getByRole("status")).toHaveTextContent(
      "Sent",
    );
  });
  expect(within(graceRow).getByRole("button", { name: "Sent" })).toBeDisabled();
});

it("an approved row whose email didn't send shows 'Send email again', which sends it", async () => {
  const failEmailFor = ["sub-sam"];
  swap(createBetaMock({ failEmailFor }));
  renderApp("/beta");
  const row = (await screen.findByText("sam.rivera@northwind.io")).closest(
    "tr",
  ) as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "Approve" }));
  expect(await screen.findByTestId("beta-toast")).toHaveTextContent(
    "is allowed, but the email telling them didn't send",
  );
  const unsent = await screen.findByTestId("beta-unsent");
  expect(
    within(unsent).getByText("sam.rivera@northwind.io"),
  ).toBeInTheDocument();
  failEmailFor.length = 0;
  fireEvent.click(
    within(unsent).getByRole("button", { name: "Send email again" }),
  );
  expect(
    await screen.findByText("Emailed sam.rivera@northwind.io."),
  ).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByTestId("beta-unsent")).toBeNull());
  expect(writes().map((w) => w.body)).toEqual([
    { subs: ["sub-sam"] },
    { subs: ["sub-sam"] },
  ]);
});

it("search filters the waitlist by email or note; no match and empty states say so", async () => {
  renderApp("/beta");
  await screen.findByText("maya@acme.com");
  fireEvent.change(screen.getByLabelText("Search the waitlist"), {
    target: { value: "client reports" },
  });
  await waitFor(() => expect(screen.queryByText("maya@acme.com")).toBeNull(), {
    timeout: 3000,
  });
  expect(screen.getByText("ines@studiolumen.co")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Search the waitlist"), {
    target: { value: "zzz" },
  });
  expect(
    await screen.findByText(
      "No one matches that search.",
      {},
      { timeout: 3000 },
    ),
  ).toBeInTheDocument();
});

it("both empty states", async () => {
  swap(createBetaMock({ waitlist: [], allowed: [] }));
  renderApp("/beta");
  expect(await screen.findByText("Nobody is waiting.")).toBeInTheDocument();
  expect(
    screen.getByText("Nobody is allowed yet. Add an email or a domain."),
  ).toBeInTheDocument();
});

it("a note is shown as text only, with control, bidi and zero-width characters stripped", async () => {
  const evil = "<img src=x onerror=alert(1)>‮hidden​‍﻿⁦x⁩\u0007 ok";
  expect(cleanNote(evil)).toBe("<img src=x onerror=alert(1)>hiddenx ok");
  expect(cleanNote(null)).toBe("");
  expect(cleanNote("a\r\nb\tc d")).toBe("a b c d");
  swap(
    createBetaMock({
      waitlist: [
        {
          sub: "s1",
          email: "e@x.io",
          note: evil,
          joinedAt: Date.now() - 1000,
          status: "waiting",
          decidedBy: null,
          decidedAt: null,
          emailedAt: null,
        },
      ],
    }),
  );
  const { container } = renderApp("/beta");
  await screen.findByText("e@x.io");
  expect(container.querySelector("img")).toBeNull();
  const cell = container.querySelector(".oa-beta-nt");
  expect(cell?.textContent).toBe("<img src=x onerror=alert(1)>hiddenx ok");
});

it("a long note is clamped with more/less", async () => {
  renderApp("/beta");
  const row = (await screen.findByText("maya@acme.com")).closest(
    "tr",
  ) as HTMLElement;
  expect(row.querySelector(".oa-beta-nt")?.className).toContain("clamp");
  fireEvent.click(within(row).getByRole("button", { name: "more" }));
  expect(row.querySelector(".oa-beta-nt")?.className).not.toContain("clamp");
});

it("helpers: entries split on commas, spaces and new lines; joined reads relative", () => {
  expect(splitEntries(" a@b.co,c@d.io\n@e.com  f@g.org,, ")).toEqual([
    "a@b.co",
    "c@d.io",
    "@e.com",
    "f@g.org",
  ]);
  const n = 1_790_000_000_000;
  expect(fmtJoined(n - 5000, n)).toBe("just now");
  expect(fmtJoined(n - 86_400_000 * 1.2, n)).toBe("Yesterday");
  expect(fmtJoined(n - 86_400_000 * 6.5, n)).toBe("6 days ago");

  // Clean resend error mapping (never raw codes or raw error messages)
  expect(resendErrorText("TIMEOUT")).toBe(
    "Couldn't send invite email (timed out). Try again.",
  );
  expect(resendErrorText("email_not_configured")).toBe(
    "Couldn't send invite email (email not configured). Try again.",
  );
  expect(resendErrorText("invalid_address")).toBe(
    "Couldn't send invite email (invalid email address). Try again.",
  );
  expect(resendErrorText("send_failed")).toBe(
    "Couldn't send invite email (delivery failed). Try again.",
  );
  expect(resendErrorText("E_QUOTA_EXCEEDED")).toBe(
    "Couldn't send invite email (quota exceeded). Try again.",
  );
  expect(resendErrorText(new ApiError(429, "rate_limited", "raw 429"))).toBe(
    "Couldn't send invite email (rate limited). Try again.",
  );
  expect(resendErrorText(new ApiError(404, "not_found", "raw 404"))).toBe(
    "Couldn't send invite email (not on allowlist). Try again.",
  );
  expect(resendErrorText(new ApiError(500, "internal", "raw 500"))).toBe(
    "Couldn't send invite email (server error). Try again.",
  );
  expect(resendErrorText(new ApiError(503, "unavailable", "raw 503"))).toBe(
    "Couldn't send invite email (service unavailable). Try again.",
  );
  expect(resendErrorText(new Error("raw secret stack"))).toBe(
    "Couldn't send invite email (network error). Try again.",
  );
});

it("the API's refusal for a non-admin shows the load error, not a crash", async () => {
  use(
    http.get("*/api/v1/beta/stats", () =>
      json({ error: { code: "forbidden", message: "No." } }, 403),
    ),
  );
  renderApp("/beta");
  expect(
    await screen.findByText("Couldn't load the beta list"),
  ).toBeInTheDocument();
});

it("Staging QA card renders on staging, mints with CSRF, opens tab with noopener/noreferrer, copies link, and regenerates email", async () => {
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  renderApp("/beta");
  const card = await screen.findByTestId("staging-qa-card");
  expect(within(card).getByText("STAGING ONLY")).toBeInTheDocument();
  expect(
    within(card).getByRole("heading", {
      name: "Staging QA: Sign in as test user",
    }),
  ).toBeInTheDocument();

  const emailInput = within(card).getByLabelText(
    "Test user email",
  ) as HTMLInputElement;
  expect(emailInput.value).toMatch(
    /^qa-[a-z0-9]{5}@test\.open-artifacts-staging\.app$/,
  );
  expect(within(card).queryByRole("button", { name: "Copy link" })).toBeNull();
  expect(screen.queryByTestId("staging-qa-minted")).toBeNull();
  expect(screen.queryByTestId("staging-qa-error")).toBeNull();

  // Set deterministic test email and click Open signup as test user
  fireEvent.change(emailInput, {
    target: { value: "qa-k8f2m@test.open-artifacts-staging.app" },
  });
  fireEvent.click(
    within(card).getByRole("button", { name: "Open signup as test user" }),
  );

  const minted = await screen.findByTestId("staging-qa-minted");
  expect(minted).toHaveTextContent(
    "Link ready for qa-k8f2m@test.open-artifacts-staging.app.",
  );
  expect(minted).toHaveTextContent(
    "If a new tab did not open, copy this link and paste it into an incognito window.",
  );
  expect(minted).toHaveTextContent(
    "https://signup.open-artifacts-staging.app/auth/staging-test-handoff?t=",
  );
  expect(minted).toHaveTextContent("Single-use link · expires in 1 minute");

  const mintedUrl = minted.querySelector("#qa-url")?.textContent ?? "";
  expect(openSpy).toHaveBeenCalledWith(
    mintedUrl,
    "_blank",
    "noopener,noreferrer",
  );

  const req = writes().find(
    (w) => w.path === "/api/v1/staging/test-signup-session",
  );
  expect(req).toBeDefined();
  expect(req?.method).toBe("POST");
  expect(req?.body).toEqual({
    email: "qa-k8f2m@test.open-artifacts-staging.app",
  });
  expect(req?.csrf).toBeTruthy();

  // Copy link copies the exact URL and switches label to Copied
  fireEvent.click(within(card).getByRole("button", { name: "Copy link" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(mintedUrl));
  expect(
    await within(card).findByRole("button", { name: "Copied" }),
  ).toBeInTheDocument();

  // New email generates a fresh address and resets back to ready state
  fireEvent.click(within(card).getByRole("button", { name: "New email" }));
  expect(emailInput.value).toMatch(
    /^qa-[a-z0-9]{5}@test\.open-artifacts-staging\.app$/,
  );
  expect(screen.queryByTestId("staging-qa-minted")).toBeNull();
  expect(within(card).queryByRole("button", { name: "Copy link" })).toBeNull();

  openSpy.mockRestore();
});

it("Staging QA card does NOT render at all in production", async () => {
  use(
    http.get("*/api/v1/me", () =>
      json(
        fixtureMe({
          env: "prod",
          principal: "admin",
          role: "admin",
          email: "admin@open-artifacts.app",
          tokenId: null,
          tokenKind: null,
          tokenExpiresAt: null,
        }),
      ),
    ),
  );
  renderApp("/beta");
  await screen.findByText("maya@acme.com");
  expect(screen.queryByTestId("staging-qa-card")).toBeNull();
  expect(screen.queryByText("STAGING ONLY")).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Open signup as test user" }),
  ).toBeNull();
});

it("Staging QA card shows inline error banner on 400, 403, 404, 429, 502 and network failures", async () => {
  renderApp("/beta");
  const card = await screen.findByTestId("staging-qa-card");
  const emailInput = within(card).getByLabelText("Test user email");
  const openBtn = within(card).getByRole("button", {
    name: "Open signup as test user",
  });

  // 400 invalid_input (non-staging domain)
  fireEvent.change(emailInput, { target: { value: "user@gmail.com" } });
  fireEvent.click(openBtn);
  const err400 = await screen.findByTestId("staging-qa-error");
  expect(err400).toHaveAttribute("role", "alert");
  expect(err400).toHaveTextContent(
    "Couldn't create a test signup link. Enter a valid @test.open-artifacts-staging.app email address.",
  );

  // 502 server error matches DoR copy verbatim
  use(
    http.post("*/api/v1/staging/test-signup-session", () =>
      apiErr("internal", 502),
    ),
  );
  fireEvent.change(emailInput, {
    target: { value: "qa-k8f2m@test.open-artifacts-staging.app" },
  });
  fireEvent.click(openBtn);
  await waitFor(() =>
    expect(screen.getByTestId("staging-qa-error")).toHaveTextContent(
      "Couldn't create a test signup link. The staging sign-in service returned HTTP 502. Try again in a moment.",
    ),
  );

  // 429 rate limited
  use(
    http.post("*/api/v1/staging/test-signup-session", () =>
      apiErr("rate_limited", 429),
    ),
  );
  fireEvent.click(openBtn);
  await waitFor(() =>
    expect(screen.getByTestId("staging-qa-error")).toHaveTextContent(
      "Couldn't create a test signup link. Too many requests. Try again in a moment.",
    ),
  );

  // 403 forbidden
  use(
    http.post("*/api/v1/staging/test-signup-session", () =>
      apiErr("forbidden", 403),
    ),
  );
  fireEvent.click(openBtn);
  await waitFor(() =>
    expect(screen.getByTestId("staging-qa-error")).toHaveTextContent(
      "Couldn't create a test signup link. You don't have permission to create test signup links.",
    ),
  );

  // 404 not_found
  use(
    http.post("*/api/v1/staging/test-signup-session", () =>
      apiErr("not_found", 404),
    ),
  );
  fireEvent.click(openBtn);
  await waitFor(() =>
    expect(screen.getByTestId("staging-qa-error")).toHaveTextContent(
      "Couldn't create a test signup link. This staging helper isn't available here.",
    ),
  );

  // Helper unit checks
  expect(randomStagingTestEmail()).toMatch(
    /^qa-[a-z0-9]{5}@test\.open-artifacts-staging\.app$/,
  );
  expect(formatStagingLinkTtl(1_060_000, 1_000_000)).toBe(
    "Single-use link · expires in 1 minute",
  );
  expect(formatStagingLinkTtl(1_300_000, 1_000_000)).toBe(
    "Single-use link · expires in 5 minutes",
  );
  expect(formatStagingLinkTtl(1_045_000, 1_000_000)).toBe(
    "Single-use link · expires in 45 seconds",
  );
  expect(stagingTestSignupErrorText(new TypeError("Failed to fetch"))).toBe(
    "The staging sign-in service couldn't be reached. Try again in a moment.",
  );
});

it("Staging QA card clears minted link and Copy link immediately when email is edited", async () => {
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    renderApp("/beta");
    const card = await screen.findByTestId("staging-qa-card");
    const emailInput = within(card).getByLabelText(
      "Test user email",
    ) as HTMLInputElement;
    fireEvent.change(emailInput, {
      target: { value: "qa-edit1@test.open-artifacts-staging.app" },
    });
    fireEvent.click(
      within(card).getByRole("button", { name: "Open signup as test user" }),
    );
    await screen.findByTestId("staging-qa-minted");
    expect(
      within(card).getByRole("button", { name: "Copy link" }),
    ).toBeInTheDocument();

    // Editing the email immediately clears the stale minted link and Copy link button.
    fireEvent.change(emailInput, {
      target: { value: "qa-edit2@test.open-artifacts-staging.app" },
    });
    expect(screen.queryByTestId("staging-qa-minted")).toBeNull();
    expect(
      within(card).queryByRole("button", { name: "Copy link" }),
    ).toBeNull();
    expect(screen.queryByTestId("staging-qa-expired")).toBeNull();
  } finally {
    openSpy.mockRestore();
  }
});

it("Staging QA card expires minted link after expiresAt and clears expired note on edit, New email, or re-mint", async () => {
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    renderApp("/beta");
    const card = await screen.findByTestId("staging-qa-card");
    const emailInput = within(card).getByLabelText("Test user email");
    const openBtn = within(card).getByRole("button", {
      name: "Open signup as test user",
    });

    // 1) Mint, then advance past the 60s expiry: dead link and Copy link disappear, status note renders.
    fireEvent.click(openBtn);
    await screen.findByTestId("staging-qa-minted");
    expect(
      within(card).getByRole("button", { name: "Copy link" }),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.queryByTestId("staging-qa-minted")).toBeNull();
    expect(
      within(card).queryByRole("button", { name: "Copy link" }),
    ).toBeNull();
    const expiredNote = screen.getByTestId("staging-qa-expired");
    expect(expiredNote).toHaveAttribute("role", "status");
    expect(expiredNote).toHaveTextContent(
      "That link expired. Open a new one to try again.",
    );

    // Editing email clears the expired note.
    fireEvent.change(emailInput, {
      target: { value: "qa-after@test.open-artifacts-staging.app" },
    });
    expect(screen.queryByTestId("staging-qa-expired")).toBeNull();

    // 2) Re-mint and expire again, then verify New email clears the expired note.
    fireEvent.click(openBtn);
    await screen.findByTestId("staging-qa-minted");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByTestId("staging-qa-expired")).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "New email" }));
    expect(screen.queryByTestId("staging-qa-expired")).toBeNull();

    // 3) Re-mint and expire again, then verify re-minting clears the expired note.
    fireEvent.click(openBtn);
    await screen.findByTestId("staging-qa-minted");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByTestId("staging-qa-expired")).toBeInTheDocument();

    fireEvent.click(openBtn);
    await screen.findByTestId("staging-qa-minted");
    expect(screen.queryByTestId("staging-qa-expired")).toBeNull();
  } finally {
    vi.useRealTimers();
    openSpy.mockRestore();
  }
});

it("Staging QA card refuses Copy link and transitions to expired state if expiresAt passed before timer fired", async () => {
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  let now = 1_790_000_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    renderApp("/beta");
    const card = await screen.findByTestId("staging-qa-card");
    fireEvent.click(
      within(card).getByRole("button", { name: "Open signup as test user" }),
    );
    await screen.findByTestId("staging-qa-minted");
    const copyBtn = within(card).getByRole("button", { name: "Copy link" });

    // Simulate a throttled background tab where wall-clock time passed expiresAt before setTimeout ran.
    now += 60_000;
    fireEvent.click(copyBtn);

    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByTestId("staging-qa-minted")).toBeNull();
    expect(
      within(card).queryByRole("button", { name: "Copy link" }),
    ).toBeNull();
    const expiredNote = screen.getByTestId("staging-qa-expired");
    expect(expiredNote).toHaveAttribute("role", "status");
    expect(expiredNote).toHaveTextContent(
      "That link expired. Open a new one to try again.",
    );
  } finally {
    nowSpy.mockRestore();
    openSpy.mockRestore();
  }
});

it("Staging QA card clears stale link immediately on remint and ignores late clipboard resolution from previous link", async () => {
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  let resolveCopyA!: () => void;
  const copyAPromise = new Promise<void>((r) => {
    resolveCopyA = r;
  });
  const writeText = vi.fn().mockReturnValueOnce(copyAPromise);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  let resolveMintB!: () => void;
  const mintBGate = new Promise<void>((r) => {
    resolveMintB = r;
  });
  let mintCount = 0;
  use(
    http.post("*/api/v1/staging/test-signup-session", async ({ request }) => {
      const { email } = (await request.json()) as { email: string };
      mintCount += 1;
      if (mintCount === 1) {
        return json(
          {
            url: "https://signup.open-artifacts-staging.app/auth/staging-test-handoff?t=tok-a",
            email,
            expiresAt: Date.now() + 60_000,
          },
          201,
        );
      }
      await mintBGate;
      return json(
        {
          url: "https://signup.open-artifacts-staging.app/auth/staging-test-handoff?t=tok-b",
          email,
          expiresAt: Date.now() + 60_000,
        },
        201,
      );
    }),
  );

  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    renderApp("/beta");
    const card = await screen.findByTestId("staging-qa-card");
    const openBtn = within(card).getByRole("button", {
      name: "Open signup as test user",
    });

    // 1) Mint A succeeds (expiresAt = T0 + 60s).
    fireEvent.click(openBtn);
    const mintedA = await screen.findByTestId("staging-qa-minted");
    expect(mintedA).toHaveTextContent("tok-a");
    const copyBtnA = within(card).getByRole("button", { name: "Copy link" });

    // 2) Start deferred Copy A, then start deferred remint B.
    fireEvent.click(copyBtnA);
    expect(writeText).toHaveBeenCalledWith(
      "https://signup.open-artifacts-staging.app/auth/staging-test-handoff?t=tok-a",
    );
    fireEvent.click(openBtn);

    // 3) A's minted panel and Copy link button disappear immediately while B is pending.
    expect(screen.queryByTestId("staging-qa-minted")).toBeNull();
    expect(
      within(card).queryByRole("button", { name: "Copy link" }),
    ).toBeNull();
    expect(screen.queryByTestId("staging-qa-expired")).toBeNull();

    // 4) Advance clock +30s and resolve remint B (expiresAt = T0 + 90s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    resolveMintB();
    const mintedB = await screen.findByTestId("staging-qa-minted");
    expect(mintedB).toHaveTextContent("tok-b");
    expect(
      within(card).getByRole("button", { name: "Copy link" }),
    ).toBeInTheDocument();

    // 5) Advance clock +35s (T0 + 65s: past A's expiry, 25s left on B) and resolve Copy A.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    await act(async () => {
      resolveCopyA();
      await copyAPromise;
    });

    // 6) B is still visible with Copy link enabled and NOT overwritten by A's stale copy or expiry.
    expect(screen.getByTestId("staging-qa-minted")).toHaveTextContent("tok-b");
    const copyBtnB = within(card).getByRole("button", { name: "Copy link" });
    expect(copyBtnB).toBeEnabled();
    expect(within(card).queryByRole("button", { name: "Copied" })).toBeNull();
    expect(screen.queryByTestId("staging-qa-expired")).toBeNull();

    // 7) Advance remaining +25s (T0 + 90s): B expires cleanly at its own expiresAt.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(screen.queryByTestId("staging-qa-minted")).toBeNull();
    expect(
      within(card).queryByRole("button", { name: "Copy link" }),
    ).toBeNull();
    const expiredNote = screen.getByTestId("staging-qa-expired");
    expect(expiredNote).toHaveAttribute("role", "status");
    expect(expiredNote).toHaveTextContent(
      "That link expired. Open a new one to try again.",
    );
  } finally {
    vi.useRealTimers();
    openSpy.mockRestore();
  }
});

it("Staging QA card does not open or render an already-expired mint response", async () => {
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  let markMintStarted!: () => void;
  const mintStarted = new Promise<void>((r) => {
    markMintStarted = r;
  });
  let resolveMint!: () => void;
  const mintGate = new Promise<void>((r) => {
    resolveMint = r;
  });
  use(
    http.post("*/api/v1/staging/test-signup-session", async ({ request }) => {
      const { email } = (await request.json()) as { email: string };
      const expiresAt = Date.now() + 60_000;
      markMintStarted();
      await mintGate;
      return json(
        {
          url: "https://signup.open-artifacts-staging.app/auth/staging-test-handoff?t=tok-expired",
          email,
          expiresAt,
        },
        201,
      );
    }),
  );

  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    renderApp("/beta");
    const card = await screen.findByTestId("staging-qa-card");
    fireEvent.click(
      within(card).getByRole("button", { name: "Open signup as test user" }),
    );
    await mintStarted;

    // Advance past expiresAt before the 201 response arrives.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    resolveMint();

    const expiredNote = await screen.findByTestId("staging-qa-expired");
    expect(expiredNote).toHaveAttribute("role", "status");
    expect(expiredNote).toHaveTextContent(
      "That link expired. Open a new one to try again.",
    );
    expect(openSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("staging-qa-minted")).toBeNull();
    expect(
      within(card).queryByRole("button", { name: "Copy link" }),
    ).toBeNull();
  } finally {
    vi.useRealTimers();
    openSpy.mockRestore();
  }
});

it("Allowed table shows Their note column with short note, clamped long note more/less, No note, and Not from waitlist", async () => {
  renderApp("/beta");
  const allowedTable = await screen.findByRole("table", { name: "Allowed" });
  const headers = within(allowedTable)
    .getAllByRole("columnheader")
    .map((h) => h.textContent);
  expect(headers).toEqual([
    "Email or domain",
    "Their note",
    "Added by",
    "Added",
    "",
  ]);

  const adaRow = (
    await within(allowedTable).findByText("ada@lovelace.dev")
  ).closest("tr") as HTMLElement;
  expect(
    within(adaRow).getByText(
      "Design partner team evaluating shared plan reviews for six engineers.",
    ),
  ).toBeInTheDocument();
  expect(within(adaRow).queryByRole("button", { name: "more" })).toBeNull();

  const priyaRow = within(allowedTable)
    .getByText("priya@foundry.co")
    .closest("tr") as HTMLElement;
  expect(priyaRow.querySelector(".oa-beta-nt")?.className).toContain("clamp");
  const moreBtn = within(priyaRow).getByRole("button", { name: "more" });
  expect(moreBtn).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(moreBtn);
  expect(priyaRow.querySelector(".oa-beta-nt")?.className).not.toContain(
    "clamp",
  );
  const lessBtn = within(priyaRow).getByRole("button", { name: "less" });
  expect(lessBtn).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(lessBtn);
  expect(priyaRow.querySelector(".oa-beta-nt")?.className).toContain("clamp");

  const devonRow = within(allowedTable)
    .getByText("devon@brightloop.co")
    .closest("tr") as HTMLElement;
  expect(within(devonRow).getByText("No note")).toHaveClass("oa-beta-none");

  const graceRow = within(allowedTable)
    .getByText("grace@hopper.org")
    .closest("tr") as HTMLElement;
  expect(within(graceRow).getByText("Not from waitlist")).toHaveClass(
    "oa-beta-none",
  );

  const domainRow = within(allowedTable)
    .getByText("@northwind.io")
    .closest("tr") as HTMLElement;
  expect(within(domainRow).getByText("Not from waitlist")).toHaveClass(
    "oa-beta-none",
  );

  // Approving a waiting person carries their note into the Allowed table.
  const samWaitRow = (
    await screen.findByText("sam.rivera@northwind.io")
  ).closest("tr") as HTMLElement;
  fireEvent.click(within(samWaitRow).getByRole("button", { name: "Approve" }));
  await waitFor(() => {
    const samAllowedRow = within(allowedTable)
      .getByText("sam.rivera@northwind.io")
      .closest("tr") as HTMLElement;
    expect(
      within(samAllowedRow).getByText(
        "Status pages for our platform team, written by our agents.",
      ),
    ).toBeInTheDocument();
  });
});

it("Allowed search filters by email, domain, note, and addedBy, and renders empty search message", async () => {
  renderApp("/beta");
  const allowedTable = await screen.findByRole("table", { name: "Allowed" });
  await within(allowedTable).findByText("ada@lovelace.dev");
  const search = screen.getByLabelText("Search allowed entries and notes");
  expect(search).toHaveAttribute(
    "placeholder",
    "Search email, domain, or note",
  );

  // Match inside note text (case-insensitive, trimmed)
  fireEvent.change(search, { target: { value: "  SYNTHESIS sessions  " } });
  expect(
    within(allowedTable).getByText("priya@foundry.co"),
  ).toBeInTheDocument();
  expect(within(allowedTable).queryByText("ada@lovelace.dev")).toBeNull();
  expect(within(allowedTable).queryByText("grace@hopper.org")).toBeNull();

  // Match by domain
  fireEvent.change(search, { target: { value: "@northwind" } });
  expect(within(allowedTable).getByText("@northwind.io")).toBeInTheDocument();
  expect(within(allowedTable).queryByText("priya@foundry.co")).toBeNull();

  // Match by email
  fireEvent.change(search, { target: { value: "hopper.org" } });
  expect(
    within(allowedTable).getByText("grace@hopper.org"),
  ).toBeInTheDocument();
  expect(within(allowedTable).queryByText("@northwind.io")).toBeNull();

  // Match by addedBy
  fireEvent.change(search, { target: { value: "Leo Urbina" } });
  expect(
    within(allowedTable).getByText("ada@lovelace.dev"),
  ).toBeInTheDocument();
  expect(
    within(allowedTable).getByText("grace@hopper.org"),
  ).toBeInTheDocument();

  // Zero-match state inside Allowed table
  fireEvent.change(search, { target: { value: "no-such-entry-xyz" } });
  const emptyCell = within(allowedTable).getByText(
    "No allowed entries match that search.",
  );
  expect(emptyCell.tagName).toBe("TD");
  expect(emptyCell).toHaveAttribute("colspan", "5");

  // Clearing restores all rows
  fireEvent.change(search, { target: { value: "" } });
  expect(
    within(allowedTable).getByText("ada@lovelace.dev"),
  ).toBeInTheDocument();
  expect(within(allowedTable).getByText("@northwind.io")).toBeInTheDocument();
});

it("Declined and Approved-not-emailed tables include Their note column with headers and Note toggle", async () => {
  const failEmailFor = ["sub-sam"];
  swap(createBetaMock({ failEmailFor }));
  renderApp("/beta");

  // Decline Maya (long note) and inspect Declined table headers and notes
  const mayaRow = (await screen.findByText("maya@acme.com")).closest(
    "tr",
  ) as HTMLElement;
  fireEvent.click(within(mayaRow).getByRole("button", { name: "Decline" }));
  fireEvent.click(
    within(await screen.findByRole("dialog")).getByRole("button", {
      name: "Decline",
    }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Show declined (2)" }),
  );
  const declined = await screen.findByTestId("beta-declined");
  expect(
    within(declined).getByText(
      "Declined applicants stay hidden from the main Waitlist unless toggled on.",
    ),
  ).toBeInTheDocument();
  expect(
    within(declined)
      .getAllByRole("columnheader")
      .map((h) => h.textContent),
  ).toEqual(["Email", "Joined", "Their note", ""]);
  expect(
    within(declined).getByText(
      "Testing solo note taking for personal bookmarks.",
    ),
  ).toBeInTheDocument();
  const declinedMaya = within(declined)
    .getByText("maya@acme.com")
    .closest("tr") as HTMLElement;
  expect(declinedMaya.querySelector(".oa-beta-nt")?.className).toContain(
    "clamp",
  );
  fireEvent.click(within(declinedMaya).getByRole("button", { name: "more" }));
  expect(declinedMaya.querySelector(".oa-beta-nt")?.className).not.toContain(
    "clamp",
  );

  // Approve Sam with failed email -> appears in Approved, not emailed with Their note
  const samRow = (await screen.findByText("sam.rivera@northwind.io")).closest(
    "tr",
  ) as HTMLElement;
  fireEvent.click(within(samRow).getByRole("button", { name: "Approve" }));
  const unsent = await screen.findByTestId("beta-unsent");
  expect(
    within(unsent)
      .getAllByRole("columnheader")
      .map((h) => h.textContent),
  ).toEqual(["Email", "Joined", "Their note", ""]);
  expect(
    within(unsent).getByText(
      "Status pages for our platform team, written by our agents.",
    ),
  ).toBeInTheDocument();
});
