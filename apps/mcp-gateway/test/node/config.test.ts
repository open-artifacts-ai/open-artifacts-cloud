import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { platformNames } from "@oa/provision";
import { describe, expect, it } from "vitest";

const app = join(dirname(fileURLToPath(import.meta.url)), "../..");
// Strip // and /* */ comments outside strings.
const strip = (s: string) =>
  s.replace(
    /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_m, str) => str ?? "",
  );
// biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
const read = (f: string): any =>
  JSON.parse(strip(readFileSync(join(app, f), "utf8")));
const cfg = read("wrangler.jsonc");
const provisioning = read("../provisioning/wrangler.jsonc");
const ENVS = ["staging", "prod"] as const;
const ROUTING = ["route", "routes", "custom_domain", "custom_domains"];
const NS = { staging: "oa-staging", prod: "oa-prod" } as const;
const ORIGIN = {
  staging: "https://mcp.open-artifacts-staging.app",
  prod: "https://mcp.open-artifacts.app",
} as const;

describe("wrangler.jsonc", () => {
  it("names each env's Worker, its dispatch namespace, GATEWAY_DB and the platform D1", () => {
    expect(Object.keys(cfg.env).sort()).toEqual(["prod", "staging"]);
    for (const env of ENVS) {
      const e = cfg.env[env];
      const p = env === "staging" ? "oa-s-" : "oa-p-";
      const up = env.toUpperCase();
      expect(e.name).toBe(`${p}mcp-gateway`);
      expect(e.main).toBe("src/index.ts");
      expect(e.vars).toEqual({ OA_ENV: env, GATEWAY_ORIGIN: ORIGIN[env] });
      expect(e.dispatch_namespaces).toEqual([
        { binding: "DISPATCHER", namespace: NS[env] },
      ]);
      expect(e.d1_databases).toEqual([
        {
          binding: "GATEWAY_DB",
          database_name: `${p}mcp-gateway`,
          database_id: `{{GATEWAY_DB_ID_${up}}}`,
        },
        {
          binding: "PLATFORM_DB",
          database_name: platformNames(env).db,
          database_id: `{{PLATFORM_DB_ID_${up}}}`,
        },
      ]);
      // The same platform D1 placeholder provisioning binds in this env.
      expect(e.d1_databases[1]).toEqual(
        provisioning.env[env].d1_databases.find(
          (d: { binding: string }) => d.binding === "PLATFORM_DB",
        ),
      );
      expect(e.ratelimits.map((r: { name: string }) => r.name)).toEqual([
        "RL_GW_REGISTER",
        "RL_GW_TOKEN",
        "RL_GW_MCP",
      ]);
      expect(e.observability).toEqual({ enabled: false });
      // The token key is a secret, never a var.
      expect(JSON.stringify(e)).not.toContain("GATEWAY_TOKEN_KEY");
      for (const k of [
        "services",
        "r2_buckets",
        "durable_objects",
        "queues",
        "kv_namespaces",
        "triggers",
      ])
        expect(e).not.toHaveProperty(k);
    }
  });

  it("rate limiter namespace ids are unique across the gateway, provisioning, and below the install range", () => {
    const ids = (c: {
      env: Record<string, { ratelimits?: { namespace_id: string }[] }>;
    }) =>
      ENVS.flatMap((env) =>
        (c.env[env].ratelimits ?? []).map((r) => Number(r.namespace_id)),
      );
    const all = [...ids(cfg), ...ids(provisioning)];
    expect(new Set(all).size).toBe(all.length);
    for (const n of ids(cfg)) expect(n).toBeLessThan(1_000_000);
  });

  it("has no routes, custom domains or workers.dev, at the top or in any env", () => {
    for (const c of [cfg, ...ENVS.map((e) => cfg.env[e])]) {
      for (const k of ROUTING) expect(c).not.toHaveProperty(k);
      expect(c.workers_dev).toBe(false);
      expect(c.preview_urls).toBe(false);
    }
  });

  it("has no top-level name, main or bindings (a deploy without --env can't run)", () => {
    for (const k of [
      "name",
      "main",
      "vars",
      "d1_databases",
      "dispatch_namespaces",
      "ratelimits",
    ])
      expect(cfg).not.toHaveProperty(k);
  });
});

describe("migrations", () => {
  it("are additive only: no DROP, no RENAME, no DELETE", () => {
    const files = readdirSync(join(app, "migrations")).sort();
    expect(files).toEqual(["0001_init.sql", "0002_upstream_oauth.sql"]);
    for (const f of files) {
      const sql = readFileSync(join(app, "migrations", f), "utf8").replace(
        /--[^\n]*/g,
        "",
      );
      expect(sql).not.toMatch(/\bDROP\b|\bRENAME\b|\bDELETE\b/i);
    }
  });
});

describe("HTML only from the consent template", () => {
  it("serves HTML from src/consent.ts alone; no other module builds markup", () => {
    for (const f of readdirSync(join(app, "src"))) {
      if (f === "consent.ts") continue;
      const src = readFileSync(join(app, "src", f), "utf8");
      expect(src, f).not.toMatch(/<html|<form|<!doctype|<script/i);
    }
  });

  it("the consent template loads nothing from anywhere: no URL in src, href or action but its own", () => {
    const src = readFileSync(join(app, "src", "consent.ts"), "utf8");
    expect(src).not.toMatch(/<link\b|<img\b|<iframe\b|@import|url\(/i);
    expect(src).not.toMatch(/\bsrc=/i);
    for (const m of src.matchAll(/\b(?:href|action)="([^"]*)"/g))
      expect(m[1]).toMatch(/^(#|\/oauth\/authorize$)/);
  });
});
