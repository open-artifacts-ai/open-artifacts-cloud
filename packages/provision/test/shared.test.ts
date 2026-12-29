import { describe, expect, it, vi } from "vitest";
import {
  lookupTenant,
  sharedWorker,
  WORKSPACE_MODE_HEADER,
  WorkspaceUnavailableError,
} from "../src/shared.js";

const ID = "iabc123def45";
const HOST = "acme.open-artifacts-staging.app";

describe("lookupTenant and sharedWorker workspace unavailable modes", () => {
  it.each(["paused", "closed"] as const)(
    "lookupTenant throws WorkspaceUnavailableError(%s) on matching x-oa-workspace-mode",
    async (mode) => {
      const service = {
        fetch: vi.fn(
          async () =>
            new Response(null, {
              status: 404,
              headers: { [WORKSPACE_MODE_HEADER]: mode },
            }),
        ),
      };
      const err = await lookupTenant(service, ID).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkspaceUnavailableError);
      expect(err).toBeInstanceOf(Error);
      expect((err as WorkspaceUnavailableError).message).toBe(
        "Workspace unavailable",
      );
      expect((err as WorkspaceUnavailableError).mode).toBe(mode);
    },
  );

  it.each([
    [
      "missing headers object",
      { ok: false, json: async (): Promise<unknown> => null },
    ],
    ["absent mode header", new Response(null, { status: 404 })],
    [
      "unknown mode header",
      new Response(null, {
        status: 404,
        headers: { [WORKSPACE_MODE_HEADER]: "serving" },
      }),
    ],
    [
      "empty mode header",
      new Response(null, {
        status: 404,
        headers: { [WORKSPACE_MODE_HEADER]: "" },
      }),
    ],
  ] as const)(
    "lookupTenant throws plain Error on %s",
    async (_label, response) => {
      const service = { fetch: vi.fn(async () => response) };
      const err = await lookupTenant(service, ID).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(WorkspaceUnavailableError);
      expect((err as Error).message).toBe("Workspace unavailable");
    },
  );

  it.each(["paused", "closed"] as const)(
    "sharedWorker propagates WorkspaceUnavailableError(%s) without invoking SHARED_APP or REDLINE_APP",
    async (mode) => {
      const sharedApp = { forTenant: vi.fn() };
      const redlineApp = { forTenant: vi.fn() };
      const env = {
        TENANT_CONFIG: {
          fetch: vi.fn(
            async () =>
              new Response(null, {
                status: 404,
                headers: { [WORKSPACE_MODE_HEADER]: mode },
              }),
          ),
        },
        SHARED_APP: sharedApp,
        REDLINE_APP: redlineApp,
      };
      const err = await sharedWorker(env, ID, HOST, {}).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(WorkspaceUnavailableError);
      expect((err as WorkspaceUnavailableError).mode).toBe(mode);
      expect(sharedApp.forTenant).not.toHaveBeenCalled();
      expect(redlineApp.forTenant).not.toHaveBeenCalled();
    },
  );

  it("sharedWorker propagates plain Error on missing or unknown mode header", async () => {
    const sharedApp = { forTenant: vi.fn() };
    const env = {
      TENANT_CONFIG: {
        fetch: vi.fn(
          async () =>
            new Response(null, {
              status: 404,
              headers: { [WORKSPACE_MODE_HEADER]: "other" },
            }),
        ),
      },
      SHARED_APP: sharedApp,
    };
    const err = await sharedWorker(env, ID, HOST, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(WorkspaceUnavailableError);
    expect((err as Error).message).toBe("Workspace unavailable");
    expect(sharedApp.forTenant).not.toHaveBeenCalled();
  });
});
