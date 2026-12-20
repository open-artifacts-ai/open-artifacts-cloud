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
const fixture = `
import {DurableObject} from "cloudflare:workers";
export class Base extends DurableObject {}
export class Proof extends DurableObject {
 async fetch() { return new Response("bound"); }
}
export default {
 async fetch(request,env) {
   const asset=await env.ASSETS.fetch(new Request("https://fixture.invalid/proof.txt"));
   if(!asset.ok) return new Response("no asset",{status:500});
   const state=env.PROOF ? await (await env.PROOF.get(env.PROOF.idFromName("proof")).fetch(request)).text() : "unbound";
   return new Response(state+":"+await asset.text());
 }
};`;
const modules = [
  { name: "index.js", type: "esm" as const, bytes: bytes(fixture) },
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

export async function rehearse(cf: Client, read: Read) {
  const script = "oa-s-spike-do-" + randomUUID();
  if (target.ns !== "oa-staging" || (await cf.scriptExists(target, script)))
    throw new Error("unsafe spike target");
  const meta: UploadMetadata = {
    main_module: "index.js",
    compatibility_date: "2026-10-01",
    compatibility_flags: [],
    bindings: [{ type: "assets", name: "ASSETS" }],
    observability: {
      enabled: true,
      logs: { enabled: true, invocation_logs: false, head_sampling_rate: 1 },
    },
    tags: [],
    assets: { config: { run_worker_first: true } },
  };
  const put = (m: UploadMetadata) =>
    cf.scriptUpload(target, script, m, modules);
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
  const observe = async (bound: boolean) => {
    const { bindings } = await cf.scriptSettings(target, script);
    const found = bindings.filter((b) => b.name === binding.name);
    if (
      found.length !== Number(bound) ||
      (bound &&
        (found[0]?.type !== binding.type ||
          found[0]?.class_name !== binding.class_name))
    )
      throw new Error("unexpected DO settings");
    if ((await read(script)) !== (bound ? "bound:" : "unbound:") + script)
      throw new Error("unexpected dispatch result or missing asset");
  };
  async function cleanup() {
    if (await cf.scriptExists(target, script))
      await cf.scriptDelete(target, script);
    if (await cf.scriptExists(target, script))
      throw new Error("staging spike cleanup failed");
  }
  console.log("Staging rehearsal", script);
  try {
    // Start with an existing script at v1. Don't let a successful create
    // substitute for proving the upgrade path.
    await cf.scriptUpload(
      target,
      script,
      {
        ...meta,
        assets: { ...meta.assets, ...(await asset("before")) },
        migrations: {
          new_tag: "v1",
          steps: [{ new_sqlite_classes: ["Base"] }],
        },
      },
      [
        {
          ...modules[0],
          bytes: bytes(
            'import { DurableObject } from "cloudflare:workers"; export class Base extends DurableObject {} export default {fetch(){return new Response("before")}}',
          ),
        },
      ],
    );
    const migrations = {
      old_tag: "v1",
      new_tag: "v2",
      steps: [{ new_sqlite_classes: ["Proof"] }],
    };
    await put({
      ...meta,
      assets: { ...meta.assets, ...(await asset(script)) },
      migrations,
    });
    await observe(false);
    // Simulate losing the response and all upload-local state. The journal
    // still says v1. The same impossible-tag probe as uploadRelease is
    // authoritative, even if an earlier PUT returned an ambiguous error.
    const retained = { ...meta, keep_assets: true as const };
    let live: string | undefined;
    try {
      await put({
        ...retained,
        migrations: { ...migrations, old_tag: "__oa_probe__" },
      });
    } catch (e) {
      if (!(e instanceof CfError && e.status === 412)) throw e;
      live = /expected tag is '([^']*)'/.exec(e.cfMessage)?.[1];
    }
    if (live !== "v2") throw new Error("could not prove v2 after interruption");
    await put({ ...retained, bindings: [...meta.bindings, binding] });
    await observe(true);
  } finally {
    await cleanup();
  }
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
  try {
    await rehearse(
      cfClient({ accountId: staging.account_id, token }),
      async (script) => {
        const res = await proxy.env.SPIKE.get(script).fetch(
          "https://fixture.invalid/check",
        );
        if (!res.ok) throw new Error("dispatch failed");
        return res.text();
      },
    );
    console.log("PASS unbound, 412 v2, bound, asset bytes, cleanup");
  } finally {
    await proxy.dispose();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
