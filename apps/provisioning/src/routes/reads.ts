import { RELEASE_EVENTS_HEADER } from "@oa/gh-oidc";
import {
  ONBOARDING_FILTER_UNSET,
  type OnboardingProfile,
} from "@oa/provision/onboarding-profile";
import type { FleetTelemetrySummary } from "@oa/provision/telemetry";
import {
  type AuditEntry,
  InstallIdSchema,
  type InstallSummary,
  type Job,
  JobIdSchema,
  type JobListItem,
  type Me,
  PAGE_LIMIT,
  PrincipalKindSchema,
  type SlugCheck,
  signupSlugRule,
  slugRule,
} from "@oa/provisioning-contract";
import { z } from "zod";
import {
  retainedCredential,
  retainedSlug,
} from "../../../scheduler/src/provapi/fixture-credentials.js";
import { interactiveCredential } from "../../../scheduler/src/provapi/fixture-expiry.js";
import {
  ACTIVE_MEMBER,
  STAGING_DB,
} from "../../../scheduler/src/provapi/fixture-registry.js";
import { billingTiersOf } from "../billing-tiers.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import { factsOf, isFixtureSlugRefused } from "../facts.js";
import { limit as rateLimit } from "../limits.js";
import {
  CreatedCursor,
  decodeCursor,
  detailOf,
  encodeCursor,
  inReach,
  type JobRow,
  jobItemOf,
  jobOf,
  loadInReach,
  loadJob,
  loadStatus,
  onboardingProfilesOf,
  queryTag,
  reachSql,
  STATUS_SELECT,
  type StatusRow,
  summaryOf,
} from "../model.js";
import type { Principal } from "../principal.js";
import {
  platformRelease,
  releaseOf,
  releases,
  tokenStatus,
} from "../services/cache.js";
import { ipKeyOf } from "../services/counters.js";
import { holdJob } from "../services/job-wait.js";
import {
  credentialAttempt,
  fixtureActivity,
  stagingRequest,
} from "../services/jobs.js";
import { redactAuditEntry } from "../services/pii.js";
import { hasActivePaidSlugHold } from "../signup/paid-intents.js";
import type { HandlerArgs } from "./handlers.js";
import type { RouteResult } from "./invoke.js";

// The read routes (3.4): R1, R2, R3, R14, R15, R16, R17, R18.

const ok = (body: unknown): RouteResult => ({ status: 200, body, headers: {} });
type Query = Record<string, string | number | undefined>;
const q = (a: HandlerArgs) => (a.input.query ?? {}) as Query;
const pageLimit = (a: HandlerArgs) =>
  (q(a).limit as number | undefined) ?? PAGE_LIMIT.default;

/** R1. A token's kind and expiry come from its agent_tokens row. */
export async function me(a: HandlerArgs): Promise<RouteResult> {
  const p = factsOf(a.principal);
  const t = p.tokenId
    ? await a.env.PLATFORM_DB.prepare(
        "SELECT kind, expires_at FROM agent_tokens WHERE id = ?",
      )
        .bind(p.tokenId)
        .first<{ kind: "oat" | "oauth"; expires_at: number }>()
    : null;
  const tokenKind = p.tokenKind ?? t?.kind ?? null;
  const body: Me = {
    principal: p.kind,
    email: p.email ?? null,
    role: p.kind === "user" ? "user" : "admin",
    scopes: [...p.scopes],
    env: a.env.OA_ENV,
    csrf: p.session?.csrf ?? null,
    sessionExpiresAt: p.session?.expiresAt ?? null,
    authAt: p.authAt ?? null,
    provisioningToken:
      p.kind === "admin" ? (await tokenStatus(a.env)).status : null,
    tokenId: p.tokenId ?? null,
    tokenKind,
    // oat: the row's expiry; oauth: the grant chain's end, which W5b's
    // mintAgentToken stores as the row's expiry (min(session end, now+8h)).
    tokenExpiresAt: t?.expires_at ?? null,
  };
  const result = ok(body);
  if (a.principal.kind === "oidc" && a.principal.releaseEvents)
    result.headers[RELEASE_EVENTS_HEADER] = a.principal.releaseEvents;
  return result;
}

/** May read owner email at the principal level: admin, or a token with installs:pii (3.3). */
const piiPrincipal = (p: Principal) =>
  p.kind === "admin" ||
  (p.kind === "token" && p.scopes.includes("installs:pii"));

/** R2's q on a column, a parameterized substring (instr, never LIKE). */
const qMatch = (col: string) => `instr(lower(${col}), ?) > 0`;

/**
 * The owner email R2's q may match: the installs row's (a purged '' never
 * matches a non-empty q), or a pending signup's secret, as ownerEmailFor.
 */
const OWNER_EMAIL_COLS = [
  "i.owner_email",
  "(SELECT ss.owner_email FROM signup_secret ss WHERE ss.signup_id = st.signup_id)",
];

/** Batch-loads cached fleet rollup columns from install_telemetry (cloud #1132). */
async function telemetrySummariesOf(
  env: Env,
  ids: string[],
): Promise<Map<string, FleetTelemetrySummary>> {
  const out = new Map<string, FleetTelemetrySummary>();
  if (ids.length === 0) return out;
  const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(", ");
  const rows = (
    await env.PLATFORM_DB.prepare(
      `SELECT install_id, last_active_at, creators_30d, storage_bytes
       FROM install_telemetry
       WHERE status = 'ok' AND install_id IN (${placeholders})`,
    )
      .bind(...ids)
      .all<{
        install_id: string;
        last_active_at: number | null;
        creators_30d: number | null;
        storage_bytes: number | null;
      }>()
  ).results;
  for (const r of rows) {
    out.set(r.install_id, {
      lastActiveAt: r.last_active_at,
      creators30d: r.creators_30d,
      storageBytes: r.storage_bytes,
    });
  }
  return out;
}

/** R2: install_status newest first, by (created_at desc, install_id desc). */
export async function listInstalls(a: HandlerArgs): Promise<RouteResult> {
  const query = q(a);
  const where: string[] = [];
  const binds: unknown[] = [];
  const r = reachSql(a.principal, a.reach);
  where.push(r.sql);
  binds.push(...r.binds);
  if (query.state) {
    where.push("st.state = ?");
    binds.push(query.state);
  }
  if (query.source) {
    where.push("st.source = ?");
    binds.push(query.source);
  }
  const onboardingFilters = [
    ["use_case", query.use_case],
    ["primary_role", query.primary_role],
    ["company_size", query.company_size],
  ] as const;
  for (const [col, val] of onboardingFilters) {
    if (!val) continue;
    if (val === ONBOARDING_FILTER_UNSET) {
      where.push(
        `NOT EXISTS (SELECT 1 FROM install_onboarding_profile op WHERE op.install_id = st.install_id AND op.${col} IS NOT NULL)`,
      );
    } else {
      where.push(
        `EXISTS (SELECT 1 FROM install_onboarding_profile op WHERE op.install_id = st.install_id AND op.${col} = ?)`,
      );
      binds.push(val);
    }
  }
  if (query.q) {
    // A substring, case-insensitive, of the slug, the id or a stored host;
    // no LIKE wildcards. The owner email too, but only for a caller who may
    // read it (piiPrincipal): for any other the SQL never names the column,
    // so an email-only match is exactly a no-match.
    const cols = [
      "st.slug",
      "st.install_id",
      "st.app_host",
      "st.content_host",
      ...(piiPrincipal(a.principal) ? OWNER_EMAIL_COLS : []),
    ];
    where.push(`(${cols.map(qMatch).join(" OR ")})`);
    binds.push(...cols.map(() => String(query.q).toLowerCase()));
  }
  const tag = queryTag("R2", {
    state: query.state,
    source: query.source,
    q: query.q,
    use_case: query.use_case,
    primary_role: query.primary_role,
    company_size: query.company_size,
  });
  if (query.cursor) {
    const [at, id] = decodeCursor(String(query.cursor), CreatedCursor, tag);
    where.push(
      "(st.created_at < ? OR (st.created_at = ? AND st.install_id < ?))",
    );
    binds.push(at, at, id);
  }
  const n = pageLimit(a);
  const rows = (
    await a.env.PLATFORM_DB.prepare(
      `${STATUS_SELECT} WHERE ${where.join(" AND ")} ORDER BY st.created_at DESC, st.install_id DESC LIMIT ?`,
    )
      .bind(...binds, n + 1)
      .all<StatusRow>()
  ).results;
  const page = rows.slice(0, n);
  const pageIds = page.map((x) => x.install_id);
  const [billing, telemetry, onboarding] = await Promise.all([
    billingTiersOf(
      a.env,
      pageIds,
      new Map(page.map((x) => [x.install_id, x.tier])),
    ),
    telemetrySummariesOf(a.env, pageIds),
    onboardingProfilesOf(a.env.PLATFORM_DB, pageIds),
  ]);
  const items: (InstallSummary & {
    telemetry?: FleetTelemetrySummary;
    onboardingProfile?: OnboardingProfile;
  })[] = page.map((x) => {
    const t = telemetry.get(x.install_id);
    const op = onboarding.get(x.install_id);
    return {
      ...summaryOf(a.env, x),
      billingTier: billing.get(x.install_id)?.billingTier ?? null,
      billingStatus: billing.get(x.install_id)?.billingStatus ?? null,
      ...(t ? { telemetry: t } : {}),
      ...(op ? { onboardingProfile: op } : {}),
    };
  });
  const last = rows.length > n ? rows[n - 1] : undefined;
  return ok({
    items,
    nextCursor: last
      ? encodeCursor([last.created_at, last.install_id], tag)
      : null,
  });
}

/** Owner email: admin session, the owner, or a token with installs:pii (3.3). */
const seesEmail = (p: Principal, row: StatusRow) =>
  piiPrincipal(p) ||
  (p.kind === "user" && row.owner_sub !== null && row.owner_sub === p.sub);

export async function getInstall(a: HandlerArgs): Promise<RouteResult> {
  const { id } = a.input.params as { id: string };
  const row = await loadInReach(a.env, id, a.principal, a.reach);
  const detail = await detailOf(a.env, row, seesEmail(a.principal, row));
  for (const statement of fixtureActivity(a, id, row.slug))
    await statement.run();
  return ok(detail);
}

/** R14: the install's jobs newest first; `sealed` is only ever on R15. */
export async function listJobs(a: HandlerArgs): Promise<RouteResult> {
  const { id } = a.input.params as { id: string };
  await loadInReach(a.env, id, a.principal, a.reach);
  const query = q(a);
  const binds: unknown[] = [id];
  let after = "";
  const tag = queryTag("R14", { id });
  if (query.cursor) {
    const [at, jid] = decodeCursor(String(query.cursor), CreatedCursor, tag);
    after = "AND (created_at < ? OR (created_at = ? AND id < ?))";
    binds.push(at, at, jid);
  }
  const n = pageLimit(a);
  const rows = (
    await a.env.PLATFORM_DB.prepare(
      `SELECT * FROM jobs WHERE install_id = ? ${after} ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
      .bind(...binds, n + 1)
      .all<JobRow>()
  ).results;
  const items: JobListItem[] = rows.slice(0, n).map(jobItemOf);
  const last = rows.length > n ? rows[n - 1] : undefined;
  return ok({
    items,
    nextCursor: last ? encodeCursor([last.created_at, last.id], tag) : null,
  });
}

/**
 * R15: `sealed` goes only to the OIDC caller that created the job, once:
 * the read clears it in the same statement, so two reads never both get it.
 */
export async function getJob(a: HandlerArgs): Promise<RouteResult> {
  const { jobId } = a.input.params as { jobId: string };
  const p = a.principal;
  let retained = false;
  const read = async () => {
    const row = await loadJob(a.env, jobId);
    if (!row) throw new ApiError("not_found");
    if (a.reach === "own") {
      const install = await loadStatus(a.env, row.install_id);
      if (!install || !inReach(install, p, a.reach))
        throw new ApiError("not_found");
      retained =
        install.topology === "shared" &&
        install.test_hooks === 1 &&
        retainedSlug(install.slug);
    }
    return row;
  };
  let row = await read();
  // ?wait= (cloud #264): an open job's read is held, only once the caller
  // may read it, until the job changes (its end, a failed attempt, its
  // sealed result) or the wait runs out; then the job is read again and
  // answered as it is.
  const wait = (q(a).wait as number | undefined) ?? 0;
  if (wait > 0 && (row.status === "queued" || row.status === "running")) {
    try {
      await holdJob(a.env, jobId, wait, row.updated_at);
    } catch {
      return {
        status: 503,
        headers: { "Retry-After": "3" },
        body: {
          error: {
            code: "job_wait_unavailable",
            message: "Job wait temporarily unavailable",
          },
        },
      };
    }
    row = await read();
  }
  let sealed: string | null = null;
  if (
    p.kind === "oidc" &&
    row.actor_key === p.actorKey &&
    row.sealed !== null
  ) {
    // Keep each workflow's proof inside the one-time UPDATE. Combining
    // all proofs with the member view exceeds D1's SQL depth limit.
    const interactive = p.oidcWorkflow === "test-install";
    const sharedProof = retained
      ? retainedCredential("?4", "?3")
      : interactive
        ? `(?3=1 AND ${interactiveCredential("?4")})`
        : `EXISTS (SELECT 1 FROM staging_fixtures f JOIN installs i
          ON i.id=f.install_id AND i.inputs_hash=f.signup_id AND i.slug=f.slug
          WHERE f.install_id=jobs.install_id AND f.signup_id=jobs.signup_id
          AND jobs.kind='redline_creds' AND jobs.actor_kind='oidc' AND f.created_by=jobs.actor_key
          AND f.run_id=?3 AND f.slug IN ('rl-n-a-'||f.run_id,'rl-n-b-'||f.run_id,'rl-n-'||f.run_id)
          AND f.environment='staging' AND f.role_state='disposable' AND f.role IS NULL
          AND f.purpose='run' AND f.provenance='create' AND f.topology='shared'
          AND i.topology='shared' AND i.test_hooks=1 AND i.state='active'
          AND f.expiry_started_at IS NULL AND f.lease_id<>'released-'||f.signup_id
          AND f.expires_at>?4 AND ${STAGING_DB})`;
    const r = await a.env.PLATFORM_DB.prepare(
      `UPDATE jobs SET sealed = NULL WHERE id = ?1 AND sealed = ?2
       AND (((jobs.kind<>'redline_creds' OR jobs.signup_id IS NULL)
          AND NOT EXISTS (SELECT 1 FROM installs i WHERE i.id=jobs.install_id AND i.topology='shared' AND i.test_hooks=1))
         OR ${sharedProof})
       ${
         p.oidcWorkflow === "test-member" && !retained
           ? `AND EXISTS(SELECT 1 FROM install_status st
          WHERE st.install_id=jobs.install_id AND ${ACTIVE_MEMBER})`
           : ""
       }
       RETURNING ?2 AS sealed`,
    )
      .bind(
        row.id,
        row.sealed,
        stagingRequest(a)
          ? interactive
            ? Number(p.testInstallMode === "create")
            : credentialAttempt(p)
          : null,
        Date.now(),
      )
      .first<{ sealed: string }>();
    sealed = r?.sealed ?? null;
  }
  const job: Job = jobOf(row, sealed);
  return ok(job);
}

/**
 * R16. `platform` is read from env on every request, never cached with the
 * list: it changes with a deploy, not with a publish. When `?version=<v>`
 * is passed, read that single version in O(1) via `releaseOf` (#641).
 */
export async function listReleases(a: HandlerArgs): Promise<RouteResult> {
  const version = q(a).version;
  if (typeof version === "string") {
    const found = await releaseOf(a.env, version);
    return ok({
      items: found ? [found] : [],
      platform: platformRelease(a.env),
    });
  }
  return ok({ items: await releases(a.env), platform: platformRelease(a.env) });
}

/**
 * R18. A self-serve user spends RL_PV_SLUG_IP by ipKey (4.7: IPv6 by /64;
 * W5b's shared ipKey takes a Request, the surface carries the address).
 */
export async function checkSlug(a: HandlerArgs): Promise<RouteResult> {
  const { slug } = a.input.params as { slug: string };
  if (a.principal.kind === "user") {
    if (a.surface.kind !== "http") throw new ApiError("forbidden");
    const r = await rateLimit(
      a.env,
      "slug_ip",
      ipKeyOf(a.surface.client.ip, 64),
    );
    if (r) throw new ApiError(r.code);
  }
  // A person asking about a name is signing up, so their answer includes
  // SIGNUP_RESERVED_SLUGS (open-artifacts-cloud#677); the admin, token and OIDC
  // callers get the plain rule, so they can still ask about a brand name they
  // intend to create.
  const base =
    a.principal.kind === "user" ? signupSlugRule(slug) : slugRule(slug);
  const rule =
    base === "ok" && isFixtureSlugRefused(factsOf(a.principal), a.env, slug)
      ? "reserved"
      : base;
  // "cooling" is wider than the public contract's SlugCheck status enum; the
  // contract is public, so it widens there on its next release (cloud #108).
  let status: SlugCheck["status"] | "cooling" = rule;
  if (rule === "ok") {
    const held = await slugState(
      a.env,
      slug,
      a.principal.kind === "user" ? (a.principal.sub ?? null) : null,
    );
    if (held !== "free") status = held;
    else if (await hasActivePaidSlugHold(a.env, slug, Date.now())) {
      status = "taken";
    }
  }
  return ok({ slug, status } satisfies { slug: string; status: string });
}

/** How long a purged install's address stays unavailable to anyone but its owner (cloud #108). */
export const SLUG_REUSE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Dispatch reads HOSTS with cacheTtl 60 s, so a reuse waits 2 minutes after
 * the unmap (docs/ops/hosted.md, "Unmapping and slug purges"). installs
 * .updated_at of a deleted row is written after the teardown's unmap, so
 * counting from it is safe.
 */
export const SLUG_UNMAP_SETTLE_MS = 2 * 60 * 1000;

export type SlugState = "free" | "taken" | "cooling";

type Holder = {
  kind: "install" | "signup";
  id: string;
  state: string | null;
  updated_at: number | null;
  owner: string | null;
};

/**
 * Who holds a slug (3.5 slug_taken); `except` leaves out a retry's own
 * install and signup (R12). A live install (any state but deleted), a live
 * signup, or a deleted install inside the 2 minute unmap settle holds it:
 * "taken". A slug held only by deleted installs (and their signups) is
 * "free" to the same owner (owner_sub, the Google account) at once, and to
 * anyone else once SLUG_REUSE_COOLDOWN_MS has passed since the purge; before
 * that it is "cooling". The purge time is the deleted install's updated_at:
 * the provisioner's release("deleted") writes it last, and the rename to
 * "<slug>~<id>" leaves updated_at alone, so a tombstone keeps its purge time
 * (packages/provision/src/platform.ts release, wfp.ts delete).
 */
export async function slugState(
  env: Env,
  slug: string,
  ownerSub: string | null = null,
  except: { installId: string; signupId: string } | null = null,
  now: number = Date.now(),
): Promise<SlugState> {
  const rows = await env.PLATFORM_DB.prepare(
    `SELECT 'install' AS kind, i.id AS id, i.state AS state, i.updated_at AS updated_at,
  COALESCE((SELECT l.owner_sub FROM install_lifecycle l WHERE l.install_id = i.id),
           (SELECT s.owner_sub FROM signups s WHERE s.install_id = i.id)) AS owner
FROM installs i WHERE (i.slug = ?1 OR substr(i.slug, 1, length(?1) + 1) = ?1 || '~') AND i.id IS NOT ?2
UNION ALL
SELECT 'signup', s.signup_id, i.state, i.updated_at, s.owner_sub
FROM signups s LEFT JOIN installs i ON i.id = s.install_id
WHERE (s.slug = ?1 OR substr(s.slug, 1, length(?1) + 1) = ?1 || '~') AND s.status <> 'failed' AND s.signup_id IS NOT ?3`,
  )
    .bind(slug, except?.installId ?? null, except?.signupId ?? null)
    .all<Holder>();
  if (rows.results.length === 0) return "free";
  // Renamed tombstones ("<slug>~<id>", see releaseDeletedSignupSlug and the
  // provisioner's reserve step) still count, so a create that fails after
  // the rename never frees the address early. "~" is not a slug character
  // (slugRule), so no valid slug can collide with a tombstone, and the
  // match is a prefix compare, never LIKE, so "%" and "_" mean nothing.
  // The newest purge decides: its time and its owner.
  let purgedAt = 0;
  let owner: string | null = null;
  let newest = "";
  for (const h of rows.results) {
    // A live install, or a signup with no deleted install behind it.
    if (h.state !== "deleted") return "taken";
    const at = h.updated_at ?? now;
    // Ties break on the larger id, so the pick never depends on row order.
    const key = `${h.kind}:${h.id}`;
    if (at > purgedAt || (at === purgedAt && key > newest)) {
      purgedAt = at;
      owner = h.owner;
      newest = key;
    }
  }
  const mine = ownerSub !== null && owner === ownerSub;
  if (now - purgedAt < SLUG_UNMAP_SETTLE_MS) return "taken";
  if (mine || now - purgedAt >= SLUG_REUSE_COOLDOWN_MS) return "free";
  return "cooling";
}

/**
 * Frees a purged install's signup slug for a new create (cloud #108).
 * signups_live_slug is unique over non-failed signups, so the dead signup's
 * slug gains `~<signup_id>` in the create batch (a lost race rolls it back).
 * The install row's own unique keys are released by the provisioner's
 * reserve step, because the API never writes installs (layout test).
 */
export function releaseDeletedSignupSlug(
  env: Env,
  slug: string,
  now: number,
): D1PreparedStatement {
  return env.PLATFORM_DB.prepare(
    `UPDATE signups SET slug = slug || '~' || signup_id
WHERE slug = ?1 AND status <> 'failed'
  AND install_id IN (SELECT id FROM installs WHERE slug = ?1 AND state = 'deleted' AND updated_at <= ?2)`,
  ).bind(slug, now - SLUG_UNMAP_SETTLE_MS);
}

// R17 (4.9, 9A.8): admin_audit, hosted_audit and audit_refusals merged,
// ids `api:<n>`, `prov:<n>`, `agg:<n>`, order (at desc, source, id desc).

const AUDIT_SOURCES = {
  api: "api",
  provision: "prov",
  refusals: "agg",
} as const;
const AuditCursor = z.object({
  at: z.number(),
  source: z.enum(["api", "provision", "refusals"]),
  id: z.number().int(),
});

const AUDIT_UNION = `SELECT 'api' AS source, id, at, actor_kind, COALESCE(actor_label, '') AS actor_label, token_id, action, install_id, job_id, outcome, code, 1 AS count, detail FROM admin_audit
UNION ALL
SELECT 'provision', id, at, 'system', COALESCE(actor, 'provisioner'), NULL, action, install_id,
  CASE WHEN actor LIKE 'job:%' THEN substr(actor, 5) END,
  CASE WHEN action LIKE '%failed%' THEN 'error' ELSE 'ok' END, NULL, 1, detail FROM hosted_audit
UNION ALL
SELECT 'refusals', id, window_start, 'system', 'anonymous', NULL,
  CASE WHEN code = 'rate_limited' THEN 'rate_limited' ELSE bucket || '.refused' END,
  NULL, NULL, 'refused', code, count, json_object('bucket', bucket) FROM audit_refusals`;

type AuditRow = {
  source: AuditEntry["source"];
  id: number;
  at: number;
  actor_kind: string;
  actor_label: string;
  token_id: string | null;
  action: string;
  install_id: string | null;
  job_id: string | null;
  outcome: AuditEntry["outcome"];
  code: string | null;
  count: number;
  detail: string | null;
};

const EMAIL_FIELDS = ["email", "ownerEmail"] as const;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** What a hidden email actor label reads as (W5b's REDACTED_LABEL). */
export const HIDDEN_LABEL = "hidden";

const hidesPii = (p: Principal) =>
  p.kind === "test-admin" ||
  (p.kind === "token" && !p.scopes.includes("installs:pii"));

/** 4.9: an admin's or user's email label is hidden like a detail field. */
function labelFor(p: Principal, label: string): string {
  if (!hidesPii(p) || !EMAIL_RE.test(label)) return label;
  return label.toLowerCase() === p.email?.toLowerCase() ? label : HIDDEN_LABEL;
}

/** 9A.8: a token without installs:pii sees no email-valued detail field. */
function detailFor(
  p: Principal,
  raw: string | null,
): Record<string, unknown> | null {
  if (raw === null) return null;
  let d: Record<string, unknown>;
  try {
    const v = JSON.parse(raw);
    d = v && typeof v === "object" && !Array.isArray(v) ? v : { value: v };
  } catch {
    d = { value: raw };
  }
  if (hidesPii(p)) {
    for (const f of EMAIL_FIELDS) if (f in d) d[f] = null;
    // The token's own minting admin stays; another admin's email does not.
    if ("admin" in d && d.admin !== p.email) d.admin = null;
  }
  return d;
}

export async function queryAudit(a: HandlerArgs): Promise<RouteResult> {
  const p = a.principal;
  const query = q(a);
  const where: string[] = [];
  const binds: unknown[] = [];
  if (a.reach === "own") {
    // O: its own actor rows only.
    where.push("source = 'api' AND actor_kind = ? AND actor_label = ?");
    binds.push(p.kind, p.label);
  }
  if (query.installId) {
    where.push("install_id = ?");
    binds.push(query.installId);
  }
  if (query.action) {
    where.push("action = ?");
    binds.push(query.action);
  }
  if (query.actor) {
    const actor = String(query.actor);
    if (actor.startsWith("token:")) {
      where.push("token_id = ?");
      binds.push(actor.slice("token:".length));
    } else {
      // 9A.8: whether rows come back must not tell a token without
      // installs:pii that some other email is an audit actor.
      if (
        hidesPii(p) &&
        EMAIL_RE.test(actor) &&
        actor.toLowerCase() !== p.email?.toLowerCase()
      )
        throw new ApiError("forbidden");
      where.push("actor_label = ?");
      binds.push(actor);
    }
  }
  const tag = queryTag("R17", {
    installId: query.installId,
    action: query.action,
    actor: query.actor,
  });
  if (query.cursor) {
    const c = decodeCursor(String(query.cursor), AuditCursor, tag);
    where.push(
      "(at < ? OR (at = ? AND (source > ? OR (source = ? AND id < ?))))",
    );
    binds.push(c.at, c.at, c.source, c.source, c.id);
  }
  const n = pageLimit(a);
  const rows = (
    await a.env.PLATFORM_DB.prepare(
      `SELECT * FROM (${AUDIT_UNION})${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, source ASC, id DESC LIMIT ?`,
    )
      .bind(...binds, n + 1)
      .all<AuditRow>()
  ).results;
  const items: AuditEntry[] = rows
    .slice(0, n)
    .map((r) => ({
      id: `${AUDIT_SOURCES[r.source]}:${r.id}`,
      at: r.at,
      source: r.source,
      actor: {
        kind: PrincipalKindSchema.catch("system").parse(r.actor_kind),
        label: labelFor(p, r.actor_label),
      },
      action: r.action,
      installId: InstallIdSchema.safeParse(r.install_id).success
        ? r.install_id
        : null,
      jobId: JobIdSchema.safeParse(r.job_id).success ? r.job_id : null,
      outcome: r.outcome,
      code: r.code,
      count: r.count,
      detail: detailFor(p, r.detail),
    }))
    // W5b's R17 rule (9A.8): by value, so unlisted keys and embedded emails too.
    .map((e) => redactAuditEntry(e, p));
  const last = rows.length > n ? rows[n - 1] : undefined;
  return ok({
    items,
    nextCursor: last
      ? encodeCursor({ at: last.at, source: last.source, id: last.id }, tag)
      : null,
  });
}
