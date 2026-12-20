import { CfError, type UploadMetadata } from "@oa/provision";
import { expect, it } from "vitest";
import { rehearse } from "../../scripts/wfp-rehearsal.js";

function fixture(tag = "v2", lost = false) {
  let exists = false;
  const puts: UploadMetadata[] = [];
  let cleaned = false;
  let name = "";
  const cf: Parameters<typeof rehearse>[0] = {
    async scriptExists(t, n) {
      expect(t).toEqual({ kind: "namespace", ns: "oa-staging" });
      expect(n).toMatch(/^oa-s-spike-do-[a-f0-9-]{36}$/);
      name ||= n;
      expect(n).toBe(name);
      return exists;
    },
    async assetsUpload() {
      return { jwt: "single-use" };
    },
    async scriptUpload(_t, n, meta, mods) {
      expect(n).toBe(name);
      expect(
        new TextDecoder().decode(mods[0].bytes).includes("class Proof"),
      ).toBe(puts.length > 0);
      puts.push(meta);
      exists = true;
      if (meta.migrations?.old_tag === "__oa_probe__")
        throw new CfError("PUT", "spike", 412, "expected tag is '" + tag + "'");
    },
    async scriptSettings() {
      return { bindings: puts.at(-1)?.bindings ?? [] };
    },
    async scriptDelete(_t, n) {
      expect(n).toBe(name);
      cleaned = true;
      exists = false;
    },
  };
  return {
    puts,
    cleaned: () => cleaned,
    run: () =>
      rehearse(cf, async (n) =>
        puts.length === 2 ? "unbound:" + n : "bound:" + (lost ? "old" : n),
      ),
  };
}

it("reconstructs the bound upload from the live tag with no second migration or asset JWT", async () => {
  const f = fixture();
  await f.run();
  expect(f.puts.map((p) => p.migrations?.old_tag)).toEqual([
    undefined,
    "v1",
    "__oa_probe__",
    undefined,
  ]);
  expect(f.puts[1].bindings.map((b) => b.name)).toEqual(["ASSETS"]);
  expect(f.puts[3].bindings.map((b) => b.name)).toEqual(["ASSETS", "PROOF"]);
  for (const p of f.puts.slice(2)) {
    expect(p.keep_assets).toBe(true);
    expect(p.assets.jwt).toBeUndefined();
  }
  expect(f.cleaned()).toBe(true);
});
it("never binds on a foreign tag", async () => {
  const f = fixture("v3");
  await expect(f.run()).rejects.toThrow("could not prove");
  expect(f.puts).toHaveLength(3);
  expect(f.cleaned()).toBe(true);
});
it("rejects losing the asset between uploads", async () => {
  const f = fixture("v2", true);
  await expect(f.run()).rejects.toThrow("missing asset");
  expect(f.cleaned()).toBe(true);
});
