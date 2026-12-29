import { parseHostsValue } from "@oa/provision/names";
import { isReleaseVersion } from "@oa/provision/versions";
import { InventoryInstallsSchema } from "@oa/provisioning-contract";
import { getMany } from "./hosts.ts";
import {
  type D1Like,
  internal,
  json,
  type KvReadLike,
  modeLag,
} from "./http.ts";

// GET /installs: every install, its API state from the install_status view
// (0008) and its live HOSTS mode.

/** Fixed closed-set cause categories for redacted console error telemetry. */
type InstallsFailureCause =
  | "d1_error"
  | "kv_error"
  | "untracked"
  | "missing_topology"
  | "unknown_route"
  | "missing_route"
  | "id_mismatch"
  | "redirect_route"
  | "topology_mismatch"
  | "deleted_serving"
  | "missing_version"
  | "schema_invalid";

const failInstalls = (cause: InstallsFailureCause): Response => {
  console.error(`inventory installs ${cause}`);
  return internal();
};

interface Row {
  install_id: string;
  app_host: string | null;
  content_host: string | null;
  state: string;
  test_hooks: number | null;
  topology: string | null;
  version: string | null;
  serving_mode: string | null;
}

// Every row, hostless ones too: prodClean must see every install. A row
// before its installs row exists (a signup, or a create before reserve) has
// both hosts null, no HOSTS lookup and mode null. One host null and not the
// other fails the schema: the whole listing is the fixed 500.
// Use the current install, not the original signup, after a migration.
// A signup before reserve has no installs row. Keep even a lifecycle-only row.
export const INSTALLS_SQL = `SELECT s.install_id, s.app_host, s.content_host,
  s.state, s.test_hooks, s.version, s.serving_mode,
  CASE WHEN i.id IS NULL THEN g.topology ELSE i.topology END AS topology
  FROM install_status s
  LEFT JOIN installs i ON i.id = s.install_id
  LEFT JOIN signups g ON g.signup_id = s.signup_id
  ORDER BY s.install_id`;

/**
 * An installs row with no install_lifecycle row (created outside the
 * Provisioning API, after 0008's backfill) is missing from install_status,
 * so prodClean would never probe it. Any such row fails the whole listing.
 */
export const UNTRACKED_SQL =
  "SELECT 1 AS untracked FROM installs i WHERE NOT EXISTS (SELECT 1 FROM install_lifecycle l WHERE l.install_id = i.id) LIMIT 1";

/**
 * Validates a D1 `.all()` response: rejects non-objects, explicit failures
 * (`success !== undefined && success !== true`), and non-array `results`.
 * Accepts `{ results: [...] }` and `{ success: true, results: [...] }`.
 */
function readD1Rows(res: unknown): unknown[] | null {
  if (res === null || typeof res !== "object") return null;
  const r = res as { success?: unknown; results?: unknown };
  if (r.success !== undefined && r.success !== true) return null;
  if (!Array.isArray(r.results)) return null;
  return r.results;
}

export async function listInstalls(
  db: D1Like,
  kv: KvReadLike,
): Promise<Response> {
  let untrackedRaw: unknown;
  let installsRaw: unknown;
  try {
    untrackedRaw = await db.prepare(UNTRACKED_SQL).all();
  } catch {
    return failInstalls("d1_error");
  }
  const untrackedRows = readD1Rows(untrackedRaw);
  if (untrackedRows === null) return failInstalls("d1_error");
  if (untrackedRows.length) return failInstalls("untracked");

  try {
    installsRaw = await db.prepare(INSTALLS_SQL).all();
  } catch {
    return failInstalls("d1_error");
  }
  const rawRows = readD1Rows(installsRaw);
  if (rawRows === null) return failInstalls("d1_error");
  const rows = rawRows as Row[];
  const hosts = rows.flatMap((r) =>
    [r.app_host, r.content_host].filter((h): h is string => h !== null),
  );
  let values: Map<string, string | null>;
  try {
    values = await getMany(kv, [...new Set(hosts)]);
  } catch {
    return failInstalls("kv_error");
  }
  let hasModeLag = false;
  const installs: Record<string, unknown>[] = [];
  for (const r of rows) {
    const topology = r.topology ?? undefined;
    if (
      topology !== "dedicated" &&
      topology !== "shared" &&
      !(r.app_host === null && topology === undefined)
    )
      return failInstalls("missing_topology");

    // Dispatch reads both host keys independently. Never hide a bad route
    // behind mode:null or treat a stale dedicated route as shared.
    const parseRoute = (host: string | null) => {
      if (host === null) return { ok: true as const, route: null };
      const value = values.get(host);
      const parsed = parseHostsValue(value);
      if (value != null && !parsed) return { ok: false as const, route: null };
      return { ok: true as const, route: parsed };
    };
    const appRes = parseRoute(r.app_host);
    if (!appRes.ok) return failInstalls("unknown_route");
    const contentRes = parseRoute(r.content_host);
    if (!contentRes.ok) return failInstalls("unknown_route");
    const app = appRes.route;
    const content = contentRes.route;

    const mapped =
      app?.installId === r.install_id || content?.installId === r.install_id;
    const mustRoute =
      r.state === "active" ||
      r.state === "suspended" ||
      (r.state !== "deleted" && (app !== null || content !== null));
    if (mapped || mustRoute) {
      if (app === null || content === null) {
        const present = app ?? content;
        // Mid-purge transient lag: purge deletes app_host and content_host
        // independently in HOSTS KV. Only treat a single missing key as
        // transient mode_lag when the install is deleting/deleted with both
        // DB hostnames present, lifecycle serving_mode closed or unmapped, and
        // the remaining KV route is a valid closed route for this install
        // and topology. Keep scanning all rows so any hard integrity error
        // still outranks mode_lag.
        if (
          present !== null &&
          (r.state === "deleting" || r.state === "deleted")
        ) {
          if (present.installId !== r.install_id)
            return failInstalls("id_mismatch");
          if (present.mode === "redirect")
            return failInstalls("redirect_route");
          if (present.topology !== topology)
            return failInstalls("topology_mismatch");
          if (r.state === "deleted" && present.mode === "serving")
            return failInstalls("deleted_serving");
          if (
            r.app_host !== null &&
            r.content_host !== null &&
            (r.serving_mode === "closed" || r.serving_mode === "unmapped") &&
            present.mode === "closed"
          ) {
            hasModeLag = true;
          } else {
            return failInstalls("missing_route");
          }
        } else {
          return failInstalls("missing_route");
        }
      } else {
        if (
          app.installId !== r.install_id ||
          content.installId !== r.install_id
        )
          return failInstalls("id_mismatch");
        if (app.mode === "redirect" || content.mode === "redirect")
          return failInstalls("redirect_route");
        if (app.topology !== topology || content.topology !== topology)
          return failInstalls("topology_mismatch");
        if (
          r.state === "deleted" &&
          (app.mode === "serving" || content.mode === "serving")
        )
          return failInstalls("deleted_serving");
        // Proven transient mode lag only: both keys exist, belong to this
        // install, match topology, neither is redirect, and not deleted+serving.
        // Keep scanning all rows so any hard integrity error on another row
        // still outranks mode_lag and fails closed with 500 internal.
        if (
          app.mode !== content.mode ||
          (r.serving_mode !== null && r.serving_mode !== app.mode) ||
          (r.state === "suspended" && app.mode !== "paused")
        )
          hasModeLag = true;
      }
    }
    const mode = mapped && app && app.mode !== "redirect" ? app.mode : null;
    // Shared versions in installs are maintenance snapshots. The reader
    // takes the live App deployment as the version for every shared tenant.
    const dedicated = topology === "dedicated" && mode === "serving";
    if (dedicated && !isReleaseVersion(r.version))
      return failInstalls("missing_version");
    installs.push({
      id: r.install_id,
      appHost: r.app_host,
      contentHost: r.content_host,
      state: r.state,
      // Unknown (NULL) reads as hooks on: prodClean fails closed on it.
      testHooks: r.test_hooks !== 0,
      ...(topology ? { topology } : {}),
      ...(dedicated ? { version: r.version } : {}),
      mode,
    });
  }
  // Validate the legacy wire shape, but don't serialize its stripped copy.
  // Older readers ignore the additive fields. The marker makes a missing
  // topology unambiguously invalid even on a single-install inventory.
  if (!InventoryInstallsSchema.safeParse({ installs }).success)
    return failInstalls("schema_invalid");
  if (hasModeLag) {
    console.error("inventory installs mode_lag");
    return modeLag();
  }
  return json({ topologyVersion: 1, installs });
}
