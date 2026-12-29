import {
  type BillingGateEnv,
  type BillingGateProps,
  billingProps,
} from "@oa/broker-core/billing-gate";
import {
  type BrokerGateEnv,
  type BrokerGateProps,
  brokerProps,
} from "@oa/broker-core/gate";
import {
  appHostFor,
  isAppHost,
  isCustomAppHost,
  names,
  type Env as OaEnv,
  parseHostsValue,
} from "@oa/provision/names";
import {
  checkDedicated,
  type SharedBindings,
  sharedWorker,
  WorkspaceUnavailableError,
} from "@oa/provision/shared";
import {
  LOGIN_ORIGIN,
  type LoginGateEnv,
  type LoginGateProps,
  loginProps,
} from "./login-gate.js";
import { requestSharingProps } from "./sharing-gate.js";
import { unavailable } from "./unavailable.js";

// Only the billing gate can reach the tier store.
export { BillingGate } from "@oa/broker-core/billing-gate";
// The install's only path to the brokers (see @oa/broker-core/gate).
export { BrokerGate } from "@oa/broker-core/gate";
// And its only path to a login-domain change (see ./login-gate).
export { LoginGate } from "./login-gate.js";
// The install’s private signed sharing relay.
export { SharingGate } from "./sharing-gate.js";
export { CLOSED_COPY, PAUSED_COPY } from "./unavailable.js";

export interface Env
  extends BrokerGateEnv,
    SharedBindings<Fetcher>,
    Partial<BillingGateEnv>,
    Partial<LoginGateEnv> {
  DISPATCHER?: DispatchNamespace;
  /**
   * host -> HOSTS value (`<id>`, `paused:<id>` or `closed:<id>`), written by
   * provisioning; read only through parseHostsValue.
   */
  HOSTS: KVNamespace;
  OA_ENV: OaEnv;
}

// IPv4 dotted quad, or IPv6 (URL.hostname keeps the brackets: "[::1]").
const IP_LITERAL = /^(?:\d+(?:\.\d+){3}|\[.*\])$/;

/**
 * The lookup key, or null for a host no install can hold. Matches @oa/shared's
 * normalizeHost on every tenant host (pinned by a parity test); kept local so
 * the bundle stays small.
 */
export function hostOf(req: Request): string | null {
  let host: string;
  try {
    // URL.hostname drops the port; no other header (X-Forwarded-Host) counts.
    host = new URL(req.url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
  // Tenant hosts are <slug>.<zone>: a bare apex, a single label, www (a
  // reserved slug) or an IP literal is never in HOSTS, so skip the read.
  if (IP_LITERAL.test(host) || host.split(".").length < 3) return null;
  return host.startsWith("www.") ? null : host;
}

/**
 * A host no install holds, or a HOSTS value that isn't one: the one 404, so
 * nothing reaches another install and a probe learns nothing.
 */
const notFound = () => new Response("Not found", { status: 404 });

/**
 * A host that resolved but could not be served (a KV read error, a binding
 * error, a deleted script or a crashing install): retryable, so a transient
 * blip is not read as a permanent "not found". A fixed body, no install detail.
 */
const unavailableNow = () =>
  new Response("Service unavailable", {
    status: 503,
    headers: { "retry-after": "5", "cache-control": "no-store" },
  });

/** A fixed log category; never the error text (it can carry names or URLs). */
const category = (e: unknown) =>
  e instanceof Error && e.message.startsWith("Worker not found")
    ? "not_found"
    : "exception";

/** What ctx.exports holds for this Worker's own gate exports. */
interface GateExports {
  BrokerGate: (o: { props: BrokerGateProps }) => Fetcher;
  BillingGate: (o: { props: BillingGateProps }) => Fetcher;
  SharingGate?: (o: { props: { installId: string } }) => Fetcher;
  LoginGate: (o: { props: LoginGateProps }) => Fetcher;
}

// Only successful, user-authenticated routes on the actual staging app
// count. Ignore health, background refreshes, static files and anonymous
// reads. Dispatch derives both identities; no caller headers, tokens,
// content or URL parameters cross the private binding.
function activity(
  req: Request,
  res: Response,
  env: Env,
  ctx: ExecutionContext,
  host: string,
  id: string,
) {
  if (
    env.OA_ENV !== "staging" ||
    env.AUTH_BROKER_ORIGIN !== "https://auth.open-artifacts-staging.app" ||
    !env.LOGIN ||
    !/^(?:t-|rl-n-|mt-test-)[a-z0-9-]+\.open-artifacts-staging\.app$/.test(
      host,
    ) ||
    !res.ok ||
    !res.headers.get("content-type")?.startsWith("application/json")
  )
    return res;
  const url = new URL(req.url);
  if (
    url.origin !== "https://" + host ||
    req.headers.get("purpose") === "prefetch" ||
    req.headers.get("sec-purpose")?.includes("prefetch")
  )
    return res;
  const bearer = /^Bearer \S+$/i.test(req.headers.get("authorization") ?? "");
  const session = /(?:^|;\s*)__Host-oa_session=[^;\s]+/.test(
    req.headers.get("cookie") ?? "",
  );
  if (!bearer && !session) return res;
  const route = req.method + " " + url.pathname;
  if (
    !(
      route === "GET /api/v1/me" ||
      route === "GET /api/v1/artifacts" ||
      route === "POST /api/v1/artifacts" ||
      (bearer && route === "POST /__test/session")
    )
  )
    return res;
  ctx.waitUntil(
    env.LOGIN.fetch(
      new Request(LOGIN_ORIGIN + "/staging-fixture-activity", {
        method: "POST",
        headers: { "x-oa-gate-install": id, "x-oa-fixture-host": host },
      }),
    )
      .then((r) => {
        if (!r.ok) console.error("staging fixture activity refused");
      })
      .catch(() => console.error("staging fixture activity failed")),
  );
  return res;
}

export default {
  async fetch(req, env, ctx) {
    const host = hostOf(req);
    if (!host) return notFound();
    let value: string | null;
    try {
      value = await env.HOSTS.get(host, { cacheTtl: 60 });
    } catch {
      console.error("dispatch failed", "kv", host);
      return unavailableNow();
    }
    // The one parser; null (a bad value or a platform principal) is the 404.
    const parsed = parseHostsValue(value);
    if (!parsed) return notFound();
    // Legacy <slug>.<app> host redirecting permanently to an active custom
    // subdomain (cloud #1090). Never forward credentials or call the tenant.
    if (parsed.mode === "redirect") {
      if (!isCustomAppHost(parsed.redirectTo, env.OA_ENV)) return notFound();
      const url = new URL(req.url);
      return new Response(null, {
        status: 308,
        headers: {
          location: `https://${parsed.redirectTo}${url.pathname}${url.search}`,
          "cache-control": "no-store",
        },
      });
    }
    // Suspended or deleting: answered here, the install is never called.
    if (parsed.mode !== "serving") return unavailable(req, parsed.mode);
    const id = parsed.installId;
    // Canonical appHost and slug: when the HOSTS entry carries structured
    // metadata (custom-domain installs), validate appHost against env.OA_ENV
    // and never derive slug from appHost.split(".")[0].
    let appHost: string;
    if (parsed.appHost !== undefined) {
      if (
        !isAppHost(parsed.appHost, env.OA_ENV) &&
        !isCustomAppHost(parsed.appHost, env.OA_ENV)
      )
        return notFound();
      appHost = parsed.appHost;
    } else {
      appHost = appHostFor(host, env.OA_ENV) ?? "";
    }
    const slug =
      parsed.slug ??
      (appHostFor(host, env.OA_ENV) ? (appHost.split(".")[0] ?? "") : "");
    try {
      // The original Request, unread and unchanged (body, Upgrade, Cookie),
      // with this install's broker and billing gates in ctx.props for this
      // request only.
      const gates = ctx.exports as unknown as GateExports;
      const props = {
        ...brokerProps(gates, id),
        ...(await requestSharingProps(gates, id, env, req, appHost)),
        ...billingProps(gates, id, appHost, env),
        ...loginProps(gates, id, slug, env),
      };
      if (parsed.topology === "shared") {
        const worker = await sharedWorker(env, id, host, props);
        return activity(req, await worker.fetch(req), env, ctx, host, id);
      }
      if (!env.DISPATCHER) return unavailableNow();
      await checkDedicated(env.TENANT_CONFIG, id);
      const res = await env.DISPATCHER.get(names(id, env.OA_ENV).script, {
        props,
      }).fetch(req);
      return activity(req, res, env, ctx, host, id);
    } catch (e) {
      if (
        parsed.topology === "shared" &&
        e instanceof WorkspaceUnavailableError
      )
        return unavailable(req, e.mode);
      // A deleted script, a crashing install or a binding error: a 503, with
      // only the host and a fixed category logged.
      if (parsed.topology === "dedicated")
        console.error("dispatch failed", category(e), host);
      return unavailableNow();
    }
  },
} satisfies ExportedHandler<Env>;
