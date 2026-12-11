import {
  ASSERTION_SKEW_MS,
  lookupInstall,
  verifyAssertion,
} from "@oa/broker-core";
import { GATE_INSTALL_HEADER } from "@oa/broker-core/gate-header";
import { memberStoreHash } from "@oa/provision/member-hash";
import { z } from "zod";
import { bump } from "../auth/counters.js";
import type { Env } from "../env.js";

// The member index (open-artifacts-cloud#849 Slice 3), platform side.
//
// POST /members/sync is a gate route, on the same trust path as optouts.ts and
// login-change.ts: the install reaches it only through dispatch's LoginGate,
// the install id is the gate's x-oa-gate-install, the body is signed with one
// of that install's registry keys, the nonce is stored per install, and a
// request with cf-connecting-ip is the plain 404. MEMBER_INDEX must be "1".
//
// The platform never receives an address. The install sends h1 =
// HMAC(MEMBER_HASH_KEY, "oa-member-v1:" + normalized address); this route
// stores h2 = HMAC(MEMBER_STORE_KEY, "member-store:" + h1) only. A row's
// install_id is the gate's, never a body value.
//
// The index is a pointer, never authority: the install runs its own admission
// on every call. MemberLookup (the entrypoint in index.ts) is the only reader.
//
// The wire schema below is a local copy of the one in
// @oa/provisioning-contract (members.ts) until the pin bump.

export const MEMBER_SYNC_PATH = "/members/sync";
export const MEMBER_PATHS: ReadonlySet<string> = new Set([MEMBER_SYNC_PATH]);
export const MEMBER_SYNC_MAX_ENTRIES = 60;
export const MEMBER_SYNC_MAX_BYTES = 7680;
export const SYNCS_PER_MIN = 120;
export const SYNCS_PER_DAY = 3000;
export const LOOKUP_LIMIT = 50;
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
const NONCE_KEEP_MS = 10 * 60_000;
const INSTALL_ID = /^i[a-z0-9]{11}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const H1 = /^[0-9a-f]{64}$/;
const GEN = /^[0-9a-f]{16}$/;

const h1 = z.string().regex(H1);
export const MemberSyncBodySchema = z
  .strictObject({
    ts: z.number().finite(),
    nonce: z.string().regex(NONCE),
    mode: z.enum(["delta", "full"]),
    gen: z.string().regex(GEN).nullable(),
    page: z.number().int().min(0).nullable(),
    last: z.boolean().nullable(),
    methods: z
      .array(z.enum(["google", "email"]))
      .max(2)
      .refine((m) => new Set(m).size === m.length),
    upserts: z.array(
      z.strictObject({
        h1,
        role: z.enum(["owner", "admin", "member"]),
        status: z.enum(["active", "suspended", "restricted"]),
      }),
    ),
    removes: z.array(h1),
  })
  .superRefine((b, ctx) => {
    const bad = () => ctx.addIssue({ code: "custom", message: "shape" });
    if (b.upserts.length + b.removes.length > MEMBER_SYNC_MAX_ENTRIES) bad();
    if (b.mode === "delta") {
      if (b.gen !== null || b.page !== null || b.last !== null) bad();
    } else {
      if (b.gen === null || b.page === null || b.last === null) bad();
      if (b.removes.length > 0) bad();
    }
    const all = [...b.upserts.map((u) => u.h1), ...b.removes];
    if (new Set(all).size !== all.length) bad();
  });
export type MemberSyncBody = z.infer<typeof MemberSyncBodySchema>;

const noStore = { "cache-control": "no-store" };
const notFound = () =>
  new Response("Not found", { status: 404, headers: noStore });
const reply = (status: number, error: string) =>
  Response.json({ error }, { status, headers: noStore });

async function bodyText(req: Request): Promise<string | null> {
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(type)) return null;
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MEMBER_SYNC_MAX_BYTES))
    return null;
  try {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MEMBER_SYNC_MAX_BYTES) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

function parseBody(text: string): MemberSyncBody | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  const r = MemberSyncBodySchema.safeParse(v);
  return r.success ? r.data : null;
}

type Row = {
  state: string;
  serving_mode: string;
  suspended_at: number | null;
  deleted_at: number | null;
};
const ROW_SQL = `SELECT i.state, l.serving_mode, l.suspended_at, l.deleted_at
FROM installs i JOIN install_lifecycle l ON l.install_id = i.id WHERE i.id = ?1`;

/** One member-sync request; every answer is a fixed code. */
export async function memberSync(
  req: Request,
  env: Env,
  now: number = Date.now(),
): Promise<Response> {
  if (req.headers.has("cf-connecting-ip")) return notFound();
  if (env.MEMBER_INDEX !== "1") return notFound();
  const url = new URL(req.url);
  if (
    req.method !== "POST" ||
    url.pathname !== MEMBER_SYNC_PATH ||
    url.search !== ""
  )
    return notFound();
  const install = req.headers.get(GATE_INSTALL_HEADER) ?? "";
  if (!INSTALL_ID.test(install)) return notFound();

  const text = await bodyText(req);
  if (text === null) return reply(400, "bad_body");
  const kid = req.headers.get("x-oa-kid") ?? "";
  const sig = req.headers.get("x-oa-sig") ?? "";
  if (!kid || !sig) return reply(401, "bad_signature");
  if (!env.BROKER_REGISTRY || !env.MEMBER_STORE_KEY)
    return reply(503, "unavailable");
  const entry = await lookupInstall(env.BROKER_REGISTRY, install, now);
  if (!entry || !(await verifyAssertion(entry, url.pathname, kid, text, sig)))
    return reply(401, "bad_signature");
  const body = parseBody(text);
  if (!body) return reply(400, "bad_body");
  if (!(Math.abs(now - body.ts) <= ASSERTION_SKEW_MS))
    return reply(401, "bad_signature");

  const seen = await env.PLATFORM_DB.batch([
    env.PLATFORM_DB.prepare(
      "DELETE FROM login_change_nonces WHERE at < ?1",
    ).bind(now - NONCE_KEEP_MS),
    env.PLATFORM_DB.prepare(
      "INSERT OR IGNORE INTO login_change_nonces (install_id, nonce, at) VALUES (?1, ?2, ?3)",
    ).bind(install, body.nonce, now),
  ]);
  if ((seen[1]?.meta.changes ?? 0) === 0) return reply(409, "replay");

  const row = await env.PLATFORM_DB.prepare(ROW_SQL).bind(install).first<Row>();
  if (
    !row ||
    row.state !== "active" ||
    row.serving_mode !== "serving" ||
    row.suspended_at !== null ||
    row.deleted_at !== null
  )
    return reply(403, "install_not_serving");

  if (
    (await bump(env.PLATFORM_DB, `members:min:${install}`, MIN_MS, now)) >
    SYNCS_PER_MIN
  )
    return reply(429, "rate_limited");
  if (
    (await bump(env.PLATFORM_DB, `members:day:${install}`, DAY_MS, now)) >
    SYNCS_PER_DAY
  )
    return reply(429, "rate_limited");

  const db = env.PLATFORM_DB;
  const store = (h: string) =>
    memberStoreHash(env.MEMBER_STORE_KEY as string, h);
  const upsertSql = db.prepare(
    `INSERT INTO member_index (store_hash, install_id, role, status, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5)
ON CONFLICT (store_hash, install_id) DO UPDATE SET role = excluded.role, status = excluded.status, updated_at = excluded.updated_at`,
  );
  const methods = JSON.stringify(body.methods);
  const upserts = await Promise.all(
    body.upserts.map(async (u) =>
      upsertSql.bind(await store(u.h1), install, u.role, u.status, now),
    ),
  );

  if (body.mode === "delta") {
    const removes = await Promise.all(
      body.removes.map(async (r) =>
        db
          .prepare(
            "DELETE FROM member_index WHERE store_hash = ?1 AND install_id = ?2",
          )
          .bind(await store(r), install),
      ),
    );
    await db.batch([
      db
        .prepare(
          `INSERT INTO member_index_installs (install_id, methods, updated_at) VALUES (?1, ?2, ?3)
ON CONFLICT (install_id) DO UPDATE SET methods = excluded.methods, updated_at = excluded.updated_at`,
        )
        .bind(install, methods, now),
      ...upserts,
      ...removes,
    ]);
    return Response.json(
      { ok: true, applied: body.upserts.length + body.removes.length },
      { headers: noStore },
    );
  }

  // Full sync: page 0 opens a generation; page n needs next_page = n.
  const gen = body.gen as string;
  const page = body.page as number;
  const last = body.last as boolean;
  const state = await db
    .prepare(
      "SELECT gen, next_page, started_at FROM member_index_installs WHERE install_id = ?1",
    )
    .bind(install)
    .first<{
      gen: string | null;
      next_page: number | null;
      started_at: number | null;
    }>();
  let startedAt = now;
  if (page > 0) {
    if (
      !state ||
      state.gen !== gen ||
      state.next_page !== page ||
      state.started_at === null
    )
      return reply(409, "sync_out_of_order");
    startedAt = state.started_at;
  }
  const progress =
    page === 0
      ? db
          .prepare(
            `INSERT INTO member_index_installs (install_id, methods, gen, next_page, started_at, completed_at, updated_at)
VALUES (?1, ?2, ?3, 1, ?4, NULL, ?4)
ON CONFLICT (install_id) DO UPDATE SET methods = excluded.methods, gen = excluded.gen, next_page = 1,
  started_at = excluded.started_at, completed_at = NULL, updated_at = excluded.updated_at`,
          )
          .bind(install, methods, gen, now)
      : db
          .prepare(
            `UPDATE member_index_installs SET methods = ?2, next_page = next_page + 1, updated_at = ?3
WHERE install_id = ?1 AND gen = ?4 AND next_page = ?5`,
          )
          .bind(install, methods, now, gen, page);
  const tail = last
    ? [
        db
          .prepare(
            "DELETE FROM member_index WHERE install_id = ?1 AND updated_at < ?2",
          )
          .bind(install, startedAt),
        db
          .prepare(
            "UPDATE member_index_installs SET completed_at = ?2, next_page = NULL, updated_at = ?2 WHERE install_id = ?1 AND gen = ?3",
          )
          .bind(install, now, gen),
      ]
    : [];
  const out = await db.batch([progress, ...upserts, ...tail]);
  // A concurrent page 1 lost the compare-and-set: nothing it wrote is valid.
  if (page > 0 && (out[0]?.meta.changes ?? 0) === 0)
    return reply(409, "sync_out_of_order");
  return Response.json({ ok: true, page, done: last }, { headers: noStore });
}

export interface MemberHit {
  installId: string;
  role: "owner" | "admin" | "member";
  slug: string;
  appHost: string;
  methods: string[];
}

const LOOKUP_SQL = `SELECT m.install_id, m.role, i.slug, i.app_host, mi.methods
FROM member_index m
JOIN installs i ON i.id = m.install_id
JOIN install_lifecycle l ON l.install_id = i.id
JOIN member_index_installs mi ON mi.install_id = m.install_id
WHERE m.store_hash = ?1 AND m.status = 'active'
  AND i.state IN ('active', 'upgrading')
  AND l.serving_mode = 'serving' AND l.suspended_at IS NULL AND l.deleted_at IS NULL
ORDER BY i.slug LIMIT ${LOOKUP_LIMIT}`;

/** The workspaces an h1 is an active member of; [] when the index is off. Never logs h1. */
export async function lookupMembers(
  env: Env,
  h1In: string,
): Promise<MemberHit[]> {
  if (env.MEMBER_INDEX !== "1" || !env.MEMBER_STORE_KEY) return [];
  if (typeof h1In !== "string" || !H1.test(h1In)) return [];
  const h2 = await memberStoreHash(env.MEMBER_STORE_KEY, h1In);
  const rs = await env.PLATFORM_DB.prepare(LOOKUP_SQL).bind(h2).all<{
    install_id: string;
    role: MemberHit["role"];
    slug: string;
    app_host: string;
    methods: string;
  }>();
  return rs.results.map((r) => {
    let methods: string[] = [];
    try {
      const v = JSON.parse(r.methods) as unknown;
      if (Array.isArray(v))
        methods = v.filter((x): x is string => x === "google" || x === "email");
    } catch {}
    return {
      installId: r.install_id,
      role: r.role,
      slug: r.slug,
      appHost: r.app_host,
      methods,
    };
  });
}
