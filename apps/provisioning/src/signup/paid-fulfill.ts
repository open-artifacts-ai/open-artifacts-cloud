import { bodyHash, type Tier } from "@oa/provisioning-contract";
import { isWorkflowExists } from "@oa/provisioning-contract/workflow";
import type { Env } from "../env.js";
import { newInstallId, ulid } from "../ids.js";
import {
  configuredCanaryId,
  guardCanaryNotSharedOrMigrating,
  isCanarySharedOrMigrating,
} from "../routes/canary-guard.js";
import { insertSignupSecret, signupVars } from "../routes/create.js";
import { releaseDeletedSignupSlug } from "../routes/reads.js";
import { guard } from "../services/jobs.js";
import {
  getPaidIntentForOwner,
  type PaidSignupBillingInterval,
  type PaidSignupIntent,
  type PaidSignupTier,
} from "./paid-intents.js";

// Crash-safe, idempotent fulfillment and background reconciliation for paid
// multi-workspace signup intents (open-artifacts-cloud#1175 Slice 3).

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

export type PaidIntentViewStatus =
  | "pending_checkout"
  | "checkout_open"
  | "payment_pending"
  | "paid"
  | "provisioning"
  | "ready"
  | "expired"
  | "cancelled"
  | "failed";

/** Public client-facing view of a paid signup intent (never leaks Stripe IDs or billingRef). */
export interface PaidIntentView {
  intentId: string;
  status: PaidIntentViewStatus;
  slug: string;
  tier: PaidSignupTier;
  interval: PaidSignupBillingInterval;
  seatCount: number;
  installId?: string | null;
  host?: string;
  expiresAt?: number;
}

const baseView = (
  intent: Pick<
    PaidSignupIntent,
    "intentId" | "slug" | "tier" | "billingInterval" | "seatCount"
  >,
  status: PaidIntentViewStatus,
): PaidIntentView => ({
  intentId: intent.intentId,
  status,
  slug: intent.slug,
  tier: intent.tier,
  interval: intent.billingInterval,
  seatCount: intent.seatCount,
});

const isConstraintError = (err: unknown): boolean =>
  err instanceof Error && /constraint/i.test(err.message);

const isTerminalUnpaidStatus = (
  status: unknown,
): status is "expired" | "cancelled" | "failed" =>
  status === "expired" || status === "cancelled" || status === "failed";

/**
 * Checks a `'provisioning'` intent against its `signups` row, promoting the
 * intent to `'ready'` if the signup finished while never releasing a paid slug
 * on provisioning failure.
 */
export async function readProvisioningStatusView(
  env: Env,
  intent: PaidSignupIntent,
  now: number = Date.now(),
): Promise<PaidIntentView> {
  if (intent.jobId) {
    const s = await env.PLATFORM_DB.prepare(
      "SELECT status FROM signups WHERE signup_id = ?1 LIMIT 1",
    )
      .bind(intent.jobId)
      .first<{ status: string }>();
    if (s?.status === "ready") {
      await env.PLATFORM_DB.prepare(
        `UPDATE paid_signup_intents
         SET status = 'ready', updated_at = ?1
         WHERE intent_id = ?2 AND status = 'provisioning'`,
      )
        .bind(now, intent.intentId)
        .run();
      return {
        ...baseView(intent, "ready"),
        installId: intent.installId,
        host: `${intent.slug}.${env.APP_DOMAIN}`,
      };
    }
    if (s?.status === "failed") {
      // Never auto-release a paid slug on provision failure: keep paid record
      // intact for operator recovery.
      return {
        ...baseView(intent, "failed"),
        installId: intent.installId,
      };
    }
  }
  return {
    ...baseView(intent, "provisioning"),
    installId: intent.installId,
  };
}

/**
 * Starts the `PROVISION_INSTALL` workflow for `jobId`, treating already-exists
 * and transient launch errors idempotently (the job is already committed as
 * `'queued'` in D1 so the scheduler sweep recovers missed launches).
 */
async function startProvisionWorkflowIdempotently(
  env: Env,
  jobId: string,
): Promise<void> {
  try {
    await env.PROVISION_INSTALL.create({ id: jobId, params: { jobId } });
  } catch (err) {
    if (isWorkflowExists(err)) return;
    // Job stays queued in D1; scheduler sweep starts it.
  }
}

/**
 * Crash-safe, idempotent fulfillment of a paid signup intent:
 * 1. Durably assigns `(install_id, job_id)` and transitions to `'paid'` BEFORE
 *    calling Billing, then re-reads so concurrent callers see the exact same
 *    assignment.
 * 2. Binds the paid subscription in Billing via `env.BILLING.bindPaidSignupInstall`
 *    (invoked directly on the RPC stub).
 * 3. Atomically materializes `jobs`, `signups`, `signup_secret`, and
 *    `install_lifecycle` in one D1 batch (never writing `signup_accounts`),
 *    transitions `paid_signup_intents` -> `'provisioning'`, and launches
 *    `PROVISION_INSTALL`.
 */
export async function fulfillPaidSignupIntent(
  env: Env,
  intent: PaidSignupIntent,
  cardFingerprintHash: string | null,
  now: number = Date.now(),
): Promise<PaidIntentView> {
  // Step 1: Durably assign (install_id, job_id) before calling Billing.
  const candidateInstallId = newInstallId();
  const candidateJobId = ulid(now);
  await env.PLATFORM_DB.prepare(
    `UPDATE paid_signup_intents
     SET status = CASE WHEN status IN ('pending_checkout', 'checkout_open', 'paid') THEN 'paid' ELSE status END,
         install_id = COALESCE(install_id, ?1),
         job_id = COALESCE(job_id, ?2),
         card_fingerprint_hash = COALESCE(card_fingerprint_hash, ?3),
         updated_at = ?4
     WHERE intent_id = ?5
       AND status IN ('pending_checkout', 'checkout_open', 'paid', 'provisioning', 'ready')`,
  )
    .bind(
      candidateInstallId,
      candidateJobId,
      cardFingerprintHash ?? null,
      now,
      intent.intentId,
    )
    .run();

  const row = await getPaidIntentForOwner(
    env,
    intent.intentId,
    intent.ownerSub,
  );
  if (!row) {
    return baseView(intent, "failed");
  }
  if (row.status === "ready") {
    return {
      ...baseView(row, "ready"),
      installId: row.installId,
      host: `${row.slug}.${env.APP_DOMAIN}`,
    };
  }
  if (row.status === "provisioning") {
    return readProvisioningStatusView(env, row, now);
  }
  if (row.status !== "paid") {
    return baseView(row, row.status);
  }
  if (!row.installId || !row.jobId) {
    console.error("paid_signup_missing_assignment");
    return baseView(row, "paid");
  }
  if (!row.billingRef) {
    console.error("paid_signup_missing_billing_ref");
    return { ...baseView(row, "paid"), installId: row.installId };
  }

  const shared =
    (env.OA_ENV === "staging" || env.OA_ENV === "prod") &&
    env.SHARED_NEW_SIGNUPS === "1";
  const canaryId = configuredCanaryId(env);
  const checkCanaryGuard = !shared && canaryId !== null;

  // Step 2: Check if a prior attempt already materialized the job before
  // evaluating topology admission for a brand-new job.
  const preExistingJob = await env.PLATFORM_DB.prepare(
    "SELECT id FROM jobs WHERE id = ?1 LIMIT 1",
  )
    .bind(row.jobId)
    .first<{ id: string }>();

  // Enforce #1118 topology & SHARED_ONLY rules before binding/materializing a
  // new job: never fall back to dedicated hosting when SHARED_ONLY=1 or while
  // the configured FLEET_CANARY is shared or migrating to shared. Keep the
  // intent in 'paid' so subsequent polls or cron recover once restored.
  if (!preExistingJob) {
    if (!shared && env.SHARED_ONLY === "1") {
      console.error("paid_signup_dedicated_disabled");
      return { ...baseView(row, "paid"), installId: row.installId };
    }
    if (checkCanaryGuard && (await isCanarySharedOrMigrating(env, canaryId))) {
      console.error("paid_signup_canary_topology_mismatch");
      return { ...baseView(row, "paid"), installId: row.installId };
    }
  }

  // Step 3: Bind paid subscription in Billing (direct RPC invocation).
  if (!env.BILLING || typeof env.BILLING.bindPaidSignupInstall !== "function") {
    return { ...baseView(row, "paid"), installId: row.installId };
  }
  let bindRes: Awaited<
    ReturnType<
      NonNullable<NonNullable<Env["BILLING"]>["bindPaidSignupInstall"]>
    >
  >;
  try {
    bindRes = await env.BILLING.bindPaidSignupInstall(
      row.intentId,
      row.installId,
      {
        slug: row.slug,
        ownerSub: row.ownerSub,
        billingRef: row.billingRef,
      },
    );
  } catch {
    console.error("paid_signup_bind_rpc_error");
    return { ...baseView(row, "paid"), installId: row.installId };
  }

  if (bindRes?.ok !== true) {
    if (
      bindRes?.ok === false &&
      (bindRes.error === "subscription_inactive" ||
        bindRes.error === "not_paid")
    ) {
      // Never cancel a paid order on an uncertain pre-bind Stripe read or
      // unconfirmed `not_paid` response: only transition to a terminal unpaid
      // status if Billing positively confirms
      // `{ ok: true, terminal: true, status: "cancelled"|"expired"|"failed" }`.
      let terminalStatus: "cancelled" | "expired" | "failed" | null = null;
      if (typeof env.BILLING.getPaidSignupStatus === "function") {
        try {
          const st = await env.BILLING.getPaidSignupStatus(row.intentId, {
            reconcile: true,
          });
          if (
            st?.ok === true &&
            st.terminal === true &&
            isTerminalUnpaidStatus(st.status)
          ) {
            terminalStatus = st.status;
          }
        } catch {
          // Fail closed: keep 'paid' with durable (install_id, job_id) intact.
        }
      }
      if (terminalStatus) {
        const updated = await env.PLATFORM_DB.prepare(
          `UPDATE paid_signup_intents
           SET status = ?1, updated_at = ?2
           WHERE intent_id = ?3
             AND status = 'paid'
             AND install_id = ?4
             AND job_id = ?5`,
        )
          .bind(terminalStatus, now, row.intentId, row.installId, row.jobId)
          .run();
        if ((updated.meta.changes ?? 0) > 0) {
          return baseView(row, terminalStatus);
        }
        const latest = await getPaidIntentForOwner(
          env,
          row.intentId,
          row.ownerSub,
        );
        if (latest?.status === "ready") {
          return {
            ...baseView(latest, "ready"),
            installId: latest.installId,
            host: `${latest.slug}.${env.APP_DOMAIN}`,
          };
        }
        if (latest?.status === "provisioning") {
          return readProvisioningStatusView(env, latest, now);
        }
        return baseView(latest ?? row, latest?.status ?? terminalStatus);
      }
      console.error("paid_signup_bind_terminal_unconfirmed", {
        error: bindRes.error,
      });
      return { ...baseView(row, "paid"), installId: row.installId };
    }
    console.error("paid_signup_bind_refused", {
      error: bindRes?.ok === false ? bindRes.error : "malformed",
    });
    return { ...baseView(row, "paid"), installId: row.installId };
  }

  // Step 4: Crash-retry check — did a prior attempt already materialize the job?
  const existingJob =
    preExistingJob ??
    (await env.PLATFORM_DB.prepare("SELECT id FROM jobs WHERE id = ?1 LIMIT 1")
      .bind(row.jobId)
      .first<{ id: string }>());
  if (existingJob) {
    const promoted = await env.PLATFORM_DB.prepare(
      `UPDATE paid_signup_intents
       SET status = 'provisioning', updated_at = ?1
       WHERE intent_id = ?2 AND status = 'paid' AND install_id = ?3 AND job_id = ?4`,
    )
      .bind(now, row.intentId, row.installId, row.jobId)
      .run();
    if ((promoted.meta.changes ?? 0) > 0) {
      await startProvisionWorkflowIdempotently(env, row.jobId);
    }
    const latest = await getPaidIntentForOwner(env, row.intentId, row.ownerSub);
    if (latest?.status === "ready") {
      return {
        ...baseView(latest, "ready"),
        installId: latest.installId,
        host: `${latest.slug}.${env.APP_DOMAIN}`,
      };
    }
    return readProvisioningStatusView(env, latest ?? row, now);
  }

  // Re-evaluate topology admission right before commit in case env changed
  // while bindPaidSignupInstall was in flight.
  const sharedAtCommit =
    (env.OA_ENV === "staging" || env.OA_ENV === "prod") &&
    env.SHARED_NEW_SIGNUPS === "1";
  if (!sharedAtCommit && env.SHARED_ONLY === "1") {
    console.error("paid_signup_dedicated_disabled");
    return { ...baseView(row, "paid"), installId: row.installId };
  }
  const canaryIdAtCommit = configuredCanaryId(env);
  const checkCanaryAtCommit = !sharedAtCommit && canaryIdAtCommit !== null;

  // Platform TierSchema / install_lifecycle.tier supports 'trial' | 'team' | 'business'.
  // Paid Solo workspaces provision with Tier='trial' while Billing holds the bound
  // active 'solo' subscription (and provisioner skips soloStart for paidSignup).
  const provisionedTier: Tier = row.tier === "team" ? "team" : "trial";
  const normalizedHd = row.ownerHd?.trim().toLowerCase() ?? "";
  const auth = {
    providers: ["google", "email"] as const,
    domains: normalizedHd && DOMAIN_RE.test(normalizedHd) ? [normalizedHd] : [],
  };
  const requestId = `paid-intent:${row.intentId}`;
  const hash = await bodyHash("R4", null, {
    requestId,
    intentId: row.intentId,
    slug: row.slug,
    tier: row.tier,
  });

  const db = env.PLATFORM_DB;
  try {
    await db.batch([
      // Atomic fence: abort the entire fulfillment batch if a racing
      // cancellation or assignment change already mutated paid_signup_intents.
      guard(
        env,
        `SELECT 1 FROM paid_signup_intents
         WHERE intent_id = ?1
           AND status = 'paid'
           AND install_id = ?2
           AND job_id = ?3
           AND slug = ?4
           AND billing_ref IS NOT NULL`,
        row.intentId,
        row.installId,
        row.jobId,
        row.slug,
      ),
      ...(checkCanaryAtCommit
        ? [guardCanaryNotSharedOrMigrating(env, canaryIdAtCommit)]
        : []),
      releaseDeletedSignupSlug(env, row.slug, now),
      db
        .prepare(
          `INSERT INTO jobs (
            id, kind, workflow, install_id, signup_id, parent_job_id,
            actor_kind, actor_key, actor_label, token_id,
            request_id, body_hash, args, status, created_at, updated_at
          ) VALUES (
            ?1, 'create', 'provision_install', ?2, ?1, NULL,
            'user', ?3, 'user', NULL,
            ?4, ?5, '{}', 'queued', ?6, ?6
          )`,
        )
        .bind(
          row.jobId,
          row.installId,
          `user:${row.ownerSub}`,
          requestId,
          hash,
          now,
        ),
      db
        .prepare(
          `INSERT INTO signups (
            signup_id, install_id, source, owner_sub, slug, job_id,
            vars, version, test_hooks, send_welcome, status,
            admitted_at, created_at, updated_at, topology
          ) VALUES (
            ?1, ?2, 'self-serve', ?3, ?4, ?1,
            ?5, NULL, 0, 1, 'queued',
            ?6, ?6, ?6, ?7
          )`,
        )
        .bind(
          row.jobId,
          row.installId,
          row.ownerSub,
          row.slug,
          signupVars(auth, provisionedTier, false),
          now,
          sharedAtCommit ? "shared" : "dedicated",
        ),
      insertSignupSecret(db, row.jobId, row.checkoutEmail),
      db
        .prepare(
          `INSERT INTO install_lifecycle (
            install_id, source, owner_sub, tier, created_at, updated_at
          ) VALUES (?1, 'self-serve', ?2, ?3, ?4, ?4)`,
        )
        .bind(row.installId, row.ownerSub, provisionedTier, now),
      db
        .prepare(
          `UPDATE paid_signup_intents
           SET status = 'provisioning', updated_at = ?1
           WHERE intent_id = ?2 AND status = 'paid' AND install_id = ?3 AND job_id = ?4`,
        )
        .bind(now, row.intentId, row.installId, row.jobId),
    ]);
  } catch (err) {
    if (isConstraintError(err)) {
      const winnerJob = await db
        .prepare("SELECT id FROM jobs WHERE id = ?1 LIMIT 1")
        .bind(row.jobId)
        .first<{ id: string }>();
      const latest = await getPaidIntentForOwner(
        env,
        row.intentId,
        row.ownerSub,
      );
      if (winnerJob) {
        if (latest?.status === "ready") {
          return {
            ...baseView(latest, "ready"),
            installId: latest.installId,
            host: `${latest.slug}.${env.APP_DOMAIN}`,
          };
        }
        return readProvisioningStatusView(env, latest ?? row, now);
      }
      if (latest?.status === "ready") {
        return {
          ...baseView(latest, "ready"),
          installId: latest.installId,
          host: `${latest.slug}.${env.APP_DOMAIN}`,
        };
      }
      if (latest?.status === "provisioning") {
        return readProvisioningStatusView(env, latest, now);
      }
      if (latest && latest.status !== "paid") {
        return baseView(latest, latest.status);
      }
      console.error("paid_signup_materialize_conflict");
      return { ...baseView(row, "paid"), installId: row.installId };
    }
    throw err;
  }

  await startProvisionWorkflowIdempotently(env, row.jobId);
  return {
    ...baseView(row, "provisioning"),
    installId: row.installId,
  };
}

type PaidIntentRow = {
  intent_id: string;
  owner_sub: string;
  checkout_email: string;
  owner_hd: string | null;
  slug: string;
  tier: PaidSignupTier;
  billing_interval: PaidSignupBillingInterval;
  seat_count: number;
  billing_ref: string | null;
  status: PaidSignupIntent["status"];
  expires_at: number;
  install_id: string | null;
  job_id: string | null;
  card_fingerprint_hash: string | null;
  created_at: number;
  updated_at: number;
};

const INTENT_COLUMNS = `intent_id, owner_sub, checkout_email, owner_hd, slug, tier,
  billing_interval, seat_count, billing_ref, status, expires_at,
  install_id, job_id, card_fingerprint_hash, created_at, updated_at`;

const rowToIntent = (r: PaidIntentRow): PaidSignupIntent => ({
  intentId: r.intent_id,
  ownerSub: r.owner_sub,
  checkoutEmail: r.checkout_email,
  ownerHd: r.owner_hd,
  slug: r.slug,
  tier: r.tier,
  billingInterval: r.billing_interval,
  seatCount: r.seat_count,
  billingRef: r.billing_ref,
  status: r.status,
  expiresAt: r.expires_at,
  installId: r.install_id,
  jobId: r.job_id,
  cardFingerprintHash: r.card_fingerprint_hash,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/**
 * Background reconciliation run from the hourly `scheduled` handler:
 * 1. Polls `checkout_open` intents (up to 50/tick) via Billing so users who
 *    paid and closed their tab still get fulfilled automatically.
 * 2. Retries fulfillment for `'paid'` intents (up to 50/tick, oldest first).
 * 3. Promotes `'provisioning'` intents whose `signups.status = 'ready'` to `'ready'`.
 */
export async function reconcilePaidSignups(
  env: Env,
  now: number = Date.now(),
): Promise<{ fulfilled: number; ready: number }> {
  let fulfilled = 0;

  if (env.BILLING && typeof env.BILLING.getPaidSignupStatus === "function") {
    const openRows = (
      await env.PLATFORM_DB.prepare(
        `SELECT ${INTENT_COLUMNS}
         FROM paid_signup_intents
         WHERE status = 'checkout_open'
         ORDER BY updated_at ASC, intent_id ASC
         LIMIT 50`,
      ).all<PaidIntentRow>()
    ).results;

    for (const raw of openRows) {
      const intent = rowToIntent(raw);
      let st: Awaited<
        ReturnType<
          NonNullable<NonNullable<Env["BILLING"]>["getPaidSignupStatus"]>
        >
      >;
      try {
        st = await env.BILLING.getPaidSignupStatus(intent.intentId, {
          reconcile: true,
        });
      } catch {
        const nextUpdatedAt = Math.max(now, intent.updatedAt + 1);
        await env.PLATFORM_DB.prepare(
          `UPDATE paid_signup_intents
           SET updated_at = ?1
           WHERE intent_id = ?2 AND status = 'checkout_open'`,
        )
          .bind(nextUpdatedAt, intent.intentId)
          .run();
        continue;
      }

      if (st?.ok === true && (st.status === "paid" || st.status === "bound")) {
        const res = await fulfillPaidSignupIntent(
          env,
          intent,
          st.cardFingerprintHash ?? null,
          now,
        );
        if (res.status === "provisioning" || res.status === "ready") {
          fulfilled++;
        }
        continue;
      }

      if (
        st?.ok === true &&
        st.terminal === true &&
        isTerminalUnpaidStatus(st.status)
      ) {
        await env.PLATFORM_DB.prepare(
          `UPDATE paid_signup_intents
           SET status = ?1, updated_at = ?2
           WHERE intent_id = ?3 AND status = 'checkout_open'`,
        )
          .bind(st.status, now, intent.intentId)
          .run();
        continue;
      }

      const nextUpdatedAt = Math.max(now, intent.updatedAt + 1);
      await env.PLATFORM_DB.prepare(
        `UPDATE paid_signup_intents
         SET updated_at = ?1
         WHERE intent_id = ?2 AND status = 'checkout_open'`,
      )
        .bind(nextUpdatedAt, intent.intentId)
        .run();
    }
  }

  const paidRows = (
    await env.PLATFORM_DB.prepare(
      `SELECT ${INTENT_COLUMNS}
       FROM paid_signup_intents
       WHERE status = 'paid'
       ORDER BY updated_at ASC, intent_id ASC
       LIMIT 50`,
    ).all<PaidIntentRow>()
  ).results;

  for (const raw of paidRows) {
    const intent = rowToIntent(raw);
    const res = await fulfillPaidSignupIntent(
      env,
      intent,
      intent.cardFingerprintHash,
      now,
    );
    if (res.status === "provisioning" || res.status === "ready") {
      fulfilled++;
    } else if (res.status === "paid") {
      const nextUpdatedAt = Math.max(now, intent.updatedAt + 1);
      await env.PLATFORM_DB.prepare(
        `UPDATE paid_signup_intents
         SET updated_at = ?1
         WHERE intent_id = ?2 AND status = 'paid'`,
      )
        .bind(nextUpdatedAt, intent.intentId)
        .run();
    }
  }

  const readyRes = await env.PLATFORM_DB.prepare(
    `UPDATE paid_signup_intents
     SET status = 'ready', updated_at = ?1
     WHERE status = 'provisioning'
       AND job_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM signups s
         WHERE s.signup_id = paid_signup_intents.job_id
           AND s.status = 'ready'
       )`,
  )
    .bind(now)
    .run();
  const ready = readyRes.meta.changes ?? 0;

  return { fulfilled, ready };
}
