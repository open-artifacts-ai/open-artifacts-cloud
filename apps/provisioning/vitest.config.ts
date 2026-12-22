import { readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The real platform schema, so every route's SQL runs against the real tables.
const migrations = await readD1Migrations(
  path.join(import.meta.dirname, "../platform-db/migrations"),
);

// Transitional v0.615.0 compatibility: while main is pinned before v0.616.0
// (which added the `@oa/provisioning-contract/mock-parity` export), alias it
// to the pre-v0.616.0 test helper. Inactive once PUBLIC_PIN >= v0.616.0.
const contractDir = path.resolve(
  import.meta.dirname,
  "../../packages/provisioning-contract",
);
const contractPkg = JSON.parse(
  readFileSync(path.join(contractDir, "package.json"), "utf8"),
) as { exports?: Record<string, unknown> };
const mockParityFallbackAlias = contractPkg.exports?.["./mock-parity"]
  ? undefined
  : {
      "@oa/provisioning-contract/mock-parity": path.join(
        contractDir,
        "test/mock-parity.ts",
      ),
    };

export default defineConfig({
  ...(mockParityFallbackAlias
    ? { resolve: { alias: mockParityFallbackAlias } }
    : {}),
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
    }),
  ],
  test: { include: ["test/**/*.test.ts"], exclude: ["test/node/**"] },
});
