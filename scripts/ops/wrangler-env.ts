#!/usr/bin/env node
// One env's committed vars or rate limits from an app's wrangler.jsonc, as
// JSON on stdout, for deploy-hosted-platform.sh's read-backs ("equals
// committed"). A {{NAME_<ENV>}} placeholder in a var is replaced by the
// environment variable NAME (the value deploy-platform-worker.sh filled); an
// unset or empty one exits 1, so a read-back never compares to a placeholder.
// Usage: node scripts/ops/wrangler-env.ts <wrangler.jsonc> staging|prod dedicated|dispatcher|shared-only|vars|ratelimits|alert-pins|signups
// observability: true when the env block enables it (false when it says nothing).
// signups: the env block's SIGNUPS_ENABLED as deployed (null when it has none).
// alert-pins (the scheduler, design v7 4.8): "pinned" when the env block's
// alert vars and ALERT_EMAIL's destination are all this env's placeholders,
// "absent" when it holds none of them (before #915), else exit 1, so
// deploy-platform-worker.sh's fills land on all of them or none.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

function isWhitespace(c: string): boolean {
  return c === " " || c === "\t" || c === "\r" || c === "\n";
}

/** Index of the next non-whitespace, non-comment character at or after `i`. */
function nextNonTrivia(text: string, i: number): number {
  let k = i;
  while (k < text.length) {
    const c = text[k] as string;
    const n = text[k + 1];
    if (isWhitespace(c)) {
      k++;
    } else if (c === "/" && n === "/") {
      k += 2;
      while (k < text.length && text[k] !== "\n" && text[k] !== "\r") k++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", k + 2);
      k = end < 0 ? text.length : end + 2;
    } else {
      return k;
    }
  }
  return k;
}

/**
 * Remove // and /* *\/ comments and trailing commas, leaving strings intact.
 * Kept self-contained here (mirroring packages/bundle/src/template.ts, enforced
 * by wrangler-env.test.ts) because this script runs in the cloud-only checkout
 * where packages/bundle does not exist.
 */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && n === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      out += " ";
      i = end < 0 ? text.length : end + 2;
    } else if (c === ",") {
      const next = text[nextNonTrivia(text, i + 1)];
      if (next !== "}" && next !== "]") out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export type Env = "staging" | "prod";
export interface RateLimit {
  name: string;
  namespace_id: string;
  limit: number | undefined;
  period: number | undefined;
}
interface Block {
  dispatch_namespaces?: { binding?: unknown; namespace?: unknown }[];
  durable_objects?: { bindings?: { name: string }[] };
  migrations?: { tag?: unknown }[];
  vars?: Record<string, unknown>;
  send_email?: { name?: string; destination_address?: string }[];
  observability?: { enabled?: boolean };
  services?: {
    binding?: string;
    service?: string;
    entrypoint?: string;
    environment?: unknown;
  }[];
  queues?: {
    consumers?: { queue?: unknown }[];
    producers?: { binding?: unknown; queue?: unknown }[];
  };
  ratelimits?: {
    name: string;
    namespace_id: string | number;
    simple?: { limit?: number; period?: number };
  }[];
}

/** Wrangler inherits top-level migrations unless the environment supplies
 * its own list. Tags are ordered identifiers, not semantic versions. */
export function committedMigrationTags(src: string, env: Env): string[] {
  const parsed = JSON.parse(stripJsonc(src)) as {
    migrations?: { tag?: unknown }[];
    env?: Partial<Record<Env, Block>>;
  };
  const b = parsed.env?.[env];
  if (!b) throw new Error(`no env.${env} block`);
  const m =
    (b.migrations !== undefined ? b.migrations : parsed.migrations) ?? [];
  const tags = m.map(({ tag }) => {
    if (typeof tag !== "string" || !tag.trim())
      throw new Error("migration has no tag");
    return tag;
  });
  if (new Set(tags).size !== tags.length)
    throw new Error("duplicate migration tag");
  return tags;
}

/** The last migration Wrangler would apply, or null when none applies. */
export function committedMigrationTag(src: string, env: Env): string | null {
  return committedMigrationTags(src, env).at(-1) ?? null;
}

/** Whether the env block turns observability on (false when it says nothing). */
export function committedObservability(src: string, env: Env): boolean {
  return block(src, env).observability?.enabled === true;
}

/**
 * open-artifacts#2641: DOCS_PREVIEW opens doc creation and is staging only.
 * True when anything a prod deploy of this config would carry (the top level
 * or env.prod, any key or value) names it. Throws on a config it cannot parse.
 */
export function docsPreviewInProd(src: string): boolean {
  const { env, ...top } = JSON.parse(stripJsonc(src));
  return JSON.stringify([top, env?.prod ?? null]).includes("DOCS_PREVIEW");
}

function block(src: string, env: Env): Block {
  const b = JSON.parse(stripJsonc(src)).env?.[env] as Block | undefined;
  if (!b) throw new Error(`no env.${env} block`);
  return b;
}

/** Older tags require one environment-specific namespace. Only absence
 * (or an empty list) can request the shared-only deployment path. */
export function committedDispatcher(src: string, env: Env): boolean {
  const { dispatch_namespaces: entries } = block(src, env);
  if (entries === undefined) return false;
  if (!Array.isArray(entries)) throw new Error("invalid dispatch_namespaces");
  if (entries.length === 0) return false;
  if (
    entries.length !== 1 ||
    entries[0]?.binding !== "DISPATCHER" ||
    entries[0]?.namespace !== `oa-${env}`
  )
    throw new Error(`wrong ${env} DISPATCHER binding`);
  return true;
}

/** Placeholders that may stay unset: the yearly prices, until they are made. */
const OPTIONAL = new Set([
  "STRIPE_PRICE_TEAM_YEARLY",
  "STRIPE_PRICE_BUSINESS_YEARLY",
  "STRIPE_PRICE_SOLO_MONTHLY_LEGACY",
  "STRIPE_PRICE_SOLO_YEARLY_LEGACY",
  "STRIPE_PRICE_AI_TOPUP_5",
  "STRIPE_PRICE_AI_TOPUP_20",
  "STRIPE_PRICE_AI_TOPUP_10",
  "STRIPE_PRICE_AI_TOPUP_24",
  "STRIPE_PORTAL_CONFIG",
  "CUSTOM_DOMAINS_DEPLOY",
]);

/** One var's committed value, each {{NAME_<ENV>}} filled from `values[NAME]`. */
function fillVar(
  k: string,
  v: unknown,
  env: Env,
  values: Record<string, string | undefined>,
): string {
  const up = env.toUpperCase();
  return String(v).replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, p: string) => {
    const name = p.endsWith(`_${up}`) ? p.slice(0, -up.length - 1) : null;
    const value = name ? values[name] : undefined;
    if (!value && name && OPTIONAL.has(name)) return "";
    if (!value) throw new Error(`${k}: {{${p}}} has no value`);
    return value;
  });
}

/** The env block's vars, each {{NAME_<ENV>}} filled from `values[NAME]`. */
export function committedVars(
  src: string,
  env: Env,
  values: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(block(src, env).vars ?? {}))
    out[k] = fillVar(k, v, env, values);
  return out;
}

/**
 * The env block's SIGNUPS_ENABLED as the deploy would fill it (a literal, or
 * {{SIGNUPS_ENABLED_<ENV>}} from `values`); null when the block has none.
 */
export function committedSignups(
  src: string,
  env: Env,
  values: Record<string, string | undefined>,
): string | null {
  const v = block(src, env).vars?.SIGNUPS_ENABLED;
  return v === undefined ? null : fillVar("SIGNUPS_ENABLED", v, env, values);
}

/**
 * The queues the env block consumes, sorted (cloud #264: the scheduler's
 * oa-<p>-fleet-wake). The deploy creates a declared one when absent, so the
 * consumer has a queue to attach to; a tag that declares none wants none.
 */
export function committedConsumers(src: string, env: Env): string[] {
  return (block(src, env).queues?.consumers ?? [])
    .map((c) => String(c.queue ?? ""))
    .sort();
}

/**
 * The queues the env block produces to, as "<binding> <queue>", sorted
 * (cloud #264: the provisioner's FLEET_WAKE to oa-<p>-fleet-wake). The
 * deploy creates the fleet wake queue when declared and absent, and reads
 * the binding back; a tag that declares none wants none.
 */
export function committedProducers(src: string, env: Env): string[] {
  return (block(src, env).queues?.producers ?? [])
    .map((c) => `${String(c.binding ?? "")} ${String(c.queue ?? "")}`)
    .sort();
}

/** The env block's rate limits, sorted by name, ids as strings. */
export function committedRateLimits(src: string, env: Env): RateLimit[] {
  return (block(src, env).ratelimits ?? [])
    .map((r) => ({
      name: r.name,
      namespace_id: String(r.namespace_id),
      limit: r.simple?.limit,
      period: r.simple?.period,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export const ALERT_VARS = [
  "ALERT_TO",
  "ALERT_FROM",
  "SIGNUP_DAILY_CAP",
  "SIGNUPS_ENABLED",
] as const;

/**
 * The env block's BILLING service binding as the tag commits it (#1568): the
 * service and the entrypoint (null for the default one), or null when the block
 * has none. The deploy requires the binding on the live Worker only when the
 * tag being deployed declares it.
 */
export function committedBilling(
  src: string,
  env: Env,
): { service: string; entrypoint: string | null } | null {
  const b = (block(src, env).services ?? []).filter(
    (x) => x.binding === "BILLING",
  );
  if (b.length === 0) return null;
  if (b.length > 1) throw new Error("more than one BILLING binding");
  return {
    service: String(b[0]?.service ?? ""),
    entrypoint: b[0]?.entrypoint === undefined ? null : String(b[0].entrypoint),
  };
}

/**
 * The env block's LOGIN service binding (#2520: dispatch's login gate on
 * provisioning's LoginChangeGate), or null when it has none.
 */
export function committedLogin(
  src: string,
  env: Env,
): { service: string; entrypoint: string | null } | null {
  const b = (block(src, env).services ?? []).filter(
    (x) => x.binding === "LOGIN",
  );
  if (b.length === 0) return null;
  if (b.length > 1) throw new Error("more than one LOGIN binding");
  return {
    service: String(b[0]?.service ?? ""),
    entrypoint: b[0]?.entrypoint === undefined ? null : String(b[0].entrypoint),
  };
}

/**
 * The env block's SHARING_EVIDENCE service binding (provisioning's hash
 * evidence RPC on the provisioner's SharingEvidence), or null when absent.
 */
export function committedSharingEvidence(
  src: string,
  env: Env,
): { service: string; entrypoint: string | null } | null {
  const b = (block(src, env).services ?? []).filter(
    (x) => x.binding === "SHARING_EVIDENCE",
  );
  if (b.length === 0) return null;
  if (b.length > 1) throw new Error("more than one SHARING_EVIDENCE binding");
  return {
    service: String(b[0]?.service ?? ""),
    entrypoint: b[0]?.entrypoint === undefined ? null : String(b[0].entrypoint),
  };
}

/**
 * The env block's PLATFORM_FLAGS service binding (provisioning's read-only
 * Quonfig platform flags RPC on the provisioner's PlatformFlags), or null
 * when absent.
 */
export function committedPlatformFlags(
  src: string,
  env: Env,
): { service: string; entrypoint: string | null } | null {
  const b = (block(src, env).services ?? []).filter(
    (x) => x.binding === "PLATFORM_FLAGS",
  );
  if (b.length === 0) return null;
  if (b.length > 1) throw new Error("more than one PLATFORM_FLAGS binding");
  return {
    service: String(b[0]?.service ?? ""),
    entrypoint: b[0]?.entrypoint === undefined ? null : String(b[0].entrypoint),
  };
}

/**
 * The env block's ADMIN_OBSERVABILITY service binding (provisioning's and
 * scheduler's internal observability RPC on the provisioner's
 * AdminObservability), or null when absent.
 */
export function committedAdminObservability(
  src: string,
  env: Env,
): { service: string; entrypoint: string | null } | null {
  const b = (block(src, env).services ?? []).filter(
    (x) => x.binding === "ADMIN_OBSERVABILITY",
  );
  if (b.length === 0) return null;
  if (b.length > 1)
    throw new Error("more than one ADMIN_OBSERVABILITY binding");
  return {
    service: String(b[0]?.service ?? ""),
    entrypoint: b[0]?.entrypoint === undefined ? null : String(b[0].entrypoint),
  };
}

const REDLINE_SERVICES: Record<string, string> = {
  REDLINE_APP: "oa-s-redline-app RedlineGateway",
  REDLINE_CONTROL: "oa-s-scheduler RedlineControl",
  REDLINE_TASKS: "oa-s-redline-app SharedTasks",
};

/**
 * The env block's bindings to the red-line fixtures' isolated Worker, as
 * "<binding> <service> <entrypoint>", sorted. Staging only: any REDLINE_
 * binding or var a prod deploy would carry throws, as does a wrong target.
 */
export function committedRedline(src: string, env: Env): string[] {
  const { env: _, ...top } = JSON.parse(stripJsonc(src));
  const b = block(src, env);
  if (env === "prod" && JSON.stringify([top, b]).includes('"REDLINE_'))
    throw new Error("REDLINE_ bindings and vars are staging only");
  return (b.services ?? [])
    .filter((s) => s.binding?.startsWith("REDLINE_"))
    .map((s) => {
      const name = String(s.binding);
      const target = `${s.service} ${s.entrypoint}`;
      if (s.environment !== undefined || REDLINE_SERVICES[name] !== target)
        throw new Error(`wrong ${name} binding`);
      return `${name} ${target}`;
    })
    .sort();
}

/**
 * Whether the env block wires the scheduler's alerts at all: true when any
 * alert var or ALERT_EMAIL's destination_address is present.
 */
export function alertWired(src: string, env: Env): boolean {
  const b = block(src, env);
  return (
    ALERT_VARS.some((k) => b.vars?.[k] !== undefined) ||
    (b.send_email ?? []).some(
      (m) => m.name === "ALERT_EMAIL" && m.destination_address !== undefined,
    )
  );
}

/**
 * What keeps the scheduler's alert wiring from being this env's placeholders:
 * the ALERT_TO, ALERT_FROM, SIGNUP_DAILY_CAP and SIGNUPS_ENABLED vars, and one
 * ALERT_EMAIL send_email binding whose destination_address is {{ALERT_TO_<ENV>}}.
 * Empty when pinned.
 */
export function alertPinProblems(src: string, env: Env): string[] {
  const up = env.toUpperCase();
  const b = block(src, env);
  const out: string[] = [];
  for (const k of ALERT_VARS)
    if (b.vars?.[k] !== `{{${k}_${up}}}`)
      out.push(`vars.${k} is not {{${k}_${up}}}`);
  const mail = (b.send_email ?? []).filter((m) => m.name === "ALERT_EMAIL");
  if (
    mail.length !== 1 ||
    mail[0]?.destination_address !== `{{ALERT_TO_${up}}}`
  )
    out.push(
      `send_email ALERT_EMAIL needs destination_address {{ALERT_TO_${up}}}`,
    );
  return out;
}

// A pre-multitenant public pin, or either env before the private App is
// bootstrapped, must still deploy the dedicated platform. Apply this same
// projection to the deployment copy and its independent vars read-back.
export function dedicatedConfig(src: string, env: Env) {
  const config = JSON.parse(stripJsonc(src));
  const stage = config.env?.[env];
  if (!stage) throw new Error(`Missing ${env} config`);
  if (stage.vars?.SHARED_ONLY === "1")
    throw new Error("SHARED_ONLY requires the shared runtime");
  if (stage.vars) {
    delete stage.vars.SHARED_NEW_SIGNUPS;
    delete stage.vars.REDLINE_SHARED_RUNS;
    delete stage.vars.REDLINE_SHARED_ROLES;
    delete stage.vars.REDLINE_SHARED_INTERACTIVE;
  }
  if (stage.services) {
    if (
      stage.services.some(
        (s: { binding: string }) => s.binding === "SHARED_CONTROL",
      )
    ) {
      stage.kv_namespaces = stage.kv_namespaces?.filter(
        (b: { binding: string }) =>
          !["HOSTS", "BROKER_REGISTRY", "DIRECTORY_REGISTRY"].includes(
            b.binding,
          ),
      );
      if (!stage.kv_namespaces?.length) delete stage.kv_namespaces;
    }
    stage.services = stage.services.filter(
      (s: { binding: string }) =>
        // Both edge workers fence stale dedicated routes even before bootstrap.
        !s.binding.startsWith("SHARED_") &&
        !s.binding.startsWith("REDLINE_") &&
        (s.binding !== "TENANT_CONFIG" ||
          !stage.services.some(
            (b: { binding: string }) => b.binding === "SHARED_TASKS",
          )),
    );
  }
  return config;
}

// Run as a script (paths compared after symlinks, as macOS's /var is one).
if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const [file, env, what] = process.argv.slice(2);
  if (!file || (env !== "staging" && env !== "prod") || !what) {
    console.error(
      "usage: wrangler-env.ts <wrangler.jsonc> staging|prod dedicated|dispatcher|shared-only|vars|ratelimits|alert-pins|signups|billing|login|redline|sharing-evidence|platform-flags|admin-observability|job-wait|consumers|producers|migration-tag|observability|docs-preview",
    );
    process.exit(2);
  }
  try {
    const src = readFileSync(file, "utf8");
    let out: unknown;
    if (what === "dedicated") out = dedicatedConfig(src, env);
    else if (what === "dispatcher") out = committedDispatcher(src, env);
    else if (what === "shared-only")
      out = block(src, env).vars?.SHARED_ONLY === "1";
    else if (what === "vars")
      out = committedVars(
        process.env.SHARED_RUNTIME_STAGE !== "1"
          ? JSON.stringify(dedicatedConfig(src, env))
          : src,
        env,
        process.env,
      );
    else if (what === "ratelimits") out = committedRateLimits(src, env);
    else if (what === "signups") out = committedSignups(src, env, process.env);
    else if (what === "observability") out = committedObservability(src, env);
    else if (what === "docs-preview") {
      if (env === "prod" && docsPreviewInProd(src))
        throw new Error("DOCS_PREVIEW is staging only; prod refuses it");
      out = false;
    } else if (what === "billing") out = committedBilling(src, env);
    else if (what === "login") out = committedLogin(src, env);
    else if (what === "redline")
      out =
        process.env.SHARED_RUNTIME_STAGE === "1"
          ? committedRedline(src, env)
          : [];
    else if (what === "sharing-evidence")
      out = committedSharingEvidence(src, env);
    else if (what === "platform-flags") out = committedPlatformFlags(src, env);
    else if (what === "admin-observability")
      out = committedAdminObservability(src, env);
    else if (what === "job-wait")
      out =
        block(src, env).durable_objects?.bindings?.some(
          (b) => b.name === "JOB_WAIT",
        ) ?? false;
    else if (what === "migration-tag") out = committedMigrationTag(src, env);
    else if (what === "consumers") out = committedConsumers(src, env);
    else if (what === "producers") out = committedProducers(src, env);
    else if (what === "alert-pins") {
      if (!alertWired(src, env)) out = "absent";
      else {
        const problems = alertPinProblems(src, env);
        if (problems.length) throw new Error(problems.join("; "));
        out = "pinned";
      }
    } else throw new Error(`unknown section ${what}`);
    process.stdout.write(
      `${JSON.stringify(out, null, what === "dedicated" ? 2 : undefined)}\n`,
    );
  } catch (e) {
    console.error(`${file}: ${(e as Error).message}`);
    process.exit(1);
  }
}
