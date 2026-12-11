import type { Env as OaEnv } from "@oa/provision/names";

export interface Env {
  OA_ENV: OaEnv;
  /** This gateway's public origin, e.g. https://mcp.open-artifacts.app. */
  GATEWAY_ORIGIN: string;
  /** This env's dispatch namespace: hosted installs' user Workers. */
  DISPATCHER: DispatchNamespace;
  /** The gateway's own D1: clients, grants, codes, tokens (migrations/). */
  GATEWAY_DB: D1Database;
  /** The platform D1, read only: install state, so a gone install stops at once. */
  PLATFORM_DB: D1Database;
  /** Worker secret: base64 of 32 bytes, the AES-256-GCM key for upstream tokens. */
  GATEWAY_TOKEN_KEY?: string;
  /** Per-IP limit on POST /oauth/register and on consent approvals. */
  RL_GW_REGISTER?: RateLimit;
  /** Per-client limit on POST /oauth/token and /oauth/revoke. */
  RL_GW_TOKEN?: RateLimit;
  /** Per-grant limit on /mcp. */
  RL_GW_MCP?: RateLimit;
}
