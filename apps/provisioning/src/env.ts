import type {
  ProvisionerRpc,
  ProvisioningEnv,
  Tier,
  WorkflowLike,
} from "@oa/provisioning-contract";
import type { JobWaitNamespace } from "./services/job-wait.js";

export interface BillingReferralRpc {
  /** An earned free month as Stripe customer balance (#862). */
  creditReferral(
    install: string,
    cents: number,
    key: string,
  ): Promise<
    | { ok: true; transactionId: string }
    | { ok: false; error: "bad_request" | "not_subscribed" | "unavailable" }
  >;
}

/**
 * Billing's operator entrypoint (BillingOperatorRpc, #66), as this Worker
 * sees it: a structural copy of @oa/billing-core's SetTierResult, which this
 * package does not depend on. Billing never throws for an expected outcome.
 */
export type BillingSetTierResult =
  | {
      ok: true;
      tier: "team" | "business";
      status: "active";
      version: number;
      updatedAt: number;
      previous: {
        tier: string | null;
        status: string | null;
        version: number;
      } | null;
    }
  | {
      ok: false;
      error:
        | "bad_install"
        | "bad_tier"
        | "unknown_install"
        | "subscription_active"
        | "unavailable";
    };
export type BillingTiersOfResult =
  | {
      ok: true;
      tiers: Record<
        string,
        { tier: string | null; status: string | null; noRow?: boolean }
      >;
    }
  | { ok: false; error: "bad_installs" | "unavailable" };

export type BillingPaidSignupTier = "solo" | "team";
export type BillingPaidSignupInterval = "month" | "year";

export interface BillingCreatePaidSignupCheckoutInput {
  intentId: string;
  ownerSub: string;
  ownerEmail: string;
  slug: string;
  tier: BillingPaidSignupTier;
  interval: BillingPaidSignupInterval;
  seatCount: number;
  successUrl: string;
  cancelUrl: string;
}

export type BillingCreatePaidSignupCheckoutError =
  | "bad_request"
  | "conflict"
  | "invalid_state"
  | "expired"
  | "already_paid"
  | "payment_pending"
  | "unavailable";

export type BillingCreatePaidSignupCheckoutResult =
  | { ok: true; billingRef: string; checkoutUrl: string; expiresAt: number }
  | { ok: false; error: BillingCreatePaidSignupCheckoutError };

export type BillingPaidSignupStatus =
  | "pending_checkout"
  | "checkout_open"
  | "payment_pending"
  | "paid"
  | "bound"
  | "expired"
  | "cancelled"
  | "failed";

export type BillingPaidSignupStatusResult =
  | {
      ok: true;
      status: BillingPaidSignupStatus;
      terminal?: boolean;
      tier?: BillingPaidSignupTier;
      interval?: BillingPaidSignupInterval;
      seatCount?: number;
      installId?: string | null;
      cardFingerprintHash?: string | null;
      paidAt?: number | null;
    }
  | { ok: false; error: string };

export interface BillingBindPaidSignupInstallAssignment {
  slug: string;
  ownerSub: string;
  billingRef: string;
}

export type BillingBindPaidSignupInstallError =
  | "bad_request"
  | "not_found"
  | "assignment_mismatch"
  | "not_paid"
  | "already_bound"
  | "subscription_inactive"
  | "install_has_entitlement"
  | "unavailable";

export type BillingBindPaidSignupInstallResult =
  | { ok: true; tier: BillingPaidSignupTier; status: "active" }
  | { ok: false; error: BillingBindPaidSignupInstallError };

export interface BillingOperatorRpc {
  /** Optional: billing may deploy after provisioning (release-before-use). */
  tiersOf?(installs: string[]): Promise<BillingTiersOfResult>;
  /** Optional: create Stripe Checkout for paid multi-workspace signup (#1175). */
  createPaidSignupCheckout?(
    input: BillingCreatePaidSignupCheckoutInput,
  ): Promise<BillingCreatePaidSignupCheckoutResult>;
  /** Optional: paid signup checkout status and Stripe reconciliation (#1175). */
  getPaidSignupStatus?(
    intentId: string,
    opts?: { reconcile?: boolean },
  ): Promise<BillingPaidSignupStatusResult>;
  /** Optional: atomically bind a paid signup subscription to an install (#1175). */
  bindPaidSignupInstall?(
    intentId: string,
    installId: string,
    assignment: BillingBindPaidSignupInstallAssignment,
  ): Promise<BillingBindPaidSignupInstallResult>;
  setTier(
    install: string,
    tier: "team" | "business",
  ): Promise<BillingSetTierResult>;
}

/** The bindings of oa-<p>-provisioning (design v7 2.4, wrangler.jsonc). */
export interface Env {
  PLATFORM_DB: D1Database;
  /** This Worker's version; its tag is the release the platform runs. */
  CF_VERSION_METADATA?: { tag?: string };
  /** Workflows on oa-<p>-provisioner (script_name). */
  PROVISION_INSTALL: WorkflowLike;
  MANAGE_INSTALL: WorkflowLike;
  /**
   * JobWait on oa-<p>-provisioner (cloud #264, services/job-wait.ts): R15's
   * held read waits on it. Unbound, `?wait=` answers at once.
   */
  JOB_WAIT?: JobWaitNamespace;
  /** Entrypoint ProvisionerRpc: exactly three read-only methods (2.6). */
  PROVISIONER: ProvisionerRpc;
  /**
   * Billing's operator entrypoint (#66). Staging only for now (prod has no
   * billing Worker bound anywhere); unbound, set-tier answers `unavailable`.
   */
  BILLING?: BillingOperatorRpc & Partial<BillingReferralRpc>;
  /**
   * The approval email's sender (#2096): the provisioner's WELCOME_EMAIL
   * send_email binding (no fixed destination) and WELCOME_FROM. Unbound or
   * unset, an approval still records and reports the email as failed.
   */
  WELCOME_EMAIL?: SendEmail;
  WELCOME_FROM?: string;
  /**
   * Where a Business contact request is mailed (open-artifacts#2404), through
   * the same WELCOME_EMAIL binding. Unset, the shared reply address.
   */
  BUSINESS_REQUESTS_TO?: string;
  /** Broker redeem only (4.3). */
  AUTH_BROKER: Fetcher;
  /**
   * The install registry (the auth broker's namespace), read-only: the keys
   * a login change's signature is checked against (#2520). Unbound, the
   * route answers 503 unavailable.
   */
  BROKER_REGISTRY?: KVNamespace;
  /** "1" turns the instance's login-domain change route on (#2520); else its plain 404. */
  LOGIN_CHANGE?: string;
  /**
   * While LOGIN_CHANGE is not "1": comma-separated install slugs the route is
   * on for (#2520 rollout, leo first). Every other install gets the plain 404.
   */
  LOGIN_CHANGE_SLUGS?: string;
  /** "1" turns the hosted opt-out list routes on (#2652); else their plain 404. */
  OPTOUT_LIST?: string;
  /** Secret: HMAC key for h2 = HMAC(OPTOUT_STORE_KEY, h1), what the list stores. Unset: 503. */
  OPTOUT_STORE_KEY?: string;
  /** "1" turns the member index (POST /members/sync, MemberLookup) on (#849); else the plain 404 and []. */
  MEMBER_INDEX?: string;
  /** Secret: HMAC key for h2 = HMAC(MEMBER_STORE_KEY, "member-store:" + h1). Provisioning only. Unset: 503. */
  MEMBER_STORE_KEY?: string;
  /** Staging only. Returns h1 values only while sharing.cross_instance is enabled. */
  SHARING_EVIDENCE?: { hashes(addresses: string[]): Promise<string[] | null> };
  /** Read-only Quonfig platform flags RPC on oa-<p>-provisioner (cloud #1175). */
  PLATFORM_FLAGS?: { paidMultiWorkspace(): Promise<boolean> };
  /** Internal platform observability & consent-based support-access RPC on oa-<p>-provisioner (cloud #1132). */
  ADMIN_OBSERVABILITY?: import("@oa/provision/telemetry").AdminObservabilityRpc;
  /** Secret: HMAC key that signs and verifies opt-out tokens. Unset: 503. */
  OPTOUT_TOKEN_KEY?: string;
  /** Checks per install per day that log optout_check_spike (default 800; hard cap 1000). */
  OPTOUT_CHECK_SPIKE?: string;
  /** Adds per install per day that log optout_add_spike (default 150; hard cap 200). */
  OPTOUT_ADD_SPIKE?: string;
  /** Self-serve producer (post-M1). */
  SIGNUPS: Queue;
  /** Staging monitor can only ask the scheduler to recheck a missed pass. */
  STAGING_TTL_WAKE?: Pick<Queue<{ kind: "staging_install_ttl" }>, "send">;
  /** Off until the isolated Worker and its controls have passed staging proof. */
  REDLINE_SHARED_RUNS?: string;
  /** Staging nightly only. Reserve isolated replacements for retained bus and member roles. */
  REDLINE_SHARED_ROLES?: string;
  /** Staging preflight reads the isolated Worker version before certifying a shared role. */
  REDLINE_TASKS?: { version(): Promise<string> };
  /** Staging only. Admit signed t-* creates at the isolated Worker's exact release. */
  REDLINE_SHARED_INTERACTIVE?: string;
  /** Set to "1" when dedicated dispatch is retired. No topology changes. */
  SHARED_ONLY?: string;
  /** The fleet rollout canary install id (matches scheduler FLEET_CANARY) for admission safety (#1118). */
  FLEET_CANARY?: string;
  SHARED_NEW_SIGNUPS?: string;
  SHARED_SIGNUPS?: { start(jobId: string): Promise<void> };
  /** The admin SPA (single-page-application, Worker first). */
  ASSETS: Fetcher;
  /** Rate limits (4.7, 9A.7); unbound fails closed with 503 unavailable. */
  RL_PV_PRE_IP?: RateLimit;
  RL_PV_SIGNIN_IP?: RateLimit;
  RL_PV_WRITE?: RateLimit;
  RL_PV_READ?: RateLimit;
  RL_PV_SLUG_IP?: RateLimit;
  RL_PV_OAUTH_IP?: RateLimit;
  /** Admin R21/R24 escape and per-token write sub-bucket (limits.ts). */
  RL_PV_ADMIN_ESCAPE?: RateLimit;
  RL_PV_TOKEN_WRITE?: RateLimit;
  /** MCP OAuth clients, grants and tokens; the library's store (9A.3.1). */
  OAUTH_KV: KVNamespace;
  /** Secrets (4.6). */
  ADMIN_SESSION_KEY: string;
  ADMIN_BROKER_KEY: string;
  /**
   * Ed25519 pkcs8 for the `i00000signup` broker entry (the sign-up host's
   * ticket and redeem key). Unset: the sign-up host's sign-in answers 503.
   */
  SIGNUP_BROKER_KEY?: string;
  /**
   * The public Turnstile site key the sign-up page renders (a self-serve
   * create needs a token, 4.2). Unset: the page cannot create and says so.
   */
  TURNSTILE_SITEKEY?: string;
  /**
   * PostHog project key for the `signed_up` event (#2479). Optional secret:
   * unset, no event is sent and no call is made.
   */
  POSTHOG_KEY?: string;
  /** PostHog capture host override (var); default https://us.i.posthog.com. */
  POSTHOG_HOST?: string;
  OA_ENV: ProvisioningEnv;
  /** Staging only (honoured by adminSessionTtlMs); prod ignores it. */
  ADMIN_SESSION_TTL_HOURS?: string;
  /** Committed `email:sub` comma list (4.1), read on every request. */
  ADMIN_IDENTITIES: string;
  APP_DOMAIN: string;
  /**
   * `invite` (#2096): the allow list (signup_allowlist) and the staging test
   * users get in; everyone else gets the waitlist.
   */
  SIGNUPS_ENABLED: "false" | "true" | "test-users" | "invite";
  SELF_SERVE_TIER: Tier;
  /**
   * The scheduler's and consumer's daily self-serve cap, so R27 runs the
   * `signup_cap` condition with the same value (9A.5); unset is 0 (off).
   */
  SIGNUP_DAILY_CAP?: string;
  /** Exact redirect URIs besides loopback (9A.3.1), comma list. */
  MCP_REDIRECT_URIS: string;
  /** Staging only (4.4). */
  OIDC_AUDIENCE?: string;
  OIDC_ENVIRONMENT?: string;
  OIDC_JOB_WORKFLOW_REFS?: string;
  OIDC_REPOSITORY?: string;
  OIDC_REPOSITORY_ID?: string;
  /** Staging only (cloud #84): exact slugs eligible for token test hooks, matching provisioner's STAGING_BUS_SLUGS. Absent in prod. */
  STAGING_BUS_SLUGS?: string;
  /** "1" turns the referral invites feature on (#862); else every referral route is the plain 404. */
  REFERRAL_INVITES?: string;
  /** "on" enables hosted custom subdomains (cloud #1090); anything else fails closed. */
  CUSTOM_DOMAINS_DEPLOY?: string;
  /** "1" enables GET /api/v1/signup/workspaces and the multi-workspace chooser (open-artifacts#5958); unset/other fails closed (404). */
  SIGNUP_WORKSPACE_CHOOSER?: string;
  /**
   * Staging only (open-artifacts-cloud#1176): "1" lets non-test signed-in
   * users create multiple workspaces on staging without hitting signup_limit.
   * Ignored whenever OA_ENV !== "staging" and refused on prod deploys.
   */
  STAGING_MULTI_WORKSPACE?: string;
  /**
   * Comma-separated signup providers to enable from `google,microsoft,github,apple`
   * (open-artifacts#5958). Unset defaults to Google only. Extra providers only
   * activate when both listed here and configured with client credentials below.
   */
  SIGNUP_PROVIDERS?: string;
  SIGNUP_MICROSOFT_CLIENT_ID?: string;
  SIGNUP_MICROSOFT_CLIENT_SECRET?: string;
  SIGNUP_GITHUB_CLIENT_ID?: string;
  SIGNUP_GITHUB_CLIENT_SECRET?: string;
  SIGNUP_APPLE_CLIENT_ID?: string;
  SIGNUP_APPLE_CLIENT_SECRET?: string;
}
