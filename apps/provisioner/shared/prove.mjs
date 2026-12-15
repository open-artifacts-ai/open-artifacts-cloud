// Run from the overlay root with the four Wrangler --dry-run bundle paths.
// Only local workerd, no external traffic, credentials or deployed test hooks.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

const require = createRequire(resolve("apps/provisioning/package.json"));
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const { unstable_splitSqlQuery: split } = require("wrangler");
const { build } = require("esbuild");
const [app, dispatch, provisioner, scheduler] = process.argv
  .slice(2, 6)
  .map((p) => readFileSync(p, "utf8"));
assert(
  scheduler,
  "Expected App, dispatch, provisioner and scheduler bundle paths",
);
const appConfig = JSON.parse(
  readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8"),
);
const target = process.argv[6] ?? "staging";
assert(target === "staging" || target === "prod");
const prod = target === "prod";
const domain = prod ? "open-artifacts.app" : "open-artifacts-staging.app";
const dashboard = readFileSync(
  resolve("apps/server/dist-assets/index.html"),
  "utf8",
);
const entry = dashboard.match(/<script [^>]+src="(\/assets\/[^"]+)"/)?.[1];
assert(entry, "Expected the built dashboard");
const options = {
  compatibilityDate: appConfig.compatibility_date,
  modules: true,
  outboundService: () => new Response(null, { status: 503 }),
};
const d1Databases = { PLATFORM_DB: "platform" };
const config = { name: "provisioner", entrypoint: "TenantConfigService" };
const sharedControl = { name: "scheduler", entrypoint: "SharedControl" };
const bindings = {
  OA_ENV: target,
  APP_DOMAIN: domain,
  LOGIN_CHANGE: prod ? "0" : "1",
  LOGIN_CHANGE_SLUGS: "",
  AUTH_BROKER_ORIGIN: `https://auth.${domain}`,
  DIRECTORY_BROKER_ORIGIN: `https://directory.${domain}`,
};
const platform = {
  ...options,
  d1Databases,
  compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
  bindings,
};
const kvNamespaces = {
  HOSTS: "hosts",
  BROKER_REGISTRY: "broker",
  DIRECTORY_REGISTRY: "directory",
};

// Inject an authenticated principal only at the API boundary. Run the actual
// R4 handler, admission/activation and settings/lifecycle code on local D1.
const rehearsal = (
  await build({
    write: false,
    bundle: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"],
    stdin: {
      resolveDir: resolve("."),
      contents: `
import {rehearse} from "./apps/provisioner/shared/proof-migration.mjs";
import {invokeRoute} from "./apps/provisioning/src/routes/invoke.ts";
import {purgeRetainedShared,purgeShared, refreshShared, setSharedMode} from "./apps/provisioner/src/shared.ts";
import {RUNTIME_IO} from "./apps/provisioner/src/workflow.ts";
export default {async fetch(req,env,ctx) {
  const {slug,id,action}=await req.json();
  const c={env,io:RUNTIME_IO};
  if(action==="dedicated"||action==="shared") return Response.json(await rehearse(c,id,action));
  if(action==="signup") {
    const selfServe=slug==="second-team";
    const principal=selfServe?{kind:"user",actorKey:"user:second",rateKey:"user:second",label:"second@example.test",email:"second@example.test",scopes:[],sub:"second",hd:"example.test"}:{kind:"admin",actorKey:"admin:owner@example.test",rateKey:"admin:owner@example.test",label:"owner@example.test",scopes:[],email:"owner@example.test",sub:"123",authAt:0};
    const body=selfServe?{requestId:crypto.randomUUID(),slug,turnstile:"local"}:{requestId:crypto.randomUUID(),slug,ownerEmail:slug+"@example.test",tier:"business",auth:{providers:["google"],domains:[]},sendWelcome:false};
    const api={...env,RL_PV_WRITE:{limit:async()=>({success:true})}};
    const r=await invokeRoute(api,ctx,principal,"R4",{body},{kind:"http",client:{ip:"127.0.0.1",host:"api.${domain}"}});
    return Response.json(r.body,{status:r.status});
  }
  if(action==="version") return Response.json(await env.SHARED_CONTROL.version());
  if(action==="cutSessions") await env.SHARED_CONTROL.cutSessions(id);
  else if(action==="purgeRetained") {
    const job=crypto.randomUUID();
    await env.PLATFORM_DB.prepare("UPDATE install_lifecycle SET deleted_at=1,purge_at=2,serving_mode='closed' WHERE install_id=?").bind(id).run();
    await env.PLATFORM_DB.prepare("INSERT INTO jobs(id,kind,workflow,install_id,actor_kind,actor_key,actor_label,request_id,body_hash,args,status,created_at,updated_at) VALUES(?1,'purge','manage_install',?2,'admin','admin:local','admin',?1,'local','{}','running',1,1)").bind(job,id).run();
    if(!await purgeRetainedShared(c,id))throw new Error("Unexpected purge continuation");
  }
  else if(action==="purge") await purgeShared(c,id);
  else if(action==="refresh"){
    const vars=await env.PLATFORM_DB.prepare("SELECT vars FROM installs WHERE id=?").bind(id).first("vars");
    await refreshShared(c,id,{...JSON.parse(vars), AUTH_PROVIDERS:"google", AUTH_DOMAINS:"example.test", AUTH_DOMAIN_JOIN:"member", AUTH_DOMAIN_JOIN_SOURCE:"owner"});
  } else {
    const r=await env.TENANT_CONFIG.fetch("https://config.internal/workspaces/"+id);
    const tenant=await r.json();
    if(action==="pause") {
      await setSharedMode(c,id,"paused");
      await env.SHARED_CONTROL.run(tenant,"oa:close-sockets",Date.now());
    } else {
      await env.SHARED_CONTROL.run(tenant,"oa:resume",Date.now());
      await setSharedMode(c,id,"serving");
      await env.PLATFORM_DB.prepare("UPDATE install_lifecycle SET serving_mode='serving' WHERE install_id=?").bind(id).run();
    }
  }
  return Response.json(true);
}};
`,
    },
  })
).outputFiles[0].text;

const widget = {
  name: prod ? "oa-p-turnstile" : "oa-s-turnstile",
  sitekey: "local-test-widget",
  secret: "local-test-secret",
};
const outboundService = async (req) => {
  const u = new URL(req.url);
  if (
    u.hostname === "challenges.cloudflare.com" &&
    u.pathname === "/turnstile/v0/siteverify"
  )
    return Response.json({
      success: true,
      action: "signup",
      hostname: `api.${domain}`,
    });
  if (req.method === "GET" && u.hostname === "api.cloudflare.com") {
    if (u.pathname.endsWith("/challenges/widgets"))
      return Response.json({ success: true, result: [widget] });
    if (u.pathname.endsWith("/challenges/widgets/" + widget.sitekey))
      return Response.json({ success: true, result: widget });
  }
  throw new Error("Unexpected external request in local proof");
};
const operator = {
  ...platform,
  kvNamespaces,
  bindings: {
    ...bindings,
    WELCOME_FROM: "noreply@example.test",
    SIGNUPS_ENABLED: "true",
    SIGNUP_DAILY_CAP: "20",
    SELF_SERVE_TIER: "trial",
    ACCOUNT_ID: "1".repeat(32),
    ADMIN_SESSION_KEY: "test".repeat(12),
    OPTOUT_ROOT_KEY: "r".repeat(48),
    SHARED_NEW_SIGNUPS: "1",
    [prod ? "PROD_BUS_ALL" : "STAGING_BUS_ALL"]: "1",
  },
  serviceBindings: { SHARED_CONTROL: sharedControl },
};
const unavailable = async () => new Response(null, { status: 503 });
function configFor(version) {
  // Supply local release metadata without tagging a checkout. Only this
  // in-memory version string changes between the two simulated releases.
  const bundle = app.replace(
    /\bVERSION = "[0-9]+\.[0-9]+\.[0-9]+[^"]*";/,
    'VERSION = "' + version + '";',
  );
  return convertV4MiniflareOptions({
    workers: [
      {
        ...options,
        name: "dispatch",
        // Miniflare has no dispatch namespaces. Map the one dedicated script
        // to a local service, retaining the real dispatch routing and gates.
        script: dispatch.replaceAll(
          "env.DISPATCHER.get(",
          "(() => env.DEDICATED)(",
        ),
        kvNamespaces: { HOSTS: "hosts" },
        serviceBindings: {
          DEDICATED: "dedicated",
          SHARED_APP: { name: "app", entrypoint: "SharedGateway" },
          TENANT_CONFIG: config,
          BILLING: unavailable,
          LOGIN: unavailable,
        },
        bindings,
      },
      {
        ...options,
        name: "dedicated",
        durableObjects: {
          BUS_HUB: { className: "DedicatedBus", useSQLite: true },
        },
        compatibilityFlags: appConfig.compatibility_flags,
        d1Databases: { DB: "tenant" },
        r2Buckets: { FILES: "dedicated-files" },
        kvNamespaces: { LOCAL_CONFIG: "local-config" },
        script:
          bundle.replace(
            "index_default as default",
            "BusHub as DedicatedBus,localDedicated as default",
          ) +
          `
        const localDedicated={async fetch(req,env,ctx){
          const id=await env.LOCAL_CONFIG.get("id");
          const vars=await env.LOCAL_CONFIG.get(id,"json");
          return src_default.fetch(req,{...env,...vars},ctx);
        }};
        `,
      },
      {
        ...options,
        name: "app",
        // The pinned public DOs predate migration. Supply the two methods
        // locally on the actual tracked classes, including real storage,
        // tenant wake, registration and erasure. Never change deployed code.
        script: bundle
          .replace(
            "this.#namespace = env[",
            "this.observe = env.OBSERVE; this.#namespace = env[",
          )
          .replace(
            /async eraseWorkspace\(id\d*, name\d*\) \{/,
            (match) => `
          async exportMigrationSnapshot(){return this.ctx.storage.kv.get("proof:snapshot");}
          async importMigrationSnapshot(data){
            this.ctx.storage.kv.put("proof:snapshot",data);
            return {sha256:data.sha256};
          }
          ${match}
        `,
          )
          .replaceAll(
            "await erase(this.ctx);",
            `
          const proof=this.ctx.storage.kv.get("proof:snapshot");
          const isDb=typeof this.exportStream==="function";
          await erase(this.ctx);
          if(this.ctx.storage.kv.get("proof:snapshot"))throw new Error("Leaked state");
          if(proof||isDb)await (this.observe??this.env.OBSERVE).put(proof?.kind??"database",String(this.ctx.id));
        `,
          ),
        kvNamespaces: { OBSERVE: "observations" },
        compatibilityFlags: appConfig.compatibility_flags,
        durableObjects: Object.fromEntries(
          appConfig.env[target].durable_objects.bindings.map((b) => [
            b.name,
            { className: b.class_name, useSQLite: true },
          ]),
        ),
        r2Buckets: { FILES: "shared-files" },
        serviceBindings: {
          ASSETS: (req) =>
            new URL(req.url).pathname === "/"
              ? new Response(dashboard, {
                  headers: { "content-type": "text/html" },
                })
              : new Response(null, { status: 404 }),
          EMAIL: { name: "fixtures", entrypoint: "Mail" },
          TENANT_CONFIG: { ...config, entrypoint: "WorkspaceWakeConfig" },
        },
      },
      {
        ...operator,
        name: "provisioner",
        script: provisioner,
        outboundService,
        serviceBindings: {
          ...operator.serviceBindings,
          WELCOME_EMAIL: { name: "fixtures", entrypoint: "Mail" },
          PROVISION_TOKEN: { name: "fixtures", entrypoint: "Token" },
          BILLING: { name: "fixtures", entrypoint: "Billing" },
        },
      },
      {
        ...options,
        name: "fixtures",
        script: `import {WorkerEntrypoint} from 'cloudflare:workers';
      export class Mail extends WorkerEntrypoint {send(){return true}}
      export class Token extends WorkerEntrypoint {get(){return "test-token"}}
      export class Monitor extends WorkerEntrypoint {
        tokenStatus(){return {status:"active",expiresAt:Date.now()+8640000000,daysLeft:100}}
        create(){throw new Error("Unexpected dedicated workflow in local proof")}
      }
      export class Billing extends WorkerEntrypoint {soloStart(id,verified){
        if(!verified || verified.installId!==id) throw new Error("missing billing proof");
        return {ok:true,tier:"solo",status:"active",trialEndsAt:null,graceUntil:null,soloTrialEndsAt:1,version:1};
      }}`,
      },
      {
        ...platform,
        name: "scheduler",
        script: scheduler,
        outboundService: { name: "dispatch" },
        serviceBindings: {
          PROVISIONER: { name: "fixtures", entrypoint: "Monitor" },
          PROVISION_INSTALL: { name: "fixtures", entrypoint: "Monitor" },
          MANAGE_INSTALL: { name: "fixtures", entrypoint: "Monitor" },
          SHARED_TASKS: { name: "app", entrypoint: "SharedTasks" },
          TENANT_CONFIG: config,
        },
      },
      {
        ...operator,
        name: "control",
        d1Databases: { ...d1Databases, DB: "tenant" },
        r2Buckets: {
          SHARED_FILES: "shared-files",
          DEDICATED_FILES: "dedicated-files",
        },
        kvNamespaces: { ...kvNamespaces, LOCAL_CONFIG: "local-config" },
        script: rehearsal,
        serviceBindings: {
          ...operator.serviceBindings,
          PROVISIONER: { name: "provisioner", entrypoint: "ProvisionerRpc" },
          SHARED_SIGNUPS: { name: "provisioner", entrypoint: "SharedSignups" },
          TENANT_CONFIG: { ...config, entrypoint: "WorkspaceWakeConfig" },
        },
      },
    ],
  });
}
const mf = new Miniflare(await configFor("0.910.0"));
try {
  const db = await mf.getD1Database("PLATFORM_DB", "provisioner");
  const migrations = "apps/platform-db/migrations";
  for (const name of readdirSync(migrations)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    await db.batch(
      split(readFileSync(resolve(migrations, name), "utf8")).map((q) =>
        db.prepare(q),
      ),
    );
  }
  const run = async (action, id, slug) => {
    const control = await mf.getWorker("control");
    const r = await control.fetch("https://control.test/", {
      method: "POST",
      body: JSON.stringify({ action, id, slug }),
    });
    assert.equal(r.status, action === "signup" ? 202 : 200, action);
    return r.json();
  };
  let release = "0.910.0";
  const tenant = async (slug) => {
    const t = performance.now();
    const { job, install } = await run("signup", null, slug);
    const elapsed = Math.round(performance.now() - t);
    assert.equal(job.status, "done");
    assert.equal(install.state, "active");
    const workspace = { id: install.id, host: install.appHost };
    assert.equal(workspace.host, slug + "." + bindings.APP_DOMAIN);
    await Promise.all([health(workspace), shell(workspace)]);
    const firstPage = Math.round(performance.now() - t);
    const row = await db
      .prepare(
        "SELECT id,app_host,sealed FROM installs i JOIN shared_workspaces w ON w.install_id=i.id WHERE i.slug=? AND topology='shared'",
      )
      .bind(slug)
      .first();
    assert(row && !row.sealed.includes("@example.test"));
    assert.equal(workspace.id, row.id);
    assert.equal(workspace.host, `${slug}.${domain}`);
    assert.equal(workspace.host, row.app_host);
    const hosts = await mf.getKVNamespace("HOSTS", "dispatch");
    assert.equal(await hosts.get(row.app_host), "shared:" + row.id);
    console.log(
      "Local R4",
      slug === "second-team" ? "self-serve" : "admin",
      "to ready",
      elapsed,
      "ms, including dashboard HTML and first health check",
      firstPage,
      "ms",
    );
    return workspace;
  };
  const shell = async ({ host }, status = 200) => {
    const r = await mf.dispatchFetch("https://" + host + "/");
    assert.equal(r.status, status);
    if (status === 200) {
      const html = await r.text();
      // The public server adds the workspace metadata to its SPA response.
      assert(html.includes('name="oa-instance"'));
      assert(html.includes('src="' + entry + '"'));
      assert(html.includes('id="root"'));
    } else await r.body?.cancel();
  };
  const health = async ({ host, id }, status = 200) => {
    const r = await mf.dispatchFetch("https://" + host + "/healthz");
    assert.equal(r.status, status);
    if (status === 200) {
      const body = await r.json();
      assert.equal(body.installId, id);
      assert.equal(body.version, release);
      assert.equal(body.ok, true);
    } else await r.body?.cancel();
  };
  assert.equal(await run("version"), "0.910.0");
  const a = await tenant("first-team");
  const b = await tenant("second-team");
  for (const t of [a, b]) {
    await (await mf.getR2Bucket("FILES", "app")).put(t.id + "/object", t.id);
  }
  await run("refresh", a.id);
  await health(a);
  await run("pause", a.id);
  await health(a, 503);
  await health(b);
  // Even an eventually consistent serving record must not reopen dispatch.
  const hosts = await mf.getKVNamespace("HOSTS", "dispatch");
  await hosts.put(a.host, "shared:" + a.id);
  await health(a, 503);
  await shell(a, 503);
  await run("resume", a.id);
  await health(a);
  const started = performance.now();
  release = "0.910.1";
  await mf.setOptions(await configFor(release));
  assert.equal(await run("version"), release);
  await Promise.all([health(a), health(b)]);
  console.log(
    "Local release swap and two health checks",
    Math.round(performance.now() - started),
    "ms",
  );
  const after = await mf.getD1Database("PLATFORM_DB", "provisioner");
  const tick = Date.now();
  await (await mf.getWorker("scheduler")).scheduled({
    cron: "*/2 * * * *",
    scheduledTime: tick,
  });
  for (const t of [a, b]) {
    const row = await after
      .prepare(
        "SELECT version,daily_at,health FROM installs i JOIN shared_workspaces w ON w.install_id=i.id JOIN install_lifecycle l ON l.install_id=i.id WHERE i.id=?",
      )
      .bind(t.id)
      .first();
    assert.equal(row.version, release);
    assert.equal(row.daily_at, tick);
    assert.equal(row.health, "ok");
  }
  await run("pause", a.id);
  await run("resume", a.id);
  await health(a);
  // Simulate a pre-fix job that left public vars ahead of sealed settings.
  // Dispatch must fail closed, while internal wakes still finish teardown.
  await after
    .prepare("UPDATE installs SET vars='{}' WHERE id=?")
    .bind(a.id)
    .run();
  await health(a, 503);
  await after
    .prepare(
      "UPDATE install_lifecycle SET deleted_at=1,purge_at=2,serving_mode='closed' WHERE install_id=?",
    )
    .bind(a.id)
    .run();
  await run("purge", a.id);
  const files = await mf.getR2Bucket("FILES", "app");
  assert.equal(await files.get(a.id + "/object"), null);
  assert.equal(await (await files.get(b.id + "/object")).text(), b.id);
  assert.equal(
    await after
      .prepare("SELECT 1 FROM shared_workspaces WHERE install_id=?")
      .bind(a.id)
      .first(),
    null,
  );
  await health(b);
  await shell(b);
  const moved = (await run("signup", null, "migration-team")).install;
  const tenantDb = await mf.getD1Database("DB", "control");
  await tenantDb
    .prepare(
      "CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    )
    .run();
  const schema = JSON.parse(
    readFileSync("apps/server/src/multitenant/migrations.gen.json", "utf8"),
  );
  for (const migration of schema) {
    await tenantDb.batch([
      ...split(migration.sql).map((sql) => tenantDb.prepare(sql)),
      tenantDb
        .prepare("INSERT INTO d1_migrations(name) VALUES(?)")
        .bind(migration.name),
    ]);
  }
  const pat = "oa_pat_" + "a".repeat(32);
  const machine = "oa_machine_" + "b".repeat(32);
  const digest = (key) => createHash("sha256").update(key).digest("hex");
  const checkAgents = async () => {
    for (const credential of [pat, machine]) {
      const r = await mf.dispatchFetch("https://" + moved.appHost + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + credential,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "proof", version: "1" },
          },
        }),
      });
      const response = await r.text();
      assert.equal(r.status, 200, response);
      assert.match(response, /serverInfo/);
    }
  };
  await tenantDb.batch(
    [
      "INSERT INTO users(id,email,name,role,created_at) VALUES('u','u@example.test','Owner','owner',1)",
      "INSERT INTO artifacts(id,owner_id,title,format,created_at,updated_at) VALUES('a','u','migration proof','markdown',1,1)",
      "UPDATE artifacts SET doc=1 WHERE id='a'",
      `INSERT INTO tokens(id,user_id,label,token_hash,created_at) VALUES('pat','u','proof','${digest(pat)}',1)`,
      `INSERT INTO bus_machines(id,user_id,label,token_hash,created_at) VALUES('machine','u','proof','${digest(machine)}',1)`,
      "INSERT INTO oauth_kv(key,value) VALUES('grant','oauth-proof')",
      "INSERT INTO settings(rowid,key,value) VALUES(9223372036854775806,'migration-blob',X'00FF10')",
    ].map((sql) => tenantDb.prepare(sql)),
  );
  const mine = await mf.getR2Bucket("DEDICATED_FILES", "control");
  await mine.put("a/index.html", "<h1>proof</h1>", {
    httpMetadata: { contentType: "text/html" },
    customMetadata: { owner: "u" },
  });
  await (await mf.getKVNamespace("LOCAL_CONFIG", "control")).put(
    "id",
    moved.id,
  );
  const hostsAfter = await mf.getKVNamespace("HOSTS", "dispatch");
  const forward = await run("shared", moved.id);
  assert.equal(forward.doCopied, 3);
  assert.equal(forward.before, forward.sha256);
  assert.equal(forward.after, forward.sha256);
  const remote = await files.get(moved.id + "/a/index.html");
  assert.equal(remote.customMetadata.owner, "u");
  assert.equal(remote.httpMetadata.contentType, "text/html");
  await health({ id: moved.id, host: moved.appHost });
  await checkAgents();
  await hostsAfter.put(moved.appHost, moved.id);
  await health({ id: moved.id, host: moved.appHost }, 503);
  await hostsAfter.put(moved.appHost, "shared:" + moved.id);
  await files.put(moved.id + "/new", "during shared");
  const back = await run("dedicated", moved.id);
  assert.equal(back.doCopied, 3);
  assert.equal(back.sha256, back.after);
  assert.equal(await (await mine.get("new")).text(), "during shared");
  await health({ id: moved.id, host: moved.appHost });
  await checkAgents();
  for (const table of ["artifacts", "tokens", "bus_machines", "oauth_kv"])
    assert.equal(
      await tenantDb.prepare("select count(*) as n from " + table).first("n"),
      1,
    );
  // A stale bare HOSTS entry must be fenced on a closed dedicated install.
  await after
    .prepare(
      "UPDATE install_lifecycle SET serving_mode='closed' WHERE install_id=?",
    )
    .bind(moved.id)
    .run();
  await health({ id: moved.id, host: moved.appHost }, 503);
  const observed = await mf.getKVNamespace("OBSERVE", "app");
  const priorDb = await observed.get("database");
  await run("purgeRetained", moved.id);
  for (const kind of ["artifact_runtime", "bus_hub", "doc_room"])
    assert.ok(await observed.get(kind), kind);
  assert.notEqual(await observed.get("database"), priorDb);
  assert.equal(
    (await files.list({ prefix: moved.id + "/" })).objects.length,
    0,
  );
  assert.equal(
    await after
      .prepare("SELECT sealed FROM shared_workspaces WHERE install_id=?")
      .bind(moved.id)
      .first(),
    null,
  );
  console.log(
    "Dedicated to shared to dedicated, verified snapshots, R2, identities and routed health passed",
    forward.sha256,
    back.sha256,
  );
  // No App requests or scheduled work have initialized this workspace's DB.
  const cold = await run("signup", null, "cold-first");
  assert.equal(cold.job.status, "done");
  await run("cutSessions", cold.install.id);
  await health({ id: cold.install.id, host: cold.install.appHost });
  console.log(
    "Signup, dispatch, settings refresh, pause/resume, release swap, maintenance, health, scoped purge and cold session cut passed.",
  );
} finally {
  await mf.dispose();
}
