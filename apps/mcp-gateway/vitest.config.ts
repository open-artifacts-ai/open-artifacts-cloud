import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The real schemas: this app's GATEWAY_DB and the platform D1 (read only here).
const gatewayMigrations = await readD1Migrations(
  path.join(import.meta.dirname, "migrations"),
);
const platformMigrations = await readD1Migrations(
  path.join(import.meta.dirname, "../platform-db/migrations"),
);

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: {
          GATEWAY_MIGRATIONS: gatewayMigrations,
          PLATFORM_MIGRATIONS: platformMigrations,
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/node/**"],
  },
});
