// The Provisioning API's scheduler duties (design v7 5.8), run on the */2
// tick after the revoke tick and the directory sync. The fleet rollout runs
// on its events (cloud #264, wake.ts). Where the canary smoke is required
// the tick runs no fleet and keeps only its alert marks (fleetMarks,
// in the alerts duty). Where it is off the tick keeps its fleet
// duty: the passive soak is a timer by design.
import { ALERT_KEYS } from "@oa/provisioning-contract/enum-values";
import { trialRemindersDue } from "../trial-reminder.js";
import {
  activeAlertKeys,
  alertFor,
  factsOf,
  prodcleanReport,
  stepAlert,
} from "./alerts.js";
import { alertConditions, signupDailyCap } from "./conditions.js";
import { contactsDue } from "./contacts.js";
import { type ProvapiEnv, within } from "./env.js";
import { reconcileFixtures } from "./fixture-roles.js";
import {
  type FleetOptions,
  fleetMarks,
  fleetSmokeMode,
  fleetTick,
} from "./fleet.js";
import { type HealthProbe, healthDue } from "./health.js";
import { prune } from "./prune.js";
import { purgeDue } from "./purge.js";
import { type Duty, type DutyOutcome, dutyCategory, runDuties } from "./run.js";
import { signupsDue } from "./signups.js";
import { soloStartMissingAlert } from "./solo-start.js";
import { EXPIRY_TIMEOUT_MS, expiryPass } from "./staging-fixtures.js";
import { type SweepDeps, sweep } from "./sweep.js";
import {
  TELEMETRY_BUDGET_MS,
  type TelemetryProbe,
  telemetryDue,
} from "./telemetry.js";

export { SCHEDULER_TICK_KEY } from "@oa/provisioning-contract/state";
export type { ProvapiEnv } from "./env.js";
export { writeTick } from "./run.js";

/**
 * The serial duties take at most 119.5 s. Staging fixtures run alongside them (the fleet's 25 s
 * only where the smoke is off). Ticks may still overlap (a slow D1 call);
 * every duty's writes are guarded for that.
 */
export const DUTY_TIMEOUT_MS = {
  sweep: 20_000,
  signups: 5_000,
  reminders: 4_500,
  contacts: 5_000,
  purge: 10_000,
  health: 20_000,
  fleet: 25_000,
  alerts: 25_000,
  prune: 5_000,
  telemetry: TELEMETRY_BUDGET_MS,
  fixtures: 12_000,
  fixture_expiry: EXPIRY_TIMEOUT_MS,
} as const satisfies Record<Duty["name"], number>;

/**
 * Whether the tick runs the fleet duty: only where the canary smoke is off
 * (FLEET_SMOKE "off"), whose passive soak needs passes at most
 * FLEET_SOAK_GAP_MS apart. Where it is required the fleet moves only
 * on its events (wake.ts).
 */
export const tickRunsFleet = (env: Pick<ProvapiEnv, "FLEET_SMOKE">) =>
  fleetSmokeMode(env.FLEET_SMOKE) === "off";

/** Bound fleetMarks so a slow D1 write never starves alert evaluation. */
export const FLEET_MARKS_TIMEOUT_MS = 5_000;
/** Bound the active-key snapshot so a stalled read falls back to stepping every key. */
export const ACTIVE_KEYS_TIMEOUT_MS = 3_000;

export interface AlertsTickOptions {
  /** Tests only: override the fleetMarks timeout. */
  fleetMarksTimeoutMs?: number;
  /** Tests only: override the activeAlertKeys snapshot timeout. */
  activeKeysTimeoutMs?: number;
}

/** The scheduler opens and clears every alert here, and only here. */
export async function alertsTick(
  env: ProvapiEnv,
  now: number,
  o: AlertsTickOptions = {},
): Promise<void> {
  // The fleet's alert marks first, so the conditions read this tick's even
  // where no fleet duty runs (cloud #264). A failure or timeout only logs,
  // and marks fleet conditions unknown rather than acting on stale marks.
  let fleetMarksOk = true;
  try {
    await within(
      fleetMarks(env, now),
      o.fleetMarksTimeoutMs ?? FLEET_MARKS_TIMEOUT_MS,
    );
  } catch (e) {
    fleetMarksOk = false;
    console.error("provapi fleet marks_failed", dutyCategory(e));
  }
  const c = await alertConditions(
    env.PLATFORM_DB,
    env.PROVISIONER,
    { now, signupDailyCap: signupDailyCap(env.SIGNUP_DAILY_CAP) },
    {
      versionMetadata: env.CF_VERSION_METADATA,
      fleetCanary: env.FLEET_CANARY,
      fleetSmoke: env.FLEET_SMOKE,
      fleetSoakMin: env.FLEET_SOAK_MIN,
      fleetMarksOk,
    },
  );
  // Snapshot active keys AFTER alertConditions resolves so any alert opened by
  // another tick before alertConditions observed false is present in the
  // snapshot and never skips stepAlert. Bound the read so a stall falls back
  // to stepping every key rather than blocking confirmed alerts.
  let active: Set<string> | null;
  try {
    active = await within(
      activeAlertKeys(env.PLATFORM_DB),
      o.activeKeysTimeoutMs ?? ACTIVE_KEYS_TIMEOUT_MS,
    );
  } catch {
    active = null;
  }
  await Promise.all([
    ...ALERT_KEYS.map(async (k) => {
      const cond = c[k];
      if (cond.open !== true && active !== null && !active.has(k)) return;
      const report =
        k === "prodclean_failed" && cond.open
          ? await prodcleanReport(env.PLATFORM_DB)
          : undefined;
      const facts = {
        ...factsOf(cond.rows),
        ...(cond.daysLeft === undefined ? {} : { daysLeft: cond.daysLeft }),
        ...(report === undefined ? {} : { report }),
      };
      // stepAlert never throws: one key's failure never stops the next.
      await stepAlert(env, alertFor(k, env.OA_ENV, facts), cond.open, now);
    }),
    // Local to this repo (not in the public ALERT_KEYS): never throws.
    soloStartMissingAlert(env, now),
  ]);
}

export interface ProvapiOptions extends SweepDeps {
  /** Tests only: per-duty budgets. */
  timeoutMs?: Partial<Record<Duty["name"], number>>;
  /** Tests only: the /healthz request (default publicRouteProbe). */
  healthProbe?: HealthProbe;
  /** Tests only: the telemetry rollup probe (default platformTelemetryProbe). */
  telemetryProbe?: TelemetryProbe;
  /** Tests only: the fleet duty's probe and its timeout (smoke off). */
  fleet?: FleetOptions;
}

/**
 * Sweep, signups, trial reminders, contacts, purge, health, fleet (smoke off only,
 * tickRunsFleet), alerts, prune: in that order, so the alerts read the tick's
 * own writes. Never throws.
 */
export async function provapiTick(
  env: ProvapiEnv,
  now: number,
  o: ProvapiOptions = {},
): Promise<Record<string, DutyOutcome>> {
  const t = { ...DUTY_TIMEOUT_MS, ...o.timeoutMs };
  const sweepDeps: SweepDeps = o.settleFailed
    ? { settleFailed: o.settleFailed }
    : {};
  const serial = runDuties([
    {
      name: "sweep",
      timeoutMs: t.sweep,
      run: () => sweep(env, now, sweepDeps),
    },
    {
      name: "signups",
      timeoutMs: t.signups,
      run: () => signupsDue(env, now),
    },
    {
      name: "reminders",
      timeoutMs: t.reminders,
      run: () => trialRemindersDue(env, now),
    },
    // Cloud #721: installs.owner_email follows the billing contact.
    {
      name: "contacts",
      timeoutMs: t.contacts,
      run: () => contactsDue(env, now),
    },
    { name: "purge", timeoutMs: t.purge, run: () => purgeDue(env, now) },
    {
      name: "health",
      timeoutMs: t.health,
      run: async () => {
        await healthDue(env, now, {
          budgetMs: t.health,
          ...(o.healthProbe ? { probe: o.healthProbe } : {}),
        });
      },
    },
    ...(tickRunsFleet(env)
      ? [
          {
            // Under the fleet lease (fleetTick): while a wake holds it, this
            // pass logs `provapi fleet overlap` and ends.
            name: "fleet" as const,
            timeoutMs: t.fleet,
            run: async () => {
              await fleetTick(env, now, o.fleet);
            },
          },
        ]
      : []),
    { name: "alerts", timeoutMs: t.alerts, run: () => alertsTick(env, now) },
    { name: "prune", timeoutMs: t.prune, run: () => prune(env, now) },
  ]);
  const telemetry = runDuties([
    {
      name: "telemetry",
      timeoutMs: t.telemetry,
      run: async () => {
        await telemetryDue(env, now, {
          budgetMs: t.telemetry,
          ...(o.telemetryProbe ? { probe: o.telemetryProbe } : {}),
        });
      },
    },
  ]);
  if (env.OA_ENV !== "staging") {
    const [outcomes, tel] = await Promise.all([serial, telemetry]);
    return { ...outcomes, ...tel };
  }
  const [outcomes, tel, fixtures, expiry] = await Promise.all([
    serial,
    telemetry,
    // Independent budgets. A slow retained-role probe cannot starve expiry.
    runDuties([
      {
        name: "fixtures",
        timeoutMs: t.fixtures,
        run: async () => {
          await reconcileFixtures(env, now);
        },
      },
    ]),
    runDuties([
      {
        name: "fixture_expiry",
        timeoutMs: t.fixture_expiry,
        run: async () => {
          await expiryPass(env, now, { budgetMs: t.fixture_expiry });
        },
      },
    ]),
  ]);
  return { ...outcomes, ...tel, ...fixtures, ...expiry };
}
