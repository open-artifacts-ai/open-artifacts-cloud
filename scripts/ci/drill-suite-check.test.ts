import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// cloud #741 review: a drill calls the red-line suite with the prod probe
// off, and that suite is the TAG's (redline-staging checks out
// refs/tags/<tag>). A tag cut before #741 has no REDLINE_NO_PROD handling, so
// its prod-clean case throws "prod probe not configured" after staging was
// already deployed. drill-suite-check.sh runs in the build job, before any
// deploy, and refuses such a tag. It reads one file at the tag's commit,
// tests/redline/capabilities.json, through the contents API: read-only.
const SCRIPT = resolve(import.meta.dirname, "drill-suite-check.sh");
const REPO = "open-artifacts-ai/open-artifacts-cloud";
const SHA = "a".repeat(40);
const root = resolve(import.meta.dirname, "../..");

// Fake gh: $STATE/answer is the file body, or "404" / "500" for an error.
const GH = `#!/bin/bash
echo "$*" >> "$STATE/log"
a=$(cat "$STATE/answer")
case "$a" in
  404) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  500) echo 'gh: Server Error (HTTP 500)' >&2; exit 1 ;;
  *) printf '%s' "$a" ;;
esac
`;

function run(answer: string, args: string[] = [REPO, "v0.333.0", SHA]) {
  const state = mkdtempSync(join(tmpdir(), "drill-suite-"));
  try {
    writeFileSync(join(state, "gh"), GH, { mode: 0o755 });
    writeFileSync(join(state, "answer"), answer);
    writeFileSync(join(state, "log"), "");
    const r = spawnSync("bash", [SCRIPT, ...args], {
      env: { PATH: `${state}:${process.env.PATH}`, STATE: state },
      encoding: "utf8",
    });
    return {
      code: r.status,
      out: r.stdout + r.stderr,
      log: readFileSync(join(state, "log"), "utf8"),
    };
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

describe("drill-suite-check.sh: a drill's tag must carry the no-prod red-line suite (#741)", () => {
  it("mixed versions: a tag from before #741 (no capabilities file) is refused, naming the fix", () => {
    const r = run("404");
    expect(r.code).toBe(1);
    expect(r.out).toContain("v0.333.0");
    expect(r.out).toContain("no-prod");
    expect(r.out).toContain("#741");
  });

  it("this tree's own capabilities file passes", () => {
    const own = readFileSync(
      join(root, "tests/redline/capabilities.json"),
      "utf8",
    );
    const r = run(own);
    expect(r.code, r.out).toBe(0);
  });

  it("reads exactly the tag commit's file, raw, with no write", () => {
    const r = run('{"noProd":true}');
    expect(r.code).toBe(0);
    expect(r.log.trim()).toBe(
      `api -H Accept: application/vnd.github.raw+json repos/${REPO}/contents/tests/redline/capabilities.json?ref=${SHA}`,
    );
  });

  it("fails closed: no noProd, a non-true noProd, bad JSON, any other API error, a bad sha", () => {
    for (const a of [
      "{}",
      '{"noProd":"true"}',
      '{"noProd":false}',
      "not json",
      "500",
    ])
      expect(run(a).code, a).toBe(1);
    expect(run('{"noProd":true}', [REPO, "v1.2.3", "main"]).code).toBe(1);
    expect(run('{"noProd":true}', [REPO, "v1.2.3"]).code).toBe(1);
  });
});
