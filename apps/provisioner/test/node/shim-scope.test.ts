import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { cloudflareShims } from "./shims/resolve.js";

const at = (rel: string) =>
  fileURLToPath(new URL(`../../../../${rel}`, import.meta.url));
const { resolveId } = cloudflareShims();

it("answers the provisioner's own files", () => {
  expect(
    resolveId("cloudflare:workers", at("apps/provisioner/src/job-wait.ts")),
  ).toBe(at("apps/provisioner/test/node/shims/cloudflare-workers.ts"));
  expect(
    resolveId("cloudflare:workflows", at("apps/provisioner/src/errors.ts?v=1")),
  ).toBe(at("apps/provisioner/test/node/shims/cloudflare-workflows.ts"));
  expect(resolveId("vitest", at("apps/server/src/index.ts"))).toBeNull();
});

it.each([
  ["the public server", "cloudflare:workers", "apps/server/src/index.ts"],
  [
    "a package under node_modules",
    "cloudflare:workers",
    "apps/provisioner/node_modules/agents/dist/index.js",
  ],
  [
    "a module with no shim",
    "cloudflare:sockets",
    "apps/provisioner/src/workflow.ts",
  ],
])("refuses %s", (_n, source, importer) => {
  expect(() => resolveId(source, at(importer))).toThrow(
    `${at(importer)} imports ${source}`,
  );
});
