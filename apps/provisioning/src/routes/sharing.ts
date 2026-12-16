import { keyId, normalizeEmail } from "@oa/auth-core";
import {
  NOTES_PATH,
  parseSharing,
  REQUESTS_PATH,
  SHARING_MAX_BYTES,
  type ShareNote,
  sharingOrigin,
  verifySharing,
} from "@oa/auth-core/sharing";
import { lookupInstall } from "@oa/broker-core";
import { GATE_INSTALL_HEADER } from "@oa/broker-core/gate-header";
import { HOSTED_DOMAINS, isInstallId } from "@oa/provision/names";
import { z } from "zod";
import { hmac16, sha256Hex } from "../auth/crypto.js";
import { readJsonBody } from "../body.js";
import type { Env } from "../env.js";
import {
  ACTIVE,
  ACTIVE_HOME,
  approveMove,
  empty,
  json,
  stores,
} from "./sharing-home.js";

const ORIGIN = "https://sharing.oa.internal";
const HOME = "/xshare/v1/home";
const CAPABILITY = "/xshare/v1/home-capability";
const CONFIRM = "/xshare/v1/confirm-home";
const life = 30 * 24 * 3600;
const query = z.strictObject({
  grants: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{16}$/),
        issuer: z.string().max(261).refine(sharingOrigin),
        email: z
          .string()
          .max(320)
          .refine((s) => normalizeEmail(s) === s),
      }),
    )
    .min(1)
    .max(25),
});

// A private inbox filter. Knowledge of an email is insufficient: each
// answer also requires its exact grant and issuer, on the current home.
async function filterInbox(
  req: Request,
  env: Env,
  source: string,
  now: number,
) {
  const q = query.safeParse(await readJsonBody(req));
  if (!q.success) return empty(404);
  const { grants } = q.data;
  const hashes = await stores(
    env,
    grants.map((g) => g.email),
  );
  if (!hashes) return empty(404);
  const db = env.PLATFORM_DB;
  const statements = await Promise.all(
    grants.map(async (g, n) =>
      db
        .prepare(
          `SELECT 1 ${ACTIVE_HOME} AND h.install_id=?1 AND h.store_hash=?2
     AND EXISTS (SELECT 1 FROM sharing_route r JOIN installs a ON a.id=r.source
       WHERE a.id<>?1 AND a.app_host=?3 AND r.grant_hash=?4 AND r.store_hash=h.store_hash
       AND r.expires_s>?5)`,
        )
        .bind(source, hashes[n], g.issuer.slice(8), await sha256Hex(g.id), now),
    ),
  );
  const matches = await db.batch(statements);
  return json({ eligible: matches.map((m) => m.results.length === 1) });
}

type Install = {
  topology: string;
  id: string;
  app_host: string;
  broker_kid: string | null;
};
const INSTALL = `SELECT i.id,i.app_host,i.broker_kid,i.topology FROM installs i JOIN install_lifecycle l ON i.id=l.install_id WHERE ${ACTIVE}`;

async function registeredKey(
  env: Env,
  source: Install,
  kid: string,
  now: number,
) {
  if (!env.BROKER_REGISTRY || !source.broker_kid) return null;
  const entry = await lookupInstall(env.BROKER_REGISTRY, source.id, now * 1000);
  if (!entry || entry.origin !== `https://${source.app_host}`) return null;
  const x = entry.keys.find((k) => k.kid === kid)?.x;
  return x && (await keyId(x)) === kid ? x : null;
}

async function activeKey(
  env: Env,
  source: Install,
  kid: string,
  now: number,
  iat: number,
) {
  const x = await registeredKey(env, source, kid, now);
  if (!x) return null;
  const db = env.PLATFORM_DB;
  // Bootstrap from a trusted registry key only when the primary agrees.
  // Never update a retired or revoked record. Rotation caps the old key
  // in primary D1 independently of the KV propagation interval.
  if (source.broker_kid === kid)
    await db
      .prepare(`INSERT INTO sharing_key(install_id,kid,x,start_s,end_s)
    SELECT id,broker_kid,?3,?4,253402300799 FROM installs WHERE id=?1 AND broker_kid=?2
    ON CONFLICT(install_id,kid) DO NOTHING`)
      .bind(source.id, kid, x, now - 60)
      .run();
  const valid = await db
    .prepare(`SELECT 1 FROM sharing_key WHERE install_id=?1 AND kid=?2 AND x=?3
    AND revoked_s IS NULL AND start_s<=?4 AND end_s>?5`)
    .bind(source.id, kid, x, Math.min(now, iat), Math.max(now, iat))
    .first();
  return valid ? x : null;
}

async function currentHome(env: Env, hash: string) {
  return env.PLATFORM_DB.prepare(
    `SELECT i.id,i.app_host,i.topology ${ACTIVE_HOME} AND h.store_hash=?1`,
  )
    .bind(hash)
    .first<Install>();
}

// The admission query has no recipient lookup. Retries reuse their quota
// slot, cannot change the mailbox or sender, or undo a terminal revision.
async function admit(
  env: Env,
  source: string,
  n: ShareNote,
  hash: string,
  grant: string,
  now: number,
) {
  const sender = await hmac16(
    env.ADMIN_SESSION_KEY,
    `xshare-sender:${source}:${n.sender}`,
  );
  const domain = await hmac16(
    env.ADMIN_SESSION_KEY,
    `xshare-domain:${n.aud.split("@")[1]}`,
  );
  const result = await env.PLATFORM_DB.prepare(`INSERT INTO sharing_route
    (source,grant_hash,store_hash,sender_hash,domain_hash,created_s,rev,terminal,expires_s)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9
    WHERE EXISTS(SELECT 1 FROM sharing_route WHERE source=?1 AND grant_hash=?2)
    OR ((SELECT COUNT(*) FROM sharing_route WHERE source=?1 AND created_s>?10)<300
      AND (SELECT COUNT(*) FROM sharing_route WHERE source=?1 AND domain_hash=?5 AND created_s>?10)<100
      AND (SELECT COUNT(*) FROM sharing_route WHERE sender_hash=?4 AND created_s>?10)<60)
    ON CONFLICT(source,grant_hash) DO UPDATE SET rev=?7,terminal=?8,expires_s=?9
    WHERE store_hash=?3 AND sender_hash=?4 AND ((rev<?7 AND terminal=0) OR (rev=?7 AND terminal=?8))`)
    .bind(
      source,
      grant,
      hash,
      sender,
      domain,
      now,
      n.rev,
      n.event === "revoke" ? 1 : 0,
      now + life,
      now - 3600,
    )
    .run();
  return result.meta.changes === 1;
}

// This handler can only be reached on the platform's binding. The ordinary
// HTTP entrypoint never mounts it, and LoginGate refuses every /xshare path.
export async function authorizeSharing(
  req: Request,
  env: Env,
  now = Math.floor(Date.now() / 1000),
): Promise<Response> {
  try {
    const path = new URL(req.url).pathname;
    const sourceId = req.headers.get(GATE_INSTALL_HEADER);
    if (
      !sourceId ||
      !isInstallId(sourceId) ||
      req.headers.has("cf-connecting-ip") ||
      req.url !== ORIGIN + path ||
      req.method !== "POST" ||
      req.headers.get("content-type") !== "application/json" ||
      ![NOTES_PATH, REQUESTS_PATH, HOME, CONFIRM, CAPABILITY].includes(path) ||
      !(await stores(env, []))
    )
      return empty(404);
    const db = env.PLATFORM_DB;
    // Dispatch only. Neither tenant gate forwards this path. Discovery is
    // read-only: the current key may be new, but never retired or revoked.
    if (path === CAPABILITY) {
      if (env.APP_DOMAIN !== HOSTED_DOMAINS[env.OA_ENV].app) return empty(404);
      const owner = await db
        .prepare(`${INSTALL} AND i.id=?1 AND NOT EXISTS (
          SELECT 1 FROM sharing_key k WHERE k.install_id=i.id AND k.kid=i.broker_kid
          AND (k.revoked_s IS NOT NULL OR k.start_s>?2 OR k.end_s<=?2))`)
        .bind(sourceId, now)
        .first<Install>();
      return empty(
        owner?.broker_kid &&
          (await registeredKey(env, owner, owner.broker_kid, now))
          ? 204
          : 404,
      );
    }
    const source = await db
      .prepare(`${INSTALL} AND i.id=?1`)
      .bind(sourceId)
      .first<Install>();
    if (!source) return empty(404);
    if (path === HOME) return await filterInbox(req, env, sourceId, now);
    if (path === CONFIRM) return await approveMove(req, env, sourceId, now);
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > SHARING_MAX_BYTES) return empty(404);
    const p = parseSharing(bytes);
    if (
      !p ||
      p.iss !== `https://${source.app_host}` ||
      (path === NOTES_PATH) !== (p.type === "ShareNote")
    )
      return empty(404);
    const delivery = req.headers.get("x-oa-delivery") === "1";
    if (delivery && path !== NOTES_PATH) return empty(404);
    const x = await activeKey(env, source, p.kid, now, p.iat);
    if (!x) return empty(404);
    const digest = await sha256Hex(new TextDecoder().decode(bytes));
    const note = p.type === "ShareNote";
    const grant = await sha256Hex(p.grant);
    const hashes = await stores(env, note ? [p.aud, p.sender] : [p.subject]);
    if (!hashes) return empty(404);
    const hash = hashes[0];
    const verified = await verifySharing(bytes, {
      path,
      audience: p.aud,
      issuer: `https://${source.app_host}`,
      now,
      vouch: {
        key: async () => x,
        // No address/home lookups at all before a note's 202.
        home: async () =>
          note && !delivery
            ? false
            : (await currentHome(env, note ? hashes[1] : hash))?.id ===
              sourceId,
      },
      claim: async (_issuer, nonce, expires) => {
        const result = delivery
          ? await db
              .prepare(`UPDATE sharing_seen SET pending_digest=NULL WHERE install_id=?1
            AND nonce=?2 AND pending_digest=?3 AND expires_s>=?4`)
              .bind(sourceId, nonce, digest, now)
              .run()
          : await db
              .prepare(`INSERT INTO sharing_seen(install_id,nonce,expires_s,pending_digest)
            VALUES(?1,?2,?3,?4) ON CONFLICT(install_id,nonce) DO NOTHING`)
              .bind(sourceId, nonce, expires, note ? digest : null)
              .run();
        return result.meta.changes === 1;
      },
    });
    if (!verified) return empty(404);
    if (note && !delivery)
      return empty(
        (await admit(env, sourceId, p, hash, grant, now)) ? 202 : 429,
      );
    const target = note
      ? await currentHome(env, hash)
      : await db
          .prepare(`${INSTALL} AND i.app_host=?1`)
          .bind(p.aud.slice(8))
          .first<Install>();
    if (!target || target.id === sourceId || !isInstallId(target.id))
      return empty(404);
    const destination = `https://${target.app_host}`;
    if (!sharingOrigin(destination) || (!note && p.aud !== destination))
      return empty(404);
    const active = await db
      .prepare(`SELECT 1 FROM sharing_route WHERE source=?1 AND grant_hash=?2
       AND store_hash=?3 AND rev=?4 AND terminal=?5 AND expires_s>?6`)
      .bind(
        note ? sourceId : target.id,
        grant,
        hash,
        p.rev,
        note && p.event === "revoke" ? 1 : 0,
        now,
      )
      .first();
    if (!active) return empty(404);
    // Private result for SharingGate, never passed back to the caller.
    return json({
      installId: target.id,
      ...(target.topology === "shared" ? { topology: "shared" } : {}),
      op: note ? "note" : p.op,
      proof: {
        source: p.iss,
        destination,
        x,
        home: verified.verifiedHome,
        digest,
        expires: now + 60,
      },
    });
  } catch {
    return empty(503);
  }
}

export async function sweepSharing(env: Env, nowMs: number) {
  if (!(await stores(env, []))) return;
  const db = env.PLATFORM_DB;
  const now = Math.floor(nowMs / 1000);
  await db.batch([
    db.prepare("DELETE FROM sharing_seen WHERE expires_s < ?1").bind(now),
    db.prepare("DELETE FROM sharing_route WHERE expires_s < ?1").bind(now),
  ]);
}
