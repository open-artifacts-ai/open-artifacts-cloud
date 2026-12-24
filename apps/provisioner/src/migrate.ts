import {
  type Cf,
  canonicalJson,
  copyR2BetweenDedicatedAndShared,
  d1ExportSnapshot,
  d1ImportSnapshot,
  hostsValue,
  type InstallRow,
  isReleaseVersion,
  type MigrationStep,
  NAMESPACES,
  names,
  newBrokerKey,
  newSecret,
  ownerEmailOf,
  parseHostsValue,
  RL_BASE,
  readSnapshot,
  type Snapshot,
  sha256Hex,
  snapshotDigest,
  snapshotHasActiveByokCredentials,
  snapshotStream,
  type Topology,
  verifyDigest,
  WfpProvisioner,
  type WorkspaceObjects,
} from "@oa/provision";
import { workspaceId } from "@oa/provision/shared";
import { inventory, transferObjects } from "./migration-objects.js";
import {
  callSystemJob,
  clearInstallSuspendMarker,
  closeInstallSockets,
  modeStatement,
  type OpsCtx,
  storedVars,
} from "./ops.js";
import {
  deployEnv,
  migrationClients,
  provisionerOptions,
} from "./provisioner.js";
import { refused } from "./recheck.js";
import { fenceShared, ownedHosts, publish, render } from "./shared.js";
import { auditStatement, doneStatement, readJob } from "./steps.js";
import { type SealedWorkspace, seal, workspace } from "./tenant-config.js";

export type MigrationAction = "migrate_to_shared" | "migrate_to_dedicated";
export type MigrationJob = {
  installId: string;
  jobId: string;
  kind: MigrationAction;
  allowDirectoryReset: boolean;
};
type Source = InstallRow & {
  topology: Topology;
  serving_mode: string;
  active_job_id: string;
};
export type MigrationServices = {
  cf: Pick<
    Cf,
    | "accountId"
    | "d1Bookmark"
    | "scriptExists"
    | "d1Get"
    | "d1Create"
    | "d1NameOf"
    | "d1Query"
    | "d1Batch"
    | "r2Exists"
    | "r2Create"
  >;
  objects: WorkspaceObjects;
  promotion?: Pick<WfpProvisioner, "preparePromotion" | "deployPromotion">;
};

async function directoryGuard(
  ctx: OpsCtx,
  job: MigrationJob,
  cf: MigrationServices["cf"],
  id: string,
  allow: boolean,
) {
  if (allow) return;
  const query = async (sql: string) => {
    const [r] = await cf.d1Query(id, sql);
    if (!r?.results || r.success === false)
      throw new Error("Directory check failed");
    return r.results;
  };
  const tables = await query(
    "select name from sqlite_master where type='table' and name in ('directory_connections','directory_state')",
  );
  for (const { name } of tables) {
    const rows = await query(
      name === "directory_state"
        ? "select 1 from directory_state where key in ('refresh','pending.refresh','binding','pending.binding') limit 1"
        : "select 1 from directory_connections limit 1",
    );
    if (rows.length) {
      await auditStatement(
        ctx,
        job.installId,
        "job.refused",
        { jobId: job.jobId, code: "directory_sync_active" },
        job.jobId,
      ).run();
      throw refused("directory_sync_active");
    }
  }
}

// Dedicated Worker secrets are write-only, so moving to shared must mint a
// fresh BYOK_ENCRYPTION_KEY. Active ai_byok_credentials rows (non-tombstoned)
// hold AES-GCM ciphertext sealed under the dedicated key and would silently
// fail decryption after cutover. Refuse fail-closed until the admin removes
// the saved key (leaving only tombstone rows with key_ciphertext IS NULL).
async function byokGuard(
  ctx: OpsCtx,
  job: MigrationJob,
  cf: MigrationServices["cf"],
  id: string,
) {
  const query = async (sql: string) => {
    const [r] = await cf.d1Query(id, sql);
    if (!r?.results || r.success === false)
      throw new Error("BYOK check failed");
    return r.results;
  };
  const tables = await query(
    "select name from sqlite_master where type='table' and name='ai_byok_credentials'",
  );
  if (!tables.length) return;
  const rows = await query(
    "select 1 from ai_byok_credentials where tombstone=0 or key_ciphertext is not null limit 1",
  );
  if (rows.length) {
    await auditStatement(
      ctx,
      job.installId,
      "job.refused",
      { jobId: job.jobId, code: "byok_credentials_active" },
      job.jobId,
    ).run();
    throw refused("byok_credentials_active");
  }
}

function hasActiveByokRotation(
  vars: Readonly<Record<string, string>>,
): boolean {
  const version = vars.BYOK_ENCRYPTION_KEY_VERSION?.trim();
  return Boolean(
    (version && (version !== "1" || !vars.BYOK_ENCRYPTION_KEY)) ||
      vars.BYOK_ENCRYPTION_KEY_PREVIOUS ||
      vars.BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION,
  );
}

// Match directory/store.ts wipeState. A mismatch tombstone and retirement
// markers still protect users from a previous directory after reconnect.
export function resetDirectory(data: Snapshot) {
  for (const t of data) {
    if (t.name === "directory_connections") t.rows = [];
    if (t.name !== "directory_state") continue;
    const k = t.columns.indexOf("key"),
      v = t.columns.indexOf("value");
    if (k < 0 || v < 0) throw refused("Unknown directory schema");
    const tombstone = t.rows.some(
      (r) => r[k] === "sync.state" && r[v] === "customer_mismatch",
    );
    t.rows = t.rows.filter(
      (r) =>
        r[k] === "tenant.retire" ||
        r[k] === "tenant.retired" ||
        (tombstone && (r[k] === "binding.prior" || r[k] === "sync.state")),
    );
  }
}

const RECALL_LEDGER_TABLES = new Set([
  "recall_vectors",
  "user_word_vectors",
  "user_word_vector_deletes",
  "user_words_embed_queue",
  "library_search_state",
  "library_search_changes",
  "library_search_cursors",
]);

const RECALL_SETTINGS_KEYS = new Set([
  "memory_embed_cursor",
  "memory_prune_cursor",
  "user_words_embed_paused_until",
  "user_words_reconcile_at",
  "user_words_reconcile_cursor",
  "user_words_reset_pending",
  "recall:purge",
]);

// Recall and Library semantic search tables, queues, cursors and settings
// belong to the topology's Vectorize index. Copying them verbatim into the
// destination database leaves vector IDs and search state pointing at the old
// index, deadlocking artifact purge, member erasure and tenant recall purge.
export function resetRecallLedger(data: Snapshot) {
  for (const t of data) {
    if (RECALL_LEDGER_TABLES.has(t.name)) {
      t.rows = [];
      continue;
    }
    if (t.name !== "settings") continue;
    const k = t.columns.indexOf("key");
    if (k < 0) throw refused("Unknown settings schema");
    t.rows = t.rows.filter(
      (r) =>
        typeof r[k] !== "string" ||
        (!RECALL_SETTINGS_KEYS.has(r[k]) && !r[k].startsWith("library:")),
    );
  }
}

async function hosts(ctx: OpsCtx, id: string, value: string) {
  const kv = ctx.env.HOSTS;
  if (!kv) throw refused("Missing HOSTS");
  const { results } = await ctx.env.PLATFORM_DB.prepare(
    "SELECT host FROM hosts WHERE install_id=?",
  )
    .bind(id)
    .all<{ host: string }>();
  if (!results.length) throw refused("Missing hosts");
  for (const { host } of results) {
    const prior = await kv.get(host);
    if (prior !== null && parseHostsValue(prior)?.installId !== id)
      throw refused("Host ownership mismatch");
    // A stale local KV read must never suppress a compensating write.
    await kv.put(host, value);
  }
}

export async function publishMigration(ctx: OpsCtx, job: MigrationJob) {
  const id = job.installId;
  const row = await ctx.env.PLATFORM_DB.prepare(
    "SELECT topology FROM installs i JOIN install_status s ON s.install_id=i.id WHERE i.id=? AND s.state='active' AND s.active_job_id IS NULL AND s.serving_mode='paused'",
  )
    .bind(id)
    .first<{ topology: Topology }>();
  if (
    !row ||
    job.kind !== `migrate_to_${row.topology}` ||
    (await readJob(ctx, job.jobId))?.status !== "done"
  )
    return;
  if (row.topology === "shared")
    await publish(
      ctx,
      (await workspace(ctx.env, id, "manage")).data,
      "serving",
      true,
    );
  else await hosts(ctx, id, id);
  await modeStatement(ctx, id, "serving").run();
}

export async function restoreSource(ctx: OpsCtx, job: MigrationJob) {
  const id = job.installId;
  const source = job.kind === "migrate_to_shared" ? "dedicated" : "shared";
  const row = await ctx.env.PLATFORM_DB.prepare(
    `SELECT s.serving_mode FROM installs i JOIN install_status s ON s.install_id=i.id WHERE i.id=? AND i.topology=? AND s.state='active' AND s.active_job_id=? AND s.serving_mode IN ('paused','serving')`,
  )
    .bind(id, source, job.jobId)
    .first<{ serving_mode: string }>();
  if (!row) return;
  if (row.serving_mode === "paused") {
    const result = await clearInstallSuspendMarker(ctx, id);
    if (result.outcome !== "ok") throw new Error("Source resume failed");
    await modeStatement(ctx, id, "serving").run();
  }
  // An earlier attempt may have restored the gate but only some hosts.
  await hosts(ctx, id, hostsValue(id, "serving", source));
}

export async function migrate(
  ctx: OpsCtx,
  job: MigrationJob,
  local?: MigrationServices,
  checkpoint: MigrationStep = (_, work) => work(),
) {
  const { env } = ctx;
  const e = deployEnv(env.OA_ENV);
  const { installId: id, jobId } = job;
  const db = env.PLATFORM_DB;
  const control = env.SHARED_CONTROL;
  // Replays skip completed steps. Refuse inside the first unfinished one
  // so jobStep records invalid_state and a checkpointed drain is recovered.
  const run: MigrationStep = (name, work) =>
    checkpoint(name, async () => {
      if (!env.DISPATCHER) throw refused("Dedicated hosting is disabled");
      return work();
    });
  const target = job.kind === "migrate_to_shared" ? "shared" : "dedicated";
  if (
    !workspaceId(id) ||
    !control ||
    !env.OPTOUT_ROOT_KEY ||
    !env.HOSTS ||
    !env.BROKER_REGISTRY ||
    !env.DIRECTORY_REGISTRY
  )
    throw refused("Missing migration bindings");
  const clients = async () =>
    local ?? migrationClients(env, ctx.io, id, target);
  const objectClient = async () => (await clients()).objects;
  const n = names(id, e);
  const account = env.ACCOUNT_ID;
  const source = async () => {
    const row = await db
      .prepare(`select i.*,s.serving_mode,s.active_job_id FROM installs i JOIN install_status s ON i.id=s.install_id
 WHERE i.id=? AND s.state='active' AND i.state='active' AND i.test_hooks=0 AND i.lease IS NULL`)
      .bind(id)
      .first<Source>();
    if (
      !row ||
      row.topology === target ||
      row.active_job_id !== jobId ||
      !["serving", "paused"].includes(row.serving_mode)
    )
      throw refused("Invalid migration state");
    const settings = storedVars(row.vars);
    if (settings.OAUTH_STORE !== "d1")
      throw refused("OAuth must be backfilled to d1");
    return row;
  };
  const promotionFor = async (data: SealedWorkspace) => {
    if (local?.promotion) return local.promotion;
    const v = data.tenant.vars;
    const opts = await provisionerOptions(env, `ss-${jobId}`, ctx.io, jobId);
    return new WfpProvisioner({
      ...opts,
      brokerEnabled: true,
      turnstile:
        v.TURNSTILE_SITE_KEY && v.TURNSTILE_SECRET
          ? { sitekey: v.TURNSTILE_SITE_KEY, secret: v.TURNSTILE_SECRET }
          : undefined,
      memberHashKey: v.MEMBER_HASH_KEY,
      optoutHashKey: v.OPTOUT_HASH_KEY,
      posthogKey: v.POSTHOG_KEY,
      posthogHost: v.POSTHOG_HOST,
      quonfigSdkKey: v.QUONFIG_SDK_KEY,
    });
  };
  const { version, d1, settingsHash } = await run(job.kind, async () => {
    const row = await source();
    const settings = storedVars(row.vars);
    const version = await control.version();
    if (!isReleaseVersion(version)) throw refused("Invalid App release");
    const { cf } = await clients();
    let data: SealedWorkspace;
    let d1 = row.d1_id;

    if (target === "shared") {
      const owner = ownerEmailOf(row);
      if (
        !d1 ||
        (await cf.d1NameOf(d1)) !== n.d1 ||
        !owner ||
        !control.importSnapshot ||
        !control.verifySnapshot
      )
        throw refused("Missing migration source");
      await directoryGuard(ctx, job, cf, d1, job.allowDirectoryReset);
      await byokGuard(ctx, job, cf, d1);
      const { kid, pkcs8, x } = newBrokerKey();
      const vars = await render(ctx, row.slug, settings, {
        APP_HOST: row.app_host,
        CONTENT_HOST: row.content_host,
        OWNER_EMAIL: owner,
        SESSION_SECRET: newSecret(),
        CONTENT_SIGNING_KEY: newSecret(),
        INSTALL_OPTOUT_KEY: newSecret(),
        DIRECTORY_TOKEN_KEY: newSecret(),
        BYOK_ENCRYPTION_KEY: newSecret(),
        BROKER_SIGNING_KEY: pkcs8,
      });
      data = {
        tenant: { installId: id, vars },
        settings: canonicalJson(settings),
        broker: { kid, x },
      };
    } else {
      data = (await workspace(env, id, "manage")).data;
      if (data.settings !== row.vars || !control.exportSnapshot)
        throw refused("Invalid shared settings");
      if (hasActiveByokRotation(data.tenant.vars)) {
        await auditStatement(
          ctx,
          job.installId,
          "job.refused",
          { jobId: job.jobId, code: "byok_rotation_active" },
          job.jobId,
        ).run();
        throw refused("byok_rotation_active");
      }
      if (
        !data.tenant.vars.BYOK_ENCRYPTION_KEY &&
        typeof control.hasActiveByokCredentials === "function" &&
        (await control.hasActiveByokCredentials(id))
      ) {
        await auditStatement(
          ctx,
          job.installId,
          "job.refused",
          {
            jobId: job.jobId,
            code: "byok_key_missing_with_active_credentials",
          },
          job.jobId,
        ).run();
        throw refused("byok_key_missing_with_active_credentials");
      }
      const promotion = await promotionFor(data);
      const existing = await cf.d1Get(n.d1);
      if (d1 && existing && existing !== d1)
        throw refused("Dedicated database ownership mismatch");
      const bucket = await cf.r2Exists(n.r2);
      // Native shared tenants have no dedicated allocation. Refuse collisions
      // before reserving their block or writing to any named resource.
      if (
        !d1 &&
        row.rl_ns < 0 &&
        (existing ||
          bucket ||
          (await cf.scriptExists(
            { kind: "namespace", ns: NAMESPACES[e] },
            n.script,
          )))
      )
        throw refused("Dedicated resource collision");
      if (row.rl_ns < 0) {
        const base = RL_BASE[e];
        const block = await db
          .prepare(
            `UPDATE installs SET rl_ns=(SELECT COALESCE(MAX(rl_ns)+8,?1) FROM installs WHERE rl_ns>=?1 AND rl_ns<?2) WHERE id=?3 AND rl_ns<0 AND topology='shared' AND NOT EXISTS(SELECT 1 FROM installs WHERE rl_ns>=?2-8 AND rl_ns<?2) RETURNING rl_ns`,
          )
          .bind(base, base + 1000000, id)
          .first<{ rl_ns: number }>();
        if (!block || block.rl_ns >= base + 1000000)
          throw refused("No rate limiter block");
        row.rl_ns = block.rl_ns;
      }
      d1 = existing ?? (await cf.d1Create(n.d1));
      if (!bucket) await cf.r2Create(n.r2);
      await promotion.preparePromotion(id, d1, version);
    }
    await ownedHosts(ctx, data.tenant);
    if (target === "shared") {
      // Dormant until cutover. Only private DO wake during import or
      // purge can open this row while topology is still dedicated.
      await db
        .prepare(`INSERT INTO shared_workspaces(install_id,sealed) VALUES(?,?)
    ON CONFLICT(install_id) DO UPDATE SET sealed=excluded.sealed,login_change=NULL`)
        .bind(id, await seal(env, data))
        .run();
    }
    return { version, d1, settingsHash: sha256Hex(data.settings) };
  });
  await copyR2BetweenDedicatedAndShared(objectClient, e, id, target, true, run);
  await run("drain", async () => {
    const row = await source();
    if (target === "shared" && job.allowDirectoryReset) {
      // A stale or unreadable token cannot prevent the requested reset.
      await callSystemJob(ctx, id, "oa:directory-disconnect", 30_000);
    }
    const pause = db
      .prepare(
        `UPDATE install_lifecycle SET serving_mode='paused' WHERE install_id=? AND suspended_at IS NULL AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='running')`,
      )
      .bind(id, jobId);
    const paused =
      row.topology === "shared"
        ? await fenceShared(db, id, pause)
        : await pause.run();
    if (!paused.meta.changes) throw refused("Lost migration job");
    await hosts(ctx, id, hostsValue(id, "paused", row.topology));
    if (row.topology === "shared")
      await control.run(
        (await workspace(env, id, "manage")).data.tenant,
        "oa:close-sockets",
        ctx.io.now(),
      );
    else await closeInstallSockets(ctx, id);
    // close-sockets persists a bus suspend marker. Clear it under the routing
    // fence so neither the snapshot nor a rollback inherits that marker.
    if ((await clearInstallSuspendMarker(ctx, id)).outcome !== "ok")
      throw new Error("Could not resume bus");
  });
  const files = await copyR2BetweenDedicatedAndShared(
    objectClient,
    e,
    id,
    target,
    false,
    run,
  );
  const { digest, sharedDigest, bookmark, plan, deployment } = await run(
    "transfer_database",
    async () => {
      const row = await source();
      const { cf } = await clients();
      if (target === "shared") {
        if (!control.importSnapshot || !control.verifySnapshot)
          throw refused("Missing snapshot service");
        await directoryGuard(ctx, job, cf, d1, job.allowDirectoryReset);
        await byokGuard(ctx, job, cf, d1);
        const bookmark = await cf.d1Bookmark(d1);
        const snapshot = await d1ExportSnapshot(cf, account, d1);
        if (job.allowDirectoryReset) resetDirectory(snapshot);
        resetRecallLedger(snapshot);
        const digest = snapshotDigest(snapshot);
        await control.importSnapshot(id, snapshotStream(snapshot));
        verifyDigest(digest, await control.verifySnapshot(id));
        return {
          digest,
          sharedDigest: digest,
          bookmark,
          plan: inventory(snapshot),
          deployment: null,
        };
      }
      if (!control.exportSnapshot) throw refused("Missing snapshot service");
      const { data } = await workspace(env, id, "manage");
      if (hasActiveByokRotation(data.tenant.vars)) {
        await auditStatement(
          ctx,
          job.installId,
          "job.refused",
          { jobId: job.jobId, code: "byok_rotation_active" },
          job.jobId,
        ).run();
        throw refused("byok_rotation_active");
      }
      const snapshot = await readSnapshot(await control.exportSnapshot(id));
      if (
        !data.tenant.vars.BYOK_ENCRYPTION_KEY &&
        snapshotHasActiveByokCredentials(snapshot)
      ) {
        await auditStatement(
          ctx,
          job.installId,
          "job.refused",
          {
            jobId: job.jobId,
            code: "byok_key_missing_with_active_credentials",
          },
          job.jobId,
        ).run();
        throw refused("byok_key_missing_with_active_credentials");
      }
      // Leave the retained source WorkspaceDbDO untouched so purgeRetainedShared
      // still drains its vectors from the shared index; reset only the
      // destination snapshot imported into dedicated D1.
      const sharedDigest = snapshotDigest(snapshot);
      resetRecallLedger(snapshot);
      const digest = snapshotDigest(snapshot);
      verifyDigest(digest, await d1ImportSnapshot(cf, account, d1, snapshot));
      const promotion = await promotionFor(data);
      const deployment = await promotion.deployPromotion(
        row,
        d1,
        version,
        storedVars(row.vars),
        {
          ...data.tenant.vars,
          DIRECTORY_TOKEN_KEY:
            data.tenant.vars.DIRECTORY_TOKEN_KEY ?? newSecret(),
          BYOK_ENCRYPTION_KEY:
            data.tenant.vars.BYOK_ENCRYPTION_KEY ?? newSecret(),
        },
      );
      return {
        digest,
        sharedDigest,
        bookmark: null,
        plan: inventory(snapshot),
        deployment,
      };
    },
  );
  const doCopied = await transferObjects(
    ctx,
    id,
    n.script,
    d1,
    target === "shared",
    plan,
    async () => (await clients()).cf,
    run,
  );
  await run("commit_topology", async () => {
    const row = await source();
    const { data, row: config } = await workspace(env, id, "wake");
    if (
      sha256Hex(data.settings) !== settingsHash ||
      canonicalJson(storedVars(row.vars)) !== data.settings
    )
      throw refused("Settings changed during migration");
    const extra: D1PreparedStatement[] = [];
    let tag = row.do_migration_tag;
    if (deployment) {
      tag = deployment.tag;
      extra.push(
        db
          .prepare(`INSERT INTO install_versions(install_id,version,vars,metadata,do_migration_tag,updated_at) VALUES(?,?,?,?,?,?)
     ON CONFLICT(install_id,version) DO UPDATE SET vars=excluded.vars,metadata=excluded.metadata,do_migration_tag=excluded.do_migration_tag,updated_at=excluded.updated_at`)
          .bind(
            id,
            version,
            data.settings,
            canonicalJson(deployment.metadata),
            tag,
            ctx.io.now(),
          ),
      );
    }
    if (!control.verifySnapshot) throw refused("Missing snapshot service");
    verifyDigest(sharedDigest ?? digest, await control.verifySnapshot(id));
    if (
      target === "shared" &&
      (await (await clients()).cf.d1Bookmark(d1)) !== bookmark
    )
      throw refused("Source changed during migration");
    if ((await control.version()) !== version)
      throw refused("App changed during migration");
    // Abort the entire transaction if the source, lifecycle or job changed.
    await db.batch([
      db
        .prepare(`INSERT INTO jobs(id) SELECT NULL WHERE NOT EXISTS(
     SELECT 1 FROM installs i JOIN install_status s ON s.install_id=i.id WHERE i.id=? AND i.topology=? AND i.vars=? AND i.state='active'
     AND i.test_hooks=0 AND i.lease IS NULL AND s.state='active' AND s.active_job_id=? AND s.serving_mode='paused'
     AND EXISTS (SELECT 1 FROM shared_workspaces w WHERE w.install_id=i.id AND w.sealed=?))`)
        .bind(id, row.topology, row.vars, jobId, config.sealed),
      ...extra,
      db
        .prepare(
          `UPDATE installs SET topology=?,d1_id=?,broker_kid=?,version=?,previous_version=NULL,vars=?,do_migration_tag=?,updated_at=? WHERE id=?`,
        )
        .bind(
          target,
          d1,
          data.broker.kid,
          version,
          data.settings,
          tag,
          ctx.io.now(),
          id,
        ),
      auditStatement(
        ctx,
        id,
        "job.done",
        {
          jobId,
          kind: job.kind,
          target,
          sha256: digest.sha256,
          totalRows: digest.totalRows,
          doCopied,
          ...files,
        },
        jobId,
      ),
      doneStatement(ctx, jobId),
    ]);
  });
}
