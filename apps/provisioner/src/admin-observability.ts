import { WorkerEntrypoint } from "cloudflare:workers";
import { cfClient, HOSTED_DOMAINS } from "@oa/provision";
import { isInstallId, names } from "@oa/provision/names";
import { isolatedVars } from "@oa/provision/shared";
import {
  ADMIN_SUPPORT_ACCESS_REDEEM_PATH,
  ADMIN_TELEMETRY_PATH,
  type AdminObservabilityRpc,
  type AdminObservabilityRpcResponse,
  type DomainCheckItem,
  type DomainHealthReport,
} from "@oa/provision/telemetry";
import type { OpsEnv } from "./ops.js";
import { transient } from "./provisioner.js";
import { workspace } from "./tenant-config.js";

const PROBE_TIMEOUT_MS = 3_500;
const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function isRpcMethodMissing(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return /not a function|does not implement|no such method|is undefined/i.test(
    e.message,
  );
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function extractDomain(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  const candidate = at >= 0 ? trimmed.slice(at + 1) : trimmed;
  return candidate && candidate.length <= 253 && DOMAIN_RE.test(candidate)
    ? candidate
    : null;
}

async function checkEmailDomain(
  env: OpsEnv,
  emailFromDomain: string | null | undefined,
  defaultAppDomain: string,
  doFetch: typeof fetch,
): Promise<DomainCheckItem> {
  const customDomain = extractDomain(emailFromDomain);
  const welcomeDomain = extractDomain(
    (env as { WELCOME_FROM?: string }).WELCOME_FROM,
  );
  const domain = customDomain ?? welcomeDomain;
  if (!domain) {
    return { status: "not_configured", detail: "Not configured", domain: null };
  }
  // Platform-managed default sender domain is already verified at platform level.
  if (
    !customDomain ||
    domain === welcomeDomain ||
    domain === defaultAppDomain
  ) {
    return {
      status: "ok",
      detail: "Verified",
      domain,
    };
  }
  // Custom email sending domain: verify SPF TXT record via DNS-over-HTTPS.
  try {
    const res = await withTimeout(
      doFetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=TXT`,
        {
          method: "GET",
          headers: { accept: "application/dns-json" },
          redirect: "manual",
        },
      ),
      PROBE_TIMEOUT_MS,
    );
    if (!res.ok) {
      await res.body?.cancel();
      return {
        status: "pending",
        detail: "Verification check unavailable",
        domain,
      };
    }
    const data = (await res.json().catch(() => null)) as {
      Answer?: { data?: unknown }[];
    } | null;
    const answers = Array.isArray(data?.Answer) ? data.Answer : [];
    const hasSpf = answers.some(
      (a) =>
        typeof a?.data === "string" && a.data.toLowerCase().includes("v=spf1"),
    );
    return hasSpf
      ? { status: "ok", detail: "Verified", domain }
      : { status: "degraded", detail: "Not verified", domain };
  } catch {
    return {
      status: "pending",
      detail: "Verification check unavailable",
      domain,
    };
  }
}

export async function probeInstallDomainHealth(
  env: OpsEnv,
  installId: string,
  emailFromDomain?: string | null,
  doFetch: typeof fetch = fetch,
  now = Date.now(),
): Promise<DomainHealthReport> {
  if (
    (env.OA_ENV !== "staging" && env.OA_ENV !== "prod") ||
    !isInstallId(installId)
  ) {
    return {
      checkedAt: now,
      dns: { status: "error", detail: "Install not found", domain: null },
      tls: { status: "error", detail: "Install not found", domain: null },
      emailDomain: {
        status: "not_configured",
        detail: "Not configured",
        domain: null,
      },
    };
  }
  const defaultAppDomain = HOSTED_DOMAINS[env.OA_ENV].app;

  const row = await env.PLATFORM_DB.prepare(
    `SELECT i.id, i.app_host, i.state, l.serving_mode, l.suspended_at, l.deleted_at
       FROM installs i
       LEFT JOIN install_lifecycle l ON l.install_id = i.id
      WHERE i.id = ?1`,
  )
    .bind(installId)
    .first<{
      id: string;
      app_host: string | null;
      state: string;
      serving_mode: string | null;
      suspended_at: number | null;
      deleted_at: number | null;
    }>();

  if (!row?.app_host) {
    return {
      checkedAt: now,
      dns: { status: "error", detail: "Install not found", domain: null },
      tls: { status: "error", detail: "Install not found", domain: null },
      emailDomain: {
        status: "not_configured",
        detail: "Not configured",
        domain: null,
      },
    };
  }
  const appHost = row.app_host;

  const emailDomainPromise = checkEmailDomain(
    env,
    emailFromDomain,
    defaultAppDomain,
    doFetch,
  );

  const serving =
    row.state === "active" &&
    row.deleted_at === null &&
    row.suspended_at === null &&
    (row.serving_mode === null || row.serving_mode === "serving");

  if (!serving) {
    return {
      checkedAt: now,
      dns: {
        status: "degraded",
        detail: `Install is ${row.state}`,
        domain: row.app_host,
      },
      tls: {
        status: "degraded",
        detail: `Install is ${row.state}`,
        domain: row.app_host,
      },
      emailDomain: await emailDomainPromise,
    };
  }

  const probeDnsTls = async (): Promise<{
    dns: DomainCheckItem;
    tls: DomainCheckItem;
  }> => {
    const claim = await env.PLATFORM_DB.prepare(
      "SELECT host, state, cf_hostname_id FROM custom_domain_claims WHERE install_id = ?1",
    )
      .bind(installId)
      .first<{
        host: string;
        state: string;
        cf_hostname_id: string | null;
      }>()
      .catch(() => null);

    if (claim) {
      if (claim.state !== "active") {
        return {
          dns: {
            status: "pending",
            detail: `Custom domain ${claim.state}`,
            domain: claim.host,
          },
          tls: {
            status: "pending",
            detail: "Waiting for domain verification",
            domain: claim.host,
          },
        };
      }
      if (env.PROVISION_TOKEN && env.ACCOUNT_ID) {
        try {
          const token = await withTimeout(
            transient(env.PROVISION_TOKEN.get()),
            PROBE_TIMEOUT_MS,
          );
          const cf = cfClient({
            accountId: env.ACCOUNT_ID,
            token,
            fetch: doFetch,
          });
          const zoneId = await withTimeout(
            cf.zoneIdByName(defaultAppDomain),
            PROBE_TIMEOUT_MS,
          );
          const list = zoneId
            ? await withTimeout(
                cf.listCustomHostnamesByName(zoneId, claim.host),
                PROBE_TIMEOUT_MS,
              )
            : [];
          const match =
            list.find((h) =>
              claim.cf_hostname_id
                ? h.id === claim.cf_hostname_id
                : h.hostname.toLowerCase() === claim.host.toLowerCase(),
            ) ?? null;
          if (!match) {
            return {
              dns: {
                status: "degraded",
                detail: "Custom hostname record missing",
                domain: claim.host,
              },
              tls: {
                status: "degraded",
                detail: "Certificate unavailable",
                domain: claim.host,
              },
            };
          }
          const dns: DomainCheckItem =
            match.status === "active"
              ? { status: "ok", detail: "Correct", domain: claim.host }
              : match.status.startsWith("pending")
                ? {
                    status: "pending",
                    detail: "Pending verification",
                    domain: claim.host,
                  }
                : {
                    status: "degraded",
                    detail: `Hostname ${match.status}`,
                    domain: claim.host,
                  };
          const sslStatus = match.ssl?.status ?? "unknown";
          const tls: DomainCheckItem =
            sslStatus === "active"
              ? { status: "ok", detail: "Active", domain: claim.host }
              : sslStatus.startsWith("pending")
                ? {
                    status: "pending",
                    detail: "Issuing certificate",
                    domain: claim.host,
                  }
                : {
                    status: "degraded",
                    detail: `Certificate ${sslStatus}`,
                    domain: claim.host,
                  };
          return { dns, tls };
        } catch {
          return {
            dns: {
              status: "degraded",
              detail: "Could not verify custom hostname",
              domain: claim.host,
            },
            tls: {
              status: "degraded",
              detail: "Could not verify TLS status",
              domain: claim.host,
            },
          };
        }
      }
      return {
        dns: { status: "ok", detail: "Correct", domain: claim.host },
        tls: { status: "ok", detail: "Active", domain: claim.host },
      };
    }

    // Platform-managed subdomain (*.open-artifacts.app / *.open-artifacts-staging.app):
    // DNS and Universal TLS are platform-managed; verify routing map when HOSTS is bound.
    let mapped = true;
    if (env.HOSTS) {
      try {
        mapped =
          (await withTimeout(env.HOSTS.get(appHost), PROBE_TIMEOUT_MS)) !==
          null;
      } catch {
        mapped = true;
      }
    }
    return {
      dns: mapped
        ? { status: "ok", detail: "Correct", domain: appHost }
        : {
            status: "degraded",
            detail: "Host route missing",
            domain: appHost,
          },
      tls: mapped
        ? { status: "ok", detail: "Active", domain: appHost }
        : {
            status: "degraded",
            detail: "Routing inactive",
            domain: appHost,
          },
    };
  };

  const [emailDomain, { dns, tls }] = await Promise.all([
    emailDomainPromise,
    probeDnsTls(),
  ]);

  return { checkedAt: now, dns, tls, emailDomain };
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
  const s = names(installId, env.OA_ENV).script;
  const w = env.DISPATCHER.get(s, { props: { ADMIN_OBSERVABILITY: true } });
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
// strictly allowlists telemetry read, support-access redeem, and domain health probes.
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

  probeDomainHealth(
    installId: string,
    emailFromDomain?: string | null,
  ): Promise<DomainHealthReport> {
    return probeInstallDomainHealth(this.env, installId, emailFromDomain);
  }
}
