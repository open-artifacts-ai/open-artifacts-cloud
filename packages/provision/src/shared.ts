import { isInstallId, isPlatformPrincipalId } from "./names.js";

/** Private wire shape of the App Worker's multitenant entry. */
export interface TenantConfig {
  installId: string;
  vars: Record<string, string>;
}

export const WORKSPACE_MODE_HEADER = "x-oa-workspace-mode";

export type WorkspaceUnavailableMode = "paused" | "closed";

export class WorkspaceUnavailableError extends Error {
  readonly mode: WorkspaceUnavailableMode;
  constructor(mode: WorkspaceUnavailableMode) {
    super("Workspace unavailable");
    this.name = "WorkspaceUnavailableError";
    this.mode = mode;
  }
}

export interface TenantLookup {
  fetch(
    url: string,
    init: { redirect: "manual" },
  ): Promise<{
    ok: boolean;
    headers?: Pick<Headers, "get">;
    json(): Promise<unknown>;
  }>;
}

export interface SharedBindings<T> {
  TENANT_CONFIG?: TenantLookup;
  REDLINE_APP?: { forTenant(props: { TENANT: TenantConfig }): Promise<T> };
  SHARED_APP?: {
    forTenant(props: { TENANT: TenantConfig }): Promise<T>;
  };
}

export function workspaceId(id: unknown): id is string {
  return (
    typeof id === "string" && isInstallId(id) && !isPlatformPrincipalId(id)
  );
}

export function configOf(value: unknown, id: string): TenantConfig {
  const c = value as Partial<TenantConfig> | null;
  const v = c?.vars;
  if (
    !workspaceId(id) ||
    c?.installId !== id ||
    !v ||
    !Object.entries(v).every(
      ([k, s]) => /^[_A-Z0-9]+$/.test(k) && typeof s === "string",
    ) ||
    !v.APP_HOST ||
    !v.CONTENT_HOST ||
    v.APP_HOST === v.CONTENT_HOST ||
    !v.SESSION_SECRET ||
    !v.CONTENT_SIGNING_KEY ||
    !v.OWNER_EMAIL
  )
    throw new Error("Workspace unavailable");
  return { installId: id, vars: v };
}

export async function lookupTenant(
  service: TenantLookup | undefined,
  id: string,
) {
  if (!service || !workspaceId(id)) throw new Error("Workspace unavailable");
  const r = await service.fetch(`https://config.internal/workspaces/${id}`, {
    redirect: "manual",
  });
  if (!r.ok) {
    const mode = r.headers?.get(WORKSPACE_MODE_HEADER);
    if (mode === "paused" || mode === "closed")
      throw new WorkspaceUnavailableError(mode);
    throw new Error("Workspace unavailable");
  }
  return configOf(await r.json(), id);
}

export function isolatedVars(v: TenantConfig["vars"]) {
  return (
    v.REDLINE_ATTEMPT !== undefined ||
    v.REDLINE_SIGNUP !== undefined ||
    v.TEST_HOOKS !== undefined ||
    v.TEST_HOOK_KEY !== undefined
  );
}

// Only loopback bindings support dynamic ctx.props. The private App factory
// returns a loopback Fetcher, keeping capabilities out of the HTTP request.
export async function sharedWorker<T>(
  env: SharedBindings<T>,
  id: string,
  host: string,
  props: object,
): Promise<T> {
  if (!env.SHARED_APP) throw new Error("Workspace unavailable");
  const TENANT = await lookupTenant(env.TENANT_CONFIG, id);
  const v = TENANT.vars;
  if (
    host !== v.APP_HOST &&
    host !== v.CONTENT_HOST &&
    !v.SITE_HOSTS?.split(",").some((site) => site.trim().toLowerCase() === host)
  )
    throw new Error("Workspace unavailable");
  if (isolatedVars(v)) {
    if (
      !env.REDLINE_APP ||
      (v.REDLINE_ATTEMPT === undefined) === (v.REDLINE_SIGNUP === undefined) ||
      !(v.REDLINE_ATTEMPT || v.REDLINE_SIGNUP) ||
      v.TEST_HOOKS !== "1" ||
      !v.TEST_HOOK_KEY
    )
      throw new Error("Fixture Worker unavailable");
    return env.REDLINE_APP.forTenant({ ...props, TENANT });
  }
  return env.SHARED_APP.forTenant({ ...props, TENANT });
}

// HOSTS may be cached for a minute. A stale bare id must not admit writes
// to the retained script during drain or after shared cutover.
export async function checkDedicated(
  service: TenantLookup | undefined,
  id: string,
) {
  if (!service) throw new Error("Dedicated workspace unavailable");
  if (
    !workspaceId(id) ||
    !(
      await service.fetch("https://config.internal/dedicated/" + id, {
        redirect: "manual",
      })
    ).ok
  )
    throw new Error("Dedicated workspace unavailable");
}

// Private migration RPCs. The payload is opaque outside the platform and
// travels directly between endpoints, never through Workflow checkpoints.
export type DoKind = "artifact_runtime" | "bus_hub" | "doc_room";
export type DoSnapshot = {
  kind: DoKind;
  empty: boolean;
  tables: unknown;
  kv?: unknown;
  sha256: string;
};
export type DoTenant = Pick<TenantConfig, "installId">;
export interface DoTransfer {
  exportDo?(tenant: DoTenant, kind: DoKind, name: string): Promise<DoSnapshot>;
  importDo?(
    tenant: DoTenant,
    kind: DoKind,
    name: string,
    payload: DoSnapshot,
  ): Promise<{ sha256: string }>;
}

/** ManageInstall update action for atomic custom-subdomain bind/unbind (cloud #1090). */
export const CUSTOM_DOMAIN_ACTION = "set_custom_domain";

/** ManageInstall update action for idempotent shared BYOK_ENCRYPTION_KEY backfill (open-artifacts#5711). */
export const BACKFILL_BYOK_KEY_ACTION = "backfill_byok_key";

/** System actor_key permitted to run internal hosted-backfill jobs in ManageInstall (open-artifacts#5711). */
export const HOSTED_BACKFILL_ACTOR_KEY = "system:hosted-backfill";

export {
  MAX_SELFTEST_REVOKE_TOKENS,
  parseSelftestRevokeTargets,
  type RevokeSelftestTokensInput,
  type RevokeSelftestTokensResult,
  revokeAbandonedSelftestTokensInSql,
  SELFTEST_JOB_ID_RE,
  SELFTEST_LABEL_RE,
  SELFTEST_REVOKE_ACTION,
  SELFTEST_TOKEN_ID_RE,
  SELFTEST_USER_ID_RE,
  type SelftestRevokeTarget,
  type SqlCursorLike,
  type SqlStorageLike,
  validateSelftestRevokeInput,
} from "./selftest-revoke.js";
