import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { ApiError, api } from "./client";

// The private beta's admin API (#2096): /api/v1/beta/*, served on the admin
// host only. Not contract routes, so these are plain calls.

export type BetaMode = "false" | "true" | "test-users" | "invite";
export type BetaStats = {
  waiting: number;
  declined: number;
  /** Approved, but the approval email never went out. */
  unsent: number;
  allowedEmails: number;
  allowedDomains: number;
  signupsToday: number;
  /** null: the daily cap is off. */
  cap: number | null;
  mode: BetaMode;
};
export type WaitStatus = "waiting" | "approved" | "declined" | "unsent";
export type WaitPerson = {
  sub: string;
  email: string;
  note: string | null;
  joinedAt: number;
  status: WaitStatus;
  decidedBy: string | null;
  decidedAt: number | null;
  emailedAt: number | null;
};
export type Allowed = {
  entry: string;
  kind: "email" | "domain";
  addedBy: string;
  addedAt: number;
  fromWaitlist: boolean;
  note: string | null;
};
export type ApproveResult = {
  results: {
    sub: string;
    email?: string;
    result: "approved" | "already_approved" | "not_found";
    emailSent?: boolean;
    emailError?: string;
    resent?: boolean;
  }[];
  approved: number;
  emailFailed: number;
};

export type AddResult = {
  entry: string;
  approved?: boolean;
  emailSent?: boolean;
  emailError?: string;
  waitingOnDomain?: number;
};

export type ResendResult = {
  email: string;
  emailSent: boolean;
  emailError?: string;
};

export const STAGING_TEST_SIGNUP_DOMAIN = "test.open-artifacts-staging.app";

export type StagingTestSignupResult = {
  url: string;
  email: string;
  expiresAt: number;
};

export const BETA_KEY = ["beta"] as const;

export const betaStatsQuery = () =>
  queryOptions({
    queryKey: [...BETA_KEY, "stats"],
    queryFn: () => api.get<BetaStats>("/beta/stats"),
    refetchInterval: 30_000,
  });
export const waitlistQuery = (o: { status: WaitStatus; q: string }) =>
  queryOptions({
    queryKey: [...BETA_KEY, "waitlist", o],
    queryFn: () =>
      api.get<{ items: WaitPerson[] }>(
        `/beta/waitlist?status=${o.status}${o.q ? `&q=${encodeURIComponent(o.q)}` : ""}`,
      ),
    placeholderData: keepPreviousData,
  });
export const allowedQuery = () =>
  queryOptions({
    queryKey: [...BETA_KEY, "allowed"],
    queryFn: () => api.get<{ items: Allowed[] }>("/beta/allowlist"),
  });

export const approvePeople = (subs: string[]) =>
  api.post<ApproveResult>("/beta/waitlist/approve", { subs });
export const declinePerson = (sub: string) =>
  api.post<unknown>("/beta/waitlist/decline", { sub });
export const addAllowed = (entries: string[], sendEmail?: boolean) =>
  api.post<{ added: string[]; results: AddResult[] }>(
    "/beta/allowlist",
    sendEmail === undefined ? { entries } : { entries, sendEmail },
  );
export const removeAllowed = (entry: string) =>
  api.delete<{ removed: string }>(
    `/beta/allowlist/${encodeURIComponent(entry)}`,
  );
export const resendBetaEmail = (email: string) =>
  api.post<ResendResult>("/beta/resend", { email });
export const mintStagingTestSignup = (email: string) =>
  api.post<StagingTestSignupResult>("/staging/test-signup-session", { email });

const QA_SLUG_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Generates a fresh throwaway staging QA address (`qa-<5-alnum>@test.open-artifacts-staging.app`). */
export function randomStagingTestEmail(): string {
  const bytes = new Uint8Array(5);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1)
      bytes[i] = Math.floor(Math.random() * 256);
  }
  let slug = "";
  for (let i = 0; i < bytes.length; i += 1)
    slug += QA_SLUG_CHARS[(bytes[i] ?? 0) % QA_SLUG_CHARS.length];
  return `qa-${slug}@${STAGING_TEST_SIGNUP_DOMAIN}`;
}

/** Human-readable expiry line derived from the handoff's `expiresAt` timestamp. */
export function formatStagingLinkTtl(
  expiresAt: number,
  now: number = Date.now(),
): string {
  const secs = Math.max(1, Math.round((expiresAt - now) / 1000));
  if (secs < 60)
    return `Single-use link · expires in ${secs} ${secs === 1 ? "second" : "seconds"}`;
  const mins = Math.round(secs / 60);
  return `Single-use link · expires in ${mins} ${mins === 1 ? "minute" : "minutes"}`;
}

/** Detail sentence shown after "Couldn't create a test signup link." in the error banner. */
export function stagingTestSignupErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "invalid_input")
      return `Enter a valid @${STAGING_TEST_SIGNUP_DOMAIN} email address.`;
    if (err.status === 429 || err.code === "rate_limited")
      return "Too many requests. Try again in a moment.";
    if (err.status === 403 || err.code === "forbidden")
      return "You don't have permission to create test signup links.";
    if (err.status === 404 || err.code === "not_found")
      return "This staging helper isn't available here.";
    return `The staging sign-in service returned HTTP ${err.status}. Try again in a moment.`;
  }
  return "The staging sign-in service couldn't be reached. Try again in a moment.";
}

/** The Add box's text as entries: split on commas, spaces and new lines. */
export const splitEntries = (text: string): string[] =>
  text.split(/[\s,]+/).filter(Boolean);

/**
 * A note as plain text to show: the note is stored raw, so control, format
 * (bidi overrides and isolates, zero-width characters, BOM) and line/paragraph
 * separator characters are dropped, and runs of space collapse. React renders
 * the result as text; nothing here is ever HTML.
 */
export const cleanNote = (note: string | null | undefined): string =>
  (note ?? "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[\p{Cf}]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();

/** Every bad entry of a refused Add, one line each (the API's own strings). */
export const addErrorLines = (e: unknown): string[] => {
  const d = (e as { details?: { errors?: { message?: string }[] } }).details;
  const lines = d?.errors?.flatMap((x) => (x.message ? [x.message] : []));
  return lines?.length ? lines : [e instanceof Error ? e.message : ""];
};

/** What the Add toast says: who was allowed, who was emailed, who still waits. */
/** The one sentence for a send that failed, in Product's words. */
export const emailFailedText = (emails: string[], code: string | undefined) =>
  emails.length === 1
    ? `${emails[0]} is allowed, but the email telling them didn't send (${code}). Send it again below, or tell them yourself.`
    : `${emails.join(", ")} are allowed, but the emails telling them didn't send (${code}). Send them again below, or tell them yourself.`;

const RESEND_REASON: Readonly<Record<string, string>> = {
  email_not_configured: "email not configured",
  invalid_address: "invalid email address",
  send_failed: "delivery failed",
  TIMEOUT: "timed out",
  E_TIMEOUT: "timed out",
  E_SENDER_NOT_VERIFIED: "sender not verified",
  E_RATE_LIMITED: "rate limited",
  RATE_LIMITED: "rate limited",
  E_SERVICE_UNAVAILABLE: "service unavailable",
  E_TEMPORARY_FAILURE: "service unavailable",
  rate_limited: "rate limited",
  not_found: "not on allowlist",
  invalid_input: "invalid email address",
  forbidden: "permission denied",
  unauthenticated: "session expired",
  reauth_required: "sign-in required",
  csrf_failed: "session changed",
  unavailable: "service unavailable",
  internal: "server error",
};

/** Short plain reason for a failed invite resend (never raw codes or error messages). */
export function resendErrorReason(err: unknown): string {
  if (typeof err === "string") {
    const trimmed = err.trim();
    if (!trimmed) return "delivery failed";
    const mapped = Object.hasOwn(RESEND_REASON, trimmed)
      ? RESEND_REASON[trimmed]
      : undefined;
    if (mapped) return mapped;
    if (/^(?:E_)?[A-Z][A-Z0-9_]*$/.test(trimmed))
      return trimmed.replace(/^E_/, "").toLowerCase().replaceAll("_", " ");
    return "delivery failed";
  }
  if (err instanceof ApiError) {
    const mapped = Object.hasOwn(RESEND_REASON, err.code)
      ? RESEND_REASON[err.code]
      : undefined;
    if (mapped) return mapped;
    if (err.status === 429) return "rate limited";
    if (err.status === 404) return "not on allowlist";
    if (err.status === 403) return "permission denied";
    if (err.status === 400) return "invalid request";
    if (err.status >= 500) return "server error";
    return "request failed";
  }
  return "network error";
}

/** Inline error copy for a failed invite resend, matching Design's DoR. */
export const resendErrorText = (err: unknown): string =>
  `Couldn't send invite email (${resendErrorReason(err)}). Try again.`;

export function addToast(r: { added: string[]; results: AddResult[] }): {
  text: string;
  bad: boolean;
  domain?: string;
} {
  const sent = r.results.filter((x) => x.emailSent === true);
  const failed = r.results.filter((x) => x.emailSent === false);
  const only = r.added.length === 1;
  let text = `Allowed ${r.added.join(", ")}.`;
  if (sent.length)
    text += only
      ? " We emailed them."
      : ` We emailed ${sent.map((x) => x.entry).join(", ")}.`;
  if (failed.length)
    text = `${sent.length ? `${text} ` : ""}${emailFailedText(
      failed.map((x) => x.entry),
      failed[0]?.emailError,
    )}`;
  const doms = r.results.filter((x) => (x.waitingOnDomain ?? 0) > 0);
  const n = doms.reduce((a, x) => a + (x.waitingOnDomain ?? 0), 0);
  if (n > 0)
    text += ` ${n === 1 ? "1 person on the waitlist has an address" : `${n} people on the waitlist have addresses`} at ${doms.length === 1 ? "this domain" : "these domains"}. Approve them to tell them they're in.`;
  return { text, bad: failed.length > 0, domain: doms[0]?.entry };
}
