// The release gate of a hosted job (design v7 5.2 step 4, 5.4) and the
// release catalog ProvisionerRpc.releases() serves (2.6, R16): which
// versions oa-<p>-releases holds, which variants of each verify against the
// env's release key, and which the signed floor admits. Reads only; no
// Cloudflare writes. The key and the floor anchor stay in internal/gates.ts.
import { acceptedKeys } from "./internal/accepted-keys.js";
import { FLOOR_MIN_SEQ } from "./internal/gates.js";

import { ProvisionRefused } from "./jobs.js";
import type { Env } from "./names.js";
import { type R2ReleaseBucket, RECORD_FILE, releaseKey } from "./publish.js";
import type { R2Releases } from "./r2s3.js";
import {
  type BundleVariant,
  compareVersions,
  type FloorRecord,
  floorRefusal,
  openFloor,
  openReleaseRecord,
  type ReleaseReader,
} from "./release.js";

/** A stable release version (no prerelease or build suffix). */
const STABLE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
export const isCatalogVersion = (value: unknown): value is string =>
  typeof value === "string" && STABLE.test(value);
const VARIANTS: readonly BundleVariant[] = ["release", "redline"];
/** The catalog version index stored outside `releases/` (#641). */
export const CATALOG_INDEX_KEY = "catalog/index.json";
/** The most versions releaseCatalog returns by default, newest first (#641). */
export const CATALOG_LIMIT = 50;
/** Max R2 LIST pages when catalog/index.json is absent (#641). */
export const FALLBACK_LIST_PAGES = 1;
/** Shared byte cap for catalog/index.json enforced by both writer and reader (#641). */
export const CATALOG_INDEX_MAX_BYTES = 16 * 1024 * 1024;

/** One version in the catalog (the shape of @oa/shared's Release). */
export interface CatalogRelease {
  version: string;
  publishedAt: number | null;
  /** The variants whose signed record verifies for this env. */
  variants: BundleVariant[];
  /** The floor admits it (minVersion, revoked, seq). */
  installable: boolean;
  /** The newest installable version with a release variant (one at most). */
  latest: boolean;
}

/**
 * The part of an R2 binding the catalog lists with: a delimiter listing of
 * `releases/` (one prefix per version) and the record objects' upload time.
 */
export interface R2CatalogBucket extends R2ReleaseBucket {
  head(key: string): Promise<{ uploaded: Date } | null>;
  list(o: {
    prefix: string;
    cursor?: string;
    limit?: number;
    delimiter?: string;
  }): Promise<{
    objects: { key: string; size: number; uploaded?: Date }[];
    truncated: boolean;
    cursor?: string;
    delimitedPrefixes?: string[];
  }>;
}

/** One pre-verified release entry stored in `catalog/index.json` (#641). */
export interface CatalogIndexEntry {
  version: string;
  publishedAt: number | null;
  variants: BundleVariant[];
}

/** Compact on-disk tuple: `[version, publishedAt, variantMask]` (1=release, 2=redline, 3=both). */
export type CatalogIndexTuple = [string, number | null, 1 | 2 | 3];

/** On-disk shape of `catalog/index.json` (#641). */
export interface CatalogIndex {
  v: 2;
  entries: CatalogIndexTuple[];
}

function variantMaskOf(variants: readonly BundleVariant[]): 1 | 2 | 3 {
  const m =
    (variants.includes("release") ? 1 : 0) |
    (variants.includes("redline") ? 2 : 0);
  if (m !== 1 && m !== 2 && m !== 3)
    throw new Error("catalog index entry must carry at least one variant");
  return m;
}

function variantsFromMask(mask: unknown): BundleVariant[] | null {
  if (mask === 1) return ["release"];
  if (mask === 2) return ["redline"];
  if (mask === 3) return ["release", "redline"];
  return null;
}

/** Encodes verified catalog entries into compact `catalog/index.json` v2 bytes. */
export function encodeCatalogIndex(
  entries: readonly CatalogIndexEntry[],
): Uint8Array {
  const tuples: CatalogIndexTuple[] = entries.map((e) => [
    e.version,
    e.publishedAt,
    variantMaskOf(e.variants),
  ]);
  const bytes = new TextEncoder().encode(
    JSON.stringify({ v: 2, entries: tuples } satisfies CatalogIndex),
  );
  if (bytes.length > CATALOG_INDEX_MAX_BYTES)
    throw new Error(
      `catalog/index.json exceeds ${CATALOG_INDEX_MAX_BYTES} bytes (${bytes.length})`,
    );
  return bytes;
}

function parseCatalogIndex(bytes: Uint8Array): CatalogIndexEntry[] | null {
  if (bytes.length > CATALOG_INDEX_MAX_BYTES) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      v?: unknown;
      entries?: unknown;
    };
    if (parsed?.v !== 2 || !Array.isArray(parsed.entries)) return null;
    const byVersion = new Map<string, CatalogIndexEntry>();
    for (const raw of parsed.entries) {
      if (!Array.isArray(raw) || raw.length !== 3) return null;
      const [version, publishedAt, mask] = raw as [unknown, unknown, unknown];
      if (!isCatalogVersion(version)) continue;
      if (
        publishedAt !== null &&
        !(typeof publishedAt === "number" && Number.isFinite(publishedAt))
      )
        return null;
      const variants = variantsFromMask(mask);
      if (variants === null) return null;
      byVersion.set(version, { version, publishedAt, variants });
    }
    return [...byVersion.values()].sort((a, b) =>
      compareVersions(b.version, a.version),
    );
  } catch {
    return null;
  }
}

/** Reads `catalog/index.json` v2 when present (0 LISTs); returns null when absent/invalid. */
export async function readCatalogIndex(
  b: R2CatalogBucket,
): Promise<CatalogIndexEntry[] | null> {
  const obj = await b.get(CATALOG_INDEX_KEY);
  if (!obj || obj.size > CATALOG_INDEX_MAX_BYTES) return null;
  return parseCatalogIndex(new Uint8Array(await obj.arrayBuffer()));
}

async function verifyPublishedVersion(
  r2: R2Releases,
  env: Env,
  version: string,
): Promise<CatalogIndexEntry | null> {
  const variants: BundleVariant[] = [];
  let publishedAt: number | null = null;
  for (const variant of VARIANTS) {
    const got = await r2.get(releaseKey(version, variant, RECORD_FILE), {
      maxBytes: CATALOG_INDEX_MAX_BYTES,
    });
    if (!got) continue;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(got.bytes)) as unknown;
      const rec = openReleaseRecord(
        structuredClone(parsed),
        acceptedKeys(env),
        env,
      );
      if (rec.version !== version || rec.variant !== variant) continue;
      variants.push(variant);
      const t = got.uploaded ?? null;
      if (typeof t === "number" && (publishedAt === null || t < publishedAt))
        publishedAt = t;
    } catch {
      // Unverified record is ignored.
    }
  }
  if (variants.length === 0) return null;
  return { version, publishedAt, variants };
}

/** Reads the earliest upload time of `version`'s record objects from R2 S3 HEAD. */
async function recordPublishedAt(
  r2: R2Releases,
  version: string,
  variants: readonly BundleVariant[],
): Promise<number | null> {
  let at: number | null = null;
  for (const variant of variants) {
    const meta = await r2.head(releaseKey(version, variant, RECORD_FILE));
    const t = meta?.uploaded ?? null;
    if (typeof t === "number" && Number.isFinite(t) && (at === null || t < at))
      at = t;
  }
  return at;
}

/**
 * Adds a verified published release to `catalog/index.json` (v2 compact tuples,
 * newest-first, CAS via If-Match / If-None-Match). Uses the actual earliest
 * record object upload time (via R2 HEAD) so delayed retries match keyed lookup.
 * When the index does not yet exist, runs a complete paginated bootstrap over
 * `releases/` and indexes ONLY versions with verified signed records (#641).
 */
export async function updateCatalogIndex(o: {
  r2: R2Releases;
  env: Env;
  version: string;
  variants: readonly BundleVariant[];
  publishedAt?: number | null;
}): Promise<{ entries: CatalogIndexEntry[]; updated: boolean }> {
  const cleanVariants = VARIANTS.filter((v) => o.variants.includes(v));
  if (!isCatalogVersion(o.version) || cleanVariants.length === 0)
    return { entries: [], updated: false };
  const incomingAt =
    o.publishedAt !== undefined
      ? o.publishedAt
      : await recordPublishedAt(o.r2, o.version, cleanVariants);
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await o.r2.get(CATALOG_INDEX_KEY, {
      maxBytes: CATALOG_INDEX_MAX_BYTES,
    });
    const parsed = cur ? parseCatalogIndex(cur.bytes) : null;
    const byVersion = new Map<string, CatalogIndexEntry>();
    if (parsed !== null) {
      for (const e of parsed) byVersion.set(e.version, e);
    } else if (o.r2.listPrefixes) {
      const candidates = new Set<string>();
      let cursor: string | undefined;
      for (;;) {
        const page = await o.r2.listPrefixes("releases/", cursor);
        for (const p of page.prefixes) {
          const v = p.slice("releases/".length).replace(/\/$/, "");
          if (isCatalogVersion(v)) candidates.add(v);
        }
        if (!page.truncated) break;
        if (!page.nextCursor)
          throw new Error(
            "catalog/index.json bootstrap listing truncated without cursor",
          );
        cursor = page.nextCursor;
      }
      const verified = await mapLimit(
        [...candidates].sort(compareVersions).reverse(),
        CATALOG_CONCURRENCY,
        (v) => verifyPublishedVersion(o.r2, o.env, v),
      );
      for (const e of verified) if (e !== null) byVersion.set(e.version, e);
    }
    const prev = byVersion.get(o.version);
    const mergedVariants = VARIANTS.filter(
      (v) => cleanVariants.includes(v) || (prev?.variants.includes(v) ?? false),
    );
    const mergedAt =
      prev?.publishedAt !== null && prev?.publishedAt !== undefined
        ? incomingAt !== null
          ? Math.min(prev.publishedAt, incomingAt)
          : prev.publishedAt
        : incomingAt;
    const unchanged =
      parsed !== null &&
      prev !== undefined &&
      prev.variants.length === mergedVariants.length &&
      prev.variants.every((v, i) => v === mergedVariants[i]) &&
      prev.publishedAt === mergedAt;
    if (unchanged) {
      return {
        entries: [...byVersion.values()].sort((a, b) =>
          compareVersions(b.version, a.version),
        ),
        updated: false,
      };
    }
    byVersion.set(o.version, {
      version: o.version,
      publishedAt: mergedAt,
      variants: mergedVariants,
    });
    const entries = [...byVersion.values()].sort((a, b) =>
      compareVersions(b.version, a.version),
    );
    const bytes = encodeCatalogIndex(entries);
    try {
      await o.r2.put(
        CATALOG_INDEX_KEY,
        bytes,
        cur ? { ifMatch: cur.etag } : { ifNoneMatch: "*" },
      );
      return { entries, updated: true };
    } catch (e) {
      if ((e as { status?: number })?.status === 412 && attempt < 3) continue;
      throw e;
    }
  }
  throw new Error("catalog/index.json update conflicted after retries");
}

/**
 * The stable versions under releases/ (ascending): reads `catalog/index.json`
 * in 1 GET (0 LISTs) when present; otherwise falls back to a single delimited
 * R2 LIST call. Refuses (throws) if the index is missing/unusable and the
 * listing is truncated so a partial first lexical page is never reported as
 * current (#641).
 */
export async function bucketVersions(b: R2CatalogBucket): Promise<string[]> {
  const indexed = await readCatalogIndex(b);
  if (indexed !== null)
    return indexed.map((e) => e.version).sort(compareVersions);
  const out = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < FALLBACK_LIST_PAGES; page++) {
    const r = await b.list({
      prefix: "releases/",
      delimiter: "/",
      limit: 1000,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const p of r.delimitedPrefixes ?? []) {
      const v = p.slice("releases/".length).replace(/\/$/, "");
      if (isCatalogVersion(v)) out.add(v);
    }
    if (!r.truncated) return [...out].sort(compareVersions);
    cursor = r.cursor;
  }
  throw new Error(
    "release catalog index missing or invalid for truncated bucket",
  );
}

/** The env's floor, verified; null when it is missing or does not verify. */
async function floorOf(
  release: ReleaseReader,
  env: Env,
): Promise<FloorRecord | null> {
  const got = await release.floor();
  if (got === null || got === undefined) return null;
  try {
    return openFloor(structuredClone(got), acceptedKeys(env), env);
  } catch {
    return null;
  }
}

/**
 * Whether `version`'s `variant` has a record that verifies for `env`. A read
 * that throws is rethrown (the step retries it), unless `tolerant` (the
 * catalog: a malformed object is a variant that does not verify).
 */
async function verifies(
  release: ReleaseReader,
  env: Env,
  version: string,
  variant: BundleVariant,
  tolerant = false,
): Promise<"verified" | "absent" | "unverified"> {
  let got: unknown;
  try {
    got = await release.record(version, variant);
  } catch (e) {
    if (tolerant) return "unverified";
    throw e;
  }
  if (!got) return "absent";
  try {
    const r = openReleaseRecord(structuredClone(got), acceptedKeys(env), env);
    return r.version === version && r.variant === variant
      ? "verified"
      : "unverified";
  } catch {
    return "unverified";
  }
}

const admits = (f: FloorRecord | null, env: Env, version: string) =>
  f !== null && floorRefusal(f, version, FLOOR_MIN_SEQ[env]) === null;

/** The most catalog versions read at once (#1029). */
export const CATALOG_CONCURRENCY = 8;

/** `f` over `items` with at most `limit` in flight, results in order. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  f: (t: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await f(items[i] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, lane),
  );
  return out;
}

/**
 * The catalog of `versions`, newest first, at most CATALOG_CONCURRENCY
 * versions read at once (#1029). `only` reads that one version and no
 * other (the presence check of create and upgrade, 3.5): [] when it has no
 * verified record; below the floor or revoked it is listed, not
 * installable (release_gate refuses it); its `latest` is false.
 */
export async function releaseCatalog(o: {
  release: ReleaseReader;
  env: Env;
  versions: string[];
  /** A version's publish time (its release record's upload), or null. */
  publishedAt?: (version: string) => Promise<number | null>;
  only?: string;
  /** Maximum number of newest versions to read when `only` is unset (default CATALOG_LIMIT). */
  limit?: number;
}): Promise<CatalogRelease[]> {
  const floor = await floorOf(o.release, o.env);
  const readOne = async (version: string): Promise<CatalogRelease | null> => {
    const variants: BundleVariant[] = [];
    for (const v of VARIANTS)
      if ((await verifies(o.release, o.env, version, v, true)) === "verified")
        variants.push(v);
    if (variants.length === 0) return null;
    return {
      version,
      publishedAt: (await o.publishedAt?.(version)) ?? null,
      variants,
      installable: admits(floor, o.env, version),
      latest: false,
    };
  };
  if (o.only !== undefined) {
    const wanted = o.versions.filter((v) => v === o.only);
    const read = await mapLimit(wanted, CATALOG_CONCURRENCY, readOne);
    return read.filter((r): r is CatalogRelease => r !== null);
  }
  const sorted = [...o.versions].sort(compareVersions).reverse();
  const limit = o.limit ?? CATALOG_LIMIT;
  const out: CatalogRelease[] = [];
  let cursor = 0;
  while (cursor < sorted.length && out.length < limit) {
    const batchSize = Math.min(CATALOG_CONCURRENCY, limit - out.length);
    const batch = sorted.slice(cursor, cursor + batchSize);
    cursor += batch.length;
    const read = await mapLimit(batch, CATALOG_CONCURRENCY, readOne);
    for (const r of read) if (r !== null) out.push(r);
  }
  const isLatestCandidate = (r: CatalogRelease) =>
    r.installable && r.variants.includes("release");
  let latest = out.find(isLatestCandidate);
  while (!latest && cursor < sorted.length) {
    const batch = sorted.slice(cursor, cursor + CATALOG_CONCURRENCY);
    cursor += batch.length;
    const read = await mapLimit(batch, CATALOG_CONCURRENCY, readOne);
    for (const r of read) {
      if (r !== null && isLatestCandidate(r)) {
        latest = r;
        out.push(r);
        break;
      }
    }
  }
  if (latest) latest.latest = true;
  return out;
}

/**
 * Serves the default release catalog in O(1) R2 operations (2 GETs:
 * `catalog/index.json` + `releases/floor.json`, 0 LISTs, 0 record GETs,
 * 0 HEADs) when the v2 index is present, evaluating `installable` and `latest`
 * live against the current signed floor (#641). Falls back to `bucketVersions`
 * + `releaseCatalog` when the index is absent on a small (non-truncated)
 * bucket, and throws if the bucket listing is truncated without a usable index.
 */
export async function indexedReleaseCatalog(o: {
  bucket: R2CatalogBucket;
  release: ReleaseReader;
  env: Env;
  publishedAt?: (version: string) => Promise<number | null>;
  limit?: number;
}): Promise<CatalogRelease[]> {
  const indexed = await readCatalogIndex(o.bucket);
  if (indexed !== null) {
    const floor = await floorOf(o.release, o.env);
    const limit = o.limit ?? CATALOG_LIMIT;
    const mapped: CatalogRelease[] = indexed.map((e) => ({
      version: e.version,
      publishedAt: e.publishedAt,
      variants: [...e.variants],
      installable: admits(floor, o.env, e.version),
      latest: false,
    }));
    const out = mapped.slice(0, limit);
    const isLatestCandidate = (r: CatalogRelease) =>
      r.installable && r.variants.includes("release");
    const latest =
      out.find(isLatestCandidate) ??
      mapped.slice(limit).find(isLatestCandidate);
    if (latest) {
      latest.latest = true;
      if (!out.includes(latest)) out.push(latest);
    }
    return out;
  }
  const versions = await bucketVersions(o.bucket);
  return releaseCatalog({
    release: o.release,
    env: o.env,
    versions,
    ...(o.publishedAt ? { publishedAt: o.publishedAt } : {}),
    ...(o.limit !== undefined ? { limit: o.limit } : {}),
  });
}

/** The earliest upload time of a version's record objects, from the bucket. */
export function bucketPublishedAt(
  b: R2CatalogBucket,
): (version: string) => Promise<number | null> {
  return async (version) => {
    let at: number | null = null;
    for (const v of VARIANTS) {
      const key = releaseKey(version, v, RECORD_FILE);
      const object = await b.head(key);
      const t = object?.uploaded.getTime();
      if (typeof t === "number" && (at === null || t < at)) at = t;
    }
    return at;
  };
}

/**
 * The release gate (design v7 5.2 step 4): `version`, or the newest
 * installable one with the variant, must have a record that verifies and a
 * floor that admits it. The variant is `redline` iff `testHooks` (its
 * record's TEST_HOOKS_DEFINE is then true; openReleaseRecord checks the
 * pairing). `above`: upgrade's `from`; the version must be strictly newer.
 * Refusals: `release_not_published` (no such record), `release_unverified`
 * (signature, shape or floor), `downgrade_refused`.
 */
export async function releaseGate(o: {
  release: ReleaseReader;
  env: Env;
  version: string | null;
  testHooks: boolean;
  /** The published versions (bucketVersions); read only when version is null. */
  versions: () => Promise<string[]>;
  above?: string;
}): Promise<{ version: string; bundle: BundleVariant }> {
  const bundle: BundleVariant = o.testHooks ? "redline" : "release";
  let version = o.version;
  if (version === null) {
    const floor = await floorOf(o.release, o.env);
    const all = (await o.versions()).sort(compareVersions).reverse();
    for (const v of all) {
      if (!admits(floor, o.env, v)) continue;
      if ((await verifies(o.release, o.env, v, bundle)) === "verified") {
        version = v;
        break;
      }
    }
    if (version === null)
      throw new ProvisionRefused(
        `no installable ${bundle} release is published`,
        "release_not_published",
      );
  }
  if (!STABLE.test(version))
    throw new ProvisionRefused(
      `version ${version.slice(0, 40)} is not a release version`,
      "release_not_published",
    );
  if (o.above !== undefined && compareVersions(version, o.above) <= 0)
    throw new ProvisionRefused(
      `version ${version} is not above ${o.above}`,
      "downgrade_refused",
    );
  const state = await verifies(o.release, o.env, version, bundle);
  if (state === "absent")
    throw new ProvisionRefused(
      `no ${bundle} release record for ${version}`,
      "release_not_published",
    );
  if (state === "unverified")
    throw new ProvisionRefused(
      `the ${bundle} release record for ${version} does not verify`,
      "release_unverified",
    );
  const floor = await floorOf(o.release, o.env);
  if (floor === null)
    throw new ProvisionRefused(
      `the ${o.env} release floor is missing or does not verify`,
      "release_unverified",
    );
  const why = floorRefusal(floor, version, FLOOR_MIN_SEQ[o.env]);
  if (why) throw new ProvisionRefused(why, "release_unverified");
  return { version, bundle };
}
