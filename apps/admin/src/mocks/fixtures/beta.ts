import type { Allowed, WaitPerson } from "../../api/beta";

// The Beta tab's fixtures (jL29NAp7gLQFqT9U & cloud#1168 DoR bHXr6aYUpfAuBMno):
// four waiting, one declined, three approved from waitlist (short note, long
// note, null note), one direct email add, and one domain.

const DAY = 86_400_000;
const LONG =
  "We run a six-person agency and every client plan ends up buried in a chat. I'd put each plan on a page the client can comment on, and let our agents keep the status pages up to date so nobody has to ask where things are any more. We'd start with two";
const LONG_ALLOWED =
  "Our product research team runs weekly synthesis sessions with design and engineering leads. We want shared review pages where agents summarize interview transcripts, attach draft specs, and track open questions directly on the paragraph instead of scattering notes across five separate threads.";
const ADA_NOTE =
  "Design partner team evaluating shared plan reviews for six engineers.";

const person = (
  sub: string,
  email: string,
  daysAgo: number,
  note: string | null,
  now: number,
  status: WaitPerson["status"] = "waiting",
  extra: Partial<
    Pick<WaitPerson, "decidedBy" | "decidedAt" | "emailedAt">
  > = {},
): WaitPerson => ({
  sub,
  email,
  note,
  joinedAt: now - daysAgo * DAY,
  status,
  decidedBy: extra.decidedBy ?? null,
  decidedAt: extra.decidedAt ?? null,
  emailedAt: extra.emailedAt ?? null,
});

export const BETA_WAITLIST = (now: number): WaitPerson[] => [
  person("sub-maya", "maya@acme.com", 6, LONG, now),
  person(
    "sub-sam",
    "sam.rivera@northwind.io",
    4,
    "Status pages for our platform team, written by our agents.",
    now,
  ),
  person("sub-okafor", "j.okafor@gmail.com", 2, null, now),
  person(
    "sub-ines",
    "ines@studiolumen.co",
    1,
    "Client reports. I want comments on the page, not in email.",
    now,
  ),
  person(
    "sub-tomas",
    "tomas@example.net",
    5,
    "Testing solo note taking for personal bookmarks.",
    now,
    "declined",
  ),
  person("sub-ada", "ada@lovelace.dev", 9, ADA_NOTE, now, "approved", {
    decidedBy: "Leo Urbina",
    decidedAt: now - 7 * DAY,
    emailedAt: now - 7 * DAY,
  }),
  person("sub-priya", "priya@foundry.co", 8, LONG_ALLOWED, now, "approved", {
    decidedBy: "Leo Urbina",
    decidedAt: now - 5 * DAY,
    emailedAt: now - 5 * DAY,
  }),
  person("sub-devon", "devon@brightloop.co", 7, null, now, "approved", {
    decidedBy: "Leo Urbina",
    decidedAt: now - 4 * DAY,
    emailedAt: now - 4 * DAY,
  }),
];

export const BETA_ALLOWED = (now: number): Allowed[] => [
  {
    entry: "@northwind.io",
    kind: "domain",
    addedBy: "Leo Urbina",
    addedAt: now - 8 * DAY,
    fromWaitlist: false,
    note: null,
  },
  {
    entry: "ada@lovelace.dev",
    kind: "email",
    addedBy: "Leo Urbina",
    addedAt: now - 7 * DAY,
    fromWaitlist: true,
    note: ADA_NOTE,
  },
  {
    entry: "priya@foundry.co",
    kind: "email",
    addedBy: "Leo Urbina",
    addedAt: now - 5 * DAY,
    fromWaitlist: true,
    note: LONG_ALLOWED,
  },
  {
    entry: "devon@brightloop.co",
    kind: "email",
    addedBy: "Leo Urbina",
    addedAt: now - 4 * DAY,
    fromWaitlist: true,
    note: null,
  },
  {
    entry: "grace@hopper.org",
    kind: "email",
    addedBy: "Leo Urbina",
    addedAt: now - 3 * DAY,
    fromWaitlist: false,
    note: null,
  },
];
