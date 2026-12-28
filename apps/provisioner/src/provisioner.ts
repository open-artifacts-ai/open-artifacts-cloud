// The provisioner's WfpProvisioner (design v7 2.5): the only place the
// Cloudflare token is read. The token is the Secrets Store secret
// oa-<p>-provision-token (PROVISION_TOKEN), held in memory for one step and
// never in a step output, error or log line. It must carry an end date at
// most PROVISIONER_MAX_TOKEN_DAYS out (the CLI keeps 30).
import { NonRetryableError } from "cloudflare:workflows";
import {
  bucketVersions,
  cfClient,
  type Env as DeployEnv,
  HOSTED_DOMAINS,
  NAMESPACES,
  PROVISIONER_MAX_TOKEN_DAYS,
  parseBrokerAuthProviders,
  parseBusSlugs,
  type R2CatalogBucket,
  r2BindingReleaseReader,
  sha256Hex,
  type Topology,
  type WfpOptions,
  WfpProvisioner,
  workspaceObjects,
} from "@oa/provision";
import { deriveMemberHashKey } from "@oa/provision/member-hash";
import { ENABLED } from "../../scheduler/src/provapi/fixture-registry.js";
import { StepRefusal } from "./errors.js";
import { deriveOptoutHashKey } from "./optout-key.js";

export interface ProvisionerEnv {
  /** Absent on a shared-only platform. */
  DISPATCHER?: DispatchNamespace;
  /** Set only after Operations verifies the namespace has no scripts.
   * Removing the binding alone says nothing about retained resources. */
  DISPATCH_NAMESPACE_RETIRED?: string;
  PROVISION_TOKEN: SecretsStoreSecret;
  RELEASES: R2Bucket;
  ACCOUNT_ID: string;
  /** "staging" or "prod"; anything else is a terminal internal error. */
  OA_ENV: string;
  /** Independent staging-only origin pin for the expiry workflow. */
  STAGING_FIXTURE_ORIGIN?: string;
  /** Staging only (#1299 part 6): comma list of exact install slugs that get `bus`. Absent in prod. */
  STAGING_BUS_SLUGS?: string;
  /** Staging only (open-artifacts#2325): "1" gives every install `bus`; anything else is off. Absent in prod. */
  STAGING_BUS_ALL?: string;
  /** Prod only (open-artifacts#2325): "1" gives every install `bus`; anything else is off. Set to "0" until flipped. */
  PROD_BUS_ALL?: string;
  /**
   * open-artifacts#1008, per environment: "1" makes a new install born on d1
   * (OAUTH_STORE=d1, no OAUTH_KV binding, no <id>-oauth namespace); anything
   * else is off. "1" in staging and prod. Existing installs are unchanged.
   */
  OAUTH_BORN_D1?: string;
  /**
   * open-artifacts#2652, per environment: "1" gives every hosted install
   * OPTOUT_HASH_KEY, derived from OPTOUT_ROOT_KEY; anything else is off.
   * "1" in staging, "0" in prod.
   */
  OPTOUT_LIST?: string;
  /** Secret: the platform root of OPTOUT_HASH_KEY (HKDF, info oa-optout-v1). Required when OPTOUT_LIST is "1". */
  OPTOUT_ROOT_KEY?: string;
  /**
   * open-artifacts-cloud#849, per environment: "1" gives every hosted install
   * MEMBER_HASH_KEY, derived (HKDF, info oa-member-v1) from OPTOUT_ROOT_KEY;
   * anything else is off. "1" in staging, "0" in prod. Matches MEMBER_INDEX on
   * the provisioning Worker.
   */
  MEMBER_INDEX?: string;
  /** Secret, optional (open-artifacts#2479): the env's PostHog project key; every install gets it as POSTHOG_KEY at create and upgrade. Unset: none do. */
  POSTHOG_KEY?: string;
  /** Optional var: the PostHog host an install sends to (the server defaults to https://us.i.posthog.com). */
  POSTHOG_HOST?: string;
  /** Secret, optional (open-artifacts#3947): the env's Quonfig SDK key; every install gets it as QUONFIG_SDK_KEY (plus QUONFIG_ENV) at create and upgrade. Unset: none do. */
  QUONFIG_SDK_KEY?: string;
  /** "on" enables hosted custom subdomains (cloud #1090); anything else fails closed. */
  CUSTOM_DOMAINS_DEPLOY?: string;
  /**
   * Optional comma list of brokered sign-in providers (github, microsoft, apple)
   * whose credentials are configured on oa-<p>-auth-broker (open-artifacts#3087).
   * Unset/empty: fail closed (none enabled on rendered tenants).
   */
  BROKER_AUTH_PROVIDERS?: string;
}

/** The runtime's network and clock; the tests' run on fakes. */
export interface ProvisionerIo {
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** The lease holder of a job (WfpOptions.leaseHolder, holderLease). */
export const jobHolder = (jobId: string): string => `job:${jobId}`;

/** The env, from OA_ENV; never guessed. */
export function deployEnv(v: string): DeployEnv {
  if (v !== "staging" && v !== "prod") throw new NonRetryableError("internal");
  return v;
}

/** A D1 or Secrets Store binding failed: retried, as `internal`. */
export class Transient extends Error {}
export const transient = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch {
    throw new Transient("internal");
  }
};

/**
 * The options every job's WfpProvisioner runs with: the env's namespace and
 * domains, the release from the RELEASES binding, an owner token labelled
 * `label` (`ss-<signupId>`), /healthz required to report the install id,
 * and provision's audit rows written as `job:<jobId>` (4.9).
 * Turnstile, `onStep`, `brokerEnabled` and `directFetch` are the
 * Workflows' (W2, W3).
 */
export async function provisionerOptions(
  env: ProvisionerEnv & { PLATFORM_DB?: D1Database },
  label: string,
  io: ProvisionerIo,
  jobId: string,
): Promise<WfpOptions> {
  const e = deployEnv(env.OA_ENV);
  // A replay can resume directly in an upload step after a cutover.
  // Never construct a dedicated client or read its token without dispatch.
  if (!env.DISPATCHER)
    throw new StepRefusal("invalid_state", "Dedicated hosting is disabled");
  const token = await transient(env.PROVISION_TOKEN.get());
  // open-artifacts#2652: on, a missing root is retried, as `internal` (an install without
  // the key could never honour an opt-out); off, the key is never derived.
  let optoutHashKey: string | undefined;
  if (env.OPTOUT_LIST === "1") {
    if (!env.OPTOUT_ROOT_KEY) throw new Transient("internal");
    optoutHashKey = await deriveOptoutHashKey(env.OPTOUT_ROOT_KEY);
  }
  let memberHashKey: string | undefined;
  if (env.MEMBER_INDEX === "1") {
    if (!env.OPTOUT_ROOT_KEY) throw new Transient("internal");
    memberHashKey = await deriveMemberHashKey(env.OPTOUT_ROOT_KEY);
  }
  return {
    cf: cfClient({
      accountId: env.ACCOUNT_ID,
      token,
      fetch: io.fetch,
      sleep: io.sleep,
    }),
    env: e,
    stagingBusSlugs:
      e === "staging" ? parseBusSlugs(env.STAGING_BUS_SLUGS) : [],
    stagingBusAll: e === "staging" && env.STAGING_BUS_ALL === "1",
    prodBusAll: e === "prod" && env.PROD_BUS_ALL === "1",
    brokerAuthProviders: parseBrokerAuthProviders(env.BROKER_AUTH_PROVIDERS),
    oauthBornD1: env.OAUTH_BORN_D1 === "1",
    ...(optoutHashKey !== undefined ? { optoutHashKey } : {}),
    ...(memberHashKey !== undefined ? { memberHashKey } : {}),
    // Absent or empty is absent: never an empty secret on an install.
    ...(env.POSTHOG_KEY ? { posthogKey: env.POSTHOG_KEY } : {}),
    ...(env.POSTHOG_KEY && env.POSTHOG_HOST
      ? { posthogHost: env.POSTHOG_HOST }
      : {}),
    ...(env.QUONFIG_SDK_KEY?.trim()
      ? { quonfigSdkKey: env.QUONFIG_SDK_KEY.trim() }
      : {}),
    target: { kind: "namespace", ns: NAMESPACES[e] },
    domains: HOSTED_DOMAINS[e],
    release: r2BindingReleaseReader(env.RELEASES, e),
    // #1343: an upgrade the DO rule refuses names the release to take first.
    releaseVersions: () =>
      bucketVersions(env.RELEASES as unknown as R2CatalogBucket),
    ...(e === "staging" && env.PLATFORM_DB
      ? { fixtureSteps: classSteps(env.PLATFORM_DB) }
      : {}),
    ciOwnerToken: { label },
    requireInstallId: true,
    maxTokenDays: PROVISIONER_MAX_TOKEN_DAYS,
    fetch: io.fetch,
    now: io.now,
    sleep: io.sleep,
    // 4.9: provision's own hosted_audit rows, as the job (auditAs).
    auditActor: `job:${jobId}`,
    // The job holds its leases: a retry of it re-enters one an earlier
    // attempt left (holderLease); any other job is still refused.
    leaseHolder: jobHolder(jobId),
  };
}

function classSteps(db: D1Database): NonNullable<WfpOptions["fixtureSteps"]> {
  return {
    async find(name) {
      const { results } = await db
        .prepare(
          "SELECT version FROM staging_fixture_class_steps WHERE class_name=?1 LIMIT 4",
        )
        .bind(name)
        .all<{ version: string }>();
      return results.map((r) => r.version);
    },
    async remember(name, version, tag) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO staging_fixture_class_steps (class_name, version, tag) SELECT ?1, ?2, ?3 WHERE ${ENABLED}`,
        )
        .bind(name, version, tag)
        .run();
    },
  };
}

export async function provisionerFor(
  env: ProvisionerEnv,
  label: string,
  io: ProvisionerIo,
  jobId: string,
): Promise<WfpProvisioner> {
  return new WfpProvisioner(await provisionerOptions(env, label, io, jobId));
}

// Cloudflare R2 S3 uses the API token ID and SHA-256 of its value.
// Derive them from the same in-memory token used by REST, never checkpoint.
export async function migrationClients(
  env: ProvisionerEnv,
  io: ProvisionerIo,
  id: string,
  target: Topology,
) {
  if (!env.DISPATCHER)
    throw new StepRefusal("invalid_state", "Dedicated hosting is disabled");
  const token = await transient(env.PROVISION_TOKEN.get());
  const cf = cfClient({
    accountId: env.ACCOUNT_ID,
    token,
    fetch: io.fetch,
    sleep: io.sleep,
  });
  const info = await cf.tokenVerify();
  if (info.status !== "active" || !info.id)
    throw new Error("Migration token unavailable");
  const objects = workspaceObjects({
    accountId: env.ACCOUNT_ID,
    env: deployEnv(env.OA_ENV),
    id,
    target,
    sleep: io.sleep,
    fetch: io.fetch,
    credentials: { accessKeyId: info.id, secretAccessKey: sha256Hex(token) },
  });
  return { cf, objects };
}
