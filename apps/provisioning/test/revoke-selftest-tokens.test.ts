import { beforeEach, expect, it } from "vitest";
import { csrfToken } from "../src/auth/csrf.js";
import { createSession, SESSION_COOKIE } from "../src/auth/session.js";
import { HOSTED_TOOLS } from "../src/hosted-tools.js";
import worker from "../src/index.js";
import type { Principal } from "../src/principal.js";
import {
  REVOKE_SELFTEST_TOKENS_TOOL,
  revokeSelftestTokens,
} from "../src/routes/revoke-selftest-tokens.js";
import {
  ADMIN,
  ADMIN_P,
  API,
  ctx,
  db,
  fakeEnv,
  insert,
  jobId,
  limiter,
  OIDC_P,
  resetDb,
  seedInstall,
  tokenP,
  userP,
} from "./fakes.js";

beforeEach(resetDb);
const oauth: Principal = { ...tokenP(["installs:write"]), tokenKind: "oauth" };
const freshAdmin: Principal = { ...ADMIN_P, authAt: Date.now() };

async function seedShared(opts: Parameters<typeof seedInstall>[0] = {}) {
  const s = await seedInstall(opts);
  const signupId = jobId();
  await db
    .prepare("UPDATE installs SET topology = 'shared' WHERE id = ?")
    .bind(s.id)
    .run();
  await insert("signups", {
    signup_id: signupId,
    source: "admin",
    slug: s.slug,
    job_id: signupId,
    install_id: s.id,
    vars: "{}",
    status: "ready",
    created_at: 1,
    updated_at: 1,
  });
  return { ...s, signupId };
}

const body = (confirmSlug: string, signupId: string) => ({
  confirmSlug,
  reason: "approved cloud#909 selftest PAT cleanup",
  approvalRef: "yJsisfwiR2pCHjsj#Zrzttex5gzZnJkKA",
  requestId: crypto.randomUUID(),
  tokens: [
    {
      id: "tok-abandoned-1",
      userId: "user-owner-1",
      label: `ss-${signupId}`,
      createdAt: 1796865180371,
    },
  ],
});

const call = (p: Principal, id: string, input: unknown) =>
  revokeSelftestTokens(fakeEnv().env, p, id, input, {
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

it.each([
  ["admin", () => ({ ...ADMIN_P, authAt: Date.now() })],
  ["oauth", () => oauth],
] as const)("accepts %s once and audits replay", async (_name, mkPrincipal) => {
  const { id, slug, signupId } = await seedShared();
  const p = mkPrincipal();
  const input = body(slug, signupId);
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
  await expect(call(p, id, body(slug, signupId))).rejects.toMatchObject({
    code: "job_in_progress",
  });
});

it("requires fresh reauth for admin session and denies non-admin principals", async () => {
  const { id, slug, signupId } = await seedShared();
  await expect(
    call(
      { ...ADMIN_P, authAt: Date.now() - 20 * 60_000 },
      id,
      body(slug, signupId),
    ),
  ).rejects.toMatchObject({ code: "reauth_required" });

  const denied: Principal[] = [
    OIDC_P,
    userP("u", "u@example.test"),
    { ...ADMIN_P, kind: "test-admin" },
    tokenP(["installs:write"]),
    { ...oauth, scopes: ["installs:read"] },
  ];
  for (const p of denied)
    await expect(call(p, id, body(slug, signupId))).rejects.toMatchObject({
      code: "forbidden",
    });
});

it("enforces exact slug, shared active state, signup label match, and unique token ids", async () => {
  const { id, slug, signupId } = await seedShared();
  const p = freshAdmin;

  await expect(call(p, id, body("other", signupId))).rejects.toMatchObject({
    code: "confirm_mismatch",
  });
  await expect(call(p, id, body(slug, "WRONG"))).rejects.toMatchObject({
    code: "invalid_input",
  });
  const dup = body(slug, signupId);
  const first = dup.tokens[0];
  if (!first) throw new Error("expected token");
  dup.tokens.push({ ...first });
  await expect(call(p, id, dup)).rejects.toMatchObject({
    code: "invalid_input",
  });

  // Dedicated install refused
  const ded = await seedInstall();
  const dedSignup = jobId();
  await insert("signups", {
    signup_id: dedSignup,
    source: "admin",
    slug: ded.slug,
    job_id: dedSignup,
    install_id: ded.id,
    vars: "{}",
    status: "ready",
    created_at: 1,
    updated_at: 1,
  });
  await expect(
    call(p, ded.id, body(ded.slug, dedSignup)),
  ).rejects.toMatchObject({ code: "invalid_state" });
});

it("registers the hosted MCP tool with strict input", () => {
  const tool = HOSTED_TOOLS.find((t) => t.name === REVOKE_SELFTEST_TOKENS_TOOL);
  const input = {
    id: "iaaaaaaaaaaa",
    ...body("slug", "01M7SIGNUP"),
  };
  expect(tool?.input.safeParse(input).success).toBe(true);
  for (const invalid of [
    { reason: "short" },
    { approvalRef: "   " },
    { tokens: [] },
    { extra: true },
  ])
    expect(tool?.input.safeParse({ ...input, ...invalid }).success).toBe(false);
});

it("enforces HTTP admin session and CSRF, then enqueues once", async () => {
  const { env } = fakeEnv();
  const { id, slug, signupId } = await seedShared();
  const { sid } = await createSession(
    env,
    { email: "me@example.com", sub: "123", authAt: Date.now() },
    Date.now(),
  );
  const input = body(slug, signupId);
  const send = (origin: string, token: string, method = "POST") =>
    worker.fetch(
      new Request(`${origin}/api/v1/installs/${id}/revoke-selftest-tokens`, {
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
  const { id, slug, signupId } = await seedShared();
  await expect(
    revokeSelftestTokens(env, freshAdmin, id, body(slug, signupId), {
      kind: "http",
      client: { ip: "192.0.2.1", host: "admin.test" },
    }),
  ).rejects.toThrow();
  expect(await audit(id)).toHaveLength(0);
});
