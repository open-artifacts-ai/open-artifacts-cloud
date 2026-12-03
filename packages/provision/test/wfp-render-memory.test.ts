// #697: a render holds no copy of the release's module or asset bytes beyond
// the step that needs them. Measured on the real upgrade path against the
// fake Cloudflare, with a 6 MiB module and 12 MiB of assets.
import { randomBytes } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { assetEntries, bundleSha256 } from "../src/release.js";

const H = vi.hoisted(() => ({ SENSITIVE: new Set<string>() }));
const G = vi.hoisted(() => ({
  PROD_UNLOCKED: true,
  ALLOW_ACCOUNT_TARGET: true,
  RELEASE_PUBKEY: { staging: "", prod: "" } as Record<string, string>,
  FLOOR_MIN_SEQ: { staging: 1, prod: 1 } as Record<string, number>,
}));
const FSW = vi.hoisted(() => ({ WRITES: [] as string[] }));
vi.mock("node:fs", async (orig) =>
  (await import("./wfp-lifecycle-mocks.ts")).recordWrites(
    await orig(),
    FSW.WRITES,
  ),
);
vi.mock("../src/internal/gates.js", async (orig) =>
  (await import("./wfp-lifecycle-mocks.ts")).wrapGates(await orig(), G),
);
vi.mock("@oa/shared", async (orig) =>
  (await import("./wfp-lifecycle-mocks.ts")).wrapShared(
    await orig(),
    H.SENSITIVE,
  ),
);

import {
  initLifecycleHarness,
  input,
  keep,
  setup,
  signed,
} from "./wfp-lifecycle-harness.ts";

initLifecycleHarness(H.SENSITIVE, G);

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const MIB = 1024 * 1024;
const BIG = "0.30.0";

/** Heap plus array buffers, after a full collection. */
const live = () => {
  gc();
  gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
};

/** Total bytes of every typed array reachable from the object's fields. */
const heldBytes = (root: unknown): number => {
  const seen = new Set<unknown>();
  let n = 0;
  const walk = (v: unknown, depth: number) => {
    if (v === null || typeof v !== "object" || seen.has(v) || depth > 4) return;
    seen.add(v);
    if (ArrayBuffer.isView(v)) {
      n += v.byteLength;
      return;
    }
    if (v instanceof Map) for (const x of v.values()) walk(x, depth + 1);
    else if (v instanceof Set) for (const x of v) walk(x, depth + 1);
    else for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(root, 0);
  return n;
};

describe("#697 render memory", () => {
  it("an upgrade holds no module or asset bytes once they are checked or sent", async () => {
    const files = Array.from({ length: 12 }, (_, i) => ({
      path: `chunk${i}.js`,
      bytes: new Uint8Array(randomBytes(MIB)),
    }));
    const module = {
      name: "index.js",
      type: "esm" as const,
      bytes: new Uint8Array(randomBytes(6 * MIB)),
    };
    const s = setup({ specs: { [BIG]: { assets: files } } });
    const small = { ...s.rel.reader };
    // The big release's signed record and module; the rest is the harness's.
    s.rel.reader.record = async (version, variant) => {
      const r = await small.record(version, variant);
      if (version !== BIG) return r;
      return signed("oa-release-v1", "staging", {
        ...JSON.parse(String(r?.record)),
        sha256: bundleSha256({ mainModule: "index.js", modules: [module] }),
        assets: assetEntries(files),
      });
    };
    s.rel.reader.modules = async (version, variant) =>
      version === BIG
        ? {
            mainModule: "index.js",
            modules: [{ ...module, bytes: module.bytes.slice() }],
          }
        : small.modules(version, variant);
    const inst = keep(await s.p.create(input()));
    // What the render holds at the moment the script upload goes out.
    let base = 0;
    let atUpload = 0;
    const p = s.mk({
      cf: s.cfWith(async (i, init) => {
        // Read the call without building a Request: that would copy the body.
        const url = new URL(i instanceof Request ? i.url : String(i));
        if (init?.method === "PUT" && /\/scripts\/[^/]+$/.test(url.pathname)) {
          // The fake keeps every request body it saw: not the render's.
          for (const e of s.fake.raw) e.body = "";
          atUpload = live() - base;
        }
        return s.fake.fetch(i, init);
      }),
    });
    base = live();
    const r = keep(await p.upgrade(inst.id, BIG));
    expect(r).toMatchObject({ ok: true });
    expect(atUpload).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.log(
      `#697 retained at script upload: ${(atUpload / MIB).toFixed(1)} MiB of an 18 MiB release`,
    );
    // Live at the PUT: the one module copy read for the upload (6 MiB), the
    // form's own copy and the serialized body (about 6 MiB each) are in
    // flight, about 17 MiB. Before the cut the checked module copy (6) and
    // every asset (12) were held on top, about 35 MiB. The bound sits between.
    expect(atUpload).toBeLessThan(4 * module.bytes.byteLength);
    // Structural: the provisioner keeps no typed array of the release.
    expect(heldBytes(p)).toBeLessThan(MIB);
  });
});
