import { BACKFILL_BYOK_KEY_ACTION } from "@oa/provision/shared";
import { beforeEach, expect, it } from "vitest";
import { csrfToken } from "../src/auth/csrf.js";
import { createSession, SESSION_COOKIE } from "../src/auth/session.js";
import { HOSTED_TOOLS } from "../src/hosted-tools.js";
import worker from "../src/index.js";
import type { Principal } from "../src/principal.js";
import {
  BACKFILL_BYOK_KEY_TOOL,
  backfillByokKey,
} from "../src/routes/backfill-byok-key.js";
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
  reason: "rollout shared BYOK encryption key before enabling flag",
  requestId: crypto.randomUUID(),
});
const seedShared = async (opts?: Parameters<typeof seedInstall>[0]) => {
  const r = await seedInstall(opts);
  await db
    .prepare("UPDATE installs SET topology='shared' WHERE id=?")
    .bind(r.id)
    .run();
  return r;
};
const call = (p: Principal, id: string, input: unknown) =>
  backfillByokKey(fakeEnv().env, p, id, input, {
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

it.each([ADMIN_P, oauth])(
  "accepts $kind once, replays idempotently, and queues backfill_byok_key update job",
  async (p) => {
    const { id, slug } = await seedShared();
    const input = body(slug);
    const response = await call(p, id, input);
    expect(response).toMatchObject({
      status: 202,
      body: { job: { kind: "update" }, install: { id } },
    });
    const jobRow = await db
      .prepare(
        "SELECT args FROM jobs WHERE install_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .bind(id)
      .first<{ args: string }>();
    expect(JSON.parse(jobRow?.args ?? "{}")).toMatchObject({
      action: BACKFILL_BYOK_KEY_ACTION,
      reason: input.reason,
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
      call(p, id, { ...input, reason: "different reason here" }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
  },
);

it("denies non-admin / non-oauth-write principals and rejects dedicated, test-hooks, or non-active installs", async () => {
  const { id, slug } = await seedShared();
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
  await expect(call(ADMIN_P, id, body("wrong-slug"))).rejects.toMatchObject({
    code: "confirm_mismatch",
  });
  const dedicated = await seedInstall();
  await expect(
    call(ADMIN_P, dedicated.id, body(dedicated.slug)),
  ).rejects.toMatchObject({ code: "invalid_state" });
  const testHooks = await seedShared({ testHooks: true });
  await expect(
    call(ADMIN_P, testHooks.id, body(testHooks.slug)),
  ).rejects.toMatchObject({ code: "invalid_state" });
  const deleted = await seedShared({ state: "deleted" });
  await expect(
    call(ADMIN_P, deleted.id, body(deleted.slug)),
  ).rejects.toMatchObject({ code: "invalid_state" });
});

it("registers the hosted MCP tool with strict input validation", () => {
  const tool = HOSTED_TOOLS.find((t) => t.name === BACKFILL_BYOK_KEY_TOOL);
  const input = { id: "iaaaaaaaaaaa", ...body("slug") };
  expect(tool?.input.safeParse(input).success).toBe(true);
  for (const invalid of [{ reason: "short" }, { extra: true }]) {
    expect(tool?.input.safeParse({ ...input, ...invalid }).success).toBe(false);
  }
});

it("enforces HTTP admin session and CSRF on POST /api/v1/installs/:id/backfill-byok-key", async () => {
  const { env } = fakeEnv();
  const { id, slug } = await seedShared();
  const { sid } = await createSession(
    env,
    { email: "me@example.com", sub: "123", authAt: Date.now() },
    Date.now(),
  );
  const input = body(slug);
  const send = (origin: string, token: string, method = "POST") =>
    worker.fetch(
      new Request(`${origin}/api/v1/installs/${id}/backfill-byok-key`, {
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
  expect((await send(ADMIN, token)).headers.get("oa-idempotent-replay")).toBe(
    "1",
  );
});

it("does not write audit rows when rate-limited", async () => {
  const { env } = fakeEnv({ RL_PV_WRITE: limiter(false) });
  const { id, slug } = await seedShared();
  await expect(
    backfillByokKey(env, ADMIN_P, id, body(slug), {
      kind: "http",
      client: { ip: "192.0.2.1", host: "admin.test" },
    }),
  ).rejects.toThrow();
  expect(await audit(id)).toHaveLength(0);
});
