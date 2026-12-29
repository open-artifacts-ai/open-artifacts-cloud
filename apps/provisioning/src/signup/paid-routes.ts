import { signupSlugError } from "@oa/provisioning-contract";
import { checkCsrf, checkOrigin } from "../auth/csrf.js";
import { signupPrincipal } from "../auth/signup-session.js";
import { readJsonBody } from "../body.js";
import type {
  BillingCreatePaidSignupCheckoutResult,
  BillingPaidSignupStatusResult,
  Env,
} from "../env.js";
import { ApiError, errorResponse } from "../errors.js";
import {
  isFixtureSlugRefused,
  isTestUser,
  paidMultiWorkspaceEnabled,
} from "../facts.js";
import { limitRoute } from "../limits.js";
import { isRefusal } from "../principal.js";
import { refuse } from "../refuse.js";
import {
  configuredCanaryId,
  isCanarySharedOrMigrating,
} from "../routes/canary-guard.js";
import { chargeSelfServeCreate } from "../services/counters.js";
import { admission } from "./gate.js";
import {
  fulfillPaidSignupIntent,
  type PaidIntentView,
  readProvisioningStatusView,
} from "./paid-fulfill.js";
import {
  attachCheckoutRef,
  findResumablePaidIntent,
  getPaidIntentForOwner,
  MAX_TEAM_SEATS,
  type PaidSignupBillingInterval,
  type PaidSignupIntent,
  type PaidSignupTier,
  releasePaidSlugHold,
  reservePaidSlugHold,
} from "./paid-intents.js";
import { checkTurnstile } from "./turnstile.js";

// Paid multi-workspace signup checkout & status/reconciliation routes on
// signup.<app> (open-artifacts-cloud#1175 Slice 3).

export const PAID_CHECKOUT_PATH = "/api/v1/signup/paid-checkout";
export const PAID_INTENT_PATH_RE =
  /^\/api\/v1\/signup\/paid-intent\/([a-zA-Z0-9_-]{8,80})$/;

const GMAIL_DOMAINS = ["gmail.com", "googlemail.com"];
const isGmailAddress = (email: string): boolean =>
  GMAIL_DOMAINS.includes(email.slice(email.lastIndexOf("@") + 1).toLowerCase());

const ALLOWED_CHECKOUT_KEYS = new Set([
  "slug",
  "tier",
  "interval",
  "seatCount",
  "turnstile",
]);

const jsonNoStore = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

/** Generates a random paid signup intent id: `"pi_" + 24 lowercase hex chars`. */
export function newPaidIntentId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `pi_${hex}`;
}

interface ParsedCheckoutBody {
  slug: string;
  tier: PaidSignupTier;
  interval: PaidSignupBillingInterval;
  seatCount: number;
  turnstile: string;
}

function parseCheckoutBody(raw: unknown): ParsedCheckoutBody {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError("invalid_input", "body must be an object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_CHECKOUT_KEYS.has(key)) {
      throw new ApiError("invalid_input", `unknown field: ${key}`);
    }
  }
  if (obj.turnstile === undefined) {
    throw new ApiError("turnstile_failed");
  }
  if (typeof obj.turnstile !== "string") {
    throw new ApiError("invalid_input", "turnstile must be a string");
  }
  if (typeof obj.slug !== "string") {
    throw new ApiError("invalid_input", "slug must be a string");
  }
  const slug = obj.slug.trim().toLowerCase();
  if (!slug) {
    throw new ApiError("invalid_input", "slug is required");
  }
  const tier = obj.tier;
  if (tier !== "solo" && tier !== "team") {
    throw new ApiError("invalid_input", "tier must be solo or team");
  }
  const interval = obj.interval;
  if (interval !== "month" && interval !== "year") {
    throw new ApiError("invalid_input", "interval must be month or year");
  }
  const seatCount = obj.seatCount;
  if (typeof seatCount !== "number" || !Number.isInteger(seatCount)) {
    throw new ApiError("invalid_input", "seatCount must be an integer");
  }
  if (tier === "solo" && seatCount !== 1) {
    throw new ApiError("invalid_input", "solo seatCount must be 1");
  }
  if (tier === "team" && (seatCount < 1 || seatCount > MAX_TEAM_SEATS)) {
    throw new ApiError(
      "invalid_input",
      `team seatCount must be between 1 and ${MAX_TEAM_SEATS}`,
    );
  }
  return {
    slug,
    tier,
    interval,
    seatCount,
    turnstile: obj.turnstile,
  };
}

/**
 * Releases an unattached `pending_checkout` hold ONLY if Billing explicitly
 * confirms `{ ok: false, error: "not_found" }`. Any other response or error
 * keeps `'pending_checkout'` intact (expiring after 35m if unlinked) so we
 * never double-book a slug when Billing may have already opened Checkout.
 */
async function maybeReleaseUncreatedHold(
  env: Env,
  intentId: string,
  ownerSub: string,
  now: number,
): Promise<void> {
  if (!env.BILLING || typeof env.BILLING.getPaidSignupStatus !== "function") {
    return;
  }
  try {
    const st = await env.BILLING.getPaidSignupStatus(intentId);
    if (st?.ok === false && st.error === "not_found") {
      await releasePaidSlugHold(env, intentId, ownerSub, "failed", now);
    }
  } catch {
    // Fail closed: preserve pending_checkout hold.
  }
}

/**
 * `POST /api/v1/signup/paid-checkout` on `signup.<app>`.
 * Fail-closed behind `SIGNUP_WORKSPACE_CHOOSER === "1"` AND
 * `paidMultiWorkspaceEnabled(env)`. Reserves a 35m slug hold and opens a
 * dedicated Stripe Checkout Session via `env.BILLING.createPaidSignupCheckout`.
 */
export async function paidCheckoutRoute(
  req: Request,
  env: Env,
  ip: string,
  hostname: string,
  now: number = Date.now(),
): Promise<Response> {
  if (
    env.SIGNUP_WORKSPACE_CHOOSER !== "1" ||
    !(await paidMultiWorkspaceEnabled(env))
  ) {
    return errorResponse("not_found");
  }

  const originErr = checkOrigin(req, env, "signup");
  if (originErr) return refuse(env, "csrf", originErr.code, req);

  const p = await signupPrincipal(req, env, now);
  if (isRefusal(p)) return refuse(env, "auth", p.code, req);

  const csrfErr = checkCsrf(req, env, p);
  if (csrfErr) return refuse(env, "csrf", csrfErr.code, req);

  // Preserve P29 redline contract: staging OIDC test users cannot enter paid checkout.
  if (isTestUser(p, env)) {
    throw new ApiError("forbidden");
  }

  const admitted = await admission(env, p);
  if (admitted === "closed") {
    throw new ApiError("signups_closed");
  }
  if (admitted === "not_invited") {
    // Referrals are exclusively claimed and consumed once on a user's first
    // free workspace in create.ts; paid checkout requires ordinary admission.
    throw new ApiError(
      "forbidden",
      "Open Artifacts is in private beta. Join the waitlist.",
      { reason: "not_invited" },
    );
  }

  const rl = await limitRoute(env, "write", p, "signup_paid_checkout");
  if (rl) return refuse(env, "auth", rl.code, req);

  const body = parseCheckoutBody(await readJsonBody(req));

  await checkTurnstile(env, {
    token: body.turnstile,
    remoteIp: ip,
    action: "signup",
    hostname,
    testUser: false,
  });

  if (!(await chargeSelfServeCreate(env, ip))) {
    throw new ApiError("rate_limited");
  }

  if (!p.email || !p.sub) {
    throw new ApiError("forbidden");
  }
  if (p.emailVerified === false) {
    throw new ApiError(
      "forbidden",
      "Verify your email address before creating a workspace.",
    );
  }
  const verifiedNonGoogle =
    p.authProvider !== undefined &&
    p.authProvider !== "google" &&
    p.emailVerified === true;
  if (!verifiedNonGoogle && !p.hd && !isGmailAddress(p.email)) {
    throw new ApiError(
      "forbidden",
      "Sign up with a Gmail address or a Google Workspace account.",
    );
  }

  const slugErr = signupSlugError(body.slug);
  if (slugErr) throw new ApiError(slugErr);
  if (isFixtureSlugRefused(p, env, body.slug)) {
    throw new ApiError("slug_reserved");
  }

  // Enforce #1118 topology & SHARED_ONLY / canary admission checks before
  // reserving a slug hold or opening a Stripe Checkout session (matching create.ts).
  const shared =
    (env.OA_ENV === "staging" || env.OA_ENV === "prod") &&
    env.SHARED_NEW_SIGNUPS === "1";
  if (!shared && env.SHARED_ONLY === "1") {
    throw new ApiError("invalid_state", "Dedicated hosting is disabled");
  }
  const canaryId = configuredCanaryId(env);
  if (
    !shared &&
    canaryId !== null &&
    (await isCanarySharedOrMigrating(env, canaryId))
  ) {
    // Never leak internal canary/env details to external self-serve users.
    throw new ApiError("unavailable");
  }

  if (
    !env.BILLING ||
    typeof env.BILLING.createPaidSignupCheckout !== "function"
  ) {
    throw new ApiError("unavailable");
  }

  let intentId = newPaidIntentId();
  let resumedIntent: PaidSignupIntent | null = null;
  const reserved = await reservePaidSlugHold(
    env,
    {
      intentId,
      ownerSub: p.sub,
      checkoutEmail: p.email,
      ownerHd: p.hd ?? null,
      slug: body.slug,
      tier: body.tier,
      billingInterval: body.interval,
      seatCount: body.seatCount,
    },
    now,
  );
  if (!reserved.ok) {
    if (reserved.reason === "slug_cooling") {
      throw new ApiError("slug_taken", "slug_cooling");
    }
    if (reserved.reason === "slug_taken") {
      // Self-healing owner retry: if the same owner already holds an active
      // pending_checkout or checkout_open intent for the exact same parameters
      // (e.g. after a lost createPaidSignupCheckout RPC reply), resume that
      // exact intentId via Billing's idempotent checkout RPC.
      const existing = await findResumablePaidIntent(
        env,
        {
          ownerSub: p.sub,
          checkoutEmail: p.email,
          slug: body.slug,
          tier: body.tier,
          billingInterval: body.interval,
          seatCount: body.seatCount,
        },
        now,
      );
      if (!existing) {
        throw new ApiError("slug_taken");
      }
      intentId = existing.intentId;
      resumedIntent = existing;
    } else {
      throw new ApiError("invalid_input");
    }
  }

  const successUrl = `https://signup.${env.APP_DOMAIN}/?paid_intent=${intentId}`;
  const cancelUrl = `https://signup.${env.APP_DOMAIN}/?paid_intent=${intentId}&cancelled=1`;

  let checkoutRes: BillingCreatePaidSignupCheckoutResult;
  try {
    checkoutRes = await env.BILLING.createPaidSignupCheckout({
      intentId,
      ownerSub: p.sub,
      ownerEmail: p.email,
      slug: body.slug,
      tier: body.tier,
      interval: body.interval,
      seatCount: body.seatCount,
      successUrl,
      cancelUrl,
    });
  } catch {
    await maybeReleaseUncreatedHold(env, intentId, p.sub, Date.now());
    throw new ApiError("unavailable");
  }

  if (checkoutRes && checkoutRes.ok === true) {
    const returnedRef = checkoutRes.billingRef.trim();
    if (resumedIntent?.billingRef !== null && resumedIntent !== null) {
      if (resumedIntent.billingRef !== returnedRef) {
        console.error("paid_signup_resume_ref_mismatch");
        throw new ApiError("unavailable");
      }
    } else {
      const attached = await attachCheckoutRef(
        env,
        intentId,
        p.sub,
        returnedRef,
        checkoutRes.expiresAt,
        Date.now(),
      );
      if (!attached.ok) {
        const latest = await getPaidIntentForOwner(env, intentId, p.sub);
        if (
          latest?.status !== "checkout_open" ||
          latest.billingRef !== returnedRef
        ) {
          console.error("paid_signup_attach_ref_failed", {
            reason: attached.reason,
          });
          throw new ApiError("unavailable");
        }
      }
    }
    return jsonNoStore(
      {
        intentId,
        checkoutUrl: checkoutRes.checkoutUrl,
        expiresAt: checkoutRes.expiresAt,
        slug: body.slug,
        tier: body.tier,
        interval: body.interval,
        seatCount: body.seatCount,
      },
      201,
    );
  }

  if (checkoutRes?.ok === false && checkoutRes.error === "bad_request") {
    if (!resumedIntent || resumedIntent.status === "pending_checkout") {
      await releasePaidSlugHold(env, intentId, p.sub, "failed", Date.now());
    }
    throw new ApiError("invalid_input");
  }

  if (checkoutRes?.ok === false && checkoutRes.error === "expired") {
    await releasePaidSlugHold(env, intentId, p.sub, "expired", Date.now());
    throw new ApiError("unavailable");
  }

  await maybeReleaseUncreatedHold(env, intentId, p.sub, Date.now());
  throw new ApiError("unavailable");
}

const isTerminalUnpaidStatus = (
  status: unknown,
): status is "expired" | "cancelled" | "failed" =>
  status === "expired" || status === "cancelled" || status === "failed";

/**
 * `GET /api/v1/signup/paid-intent/:intentId` on `signup.<app>`.
 * Scoped strictly to the authenticated owner (`404` for missing or other-user
 * intents). Still reconciles and fulfills an already-created intent even if
 * `paidMultiWorkspaceEnabled` is currently `false` or failing so a customer who
 * already paid is never stranded by a flag toggle/outage.
 */
export async function paidIntentStatusRoute(
  req: Request,
  env: Env,
  intentId: string,
  now: number = Date.now(),
): Promise<Response> {
  const p = await signupPrincipal(req, env, now);
  if (isRefusal(p)) return refuse(env, "auth", p.code, req);

  const rl = await limitRoute(env, "read", p, "signup_paid_intent");
  if (rl) return refuse(env, "auth", rl.code, req);

  if (!p.sub) return errorResponse("not_found");

  const intent = await getPaidIntentForOwner(env, intentId, p.sub);
  if (!intent) return errorResponse("not_found");

  const respond = (view: PaidIntentView) => jsonNoStore(view, 200);

  if (
    intent.status === "pending_checkout" ||
    intent.status === "checkout_open"
  ) {
    if (!env.BILLING || typeof env.BILLING.getPaidSignupStatus !== "function") {
      return errorResponse("unavailable", "billing_unavailable");
    }
    let st: BillingPaidSignupStatusResult;
    try {
      st = await env.BILLING.getPaidSignupStatus(intent.intentId, {
        reconcile: true,
      });
    } catch {
      // Billing temporarily unavailable: fail with 503 without releasing the
      // hold so clients never mistake an unverified outage for an unpaid
      // checkout.
      return errorResponse("unavailable", "billing_unavailable");
    }
    if (st?.ok !== true) {
      return errorResponse("unavailable", "billing_unavailable");
    }
    if (st.terminal === true && isTerminalUnpaidStatus(st.status)) {
      await env.PLATFORM_DB.prepare(
        `UPDATE paid_signup_intents
         SET status = ?1, updated_at = ?2
         WHERE intent_id = ?3
           AND status IN ('pending_checkout', 'checkout_open')`,
      )
        .bind(st.status, now, intent.intentId)
        .run();
      return respond({
        intentId: intent.intentId,
        status: st.status,
        slug: intent.slug,
        tier: intent.tier,
        interval: intent.billingInterval,
        seatCount: intent.seatCount,
      });
    }
    if (st.status === "payment_pending" && st.terminal !== true) {
      return respond({
        intentId: intent.intentId,
        status: "payment_pending",
        slug: intent.slug,
        tier: intent.tier,
        interval: intent.billingInterval,
        seatCount: intent.seatCount,
      });
    }
    if (st.status === "paid" || st.status === "bound") {
      const view = await fulfillPaidSignupIntent(
        env,
        intent,
        st.cardFingerprintHash ?? null,
        now,
      );
      return respond(view);
    }
    return respond({
      intentId: intent.intentId,
      status: intent.status,
      slug: intent.slug,
      tier: intent.tier,
      interval: intent.billingInterval,
      seatCount: intent.seatCount,
      expiresAt: intent.expiresAt,
    });
  }

  if (intent.status === "paid") {
    const view = await fulfillPaidSignupIntent(
      env,
      intent,
      intent.cardFingerprintHash,
      now,
    );
    return respond(view);
  }

  if (intent.status === "provisioning") {
    const view = await readProvisioningStatusView(env, intent, now);
    return respond(view);
  }

  if (intent.status === "ready") {
    return respond({
      intentId: intent.intentId,
      status: "ready",
      slug: intent.slug,
      installId: intent.installId,
      host: `${intent.slug}.${env.APP_DOMAIN}`,
      tier: intent.tier,
      interval: intent.billingInterval,
      seatCount: intent.seatCount,
    });
  }

  return respond({
    intentId: intent.intentId,
    status: intent.status,
    slug: intent.slug,
    tier: intent.tier,
    interval: intent.billingInterval,
    seatCount: intent.seatCount,
  });
}
