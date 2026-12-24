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
import {
  resetDirectory,
  resetRecallLedger,
  restoreSource,
} from "../../src/migrate.js";
import { WorkspaceWakeConfig, workspace } from "../../src/tenant-config.js";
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
  const dispatcher = w.env.DISPATCHER;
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

it.each([
  { retired: true, bound: false },
  { retired: false, bound: false },
  { retired: true, bound: true },
])(
  "purges retained storage with retired=$retired and bound=$bound",
  async ({ retired, bound }) => {
    const { w, id, run, script, d1, n, control } = await setup();
    await run("migrate_to_shared");
    await run("delete");
    const start = w.fake.log.length;
    expect(script()).toBeDefined();
    if (!bound) delete w.ctx.env.DISPATCHER;
    if (retired) w.ctx.env.DISPATCH_NAMESPACE_RETIRED = "1";
    if (retired && !bound) {
      // Operations already emptied the namespace. Even a settings GET
      // would require access to a service the account no longer has.
      expect(w.fake.scripts.delete(`${NAMESPACES[ENV]}/${n.script}`)).toBe(
        true,
      );
    }
    await run("purge");
    const calls = w.fake.log
      .slice(start)
      .filter((e) => e.path.includes("/dispatch/namespaces/"));
    if (retired && !bound) expect(calls).toEqual([]);
    else expect(calls.some((e) => e.method === "DELETE")).toBe(true);
    expect(script()).toBeUndefined();
    expect(control.purge).toHaveBeenCalledWith(id);
    expect(w.fake.d1.has(d1)).toBe(false);
    expect(w.fake.r2.has(n.r2)).toBe(false);
    expect(w.install(id)).toMatchObject({
      state: "deleted",
      d1_id: null,
      kv_id: null,
    });
  },
);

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
it.each([
  "migrate_to_dedicated",
  "drain",
  "transfer_database",
  "commit_topology",
])(
  "restores a shared source when a replay loses dispatch before %s",
  async (evictBefore) => {
    const { w, id, run, hosts } = await setup();
    await run("migrate_to_shared");
    const job = seedJob(w, {
      kind: "update",
      installId: id,
      args: {
        action: "migrate_to_dedicated",
        reason: "migration test",
        allowDirectoryReset: false,
      },
    });
    const results = new Map<string, unknown>();
    const first = stepRunner(w.clock, { results, evictBefore });
    void runManage(w.ctx, event(job), first.step);
    await first.evicted;
    const paused =
      evictBefore === "transfer_database" || evictBefore === "commit_topology";
    expect(w.status(id)?.serving_mode).toBe(paused ? "paused" : "serving");
    delete w.ctx.env.DISPATCHER;
    const replay = stepRunner(w.clock, { results });
    await expect(runManage(w.ctx, event(job), replay.step)).rejects.toThrow();
    expect(w.job(job)).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    expect(w.install(id)?.topology).toBe("shared");
    expect(w.status(id)).toMatchObject({
      serving_mode: "serving",
      active_job_id: null,
    });
    expect(hosts()).toEqual([`shared:${id}`, `shared:${id}`]);
    if (paused)
      expect(replay.log.map((s) => s.name)).toContain("restore_source");
  },
);

it("refuses promotion before pausing or exporting the shared source when dispatch is disabled", async () => {
  const { w, id, run, control } = await setup();
  await run("migrate_to_shared");
  delete w.ctx.env.DISPATCHER;
  const before = w.fake.writes().length;
  await expect(run("migrate_to_dedicated")).rejects.toThrow(/invalid_state/);
  expect(w.install(id)?.topology).toBe("shared");
  expect(w.status(id)?.serving_mode).toBe("serving");
  expect(control.exportSnapshot).not.toHaveBeenCalled();
  expect(w.fake.writes()).toHaveLength(before);
});
it("drains shared directory sync before export and refuses a retained dedicated wake", async () => {
  const { w, id, run, control } = await setup();
  const wake = new WorkspaceWakeConfig({} as ExecutionContext, w.ctx.env);
  const read = () =>
    wake.fetch(new Request(`https://config.internal/workspaces/${id}`));
  await run("migrate_to_shared");
  expect(await (await read()).json()).toMatchObject({ serving: true });
  const drain = vi.fn(async () => {
    expect(await (await read()).json()).toMatchObject({ serving: false });
    expect(control.exportSnapshot).not.toHaveBeenCalled();
  });
  control.run.mockImplementationOnce(drain);
  await run("migrate_to_dedicated");
  expect(drain).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ installId: id }),
    "oa:close-sockets",
    expect.any(Number),
  );
  expect(control.exportSnapshot).toHaveBeenCalled();
  expect((await read()).status).toBe(404);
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
    "BYOK_ENCRYPTION_KEY",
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

const RECALL_TABLES = [
  "recall_vectors",
  "user_word_vectors",
  "user_word_vector_deletes",
  "user_words_embed_queue",
] as const;

const RECALL_SETTINGS = [
  "memory_embed_cursor",
  "memory_prune_cursor",
  "user_words_embed_paused_until",
  "user_words_reconcile_at",
  "user_words_reconcile_cursor",
  "user_words_reset_pending",
  "recall:purge",
] as const;

it("resetRecallLedger empties recall tables and drops recall settings while preserving unrelated state", () => {
  const data: Snapshot = [
    {
      name: "recall_vectors",
      columns: ["vector_id", "physical_id", "artifact_id", "user_id"],
      rows: [
        ["v1", "shared:inst:v1", "a1", "u1"],
        ["v2", "shared:inst:v2", "a2", "u1"],
      ],
    },
    {
      name: "user_word_vectors",
      columns: [
        "_rowid_",
        "vector_id",
        "artifact_id",
        "comment_id",
        "user_id",
        "kind",
        "at",
        "rev",
        "model",
        "fa",
        "ga",
      ],
      rows: [[1, "v1", "a1", "", "u1", "note", "2026-01-01", "", "m", "", ""]],
    },
    {
      name: "user_word_vector_deletes",
      columns: ["vector_id"],
      rows: [["v-del"]],
    },
    {
      name: "user_words_embed_queue",
      columns: ["artifact_id", "comment_id", "user_id", "kind", "attempts"],
      rows: [["a1", "", "u1", "note", 2]],
    },
    {
      name: "settings",
      columns: ["_rowid_", "key", "value"],
      rows: [
        [1, "workspace_name", "Acme"],
        ...RECALL_SETTINGS.map((key, i) => [i + 2, key, `val-${i}`]),
        [99, "custom_flag", "enabled"],
      ],
    },
    {
      name: "artifacts",
      columns: ["_rowid_", "id", "title"],
      rows: [[1, "a1", "Keep me"]],
    },
  ];

  resetRecallLedger(data);

  for (const name of RECALL_TABLES) {
    expect(data.find((t) => t.name === name)?.rows).toEqual([]);
  }
  expect(data.find((t) => t.name === "settings")?.rows).toEqual([
    [1, "workspace_name", "Acme"],
    [99, "custom_flag", "enabled"],
  ]);
  expect(data.find((t) => t.name === "artifacts")?.rows).toEqual([
    [1, "a1", "Keep me"],
  ]);
});

it("resetRecallLedger empties library search tables and strips library:* settings while preserving unrelated keys", () => {
  const LIBRARY_TABLES = [
    "library_search_state",
    "library_search_changes",
    "library_search_cursors",
  ] as const;
  const LIBRARY_SETTINGS = [
    "library:index",
    "library:sweep",
    "library:checked_at",
    "library:paused_until",
    "library:future_cursor",
  ] as const;

  const data: Snapshot = [
    {
      name: "library_search_state",
      columns: [
        "artifact_id",
        "source_seq",
        "indexed_seq",
        "projection_hash",
        "active_id",
        "priority",
        "due_at",
        "attempts",
      ],
      rows: [["a1", 2, 2, "hash-1", "l:vec-1", 0, 0, 0]],
    },
    {
      name: "library_search_changes",
      columns: ["artifact_id"],
      rows: [["a1"], ["a2"]],
    },
    {
      name: "library_search_cursors",
      columns: ["id", "user_id", "digest", "results", "expires_at"],
      rows: [["cur-1", "u1", "dig-1", '["a1","a2"]', 9999999999]],
    },
    {
      name: "settings",
      columns: ["_rowid_", "key", "value"],
      rows: [
        [1, "theme", "dark"],
        [2, "org.name", "Acme"],
        [3, "library_non_prefixed", "keep"],
        ...LIBRARY_SETTINGS.map((key, i) => [i + 10, key, `val-${i}`]),
        [99, "recall:purge", "1"],
      ],
    },
    {
      name: "artifacts",
      columns: ["_rowid_", "id", "title"],
      rows: [[1, "a1", "Keep me"]],
    },
  ];

  resetRecallLedger(data);

  for (const name of LIBRARY_TABLES) {
    expect(data.find((t) => t.name === name)?.rows).toEqual([]);
  }
  expect(data.find((t) => t.name === "settings")?.rows).toEqual([
    [1, "theme", "dark"],
    [2, "org.name", "Acme"],
    [3, "library_non_prefixed", "keep"],
  ]);
  expect(data.find((t) => t.name === "artifacts")?.rows).toEqual([
    [1, "a1", "Keep me"],
  ]);
});

it("resetRecallLedger handles missing recall or settings tables gracefully", () => {
  const withoutRecall: Snapshot = [
    {
      name: "users",
      columns: ["_rowid_", "id", "email"],
      rows: [[1, "u1", "owner@example.com"]],
    },
    {
      name: "recall_vectors",
      columns: ["vector_id"],
      rows: [["v1"]],
    },
  ];
  resetRecallLedger(withoutRecall);
  expect(withoutRecall.find((t) => t.name === "recall_vectors")?.rows).toEqual(
    [],
  );
  expect(withoutRecall.find((t) => t.name === "users")?.rows).toEqual([
    [1, "u1", "owner@example.com"],
  ]);

  const emptySchema: Snapshot = [
    {
      name: "users",
      columns: ["id"],
      rows: [["u1"]],
    },
  ];
  expect(() => resetRecallLedger(emptySchema)).not.toThrow();
  expect(emptySchema[0]?.rows).toEqual([["u1"]]);

  const badSettings: Snapshot = [
    {
      name: "settings",
      columns: ["name", "value"],
      rows: [["recall:purge", "1"]],
    },
  ];
  expect(() => resetRecallLedger(badSettings)).toThrow("invalid_state");
});

it("resets recall ledger on destination in both migration directions without touching retained source", async () => {
  const { w, id, run, db, snapshot, hosts } = await setup();
  if (!db) throw new Error("missing dedicated db");
  const user = db.prepare("SELECT id FROM users LIMIT 1").get()?.id as string;
  db.prepare(
    "INSERT INTO artifacts(id,owner_id,title,format,created_at,updated_at) VALUES('art-recall',?,'Recall Doc','html',1,1)",
  ).run(user);
  db.prepare(
    "INSERT INTO user_word_vectors(vector_id,artifact_id,comment_id,user_id,kind,at,rev,model,fa,ga) VALUES('ded-v1','art-recall','',?,'note','2026-01-01','','m','','')",
  ).run(user);
  db.prepare(
    "INSERT INTO user_word_vector_deletes(vector_id) VALUES('ded-del-1')",
  ).run();
  db.prepare(
    "INSERT INTO user_words_embed_queue(artifact_id,comment_id,user_id,kind,attempts) VALUES('art-recall','',?,'note',1)",
  ).run(user);
  db.prepare(
    "INSERT OR REPLACE INTO recall_vectors(vector_id,physical_id,artifact_id,user_id) VALUES('ded-v2','ded-phys-2','art-recall',?)",
  ).run(user);
  for (const key of RECALL_SETTINGS) {
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)").run(
      key,
      `ded-${key}`,
    );
  }
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)").run(
    "workspace_banner",
    "keep-ded",
  );

  // 1) dedicated -> shared: destination shared snapshot is reset; retained dedicated D1 is untouched.
  await run("migrate_to_shared");
  expect(w.install(id)?.topology).toBe("shared");
  for (const table of RECALL_TABLES) {
    expect(snapshot().find((t) => t.name === table)?.rows).toEqual([]);
    const sourceCount = (
      db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }
    ).n;
    expect(sourceCount).toBeGreaterThan(0);
  }
  const sharedSettings = snapshot().find((t) => t.name === "settings");
  const sharedKeyIdx = sharedSettings?.columns.indexOf("key") ?? -1;
  expect(sharedKeyIdx).toBeGreaterThanOrEqual(0);
  const sharedSettingKeys = (sharedSettings?.rows ?? []).map(
    (r) => r[sharedKeyIdx],
  );
  for (const key of RECALL_SETTINGS) {
    expect(sharedSettingKeys).not.toContain(key);
    expect(
      db.prepare("SELECT value FROM settings WHERE key=?").get(key),
    ).toEqual({ value: `ded-${key}` });
  }
  expect(sharedSettingKeys).toContain("workspace_banner");

  // 2) Populate shared WorkspaceDbDO recall ledger (as accumulated while serving on shared),
  //    then migrate shared -> dedicated.
  const sharedSnap = snapshot();
  const findTable = (name: string) => {
    const t = sharedSnap.find((tbl) => tbl.name === name);
    if (!t) throw new Error(`missing table ${name}`);
    return t;
  };
  const makeRow = (name: string, values: Record<string, string | number>) =>
    findTable(name).columns.map((col) =>
      col in values ? values[col] : col === "checked_at" ? 0 : null,
    );
  findTable("recall_vectors").rows.push(
    makeRow("recall_vectors", {
      vector_id: "sh-v1",
      physical_id: `${id}:sh-v1`,
      artifact_id: "art-recall",
      user_id: user,
      checked_at: 0,
    }),
  );
  findTable("user_word_vectors").rows.push(
    makeRow("user_word_vectors", {
      _rowid_: 1,
      vector_id: "sh-v1",
      artifact_id: "art-recall",
      comment_id: "",
      user_id: user,
      kind: "note",
      at: "2026-02-01",
      rev: "",
      model: "m",
      fa: "",
      ga: "",
    }),
  );
  findTable("user_word_vector_deletes").rows.push(
    makeRow("user_word_vector_deletes", { vector_id: "sh-del-1" }),
  );
  findTable("user_words_embed_queue").rows.push(
    makeRow("user_words_embed_queue", {
      artifact_id: "art-recall",
      comment_id: "",
      user_id: user,
      kind: "note",
      attempts: 3,
    }),
  );
  const settingsTable = findTable("settings");
  const nextRowId =
    settingsTable.rows.reduce(
      (max, r) => (typeof r[0] === "number" && r[0] > max ? r[0] : max),
      0,
    ) + 1;
  for (const [i, key] of RECALL_SETTINGS.entries()) {
    settingsTable.rows.push(
      makeRow("settings", {
        _rowid_: nextRowId + i,
        key,
        value: `sh-${key}`,
      }),
    );
  }
  settingsTable.rows.push(
    makeRow("settings", {
      _rowid_: nextRowId + RECALL_SETTINGS.length,
      key: "shared_setting",
      value: "keep-shared",
    }),
  );
  const retainedBefore = structuredClone(sharedSnap);

  await run("migrate_to_dedicated");
  expect(w.install(id)?.topology).toBe("dedicated");
  expect(hosts()).toEqual([id, id]);

  // Destination dedicated D1 has empty recall tables and no recall settings,
  // while preserving unrelated settings and artifacts.
  for (const table of RECALL_TABLES) {
    const destCount = (
      db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }
    ).n;
    expect(destCount).toBe(0);
  }
  for (const key of RECALL_SETTINGS) {
    expect(
      db.prepare("SELECT value FROM settings WHERE key=?").get(key),
    ).toBeUndefined();
  }
  expect(
    db.prepare("SELECT value FROM settings WHERE key='shared_setting'").get(),
  ).toEqual({ value: "keep-shared" });
  expect(
    db.prepare("SELECT title FROM artifacts WHERE id='art-recall'").get(),
  ).toEqual({ title: "Recall Doc" });

  // CRITICAL: Retained source WorkspaceDbDO snapshot is completely untouched
  // so purgeRetainedShared still drains its vectors from oa-p-shared-recall.
  expect(snapshot()).toEqual(retainedBefore);
});

it("aborts migrate_to_dedicated if retained shared source drifts before commit", async () => {
  const { w, id, run, snapshot, hosts } = await setup();
  await run("migrate_to_shared");
  const settingsTable = snapshot().find((t) => t.name === "settings");
  if (!settingsTable) throw new Error("missing settings table");
  const baseRowId =
    settingsTable.rows.reduce(
      (max, r) => (typeof r[0] === "number" && r[0] > max ? r[0] : max),
      0,
    ) + 1;
  settingsTable.rows.push(
    settingsTable.columns.map((col) =>
      col === "_rowid_" ? baseRowId : col === "key" ? "recall:purge" : "1",
    ),
  );
  let mutated = false;
  await expect(
    run("migrate_to_dedicated", false, (stepName) => {
      if (stepName === "commit_topology" && !mutated) {
        mutated = true;
        settingsTable.rows.push(
          settingsTable.columns.map((col) =>
            col === "_rowid_"
              ? baseRowId + 1
              : col === "key"
                ? "drift_key"
                : "late",
          ),
        );
      }
    }),
  ).rejects.toThrow();
  expect(w.install(id)?.topology).toBe("shared");
  expect(hosts()).toEqual([`shared:${id}`, `shared:${id}`]);
});

it("refuses dedicated->shared when active ai_byok_credentials exist, allows tombstones, and mints a fresh BYOK_ENCRYPTION_KEY", async () => {
  const { w, id, run, db, hosts } = await setup();
  db?.exec(`CREATE TABLE IF NOT EXISTS ai_byok_credentials (
    scope_owner TEXT PRIMARY KEY NOT NULL,
    provider TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    model TEXT NOT NULL,
    key_ciphertext TEXT,
    key_version TEXT,
    key_last4 TEXT,
    fallback_to_oa_credits INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL,
    tombstone INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db?.exec(`INSERT INTO ai_byok_credentials
    (scope_owner, provider, endpoint, model, key_ciphertext, key_version, key_last4, fallback_to_oa_credits, revision, tombstone, created_at, updated_at)
    VALUES ('org', 'openai', 'https://api.openai.com/v1', 'gpt-4o', '1.sealedcipher', '1', '1234', 0, 1, 0, 1, 1)`);

  // Pre-flight refuses fail-closed without pausing or touching HOSTS.
  await expect(run("migrate_to_shared")).rejects.toThrow();
  expect(w.install(id)?.topology).toBe("dedicated");
  expect(w.status(id)?.serving_mode).toBe("serving");
  expect(hosts()).toEqual([id, id]);
  const refusedAudit = w.db
    .prepare(
      "SELECT detail FROM hosted_audit WHERE install_id=? AND action='job.refused' ORDER BY id DESC LIMIT 1",
    )
    .get(id) as { detail: string } | undefined;
  expect(JSON.parse(refusedAudit?.detail ?? "{}")).toMatchObject({
    code: "byok_credentials_active",
  });

  // Removing the key (converting row to a tombstone) allows migration to succeed.
  db?.exec(
    "UPDATE ai_byok_credentials SET key_ciphertext=NULL, key_version=NULL, key_last4=NULL, fallback_to_oa_credits=0, revision=2, tombstone=1 WHERE scope_owner='org'",
  );
  await run("migrate_to_shared");
  expect(w.install(id)?.topology).toBe("shared");
  const { data } = await workspace(w.ctx.env, id, "serve");
  expect(data.tenant.vars.BYOK_ENCRYPTION_KEY).toMatch(/^[A-Za-z0-9_-]{64}$/);
});

it("catches active ai_byok_credentials inserted between pre-flight and transfer_database and restores dedicated source", async () => {
  const { w, id, run, db, hosts } = await setup();
  db?.exec(`CREATE TABLE IF NOT EXISTS ai_byok_credentials (
    scope_owner TEXT PRIMARY KEY NOT NULL,
    provider TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    model TEXT NOT NULL,
    key_ciphertext TEXT,
    key_version TEXT,
    key_last4 TEXT,
    fallback_to_oa_credits INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL,
    tombstone INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  let inserted = false;
  await expect(
    run("migrate_to_shared", false, (stepName) => {
      if (stepName === "transfer_database" && !inserted) {
        inserted = true;
        db?.exec(`INSERT INTO ai_byok_credentials
          (scope_owner, provider, endpoint, model, key_ciphertext, key_version, key_last4, fallback_to_oa_credits, revision, tombstone, created_at, updated_at)
          VALUES ('org', 'anthropic', 'https://api.anthropic.com', 'claude-sonnet-4-5', '1.latecipher', '1', '5678', 0, 1, 0, 2, 2)`);
      }
    }),
  ).rejects.toThrow();
  expect(w.install(id)?.topology).toBe("dedicated");
  expect(w.status(id)?.serving_mode).toBe("serving");
  expect(hosts()).toEqual([id, id]);
});

it("backfills BYOK_ENCRYPTION_KEY on shared->dedicated if absent in legacy sealed config, and refuses active BYOK rotation", async () => {
  const { w, id, run, script, hosts } = await setup();
  const { seal } = await import("../../src/tenant-config.js");
  await run("migrate_to_shared");

  // Active BYOK rotation on shared refuses promotion fail-closed so rotation vars aren't dropped.
  const current = (await workspace(w.ctx.env, id, "manage")).data;
  w.db.prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?").run(
    await seal(w.ctx.env, {
      ...current,
      tenant: {
        installId: id,
        vars: {
          ...current.tenant.vars,
          BYOK_ENCRYPTION_KEY_VERSION: "2",
          BYOK_ENCRYPTION_KEY_PREVIOUS: "p".repeat(64),
          BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION: "1",
        },
      },
    }),
    id,
  );
  await expect(run("migrate_to_dedicated")).rejects.toThrow();
  expect(w.install(id)?.topology).toBe("shared");
  expect(hosts()).toEqual([`shared:${id}`, `shared:${id}`]);
  const refusedAudit = w.db
    .prepare(
      "SELECT detail FROM hosted_audit WHERE install_id=? AND action='job.refused' ORDER BY id DESC LIMIT 1",
    )
    .get(id) as { detail: string } | undefined;
  expect(JSON.parse(refusedAudit?.detail ?? "{}")).toMatchObject({
    code: "byok_rotation_active",
  });

  // Legacy shared workspace lacking BYOK_ENCRYPTION_KEY gets a fresh 64-char key on promotion.
  const { BYOK_ENCRYPTION_KEY: _drop, ...legacyVars } = current.tenant.vars;
  w.db.prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?").run(
    await seal(w.ctx.env, {
      ...current,
      tenant: { installId: id, vars: legacyVars },
    }),
    id,
  );
  await run("migrate_to_dedicated");
  expect(w.install(id)?.topology).toBe("dedicated");
  expect(script()?.secrets.get("BYOK_ENCRYPTION_KEY")).toMatch(
    /^[A-Za-z0-9_-]{64}$/,
  );
});

it("refuses shared->dedicated when BYOK_ENCRYPTION_KEY is absent and exported snapshot has active ai_byok_credentials, retaining shared source; allows empty and tombstone-only snapshots", async () => {
  const { seal } = await import("../../src/tenant-config.js");
  const BYOK_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ai_byok_credentials (
    scope_owner TEXT PRIMARY KEY NOT NULL,
    provider TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    model TEXT NOT NULL,
    key_ciphertext TEXT,
    key_version TEXT,
    key_last4 TEXT,
    fallback_to_oa_credits INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL,
    tombstone INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;

  for (const fixture of [
    "active_row",
    "empty_table",
    "tombstone_only",
  ] as const) {
    const { w, id, run, db, script, hosts } = await setup();
    db?.exec(BYOK_TABLE_SQL);
    if (fixture === "tombstone_only") {
      db?.exec(`INSERT INTO ai_byok_credentials
        (scope_owner, provider, endpoint, model, key_ciphertext, key_version, key_last4, fallback_to_oa_credits, revision, tombstone, created_at, updated_at)
        VALUES ('org', 'openai', 'https://api.openai.com/v1', 'gpt-4o', NULL, NULL, NULL, 0, 2, 1, 1, 2)`);
    }
    await run("migrate_to_shared");
    // Strip BYOK_ENCRYPTION_KEY from sealed config to simulate a legacy shared install.
    const current = (await workspace(w.ctx.env, id, "manage")).data;
    const { BYOK_ENCRYPTION_KEY: _drop, ...legacyVars } = current.tenant.vars;
    w.db
      .prepare("UPDATE shared_workspaces SET sealed=? WHERE install_id=?")
      .run(
        await seal(w.ctx.env, {
          ...current,
          tenant: { installId: id, vars: legacyVars },
        }),
        id,
      );

    if (fixture === "active_row") {
      // Inject an active credential into the exported shared snapshot.
      const prevExport = w.ctx.env.SHARED_CONTROL?.exportSnapshot;
      if (!prevExport) throw new Error("missing exportSnapshot");
      const { readSnapshot, snapshotStream } = await import("@oa/provision");
      w.ctx.env.SHARED_CONTROL!.exportSnapshot = async (installId: string) => {
        const snap = await readSnapshot(await prevExport(installId));
        const byokTable = snap.find((t) => t.name === "ai_byok_credentials");
        if (!byokTable) throw new Error("missing ai_byok_credentials table");
        byokTable.rows.push(
          byokTable.columns.map((col) => {
            if (col === "scope_owner") return "org";
            if (col === "provider") return "openai";
            if (col === "endpoint") return "https://api.openai.com/v1";
            if (col === "model") return "gpt-4o";
            if (col === "key_ciphertext") return "1.sealedcipher";
            if (col === "key_version") return "1";
            if (col === "key_last4") return "1234";
            if (col === "fallback_to_oa_credits") return 0;
            if (col === "revision") return 1;
            if (col === "tombstone") return 0;
            return 1;
          }),
        );
        return snapshotStream(snap);
      };

      await expect(run("migrate_to_dedicated")).rejects.toThrow();
      expect(w.install(id)?.topology).toBe("shared");
      expect(w.status(id)?.serving_mode).toBe("serving");
      expect(hosts()).toEqual([`shared:${id}`, `shared:${id}`]);
      const refusedAudit = w.db
        .prepare(
          "SELECT detail FROM hosted_audit WHERE install_id=? AND action='job.refused' ORDER BY id DESC LIMIT 1",
        )
        .get(id) as { detail: string } | undefined;
      expect(JSON.parse(refusedAudit?.detail ?? "{}")).toMatchObject({
        code: "byok_key_missing_with_active_credentials",
      });
    } else {
      await run("migrate_to_dedicated");
      expect(w.install(id)?.topology).toBe("dedicated");
      expect(script()?.secrets.get("BYOK_ENCRYPTION_KEY")).toMatch(
        /^[A-Za-z0-9_-]{64}$/,
      );
    }
  }
});
