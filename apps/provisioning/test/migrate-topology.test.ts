import { beforeEach, expect, it } from "vitest";
import { csrfToken } from "../src/auth/csrf.js";
import { createSession, SESSION_COOKIE } from "../src/auth/session.js";
import { HOSTED_TOOLS } from "../src/hosted-tools.js";
import worker from "../src/index.js";
import type { Principal } from "../src/principal.js";
import {
  MIGRATE_TOOL,
  migrateTopology,
} from "../src/routes/migrate-topology.js";
import {
  ADMIN,
  ADMIN_P,
  API,
  ctx,
  db,
  fakeEnv,
  limiter,
  OIDC_P,
  resetDb,
  seedInstall,
  tokenP,
  userP,
} from "./fakes.js";

beforeEach(resetDb);
const oauth: Principal = { ...tokenP(["installs:write"]), tokenKind: "oauth" };
const body = (confirmSlug: string) => ({
  confirmSlug,
  target: "shared",
  reason: "approved hosting change",
  requestId: crypto.randomUUID(),
});
const call = (p: Principal, id: string, input: unknown) =>
  migrateTopology(fakeEnv().env, p, id, input, {
    kind: "http",
    client: { ip: "192.0.2.1", host: "admin.test" },
  });
const audit = async (id: string) =>
  (
    await db
      .prepare(
        "select outcome,code,action from admin_audit where install_id=? order by id",
      )
      .bind(id)
      .all()
  ).results;
it.each([ADMIN_P, oauth])("accepts $kind once and audits replay", async (p) => {
  const { id, slug } = await seedInstall();
  const input = body(slug);
  const response = await call(p, id, input);
  expect(response).toMatchObject({
    status: 202,
    body: { job: { kind: "update" }, install: { id } },
  });
  expect(await call(p, id, input)).toMatchObject({
    status: 202,
    body: response.body,
    headers: { "oa-idempotent-replay": "1" },
  });
  expect(await audit(id)).toMatchObject([
    { action: "job.accepted" },
    { action: "job.replayed" },
  ]);
  await expect(
    call(p, id, { ...input, reason: "different reason" }),
  ).rejects.toMatchObject({ code: "idempotency_conflict" });
  await expect(call(p, id, body(slug))).rejects.toMatchObject({
    code: "job_in_progress",
  });
});
it.each(["dedicated", "shared"])(
  "rejects a move to %s before starting a job on a shared-only platform",
  async (target) => {
    const e = fakeEnv({ SHARED_ONLY: "1" });
    const { id, slug } = await seedInstall();
    if (target === "dedicated")
      await db
        .prepare("UPDATE installs SET topology='shared' WHERE id=?")
        .bind(id)
        .run();
    await expect(
      migrateTopology(
        e.env,
        ADMIN_P,
        id,
        { ...body(slug), target },
        { kind: "http", client: { ip: "192.0.2.1", host: "admin.test" } },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(e.manageInstall.created).toEqual([]);
    expect(await audit(id)).toMatchObject([
      { action: "job.refused", code: "invalid_state" },
    ]);
  },
);
it("denies every other principal and records each refusal", async () => {
  const { id, slug } = await seedInstall();
  const denied: Principal[] = [
    OIDC_P,
    userP("u", "u@example.test"),
    { ...ADMIN_P, kind: "test-admin" },
    tokenP(["installs:write"]),
    { ...oauth, scopes: ["installs:read"] },
  ];
  for (const p of denied)
    await expect(call(p, id, body(slug))).rejects.toMatchObject({
      code: "forbidden",
    });
  expect((await audit(id)).map((r) => r.code)).toEqual(
    denied.map(() => "forbidden"),
  );
});
it("requires the exact slug, an active non-test source and a different target", async () => {
  const { id, slug } = await seedInstall();
  await expect(call(ADMIN_P, id, body("other"))).rejects.toMatchObject({
    code: "confirm_mismatch",
  });
  await expect(
    call(ADMIN_P, id, { ...body(slug), target: "dedicated" }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  for (const r of [
    await seedInstall({ testHooks: true }),
    await seedInstall({ state: "deleted" }),
  ])
    await expect(call(ADMIN_P, r.id, body(r.slug))).rejects.toMatchObject({
      code: "invalid_state",
    });
});
it("registers the hosted tool with strict input", () => {
  const tool = HOSTED_TOOLS.find((t) => t.name === MIGRATE_TOOL);
  const input = {
    id: "iaaaaaaaaaaa",
    ...body("slug"),
    allowDirectoryReset: true,
  };
  expect(tool?.input.safeParse(input).success).toBe(true);
  for (const invalid of [
    { reason: "short" },
    { target: "unknown" },
    { allowDirectoryReset: "yes" },
    { raw: true },
  ])
    expect(tool?.input.safeParse({ ...input, ...invalid }).success).toBe(false);
});

it("enforces HTTP admin session and CSRF, then enqueues once", async () => {
  const { env } = fakeEnv();
  const { id, slug } = await seedInstall();
  const { sid } = await createSession(
    env,
    { email: "me@example.com", sub: "123", authAt: Date.now() },
    Date.now(),
  );
  const input = body(slug);
  const send = (origin: string, token: string, method = "POST") =>
    worker.fetch(
      new Request(`${origin}/api/v1/installs/${id}/topology`, {
        method,
        headers: {
          "cf-connecting-ip": "192.0.2.1",
          "content-type": "application/json",
          origin,
          cookie: `${SESSION_COOKIE}=${sid}`,
          "x-csrf-token": token,
        },
        body: method === "POST" ? JSON.stringify(input) : undefined,
      }) as Parameters<typeof worker.fetch>[0],
      env,
      ctx(),
    );
  const token = await csrfToken(env, sid);
  expect((await send(ADMIN, "bad")).status).toBe(403);
  expect((await send(ADMIN, token, "GET")).status).toBe(405);
  expect((await send(API, token)).status).toBe(404);
  const res = await send(ADMIN, token);
  expect(res.status).toBe(202);
  expect(await res.json()).toMatchObject({
    job: { kind: "update" },
    install: { id },
  });
  expect((await send(ADMIN, token)).headers.get("oa-idempotent-replay")).toBe(
    "1",
  );
});

it("does not amplify rate-limited attempts into audit writes", async () => {
  const { env } = fakeEnv({ RL_PV_WRITE: limiter(false) });
  const { id, slug } = await seedInstall();
  await expect(
    migrateTopology(env, ADMIN_P, id, body(slug), {
      kind: "http",
      client: { ip: "192.0.2.1", host: "admin.test" },
    }),
  ).rejects.toThrow();
  expect(await audit(id)).toHaveLength(0);
});

it("#1118: guards topology migrations against creating a mixed fleet with a shared canary", async () => {
  const canary = await seedInstall({ slug: "canary" });
  const customer = await seedInstall({ slug: "customer" });
  const testHook = await seedInstall({ slug: "t-only", testHooks: true });
  await db
    .prepare("UPDATE installs SET topology = 'shared' WHERE id IN (?, ?)")
    .bind(canary.id, customer.id)
    .run();
  const e = fakeEnv({ FLEET_CANARY: canary.id });
  const surface = {
    kind: "http" as const,
    client: { ip: "192.0.2.1", host: "admin.test" },
  };

  // Refuses moving a non-canary install to dedicated while canary is shared.
  await expect(
    migrateTopology(
      e.env,
      ADMIN_P,
      customer.id,
      { ...body(customer.slug), target: "dedicated" },
      surface,
    ),
  ).rejects.toMatchObject({
    code: "invalid_state",
    details: { reason: "canary_topology_mismatch", canaryId: canary.id },
  });
  expect(e.manageInstall.created).toEqual([]);

  // Allows moving the canary itself to dedicated (operator preparing a dedicated canary).
  const canaryDed = await migrateTopology(
    e.env,
    ADMIN_P,
    canary.id,
    { ...body(canary.slug), target: "dedicated" },
    surface,
  );
  expect(canaryDed.status).toBe(202);

  // Simulate canary & customer both dedicated now.
  await db
    .prepare("UPDATE jobs SET status = 'done' WHERE install_id = ?")
    .bind(canary.id)
    .run();
  await db
    .prepare("UPDATE installs SET topology = 'dedicated' WHERE id IN (?, ?)")
    .bind(canary.id, customer.id)
    .run();

  // Refuses moving the canary to shared while another dedicated non-test install remains.
  await expect(
    migrateTopology(
      e.env,
      ADMIN_P,
      canary.id,
      { ...body(canary.slug), target: "shared" },
      surface,
    ),
  ).rejects.toMatchObject({
    code: "invalid_state",
    details: { reason: "canary_topology_mismatch", canaryId: canary.id },
  });

  // Once the other dedicated non-test install is shared (test-hook-only control
  // stays dedicated), moving the canary to shared succeeds.
  await db
    .prepare("UPDATE installs SET topology = 'shared' WHERE id = ?")
    .bind(customer.id)
    .run();
  expect(testHook.id).toBeTruthy();

  // In-flight dedicated non-test signup blocks moving the canary to shared.
  await db
    .prepare(
      "INSERT INTO signups (signup_id, source, slug, job_id, vars, test_hooks, send_welcome, status, created_at, updated_at, topology) VALUES ('01JSIGNUPDED00000000000001', 'admin', 'inflight-ded', '01JSIGNUPDED00000000000001', '{}', 0, 0, 'queued', 1, 1, 'dedicated')",
    )
    .run();
  await expect(
    migrateTopology(
      e.env,
      ADMIN_P,
      canary.id,
      { ...body(canary.slug), target: "shared" },
      surface,
    ),
  ).rejects.toMatchObject({
    code: "invalid_state",
    details: { reason: "canary_topology_mismatch", canaryId: canary.id },
  });
  await db
    .prepare("UPDATE signups SET status = 'failed' WHERE signup_id = ?")
    .bind("01JSIGNUPDED00000000000001")
    .run();

  // In-flight migrate_to_dedicated job on another install blocks moving the canary to shared.
  await db
    .prepare(
      "INSERT INTO jobs (id, kind, workflow, install_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at) VALUES ('01JMIGDED00000000000000001', 'update', 'manage_install', ?, 'admin', 'admin:me@example.com', 'me@example.com', ?, 'h', ?, 'running', 1, 1)",
    )
    .bind(
      customer.id,
      crypto.randomUUID(),
      JSON.stringify({ action: "migrate_to_dedicated", reason: "moving" }),
    )
    .run();
  await expect(
    migrateTopology(
      e.env,
      ADMIN_P,
      canary.id,
      { ...body(canary.slug), target: "shared" },
      surface,
    ),
  ).rejects.toMatchObject({
    code: "invalid_state",
    details: { reason: "canary_topology_mismatch", canaryId: canary.id },
  });
  await db
    .prepare("UPDATE jobs SET status = 'failed' WHERE id = ?")
    .bind("01JMIGDED00000000000000001")
    .run();

  // Moving the canary to shared succeeds once no other dedicated install, signup, or migration is active.
  const canaryShared = await migrateTopology(
    e.env,
    ADMIN_P,
    canary.id,
    { ...body(canary.slug), target: "shared" },
    surface,
  );
  expect(canaryShared.status).toBe(202);

  // While the canary's migrate_to_shared job is queued (installs.topology is still 'dedicated'),
  // migrating another install to dedicated is blocked.
  await expect(
    migrateTopology(
      e.env,
      ADMIN_P,
      customer.id,
      { ...body(customer.slug), target: "dedicated" },
      surface,
    ),
  ).rejects.toMatchObject({
    code: "invalid_state",
    details: { reason: "canary_topology_mismatch", canaryId: canary.id },
  });
});
