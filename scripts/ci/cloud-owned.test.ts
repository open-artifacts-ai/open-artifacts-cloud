import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { cloudFiles } from "./cloud-owned.ts";

const cloud = [
  ".github/workflows/release.yml",
  "apps/dispatch/src/index.ts",
  "apps/dispatch/wrangler.jsonc",
  "packages/provision/src/direct-fetch.ts",
  "scripts/ci/a test.ts",
];
for (const standalone of [true, false]) {
  it(
    standalone
      ? "lists tracked cloud files only"
      : "excludes tracked public files and overlay build output",
    ({ onTestFinished }) => {
      const root = mkdtempSync(join(tmpdir(), "cloud-owned-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const write = (paths: string[]) => {
        for (const path of paths) {
          mkdirSync(dirname(join(root, path)), { recursive: true });
          writeFileSync(join(root, path), "");
        }
      };
      execFileSync("git", ["init", "-q", root]);
      const tracked = standalone
        ? ["PUBLIC_PIN", ...cloud]
        : [
            ".github/workflows/ci.yml",
            "apps/server/src/server.ts",
            "scripts/ci/public.ts",
            "pnpm-lock.yaml",
          ];
      write(tracked);
      execFileSync("git", ["-C", root, "add", "."]);
      write(
        standalone
          ? ["local.ts"]
          : [
              ...cloud,
              "node_modules/a.ts",
              "apps/dispatch/dist/x.js",
              ".turbo/x",
              "coverage/y",
              ".wrangler/z",
            ],
      );
      expect(cloudFiles(root)).toEqual(
        standalone ? [...tracked].sort() : cloud,
      );
      expect(cloudFiles(root, "scripts/ci/")).toEqual(["scripts/ci/a test.ts"]);
    },
  );
}
