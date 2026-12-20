import { WorkerEntrypoint } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import {
  configOf,
  type RevokeSelftestTokensInput,
  type RevokeSelftestTokensResult,
  type TenantConfig,
  workspaceId,
} from "@oa/provision/shared";
import type { OpsEnv } from "./ops.js";

export interface SharedEnv {
  HOSTS?: KVNamespace;
  BROKER_REGISTRY?: KVNamespace;
  DIRECTORY_REGISTRY?: KVNamespace;
  SHARED_CONTROL?: import("@oa/provision/shared").DoTransfer & {
    exportSnapshot?(id: string): Promise<ReadableStream<Uint8Array>>;
    importSnapshot?(
      id: string,
      stream: ReadableStream<Uint8Array>,
    ): Promise<void>;
    verifySnapshot?(id: string): Promise<import("@oa/provision").Verification>;
    version(): Promise<string>;
    run(config: TenantConfig, cron: string, now: number): Promise<void>;
    cutSessions(id: string, expireFixture?: boolean): Promise<void>;
    purge(id: string): Promise<boolean>;
    revokeAbandonedSelftestTokens?(
      id: string,
      input: RevokeSelftestTokensInput,
    ): Promise<RevokeSelftestTokensResult>;
  };
}

export interface SealedWorkspace {
  tenant: TenantConfig;
  broker: { kid: string; x: string };
  // Compare with the authoritative public settings even on cache hits.
  settings: string;
}

const unavailable = () => new Error("Workspace unavailable");
const encoder = new TextEncoder();
function contextFor(env: OpsEnv) {
  if (env.OA_ENV === "staging") return "oa:shared-workspaces:staging:v1";
  if (env.OA_ENV === "prod") return "oa:shared-workspaces:prod:v1";
  throw unavailable();
}

// Domain-separated from the opt-out and member hash keys. Neither the root
// nor this key is bound to the edge, the App, or a customer Worker.
async function keyFor(env: OpsEnv, ctx: string) {
  const root = env.OPTOUT_ROOT_KEY;
  if (!root || root.length < 32) throw unavailable();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(root),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      info: encoder.encode(ctx),
      salt: new Uint8Array(),
    },
    key,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function cipher(ctx: string, id: string, iv: Uint8Array<ArrayBuffer>) {
  if (!workspaceId(id) || iv.length !== 12) throw unavailable();
  return {
    name: "AES-GCM",
    iv,
    additionalData: encoder.encode(`${ctx}:${id}`),
  };
}

const encode = (value: Uint8Array) => Buffer.from(value).toString("base64");
const decode = (value: string) =>
  Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

export async function seal(
  env: OpsEnv,
  data: SealedWorkspace,
): Promise<string> {
  const ctx = contextFor(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt(
    cipher(ctx, data.tenant.installId, iv),
    await keyFor(env, ctx),
    encoder.encode(JSON.stringify(data)),
  );
  return `v1.${encode(iv)}.${encode(new Uint8Array(body))}`;
}

const caches = new WeakMap<
  OpsEnv,
  Map<string, { sealed: string; at: number; data: SealedWorkspace }>
>();
const TTL = 30_000;
const LIMIT = 64;

async function open(env: OpsEnv, ctx: string, id: string, sealed: string) {
  let cache = caches.get(env);
  if (!cache) {
    cache = new Map();
    caches.set(env, cache);
  }
  const now = Date.now();
  const cacheKey = `${ctx}:${id}`;
  const prior = cache.get(cacheKey);
  if (
    prior &&
    prior.sealed === sealed &&
    now >= prior.at &&
    now - prior.at < TTL
  )
    return prior.data;
  cache.delete(cacheKey);
  const [v, nonce, body, ...extra] = sealed.split(".");
  if (v !== "v1" || !nonce || !body || extra.length) throw unavailable();
  const clear = await crypto.subtle.decrypt(
    cipher(ctx, id, decode(nonce)),
    await keyFor(env, ctx),
    decode(body),
  );
  const data = JSON.parse(new TextDecoder().decode(clear)) as SealedWorkspace;
  data.tenant = configOf(data.tenant, id);
  if (cache.size >= LIMIT) cache.delete(cache.keys().next().value as string);
  cache.set(cacheKey, { sealed, at: now, data });
  return data;
}

// Only the decrypted payload is cached. This primary D1 read fences stale
// HOSTS entries and invalidates every isolate on a lifecycle or config write.
export async function workspace(
  env: OpsEnv,
  id: string,
  access: "serve" | "wake" | "manage",
) {
  const ctx = contextFor(env);
  if (!workspaceId(id)) throw unavailable();
  const row =
    await env.PLATFORM_DB.prepare(`SELECT w.sealed, i.app_host, i.content_host, i.vars, i.state, i.inputs_hash,
      i.topology, i.row_version,
      l.serving_mode, l.suspended_at, l.deleted_at
    FROM shared_workspaces w JOIN installs i ON i.id=w.install_id
    JOIN install_lifecycle l ON l.install_id=i.id
    WHERE w.install_id=?1 AND ((i.topology='shared' AND i.state!='deleted') OR
      (?2=1 AND i.topology='dedicated' AND EXISTS (
        SELECT 1 FROM jobs j WHERE j.install_id=i.id AND j.status='running' AND (
          (j.kind='update' AND json_extract(j.args,'$.action')='migrate_to_shared'
            AND i.state='active' AND l.serving_mode='paused' AND l.deleted_at IS NULL AND l.suspended_at IS NULL)
          OR (j.kind='purge' AND l.deleted_at IS NOT NULL)))))`)
      .bind(id, access === "wake" ? 1 : 0)
      .first<{
        sealed: string;
        app_host: string;
        content_host: string;
        vars: string;
        state: string;
        inputs_hash: string;
        topology: string;
        row_version: number;
        serving_mode: string | null;
        suspended_at: number | null;
        deleted_at: number | null;
      }>();
  if (!row) throw unavailable();
  const active =
    row.topology === "shared" &&
    row.state === "active" &&
    row.serving_mode === "serving" &&
    row.suspended_at === null &&
    row.deleted_at === null;
  if (access === "serve" && !active) throw unavailable();
  const data = await open(env, ctx, id, row.sealed);
  const v = data.tenant.vars;
  // Teardown still needs the last authenticated config after a failed login
  // write. It must never acquire a serving lease from mismatched settings.
  const serving = active && row.vars === data.settings;
  if (
    row.app_host !== v.APP_HOST ||
    row.content_host !== v.CONTENT_HOST ||
    (access === "serve" && !serving)
  )
    throw unavailable();
  return { data, row, serving };
}

async function lookup(env: OpsEnv, req: Request, access: "serve" | "wake") {
  const headers = { "cache-control": "private, no-store" };
  const id = /^https:\/\/config\.internal\/workspaces\/([a-z0-9]+)$/.exec(
    req.url,
  )?.[1];
  if (req.method === "GET" && workspaceId(id)) {
    try {
      const { data, row, serving } = await workspace(env, id, access);
      if (access === "wake") {
        // refreshShared updates installs in the same batch as the sealed
        // config, advancing row_version even for two edits in the same ms.
        // fenceShared also advances it on drain. Include the live gate so
        // resume and restore invalidate a paused lease immediately.
        const configVersion = `${row.row_version}:${row.serving_mode}:${serving}`;
        return Response.json(
          { ...data.tenant, serving, configVersion },
          { headers },
        );
      }
      return Response.json(data.tenant, { headers });
    } catch {
      /* No errors, identifiers or config in logs or responses. */
    }
  }
  return new Response(null, { status: 404, headers });
}

// Named service bindings only. A paused workspace must still wake to close
// sockets, clear its marker and erase data, never to accept an edge request.
export class TenantConfigService extends WorkerEntrypoint<OpsEnv> {
  async fetch(req: Request) {
    const dedicated =
      /^https:\/\/config\.internal\/dedicated\/([a-z0-9]+)$/.exec(req.url)?.[1];
    if (req.method === "GET" && workspaceId(dedicated)) {
      const ok =
        await this.env.PLATFORM_DB.prepare(`SELECT 1 FROM installs i JOIN install_lifecycle l ON i.id=l.install_id
        WHERE i.id=? AND i.topology='dedicated' AND i.state IN ('active','upgrading','creating')
        AND (l.serving_mode='serving' OR l.serving_mode IS NULL) AND l.deleted_at IS NULL AND l.suspended_at IS NULL`)
          .bind(dedicated)
          .first();
      return new Response(null, { status: ok ? 204 : 503 });
    }
    return lookup(this.env, req, "serve");
  }
}
export class WorkspaceWakeConfig extends WorkerEntrypoint<OpsEnv> {
  fetch(req: Request) {
    return lookup(this.env, req, "wake");
  }
}
