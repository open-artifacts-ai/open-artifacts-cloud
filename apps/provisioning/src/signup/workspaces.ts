import { googleEvidenceStrong, normalizeEmail } from "@oa/auth-core";
import type { Env } from "../env.js";
import type { Principal } from "../principal.js";
import { stores } from "../routes/sharing-home.js";

// Multi-workspace chooser lookup for signup.<app> (open-artifacts#5958,
// DoR dq3Yp4PywsnN2wrB v8 `choose`). Only authenticated signup users reach
// this endpoint; fail closed (404) unless SIGNUP_WORKSPACE_CHOOSER === "1".

export interface SignupWorkspace {
  installId: string;
  name: string;
  slug: string;
  host: string;
  status: "active" | "paused";
  owned: boolean;
}

type DbRow = {
  id: string;
  slug: string;
  app_host: string;
  serving_mode: string;
  suspended_at: number | null;
};

/** Clean human display name from a workspace slug when no display name is stored in platform DB. */
export function workspaceDisplayName(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(" ");
}

const OWNED_SQL = `SELECT i.id, i.slug, i.app_host, l.serving_mode, l.suspended_at
FROM installs i
JOIN install_lifecycle l ON l.install_id = i.id
WHERE (
    l.owner_sub = ?1
    OR EXISTS (
      SELECT 1 FROM signups s
      WHERE s.install_id = i.id AND s.source = 'self-serve' AND s.owner_sub = ?1 AND s.status = 'ready'
    )
  )
  AND l.deleted_at IS NULL
  AND i.state IN ('active', 'upgrading')
  AND l.serving_mode IN ('serving', 'paused')
ORDER BY i.slug LIMIT 50`;

const MEMBER_SQL = `SELECT i.id, i.slug, i.app_host, l.serving_mode, l.suspended_at
FROM member_index m
JOIN installs i ON i.id = m.install_id
JOIN install_lifecycle l ON l.install_id = i.id
WHERE m.store_hash = ?1
  AND m.status = 'active'
  AND l.deleted_at IS NULL
  AND i.state IN ('active', 'upgrading')
  AND l.serving_mode IN ('serving', 'paused')
ORDER BY i.slug LIMIT 50`;

const statusOf = (r: DbRow): "active" | "paused" =>
  r.serving_mode === "paused" || r.suspended_at !== null ? "paused" : "active";

/**
 * Lists every non-deleted active or paused workspace the signed-in signup user
 * owns or actively belongs to (via member_index when enabled).
 */
export async function listSignupWorkspaces(
  env: Env,
  p: Principal,
): Promise<SignupWorkspace[]> {
  const byId = new Map<string, SignupWorkspace>();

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
    }
  }

  const email = p.email ? normalizeEmail(p.email) : null;
  if (email && googleEvidenceStrong(email, true, p.hd)) {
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
      }
    }
  }

  return [...byId.values()]
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "active" ? -1 : 1;
      if (a.owned !== b.owned) return a.owned ? -1 : 1;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    })
    .slice(0, 50);
}

export async function signupWorkspacesResponse(
  env: Env,
  p: Principal,
): Promise<Response> {
  const workspaces = await listSignupWorkspaces(env, p);
  return Response.json(
    { workspaces },
    { headers: { "cache-control": "no-store" } },
  );
}
