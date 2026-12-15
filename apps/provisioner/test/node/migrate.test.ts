import {
  NAMESPACES,
  names,
  readSnapshot,
  type Snapshot,
  snapshotDigest,
  snapshotStream,
} from "@oa/provision";
import type { DoKind, DoSnapshot } from "@oa/provision/shared";
import { expect, it, vi } from "vitest";
import { TEST_PUBKEY } from "../../../../packages/provision/test/fixtures/release.js";
import { runManage } from "../../src/manage.js";
import { resetDirectory, restoreSource } from "../../src/migrate.js";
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
  const shared = new Map<string, DoSnapshot>(),
    dedicated = new Map<string, DoSnapshot>();
  const empty = (kind: DoKind) => ({
    kind,
    empty: true,
    tables: [],
    sha256: "0".repeat(64),
  });
  const transfer = vi.fn(async (url: string, init: RequestInit) => {
    const [, , kind, name] = new URL(url).pathname.split("/") as [
      string,
      string,
      DoKind,
      string,
    ];
    const key = `${kind}/${decodeURIComponent(name)}`;
    if (init.method === "GET")
      return Response.json(dedicated.get(key) ?? empty(kind));
    const data = JSON.parse(String(init.body));
    dedicated.set(key, data);
    return Response.json({ sha256: data.sha256 });
  });
  const dispatcher = w.ctx.env.DISPATCHER;
  w.ctx.env.DISPATCHER = {
    get: (script: string, args?: { props?: { MIGRATION?: boolean } }) =>
      args?.props?.MIGRATION ? { fetch: transfer } : dispatcher.get(script),
  } as unknown as DispatchNamespace;
  const control = {
    version: vi.fn(async () => V1 as string),
    exportDo: vi.fn(
      async (_: unknown, kind: DoKind, name: string) =>
        shared.get(`${kind}/${name}`) ?? empty(kind),
    ),
    importDo: vi.fn(
      async (_: unknown, kind: DoKind, name: string, payload: DoSnapshot) => {
        shared.set(`${kind}/${name}`, payload);
        return { sha256: payload.sha256 };
      },
    ),
    run: vi.fn(async () => {}),
    cutSessions: async () => {},
    purge: vi.fn(async () => {
      shared.clear();
      snapshot = [];
      return true;
    }),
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
  const steps: string[] = [];
  const run = async (
    action: string,
    allowDirectoryReset = false,
    onStep?: (name: string) => void,
  ) => {
    const job = seedJob(w, {
      kind: action.startsWith("migrate") ? "update" : action,
      installId: id,
      args: { action, reason: "migration test", allowDirectoryReset },
    });
    await runManage(
      w.ctx,
      event(job),
      stepRunner(w.clock, {
        onStep: (name) => {
          steps.push(name);
          onStep?.(name);
        },
      }).step,
    );
    expect(w.job(job)?.status).toBe("done");
  };
  const n = names(id, ENV);
  const script = () => w.fake.script(NAMESPACES[ENV], n.script);
  const d1 = w.install(id)?.d1_id as string;
  const db = w.fake.d1.get(d1)?.db;
  return {
    w,
    id,
    n,
    control,
    run,
    script,
    db,
    d1,
    dedicated,
    shared,
    steps,
    transfer,
    snapshot: () => snapshot,
    hosts: () => w.hosts(slug),
  };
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
  expect(w.install(id)).toMatchObject({ d1_id: null, kv_id: null });
  expect(w.fake.d1.has(d1)).toBe(false);
  expect(w.fake.r2.has(n.r2)).toBe(false);
});

it("refuses legacy KV and directory refresh tokens unless explicitly reset", async () => {
  const { w, id, run, db, hosts, snapshot } = await setup();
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
  db?.exec(
    "insert into directory_state(key,value) values ('pending.refresh','encrypted'),('binding','old'),('grant.sub','sub')",
  );
  w.fake.onScheduled = async (_, cron) => {
    if (cron === "oa:directory-disconnect") throw new Error("offline");
  };
  await run("migrate_to_shared", true);
  expect(
    w.fake.scheduledCalls.some((c) => c.cron === "oa:directory-disconnect"),
  ).toBe(true);
  expect(snapshot().find((t) => t.name === "directory_state")?.rows).toEqual(
    [],
  );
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

it("keeps retirement and identity protections when clearing encrypted grants", () => {
  const data: Snapshot = [
    {
      name: "directory_state",
      columns: ["key", "value"],
      rows: [
        ["sync.state", "customer_mismatch"],
        ["binding.prior", "prior"],
        ["tenant.retire", "unfinished"],
        ["tenant.retired", "retired"],
        ["pending.refresh", "cipher"],
        ["refresh", "cipher"],
      ],
    },
  ];
  resetDirectory(data);
  expect(data[0]?.rows).toHaveLength(4);
  expect(JSON.stringify(data)).not.toContain("cipher");
});

it.each(["bookmark", "version"])(
  "aborts on %s drift without rotating either registry",
  async (which) => {
    const { w, id, run, control, hosts } = await setup();
    const before = [w.regId, w.dirId].map((key) => [...w.fake.kvValues(key)]);
    if (which === "bookmark") w.fake.bookmarkNumbered = true;
    else control.version.mockResolvedValueOnce(V1).mockResolvedValue("0.999.0");
    await expect(run("migrate_to_shared")).rejects.toThrow();
    expect(hosts()).toEqual([id, id]);
    expect(w.status(id)?.serving_mode).toBe("serving");
    expect([w.regId, w.dirId].map((key) => [...w.fake.kvValues(key)])).toEqual(
      before,
    );
  },
);

it("resumes before opening the gate, then retries partial HOSTS publication", async () => {
  const { w, id, hosts } = await setup();
  const jobId = seedJob(w, {
    kind: "update",
    installId: id,
    status: "running",
    args: { action: "migrate_to_shared" },
  });
  const job = {
    jobId,
    installId: id,
    kind: "migrate_to_shared" as const,
    allowDirectoryReset: false,
  };
  w.db
    .prepare(
      "UPDATE install_lifecycle SET serving_mode='paused' WHERE install_id=?",
    )
    .run(id);
  const map = w.fake.kvValues(w.hostsId);
  for (const key of map.keys()) map.set(key, `paused:${id}`);
  w.fake.onScheduled = async () => {
    throw new Error("resume down");
  };
  await expect(restoreSource(w.ctx, job)).rejects.toThrow("resume");
  expect(hosts()).toEqual([`paused:${id}`, `paused:${id}`]);
  expect(w.status(id)?.serving_mode).toBe("paused");
  w.fake.onScheduled = async () => undefined;
  const kv = w.ctx.env.HOSTS as KVNamespace;
  const put = kv.put.bind(kv);
  vi.spyOn(kv, "put").mockImplementationOnce(async (k, v) => {
    expect(w.status(id)?.serving_mode).toBe("serving");
    await put(k, v);
    throw new Error("lost reply");
  });
  await expect(restoreSource(w.ctx, job)).rejects.toThrow("lost reply");
  await restoreSource(w.ctx, job);
  expect(hosts()).toEqual([id, id]);
});

it("holds the job across exhausted recovery retries until the source serves again", async () => {
  const { w, id, hosts, control, run, steps } = await setup();
  let failures = 0;
  control.verifySnapshot.mockImplementationOnce(async () => {
    w.fake.onScheduled = async () => {
      if (++failures <= 18) throw new Error("resume unavailable");
    };
    throw new Error("abort");
  });
  await expect(run("migrate_to_shared")).rejects.toThrow();
  expect(steps).toContain("restore_source_1");
  expect(w.status(id)).toMatchObject({
    serving_mode: "serving",
    active_job_id: null,
  });
  expect(hosts()).toEqual([id, id]);
});

it.each([404, 405])(
  "restores dedicated if source DO export returns %i",
  async (status) => {
    const { w, id, hosts, run, transfer } = await setup();
    transfer.mockResolvedValueOnce(new Response(null, { status }));
    await expect(run("migrate_to_shared")).rejects.toThrow();
    expect(hosts()).toEqual([id, id]);
    expect(
      w.db.prepare("SELECT error_message FROM jobs WHERE kind='update'").get()
        ?.error_message,
    ).toContain("upgrade install first");
  },
);

const payload = (kind: DoKind): DoSnapshot => ({
  kind,
  empty: false,
  tables: [{ name: "state", rows: [[1]] }],
  sha256: "a".repeat(64),
});
it("rejects a DO checksum mismatch and restores the dedicated source", async () => {
  const { id, run, hosts, control, transfer } = await setup();
  transfer.mockResolvedValueOnce(Response.json(payload("bus_hub")));
  control.importDo.mockResolvedValueOnce({ sha256: "bad" });
  await expect(run("migrate_to_shared")).rejects.toThrow();
  expect(hosts()).toEqual([id, id]);
});

it("moves nonempty runtime, document and bus objects in bounded steps, then purges both topologies", async () => {
  const {
    id,
    w,
    run,
    db,
    script,
    shared,
    dedicated,
    steps,
    control,
    d1,
    n,
    snapshot,
  } = await setup();
  const user = db?.prepare("select id from users limit 1").get()?.id as string;
  db?.prepare(
    "INSERT INTO artifacts(id,owner_id,title,format,doc,created_at,updated_at) VALUES('doc',?,'proof','markdown',1,1,1)",
  ).run(user);
  for (let i = 0; i < 51; i++)
    db?.prepare(
      "INSERT INTO artifacts(id,owner_id,title,format,created_at,updated_at) VALUES(?,?,'proof','html',1,1)",
    ).run(`a${i}`, user);
  dedicated.set("artifact_runtime/a0", payload("artifact_runtime"));
  dedicated.set("doc_room/doc", payload("doc_room"));
  dedicated.set(`bus_hub/bus:${user}`, payload("bus_hub"));
  await run("migrate_to_shared");
  expect(
    steps.filter((s) => s.startsWith("do_artifact_runtime_")),
  ).toHaveLength(3);
  expect(shared).toEqual(dedicated);
  expect(control.importDo).toHaveBeenCalledTimes(3);
  dedicated.clear();
  script()?.secrets.set("TURNSTILE_SECRET", "stale");
  await run("migrate_to_dedicated");
  expect(script()?.secrets.has("TURNSTILE_SECRET")).toBe(false);
  expect(dedicated).toEqual(shared);
  expect(shared.size).toBe(3);
  const sealed = () =>
    w.db
      .prepare("SELECT sealed FROM shared_workspaces WHERE install_id=?")
      .get(id);
  expect(sealed()).toBeDefined();
  await run("delete");
  expect(sealed()).toBeDefined();
  control.purge.mockResolvedValueOnce(false);
  await run("purge");
  expect(control.purge).toHaveBeenCalledTimes(2);
  expect(sealed()).toBeUndefined();
  expect(shared.size).toBe(0);
  expect(snapshot()).toHaveLength(0);
  expect(script()).toBeUndefined();
  expect(w.fake.d1.has(d1)).toBe(false);
  expect(w.fake.r2.has(n.r2)).toBe(false);
});

it("retries the status check after a lost commit reply and publishes the committed target", async () => {
  const { w, id, run, steps, hosts } = await setup();
  const db = w.ctx.env.PLATFORM_DB;
  const batch = db.batch.bind(db);
  let failRead = true;
  await run("migrate_to_shared", false, (name) => {
    if (name === "commit_topology")
      vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
        await batch(statements);
        throw new Error("lost commit response");
      });
    if (name === "cutover_status" && failRead) {
      failRead = false;
      vi.spyOn(db, "prepare").mockImplementationOnce(() => {
        throw new Error("read unavailable");
      });
    }
  });
  expect(steps.filter((s) => s === "cutover_status")).toHaveLength(2);
  expect(steps).not.toContain("restore_source");
  expect(hosts()).toEqual([`shared:${id}`, `shared:${id}`]);
  expect(w.status(id)?.serving_mode).toBe("serving");
});

it("transfers DOs within a page with bounded concurrency and stops scheduling on failure", async () => {
  const { w, id, run, db, dedicated, shared, transfer, hosts } = await setup();
  const user = db?.prepare("select id from users limit 1").get()?.id as string;
  for (let i = 0; i < 12; i++) {
    const artId = `c${String(i).padStart(2, "0")}`;
    db?.prepare(
      "INSERT INTO artifacts(id,owner_id,title,format,created_at,updated_at) VALUES(?,?,'proof','html',1,1)",
    ).run(artId, user);
    dedicated.set(`artifact_runtime/${artId}`, payload("artifact_runtime"));
  }
  const origTransfer = transfer.getMockImplementation();
  if (!origTransfer) throw new Error("missing transfer mock");
  let inFlight = 0;
  let maxInFlight = 0;
  const releases: Array<() => void> = [];
  let reachedCapResolve: (() => void) | null = null;
  const reachedCap = new Promise<void>((resolve) => {
    reachedCapResolve = resolve;
  });
  transfer.mockImplementation(async (url: string, init: RequestInit) => {
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    if (inFlight === 6) reachedCapResolve?.();
    if (inFlight <= 6 && releases.length < 6) {
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
    }
    try {
      return await origTransfer(url, init);
    } finally {
      inFlight--;
    }
  });
  const migratePromise = run("migrate_to_shared");
  await reachedCap;
  expect(maxInFlight).toBe(6);
  for (const release of releases) release();
  await migratePromise;
  expect(maxInFlight).toBe(6);
  expect(shared.size).toBe(12);
  const doneAudit = w.db
    .prepare(
      "SELECT detail FROM hosted_audit WHERE install_id=? AND action='job.done' ORDER BY id DESC LIMIT 1",
    )
    .get(id) as { detail: string } | undefined;
  expect(JSON.parse(doneAudit?.detail ?? "{}").doCopied).toBe(12);

  // Move back to dedicated, then fail on migrate_to_shared and verify fail-fast
  transfer.mockImplementation(origTransfer);
  await run("migrate_to_dedicated");
  let started = 0;
  let failGate!: () => void;
  const failGates: Array<() => void> = [];
  let failBatchReadyResolve: (() => void) | null = null;
  const failBatchReady = new Promise<void>((resolve) => {
    failBatchReadyResolve = resolve;
  });
  transfer.mockImplementation(async (url: string, init: RequestInit) => {
    const n = ++started;
    if (n <= 6) {
      if (n === 6) failBatchReadyResolve?.();
      await new Promise<void>((resolve) => {
        if (n === 1) failGate = resolve;
        else failGates.push(resolve);
      });
      if (n === 1) return new Response(null, { status: 500 });
    }
    return await origTransfer(url, init);
  });
  let failSettled = false;
  const failPromise = run("migrate_to_shared");
  failPromise.then(
    () => {
      failSettled = true;
    },
    () => {
      failSettled = true;
    },
  );
  await failBatchReady;
  failGate();
  // Drain microtasks so worker 1 reaches catch and sets hasFailed before releasing workers 2..6
  for (let t = 0; t < 20; t++) await Promise.resolve();
  expect(failSettled).toBe(false);
  for (const release of failGates) release();
  await expect(failPromise).rejects.toThrow();
  expect(started).toBe(6);
  expect(hosts()).toEqual([id, id]);
});
