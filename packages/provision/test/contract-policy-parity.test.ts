import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TUNABLES } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  compareContracts,
  isReservedHostedBindingName,
  RESERVED_HOSTED_BINDING_NAMES,
  VERIFIED_SHARED_DO_BINDINGS,
} from "../contract/policy.ts";
import { pinnedContract, ROOT } from "../contract/read.ts";
import { parseHostedContract } from "../contract/schema.ts";
import { evaluateVerdict, type VerdictSubject } from "../contract/verdict.ts";
import {
  HOSTED_ADDED,
  HOSTED_VARS,
  KNOWN_SECRETS,
  parseTemplate,
  stripJsonc,
  TEMPLATE_BINDINGS_EXCLUDED,
  userWorkerMetadata,
} from "../src/metadata.ts";
import { HOSTED_DEFAULT_VARS } from "../src/names.ts";
import type { InstallId } from "../src/types.ts";
import {
  CREATE_SECRETS,
  expectedSecretNames,
  INSTALL_OPTOUT_KEY,
  LEGACY_PUSH_SECRETS,
  POSTHOG_KEY,
  QUONFIG_SDK_KEY,
} from "../src/wfp.ts";
import {
  HOSTED_RELEASE_BINDING_TYPES,
  testOnlyNames,
} from "./binding-manifest.ts";

const UPPER_BINDING = /^[A-Z_][A-Z0-9_]*$/;

function extractBindingLiterals(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(
    /type:\s*"(?:plain_text|secret_text)",\s*name:\s*"([A-Z_][A-Z0-9_]*)"/g,
  )) {
    if (match[1]) names.add(match[1]);
  }
  return [...names].sort();
}

describe("contract policy parity with hosted runtime", () => {
  it("keeps policy.ts standalone with zero runtime imports", () => {
    const src = readFileSync(
      join(ROOT, "packages/provision/contract/policy.ts"),
      "utf8",
    );
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) {
      expect(
        spec.startsWith("node:") || /^\.\/[^/]+\.ts$/.test(spec),
        `unexpected import in policy.ts: ${spec}`,
      ).toBe(true);
    }
  });

  it("covers every hosted-injected, tunable, secret, excluded, and prod-forbidden binding name", () => {
    const metadataSrc = readFileSync(
      join(ROOT, "packages/provision/src/metadata.ts"),
      "utf8",
    );
    const wfpSrc = readFileSync(
      join(ROOT, "packages/provision/src/wfp.ts"),
      "utf8",
    );
    const allHostedNames = new Set<string>([
      ...HOSTED_ADDED,
      ...Object.keys(HOSTED_VARS),
      ...KNOWN_SECRETS,
      ...CREATE_SECRETS,
      ...LEGACY_PUSH_SECRETS,
      INSTALL_OPTOUT_KEY,
      POSTHOG_KEY,
      QUONFIG_SDK_KEY,
      ...expectedSecretNames({
        broker: true,
        codes: true,
        testHooks: true,
        optout: true,
        member: true,
        quonfig: true,
      }),
      ...Object.keys(TEMPLATE_BINDINGS_EXCLUDED).filter((k) =>
        UPPER_BINDING.test(k),
      ),
      ...Object.keys(TUNABLES),
      ...Object.keys(HOSTED_DEFAULT_VARS.staging),
      ...Object.keys(HOSTED_DEFAULT_VARS.prod),
      ...Object.keys(HOSTED_RELEASE_BINDING_TYPES),
      ...testOnlyNames,
      ...extractBindingLiterals(metadataSrc),
      ...extractBindingLiterals(wfpSrc),
      "PLAN",
      "ENVIRONMENT",
      "OAUTH_COPY_KEY",
      "WORKSPACE_DB",
      "TENANT_CONFIG",
      "IMAGES",
    ]);

    const missing = [...allHostedNames]
      .filter((name) => !isReservedHostedBindingName(name))
      .sort();
    expect(missing).toEqual([]);
  });

  it("covers every non-template binding emitted by userWorkerMetadata on prod and staging", () => {
    const template = parseTemplate(
      readFileSync(join(ROOT, "apps/server/wrangler.template.jsonc"), "utf8"),
    );
    const templateBindingNames = new Set<string>([
      ...Object.keys((template.vars ?? {}) as Record<string, string>),
      ...(template.browser ? [template.browser.binding] : []),
      ...(template.assets ? [template.assets.binding] : []),
      ...((template.send_email ?? []) as { name: string }[]).map((b) => b.name),
      ...((template.d1_databases ?? []) as { binding: string }[]).map(
        (b) => b.binding,
      ),
      ...((template.r2_buckets ?? []) as { binding: string }[]).map(
        (b) => b.binding,
      ),
      ...((template.kv_namespaces ?? []) as { binding: string }[]).map(
        (b) => b.binding,
      ),
      ...((template.durable_objects?.bindings ?? []) as { name: string }[]).map(
        (b) => b.name,
      ),
      ...((template.ratelimits ?? []) as { name: string }[]).map((b) => b.name),
    ]);

    const baseInstall = {
      id: "i123456789ab" as InstallId,
      appHost: "demo.open-artifacts.app",
      contentHost: "demo.open-artifacts.page",
      ownerEmail: "owner@example.com",
    };
    const baseResource = {
      d1Id: "00000000-0000-0000-0000-000000000001",
      kvId: null,
      version: "0.616.2",
      rlNs: 2_000_000,
      doMigrationTag: "v7",
      target: "namespace" as const,
      mainModule: "index.js",
      keepAssets: true,
      template,
    };

    const prodCreate = userWorkerMetadata(
      {
        ...baseInstall,
        vars: {
          TIER: "team",
          EMAIL_DAILY_CAP: "50",
          CODE_EMAILS_PER_DAY: "20",
          AUTH_PROVIDERS: "google,code",
          AUTH_DOMAINS: "example.com",
          AUTH_DOMAIN_JOIN: "member",
          AUTH_DOMAIN_JOIN_SOURCE: "owner",
          AUTH_BROKER_URL: "https://auth.open-artifacts.app",
          DIRECTORY_BROKER_URL: "https://directory.open-artifacts.app",
          GOOGLE_CLIENT_ID: "12345-abc.apps.googleusercontent.com",
          OAUTH_STORE: "d1",
          EMAIL_CODE_DOMAIN: "on",
          FREE_STORAGE_BYTES: "1073741824",
        },
        testHooks: false,
      },
      {
        ...baseResource,
        env: "prod",
        mode: "create",
        secrets: {
          SESSION_SECRET: "a".repeat(32),
          CONTENT_SIGNING_KEY: "b".repeat(32),
        },
      },
    );
    const stagingTest = userWorkerMetadata(
      {
        ...baseInstall,
        appHost: "demo.open-artifacts-staging.app",
        contentHost: "demo.open-artifacts-staging.page",
        vars: {
          TIER: "team",
          DOCS_PREVIEW: "1",
          TEST_DOMAIN: "test.example.com",
        },
        testHooks: true,
      },
      {
        ...baseResource,
        rlNs: 1_000_000,
        env: "staging",
        mode: "create",
        secrets: {
          SESSION_SECRET: "a".repeat(32),
          CONTENT_SIGNING_KEY: "b".repeat(32),
          TEST_HOOK_KEY: "c".repeat(32),
        },
      },
    );

    const emittedHostedOnly = [...prodCreate.bindings, ...stagingTest.bindings]
      .map((b) => b.name)
      .filter((name) => !templateBindingNames.has(name));
    expect(emittedHostedOnly.length).toBeGreaterThan(0);
    for (const name of emittedHostedOnly) {
      expect(isReservedHostedBindingName(name), name).toBe(true);
    }
  });

  it("blocks INSTALL_ID, SESSION_SECRET, DOCS_PREVIEW, and unwired FUTURE_NS against the pinned contract and prod metadata", () => {
    const pinned = pinnedContract().data;
    const baseTemplate = parseTemplate(
      readFileSync(join(ROOT, "apps/server/wrangler.template.jsonc"), "utf8"),
    );
    const subject: VerdictSubject = {
      publicCommitSha: "a".repeat(40),
      contractBlobSha: "b".repeat(40),
      cloudPolicyRevision: `sha256:${"c".repeat(64)}`,
      pinnedVersion: { tag: "v0.616.2", sha: "d".repeat(40) },
    };

    // Unbound Future@v8 stays compatible (0 reviews).
    const unboundNext = parseHostedContract(
      JSON.stringify({
        ...pinned,
        durableObjects: {
          ...pinned.durableObjects,
          Future: { tag: "v8", storage: "sqlite" },
        },
      }),
    );
    expect(
      compareContracts(pinned, unboundNext).filter((c) => c.review),
    ).toEqual([]);
    expect(evaluateVerdict(subject, pinned, unboundNext, false).verdict).toBe(
      "pass",
    );

    const install = {
      id: "i123456789ab" as InstallId,
      appHost: "demo.open-artifacts.app",
      contentHost: "demo.open-artifacts.page",
      ownerEmail: "owner@example.com",
      vars: { TIER: "team" },
      testHooks: false,
    };
    const renderProd = (bindingName: string, mode: "create" | "update") => {
      const template = structuredClone(baseTemplate);
      template.migrations = [
        ...((template.migrations ?? []) as Record<string, unknown>[]),
        { tag: "v8", new_sqlite_classes: ["Future"] },
      ];
      template.durable_objects = {
        bindings: [
          ...((template.durable_objects?.bindings ?? []) as {
            name: string;
            class_name: string;
          }[]),
          { name: bindingName, class_name: "Future" },
        ],
      };
      return userWorkerMetadata(install, {
        d1Id: "00000000-0000-0000-0000-000000000001",
        kvId: null,
        version: "0.616.2",
        rlNs: 2_000_000,
        doMigrationTag: "v7",
        env: "prod",
        target: "namespace",
        mode,
        ...(mode === "create"
          ? {
              secrets: {
                SESSION_SECRET: "a".repeat(32),
                CONTENT_SIGNING_KEY: "b".repeat(32),
              },
            }
          : {}),
        mainModule: "index.js",
        keepAssets: true,
        template,
      });
    };

    // Confirm the exact production failures for INSTALL_ID, SESSION_SECRET, DOCS_PREVIEW.
    expect(() => renderProd("INSTALL_ID", "create")).toThrow(
      /duplicate binding name/i,
    );
    expect(() => renderProd("INSTALL_ID", "update")).toThrow(
      /duplicate binding name/i,
    );
    expect(() => renderProd("SESSION_SECRET", "create")).toThrow(
      /duplicate binding name/i,
    );
    expect(() => renderProd("DOCS_PREVIEW", "create")).toThrow(/staging only/i);
    expect(() => renderProd("DOCS_PREVIEW", "update")).toThrow(/staging only/i);
    expect(
      renderProd("FUTURE_NS", "create").bindings.some(
        (b) => b.name === "FUTURE_NS",
      ),
    ).toBe(true);

    // Policy and verdict reject ALL FOUR names (both same-release and later activation).
    for (const name of [
      "INSTALL_ID",
      "SESSION_SECRET",
      "DOCS_PREVIEW",
      "FUTURE_NS",
    ]) {
      const boundNext = parseHostedContract(
        JSON.stringify({
          ...unboundNext,
          bindings: {
            ...unboundNext.bindings,
            [name]: {
              type: "durable_object_namespace",
              className: "Future",
            },
          },
        }),
      );
      const sameReleaseReviews = compareContracts(pinned, boundNext).filter(
        (c) => c.review,
      );
      expect(sameReleaseReviews, name).toEqual([
        { table: "bindings", key: name, kind: "add", review: true },
      ]);
      expect(
        evaluateVerdict(subject, pinned, boundNext, false).verdict,
        name,
      ).toBe("review_required");

      const laterReviews = compareContracts(unboundNext, boundNext).filter(
        (c) => c.review,
      );
      expect(laterReviews, `${name} later`).toEqual([
        { table: "bindings", key: name, kind: "add", review: true },
      ]);
      expect(
        evaluateVerdict(subject, unboundNext, boundNext, false).verdict,
        `${name} later`,
      ).toBe("review_required");
    }
  });

  it("matches VERIFIED_SHARED_DO_BINDINGS against shared/redline Wrangler configs, index.mjs, and redline.mjs", () => {
    const sharedDir = join(ROOT, "apps/provisioner/shared");
    const sharedWrangler = JSON.parse(
      stripJsonc(readFileSync(join(sharedDir, "wrangler.jsonc"), "utf8")),
    );
    const redlineWrangler = JSON.parse(
      stripJsonc(
        readFileSync(join(sharedDir, "wrangler.redline.jsonc"), "utf8"),
      ),
    );
    const indexSrc = readFileSync(join(sharedDir, "index.mjs"), "utf8");
    const redlineSrc = readFileSync(join(sharedDir, "redline.mjs"), "utf8");

    const configs = [
      { label: "wrangler.jsonc staging", env: sharedWrangler.env.staging },
      { label: "wrangler.jsonc prod", env: sharedWrangler.env.prod },
      {
        label: "wrangler.redline.jsonc staging",
        env: redlineWrangler.env.staging,
      },
    ];

    expect(VERIFIED_SHARED_DO_BINDINGS.size).toBeGreaterThan(0);
    expect(VERIFIED_SHARED_DO_BINDINGS.has("WORKSPACE_DB")).toBe(false);
    expect(RESERVED_HOSTED_BINDING_NAMES.has("WORKSPACE_DB")).toBe(true);

    for (const [bindingName, className] of VERIFIED_SHARED_DO_BINDINGS) {
      expect(isReservedHostedBindingName(bindingName), bindingName).toBe(false);
      for (const { label, env } of configs) {
        expect(
          env.durable_objects.bindings,
          `${label} ${bindingName}`,
        ).toContainEqual({
          name: bindingName,
          class_name: className,
        });
        const migrated = env.migrations.flatMap(
          (m: { new_sqlite_classes?: string[]; new_classes?: string[] }) => [
            ...(m.new_sqlite_classes ?? []),
            ...(m.new_classes ?? []),
          ],
        );
        expect(migrated, `${label} migration ${className}`).toContain(
          className,
        );
      }
      // Tracked export + erase registry in apps/provisioner/shared/index.mjs.
      expect(indexSrc, `index.mjs namespaces ${bindingName}`).toContain(
        `"${bindingName}"`,
      );
      expect(indexSrc, `index.mjs tracked export ${className}`).toMatch(
        new RegExp(
          `export class ${className} extends tracked\\(\\s*runtime\\.${className},\\s*"${bindingName}",?\\s*\\)`,
        ),
      );
      // Re-export in apps/provisioner/shared/redline.mjs.
      expect(redlineSrc, `redline.mjs re-export ${className}`).toMatch(
        new RegExp(`\\b${className}\\b`),
      );
    }

    // And every non-WORKSPACE_DB DO binding in staging/prod/redline configs is represented.
    for (const { label, env } of configs) {
      const tenantPairs = (
        env.durable_objects.bindings as { name: string; class_name: string }[]
      )
        .filter((b) => b.name !== "WORKSPACE_DB")
        .map((b) => [b.name, b.class_name] as const)
        .sort(([a], [b]) => a.localeCompare(b));
      expect(
        [...VERIFIED_SHARED_DO_BINDINGS.entries()].sort(([a], [b]) =>
          a.localeCompare(b),
        ),
        label,
      ).toEqual(tenantPairs);
    }
  });
});
