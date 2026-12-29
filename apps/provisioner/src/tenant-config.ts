import { WorkerEntrypoint } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { deriveMemberHashKey } from "@oa/provision/member-hash";
import {
  configOf,
  isolatedVars,
  type RevokeSelftestTokensInput,
  type RevokeSelftestTokensResult,
  type TenantConfig,
  WORKSPACE_MODE_HEADER,
  WorkspaceUnavailableError,
  workspaceId,
} from "@oa/provision/shared";
import {
  type RunWorkspaceRole,
  registeredSlug,
  runWorkspaceSlug,
  runWorkspaceSpec,
} from "../../../scripts/ci/cloud-fixture-manifest.js";
import {
  REDLINE_ACTOR,
  REGISTERED_READY,
  REGISTERED_TEARDOWN,
} from "../../scheduler/src/provapi/fixture-expiry.js";
import type { OpsEnv } from "./ops.js";

export interface SharedEnv {
  HOSTS?: KVNamespace;
  BROKER_REGISTRY?: KVNamespace;
  DIRECTORY_REGISTRY?: KVNamespace;
  REDLINE_APP?: {
    forTenant(props: {
      TENANT: TenantConfig;
    }): Promise<{ fetch(request: Request): Promise<Response> }>;
  };
  REDLINE_CONTROL?: Pick<
    NonNullable<SharedEnv["SHARED_CONTROL"]>,
    "version" | "cutSessions" | "purge" | "run" | "adminFetch"
  > & { compensateMint(id: string, jobId: string): Promise<boolean> };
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
    hasActiveByokCredentials?(id: string): Promise<boolean>;
    adminFetch?(
      config: TenantConfig,
      path: string,
      method?: "GET" | "POST",
      bodyJson?: string | null,
    ): Promise<import("@oa/provision/telemetry").AdminObservabilityRpcResponse>;
  };
}

// All control calls must address the same Durable Object namespace as fetch.
// A missing staging binding can never fall back to the ordinary App.
export function controlFor(env: SharedEnv & { OA_ENV?: string }, run: boolean) {
  const control = run
    ? env.OA_ENV === "staging" && env.REDLINE_CONTROL
    : env.SHARED_CONTROL;
  if (!control) throw unavailable();
  return control;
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

function rootKeyFor(env: OpsEnv): string {
  const root = env.OPTOUT_ROOT_KEY;
  if (!root || root.length < 32) throw unavailable();
  return root;
}

// Domain-separated from the opt-out and member hash keys. Neither the root
// nor this key is bound to the edge, the App, or a customer Worker.
async function keyFor(env: OpsEnv, ctx: string) {
  const root = rootKeyFor(env);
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
  const memberIndex = env.MEMBER_INDEX === "1";
  const cacheKey = `${ctx}:${id}:${memberIndex ? "1" : "0"}`;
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
  const root = rootKeyFor(env);
  const clear = await crypto.subtle.decrypt(
    cipher(ctx, id, decode(nonce)),
    await keyFor(env, ctx),
    decode(body),
  );
  const data = JSON.parse(new TextDecoder().decode(clear)) as SealedWorkspace;
  const tenant = configOf(data.tenant, id);
  // Deterministic read-time overlay: legacy shared blobs sealed before
  // MEMBER_INDEX="1" receive MEMBER_HASH_KEY without re-sealing, and disabling
  // MEMBER_INDEX strips it consistently with dedicated installs' dropMemberHashKey.
  if (memberIndex) {
    tenant.vars.MEMBER_HASH_KEY = await deriveMemberHashKey(root);
  } else {
    delete tenant.vars.MEMBER_HASH_KEY;
  }
  data.tenant = tenant;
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
    await env.PLATFORM_DB.prepare(`SELECT w.sealed, i.slug, i.app_host, i.content_host, i.vars, i.state, i.inputs_hash,
      i.topology, i.row_version, i.test_hooks,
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
        slug: string;
        app_host: string;
        content_host: string;
        vars: string;
        state: string;
        inputs_hash: string;
        topology: string;
        row_version: number;
        test_hooks: number;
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
  if (access === "serve" && !active) {
    if (row.topology === "shared" && row.state !== "deleted") {
      if (row.deleted_at !== null || row.serving_mode === "closed")
        throw new WorkspaceUnavailableError("closed");
      if (row.suspended_at !== null || row.serving_mode === "paused")
        throw new WorkspaceUnavailableError("paused");
    }
    throw unavailable();
  }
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

async function lookup(
  env: OpsEnv,
  req: Request,
  access: "serve" | "wake",
  fixtureWake = false,
) {
  const headers = { "cache-control": "private, no-store" };
  const id = /^https:\/\/config\.internal\/workspaces\/([a-z0-9]+)$/.exec(
    req.url,
  )?.[1];
  if (req.method === "GET" && workspaceId(id)) {
    try {
      const { data, row, serving } = await workspace(env, id, access);
      const v = data.tenant.vars;
      const isRun = v.REDLINE_ATTEMPT !== undefined;
      const isolated = isolatedVars(v);
      if (
        (access === "wake" && fixtureWake !== isolated) ||
        row.test_hooks !== (isolated ? 1 : 0) ||
        (isolated &&
          (env.OA_ENV !== "staging" ||
            isRun === (v.REDLINE_SIGNUP !== undefined)))
      )
        throw unavailable();
      let expiresAt: number | undefined;
      if (isRun) {
        const role = v.REDLINE_ROLE as RunWorkspaceRole;
        const slug = runWorkspaceSlug(role, v.REDLINE_ATTEMPT);
        const policy = runWorkspaceSpec(role);
        if (
          env.OA_ENV !== "staging" ||
          v.TEST_DOMAIN !== policy.testDomain ||
          v.TIER !== policy.tier ||
          v.TEST_HOOKS !== "1" ||
          !v.TEST_HOOK_KEY ||
          v.APP_HOST !== slug + ".open-artifacts-staging.app" ||
          v.CONTENT_HOST !== slug + ".open-artifacts-staging.page" ||
          v.SITE_HOSTS
        )
          throw unavailable();
        const lease =
          await env.PLATFORM_DB.prepare(`SELECT f.expires_at FROM staging_fixtures f
          JOIN installs i ON i.id=f.install_id AND i.inputs_hash=f.signup_id
          WHERE f.environment='staging' AND f.role_state='disposable' AND f.role IS NULL
          AND f.topology='shared' AND i.topology='shared' AND f.provenance='create'
          AND f.purpose='run' AND f.created_by=?1 AND f.run_id=?2 AND f.install_id=?3
          AND i.slug=f.slug AND f.slug=?4 AND i.version=?5 AND i.test_hooks=1 AND i.row_version=?6
          AND f.lease_id<>'released-'||f.signup_id AND f.expiry_started_at IS NULL AND f.expires_at>?7`)
            .bind(
              REDLINE_ACTOR,
              v.REDLINE_ATTEMPT,
              id,
              slug,
              v.REDLINE_VERSION,
              row.row_version,
              Date.now(),
            )
            .first<{ expires_at: number }>();
        expiresAt = lease?.expires_at;
      } else if (isolated) {
        const slug = registeredSlug(v);
        const now = Date.now();
        const match = await env.PLATFORM_DB.prepare(`SELECT f.expires_at,
          (${REGISTERED_READY} AND f.operator_hold=0 AND f.migration_held=0 AND f.expiry_started_at IS NULL
          AND f.role_state<>'retiring' AND f.lease_id<>'released-'||f.signup_id) AS live
          FROM ${REGISTERED_TEARDOWN} AND i.id=?1 AND i.row_version=?2 AND f.signup_id=?3
          AND f.generation=?4 AND f.slug=?5 AND f.role IS ?6 AND i.owner_email=?7
          AND (f.role IS NOT NULL OR i.version=?8)`)
          .bind(
            id,
            row.row_version,
            v.REDLINE_SIGNUP,
            Number(v.REDLINE_GENERATION),
            slug,
            v.REDLINE_ROLE ?? null,
            v.OWNER_EMAIL,
            v.REDLINE_VERSION ?? null,
          )
          .first<{ expires_at: number; live: number }>();
        if (!match) throw unavailable();
        // A retained role's expires_at records its last reservation, not
        // its lifetime. Bound each fetched capability even on idle roles.
        if (match.live && (v.REDLINE_ROLE || match.expires_at > now))
          expiresAt = v.REDLINE_ROLE ? now + 60_000 : match.expires_at;
      }
      if (isolated && access === "serve" && !expiresAt) throw unavailable();
      if (access === "wake") {
        // refreshShared updates installs in the same batch as the sealed
        // config, advancing row_version even for two edits in the same ms.
        // fenceShared also advances it on drain. Include the live gate so
        // resume and restore invalidate a paused lease immediately.
        const live = serving && (!isolated || expiresAt !== undefined);
        const configVersion = `${row.row_version}:${row.serving_mode}:${live}`;
        return Response.json(
          { ...data.tenant, serving: live, configVersion, expiresAt },
          { headers },
        );
      }
      return Response.json(data.tenant, { headers });
    } catch (e) {
      if (access === "serve" && e instanceof WorkspaceUnavailableError) {
        return new Response(null, {
          status: 404,
          headers: { ...headers, [WORKSPACE_MODE_HEADER]: e.mode },
        });
      }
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

// Only bound to the fixture Worker. Paused and expired tenants may wake
// for teardown, but can never obtain a serving lease.
export class RedlineWakeConfig extends WorkerEntrypoint<OpsEnv> {
  fetch(req: Request) {
    return lookup(this.env, req, "wake", true);
  }
}
