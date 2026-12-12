import {
  ASSERTION_SKEW_MS,
  lookupInstall,
  verifyAssertion,
} from "@oa/broker-core";
import { GATE_INSTALL_HEADER } from "@oa/broker-core/gate-header";
import { ownerEmailOf } from "@oa/provision/names";
import { z } from "zod";
import { bump } from "../auth/counters.js";
import type { Env } from "../env.js";
import {
  createReferral,
  listReferrals,
  QUALIFY_EVENTS,
  qualifyReferral,
  type ReferralOwner,
  ReferralRefusal,
  revokeReferral,
} from "./referrals.js";

// An install's referral invites (open-artifacts-cloud #881, #862 slice 1b),
// platform side.
//
// Four gate routes (list, create and revoke from #881, qualify from #883) on the same trust path as members.ts and optouts.ts: the
// install reaches them only through dispatch's LoginGate, the install id is
// the gate's x-oa-gate-install, the body is signed with one of that install's
// registry keys, the nonce is stored per install, and a request with
// cf-connecting-ip is the plain 404. REFERRAL_INVITES must be "1".
//
// The body names no install and no owner: the owner's Google sub is looked up
// here (install_lifecycle.owner_sub, else the signup's), and an install
// without one (admin-created) answers 404 no_owner. The #863 handlers do the
// rest; their refusals come back as fixed { error } codes (REFERRAL_REFUSALS).

export const REFERRAL_GATE_LIST = "/referrals/list";
export const REFERRAL_GATE_CREATE = "/referrals/create";
export const REFERRAL_GATE_REVOKE = "/referrals/revoke";
/** The invitee's install reports a real first step (cloud #883). */
export const REFERRAL_GATE_QUALIFY = "/referrals/qualify";
export const REFERRAL_GATE_PATHS: ReadonlySet<string> = new Set([
  REFERRAL_GATE_LIST,
  REFERRAL_GATE_CREATE,
  REFERRAL_GATE_REVOKE,
  REFERRAL_GATE_QUALIFY,
]);
export const REFERRAL_GATE_MAX_BYTES = 2048;
export const INVITER_NAME_MAX = 80;
/** Revoke frees a slot, so create is bounded per install, not only by the 6. */
export const REFERRAL_CALLS_PER_MIN = 30;
export const REFERRAL_CALLS_PER_DAY = 300;
/** Qualify has its own budget, so publishes never eat list/create/revoke's. */
export const QUALIFY_CALLS_PER_MIN = 20;
export const QUALIFY_CALLS_PER_DAY = 200;
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
const NONCE_KEEP_MS = 10 * 60_000;
const INSTALL_ID = /^i[a-z0-9]{11}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const CODE = /^[A-Za-z0-9-]{1,64}$/;
/** Text only: no control characters (so no line breaks), no angle brackets. */
const NAME_TEXT = /^[^\p{Cc}<>]+$/u;

const signed = { ts: z.number().finite(), nonce: z.string().regex(NONCE) };
const inviterName = z
  .string()
  .transform((s) => s.trim())
  .pipe(z.string().min(1).max(INVITER_NAME_MAX).regex(NAME_TEXT));

const BODIES = {
  [REFERRAL_GATE_LIST]: z.strictObject(signed),
  [REFERRAL_GATE_CREATE]: z.strictObject({
    ...signed,
    email: z.string().max(320).nullable().optional(),
    inviterName,
  }),
  [REFERRAL_GATE_REVOKE]: z.strictObject({
    ...signed,
    code: z.string().regex(CODE),
  }),
  [REFERRAL_GATE_QUALIFY]: z.strictObject({
    ...signed,
    event: z.enum(QUALIFY_EVENTS),
  }),
} as const;

const noStore = { "cache-control": "no-store" };
const notFound = () =>
  new Response("Not found", { status: 404, headers: noStore });
const reply = (status: number, error: string) =>
  Response.json({ error }, { status, headers: noStore });
const ok = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: noStore });

async function bodyText(req: Request): Promise<string | null> {
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(type)) return null;
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= REFERRAL_GATE_MAX_BYTES))
    return null;
  try {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > REFERRAL_GATE_MAX_BYTES) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

type Row = {
  owner_sub: string | null;
  state: string;
  serving_mode: string | null;
  suspended_at: number | null;
  deleted_at: number | null;
};
// The owner address is read out only through ownerEmailOf (purged: "").
const ROW_SQL = `SELECT COALESCE(l.owner_sub, s.owner_sub) AS owner_sub,
  i.owner_email AS owner_email,
  i.state, l.serving_mode, l.suspended_at, l.deleted_at
FROM installs i JOIN install_lifecycle l ON l.install_id = i.id
LEFT JOIN signups s ON s.install_id = i.id
WHERE i.id = ?1`;

/** One referral gate request; every answer is a fixed code. */
export async function referralGate(
  req: Request,
  env: Env,
  now: number = Date.now(),
): Promise<Response> {
  if (req.headers.has("cf-connecting-ip")) return notFound();
  if (env.REFERRAL_INVITES !== "1") return reply(404, "not_found");
  const url = new URL(req.url);
  const path = url.pathname;
  if (
    req.method !== "POST" ||
    !REFERRAL_GATE_PATHS.has(path) ||
    url.search !== ""
  )
    return reply(404, "not_found");
  const install = req.headers.get(GATE_INSTALL_HEADER) ?? "";
  if (!INSTALL_ID.test(install)) return reply(404, "not_found");

  const text = await bodyText(req);
  if (text === null) return reply(400, "bad_body");
  const kid = req.headers.get("x-oa-kid") ?? "";
  const sig = req.headers.get("x-oa-sig") ?? "";
  if (!kid || !sig) return reply(401, "bad_signature");
  if (!env.BROKER_REGISTRY) return reply(503, "unavailable");
  const entry = await lookupInstall(env.BROKER_REGISTRY, install, now);
  if (!entry || !(await verifyAssertion(entry, path, kid, text, sig)))
    return reply(401, "bad_signature");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return reply(400, "bad_body");
  }
  const parsed = BODIES[path as keyof typeof BODIES].safeParse(raw);
  if (!parsed.success) return reply(400, "bad_body");
  const body = parsed.data;
  if (!(Math.abs(now - body.ts) <= ASSERTION_SKEW_MS))
    return reply(401, "bad_signature");

  const db = env.PLATFORM_DB;
  const seen = await db.batch([
    db
      .prepare("DELETE FROM login_change_nonces WHERE at < ?1")
      .bind(now - NONCE_KEEP_MS),
    db
      .prepare(
        "INSERT OR IGNORE INTO login_change_nonces (install_id, nonce, at) VALUES (?1, ?2, ?3)",
      )
      .bind(install, body.nonce, now),
  ]);
  if ((seen[1]?.meta.changes ?? 0) === 0) return reply(409, "replay");

  const row = await db.prepare(ROW_SQL).bind(install).first<Row>();
  if (
    !row ||
    row.state !== "active" ||
    row.serving_mode !== "serving" ||
    row.suspended_at !== null ||
    row.deleted_at !== null
  )
    return reply(403, "install_not_serving");
  const sub = row.owner_sub?.trim();
  if (!sub) return reply(404, "no_owner");

  const qualify = path === REFERRAL_GATE_QUALIFY;
  const bucket = qualify ? "referrals-qualify" : "referrals";
  if (
    (await bump(db, `${bucket}:min:${install}`, MIN_MS, now)) >
    (qualify ? QUALIFY_CALLS_PER_MIN : REFERRAL_CALLS_PER_MIN)
  )
    return reply(429, "rate_limited");
  if (
    (await bump(db, `${bucket}:day:${install}`, DAY_MS, now)) >
    (qualify ? QUALIFY_CALLS_PER_DAY : REFERRAL_CALLS_PER_DAY)
  )
    return reply(429, "rate_limited");

  type CreateBody = z.infer<(typeof BODIES)[typeof REFERRAL_GATE_CREATE]>;
  type RevokeBody = z.infer<(typeof BODIES)[typeof REFERRAL_GATE_REVOKE]>;
  type QualifyBody = z.infer<(typeof BODIES)[typeof REFERRAL_GATE_QUALIFY]>;
  const owner: ReferralOwner = {
    sub,
    email: ownerEmailOf(row as Parameters<typeof ownerEmailOf>[0]) ?? "",
    inviterName:
      path === REFERRAL_GATE_CREATE ? (body as CreateBody).inviterName : "",
    actor: "system:referral-gate",
    installId: install,
  };
  try {
    if (path === REFERRAL_GATE_LIST) return ok(await listReferrals(env, sub));
    if (path === REFERRAL_GATE_CREATE) {
      const email = (body as CreateBody).email ?? null;
      return ok(await createReferral(env, owner, email, now), 201);
    }
    if (qualify) {
      const { event } = body as QualifyBody;
      const r = await qualifyReferral(env, sub, event, now, {
        actor: owner.actor,
        installId: install,
      });
      return ok({ ok: true, result: r.result });
    }
    const { code } = body as RevokeBody;
    return ok(await revokeReferral(env, owner, code, now));
  } catch (e) {
    if (e instanceof ReferralRefusal) return reply(e.status, e.code);
    throw e;
  }
}
