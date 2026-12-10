// The Streamable HTTP /mcp router (cloud #849). One authorized workspace: the
// request goes straight through, unchanged. Two or more: calls route to the
// default workspace unless a tool call names another with the `workspace`
// argument (slug or origin), which is stripped before forwarding; tools/list
// gains that optional argument on every tool, plus a read-only
// list_workspaces tool answered here. A workspace outside the grant is a 403.

import type { Env } from "./env.js";
import { allowed, json, readBody } from "./http.js";
import { resourceMetadataUrl } from "./oauth.js";
import { authenticate, type Grant, type Workspace } from "./store.js";
import {
  type Deps,
  forward,
  forwardHeaders,
  GatewayError,
} from "./upstream.js";

export const LIST_WORKSPACES = "list_workspaces";
export const WORKSPACE_ARG = "workspace";
const MAX_BODY = 4 * 1024 * 1024;

export const LIST_WORKSPACES_TOOL = {
  name: LIST_WORKSPACES,
  title: "List Workspaces",
  description:
    "Lists the Open Artifacts workspaces this connection may use, and which one is the default. Pass a workspace's slug or origin as the `workspace` argument of any other tool to use it.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  outputSchema: {
    type: "object",
    properties: {
      workspaces: {
        type: "array",
        items: {
          type: "object",
          properties: {
            slug: { type: "string" },
            origin: { type: "string" },
            kind: { type: "string", enum: ["hosted", "custom"] },
            default: { type: "boolean" },
          },
          required: ["slug", "origin", "kind", "default"],
        },
      },
    },
    required: ["workspaces"],
  },
  annotations: {
    title: "List Workspaces",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;

function unauthorized(env: Env, presented: boolean): Response {
  const params = [`resource_metadata="${resourceMetadataUrl(env)}"`];
  if (presented) params.unshift('error="invalid_token"');
  return json(
    {
      error: presented ? "invalid_token" : "unauthorized",
      error_description: "a valid bearer token is required",
    },
    401,
    { "www-authenticate": `Bearer ${params.join(", ")}` },
  );
}

type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

const rpcError = (
  status: number,
  id: JsonRpcId,
  code: number,
  message: string,
) => json({ jsonrpc: "2.0", id, error: { code, message } }, status);

const gatewayErrorResponse = (e: GatewayError, id: JsonRpcId) =>
  rpcError(e.status, id, e.status === 403 ? -32003 : -32603, e.message);

/** The workspace a selector names (slug, origin, host or id), or null. */
export function resolveWorkspace(
  grant: Grant,
  selector: string,
): Workspace | null {
  const s = selector.trim().toLowerCase().replace(/\/+$/, "");
  if (!s || s.length > 300) return null;
  let asOrigin: string | null = null;
  try {
    asOrigin = new URL(s.includes("://") ? s : `https://${s}`).origin;
  } catch {
    asOrigin = null;
  }
  return (
    grant.workspaces.find(
      (w) =>
        w.slug === s ||
        w.id === s ||
        w.origin === s ||
        (s.includes(".") && w.origin === asOrigin),
    ) ?? null
  );
}

function workspaceArgSchema(def: Workspace) {
  return {
    type: "string",
    description: `Optional. The workspace to use: a slug or origin from list_workspaces. Omit to use the default workspace (${def.slug}).`,
  };
}

/** tools/list result with the `workspace` selector on every tool and list_workspaces first. */
export function decorateToolsList(
  result: unknown,
  def: Workspace,
  firstPage: boolean,
): unknown {
  if (!result || typeof result !== "object") return result;
  const r = result as { tools?: unknown };
  if (!Array.isArray(r.tools)) return result;
  const tools = r.tools
    .filter(
      (t) =>
        !(
          t &&
          typeof t === "object" &&
          (t as { name?: unknown }).name === LIST_WORKSPACES
        ),
    )
    .map((t) => {
      if (!t || typeof t !== "object") return t;
      const tool = t as {
        inputSchema?: { type?: string; properties?: Record<string, unknown> };
      };
      const schema =
        tool.inputSchema && typeof tool.inputSchema === "object"
          ? tool.inputSchema
          : { type: "object" };
      return {
        ...tool,
        inputSchema: {
          ...schema,
          type: "object",
          properties: {
            ...(schema.properties ?? {}),
            [WORKSPACE_ARG]: workspaceArgSchema(def),
          },
        },
      };
    });
  return { ...r, tools: firstPage ? [LIST_WORKSPACES_TOOL, ...tools] : tools };
}

function listWorkspacesResult(grant: Grant) {
  const workspaces = grant.workspaces.map((w) => ({
    slug: w.slug,
    origin: w.origin,
    kind: w.kind,
    default: w.id === grant.defaultWorkspaceId,
  }));
  return {
    content: [{ type: "text", text: JSON.stringify({ workspaces }) }],
    structuredContent: { workspaces },
  };
}

/** Applies `fn` to the JSON-RPC response with `id` in a JSON or SSE body. */
async function rewriteResponse(
  res: Response,
  id: JsonRpcId,
  fn: (result: unknown) => unknown,
): Promise<Response> {
  if (!res.ok) return res;
  const type = res.headers.get("content-type") ?? "";
  const headers = new Headers(res.headers);
  // The body below is read decoded and re-serialized: the upstream's
  // encoding and length no longer describe it.
  headers.delete("content-encoding");
  headers.delete("content-length");
  const map = (m: unknown) => {
    if (
      m &&
      typeof m === "object" &&
      (m as { id?: unknown }).id === id &&
      "result" in (m as object)
    )
      return {
        ...(m as object),
        result: fn((m as { result: unknown }).result),
      };
    return m;
  };
  if (/^application\/json\b/i.test(type)) {
    const body = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return new Response(body, { status: res.status, headers });
    }
    return new Response(JSON.stringify(map(parsed)), {
      status: res.status,
      headers,
    });
  }
  if (/^text\/event-stream\b/i.test(type)) {
    const body = await res.text();
    const out = body
      .split(/\r?\n\r?\n/)
      .map((event) => {
        const lines = event.split(/\r?\n/);
        const data = lines
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, ""));
        if (data.length === 0) return event;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.join("\n"));
        } catch {
          return event;
        }
        const rest = lines.filter((l) => !l.startsWith("data:"));
        return [...rest, `data: ${JSON.stringify(map(parsed))}`].join("\n");
      })
      .join("\n\n");
    return new Response(out, { status: res.status, headers });
  }
  return res;
}

export async function handleMcp(
  req: Request,
  env: Env,
  deps: Deps = {},
): Promise<Response> {
  if (!["GET", "POST", "DELETE"].includes(req.method))
    return json({ error: "method_not_allowed" }, 405, {
      allow: "GET, POST, DELETE",
    });
  const authz = req.headers.get("authorization");
  const m = authz
    ? /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(authz.trim())
    : null;
  if (!m) return unauthorized(env, authz !== null);
  const grant = await authenticate(env.GATEWAY_DB, m[1]);
  if (!grant) return unauthorized(env, true);
  if (!(await allowed(env.RL_GW_MCP, `mcp:${grant.id}`)))
    return json({ error: "rate_limited" }, 429, { "retry-after": "60" });

  const def = grant.workspaces.find((w) => w.id === grant.defaultWorkspaceId);
  if (!def)
    return rpcError(500, null, -32603, "grant has no default workspace");

  const send = async (ws: Workspace, body: BodyInit | null, id: JsonRpcId) => {
    try {
      return await forward(
        env,
        grant,
        ws,
        {
          method: req.method,
          // A session belongs to the default workspace's upstream only.
          headers: forwardHeaders(req.headers, {
            dropSession: ws.id !== def.id,
          }),
          body,
        },
        deps,
      );
    } catch (e) {
      if (e instanceof GatewayError) return gatewayErrorResponse(e, id);
      throw e;
    }
  };

  // One workspace: transparent passthrough, body unread.
  if (grant.workspaces.length === 1 || req.method !== "POST")
    return send(def, req.method === "POST" ? req.body : null, null);

  // Capped by Content-Length and by the bytes actually read (chunked bodies too).
  const raw = await readBody(req, MAX_BODY);
  if (raw === null) return rpcError(413, null, -32600, "request too large");
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return rpcError(400, null, -32700, "parse error");
  }
  if (Array.isArray(msg))
    return rpcError(400, null, -32600, "JSON-RPC batches are not supported");
  if (
    !msg ||
    typeof msg !== "object" ||
    typeof (msg as JsonRpcRequest).method !== "string"
  )
    return send(def, raw, null);
  const rpc = msg as JsonRpcRequest;
  const id = rpc.id ?? null;

  if (rpc.method === "tools/list") {
    const firstPage = !(rpc.params && typeof rpc.params.cursor === "string");
    const res = await send(def, raw, id);
    return rewriteResponse(res, id, (r) =>
      decorateToolsList(r, def, firstPage),
    );
  }

  if (rpc.method === "tools/call") {
    const params = rpc.params ?? {};
    if (params.name === LIST_WORKSPACES)
      return json({ jsonrpc: "2.0", id, result: listWorkspacesResult(grant) });
    const args = params.arguments;
    let target = def;
    if (
      args &&
      typeof args === "object" &&
      !Array.isArray(args) &&
      WORKSPACE_ARG in args
    ) {
      const { [WORKSPACE_ARG]: selector, ...rest } = args as Record<
        string,
        unknown
      >;
      if (selector !== undefined && selector !== null && selector !== "") {
        const ws =
          typeof selector === "string"
            ? resolveWorkspace(grant, selector)
            : null;
        if (!ws)
          return rpcError(
            403,
            id,
            -32003,
            "workspace is not authorized for this connection",
          );
        target = ws;
      }
      return send(
        target,
        JSON.stringify({ ...rpc, params: { ...params, arguments: rest } }),
        id,
      );
    }
    return send(target, raw, id);
  }

  return send(def, raw, id);
}
