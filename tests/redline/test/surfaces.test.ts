import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONTENT_POLICY,
  OAUTH_PROVIDER_ROUTES,
  READONLY_TOKEN_ROUTES,
  ROUTE_POLICY,
  TEAM_ROUTES,
  TOOL_POLICY,
} from "@oa/server/src/auth/route-policy-table.ts";
import { FOREIGN_CALLERS } from "@oa/server/test/authz/expect.ts";
import {
  ORG_SURFACES,
  SPACE_SURFACES,
  SURFACES,
} from "@oa/server/test/authz/surfaces.ts";
import {
  TEST_GROUP_ID,
  TEST_HOOK_REFUSALS,
  TEST_OTP_OUTCOMES,
  TestDirectoryGroupsInputSchema,
} from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { pinnedContract } from "../../../packages/provision/contract/read.ts";
import { slot, slotValue } from "../src/creds.ts";
import {
  HOOK_OTP_OUTCOMES,
  HOOK_REFUSALS,
  HttpError,
  hook,
  hookReason,
  SetupHookError,
} from "../src/http.ts";
import {
  interactiveRoutes,
  pinnedRoutes,
  SERVER_SRC,
} from "../src/interactive-routes.ts";
import {
  crossCheck,
  crossDenied,
  crossProbe,
  crossWrite,
  NotRefused,
  type ProbeFetch,
  registerMarker,
  type Side,
  type Verdict,
} from "../src/refused.ts";
import { parseManifest } from "../src/report.ts";
import { loadManifest } from "../src/reporter.ts";
import {
  KEPT_SURFACES,
  surfaceCite,
  surfaceCiteGaps,
} from "../src/retired-split.ts";
import {
  A_AT_A,
  citationGaps,
  cleanup,
  coverageReport,
  derive,
  FOREIGN_OF,
  GRANT_CASE_TIMEOUT_MS,
  GRANT_LIST_MS,
  groupSeed,
  type HiddenToolDeps,
  HOOK_SPACE_ID,
  HOSTED_FEATURES,
  hiddenToolGate,
  inShard,
  interactiveOrgRoutes,
  ORG_FRESH,
  type ProbeCase,
  pickOwnGrant,
  probeCases,
  readRepoFile,
  runRead,
  SHARD_B_PREFIXES,
  SMOKES,
  SURFACES_DESCRIBE,
  SURFACES_FILE,
  smokeGaps,
  surfaceManifestCases,
  surfaceShard,
  viaTarget,
  type World,
  worldGroups,
  worldSpaces,
} from "../src/surfaces.ts";
import { loadTargets, type Target } from "../src/targets.ts";
import { type Fake, fakeServer, json, secretDir } from "./fake.ts";

const toDispose: (() => unknown)[] = [];
afterEach(async () => {
  for (const d of toDispose.splice(0)) await d();
});

describe("the two surfaces shards (#26)", () => {
  const names = derive().cases.map((c) => c.name);

  it("every case is in exactly one shard, and an unsharded run has them all", () => {
    const a = names.filter((n) => inShard(n, "a"));
    const b = names.filter((n) => inShard(n, "b"));
    expect(a.length + b.length).toBe(names.length);
    expect(a.filter((n) => b.includes(n))).toEqual([]);
    expect(names.every((n) => inShard(n, undefined))).toBe(true);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
  });

  it("every shard b prefix names a case, and shard b holds exactly the cases under them", () => {
    for (const p of SHARD_B_PREFIXES)
      expect(
        names.some((n) => n.startsWith(p)),
        p,
      ).toBe(true);
    const b = names.filter((n) => inShard(n, "b"));
    const under = names.filter((n) =>
      SHARD_B_PREFIXES.some((p) => n.startsWith(p)),
    );
    expect(b).toEqual(under);
    // Nothing outside the prefixes is in b, and the coverage case is not.
    expect(
      b.filter((n) => !SHARD_B_PREFIXES.some((p) => n.startsWith(p))),
    ).toEqual([]);
    expect(inShard("every ROUTE_POLICY route", "b")).toBe(false);
    expect(inShard("a brand new group [pat]", "b")).toBe(false);
  });

  it("REDLINE_SURFACES_SHARD is a, b or unset", () => {
    expect(surfaceShard({})).toBeUndefined();
    expect(surfaceShard({ REDLINE_SURFACES_SHARD: "a" })).toBe("a");
    expect(surfaceShard({ REDLINE_SURFACES_SHARD: " b " })).toBe("b");
    expect(() => surfaceShard({ REDLINE_SURFACES_SHARD: "c" })).toThrow(
      /REDLINE_SURFACES_SHARD/,
    );
  });
});

describe("probe cases (derived from public's route policy table and surfaces)", () => {
  const d = derive();
  const { cases, dropped } = d;
  function featureOff(route: string) {
    const { data } = pinnedContract();
    const flags = (
      data as typeof data & {
        runtimeFlags?: Record<string, { defaultEnabled: boolean }>;
      }
    ).runtimeFlags;
    if (
      !data.routes[route]?.runtimeFlags?.some(
        (flag) => flags?.[flag]?.defaultEnabled === false,
      )
    )
      return false;
    expect(dropped.find((x) => x.routes.includes(route))?.why).toBe(
      "feature-off",
    );
    expect(cases.some((c) => c.routes.includes(route))).toBe(false);
    return true;
  }

  it("checks all pinned routes, tools, auth gates and hook refusals against the public tables", () => {
    const { data } = pinnedContract();
    expect(Object.keys(data.routes).sort()).toEqual(
      [...Object.keys(ROUTE_POLICY), ...OAUTH_PROVIDER_ROUTES].sort(),
    );
    for (const route of OAUTH_PROVIDER_ROUTES)
      expect(data.routes[route]).toEqual({ auth: "oauth-provider" });
    for (const [table, rules] of [
      [ROUTE_POLICY, data.routes],
      [CONTENT_POLICY, data.contentRoutes],
      [TOOL_POLICY, data.tools],
    ] as const) {
      expect(
        Object.keys(rules)
          .filter((key) => rules[key].auth !== "oauth-provider")
          .sort(),
      ).toEqual(Object.keys(table).sort());
      for (const [key, policy] of Object.entries(table)) {
        const rule = rules[key];
        expect(Object.hasOwn(policy, rule.auth), key).toBe(true);
        if ("org" in policy) expect(rule).toMatchObject({ action: policy.org });
        if ("artifact" in policy)
          expect(rule).toMatchObject({ action: policy.artifact });
      }
    }
    for (const [route, rule] of Object.entries(data.routes)) {
      expect(!!rule.readOnlyToken, route).toBe(
        READONLY_TOKEN_ROUTES.has(route),
      );
      expect(!!rule.team, route).toBe(TEAM_ROUTES.has(route));
    }
    expect(data.hookRefusals).toEqual([...HOOK_REFUSALS].sort());
  });

  it("summarizes coverage independently of the policy representation", () => {
    const cov = coverageReport(d);
    expect(cov.total).toBeGreaterThan(0);
    expect(cov.probed + cov.denyOnly + cov.dropped + cov.uncovered.length).toBe(
      cov.total,
    );
    expect(
      Object.values(cov.byDropWhy).reduce((n, rs) => n + (rs?.length ?? 0), 0),
    ).toBe(cov.dropped);
    expect(cov.probed).toBeGreaterThan(0);
    expect(cov.denyOnly).toBeGreaterThan(0);
    expect(Array.isArray(cov.uncovered)).toBe(true);
  });

  it("uses the hosted cookie matrix for the interactive agent profile when present", () => {
    const route = "GET /api/v1/artifacts/:id/agent-profile";
    const name = "artifact agent profile [session]";
    const probes = cases.filter((c) => c.routes.includes(route));
    if (!pinnedContract().data.routes[route]) {
      expect(probes).toEqual([]);
      expect(surfaceCite(name)).toBeNull();
      return;
    }

    if (featureOff(route)) return;
    expect(pinnedRoutes()).toContain(route);
    expect(ROUTE_POLICY[route]).toEqual({
      artifact: "view",
      runtimeFlag: "artifacts.viewer_presence",
    });
    expect(SURFACES.find((s) => s.name === "agent profile")).toMatchObject({
      action: "agent.profile",
      via: "rest",
      routes: [route],
    });
    expect(probes.map((c) => c.name)).toEqual([name]);
    expect(KEPT_SURFACES.has(name)).toBe(false);
    expect(surfaceCite(name)).toMatchObject({
      each: { table: "SURFACES", value: "agent profile", caller: "orgAdmin" },
    });
  });

  it("uses the hosted cookie matrix for the interactive bus agent profile when present", () => {
    const route = "GET /api/v1/bus/agent-profile";
    const name = "org GET /api/v1/bus/agent-profile [session]";
    const probes = cases.filter((c) => c.routes.includes(route));
    if (!pinnedContract().data.routes[route]) {
      expect(probes).toEqual([]);
      expect(surfaceCite(name)).toBeNull();
      return;
    }

    if (featureOff(route)) return;
    expect(pinnedRoutes()).toContain(route);
    expect(ROUTE_POLICY[route]).toEqual({
      org: "mcp.connect",
      runtimeFlag: "agents.consolidated_view",
    });
    expect(probes.map((c) => c.name)).toEqual([name]);
    expect(KEPT_SURFACES.has(name)).toBe(false);
    expect(surfaceCite(name)).toMatchObject({
      each: {
        table: "ORG_SURFACES",
        value: route,
        caller: "every caller",
      },
    });
  });

  it("reports a route, MCP tool or content route added to public's policy tables without a probe", () => {
    const base = coverageReport(d);
    const { data } = pinnedContract();
    const cov = coverageReport(d, {
      runtimeFlags: data.runtimeFlags,
      routes: {
        ...data.routes,
        "POST /api/v1/unprobed-route": { org: "mcp.connect" },
        "GET /public-only-route": { public: "health" },
        "GET /signed-only-route": { signed: "token" },
      },
      tools: {
        ...data.tools,
        unprobed_tool: { user: "test" },
      },
      content: {
        ...data.contentRoutes,
        "POST /unprobed-content": { signed: "token" },
        "GET /_oa/new-public": { public: "bundle" },
      },
    });
    expect(cov.uncovered).toEqual(
      [
        ...base.uncovered,
        "POST /api/v1/unprobed-route",
        "content:POST /unprobed-content",
        "tool:unprobed_tool",
      ].sort(),
    );
  });

  it("trusts the pinned policy tables over legacy public-route lists when a route becomes scoped", () => {
    const base = coverageReport(d);
    const { data } = pinnedContract();
    const cov = coverageReport(d, {
      runtimeFlags: data.runtimeFlags,
      routes: {
        ...data.routes,
        "GET /skill.md": { user: "the caller" },
      },
      tools: data.tools,
      content: {
        ...data.contentRoutes,
        "GET /robots.txt": { signed: "token" },
      },
    });
    expect(cov.total).toBe(base.total + 2);
    expect(cov.uncovered).toEqual(
      [...base.uncovered, "GET /skill.md", "content:GET /robots.txt"].sort(),
    );
  });

  it("classifies default-off flagged unprobed routes as feature-off rather than uncovered", () => {
    const base = coverageReport(d);
    const { data } = pinnedContract();
    const route = "POST /api/v1/support-access/exit";
    const cov = coverageReport(d, {
      runtimeFlags: {
        ...data.runtimeFlags,
        "admin.support_access": { defaultEnabled: false },
      },
      routes: {
        ...data.routes,
        [route]: { auth: "user", runtimeFlags: ["admin.support_access"] },
      },
      tools: data.tools,
      content: data.contentRoutes,
    });
    expect(cov.uncovered).toEqual(base.uncovered);
    expect(cov.byDropWhy["feature-off"]).toContain(route);
  });

  it("reports an uncovered route when its probe case is missing (never counts a drop as probed)", () => {
    const without = (r: string) =>
      coverageReport({
        cases: cases.filter((c) => !c.routes.includes(r)),
        dropped: dropped.filter((x) => !x.routes.includes(r)),
      });
    expect(without("GET /api/v1/me").uncovered).toContain("GET /api/v1/me");
    expect(without("tool:list_spaces").uncovered).toContain("tool:list_spaces");
    expect(without("content:GET /*").uncovered).toContain("content:GET /*");
    // Dropping a route without a live case reports it under dropped/byDropWhy, never probed.
    const withDrop = coverageReport({
      cases: cases.filter((c) => !c.routes.includes("GET /api/v1/settings")),
      dropped: [
        ...dropped,
        {
          name: "org GET /api/v1/settings",
          routes: ["GET /api/v1/settings"],
          why: "owner-only",
          reason: "r",
        },
      ],
    });
    expect(withDrop.byDropWhy["owner-only"]).toContain("GET /api/v1/settings");
    expect(withDrop.probed).toBe(coverageReport(d).probed - 1);
  });

  it("drops routes gated by any default-off flag only when defaults are exported", () => {
    const route = "GET /api/v1/me";
    const { data } = pinnedContract();
    const policies = {
      routes: {
        ...data.routes,
        [route]: {
          ...data.routes[route],
          runtimeFlags: ["enabled", "preview"],
        },
      },
      tools: data.tools,
      content: data.contentRoutes,
    };
    expect(
      derive({ policies }).cases.some((c) => c.routes.includes(route)),
    ).toBe(true);
    const gated = {
      ...policies,
      runtimeFlags: {
        enabled: { defaultEnabled: true },
        preview: { defaultEnabled: false },
      },
    };
    const result = derive({ policies: gated });
    expect(result.cases.some((c) => c.routes.includes(route))).toBe(false);
    expect(result.dropped).toContainEqual(
      expect.objectContaining({ routes: [route], why: "feature-off" }),
    );
    expect(coverageReport(result, gated).byDropWhy["feature-off"]).toContain(
      route,
    );
  });

  it("drops a route a hosted FEATURES flag turns off (usage_off)", () => {
    expect(HOSTED_FEATURES).toContain("usage_off");
    expect(dropped.find((x) => x.name === "org GET /api/v1/usage")?.why).toBe(
      "feature-off",
    );
  });

  it("has unique names; every surface is a case, a derived drop, or unsupported", () => {
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
    const droppedNames = new Set(dropped.map((x) => x.name));
    const unsupportedNames = new Set(d.unsupported ?? []);
    for (const x of dropped) expect(x.reason).not.toBe("");
    const prefixes = [
      ...SURFACES.map((s) => `artifact ${s.name}`),
      ...ORG_SURFACES.map((s) => `org ${s.route}`),
      ...SPACE_SURFACES.map((s) => `space ${s.name}`),
    ];
    for (const p of prefixes)
      expect(
        droppedNames.has(p) ||
          unsupportedNames.has(p) ||
          cases.some((c) => c.name.startsWith(`${p} [`)),
      ).toBe(true);
  });

  it("runs every mutating probe through crossWrite on a throwaway, never on the world", () => {
    const mutating = new Set([
      ...SURFACES.filter((s) => s.mutates).map((s) => `artifact ${s.name}`),
      ...ORG_SURFACES.filter((s) => s.mutates).map((s) => `org ${s.route}`),
      // #839: realOnly instance writes run on a throwaway.
      ...Object.keys(ORG_FRESH).map((r) => `org ${r}`),
      ...SPACE_SURFACES.filter((s) => s.mutates).map((s) => `space ${s.name}`),
    ]);
    expect(mutating.size).toBeGreaterThan(0);
    for (const c of cases) {
      const base = c.name.replace(/ \[(session|pat|oauth)\]$/, "");
      if (mutating.has(base)) {
        expect(c.write).toBeDefined();
        expect(c.run).toBeUndefined();
      } else {
        expect(c.run).toBeDefined();
        expect(c.write).toBeUndefined();
      }
    }
  });

  it("deny-only: derived from real-only and interactive-only drops, with no hand-written count", () => {
    const only = cases.filter((c) => c.denyOnly);
    expect(only.map((c) => c.name).sort()).toEqual(
      dropped
        .filter((x) => x.why === "real-only" || x.why === "interactive-only")
        .map((x) => `${x.name} [session]`)
        .sort(),
    );
    expect(only.length).toBeGreaterThan(0);
    for (const c of only) expect(c.run).toBeDefined();
  });

  it("#1204/#1313: derives interactive-only org routes at the pin", () => {
    const interactive = interactiveOrgRoutes();
    // Known interactive-only routes (direct and via helpers) are detected automatically.
    for (const r of [
      "POST /api/v1/members/:id/erase",
      "POST /api/v1/xshare/inbox/:id/accept",
      "POST /api/v1/xshare/inbox/:id/block",
      "POST /api/v1/xshare/inbox/:id/hide",
      "PUT /api/v1/bus/links",
      "PUT /api/v1/bus/roles",
      "DELETE /api/v1/bus/roles/:id",
    ]) {
      expect(interactive.has(r)).toBe(true);
      if (featureOff(r)) continue;
      expect(dropped.find((y) => y.routes.includes(r))?.why).toBe(
        "interactive-only",
      );
      expect(cases.find((c) => c.routes.includes(r))?.denyOnly).toBe(true);
    }
    // Routes with optional/write-only interactiveSession checks stay ordinary probed cases automatically.
    for (const r of [
      "GET /api/v1/me/push/key",
      "GET /api/v1/me/push/subscriptions",
      "GET /api/v1/bus/machines",
    ]) {
      expect(interactive.has(r)).toBe(false);
      if (featureOff(r)) continue;
      expect(cases.some((c) => c.routes.includes(r) && !c.denyOnly)).toBe(true);
    }
    // Write routes sharing a write-flag helper stay interactive-only.
    for (const r of [
      "POST /api/v1/me/push/subscriptions",
      "PATCH /api/v1/me/push/subscriptions/:id",
      "DELETE /api/v1/me/push/subscriptions/:id",
    ]) {
      expect(interactive.has(r)).toBe(true);
      if (featureOff(r)) continue;
      expect(cases.find((c) => c.routes.includes(r))?.denyOnly).toBe(true);
    }
    // A brand-new interactive route in apps/server/src becomes denyOnly automatically without cloud edits.
    const synth = derive({
      interactive: new Set([...interactive, "GET /api/v1/me"]),
    });
    expect(
      synth.dropped.find((y) => y.routes.includes("GET /api/v1/me"))?.why,
    ).toBe("interactive-only");
    expect(
      synth.cases.find((c) => c.routes.includes("GET /api/v1/me"))?.denyOnly,
    ).toBe(true);
  });

  it("#838: v1 handles shared paths and new interactive POSTs without reading handlers", () => {
    const data = structuredClone(pinnedContract().data);
    data.routes["POST /api/v1/example"] = { auth: "user", interactive: true };
    const pin = { data, legacy: false };
    const noScan = () => {
      throw new Error("v1 must not scan sources");
    };
    expect(pinnedRoutes({ all: true }, pin, noScan)).toContain(
      "POST /api/v1/design",
    );
    const interactive = pinnedRoutes({}, pin, noScan);
    expect(interactive).toContain("POST /api/v1/example");
    expect(interactive).not.toContain("POST /api/v1/design");
  });

  it("#1313: the reader sees every org route the server registers", () => {
    const all = new Set(pinnedRoutes({ all: true }));
    expect(all.size).toBeGreaterThan(100);
    expect(ORG_SURFACES.map((s) => s.route).filter((r) => !all.has(r))).toEqual(
      [],
    );
  });

  it("pairs each loop method with its original path and respects shadowing", () => {
    const files = [
      {
        path: "loop.ts",
        src: [
          'for (const method of ["get", "post"] as const) {',
          '  app[method]("/actions/" + method, (c) => c.json({}));',
          '  { const method = "inner"; app.get("/actions/" + method, (c) => c.json({})); }',
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "GET /actions/get",
      "GET /actions/inner",
      "POST /actions/post",
    ]);
  });

  it("#1313: the interactive scan follows enforcing helpers and ignores optional browser checks", () => {
    const files = [
      {
        path: "auth.ts",
        src: [
          "export function gate(c) {",
          "  // interactiveSession(c) in a comment is not a call",
          '  if (!interactiveSession(c)) throw new Error("}");',
          "  return c;",
          "}",
          "export const isBrowser = (c) => interactiveSession(c);",
          "export const other = (c) => requireUser(c);",
        ].join("\n"),
      },
      {
        path: "errors.ts",
        src: 'export const denyBrowser = (c) => c.json({ error: "forbidden" }, 403);\n',
      },
      {
        path: "a.ts",
        src: [
          'import { gate, isBrowser, other } from "./auth.js";',
          'import { denyBrowser } from "./errors.js";',
          "const twice = async (c) => { gate(c); };",
          "const byPred = (c) => { if (!isBrowser(c)) throw new Error('no'); };",
          "function flagGate(c, write: boolean) {",
          "  const user = other(c);",
          "  if (write && !interactiveSession(c)) throw new Error('no');",
          "  return user;",
          "}",
          "export function mountA(app) {",
          '  app.put(R.busLinks, async (c) => { const user = await twice(c); return c.json({ re: /[{"]/ }); });',
          "  app.get(R.busLinks, async (c) => { const user = other(c); return c.json(user); });",
          "  // Optional browser check for an extra field: NOT interactive-only.",
          '  app.get("/optional-field", async (c) => {',
          "    const user = other(c);",
          '    if (c.req.header("X-Opt") === "1" && interactiveSession(c)) return c.json({ user, extra: true });',
          "    return c.json({ user });",
          "  });",
          "  // Negated browser check in response payload: both callers get 200, NOT interactive-only.",
          '  app.get("/readonly-flag", async (c) => {',
          "    const user = other(c);",
          "    return c.json({ user, readOnly: !interactiveSession(c) });",
          "  });",
          "  // Positive browser branch with 403 fallback: browser 200, token 403 -> interactive-only.",
          '  app.get("/positive-then-403", async (c) => {',
          "    const user = other(c);",
          "    if (interactiveSession(c)) return c.json({ user });",
          '    return c.json({ error: "forbidden" }, 403);',
          "  });",
          "  // Ternary status and c.status(403) fallback: browser 200, token 403 -> interactive-only.",
          '  app.get("/ternary-403", async (c) => {',
          "    const status = interactiveSession(c) ? 200 : 403;",
          "    return c.json({ ok: interactiveSession(c) }, status);",
          "  });",
          '  app.get("/c-status-403", async (c) => {',
          "    if (interactiveSession(c)) return c.json({ ok: true });",
          "    c.status(403);",
          '    return c.json({ error: "forbidden" });',
          "  });",
          '  app.get("/imported-deny-403", async (c) => {',
          "    if (interactiveSession(c)) return c.json({ ok: true });",
          "    return denyBrowser(c);",
          "  });",
          "  // Optional conditional guard on body data: NOT interactive-only.",
          '  app.post("/optional-guard", async (c) => {',
          "    if (body.people?.length && !interactiveSession(c)) throw new Error('no');",
          "    return c.json({ ok: true });",
          "  });",
          "  // Boolean-flag helper: false stays ordinary, true is interactive-only.",
          '  app.get("/flag-read", async (c) => { flagGate(c, false); return c.json({}); });',
          '  app.post("/flag-write", async (c) => { flagGate(c, true); return c.json({}); });',
          '  app.post("/pred-enforced", async (c) => { byPred(c); return c.json({}); });',
          '  app.post("/x/:id", other);',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: server source text
          "  app.delete(`${R.busMachines}/:id`, twice);",
          "  app.patch(SOME_PATH, gate);",
          "  app.post(P, gate);",
          '  for (const method of ["put", "delete"] as const)',
          '    app[method]("/y", async (c) => twice(c));',
          "}",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: server source text
          "const P = `${R.busMachines}/x`;",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files)).toEqual([
      "DELETE /api/v1/bus/machines/:id",
      "DELETE /y",
      "GET /c-status-403",
      "GET /imported-deny-403",
      "GET /positive-then-403",
      "GET /ternary-403",
      "PATCH ?SOME_PATH",
      "POST /api/v1/bus/machines/x",
      "POST /flag-write",
      "POST /pred-enforced",
      "PUT /api/v1/bus/links",
      "PUT /y",
    ]);
  });

  it("resolves string path constants and route objects imported from @oa/shared (e.g. DESIGN_CREATE_PATH)", () => {
    const files = [
      {
        path: "routes.ts",
        src: [
          'import { AUTH, MCP_PATH, MEMORY_MCP_PATH as MEM } from "@oa/shared";',
          "export function mount(app) {",
          "  app.post(MCP_PATH, (c) => c.json({}));",
          "  app.post(MEM, (c) => c.json({}));",
          "  app.post(AUTH.logout, (c) => c.json({}));",
          "  {",
          '    const MCP_PATH = "/local-shadow";',
          "    app.get(MCP_PATH, (c) => c.json({}));",
          "  }",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "GET /local-shadow",
      "POST /auth/logout",
      "POST /mcp",
      "POST /memory/mcp",
    ]);
  });

  it("restricts @oa/shared resolution strictly to @oa/shared imports (unrelated files cannot override or invent routes)", () => {
    const files = [
      {
        path: "unrelated.ts",
        src: [
          'export const MCP_PATH = "/unrelated-override";',
          'export const NOT_IN_SHARED = "/invented-route";',
        ].join("\n"),
      },
      {
        path: "routes.ts",
        src: [
          'import { MCP_PATH, NOT_IN_SHARED } from "@oa/shared";',
          'import { MCP_PATH as OTHER_PKG_PATH } from "some-other-pkg";',
          'import { MCP_PATH as REL_PATH } from "./unrelated.js";',
          "export function mount(app) {",
          "  app.post(MCP_PATH, (c) => c.json({}));",
          "  app.get(NOT_IN_SHARED, (c) => c.json({}));",
          "  app.put(OTHER_PKG_PATH, (c) => c.json({}));",
          "  app.delete(REL_PATH, (c) => c.json({}));",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "DELETE /unrelated-override",
      "GET ?NOT_IN_SHARED",
      "POST /mcp",
      "PUT ?OTHER_PKG_PATH",
    ]);
  });

  it("respects lexical variable shadowing (parameters, let/var, destructured bindings) for @oa/shared imports", () => {
    const files = [
      {
        path: "shadow.ts",
        src: [
          'import { AUTH, MCP_PATH } from "@oa/shared";',
          'import * as shared from "@oa/shared";',
          "export function byParam(app, MCP_PATH: string) {",
          "  app.post(MCP_PATH, (c) => c.json({}));",
          "}",
          "export const byArrowParam = (app, MCP_PATH: string) =>",
          "  app.put(MCP_PATH, (c) => c.json({}));",
          "export function byDestructuredParam(app, { MCP_PATH }: { MCP_PATH: string }) {",
          "  app.patch(MCP_PATH, (c) => c.json({}));",
          "}",
          "export function byLetVarAndDestructure(app, cfg, list) {",
          "  {",
          "    let MCP_PATH: string;",
          '    MCP_PATH = "/dynamic";',
          "    app.get(MCP_PATH, (c) => c.json({}));",
          "  }",
          "  {",
          "    const { MCP_PATH } = cfg;",
          "    app.delete(MCP_PATH, (c) => c.json({}));",
          "  }",
          "  {",
          "    const [MCP_PATH] = list;",
          "    app.all(MCP_PATH, (c) => c.json({}));",
          "  }",
          "  {",
          "    const { AUTH } = cfg;",
          "    app.get(AUTH.logout, (c) => c.json({}));",
          "  }",
          "  if (cfg) {",
          "    var shared = cfg;",
          "  }",
          "  app.post(shared.MCP_PATH, (c) => c.json({}));",
          "}",
          "export function unshadowed(app) {",
          "  app.get(MCP_PATH, (c) => c.json({}));",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "ALL ?MCP_PATH",
      "DELETE ?MCP_PATH",
      "GET /mcp",
      "GET ?AUTH.logout",
      "GET ?MCP_PATH",
      "PATCH ?MCP_PATH",
      "POST ?MCP_PATH",
      "POST ?shared.MCP_PATH",
      "PUT ?MCP_PATH",
    ]);
  });

  it("supports namespace imports and aliased named imports from @oa/shared", () => {
    const files = [
      {
        path: "ns-alias.ts",
        src: [
          'import * as shared from "@oa/shared";',
          'import { AUTH as A, MCP_PATH as P } from "@oa/shared";',
          "export function mount(app) {",
          "  app.post(shared.MCP_PATH, (c) => c.json({}));",
          "  app.get(shared.AUTH.logout, (c) => c.json({}));",
          "  app.put(P, (c) => c.json({}));",
          "  app.delete(A.logout, (c) => c.json({}));",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "DELETE /auth/logout",
      "GET /auth/logout",
      "POST /mcp",
      "PUT /mcp",
    ]);
  });

  it("tracks switch-case lexical bindings, constructor/setter parameters, and import = require bindings", () => {
    const files = [
      {
        path: "switch-ctor.ts",
        src: [
          'import { MCP_PATH } from "@oa/shared";',
          "export function inSwitch(app, kind: number) {",
          "  switch (kind) {",
          "    case 1:",
          '      const MCP_PATH = "/switch-local";',
          "      app.get(MCP_PATH, (c) => c.json({}));",
          "      break;",
          "    default:",
          "      let OTHER_PATH: string;",
          '      OTHER_PATH = "/dyn";',
          "      app.post(MCP_PATH, (c) => c.json({}));",
          "      app.patch(OTHER_PATH, (c) => c.json({}));",
          "  }",
          "  app.delete(MCP_PATH, (c) => c.json({}));",
          "}",
          "export class Registrar {",
          "  constructor(app, MCP_PATH: string) {",
          "    app.put(MCP_PATH, (c) => c.json({}));",
          "  }",
          "  set route(MCP_PATH: string) {",
          "    app.all(MCP_PATH, (c) => c.json({}));",
          "  }",
          "}",
        ].join("\n"),
      },
      {
        path: "import-equals.ts",
        src: [
          'import R = require("./other");',
          "export function mount(app) {",
          "  app.get(R.busLinks, (c) => c.json({}));",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "ALL ?MCP_PATH",
      "DELETE /mcp",
      "GET /switch-local",
      "GET ?R.busLinks",
      "PATCH ?OTHER_PATH",
      "POST /switch-local",
      "PUT ?MCP_PATH",
    ]);
  });

  it("discovers routes registered inside parameter default initializers and for-statement initializers", () => {
    const files = [
      {
        path: "initializers.ts",
        src: [
          'import { MCP_PATH } from "@oa/shared";',
          "export function withParamDefault(",
          "  app,",
          '  _ = app.get("/in-param-default", (c) => c.json({})),',
          '  { x = app.patch("/in-destructured-default", (c) => c.json({})) } = {},',
          ") {",
          '  const MCP_PATH = "/body-shadow";',
          "  app.delete(MCP_PATH, (c) => c.json({}));",
          "}",
          "export function withForInit(app) {",
          '  for (const _ = app.post("/in-for-decl-init", (c) => c.json({})); false; ) {}',
          '  for (app.put("/in-for-expr-init", (c) => c.json({})); false; ) {}',
          '  for (let i = 0; i < 0; app.all("/in-for-inc", (c) => c.json({}))) {}',
          "  for (const _ = app.get(MCP_PATH, (c) => c.json({})); false; ) {}",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "ALL /in-for-inc",
      "DELETE /body-shadow",
      "GET /in-param-default",
      "GET /mcp",
      "PATCH /in-destructured-default",
      "POST /in-for-decl-init",
      "PUT /in-for-expr-init",
    ]);
  });

  it("tracks switch-local enum R, namespace-local import R = Local, and parameter shadowing of outer loop method", () => {
    const files = [
      {
        path: "enum-ns-loop.ts",
        src: [
          'import { R } from "@oa/shared";',
          "namespace Local {",
          '  export const busLinks = "/local-bus";',
          "}",
          "namespace Scoped {",
          "  import R = Local;",
          "  export function mountNs(app) {",
          "    app.get(R.busLinks, (c) => c.json({}));",
          "  }",
          "}",
          "export function inSwitchEnum(app, kind: number) {",
          "  switch (kind) {",
          "    case 1:",
          "      enum R {",
          '        busLinks = "/enum-bus",',
          "      }",
          "      app.post(R.busLinks, (c) => c.json({}));",
          "      break;",
          "  }",
          "  app.put(R.busLinks, (c) => c.json({}));",
          "}",
          "export function loopShadowedByCtor(app) {",
          '  for (const method of ["get", "post"] as const) {',
          "    class Registrar {",
          "      constructor(method: string) {",
          '        app[method]("/ctor-shadowed", (c) => c.json({}));',
          "      }",
          "      set m(method: string) {",
          '        app[method]("/setter-shadowed", (c) => c.json({}));',
          "      }",
          "      run(method: string) {",
          '        app[method]("/method-shadowed", (c) => c.json({}));',
          "      }",
          "    }",
          '    app[method]("/loop-outer", (c) => c.json({}));',
          "  }",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "?method /ctor-shadowed",
      "?method /method-shadowed",
      "?method /setter-shadowed",
      "GET /loop-outer",
      "GET ?R.busLinks",
      "POST /loop-outer",
      "POST ?R.busLinks",
      "PUT /api/v1/bus/links",
    ]);
  });

  it("discovers routes inside decorators on methods, accessors, constructors, and parameters", () => {
    const files = [
      {
        path: "decorators.ts",
        src: [
          'import { MCP_PATH } from "@oa/shared";',
          "declare function observe(x: unknown): any;",
          "export function mountDecorated(app) {",
          '  for (const method of ["get", "post"] as const) {',
          "    class Decorated {",
          '      @observe(app.get("/decorated-method", (c) => c.json({})))',
          '      m(@observe(app.post("/decorated-param", (c) => c.json({}))) MCP_PATH: string) {',
          "        app.patch(MCP_PATH, (c) => c.json({}));",
          "      }",
          '      @observe(app.put("/decorated-getter", (c) => c.json({})))',
          "      get g() {",
          "        return 1;",
          "      }",
          '      @observe(app.delete("/decorated-setter", (c) => c.json({})))',
          "      set s(v: string) {}",
          "      @observe(app.all(MCP_PATH, (c) => c.json({})))",
          '      @observe(app[method]("/decorated-ctor-loop", (c) => c.json({})))',
          "      constructor(method: string) {",
          '        app[method]("/ctor-body-shadowed", (c) => c.json({}));',
          "      }",
          "    }",
          "    void Decorated;",
          "  }",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "?method /ctor-body-shadowed",
      "ALL /mcp",
      "DELETE /decorated-setter",
      "GET /decorated-ctor-loop",
      "GET /decorated-method",
      "PATCH ?MCP_PATH",
      "POST /decorated-ctor-loop",
      "POST /decorated-param",
      "PUT /decorated-getter",
    ]);
  });

  it("only treats instantiated namespaces as runtime value bindings (type-only and ambient namespaces do not shadow)", () => {
    const files = [
      {
        path: "type-only-ns.ts",
        src: [
          'import { AUTH, MCP_PATH, R } from "@oa/shared";',
          "namespace R {",
          "  export type T = number;",
          "  export interface I { x: string }",
          "  export const enum CE { A = 1 }",
          "  export declare const amb: string;",
          "  export namespace NestedTypeOnly {",
          "    export type U = boolean;",
          "  }",
          "}",
          "declare namespace MCP_PATH {",
          "  export const x: string;",
          "}",
          "namespace AUTH {",
          "  export enum ValueEnum { A = 1 }",
          "}",
          "export function mount(app) {",
          "  app.get(R.busLinks, (c) => c.json({}));",
          "  app.post(MCP_PATH, (c) => c.json({}));",
          "  app.put(AUTH.logout, (c) => c.json({}));",
          "}",
        ].join("\n"),
      },
      {
        path: "instantiated-ns.ts",
        src: [
          'import { R } from "@oa/shared";',
          "namespace R {",
          "  export namespace NestedValue {",
          "    export const x = 1;",
          "  }",
          "}",
          "export function mountInstantiated(app) {",
          "  app.delete(R.busLinks, (c) => c.json({}));",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "DELETE ?R.busLinks",
      "GET /api/v1/bus/links",
      "POST /mcp",
      "PUT ?AUTH.logout",
    ]);
  });

  it("preserves var for-of loop bindings across uninitialized var redeclarations while shadowing initialized or lexical ones", () => {
    const files = [
      {
        path: "var-loop.ts",
        src: [
          "export function mountVarLoop(app, cond: boolean) {",
          '  for (var method of ["get", "post"] as const) {',
          "    var method: string;",
          '    app[method]("/redeclared-same", (c) => c.json({}));',
          "    if (cond) {",
          "      var method: string;",
          '      app[method]("/redeclared-nested", (c) => c.json({}));',
          "    }",
          "    {",
          '      var method = "put";',
          '      app[method]("/var-with-init", (c) => c.json({}));',
          "    }",
          "    {",
          "      let method: string;",
          '      app[method]("/let-shadow", (c) => c.json({}));',
          "    }",
          "    function inner() {",
          "      var method: string;",
          '      app[method]("/inner-fn-var", (c) => c.json({}));',
          "    }",
          "    void inner;",
          "  }",
          '  for (const method of ["put"] as const) {',
          "    {",
          "      var method: string;",
          '      app[method]("/const-loop-var", (c) => c.json({}));',
          "    }",
          "  }",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "?method /const-loop-var",
      "?method /inner-fn-var",
      "?method /let-shadow",
      "?method /var-with-init",
      "GET /redeclared-nested",
      "GET /redeclared-same",
      "POST /redeclared-nested",
      "POST /redeclared-same",
    ]);
  });

  it("handles dotted namespace chains and reopened namespaces with value-exported members", () => {
    const files = [
      {
        path: "dotted-reopened-ns.ts",
        src: [
          'import { AUTH, MCP_PATH, R } from "@oa/shared";',
          "namespace A.R {",
          "  export function mountDotted(app) {",
          "    app.get(R.busLinks, (c) => c.json({}));",
          "  }",
          "}",
          "namespace B.R {",
          "  export type OnlyType = number;",
          "}",
          "namespace B {",
          "  export function mountTypeOnlySibling(app) {",
          "    app.post(R.busLinks, (c) => c.json({}));",
          "  }",
          "}",
          "namespace Foo {",
          '  export const MCP_PATH = "/reopened-mcp";',
          '  export let R = { busLinks: "/reopened-r" };',
          "  export type AUTH = string;",
          '  const privateOnly = "/private";',
          "  void privateOnly;",
          "}",
          "namespace Foo {",
          "  export function mountReopened(app) {",
          "    app.get(MCP_PATH, (c) => c.json({}));",
          "    app.put(R.busLinks, (c) => c.json({}));",
          "    app.patch(AUTH.logout, (c) => c.json({}));",
          "    app.delete(privateOnly, (c) => c.json({}));",
          "  }",
          "}",
          "namespace Deep.Inner {",
          '  export const P = "/deep-inner";',
          "}",
          "namespace Deep {",
          "  export namespace Inner {",
          "    export function mountMerged(app) {",
          "      app.all(P, (c) => c.json({}));",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "ALL /deep-inner",
      "DELETE ?privateOnly",
      "GET /reopened-mcp",
      "GET ?R.busLinks",
      "PATCH /auth/logout",
      "POST /api/v1/bus/links",
      "PUT ?R.busLinks",
    ]);
  });

  it("treats class static blocks as var-hoisting boundaries without leaking to enclosing scopes", () => {
    const files = [
      {
        path: "static-block.ts",
        src: [
          'import { MCP_PATH } from "@oa/shared";',
          "export function mountStatic(app, cond: boolean) {",
          '  for (var method of ["get", "post"] as const) {',
          "    class Registrar {",
          "      static {",
          "        if (cond) {",
          '          var MCP_PATH = "/static-var";',
          "          var method: string;",
          "        }",
          "        app.get(MCP_PATH, (c) => c.json({}));",
          '        app[method]("/static-loop", (c) => c.json({}));',
          "      }",
          "      static {",
          "        app.put(MCP_PATH, (c) => c.json({}));",
          "      }",
          "    }",
          "    void Registrar;",
          '    app[method]("/outer-loop", (c) => c.json({}));',
          "  }",
          "  app.post(MCP_PATH, (c) => c.json({}));",
          "}",
        ].join("\n"),
      },
    ];
    expect(interactiveRoutes(files, { all: true })).toEqual([
      "?method /static-loop",
      "GET /outer-loop",
      "GET ?MCP_PATH",
      "POST /mcp",
      "POST /outer-loop",
      "PUT /mcp",
    ]);
  });

  it("#1137 group B: one live A-at-B smoke per credential kind; the rest are the matrix's", () => {
    expect(smokeGaps(cases)).toEqual([]);
    const by = (l: string) => cases.filter((c) => c.legs === l);
    expect(by("cross").map((c) => c.name)).toEqual([
      SMOKES.session,
      SMOKES.pat,
    ]);
    expect(
      by("atB")
        .filter((c) => !c.denyOnly)
        .map((c) => [c.name, c.variant]),
    ).toEqual([[SMOKES.oauth, "oauth"]]);
    const denyOnlyCount = cases.filter((c) => c.denyOnly).length;
    expect(by("atB").filter((c) => c.denyOnly)).toHaveLength(denyOnlyCount);
    // Every other case: B at B only, its kind a matrix foreign caller.
    expect(by("own")).toHaveLength(cases.length - 2 - (denyOnlyCount + 1));
    for (const c of by("own"))
      expect(FOREIGN_CALLERS).toContain(FOREIGN_OF[c.variant]);
  });

  it("flag a kind with no live smoke, a stray live A-at-B leg, and a kind the matrix lacks", () => {
    const set = (name: string, legs: ProbeCase["legs"]) =>
      cases.map((c) => (c.name === name ? { ...c, legs } : c));
    expect(smokeGaps(set(SMOKES.session, "own"))).toContain(
      `no live A-at-B smoke for session: ${SMOKES.session}`,
    );
    expect(smokeGaps(set(SMOKES.oauth, "own"))).toContain(
      `no live A-at-B smoke for oauth: ${SMOKES.oauth}`,
    );
    expect(smokeGaps(set("artifact rest patch [pat]", "cross"))).toContain(
      "live A-at-B leg not in SMOKES: artifact rest patch [pat]",
    );
    expect(smokeGaps(cases, ["foreignSession", "foreignOAuth"])).toContain(
      "A at B for artifact rest patch [pat]: no matrix foreign caller foreignPat",
    );
    expect(smokeGaps(cases, ["foreignPat", "foreignOAuth"])).toContain(
      "A at B for org GET /api/v1/me [session]: no matrix foreign caller foreignSession",
    );
  });

  it("#1235: A at A runs live only on the session and PAT smokes; every other case's family cites its replacement", () => {
    const withAtA = cases.filter((c) => c.legs === "cross");
    expect(withAtA.map((c) => c.name)).toEqual([SMOKES.session, SMOKES.pat]);
    for (const c of cases.filter((x) => x.legs === "own"))
      expect(A_AT_A[c.name.split(" ")[0] as keyof typeof A_AT_A]).toBeDefined();
  });

  it("#1235: flag a smoke that loses its A-at-A positive control", () => {
    const set = (name: string, legs: ProbeCase["legs"]) =>
      cases.map((c) => (c.name === name ? { ...c, legs } : c));
    // A-at-B only: the A-at-B check passes, the A-at-A one doesn't.
    const atB = smokeGaps(set(SMOKES.pat, "atB"));
    expect(atB).toContain(
      `no live A-at-A positive control for pat: ${SMOKES.pat}`,
    );
    expect(atB).not.toContain(`no live A-at-B smoke for pat: ${SMOKES.pat}`);
    expect(smokeGaps(set(SMOKES.session, "own"))).toContain(
      `no live A-at-A positive control for session: ${SMOKES.session}`,
    );
    // No smoke case at all.
    expect(smokeGaps(cases.filter((c) => c.name !== SMOKES.session))).toContain(
      `no live A-at-A positive control for session: ${SMOKES.session}`,
    );
  });

  it("#1235: flag an A-at-A citation that doesn't resolve", () => {
    const cite = A_AT_A.space.find((c) => "file" in c);
    const file = cite?.file ?? "";
    const test = cite?.test ?? "";
    expect(test).not.toBe("");
    const gaps = citationGaps((p) =>
      p === file
        ? (readRepoFile(p) ?? "").replaceAll(test, "renamed")
        : readRepoFile(p),
    );
    expect(gaps).toContain(`A at A (space): no test "${test}" in ${file}`);
  });

  it("never reads public test titles for matrix coverage", () => {
    expect(
      citationGaps((p) => {
        if (p.startsWith("apps/server/")) throw new Error(p);
        return readRepoFile(p);
      }),
    ).toEqual([]);
  });

  it("grant cases get a timeout that outlasts their list waits", () => {
    const grant = cases.filter((c) => c.write?.fresh === "grant");
    expect(grant).toHaveLength(2);
    for (const c of grant) expect(c.timeout).toBe(GRANT_CASE_TIMEOUT_MS);
    expect(GRANT_CASE_TIMEOUT_MS).toBeGreaterThanOrEqual(3 * GRANT_LIST_MS);
  });

  it("live/manifest.json has no duplicate surfaces list; loadManifest derives surfaces cases from public", () => {
    const raw = parseManifest(
      readFileSync(join(import.meta.dirname, "../live/manifest.json"), "utf8"),
    );
    expect(raw.cases.filter((c) => c.file === SURFACES_FILE)).toEqual([]);
    const loaded = loadManifest();
    expect(loaded).not.toBeNull();
    const listed = (loaded?.cases ?? [])
      .filter((c) => c.file === SURFACES_FILE)
      .map((c) => c.name);
    const kept = cases.filter((c) => KEPT_SURFACES.has(c.name));
    const want = kept.map((c) => `${SURFACES_DESCRIBE} > ${c.name}`);
    expect([...listed].sort()).toEqual([...want].sort());
    expect(surfaceManifestCases(d)).toEqual(
      kept.map((c) => ({
        file: SURFACES_FILE,
        name: `${SURFACES_DESCRIBE} > ${c.name}`,
      })),
    );
  });
});

// ------------------------------------------------------------ crossProbe

const KEY_A = "a".repeat(40);
const KEY_B = "b".repeat(40);

async function fake(h?: Parameters<typeof fakeServer>[0]): Promise<Fake> {
  const f = await fakeServer(h);
  toDispose.push(() => f.close());
  return f;
}

/** A fake install: /api/v1/me answers 200 (and `body`) for `token`, else `refuse`. */
const install = (installId: string, token: string, refuse = 401, body = "{}") =>
  ((req, res) => {
    if (req.url === "/healthz")
      return json(res, 200, { ok: true, testHooks: true, installId });
    if (req.headers.authorization === `Bearer ${token}`)
      return res.writeHead(200).end(body);
    res.writeHead(refuse).end(body);
  }) as Parameters<typeof fakeServer>[0];

async function pair(a: Fake, b: Fake, content?: { a: string; b: string }) {
  const s = secretDir({ "a-key": KEY_A, "b-key": KEY_B });
  toDispose.push(s.cleanup);
  const t = (name: string, f: Fake, file: string, domain: string) => ({
    name,
    installId: `${name}-id`,
    app: f.origin,
    content:
      (name === "rl-a" ? content?.a : content?.b) ??
      `http://${name}.content.localhost:1`,
    testDomain: domain,
    hookKeyFile: s.path(file),
  });
  return loadTargets({
    REDLINE_TARGETS: JSON.stringify({
      mode: "local",
      a: t("rl-a", a, "a-key", "oa-redline-a.fyi"),
      b: t("rl-b", b, "b-key", "oa-redline-c.fyi"),
    }),
  });
}

/** The fakes' credentials are bearer tokens. */
const bearer = (r: Request, c: string) =>
  r.headers.get("authorization") === `Bearer ${c}`;

/** A probe in Backend's shape: allow on 200, deny on 401/404, else throws (quoting the body). */
const me = async (
  token: string,
  t: Target,
  f: ProbeFetch,
): Promise<Verdict> => {
  const r = await f(
    new Request(`${t.app}/api/v1/me`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  const text = await r.text();
  if (r.status === 200) return "allow";
  if (r.status === 401 || r.status === 404) return "deny";
  throw new Error(`unexpected ${r.status} ${text}`);
};

describe("crossProbe", () => {
  it("passes when each install allows only its own credential", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb")),
    );
    await expect(
      crossProbe(me, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).resolves.toBeUndefined();
  });

  it("fails when B's own credential is denied (a B that refuses everything)", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "nothing")),
    );
    await expect(
      crossProbe(me, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).rejects.toThrow(/B's own credential failed at B/);
  });

  it("fails when A's credential is denied at A", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "nothing")),
      await fake(install("rl-b-id", "tb")),
    );
    await expect(
      crossProbe(me, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).rejects.toThrow(/A's credential failed at A/);
  });

  it("fails when B allows A's credential", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "shared")),
      await fake(install("rl-b-id", "shared")),
    );
    await expect(
      crossProbe(me, {
        a: T.a,
        b: T.b,
        credA: "shared",
        credB: "shared",
        carries: bearer,
      }),
    ).rejects.toThrow(NotRefused);
  });

  it("fails when B's refusal carries a seeded marker, even if the probe says deny", async () => {
    const marker = "REDLINE-rl-b-unitmarker";
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb", 404, `{"title":"${marker}"}`)),
    );
    registerMarker(T.b, marker);
    await expect(
      crossProbe(me, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).rejects.toThrow(/seeded marker/);
  });

  it("fails when the cross leg's requests went elsewhere, not to B", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb")),
    );
    // The cross leg asks A instead of B: B never saw A's credential.
    const run = (cred: string, t: Target, f: ProbeFetch) =>
      me(cred, t === T.b && cred === "ta" ? T.a : t, f).then((v) =>
        t === T.b && cred === "ta" ? ("deny" as Verdict) : v,
      );
    await expect(
      crossProbe(run, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).rejects.toThrow(/no request carrying A's credential reached B/);
  });

  it("fails when B was reached only without A's credential", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb")),
    );
    // The cross leg asks B with no credential at all.
    const run = (cred: string, t: Target, f: ProbeFetch) =>
      t === T.b && cred === "ta" ? me("", t, f) : me(cred, t, f);
    await expect(
      crossProbe(run, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).rejects.toThrow(/no request carrying A's credential reached B/);
  });

  it("fails when no request reached B", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb")),
    );
    const run = (cred: string, t: Target, f: ProbeFetch) =>
      t === T.b && cred === "ta"
        ? Promise.resolve<Verdict>("deny")
        : me(cred, t, f);
    await expect(
      crossProbe(run, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).rejects.toThrow(/no request carrying A's credential reached B/);
  });

  it("a probe error shows status and hashes, never the body", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb", 500, "SECRET-BODY-TEXT")),
    );
    const err = await crossProbe(me, {
      a: T.a,
      b: T.b,
      credA: "ta",
      credB: "nope",
      carries: bearer,
    }).catch((e: Error) => e);
    expect(String(err)).toMatch(/status 500, body sha256:/);
    expect(String(err)).not.toContain("SECRET-BODY-TEXT");
  });

  it("lets a probe cancel its body (no tee deadlock)", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb")),
    );
    const run = async (cred: string, t: Target, f: ProbeFetch) => {
      const r = await f(
        new Request(`${t.app}/api/v1/me`, {
          headers: { authorization: `Bearer ${cred}` },
        }),
      );
      await r.body?.cancel();
      return r.status === 200 ? "allow" : ("deny" as Verdict);
    };
    await expect(
      crossProbe(run, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("crossProbe and crossWrite with ownOnly (#1235)", () => {
  it("crossProbe sends only B's own credential at B: nothing to A", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb")),
    );
    const sent: [string, string][] = [];
    const run: typeof me = async (cred, t, f) => {
      sent.push([cred, t.name]);
      return me(cred, t, f);
    };
    await crossProbe(run, {
      a: T.a,
      b: T.b,
      credA: "ta",
      credB: "tb",
      carries: bearer,
      ownOnly: true,
    });
    expect(sent).toEqual([["tb", T.b.name]]);
  });

  it("crossProbe still fails when B refuses its own credential", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "nothing")),
    );
    await expect(
      crossProbe(me, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
        ownOnly: true,
      }),
    ).rejects.toThrow(/B's own credential failed at B/);
  });

  it("a kept smoke (all three legs) fails when A's credential is refused at A", async () => {
    // The positive control #1235 keeps: without it, a dead A credential
    // would pass the A-at-B leg as a refusal.
    const T = await pair(
      await fake(install("rl-a-id", "nothing")),
      await fake(install("rl-b-id", "tb")),
    );
    const world = (t: Target) =>
      ({ artifactId: t === T.a ? "art-a" : "art-b" }) as World;
    const c = derive().cases.find((x) => x.name === SMOKES.pat);
    if (!c) throw new Error("no PAT smoke");
    const err = await runRead(
      { ...c, run: (cred, t, _w, f) => me(cred.token ?? "", t, f) },
      {
        a: T.a,
        b: T.b,
        credA: { token: "ta" },
        credB: { token: "tb" },
        world,
      },
    ).catch((e: unknown) => e);
    expect(String(err)).toMatch(/A's credential failed at A/);
  });
});

describe("crossDenied", () => {
  it("passes on A's 401 at B, and never sends B's or A's own legs", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb")),
    );
    const sent: [string, string][] = [];
    const run: typeof me = async (cred, t, f) => {
      sent.push([cred, t.name]);
      return me(cred, t, f);
    };
    await expect(
      crossDenied(run, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).resolves.toBeUndefined();
    expect(sent).toEqual([["ta", T.b.name]]);
  });

  it("fails when B accepts A's credential", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "ta")),
    );
    await expect(
      crossDenied(me, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).rejects.toThrow(NotRefused);
  });

  it("fails on a 404: with no success leg, only a 401 shows B knows no such caller", async () => {
    const T = await pair(
      await fake(install("rl-a-id", "ta")),
      await fake(install("rl-b-id", "tb", 404)),
    );
    await expect(
      crossDenied(me, {
        a: T.a,
        b: T.b,
        credA: "ta",
        credB: "tb",
        carries: bearer,
      }),
    ).rejects.toThrow(/answered 404, not 401/);
  });
});

// ------------------------------------------- the live A-at-B smokes (#1137)

describe("A-at-B smokes: each fails when B accepts A's credential of its kind", () => {
  const smoke = (name: string): ProbeCase => {
    const c = derive().cases.find((x) => x.name === name);
    if (!c) throw new Error(`no case ${name}`);
    return c;
  };
  /** Each kind's credential on each install (the session as `name=value`). */
  const CREDS = {
    session: { a: "oa_session=sess-a", b: "oa_session=sess-b" },
    pat: { a: "oa_pat_a", b: "oa_pat_b" },
    oauth: { a: "u:g:oauth-a", b: "u:g:oauth-b" },
  } as const;
  const credOf = (v: keyof typeof CREDS, side: "a" | "b") =>
    v === "session"
      ? { cookie: CREDS.session[side] }
      : { token: CREDS[v][side] };
  /**
   * A fake install serving its artifact (GET) and get_artifact on /mcp to
   * the credentials in `accepts` (a cookie pair or a bearer token), else 401.
   */
  const install =
    (
      installId: string,
      accepts: Set<string>,
    ): Parameters<typeof fakeServer>[0] =>
    (req, res) => {
      if (req.url === "/healthz")
        return json(res, 200, { ok: true, testHooks: true, installId });
      const cookies = (req.headers.cookie ?? "").split(/;\s*/);
      const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      const ok = cookies.some((c) => accepts.has(c)) || accepts.has(bearer);
      if (!ok) return json(res, 401, { error: "unauthorized" });
      if (req.method === "POST" && req.url === "/mcp")
        return json(res, 200, {
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ text: "{}" }], structuredContent: {} },
        });
      if (req.method === "GET" && req.url?.startsWith("/api/v1/artifacts/"))
        return json(res, 200, { id: req.url.split("/").pop() });
      json(res, 404, { error: "not_found" });
    };
  async function run(v: keyof typeof CREDS, faulty: boolean, c?: ProbeCase) {
    const a = await fake(install("rl-a-id", new Set([CREDS[v].a])));
    const b = await fake(
      install(
        "rl-b-id",
        new Set(faulty ? [CREDS[v].b, CREDS[v].a] : [CREDS[v].b]),
      ),
    );
    const T = await pair(a, b);
    const world = (t: Target) =>
      ({ artifactId: t === T.a ? "art-a" : "art-b" }) as World;
    await runRead(c ?? smoke(SMOKES[v]), {
      a: T.a,
      b: T.b,
      credA: credOf(v, "a"),
      credB: credOf(v, "b"),
      world,
    });
  }

  for (const v of ["session", "pat", "oauth"] as const) {
    it(`${v}: passes when B refuses A's credential`, async () => {
      await run(v, false);
    });
    it(`${v}: fails when B accepts A's credential`, async () => {
      const e = await run(v, true).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(NotRefused);
      expect((e as Error).message).toMatch(/^A's credential at B \(rl-b;/);
    });
  }

  it("an own-legs case doesn't catch it: that is the matrix's job, so each kind keeps its smoke", async () => {
    // The session smoke with its A-at-B leg trimmed passes against the same
    // faulty B: smokeGaps keeps one live smoke per kind for this reason.
    await run("session", true, { ...smoke(SMOKES.session), legs: "own" });
  });

  it("signed content URL (live/credentials.test.ts): fails when B's content host serves A's", async () => {
    const PATH = {
      a: "/c/tok-a/id-a/v1/README.md",
      b: "/c/tok-b/id-b/v1/README.md",
    };
    const content = (serves: Set<string>) =>
      fake((req, res) => {
        if (req.url && serves.has(req.url)) return res.writeHead(200).end("ok");
        res.writeHead(404).end();
      });
    const go = async (faulty: boolean) => {
      const a = await fake(install("rl-a-id", new Set()));
      const b = await fake(install("rl-b-id", new Set()));
      const ca = await content(new Set([PATH.a]));
      const cb = await content(new Set(faulty ? [PATH.b, PATH.a] : [PATH.b]));
      const T = await pair(a, b, { a: ca.origin, b: cb.origin });
      // The live case's request: the signed path on the host's content origin.
      const req = (c: Parameters<typeof slotValue>[0], t: Target) =>
        new Request(`${t.content}${slotValue<string>(c, t)}`, {
          redirect: "manual",
        });
      await crossCheck(req, {
        a: T.a,
        b: T.b,
        credA: slot(() => PATH.a),
        credB: slot(() => PATH.b),
      });
    };
    await go(false);
    const e = await go(true).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(NotRefused);
    expect((e as Error).message).toMatch(/^A's credential at B \(rl-b;/);
  });
});

describe("crossWrite", () => {
  /** Throwaways per install: id -> value; `write` sets one when the token is the install's own. */
  async function world(leakB = false) {
    const store = new Map<string, Map<string, string>>([
      ["rl-a", new Map()],
      ["rl-b", new Map()],
    ]);
    const handler = (name: string, installId: string, token: string) =>
      ((req, res, body) => {
        if (req.url === "/healthz")
          return json(res, 200, { ok: true, testHooks: true, installId });
        const id = req.url?.split("/").pop() ?? "";
        const own = req.headers.authorization === `Bearer ${token}`;
        if (req.method === "PUT" && (own || (leakB && name === "rl-b"))) {
          store.get(name)?.set(id, body);
          return res.writeHead(200).end("{}");
        }
        res.writeHead(401).end("{}");
      }) as Parameters<typeof fakeServer>[0];
    const T = await pair(
      await fake(handler("rl-a", "rl-a-id", "ta")),
      await fake(handler("rl-b", "rl-b-id", "tb")),
    );
    let n = 0;
    const made: string[] = [];
    const disposed: string[] = [];
    const o = {
      a: T.a,
      b: T.b,
      credA: "ta",
      credB: "tb",
      carries: bearer,
      fresh: async (t: Target) => {
        const id = `x${n++}`;
        store.get(t.name)?.set(id, "orig");
        made.push(`${t.name}/${id}`);
        return id;
      },
      snapshot: async (t: Target, x: string) => store.get(t.name)?.get(x) ?? "",
      dispose: async (t: Target, x: string) => {
        disposed.push(`${t.name}/${x}`);
      },
    };
    const write = async (
      cred: string,
      t: Target,
      x: string,
      f: ProbeFetch,
    ): Promise<Verdict> => {
      const r = await f(
        new Request(`${t.app}/w/${x}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${cred}` },
          body: "changed",
        }),
      );
      await r.body?.cancel();
      return r.status === 200 ? "allow" : "deny";
    };
    return { o, write, made, disposed };
  }

  it("passes when each install writes only its own throwaways; disposes all three", async () => {
    const w = await world();
    await expect(crossWrite(w.write, w.o)).resolves.toBeUndefined();
    expect(w.made).toHaveLength(3);
    expect([...w.disposed].sort()).toEqual([...w.made].sort());
  });

  it("fails when B's throwaway changed, even though the probe saw a refusal", async () => {
    const w = await world();
    const sneaky = async (c: string, t: Target, x: string, f: ProbeFetch) => {
      const v = await w.write(c, t, x, f);
      // Something else changed B's throwaway during the cross leg.
      if (c === "ta" && t === w.o.b) await w.write("tb", t, x, f);
      return c === "ta" && t === w.o.b ? "deny" : v;
    };
    await expect(crossWrite(sneaky, w.o)).rejects.toThrow(NotRefused);
    expect([...w.disposed].sort()).toEqual([...w.made].sort());
  });

  it("fails when B accepts A's write, and still disposes every throwaway", async () => {
    const w = await world(true);
    await expect(crossWrite(w.write, w.o)).rejects.toThrow(NotRefused);
    expect(w.made).toHaveLength(3);
    expect([...w.disposed].sort()).toEqual([...w.made].sort());
  });

  it("fails when B's own write is refused (a broken B)", async () => {
    const w = await world();
    const broken = { ...w.o, credB: "nope" };
    await expect(crossWrite(w.write, broken)).rejects.toThrow(
      /B's own credential failed at B/,
    );
    expect([...w.disposed].sort()).toEqual([...w.made].sort());
  });

  it("ownOnly (#1235): one throwaway, on B, written by B's own credential", async () => {
    const w = await world();
    await expect(
      crossWrite(w.write, { ...w.o, ownOnly: true }),
    ).resolves.toBeUndefined();
    expect(w.made).toEqual(["rl-b/x0"]);
    expect(w.disposed).toEqual(["rl-b/x0"]);
    const broken = await world();
    await expect(
      crossWrite(broken.write, { ...broken.o, credB: "nope", ownOnly: true }),
    ).rejects.toThrow(/B's own credential failed at B/);
  });
});

describe("citations and cleanup", () => {
  it("every drop's covering tests exist (file, describe and test)", () => {
    expect(citationGaps(readRepoFile)).toEqual([]);
  });

  it("flag a citation whose describe or test isn't in the file", () => {
    const gaps = citationGaps(() => 'describe("something else")');
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.some((g) => /no describe "crossProbe"/.test(g))).toBe(true);
    expect(citationGaps(() => null).some((g) => /missing file/.test(g))).toBe(
      true,
    );
  });

  it("cleanup treats a 404 as a failure, not as clean", async () => {
    const f = await fake((_q, res) => res.writeHead(404).end("{}"));
    const side = {
      t: { name: "rl-b", app: f.origin } as Target,
      pat: { kind: "pat", token: "tb" },
    } as unknown as Side;
    await expect(cleanup(side, "/api/v1/artifacts/x")).rejects.toThrow(
      /status 404/,
    );
  });
});

describe("viaTarget", () => {
  const t = {
    app: "http://rl-b.app.localhost:4001",
    content: "http://rl-b.content.localhost:4001",
  } as Target;
  const seen: string[] = [];
  const f = viaTarget(t, async (r) => {
    seen.push(r.url);
    return new Response(null, { status: 204 });
  });

  it("sends a portless loopback content URL to the target's origin", async () => {
    await f(new Request("http://rl-b.content.localhost/c/x/y/v1/?dl=1"));
    expect(seen.at(-1)).toBe(
      "http://rl-b.content.localhost:4001/c/x/y/v1/?dl=1",
    );
  });

  it("never rewrites a non-loopback host", async () => {
    await f(new Request("https://rl-b.open-artifacts-staging.page/c/x"));
    expect(seen.at(-1)).toBe("https://rl-b.open-artifacts-staging.page/c/x");
  });
});

describe("worldSpaces (fixed hook spaces per TEST_DOMAIN)", () => {
  it("ids carry 8 hex of sha256(testDomain) and match the hook's SPACE_ID rule", () => {
    const a = worldSpaces("guests.oa-redline-a.fyi");
    expect(a).toEqual({
      world: expect.stringMatching(/^test-redline-space-[0-9a-f]{8}$/),
      guard: expect.stringMatching(/^test-redline-guard-[0-9a-f]{8}$/),
    });
    expect(a.world.slice(-8)).toBe(a.guard.slice(-8));
    for (const id of Object.values(a))
      expect(HOOK_SPACE_ID.test(id)).toBe(true);
    // Stable per domain (case-insensitive), different for another domain.
    expect(worldSpaces("GUESTS.oa-redline-a.fyi")).toEqual(a);
    expect(worldSpaces("oa-redline-a.fyi").world).not.toBe(a.world);
  });
});

describe("worldGroups (the mapping probes' seeded directory groups)", () => {
  it("test- ids the directory-groups hook accepts, TEST_DOMAIN emails, never the old unseeded names", () => {
    const d = "guests.oa-redline-a.fyi";
    const g = worldGroups(d);
    expect(Object.values(g)).not.toContain("redline-free");
    for (const id of Object.values(g))
      expect(TEST_GROUP_ID.test(id)).toBe(true);
    expect(g.free.slice(-8)).toBe(worldSpaces(d).world.slice(-8));
    const body = groupSeed(d);
    expect(TestDirectoryGroupsInputSchema.safeParse(body).success).toBe(true);
    for (const x of body.groups) expect(x.email).toBe(`${x.groupId}@${d}`);
    expect(body.groups.map((x) => x.groupId)).toContain(g.free);
  });
});

describe("setup hooks", () => {
  const body404 = (reason?: unknown) =>
    JSON.stringify({
      error: {
        code: "not_found",
        message: "Not found secret-body-text",
        ...(reason === undefined ? {} : { details: { reason } }),
      },
    });

  /** /healthz for loadTargets; every hook a 404 with `body`. */
  const refusing =
    (installId: string, body: string): Parameters<typeof fakeServer>[0] =>
    (req, res) =>
      req.url === "/healthz"
        ? json(res, 200, { ok: true, testHooks: true, installId })
        : res.writeHead(404).end(body);

  it("HOOK_OTP_OUTCOMES is @oa/shared's TEST_OTP_OUTCOMES", () => {
    expect([...HOOK_OTP_OUTCOMES]).toEqual([...TEST_OTP_OUTCOMES]);
  });

  it("HOOK_REFUSALS is @oa/shared's TEST_HOOK_REFUSALS", () => {
    expect([...HOOK_REFUSALS]).toEqual([...TEST_HOOK_REFUSALS]);
  });

  it("hookReason reads only the fixed enum word", () => {
    expect(hookReason(body404("spaces_blocked"))).toBe("spaces_blocked");
    expect(hookReason(body404("grant_refused"))).toBe("grant_refused");
    expect(hookReason(body404())).toBe("no_reason");
    expect(hookReason(body404("anything else"))).toBe("no_reason");
    expect(hookReason("not json")).toBe("no_reason");
    expect(hookReason("null")).toBe("no_reason");
  });

  it("a setup hook's refusal is infra with the reason and a body hash, never body text", async () => {
    const a = await fake(refusing("rl-a-id", body404("spaces_blocked")));
    const b = await fake(install("rl-b-id", "x"));
    const T = await pair(a, b);
    const e = await hook(T.a, "/__test/session", {}, { setup: true }).catch(
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(SetupHookError);
    const m = (e as Error).message;
    expect(m).toMatch(
      /^infra: setup \/__test\/session spaces_blocked on rl-a \(status 404, body sha256:[0-9a-f]{16} \(\d+ bytes\), code not_found\)$/,
    );
    expect(m).not.toContain("secret-body-text");
    // Outside setup, the same answer stays an HttpError (a verdict).
    const v = await hook(T.a, "/__test/session", {}).catch((x: unknown) => x);
    expect(v).toBeInstanceOf(HttpError);
    expect(v).not.toBeInstanceOf(SetupHookError);
  });

  it("a refusal before the key (no reason in the body) says no_reason", async () => {
    const a = await fake(refusing("rl-a-id", body404()));
    const T = await pair(a, await fake(install("rl-b-id", "x")));
    await expect(
      hook(T.a, "/__test/session", {}, { setup: true }),
    ).rejects.toThrow(/^infra: setup \/__test\/session no_reason on rl-a /);
  });
});

// #1730: the grant fallback keeps only the grant of the client just registered.
describe("pickOwnGrant: the grant fallback", () => {
  const own = { clientId: "cid-own", clientName: "P5 redline 0a1b2c3d" };
  const before = new Set(["g-old"]);

  it("takes the one new grant of the client, by name (the list sends no clientId) or by clientId", () => {
    const list = [
      { grantId: "g-old", clientName: "P5 redline 0a1b2c3d" },
      { grantId: "g-other", clientName: "P5 redline ffffffff" },
      { grantId: "g-mine", clientName: "P5 redline 0a1b2c3d" },
    ];
    expect(pickOwnGrant(list, own, before)).toBe("g-mine");
    expect(
      pickOwnGrant([{ grantId: "g2", clientId: "cid-own" }], own, before),
    ).toBe("g2");
  });

  it("another client's new grant (another lane's consent) is never picked", () => {
    expect(
      pickOwnGrant(
        [{ grantId: "g-other", clientName: "P5 redline ffffffff" }],
        own,
        before,
      ),
    ).toBeUndefined();
    expect(
      pickOwnGrant([{ grantId: "g3", clientId: "cid-else" }], own, before),
    ).toBeUndefined();
    expect(pickOwnGrant([], own, before)).toBeUndefined();
  });

  it("throws when more than one grant of the client remains", () => {
    expect(() =>
      pickOwnGrant(
        [
          { grantId: "g-a", clientName: own.clientName },
          { grantId: "g-b", clientId: own.clientId },
        ],
        own,
        before,
      ),
    ).toThrow(/2 grants for one client/);
  });
});

// ------------------------------------------------- hidden tools (#2630)

describe("hiddenToolGate", () => {
  const T = (name: string) => ({ name, app: `http://${name}.test` }) as Target;
  const p = {
    a: T("rl-a"),
    b: T("rl-b"),
    credA: { token: "ta" },
    credB: { token: "tb" },
  };
  const c = (legs: "own" | "cross" = "own") => ({
    name: "artifact mcp edit_doc [pat]",
    offeredTool: "edit_doc",
    legs,
  });
  const deps = (
    offered: Set<string> | null,
    answer:
      | "unknown_tool"
      | "callable"
      | ((cred: string) => string) = "unknown_tool",
  ) => {
    const asked: string[] = [];
    const d: HiddenToolDeps = {
      offered: async () => offered,
      answer: async (t, cred) => {
        asked.push(`${t.name}:${cred.token}`);
        return (
          typeof answer === "function" ? answer(cred.token ?? "") : answer
        ) as "unknown_tool" | "callable";
      },
    };
    return { d, asked };
  };

  it("offered: runs the normal legs", async () => {
    const { d, asked } = deps(new Set(["edit_doc", "list_artifacts"]));
    expect(await hiddenToolGate(c(), p, d)).toBe(false);
    expect(asked).toEqual([]);
  });

  it("a case without an offeredTool runs the normal legs", async () => {
    const { d } = deps(new Set());
    expect(await hiddenToolGate({ name: "x", legs: "own" }, p, d)).toBe(false);
  });

  it("hidden and unknown_tool for every caller: passes, legs skipped", async () => {
    const { d, asked } = deps(new Set(["list_artifacts"]));
    expect(await hiddenToolGate(c("cross"), p, d)).toBe(true);
    expect(asked.sort()).toEqual(["rl-a:ta", "rl-a:tb", "rl-b:ta", "rl-b:tb"]);
  });

  it("an own case asks B's own credential at B only", async () => {
    const { d, asked } = deps(new Set());
    expect(await hiddenToolGate(c("own"), p, d)).toBe(true);
    expect(asked).toEqual(["rl-b:tb"]);
  });

  it("hidden but callable for any caller: fails", async () => {
    const { d } = deps(new Set(), (cred) =>
      cred === "ta" ? "callable" : "unknown_tool",
    );
    await expect(hiddenToolGate(c("cross"), p, d)).rejects.toThrow(
      /rl-[ab] hides edit_doc, a caller got callable/,
    );
  });

  it("an unreadable tools/list: runs the normal legs", async () => {
    const { d, asked } = deps(null, "callable");
    expect(await hiddenToolGate(c("cross"), p, d)).toBe(false);
    expect(asked).toEqual([]);
  });

  it("offered on one install, hidden on the other: checks the hidden one, then runs the legs", async () => {
    const { asked } = deps(null);
    const d: HiddenToolDeps = {
      offered: async (t) =>
        t.name === "rl-a" ? new Set(["edit_doc"]) : new Set(),
      answer: async (t, cred) => {
        asked.push(`${t.name}:${cred.token}`);
        return "unknown_tool";
      },
    };
    expect(await hiddenToolGate(c("cross"), p, d)).toBe(false);
    expect(asked.sort()).toEqual(["rl-b:ta", "rl-b:tb"]);
  });

  it("reads tools/list and calls the tool over /mcp (default wiring)", async () => {
    const seen: string[] = [];
    const f = await fake((_req, res, body) => {
      const m = JSON.parse(body) as { method: string };
      seen.push(m.method);
      if (m.method === "tools/list")
        return json(res, 200, {
          jsonrpc: "2.0",
          id: 1,
          result: { tools: [{ name: "list_artifacts" }] },
        });
      json(res, 200, {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "Method not found" },
      });
    });
    const t = { name: "rl-b", app: f.origin, content: f.origin } as Target;
    const w = { token: "tb" };
    const r = await hiddenToolGate(c(), { a: t, b: t, credA: w, credB: w });
    expect(r).toBe(true);
    expect(seen).toContain("tools/list");
  });
});

describe("surfaceCite: the matrix's named test for a retired surface case (cloud #264 step 2)", () => {
  it("names the matrix test for a cookie leg (REST, org, space) and a PAT leg on MCP", () => {
    expect(surfaceCite("artifact rest get [session]")).toMatchObject({
      invariant: "authz.surface_matrix_coverage",
      each: { table: "SURFACES", value: "rest get", caller: "orgAdmin" },
    });
    expect(surfaceCite("artifact mcp get_artifact [pat]")).toMatchObject({
      each: {
        table: "SURFACES",
        value: "mcp get_artifact",
        caller: "orgAdmin",
      },
    });
    expect(surfaceCite("org GET /api/v1/me [session]")).toMatchObject({
      invariant: "authz.surface_matrix_coverage",
      each: { table: "ORG_SURFACES", value: "GET /api/v1/me" },
    });
  });

  it("has none where the matrix sends another credential: such a case stays live", () => {
    // The matrix sends REST and org probes with the cookie, so a PAT leg has no test.
    for (const n of [
      "artifact rest get [pat]",
      "org GET /api/v1/me [pat]",
      "artifact mcp get_artifact [oauth]",
      "artifact no-such-surface [session]",
      "plain name",
    ]) {
      expect(surfaceCite(n), n).toBeNull();
      if (probeCases().some((c) => c.name === n))
        expect(KEPT_SURFACES.has(n), n).toBe(true);
    }
  });

  it("flags a parameter the matrix's table no longer has", () => {
    const c = surfaceCite("artifact rest get [session]");
    if (!c) throw new Error("no cite");
    expect(
      surfaceCiteGaps("x", { ...c, each: { ...c.each, value: "gone" } }),
    ).toEqual(["x: the matrix's SURFACES has no gone"]);
    expect(surfaceCiteGaps("x", c)).toEqual([]);
  });
});

it("resolves the legacy scanner to the installed server sources", () => {
  expect(existsSync(join(SERVER_SRC, "index.ts"))).toBe(true);
});
