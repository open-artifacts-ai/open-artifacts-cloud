// No cloud import reaches into a public app or package by path, written out
// or computed (`import(new URL("apps/server/src/x.ts", ROOT).href)`).
// Workspace packages own the public side of this boundary. Nothing may be
// added here: a missing export goes into public first.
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

function variableInitializers(sf: ts.SourceFile): Map<string, ts.Node[]> {
  const found = new Map<string, ts.Node[]>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    )
      found.set(node.name.text, [
        ...(found.get(node.name.text) ?? []),
        node.initializer,
      ]);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * The path literals a computed specifier is built from: those in the
 * expression, and in the initializers of the file's variables it names.
 */
function computedPaths(
  expr: ts.Node,
  initializers: ReadonlyMap<string, ts.Node[]>,
): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
      if (/^(\.\.?\/|apps\/|packages\/)/.test(node.text)) found.push(node.text);
    } else if (ts.isIdentifier(node) && !seen.has(node.text)) {
      seen.add(node.text);
      for (const init of initializers.get(node.text) ?? []) visit(init);
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return found;
}

function collectModuleSpecifiers(
  file: string,
  source: string,
): { written: string[]; computed: string[] } {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindFor(file),
  );
  const written: string[] = [];
  const computed: string[] = [];
  const push = (s: string | null) => {
    if (s?.startsWith("..")) written.push(s);
  };
  // Collected only for a file that computes a specifier: few do.
  let initializers: Map<string, ts.Node[]> | undefined;
  const pushArgument = (arg: ts.Node | undefined) => {
    if (!arg || literalText(arg) !== null) return push(literalText(arg));
    initializers ??= variableInitializers(sf);
    computed.push(...computedPaths(arg, initializers));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      push(literalText(node.moduleSpecifier));
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        pushArgument(node.arguments[0]);
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require"
      ) {
        pushArgument(node.arguments[0]);
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "vi" &&
        VI_IMPORT_METHODS.has(node.expression.name.text)
      ) {
        pushArgument(node.arguments[0]);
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
  return { written, computed };
}

/** Whether a checkout path is inside an app or package this repo doesn't own. */
function isPublic(target: string): boolean {
  const [top, name] = target.split("/");
  return (
    (top === "apps" || top === "packages") &&
    !!name &&
    !CLOUD_PACKAGES.has(`${top}/${name}`)
  );
}

function extractRelativePublicImports(file: string, source: string): string[] {
  const hits = new Set<string>();
  const dir = posix.dirname(file);
  const { written, computed } = collectModuleSpecifiers(file, source);
  const add = (target: string) => {
    if (target.startsWith("../") || isPublic(target))
      hits.add(`${file} -> ${target}`);
  };
  for (const spec of written) add(posix.normalize(posix.join(dir, spec)));
  for (const path of computed)
    add(posix.normalize(path.startsWith(".") ? posix.join(dir, path) : path));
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

describe("cloud imports across the public boundary", () => {
  it("has none, but for one test helper public does not export yet", () => {
    const files = listCloudSourceFiles(ROOT);
    expect(files.length).toBeGreaterThan(0);
    const actual = files.flatMap((file) =>
      extractRelativePublicImports(
        file,
        readFileSync(join(ROOT, file), "utf8"),
      ),
    );
    // provisioning-contract's `exports` hides test/. Once the pinned release
    // exports "./mock-parity", import that and make this toEqual([]).
    expect(actual, "Use a public workspace package export instead").toEqual([
      "apps/provisioning/test/mock-parity.test.ts -> packages/provisioning-contract/test/mock-parity.js",
    ]);
  });

  it("sees an import whose path is computed", () => {
    const src = [
      'const ROOT = new URL("../../../", import.meta.url);',
      'const SERVER = new URL("../../../apps/server/", import.meta.url);',
      "const load = (rel) => import(new URL(`src/${rel}`, SERVER).href);",
      'await import(/* @vite-ignore */ new URL("apps/server/src/env.ts", ROOT).href);',
      'await import(join(root, "packages/shared/src/index.ts"));',
      'await import(join(root, "packages/provision/dist/index.js"));',
      'await vi.importActual("@oa/server/src/env.ts");',
      'readFileSync(new URL("apps/server/wrangler.template.jsonc", ROOT));',
    ].join("\n");
    expect(
      extractRelativePublicImports("packages/provision/test/new.test.ts", src),
    ).toEqual([
      "packages/provision/test/new.test.ts -> apps/server/",
      "packages/provision/test/new.test.ts -> apps/server/src/env.ts",
      "packages/provision/test/new.test.ts -> packages/shared/src/index.ts",
    ]);
  });

  it("distinguishes workspace imports and cloud-internal relative imports", () => {
    const badSrc = [
      'import { foo } from "../../../apps/server/src/foo.js";',
      'import { bar } from "../../../packages/shared/src/schemas.ts";',
      'import { ok } from "@oa/auth-core/test-helpers";',
      'import { helper } from "../../../packages/provision/test/d1-node.js";',
    ].join("\n");
    const found = extractRelativePublicImports(
      "apps/provisioner/test/new.test.ts",
      badSrc,
    );
    expect(found).toEqual([
      "apps/provisioner/test/new.test.ts -> apps/server/src/foo.js",
      "apps/provisioner/test/new.test.ts -> packages/shared/src/schemas.ts",
    ]);
  });

  it("rejects escaping the checkout, including a sibling public tree", () => {
    expect(
      extractRelativePublicImports(
        "apps/provisioner/test/new.ts",
        'import "../../../../open-artifacts/apps/server/src/index.ts";',
      ),
    ).toEqual([
      "apps/provisioner/test/new.ts -> ../open-artifacts/apps/server/src/index.ts",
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
