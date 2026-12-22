import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import {
  isReservedHostedBindingName,
  RESERVED_HOSTED_BINDING_NAMES,
  VERIFIED_SHARED_DO_BINDINGS,
} from "../../packages/provision/contract/policy.ts";

const root = join(import.meta.dirname, "../..");
const server = join(root, "apps/server/src");
const shared = join(root, "apps/provisioner/shared");
type Binding = { name: string; class_name: string };

// Resolve Pick<Env, ...> and intersections through TypeScript so optional Env
// properties and PageStores use their original namespace declarations.
function runtimeBindings(): Binding[] {
  const entry = join(server, "multitenant/index.ts");
  const program = ts.createProgram([entry], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  });
  const checker = program.getTypeChecker();
  function exportsOf(path: string) {
    const file = program.getSourceFile(path);
    const symbol = file && checker.getSymbolAtLocation(file);
    if (!symbol) throw new Error(`Cannot resolve ${path}`);
    return checker.getExportsOfModule(symbol);
  }
  const bindings = new Map<string, string>();
  for (const [file, alias] of [
    ["multitenant/env.ts", "SharedEnv"],
    ["page-reads/tenant-stores.ts", "PageStores"],
  ]) {
    const symbol = exportsOf(join(server, file)).find((s) => s.name === alias);
    if (!symbol) throw new Error(`Cannot resolve ${alias}`);
    const properties = checker.getDeclaredTypeOfSymbol(symbol).getProperties();
    expect(properties.length, alias).toBeGreaterThan(0);
    for (const prop of properties) {
      for (const decl of prop.declarations ?? []) {
        if (!ts.isPropertySignature(decl) || !decl.type) continue;
        const type = decl.type;
        if (
          !ts.isTypeReferenceNode(type) ||
          type.typeName.getText() !== "DurableObjectNamespace"
        )
          continue;
        const cls = type.typeArguments?.[0];
        if (!cls) throw new Error(`Missing class for ${prop.name}`);
        bindings.set(prop.name, cls.getText());
      }
    }
  }
  expect(bindings.get("WORKSPACE_DB")).toBe("WorkspaceDbDO");
  const classes = exportsOf(entry)
    .filter((s) => {
      const target =
        s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
      return target.flags & ts.SymbolFlags.Class;
    })
    .map((s) => s.name);
  expect([...bindings.values()].sort()).toEqual(classes.sort());
  return Array.from(bindings, ([name, class_name]) => ({ name, class_name }));
}

function checkConfig(file: string, env: string, expected: Binding[]) {
  const target = JSON.parse(readFileSync(join(shared, file), "utf8")).env[env];
  const migrated = target.migrations.flatMap(
    (m: { new_sqlite_classes?: string[] }) => m.new_sqlite_classes ?? [],
  );
  const label = `${file} ${env}`;
  for (const binding of expected)
    expect(
      target.durable_objects.bindings,
      `${label} ${binding.name}`,
    ).toContainEqual(binding);
  expect(target.durable_objects.bindings, label).toHaveLength(expected.length);
  expect(migrated.sort(), label).toEqual(
    expected.map((b) => b.class_name).sort(),
  );
}

function statements(file: string) {
  return ts.createSourceFile(
    file,
    readFileSync(join(shared, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  ).statements;
}

it("keeps both shared Workers in sync with the pinned runtime", () => {
  const expected = runtimeBindings();
  for (const env of ["staging", "prod"])
    checkConfig("wrangler.jsonc", env, expected);
  checkConfig("wrangler.redline.jsonc", "staging", expected);

  const bases = new Map<string, ts.Expression>();
  const namespaces: string[] = [];
  for (const node of statements("index.mjs")) {
    if (
      ts.isClassDeclaration(node) &&
      node.name &&
      node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      const base = node.heritageClauses?.find(
        (c) => c.token === ts.SyntaxKind.ExtendsKeyword,
      )?.types[0]?.expression;
      if (base) bases.set(node.name.text, base);
    }
    if (!ts.isVariableStatement(node)) continue;
    for (const decl of node.declarationList.declarations) {
      const init = decl.initializer;
      if (
        decl.name.getText() !== "namespaces" ||
        !init ||
        !ts.isNewExpression(init) ||
        init.expression.getText() !== "Set"
      )
        continue;
      const list = init.arguments?.[0];
      if (list && ts.isArrayLiteralExpression(list))
        namespaces.push(
          ...list.elements.filter(ts.isStringLiteral).map((e) => e.text),
        );
    }
  }
  const reexports = statements("redline.mjs").flatMap((node) => {
    if (
      !ts.isExportDeclaration(node) ||
      !node.moduleSpecifier ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      node.moduleSpecifier.text !== "./index.mjs" ||
      !node.exportClause ||
      !ts.isNamedExports(node.exportClause)
    )
      return [];
    return node.exportClause.elements
      .filter((e) => !e.propertyName)
      .map((e) => e.name.text);
  });
  for (const { name, class_name: cls } of expected) {
    expect(reexports).toContain(cls);
    const base = bases.get(cls);
    if (name === "WORKSPACE_DB") {
      expect(base?.getText()).toBe(`runtime.${cls}`);
      continue;
    }
    expect(namespaces).toContain(name);
    if (!base || !ts.isCallExpression(base))
      throw new Error(`Missing tracked export for ${cls}`);
    expect(base.expression.getText()).toBe("tracked");
    const [runtime, binding] = base.arguments;
    expect(runtime.getText()).toBe(`runtime.${cls}`);
    expect(ts.isStringLiteral(binding) && binding.text).toBe(name);
  }

  // Keep the standalone contract policy's verified shared/redline DO coverage
  // table in exact lockstep with the live runtime, Wrangler configs, tracked
  // exports, erase registry, and redline re-exports.
  const expectedTenantBindings = expected
    .filter(({ name }) => name !== "WORKSPACE_DB")
    .map(({ name, class_name }) => [name, class_name] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const policyBindings = [...VERIFIED_SHARED_DO_BINDINGS.entries()].sort(
    ([a], [b]) => a.localeCompare(b),
  );
  expect(policyBindings).toEqual(expectedTenantBindings);
  expect(isReservedHostedBindingName("WORKSPACE_DB")).toBe(true);
  for (const [bindingName] of policyBindings) {
    expect(isReservedHostedBindingName(bindingName), bindingName).toBe(false);
  }
});

it("matches VERIFIED_SHARED_DO_BINDINGS against shared/redline Wrangler configs, index.mjs, and redline.mjs", () => {
  const parseJsonc = (file: string) => {
    const { config, error } = ts.parseConfigFileTextToJson(
      file,
      readFileSync(join(shared, file), "utf8"),
    );
    if (error) {
      throw new Error(
        `Failed to parse ${file}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`,
      );
    }
    return config as {
      env: Record<
        string,
        {
          durable_objects: { bindings: Binding[] };
          migrations: {
            new_sqlite_classes?: string[];
            new_classes?: string[];
          }[];
        }
      >;
    };
  };

  const sharedWrangler = parseJsonc("wrangler.jsonc");
  const redlineWrangler = parseJsonc("wrangler.redline.jsonc");
  const indexSrc = readFileSync(join(shared, "index.mjs"), "utf8");
  const redlineSrc = readFileSync(join(shared, "redline.mjs"), "utf8");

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
      const migrated = env.migrations.flatMap((m) => [
        ...(m.new_sqlite_classes ?? []),
        ...(m.new_classes ?? []),
      ]);
      expect(migrated, `${label} migration ${className}`).toContain(className);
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
    const tenantPairs = env.durable_objects.bindings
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

it("rejects a runtime namespace absent from the shared Worker", () => {
  expect(() =>
    checkConfig("wrangler.jsonc", "prod", [
      { name: "MISSING", class_name: "Missing" },
    ]),
  ).toThrow("wrangler.jsonc prod MISSING");
});
