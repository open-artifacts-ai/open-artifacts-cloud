// Manual staging spike. No imports from a provisioner runtime entrypoint.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assetHash,
  type Cf,
  CfError,
  cfClient,
  NAMESPACES,
  retryBackoff,
  type UploadMetadata,
} from "@oa/provision";

const target = { kind: "namespace", ns: NAMESPACES.staging } as const;
const bytes = (text: string) => new TextEncoder().encode(text);
const path = "proof.txt";
const binding = {
  type: "durable_object_namespace",
  name: "PROOF",
  class_name: "Proof",
};
const base = { ...binding, name: "BASE", class_name: "Base" };
const fixture = (initial: boolean) => `
import {DurableObject} from "cloudflare:workers";
export class Base extends DurableObject {
 fetch() {
  const sql=this.ctx.storage.sql;
  ${
    initial
      ? `sql.exec("CREATE TABLE IF NOT EXISTS marker(value TEXT PRIMARY KEY)");
   sql.exec("INSERT OR IGNORE INTO marker VALUES ('v1')");`
      : ""
  }
  return new Response(sql.exec("SELECT value FROM marker").one().value);
 }
}
${
  initial
    ? ""
    : `export class Proof extends DurableObject {
 fetch(){return new Response(this.ctx.storage.sql.exec("SELECT 'bound' AS value").one().value);}
}`
}
export default {
 async fetch(request,env) {
   if(env.SENTINEL!=="fixture-only") return new Response("binding lost",{status:500});
   const asset=await env.ASSETS.fetch(new Request("https://fixture.invalid/proof.txt"));
   if(!asset.ok) return new Response("no asset",{status:500});
   const prior=await (await env.BASE.getByName("base").fetch(request)).text();
   const state=env.PROOF ? await (await env.PROOF.getByName("proof").fetch(request)).text() : "unbound";
   return new Response(prior+":"+state+":"+await asset.text());
 }
};`;
const modules = (initial = false) => [
  { name: "index.js", type: "esm" as const, bytes: bytes(fixture(initial)) },
];
type Client = Pick<
  Cf,
  | "scriptExists"
  | "scriptUpload"
  | "assetsUpload"
  | "scriptDelete"
  | "scriptSettings"
>;
type Read = (script: string) => Promise<string>;

type Wait = (ms: number) => Promise<void>;
async function observeEventually(check: () => Promise<void>, wait?: Wait) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await check();
    } catch (error) {
      if (!wait || attempt >= 8) throw error;
      await wait(Math.min(4000, 500 * 2 ** attempt));
    }
  }
}
async function withCleanup(
  run: () => Promise<void>,
  cleanup: () => Promise<void>,
) {
  try {
    await run();
  } catch (primary) {
    try {
      await cleanup();
    } catch (secondary) {
      throw new AggregateError(
        [primary, secondary],
        "rehearsal and cleanup failed",
      );
    }
    throw primary;
  }
  await cleanup();
}
export async function rehearse(
  cf: Client,
  read: Read,
  restart: boolean,
  wait?: Wait,
) {
  const script = "oa-s-spike-do-" + randomUUID();
  if (target.ns !== "oa-staging" || (await cf.scriptExists(target, script)))
    throw new Error("unsafe spike target");
  const meta: UploadMetadata = {
    main_module: "index.js",
    compatibility_date: "2026-10-01",
    compatibility_flags: [],
    bindings: [{ type: "assets", name: "ASSETS" }, base],
    observability: {
      enabled: true,
      logs: { enabled: true, invocation_logs: false, head_sampling_rate: 1 },
    },
    tags: [],
    assets: { config: { run_worker_first: true } },
  };
  const put = (m: UploadMetadata) =>
    cf.scriptUpload(target, script, m, modules());
  const asset = async (label: string) => {
    const data = bytes(label);
    return cf.assetsUpload(target, script, [
      {
        path,
        size: data.length,
        hash: assetHash(data, path),
        bytes: async () => data,
      },
    ]);
  };
  const observe = (bound: boolean, label = script) =>
    observeEventually(async () => {
      const { bindings } = await cf.scriptSettings(target, script);
      for (const entry of [base, binding]) {
        const matches = bindings.filter((b) => b.name === entry.name);
        if (
          entry === binding && !bound
            ? matches.length !== 0
            : matches.length !== 1 ||
              matches[0].type !== entry.type ||
              matches[0].class_name !== entry.class_name
        )
          throw new Error(
            "unexpected DO settings for " +
              entry.name +
              ": " +
              JSON.stringify(matches.map((b) => [b.type, b.class_name])),
          );
      }
      const observed = await read(script);
      const expected = "v1:" + (bound ? "bound:" : "unbound:") + label;
      if (observed !== expected)
        throw new Error(
          "dispatch or missing asset, expected " +
            expected +
            ", observed " +
            observed.slice(0, 160),
        );
    }, wait);
  const cleanup = async () => {
    if (await cf.scriptExists(target, script))
      await cf.scriptDelete(target, script);
    await observeEventually(async () => {
      if (await cf.scriptExists(target, script))
        throw new Error("cleanup failed for " + script);
    }, wait);
  };
  const existing = { new_sqlite_classes: ["Base"] };
  const added = { new_sqlite_classes: ["Proof"] };
  const upgrade = { ...meta, keep_bindings: ["secret_text", "secret_key"] };
  const bound = { ...upgrade, bindings: [...meta.bindings, binding] };
  const probe = async (expected: string) => {
    try {
      await put({
        ...bound,
        keep_assets: true,
        migrations: {
          old_tag: "__oa_probe__",
          new_tag: "v2",
          steps: [existing, added],
        },
      });
    } catch (error) {
      if (!(error instanceof CfError && error.status === 412)) throw error;
      const live = /expected tag is '([^']*)'/.exec(error.cfMessage)?.[1];
      if (live !== expected)
        throw new Error(
          "could not prove " + expected + " from " + error.cfMessage,
        );
      return;
    }
    throw new Error("Cloudflare unexpectedly accepted the impossible tag");
  };
  console.log(
    "Staging rehearsal",
    script,
    restart ? "restart" : "same attempt",
  );
  await withCleanup(async () => {
    await cf.scriptUpload(
      target,
      script,
      {
        ...meta,
        bindings: [
          ...meta.bindings,
          { type: "secret_text", name: "SENTINEL", text: "fixture-only" },
        ],
        assets: { ...meta.assets, ...(await asset("before")) },
        migrations: { new_tag: "v1", steps: [existing] },
      },
      modules(true),
    );
    await observe(false, "before");
    await probe("v1");
    await put({
      ...upgrade,
      assets: { ...meta.assets, ...(await asset(script)) },
      migrations: { old_tag: "v1", new_tag: "v2", steps: [added] },
    });
    await observe(false);
    if (restart) {
      // A stale journal and a v2 probe cannot identify the live asset digest.
      await probe("v2");
      await put({
        ...bound,
        assets: { ...meta.assets, ...(await asset(script)) },
      });
    } else {
      await put({ ...bound, keep_assets: true });
    }
    await observe(true);
  }, cleanup);
}

async function main() {
  const staging = JSON.parse(
    readFileSync(
      new URL("../../../.github/hosted/staging.json", import.meta.url),
      "utf8",
    ),
  );
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (
    !token ||
    process.env.CLOUDFLARE_ACCOUNT_ID !== staging.account_id ||
    staging.dispatch_namespace !== "oa-staging" ||
    process.argv[2] !== "--staging"
  )
    throw new Error("requires --staging and staging credentials");
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy<{
    SPIKE: { get(n: string): { fetch(url: string): Promise<Response> } };
  }>({
    configPath: fileURLToPath(
      new URL("./wfp-rehearsal.jsonc", import.meta.url),
    ),
    persist: false,
    envFiles: [],
    remoteBindings: true,
  });
  await withCleanup(
    async () => {
      for (const restart of [false, true])
        await rehearse(
          cfClient({ accountId: staging.account_id, token }),
          async (script) => {
            const res = await proxy.env.SPIKE.get(script).fetch(
              "https://fixture.invalid/check",
            );
            if (!res.ok)
              throw new Error(
                "dispatch HTTP " +
                  res.status +
                  " " +
                  (await res.text()).slice(0, 160),
              );
            return res.text();
          },
          restart,
          retryBackoff,
        );
    },
    () => proxy.dispose(),
  );
  console.log(
    "PASS both paths, SQLite, sentinel, 412 tags, asset bytes, cleanup",
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
