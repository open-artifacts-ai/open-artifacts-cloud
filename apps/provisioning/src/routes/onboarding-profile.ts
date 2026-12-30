import {
  ASSERTION_SKEW_MS,
  lookupInstall,
  verifyAssertion,
} from "@oa/broker-core";
import { GATE_INSTALL_HEADER } from "@oa/broker-core/gate-header";
import {
  ONBOARDING_COMPANY_SIZES,
  ONBOARDING_PRIMARY_ROLES,
  ONBOARDING_USE_CASES,
} from "@oa/provision/onboarding-profile";
import { z } from "zod";
import { bump } from "../auth/counters.js";
import type { Env } from "../env.js";

// Workspace owner Screen 2 onboarding profile sync (cloud #1192, oa #6109).
//
// POST /onboarding/profile is a gate route on the same trust path as
// members.ts and referral-gate.ts: the install reaches it only through
// dispatch's LoginGate (LOGIN binding, LoginChangeGate entrypoint), the
// install id comes strictly from x-oa-gate-install, the body is signed with
// one of that install's registry keys, the nonce is stored per install in
// login_change_nonces, and any request carrying cf-connecting-ip gets a plain
// 404. Never logs or echoes PII.

export const ONBOARDING_PROFILE_PATH = "/onboarding/profile";
export const ONBOARDING_PROFILE_MAX_BYTES = 1024;
export const ONBOARDING_CALLS_PER_MIN = 30;
export const ONBOARDING_CALLS_PER_DAY = 200;

const MIN_MS = 60_000;
const DAY_MS = 86_400_000;
const NONCE_KEEP_MS = 10 * 60_000;
const INSTALL_ID = /^i[a-z0-9]{11}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;

export const OnboardingProfileBodySchema = z
  .strictObject({
    ts: z.number().finite(),
    nonce: z.string().regex(NONCE),
    use_case: z.enum(ONBOARDING_USE_CASES).nullable().optional(),
    primary_role: z.enum(ONBOARDING_PRIMARY_ROLES).nullable().optional(),
    company_size: z.enum(ONBOARDING_COMPANY_SIZES).nullable().optional(),
  })
  .refine(
    (b) =>
      b.use_case !== undefined ||
      b.primary_role !== undefined ||
      b.company_size !== undefined,
    { message: "at least one onboarding profile field is required" },
  );
export type OnboardingProfileBody = z.infer<typeof OnboardingProfileBodySchema>;

const noStore = { "cache-control": "no-store" };
const notFound = () =>
  new Response("Not found", { status: 404, headers: noStore });
const reply = (status: number, error: string) =>
  Response.json({ error }, { status, headers: noStore });

type BodyRead =
  | { ok: true; text: string }
  | { ok: false; status: 400 | 413 | 415; error: string };

async function readBoundedJsonText(req: Request): Promise<BodyRead> {
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(type)) {
    await req.body?.cancel();
    return { ok: false, status: 415, error: "unsupported_media_type" };
  }
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (!Number.isFinite(n) || n < 0) {
      await req.body?.cancel();
      return { ok: false, status: 400, error: "invalid_input" };
    }
    if (n > ONBOARDING_PROFILE_MAX_BYTES) {
      await req.body?.cancel();
      return { ok: false, status: 413, error: "payload_too_large" };
    }
  }
  if (!req.body) return { ok: false, status: 400, error: "invalid_input" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > ONBOARDING_PROFILE_MAX_BYTES) {
        await reader.cancel();
        return { ok: false, status: 413, error: "payload_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: "invalid_input" };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true }).decode(merged),
    };
  } catch {
    return { ok: false, status: 400, error: "invalid_input" };
  }
}

const LIVE_INSTALL_SQL = `SELECT 1 AS ok
FROM installs i
JOIN install_lifecycle l ON l.install_id = i.id
WHERE i.id = ?1 AND i.state <> 'deleted' AND l.deleted_at IS NULL`;

const UPSERT_PROFILE_SQL = `INSERT INTO install_onboarding_profile (
  install_id,
  use_case,
  primary_role,
  company_size,
  use_case_updated_at,
  primary_role_updated_at,
  company_size_updated_at,
  updated_at
)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
WHERE EXISTS (
  SELECT 1
  FROM installs i
  JOIN install_lifecycle l ON l.install_id = i.id
  WHERE i.id = ?1 AND i.state <> 'deleted' AND l.deleted_at IS NULL
)
ON CONFLICT (install_id) DO UPDATE SET
  use_case = CASE
    WHEN ?9 = 1 AND (install_onboarding_profile.use_case_updated_at IS NULL OR ?8 >= install_onboarding_profile.use_case_updated_at)
      THEN excluded.use_case
    ELSE install_onboarding_profile.use_case
  END,
  use_case_updated_at = CASE
    WHEN ?9 = 1 AND (install_onboarding_profile.use_case_updated_at IS NULL OR ?8 >= install_onboarding_profile.use_case_updated_at)
      THEN excluded.use_case_updated_at
    ELSE install_onboarding_profile.use_case_updated_at
  END,
  primary_role = CASE
    WHEN ?10 = 1 AND (install_onboarding_profile.primary_role_updated_at IS NULL OR ?8 >= install_onboarding_profile.primary_role_updated_at)
      THEN excluded.primary_role
    ELSE install_onboarding_profile.primary_role
  END,
  primary_role_updated_at = CASE
    WHEN ?10 = 1 AND (install_onboarding_profile.primary_role_updated_at IS NULL OR ?8 >= install_onboarding_profile.primary_role_updated_at)
      THEN excluded.primary_role_updated_at
    ELSE install_onboarding_profile.primary_role_updated_at
  END,
  company_size = CASE
    WHEN ?11 = 1 AND (install_onboarding_profile.company_size_updated_at IS NULL OR ?8 >= install_onboarding_profile.company_size_updated_at)
      THEN excluded.company_size
    ELSE install_onboarding_profile.company_size
  END,
  company_size_updated_at = CASE
    WHEN ?11 = 1 AND (install_onboarding_profile.company_size_updated_at IS NULL OR ?8 >= install_onboarding_profile.company_size_updated_at)
      THEN excluded.company_size_updated_at
    ELSE install_onboarding_profile.company_size_updated_at
  END,
  updated_at = MAX(install_onboarding_profile.updated_at, excluded.updated_at)
RETURNING install_id`;

/** One signed onboarding-profile sync request; every answer is a fixed code. */
export async function onboardingProfileSync(
  req: Request,
  env: Env,
  now: number = Date.now(),
): Promise<Response> {
  if (req.headers.has("cf-connecting-ip")) return notFound();
  const url = new URL(req.url);
  if (
    req.method !== "POST" ||
    url.pathname !== ONBOARDING_PROFILE_PATH ||
    url.search !== ""
  )
    return notFound();
  const install = req.headers.get(GATE_INSTALL_HEADER) ?? "";
  if (!INSTALL_ID.test(install)) return notFound();

  const read = await readBoundedJsonText(req);
  if (!read.ok) return reply(read.status, read.error);
  const text = read.text;

  const kid = req.headers.get("x-oa-kid") ?? "";
  const sig = req.headers.get("x-oa-sig") ?? "";
  if (!kid || !sig) return reply(401, "bad_signature");
  if (!env.BROKER_REGISTRY) return reply(503, "unavailable");
  const entry = await lookupInstall(env.BROKER_REGISTRY, install, now);
  if (
    !entry ||
    !(await verifyAssertion(entry, ONBOARDING_PROFILE_PATH, kid, text, sig))
  )
    return reply(401, "bad_signature");

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return reply(400, "invalid_input");
  }
  const parsed = OnboardingProfileBodySchema.safeParse(raw);
  if (!parsed.success) return reply(400, "invalid_input");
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

  const live = await db
    .prepare(LIVE_INSTALL_SQL)
    .bind(install)
    .first<{ ok: number }>();
  if (!live) return reply(404, "install_not_found");

  if (
    (await bump(db, `onboarding-profile:min:${install}`, MIN_MS, now)) >
    ONBOARDING_CALLS_PER_MIN
  )
    return reply(429, "rate_limited");
  if (
    (await bump(db, `onboarding-profile:day:${install}`, DAY_MS, now)) >
    ONBOARDING_CALLS_PER_DAY
  )
    return reply(429, "rate_limited");

  const rawObj = raw as Record<string, unknown>;
  const hasUseCase = Object.hasOwn(rawObj, "use_case") ? 1 : 0;
  const hasPrimaryRole = Object.hasOwn(rawObj, "primary_role") ? 1 : 0;
  const hasCompanySize = Object.hasOwn(rawObj, "company_size") ? 1 : 0;
  const eventTs = Math.floor(body.ts);

  const committed = await db
    .prepare(UPSERT_PROFILE_SQL)
    .bind(
      install,
      body.use_case ?? null,
      body.primary_role ?? null,
      body.company_size ?? null,
      hasUseCase ? eventTs : null,
      hasPrimaryRole ? eventTs : null,
      hasCompanySize ? eventTs : null,
      eventTs,
      hasUseCase,
      hasPrimaryRole,
      hasCompanySize,
    )
    .first<{ install_id: string }>();
  if (!committed) return reply(404, "install_not_found");

  return Response.json({ ok: true }, { status: 200, headers: noStore });
}
