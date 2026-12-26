import { googleEvidenceStrong, normalizeEmail } from "@oa/auth-core";
import { memberStoreHash } from "@oa/provision/member-hash";
import { ownerEmailOf } from "@oa/provision/names";
import { z } from "zod";
import { checkCsrf, checkOrigin } from "../auth/csrf.js";
import { signupPrincipal, signupSessionOf } from "../auth/signup-session.js";
import { readJsonBody } from "../body.js";
import type { Env } from "../env.js";
import { limitRoute } from "../limits.js";
import { isRefusal } from "../principal.js";
import { ADDRESS_RE } from "../signup/approval-email.js";

export const empty = (status: number) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });
export const json = (body: unknown) =>
  Response.json(body, { headers: { "cache-control": "no-store" } });
export const ACTIVE = `i.state IN ('active','upgrading') AND l.serving_mode='serving'
  AND l.suspended_at IS NULL AND l.deleted_at IS NULL`;
export const ACTIVE_HOME = `FROM sharing_home h
  JOIN member_index m ON h.store_hash=m.store_hash AND h.install_id=m.install_id
  JOIN installs i ON i.id=h.install_id
  JOIN install_lifecycle l ON i.id=l.install_id
  WHERE m.status='active' AND ${ACTIVE}`;

// The inner hash lives in the provisioner; the outer key never leaves this
// worker. An empty array checks only whether the platform rollout is on.
export async function stores(
  env: Env,
  addresses: string[],
): Promise<string[] | null> {
  const key = env.MEMBER_STORE_KEY;
  if (
    (env.OA_ENV !== "staging" && env.OA_ENV !== "prod") ||
    env.MEMBER_INDEX !== "1" ||
    !env.SHARING_EVIDENCE ||
    !key ||
    !env.BROKER_REGISTRY
  )
    return null;
  const hashes = await env.SHARING_EVIDENCE.hashes(addresses);
  if (
    !hashes ||
    hashes.length !== addresses.length ||
    hashes.some((h) => !/^[0-9a-f]{64}$/.test(h))
  )
    return null;
  return Promise.all(hashes.map((h) => memberStoreHash(key, h)));
}

const choice = z.strictObject({
  installId: z.string().regex(/^i[a-z0-9]{11}$/),
  generation: z.number().int().nonnegative(),
});
const confirm = choice.extend({
  appHost: z.string().max(253).optional(),
  email: z.string().max(320),
});

// A session on the existing home attests intent to move. The result is
// deliberately identical for an absent, mismatched and confirmed address.
// It grants nothing without a second, fresh platform proof on the PUT.
export async function approveMove(
  req: Request,
  env: Env,
  source: string,
  now: number,
) {
  const data = confirm.safeParse(await readJsonBody(req));
  if (!data.success || normalizeEmail(data.data.email) !== data.data.email)
    return empty(404);
  const { email, installId, generation } = data.data;
  const hashes = await stores(env, [email]);
  if (!hashes) return empty(404);
  await env.PLATFORM_DB.prepare(`UPDATE sharing_home SET move_to=?1, confirm_until_s=?2
     WHERE store_hash=?3 AND install_id=?4 AND generation=?5 AND install_id<>?1
     AND (?6 IS NULL OR EXISTS (SELECT 1 FROM installs WHERE id=?1 AND app_host=?6))`)
    .bind(
      installId,
      now + 300,
      hashes[0],
      source,
      generation,
      data.data.appHost ?? null,
    )
    .run();
  return empty(204);
}

type Candidate = { installId: string; appHost: string; owned: number };
async function candidates(env: Env, hash: string, email: string, sub: string) {
  const result =
    await env.PLATFORM_DB.prepare(`SELECT i.*, m.role AS membership, l.owner_sub AS ownerSub
    FROM member_index m JOIN installs i ON i.id=m.install_id
    JOIN install_lifecycle l ON i.id=l.install_id
    WHERE m.store_hash=?1 AND m.status='active' AND ${ACTIVE}
    ORDER BY i.app_host LIMIT 51`)
      .bind(hash)
      .all<
        Parameters<typeof ownerEmailOf>[0] & {
          id: string;
          app_host: string;
          membership: string;
          ownerSub: string | null;
        }
      >();
  if (result.results.length > 50) return [];
  // Only this projection may leave provisioning. The raw install row can
  // have a purged address and contains private operational metadata.
  // Keep every eligible workspace selectable (owned first, then member/admin).
  return result.results
    .map(
      (r): Candidate => ({
        installId: r.id,
        appHost: r.app_host,
        owned: Number(
          r.membership === "owner" &&
            ownerEmailOf(r)?.toLowerCase() === email &&
            (r.ownerSub === null || r.ownerSub === sub),
        ),
      }),
    )
    .sort(
      (a, b) =>
        b.owned - a.owned ||
        (a.appHost < b.appHost ? -1 : a.appHost > b.appHost ? 1 : 0),
    );
}

// Ordinary fresh sign-in can select the sole platform-verified owner.
// A tenant-supplied membership alone can never choose a home silently.
export async function registerOwner(
  env: Env,
  id: { sub: string; email: string; hd: string | null },
  now: number,
) {
  const email = normalizeEmail(id.email);
  if (!email || !googleEvidenceStrong(email, true, id.hd)) return;
  const hashes = await stores(env, [email]);
  if (!hashes) return;
  const owned = (await candidates(env, hashes[0], email, id.sub)).filter(
    (c) => c.owned === 1,
  );
  if (owned.length !== 1) return;
  await env.PLATFORM_DB.prepare(`INSERT INTO sharing_home(store_hash,install_id,generation,verified_s)
    VALUES(?1,?2,1,?3) ON CONFLICT(store_hash) DO NOTHING`)
    .bind(hashes[0], owned[0].installId, Math.floor(now / 1000))
    .run();
}

export async function sharingHome(req: Request, env: Env, nowMs: number) {
  if (!(await stores(env, []))) return empty(404);
  const url = new URL(req.url);
  if (
    url.href !== `https://signup.${env.APP_DOMAIN}/sharing/home` ||
    (req.method !== "GET" && req.method !== "PUT")
  )
    return empty(404);
  if (
    checkOrigin(req, env, "signup") ||
    (req.headers.has("sec-fetch-site") &&
      req.headers.get("sec-fetch-site") !== "same-origin")
  )
    return empty(403);
  const p = await signupPrincipal(req, env, nowMs);
  if (
    isRefusal(p) ||
    !p.email ||
    !p.sub ||
    p.authProvider !== "google" ||
    !googleEvidenceStrong(p.email, true, p.hd)
  )
    return empty(401);
  if (checkCsrf(req, env, p)) return empty(403);
  if (
    await limitRoute(
      env,
      req.method === "GET" ? "read" : "write",
      p,
      "sharing_home",
    )
  )
    return empty(429);
  // Only a session minted by signup's verified Google callback in the
  // last five minutes. Google auth_time is optional and may predate the proof.
  const session = await signupSessionOf(req, env, nowMs);
  if (
    !session ||
    session.row.created_at > nowMs ||
    nowMs - session.row.created_at > 300000
  )
    return empty(401);
  const email = normalizeEmail(p.email);
  if (!email) return empty(401);
  const hashes = await stores(env, [email]);
  if (!hashes) return empty(404);
  const hash = hashes[0];
  const options = await candidates(env, hash, email, p.sub);
  const db = env.PLATFORM_DB;
  const current = await db
    .prepare(
      "SELECT install_id AS installId,generation FROM sharing_home WHERE store_hash=?1",
    )
    .bind(hash)
    .first<{ installId: string; generation: number }>();
  if (req.method === "GET")
    return json({
      options,
      installId: current?.installId ?? null,
      generation: current?.generation ?? 0,
    });
  const data = choice.safeParse(await readJsonBody(req));
  if (!data.success) return empty(400);
  const { installId, generation } = data.data;
  if (!options.some((c) => c.installId === installId)) return empty(403);
  if (generation !== (current?.generation ?? 0)) return empty(409);
  if (current?.installId === installId) return empty(204);
  const now = Math.floor(nowMs / 1000);
  const result = await db
    .prepare(`INSERT INTO sharing_home(store_hash,install_id,generation,verified_s)
    SELECT ?1,?2,1,?3 WHERE (?4=0 OR EXISTS(SELECT 1 FROM sharing_home WHERE store_hash=?1))
    AND EXISTS (SELECT 1 FROM member_index m JOIN installs i ON m.install_id=i.id
    JOIN install_lifecycle l ON i.id=l.install_id WHERE m.store_hash=?1 AND i.id=?2 AND m.status='active' AND ${ACTIVE})
    ON CONFLICT(store_hash) DO UPDATE SET install_id=?2, generation=generation+1, verified_s=?3,
    move_to=NULL,confirm_until_s=NULL WHERE generation=?4 AND move_to=?2 AND confirm_until_s>?3`)
    .bind(hash, installId, now, generation)
    .run();
  if (!result.meta.changes) return empty(409);
  if (
    current &&
    env.WELCOME_FROM &&
    env.WELCOME_EMAIL &&
    ADDRESS_RE.test(email)
  ) {
    await env.WELCOME_EMAIL.send({
      from: env.WELCOME_FROM,
      to: email,
      subject: "Your Open Artifacts sharing home changed",
      text: "You confirmed a change to the workspace that receives your shared pages. If this was unexpected, contact support.",
    }).catch(() => {});
  }
  return empty(204);
}
