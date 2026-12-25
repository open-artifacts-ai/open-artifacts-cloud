// The public App owns tenant isolation, migrations and request handling. This
// private adapter supplies only platform capabilities, deployment and teardown.
import { WorkerEntrypoint } from "cloudflare:workers";
import { WORKSPACE_NAME_KEY } from "@oa/server/src/env.ts";
import app from "@oa/server/src/index.ts";
import { withTenantEnv } from "@oa/server/src/multitenant/env.ts";
import shared, * as runtime from "@oa/server/src/multitenant/index.ts";
import { validInstall } from "@oa/server/src/multitenant/namespace.ts";
import { SYNC_DO_NAME } from "@oa/server/src/services/directory.ts";
import { VERSION } from "@oa/server/src/version.gen.ts";

import {
  readSnapshot,
  snapshotDigest,
  snapshotStream,
} from "../../../packages/provision/src/migrate.ts";
import { revokeAbandonedSelftestTokensInSql } from "../../../packages/provision/src/selftest-revoke.ts";

function check(id) {
  if (!validInstall(id)) throw new Error("Invalid workspace");
  return id;
}

// Only ctx.exports constructs an invocation with dynamic props. Returning
// the loopback binding keeps fetch (including WebSocket upgrades) native.
export class SharedGateway extends WorkerEntrypoint {
  forTenant(props) {
    check(props?.TENANT?.installId);
    return this.ctx.exports.SharedApp({ props });
  }
}

export class SharedApp extends WorkerEntrypoint {
  fetch(request) {
    return shared.fetch(request, this.env, this.ctx);
  }
}

// Keep scheduled operations off the Fetcher returned to dispatch.
export class SharedScheduled extends WorkerEntrypoint {
  async maintain(cron, scheduledTime) {
    const env = withTenantEnv(this.env, this.ctx.props.TENANT);
    await app.scheduled({ cron, scheduledTime }, env, this.ctx);
  }
}

const namespaces = new Set([
  "ASSISTANT_AGENT",
  "BUS_HUB",
  "DOC_ROOM",
  "DIRECTORY_SYNC",
  "ARTIFACT_RUNTIME",
  "STREAM_HUB",
  "USER_PRESENCE",
]);
const registry = "workspace:objects:";
async function erase(ctx) {
  for (const socket of ctx.getWebSockets())
    socket.close(1001, "Workspace closed");
  await ctx.storage.deleteAlarm();
  await ctx.storage.deleteAll();
}

// The workspace database also holds a private index of its physical DOs.
// Storage KV is independent of the SQL database and of SQL dump/restore.
export class WorkspaceDbDO extends runtime.WorkspaceDbDO {
  exportStream() {
    const data = this.exportSnapshot();
    this.ctx.storage.kv.put("workspace:migrated", true);
    return snapshotStream(data);
  }
  async restoreStream(stream) {
    const data = await readSnapshot(stream);
    // SharedControl has fenced this offline target. Permit replacing only
    // a prior migration (including a retry after a lost RPC response).
    const { kv } = this.ctx.storage;
    const used = kv.get("used");
    if (used && !kv.get("workspace:migrated"))
      throw new Error("Workspace in use");
    if (used) kv.delete("used");
    try {
      this.importSnapshot(data);
      kv.put("workspace:migrated", true);
    } catch (error) {
      if (used) kv.put("used", true);
      throw error;
    }
  }
  verifySnapshot() {
    return {
      ...snapshotDigest(this.exportSnapshot()),
      foreignKeyOk: !this.ctx.storage.sql
        .exec("pragma foreign_key_check")
        .toArray().length,
    };
  }
  remember(id, binding, name) {
    if (
      !this.ctx.id.equals(this.env.WORKSPACE_DB.idFromName(check(id))) ||
      !namespaces.has(binding) ||
      !name.startsWith(`${id}:`)
    )
      throw new Error("Invalid workspace object");
    const physical = this.env[binding].idFromName(name);
    this.ctx.storage.kv.put(`${registry}${binding}:${physical}`, {
      binding,
      name,
    });
  }
  async objects() {
    return [...(await this.ctx.storage.list({ prefix: registry, limit: 32 }))];
  }
  async forget(keys) {
    if (!keys.every((k) => k.startsWith(registry)))
      throw new Error("Invalid object key");
    await this.ctx.storage.delete(keys);
  }
  async eraseWorkspace() {
    await erase(this.ctx);
  }
  /**
   * Read-only check for active workspace BYOK credentials (open-artifacts#5711).
   * Returns true if `ai_byok_credentials` exists and contains any non-tombstone
   * row or any row with non-null `key_ciphertext`. Never mutates `used` state.
   */
  hasActiveByokCredentials() {
    const { sql } = this.ctx.storage;
    const table = sql
      .exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='ai_byok_credentials'",
      )
      .toArray();
    if (!table.length) return false;
    const rows = sql
      .exec(
        "SELECT 1 FROM ai_byok_credentials WHERE tombstone = 0 OR key_ciphertext IS NOT NULL LIMIT 1",
      )
      .toArray();
    return rows.length > 0;
  }
  revokeAbandonedSelftestTokens(input) {
    const { storage } = this.ctx;
    return storage.transactionSync(() => {
      const result = revokeAbandonedSelftestTokensInSql(storage.sql, input);
      if (result.revokedIds.length > 0 && !storage.kv.get("used"))
        storage.kv.put("used", true);
      return result;
    });
  }
}

function tracked(Base, binding) {
  return class extends Base {
    #namespace;
    constructor(ctx, env) {
      super(ctx, env);
      this.#namespace = env[binding];
      if (!ctx.storage.kv.get("workspace:registered")) {
        const name = ctx.storage.kv.get(WORKSPACE_NAME_KEY);
        const id = check(name?.split(":")[0]);
        void ctx.blockConcurrencyWhile(async () => {
          await env.WORKSPACE_DB.getByName(id).remember(id, binding, name);
          ctx.storage.kv.put("workspace:registered", true);
        });
      }
    }
    async eraseWorkspace(id, name) {
      // The preceding attempt may have cleared storage before recording
      // completion in the index. Check the physical id even on that retry.
      if (
        !name.startsWith(`${check(id)}:`) ||
        !this.ctx.id.equals(this.#namespace.idFromName(name))
      )
        throw new Error("Invalid workspace object");
      await erase(this.ctx);
    }
  };
}
export class AssistantAgent extends tracked(
  runtime.AssistantAgent,
  "ASSISTANT_AGENT",
) {}
export class BusHub extends tracked(runtime.BusHub, "BUS_HUB") {}
export class DocRoom extends tracked(runtime.DocRoom, "DOC_ROOM") {}
export class ArtifactRuntime extends tracked(
  runtime.ArtifactRuntime,
  "ARTIFACT_RUNTIME",
) {}
export class DirectorySync extends tracked(
  runtime.DirectorySync,
  "DIRECTORY_SYNC",
) {
  #stops = 0;
  async stopForLifecycle() {
    this.#stops++;
    // Check the local prototype, not a remote stub (which fabricates RPC
    // methods). Older pins have reset(): it invalidates the run epoch and
    // drops the token, but schedules an immediate alarm to apply the reset.
    if (typeof super.stop === "function") return super.stop();
    await this.ctx.blockConcurrencyWhile(async () => {
      await super.reset();
      await this.ctx.storage.deleteAlarm();
    });
  }
  async alarm() {
    const before = this.#stops;
    try {
      await super.alarm();
    } finally {
      // The old engine re-arms in finally, even after losing its epoch.
      if (before !== this.#stops) await this.ctx.storage.deleteAlarm();
    }
  }
}
export class UserPresence extends tracked(
  runtime.UserPresence,
  "USER_PRESENCE",
) {}
export class StreamHub extends tracked(runtime.StreamHub, "STREAM_HUB") {}

// Use the public DO migration RPCs directly on the same physical names
// as namespace(). The cold-start config comes from WorkspaceWakeConfig.
function migrationObject(env, tenant, kind, name) {
  const id = check(tenant?.installId);
  if (typeof name !== "string" || !name || name === "." || name === "..")
    throw new Error("Invalid migration object");
  const ns =
    kind === "artifact_runtime"
      ? env.ARTIFACT_RUNTIME
      : kind === "bus_hub"
        ? env.BUS_HUB
        : kind === "doc_room"
          ? env.DOC_ROOM
          : null;
  if (!ns) throw new Error("Invalid migration kind");
  return ns.getByName(`${id}:${name}`);
}

// Bound only to the scheduler. No lifecycle operation is accessible to
// dispatch, the MCP gateway or a tenant request.
export class SharedTasks extends WorkerEntrypoint {
  version() {
    return VERSION.split("+")[0];
  }
  async run(props, cron, now) {
    check(props?.TENANT?.installId);
    if (
      ![
        "oa:resume",
        "oa:close-sockets",
        "oa:directory-disconnect",
        "oa:directory-sync",
        "17 3 * * *",
      ].includes(cron)
    )
      throw new Error("Invalid workspace task");
    // Suspend, soft delete and shared-to-dedicated drain all close sockets
    // under the primary routing fence. Keep the existing scheduler RPC so
    // mixed versions need no new binding. Never revoke the directory grant.
    try {
      if (cron === "oa:close-sockets")
        await this.env.DIRECTORY_SYNC.getByName(
          `${props.TENANT.installId}:${SYNC_DO_NAME}`,
        ).stopForLifecycle();
    } finally {
      // A stop failure must still close sockets and write the bus marker.
      await this.ctx.exports.SharedScheduled({ props }).maintain(cron, now);
    }
  }
  exportDo(tenant, kind, name) {
    return migrationObject(
      this.env,
      tenant,
      kind,
      name,
    ).exportMigrationSnapshot();
  }
  importDo(tenant, kind, name, payload) {
    if (payload?.kind !== kind) throw new Error("Invalid migration payload");
    return migrationObject(
      this.env,
      tenant,
      kind,
      name,
    ).importMigrationSnapshot(payload);
  }
  exportSnapshot(id) {
    return this.env.WORKSPACE_DB.getByName(check(id)).exportStream();
  }
  importSnapshot(id, stream) {
    return this.env.WORKSPACE_DB.getByName(check(id)).restoreStream(stream);
  }
  verifySnapshot(id) {
    return this.env.WORKSPACE_DB.getByName(check(id)).verifySnapshot();
  }
  async cutSessions(id, expireFixture = false) {
    await this.env.WORKSPACE_DB.getByName(check(id)).batch([
      { sql: "UPDATE users SET session_epoch = session_epoch + 1", params: [] },
      ...(expireFixture
        ? [
            {
              sql: "UPDATE tokens SET revoked_at=?1 WHERE revoked_at IS NULL",
              params: [Date.now()],
            },
          ]
        : []),
    ]);
  }
  revokeAbandonedSelftestTokens(id, input) {
    return this.env.WORKSPACE_DB.getByName(
      check(id),
    ).revokeAbandonedSelftestTokens(input);
  }
  hasActiveByokCredentials(id) {
    return this.env.WORKSPACE_DB.getByName(
      check(id),
    ).hasActiveByokCredentials();
  }
  async adminFetch(props, path, method = "GET", bodyJson = null) {
    check(props?.TENANT?.installId);
    const isTelemetry =
      method === "GET" &&
      path === "/__oa/admin/telemetry" &&
      (bodyJson === null || bodyJson === undefined);
    const isRedeem =
      method === "POST" &&
      path === "/__oa/admin/support-access/redeem" &&
      typeof bodyJson === "string" &&
      bodyJson.length > 0 &&
      bodyJson.length <= 4096;
    if (!isTelemetry && !isRedeem)
      throw new Error("Invalid admin observability request");
    const host = props?.TENANT?.vars?.APP_HOST;
    if (typeof host !== "string" || !host)
      throw new Error("Invalid workspace host");
    const target = this.ctx.exports.SharedApp ?? this.ctx.exports.RedlineApp;
    if (typeof target !== "function")
      throw new Error("Workspace app unavailable");
    const req = new Request(`https://${host}${path}`, {
      method,
      ...(isRedeem
        ? {
            headers: { "content-type": "application/json" },
            body: bodyJson,
          }
        : {}),
    });
    const res = await target({
      props: { ...props, ADMIN_OBSERVABILITY: true },
    }).fetch(req);
    return { status: res.status, body: await res.text() };
  }
  async reconcileRecall(id, physicalIds) {
    if (typeof runtime.reconcileTenantRecall !== "function")
      throw new Error("Recall reconcile unavailable");
    if (!Array.isArray(physicalIds))
      throw new Error("Invalid recall inventory");
    await runtime.reconcileTenantRecall(this.env, check(id), physicalIds);
  }
  async purge(id) {
    const db = this.env.WORKSPACE_DB.getByName(check(id));
    // Fence and drain shared recall vectors before erasing DOs, R2 files or SQL.
    // Returning false lets the workflow resume until Vectorize deletions settle.
    if (typeof runtime.purgeTenantRecall === "function") {
      if (!(await runtime.purgeTenantRecall(this.env, id))) return false;
    } else if (this.env.RECALL_INDEX) {
      throw new Error("Recall purge unavailable");
    }
    // Bound a single invocation. The workflow resumes from the remaining
    // names/objects after a transient fault or a full page.
    for (let page = 0; page < 4; page++) {
      const objects = await db.objects();
      if (!objects.length) break;
      await Promise.all(
        objects.map(async ([, { binding, name }]) => {
          if (!namespaces.has(binding) || !name.startsWith(`${id}:`))
            throw new Error("Invalid workspace object");
          await this.env[binding].getByName(name).eraseWorkspace(id, name);
        }),
      );
      await db.forget(objects.map(([key]) => key));
      if (page === 3) return false;
    }
    const prefix = `${id}/`;
    const files = await this.env.FILES.list({ prefix, limit: 1000 });
    const keys = files.objects.map((o) => o.key);
    if (!keys.every((key) => key.startsWith(prefix)))
      throw new Error("Invalid workspace key");
    if (keys.length) await this.env.FILES.delete(keys);
    if (files.truncated) return false;
    await db.eraseWorkspace();
    return true;
  }
}

// No route, preview or public fetch entry.
export default { fetch: () => new Response(null, { status: 404 }) };
