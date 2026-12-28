// redline_creds (design v7 10.1, R26; staging, rl- test installs only): the
// red-line suite's credentials for one run, sealed to the caller's
// ephemeral X25519 key into jobs.sealed. args is C6's RedlineCredsSchema
// (absent `revoke` is a mint); the steps are jobStepsFor(kind, args).
// Mint: TEST_HOOK_KEY is rotated (a secret PUT), a session for the suite's
// admin test user is opened through DISPATCHER (POST /__test/session, as
// the laptop command did), one PAT labelled redline-<jobId> is minted, every
// other live redline-* PAT of this install is revoked (redlinePatsToRevoke,
// keep = the new one), then {pat, hookKey} is sealed; a job closed by then
// (the seal matches no row) gets `sealed: false` and the new PAT revoked. Revoke (`revoke:
// true`, the run's end): the same session (so TEST_HOOK_KEY is rotated too,
// to a key delivered to nobody), then every live redline-* PAT of this
// install is revoked; nothing is minted or sealed, so the run's end kills
// both its PAT and its hook key. A repeat rotates again and is a harmless
// `done`. The provisioning token is checked first
// in `refuse` mode (5.7). Each variant runs in one step.do, so no
// credential is ever a step output; D1 holds only the ciphertext, and no
// log line, error or audit row carries a value.

import type { WorkflowStep } from "cloudflare:workers";
import {
  directFetch,
  NAMESPACES,
  names,
  newSecret,
  ProvisionRefused,
  REDLINE_TEST_DOMAINS,
} from "@oa/provision";
import {
  type JobFailPoint,
  type JobKind,
  jobStepsFor,
  parseTestInstallActorKey,
  REDLINE_PAT_PREFIX,
  type RedlineCreds,
  RedlineCredsSchema,
  type RedlinePat,
  redlinePatsToRevoke,
} from "@oa/provisioning-contract";
import { TEST_HOOK_REFUSALS, type TestHookRefusal } from "@oa/shared";
import {
  type RunWorkspaceRole,
  registeredSlug,
  runWorkspaceSlug,
  runWorkspaceSpec,
} from "../../../scripts/ci/cloud-fixture-manifest.js";
import {
  ADVANCE_RETAINED_VERSION,
  replacementJob,
  retainedCredential,
  retainedJob,
  retainedSlug,
} from "../../scheduler/src/provapi/fixture-credentials.js";
import {
  interactiveCredential,
  interactiveJob,
  REDLINE_ACTOR,
} from "../../scheduler/src/provapi/fixture-expiry.js";
import {
  generatedRole,
  STAGING_APP,
  spec,
} from "../../scheduler/src/provapi/fixture-registry.js";
import { failingAt, tagFail } from "./errors.js";
import { jobChanged } from "./job-wait.js";
import type { ManageJob } from "./manage.js";
import {
  cfFor,
  type InstallRowLite,
  installRow,
  provisionerWith,
  storedVars,
} from "./ops.js";
import { deployEnv, transient } from "./provisioner.js";
import { refused } from "./recheck.js";
import { sealTo } from "./seal.js";
import { argsOf, type JobRow, jobStep, markStep, readJob } from "./steps.js";
import { seal, workspace } from "./tenant-config.js";
import type { CreateCtx } from "./workflow.js";

/** The install's session cookie on a hosted install. */
const SESSION_COOKIE = "__Host-oa_session";
/** The rotate, mint and seal attempt: the key is rotated again on a retry. */
export const REDLINE_STEP = {
  retries: { limit: 2, delay: "30 seconds", backoff: "exponential" },
  timeout: "5 minutes",
} as const;

/**
 * A test hook's 404 refusal reason (error.details.reason), only when it is
 * one of TEST_HOOK_REFUSALS; a 404 before the key (hooks off, the rate
 * limit, a key not live) has none.
 */
async function refusalOf(
  res: Response,
  probe = false,
): Promise<TestHookRefusal | null> {
  const b = (await res.json().catch(() => null)) as {
    error?: { details?: { reason?: unknown } };
  } | null;
  const r = b?.error?.details?.reason;
  if (
    probe &&
    r !== undefined &&
    !(TEST_HOOK_REFUSALS as readonly string[]).includes(r as string)
  )
    throw tagFail(
      new Error("explicit hook refusal"),
      "hook_key_live",
      404,
      null,
    );
  return (TEST_HOOK_REFUSALS as readonly string[]).includes(r as string)
    ? (r as TestHookRefusal)
    : null;
}

/**
 * The waits between key-live probes after a rotate (#1002): 2 s, doubling,
 * 60 s in all; six probes stay far under the install's RL_ANON (30 a minute).
 */
export const KEY_LIVE_WAITS_MS = [2_000, 4_000, 8_000, 16_000, 30_000];

/**
 * Waits until the install takes `key`: a secret PUT is not live at once, and
 * a stale key is the uniform 404 with no reason. The probe's body is `{}`, so
 * a verified key answers bad_input and writes nothing else. Never rotates.
 */
async function keyLive(
  ctx: CreateCtx,
  f: typeof fetch,
  app: string,
  key: string,
): Promise<void> {
  for (let i = 0; ; i++) {
    const res = await failingAt("hook_key_live", () =>
      f(`${app}/__test/session`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: "{}",
        redirect: "manual",
      }),
    );
    const reason = res.status === 404 ? await refusalOf(res, true) : null;
    if (res.status !== 404) await res.body?.cancel();
    if (reason === "bad_input") return;
    const wait = KEY_LIVE_WAITS_MS[i];
    if (res.status !== 404 || reason !== null || wait === undefined)
      throw tagFail(
        new Error(`hook_key_live: HTTP ${res.status}`),
        "hook_key_live",
        res.status,
        reason,
      );
    await ctx.io.sleep(wait);
  }
}

/**
 * Only the status (and, for test_session, the refusal reason): a body can
 * carry the install's own error text. A failure is tagged at `at` (#995).
 */
async function call(
  f: typeof fetch,
  url: string,
  init: RequestInit,
  at: JobFailPoint,
  want: number[],
): Promise<Response> {
  const res = await failingAt(at, () =>
    f(url, { ...init, redirect: "manual" }),
  );
  if (!want.includes(res.status)) {
    // refusalOf reads the body; every other failure only cancels it.
    let reason: TestHookRefusal | null = null;
    if (at === "test_session" && res.status === 404)
      reason = await refusalOf(res);
    else await res.body?.cancel();
    throw tagFail(
      new Error(`${at}: HTTP ${res.status}`),
      at,
      res.status,
      reason,
    );
  }
  return res;
}

/**
 * The job's R26 body: C6's RedlineCredsSchema over jobs.args, with the
 * row's request id. A body that does not parse is refused (invalid_state,
 * terminal).
 */
export function redlineArgs(job: JobRow): RedlineCreds {
  const r = RedlineCredsSchema.safeParse({
    ...argsOf(job),
    requestId: job.request_id,
  });
  if (!r.success) throw refused("the redline_creds args do not parse");
  return r.data;
}

export async function redlineCreds(
  ctx: CreateCtx,
  step: WorkflowStep,
  jobId: string,
  job: ManageJob,
): Promise<void> {
  const kind: JobKind = "redline_creds";
  const steps = jobStepsFor(kind, job.args);
  if (steps.includes("revoke"))
    await jobStep(ctx, step, jobId, "revoke", REDLINE_STEP, () =>
      revokeAll(ctx, jobId, job),
    );
  else if (steps.includes("mint"))
    await jobStep(ctx, step, jobId, "rotate_hook_key", REDLINE_STEP, () =>
      rotateMintSeal(ctx, jobId, job),
    );
  else
    await jobStep(ctx, step, jobId, "rotate_hook_key", REDLINE_STEP, () =>
      rotateHookKeyOnly(ctx, jobId, job),
    );
}

type Session = {
  f: typeof fetch;
  app: string;
  installId: string;
  hookKey: string;
  asAdmin: (init?: RequestInit) => RequestInit;
};

// A shared run has no dedicated script. Rotate its encrypted hook key under
// the same D1 fence as its signed lease, job, login state and routing epoch.
// Never mutate workspace()'s cached plaintext or reuse a loopback fetcher.
async function rotateShared(
  ctx: CreateCtx,
  jobId: string,
  install: InstallRowLite,
  proof: boolean,
) {
  const id = install.id;
  const gateway = ctx.env.REDLINE_APP;
  const { data, row } = await workspace(ctx.env, id, "serve");
  const v = data.tenant.vars;
  const role = v.REDLINE_ROLE as RunWorkspaceRole;
  const attempt = v.REDLINE_ATTEMPT;
  const registered = v.REDLINE_SIGNUP !== undefined;
  const mode = !registered
    ? "run"
    : v.REDLINE_ROLE === undefined
      ? "interactive"
      : proof
        ? "replacement"
        : "retained";
  let slug: string;
  try {
    slug = registered
      ? registeredSlug(v)
      : runWorkspaceSlug(role, attempt ?? "");
  } catch {
    throw refused("wrong shared fixture identity");
  }
  const policy = registered ? null : runWorkspaceSpec(role);
  if (
    !gateway ||
    !ctx.env.REDLINE_CONTROL ||
    (!registered && !attempt) ||
    install.slug !== slug ||
    v.APP_HOST !== install.app_host ||
    v.APP_HOST !== install.slug + "." + STAGING_APP ||
    (policy && v.TEST_DOMAIN !== policy.testDomain) ||
    v.TEST_HOOKS !== "1" ||
    (mode !== "replacement" &&
      mode !== "retained" &&
      v.REDLINE_VERSION !== install.version) ||
    (policy && v.TIER !== policy.tier)
  )
    throw refused("wrong shared fixture identity");
  const hookKey = newSecret();
  const tenant = { ...data.tenant, vars: { ...v, TEST_HOOK_KEY: hookKey } };
  const next = await seal(ctx.env, { ...data, tenant });
  const db = ctx.env.PLATFORM_DB;
  const rotated = await db.batch([
    db
      .prepare(sharedRotation(mode))
      .bind(
        ctx.io.now(),
        id,
        row.row_version,
        install.version,
        install.slug,
        jobId,
        registered ? v.REDLINE_SIGNUP : REDLINE_ACTOR,
        registered ? Number(v.REDLINE_GENERATION) : attempt,
        row.sealed,
      ),
    db
      .prepare(
        "UPDATE shared_workspaces SET sealed=? WHERE install_id=? AND changes()=1",
      )
      .bind(next, id),
    ...(mode === "retained"
      ? [db.prepare(ADVANCE_RETAINED_VERSION).bind(row.row_version, id)]
      : []),
  ]);
  // A stale or missing role proof is left for the next scheduler probe.
  if (!rotated.slice(0, 2).every((r) => r.meta.changes > 0))
    throw refused("shared fixture changed");
  const app = "https://" + install.app_host;
  const f: typeof fetch = async (input, init) => {
    const req = new Request(input, { ...init, redirect: "manual" });
    if (new URL(req.url).origin !== app) throw refused("wrong fixture host");
    return (await gateway.forTenant({ TENANT: tenant })).fetch(req);
  };
  await keyLive(ctx, f, app, hookKey);
  return { f, app, installId: id, hookKey, testDomain: v.TEST_DOMAIN };
}

/**
 * The checks, the token check (`refuse`), and a fresh TEST_HOOK_KEY proven
 * live on the script. Never opens a session or mints a PAT.
 */
async function rotateHook(ctx: CreateCtx, jobId: string, job: ManageJob) {
  const e = deployEnv(ctx.env.OA_ENV);
  if (e !== "staging")
    throw new ProvisionRefused(
      "redline_creds is staging only",
      "invalid_state",
    );
  const row = await installRow(ctx, job.installId);
  if (!row || row.state !== "active" || row.test_hooks !== 1)
    throw new ProvisionRefused(
      "not an active test-hooks install",
      "invalid_state",
    );
  if (job.shared || row.topology === "shared") {
    if (!job.shared || row.topology !== "shared")
      throw refused("fixture topology changed");
    return rotateShared(ctx, jobId, row, !!job.replacementProof);
  }
  const testDomain = storedVars(row.vars).TEST_DOMAIN;
  if (
    typeof testDomain !== "string" ||
    !REDLINE_TEST_DOMAINS.includes(testDomain)
  )
    throw new ProvisionRefused(
      "the install has no TEST_DOMAIN",
      "invalid_state",
    );
  const script = names(row.id, e).script;
  const app = `https://${row.app_host}`;
  if (!ctx.env.DISPATCHER) throw refused("Dedicated hosting is disabled");
  const f = directFetch(ctx.env.DISPATCHER, { appHost: row.app_host, script });

  if (/^rl-(?:a|b|busa|busb|agents)-g\d+$/.test(row.slug)) {
    const role = await generatedRole(
      ctx.env.PLATFORM_DB,
      row.id,
      row.slug,
      row.topology,
    );
    if (
      !role ||
      row.app_host !== row.slug + "." + STAGING_APP ||
      spec(role).testDomain !== testDomain
    )
      throw refused("wrong fixture registration");
    const health = await call(f, app + "/healthz", {}, "hook_key_live", [200]);
    const h = (await health.json()) as {
      ok?: boolean;
      testHooks?: boolean;
      installId?: string;
      version?: string;
    };
    if (
      h?.ok !== true ||
      h.testHooks !== true ||
      h.installId !== row.id ||
      h.version !== row.version
    )
      throw refused("wrong fixture identity or version");
  }
  // 5.7: redline_creds refuses a near-expiry token, before any write.
  await failingAt("token_check", async () =>
    (
      await provisionerWith(ctx, `ss-${job.signupId ?? jobId}`, jobId)
    ).verifyToken("refuse"),
  );

  // rotate_hook_key: a fresh key, proven live on the script before it is used.
  const hookKey = newSecret();
  await failingAt("hook_key_put", async () =>
    (await cfFor(ctx)).secretPut(
      { kind: "namespace", ns: NAMESPACES[e] },
      script,
      "TEST_HOOK_KEY",
      hookKey,
    ),
  );
  await keyLive(ctx, f, app, hookKey);
  return { f, app, installId: row.id, hookKey, testDomain };
}

/**
 * The checks, the token check (`refuse`), a fresh TEST_HOOK_KEY live on
 * the script, and a session for the suite's admin test user.
 */
async function openSession(
  ctx: CreateCtx,
  jobId: string,
  job: ManageJob,
): Promise<Session> {
  const { f, app, installId, hookKey, testDomain } = await rotateHook(
    ctx,
    jobId,
    job,
  );
  const s = await call(
    f,
    `${app}/__test/session`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${hookKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: `redline-admin@${testDomain}`,
        role: "admin",
      }),
    },
    "test_session",
    [200],
  );
  const cookie = ((await s.json().catch(() => null)) as { cookie?: unknown })
    ?.cookie;
  if (typeof cookie !== "string" || cookie === "")
    throw tagFail(new Error("test session: no cookie"), "test_session");
  const asAdmin = (init: RequestInit = {}): RequestInit => ({
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      cookie: `${SESSION_COOKIE}=${cookie}`,
      "x-oa-request": "1",
    },
  });
  return { f, app, installId, hookKey, asAdmin };
}

/** The install's live PATs, as RedlinePat rows of this install only. */
async function listPats(s: Session): Promise<RedlinePat[]> {
  const l = await call(
    s.f,
    `${s.app}/api/v1/tokens`,
    s.asAdmin(),
    "list_tokens",
    [200],
  );
  const listed = (await l.json().catch(() => null)) as unknown;
  if (!Array.isArray(listed))
    throw tagFail(new Error("list tokens: not a list"), "list_tokens");
  return listed
    .filter(
      (t): t is { id: string; label: string; revokedAt?: unknown } =>
        typeof t?.id === "string" && typeof t?.label === "string",
    )
    .map((t) => ({
      id: t.id,
      installId: s.installId,
      label: t.label,
      revokedAt: typeof t.revokedAt === "number" ? t.revokedAt : null,
    }));
}

/** Revokes this install's live redline-* PATs but `keep`; the count. */
async function revokeRedline(s: Session, keep?: string): Promise<number> {
  const ids = redlinePatsToRevoke(
    s.installId,
    await listPats(s),
    keep === undefined ? undefined : { keep },
  );
  for (const id of ids)
    await call(
      s.f,
      `${s.app}/api/v1/tokens/${encodeURIComponent(id)}`,
      s.asAdmin({ method: "DELETE" }),
      "revoke_token",
      [204, 404],
    );
  return ids.length;
}

/**
 * R26 `revoke: true`: mints and seals nothing; none left revokes nothing.
 * openSession rotates TEST_HOOK_KEY to a key no one is given, which ends the
 * run's hook key with its PAT. Red-line runs on one install never overlap
 * (one suite per rl- install), so this rotation cannot cut off another run.
 */
async function revokeAll(
  ctx: CreateCtx,
  jobId: string,
  job: ManageJob,
): Promise<{ revoked: number }> {
  const s = await openSession(ctx, jobId, job);
  const revoked = await revokeRedline(s);
  // A generation is never published on R26 acceptance alone. A real, fresh
  // admin must see the right tenant, tier, workspace data and bus endpoints.
  const row = await installRow(ctx, job.installId);
  if (row && /^rl-(?:a|b|busa|busb|agents)-g\d+$/.test(row.slug)) {
    const role = await generatedRole(
      ctx.env.PLATFORM_DB,
      row.id,
      row.slug,
      row.topology,
    );
    if (!role) throw refused("unregistered fixture");
    const get = async (path: string) =>
      (
        await call(s.f, s.app + path, s.asAdmin(), "test_session", [200])
      ).json();
    const me = (await get("/api/v1/me")) as {
      user?: { role?: string; email?: string };
      instance?: {
        appUrl?: string;
        tier?: string;
        features?: string[];
        hosted?: boolean;
      };
    };
    if (
      me?.user?.role !== "admin" ||
      me.user.email !== "redline-admin@" + spec(role).testDomain ||
      me.instance?.appUrl !== s.app ||
      me.instance.hosted !== true ||
      me.instance.tier !== storedVars(row.vars).TIER ||
      !me.instance.features?.includes("spaces")
    )
      throw refused("incomplete staging fixture");
    if (spec(role).bus) {
      await get("/api/v1/bus/machines");
      await get("/api/v1/bus/agents");
    }
  }
  return { revoked };
}

async function rotateHookKeyOnly(
  ctx: CreateCtx,
  jobId: string,
  job: ManageJob,
): Promise<{ sealed: boolean }> {
  const j = await readJob(ctx, jobId);
  if (!j) throw refused("no job row");
  const scope =
    j.actor_kind === "oidc" ? parseTestInstallActorKey(j.actor_key) : null;
  if (scope?.mode !== "create")
    throw refused("hookKeyOnly is only for a disposable fixture create run");
  const args = redlineArgs(j);
  if (
    args.revoke !== false ||
    !("hookKeyOnly" in args) ||
    args.hookKeyOnly !== true
  )
    throw refused("not a hookKeyOnly request");
  const { hookKey } = await rotateHook(ctx, jobId, job);
  return {
    sealed: await storeSealed(ctx, jobId, args.recipientKey, { hookKey }, job),
  };
}

async function rotateMintSeal(
  ctx: CreateCtx,
  jobId: string,
  job: ManageJob,
): Promise<{ sealed: boolean }> {
  const j = await readJob(ctx, jobId);
  if (!j) throw refused("no job row");
  if (
    j.actor_kind === "oidc" &&
    (parseTestInstallActorKey(j.actor_key) !== null ||
      j.actor_key.includes(":test-install"))
  )
    throw refused("disposable fixtures never mint an admin PAT");
  if ("hookKeyOnly" in argsOf(j))
    throw refused("hookKeyOnly never enters PAT mint");
  const args = redlineArgs(j);
  if (args.revoke !== false || ("hookKeyOnly" in args && args.hookKeyOnly))
    throw refused("not a mint");
  const { recipientKey } = args;
  const s = await openSession(ctx, jobId, job);

  // A lease can close at any point in mint, including after a successful
  // POST but before the verification request reaches the gateway.
  try {
    return await mintAndSeal(ctx, jobId, job, s, recipientKey);
  } catch (error) {
    if (
      job.shared &&
      (await ctx.env.REDLINE_CONTROL?.compensateMint(s.installId, jobId))
    )
      return { sealed: false };
    throw error;
  }
}

async function mintAndSeal(
  ctx: CreateCtx,
  jobId: string,
  job: ManageJob,
  s: Session,
  recipientKey: string,
) {
  // mint: one PAT, then every other live redline-* PAT of this install.
  await markStep(ctx, jobId, "mint");
  const m = await call(
    s.f,
    `${s.app}/api/v1/tokens`,
    s.asAdmin({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: `${REDLINE_PAT_PREFIX}${jobId}` }),
    }),
    "mint_token",
    [201],
  );
  const minted = (await m.json().catch(() => null)) as {
    id?: unknown;
    token?: unknown;
  } | null;
  const pat = minted?.token;
  if (typeof pat !== "string" || !pat.startsWith("oa_pat_"))
    throw tagFail(new Error("mint token: no token"), "mint_token");
  if (typeof minted?.id !== "string" || minted.id === "")
    throw tagFail(new Error("mint token: no id"), "mint_token");
  await call(
    s.f,
    `${s.app}/api/v1/me`,
    { headers: { authorization: `Bearer ${pat}` } },
    "new_token_check",
    [200],
  );
  await revokeRedline(s, minted.id);

  if (
    await storeSealed(
      ctx,
      jobId,
      recipientKey,
      { pat, hookKey: s.hookKey },
      job,
    )
  )
    return { sealed: true };
  if (
    job.shared &&
    (await ctx.env.REDLINE_CONTROL?.compensateMint(s.installId, jobId))
  )
    return { sealed: false };
  // The job closed under us (an R25 cancel, the sweep): no one can read the
  // PAT, so it is revoked here, before the step ends, never left live.
  await call(
    s.f,
    `${s.app}/api/v1/tokens/${encodeURIComponent(minted.id)}`,
    s.asAdmin({ method: "DELETE" }),
    "revoke_token",
    [204, 404],
  );
  return { sealed: false };
}

async function storeSealed(
  ctx: CreateCtx,
  jobId: string,
  recipientKey: string,
  payload: { hookKey: string; pat?: string },
  job: ManageJob,
): Promise<boolean> {
  // seal: only the ciphertext reaches D1, and only while the job is open.
  await markStep(ctx, jobId, "seal");
  const r = await failingAt("seal", async () => {
    const sealed = await sealTo(recipientKey, JSON.stringify(payload));
    return transient(
      ctx.env.PLATFORM_DB.prepare(
        job.shared && retainedSlug(job.slug) ? SEAL_RETAINED : SEAL_CREDENTIAL,
      )
        .bind(jobId, sealed, ctx.io.now(), job.shared ? 1 : 0)
        .run(),
    );
  });
  if ((r.meta.changes ?? 0) === 0) return false;
  await jobChanged(ctx.env, jobId);
  return true;
}

// Keep independent proofs flat. Nesting the interactive grant inside the
// run grant can exceed D1's SQL expression limit before either branch runs.
export function sharedRotation(
  mode: "interactive" | "retained" | "run" | "replacement",
) {
  const grant =
    mode !== "run"
      ? `SELECT 1 FROM jobs, ${mode === "replacement" ? replacementJob("?1") : mode === "retained" ? retainedJob("?1") : interactiveJob("?1")}
        AND (jobs.id=?6 AND jobs.status='running' AND jobs.install_id=?2)
        AND (f.signup_id=?7 AND f.generation=?8 AND f.signup_id=installs.inputs_hash)`
      : `SELECT 1 FROM staging_fixtures f JOIN jobs j ON j.install_id=f.install_id AND j.signup_id=f.signup_id
        JOIN install_lifecycle l ON l.install_id=j.install_id
        WHERE j.id=?6 AND j.kind='redline_creds' AND j.status='running' AND j.actor_kind='oidc'
        AND j.install_id=?2 AND j.signup_id=installs.inputs_hash
        AND j.actor_key=?7
        AND f.environment='staging' AND f.topology='shared' AND f.role_state='disposable' AND f.role IS NULL
        AND f.provenance='create' AND f.purpose='run' AND f.created_by=?7 AND f.run_id=?8 AND f.slug=?5
        AND f.expires_at>?1 AND f.expiry_started_at IS NULL AND f.lease_id<>'released-'||f.signup_id
        AND l.serving_mode='serving' AND l.deleted_at IS NULL AND l.suspended_at IS NULL`;
  return `UPDATE installs SET row_version=row_version+1,updated_at=?1
      WHERE id=?2 AND row_version=?3 AND topology='shared' AND test_hooks=1 AND state='active'
      AND version=?4 AND slug=?5 AND EXISTS (${grant})
      AND EXISTS (SELECT 1 FROM shared_workspaces w WHERE w.install_id=?2
        AND w.sealed=?9 AND w.login_change IS NULL)`;
}
export const SEAL_CREDENTIAL = `UPDATE jobs SET sealed = ?2, updated_at = ?3 WHERE id = ?1 AND status = 'running'
          AND (?4=0 OR EXISTS (SELECT 1 FROM staging_fixtures f
            WHERE f.signup_id=jobs.signup_id AND f.install_id=jobs.install_id AND f.created_by=jobs.actor_key
            AND f.role_state='disposable' AND f.purpose='run' AND f.topology='shared'
            AND f.expiry_started_at IS NULL AND f.lease_id<>'released-'||f.signup_id AND f.expires_at>?3) OR ${interactiveCredential("?3")})`;

export const SEAL_RETAINED = `UPDATE jobs SET sealed=?2,updated_at=?3 WHERE id=?1 AND status='running'
  AND ?4=1 AND ${retainedCredential("?3")}`;
