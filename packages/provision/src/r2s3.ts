import { checkObjectKey } from "./migrate.js";
import { names } from "./names.js";
import { workspaceId } from "./shared.js";
// The env's releases bucket (oa-<p>-releases) over R2's S3 API (H-S3).
// Cloudflare documents atomic conditional PutObject (If-None-Match, If-Match)
// only on the S3 endpoint; the api.cloudflare.com object routes ignore
// If-None-Match: *. So every publish write goes here, signed with SigV4
// (aws4fetch, region auto). The credentials are an R2 API token's Access Key
// ID and Secret Access Key, injected by the caller and never read here.
// Errors carry method, bucket, key, status and the S3 error code only: never
// a header, a body or a credential.

import { createHash } from "node:crypto";
import { AwsV4Signer } from "aws4fetch";
import {
  CfError,
  type R2PutCondition,
  readCapped,
  retryBackoff,
} from "./cf.js";
import { assertOwnResource, type Env, platformNames } from "./names.js";

const TRIES = 3;

export interface R2Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

/** The R2 S3 endpoint of an account: https://<accountId>.r2.cloudflarestorage.com. */
export const r2S3Origin = (accountId: string) =>
  `https://${accountId}.r2.cloudflarestorage.com`;

/** The keys the S3 client touches: release objects, the floor, catalog index, and probe keys. */
const PROBE_KEY = /^probe\/[0-9a-f]{32}$/;
const CATALOG_INDEX_KEY = "catalog/index.json";
const releaseKey = (key: string) =>
  key.length <= 1024 &&
  key.startsWith("releases/") &&
  key
    .split("/")
    .every((s) => /^[A-Za-z0-9._~@+-]+$/.test(s) && s !== "." && s !== "..");

export interface R2Releases {
  readonly env: Env;
  /** Always platformNames(env).releases. */
  readonly bucket: string;
  /** null when the object does not exist. */
  get(
    key: string,
    opts?: { maxBytes?: number },
  ): Promise<{
    bytes: Uint8Array;
    etag: string;
    uploaded?: number | null;
  } | null>;
  head(key: string): Promise<{
    size: number;
    etag: string;
    uploaded?: number | null;
  } | null>;
  /**
   * A conditional PutObject. A failed condition is a CfError with status 412,
   * on any try: a 412 is never taken as success here (the caller decides).
   */
  put(
    key: string,
    bytes: Uint8Array,
    cond: R2PutCondition,
  ): Promise<{ etag: string }>;
  /**
   * Lists one page of `/`-delimited common prefixes under `prefix`
   * (ListObjectsV2, up to 1000 per page). Paginated to completion once when
   * bootstrapping `catalog/index.json` (#641).
   */
  listPrefixes?(
    prefix: string,
    cursor?: string,
  ): Promise<{ prefixes: string[]; truncated: boolean; nextCursor?: string }>;
  /** Deletes a probe/<32 hex> key only (probeR2Conditionals); any other key is refused. */
  deleteProbe(key: string): Promise<void>;
  /**
   * Deletes one object of a partial/record-less release variant
   * (cleanPartialRelease): a key releases/<version>/release/<file> other than
   * the record. The record, floor.json, a redline object and any other key are
   * refused.
   */
  deleteStaged(key: string): Promise<void>;
}

/** A partial release object cleanPartialRelease may delete: never the record or the floor. */
export const STAGED_KEY =
  /^releases\/\d{1,6}\.\d{1,6}\.\d{1,6}\/release\/(?!record\.sig\.json$).+$/;

/** True iff `key` is a valid staged release object that `deleteStaged` will accept. */
export const isStagedReleaseKey = (key: string): boolean =>
  typeof key === "string" && STAGED_KEY.test(key) && releaseKey(key);

const sha256Hex = (b: Uint8Array) =>
  createHash("sha256").update(b).digest("hex");
const etagOf = (h: Headers) =>
  (h.get("etag") ?? "").replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
/** The S3 error code (<Code>...</Code>), letters only; the rest of the body is never kept. */
const s3Code = (text: string) =>
  /<Code>([A-Za-z]{1,64})<\/Code>/.exec(text)?.[1] ?? "";

export function r2S3Client(o: {
  accountId: string;
  env: Env;
  credentials: R2Credentials;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): R2Releases {
  if (!/^[0-9a-f]{32}$/.test(o.accountId))
    throw new Error("accountId must be 32 hex characters");
  if (o.env !== "staging" && o.env !== "prod")
    throw new Error("env must be staging or prod");
  const { accessKeyId, secretAccessKey } = o.credentials ?? {};
  for (const v of [accessKeyId, secretAccessKey])
    if (typeof v !== "string" || v === "" || /\s/.test(v))
      throw new Error("the R2 credentials are empty or malformed");
  const env = o.env;
  const bucket = platformNames(env).releases;
  assertOwnResource(bucket, env);
  const origin = r2S3Origin(o.accountId);
  const f = o.fetch ?? fetch;
  const sleep = o.sleep ?? retryBackoff;

  const pathOf = (key: string) => {
    if (
      typeof key !== "string" ||
      !(releaseKey(key) || key === CATALOG_INDEX_KEY || PROBE_KEY.test(key))
    )
      throw new Error(
        "R2 S3 calls are for release keys (releases/...), catalog/index.json, and probe keys only",
      );
    return `/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  };

  /** One signed call, 3 tries on 429/5xx/network. Statuses in `ok` are returned. */
  async function call(
    method: string,
    key: string,
    init: {
      body?: Uint8Array;
      headers?: Record<string, string>;
      maxBytes?: number;
    },
    ok: number[],
  ): Promise<{ status: number; headers: Headers; bytes?: Uint8Array }> {
    const path = pathOf(key);
    const route = `r2s3:${path}`;
    let last: CfError | undefined;
    for (let i = 0; i < TRIES; i++) {
      if (i > 0) await sleep(500 * 2 ** (i - 1));
      let res: Response;
      try {
        // Signed fresh each try (x-amz-date); the payload hash is signed too.
        const signed = await new AwsV4Signer({
          method,
          url: `${origin}${path}`,
          headers: {
            ...init.headers,
            "x-amz-content-sha256": sha256Hex(init.body ?? new Uint8Array()),
          },
          ...(init.body ? { body: init.body as BodyInit } : {}),
          accessKeyId,
          secretAccessKey,
          service: "s3",
          region: "auto",
        }).sign();
        res = await f(signed.url.toString(), {
          method: signed.method,
          headers: signed.headers,
          ...(init.body ? { body: init.body as BodyInit } : {}),
        });
      } catch (e) {
        last = new CfError(method, route, 0, `network: ${(e as Error).name}`);
        continue;
      }
      if (res.ok && method === "GET") {
        const bytes =
          init.maxBytes !== undefined
            ? await readCapped(res, init.maxBytes, route)
            : new Uint8Array(await res.arrayBuffer());
        return { status: res.status, headers: res.headers, bytes };
      }
      const text = method === "HEAD" ? "" : await res.text().catch(() => "");
      if (res.ok || ok.includes(res.status))
        return { status: res.status, headers: res.headers };
      last = new CfError(method, route, res.status, s3Code(text));
      if (res.status !== 429 && res.status < 500) throw last;
    }
    throw last as CfError;
  }

  return {
    env,
    bucket,
    async get(key, opts) {
      const r = await call("GET", key, { maxBytes: opts?.maxBytes }, [404]);
      if (r.status === 404) return null;
      const lm = Date.parse(r.headers.get("last-modified") ?? "");
      return {
        bytes: r.bytes ?? new Uint8Array(),
        etag: etagOf(r.headers),
        uploaded: Number.isFinite(lm) ? lm : null,
      };
    },
    async head(key) {
      const r = await call("HEAD", key, {}, [404]);
      if (r.status === 404) return null;
      const size = Number(r.headers.get("content-length"));
      if (!Number.isSafeInteger(size) || size < 0)
        throw new CfError("HEAD", `r2s3:${pathOf(key)}`, r.status, "no size");
      const lm = Date.parse(r.headers.get("last-modified") ?? "");
      return {
        size,
        etag: etagOf(r.headers),
        uploaded: Number.isFinite(lm) ? lm : null,
      };
    },
    async put(key, bytes, cond) {
      const headers: Record<string, string> =
        cond && "ifNoneMatch" in cond && cond.ifNoneMatch === "*"
          ? { "if-none-match": "*" }
          : cond &&
              "ifMatch" in cond &&
              typeof cond.ifMatch === "string" &&
              /^[^\s"]+$/.test(cond.ifMatch)
            ? { "if-match": `"${cond.ifMatch}"` }
            : (() => {
                throw new Error("an R2 put needs If-None-Match: * or If-Match");
              })();
      if (!(bytes instanceof Uint8Array))
        throw new Error("an R2 put needs bytes");
      const r = await call(
        "PUT",
        key,
        {
          body: bytes,
          headers: { ...headers, "content-type": "application/octet-stream" },
        },
        [],
      );
      return { etag: etagOf(r.headers) };
    },
    async listPrefixes(prefix, cursor) {
      if (prefix !== "releases/")
        throw new Error("listPrefixes only lists releases/");
      const q = new URLSearchParams({
        delimiter: "/",
        "list-type": "2",
        "max-keys": "1000",
        prefix,
      });
      if (cursor) q.set("continuation-token", cursor);
      const url = `${origin}/${bucket}?${q.toString()}`;
      const signed = await new AwsV4Signer({
        method: "GET",
        url,
        headers: { "x-amz-content-sha256": sha256Hex(new Uint8Array()) },
        accessKeyId,
        secretAccessKey,
        service: "s3",
        region: "auto",
      }).sign();
      const res = await f(signed.url.toString(), {
        method: "GET",
        headers: signed.headers,
      });
      const text = await res.text().catch(() => "");
      if (!res.ok)
        throw new CfError("GET", `r2s3:/${bucket}`, res.status, s3Code(text));
      const prefixes: string[] = [];
      const re =
        /<CommonPrefixes>\s*<Prefix>([^<]+)<\/Prefix>\s*<\/CommonPrefixes>/g;
      for (const m of text.matchAll(re)) if (m[1]) prefixes.push(m[1]);
      const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(text);
      const nextCursor =
        /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(
          text,
        )?.[1];
      return {
        prefixes,
        truncated,
        ...(nextCursor ? { nextCursor } : {}),
      };
    },
    async deleteProbe(key) {
      // Only probeR2Conditionals' throwaway keys; a release object or
      // floor.json is never deleted through this client.
      if (typeof key !== "string" || !PROBE_KEY.test(key))
        throw new Error(
          "deleteProbe only deletes the R2 probe's throwaway keys (probe/<32 hex>)",
        );
      await call("DELETE", key, {}, [404]);
    },
    async deleteStaged(key) {
      if (!isStagedReleaseKey(key))
        throw new Error(
          "deleteStaged only deletes a staged release object (releases/<version>/release/<file>, never the record)",
        );
      await call("DELETE", key, {}, [404]);
    },
  };
}

// Separate from the release client. CopyObject keeps HTTP and custom metadata
// server-side, including on objects larger than a Worker's memory limit.
export interface WorkspaceObjects {
  list(
    bucket: string,
    prefix: string,
    cursor?: string,
  ): Promise<{
    objects: { key: string; size: number; etag: string }[];
    cursor?: string;
  }>;
  copy(
    from: string,
    key: string,
    to: string,
    dest: string,
    etag: string,
  ): Promise<void>;
  remove(bucket: string, key: string): Promise<void>;
  digest?(bucket: string, key: string, etag: string): Promise<string>;
}
export function workspaceObjects(o: {
  accountId: string;
  credentials: R2Credentials;
  fetch: typeof fetch;
  env: Env;
  id: string;
  target: "shared" | "dedicated";
  sleep?: (ms: number) => Promise<void>;
}): WorkspaceObjects {
  if (
    !/^[a-f0-9]{32}$/.test(o.accountId) ||
    !workspaceId(o.id) ||
    !o.credentials.accessKeyId ||
    !o.credentials.secretAccessKey
  )
    throw new Error("Missing migration storage configuration");
  const dedicated = names(o.id, o.env).r2;
  const shared = names("shared-files", o.env).r2;
  const dest = o.target === "shared" ? shared : dedicated;
  const prefix = (bucket: string) => {
    if (bucket === shared) return o.id + "/";
    if (bucket === dedicated) return "";
    throw new Error("Invalid migration bucket");
  };
  function path(bucket: string, key: string) {
    const p = prefix(bucket);
    if (!key.startsWith(p)) throw new Error("Invalid migration prefix");
    checkObjectKey(key.slice(p.length));
    return (
      "/" + bucket + "/" + key.split("/").map(encodeURIComponent).join("/")
    );
  }
  async function request(
    method: string,
    url: string,
    headers: Record<string, string> = {},
  ) {
    let last = new CfError(method, "workspace R2", 0, "network");
    for (let i = 0; i < TRIES; i++) {
      if (i) await (o.sleep ?? retryBackoff)(500 * 2 ** (i - 1));
      try {
        const signed = await new AwsV4Signer({
          method,
          url: r2S3Origin(o.accountId) + url,
          headers: {
            ...headers,
            "x-amz-content-sha256": sha256Hex(new Uint8Array()),
          },
          service: "s3",
          region: "auto",
          ...o.credentials,
        }).sign();
        const res = await o.fetch(signed.url.toString(), {
          method,
          headers: signed.headers,
          redirect: "manual",
        });
        if (res.ok && method === "GET" && headers["if-match"]) {
          if (!res.body) throw new Error("Missing object");
          const h = createHash("sha256");
          const reader = res.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return h.digest("hex");
            h.update(value);
          }
        }
        const body = await res.text();
        if (res.ok && !/<Error[ >]/.test(body)) return body;
        last = new CfError(
          method,
          "workspace R2",
          res.status,
          res.status >= 300 && res.status < 400 ? "redirect" : s3Code(body),
        );
        if (res.status !== 429 && res.status < 500) throw last;
      } catch (err) {
        if (err instanceof CfError) throw err;
        last = new CfError(
          method,
          "workspace R2",
          0,
          `network: ${err instanceof Error ? err.name : "error"}`,
        );
      }
    }
    throw last;
  }
  const field = (xml: string, name: string) => {
    const value = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
    if (value === undefined) throw new Error("Invalid R2 list");
    const entities: Record<string, string> = {
      quot: '"',
      amp: "&",
      lt: "<",
      gt: ">",
      apos: "'",
    };
    return value.replace(
      /&(quot|amp|lt|gt|apos|#(?:x[0-9a-fA-F]+|[0-9]+));/g,
      (_, code: string) =>
        entities[code] ??
        String.fromCodePoint(
          code.startsWith("#x")
            ? Number.parseInt(code.slice(2), 16)
            : Number(code.slice(1)),
        ),
    );
  };
  return {
    digest(bucket, key, etag) {
      return request("GET", path(bucket, key), { "if-match": `"${etag}"` });
    },
    async list(bucket, p, cursor) {
      if (prefix(bucket) !== p) throw new Error("Invalid migration prefix");
      const q = new URLSearchParams({
        "list-type": "2",
        "encoding-type": "url",
        "max-keys": "200",
        prefix: p,
      });
      if (cursor) q.set("continuation-token", cursor);
      const xml = await request("GET", "/" + bucket + "?" + q);
      const objects = Array.from(
        xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g),
        ([chunk]) => ({
          key: decodeURIComponent(field(chunk, "Key")),
          size: Number(field(chunk, "Size")),
          etag: field(chunk, "ETag").replace(/^"(.*)"$/, "$1"),
        }),
      );
      const truncated = field(xml, "IsTruncated");
      const next =
        truncated === "true" ? field(xml, "NextContinuationToken") : undefined;
      if (
        Number(field(xml, "KeyCount")) !== objects.length ||
        (truncated !== "false" && !next)
      )
        throw new Error("Incomplete R2 list");
      return { objects, cursor: next };
    },
    async copy(from, key, to, k, etag) {
      if (
        to !== dest ||
        from === to ||
        key.slice(prefix(from).length) !== k.slice(prefix(to).length)
      )
        throw new Error("Invalid migration destination");
      const xml = await request("PUT", path(to, k), {
        "x-amz-copy-source": path(from, key),
        "x-amz-copy-source-if-match": '"' + etag + '"',
        "x-amz-metadata-directive": "COPY",
      });
      if (!xml.includes("<CopyObjectResult")) throw new Error("R2 copy failed");
    },
    async remove(bucket, key) {
      if (bucket !== dest) throw new Error("Invalid migration destination");
      await request("DELETE", path(bucket, key));
    },
  };
}
