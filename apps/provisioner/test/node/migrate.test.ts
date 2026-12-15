import {
  NAMESPACES,
  names,
  readSnapshot,
  type Snapshot,
  snapshotDigest,
  snapshotStream,
} from "@oa/provision";
import { expect, it, vi } from "vitest";
import { TEST_PUBKEY } from "../../../../packages/provision/test/fixtures/release.js";
import { runManage } from "../../src/manage.js";
import { workspace } from "../../src/tenant-config.js";
import { runCreate } from "../../src/workflow.js";
import {
  ENV,
  event,
  seedCreate,
  seedJob,
  stepRunner,
  V1,
  world,
} from "./world.js";

vi.mock(
  "../../../../packages/provision/src/internal/gates.js",
  async (orig) => ({
    ...(await orig<
      typeof import("../../../../packages/provision/src/internal/gates.js")
    >()),
    get RELEASE_PUBKEY() {
      return { staging: TEST_PUBKEY, prod: TEST_PUBKEY };
    },
  }),
);

async function setup() {
  const w = await world({ releases: [[V1, "release"]] });
  w.env.OAUTH_BORN_D1 = "1";
  const slug = "move-test";
  const { installId: id, jobId } = seedCreate(w, { slug, version: V1 });
  await runCreate(w.ctx, event(jobId), stepRunner(w.clock).step);
  const kv = (id: string) => {
    const map = w.fake.kvValues(id);
    return {
      get: async (k: string) => map.get(k) ?? null,
      put: async (k: string, v: string) => {
        map.set(k, v);
      },
      delete: async (k: string) => {
        map.delete(k);
      },
    } as unknown as KVNamespace;
  };
  let snapshot: Snapshot = [];
  const control = {
    version: async () => V1,
    run: vi.fn(async () => {}),
    cutSessions: async () => {},
    purge: vi.fn(async () => true),
    async importSnapshot(_: string, body: ReadableStream<Uint8Array>) {
      snapshot = await readSnapshot(body);
    },
    verifySnapshot: vi.fn(async () => ({
      ...snapshotDigest(snapshot),
      foreignKeyOk: true,
    })),
    exportSnapshot: vi.fn(async () => snapshotStream(snapshot)),
  };
  Object.assign(w.ctx.env, {
    HOSTS: kv(w.hostsId),
    BROKER_REGISTRY: kv(w.regId),
    DIRECTORY_REGISTRY: kv(w.dirId),
    OPTOUT_ROOT_KEY: "r".repeat(48),
    SHARED_CONTROL: control,
  });
  const fetch = w.ctx.io.fetch;
  w.ctx.io.fetch = async (input, init) =>
    String(input).includes(".r2.cloudflarestorage.com/")
      ? new Response(
          "<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>",
        )
      : fetch(input, init);
  const run = async (action: string, allowDirectoryReset = false) => {
    const job = seedJob(w, {
      kind: action.startsWith("migrate") ? "update" : action,
      installId: id,
      args: { action, reason: "migration test", allowDirectoryReset },
    });
    await runManage(w.ctx, event(job), stepRunner(w.clock).step);
    expect(w.job(job)?.status).toBe("done");
  };
  const n = names(id, ENV);
  const script = () => w.fake.script(NAMESPACES[ENV], n.script);
  const d1 = w.install(id)?.d1_id as string;
  const db = w.fake.d1.get(d1)?.db;
  return { w, id, n, control, run, script, db, d1, hosts: () => w.hosts(slug) };
}

it("retains dedicated resources through cutover and purges both copies on deletion", async () => {
  const { w, id, run, script, d1, n, control, hosts } = await setup();
  const old = script();
  await run("migrate_to_shared");
  expect(hosts()).toEqual([`shared:${id}`, `shared:${id}`]);
  expect(script()).toBe(old);
  expect(w.fake.d1.has(d1)).toBe(true);
  expect(w.fake.r2.has(n.r2)).toBe(true);
  expect(w.status(id)?.active_job_id).toBeNull();
  await run("delete");
  await run("purge");
  expect(control.purge).toHaveBeenCalledWith(id);
  expect(script()).toBeUndefined();
  expect(w.fake.d1.has(d1)).toBe(false);
  expect(w.fake.r2.has(n.r2)).toBe(false);
});

it("refuses legacy KV and directory refresh tokens unless explicitly reset", async () => {
  const { w, id, run, db, hosts } = await setup();
  w.db
    .prepare(
      "UPDATE installs SET vars=json_set(vars,'$.OAUTH_STORE','kv') WHERE id=?",
    )
    .run(id);
  await expect(run("migrate_to_shared", true)).rejects.toThrow();
  w.db
    .prepare(
      "UPDATE installs SET vars=json_set(vars,'$.OAUTH_STORE','d1') WHERE id=?",
    )
    .run(id);
  db?.exec(
    "insert into directory_state(key,value) values ('refresh','sealed')",
  );
  await expect(run("migrate_to_shared")).rejects.toThrow();
  expect(hosts()).toEqual([id, id]);
  await run("migrate_to_shared", true);
  expect(w.install(id)?.topology).toBe("shared");
});
it("rolls back a checksum mismatch and a failed export, then promotes with the sealed identity", async () => {
  const { w, id, run, script, control, hosts } = await setup();
  control.verifySnapshot.mockResolvedValueOnce({
    tables: [],
    totalRows: 0,
    sha256: "bad",
    foreignKeyOk: true,
  });
  await expect(run("migrate_to_shared")).rejects.toThrow();
  expect(hosts()).toEqual([id, id]);
  expect(w.status(id)?.serving_mode).toBe("serving");
  await run("migrate_to_shared");
  const { data } = await workspace(w.ctx.env, id, "serve");
  control.exportSnapshot.mockRejectedValueOnce(new Error("lost snapshot"));
  await expect(run("migrate_to_dedicated")).rejects.toThrow();
  expect(hosts()).toEqual([`shared:${id}`, `shared:${id}`]);
  expect(w.install(id)?.topology).toBe("shared");
  await run("migrate_to_dedicated");
  expect(hosts()).toEqual([id, id]);
  for (const key of [
    "SESSION_SECRET",
    "CONTENT_SIGNING_KEY",
    "DIRECTORY_TOKEN_KEY",
    "INSTALL_OPTOUT_KEY",
    "BROKER_SIGNING_KEY",
  ]) {
    expect(data.tenant.vars[key]).toBeTruthy();
    expect(script()?.secrets.get(key)).toBe(data.tenant.vars[key]);
  }
  expect(w.install(id)?.topology).toBe("dedicated");
});

it("refuses a collision before allocating dedicated resources for a native shared install", async () => {
  const { w, id, n, d1, run, script, hosts } = await setup();
  await run("migrate_to_shared");
  w.db
    .prepare(
      "UPDATE installs SET d1_id=NULL,rl_ns=-8,do_migration_tag=NULL WHERE id=?",
    )
    .run(id);
  await expect(run("migrate_to_dedicated")).rejects.toThrow();
  expect(hosts()).toEqual([`shared:${id}`, `shared:${id}`]);
  expect(w.install(id)?.rl_ns).toBe(-8);
  w.fake.d1.delete(d1);
  w.fake.r2.delete(n.r2);
  w.fake.scripts.delete(`${NAMESPACES[ENV]}/${n.script}`);
  await run("migrate_to_dedicated");
  expect(w.install(id)?.rl_ns).toBeGreaterThan(0);
  expect(script()).toBeDefined();
  expect(w.fake.r2.has(n.r2)).toBe(true);
  expect(hosts()).toEqual([id, id]);
});
