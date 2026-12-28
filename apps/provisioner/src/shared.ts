import {
  applyBrokerAuthProviders,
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
  parseBrokerAuthProviders,
  parseBusSlugs,
  parseHostsValue,
  platformNames,
  readSnapshot,
  registryDomains,
  registryEntry,
  registryKey,
  resolveBrokerSignInProviders,
  snapshotHasActiveByokCredentials,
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
  runWorkspaceSpec,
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
  if (vars.AUTH_PROVIDERS !== undefined) {
    const brokerSignIn = resolveBrokerSignInProviders(
      target,
      parseBrokerAuthProviders(env.BROKER_AUTH_PROVIDERS),
    );
    const mergedProviders = applyBrokerAuthProviders(
      vars.AUTH_PROVIDERS,
      brokerSignIn.enabled,
    );
    if (mergedProviders !== undefined) vars.AUTH_PROVIDERS = mergedProviders;
    Object.assign(vars, brokerSignIn.clientIds);
  }
  if (settings.EMAIL_CODE_DOMAIN === "on") vars.EMAIL_CODE_DOMAIN = "on";
  if (registryDomains(vars.AUTH_DOMAINS).length) {
    vars.DIRECTORY_BROKER_URL = `https://directory.${domains.app}`;
    vars.DIRECTORY_TOKEN_KEY ??= newSecret();
  }
  vars.BYOK_ENCRYPTION_KEY ??= newSecret();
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
        BYOK_ENCRYPTION_KEY: newSecret(),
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
    const policy = runWorkspaceSpec(run.role);
    Object.assign(vars, {
      TIER: policy.tier,
      REDLINE_ROLE: run.role,
      REDLINE_ATTEMPT: run.attempt,
      REDLINE_VERSION: version,
      TEST_DOMAIN: policy.testDomain,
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
  expectedCfHostnameId?: string | null,
): Promise<{ customHostnameId: string }> {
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
  const matches = hostnamesList.filter(
    (item) => item.hostname.toLowerCase() === targetHost,
  );
  const match = expectedCfHostnameId
    ? matches.find((item) => item.id === expectedCfHostnameId)
    : matches[0];
  if (!match) {
    if (expectedCfHostnameId && matches.length > 0) {
      throw new StepRefusal(
        "invalid_state",
        `CF Custom Hostname id mismatch (expected ${expectedCfHostnameId})`,
      );
    }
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
  return { customHostnameId: match.id };
}

function siteHostsOf(vars: Record<string, string>): string[] {
  return (vars.SITE_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

type CustomDomainClaim = {
  install_id: string;
  host: string;
  state: "attaching" | "binding" | "active" | "unbinding";
  cf_hostname_id: string | null;
  updated_at: number;
};

async function getCustomDomainClaim(
  db: D1Database,
  installId: string,
): Promise<CustomDomainClaim | null> {
  return db
    .prepare(
      "SELECT install_id, host, state, cf_hostname_id, updated_at FROM custom_domain_claims WHERE install_id = ?1",
    )
    .bind(installId)
    .first<CustomDomainClaim>();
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
  const claimOwner = await db
    .prepare("SELECT install_id FROM custom_domain_claims WHERE host = ?1")
    .bind(customHost)
    .first<{ install_id: string }>();
  if (claimOwner && claimOwner.install_id !== id) {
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
  attachingOnly?: boolean;
};

async function loadActiveSharedForAttach(
  ctx: OpsCtx,
  id: string,
): Promise<{ slug: string; appHost: string; siteHosts: string[] }> {
  const db = ctx.env.PLATFORM_DB;
  const inst = await db
    .prepare(
      `SELECT i.slug, i.app_host, i.state, i.topology, i.test_hooks,
              l.deleted_at, l.suspended_at
         FROM installs i
         JOIN install_lifecycle l ON l.install_id = i.id
        WHERE i.id = ?1`,
    )
    .bind(id)
    .first<{
      slug: string;
      app_host: string;
      state: string;
      topology: string;
      test_hooks: number;
      deleted_at: number | null;
      suspended_at: number | null;
    }>();
  if (
    !inst ||
    inst.state !== "active" ||
    inst.topology !== "shared" ||
    inst.test_hooks !== 0 ||
    inst.deleted_at !== null ||
    inst.suspended_at !== null
  ) {
    throw new StepRefusal(
      "invalid_state",
      "install is no longer active shared",
    );
  }
  const { data } = await workspace(ctx.env, id, "manage");
  if (isolatedVars(data.tenant.vars)) {
    throw new StepRefusal("invalid_state", "install is a test-hooks fixture");
  }
  return {
    slug: inst.slug,
    appHost: inst.app_host,
    siteHosts: siteHostsOf(data.tenant.vars),
  };
}

/**
 * Attach Step 1 (serialized inside ManageInstall): verifies the rollout gate,
 * active shared lifecycle (including not soft-deleted/suspended/purged),
 * anti-hijack across HOSTS KV, `custom_domain_claims`, `hosts`, and `installs`,
 * checks CF for an existing Custom Hostname (returning idempotent success only
 * if owned by this install's claim, refusing any pre-existing/unrelated or
 * ambiguous unlinked record), and atomically reserves an `'attaching'` claim in
 * D1 guarded by the install's active shared lifecycle.
 */
export async function reserveCustomDomainAttach(
  ctx: OpsCtx,
  id: string,
  customHost: string,
): Promise<{ alreadyOwned: boolean; customHostnameId?: string }> {
  if (ctx.env.CUSTOM_DOMAINS_DEPLOY !== "on") {
    throw new StepRefusal("invalid_state", "custom domains are disabled");
  }
  const b = bindings(ctx);
  const target = deployEnv(ctx.env.OA_ENV);
  if (!isCustomAppHost(customHost, target)) {
    throw new StepRefusal("invalid_state", "invalid customHost");
  }
  const { slug, appHost, siteHosts } = await loadActiveSharedForAttach(ctx, id);
  if (siteHosts.includes(customHost)) {
    throw new StepRefusal(
      "invalid_state",
      "customHost conflicts with SITE_HOSTS",
    );
  }
  const defaultAppHost = `${slug}.${HOSTED_DOMAINS[target].app}`;
  const db = ctx.env.PLATFORM_DB;
  const claim = await getCustomDomainClaim(db, id);
  if (
    (appHost !== defaultAppHost && appHost !== customHost) ||
    (claim !== null &&
      (claim.host !== customHost || claim.state === "unbinding"))
  ) {
    throw new StepRefusal(
      "invalid_state",
      "unbind the current custom domain before attaching a new one",
    );
  }
  await assertCustomHostAvailable(db, b.HOSTS, id, customHost);

  const cf = await cfFor(ctx);
  const zoneId = await cf.zoneIdByName(HOSTED_DOMAINS[target].app);
  if (!zoneId) {
    throw new StepRefusal(
      "invalid_state",
      "app zone not found for custom domain attach",
    );
  }
  const existingHits = (
    await cf.listCustomHostnamesByName(zoneId, customHost)
  ).filter((item) => item.hostname.toLowerCase() === customHost);
  const existing = existingHits[0] ?? null;
  if (existing) {
    const ownedByThisInstall =
      claim !== null &&
      claim.host === customHost &&
      claim.cf_hostname_id !== null &&
      existingHits.some((item) => item.id === claim.cf_hostname_id);
    if (ownedByThisInstall) {
      return {
        alreadyOwned: true,
        customHostnameId: claim.cf_hostname_id as string,
      };
    }
    if (
      claim !== null &&
      claim.host === customHost &&
      claim.cf_hostname_id === null
    ) {
      throw new StepRefusal(
        "invalid_state",
        `ambiguous ownership: CF Custom Hostname ${customHost} (id=${existing.id}) exists while install ${id} has unlinked claim (cf_hostname_id is NULL)`,
      );
    }
    throw new StepRefusal(
      "invalid_state",
      `pre-existing or unrelated CF Custom Hostname ${customHost} (id=${existing.id}) is not owned by install ${id}`,
    );
  }

  if (
    claim !== null &&
    (claim.host !== customHost ||
      claim.state !== "attaching" ||
      claim.cf_hostname_id !== null)
  ) {
    throw new StepRefusal(
      "invalid_state",
      `install ${id} already has ${claim.state} claim for ${claim.host}${claim.cf_hostname_id ? ` (cf_hostname_id=${claim.cf_hostname_id})` : ""}, but CF Custom Hostname is missing; unbind it before re-attaching`,
    );
  }

  const now = ctx.io.now();
  if (claim === null) {
    const res = await db
      .prepare(
        `INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at)
         SELECT i.id, ?2, 'attaching', NULL, ?3
         FROM installs i
         JOIN install_lifecycle l ON l.install_id = i.id
         WHERE i.id = ?1
           AND i.state = 'active'
           AND i.topology = 'shared'
           AND i.test_hooks = 0
           AND i.app_host = ?4
           AND l.deleted_at IS NULL
           AND l.suspended_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM custom_domain_claims c WHERE c.host = ?2 AND c.install_id != ?1
           )
           AND NOT EXISTS (
             SELECT 1 FROM hosts h WHERE h.host = ?2 AND h.install_id != ?1
           )
           AND NOT EXISTS (
             SELECT 1 FROM installs other WHERE other.app_host = ?2 AND other.id != ?1
           )`,
      )
      .bind(id, customHost, now, defaultAppHost)
      .run();
    if (res.meta.changes !== 1) {
      throw new StepRefusal(
        "invalid_state",
        "install is no longer active shared",
      );
    }
  } else {
    const res = await db
      .prepare(
        `UPDATE custom_domain_claims
         SET updated_at = ?1
         WHERE install_id = ?2
           AND host = ?3
           AND state = 'attaching'
           AND cf_hostname_id IS NULL
           AND EXISTS (
             SELECT 1 FROM installs i
             JOIN install_lifecycle l ON l.install_id = i.id
             WHERE i.id = ?2
               AND i.state = 'active'
               AND i.topology = 'shared'
               AND i.test_hooks = 0
               AND i.app_host = ?4
               AND l.deleted_at IS NULL
               AND l.suspended_at IS NULL
           )`,
      )
      .bind(now, id, customHost, defaultAppHost)
      .run();
    if (res.meta.changes !== 1) {
      throw new StepRefusal(
        "invalid_state",
        "install is no longer active shared",
      );
    }
  }
  return { alreadyOwned: false };
}

/**
 * Attach Step 2 (durably checkpointed by ManageInstall): re-verifies no live
 * CF record exists and the lifecycle-guarded `'attaching'` claim is present,
 * then creates the Cloudflare Custom Hostname (`ssl: txt/dv`) and returns its
 * exact provider ID. On error, releases the empty `'attaching'` row ONLY if CF
 * confirms no record was created; otherwise leaves it fail-closed.
 */
export async function createCustomDomainAttach(
  ctx: OpsCtx,
  id: string,
  customHost: string,
): Promise<{ customHostnameId: string }> {
  if (ctx.env.CUSTOM_DOMAINS_DEPLOY !== "on") {
    throw new StepRefusal("invalid_state", "custom domains are disabled");
  }
  const target = deployEnv(ctx.env.OA_ENV);
  const { slug } = await loadActiveSharedForAttach(ctx, id);
  const defaultAppHost = `${slug}.${HOSTED_DOMAINS[target].app}`;
  const cf = await cfFor(ctx);
  const zoneId = await cf.zoneIdByName(HOSTED_DOMAINS[target].app);
  if (!zoneId) {
    throw new StepRefusal(
      "invalid_state",
      "app zone not found for custom domain attach",
    );
  }
  const db = ctx.env.PLATFORM_DB;
  const existingHits = (
    await cf.listCustomHostnamesByName(zoneId, customHost)
  ).filter((item) => item.hostname.toLowerCase() === customHost);
  if (existingHits.length > 0) {
    const claim = await getCustomDomainClaim(db, id);
    if (
      claim &&
      claim.host === customHost &&
      claim.cf_hostname_id !== null &&
      existingHits.some((item) => item.id === claim.cf_hostname_id)
    ) {
      return { customHostnameId: claim.cf_hostname_id };
    }
    throw new StepRefusal(
      "invalid_state",
      `ambiguous ownership: CF Custom Hostname ${customHost} (id=${existingHits[0]?.id}) exists while install ${id} has unlinked claim`,
    );
  }
  const now = ctx.io.now();
  const ensured = await db
    .prepare(
      `INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at)
       SELECT i.id, ?2, 'attaching', NULL, ?3
       FROM installs i
       JOIN install_lifecycle l ON l.install_id = i.id
       WHERE i.id = ?1
         AND i.state = 'active'
         AND i.topology = 'shared'
         AND i.test_hooks = 0
         AND i.app_host = ?4
         AND l.deleted_at IS NULL
         AND l.suspended_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM custom_domain_claims c WHERE c.host = ?2 AND c.install_id != ?1
         )
       ON CONFLICT(install_id) DO UPDATE SET
         updated_at = excluded.updated_at
       WHERE custom_domain_claims.host = excluded.host
         AND custom_domain_claims.state = 'attaching'
         AND custom_domain_claims.cf_hostname_id IS NULL
         AND EXISTS (
           SELECT 1 FROM installs i
           JOIN install_lifecycle l ON l.install_id = i.id
           WHERE i.id = ?1
             AND i.state = 'active'
             AND i.topology = 'shared'
             AND i.test_hooks = 0
             AND i.app_host = ?4
             AND l.deleted_at IS NULL
             AND l.suspended_at IS NULL
         )`,
    )
    .bind(id, customHost, now, defaultAppHost)
    .run();
  if (ensured.meta.changes !== 1) {
    throw new StepRefusal(
      "invalid_state",
      "install is no longer active shared or attaching claim changed",
    );
  }
  let created: { id: string };
  try {
    created = await cf.createCustomHostname(zoneId, customHost);
  } catch (err) {
    try {
      const afterErr = (
        await cf.listCustomHostnamesByName(zoneId, customHost)
      ).filter((item) => item.hostname.toLowerCase() === customHost);
      if (afterErr.length === 0) {
        await db
          .prepare(
            "DELETE FROM custom_domain_claims WHERE install_id = ?1 AND host = ?2 AND state = 'attaching' AND cf_hostname_id IS NULL",
          )
          .bind(id, customHost)
          .run();
      }
    } catch {
      // Preserve original create error and keep fail-closed unlinked row.
    }
    throw err;
  }
  if (!created.id) {
    throw new Error(
      `CF Custom Hostname create for ${customHost} returned missing id`,
    );
  }
  return { customHostnameId: created.id };
}

/**
 * Attach Step 3 (idempotent & orphan-free): persists the exact created
 * `cf_hostname_id` on the `'attaching'` claim guarded by active shared
 * lifecycle. Defense-in-depth: if the guarded update affects 0 rows, deletes
 * the exact created CF Custom Hostname immediately (verifying readback) before
 * refusing so zero orphan can ever survive.
 */
export async function commitCustomDomainAttach(
  ctx: OpsCtx,
  id: string,
  customHost: string,
  customHostnameId: string,
): Promise<{ customHostnameId: string }> {
  const target = deployEnv(ctx.env.OA_ENV);
  const db = ctx.env.PLATFORM_DB;
  const now = ctx.io.now();
  const res = await db
    .prepare(
      `UPDATE custom_domain_claims
       SET cf_hostname_id = ?1, updated_at = ?2
       WHERE install_id = ?3
         AND host = ?4
         AND state = 'attaching'
         AND (cf_hostname_id IS NULL OR cf_hostname_id = ?1)
         AND EXISTS (
           SELECT 1 FROM installs i
           JOIN install_lifecycle l ON l.install_id = i.id
           WHERE i.id = ?3
             AND i.state = 'active'
             AND i.topology = 'shared'
             AND i.test_hooks = 0
             AND l.deleted_at IS NULL
             AND l.suspended_at IS NULL
         )`,
    )
    .bind(customHostnameId, now, id, customHost)
    .run();
  if (res.meta.changes !== 1) {
    const cf = await cfFor(ctx);
    const zoneId = await cf.zoneIdByName(HOSTED_DOMAINS[target].app);
    if (!zoneId) {
      throw new Error(
        "app zone not found while rolling back unlinked CF Custom Hostname",
      );
    }
    await cf.deleteCustomHostname(zoneId, customHostnameId);
    const remaining = (
      await cf.listCustomHostnamesByName(zoneId, customHost)
    ).filter(
      (h) =>
        h.hostname.toLowerCase() === customHost && h.id === customHostnameId,
    );
    if (remaining.length > 0) {
      throw new Error(
        `failed to roll back unlinked CF Custom Hostname ${customHostnameId}`,
      );
    }
    throw new StepRefusal(
      "invalid_state",
      `attaching claim for ${customHost} on install ${id} could not be linked; rolled back CF Custom Hostname ${customHostnameId}`,
    );
  }
  return { customHostnameId };
}

/**
 * Bind Step 1: verifies the rollout gate, anti-hijack, no competing bound or
 * claimed custom APP_HOST in `custom_domain_claims`, authoritative CF Custom
 * Hostname + SSL + `_oa-verify` TXT ownership, durably records the `'binding'`
 * claim in D1 BEFORE mutating Turnstile (so a later D1 failure can never leave
 * an untracked Turnstile orphan), and adds `customHost` to the env's Turnstile
 * widget under the serialized & fenced D1 widget lock.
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
  if (siteHostsOf(data.tenant.vars).includes(customHost)) {
    throw new StepRefusal(
      "invalid_state",
      "customHost conflicts with SITE_HOSTS",
    );
  }
  const db = ctx.env.PLATFORM_DB;
  const claim = await getCustomDomainClaim(db, id);
  if (
    (row.app_host !== defaultAppHost && row.app_host !== customHost) ||
    (claim !== null &&
      (claim.host !== customHost || claim.state === "unbinding"))
  ) {
    throw new StepRefusal(
      "invalid_state",
      "unbind the current custom domain before attaching a new one",
    );
  }
  await assertCustomHostAvailable(db, b.HOSTS, id, customHost);
  const { customHostnameId } = await verifyCustomDomainOwnership(
    ctx,
    target,
    id,
    customHost,
    claim?.cf_hostname_id,
  );

  const now = ctx.io.now();
  if (row.app_host === defaultAppHost) {
    // Durably record the 'binding' claim (with exact verified cf_hostname_id) +
    // hosts reservation BEFORE mutating Turnstile so any subsequent D1 error
    // still leaves a recoverable claim scoped to the exact CF record.
    await db.batch([
      db
        .prepare(
          `INSERT INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at)
           SELECT ?1, ?2, 'binding', ?3, ?4
           WHERE EXISTS (
             SELECT 1 FROM installs
             WHERE id = ?1 AND topology = 'shared' AND state = 'active' AND app_host = ?5
           )
           AND NOT EXISTS (
             SELECT 1 FROM custom_domain_claims WHERE host = ?2 AND install_id != ?1
           )
           AND NOT EXISTS (
             SELECT 1 FROM hosts WHERE host = ?2 AND install_id != ?1
           )
           ON CONFLICT(install_id) DO UPDATE SET
             state = 'binding',
             cf_hostname_id = COALESCE(custom_domain_claims.cf_hostname_id, excluded.cf_hostname_id),
             updated_at = excluded.updated_at
           WHERE custom_domain_claims.host = excluded.host
             AND custom_domain_claims.state IN ('attaching', 'binding')
             AND (
               custom_domain_claims.cf_hostname_id IS NULL
               OR custom_domain_claims.cf_hostname_id = excluded.cf_hostname_id
             )`,
        )
        .bind(id, customHost, customHostnameId, now, defaultAppHost),
      db
        .prepare(
          `INSERT OR IGNORE INTO hosts (host, install_id)
           SELECT ?2, ?1
           WHERE EXISTS (
             SELECT 1 FROM custom_domain_claims
             WHERE install_id = ?1 AND host = ?2 AND state = 'binding'
           )
           AND NOT EXISTS (
             SELECT 1 FROM hosts WHERE host = ?2 AND install_id != ?1
           )`,
        )
        .bind(id, customHost),
    ]);
    const verifiedClaim = await getCustomDomainClaim(db, id);
    const verifiedHost = await db
      .prepare("SELECT install_id FROM hosts WHERE host = ?1")
      .bind(customHost)
      .first<{ install_id: string }>();
    if (
      !verifiedClaim ||
      verifiedClaim.host !== customHost ||
      verifiedClaim.state !== "binding" ||
      verifiedClaim.cf_hostname_id !== customHostnameId ||
      verifiedHost?.install_id !== id
    ) {
      await assertCustomHostAvailable(db, b.HOSTS, id, customHost);
      throw new StepRefusal(
        "invalid_state",
        "unbind the current custom domain before attaching a new one",
      );
    }
  } else if (!claim) {
    // Idempotent replay of an already-bound legacy custom domain without a claim row.
    await db
      .prepare(
        `INSERT OR IGNORE INTO custom_domain_claims (install_id, host, state, cf_hostname_id, updated_at)
         SELECT ?1, ?2, 'active', ?3, ?4
         WHERE EXISTS (
           SELECT 1 FROM installs
           WHERE id = ?1 AND topology = 'shared' AND state = 'active' AND app_host = ?2
         )`,
      )
      .bind(id, customHost, customHostnameId, now)
      .run();
  } else if (claim.cf_hostname_id === null) {
    await db
      .prepare(
        `UPDATE custom_domain_claims
         SET cf_hostname_id = ?1, updated_at = ?2
         WHERE install_id = ?3 AND host = ?4 AND cf_hostname_id IS NULL`,
      )
      .bind(customHostnameId, now, id, customHost)
      .run();
  }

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
 * - On bind: guards every statement against `(app_host, sealed)` AND the
 *   durable `'binding'` claim in `custom_domain_claims`, transitioning
 *   `custom_domain_claims.state = 'active'` atomically with
 *   `shared_workspaces.sealed` + `installs.app_host`.
 * - On unbind: transitions `custom_domain_claims.state = 'unbinding'` in the
 *   same atomic D1 batch that flips `shared_workspaces.sealed` +
 *   `installs.app_host` back to `defaultAppHost`, keeping the durable claim and
 *   `hosts` reservation until KV + Turnstile + CF Custom Hostname are all
 *   verified gone. When `installs.app_host` is already `defaultAppHost` with a
 *   `'binding'` or `'unbinding'` claim, marks `'unbinding'` and proceeds to
 *   full cleanup cleanly.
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
  if (
    customHost !== null &&
    siteHostsOf(data.tenant.vars).includes(customHost)
  ) {
    throw new StepRefusal(
      "invalid_state",
      "customHost conflicts with SITE_HOSTS",
    );
  }
  const nextAppHost = customHost ?? defaultAppHost;
  const previousAppHost = row.app_host;
  const db = ctx.env.PLATFORM_DB;
  const claim = await getCustomDomainClaim(db, id);

  // Refuse direct replacement of one custom domain with another (or binding
  // while a prior bind/unbind claim is still active or pending cleanup).
  if (
    customHost !== null &&
    ((previousAppHost !== defaultAppHost && previousAppHost !== nextAppHost) ||
      (claim !== null &&
        (claim.host !== nextAppHost || claim.state === "unbinding")))
  ) {
    throw new StepRefusal(
      "invalid_state",
      "unbind the current custom domain before attaching a new one",
    );
  }

  // Anti-hijack checks across HOSTS KV, custom_domain_claims, hosts, and installs.
  if (customHost !== null) {
    await assertCustomHostAvailable(db, b.HOSTS, id, customHost);
  }

  // Unbind when installs.app_host is already defaultAppHost:
  // - If a pre-DNS `'attaching'` claim exists, keep it `'attaching'` (never
  //   bound to Turnstile/hosts/HOSTS KV) and return `attachingOnly: true` so
  //   cancellation deletes only the exact owned CF Custom Hostname without
  //   mutating Turnstile or active sessions.
  // - If a `'binding'`, `'active'`, or `'unbinding'` claim remains (e.g. a
  //   failed bind after Turnstile add, or an unbind whose Step 4 exhausted
  //   retries), mark it `'unbinding'` and continue to cut/publish/cleanup!
  // - If no claim exists, return a clean no-op already-default result.
  if (customHost === null && previousAppHost === defaultAppHost) {
    if (!claim) {
      return {
        appHost: defaultAppHost,
        previousAppHost: defaultAppHost,
        defaultAppHost,
        pendingCustomHosts: [],
        alreadyDefault: true,
      };
    }
    if (claim.state === "attaching") {
      return {
        appHost: defaultAppHost,
        previousAppHost: claim.host,
        defaultAppHost,
        pendingCustomHosts: [claim.host],
        attachingOnly: true,
      };
    }
    if (claim.state !== "unbinding") {
      const res = await db
        .prepare(
          `UPDATE custom_domain_claims
           SET state = 'unbinding', updated_at = ?1
           WHERE install_id = ?2 AND host = ?3 AND state IN ('binding', 'active')
             AND EXISTS (
               SELECT 1 FROM installs
               WHERE id = ?2 AND topology = 'shared' AND state = 'active' AND app_host = ?4
             )`,
        )
        .bind(ctx.io.now(), id, claim.host, defaultAppHost)
        .run();
      if (res.meta.changes !== 1) {
        throw new StepRefusal("invalid_state", "concurrent workspace mutation");
      }
    }
    return {
      appHost: defaultAppHost,
      previousAppHost: claim.host,
      defaultAppHost,
      pendingCustomHosts: [claim.host],
    };
  }

  // Bind replay after D1 already committed before this step checkpointed.
  if (previousAppHost === nextAppHost) {
    if (customHost !== null && (!claim || claim.state !== "active")) {
      await db
        .prepare(
          `INSERT INTO custom_domain_claims (install_id, host, state, updated_at)
           SELECT ?1, ?2, 'active', ?3
           WHERE EXISTS (
             SELECT 1 FROM installs
             WHERE id = ?1 AND topology = 'shared' AND state = 'active' AND app_host = ?2
           )
           ON CONFLICT(install_id) DO UPDATE SET
             state = 'active',
             updated_at = excluded.updated_at
           WHERE custom_domain_claims.host = excluded.host`,
        )
        .bind(id, nextAppHost, ctx.io.now())
        .run();
    }
    return {
      appHost: nextAppHost,
      previousAppHost,
      defaultAppHost,
      pendingCustomHosts: customHost !== null ? [nextAppHost] : [],
    };
  }

  const now = ctx.io.now();
  const next: SealedWorkspace = {
    tenant: {
      installId: id,
      vars: { ...data.tenant.vars, APP_HOST: nextAppHost },
    },
    broker: data.broker,
    settings: data.settings,
  };
  const sealed = await seal(ctx.env, next);

  if (customHost !== null) {
    if (!claim || claim.host !== nextAppHost || claim.state !== "binding") {
      throw new StepRefusal(
        "invalid_state",
        "missing custom domain binding claim",
      );
    }
    const bindPrecondSql = `EXISTS (
      SELECT 1 FROM installs i
      JOIN shared_workspaces sw ON sw.install_id = i.id
      JOIN custom_domain_claims c ON c.install_id = i.id
      WHERE i.id = ?2 AND i.topology = 'shared' AND i.state = 'active'
        AND i.app_host = ?3 AND sw.sealed = ?4
        AND c.host = ?5 AND c.state = 'binding'
    )`;
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO hosts(host,install_id)
           SELECT ?1,?2
           WHERE NOT EXISTS (SELECT 1 FROM hosts WHERE host=?1 AND install_id=?2)
             AND ${bindPrecondSql}`,
        )
        .bind(defaultAppHost, id, previousAppHost, row.sealed, nextAppHost),
      db
        .prepare(
          `INSERT INTO hosts(host,install_id)
           SELECT ?1,?2
           WHERE NOT EXISTS (SELECT 1 FROM hosts WHERE host=?1 AND install_id=?2)
             AND ${bindPrecondSql}`,
        )
        .bind(nextAppHost, id, previousAppHost, row.sealed, nextAppHost),
      db
        .prepare(
          `UPDATE shared_workspaces
           SET sealed=?1
           WHERE install_id=?2 AND sealed=?3
             AND EXISTS (
               SELECT 1 FROM installs i
               JOIN custom_domain_claims c ON c.install_id = i.id
               WHERE i.id=?2 AND i.topology='shared' AND i.state='active'
                 AND i.app_host=?4 AND c.host=?5 AND c.state='binding'
             )`,
        )
        .bind(sealed, id, row.sealed, previousAppHost, nextAppHost),
      db
        .prepare(
          `UPDATE installs
           SET app_host=?1, updated_at=?2, row_version=row_version+1
           WHERE id=?3 AND topology='shared' AND state='active' AND app_host=?4
             AND EXISTS (
               SELECT 1 FROM shared_workspaces
               WHERE install_id=?3 AND sealed=?5
             )
             AND EXISTS (
               SELECT 1 FROM custom_domain_claims
               WHERE install_id=?3 AND host=?1 AND state='binding'
             )`,
        )
        .bind(nextAppHost, now, id, previousAppHost, sealed),
      db
        .prepare(
          `UPDATE custom_domain_claims
           SET state='active', updated_at=?1
           WHERE install_id=?2 AND host=?3 AND state='binding'
             AND EXISTS (
               SELECT 1 FROM installs
               WHERE id=?2 AND topology='shared' AND state='active' AND app_host=?3
             )
             AND EXISTS (
               SELECT 1 FROM shared_workspaces
               WHERE install_id=?2 AND sealed=?4
             )`,
        )
        .bind(now, id, nextAppHost, sealed),
    ]);
    const swResult = results[2];
    const installResult = results[3];
    const claimResult = results[4];
    if (
      swResult?.meta.changes !== 1 ||
      installResult?.meta.changes !== 1 ||
      claimResult?.meta.changes !== 1
    ) {
      throw new StepRefusal("invalid_state", "concurrent workspace mutation");
    }
    return {
      appHost: nextAppHost,
      previousAppHost,
      defaultAppHost,
      pendingCustomHosts: [nextAppHost],
    };
  }

  // Unbind from an active custom app_host -> defaultAppHost.
  const unbindPrecondSql = `EXISTS (
    SELECT 1 FROM installs i
    JOIN shared_workspaces sw ON sw.install_id = i.id
    WHERE i.id = ?2 AND i.topology = 'shared' AND i.state = 'active'
      AND i.app_host = ?3 AND sw.sealed = ?4
  )`;
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO hosts(host,install_id)
         SELECT ?1,?2
         WHERE NOT EXISTS (SELECT 1 FROM hosts WHERE host=?1 AND install_id=?2)
           AND ${unbindPrecondSql}`,
      )
      .bind(defaultAppHost, id, previousAppHost, row.sealed),
    db
      .prepare(
        `INSERT INTO hosts(host,install_id)
         SELECT ?1,?2
         WHERE NOT EXISTS (SELECT 1 FROM hosts WHERE host=?1 AND install_id=?2)
           AND ${unbindPrecondSql}`,
      )
      .bind(previousAppHost, id, previousAppHost, row.sealed),
    db
      .prepare(
        `INSERT INTO custom_domain_claims (install_id, host, state, updated_at)
         SELECT ?2, ?1, 'unbinding', ?5
         WHERE ${unbindPrecondSql}
         ON CONFLICT(install_id) DO UPDATE SET
           state = 'unbinding',
           updated_at = excluded.updated_at
         WHERE custom_domain_claims.host = excluded.host`,
      )
      .bind(previousAppHost, id, previousAppHost, row.sealed, now),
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
      .bind(nextAppHost, now, id, previousAppHost, sealed),
  ]);
  const claimResult = results[2];
  const swResult = results[3];
  const installResult = results[4];
  if (
    claimResult?.meta.changes !== 1 ||
    swResult?.meta.changes !== 1 ||
    installResult?.meta.changes !== 1
  ) {
    throw new StepRefusal("invalid_state", "concurrent workspace mutation");
  }
  return {
    appHost: nextAppHost,
    previousAppHost,
    defaultAppHost,
    pendingCustomHosts: [previousAppHost],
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
 * Unbind Step 4: reads durable `'attaching'` and `'unbinding'` claims from
 * `custom_domain_claims` (never scanning `hosts`, which also stores published
 * `SITE_HOSTS`):
 * - For `'attaching'` claims: never touches Turnstile, `hosts`, or `HOSTS` KV;
 *   deletes ONLY the exact owned `cf_hostname_id` and removes the claim row
 *   after verifying deletion.
 * - For `'unbinding'` claims: verifies HOSTS KV deletion, serialized & fenced
 *   Turnstile removal, and exact owned `cf_hostname_id` deletion, and ONLY
 *   releases `hosts` and `custom_domain_claims` after all three are verified
 *   gone.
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
  const { results } = await db
    .prepare(
      "SELECT host, state, cf_hostname_id FROM custom_domain_claims WHERE install_id = ?1 AND state IN ('attaching', 'unbinding') ORDER BY host",
    )
    .bind(id)
    .all<{
      host: string;
      state: "attaching" | "unbinding";
      cf_hostname_id: string | null;
    }>();
  const pendingClaims = results.filter((r) => r.host !== row.app_host);
  if (pendingClaims.length === 0) {
    return { deleted: false, cleanedHosts: [] };
  }
  const siteHosts = new Set(siteHostsOf(data.tenant.vars));
  const cleanedHosts: string[] = [];
  for (const pending of pendingClaims) {
    const oldHost = pending.host;
    const attachingOnly = pending.state === "attaching";
    if (!attachingOnly) {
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
    }
    if (isCustomAppHost(oldHost, target)) {
      await cleanupCustomDomainExternal(ctx, target, oldHost, {
        removeTurnstile: !attachingOnly,
        ownedCfHostnameId: pending.cf_hostname_id,
      });
    }
    await db.batch([
      ...(!attachingOnly && !siteHosts.has(oldHost.toLowerCase())
        ? [
            db
              .prepare(
                `DELETE FROM hosts
                 WHERE host = ?1 AND install_id = ?2
                   AND NOT EXISTS (
                     SELECT 1 FROM installs WHERE id = ?2 AND app_host = ?1
                   )`,
              )
              .bind(oldHost, id),
          ]
        : []),
      db
        .prepare(
          `DELETE FROM custom_domain_claims
           WHERE install_id = ?1 AND host = ?2 AND state = ?3
             AND NOT EXISTS (
               SELECT 1 FROM installs WHERE id = ?1 AND app_host = ?2
             )`,
        )
        .bind(id, oldHost, pending.state),
    ]);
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
  if (!committed.attachingOnly) {
    await cutCustomDomainSessions(ctx, id);
    await publishCustomDomain(ctx, id);
  }
  if (customHost === null) {
    await cleanupStaleCustomDomainHost(ctx, id);
  }
  return {
    appHost: committed.appHost,
    previousAppHost: committed.previousAppHost,
  };
}

const BYOK_ROTATION_KEYS = [
  "BYOK_ENCRYPTION_KEY_VERSION",
  "BYOK_ENCRYPTION_KEY_PREVIOUS",
  "BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION",
] as const;

async function assertNoActiveSharedByokCredentials(
  control: NonNullable<OpsCtx["env"]["SHARED_CONTROL"]>,
  id: string,
): Promise<void> {
  if (typeof control.hasActiveByokCredentials === "function") {
    if (await control.hasActiveByokCredentials(id)) {
      throw new StepRefusal(
        "invalid_state",
        "byok_key_missing_with_active_credentials",
      );
    }
    return;
  }
  if (typeof control.exportSnapshot === "function") {
    const snapshot = await readSnapshot(await control.exportSnapshot(id));
    if (snapshotHasActiveByokCredentials(snapshot)) {
      throw new StepRefusal(
        "invalid_state",
        "byok_key_missing_with_active_credentials",
      );
    }
    return;
  }
  throw new StepRefusal("invalid_state", "byok_credential_check_unavailable");
}

/**
 * Idempotent rollout helper for existing shared workspaces (open-artifacts#5711):
 * - If `BYOK_ENCRYPTION_KEY` is already present, returns `{ status: "already_present" }`
 *   without mutating sealed config, D1, or KV (keeping the existing key stable).
 * - If `BYOK_ENCRYPTION_KEY` is absent, refuses partial rotation vars, proves no
 *   active `ai_byok_credentials` rows exist in `WorkspaceDbDO` (missing table, empty,
 *   and tombstone-only rows are valid legacy states), mints a fresh 48-byte key, and
 *   updates `shared_workspaces.sealed` + `installs.row_version` atomically without
 *   altering login/OAuth/tier/custom-domain settings or rewriting HOSTS/registries.
 */
export async function backfillSharedByokKey(
  ctx: OpsCtx,
  id: string,
): Promise<{ status: "already_present" | "backfilled" }> {
  const b = bindings(ctx);
  const { data, row } = await workspace(ctx.env, id, "manage");
  if (row.state !== "active" || row.topology !== "shared")
    throw new StepRefusal(
      "invalid_state",
      "install is not an active shared workspace",
    );
  if (isolatedVars(data.tenant.vars))
    throw new StepRefusal("invalid_state", "install is a test-hooks fixture");
  if (row.vars !== data.settings)
    throw new StepRefusal("invalid_state", "shared workspace settings drift");
  if (data.tenant.vars.BYOK_ENCRYPTION_KEY) {
    return { status: "already_present" };
  }
  if (BYOK_ROTATION_KEYS.some((k) => Boolean(data.tenant.vars[k]))) {
    throw new StepRefusal("invalid_state", "byok_rotation_without_key");
  }
  await assertNoActiveSharedByokCredentials(b.SHARED_CONTROL, id);
  const next: SealedWorkspace = {
    tenant: {
      installId: id,
      vars: { ...data.tenant.vars, BYOK_ENCRYPTION_KEY: newSecret() },
    },
    broker: data.broker,
    settings: data.settings,
  };
  await ownedHosts(ctx, next.tenant);
  const sealed = await seal(ctx.env, next);
  const now = ctx.io.now();
  const db = ctx.env.PLATFORM_DB;
  const result = await db.batch([
    db
      .prepare(
        `UPDATE shared_workspaces
         SET sealed = ?1
         WHERE install_id = ?2 AND sealed = ?3
           AND EXISTS (
             SELECT 1 FROM installs
             WHERE id = ?2 AND topology = 'shared' AND state = 'active' AND vars = ?4
           )`,
      )
      .bind(sealed, id, row.sealed, row.vars),
    db
      .prepare(
        `UPDATE installs
         SET updated_at = ?1, row_version = row_version + 1
         WHERE id = ?2 AND topology = 'shared' AND state = 'active' AND vars = ?3
           AND EXISTS (
             SELECT 1 FROM shared_workspaces
             WHERE install_id = ?2 AND sealed = ?4
           )`,
      )
      .bind(now, id, row.vars, sealed),
  ]);
  if (result[0]?.meta.changes !== 1 || result[1]?.meta.changes !== 1) {
    throw new StepRefusal("invalid_state", "concurrent workspace mutation");
  }
  return { status: "backfilled" };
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
  // Preserve BYOK encryption key and any active rotation vars across edits;
  // render() backfills BYOK_ENCRYPTION_KEY for older workspaces lacking one,
  // but only after proving no active ai_byok_credentials rows exist.
  for (const key of ["BYOK_ENCRYPTION_KEY", ...BYOK_ROTATION_KEYS]) {
    if (data.tenant.vars[key]) identity[key] = data.tenant.vars[key];
  }
  const b = bindings(ctx);
  if (!identity.BYOK_ENCRYPTION_KEY) {
    if (BYOK_ROTATION_KEYS.some((k) => Boolean(identity[k]))) {
      throw new StepRefusal("invalid_state", "byok_rotation_without_key");
    }
    await assertNoActiveSharedByokCredentials(b.SHARED_CONTROL, id);
  }
  const slug = row.slug;
  const vars = await render(ctx, slug, settings, identity);
  const next = {
    tenant: { installId: id, vars },
    broker: data.broker,
    settings: canonicalJson(settings),
  };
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
  const activeOtherJob = await db
    .prepare(
      "SELECT id FROM jobs WHERE install_id = ?1 AND status IN ('queued', 'running') AND kind != 'purge' LIMIT 1",
    )
    .bind(id)
    .first<{ id: string }>();
  if (activeOtherJob) return false;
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
  const claim = await getCustomDomainClaim(db, id);
  const customCleanups: {
    host: string;
    removeTurnstile: boolean;
    ownedCfHostnameId: string | null;
  }[] = [];
  if (claim && isCustomAppHost(claim.host, target)) {
    const attachingOnly =
      claim.state === "attaching" && row.app_host === defaultAppHost;
    customCleanups.push({
      host: claim.host,
      removeTurnstile: !attachingOnly,
      ownedCfHostnameId: claim.cf_hostname_id,
    });
  }
  if (
    row.app_host !== defaultAppHost &&
    isCustomAppHost(row.app_host, target) &&
    !customCleanups.some((c) => c.host === row.app_host)
  ) {
    customCleanups.push({
      host: row.app_host,
      removeTurnstile: true,
      ownedCfHostnameId: null,
    });
  }
  if (claim && (claim.state === "binding" || claim.state === "active")) {
    await db
      .prepare(
        "UPDATE custom_domain_claims SET state = 'unbinding', updated_at = ?1 WHERE install_id = ?2 AND state IN ('binding', 'active')",
      )
      .bind(ctx.io.now(), id)
      .run();
  }
  const boundCustomHosts = customCleanups
    .filter((c) => c.removeTurnstile)
    .map((c) => c.host);
  const purgeHosts = new Set([
    ...owned.results.map((r) => r.host),
    ...boundCustomHosts,
    row.app_host,
    row.content_host,
    defaultAppHost,
  ]);
  for (const host of purgeHosts) {
    if (parseHostsValue(await b.HOSTS.get(host))?.installId === id)
      await b.HOSTS.delete(host);
    if (boundCustomHosts.includes(host) && (await b.HOSTS.get(host)) !== null) {
      throw new Error("stale custom domain host still present in HOSTS KV");
    }
  }
  for (const item of customCleanups) {
    await cleanupCustomDomainExternal(ctx, target, item.host, {
      removeTurnstile: item.removeTurnstile,
      ownedCfHostnameId: item.ownedCfHostnameId,
    });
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
    db.prepare("DELETE FROM custom_domain_claims WHERE install_id=?").bind(id),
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

// Durable external cleanup on unbind or workspace purge:
// 1. When `removeTurnstile` is true (never for pre-DNS `'attaching'` claims),
//    remove `customHost` from the serialized Turnstile widget domains (with
//    readback verification).
// 2. Delete ONLY the exact owned CF Custom Hostname (`ownedCfHostnameId`),
//    treating 404 as already gone and verifying that exact ID is absent on
//    readback — NEVER deleting an unrelated or replacement CF Custom Hostname
//    with a different ID. When `ownedCfHostnameId` is null (e.g. interrupted
//    pre-create), succeed only if no live CF record exists and fail closed on
//    any live record (ambiguous ownership).
async function cleanupCustomDomainExternal(
  ctx: OpsCtx,
  env: "staging" | "prod",
  customHost: string,
  opts: {
    removeTurnstile: boolean;
    ownedCfHostnameId: string | null;
  },
): Promise<void> {
  if (opts.removeTurnstile) {
    await ensureTurnstileDomain(
      { db: ctx.env.PLATFORM_DB, io: ctx.io, cf: () => cfFor(ctx) },
      env,
      customHost,
      "remove",
    );
  }
  const cf = await cfFor(ctx);
  const appZone = HOSTED_DOMAINS[env].app;
  const zoneId = await cf.zoneIdByName(appZone);
  if (!zoneId) {
    throw new Error("app zone not found for custom domain cleanup");
  }
  if (opts.ownedCfHostnameId === null) {
    const hits = (
      await cf.listCustomHostnamesByName(zoneId, customHost)
    ).filter((h) => h.hostname.toLowerCase() === customHost);
    if (hits.length === 0) {
      return;
    }
    throw new StepRefusal(
      "invalid_state",
      `ambiguous CF Custom Hostname ownership for ${customHost}: live record(s) ${hits.map((h) => h.id).join(",")} exist with no recorded cf_hostname_id; refusing to auto-delete`,
    );
  }
  await cf.deleteCustomHostname(zoneId, opts.ownedCfHostnameId);
  const remaining = (
    await cf.listCustomHostnamesByName(zoneId, customHost)
  ).filter(
    (h) =>
      h.hostname.toLowerCase() === customHost &&
      h.id === opts.ownedCfHostnameId,
  );
  if (remaining.length > 0) {
    throw new Error("CF Custom Hostname still present after delete");
  }
}
