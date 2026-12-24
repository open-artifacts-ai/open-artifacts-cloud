// Local adapters for Cloudflare's REST, S3 and script upload boundaries.
// The migration, scheduler, App, tenant D1 and both R2 buckets run in workerd.

import {
  d1ExportSnapshot,
  snapshotDigest,
} from "../../../packages/provision/src/migrate.ts";
import { migrate, publishMigration } from "../src/migrate.ts";
import { workspace } from "../src/tenant-config.ts";

export async function rehearse(c, id, target) {
  const { env } = c;
  const db = env.PLATFORM_DB;
  const prefix = env.OA_ENV === "prod" ? "oa-p-" : "oa-s-";
  const bucket = (name) =>
    name === prefix + id ? env.DEDICATED_FILES : env.SHARED_FILES;
  const objects = {
    async list(name, prefix, cursor) {
      const page = await bucket(name).list({ prefix, cursor });
      return { objects: page.objects, cursor: page.cursor };
    },
    async copy(from, key, to, dest) {
      const obj = await bucket(from).get(key);
      await bucket(to).put(dest, obj.body, {
        httpMetadata: obj.httpMetadata,
        customMetadata: obj.customMetadata,
      });
    },
    remove: (name, key) => bucket(name).delete(key),
  };
  const stmt = (sql, params = []) =>
    params.length ? env.DB.prepare(sql).bind(...params) : env.DB.prepare(sql);
  const cf = {
    accountId: env.ACCOUNT_ID,
    d1Bookmark: async () => "local",
    d1Get: async () => "local",
    d1NameOf: async () => prefix + id,
    d1Query: async (_, sql, params) => [await stmt(sql, params).all()],
    d1Batch: (_, batch) =>
      env.DB.batch(batch.map(({ sql, params }) => stmt(sql, params))),
    r2Exists: async () => true,
  };
  const digest = async () =>
    snapshotDigest(await d1ExportSnapshot(cf, env.ACCOUNT_ID, "local")).sha256;
  if (target === "shared") {
    await db
      .prepare(
        "UPDATE installs SET topology='dedicated', d1_id='local' WHERE id=?",
      )
      .bind(id)
      .run();
    await db
      .prepare("DELETE FROM shared_workspaces WHERE install_id=?")
      .bind(id)
      .run();
    for (const { host } of (
      await db
        .prepare("select host from hosts where install_id=?")
        .bind(id)
        .all()
    ).results)
      await env.HOSTS.put(host, id);
  }
  const job = {
    jobId: crypto.randomUUID(),
    installId: id,
    kind: `migrate_to_${target}`,
    allowDirectoryReset: false,
  };
  await db
    .prepare(
      "INSERT INTO jobs(id,kind,workflow,install_id,actor_kind,actor_key,actor_label,request_id,body_hash,args,status,created_at,updated_at) VALUES(?1,'update','manage_install',?2,'admin','admin:local','admin',?1,'local',?3,'running',1,1)",
    )
    .bind(job.jobId, id, JSON.stringify({ action: job.kind }))
    .run();
  const before = await digest();
  const promotion = {
    async preparePromotion() {},
    async deployPromotion(_row, _d1, _version, _settings, identity) {
      const vars = (await workspace(env, id, "manage")).data.tenant.vars;
      for (const key of [
        "SESSION_SECRET",
        "CONTENT_SIGNING_KEY",
        "DIRECTORY_TOKEN_KEY",
        "BYOK_ENCRYPTION_KEY",
        "INSTALL_OPTOUT_KEY",
        "BROKER_SIGNING_KEY",
      ])
        if (!vars[key] || vars[key] !== identity[key])
          throw new Error("Identity changed");
      // Only the local dedicated service reads this isolated fixture binding.
      await env.LOCAL_CONFIG.put(
        id,
        JSON.stringify({
          ...identity,
          INSTALL_ID: id,
          HOSTED: "1",
          ENVIRONMENT: "production",
        }),
      );
      return { tag: null, metadata: {} };
    },
  };
  const io = {
    ...env,
    DISPATCHER: {
      get: (_, options) => ({
        async fetch(url, init) {
          if (!options?.props?.MIGRATION)
            throw new Error("Missing private migration props");
          const kind = new URL(url).pathname.split("/")[2];
          if (init.method === "GET")
            return Response.json({
              kind,
              empty: false,
              tables: [{ name: "proof", rows: [[kind]] }],
              sha256: "a".repeat(64),
            });
          const data = JSON.parse(init.body);
          if (data.tables[0].rows[0][0] !== kind)
            throw new Error("Lost DO state");
          return Response.json({ sha256: data.sha256 });
        },
        scheduled: async ({ cron }) => {
          if (cron === "oa:close-sockets")
            await env.DB.prepare(
              "INSERT INTO settings (key,value) VALUES ('suspended','1')",
            ).run();
          else
            await env.DB.prepare(
              "DELETE FROM settings WHERE key='suspended'",
            ).run();
        },
      }),
    },
  };
  await migrate({ ...c, env: io }, job, { cf, objects, promotion });
  await publishMigration(c, job);
  const after = await digest();
  const record = await db
    .prepare(
      "select detail from hosted_audit where actor=? and action='job.done'",
    )
    .bind(`job:${job.jobId}`)
    .first("detail");
  return { before, after, ...JSON.parse(record) };
}
