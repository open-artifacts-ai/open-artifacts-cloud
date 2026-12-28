// Upload metadata for one user Worker, in Cloudflare's multipart upload format.
// Format: https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/
// Bindings: https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/bindings/
// The same metadata works for `/workers/scripts/{name}` (account) and the
// dispatch-namespace endpoint; only the target URL differs (not decided here).
import type { Template } from "@oa/bundle";
import { normalizeVar, parseTier, TIER_FEATURES, TUNABLES } from "@oa/shared";
import { assertOwnResource, isInstallId, names } from "./names.js";
import type { InstallId } from "./types.js";

// Moved to the public @oa/bundle (#1056); re-exported for provision's callers.
export { parseTemplate, stripJsonc, type Template } from "@oa/bundle";

/** Template entries hosted does not upload as bindings, each with a reason. */
export const TEMPLATE_BINDINGS_EXCLUDED: Record<string, string> = {
  routes: "custom domains are attached separately by the provisioner",
  triggers: "crons run from the central scheduler, not per install",
  workers_dev:
    "set by the provisioner via the script subdomain API {enabled:false, previews_enabled:false}",
  preview_urls:
    "set by the provisioner via the script subdomain API {enabled:false, previews_enabled:false}",
  define:
    "build-time constants (the test-hooks guard, false), folded into the bundle by buildBundle; not a binding",
  ANALYTICS_TOKEN: "an account analytics token would expose every install",
  ACCESS_TEAM_DOMAIN: "hosted signs in directly, without Access (P2)",
  ACCESS_CLIENT_ID: "hosted signs in directly, without Access (P2)",
  ACCESS_CLIENT_SECRET: "hosted signs in directly, without Access (P2)",
  CF_ACCOUNT_ID: "only feeds the Usage page, which is off in hosted",
  OAUTH_KV_ID: "only feeds the Usage page, which is off in hosted",
  // Recall by meaning (public #3857, v0.334.0): optional in the template; the
  // server falls back to keyword search without them, which public proves in
  // apps/server/test/minimal-env.test.ts. Hosted does not turn it on: a per-install Vectorize
  // index and Workers AI cost are Leo's later call (cloud#744).
  ai: "recall by meaning stays off on hosted (cloud#744): hosted keeps keyword search; no Workers AI binding, so nothing new is provisioned or billed",
  vectorize:
    "recall by meaning stays off on hosted (cloud#744): hosted keeps keyword search; no per-install Vectorize index is created, bound or billed",
};

/**
 * Body for POST /accounts/{id}/workers/scripts/{name}/subdomain, which Task 4
 * must call on every create and upgrade (workers.dev and preview URLs default
 * to enabled otherwise). Fields:
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/subdomain/
 */
export function scriptSubdomainSettings(): {
  enabled: false;
  previews_enabled: false;
} {
  return { enabled: false, previews_enabled: false };
}

/** Hosted-only names this module adds beyond the template. */
export const HOSTED_ADDED = [
  "HOSTED",
  "INSTALL_ID",
  "FEATURES",
  "TIER",
  "EMAIL_DAILY_CAP",
  "CODE_EMAILS_PER_DAY",
  "AUTH_PROVIDERS",
  "AUTH_DOMAINS",
  "AUTH_DOMAIN_JOIN",
  "AUTH_DOMAIN_JOIN_SOURCE",
  "AUTH_BROKER_URL",
  "DIRECTORY_BROKER_URL",
  "GOOGLE_CLIENT_ID",
  "MICROSOFT_CLIENT_ID",
  "GITHUB_CLIENT_ID",
  "APPLE_CLIENT_ID",
  "NIGHTLY_PUBKEY",
  "TEST_HOOKS",
  "TEST_HOOK_KEY",
  "TEST_DOMAIN",
  "SESSION_SECRET",
  "CONTENT_SIGNING_KEY",
  "INSTALL_OPTOUT_KEY",
  "BYOK_ENCRYPTION_KEY",
] as const;

/** Secrets every install has (TEST_HOOK_KEY is added for test installs). */
export const KNOWN_SECRETS = ["SESSION_SECRET", "CONTENT_SIGNING_KEY"] as const;

const posInt = (v: string) =>
  /^[1-9]\d{0,8}$/.test(v) ? undefined : "expected a positive integer";
const list = (re: RegExp) => (v: string) =>
  v.split(",").every((x) => re.test(x.trim()))
    ? undefined
    : "expected a comma-separated list";
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** Hosted vars a caller may pass; the setup tunables are allowed too. */
export const HOSTED_VARS: Record<string, (v: string) => string | undefined> = {
  INSTALL_ID: (v) => (isInstallId(v) ? undefined : "bad install id"),
  FEATURES: list(/^[a-z][a-z0-9_]*$/),
  // The hosted billing tier: FEATURES is derived from it (TIER_FEATURES), so
  // the two are never passed together (userWorkerMetadata refuses).
  TIER: (v) =>
    parseTier(v) === v ? undefined : 'expected "trial", "team" or "business"',
  EMAIL_DAILY_CAP: posInt,
  CODE_EMAILS_PER_DAY: posInt,
  AUTH_PROVIDERS: list(/^[a-z][a-z0-9_-]*$/),
  AUTH_DOMAINS: list(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i),
  // Hosted AUTH_DOMAINS isn't verified as owned, so a hosted install admits by
  // domain only when its owner proved the domain (#2520): `member` needs the
  // platform-only marker AUTH_DOMAIN_JOIN_SOURCE=owner and exactly one domain
  // (checked with the other vars in userWorkerMetadata). Otherwise "invite".
  AUTH_DOMAIN_JOIN: (v) =>
    v === "invite" || v === "member"
      ? undefined
      : 'expected "invite" or "member"',
  AUTH_DOMAIN_JOIN_SOURCE: (v) =>
    v === "owner" ? undefined : 'expected "owner"',
  // The OAuth store (#1008): set by the provisioner's update job, on the
  // install's vars, so upgrades and rollbacks keep it.
  OAUTH_STORE: (v) =>
    v === "kv" || v === "dual" || v === "d1"
      ? undefined
      : 'expected "kv", "dual" or "d1"',
  // Hosted: only the env's broker sign-in client (wfp.ts brokerVars checks
  // the exact value). Public; GOOGLE_CLIENT_SECRET is never a hosted var.
  GOOGLE_CLIENT_ID: (v) =>
    /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(v)
      ? undefined
      : "expected a Google OAuth client id",
  // Public brokered sign-in client ids (open-artifacts#3087); secrets live
  // strictly on oa-<p>-auth-broker.
  MICROSOFT_CLIENT_ID: (v) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
      ? undefined
      : "expected a Microsoft Entra ID application GUID",
  GITHUB_CLIENT_ID: (v) =>
    /^[A-Za-z0-9._-]{1,128}$/.test(v)
      ? undefined
      : "expected a GitHub OAuth client id",
  APPLE_CLIENT_ID: (v) =>
    /^[a-z0-9][a-z0-9.-]{1,127}$/i.test(v)
      ? undefined
      : "expected an Apple Services ID",
  AUTH_BROKER_URL: (v) =>
    /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/\S*)?$/i.test(v)
      ? undefined
      : "expected an https URL",
  // Hosted: the env's directory broker (wfp.ts brokerVars checks the exact
  // value). The server's directory transport needs it on HOSTED=1.
  DIRECTORY_BROKER_URL: (v) =>
    /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/\S*)?$/i.test(v)
      ? undefined
      : "expected an https URL",
  EMAIL_FROM: (v) => (EMAIL_RE.test(v) ? undefined : "expected an email"),
  // open-artifacts#2641: opens doc creation. Staging only; userWorkerMetadata
  // refuses it on prod before any other check.
  DOCS_PREVIEW: (v) => (v === "1" ? undefined : 'expected "1"'),
  // Test-hook installs only (checked in userWorkerMetadata): hooks act only
  // on emails @TEST_DOMAIN.
  TEST_DOMAIN: (v) =>
    HOST_RE.test(v) ? undefined : "expected a lowercase hostname",
  // "on" or "off" only; the server enables domain codes only when its other
  // conditions hold too, which create checks (see wfp.ts) before any call.
  EMAIL_CODE_DOMAIN: (v) =>
    v === "on" || v === "off" ? undefined : 'expected "on" or "off"',
  NIGHTLY_PUBKEY: (v) =>
    /^[A-Za-z0-9_-]{43}$/.test(v) &&
    Buffer.from(v, "base64url").toString("base64url") === v
      ? undefined
      : "expected base64url of exactly 32 bytes",
};

/**
 * Why a caller var is refused (unknown name, or a value its check rejects),
 * or undefined: the allowlist userWorkerMetadata applies, for callers (the
 * oa:hosted CLI) that refuse before any call.
 */
export function hostedVarProblem(k: string, v: string): string | undefined {
  const check = Object.hasOwn(HOSTED_VARS, k)
    ? HOSTED_VARS[k]
    : Object.hasOwn(TUNABLES, k)
      ? (x: string) => (x === "" ? undefined : TUNABLES[k]?.check(x))
      : undefined;
  if (!check) return `unknown var ${JSON.stringify(k)}`;
  const why = check(v);
  return why ? `invalid var ${k}: ${why}` : undefined;
}

/** Both hosted runtimes enforce the same allowlist and owner-only join rule. */
export function validateHostedVars(
  vars: Readonly<Record<string, string>>,
): boolean {
  // vars: allowlist first
  for (const [k, v] of Object.entries(vars)) {
    const why = hostedVarProblem(k, v);
    if (why) throw new Error(why);
  }
  // #2520: `member` only with the owner's marker and one domain, and the
  // marker only with `member`: an operator-typed domain never auto-joins.
  const member = vars.AUTH_DOMAIN_JOIN === "member";
  if (member !== (vars.AUTH_DOMAIN_JOIN_SOURCE === "owner"))
    throw new Error(
      'AUTH_DOMAIN_JOIN must be "invite" unless the owner\'s change set "member" with AUTH_DOMAIN_JOIN_SOURCE "owner" (#2520)',
    );
  if (
    member &&
    (vars.AUTH_DOMAINS ?? "").split(",").filter(Boolean).length !== 1
  )
    throw new Error(
      'AUTH_DOMAIN_JOIN "member" needs exactly one domain (#2520)',
    );
  return member;
}

const PASSTHROUGH = [
  "TIER",
  "GOOGLE_CLIENT_ID",
  "MICROSOFT_CLIENT_ID",
  "GITHUB_CLIENT_ID",
  "APPLE_CLIENT_ID",
  "EMAIL_DAILY_CAP",
  "CODE_EMAILS_PER_DAY",
  "AUTH_PROVIDERS",
  "AUTH_DOMAINS",
  "AUTH_BROKER_URL",
  "DIRECTORY_BROKER_URL",
  "NIGHTLY_PUBKEY",
  "OAUTH_STORE",
  "DOCS_PREVIEW",
];

export type Vars = Record<string, string>;

const providersOf = (v: Vars): string[] =>
  (v.AUTH_PROVIDERS ?? "").split(",").map((p) => p.trim());

/** True when google is in next's AUTH_PROVIDERS and was not in prev's. */
export function googleNewlyEnabled(prev: Vars, next: Vars): boolean {
  return (
    providersOf(next).includes("google") &&
    !providersOf(prev).includes("google")
  );
}

/**
 * Turning google on later must end every session minted before (domain-code
 * sessions included). Task 5's var-change path runs this against the install's
 * D1 whenever googleNewlyEnabled(prev, next) holds.
 */
export function epochBumpSql(): string {
  return "UPDATE users SET session_epoch = session_epoch + 1";
}

export type Binding = { type: string; name: string; [k: string]: unknown };

export interface UploadMetadata {
  main_module: string;
  compatibility_date: string;
  compatibility_flags: string[];
  bindings: Binding[];
  observability: {
    enabled: true;
    logs: { enabled: true; invocation_logs: false; head_sampling_rate: 1 };
  };
  tags: string[];
  assets: {
    jwt?: string;
    config: Record<string, unknown>;
  };
  keep_assets?: true;
  migrations?: {
    old_tag?: string;
    new_tag: string;
    steps: Record<string, unknown>[];
  };
  keep_bindings?: string[];
}

export interface InstallMetaInput {
  id: InstallId;
  appHost: string;
  contentHost: string;
  ownerEmail: string;
  vars: Record<string, string>;
  testHooks: boolean;
}

export interface ResourceMetaInput {
  d1Id: string;
  /**
   * The install's OAuth KV namespace, or null for one with none: born on d1
   * or past its namespace removal (#1008). Null renders no kv_namespace
   * binding, so OAUTH_KV is unbound and the server serves d1.
   */
  kvId: string | null;
  version: string;
  /** 1_000_000 x envIndex + 8 x seq; envIndex 1 (staging) or 2 (prod). */
  rlNs: number;
  /**
   * Must be the live script's migration_tag (read from script settings), not a
   * saved value; null only for a script that does not exist yet.
   */
  doMigrationTag: string | null;
  /** The environment, separate from the script target. */
  env: "staging" | "prod";
  /** Where the script lives; does not change the metadata. */
  target: "account" | "namespace";
  /** create needs every secret; update sends only the missing ones. */
  mode: "create" | "update";
  secrets?: Record<string, string>;
  mainModule: string;
  /** Exactly one of assetsJwt (assets were uploaded) and keepAssets. */
  assetsJwt?: string;
  keepAssets?: boolean;
  /**
   * Optional Durable Object class names whose durable_object_namespace
   * bindings are omitted from this upload (Step A of automated two-step DO
   * upload, so newly migrated classes ship unbound before Step B binds them).
   */
  omitDoClasses?: readonly string[];
  /** The release's server template (verified against the signed record). */
  template: Template;
  /**
   * Staging only (#1299 part 6): exact slugs of installs that get the `bus`
   * feature on top of what their tier grants. Never read when env is prod.
   */
  busSlugs?: readonly string[];
  fixtureBus?: { installId: string; appHost: string };
  /**
   * Staging only (open-artifacts#2325): every install gets `bus`, not just the
   * named slugs, except red-line fixtures (slugs starting `rl-`; named slugs
   * still get it). Never read when env is prod.
   */
  busAll?: boolean;
  /**
   * Prod only (open-artifacts#2325): every install gets `bus`, except red-line
   * fixtures (slugs starting `rl-`, such as `rl-p-*`). Never read when
   * env is staging; the staging flags are never read when env is prod.
   */
  busAllProd?: boolean;
}

/** One install slug as STAGING_BUS_SLUGS lists it: lowercase, no "--". */
const BUS_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const busSlugOk = (s: string) => BUS_SLUG_RE.test(s) && !s.includes("--");

/**
 * STAGING_BUS_SLUGS: a comma list of exact slugs. Strict, no trimming or case
 * folding: an entry that is not a plain slug (space, empty, uppercase, "*",
 * a dot) is dropped, so it can never match anything.
 */
export function parseBusSlugs(raw: string | undefined): string[] {
  return (raw ?? "").split(",").filter(busSlugOk);
}

/**
 * Link-only OAuth/OIDC sign-in providers routed through the hosted auth broker
 * (open-artifacts#3087). Kept in exact alignment with apps/server/src/auth/config.ts
 * and apps/server/src/auth/provider-sessions.ts.
 */
export const BROKER_SIGNIN_PROVIDERS = [
  "github",
  "microsoft",
  "apple",
] as const;
export type BrokerSignInProvider = (typeof BROKER_SIGNIN_PROVIDERS)[number];
const BROKER_SIGNIN_PROVIDER_SET: ReadonlySet<string> = new Set(
  BROKER_SIGNIN_PROVIDERS,
);

/**
 * BROKER_AUTH_PROVIDERS: a comma list of brokered link-only sign-in providers
 * whose credentials are configured on oa-<p>-auth-broker for this env. Strict,
 * fail-closed, no trimming or case folding: unset, empty, or malformed entries
 * are dropped so tenant sign-in pages never show buttons for unconfigured
 * providers.
 */
export function parseBrokerAuthProviders(
  raw: string | undefined,
): BrokerSignInProvider[] {
  const seen = new Set<BrokerSignInProvider>();
  for (const entry of (raw ?? "").split(",")) {
    if (BROKER_SIGNIN_PROVIDER_SET.has(entry)) {
      seen.add(entry as BrokerSignInProvider);
    }
  }
  return [...seen];
}

/**
 * Merges the env's broker-configured link-only providers into a tenant's
 * rendered AUTH_PROVIDERS, failing closed per-provider:
 * - any link-only provider (github, microsoft, apple) NOT in `enabled` is
 *   stripped, so unconfigured broker providers never surface on tenant sign-in
 *   pages or emit auth_config_problems warnings;
 * - when `enabled` is non-empty and the install already has a primary provider
 *   (google or email), each enabled provider is appended in order without
 *   duplicates.
 */
export function applyBrokerAuthProviders(
  authProviders: string | undefined,
  enabled: readonly BrokerSignInProvider[],
): string | undefined {
  if (authProviders === undefined) return undefined;
  const enabledSet: ReadonlySet<string> = new Set(enabled);
  const tokens = authProviders
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (BROKER_SIGNIN_PROVIDER_SET.has(token) && !enabledSet.has(token)) {
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      kept.push(token);
    }
  }
  const hasPrimary = seen.has("google") || seen.has("email");
  if (hasPrimary) {
    for (const provider of enabled) {
      if (!seen.has(provider)) {
        seen.add(provider);
        kept.push(provider);
      }
    }
  }
  return kept.join(",");
}

const ASSET_CONFIG_KEYS = [
  "not_found_handling",
  "run_worker_first",
  "html_handling",
];

/** Durable Object migration steps that lose or move data: never sent. */
export const DO_MIGRATION_REFUSED = [
  "deleted_classes",
  "renamed_classes",
  "transferred_classes",
  "deleted_sqlite_classes",
] as const;
/** The only step keys a hosted upload sends (besides tag). */
export const DO_MIGRATION_ALLOWED = ["new_sqlite_classes", "new_classes"];

/** Refuses any template migration step that is not purely additive. */
export function assertSafeMigrations(template: Template): void {
  durableObjectIntroductions(template);
}

/** Project the allowed steps by class, including unbound bridge classes. */
export function durableObjectIntroductions(template: Template) {
  const classes: Record<string, { tag: string; storage: "kv" | "sqlite" }> =
    Object.create(null);
  const tags = new Set<string>();
  const all = template.migrations ?? [];
  if (!Array.isArray(all))
    throw new Error("template migrations must be an array");
  for (const m of all as Record<string, unknown>[]) {
    if (!m || typeof m !== "object" || typeof m.tag !== "string" || !m.tag)
      throw new Error("every Durable Object migration step needs a tag");
    if (tags.has(m.tag))
      throw new Error("duplicate Durable Object migration tag");
    tags.add(m.tag);
    let introduced = false;
    for (const k of Object.keys(m)) {
      if (k === "tag") continue;
      if ((DO_MIGRATION_REFUSED as readonly string[]).includes(k))
        throw new Error(
          `Durable Object migration ${m.tag} has ${k}; hosted only applies new_sqlite_classes and new_classes`,
        );
      if (!DO_MIGRATION_ALLOWED.includes(k))
        throw new Error(
          `Durable Object migration ${m.tag} has unknown key ${JSON.stringify(k)}`,
        );
      const names = m[k];
      if (!Array.isArray(names) || !names.length)
        throw new Error("expected a non-empty array of Durable Object classes");
      for (const name of names) {
        if (typeof name !== "string" || !name || Object.hasOwn(classes, name))
          throw new Error(
            "invalid or duplicate Durable Object class introduction",
          );
        classes[name] = {
          tag: m.tag,
          storage: k === "new_sqlite_classes" ? "sqlite" : "kv",
        };
        introduced = true;
      }
    }
    if (!introduced) throw new Error("missing Durable Object class step");
  }
  return classes;
}

/**
 * Durable Object classes introduced by `template`'s migrations after `live`
 * (via `new_classes` or `new_sqlite_classes`) that are also bound in
 * `template.durable_objects.bindings`. Throws if a non-null `live` tag is
 * absent from `template.migrations` (forward-fix only).
 */
export function newlyBoundDoClasses(
  template: Template,
  live: string | null,
): string[] {
  const all = (template.migrations ?? []) as Record<string, unknown>[];
  const at = live === null ? -1 : all.findIndex((m) => m.tag === live);
  if (live !== null && at < 0)
    throw new Error(
      `the live Durable Object migration tag ${live} is not in this release; forward-fix only`,
    );
  const added = all
    .slice(at + 1)
    .flatMap((m) => [
      ...((m.new_classes ?? []) as string[]),
      ...((m.new_sqlite_classes ?? []) as string[]),
    ]);
  const bound = new Set(
    (
      (template.durable_objects?.bindings ?? []) as { class_name: string }[]
    ).map((b) => b.class_name),
  );
  return added.filter((c) => bound.has(c));
}

function migrationsFor(
  template: Template,
  current: string | null,
): UploadMetadata["migrations"] {
  assertSafeMigrations(template);
  const all = (template.migrations ?? []) as {
    tag: string;
    [k: string]: unknown;
  }[];
  if (all.length === 0) return undefined;
  const latest = (all[all.length - 1] as { tag: string }).tag;
  const stepOf = ({ tag: _t, ...rest }: { tag: string }) => rest;
  if (current === null) {
    return { new_tag: latest, steps: all.map(stepOf) };
  }
  const idx = all.findIndex((m) => m.tag === current);
  if (idx < 0)
    throw new Error(`unknown Durable Object migration tag: ${current}`);
  if (idx === all.length - 1) return undefined;
  return {
    old_tag: current,
    new_tag: latest,
    steps: all.slice(idx + 1).map(stepOf),
  };
}

function checkInputs(i: InstallMetaInput, r: ResourceMetaInput): void {
  if (!isInstallId(i.id)) throw new Error("invalid install id");
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      r.d1Id,
    )
  )
    throw new Error("d1Id must be a UUID");
  if (r.kvId !== null && !/^[0-9a-f]{32}$/.test(r.kvId))
    throw new Error("kvId must be 32 hex characters or null");
  for (const [k, v] of [
    ["appHost", i.appHost],
    ["contentHost", i.contentHost],
  ] as const)
    if (!HOST_RE.test(v)) throw new Error(`${k} must be a lowercase hostname`);
  if (!EMAIL_RE.test(i.ownerEmail)) throw new Error("invalid ownerEmail");
  if (
    !Number.isInteger(r.rlNs) ||
    r.rlNs < 1_000_000 ||
    r.rlNs >= 3_000_000 ||
    r.rlNs % 8 !== 0
  )
    throw new Error(
      "rlNs must be an integer multiple of 8 from 1000000 to below 3000000",
    );
  if ((r.assetsJwt !== undefined) === (r.keepAssets === true))
    throw new Error("exactly one of assetsJwt and keepAssets is required");
  if (i.testHooks && r.env === "prod")
    throw new Error("test hooks are not allowed in prod");
}

export function userWorkerMetadata(
  i: InstallMetaInput,
  r: ResourceMetaInput,
): UploadMetadata {
  checkInputs(i, r);
  // F5: no fallback to the checkout's template; the caller passes the release's.
  if (!r.template || typeof r.template !== "object")
    throw new Error("userWorkerMetadata needs the release template");
  const t = r.template;
  const n = names(i.id, r.env);
  for (const v of [n.script, n.d1, n.r2, n.kv]) assertOwnResource(v, r.env);
  for (const k of ["d1_databases", "r2_buckets", "kv_namespaces"])
    if ((t[k] ?? []).length > 1)
      throw new Error(
        `template has more than one ${k} entry; hosted provisions one`,
      );

  // EMAIL_FROM is the env's one sender, noreply@mail.<app-domain>, for every
  // install: Email Sending onboards each (sub)domain by hand and allows 30
  // per zone. The server names each install in the From display name.
  const emailFrom = `noreply@mail.${i.appHost.slice(i.appHost.indexOf(".") + 1)}`;

  // open-artifacts#2641: DOCS_PREVIEW is staging only, whatever the value.
  if (i.vars.DOCS_PREVIEW !== undefined && r.env === "prod")
    throw new Error("DOCS_PREVIEW is staging only; prod refuses it");
  const member = validateHostedVars(i.vars);
  if (i.vars.TEST_DOMAIN !== undefined && (!i.testHooks || r.env === "prod"))
    throw new Error(
      "TEST_DOMAIN is only allowed on test-hook installs outside prod",
    );
  if (i.vars.INSTALL_ID !== undefined && i.vars.INSTALL_ID !== i.id)
    throw new Error("INSTALL_ID must equal the install id");
  if (i.vars.EMAIL_FROM !== undefined && i.vars.EMAIL_FROM !== emailFrom)
    throw new Error(`EMAIL_FROM must be ${emailFrom}`);

  // A tier sets the features (the single source: a caller can't widen past
  // it), on every install, test installs included: a test install behaves
  // exactly like the tier it reports. Without TIER, the explicit FEATURES.
  const tier = parseTier(i.vars.TIER);
  if (tier && i.vars.FEATURES !== undefined)
    throw new Error(
      "FEATURES is derived from TIER: pass one or the other, never both",
    );
  // #1299 part 6: `bus` for a named staging install, never anywhere else. The
  // env check is here, in code, not only in the provisioner's config.
  const slug = i.appHost.split(".")[0] ?? "";
  const bus =
    (r.env === "staging" &&
      ((r.busAll === true && !slug.startsWith("rl-")) ||
        (i.testHooks &&
          /^rl-(?:busa|busb|agents)-g[1-9]\d*\.open-artifacts-staging\.app$/.test(
            i.appHost,
          ) &&
          r.fixtureBus?.installId === i.id &&
          r.fixtureBus.appHost === i.appHost) ||
        (busSlugOk(slug) && (r.busSlugs ?? []).includes(slug)))) ||
    (r.env === "prod" && r.busAllProd === true && !slug.startsWith("rl-"));
  // open-artifacts#3910: page chat is on for staging and test-hook installs;
  // prod non-test installs omit it and refuse caller injection via FEATURES.
  const pageChat = i.testHooks || r.env === "staging";
  const baseFeatures = (
    tier ? TIER_FEATURES[tier].join(",") : (i.vars.FEATURES ?? "")
  )
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (!pageChat && baseFeatures.includes("page_chat"))
    throw new Error("page_chat is staging only; prod refuses it");
  const features = [
    ...new Set(
      baseFeatures
        // Hosted M1 is the spaces product (Manager ruling 2026-10-26): always on.
        .concat(
          "spaces",
          "usage_off",
          ...(pageChat ? ["page_chat"] : []),
          ...(bus ? ["bus"] : []),
        ),
    ),
  ].join(",");

  const fill: Record<string, string> = {
    WORKER_NAME: n.script,
    APP_HOST: i.appHost,
    CONTENT_HOST: i.contentHost,
    OWNER_EMAIL: i.ownerEmail,
    D1_NAME: n.d1,
    D1_ID: r.d1Id,
    R2_BUCKET: n.r2,
    // Absent with no namespace: a template placeholder for it is unfilled.
    ...(r.kvId === null ? {} : { KV_ID: r.kvId }),
    EMAIL_FROM: emailFrom,
  };
  const render = (s: string, where: string) => {
    const out = s.replace(/\{\{(\w+)\}\}/g, (m, k: string) =>
      Object.hasOwn(fill, k) ? (fill[k] as string) : m,
    );
    if (out.includes("{{"))
      throw new Error(`unfilled template placeholder in ${where}: ${out}`);
    return out;
  };

  const plain: Record<string, string> = {};
  for (const [k, v] of Object.entries(
    (t.vars ?? {}) as Record<string, string>,
  )) {
    if (Object.hasOwn(TEMPLATE_BINDINGS_EXCLUDED, k)) continue;
    plain[k] = render(v, `var ${k}`);
  }
  // Every resource name the template emits, rendered, must be this env's own.
  assertOwnResource(plain.WORKER_NAME ?? n.script, r.env);
  for (const [k, field, key] of [
    ["d1_databases", "database_name", "d1"],
    ["r2_buckets", "bucket_name", "r2"],
    ["kv_namespaces", "title", "kv"],
  ] as const)
    for (const e of (t[k] ?? []) as Record<string, string>[])
      assertOwnResource(
        e[field] === undefined ? n[key] : render(e[field], `${k}.${field}`),
        r.env,
      );
  Object.assign(plain, {
    PLAN: "paid",
    ENVIRONMENT: "production",
    HOSTED: "1",
    INSTALL_ID: i.id,
    FEATURES: features,
    AUTH_DOMAIN_JOIN: "invite",
  });
  for (const k of PASSTHROUGH) {
    const v = i.vars[k];
    if (v !== undefined) plain[k] = v;
  }
  // #2520: the owner's own domain join, with the marker the server reads.
  if (member) {
    plain.AUTH_DOMAIN_JOIN = "member";
    plain.AUTH_DOMAIN_JOIN_SOURCE = "owner";
  }
  // "off" is the same as absent: nothing is uploaded.
  if (i.vars.EMAIL_CODE_DOMAIN === "on") plain.EMAIL_CODE_DOMAIN = "on";
  for (const k of Object.keys(TUNABLES)) {
    const v = i.vars[k];
    if (v !== undefined) plain[k] = normalizeVar(k, v);
  }
  if (i.testHooks) plain.TEST_HOOKS = "1";
  if (i.testHooks && i.vars.TEST_DOMAIN !== undefined)
    plain.TEST_DOMAIN = i.vars.TEST_DOMAIN;

  const bindings: Binding[] = Object.entries(plain).map(([name, text]) => ({
    type: "plain_text",
    name,
    text,
  }));

  // TODO(Task 1 spike): confirm the API accepts type "browser" (as wrangler
  // sends) rather than the docs page's "browser_rendering" for account and
  // dispatch scripts.
  if (t.browser) bindings.push({ type: "browser", name: t.browser.binding });
  for (const e of (t.send_email ?? []) as { name: string }[])
    bindings.push({ type: "send_email", name: e.name });
  if (t.assets) bindings.push({ type: "assets", name: t.assets.binding });
  for (const e of (t.d1_databases ?? []) as { binding: string }[])
    bindings.push({ type: "d1", name: e.binding, id: r.d1Id });
  for (const e of (t.r2_buckets ?? []) as { binding: string }[])
    bindings.push({ type: "r2_bucket", name: e.binding, bucket_name: n.r2 });
  // No namespace (born on d1, or removed): no binding at all.
  if (r.kvId !== null)
    for (const e of (t.kv_namespaces ?? []) as { binding: string }[])
      bindings.push({
        type: "kv_namespace",
        name: e.binding,
        namespace_id: r.kvId,
      });
  const omitDo = new Set(r.omitDoClasses ?? []);
  for (const e of (t.durable_objects?.bindings ?? []) as {
    name: string;
    class_name: string;
  }[])
    if (!omitDo.has(e.class_name))
      bindings.push({
        type: "durable_object_namespace",
        name: e.name,
        class_name: e.class_name,
      });

  const rls = (t.ratelimits ?? []) as {
    name: string;
    namespace_id: string;
    simple: { limit: number; period: number };
  }[];
  if (rls.length > 8)
    throw new Error("template has more than 8 ratelimits; rlNs stride is 8");
  for (const e of rls)
    if (Number(e.namespace_id) >= 1_000_000)
      throw new Error(
        `template ratelimit id ${e.namespace_id} must be < 1000000`,
      );
  rls.forEach((e, k) => {
    bindings.push({
      type: "ratelimit",
      name: e.name,
      namespace_id: String(r.rlNs + k),
      simple: e.simple,
    });
  });

  const known: string[] = [
    ...KNOWN_SECRETS,
    ...(i.testHooks ? ["TEST_HOOK_KEY"] : []),
  ];
  const given = r.secrets ?? {};
  for (const k of Object.keys(given))
    if (!known.includes(k))
      throw new Error(`unknown secret ${JSON.stringify(k)}`);
  if (given.TEST_HOOK_KEY !== undefined && given.TEST_HOOK_KEY.length < 32)
    throw new Error("TEST_HOOK_KEY must be at least 32 characters");
  const missing = known.filter((k) => given[k] === undefined);
  if (r.mode === "create" && missing.length > 0)
    throw new Error(`create needs every secret; missing ${missing.join(", ")}`);
  for (const k of known)
    if (given[k] !== undefined)
      bindings.push({ type: "secret_text", name: k, text: given[k] });

  const config: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(t.assets ?? {})) {
    if (k === "directory" || k === "binding") continue;
    if (!ASSET_CONFIG_KEYS.includes(k))
      throw new Error(`unknown assets config key ${JSON.stringify(k)}`);
    config[k] = v;
  }

  const meta: UploadMetadata = {
    main_module: r.mainModule,
    compatibility_date: t.compatibility_date,
    compatibility_flags: t.compatibility_flags ?? [],
    bindings,
    observability: {
      enabled: true,
      logs: { enabled: true, invocation_logs: false, head_sampling_rate: 1 },
    },
    tags: [i.id, `v${r.version}`],
    assets: { config },
  };
  if (r.assetsJwt !== undefined) meta.assets.jwt = r.assetsJwt;
  else meta.keep_assets = true;
  const migrations = migrationsFor(t, r.doMigrationTag);
  if (migrations) meta.migrations = migrations;
  if (missing.length > 0) meta.keep_bindings = ["secret_text", "secret_key"];
  // Public #3200: a template binding named like a test hook (RL_HOOKS) is for
  // test-hook installs only. Dropped after the ids are given out, so the other
  // ratelimits keep their rlNs + index slots whatever is dropped.
  if (!i.testHooks)
    meta.bindings = meta.bindings.filter((b) => !isHookBinding(b));
  assertNoHookBindings(meta.bindings, i.testHooks);
  assertUniqueBindings(meta.bindings);
  // open-artifacts#2641: also on what is rendered, so a release template's
  // vars can't bind DOCS_PREVIEW on prod either.
  if (r.env === "prod" && meta.bindings.some((b) => b.name === "DOCS_PREVIEW"))
    throw new Error("DOCS_PREVIEW is staging only; prod refuses it");
  return meta;
}

/**
 * Exact non-test bindings whose name matches /hook/i (cloud #1048 / public #5463).
 * Limited strictly to the reviewed (name, type) pair; a secret or any other binding
 * type with the same name stays treated as a hook binding and is refused.
 */
const NON_TEST_HOOK_BINDINGS: ReadonlyMap<string, string> = new Map([
  ["RL_GITHUB_WEBHOOK", "ratelimit"],
]);

/**
 * A binding for test hooks only (public #3200's RL_HOOKS, TEST_HOOKS,
 * TEST_HOOK_KEY): its name matches /hook/i, excluding exact reviewed
 * non-test bindings by (name, type). Passing only a name (e.g. a secret name
 * or untyped object) never receives the exception.
 */
export function isHookBinding(
  binding: string | { name: string; type?: string },
): boolean {
  const name = typeof binding === "string" ? binding : binding.name;
  const type = typeof binding === "string" ? undefined : binding.type;
  if (type !== undefined && NON_TEST_HOOK_BINDINGS.get(name) === type) {
    return false;
  }
  return /hook/i.test(name);
}

/** The production hook guard: a non-test install's upload names no hook. */
export function assertNoHookBindings(
  bindings: readonly { name: string; type?: string }[],
  testHooks: boolean,
): void {
  if (testHooks) return;
  const hook = bindings.find(
    (b) => isHookBinding(b) || b.name === "TEST_DOMAIN",
  );
  if (hook)
    throw new Error(
      `hook binding ${JSON.stringify(hook.name)} on a non-test install`,
    );
}

/** Two bindings with one name would let one silently shadow the other. */
export function assertUniqueBindings(bindings: readonly Binding[]): void {
  const seen = new Set<string>();
  for (const b of bindings) {
    if (seen.has(b.name))
      throw new Error(`duplicate binding name ${JSON.stringify(b.name)}`);
    seen.add(b.name);
  }
}
