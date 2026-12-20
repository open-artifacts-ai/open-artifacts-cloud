import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { doClassCheck } from "./do-class-check.ts";

// do-class-check.ts <env> (cloud #732): before any upload, a Durable Object
// class change on any Worker stops the release. It compares each Worker's
// committed last migration tag (env block of apps/<app>/wrangler.jsonc) with
// the migration tag of the live, active version. Read-only.
const root = join(import.meta.dirname, "../..");
const ACCT = "26ac346086d4405f7a976d48747a2a75";
const TOKEN = "cf-token-SHOULD-NEVER-APPEAR";
const V = (n: number) => `${String(n).repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
const FULL = [
  "auth-broker",
  "directory-broker",
  "billing",
  "provisioner",
  "provisioning",
  "dispatch",
  "inventory",
  "scheduler",
];

interface Live {
  /** The migration tag of the active version (undefined: none). */
  tag?: string;
  /** The Worker does not exist (10007). */
  absent?: boolean;
  /** A split deployment: two versions. */
  split?: boolean;
  /** Override the raw version API response `result`. */
  rawVersionResult?: unknown;
  fail?: boolean;
}
// A fetch that serves deployments and versions per Worker, logging every call.
const world = (live: Record<string, Live>) => {
  const calls: { method: string; url: string }[] = [];
  const fetchFn = async (
    url: string,
    init?: { method?: string; headers?: Record<string, string> },
  ) => {
    calls.push({ method: init?.method ?? "GET", url });
    const m =
      /\/workers\/scripts\/(oa-[sp]-[a-z-]+)\/(deployments|versions\/(.+))$/.exec(
        url,
      );
    const w = m?.[1] as string;
    const app = w.replace(/^oa-[sp]-/, "");
    const l = live[app] ?? {};
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status });
    if (l.fail) return json({ success: false, errors: [{ code: 1 }] }, 500);
    if (l.absent)
      return json({ success: false, errors: [{ code: 10007 }] }, 404);
    if (m?.[2] === "deployments")
      return json({
        success: true,
        result: {
          deployments: [
            {
              created_on: "2026-01-01T00:00:00Z",
              versions: [{ version_id: V(1), percentage: 100 }],
            },
            {
              created_on: "2026-02-01T00:00:00Z",
              versions: l.split
                ? [
                    { version_id: V(2), percentage: 50 },
                    { version_id: V(3), percentage: 50 },
                  ]
                : [{ version_id: V(2), percentage: 100 }],
            },
          ],
        },
      });
    if ("rawVersionResult" in l) {
      return json({ success: true, result: l.rawVersionResult });
    }
    return json({
      success: true,
      result: {
        id: V(2),
        resources: {
          script_runtime: l.tag === undefined ? {} : { migration_tag: l.tag },
        },
      },
    });
  };
  return { calls, fetchFn };
};
const check = async (
  live: Record<string, Live>,
  targets = FULL,
  env: "staging" | "prod" = "prod",
) => {
  const w = world(live);
  const r = await doClassCheck({
    env,
    targets,
    root,
    account: ACCT,
    token: TOKEN,
    fetchFn: w.fetchFn as never,
  });
  return { ...r, calls: w.calls };
};

describe("doClassCheck", () => {
  it("no change: the provisioner's live v1 equals its config's v1, every other Worker has none on both sides", async () => {
    const r = await check({ provisioner: { tag: "v1" } });
    expect(r.problems).toEqual([]);
  });

  it("a live tag unlike the config's is a class change, naming the Worker, the path and both tags", async () => {
    const r = await check({ provisioner: { tag: "v0" } }, FULL, "staging");
    expect(r.problems).toEqual([
      "DO class change in oa-s-provisioner: this release deploys in order (no prepare) (live migration tag v0, this release v1)",
    ]);
  });

  it("a config with migrations against a live Worker with none is a class change", async () => {
    const r = await check({ provisioner: {} }, FULL, "staging");
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain(
      "oa-s-provisioner: this release deploys in order (no prepare) (live migration tag none, this release v1)",
    );
  });

  it.each(["provisioner", "dispatch", "shared-app"])(
    "refuses a production %s DO downgrade or missing migration path",
    async (app) => {
      await expect(check({ [app]: { tag: "v99" } }, [app])).rejects.toThrow(
        "Repair forward",
      );
    },
  );

  it("requires the bootstrapped App and its migration even for a dedicated-only inventory", async () => {
    for (const live of [{ absent: true }, {}])
      await expect(
        check({ "shared-app": live }, ["shared-app"]),
      ).rejects.toThrow("after bootstrap");
  });

  it.each(["v1", "v2"])(
    "accepts live shared-app %s on the v1 to v2 migration path",
    async (tag) => {
      const result = await check({ "shared-app": { tag } }, ["shared-app"]);
      expect(result.problems).toEqual([]);
    },
  );

  it("names every Worker that changes", async () => {
    const r = await check(
      { provisioner: {}, dispatch: { tag: "v3" } },
      FULL,
      "staging",
    );
    expect(r.problems).toHaveLength(2);
  });

  it("reads only the targets of the release: no billing, no billing read", async () => {
    const r = await check(
      { provisioner: { tag: "v1" } },
      FULL.filter((t) => t !== "billing"),
    );
    expect(r.calls.some((c) => c.url.includes("oa-p-billing"))).toBe(false);
    expect(r.calls.some((c) => c.url.includes("oa-p-scheduler"))).toBe(true);
  });

  it("a Worker that does not exist is skipped here (the upload refuses a first deploy)", async () => {
    const r = await check({ provisioner: { absent: true } });
    expect(r.problems).toEqual([]);
  });

  it("reads only: every call is a GET, with the token in a header, never in the URL", async () => {
    const r = await check({ provisioner: { tag: "v1" } });
    expect(r.calls.length).toBeGreaterThan(0);
    for (const c of r.calls) {
      expect(c.method).toBe("GET");
      expect(c.url).not.toContain(TOKEN);
    }
  });

  it("an unreadable Worker fails closed, never reads as 'no change'", async () => {
    await expect(check({ dispatch: { fail: true } })).rejects.toThrow(
      /oa-p-dispatch/,
    );
  });

  it("a split deployment refuses: the active version is not one", async () => {
    await expect(check({ provisioner: { split: true } })).rejects.toThrow(
      /split/,
    );
  });

  it.each(["provisioner", "shared-app"])(
    "rejects a matching migration for an inactive %s version",
    async (app) => {
      const rawVersionResult = {
        id: V(1),
        resources: { script_runtime: { migration_tag: "v1" } },
      };
      await expect(
        check({ [app]: { rawVersionResult } }, [app]),
      ).rejects.toThrow("not for the active version");
    },
  );

  it("a malformed version response (e.g. result: {}) fails closed, never reads as no migration", async () => {
    await expect(
      check({ provisioner: { rawVersionResult: {} } }),
    ).rejects.toThrow(/malformed/);
    await expect(
      check({
        provisioner: { tag: "v1" },
        dispatch: { rawVersionResult: { resources: {} } },
      }),
    ).rejects.toThrow(/malformed/);
  });
});

describe("do-class-check.ts as a script", () => {
  // A preloaded fetch stub answers like the world above for the provisioner only.
  const run = (live: string, env: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "do-class-"));
    const stub = join(dir, "fetch.mjs");
    writeFileSync(
      stub,
      `globalThis.fetch = async (url) => {
  const m = /\\/workers\\/scripts\\/(oa-[sp]-[a-z-]+)\\/(deployments|versions\\/.+)$/.exec(String(url));
  const j = (b) => new Response(JSON.stringify(b), { status: 200 });
  if (m[2] === "deployments") return j({ success: true, result: { deployments: [{ created_on: "2026-01-01T00:00:00Z", versions: [{ version_id: "${V(1)}", percentage: 100 }] }] } });
  const tag = m[1] === "oa-p-shared-app" ? "v1" : m[1] === "oa-p-provisioner" ? ${JSON.stringify(live)} : "";
  return j({ success: true, result: { id: "${V(1)}", resources: { script_runtime: tag ? { migration_tag: tag } : {} } } });
};`,
    );
    return spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        `--import=${stub}`,
        join(root, "scripts/ops/do-class-check.ts"),
        "prod",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CLOUDFLARE_API_TOKEN: TOKEN,
          CLOUDFLARE_ACCOUNT_ID: ACCT,
          TARGETS: FULL.join(","),
          ...env,
        },
      },
    );
  };
  it("exits 0 when nothing changes, 4 with the in-order line when a class does (never 1, which is a read error)", () => {
    const ok = run("v1");
    expect(ok.status, ok.stderr).toBe(0);
    const stale = run("v2");
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("Repair forward");
    const bad = run("");
    expect(bad.status).toBe(4);
    expect(bad.stdout).toContain(
      "DO class change in oa-p-provisioner: this release deploys in order (no prepare) (live migration tag none, this release v1)",
    );
    expect(bad.stdout + bad.stderr).not.toContain(TOKEN);
  });
  it("a read error exits 1, never 0 or 4", () => {
    const r = run("v1", { CLOUDFLARE_API_TOKEN: "" });
    expect(r.status).toBe(1);
  });
  it("a malformed version response (result: {}) exits 1, never 0 or 4", () => {
    const dir = mkdtempSync(join(tmpdir(), "do-class-malformed-"));
    const stub = join(dir, "fetch.mjs");
    writeFileSync(
      stub,
      `globalThis.fetch = async (url) => {
  const m = /\\/workers\\/scripts\\/(oa-[sp]-[a-z-]+)\\/(deployments|versions\\/.+)$/.exec(String(url));
  const j = (b) => new Response(JSON.stringify(b), { status: 200 });
  if (m[2] === "deployments") return j({ success: true, result: { deployments: [{ created_on: "2026-01-01T00:00:00Z", versions: [{ version_id: "${V(1)}", percentage: 100 }] }] } });
  return j({ success: true, result: {} });
};`,
    );
    const r = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        `--import=${stub}`,
        join(root, "scripts/ops/do-class-check.ts"),
        "prod",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CLOUDFLARE_API_TOKEN: TOKEN,
          CLOUDFLARE_ACCOUNT_ID: ACCT,
          TARGETS: FULL.join(","),
        },
      },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("malformed");
  });
  it("refuses a bad env and a missing token", () => {
    const sb = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        join(root, "scripts/ops/do-class-check.ts"),
        "dev",
      ],
      { encoding: "utf8" },
    );
    expect(sb.status).toBe(2);
    const t = run("v1", { CLOUDFLARE_API_TOKEN: "" });
    expect(t.status).not.toBe(0);
  });
});
