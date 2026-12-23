import {
  BROKER_GOOGLE_CLIENT_ID,
  brokerOrigin,
  canonicalJson,
  codesOn,
  customDomainVerifyName,
  customDomainVerifyValue,
  formatHostsRedirect,
  formatHostsValue,
  googleNewlyEnabled,
  HOSTED_DEFAULT_VARS,
  HOSTED_DOMAINS,
  type HostsMode,
  hosts,
  hostsValue,
  isCustomAppHost,
  isReleaseVersion,
  NAMESPACES,
  names,
  newBrokerKey,
  newSecret,
  PURGED_EMAIL,
  parseBusSlugs,
  parseHostsValue,
  platformNames,
  registryDomains,
  registryEntry,
  registryKey,
  TURNSTILE_TEST_KEYS,
  validateHostedVars,
  withDefaultVars,
} from "@oa/provision";
import { deriveMemberHashKey } from "@oa/provision/member-hash";
import {
  isolatedVars,
  type TenantConfig,
  workspaceId,
} from "@oa/provision/shared";
import { parseTier, TIER_FEATURES } from "@oa/shared";
import {
  registeredSlug,
  spec,
} from "../../../scripts/ci/cloud-fixture-manifest.js";
import {
  FIXTURE_OWNER,
  REDLINE_OWNER,
} from "../../scheduler/src/provapi/fixture-expiry.js";
import { STAGING_DB } from "../../scheduler/src/provapi/fixture-registry.js";
import { StepRefusal } from "./errors.js";
import { cfFor, type OpsCtx, storedVars } from "./ops.js";
import { deriveOptoutHashKey } from "./optout-key.js";
import { deployEnv } from "./provisioner.js";
import {
  controlFor,
  type SealedWorkspace,
  seal,
  workspace,
} from "./tenant-config.js";
import { cachedTurnstilePair, ensureTurnstileDomain } from "./turnstile.js";
import type { CreateJob } from "./workflow.js";

const unavailable = () => new Error("Shared workspace unavailable");

function bindings({ env }: OpsCtx) {
  const { HOSTS, BROKER_REGISTRY, DIRECTORY_REGISTRY, SHARED_CONTROL } = env;
  if (
    (env.OA_ENV !== "staging" && env.OA_ENV !== "prod") ||
    !HOSTS ||
    !BROKER_REGISTRY ||
    !DIRECTORY_REGISTRY ||
    !SHARED_CONTROL
  )
    throw unavailable();
  return { HOSTS, BROKER_REGISTRY, DIRECTORY_REGISTRY, SHARED_CONTROL };
}

type Settings = Record<string, string>;

// Derive the same hosted policy as the dedicated renderer. No caller-supplied
// binding, signing key, origin or feature list can override this allowlist.
export async function render(
  ctx: OpsCtx,
  slug: string,
  settings: Settings,
  identity: Settings,
  fixture?: CreateJob["runFixture"] | CreateJob["registeredFixture"],
): Promise<Settings> {
  const { env } = ctx;
  try {
    const member = validateHostedVars(settings);
    if (member && !settings.AUTH_PROVIDERS?.split(",").includes("google"))
      throw unavailable();
  } catch {
    // Invalid settings must never reach Worker logs.
    throw unavailable();
  }
  const target = deployEnv(env.OA_ENV);
  const domains = HOSTED_DOMAINS[target];
  const tier = parseTier(settings.TIER);
  const root = env.OPTOUT_ROOT_KEY;
  if (
    !tier ||
    !root ||
    (target === "prod" && settings.DOCS_PREVIEW !== undefined) ||
    settings.FEATURES !== undefined ||
    settings.TEST_DOMAIN !== undefined ||
    settings.OAUTH_STORE !== "d1"
  )
    throw unavailable();
  const bus =
    target === "staging"
      ? (fixture && "generation" in fixture && !!fixture.role) ||
        (env.STAGING_BUS_ALL === "1" && !slug.startsWith("rl-")) ||
        parseBusSlugs(env.STAGING_BUS_SLUGS).includes(slug)
      : env.PROD_BUS_ALL === "1" && !slug.startsWith("rl-");
  const vars: Settings = {
    ...HOSTED_DEFAULT_VARS[target],
    ...identity,
    PLAN: "paid",
    OAUTH_STORE: "d1",
    TIER: tier,
    EMAIL_FROM: `noreply@mail.${domains.app}`,
    FEATURES: [
      ...new Set([
        ...TIER_FEATURES[tier],
        "spaces",
        "usage_off",
        ...(target === "staging" ? ["page_chat"] : []),
        ...(bus ? ["bus"] : []),
      ]),
    ].join(","),
    AUTH_DOMAIN_JOIN: "invite",
    AUTH_BROKER_URL: `https://auth.${domains.app}`,
  };
  for (const k of [
    "AUTH_DOMAINS",
    "AUTH_PROVIDERS",
    "AUTH_DOMAIN_JOIN",
    "AUTH_DOMAIN_JOIN_SOURCE",
    "SITE_HOSTS",
    "DOCS_PREVIEW",
    ...Object.keys(HOSTED_DEFAULT_VARS[target]),
  ]) {
    if (settings[k] !== undefined) vars[k] = settings[k];
  }
  if (settings.EMAIL_CODE_DOMAIN === "on") vars.EMAIL_CODE_DOMAIN = "on";
  if (registryDomains(vars.AUTH_DOMAINS).length) {
    vars.DIRECTORY_BROKER_URL = `https://directory.${domains.app}`;
    vars.DIRECTORY_TOKEN_KEY ??= newSecret();
  }
  if (BROKER_GOOGLE_CLIENT_ID[target])
    vars.GOOGLE_CLIENT_ID = BROKER_GOOGLE_CLIENT_ID[target];
  if (codesOn(vars)) {
    if (fixture && target !== "staging") throw unavailable();
    const pair = fixture
      ? TURNSTILE_TEST_KEYS
      : await cachedTurnstilePair(
          { accountId: env.ACCOUNT_ID, env: target },
          ctx.io.now(),
          () => cfFor(ctx),
        );
    vars.TURNSTILE_SITE_KEY = pair.sitekey;
    vars.TURNSTILE_SECRET = pair.secret;
  }
  if (env.OPTOUT_LIST === "1") {
    vars.OPTOUT_HASH_KEY = await deriveOptoutHashKey(root);
    vars.OPTOUT_PLATFORM = "on";
    vars.OPTOUT_UNSUBSCRIBE_URL = `https://signup.${domains.app}/unsubscribe`;
  }
  if (env.MEMBER_INDEX === "1")
    vars.MEMBER_HASH_KEY = await deriveMemberHashKey(root);
  if (env.POSTHOG_KEY) {
    vars.POSTHOG_KEY = env.POSTHOG_KEY;
    if (env.POSTHOG_HOST) vars.POSTHOG_HOST = env.POSTHOG_HOST;
  }
  if (env.QUONFIG_SDK_KEY?.trim()) {
    vars.QUONFIG_SDK_KEY = env.QUONFIG_SDK_KEY.trim();
    vars.QUONFIG_ENV = target === "prod" ? "production" : "staging";
  }
  return vars;
}

function hostnames({ vars }: TenantConfig) {
  return new Set([
    vars.APP_HOST as string,
    vars.CONTENT_HOST as string,
    ...(vars.SITE_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  ]);
}

export async function ownedHosts(ctx: OpsCtx, tenant: TenantConfig) {
  const { results } = await ctx.env.PLATFORM_DB.prepare(
    "SELECT host FROM hosts WHERE install_id=?",
  )
    .bind(tenant.installId)
    .all<{ host: string }>();
  const wanted = hostnames(tenant);
  // A setting alone can never claim another workspace's host.
  for (const name of wanted)
    if (!results.some((h) => h.host === name)) throw unavailable();
  return { wanted, results };
}

// A failed publication may need compensation. Finish every in-flight
// write before the caller starts restoring the previous route.
async function finishWrites(writes: Promise<void>[]) {
  const failed = (await Promise.allSettled(writes)).find(
    (r) => r.status === "rejected",
  );
  if (failed) throw failed.reason;
}

export async function publish(
  ctx: OpsCtx,
  data: SealedWorkspace,
  mode: HostsMode,
  force = false,
  slugArg?: string,
  opts?: { preservePendingHosts?: boolean },
) {
  const b = bindings(ctx);
  const { installId: id, vars } = data.tenant;
  const target = deployEnv(ctx.env.OA_ENV);
  const slug =
    slugArg ??
    (
      await ctx.env.PLATFORM_DB.prepare("SELECT slug FROM installs WHERE id=?")
        .bind(id)
        .first<{ slug: string }>()
    )?.slug;
  if (!slug) throw unavailable();
  const defaultAppHost = `${slug}.${HOSTED_DOMAINS[target].app}`;
  const appHost = vars.APP_HOST as string;
  const isCustom = appHost !== defaultAppHost;
  const entry = registryEntry({
    installId: id,
    origin: brokerOrigin(appHost),
    domains: registryDomains(vars.AUTH_DOMAINS),
    keys: [data.broker],
    disabled: mode !== "serving",
  });
  const key = registryKey(id);
  const value = isCustom
    ? formatHostsValue({
        id,
        topology: "shared",
        mode,
        appHost,
        slug,
      })
    : hostsValue(id, mode, "shared");
  const legacyAppValue = isCustom
    ? mode === "serving"
      ? formatHostsRedirect({ id, redirectTo: appHost })
      : hostsValue(id, mode, "shared")
    : value;
  const owned = await ownedHosts(ctx, data.tenant);
  const put = async (ns: KVNamespace, k: string, v: string) => {
    const prior = await ns.get(k);
    if (!force && prior === v) return;
    if (
      ns === b.HOSTS &&
      prior !== null &&
      parseHostsValue(prior)?.installId !== id
    )
      throw unavailable();
    await ns.put(k, v);
  };
  await finishWrites([
    put(b.BROKER_REGISTRY, key, JSON.stringify(entry)),
    // The directory broker must still accept disconnects during teardown.
    put(
      b.DIRECTORY_REGISTRY,
      key,
      JSON.stringify(registryEntry({ ...entry, disabled: false })),
    ),
  ]);
  // During cutover every broker must recognize the committed identity
  // before any edge route is opened.
  const hostSet = new Set(owned.results.map((r) => r.host));
  if (isCustom) hostSet.add(defaultAppHost);
  await finishWrites([
    ...[...hostSet].map(async (host) => {
      if (isCustom && host === defaultAppHost) {
        await put(b.HOSTS, host, legacyAppValue);
      } else if (owned.wanted.has(host)) {
        await put(b.HOSTS, host, value);
      } else if (opts?.preservePendingHosts) {
        return;
      } else if (force && mode !== "serving") {
        await put(b.HOSTS, host, value);
      } else if (parseHostsValue(await b.HOSTS.get(host))?.installId === id) {
        await b.HOSTS.delete(host);
      }
    }),
  ]);
}

// The workflow can replay after its initial check. Require the same
// signed create and a live registration in the allocation batch too.
export const REGISTERED_CREATE = `SELECT f.role, f.generation, f.run_id FROM staging_fixtures f
  JOIN jobs j ON j.id=f.signup_id AND j.signup_id=j.id AND j.install_id=f.install_id
  JOIN signups s ON s.signup_id=f.signup_id JOIN install_lifecycle l ON l.install_id=f.install_id
  WHERE f.environment='staging' AND f.provenance='create' AND f.topology='shared'
  AND f.signup_id=?1 AND f.install_id=?2 AND f.slug=?3 AND f.created_by=j.actor_key
  AND j.kind='create' AND j.actor_kind='oidc' AND j.workflow='provision_install'
  AND s.topology=f.topology AND s.job_id=f.signup_id AND s.slug=f.slug AND s.test_hooks=1
  AND s.version=?5 AND s.source='admin' AND s.send_welcome=0
  AND f.lease_id='create-'||f.signup_id AND f.expiry_started_at IS NULL
  AND f.operator_hold=0 AND f.migration_held=0 AND s.owner_sub IS NULL AND l.owner_sub IS NULL
  AND l.source='admin' AND ${STAGING_DB}
  AND ((f.purpose='interactive' AND f.role_state='disposable' AND f.role IS NULL AND f.expires_at>?4)
    OR (f.purpose='redline' AND f.run_id IS NULL AND (
      (f.role_state='retained' AND f.generation=1 AND f.replaces_id IS NULL) OR
      (f.role_state='preparing' AND f.generation>1 AND f.replaces_id IS NOT NULL AND f.prepared_for=?5))))`;

export async function createShared(ctx: OpsCtx, job: CreateJob, owner: string) {
  const id = job.installId;
  if (!job.shared || !workspaceId(id) || !owner) throw unavailable();
  const db = ctx.env.PLATFORM_DB;
  const target = deployEnv(ctx.env.OA_ENV);
  const { appHost, contentHost } = hosts(job.slug, HOSTED_DOMAINS[target]);
  const settings = withDefaultVars(
    { ...job.vars, OAUTH_STORE: "d1" },
    HOSTED_DEFAULT_VARS[target],
  );
  // Check routing and broker bindings before inserting any state.
  bindings(ctx);
  const run = job.runFixture;
  const registered = job.registeredFixture;
  const fixture = run ?? registered;
  if (
    job.testHooks !== !!fixture ||
    (run && registered) ||
    (fixture &&
      (target !== "staging" ||
        owner !== (fixture.role ? REDLINE_OWNER : FIXTURE_OWNER)))
  )
    throw unavailable();
  const inputs = { ...settings };
  if (fixture) delete inputs.TEST_DOMAIN;
  const { kid, pkcs8, x } = newBrokerKey();
  const [version, vars] = await Promise.all([
    controlFor(ctx.env, !!fixture).version(),
    render(
      ctx,
      job.slug,
      inputs,
      {
        APP_HOST: appHost,
        CONTENT_HOST: contentHost,
        OWNER_EMAIL: owner,
        SESSION_SECRET: newSecret(),
        CONTENT_SIGNING_KEY: newSecret(),
        INSTALL_OPTOUT_KEY: newSecret(),
        BROKER_SIGNING_KEY: pkcs8,
      },
      fixture,
    ),
  ]);
  if (!isReleaseVersion(version)) throw unavailable();
  if (fixture) {
    if (job.version !== version) throw unavailable();
    Object.assign(vars, { TEST_HOOKS: "1", TEST_HOOK_KEY: newSecret() });
  }
  if (registered) {
    Object.assign(vars, {
      REDLINE_SIGNUP: job.signupId,
      REDLINE_GENERATION: String(registered.generation),
      TEST_DOMAIN: settings.TEST_DOMAIN,
      ...(registered.role
        ? { REDLINE_ROLE: registered.role }
        : { REDLINE_VERSION: version }),
    });
    if (registeredSlug(vars) !== job.slug) throw unavailable();
  }
  if (run) {
    Object.assign(vars, {
      TIER: spec(run.role).tier,
      REDLINE_ROLE: run.role,
      REDLINE_ATTEMPT: run.attempt,
      REDLINE_VERSION: version,
      TEST_DOMAIN: spec(run.role).testDomain,
    });
  }
  const raw = canonicalJson(settings);
  const sealed = await seal(ctx.env, {
    tenant: { installId: id, vars },
    settings: raw,
    broker: { kid, x },
  });
  const now = ctx.io.now();
  // Negative, eight-aligned blocks never consume dedicated rate limiter IDs.
  // A single atomic insert wins concurrent starts. A retry reopens the winner
  // (including its original keys) and finishes publishing the same values.
  const belongs =
    "id=?1 AND topology='shared' AND inputs_hash=?2 AND state='creating'";
  await db.batch([
    ...(registered
      ? [
          db
            .prepare(`INSERT INTO jobs (id) SELECT NULL WHERE NOT EXISTS (
      ${REGISTERED_CREATE} AND f.generation=?6 AND f.role IS ?7 AND j.status IN ('queued','running')
      AND s.status='creating' AND s.install_id=f.install_id)`)
            .bind(
              job.signupId,
              id,
              job.slug,
              now,
              version,
              registered.generation,
              registered.role,
            ),
        ]
      : []),
    db
      .prepare(`INSERT INTO installs (id,slug,app_host,content_host,owner_email,version,rl_ns,inputs_hash,broker_kid,state,created_at,updated_at,vars,topology,test_hooks)
      SELECT ?1,?3,?4,?5,?6,?7,min(0,coalesce((SELECT min(rl_ns) FROM installs),0))-8,?2,?8,'creating',?9,?9,?10,'shared',?12
      WHERE EXISTS (SELECT 1 FROM signups WHERE signup_id=?2 AND install_id=?1 AND job_id=?11 AND status='creating' AND topology='shared')
      ON CONFLICT(id) DO NOTHING`)
      .bind(
        id,
        job.signupId,
        job.slug,
        appHost,
        contentHost,
        owner,
        version,
        kid,
        now,
        raw,
        job.jobId,
        fixture ? 1 : 0,
      ),
    ...[appHost, contentHost].map((host) =>
      db
        .prepare(`INSERT INTO hosts(host,install_id) SELECT ?3,id FROM installs WHERE ${belongs}
      ON CONFLICT(host) DO NOTHING`)
        .bind(id, job.signupId, host),
    ),
    db
      .prepare(`INSERT INTO shared_workspaces(install_id,sealed) SELECT id,?3 FROM installs WHERE ${belongs}
      ON CONFLICT(install_id) DO NOTHING`)
      .bind(id, job.signupId, sealed),
  ]);
  const { data, row } = await workspace(ctx.env, id, "manage");
  if (
    row.state !== "creating" ||
    row.inputs_hash !== job.signupId ||
    row.app_host !== appHost ||
    data.settings !== raw ||
    (registered &&
      (data.tenant.vars.REDLINE_SIGNUP !== job.signupId ||
        data.tenant.vars.REDLINE_GENERATION !== String(registered.generation) ||
        registeredSlug(data.tenant.vars) !== job.slug)) ||
    data.tenant.vars.OWNER_EMAIL !== owner
  )
    throw unavailable();
  await publish(ctx, data, "serving", false, job.slug);
  return appHost;
}

// Advance the same generation as refreshShared atomically with the routing
// fence. A pause and resume can share a timestamp and both fit in one lease.
export async function fenceShared(
  db: D1Database,
  id: string,
  pause: D1PreparedStatement,
  receipt?: D1PreparedStatement,
) {
  const [result] = await db.batch([
    pause,
    db
      .prepare(
        "UPDATE installs SET row_version=row_version+1 WHERE id=? AND topology='shared' AND changes()=1",
      )
      .bind(id),
    ...(receipt ? [receipt] : []),
  ]);
  return result;
}

export async function setSharedMode(
  ctx: OpsCtx,
  id: string,
  mode: HostsMode,
  expireFixture = false,
) {
  const { data, row } = await workspace(ctx.env, id, "manage");
  if (row.state !== "active") throw unavailable();
  if (expireFixture) {
    if (
      ctx.env.OA_ENV !== "staging" ||
      mode !== "closed" ||
      data.tenant.installId !== id
    )
      throw unavailable();
    await controlFor(ctx.env, isolatedVars(data.tenant.vars)).cutSessions(
      id,
      true,
    );
  }
  if (mode !== "serving") {
    // Close the primary-read gate before the eventually consistent KV writes.
    const db = ctx.env.PLATFORM_DB;
    await fenceShared(
      db,
      id,
      db
        .prepare(
          "UPDATE install_lifecycle SET serving_mode=? WHERE install_id=?",
        )
        .bind(mode, id),
    );
  }
  await publish(ctx, data, mode, false, row.slug);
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

async function lookupTxtDoh(ctx: OpsCtx, fqdn: string): Promise<string[]> {
  const norm = fqdn.toLowerCase().replace(/\.$/, "");
  const res = await ctx.io.fetch(
    `${DOH_URL}?name=${encodeURIComponent(norm)}&type=TXT`,
    { headers: { accept: "application/dns-json" } },
  );
  if (!res.ok) {
    throw new Error(`DNS TXT lookup failed: HTTP ${res.status}`);
  }
  const body = (await res.json().catch(() => null)) as {
    Status?: unknown;
    Answer?: { name?: unknown; type?: unknown; data?: unknown }[];
  } | null;
  if (!body || typeof body.Status !== "number") {
    throw new Error("DNS TXT lookup returned malformed response");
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

async function verifyCustomDomainOwnership(
  ctx: OpsCtx,
  target: "staging" | "prod",
  installId: string,
  targetHost: string,
): Promise<void> {
  const cf = await cfFor(ctx);
  const appZone = HOSTED_DOMAINS[target].app;
  const zoneId = await cf.zoneIdByName(appZone);
  if (!zoneId) {
    throw new StepRefusal(
      "invalid_state",
      "app zone not found for custom domain verification",
    );
  }
  const hostnamesList = await cf.listCustomHostnamesByName(zoneId, targetHost);
  const match = hostnamesList.find(
    (item) => item.hostname.toLowerCase() === targetHost,
  );
  if (!match) {
    throw new StepRefusal("invalid_state", "CF Custom Hostname not found");
  }
  if (match.status !== "active") {
    throw new StepRefusal(
      "invalid_state",
      "CF Custom Hostname status is not active",
    );
  }
  if (match.ssl?.status !== "active") {
    throw new StepRefusal(
      "invalid_state",
      "CF Custom Hostname SSL status is not active",
    );
  }
  const expected = customDomainVerifyValue(installId, target);
  const records = await lookupTxtDoh(ctx, customDomainVerifyName(targetHost));
  const hasExpected = records.some((v) => v === expected);
  const hasConflict = records.some(
    (v) => v.startsWith("oa-install=") && v !== expected,
  );
  if (!hasExpected || hasConflict) {
    throw new StepRefusal(
      "invalid_state",
      "DNS TXT ownership record does not match install and environment",
    );
  }
}

function siteHostsOf(vars: Record<string, string>): string[] {
  return (vars.SITE_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

async function listPendingCustomHosts(
  db: D1Database,
  installId: string,
  defaultAppHost: string,
  contentHost: string,
  siteHosts: readonly string[] = [],
): Promise<string[]> {
  const { results } = await db
    .prepare(
      "SELECT host FROM hosts WHERE install_id = ?1 AND host != ?2 AND host != ?3 ORDER BY host",
    )
    .bind(installId, defaultAppHost, contentHost)
    .all<{ host: string }>();
  const ignored = new Set(siteHosts.map((h) => h.toLowerCase()));
  return results
    .map((r) => r.host)
    .filter((h) => !ignored.has(h.toLowerCase()));
}

async function assertCustomHostAvailable(
  db: D1Database,
  hostsKv: KVNamespace,
  id: string,
  customHost: string,
): Promise<void> {
  const priorKv = await hostsKv.get(customHost);
  if (priorKv !== null && parseHostsValue(priorKv)?.installId !== id) {
    throw new StepRefusal(
      "slug_taken",
      "customHost is owned by another install",
    );
  }
  const hostOwner = await db
    .prepare("SELECT install_id FROM hosts WHERE host=?")
    .bind(customHost)
    .first<{ install_id: string }>();
  if (hostOwner && hostOwner.install_id !== id) {
    throw new StepRefusal(
      "slug_taken",
      "customHost is owned by another install",
    );
  }
  const installOwner = await db
    .prepare("SELECT id FROM installs WHERE app_host=?")
    .bind(customHost)
    .first<{ id: string }>();
  if (installOwner && installOwner.id !== id) {
    throw new StepRefusal(
      "slug_taken",
      "customHost is owned by another install",
    );
  }
}

export type CustomDomainCommit = {
  appHost: string;
  previousAppHost: string;
  defaultAppHost: string;
  pendingCustomHosts: string[];
  alreadyDefault?: boolean;
};

/**
 * Bind Step 1: verifies the rollout gate, anti-hijack, no competing bound or
 * pending custom host in D1 `hosts`, authoritative CF Custom Hostname + SSL +
 * `_oa-verify` TXT ownership, and adds `customHost` to the env's Turnstile
 * widget under the serialized D1 widget lock (with readback verification).
 */
export async function setupCustomDomainProvider(
  ctx: OpsCtx,
  id: string,
  customHost: string,
): Promise<{ hostname: string; turnstileSitekey: string }> {
  if (ctx.env.CUSTOM_DOMAINS_DEPLOY !== "on") {
    throw new StepRefusal("invalid_state", "custom domains are disabled");
  }
  const b = bindings(ctx);
  const { data, row } = await workspace(ctx.env, id, "manage");
  if (row.state !== "active") throw unavailable();
  if (isolatedVars(data.tenant.vars)) throw unavailable();
  const target = deployEnv(ctx.env.OA_ENV);
  const defaultAppHost = `${row.slug}.${HOSTED_DOMAINS[target].app}`;
  if (!isCustomAppHost(customHost, target)) {
    throw new StepRefusal("invalid_state", "invalid customHost");
  }
  const db = ctx.env.PLATFORM_DB;
  const pendingCustomHosts = await listPendingCustomHosts(
    db,
    id,
    defaultAppHost,
    row.content_host,
    siteHostsOf(data.tenant.vars),
  );
  if (
    (row.app_host !== defaultAppHost && row.app_host !== customHost) ||
    pendingCustomHosts.some((h) => h !== customHost)
  ) {
    throw new StepRefusal(
      "invalid_state",
      "unbind the current custom domain before attaching a new one",
    );
  }
  await assertCustomHostAvailable(db, b.HOSTS, id, customHost);
  await verifyCustomDomainOwnership(ctx, target, id, customHost);
  const ts = await ensureTurnstileDomain(
    { db, io: ctx.io, cf: () => cfFor(ctx) },
    target,
    customHost,
    "add",
  );
  return { hostname: customHost, turnstileSitekey: ts.sitekey };
}

/**
 * D1 commit step for custom domain bind/unbind:
 * - On bind: inserts `customHost` into `hosts` and flips `shared_workspaces.sealed`
 *   + `installs.app_host` atomically under the exact pre-change `(app_host, sealed)` guard.
 * - On unbind: flips `shared_workspaces.sealed` + `installs.app_host` back to
 *   `defaultAppHost` while KEEPING the custom host row in `hosts` as the durable
 *   reservation & pending-cleanup ledger until KV + Turnstile + CF Custom Hostname
 *   are all verified gone. On a fresh recovery unbind after retry exhaustion, sees
 *   pending rows in `hosts` and skips the already-committed D1 flip cleanly.
 */
export async function commitCustomDomainDb(
  ctx: OpsCtx,
  id: string,
  customHost: string | null,
): Promise<CustomDomainCommit> {
  if (ctx.env.CUSTOM_DOMAINS_DEPLOY !== "on") {
    throw new StepRefusal("invalid_state", "custom domains are disabled");
  }
  const b = bindings(ctx);
  const { data, row } = await workspace(ctx.env, id, "manage");
  if (row.state !== "active") throw unavailable();
  if (isolatedVars(data.tenant.vars)) throw unavailable();
  const target = deployEnv(ctx.env.OA_ENV);
  const defaultAppHost = `${row.slug}.${HOSTED_DOMAINS[target].app}`;
  if (customHost !== null && !isCustomAppHost(customHost, target)) {
    throw new StepRefusal("invalid_state", "invalid customHost");
  }
  const nextAppHost = customHost ?? defaultAppHost;
  const previousAppHost = row.app_host;
  const db = ctx.env.PLATFORM_DB;
  const pendingCustomHosts = await listPendingCustomHosts(
    db,
    id,
    defaultAppHost,
    row.content_host,
    siteHostsOf(data.tenant.vars),
  );

  // Refuse direct replacement of one custom domain with another (or binding
  // while a prior unbind's custom host is still pending cleanup in `hosts`).
  if (
    customHost !== null &&
    ((previousAppHost !== defaultAppHost && previousAppHost !== nextAppHost) ||
      pendingCustomHosts.some((h) => h !== nextAppHost))
  ) {
    throw new StepRefusal(
      "invalid_state",
      "unbind the current custom domain before attaching a new one",
    );
  }

  // Anti-hijack checks across HOSTS KV, hosts table, and installs table.
  if (customHost !== null) {
    await assertCustomHostAvailable(db, b.HOSTS, id, customHost);
  }

  // Unbind when installs.app_host is already defaultAppHost:
  // - If pending rows remain in `hosts`, this is a fresh recovery unbind (or replay)
  //   that must continue to cut/publish/cleanup those durable pending hosts.
  // - If no pending rows remain, return a clean no-op already-default result.
  if (customHost === null && previousAppHost === defaultAppHost) {
    if (pendingCustomHosts.length === 0) {
      return {
        appHost: defaultAppHost,
        previousAppHost: defaultAppHost,
        defaultAppHost,
        pendingCustomHosts: [],
        alreadyDefault: true,
      };
    }
    return {
      appHost: defaultAppHost,
      previousAppHost: pendingCustomHosts[0] as string,
      defaultAppHost,
      pendingCustomHosts,
    };
  }

  // Bind replay after D1 already committed before this step checkpointed.
  if (previousAppHost === nextAppHost) {
    return {
      appHost: nextAppHost,
      previousAppHost,
      defaultAppHost,
      pendingCustomHosts,
    };
  }

  const next: SealedWorkspace = {
    tenant: {
      installId: id,
      vars: { ...data.tenant.vars, APP_HOST: nextAppHost },
    },
    broker: data.broker,
    settings: data.settings,
  };
  const sealed = await seal(ctx.env, next);
  const precondSql = `EXISTS (
    SELECT 1 FROM installs i
    JOIN shared_workspaces sw ON sw.install_id = i.id
    WHERE i.id = ?2 AND i.topology = 'shared' AND i.state = 'active'
      AND i.app_host = ?3 AND sw.sealed = ?4
  )`;
  const stmts: D1PreparedStatement[] = [
    // Always keep defaultAppHost reserved in hosts for this install, guarded by CAS precondition.
    db
      .prepare(
        `INSERT INTO hosts(host,install_id)
         SELECT ?1,?2
         WHERE NOT EXISTS (SELECT 1 FROM hosts WHERE host=?1 AND install_id=?2)
           AND ${precondSql}`,
      )
      .bind(defaultAppHost, id, previousAppHost, row.sealed),
  ];
  if (nextAppHost !== defaultAppHost) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO hosts(host,install_id)
           SELECT ?1,?2
           WHERE NOT EXISTS (SELECT 1 FROM hosts WHERE host=?1 AND install_id=?2)
             AND ${precondSql}`,
        )
        .bind(nextAppHost, id, previousAppHost, row.sealed),
    );
  }
  if (previousAppHost !== defaultAppHost && previousAppHost !== nextAppHost) {
    // On unbind, ensure previousAppHost remains reserved in `hosts` as the
    // durable pending-cleanup record until KV + Turnstile + CF Custom Hostname
    // cleanup are all verified complete.
    stmts.push(
      db
        .prepare(
          `INSERT INTO hosts(host,install_id)
           SELECT ?1,?2
           WHERE NOT EXISTS (SELECT 1 FROM hosts WHERE host=?1 AND install_id=?2)
             AND ${precondSql}`,
        )
        .bind(previousAppHost, id, previousAppHost, row.sealed),
    );
  }
  stmts.push(
    db
      .prepare(
        `UPDATE shared_workspaces
         SET sealed=?1
         WHERE install_id=?2 AND sealed=?3
           AND EXISTS (
             SELECT 1 FROM installs
             WHERE id=?2 AND topology='shared' AND state='active' AND app_host=?4
           )`,
      )
      .bind(sealed, id, row.sealed, previousAppHost),
    db
      .prepare(
        `UPDATE installs
         SET app_host=?1, updated_at=?2, row_version=row_version+1
         WHERE id=?3 AND topology='shared' AND state='active' AND app_host=?4
           AND EXISTS (
             SELECT 1 FROM shared_workspaces
             WHERE install_id=?3 AND sealed=?5
           )`,
      )
      .bind(nextAppHost, ctx.io.now(), id, previousAppHost, sealed),
  );
  const results = await db.batch(stmts);
  const swResult = results[results.length - 2];
  const installResult = results[results.length - 1];
  if (swResult?.meta.changes !== 1 || installResult?.meta.changes !== 1) {
    throw new StepRefusal("invalid_state", "concurrent workspace mutation");
  }
  const allPending = [
    ...new Set([
      ...pendingCustomHosts,
      ...(previousAppHost !== defaultAppHost ? [previousAppHost] : []),
      ...(nextAppHost !== defaultAppHost ? [nextAppHost] : []),
    ]),
  ];
  return {
    appHost: nextAppHost,
    previousAppHost,
    defaultAppHost,
    pendingCustomHosts: allPending,
  };
}

/** Step 2/3: invalidate active sessions before publishing new routes. */
export async function cutCustomDomainSessions(
  ctx: OpsCtx,
  id: string,
): Promise<{ cut: true }> {
  await bindings(ctx).SHARED_CONTROL.cutSessions(id);
  return { cut: true };
}

/** Republish BROKER_REGISTRY, DIRECTORY_REGISTRY, and wanted HOSTS KV entries. */
export async function publishCustomDomain(
  ctx: OpsCtx,
  id: string,
): Promise<{ published: true }> {
  const { data, row } = await workspace(ctx.env, id, "manage");
  if (row.state !== "active") throw unavailable();
  const mode: HostsMode =
    row.deleted_at !== null
      ? "closed"
      : row.suspended_at !== null
        ? "paused"
        : "serving";
  await publish(ctx, data, mode, true, row.slug, {
    preservePendingHosts: true,
  });
  return { published: true };
}

/**
 * Unbind Step 4: reads durable pending custom hosts from D1 `hosts` (never
 * relying solely on in-memory step state), verifies HOSTS KV deletion,
 * serialized Turnstile removal, and CF Custom Hostname deletion, and ONLY
 * releases each D1 `hosts` reservation after all three are verified gone.
 */
export async function cleanupStaleCustomDomainHost(
  ctx: OpsCtx,
  id: string,
): Promise<{ deleted: boolean; cleanedHosts: string[] }> {
  const b = bindings(ctx);
  const db = ctx.env.PLATFORM_DB;
  const { data, row } = await workspace(ctx.env, id, "manage");
  if (row.state !== "active") throw unavailable();
  const target = deployEnv(ctx.env.OA_ENV);
  const defaultAppHost = `${row.slug}.${HOSTED_DOMAINS[target].app}`;
  const pendingCustomHosts = (
    await listPendingCustomHosts(
      db,
      id,
      defaultAppHost,
      row.content_host,
      siteHostsOf(data.tenant.vars),
    )
  ).filter((h) => h !== row.app_host);
  if (pendingCustomHosts.length === 0) {
    return { deleted: false, cleanedHosts: [] };
  }
  const cleanedHosts: string[] = [];
  for (const oldHost of pendingCustomHosts) {
    const oldKv = await b.HOSTS.get(oldHost);
    if (oldKv !== null) {
      const parsed = parseHostsValue(oldKv);
      if (parsed && parsed.installId !== id) {
        throw new StepRefusal(
          "slug_taken",
          "stale custom domain host in HOSTS KV belongs to another install",
        );
      }
      await b.HOSTS.delete(oldHost);
    }
    if ((await b.HOSTS.get(oldHost)) !== null) {
      throw new Error("stale custom domain host still present in HOSTS KV");
    }
    if (isCustomAppHost(oldHost, target)) {
      await cleanupCustomDomainExternal(ctx, target, oldHost);
    }
    await db
      .prepare(
        `DELETE FROM hosts
         WHERE host = ?1 AND install_id = ?2
           AND NOT EXISTS (
             SELECT 1 FROM installs WHERE id = ?2 AND app_host = ?1
           )`,
      )
      .bind(oldHost, id)
      .run();
    cleanedHosts.push(oldHost);
  }
  return { deleted: true, cleanedHosts };
}

/**
 * Atomically flips a shared workspace's APP_HOST between its default
 * `<slug>.<app>` host and a verified custom subdomain (cloud #1090).
 */
export async function setSharedCustomDomain(
  ctx: OpsCtx,
  id: string,
  customHost: string | null,
): Promise<{ appHost: string; previousAppHost: string }> {
  if (customHost !== null) {
    await setupCustomDomainProvider(ctx, id, customHost);
  }
  const committed = await commitCustomDomainDb(ctx, id, customHost);
  if (
    customHost === null &&
    committed.alreadyDefault &&
    committed.pendingCustomHosts.length === 0
  ) {
    return {
      appHost: committed.appHost,
      previousAppHost: committed.previousAppHost,
    };
  }
  await cutCustomDomainSessions(ctx, id);
  await publishCustomDomain(ctx, id);
  if (customHost === null) {
    await cleanupStaleCustomDomainHost(ctx, id);
  }
  return {
    appHost: committed.appHost,
    previousAppHost: committed.previousAppHost,
  };
}

export async function refreshShared(
  ctx: OpsCtx,
  id: string,
  settings: Settings,
  loginChange?: string,
) {
  const { data, row } = await workspace(ctx.env, id, "manage");
  if (row.state !== "active") throw unavailable();
  if (isolatedVars(data.tenant.vars)) throw unavailable();
  const identity: Settings = {};
  for (const key of [
    "APP_HOST",
    "CONTENT_HOST",
    "OWNER_EMAIL",
    "SESSION_SECRET",
    "CONTENT_SIGNING_KEY",
    "INSTALL_OPTOUT_KEY",
    "BROKER_SIGNING_KEY",
  ]) {
    const value = data.tenant.vars[key];
    if (!value) throw unavailable();
    identity[key] = value;
  }
  // Keep the key across edits, including removing and later restoring a domain.
  if (data.tenant.vars.DIRECTORY_TOKEN_KEY)
    identity.DIRECTORY_TOKEN_KEY = data.tenant.vars.DIRECTORY_TOKEN_KEY;
  const slug = row.slug;
  const vars = await render(ctx, slug, settings, identity);
  const next = {
    tenant: { installId: id, vars },
    broker: data.broker,
    settings: canonicalJson(settings),
  };
  const b = bindings(ctx);
  // Reject domain mismatches before rotating the stored settings or sessions.
  await ownedHosts(ctx, next.tenant);
  const sealed = await seal(ctx.env, next);
  const db = ctx.env.PLATFORM_DB;
  if (googleNewlyEnabled(storedVars(data.settings), settings))
    await b.SHARED_CONTROL.cutSessions(id);
  const version = await b.SHARED_CONTROL.version();
  if (!isReleaseVersion(version)) throw unavailable();
  const result = await db.batch([
    db
      .prepare(`UPDATE installs SET vars=?1, version=?2, updated_at=?3 WHERE id=?4 AND topology='shared' AND state='active' AND vars=?5
       AND EXISTS (SELECT 1 FROM shared_workspaces WHERE install_id=?4 AND sealed=?6 AND (?7 IS NULL OR login_change=?7))`)
      .bind(
        next.settings,
        version,
        ctx.io.now(),
        id,
        row.vars,
        row.sealed,
        loginChange ?? null,
      ),
    db
      .prepare(
        "UPDATE shared_workspaces SET sealed=? WHERE install_id=? AND changes()=1",
      )
      .bind(sealed, id),
  ]);
  // D1 counts the installs.row_version trigger in meta.changes. Both
  // predicates are unique and SQLite changes() excludes the trigger.
  if (!result.every((r) => r.meta.changes > 0)) throw unavailable();
  await publish(
    ctx,
    next,
    row.deleted_at !== null
      ? "closed"
      : row.suspended_at !== null
        ? "paused"
        : "serving",
    false,
    row.slug,
  );
  return { version };
}

// Only reached after the explicit purge's directory disconnect, never on
// migration or soft delete. Validate recorded resource IDs before any delete.
async function purgeRetained(
  ctx: OpsCtx,
  id: string,
  d1: string | null,
  kv: string | null,
) {
  const cf = await cfFor(ctx);
  const e = deployEnv(ctx.env.OA_ENV);
  const n = names(id, e);
  const target = { kind: "namespace" as const, ns: NAMESPACES[e] };
  d1 ??= await cf.d1Get(n.d1);
  const dbName = d1 ? await cf.d1NameOf(d1) : null;
  const title = kv ? await cf.kvTitleOf(kv) : null;
  if (
    (dbName !== null && dbName !== n.d1) ||
    (title !== null && title !== n.kv)
  )
    throw unavailable();
  // Migration preserves the dedicated rollback copy. Keep checking for it
  // until the namespace has been emptied and the binding has been removed.
  const retired =
    ctx.env.DISPATCH_NAMESPACE_RETIRED === "1" && !ctx.env.DISPATCHER;
  if (!retired && (await cf.scriptExists(target, n.script)))
    await cf.scriptDelete(target, n.script);
  if (kv && title) await cf.kvDelete(kv);
  if (await cf.r2Exists(n.r2)) {
    const keys = await cf.r2InstallKeys(n.r2);
    for (const k of keys.slice(0, 100)) await cf.r2InstallDeleteObject(n.r2, k);
    if (keys.length) return false;
    await cf.r2Delete(n.r2);
  }
  if (dbName && d1) await cf.d1Delete(d1);
  return true;
}

export async function purgeShared(
  ctx: OpsCtx,
  id: string,
  skip?: string,
  expiry?: (verified?: boolean) => Promise<void>,
) {
  const b = bindings(ctx);
  const db = ctx.env.PLATFORM_DB;
  const current = await db
    .prepare(
      "SELECT state,directory_revoke,d1_id,kv_id,rl_ns FROM installs WHERE id=? AND topology='shared'",
    )
    .bind(id)
    .first<{
      state: string;
      directory_revoke: string | null;
      rl_ns: number;
      d1_id: string | null;
      kv_id: string | null;
    }>();
  if (!current) throw unavailable();
  if (current.state === "deleted") return true;
  const { data, row } = await workspace(ctx.env, id, "manage");
  const control = controlFor(ctx.env, isolatedVars(data.tenant.vars));
  if (expiry) {
    // A shared fixture never enters the migrated, retained-dedicated path.
    if (
      ctx.env.OA_ENV !== "staging" ||
      data.tenant.installId !== id ||
      current.d1_id ||
      current.kv_id ||
      current.rl_ns >= 0
    )
      throw unavailable();
    await expiry();
  }
  if (
    row.deleted_at === null &&
    row.state !== "creating" &&
    current.state !== "deleting"
  )
    throw unavailable();
  await db
    .prepare(
      "UPDATE installs SET state='deleting' WHERE id=? AND topology='shared'",
    )
    .bind(id)
    .run();
  // Persist the successful disconnect before removing the broker entry.
  // A later page (or a failed R2 operation) must not need a revoked key.
  if (
    current.directory_revoke !== "done" &&
    current.directory_revoke !== "skipped"
  ) {
    if (!skip && data.tenant.vars.DIRECTORY_BROKER_URL)
      await control.run(data.tenant, "oa:directory-disconnect", ctx.io.now());
    await db
      .prepare(
        "UPDATE installs SET directory_revoke=?,directory_revoked_at=? WHERE id=? AND topology='shared' AND state='deleting'",
      )
      .bind(skip ? "skipped" : "done", ctx.io.now(), id)
      .run();
  }
  const target = deployEnv(ctx.env.OA_ENV);
  const defaultAppHost = `${row.slug}.${HOSTED_DOMAINS[target].app}`;
  const owned = await db
    .prepare("SELECT host FROM hosts WHERE install_id=?")
    .bind(id)
    .all<{ host: string }>();
  const pendingCustomHosts = await listPendingCustomHosts(
    db,
    id,
    defaultAppHost,
    row.content_host,
    siteHostsOf(data.tenant.vars),
  );
  const customHostsToClean = [
    ...new Set([
      ...(row.app_host !== defaultAppHost ? [row.app_host] : []),
      ...pendingCustomHosts,
    ]),
  ].filter((h) => isCustomAppHost(h, target));
  const purgeHosts = new Set([
    ...owned.results.map((r) => r.host),
    ...customHostsToClean,
    row.app_host,
    row.content_host,
    defaultAppHost,
  ]);
  for (const host of purgeHosts) {
    if (parseHostsValue(await b.HOSTS.get(host))?.installId === id)
      await b.HOSTS.delete(host);
    if (
      customHostsToClean.includes(host) &&
      (await b.HOSTS.get(host)) !== null
    ) {
      throw new Error("stale custom domain host still present in HOSTS KV");
    }
  }
  for (const customHost of customHostsToClean) {
    await cleanupCustomDomainExternal(ctx, target, customHost);
  }
  if (
    (current.d1_id || current.rl_ns > 0) &&
    !(await purgeRetained(ctx, id, current.d1_id, current.kv_id))
  )
    return false;
  await expiry?.();
  if (!(await control.purge(id))) return false;
  await Promise.all([
    b.BROKER_REGISTRY.delete(registryKey(id)),
    b.DIRECTORY_REGISTRY.delete(registryKey(id)),
  ]);
  if (expiry) {
    for (const host of new Set([
      ...hostnames(data.tenant),
      ...owned.results.map((r) => r.host),
    ]))
      if (parseHostsValue(await b.HOSTS.get(host))?.installId === id)
        throw new Error("fixture route still present");
    if (
      (await b.BROKER_REGISTRY.get(registryKey(id))) !== null ||
      (await b.DIRECTORY_REGISTRY.get(registryKey(id))) !== null
    )
      throw new Error("fixture registry still present");
    await expiry(true);
  }
  const releasedAppHost =
    row.app_host !== defaultAppHost && isCustomAppHost(row.app_host, target)
      ? `${row.app_host}~${id}`
      : row.app_host;
  await db.batch([
    db.prepare("DELETE FROM shared_workspaces WHERE install_id=?").bind(id),
    db.prepare("DELETE FROM hosts WHERE install_id=?").bind(id),
    db
      .prepare(`UPDATE installs SET state='deleted',owner_email=?,vars=NULL,broker_kid=NULL,
      d1_id=NULL,kv_id=NULL,app_host=?,updated_at=? WHERE id=? AND topology='shared'`)
      .bind(PURGED_EMAIL, releasedAppHost, ctx.io.now(), id),
  ]);
  return true;
}

// A promoted tenant still owns its old shared objects. Keep the sealed
// config until every cold object has woken and acknowledged erasure.
export async function purgeRetainedShared(ctx: OpsCtx, id: string) {
  const db = ctx.env.PLATFORM_DB;
  if (
    !(await db
      .prepare("SELECT 1 FROM shared_workspaces WHERE install_id=?")
      .bind(id)
      .first())
  )
    return true;
  if (!ctx.env.SHARED_CONTROL) throw unavailable();
  if (!(await ctx.env.SHARED_CONTROL.purge(id))) return false;
  await db
    .prepare(
      "DELETE FROM shared_workspaces WHERE install_id=? AND EXISTS(SELECT 1 FROM installs WHERE id=? AND topology='dedicated')",
    )
    .bind(id, id)
    .run();
  return true;
}

// Durable external cleanup on unbind or workspace purge: remove from the
// serialized Turnstile widget domains (with readback verification) and delete
// the CF Custom Hostname (handling 404 as already gone, verifying empty list
// readback). Propagates Cloudflare API errors (non-404) so the workflow retries
// while keeping D1 reservations intact until cleanup lands.
async function cleanupCustomDomainExternal(
  ctx: OpsCtx,
  env: "staging" | "prod",
  customHost: string,
): Promise<void> {
  // 1. Remove from oa-<p>-turnstile widget domains under the D1 widget lock.
  await ensureTurnstileDomain(
    { db: ctx.env.PLATFORM_DB, io: ctx.io, cf: () => cfFor(ctx) },
    env,
    customHost,
    "remove",
  );
  // 2. Delete CF Custom Hostname on the env's app zone and verify readback.
  const cf = await cfFor(ctx);
  const appZone = HOSTED_DOMAINS[env].app;
  const zoneId = await cf.zoneIdByName(appZone);
  if (!zoneId) {
    throw new Error("app zone not found for custom domain cleanup");
  }
  const hits = (await cf.listCustomHostnamesByName(zoneId, customHost)).filter(
    (h) => h.hostname.toLowerCase() === customHost,
  );
  for (const h of hits) {
    await cf.deleteCustomHostname(zoneId, h.id);
  }
  const remaining = (
    await cf.listCustomHostnamesByName(zoneId, customHost)
  ).filter((h) => h.hostname.toLowerCase() === customHost);
  if (remaining.length > 0) {
    throw new Error("CF Custom Hostname still present after delete");
  }
}
