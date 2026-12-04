import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as billingDb from "../ops/billing-db.ts";
import * as platformDb from "../ops/platform-db.ts";
import {
  prodTagOf,
  rehearse,
  type Scripts,
  type TagFiles,
} from "./release-rehearsal.ts";

// The release rehearsal (cloud #727): the PR's (main's) database scripts and
// locks against a tag's files, on a local SQLite that first holds what prod's
// tag built. cloud #725 (v0.327.0's billing read-back) is one of its cases.
const root = join(import.meta.dirname, "../..");
const BILLING = join(root, "apps/billing");
const PLATFORM = join(root, "apps/platform-db");

/** This checkout's files as a tag that stops before `upTo` (exclusive). */
function tag(upTo: { billing?: string; platform?: string } = {}): TagFiles {
  const cut = (app: string, before: string | undefined) => {
    const lock = JSON.parse(
      readFileSync(join(app, "migration-lock.json"), "utf8"),
    ) as { pins: Record<string, string> };
    const pins = Object.fromEntries(
      Object.entries(lock.pins).filter(([n]) => !before || n < before),
    );
    const dir = mkdtempSync(join(tmpdir(), "oa-rehearse-"));
    mkdirSync(join(dir, "migrations"));
    for (const n of Object.keys(pins))
      copyFileSync(join(app, "migrations", n), join(dir, "migrations", n));
    const lockFile = join(dir, "migration-lock.json");
    writeFileSync(lockFile, JSON.stringify({ ...lock, pins }));
    return {
      lock: lockFile,
      migrations: platformDb.loadMigrations(join(dir, "migrations"), lockFile),
    };
  };
  return {
    billing: cut(BILLING, upTo.billing),
    platform: cut(PLATFORM, upTo.platform),
  };
}

const main = {
  billing: join(BILLING, "migration-lock.json"),
  platform: join(PLATFORM, "migration-lock.json"),
};
const scripts: Scripts = {
  billing: billingDb.run,
  platform: platformDb.run,
  pinDrift: platformDb.pinDrift,
};

/** cloud #725's billing-db.ts (b360173), beside this checkout's platform-db. */
async function scripts725(): Promise<Scripts> {
  const dir = mkdtempSync(join(tmpdir(), "oa-rehearse-725-"));
  for (const f of ["platform-db.ts", "check-migration-lock.mjs"])
    copyFileSync(join(root, "scripts/ops", f), join(dir, f));
  copyFileSync(
    join(import.meta.dirname, "fixtures/billing-db-725.ts.txt"),
    join(dir, "billing-db.ts"),
  );
  const old = await import(join(dir, "billing-db.ts"));
  return { ...scripts, billing: old.run };
}

describe("release rehearsal", () => {
  it("main's scripts on the next tag and on prod's tag pass when they would deploy", async () => {
    const r = await rehearse({
      scripts,
      baseline: scripts,
      main,
      prod: {
        name: "v0.326.0",
        files: tag({ billing: "0011", platform: "0019" }),
      },
      tags: [
        { name: "v0.327.0", files: tag({ billing: "0011", platform: "0019" }) },
        { name: "v0.328.0", files: tag() },
      ],
    });
    expect(r.problems).toEqual([]);
    expect(r.log).toContain(
      "v0.327.0 billing: main pins 0011_contacts.sql, not in this tag yet; skipped",
    );
  });

  it("cloud #725: main's billing read-back on a tag without 0011 fails the rehearsal", async () => {
    const r = await rehearse({
      scripts: await scripts725(),
      baseline: scripts,
      main,
      prod: {
        name: "v0.326.0",
        files: tag({ billing: "0011", platform: "0019" }),
      },
      tags: [
        { name: "v0.327.0", files: tag({ billing: "0011", platform: "0019" }) },
      ],
    });
    expect(r.problems).toEqual([
      "v0.327.0 billing: read back: contacts, contact_requests missing",
    ]);
  });

  it("a tag whose pinned migration main edited fails (pin drift), before any file runs", async () => {
    const files = tag();
    const lock = JSON.parse(readFileSync(files.billing.lock, "utf8"));
    lock.pins["0001_init.sql"] = "0".repeat(64);
    writeFileSync(files.billing.lock, JSON.stringify(lock));
    const r = await rehearse({
      scripts,
      baseline: scripts,
      main,
      prod: {
        name: "v0.326.0",
        files: tag({ billing: "0011", platform: "0019" }),
      },
      tags: [{ name: "v0.328.0", files }],
    });
    expect(r.problems).toEqual([
      "v0.328.0 billing: 0001_init.sql's pin differs from main's (an edited migration)",
    ]);
  });

  it("prod's tag's scripts failing to build its database fail as the baseline", async () => {
    const r = await rehearse({
      scripts,
      baseline: {
        ...scripts,
        platform: async () => {
          throw new platformDb.Refused("shapes differ");
        },
      },
      main,
      prod: { name: "v0.326.0", files: tag() },
      tags: [{ name: "v0.326.0", files: tag() }],
    });
    expect(r.problems).toEqual([
      "v0.326.0 prod baseline platform: shapes differ",
    ]);
  });

  it("prod's tag is the newest successful release run's, from its title", () => {
    expect(
      prodTagOf([
        "cloud-release-prod (ignored: failure)",
        "cloud-release-prod redline-staging v0.326.0",
        "cloud-release-prod v0.325.0",
      ]),
    ).toBe("v0.326.0");
    expect(prodTagOf(["cloud-release-prod v0.325.0"])).toBe("v0.325.0");
    expect(prodTagOf(["cloud-release-prod (ignored: skipped)"])).toBeNull();
  });
});
