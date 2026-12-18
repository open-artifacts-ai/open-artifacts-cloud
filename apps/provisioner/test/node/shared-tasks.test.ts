import { beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMock = vi.hoisted(() => ({
  purgeTenantRecall: undefined as ReturnType<typeof vi.fn> | undefined,
  reconcileTenantRecall: undefined as ReturnType<typeof vi.fn> | undefined,
  WorkspaceDbDO: class {},
  BusHub: class {},
  DocRoom: class {},
  ArtifactRuntime: class {},
  DirectorySync: class {},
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
  BusHub: runtimeMock.BusHub,
  DocRoom: runtimeMock.DocRoom,
  ArtifactRuntime: runtimeMock.ArtifactRuntime,
  DirectorySync: runtimeMock.DirectorySync,
  UserPresence: runtimeMock.UserPresence,
  StreamHub: runtimeMock.StreamHub,
}));

// @ts-expect-error ESM Worker adapter has no ambient .d.ts
import { SharedTasks } from "../../shared/index.mjs";

const INSTALL_ID = "i123456789ab";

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
