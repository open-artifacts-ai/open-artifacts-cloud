import { isInstallId, isPlatformPrincipalId } from "./names.js";

/** Private wire shape of the App Worker's multitenant entry. */
export interface TenantConfig {
  installId: string;
  vars: Record<string, string>;
}

export interface TenantLookup {
  fetch(
    url: string,
    init: { redirect: "manual" },
  ): Promise<{
    ok: boolean;
    json(): Promise<unknown>;
  }>;
}

export interface SharedBindings<T> {
  TENANT_CONFIG?: TenantLookup;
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
  if (!r.ok) throw new Error("Workspace unavailable");
  return configOf(await r.json(), id);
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
  return env.SHARED_APP.forTenant({ ...props, TENANT });
}

// HOSTS may be cached for a minute. A stale bare id must not admit writes
// to the retained script during drain or after shared cutover.
export async function checkDedicated(
  service: TenantLookup | undefined,
  id: string,
) {
  if (!service) return;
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
