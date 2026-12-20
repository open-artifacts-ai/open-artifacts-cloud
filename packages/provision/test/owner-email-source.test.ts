// H-DV tripwire: installs.owner_email is read only through ownerEmailOf
// (names.ts), so a purged '' is never used as an address. Every apps/*/src
// and packages/*/src file (except apps/server/src, the public tenant Worker)
// is scanned with comments blanked and strings kept (a read can hide in
// "owner_email" as a bracket key, a SELECT, or a template); every
// `owner_email` left must be one of the allowlisted lines.
// Conservative on purpose: anything new fails, and the fix is ownerEmailOf.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Public tenant Worker source dirs excluded from the scan. `apps/server` is
 * the public tenant instance Worker: it has no platform D1 (`PLATFORM_DB` /
 * `installs` table) and cannot import `ownerEmailOf` from `@oa/provision`.
 */
const EXCLUDED_SRC_DIRS = new Set(["apps/server/src"]);

/** Every apps/<x>/src and packages/<x>/src except excluded tenant dirs. */
function srcDirs(): string[] {
  const out: string[] = [];
  for (const top of ["apps", "packages"]) {
    for (const n of readdirSync(join(ROOT, top))) {
      const d = join(top, n, "src");
      if (EXCLUDED_SRC_DIRS.has(d)) continue;
      if (existsSync(join(ROOT, d))) out.push(d);
    }
  }
  return out;
}

const blankComments = (s: string) =>
  s.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

function files(dir: string): string[] {
  let out: string[] = [];
  for (const n of readdirSync(join(ROOT, dir))) {
    if (n === "node_modules") continue;
    const p = join(dir, n);
    if (statSync(join(ROOT, p)).isDirectory()) out = out.concat(files(p));
    else if (/\.(?:ts|tsx|mjs|js)$/.test(n)) out.push(p);
  }
  return out;
}

/** file: the code lines allowed to mention owner_email. */
const ALLOWED: Record<string, RegExp[]> = {
  // The InstallRow field (a type), and insertCreating's column list (a write).
  "packages/provision/src/platform.ts": [
    /^\s*owner_email: string \| null;$/,
    /^\s*sql: `INSERT INTO installs \(id, slug, app_host, content_host, owner_email, /,
  ],
  // The one reader.
  "packages/provision/src/names.ts": [
    /^\s*const v = row\.owner_email;$/,
    /^export function ownerEmailOf\(row: \{ owner_email\?: unknown \}\): string \| null \{$/,
  ],
  // The shared signup insert and purge are writes only.
  "apps/provisioner/src/shared.ts": [
    /^\s*\.prepare\(`INSERT INTO installs \(id,slug,app_host,content_host,owner_email,version,rl_ns,inputs_hash,broker_kid,state,created_at,updated_at,vars,topology,test_hooks\)$/,
    /^\s*\.prepare\(`UPDATE installs SET state='deleted',owner_email=\?,vars=NULL,broker_kid=NULL,$/,
  ],
  // signup_secret.owner_email, not installs': read once to create the install;
  // the row is deleted when the create is done, never purged to ''.
  "apps/provisioner/src/workflow.ts": [
    /^\s*"SELECT owner_email AS email FROM signup_secret WHERE signup_id = \?";$/,
  ],
  // The trial reminder's mailable-install read (goes through ownerEmailOf).
  "apps/scheduler/src/trial-reminder.ts": [
    /^\s*"SELECT i\.id AS id, i\.app_host AS app_host, i\.owner_email AS owner_email FROM installs i";$/,
  ],
  // Only test the server-selected owner for equality in the lease CAS.
  "apps/scheduler/src/provapi/fixture-set.ts": [/^ {4}AND i\.owner_email=\?6$/],
  // Staging fixture wake and teardown compare reserved, nonempty owners
  // inside D1. No address is selected or returned. Purged rows fail closed.
  "apps/provisioner/src/tenant-config.ts": [
    /^ {10}AND f\.generation=\?4 AND f\.slug=\?5 AND f\.role IS \?6 AND i\.owner_email=\?7$/,
  ],
  "apps/scheduler/src/provapi/fixture-expiry.ts": [
    /^ {6}AND c\.actor_key='\$\{REDLINE_ACTOR\}' AND i\.owner_email='\$\{REDLINE_OWNER\}'\)$/,
    /^ {6}AND i\.owner_email='\$\{FIXTURE_OWNER\}'\)\)`;$/,
    /^const TEST_OWNED = `coalesce\(i\.owner_email,\(SELECT ss\.owner_email FROM signup_secret ss WHERE ss\.signup_id=s\.signup_id\)\) =$/,
  ],
  // The purge (a write).
  "apps/scheduler/src/index.ts": [
    /^\s*"UPDATE installs SET owner_email = '', inputs_hash = '' WHERE state='deleted' AND updated_at < \?1 AND owner_email <> '' RETURNING id";$/,
  ],
  // signup_secret.owner_email, not installs': the row is deleted once the
  // create is done, never purged to ''.
  "apps/provisioning/src/model.ts": [
    // The pending signup's email, read when the installs row has none.
    /^\s*"SELECT owner_email FROM signup_secret WHERE signup_id = \?1",$/,
    // `s` is that signup_secret column (installs' goes through ownerEmailOf).
    /^\s*const s = secret\?\.results\[0\]\?\.owner_email;$/,
  ],
  // R2's q matches the owner email in SQL for a pii caller, never reading
  // it out: a purged '' never contains a non-empty q. signup_secret holds a
  // pending or failed signup's email until the create finishes or the 30-day
  // prune removes it; these lines only match it in SQL, never read it out.
  "apps/provisioning/src/routes/reads.ts": [
    /^\s*"i\.owner_email",$/,
    /^\s*"\(SELECT ss\.owner_email FROM signup_secret ss WHERE ss\.signup_id = st\.signup_id\)",$/,
  ],
  // The claim free's email lookup matches in SQL and reads out only subs; the
  // body's email is at least 3 chars, so a purged '' never matches.
  "apps/provisioning/src/routes/claim-free.ts": [
    /^WHERE s\.owner_sub IS NOT NULL AND lower\(i\.owner_email\) = lower\(\?1\)$/,
    /^WHERE s\.owner_sub IS NOT NULL AND lower\(k\.owner_email\) = lower\(\?1\)`,$/,
  ],
  // Cloud #721: the billing contact's change feed. The seed's read goes
  // through ownerEmailOf; these lines only select it into that, match it in
  // SQL (never reading it out; deleted, purged rows excluded) or write it.
  "apps/scheduler/src/provapi/contacts.ts": [
    /^\s*"SELECT rowid AS r, id, owner_email, state FROM installs WHERE rowid > \?1 ORDER BY rowid LIMIT \?2";$/,
    /^\s*json_object\('matched', json\(CASE WHEN lower\(owner_email\) = \?4 THEN 'true' ELSE 'false' END\)\)$/,
    /^\s*FROM installs WHERE id = \?2 AND lower\(owner_email\) <> \?3 AND state <> 'deleted'$/,
    /^const SET = `UPDATE installs SET owner_email = \?3, updated_at = \?1$/,
    /^\s*WHERE id = \?2 AND lower\(owner_email\) <> \?3 AND state <> 'deleted'$/,
  ],
  // Cloud #881: the referral gate selects the install's owner address into
  // ownerEmailOf (self-invite check, inviter_email); never read out raw.
  "apps/provisioning/src/routes/referral-gate.ts": [
    /^\s*i\.owner_email AS owner_email,$/,
  ],
  "apps/provisioning/src/routes/create.ts": [
    // The create's write of the signup's email.
    /^\s*"INSERT INTO signup_secret \(signup_id, owner_email\) VALUES \(\?1, \?2\)",$/,
  ],
};

const offenders = (f: string, text: string) =>
  blankComments(text)
    .split("\n")
    .flatMap((l, i) =>
      /owner_email/.test(l) && !(ALLOWED[f] ?? []).some((re) => re.test(l))
        ? [`${f}:${i + 1}: ${l.trim()}`]
        : [],
    );

describe("owner_email is read only through ownerEmailOf", () => {
  it("scans hosted platform apps/*/src and packages/*/src, excluding apps/server/src", () => {
    const dirs = srcDirs();
    for (const d of [
      "packages/provision/src",
      "apps/scheduler/src",
      "apps/dispatch/src",
      "apps/auth-broker/src",
      "apps/directory-broker/src",
      "apps/inventory/src",
      "apps/provisioner/src",
      "apps/provisioning/src",
    ])
      expect(dirs).toContain(d);
    expect(dirs).not.toContain("apps/server/src");
    // scripts/hosted has no src of the apps/packages shape: scanned on its own.
    expect(existsSync(join(ROOT, "scripts/hosted/src"))).toBe(true);
  });

  it("no other code mentions owner_email", () => {
    const bad = [...srcDirs(), "scripts/hosted/src"]
      .flatMap(files)
      .flatMap((f) => offenders(f, readFileSync(join(ROOT, f), "utf8")));
    expect(bad).toEqual([]);
  });

  it("every allowlisted line still exists (a stale allowlist fails)", () => {
    for (const [f, res] of Object.entries(ALLOWED)) {
      const lines = blankComments(readFileSync(join(ROOT, f), "utf8")).split(
        "\n",
      );
      for (const re of res)
        expect(
          lines.some((l) => re.test(l)),
          `${f} ${re}`,
        ).toBe(true);
    }
  });

  it("the tripwire sees a bracket key, a SELECT in a string, a template and a destructuring", () => {
    for (const src of [
      'const e = row["owner_email"];',
      'db.prepare("SELECT owner_email FROM installs")',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source under test
      "const t = `${row.owner_email}`;",
      "const { owner_email } = row;",
    ])
      expect(offenders("x.ts", src)).toHaveLength(1);
    expect(offenders("x.ts", "// owner_email in a comment")).toEqual([]);
  });
});
