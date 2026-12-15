import { beforeEach, expect, it } from "vitest";
import { HOSTED_TOOLS } from "../src/hosted-tools.js";
import type { Principal } from "../src/principal.js";
import {
  MIGRATE_TOOL,
  migrateTopology,
} from "../src/routes/migrate-topology.js";
import {
  ADMIN_P,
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
