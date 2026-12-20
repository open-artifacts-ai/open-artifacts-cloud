import { CfError, type UploadMetadata } from "@oa/provision";
import { expect, it } from "vitest";
import { rehearse } from "../../scripts/wfp-rehearsal.js";

function fixture(
  options: {
    tag?: string;
    lost?: boolean;
    dirty?: boolean;
    lag?: boolean;
  } = {},
) {
  let exists = false;
  const puts: UploadMetadata[] = [];
  let cleaned = false;
  let name = "";
  let live: UploadMetadata;
  let waits = 0;
  let uploads = 0;
  const cf: Parameters<typeof rehearse>[0] = {
    async scriptExists(t, n) {
      expect(t).toEqual({ kind: "namespace", ns: "oa-staging" });
      expect(n).toMatch(/^oa-s-spike-do-[a-f0-9-]{36}$/);
      name ||= n;
      expect(n).toBe(name);
      return exists;
    },
    async assetsUpload() {
      return { jwt: String(++uploads) };
    },
    async scriptUpload(_t, n, meta, mods) {
      expect(n).toBe(name);
      const src = new TextDecoder().decode(mods[0].bytes);
      expect(src.includes("class Proof")).toBe(puts.length > 0);
      expect(src.includes("INSERT OR IGNORE")).toBe(!puts.length);
      puts.push(meta);
      exists = true;
      if (meta.migrations?.old_tag === "__oa_probe__")
        throw new CfError(
          "PUT",
          "spike",
          412,
          `expected tag is '${puts.length === 2 ? "v1" : (options.tag ?? "v2")}'`,
        );
      live = meta;
    },
    async scriptSettings() {
      return { bindings: live.bindings };
    },
    async scriptDelete(_t, n) {
      expect(n).toBe(name);
      if (options.dirty) throw new Error("cleanup refused");
      cleaned = true;
      exists = false;
    },
  };
  return {
    puts,
    cleaned: () => cleaned,
    waits: () => waits,
    run: (restart = true) =>
      rehearse(
        cf,
        async (n) => {
          if (live.migrations?.new_tag === "v1") return "v1:unbound:before";
          if (live.migrations || (options.lag && !waits))
            return `v1:unbound:${n}`;
          return `v1:bound:${options.lost ? "old" : n}`;
        },
        restart,
        options.lag
          ? async () => {
              waits++;
            }
          : undefined,
      ),
  };
}

it.each([false, true])(
  "rehearses the complete probe and binding shapes, restart %s",
  async (restart) => {
    const f = fixture();
    await f.run(restart);
    const [initial, probe, a] = f.puts;
    expect(initial.bindings.at(-1)?.type).toBe("secret_text");
    expect(f.puts).toHaveLength(restart ? 5 : 4);
    expect(probe.migrations).toEqual({
      old_tag: "__oa_probe__",
      new_tag: "v2",
      steps: [
        { new_sqlite_classes: ["Base"] },
        { new_sqlite_classes: ["Proof"] },
      ],
    });
    if (restart) expect(f.puts[3]).toEqual(probe);
    expect(a.bindings.map((b) => b.name)).toEqual(["ASSETS", "BASE"]);
    expect(a.migrations?.old_tag).toBe("v1");
    const b = f.puts.at(-1)!;
    expect(b.bindings.map((b) => b.name)).toEqual(["ASSETS", "BASE", "PROOF"]);
    expect(b.migrations).toBeUndefined();
    expect(b.keep_assets).toBe(restart ? undefined : true);
    expect(b.assets.jwt).toBe(restart ? "3" : undefined);
    expect(probe.bindings).toEqual(b.bindings);
    for (const p of f.puts.slice(1))
      expect(p.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(f.cleaned()).toBe(true);
  },
);
it("never binds on a foreign tag", async () => {
  const f = fixture({ tag: "v3" });
  await expect(f.run()).rejects.toThrow(
    "could not prove v2 from expected tag is 'v3'",
  );
  expect(f.puts).toHaveLength(4);
  expect(f.cleaned()).toBe(true);
});
it("rejects losing the asset between uploads", async () => {
  const f = fixture({ lost: true });
  await expect(f.run()).rejects.toThrow("missing asset");
  expect(f.cleaned()).toBe(true);
});
it("preserves both failures", async () => {
  const f = fixture({ lost: true, dirty: true });
  await expect(f.run()).rejects.toMatchObject({
    errors: [
      expect.objectContaining({
        message: expect.stringContaining("missing asset"),
      }),
      expect.objectContaining({ message: "cleanup refused" }),
    ],
  });
});
it("waits for a fresh dispatch without replaying uploads", async () => {
  const f = fixture({ lag: true });
  await f.run();
  expect(f.waits()).toBe(1);
  expect(f.puts).toHaveLength(5);
});
