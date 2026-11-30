// ProvisionerRpc's module functions (design v7 2.6): the release catalog of
// RELEASES, siteverify with the env widget's secret (or Turnstile's test
// secret for a staging test user only), and the token's status. No answer
// carries a token or secret.
import {
  CATALOG_INDEX_KEY,
  encodeCatalogIndex,
  FLOOR_KEY,
  RECORD_FILE,
  releaseKey,
} from "@oa/provision";
import { ReleaseSchema, TokenStatusSchema } from "@oa/provisioning-contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_PUBKEY } from "../../../../packages/provision/test/fixtures/release.js";
import {
  listReleases,
  provisionTokenStatus,
  verifyTurnstileToken,
} from "../../src/rpc.js";
import {
  clearTurnstilePairs,
  TURNSTILE_PAIR_TTL_MS,
} from "../../src/turnstile.js";
import { FIX, NOW, TS, V1, V2, type World, world } from "./world.js";

vi.mock(
  "../../../../packages/provision/src/internal/gates.js",
  async (orig) => ({
    ...(await orig<
      typeof import("../../../../packages/provision/src/internal/gates.js")
    >()),
    get RELEASE_PUBKEY() {
      return { staging: TEST_PUBKEY, prod: TEST_PUBKEY };
    },
  }),
);

const TEST_SECRET = "1x0000000000000000000000000000000AA";

let w: World;
beforeEach(async () => {
  w = await world();
  clearTurnstilePairs();
});

/** fake-cf, with siteverify answered by `answer` (it sees the form). */
function withSiteverify(answer: (f: FormData) => unknown) {
  const forms: FormData[] = [];
  const io = {
    ...w.ctx.io,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input));
      if (u.hostname === "challenges.cloudflare.com") {
        const f = init?.body as FormData;
        forms.push(f);
        return Response.json(answer(f));
      }
      return w.fake.fetch(input, init);
    }) as typeof fetch,
  };
  return { io, forms };
}

const input = (
  o: Partial<Parameters<typeof verifyTurnstileToken>[1]> = {},
) => ({
  token: "tok",
  remoteIp: "192.0.2.1",
  action: "signup" as const,
  hostname: "signup.open-artifacts-staging.app",
  testUser: false,
  ...o,
});

describe("releases()", () => {
  it("the catalog of RELEASES: verified variants, installable, one latest", async () => {
    const r = await listReleases(w.env);
    expect(r.map((x) => ReleaseSchema.parse(x))).toEqual([
      {
        version: V2,
        publishedAt: 0,
        variants: ["release", "redline"],
        installable: true,
        latest: true,
      },
      {
        version: V1,
        publishedAt: 0,
        variants: ["release", "redline"],
        installable: true,
        latest: false,
      },
    ]);
  });

  it("reads only the signed floor and target keys among 512 other releases", async () => {
    const source = FIX.makeRelease();
    for (let i = 0; i < 512; i++) {
      const version = `1.0.${i}`;
      await w.r2.put(
        releaseKey(version, "release", RECORD_FILE),
        JSON.stringify(await source.record(version, "release")),
      );
    }
    w.r2.reads.length = 0;
    expect(await listReleases(w.env, { version: V2 })).toMatchObject([
      { version: V2, installable: true, variants: ["release", "redline"] },
    ]);
    const release = releaseKey(V2, "release", RECORD_FILE);
    const redline = releaseKey(V2, "redline", RECORD_FILE);
    expect([...w.r2.reads].sort()).toEqual(
      [
        `get ${FLOOR_KEY}`,
        `get ${release}`,
        `get ${redline}`,
        `head ${release}`,
        `head ${redline}`,
      ].sort(),
    );
  });

  it("{ version }: exactly that release; an unknown version is [] (#1029)", async () => {
    w.r2.reads.length = 0;
    expect(await listReleases(w.env, { version: V1 })).toEqual([
      {
        version: V1,
        publishedAt: 0,
        variants: ["release", "redline"],
        installable: true,
        latest: false,
      },
    ]);
    expect(w.r2.reads.filter((read) => read.startsWith("list "))).toEqual([]);
    expect(await listReleases(w.env, { version: "99.0.0" })).toEqual([]);
    w.r2.reads.length = 0;
    expect(await listReleases(w.env, { version: "../floor" })).toEqual([]);
    expect(w.r2.reads).toEqual([]);
  });

  it("RPC listReleases: indexed 50,001-prefix bucket uses <=2 total R2 ops (0 LISTs, 0 record GETs, 0 HEADs) and surfaces older latest; missing/corrupt index on truncated bucket refuses (#641)", async () => {
    const wrapPaginated = (extraPrefixCount: number) => {
      const extra = Array.from(
        { length: extraPrefixCount },
        (_, i) => `releases/0.${1000 + i}.0/`,
      );
      let listCalls = 0;
      let getCalls = 0;
      let headCalls = 0;
      let enumerated = 0;
      const proxy = {
        get: (k: string) => {
          getCalls++;
          return w.r2.get(k);
        },
        head: (k: string) => {
          headCalls++;
          return w.r2.head(k);
        },
        async list(o: {
          prefix: string;
          cursor?: string;
          limit?: number;
          delimiter?: string;
        }) {
          listCalls++;
          const base = await w.r2.list(o);
          const all = [
            ...new Set([...(base.delimitedPrefixes ?? []), ...extra]),
          ].sort();
          const start = o.cursor ? Number(o.cursor) : 0;
          const lim = o.limit ?? 1000;
          const slice = all.slice(start, start + lim);
          enumerated += slice.length;
          const next = start + slice.length;
          return {
            objects: base.objects,
            truncated: next < all.length,
            ...(next < all.length ? { cursor: String(next) } : {}),
            delimitedPrefixes: slice,
          };
        },
      };
      return {
        env: { ...w.env, RELEASES: proxy as unknown as R2Bucket },
        stats: () => ({
          listCalls,
          getCalls,
          headCalls,
          totalOps: listCalls + getCalls + headCalls,
          enumerated,
        }),
      };
    };

    // 1. Missing or corrupt index on truncated buckets (5,001 / 50,001): refuses after 1 LIST instead of serving partial page.
    for (const count of [5_001, 50_001]) {
      const p = wrapPaginated(count);
      await expect(listReleases(p.env)).rejects.toThrow(
        /release catalog index missing or invalid/,
      );
      expect(p.stats().listCalls).toBe(1);
      expect(p.stats().enumerated).toBeLessThanOrEqual(1000);
    }
    await w.r2.put(CATALOG_INDEX_KEY, "{not-valid-json");
    const pCorrupt = wrapPaginated(5_001);
    await expect(listReleases(pCorrupt.env)).rejects.toThrow(
      /release catalog index missing or invalid/,
    );
    expect(pCorrupt.stats().listCalls).toBe(1);

    // 2. Populated 50,001-entry compact v2 index (50 newest redline-only + V2 & V1 + 49,949 older staging entries with both variants and numeric timestamps):
    //    TOTAL R2 OPS = 2 (1 index GET + 1 floor GET; 0 LISTs, 0 record GETs, 0 HEADs),
    //    and V2 is STILL surfaced as latest installable under the current floor!
    const redlineOnlyNewest = Array.from({ length: 50 }, (_, i) => ({
      version: `9.${100 + i}.0`,
      publishedAt: 1_790_000_050_000 + i,
      variants: ["redline"] as ("release" | "redline")[],
    })).reverse();
    const olderPopulated = Array.from({ length: 49_949 }, (_, i) => ({
      version: `0.0.${49_949 - i}`,
      publishedAt: 1_780_000_000_000 + i,
      variants: ["release", "redline"] as ("release" | "redline")[],
    }));
    const indexBytes = encodeCatalogIndex([
      ...redlineOnlyNewest,
      { version: V2, publishedAt: 0, variants: ["release", "redline"] },
      { version: V1, publishedAt: 0, variants: ["release", "redline"] },
      ...olderPopulated,
    ]);
    await w.r2.put(CATALOG_INDEX_KEY, indexBytes);
    const pIdx = wrapPaginated(50_001);
    const res = await listReleases(pIdx.env);
    expect(pIdx.stats()).toEqual({
      listCalls: 0,
      getCalls: 2,
      headCalls: 0,
      totalOps: 2,
      enumerated: 0,
    });
    expect(res.find((r) => r.latest)).toEqual({
      version: V2,
      publishedAt: 0,
      variants: ["release", "redline"],
      installable: true,
      latest: true,
    });

    // 3. Direct lookup for older version still works with 0 LISTs and agrees on publishedAt with the default catalog.
    const pOld = wrapPaginated(50_001);
    const old = await listReleases(pOld.env, { version: V2 });
    expect(pOld.stats().listCalls).toBe(0);
    expect(pOld.stats().enumerated).toBe(0);
    expect(old[0]?.publishedAt).toBe(
      res.find((r) => r.version === V2)?.publishedAt,
    );
  });
});

describe("verifyTurnstile()", () => {
  it("checks the token with the env widget's secret, its action and hostname", async () => {
    const { io, forms } = withSiteverify(() => ({
      success: true,
      action: "signup",
      hostname: "signup.open-artifacts-staging.app",
    }));
    expect(await verifyTurnstileToken(w.env, input(), io)).toEqual({
      ok: true,
    });
    expect(forms[0]?.get("secret")).toBe(TS.secret);
    expect(forms[0]?.get("response")).toBe("tok");
    expect(forms[0]?.get("remoteip")).toBe("192.0.2.1");
    // Another hostname or action in the answer is a refusal.
    const other = withSiteverify(() => ({
      success: true,
      action: "signup",
      hostname: "evil.example",
    }));
    expect(await verifyTurnstileToken(w.env, input(), other.io)).toEqual({
      ok: false,
    });
    const no = withSiteverify(() => ({ success: false }));
    expect(await verifyTurnstileToken(w.env, input(), no.io)).toEqual({
      ok: false,
    });
  });

  it("the widget pair is read once per TURNSTILE_PAIR_TTL_MS, not per request (2.6)", async () => {
    const { io } = withSiteverify(() => ({
      success: true,
      action: "signup",
      hostname: "signup.open-artifacts-staging.app",
    }));
    let widgetCalls = 0;
    const counted = {
      ...io,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input instanceof Request ? input.url : input);
        if (u.includes("/challenges/widgets")) widgetCalls++;
        return io.fetch(input, init);
      }) as typeof fetch,
    };
    for (let i = 0; i < 3; i++)
      expect(await verifyTurnstileToken(w.env, input(), counted)).toEqual({
        ok: true,
      });
    expect(widgetCalls).toBe(2);
    w.clock.t += TURNSTILE_PAIR_TTL_MS;
    await verifyTurnstileToken(w.env, input(), counted);
    expect(widgetCalls).toBe(4);
  });

  it("testUser on staging uses the always-pass test secret; on prod it is ignored", async () => {
    const { io, forms } = withSiteverify(() => ({
      success: true,
      hostname: "example.com",
    }));
    expect(
      await verifyTurnstileToken(w.env, input({ testUser: true }), io),
    ).toEqual({ ok: true });
    expect(forms[0]?.get("secret")).toBe(TEST_SECRET);
    const prod = { ...w.env, OA_ENV: "prod" };
    const p = withSiteverify(() => ({
      success: true,
      hostname: "example.com",
    }));
    // prod has no widget on this fake account: refused before any siteverify.
    await expect(
      verifyTurnstileToken(prod, input({ testUser: true }), p.io),
    ).rejects.toThrow();
    expect(p.forms).toHaveLength(0);
  });

  it("a malformed input is refused with no call", async () => {
    const { io, forms } = withSiteverify(() => ({ success: true }));
    for (const bad of [
      input({ token: "" }),
      input({ token: "x".repeat(2049) }),
      input({ action: "login" as never }),
      input({ hostname: "not a host" }),
      input({ remoteIp: "a b" }),
    ])
      expect(await verifyTurnstileToken(w.env, bad, io)).toEqual({ ok: false });
    expect(forms).toHaveLength(0);
  });
});

describe("tokenStatus()", () => {
  const DAY = 86_400_000;
  it("active, expiring within 30 days, or invalid; never a token field", async () => {
    w.fake.tokenInfo = {
      ...w.fake.tokenInfo,
      expires_on: new Date(NOW + 200 * DAY).toISOString(),
    };
    const a = await provisionTokenStatus(w.env, w.ctx.io);
    expect(TokenStatusSchema.parse(a)).toEqual({
      status: "active",
      expiresAt: NOW + 200 * DAY,
      daysLeft: 200,
    });
    w.fake.tokenInfo = {
      ...w.fake.tokenInfo,
      expires_on: new Date(NOW + 30 * DAY).toISOString(),
    };
    expect((await provisionTokenStatus(w.env, w.ctx.io)).status).toBe(
      "expiring",
    );
    w.fake.tokenInfo = { ...w.fake.tokenInfo, status: "disabled" };
    expect(await provisionTokenStatus(w.env, w.ctx.io)).toEqual({
      status: "invalid",
      expiresAt: null,
      daysLeft: null,
    });
    w.fake.tokenInfo = {
      ...w.fake.tokenInfo,
      status: "active",
      expires_on: undefined,
    };
    expect((await provisionTokenStatus(w.env, w.ctx.io)).status).toBe(
      "invalid",
    );
    expect(JSON.stringify(a)).not.toContain(w.fake.token);
  });

  it("a refused token is invalid; a 5xx throws (the API keeps its cached answer)", async () => {
    w.fake.inject((_m, p) => p.endsWith("/user/tokens/verify"), {
      status: 401,
    });
    expect((await provisionTokenStatus(w.env, w.ctx.io)).status).toBe(
      "invalid",
    );
    w.fake.inject((_m, p) => p.endsWith("/user/tokens/verify"), {
      status: 503,
      times: 10,
    });
    await expect(provisionTokenStatus(w.env, w.ctx.io)).rejects.toThrow(
      "internal",
    );
  });
});
