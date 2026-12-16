// What billing's provisioner RPC (BillingProvisionerRpc.soloStart, #1568)
// answers: a plain, serialisable union. It never throws for an expected
// outcome; anything unexpected is { ok: false, error: "unavailable",
// retryable: true }.

/** The tier answer, as billing reports an install's plan (no Stripe ids). */
export interface SoloStartView {
  tier: "free" | "solo" | "trial" | "team" | "business";
  status: "active" | "past_due" | "lapsed" | "suspended";
  /** The 30-day Business trial's end (ms), or null. */
  trialEndsAt: number | null;
  graceUntil: number | null;
  /** The Solo subscription's 30-day trial end (ms) while it is ahead, else null. */
  soloTrialEndsAt: number | null;
  version: number;
  asOf: number;
}

/**
 * #845: the install as the provisioner verified it, read from the platform
 * D1 (strongly consistent) right after create: the install is active and
 * `origin` is exactly https://<its app host>, the registry entry's origin.
 * It comes only over the BillingProvisionerRpc service binding, from the
 * Worker that writes BROKER_REGISTRY, so billing takes it in place of a
 * registry read that eventual consistency (and lookupInstall's 60 s negative
 * cache) can hide for minutes after a create.
 */
export interface SoloStartInstall {
  installId: string;
  origin: string;
  /** Optional signup owner email to populate the Stripe Customer on creation. */
  email?: string;
}

/**
 * Fixed error codes, each with its retry class:
 *  - bad_install (permanent): not an install id billing accepts.
 *  - unknown_install (retryable): not in billing's registry yet; the
 *    provisioner's KV write takes time to become visible. Keep retrying for at
 *    least 2 minutes after the registry write: KV propagation, plus
 *    lookupInstall's 60 s negative cache in each billing isolate. A call that
 *    carries a valid SoloStartInstall never reads the registry, so never
 *    gets it (#845).
 *  - plan_conflict (permanent): the row is on team, business or trial.
 *  - not_active (permanent until its status changes): lapsed, past_due or
 *    suspended.
 *  - config (not retryable): billing's Stripe key or Solo price is missing or
 *    malformed (a live key is refused); an operator fixes it first.
 *  - stripe_refused (not retryable): Stripe refused the request itself with a
 *    4xx other than 409, 408, 424 and 429: a revoked key (401), a restricted key missing
 *    a permission (403), a bad price or request (400), a missing customer
 *    (404), an idempotency mismatch. An operator fixes it first.
 *  - upstream, bad_upstream (retryable): Stripe failed (a 5xx, a 408, 424 or 429, or a
 *    network error) or answered something unusable.
 *  - retry (retryable): the same Stripe request is still in progress.
 *  - unavailable (retryable): any unexpected error (a D1 error, say).
 *
 * `upstream` can persist for up to 24 hours: Stripe replays a stored 5xx for
 * the fixed solo-trial-<install> idempotency key. A caller whose retry budget
 * runs out fails the create and may call again later; that is safe. The key
 * makes a repeat the same subscription for 24 hours; after that, the stored
 * subscription id or the webhook is what prevents a second one (see
 * https://github.com/open-artifacts-ai/open-artifacts/issues/1835).
 */
export type SoloStartError =
  | "bad_install"
  | "unknown_install"
  | "plan_conflict"
  | "not_active"
  | "config"
  | "stripe_refused"
  | "upstream"
  | "bad_upstream"
  | "retry"
  | "unavailable";

export type SoloStartResult =
  | ({ ok: true } & SoloStartView)
  | { ok: false; error: SoloStartError; retryable: boolean };

/** Which codes may be retried (the table above). */
export const SOLO_START_RETRYABLE: Readonly<Record<SoloStartError, boolean>> =
  Object.freeze({
    bad_install: false,
    unknown_install: true,
    plan_conflict: false,
    not_active: false,
    config: false,
    stripe_refused: false,
    upstream: true,
    bad_upstream: true,
    retry: true,
    unavailable: true,
  });
