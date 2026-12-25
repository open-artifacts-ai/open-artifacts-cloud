import type { Env as OaEnv } from "@oa/provision/names";
import type { TenantConfig, TenantLookup } from "@oa/provision/shared";
import type {
  AdminObservabilityRpc,
  AdminObservabilityRpcResponse,
} from "@oa/provision/telemetry";
import type { ProvisionerRpc } from "@oa/provisioning-contract";
import type { WorkflowLike } from "@oa/provisioning-contract/workflow";
import type { JobWaitNamespace } from "./job-wait.js";

export interface SharedAdminFetchBinding {
  version(): Promise<string>;
  adminFetch?(
    props: { TENANT: TenantConfig & { expiresAt?: number } } & Record<
      string,
      unknown
    >,
    path: string,
    method?: "GET" | "POST",
    bodyJson?: string | null,
  ): Promise<AdminObservabilityRpcResponse>;
}

/**
 * The Provisioning API duties' bindings (design v7 5.8). Optional: an
 * unbound one fails only the duties that need it (`unbound`).
 */
export interface ProvapiEnv {
  PLATFORM_DB: D1Database;
  OA_ENV: OaEnv;
  /** Staging scheduler and provisioning must agree on per-attempt app roles. */
  REDLINE_SHARED_RUNS?: string;
  /** The scheduler's existing, independently configured staging origin. */
  AUTH_BROKER_ORIGIN?: string;
  /** oa-<p>-provision-install (ProvisionInstall on oa-<p>-provisioner). */
  PROVISION_INSTALL?: WorkflowLike;
  /** oa-<p>-manage-install (ManageInstall on oa-<p>-provisioner). */
  MANAGE_INSTALL?: WorkflowLike;
  /**
   * JobWait on oa-<p>-provisioner (cloud #264): a job this Worker ends
   * releases R15's held reads of it. Unbound, no push.
   */
  JOB_WAIT?: JobWaitNamespace;
  /** oa-<p>-provisioner's ProvisionerRpc entrypoint. */
  PROVISIONER?: ProvisionerRpc;
  /** oa-<p>-provisioner's AdminObservability entrypoint (dedicated telemetry rollup). */
  ADMIN_OBSERVABILITY?: AdminObservabilityRpc;
  /** Shared tenant config lookup (shared telemetry rollup). */
  TENANT_CONFIG?: TenantLookup;
  /** Shared app adminFetch (shared telemetry rollup). */
  SHARED_TASKS?: SharedAdminFetchBinding;
  /** Staging redline app adminFetch (staging shared telemetry rollup). */
  REDLINE_TASKS?: SharedAdminFetchBinding;
  /** Cloudflare Email Service; unbound means no destination. */
  ALERT_EMAIL?: SendEmail;
  /** The operator's address; empty or malformed means no destination. */
  ALERT_TO?: string;
  /** The sender, on a domain the account sends from. */
  ALERT_FROM?: string;
  /** oa-<p>-billing (Solo trial ends for the trial reminder); unbound: no reminders. */
  BILLING?: Fetcher;
  /** Sends the trial-ending reminder to the owner (any address); unbound: none. */
  REMINDER_EMAIL?: SendEmail;
  /** The reminder's sender, on a domain the account sends from. */
  REMINDER_FROM?: string;
  /** The provisioner's self-serve daily cap; unset or 0 means no cap alert. */
  SIGNUP_DAILY_CAP?: string;
  /** Sends canary smoke work, completion events, and health recovery wakes to the fleet consumer. */
  FLEET_WAKE?: Pick<
    Queue<
      | {
          kind: "canary_smoke" | "smoke_finished";
          target: string;
          canary: string;
        }
      | { kind: "health_recovered" }
    >,
    "send"
  >;
  /** The producer of oa-<p>-signups (the provisioner consumes it). */
  SIGNUPS?: Queue<{ signupId: string }>;
  /** The provisioner's self-serve gate; see signups.ts signupsOn. */
  SIGNUPS_ENABLED?: string;
  /** This Worker's version; its tag is the fleet target (fleet.ts). */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  /** The install the fleet rollout upgrades first; unset means no rollout. */
  FLEET_CANARY?: string;
  /** The canary smoke: "off" (the passive soak) or "required"; else required. */
  FLEET_SMOKE?: string;
  /** The smoke's share check: "off" skips it; anything else runs it. */
  FLEET_SMOKE_SHARE?: string;
  /** The smoke's bus check (#1299): "off" skips it; anything else runs it. */
  FLEET_SMOKE_BUS?: string;
  /** The passive soak in minutes with FLEET_SMOKE "off"; unset is 15. */
  FLEET_SOAK_MIN?: string;
  /** smoke's PAT on the canary (secret, #1343 smoke.ts); unset: never smoked. */
  FLEET_SMOKE_TOKEN?: string;
  /** The smoke's share target, an existing canary member (secret); empty skips the share. */
  FLEET_SMOKE_SHARE_TO?: string;
}

/** A duty failure with a fixed log category (never the error text). */
export class DutyFailure extends Error {
  override name = "DutyFailure";
  constructor(readonly category: DutyCategory) {
    super(category);
  }
}

export type DutyCategory =
  | "unbound"
  | "db_error"
  | "rpc_error"
  | "parse_error"
  | "timeout"
  | "exception";

export function bound<T>(v: T | undefined): T {
  if (v === undefined || v === null) throw new DutyFailure("unbound");
  return v;
}

/** Runs a D1 call; any failure is db_error. */
export async function d1<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch {
    throw new DutyFailure("db_error");
  }
}

export class Stall extends Error {}

/** Resolves with p, or rejects with Stall after ms; the timer is always cleared. */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Stall()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Runs `f` over `items`, at most `n` at a time. */
export async function lanes<T>(
  items: readonly T[],
  n: number,
  f: (t: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await f(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
}
