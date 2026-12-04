// The release rehearsal (cloud #727): a release runs main's database scripts
// and locks on an older tag's files (cloud-release-prod.yml copies them over
// the tag's), so a PR that changes a script or adds a migration first meets
// that pairing in production (cloud #725). This runs the same pairing in CI:
// for each target (billing, platform), a local SQLite is brought to what
// prod's tag built (with prod's tag's own scripts), then main's (the PR's) scripts take each tag the next
// release could deploy, as the release does (pin drift, apply, read back),
// then verify only. Local SQLite only: no Cloudflare call, no credentials.
// Usage (from the checkout, after fetching the tags):
//   node --experimental-strip-types scripts/ci/release-rehearsal.ts \
//     --prod vX.Y.Z --tag vA.B.C [--tag ...]
//   ... release-rehearsal.ts prod-tag < cloud-release-prod run titles
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { run as billingRun } from "../ops/billing-db.ts";
import {
  type Db,
  loadMigrations,
  type Migration,
  pinDrift,
  run as platformRun,
} from "../ops/platform-db.ts";

type Run = (o: {
  db: Db;
  migrations: Migration[];
  verifyOnly: boolean;
  now: () => number;
  log: (s: string) => void;
}) => Promise<void>;
export interface Scripts {
  billing: Run;
  platform: Run;
  pinDrift: typeof pinDrift;
}
type Target = "billing" | "platform";
const TARGETS: Target[] = ["billing", "platform"];
export type TagFiles = Record<
  Target,
  { lock: string; migrations: Migration[] }
>;
export interface Tag {
  name: string;
  files: TagFiles;
}

const TAG_RE = /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function sqlite(): Db {
  const db = new DatabaseSync(":memory:");
  return {
    all: async (sql: string, params?: SQLInputValue[]) =>
      db.prepare(sql).all(...(params ?? [])),
    exec: async (sql: string) => {
      db.exec(sql);
    },
  };
}

/** Problems ("<tag> <target>: <reason>") and the log; none means it would deploy. */
export async function rehearse(o: {
  scripts: Scripts;
  /** The scripts that built prod's database: prod's tag's own. */
  baseline: Pick<Scripts, Target>;
  /** main's (the PR's) lock files. */
  main: Record<Target, string>;
  prod: Tag;
  tags: Tag[];
}): Promise<{ problems: string[]; log: string[] }> {
  const problems: string[] = [];
  const log: string[] = [];
  const now = () => 1_700_000_000_000;
  for (const target of TARGETS) {
    // What prod's tag built, from an empty database.
    const baseline = async () => {
      const db = sqlite();
      await o.baseline[target]({
        db,
        migrations: o.prod.files[target].migrations,
        verifyOnly: false,
        now,
        log: () => {},
      });
      return db;
    };
    try {
      await baseline();
    } catch (e) {
      problems.push(`${o.prod.name} prod baseline ${target}: ${message(e)}`);
      continue;
    }
    for (const t of o.tags) {
      const say = (s: string) => log.push(`${t.name} ${target}: ${s}`);
      try {
        const drift = o.scripts.pinDrift(o.main[target], t.files[target].lock);
        if (drift.problems.length) {
          for (const p of drift.problems)
            problems.push(`${t.name} ${target}: ${p}`);
          continue;
        }
        for (const n of drift.aheadOnMain)
          say(`main pins ${n}, not in this tag yet; skipped`);
        const db = await baseline();
        const migrations = t.files[target].migrations;
        await o.scripts[target]({
          db,
          migrations,
          verifyOnly: false,
          now,
          log: say,
        });
        await o.scripts[target]({
          db,
          migrations,
          verifyOnly: true,
          now,
          log: say,
        });
      } catch (e) {
        problems.push(`${t.name} ${target}: ${message(e)}`);
      }
    }
  }
  return { problems, log };
}

/** The tag of the newest successful prod release run, from run titles (newest first). */
export function prodTagOf(titles: string[]): string | null {
  for (const t of titles) {
    const m =
      /^cloud-release-prod (?:redline-staging )?(v\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(
        t,
      );
    if (m) return m[1] as string;
  }
  return null;
}

const git = (tag: string, args: string[]) => {
  const r = spawnSync("git", args, { encoding: "utf8" });
  if (r.status !== 0)
    throw new Error(`git ${args[0]} ${tag}: ${r.stderr.trim()}`);
  return r.stdout;
};

/** A tag's own database scripts (what built prod with it). */
async function scriptsOf(tag: string): Promise<Pick<Scripts, Target>> {
  if (!TAG_RE.test(tag)) throw new Error(`not a release tag: ${tag}`);
  const dir = mkdtempSync(join(tmpdir(), `oa-rehearse-ops-${tag}-`));
  for (const f of [
    "billing-db.ts",
    "platform-db.ts",
    "check-migration-lock.mjs",
  ])
    writeFileSync(join(dir, f), git(tag, ["show", `${tag}:scripts/ops/${f}`]));
  const b = await import(join(dir, "billing-db.ts"));
  const p = await import(join(dir, "platform-db.ts"));
  return { billing: b.run, platform: p.run };
}

/** A tag's migrations and locks, read with git into a scratch directory. */
function filesOf(tag: string): TagFiles {
  if (!TAG_RE.test(tag)) throw new Error(`not a release tag: ${tag}`);
  const dir = mkdtempSync(join(tmpdir(), `oa-rehearse-${tag}-`));
  const one = (app: string) => {
    const out = join(dir, app);
    mkdirSync(join(out, "migrations"), { recursive: true });
    for (const p of git(tag, [
      "ls-tree",
      "--name-only",
      `${tag}:apps/${app}/migrations`,
    ])
      .split("\n")
      .filter((n) => n.endsWith(".sql")))
      writeFileSync(
        join(out, "migrations", p),
        git(tag, ["show", `${tag}:apps/${app}/migrations/${p}`]),
      );
    const lock = join(out, "migration-lock.json");
    writeFileSync(
      lock,
      git(tag, ["show", `${tag}:apps/${app}/migration-lock.json`]),
    );
    return { lock, migrations: loadMigrations(join(out, "migrations"), lock) };
  };
  return { billing: one("billing"), platform: one("platform-db") };
}

if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const argv = process.argv.slice(2);
  // `prod-tag`: prod's tag from cloud-release-prod run titles on stdin.
  if (argv[0] === "prod-tag") {
    const t = prodTagOf(readFileSync(0, "utf8").split("\n"));
    if (!t) {
      console.error("no successful prod release run found");
      process.exit(1);
    }
    console.log(t);
    process.exit(0);
  }
  const vals = (k: string) =>
    argv.flatMap((a, i) =>
      a === `--${k}` && argv[i + 1] ? [argv[i + 1] as string] : [],
    );
  const prod = vals("prod")[0];
  const tags = [...new Set(vals("tag"))];
  if (!prod || !tags.length) {
    console.error(
      "usage: release-rehearsal.ts --prod vX.Y.Z --tag vA.B.C [--tag ...]",
    );
    process.exit(2);
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const r = await rehearse({
    scripts: { billing: billingRun, platform: platformRun, pinDrift },
    baseline: await scriptsOf(prod),
    main: {
      billing: join(root, "apps/billing/migration-lock.json"),
      platform: join(root, "apps/platform-db/migration-lock.json"),
    },
    prod: { name: prod, files: filesOf(prod) },
    tags: tags.map((t) => ({ name: t, files: filesOf(t) })),
  });
  for (const l of r.log) console.log(l);
  for (const p of r.problems)
    console.log(`::error title=Release rehearsal::${p}`);
  console.log(
    r.problems.length
      ? `release rehearsal: ${r.problems.length} problem(s); the next release would fail`
      : `release rehearsal: prod ${prod} -> ${tags.join(", ")} would deploy`,
  );
  process.exit(r.problems.length ? 1 : 0);
}
