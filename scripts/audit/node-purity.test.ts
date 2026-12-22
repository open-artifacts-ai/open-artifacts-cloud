// The public code this repo runs in plain Node must load in plain Node: one
// `node -e "await import(...)"` per consumer, with no Vite alias, mock or shim
// that could hide a transitive cloudflare:* import (nine pin runs failed that
// way on v0.550.0 to v0.552.5). Resolved from the consuming package, so it is
// the merged lockfile's tree that is proven, not public's own.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { cloudFiles } from "../ci/cloud-owned.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** Imports each specifier in one bare Node; returns "<specifier>: <error>". */
function nodeImportFailures(cwd: string, specifiers: string[]): string[] {
  const script = `
    const failures = [];
    for (const s of ${JSON.stringify(specifiers)})
      await import(s).catch((e) => failures.push(s + ": " + e.message));
    process.stdout.write(JSON.stringify(failures), () => process.exit(0));
  `;
  const { NODE_OPTIONS: _options, NODE_PATH: _path, ...env } = process.env;
  const r = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--no-warnings",
      "--input-type=module",
      "-e",
      script,
    ],
    { cwd, env, encoding: "utf8", timeout: 20_000 },
  );
  if (r.status !== 0)
    throw new Error(`node exited ${r.status ?? r.signal}: ${r.stderr}`);
  return JSON.parse(r.stdout) as string[];
}

/** Every export of a workspace library, as Node is to load it. */
function nodeExports(name: string): string[] {
  const dir = join(ROOT, "packages", name);
  const { exports } = JSON.parse(
    readFileSync(join(dir, "package.json"), "utf8"),
  ) as { exports: Record<string, unknown> };
  return Object.entries(exports).map(([key, entry]) => {
    // auth-core exports TypeScript to bundlers; Node's copy is the tsc output.
    const source =
      typeof entry === "string" && /^\.\/src\/(.+)\.ts$/.exec(entry)?.[1];
    return source
      ? pathToFileURL(join(dir, "dist", `${source}.js`)).href
      : `@oa/${name}${key.slice(1)}`;
  });
}

describe("public code this repo runs in Node", () => {
  // Built by `pnpm --filter @oa/provision build`, as CI's root shards do.
  it.each([
    "auth-core",
    "bundle",
    "provisioning-contract",
    "shared",
    "provision",
  ])("@oa/%s: every export loads", (name) => {
    expect(
      existsSync(join(ROOT, "packages", name, "dist")),
      "run `pnpm --filter @oa/provision build` first",
    ).toBe(true);
    const specifiers = nodeExports(name);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(
      nodeImportFailures(join(ROOT, "packages/provision"), specifiers),
    ).toEqual([]);
  });

  it("red-line: every server and dashboard module it uses loads", () => {
    // red-line runs as `node scripts/redline.ts`, straight from source.
    const specifiers = new Set<string>();
    for (const file of cloudFiles(ROOT, "tests/redline/"))
      if (/^tests\/redline\/(src|scripts|live|smoke)\/.*\.ts$/.test(file))
        for (const [, s] of readFileSync(join(ROOT, file), "utf8").matchAll(
          /["'](@oa\/(?:server|dashboard)\/[^"']+\.ts)["']/g,
        ))
          specifiers.add(s as string);
    expect([...specifiers]).toContain(
      "@oa/server/src/auth/route-policy-table.ts",
    );
    expect(
      nodeImportFailures(join(ROOT, "tests/redline"), [...specifiers]),
    ).toEqual([]);
  });

  it("names a package that reaches cloudflare:* through a dependency", ({
    onTestFinished,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), "oa-node-purity-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    for (const [name, code] of [
      ["clean", "export const ok = true;"],
      ["leaky", 'export * from "sdk";'],
      ["sdk", 'export { DurableObject } from "cloudflare:workers";'],
    ] as const) {
      const pkg = join(dir, "node_modules", name);
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({ name, type: "module", exports: "./index.js" }),
      );
      writeFileSync(join(pkg, "index.js"), code);
    }
    const failures = nodeImportFailures(dir, ["clean", "leaky"]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^leaky: .*'cloudflare:'/);
  });
});
