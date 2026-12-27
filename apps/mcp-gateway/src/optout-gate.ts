// OptoutGate: narrow, opt-out-only capability for hosted installs reached over
// the MCP gateway (open-artifacts-cloud#869, Item 3 Product Option B).
//
// oa-<p>-mcp-gateway holds the LOGIN service binding (provisioning's
// LoginChangeGate entrypoint) ONLY for this narrow gate and SharingGate, and
// NEVER passes ctx.props.LOGIN or LOGIN_EDITABLE to installs. Each install
// receives a stub of this class in ctx.props.OPTOUT, valid for that one call.
//
// Allowed routes ONLY: POST /optouts/check and POST /optouts/mint (exact
// pathname, no query string or fragment). Every other path or method
// (including /login-domains, /members/sync, /referrals/*, /email-events/*,
// /xshare/*) fails closed immediately with 404 + x-oa-gate: 1.
import { WorkerEntrypoint } from "cloudflare:workers";
import { isPlatformPrincipalId as isAuthPlatformPrincipalId } from "@oa/auth-core";
import {
  boundedText,
  GATE_HEADER,
  GATE_MAX_BODY,
  type GateRefusal,
} from "@oa/broker-core/gate";
import { GATE_INSTALL_HEADER } from "@oa/broker-core/gate-header";
import {
  isInstallId,
  isPlatformPrincipalId as isProvisionPlatformPrincipalId,
} from "@oa/provision/names";

export interface OptoutGateProps {
  installId: string;
}

export interface OptoutGateEnv {
  LOGIN?: Fetcher;
}

/** The platform side has no public origin for this route (binding only). */
export const LOGIN_ORIGIN = "https://login.oa.internal";

/** Only the two opt-out gate routes are permitted through OptoutGate. */
export const OPTOUT_GATE_PATHS = ["/optouts/check", "/optouts/mint"] as const;
const ALLOWED_PATHS: ReadonlySet<string> = new Set(OPTOUT_GATE_PATHS);

const FORWARD = ["content-type", "x-oa-kid", "x-oa-sig"] as const;

type OptoutGateRefusal = GateRefusal | "bad_upstream";

const refuse = (status: number, error: OptoutGateRefusal) =>
  Response.json({ error }, { status, headers: { [GATE_HEADER]: "1" } });

/** Reject every platform principal across auth-core (incl. i0000gateway) and provision. */
const isBlockedPrincipalId = (id: string): boolean =>
  isAuthPlatformPrincipalId(id) || isProvisionPlatformPrincipalId(id);

/**
 * One request through the narrow opt-out gate:
 * - 500 for missing/malformed props, platform principal id, or unbound LOGIN
 * - 404 for any method other than POST, any query/fragment, or any pathname
 *   outside OPTOUT_GATE_PATHS
 * - 415 for non-JSON content-type
 * - 413 over GATE_MAX_BODY
 * - 400 for unreadable body or non-object JSON
 * - 502 if upstream returns a 3xx redirect
 * Every gate refusal carries `x-oa-gate: 1`; upstream responses have arbitrary
 * headers scrubbed.
 */
export async function passOptoutGate(
  req: Request,
  props: OptoutGateProps | undefined,
  env: OptoutGateEnv,
): Promise<Response> {
  if (
    !env.LOGIN ||
    !props ||
    typeof props.installId !== "string" ||
    !isInstallId(props.installId) ||
    isBlockedPrincipalId(props.installId)
  ) {
    await req.body?.cancel();
    return refuse(500, "gate_misconfigured");
  }
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    await req.body?.cancel();
    return refuse(404, "not_found");
  }
  if (
    req.method !== "POST" ||
    url.search !== "" ||
    url.hash !== "" ||
    req.url.includes("?") ||
    req.url.includes("#") ||
    !ALLOWED_PATHS.has(url.pathname)
  ) {
    await req.body?.cancel();
    return refuse(404, "not_found");
  }
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(type)) {
    await req.body?.cancel();
    return refuse(415, "json_only");
  }
  let text: string | null;
  try {
    text = await boundedText(req, GATE_MAX_BODY);
  } catch {
    return refuse(400, "bad_body");
  }
  if (text === null) return refuse(413, "too_large");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse(400, "bad_json");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return refuse(400, "bad_json");

  const headers = new Headers();
  for (const h of FORWARD) {
    const v = req.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  // The platform's only source of the install id: this gate's, never a caller's.
  headers.set(GATE_INSTALL_HEADER, props.installId);
  const res = await env.LOGIN.fetch(
    new Request(`${LOGIN_ORIGIN}${url.pathname}`, {
      method: "POST",
      headers,
      body: text,
      redirect: "manual",
    }),
  );
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    return refuse(502, "bad_upstream");
  }
  const outHeaders = new Headers({ "cache-control": "no-store" });
  const resType = res.headers.get("content-type");
  if (resType !== null && /^application\/json(\s*;|$)/i.test(resType)) {
    outHeaders.set("content-type", resType);
  }
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter !== null) outHeaders.set("retry-after", retryAfter);
  return new Response(res.body, {
    status: res.status,
    headers: outHeaders,
  });
}

export class OptoutGate extends WorkerEntrypoint<
  OptoutGateEnv,
  OptoutGateProps
> {
  override fetch(req: Request): Promise<Response> {
    return passOptoutGate(req, this.ctx.props, this.env);
  }
}

/**
 * The install's narrow opt-out gate for one gateway call, scoped strictly to
 * `installId`, whenever the gateway has the LOGIN binding. Never returns LOGIN
 * or LOGIN_EDITABLE.
 */
export function optoutProps(
  exports: { OptoutGate?: (o: { props: OptoutGateProps }) => Fetcher },
  installId: string,
  env: Partial<OptoutGateEnv>,
): { OPTOUT?: Fetcher } {
  if (
    !env.LOGIN ||
    !exports.OptoutGate ||
    !isInstallId(installId) ||
    isBlockedPrincipalId(installId)
  )
    return {};
  return { OPTOUT: exports.OptoutGate({ props: { installId } }) };
}
