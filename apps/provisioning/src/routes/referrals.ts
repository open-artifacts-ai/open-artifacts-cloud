import { API_ERROR_STATUS } from "@oa/provisioning-contract/error-codes";
import { type AuditEntry, audit } from "../audit.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import type { Principal } from "../principal.js";
import { ADDRESS_RE, REPLY_TO, SENDER_NAME } from "../signup/approval-email.js";
import { normEmail } from "../signup/gate.js";

const MAX_INVITES = 6;
const CODE_BYTES = 16;
const SOLO_MONTH_CENTS = 100;
const TEAM_CREDIT_CENTS = 1000;

export const REFERRAL_PATH_RE = /^\/api\/v1\/referrals(\/[^?]*)?$/;

/**
 * The fixed refusals an install acts on (cloud #881): the gate answers
 * `{ error: code }` with this status, so the install can show the right
 * sentence. The admin API maps them back to its own ApiError codes.
 */
export const REFERRAL_REFUSALS = {
  invites_used: 409,
  bad_email: 400,
  self_invite: 400,
  already_invited: 409,
  invite_not_found: 404,
  not_pending: 409,
} as const;
export type ReferralRefusalCode = keyof typeof REFERRAL_REFUSALS;

export class ReferralRefusal extends Error {
  constructor(readonly code: ReferralRefusalCode) {
    super(code);
  }
  get status(): number {
    return REFERRAL_REFUSALS[this.code];
  }
}

/** The admin API's codes for the same refusals (#863, unchanged). */
const ADMIN_CODE = {
  invites_used: "signup_limit",
  bad_email: "invalid_input",
  self_invite: "invalid_input",
  already_invited: "invalid_input",
  invite_not_found: "not_found",
  not_pending: "invalid_state",
} as const satisfies Record<ReferralRefusalCode, string>;

/**
 * Whose invites these are: the owner's Google sub and address, the name the
 * invite email shows, and the audit actor (a platform principal, or the
 * install gate as `system:referral-gate` with its install id).
 */
export interface ReferralOwner {
  sub: string;
  email: string;
  inviterName: string;
  actor: AuditEntry["actor"];
  installId?: string;
}

/**
 * The public invite landing (#862 slice 2) is served on the signup host; an
 * install builds `linkBase + code` and never guesses the host (cloud #881).
 */
export const inviteLinkBase = (env: Pick<Env, "APP_DOMAIN">): string =>
  `https://signup.${env.APP_DOMAIN}/i/`;

export const REFERRAL_ACTIONS = {
  createInvite: "referral.create_invite",
  sendEmail: "referral.send_email",
  revoke: "referral.revoke",
  claim: "referral.claim",
  qualify: "referral.qualify",
  credit: "referral.credit",
  emailFailed: "referral.email_failed",
} as const;

function generateCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_BYTES));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `OA-${hex.slice(0, 4).toUpperCase()}-${hex.slice(4, 8).toUpperCase()}-${hex.slice(8, 12).toUpperCase()}-${hex.slice(12, 16).toUpperCase()}`;
}

function requireSub(p: Principal): string {
  const sub = p.sub?.trim();
  if (!sub) throw new ApiError("forbidden", "Missing user subject");
  return sub;
}

async function ownerQuota(
  db: D1Database,
  ownerSub: string,
): Promise<{ used: number; left: number }> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM referral_invites WHERE owner_sub = ?1 AND status != 'revoked'",
    )
    .bind(ownerSub)
    .first<{ cnt: number }>();
  const used = row?.cnt ?? 0;
  return { used, left: Math.max(0, MAX_INVITES - used) };
}

const json = (body: unknown, status = 200) => ({
  status,
  body,
  headers: {} as Record<string, string>,
});

// --- Route handlers ---

/** An owner's invites, claims, credits and quota (#863, plus #881's claims[].id and linkBase). */
export async function listReferrals(env: Env, ownerSub: string) {
  const invites = await env.PLATFORM_DB.prepare(
    `SELECT code, invited_email, status, created_at, updated_at
     FROM referral_invites WHERE owner_sub = ?1 ORDER BY created_at DESC`,
  )
    .bind(ownerSub)
    .all();

  const claims = await env.PLATFORM_DB.prepare(
    `SELECT rc.id, rc.code, rc.invitee_email, rc.status, rc.qualifying_event,
            rc.qualified_at, rc.created_at
     FROM referral_claims rc
     WHERE rc.inviter_sub = ?1
     ORDER BY rc.created_at DESC`,
  )
    .bind(ownerSub)
    .all();

  const credits = await env.PLATFORM_DB.prepare(
    `SELECT rc.amount_cents, rc.status, rc.created_at, rc.claim_id
     FROM referral_credits rc
     WHERE rc.owner_sub = ?1
     ORDER BY rc.created_at DESC`,
  )
    .bind(ownerSub)
    .all();

  const quota = await ownerQuota(env.PLATFORM_DB, ownerSub);

  return {
    invites: invites.results,
    claims: claims.results,
    credits: credits.results,
    quota: { max: MAX_INVITES, ...quota },
    linkBase: inviteLinkBase(env),
  };
}

async function listInvites(env: Env, p: Principal) {
  return json(await listReferrals(env, requireSub(p)));
}

/**
 * One new invite for `owner`, optionally emailed to `rawEmail` (null or "":
 * a link-only invite). Throws ReferralRefusal for the fixed refusals.
 */
export async function createReferral(
  env: Env,
  owner: ReferralOwner,
  rawEmail: unknown,
  now: number,
) {
  const ownerSub = owner.sub;
  const quota = await ownerQuota(env.PLATFORM_DB, ownerSub);
  if (quota.left <= 0) throw new ReferralRefusal("invites_used");

  const code = generateCode();
  let email: string | null = null;
  if (rawEmail !== undefined && rawEmail !== null && rawEmail !== "") {
    if (typeof rawEmail !== "string") throw new ReferralRefusal("bad_email");
    email = normEmail(rawEmail);
  }

  if (email) {
    if (!ADDRESS_RE.test(email)) throw new ReferralRefusal("bad_email");
    if (normEmail(owner.email) === email)
      throw new ReferralRefusal("self_invite");
    const existing = await env.PLATFORM_DB.prepare(
      "SELECT 1 FROM referral_invites WHERE owner_sub = ?1 AND invited_email = ?2 AND status != 'revoked'",
    )
      .bind(ownerSub, email)
      .first();
    if (existing) throw new ReferralRefusal("already_invited");
  }

  await env.PLATFORM_DB.prepare(
    `INSERT INTO referral_invites (code, owner_sub, inviter_email, invited_email, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?5)`,
  )
    .bind(code, ownerSub, owner.email, email, now)
    .run();

  const base = { actor: owner.actor, installId: owner.installId };
  await audit(env, {
    ...base,
    action: REFERRAL_ACTIONS.createInvite,
    outcome: "ok",
    detail: { code, email },
  });

  if (email && env.WELCOME_EMAIL && env.WELCOME_FROM) {
    try {
      const msg = inviteEmail({
        from: env.WELCOME_FROM,
        to: email,
        inviterName: owner.inviterName,
        code,
        linkBase: inviteLinkBase(env),
      });
      await env.WELCOME_EMAIL.send(msg);
      await audit(env, {
        ...base,
        action: REFERRAL_ACTIONS.sendEmail,
        outcome: "ok",
        detail: { code, to: email },
      });
    } catch {
      await audit(env, {
        ...base,
        action: REFERRAL_ACTIONS.emailFailed,
        outcome: "error",
        detail: { code, to: email },
      });
    }
  }

  return {
    code,
    email,
    quota: { max: MAX_INVITES, used: quota.used + 1, left: quota.left - 1 },
  };
}

/** The platform principal as a referral owner (the #863 admin API). */
const principalOwner = (p: Principal): ReferralOwner => ({
  sub: requireSub(p),
  email: p.email ?? "",
  inviterName: p.label,
  actor: p,
});

async function createInvite(
  env: Env,
  p: Principal,
  body: Record<string, unknown>,
  now: number,
) {
  return json(
    await createReferral(env, principalOwner(p), body.email, now),
    201,
  );
}

/**
 * Revoke one of `owner`'s pending invites. Another owner's code answers
 * invite_not_found, the same as an unknown one.
 */
export async function revokeReferral(
  env: Env,
  owner: Pick<ReferralOwner, "sub" | "actor" | "installId">,
  code: string,
  now: number,
) {
  const ownerSub = owner.sub;
  const invite = await env.PLATFORM_DB.prepare(
    "SELECT status, owner_sub FROM referral_invites WHERE code = ?1",
  )
    .bind(code)
    .first<{ status: string; owner_sub: string }>();

  if (!invite || invite.owner_sub !== ownerSub)
    throw new ReferralRefusal("invite_not_found");
  if (invite.status !== "pending") throw new ReferralRefusal("not_pending");

  const res = await env.PLATFORM_DB.prepare(
    "UPDATE referral_invites SET status = 'revoked', updated_at = ?2 WHERE code = ?1 AND owner_sub = ?3 AND status = 'pending'",
  )
    .bind(code, now, ownerSub)
    .run();
  if (!res.meta?.changes) throw new ReferralRefusal("not_pending");

  await audit(env, {
    action: REFERRAL_ACTIONS.revoke,
    actor: owner.actor,
    installId: owner.installId,
    outcome: "ok",
    detail: { code },
  });

  const quota = await ownerQuota(env.PLATFORM_DB, ownerSub);
  return { ok: true as const, quota: { max: MAX_INVITES, ...quota } };
}

async function revokeInvite(
  env: Env,
  p: Principal,
  body: Record<string, unknown>,
  now: number,
) {
  const ownerSub = requireSub(p);
  const code = typeof body.code === "string" ? body.code : "";
  if (!code) throw new ApiError("invalid_input", "Missing code");
  return json(
    await revokeReferral(env, { sub: ownerSub, actor: p }, code, now),
  );
}

export interface ClaimInput {
  code: string;
  inviteeSub: string;
  inviteeEmail: string;
}

/**
 * Read-only preflight check used by selfServePolicy before Turnstile/slug
 * validation so a failed form submission never prematurely burns an invite code.
 */
export async function checkInviteClaimable(
  db: D1Database,
  input: ClaimInput,
): Promise<
  | { ok: true; inviterSub: string; inviterEmail: string }
  | { ok: false; error: string }
> {
  const invite = await db
    .prepare(
      "SELECT owner_sub, inviter_email, status FROM referral_invites WHERE code = ?1",
    )
    .bind(input.code)
    .first<{ owner_sub: string; inviter_email: string; status: string }>();

  if (invite?.status !== "pending") return { ok: false, error: "invalid_code" };
  if (invite.owner_sub === input.inviteeSub)
    return { ok: false, error: "self_referral" };

  const normalizedEmail = normEmail(input.inviteeEmail);
  const ownerNormalized = normEmail(invite.inviter_email);
  const inviteeDomain = normalizedEmail.split("@")[1];
  const ownerDomain = ownerNormalized.split("@")[1];
  if (inviteeDomain && ownerDomain && inviteeDomain === ownerDomain) {
    const existingSameDomain = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM referral_claims WHERE inviter_sub = ?1 AND LOWER(SUBSTR(invitee_email, INSTR(invitee_email, '@') + 1)) = ?2",
      )
      .bind(invite.owner_sub, inviteeDomain)
      .first<{ cnt: number }>();
    if ((existingSameDomain?.cnt ?? 0) >= 3)
      return { ok: false, error: "domain_abuse" };
  }

  const existingClaim = await db
    .prepare("SELECT 1 FROM referral_claims WHERE invitee_sub = ?1")
    .bind(input.inviteeSub)
    .first();
  if (existingClaim) return { ok: false, error: "already_claimed" };

  return {
    ok: true,
    inviterSub: invite.owner_sub,
    inviterEmail: invite.inviter_email,
  };
}

/** Roll back a freshly claimed invite if the subsequent install batch conflicts. */
export async function releaseInviteClaim(
  db: D1Database,
  code: string,
  inviteeSub: string,
  now: number,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        "DELETE FROM referral_claims WHERE code = ?1 AND invitee_sub = ?2 AND status = 'joined'",
      )
      .bind(code, inviteeSub),
    db
      .prepare(
        `UPDATE referral_invites SET status = 'pending', updated_at = ?2
         WHERE code = ?1 AND status = 'claimed'
           AND NOT EXISTS (SELECT 1 FROM referral_claims WHERE code = ?1)`,
      )
      .bind(code, now),
  ]);
}

export async function claimInvite(
  db: D1Database,
  input: ClaimInput,
  now: number,
): Promise<
  | { ok: true; inviterSub: string; inviterEmail: string; claimId: number }
  | { ok: false; error: string }
> {
  const check = await checkInviteClaimable(db, input);
  if (!check.ok) return check;
  const normalizedEmail = normEmail(input.inviteeEmail);
  const invite = {
    owner_sub: check.inviterSub,
    inviter_email: check.inviterEmail,
  };

  let batch: D1Result[];
  try {
    batch = await db.batch([
      db
        .prepare(
          "UPDATE referral_invites SET status = 'claimed', updated_at = ?2 WHERE code = ?1 AND status = 'pending'",
        )
        .bind(input.code, now),
      db
        .prepare(
          `INSERT INTO referral_claims (code, invitee_sub, invitee_email, inviter_sub, inviter_email, status, created_at, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, 'joined', ?6, ?6
           WHERE EXISTS (SELECT 1 FROM referral_invites WHERE code = ?1 AND status = 'claimed')`,
        )
        .bind(
          input.code,
          input.inviteeSub,
          normalizedEmail,
          invite.owner_sub,
          invite.inviter_email,
          now,
        ),
    ]);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("UNIQUE") || msg.includes("constraint")) {
      if (msg.includes("invitee_sub"))
        return { ok: false, error: "already_claimed" };
      return { ok: false, error: "race_condition" };
    }
    throw e;
  }

  const updateResult = batch[0] as D1Result;
  const insertResult = batch[1] as D1Result;
  if (
    !updateResult.meta?.changes ||
    updateResult.meta.changes === 0 ||
    !insertResult.meta?.changes ||
    insertResult.meta.changes === 0
  )
    return { ok: false, error: "race_condition" };

  const claimRow = await db
    .prepare(
      "SELECT id FROM referral_claims WHERE code = ?1 AND invitee_sub = ?2",
    )
    .bind(input.code, input.inviteeSub)
    .first<{ id: number }>();

  return {
    ok: true,
    inviterSub: invite.owner_sub,
    inviterEmail: invite.inviter_email,
    claimId: claimRow?.id ?? 0,
  };
}

export async function qualifyClaim(
  db: D1Database,
  inviteeSub: string,
  event: string,
  now: number,
): Promise<
  | {
      ok: true;
      claimId: number;
      inviterSub: string;
      inviterEmail: string;
      inviteeEmail: string;
    }
  | { ok: false; error: string }
> {
  const claim = await db
    .prepare(
      "SELECT id, inviter_sub, inviter_email, invitee_email, status FROM referral_claims WHERE invitee_sub = ?1",
    )
    .bind(inviteeSub)
    .first<{
      id: number;
      inviter_sub: string;
      inviter_email: string;
      invitee_email: string;
      status: string;
    }>();

  if (!claim) return { ok: false, error: "no_claim" };
  if (claim.status === "qualified")
    return { ok: false, error: "already_qualified" };

  const res = await db
    .prepare(
      "UPDATE referral_claims SET status = 'qualified', qualifying_event = ?2, qualified_at = ?3, updated_at = ?3 WHERE id = ?1 AND status = 'joined'",
    )
    .bind(claim.id, event, now)
    .run();
  if (!res.meta?.changes) return { ok: false, error: "already_qualified" };

  return {
    ok: true,
    claimId: claim.id,
    inviterSub: claim.inviter_sub,
    inviterEmail: claim.inviter_email,
    inviteeEmail: claim.invitee_email,
  };
}

export async function issueCredit(
  db: D1Database,
  ownerSub: string,
  claimId: number,
  tier: "solo" | "team",
  now: number,
  stripeCreditId?: string,
): Promise<{ ok: true; creditId: number } | { ok: false; error: string }> {
  const amount = tier === "team" ? TEAM_CREDIT_CENTS : SOLO_MONTH_CENTS;
  const status = stripeCreditId ? "applied" : "banked";

  const existing = await db
    .prepare("SELECT 1 FROM referral_credits WHERE claim_id = ?1")
    .bind(claimId)
    .first();
  if (existing) return { ok: false, error: "already_credited" };

  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO referral_credits (owner_sub, claim_id, amount_cents, stripe_credit_id, status, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
    .bind(ownerSub, claimId, amount, stripeCreditId ?? null, status, now)
    .run();
  if (!res.meta?.changes) return { ok: false, error: "already_credited" };

  const row = await db
    .prepare("SELECT id FROM referral_credits WHERE claim_id = ?1")
    .bind(claimId)
    .first<{ id: number }>();

  return { ok: true, creditId: row?.id ?? 0 };
}

/** What counts as a real first step (spec dzLo9ruvL6ej7wLP, decided 2026-12-05). */
export const QUALIFY_EVENTS = [
  "published_artifact",
  "connected_agent",
] as const;
export type QualifyEvent = (typeof QUALIFY_EVENTS)[number];
export type QualifyResult = "qualified" | "already_qualified" | "not_referred";

/**
 * The invitee (`inviteeSub`) took a real first step (cloud #883): qualify
 * their claim and issue the inviter one credit at the inviter's plan. Every
 * outcome is final and idempotent: a second call, or one after a crash
 * between qualify and credit, re-ensures the one credit (UNIQUE claim_id).
 */
export async function qualifyReferral(
  env: Env,
  inviteeSub: string,
  event: QualifyEvent,
  now: number,
  by: { actor: AuditEntry["actor"]; installId?: string },
): Promise<{ result: QualifyResult }> {
  const db = env.PLATFORM_DB;
  const q = await qualifyClaim(db, inviteeSub, event, now);
  if (!q.ok && q.error === "no_claim") return { result: "not_referred" };
  const claim = q.ok
    ? {
        id: q.claimId,
        inviter_sub: q.inviterSub,
        inviter_email: q.inviterEmail,
        invitee_email: q.inviteeEmail,
      }
    : await db
        .prepare(
          "SELECT id, inviter_sub, inviter_email, invitee_email FROM referral_claims WHERE invitee_sub = ?1 AND status = 'qualified'",
        )
        .bind(inviteeSub)
        .first<{
          id: number;
          inviter_sub: string;
          inviter_email: string;
          invitee_email: string;
        }>();
  const result: QualifyResult = q.ok ? "qualified" : "already_qualified";
  if (!claim) return { result };
  if (q.ok)
    await audit(env, {
      ...by,
      action: REFERRAL_ACTIONS.qualify,
      outcome: "ok",
      detail: { claimId: claim.id, event },
    });

  const team = await db
    .prepare(
      `SELECT 1 AS x FROM install_lifecycle l
LEFT JOIN signups s ON s.install_id = l.install_id
WHERE COALESCE(l.owner_sub, s.owner_sub) = ?1 AND l.tier IN ('team', 'business')
  AND l.deleted_at IS NULL LIMIT 1`,
    )
    .bind(claim.inviter_sub)
    .first();
  const tier = team ? "team" : "solo";
  const credit = await issueCredit(db, claim.inviter_sub, claim.id, tier, now);
  if (!credit.ok) return { result };
  await audit(env, {
    ...by,
    action: REFERRAL_ACTIONS.credit,
    outcome: "ok",
    detail: { claimId: claim.id, creditId: credit.creditId, tier },
  });

  if (claim.inviter_email && env.WELCOME_EMAIL && env.WELCOME_FROM) {
    try {
      const banked = await db
        .prepare(
          "SELECT COUNT(*) AS n FROM referral_credits WHERE owner_sub = ?1 AND status = 'banked'",
        )
        .bind(claim.inviter_sub)
        .first<{ n: number }>();
      const quota = await ownerQuota(db, claim.inviter_sub);
      await env.WELCOME_EMAIL.send(
        creditEarnedEmail({
          from: env.WELCOME_FROM,
          to: claim.inviter_email,
          inviteeName: claim.invitee_email.split("@")[0] || "Someone",
          monthsBanked: banked?.n ?? 0,
          invitesLeft: quota.left,
        }),
      );
    } catch {
      await audit(env, {
        ...by,
        action: REFERRAL_ACTIONS.emailFailed,
        outcome: "error",
        detail: { claimId: claim.id },
      });
    }
  }
  return { result };
}

export async function validateInviteCode(
  db: D1Database,
  code: string,
): Promise<
  | { ok: true; inviterName: string; inviterSub: string }
  | { ok: false; error: string }
> {
  const invite = await db
    .prepare(
      "SELECT owner_sub, inviter_email, status FROM referral_invites WHERE code = ?1",
    )
    .bind(code)
    .first<{ owner_sub: string; inviter_email: string; status: string }>();

  if (!invite) return { ok: false, error: "invalid_code" };
  if (invite.status !== "pending") return { ok: false, error: "code_used" };

  const name = invite.inviter_email.split("@")[0] || "Someone";
  return { ok: true, inviterName: name, inviterSub: invite.owner_sub };
}

// --- Email templates ---

interface InviteEmailInput {
  from: string;
  to: string;
  inviterName: string;
  code: string;
  linkBase: string;
}

function inviteEmail(input: InviteEmailInput) {
  const link = `${input.linkBase}${input.code}`;
  const subject = `${input.inviterName} invited you to Open Artifacts (2 months free)`;
  const text = `${input.inviterName} invited you to Open Artifacts\n\nSkip the beta waitlist and claim your own Open Artifacts workspace with 2 free months to start.\n\n${link}\n\nInvite code: ${input.code} (valid until claimed or revoked).`;
  const html = `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px">
<h2 style="margin:0 0 12px">${escHtml(input.inviterName)} invited you to Open Artifacts</h2>
<p>Skip the beta waitlist and claim your own Open Artifacts workspace with <strong>2 free months</strong> to start. Publish docs, dashboards, slides, and designs straight from your coding agents.</p>
<p><a href="${escHtml(link)}" style="display:inline-block;padding:10px 20px;background:#1e56d9;color:#fff;text-decoration:none;border-radius:6px;font-weight:600">Claim your workspace</a></p>
<p style="font-size:13px;color:#666">Invite link: <code>${escHtml(link)}</code> (valid until claimed or revoked by ${escHtml(input.inviterName)}).</p>
</div>`;

  return {
    from: { email: input.from, name: SENDER_NAME },
    replyTo: REPLY_TO,
    to: input.to,
    subject,
    text,
    html,
  };
}

interface CreditEmailInput {
  from: string;
  to: string;
  inviteeName: string;
  monthsBanked: number;
  invitesLeft: number;
}

export function creditEarnedEmail(input: CreditEmailInput) {
  const subject = `${input.inviteeName} joined Open Artifacts. You earned a free month.`;
  const text = `You earned a free month\n\n${input.inviteeName} joined Open Artifacts with your invite and published their first artifact. We banked +1 free month on your account (worth 1 Solo month or $10 off a Team bill).\n\nYour balance: ${input.monthsBanked} free months banked · ${input.invitesLeft} of ${MAX_INVITES} invites left`;
  const html = `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px">
<h2 style="margin:0 0 12px">You earned a free month</h2>
<p><strong>${escHtml(input.inviteeName)}</strong> joined Open Artifacts with your invite and published their first artifact. We banked <strong>+1 free month</strong> on your account (worth 1 Solo month or $10 off a Team bill).</p>
<div style="padding:12px;border-radius:8px;background:#f4f5f7;border:1px solid #e5e7eb;font-size:13px"><strong>Your balance:</strong> ${input.monthsBanked} free months banked · ${input.invitesLeft} of ${MAX_INVITES} invites left</div>
</div>`;

  return {
    from: { email: input.from, name: SENDER_NAME },
    replyTo: REPLY_TO,
    to: input.to,
    subject,
    text,
    html,
  };
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// --- HTTP handler ---

export async function referralApi(
  env: Env,
  p: Principal,
  req: { method: string; sub: string; body: () => Promise<unknown> },
  now = Date.now(),
): Promise<{ status: number; body: unknown }> {
  if (env.REFERRAL_INVITES !== "1")
    return { status: 404, body: { error: "not_found" } };
  if (p.kind !== "admin" && p.kind !== "user")
    return { status: 403, body: { error: "forbidden" } };

  try {
    const sub = req.sub;

    if (req.method === "GET" && (sub === "" || sub === "/")) {
      return await listInvites(env, p);
    }

    if (req.method === "POST" && sub === "/create") {
      const body = ((await req.body()) ?? {}) as Record<string, unknown>;
      return await createInvite(env, p, body, now);
    }

    if (req.method === "POST" && sub === "/revoke") {
      const body = ((await req.body()) ?? {}) as Record<string, unknown>;
      return await revokeInvite(env, p, body, now);
    }

    if (req.method === "GET" && sub?.startsWith("/validate/")) {
      const code = sub.slice("/validate/".length);
      const result = await validateInviteCode(env.PLATFORM_DB, code);
      if (!result.ok) return { status: 404, body: { error: result.error } };
      return { status: 200, body: { inviterName: result.inviterName } };
    }

    return { status: 404, body: { error: "not_found" } };
  } catch (e: unknown) {
    if (e instanceof ReferralRefusal) {
      const code = ADMIN_CODE[e.code];
      return {
        status: API_ERROR_STATUS[code] ?? 400,
        body: { error: code, message: e.code },
      };
    }
    if (e instanceof ApiError) {
      const status = API_ERROR_STATUS[e.code] ?? 400;
      return { status, body: { error: e.code, message: e.message } };
    }
    throw e;
  }
}
