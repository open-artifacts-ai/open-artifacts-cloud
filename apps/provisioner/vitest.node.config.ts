import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { cloudflareShims } from "./test/node/shims/resolve.js";

const ROOT = new URL("../../", import.meta.url);

/**
 * Config and bundle checks that need Node (fs, wrangler), and the Workflow
 * suites on fake-cf (node:sqlite), with cloudflare:* shimmed for the
 * provisioner's own code only (shims/resolve.ts) and @oa/provision from
 * source (the gates mock applies to it).
 */
export default defineConfig({
  plugins: [cloudflareShims()],
  resolve: {
    alias: [
      {
        find: /^@oa\/provision$/,
        replacement: fileURLToPath(
          new URL("packages/provision/src/index.ts", ROOT),
        ),
      },
    ],
  },
  test: {
    include: ["test/node/**/*.test.ts"],
    environment: "node",
    // wrangler deploy --dry-run bundles the Worker: seconds, not ms.
    testTimeout: 60_000,
  },
});
