// Ratcheting guard forbidding any NEW relative imports (`../...`) from cloud
// files into public `apps/` or `packages/*/src/`. Use public workspace package
// exports (e.g. `@oa/shared`, `@oa/auth-core/test-helpers`) instead of reaching
// across the repo boundary by relative path.
//
// Existing legacy edges are frozen in ALLOWED_RELATIVE_PUBLIC_IMPORTS below.
// Any new edge fails loudly; any removed edge must also be deleted from the
// allowlist so the list strictly shrinks over time.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TOPS = ["apps", "packages", "scripts", "tests"] as const;
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

const CLOUD_PACKAGES = new Set([
  "apps/admin",
  "apps/billing",
  "apps/dispatch",
  "apps/inventory",
  "apps/mcp-gateway",
  "apps/platform-db",
  "apps/provisioner",
  "apps/provisioning",
  "apps/scheduler",
  "packages/billing-core",
  "packages/gh-oidc",
  "packages/provision",
]);

const VI_IMPORT_METHODS = new Set([
  "mock",
  "doMock",
  "importActual",
  "importMock",
]);

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function literalText(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function collectModuleSpecifiers(file: string, source: string): string[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindFor(file),
  );
  const specs: string[] = [];
  const push = (s: string | null) => {
    if (s?.startsWith("..")) specs.push(s);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      push(literalText(node.moduleSpecifier));
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        push(literalText(node.arguments[0]));
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require"
      ) {
        push(literalText(node.arguments[0]));
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "vi" &&
        VI_IMPORT_METHODS.has(node.expression.name.text)
      ) {
        push(literalText(node.arguments[0]));
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) {
        push(literalText(node.argument.literal));
      }
    } else if (ts.isExternalModuleReference(node)) {
      push(literalText(node.expression));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

// Frozen legacy relative imports from cloud files into public apps/ or packages/*/src/.
const ALLOWED_RELATIVE_PUBLIC_IMPORTS: readonly string[] = [
  "apps/dispatch/test/dispatch.test.ts -> packages/shared/src/hosts",
  "apps/provisioner/test/broker-registry-contract.test.ts -> apps/auth-broker/src/registry.js",
  "apps/provisioner/test/broker-registry-contract.test.ts -> packages/auth-core/src/index.js",
  "apps/provisioner/test/node/gmail-signup-owner.test.ts -> apps/server/src/auth/config.js",
  "apps/provisioner/test/node/gmail-signup-owner.test.ts -> apps/server/src/env.js",
  "apps/provisioner/test/node/gmail-signup-owner.test.ts -> apps/server/src/mcp/oauth-api.js",
  "apps/provisioner/test/node/gmail-signup-owner.test.ts -> apps/server/src/runtime/revoke.js",
  "apps/provisioner/test/node/gmail-signup-owner.test.ts -> apps/server/src/services/identity.js",
  "apps/scheduler/test/fleet-smoke/fleet-smoke.test.ts -> apps/server/src/auth/pat.js",
  "apps/scheduler/test/fleet-smoke/fleet-smoke.test.ts -> apps/server/test/helpers.js",
  "apps/scheduler/test/fleet-smoke/fleet-smoke.test.ts -> apps/server/test/mcp-helpers.js",
  "scripts/ops/wrangler-env.test.ts -> packages/bundle/src/template.ts",
  "tests/redline/src/fake-idp/auth-core-shim.ts -> packages/auth-core/src/index.ts",
  "tests/redline/src/fetch-timeout.ts -> apps/dashboard/e2e/staging/net-codes.ts",
  "tests/redline/src/hook-ledger-compat.ts -> apps/dashboard/e2e/staging/hook-ledger.ts",
  "tests/redline/src/interactive-routes.ts -> packages/shared/src/routes.ts",
  "tests/redline/src/retired-split.ts -> apps/server/test/authz/expect.ts",
  "tests/redline/src/retired-split.ts -> apps/server/test/authz/surfaces.ts",
  "tests/redline/src/surfaces.ts -> apps/server/src/auth/route-policy-table.ts",
  "tests/redline/src/surfaces.ts -> apps/server/test/authz/expect.ts",
  "tests/redline/src/surfaces.ts -> apps/server/test/authz/surfaces.ts",
  "tests/redline/test/hook-budget-suite.test.ts -> apps/dashboard/e2e/staging/hook-ledger.ts",
  "tests/redline/test/session-retry.test.ts -> apps/dashboard/e2e/staging/hook-ledger.ts",
  "tests/redline/test/surfaces.test.ts -> apps/server/src/auth/route-policy-table.ts",
  "tests/redline/test/surfaces.test.ts -> apps/server/test/authz/expect.ts",
  "tests/redline/test/surfaces.test.ts -> apps/server/test/authz/surfaces.ts",
  "tests/redline/test/surfaces.test.ts -> packages/shared/src/hosted/test-hooks.ts",
];

function extractRelativePublicImports(file: string, source: string): string[] {
  const hits = new Set<string>();
  const dir = posix.dirname(file);
  for (const spec of collectModuleSpecifiers(file, source)) {
    const target = posix.normalize(posix.join(dir, spec));
    const parts = target.split("/");
    if (parts.length < 3) continue;
    const pkg = `${parts[0]}/${parts[1]}`;
    if (CLOUD_PACKAGES.has(pkg)) continue;
    if (
      parts[0] === "apps" ||
      (parts[0] === "packages" && parts[2] === "src")
    ) {
      hits.add(`${file} -> ${target}`);
    }
  }
  return [...hits].sort();
}

function walkSources(root: string, relDir: string, out: string[]): void {
  const abs = join(root, relDir);
  if (!existsSync(abs)) return;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === "dist-assets" ||
      entry.name === ".git"
    )
      continue;
    const rel = posix.join(relDir, entry.name);
    if (entry.isDirectory()) walkSources(root, rel, out);
    else if (SOURCE.test(entry.name)) out.push(rel);
  }
}

function listCloudSourceFiles(root: string): string[] {
  // In an overlay (public checkout with cloud overlaid on top), public files
  // are tracked by git and cloud files are untracked.
  if (existsSync(join(root, "apps/server/package.json"))) {
    return execFileSync(
      "git",
      ["ls-files", "-o", "--exclude-standard", "-z", "--", ...TOPS],
      { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 },
    )
      .split("\0")
      .filter(
        (p) =>
          p &&
          SOURCE.test(p) &&
          !p.includes("/node_modules/") &&
          !p.includes("/dist/") &&
          !p.includes("/dist-assets/"),
      )
      .sort();
  }
  const files: string[] = [];
  for (const top of TOPS) walkSources(root, top, files);
  return files.sort();
}

function diffAgainstAllowlist(
  actual: readonly string[],
  allowed: readonly string[],
): { added: string[]; stale: string[] } {
  const actualSet = new Set(actual);
  const allowedSet = new Set(allowed);
  return {
    added: [...actualSet].filter((e) => !allowedSet.has(e)).sort(),
    stale: [...allowedSet].filter((e) => !actualSet.has(e)).sort(),
  };
}

describe("cloud relative imports into public apps/ or packages/*/src/ are frozen", () => {
  it("contains no new relative imports into public packages and no stale allowlist entries", () => {
    const files = listCloudSourceFiles(ROOT);
    expect(files.length).toBeGreaterThan(0);
    const actual = files.flatMap((file) =>
      extractRelativePublicImports(
        file,
        readFileSync(join(ROOT, file), "utf8"),
      ),
    );
    const { added, stale } = diffAgainstAllowlist(
      actual,
      ALLOWED_RELATIVE_PUBLIC_IMPORTS,
    );
    expect(
      added,
      "New relative import into public apps/ or packages/*/src/ is forbidden; import from a workspace package export instead.",
    ).toEqual([]);
    expect(
      stale,
      "Stale entry in ALLOWED_RELATIVE_PUBLIC_IMPORTS; remove it to tighten the ratchet.",
    ).toEqual([]);
  });

  it("flags new relative imports into public apps/ or packages/*/src/, allows package exports and cloud-internal relative imports, and flags stale entries", () => {
    const badSrc = [
      'import { foo } from "../../../apps/server/src/foo.js";',
      'import { bar } from "../../../packages/shared/src/schemas.ts";',
      'import { ok } from "@oa/auth-core/test-helpers";',
      'import { helper } from "../../../../packages/provision/test/d1-node.js";',
    ].join("\n");
    const found = extractRelativePublicImports(
      "apps/provisioner/test/new.test.ts",
      badSrc,
    );
    expect(found).toEqual([
      "apps/provisioner/test/new.test.ts -> apps/server/src/foo.js",
      "apps/provisioner/test/new.test.ts -> packages/shared/src/schemas.ts",
    ]);

    const diff = diffAgainstAllowlist(found, [
      "apps/provisioner/test/old.test.ts -> apps/server/src/old.js",
    ]);
    expect(diff.added).toEqual(found);
    expect(diff.stale).toEqual([
      "apps/provisioner/test/old.test.ts -> apps/server/src/old.js",
    ]);
  });

  it("catches side-effect relative imports followed by normal imports without swallowing them", () => {
    const src = [
      'import "../../../apps/server/src/side-effect.js";',
      'import { ok } from "@oa/shared";',
      'import "../../../packages/shared/src/polyfill.ts";',
      'import { later } from "../../../apps/server/src/later.js";',
      '// import "../../../apps/server/src/commented-out.js";',
      'void import("../../../apps/server/src/dynamic.js");',
      'vi.mock("../../../apps/server/src/mocked.js", () => ({}));',
      "export { ok, later };",
    ].join("\n");
    const found = extractRelativePublicImports(
      "apps/provisioner/test/side-effect.test.ts",
      src,
    );
    expect(found).toEqual([
      "apps/provisioner/test/side-effect.test.ts -> apps/server/src/dynamic.js",
      "apps/provisioner/test/side-effect.test.ts -> apps/server/src/later.js",
      "apps/provisioner/test/side-effect.test.ts -> apps/server/src/mocked.js",
      "apps/provisioner/test/side-effect.test.ts -> apps/server/src/side-effect.js",
      "apps/provisioner/test/side-effect.test.ts -> packages/shared/src/polyfill.ts",
    ]);
  });
});
