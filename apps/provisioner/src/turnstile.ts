// The Turnstile derivation (design v7 5.3, 5.4, 2.6): the env's one widget,
// named platformNames(env).turnstile, and its secret, read with the
// provisioning token (cf.turnstileList, then cf.turnstileWidget). Create,
// upgrade and rollback pass the pair when codes are on; verifyTurnstile
// checks a self-serve token against it. The secret is never returned by
// RPC, logged or put in a step output or error.
import {
  type Cf,
  type Env as DeployEnv,
  ProvisionRefused,
  platformNames,
  TURNSTILE_TEST_KEYS,
  type TurnstileWidget,
} from "@oa/provision";
import type { ProvisionerIo } from "./provisioner.js";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * The env's widget pair; refused unless exactly one widget has its name. A
 * missing, doubled or secretless widget is `turnstile_missing`: terminal, so
 * the job says so at once instead of retrying what only a person can fix. A
 * Cloudflare failure on the way is still `cf_error` (retry).
 */
export async function turnstilePair(
  cf: Cf,
  env: DeployEnv,
): Promise<{ sitekey: string; secret: string }> {
  const name = platformNames(env).turnstile;
  const mine = (await cf.turnstileList()).filter((w) => w.name === name);
  if (mine.length !== 1)
    throw new ProvisionRefused(
      `${mine.length} Turnstile widgets are named ${name}; exactly one is needed`,
      "turnstile_missing",
    );
  const sitekey = (mine[0] as { sitekey: string }).sitekey;
  const w = await cf.turnstileWidget(sitekey);
  if (
    !w ||
    w.name !== name ||
    w.sitekey !== sitekey ||
    typeof w.secret !== "string" ||
    w.secret === ""
  )
    throw new ProvisionRefused(
      `the Turnstile widget ${name} has no secret`,
      "turnstile_missing",
    );
  return { sitekey, secret: w.secret };
}

/** How long verifyTurnstile reuses the widget pair (2.6). */
export const TURNSTILE_PAIR_TTL_MS = 5 * 60_000;
// Per isolate, module scope (never on an RPC class): a signup flood must not
// drive two Cloudflare REST calls per request on PROVISION_TOKEN.
const pairs = new Map<
  string,
  { at: number; pair: { sitekey: string; secret: string } }
>();

/** turnstilePair, cached per account and env for TURNSTILE_PAIR_TTL_MS. */
export async function cachedTurnstilePair(
  key: { accountId: string; env: DeployEnv },
  now: number,
  cf: () => Promise<Cf>,
): Promise<{ sitekey: string; secret: string }> {
  const k = `${key.accountId}:${key.env}`;
  const hit = pairs.get(k);
  if (hit && now >= hit.at && now - hit.at < TURNSTILE_PAIR_TTL_MS)
    return hit.pair;
  const pair = await turnstilePair(await cf(), key.env);
  pairs.set(k, { at: now, pair });
  return pair;
}

/** Tests only: forget every cached pair. */
export const clearTurnstilePairs = (): void => pairs.clear();

/**
 * Siteverify one token. With the widget's secret the answer must also name
 * `action` and `hostname`; Turnstile's test secret answers neither, so with
 * it only `success` counts. Any non-200 or malformed answer is a refusal.
 */
export async function siteverify(
  fetcher: typeof fetch,
  o: {
    secret: string;
    token: string;
    remoteIp: string;
    action: string;
    hostname: string;
  },
): Promise<boolean> {
  const form = new FormData();
  form.set("secret", o.secret);
  form.set("response", o.token);
  form.set("remoteip", o.remoteIp);
  const res = await fetcher(SITEVERIFY, { method: "POST", body: form });
  if (res.status !== 200) {
    await res.body?.cancel();
    return false;
  }
  const b = (await res.json().catch(() => null)) as {
    success?: unknown;
    action?: unknown;
    hostname?: unknown;
  } | null;
  if (b?.success !== true) return false;
  if (o.secret === TURNSTILE_TEST_KEYS.secret) return true;
  return b.action === o.action && b.hostname === o.hostname;
}

const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_LOCK_MAX_ATTEMPTS = 15;
const DEFAULT_LOCK_RETRY_MS = 200;

/**
 * Serializes access to a shared external platform resource (such as an env's
 * Turnstile widget) via a D1 lease row in `platform_locks`. Acquires with a
 * single atomic UPSERT ... RETURNING statement so contending callers never
 * race, expired leases are cleanly taken over, and release only removes rows
 * still owned by this holder.
 */
export async function withPlatformLock<T>(
  opts: { db: D1Database; io: ProvisionerIo },
  lockKey: string,
  fn: () => Promise<T>,
  lockOpts?: {
    leaseTtlMs?: number;
    maxAttempts?: number;
    retryDelayMs?: number;
  },
): Promise<T> {
  const leaseTtlMs = lockOpts?.leaseTtlMs ?? DEFAULT_LOCK_TTL_MS;
  const maxAttempts = lockOpts?.maxAttempts ?? DEFAULT_LOCK_MAX_ATTEMPTS;
  const retryDelayMs = lockOpts?.retryDelayMs ?? DEFAULT_LOCK_RETRY_MS;
  const owner = crypto.randomUUID();
  let acquired = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const now = opts.io.now();
    const expiresAt = now + leaseTtlMs;
    const row = await opts.db
      .prepare(
        `INSERT INTO platform_locks (lock_key, owner, expires_at, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(lock_key) DO UPDATE SET
           owner = excluded.owner,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at
         WHERE platform_locks.expires_at <= excluded.updated_at
            OR platform_locks.owner = excluded.owner
         RETURNING owner`,
      )
      .bind(lockKey, owner, expiresAt, now)
      .first<{ owner: string }>();
    if (row?.owner === owner) {
      acquired = true;
      break;
    }
    if (attempt + 1 < maxAttempts) {
      await opts.io.sleep(retryDelayMs);
    }
  }
  if (!acquired) {
    throw new Error(`platform lock busy: ${lockKey}`);
  }
  try {
    return await fn();
  } finally {
    try {
      await opts.db
        .prepare(
          "DELETE FROM platform_locks WHERE lock_key = ?1 AND owner = ?2",
        )
        .bind(lockKey, owner)
        .run();
    } catch {
      // Bounded TTL cleans up if D1 release fails; never mask the primary error.
    }
  }
}

/**
 * Serialized, read-modify-write + readback-verified Turnstile widget domain
 * mutation for an environment's `oa-<p>-turnstile` widget (cloud #1090).
 * Reads the current widget inside the D1 lock so concurrent installs can never
 * clobber unrelated domains, then reads back to verify final membership.
 */
export async function ensureTurnstileDomain(
  opts: {
    db: D1Database;
    io: ProvisionerIo;
    cf: () => Promise<Cf>;
  },
  env: DeployEnv,
  hostname: string,
  op: "add" | "remove",
  lockOpts?: {
    leaseTtlMs?: number;
    maxAttempts?: number;
    retryDelayMs?: number;
  },
): Promise<{ sitekey: string; changed: boolean }> {
  const host = hostname.toLowerCase();
  const widgetName = platformNames(env).turnstile;
  return withPlatformLock(
    { db: opts.db, io: opts.io },
    `turnstile:${widgetName}`,
    async () => {
      const cf = await opts.cf();
      const matches = (await cf.turnstileList()).filter(
        (w) => w.name === widgetName,
      );
      if (matches.length !== 1) {
        throw new ProvisionRefused(
          `${matches.length} Turnstile widgets are named ${widgetName}; exactly one is needed`,
          "turnstile_missing",
        );
      }
      const sitekey = (matches[0] as TurnstileWidget).sitekey;
      const current = await cf.turnstileWidget(sitekey);
      if (
        !current ||
        current.name !== widgetName ||
        current.sitekey !== sitekey
      ) {
        throw new ProvisionRefused(
          `the Turnstile widget ${widgetName} could not be read`,
          "turnstile_missing",
        );
      }
      const currentDomains = current.domains.map(String);
      let changed = false;
      if (op === "add") {
        if (!currentDomains.some((d) => d.toLowerCase() === host)) {
          await cf.turnstileUpdateDomains(current, [...currentDomains, host]);
          changed = true;
        }
      } else {
        const nextDomains = currentDomains.filter(
          (d) => d.toLowerCase() !== host,
        );
        if (nextDomains.length !== currentDomains.length) {
          await cf.turnstileUpdateDomains(current, nextDomains);
          changed = true;
        }
      }
      const verified = changed ? await cf.turnstileWidget(sitekey) : current;
      if (!verified) {
        throw new Error(
          `Turnstile widget ${widgetName} readback returned null`,
        );
      }
      const verifiedDomains = verified.domains.map((d) => d.toLowerCase());
      const present = verifiedDomains.includes(host);
      if (op === "add" && !present) {
        throw new Error(
          `Turnstile widget ${widgetName} readback missing ${host}`,
        );
      }
      if (op === "remove" && present) {
        throw new Error(
          `Turnstile widget ${widgetName} readback still contains ${host}`,
        );
      }
      return { sitekey, changed };
    },
    lockOpts,
  );
}
