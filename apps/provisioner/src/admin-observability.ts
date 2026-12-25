import { WorkerEntrypoint } from "cloudflare:workers";
import { isInstallId, names } from "@oa/provision/names";
import { isolatedVars } from "@oa/provision/shared";
import {
  ADMIN_SUPPORT_ACCESS_REDEEM_PATH,
  ADMIN_TELEMETRY_PATH,
  type AdminObservabilityRpc,
  type AdminObservabilityRpcResponse,
} from "@oa/provision/telemetry";
import type { OpsEnv } from "./ops.js";
import { workspace } from "./tenant-config.js";

function isRpcMethodMissing(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return /not a function|does not implement|no such method|is undefined/i.test(
    e.message,
  );
}

async function dispatchAdminObservability(
  env: OpsEnv,
  installId: string,
  path: typeof ADMIN_TELEMETRY_PATH | typeof ADMIN_SUPPORT_ACCESS_REDEEM_PATH,
  method: "GET" | "POST",
  bodyJson: string | null,
): Promise<AdminObservabilityRpcResponse> {
  if (
    (env.OA_ENV !== "staging" && env.OA_ENV !== "prod") ||
    !isInstallId(installId)
  ) {
    return { status: 404, body: "" };
  }
  const isTelemetry =
    method === "GET" && path === ADMIN_TELEMETRY_PATH && bodyJson === null;
  const isRedeem =
    method === "POST" &&
    path === ADMIN_SUPPORT_ACCESS_REDEEM_PATH &&
    typeof bodyJson === "string" &&
    bodyJson.length > 0 &&
    bodyJson.length <= 4096;
  if (!isTelemetry && !isRedeem) {
    return { status: 400, body: "" };
  }

  const row = await env.PLATFORM_DB.prepare(
    `SELECT i.id, i.topology, i.app_host, i.state, i.test_hooks,
            l.serving_mode, l.suspended_at, l.deleted_at
       FROM installs i
       LEFT JOIN install_lifecycle l ON l.install_id = i.id
      WHERE i.id = ?1`,
  )
    .bind(installId)
    .first<{
      id: string;
      topology: string | null;
      app_host: string | null;
      state: string;
      test_hooks: number;
      serving_mode: string | null;
      suspended_at: number | null;
      deleted_at: number | null;
    }>();

  if (!row) return { status: 404, body: "" };
  if (
    row.state !== "active" ||
    row.deleted_at !== null ||
    row.suspended_at !== null ||
    (row.serving_mode !== null && row.serving_mode !== "serving") ||
    !row.app_host
  ) {
    return { status: 503, body: "" };
  }

  if (row.topology === "shared") {
    let tenant: Awaited<ReturnType<typeof workspace>>["data"]["tenant"];
    try {
      ({
        data: { tenant },
      } = await workspace(env, installId, "serve"));
    } catch {
      return { status: 503, body: "" };
    }
    const control = isolatedVars(tenant.vars)
      ? env.OA_ENV === "staging"
        ? env.REDLINE_CONTROL
        : undefined
      : env.SHARED_CONTROL;
    if (!control || typeof control.adminFetch !== "function") {
      return { status: 404, body: "" };
    }
    try {
      return await control.adminFetch(tenant, path, method, bodyJson);
    } catch (e) {
      if (isRpcMethodMissing(e)) return { status: 404, body: "" };
      throw e;
    }
  }

  if (!env.DISPATCHER) return { status: 503, body: "" };
  const script = names(installId, env.OA_ENV).script;
  const w = env.DISPATCHER.get(script, {
    props: { ADMIN_OBSERVABILITY: true },
  });
  const req = new Request(`https://${row.app_host}${path}`, {
    method,
    redirect: "manual",
    ...(isRedeem && bodyJson !== null
      ? {
          headers: { "content-type": "application/json" },
          body: bodyJson,
        }
      : {}),
  });
  const res = await w.fetch(req);
  return { status: res.status, body: await res.text() };
}

// Bound only to provisioning and scheduler. Injects the unforgeable
// `ADMIN_OBSERVABILITY: true` capability prop onto the target install
// (dedicated via WfP dispatch, shared via SharedControl -> SharedTasks) and
// strictly allowlists only telemetry read and support-access redeem.
export class AdminObservability
  extends WorkerEntrypoint<OpsEnv>
  implements AdminObservabilityRpc
{
  fetchTelemetry(installId: string): Promise<AdminObservabilityRpcResponse> {
    return dispatchAdminObservability(
      this.env,
      installId,
      ADMIN_TELEMETRY_PATH,
      "GET",
      null,
    );
  }

  redeemSupportAccess(
    installId: string,
    bodyJson: string,
  ): Promise<AdminObservabilityRpcResponse> {
    return dispatchAdminObservability(
      this.env,
      installId,
      ADMIN_SUPPORT_ACCESS_REDEEM_PATH,
      "POST",
      bodyJson,
    );
  }
}
