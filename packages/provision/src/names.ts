import { parseDomains } from "@oa/auth-core/domains";
import { STAGING_TEST_DOMAIN } from "@oa/provisioning-contract/constants";
import {
  isValidSlug,
  RESERVED_SLUGS,
  SLUG_RE,
  slugRule,
} from "@oa/provisioning-contract/slugs";
import type { InstallId } from "./types.js";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const ID_RE = /^i[a-z0-9]{11}$/;
const HOSTS_VALUE_RE = /^(?:(paused|closed):)?(shared:)?(i[a-z0-9]{11})$/;

// Moved to @oa/provisioning-contract (design v7 section 3); re-exported here.
export { isValidSlug, RESERVED_SLUGS, SLUG_RE, slugRule };

export function isInstallId(s: string): s is InstallId {
  return ID_RE.test(s);
}

/** "i" + 11 base32 chars; a 5-bit mask over random bytes, so no modulo bias. */
export function newInstallId(): InstallId {
  const bytes = crypto.getRandomValues(new Uint8Array(11));
  let out = "i";
  for (const b of bytes) out += ALPHABET[b & 31];
  return out;
}

/**
 * Platform principals on the broker registries (design v7 4.1): valid install
 * ids that newInstallId can never mint (its alphabet has no 0, 1, 8 or 9).
 * No install is ever created with one.
 */
export const PLATFORM_PRINCIPAL_IDS: readonly InstallId[] = Object.freeze([
  "i000000admin",
  "i00000signup",
]);

export const isPlatformPrincipalId = (id: unknown): boolean =>
  typeof id === "string" && PLATFORM_PRINCIPAL_IDS.includes(id);

export { STAGING_TEST_DOMAIN };

/**
 * Every TEST_DOMAIN redline_creds accepts on a stored staging row, matched
 * exactly (never a suffix): the API's, plus rl-a's and rl-b's from their
 * hosted-ops creates (red-line run 41272181391). Creates still set only
 * STAGING_TEST_DOMAIN.
 */
export const REDLINE_TEST_DOMAINS: readonly string[] = Object.freeze([
  STAGING_TEST_DOMAIN,
  "guests.oa-redline-a.fyi",
  "guests.oa-redline-c.fyi",
]);

/** What a HOSTS value says dispatch does with its host (design v7 5.5). */
export type HostsMode = "serving" | "paused" | "closed";
export type Topology = "dedicated" | "shared";

export type ParsedHostsValue =
  | {
      installId: InstallId;
      mode: HostsMode;
      topology: Topology;
      appHost?: string;
      slug?: string;
    }
  | {
      installId: InstallId;
      mode: "redirect";
      redirectTo: string;
    };

const CUSTOM_HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED_CUSTOM_TLDS = new Set([
  "localhost",
  "local",
  "internal",
  "arpa",
  "invalid",
  "example",
  "test",
]);

function isValidCustomHostShape(host: unknown): host is string {
  if (typeof host !== "string" || host.length === 0 || host.length > 253)
    return false;
  if (host !== host.toLowerCase()) return false;
  const labels = host.split(".");
  if (labels.length < 3) return false;
  if (labels[0] === "www") return false;
  for (const label of labels) {
    if (!CUSTOM_HOST_LABEL_RE.test(label) || label.startsWith("xn--"))
      return false;
  }
  const tld = labels[labels.length - 1] as string;
  if (/^[0-9]+$/.test(tld) || RESERVED_CUSTOM_TLDS.has(tld)) return false;
  for (const d of Object.values(HOSTED_DOMAINS)) {
    if (
      host === d.app ||
      host.endsWith(`.${d.app}`) ||
      host === d.content ||
      host.endsWith(`.${d.content}`)
    )
      return false;
  }
  return true;
}

/**
 * A bare id always means dedicated. The shared: marker stays inside a
 * pause/close prefix so either topology can be resumed without guessing.
 * Structured JSON entries carry canonical appHost/slug or a 308 redirect
 * target for custom-domain installs (cloud #1090).
 */
export function parseHostsValue(v: unknown): ParsedHostsValue | null {
  if (typeof v !== "string") return null;
  if (v.startsWith("{")) {
    let raw: unknown;
    try {
      raw = JSON.parse(v);
    } catch {
      return null;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const o = raw as Record<string, unknown>;
    if (
      typeof o.id !== "string" ||
      !isInstallId(o.id) ||
      isPlatformPrincipalId(o.id)
    )
      return null;
    const keys = Object.keys(o);
    if (o.mode === "redirect") {
      if (keys.length !== 3 || !isValidCustomHostShape(o.redirectTo))
        return null;
      return {
        installId: o.id,
        mode: "redirect",
        redirectTo: o.redirectTo,
      };
    }
    if (
      (o.mode === "serving" || o.mode === "paused" || o.mode === "closed") &&
      (o.topology === "shared" || o.topology === "dedicated") &&
      keys.length === 5 &&
      typeof o.appHost === "string" &&
      (isValidCustomHostShape(o.appHost) ||
        isAppHost(o.appHost, "staging") ||
        isAppHost(o.appHost, "prod")) &&
      typeof o.slug === "string" &&
      slugRule(o.slug) === "ok"
    ) {
      return {
        installId: o.id,
        mode: o.mode,
        topology: o.topology,
        appHost: o.appHost,
        slug: o.slug,
      };
    }
    return null;
  }
  const m = HOSTS_VALUE_RE.exec(v);
  // A platform principal is never an install (4.1), so never a serving host.
  if (!m || isPlatformPrincipalId(m[3])) return null;
  return {
    installId: m[3] as InstallId,
    topology: m[2] ? "shared" : "dedicated",
    mode: (m[1] as "paused" | "closed" | undefined) ?? "serving",
  };
}

/** Structured serving/paused/closed HOSTS value carrying canonical appHost & slug. */
export function formatHostsValue(entry: {
  id: InstallId;
  topology: Topology;
  mode: HostsMode;
  appHost: string;
  slug: string;
}): string {
  if (!isInstallId(entry.id))
    throw new Error("formatHostsValue needs an install id");
  if (isPlatformPrincipalId(entry.id))
    throw new Error(
      "formatHostsValue: a platform principal is never an install",
    );
  if (entry.topology !== "dedicated" && entry.topology !== "shared")
    throw new Error("unknown HOSTS topology");
  if (
    entry.mode !== "serving" &&
    entry.mode !== "paused" &&
    entry.mode !== "closed"
  )
    throw new Error(`unknown HOSTS mode ${String(entry.mode)}`);
  if (
    !isValidCustomHostShape(entry.appHost) &&
    !isAppHost(entry.appHost, "staging") &&
    !isAppHost(entry.appHost, "prod")
  )
    throw new Error(`invalid HOSTS appHost: ${String(entry.appHost)}`);
  if (slugRule(entry.slug) !== "ok")
    throw new Error(`invalid HOSTS slug: ${String(entry.slug)}`);
  return JSON.stringify({
    id: entry.id,
    topology: entry.topology,
    mode: entry.mode,
    appHost: entry.appHost,
    slug: entry.slug,
  });
}

/** Structured redirect HOSTS value for a legacy <slug>.<app> host (cloud #1090). */
export function formatHostsRedirect(entry: {
  id: InstallId;
  redirectTo: string;
}): string {
  if (!isInstallId(entry.id))
    throw new Error("formatHostsRedirect needs an install id");
  if (isPlatformPrincipalId(entry.id))
    throw new Error(
      "formatHostsRedirect: a platform principal is never an install",
    );
  if (!isValidCustomHostShape(entry.redirectTo))
    throw new Error(`invalid HOSTS redirectTo: ${String(entry.redirectTo)}`);
  return JSON.stringify({
    id: entry.id,
    mode: "redirect",
    redirectTo: entry.redirectTo,
  });
}

/** The HOSTS value for `id` in `mode`; parseHostsValue reads it back. */
export function hostsValue(
  id: InstallId,
  mode: HostsMode,
  topology: Topology = "dedicated",
): string {
  if (!isInstallId(id)) throw new Error("hostsValue needs an install id");
  if (isPlatformPrincipalId(id))
    throw new Error("hostsValue: a platform principal is never an install");
  if (topology !== "dedicated" && topology !== "shared")
    throw new Error("unknown HOSTS topology");
  const value = topology === "shared" ? `shared:${id}` : id;
  if (mode === "serving") return value;
  if (mode === "paused" || mode === "closed") return `${mode}:${value}`;
  throw new Error(`unknown HOSTS mode ${String(mode)}`);
}

export type Env = "staging" | "prod";

/** The tenant domain pair of each env (user decision, 2026-10-21). Dispatch,
 * the scheduler and billing build and check an install's app host from it. */
export const HOSTED_DOMAINS: Readonly<
  Record<Env, Readonly<{ app: string; content: string }>>
> = Object.freeze({
  staging: Object.freeze({
    app: "open-artifacts-staging.app",
    content: "open-artifacts-staging.page",
  }),
  prod: Object.freeze({
    app: "open-artifacts.app",
    content: "open-artifacts.page",
  }),
});

/** A trial's length from its start: the billing Worker and the backfill. */
export const TRIAL_MS = 30 * 86_400_000;

/**
 * Platform-wide var defaults per env, rendered at create for a name the
 * caller does not pass (a caller value wins; updateVars changes or clears
 * them). An empty value is no default. The hosted Solo caps are 1 GiB,
 * 10,000 data docs and 1,000 daily writes, plus a 5,000 install-wide daily
 * write total (decided by the user 2026-11-10).
 * Change a default only when no install is in `creating`: the defaults are
 * part of create's inputs hash, so a resume would refuse.
 */
export const HOSTED_DEFAULT_VARS: Readonly<
  Record<Env, Readonly<Record<string, string>>>
> = Object.freeze({
  staging: Object.freeze({
    FREE_STORAGE_BYTES: "1073741824",
    FREE_DATA_DOCS: "10000",
    FREE_DATA_DAILY_WRITES: "1000",
    FREE_DATA_DAILY_WRITES_TOTAL: "5000",
  }),
  prod: Object.freeze({
    FREE_STORAGE_BYTES: "1073741824",
    FREE_DATA_DOCS: "10000",
    FREE_DATA_DAILY_WRITES: "1000",
    FREE_DATA_DAILY_WRITES_TOTAL: "5000",
  }),
});

/**
 * Every default set a create once rendered, oldest first: none (before the
 * Solo caps) and cloud #68's three caps. A run hashed under one of them
 * still resumes and replays; see WfpProvisioner.create.
 */
export const PREVIOUS_DEFAULT_VARS: readonly Readonly<
  Record<string, string>
>[] = Object.freeze([
  Object.freeze({}),
  Object.freeze({
    FREE_STORAGE_BYTES: "1073741824",
    FREE_DATA_DOCS: "10000",
    FREE_DATA_DAILY_WRITES: "1000",
  }),
]);

/** The caller's vars plus each non-empty default it does not set. */
export function withDefaultVars(
  vars: Readonly<Record<string, string>>,
  defaults: Readonly<Record<string, string>>,
): Record<string, string> {
  const out = { ...vars };
  for (const [k, v] of Object.entries(defaults))
    if (v !== "" && !Object.hasOwn(out, k)) out[k] = v;
  return out;
}

const APP_LABEL = /^[a-z0-9-]+$/;

/**
 * True only for `<label>.<env app domain>`, the shape of an install's app
 * host. Billing accepts the gate's app host only in this shape.
 */
export function isAppHost(host: unknown, env: Env): host is string {
  if (typeof host !== "string" || !Object.hasOwn(HOSTED_DOMAINS, env))
    return false;
  const suffix = `.${HOSTED_DOMAINS[env].app}`;
  return host.endsWith(suffix) && APP_LABEL.test(host.slice(0, -suffix.length));
}

/**
 * True only for a customer-owned subdomain (at least 3 labels, e.g.
 * `artifacts.finqore.com`), rejecting apex domains, `www.*`, IP literals,
 * reserved/internal TLDs, punycode `xn--*` labels, and all platform/hosted
 * domains across every environment (cloud #1090).
 */
export function isCustomAppHost(host: unknown, env: Env): host is string {
  return Object.hasOwn(HOSTED_DOMAINS, env) && isValidCustomHostShape(host);
}

/** DNS TXT record name binding a custom subdomain to a specific install and env (cloud #1090). */
export function customDomainVerifyName(hostname: string): string {
  return `_oa-verify.${hostname.toLowerCase()}`;
}

/** Expected DNS TXT value at `_oa-verify.<hostname>` binding it to `(installId, env)` (cloud #1090). */
export function customDomainVerifyValue(installId: string, env: Env): string {
  return `oa-install=${installId};env=${env}`;
}

/**
 * The app host of the install that holds `host` (its app or its content
 * host: both are <slug>.<domain>, the same slug), or null for any other
 * name. Dispatch calls it only with a host HOSTS maps to the install.
 */
export function appHostFor(host: string, env: Env): string | null {
  if (!Object.hasOwn(HOSTED_DOMAINS, env)) return null;
  const { app, content } = HOSTED_DOMAINS[env];
  for (const d of [app, content]) {
    const slug = host.endsWith(`.${d}`) ? host.slice(0, -d.length - 1) : "";
    if (APP_LABEL.test(slug)) return `${slug}.${app}`;
  }
  return null;
}

/** Every hosted resource name carries its environment; the account is shared. */
export const ENV_PREFIX: Readonly<Record<Env, string>> = Object.freeze({
  staging: "oa-s-",
  prod: "oa-p-",
});

export class ForeignResource extends Error {
  constructor(name: string, env?: unknown) {
    super(
      `refusing to touch ${JSON.stringify(name)}: not an ${String(env)} resource`,
    );
    this.name = "ForeignResource";
  }
}

/** Throws unless `name` starts with the exact prefix of `env` (case-sensitive). */
export function assertOwnResource(name: string, env: Env): void {
  const p = Object.hasOwn(ENV_PREFIX, env) ? ENV_PREFIX[env] : undefined;
  if (p === undefined || typeof name !== "string" || !name.startsWith(p))
    throw new ForeignResource(String(name), env);
}

export function names(
  id: InstallId,
  env: Env,
): { script: string; d1: string; r2: string; kv: string } {
  if (!Object.hasOwn(ENV_PREFIX, env)) throw new ForeignResource(id, env);
  const p = ENV_PREFIX[env];
  return {
    script: `${p}${id}`,
    d1: `${p}${id}`,
    r2: `${p}${id}`,
    kv: `${p}${id}-oauth`,
  };
}

export function platformNames(env: Env): {
  db: string;
  releases: string;
  registry: string;
  scheduler: string;
  inventory: string;
  broker: string;
  directoryBroker: string;
  directoryRegistry: string;
  dispatch: string;
  hosts: string;
  turnstile: string;
  provisionToken: string;
  provisioner: string;
  provisionInstall: string;
  manageInstall: string;
  signups: string;
  signupsDlq: string;
  fleetWake: string;
  billing: string;
} {
  if (!Object.hasOwn(ENV_PREFIX, env)) throw new ForeignResource("", env);
  const p = ENV_PREFIX[env];
  return {
    db: `${p}platform`,
    releases: `${p}releases`,
    registry: `${p}broker-registry`,
    scheduler: `${p}scheduler`,
    inventory: `${p}inventory`,
    broker: `${p}auth-broker`,
    // P3 directory broker. It binds only directoryRegistry, a copy of the
    // install registry that provision keeps: KV has no read-only binding, so
    // it must never bind the sign-in registry above.
    directoryBroker: `${p}directory-broker`,
    directoryRegistry: `${p}directory-registry`,
    dispatch: `${p}dispatch`,
    // HOSTS KV (host -> install id): written by create/delete, read by dispatch.
    hosts: `${p}hosts`,
    // The one Turnstile widget of the env (created once by Task 8's init).
    turnstile: `${p}turnstile`,
    // The provisioner's Cloudflare token: a Secrets Store secret, bound by
    // oa-<p>-provisioner only (design v7 2.5).
    provisionToken: `${p}provision-token`,
    // design v7 2.4: the provisioner script and the two Workflows it hosts
    // (classes ProvisionInstall, ManageInstall); the API and the scheduler
    // bind them with script_name = provisioner.
    provisioner: `${p}provisioner`,
    provisionInstall: `${p}provision-install`,
    manageInstall: `${p}manage-install`,
    // design v7 2.4, 10.2 (#859 apps/provisioner/wrangler.jsonc): the
    // self-serve queue (API producer, provisioner consumer) and its DLQ.
    signups: `${p}signups`,
    signupsDlq: `${p}signups-dlq`,
    // cloud #264: the platform deploy wakes the scheduler's fleet run here
    // (deploy producer over the API, scheduler consumer).
    fleetWake: `${p}fleet-wake`,
    // The tier store: the billing Worker and its own D1 share this name.
    billing: `${p}billing`,
  };
}

export function hosts(
  slug: string,
  domains: { app: string; content: string },
): { appHost: string; contentHost: string } {
  // The slug rule lives in @oa/shared (it also refuses "--" at positions
  // 3-4: IDNA-reserved, so "xn--" punycode could render as another name).
  if (slugRule(slug) !== "ok") throw new Error(`invalid slug: ${slug}`);
  const { app, content } = domains;
  if (
    app === content ||
    app.endsWith(`.${content}`) ||
    content.endsWith(`.${app}`)
  ) {
    throw new Error("app and content domain must be distinct and not nested");
  }
  return { appHost: `${slug}.${app}`, contentHost: `${slug}.${content}` };
}

// The install registry format, shared by provision (the writer) and the auth
// broker (the reader, apps/auth-broker/src/registry.ts, which imports these
// from @oa/provision/names in its contract test).
export interface RegistryEntry {
  installId: string;
  origin: string;
  keys: { kid: string; x: string }[];
  /** The install's AUTH_DOMAINS: lowercase A-labels, unique, sorted; [] when none. */
  domains: string[];
  disabled?: boolean;
}

/** The broker refuses an entry with more (#564). */
export const REGISTRY_MAX_DOMAINS = 50;

/**
 * An install's registry domains from its AUTH_DOMAINS, through the parser the
 * server and the broker use (@oa/auth-core), never a copy of it.
 */
export function registryDomains(authDomains: string | undefined): string[] {
  const { domains, invalid } = parseDomains(authDomains ?? "");
  if (invalid.length > 0)
    throw new Error(
      `AUTH_DOMAINS has an invalid domain (${invalid.length} invalid)`,
    );
  if (domains.length > REGISTRY_MAX_DOMAINS)
    throw new Error(
      `AUTH_DOMAINS has more than ${REGISTRY_MAX_DOMAINS} domains`,
    );
  return domains.sort();
}

/** The registry KV key of an install: exactly what the broker reads. */
export function registryKey(id: string): string {
  if (!isInstallId(id))
    throw new Error(`registry key: ${JSON.stringify(id)} is not an install id`);
  return `install:${id}`;
}

/**
 * An entry in the broker's shape; `domains` always (sorted), `disabled` only
 * when true. Each domain must already be in the shared parser's canonical
 * form; anything else, a duplicate or more than 50, is refused.
 */
export function registryEntry(e: RegistryEntry): RegistryEntry {
  if (e.keys.length > 2)
    throw new Error("broker registry entry would hold more than 2 keys");
  if (!Array.isArray(e.domains))
    throw new Error("broker registry entry needs a domains array");
  if (e.domains.length > REGISTRY_MAX_DOMAINS)
    throw new Error(
      `broker registry entry would hold more than ${REGISTRY_MAX_DOMAINS} domains`,
    );
  for (const d of e.domains) {
    const p = typeof d === "string" ? parseDomains(d) : null;
    if (
      !p ||
      p.invalid.length > 0 ||
      p.domains.length !== 1 ||
      p.domains[0] !== d
    )
      throw new Error("broker registry entry has an invalid domain");
  }
  if (new Set(e.domains).size !== e.domains.length)
    throw new Error("broker registry entry has a duplicate domain");
  const out: RegistryEntry = {
    installId: e.installId,
    origin: e.origin,
    keys: e.keys.map(({ kid, x }) => ({ kid, x })),
    domains: [...e.domains].sort(),
  };
  if (e.disabled === true) out.disabled = true;
  return out;
}

/** H-DV: a deleted install's owner email is purged to this after 30 days. */
export const PURGED_EMAIL = "";

/** True for a purged installs.owner_email; never use it as an address. */
export const isPurgedEmail = (v: unknown): boolean => v === PURGED_EMAIL;

/**
 * The only way to read installs.owner_email (a source test pins it): the
 * address, or null when it is purged or absent.
 */
export function ownerEmailOf(row: { owner_email?: unknown }): string | null {
  const v = row.owner_email;
  return typeof v === "string" && !isPurgedEmail(v) ? v : null;
}

/**
 * #1106 test seam, by request id: an upgrade job whose requestId starts with
 * this runs with testFailCheck "health". The provisioner refuses it unless
 * the env is staging and the install is an rl-f- test-hooks install.
 */
export const TEST_FAIL_HEALTH_PREFIX = "rl-failhealth-";

/**
 * #1501 test seam, by request id: an upgrade job whose requestId starts with
 * this runs with testFailCheck "kill": its first attempt dies (LostLease)
 * after the migrations and before the upload, leaving the row upgrading under
 * its own lease, as a killed isolate would. Same gate as the health seam.
 */
export const TEST_KILL_UPGRADE_PREFIX = "rl-killupgrade-";

/**
 * #1501 test seam, second point: testFailCheck "kill_after_write" dies right
 * after the version write, leaving the row upgrading on `to`. Same gate.
 */
export const TEST_KILL_AFTER_WRITE_PREFIX = "rl-killwrite-";
