// Dedicated login changes redeploy the stored vars. Shared changes keep
// those vars live until they can be replaced with their matching ciphertext.
// Both variants require the platform system job and recheck the owner schema.
// Only the job ID crosses Workflow checkpoints, never the domain list.

import { ProvisionRefused } from "@oa/provision";
import type { ManageJob } from "./manage.js";
import {
  type InstallRowLite,
  installRow,
  renderOptions,
  storedVars,
} from "./ops.js";
import { deployEnv } from "./provisioner.js";
import { refused, strictVars } from "./recheck.js";
import { refreshShared } from "./shared.js";
import type { CreateCtx } from "./workflow.js";

/** An `update` job's args as a login change, or false. Only { login: true } runs. */
export function isLoginJob(a: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return keys.length === 1 && a.login === true;
}

// Only these three login fields may be derived from the signed request.
// Load the same job-bound intent on retries, even after a partial publish.
async function loginVars(ctx: CreateCtx, row: InstallRowLite, jobId: string) {
  const vars = storedVars(row.vars);
  if (row.topology !== "shared") return { vars, change: undefined };
  const change = await ctx.env.PLATFORM_DB.prepare(
    "SELECT login_change FROM shared_workspaces WHERE install_id=?",
  )
    .bind(row.id)
    .first<string>("login_change");
  if (!change) throw refused("missing shared login change");
  let intent: Record<string, string>;
  try {
    intent = storedVars(change);
  } catch {
    throw refused("invalid shared login change");
  }
  if (
    intent.jobId !== jobId ||
    typeof intent.domains !== "string" ||
    (intent.join !== "invite" && intent.join !== "member")
  )
    throw refused("invalid shared login change");
  delete vars.AUTH_DOMAINS;
  delete vars.AUTH_DOMAIN_JOIN_SOURCE;
  if (intent.domains) vars.AUTH_DOMAINS = intent.domains;
  vars.AUTH_DOMAIN_JOIN = intent.join;
  if (intent.join === "member") vars.AUTH_DOMAIN_JOIN_SOURCE = "owner";
  return { vars, change };
}

/** The job is the platform's own (system) and the install's vars still pass the login schema. */
export async function checkLoginJob(
  ctx: CreateCtx,
  job: { id: string; actor_kind: string },
  installId: string,
  source: "admin" | "self-serve",
  testHooks: boolean,
): Promise<void> {
  if (job.actor_kind !== "system")
    throw refused("a login change is the platform's own job");
  const row = await installRow(ctx, installId);
  if (!row || row.vars === null) throw refused("no installs vars");
  const { vars } = await loginVars(ctx, row, job.id);
  const owner: Record<string, string> = {};
  for (const k of [
    "AUTH_PROVIDERS",
    "TIER",
    "EMAIL_CODE_DOMAIN",
    "TEST_DOMAIN",
    "AUTH_DOMAIN_JOIN",
    "AUTH_DOMAIN_JOIN_SOURCE",
  ])
    if (vars[k] !== undefined) owner[k] = vars[k] as string;
  owner.AUTH_DOMAINS = vars.AUTH_DOMAINS ?? "";
  strictVars(JSON.stringify(owner), {
    source,
    selfServeTier: ctx.env.SELF_SERVE_TIER,
    testHooks,
    env: deployEnv(ctx.env.OA_ENV),
    login: true,
  });
}

/** updateVars with the stored vars: the install runs what installs.vars says. */
export async function loginRedeploy(
  ctx: CreateCtx,
  job: ManageJob,
  label: string,
): Promise<{ version: string }> {
  const row = await installRow(ctx, job.installId);
  if (!row) throw refused("no installs row");
  const { vars, change } = await loginVars(ctx, row, job.jobId);
  if (row.topology === "shared")
    return refreshShared(ctx, job.installId, vars, change);
  const w = await renderOptions(ctx, {
    jobId: job.jobId,
    label,
    installId: job.installId,
    slug: row.slug,
    appHost: row.app_host,
    vars,
    testHooks: row.test_hooks === 1,
    registryDisabled: job.registryDisabled,
  });
  const r = await w.updateVars(job.installId, vars);
  // The new vars are live but a check after them failed: a person looks.
  if (!r.ok)
    throw new ProvisionRefused(
      "the checks after the var change failed",
      "upgrade_incomplete",
    );
  return { version: r.version };
}
