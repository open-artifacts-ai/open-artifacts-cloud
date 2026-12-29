import { googleEvidenceStrong, normalizeEmail } from "@oa/auth-core";
import { billingTiersOf } from "../billing-tiers.js";
import type { Env } from "../env.js";
import {
  isTestUser,
  paidMultiWorkspaceEnabled,
  stagingMultiWorkspaceEnabled,
} from "../facts.js";
import type { Principal } from "../principal.js";
import { liveClaim } from "../routes/create.js";
import { checkInviteClaimable } from "../routes/referrals.js";
import { stores } from "../routes/sharing-home.js";
import { admission } from "./gate.js";
import { everClaimedTrial } from "./paid-intents.js";

// Multi-workspace chooser lookup for signup.<app> (open-artifacts#5958,
// DoR dq3Yp4PywsnN2wrB v8 `choose`). Only authenticated signup users reach
// this endpoint; fail closed (404) unless SIGNUP_WORKSPACE_CHOOSER === "1".

export type SignupWorkspaceTier = "solo" | "team" | "business" | null;

export interface SignupWorkspace {
  installId: string;
  name: string;
  slug: string;
  host: string;
  status: "active" | "paused";
  owned: boolean;
  tier?: SignupWorkspaceTier;
}

type DbRow = {
  id: string;
  slug: string;
  app_host: string;
  serving_mode: string;
  tier: string | null;
};

/** Clean human display name from a workspace slug when no display name is stored in platform DB. */
export function workspaceDisplayName(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(" ");
}

// Ownership precedence matches routes/reads.ts: lifecycle owner_sub wins when
// present; historical self-serve signup owner_sub applies only when lifecycle
// owner_sub is absent. Suspended installs are never shown as paused.
const OWNED_WHERE_SQL = `WHERE COALESCE(
    l.owner_sub,
    (SELECT s.owner_sub FROM signups s
     WHERE s.install_id = i.id AND s.source = 'self-serve' AND s.status = 'ready'
     ORDER BY s.created_at DESC, s.signup_id DESC LIMIT 1)
  ) = ?1
  AND l.deleted_at IS NULL
  AND l.suspended_at IS NULL
  AND i.state IN ('active', 'upgrading')
  AND l.serving_mode IN ('serving', 'paused')`;

const OWNED_SQL = `SELECT i.id, i.slug, i.app_host, l.serving_mode, l.tier
FROM installs i
JOIN install_lifecycle l ON l.install_id = i.id
${OWNED_WHERE_SQL}
ORDER BY i.slug LIMIT 50`;

const OWNED_COUNT_SQL = `SELECT COUNT(*) AS n
FROM installs i
JOIN install_lifecycle l ON l.install_id = i.id
${OWNED_WHERE_SQL}`;

const MEMBER_SQL = `SELECT i.id, i.slug, i.app_host, l.serving_mode, l.tier
FROM member_index m
JOIN installs i ON i.id = m.install_id
JOIN install_lifecycle l ON l.install_id = i.id
WHERE m.store_hash = ?1
  AND m.status = 'active'
  AND l.deleted_at IS NULL
  AND l.suspended_at IS NULL
  AND i.state IN ('active', 'upgrading')
  AND l.serving_mode IN ('serving', 'paused')
ORDER BY i.slug LIMIT 50`;

const statusOf = (r: DbRow): "active" | "paused" =>
  r.serving_mode === "paused" ? "paused" : "active";

const normalizeWorkspaceTier = (
  tier: string | null | undefined,
): SignupWorkspaceTier =>
  tier === "solo" || tier === "team" || tier === "business" ? tier : null;

async function listSignupWorkspacesWithProvisionedTier(
  env: Env,
  p: Principal,
): Promise<{
  workspaces: SignupWorkspace[];
  provisioned: Map<string, string | null>;
}> {
  const byId = new Map<string, SignupWorkspace>();
  const provisioned = new Map<string, string | null>();

  if (p.sub) {
    const owned = await env.PLATFORM_DB.prepare(OWNED_SQL)
      .bind(p.sub)
      .all<DbRow>();
    for (const r of owned.results) {
      byId.set(r.id, {
        installId: r.id,
        name: workspaceDisplayName(r.slug),
        slug: r.slug,
        host: r.app_host,
        status: statusOf(r),
        owned: true,
      });
      provisioned.set(r.id, r.tier);
    }
  }

  // Only Google sessions carry Google mailbox evidence (hd / Gmail); never pass
  // non-Google identities through googleEvidenceStrong for email-based lookups.
  const email = p.email ? normalizeEmail(p.email) : null;
  if (
    p.authProvider === "google" &&
    p.emailVerified !== false &&
    email &&
    googleEvidenceStrong(email, true, p.hd)
  ) {
    const hashes = await stores(env, [email]).catch(() => null);
    if (hashes?.[0]) {
      const member = await env.PLATFORM_DB.prepare(MEMBER_SQL)
        .bind(hashes[0])
        .all<DbRow>();
      for (const r of member.results) {
        if (byId.has(r.id)) continue;
        byId.set(r.id, {
          installId: r.id,
          name: workspaceDisplayName(r.slug),
          slug: r.slug,
          host: r.app_host,
          status: statusOf(r),
          owned: false,
        });
        provisioned.set(r.id, r.tier);
      }
    }
  }

  const workspaces = [...byId.values()]
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "active" ? -1 : 1;
      if (a.owned !== b.owned) return a.owned ? -1 : 1;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    })
    .slice(0, 50);

  return { workspaces, provisioned };
}

/**
 * Lists every non-deleted, non-suspended active or paused workspace the
 * signed-in signup user owns or (for Google sessions with strong mailbox
 * evidence) actively belongs to via member_index.
 */
export async function listSignupWorkspaces(
  env: Env,
  p: Principal,
): Promise<SignupWorkspace[]> {
  return (await listSignupWorkspacesWithProvisionedTier(env, p)).workspaces;
}

async function countOwnedSignupWorkspaces(
  env: Env,
  sub: string,
): Promise<number> {
  const row = await env.PLATFORM_DB.prepare(OWNED_COUNT_SQL)
    .bind(sub)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function signupWorkspacesResponse(
  env: Env,
  p: Principal,
  inviteCode?: string | null,
): Promise<Response> {
  const paidMultiWorkspace = await paidMultiWorkspaceEnabled(env);
  const testUser = isTestUser(p, env);
  const skipClaimLimit =
    (stagingMultiWorkspaceEnabled(env) || paidMultiWorkspace) && !testUser;
  const [{ workspaces, provisioned }, hasClaim, adm, claimedTrial, ownedCount] =
    await Promise.all([
      listSignupWorkspacesWithProvisionedTier(env, p),
      p.sub && !skipClaimLimit ? liveClaim(env, p.sub) : Promise.resolve(false),
      admission(env, p),
      paidMultiWorkspace && p.sub
        ? everClaimedTrial(env, p.sub)
        : Promise.resolve(false),
      paidMultiWorkspace && p.sub
        ? countOwnedSignupWorkspaces(env, p.sub)
        : Promise.resolve(0),
    ]);
  let admitted = adm === "admitted";
  const code = (inviteCode ?? "").trim();
  if (
    !admitted &&
    adm === "not_invited" &&
    env.REFERRAL_INVITES === "1" &&
    code &&
    p.sub &&
    p.email
  ) {
    const check = await checkInviteClaimable(env.PLATFORM_DB, {
      code,
      inviteeSub: p.sub,
      inviteeEmail: p.email,
    });
    admitted = check.ok;
  }
  const canCreate = p.emailVerified !== false && admitted && !hasClaim;

  if (!paidMultiWorkspace) {
    return Response.json(
      { workspaces, canCreate },
      { headers: { "cache-control": "no-store" } },
    );
  }

  const tiers = await billingTiersOf(
    env,
    workspaces.map((w) => w.installId),
    provisioned,
  );
  const enriched: SignupWorkspace[] = workspaces.map((w) => ({
    ...w,
    tier: normalizeWorkspaceTier(tiers.get(w.installId)?.billingTier),
  }));
  const trialEligible = Boolean(p.sub) && !claimedTrial;
  return Response.json(
    { workspaces: enriched, canCreate, trialEligible, ownedCount },
    { headers: { "cache-control": "no-store" } },
  );
}
