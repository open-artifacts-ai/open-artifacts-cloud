// Who may touch the dispatch namespace (open-artifacts-cloud#849 Slice 3,
// security invariant 1). Installs trust the `mcpGateway` props only because
// nothing but the MCP gateway can build them, and the gateway is one of the
// few Workers that can reach an install's script at all. Three static rules:
//
//   1. `dispatch_namespaces` appears only in the dispatch, provisioner,
//      scheduler and mcp-gateway wranglers.
//   2. The literal `mcpGateway` appears in no source file outside
//      apps/mcp-gateway/src (tests and docs aside).
//   3. `.fetch` on a namespace stub (`env.<NS>.get(script, ...).fetch(...)`)
//      is called only in apps/dispatch/src and apps/mcp-gateway/src.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const NAMESPACE_APPS = [
  "apps/dispatch",
  "apps/mcp-gateway",
  "apps/provisioner",
  "apps/scheduler",
];
const FETCH_APPS = ["apps/dispatch", "apps/mcp-gateway"];

function walk(dir: string, out: string[] = []): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return out;
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    if (
      e.name === "node_modules" ||
      e.name === "dist" ||
      e.name.startsWith(".")
    )
      continue;
    const rel = posix.join(dir, e.name);
    if (e.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}

/** Non-test source files of every cloud app and package. */
function sources(): string[] {
  const roots = [
    ...readdirSync(join(ROOT, "apps")).map((a) => `apps/${a}/src`),
    ...readdirSync(join(ROOT, "packages")).map((p) => `packages/${p}/src`),
  ];
  return roots
    .flatMap((r) => walk(r))
    .filter((f) => /\.(ts|tsx|mts|cts|js|mjs)$/.test(f));
}

const strip = (s: string) =>
  s.replace(
    /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_m, str) => str ?? "",
  );

const wranglers = () =>
  readdirSync(join(ROOT, "apps")).flatMap((a) =>
    readdirSync(join(ROOT, "apps", a))
      .filter((f) => /^wrangler.*\.jsonc$/.test(f))
      .map((f) => `apps/${a}/${f}`),
  );

describe("dispatch namespace access (cloud #849 invariant 1)", () => {
  it("dispatch_namespaces appears only in the dispatch, provisioner, scheduler and mcp-gateway wranglers", () => {
    const holders = new Set(
      wranglers()
        .filter((f) =>
          strip(readFileSync(join(ROOT, f), "utf8")).includes(
            '"dispatch_namespaces"',
          ),
        )
        .map((f) => f.split("/").slice(0, 2).join("/")),
    );
    expect([...holders].sort()).toEqual(NAMESPACE_APPS);
  });

  it("the literal mcpGateway appears only in apps/mcp-gateway/src", () => {
    const hits = sources().filter(
      (f) =>
        !f.startsWith("apps/mcp-gateway/src/") &&
        readFileSync(join(ROOT, f), "utf8").includes("mcpGateway"),
    );
    expect(hits).toEqual([]);
  });

  it("only dispatch and mcp-gateway call .fetch on a namespace stub", () => {
    // The binding names the wranglers give their namespaces.
    const bindings = new Set<string>(["DISPATCHER"]);
    for (const f of wranglers()) {
      const text = strip(readFileSync(join(ROOT, f), "utf8"));
      for (const m of text.matchAll(
        /"dispatch_namespaces"\s*:\s*\[([\s\S]*?)\]/g,
      ))
        for (const b of (m[1] ?? "").matchAll(/"binding"\s*:\s*"([^"]+)"/g))
          if (b[1]) bindings.add(b[1]);
    }
    const bad: string[] = [];
    for (const f of sources()) {
      if (FETCH_APPS.some((a) => f.startsWith(`${a}/src/`))) continue;
      const sf = ts.createSourceFile(
        f,
        readFileSync(join(ROOT, f), "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const unwrap = (n: ts.Expression): ts.Expression =>
        ts.isParenthesizedExpression(n) ||
        ts.isAsExpression(n) ||
        ts.isNonNullExpression(n)
          ? unwrap(n.expression)
          : n;
      const visit = (n: ts.Node): void => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "fetch"
        ) {
          const recv = unwrap(n.expression.expression);
          if (
            ts.isCallExpression(recv) &&
            ts.isPropertyAccessExpression(recv.expression) &&
            recv.expression.name.text === "get" &&
            [...bindings].some((b) => recv.expression.getText(sf).includes(b))
          )
            bad.push(f);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(bad).toEqual([]);
  });

  it("the fetch rule catches the stub call forms", () => {
    const sf = ts.createSourceFile(
      "x.ts",
      "(env.DISPATCHER.get(s, { props }) as unknown as F).fetch(req);",
      ts.ScriptTarget.Latest,
      true,
    );
    let found = false;
    const visit = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "fetch"
      ) {
        let r: ts.Expression = n.expression.expression;
        while (ts.isParenthesizedExpression(r) || ts.isAsExpression(r))
          r = r.expression;
        found = ts.isCallExpression(r);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(found).toBe(true);
  });
});
