import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { pinnedContract } from "../contract/read.ts";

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
export const HOSTED_RELEASE_BINDING_TYPES: Readonly<
  Record<string, "plain_text" | "secret_text">
> = {
  HOSTED: "plain_text",
  INSTALL_ID: "plain_text",
  FEATURES: "plain_text",
  TIER: "plain_text",
  EMAIL_DAILY_CAP: "plain_text",
  CODE_EMAILS_PER_DAY: "plain_text",
  AUTH_PROVIDERS: "plain_text",
  AUTH_DOMAINS: "plain_text",
  AUTH_DOMAIN_JOIN: "plain_text",
  AUTH_DOMAIN_JOIN_SOURCE: "plain_text",
  AUTH_BROKER_URL: "plain_text",
  DIRECTORY_BROKER_URL: "plain_text",
  GOOGLE_CLIENT_ID: "plain_text",
  MICROSOFT_CLIENT_ID: "plain_text",
  GITHUB_CLIENT_ID: "plain_text",
  APPLE_CLIENT_ID: "plain_text",
  NIGHTLY_PUBKEY: "plain_text",
  SESSION_SECRET: "secret_text",
  CONTENT_SIGNING_KEY: "secret_text",
  INSTALL_OPTOUT_KEY: "secret_text",
  DIRECTORY_TOKEN_KEY: "secret_text",
  BYOK_ENCRYPTION_KEY: "secret_text",
};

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
  declared: Readonly<Record<string, { type: string }>> = pinnedContract().data
    .bindings,
) {
  expect(bindings.length).toBeGreaterThan(0);
  for (const { name, type } of bindings) {
    expect(testOnlyNames.has(name), name).toBe(false);
    const hosted = Object.hasOwn(HOSTED_RELEASE_BINDING_TYPES, name);
    const fromTemplate = Object.hasOwn(declared, name);
    expect(hosted || fromTemplate, name).toBe(true);
    // A public declaration cannot downgrade a hosted secret.
    if (hosted) expect(type, name).toBe(HOSTED_RELEASE_BINDING_TYPES[name]);
    if (fromTemplate) expect(type, name).toBe(declared[name]?.type);
  }
}
