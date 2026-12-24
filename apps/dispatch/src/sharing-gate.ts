import { WorkerEntrypoint } from "cloudflare:workers";
import {
  type BillingGateProps,
  billingProps,
} from "@oa/broker-core/billing-gate";
import { GATE_INSTALL_HEADER } from "@oa/broker-core/gate-header";
import {
  appHostFor,
  HOSTED_DOMAINS,
  isCustomAppHost,
  isInstallId,
  names,
  type Env as OaEnv,
  parseHostsValue,
} from "@oa/provision/names";

import {
  checkDedicated,
  type SharedBindings,
  sharedWorker,
} from "@oa/provision/shared";

// This dedicated capability and LoginGate use the same private platform
// binding. Neither can call the other's paths. Provisioning has no dispatcher.
type Env = SharedBindings<Fetcher> & {
  BILLING?: Fetcher;
  LOGIN?: Fetcher;
  DISPATCHER?: DispatchNamespace;
  HOSTS?: KVNamespace;
  OA_ENV: OaEnv;
};
type Props = { installId: string };
type Gates = {
  BillingGate?: (o: { props: BillingGateProps }) => Fetcher;
  SharingGate?: (o: { props: Props }) => Fetcher;
};
type DispatchPermit = {
  topology?: "shared";
  installId: string;
  op: "note" | "accept" | "read" | "file";
  proof: {
    source: string;
    destination: string;
    x: string;
    digest: string;
    expires: number;
    home: boolean;
  };
};
const ORIGIN = "https://sharing.oa.internal";
const NOTES = "/xshare/v1/notes";
const REQUESTS = "/xshare/v1/requests";
const HOME = "/xshare/v1/home";
const CONFIRM = "/xshare/v1/confirm-home";
const PATHS = new Set([NOTES, REQUESTS, HOME, CONFIRM]);
const empty = (status: number) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });

export function sharingProps(
  gates: Gates,
  installId: string,
  env: Pick<Env, "LOGIN">,
) {
  if (!env.LOGIN || !gates.SharingGate || !isInstallId(installId)) return {};
  return { SHARING: gates.SharingGate({ props: { installId } }) };
}

// Only Profile's /me responses and the old home's confirmation need the
// signup link. Check the same rollout as /sharing through provisioning's
// private binding. A scheduler tick or an incoming note gets only the relay.
export async function requestSharingProps(
  gates: Gates,
  installId: string,
  env: Pick<Env, "LOGIN" | "OA_ENV">,
  req: Request,
  appHost?: string,
) {
  const props = sharingProps(gates, installId, env);
  if (
    !props.SHARING ||
    !env.LOGIN ||
    (env.OA_ENV !== "staging" && env.OA_ENV !== "prod")
  )
    return props;
  const { hostname, pathname } = new URL(req.url);
  const reqHost = hostname.toLowerCase().replace(/\.$/, "");
  const effectiveAppHost = appHost ?? appHostFor(reqHost, env.OA_ENV) ?? "";
  if (
    !effectiveAppHost ||
    reqHost !== effectiveAppHost ||
    !(
      (pathname === "/api/v1/me" &&
        (req.method === "GET" || req.method === "PATCH")) ||
      (pathname === "/api/v1/xshare/home/confirm" && req.method === "POST")
    )
  )
    return props;
  try {
    const res = await env.LOGIN.fetch(
      new Request(`${ORIGIN}/xshare/v1/home-capability`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [GATE_INSTALL_HEADER]: installId,
        },
        body: "{}",
        redirect: "manual",
        signal: AbortSignal.timeout(2000),
      }),
    );
    await res.body?.cancel();
    if (res.status === 204)
      return {
        ...props,
        SHARING_HOME_URL: `https://signup.${HOSTED_DOMAINS[env.OA_ENV].app}/sharing`,
      };
  } catch {
    // Older or unreachable provisioning must not take down /me.
  }
  return props;
}

// Preserve exact signed bytes (including a leading BOM for the codec to
// reject). Bound chunked bodies too, regardless of declared content length.
async function bytes(r: Request | Response, max: number) {
  if (!r.body || Number(r.headers.get("content-length")) > max) return null;
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const c = await reader.read();
    if (c.done) break;
    size += c.value.length;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(c.value);
  }
  const out = new Uint8Array(size);
  let i = 0;
  for (const c of chunks) {
    out.set(c, i);
    i += c.length;
  }
  return out;
}

async function deliver(
  env: Env,
  gates: Gates,
  r: Response,
  path: string,
  body: Uint8Array<ArrayBuffer>,
) {
  if (r.status !== 200) return empty(r.status === 503 ? 503 : 404);
  const { installId, proof, op, topology } = await r.json<DispatchPermit>();
  if (!isInstallId(installId) || proof.expires <= Math.floor(Date.now() / 1000))
    return empty(404);
  const target = new URL(proof.destination);
  if (
    target.origin !== proof.destination ||
    target.protocol !== "https:" ||
    target.port
  )
    return empty(404);
  const isDefaultAppHost =
    appHostFor(target.hostname, env.OA_ENV) === target.hostname;
  if (!isDefaultAppHost) {
    if (!isCustomAppHost(target.hostname, env.OA_ENV) || !env.HOSTS)
      return empty(404);
    const parsed = parseHostsValue(
      await env.HOSTS.get(target.hostname, { cacheTtl: 60 }),
    );
    if (
      !parsed ||
      parsed.mode !== "serving" ||
      parsed.installId !== installId ||
      (parsed.appHost ?? appHostFor(target.hostname, env.OA_ENV)) !==
        target.hostname
    )
      return empty(404);
  }
  // No incoming credentials, request headers, cookies, destination URL or
  // raw response headers are forwarded. The tenant gets only its own gate.
  if (!env.BILLING || !gates.BillingGate || !gates.SharingGate)
    return empty(503);
  const props = {
    SHARING_PROOF: proof,
    // Required for the target to honor operator suspension and the
    // Business outside-sharing default. Never forward a source gate.
    ...billingProps(
      { BillingGate: gates.BillingGate },
      installId,
      target.hostname,
      env,
    ),
    ...sharingProps(gates, installId, env),
  };
  let worker: Fetcher;
  if (topology === "shared") {
    worker = await sharedWorker(env, installId, target.hostname, props);
  } else {
    if (!env.DISPATCHER) return empty(503);
    await checkDedicated(env.TENANT_CONFIG, installId);
    worker = env.DISPATCHER.get(names(installId, env.OA_ENV).script, { props });
  }
  const result = await worker.fetch(
    new Request(proof.destination + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      redirect: "manual",
    }),
  );
  if (op === "note") {
    await result.body?.cancel();
    return empty(202);
  }
  if (op === "accept")
    return empty(
      result.status === 204 ? 204 : result.status === 503 ? 503 : 404,
    );
  if (result.status !== 200) return empty(result.status === 503 ? 503 : 404);
  if (op !== "read" && op !== "file") return empty(404);
  const data = await bytes(
    result,
    op === "read" ? 1024 * 1024 : 25 * 1024 * 1024,
  );
  return data
    ? new Response(data, {
        headers: {
          "content-type":
            op === "read" ? "application/json" : "application/octet-stream",
          "cache-control": "no-store",
        },
      })
    : empty(503);
}

export async function passSharingGate(
  req: Request,
  env: Env,
  props: Props,
  gates: Gates,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  try {
    const path = new URL(req.url).pathname;
    const binding = env.LOGIN;
    if (
      !binding ||
      !isInstallId(props.installId) ||
      req.method !== "POST" ||
      req.url !== ORIGIN + path ||
      !PATHS.has(path) ||
      req.headers.has("content-encoding") ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
        req.headers.get("content-type") ?? "",
      )
    )
      return empty(404);
    const body = await bytes(req, path === HOME ? 16384 : 8192);
    if (!body) return empty(404);
    const authorize = (delivery = false) =>
      binding.fetch(
        new Request(ORIGIN + path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [GATE_INSTALL_HEADER]: props.installId,
            ...(delivery ? { "x-oa-delivery": "1" } : {}),
          },
          body,
          redirect: "manual",
        }),
      );
    const auth = await authorize();
    if (!auth.ok)
      return empty([404, 429, 503].includes(auth.status) ? auth.status : 503);
    if (path === HOME && auth.status === 200) {
      const { eligible } = await auth.json<{ eligible: boolean[] }>();
      if (
        !Array.isArray(eligible) ||
        eligible.length > 25 ||
        eligible.some((e) => typeof e !== "boolean")
      )
        return empty(503);
      return Response.json(
        { eligible },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (path === CONFIRM) return empty(auth.status === 204 ? 204 : 404);
    if (path === NOTES && auth.status === 202) {
      // Only after durable admission. Recipient lookup and delivery are
      // private: every outcome, including no home, is the same empty 202.
      ctx.waitUntil(
        authorize(true)
          .then((r) => deliver(env, gates, r, path, body))
          .then(
            () => {},
            () => {},
          ),
      );
      return empty(202);
    }
    if (path !== REQUESTS) return empty(404);
    return await deliver(env, gates, auth, path, body);
  } catch {
    return empty(503);
  }
}
export class SharingGate extends WorkerEntrypoint<Env, Props> {
  override fetch(req: Request) {
    return passSharingGate(
      req,
      this.env,
      this.ctx.props,
      this.ctx.exports as unknown as Gates,
      this.ctx,
    );
  }
}
