import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// Hosted excludes the recall bindings (AI, RECALL_INDEX; cloud#744). That is
// safe only while the pinned server works without them. recall-absent-guard.sh
// checks it on every pin, by behaviour:
//   - a server that reads neither binding (pins before public #3856): pass;
//   - a server that reads them: both must be optional in env.ts, and the
//     public suite's own no-bindings tests ("no bindings means keyword mode",
//     "never throws, without the bindings") must exist, run and pass.
// Anything else fails, so a pin that makes recall required can't land.
const SCRIPT = resolve(import.meta.dirname, "recall-absent-guard.sh");
const root = resolve(import.meta.dirname, "../..");

const ENV_OPTIONAL =
  "export interface Env {\n  AI?: Ai;\n  RECALL_INDEX?: Vectorize;\n}\n";
const TESTS = `describe("keyword fallback", () => {
  it("9: no bindings means keyword mode, same entries as before", async () => {});
  it("does nothing, and never throws, without the bindings", async () => {});
});
`;

type Tree = Record<string, string>;
function run(
  tree: Tree,
  vitest: { code: number; passed: number; names?: string[] } | null,
  prep?: (ovl: string) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "recall-guard-"));
  try {
    for (const [f, body] of Object.entries(tree)) {
      mkdirSync(dirname(join(dir, "ovl", f)), { recursive: true });
      writeFileSync(join(dir, "ovl", f), body);
    }
    prep?.(join(dir, "ovl"));
    mkdirSync(join(dir, "bin"));
    // Fake pnpm: logs its args, writes vitest's JSON report where asked.
    const names = vitest?.names ?? [
      "keyword fallback 9: no bindings means keyword mode, same entries as before",
      "keyword fallback does nothing, and never throws, without the bindings",
    ];
    const report = JSON.stringify({
      numPassedTests: vitest?.passed ?? 0,
      testResults: [
        {
          assertionResults: names.slice(0, vitest?.passed ?? 0).map((n) => ({
            fullName: n,
            status: "passed",
          })),
        },
      ],
    });
    writeFileSync(join(dir, "report.json"), report);
    writeFileSync(
      join(dir, "bin", "pnpm"),
      `#!/bin/bash
echo "$PWD $*" >> "${dir}/log"
for a in "$@"; do case "$a" in --outputFile=*) cp "${dir}/report.json" "\${a#--outputFile=}" ;; esac; done
exit ${vitest?.code ?? 0}
`,
      { mode: 0o755 },
    );
    writeFileSync(join(dir, "log"), "");
    const r = spawnSync("bash", [SCRIPT, join(dir, "ovl")], {
      env: { PATH: `${join(dir, "bin")}:${process.env.PATH}` },
      encoding: "utf8",
    });
    return {
      code: r.status,
      out: r.stdout + r.stderr,
      log: readFileSync(join(dir, "log"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const READS: Tree = {
  "apps/server/src/env.ts": ENV_OPTIONAL,
  "apps/server/src/services/user-word-recall.ts":
    "export const f = (env: Env) => env.AI && env.RECALL_INDEX;\n",
  "apps/server/test/user-words.recall.test.ts": TESTS,
};

describe("recall-absent-guard.sh (cloud#744)", () => {
  it("a pin whose server reads neither binding passes without running anything", () => {
    const r = run(
      { "apps/server/src/env.ts": "export interface Env {}\n" },
      null,
    );
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("reads neither");
    expect(r.log).toBe("");
  });

  it("a pin that reads them runs the public no-bindings tests and passes when both pass", () => {
    const r = run(READS, { code: 0, passed: 2 });
    expect(r.code, r.out).toBe(0);
    expect(r.log).toMatch(
      /\/ovl\/apps\/server exec vitest run test\/user-words\.recall\.test\.ts /,
    );
    expect(r.log).toContain("--reporter=json");
    expect(r.log).toContain(
      "-t no bindings means keyword mode|never throws, without the bindings",
    );
  });

  // Review hold at 9f6bdf52: the shortcut matched only `env.AI`, so a server
  // declaring a required AI and calling `bindings.AI.run` passed as "reads
  // neither", and grep read errors counted as no match.
  it("regression: a required AI read through another receiver, with no RECALL_INDEX, fails", () => {
    const r = run(
      {
        "apps/server/src/env.ts": "export interface Env {\n  AI: Ai;\n}\n",
        "apps/server/src/services/recall.ts":
          "export const f = (bindings: Env) => bindings.AI.run('m', {});\n",
        "apps/server/test/user-words.recall.test.ts": TESTS,
      },
      { code: 0, passed: 2 },
    );
    expect(r.code, r.out).toBe(1);
    expect(r.out).not.toContain("reads neither");
  });

  it("the shortcut needs absence shown: any AI or RECALL_INDEX in env.ts or a source read takes the full check", () => {
    for (const tree of [
      // Declared but not (yet) read.
      {
        "apps/server/src/env.ts":
          "export interface Env {\n  RECALL_INDEX: Vectorize;\n}\n",
      },
      // Read without a declaration in env.ts, by property or by key.
      {
        "apps/server/src/env.ts": "export interface Env {}\n",
        "apps/server/src/a.ts": "const x = (b: any) => b.AI;\n",
      },
      {
        "apps/server/src/env.ts": "export interface Env {}\n",
        "apps/server/src/a.ts": 'const x = (b: any) => b["AI"];\n',
      },
    ] as Tree[]) {
      const r = run(tree, { code: 0, passed: 2 });
      expect(r.code, JSON.stringify(tree)).toBe(1);
      expect(r.out).not.toContain("reads neither");
    }
  });

  it("fails on a read error, never treating it as no match", () => {
    const r = run(
      {
        "apps/server/src/env.ts": "export interface Env {}\n",
        "apps/server/src/locked.ts": "export {};\n",
      },
      null,
      (ovl) => chmodSync(join(ovl, "apps/server/src/locked.ts"), 0o000),
    );
    expect(r.code, r.out).toBe(1);
    expect(r.out).not.toContain("reads neither");
  });

  it("fails when apps/server/src/env.ts is missing", () => {
    expect(run({ "apps/server/src/a.ts": "export {};\n" }, null).code).toBe(1);
  });

  it("fails when a binding is required (not optional) in env.ts", () => {
    for (const env of [
      "export interface Env {\n  AI: Ai;\n  RECALL_INDEX?: Vectorize;\n}\n",
      "export interface Env {\n  AI?: Ai;\n  RECALL_INDEX: Vectorize;\n}\n",
    ])
      expect(
        run({ ...READS, "apps/server/src/env.ts": env }, { code: 0, passed: 2 })
          .code,
      ).toBe(1);
  });

  it("fails when the public suite has no no-bindings test to run", () => {
    const noFile = { ...READS };
    delete noFile["apps/server/test/user-words.recall.test.ts"];
    expect(run(noFile, { code: 0, passed: 2 }).code).toBe(1);
    expect(
      run(
        {
          ...READS,
          "apps/server/test/user-words.recall.test.ts":
            'it("does nothing, and never throws, without the bindings", () => {});\n',
        },
        { code: 0, passed: 2 },
      ).code,
    ).toBe(1);
  });

  it("fails when the tests fail, or fewer than both actually passed", () => {
    expect(run(READS, { code: 1, passed: 2 }).code).toBe(1);
    expect(run(READS, { code: 0, passed: 1 }).code).toBe(1);
    expect(run(READS, { code: 0, passed: 0 }).code).toBe(1);
  });

  it("CI runs it in the root-0 overlay shard, after the server is generated", () => {
    // In the overlay tree ci.yml is public's (the overlay never copies this
    // repo's); this repo's checkout sits beside it at ../private. The private
    // one is the file with the overlay-shard job.
    const src = [
      join(root, "../private/.github/workflows/ci.yml"),
      join(root, ".github/workflows/ci.yml"),
    ]
      .filter((f) => existsSync(f))
      .map((f) => readFileSync(f, "utf8"))
      .find((t) => /^ {2}overlay-shard:$/m.test(t));
    expect(src, "this repo's ci.yml").toBeDefined();
    const ci = parse(src as string);
    const steps: Record<string, any>[] = ci.jobs["overlay-shard"].steps;
    const st = steps.find(
      (s) => s.name === "recall bindings absent: the pinned server still works",
    );
    expect(st).toBeDefined();
    expect(st?.if).toBe(
      "${{ steps.ro.outputs.pin_only != 'true' && matrix.shard == 'root-0' }}",
    );
    expect(st?.run).toBe(
      "bash private/scripts/ci/recall-absent-guard.sh public",
    );
    const at = (n: string) => steps.findIndex((s) => s.name === n);
    expect(steps.indexOf(st as never)).toBeGreaterThan(at("build"));
  });
});
