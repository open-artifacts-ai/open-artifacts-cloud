#!/usr/bin/env node
// The billing target's migrations (deploy-hosted-platform.sh, staging and
// prod): brings oa-<p>-billing up to every pinned migration in apps/billing,
// and reads it back (an empty D1 on first prod bring-up). The platform-db runner's rules, for a database that never had a
// legacy schema:
//   1. The lock holds (check-migration-lock.mjs): frozen, every file pinned and
//      unchanged; and every pin the tag shares with main's lock
//      (MAIN_BILLING_MIGRATION_LOCK) matches it: a tag may add a migration,
//      never edit one and re-pin it. Main may be ahead by migrations newer than
//      the tag's newest (skipped, logged); a main pin the tag dropped refuses.
//   2. Tracker billing_migrations (name, sha256, applied_at), created if absent.
//      Its rows must be a prefix of the pinned files, each with its pin.
//   3. Each pinned file the tracker lacks, in order: the file and its tracker
//      row go in ONE request (one D1 batch), so a run that stops cannot leave a
//      file applied and unrecorded. (A migration here is not IF NOT EXISTS: it
//      is applied once.)
//   4. Read back: the tracker lists every pinned file with its pin, and the
//      tables the files build exist: only the files in this tag (main's
//      script runs on the tag's files, and a file main pins ahead of the tag
//      is skipped, so its tables are not asked for; #725).
// VERIFY_ONLY=1 reads and compares only, and fails while a file is pending.
// The token goes in a request header, never argv, and is never printed.
// Usage: CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID BILLING_DB_ID
//   MAIN_BILLING_MIGRATION_LOCK [VERIFY_ONLY]  node scripts/ops/billing-db.ts staging|prod
// `billing-db.ts preflight staging|prod` (deploy-env.sh --preflight) only reads:
// the tracker must be a prefix of the pinned files with their pins; pending
// files pass; no tracker counts as none (an empty D1). Only SELECTs.
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Db,
  d1,
  loadMigrations,
  type Migration,
  pinDrift,
  preflightTracker,
  Refused,
} from "./platform-db.ts";

export { Refused };

const TRACKER_SQL =
  "CREATE TABLE IF NOT EXISTS billing_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL)";
/** What the pinned files build (read back): table -> the file that creates it. */
export const TABLES: Record<string, string> = {
  tiers: "0001_init.sql",
  stripe_events: "0001_init.sql",
  usage: "0001_init.sql",
  pending_cancels: "0002_solo_tier.sql",
  seats: "0009_seats.sql",
  contacts: "0011_contacts.sql",
  contact_requests: "0011_contacts.sql",
  ai_topups: "0012_ai_credits.sql",
  ai_auto_reload: "0012_ai_credits.sql",
  paid_signups: "0015_paid_signups.sql",
};
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

export async function run(o: {
  db: Db;
  migrations: Migration[];
  verifyOnly: boolean;
  now: () => number;
  log: (s: string) => void;
}): Promise<void> {
  const { db, migrations, verifyOnly, log } = o;
  const pins = new Map(migrations.map((m) => [m.name, m.sha256]));
  // The tracker: created first (it holds no data); verify only never writes.
  if (!verifyOnly) await db.exec(TRACKER_SQL);
  let tracked: { name: string; sha256: string }[];
  try {
    tracked = (
      await db.all("SELECT name, sha256 FROM billing_migrations ORDER BY name")
    ).map((r) => ({ name: String(r.name), sha256: String(r.sha256) }));
  } catch {
    // Verify only never creates the tracker: a database without one (or one
    // that can't be read) is not "pending", it is not tracked yet.
    throw new Refused(
      verifyOnly
        ? "the billing_migrations tracker is missing or unreadable (verify only)"
        : "the tracker can't be read",
    );
  }
  tracked.forEach((r, i) => {
    if (!pins.has(r.name))
      throw new Refused(`the tracker lists ${r.name}, which is not pinned`);
    if (migrations[i]?.name !== r.name)
      throw new Refused(`the tracker is not a prefix of the pinned files`);
    if (pins.get(r.name) !== r.sha256)
      throw new Refused(`the tracker's sha256 for ${r.name} is not its pin`);
  });
  const pending = migrations.slice(tracked.length);
  if (verifyOnly && pending.length)
    throw new Refused(
      `${pending.map((m) => m.name).join(", ")} pending (verify only)`,
    );
  for (const m of pending) {
    // File and tracker row in one request.
    await db.exec(
      `${m.sql.trimEnd()}\nINSERT INTO billing_migrations (name, sha256, applied_at) VALUES (${quote(m.name)}, ${quote(m.sha256)}, ${Math.trunc(o.now())});`,
    );
    log(`${m.name} applied`);
  }
  const after = (
    await db.all("SELECT name, sha256 FROM billing_migrations ORDER BY name")
  ).map((r) => `${r.name}:${r.sha256}`);
  const want = migrations.map((m) => `${m.name}:${m.sha256}`);
  if (after.join(",") !== want.join(","))
    throw new Refused(
      "the tracker does not list every pinned file after the run",
    );
  const live = new Set(
    (await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map(
      (r) => String(r.name),
    ),
  );
  // Only tables whose file is in this run's (the tag's) migrations.
  const missing = Object.entries(TABLES)
    .filter(([t, file]) => pins.has(file) && !live.has(t))
    .map(([t]) => t);
  if (missing.length)
    throw new Refused(`read back: ${missing.join(", ")} missing`);
  log(`${migrations.length} migrations tracked, tables present`);
}

// Run as a script (paths compared after symlinks).
if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const fail = (msg: string, code = 1): never => {
    console.error(msg);
    process.exit(code);
  };
  const preflight = process.argv[2] === "preflight";
  const env = preflight ? process.argv[3] : process.argv[2];
  if (env !== "staging" && env !== "prod")
    fail("usage: billing-db.ts [preflight] staging|prod", 2);
  const worker = `oa-${env === "prod" ? "p" : "s"}-billing`;
  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, BILLING_DB_ID } =
    process.env;
  if (!CLOUDFLARE_API_TOKEN) fail("CLOUDFLARE_API_TOKEN is required", 2);
  if (!/^[0-9a-f]{32}$/.test(CLOUDFLARE_ACCOUNT_ID ?? ""))
    fail("CLOUDFLARE_ACCOUNT_ID must be 32 hex", 2);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      BILLING_DB_ID ?? "",
    )
  )
    fail("BILLING_DB_ID must be a uuid", 2);
  const mainLock = process.env.MAIN_BILLING_MIGRATION_LOCK;
  if (!mainLock)
    fail(
      "MAIN_BILLING_MIGRATION_LOCK (main's migration-lock.json) is required",
      2,
    );
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const lockFile = join(root, "apps/billing/migration-lock.json");
  try {
    const drift = pinDrift(mainLock as string, lockFile);
    if (drift.problems.length) throw new Refused(drift.problems.join("; "));
    for (const n of drift.aheadOnMain)
      console.error(`${worker}: main pins ${n}, not in this tag yet; skipped`);
    if (preflight) {
      const r = await preflightTracker({
        db: d1({
          token: CLOUDFLARE_API_TOKEN as string,
          accountId: CLOUDFLARE_ACCOUNT_ID as string,
          databaseId: BILLING_DB_ID as string,
        }),
        migrations: loadMigrations(
          join(root, "apps/billing/migrations"),
          lockFile,
        ),
        table: "billing_migrations",
      });
      console.log(
        `${worker}: preflight ok, ${r.tracked} tracked, ${r.pending} pending`,
      );
      process.exit(0);
    }
    await run({
      db: d1({
        token: CLOUDFLARE_API_TOKEN as string,
        accountId: CLOUDFLARE_ACCOUNT_ID as string,
        databaseId: BILLING_DB_ID as string,
      }),
      migrations: loadMigrations(
        join(root, "apps/billing/migrations"),
        lockFile,
      ),
      verifyOnly: Boolean(process.env.VERIFY_ONLY),
      now: () => Date.now(),
      log: (s) => console.log(`${worker}: ${s}`),
    });
  } catch (e) {
    fail(`${worker}: ${e instanceof Refused ? e.message : "failed"}; refusing`);
  }
}
