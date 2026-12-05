// Static AST lint guardrail forbidding module-level Promise caches in cloud
// Worker source trees. In Cloudflare Workers, caching a Promise across
// requests (whether directly in a `let`, inside a `Map`/`WeakMap`/`Set`, via a
// type alias/interface, on a module-level singleton class instance, or via
// deferred writes inside functions) can leak I/O context across requests and
// fail with "Cannot perform I/O on behalf of a different request". Cache
// resolved values (e.g. `CryptoKey`) instead.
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
  "spikes/provapi-staging/src",
] as const;

const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/;
const PROMISE_NAMES = new Set(["Promise", "PromiseLike"]);
const IGNORED_TYPES = new Set(["AsyncLocalStorage"]);
const PROMISE_CHAIN_METHODS = new Set(["then", "catch", "finally"]);
const ASSIGN_OPS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

type Violation = {
  file: string;
  line: number;
  name: string;
  reason: string;
};

type CollectionKind = "map" | "set";

type Scope = {
  parent: Scope | null;
  branchDepth: number;
  locals: Set<string>;
  promiseVars: Set<string>;
  asyncFns: Set<string>;
};

type ExprContext = {
  promiseTypes: ReadonlySet<string>;
  moduleAsyncFns: ReadonlySet<string>;
  classAsyncMethods: ReadonlyMap<string, ReadonlySet<string>>;
  thisClass: string | null;
  scope: Scope | null;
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

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

function propertyChain(expr: ts.Expression): string[] | null {
  const cur = unwrapExpr(expr);
  if (ts.isIdentifier(cur)) return [cur.text];
  if (ts.isPropertyAccessExpression(cur)) {
    const left = propertyChain(cur.expression);
    if (!left) return null;
    left.push(cur.name.text);
    return left;
  }
  return null;
}

function hasModifier(node: ts.HasModifiers, kind: ts.SyntaxKind): boolean {
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));
}

function isShadowed(name: string, scope: Scope | null): boolean {
  for (let s = scope; s; s = s.parent) {
    if (s.locals.has(name)) return true;
  }
  return false;
}

function findOwningScope(name: string, scope: Scope | null): Scope | null {
  for (let s = scope; s; s = s.parent) {
    if (s.locals.has(name)) return s;
  }
  return null;
}

function isKnownPromiseVar(name: string, scope: Scope | null): boolean {
  for (let s = scope; s; s = s.parent) {
    if (s.locals.has(name)) return s.promiseVars.has(name);
  }
  return false;
}

function isKnownAsyncFn(name: string, ctx: ExprContext): boolean {
  for (let s = ctx.scope; s; s = s.parent) {
    if (s.locals.has(name)) return s.asyncFns.has(name);
  }
  return ctx.moduleAsyncFns.has(name);
}

function isAsyncFunctionLike(
  node: ts.FunctionLikeDeclaration,
  promiseTypes: ReadonlySet<string>,
): boolean {
  return (
    hasModifier(node, ts.SyntaxKind.AsyncKeyword) ||
    isPromiseType(node.type, promiseTypes)
  );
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

function isKnownAsyncCall(expr: ts.CallExpression, ctx: ExprContext): boolean {
  const callee = unwrapExpr(expr.expression);
  if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) {
    return isAsyncFunctionLike(callee, ctx.promiseTypes);
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    PROMISE_CHAIN_METHODS.has(callee.name.text) &&
    isPromiseExpr(callee.expression, ctx)
  ) {
    return true;
  }
  if (
    ctx.thisClass &&
    ts.isPropertyAccessExpression(callee) &&
    unwrapExpr(callee.expression).kind === ts.SyntaxKind.ThisKeyword &&
    ctx.classAsyncMethods.get(ctx.thisClass)?.has(callee.name.text)
  ) {
    return true;
  }
  const chain = propertyChain(callee);
  if (!chain) return false;
  if (chain.length === 1) {
    const fn = chain[0];
    if (fn === "fetch") return true;
    if (isKnownAsyncFn(fn, ctx)) return true;
  }
  if (
    chain.length === 2 &&
    (chain[0] === "globalThis" || chain[0] === "self") &&
    chain[1] === "fetch"
  ) {
    return true;
  }
  if (chain.length === 2 && PROMISE_NAMES.has(chain[0])) {
    return true;
  }
  if (chain.length >= 3 && chain[0] === "crypto" && chain[1] === "subtle") {
    return true;
  }
  if (
    chain.length >= 4 &&
    (chain[0] === "globalThis" || chain[0] === "self") &&
    chain[1] === "crypto" &&
    chain[2] === "subtle"
  ) {
    return true;
  }
  return false;
}

function isPromiseExpr(
  expr: ts.Expression | undefined,
  ctx: ExprContext,
): boolean {
  if (!expr) return false;
  if (ts.isAwaitExpression(expr)) return false;
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    return false;
  }
  if (ts.isIdentifier(expr)) {
    return isKnownPromiseVar(expr.text, ctx.scope);
  }
  if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr)) {
    return isPromiseExpr(expr.expression, ctx);
  }
  if (
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isTypeAssertionExpression(expr)
  ) {
    return (
      isPromiseType(expr.type, ctx.promiseTypes) ||
      isPromiseExpr(expr.expression, ctx)
    );
  }
  if (ts.isNewExpression(expr)) {
    const callee = exprCalleeName(expr.expression);
    if (callee && IGNORED_TYPES.has(callee)) return false;
    if (callee && (PROMISE_NAMES.has(callee) || ctx.promiseTypes.has(callee))) {
      return true;
    }
    if (
      expr.typeArguments?.some((arg) => isPromiseType(arg, ctx.promiseTypes))
    ) {
      return true;
    }
    if (expr.arguments?.some((arg) => isPromiseExpr(arg, ctx))) {
      return true;
    }
    return false;
  }
  if (ts.isCallExpression(expr)) {
    return isKnownAsyncCall(expr, ctx);
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.some((prop) => {
      if (ts.isPropertyAssignment(prop)) {
        return isPromiseExpr(prop.initializer, ctx);
      }
      if (ts.isShorthandPropertyAssignment(prop)) {
        return isKnownPromiseVar(prop.name.text, ctx.scope);
      }
      return false;
    });
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.some((el) => isPromiseExpr(el, ctx));
  }
  if (ts.isConditionalExpression(expr)) {
    return (
      isPromiseExpr(expr.whenTrue, ctx) || isPromiseExpr(expr.whenFalse, ctx)
    );
  }
  if (ts.isBinaryExpression(expr)) {
    return isPromiseExpr(expr.left, ctx) || isPromiseExpr(expr.right, ctx);
  }
  return false;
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
  const emptyAsyncFns = new Set<string>();
  const emptyClassAsyncMethods = new Map<string, Set<string>>();
  let changed = true;
  while (changed) {
    changed = false;
    const ctx: ExprContext = {
      promiseTypes,
      moduleAsyncFns: emptyAsyncFns,
      classAsyncMethods: emptyClassAsyncMethods,
      thisClass: null,
      scope: null,
    };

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
            isPromiseExpr(m.initializer, ctx)
          );
        }
        if (ts.isIndexSignatureDeclaration(m)) {
          return isPromiseType(m.type, promiseTypes);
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

function collectionKindOf(
  typeNode: ts.TypeNode | undefined,
  initializer: ts.Expression | undefined,
): CollectionKind | null {
  if (typeNode && ts.isTypeReferenceNode(typeNode)) {
    const name = entityNameText(typeNode.typeName);
    if (name === "Map" || name === "WeakMap") return "map";
    if (name === "Set" || name === "WeakSet") return "set";
  }
  if (initializer) {
    const unwrapped = unwrapExpr(initializer);
    if (ts.isNewExpression(unwrapped)) {
      const callee = exprCalleeName(unwrapped.expression);
      if (callee === "Map" || callee === "WeakMap") return "map";
      if (callee === "Set" || callee === "WeakSet") return "set";
    }
  }
  return null;
}

function isIgnoredVar(
  typeNode: ts.TypeNode | undefined,
  initializer: ts.Expression | undefined,
): boolean {
  if (typeNode && ts.isTypeReferenceNode(typeNode)) {
    if (IGNORED_TYPES.has(entityNameText(typeNode.typeName))) return true;
  }
  if (initializer) {
    const unwrapped = unwrapExpr(initializer);
    if (ts.isNewExpression(unwrapped)) {
      const callee = exprCalleeName(unwrapped.expression);
      if (callee && IGNORED_TYPES.has(callee)) return true;
    }
  }
  return false;
}

function collectModuleAsyncFns(
  sf: ts.SourceFile,
  promiseTypes: ReadonlySet<string>,
): Set<string> {
  const asyncFns = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      if (isAsyncFunctionLike(stmt, promiseTypes)) {
        asyncFns.add(stmt.name.text);
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const init = unwrapExpr(decl.initializer);
        if (
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) &&
          isAsyncFunctionLike(init, promiseTypes)
        ) {
          asyncFns.add(decl.name.text);
        }
      }
    }
  }
  return asyncFns;
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (
    ts.isObjectBindingPattern(name) ||
    ts.isArrayBindingPattern(name)
  ) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function collectNewClassNames(node: ts.Node, out: Set<string>): void {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node)
  ) {
    return;
  }
  if (ts.isNewExpression(node)) {
    const callee = exprCalleeName(node.expression);
    if (callee && !IGNORED_TYPES.has(callee)) {
      out.add(callee);
    }
  }
  ts.forEachChild(node, (child) => collectNewClassNames(child, out));
}

function collectSingletonClasses(sf: ts.SourceFile): Set<string> {
  const classesByName = new Map<string, ts.ClassDeclaration>();
  const singletonClasses = new Set<string>();

  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt)) {
      if (stmt.name) classesByName.set(stmt.name.text, stmt);
      for (const member of stmt.members) {
        if (
          ts.isPropertyDeclaration(member) &&
          hasModifier(member, ts.SyntaxKind.StaticKeyword) &&
          member.initializer
        ) {
          collectNewClassNames(member.initializer, singletonClasses);
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (decl.initializer) {
          collectNewClassNames(decl.initializer, singletonClasses);
        }
      }
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const clsName of [...singletonClasses]) {
      const decl = classesByName.get(clsName);
      if (!decl) continue;
      const before = singletonClasses.size;
      if (decl.heritageClauses) {
        for (const clause of decl.heritageClauses) {
          if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
          for (const typeExpr of clause.types) {
            const base = exprCalleeName(typeExpr.expression);
            if (base && !IGNORED_TYPES.has(base)) singletonClasses.add(base);
          }
        }
      }
      for (const member of decl.members) {
        if (
          ts.isPropertyDeclaration(member) &&
          !hasModifier(member, ts.SyntaxKind.StaticKeyword) &&
          member.initializer
        ) {
          collectNewClassNames(member.initializer, singletonClasses);
        } else if (ts.isConstructorDeclaration(member) && member.body) {
          collectNewClassNames(member.body, singletonClasses);
        }
      }
      if (singletonClasses.size !== before) changed = true;
    }
  }

  return singletonClasses;
}

function collectClassAsyncMethods(
  sf: ts.SourceFile,
  promiseTypes: ReadonlySet<string>,
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const stmt of sf.statements) {
    if (!ts.isClassDeclaration(stmt) || !stmt.name) continue;
    const methods = new Set<string>();
    for (const member of stmt.members) {
      if (ts.isMethodDeclaration(member)) {
        if (isAsyncFunctionLike(member, promiseTypes)) {
          methods.add(member.name.getText(sf));
        }
      } else if (ts.isPropertyDeclaration(member) && member.initializer) {
        const init = unwrapExpr(member.initializer);
        if (
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) &&
          isAsyncFunctionLike(init, promiseTypes)
        ) {
          methods.add(member.name.getText(sf));
        }
      }
    }
    if (methods.size > 0) result.set(stmt.name.text, methods);
  }
  return result;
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
  const moduleAsyncFns = collectModuleAsyncFns(sf, promiseTypes);
  const singletonClasses = collectSingletonClasses(sf);
  const classAsyncMethods = collectClassAsyncMethods(sf, promiseTypes);
  const violations: Violation[] = [];

  const lineOf = (node: ts.Node) =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const moduleCollections = new Map<string, CollectionKind>();
  const moduleLets = new Set<string>();
  const moduleVars = new Set<string>();
  const staticCollections = new Map<string, CollectionKind>();

  const topCtx: ExprContext = {
    promiseTypes,
    moduleAsyncFns,
    classAsyncMethods,
    thisClass: null,
    scope: null,
  };

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
      for (const decl of stmt.declarationList.declarations) {
        const name = decl.name.getText(sf);
        if (ts.isIdentifier(decl.name)) {
          const id = decl.name.text;
          if (!isIgnoredVar(decl.type, decl.initializer)) {
            moduleVars.add(id);
          }
          if (!isConst) moduleLets.add(id);
          const colKind = collectionKindOf(decl.type, decl.initializer);
          if (colKind) moduleCollections.set(id, colKind);
        }

        if (isPromiseType(decl.type, promiseTypes)) {
          violations.push({
            file,
            line: lineOf(decl),
            name,
            reason: "module-level variable type holds a Promise",
          });
        } else if (isPromiseExpr(decl.initializer, topCtx)) {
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
          const colKind = collectionKindOf(member.type, member.initializer);
          if (colKind) staticCollections.set(`${clsName}.${propName}`, colKind);
          if (
            isPromiseType(member.type, promiseTypes) ||
            isPromiseExpr(member.initializer, topCtx)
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

  const pushScope = (parent: Scope | null, branchDepth: number): Scope => ({
    parent,
    branchDepth,
    locals: new Set(),
    promiseVars: new Set(),
    asyncFns: new Set(),
  });

  const walk = (
    node: ts.Node,
    scope: Scope | null,
    thisClass: string | null,
    branchDepth: number,
  ): void => {
    const ctx: ExprContext = {
      promiseTypes,
      moduleAsyncFns,
      classAsyncMethods,
      thisClass,
      scope,
    };

    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const nextThisClass = node.name?.text ?? null;
      ts.forEachChild(node, (child) =>
        walk(child, scope, nextThisClass, branchDepth),
      );
      return;
    }

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      if (scope && ts.isFunctionDeclaration(node) && node.name) {
        scope.locals.add(node.name.text);
        if (isAsyncFunctionLike(node, promiseTypes)) {
          scope.asyncFns.add(node.name.text);
        }
      }
      const fnDepth = branchDepth + 1;
      const fnScope = pushScope(scope, fnDepth);
      for (const param of node.parameters) {
        collectBindingNames(param.name, fnScope.locals);
        if (
          ts.isIdentifier(param.name) &&
          isPromiseType(param.type, promiseTypes)
        ) {
          fnScope.promiseVars.add(param.name.text);
        }
      }
      const nextThisClass =
        ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
          ? null
          : thisClass;
      if (node.body) walk(node.body, fnScope, nextThisClass, fnDepth);
      return;
    }

    if (ts.isBlock(node) || ts.isClassStaticBlockDeclaration(node)) {
      const blockScope = pushScope(scope, branchDepth);
      // Pre-register nested async function declarations for hoisting within block.
      const stmts = ts.isBlock(node) ? node.statements : node.body.statements;
      for (const s of stmts) {
        if (ts.isFunctionDeclaration(s) && s.name) {
          blockScope.locals.add(s.name.text);
          if (isAsyncFunctionLike(s, promiseTypes)) {
            blockScope.asyncFns.add(s.name.text);
          }
        }
      }
      for (const s of stmts) walk(s, blockScope, thisClass, branchDepth);
      return;
    }

    if (ts.isIfStatement(node)) {
      walk(node.expression, scope, thisClass, branchDepth);
      walk(node.thenStatement, scope, thisClass, branchDepth + 1);
      if (node.elseStatement) {
        walk(node.elseStatement, scope, thisClass, branchDepth + 1);
      }
      return;
    }

    if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      walk(node.expression, scope, thisClass, branchDepth);
      walk(node.statement, scope, thisClass, branchDepth + 1);
      return;
    }

    if (ts.isForStatement(node)) {
      if (node.initializer)
        walk(node.initializer, scope, thisClass, branchDepth);
      if (node.condition)
        walk(node.condition, scope, thisClass, branchDepth + 1);
      if (node.incrementor)
        walk(node.incrementor, scope, thisClass, branchDepth + 1);
      walk(node.statement, scope, thisClass, branchDepth + 1);
      return;
    }

    if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      walk(node.initializer, scope, thisClass, branchDepth);
      walk(node.expression, scope, thisClass, branchDepth);
      walk(node.statement, scope, thisClass, branchDepth + 1);
      return;
    }

    if (ts.isSwitchStatement(node)) {
      walk(node.expression, scope, thisClass, branchDepth);
      walk(node.caseBlock, scope, thisClass, branchDepth + 1);
      return;
    }

    if (ts.isTryStatement(node)) {
      walk(node.tryBlock, scope, thisClass, branchDepth + 1);
      if (node.catchClause) {
        walk(node.catchClause, scope, thisClass, branchDepth + 1);
      }
      if (node.finallyBlock) {
        walk(node.finallyBlock, scope, thisClass, branchDepth);
      }
      return;
    }

    if (scope && ts.isVariableDeclaration(node)) {
      collectBindingNames(node.name, scope.locals);
      if (ts.isIdentifier(node.name)) {
        const id = node.name.text;
        const init = node.initializer
          ? unwrapExpr(node.initializer)
          : undefined;
        if (
          init &&
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) &&
          isAsyncFunctionLike(init, promiseTypes)
        ) {
          scope.asyncFns.add(id);
        } else if (
          isPromiseType(node.type, promiseTypes) ||
          isPromiseExpr(node.initializer, ctx)
        ) {
          scope.promiseVars.add(id);
        }
      }
      if (node.initializer)
        walk(node.initializer, scope, thisClass, branchDepth);
      return;
    }

    if (
      ts.isBinaryExpression(node) &&
      ASSIGN_OPS.has(node.operatorToken.kind)
    ) {
      if (ts.isIdentifier(node.left)) {
        const target = node.left.text;
        const rhsIsPromise = isPromiseExpr(node.right, ctx);
        const owner = findOwningScope(target, scope);
        if (owner) {
          if (rhsIsPromise) {
            owner.promiseVars.add(target);
          } else if (
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            owner.branchDepth === branchDepth &&
            node.parent &&
            ts.isExpressionStatement(node.parent) &&
            ts.isAwaitExpression(unwrapExpr(node.right))
          ) {
            owner.promiseVars.delete(target);
          }
        } else if (moduleLets.has(target) && rhsIsPromise) {
          violations.push({
            file,
            line: lineOf(node),
            name: target,
            reason: "assigns a Promise to a module-level variable",
          });
        }
      } else if (thisClass && singletonClasses.has(thisClass)) {
        const left = unwrapExpr(node.left);
        if (
          ts.isPropertyAccessExpression(left) &&
          unwrapExpr(left.expression).kind === ts.SyntaxKind.ThisKeyword &&
          isPromiseExpr(node.right, ctx)
        ) {
          violations.push({
            file,
            line: lineOf(node),
            name: `${thisClass}.${left.name.text}`,
            reason: "assigns a Promise to a singleton class field",
          });
        }
      }
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const method = node.expression.name.text;
      const receiver = unwrapExpr(node.expression.expression);
      if (
        thisClass &&
        singletonClasses.has(thisClass) &&
        ts.isPropertyAccessExpression(receiver) &&
        unwrapExpr(receiver.expression).kind === ts.SyntaxKind.ThisKeyword
      ) {
        const fieldKey = `${thisClass}.${receiver.name.text}`;
        if (
          method === "set" &&
          node.arguments.length >= 2 &&
          isPromiseExpr(node.arguments[1], ctx)
        ) {
          violations.push({
            file,
            line: lineOf(node),
            name: fieldKey,
            reason: "writes a Promise into a singleton class Map/WeakMap",
          });
        } else if (
          method === "add" &&
          node.arguments.length >= 1 &&
          isPromiseExpr(node.arguments[0], ctx)
        ) {
          violations.push({
            file,
            line: lineOf(node),
            name: fieldKey,
            reason: "writes a Promise into a singleton class Set",
          });
        }
      }
      const chain = propertyChain(receiver);
      if (chain && chain.length >= 1) {
        const root = chain[0];
        if (!isShadowed(root, scope)) {
          if (chain.length === 1) {
            const colKind = moduleCollections.get(root);
            if (
              colKind === "map" &&
              method === "set" &&
              node.arguments.length >= 2 &&
              isPromiseExpr(node.arguments[1], ctx)
            ) {
              violations.push({
                file,
                line: lineOf(node),
                name: root,
                reason: "writes a Promise into a module-level Map/WeakMap",
              });
            } else if (
              colKind === "set" &&
              method === "add" &&
              node.arguments.length >= 1 &&
              isPromiseExpr(node.arguments[0], ctx)
            ) {
              violations.push({
                file,
                line: lineOf(node),
                name: root,
                reason: "writes a Promise into a module-level Set",
              });
            }
          } else if (chain.length === 2) {
            const key = `${chain[0]}.${chain[1]}`;
            const staticKind = staticCollections.get(key);
            if (
              (staticKind === "map" || moduleVars.has(root)) &&
              method === "set" &&
              node.arguments.length >= 2 &&
              isPromiseExpr(node.arguments[1], ctx)
            ) {
              violations.push({
                file,
                line: lineOf(node),
                name: key,
                reason: "writes a Promise into a module-level Map/WeakMap",
              });
            } else if (
              (staticKind === "set" || moduleVars.has(root)) &&
              method === "add" &&
              node.arguments.length >= 1 &&
              isPromiseExpr(node.arguments[0], ctx)
            ) {
              violations.push({
                file,
                line: lineOf(node),
                name: key,
                reason: "writes a Promise into a module-level Set",
              });
            }
          }
        }
      }
    }

    ts.forEachChild(node, (child) =>
      walk(child, scope, thisClass, branchDepth),
    );
  };

  for (const stmt of sf.statements) {
    walk(stmt, null, null, 0);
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
    expect(files.some((f) => f.startsWith("spikes/provapi-staging/src/"))).toBe(
      true,
    );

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

  it("catches PromiseLike in vars, type aliases, interfaces, index signatures, and static fields", () => {
    const src = [
      "type ThenableKey = PromiseLike<CryptoKey>;",
      "interface ThenableHolder { key: PromiseLike<string>; }",
      "interface IndexThenable { [kid: string]: PromiseLike<CryptoKey>; }",
      "let directThenable: PromiseLike<number> | null = null;",
      "const fromAlias = new Map<string, ThenableKey>();",
      "const fromInterface: ThenableHolder | null = null;",
      "const fromIndex: IndexThenable = {};",
      "class StaticThenable {",
      "  static pending: PromiseLike<void> | null = null;",
      "}",
      "class CleanThenable {",
      "  static loader: () => PromiseLike<void> = async () => {};",
      "}",
    ].join("\n");

    const found = findModulePromiseCaches("promise-like.ts", src);
    expect(found.map((v) => v.name)).toEqual([
      "directThenable",
      "fromAlias",
      "fromInterface",
      "fromIndex",
      "StaticThenable.pending",
    ]);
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

  it("catches module-scope vars initialized from fetch, crypto.subtle, Promise.*, new Promise, or same-file async calls", () => {
    const src = [
      "async function loadJwks() { return []; }",
      "const loadArrow = async () => 'ok';",
      "const key = fetch('https://example.com');",
      "const digest = crypto.subtle.digest('SHA-256', new Uint8Array());",
      "const resolved = Promise.resolve(42);",
      "const constructed = new Promise<void>((r) => r());",
      "let jwks = loadJwks();",
      "const arrowCall = loadArrow();",
      "const chained = fetch('https://example.com').then((r) => r.text());",
      "const iife = (async () => 1)();",
      "const refs = { loadJwks, loadArrow };",
      "const plain = 'ok';",
    ].join("\n");

    const found = findModulePromiseCaches("init-expr.ts", src);
    expect(found.map((v) => v.name)).toEqual([
      "key",
      "digest",
      "resolved",
      "constructed",
      "jwks",
      "arrowCall",
      "chained",
      "iife",
    ]);
  });

  it("catches deferred Promise writes into untyped module-scope Map/WeakMap/Set and assignments to module-scope let vars", () => {
    const src = [
      "const cache = new Map();",
      "const weak = new WeakMap();",
      "const seen = new Set();",
      "let inflight: unknown = null;",
      "async function loadKey() { return 'k'; }",
      "function writeDirect(k: string, obj: object) {",
      "  cache.set(k, Promise.resolve('v'));",
      "  cache.set(k, loadKey());",
      "  weak.set(obj, fetch('https://example.com'));",
      "  seen.add(crypto.subtle.digest('SHA-256', new Uint8Array()));",
      "  inflight = fetch('https://example.com');",
      "}",
      "function writeViaLocalVar(k: string, incoming: Promise<string>) {",
      "  const pendingVar = loadKey();",
      "  cache.set(k, pendingVar);",
      "  cache.set(k, incoming);",
      "  inflight ??= pendingVar;",
      "}",
      "async function writeResolvedClean(k: string) {",
      "  const resolved = await loadKey();",
      "  cache.set(k, resolved);",
      "  inflight = await fetch('https://example.com');",
      "}",
      "function localShadowedClean() {",
      "  const cache = new Map();",
      "  let inflight: unknown = null;",
      "  cache.set('k', Promise.resolve('v'));",
      "  inflight = fetch('https://example.com');",
      "}",
    ].join("\n");

    const found = findModulePromiseCaches("deferred.ts", src);
    expect(found.map((v) => v.name)).toEqual([
      "cache",
      "cache",
      "weak",
      "seen",
      "inflight",
      "cache",
      "cache",
      "inflight",
    ]);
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

  it("catches this.<field> Promise writes inside methods of module-scope singleton classes", () => {
    const src = [
      "class SingletonCache {",
      "  readonly items = new Map();",
      "  readonly seen = new Set();",
      "  inflight: unknown = null;",
      "  async load(url: string) { return fetch(url); }",
      "  store(k: string, url: string) {",
      "    this.items.set(k, fetch(url));",
      "    this.items.set(k, this.load(url));",
      "    this.seen.add(Promise.resolve(k));",
      "    this.inflight = fetch(url);",
      "  }",
      "  storeArrow = (k: string, url: string) => {",
      "    this.items.set(k, crypto.subtle.digest('SHA-256', new Uint8Array()));",
      "  };",
      "  async storeClean(k: string, url: string) {",
      "    const res = await fetch(url);",
      "    this.items.set(k, res);",
      "    this.inflight = res;",
      "  }",
      "}",
      "const singleton = new SingletonCache();",
      "class PerRequestCache {",
      "  readonly items = new Map();",
      "  inflight: unknown = null;",
      "  store(k: string, url: string) {",
      "    this.items.set(k, fetch(url));",
      "    this.inflight = fetch(url);",
      "  }",
      "}",
      "export function makePerRequest() { return new PerRequestCache(); }",
    ].join("\n");

    const found = findModulePromiseCaches("singleton-methods.ts", src);
    expect(found.map((v) => v.name)).toEqual([
      "SingletonCache.items",
      "SingletonCache.items",
      "SingletonCache.seen",
      "SingletonCache.inflight",
      "SingletonCache.items",
    ]);
  });

  it("taints local variables on any Promise-bearing reassignment across control-flow branches", () => {
    const src = [
      "const cache = new Map();",
      "let inflight: unknown = null;",
      "async function loadKey() { return 'k'; }",
      "function conditionalAssign(cond: boolean, k: string, url: string) {",
      "  let p: unknown;",
      "  if (cond) p = fetch(url);",
      "  cache.set(k, p);",
      "}",
      "function branchedJoin(cond: boolean, k: string, url: string) {",
      "  let q: unknown;",
      "  if (cond) {",
      "    q = fetch(url);",
      "  } else {",
      "    q = 'fallback';",
      "  }",
      "  cache.set(k, q);",
      "}",
      "function overwriteAfterPromise(cond: boolean) {",
      "  let r: unknown = loadKey();",
      "  if (cond) r = null;",
      "  inflight = r;",
      "}",
      "async function cleanBranches(cond: boolean, k: string, url: string) {",
      "  let ok: unknown;",
      "  if (cond) ok = await fetch(url);",
      "  else ok = 'fallback';",
      "  cache.set(k, ok);",
      "}",
    ].join("\n");

    const found = findModulePromiseCaches("reassigned-local.ts", src);
    expect(found.map((v) => v.name)).toEqual(["cache", "cache", "inflight"]);
  });

  it("tracks &&=, ||=, ??= Promise assignments and clears taint on unconditional await reassignment", () => {
    const src = [
      "const cache = new Map();",
      "let inflight: unknown = null;",
      "class SingletonCache {",
      "  readonly m = new Map();",
      "  store(k: string) {",
      "    let p: unknown = true;",
      "    p &&= fetch(k);",
      "    this.m.set(k, p);",
      "  }",
      "}",
      "const singleton = new SingletonCache();",
      "function logicalAssignModule(k: string) {",
      "  inflight &&= fetch(k);",
      "}",
      "async function awaitClearsUnconditional(k: string) {",
      "  let p: unknown = fetch(k);",
      "  p = await p;",
      "  cache.set(k, p);",
      "}",
      "async function conditionalAwaitKeepsTaint(cond: boolean, k: string) {",
      "  let p: unknown = fetch(k);",
      "  if (cond) p = await p;",
      "  cache.set(k, p);",
      "}",
    ].join("\n");

    const found = findModulePromiseCaches("assign-ops-and-await.ts", src);
    expect(found.map((v) => v.name)).toEqual([
      "SingletonCache.m",
      "inflight",
      "cache",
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
