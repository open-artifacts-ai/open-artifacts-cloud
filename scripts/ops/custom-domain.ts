#!/usr/bin/env node
// Operator CLI for hosted custom subdomains via Cloudflare for SaaS
// (open-artifacts-cloud#1090).
//
// Read-only / dry-run by default: explicit `--apply` is required for any
// Cloudflare API mutation or provisioning job submission.
//
// Subcommands:
//   attach   --env staging|prod --install <id> --hostname <host> [--apply]
//   status   --env staging|prod --install <id> [--hostname <host>]
//   activate --env staging|prod --install <id> --hostname <host> [--apply] [--reason <text>]
//   unbind   --env staging|prod --install <id> [--apply] [--reason <text>]
//
// Environment:
//   CLOUDFLARE_API_TOKEN   (required; Zone Custom Hostnames Create/Read,
//                           Turnstile Read, D1 Read/Write, KV Read)
//   CLOUDFLARE_ACCOUNT_ID  (required; 32 hex chars)
//   OA_PROVISIONING_TOKEN  (required for activate --apply and unbind --apply;
//                           admin OAuth token with BOTH installs:write and
//                           installs:read scopes — oa-*-provisioner owns all
//                           Turnstile, CF Custom Hostname cleanup, sealed
//                           APP_HOST, and HOSTS KV mutations; installs:read
//                           polls R15 GET /v1/jobs/:id?wait=25000 until done)

import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type OaEnv = "staging" | "prod";

// Kept local (mirrors packages/provision/src/names.ts, pinned by parity tests
// in custom-domain.test.ts) so this standalone CLI runs and typechecks without
// building workspace packages.
export const HOSTED_DOMAINS: Readonly<
  Record<OaEnv, Readonly<{ app: string; content: string }>>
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

const ID_RE = /^i[a-z0-9]{11}$/;
const PLATFORM_PRINCIPAL_IDS: readonly string[] = Object.freeze([
  "i000000admin",
  "i00000signup",
]);
const HOSTS_VALUE_RE = /^(?:(paused|closed):)?(shared:)?(i[a-z0-9]{11})$/;
const APP_LABEL = /^[a-z0-9-]+$/;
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

export function isInstallId(s: string): boolean {
  return ID_RE.test(s);
}

function isPlatformPrincipalId(id: unknown): boolean {
  return typeof id === "string" && PLATFORM_PRINCIPAL_IDS.includes(id);
}

function isAppHost(host: unknown, env: OaEnv): host is string {
  if (typeof host !== "string" || !Object.hasOwn(HOSTED_DOMAINS, env))
    return false;
  const suffix = `.${HOSTED_DOMAINS[env].app}`;
  return host.endsWith(suffix) && APP_LABEL.test(host.slice(0, -suffix.length));
}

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

export function isCustomAppHost(host: unknown, env: OaEnv): host is string {
  return Object.hasOwn(HOSTED_DOMAINS, env) && isValidCustomHostShape(host);
}

/** DNS TXT record name binding a custom subdomain to a specific install and env (cloud #1090). */
export function customDomainVerifyName(hostname: string): string {
  return `_oa-verify.${hostname.toLowerCase()}`;
}

/** Expected DNS TXT value at `_oa-verify.<hostname>` binding it to `(installId, env)` (cloud #1090). */
export function customDomainVerifyValue(installId: string, env: OaEnv): string {
  return `oa-install=${installId};env=${env}`;
}

const DOH_URL = "https://cloudflare-dns.com/dns-query";

function parseDohTxtData(raw: string): string {
  const s = raw.trim();
  if (!s.startsWith('"')) return s;
  let out = "";
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (!inQuote) {
      if (ch === '"') inQuote = true;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      out += s[++i] as string;
    } else if (ch === '"') {
      inQuote = false;
    } else {
      out += ch;
    }
  }
  return out;
}

export async function lookupTxtDoh(
  fqdn: string,
  fetcher: typeof fetch = fetch,
): Promise<string[]> {
  const norm = fqdn.toLowerCase().replace(/\.$/, "");
  const res = await fetcher(
    `${DOH_URL}?name=${encodeURIComponent(norm)}&type=TXT`,
    { headers: { accept: "application/dns-json" } },
  );
  if (!res.ok) {
    throw new Refused(`DNS TXT lookup for ${norm} failed: HTTP ${res.status}`);
  }
  const body = (await res.json().catch(() => null)) as {
    Status?: unknown;
    Answer?: { name?: unknown; type?: unknown; data?: unknown }[];
  } | null;
  if (!body || typeof body.Status !== "number") {
    throw new Refused(`DNS TXT lookup for ${norm} returned malformed response`);
  }
  if (body.Status !== 0 || !Array.isArray(body.Answer)) return [];
  return body.Answer.filter(
    (a) =>
      a?.type === 16 &&
      typeof a.name === "string" &&
      a.name.toLowerCase().replace(/\.$/, "") === norm &&
      typeof a.data === "string",
  ).map((a) => parseDohTxtData(a.data as string));
}

export type HostsMode = "serving" | "paused" | "closed";
export type Topology = "dedicated" | "shared";

export type ParsedHostsValue =
  | {
      installId: string;
      mode: HostsMode;
      topology: Topology;
      appHost?: string;
      slug?: string;
    }
  | {
      installId: string;
      mode: "redirect";
      redirectTo: string;
    };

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
      o.slug.length > 0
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
  if (!m || isPlatformPrincipalId(m[3])) return null;
  return {
    installId: m[3] as string,
    topology: m[2] ? "shared" : "dedicated",
    mode: (m[1] as "paused" | "closed" | undefined) ?? "serving",
  };
}

function platformNames(env: OaEnv): {
  db: string;
  hosts: string;
  registry: string;
  turnstile: string;
} {
  const p = env === "staging" ? "oa-s-" : "oa-p-";
  return {
    db: `${p}platform`,
    hosts: `${p}hosts`,
    registry: `${p}broker-registry`,
    turnstile: `${p}turnstile`,
  };
}

export function registryKey(id: string): string {
  if (!isInstallId(id)) {
    throw new Refused(
      `registry key: ${JSON.stringify(id)} is not an install id`,
    );
  }
  return `install:${id}`;
}

export class Refused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Refused";
  }
}

export type Subcommand = "attach" | "status" | "activate" | "unbind";

export interface CliArgs {
  subcommand: Subcommand;
  env: OaEnv;
  installId: string;
  hostname?: string;
  apply: boolean;
  reason?: string;
}

export interface CustomHostnameRecord {
  id: string;
  hostname: string;
  status: string;
  ownership_verification?: {
    type?: string;
    name?: string;
    value?: string;
  };
  ssl?: {
    status?: string;
    method?: string;
    type?: string;
    validation_records?: {
      txt_name?: string;
      txt_value?: string;
    }[];
  };
}

export interface TurnstileWidgetInfo {
  sitekey: string;
  name: string;
  mode?: string;
  domains: string[];
}

export interface InstallDbRow {
  id: string;
  slug: string;
  app_host: string;
  content_host: string;
  topology: string;
  state: string;
  test_hooks: number;
  serving_mode: string | null;
  suspended_at: number | null;
  deleted_at: number | null;
}

export interface CustomDomainCfClient {
  zoneId(zoneName: string): Promise<string>;
  d1Find(name: string): Promise<string>;
  d1Query<T extends Record<string, unknown>>(
    dbId: string,
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
  kvFind(title: string): Promise<string>;
  kvGet(kvId: string, key: string): Promise<string | null>;
  customHostnameFind(
    zoneId: string,
    hostname: string,
  ): Promise<CustomHostnameRecord | null>;
  customHostnameCreate(
    zoneId: string,
    hostname: string,
  ): Promise<CustomHostnameRecord>;
  turnstileFind(name: string): Promise<TurnstileWidgetInfo>;
}

export interface ProvisioningApiClient {
  setCustomDomain(input: {
    installId: string;
    customHost: string | null;
    confirmSlug: string;
    reason: string;
    requestId: string;
  }): Promise<{ jobId: string; status: string }>;
}

export interface RunOptions {
  args: CliArgs;
  cf: CustomDomainCfClient;
  provisioning?: ProvisioningApiClient;
  lookupTxt?: (fqdn: string) => Promise<string[]>;
  log?: (line: string) => void;
  requestId?: () => string;
  now?: () => number;
}

export interface DnsInstruction {
  type: "CNAME" | "TXT";
  name: string;
  value: string;
  purpose: string;
}

export interface OaVerifyTxtStatus {
  name: string;
  expected: string;
  found: string[];
  verified: boolean;
}

export interface CustomDomainResult {
  subcommand: Subcommand;
  env: OaEnv;
  installId: string;
  slug: string;
  applied: boolean;
  hostname: string | null;
  defaultAppHost: string;
  currentAppHost: string;
  dns?: DnsInstruction[];
  customHostname?: CustomHostnameRecord | null;
  oaVerifyTxt?: OaVerifyTxtStatus | null;
  turnstileDomainsIncludesHost?: boolean;
  hostsKv?: Record<string, string | null>;
  brokerOrigin?: string | null;
  jobId?: string;
}

const CF_API = "https://api.cloudflare.com/client/v4";
const HEX32 = /^[0-9a-f]{32}$/;

export function parseCliArgs(argv: string[]): CliArgs {
  const [sub, ...rest] = argv;
  if (
    sub !== "attach" &&
    sub !== "status" &&
    sub !== "activate" &&
    sub !== "unbind"
  ) {
    throw new Refused(
      "subcommand must be one of: attach, status, activate, unbind",
    );
  }
  let env: string | undefined;
  let installId: string | undefined;
  let hostname: string | undefined;
  let reason: string | undefined;
  let apply = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--apply") {
      apply = true;
      continue;
    }
    const next = rest[i + 1];
    if (arg === "--env") {
      env = next;
      i++;
    } else if (arg === "--install") {
      installId = next;
      i++;
    } else if (arg === "--hostname") {
      hostname = next?.trim().toLowerCase();
      i++;
    } else if (arg === "--reason") {
      reason = next;
      i++;
    } else {
      throw new Refused(`unknown argument: ${String(arg)}`);
    }
  }
  if (env !== "staging" && env !== "prod") {
    throw new Refused("--env must be staging or prod");
  }
  if (!installId || !isInstallId(installId)) {
    throw new Refused("--install must be a valid install id (i...)");
  }
  if ((sub === "attach" || sub === "activate") && !hostname) {
    throw new Refused(`${sub} requires --hostname <subdomain>`);
  }
  if (hostname !== undefined && !isCustomAppHost(hostname, env)) {
    throw new Refused(
      `invalid custom subdomain ${JSON.stringify(hostname)} for ${env}`,
    );
  }
  if (sub === "status" && apply) {
    throw new Refused("status is read-only and does not accept --apply");
  }
  return { subcommand: sub, env, installId, hostname, apply, reason };
}

function dnsInstructionsFor(
  env: OaEnv,
  installId: string,
  hostname: string,
  ch: CustomHostnameRecord | null,
): DnsInstruction[] {
  const out: DnsInstruction[] = [
    {
      type: "CNAME",
      name: hostname,
      value: `fallback.${HOSTED_DOMAINS[env].app}`,
      purpose: "Route subdomain traffic to Open Artifacts SaaS fallback origin",
    },
    {
      type: "TXT",
      name: customDomainVerifyName(hostname),
      value: customDomainVerifyValue(installId, env),
      purpose:
        "Open Artifacts install and environment ownership binding (verified server-side)",
    },
  ];
  if (ch?.ownership_verification?.name && ch.ownership_verification.value) {
    out.push({
      type: "TXT",
      name: ch.ownership_verification.name,
      value: ch.ownership_verification.value,
      purpose: "Cloudflare for SaaS hostname ownership verification",
    });
  }
  for (const rec of ch?.ssl?.validation_records ?? []) {
    if (rec.txt_name && rec.txt_value) {
      out.push({
        type: "TXT",
        name: rec.txt_name,
        value: rec.txt_value,
        purpose: "Cloudflare for SaaS TLS certificate DCV",
      });
    }
  }
  return out;
}

async function checkOaVerifyTxt(
  lookupTxt: (fqdn: string) => Promise<string[]>,
  hostname: string,
  installId: string,
  env: OaEnv,
): Promise<OaVerifyTxtStatus> {
  const name = customDomainVerifyName(hostname);
  const expected = customDomainVerifyValue(installId, env);
  const found = await lookupTxt(name);
  const hasExpected = found.some((v) => v === expected);
  const hasConflict = found.some(
    (v) => v.startsWith("oa-install=") && v !== expected,
  );
  return { name, expected, found, verified: hasExpected && !hasConflict };
}

async function loadInstall(
  cf: CustomDomainCfClient,
  dbId: string,
  installId: string,
): Promise<InstallDbRow> {
  const rows = await cf.d1Query<Record<string, unknown>>(
    dbId,
    `SELECT i.id, i.slug, i.app_host, i.content_host, i.topology, i.state, i.test_hooks,
            l.serving_mode, l.suspended_at, l.deleted_at
       FROM installs i
       LEFT JOIN install_lifecycle l ON l.install_id = i.id
      WHERE i.id = ?1`,
    [installId],
  );
  const row = rows[0] as unknown as InstallDbRow | undefined;
  if (!row) throw new Refused(`install ${installId} not found in platform D1`);
  return row;
}

function assertActiveShared(row: InstallDbRow): void {
  if (row.topology !== "shared") {
    throw new Refused(
      `install ${row.id} has topology=${row.topology}; custom subdomains require shared topology`,
    );
  }
  if (
    row.state !== "active" ||
    row.suspended_at !== null ||
    row.deleted_at !== null
  ) {
    throw new Refused(
      `install ${row.id} is not active (state=${row.state}, suspended=${row.suspended_at !== null}, deleted=${row.deleted_at !== null})`,
    );
  }
  if (row.test_hooks !== 0) {
    throw new Refused(`install ${row.id} is a test-hooks fixture`);
  }
}

export interface CustomDomainClaimRow {
  host: string;
  state: "attaching" | "binding" | "active" | "unbinding";
  cf_hostname_id: string | null;
}

async function loadCustomDomainClaim(
  cf: CustomDomainCfClient,
  dbId: string,
  installId: string,
): Promise<CustomDomainClaimRow | null> {
  const rows = await cf.d1Query<Record<string, unknown>>(
    dbId,
    "SELECT host, state, cf_hostname_id FROM custom_domain_claims WHERE install_id = ?1",
    [installId],
  );
  const row = rows[0];
  if (!row || typeof row.host !== "string" || typeof row.state !== "string") {
    return null;
  }
  return {
    host: row.host,
    state: row.state as CustomDomainClaimRow["state"],
    cf_hostname_id:
      typeof row.cf_hostname_id === "string" && row.cf_hostname_id.length > 0
        ? row.cf_hostname_id
        : null,
  };
}

async function assertNotHijacked(
  cf: CustomDomainCfClient,
  dbId: string,
  hostsKvId: string,
  installId: string,
  hostname: string,
): Promise<void> {
  const claimRows = await cf.d1Query<{ install_id: string }>(
    dbId,
    "SELECT install_id FROM custom_domain_claims WHERE host = ?1",
    [hostname],
  );
  if (claimRows[0] && claimRows[0].install_id !== installId) {
    throw new Refused(
      `anti-hijack: ${hostname} is already claimed in D1 custom_domain_claims by ${claimRows[0].install_id}`,
    );
  }
  const hostRows = await cf.d1Query<{ install_id: string }>(
    dbId,
    "SELECT install_id FROM hosts WHERE host = ?1",
    [hostname],
  );
  if (hostRows[0] && hostRows[0].install_id !== installId) {
    throw new Refused(
      `anti-hijack: ${hostname} is already claimed in D1 hosts by ${hostRows[0].install_id}`,
    );
  }
  const installRows = await cf.d1Query<{ id: string }>(
    dbId,
    "SELECT id FROM installs WHERE app_host = ?1",
    [hostname],
  );
  if (installRows[0] && installRows[0].id !== installId) {
    throw new Refused(
      `anti-hijack: ${hostname} is already installs.app_host for ${installRows[0].id}`,
    );
  }
  const kvVal = await cf.kvGet(hostsKvId, hostname);
  if (kvVal !== null) {
    const parsed = parseHostsValue(kvVal);
    if (!parsed || parsed.installId !== installId) {
      throw new Refused(
        `anti-hijack: ${hostname} already exists in HOSTS KV for ${parsed?.installId ?? "unknown"}`,
      );
    }
  }
}

function defaultRequestId(prefix: string): string {
  return `${prefix}-${randomBytes(8).toString("hex")}`;
}

export async function runCustomDomain(
  opts: RunOptions,
): Promise<CustomDomainResult> {
  const { args, cf } = opts;
  const log = opts.log ?? console.log;
  const lookupTxt = opts.lookupTxt ?? ((fqdn) => lookupTxtDoh(fqdn));
  const names = platformNames(args.env);
  const appZone = HOSTED_DOMAINS[args.env].app;
  const [zoneId, dbId, hostsKvId, regKvId] = await Promise.all([
    cf.zoneId(appZone),
    cf.d1Find(names.db),
    cf.kvFind(names.hosts),
    cf.kvFind(names.registry),
  ]);
  const row = await loadInstall(cf, dbId, args.installId);
  const defaultAppHost = `${row.slug}.${appZone}`;

  if (args.subcommand === "attach") {
    const hostname = args.hostname as string;
    assertActiveShared(row);
    const claim = await loadCustomDomainClaim(cf, dbId, args.installId);
    if (
      (row.app_host !== defaultAppHost && row.app_host !== hostname) ||
      (claim !== null &&
        (claim.host !== hostname || claim.state === "unbinding"))
    ) {
      throw new Refused(
        `install ${args.installId} already has custom domain ${row.app_host !== defaultAppHost ? row.app_host : (claim?.host ?? "")}; unbind it before attaching ${hostname}`,
      );
    }
    await assertNotHijacked(cf, dbId, hostsKvId, args.installId, hostname);
    const existing = await cf.customHostnameFind(zoneId, hostname);
    if (existing) {
      const ownedByThisInstall =
        claim !== null &&
        claim.host === hostname &&
        claim.cf_hostname_id !== null &&
        claim.cf_hostname_id === existing.id;
      if (!ownedByThisInstall) {
        if (
          claim !== null &&
          claim.host === hostname &&
          claim.cf_hostname_id === null
        ) {
          throw new Refused(
            `ambiguous ownership: CF Custom Hostname ${hostname} (id=${existing.id}) exists while install ${args.installId} has unlinked claim (cf_hostname_id is NULL); verify ownership and resolve before retrying`,
          );
        }
        throw new Refused(
          `refused: pre-existing or unrelated CF Custom Hostname ${hostname} (id=${existing.id}) is not owned by install ${args.installId}`,
        );
      }
    } else if (
      claim !== null &&
      claim.host === hostname &&
      (claim.cf_hostname_id !== null || claim.state !== "attaching")
    ) {
      throw new Refused(
        `install ${args.installId} already has ${claim.state} claim for ${hostname}${claim.cf_hostname_id ? ` (cf_hostname_id=${claim.cf_hostname_id})` : ""}, but CF Custom Hostname is missing; unbind it before re-attaching`,
      );
    }
    let ch = existing;
    if (args.apply && !ch) {
      const now = (opts.now ?? (() => Date.now()))();
      // Durably record pre-DNS 'attaching' ownership in D1 BEFORE creating the
      // CF Custom Hostname so immediate unbind or soft-delete+purge can clean up
      // the exact owned provider object without touching Turnstile.
      const reserved = await cf.d1Query<Record<string, unknown>>(
        dbId,
        `INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at)
         VALUES (?1, ?2, 'attaching', NULL, ?3)
         ON CONFLICT(install_id) DO UPDATE SET
           updated_at = excluded.updated_at
         WHERE custom_domain_claims.host = excluded.host
           AND custom_domain_claims.state = 'attaching'
           AND custom_domain_claims.cf_hostname_id IS NULL
         RETURNING install_id, host, state, cf_hostname_id`,
        [args.installId, hostname, now],
      );
      if (reserved.length !== 1) {
        throw new Refused(
          `could not reserve attaching claim for ${hostname} on install ${args.installId}`,
        );
      }
      try {
        ch = await cf.customHostnameCreate(zoneId, hostname);
      } catch (err) {
        // Release the empty 'attaching' row ONLY when CF confirms no hostname
        // was created; if a record exists (or lookup fails), keep the unlinked
        // row so ownership ambiguity fails closed instead of wedging silently.
        try {
          const afterErr = await cf.customHostnameFind(zoneId, hostname);
          if (afterErr === null) {
            await cf.d1Query(
              dbId,
              "DELETE FROM custom_domain_claims WHERE install_id = ?1 AND host = ?2 AND state = 'attaching' AND cf_hostname_id IS NULL",
              [args.installId, hostname],
            );
          }
        } catch {
          // Preserve original create error and keep fail-closed unlinked row.
        }
        throw err;
      }
      if (!ch || typeof ch.id !== "string" || ch.id.length === 0) {
        throw new Refused(
          `CF Custom Hostname create for ${hostname} returned missing id`,
        );
      }
      const linked = await cf.d1Query<Record<string, unknown>>(
        dbId,
        `UPDATE custom_domain_claims
         SET cf_hostname_id = ?1, updated_at = ?2
         WHERE install_id = ?3 AND host = ?4 AND state = 'attaching' AND cf_hostname_id IS NULL
         RETURNING install_id, cf_hostname_id`,
        [ch.id, (opts.now ?? (() => Date.now()))(), args.installId, hostname],
      );
      if (linked.length !== 1) {
        throw new Refused(
          `created CF Custom Hostname ${hostname} (id=${ch.id}) but failed to link cf_hostname_id on attaching claim for ${args.installId}`,
        );
      }
    }
    const dns = dnsInstructionsFor(args.env, args.installId, hostname, ch);
    log(
      existing
        ? `custom hostname ${hostname} already exists (id=${existing.id}, status=${existing.status}, ssl=${existing.ssl?.status ?? "unknown"})`
        : args.apply
          ? `created custom hostname ${hostname} (id=${ch?.id}, status=${ch?.status}, ssl=${ch?.ssl?.status ?? "unknown"})`
          : `[dry-run] would record attaching claim in D1 custom_domain_claims and create CF Custom Hostname ${hostname} (ssl: txt/dv) on zone ${appZone}`,
    );
    log("DNS instructions for customer:");
    for (const d of dns) {
      log(`  ${d.type} ${d.name} -> ${d.value} (${d.purpose})`);
    }
    return {
      subcommand: "attach",
      env: args.env,
      installId: args.installId,
      slug: row.slug,
      applied: args.apply && !existing,
      hostname,
      defaultAppHost,
      currentAppHost: row.app_host,
      dns,
      customHostname: ch,
    };
  }

  if (args.subcommand === "status") {
    const claim = await loadCustomDomainClaim(cf, dbId, args.installId);
    const hostname =
      args.hostname ??
      (row.app_host !== defaultAppHost ? row.app_host : (claim?.host ?? null));
    const [ch, oaVerifyTxt, widget, regRaw, defaultKv, contentKv, customKv] =
      await Promise.all([
        hostname
          ? cf.customHostnameFind(zoneId, hostname)
          : Promise.resolve(null),
        hostname
          ? checkOaVerifyTxt(lookupTxt, hostname, args.installId, args.env)
          : Promise.resolve(null),
        cf.turnstileFind(names.turnstile),
        cf.kvGet(regKvId, registryKey(args.installId)),
        cf.kvGet(hostsKvId, defaultAppHost),
        cf.kvGet(hostsKvId, row.content_host),
        hostname ? cf.kvGet(hostsKvId, hostname) : Promise.resolve(null),
      ]);
    let brokerOriginVal: string | null = null;
    if (regRaw) {
      try {
        const parsed = JSON.parse(regRaw) as { origin?: unknown };
        if (typeof parsed.origin === "string") brokerOriginVal = parsed.origin;
      } catch {
        brokerOriginVal = null;
      }
    }
    const hostsKv: Record<string, string | null> = {
      [defaultAppHost]: defaultKv,
      [row.content_host]: contentKv,
      ...(hostname ? { [hostname]: customKv } : {}),
    };
    const inTurnstile = hostname ? widget.domains.includes(hostname) : false;
    log(
      JSON.stringify(
        {
          env: args.env,
          installId: args.installId,
          slug: row.slug,
          topology: row.topology,
          state: row.state,
          appHost: row.app_host,
          defaultAppHost,
          customHostname: ch
            ? {
                id: ch.id,
                hostname: ch.hostname,
                status: ch.status,
                sslStatus: ch.ssl?.status ?? null,
                ownershipVerification: ch.ownership_verification ?? null,
                sslValidationRecords: ch.ssl?.validation_records ?? [],
              }
            : null,
          oaVerifyTxt,
          turnstileWidget: widget.name,
          turnstileDomainsIncludesHost: inTurnstile,
          brokerOrigin: brokerOriginVal,
          hostsKv,
        },
        null,
        2,
      ),
    );
    return {
      subcommand: "status",
      env: args.env,
      installId: args.installId,
      slug: row.slug,
      applied: false,
      hostname,
      defaultAppHost,
      currentAppHost: row.app_host,
      customHostname: ch,
      oaVerifyTxt,
      turnstileDomainsIncludesHost: inTurnstile,
      hostsKv,
      brokerOrigin: brokerOriginVal,
    };
  }

  if (args.subcommand === "activate") {
    const hostname = args.hostname as string;
    assertActiveShared(row);
    const claim = await loadCustomDomainClaim(cf, dbId, args.installId);
    if (
      (row.app_host !== defaultAppHost && row.app_host !== hostname) ||
      (claim !== null &&
        (claim.host !== hostname || claim.state === "unbinding"))
    ) {
      throw new Refused(
        `install ${args.installId} already has custom domain ${row.app_host !== defaultAppHost ? row.app_host : (claim?.host ?? "")}; unbind it before activating ${hostname}`,
      );
    }
    await assertNotHijacked(cf, dbId, hostsKvId, args.installId, hostname);
    const ch = await cf.customHostnameFind(zoneId, hostname);
    if (!ch) {
      throw new Refused(
        `cannot activate ${hostname}: CF Custom Hostname not found (run attach first)`,
      );
    }
    if (
      claim !== null &&
      claim.cf_hostname_id !== null &&
      ch.id !== claim.cf_hostname_id
    ) {
      throw new Refused(
        `cannot activate ${hostname}: live CF Custom Hostname id=${ch.id} does not match claimed cf_hostname_id=${claim.cf_hostname_id}`,
      );
    }
    if (ch.status !== "active" || ch.ssl?.status !== "active") {
      throw new Refused(
        `cannot activate ${hostname}: CF Custom Hostname is not active (status=${ch.status}, ssl.status=${ch.ssl?.status ?? "unknown"})`,
      );
    }
    const oaVerifyTxt = await checkOaVerifyTxt(
      lookupTxt,
      hostname,
      args.installId,
      args.env,
    );
    if (!oaVerifyTxt.verified) {
      throw new Refused(
        `cannot activate ${hostname}: missing or mismatched TXT record ${oaVerifyTxt.name} (expected ${JSON.stringify(oaVerifyTxt.expected)})`,
      );
    }
    const widget = await cf.turnstileFind(names.turnstile);
    const needsTurnstile = !widget.domains.includes(hostname);
    if (!args.apply) {
      log(
        `[dry-run] CF Custom Hostname ${hostname} is active with active SSL and verified ${oaVerifyTxt.name} TXT`,
      );
      log(
        needsTurnstile
          ? `[dry-run] provisioner would add ${hostname} to Turnstile widget ${widget.name}`
          : `[dry-run] Turnstile widget ${widget.name} already includes ${hostname}`,
      );
      log(
        `[dry-run] would flip ${args.installId} (${row.slug}) APP_HOST ${row.app_host} -> ${hostname} via provisioning API (with 308 redirect on ${defaultAppHost})`,
      );
      return {
        subcommand: "activate",
        env: args.env,
        installId: args.installId,
        slug: row.slug,
        applied: false,
        hostname,
        defaultAppHost,
        currentAppHost: row.app_host,
        customHostname: ch,
        oaVerifyTxt,
        turnstileDomainsIncludesHost: !needsTurnstile,
      };
    }
    if (!opts.provisioning) {
      throw new Refused(
        "OA_PROVISIONING_TOKEN is required for activate --apply to flip sealed APP_HOST via provisioning API",
      );
    }
    const reqId = (opts.requestId ?? (() => defaultRequestId("cd-act")))();
    const res = await opts.provisioning.setCustomDomain({
      installId: args.installId,
      customHost: hostname,
      confirmSlug: row.slug,
      reason: args.reason ?? `Activate custom subdomain ${hostname}`,
      requestId: reqId,
    });
    if (res.status !== "done") {
      throw new Refused(
        `custom domain flip job ${res.jobId} ended with status=${res.status}`,
      );
    }
    log(
      `activated ${hostname} for ${args.installId} (${row.slug}) via job ${res.jobId}`,
    );
    return {
      subcommand: "activate",
      env: args.env,
      installId: args.installId,
      slug: row.slug,
      applied: true,
      hostname,
      defaultAppHost,
      currentAppHost: hostname,
      customHostname: ch,
      oaVerifyTxt,
      turnstileDomainsIncludesHost: true,
      jobId: res.jobId,
    };
  }

  // unbind
  assertActiveShared(row);
  const claim = await loadCustomDomainClaim(cf, dbId, args.installId);
  const durableHosts = [
    ...new Set([
      ...(row.app_host !== defaultAppHost ? [row.app_host] : []),
      ...(claim ? [claim.host] : []),
    ]),
  ];
  if (durableHosts.length === 0) {
    throw new Refused(
      `install ${args.installId} (${row.slug}) has no recorded custom domain in D1 installs or custom_domain_claims`,
    );
  }
  if (args.hostname !== undefined && !durableHosts.includes(args.hostname)) {
    throw new Refused(
      `hostname mismatch: install ${args.installId} has recorded custom domain(s) ${durableHosts.join(", ")}, not ${args.hostname}`,
    );
  }
  const currentCustom = args.hostname ?? (durableHosts[0] as string);
  if (!args.apply) {
    const [widget, ch] = await Promise.all([
      cf.turnstileFind(names.turnstile),
      cf.customHostnameFind(zoneId, currentCustom),
    ]);
    const hasTurnstile = widget.domains.includes(currentCustom);
    const attachingOnly =
      row.app_host === defaultAppHost && claim?.state === "attaching";
    log(
      attachingOnly
        ? `[dry-run] install ${args.installId} has pre-DNS attaching claim for ${currentCustom}; would submit cancellation unbind via provisioning API`
        : row.app_host === defaultAppHost
          ? `[dry-run] install ${args.installId} already on ${defaultAppHost} with pending cleanup for ${currentCustom}; would submit recovery unbind via provisioning API`
          : `[dry-run] would flip ${args.installId} (${row.slug}) APP_HOST ${row.app_host} -> ${defaultAppHost} via provisioning API`,
    );
    log(
      attachingOnly
        ? `[dry-run] attaching claim was never bound to Turnstile widget ${widget.name}; widget will not be modified`
        : hasTurnstile
          ? `[dry-run] provisioner would remove ${currentCustom} from Turnstile widget ${widget.name}`
          : `[dry-run] Turnstile widget ${widget.name} does not contain ${currentCustom}`,
    );
    log(
      claim?.cf_hostname_id
        ? ch && ch.id === claim.cf_hostname_id
          ? `[dry-run] provisioner would delete owned CF Custom Hostname ${currentCustom} (id=${ch.id})`
          : ch
            ? `[dry-run] live CF Custom Hostname ${currentCustom} has different id=${ch.id} (owned id=${claim.cf_hostname_id}); provisioner will not delete unrelated record`
            : `[dry-run] owned CF Custom Hostname ${currentCustom} (id=${claim.cf_hostname_id}) already absent`
        : ch
          ? `[dry-run] ambiguous ownership: live CF Custom Hostname ${currentCustom} (id=${ch.id}) exists with unlinked claim (cf_hostname_id is NULL); provisioner will refuse deletion`
          : `[dry-run] CF Custom Hostname ${currentCustom} not found`,
    );
    return {
      subcommand: "unbind",
      env: args.env,
      installId: args.installId,
      slug: row.slug,
      applied: false,
      hostname: currentCustom,
      defaultAppHost,
      currentAppHost: row.app_host,
      customHostname: ch,
      turnstileDomainsIncludesHost: hasTurnstile,
    };
  }
  if (!opts.provisioning) {
    throw new Refused(
      "OA_PROVISIONING_TOKEN is required for unbind --apply to restore sealed APP_HOST and run provider cleanup via provisioning API",
    );
  }
  const reqId = (opts.requestId ?? (() => defaultRequestId("cd-unb")))();
  const res = await opts.provisioning.setCustomDomain({
    installId: args.installId,
    customHost: null,
    confirmSlug: row.slug,
    reason: args.reason ?? `Unbind custom subdomain ${currentCustom}`,
    requestId: reqId,
  });
  if (res.status !== "done") {
    throw new Refused(
      `custom domain unbind job ${res.jobId} ended with status=${res.status}`,
    );
  }
  log(
    `restored ${defaultAppHost} and cleaned up ${currentCustom} for ${args.installId} (${row.slug}) via job ${res.jobId}`,
  );
  return {
    subcommand: "unbind",
    env: args.env,
    installId: args.installId,
    slug: row.slug,
    applied: true,
    hostname: currentCustom,
    defaultAppHost,
    currentAppHost: defaultAppHost,
    customHostname: null,
    turnstileDomainsIncludesHost: false,
    jobId: res.jobId,
  };
}

export function createCfClient(o: {
  accountId: string;
  token: string;
  fetcher?: typeof fetch;
}): CustomDomainCfClient {
  if (!HEX32.test(o.accountId)) {
    throw new Refused("CLOUDFLARE_ACCOUNT_ID must be 32 hex chars");
  }
  const f = o.fetcher ?? fetch;
  const acct = `/accounts/${o.accountId}`;

  async function call<T>(
    method: string,
    path: string,
    body?: unknown,
    allow404 = false,
  ): Promise<{ status: number; result: T; body: Record<string, unknown> }> {
    const res = await f(`${CF_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${o.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    if (allow404 && res.status === 404) {
      return { status: 404, result: null as T, body: parsed };
    }
    if (!res.ok || parsed.success === false) {
      const errs = Array.isArray(parsed.errors)
        ? (parsed.errors as { code?: unknown; message?: unknown }[])
            .map((e) => `${e.code ?? ""} ${String(e.message ?? "")}`.trim())
            .join("; ")
        : `HTTP ${res.status}`;
      throw new Refused(
        `Cloudflare API ${method} ${path.split("?")[0]}: ${errs}`,
      );
    }
    return { status: res.status, result: parsed.result as T, body: parsed };
  }

  return {
    async zoneId(zoneName) {
      const { result } = await call<
        { id: string; name: string; account?: { id?: string } }[]
      >(
        "GET",
        `/zones?name=${encodeURIComponent(zoneName)}&account.id=${o.accountId}`,
      );
      const hits = result.filter(
        (z) => z.name === zoneName && z.account?.id === o.accountId,
      );
      if (hits.length !== 1) {
        throw new Refused(
          `zone ${zoneName} not found (or not unique) on account`,
        );
      }
      return hits[0].id;
    },
    async d1Find(name) {
      const { result } = await call<{ uuid: string; name: string }[]>(
        "GET",
        `${acct}/d1/database?name=${encodeURIComponent(name)}&per_page=100`,
      );
      const hit = result.find((d) => d.name === name);
      if (!hit) throw new Refused(`D1 database ${name} not found`);
      return hit.uuid;
    },
    async d1Query<T extends Record<string, unknown>>(
      dbId: string,
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> {
      const { result } = await call<{ results?: T[] }[]>(
        "POST",
        `${acct}/d1/database/${encodeURIComponent(dbId)}/query`,
        { sql, params },
      );
      return result[0]?.results ?? [];
    },
    async kvFind(title) {
      for (let page = 1; page <= 50; page++) {
        const { result } = await call<{ id: string; title: string }[]>(
          "GET",
          `${acct}/storage/kv/namespaces?per_page=100&page=${page}`,
        );
        const hit = result.find((n) => n.title === title);
        if (hit) return hit.id;
        if (result.length < 100) break;
      }
      throw new Refused(`KV namespace ${title} not found`);
    },
    async kvGet(kvId, key) {
      const res = await f(
        `${CF_API}${acct}/storage/kv/namespaces/${encodeURIComponent(kvId)}/values/${encodeURIComponent(key)}`,
        { headers: { authorization: `Bearer ${o.token}` } },
      );
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Refused(`KV GET ${key} failed: HTTP ${res.status}`);
      }
      return res.text();
    },
    async customHostnameFind(zoneId, hostname) {
      const { result } = await call<CustomHostnameRecord[]>(
        "GET",
        `/zones/${encodeURIComponent(zoneId)}/custom_hostnames?hostname=${encodeURIComponent(hostname)}`,
      );
      return result.find((h) => h.hostname === hostname) ?? null;
    },
    async customHostnameCreate(zoneId, hostname) {
      const { result } = await call<CustomHostnameRecord>(
        "POST",
        `/zones/${encodeURIComponent(zoneId)}/custom_hostnames`,
        { hostname, ssl: { method: "txt", type: "dv" } },
      );
      return result;
    },
    async turnstileFind(name) {
      const { result } = await call<TurnstileWidgetInfo[]>(
        "GET",
        `${acct}/challenges/widgets?per_page=50`,
      );
      const hits = result.filter((w) => w.name === name);
      if (hits.length !== 1) {
        throw new Refused(
          `expected 1 Turnstile widget named ${name}, found ${hits.length}`,
        );
      }
      return hits[0];
    },
  };
}

function formatJobError(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    const o = err as { code?: unknown; message?: unknown };
    const parts = [
      typeof o.code === "string" ? o.code : "",
      typeof o.message === "string" ? o.message : "",
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(": ");
  }
  return fallback;
}

export function createProvisioningClient(o: {
  env: OaEnv;
  token: string;
  fetcher?: typeof fetch;
  maxPolls?: number;
  waitMs?: number;
}): ProvisioningApiClient {
  const f = o.fetcher ?? fetch;
  const base = `https://api.${HOSTED_DOMAINS[o.env].app}`;
  const maxPolls = o.maxPolls ?? 12;
  const waitMs = o.waitMs ?? 25_000;
  return {
    async setCustomDomain(input) {
      const res = await f(
        `${base}/v1/installs/${encodeURIComponent(input.installId)}/custom-domain`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${o.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            customHost: input.customHost,
            confirmSlug: input.confirmSlug,
            reason: input.reason,
            requestId: input.requestId,
          }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        id?: string;
        status?: string;
        job?: { id?: string; status?: string };
        error?: { code?: string; message?: string } | string;
      };
      const jobId = body.job?.id ?? body.id;
      if (!res.ok || !jobId) {
        throw new Refused(
          `provisioning API refused custom-domain job (HTTP ${res.status}): ${formatJobError(body.error, "unknown")}`,
        );
      }
      let status = body.job?.status ?? body.status ?? "queued";
      if (status === "done") return { jobId, status: "done" };
      if (status === "failed" || status === "canceled") {
        throw new Refused(
          `custom domain job ${jobId} ${status}: ${formatJobError(body.error, status)}`,
        );
      }
      // R15 GET /v1/jobs/:id?wait=25000 returns the Job object directly at top
      // level ({ id, status, error, ... }) and requires installs:read scope.
      for (let i = 0; i < maxPolls; i++) {
        const poll = await f(
          `${base}/v1/jobs/${encodeURIComponent(jobId)}?wait=${waitMs}`,
          { headers: { authorization: `Bearer ${o.token}` } },
        );
        const jb = (await poll.json().catch(() => ({}))) as {
          id?: string;
          status?: string;
          error?: { code?: string; message?: string } | string | null;
        };
        if (!poll.ok) {
          const scopeHint =
            poll.status === 401 || poll.status === 403
              ? " (ensure OA_PROVISIONING_TOKEN has installs:read scope in addition to installs:write)"
              : "";
          throw new Refused(
            `R15 job poll for ${jobId} failed (HTTP ${poll.status}): ${formatJobError(jb.error, `HTTP ${poll.status}`)}${scopeHint}`,
          );
        }
        if (typeof jb.status !== "string") {
          throw new Refused(
            `R15 job poll for ${jobId} returned malformed response (missing top-level status)`,
          );
        }
        status = jb.status;
        if (status === "done") return { jobId, status: "done" };
        if (status === "failed" || status === "canceled") {
          throw new Refused(
            `custom domain job ${jobId} ${status}: ${formatJobError(jb.error, status)}`,
          );
        }
      }
      throw new Refused(
        `custom domain job ${jobId} timed out with status=${status}`,
      );
    },
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
  if (!token) throw new Refused("CLOUDFLARE_API_TOKEN is required");
  if (!accountId) throw new Refused("CLOUDFLARE_ACCOUNT_ID is required");
  const cf = createCfClient({ accountId, token });
  const provToken = process.env.OA_PROVISIONING_TOKEN ?? "";
  const provisioning = provToken
    ? createProvisioningClient({ env: args.env, token: provToken })
    : undefined;
  await runCustomDomain({ args, cf, provisioning });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
