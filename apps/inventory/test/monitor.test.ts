import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundleSha256,
  CfError,
  canonicalJson,
  platformNames,
  sha256Hex,
  TEST_HOOKS_DEFINE,
} from "@oa/provision";
import { afterEach, describe, expect, it } from "vitest";
import { InfraError } from "../../../tests/redline/src/fetch-timeout.ts";
import { releaseSampleShard } from "../../../tests/redline/src/prod.ts";
import {
  asFail,
  formatCfDetail,
  formatInfraDetail,
  REDLINE_TOKEN_WARN_MS,
  run,
  SCHEDULER_STALE_MS,
} from "../scripts/prodclean-monitor.ts";
import { notFound } from "../src/http.ts";

const NOW = Date.parse("2026-10-31T12:00:00Z");
const ACCT = "0123456789abcdef0123456789abcdef";
const BUCKET = platformNames("prod").releases;
const ID = "iabcdefghijk";
const HOST = "acme.open-artifacts.app";
const INV = "https://oa-p-inventory.example.workers.dev";
const MINT = "https://pipelines.actions.test/idtoken?api-version=2.0";
const JWT =
  "eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJodHRwczovL29hLXAtaW52ZW50b3J5In0.c2lnbmF0dXJl";
const REQ_TOKEN = "gh-request-token-value";
const R2_TOKEN = "r2-token-value";
const SCRIPTS_TOKEN = "scripts-token-value";
const NO_END = "prod-clean: warning: a red-line prod token has no end date";
// The only public lines: the optional no-end-date warning, then the result.
const LINE =
  /^(prod-clean: warning: a red-line prod token has no end date\n)?prod-clean: (pass|fail \([a-z][a-z0-9_]{0,39}\))\n$/;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function secrets() {
  const d = mkdtempSync(join(tmpdir(), "oa-monitor-test-"));
  dirs.push(d);
  writeFileSync(join(d, "REDLINE_PROD_R2_TOKEN"), R2_TOKEN, { mode: 0o600 });
  writeFileSync(join(d, "REDLINE_PROD_SCRIPTS_TOKEN"), SCRIPTS_TOKEN, {
    mode: 0o600,
  });
  return d;
}

const baseEnv = () => ({
  INVENTORY_URL: INV,
  INVENTORY_OIDC_AUDIENCE: "https://oa-p-inventory",
  REDLINE_PROD_ACCOUNT_ID: ACCT,
  REDLINE_PROD_SECRETS_DIR: secrets(),
  ACTIONS_ID_TOKEN_REQUEST_URL: MINT,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQ_TOKEN,
});

interface World {
  mint: number | { value?: unknown };
  health: number | { schedulerTickAt: number | null };
  installs: object[];
  healthz: Record<string, unknown>;
  tokens: Record<string, { status: string; expires_on?: string } | number>;
  report: number;
  r2Throws?: boolean | (() => Error);
  r2RateLimited?: boolean;
  installsThrows?: () => Error;
  objects?: Map<string, Uint8Array>;
}

const world = (): World => ({
  mint: { value: JWT },
  health: { schedulerTickAt: NOW - 60_000 },
  installs: [],
  healthz: { ok: true, installId: ID },
  tokens: {
    [R2_TOKEN]: { status: "active", expires_on: "2027-10-01T00:00:00Z" },
    [SCRIPTS_TOKEN]: { status: "active", expires_on: "2027-10-01T00:00:00Z" },
  },
  report: 204,
});

const res = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A fake GitHub id-token endpoint, Cloudflare API, inventory and /healthz. */
function fake(w: World) {
  const calls: { url: string; auth: string | null; body?: string }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({
      url,
      auth,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    const u = new URL(url);
    if (url.startsWith("https://pipelines.actions.test/")) {
      if (auth !== `bearer ${REQ_TOKEN}`) return res(401);
      return typeof w.mint === "number" ? res(w.mint) : res(200, w.mint);
    }
    if (u.origin === INV) {
      // Inventory refuses a bad bearer with its unknown-route 404 (#1016).
      if (auth !== `Bearer ${JWT}`) return notFound();
      if (u.pathname === "/health")
        return typeof w.health === "number"
          ? res(w.health)
          : res(200, w.health);
      if (u.pathname === "/installs") {
        if (w.installsThrows) throw w.installsThrows();
        return res(200, { installs: w.installs });
      }
      if (u.pathname === "/prodclean") return res(w.report);
    }
    if (u.origin === "https://api.cloudflare.com") {
      const p = u.pathname;
      if (p.endsWith("/tokens/verify")) {
        const t = w.tokens[(auth ?? "").replace("Bearer ", "")];
        if (!t || typeof t === "number")
          return res(typeof t === "number" ? t : 401);
        return res(200, { success: true, result: t });
      }
      const r2Base = `/client/v4/accounts/${ACCT}/r2/buckets/${BUCKET}/objects`;
      if (p === r2Base) {
        if (w.r2Throws) {
          throw typeof w.r2Throws === "function"
            ? w.r2Throws()
            : new TypeError("fetch failed");
        }
        if (w.r2RateLimited)
          return new Response("{}", {
            status: 429,
            headers: { "retry-after": "1" },
          });
        const prefix = u.searchParams.get("prefix") ?? "";
        const result = [...(w.objects ?? new Map())]
          .filter(([k]) => k.startsWith(prefix))
          .map(([key, b]) => ({ key, size: b.length, etag: "e" }));
        return res(200, {
          success: true,
          result,
          result_info: { is_truncated: false },
        });
      }
      if (p.startsWith(`${r2Base}/`)) {
        const key = decodeURIComponent(p.slice(r2Base.length + 1));
        const b = w.objects?.get(key);
        if (!b) return res(404, { success: false });
        return new Response(Buffer.from(b), {
          status: 200,
          headers: { etag: '"e"' },
        });
      }
      const script = `/client/v4/accounts/${ACCT}/workers/dispatch/namespaces/oa-prod/scripts/oa-p-${ID}`;
      if (p === `${script}/secrets`)
        return res(200, { success: true, result: [] });
      if (p === `${script}/settings`)
        return res(200, { success: true, result: { bindings: [] } });
    }
    if (u.origin === `https://${HOST}` && u.pathname === "/healthz")
      return res(200, w.healthz);
    return res(404);
  }) as typeof fetch;
  return { f, calls };
}

async function monitor(
  w: World,
  env: Record<string, string | undefined> = baseEnv(),
  now = NOW,
  extra: { pubkey?: string; sleep?: (ms: number) => Promise<void> } = {},
) {
  const { f, calls } = fake(w);
  const out: string[] = [];
  const code = await run(
    env,
    { out: (l) => out.push(`${l}\n`) },
    { fetch: f, now: () => now, ...extra },
  );
  const text = out.join("");
  // The fixed public lines only: the optional warning, then the result.
  expect(text).toMatch(LINE);
  for (const leak of [ID, HOST, ACCT, JWT, REQ_TOKEN, R2_TOKEN, SCRIPTS_TOKEN])
    expect(text).not.toContain(leak);
  // The JWT is a header, never in a URL.
  for (const c of calls) expect(c.url).not.toContain(JWT);
  for (const c of calls) expect(c.url).not.toContain(REQ_TOKEN);
  const posted = calls
    .filter((c) => c.url === `${INV}/prodclean`)
    .map((c) => JSON.parse(c.body ?? "null"));
  const lines = text.trimEnd().split("\n");
  return {
    code,
    line: lines.at(-1) ?? "",
    warned: lines.length === 2 && lines[0] === NO_END,
    posted,
    calls,
  };
}

const dirtyInstall = (w: World, contentHost = "acme.open-artifacts.page") => {
  w.installs = [
    {
      id: ID,
      appHost: HOST,
      contentHost,
      state: "active",
      testHooks: false,
      mode: "serving",
    },
  ];
  w.healthz = { ok: true, installId: ID, testHooks: true };
};

describe("prodclean-monitor", () => {
  it("a clean, configured prod with no release or install passes and reports", async () => {
    const r = await monitor(world());
    expect(r).toMatchObject({ code: 0, line: "prod-clean: pass" });
    expect(r.posted).toEqual([{ ok: true, code: "pass" }]);
    const mint = r.calls.find((c) => c.url.startsWith(MINT));
    expect(new URL(mint?.url ?? "").searchParams.get("audience")).toBe(
      "https://oa-p-inventory",
    );
  });

  it("mints a fresh JWT right before each inventory call (5-minute lifetime)", async () => {
    const r = await monitor(world());
    expect(r.code).toBe(0);
    // Each inventory request follows its own mint: none reuses an earlier one.
    const seq = r.calls
      .filter((c) => c.url.startsWith(MINT) || c.url.startsWith(INV))
      .map((c) => (c.url.startsWith(MINT) ? "mint" : new URL(c.url).pathname));
    for (const path of ["/installs", "/health", "/prodclean"]) {
      const i = seq.indexOf(path);
      expect(i, path).toBeGreaterThan(0);
      expect(
        seq.slice(0, i).filter((x) => x === "mint").length,
        path,
      ).toBeGreaterThan(seq.slice(0, i).filter((x) => x !== "mint").length);
    }
    expect(seq.filter((x) => x === "mint").length).toBe(4);
  });

  it("a dirty install: the code only in the line, the detail only in the report", async () => {
    const w = world();
    dirtyInstall(w);
    const r = await monitor(w);
    expect(r).toMatchObject({
      code: 1,
      line: "prod-clean: fail (install_dirty)",
    });
    expect(r.posted).toEqual([
      {
        ok: false,
        code: "install_dirty",
        installId: ID,
        detail: `prodClean ${ID}: /healthz testHooks is true`,
      },
    ]);
  });

  it("reports a mismatched legacy host pair before probing the tenant", async () => {
    const w = world();
    dirtyInstall(w, "other.open-artifacts.page");
    const r = await monitor(w);
    expect(r.line).toBe("prod-clean: fail (inventory_bad)");
    expect(r.posted).toMatchObject([{ ok: false, code: "inventory_bad" }]);
    expect(r.calls.some((c) => c.url.endsWith("/healthz"))).toBe(false);
  });

  for (const k of [
    "INVENTORY_URL",
    "INVENTORY_OIDC_AUDIENCE",
    "REDLINE_PROD_ACCOUNT_ID",
    "REDLINE_PROD_SECRETS_DIR",
  ])
    it(`${k} missing -> not_configured, no request`, async () => {
      const r = await monitor(world(), { ...baseEnv(), [k]: "" });
      expect(r).toMatchObject({
        code: 1,
        line: "prod-clean: fail (not_configured)",
      });
      expect(r.calls).toEqual([]);
    });

  it("an inventory URL that is not a bare https origin -> not_configured", async () => {
    for (const u of ["http://inv.example", `${INV}/installs`, "nope"]) {
      const r = await monitor(world(), { ...baseEnv(), INVENTORY_URL: u });
      expect(r.line).toBe("prod-clean: fail (not_configured)");
    }
  });

  it("no token files in the secrets dir -> not_configured", async () => {
    const empty = mkdtempSync(join(tmpdir(), "oa-monitor-test-"));
    dirs.push(empty);
    const r = await monitor(world(), {
      ...baseEnv(),
      REDLINE_PROD_SECRETS_DIR: empty,
    });
    expect(r.line).toBe("prod-clean: fail (not_configured)");
  });

  it("no id-token: missing request env, a refused mint, no JWT -> oidc_unavailable, nothing posted", async () => {
    const cases: [World["mint"], Record<string, string>][] = [
      [{ value: JWT }, { ACTIONS_ID_TOKEN_REQUEST_URL: "" }],
      [{ value: JWT }, { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" }],
      [500, {}],
      [{}, {}],
      [{ value: "not-a-jwt" }, {}],
    ];
    for (const [mint, over] of cases) {
      const r = await monitor({ ...world(), mint }, { ...baseEnv(), ...over });
      expect(r).toMatchObject({
        code: 1,
        line: "prod-clean: fail (oidc_unavailable)",
      });
      expect(r.posted).toEqual([]);
    }
  });

  it("the scheduler tick: absent fails; the window comes from SCHEDULER_STALE_MS", async () => {
    const at = (t: number | null) => ({
      ...world(),
      health: { schedulerTickAt: t },
    });
    expect((await monitor(at(null))).line).toBe(
      "prod-clean: fail (scheduler_absent)",
    );
    expect((await monitor(at(NOW - SCHEDULER_STALE_MS))).line).toBe(
      "prod-clean: pass",
    );
    const stale = await monitor(at(NOW - SCHEDULER_STALE_MS - 1));
    expect(stale.line).toBe("prod-clean: fail (scheduler_stale)");
    expect(stale.posted[0]).toMatchObject({
      ok: false,
      code: "scheduler_stale",
    });
  });

  it("an unreadable /health -> inventory_bad", async () => {
    expect((await monitor({ ...world(), health: 500 })).line).toBe(
      "prod-clean: fail (inventory_bad)",
    );
  });

  it("inventory refusing the bearer (its plain 404) -> inventory_bad", async () => {
    const r = await monitor({
      ...world(),
      mint: { value: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ5In0.b3RoZXI" },
    });
    expect(r).toMatchObject({
      code: 1,
      line: "prod-clean: fail (inventory_bad)",
    });
  });

  it("red-line token expiry: the window comes from REDLINE_TOKEN_WARN_MS", async () => {
    const exp = (t: number) => {
      const w = world();
      w.tokens[SCRIPTS_TOKEN] = {
        status: "active",
        expires_on: new Date(t).toISOString(),
      };
      return w;
    };
    expect((await monitor(exp(NOW + REDLINE_TOKEN_WARN_MS))).line).toBe(
      "prod-clean: pass",
    );
    expect((await monitor(exp(NOW + REDLINE_TOKEN_WARN_MS - 1))).line).toBe(
      "prod-clean: fail (redline_token_expiring)",
    );
  });

  it("an inactive, unverifiable or unreadable-expiry red-line token -> redline_token_invalid", async () => {
    for (const t of [
      { status: "disabled" },
      { status: "active", expires_on: "not-a-date" },
      401,
      500,
    ]) {
      const w = world();
      w.tokens[R2_TOKEN] = t;
      const r = await monitor(w);
      expect(r.line).toBe("prod-clean: fail (redline_token_invalid)");
      expect(r.warned).toBe(false);
    }
  });

  it("a red-line token with no end date passes, with one warning line naming no token", async () => {
    const w = world();
    w.tokens[R2_TOKEN] = { status: "active" };
    const r = await monitor(w);
    expect(r).toMatchObject({
      code: 0,
      line: "prod-clean: pass",
      warned: true,
    });
    expect(r.posted).toEqual([{ ok: true, code: "pass" }]);
    // Both without one: still the one warning line.
    w.tokens[SCRIPTS_TOKEN] = { status: "active" };
    const both = await monitor(w);
    expect(both).toMatchObject({ code: 0, warned: true });
    // A clean pass with end dates prints no warning.
    expect((await monitor(world())).warned).toBe(false);
  });

  it("a dirty prod outranks a stale scheduler and an expiring token", async () => {
    const w = world();
    dirtyInstall(w);
    w.health = { schedulerTickAt: null };
    w.tokens[R2_TOKEN] = { status: "disabled" };
    expect((await monitor(w)).line).toBe("prod-clean: fail (install_dirty)");
  });

  it("an unexpected error -> error (status-0 CfError mapped to fixed category, never HTTP 0)", async () => {
    const r = await monitor({ ...world(), r2Throws: true });
    expect(r.line).toBe("prod-clean: fail (error)");
    expect(r.posted[0]).toMatchObject({
      ok: false,
      code: "error",
      detail: "CfError: network error",
    });
  });

  it("R2 list TimeoutError reports CfError: timeout (never HTTP 0) while stdout stays strictly prod-clean: fail (error)", async () => {
    const r = await monitor({
      ...world(),
      r2Throws: () =>
        new DOMException(
          "The operation was aborted due to timeout at /secret/path",
          "TimeoutError",
        ),
    });
    expect(r).toMatchObject({ code: 1, line: "prod-clean: fail (error)" });
    expect(r.posted).toEqual([
      {
        ok: false,
        code: "error",
        detail: "CfError: timeout",
      },
    ]);
  });

  it("InfraError maps known monitor causes to fixed allowlisted templates while stdout stays strictly prod-clean: fail (error)", async () => {
    // 1. Real prodClean InfraError on double ECONNRESET reading /installs
    const wNet = world();
    wNet.installsThrows = () =>
      Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
    const rNet = await monitor(wNet);
    expect(rNet).toMatchObject({ code: 1, line: "prod-clean: fail (error)" });
    expect(rNet.posted).toEqual([
      {
        ok: false,
        code: "error",
        detail: "InfraError: inventory no response twice (reset, then reset)",
      },
    ]);

    // 2. Real Cloudflare 429 rate-limit InfraError with fixed template in report only
    const w429 = world();
    w429.r2RateLimited = true;
    const r429 = await monitor(w429, baseEnv(), NOW, {
      sleep: async () => {},
    });
    expect(r429).toMatchObject({ code: 1, line: "prod-clean: fail (error)" });
    expect(r429.posted).toEqual([
      {
        ok: false,
        code: "error",
        detail: "InfraError: Cloudflare API 429 rate limited after 3 retries",
      },
    ]);
  });

  it("asFail / formatInfraDetail / formatCfDetail enforce strict fixed-template allowlists with opaque fallback", () => {
    // Known actionable InfraError shapes emit exact fixed templates (no raw paths/install IDs).
    expect(
      asFail(
        new InfraError(
          "prodClean Cloudflare API answered 429 (rate limited) after 3 retries",
        ),
      ).message,
    ).toBe("InfraError: Cloudflare API 429 rate limited after 3 retries");
    expect(
      formatInfraDetail(
        new InfraError(
          "prodClean Cloudflare API answered 429 (rate limited) after 1 retry",
        ),
      ),
    ).toBe("InfraError: Cloudflare API 429 rate limited after 1 retry");
    expect(
      asFail(
        new InfraError(
          "prodClean Cloudflare API answered 429 (rate limited) and the read's time ran out while waiting",
        ),
      ).message,
    ).toBe("InfraError: Cloudflare API 429 wait timed out");
    expect(
      asFail(new InfraError("prodClean inventory got no response (timeout)"))
        .message,
    ).toBe("InfraError: inventory no response (timeout)");
    expect(
      asFail(
        new InfraError(
          `prodClean ${ID} /healthz got no response twice (timeout, then ECONNRESET)`,
        ),
      ).message,
    ).toBe("InfraError: healthz no response twice (timeout, then reset)");
    expect(
      asFail(
        new InfraError(
          `prodClean ${ID} settings got no response (UND_ERR_CONNECT_TIMEOUT)`,
        ),
      ).message,
    ).toBe("InfraError: settings no response (timeout)");
    expect(
      asFail(
        new InfraError(
          "prodClean oa-p-shared-app deployments got no response (ENOTFOUND)",
        ),
      ).message,
    ).toBe("InfraError: deployments no response (dns)");
    expect(
      asFail(
        new InfraError(
          "prodClean oa-p-scheduler versions/01234567-89ab-cdef-0123-456789abcdef got no response (ECONNREFUSED)",
        ),
      ).message,
    ).toBe("InfraError: versions no response (refused)");
    expect(
      asFail(
        new InfraError(
          "prodClean Cloudflare GET got no response after its tries (network: TimeoutError)",
        ),
      ).message,
    ).toBe("InfraError: Cloudflare API no response (timeout)");

    // Arbitrary or sensitive InfraError messages ALWAYS fall back to opaque "InfraError".
    const sensitiveCases = [
      'token="secret value here"',
      "Cookie: __Host-oa_session=abc; other=xyz",
      "Authorization: Basic dXNlcjpwYXNz",
      `GET https://api.cloudflare.com/client/v4/accounts/${ACCT}/r2?secret=1\nBearer my-secret-token jwt ${JWT} user@example.com`,
      "prodClean https://evil.example /healthz got no response (timeout)",
      "prodClean inventory got no response (custom_secret_reason)",
      "prodClean inventory got no response (toString)",
      `timeout ${"a ".repeat(150)}`,
    ];
    for (const raw of sensitiveCases) {
      expect(asFail(new InfraError(raw)).message, raw).toBe("InfraError");
    }

    // CfError: preserves real HTTP status without raw message/path.
    const cf502 = asFail(
      new CfError("GET", "/secret/path", 502, "sensitive raw body"),
    );
    expect(cf502.code).toBe("error");
    expect(cf502.message).toBe("CfError: HTTP 502");

    // CfError status 0: strict fixed allowlist categories, never HTTP 0 or raw text.
    expect(
      formatCfDetail(
        new CfError("GET", "/secret/path", 0, "network: TimeoutError"),
      ),
    ).toBe("CfError: timeout");
    expect(
      formatCfDetail(
        new CfError("GET", "/secret/path", 0, "network: AbortError"),
      ),
    ).toBe("CfError: timeout");
    expect(
      formatCfDetail(
        new CfError("GET", "/secret/path", 0, "ETIMEDOUT on secret.host"),
      ),
    ).toBe("CfError: timeout");
    const cfCauseTimeout = new CfError(
      "GET",
      "/secret/path",
      0,
      "network: TypeError",
    );
    cfCauseTimeout.cause = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect timed out"), {
        code: "UND_ERR_CONNECT_TIMEOUT",
      }),
    });
    expect(formatCfDetail(cfCauseTimeout)).toBe("CfError: timeout");

    expect(
      formatCfDetail(
        new CfError("GET", "/secret/path", 0, "network: TypeError"),
      ),
    ).toBe("CfError: network error");
    const cfCauseNet = new CfError("GET", "/secret/path", 0, "network: Error");
    cfCauseNet.cause = Object.assign(new Error("reset"), {
      code: "ECONNRESET",
    });
    expect(formatCfDetail(cfCauseNet)).toBe("CfError: network error");

    expect(
      formatCfDetail(
        new CfError("GET", "/secret/path", 0, "secret raw transport failure"),
      ),
    ).toBe("CfError: transport error");
    expect(
      formatCfDetail(new CfError("GET", "/secret/path", 0, "network: Error")),
    ).toBe("CfError: transport error");

    // Non-Infra / non-Cf unexpected errors stay opaque.
    expect(asFail(new RangeError("secret details")).message).toBe("RangeError");
    expect(asFail("raw string").message).toBe("unknown");
  });

  it("passes releaseCheck: 'sampled' and now: d.now to prodClean (bounded hourly slice)", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = publicKey.export({ format: "jwk" }).x as string;
    const template = readFileSync(
      join(
        import.meta.dirname,
        "..",
        "..",
        "server",
        "wrangler.template.jsonc",
      ),
    );
    const makeSignedFloor = () => {
      const record = canonicalJson({
        env: "prod",
        minVersion: "0.1.0",
        revoked: [],
        seq: 1,
      });
      const signature = sign(
        null,
        Buffer.from(`oa-release-floor-v1\nprod\n${record}`),
        privateKey,
      ).toString("base64url");
      return new TextEncoder().encode(JSON.stringify({ record, signature }));
    };
    const buildObjects = (count: number) => {
      const objs = new Map<string, Uint8Array>();
      objs.set("releases/floor.json", makeSignedFloor());
      const js = new TextEncoder().encode("export default {};");
      const sha = bundleSha256({
        mainModule: "index.js",
        modules: [{ name: "index.js", type: "esm", bytes: js }],
      });
      for (let i = 0; i < count; i++) {
        const version = `1.0.${i}`;
        const record = canonicalJson({
          assets: [],
          defines: { [TEST_HOOKS_DEFINE]: false },
          env: "prod",
          migrationsSha256: "a".repeat(64),
          sha256: sha,
          templateSha256: sha256Hex(template),
          variant: "release",
          version,
          welcomeSha256: "a".repeat(64),
        });
        const signature = sign(
          null,
          Buffer.from(`oa-release-v1\nprod\n${record}`),
          privateKey,
        ).toString("base64url");
        const base = `releases/${version}/release/`;
        objs.set(`${base}modules/index.js`, js);
        objs.set(`${base}template/wrangler.template.jsonc`, template);
        objs.set(
          `${base}record.sig.json`,
          new TextEncoder().encode(JSON.stringify({ record, signature })),
        );
      }
      return objs;
    };
    const moduleVersionsFrom = (calls: { url: string }[]) => {
      const out: string[] = [];
      for (const c of calls) {
        const m = /\/objects\/(.+)$/.exec(new URL(c.url).pathname);
        if (!m) continue;
        const key = decodeURIComponent(m[1] as string);
        const vm = /^releases\/([^/]+)\/release\/modules\/index\.js$/.exec(key);
        if (vm?.[1]) out.push(vm[1]);
      }
      return out;
    };

    const objs = buildObjects(30);
    const olderVersions = Array.from({ length: 25 }, (_, i) => `1.0.${i}`);
    const hourA = releaseSampleShard(olderVersions[0] as string);
    const hourB = releaseSampleShard(
      olderVersions.find((v) => releaseSampleShard(v) !== hourA) as string,
    );
    const tHourA = Date.UTC(2027, 0, 2, hourA, 17, 0, 0);
    const tHourB = Date.UTC(2027, 0, 2, hourB, 17, 0, 0);

    const wA = {
      ...world(),
      health: { schedulerTickAt: tHourA - 60_000 },
      objects: objs,
    };
    const rA = await monitor(wA, baseEnv(), tHourA, { pubkey: pub });
    expect(rA).toMatchObject({ code: 0, line: "prod-clean: pass" });
    const vA = moduleVersionsFrom(rA.calls);

    const wB = {
      ...world(),
      health: { schedulerTickAt: tHourB - 60_000 },
      objects: objs,
    };
    const rB = await monitor(wB, baseEnv(), tHourB, { pubkey: pub });
    expect(rB).toMatchObject({ code: 0, line: "prod-clean: pass" });
    const vB = moduleVersionsFrom(rB.calls);

    // Bounded: far fewer than all 30 releases checked per run.
    expect(vA.length).toBeLessThan(15);
    expect(vB.length).toBeLessThan(15);
    // Newest 5 (1.0.29..1.0.25) always verified in both runs.
    for (const v of ["1.0.29", "1.0.28", "1.0.27", "1.0.26", "1.0.25"]) {
      expect(vA).toContain(v);
      expect(vB).toContain(v);
    }
    // Different UTC hours select different older slices (proving now: d.now is wired).
    const olderA = vA.filter((v) => Number(v.split(".")[2]) < 25).sort();
    const olderB = vB.filter((v) => Number(v.split(".")[2]) < 25).sort();
    expect(olderA).toEqual(
      olderVersions.filter((v) => releaseSampleShard(v) === hourA).sort(),
    );
    expect(olderB).toEqual(
      olderVersions.filter((v) => releaseSampleShard(v) === hourB).sort(),
    );
    expect(olderA.length).toBeGreaterThan(0);
    expect(olderB.length).toBeGreaterThan(0);
    expect(olderA).not.toEqual(olderB);
  });

  it("a report inventory refuses fails even after a pass", async () => {
    for (const status of [404, 500, 200]) {
      const r = await monitor({ ...world(), report: status });
      expect(r).toMatchObject({
        code: 1,
        line: "prod-clean: fail (report_failed)",
      });
    }
  });

  it("runs under plain node: stdout is the one line, stderr is empty", () => {
    const r = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "..", "scripts", "prodclean-monitor.ts")],
      {
        env: { PATH: process.env.PATH ?? "", NODE_NO_WARNINGS: "1" },
        encoding: "utf8",
      },
    );
    expect(r.stdout).toBe("prod-clean: fail (not_configured)\n");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(1);
  });
});
