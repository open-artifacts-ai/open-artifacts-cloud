// Domain verification .well-known routes for external connector directories
// (OpenAI Apps, Google Connected Apps). Both fail closed (404) when their
// optional Worker secret is unset, blank, or (for Google) not valid JSON.

import type { Env } from "./env.js";
import { json, NO_STORE } from "./http.js";

export const OPENAI_APPS_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";
export const GOOGLE_CONNECTED_APPS_PATH = "/.well-known/google-connected-apps";

const WELL_KNOWN_SECURITY_HEADERS = {
  ...NO_STORE,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function notFound(head: boolean): Response {
  if (head) {
    return new Response(null, {
      status: 404,
      headers: {
        "content-type": "application/json",
        ...NO_STORE,
      },
    });
  }
  return json({ error: "not_found" }, 404);
}

export function openaiAppsChallenge(req: Request, env: Env): Response {
  const head = req.method === "HEAD";
  const token = env.OPENAI_APPS_CHALLENGE?.trim();
  if (!token) return notFound(head);
  return new Response(head ? null : token, {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      ...WELL_KNOWN_SECURITY_HEADERS,
    },
  });
}

export function googleConnectedApps(req: Request, env: Env): Response {
  const head = req.method === "HEAD";
  const raw = env.GOOGLE_CONNECTED_APPS_CHALLENGE?.trim();
  if (!raw) return notFound(head);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Fixed category only: never log the raw secret value.
    console.error(
      "mcp-gateway well-known",
      "invalid_google_connected_apps_json",
    );
    return notFound(head);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.error(
      "mcp-gateway well-known",
      "invalid_google_connected_apps_json",
    );
    return notFound(head);
  }
  return new Response(head ? null : raw, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...WELL_KNOWN_SECURITY_HEADERS,
    },
  });
}
