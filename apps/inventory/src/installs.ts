import { parseHostsValue } from "@oa/provision/names";
import { isReleaseVersion } from "@oa/provision/versions";
import { InventoryInstallsSchema } from "@oa/provisioning-contract";
import { getMany } from "./hosts.ts";
import { type D1Like, internal, json, type KvReadLike } from "./http.ts";

// GET /installs: every install, its API state from the install_status view
// (0008) and its live HOSTS mode.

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

export async function listInstalls(
  db: D1Like,
  kv: KvReadLike,
): Promise<Response> {
  const untracked = await db.prepare(UNTRACKED_SQL).all();
  if (untracked.results?.length) {
    console.error("inventory installs untracked");
    return internal();
  }
  const { results } = await db.prepare(INSTALLS_SQL).all();
  const rows = (results ?? []) as Row[];
  const hosts = rows.flatMap((r) =>
    [r.app_host, r.content_host].filter((h): h is string => h !== null),
  );
  const values = await getMany(kv, [...new Set(hosts)]);
  const installs = rows.map((r) => {
    const topology = r.topology ?? undefined;
    if (
      topology !== "dedicated" &&
      topology !== "shared" &&
      !(r.app_host === null && topology === undefined)
    )
      throw new Error("Missing install topology");

    // Dispatch reads both host keys independently. Never hide a bad route
    // behind mode:null or treat a stale dedicated route as shared.
    const route = (host: string | null) => {
      if (host === null) return null;
      const value = values.get(host);
      const parsed = parseHostsValue(value);
      if (value != null && !parsed) throw new Error("Unknown install route");
      return parsed;
    };
    const app = route(r.app_host);
    const content = route(r.content_host);
    const mapped =
      app?.installId === r.install_id || content?.installId === r.install_id;
    const mustRoute =
      r.state === "active" ||
      r.state === "suspended" ||
      (r.state !== "deleted" && (app !== null || content !== null));
    if (
      (mapped || mustRoute) &&
      (app?.installId !== r.install_id ||
        content?.installId !== r.install_id ||
        app.mode === "redirect" ||
        content.mode === "redirect" ||
        app.topology !== topology ||
        content.topology !== topology ||
        app.mode !== content.mode ||
        (r.serving_mode !== null && r.serving_mode !== app.mode) ||
        (r.state === "suspended" && app.mode !== "paused") ||
        (r.state === "deleted" && app.mode === "serving"))
    )
      throw new Error("Inconsistent install routes");
    const mode = mapped && app && app.mode !== "redirect" ? app.mode : null;
    // Shared versions in installs are maintenance snapshots. The reader
    // takes the live App deployment as the version for every shared tenant.
    const dedicated = topology === "dedicated" && mode === "serving";
    if (dedicated && !isReleaseVersion(r.version))
      throw new Error("Missing install version");
    return {
      id: r.install_id,
      appHost: r.app_host,
      contentHost: r.content_host,
      state: r.state,
      // Unknown (NULL) reads as hooks on: prodClean fails closed on it.
      testHooks: r.test_hooks !== 0,
      ...(topology ? { topology } : {}),
      ...(dedicated ? { version: r.version } : {}),
      mode,
    };
  });
  // Validate the legacy wire shape, but don't serialize its stripped copy.
  // Older readers ignore the additive fields. The marker makes a missing
  // topology unambiguously invalid even on a single-install inventory.
  InventoryInstallsSchema.parse({ installs });
  return json({ topologyVersion: 1, installs });
}
