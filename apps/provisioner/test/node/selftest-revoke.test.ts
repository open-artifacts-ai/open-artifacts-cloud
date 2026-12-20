import { SELFTEST_REVOKE_ACTION } from "@oa/provision/shared";
import { describe, expect, it, vi } from "vitest";
import { runManage } from "../../src/manage.js";
import {
  event,
  seedCreate,
  seedJob,
  seedToken,
  stepRunner,
  world,
} from "./world.js";

async function seedSharedActive() {
  const w = await world({ releases: [] });
  const slug = "acme";
  const c = seedCreate(w, { source: "admin", slug });
  const now = w.ctx.io.now();
  w.db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(c.jobId);
  w.db
    .prepare(
      "UPDATE signups SET install_id = ?, status = 'ready' WHERE signup_id = ?",
    )
    .run(c.installId, c.signupId);
  w.db
    .prepare(
      `INSERT INTO installs (id, slug, app_host, content_host, state, version, owner_email, rl_ns, inputs_hash, created_at, updated_at, topology)
       VALUES (?, ?, ?, ?, 'active', '0.508.2', 'owner@example.test', 8, 'h', ?, ?, 'shared')`,
    )
    .run(
      c.installId,
      slug,
      `${slug}.open-artifacts-staging.app`,
      `${slug}.oa-content-staging.app`,
      now,
      now,
    );
  w.db
    .prepare(
      "UPDATE install_lifecycle SET serving_mode = 'serving', updated_at = ? WHERE install_id = ?",
    )
    .run(now, c.installId);
  const revokeAbandonedSelftestTokens = vi.fn(async () => ({
    revokedIds: ["tok-1"],
    skippedIds: ["tok-2"],
    activeBefore: 4,
    activeAfter: 3,
  }));
  const env = Object.assign(w.ctx.env, {
    SHARED_CONTROL: {
      version: vi.fn(async () => "0.508.2"),
      run: vi.fn(async () => {}),
      purge: vi.fn(async () => true),
      cutSessions: vi.fn(async () => {}),
      revokeAbandonedSelftestTokens,
    },
  });
  return { w, c, slug, env, revokeAbandonedSelftestTokens };
}

describe("ManageInstall revoke_abandoned_selftest_tokens", () => {
  it("refuses selftest cleanup on a shared test-hooks install", async () => {
    const { w, c, revokeAbandonedSelftestTokens } = await seedSharedActive();
    w.db
      .prepare("UPDATE installs SET test_hooks=1 WHERE id=?")
      .run(c.installId);
    const id = seedJob(w, {
      kind: "update",
      installId: c.installId,
      actor: "admin",
      actorKey: "admin:leo",
      args: {
        action: SELFTEST_REVOKE_ACTION,
        reason: "selftest cleanup",
        approvalRef: "ref-1",
        tokens: [
          {
            id: "tok-1",
            userId: "u1",
            label: `ss-${c.signupId}`,
            createdAt: 1796000001000,
          },
        ],
      },
    });
    await expect(
      runManage(w.ctx, event(id), stepRunner(w.clock).step),
    ).rejects.toThrow();
    expect(revokeAbandonedSelftestTokens).not.toHaveBeenCalled();
  });

  it("runs guarded shared revoke for an OAuth installs:write job and writes hosted_audit", async () => {
    const { w, c, revokeAbandonedSelftestTokens } = await seedSharedActive();
    const label = `ss-${c.signupId}`;
    const tokId = seedToken(w, { kind: "oauth" });
    const tokens = [
      { id: "tok-1", userId: "u1", label, createdAt: 1796000001000 },
      { id: "tok-2", userId: "u1", label, createdAt: 1796000002000 },
    ];
    const jobId = seedJob(w, {
      kind: "update",
      installId: c.installId,
      actor: "token",
      actorKey: `token:${tokId}`,
      tokenId: tokId,
      args: {
        action: SELFTEST_REVOKE_ACTION,
        reason: "approved cloud#909 cleanup",
        approvalRef: "yJsisfwiR2pCHjsj#Zrzttex5gzZnJkKA",
        tokens,
      },
    });

    const { step } = stepRunner(w.clock);
    await runManage(w.ctx, event(jobId), step);

    expect(revokeAbandonedSelftestTokens).toHaveBeenCalledTimes(1);
    expect(revokeAbandonedSelftestTokens).toHaveBeenCalledWith(c.installId, {
      tokens,
      now: w.ctx.io.now(),
      approvalRef: "yJsisfwiR2pCHjsj#Zrzttex5gzZnJkKA",
      jobId,
    });

    const jobRow = w.db
      .prepare("SELECT status FROM jobs WHERE id = ?")
      .get(jobId) as { status: string };
    expect(jobRow.status).toBe("done");

    const audit = w.db
      .prepare(
        "SELECT action, detail FROM hosted_audit WHERE install_id = ? AND action = 'ci_token.revoke_abandoned'",
      )
      .all(c.installId) as { action: string; detail: string }[];
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]?.detail ?? "{}")).toEqual({
      activeAfter: 3,
      activeBefore: 4,
      approvalRef: "yJsisfwiR2pCHjsj#Zrzttex5gzZnJkKA",
      requested: 2,
      revoked: 1,
      skipped: 1,
    });
  });

  it("refuses label mismatch, dedicated installs, unauthorized principals, and active-count drift", async () => {
    // 1. Label mismatch
    {
      const { w, c, revokeAbandonedSelftestTokens } = await seedSharedActive();
      const jobId = seedJob(w, {
        kind: "update",
        installId: c.installId,
        actor: "admin",
        actorKey: "admin:leo",
        args: {
          action: SELFTEST_REVOKE_ACTION,
          reason: "approved cloud#909 cleanup",
          approvalRef: "ref-1",
          tokens: [
            {
              id: "tok-1",
              userId: "u1",
              label: "ss-WRONG",
              createdAt: 1796000001000,
            },
          ],
        },
      });
      const { step } = stepRunner(w.clock);
      await expect(runManage(w.ctx, event(jobId), step)).rejects.toThrow();
      expect(revokeAbandonedSelftestTokens).not.toHaveBeenCalled();
    }

    // 2. Active-count drift fails the job
    {
      const { w, c, revokeAbandonedSelftestTokens } = await seedSharedActive();
      revokeAbandonedSelftestTokens.mockResolvedValueOnce({
        revokedIds: ["tok-1"],
        skippedIds: [],
        activeBefore: 4,
        activeAfter: 4,
      });
      const jobId = seedJob(w, {
        kind: "update",
        installId: c.installId,
        actor: "admin",
        actorKey: "admin:leo",
        args: {
          action: SELFTEST_REVOKE_ACTION,
          reason: "approved cloud#909 cleanup",
          approvalRef: "ref-1",
          tokens: [
            {
              id: "tok-1",
              userId: "u1",
              label: `ss-${c.signupId}`,
              createdAt: 1796000001000,
            },
          ],
        },
      });
      const { step } = stepRunner(w.clock);
      await expect(runManage(w.ctx, event(jobId), step)).rejects.toThrow();
      const jobRow = w.db
        .prepare("SELECT status FROM jobs WHERE id = ?")
        .get(jobId) as { status: string };
      expect(jobRow.status).toBe("failed");
    }

    // 3. Dedicated install refused
    {
      const { w, c, revokeAbandonedSelftestTokens } = await seedSharedActive();
      w.db
        .prepare("UPDATE installs SET topology = 'dedicated' WHERE id = ?")
        .run(c.installId);
      const jobId = seedJob(w, {
        kind: "update",
        installId: c.installId,
        actor: "admin",
        actorKey: "admin:leo",
        args: {
          action: SELFTEST_REVOKE_ACTION,
          reason: "approved cloud#909 cleanup",
          approvalRef: "ref-1",
          tokens: [
            {
              id: "tok-1",
              userId: "u1",
              label: `ss-${c.signupId}`,
              createdAt: 1796000001000,
            },
          ],
        },
      });
      const { step } = stepRunner(w.clock);
      await expect(runManage(w.ctx, event(jobId), step)).rejects.toThrow();
      expect(revokeAbandonedSelftestTokens).not.toHaveBeenCalled();
    }

    // 4. Non-OAuth token principal refused
    {
      const { w, c, revokeAbandonedSelftestTokens } = await seedSharedActive();
      const tokId = seedToken(w, { kind: "oat" });
      const jobId = seedJob(w, {
        kind: "update",
        installId: c.installId,
        actor: "token",
        actorKey: `token:${tokId}`,
        tokenId: tokId,
        args: {
          action: SELFTEST_REVOKE_ACTION,
          reason: "approved cloud#909 cleanup",
          approvalRef: "ref-1",
          tokens: [
            {
              id: "tok-1",
              userId: "u1",
              label: `ss-${c.signupId}`,
              createdAt: 1796000001000,
            },
          ],
        },
      });
      const { step } = stepRunner(w.clock);
      await expect(runManage(w.ctx, event(jobId), step)).rejects.toThrow();
      expect(revokeAbandonedSelftestTokens).not.toHaveBeenCalled();
    }
  });
});
