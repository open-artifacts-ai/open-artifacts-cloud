import {
  customDomainVerifyName,
  customDomainVerifyValue,
  formatHostsRedirect,
  formatHostsValue,
  hostsValue,
  parseHostsValue,
  registryKey,
} from "@oa/provision";
import { deriveMemberHashKey } from "@oa/provision/member-hash";
import {
  BACKFILL_BYOK_KEY_ACTION,
  CUSTOM_DOMAIN_ACTION,
  HOSTED_BACKFILL_ACTOR_KEY,
  WORKSPACE_MODE_HEADER,
} from "@oa/provision/shared";
import { describe, expect, it, vi } from "vitest";
import { nodeD1 } from "../../../../packages/provision/test/d1-node.js";
import {
  parseCliArgs,
  runCustomDomain,
} from "../../../../scripts/ops/custom-domain.js";
import {
  DISPOSABLE_GRACE_MS,
  FIXTURE_OWNER,
  LEGACY_MS,
  REDLINE_ACTOR,
  REDLINE_OWNER,
  RUN_MS,
} from "../../../scheduler/src/provapi/fixture-expiry.js";
import type { ConsumerEnv } from "../../src/consumer.js";
import { runManage } from "../../src/manage.js";
import {
  backfillSharedByokKey,
  commitCustomDomainAttach,
  commitCustomDomainDb,
  createCustomDomainAttach,
  purgeShared,
  refreshShared,
  reserveCustomDomainAttach,
  setSharedCustomDomain,
  setupCustomDomainProvider,
} from "../../src/shared.js";
import {
  TenantConfigService,
  WorkspaceWakeConfig,
  workspace,
} from "../../src/tenant-config.js";
import {
  ensureTurnstileDomain,
  PlatformLockLostError,
} from "../../src/turnstile.js";
import { runCreate, startShared } from "../../src/workflow.js";
import { policy } from "./expiry.js";
import {
  type CreateSeed,
  EMAIL,
  event,
  seedCreate,
  seedJob,
  seedToken,
  stepRunner,
  world,
} from "./world.js";

async function setup() {
  const w = await world({ releases: [] });
  const kv = (id: string) => {
    const map = w.fake.kvValues(id);
    return {
      get: async (key: string) => map.get(key) ?? null,
      put: async (key: string, value: string) => {
        map.set(key, value);
      },
      delete: async (key: string) => {
        map.delete(key);
      },
    } as unknown as KVNamespace;
  };
  const control = {
    version: vi.fn(async () => "0.504.0"),
    run: vi.fn(async () => {}),
    purge: vi.fn(async () => true),
    cutSessions: vi.fn(async () => {}),
    hasActiveByokCredentials: vi.fn(async () => false),
  };
  const soloStart = vi.fn(
    async () =>
      ({
        ok: true,
        tier: "solo",
        status: "active",
        trialEndsAt: null,
        graceUntil: null,
        soloTrialEndsAt: 1,
        version: 1,
      }) as const,
  );
  const env = Object.assign(w.ctx.env, {
    HOSTS: kv(w.hostsId),
    BROKER_REGISTRY: kv(w.regId),
    DIRECTORY_REGISTRY: kv(w.dirId),
    SHARED_CONTROL: control,
    OPTOUT_ROOT_KEY: "r".repeat(48),
    OPTOUT_LIST: "1",
    MEMBER_INDEX: "1",
    SIGNUPS_ENABLED: "true",
    SIGNUP_DAILY_CAP: "1",
    PROVISION_INSTALL: {} as ConsumerEnv["PROVISION_INSTALL"],
    BILLING: { soloStart },
  });
  const seed = (o: CreateSeed) => {
    const s = seedCreate(w, o);
    w.db
      .prepare("UPDATE signups SET topology='shared' WHERE signup_id=?")
      .run(s.signupId);
    if (o.source === "self-serve")
      w.db
        .prepare(
          "UPDATE signups SET status='pending',admitted_at=NULL WHERE signup_id=?",
        )
        .run(s.signupId);
    return s;
  };
  const fast = async (jobId: string) => {
    const bg: Promise<unknown>[] = [];
    await startShared({ env, io: w.ctx.io }, jobId, (p) => bg.push(p));
    await Promise.all(bg);
  };
  const active = async (slug: string, o: Partial<CreateSeed> = {}) => {
    const s = seed({ slug, ...o });
    await fast(s.jobId);
    expect(w.job(s.jobId)?.status).toBe("done");
    expect(w.status(s.installId)).toMatchObject({
      state: "active",
      serving_mode: "serving",
      signup_status: "ready",
    });
    return s.installId;
  };
  const manage = async (
    installId: string,
    kind: string,
    args: Record<string, unknown> = {},
    actor: "system" | "admin" | "token" = "admin",
  ) => {
    const id = seedJob(w, {
      kind,
      installId,
      args,
      actor,
      ...(actor === "token"
        ? { tokenId: seedToken(w, { kind: "oauth" }) }
        : {}),
    });
    await runManage(w.ctx, event(id), stepRunner(w.clock).step);
    expect(w.job(id)?.status).toBe("done");
    return id;
  };
  const stageLogin = (installId: string, domains: string, join = "invite") => {
    const jobId = seedJob(w, {
      kind: "update",
      installId,
      args: { login: true },
      actor: "system",
    });
    w.db
      .prepare("UPDATE shared_workspaces SET login_change=? WHERE install_id=?")
      .run(JSON.stringify({ jobId, domains, join }), installId);
    return jobId;
  };
  const config = async (id: string) =>
    (await workspace(env, id, "serve")).data.tenant.vars;
  const edge = new TenantConfigService({} as ExecutionContext, env);
  const wake = new WorkspaceWakeConfig({} as ExecutionContext, env);
  const request = (id: string) =>
    new Request("https://config.internal/workspaces/" + id);
  return {
    w,
    env,
    fast,
    active,
    seed,
    manage,
    stageLogin,
    config,
    edge,
    wake,
    request,
    soloStart,
    control,
  };
}

describe("shared installs", () => {
  it("renews wake leases only for serving installs and versions every settings edit", async () => {
    const { w, active, config, edge, wake, request, manage, control } =
      await setup();
    const id = await active("shared-lease");
    const read = async (serving: boolean) => {
      const r = await wake.fetch(request(id));
      expect(r.status).toBe(200);
      const body = await r.json<{
        installId: string;
        serving: boolean;
        configVersion: string;
        vars: Record<string, string>;
      }>();
      expect(body).toMatchObject({
        installId: id,
        serving,
        configVersion: expect.any(String),
      });
      expect((await edge.fetch(request(id))).status).toBe(serving ? 200 : 404);
      return body;
    };
    const initial = await read(true);
    expect(initial.vars).toEqual(await config(id));
    expect(await read(true)).toEqual(initial);
    const settings = JSON.parse(w.install(id)?.vars as string);
    await refreshShared(w.ctx, id, { ...settings, AUTH_DOMAINS: "other.test" });
    const edited = await read(true);
    expect(edited.vars.AUTH_DOMAINS).toBe("other.test");
    expect(edited.configVersion).not.toBe(initial.configVersion);
    await refreshShared(w.ctx, id, settings);
    const restored = await read(true);
    expect(restored.configVersion).not.toBe(initial.configVersion);
    await manage(id, "suspend", { reason: "test" });
    const paused = await read(false);
    expect(paused.configVersion).not.toBe(restored.configVersion);
    expect(control.run).toHaveBeenCalledWith(
      expect.objectContaining({ installId: id }),
      "oa:close-sockets",
      expect.any(Number),
    );
    await manage(id, "resume");
    const resumed = await read(true);
    expect(resumed.configVersion).not.toBe(paused.configVersion);
    expect(resumed.configVersion).not.toBe(restored.configVersion);
    control.run.mockClear();
    await manage(id, "delete");
    const closed = await read(false);
    expect(closed.configVersion).not.toBe(resumed.configVersion);
    expect(control.run).toHaveBeenCalledWith(
      expect.objectContaining({ installId: id }),
      "oa:close-sockets",
      expect.any(Number),
    );
    await manage(id, "restore");
    expect((await read(true)).configVersion).not.toBe(closed.configVersion);
  });

  it.each([
    "UPDATE installs SET state='upgrading' WHERE id=?",
    "UPDATE installs SET vars='{}' WHERE id=?",
    "UPDATE install_lifecycle SET serving_mode='paused' WHERE install_id=?",
    "UPDATE install_lifecycle SET suspended_at=1 WHERE install_id=?",
    "UPDATE install_lifecycle SET deleted_at=1, purge_at=2 WHERE install_id=?",
  ])("denies a warm lease independently for %s", async (sql) => {
    const { w, active, wake, request } = await setup();
    const id = await active("shared-fence");
    expect(await (await wake.fetch(request(id))).json()).toMatchObject({
      serving: true,
    });
    w.db.prepare(sql).run(id);
    expect(await (await wake.fetch(request(id))).json()).toMatchObject({
      serving: false,
    });
  });

  it("staging fixture expiry drains only the proven workspace and resumes a partial erasure", async () => {
    const { w, active, control, config } = await setup();
    const id = await active("mt-test-drop", {
      actorKey: "admin:tests@example.com",
      email: FIXTURE_OWNER,
    });
    const neighbor = await active("mt-test-neighbor", {
      actorKey: "admin:tests@example.com",
    });
    const before = await config(neighbor);
    const hosts = w.hosts("mt-test-neighbor");
    const p = policy(w);
    const calls = w.fake.writes().length;
    await p.tick();
    expect(p.lookup(neighbor)).toBeFalsy();
    await p.execute(await p.phase(LEGACY_MS, id, "delete"));
    expect(control.cutSessions).toHaveBeenCalledWith(id, true);
    expect(w.status(id)).toMatchObject({
      serving_mode: "closed",
      state: "deleting",
    });
    control.purge.mockResolvedValueOnce(false);
    await p.execute(await p.phase(DISPOSABLE_GRACE_MS, id, "purge"));
    p.deleted(id);
    expect(control.purge.mock.calls).toEqual([[id], [id]]);
    expect(
      w.get("SELECT 1 FROM shared_workspaces WHERE install_id=?", id),
    ).toBeFalsy();
    expect(w.hosts("mt-test-drop")).toEqual([undefined, undefined]);
    expect(w.get("SELECT slug FROM installs WHERE id=?", id)).toMatchObject({
      slug: "mt-test-drop",
    });
    expect(w.hosts("mt-test-neighbor")).toEqual(hosts);
    expect(await config(neighbor)).toEqual(before);
    expect(w.fake.writes().length).toBe(calls);
  });
  it.each(["prod", "staging"])(
    "separates %s ciphertext even with the same root and a warm cache",
    async (target) => {
      const { w, env, active, config } = await setup();
      env.OA_ENV = target;
      env.QUONFIG_SDK_KEY = "fixture";
      env.STAGING_BUS_ALL = "1";
      const id = await active("shared-canary");
      const v = await config(id);
      if (target === "prod") {
        expect(v).toMatchObject({
          APP_HOST: "shared-canary.open-artifacts.app",
          CONTENT_HOST: "shared-canary.open-artifacts.page",
          AUTH_BROKER_URL: "https://auth.open-artifacts.app",
          QUONFIG_ENV: "production",
        });
        expect(v.FEATURES?.split(",")).not.toContain("page_chat");
        expect(v.FEATURES?.split(",")).not.toContain("bus");
        await expect(
          refreshShared(w.ctx, id, {
            DOCS_PREVIEW: "1",
            TIER: "solo",
            OAUTH_STORE: "d1",
          }),
        ).rejects.toThrow();
      }
      env.OA_ENV = target === "prod" ? "staging" : "prod";
      await expect(config(id)).rejects.toThrow();
      env.OA_ENV = "invalid";
      await expect(config(id)).rejects.toThrow("Workspace unavailable");
    },
  );

  it("wires BROKER_AUTH_PROVIDERS and pinned client IDs fail-closed per provider on shared tenants (open-artifacts#3087)", async () => {
    const { env, active, config } = await setup();
    // Default (BROKER_AUTH_PROVIDERS unset): fail closed — no link-only providers or client IDs.
    const defaultId = await active("broker-signin-default");
    const defaultVars = await config(defaultId);
    expect(defaultVars.AUTH_PROVIDERS).toBe("google");
    expect(defaultVars.MICROSOFT_CLIENT_ID).toBeUndefined();
    expect(defaultVars.GITHUB_CLIENT_ID).toBeUndefined();
    expect(defaultVars.APPLE_CLIENT_ID).toBeUndefined();

    // Enable microsoft + github + apple on staging: microsoft gets its pinned
    // staging GUID, while github and apple BOTH fail closed while their pinned
    // client IDs are null so tenant sign-in never advertises unconfigured apps.
    env.OA_ENV = "staging";
    env.BROKER_AUTH_PROVIDERS = "microsoft,github,apple";
    const stagingId = await active("broker-signin-staging");
    const stagingVars = await config(stagingId);
    expect(stagingVars.AUTH_PROVIDERS).toBe("google,microsoft");
    expect(stagingVars.MICROSOFT_CLIENT_ID).toBe(
      "78b66828-72ef-4d3d-ba00-49a7c33f1bac",
    );
    expect(stagingVars.GITHUB_CLIENT_ID).toBeUndefined();
    expect(stagingVars.APPLE_CLIENT_ID).toBeUndefined();

    // Prod uses prod's pinned Microsoft Entra ID application GUID.
    env.OA_ENV = "prod";
    env.BROKER_AUTH_PROVIDERS = "microsoft";
    const prodId = await active("broker-signin-prod");
    const prodVars = await config(prodId);
    expect(prodVars.AUTH_PROVIDERS).toBe("google,microsoft");
    expect(prodVars.MICROSOFT_CLIENT_ID).toBe(
      "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
    );
  });

  it("refuses a queued dedicated signup without allocating resources when dispatch is disabled", async () => {
    const { w, env } = await setup();
    delete env.DISPATCHER;
    const token = vi.spyOn(env.PROVISION_TOKEN, "get");
    const { jobId, installId } = seedCreate(w, { slug: "disabled-dedicated" });
    await expect(
      runCreate(w.ctx, event(jobId), stepRunner(w.clock).step),
    ).rejects.toThrow(/invalid_state/);
    expect(w.job(jobId)?.error_code).toBe("invalid_state");
    expect(w.install(installId)).toBeFalsy();
    expect(token).not.toHaveBeenCalled();
    expect(w.fake.writes()).toHaveLength(0);
  });

  it("refuses ManageInstall dedicated ops and migrate_to_dedicated cleanly when DISPATCHER is undefined while keeping topology schema intact", async () => {
    const { w, env, active } = await setup();
    const sharedId = await active("shared-keep");
    const dedId = "idedicated01";
    w.db
      .prepare(
        `INSERT INTO installs
         (id, slug, app_host, content_host, owner_email, version, rl_ns,
          inputs_hash, state, created_at, updated_at, topology, vars)
         VALUES (?, 'ded-keep', 'ded-keep.open-artifacts-staging.app',
                 'ded-keep.open-artifacts-staging.page', ?, '0.504.0', 8,
                 'h', 'active', 1000, 1000, 'dedicated', '{"OAUTH_STORE":"d1","TIER":"team"}')`,
      )
      .run(dedId, EMAIL);
    w.db
      .prepare(
        `INSERT INTO install_lifecycle (install_id, source, serving_mode, created_at, updated_at)
         VALUES (?, 'admin', 'serving', 1000, 1000)`,
      )
      .run(dedId);

    env.DISPATCHER = undefined;
    const token = vi.spyOn(env.PROVISION_TOKEN, "get");
    const writesBefore = w.fake.writes().length;

    for (const kind of ["upgrade", "suspend", "purge"] as const) {
      const jobId = seedJob(w, {
        kind,
        installId: dedId,
        args:
          kind === "upgrade"
            ? { version: "0.505.0" }
            : kind === "suspend"
              ? { reason: "test" }
              : {},
      });
      await expect(
        runManage(w.ctx, event(jobId), stepRunner(w.clock).step),
      ).rejects.toThrow(/invalid_state/);
      expect(w.job(jobId)?.error_code).toBe("invalid_state");
    }

    const migrateJob = seedJob(w, {
      kind: "update",
      installId: sharedId,
      args: {
        action: "migrate_to_dedicated",
        reason: "regression check",
        allowDirectoryReset: false,
      },
    });
    await expect(
      runManage(w.ctx, event(migrateJob), stepRunner(w.clock).step),
    ).rejects.toThrow(/invalid_state/);
    expect(w.job(migrateJob)?.error_code).toBe("invalid_state");
    expect(w.install(sharedId)?.topology).toBe("shared");
    expect(w.install(dedId)?.topology).toBe("dedicated");
    expect(w.status(sharedId)?.serving_mode).toBe("serving");
    expect(token).not.toHaveBeenCalled();
    expect(w.fake.writes()).toHaveLength(writesBefore);
  });

  it("serves immediately with no release, CF REST, WfP, PAT, D1 or bucket provisioning", async () => {
    const { w, env, fast, seed, config } = await setup();
    const token = vi.spyOn(env.PROVISION_TOKEN, "get");
    const io = vi.spyOn(w.ctx.io, "fetch");
    delete env.DISPATCHER;
    const { jobId, installId: id } = seed({ slug: "shared-fast" });
    await fast(jobId);
    const v = await config(id);
    await fast(jobId);
    expect((await config(id)).SESSION_SECRET).toBe(v.SESSION_SECRET);
    expect(w.hosts("shared-fast")).toEqual([`shared:${id}`, `shared:${id}`]);
    expect(w.install(id)).toMatchObject({
      topology: "shared",
      state: "active",
      d1_id: null,
      kv_id: null,
      version: "0.504.0",
    });
    expect(w.status(id)).toMatchObject({
      signup_status: "ready",
      active_job_id: null,
    });
    expect(w.signin(id)).toMatchObject({
      installId: id,
      domains: ["finqore.test"],
      origin: "https://shared-fast.open-artifacts-staging.app",
    });
    expect(
      new Set([
        v.SESSION_SECRET,
        v.CONTENT_SIGNING_KEY,
        v.INSTALL_OPTOUT_KEY,
        v.DIRECTORY_TOKEN_KEY,
        v.BYOK_ENCRYPTION_KEY,
      ]).size,
    ).toBe(5);
    expect(v).toMatchObject({
      TIER: "business",
      DIRECTORY_TOKEN_KEY: expect.stringMatching(/^[A-Za-z0-9_-]{64}$/),
      BYOK_ENCRYPTION_KEY: expect.stringMatching(/^[A-Za-z0-9_-]{64}$/),
      DIRECTORY_BROKER_URL: "https://directory.open-artifacts-staging.app",
      OPTOUT_PLATFORM: "on",
      OPTOUT_UNSUBSCRIBE_URL:
        "https://signup.open-artifacts-staging.app/unsubscribe",
    });
    expect(v.OWNER_EMAIL).toBe(EMAIL);
    expect(v.MEMBER_HASH_KEY).toBeTruthy();
    expect(v.OPTOUT_HASH_KEY).toBeTruthy();
    expect(w.all("SELECT * FROM signup_secret")).toEqual([]);
    const atRest = JSON.stringify([
      w.all("SELECT * FROM shared_workspaces"),
      w.install(id)?.vars,
      w.job(jobId),
      w.all("SELECT * FROM hosted_audit"),
    ]);
    for (const secret of [
      EMAIL,
      v.SESSION_SECRET,
      v.CONTENT_SIGNING_KEY,
      v.INSTALL_OPTOUT_KEY,
      v.BROKER_SIGNING_KEY,
      v.DIRECTORY_TOKEN_KEY,
      v.BYOK_ENCRYPTION_KEY,
    ])
      expect(atRest).not.toContain(secret);
    expect(token).not.toHaveBeenCalled();
    expect(io).not.toHaveBeenCalled();
    expect(w.fake.writes()).toHaveLength(0);
  });

  it("keeps daily admission, billing and welcome on the self-serve path", async () => {
    const { w, active, seed, fast, soloStart } = await setup();
    const vars = {
      AUTH_PROVIDERS: "google,email",
      AUTH_DOMAINS: "finqore.test",
      TIER: "trial",
    };
    const id = await active("shared-solo", {
      source: "self-serve",
      vars,
      sendWelcome: true,
    });
    const second = seed({ slug: "shared-next", source: "self-serve", vars });
    await fast(second.jobId);
    expect(w.signup(second.signupId)?.status).toBe("waiting_cap");
    expect(w.install(second.installId)).toBeUndefined();
    expect(soloStart).toHaveBeenCalledExactlyOnceWith(id, {
      installId: id,
      origin: "https://shared-solo.open-artifacts-staging.app",
      email: EMAIL,
    });
    expect(w.mail).toHaveLength(1);
    expect(w.fake.writes()).toHaveLength(0);
  });

  it("rejects swapped ciphertext, stale settings, missing config, forged IDs and non-private URLs after a cache hit", async () => {
    const { w, active, edge, wake, request, config } = await setup();
    const id = await active("shared-alpha");
    const other = await active("shared-bravo");
    expect((await config(id)).SESSION_SECRET).not.toBe(
      (await config(other)).SESSION_SECRET,
    );
    expect((await edge.fetch(request(id))).status).toBe(200);
    for (const req of [
      request(id + "/more"),
      request(id + "?x=1"),
      request("i000000admin"),
      new Request(request(id), { method: "POST" }),
      new Request("https://public.test/workspaces/" + id),
    ])
      expect((await edge.fetch(req)).status).toBe(404);
    w.db
      .prepare(
        "UPDATE shared_workspaces SET sealed=(SELECT sealed FROM shared_workspaces WHERE install_id=?) WHERE install_id=?",
      )
      .run(other, id);
    expect((await edge.fetch(request(id))).status).toBe(404);
    expect((await wake.fetch(request(id))).status).toBe(404);
    w.db.prepare("UPDATE installs SET vars='{}' WHERE id=?").run(other);
    expect((await edge.fetch(request(other))).status).toBe(404);
    expect((await wake.fetch(request(other))).status).toBe(200);
    w.db.prepare("DELETE FROM shared_workspaces WHERE install_id=?").run(id);
    expect((await edge.fetch(request(id))).status).toBe(404);
  });

  it("runs the prod shared lifecycle and login changes through ManageInstall", async () => {
    const { w, env, active, manage, config, stageLogin, control } =
      await setup();
    env.OA_ENV = "prod";
    env.OPTOUT_LIST = "0";
    env.MEMBER_INDEX = "0";
    delete env.DISPATCHER;
    const id = await active("shared-prod");
    const host = "shared-prod.open-artifacts.app";
    expect((await config(id)).APP_HOST).toBe(host);

    await manage(id, "suspend", { reason: "test" });
    expect(await env.HOSTS.get(host)).toBe(`paused:shared:${id}`);
    await expect(config(id)).rejects.toThrow("Workspace unavailable");
    await manage(id, "resume");
    expect(await env.HOSTS.get(host)).toBe(`shared:${id}`);

    const update = stageLogin(id, "acme.test");
    await runManage(w.ctx, event(update), stepRunner(w.clock).step);
    expect(w.job(update)?.status).toBe("done");
    expect((await config(id)).AUTH_DOMAINS).toBe("acme.test");

    await manage(id, "delete");
    expect(await env.HOSTS.get(host)).toBe(`closed:shared:${id}`);
    await manage(id, "restore");
    expect((await config(id)).APP_HOST).toBe(host);
    await manage(id, "delete");
    await manage(id, "purge");
    expect(control.purge).toHaveBeenCalledExactlyOnceWith(id);
    expect(await env.HOSTS.get(host)).toBeNull();
    expect(w.install(id)?.state).toBe("deleted");
    expect(w.fake.writes()).toHaveLength(0);
  });

  it("overlays MEMBER_HASH_KEY on unseal when MEMBER_INDEX is enabled and strips it when disabled", async () => {
    const { env, active, edge, wake, request } = await setup();
    const expectedKey = await deriveMemberHashKey(env.OPTOUT_ROOT_KEY);

    // 1. Legacy shared workspace sealed while MEMBER_INDEX="0" (no MEMBER_HASH_KEY in sealed blob).
    env.MEMBER_INDEX = "0";
    const legacyId = await active("shared-legacy-mi");
    const offServe = await workspace(env, legacyId, "serve");
    expect(offServe.serving).toBe(true);
    expect(offServe.data.tenant.vars.MEMBER_HASH_KEY).toBeUndefined();

    // Flipping MEMBER_INDEX="1" on the same env immediately equips the legacy workspace
    // without re-sealing and keeps row.vars === data.settings intact.
    env.MEMBER_INDEX = "1";
    const onEdge = await edge.fetch(request(legacyId));
    expect(onEdge.status).toBe(200);
    const onEdgeTenant = (await onEdge.json()) as {
      vars: Record<string, string>;
    };
    expect(onEdgeTenant.vars.MEMBER_HASH_KEY).toBe(expectedKey);

    const onWake = await wake.fetch(request(legacyId));
    expect(onWake.status).toBe(200);
    const onWakeTenant = (await onWake.json()) as {
      serving: boolean;
      vars: Record<string, string>;
    };
    expect(onWakeTenant.serving).toBe(true);
    expect(onWakeTenant.vars.MEMBER_HASH_KEY).toBe(expectedKey);

    const onServe = await workspace(env, legacyId, "serve");
    expect(onServe.serving).toBe(true);
    expect(onServe.data.tenant.vars.MEMBER_HASH_KEY).toBe(expectedKey);

    // 2. Workspace sealed while MEMBER_INDEX="1" (sealed blob contains MEMBER_HASH_KEY)
    // strips MEMBER_HASH_KEY when MEMBER_INDEX is "0" or unset, even after a cached "1" hit.
    const stampedId = await active("shared-stamped-mi");
    const warm = await edge.fetch(request(stampedId));
    expect(warm.status).toBe(200);
    expect(
      ((await warm.json()) as { vars: Record<string, string> }).vars
        .MEMBER_HASH_KEY,
    ).toBe(expectedKey);

    for (const disabled of ["0", undefined] as const) {
      if (disabled === undefined) {
        delete (env as { MEMBER_INDEX?: string }).MEMBER_INDEX;
      } else {
        env.MEMBER_INDEX = disabled;
      }
      const res = await edge.fetch(request(stampedId));
      expect(res.status).toBe(200);
      expect(
        ((await res.json()) as { vars: Record<string, string> }).vars
          .MEMBER_HASH_KEY,
      ).toBeUndefined();

      const wakeRes = await wake.fetch(request(stampedId));
      expect(wakeRes.status).toBe(200);
      const wakeBody = (await wakeRes.json()) as {
        serving: boolean;
        vars: Record<string, string>;
      };
      expect(wakeBody.serving).toBe(true);
      expect(wakeBody.vars.MEMBER_HASH_KEY).toBeUndefined();

      const ws = await workspace(env, stampedId, "serve");
      expect(ws.serving).toBe(true);
      expect(ws.data.tenant.vars.MEMBER_HASH_KEY).toBeUndefined();
    }

    // Re-enabling MEMBER_INDEX="1" restores the derived key.
    env.MEMBER_INDEX = "1";
    const restored = await edge.fetch(request(stampedId));
    expect(restored.status).toBe(200);
    expect(
      ((await restored.json()) as { vars: Record<string, string> }).vars
        .MEMBER_HASH_KEY,
    ).toBe(expectedKey);
  });

  it("can close and purge a workspace with stale public settings", async () => {
    const { w, active, manage, edge, wake, request, control } = await setup();
    const id = await active("shared-stale");
    w.db.prepare("UPDATE installs SET vars='{}' WHERE id=?").run(id);
    expect((await edge.fetch(request(id))).status).toBe(404);
    await manage(id, "delete");
    expect((await wake.fetch(request(id))).status).toBe(200);
    await manage(id, "purge");
    expect(control.purge).toHaveBeenCalledWith(id);
    expect(w.install(id)?.state).toBe("deleted");
    expect((await wake.fetch(request(id))).status).toBe(404);
  });

  it("recovers a partial signup with its original keys through the queued workflow", async () => {
    const { w, env, seed, fast, config } = await setup();
    const { jobId, installId: id } = seed({ slug: "shared-recovery" });
    vi.spyOn(env.HOSTS, "put").mockRejectedValueOnce(
      new Error("KV unavailable"),
    );
    await expect(fast(jobId)).rejects.toThrow();
    await expect(config(id)).rejects.toThrow();
    const first = (await workspace(env, id, "manage")).data.tenant.vars
      .SESSION_SECRET;
    const runner = stepRunner(w.clock);
    await runCreate(w.ctx, event(jobId), runner.step);
    expect((await config(id)).SESSION_SECRET).toBe(first);
    expect(JSON.stringify(runner.log)).not.toContain(first);
    expect(w.fake.writes()).toHaveLength(0);
  });

  it("gates stale KV immediately, permits internal wakes, preserves siblings and purges only the target", async () => {
    const { w, active, manage, config, edge, wake, request, control } =
      await setup();
    const id = await active("shared-life");
    const other = await active("shared-stays");
    const v = await config(id);
    await manage(id, "suspend", { reason: "test" });
    expect(w.hosts("shared-life")).toEqual(
      Array(2).fill("paused:shared:" + id),
    );
    expect(w.signin(id)?.disabled).toBe(true);
    expect((await edge.fetch(request(id))).status).toBe(404);
    expect((await wake.fetch(request(id))).status).toBe(200);
    await manage(id, "resume");
    expect((await config(id)).SESSION_SECRET).toBe(v.SESSION_SECRET);
    expect(w.hosts("shared-life")).toEqual(Array(2).fill("shared:" + id));
    await manage(id, "delete");
    expect(w.hosts("shared-life")).toEqual(
      Array(2).fill("closed:shared:" + id),
    );
    await expect(config(id)).rejects.toThrow();
    await manage(id, "restore");
    expect((await config(id)).APP_HOST).toBe(v.APP_HOST);
    await manage(id, "delete");
    control.purge.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    const beforePurge = w.clock.t;
    await manage(id, "purge");
    expect(w.install(id)).toMatchObject({ state: "deleted", owner_email: "" });
    expect(w.hosts("shared-life")).toEqual([undefined, undefined]);
    expect((await wake.fetch(request(id))).status).toBe(404);
    expect(control.purge.mock.calls).toEqual([[id], [id], [id]]);
    // Bounded exponential spacing between resumable purge passes (2s + 4s).
    expect(w.clock.t - beforePurge).toBeGreaterThanOrEqual(6_000);
    expect(
      control.run.mock.calls.filter(
        (args: unknown[]) => args[1] === "oa:directory-disconnect",
      ),
    ).toHaveLength(1);
    expect((await config(other)).APP_HOST).toBe(
      "shared-stays.open-artifacts-staging.app",
    );
    expect(w.fake.writes()).toHaveLength(0);
  });

  it("rejects unowned domains before publishing or changing an active configuration", async () => {
    const { w, active, config } = await setup();
    const a = await active("shared-owned");
    const b = await active("shared-sibling");
    const prior = await config(a);
    await expect(
      refreshShared(w.ctx, a, {
        ...JSON.parse(w.install(a)?.vars as string),
        SITE_HOSTS: (await config(b)).APP_HOST as string,
      }),
    ).rejects.toThrow("unavailable");
    expect(await config(a)).toEqual(prior);
    expect(w.hosts("shared-sibling")).toEqual(Array(2).fill("shared:" + b));
  });

  it("refuses invalid hosted vars and unproven auto-join before publication", async () => {
    const { w, active, config } = await setup();
    const id = await active("shared-check");
    const prior = await config(id);
    const settings = JSON.parse(w.install(id)?.vars as string);
    for (const changes of [
      { UNKNOWN_VAR: "bad" },
      { EMAIL_DAILY_CAP: "0" },
      { AUTH_DOMAIN_JOIN: "auto" },
      { AUTH_DOMAIN_JOIN: "member" },
      {
        AUTH_DOMAIN_JOIN: "member",
        AUTH_DOMAIN_JOIN_SOURCE: "owner",
        AUTH_PROVIDERS: "email",
      },
      { AUTH_DOMAIN_JOIN: "invite", AUTH_DOMAIN_JOIN_SOURCE: "owner" },
      {
        AUTH_DOMAINS: "one.test,two.test",
        AUTH_DOMAIN_JOIN: "member",
        AUTH_DOMAIN_JOIN_SOURCE: "owner",
      },
    ]) {
      await expect(
        refreshShared(w.ctx, id, { ...settings, ...changes }),
      ).rejects.toThrow("unavailable");
    }
    expect(await config(id)).toEqual(prior);
    expect(w.signin(id).domains).toEqual(["finqore.test"]);
  });

  it("cannot apply a superseded shared login job", async () => {
    const { w, active, stageLogin, config } = await setup();
    const id = await active("shared-stale-job");
    const before = await config(id);
    const job = stageLogin(id, "acme.test", "member");
    w.db
      .prepare("UPDATE shared_workspaces SET login_change=? WHERE install_id=?")
      .run(
        JSON.stringify({
          jobId: "another",
          domains: "another.test",
          join: "member",
        }),
        id,
      );
    await expect(
      runManage(w.ctx, event(job), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.job(job)?.status).toBe("failed");
    expect(await config(id)).toEqual(before);
    expect(w.signin(id).domains).toEqual(["finqore.test"]);
  });

  it("keeps serving on a failed seal write, then publishes a matching login change and directory key", async () => {
    const { w, env, active, config, stageLogin, edge, request } = await setup();
    env.OPTOUT_LIST = "0";
    const id = await active("shared-atomic", {
      vars: { TIER: "team", AUTH_PROVIDERS: "google", AUTH_DOMAINS: "" },
    });
    const before = await config(id);
    expect(before.TIER).toBe("team");
    expect(before.DIRECTORY_TOKEN_KEY).toBeUndefined();
    expect(before.OPTOUT_PLATFORM).toBeUndefined();
    expect(before.OPTOUT_UNSUBSCRIBE_URL).toBeUndefined();
    expect(before.OPTOUT_HASH_KEY).toBeUndefined();
    const raw = w.install(id)?.vars;
    const failed = stageLogin(id, "acme.test", "member");
    expect(await config(id)).toEqual(before);
    w.db.exec(
      "CREATE TRIGGER fail_seal BEFORE UPDATE OF sealed ON shared_workspaces BEGIN SELECT RAISE(ABORT,'write failed'); END",
    );
    await expect(
      runManage(w.ctx, event(failed), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.job(failed)?.status).toBe("failed");
    expect(w.install(id)?.vars).toBe(raw);
    expect((await edge.fetch(request(id))).status).toBe(200);
    expect(await config(id)).toEqual(before);
    expect(w.signin(id).domains).toEqual([]);
    w.db.exec("DROP TRIGGER fail_seal");
    const retry = stageLogin(id, "acme.test", "member");
    await runManage(w.ctx, event(retry), stepRunner(w.clock).step);
    expect(w.job(retry)?.status).toBe("done");
    const updated = await config(id);
    expect(updated).toMatchObject({
      AUTH_DOMAINS: "acme.test",
      AUTH_DOMAIN_JOIN: "member",
      AUTH_DOMAIN_JOIN_SOURCE: "owner",
      DIRECTORY_TOKEN_KEY: expect.stringMatching(/^[A-Za-z0-9_-]{64}$/),
      SESSION_SECRET: before.SESSION_SECRET,
    });
    expect(w.signin(id).domains).toEqual(["acme.test"]);
    const clear = stageLogin(id, "");
    await runManage(w.ctx, event(clear), stepRunner(w.clock).step);
    expect((await config(id)).AUTH_DOMAIN_JOIN_SOURCE).toBeUndefined();
    expect((await config(id)).DIRECTORY_BROKER_URL).toBeUndefined();
    const restore = stageLogin(id, "acme.test");
    await runManage(w.ctx, event(restore), stepRunner(w.clock).step);
    expect((await config(id)).DIRECTORY_TOKEN_KEY).toBe(
      updated.DIRECTORY_TOKEN_KEY,
    );
  });

  it("re-seals login, site hosts and domain-code changes without an upload or key rotation", async () => {
    const { w, active, manage, config, stageLogin } = await setup();
    const id = await active("shared-settings", {
      vars: {
        AUTH_PROVIDERS: "email",
        AUTH_DOMAINS: "finqore.test",
        TIER: "business",
      },
    });
    const first = await config(id);
    for (const enabled of [true, false]) {
      await manage(id, "update", { domainCodes: enabled }, "token");
      expect((await config(id)).EMAIL_CODE_DOMAIN).toBe(
        enabled ? "on" : undefined,
      );
    }
    const job = stageLogin(id, "");
    expect((await config(id)).AUTH_DOMAINS).toBe("finqore.test");
    await runManage(w.ctx, event(job), stepRunner(w.clock).step);
    expect(w.job(job)?.status).toBe("done");
    const settings = JSON.parse(w.install(id)?.vars as string);
    expect((await config(id)).AUTH_DOMAINS).toBeUndefined();
    expect(w.signin(id).domains).toEqual([]);
    w.db
      .prepare("INSERT INTO hosts(host,install_id) VALUES(?,?)")
      .run("site.example.test", id);
    await refreshShared(w.ctx, id, {
      ...settings,
      SITE_HOSTS: "site.example.test",
    });
    expect((await config(id)).SITE_HOSTS).toBe("site.example.test");
    expect((await config(id)).SESSION_SECRET).toBe(first.SESSION_SECRET);
    expect((await config(id)).BYOK_ENCRYPTION_KEY).toBe(
      first.BYOK_ENCRYPTION_KEY,
    );
    expect(w.fake.writes()).toHaveLength(0);
  });

  it("backfills BYOK_ENCRYPTION_KEY on refreshShared when absent and preserves it and rotation vars across edits", async () => {
    const { w, env, active, config } = await setup();
    const { seal } = await import("../../src/tenant-config.js");

    const id = await active("shared-byok");
    const initial = await config(id);
    expect(initial.BYOK_ENCRYPTION_KEY).toMatch(/^[A-Za-z0-9_-]{64}$/);

    // Simulate a legacy pre-BYOK shared workspace whose sealed config lacks BYOK_ENCRYPTION_KEY.
    const existing = (await workspace(env, id, "manage")).data;
    const { BYOK_ENCRYPTION_KEY: _drop, ...legacyVars } = existing.tenant.vars;
    w.db
      .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
      .run(
        await seal(env, {
          ...existing,
          tenant: { installId: id, vars: legacyVars },
        }),
        id,
      );
    expect((await config(id)).BYOK_ENCRYPTION_KEY).toBeUndefined();

    // refreshShared auto-backfills a 64-char BYOK_ENCRYPTION_KEY.
    const settings = JSON.parse(w.install(id)?.vars as string);
    await refreshShared(w.ctx, id, settings);
    const backfilled = await config(id);
    expect(backfilled.BYOK_ENCRYPTION_KEY).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(backfilled.SESSION_SECRET).toBe(initial.SESSION_SECRET);

    // Subsequent refreshShared preserves BYOK_ENCRYPTION_KEY verbatim (never rotates).
    await refreshShared(w.ctx, id, { ...settings, TIER: "team" });
    const afterTier = await config(id);
    expect(afterTier.BYOK_ENCRYPTION_KEY).toBe(backfilled.BYOK_ENCRYPTION_KEY);

    // Rotation vars (if present in sealed config) are preserved across refreshShared.
    const rotated = (await workspace(env, id, "manage")).data;
    const prevKey = backfilled.BYOK_ENCRYPTION_KEY as string;
    const nextKey = "k".repeat(64);
    w.db
      .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
      .run(
        await seal(env, {
          ...rotated,
          tenant: {
            installId: id,
            vars: {
              ...rotated.tenant.vars,
              BYOK_ENCRYPTION_KEY: nextKey,
              BYOK_ENCRYPTION_KEY_VERSION: "2",
              BYOK_ENCRYPTION_KEY_PREVIOUS: prevKey,
              BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION: "1",
            },
          },
        }),
        id,
      );
    await refreshShared(w.ctx, id, { ...settings, TIER: "business" });
    const afterRotationEdit = await config(id);
    expect(afterRotationEdit).toMatchObject({
      BYOK_ENCRYPTION_KEY: nextKey,
      BYOK_ENCRYPTION_KEY_VERSION: "2",
      BYOK_ENCRYPTION_KEY_PREVIOUS: prevKey,
      BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION: "1",
    });
  });

  it("refuses refreshShared when BYOK_ENCRYPTION_KEY is absent and active ai_byok_credentials exist, and allows missing/empty/tombstone-only fixtures", async () => {
    const { snapshotStream } = await import("@oa/provision");
    const { seal } = await import("../../src/tenant-config.js");

    // 1. Active credential via hasActiveByokCredentials -> refused without mutating sealed config.
    {
      const { w, env, active, config, control } = await setup();
      const id = await active("shared-byok-guard");
      const existing = (await workspace(env, id, "manage")).data;
      const { BYOK_ENCRYPTION_KEY: _drop, ...legacyVars } =
        existing.tenant.vars;
      const legacySealed = await seal(env, {
        ...existing,
        tenant: { installId: id, vars: legacyVars },
      });
      w.db
        .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
        .run(legacySealed, id);
      control.hasActiveByokCredentials.mockResolvedValueOnce(true);
      const settings = JSON.parse(w.install(id)?.vars as string);
      await expect(refreshShared(w.ctx, id, settings)).rejects.toMatchObject({
        detail: "byok_key_missing_with_active_credentials",
      });
      expect((await config(id)).BYOK_ENCRYPTION_KEY).toBeUndefined();
      expect(
        w.get<{ sealed: string }>(
          "SELECT sealed FROM shared_workspaces WHERE install_id=?",
          id,
        )?.sealed,
      ).toBe(legacySealed);
    }

    // 2. Fallback to exportSnapshot: refuses active row, accepts missing-table, empty-table, tombstone-only.
    for (const fixture of [
      "active_row",
      "missing_table",
      "empty_table",
      "tombstone_only",
    ] as const) {
      const { w, env, active, config } = await setup();
      const id = await active(`sbyok-${fixture.slice(0, 5)}`);
      const existing = (await workspace(env, id, "manage")).data;
      const { BYOK_ENCRYPTION_KEY: _drop, ...legacyVars } =
        existing.tenant.vars;
      w.db
        .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
        .run(
          await seal(env, {
            ...existing,
            tenant: { installId: id, vars: legacyVars },
          }),
          id,
        );
      const snapshot =
        fixture === "missing_table"
          ? [{ name: "settings", columns: ["key", "value"], rows: [] }]
          : [
              {
                name: "ai_byok_credentials",
                columns: ["scope_owner", "key_ciphertext", "tombstone"],
                rows:
                  fixture === "empty_table"
                    ? []
                    : fixture === "tombstone_only"
                      ? [["org", null, 1]]
                      : [["org", "1.sealedcipher", 0]],
              },
            ];
      // Remove hasActiveByokCredentials to exercise exportSnapshot fallback.
      const ctrl = env.SHARED_CONTROL as unknown as Record<string, unknown>;
      delete ctrl.hasActiveByokCredentials;
      ctrl.exportSnapshot = vi.fn(async () => snapshotStream(snapshot));
      const settings = JSON.parse(w.install(id)?.vars as string);
      if (fixture === "active_row") {
        await expect(refreshShared(w.ctx, id, settings)).rejects.toMatchObject({
          detail: "byok_key_missing_with_active_credentials",
        });
        expect((await config(id)).BYOK_ENCRYPTION_KEY).toBeUndefined();
      } else {
        await refreshShared(w.ctx, id, settings);
        expect((await config(id)).BYOK_ENCRYPTION_KEY).toMatch(
          /^[A-Za-z0-9_-]{64}$/,
        );
      }
    }
  });

  it("backfillSharedByokKey and ManageInstall backfill_byok_key provision legacy shared tenants idempotently without unrelated settings edits", async () => {
    const { w, env, active, config, control, manage } = await setup();
    const { seal } = await import("../../src/tenant-config.js");

    const id = await active("shared-backfill");
    const initial = await config(id);
    const existing = (await workspace(env, id, "manage")).data;
    const { BYOK_ENCRYPTION_KEY: _drop, ...legacyVars } = existing.tenant.vars;
    const legacySealed = await seal(env, {
      ...existing,
      tenant: { installId: id, vars: legacyVars },
    });
    w.db
      .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
      .run(legacySealed, id);
    const beforeInstall = w.get<{ vars: string; row_version: number }>(
      "SELECT vars, row_version FROM installs WHERE id=?",
      id,
    );

    // Active credential refuses backfill without modifying sealed config or row_version.
    control.hasActiveByokCredentials.mockResolvedValueOnce(true);
    await expect(backfillSharedByokKey(w.ctx, id)).rejects.toMatchObject({
      detail: "byok_key_missing_with_active_credentials",
    });
    expect((await config(id)).BYOK_ENCRYPTION_KEY).toBeUndefined();
    expect(
      w.get<{ row_version: number }>(
        "SELECT row_version FROM installs WHERE id=?",
        id,
      )?.row_version,
    ).toBe(beforeInstall?.row_version);

    const hostsPut = vi.spyOn(env.HOSTS, "put");
    const hostsDelete = vi.spyOn(env.HOSTS, "delete");
    const brokerPut = vi.spyOn(env.BROKER_REGISTRY, "put");
    const dirPut = vi.spyOn(env.DIRECTORY_REGISTRY, "put");

    // Run through ManageInstall update action: provisions key without altering settings or routing KV.
    control.hasActiveByokCredentials.mockResolvedValueOnce(false);
    await manage(id, "update", {
      action: BACKFILL_BYOK_KEY_ACTION,
      reason: "rollout shared BYOK encryption key before flag enable",
    });
    expect(hostsPut).not.toHaveBeenCalled();
    expect(hostsDelete).not.toHaveBeenCalled();
    expect(brokerPut).not.toHaveBeenCalled();
    expect(dirPut).not.toHaveBeenCalled();
    const afterFirst = await config(id);
    const mintedKey = afterFirst.BYOK_ENCRYPTION_KEY;
    expect(mintedKey).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(afterFirst.SESSION_SECRET).toBe(initial.SESSION_SECRET);
    expect(afterFirst.APP_HOST).toBe(initial.APP_HOST);
    expect(afterFirst.OAUTH_STORE).toBe(initial.OAUTH_STORE);
    expect(afterFirst.TIER).toBe(initial.TIER);
    expect(
      w.get<{ vars: string }>("SELECT vars FROM installs WHERE id=?", id)?.vars,
    ).toBe(beforeInstall?.vars);
    const sealedAfterFirst = w.get<{ sealed: string }>(
      "SELECT sealed FROM shared_workspaces WHERE install_id=?",
      id,
    )?.sealed;
    const rowVersionAfterFirst = w.get<{ row_version: number }>(
      "SELECT row_version FROM installs WHERE id=?",
      id,
    )?.row_version;
    expect(rowVersionAfterFirst).toBe((beforeInstall?.row_version ?? 0) + 1);

    // Repeat run is a pure idempotent no-op: key, sealed ciphertext, row_version, and KV stay untouched.
    control.hasActiveByokCredentials.mockClear();
    const repeat = await backfillSharedByokKey(w.ctx, id);
    expect(repeat).toEqual({ status: "already_present" });
    expect(control.hasActiveByokCredentials).not.toHaveBeenCalled();
    expect(hostsPut).not.toHaveBeenCalled();
    expect(hostsDelete).not.toHaveBeenCalled();
    expect(brokerPut).not.toHaveBeenCalled();
    expect(dirPut).not.toHaveBeenCalled();
    expect((await config(id)).BYOK_ENCRYPTION_KEY).toBe(mintedKey);
    expect(
      w.get<{ sealed: string }>(
        "SELECT sealed FROM shared_workspaces WHERE install_id=?",
        id,
      )?.sealed,
    ).toBe(sealedAfterFirst);
    expect(
      w.get<{ row_version: number }>(
        "SELECT row_version FROM installs WHERE id=?",
        id,
      )?.row_version,
    ).toBe(rowVersionAfterFirst);
  });

  it("backfill_byok_key leaves paused workspaces paused with zero HOSTS or registry writes", async () => {
    const { w, env, active, control, manage } = await setup();
    const { seal } = await import("../../src/tenant-config.js");

    const id = await active("shared-paused-backfill");
    const existing = (await workspace(env, id, "manage")).data;
    const { BYOK_ENCRYPTION_KEY: _drop, ...legacyVars } = existing.tenant.vars;
    const legacySealed = await seal(env, {
      ...existing,
      tenant: { installId: id, vars: legacyVars },
    });
    w.db
      .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
      .run(legacySealed, id);

    // Put the workspace into the exact migration-paused state:
    // serving_mode='paused', null suspended_at/deleted_at, paused HOSTS entry, and disabled broker entry.
    w.db
      .prepare(
        "UPDATE install_lifecycle SET serving_mode='paused', suspended_at=NULL, deleted_at=NULL WHERE install_id=?",
      )
      .run(id);
    const appHost = existing.tenant.vars.APP_HOST as string;
    const contentHost = existing.tenant.vars.CONTENT_HOST as string;
    const pausedHostsVal = hostsValue(id, "paused", "shared");
    await env.HOSTS.put(appHost, pausedHostsVal);
    await env.HOSTS.put(contentHost, pausedHostsVal);
    const regKey = registryKey(id);
    const brokerBefore = JSON.parse(
      (await env.BROKER_REGISTRY.get(regKey)) as string,
    ) as Record<string, unknown>;
    const disabledBrokerVal = JSON.stringify({
      ...brokerBefore,
      disabled: true,
    });
    await env.BROKER_REGISTRY.put(regKey, disabledBrokerVal);
    const dirBefore = await env.DIRECTORY_REGISTRY.get(regKey);

    const beforeRowVersion = w.get<{ row_version: number }>(
      "SELECT row_version FROM installs WHERE id=?",
      id,
    )?.row_version;

    const hostsPut = vi.spyOn(env.HOSTS, "put");
    const hostsDelete = vi.spyOn(env.HOSTS, "delete");
    const brokerPut = vi.spyOn(env.BROKER_REGISTRY, "put");
    const dirPut = vi.spyOn(env.DIRECTORY_REGISTRY, "put");

    control.hasActiveByokCredentials.mockResolvedValueOnce(false);
    await manage(id, "update", {
      action: BACKFILL_BYOK_KEY_ACTION,
      reason: "rollout shared BYOK encryption key on paused workspace",
    });

    // Sealed config + row_version updated cleanly.
    const mintedKey = (await workspace(env, id, "manage")).data.tenant.vars
      .BYOK_ENCRYPTION_KEY;
    expect(mintedKey).toMatch(/^[A-Za-z0-9_-]{64}$/);
    const afterRowVersion = w.get<{ row_version: number }>(
      "SELECT row_version FROM installs WHERE id=?",
      id,
    )?.row_version;
    expect(afterRowVersion).toBe((beforeRowVersion ?? 0) + 1);

    // Lifecycle, HOSTS, and broker registry remain paused/disabled with zero KV writes.
    expect(w.status(id)).toMatchObject({
      serving_mode: "paused",
      suspended_at: null,
      deleted_at: null,
    });
    expect(await env.HOSTS.get(appHost)).toBe(pausedHostsVal);
    expect(await env.HOSTS.get(contentHost)).toBe(pausedHostsVal);
    expect(
      JSON.parse((await env.BROKER_REGISTRY.get(regKey)) as string),
    ).toMatchObject({ disabled: true });
    expect(await env.DIRECTORY_REGISTRY.get(regKey)).toBe(dirBefore);
    expect(hostsPut).not.toHaveBeenCalled();
    expect(hostsDelete).not.toHaveBeenCalled();
    expect(brokerPut).not.toHaveBeenCalled();
    expect(dirPut).not.toHaveBeenCalled();

    // Repeat managed run is also a pure no-op with zero KV writes.
    await manage(id, "update", {
      action: BACKFILL_BYOK_KEY_ACTION,
      reason: "idempotent repeat backfill on paused workspace",
    });
    expect(
      (await workspace(env, id, "manage")).data.tenant.vars.BYOK_ENCRYPTION_KEY,
    ).toBe(mintedKey);
    expect(
      w.get<{ row_version: number }>(
        "SELECT row_version FROM installs WHERE id=?",
        id,
      )?.row_version,
    ).toBe(afterRowVersion);
    expect(w.status(id)?.serving_mode).toBe("paused");
    expect(await env.HOSTS.get(appHost)).toBe(pausedHostsVal);
    expect(
      JSON.parse((await env.BROKER_REGISTRY.get(regKey)) as string),
    ).toMatchObject({ disabled: true });
    expect(hostsPut).not.toHaveBeenCalled();
    expect(hostsDelete).not.toHaveBeenCalled();
    expect(brokerPut).not.toHaveBeenCalled();
    expect(dirPut).not.toHaveBeenCalled();
  });

  it("ManageInstall backfill_byok_key restricts system principal strictly to system:hosted-backfill with null token_id and rejects dryRun", async () => {
    const { w, env, active, control } = await setup();
    const { seal } = await import("../../src/tenant-config.js");
    const managedVars = async (installId: string) =>
      (await workspace(env, installId, "manage")).data.tenant.vars;

    const id = await active("shared-sys-byok");
    const existing = (await workspace(env, id, "manage")).data;
    const { BYOK_ENCRYPTION_KEY: _drop, ...legacyVars } = existing.tenant.vars;
    const legacySealed = await seal(env, {
      ...existing,
      tenant: { installId: id, vars: legacyVars },
    });
    w.db
      .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
      .run(legacySealed, id);
    // Pause workspace to confirm apply leaves paused workspaces paused.
    w.db
      .prepare(
        "UPDATE install_lifecycle SET serving_mode='paused', suspended_at=NULL, deleted_at=NULL WHERE install_id=?",
      )
      .run(id);
    const appHost = existing.tenant.vars.APP_HOST as string;
    const contentHost = existing.tenant.vars.CONTENT_HOST as string;
    const pausedHostsVal = hostsValue(id, "paused", "shared");
    await env.HOSTS.put(appHost, pausedHostsVal);
    await env.HOSTS.put(contentHost, pausedHostsVal);

    const beforeRowVersion = w.get<{ row_version: number }>(
      "SELECT row_version FROM installs WHERE id=?",
      id,
    )?.row_version;

    const hostsPut = vi.spyOn(env.HOSTS, "put");
    const hostsDelete = vi.spyOn(env.HOSTS, "delete");
    const brokerPut = vi.spyOn(env.BROKER_REGISTRY, "put");
    const dirPut = vi.spyOn(env.DIRECTORY_REGISTRY, "put");

    // 1. Negative: unrelated system actor ('system:x' and 'system:other') is REFUSED even with a valid reason.
    for (const badActorKey of ["system:x", "system:other"]) {
      const badSysId = seedJob(w, {
        kind: "update",
        installId: id,
        args: {
          action: BACKFILL_BYOK_KEY_ACTION,
          reason: "unrelated system actor attempt",
        },
        actor: "system",
        actorKey: badActorKey,
      });
      await expect(
        runManage(w.ctx, event(badSysId), stepRunner(w.clock).step),
      ).rejects.toThrow();
      expect(w.job(badSysId)?.status).toBe("failed");
      expect(w.job(badSysId)?.error_code).toBe("invalid_state");
    }

    // 2. Negative: system:hosted-backfill with non-null token_id is REFUSED.
    const badTokenSysId = seedJob(w, {
      kind: "update",
      installId: id,
      args: { action: BACKFILL_BYOK_KEY_ACTION },
      actor: "system",
      actorKey: HOSTED_BACKFILL_ACTOR_KEY,
    });
    w.db
      .prepare("UPDATE jobs SET token_id=? WHERE id=?")
      .run(seedToken(w, { kind: "oauth" }), badTokenSysId);
    await expect(
      runManage(w.ctx, event(badTokenSysId), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.job(badTokenSysId)?.status).toBe("failed");
    expect(w.job(badTokenSysId)?.error_code).toBe("invalid_state");

    // 3. Negative: dryRun is refused by ManageInstall (dry-run is strictly read-only in @oa/provision).
    const dryRejectedId = seedJob(w, {
      kind: "update",
      installId: id,
      args: { action: BACKFILL_BYOK_KEY_ACTION, dryRun: true },
      actor: "system",
      actorKey: HOSTED_BACKFILL_ACTOR_KEY,
    });
    await expect(
      runManage(w.ctx, event(dryRejectedId), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.job(dryRejectedId)?.status).toBe("failed");
    expect(w.job(dryRejectedId)?.error_code).toBe("invalid_state");
    expect((await managedVars(id)).BYOK_ENCRYPTION_KEY).toBeUndefined();

    // 4. Positive: exact actor_kind='system', actor_key='system:hosted-backfill', token_id=null mints key and stays paused.
    control.hasActiveByokCredentials.mockResolvedValueOnce(false);
    const applyJobId = seedJob(w, {
      kind: "update",
      installId: id,
      args: { action: BACKFILL_BYOK_KEY_ACTION },
      actor: "system",
      actorKey: HOSTED_BACKFILL_ACTOR_KEY,
    });
    await runManage(w.ctx, event(applyJobId), stepRunner(w.clock).step);
    expect(w.job(applyJobId)?.status).toBe("done");
    const applyAudit = w.get<{ detail: string }>(
      "SELECT detail FROM hosted_audit WHERE install_id=? AND actor=? AND action='vars.done'",
      id,
      `job:${applyJobId}`,
    );
    expect(JSON.parse(applyAudit?.detail ?? "{}")).toEqual({
      action: BACKFILL_BYOK_KEY_ACTION,
      status: "backfilled",
    });
    const mintedKey = (await managedVars(id)).BYOK_ENCRYPTION_KEY;
    expect(mintedKey).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(
      w.get<{ row_version: number }>(
        "SELECT row_version FROM installs WHERE id=?",
        id,
      )?.row_version,
    ).toBe((beforeRowVersion ?? 0) + 1);
    expect(w.status(id)?.serving_mode).toBe("paused");
    expect(await env.HOSTS.get(appHost)).toBe(pausedHostsVal);

    // 5. Repeat system apply returns already_present without calling hasActiveByokCredentials or mutating key/KV.
    control.hasActiveByokCredentials.mockClear();
    const repeatJobId = seedJob(w, {
      kind: "update",
      installId: id,
      args: { action: BACKFILL_BYOK_KEY_ACTION },
      actor: "system",
      actorKey: HOSTED_BACKFILL_ACTOR_KEY,
    });
    await runManage(w.ctx, event(repeatJobId), stepRunner(w.clock).step);
    expect(w.job(repeatJobId)?.status).toBe("done");
    expect(control.hasActiveByokCredentials).not.toHaveBeenCalled();
    const repeatAudit = w.get<{ detail: string }>(
      "SELECT detail FROM hosted_audit WHERE install_id=? AND actor=? AND action='vars.done'",
      id,
      `job:${repeatJobId}`,
    );
    expect(JSON.parse(repeatAudit?.detail ?? "{}")).toEqual({
      action: BACKFILL_BYOK_KEY_ACTION,
      status: "already_present",
    });
    expect((await managedVars(id)).BYOK_ENCRYPTION_KEY).toBe(mintedKey);
    expect(hostsPut).not.toHaveBeenCalled();
    expect(hostsDelete).not.toHaveBeenCalled();
    expect(brokerPut).not.toHaveBeenCalled();
    expect(dirPut).not.toHaveBeenCalled();

    // 6. Non-system unauthorized principal ('user') cannot forge backfill_byok_key.
    const forgedId = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: BACKFILL_BYOK_KEY_ACTION,
        reason: "forged user backfill attempt",
      },
      actor: "user",
    });
    await expect(
      runManage(w.ctx, event(forgedId), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.job(forgedId)?.status).toBe("failed");
    expect(w.job(forgedId)?.error_code).toBe("invalid_state");
  });
});

it("isolates overlapping fixture attempts and refuses stale leases on warm config", async () => {
  const { env, active, w, edge, wake, request } = await setup();
  const { RedlineWakeConfig, seal } = await import(
    "../../src/tenant-config.js"
  );
  const fixture = new RedlineWakeConfig({} as ExecutionContext, env);
  const ordinary = await active("unrelated");
  expect((await fixture.fetch(request(ordinary))).status).toBe(404);
  const create = async (attempt: string) => {
    const slug = "rl-n-a-" + attempt;
    const id = await active(slug);
    const { data, row } = await workspace(env, id, "manage");
    const sealed = await seal(env, {
      ...data,
      tenant: {
        installId: id,
        vars: {
          ...data.tenant.vars,
          REDLINE_ATTEMPT: attempt,
          REDLINE_ROLE: "rl-a",
          REDLINE_VERSION: "0.504.0",
          TIER: "team",
          TEST_DOMAIN: "guests.oa-redline-a.fyi",
          TEST_HOOKS: "1",
          TEST_HOOK_KEY: "x".repeat(32),
        },
      },
    });
    w.db
      .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
      .run(sealed, id);
    w.db.prepare("UPDATE installs SET test_hooks=1 WHERE id=?").run(id);
    expect((await edge.fetch(request(id))).status).toBe(404);
    w.db
      .prepare(`INSERT INTO staging_fixtures
    (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,run_id,generation,lease_id,expires_at,created_at,updated_at)
    VALUES ('staging',?,?,?,'oidc:1444667242','create','run','shared','disposable',?,1,'active',?,1,1)`)
      .run(id, row.inputs_hash, slug, attempt, Date.now() + 60000);
    expect((await wake.fetch(request(id))).status).toBe(404);
    expect((await edge.fetch(request(id))).status).toBe(200);
    expect(await (await fixture.fetch(request(id))).json()).toMatchObject({
      serving: true,
      installId: id,
    });
    return id;
  };
  const a = await create("135-1");
  const b = await create("135-2");
  w.db
    .prepare(
      "UPDATE staging_fixtures SET lease_id='released-'||signup_id WHERE run_id='135-1'",
    )
    .run();
  expect((await edge.fetch(request(a))).status).toBe(404);
  expect(await (await fixture.fetch(request(a))).json()).toMatchObject({
    serving: false,
  });
  expect((await edge.fetch(request(b))).status).toBe(200);
  w.db
    .prepare("UPDATE staging_fixtures SET expires_at=1 WHERE install_id=?")
    .run(b);
  const expiredRes = await edge.fetch(request(b));
  expect(expiredRes.status).toBe(404);
  expect(expiredRes.headers.get(WORKSPACE_MODE_HEADER)).toBeNull();
  expect((await edge.fetch(request(ordinary))).status).toBe(200);
});

async function isolated() {
  const local = await setup();
  const redline = {
    compensateMint: vi.fn(async () => true),
    version: vi.fn(async () => "0.504.0"),
    run: vi.fn(async () => {}),
    purge: vi.fn(async () => true),
    cutSessions: vi.fn(async () => {}),
  };
  Object.assign(local.env, { REDLINE_CONTROL: redline });
  const create = (
    attempt: string,
    overrides: Partial<CreateSeed> = {},
    signed = attempt,
  ) => {
    const slug = "rl-n-a-" + attempt;
    const s = local.seed({
      actor: "oidc",
      actorKey: REDLINE_ACTOR,
      email: REDLINE_OWNER,
      slug,
      version: "0.504.0",
      testHooks: true,
      vars: {
        AUTH_PROVIDERS: "google,email",
        AUTH_DOMAINS: "oa-redline-a.fyi",
        TIER: "team",
        TEST_DOMAIN: "oa-redline-a.fyi",
      },
      ...overrides,
    });
    local.w.db
      .prepare(`INSERT INTO staging_fixtures
      (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,run_id,generation,lease_id,expires_at,last_activity_at,created_at,updated_at)
      VALUES ('staging',?,?,?,?,'create','run','shared','disposable',?,1,?,?,?,?,?)`)
      .run(
        s.installId,
        s.signupId,
        slug,
        REDLINE_ACTOR,
        signed,
        "create-" + s.signupId,
        local.w.clock.t + RUN_MS,
        local.w.clock.t,
        local.w.clock.t,
        local.w.clock.t,
      );
    return s;
  };
  return { ...local, redline, create };
}

it.each([true, false])(
  "creates and retires a run in the isolated namespace without draining the next attempt (rehearsed %s)",
  async (rehearsed) => {
    const { w, create, config, fast, control, redline } = await isolated();
    const p = policy(w, rehearsed);
    const first = create("712-1");
    const second = create("712-2");
    for (const s of [first, second]) await fast(s.jobId);
    const a = await config(first.installId);
    const b = await config(second.installId);
    expect(a).toMatchObject({
      REDLINE_ATTEMPT: "712-1",
      REDLINE_ROLE: "rl-a",
      REDLINE_VERSION: "0.504.0",
      TEST_HOOKS: "1",
      TEST_DOMAIN: "guests.oa-redline-a.fyi",
      TIER: "team",
    });
    expect(a.TEST_HOOK_KEY?.length).toBeGreaterThanOrEqual(32);
    expect(a.TEST_HOOK_KEY).not.toBe(b.TEST_HOOK_KEY);
    expect(control.version).not.toHaveBeenCalled();
    w.db
      .prepare(
        "UPDATE staging_fixtures SET lease_id='released-'||signup_id,expires_at=? WHERE install_id=?",
      )
      .run(w.clock.t, first.installId);
    await p.execute(await p.phase(0, first.installId, "delete"));
    expect(p.lookup(first.installId)?.expiry_started_at).toEqual(
      expect.any(Number),
    );
    expect(p.lookup(second.installId)?.expiry_started_at).toBeNull();
    await p.execute(
      await p.phase(DISPOSABLE_GRACE_MS, first.installId, "purge"),
    );
    p.deleted(first.installId);
    expect(redline.cutSessions).toHaveBeenCalledWith(first.installId, true);
    expect(redline.purge).toHaveBeenCalledWith(first.installId);
    expect(control.purge).not.toHaveBeenCalled();
    expect(control.run).not.toHaveBeenCalled();
    expect(await config(second.installId)).toEqual(b);
  },
);

it.each([true, false])(
  "creates, serves, and retires a Track 1 fresh smoke workspace (rl-n-<attempt>) on oa-s-redline-app without WfP (rehearsed %s)",
  async (rehearsed) => {
    const { w, env, seed, config, fast, control, redline, edge, request } =
      await isolated();
    w.clock.t = Date.now();
    const { RedlineWakeConfig } = await import("../../src/tenant-config.js");
    const fixture = new RedlineWakeConfig({} as ExecutionContext, env);
    delete env.DISPATCHER;
    const p = policy(w, rehearsed);
    const attempt = "715-1";
    const slug = "rl-n-" + attempt;
    const s = seed({
      actor: "oidc",
      actorKey: REDLINE_ACTOR,
      email: REDLINE_OWNER,
      slug,
      version: "0.504.0",
      testHooks: true,
      vars: {
        AUTH_PROVIDERS: "email",
        AUTH_DOMAINS: "",
        TIER: "team",
        TEST_DOMAIN: "oa-redline-a.fyi",
      },
    });
    w.db
      .prepare(`INSERT INTO staging_fixtures
      (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,run_id,generation,lease_id,expires_at,last_activity_at,created_at,updated_at)
      VALUES ('staging',?,?,?,?,'create','run','shared','disposable',?,1,?,?,?,?,?)`)
      .run(
        s.installId,
        s.signupId,
        slug,
        REDLINE_ACTOR,
        attempt,
        "create-" + s.signupId,
        w.clock.t + RUN_MS,
        w.clock.t,
        w.clock.t,
        w.clock.t,
      );
    await fast(s.jobId);
    const vars = await config(s.installId);
    expect(vars).toMatchObject({
      REDLINE_ATTEMPT: attempt,
      REDLINE_ROLE: "rl-n",
      REDLINE_VERSION: "0.504.0",
      TEST_HOOKS: "1",
      TEST_DOMAIN: "oa-redline-a.fyi",
      TIER: "team",
      APP_HOST: `${slug}.open-artifacts-staging.app`,
      CONTENT_HOST: `${slug}.open-artifacts-staging.page`,
    });
    expect(vars.TEST_HOOK_KEY?.length).toBeGreaterThanOrEqual(32);
    expect((await edge.fetch(request(s.installId))).status).toBe(200);
    expect(
      await (await fixture.fetch(request(s.installId))).json(),
    ).toMatchObject({
      serving: true,
      installId: s.installId,
    });
    expect(control.version).not.toHaveBeenCalled();

    // Verify R26 redline_creds rotates TEST_HOOK_KEY, opens an admin session
    // on oa-redline-a.fyi via REDLINE_APP, and seals { pat, hookKey }.
    const { openSealed } = await import("../../src/seal.js");
    env.REDLINE_APP = {
      forTenant: async ({ TENANT }) => ({
        fetch: async (req: Request) => {
          const path = new URL(req.url).pathname;
          if (path === "/__test/session") {
            expect(req.headers.get("authorization")).toBe(
              "Bearer " + TENANT.vars.TEST_HOOK_KEY,
            );
            const body = (await req.json()) as { email?: string };
            if (!body.email)
              return Response.json(
                { error: { details: { reason: "bad_input" } } },
                { status: 404 },
              );
            expect(body.email).toBe("redline-admin@oa-redline-a.fyi");
            return Response.json({ cookie: "fresh-session" });
          }
          if (req.method === "POST" && path === "/api/v1/tokens")
            return Response.json(
              { id: "t-fresh", token: "oa_pat_fresh_smoke" },
              { status: 201 },
            );
          if (path === "/api/v1/me") return Response.json({});
          if (path === "/api/v1/tokens")
            return Response.json([{ id: "t-fresh", label: "redline-minted" }]);
          throw new Error(`unexpected ${req.method} ${path}`);
        },
      }),
    };
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const recipientKey = Buffer.from(
      await crypto.subtle.exportKey("raw", pair.publicKey),
    ).toString("base64url");
    const credJobId = seedJob(w, {
      kind: "redline_creds",
      installId: s.installId,
      signupId: s.signupId,
      actor: "oidc",
      actorKey: REDLINE_ACTOR,
      args: { recipientKey },
    });
    const runner = stepRunner(w.clock);
    await runManage(w.ctx, event(credJobId), runner.step);
    expect(w.job(credJobId)?.status).toBe("done");
    const rotatedKey = (await config(s.installId)).TEST_HOOK_KEY;
    expect(rotatedKey).not.toBe(vars.TEST_HOOK_KEY);
    expect(
      JSON.parse(await openSealed(pair, w.job(credJobId)?.sealed as string)),
    ).toEqual({
      pat: "oa_pat_fresh_smoke",
      hookKey: rotatedKey,
    });

    w.db
      .prepare(
        "UPDATE staging_fixtures SET lease_id='released-'||signup_id,expires_at=? WHERE install_id=?",
      )
      .run(w.clock.t, s.installId);
    expect((await edge.fetch(request(s.installId))).status).toBe(404);
    await p.execute(await p.phase(0, s.installId, "delete"));
    await p.execute(await p.phase(DISPOSABLE_GRACE_MS, s.installId, "purge"));
    p.deleted(s.installId);
    expect(redline.cutSessions).toHaveBeenCalledWith(s.installId, true);
    expect(redline.purge).toHaveBeenCalledWith(s.installId);
  },
);

it("discards a run that failed before allocation without the expiry switch", async () => {
  const { w, create, redline, control } = await isolated();
  const p = policy(w, false);
  const s = create("714-1");
  w.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(s.jobId);
  w.db
    .prepare(
      "UPDATE signups SET status='failed',install_id=NULL WHERE signup_id=?",
    )
    .run(s.signupId);
  w.db
    .prepare(
      "UPDATE staging_fixtures SET lease_id='released-'||signup_id,expires_at=?",
    )
    .run(w.clock.t);
  await p.execute(await p.phase(0, s.installId, "discard"));
  p.deleted(s.installId);
  expect(redline.purge).not.toHaveBeenCalled();
  expect(control.purge).not.toHaveBeenCalled();
});

it("rejects malformed run IDs terminally before shared creation", async () => {
  const { create, fast, redline } = await isolated();
  const s = create("713-1", {}, "malformed");
  await expect(fast(s.jobId)).rejects.toThrow(/^invalid_state:/);
  expect(redline.version).not.toHaveBeenCalled();
});

it.each([
  "binding",
  "actor",
  "attempt",
  "expired",
  "version",
  "owner",
  "domain",
  "tier",
  "prod",
])("refuses a shared red-line signup with mismatched %s", async (bad) => {
  const { w, create, env, fast, control } = await isolated();
  if (bad === "binding") delete env.REDLINE_CONTROL;
  if (bad === "prod") env.OA_ENV = "prod";
  const s = create(
    "713-1",
    {
      ...(bad === "actor" ? { actorKey: "oidc:99" } : {}),
      ...(bad === "owner" ? { email: EMAIL } : {}),
      ...(bad === "version" ? { version: "0.505.0" } : {}),
      ...(bad === "tier" || bad === "domain"
        ? {
            vars: {
              AUTH_PROVIDERS: "google,email",
              AUTH_DOMAINS:
                bad === "domain" ? "example.org" : "oa-redline-a.fyi",
              TIER: bad === "tier" ? "business" : "team",
              TEST_DOMAIN: "oa-redline-a.fyi",
            },
          }
        : {}),
    },
    bad === "attempt" ? "713-2" : "713-1",
  );
  if (bad === "expired")
    w.db.prepare("UPDATE staging_fixtures SET expires_at=1").run();
  await expect(fast(s.jobId)).rejects.toThrow();
  expect(control.version).not.toHaveBeenCalled();
  expect(
    w.get("SELECT 1 FROM shared_workspaces WHERE install_id=?", s.installId),
  ).toBeFalsy();
});

it("rotates only the sealed run, verifies a fresh hook, seals one PAT and revokes it on finish", async () => {
  const { env, w, create, fast, config, redline, request } = await isolated();
  w.clock.t = Date.now();
  const { RedlineWakeConfig } = await import("../../src/tenant-config.js");
  const wake = new RedlineWakeConfig({} as ExecutionContext, env);
  const { openSealed } = await import("../../src/seal.js");
  const s = create("815-3");
  await fast(s.jobId);
  const old = await config(s.installId);
  const initialKey = old.TEST_HOOK_KEY;
  const calls: string[] = [];
  let releaseBeforeSeal = false;
  const removed: string[] = [];
  const forTenant = vi.fn(
    async ({
      TENANT,
    }: {
      TENANT: { installId: string; vars: Record<string, string> };
    }) => {
      const currentTenant = await (
        await wake.fetch(request(TENANT.installId))
      ).json<{ serving: boolean; vars: Record<string, string> }>();
      if (!currentTenant.serving) throw new Error("red-line identity changed");
      const current = currentTenant.vars;
      expect(current.TEST_HOOK_KEY).toBe(TENANT.vars.TEST_HOOK_KEY);
      return {
        fetch: async (req: Request) => {
          const path = new URL(req.url).pathname;
          const call = req.method + " " + path;
          calls.push(call);
          expect(new URL(req.url).hostname).toBe(current.APP_HOST);
          if (path === "/__test/session") {
            expect(req.headers.get("authorization")).toBe(
              "Bearer " + current.TEST_HOOK_KEY,
            );
            const body = (await req.json()) as { email?: string };
            if (!body.email)
              return Response.json(
                { error: { details: { reason: "bad_input" } } },
                { status: 404 },
              );
            expect(body.email).toBe("redline-admin@guests.oa-redline-a.fyi");
            return Response.json({ cookie: "fake" });
          }
          if (call === "POST /api/v1/tokens")
            return Response.json(
              { id: "t1", token: "oa_pat_fixture" },
              { status: 201 },
            );
          if (call === "GET /api/v1/me") return Response.json({});
          if (call === "GET /api/v1/tokens") {
            if (releaseBeforeSeal)
              w.db
                .prepare(
                  "UPDATE staging_fixtures SET lease_id='released-'||signup_id",
                )
                .run();
            return Response.json([{ id: "t1", label: "redline-minted" }]);
          }
          if (req.method === "DELETE") {
            removed.push(path);
            return new Response(null, { status: 204 });
          }
          throw new Error("unexpected request");
        },
      };
    },
  );
  env.REDLINE_APP = { forTenant };
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const recipientKey = Buffer.from(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  ).toString("base64url");
  const manage = async (args: Record<string, unknown>) => {
    const id = seedJob(w, {
      kind: "redline_creds",
      installId: s.installId,
      signupId: s.signupId,
      actor: "oidc",
      actorKey: REDLINE_ACTOR,
      args,
    });
    const runner = stepRunner(w.clock);
    await runManage(w.ctx, event(id), runner.step);
    expect(w.job(id)?.status).toBe("done");
    return { id, sealed: w.job(id)?.sealed, log: runner.log };
  };
  const minted = await manage({ recipientKey });
  const key = (await config(s.installId)).TEST_HOOK_KEY;
  expect(key).not.toBe(initialKey);
  expect(old.TEST_HOOK_KEY).toBe(initialKey);
  expect(JSON.parse(await openSealed(pair, minted.sealed as string))).toEqual({
    pat: "oa_pat_fixture",
    hookKey: key,
  });
  expect(JSON.stringify(minted.log)).not.toContain(key);
  expect(JSON.stringify(minted.log)).not.toContain("oa_pat_fixture");
  expect(removed).toEqual([]);
  await manage({ revoke: true });
  expect((await config(s.installId)).TEST_HOOK_KEY).not.toBe(key);
  expect(removed).toEqual(["/api/v1/tokens/t1"]);
  releaseBeforeSeal = true;
  const late = await manage({ recipientKey });
  expect(late.sealed).toBeNull();
  expect(removed).toHaveLength(1);
  expect(redline.compensateMint).toHaveBeenCalledExactlyOnceWith(
    s.installId,
    late.id,
  );
  expect(forTenant).toHaveBeenCalledTimes(calls.length);
  expect(w.fake.writes()).toHaveLength(0);
});

it("rejects ordinary management of shared runs even for a queued admin job", async () => {
  const { w, create, fast } = await isolated();
  const s = create("815-5");
  await fast(s.jobId);
  const id = seedJob(w, {
    kind: "suspend",
    installId: s.installId,
    actor: "admin",
    args: {},
  });
  await runManage(w.ctx, event(id), stepRunner(w.clock).step).catch(() => {});
  expect(w.job(id)?.status).toBe("failed");
  expect(w.status(s.installId)?.state).toBe("active");
});

it.each([
  "released",
  "expired",
  "foreign",
  "login",
  "actor",
  "binding",
  "malformed",
  "control",
])("R26 never rotates or contacts a %s shared run", async (bad) => {
  const { env, w, create, fast, config } = await isolated();
  const s = create("815-4");
  await fast(s.jobId);
  if (bad === "control") delete env.REDLINE_CONTROL;
  if (bad === "malformed") {
    const { seal } = await import("../../src/tenant-config.js");
    const { data } = await workspace(env, s.installId, "serve");
    const sealed = await seal(env, {
      ...data,
      tenant: {
        ...data.tenant,
        vars: { ...data.tenant.vars, REDLINE_ATTEMPT: "!" },
      },
    });
    w.db
      .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
      .run(sealed, s.installId);
  }
  const key = (await config(s.installId)).TEST_HOOK_KEY;
  const forTenant = vi.fn();
  if (bad !== "binding") env.REDLINE_APP = { forTenant };
  if (bad === "expired")
    w.db.prepare("UPDATE staging_fixtures SET expires_at=1").run();
  if (bad === "released")
    w.db
      .prepare("UPDATE staging_fixtures SET lease_id='released-'||signup_id")
      .run();
  if (bad === "login")
    w.db.prepare("UPDATE shared_workspaces SET login_change='{}'").run();
  const id = seedJob(w, {
    kind: "redline_creds",
    installId: s.installId,
    signupId: bad === "foreign" ? null : s.signupId,
    actor: "oidc",
    actorKey: bad === "actor" ? "oidc:99" : REDLINE_ACTOR,
    args: { revoke: true },
  });
  await runManage(w.ctx, event(id), stepRunner(w.clock).step).catch(() => {});
  expect(w.job(id)?.status).toBe("failed");
  if (bad === "malformed") expect(w.job(id)?.error_code).toBe("invalid_state");
  expect((await config(s.installId)).TEST_HOOK_KEY).toBe(key);
  expect(forTenant).not.toHaveBeenCalled();
  expect(w.fake.writes()).toHaveLength(0);
});

it.each([
  ["rl-busa", "rl-busa", 1],
  ["rl-busb-g2", "rl-busb", 2],
  ["rl-agents", "rl-agents", 1],
  ["t-proof", null, 2],
] as const)(
  "checks signed registration and revalidates %s on every wake",
  async (slug, role, generation) => {
    const { env, active, w, edge, wake, request } = await setup();
    const { RedlineWakeConfig, seal } = await import(
      "../../src/tenant-config.js"
    );
    const fixture = new RedlineWakeConfig({} as ExecutionContext, env);
    const owner = role ? REDLINE_OWNER : FIXTURE_OWNER;
    const actor = role
      ? REDLINE_ACTOR
      : REDLINE_ACTOR + ":test-install:1234:" + "A".repeat(43);
    const id = await active(slug, { email: owner, tier: "team" });
    const { data, row } = await workspace(env, id, "manage");
    const signup = row.inputs_hash;
    const write = async (overrides: Record<string, string> = {}) => {
      const sealed = await seal(env, {
        ...data,
        tenant: {
          installId: id,
          vars: {
            ...data.tenant.vars,
            TEST_DOMAIN: "oa-redline-a.fyi",
            TEST_HOOKS: "1",
            TEST_HOOK_KEY: "x".repeat(32),
            FEATURES: "spaces,bus",
            REDLINE_SIGNUP: signup,
            REDLINE_GENERATION: String(generation),
            ...(role ? { REDLINE_ROLE: role } : { REDLINE_VERSION: "0.504.0" }),
            ...overrides,
          },
        },
      });
      w.db
        .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
        .run(sealed, id);
    };
    const status = async () => (await edge.fetch(request(id))).status;
    await write();
    expect(await status()).toBe(404);
    w.db.prepare("UPDATE installs SET test_hooks=1 WHERE id=?").run(id);
    w.db
      .prepare("UPDATE signups SET test_hooks=1 WHERE signup_id=?")
      .run(signup);
    w.db
      .prepare("UPDATE jobs SET actor_kind='oidc', actor_key=? WHERE id=?")
      .run(actor, signup);
    expect(await status()).toBe(404);
    w.db
      .prepare(`INSERT INTO staging_fixtures
 (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,role,run_id,generation,lease_id,expires_at,created_at,updated_at)
 VALUES ('staging',?,?,?,?,'create',?,'shared',?,?,?,?, 'active',?,1,1)`)
      .run(
        id,
        signup,
        slug,
        actor,
        role ? "redline" : "interactive",
        role ? "retained" : "disposable",
        role,
        role ? null : "1234",
        generation,
        role ? 0 : Date.now() + 60000,
      );
    expect(await status()).toBe(200);
    expect((await wake.fetch(request(id))).status).toBe(404);
    expect(await (await fixture.fetch(request(id))).json()).toMatchObject({
      serving: true,
      installId: id,
      expiresAt: expect.any(Number),
    });
    for (const [key, value] of Object.entries({
      REDLINE_GENERATION: "3",
      REDLINE_SIGNUP: "0".repeat(26),
      REDLINE_ATTEMPT: "1234-1",
      REDLINE_ROLE: "rl-a",
      REDLINE_VERSION: "1.2.3",
      TEST_DOMAIN: "invalid.example",
    })) {
      await write({ [key]: value });
      expect(await status(), key).toBe(404);
    }
    await write();
    w.db.prepare("UPDATE jobs SET actor_kind='admin' WHERE id=?").run(signup);
    expect(await status()).toBe(404);
    w.db.prepare("UPDATE jobs SET actor_kind='oidc' WHERE id=?").run(signup);
    expect(await status()).toBe(200);
    // A failed create can wake for teardown only, even if a stale route
    // and active install row would otherwise allow ordinary traffic.
    w.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(signup);
    expect((await fixture.fetch(request(id))).status).toBe(404);
    w.db
      .prepare("UPDATE signups SET status='failed' WHERE signup_id=?")
      .run(signup);
    expect(await status()).toBe(404);
    expect(await (await fixture.fetch(request(id))).json()).toMatchObject({
      serving: false,
    });
    w.db.prepare("UPDATE jobs SET status='done' WHERE id=?").run(signup);
    w.db
      .prepare("UPDATE signups SET status='ready' WHERE signup_id=?")
      .run(signup);
    w.db
      .prepare("UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?")
      .run(id);
    expect(await status()).toBe(404);
    w.db
      .prepare(
        role
          ? "UPDATE staging_fixtures SET operator_hold=0,role_state='retiring' WHERE install_id=?"
          : "UPDATE staging_fixtures SET operator_hold=0,expires_at=1 WHERE install_id=?",
      )
      .run(id);
    expect(await status()).toBe(404);
    expect(await (await fixture.fetch(request(id))).json()).toMatchObject({
      serving: false,
    });
  },
);

async function registeredCreate(
  role: "rl-busa" | "rl-busb" | "rl-agents" | null,
  overrides: Partial<CreateSeed> = {},
  run = "1234",
  generation = 1,
) {
  const local = await isolated();
  const { w, seed } = local;
  const p = policy(w);
  const slug = role
    ? generation === 1
      ? role
      : role + "-g" + generation
    : "t-proof";
  const actor = role
    ? REDLINE_ACTOR
    : REDLINE_ACTOR + ":test-install:1234:" + "A".repeat(43);
  const create = seed({
    actor: "oidc",
    actorKey: actor,
    email: role ? REDLINE_OWNER : FIXTURE_OWNER,
    slug,
    version: "0.504.0",
    testHooks: true,
    vars: {
      AUTH_PROVIDERS: "email",
      AUTH_DOMAINS: "",
      TIER: role === "rl-agents" ? "business" : "team",
      TEST_DOMAIN: "oa-redline-a.fyi",
    },
    ...overrides,
  });
  const next = role && generation > 1;
  w.db
    .prepare(`INSERT INTO staging_fixtures
 (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,role,run_id,generation,lease_id,expires_at,last_activity_at,created_at,updated_at,replaces_id,prepared_for)
 VALUES ('staging',?,?,?,?,'create',?,'shared',?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      create.installId,
      create.signupId,
      slug,
      actor,
      role ? "redline" : "interactive",
      role ? (next ? "preparing" : "retained") : "disposable",
      role,
      role ? null : run,
      generation,
      "create-" + create.signupId,
      role ? 0 : w.clock.t + 86_400_000,
      w.clock.t,
      w.clock.t,
      w.clock.t,
      next ? "i123456abcde" : null,
      next ? "0.504.0" : null,
    );
  return { ...local, ...create, p, actor };
}

it.each([
  ["rl-busa", 1],
  ["rl-busb", 2],
  ["rl-agents", 1],
] as const)(
  "creates %s on the isolated Worker with bus",
  async (role, generation) => {
    const { fast, jobId, installId, config, edge, request, redline, control } =
      await registeredCreate(role, {}, undefined, generation);
    await fast(jobId);
    const v = await config(installId);
    expect(v).toMatchObject({
      REDLINE_SIGNUP: jobId,
      REDLINE_GENERATION: String(generation),
      REDLINE_ROLE: role,
      TEST_HOOKS: "1",
      TIER: role === "rl-agents" ? "business" : "team",
    });
    expect(v.FEATURES.split(",")).toContain("bus");
    expect(v.REDLINE_ATTEMPT).toBeUndefined();
    expect(v.REDLINE_VERSION).toBeUndefined();
    expect((await edge.fetch(request(installId))).status).toBe(200);
    expect(redline.version).toHaveBeenCalledOnce();
    expect(control.version).not.toHaveBeenCalled();
  },
);
it("expires a signed interactive shared create only via its isolated control", async () => {
  const { fast, jobId, installId, config, p, redline, control } =
    await registeredCreate(null);
  await fast(jobId);
  expect(await config(installId)).toMatchObject({
    REDLINE_SIGNUP: jobId,
    REDLINE_VERSION: "0.504.0",
    TEST_HOOKS: "1",
    OWNER_EMAIL: FIXTURE_OWNER,
  });
  expect(await p.tick(86_400_000 - 1)).toEqual([]);
  await p.execute(await p.phase(1, installId, "delete"));
  await p.execute(await p.phase(DISPOSABLE_GRACE_MS, installId, "purge"));
  p.deleted(installId);
  expect(redline.cutSessions).toHaveBeenCalledWith(installId, true);
  expect(redline.purge).toHaveBeenCalledWith(installId);
  expect(control.purge).not.toHaveBeenCalled();
});

it.each([
  "run",
  "owner",
  "version",
  "hold",
  "tier",
  "creator",
  "expired",
  "prod",
])("refuses a registered fixture with mismatched %s", async (bad) => {
  const { fast, jobId, installId, w, control, env } = await registeredCreate(
    bad === "tier" ? "rl-busa" : null,
    {
      ...(bad === "creator"
        ? { actorKey: "oidc:99:test-install:1234:" + "A".repeat(43) }
        : {}),
      ...(bad === "owner" ? { email: EMAIL } : {}),
      ...(bad === "version" ? { version: "0.505.0" } : {}),
      ...(bad === "tier"
        ? {
            vars: {
              AUTH_PROVIDERS: "email",
              TIER: "business",
              TEST_DOMAIN: "oa-redline-a.fyi",
            },
          }
        : {}),
    },
    bad === "run" ? "111" : "1234",
  );
  if (bad === "prod") env.OA_ENV = "prod";
  if (bad === "hold")
    w.db
      .prepare("UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?")
      .run(installId);
  if (bad === "expired") w.clock.t += 86_400_000;
  await expect(fast(jobId)).rejects.toThrow();
  expect(control.version).not.toHaveBeenCalled();
  expect(w.get("SELECT 1 FROM installs WHERE id=?", installId)).toBeFalsy();
});

it("rechecks an interactive hold inside allocation after the version RPC", async () => {
  const { redline, w, jobId, installId, fast } = await registeredCreate(null);
  redline.version.mockImplementationOnce(async () => {
    w.db
      .prepare("UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?")
      .run(installId);
    return "0.504.0";
  });
  await expect(fast(jobId)).rejects.toThrow();
  expect(redline.version).toHaveBeenCalledOnce();
  expect(w.get("SELECT 1 FROM installs WHERE id=?", installId)).toBeFalsy();
  expect(
    w.get("SELECT 1 FROM hosts WHERE install_id=?", installId),
  ).toBeFalsy();
});

it("delivers only the interactive hook key and refuses sealing after a hold", async () => {
  const { env, w, jobId, installId, fast, actor, config } =
    await registeredCreate(null);
  await fast(jobId);
  const old = (await config(installId)).TEST_HOOK_KEY;
  const { openSealed } = await import("../../src/seal.js");
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const recipientKey = Buffer.from(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  ).toString("base64url");
  let hold = false;
  const calls: string[] = [];
  env.REDLINE_APP = {
    async forTenant({ TENANT }) {
      const current = await config(installId);
      expect(TENANT.vars.TEST_HOOK_KEY).toBe(current.TEST_HOOK_KEY);
      return {
        async fetch(req) {
          calls.push(new URL(req.url).pathname);
          expect(req.headers.get("authorization")).toBe(
            "Bearer " + current.TEST_HOOK_KEY,
          );
          if (hold)
            w.db
              .prepare(
                "UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?",
              )
              .run(installId);
          return Response.json(
            { error: { details: { reason: "bad_input" } } },
            { status: 404 },
          );
        },
      };
    },
  };
  const rotate = async (actorKey: string, hook = true) => {
    const id = seedJob(w, {
      kind: "redline_creds",
      installId,
      signupId: jobId,
      actor: "oidc",
      actorKey,
      args: hook ? { hookKeyOnly: true, recipientKey } : { recipientKey },
    });
    const runner = stepRunner(w.clock);
    await runManage(w.ctx, event(id), runner.step).catch(() => {});
    return w.job(id);
  };
  expect((await rotate(actor.replace(":1234:", ":999:")))?.status).toBe(
    "failed",
  );
  expect((await rotate(actor, false))?.status).toBe("failed");
  expect(calls).toEqual([]);
  const job = await rotate(actor);
  expect(job?.status).toBe("done");
  const key = (await config(installId)).TEST_HOOK_KEY;
  expect(key).not.toBe(old);
  expect(JSON.parse(await openSealed(pair, job?.sealed as string))).toEqual({
    hookKey: key,
  });
  hold = true;
  expect((await rotate(actor))?.sealed).toBeNull();
  expect(calls).toEqual(["/__test/session", "/__test/session"]);
});

it.each(["owner", "creator", "scheduler"])(
  "deletes an isolated interactive install and checks %s purge",
  async (mode) => {
    const { env, w, jobId, installId, fast, actor, redline, control, p } =
      await registeredCreate(null);
    await fast(jobId);
    const proof =
      "oidc:1444667242:test-install-delete:" + "A".repeat(43) + ":" + installId;
    const attempt = async (
      kind: string,
      actorKey: string,
      signupId = jobId,
    ) => {
      const id = seedJob(w, {
        kind,
        actor: actorKey.startsWith("system:") ? "system" : "oidc",
        actorKey,
        installId,
        signupId,
      });
      await runManage(w.ctx, event(id), stepRunner(w.clock).step).catch(
        () => {},
      );
      return w.job(id)?.status;
    };
    const hold = (v: number) =>
      w.db
        .prepare(
          "UPDATE staging_fixtures SET operator_hold=? WHERE install_id=?",
        )
        .run(v, installId);
    expect(await attempt("delete", proof.replace("AAA", "BBB"))).toBe("failed");
    expect(await attempt("delete", actor.replace(":1234:", ":5678:"))).toBe(
      "failed",
    );
    expect(await attempt("delete", proof, "0".repeat(26))).toBe("failed");
    hold(1);
    expect(await attempt("delete", proof)).toBe("failed");
    hold(0);
    expect(redline.cutSessions).not.toHaveBeenCalled();
    expect(await attempt("delete", mode === "creator" ? actor : proof)).toBe(
      "done",
    );
    expect(redline.cutSessions).toHaveBeenCalledWith(installId, true);
    expect(w.status(installId)?.serving_mode).toBe("closed");
    expect(await attempt("purge", "system:scheduler")).toBe("failed");
    expect(await attempt("purge", proof.replace("AAA", "BBB"))).toBe("failed");
    hold(1);
    expect(await attempt("purge", proof)).toBe("failed");
    hold(0);
    expect(redline.purge).not.toHaveBeenCalled();
    if (mode === "scheduler") w.clock.t += 120 * 86400000;
    expect(
      await attempt(
        "purge",
        mode === "scheduler"
          ? "system:scheduler"
          : mode === "creator"
            ? actor
            : proof,
      ),
    ).toBe("done");
    expect(redline.purge).toHaveBeenCalledWith(installId);
    expect(w.status(installId)?.state).toBe("deleted");
    p.deleted(installId);
    expect(control.cutSessions).not.toHaveBeenCalled();
    expect(control.purge).not.toHaveBeenCalled();
    expect(
      await workspace(env, installId, "manage").catch(() => null),
    ).toBeNull();
  },
);

it("purges an active interactive shared fixture cleanly after oa-s-redline-app moves to a newer release without rehearsal", async () => {
  const { env, w, jobId, installId, fast, edge, request, redline, control, p } =
    await registeredCreate(null);
  const { RedlineWakeConfig } = await import("../../src/tenant-config.js");
  const fixture = new RedlineWakeConfig({} as ExecutionContext, env);
  // No retained-role rehearsal or automatic expiry markers required.
  w.db
    .prepare(
      "DELETE FROM platform_state WHERE key IN ('staging_fixtures_rehearsed:v1','staging_fixture_expiry_enabled:v1')",
    )
    .run();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => w.clock.t);
  try {
    await fast(jobId);
    const host = "t-proof.open-artifacts-staging.app";
    expect(await env.HOSTS?.get(host)).toBe(`shared:${installId}`);
    expect((await edge.fetch(request(installId))).status).toBe(200);
    const wakeBefore = (await (
      await fixture.fetch(request(installId))
    ).json()) as { serving: boolean; vars: Record<string, string> };
    expect(wakeBefore.serving).toBe(true);
    expect(wakeBefore.vars.REDLINE_VERSION).toBe("0.504.0");

    // Simulate oa-s-redline-app rolling to a newer release while the fixture is active.
    redline.version.mockResolvedValue("0.505.0");
    const wakeAfterRoll = (await (
      await fixture.fetch(request(installId))
    ).json()) as { serving: boolean; vars: Record<string, string> };
    // The sealed tenant still pins 0.504.0, so RedlineGateway's version check
    // (v.REDLINE_VERSION !== VERSION) refuses serving against 0.505.0.
    expect(wakeAfterRoll.vars.REDLINE_VERSION).toBe("0.504.0");
    expect(wakeAfterRoll.vars.REDLINE_VERSION).not.toBe(
      await redline.version(),
    );

    // Signed delete and purge still succeed cleanly across the version mismatch.
    const proof =
      "oidc:1444667242:test-install-delete:" + "A".repeat(43) + ":" + installId;
    for (const kind of ["delete", "purge"] as const) {
      const id = seedJob(w, {
        kind,
        actor: "oidc",
        actorKey: proof,
        installId,
        signupId: jobId,
      });
      await runManage(w.ctx, event(id), stepRunner(w.clock).step);
      expect(w.job(id)?.status, kind).toBe("done");
    }
    expect(redline.cutSessions).toHaveBeenCalledWith(installId, true);
    expect(redline.purge).toHaveBeenCalledWith(installId);
    expect(control.cutSessions).not.toHaveBeenCalled();
    expect(control.purge).not.toHaveBeenCalled();
    expect(w.status(installId)?.state).toBe("deleted");
    expect(await env.HOSTS?.get(host)).toBeNull();
    p.deleted(installId);
    expect(
      await workspace(env, installId, "manage").catch(() => null),
    ).toBeNull();
  } finally {
    clock.mockRestore();
  }
});

it.each(["discard", "purge"])(
  "signed cleanup after failed interactive allocation uses %s",
  async (kind) => {
    const { w, jobId, installId, fast, actor, p, redline } =
      await registeredCreate(null);
    if (kind === "purge") {
      await fast(jobId);
      w.db
        .prepare("UPDATE installs SET state='creating' WHERE id=?")
        .run(installId);
    }
    w.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(jobId);
    w.db
      .prepare("UPDATE signups SET status='failed' WHERE signup_id=?")
      .run(jobId);
    const id = seedJob(w, {
      kind,
      actor: "oidc",
      actorKey: actor,
      installId,
      signupId: jobId,
    });
    await runManage(w.ctx, event(id), stepRunner(w.clock).step);
    expect(w.job(id)?.status).toBe("done");
    expect(redline.purge).toHaveBeenCalledTimes(kind === "purge" ? 1 : 0);
    p.deleted(installId);
  },
);

it("refuses an operator hold arriving at the signed discard write", async () => {
  const { w, jobId, installId, actor } = await registeredCreate(null);
  w.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(jobId);
  w.db
    .prepare("UPDATE signups SET status='failed' WHERE signup_id=?")
    .run(jobId);
  const id = seedJob(w, {
    kind: "discard",
    actor: "oidc",
    actorKey: actor,
    installId,
    signupId: jobId,
  });
  let raced = false;
  w.ctx.env.PLATFORM_DB = nodeD1(w.db, {
    onExec(sql) {
      if (
        !raced &&
        /UPDATE install_lifecycle SET[\s\S]*discarded_at\s*=/i.test(sql)
      ) {
        raced = true;
        w.db
          .prepare(
            "UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?",
          )
          .run(installId);
      }
    },
  }) as unknown as D1Database;
  await runManage(w.ctx, event(id), stepRunner(w.clock).step).catch(() => {});
  expect(raced).toBe(true);
  expect(w.job(id)?.status).toBe("failed");
  expect(w.status(installId)).toMatchObject({
    discarded_at: null,
    deleted_at: null,
  });
});

it("resumes a failed owner's interrupted allocation purge only after expiry", async () => {
  const { w, jobId, installId, actor, fast, p, redline } =
    await registeredCreate(null);
  await fast(jobId);
  w.db
    .prepare("UPDATE installs SET state='creating' WHERE id=?")
    .run(installId);
  w.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(jobId);
  w.db
    .prepare("UPDATE signups SET status='failed' WHERE signup_id=?")
    .run(jobId);
  const id = seedJob(w, {
    kind: "purge",
    actor: "oidc",
    actorKey: actor,
    installId,
    signupId: jobId,
  });
  redline.purge.mockRejectedValue(new Error("interrupted"));
  await runManage(w.ctx, event(id), stepRunner(w.clock).step).catch(() => {});
  expect(w.job(id)?.status).toBe("failed");
  expect(w.status(installId)).toMatchObject({
    install_state: "deleting",
    deleted_at: null,
  });
  redline.purge.mockResolvedValue(true);
  const remaining = Number(p.lookup(installId)?.expires_at) - w.clock.t;
  expect(remaining).toBeGreaterThan(0);
  expect(await p.tick(remaining - 1)).toEqual([]);
  await p.execute(await p.phase(1, installId, "purge"));
  p.deleted(installId);
});

it.each(["bus", "member", "late", "wrong attempt", "stale proof"] as const)(
  "rechecks the retained grant before rotating and sealing (%s)",
  async (scenario) => {
    const member = scenario === "member";
    const role = member ? "rl-agents" : "rl-busa";
    const { w, env, jobId, installId, fast, redline, config, request } =
      await registeredCreate(role);
    await fast(jobId);
    const old = (await config(installId)).TEST_HOOK_KEY;
    const target = "0.504.0";
    const now = w.clock.t;
    const binding = {
      installId,
      slug: role,
      generation: 1,
      topology: "shared",
    };
    w.db
      .prepare(
        "INSERT OR IGNORE INTO platform_state (key,value,updated_at) VALUES (?,1,1)",
      )
      .run("platform_verified:" + target);
    w.db
      .prepare(
        "INSERT INTO staging_fixture_sets(environment,target,published_target,revision,bindings,updated_at) VALUES ('staging',?,?,1,?,?)",
      )
      .run(target, target, JSON.stringify({ [role]: binding }), now);
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const recipientKey = Buffer.from(
      await crypto.subtle.exportKey("raw", pair.publicKey),
    ).toString("base64url");
    const id = seedJob(w, {
      kind: "redline_creds",
      actor: "oidc",
      actorKey: REDLINE_ACTOR + (member ? ":test-member" : ""),
      installId,
      signupId: jobId,
      requestId: member
        ? "test-member-815-3"
        : scenario === "wrong attempt"
          ? "rl815-2-creds-rl-busa"
          : "rl815-3-creds-rl-busa",
      args: { revoke: false, recipientKey },
    });
    const version = () =>
      w.db.prepare("SELECT row_version FROM installs WHERE id=?").get(installId)
        ?.row_version;
    const verified = () =>
      w.db
        .prepare(
          "SELECT verified_row_version FROM staging_fixtures WHERE install_id=?",
        )
        .get(installId)?.verified_row_version;
    const before = Number(version());
    const proof = scenario === "stale proof" ? before - 1 : before;
    const lease = member ? "member-" + id : "suite-815-3";
    w.db
      .prepare(
        "UPDATE staging_fixtures SET lease_id=?,expires_at=?,verified_version=?,verified_row_version=? WHERE install_id=?",
      )
      .run(lease, now + 60000, target, proof, installId);
    w.db
      .prepare(
        "INSERT INTO staging_fixture_leases(lease_id,install_id,generation,run_id,purpose,created_at,expires_at) VALUES (?,?,1,'815-3',?,?,?)",
      )
      .run(lease, installId, member ? "member" : "nightly", now, now + 60000);
    const { RedlineWakeConfig } = await import("../../src/tenant-config.js");
    const wake = new RedlineWakeConfig({} as ExecutionContext, env);
    const removed: string[] = [];
    redline.compensateMint.mockResolvedValue(false);
    const forTenant = vi.fn(
      async ({
        TENANT,
      }: {
        TENANT: { installId: string; vars: Record<string, string> };
      }) => {
        const current = await (
          await wake.fetch(request(TENANT.installId))
        ).json<{ serving: boolean; vars: Record<string, string> }>();
        expect(current.serving).toBe(true);
        expect(current.vars.TEST_HOOK_KEY).toBe(TENANT.vars.TEST_HOOK_KEY);
        return {
          fetch: async (req: Request) => {
            const path = new URL(req.url).pathname;
            if (path === "/__test/session") {
              const body = await req.json<{ email?: string }>();
              if (!body.email)
                return Response.json(
                  { error: { details: { reason: "bad_input" } } },
                  { status: 404 },
                );
              return Response.json({ cookie: "fake" });
            }
            if (req.method === "DELETE") {
              removed.push(path);
              return new Response(null, { status: 204 });
            }
            if (path === "/api/v1/me") return Response.json({});
            if (req.method === "POST" && path === "/api/v1/tokens")
              return Response.json(
                { id: "owned", token: "oa_pat_fixture" },
                { status: 201 },
              );
            if (path === "/api/v1/tokens") {
              if (scenario === "late")
                w.db
                  .prepare(
                    "UPDATE staging_fixture_leases SET released_at=? WHERE install_id=?",
                  )
                  .run(now, installId);
              return Response.json([{ id: "owned", label: "redline-" + id }]);
            }
            throw new Error("unexpected request");
          },
        };
      },
    );
    env.REDLINE_APP = { forTenant };
    await runManage(w.ctx, event(id), stepRunner(w.clock).step).catch(
      (error) => {
        if (scenario !== "wrong attempt") throw error;
      },
    );
    const key = (await config(installId)).TEST_HOOK_KEY;
    if (scenario === "wrong attempt") {
      expect(w.job(id)?.status).toBe("failed");
      expect(forTenant).not.toHaveBeenCalled();
      expect(version()).toBe(before);
      expect(verified()).toBe(proof);
      expect(key).toBe(old);
      return;
    }
    expect(version()).toBe(before + 1);
    expect(verified()).toBe(scenario === "stale proof" ? proof : before + 1);
    expect(key).not.toBe(old);
    expect(w.job(id)?.status).toBe("done");
    if (scenario === "late") {
      expect(w.job(id)?.sealed).toBeNull();
      expect(removed).toEqual(["/api/v1/tokens/owned"]);
    } else {
      const { openSealed } = await import("../../src/seal.js");
      expect(
        JSON.parse(await openSealed(pair, w.job(id)?.sealed as string)),
      ).toEqual({ pat: "oa_pat_fixture", hookKey: key });
      expect(removed).toEqual([]);
    }
  },
);

it.each([
  "normal",
  "recovery",
  "late hold",
  "publish hold",
  "publish error",
  "replay",
] as const)(
  "limits isolated bus suspension to the signed generation (%s)",
  async (scenario) => {
    const role = "rl-busb";
    const { w, env, jobId, installId, fast, redline, control, config } =
      await registeredCreate(role);
    await fast(jobId);
    const host = (await config(installId)).APP_HOST;
    const target = "0.504.0";
    const now = w.clock.t;
    const binding = {
      installId,
      slug: role,
      generation: 1,
      topology: "shared",
    };
    w.db
      .prepare(
        "INSERT OR IGNORE INTO platform_state (key,value,updated_at) VALUES (?,1,1)",
      )
      .run("platform_verified:" + target);
    w.db
      .prepare(
        "INSERT INTO staging_fixture_sets(environment,target,published_target,revision,bindings,updated_at) VALUES ('staging',?,?,1,?,?)",
      )
      .run(target, target, JSON.stringify({ [role]: binding }), now);
    w.db
      .prepare(
        "UPDATE staging_fixtures SET lease_id='suite-815-3',expires_at=?,verified_version=? WHERE install_id=?",
      )
      .run(now + 60000, target, installId);
    w.db
      .prepare(
        "INSERT INTO staging_fixture_leases(lease_id,install_id,generation,run_id,purpose,created_at,expires_at) VALUES ('suite-815-3',?,1,'815-3','nightly',?,?)",
      )
      .run(installId, now, now + 60000);
    const transition = async (
      kind: "suspend" | "resume",
      requestId: string,
      reason = "red-line hosted bus (#1954)",
      ok = true,
    ) => {
      const id = seedJob(w, {
        kind,
        actor: "oidc",
        actorKey: REDLINE_ACTOR,
        installId,
        signupId: jobId,
        requestId,
        args: kind === "suspend" ? { reason } : {},
      });
      await runManage(
        w.ctx,
        event(id),
        stepRunner(w.clock, {
          twice: scenario === "replay" && kind === "resume" && ok,
        }).step,
      ).catch((error) => {
        if (ok) throw error;
      });
      expect(w.job(id)?.status).toBe(ok ? "done" : "failed");
      return id;
    };
    await transition("suspend", "rl815-2-busb-suspend", undefined, false);
    expect(redline.run).not.toHaveBeenCalled();
    const paused = await transition("suspend", "rl815-3-busb-suspend");
    expect(w.status(installId)).toMatchObject({
      state: "suspended",
      serving_mode: "paused",
      suspend_reason: "red-line hosted bus (#1954)",
    });
    expect(await env.HOSTS.get(host)).toBe("paused:shared:" + installId);
    expect(redline.run).toHaveBeenCalledWith(
      expect.anything(),
      "oa:close-sockets",
      expect.any(Number),
    );
    await transition("resume", "rl815-2-busb-resume", undefined, false);
    expect(redline.run).toHaveBeenCalledTimes(1);
    if (scenario === "recovery") {
      w.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(paused);
      w.db
        .prepare(
          "UPDATE staging_fixture_leases SET released_at=? WHERE install_id=?",
        )
        .run(now, installId);
      await transition(
        "resume",
        "resume-" + "0".repeat(26) + "-815-4",
        undefined,
        false,
      );
      await transition(
        "resume",
        "resume-" + paused + "-815-4-7",
        undefined,
        false,
      );
      await transition("resume", "resume-" + paused + "-815-4");
    } else if (scenario === "publish hold" || scenario === "publish error") {
      const put = env.HOSTS.put.bind(env.HOSTS);
      vi.spyOn(env.HOSTS, "put").mockImplementation(
        async (key, value, opts) => {
          await put(key, value, opts);
          if (key === host && value === "shared:" + installId) {
            if (scenario === "publish error")
              throw new Error("failed after write");
            w.db
              .prepare(
                "UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?",
              )
              .run(installId);
          }
        },
      );
      await transition("resume", "rl815-3-busb-resume", undefined, false);
      expect(w.status(installId)).toMatchObject({
        state: "suspended",
        serving_mode: "paused",
      });
      expect(await env.HOSTS.get(host)).toBe("paused:shared:" + installId);
      expect(w.signin(installId)?.disabled).toBe(true);
      return;
    } else if (scenario === "late hold") {
      redline.run.mockImplementationOnce(async () => {
        w.db
          .prepare(
            "UPDATE staging_fixtures SET operator_hold=1 WHERE install_id=?",
          )
          .run(installId);
      });
      await transition("resume", "rl815-3-busb-resume", undefined, false);
      expect(w.status(installId)).toMatchObject({
        state: "suspended",
        serving_mode: "paused",
      });
      expect(await env.HOSTS.get(host)).toBe("paused:shared:" + installId);
      return;
    } else await transition("resume", "rl815-3-busb-resume");
    expect(redline.run).toHaveBeenCalledWith(
      expect.anything(),
      "oa:resume",
      expect.any(Number),
    );
    expect(control.run).not.toHaveBeenCalled();
    expect(
      redline.run.mock.calls.filter((call) => call.at(1) === "oa:resume"),
    ).toHaveLength(1);
    expect(await env.HOSTS.get(host)).toBe("shared:" + installId);
    expect(w.signin(installId)).toMatchObject({ installId });
    expect(w.signin(installId)?.disabled).toBeUndefined();
    expect(w.status(installId)).toMatchObject({
      state: "active",
      serving_mode: "serving",
      suspended_at: null,
      suspend_reason: null,
    });
    expect((await config(installId)).APP_HOST).toBe(host);
  },
);

it.each(["proof", "hold", "late hold", "mint", "published", "target"])(
  "keeps a shared replacement proof revoke-only (%s)",
  async (scenario) => {
    const role = "rl-busa";
    const { w, fast, jobId, installId, config, env } = await registeredCreate(
      role,
      {},
      undefined,
      2,
    );
    await fast(jobId);
    const old = (await config(installId)).TEST_HOOK_KEY;
    const target = "0.504.0";
    w.db
      .prepare(
        "INSERT OR IGNORE INTO platform_state (key,value,updated_at) VALUES (?,1,1)",
      )
      .run("platform_verified:" + target);
    w.db
      .prepare(
        "INSERT INTO staging_fixture_sets(environment,target,published_target,revision,bindings,updated_at) VALUES ('staging',?,?,1,?,1)",
      )
      .run(
        scenario === "target" ? "0.505.0" : target,
        target,
        JSON.stringify({
          [role]: {
            installId: scenario === "published" ? installId : "i123456abcde",
          },
        }),
      );
    w.db
      .prepare(`INSERT INTO staging_fixtures
 (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,role,generation,lease_id,expires_at,created_at,updated_at,repair,operator_hold,migration_held)
 VALUES ('staging','i123456abcde','previous',?,?,'create','redline','dedicated','retained',?,1,'old',0,1,1,'replace',?,1)`)
      .run(role, REDLINE_ACTOR, role, Number(scenario === "hold"));
    const id = seedJob(w, {
      kind: "redline_creds",
      actor: "oidc",
      actorKey: REDLINE_ACTOR,
      installId,
      signupId: jobId,
      requestId: "fixture-proof-" + installId + "-2-0_504_0",
      args:
        scenario === "mint"
          ? { revoke: false, recipientKey: "A".repeat(43) }
          : { revoke: true },
    });
    const paths: string[] = [];
    env.REDLINE_APP = {
      forTenant: async () => ({
        fetch: async (req: Request) => {
          const { origin, pathname } = new URL(req.url);
          paths.push(req.method + " " + pathname);
          if (pathname === "/__test/session") {
            const input = await req.json<{ email?: string }>();
            if (!input.email)
              return Response.json(
                { error: { details: { reason: "bad_input" } } },
                { status: 404 },
              );
            return Response.json({ cookie: "fake" });
          }
          if (req.method !== "GET") throw new Error("unexpected mutation");
          if (pathname === "/api/v1/me")
            return Response.json({
              user: { role: "admin", email: "redline-admin@oa-redline-a.fyi" },
              instance: {
                appUrl: origin,
                hosted: true,
                tier: "team",
                features: ["spaces", "bus"],
              },
            });
          return Response.json([]);
        },
      }),
    };
    let held = false;
    const runner = stepRunner(w.clock, {
      onStep(name) {
        if (name === "revoke" && scenario === "late hold") {
          held = true;
          w.db
            .prepare(
              "UPDATE staging_fixtures SET operator_hold=1 WHERE install_id='i123456abcde'",
            )
            .run();
        }
      },
    });
    await runManage(w.ctx, event(id), runner.step).catch((error) => {
      if (scenario === "proof") throw error;
    });
    expect(held).toBe(scenario === "late hold");
    expect(w.job(id)?.sealed).toBeNull();
    if (scenario === "proof") {
      expect(w.job(id)?.status).toBe("done");
      expect(paths).toContain("GET /api/v1/bus/agents");
      expect(paths).toContain("GET /api/v1/bus/machines");
      expect((await config(installId)).TEST_HOOK_KEY).not.toBe(old);
    } else {
      expect(w.job(id)?.status).toBe("failed");
      expect(paths).toEqual([]);
      expect((await config(installId)).TEST_HOOK_KEY).toBe(old);
    }
  },
);

describe("shared custom subdomains (cloud #1090)", () => {
  const STAGING_ZONE_ID = "11111111111111111111111111111111";

  function seedVerifiedEvidence(
    w: Awaited<ReturnType<typeof setup>>["w"],
    installId: string,
    hostname: string,
    opts: {
      cfStatus?: string;
      sslStatus?: string;
      txt?: string[] | null;
      chId?: string;
    } = {},
  ) {
    const chId = opts.chId ?? `ch_${hostname.replace(/[^a-z0-9]/g, "_")}`;
    let zoneMap = w.fake.customHostnames.get(STAGING_ZONE_ID);
    if (!zoneMap) {
      zoneMap = new Map();
      w.fake.customHostnames.set(STAGING_ZONE_ID, zoneMap);
    }
    zoneMap.set(chId, {
      id: chId,
      hostname,
      status: opts.cfStatus ?? "active",
      ssl: { status: opts.sslStatus ?? "active" },
    });
    const txtName = customDomainVerifyName(hostname);
    if (opts.txt === null) {
      w.fake.dnsTxt.delete(txtName);
    } else {
      w.fake.dnsTxt.set(
        txtName,
        opts.txt ?? [customDomainVerifyValue(installId, "staging")],
      );
    }
    return chId;
  }

  it("enforces CUSTOM_DOMAINS_DEPLOY rollout gate and server-side CF Custom Hostname + SSL + _oa-verify TXT evidence (Finding 1)", async () => {
    const { w, env, active, control } = await setup();
    const id = await active("finqore");
    const other = await active("rival");
    const customHost = "artifacts.finqore.com";
    const defaultHost = "finqore.open-artifacts-staging.app";

    // (a) Default-off gate: unset or "off" refuses in ManageInstall and setSharedCustomDomain before touching D1/KV.
    seedVerifiedEvidence(w, id, customHost);
    for (const gate of [undefined, "", "off", "1"]) {
      env.CUSTOM_DOMAINS_DEPLOY = gate;
      await expect(
        setSharedCustomDomain(w.ctx, id, customHost),
      ).rejects.toThrow(/invalid_state/);
      const gateJob = seedJob(w, {
        kind: "update",
        installId: id,
        args: {
          action: CUSTOM_DOMAIN_ACTION,
          customHost,
          reason: "Try while rollout gate off",
        },
        actor: "admin",
      });
      await expect(
        runManage(w.ctx, event(gateJob), stepRunner(w.clock).step),
      ).rejects.toThrow(/invalid_state/);
      expect(w.job(gateJob)?.status).toBe("failed");
      expect(w.install(id)?.app_host).toBe(defaultHost);
      expect(await env.HOSTS.get(customHost)).toBeNull();
    }

    // Turn gate ON.
    env.CUSTOM_DOMAINS_DEPLOY = "on";

    // (b) Missing CF Custom Hostname -> refused.
    w.fake.customHostnames.clear();
    await expect(setSharedCustomDomain(w.ctx, id, customHost)).rejects.toThrow(
      /invalid_state/,
    );
    expect(w.install(id)?.app_host).toBe(defaultHost);

    // (c) Pending CF Custom Hostname -> refused.
    seedVerifiedEvidence(w, id, customHost, {
      cfStatus: "pending",
      sslStatus: "active",
    });
    await expect(setSharedCustomDomain(w.ctx, id, customHost)).rejects.toThrow(
      /invalid_state/,
    );
    expect(w.install(id)?.app_host).toBe(defaultHost);

    // (d) Active CF Custom Hostname but pending SSL -> refused.
    seedVerifiedEvidence(w, id, customHost, {
      cfStatus: "active",
      sslStatus: "pending_validation",
    });
    await expect(setSharedCustomDomain(w.ctx, id, customHost)).rejects.toThrow(
      /invalid_state/,
    );
    expect(w.install(id)?.app_host).toBe(defaultHost);

    // (e) Missing, wrong-install, or wrong-env _oa-verify TXT -> refused.
    for (const badTxt of [
      null,
      [],
      [customDomainVerifyValue(other, "staging")],
      [customDomainVerifyValue(id, "prod")],
      [
        customDomainVerifyValue(id, "staging"),
        customDomainVerifyValue(other, "staging"),
      ],
    ]) {
      seedVerifiedEvidence(w, id, customHost, {
        cfStatus: "active",
        sslStatus: "active",
        txt: badTxt,
      });
      await expect(
        setSharedCustomDomain(w.ctx, id, customHost),
      ).rejects.toThrow(/invalid_state/);
      expect(w.install(id)?.app_host).toBe(defaultHost);
      expect(await env.HOSTS.get(customHost)).toBeNull();
    }

    // (f) Enabled + active CF hostname + active SSL + matching _oa-verify TXT -> succeeds!
    seedVerifiedEvidence(w, id, customHost);
    const res = await setSharedCustomDomain(w.ctx, id, customHost);
    expect(res).toEqual({ appHost: customHost, previousAppHost: defaultHost });
    expect(w.install(id)?.app_host).toBe(customHost);
    expect(control.cutSessions).toHaveBeenCalledWith(id);
  });

  it("guards EVERY statement in the D1 batch against concurrent sealed mutation on both bind and unbind (Finding 3)", async () => {
    const { w, env, active } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id = await active("finqore");
    const customHost = "artifacts.finqore.com";
    const defaultHost = "finqore.open-artifacts-staging.app";
    seedVerifiedEvidence(w, id, customHost);

    const hostsFor = () =>
      w
        .all<{ host: string }>(
          "SELECT host FROM hosts WHERE install_id=? ORDER BY host",
          id,
        )
        .map((r) => r.host);
    const claimFor = () =>
      w.get<{ host: string; state: string }>(
        "SELECT host, state FROM custom_domain_claims WHERE install_id=?",
        id,
      );

    // Calling commitCustomDomainDb directly without a 'binding' claim refuses cleanly.
    const hostsBeforeSetup = hostsFor();
    await expect(commitCustomDomainDb(w.ctx, id, customHost)).rejects.toThrow(
      /invalid_state/,
    );
    expect(hostsFor()).toEqual(hostsBeforeSetup);
    expect(claimFor()).toBeUndefined();

    // Run Step 1 so the durable 'binding' claim exists before Step 2 commits.
    await setupCustomDomainProvider(w.ctx, id, customHost);
    expect(claimFor()).toEqual({ host: customHost, state: "binding" });

    // Race on BIND Step 2: mutate shared_workspaces.sealed right before commitCustomDomainDb's db.batch executes.
    const origBatch = env.PLATFORM_DB.batch.bind(env.PLATFORM_DB);
    let racedBind = false;
    env.PLATFORM_DB.batch = (async (stmts) => {
      if (!racedBind) {
        racedBind = true;
        w.db
          .prepare(
            "UPDATE shared_workspaces SET sealed=sealed||'race' WHERE install_id=?",
          )
          .run(id);
      }
      return origBatch(stmts);
    }) as typeof env.PLATFORM_DB.batch;

    const bindSealedBefore = w.get<{ sealed: string }>(
      "SELECT sealed FROM shared_workspaces WHERE install_id=?",
      id,
    )?.sealed;
    await expect(commitCustomDomainDb(w.ctx, id, customHost)).rejects.toThrow(
      /invalid_state/,
    );
    expect(racedBind).toBe(true);
    // installs.app_host and sealed untouched; durable 'binding' claim preserved (NOT flipped to 'active')!
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect(claimFor()).toEqual({ host: customHost, state: "binding" });
    expect(
      w.get<{ sealed: string }>(
        "SELECT sealed FROM shared_workspaces WHERE install_id=?",
        id,
      )?.sealed,
    ).toBe(`${bindSealedBefore}race`);

    // Restore valid sealed value and perform a real bind.
    if (typeof bindSealedBefore !== "string")
      throw new Error("expected sealed");
    w.db
      .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
      .run(bindSealedBefore, id);
    env.PLATFORM_DB.batch = origBatch;
    await setSharedCustomDomain(w.ctx, id, customHost);
    expect(w.install(id)?.app_host).toBe(customHost);
    expect(claimFor()).toEqual({ host: customHost, state: "active" });
    const boundHosts = hostsFor();
    expect(boundHosts).toContain(customHost);
    expect(boundHosts).toContain(defaultHost);

    // Race on UNBIND: mutate shared_workspaces.sealed right before db.batch executes.
    let racedUnbind = false;
    const unbindSealedBefore = w.get<{ sealed: string }>(
      "SELECT sealed FROM shared_workspaces WHERE install_id=?",
      id,
    )?.sealed;
    env.PLATFORM_DB.batch = (async (stmts) => {
      if (!racedUnbind) {
        racedUnbind = true;
        w.db
          .prepare(
            "UPDATE shared_workspaces SET sealed=sealed||'race2' WHERE install_id=?",
          )
          .run(id);
      }
      return origBatch(stmts);
    }) as typeof env.PLATFORM_DB.batch;

    await expect(setSharedCustomDomain(w.ctx, id, null)).rejects.toThrow(
      /invalid_state/,
    );
    expect(racedUnbind).toBe(true);
    // Zero stale host deletions or claim state flips; original host set, active claim, and installs.app_host preserved!
    expect(hostsFor()).toEqual(boundHosts);
    expect(w.install(id)?.app_host).toBe(customHost);
    expect(claimFor()).toEqual({ host: customHost, state: "active" });
    expect(
      w.get<{ sealed: string }>(
        "SELECT sealed FROM shared_workspaces WHERE install_id=?",
        id,
      )?.sealed,
    ).toBe(`${unbindSealedBefore}race2`);
  });

  it("resumes cutSessions before publish and retries stale KV deletion with readback verification (Finding 4)", async () => {
    const { w, env, active, control } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id = await active("finqore");
    const customHost = "artifacts.finqore.com";
    const defaultHost = "finqore.open-artifacts-staging.app";
    seedVerifiedEvidence(w, id, customHost);

    // Fault injection 1: cutSessions fails transiently on attempt 1 during bind.
    // Must retry cutSessions BEFORE publishing new HOSTS/registry entries.
    const events: string[] = [];
    let cutCalls = 0;
    control.cutSessions.mockImplementation(async () => {
      cutCalls++;
      events.push(`cut:${cutCalls}`);
      if (cutCalls === 1) throw new Error("transient cutSessions failure");
    });
    const origHostsPut = env.HOSTS.put.bind(env.HOSTS);
    env.HOSTS.put = (async (k: string, v: string) => {
      if (k === customHost) events.push("publish:hosts");
      return origHostsPut(k, v);
    }) as typeof env.HOSTS.put;

    const bindJob = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost,
        reason: "Bind with transient cutSessions fault",
      },
      actor: "admin",
    });
    await runManage(w.ctx, event(bindJob), stepRunner(w.clock).step);
    expect(w.job(bindJob)?.status).toBe("done");
    expect(cutCalls).toBe(2);
    expect(events.indexOf("cut:2")).toBeGreaterThan(-1);
    expect(events.indexOf("publish:hosts")).toBeGreaterThan(
      events.indexOf("cut:2"),
    );
    expect(await env.HOSTS.get(customHost)).not.toBeNull();

    // Fault injection 2: on unbind, HOSTS.delete(customHost) fails transiently on attempt 1,
    // then succeeds on attempt 2, and readback confirms HOSTS.get(customHost) === null.
    control.cutSessions.mockImplementation(async () => {});
    let delCalls = 0;
    let staleReadbackOnce = true;
    const origHostsDelete = env.HOSTS.delete.bind(env.HOSTS);
    const origHostsGet = env.HOSTS.get.bind(env.HOSTS);
    env.HOSTS.delete = (async (k: string) => {
      if (k === customHost) {
        delCalls++;
        if (delCalls === 1) throw new Error("transient KV delete error");
        if (delCalls === 2 && staleReadbackOnce) {
          // Simulate eventual-consistency / dropped delete where readback still sees old value!
          staleReadbackOnce = false;
          return;
        }
      }
      return origHostsDelete(k);
    }) as typeof env.HOSTS.delete;
    env.HOSTS.get = origHostsGet;

    const unbindJob = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Unbind with transient KV delete and stale readback fault",
      },
      actor: "admin",
    });
    await runManage(w.ctx, event(unbindJob), stepRunner(w.clock).step);
    expect(w.job(unbindJob)?.status).toBe("done");
    expect(delCalls).toBe(3);
    expect(await env.HOSTS.get(customHost)).toBeNull();
    expect(w.install(id)?.app_host).toBe(defaultHost);
  });

  it("refuses direct customA -> customB replacement and makes purge provider cleanup retryable + reusable (Finding 5)", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id1 = await active("finqore");
    const customA = "artifacts.finqore.com";
    const customB = "docs.finqore.com";
    const chId = seedVerifiedEvidence(w, id1, customA);
    seedVerifiedEvidence(w, id1, customB);

    // Add customA to Turnstile widget so purge must remove it too.
    for (const widget of w.fake.turnstile.values()) {
      widget.domains.push(customA);
    }

    await manage(
      id1,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: customA,
        reason: "Bind customA",
      },
      "admin",
    );
    expect(w.install(id1)?.app_host).toBe(customA);

    // Direct customA -> customB replacement MUST be refused without mutating D1 or KV.
    await expect(setSharedCustomDomain(w.ctx, id1, customB)).rejects.toThrow(
      /invalid_state/,
    );
    const replaceJob = seedJob(w, {
      kind: "update",
      installId: id1,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: customB,
        reason: "Attempt direct customA -> customB replacement",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(replaceJob), stepRunner(w.clock).step),
    ).rejects.toThrow(/invalid_state/);
    expect(w.install(id1)?.app_host).toBe(customA);
    expect(await env.HOSTS.get(customB)).toBeNull();

    // Soft-delete install 1.
    await manage(id1, "delete", { reason: "retire install" });
    w.clock.t += 8 * 86_400_000;

    // Inject 503 on CF Custom Hostname DELETE (all 3 retries inside cfClient fail -> 503 throws).
    w.fake.inject(
      (method, path) =>
        method === "DELETE" &&
        path === `/zones/${STAGING_ZONE_ID}/custom_hostnames/${chId}`,
      { status: 503, message: "service unavailable", times: 3 },
    );

    // Attempt 1 of purgeShared MUST throw and preserve installs.app_host & hosts reservation!
    await expect(purgeShared(w.ctx, id1, "test")).rejects.toThrow(/503/);
    expect(w.install(id1)?.state).toBe("deleting");
    expect(w.install(id1)?.app_host).toBe(customA);
    expect(
      w.get<{ install_id: string }>(
        "SELECT install_id FROM hosts WHERE host=?",
        customA,
      )?.install_id,
    ).toBe(id1);

    // Attempt 2: CF Custom Hostname DELETE now succeeds (200) -> purge finishes and releases customA!
    expect(await purgeShared(w.ctx, id1, "test")).toBe(true);
    expect(w.install(id1)?.state).toBe("deleted");
    expect(w.install(id1)?.app_host).toBe(`${customA}~${id1}`);
    expect(
      w.get("SELECT install_id FROM hosts WHERE host=?", customA),
    ).toBeUndefined();
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chId) ?? false,
    ).toBe(false);
    for (const widget of w.fake.turnstile.values()) {
      expect(widget.domains).not.toContain(customA);
    }

    // Subsequent install 2 can cleanly bind & activate the exact same customA hostname!
    const id2 = await active("finqore-v2");
    seedVerifiedEvidence(w, id2, customA, { chId: "ch_reuse_2" });
    await manage(
      id2,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: customA,
        reason: "Reuse customA on new workspace",
      },
      "admin",
    );
    expect(w.install(id2)?.app_host).toBe(customA);
    expect(parseHostsValue(await env.HOSTS.get(customA))?.installId).toBe(id2);
  });

  it("binds, refreshes without slug drift, suspends/resumes all three hosts, unbinds, blocks hijack, and purges cleanly", async () => {
    const { w, env, active, config, manage, control } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id = await active("finqore");
    const other = await active("rival");
    const customHost = "artifacts.finqore.com";
    const defaultHost = "finqore.open-artifacts-staging.app";
    const contentHost = "finqore.open-artifacts-staging.page";
    seedVerifiedEvidence(w, id, customHost);

    // 1. Bind custom subdomain via ManageInstall update job.
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost,
        reason: "Enable FinQore custom subdomain",
      },
      "token",
    );
    expect(w.install(id)?.app_host).toBe(customHost);
    expect((await config(id)).APP_HOST).toBe(customHost);
    expect(control.cutSessions).toHaveBeenCalledWith(id);
    expect(await env.HOSTS.get(customHost)).toBe(
      formatHostsValue({
        id,
        topology: "shared",
        mode: "serving",
        appHost: customHost,
        slug: "finqore",
      }),
    );
    expect(await env.HOSTS.get(contentHost)).toBe(
      formatHostsValue({
        id,
        topology: "shared",
        mode: "serving",
        appHost: customHost,
        slug: "finqore",
      }),
    );
    expect(await env.HOSTS.get(defaultHost)).toBe(
      formatHostsRedirect({ id, redirectTo: customHost }),
    );
    expect(
      JSON.parse((await env.BROKER_REGISTRY.get(registryKey(id))) ?? "{}")
        .origin,
    ).toBe(`https://${customHost}`);
    expect(
      JSON.parse((await env.DIRECTORY_REGISTRY.get(registryKey(id))) ?? "{}")
        .origin,
    ).toBe(`https://${customHost}`);

    // 2. Anti-hijack: another install trying to claim artifacts.finqore.com fails.
    const hijackJob = seedJob(w, {
      kind: "update",
      installId: other,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost,
        reason: "Attempted hijack of FinQore subdomain",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(hijackJob), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.install(other)?.app_host).toBe("rival.open-artifacts-staging.app");

    // 3. refreshShared keeps canonical slug="finqore" and custom HOSTS/redirect.
    const byokBeforeCustom = (await config(id)).BYOK_ENCRYPTION_KEY;
    expect(byokBeforeCustom).toMatch(/^[A-Za-z0-9_-]{64}$/);
    const settings = JSON.parse(w.install(id)?.vars as string);
    await refreshShared(w.ctx, id, {
      ...settings,
      AUTH_DOMAINS: "finqore.com",
    });
    expect((await config(id)).APP_HOST).toBe(customHost);
    expect((await config(id)).BYOK_ENCRYPTION_KEY).toBe(byokBeforeCustom);
    expect(await env.HOSTS.get(defaultHost)).toBe(
      formatHostsRedirect({ id, redirectTo: customHost }),
    );

    // 4. Suspend pauses customHost, contentHost, AND defaultHost (no 308 while paused).
    await manage(id, "suspend", { reason: "maintenance" });
    expect(parseHostsValue(await env.HOSTS.get(customHost))?.mode).toBe(
      "paused",
    );
    expect(parseHostsValue(await env.HOSTS.get(contentHost))?.mode).toBe(
      "paused",
    );
    expect(parseHostsValue(await env.HOSTS.get(defaultHost))?.mode).toBe(
      "paused",
    );

    // 5. Resume restores serving JSON on customHost & contentHost and 308 redirect on defaultHost.
    await manage(id, "resume");
    expect(await env.HOSTS.get(customHost)).toBe(
      formatHostsValue({
        id,
        topology: "shared",
        mode: "serving",
        appHost: customHost,
        slug: "finqore",
      }),
    );
    expect(await env.HOSTS.get(contentHost)).toBe(
      formatHostsValue({
        id,
        topology: "shared",
        mode: "serving",
        appHost: customHost,
        slug: "finqore",
      }),
    );
    expect(await env.HOSTS.get(defaultHost)).toBe(
      formatHostsRedirect({ id, redirectTo: customHost }),
    );

    // 6. Unbind restores defaultHost across sealed config, D1, registries, and HOSTS KV.
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Roll back FinQore custom subdomain",
      },
      "admin",
    );
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect((await config(id)).APP_HOST).toBe(defaultHost);
    expect(await env.HOSTS.get(customHost)).toBeNull();
    expect(await env.HOSTS.get(defaultHost)).toBe(
      hostsValue(id, "serving", "shared"),
    );
    expect(await env.HOSTS.get(contentHost)).toBe(
      hostsValue(id, "serving", "shared"),
    );
    expect(
      JSON.parse((await env.BROKER_REGISTRY.get(registryKey(id))) ?? "{}")
        .origin,
    ).toBe(`https://${defaultHost}`);

    // 7. Re-bind, then soft-delete + purge: deletes all three HOSTS KV keys cleanly and releases customHost.
    seedVerifiedEvidence(w, id, customHost);
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost,
        reason: "Re-enable custom subdomain before delete",
      },
      "admin",
    );
    await manage(id, "delete", { reason: "test delete" });
    expect(parseHostsValue(await env.HOSTS.get(customHost))?.mode).toBe(
      "closed",
    );
    expect(parseHostsValue(await env.HOSTS.get(defaultHost))?.mode).toBe(
      "closed",
    );
    w.clock.t += 8 * 86_400_000;
    await manage(id, "purge", { skipDirectoryRevoke: "test" });
    expect(await env.HOSTS.get(customHost)).toBeNull();
    expect(await env.HOSTS.get(contentHost)).toBeNull();
    expect(await env.HOSTS.get(defaultHost)).toBeNull();
    expect(w.install(id)?.app_host).toBe(`${customHost}~${id}`);
  });

  it("owns Turnstile + CF Custom Hostname lifecycle inside ManageInstall without CLI side effects and preserves hosts reservation until cleanup succeeds (R2 Finding 1)", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id = await active("finqore");
    const customHost = "artifacts.finqore.com";
    const defaultHost = "finqore.open-artifacts-staging.app";
    const chId = seedVerifiedEvidence(w, id, customHost);

    const widgetDomains = () =>
      [...w.fake.turnstile.values()].flatMap((widget) => widget.domains);
    const hostsFor = () =>
      w
        .all<{ host: string }>(
          "SELECT host FROM hosts WHERE install_id=? ORDER BY host",
          id,
        )
        .map((r) => r.host);

    // Pre-condition: Turnstile widget does NOT contain customHost.
    expect(widgetDomains()).not.toContain(customHost);

    // 1. Direct ManageInstall bind (admin/API/MCP path, zero CLI calls):
    //    must add customHost to Turnstile widget AND update D1/KV/registries.
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost,
        reason: "Direct managed bind without CLI",
      },
      "admin",
    );
    expect(widgetDomains()).toContain(customHost);
    expect(w.install(id)?.app_host).toBe(customHost);
    expect(hostsFor()).toContain(customHost);
    expect(await env.HOSTS.get(customHost)).not.toBeNull();
    expect(
      JSON.parse((await env.BROKER_REGISTRY.get(registryKey(id))) ?? "{}")
        .origin,
    ).toBe(`https://${customHost}`);

    // 2. Inject persistent 503 on CF Custom Hostname DELETE during unbind:
    //    unbind fails and MUST keep customHost reserved in D1 `hosts`!
    let failChDelete = true;
    const origFetch = w.ctx.io.fetch;
    w.ctx.io.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        failChDelete &&
        method === "DELETE" &&
        url.includes(`/zones/${STAGING_ZONE_ID}/custom_hostnames/${chId}`)
      ) {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 503, message: "service unavailable" }],
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;
    const failedUnbind = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Unbind while CF Custom Hostname delete is failing",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(failedUnbind), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.job(failedUnbind)?.status).toBe("failed");
    // Reservation in D1 `hosts` MUST remain intact while CF Custom Hostname still exists!
    expect(hostsFor()).toContain(customHost);
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chId) ?? false,
    ).toBe(true);

    // 3. Clear fault and run fresh ManageInstall unbind:
    //    MUST clean Turnstile, CF Custom Hostname, HOSTS KV, and release D1 `hosts` reservation!
    failChDelete = false;
    w.ctx.io.fetch = origFetch;
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Retry direct managed unbind",
      },
      "admin",
    );
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect(await env.HOSTS.get(customHost)).toBeNull();
    expect(widgetDomains()).not.toContain(customHost);
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chId) ?? false,
    ).toBe(false);
    expect(hostsFor()).not.toContain(customHost);

    // 4. Clean no-op unbind when already on defaultHost with zero pending claims:
    //    must NOT emit a duplicate custom_domain.unbind audit row!
    const unbindAuditsBeforeNoop = w.all<{ action: string }>(
      "SELECT action FROM hosted_audit WHERE install_id=? AND action='custom_domain.unbind'",
      id,
    );
    expect(unbindAuditsBeforeNoop).toHaveLength(1);
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Idempotent unbind when already on default",
      },
      "admin",
    );
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect(
      w.all<{ action: string }>(
        "SELECT action FROM hosted_audit WHERE install_id=? AND action='custom_domain.unbind'",
        id,
      ),
    ).toHaveLength(1);
  });

  it("recovers pending custom host across fresh job IDs after unbind retry exhaustion and blocks competing binds until cleaned (R2 Finding 2)", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id = await active("finqore");
    const customA = "artifacts.finqore.com";
    const customB = "docs.finqore.com";
    const defaultHost = "finqore.open-artifacts-staging.app";
    const chId = seedVerifiedEvidence(w, id, customA);
    seedVerifiedEvidence(w, id, customB);

    const widgetDomains = () =>
      [...w.fake.turnstile.values()].flatMap((widget) => widget.domains);
    const hostsFor = () =>
      w
        .all<{ host: string }>(
          "SELECT host FROM hosts WHERE install_id=? ORDER BY host",
          id,
        )
        .map((r) => r.host);

    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: customA,
        reason: "Bind customA before exhausted unbind test",
      },
      "admin",
    );
    expect(w.install(id)?.app_host).toBe(customA);
    expect(widgetDomains()).toContain(customA);

    // Force HOSTS.delete(customA) to fail throughout Job #1 so every retry in
    // custom_domain_cleanup_stale exhausts AFTER custom_domain_db committed defaultHost.
    const origHostsDelete = env.HOSTS.delete.bind(env.HOSTS);
    env.HOSTS.delete = (async (k: string) => {
      if (k === customA) throw new Error("persistent KV outage");
      return origHostsDelete(k);
    }) as typeof env.HOSTS.delete;

    const job1 = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Unbind job 1 exhausts retries on KV delete",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(job1), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.job(job1)?.status).toBe("failed");

    // D1 installs.app_host is back on defaultHost, BUT customA is STILL durably
    // reserved in `hosts` and still serving in HOSTS KV + Turnstile + CF!
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect(hostsFor()).toContain(customA);
    expect(await env.HOSTS.get(customA)).not.toBeNull();
    expect(widgetDomains()).toContain(customA);
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chId) ?? false,
    ).toBe(true);

    // Binding a different custom domain customB MUST be refused while customA cleanup is pending!
    const competingBind = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: customB,
        reason: "Attempt bind while prior unbind cleanup is still pending",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(competingBind), stepRunner(w.clock).step),
    ).rejects.toThrow(/invalid_state/);
    expect(w.job(competingBind)?.status).toBe("failed");
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect(await env.HOSTS.get(customB)).toBeNull();

    // Restore HOSTS.delete and submit a BRAND-NEW unbind Job #2:
    // MUST discover customA from D1 `hosts`, delete HOSTS KV + verify null,
    // remove Turnstile + delete CF Custom Hostname, and release D1 `hosts`!
    env.HOSTS.delete = origHostsDelete;
    const job2 = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Fresh recovery unbind job 2 finishes pending cleanup",
      },
      actor: "admin",
    });
    await runManage(w.ctx, event(job2), stepRunner(w.clock).step);
    expect(w.job(job2)?.status).toBe("done");
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect(await env.HOSTS.get(customA)).toBeNull();
    expect(widgetDomains()).not.toContain(customA);
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chId) ?? false,
    ).toBe(false);
    expect(hostsFor()).not.toContain(customA);

    // Now that cleanup is complete, binding customB succeeds cleanly!
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: customB,
        reason: "Bind customB after pending customA cleanup finished",
      },
      "admin",
    );
    expect(w.install(id)?.app_host).toBe(customB);
    expect(widgetDomains()).toContain(customB);
  });

  it("serializes concurrent Turnstile widget updates across two installations with zero dropped domains (R2 Finding 3)", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const idA = await active("alpha");
    const idB = await active("beta");
    const hostA = "a.finqore.com";
    const hostB = "b.finqore.com";
    const unrelated = "unrelated.example.org";

    // Seed an unrelated domain on the widget + verified custom hostnames for A and B.
    for (const widget of w.fake.turnstile.values()) {
      widget.domains.push(unrelated);
    }
    seedVerifiedEvidence(w, idA, hostA);
    seedVerifiedEvidence(w, idB, hostB);

    // Bind install B first so B is active on hostB and present in Turnstile.
    await manage(
      idB,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: hostB,
        reason: "Bind beta before concurrent Turnstile test",
      },
      "admin",
    );
    const widgetDomains = () =>
      [...w.fake.turnstile.values()].flatMap((widget) => widget.domains);
    expect(widgetDomains()).toEqual([
      "open-artifacts-staging.app",
      unrelated,
      hostB,
    ]);

    // Pause install A mid-read-modify-write inside the D1 Turnstile lock (right
    // before its Turnstile PUT) until install B hits lock contention and waits!
    let releasePutA: () => void = () => {};
    const putABarrier = new Promise<void>((r) => {
      releasePutA = r;
    });
    let hitPutA: () => void = () => {};
    const reachedPutA = new Promise<void>((r) => {
      hitPutA = r;
    });
    let pausedOnce = false;
    let bContendedBeforePutA = false;
    let putCount = 0;

    const origFetch = w.ctx.io.fetch;
    w.ctx.io.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT" && url.includes("/challenges/widgets/")) {
        putCount++;
        if (!pausedOnce) {
          pausedOnce = true;
          hitPutA();
          await putABarrier;
        }
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const origSleep = w.ctx.io.sleep;
    w.ctx.io.sleep = async (ms: number) => {
      // Install B hit lock contention while Install A is paused before PUT.
      if (pausedOnce && !bContendedBeforePutA) {
        bContendedBeforePutA = true;
        // Verify B has NOT issued a concurrent Turnstile PUT while A holds the lock!
        expect(putCount).toBe(1);
        releasePutA();
      }
      return origSleep(ms);
    };

    const jobA = seedJob(w, {
      kind: "update",
      installId: idA,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: hostA,
        reason: "Concurrent bind for alpha",
      },
      actor: "admin",
    });
    const jobB = seedJob(w, {
      kind: "update",
      installId: idB,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Concurrent unbind for beta",
      },
      actor: "admin",
    });

    const runA = runManage(w.ctx, event(jobA), stepRunner(w.clock).step);
    await reachedPutA;
    const runB = runManage(w.ctx, event(jobB), stepRunner(w.clock).step);
    await Promise.all([runA, runB]);

    expect(bContendedBeforePutA).toBe(true);
    expect(putCount).toBe(2);
    expect(w.job(jobA)?.status).toBe("done");
    expect(w.job(jobB)?.status).toBe("done");
    expect(w.install(idA)?.app_host).toBe(hostA);
    expect(w.install(idB)?.app_host).toBe("beta.open-artifacts-staging.app");

    // Final Turnstile widget membership preserves ALL unrelated domains AND hostA,
    // with hostB cleanly removed (zero dropped domains!).
    expect(widgetDomains()).toEqual([
      "open-artifacts-staging.app",
      unrelated,
      hostA,
    ]);
    // D1 platform_locks row cleanly released.
    expect(w.all("SELECT * FROM platform_locks")).toEqual([]);
  });

  it("fences stale Turnstile widget reads past 31s lease expiry with zero stale PUTs and restarts cleanly (R3 Finding 1)", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const idA = await active("alpha");
    const idB = await active("beta");
    const hostA = "a.finqore.com";
    const hostB = "b.finqore.com";
    seedVerifiedEvidence(w, idA, hostA);
    seedVerifiedEvidence(w, idB, hostB);

    const widgetDomains = () =>
      [...w.fake.turnstile.values()].flatMap((widget) => widget.domains);
    const putPayloads: string[][] = [];
    const putSignals: (AbortSignal | null | undefined)[] = [];

    // Part 1: Exact 31s stale-read repro with maxFenceRetries: 0 -> throws
    // PlatformLockLostError and makes ZERO stale PUTs (leaving B's bind intact).
    let releaseGetA: () => void = () => {};
    const getABarrier = new Promise<void>((r) => {
      releaseGetA = r;
    });
    let hitGetA: () => void = () => {};
    const reachedGetA = new Promise<void>((r) => {
      hitGetA = r;
    });
    let pauseNextWidgetGet = true;

    const origFetch = w.ctx.io.fetch;
    w.ctx.io.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT" && url.includes("/challenges/widgets/")) {
        putSignals.push(init?.signal);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          domains?: string[];
        };
        putPayloads.push(body.domains ?? []);
      }
      const res = await origFetch(input, init);
      if (
        pauseNextWidgetGet &&
        method === "GET" &&
        /\/challenges\/widgets\/[^/?]+$/.test(url)
      ) {
        pauseNextWidgetGet = false;
        hitGetA();
        await getABarrier;
      }
      return res;
    }) as typeof fetch;

    const cfFactory = async () =>
      (await import("../../src/ops.js")).cfFor(w.ctx);

    // Holder A acquires lease at T=0 (expires_at = T+30_000), reads widget [base], pauses.
    const staleA = ensureTurnstileDomain(
      { db: env.PLATFORM_DB, io: w.ctx.io, cf: cfFactory },
      "staging",
      hostA,
      "add",
      { maxFenceRetries: 0 },
    );
    await reachedGetA;

    // Advance fake clock 31s past Holder A's 30s lease expiry.
    w.clock.t += 31_000;

    // Holder B takes over the expired lease and completes a full bind for hostB.
    await manage(
      idB,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: hostB,
        reason: "Bind beta after alpha lease expired",
      },
      "admin",
    );
    expect(widgetDomains()).toEqual(["open-artifacts-staging.app", hostB]);
    expect(putPayloads).toEqual([["open-artifacts-staging.app", hostB]]);
    expect(putSignals[0]).toBeInstanceOf(AbortSignal);

    // Resume Holder A at T+31.5s: pre-PUT fence() MUST reject with PlatformLockLostError
    // and issue ZERO stale PUT calls (hostB stays 100% intact!).
    w.clock.t += 500;
    releaseGetA();
    await expect(staleA).rejects.toThrow(PlatformLockLostError);
    expect(putPayloads).toEqual([["open-artifacts-staging.app", hostB]]);
    expect(widgetDomains()).toEqual(["open-artifacts-staging.app", hostB]);

    // Part 2: With default bounded lease-loss restart, a stale read past 31s
    // makes ZERO stale PUTs, restarts cleanly from a fresh lock + fresh GET,
    // and finishes with BOTH hostB and hostA on the widget!
    let releaseGetA2: () => void = () => {};
    const getA2Barrier = new Promise<void>((r) => {
      releaseGetA2 = r;
    });
    let hitGetA2: () => void = () => {};
    const reachedGetA2 = new Promise<void>((r) => {
      hitGetA2 = r;
    });
    pauseNextWidgetGet = true;
    hitGetA = hitGetA2;
    const origBarrier = getA2Barrier;
    // Rewire the single-shot barrier for Part 2.
    w.ctx.io.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT" && url.includes("/challenges/widgets/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          domains?: string[];
        };
        putPayloads.push(body.domains ?? []);
      }
      const res = await origFetch(input, init);
      if (
        pauseNextWidgetGet &&
        method === "GET" &&
        /\/challenges\/widgets\/[^/?]+$/.test(url)
      ) {
        pauseNextWidgetGet = false;
        hitGetA2();
        await origBarrier;
      }
      return res;
    }) as typeof fetch;

    const jobA = seedJob(w, {
      kind: "update",
      installId: idA,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: hostA,
        reason: "Bind alpha with 31s pause and automatic fenced restart",
      },
      actor: "admin",
    });
    const runA = runManage(w.ctx, event(jobA), stepRunner(w.clock).step);
    await reachedGetA2;
    w.clock.t += 31_000;
    releaseGetA2();
    await runA;

    expect(w.job(jobA)?.status).toBe("done");
    expect(w.install(idA)?.app_host).toBe(hostA);
    expect(w.install(idB)?.app_host).toBe(hostB);
    // Every PUT payload kept hostB intact; final widget has BOTH hostB and hostA!
    expect(putPayloads).toEqual([
      ["open-artifacts-staging.app", hostB],
      ["open-artifacts-staging.app", hostB, hostA],
    ]);
    expect(widgetDomains()).toEqual([
      "open-artifacts-staging.app",
      hostB,
      hostA,
    ]);
    expect(w.all("SELECT * FROM platform_locks")).toEqual([]);
  });

  it("recovers orphaned Turnstile domain via fresh unbind after D1 bind failure while preserving pre-existing widget domains (R3 Finding 2)", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id = await active("finqore");
    const customA = "artifacts.finqore.com";
    const customB = "other.finqore.com";
    const defaultHost = "finqore.open-artifacts-staging.app";
    const preexisting = "keep-me.example.org";
    const chId = seedVerifiedEvidence(w, id, customA);
    seedVerifiedEvidence(w, id, customB);
    for (const widget of w.fake.turnstile.values()) {
      widget.domains.push(preexisting);
    }

    const widgetDomains = () =>
      [...w.fake.turnstile.values()].flatMap((widget) => widget.domains);
    const claimFor = () =>
      w.get<{ host: string; state: string }>(
        "SELECT host, state FROM custom_domain_claims WHERE install_id=?",
        id,
      );

    // Abort installs.app_host update in D1 AFTER Step 1 recorded 'binding' and added Turnstile.
    w.db.exec(
      "CREATE TRIGGER abort_bind_host BEFORE UPDATE OF app_host ON installs BEGIN SELECT RAISE(ABORT, 'simulated d1 failure'); END;",
    );
    const failedBind = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: customA,
        reason: "Bind that fails in D1 after Turnstile add",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(failedBind), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(w.job(failedBind)?.status).toBe("failed");

    // installs.app_host is still defaultHost, Turnstile already has customA,
    // AND custom_domain_claims durably holds ('binding', customA)!
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect(claimFor()).toEqual({ host: customA, state: "binding" });
    expect(widgetDomains()).toEqual([
      "open-artifacts-staging.app",
      preexisting,
      customA,
    ]);

    // Competing bind for another custom domain is refused while 'binding' claim exists.
    const competing = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: customB,
        reason: "Compete while binding claim is still pending",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(competing), stepRunner(w.clock).step),
    ).rejects.toThrow(/invalid_state/);
    expect(w.job(competing)?.status).toBe("failed");

    // Remove D1 fault and submit a fresh managed unbind:
    // MUST clean customA from Turnstile + CF Custom Hostname + hosts + custom_domain_claims,
    // preserve pre-existing widget domains, and emit custom_domain.unbind audit!
    w.db.exec("DROP TRIGGER abort_bind_host;");
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Recover orphaned Turnstile domain from failed bind",
      },
      "admin",
    );
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect(claimFor()).toBeUndefined();
    expect(widgetDomains()).toEqual([
      "open-artifacts-staging.app",
      preexisting,
    ]);
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chId) ?? false,
    ).toBe(false);
    expect(
      w.get("SELECT install_id FROM hosts WHERE host=?", customA),
    ).toBeUndefined();
    expect(
      w.all<{ action: string }>(
        "SELECT action FROM hosted_audit WHERE install_id=? AND action='custom_domain.unbind'",
        id,
      ),
    ).toHaveLength(1);

    // Genuine no-op unbind afterward emits ZERO additional custom_domain.unbind audit rows!
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Genuine no-op unbind after recovery completed",
      },
      "admin",
    );
    expect(
      w.all<{ action: string }>(
        "SELECT action FROM hosted_audit WHERE install_id=? AND action='custom_domain.unbind'",
        id,
      ),
    ).toHaveLength(1);
  });

  it("does not mistake registered SITE_HOSTS in D1 hosts for pending custom APP_HOSTs across recheck, bind, unbind, and no-op unbind (R3 Finding 3)", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id = await active("finqore");
    const siteHost = "docs.finqore.com";
    const customAppHost = "artifacts.finqore.com";
    const defaultHost = "finqore.open-artifacts-staging.app";
    seedVerifiedEvidence(w, id, customAppHost);

    // Register a published site custom host in D1 `hosts` (custom_domain_claims is empty).
    w.db
      .prepare("INSERT INTO hosts (host, install_id) VALUES (?, ?)")
      .run(siteHost, id);

    // 1. Genuine no-op unbind while only SITE_HOSTS exist in `hosts`:
    //    must NOT touch siteHost and must NOT emit custom_domain.unbind!
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "No-op unbind with registered SITE_HOSTS present",
      },
      "admin",
    );
    expect(
      w.get<{ install_id: string }>(
        "SELECT install_id FROM hosts WHERE host=?",
        siteHost,
      )?.install_id,
    ).toBe(id);
    expect(
      w.all<{ action: string }>(
        "SELECT action FROM hosted_audit WHERE install_id=? AND action='custom_domain.unbind'",
        id,
      ),
    ).toHaveLength(0);

    // 2. Bind customAppHost MUST succeed (recheck and provider setup ignore SITE_HOSTS in `hosts`).
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: customAppHost,
        reason: "Bind custom APP_HOST alongside registered SITE_HOSTS",
      },
      "admin",
    );
    expect(w.install(id)?.app_host).toBe(customAppHost);
    expect(
      w.get<{ host: string; state: string }>(
        "SELECT host, state FROM custom_domain_claims WHERE install_id=?",
        id,
      ),
    ).toEqual({ host: customAppHost, state: "active" });
    expect(
      w.get<{ install_id: string }>(
        "SELECT install_id FROM hosts WHERE host=?",
        siteHost,
      )?.install_id,
    ).toBe(id);

    // 3. Unbind customAppHost cleans up ONLY customAppHost, keeping siteHost intact in D1 `hosts`!
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Unbind custom APP_HOST while preserving SITE_HOSTS",
      },
      "admin",
    );
    expect(w.install(id)?.app_host).toBe(defaultHost);
    expect(
      w.get("SELECT install_id FROM hosts WHERE host=?", customAppHost),
    ).toBeUndefined();
    expect(
      w.get("SELECT host FROM custom_domain_claims WHERE install_id=?", id),
    ).toBeUndefined();
    expect(
      w.get<{ install_id: string }>(
        "SELECT install_id FROM hosts WHERE host=?",
        siteHost,
      )?.install_id,
    ).toBe(id);
  });

  it("R4 Repro 1: pre-DNS attaching claim is ignored by Turnstile reconciliation, unbinds cleanly without touching Turnstile, and purges exact owned CF hostname after delete + 8 days", async () => {
    const { w, env, active, manage, control } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id1 = await active("finqore-one");
    const id2 = await active("finqore-two");
    const id3 = await active("finqore-three");
    const attachHost1 = "pending-one.finqore.com";
    const attachHost2 = "pending-two.finqore.com";
    const activeHost3 = "active-three.finqore.com";
    const defaultHost1 = "finqore-one.open-artifacts-staging.app";

    // Seed pending CF Custom Hostnames (no TXT!) as `attach --apply` does, and
    // record durable pre-DNS `'attaching'` claims with exact `cf_hostname_id`.
    const ch1 = seedVerifiedEvidence(w, id1, attachHost1, {
      cfStatus: "pending",
      sslStatus: "pending_validation",
      txt: null,
      chId: "ch_attaching_1",
    });
    const ch2 = seedVerifiedEvidence(w, id2, attachHost2, {
      cfStatus: "pending",
      sslStatus: "pending_validation",
      txt: null,
      chId: "ch_attaching_2",
    });
    seedVerifiedEvidence(w, id3, activeHost3, { chId: "ch_active_3" });

    w.db
      .prepare(
        "INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at) VALUES (?, ?, 'attaching', ?, ?)",
      )
      .run(id1, attachHost1, ch1, w.clock.t);
    w.db
      .prepare(
        "INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at) VALUES (?, ?, 'attaching', ?, ?)",
      )
      .run(id2, attachHost2, ch2, w.clock.t);

    const widgetDomains = () =>
      [...w.fake.turnstile.values()].flatMap((widget) => widget.domains);

    // 1. Turnstile reconciliation during id3's bind MUST ignore `'attaching'` rows!
    await manage(
      id3,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: activeHost3,
        reason: "Bind install 3 while installs 1 & 2 are attaching",
      },
      "admin",
    );
    expect(widgetDomains()).toEqual([
      "open-artifacts-staging.app",
      activeHost3,
    ]);
    expect(widgetDomains()).not.toContain(attachHost1);
    expect(widgetDomains()).not.toContain(attachHost2);

    // 2. Even if attachHost1 happened to be a pre-existing Turnstile domain,
    //    cancelling an `'attaching'` claim via managed unbind MUST NOT remove it
    //    from Turnstile, MUST NOT cut active sessions, MUST delete ch1, and MUST
    //    clear custom_domain_claims + emit custom_domain.unbind!
    for (const widget of w.fake.turnstile.values()) {
      widget.domains.push(attachHost1);
    }
    control.cutSessions.mockClear();
    await manage(
      id1,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Immediate unbind after pre-DNS attach",
      },
      "admin",
    );
    expect(w.install(id1)?.app_host).toBe(defaultHost1);
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", id1),
    ).toBeUndefined();
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(ch1) ?? false).toBe(
      false,
    );
    expect(widgetDomains()).toContain(attachHost1);
    expect(control.cutSessions).not.toHaveBeenCalledWith(id1);
    expect(
      w.all<{ action: string }>(
        "SELECT action FROM hosted_audit WHERE install_id=? AND action='custom_domain.unbind'",
        id1,
      ),
    ).toHaveLength(1);

    // 3. Soft-delete install 2 + 8 simulated days + purgeShared with the same
    //    pending `'attaching'` hostname (no TXT, default app_host):
    //    - Add attachHost2 as a pre-existing Turnstile entry to prove purge leaves Turnstile untouched.
    for (const widget of w.fake.turnstile.values()) {
      widget.domains.push(attachHost2);
    }
    await manage(id2, "delete", {
      reason: "delete install with attaching host",
    });
    w.clock.t += 8 * 86_400_000;

    //    - If CF DELETE fails (503), purgeShared MUST throw and MUST NOT return true
    //      while leaving the owned hostname behind!
    w.fake.inject(
      (method, path) =>
        method === "DELETE" &&
        path === `/zones/${STAGING_ZONE_ID}/custom_hostnames/${ch2}`,
      { status: 503, message: "service unavailable", times: 3 },
    );
    await expect(purgeShared(w.ctx, id2, "test")).rejects.toThrow(/503/);
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(ch2) ?? false).toBe(
      true,
    );
    expect(
      w.get<{ state: string }>(
        "SELECT state FROM custom_domain_claims WHERE install_id=?",
        id2,
      )?.state,
    ).toBe("attaching");

    //    - Retry succeeds: deletes exact owned ch2, clears claim, leaves Turnstile untouched, returns true!
    expect(await purgeShared(w.ctx, id2, "test")).toBe(true);
    expect(w.install(id2)?.state).toBe("deleted");
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(ch2) ?? false).toBe(
      false,
    );
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", id2),
    ).toBeUndefined();
    expect(widgetDomains()).toContain(attachHost2);
  });

  it("R4 Repro 2: managed unbind and purgeShared scope CF deletion strictly to owned cf_hostname_id and never delete a replacement CF record", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id1 = await active("scoped-unbind");
    const id2 = await active("scoped-purge");
    const host1 = "scoped-one.finqore.com";
    const host2 = "scoped-two.finqore.com";

    // 1. Managed bind pins cf_hostname_id = 'ch_owned_1'.
    seedVerifiedEvidence(w, id1, host1, { chId: "ch_owned_1" });
    await manage(
      id1,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: host1,
        reason: "Bind host1 with owned CF record",
      },
      "admin",
    );
    expect(
      w.get<{ host: string; state: string; cf_hostname_id: string | null }>(
        "SELECT host, state, cf_hostname_id FROM custom_domain_claims WHERE install_id=?",
        id1,
      ),
    ).toEqual({
      host: host1,
      state: "active",
      cf_hostname_id: "ch_owned_1",
    });

    // Replace CF Custom Hostname object with a DIFFERENT ID for the same hostname
    // (pending validation, no TXT) — exact R4 Repro 2!
    const zoneMap = w.fake.customHostnames.get(STAGING_ZONE_ID);
    zoneMap?.delete("ch_owned_1");
    seedVerifiedEvidence(w, id1, host1, {
      chId: "ch_replacement_1",
      cfStatus: "pending",
      sslStatus: "pending_validation",
      txt: null,
    });

    // Managed unbind MUST succeed (404 on ch_owned_1 treated as gone) and
    // MUST NOT delete ch_replacement_1!
    await manage(
      id1,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Unbind after external CF record replacement",
      },
      "admin",
    );
    expect(w.install(id1)?.app_host).toBe(
      "scoped-unbind.open-artifacts-staging.app",
    );
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", id1),
    ).toBeUndefined();
    expect(zoneMap?.has("ch_replacement_1")).toBe(true);

    // 2. Same protection for soft-delete + 8 days + purgeShared!
    seedVerifiedEvidence(w, id2, host2, { chId: "ch_owned_2" });
    await manage(
      id2,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: host2,
        reason: "Bind host2 before purge replacement test",
      },
      "admin",
    );
    zoneMap?.delete("ch_owned_2");
    seedVerifiedEvidence(w, id2, host2, {
      chId: "ch_replacement_2",
      cfStatus: "pending",
      sslStatus: "pending_validation",
      txt: null,
    });
    await manage(id2, "delete", { reason: "delete scoped-purge install" });
    w.clock.t += 8 * 86_400_000;

    expect(await purgeShared(w.ctx, id2, "test")).toBe(true);
    expect(w.install(id2)?.state).toBe("deleted");
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", id2),
    ).toBeUndefined();
    expect(zoneMap?.has("ch_replacement_2")).toBe(true);
  });

  it("R4 interrupted creation & ID verification: fails closed on unlinked live CF records, cleans empty attaching claims when CF is absent, and pins attaching -> active transition", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const idAmb = await active("ambiguous-inst");
    const idEmpty = await active("empty-inst");
    const idTrans = await active("transition-inst");
    const hostAmb = "ambiguous.finqore.com";
    const hostEmpty = "empty.finqore.com";
    const hostTrans = "transition.finqore.com";
    const hostOther = "other-trans.finqore.com";

    // 1. Interrupted pre-create (cf_hostname_id = NULL) while live CF has ch_mystery:
    //    BOTH managed unbind AND purgeShared MUST refuse and NEVER delete ch_mystery!
    seedVerifiedEvidence(w, idAmb, hostAmb, {
      chId: "ch_mystery",
      cfStatus: "pending",
      sslStatus: "pending_validation",
      txt: null,
    });
    w.db
      .prepare(
        "INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at) VALUES (?, ?, 'attaching', NULL, ?)",
      )
      .run(idAmb, hostAmb, w.clock.t);

    const ambUnbind = seedJob(w, {
      kind: "update",
      installId: idAmb,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Unbind ambiguous unlinked attaching claim",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(ambUnbind), stepRunner(w.clock).step),
    ).rejects.toThrow(/invalid_state/);
    expect(w.job(ambUnbind)?.status).toBe("failed");
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.has("ch_mystery")).toBe(
      true,
    );
    expect(
      w.get<{ state: string }>(
        "SELECT state FROM custom_domain_claims WHERE install_id=?",
        idAmb,
      )?.state,
    ).toBe("attaching");

    await manage(idAmb, "delete", { reason: "delete ambiguous install" });
    w.clock.t += 8 * 86_400_000;
    await expect(purgeShared(w.ctx, idAmb, "test")).rejects.toMatchObject({
      message: expect.stringMatching(/invalid_state/),
      detail: expect.stringMatching(/ambiguous CF Custom Hostname ownership/),
    });
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.has("ch_mystery")).toBe(
      true,
    );

    // 2. Interrupted pre-create (cf_hostname_id = NULL) when live CF has NO object:
    //    managed unbind AND soft-delete + 8 days + purgeShared cleanly delete
    //    the empty attaching row without touching Turnstile!
    w.db
      .prepare(
        "INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at) VALUES (?, ?, 'attaching', NULL, ?)",
      )
      .run(idEmpty, hostEmpty, w.clock.t);
    await manage(
      idEmpty,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Unbind empty attaching claim with no CF record",
      },
      "admin",
    );
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", idEmpty),
    ).toBeUndefined();

    // Same empty attaching claim (no CF record) -> soft-delete + 8 days + purgeShared returns true.
    w.db
      .prepare(
        "INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at) VALUES (?, ?, 'attaching', NULL, ?)",
      )
      .run(idEmpty, hostEmpty, w.clock.t);
    await manage(idEmpty, "delete", {
      reason: "delete empty attaching install",
    });
    w.clock.t += 8 * 86_400_000;
    expect(await purgeShared(w.ctx, idEmpty, "test")).toBe(true);
    expect(w.install(idEmpty)?.state).toBe("deleted");
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", idEmpty),
    ).toBeUndefined();

    // 3. Attaching -> active transition:
    //    - Competing bind for another host is refused while attaching exists.
    //    - Mismatched live CF hostname id is refused on bind.
    //    - Matching active CF hostname id transitions attaching -> binding -> active!
    w.db
      .prepare(
        "INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at) VALUES (?, ?, 'attaching', ?, ?)",
      )
      .run(idTrans, hostTrans, "ch_trans_owned", w.clock.t);

    seedVerifiedEvidence(w, idTrans, hostOther, { chId: "ch_other_trans" });
    await expect(
      setSharedCustomDomain(w.ctx, idTrans, hostOther),
    ).rejects.toThrow(/invalid_state/);

    seedVerifiedEvidence(w, idTrans, hostTrans, { chId: "ch_trans_wrong" });
    await expect(
      setSharedCustomDomain(w.ctx, idTrans, hostTrans),
    ).rejects.toThrow(/invalid_state/);
    expect(
      w.get<{ state: string; cf_hostname_id: string | null }>(
        "SELECT state, cf_hostname_id FROM custom_domain_claims WHERE install_id=?",
        idTrans,
      ),
    ).toEqual({ state: "attaching", cf_hostname_id: "ch_trans_owned" });

    w.fake.customHostnames.get(STAGING_ZONE_ID)?.delete("ch_trans_wrong");
    seedVerifiedEvidence(w, idTrans, hostTrans, { chId: "ch_trans_owned" });
    await manage(
      idTrans,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: hostTrans,
        reason: "Activate verified attaching claim with matching CF id",
      },
      "admin",
    );
    expect(w.install(idTrans)?.app_host).toBe(hostTrans);
    expect(
      w.get<{ host: string; state: string; cf_hostname_id: string | null }>(
        "SELECT host, state, cf_hostname_id FROM custom_domain_claims WHERE install_id=?",
        idTrans,
      ),
    ).toEqual({
      host: hostTrans,
      state: "active",
      cf_hostname_id: "ch_trans_owned",
    });
  });

  it("R5 Race 1: serialized ManageInstall attach blocks concurrent unbind/delete/purge mid-createCustomHostname, commits cf_hostname_id, and defense-in-depth rolls back any unlinked CF record", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const id = await active("r5-race1");
    const host = "r5-race1.finqore.com";

    // Deferred barrier that pauses POST /zones/.../custom_hostnames mid-flight.
    let reachedCreate!: () => void;
    const atCreate = new Promise<void>((resolve) => {
      reachedCreate = resolve;
    });
    let releaseCreate!: () => void;
    const createReleased = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const baseFetch = w.ctx.io.fetch;
    w.ctx.io.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (
        init?.method === "POST" &&
        u.includes("/custom_hostnames") &&
        !u.includes("/custom_hostnames/")
      ) {
        reachedCreate();
        await createReleased;
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    const attachJobId = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: host,
        attachOnly: true,
        reason: "Attach custom subdomain before DNS",
      },
      actor: "admin",
    });
    const attachRun = runManage(
      w.ctx,
      event(attachJobId),
      stepRunner(w.clock).step,
    );

    // Wait until ManageInstall has durably reserved 'attaching' (cf_hostname_id NULL)
    // and entered cf.createCustomHostname.
    await atCreate;

    expect(
      w.get<{ host: string; state: string; cf_hostname_id: string | null }>(
        "SELECT host, state, cf_hostname_id FROM custom_domain_claims WHERE install_id=?",
        id,
      ),
    ).toEqual({ host, state: "attaching", cf_hostname_id: null });

    // While attach is mid-createCustomHostname:
    // 1. Concurrent managed unbind MUST be blocked by jobs_one_active!
    expect(() =>
      seedJob(w, {
        kind: "update",
        installId: id,
        args: {
          action: CUSTOM_DOMAIN_ACTION,
          customHost: null,
          reason: "Concurrent unbind while attach is in flight",
        },
        actor: "admin",
      }),
    ).toThrow(/UNIQUE constraint failed/);

    // 2. Concurrent managed delete MUST be blocked by jobs_one_active!
    expect(() =>
      seedJob(w, {
        kind: "delete",
        installId: id,
        args: { reason: "Concurrent delete while attach is in flight" },
        actor: "admin",
      }),
    ).toThrow(/UNIQUE constraint failed/);

    // 3. Direct purgeShared MUST defer (return false) while a non-purge job is active!
    expect(await purgeShared(w.ctx, id, "test")).toBe(false);

    // Verify the 'attaching' claim was NOT deleted while createCustomHostname is paused!
    expect(
      w.get<{ host: string; state: string; cf_hostname_id: string | null }>(
        "SELECT host, state, cf_hostname_id FROM custom_domain_claims WHERE install_id=?",
        id,
      ),
    ).toEqual({ host, state: "attaching", cf_hostname_id: null });

    // Release createCustomHostname -> attach completes and commits exact cf_hostname_id.
    releaseCreate();
    await attachRun;
    w.ctx.io.fetch = baseFetch;

    expect(w.job(attachJobId)?.status).toBe("done");
    const claim = w.get<{
      host: string;
      state: string;
      cf_hostname_id: string | null;
    }>(
      "SELECT host, state, cf_hostname_id FROM custom_domain_claims WHERE install_id=?",
      id,
    );
    expect(claim?.host).toBe(host);
    expect(claim?.state).toBe("attaching");
    expect(claim?.cf_hostname_id).toBeTruthy();
    const createdId = claim?.cf_hostname_id as string;
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(createdId) ?? false,
    ).toBe(true);

    // Idempotent second attachOnly job reuses owned CF record without creating a duplicate.
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: host,
        attachOnly: true,
        reason: "Idempotent repeat attach on owned record",
      },
      "admin",
    );
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.size).toBe(1);

    // Managed unbind after attach completes deletes the exact cf_hostname_id with zero orphan!
    await manage(
      id,
      "update",
      {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: null,
        reason: "Unbind attached custom domain",
      },
      "admin",
    );
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(createdId) ?? false,
    ).toBe(false);
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", id),
    ).toBeUndefined();

    // 4. Defense-in-depth orphan prevention: if commitCustomDomainAttach's D1 UPDATE
    //    returns changes === 0 (e.g. missing claim row OR retired install), it MUST
    //    immediately delete the exact created CF Custom Hostname before refusing!
    const idRollback = await active("r5-rollback");
    const rbHost = "r5-rollback.finqore.com";
    await reserveCustomDomainAttach(w.ctx, idRollback, rbHost);
    const { customHostnameId: rbCfId } = await createCustomDomainAttach(
      w.ctx,
      idRollback,
      rbHost,
    );
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(rbCfId) ?? false,
    ).toBe(true);
    // Simulate vanished claim before link step commits.
    w.db
      .prepare("DELETE FROM custom_domain_claims WHERE install_id = ?")
      .run(idRollback);
    await expect(
      commitCustomDomainAttach(w.ctx, idRollback, rbHost, rbCfId),
    ).rejects.toThrow(/invalid_state/);
    expect(
      w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(rbCfId) ?? false,
    ).toBe(false);
  });

  it("R5 Race 2: stale attach refuses after soft-delete AND after completed purge (zero claims, zero CF hostnames), and delete+purge after completed attach cleans up cleanly", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const idRetired = await active("r5-retired");
    const retiredHost = "r5-retired.finqore.com";

    // 1. Soft-delete install -> both reserveCustomDomainAttach AND ManageInstall
    //    attachOnly MUST refuse (invalid_state), inserting 0 claims and 0 CF hostnames!
    await manage(idRetired, "delete", {
      reason: "retire install before attach",
    });
    await expect(
      reserveCustomDomainAttach(w.ctx, idRetired, retiredHost),
    ).rejects.toThrow(/invalid_state/);
    const staleSoftDelJob = seedJob(w, {
      kind: "update",
      installId: idRetired,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: retiredHost,
        attachOnly: true,
        reason: "Stale attach after soft-delete",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(staleSoftDelJob), stepRunner(w.clock).step),
    ).rejects.toThrow(/invalid_state/);
    expect(w.job(staleSoftDelJob)?.status).toBe("failed");
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", idRetired),
    ).toBeUndefined();
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.size ?? 0).toBe(0);

    // 2. Advance 8 days + complete purgeShared -> both reserveCustomDomainAttach
    //    AND ManageInstall attachOnly MUST refuse (invalid_state), 0 claims, 0 CF hostnames!
    w.clock.t += 8 * 86_400_000;
    expect(await purgeShared(w.ctx, idRetired, "test")).toBe(true);
    expect(w.install(idRetired)?.state).toBe("deleted");

    await expect(
      reserveCustomDomainAttach(w.ctx, idRetired, retiredHost),
    ).rejects.toThrow(/invalid_state/);
    const stalePurgedJob = seedJob(w, {
      kind: "update",
      installId: idRetired,
      args: {
        action: CUSTOM_DOMAIN_ACTION,
        customHost: retiredHost,
        attachOnly: true,
        reason: "Stale attach after completed purge",
      },
      actor: "admin",
    });
    await expect(
      runManage(w.ctx, event(stalePurgedJob), stepRunner(w.clock).step),
    ).rejects.toThrow(/invalid_state/);
    expect(w.job(stalePurgedJob)?.status).toBe("failed");
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", idRetired),
    ).toBeUndefined();
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.size ?? 0).toBe(0);

    // 3. Attach error handling:
    //    - 503 with no CF record cleans empty 'attaching' claim so install is not wedged.
    //    - 502 after CF created record (lost reply) preserves unlinked 'attaching' claim
    //      fail-closed and retry refuses with ambiguous ownership instead of duplicating!
    const idErr = await active("r5-err");
    const errHost = "r5-err.finqore.com";
    const origFetch = w.ctx.io.fetch;
    w.ctx.io.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && u.includes("/custom_hostnames")) {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 1000, message: "service unavailable" }],
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;
    await reserveCustomDomainAttach(w.ctx, idErr, errHost);
    await expect(
      createCustomDomainAttach(w.ctx, idErr, errHost),
    ).rejects.toThrow(/503/);
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", idErr),
    ).toBeUndefined();

    // Lost reply: CF actually creates the record, then 502 is returned to caller.
    w.ctx.io.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && u.includes("/custom_hostnames")) {
        await origFetch(input, init);
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 1000, message: "bad gateway" }],
          }),
          { status: 502, headers: { "content-type": "application/json" } },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;
    await reserveCustomDomainAttach(w.ctx, idErr, errHost);
    await expect(
      createCustomDomainAttach(w.ctx, idErr, errHost),
    ).rejects.toThrow(/502/);
    w.ctx.io.fetch = origFetch;
    expect(
      w.get<{ host: string; state: string; cf_hostname_id: string | null }>(
        "SELECT host, state, cf_hostname_id FROM custom_domain_claims WHERE install_id=?",
        idErr,
      ),
    ).toEqual({ host: errHost, state: "attaching", cf_hostname_id: null });
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.size).toBe(1);
    await expect(
      createCustomDomainAttach(w.ctx, idErr, errHost),
    ).rejects.toThrow(/invalid_state/);
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.size).toBe(1);
  });

  it("R5 end-to-end: runCustomDomain wired against the real provisioner test world (same D1, KV, FakeCf) passes attach -> unbind, attach -> activate -> unbind, and attach -> delete + purgeShared", async () => {
    const { w, env, active, manage } = await setup();
    env.CUSTOM_DOMAINS_DEPLOY = "on";
    const widgetDomains = () =>
      [...w.fake.turnstile.values()].flatMap((widget) => widget.domains);

    // Wire runCustomDomain's read-only CF client and provisioning client directly
    // to this test world's real D1, KV, FakeCf, and ManageInstall!
    const cliCf = {
      zoneId: async (zoneName: string) => {
        const id = w.fake.zones.get(zoneName);
        if (!id) throw new Error(`zone ${zoneName} not found`);
        return id;
      },
      d1Find: async () => "platform-db",
      d1Query: async <T extends Record<string, unknown>>(
        _dbId: string,
        sql: string,
        params: unknown[] = [],
      ): Promise<T[]> => {
        if (!/^\s*SELECT\b/i.test(sql)) {
          throw new Error(`CLI attempted non-SELECT D1 query: ${sql}`);
        }
        const stmt = w.db.prepare(sql);
        return stmt.all(...(params as string[])) as unknown as T[];
      },
      kvFind: async (title: string) =>
        title === "oa-s-hosts" ? w.hostsId : w.regId,
      kvGet: async (kvId: string, key: string) =>
        w.fake.kvValues(kvId).get(key) ?? null,
      customHostnameFind: async (zoneId: string, hostname: string) => {
        const map = w.fake.customHostnames.get(zoneId);
        if (!map) return null;
        return (
          [...map.values()].find(
            (h) => h.hostname.toLowerCase() === hostname.toLowerCase(),
          ) ?? null
        );
      },
      turnstileFind: async (name: string) => {
        const hit = [...w.fake.turnstile.values()].find((x) => x.name === name);
        if (!hit) throw new Error(`widget ${name} not found`);
        return hit;
      },
    };
    const cliProvisioning = {
      setCustomDomain: async (input: {
        installId: string;
        customHost: string | null;
        attachOnly?: boolean;
        confirmSlug: string;
        reason: string;
        requestId: string;
      }) => {
        const jobId = seedJob(w, {
          kind: "update",
          installId: input.installId,
          args: {
            action: CUSTOM_DOMAIN_ACTION,
            customHost: input.customHost,
            ...(input.attachOnly ? { attachOnly: true } : {}),
            reason: input.reason,
          },
          actor: "admin",
        });
        await runManage(w.ctx, event(jobId), stepRunner(w.clock).step);
        return { jobId, status: String(w.job(jobId)?.status ?? "failed") };
      },
    };
    const lookupTxt = async (fqdn: string) =>
      w.fake.dnsTxt.get(fqdn.toLowerCase()) ?? [];
    const logs: string[] = [];

    // Flow A: attach --apply -> immediate unbind --apply (zero Turnstile touch, zero orphan).
    const idA = await active("e2e-flow-a");
    const hostA = "e2e-a.finqore.com";
    const attA = await runCustomDomain({
      args: parseCliArgs([
        "attach",
        "--env",
        "staging",
        "--install",
        idA,
        "--hostname",
        hostA,
        "--apply",
      ]),
      cf: cliCf,
      provisioning: cliProvisioning,
      lookupTxt,
      log: (l) => logs.push(l),
    });
    expect(attA.applied).toBe(true);
    expect(attA.customHostname?.id).toBeTruthy();
    const chA = attA.customHostname?.id as string;
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chA)).toBe(true);
    expect(widgetDomains()).not.toContain(hostA);

    const unbA = await runCustomDomain({
      args: parseCliArgs([
        "unbind",
        "--env",
        "staging",
        "--install",
        idA,
        "--apply",
      ]),
      cf: cliCf,
      provisioning: cliProvisioning,
      lookupTxt,
      log: (l) => logs.push(l),
    });
    expect(unbA.applied).toBe(true);
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chA)).toBe(false);
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", idA),
    ).toBeUndefined();
    expect(widgetDomains()).not.toContain(hostA);

    // Flow B: attach --apply -> DNS + active CF -> activate --apply -> unbind --apply.
    const idB = await active("e2e-flow-b");
    const hostB = "e2e-b.finqore.com";
    const attB = await runCustomDomain({
      args: parseCliArgs([
        "attach",
        "--env",
        "staging",
        "--install",
        idB,
        "--hostname",
        hostB,
        "--apply",
      ]),
      cf: cliCf,
      provisioning: cliProvisioning,
      lookupTxt,
      log: (l) => logs.push(l),
    });
    const chB = attB.customHostname?.id as string;
    // Simulate DNS propagation and CF validation completing.
    const recB = w.fake.customHostnames.get(STAGING_ZONE_ID)?.get(chB);
    expect(recB).toBeDefined();
    if (recB) {
      recB.status = "active";
      recB.ssl = { ...(recB.ssl ?? {}), status: "active" };
    }
    w.fake.dnsTxt.set(customDomainVerifyName(hostB), [
      customDomainVerifyValue(idB, "staging"),
    ]);

    const actB = await runCustomDomain({
      args: parseCliArgs([
        "activate",
        "--env",
        "staging",
        "--install",
        idB,
        "--hostname",
        hostB,
        "--apply",
      ]),
      cf: cliCf,
      provisioning: cliProvisioning,
      lookupTxt,
      log: (l) => logs.push(l),
    });
    expect(actB.applied).toBe(true);
    expect(w.install(idB)?.app_host).toBe(hostB);
    expect(widgetDomains()).toContain(hostB);

    const unbB = await runCustomDomain({
      args: parseCliArgs([
        "unbind",
        "--env",
        "staging",
        "--install",
        idB,
        "--apply",
      ]),
      cf: cliCf,
      provisioning: cliProvisioning,
      lookupTxt,
      log: (l) => logs.push(l),
    });
    expect(unbB.applied).toBe(true);
    expect(w.install(idB)?.app_host).toBe(
      "e2e-flow-b.open-artifacts-staging.app",
    );
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chB)).toBe(false);
    expect(widgetDomains()).not.toContain(hostB);

    // Flow C: attach --apply -> delete + 8d + purgeShared cleans exact CF record!
    const idC = await active("e2e-flow-c");
    const hostC = "e2e-c.finqore.com";
    const attC = await runCustomDomain({
      args: parseCliArgs([
        "attach",
        "--env",
        "staging",
        "--install",
        idC,
        "--hostname",
        hostC,
        "--apply",
      ]),
      cf: cliCf,
      provisioning: cliProvisioning,
      lookupTxt,
      log: (l) => logs.push(l),
    });
    const chC = attC.customHostname?.id as string;
    await manage(idC, "delete", { reason: "delete flow C install" });
    w.clock.t += 8 * 86_400_000;
    expect(await purgeShared(w.ctx, idC, "test")).toBe(true);
    expect(w.install(idC)?.state).toBe("deleted");
    expect(w.fake.customHostnames.get(STAGING_ZONE_ID)?.has(chC)).toBe(false);
    expect(
      w.get("SELECT * FROM custom_domain_claims WHERE install_id=?", idC),
    ).toBeUndefined();
  });
});

describe("TenantConfigService workspace unavailable mode header", () => {
  it("emits x-oa-workspace-mode only on serve 404s for paused or closed shared workspaces", async () => {
    const { w, active, edge, wake, request, manage } = await setup();
    const id = await active("mode-hdr");

    // 1. Paused shared workspace: serve -> 404 + paused, wake -> 200 (no mode header).
    await manage(id, "suspend", { reason: "test-pause" });
    const pausedServe = await edge.fetch(request(id));
    expect(pausedServe.status).toBe(404);
    expect(pausedServe.headers.get("cache-control")).toBe("private, no-store");
    expect(pausedServe.headers.get(WORKSPACE_MODE_HEADER)).toBe("paused");
    expect(await pausedServe.text()).toBe("");
    const pausedWake = await wake.fetch(request(id));
    expect(pausedWake.status).toBe(200);
    expect(pausedWake.headers.get(WORKSPACE_MODE_HEADER)).toBeNull();

    // 2. Both deleted_at and suspended_at set -> closed takes precedence over paused.
    w.db
      .prepare(
        "UPDATE install_lifecycle SET deleted_at=?, purge_at=? WHERE install_id=?",
      )
      .run(w.clock.t, w.clock.t + 86_400_000, id);
    const bothServe = await edge.fetch(request(id));
    expect(bothServe.status).toBe(404);
    expect(bothServe.headers.get(WORKSPACE_MODE_HEADER)).toBe("closed");
    expect(await bothServe.text()).toBe("");

    // Reset deleted_at and resume so we can test normal delete -> closed.
    w.db
      .prepare(
        "UPDATE install_lifecycle SET deleted_at=NULL, purge_at=NULL WHERE install_id=?",
      )
      .run(id);
    await manage(id, "resume");
    await manage(id, "delete", { reason: "test-delete" });
    const closedServe = await edge.fetch(request(id));
    expect(closedServe.status).toBe(404);
    expect(closedServe.headers.get(WORKSPACE_MODE_HEADER)).toBe("closed");
    expect(await closedServe.text()).toBe("");
    const closedWake = await wake.fetch(request(id));
    expect(closedWake.status).toBe(200);
    expect(closedWake.headers.get(WORKSPACE_MODE_HEADER)).toBeNull();

    // 3. Plain 404 with NO mode header for missing, deleted, dedicated, settings mismatch, and wake 404.
    const missingId = "imissing1234";
    for (const r of [
      await edge.fetch(request(missingId)),
      await wake.fetch(request(missingId)),
    ]) {
      expect(r.status).toBe(404);
      expect(r.headers.get(WORKSPACE_MODE_HEADER)).toBeNull();
    }

    // state = 'deleted' -> plain 404, no header.
    await manage(id, "restore");
    w.db.prepare("UPDATE installs SET state='deleted' WHERE id=?").run(id);
    const deletedRow = await edge.fetch(request(id));
    expect(deletedRow.status).toBe(404);
    expect(deletedRow.headers.get(WORKSPACE_MODE_HEADER)).toBeNull();

    // dedicated topology -> plain 404, no header.
    const dedId = await active("mode-ded");
    w.db
      .prepare("UPDATE installs SET topology='dedicated' WHERE id=?")
      .run(dedId);
    w.db
      .prepare(
        "UPDATE install_lifecycle SET serving_mode='paused', suspended_at=? WHERE install_id=?",
      )
      .run(w.clock.t, dedId);
    const dedServe = await edge.fetch(request(dedId));
    expect(dedServe.status).toBe(404);
    expect(dedServe.headers.get(WORKSPACE_MODE_HEADER)).toBeNull();

    // settings mismatch on an active serving shared workspace -> plain 404, no header.
    const driftId = await active("mode-drift");
    w.db
      .prepare("UPDATE installs SET vars='{\"drifted\":true}' WHERE id=?")
      .run(driftId);
    const driftServe = await edge.fetch(request(driftId));
    expect(driftServe.status).toBe(404);
    expect(driftServe.headers.get(WORKSPACE_MODE_HEADER)).toBeNull();
  });
});
