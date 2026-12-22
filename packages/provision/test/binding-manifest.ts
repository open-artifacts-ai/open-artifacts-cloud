import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { pinnedContract } from "../contract/read.ts";
import { HOSTED_ADDED } from "../src/metadata.js";

const MANIFEST_PATH = new URL(
  "../../../apps/server/bindings.manifest.json",
  import.meta.url,
);
type BindingCategory =
  | "required"
  | "optional_provisioned"
  | "optional_zero_cost"
  | "test_only";
type ManifestEntry = {
  category: BindingCategory;
  section: string;
  reason: string;
};
export type BindingsManifest = {
  version: number;
  bindings: Record<string, ManifestEntry>;
};
export const manifest = JSON.parse(
  readFileSync(MANIFEST_PATH, "utf8"),
) as BindingsManifest;

// Test expectations come from the public declarations and the hosted test
// surface, independently of the provisioner's hook filter. Check the names
// and types only. Metadata values can contain arbitrary URLs and secrets.
const hosted = new Set<string>([...HOSTED_ADDED, "DIRECTORY_TOKEN_KEY"]);
export const testOnlyNames: ReadonlySet<string> = new Set([
  "TEST_HOOKS",
  "TEST_HOOK_KEY",
  "TEST_DOMAIN",
  "RL_HOOKS",
  ...Object.entries(manifest.bindings)
    .filter(([, entry]) => entry.category === "test_only")
    .map(([name]) => name),
]);

export function expectReleaseBindings(
  bindings: readonly { name: string; type: string }[],
) {
  const declared = pinnedContract().data.bindings;
  for (const { name, type } of bindings) {
    expect(testOnlyNames.has(name), name).toBe(false);
    if (Object.hasOwn(declared, name))
      expect(type, name).toBe(declared[name]?.type);
    else expect(hosted.has(name), name).toBe(true);
  }
}
