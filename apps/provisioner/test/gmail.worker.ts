// Only workerd loads the real server graph. Consume the same bindings
// that the Node fake-CF workflow observed on the uploaded script.
import { env as bindings } from "cloudflare:workers";
import { makeTestIdentity } from "@oa/auth-core/test-helpers";
import { authConfig } from "@oa/server/src/auth/config.ts";
import type { Env as ServerEnv } from "@oa/server/src/env.ts";
import { admit } from "@oa/server/src/services/identity.ts";
import { expect, it } from "vitest";

const OWNER = "someone.personal@gmail.com";
const STRANGER = "stranger@gmail.com";
const identity = (email: string, subject: string) =>
  makeTestIdentity({
    email,
    subject,
    name: null,
    // A Gmail account carries no hd; the server must not need one.
    tenant: null,
    authTime: null,
  });

it("admits only the Gmail owner with the uploaded settings", async () => {
  const { DB, PLAIN, SIGNING_KEY } = bindings as unknown as {
    DB: D1Database;
    PLAIN: Record<string, string>;
    SIGNING_KEY: string;
  };
  const env = {
    ...PLAIN,
    DB,
    EMAIL: { send: async () => {} },
    TURNSTILE_SECRET: "turnstile-secret",
    BROKER_SIGNING_KEY: SIGNING_KEY,
  } as unknown as ServerEnv;
  const cfg = authConfig(env);
  expect(cfg.problems).toEqual([]);
  expect(cfg.google).not.toBeNull();
  // Guest email codes, not domain codes.
  expect(cfg.emailCodes).toBe(true);
  expect(cfg.domainCodes).toBe(false);
  expect(cfg.domains).toEqual([]);
  expect(cfg.domainJoin).toBe("invite");

  const owner = await admit(env, cfg, identity(OWNER, "sub-owner"));
  expect(owner).toMatchObject({ ok: true, user: { role: "owner" } });
  const other = await admit(env, cfg, identity(STRANGER, "sub-stranger"));
  expect(other).toEqual({ ok: false, reason: "no_access" });
});
