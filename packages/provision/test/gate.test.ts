// The release gate and catalog (design v7 5.2 step 4, 5.4, 2.6 releases()):
// signed records per variant, the signed floor, latest installable, and the
// job codes each refusal carries. The release key is the fixtures' (gates
// mocked); the bucket is in memory, read through r2BindingReleaseReader.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  bucketPublishedAt,
  bucketVersions,
  CATALOG_CONCURRENCY,
  CATALOG_INDEX_KEY,
  CATALOG_INDEX_MAX_BYTES,
  encodeCatalogIndex,
  releaseCatalog,
  releaseGate,
  updateCatalogIndex,
} from "../src/gate.js";
import { ProvisionRefused } from "../src/jobs.js";
import {
  FLOOR_KEY,
  RECORD_FILE,
  r2BindingReleaseReader,
  releaseKey,
} from "../src/publish.js";
import {
  enc,
  floorOf,
  OTHER_SIGNER,
  releaseFixtures,
  signFloor,
  signRecord,
  TEST_PUBKEY,
} from "./fixtures/release.js";
import { MemoryR2, seedRelease } from "./r2-memory.js";

vi.mock("../src/internal/gates.js", async (orig) => ({
  ...(await orig<typeof import("../src/internal/gates.js")>()),
  get RELEASE_PUBKEY() {
    return { staging: TEST_PUBKEY, prod: TEST_PUBKEY };
  },
  FLOOR_MIN_SEQ: { staging: 1, prod: 1 },
}));

const ROOT = new URL("../../../", import.meta.url);
const FIX = releaseFixtures({
  template: new Uint8Array(
    readFileSync(new URL("apps/server/wrangler.template.jsonc", ROOT)),
  ),
  migrations: readdirSync(new URL("apps/server/migrations/", ROOT))
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({
      name,
      bytes: new Uint8Array(
        readFileSync(new URL(`apps/server/migrations/${name}`, ROOT)),
      ),
    })),
});

async function bucket(
  seed: [string, "release" | "redline", number?][],
  o: { floor?: unknown } = {},
) {
  const b = new MemoryR2();
  for (const [v, variant, at] of seed) {
    b.clock = () => at ?? 0;
    await seedRelease(b, FIX.makeRelease(), v, variant);
  }
  if (o.floor !== undefined) await b.put(FLOOR_KEY, JSON.stringify(o.floor));
  return { b, release: r2BindingReleaseReader(b, "staging") };
}

const code = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ProvisionRefused);
  return (e as ProvisionRefused).code;
};

describe("bucketVersions", () => {
  it("lists the stable versions under releases/, sorted; the floor object is none", async () => {
    const { b } = await bucket([
      ["0.24.0", "release"],
      ["0.23.0", "release"],
      ["0.23.0", "redline"],
    ]);
    await b.put("releases/1.0.0-rc.1/release/record.sig.json", "{}");
    expect(await bucketVersions(b)).toEqual(["0.23.0", "0.24.0"]);
  });

  it("uses catalog/index.json v2 with 0 LISTs even with 50,001 prefixes, and refuses truncated buckets without a usable index (#641)", async () => {
    /** Paginated R2 bucket that enforces limit/cursor/truncated on delimitedPrefixes. */
    const makePaginated = (count: number, rawIndex?: string) => {
      const prefixes = Array.from(
        { length: count },
        (_, i) => `releases/0.${i}.0/`,
      ).sort();
      let listCalls = 0;
      let enumerated = 0;
      const indexBytes = rawIndex ? new TextEncoder().encode(rawIndex) : null;
      const b: import("../src/gate.js").R2CatalogBucket = {
        async get(key) {
          if (key === CATALOG_INDEX_KEY && indexBytes) {
            return {
              size: indexBytes.length,
              arrayBuffer: async () =>
                indexBytes.buffer.slice(
                  indexBytes.byteOffset,
                  indexBytes.byteOffset + indexBytes.length,
                ),
            };
          }
          return null;
        },
        async head() {
          return null;
        },
        async list(o) {
          listCalls++;
          const start = o.cursor ? Number(o.cursor) : 0;
          const lim = o.limit ?? 1000;
          const slice = prefixes.slice(start, start + lim);
          enumerated += slice.length;
          const next = start + slice.length;
          return {
            objects: [],
            truncated: next < prefixes.length,
            ...(next < prefixes.length ? { cursor: String(next) } : {}),
            delimitedPrefixes: slice,
          };
        },
      };
      return {
        b,
        stats: () => ({ listCalls, enumerated }),
      };
    };

    // Indexed 50,001-prefix bucket with 50,001 populated entries (both variants + numeric timestamps):
    // compact encoding stays well under CATALOG_INDEX_MAX_BYTES, 0 LISTs, 0 enumerated prefixes.
    const populated50k = Array.from({ length: 50_001 }, (_, i) => ({
      version: `0.${50_000 - i}.0`,
      publishedAt: 1_790_000_000_000 + i,
      variants: ["release", "redline"] as ("release" | "redline")[],
    }));
    const encoded50k = encodeCatalogIndex(populated50k);
    expect(encoded50k.length).toBeLessThan(2 * 1024 * 1024);
    expect(encoded50k.length).toBeLessThan(CATALOG_INDEX_MAX_BYTES);
    const idx = makePaginated(50_001, new TextDecoder().decode(encoded50k));
    const idxVersions = await bucketVersions(idx.b);
    expect(idxVersions).toHaveLength(50_001);
    expect(idxVersions[0]).toBe("0.0.0");
    expect(idxVersions.at(-1)).toBe("0.50000.0");
    expect(idx.stats()).toEqual({ listCalls: 0, enumerated: 0 });

    // Unindexed 501-prefix bucket (non-truncated): 1 LIST, 501 enumerated, all returned.
    const u501 = makePaginated(501);
    const v501 = await bucketVersions(u501.b);
    expect(v501).toHaveLength(501);
    expect(u501.stats()).toEqual({ listCalls: 1, enumerated: 501 });

    // Missing or corrupt index on truncated bucket (5,001 / 50,001): refuses after 1 LIST instead of returning partial page.
    for (const [count, raw] of [
      [5_001, undefined],
      [50_001, undefined],
      [5_001, "{corrupt"],
    ] as const) {
      const u = makePaginated(count, raw);
      await expect(bucketVersions(u.b)).rejects.toThrow(
        /release catalog index missing or invalid/,
      );
      expect(u.stats()).toEqual({ listCalls: 1, enumerated: 1000 });
    }
  });

  it("updateCatalogIndex bootstraps all 1,501+ paginated prefixes, verifies signed records (dropping recordless), and recovers after a failed write (#641)", async () => {
    let stored: { bytes: Uint8Array; etag: string } | null = null;
    let seq = 0;
    let failNextPut = false;
    const source = FIX.makeRelease();
    const rec1999 = new TextEncoder().encode(
      JSON.stringify(await source.record("1.999.0", "release")),
    );
    const rec0000 = new TextEncoder().encode(
      JSON.stringify(await source.record("0.0.0", "release")),
    );
    // 1,501 existing prefixes in S3 lexical order: 1,499 recordless + 2 verified (0.0.0 on page 1, 1.999.0 on page 2).
    const allPrefixes = [
      ...Array.from({ length: 1_500 }, (_, i) => `releases/0.${i}.0/`),
      "releases/1.999.0/",
    ].sort();
    let listPages = 0;
    const r2 = {
      env: "staging" as const,
      bucket: "oa-s-releases",
      async get(key: string) {
        if (key === CATALOG_INDEX_KEY) return stored;
        if (key === releaseKey("1.999.0", "release", RECORD_FILE))
          return { bytes: rec1999, etag: "r1", uploaded: 1999 };
        if (key === releaseKey("0.0.0", "release", RECORD_FILE))
          return { bytes: rec0000, etag: "r0", uploaded: 100 };
        return null;
      },
      async head(key: string) {
        if (key === releaseKey("2.0.0", "release", RECORD_FILE))
          return { size: 10, etag: "h200", uploaded: 1_790_000_002_000 };
        if (key === releaseKey("2.0.1", "release", RECORD_FILE))
          return { size: 10, etag: "h201r", uploaded: 1_790_000_005_000 };
        if (key === releaseKey("2.0.1", "redline", RECORD_FILE))
          return { size: 10, etag: "h201d", uploaded: 1_790_000_001_000 };
        return null;
      },
      async put(
        key: string,
        bytes: Uint8Array,
        cond: { ifNoneMatch?: string; ifMatch?: string },
      ) {
        expect(key).toBe(CATALOG_INDEX_KEY);
        if (failNextPut) {
          failNextPut = false;
          throw Object.assign(new Error("transient 500"), { status: 500 });
        }
        if (cond.ifNoneMatch === "*" && stored !== null) {
          throw Object.assign(new Error("412"), { status: 412 });
        }
        if (cond.ifMatch !== undefined && stored?.etag !== cond.ifMatch) {
          throw Object.assign(new Error("412"), { status: 412 });
        }
        stored = { bytes: bytes.slice(), etag: `e${++seq}` };
        return { etag: stored.etag };
      },
      async listPrefixes(_prefix: string, cursor?: string) {
        listPages++;
        const start = cursor ? Number(cursor) : 0;
        const slice = allPrefixes.slice(start, start + 1000);
        const next = start + slice.length;
        return {
          prefixes: slice,
          truncated: next < allPrefixes.length,
          ...(next < allPrefixes.length ? { nextCursor: String(next) } : {}),
        };
      },
      async deleteProbe() {},
      async deleteStaged() {},
    };
    // 1. Bootstrap across 2 pages keeps ONLY verified releases (1.999.0 + 0.0.0) + new 2.0.0 (using record HEAD time); drops 1,499 recordless prefixes.
    const r1 = await updateCatalogIndex({
      r2,
      env: "staging",
      version: "2.0.0",
      variants: ["release"],
    });
    expect(listPages).toBe(2);
    expect(r1.updated).toBe(true);
    expect(r1.entries).toEqual([
      {
        version: "2.0.0",
        publishedAt: 1_790_000_002_000,
        variants: ["release"],
      },
      { version: "1.999.0", publishedAt: 1999, variants: ["release"] },
      { version: "0.0.0", publishedAt: 100, variants: ["release"] },
    ]);

    // 2. Subsequent publish uses 0 listPages; failed write throws and leaves index intact.
    failNextPut = true;
    await expect(
      updateCatalogIndex({
        r2,
        env: "staging",
        version: "2.0.1",
        variants: ["release", "redline"],
      }),
    ).rejects.toThrow(/transient 500/);
    expect(listPages).toBe(2);

    // 3. Delayed idempotent publish retry recovers and stores the earliest record upload time (matching keyed lookup, never Date.now()).
    const r2Res = await updateCatalogIndex({
      r2,
      env: "staging",
      version: "2.0.1",
      variants: ["release", "redline"],
    });
    expect(r2Res.updated).toBe(true);
    expect(r2Res.entries[0]).toEqual({
      version: "2.0.1",
      publishedAt: 1_790_000_001_000,
      variants: ["release", "redline"],
    });
    expect(listPages).toBe(2);

    // 4. Re-running when already indexed is a no-op.
    const r3 = await updateCatalogIndex({
      r2,
      env: "staging",
      version: "2.0.1",
      variants: ["release", "redline"],
    });
    expect(r3.updated).toBe(false);
  });
});

describe("releaseGate (5.2 step 4)", () => {
  it("a version given: its variant's record and the floor; redline iff testHooks", async () => {
    const { b, release } = await bucket([
      ["0.23.0", "release"],
      ["0.23.0", "redline"],
    ]);
    const versions = () => bucketVersions(b);
    expect(
      await releaseGate({
        release,
        env: "staging",
        version: "0.23.0",
        testHooks: false,
        versions,
      }),
    ).toEqual({ version: "0.23.0", bundle: "release" });
    expect(
      await releaseGate({
        release,
        env: "staging",
        version: "0.23.0",
        testHooks: true,
        versions,
      }),
    ).toEqual({ version: "0.23.0", bundle: "redline" });
  });

  it("no version: the newest installable with the variant", async () => {
    const { b, release } = await bucket([
      ["0.23.0", "release"],
      ["0.24.0", "redline"],
      ["0.22.0", "release"],
    ]);
    const versions = () => bucketVersions(b);
    expect(
      await releaseGate({
        release,
        env: "staging",
        version: null,
        testHooks: false,
        versions,
      }),
    ).toEqual({ version: "0.23.0", bundle: "release" });
    expect(
      await releaseGate({
        release,
        env: "staging",
        version: null,
        testHooks: true,
        versions,
      }),
    ).toEqual({ version: "0.24.0", bundle: "redline" });
  });

  it("no version skips a revoked or below-floor version", async () => {
    const { b, release } = await bucket(
      [
        ["0.23.0", "release"],
        ["0.24.0", "release"],
        ["0.0.9", "release"],
      ],
      { floor: signFloor(floorOf({ revoked: ["0.24.0"] })) },
    );
    expect(
      await releaseGate({
        release,
        env: "staging",
        version: null,
        testHooks: false,
        versions: () => bucketVersions(b),
      }),
    ).toEqual({ version: "0.23.0", bundle: "release" });
  });

  it("release_not_published: no record of the variant, or nothing installable", async () => {
    const { b, release } = await bucket([["0.23.0", "release"]]);
    const versions = () => bucketVersions(b);
    expect(
      await code(
        releaseGate({
          release,
          env: "staging",
          version: "0.23.0",
          testHooks: true,
          versions,
        }),
      ),
    ).toBe("release_not_published");
    expect(
      await code(
        releaseGate({
          release,
          env: "staging",
          version: "0.30.0",
          testHooks: false,
          versions,
        }),
      ),
    ).toBe("release_not_published");
    expect(
      await code(
        releaseGate({
          release,
          env: "staging",
          version: null,
          testHooks: true,
          versions,
        }),
      ),
    ).toBe("release_not_published");
    expect(
      await code(
        releaseGate({
          release,
          env: "staging",
          version: "1.0.0-rc.1",
          testHooks: false,
          versions,
        }),
      ),
    ).toBe("release_not_published");
  });

  it("release_unverified: another key's signature, a floor refusal, no floor", async () => {
    const { b, release } = await bucket([["0.23.0", "release"]]);
    const versions = () => bucketVersions(b);
    await b.put(
      "releases/0.24.0/release/record.sig.json",
      JSON.stringify(
        signRecord(FIX.recordOf("release", "0.24.0"), OTHER_SIGNER.privateKey),
      ),
    );
    expect(
      await code(
        releaseGate({
          release,
          env: "staging",
          version: "0.24.0",
          testHooks: false,
          versions,
        }),
      ),
    ).toBe("release_unverified");
    // The record is another env's.
    await b.put(
      "releases/0.25.0/release/record.sig.json",
      JSON.stringify(
        signRecord(FIX.recordOf("release", "0.25.0", { env: "prod" })),
      ),
    );
    expect(
      await code(
        releaseGate({
          release,
          env: "staging",
          version: "0.25.0",
          testHooks: false,
          versions,
        }),
      ),
    ).toBe("release_unverified");
    await b.put(
      FLOOR_KEY,
      JSON.stringify(signFloor(floorOf({ revoked: ["0.23.0"] }))),
    );
    expect(
      await code(
        releaseGate({
          release,
          env: "staging",
          version: "0.23.0",
          testHooks: false,
          versions,
        }),
      ),
    ).toBe("release_unverified");
    b.objects.delete(FLOOR_KEY);
    expect(
      await code(
        releaseGate({
          release,
          env: "staging",
          version: "0.23.0",
          testHooks: false,
          versions,
        }),
      ),
    ).toBe("release_unverified");
  });

  it("above: downgrade_refused at or below it", async () => {
    const { b, release } = await bucket([
      ["0.23.0", "release"],
      ["0.24.0", "release"],
    ]);
    const versions = () => bucketVersions(b);
    for (const v of ["0.23.0", "0.22.0"])
      expect(
        await code(
          releaseGate({
            release,
            env: "staging",
            version: v,
            testHooks: false,
            versions,
            above: "0.23.0",
          }),
        ),
      ).toBe("downgrade_refused");
    expect(
      await releaseGate({
        release,
        env: "staging",
        version: "0.24.0",
        testHooks: false,
        versions,
        above: "0.23.0",
      }),
    ).toEqual({ version: "0.24.0", bundle: "release" });
  });
});

describe("releaseCatalog (2.6 releases())", () => {
  it("newest first: verified variants, installable under the floor, one latest, publish times", async () => {
    const { b, release } = await bucket(
      [
        ["0.23.0", "release", 1000],
        ["0.23.0", "redline", 900],
        ["0.24.0", "release", 2000],
        ["0.25.0", "redline", 3000],
        ["0.0.9", "release", 10],
      ],
      { floor: signFloor(floorOf({ revoked: ["0.24.0"] })) },
    );
    await b.put("releases/0.26.0/release/record.sig.json", enc("not json"));
    const cat = await releaseCatalog({
      release,
      env: "staging",
      versions: await bucketVersions(b),
      publishedAt: bucketPublishedAt(b),
    });
    expect(cat).toEqual([
      {
        version: "0.25.0",
        publishedAt: 3000,
        variants: ["redline"],
        installable: true,
        latest: false,
      },
      {
        version: "0.24.0",
        publishedAt: 2000,
        variants: ["release"],
        installable: false,
        latest: false,
      },
      {
        version: "0.23.0",
        publishedAt: 900,
        variants: ["release", "redline"],
        installable: true,
        latest: true,
      },
      {
        version: "0.0.9",
        publishedAt: 10,
        variants: ["release"],
        installable: false,
        latest: false,
      },
    ]);
  });

  it("reads per call: the floor, then 2 record gets and 2 metadata reads a version (#1029)", async () => {
    const { b, release } = await bucket([
      ["0.23.0", "release"],
      ["0.24.0", "release"],
      ["0.25.0", "release"],
    ]);
    const versions = await bucketVersions(b);
    b.reads.length = 0;
    await releaseCatalog({
      release,
      env: "staging",
      versions,
      publishedAt: bucketPublishedAt(b),
    });
    expect(b.reads.filter((k) => k.startsWith("get ")).length).toBe(1 + 3 * 2);
    expect(b.reads.filter((k) => k.startsWith("head ")).length).toBe(3 * 2);
  });

  it(`at most ${CATALOG_CONCURRENCY} versions are read at once, newest first`, async () => {
    const seed = Array.from(
      { length: 12 },
      (_, i) => [`0.${30 + i}.0`, "release"] as [string, "release"],
    );
    const { b, release } = await bucket(seed);
    b.delayMs = 2;
    const cat = await releaseCatalog({
      release,
      env: "staging",
      versions: await bucketVersions(b),
    });
    expect(b.maxInFlight).toBe(CATALOG_CONCURRENCY);
    expect(cat.map((r) => r.version)).toEqual(seed.map(([v]) => v).reverse());
    expect(cat.filter((r) => r.latest).map((r) => r.version)).toEqual([
      "0.41.0",
    ]);
  });

  it("only: that version alone, read alone; below the floor or revoked is listed, not installable; unknown is []", async () => {
    const { b, release } = await bucket(
      [
        ["0.0.9", "release"],
        ["0.23.0", "release"],
        ["0.23.0", "redline"],
        ["0.24.0", "release"],
      ],
      { floor: signFloor(floorOf({ revoked: ["0.24.0"] })) },
    );
    const versions = await bucketVersions(b);
    const one = (only: string) =>
      releaseCatalog({
        release,
        env: "staging",
        versions,
        publishedAt: bucketPublishedAt(b),
        only,
      });
    b.reads.length = 0;
    expect(await one("0.23.0")).toEqual([
      {
        version: "0.23.0",
        publishedAt: 0,
        variants: ["release", "redline"],
        installable: true,
        latest: false,
      },
    ]);
    expect(
      b.reads.every((k) => k.includes("0.23.0") || k.includes("floor")),
    ).toBe(true);
    expect(b.reads.filter((k) => k.startsWith("get ")).length).toBe(1 + 2);
    for (const v of ["0.0.9", "0.24.0"])
      expect(await one(v)).toEqual([
        {
          version: v,
          publishedAt: 0,
          variants: ["release"],
          installable: false,
          latest: false,
        },
      ]);
    b.reads.length = 0;
    expect(await one("0.30.0")).toEqual([]);
    // Not in the bucket's versions: nothing but the floor is read.
    expect(b.reads.filter((k) => !k.includes("floor"))).toEqual([]);
  });

  it("no floor: nothing is installable", async () => {
    const { b, release } = await bucket([["0.23.0", "release"]]);
    b.objects.delete(FLOOR_KEY);
    const cat = await releaseCatalog({
      release,
      env: "staging",
      versions: await bucketVersions(b),
    });
    expect(cat).toEqual([
      {
        version: "0.23.0",
        publishedAt: null,
        variants: ["release"],
        installable: false,
        latest: false,
      },
    ]);
  });

  it("bounds R2 reads to the newest 50 versions by default, while only still reads older versions (#641)", async () => {
    const seed = Array.from(
      { length: 60 },
      (_, i) => [`0.${100 + i}.0`, "release"] as [string, "release"],
    );
    const { b, release } = await bucket(seed);
    const versions = await bucketVersions(b);
    b.reads.length = 0;
    const cat = await releaseCatalog({
      release,
      env: "staging",
      versions,
      publishedAt: bucketPublishedAt(b),
    });
    expect(cat).toHaveLength(50);
    expect(cat[0]?.version).toBe("0.159.0");
    expect(cat[0]?.latest).toBe(true);
    expect(cat.at(-1)?.version).toBe("0.110.0");
    // 1 floor get + 50 versions * 2 variant record gets = 101 gets; 50 * 2 heads = 100 heads.
    expect(b.reads.filter((k) => k.startsWith("get ")).length).toBe(1 + 50 * 2);
    expect(b.reads.filter((k) => k.startsWith("head ")).length).toBe(50 * 2);

    // An older version outside the top 50 is still readable via `only` in O(1).
    b.reads.length = 0;
    const old = await releaseCatalog({
      release,
      env: "staging",
      versions,
      publishedAt: bucketPublishedAt(b),
      only: "0.100.0",
    });
    expect(old.map((r) => r.version)).toEqual(["0.100.0"]);
    expect(b.reads.filter((k) => k.startsWith("get ")).length).toBe(1 + 2);
    expect(b.reads.filter((k) => k.startsWith("head ")).length).toBe(2);
  });

  it("newest prefixes without signed records (even 200+) do not hide the actual latest installable release (#641)", async () => {
    const { b, release } = await bucket([
      ["0.100.0", "release"],
      ["0.101.0", "release"],
    ]);
    // 200 newer prefixes with staged files only (no record.sig.json) ahead of #201 (0.101.0).
    for (let i = 0; i < 200; i++) {
      await b.put(`releases/0.${200 + i}.0/release/welcome/welcome.md`, "hi");
    }
    const cat = await releaseCatalog({
      release,
      env: "staging",
      versions: await bucketVersions(b),
      publishedAt: bucketPublishedAt(b),
    });
    expect(cat.map((r) => ({ v: r.version, latest: r.latest }))).toEqual([
      { v: "0.101.0", latest: true },
      { v: "0.100.0", latest: false },
    ]);
  });

  it("50 verified redline-only or revoked releases still surface the actual latest installable release (#641)", async () => {
    // Case A: 50 newest verified redline-only releases ahead of installable 0.100.0.
    const redlineOnly: [string, "release" | "redline"][] = [
      ["0.100.0", "release"],
      ...Array.from(
        { length: 50 },
        (_, i) => [`0.${200 + i}.0`, "redline"] as [string, "redline"],
      ),
    ];
    const a = await bucket(redlineOnly);
    const catA = await releaseCatalog({
      release: a.release,
      env: "staging",
      versions: await bucketVersions(a.b),
      publishedAt: bucketPublishedAt(a.b),
    });
    expect(catA.find((r) => r.latest)?.version).toBe("0.100.0");

    // Case B: 50 newest verified revoked releases ahead of installable 0.100.0.
    const revokedVersions = Array.from(
      { length: 50 },
      (_, i) => `0.${200 + i}.0`,
    );
    const revokedSeed: [string, "release" | "redline"][] = [
      ["0.100.0", "release"],
      ...revokedVersions.map((v) => [v, "release"] as [string, "release"]),
    ];
    const b = await bucket(revokedSeed, {
      floor: signFloor(floorOf({ revoked: revokedVersions })),
    });
    const catB = await releaseCatalog({
      release: b.release,
      env: "staging",
      versions: await bucketVersions(b.b),
      publishedAt: bucketPublishedAt(b.b),
    });
    expect(catB.find((r) => r.latest)?.version).toBe("0.100.0");
  });
});
