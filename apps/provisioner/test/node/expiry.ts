// Real staging scheduler + ManageInstall on the same local platform D1.
import { expect } from "vitest";
import { STAGING_ORIGIN } from "../../../scheduler/src/provapi/fixture-expiry.js";
import {
  EXPIRY_SWITCH,
  FIXTURE_ACTOR,
  REHEARSED,
  STAGING_APP,
  STAGING_CONTENT,
} from "../../../scheduler/src/provapi/fixture-registry.js";
import { expiryPass } from "../../../scheduler/src/provapi/staging-fixtures.js";
import { runManage } from "../../src/manage.js";
import { event, stepRunner, V2, type World } from "./world.js";

export function policy(w: World, rehearsed = true) {
  w.ctx.env.STAGING_FIXTURE_ORIGIN = STAGING_ORIGIN;
  w.db
    .prepare(`INSERT INTO installs (id,slug,app_host,content_host,owner_email,rl_ns,inputs_hash,state,created_at,updated_at)
    VALUES ('iabcdefghjkm','canary',?,?,'owner@example.test',8000008,'h','active',1,1)`)
    .run("canary." + STAGING_APP, "canary." + STAGING_CONTENT);
  for (const key of [
    ...(rehearsed ? [REHEARSED, EXPIRY_SWITCH] : []),
    "platform_verified:" + V2,
  ])
    w.db
      .prepare(
        "INSERT INTO platform_state(key,value,updated_at) VALUES (?,1,1)",
      )
      .run(key);
  const env = {
    OA_ENV: "staging" as const,
    AUTH_BROKER_ORIGIN: "https://auth." + STAGING_APP,
    CF_VERSION_METADATA: { tag: "v" + V2, id: "test", timestamp: "" },
    PLATFORM_DB: w.env.PLATFORM_DB,
    MANAGE_INSTALL: w.manage,
  };
  const lookup = (id: string) =>
    w.get("SELECT * FROM staging_fixtures WHERE install_id=?", id);
  const tick = async (ms = 0) => {
    w.clock.t += ms;
    expect(await expiryPass(env, w.clock.t)).toBe(
      rehearsed ? "active" : "observe",
    );
    return w.all<{ id: string; install_id: string; kind: string }>(
      "SELECT id,install_id,kind FROM jobs WHERE actor_key=? AND status='queued'",
      FIXTURE_ACTOR,
    );
  };
  const execute = async (id: string) => {
    const runner = stepRunner(w.clock);
    await runManage(w.ctx, event(id), runner.step);
    expect(w.job(id)?.status).toBe("done");
  };
  const phase = async (ms: number, installId: string, kind: string) => {
    const jobs = await tick(ms);
    expect(jobs).toMatchObject([{ install_id: installId, kind }]);
    return jobs[0].id;
  };
  const deleted = (id: string) => {
    expect(w.status(id)).toMatchObject({
      state: "deleted",
      serving_mode: "unmapped",
      deleted_at: expect.any(Number),
    });
    expect(w.get("SELECT 1 FROM hosts WHERE install_id=?", id)).toBeFalsy();
    expect(
      w.get(
        `SELECT 1 FROM signup_secret s JOIN staging_fixtures f ON f.signup_id=s.signup_id
      WHERE f.install_id=?`,
        id,
      ),
    ).toBeFalsy();
    expect(lookup(id)).toMatchObject({
      role_state: "retired",
      expiry_verified_at: expect.any(Number),
    });
    expect(
      w.get(
        `SELECT 1 FROM hosted_audit a JOIN staging_fixtures f ON f.install_id=a.install_id
      WHERE a.install_id=? AND a.action='job.done' AND a.actor='job:'||f.expiry_cleanup_job`,
        id,
      ),
    ).toBeTruthy();
  };
  return { lookup, tick, execute, phase, deleted };
}
