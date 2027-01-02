import { readFileSync } from "node:fs";
import { sharedWorker } from "@oa/provision/shared";
import { expect, it, vi } from "vitest";

it("keeps test hooks, storage and wake access isolated from both ordinary Workers", () => {
  const config = (name: string) =>
    JSON.parse(
      readFileSync(new URL(`../../shared/${name}`, import.meta.url), "utf8"),
    ).env;
  const ordinary = config("wrangler.jsonc");
  const isolated = config("wrangler.redline.jsonc");
  expect(Object.keys(isolated)).toEqual(["staging"]);
  const s = isolated.staging;
  expect(s).toMatchObject({
    name: "oa-s-redline-app",
    workers_dev: false,
    preview_urls: false,
    define: { __OA_TEST_HOOKS_ALLOWED__: "true" },
    services: [
      {
        binding: "TENANT_CONFIG",
        entrypoint: "RedlineWakeConfig",
        service: "oa-s-provisioner",
      },
      {
        binding: "BROKER",
        service: "oa-s-auth-broker",
      },
    ],
  });
  expect(s.services).toHaveLength(2);
  expect(
    s.services.some(
      (svc: { service: string }) => svc.service === "oa-p-auth-broker",
    ),
  ).toBe(false);
  expect(s.routes).toBeUndefined();
  expect(s.vars).toEqual({ AI_GATEWAY_ID: "oa-staging" });
  expect(s.vars.AI_GATEWAY_ID).not.toBe("oa-prod");
  expect(s.vectorize).toEqual([
    { binding: "RECALL_INDEX", index_name: "oa-s-redline-recall" },
    {
      binding: "LIBRARY_BENCH_INDEX",
      index_name: "oa-s-library-bench-bge-384",
    },
  ]);
  const isolatedIndexes = new Set(
    s.vectorize.map((v: { index_name: string }) => v.index_name),
  );
  for (const a of [ordinary.staging, ordinary.prod]) {
    expect(a.define.__OA_TEST_HOOKS_ALLOWED__).toBe("false");
    expect(s.r2_buckets[0].bucket_name).not.toBe(a.r2_buckets[0].bucket_name);
    for (const v of a.vectorize as { binding: string; index_name: string }[]) {
      expect(isolatedIndexes.has(v.index_name)).toBe(false);
      expect(v.binding).not.toBe("LIBRARY_BENCH_INDEX");
    }
  }
  expect(isolated.prod).toBeUndefined();
  expect(isolated.production).toBeUndefined();
});
it("never falls through to the ordinary shared Worker on a missing fixture binding", async () => {
  const installId = "i123456abcde";
  const vars = {
    APP_HOST: "rl-n-a-1-2.open-artifacts-staging.app",
    CONTENT_HOST: "rl-n-a-1-2.open-artifacts-staging.page",
    SESSION_SECRET: "fixture",
    CONTENT_SIGNING_KEY: "fixture",
    OWNER_EMAIL: "owner@example.org",
    TEST_HOOKS: "1",
    TEST_HOOK_KEY: "x".repeat(32),
    REDLINE_ATTEMPT: "1-2",
  };
  const ordinary = { forTenant: vi.fn() };
  const fixture = { forTenant: vi.fn(async () => "isolated") };
  const env = {
    TENANT_CONFIG: {
      fetch: async () => ({
        ok: true,
        json: async () => ({ installId, vars }),
      }),
    },
    SHARED_APP: ordinary,
  };
  await expect(sharedWorker(env, installId, vars.APP_HOST, {})).rejects.toThrow(
    "unavailable",
  );
  expect(
    await sharedWorker(
      { ...env, REDLINE_APP: fixture },
      installId,
      vars.APP_HOST,
      {},
    ),
  ).toBe("isolated");
  const marked = { ...env, REDLINE_APP: fixture };
  Object.assign(vars, { REDLINE_SIGNUP: "0".repeat(26) });
  await expect(
    sharedWorker(marked, installId, vars.APP_HOST, {}),
  ).rejects.toThrow("unavailable");
  Reflect.deleteProperty(vars, "REDLINE_ATTEMPT");
  expect(await sharedWorker(marked, installId, vars.APP_HOST, {})).toBe(
    "isolated",
  );
  await expect(sharedWorker(env, installId, vars.APP_HOST, {})).rejects.toThrow(
    "unavailable",
  );
  expect(ordinary.forTenant).not.toHaveBeenCalled();
});
