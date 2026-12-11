// MCP gateway Worker (cloud #849): one public Remote MCP endpoint,
// <GATEWAY_ORIGIN>/mcp, for the Claude Connectors Directory. OAuth 2.1 (PKCE
// S256, DCR, discovery, rotation, revocation, the consent screen and its
// upstream OAuth handoff) in front of a router that
// reaches the user's authorized hosted installs over the dispatch namespace
// and custom / self-hosted installs through the SSRF guard.

import {
  AUTHORIZE_PATH,
  authorizePage,
  authorizeSubmit,
  CALLBACK_PATH,
  callback,
} from "./authorize.js";
import type { Env } from "./env.js";
import { json } from "./http.js";
import { handleMcp } from "./mcp.js";
import {
  ASM_PATH,
  authorizationServerMetadata,
  MCP_PATH,
  PRM_PATH,
  protectedResourceMetadata,
  register,
  revoke,
  token,
} from "./oauth.js";
import type { Deps } from "./upstream.js";

export type { Env } from "./env.js";

const notFound = () => json({ error: "not_found" }, 404);
const methodNotAllowed = (allow: string) =>
  json({ error: "method_not_allowed" }, 405, { allow });

export async function handle(
  req: Request,
  env: Env,
  deps: Deps = {},
): Promise<Response> {
  const { pathname } = new URL(req.url);
  const only = (method: string, fn: () => Promise<Response> | Response) =>
    req.method === method ? fn() : methodNotAllowed(method);
  switch (pathname) {
    case PRM_PATH:
    case `${PRM_PATH}${MCP_PATH}`:
      return only("GET", () => protectedResourceMetadata(env));
    case ASM_PATH:
      return only("GET", () => authorizationServerMetadata(env));
    case "/oauth/register":
      return only("POST", () => register(req, env));
    case "/oauth/token":
      return only("POST", () => token(req, env));
    case "/oauth/revoke":
      return only("POST", () => revoke(req, env));
    case AUTHORIZE_PATH:
      if (req.method === "GET") return authorizePage(req, env);
      if (req.method === "POST") return authorizeSubmit(req, env, deps);
      return methodNotAllowed("GET, POST");
    case CALLBACK_PATH:
      return only("GET", () => callback(req, env, deps));
    case MCP_PATH:
      return handleMcp(req, env, deps);
    default:
      return notFound();
  }
}

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch {
      // A fixed category only: request URLs can carry codes and tokens.
      console.error("mcp-gateway failed", "exception");
      return json({ error: "server_error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
