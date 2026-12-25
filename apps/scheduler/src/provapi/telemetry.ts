// Telemetry rollup sync (cloud #1132): once an hour, gated on the */2 tick,
// fetches metadata-only snapshots from serving active installs and stores
// counts/bytes/booleans/enums/versions/timestamps/error codes in
// install_telemetry. Never stores customer content, emails, or tokens.
// Older installs without the internal endpoint record status='unavailable' and
// degrade cleanly.
import { isInstallId } from "@oa/provision/names";
import {
  type InstallTelemetrySnapshot,
  parseTelemetrySnapshot,
  TELEMETRY_GATE_KEY,
  TELEMETRY_INTERVAL_MS,
  TELEMETRY_ROUND_KEY,
  TELEMETRY_SNAPSHOT_PATH,
} from "@oa/provision/telemetry";
import { DutyFailure, d1, lanes, type ProvapiEnv, within } from "./env.js";
import { claimState, getState, raiseState, unclaimState } from "./state.js";

export const TELEMETRY_CONCURRENCY = 3;
export const TELEMETRY_TIMEOUT_MS = 8_000;
export const TELEMETRY_BUDGET_MS = 15_000;
export const TELEMETRY_BUDGET_SLACK_MS = 2_000;

const SERVING_INSTALLS = `SELECT l.install_id AS id, i.app_host AS app_host, i.version AS version, t.collected_at AS collected_at
FROM install_lifecycle l
JOIN installs i ON i.id = l.install_id
LEFT JOIN install_telemetry t ON t.install_id = l.install_id
WHERE i.state = 'active'
  AND l.serving_mode = 'serving'
  AND (t.collected_at IS NULL OR t.collected_at < ?1)
ORDER BY t.collected_at IS NOT NULL, t.collected_at, l.install_id`;

const UPSERT_OK = `INSERT INTO install_telemetry (
  install_id, collected_at, source_version, status, error_code,
  last_active_at, creators_30d, storage_bytes,
  members_total, artifacts_total, errors_24h, ai_credits_used_pct,
  snapshot_json, updated_at
) VALUES (?1, ?2, ?3, 'ok', NULL, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
ON CONFLICT (install_id) DO UPDATE SET
  collected_at = excluded.collected_at,
  source_version = excluded.source_version,
  status = 'ok',
  error_code = NULL,
  last_active_at = excluded.last_active_at,
  creators_30d = excluded.creators_30d,
  storage_bytes = excluded.storage_bytes,
  members_total = excluded.members_total,
  artifacts_total = excluded.artifacts_total,
  errors_24h = excluded.errors_24h,
  ai_credits_used_pct = excluded.ai_credits_used_pct,
  snapshot_json = excluded.snapshot_json,
  updated_at = excluded.updated_at`;

const UPSERT_UNAVAILABLE = `INSERT INTO install_telemetry (
  install_id, collected_at, source_version, status, error_code,
  snapshot_json, updated_at
) VALUES (?1, ?2, ?3, 'unavailable', ?4, '{}', ?5)
ON CONFLICT (install_id) DO UPDATE SET
  collected_at = excluded.collected_at,
  source_version = excluded.source_version,
  status = CASE WHEN install_telemetry.status = 'ok' THEN install_telemetry.status ELSE 'unavailable' END,
  error_code = excluded.error_code,
  updated_at = excluded.updated_at`;

const UPSERT_ERROR = `INSERT INTO install_telemetry (
  install_id, collected_at, source_version, status, error_code,
  snapshot_json, updated_at
) VALUES (?1, ?2, ?3, 'error', ?4, '{}', ?5)
ON CONFLICT (install_id) DO UPDATE SET
  collected_at = CASE WHEN install_telemetry.status = 'ok' THEN install_telemetry.collected_at ELSE excluded.collected_at END,
  source_version = COALESCE(excluded.source_version, install_telemetry.source_version),
  status = CASE WHEN install_telemetry.status = 'ok' THEN install_telemetry.status ELSE 'error' END,
  error_code = excluded.error_code,
  updated_at = excluded.updated_at`;

export type TelemetryProbe = (id: string, appHost: string) => Promise<Response>;

export const publicTelemetryProbe: TelemetryProbe = (id, appHost) =>
  fetch(`https://${appHost}${TELEMETRY_SNAPSHOT_PATH}`, {
    method: "GET",
    redirect: "manual",
    headers: {
      accept: "application/json",
      "x-oa-install-id": id,
    },
  });

export type TelemetryOutcome =
  | { kind: "ok"; snapshot: InstallTelemetrySnapshot }
  | { kind: "unavailable"; code: string }
  | { kind: "error"; code: string };

export async function probeTelemetry(
  probe: TelemetryProbe,
  id: string,
  appHost: string,
  version: string | null,
  timeoutMs: number,
  now: number,
): Promise<TelemetryOutcome> {
  try {
    return await within(
      (async (): Promise<TelemetryOutcome> => {
        const res = await probe(id, appHost);
        if (
          res.status === 404 ||
          res.status === 405 ||
          res.status === 501 ||
          res.status === 401 ||
          res.status === 403
        ) {
          await res.body?.cancel();
          return { kind: "unavailable", code: `http_${res.status}` };
        }
        if (res.status !== 200) {
          await res.body?.cancel();
          return { kind: "error", code: `http_${res.status}` };
        }
        const raw: unknown = await res.json().catch(() => null);
        const snap = parseTelemetrySnapshot(raw, now, version);
        if (!snap) return { kind: "error", code: "invalid_payload" };
        return { kind: "ok", snapshot: snap };
      })(),
      timeoutMs,
    );
  } catch {
    return { kind: "error", code: "probe_failed" };
  }
}

export async function writeTelemetryOutcome(
  db: D1Database,
  id: string,
  version: string | null,
  outcome: TelemetryOutcome,
  now: number,
): Promise<void> {
  if (outcome.kind === "ok") {
    const s = outcome.snapshot;
    await db
      .prepare(UPSERT_OK)
      .bind(
        id,
        s.collectedAt,
        s.version ?? version,
        s.overview.lastActiveAt,
        s.overview.creators30d,
        s.overview.storageBytes,
        s.overview.membersTotal,
        s.overview.artifactsTotal,
        s.overview.errors24h,
        s.overview.aiCreditsUsedPct,
        JSON.stringify(s),
        now,
      )
      .run();
    return;
  }
  if (outcome.kind === "unavailable") {
    await db
      .prepare(UPSERT_UNAVAILABLE)
      .bind(id, now, version, outcome.code, now)
      .run();
    return;
  }
  await db
    .prepare(UPSERT_ERROR)
    .bind(id, now, version, outcome.code, now)
    .run();
}

/** True when this tick ran a telemetry rollup pass (it won the hourly gate). */
export async function telemetryDue(
  env: ProvapiEnv,
  now: number,
  {
    timeoutMs = TELEMETRY_TIMEOUT_MS,
    probe = publicTelemetryProbe,
    budgetMs = TELEMETRY_BUDGET_MS,
    clock = Date.now,
  }: {
    timeoutMs?: number;
    probe?: TelemetryProbe;
    budgetMs?: number;
    clock?: () => number;
  } = {},
): Promise<boolean> {
  const db = env.PLATFORM_DB;
  const started = clock();
  const prev = await d1(getState(db, TELEMETRY_GATE_KEY));
  if (
    !(await d1(
      claimState(db, TELEMETRY_GATE_KEY, now, now - TELEMETRY_INTERVAL_MS),
    ))
  )
    return false;

  let round: number;
  let results: {
    id: unknown;
    app_host: unknown;
    version: unknown;
  }[];
  try {
    round = (await getState(db, TELEMETRY_ROUND_KEY)) ?? now;
    ({ results } = await db.prepare(SERVING_INSTALLS).bind(round).all<{
      id: unknown;
      app_host: unknown;
      version: unknown;
    }>());
  } catch {
    await unclaimState(db, TELEMETRY_GATE_KEY, now, prev).catch(() => {});
    throw new DutyFailure("db_error");
  }

  const rows = results.filter(
    (
      r,
    ): r is {
      id: string;
      app_host: string;
      version: string | null;
    } =>
      typeof r.id === "string" &&
      isInstallId(r.id) &&
      typeof r.app_host === "string" &&
      r.app_host !== "",
  );

  let okCount = 0;
  let unavailableCount = 0;
  let errCount = 0;
  let left = 0;

  await lanes(rows, TELEMETRY_CONCURRENCY, async (r) => {
    if (clock() - started + timeoutMs > budgetMs - TELEMETRY_BUDGET_SLACK_MS) {
      left++;
      return;
    }
    const ver = typeof r.version === "string" ? r.version : null;
    const outcome = await probeTelemetry(
      probe,
      r.id,
      r.app_host,
      ver,
      timeoutMs,
      now,
    );
    if (outcome.kind === "ok") okCount++;
    else if (outcome.kind === "unavailable") unavailableCount++;
    else errCount++;
    try {
      await writeTelemetryOutcome(db, r.id, ver, outcome, now);
    } catch {
      console.error("provapi telemetry db_error", r.id);
    }
  });

  if (left > 0) {
    await d1(raiseState(db, TELEMETRY_ROUND_KEY, round, now));
    await d1(unclaimState(db, TELEMETRY_GATE_KEY, now, prev));
    console.log(
      "provapi telemetry synced",
      `ok=${okCount}`,
      `unavailable=${unavailableCount}`,
      `errors=${errCount}`,
      `left=${left}`,
    );
    return true;
  }

  await d1(unclaimState(db, TELEMETRY_ROUND_KEY, round, null));
  console.log(
    "provapi telemetry synced",
    `ok=${okCount}`,
    `unavailable=${unavailableCount}`,
    `errors=${errCount}`,
  );
  return true;
}
