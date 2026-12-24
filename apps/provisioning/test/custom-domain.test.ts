import { beforeEach, expect, it } from "vitest";
import { handle } from "../src/app.js";
import { HOSTED_TOOLS } from "../src/hosted-tools.js";
import type { Principal } from "../src/principal.js";
import {
  CUSTOM_DOMAIN_TOOL,
  setCustomDomain,
} from "../src/routes/custom-domain.js";
import {
  ADMIN,
  ADMIN_P,
  API,
  ctx,
  db,
  fakeEnv,
  OIDC_P,
  resetDb,
  seedInstall,
  tokenP,
  userP,
} from "./fakes.js";

beforeEach(resetDb);
const oauth: Principal = { ...tokenP(["installs:write"]), tokenKind: "oauth" };

async function seedShared(slug = "finqore") {
  const s = await seedInstall({ slug });
  await db
    .prepare("UPDATE installs SET topology='shared' WHERE id=?")
    .bind(s.id)
    .run();
  return s;
}

const body = (
  confirmSlug: string,
  customHost: string | null = "artifacts.finqore.com",
) => ({
  confirmSlug,
  customHost,
  reason: "approved custom subdomain",
  requestId: crypto.randomUUID(),
});

const call = (
  p: Principal,
  id: string,
  input: unknown,
  customDomainsDeploy: string | null = "on",
) =>
  setCustomDomain(
    fakeEnv({
      CUSTOM_DOMAINS_DEPLOY:
        customDomainsDeploy === null ? undefined : customDomainsDeploy,
    }).env,
    p,
    id,
    input,
    {
      kind: "http",
      client: { ip: "192.0.2.1", host: "api.test" },
    },
  );

it("fails closed when CUSTOM_DOMAINS_DEPLOY is not on (HTTP API, admin route, and MCP tool)", async () => {
  const { id, slug } = await seedShared();
  const tool = HOSTED_TOOLS.find((t) => t.name === CUSTOM_DOMAIN_TOOL);
  expect(tool).toBeDefined();

  for (const val of [undefined, "", "off", "1", "true", "ON"]) {
    // Direct route handler refusal (not_found -> 404).
    await expect(
      call(ADMIN_P, id, body(slug), val ?? null),
    ).rejects.toMatchObject({
      code: "not_found",
    });

    // HTTP /v1/installs/:id/custom-domain and /api/v1/installs/:id/custom-domain -> 404.
    const env = fakeEnv({ CUSTOM_DOMAINS_DEPLOY: val }).env;
    const apiRes = await handle(
      new Request(`${API}/v1/installs/${id}/custom-domain`, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "192.0.2.1",
          "content-type": "application/json",
        },
        body: JSON.stringify(body(slug)),
      }),
      env,
      ctx(),
    );
    expect(apiRes.status).toBe(404);

    const adminRes = await handle(
      new Request(`${ADMIN}/api/v1/installs/${id}/custom-domain`, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "192.0.2.1",
          origin: ADMIN,
          "content-type": "application/json",
        },
        body: JSON.stringify(body(slug)),
      }),
      env,
      ctx(),
    );
    expect(adminRes.status).toBe(404);

    // MCP hosted tool fails closed cleanly.
    await expect(
      tool?.run(
        env,
        oauth,
        { id, ...body(slug) },
        { version: "1.0.0", ctx: ctx() },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  }
});

it.each([ADMIN_P, oauth])(
  "accepts $kind for valid custom subdomain and unbind, replays idempotently",
  async (p) => {
    const { id, slug } = await seedShared();
    const input = body(slug);
    const res = await call(p, id, input);
    expect(res).toMatchObject({
      status: 202,
      body: { job: { kind: "update" }, install: { id } },
    });
    expect(await call(p, id, input)).toMatchObject({
      status: 202,
      body: res.body,
      headers: { "oa-idempotent-replay": "1" },
    });
  },
);

it("rejects direct customA -> customB replacement without unbinding first", async () => {
  const { id, slug } = await seedShared();
  await db
    .prepare("UPDATE installs SET app_host=? WHERE id=?")
    .bind("artifacts.finqore.com", id)
    .run();
  await expect(
    call(ADMIN_P, id, body(slug, "docs.finqore.com")),
  ).rejects.toMatchObject({ code: "invalid_state" });
});

it("blocks new bind while a pending custom_domain_claims row exists (attaching, binding, or unbinding), allows activating an attaching claim's same host, and accepts a fresh recovery unbind", async () => {
  for (const state of ["attaching", "binding", "unbinding"] as const) {
    const { id, slug } = await seedShared(`finqore-${state}`);
    const host = `artifacts-${state}.finqore.com`;
    // Simulate pre-DNS attach ('attaching'), failed bind after Turnstile add
    // ('binding'), or post-DB-commit unbind retry exhaustion ('unbinding'):
    // installs.app_host is on defaultHost, while `custom_domain_claims` durably
    // tracks the pending custom APP_HOST.
    await db
      .prepare(
        "INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(id, host, state, `ch_${state}`, 1000)
      .run();
    await expect(
      call(ADMIN_P, id, body(slug, `other-${state}.finqore.com`)),
    ).rejects.toMatchObject({ code: "invalid_state" });

    // Fresh cancellation/recovery unbind (customHost: null) is accepted to finish cleanup.
    const recovery = await call(ADMIN_P, id, body(slug, null));
    expect(recovery).toMatchObject({
      status: 202,
      body: { job: { kind: "update" }, install: { id } },
    });
  }

  // Activating the SAME host that is currently in 'attaching' is accepted.
  const attaching = await seedShared("finqore-attach-ok");
  await db
    .prepare(
      "INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at) VALUES (?, ?, 'attaching', ?, ?)",
    )
    .bind(attaching.id, "attach-ok.finqore.com", "ch_attach_ok", 1000)
    .run();
  const activate = await call(
    ADMIN_P,
    attaching.id,
    body(attaching.slug, "attach-ok.finqore.com"),
  );
  expect(activate).toMatchObject({
    status: 202,
    body: { job: { kind: "update" }, install: { id: attaching.id } },
  });
});

it("does not mistake registered SITE_HOSTS in D1 hosts for pending custom APP_HOSTs", async () => {
  const { id, slug } = await seedShared("sitehost");
  // Published site host in D1 `hosts` with empty `custom_domain_claims`.
  await db
    .prepare("INSERT INTO hosts (host, install_id) VALUES (?, ?)")
    .bind("docs.finqore.com", id)
    .run();

  const res = await call(ADMIN_P, id, body(slug, "artifacts.finqore.com"));
  expect(res).toMatchObject({
    status: 202,
    body: { job: { kind: "update" }, install: { id } },
  });
});

it("rejects host hijacks via custom_domain_claims held by another install (including attaching)", async () => {
  for (const state of ["attaching", "binding"] as const) {
    const { id, slug } = await seedShared(`victim-${state}`);
    const other = await seedShared(`claimer-${state}`);
    const host = `hijack-${state}.finqore.com`;
    await db
      .prepare(
        "INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(other.id, host, state, `ch_${state}`, 1000)
      .run();
    await expect(call(ADMIN_P, id, body(slug, host))).rejects.toMatchObject({
      code: "slug_taken",
    });
  }
});

it("rejects unauthorized principals, dedicated installs, invalid hostnames, and host hijacks", async () => {
  const { id, slug } = await seedShared();
  const other = await seedShared("rival");
  const denied: Principal[] = [
    OIDC_P,
    userP("u", "u@example.test"),
    { ...ADMIN_P, kind: "test-admin" },
    tokenP(["installs:write"]),
    { ...oauth, scopes: ["installs:read"] },
  ];
  for (const p of denied) {
    await expect(call(p, id, body(slug))).rejects.toMatchObject({
      code: "forbidden",
    });
  }

  for (const badHost of [
    "finqore.com",
    "www.finqore.com",
    "a.open-artifacts.app",
    "a.open-artifacts-staging.app",
    "1.2.3.4",
    "a.b.test",
  ]) {
    await expect(call(ADMIN_P, id, body(slug, badHost))).rejects.toMatchObject({
      code: "invalid_input",
    });
  }

  // Dedicated install is refused.
  const ded = await seedInstall({ slug: "ded1" });
  await expect(call(ADMIN_P, ded.id, body(ded.slug))).rejects.toMatchObject({
    code: "invalid_state",
  });

  // Anti-hijack: host already in hosts table for another install is refused.
  await db
    .prepare("INSERT INTO hosts (host, install_id) VALUES (?, ?)")
    .bind("artifacts.finqore.com", other.id)
    .run();
  await expect(call(ADMIN_P, id, body(slug))).rejects.toMatchObject({
    code: "slug_taken",
  });
});

it("supports attachOnly: true with strict validation, lifecycle guards, anti-hijack, and per-install job serialization (R5)", async () => {
  const { id, slug } = await seedShared("attach-only");
  const customHost = "attach-only.finqore.com";

  // 1. attachOnly: true with customHost: null -> invalid_input.
  await expect(
    call(ADMIN_P, id, { ...body(slug, null), attachOnly: true }),
  ).rejects.toMatchObject({ code: "invalid_input" });

  // 2. attachOnly: true fails closed when CUSTOM_DOMAINS_DEPLOY !== "on".
  await expect(
    call(ADMIN_P, id, { ...body(slug, customHost), attachOnly: true }, "off"),
  ).rejects.toMatchObject({ code: "not_found" });

  // 3. Accepted on active shared install, stores attachOnly: true in job args, replays idempotently.
  const input = { ...body(slug, customHost), attachOnly: true };
  const accepted = await call(ADMIN_P, id, input);
  expect(accepted).toMatchObject({
    status: 202,
    body: { job: { kind: "update" }, install: { id } },
  });
  const jobId = (accepted.body as { job: { id: string } }).job.id;
  const stored = await db
    .prepare("SELECT args FROM jobs WHERE id = ?")
    .bind(jobId)
    .first<{ args: string }>();
  expect(JSON.parse(stored?.args ?? "{}")).toMatchObject({
    action: "set_custom_domain",
    customHost,
    attachOnly: true,
  });
  expect(await call(ADMIN_P, id, input)).toMatchObject({
    status: 202,
    body: accepted.body,
    headers: { "oa-idempotent-replay": "1" },
  });

  // 4. While attach job is queued/running, concurrent unbind, activate, and
  //    another attach are all refused with 409 job_in_progress!
  for (const nextBody of [
    body(slug, null),
    body(slug, customHost),
    { ...body(slug, customHost), attachOnly: true },
  ]) {
    await expect(call(ADMIN_P, id, nextBody)).rejects.toMatchObject({
      code: "job_in_progress",
      details: { jobId },
    });
  }

  // 5. Refused after soft-delete AND after completed purge (stale attach race).
  const retired = await seedShared("attach-retired");
  await db
    .prepare(
      "UPDATE install_lifecycle SET deleted_at = 1000, purge_at = 2000, serving_mode = 'closed' WHERE install_id = ?",
    )
    .bind(retired.id)
    .run();
  await expect(
    call(ADMIN_P, retired.id, {
      ...body(retired.slug, "retired.finqore.com"),
      attachOnly: true,
    }),
  ).rejects.toMatchObject({ code: "invalid_state" });

  await db
    .prepare("UPDATE installs SET state = 'deleted' WHERE id = ?")
    .bind(retired.id)
    .run();
  await expect(
    call(ADMIN_P, retired.id, {
      ...body(retired.slug, "retired.finqore.com"),
      attachOnly: true,
    }),
  ).rejects.toMatchObject({ code: "invalid_state" });

  // 6. Anti-hijack via installs.app_host held by another install.
  const victim = await seedShared("attach-victim");
  const owner = await seedShared("attach-owner");
  await db
    .prepare("UPDATE installs SET app_host = ? WHERE id = ?")
    .bind("owned.finqore.com", owner.id)
    .run();
  await expect(
    call(ADMIN_P, victim.id, {
      ...body(victim.slug, "owned.finqore.com"),
      attachOnly: true,
    }),
  ).rejects.toMatchObject({ code: "slug_taken" });
});

it("registers the hosted MCP tool with strict input", () => {
  const tool = HOSTED_TOOLS.find((t) => t.name === CUSTOM_DOMAIN_TOOL);
  expect(tool).toBeDefined();
  expect(
    tool?.input.safeParse({
      id: "iaaaaaaaaaaa",
      ...body("finqore", "artifacts.finqore.com"),
    }).success,
  ).toBe(true);
  expect(
    tool?.input.safeParse({
      id: "iaaaaaaaaaaa",
      ...body("finqore", "artifacts.finqore.com"),
      attachOnly: true,
    }).success,
  ).toBe(true);
  expect(
    tool?.input.safeParse({
      id: "iaaaaaaaaaaa",
      ...body("finqore", null),
    }).success,
  ).toBe(true);
  expect(
    tool?.input.safeParse({
      id: "iaaaaaaaaaaa",
      ...body("finqore", "artifacts.finqore.com"),
      extra: 1,
    }).success,
  ).toBe(false);
});
