import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guardProdClean } from "../src/prod.ts";
import {
  gatePasses,
  NO_PROD_CASES,
  NO_PROD_REASON,
  runKindOf,
} from "../src/report.ts";

// capabilities.json is what release.yml's drill precheck reads at a tag
// (scripts/ci/drill-suite-check.sh, cloud #741). Each capability it claims is
// held true here, so a tag can't claim one its suite lacks.
const caps = JSON.parse(
  readFileSync(join(import.meta.dirname, "../capabilities.json"), "utf8"),
);

describe("capabilities.json", () => {
  it("claims noProd, and only known keys", () => {
    expect(caps).toEqual({ noProd: true });
  });

  it("noProd holds: REDLINE_NO_PROD=1 makes prod-clean not-applicable, accepted by the gate", async () => {
    expect(
      await guardProdClean({ mode: "staging", noProd: true }, () => {
        throw new Error("no prod request on a no-prod run");
      }),
    ).toEqual({ level: "not-applicable", reason: NO_PROD_REASON });
    const run = runKindOf({ REDLINE_NO_PROD: "1" });
    for (const k of NO_PROD_CASES)
      expect(
        gatePasses(
          [{ ...k, level: "not-applicable", reason: NO_PROD_REASON }],
          run,
        ),
      ).toBe(true);
  });
});
