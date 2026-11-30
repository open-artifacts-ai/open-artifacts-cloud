// P1 Task 5: upgrade, rollback, updateVars, rotateTurnstileSecret and delete,
// against the in-memory Cloudflare (fake-cf.ts). Harness pieces mirror
// wfp-create.test.ts (gates mocked, every generated secret captured).
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, vi } from "vitest";
import { cfClient, type Target } from "../src/cf.js";
import { directFetch } from "../src/direct-fetch.js";
import type { Template } from "../src/metadata.js";
import {
  ENV_PREFIX,
  type Env,
  platformNames,
  registryKey,
} from "../src/names.js";
import { canonicalJson } from "../src/platform.js";
import {
  assetEntries,
  bundleSha256,
  migrationsSha256,
  type ReleaseAsset,
  type ReleaseFile,
  type ReleaseReader,
  type ReleaseRecord,
  TEST_HOOKS_DEFINE,
} from "../src/release.js";
import {
  HOSTED_DOMAINS,
  hostsKvTitle,
  NAMESPACES,
  type WfpOptions,
  WfpProvisioner,
} from "../src/wfp.js";
import { type FakeCf as Fake, FakeCf } from "./fake-cf.js";
import type { GateState } from "./wfp-lifecycle-mocks.ts";

let SENSITIVE = new Set<string>();
export function initLifecycleHarness(
  sensitive: Set<string>,
  g: GateState,
): Set<string> {
  SENSITIVE = sensitive;
  SENSITIVE.add(
    SIGNER.privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64url"),
  );
  SENSITIVE.add(TS.secret);
  SENSITIVE.add(TS_NEXT);
  g.RELEASE_PUBKEY = { staging: PUB, prod: PUB };
  beforeAll(() => {
    const real = crypto.getRandomValues.bind(crypto);
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(
      <T extends ArrayBufferView | null>(a: T): T => {
        const r = real(a as unknown as Uint8Array) as unknown as T;
        const v = a as unknown as Uint8Array;
        if (v && v.byteLength === 48)
          SENSITIVE.add(
            Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString(
              "base64url",
            ),
          );
        return r;
      },
    );
  });
  afterAll(() => {
    const { all, rows } = haystacks();
    const leaks = [...SENSITIVE, ...EMAILS].filter(
      (v) => v.length >= 8 && all.includes(v),
    );
    const rowLeaks = [...SENSITIVE].filter(
      (v) => v.length >= 8 && rows.includes(v),
    );
    if (leaks.length + rowLeaks.length > 0)
      throw new Error(
        `${leaks.length + rowLeaks.length} sensitive value(s) leaked into errors, logs, notes or platform rows`,
      );
  });
  return SENSITIVE;
}

export const NOW = Date.parse("2026-10-23T00:00:00Z");
export const ROOT = new URL("../../../", import.meta.url);
const PLATFORM_SQL = readdirSync(new URL("apps/platform-db/migrations/", ROOT))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) =>
    readFileSync(new URL(`apps/platform-db/migrations/${f}`, ROOT), "utf8"),
  )
  .join("\n");
export const SERVER_MIGRATIONS = readdirSync(
  new URL("apps/server/migrations/", ROOT),
)
  .filter((f) => f.endsWith(".sql"))
  .sort();
export const OWNER = "owner@finqore.test";
export const EMAILS = new Set([OWNER]);

const THROWN: string[] = [];
const PRINTABLE: string[] = [];
const FAKES: Fake[] = [];
export const PROVS: WfpProvisioner[] = [];

/** The rejection; `code` is a ProvisionRefused's job error code. */
export async function fails(
  p: Promise<unknown>,
): Promise<Error & { code?: unknown }> {
  try {
    await p;
  } catch (e) {
    THROWN.push(String((e as Error).message), String(e), JSON.stringify(e));
    return e as Error & { code?: unknown };
  }
  throw new Error("expected a failure");
}
export const keep = <T>(v: T): T => {
  PRINTABLE.push(JSON.stringify(v));
  return v;
};

export const enc = (s: string) => new TextEncoder().encode(s);

const bundleOf = (variant: "release" | "redline", version: string) => ({
  modules: [
    {
      name: "index.js",
      type: "esm" as const,
      bytes: enc(
        `const hooksAllowed = ${variant === "redline"};\n// ${version}\nexport default { fetch() { return new Response(String(hooksAllowed)); } };\n`,
      ),
    },
  ],
  mainModule: "index.js",
  version,
});

const TEMPLATE_BYTES = new Uint8Array(
  readFileSync(new URL("apps/server/wrangler.template.jsonc", ROOT)),
);
export const BASE_TEMPLATE: Template = JSON.parse(
  new TextDecoder()
    .decode(TEMPLATE_BYTES)
    .replace(/\/\/[^\n]*/g, "")
    .replace(/,(\s*[}\]])/g, "$1"),
);
// The fixture tags derive from the live template, so a new server DO tag
// (P3 T7a's UserPresence v2) doesn't collide with them: BASE_TAG is the
// release's own latest tag, LEDGER_TAG the fixture's added class, and
// FOREIGN_TAG a live tag that is in no release.
export const BASE_TAG = String(
  (BASE_TEMPLATE.migrations as { tag: string }[]).at(-1)?.tag,
);
export const LEDGER_TAG = `${BASE_TAG}-ledger`;
export const FOREIGN_TAG = "foreign-tag";
const MIGRATION_FILES: ReleaseFile[] = SERVER_MIGRATIONS.map((name) => ({
  name,
  bytes: new Uint8Array(
    readFileSync(new URL(`apps/server/migrations/${name}`, ROOT)),
  ),
}));
export const NEW_MIGRATION: ReleaseFile = {
  name: "9001_t5_lifecycle.sql",
  bytes: enc("CREATE TABLE t5_probe (id INTEGER PRIMARY KEY);"),
};
const DROPPING: ReleaseFile = {
  name: "9002_rebuild.sql",
  bytes: enc("DROP TABLE t5_gone;"),
};
const MARKED: ReleaseFile = {
  name: "9003_marked.sql",
  bytes: enc(
    "-- oa:non-additive\n-- oa:verify Only the seeded obsolete row disappears.\nCREATE TABLE IF NOT EXISTS t5_marked (id INTEGER); DELETE FROM t5_marked WHERE id = 1;",
  ),
};
const AFTER_MARKED: ReleaseFile = {
  name: "9004_after.sql",
  bytes: enc("CREATE TABLE t5_after (id INTEGER);"),
};
const ASSETS: ReleaseAsset[] = [
  { path: "index.html", bytes: enc("<!doctype html><p>hi</p>") },
  { path: "app.js", bytes: enc("console.log(1)") },
];
const ASSETS_24: ReleaseAsset[] = [
  { path: "index.html", bytes: enc("<!doctype html><p>hi v24</p>") },
  { path: "app.js", bytes: enc("console.log(24)") },
];
const WELCOME = enc("# Welcome to Open Artifacts\n\nFrom the release.\n");

/** Release content of one version; a Template object is serialized. */
type Spec = {
  template?: Template;
  migrations?: ReleaseFile[];
  assets?: ReleaseAsset[];
};
const tplBytes = (t?: Template) =>
  t === undefined ? TEMPLATE_BYTES : enc(JSON.stringify(t, null, 2));

const SIGNER = generateKeyPairSync("ed25519");
const PUB = SIGNER.publicKey.export({ format: "jwk" }).x as string;

export const signed = (domain: string, env: string, v: unknown) => {
  const s = canonicalJson(v);
  return {
    record: s,
    signature: sign(
      null,
      Buffer.from(`${domain}\n${env}\n${s}`),
      SIGNER.privateKey,
    ).toString("base64url"),
  };
};
type Floor = { seq: number; minVersion: string; revoked: string[] };
export const signFloor = (env: Env, f: Partial<Floor> = {}) =>
  signed("oa-release-floor-v1", env, {
    env,
    seq: 1,
    minVersion: "0.1.0",
    revoked: [],
    ...f,
  });

const recordOf = (
  env: Env,
  variant: "release" | "redline",
  version: string,
  spec: Spec,
): ReleaseRecord => ({
  env,
  version,
  variant,
  sha256: bundleSha256(bundleOf(variant, version)),
  defines: { [TEST_HOOKS_DEFINE]: variant === "redline" },
  assets: assetEntries(spec.assets ?? ASSETS),
  templateSha256: createHash("sha256")
    .update(tplBytes(spec.template))
    .digest("hex"),
  migrationsSha256: migrationsSha256(spec.migrations ?? MIGRATION_FILES),
  welcomeSha256: createHash("sha256").update(WELCOME).digest("hex"),
});

/** A signed, multi-version release store; `floor` is mutable per test. */
function makeReleases(env: Env, specs: Record<string, Spec> = {}) {
  const st = {
    floor: signFloor(env) as unknown,
    specs: { ...specs } as Record<string, Spec>,
    records: [] as { version: string; variant: string }[],
  };
  const spec = (v: string) => st.specs[v] ?? {};
  const reader: ReleaseReader = {
    record: async (version, variant) => {
      st.records.push({ version, variant });
      return signed(
        "oa-release-v1",
        env,
        recordOf(env, variant, version, spec(version)),
      );
    },
    modules: async (version, variant) => {
      const b = bundleOf(variant, version);
      return { mainModule: b.mainModule, modules: b.modules };
    },
    assets: async (version) => assetEntries(spec(version).assets ?? ASSETS),
    assetBytes: async (version, _variant, path) => {
      const a = (spec(version).assets ?? ASSETS).find((x) => x.path === path);
      if (!a) throw new Error(`no asset ${path}`);
      return a.bytes.slice();
    },
    template: async (version) => tplBytes(spec(version).template).slice(),
    migrations: async (version) =>
      (spec(version).migrations ?? MIGRATION_FILES).map((f) => ({
        ...f,
        bytes: f.bytes.slice(),
      })),
    welcome: async () => WELCOME.slice(),
    floor: async () => st.floor,
  };
  return { st, reader };
}

/** 0.24.0 has new code and assets only: same D1 schema and DO tag as 0.23.0. */
const V24: Spec = { assets: ASSETS_24 };
/** 0.24.2 adds one D1 migration and new assets; same DO tag as 0.23.0. */
const V24_MIG: Spec = {
  migrations: [...MIGRATION_FILES, NEW_MIGRATION],
  assets: ASSETS_24,
};
/** 0.25.0 adds a DO class (LEDGER_TAG) without binding it: allowed. */
export const V25_TAG: Spec = {
  template: {
    ...BASE_TEMPLATE,
    migrations: [
      ...BASE_TEMPLATE.migrations,
      { tag: LEDGER_TAG, new_sqlite_classes: ["Ledger"] },
    ],
  },
};
/** 0.21.0 has a binding named AUTH_DOMAINS: that var cannot render on it. */
const V21_NAME_CLASH: Spec = {
  template: {
    ...BASE_TEMPLATE,
    durable_objects: {
      bindings: [
        ...BASE_TEMPLATE.durable_objects.bindings,
        { name: "AUTH_DOMAINS", class_name: "ArtifactRuntime" },
      ],
    },
  },
};
/** 0.26.0 adds a DO class and binds it in the same release: refused. */
const V26_BOUND: Spec = {
  template: {
    ...BASE_TEMPLATE,
    durable_objects: {
      bindings: [
        ...BASE_TEMPLATE.durable_objects.bindings,
        { name: "LEDGER", class_name: "Ledger" },
      ],
    },
    migrations: [
      ...BASE_TEMPLATE.migrations,
      { tag: LEDGER_TAG, new_sqlite_classes: ["Ledger"] },
    ],
  },
};

export const TS = {
  sitekey: "0x4AAAAAAAstagingSITEKEY",
  secret: `0x4AAAAAAAts-secret-${createHash("sha256").update(String(Math.random())).digest("hex").slice(0, 24)}`,
};
export const TS_NEXT = `0x4AAAAAAAts-rotated-${createHash("sha256").update(String(Math.random())).digest("hex").slice(0, 24)}`;
export const CODES = { AUTH_PROVIDERS: "email" };
export const HOOK_VARS = { TEST_DOMAIN: "redline.test" };

export function setup(o: { env?: Env; specs?: Record<string, Spec> } = {}) {
  const fake = new FakeCf({ now: NOW });
  FAKES.push(fake);
  SENSITIVE.add(fake.token);
  const env = o.env ?? "staging";
  const pdb = fake.seedD1(platformNames(env).db, PLATFORM_SQL);
  const hostsId = fake.seedKv(hostsKvTitle(env));
  const regId = fake.seedKv(platformNames(env).registry);
  const dirId = fake.seedKv(platformNames(env).directoryRegistry);
  fake.turnstile.set(TS.sitekey, {
    sitekey: TS.sitekey,
    name: platformNames(env).turnstile,
    domains: [HOSTED_DOMAINS[env].app],
    mode: "managed",
  });
  const target: Target = { kind: "namespace", ns: NAMESPACES[env] };
  fake.dispatch = { hostsKvId: hostsId, ns: target.ns };
  const patDir = mkdtempSync(join(tmpdir(), "oa-t5-pat-"));
  let t = NOW;
  const clock = {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
  const rel = makeReleases(env, {
    "0.24.0": V24,
    "0.24.2": V24_MIG,
    "0.25.0": V25_TAG,
    "0.26.0": V26_BOUND,
    // A rebuild with no marker: MIG-2 reads the SQL too.
    "0.24.5": { migrations: [...MIGRATION_FILES, DROPPING] },
    "0.24.6": { migrations: [...MIGRATION_FILES, MARKED] },
    "0.24.7": { migrations: [...MIGRATION_FILES, MARKED, AFTER_MARKED] },
    "0.21.0": V21_NAME_CLASH,
    // 0.25.0's DO step on top of 0.24.0's migrations.
    "0.28.0": { ...V25_TAG, migrations: V24_MIG.migrations },
    "0.27.0": {
      migrations: [
        ...MIGRATION_FILES,
        { name: "0002_zz_out_of_order.sql", bytes: enc("SELECT 1;") },
      ],
    },
    ...o.specs,
  });
  const cfWith = (f: typeof fetch = fake.fetch) =>
    cfClient({
      accountId: fake.accountId,
      token: fake.token,
      fetch: f,
      sleep: async () => {},
    });
  const opts = (over: Partial<WfpOptions> = {}): WfpOptions => ({
    cf: cfWith(),
    env,
    target,
    domains: HOSTED_DOMAINS[env],
    release: rel.reader,
    patDir,
    fetch: fake.fetch,
    now: clock.now,
    sleep: clock.sleep,
    healthTimeoutMs: 10_000,
    turnstile: TS,
    // T8 M1: google needs the broker, so the lifecycle suite runs with it on
    // (staging only: prod has no broker Google client yet).
    brokerEnabled: env === "staging",
    // The suites pin their own bytes: no hosted Solo caps unless a test sets them.
    defaultVars: {},
    ...over,
  });
  const mk = (over: Partial<WfpOptions> = {}) => {
    const p = new WfpProvisioner(opts(over));
    PROVS.push(p);
    return p;
  };
  const db = () => (fake.d1.get(pdb) as { db: DatabaseSync }).db;
  const row = (id: string) =>
    // biome-ignore lint/suspicious/noExplicitAny: test rows
    db().prepare("SELECT * FROM installs WHERE id = ?").get(id) as any;
  const audit = (id: string) =>
    db()
      .prepare(
        "SELECT action FROM hosted_audit WHERE install_id = ? ORDER BY id",
      )
      .all(id)
      .map((r) => (r as { action: string }).action);
  const stored = (id: string, version: string) =>
    db()
      .prepare(
        "SELECT * FROM install_versions WHERE install_id = ? AND version = ?",
      )
      .get(id, version) as
      | {
          metadata: string;
          vars: string;
          do_migration_tag: string | null;
        }
      | undefined;
  const scriptOf = (id: string) =>
    fake.script(target.ns, `${ENV_PREFIX[env]}${id}`);
  const installDb = (id: string) =>
    (fake.d1.get(row(id).d1_id) as { db: DatabaseSync }).db;
  return {
    fake,
    env,
    p: mk(),
    mk,
    cfWith,
    opts,
    patDir,
    pdb,
    hostsId,
    regId,
    dirId,
    rel,
    target,
    db,
    row,
    audit,
    stored,
    scriptOf,
    installDb,
    clock,
  };
}
export type S = ReturnType<typeof setup>;

export const input = (
  slug = "finqore",
  o: Partial<Parameters<WfpProvisioner["create"]>[0]> = {},
): Parameters<WfpProvisioner["create"]>[0] => ({
  slug,
  ownerEmail: OWNER,
  plan: "paid",
  vars: {},
  bundle: "release",
  version: "0.23.0",
  ...o,
});

export const uploads = (fake: Fake, from = 0) =>
  fake.log
    .map((e, i) => ({ ...e, i, body: fake.raw[i]?.body ?? "" }))
    .slice(from)
    .filter(
      (e) =>
        e.method === "PUT" &&
        /\/scripts\/[^/?]+$/.test(e.path) &&
        e.status !== 412,
    );
/** Tag probes (L5): uploads no script accepts; the 412 names the live tag. */
export const probes = (fake: Fake, from = 0) =>
  fake.log
    .slice(from)
    .filter(
      (e) =>
        e.method === "PUT" &&
        /\/scripts\/[^/?]+$/.test(e.path) &&
        e.status === 412,
    );

export function metaOf(body: string) {
  const m = body.match(
    /name="metadata"[^\n]*\r?\n(?:[^\n]*\r?\n)*?\r?\n(\{.*\})\r?\n/,
  );
  if (!m) throw new Error("no metadata part");
  return JSON.parse(m[1] as string);
}

/** Index of every call (from `from`) whose path matches. */
export const callsTo = (fake: Fake, re: RegExp, from = 0) =>
  fake.log
    .map((e, i) => ({ e, i }))
    .slice(from)
    .filter(({ e }) => re.test(`${e.method} ${e.path}`))
    .map(({ i }) => i);

export const unhealthyAt = (s: S, version: string) => {
  s.fake.health = (sc) =>
    (sc.metadata.tags as string[]).includes(`v${version}`)
      ? { ok: false }
      : undefined;
};

export const epochOf = (s: S, id: string) => () =>
  (
    s
      .installDb(id)
      .prepare("SELECT session_epoch FROM users WHERE email = ?")
      .get(OWNER) as { session_epoch: number }
  ).session_epoch;

export const modulesText = (s: S, id: string) =>
  new TextDecoder().decode(s.scriptOf(id)?.modules.get("index.js")?.bytes);

export function versionRows(): string {
  return FAKES.flatMap((f) =>
    [...f.d1.values()]
      .filter((d) => d.name.endsWith("platform"))
      .map((d) =>
        JSON.stringify(d.db.prepare("SELECT * FROM install_versions").all()),
      ),
  ).join("\n");
}

export function haystacks(): { all: string; rows: string } {
  const parts = [...THROWN, ...PRINTABLE];
  const rows: string[] = [];
  for (const f of FAKES) {
    parts.push(JSON.stringify(f.log));
    for (const [, d] of f.d1) {
      if (!d.name.endsWith("platform")) continue;
      parts.push(
        JSON.stringify(d.db.prepare("SELECT * FROM hosted_audit").all()),
      );
      for (const t of ["installs", "hosts", "install_versions"])
        rows.push(JSON.stringify(d.db.prepare(`SELECT * FROM ${t}`).all()));
    }
  }
  for (const p of PROVS) parts.push(JSON.stringify(p.notes));
  return { all: parts.join("\n"), rows: rows.join("\n") };
}

export const LEASE = 30 * 60_000;

// A done is fresh: confirmed at this attempt's start (M1b).
export const setRevoke = (s: S, id: string, v: string) =>
  s
    .db()
    .prepare(
      "UPDATE installs SET directory_revoke = ?1, directory_revoked_at = CASE WHEN ?1 = 'done' THEN directory_revoke_requested_at ELSE directory_revoked_at END WHERE id = ?2",
    )
    .run(v, id);

export const W2_ID = "iw2createaaa";
export const appOf = (s: S, slug = "finqore") =>
  `${slug}.${HOSTED_DOMAINS[s.env].app}`;
export const scriptName = (s: S, id: string) => `${ENV_PREFIX[s.env]}${id}`;
export const directOf = (s: S, id = W2_ID, slug = "finqore") =>
  directFetch(s.fake.dispatcher(s.target.ns), {
    appHost: appOf(s, slug),
    script: scriptName(s, id),
  });
export const signinOf = (s: S, id: string) => {
  const raw = s.fake.kvValues(s.regId).get(registryKey(id));
  return raw === undefined ? undefined : JSON.parse(raw);
};
export const dirOf = (s: S, id: string) => {
  const raw = s.fake.kvValues(s.dirId).get(registryKey(id));
  return raw === undefined ? undefined : JSON.parse(raw);
};
export const hostsOfInstall = (s: S, slug = "finqore") => [
  s.fake.kvValues(s.hostsId).get(appOf(s, slug)),
  s.fake.kvValues(s.hostsId).get(`${slug}.${HOSTED_DOMAINS[s.env].content}`),
];
export const kvPuts = (s: S, from = 0) =>
  s.fake.log
    .slice(from)
    .filter((e) => e.method === "PUT" && e.path.includes("/values/"));
