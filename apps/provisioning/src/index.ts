// Provisioning API and admin panel (design v7 2.1): admin.<app> (session
// cookie, SPA, sign-in, MCP consent) and api.<app> (bearer: /v1, /mcp,
// OAuth). It holds no Cloudflare token; the provisioner does (2.5).
import { WorkerEntrypoint } from "cloudflare:workers";
import { handle } from "./app.js";
import { sweepOAuthClientsAll } from "./auth/oauth/endpoints.js";
import type { Env } from "./env.js";
import { loginChange } from "./routes/login-change.js";
import { lookupMembers, MEMBER_PATHS, memberSync } from "./routes/members.js";
import { OPTOUT_PATHS, optout } from "./routes/optouts.js";
import { REFERRAL_GATE_PATHS, referralGate } from "./routes/referral-gate.js";
import { authorizeSharing, sweepSharing } from "./routes/sharing.js";

export type { Env } from "./env.js";

/**
 * An instance's only way to change its own login domains (#2520): dispatch's
 * LoginGate holds a service binding to this entrypoint, never to the default
 * fetch, so no internet request can reach it. See routes/login-change.ts.
 */
export class LoginChangeGate extends WorkerEntrypoint<Env> {
  override fetch(req: Request): Promise<Response> {
    if (new URL(req.url).pathname.startsWith("/xshare/"))
      return authorizeSharing(req, this.env);
    // The opt-out list (#2652) shares this entrypoint and its gate.
    if (OPTOUT_PATHS.has(new URL(req.url).pathname))
      return optout(req, this.env);
    // The member index (#849 Slice 3) shares it too.
    if (MEMBER_PATHS.has(new URL(req.url).pathname))
      return memberSync(req, this.env);
    // An install's referral invites (cloud #881) too.
    if (REFERRAL_GATE_PATHS.has(new URL(req.url).pathname))
      return referralGate(req, this.env);
    return loginChange(req, this.env);
  }
}

/**
 * The MCP gateway's read of the member index (#849 Slice 3): an RPC entrypoint
 * the gateway binds, never an internet route. It takes h1 (the gateway's own
 * HMAC of a verified address) and answers the workspaces that address is an
 * active member of; the store key never leaves this Worker.
 */
export class MemberLookup extends WorkerEntrypoint<Env> {
  lookup(h1: string) {
    return lookupMembers(this.env, h1);
  }
}

export default {
  fetch: (req, env, ctx) => handle(req, env, ctx),
  // Hourly (wrangler.jsonc triggers): the MCP client sweep (8.3, 9A.7).
  scheduled: (ctl, env, ctx) => {
    ctx.waitUntil(sweepSharing(env, ctl.scheduledTime));
    ctx.waitUntil(sweepOAuthClientsAll(env, ctl.scheduledTime).then(() => {}));
  },
} satisfies ExportedHandler<Env>;
