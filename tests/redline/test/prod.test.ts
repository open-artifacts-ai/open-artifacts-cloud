import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import {
  bundleSha256,
  CfError,
  canonicalJson,
  cfClient,
  cleanPartialRelease,
  parseTemplate,
  platformNames,
  probeR2Conditionals,
  r2S3Client,
  sha256Hex,
  TEST_HOOKS_DEFINE,
} from "@oa/provision";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InfraError, LIVE_TEST_TIMEOUT_MS } from "../src/fetch-timeout.ts";
import { takeFileNotes } from "../src/notes.ts";
import { AUDIENCES, MINTED_FILE, writeSecretFile } from "../src/oidc.ts";
import {
  CF_429_MAX_WAIT_MS,
  CF_429_MIN_WAIT_MS,
  cfApiFetch,
  forEachLimit,
  guardProdClean,
  HOOK_SQL_MARKERS,
  PROD_CLEAN_CODES,
  PROD_CLEAN_CONCURRENCY,
  PROD_CLEAN_GUARD_TIMEOUT_MS,
  PROD_CLEAN_RECENT_RELEASES,
  PROD_CLEAN_SAMPLE_SHARDS,
  ProdDirty,
  prodClean,
  releaseSampleShard,
  retryAfterMs,
} from "../src/prod.ts";
import {
  buildReport,
  gatePasses,
  levelOf,
  NO_PROD_REASON,
  PRE_PROD_GUARD,
  PRE_PROD_GUARD_REASON,
} from "../src/report.ts";
import {
  PROD_INVENTORY_OIDC_FILE,
  parseTargets,
  prodInventoryBearer,
} from "../src/targets.ts";
import { type Fake, fakeServer, json, secretDir } from "./fake.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const ACCT = "0123456789abcdef0123456789abcdef";
const BUCKET = platformNames("prod").releases;
const TEMPLATE = readFileSync(
  join(ROOT, "apps/server/wrangler.template.jsonc"),
);
const sharedClasses = JSON.parse(
  readFileSync(join(ROOT, "apps/provisioner/shared/wrangler.jsonc"), "utf8"),
).env.prod.durable_objects.bindings as { name: string; class_name: string }[];
const sharedBindings = (): Record<string, unknown>[] => [
  ...sharedClasses.map((b) => ({
    ...b,
    type: "durable_object_namespace",
  })),
  {
    name: "FILES",
    type: "r2_bucket",
    bucket_name: "oa-p-shared-files",
  },
  {
    name: "TENANT_CONFIG",
    type: "service",
    service: "oa-p-provisioner",
    entrypoint: "WorkspaceWakeConfig",
  },
];
const H64 = "a".repeat(64);
const ID = "iabcdefghijk";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUB = publicKey.export({ format: "jwk" }).x as string;

const dispose: (() => unknown)[] = [];
afterEach(async () => {
  for (const d of dispose.splice(0)) await d();
});

interface World {
  /** Bucket objects by key; null = the bucket doesn't exist. */
  objects: Map<string, Uint8Array> | null;
  installs: Record<string, unknown>[];
  healthz: Record<string, unknown>;
  secretNames: string[];
  bindings: string[];
  dedicatedBindings?: Record<string, unknown>[];
  appBindings?: Record<string, unknown>[];
  dispatchBindings?: Record<string, unknown>[];
  platformTag?: string;
  appTag?: string;
  split?: "shared-app" | "scheduler";
  topologyVersion?: number;
  /** The authorization header of each /installs read. */
  inventoryAuth?: (string | undefined)[];
  /** Inventory refuses the bearer: its unknown-route plain 404 (#1016). */
  inventoryRefuses?: boolean;
  /** Inventory's raw answer to /installs (e.g. #1043's 503 schema_missing). */
  inventoryAnswer?: { status: number; body: string; type?: string };
  /** /healthz status (a paused or closed host answers 503). */
  healthzStatus?: number;
  /** The dispatch script is gone (purged): its routes answer 404. */
  scriptMissing?: boolean;
  /** Account-level shared app Worker (oa-p-shared-app) secrets & bindings when deployed. */
  sharedApp?: { secretNames: string[]; bindings: string[] };
  /** Per-host /healthz overrides (keyed by appHost) when testing multiple installs. */
  healthzByHost?: Record<string, Record<string, unknown>>;
  /** Paths requested, in order. */
  seen?: string[];
  /** Full URLs requested through the injected fetch, in order. */
  urls?: string[];
  /** How many /installs reads get no answer at all (held open) first. */
  inventoryStalls?: number;
}

function signedRecord(o: {
  version: string;
  variant?: string;
  define?: boolean;
  sha256: string;
  key?: typeof privateKey;
}) {
  const record = canonicalJson({
    assets: [],
    defines: { [TEST_HOOKS_DEFINE]: o.define ?? false },
    env: "prod",
    migrationsSha256: H64,
    sha256: o.sha256,
    templateSha256: sha256Hex(TEMPLATE),
    variant: o.variant ?? "release",
    version: o.version,
    welcomeSha256: H64,
  });
  const signature = sign(
    null,
    Buffer.from(`oa-release-v1\nprod\n${record}`),
    o.key ?? privateKey,
  ).toString("base64url");
  return new TextEncoder().encode(JSON.stringify({ record, signature }));
}

function signedFloor(
  o: {
    env?: string;
    seq?: number;
    minVersion?: string;
    revoked?: string[];
    key?: typeof privateKey;
  } = {},
) {
  const env = o.env ?? "prod";
  const record = canonicalJson({
    env,
    minVersion: o.minVersion ?? "0.1.0",
    revoked: o.revoked ?? [],
    seq: o.seq ?? 1,
  });
  const signature = sign(
    null,
    Buffer.from(`oa-release-floor-v1\n${env}\n${record}`),
    o.key ?? privateKey,
  ).toString("base64url");
  return new TextEncoder().encode(JSON.stringify({ record, signature }));
}

/** One published release: modules/index.js, the template, the signed record. */
function publish(
  w: World,
  o: {
    version: string;
    variant?: string;
    js?: string;
    shaOf?: string;
    key?: typeof privateKey;
  },
) {
  const variant = o.variant ?? "release";
  const js = new TextEncoder().encode(o.js ?? "export default {};");
  const signedJs = new TextEncoder().encode(
    o.shaOf ?? o.js ?? "export default {};",
  );
  const sha = bundleSha256({
    mainModule: "index.js",
    modules: [{ name: "index.js", type: "esm", bytes: signedJs }],
  });
  const base = `releases/${o.version}/${variant}/`;
  const objs = w.objects ?? new Map();
  objs.set(`${base}modules/index.js`, js);
  objs.set(`${base}template/wrangler.template.jsonc`, TEMPLATE);
  objs.set(
    `${base}record.sig.json`,
    signedRecord({ version: o.version, variant, sha256: sha, key: o.key }),
  );
  w.objects = objs;
}

const cleanWorld = (): World => ({
  objects: new Map(),
  installs: [
    {
      id: ID,
      appHost: "acme.open-artifacts.app",
      contentHost: "acme.open-artifacts.page",
      state: "active",
      testHooks: false,
      mode: "serving",
    },
  ],
  healthz: { ok: true, installId: ID },
  secretNames: ["SESSION_SECRET"],
  bindings: ["DB"],
});

/** A fake Cloudflare API + inventory + /healthz, reached through an injected fetch. */
async function serve(w: World): Promise<{ f: Fake; fetch: typeof fetch }> {
  const r2 = `/client/v4/accounts/${ACCT}/r2/buckets/${BUCKET}/objects`;
  const held: Socket[] = [];
  dispose.push(() => {
    for (const s of held) s.destroy();
  });
  const script = `/client/v4/accounts/${ACCT}/workers/dispatch/namespaces/oa-prod/scripts/oa-p-${ID}`;
  const f = await fakeServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    w.seen = [...(w.seen ?? []), u.pathname];
    if (w.scriptMissing && u.pathname.startsWith(`${script}/`))
      return json(res, 404, { success: false, errors: [{ code: 10007 }] });
    if (u.pathname === r2) {
      if (!w.objects)
        return json(res, 404, { success: false, errors: [{ code: 10006 }] });
      const prefix = u.searchParams.get("prefix") ?? "";
      const result = [...w.objects]
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, b]) => ({ key, size: b.length, etag: "e" }));
      return json(res, 200, {
        success: true,
        result,
        result_info: { is_truncated: false },
      });
    }
    if (u.pathname.startsWith(`${r2}/`)) {
      const key = decodeURIComponent(u.pathname.slice(r2.length + 1));
      const b = w.objects?.get(key);
      if (!b) return json(res, 404, { success: false });
      return res.writeHead(200, { etag: '"e"' }).end(Buffer.from(b));
    }
    if (u.pathname === "/installs" && (w.inventoryStalls ?? 0) > 0) {
      // No response: the read's bound fires. Held until the test ends.
      w.inventoryStalls = (w.inventoryStalls ?? 0) - 1;
      held.push(req.socket);
      return;
    }
    if (u.pathname === "/installs") {
      w.inventoryAuth = [...(w.inventoryAuth ?? []), req.headers.authorization];
      if (w.inventoryRefuses)
        return res
          .writeHead(404, { "cache-control": "no-store" })
          .end("Not found");
      if (w.inventoryAnswer)
        return res
          .writeHead(w.inventoryAnswer.status, {
            "content-type": w.inventoryAnswer.type ?? "application/json",
          })
          .end(w.inventoryAnswer.body);
      return json(res, 200, {
        installs: w.installs,
        topologyVersion: w.topologyVersion,
      });
    }
    if (u.pathname === "/healthz") {
      const byHost = w.healthzByHost?.[u.searchParams.get("__host") ?? ""];
      return json(res, w.healthzStatus ?? 200, byHost ?? w.healthz);
    }
    if (u.pathname === `${script}/secrets`)
      return json(res, 200, {
        success: true,
        result: w.secretNames.map((name) => ({ name, type: "secret_text" })),
      });
    if (u.pathname === `${script}/settings`)
      return json(res, 200, {
        success: true,
        result: {
          bindings: w.dedicatedBindings ?? w.bindings.map((name) => ({ name })),
        },
      });
    const sharedScript = `/client/v4/accounts/${ACCT}/workers/scripts/oa-p-shared-app`;
    if (w.sharedApp && u.pathname === `${sharedScript}/secrets`)
      return json(res, 200, {
        success: true,
        result: w.sharedApp.secretNames.map((name) => ({
          name,
          type: "secret_text",
        })),
      });
    if (w.sharedApp && u.pathname === `${sharedScript}/settings`)
      return json(res, 200, {
        success: true,
        result: {
          bindings: w.appBindings ?? [
            ...sharedBindings(),
            ...w.sharedApp.bindings.map((name) => ({ name })),
          ],
        },
      });
    const account = `/client/v4/accounts/${ACCT}/workers/scripts/oa-p-`;
    if (w.sharedApp && u.pathname === `${account}dispatch/settings`)
      return json(res, 200, {
        success: true,
        result: {
          bindings: w.dispatchBindings ?? [
            {
              name: "SHARED_APP",
              type: "service",
              service: "oa-p-shared-app",
              entrypoint: "SharedGateway",
            },
            {
              name: "TENANT_CONFIG",
              type: "service",
              service: "oa-p-provisioner",
              entrypoint: "TenantConfigService",
            },
          ],
        },
      });
    for (const worker of ["shared-app", "scheduler"]) {
      const id = "bbbbbbbb-bbbb-4bbb-8bbb-000000000001";
      const other = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
      if (w.sharedApp && u.pathname === `${account}${worker}/deployments`)
        return json(res, 200, {
          success: true,
          result: {
            deployments: [
              {
                created_on: "2026-12-15T10:00:00Z",
                versions:
                  w.split === worker
                    ? [
                        { version_id: id, percentage: 90 },
                        { version_id: other, percentage: 10 },
                      ]
                    : [{ version_id: id, percentage: 100 }],
              },
              {
                created_on: "2026-12-14T10:00:00Z",
                versions: [{ version_id: other, percentage: 100 }],
              },
            ],
          },
        });
      if (w.sharedApp && u.pathname === `${account}${worker}/versions/${id}`)
        return json(res, 200, {
          success: true,
          result: {
            id,
            annotations: {
              "workers/tag":
                (worker === "shared-app" ? w.appTag : w.platformTag) ??
                "v0.507.2",
            },
          },
        });
    }
    json(res, 404, {});
  });
  dispose.push(() => f.close());
  const routed: typeof fetch = (input, init) => {
    const raw = input instanceof Request ? input.url : String(input);
    w.urls = [...(w.urls ?? []), raw];
    const u = new URL(raw);
    const qs =
      u.pathname === "/healthz" && w.healthzByHost
        ? `?__host=${encodeURIComponent(u.hostname)}`
        : u.search;
    return fetch(`${f.origin}${u.pathname}${qs}`, init);
  };
  return { f, fetch: routed };
}

/** A staging REDLINE_TARGETS with the CI layout for prod. */
function probe(o: { inventory?: boolean; jwtFile?: string } = {}) {
  const s = secretDir({
    REDLINE_RL_A_HOOK_KEY: "a".repeat(40),
    REDLINE_RL_B_HOOK_KEY: "b".repeat(40),
    REDLINE_PROD_R2_TOKEN: "r2-token",
    REDLINE_PROD_SCRIPTS_TOKEN: "scripts-token",
    ...(o.jwtFile === undefined
      ? {}
      : { REDLINE_PROD_INVENTORY_OIDC: o.jwtFile }),
  });
  dispose.push(s.cleanup);
  const t = (n: string, d: string) => ({
    name: n,
    installId: n,
    app: `https://${n}.open-artifacts-staging.app`,
    content: `https://${n}.open-artifacts-staging.page`,
    testDomain: d,
  });
  const T = parseTargets({
    REDLINE_PROD_ACCOUNT_ID: ACCT,
    REDLINE_TARGETS: JSON.stringify({
      secretsDir: s.dir,
      a: t("rl-a", "oa-redline-a.fyi"),
      b: t("rl-b", "oa-redline-c.fyi"),
      ...(o.inventory === false
        ? {}
        : { prod: { inventoryUrl: "https://inventory.example" } }),
    }),
  });
  if (!T.prod) throw new Error("no prod probe");
  return T.prod;
}

/** The minted GitHub OIDC JWT a configured caller passes (never a stored key). */
const JWT = "jwt.x.y";
const bearerOf = (o: { inventory?: boolean }) =>
  o.inventory === false ? {} : { inventoryBearer: JWT };

async function check(w: World, o: { inventory?: boolean } = {}) {
  const { fetch } = await serve(w);
  return prodClean(probe(o), { fetch, pubkey: PUB, ...bearerOf(o) });
}

/** The ProdDirty code a rejected promise carries. */
async function failCode(p: Promise<unknown>): Promise<string> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof ProdDirty)) throw new Error(`not ProdDirty: ${String(e)}`);
  return e.code;
}

describe("prodClean (spec 2026-10-26)", () => {
  it("reads the CI layout: REDLINE_PROD_R2_TOKEN, _SCRIPTS_TOKEN and REDLINE_PROD_ACCOUNT_ID", () => {
    const p = probe();
    expect(p.accountId).toBe(ACCT);
    expect(p.r2TokenFile.endsWith("REDLINE_PROD_R2_TOKEN")).toBe(true);
    expect(p.scriptsTokenFile.endsWith("REDLINE_PROD_SCRIPTS_TOKEN")).toBe(
      true,
    );
    expect(JSON.stringify(p)).not.toContain("r2-token");
  });

  it("an inventory URL needs no REDLINE_PROD_INVENTORY_KEY file (OIDC only)", () => {
    const p = probe();
    expect(p.inventoryUrl).toBe("https://inventory.example");
    expect(Object.keys(p).sort()).toEqual([
      "accountId",
      "inventoryUrl",
      "r2TokenFile",
      "scriptsTokenFile",
    ]);
  });

  it("a clean prod (signed release, clean install) passes", async () => {
    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    expect(await check(w)).toEqual({ level: "pass", releases: 1, installs: 1 });
  });

  it("a missing bucket fails bucket_missing, never pass", async () => {
    const w = cleanWorld();
    w.objects = null;
    expect(await failCode(check(w))).toBe("bucket_missing");
  });

  it("configured with an empty bucket and 0 rows passes", async () => {
    const w = cleanWorld();
    w.installs = [];
    expect(await check(w)).toEqual({ level: "pass", releases: 0, installs: 0 });
  });

  it("an inventory that is not the installs schema fails inventory_bad", async () => {
    const w = cleanWorld();
    w.installs = [{ id: ID, appHost: "a", testHooks: false }];
    expect(await failCode(check(w))).toBe("inventory_bad");
  });

  it("an inventory refusing the bearer (its plain 404) fails inventory_bad, never a pass", async () => {
    const w = cleanWorld();
    w.inventoryRefuses = true;
    expect(await failCode(check(w))).toBe("inventory_bad");
    w.installs = [];
    expect(await failCode(check(w))).toBe("inventory_bad");
  });

  it("a bearer function is called after the release scan, right before /installs", async () => {
    const w = cleanWorld();
    const { fetch } = await serve(w);
    const seen: string[] = [];
    const counted: typeof fetch = (i, init) => {
      seen.push(new URL(String(i instanceof Request ? i.url : i)).host);
      return fetch(i, init);
    };
    let mintedAfter = -1;
    await prodClean(probe(), {
      fetch: counted,
      pubkey: PUB,
      inventoryBearer: async () => {
        mintedAfter = seen.length;
        return JWT;
      },
    });
    expect(w.inventoryAuth).toEqual([`Bearer ${JWT}`]);
    // Every Cloudflare (release scan) call came before the mint.
    expect(mintedAfter).toBeGreaterThan(0);
    expect(
      seen.slice(0, mintedAfter).every((h) => h === "api.cloudflare.com"),
    ).toBe(true);
    expect(
      seen.slice(mintedAfter).some((h) => h !== "api.cloudflare.com"),
    ).toBe(true);
  });

  it("the inventory bearer is only opts.inventoryBearer (OIDC), never the stored key", async () => {
    const w = cleanWorld();
    const { fetch } = await serve(w);
    await prodClean(probe(), { fetch, pubkey: PUB, inventoryBearer: JWT });
    expect(w.inventoryAuth).toEqual([`Bearer ${JWT}`]);
    // A probe with an inventory URL but no OIDC bearer is
    // unconfigured: it fails before any request and never sends the key.
    let calls = 0;
    const counted: typeof fetch = (i, init) => {
      calls++;
      return fetch(i, init);
    };
    expect(
      await failCode(prodClean(probe(), { fetch: counted, pubkey: PUB })),
    ).toBe("inventory_unconfigured");
    expect(calls).toBe(0);
    expect(w.inventoryAuth).toEqual([`Bearer ${JWT}`]);
  });

  it("an unconfigured probe fails before any request", async () => {
    let calls = 0;
    const f = (async () => {
      calls++;
      throw new Error("no");
    }) as unknown as typeof fetch;
    expect(await failCode(prodClean(undefined, { fetch: f }))).toBe(
      "not_configured",
    );
    expect(
      await failCode(prodClean(probe({ inventory: false }), { fetch: f })),
    ).toBe("inventory_unconfigured");
    expect(calls).toBe(0);
  });

  it("a dirty install carries its code, id and a detail of at most 200", async () => {
    const w = cleanWorld();
    w.secretNames = ["TEST_HOOK_KEY"];
    const e = await check(w).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProdDirty);
    expect((e as ProdDirty).code).toBe("install_dirty");
    expect((e as ProdDirty).installId).toBe(ID);
    expect(new ProdDirty("unreachable", "x".repeat(300)).message).toHaveLength(
      200,
    );
    for (const c of PROD_CLEAN_CODES)
      expect(c).toMatch(/^[a-z][a-z0-9_]{0,39}$/);
  });

  describe("truth table (2026-10-30: configured + zero = pass, unconfigured = fail)", () => {
    type Bucket = "404" | "empty" | "releases";
    const cases: {
      r2: boolean;
      bucket: Bucket;
      inv: boolean;
      rows: number;
      dirty: boolean;
    }[] = [];
    // Dirty needs something to be dirty: a release or a row.
    for (const r2 of [true, false])
      for (const bucket of ["404", "empty", "releases"] as Bucket[])
        for (const inv of [true, false])
          for (const rows of [0, 1])
            for (const dirty of [false, true])
              if (!dirty || bucket === "releases" || rows > 0)
                cases.push({ r2, bucket, inv, rows, dirty });
    const expected = (c: (typeof cases)[number]) => {
      if (!c.r2) return "not_configured";
      if (!c.inv) return "inventory_unconfigured";
      if (c.bucket === "404") return "bucket_missing";
      if (c.dirty)
        return c.bucket === "releases" ? "release_dirty" : "install_dirty";
      return "pass";
    };
    for (const c of cases) {
      const want = expected(c);
      it(`R2 ${c.r2 ? "yes" : "no"}, bucket ${c.bucket}, inventory ${c.inv ? "yes" : "no"}, rows ${c.rows}, dirty ${c.dirty ? "yes" : "no"} -> ${want}`, async () => {
        const w = cleanWorld();
        if (c.bucket === "404") w.objects = null;
        if (c.bucket === "releases")
          publish(w, {
            version: "1.2.3",
            ...(c.dirty ? { js: `const q = "${HOOK_SQL_MARKERS[0]}";` } : {}),
          });
        if (c.rows === 0) w.installs = [];
        if (c.dirty && c.bucket !== "releases") w.bindings = ["TEST_HOOKS"];
        const { fetch } = await serve(w);
        const p = c.r2 ? probe({ inventory: c.inv }) : undefined;
        const r = prodClean(p, {
          fetch,
          pubkey: PUB,
          ...bearerOf({ inventory: c.inv }),
        });
        if (want === "pass")
          expect(await r).toEqual({
            level: "pass",
            releases: c.bucket === "releases" ? 1 : 0,
            installs: c.rows,
          });
        else expect(await failCode(r)).toBe(want);
      });
    }
  });

  describe("the guard's reads with no response (#1133, run 41914116734)", () => {
    // Pass only on a read that answered and shows no hooks. A timeout gets
    // one retry on a new connection; no response twice is infra. Any HTTP
    // status or a reply listing hooks stays a fail.
    const READ_MS = 300;
    const guard = async (w: World) => {
      const { fetch } = await serve(w);
      return guardProdClean({ mode: "staging", prod: probe() }, (x) =>
        prodClean(x, {
          fetch,
          pubkey: PUB,
          inventoryBearer: JWT,
          readMs: READ_MS,
        }),
      );
    };
    const settle = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (x: unknown) => x,
      );
    const installsReads = (w: World) =>
      (w.seen ?? []).filter((p) => p === "/installs").length;
    const retried = () =>
      takeFileNotes().filter((n) => n.startsWith("request retried: "));
    const levelFor = (e: unknown) =>
      levelOf("failed", undefined, [e as { message?: unknown }]);
    afterEach(() => {
      takeFileNotes();
    });

    it("a timeout, then a clean answer: pass, with a retry note", async () => {
      const w = cleanWorld();
      publish(w, { version: "1.2.3" });
      w.inventoryStalls = 1;
      expect(await guard(w)).toEqual({
        level: "pass",
        releases: 1,
        installs: 1,
      });
      expect(installsReads(w)).toBe(2);
      const notes = retried();
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatch(
        /^request retried: timeout GET \/installs host [0-9a-f]{8} \(prodClean inventory\); recovered on a new socket$/,
      );
    });

    it("a timeout twice: infra, never a pass", async () => {
      const w = cleanWorld();
      w.inventoryStalls = 2;
      const e = await settle(guard(w));
      expect(e).toBeInstanceOf(InfraError);
      expect((e as Error).message).toBe(
        "infra: prodClean inventory got no response twice (timeout, then timeout)",
      );
      expect(levelFor(e).level).toBe("infra");
      expect(installsReads(w)).toBe(2);
      expect(retried()[0]).toMatch(/; failed again \(timeout\)$/);
    });

    it("a timeout, then a reply listing hooks: fail (the retry never launders it)", async () => {
      const w = cleanWorld();
      (w.installs[0] as { testHooks: boolean }).testHooks = true;
      w.inventoryStalls = 1;
      const e = await settle(guard(w));
      expect(e).toBeInstanceOf(ProdDirty);
      expect((e as ProdDirty).code).toBe("install_dirty");
      expect(levelFor(e).level).toBe("fail");
    });

    it("/healthz listing hooks: fail", async () => {
      const w = cleanWorld();
      w.healthz = { ok: true, installId: ID, testHooks: true };
      const e = await settle(guard(w));
      expect((e as ProdDirty).code).toBe("install_dirty");
      expect(levelFor(e).level).toBe("fail");
    });

    it("a 5xx: fail, not retried", async () => {
      const w = cleanWorld();
      w.inventoryAnswer = { status: 500, body: "{}" };
      const e = await settle(guard(w));
      expect((e as ProdDirty).code).toBe("inventory_bad");
      expect(levelFor(e).level).toBe("fail");
      expect(installsReads(w)).toBe(1);
      expect(retried()).toEqual([]);
    });

    it("a Cloudflare read with no response on every try: infra; an HTTP status from it: fail", async () => {
      const e = await settle(
        guardProdClean({ mode: "staging", prod: probe() }, () =>
          Promise.reject(new CfError("GET", "/x", 0, "network: TimeoutError")),
        ),
      );
      expect(levelFor(e).level).toBe("infra");
      const e5 = await settle(
        guardProdClean({ mode: "staging", prod: probe() }, () =>
          Promise.reject(new CfError("GET", "/x", 502, "")),
        ),
      );
      expect(levelFor(e5).level).toBe("fail");
    });

    it("retries a mid-body TimeoutError on an R2 object read and passes when attempt 2 succeeds", async () => {
      const w = cleanWorld();
      publish(w, { version: "1.2.3" });
      const { fetch: baseFetch } = await serve(w);
      let targetUrl: string | undefined;
      let targetAttempts = 0;
      const wrapped: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/r2/buckets/oa-p-releases/objects/")) {
          targetUrl ??= url;
          if (url === targetUrl) {
            targetAttempts++;
            if (targetAttempts === 1) {
              let sent = false;
              const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (!sent) {
                    sent = true;
                    controller.enqueue(new TextEncoder().encode("{"));
                    return;
                  }
                  controller.error(
                    new DOMException(
                      "The operation was aborted due to timeout",
                      "TimeoutError",
                    ),
                  );
                },
              });
              return new Response(body, { status: 200 });
            }
          }
        }
        return baseFetch(input, init);
      };

      const r = await guardProdClean({ mode: "staging", prod: probe() }, (x) =>
        prodClean(x, {
          fetch: wrapped,
          pubkey: PUB,
          inventoryBearer: JWT,
        }),
      );
      expect(r).toEqual({ level: "pass", releases: 1, installs: 1 });
      expect(targetUrl).toBeDefined();
      expect(targetAttempts).toBe(2);
    });

    it("converts 3x mid-body TimeoutError on an R2 object read into InfraError (never raw TimeoutError)", async () => {
      const w = cleanWorld();
      publish(w, { version: "1.2.3" });
      const { fetch: baseFetch } = await serve(w);
      let targetUrl: string | undefined;
      let targetAttempts = 0;
      const wrapped: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/r2/buckets/oa-p-releases/objects/")) {
          targetUrl ??= url;
          if (url === targetUrl) {
            targetAttempts++;
            let sent = false;
            const body = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!sent) {
                  sent = true;
                  controller.enqueue(new TextEncoder().encode("{"));
                  return;
                }
                controller.error(
                  new DOMException(
                    "The operation was aborted due to timeout",
                    "TimeoutError",
                  ),
                );
              },
            });
            return new Response(body, { status: 200 });
          }
        }
        return baseFetch(input, init);
      };

      const e = await settle(
        guardProdClean({ mode: "staging", prod: probe() }, (x) =>
          prodClean(x, {
            fetch: wrapped,
            pubkey: PUB,
            inventoryBearer: JWT,
          }),
        ),
      );
      expect(targetUrl).toBeDefined();
      expect(targetAttempts).toBe(3);
      expect(e).toBeInstanceOf(InfraError);
      expect((e as Error).cause).toBeInstanceOf(CfError);
      expect(((e as Error).cause as CfError).status).toBe(0);
      expect(((e as Error).cause as CfError).cfMessage).toBe(
        "network: TimeoutError",
      );
      expect(levelFor(e).level).toBe("infra");
    });

    it("fails install_dirty (not InfraError) on Shared App secretList 404 with a broken body without retrying", async () => {
      const w = cleanWorld();
      w.topologyVersion = 1;
      w.sharedApp = { secretNames: [], bindings: [] };
      w.installs = [
        {
          ...w.installs[0],
          topology: "shared",
          contentHost: "acme.open-artifacts.page",
        },
      ];
      w.healthz = {
        ok: true,
        installId: ID,
        version: "0.507.2",
        testHooks: false,
      };
      const { fetch: baseFetch } = await serve(w);
      let secretListCalls = 0;
      const wrapped: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/workers/scripts/oa-p-shared-app/secrets")) {
          secretListCalls++;
          if (secretListCalls === 1) {
            let sent = false;
            const body = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!sent) {
                  sent = true;
                  controller.enqueue(new TextEncoder().encode("{"));
                  return;
                }
                controller.error(
                  new DOMException(
                    "The operation was aborted due to timeout",
                    "TimeoutError",
                  ),
                );
              },
            });
            return new Response(body, { status: 404 });
          }
        }
        return baseFetch(input, init);
      };

      const e = await settle(
        guardProdClean({ mode: "staging", prod: probe() }, (x) =>
          prodClean(x, {
            fetch: wrapped,
            pubkey: PUB,
            inventoryBearer: JWT,
          }),
        ),
      );
      expect(secretListCalls).toBe(1);
      expect(e).toBeInstanceOf(ProdDirty);
      expect(e).not.toBeInstanceOf(InfraError);
      expect((e as ProdDirty).code).toBe("install_dirty");
      expect(levelFor(e).level).toBe("fail");
    });
  });

  describe("the red-line guard", () => {
    const pass = { level: "pass", releases: 0, installs: 0 } as const;
    it("local mode is not-applicable and never probes", async () => {
      let n = 0;
      const r = await guardProdClean({ mode: "local" }, async () => {
        n++;
        return pass;
      });
      expect(r).toBe("not-applicable");
      expect(n).toBe(0);
    });
    it("staging with no prod probe fails: prod probe not configured", async () => {
      await expect(guardProdClean({ mode: "staging" })).rejects.toThrow(
        "prod probe not configured",
      );
    });
    it("staging with a probe but no OIDC bearer fails inventory_unconfigured", async () => {
      expect(
        await failCode(guardProdClean({ mode: "staging", prod: probe() })),
      ).toBe("inventory_unconfigured");
    });
    it("staging reads the minted OIDC JWT from the secrets dir (REDLINE_PROD_INVENTORY_OIDC)", async () => {
      const w = cleanWorld();
      publish(w, { version: "1.2.3" });
      const { fetch } = await serve(w);
      const p = probe({ jwtFile: `${JWT}\n` });
      expect(JSON.stringify(p)).not.toContain(JWT);
      const r = await guardProdClean({ mode: "staging", prod: p }, (x) =>
        prodClean(x, { fetch, pubkey: PUB }),
      );
      expect(r).toEqual({ level: "pass", releases: 1, installs: 1 });
      expect(w.inventoryAuth).toEqual([`Bearer ${JWT}`]);
    });
    it("an explicit opts.inventoryBearer wins over the secrets-dir JWT", async () => {
      const w = cleanWorld();
      const { fetch } = await serve(w);
      await prodClean(probe({ jwtFile: "file.jwt.z" }), {
        fetch,
        pubkey: PUB,
        inventoryBearer: JWT,
      });
      expect(w.inventoryAuth).toEqual([`Bearer ${JWT}`]);
    });
    // Pre-prod (#1043 before #1014): the prod inventory answers a verified
    // caller 503 {"error":"schema_missing"}. Only that answer, and only with
    // the prod admin host not resolving (ENOTFOUND), is not-applicable.
    describe("pre-prod: 503 schema_missing", () => {
      const SCHEMA_MISSING = JSON.stringify({ error: "schema_missing" });
      const ADMIN = "https://admin.prod.example";
      const dnsErr = (code: string) =>
        new TypeError("fetch failed", { cause: { code } });
      /** The admin DNS probe: throws `code`, or answers `status`. */
      const admin = (a: { code: string } | { status: number }) => {
        const urls: string[] = [];
        const fetch: typeof globalThis.fetch = async (input) => {
          urls.push(String(input));
          if ("code" in a) throw dnsErr(a.code);
          return new Response("{}", { status: a.status });
        };
        return { urls, fetch };
      };
      async function guard(
        answer: World["inventoryAnswer"] | "refuses" | undefined,
        a: ReturnType<typeof admin>,
      ) {
        const w = cleanWorld();
        if (answer === "refuses") w.inventoryRefuses = true;
        else if (answer) w.inventoryAnswer = answer;
        const { fetch } = await serve(w);
        return guardProdClean(
          { mode: "staging", prod: probe() },
          (x) => prodClean(x, { fetch, pubkey: PUB, inventoryBearer: JWT }),
          { fetch: a.fetch, adminOrigin: ADMIN },
        );
      }
      const missing = { status: 503, body: SCHEMA_MISSING };

      it("NXDOMAIN admin + schema_missing: not-applicable, fixed reason, gate accepts, report lists it", async () => {
        const a = admin({ code: "ENOTFOUND" });
        const r = await guard(missing, a);
        expect(r).toEqual({
          level: "not-applicable",
          reason: PRE_PROD_GUARD_REASON,
        });
        expect(a.urls).toEqual([`${ADMIN}/api/v1/me`]);
        if (r === "not-applicable" || r.level !== "not-applicable")
          throw new Error("want pre-prod n/a");
        const kase = { ...PRE_PROD_GUARD, level: r.level, reason: r.reason };
        expect(gatePasses([kase])).toBe(true);
        const rep = buildReport([kase], "staging");
        expect(rep.gate.passed).toBe(true);
        expect(rep.nonPass).toEqual([kase]);
      });

      it("prodClean alone still fails schema_missing inventory_bad (the hosted-ops precheck)", async () => {
        const w = cleanWorld();
        w.inventoryAnswer = missing;
        expect(await failCode(check(w))).toBe("inventory_bad");
      });

      it("after the prod deploy (#1014): a resolving admin host + schema_missing fails", async () => {
        for (const status of [401, 200, 404, 503]) {
          const a = admin({ status });
          expect(await failCode(guard(missing, a)), String(status)).toBe(
            "inventory_bad",
          );
          expect(a.urls).toHaveLength(1);
        }
      });

      it("after the prod deploy (#1014): a clean inventory runs for real and passes, no DNS probe", async () => {
        const a = admin({ code: "ENOTFOUND" });
        expect(await guard(undefined, a)).toEqual({
          level: "pass",
          releases: 0,
          installs: 1,
        });
        expect(a.urls).toEqual([]);
      });

      it("schema_missing with any non-ENOTFOUND DNS or network error fails", async () => {
        for (const code of ["EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT"])
          expect(await failCode(guard(missing, admin({ code }))), code).toBe(
            "inventory_bad",
          );
      });

      it("NXDOMAIN admin + any other inventory answer fails, without a DNS probe", async () => {
        for (const answer of [
          "refuses" as const,
          { status: 404, body: SCHEMA_MISSING },
          { status: 500, body: SCHEMA_MISSING },
          { status: 500, body: "{}" },
          { status: 503, body: JSON.stringify({ error: "unavailable" }) },
          {
            status: 503,
            body: JSON.stringify({ error: "schema_missing", x: 1 }),
          },
          { status: 503, body: JSON.stringify(["schema_missing"]) },
          { status: 503, body: "schema_missing", type: "text/plain" },
          { status: 503, body: "" },
          { status: 200, body: SCHEMA_MISSING },
        ]) {
          const a = admin({ code: "ENOTFOUND" });
          expect(await failCode(guard(answer, a)), JSON.stringify(answer)).toBe(
            "inventory_bad",
          );
          expect(a.urls).toEqual([]);
        }
      });
    });

    it("staging with a probe runs prodClean on it", async () => {
      const p = probe();
      const seen: unknown[] = [];
      const r = await guardProdClean(
        { mode: "staging", prod: p },
        async (x) => {
          seen.push(x);
          return pass;
        },
      );
      expect(r).toEqual(pass);
      expect(seen).toEqual([p]);
    });

    describe("inventory 503 mode_lag retry", () => {
      it("retries exact 503 mode_lag on /installs until 200 within deadline", async () => {
        const w = cleanWorld();
        const { fetch: baseFetch } = await serve(w);
        let clock = 0;
        const sleeps: number[] = [];
        let installsCalls = 0;
        const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.endsWith("/installs") && ++installsCalls <= 2)
            return new Response(JSON.stringify({ error: "mode_lag" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            });
          return baseFetch(input, init);
        }) as typeof fetch;
        const r = await prodClean(probe(), {
          fetch: f,
          pubkey: PUB,
          inventoryBearer: JWT,
          now: () => clock,
          sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        });
        expect(r).toEqual({ level: "pass", releases: 0, installs: 1 });
        expect(installsCalls).toBe(3);
        expect(sleeps).toHaveLength(2);
      });

      it("fails inventory_bad if 503 mode_lag persists past the deadline", async () => {
        const w = cleanWorld();
        const { fetch: baseFetch } = await serve(w);
        let clock = 0;
        let installsCalls = 0;
        const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.endsWith("/installs")) {
            installsCalls++;
            return new Response(JSON.stringify({ error: "mode_lag" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            });
          }
          return baseFetch(input, init);
        }) as typeof fetch;
        expect(
          await failCode(
            prodClean(probe(), {
              fetch: f,
              pubkey: PUB,
              inventoryBearer: JWT,
              now: () => clock,
              sleep: async (ms) => {
                clock += ms;
              },
            }),
          ),
        ).toBe("inventory_bad");
        expect(installsCalls).toBeGreaterThan(1);
      });

      it("never retries 503 schema_missing, 500 internal, or 503 unavailable", async () => {
        const cases = [
          { status: 503, body: JSON.stringify({ error: "schema_missing" }) },
          { status: 500, body: JSON.stringify({ error: "internal" }) },
          { status: 503, body: JSON.stringify({ error: "unavailable" }) },
        ];
        for (const c of cases) {
          const w = cleanWorld();
          const { fetch: baseFetch } = await serve(w);
          let installsCalls = 0;
          const sleeps: number[] = [];
          const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/installs")) {
              installsCalls++;
              return new Response(c.body, {
                status: c.status,
                headers: { "content-type": "application/json" },
              });
            }
            return baseFetch(input, init);
          }) as typeof fetch;
          expect(
            await failCode(
              prodClean(probe(), {
                fetch: f,
                pubkey: PUB,
                inventoryBearer: JWT,
                now: () => 0,
                sleep: async (ms) => {
                  sleeps.push(ms);
                },
              }),
            ),
            c.body,
          ).toBe("inventory_bad");
          expect(installsCalls, c.body).toBe(1);
          expect(sleeps, c.body).toEqual([]);
        }
      });

      it("clamps mode_lag retry fetch timeouts to remainingMs and refuses late 200 past the 75s deadline", async () => {
        const w = cleanWorld();
        const { fetch: baseFetch } = await serve(w);
        let clock = 0;
        let installsCalls = 0;
        const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
        try {
          const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/installs")) {
              installsCalls++;
              if (installsCalls === 1) {
                clock = 70_000;
                return new Response(JSON.stringify({ error: "mode_lag" }), {
                  status: 503,
                  headers: { "content-type": "application/json" },
                });
              }
              // Retry starts at 73,000 ms (remaining = 2,000 ms < readMs = 10,000 ms)
              // and finishes late at 89,000 ms (> 75,000 ms deadline).
              clock = 89_000;
              return baseFetch(input, init);
            }
            return baseFetch(input, init);
          }) as typeof fetch;
          expect(
            await failCode(
              prodClean(probe(), {
                fetch: f,
                pubkey: PUB,
                inventoryBearer: JWT,
                readMs: 10_000,
                now: () => clock,
                sleep: async (ms) => {
                  clock += ms;
                },
              }),
            ),
          ).toBe("inventory_bad");
          expect(installsCalls).toBe(2);
          const timeouts = timeoutSpy.mock.calls.map((c) => c[0]);
          expect(timeouts).toEqual([10_000, 2_000]);
        } finally {
          timeoutSpy.mockRestore();
        }
      });

      it("skips sending a post-deadline /installs GET when delayed inventoryBearer refresh exhausts the 75s deadline, and recalculates timeout when partially consumed", async () => {
        const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
        try {
          // Exhausted budget: three 21s mode_lag replies at 0/24/48s, retry 4 enters at 72s,
          // inventoryBearer takes 4s -> clock=76s -> 0 4th GET sent, fails inventory_bad (mode_lag).
          const w1 = cleanWorld();
          const { fetch: baseFetch1 } = await serve(w1);
          let clock = 0;
          let bearerCalls = 0;
          let installsCalls = 0;
          const f1 = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/installs")) {
              installsCalls++;
              clock += 21_000;
              return new Response(JSON.stringify({ error: "mode_lag" }), {
                status: 503,
                headers: { "content-type": "application/json" },
              });
            }
            return baseFetch1(input, init);
          }) as typeof fetch;
          const err = await prodClean(probe(), {
            fetch: f1,
            pubkey: PUB,
            inventoryBearer: async () => {
              bearerCalls++;
              if (bearerCalls === 4) clock += 4_000;
              return JWT;
            },
            now: () => clock,
            sleep: async (ms) => {
              clock += ms;
            },
          }).then(
            () => null,
            (e: unknown) => e,
          );
          expect(err).toBeInstanceOf(ProdDirty);
          expect((err as ProdDirty).code).toBe("inventory_bad");
          expect((err as ProdDirty).message).toContain("status 503");
          expect(bearerCalls).toBe(4);
          expect(installsCalls).toBe(3);

          // Partially consumed budget: retry 4 enters at 72s, bearer takes 2s -> clock=74s
          // -> 4th GET uses recalculated timeoutMs = 1_000 (not stale 3_000) and passes.
          timeoutSpy.mockClear();
          const w2 = cleanWorld();
          const { fetch: baseFetch2 } = await serve(w2);
          clock = 0;
          bearerCalls = 0;
          installsCalls = 0;
          const f2 = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/installs")) {
              installsCalls++;
              if (installsCalls <= 3) {
                clock += 21_000;
                return new Response(JSON.stringify({ error: "mode_lag" }), {
                  status: 503,
                  headers: { "content-type": "application/json" },
                });
              }
              clock += 500;
              return baseFetch2(input, init);
            }
            return baseFetch2(input, init);
          }) as typeof fetch;
          const res = await prodClean(probe(), {
            fetch: f2,
            pubkey: PUB,
            readMs: 10_000,
            inventoryBearer: async () => {
              bearerCalls++;
              if (bearerCalls === 4) clock += 2_000;
              return JWT;
            },
            now: () => clock,
            sleep: async (ms) => {
              clock += ms;
            },
          });
          expect(res).toEqual({ level: "pass", releases: 0, installs: 1 });
          expect(installsCalls).toBe(4);
          // First 4 AbortSignal.timeout calls are the 4 /installs attempts (10s, 10s, 10s, 1s).
          expect(timeoutSpy.mock.calls.slice(0, 4).map((c) => c[0])).toEqual([
            10_000, 10_000, 10_000, 1_000,
          ]);
        } finally {
          timeoutSpy.mockRestore();
        }
      });
    });
  });

  it("a redline (or any non-release) variant in prod fails", async () => {
    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    publish(w, { version: "1.2.3", variant: "redline" });
    await expect(check(w)).rejects.toThrow(/variant redline in prod/);
    const w2 = cleanWorld();
    publish(w2, { version: "1.2.4", variant: "debug" });
    await expect(check(w2)).rejects.toThrow(ProdDirty);
  });

  it("a record signed by another key fails verification", async () => {
    const w = cleanWorld();
    publish(w, {
      version: "1.2.3",
      key: generateKeyPairSync("ed25519").privateKey,
    });
    await expect(check(w)).rejects.toThrow(/does not verify/);
  });

  it("bundle bytes that don't match the signed sha fail before any scan", async () => {
    const w = cleanWorld();
    publish(w, {
      version: "1.2.3",
      js: "export default 1;",
      shaOf: "export default 2;",
    });
    await expect(check(w)).rejects.toThrow(/sha does not match/);
  });

  it("a module holding hook SQL fails", async () => {
    for (const m of HOOK_SQL_MARKERS) {
      const w = cleanWorld();
      publish(w, { version: "1.2.3", js: `const q = "${m}";` });
      await expect(check(w)).rejects.toThrow(/holds hook SQL/);
    }
  });

  it("an install whose script lists TEST_HOOK_KEY or binds TEST_HOOKS fails", async () => {
    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    w.secretNames = ["SESSION_SECRET", "TEST_HOOK_KEY"];
    await expect(check(w)).rejects.toThrow(/lists TEST_HOOK_KEY/);
    w.secretNames = ["SESSION_SECRET"];
    w.bindings = ["DB", "TEST_HOOKS"];
    await expect(check(w)).rejects.toThrow(/lists TEST_HOOKS/);
  });

  it("an install whose script lists or binds DOCS_PREVIEW fails, as staging only (open-artifacts#2641)", async () => {
    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    w.bindings = ["DB", "DOCS_PREVIEW"];
    const e = await check(w).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProdDirty);
    expect((e as ProdDirty).code).toBe("install_dirty");
    expect((e as ProdDirty).installId).toBe(ID);
    expect((e as ProdDirty).message).toMatch(
      /lists DOCS_PREVIEW \(staging only\)/,
    );
    w.bindings = ["DB"];
    w.secretNames = ["SESSION_SECRET", "DOCS_PREVIEW"];
    await expect(check(w)).rejects.toThrow(/lists DOCS_PREVIEW/);
    // Without it the same install is clean.
    w.secretNames = ["SESSION_SECRET"];
    expect(await check(w)).toMatchObject({ level: "pass" });
  });

  it("an install with /healthz testHooks: true, or another installId, fails", async () => {
    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    w.healthz = { ok: true, installId: ID, testHooks: true };
    await expect(check(w)).rejects.toThrow(/testHooks is true/);
    w.healthz = { ok: true, installId: "iother000000" };
    await expect(check(w)).rejects.toThrow(/installId differs/);
  });

  describe("rows that do not serve (suspended, deleting, deleted, failed, unmapped)", () => {
    const row = (state: string, mode: string | null) => ({
      ...cleanWorld().installs[0],
      state,
      mode,
    });
    const notServing: [string, string | null][] = [
      ["suspended", "paused"],
      ["deleting", "closed"],
      ["deleted", null],
      ["failed", null],
      ["active", null],
    ];
    for (const [state, mode] of notServing) {
      it(`${state}/${mode ?? "unmapped"}: no /healthz probe; a 503 page or a purged script passes`, async () => {
        const w = cleanWorld();
        w.installs = [row(state, mode)];
        w.healthzStatus = 503;
        w.scriptMissing = true;
        expect(await check(w)).toEqual({
          level: "pass",
          releases: 0,
          installs: 1,
        });
        expect(w.seen).not.toContain("/healthz");
      });
      it(`${state}/${mode ?? "unmapped"}: a script that still lists a hook fails`, async () => {
        const w = cleanWorld();
        w.installs = [row(state, mode)];
        w.healthzStatus = 503;
        w.secretNames = ["TEST_HOOK_KEY"];
        expect(await failCode(check(w))).toBe("install_dirty");
      });
      it(`${state}/${mode ?? "unmapped"}: testHooks not false fails`, async () => {
        const w = cleanWorld();
        w.installs = [{ ...row(state, mode), testHooks: true }];
        w.scriptMissing = true;
        expect(await failCode(check(w))).toBe("install_dirty");
      });
    }
    it("a serving row still needs /healthz 200 and its script", async () => {
      const w = cleanWorld();
      w.healthzStatus = 503;
      expect(await failCode(check(w))).toBe("unreachable");
      const w2 = cleanWorld();
      w2.scriptMissing = true;
      await expect(check(w2)).rejects.toThrow();
    });
  });

  describe("shared-topology prod installs (served by oa-p-shared-app)", () => {
    const ID2 = "i6jsycxrzekh";
    it.each([
      { appHost: "acme.open-artifacts.app@wrong.example" },
      { contentHost: "other.open-artifacts.page" },
      { contentHost: "acme.open-artifacts.app" },
    ])("refuses a legacy route mismatch before probing %j", async (over) => {
      const w = cleanWorld();
      w.scriptMissing = true;
      w.sharedApp = { secretNames: [], bindings: [] };
      Object.assign(w.installs[0], over);
      expect(await failCode(check(w))).toBe("inventory_bad");
      expect(w.seen).not.toContain("/healthz");
    });
    it("#923 during rollout: legacy inventory, missing WfP scripts, positive App and tenant proof", async () => {
      const w = cleanWorld();
      w.scriptMissing = true;
      w.sharedApp = { secretNames: ["SHARED_KEY"], bindings: [] };
      w.installs = [
        {
          ...w.installs[0],
          id: ID,
          appHost: "a.open-artifacts.app",
          contentHost: "a.open-artifacts.page",
        },
        {
          ...w.installs[0],
          id: ID2,
          appHost: "b.open-artifacts.app",
          contentHost: "b.open-artifacts.page",
        },
      ];
      w.healthzByHost = {
        "a.open-artifacts.app": {
          ok: true,
          installId: ID,
          version: "0.507.2",
          testHooks: false,
        },
        "b.open-artifacts.app": {
          ok: true,
          installId: ID2,
          version: "0.507.2",
          testHooks: false,
        },
      };
      expect(await check(w)).toEqual({
        level: "pass",
        releases: 0,
        installs: 2,
      });
      const sharedSecretReads = (w.seen ?? []).filter((p) =>
        p.endsWith("/workers/scripts/oa-p-shared-app/secrets"),
      );
      const sharedSettingsReads = (w.seen ?? []).filter((p) =>
        p.endsWith("/workers/scripts/oa-p-shared-app/settings"),
      );
      expect(sharedSecretReads).toHaveLength(1);
      expect(sharedSettingsReads).toHaveLength(1);
    });

    function sharedWorld() {
      const w = cleanWorld();
      w.topologyVersion = 1;
      w.sharedApp = { secretNames: [], bindings: [] };
      w.installs = [
        {
          ...w.installs[0],
          topology: "shared",
          contentHost: "acme.open-artifacts.page",
        },
        {
          ...w.installs[0],
          topology: "shared",
          id: ID2,
          appHost: "b.open-artifacts.app",
          contentHost: "b.open-artifacts.page",
        },
      ];
      w.healthzByHost = {
        "acme.open-artifacts.app": {
          ok: true,
          installId: ID,
          version: "0.507.2",
        },
        "b.open-artifacts.app": {
          ok: true,
          installId: ID2,
          version: "0.507.2",
        },
      };
      return Object.assign(w, {
        healthzByHost: w.healthzByHost,
        sharedApp: w.sharedApp,
      });
    }
    function mixedWorld() {
      const w = sharedWorld();
      publish(w, { version: "0.507.1" });
      Object.assign(w.installs[0], {
        topology: "dedicated",
        version: "0.507.1",
      });
      w.healthzByHost["acme.open-artifacts.app"].version = "0.507.1";
      w.dedicatedBindings = [
        { name: "DB", type: "d1" },
        { name: "INSTALL_ID", type: "plain_text", text: ID },
        {
          name: "APP_HOST",
          type: "plain_text",
          text: "acme.open-artifacts.app",
        },
        {
          name: "CONTENT_HOST",
          type: "plain_text",
          text: "acme.open-artifacts.page",
        },
        ...parseTemplate(TEMPLATE.toString()).durable_objects.bindings.map(
          (b: object) => ({ ...b, type: "durable_object_namespace" }),
        ),
      ];
      return Object.assign(w, { dedicatedBindings: w.dedicatedBindings });
    }
    it("#923: an all-shared fleet checks the active App and route once, never a retained or absent WfP script", async () => {
      const w = sharedWorld();
      w.secretNames = ["TEST_HOOK_KEY"]; // retained dedicated script is not the route
      expect(await check(w)).toMatchObject({ level: "pass", installs: 2 });
      expect(w.seen?.filter((p) => p.includes("/namespaces/"))).toEqual([]);
      for (const path of [
        "dispatch/settings",
        "shared-app/secrets",
        "shared-app/settings",
        "shared-app/deployments",
        "shared-app/versions/",
        "scheduler/deployments",
        "scheduler/versions/",
      ])
        expect(
          w.seen?.filter((p) => p.includes(`/scripts/oa-p-${path}`)),
          path,
        ).toHaveLength(1);
      expect(w.urls?.filter((u) => u.endsWith("/healthz")).sort()).toEqual([
        "https://acme.open-artifacts.app/healthz",
        "https://b.open-artifacts.app/healthz",
      ]);
    });
    it("mixed fleet permits a dedicated install behind the App on its own signed class path", async () => {
      const w = mixedWorld();
      expect(await check(w)).toMatchObject({ level: "pass", installs: 2 });
      expect(w.seen?.filter((p) => p.includes("/namespaces/"))).toEqual([
        `/client/v4/accounts/${ACCT}/workers/dispatch/namespaces/oa-prod/scripts/oa-p-${ID}/secrets`,
        `/client/v4/accounts/${ACCT}/workers/dispatch/namespaces/oa-prod/scripts/oa-p-${ID}/settings`,
      ]);
    });
    it("a serving dedicated 404 never falls back to a clean App", async () => {
      const w = mixedWorld();
      w.installs.pop();
      w.scriptMissing = true;
      await expect(check(w)).rejects.toThrow("dedicated script missing");
      expect(w.seen?.some((p) => p.includes("shared-app"))).toBe(false);
    });
    it.each([
      "missing",
      "foreign",
      "class",
      "tenant",
      "route",
      "version",
      "template",
    ])("rejects a dedicated %s mismatch", async (fault) => {
      const w = mixedWorld();
      const bindings = w.dedicatedBindings;
      switch (fault) {
        case "missing":
          bindings.pop();
          break;
        case "foreign":
          bindings[4].script_name = "oa-p-foreign";
          break;
        case "class":
          bindings[4].class_name = "Other";
          break;
        case "tenant":
          bindings[1].text = ID2;
          break;
        case "route":
          bindings[2].text = "b.open-artifacts.app";
          break;
        case "version":
          w.healthzByHost["acme.open-artifacts.app"].version = "0.507.2";
          break;
        case "template":
          w.objects?.set(
            "releases/0.507.1/release/template/wrangler.template.jsonc",
            Buffer.from(`${TEMPLATE.toString()} `),
          );
          break;
      }
      expect(await failCode(check(w))).toBe(
        fault === "template" ? "release_dirty" : "install_dirty",
      );
    });
    it.each(["shared-app", "scheduler"] as const)(
      "rejects split traffic on %s and a partial promotion",
      async (worker) => {
        const w = sharedWorld();
        w.split = worker;
        await expect(check(w)).rejects.toThrow("split");
        const partial = sharedWorld();
        partial.platformTag = "v0.507.3";
        await expect(check(partial)).rejects.toThrow(
          "platform version differs",
        );
      },
    );
    it("rejects a missing App, a missing tag and wrong bindings even with healthy tenants", async () => {
      const absent: World = sharedWorld();
      absent.sharedApp = undefined;
      await expect(check(absent)).rejects.toThrow("missing Worker (404)");
      for (const over of [
        { appTag: "" },
        { appBindings: [] },
        { dispatchBindings: [] },
      ])
        expect(await failCode(check(Object.assign(sharedWorld(), over)))).toBe(
          "install_dirty",
        );
    });
    it.each([7, 8])(
      "accepts %i local classes during the shared App rollout",
      async (count) => {
        const w = sharedWorld();
        w.appBindings = sharedBindings().filter(
          (b) => count === 8 || b.name !== "ASSISTANT_AGENT",
        );
        expect(
          w.appBindings.filter((b) => b.type === "durable_object_namespace"),
        ).toHaveLength(count);
        expect(await check(w)).toMatchObject({ level: "pass", installs: 2 });
      },
    );
    it("refuses an unexpected class even in place of the optional assistant", async () => {
      const w = sharedWorld();
      w.appBindings = sharedBindings().map((b) =>
        b.name === "ASSISTANT_AGENT" ? { ...b, name: "UNKNOWN" } : b,
      );
      expect(await failCode(check(w))).toBe("install_dirty");
    });
    it.each([
      ["ASSISTANT_AGENT", { script_name: "oa-p-other" }],
      ["ASSISTANT_AGENT", { type: "plain_text" }],
      ["WORKSPACE_DB", { script_name: "oa-p-other" }],
      ["BUS_HUB", { class_name: "Other" }],
      ["ASSISTANT_AGENT", { class_name: "Other" }],
      ["FILES", { bucket_name: "oa-s-shared-files" }],
      ["TENANT_CONFIG", { entrypoint: "TenantConfigService" }],
    ] as const)(
      "refuses an incorrect shared %s path even with healthy tenants",
      async (name, over) => {
        const w = sharedWorld();
        w.appBindings = sharedBindings().map((b) =>
          b.name === name ? { ...b, ...over } : b,
        );
        expect(await failCode(check(w))).toBe("install_dirty");
        expect(w.seen).not.toContain("/healthz");
      },
    );
    it.each([
      { installId: ID },
      { version: "0.507.1" },
      { version: undefined },
      { ok: false },
      { testHooks: true },
      { testHooks: "false" },
    ])("checks every shared host: %j", async (over) => {
      const w = sharedWorld();
      Object.assign(w.healthzByHost["b.open-artifacts.app"], over);
      expect(await failCode(check(w))).toBe("install_dirty");
    });
    it("requires a known mapping for every routed row once the writer has migrated", async () => {
      for (const over of [
        { topology: null },
        { topology: "auto" },
        { state: "suspended" },
        { state: "deleted" },
        { topology: undefined },
        { mode: null },
        { contentHost: "other.open-artifacts.page" },
        { appHost: "acme.open-artifacts.app@other.test" },
      ]) {
        const w = sharedWorld();
        Object.assign(w.installs[0], over);
        expect(await failCode(check(w))).toBe("inventory_bad");
        expect(w.seen).not.toContain("/healthz");
      }
      const w = cleanWorld();
      w.topologyVersion = 1;
      expect(await failCode(check(w))).toBe("inventory_bad");
      const partial = mixedWorld();
      partial.topologyVersion = undefined;
      partial.installs[0].topology = undefined;
      expect(await failCode(check(partial))).toBe("inventory_bad");
      const unknown = sharedWorld();
      unknown.topologyVersion = 2;
      expect(await failCode(check(unknown))).toBe("inventory_bad");
    });
    it("paused shared installs still require clean App bindings and hooks off, without a host probe", async () => {
      const w = sharedWorld();
      w.installs = w.installs.map((r) => ({
        ...r,
        mode: "paused",
        state: "suspended",
      }));
      expect(await check(w)).toMatchObject({ level: "pass" });
      expect(w.seen).not.toContain("/healthz");
      w.sharedApp.secretNames = ["TEST_HOOK_KEY"];
      expect(await failCode(check(w))).toBe("install_dirty");
      w.sharedApp.secretNames = [];
      w.installs[0].testHooks = true;
      expect(await failCode(check(w))).toBe("install_dirty");
      expect(w.seen).not.toContain("/healthz");
    });

    it("fails install_dirty if oa-p-shared-app lists a hook secret or staging-only binding", async () => {
      const w = cleanWorld();
      w.scriptMissing = true;
      w.sharedApp = { secretNames: ["TEST_HOOK_KEY"], bindings: [] };
      const err1 = await check(w).catch((e: unknown) => e);
      expect(err1).toBeInstanceOf(ProdDirty);
      expect((err1 as ProdDirty).code).toBe("install_dirty");
      expect((err1 as ProdDirty).installId).toBeUndefined();

      const w2 = cleanWorld();
      w2.scriptMissing = true;
      w2.sharedApp = { secretNames: [], bindings: ["DOCS_PREVIEW"] };
      expect(await failCode(check(w2))).toBe("install_dirty");

      const w3 = cleanWorld();
      w3.scriptMissing = true;
      w3.sharedApp = { secretNames: [], bindings: ["LIBRARY_BENCH_INDEX"] };
      expect(await failCode(check(w3))).toBe("install_dirty");
    });

    it("fails install_dirty if shared /healthz reports testHooks or mismatched installId", async () => {
      const w = cleanWorld();
      w.scriptMissing = true;
      w.sharedApp = { secretNames: [], bindings: [] };
      w.healthz = { ok: true, installId: ID, testHooks: true };
      expect(await failCode(check(w))).toBe("install_dirty");

      const w2 = cleanWorld();
      w2.scriptMissing = true;
      w2.sharedApp = { secretNames: [], bindings: [] };
      w2.healthz = { ok: true, installId: ID2, testHooks: false };
      expect(await failCode(check(w2))).toBe("install_dirty");
    });

    it("fails unreachable if /healthz answers 503 even when oa-p-shared-app exists", async () => {
      const w = cleanWorld();
      w.scriptMissing = true;
      w.sharedApp = { secretNames: [], bindings: [] };
      w.healthzStatus = 503;
      expect(await failCode(check(w))).toBe("unreachable");
    });
  });

  describe("a hostless install (a signup before its installs row): no route", () => {
    const hostless = () => ({
      ...cleanWorld().installs[0],
      state: "provisioning",
      appHost: null,
      contentHost: null,
      mode: null,
    });
    const noHealthz = (w: World) => {
      expect(w.seen).not.toContain("/healthz");
      expect(
        (w.urls ?? []).filter((u) => /healthz|\/\/null\b/.test(u)),
      ).toEqual([]);
    };
    it("clean data passes with no /healthz request, but its script is still read", async () => {
      const w = cleanWorld();
      w.installs = [hostless()];
      expect(await check(w)).toEqual({
        level: "pass",
        releases: 0,
        installs: 1,
      });
      noHealthz(w);
      expect(w.seen?.some((x) => x.endsWith(`oa-p-${ID}/secrets`))).toBe(true);
      expect(w.seen?.some((x) => x.endsWith(`oa-p-${ID}/settings`))).toBe(true);
    });
    it("preserves hostless script checks on migrated inventories, even before a shared signup reserves", async () => {
      for (const topology of [undefined, "shared", "dedicated"]) {
        const w = cleanWorld();
        w.topologyVersion = 1;
        w.installs = [{ ...hostless(), topology }];
        w.secretNames = ["TEST_HOOK_KEY"];
        expect(await failCode(check(w))).toBe("install_dirty");
        noHealthz(w);
      }
    });
    it("no script yet passes with no /healthz request", async () => {
      const w = cleanWorld();
      w.installs = [hostless()];
      w.scriptMissing = true;
      expect((await check(w)).level).toBe("pass");
      noHealthz(w);
    });
    it("testHooks not false fails install_dirty", async () => {
      const w = cleanWorld();
      w.installs = [{ ...hostless(), testHooks: true }];
      expect(await failCode(check(w))).toBe("install_dirty");
      noHealthz(w);
    });
    it("a script that lists a hook secret or binds TEST_HOOKS fails install_dirty", async () => {
      const w = cleanWorld();
      w.installs = [hostless()];
      w.secretNames = ["TEST_HOOK_KEY"];
      expect(await failCode(check(w))).toBe("install_dirty");
      noHealthz(w);
      const w2 = cleanWorld();
      w2.installs = [hostless()];
      w2.bindings = ["DB", "TEST_HOOKS"];
      expect(await failCode(check(w2))).toBe("install_dirty");
      noHealthz(w2);
    });
    it("one host null and the other set is inventory_bad, never probed", async () => {
      for (const hosts of [
        { appHost: "a.test", contentHost: null },
        { appHost: null, contentHost: "c.test" },
      ]) {
        const w = cleanWorld();
        w.installs = [{ ...hostless(), ...hosts }];
        expect(await failCode(check(w))).toBe("inventory_bad");
        noHealthz(w);
      }
    });
    it("a hostless row with a serving mode is inventory_bad (the schema), never https://null", async () => {
      const w = cleanWorld();
      w.installs = [{ ...hostless(), mode: "serving" }];
      expect(await failCode(check(w))).toBe("inventory_bad");
      noHealthz(w);
    });
  });

  it("a release with no inventory configured fails inventory_unconfigured", async () => {
    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    expect(await failCode(check(w, { inventory: false }))).toBe(
      "inventory_unconfigured",
    );
  });

  it("the hook SQL markers equal the server's strip test", () => {
    const src = readFileSync(
      join(ROOT, "apps/server/test/node/test-hooks-strip.test.ts"),
      "utf8",
    );
    for (const m of HOOK_SQL_MARKERS) expect(src).toContain(JSON.stringify(m));
  });
});

// The guard's prod-clean case hit its 180 s timeout (run 42707092416; 168 s and
// 139 s before): every release and install was read one after another. They
// are checked a few at a time now, and the check is as complete as before.
describe("prodClean: releases and installs are checked a few at a time", () => {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  describe("forEachLimit", () => {
    it("runs every item, never more than the limit at once, and more than one", async () => {
      let live = 0;
      let peak = 0;
      const done: number[] = [];
      await forEachLimit([...Array(20).keys()], 4, async (n) => {
        live++;
        peak = Math.max(peak, live);
        await tick();
        live--;
        done.push(n);
      });
      expect(done.sort((a, b) => a - b)).toEqual([...Array(20).keys()]);
      expect(peak).toBe(4);
    });

    it("a failure stops new work, lets the running finish, and throws the lowest-numbered failure", async () => {
      const started: number[] = [];
      const e = await forEachLimit([...Array(30).keys()], 4, async (n) => {
        started.push(n);
        await tick();
        if (n === 5 || n === 6) throw new Error(`item ${n}`);
      }).catch((x: unknown) => x);
      expect((e as Error).message).toBe("item 5");
      expect(started.length).toBeLessThan(30);
      expect(started).toEqual([...started].sort((a, b) => a - b));
    });

    it("a dirty verdict beats a transient failure that is in flight with it, whichever has the lower number", async () => {
      const dirty = new ProdDirty("release_dirty", "dirty");
      const infra = new InfraError("no response twice");
      for (const [lowIsDirty, items] of [
        [false, [0, 1]],
        [true, [0, 1]],
      ] as const) {
        const e = await forEachLimit(
          items,
          2,
          async (n) => {
            await tick();
            throw (n === 0) === lowIsDirty ? dirty : infra;
          },
          (x) => x instanceof ProdDirty,
        ).catch((x: unknown) => x);
        expect(e, `low is dirty: ${lowIsDirty}`).toBe(dirty);
      }
      // No verdict among the failures: the lowest failure.
      const e = await forEachLimit([0, 1], 2, async (n) => {
        await tick();
        throw new Error(`item ${n}`);
      }).catch((x: unknown) => x);
      expect((e as Error).message).toBe("item 0");
    });

    it("a limit that is not a positive integer throws, and runs nothing", async () => {
      for (const limit of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
        let ran = 0;
        await expect(
          forEachLimit([1, 2], limit, async () => {
            ran++;
          }),
        ).rejects.toThrow(/positive integer/);
        expect(ran).toBe(0);
      }
    });

    it("an empty list is done, and a limit above the count is fine", async () => {
      await forEachLimit([], 4, async () => {
        throw new Error("never");
      });
      let n = 0;
      await forEachLimit([1, 2], 9, async () => {
        n++;
      });
      expect(n).toBe(2);
    });
  });

  const many = (releases: number, installs = 1) => {
    const w = cleanWorld();
    for (let i = 0; i < releases; i++) publish(w, { version: `1.0.${i}` });
    w.installs = Array.from({ length: installs }, (_, i) => ({
      ...(w.installs[0] as Record<string, unknown>),
      id: i === 0 ? ID : `i00000000${String(i).padStart(3, "0")}`,
    }));
    return w;
  };

  it("twelve releases: every record is read once, and the R2 reads overlap but never pass the limit", async () => {
    const w = many(12);
    const { fetch } = await serve(w);
    let live = 0;
    let peak = 0;
    const slow: typeof fetch = async (input, init) => {
      const raw = input instanceof Request ? input.url : String(input);
      if (!raw.includes("/objects/")) return fetch(input, init);
      live++;
      peak = Math.max(peak, live);
      await tick();
      try {
        return await fetch(input, init);
      } finally {
        live--;
      }
    };
    const r = await prodClean(probe(), {
      fetch: slow,
      pubkey: PUB,
      ...bearerOf({}),
    });
    expect(r).toEqual({ level: "pass", releases: 12, installs: 1 });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(PROD_CLEAN_CONCURRENCY);
    const records = (w.seen ?? [])
      .map((x) => decodeURIComponent(x))
      .filter((x) => x.endsWith("/record.sig.json"));
    expect(new Set(records).size).toBe(12);
    expect(records).toHaveLength(12);
  });

  it("a dirty release late in the list still fails release_dirty (never a partial pass)", async () => {
    const w = many(12);
    publish(w, { version: "1.0.11", js: HOOK_SQL_MARKERS[0] });
    await expect(failCode(check(w))).resolves.toBe("release_dirty");
  });

  it("a version with files but no record is staged: skipped and listed, the rest still checked", async () => {
    const w = many(12);
    w.objects?.delete("releases/1.0.11/release/record.sig.json");
    const { fetch } = await serve(w);
    const r = await prodClean(probe(), { fetch, pubkey: PUB, ...bearerOf({}) });
    expect(r).toEqual({
      level: "pass",
      releases: 11,
      installs: 1,
      staged: ["1.0.11"],
    });
  });

  it("a staged version older than a recorded one fails", async () => {
    const w = many(12);
    w.objects?.delete("releases/1.0.7/release/record.sig.json");
    await expect(failCode(check(w))).resolves.toBe("release_dirty");
  });

  it("a staged version with hook SQL fails", async () => {
    const w = many(2);
    publish(w, { version: "1.0.9", js: HOOK_SQL_MARKERS[0] });
    w.objects?.delete("releases/1.0.9/release/record.sig.json");
    await expect(check(w)).rejects.toThrow(/holds hook SQL/);
  });

  it("a staged version plus a bad record on another version fails", async () => {
    const w = many(2);
    publish(w, { version: "1.0.9" });
    w.objects?.delete("releases/1.0.9/release/record.sig.json");
    publish(w, {
      version: "1.0.1",
      key: generateKeyPairSync("ed25519").privateKey,
    });
    await expect(check(w)).rejects.toThrow(/does not verify/);
  });

  it("six staged versions fail; five pass", async () => {
    const w = many(1);
    for (let i = 1; i <= 5; i++) {
      publish(w, { version: `2.0.${i}` });
      w.objects?.delete(`releases/2.0.${i}/release/record.sig.json`);
    }
    const { fetch } = await serve(w);
    const r = await prodClean(probe(), { fetch, pubkey: PUB, ...bearerOf({}) });
    expect(r.staged).toHaveLength(5);
    publish(w, { version: "2.0.6" });
    w.objects?.delete("releases/2.0.6/release/record.sig.json");
    await expect(failCode(check(w))).resolves.toBe("release_dirty");
  });

  it("a staged version whose files are half uploaded passes and is listed incomplete", async () => {
    const w = many(1);
    publish(w, { version: "2.0.0" });
    w.objects?.delete("releases/2.0.0/release/record.sig.json");
    w.objects?.delete("releases/2.0.0/release/modules/index.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { fetch } = await serve(w);
      const r = await prodClean(probe(), {
        fetch,
        pubkey: PUB,
        ...bearerOf({}),
      });
      expect(r.staged).toEqual(["2.0.0"]);
      expect(log).toHaveBeenCalledWith("prodClean: staged, incomplete: 2.0.0");
    } finally {
      log.mockRestore();
    }
  });

  it("a record-less version with release plus another variant fails", async () => {
    const w = many(1);
    publish(w, { version: "2.0.0" });
    w.objects?.delete("releases/2.0.0/release/record.sig.json");
    publish(w, { version: "2.0.0", variant: "redline" });
    await expect(check(w)).rejects.toThrow(ProdDirty);
  });

  it("a redline-variant version without a record fails", async () => {
    const w = many(1);
    publish(w, { version: "2.0.0", variant: "redline" });
    w.objects?.delete("releases/2.0.0/redline/record.sig.json");
    await expect(check(w)).rejects.toThrow(/variant redline in prod/);
  });

  it("a recorded version is still fully checked beside a staged one (a bad file fails)", async () => {
    const w = many(3);
    w.objects?.delete("releases/1.0.2/release/record.sig.json");
    publish(w, { version: "1.0.1", js: HOOK_SQL_MARKERS[0] });
    await expect(failCode(check(w))).resolves.toBe("release_dirty");
  });

  it("a record without its files still fails", async () => {
    const w = many(3);
    w.objects?.delete("releases/1.0.1/release/modules/index.js");
    await expect(check(w)).rejects.toThrow();
  });

  it("a listing error fails", async () => {
    const w = many(2);
    const { fetch } = await serve(w);
    const bad: typeof fetch = async (i, init) =>
      String(i instanceof Request ? i.url : i).includes("prefix=")
        ? new Response("{}", { status: 500 })
        : fetch(i, init);
    await expect(
      prodClean(probe(), { fetch: bad, pubkey: PUB, ...bearerOf({}) }),
    ).rejects.toThrow();
  });

  it("an unreadable install (its script's secret list answers 404 on a serving row) fails, among clean ones", async () => {
    // The fake serves one script (ID); every other row's script is unreadable.
    const w = many(1, 8);
    await expect(check(w)).rejects.toThrow(/404|not found|secrets/i);
  });

  it("a dirty release beside a release whose read gets no response twice: release_dirty, not infra", async () => {
    // 1.0.3 is dirty; 1.0.1's record read is held open until the bound fires.
    const w = many(4);
    publish(w, { version: "1.0.3", js: HOOK_SQL_MARKERS[0] });
    const { fetch } = await serve(w);
    const held: typeof fetch = (input, init) => {
      const raw = decodeURIComponent(
        input instanceof Request ? input.url : String(input),
      );
      if (raw.includes("releases/1.0.1/release/record.sig.json"))
        return Promise.reject(
          Object.assign(new Error("reset"), { code: "ECONNRESET" }),
        );
      return fetch(input, init);
    };
    await expect(
      failCode(
        prodClean(probe(), { fetch: held, pubkey: PUB, ...bearerOf({}) }),
      ),
    ).resolves.toBe("release_dirty");
  });

  it("a dirty install among several fails install_dirty", async () => {
    const w = many(1, 1);
    w.installs.push({
      ...(w.installs[0] as Record<string, unknown>),
      testHooks: true,
      id: ID,
    });
    await expect(failCode(check(w))).resolves.toBe("install_dirty");
  });
});

describe("a Cloudflare 429 (#64)", () => {
  const CF = "https://api.cloudflare.com/client/v4/x";
  const res = (status: number, h: Record<string, string> = {}) =>
    new Response("{}", { status, headers: h });
  const recordBackoff = () => {
    const waited: number[] = [];
    return { waited, sleep: async (ms: number) => void waited.push(ms) };
  };
  const guard = (check: () => Promise<unknown>) =>
    guardProdClean({ mode: "staging", prod: probe() }, check as never).then(
      () => null,
      (x: unknown) => x,
    );

  it("retryAfterMs: digits as seconds or a real HTTP date; nothing else", () => {
    expect(retryAfterMs("3")).toBe(3000);
    expect(retryAfterMs(" 0 ")).toBe(0);
    expect(retryAfterMs(null)).toBeUndefined();
    for (const bad of ["soon", "-5", "1.5", "+2", "1e3", "", "5 s"])
      expect(retryAfterMs(bad), bad).toBeUndefined();
    const at = "Wed, 21 Oct 2015 07:28:05 GMT";
    expect(retryAfterMs(at, Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"))).toBe(
      5000,
    );
    expect(retryAfterMs(at, Date.parse("Thu, 22 Oct 2015 07:28:00 GMT"))).toBe(
      0,
    );
  });

  it("a 429 waits Retry-After, then retries", async () => {
    const { waited, sleep } = recordBackoff();
    const answers = [res(429, { "retry-after": "2" }), res(200)];
    const a = cfApiFetch(async () => answers.shift() as Response, { sleep });
    expect((await a.fetch(CF)).status).toBe(200);
    expect(waited).toEqual([2000]);
    expect(a.limited()).toBeUndefined();
  });

  it("every wait is at least 1 s and at most the cap", async () => {
    const { waited, sleep } = recordBackoff();
    const answers = [
      res(429, { "retry-after": "0" }),
      res(429, { "retry-after": "-5" }),
      res(429, { "retry-after": "9999" }),
      res(200),
    ];
    const a = cfApiFetch(async () => answers.shift() as Response, {
      sleep,
      waitBudgetMs: 1e9,
    });
    await a.fetch(CF);
    // "0" floors to 1 s; "-5" is no Retry-After, so the backoff (2 s here).
    expect(waited).toEqual([CF_429_MIN_WAIT_MS, 2000, CF_429_MAX_WAIT_MS]);
    // No Retry-After: the backoff, from 1 s.
    const w2 = recordBackoff();
    const b = [res(429), res(429), res(200)];
    await cfApiFetch(async () => b.shift() as Response, {
      sleep: w2.sleep,
    }).fetch(CF);
    expect(w2.waited).toEqual([1000, 2000]);
  });

  it("a request outside the Cloudflare API is not retried", async () => {
    const { waited, sleep } = recordBackoff();
    const a = cfApiFetch(async () => res(429), { sleep });
    expect((await a.fetch("https://inventory.example/installs")).status).toBe(
      429,
    );
    expect(waited).toEqual([]);
  });

  it("retries out: InfraError, and later Cloudflare requests are refused unsent", async () => {
    const { sleep } = recordBackoff();
    let sent = 0;
    const a = cfApiFetch(
      async () => {
        sent++;
        return res(429, { "retry-after": "1" });
      },
      { sleep },
    );
    const e = await a.fetch(CF).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(InfraError);
    expect(a.limited()).toBe(e);
    const before = sent;
    await expect(a.fetch(CF)).rejects.toBe(e);
    expect(sent).toBe(before);
  });

  it("a Retry-After past the scan's wait budget is infra at once", async () => {
    const { waited, sleep } = recordBackoff();
    const a = cfApiFetch(async () => res(429, { "retry-after": "30" }), {
      sleep,
      waitBudgetMs: 10_000,
    });
    await expect(a.fetch(CF)).rejects.toBeInstanceOf(InfraError);
    expect(waited).toEqual([]);
  });

  it("the read's abort signal ends a 429 wait as infra, not as a timeout", async () => {
    const ac = new AbortController();
    // A wait that never ends on its own; the abort must cut it short.
    const pending = () => new Promise<void>(() => {});
    const a = cfApiFetch(async () => res(429, { "retry-after": "5" }), {
      sleep: pending,
    });
    const p = a.fetch(CF, { signal: ac.signal });
    queueMicrotask(() => ac.abort(new DOMException("t", "TimeoutError")));
    const e = await p.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(InfraError);
    expect((e as Error).name).not.toBe("TimeoutError");
    // An already-aborted signal does not start the wait either.
    const b = cfApiFetch(async () => res(429), { sleep: pending });
    await expect(
      b.fetch(CF, { signal: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(InfraError);
  });

  const limitedWorld = async () => {
    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    const { fetch } = await serve(w);
    const limited: typeof fetch = (i, init) =>
      String(i).startsWith("https://api.cloudflare.com/")
        ? Promise.resolve(res(429, { "retry-after": "1" }))
        : fetch(i, init);
    return { w, limited };
  };

  it("prodClean with a 429 that never lifts: infra through the guard, not a fail", async () => {
    const { limited } = await limitedWorld();
    const { waited, sleep } = recordBackoff();
    const e = await guard(() =>
      prodClean(probe(), {
        fetch: limited,
        pubkey: PUB,
        inventoryBearer: JWT,
        sleep,
      }),
    );
    expect(e).toBeInstanceOf(InfraError);
    expect(String((e as Error).message)).toMatch(/429/);
    expect(
      levelOf("failed", undefined, [e as { message?: unknown }]).level,
    ).toBe("infra");
    expect(waited.length).toBe(3);
  });

  it("a 429 that lifts after Retry-After still passes", async () => {
    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    const { fetch } = await serve(w);
    let first = true;
    const once: typeof fetch = (i, init) => {
      if (first && String(i).startsWith("https://api.cloudflare.com/")) {
        first = false;
        return Promise.resolve(res(429, { "retry-after": "1" }));
      }
      return fetch(i, init);
    };
    const { waited, sleep } = recordBackoff();
    const r = await prodClean(probe(), {
      fetch: once,
      pubkey: PUB,
      inventoryBearer: JWT,
      sleep,
    });
    expect(r).toEqual({ level: "pass", releases: 1, installs: 1 });
    expect(waited).toEqual([1000]);
  });

  it("a finding beside a 429 wins; so does a non-verdict fail", async () => {
    const dirty = new ProdDirty("install_dirty", "x");
    const unreachable = new ProdDirty("unreachable", "y");
    const limited = new InfraError("429");
    const cf0 = new CfError("GET", "/x", 0, "network: InfraError");
    const run = (errs: unknown[]) =>
      forEachLimit(
        errs,
        errs.length,
        async (e) => {
          throw e;
        },
        (e) => e instanceof ProdDirty && e.code === "install_dirty",
      ).then(
        () => null,
        (x: unknown) => x,
      );
    // Index order must not decide: the 429 comes first every time.
    expect(await run([limited, dirty])).toBe(dirty);
    expect(await run([cf0, dirty])).toBe(dirty);
    expect(await run([limited, unreachable])).toBe(unreachable);
    expect(await run([cf0, unreachable, dirty])).toBe(dirty);
    expect(await run([limited, cf0])).toBe(limited);
  });
});

describe("prodClean releaseCheck: floor (cloud #641)", () => {
  const floorWorld = () => {
    const w = cleanWorld();
    w.objects?.set("releases/floor.json", signedFloor());
    return w;
  };
  const checkFloorMode = async (
    w: World,
    o: {
      inventory?: boolean;
      inventoryBearer?: string | (() => Promise<string>);
    } = {},
  ) => {
    const { fetch } = await serve(w);
    return prodClean(probe(o), {
      fetch,
      pubkey: PUB,
      releaseCheck: "floor",
      ...(o.inventoryBearer !== undefined
        ? { inventoryBearer: o.inventoryBearer }
        : bearerOf(o)),
    });
  };

  it("verifies releases/floor.json and active installs with zero R2 bucket listings", async () => {
    const w = floorWorld();
    for (let i = 0; i < 5; i++) publish(w, { version: `1.0.${i}` });
    const r = await checkFloorMode(w);
    expect(r).toEqual({ level: "pass", releases: 0, installs: 1 });
    const r2Paths = (w.seen ?? []).filter((p) => p.includes("/r2/buckets/"));
    expect(r2Paths).toEqual([
      `/client/v4/accounts/${ACCT}/r2/buckets/${BUCKET}/objects/releases%2Ffloor.json`,
    ]);
    expect(w.seen).toContain("/installs");
    expect(w.seen).toContain("/healthz");
  });

  it("does not scan historical releases in floor mode (full prodClean still catches them)", async () => {
    const w = floorWorld();
    publish(w, { version: "1.0.0", js: `const q = "${HOOK_SQL_MARKERS[0]}";` });
    expect(await checkFloorMode(w)).toEqual({
      level: "pass",
      releases: 0,
      installs: 1,
    });
    expect(await failCode(check(w))).toBe("release_dirty");
  });

  it("missing bucket fails bucket_missing", async () => {
    const w = cleanWorld();
    w.objects = null;
    expect(await failCode(checkFloorMode(w))).toBe("bucket_missing");
  });

  it("existing bucket with missing releases/floor.json fails release_dirty without listing releases/", async () => {
    const w = cleanWorld();
    publish(w, { version: "1.0.0" });
    expect(await failCode(checkFloorMode(w))).toBe("release_dirty");
    const listUrls = (w.urls ?? []).filter(
      (u) => u.includes("/objects?") && u.includes("prefix="),
    );
    expect(listUrls).toHaveLength(1);
    expect(new URL(listUrls[0] as string).searchParams.get("prefix")).toBe(
      "releases/floor.json",
    );
  });

  it("tampered, wrong-key, wrong-env or malformed releases/floor.json fails release_dirty", async () => {
    const badFloors = [
      signedFloor({ key: generateKeyPairSync("ed25519").privateKey }),
      signedFloor({ env: "staging" }),
      new TextEncoder().encode("not json"),
      new TextEncoder().encode("{}"),
    ];
    for (const bad of badFloors) {
      const w = cleanWorld();
      w.objects?.set("releases/floor.json", bad);
      expect(await failCode(checkFloorMode(w))).toBe("release_dirty");
    }
  });

  it("active prod install hooks, DOCS_PREVIEW, installId mismatch and unreachable /healthz still fail", async () => {
    const wHook = floorWorld();
    wHook.healthz = { ok: true, installId: ID, testHooks: true };
    expect(await failCode(checkFloorMode(wHook))).toBe("install_dirty");

    const wId = floorWorld();
    wId.healthz = { ok: true, installId: "iother000000" };
    expect(await failCode(checkFloorMode(wId))).toBe("install_dirty");

    const wKey = floorWorld();
    wKey.secretNames = ["SESSION_SECRET", "TEST_HOOK_KEY"];
    expect(await failCode(checkFloorMode(wKey))).toBe("install_dirty");

    const wDocs = floorWorld();
    wDocs.bindings = ["DB", "DOCS_PREVIEW"];
    expect(await failCode(checkFloorMode(wDocs))).toBe("install_dirty");

    const wDown = floorWorld();
    wDown.healthzStatus = 503;
    expect(await failCode(checkFloorMode(wDown))).toBe("unreachable");
  });

  it("unconfigured probe fails before any request, and bearer fn runs after floor check", async () => {
    let calls = 0;
    const f = (async () => {
      calls++;
      throw new Error("no");
    }) as unknown as typeof fetch;
    expect(
      await failCode(prodClean(undefined, { fetch: f, releaseCheck: "floor" })),
    ).toBe("not_configured");
    expect(
      await failCode(
        prodClean(probe({ inventory: false }), {
          fetch: f,
          releaseCheck: "floor",
        }),
      ),
    ).toBe("inventory_unconfigured");
    expect(calls).toBe(0);

    const w = floorWorld();
    let sawFloorBeforeMint = false;
    await checkFloorMode(w, {
      inventoryBearer: async () => {
        sawFloorBeforeMint = (w.seen ?? []).some((p) =>
          p.endsWith("/releases%2Ffloor.json"),
        );
        return JWT;
      },
    });
    expect(sawFloorBeforeMint).toBe(true);
  });

  it("rehearsal: interrupted publish or pre-cutover stage-prod leftover fails full prodClean, then cleanPartialRelease restores pass", async () => {
    for (const scenario of [
      { name: "interrupted regular publish", partial: false },
      { name: "pre-cutover stage-prod leftover", partial: true },
    ] as const) {
      const w = floorWorld();
      publish(w, { version: "0.34.0" });
      w.objects?.delete("releases/0.34.0/release/record.sig.json");
      if (scenario.partial)
        w.objects?.delete("releases/0.34.0/release/modules/index.js");
      publish(w, { version: "0.34.1" });

      // Floor-only smoke passes; full audit flags 0.34.0 by version.
      expect(await checkFloorMode(w)).toEqual({
        level: "pass",
        releases: 0,
        installs: 1,
      });
      const dirty = await check(w).catch((x: unknown) => x);
      expect(dirty, scenario.name).toBeInstanceOf(ProdDirty);
      expect((dirty as ProdDirty).code, scenario.name).toBe("release_dirty");
      expect((dirty as ProdDirty).message, scenario.name).toContain("0.34.0");

      // Tag-scoped recovery over the same in-memory bucket via real r2S3Client.
      const { fetch: cfFetch } = await serve(w);
      const cf = cfClient({ accountId: ACCT, token: "t", fetch: cfFetch });
      const etags = new Map<string, string>();
      let seq = 0;
      const s3Fetch: typeof fetch = async (input, init) => {
        const u = new URL(input instanceof Request ? input.url : String(input));
        const key = decodeURIComponent(u.pathname.slice(`/${BUCKET}/`.length));
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        const objs = w.objects as Map<string, Uint8Array>;
        if (method === "GET") {
          const b = objs.get(key);
          if (!b) return new Response("", { status: 404 });
          return new Response(Buffer.from(b), {
            status: 200,
            headers: { etag: `"${etags.get(key) ?? "e0"}"` },
          });
        }
        if (method === "HEAD") {
          const b = objs.get(key);
          if (!b) return new Response("", { status: 404 });
          return new Response(null, {
            status: 200,
            headers: {
              "content-length": String(b.length),
              etag: `"${etags.get(key) ?? "e0"}"`,
            },
          });
        }
        if (method === "PUT") {
          if (headers.get("if-none-match") === "*" && objs.has(key))
            return new Response("<Code>PreconditionFailed</Code>", {
              status: 412,
            });
          const ifMatch = headers.get("if-match")?.replace(/^"|"$/g, "");
          if (ifMatch !== undefined && etags.get(key) !== ifMatch)
            return new Response("<Code>PreconditionFailed</Code>", {
              status: 412,
            });
          const raw = init?.body;
          const bytes =
            raw instanceof Uint8Array
              ? new Uint8Array(raw)
              : new Uint8Array(await new Response(raw).arrayBuffer());
          const etag = `e${++seq}`;
          objs.set(key, bytes);
          etags.set(key, etag);
          return new Response("", {
            status: 200,
            headers: { etag: `"${etag}"` },
          });
        }
        if (method === "DELETE") {
          objs.delete(key);
          etags.delete(key);
          return new Response(null, { status: 204 });
        }
        return new Response("", { status: 405 });
      };
      const r2 = r2S3Client({
        accountId: ACCT,
        env: "prod",
        credentials: { accessKeyId: "ak", secretAccessKey: "sk" },
        fetch: s3Fetch,
        sleep: async () => {},
      });
      await probeR2Conditionals(r2, "prod");
      const beforeUrls = (w.urls ?? []).length;
      const cleaned = await cleanPartialRelease({
        cf,
        r2,
        env: "prod",
        version: "0.34.0",
      });
      expect(cleaned, scenario.name).toEqual({
        version: "0.34.0",
        deleted: scenario.partial ? 1 : 2,
      });
      const cleanLists = (w.urls ?? [])
        .slice(beforeUrls)
        .filter((u) => u.includes("/objects?"));
      expect(
        cleanLists.map((u) => new URL(u).searchParams.get("prefix")),
        scenario.name,
      ).toEqual(["releases/0.34.0/"]);
      // No R2 lock objects are written or left behind.
      expect(
        [...(w.objects?.keys() ?? [])].filter((k) => k.startsWith("locks/")),
        scenario.name,
      ).toEqual([]);

      // Second full audit passes with 0.34.1 and floor intact.
      expect(await check(w), scenario.name).toEqual({
        level: "pass",
        releases: 1,
        installs: 1,
      });
    }
  });
});

// cloud #729: with the prod probe off (REDLINE_NO_PROD=1, a release drill) the
// target list never has a prod entry, prod token files on disk are ignored,
// and the prod-clean guard answers not-applicable without a single request.
describe("REDLINE_NO_PROD=1: no production entry (#729)", () => {
  const t = (n: string, d: string) => ({
    name: n,
    installId: n,
    app: `https://${n}.open-artifacts-staging.app`,
    content: `https://${n}.open-artifacts-staging.page`,
    testDomain: d,
  });
  const targets = (prod: boolean, env: Record<string, string>) => {
    const s = secretDir({
      REDLINE_RL_A_HOOK_KEY: "a".repeat(40),
      REDLINE_RL_B_HOOK_KEY: "b".repeat(40),
      REDLINE_PROD_R2_TOKEN: "r2-token",
      REDLINE_PROD_SCRIPTS_TOKEN: "scripts-token",
    });
    try {
      return parseTargets({
        REDLINE_PROD_ACCOUNT_ID: ACCT,
        ...env,
        REDLINE_TARGETS: JSON.stringify({
          secretsDir: s.dir,
          a: t("rl-a", "oa-redline-a.fyi"),
          b: t("rl-b", "oa-redline-c.fyi"),
          ...(prod
            ? { prod: { inventoryUrl: "https://inventory.example" } }
            : {}),
        }),
      });
    } finally {
      s.cleanup();
    }
  };

  it("today: the token files alone make a prod probe", () => {
    expect(targets(false, {}).prod).toBeDefined();
    expect(targets(false, {}).noProd).toBeUndefined();
  });

  it("off: the token files are ignored and there is no prod entry", () => {
    const T = targets(false, { REDLINE_NO_PROD: "1" });
    expect(T.prod).toBeUndefined();
    expect(T.noProd).toBe(true);
  });

  it("off: a prod entry in REDLINE_TARGETS is refused", () => {
    expect(() => targets(true, { REDLINE_NO_PROD: "1" })).toThrow(
      /prod.*REDLINE_NO_PROD/,
    );
  });

  it("off: the guard is not-applicable with the exact reason and never calls the check", async () => {
    const check = vi.fn();
    expect(
      await guardProdClean({ mode: "staging", noProd: true }, check),
    ).toEqual({ level: "not-applicable", reason: NO_PROD_REASON });
    expect(check).not.toHaveBeenCalled();
  });
});

describe("guard > prod is clean timeout & OIDC refresh across >5m release scans (Refs #990)", () => {
  const makeJwt = (aud: string, expSec: number, jti: string) => {
    const b64 = (v: unknown) =>
      Buffer.from(JSON.stringify(v)).toString("base64url");
    return `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ aud, exp: expSec, jti })}.sig`;
  };

  const makeJobProbe = (jwtValue: string, mintUrl: string) => {
    const s = secretDir({
      REDLINE_RL_A_HOOK_KEY: "a".repeat(40),
      REDLINE_RL_B_HOOK_KEY: "b".repeat(40),
      REDLINE_PROD_R2_TOKEN: "r2-token",
      REDLINE_PROD_SCRIPTS_TOKEN: "scripts-token",
      [PROD_INVENTORY_OIDC_FILE]: jwtValue,
    });
    dispose.push(s.cleanup);
    const t = (n: string, d: string) => ({
      name: n,
      installId: n,
      app: `https://${n}.open-artifacts-staging.app`,
      content: `https://${n}.open-artifacts-staging.page`,
      testDomain: d,
    });
    const T = parseTargets({
      REDLINE_PROD_ACCOUNT_ID: ACCT,
      ACTIONS_ID_TOKEN_REQUEST_URL: mintUrl,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-actions-request-token",
      REDLINE_TARGETS: JSON.stringify({
        secretsDir: s.dir,
        a: t("rl-a", "oa-redline-a.fyi"),
        b: t("rl-b", "oa-redline-c.fyi"),
        prod: { inventoryUrl: "https://inventory.example" },
      }),
    });
    if (!T.prod) throw new Error("no prod probe");
    return {
      prod: T.prod,
      secretsDir: s.dir,
      jwtFile: join(s.dir, PROD_INVENTORY_OIDC_FILE),
    };
  };

  it("gives only guard > prod is clean a bounded timeout above 8m 02s while keeping LIVE_TEST_TIMEOUT_MS at 180s", async () => {
    expect(LIVE_TEST_TIMEOUT_MS).toBe(180_000);
    expect(PROD_CLEAN_GUARD_TIMEOUT_MS).toBeGreaterThan(8 * 60_000 + 2_000);
    expect(PROD_CLEAN_GUARD_TIMEOUT_MS).toBeLessThanOrEqual(15 * 60_000);

    const cfg = (await import("../vitest.live.config.ts")).default as {
      test: { testTimeout: number; hookTimeout: number };
    };
    expect(cfg.test.testTimeout).toBe(LIVE_TEST_TIMEOUT_MS);
    expect(cfg.test.hookTimeout).toBe(LIVE_TEST_TIMEOUT_MS);

    const guardSrc = readFileSync(
      join(import.meta.dirname, "../live/guard.test.ts"),
      "utf8",
    );
    const timeoutMatches = guardSrc.match(/PROD_CLEAN_GUARD_TIMEOUT_MS/g) ?? [];
    // Imported once and passed once to the `prod is clean` case only.
    expect(timeoutMatches).toHaveLength(2);
    expect(guardSrc).toMatch(
      /it\(\s*"prod is clean \(no test hooks on any prod install\)",[\s\S]*?PROD_CLEAN_GUARD_TIMEOUT_MS,\s*\);/,
    );
    expect(guardSrc).toContain("guardProdClean(T)");
    expect(guardSrc).not.toContain("releaseCheck");
  });

  it("reads REDLINE_PROD_INVENTORY_OIDC fresh after a release scan when the file is atomically rotated mid-scan", async () => {
    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    const { fetch } = await serve(w);

    const nowSec = Math.floor(Date.now() / 1000);
    const preScanJwt = makeJwt(AUDIENCES.prodInventory, nowSec + 300, "pre");
    const rotatedJwt = makeJwt(AUDIENCES.prodInventory, nowSec + 900, "rot");
    const { prod, jwtFile } = makeJobProbe(
      preScanJwt,
      "http://127.0.0.1:1/unused-mint",
    );

    expect(await prodInventoryBearer(prod)).toBe(preScanJwt);

    let rotated = false;
    const rotatingFetch: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!rotated && url.includes("/r2/buckets/")) {
        rotated = true;
        writeSecretFile(jwtFile, rotatedJwt);
      }
      return fetch(input, init);
    };

    const res = await prodClean(prod, { fetch: rotatingFetch, pubkey: PUB });
    expect(res).toEqual({ level: "pass", releases: 1, installs: 1 });
    expect(rotated).toBe(true);
    expect(w.inventoryAuth).toEqual([`Bearer ${rotatedJwt}`]);
    expect(w.inventoryAuth).not.toContain(`Bearer ${preScanJwt}`);
  });

  it("re-mints an expired 5m OIDC JWT after an 8m 02s release scan and sends the fresh token to /installs", async () => {
    const t0Ms = 1_800_000_000_000;
    const t0Sec = Math.floor(t0Ms / 1000);
    const preScanJwt = makeJwt(AUDIENCES.prodInventory, t0Sec + 300, "initial");
    const refreshedJwt = makeJwt(
      AUDIENCES.prodInventory,
      t0Sec + 8 * 60 + 2 + 300,
      "reminted",
    );

    let mintCalls = 0;
    const oidc = await fakeServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (
        u.searchParams.get("audience") === AUDIENCES.prodInventory &&
        req.headers.authorization === "bearer gh-actions-request-token"
      ) {
        mintCalls++;
        return json(res, 200, { value: refreshedJwt });
      }
      return json(res, 400, { error: "bad_request" });
    });
    dispose.push(() => oidc.close());

    const w = cleanWorld();
    publish(w, { version: "1.2.3" });
    const { fetch } = await serve(w);

    vi.useFakeTimers({ toFake: ["Date"], now: t0Ms });
    try {
      const { prod, secretsDir, jwtFile } = makeJobProbe(
        preScanJwt,
        `${oidc.origin}/token`,
      );
      let advanced = false;
      const slowScanFetch: typeof fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!advanced && url.includes("/r2/buckets/")) {
          advanced = true;
          // Simulate the measured 8m 02s release scan exceeding the 5m OIDC TTL.
          vi.advanceTimersByTime(8 * 60_000 + 2_000);
        }
        return fetch(input, init);
      };

      const res = await prodClean(prod, { fetch: slowScanFetch, pubkey: PUB });
      expect(res).toEqual({ level: "pass", releases: 1, installs: 1 });
      expect(advanced).toBe(true);
      expect(mintCalls).toBe(1);
      expect(w.inventoryAuth).toEqual([`Bearer ${refreshedJwt}`]);
      expect(readFileSync(jwtFile, "utf8").trim()).toBe(refreshedJwt);
      expect(readFileSync(join(secretsDir, MINTED_FILE), "utf8")).toContain(
        `${refreshedJwt}\n`,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("prodClean releaseCheck: sampled (cloud #1204)", () => {
  const hourMs = (utcHour: number) => Date.UTC(2027, 0, 2, utcHour, 17, 0, 0);

  const sampledWorld = (count: number) => {
    const w = cleanWorld();
    w.objects?.set("releases/floor.json", signedFloor());
    for (let i = 0; i < count; i++) publish(w, { version: `1.0.${i}` });
    return w;
  };

  const checkSampled = async (w: World, utcHour = 0) => {
    const { fetch } = await serve(w);
    return prodClean(probe(), {
      fetch,
      pubkey: PUB,
      inventoryBearer: JWT,
      releaseCheck: "sampled",
      now: () => hourMs(utcHour),
    });
  };

  /** Versions whose modules/index.js was downloaded via R2 object GET. */
  const moduleVersionsRead = (w: World): string[] => {
    const out: string[] = [];
    for (const p of w.seen ?? []) {
      const m = /\/objects\/(.+)$/.exec(p);
      if (!m) continue;
      const key = decodeURIComponent(m[1] as string);
      const vm = /^releases\/([^/]+)\/release\/modules\/index\.js$/.exec(key);
      if (vm?.[1]) out.push(vm[1]);
    }
    return out;
  };

  const dedicatedBindingsFor = (): Record<string, unknown>[] => [
    { name: "DB", type: "d1" },
    { name: "INSTALL_ID", type: "plain_text", text: ID },
    {
      name: "APP_HOST",
      type: "plain_text",
      text: "acme.open-artifacts.app",
    },
    {
      name: "CONTENT_HOST",
      type: "plain_text",
      text: "acme.open-artifacts.page",
    },
    ...(parseTemplate(TEMPLATE.toString()).durable_objects?.bindings ?? []).map(
      (b: object) => ({ ...b, type: "durable_object_namespace" }),
    ),
  ];

  it("exports expected sampling constants (5 recent, 24 hourly shards) and stable per-version shards", () => {
    expect(PROD_CLEAN_RECENT_RELEASES).toBe(5);
    expect(PROD_CLEAN_SAMPLE_SHARDS).toBe(24);
    for (let i = 0; i < 40; i++) {
      const v = `1.0.${i}`;
      const shard = releaseSampleShard(v);
      expect(Number.isInteger(shard)).toBe(true);
      expect(shard).toBeGreaterThanOrEqual(0);
      expect(shard).toBeLessThan(PROD_CLEAN_SAMPLE_SHARDS);
      expect(releaseSampleShard(v)).toBe(shard);
    }
  });

  it("empty bucket passes with 0 releases; missing bucket fails bucket_missing", async () => {
    const empty = cleanWorld();
    empty.installs = [];
    expect(await checkSampled(empty)).toEqual({
      level: "pass",
      releases: 0,
      installs: 0,
    });

    const missing = cleanWorld();
    missing.objects = null;
    expect(await failCode(checkSampled(missing))).toBe("bucket_missing");
  });

  it("always verifies releases/floor.json when bucket is non-empty", async () => {
    const noFloor = cleanWorld();
    publish(noFloor, { version: "1.0.0" });
    expect(await failCode(checkSampled(noFloor))).toBe("release_dirty");

    const badFloor = sampledWorld(3);
    badFloor.objects?.set(
      "releases/floor.json",
      signedFloor({ key: generateKeyPairSync("ed25519").privateKey }),
    );
    expect(await failCode(checkSampled(badFloor))).toBe("release_dirty");
  });

  it("enforces all bucket-wide invariants even on older versions outside the hour slice", async () => {
    // 1. Unexpected key anywhere in releases/
    const wKey = sampledWorld(30);
    wKey.objects?.set("releases/stray.txt", new Uint8Array([1]));
    expect(await failCode(checkSampled(wKey, 0))).toBe("release_dirty");

    // 2. Non-release (redline) variant on an older version outside hour 0 slice (1.0.10)
    const wVar = sampledWorld(30);
    publish(wVar, { version: "1.0.10", variant: "redline" });
    await expect(checkSampled(wVar, 0)).rejects.toThrow(
      /variant redline in prod/,
    );

    // 3. Too many staged versions (> MAX_STAGED = 5)
    const wManyStaged = sampledWorld(10);
    for (let i = 1; i <= 6; i++) {
      publish(wManyStaged, { version: `2.0.${i}` });
      wManyStaged.objects?.delete(`releases/2.0.${i}/release/record.sig.json`);
    }
    expect(await failCode(checkSampled(wManyStaged, 0))).toBe("release_dirty");

    // 4. Staged (record-less) version older than a recorded version
    const wOldStaged = sampledWorld(30);
    wOldStaged.objects?.delete("releases/1.0.10/release/record.sig.json");
    expect(await failCode(checkSampled(wOldStaged, 0))).toBe("release_dirty");

    // 5. Dirty staged version (newer than all recorded) is still scanned via checkStaged
    const wDirtyStaged = sampledWorld(10);
    publish(wDirtyStaged, {
      version: "2.0.0",
      js: `const q = "${HOOK_SQL_MARKERS[0]}";`,
    });
    wDirtyStaged.objects?.delete("releases/2.0.0/release/record.sig.json");
    expect(await failCode(checkSampled(wDirtyStaged, 0))).toBe("release_dirty");
  });

  it("always verifies the newest 5 releases every hour and covers 100% of 35 historical releases across 24 UTC hours with bounded R2 GETs", async () => {
    const TOTAL = 35;
    const newestFive = ["1.0.34", "1.0.33", "1.0.32", "1.0.31", "1.0.30"];
    const olderList = Array.from({ length: TOTAL - 5 }, (_, i) => `1.0.${i}`);
    const olderExpected = new Set(olderList);
    const olderVerifiedAcrossDay = new Set<string>();
    const olderCounts = new Map<string, number>();

    for (let hour = 0; hour < PROD_CLEAN_SAMPLE_SHARDS; hour++) {
      const w = sampledWorld(TOTAL);
      const r = await checkSampled(w, hour);
      const checked = moduleVersionsRead(w);

      // Floor was verified on every hourly run.
      expect(
        (w.seen ?? []).some((p) => p.endsWith("/releases%2Ffloor.json")),
      ).toBe(true);
      // Newest 5 are ALWAYS full-verified every hour.
      for (const v of newestFive) {
        expect(checked, `hour ${hour} missing recent ${v}`).toContain(v);
      }
      // Older slice matches stable per-version shard and stays tightly bounded.
      const expectedOlderThisHour = olderList
        .filter((v) => releaseSampleShard(v) === hour)
        .sort();
      const olderThisHour = checked
        .filter((v) => !newestFive.includes(v))
        .sort();
      expect(olderThisHour).toEqual(expectedOlderThisHour);
      expect(checked.length).toBeLessThan(TOTAL);
      expect(r).toEqual({
        level: "pass",
        releases: checked.length,
        installs: 1,
      });

      for (const v of olderThisHour) {
        olderVerifiedAcrossDay.add(v);
        olderCounts.set(v, (olderCounts.get(v) ?? 0) + 1);
      }
    }

    // 100% of all older historical releases verified exactly once in 24 hours.
    expect(olderVerifiedAcrossDay).toEqual(olderExpected);
    for (const v of olderExpected) {
      expect(olderCounts.get(v), `version ${v} count`).toBe(1);
    }
  });

  it("publishing a new release mid-day never breaks 24-hour coverage of any version", async () => {
    const verifiedAcrossDay = new Set<string>();
    for (let hour = 0; hour < PROD_CLEAN_SAMPLE_SHARDS; hour++) {
      const w = sampledWorld(hour < 12 ? 35 : 36);
      const r = await checkSampled(w, hour);
      expect(r.level).toBe("pass");
      for (const v of moduleVersionsRead(w)) {
        verifiedAcrossDay.add(v);
      }
    }
    const all36 = new Set(Array.from({ length: 36 }, (_, i) => `1.0.${i}`));
    expect(verifiedAcrossDay).toEqual(all36);
  });

  it("full-verifies any live prod install's older version even outside newest 5 and outside the current hour slice", async () => {
    // 35 versions (1.0.0..1.0.34). Newest 5 = 1.0.34..1.0.30.
    // Pick an hour guaranteed NOT equal to releaseSampleShard(OLD_LIVE).
    const OLD_LIVE = "1.0.15";
    const TEST_HOUR =
      (releaseSampleShard(OLD_LIVE) + 1) % PROD_CLEAN_SAMPLE_SHARDS;
    const olderInTestHour = Array.from(
      { length: 30 },
      (_, i) => `1.0.${i}`,
    ).filter((v) => releaseSampleShard(v) === TEST_HOUR);
    const BASE_COUNT = PROD_CLEAN_RECENT_RELEASES + olderInTestHour.length;

    // Case 1: Dedicated live install running 1.0.15 -> clean passes & verifies 1.0.15 modules.
    const wDed = sampledWorld(35);
    wDed.topologyVersion = 1;
    wDed.installs = [
      {
        id: ID,
        appHost: "acme.open-artifacts.app",
        contentHost: "acme.open-artifacts.page",
        state: "active",
        testHooks: false,
        mode: "serving",
        topology: "dedicated",
        version: OLD_LIVE,
      },
    ];
    wDed.dedicatedBindings = dedicatedBindingsFor();
    wDed.healthz = { ok: true, installId: ID, version: OLD_LIVE };
    const rDed = await checkSampled(wDed, TEST_HOUR);
    const checkedDed = moduleVersionsRead(wDed);
    expect(checkedDed).toContain(OLD_LIVE);
    expect(rDed).toEqual({
      level: "pass",
      releases: BASE_COUNT + 1,
      installs: 1,
    });

    // Case 2: Tampered/hook-SQL release on 1.0.15 is caught immediately on TEST_HOUR!
    const wDedDirty = sampledWorld(35);
    publish(wDedDirty, {
      version: OLD_LIVE,
      js: `const q = "${HOOK_SQL_MARKERS[0]}";`,
    });
    wDedDirty.topologyVersion = 1;
    wDedDirty.installs = wDed.installs;
    wDedDirty.dedicatedBindings = dedicatedBindingsFor();
    wDedDirty.healthz = { ok: true, installId: ID, version: OLD_LIVE };
    expect(await failCode(checkSampled(wDedDirty, TEST_HOUR))).toBe(
      "release_dirty",
    );

    // Case 3: Shared live install (oa-p-shared-app tagged v1.0.15) -> verifies 1.0.15 modules.
    const wShared = sampledWorld(35);
    wShared.topologyVersion = 1;
    wShared.installs = [
      {
        id: ID,
        appHost: "acme.open-artifacts.app",
        contentHost: "acme.open-artifacts.page",
        state: "active",
        testHooks: false,
        mode: "serving",
        topology: "shared",
      },
    ];
    wShared.sharedApp = { secretNames: [], bindings: [] };
    wShared.appTag = `v${OLD_LIVE}`;
    wShared.platformTag = `v${OLD_LIVE}`;
    wShared.healthz = { ok: true, installId: ID, version: OLD_LIVE };
    const rShared = await checkSampled(wShared, TEST_HOUR);
    expect(moduleVersionsRead(wShared)).toContain(OLD_LIVE);
    expect(rShared).toEqual({
      level: "pass",
      releases: BASE_COUNT + 1,
      installs: 1,
    });

    // Case 4: Legacy install reporting version on /healthz -> verifies 1.0.15 modules.
    const wLegacy = sampledWorld(35);
    wLegacy.healthz = { ok: true, installId: ID, version: OLD_LIVE };
    const rLegacy = await checkSampled(wLegacy, TEST_HOUR);
    expect(moduleVersionsRead(wLegacy)).toContain(OLD_LIVE);
    expect(rLegacy).toEqual({
      level: "pass",
      releases: BASE_COUNT + 1,
      installs: 1,
    });

    // Case 5: Live install running a version ALREADY in newest 5 is not double-checked.
    const wRecent = sampledWorld(35);
    wRecent.healthz = { ok: true, installId: ID, version: "1.0.34" };
    const rRecent = await checkSampled(wRecent, TEST_HOUR);
    expect(
      moduleVersionsRead(wRecent).filter((v) => v === "1.0.34"),
    ).toHaveLength(1);
    expect(rRecent).toEqual({
      level: "pass",
      releases: BASE_COUNT,
      installs: 1,
    });
  });

  it("default releaseCheck (undefined / 'all') still full-verifies every release unchanged", async () => {
    const w1 = sampledWorld(12);
    const r1 = await check(w1);
    expect(r1).toEqual({ level: "pass", releases: 12, installs: 1 });
    expect(moduleVersionsRead(w1)).toHaveLength(12);

    const w2 = sampledWorld(12);
    const { fetch } = await serve(w2);
    const r2 = await prodClean(probe(), {
      fetch,
      pubkey: PUB,
      inventoryBearer: JWT,
      releaseCheck: "all",
    });
    expect(r2).toEqual({ level: "pass", releases: 12, installs: 1 });
    expect(moduleVersionsRead(w2)).toHaveLength(12);
  });
});
