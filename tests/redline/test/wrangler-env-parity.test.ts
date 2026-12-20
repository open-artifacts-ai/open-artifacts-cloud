import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripJsonc as bundleStripJsonc } from "@oa/bundle";
import { describe, expect, it } from "vitest";
import { stripJsonc } from "../../../scripts/ops/wrangler-env.ts";

const cfg = (app: string) =>
  readFileSync(
    join(import.meta.dirname, "../../../apps", app, "wrangler.jsonc"),
    "utf8",
  );
describe("stripJsonc parity with @oa/bundle", () => {
  it("matches @oa/bundle's stripJsonc across tricky JSONC fixtures and committed configs", () => {
    const fixtures = [
      '{"a":"https://example.com/x//y","b":"/* not a comment */"}',
      '{"esc":"quote \\" // still string","bs":"path\\\\", // eol\n "c": 1,}',
      '{\r\n  // crlf line comment\r\n  "a": [1, 2, /* c */ ],\r\n}',
      '{"a":1 // bare cr comment\r"b":2}',
      '{"a":/* block comment preserves space */1,"b":2/*unterminated',
      '{"a":1, // trailing comma before comment\n /* block */ }',
      '{"a":[1,2,]}\n// eof comment without newline',
      cfg("provisioning"),
      cfg("provisioner"),
      cfg("dispatch"),
    ];
    for (const src of fixtures) {
      expect(stripJsonc(src), src.slice(0, 60)).toBe(bundleStripJsonc(src));
    }
  });
});
