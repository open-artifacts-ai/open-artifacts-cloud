// Cloud #721 (several owners, open-artifacts#3118): the install record's
// owner of record follows the hosted billing contact (Product's call). An
// instance hands its billing contact to another owner with a signed POST
// /contact to billing (BillingGate). This duty is the platform's side, each
// tick, in two steps with durable cursors in platform_state, so nothing is
// skipped or starved however many installs or changes there are:
//
// 1. Seed: every install not yet sent (installs rowid after the seed cursor;
//    rows are never deleted or replaced, so a new install always lands after
//    it) goes to billing's POST /contacts/seed with its owner_email. That is
//    the baseline a first handover compares against: billing never takes the
//    caller's word for it. A deleted install is passed over.
// 2. Sync: billing's change feed (GET /contacts?after=<seq>) after the sync
//    cursor, drained page by page within the tick: installs.owner_email is
//    set to each changed contact where it differs, never on a deleted
//    install, with a hosted_audit row (install.contact) that holds no
//    address (matched: whether the record was the handover's fromEmail; a
//    record that was not still follows, billing holding the instance's signed
//    word, and is logged). Each write is guarded by the change's seq against
//    the seq last applied to that install (install_contacts), in the same
//    batch that records it and raises the cursor: a tick that read an older
//    change while a newer tick applied a later one writes nothing. The next
//    upgrade renders OWNER_EMAIL from it.
// 3. Settle: POST /contacts/settle asks billing to finish any Stripe email
//    still behind its contact (an interrupted or pending writer).
import { BILLING_ORIGIN } from "@oa/broker-core/billing-gate";
import { isInstallId, ownerEmailOf } from "@oa/provision/names";
import { SYSTEM_ACTOR } from "@oa/provisioning-contract/system";
import { DutyFailure, d1, type ProvapiEnv } from "./env.js";
import { getState, raiseState } from "./state.js";

/** platform_state: the last installs rowid sent to billing's seed. */
export const CONTACTS_SEED_KEY = "contacts_seeded_rowid";
/** platform_state: the last billing contact seq applied to installs. */
export const CONTACTS_SYNC_KEY = "contacts_synced_seq";
export const CONTACT_PAGE = 200;
/** Pages per step per tick; past it the cursor holds and the next tick goes on. */
export const CONTACT_MAX_PAGES = 10;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}$/;

type Change = {
  installId: string;
  email: string;
  fromEmail: string;
  seq: number;
};

const SEED_SQL =
  "SELECT rowid AS r, id, owner_email, state FROM installs WHERE rowid > ?1 ORDER BY rowid LIMIT ?2";
// Newer than what this install last applied (no row: nothing applied).
const NEWER =
  "coalesce((SELECT seq FROM install_contacts WHERE install_id = ?2), 0) < ?5";
// The audit row first, under the same condition as the write, then the seq
// applied, all in one batch with the cursor.
const AUDIT = `INSERT INTO hosted_audit (at, actor, install_id, action, detail)
  SELECT ?1, '${SYSTEM_ACTOR.key}', id, 'install.contact',
    json_object('matched', json(CASE WHEN lower(owner_email) = ?4 THEN 'true' ELSE 'false' END))
  FROM installs WHERE id = ?2 AND lower(owner_email) <> ?3 AND state <> 'deleted'
    AND ${NEWER}
  RETURNING detail`;
const SET = `UPDATE installs SET owner_email = ?3, updated_at = ?1
  WHERE id = ?2 AND lower(owner_email) <> ?3 AND state <> 'deleted'
    AND ${NEWER}`;
const APPLIED = `INSERT INTO install_contacts (install_id, seq, applied_at)
  SELECT ?2, ?3, ?1
  WHERE coalesce((SELECT seq FROM install_contacts WHERE install_id = ?2), 0) < ?3
  ON CONFLICT (install_id) DO UPDATE SET seq = excluded.seq,
    applied_at = excluded.applied_at
  WHERE excluded.seq > install_contacts.seq`;
const RAISE = `INSERT INTO platform_state (key, value, updated_at) VALUES (?1, ?2, ?3)
  ON CONFLICT (key) DO UPDATE SET value = MAX(platform_state.value, excluded.value),
    updated_at = excluded.updated_at`;

const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : "");
const isAddress = (e: string) => e.length <= 254 && EMAIL.test(e);

async function call(billing: Fetcher, url: string, init?: RequestInit) {
  try {
    const r = await billing.fetch(url, init);
    if (r.status !== 200) {
      await r.body?.cancel();
      throw new Error("status");
    }
    return (await r.json()) as Record<string, unknown>;
  } catch {
    throw new DutyFailure("rpc_error");
  }
}

async function seed(
  env: ProvapiEnv,
  billing: Fetcher,
  now: number,
  o: { page: number; maxPages: number },
) {
  const db = env.PLATFORM_DB;
  let after = (await d1(getState(db, CONTACTS_SEED_KEY))) ?? 0;
  for (let p = 0; p < o.maxPages; p++) {
    const { results } = await d1(
      db.prepare(SEED_SQL).bind(after, o.page).all<Record<string, unknown>>(),
    );
    if (!results.length) return;
    const contacts = results
      .filter((i) => i.state !== "deleted")
      // The installs read goes through ownerEmailOf (a source test pins it).
      .map((i) => ({
        installId: String(i.id),
        email: lower(ownerEmailOf(i)),
      }))
      .filter((c) => isInstallId(c.installId) && isAddress(c.email));
    if (contacts.length)
      await call(billing, `${BILLING_ORIGIN}/contacts/seed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contacts }),
      });
    after = Number(results.at(-1)?.r ?? after);
    await d1(raiseState(db, CONTACTS_SEED_KEY, after, now));
    if (results.length < o.page) return;
  }
}

async function sync(
  env: ProvapiEnv,
  billing: Fetcher,
  now: number,
  o: { page: number; maxPages: number },
) {
  const db = env.PLATFORM_DB;
  let after = (await d1(getState(db, CONTACTS_SYNC_KEY))) ?? 0;
  let synced = 0;
  let unmatched = 0;
  for (let p = 0; p < o.maxPages; p++) {
    const qs = new URLSearchParams({
      after: String(after),
      limit: String(o.page),
    });
    const body = await call(billing, `${BILLING_ORIGIN}/contacts?${qs}`);
    if (!Array.isArray(body.contacts)) throw new DutyFailure("parse_error");
    const list = body.contacts as {
      installId?: unknown;
      email?: unknown;
      fromEmail?: unknown;
      seq?: unknown;
    }[];
    const changes: Change[] = [];
    let last = after;
    for (const c of list) {
      if (typeof c?.seq !== "number" || !Number.isSafeInteger(c.seq)) continue;
      last = Math.max(last, c.seq);
      const email = lower(c?.email);
      if (
        typeof c?.installId === "string" &&
        isInstallId(c.installId) &&
        isAddress(email)
      )
        changes.push({
          installId: c.installId,
          email,
          fromEmail: lower(c.fromEmail),
          seq: c.seq,
        });
    }
    if (last > after) {
      const res = await d1(
        db.batch([
          ...changes.flatMap((c) => {
            const args = [now, c.installId, c.email, c.fromEmail, c.seq];
            return [
              db.prepare(AUDIT).bind(...args),
              db.prepare(SET).bind(...args),
              db.prepare(APPLIED).bind(now, c.installId, c.seq),
            ];
          }),
          db.prepare(RAISE).bind(CONTACTS_SYNC_KEY, last, now),
        ]),
      );
      for (let i = 0; i < changes.length * 3; i += 3) {
        const audit = res[i]?.results[0] as { detail?: string } | undefined;
        if (!audit) continue;
        synced++;
        if (audit.detail !== JSON.stringify({ matched: true })) unmatched++;
      }
      after = last;
    }
    if (typeof body.next !== "number" || list.length === 0) break;
  }
  if (synced)
    console.log("provapi contacts synced", synced, "unmatched", unmatched);
}

export async function contactsDue(
  env: ProvapiEnv,
  now: number,
  o: { page?: number; maxPages?: number } = {},
): Promise<void> {
  // Unbound (as the trial reminders): nothing to read, nothing to do.
  const billing = env.BILLING;
  if (!billing) return;
  const opts = {
    page: o.page ?? CONTACT_PAGE,
    maxPages: o.maxPages ?? CONTACT_MAX_PAGES,
  };
  await seed(env, billing, now, opts);
  await sync(env, billing, now, opts);
  await call(billing, `${BILLING_ORIGIN}/contacts/settle`, { method: "POST" });
}
