// Provisioning API and admin panel (design v7 2.1): admin.<app> (session
// cookie, SPA, sign-in, MCP consent) and api.<app> (bearer: /v1, /mcp,
// OAuth). It holds no Cloudflare token; the provisioner does (2.5).

import { WorkerEntrypoint } from "cloudflare:workers";
import { isInstallId, isPlatformPrincipalId } from "@oa/provision/names";
import {
  disposableName,
  renewFixture,
} from "../../scheduler/src/provapi/fixture-expiry.js";
import { STAGING_APP } from "../../scheduler/src/provapi/fixture-registry.js";
import { handle } from "./app.js";
import { sweepOAuthClientsAll } from "./auth/oauth/endpoints.js";
import type { Env } from "./env.js";
import { loginChange } from "./routes/login-change.js";
import { lookupMembers, MEMBER_PATHS, memberSync } from "./routes/members.js";
import {
  ONBOARDING_PROFILE_PATH,
  onboardingProfileSync,
} from "./routes/onboarding-profile.js";
import { OPTOUT_PATHS, optout } from "./routes/optouts.js";
import { REFERRAL_GATE_PATHS, referralGate } from "./routes/referral-gate.js";
import { flushReferralCredits } from "./routes/referrals.js";
import { authorizeSharing, sweepSharing } from "./routes/sharing.js";
import { reconcilePaidSignups } from "./signup/paid-fulfill.js";
import { expireStalePaidIntents } from "./signup/paid-intents.js";

export type { Env } from "./env.js";

// Service binding only. This path is deliberately absent from the tenant
// LoginGate allowlist and the provisioning API's internet routes.
const ACTIVITY = "https://login.oa.internal/staging-fixture-activity";
export async function fixtureUse(req: Request, env: Env) {
  const id = req.headers.get("x-oa-gate-install") ?? "";
  const host = req.headers.get("x-oa-fixture-host") ?? "";
  const slug = host.split(".")[0];
  if (
    env.OA_ENV !== "staging" ||
    env.APP_DOMAIN !== STAGING_APP ||
    req.url !== ACTIVITY ||
    req.method !== "POST" ||
    req.body !== null ||
    !isInstallId(id) ||
    isPlatformPrincipalId(id) ||
    !disposableName(slug) ||
    host !== slug + "." + STAGING_APP
  )
    return new Response(null, { status: 404 });
  await renewFixture(env.PLATFORM_DB, Date.now(), id, slug, "workspace").run();
  return new Response(null, { status: 204 });
}

/**
 * An instance's only way to change its own login domains (#2520): dispatch's
 * LoginGate holds a service binding to this entrypoint, never to the default
 * fetch, so no internet request can reach it. See routes/login-change.ts.
 */
export class LoginChangeGate extends WorkerEntrypoint<Env> {
  override fetch(req: Request): Promise<Response> {
    if (req.url === ACTIVITY) return fixtureUse(req, this.env);
    const { pathname } = new URL(req.url);
    if (pathname.startsWith("/xshare/")) return authorizeSharing(req, this.env);
    // The opt-out list (#2652) shares this entrypoint and its gate.
    if (OPTOUT_PATHS.has(pathname)) return optout(req, this.env);
    // The member index (#849 Slice 3) shares it too.
    if (MEMBER_PATHS.has(pathname)) return memberSync(req, this.env);
    // An install's referral invites (cloud #881) too.
    if (REFERRAL_GATE_PATHS.has(pathname)) return referralGate(req, this.env);
    // Workspace onboarding profile sync (cloud #1192, oa #6109) too.
    if (pathname === ONBOARDING_PROFILE_PATH)
      return onboardingProfileSync(req, this.env);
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
    ctx.waitUntil(flushReferralCredits(env, ctl.scheduledTime).then(() => {}));
    ctx.waitUntil(sweepOAuthClientsAll(env, ctl.scheduledTime).then(() => {}));
    ctx.waitUntil(
      expireStalePaidIntents(env, ctl.scheduledTime)
        .then((expired) => {
          if (expired > 0) console.log("paid_intents_expired", { expired });
          return reconcilePaidSignups(env, ctl.scheduledTime);
        })
        .then(({ fulfilled, ready }) => {
          if (fulfilled > 0 || ready > 0) {
            console.log("paid_intents_reconciled", { fulfilled, ready });
          }
        })
        .catch((e) => {
          console.error(
            "paid_intents_expire_failed",
            e instanceof Error ? e.name : typeof e,
          );
        }),
    );
  },
} satisfies ExportedHandler<Env>;
