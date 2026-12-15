// Who may touch the dispatch namespace (open-artifacts-cloud#849 Slice 3,
// security invariant 1). Installs trust the `mcpGateway` props only because
// nothing but the MCP gateway can build them, and the gateway is one of the
// few Workers that can reach an install's script at all. Three static rules:
//
//   1. `dispatch_namespaces` appears only in the dispatch, provisioner,
//      scheduler and mcp-gateway wranglers.
//   2. The literal `mcpGateway` appears in no source file outside
//      apps/mcp-gateway/src (tests and docs aside).
//   3. `.fetch` on a namespace stub (`<ns>.get(script, ...).fetch(...)`, or on
//      a variable assigned from such a `.get`) is called only in
//      apps/dispatch/src, apps/mcp-gateway/src and two provisioner paths.
//      direct-fetch.ts receives no props. The migration path has exactly
//      the static MIGRATION flag and takes no caller-controlled props.
//      A namespace receiver is any expression whose text contains DISPATCH
//      (case-insensitive: DISPATCHER, dispatcher, dispatchNamespace) or a
//      wrangler `dispatch_namespaces` binding name.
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
// The provisioner reaches an install through directFetch (design v7 5.2 f):
// `dispatcher.get(script).fetch(req)`, no props, host-checked.
const MIGRATION_PATH = "apps/provisioner/src/migration-objects.ts";
const FETCH_ALLOW = ["packages/provision/src/direct-fetch.ts"];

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
    // Install-side reader files that consume ctx.props.mcpGateway from the
    // dispatch envelope. They read the props the gateway set; they cannot
    // forge them because only apps/mcp-gateway has the dispatch_namespaces
    // binding (rule 1) and sets the props on .get() (rule 3).
    const INSTALL_READERS = new Set([
      "apps/server/src/auth/broker-transport.ts",
      "apps/server/src/mcp/gateway-entry.ts",
    ]);
    const hits = sources().filter(
      (f) =>
        !f.startsWith("apps/mcp-gateway/src/") &&
        !INSTALL_READERS.has(f) &&
        readFileSync(join(ROOT, f), "utf8").includes("mcpGateway"),
    );
    expect(hits).toEqual([]);
  });

  it("only dispatch, mcp-gateway and constrained provisioner paths call .fetch on a namespace stub", () => {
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
    const isNsText = (t: string) =>
      /dispatch/i.test(t) || [...bindings].some((b) => t.includes(b));
    const bad: string[] = [];
    const allowedGets: string[] = [];
    const migrationGets: string[] = [];
    for (const f of sources()) {
      const allowed =
        FETCH_APPS.some((a) => f.startsWith(`${a}/src/`)) ||
        FETCH_ALLOW.includes(f);
      const sf = ts.createSourceFile(
        f,
        readFileSync(join(ROOT, f), "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const unwrap = (n: ts.Expression): ts.Expression =>
        ts.isParenthesizedExpression(n) ||
        ts.isAsExpression(n) ||
        ts.isNonNullExpression(n) ||
        ts.isAwaitExpression(n)
          ? unwrap(n.expression)
          : n;
      const isStubGet = (e: ts.Expression): e is ts.CallExpression => {
        const u = unwrap(e);
        return (
          ts.isCallExpression(u) &&
          ts.isPropertyAccessExpression(u.expression) &&
          u.expression.name.text === "get" &&
          isNsText(u.expression.expression.getText(sf))
        );
      };
      // Variables assigned from a namespace `.get(...)`.
      const stubVars = new Set<string>();
      const collect = (n: ts.Node): void => {
        if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          n.initializer &&
          isStubGet(n.initializer)
        ) {
          stubVars.add(n.name.text);
        }
        if (f === MIGRATION_PATH && ts.isCallExpression(n) && isStubGet(n))
          migrationGets.push(n.getText(sf).replace(/\s/g, ""));
        ts.forEachChild(n, collect);
      };
      collect(sf);
      const visit = (n: ts.Node): void => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "fetch"
        ) {
          const recv = unwrap(n.expression.expression);
          const onStub =
            isStubGet(recv) ||
            (ts.isIdentifier(recv) && stubVars.has(recv.text));
          if (onStub && !allowed && f !== MIGRATION_PATH) bad.push(f);
          if (onStub && FETCH_ALLOW.includes(f) && isStubGet(recv))
            allowedGets.push(`${f}:${recv.arguments.length}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(bad).toEqual([]);
    expect(migrationGets).toEqual([
      "ctx.env.DISPATCHER.get(script,{props:{MIGRATION:true}})",
    ]);
    // The allow-listed path passes the script name only: no props.
    expect(allowedGets).toEqual(["packages/provision/src/direct-fetch.ts:1"]);
  });

  it("the fetch rule catches the stub call forms", () => {
    const scan = (src: string) => {
      const sf = ts.createSourceFile("x.ts", src, ts.ScriptTarget.Latest, true);
      const hits: string[] = [];
      const stubVars = new Set<string>();
      const isGet = (e: ts.Expression): boolean => {
        let r = e;
        while (
          ts.isParenthesizedExpression(r) ||
          ts.isAsExpression(r) ||
          ts.isNonNullExpression(r)
        )
          r = r.expression;
        return (
          ts.isCallExpression(r) &&
          ts.isPropertyAccessExpression(r.expression) &&
          r.expression.name.text === "get" &&
          /dispatch/i.test(r.expression.expression.getText(sf))
        );
      };
      const visit = (n: ts.Node): void => {
        if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          n.initializer &&
          isGet(n.initializer)
        )
          stubVars.add(n.name.text);
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "fetch"
        ) {
          const r = n.expression.expression;
          if (isGet(r) || (ts.isIdentifier(r) && stubVars.has(r.text)))
            hits.push(n.getText(sf));
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      return hits.length;
    };
    expect(
      scan("(env.DISPATCHER.get(s, { props }) as unknown as F).fetch(r);"),
    ).toBe(1);
    expect(scan("dispatcher.get(script).fetch(req);")).toBe(1);
    expect(scan("const s = env.DISPATCHER.get(x); s.fetch(r);")).toBe(1);
    expect(scan("env.OTHER.get(x).fetch(r);")).toBe(0);
  });
});
