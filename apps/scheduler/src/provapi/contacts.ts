// Cloud #721 (several owners, open-artifacts#3118): the install record's
// owner of record follows the hosted billing contact (Product's call). An
// instance hands its billing contact to another owner with a signed POST
// /contact to billing (BillingGate); billing keeps the contact and lists it
// on GET /contacts (binding only). Each tick this duty sets
// installs.owner_email to the contact wherever it differs, never on a deleted
// install, with a hosted_audit row (install.contact) that carries no address:
// matched says whether the record was the handover's fromEmail. A record that
// was not still follows the contact (billing holds the instance's signed
// word) and is logged. The next upgrade renders OWNER_EMAIL from it.
import { BILLING_ORIGIN } from "@oa/broker-core/billing-gate";
import { isInstallId } from "@oa/provision/names";
import { SYSTEM_ACTOR } from "@oa/provisioning-contract/system";
import { DutyFailure, d1, type ProvapiEnv } from "./env.js";

export const CONTACT_PAGE = 200;
/** At most this many pages a tick (CONTACT_PAGE each); the rest next tick. */
export const CONTACT_MAX_PAGES = 10;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}$/;

type Contact = { installId: string; email: string; fromEmail: string };

// The audit row first, under the same condition as the write, in one batch.
const AUDIT = `INSERT INTO hosted_audit (at, actor, install_id, action, detail)
  SELECT ?1, '${SYSTEM_ACTOR.key}', id, 'install.contact',
    json_object('matched', json(CASE WHEN lower(owner_email) = ?4 THEN 'true' ELSE 'false' END))
  FROM installs WHERE id = ?2 AND lower(owner_email) <> ?3 AND state <> 'deleted'
  RETURNING detail`;
const SET = `UPDATE installs SET owner_email = ?3, updated_at = ?1
  WHERE id = ?2 AND lower(owner_email) <> ?3 AND state <> 'deleted'`;

async function page(billing: Fetcher, after: string) {
  const qs = new URLSearchParams({ limit: String(CONTACT_PAGE) });
  if (after) qs.set("after", after);
  let body: { contacts?: unknown; next?: unknown };
  try {
    const r = await billing.fetch(`${BILLING_ORIGIN}/contacts?${qs}`);
    if (r.status !== 200) {
      await r.body?.cancel();
      throw new Error("status");
    }
    body = (await r.json()) as typeof body;
  } catch {
    throw new DutyFailure("rpc_error");
  }
  if (!Array.isArray(body.contacts)) throw new DutyFailure("parse_error");
  const out: Contact[] = [];
  for (const c of body.contacts as Partial<Contact>[]) {
    const email = typeof c?.email === "string" ? c.email.toLowerCase() : "";
    const from =
      typeof c?.fromEmail === "string" ? c.fromEmail.toLowerCase() : "";
    if (
      typeof c?.installId === "string" &&
      isInstallId(c.installId) &&
      EMAIL.test(email) &&
      email.length <= 254
    )
      out.push({ installId: c.installId, email, fromEmail: from });
  }
  const next =
    typeof body.next === "string" && isInstallId(body.next) ? body.next : "";
  return { out, next };
}

export async function contactsDue(env: ProvapiEnv, now: number): Promise<void> {
  // Unbound (as the trial reminders): nothing to read, nothing to do.
  const billing = env.BILLING;
  if (!billing) return;
  const db = env.PLATFORM_DB;
  let synced = 0;
  let unmatched = 0;
  let after = "";
  for (let p = 0; p < CONTACT_MAX_PAGES; p++) {
    const { out, next } = await page(billing, after);
    if (out.length) {
      const res = await d1(
        db.batch(
          out.flatMap((c) => [
            db.prepare(AUDIT).bind(now, c.installId, c.email, c.fromEmail),
            db.prepare(SET).bind(now, c.installId, c.email),
          ]),
        ),
      );
      for (let i = 0; i < res.length; i += 2) {
        const audit = res[i]?.results[0] as { detail?: string } | undefined;
        if (!audit) continue;
        synced++;
        if (audit.detail !== JSON.stringify({ matched: true })) unmatched++;
      }
    }
    if (!next) break;
    after = next;
  }
  if (synced)
    console.log("provapi contacts synced", synced, "unmatched", unmatched);
}
