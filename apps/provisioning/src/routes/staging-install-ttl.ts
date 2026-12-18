import { type VerifyOptions, verify } from "@oa/gh-oidc";
import {
  REDLINE_ACTOR,
  STAGING_ORIGIN,
} from "../../../scheduler/src/provapi/fixture-expiry.js";
import { STAGING_APP } from "../../../scheduler/src/provapi/fixture-registry.js";
import { dryRunExpiry } from "../../../scheduler/src/provapi/staging-fixtures.js";
import { oidcPins } from "../auth/oidc.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";

const REPOSITORY = "open-artifacts-ai/open-artifacts-cloud";
export const TTL_WORKFLOW =
  REPOSITORY +
  "/.github/workflows/cloud-staging-install-ttl.yml@refs/heads/main";

// This principal is deliberately outside WORKFLOW_SCOPES. It cannot reach
// R4, R9, R11, test-user impersonation, or any of the redline APIs.
export async function monitorExpiry(
  req: Request,
  env: Env,
  opts?: VerifyOptions,
) {
  const pins = oidcPins(env);
  if (
    !pins ||
    env.APP_DOMAIN !== STAGING_APP ||
    pins.repository !== REPOSITORY ||
    "oidc:" + pins.repositoryId !== REDLINE_ACTOR ||
    pins.audience !== STAGING_ORIGIN ||
    req.url !== STAGING_ORIGIN + "/v1/staging-install-ttl"
  )
    throw new ApiError("not_found");
  if (req.method !== "POST" || req.body !== null)
    throw new ApiError("invalid_input");
  const token = /^Bearer (\S+)$/.exec(
    req.headers.get("authorization") ?? "",
  )?.[1];
  if (!token) throw new ApiError("unauthenticated");
  const claims = await verify(
    token,
    { ...pins, jobWorkflowRefs: [TTL_WORKFLOW] },
    opts,
  ).catch(() => null);
  if (
    !claims ||
    claims.event_name !== "schedule" ||
    claims.workflow_ref !== TTL_WORKFLOW
  )
    throw new ApiError("unauthenticated");
  const result = await dryRunExpiry(
    env,
    new URL(req.url).origin,
    opts?.now?.() ?? Date.now(),
  );
  if (result.mode === "blocked") throw new ApiError("forbidden");
  if (result.missed) {
    if (!env.STAGING_TTL_WAKE) throw new ApiError("internal");
    await env.STAGING_TTL_WAKE.send({ kind: "staging_install_ttl" });
  }
  return Response.json(
    { ...result, wakeRequested: result.missed },
    { headers: { "cache-control": "no-store" } },
  );
}
