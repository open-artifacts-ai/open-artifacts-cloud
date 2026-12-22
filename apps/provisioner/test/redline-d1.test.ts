import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { splitSql } from "../../../packages/provision/test/fake-cf.js";
import {
  BACKFILL,
  BACKLOG,
  DISCARD_INTERACTIVE,
  DISCOVERY,
  INVENTORY,
  RENEW_FIXTURE,
  SELECT_DUE,
  SELECT_DUE_RUNS,
} from "../../scheduler/src/provapi/fixture-expiry.js";
import { busUpdate } from "../../scheduler/src/provapi/fixture-suspension.js";
import { INSERT_FIXTURE_EXPIRY } from "../../scheduler/src/provapi/jobs.js";
import { CLAIM_EXPIRY, READ_EXPIRY } from "../src/recheck.js";
import {
  SEAL_CREDENTIAL,
  SEAL_RETAINED,
  sharedRotation,
} from "../src/redline.js";

// Node's SQLite can accept deeply nested predicates that fail at D1's
// expression depth limit. Exercise the exact statements on a migrated Worker DB.
const { SIGNUPS_DB: db, FIXTURE_PLATFORM_SQL } = env as unknown as {
  SIGNUPS_DB: D1Database;
  FIXTURE_PLATFORM_SQL: string;
};
beforeAll(async () => {
  for (const sql of splitSql(FIXTURE_PLATFORM_SQL)) await db.prepare(sql).run();
});
it.each([
  ["interactive rotation", sharedRotation("interactive"), 9],
  ["run rotation", sharedRotation("run"), 9],
  ["credential sealing", SEAL_CREDENTIAL, 4],
  ["replacement rotation", sharedRotation("replacement"), 9],
  ["retained rotation", sharedRotation("retained"), 9],
  ["retained sealing", SEAL_RETAINED, 4],
  ["bus suspend", busUpdate(true), 3],
  ["bus resume", busUpdate(false), 3],
  ["fixture discovery", DISCOVERY, 1],
  ["fixture backfill", BACKFILL, 1],
  ["fixture renewal", RENEW_FIXTURE, 6],
  ["fixture backlog", BACKLOG, 2],
  ["fixture inventory", INVENTORY, 1],
  ["fixture selection", SELECT_DUE, 2],
  ["run selection", SELECT_DUE_RUNS, 2],
  ["fixture expiry insert", INSERT_FIXTURE_EXPIRY, 16],
  ["fixture expiry read", READ_EXPIRY, 5],
  ["fixture expiry claim", CLAIM_EXPIRY, 13],
  ["signed discard", DISCARD_INTERACTIVE, 4],
] as const)(
  "D1 accepts %s against the platform schema",
  async (_, sql, count) => {
    const result = await db
      .prepare(sql)
      .bind(...Array(count).fill(null))
      .run();
    expect(result.meta.changes).toBe(0);
  },
);
