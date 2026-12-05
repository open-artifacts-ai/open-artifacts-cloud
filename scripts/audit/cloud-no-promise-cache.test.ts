// Static AST lint guardrail forbidding module-level Promise caches in cloud
// Worker source trees. In Cloudflare Workers, caching a Promise across
// requests (whether directly in a `let`, inside a `Map`/`WeakMap`, via a type
// alias/interface, or on a module-level singleton class instance) can leak I/O
// context across requests and fail with "Cannot perform I/O on behalf of a
// different request". Cache resolved values (e.g. `CryptoKey`) instead.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SOURCE_ROOTS = [
  "apps/billing/src",
  "apps/dispatch/src",
  "apps/inventory/src",
  "apps/provisioner/src",
  "apps/provisioning/src",
  "apps/scheduler/src",
  "packages/billing-core/src",
  "packages/gh-oidc/src",
  "packages/provision/src",
] as const;

const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/;
const PROMISE_NAMES = new Set(["Promise", "PromiseLike"]);
const IGNORED_TYPES = new Set(["AsyncLocalStorage"]);

type Violation = {
  file: string;
  line: number;
  name: string;
  reason: string;
};

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  return ts.ScriptKind.TS;
}

function entityNameText(name: ts.EntityName): string {
  return ts.isIdentifier(name) ? name.text : name.right.text;
}

function exprCalleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function isPromiseType(
  node: ts.TypeNode | undefined,
  promiseTypes: ReadonlySet<string>,
): boolean {
  if (!node) return false;
  if (ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node)) {
    return false;
  }
  if (ts.isTypeReferenceNode(node)) {
    const name = entityNameText(node.typeName);
    if (IGNORED_TYPES.has(name)) return false;
    if (PROMISE_NAMES.has(name) || promiseTypes.has(name)) return true;
    return Boolean(
      node.typeArguments?.some((arg) => isPromiseType(arg, promiseTypes)),
    );
  }
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
    return node.types.some((t) => isPromiseType(t, promiseTypes));
  }
  if (ts.isArrayTypeNode(node)) {
    return isPromiseType(node.elementType, promiseTypes);
  }
  if (ts.isTupleTypeNode(node)) {
    return node.elements.some((el) =>
      ts.isNamedTupleMember(el)
        ? isPromiseType(el.type, promiseTypes)
        : isPromiseType(el, promiseTypes),
    );
  }
  if (
    ts.isParenthesizedTypeNode(node) ||
    ts.isOptionalTypeNode(node) ||
    ts.isRestTypeNode(node) ||
    ts.isTypeOperatorNode(node)
  ) {
    return isPromiseType(node.type, promiseTypes);
  }
  if (ts.isTypeLiteralNode(node)) {
    return node.members.some((m) => {
      if (ts.isPropertySignature(m) || ts.isIndexSignatureDeclaration(m)) {
        return isPromiseType(m.type, promiseTypes);
      }
      return false;
    });
  }
  if (ts.isMappedTypeNode(node)) {
    return isPromiseType(node.type, promiseTypes);
  }
  if (ts.isConditionalTypeNode(node)) {
    return (
      isPromiseType(node.trueType, promiseTypes) ||
      isPromiseType(node.falseType, promiseTypes)
    );
  }
  return false;
}

function isPromiseExpr(
  expr: ts.Expression | undefined,
  promiseTypes: ReadonlySet<string>,
): boolean {
  if (!expr) return false;
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    return false;
  }
  if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr)) {
    return isPromiseExpr(expr.expression, promiseTypes);
  }
  if (
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isTypeAssertionExpression(expr)
  ) {
    return (
      isPromiseType(expr.type, promiseTypes) ||
      isPromiseExpr(expr.expression, promiseTypes)
    );
  }
  if (ts.isNewExpression(expr)) {
    const callee = exprCalleeName(expr.expression);
    if (callee && IGNORED_TYPES.has(callee)) return false;
    if (callee && (PROMISE_NAMES.has(callee) || promiseTypes.has(callee))) {
      return true;
    }
    if (expr.typeArguments?.some((arg) => isPromiseType(arg, promiseTypes))) {
      return true;
    }
    if (expr.arguments?.some((arg) => isPromiseExpr(arg, promiseTypes))) {
      return true;
    }
    return false;
  }
  if (ts.isCallExpression(expr)) {
    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      ts.isIdentifier(expr.expression.expression) &&
      PROMISE_NAMES.has(expr.expression.expression.text)
    ) {
      return true;
    }
    return false;
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.some((prop) => {
      if (ts.isPropertyAssignment(prop)) {
        return isPromiseExpr(prop.initializer, promiseTypes);
      }
      return false;
    });
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.some((el) => isPromiseExpr(el, promiseTypes));
  }
  if (ts.isConditionalExpression(expr)) {
    return (
      isPromiseExpr(expr.whenTrue, promiseTypes) ||
      isPromiseExpr(expr.whenFalse, promiseTypes)
    );
  }
  if (ts.isBinaryExpression(expr)) {
    return (
      isPromiseExpr(expr.left, promiseTypes) ||
      isPromiseExpr(expr.right, promiseTypes)
    );
  }
  return false;
}

function hasModifier(node: ts.HasModifiers, kind: ts.SyntaxKind): boolean {
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));
}

function isParameterProperty(param: ts.ParameterDeclaration): boolean {
  const mods = ts.getModifiers(param);
  if (!mods) return false;
  return mods.some(
    (m) =>
      m.kind === ts.SyntaxKind.PublicKeyword ||
      m.kind === ts.SyntaxKind.PrivateKeyword ||
      m.kind === ts.SyntaxKind.ProtectedKeyword ||
      m.kind === ts.SyntaxKind.ReadonlyKeyword,
  );
}

function heritageHoldsPromise(
  clauses: ts.NodeArray<ts.HeritageClause> | undefined,
  promiseTypes: ReadonlySet<string>,
): boolean {
  if (!clauses) return false;
  for (const clause of clauses) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const typeExpr of clause.types) {
      const name = exprCalleeName(typeExpr.expression);
      if (name && IGNORED_TYPES.has(name)) continue;
      if (name && (PROMISE_NAMES.has(name) || promiseTypes.has(name))) {
        return true;
      }
      if (
        typeExpr.typeArguments?.some((arg) => isPromiseType(arg, promiseTypes))
      ) {
        return true;
      }
    }
  }
  return false;
}

function resolvePromiseTypes(sf: ts.SourceFile): Set<string> {
  const typeAliases: ts.TypeAliasDeclaration[] = [];
  const interfaces: ts.InterfaceDeclaration[] = [];
  const classes: ts.ClassDeclaration[] = [];

  const collect = (node: ts.Node): void => {
    if (ts.isTypeAliasDeclaration(node)) typeAliases.push(node);
    else if (ts.isInterfaceDeclaration(node)) interfaces.push(node);
    else if (ts.isClassDeclaration(node) && node.name) classes.push(node);
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const promiseTypes = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;

    for (const decl of typeAliases) {
      const name = decl.name.text;
      if (promiseTypes.has(name) || IGNORED_TYPES.has(name)) continue;
      if (isPromiseType(decl.type, promiseTypes)) {
        promiseTypes.add(name);
        changed = true;
      }
    }

    for (const decl of interfaces) {
      const name = decl.name.text;
      if (promiseTypes.has(name) || IGNORED_TYPES.has(name)) continue;
      const hasPromiseMember = decl.members.some((m) => {
        if (ts.isPropertySignature(m) || ts.isIndexSignatureDeclaration(m)) {
          return isPromiseType(m.type, promiseTypes);
        }
        return false;
      });
      if (
        hasPromiseMember ||
        heritageHoldsPromise(decl.heritageClauses, promiseTypes)
      ) {
        promiseTypes.add(name);
        changed = true;
      }
    }

    for (const decl of classes) {
      const name = decl.name?.text;
      if (!name || promiseTypes.has(name) || IGNORED_TYPES.has(name)) continue;
      const hasPromiseField = decl.members.some((m) => {
        if (ts.isPropertyDeclaration(m)) {
          return (
            isPromiseType(m.type, promiseTypes) ||
            isPromiseExpr(m.initializer, promiseTypes)
          );
        }
        if (ts.isConstructorDeclaration(m)) {
          return m.parameters.some(
            (p) =>
              isParameterProperty(p) && isPromiseType(p.type, promiseTypes),
          );
        }
        return false;
      });
      if (
        hasPromiseField ||
        heritageHoldsPromise(decl.heritageClauses, promiseTypes)
      ) {
        promiseTypes.add(name);
        changed = true;
      }
    }
  }

  return promiseTypes;
}

function findModulePromiseCaches(file: string, source: string): Violation[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file),
  );
  const promiseTypes = resolvePromiseTypes(sf);
  const violations: Violation[] = [];

  const lineOf = (node: ts.Node) =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const name = decl.name.getText(sf);
        if (isPromiseType(decl.type, promiseTypes)) {
          violations.push({
            file,
            line: lineOf(decl),
            name,
            reason: "module-level variable type holds a Promise",
          });
        } else if (isPromiseExpr(decl.initializer, promiseTypes)) {
          violations.push({
            file,
            line: lineOf(decl),
            name,
            reason: "module-level initializer constructs a Promise cache",
          });
        }
      }
    } else if (ts.isClassDeclaration(stmt)) {
      const clsName = stmt.name?.text ?? "<anonymous>";
      for (const member of stmt.members) {
        if (
          ts.isPropertyDeclaration(member) &&
          hasModifier(member, ts.SyntaxKind.StaticKeyword)
        ) {
          const propName = member.name.getText(sf);
          if (
            isPromiseType(member.type, promiseTypes) ||
            isPromiseExpr(member.initializer, promiseTypes)
          ) {
            violations.push({
              file,
              line: lineOf(member),
              name: `${clsName}.${propName}`,
              reason: "static class field holds a Promise",
            });
          }
        }
      }
    }
  }

  return violations;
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
    ) {
      continue;
    }
    const rel = posix.join(relDir, entry.name);
    if (entry.isDirectory()) walkSources(root, rel, out);
    else if (SOURCE_EXT.test(entry.name)) out.push(rel);
  }
}

describe("cloud Worker sources forbid module-level Promise caches", () => {
  it("contains no module-level Promise caches across cloud Worker source roots", () => {
    const files: string[] = [];
    for (const dir of SOURCE_ROOTS) walkSources(ROOT, dir, files);
    files.sort();
    expect(files.length).toBeGreaterThan(0);

    const violations = files.flatMap((file) =>
      findModulePromiseCaches(file, readFileSync(join(ROOT, file), "utf8")),
    );
    expect(
      violations,
      "Module-level Promise caches are forbidden in Cloudflare Workers; cache resolved values instead.",
    ).toEqual([]);
  });

  it("catches direct Map/WeakMap/let Promise caches", () => {
    const src = [
      "const keys = new Map<string, Promise<CryptoKey>>();",
      "const weak = new WeakMap<object, Promise<string>>();",
      "let inflight: Promise<number> | null = null;",
      "const resolved = new Map<string, CryptoKey>();",
      "const fn = async (): Promise<string> => 'ok';",
      "const fnMap = new Map<string, () => Promise<void>>();",
    ].join("\n");

    const found = findModulePromiseCaches("direct.ts", src);
    expect(found.map((v) => v.name)).toEqual(["keys", "weak", "inflight"]);
  });

  it("catches type-aliased and interface-wrapped Promise caches via fixed-point resolution", () => {
    const src = [
      "type KeyPromise = Promise<CryptoKey>;",
      "interface CacheEntry { key: KeyPromise; fetchedAt: number; }",
      "type EntryMap = Map<string, CacheEntry>;",
      "const aliased: EntryMap = new Map();",
      "const directAlias = new Map<string, KeyPromise>();",
      "interface CleanEntry { key: CryptoKey; load: () => Promise<CryptoKey>; }",
      "const clean = new Map<string, CleanEntry>();",
    ].join("\n");

    const found = findModulePromiseCaches("aliased.ts", src);
    expect(found.map((v) => v.name)).toEqual(["aliased", "directAlias"]);
  });

  it("catches singleton class instances and static fields holding Promise caches", () => {
    const src = [
      "class JwksCache {",
      "  readonly imported = new Map<string, Promise<CryptoKey>>();",
      "}",
      "const isolateJwks = new JwksCache();",
      "class Wrapper { inner = new JwksCache(); }",
      "const wrapped = new Wrapper();",
      "class StaticHolder {",
      "  static pending = new Map<string, Promise<string>>();",
      "}",
      "class CleanCache {",
      "  readonly imported = new Map<string, CryptoKey>();",
      "  async get(): Promise<CryptoKey | undefined> { return this.imported.get('a'); }",
      "}",
      "const cleanSingleton = new CleanCache();",
    ].join("\n");

    const found = findModulePromiseCaches("singleton.ts", src);
    expect(found.map((v) => v.name)).toEqual([
      "isolateJwks",
      "wrapped",
      "StaticHolder.pending",
    ]);
  });

  it("ignores AsyncLocalStorage even when parameterized with Promise-bearing types", () => {
    const src = [
      "import { AsyncLocalStorage } from 'node:async_hooks';",
      "type ReqCtx = { pending: Promise<void> };",
      "const als = new AsyncLocalStorage<Promise<string>>();",
      "const ctxAls = new AsyncLocalStorage<ReqCtx>();",
      "const typedAls: AsyncLocalStorage<ReqCtx> = new AsyncLocalStorage();",
    ].join("\n");

    expect(findModulePromiseCaches("als.ts", src)).toEqual([]);
  });
});
