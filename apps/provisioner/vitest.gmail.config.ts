import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Node creation test hands off the actual plain bindings. A direct
// invocation without that fixture must fail.
const plain = JSON.parse(process.env.GMAIL_FIXTURE ?? "");
const server = path.join(import.meta.dirname, "../server");
const migrations = await readD1Migrations(path.join(server, "migrations"));

export default defineConfig({
  define: { __OA_TEST_HOOKS_ALLOWED__: "true" },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "../server/wrangler.test.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          PLAIN: plain,
          SIGNING_KEY: process.env.GMAIL_KEY!,
        },
      },
    }),
  ],
  test: {
    include: ["test/gmail.worker.ts"],
    testTimeout: 20_000,
    setupFiles: [path.join(server, "test/setup.ts")],
  },
});
