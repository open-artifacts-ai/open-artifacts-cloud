import {
  brokerOrigin,
  type Cf,
  canonicalJson,
  copyR2BetweenDedicatedAndShared,
  d1ExportSnapshot,
  d1ImportSnapshot,
  hostsValue,
  type InstallRow,
  isReleaseVersion,
  NAMESPACES,
  names,
  newBrokerKey,
  newSecret,
  ownerEmailOf,
  parseHostsValue,
  type RegistryEntry,
  RL_BASE,
  readSnapshot,
  registryDomains,
  registryEntry,
  registryKey,
  snapshotDigest,
  snapshotStream,
  type Topology,
  verifyDigest,
  WfpProvisioner,
  type WorkspaceObjects,
} from "@oa/provision";
import { workspaceId } from "@oa/provision/shared";
import {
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
import { ownedHosts, publish, render } from "./shared.js";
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
        "migration.refused",
        { jobId: job.jobId, code: "directory_sync_active" },
        job.jobId,
      ).run();
      throw refused("directory_sync_active");
    }
  }
}

// During registration either runtime must still be able to authenticate.
// Publish removes the old public key once the new identity is durable.
async function registerBroker(
  ctx: OpsCtx,
  data: SealedWorkspace,
  oldKid: string | null,
) {
  const { installId, vars } = data.tenant;
  const key = registryKey(installId);
  const origin = brokerOrigin(vars.APP_HOST as string);
  for (const ns of [ctx.env.BROKER_REGISTRY, ctx.env.DIRECTORY_REGISTRY]) {
    if (!ns) throw refused("Missing broker registry");
    const prior = await ns.get(key);
    const entry: RegistryEntry | null = prior ? JSON.parse(prior) : null;
    if (
      entry &&
      (entry.installId !== installId ||
        entry.origin !== origin ||
        entry.disabled)
    )
      throw refused("Broker registry mismatch");
    const old = entry?.keys.find((k) => k.kid === oldKid);
    if (oldKid && !old && (entry || ns === ctx.env.BROKER_REGISTRY))
      throw refused("Missing active broker key");
    await ns.put(
      key,
      JSON.stringify(
        registryEntry({
          installId,
          origin,
          domains: registryDomains(vars.AUTH_DOMAINS),
          keys: old ? [old, data.broker] : [data.broker],
        }),
      ),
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
    `SELECT 1 FROM installs i JOIN install_status s ON s.install_id=i.id WHERE i.id=? AND i.topology=? AND s.state='active' AND s.active_job_id=? AND s.serving_mode='paused'`,
  )
    .bind(id, source, job.jobId)
    .first();
  if (!row) return;
  const result = await clearInstallSuspendMarker(ctx, id);
  await hosts(ctx, id, hostsValue(id, "serving", source));
  if (result.outcome !== "ok") throw new Error("Source resume failed");
  await modeStatement(ctx, id, "serving").run();
}

export async function migrate(
  ctx: OpsCtx,
  job: MigrationJob,
  local?: MigrationServices,
) {
  const { env } = ctx;
  const e = deployEnv(env.OA_ENV);
  const { installId: id, jobId } = job;
  const db = env.PLATFORM_DB;
  const control = env.SHARED_CONTROL;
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
  // A lost batch response must never undo a committed cutover.
  if ((await readJob(ctx, jobId))?.status === "done") return;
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
  const version = await control.version();
  if (!isReleaseVersion(version)) throw refused("Invalid App release");
  const n = names(id, e);
  const account = env.ACCOUNT_ID;
  const { cf, objects } =
    local ?? (await migrationClients(env, ctx.io, id, target));
  let data: SealedWorkspace;
  let d1 = row.d1_id;
  let promotion = local?.promotion;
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
    const { kid, pkcs8, x } = newBrokerKey();
    const vars = await render(ctx, row.slug, settings, {
      APP_HOST: row.app_host,
      CONTENT_HOST: row.content_host,
      OWNER_EMAIL: owner,
      SESSION_SECRET: newSecret(),
      CONTENT_SIGNING_KEY: newSecret(),
      INSTALL_OPTOUT_KEY: newSecret(),
      DIRECTORY_TOKEN_KEY: newSecret(),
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
    const v = data.tenant.vars;
    if (!promotion) {
      const opts = await provisionerOptions(env, `ss-${jobId}`, ctx.io, jobId);
      promotion = new WfpProvisioner({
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
    }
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
  await copyR2BetweenDedicatedAndShared(objects, e, id, target, true);
  const paused = await db
    .prepare(
      `UPDATE install_lifecycle SET serving_mode='paused' WHERE install_id=? AND suspended_at IS NULL AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='running')`,
    )
    .bind(id, jobId)
    .run();
  if (!paused.meta.changes) throw refused("Lost migration job");
  await hosts(ctx, id, hostsValue(id, "paused", row.topology));
  if (row.topology === "shared")
    await control.run(data.tenant, "oa:close-sockets", ctx.io.now());
  else await closeInstallSockets(ctx, id);
  // close-sockets persists a bus suspend marker. Clear it under the routing
  // fence so neither the snapshot nor a rollback inherits that marker.
  if ((await clearInstallSuspendMarker(ctx, id)).outcome !== "ok")
    throw new Error("Could not resume bus");
  const files = await copyR2BetweenDedicatedAndShared(objects, e, id, target);
  const extra: D1PreparedStatement[] = [];
  let digest: ReturnType<typeof snapshotDigest>;
  let tag = row.do_migration_tag;
  let bookmark: string | undefined;
  if (target === "shared") {
    if (!control.importSnapshot || !control.verifySnapshot)
      throw refused("Missing snapshot service");
    await directoryGuard(ctx, job, cf, d1, job.allowDirectoryReset);
    bookmark = await cf.d1Bookmark(d1);
    const snapshot = await d1ExportSnapshot(cf, account, d1);
    digest = snapshotDigest(snapshot);
    await control.importSnapshot(id, snapshotStream(snapshot));
    verifyDigest(digest, await control.verifySnapshot(id));
    await registerBroker(ctx, data, row.broker_kid);
    extra.push(
      db
        .prepare(`INSERT INTO shared_workspaces(install_id,sealed) VALUES(?,?)
    ON CONFLICT(install_id) DO UPDATE SET sealed=excluded.sealed,login_change=NULL`)
        .bind(id, await seal(env, data)),
    );
  } else {
    if (!promotion || !control.exportSnapshot)
      throw refused("Missing promotion service");
    const snapshot = await readSnapshot(await control.exportSnapshot(id));
    digest = snapshotDigest(snapshot);
    verifyDigest(digest, await d1ImportSnapshot(cf, account, d1, snapshot));
    const deployment = await promotion.deployPromotion(
      row,
      d1,
      version,
      settings,
      {
        ...data.tenant.vars,
        DIRECTORY_TOKEN_KEY:
          data.tenant.vars.DIRECTORY_TOKEN_KEY ?? newSecret(),
      },
    );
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
  if (target === "dedicated") {
    if (!control.verifySnapshot) throw refused("Missing snapshot service");
    verifyDigest(digest, await control.verifySnapshot(id));
  } else if ((await cf.d1Bookmark(d1)) !== bookmark)
    throw refused("Source changed during migration");
  if ((await control.version()) !== version)
    throw refused("App changed during migration");
  // Abort the entire transaction if the source, lifecycle or job changed.
  await db.batch([
    db
      .prepare(`INSERT INTO jobs(id) SELECT NULL WHERE NOT EXISTS(
     SELECT 1 FROM installs i JOIN install_status s ON s.install_id=i.id WHERE i.id=? AND i.topology=? AND i.vars=? AND i.state='active'
     AND i.test_hooks=0 AND i.lease IS NULL AND s.state='active' AND s.active_job_id=? AND s.serving_mode='paused')`)
      .bind(id, row.topology, row.vars, jobId),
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
        ...files,
      },
      jobId,
    ),
    doneStatement(ctx, jobId),
  ]);
}
