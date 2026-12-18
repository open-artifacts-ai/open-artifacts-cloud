import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { retryBackoff } from "@oa/provision";
import { STAGING_TEST_DOMAIN } from "@oa/provision/names";
import type { InstallDetail } from "@oa/provisioning-contract";
import {
  HOOK_BUDGET,
  proveStagingHook,
} from "../../../scripts/ops/staging-hook-probe.ts";
import {
  BusError,
  busState,
  connectRequest,
  mintMachine,
  openBusSocket,
  revokeMachines,
} from "./bus.ts";
import { directoryChange } from "./coordination.ts";
import { boundFetch, InfraError } from "./fetch-timeout.ts";
import { claimCappedSlot, wrongKeyLedger } from "./hook-ledger-compat.ts";
import {
  BUS_A,
  BUS_B,
  BUS_PAIR_LOG_FILE,
  BUS_PAIR_REVOKE_WAIT_MS,
  BUS_PAIR_SIDES_FILE,
  BUS_PAIR_STARTED_FILE,
  type BusPair,
  busPairEnded,
  busPairSides,
  CASE_JOB_WITHIN_MS,
  ensureResumed,
  type PairSide,
  waitBusPair,
  writeBusPair,
  writeBusPairError,
} from "./hosted-bus.ts";
import {
  AUDIENCES,
  type AudienceKey,
  jwtSource,
  mask,
  OIDC_FILES,
  writeSecretFile,
} from "./oidc.ts";
import {
  type BusIo,
  bringUpgrade,
  type CredsOut,
  desc,
  mintCreds,
  oidcCreate,
  ownDetail,
  POLL_MS,
  ProbeFail,
  type ProvIo,
  provConfig,
  Run,
  revokeCreds,
  sidesOf,
  stagedVersion,
} from "./provisioning.ts";
import { gitSchemaOf } from "./schema.ts";
import { newRecipient, openSealed, parseCreds } from "./seal.ts";
import {
  addresses,
  fixtureTargets,
  readSecretFile,
  secretFileName,
} from "./targets.ts";
import { holdSocket } from "./ws.ts";

// The live wiring of src/provisioning.ts: real fetch (bounded), the wall
// clock, and the OIDC JWT files in secretsDir. Used by the live suite
// (live/provisioning.test.ts) and the workflow's bring-up and revoke steps
// (scripts/provisioning.ts).

export interface RawTargets {
  secretsDir: string;
  a: { name: string; installId: string; app: string };
  b: { name: string; installId: string; app: string };
}

/**
 * Where a side's R26 cred lives: the suite's own path (targets.ts reads
 * <secretsDir>/REDLINE_<NAME>_<KIND> for the target's name, rl-a not a).
 */
export const credFile = (
  t: RawTargets,
  k: "a" | "b",
  kind: "PAT" | "HOOK_KEY",
): string => join(t.secretsDir, secretFileName(t[k].name, kind));

/** The ids and origins of rl-a and rl-b, and secretsDir, from REDLINE_TARGETS. */
export function rawTargets(json: string | undefined): RawTargets {
  if (!json) throw new Error("REDLINE_TARGETS is not set");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("REDLINE_TARGETS is not JSON");
  }
  const side = (k: "a" | "b") => {
    const v = raw[k] as
      | { name?: unknown; installId?: unknown; app?: unknown }
      | undefined;
    if (
      typeof v?.name !== "string" ||
      v.name === "" ||
      typeof v.installId !== "string" ||
      typeof v.app !== "string"
    )
      throw new Error(
        `REDLINE_TARGETS: ${k}.name, ${k}.installId and ${k}.app are required`,
      );
    return { name: v.name, installId: v.installId, app: new URL(v.app).origin };
  };
  if (typeof raw.secretsDir !== "string" || !raw.secretsDir)
    throw new Error("REDLINE_TARGETS: secretsDir is required");
  return { secretsDir: raw.secretsDir, a: side("a"), b: side("b") };
}

const out = (s: string) => process.stdout.write(s);

export { mask };

const SESSION_COOKIE = "__Host-oa_session";

/**
 * The live bus seam of P51 (src/provisioning.ts BusIo): on rl-l, with the
 * creds R26 sealed for it. The session is the suite's admin test user's
 * (POST /__test/session with rl-l's hook key), the machine the device flow's
 * (approved in the browser form by that session), the socket a real
 * GET /bus/connect held open. No token is ever put in a message.
 */
export function liveBusIo(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = boundFetch(globalThis.fetch),
): BusIo {
  const m = mask(env);
  return {
    async open({ app, pat, hookKey, installId, version, runId }) {
      const site = { app, fetch: fetchImpl };
      if ((await busState(site, pat)) === "off") return "off";
      await proveStagingHook({ app, installId, version, runId }, hookKey, {
        fetch: fetchImpl,
        now: Date.now,
        wait: retryBackoff,
        pace: (origin, deadline) =>
          claimCappedSlot(wrongKeyLedger(origin), {
            deadline,
            now: Date.now,
            sleep: retryBackoff,
          }),
        record: (line) => out(line + "\n"),
      });
      // Single-shot, on purpose: this call is outside the hook ledger and
      // transportFetch's paced retry, so a retry would spend an RL_ANON slot
      // nothing counts (#155).
      const res = await fetchImpl(`${app}/__test/session`, {
        method: "POST",
        redirect: "manual",
        headers: {
          authorization: `Bearer ${hookKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: `redline-admin@${STAGING_TEST_DOMAIN}`,
          role: "admin",
        }),
      });
      const j = (await res.json().catch(() => null)) as {
        cookie?: unknown;
      } | null;
      if (res.status !== 200 || typeof j?.cookie !== "string")
        throw new ProbeFail(`P51: rl-l's session hook answered ${res.status}`);
      m(j.cookie);
      const label = `redline-p51-${Date.now().toString(36)}`;
      const token = await mintMachine(
        site,
        `${SESSION_COOKIE}=${j.cookie}`,
        label,
      ).catch((e) => {
        throw new ProbeFail(
          e instanceof BusError ? `P51: ${e.message}` : "P51: no machine token",
        );
      });
      m(token);
      const held = await openBusSocket(app, token).catch((e) => {
        throw new ProbeFail(
          e instanceof BusError ? `P51: ${e.message}` : "P51: no bus socket",
        );
      });
      if (held.status !== 101)
        throw new ProbeFail(
          `P51: before the suspend, rl-l's bus upgrade answered ${held.status}, want 101`,
        );
      const extra: { destroy: () => void }[] = [];
      return {
        closed: held.closed,
        async connect() {
          const h = await holdSocket(connectRequest(app, token));
          extra.push(h);
          return h.status;
        },
        async cleanup() {
          held.destroy();
          for (const h of extra) h.destroy();
          // rl-l is deleted by the chain's tail; this only keeps the
          // machine list tidy while it lives. Never fails the case.
          await revokeMachines(site, pat, label).catch(() => 0);
        },
      };
    },
  };
}

export function liveRun(
  env: Record<string, string | undefined>,
  t: RawTargets,
): Run {
  const m = mask(env);
  const src = (k: AudienceKey) =>
    jwtSource(join(t.secretsDir, OIDC_FILES[k]), AUDIENCES[k], {
      env,
      onMint: m,
    });
  const patFile = credFile(t, "a", "PAT");
  const io: ProvIo = {
    mask: m,
    fetch: boundFetch(globalThis.fetch),
    now: Date.now,
    wait: retryBackoff,
    jwt: src("provisioning"),
    stgInventoryJwt: src("stagingInventory"),
    schemaOf: gitSchemaOf,
    bus: liveBusIo(env),
    rlAPat: existsSync(patFile)
      ? () => readSecretFile(patFile, secretFileName(t.a.name, "PAT"))
      : undefined,
  };
  return new Run(provConfig(env, t), io);
}

/** Mints one JWT per key into secretsDir (0600), masking each. */
export async function mintFiles(
  env: Record<string, string | undefined>,
  dir: string,
  keys: readonly AudienceKey[],
): Promise<void> {
  for (const k of keys) {
    // A fresh mint: jwtSource re-mints because the file is absent.
    const file = join(dir, OIDC_FILES[k]);
    if (existsSync(file)) throw new Error(`${OIDC_FILES[k]} already exists`);
    await jwtSource(file, AUDIENCES[k], { env, onMint: mask(env) })();
  }
}

/** How long a new TEST_HOOK_KEY may take to reach the edge (#bring-up). */
export const HOOK_KEY_WITHIN_MS = HOOK_BUDGET;
export async function waitHookKey(
  run: Run,
  app: string,
  key: string,
  pace: (app: string, deadline: number) => Promise<unknown> = (a, deadline) =>
    claimCappedSlot(wrongKeyLedger(a), {
      deadline,
      now: run.io.now,
      sleep: run.io.wait,
    }),
  within = HOOK_KEY_WITHIN_MS,
  installId = [run.c.rlA, run.c.rlB].find((t) => t.app === app)?.id,
): Promise<void> {
  if (!installId) throw new InfraError("unknown staging fixture");
  try {
    await proveStagingHook(
      { app, installId, version: run.c.version, runId: run.c.runId },
      key,
      {
        fetch: run.io.fetch,
        now: run.io.now,
        wait: run.io.wait,
        pace,
        record: (line) => out(line + "\n"),
      },
      within,
    );
  } catch (e) {
    throw new InfraError((e as Error).message);
  }
}

/** The red-line billing fixture: rl-a Team (T19), rl-b Business (#2169). */
export const TIER_FIXTURE = { a: "team", b: "business" } as const;

/**
 * Reads the install's tier from its own GET /api/v1/me with its new PAT
 * (instance.tier) and fails as infra unless it is the fixture's. No hook, no
 * new endpoint; a GET, so the run's read retries apply.
 */
export async function checkTier(
  run: Run,
  slug: string,
  app: string,
  pat: string,
  want: string,
): Promise<void> {
  const r = await run.raw(`${app}/api/v1/me`, {
    auth: { bearer: pat },
    read: true,
  });
  if (r.status !== 200)
    throw new InfraError(
      `GET /api/v1/me answered ${r.status || "nothing"}, so the tier of ${slug} is unknown`,
    );
  const tier = (r.json as { instance?: { tier?: unknown } } | null)?.instance
    ?.tier;
  if (tier !== want)
    throw new InfraError(
      `${slug} is on ${typeof tier === "string" ? tier : "an unknown tier"}, want ${want}: the red-line fixture is rl-a Team, rl-b Business (docs/ops/hosted.md). Fix the staging tier, then rerun.`,
    );
}

/** One install of the pair by its exact slug (R2 q, then the slug itself); null when none is live. */
async function findBySlug(
  run: Run,
  slug: string,
): Promise<{ id: string; state: string } | null> {
  const r = await run.v1(`/installs?${new URLSearchParams({ q: slug })}`, {
    read: true,
  });
  if (r.status !== 200) throw new ProbeFail(`R2 q=${slug}: ${desc(r)}`);
  const hit = (
    (r.json as { items?: { id: string; slug: string; state: string }[] })
      .items ?? []
  ).filter(
    (i) => i.slug === slug && !["deleted", "deleting"].includes(i.state),
  );
  if (hit.length > 1)
    throw new ProbeFail(`R2: ${hit.length} live ${slug} rows`);
  return hit[0] ?? null;
}

/** R3 for one install of the pair: active, test hooks on, both hosts set. */
async function pairSide(run: Run, id: string, slug: string): Promise<PairSide> {
  const d = await ownDetail(run, id);
  if (d.status !== 200) throw new ProbeFail(`R3 ${slug}: ${desc(d)}`);
  const i = d.json as InstallDetail;
  if (i.id !== id || i.slug !== slug)
    throw new ProbeFail(`${id} is ${i.slug}, not ${slug}`);
  if (i.state !== "active")
    throw new ProbeFail(`${slug} is ${i.state}, want active`);
  if (i.testHooks !== true)
    throw new ProbeFail(`${slug}: testHooks is not true`);
  if (!i.appHost || !i.contentHost || !i.version)
    throw new ProbeFail(`${slug}: no app host, content host or version`);
  return {
    name: slug,
    installId: id,
    app: `https://${i.appHost}`,
    content: `https://${i.contentHost}`,
    version: i.version,
  };
}

/**
 * The hosted bus pair's bring-up (cloud #202): rl-busa and rl-busb, red-line's
 * own installs, each made the same way. Created over OIDC at the release under
 * test when there is none (an rl- slug, testHooks, the STAGING_TEST_DOMAIN
 * owner: oidcCreate, as rl-l), resumed when a cut-off run left it suspended,
 * and upgraded to the release (bringUpgrade). Then R26 on each: the creds go
 * to secretsDir as REDLINE_RL_BUSA_* and REDLINE_RL_BUSB_*, the new hook keys
 * must be accepted (waitHookKey, paced), and the pair file is written. The two
 * installs run at the same time; every failure names its install.
 */
export async function bringUpBusPair(
  run: Run,
  dir: string,
  recipient: { publicKey: string; open: (sealed: string) => Promise<CredsOut> },
  pace?: (app: string, deadline: number) => Promise<unknown>,
): Promise<BusPair> {
  const snapshot = fixtureTargets();
  const ready = async (
    slug: typeof BUS_A | typeof BUS_B,
    tag: string,
  ): Promise<string> => {
    if (snapshot) {
      const binding = snapshot.bindings[slug];
      if (!binding) throw new ProbeFail("missing leased bus role");
      const side = await pairSide(run, binding.installId, binding.slug);
      const expected = addresses(binding);
      if (
        side.version !== run.c.version ||
        side.app !== expected.app ||
        side.content !== expected.content
      )
        throw new ProbeFail("wrong leased bus identity");
      return binding.installId;
    }
    const found = await findBySlug(run, slug);
    if (!found) {
      const a = run.accepted(
        await run.v1("/installs", {
          body: oidcCreate(run, slug, run.rid(`${tag}-create`), run.c.version),
        }),
        `${slug} create`,
      );
      await run.done(a.job.id, `${slug} create`);
      out(`${slug}: created (${run.c.version})\n`);
      return a.install.id;
    }
    if (found.state === "suspended") {
      const a = run.accepted(
        await run.v1(`/installs/${found.id}/resume`, {
          body: { requestId: run.rid(`${tag}-left-suspended`) },
        }),
        `${slug} resume`,
      );
      await run.done(a.job.id, `${slug} resume`);
      out(`${slug}: resumed (a run left it suspended)\n`);
    }
    out(
      `${slug}: ${await bringUpgrade(run, found.id, slug)} (${run.c.version})\n`,
    );
    return found.id;
  };
  // Recorded before its R26, so the run's revoke finds every install that
  // may hold this run's creds, even when the pair never got ready.
  const sides: PairSide[] = [];
  const one = async (
    id: string,
    slug: typeof BUS_A | typeof BUS_B,
  ): Promise<PairSide> => {
    const physical = snapshot?.bindings[slug]?.slug ?? slug;
    const side = { ...(await pairSide(run, id, physical)), name: slug };
    if (
      side.app !== `https://${physical}.open-artifacts-staging.app` ||
      side.content !== `https://${physical}.open-artifacts-staging.page` ||
      side.version !== run.c.version
    )
      throw new ProbeFail("unexpected physical bus host");
    sides.push(side);
    writeFileSync(join(dir, BUS_PAIR_SIDES_FILE), JSON.stringify(sides), {
      mode: 0o600,
    });
    const c = await mintCreds(run, id, slug, recipient);
    writeSecretFile(join(dir, secretFileName(slug, "PAT")), c.pat);
    writeSecretFile(join(dir, secretFileName(slug, "HOOK_KEY")), c.hookKey);
    out(`${slug}: R26 creds written\n`);
    await waitHookKey(
      run,
      side.app,
      c.hookKey,
      pace,
      HOOK_KEY_WITHIN_MS,
      side.installId,
    );
    out(`${slug}: the new hook key is accepted\n`);
    return side;
  };
  const named = (slug: string) => (e: unknown) => {
    const msg = errText(e);
    if (e instanceof Error) {
      if (!msg.startsWith(`${slug}:`)) e.message = `${slug}: ${msg}`;
      throw e;
    }
    throw new Error(`${slug}: ${msg}`);
  };
  // Both always awaited to the end, as bringUp's two chains.
  const [a, b] = await Promise.allSettled([
    ready(BUS_A, "busa")
      .then((id) => one(id, BUS_A))
      .catch(named(BUS_A)),
    ready(BUS_B, "busb")
      .then((id) => one(id, BUS_B))
      .catch(named(BUS_B)),
  ]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  const pair = { busa: a.value, busb: b.value };
  writeBusPair(dir, pair);
  return pair;
}

/** scripts/provisioning.ts, which runs `bus-pair` in the child. */
const PROVISIONING_SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "../scripts/provisioning.ts",
);

/**
 * Starts the pair's bring-up (`provisioning bus-pair`, runBusPair) as a
 * detached child of this step: its output goes to BUS_PAIR_LOG_FILE (the
 * revoke prints it), its pid to BUS_PAIR_STARTED_FILE (the revoke stops only
 * that process, if it is still going at its bound). A spawn that fails is
 * written as the pair's error. Never throws.
 */
export function spawnBusPair(t: RawTargets): void {
  try {
    const log = openSync(join(t.secretsDir, BUS_PAIR_LOG_FILE), "a", 0o600);
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        PROVISIONING_SCRIPT,
        "bus-pair",
      ],
      { detached: true, stdio: ["ignore", log, log], env: process.env },
    );
    child.unref();
    if (!child.pid) throw new Error("no pid");
    writeFileSync(join(t.secretsDir, BUS_PAIR_STARTED_FILE), `${child.pid}\n`, {
      mode: 0o600,
    });
    out(`bus pair: started (pid ${child.pid})\n`);
  } catch (e) {
    writeBusPairError(t.secretsDir, `not started: ${errText(e)}`);
    out("bus pair: not started\n");
  }
}

/**
 * The child's whole job (`provisioning bus-pair`): bringUpBusPair with its
 * own Run and recipient; a failure is written as the pair's error, so the
 * pair file or the error file always marks its end.
 */
export async function runBusPair(
  env: Record<string, string | undefined>,
  t: RawTargets,
  run: Run = liveRun(env, t),
  pace?: (app: string, deadline: number) => Promise<unknown>,
): Promise<void> {
  const m = mask(env);
  const r = await newRecipient();
  const open = async (sealed: string): Promise<CredsOut> => {
    const c = parseCreds(await openSealed(r, sealed));
    m(c.pat);
    m(c.hookKey);
    return c;
  };
  try {
    await bringUpBusPair(
      run,
      t.secretsDir,
      { publicKey: r.publicKey, open },
      pace,
    );
    out("bus pair: ready\n");
  } catch (e) {
    const why = errText(e);
    writeBusPairError(t.secretsDir, why);
    out(`bus pair: not ready: ${why}\n`);
  }
}

/**
 * The workflow's bring-up (P24, R26): upgrade rl-a and rl-b, then mint their
 * creds, the two installs at the same time (#1730: the two upgrades are about
 * 2:00 and 1:38 when taken one after the other). Each install is its own
 * chain (upgrade, then R26 mint, then its two files); both are always awaited
 * to the end, so a failing install never leaves the other's job unwatched. Any
 * failure fails the bring-up, and each failure line starts with the install's
 * slug. `run` is a seam for tests (default: the live wiring).
 */
export async function bringUp(
  env: Record<string, string | undefined>,
  t: RawTargets,
  run: Run = liveRun(env, t),
  pace?: (app: string, deadline: number) => Promise<unknown>,
  startPair: (t: RawTargets) => void = spawnBusPair,
): Promise<void> {
  const snapshot = fixtureTargets(env.REDLINE_FIXTURES);
  const m = mask(env);
  const r = await newRecipient();
  const open = async (sealed: string): Promise<CredsOut> => {
    const c = parseCreds(await openSealed(r, sealed));
    m(c.pat);
    m(c.hookKey);
    return c;
  };
  const one = async (name: "a" | "b", side: RawTargets["a"]): Promise<void> => {
    const slug = `rl-${name}`;
    try {
      const binding = snapshot?.bindings[slug as "rl-a" | "rl-b"];
      if (
        side.name !== slug ||
        side.app !==
          `https://${binding?.slug ?? slug}.open-artifacts-staging.app` ||
        (snapshot && binding?.installId !== side.installId)
      )
        throw new ProbeFail("fixture handoff changed");
      const how = await bringUpgrade(
        run,
        side.installId,
        binding?.slug ?? slug,
        !!binding,
      );
      out(`${slug}: ${how} (${run.c.version})\n`);
      const c = await mintCreds(run, side.installId, slug, {
        publicKey: r.publicKey,
        open,
      });
      writeSecretFile(credFile(t, name, "PAT"), c.pat);
      writeSecretFile(credFile(t, name, "HOOK_KEY"), c.hookKey);
      out(`${slug}: R26 creds written\n`);
      // Before the suite or the t19 hand-off reads the key.
      await waitHookKey(
        run,
        side.app,
        c.hookKey,
        pace,
        HOOK_KEY_WITHIN_MS,
        side.installId,
      );
      out(`${slug}: the new hook key is accepted\n`);
      await checkTier(run, slug, side.app, c.pat, TIER_FIXTURE[name]);
      out(`${slug}: tier is ${TIER_FIXTURE[name]}\n`);
    } catch (e) {
      const msg = errText(e);
      if (!(e instanceof Error)) throw new Error(`${slug}: ${msg}`);
      // The error keeps its kind (an InfraError stays one) and gains the slug.
      if (!msg.startsWith(`${slug}:`)) e.message = `${slug}: ${msg}`;
      throw e;
    }
  };
  // Start the pair in parallel. In active mode a full run must prove both
  // leased bus keys before its admission marker and the T19 handoff. The
  // observation path retains the independent bus lane's existing wait.
  const sides = sidesOf(env);
  if (sides.includes("b")) startPair(t);
  const done = await Promise.allSettled(
    sides.map((s) => one(s, s === "a" ? t.a : t.b)),
  );
  const failed = done.filter(
    (d): d is PromiseRejectedResult => d.status === "rejected",
  );
  if (failed.length === 0) {
    if (snapshot && sides.includes("b")) {
      const { busa, busb } = await waitBusPair(t.secretsDir);
      for (const [role, side] of [
        [BUS_A, busa],
        [BUS_B, busb],
      ] as const) {
        const b = snapshot.bindings[role];
        if (
          !b ||
          side.installId !== b.installId ||
          side.version !== run.c.version ||
          side.app !== addresses(b).app ||
          side.content !== addresses(b).content
        )
          throw new ProbeFail("bus pair handoff changed");
      }
    }
    return;
  }
  for (const f of failed.slice(1)) out(`${errText(f.reason)}\n`);
  throw failed[0]?.reason;
}

const errText = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * Before the revoke: waits for the pair's process to end (its pair or error
 * file), up to `within`; one still going then is stopped by its own pid (the
 * one spawnBusPair started, nothing else), so nothing mints after the revoke
 * reads which installs to revoke. Then prints its log, without workflow
 * command lines. No-op when no pair was started.
 */
export async function awaitPairEnd(
  dir: string,
  within = BUS_PAIR_REVOKE_WAIT_MS,
  o: { wait?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<void> {
  const started = join(dir, BUS_PAIR_STARTED_FILE);
  if (!existsSync(started)) return;
  const wait =
    o.wait ??
    ((ms: number) => directoryChange(dir, ms, () => busPairEnded(dir)));
  const now = o.now ?? Date.now;
  const end = now() + within;
  while (!busPairEnded(dir) && now() < end) await wait(POLL_MS);
  if (!busPairEnded(dir)) {
    const pid = Number(readFileSync(started, "utf8").trim());
    if (Number.isSafeInteger(pid) && pid > 0)
      try {
        process.kill(pid, "SIGTERM");
        out(
          `bus pair: still going after ${Math.round(within / 60_000)} min, stopped (pid ${pid})\n`,
        );
      } catch {
        // Already gone.
      }
  }
  const log = join(dir, BUS_PAIR_LOG_FILE);
  if (existsSync(log))
    for (const l of readFileSync(log, "utf8").split("\n"))
      if (l && !l.startsWith("::")) out(`bus pair log: ${l.slice(0, 300)}\n`);
}

/** The workflow's last step: R26 revoke on rl-a and rl-b; both run, any failure fails. */
export async function revokeAll(
  env: Record<string, string | undefined>,
  t: RawTargets,
  o: { run?: Run; now?: () => number; deadline?: number } = {},
): Promise<number> {
  const run = o.run ?? liveRun(env, t);
  const now = o.now ?? Date.now;
  const deadline = o.deadline ?? jobDeadline(env);
  let failed = 0;
  // rl-a and rl-b first, as ever: their own bound (JOB_WITHIN_MS each). A
  // smoke gate (REDLINE_SIDES=a) minted rl-a's only, so it revokes rl-a's.
  const standing = sidesOf(env);
  for (const [name, side] of [
    ["a", t.a],
    ["b", t.b],
  ] as const) {
    if (!standing.includes(name)) continue;
    const set = fixtureTargets(env.REDLINE_FIXTURES);
    const bound = set?.bindings[`rl-${name}`];
    if (
      set &&
      (!bound ||
        bound.installId !== side.installId ||
        addresses(bound).app !== side.app)
    ) {
      failed++;
      out(`rl-${name}: refusing revoke on a changed fixture binding\n`);
      continue;
    }
    const f = credFile(t, name, "PAT");
    const pat = existsSync(f)
      ? readSecretFile(f, secretFileName(side.name, "PAT"))
      : undefined;
    try {
      await revokeCreds(run, side.installId, `rl-${name}`, side.app, pat);
      out(`rl-${name}: R26 revoked\n`);
    } catch (e) {
      failed++;
      out(`rl-${name}: revoke failed: ${(e as Error).message}\n`);
    }
  }
  // The hosted bus pair (cloud #202), only in what the job has left before
  // its deadline: its end (a late mint is revoked too), rl-busb resumed if
  // something left it suspended (OA Bus M3), then each R26 revoke. Not gating
  // for one release, so a pair revoke that fails or has no time left warns,
  // loudly, and doesn't fail the step: the next run's R26 mint revokes it.
  if (!existsSync(join(t.secretsDir, BUS_PAIR_STARTED_FILE)))
    return failed ? 1 : 0;
  const left = () => deadline - now();
  const noTime = (names: string) =>
    out(
      `::warning::${names} R26 not revoked: no time left; the next run's mint revokes them\n`,
    );
  if (left() < MIN_PAIR_REVOKE_MS) {
    noTime(`${BUS_A}/${BUS_B}`);
    return failed ? 1 : 0;
  }
  await awaitPairEnd(
    t.secretsDir,
    Math.min(BUS_PAIR_REVOKE_WAIT_MS, left() - MIN_PAIR_REVOKE_MS),
    { now },
  );
  const sides = busPairSides(t.secretsDir);
  const busb = sides.find((s) => s.name === BUS_B);
  if (busb && left() >= 2 * MIN_PAIR_REVOKE_MS)
    await ensureResumed(
      run,
      busb.installId,
      busb.name,
      Math.min(CASE_JOB_WITHIN_MS, left() - MIN_PAIR_REVOKE_MS),
      out,
    );
  for (const [i, side] of sides.entries()) {
    if (left() < MIN_PAIR_REVOKE_MS) {
      noTime(
        sides
          .slice(i)
          .map((s) => s.name)
          .join("/"),
      );
      break;
    }
    const f = join(t.secretsDir, secretFileName(side.name, "PAT"));
    const pat = existsSync(f)
      ? readSecretFile(f, secretFileName(side.name, "PAT"))
      : undefined;
    try {
      await revokeCreds(run, side.installId, side.name, side.app, pat, left());
      out(`${side.name}: R26 revoked\n`);
    } catch (e) {
      out(
        `::warning::${side.name}: R26 revoke failed: ${(e as Error).message}; the next run's mint revokes it\n`,
      );
    }
  }
  return failed ? 1 : 0;
}

/** The redline job's timeout (redline-staging.yml) and the margin the revoke keeps under it. */
export const REDLINE_JOB_MS = 150 * 60_000;
export const REVOKE_MARGIN_MS = 5 * 60_000;
/** Less than this left: a pair revoke isn't started. */
export const MIN_PAIR_REVOKE_MS = 2 * 60_000;

/**
 * When the revoke must be done: the job's start + REDLINE_JOB_MS -
 * REVOKE_MARGIN_MS. The start is REDLINE_JOB_STARTED_AT (epoch ms) when set,
 * else this runner VM's boot (now - uptime): a GitHub-hosted VM boots for its
 * job, never after it starts, so the deadline is never later than the job's.
 */
export function jobDeadline(
  env: Record<string, string | undefined>,
  now: number = Date.now(),
  uptimeSec: number = uptime(),
): number {
  const set = Number(env.REDLINE_JOB_STARTED_AT);
  const start = Number.isFinite(set) && set > 0 ? set : now - uptimeSec * 1000;
  return start + REDLINE_JOB_MS - REVOKE_MARGIN_MS;
}

/**
 * The staging-first record: once rl-a's and rl-b's /healthz both report
 * REDLINE_RELEASE, writes it (X.Y.Z) to `file` for the
 * redline-staged-version artifact.
 */
export async function writeStagedVersion(
  env: Record<string, string | undefined>,
  t: RawTargets,
  file: string,
): Promise<void> {
  const sides = sidesOf(env);
  const v = await stagedVersion(liveRun(env, t), sides);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${v}\n`);
  out(`${sides.map((s) => `rl-${s}`).join(" and ")} report ${v}\n`);
}
