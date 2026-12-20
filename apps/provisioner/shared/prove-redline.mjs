// Local workerd only. See docs/ops/shared-runtime.md for the two dry runs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(resolve("apps/provisioning/package.json"));
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const [app, dispatch] = process.argv.slice(2);
assert(app && dispatch, "Expected isolated App and dispatch bundle paths");
const config = JSON.parse(
  readFileSync(new URL("./wrangler.redline.jsonc", import.meta.url), "utf8"),
);
const version = readFileSync("apps/server/src/version.gen.ts", "utf8").match(
  /^export const VERSION = "(\d+\.\d+\.\d+)(?:\+[^"]+)?";$/m,
)?.[1];
assert(version, "Build the pinned server before the rehearsal");
const domain = "open-artifacts-staging.app";
const host = `t-sample.${domain}`;
const id = "i123456abcde";
const tenant = {
  installId: id,
  configVersion: "1:serving:true",
  serving: true,
  vars: {
    APP_HOST: host,
    CONTENT_HOST: "t-sample.open-artifacts-staging.page",
    SESSION_SECRET: "s".repeat(48),
    CONTENT_SIGNING_KEY: "c".repeat(48),
    OWNER_EMAIL: "fixture@example.test",
    REDLINE_SIGNUP: `0${"A".repeat(25)}`,
    REDLINE_GENERATION: "1",
    REDLINE_VERSION: version,
    TEST_HOOKS: "1",
    TEST_HOOK_KEY: "h".repeat(48),
    TEST_DOMAIN: "oa-redline-a.fyi",
    TIER: "team",
  },
};

// Dispatch always sees an active fixture. Only the isolated Worker's fresh
// lookup learns about revocation, lease expiry or a mismatched release.
let wake = structuredClone(tenant);
let ordinaryCalls = 0;
const options = {
  compatibilityDate: config.compatibility_date,
  modules: true,
  outboundService: () => new Response(null, { status: 503 }),
};
const mf = new Miniflare(
  await convertV4MiniflareOptions({
    workers: [
      {
        ...options,
        name: "dispatch",
        script: readFileSync(dispatch, "utf8"),
        kvNamespaces: { HOSTS: "hosts" },
        serviceBindings: {
          SHARED_APP: { name: "ordinary", entrypoint: "SharedGateway" },
          REDLINE_APP: { name: "isolated", entrypoint: "RedlineGateway" },
          TENANT_CONFIG: () => Response.json(tenant),
        },
        bindings: { OA_ENV: "staging", APP_DOMAIN: domain },
      },
      {
        ...options,
        name: "ordinary",
        script: `import {WorkerEntrypoint} from 'cloudflare:workers';
        export class SharedGateway extends WorkerEntrypoint {
          async forTenant() {
            await this.env.UNEXPECTED.fetch("https://sentinel.invalid/");
            throw new Error("Fixture reached ordinary gateway");
          }
        }`,
        serviceBindings: {
          UNEXPECTED: () => {
            ordinaryCalls++;
            return new Response(null, { status: 204 });
          },
        },
      },
      {
        ...options,
        name: "isolated",
        script: readFileSync(app, "utf8"),
        compatibilityFlags: config.compatibility_flags,
        durableObjects: Object.fromEntries(
          config.env.staging.durable_objects.bindings.map((b) => [
            b.name,
            { className: b.class_name, useSQLite: true },
          ]),
        ),
        r2Buckets: { FILES: "isolated-files" },
        serviceBindings: {
          TENANT_CONFIG: () =>
            Response.json({ expiresAt: Date.now() + 60_000, ...wake }),
          ASSETS: () => new Response(null, { status: 404 }),
        },
      },
    ],
  }),
);

try {
  const hosts = await mf.getKVNamespace("HOSTS", "dispatch");
  await hosts.put(host, `shared:${id}`);
  async function check(label, expected) {
    const response = await mf.dispatchFetch(`https://${host}/healthz`);
    assert.equal(ordinaryCalls, 0, label);
    assert.equal(response.status, expected, label);
    if (expected === 200) {
      const body = await response.json();
      assert.equal(body.installId, id);
      assert.equal(body.version, version);
      assert.equal(body.testHooks, true);
    } else {
      await response.body?.cancel();
    }
    console.log(label, expected);
  }
  await check("Current fixture", 200);
  wake.vars.REDLINE_VERSION = version === "0.0.1" ? "0.0.2" : "0.0.1";
  await check("Different release", 503);
  wake = structuredClone(tenant);
  await check("Release matches again", 200);
  wake.serving = false;
  await check("Paused", 503);
  wake = structuredClone(tenant);
  wake.vars.REDLINE_GENERATION = "2";
  await check("Replaced generation", 503);
  wake = structuredClone(tenant);
  wake.expiresAt = Date.now() - 1;
  await check("Expired", 404);
  wake = structuredClone(tenant);
  await check("Renewed", 200);
} finally {
  await mf.dispose();
}
