import { HttpResponse, http } from "msw";
import type {
  AddResult,
  Allowed,
  ApproveResult,
  BetaMode,
  BetaStats,
  WaitPerson,
} from "../api/beta";
import { BETA_ALLOWED, BETA_WAITLIST } from "./fixtures/beta";

// A stateful mock of /api/v1/beta/* (#2096): approve, decline, add, remove
// work against in-memory lists, with the real API's refusal strings. Fresh
// state per call; the dev mock and the unit tests each make their own.

const PUBLIC: Record<string, string> = {
  "gmail.com": "Gmail",
  "googlemail.com": "Gmail",
  "outlook.com": "Outlook",
  "hotmail.com": "Hotmail",
  "yahoo.com": "Yahoo",
  "icloud.com": "iCloud",
  "proton.me": "Proton",
  "protonmail.com": "Proton",
  "aol.com": "AOL",
  "live.com": "Live",
  "msn.com": "MSN",
  "me.com": "iCloud",
  "mac.com": "iCloud",
  "gmx.com": "GMX",
  "gmx.de": "GMX",
  "yandex.com": "Yandex",
  "yandex.ru": "Yandex",
  "mail.com": "Mail.com",
  "zoho.com": "Zoho",
};
const DOMAIN_RE = /^@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const EMAIL_RE = /^[!#-+\-.-:=?A-~]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const STAGING_TEST_EMAIL_RE =
  /^[a-z0-9][a-z0-9._-]{0,40}@test\.open-artifacts-staging\.app$/;

export function createBetaMock(
  o: {
    mode?: BetaMode;
    waitlist?: WaitPerson[];
    allowed?: Allowed[];
    signupsToday?: number;
    cap?: number | null;
    /** Approvals answer "the email didn't send" for these subs. */
    failEmailFor?: string[];
    now?: () => number;
  } = {},
) {
  const now = o.now ?? (() => Date.now());
  let wait = (o.waitlist ?? BETA_WAITLIST(now())).map((w) => ({ ...w }));
  let allowed = (o.allowed ?? BETA_ALLOWED(now())).map((a) => ({ ...a }));
  const mode = o.mode ?? "invite";
  const err = (
    code: string,
    status: number,
    message: string,
    details?: unknown,
  ) => HttpResponse.json({ error: { code, message, details } }, { status });
  const stats = (): BetaStats => ({
    waiting: wait.filter((w) => w.status === "waiting").length,
    declined: wait.filter((w) => w.status === "declined").length,
    unsent: wait.filter((w) => w.status === "approved" && w.emailedAt === null)
      .length,
    allowedEmails: allowed.filter((a) => a.kind === "email").length,
    allowedDomains: allowed.filter((a) => a.kind === "domain").length,
    signupsToday: o.signupsToday ?? 7,
    cap: o.cap === undefined ? 20 : o.cap,
    mode,
  });
  const handlers = [
    http.get("*/api/v1/beta/stats", () => HttpResponse.json(stats())),
    http.get("*/api/v1/beta/waitlist", ({ request }) => {
      const u = new URL(request.url);
      const st = u.searchParams.get("status") ?? "waiting";
      const q = (u.searchParams.get("q") ?? "").toLowerCase();
      const items = wait
        .filter((w) =>
          st === "all"
            ? true
            : st === "unsent"
              ? w.status === "approved" && w.emailedAt === null
              : w.status === st,
        )
        .filter(
          (w) =>
            !q ||
            w.email.toLowerCase().includes(q) ||
            (w.note ?? "").toLowerCase().includes(q),
        )
        .sort((a, b) => a.joinedAt - b.joinedAt);
      return HttpResponse.json({ items });
    }),
    http.get("*/api/v1/beta/allowlist", () => {
      const items = [...allowed]
        .sort((a, b) => b.addedAt - a.addedAt || a.entry.localeCompare(b.entry))
        .map((a) => {
          const approved = wait
            .filter(
              (w) =>
                w.email.toLowerCase() === a.entry && w.status === "approved",
            )
            .sort((x, y) => {
              const xHas = (x.note?.trim() ?? "") !== "" ? 0 : 1;
              const yHas = (y.note?.trim() ?? "") !== "" ? 0 : 1;
              if (xHas !== yHas) return xHas - yHas;
              const d = (y.decidedAt ?? 0) - (x.decidedAt ?? 0);
              if (d !== 0) return d;
              const j = y.joinedAt - x.joinedAt;
              if (j !== 0) return j;
              return x.sub < y.sub ? 1 : x.sub > y.sub ? -1 : 0;
            });
          if (approved.length > 0) {
            const top = approved[0];
            const note = top?.note && top.note.trim() !== "" ? top.note : null;
            return { ...a, fromWaitlist: true, note };
          }
          const note =
            a.fromWaitlist && a.note && a.note.trim() !== "" ? a.note : null;
          return { ...a, note };
        });
      return HttpResponse.json({ items });
    }),
    http.post("*/api/v1/beta/waitlist/approve", async ({ request }) => {
      const { subs } = (await request.json()) as { subs: string[] };
      const results: ApproveResult["results"] = [];
      for (const sub of new Set(subs)) {
        const w = wait.find((x) => x.sub === sub);
        if (!w) {
          results.push({ sub, result: "not_found" });
          continue;
        }
        if (w.status === "approved" && w.emailedAt !== null) {
          results.push({ sub, email: w.email, result: "already_approved" });
          continue;
        }
        const resent = w.status === "approved";
        w.status = "approved";
        w.decidedBy = "admin@example.com";
        w.decidedAt = now();
        w.decidedBy = "admin@example.com";
        w.decidedAt = now();
        if (!allowed.some((a) => a.entry === w.email))
          allowed.unshift({
            entry: w.email,
            kind: "email",
            addedBy: "admin@example.com",
            addedAt: now(),
            fromWaitlist: true,
            note: w.note && w.note.trim() !== "" ? w.note : null,
          });
        const fail = o.failEmailFor?.includes(sub);
        w.emailedAt = fail ? null : now();
        results.push({
          sub,
          email: w.email,
          result: "approved",
          ...(resent ? { resent: true } : {}),
          emailSent: !fail,
          ...(fail ? { emailError: "E_SENDER_NOT_VERIFIED" } : {}),
        });
      }
      return HttpResponse.json({
        results,
        approved: results.filter((r) => r.result === "approved").length,
        emailFailed: results.filter((r) => r.emailSent === false).length,
      });
    }),
    http.post("*/api/v1/beta/waitlist/decline", async ({ request }) => {
      const { sub } = (await request.json()) as { sub: string };
      const w = wait.find((x) => x.sub === sub);
      if (!w) return err("not_found", 404, "no such person on the waitlist");
      if (w.status === "approved")
        return err("invalid_state", 409, "already approved");
      w.status = "declined";
      return HttpResponse.json({ sub, email: w.email, status: "declined" });
    }),
    http.post("*/api/v1/beta/allowlist", async ({ request }) => {
      const { entries, sendEmail = true } = (await request.json()) as {
        entries: string[];
        sendEmail?: boolean;
      };
      const norm = entries.map((e) => e.trim().toLowerCase());
      const seen = new Set<string>();
      const errors: { entry: string; message: string }[] = [];
      for (const e of norm) {
        const bad = DOMAIN_RE.test(e)
          ? PUBLIC[e.slice(1)]
            ? `${e} would let in anyone with a ${PUBLIC[e.slice(1)]} address. Add emails one at a time instead.`
            : null
          : !EMAIL_RE.test(e)
            ? `"${e}" isn't an email address or a domain like @acme.com.`
            : null;
        const dup =
          allowed.some((a) => a.entry === e) || seen.has(e)
            ? `${e} is already on the list.`
            : null;
        const message = bad ?? dup;
        if (message) errors.push({ entry: e, message });
        seen.add(e);
      }
      if (errors.length)
        return err(
          "invalid_input",
          400,
          errors.map((x) => x.message).join("\n"),
          { errors },
        );
      const results: AddResult[] = [];
      for (const e of norm) {
        allowed.unshift({
          entry: e,
          kind: e.startsWith("@") ? "domain" : "email",
          addedBy: "admin@example.com",
          addedAt: now(),
          fromWaitlist: false,
          note: null,
        });
        if (e.startsWith("@")) {
          results.push({
            entry: e,
            waitingOnDomain: wait.filter(
              (w) => w.status === "waiting" && w.email.endsWith(e),
            ).length,
          });
          continue;
        }
        const w = wait.find(
          (x) => x.email.toLowerCase() === e && x.status !== "approved",
        );
        if (!w) {
          const alreadyEmailed = wait.some(
            (x) =>
              x.email.toLowerCase() === e &&
              x.status === "approved" &&
              x.emailedAt !== null,
          );
          if (alreadyEmailed || !sendEmail) {
            results.push({ entry: e });
            continue;
          }
          const fail = o.failEmailFor?.includes(e);
          results.push({
            entry: e,
            emailSent: !fail,
            ...(fail ? { emailError: "E_SENDER_NOT_VERIFIED" } : {}),
          });
          continue;
        }
        w.status = "approved";
        w.decidedBy = "admin@example.com";
        w.decidedAt = now();
        if (!sendEmail) {
          results.push({ entry: e, approved: true });
          continue;
        }
        const fail =
          o.failEmailFor?.includes(w.sub) || o.failEmailFor?.includes(e);
        w.emailedAt = fail ? null : now();
        results.push({
          entry: e,
          approved: true,
          emailSent: !fail,
          ...(fail ? { emailError: "E_SENDER_NOT_VERIFIED" } : {}),
        });
      }
      return HttpResponse.json({ added: norm, results });
    }),
    http.post("*/api/v1/beta/resend", async ({ request }) => {
      const { email: raw } = (await request.json()) as { email: string };
      const email = String(raw ?? "")
        .trim()
        .toLowerCase();
      if (email.startsWith("@") || !EMAIL_RE.test(email))
        return err("invalid_input", 400, `"${email}" isn't an email address.`);
      if (!allowed.some((a) => a.entry === email))
        return err("not_found", 404, `${email} is not on the allow list`);
      if (o.failEmailFor?.includes(email))
        return HttpResponse.json({
          email,
          emailSent: false,
          emailError: "E_SENDER_NOT_VERIFIED",
        });
      for (const w of wait)
        if (w.email.toLowerCase() === email && w.status === "approved")
          w.emailedAt = now();
      return HttpResponse.json({ email, emailSent: true });
    }),
    http.delete("*/api/v1/beta/allowlist/:entry", ({ params }) => {
      const entry = decodeURIComponent(String(params.entry)).toLowerCase();
      if (!allowed.some((a) => a.entry === entry))
        return err("not_found", 404, "that entry is not on the list");
      allowed = allowed.filter((a) => a.entry !== entry);
      for (const w of wait)
        if (w.email === entry && w.status === "approved") {
          w.status = "waiting";
          w.decidedBy = null;
          w.decidedAt = null;
          w.emailedAt = null;
        }
      return HttpResponse.json({ removed: entry });
    }),
    http.post("*/api/v1/staging/test-signup-session", async ({ request }) => {
      const { email: raw } = (await request.json()) as { email?: unknown };
      const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      const local = email.includes("@")
        ? email.slice(0, email.indexOf("@"))
        : "";
      if (
        !STAGING_TEST_EMAIL_RE.test(email) ||
        local.includes("..") ||
        local.endsWith(".")
      ) {
        return err(
          "invalid_input",
          400,
          "email must be a valid @test.open-artifacts-staging.app address",
          { fields: ["email"] },
        );
      }
      const token = "stg_9f4b2c8e1a7d3f6b0c5e2a4d8f1b0a1c2d3e4f5a6b7";
      return HttpResponse.json(
        {
          url: `https://signup.open-artifacts-staging.app/auth/staging-test-handoff?t=${token}`,
          email,
          expiresAt: now() + 60_000,
        },
        { status: 201 },
      );
    }),
  ];
  return {
    handlers,
    /** Test access to the state. */
    state: () => ({ wait, allowed }),
    reset: () => {
      wait = (o.waitlist ?? BETA_WAITLIST(now())).map((w) => ({ ...w }));
      allowed = (o.allowed ?? BETA_ALLOWED(now())).map((a) => ({ ...a }));
    },
  };
}
