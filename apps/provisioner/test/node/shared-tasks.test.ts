import { beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMock = vi.hoisted(() => ({
  purgeTenantRecall: undefined as ReturnType<typeof vi.fn> | undefined,
  reconcileTenantRecall: undefined as ReturnType<typeof vi.fn> | undefined,
  WorkspaceDbDO: class {},
  AssistantAgent: class {
    constructor(readonly ctx: unknown) {}
  },
  BusHub: class {},
  DocRoom: class {},
  ArtifactRuntime: class {},
  DirectorySync: class {
    constructor(readonly ctx: unknown) {}
    async reset() {}
    async alarm() {}
  },
  UserPresence: class {},
  StreamHub: class {},
}));

vi.mock("@oa/server/src/env.ts", () => ({
  WORKSPACE_NAME_KEY: "workspace:name",
}));
vi.mock("@oa/server/src/index.ts", () => ({
  default: { scheduled: vi.fn() },
}));
vi.mock("@oa/server/src/multitenant/env.ts", () => ({
  withTenantEnv: vi.fn(),
}));
vi.mock("@oa/server/src/multitenant/namespace.ts", () => ({
  validInstall: (id: unknown) =>
    typeof id === "string" && /^i[a-z0-9]{11}$/.test(id),
}));
vi.mock("@oa/server/src/services/directory.ts", () => ({
  SYNC_DO_NAME: "install",
}));
vi.mock("@oa/server/src/version.gen.ts", () => ({
  VERSION: "0.526.0",
}));
vi.mock("../../../../packages/provision/src/migrate.ts", () => ({
  readSnapshot: vi.fn(),
  snapshotDigest: vi.fn(),
  snapshotStream: vi.fn(),
}));
vi.mock("../../../../packages/provision/src/selftest-revoke.ts", () => ({
  revokeAbandonedSelftestTokensInSql: vi.fn(),
}));
vi.mock("@oa/server/src/multitenant/index.ts", () => ({
  default: { fetch: vi.fn() },
  get purgeTenantRecall() {
    return runtimeMock.purgeTenantRecall;
  },
  get reconcileTenantRecall() {
    return runtimeMock.reconcileTenantRecall;
  },
  WorkspaceDbDO: runtimeMock.WorkspaceDbDO,
  AssistantAgent: runtimeMock.AssistantAgent,
  BusHub: runtimeMock.BusHub,
  DocRoom: runtimeMock.DocRoom,
  ArtifactRuntime: runtimeMock.ArtifactRuntime,
  DirectorySync: runtimeMock.DirectorySync,
  UserPresence: runtimeMock.UserPresence,
  StreamHub: runtimeMock.StreamHub,
}));

// @ts-expect-error ESM Worker adapter has no ambient .d.ts
import * as shared from "../../shared/index.mjs";

const { AssistantAgent, DirectorySync, SharedTasks, WorkspaceDbDO } = shared;

const INSTALL_ID = "i123456789ab";

it("registers the tenant AssistantAgent and erases it during purge", async () => {
  const name = `${INSTALL_ID}:assistant`;
  const remember = vi.fn();
  const { db, env } = makeEnv();
  const objects = vi
    .fn()
    .mockResolvedValueOnce([["key", { binding: "ASSISTANT_AGENT", name }]])
    .mockResolvedValue([]);
  const storage = {
    kv: {
      get: (key: string) => (key === "workspace:name" ? name : undefined),
      put: vi.fn(),
    },
    deleteAlarm: vi.fn(),
    deleteAll: vi.fn(),
  };
  const ctx = {
    storage,
    id: { equals: (id: string) => id === name },
    getWebSockets: () => [],
    blockConcurrencyWhile: (run: () => Promise<void>) => run(),
  };
  const getByName = vi.fn();
  const bindings = {
    ...env,
    WORKSPACE_DB: { getByName: () => ({ ...db, remember, objects }) },
    ASSISTANT_AGENT: { getByName, idFromName: (id: string) => id },
  };
  const agent = new AssistantAgent(ctx, bindings);
  expect(agent).toBeInstanceOf(runtimeMock.AssistantAgent);
  expect(remember).toHaveBeenCalledExactlyOnceWith(
    INSTALL_ID,
    "ASSISTANT_AGENT",
    name,
  );
  getByName.mockReturnValue(agent);
  await expect(new SharedTasks({}, bindings).purge(INSTALL_ID)).resolves.toBe(
    true,
  );
  expect(getByName).toHaveBeenCalledExactlyOnceWith(name);
  expect(storage.deleteAlarm).toHaveBeenCalledOnce();
  expect(storage.deleteAll).toHaveBeenCalledBefore(db.forget);
});

describe("shared directory drain", () => {
  it("stops only the physical tenant singleton before closing sockets", async () => {
    const maintain = vi.fn();
    const stopForLifecycle = vi.fn();
    const getByName = vi.fn(() => ({ stopForLifecycle }));
    const tasks = new SharedTasks(
      { exports: { SharedScheduled: () => ({ maintain }) } },
      { DIRECTORY_SYNC: { getByName } },
    );
    const props = { TENANT: { installId: INSTALL_ID } };
    await tasks.run(props, "oa:close-sockets", 1);
    expect(getByName).toHaveBeenCalledExactlyOnceWith(`${INSTALL_ID}:install`);
    expect(stopForLifecycle).toHaveBeenCalledBefore(maintain);
    await tasks.run(props, "oa:resume", 2);
    await tasks.run(props, "oa:directory-sync", 3);
    expect(stopForLifecycle).toHaveBeenCalledOnce();
    stopForLifecycle.mockRejectedValueOnce(new Error("stop failed"));
    await expect(tasks.run(props, "oa:close-sockets", 4)).rejects.toThrow(
      "stop failed",
    );
    expect(maintain).toHaveBeenLastCalledWith("oa:close-sockets", 4);
  });

  it("uses the native stop when the App provides it", async () => {
    const base = runtimeMock.DirectorySync.prototype;
    const stop = vi.fn();
    Object.assign(base, { stop });
    try {
      const obj = new DirectorySync(
        { storage: { kv: { get: () => true } } },
        {},
      );
      await obj.stopForLifecycle();
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(base, "stop");
    }
  });

  it("invalidates the old pin's token and cancels even a concurrent alarm's rearm", async () => {
    const storage = { kv: { get: () => true }, deleteAlarm: vi.fn() };
    const obj = new DirectorySync(
      { storage, blockConcurrencyWhile: (run: () => Promise<void>) => run() },
      {},
    );
    const base = runtimeMock.DirectorySync.prototype;
    const reset = vi.spyOn(base, "reset");
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const alarm = vi.spyOn(base, "alarm").mockReturnValueOnce(running);
    const pending = obj.alarm();
    await obj.stopForLifecycle();
    expect(reset).toHaveBeenCalledBefore(storage.deleteAlarm);
    finish();
    await pending;
    expect(storage.deleteAlarm).toHaveBeenCalledTimes(2);
    alarm.mockRestore();
    reset.mockRestore();
  });
});

function makeEnv(opts: { recallIndex?: object } = {}) {
  const db = {
    objects: vi.fn(async () => []),
    forget: vi.fn(async () => {}),
    eraseWorkspace: vi.fn(async () => {}),
  };
  const files = {
    list: vi.fn(async () => ({ objects: [], truncated: false })),
    delete: vi.fn(async () => {}),
  };
  const env = {
    WORKSPACE_DB: { getByName: vi.fn(() => db) },
    FILES: files,
    ...(opts.recallIndex ? { RECALL_INDEX: opts.recallIndex } : {}),
  };
  return { env, db, files };
}

describe("SharedTasks semantic recall purge & reconcile (P0-2)", () => {
  beforeEach(() => {
    runtimeMock.purgeTenantRecall = vi.fn(async () => true);
    runtimeMock.reconcileTenantRecall = vi.fn(async () => {});
  });

  it("drains recall vectors before erasing DOs, R2 files, or workspace SQL", async () => {
    const order: string[] = [];
    const { env, db, files } = makeEnv({ recallIndex: {} });
    runtimeMock.purgeTenantRecall = vi.fn(async () => {
      order.push("purgeTenantRecall");
      return true;
    });
    db.objects.mockImplementation(async () => {
      order.push("db.objects");
      return [];
    });
    files.list.mockImplementation(async () => {
      order.push("files.list");
      return { objects: [], truncated: false };
    });
    db.eraseWorkspace.mockImplementation(async () => {
      order.push("db.eraseWorkspace");
    });

    const tasks = new SharedTasks({}, env);
    await expect(tasks.purge(INSTALL_ID)).resolves.toBe(true);
    expect(runtimeMock.purgeTenantRecall).toHaveBeenCalledExactlyOnceWith(
      env,
      INSTALL_ID,
    );
    expect(order).toEqual([
      "purgeTenantRecall",
      "db.objects",
      "files.list",
      "db.eraseWorkspace",
    ]);
  });

  it("returns false and preserves DOs, R2, and SQL while recall purge is still settling", async () => {
    const { env, db, files } = makeEnv({ recallIndex: {} });
    runtimeMock.purgeTenantRecall = vi.fn(async () => false);
    const tasks = new SharedTasks({}, env);

    await expect(tasks.purge(INSTALL_ID)).resolves.toBe(false);
    expect(db.objects).not.toHaveBeenCalled();
    expect(files.list).not.toHaveBeenCalled();
    expect(db.eraseWorkspace).not.toHaveBeenCalled();
  });

  it("fails closed if RECALL_INDEX is bound without purgeTenantRecall", async () => {
    runtimeMock.purgeTenantRecall = undefined;
    const { env, db, files } = makeEnv({ recallIndex: {} });
    const tasks = new SharedTasks({}, env);

    await expect(tasks.purge(INSTALL_ID)).rejects.toThrow(
      "Recall purge unavailable",
    );
    expect(db.objects).not.toHaveBeenCalled();
    expect(files.list).not.toHaveBeenCalled();
    expect(db.eraseWorkspace).not.toHaveBeenCalled();
  });

  it("allows purge without purgeTenantRecall when RECALL_INDEX is not bound", async () => {
    runtimeMock.purgeTenantRecall = undefined;
    const { env, db } = makeEnv();
    const tasks = new SharedTasks({}, env);

    await expect(tasks.purge(INSTALL_ID)).resolves.toBe(true);
    expect(db.eraseWorkspace).toHaveBeenCalledOnce();
  });

  it("delegates reconcileRecall and rejects invalid inputs or missing runtime support", async () => {
    const { env } = makeEnv({ recallIndex: {} });
    const tasks = new SharedTasks({}, env);

    await tasks.reconcileRecall(INSTALL_ID, [`${INSTALL_ID}:m:abc`]);
    expect(runtimeMock.reconcileTenantRecall).toHaveBeenCalledExactlyOnceWith(
      env,
      INSTALL_ID,
      [`${INSTALL_ID}:m:abc`],
    );

    await expect(
      tasks.reconcileRecall(INSTALL_ID, "not-an-array" as unknown as string[]),
    ).rejects.toThrow("Invalid recall inventory");
    await expect(tasks.reconcileRecall("bad-id", [])).rejects.toThrow(
      "Invalid workspace",
    );

    runtimeMock.reconcileTenantRecall = undefined;
    await expect(tasks.reconcileRecall(INSTALL_ID, [])).rejects.toThrow(
      "Recall reconcile unavailable",
    );
  });
});

describe("WorkspaceDbDO & SharedTasks hasActiveByokCredentials (open-artifacts#5711)", () => {
  it("distinguishes missing table, empty table, tombstone-only, and active credential rows without mutating used state", () => {
    const kvPut = vi.fn();
    const runWith = (tableRows: unknown[], credRows: unknown[]) => {
      const exec = vi.fn((sql: string) => ({
        toArray: () => (sql.includes("sqlite_master") ? tableRows : credRows),
      }));
      const dobj = new WorkspaceDbDO();
      (dobj as unknown as { ctx: unknown }).ctx = {
        storage: { sql: { exec }, kv: { put: kvPut } },
      };
      return { dobj, exec };
    };

    expect(runWith([], []).dobj.hasActiveByokCredentials()).toBe(false);
    expect(
      runWith(
        [{ name: "ai_byok_credentials" }],
        [],
      ).dobj.hasActiveByokCredentials(),
    ).toBe(false);
    expect(
      runWith(
        [{ name: "ai_byok_credentials" }],
        [{ 1: 1 }],
      ).dobj.hasActiveByokCredentials(),
    ).toBe(true);
    expect(kvPut).not.toHaveBeenCalled();

    const hasActiveByokCredentials = vi.fn(() => true);
    const tasks = new SharedTasks(
      {},
      {
        WORKSPACE_DB: {
          getByName: vi.fn(() => ({ hasActiveByokCredentials })),
        },
      },
    );
    expect(tasks.hasActiveByokCredentials(INSTALL_ID)).toBe(true);
    expect(hasActiveByokCredentials).toHaveBeenCalledOnce();
    expect(() => tasks.hasActiveByokCredentials("bad-id")).toThrow(
      "Invalid workspace",
    );
  });
});
