#!/usr/bin/env node
// A Durable Object class change, found before the release prepares anything
// (cloud #732, prepare every Worker, then promote). Cloudflare applies a
// Durable Object migration only with wrangler deploy, so a Worker whose config
// carries one the live Worker does not cannot be uploaded as a version that
// serves no traffic: that release deploys in order instead (no prepare). This
// compares each Worker's committed last migration tag (the env block of
// apps/<app>/wrangler.jsonc) with the migration tag of the live, active version
// (resources.script_runtime.migration_tag of the version the newest deployment
// sends 100% to). Any difference, a config with migrations against a live
// Worker with none included, is a change. Exit codes: 0 no change, 4 a change
// (one "DO class change in oa-<p>-<x>: this release deploys in order (no
// prepare) (...)" line per Worker on stdout), 1 a read it could not make (the
// run fails: it never picks a path on a guess), 2 usage.
// Read-only: GETs only. A Worker that does not exist is skipped (the upload
// refuses a first deploy). A bootstrapped App is required. In production
// an unknown live migration can never authorize an in-order downgrade.
// Usage: CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID TARGETS node scripts/ops/do-class-check.ts staging|prod
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { committedMigrationTags, type Env } from "./wrangler-env.ts";

const WORKERS = [
  "auth-broker",
  "directory-broker",
  "billing",
  "provisioner",
  "provisioning",
  "dispatch",
  "mcp-gateway",
  "inventory",
  "scheduler",
  "shared-app",
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type FetchFn = (
  url: string,
  init: { method: "GET"; headers: Record<string, string> },
) => Promise<Response>;

export interface CheckInput {
  env: Env;
  /** The release's targets (TARGETS); only its Workers are read. */
  targets: string[];
  /** The repo root: apps/<app>/wrangler.jsonc beneath it. */
  root: string;
  account: string;
  token: string;
  fetchFn?: FetchFn;
}

/** The live active version's migration tag, undefined for a Worker that is not there. */
async function liveTag(
  get: (
    path: string,
  ) => Promise<{ ok: boolean; body: Record<string, unknown> }>,
  worker: string,
): Promise<string | null | undefined> {
  const dep = await get(`/workers/scripts/${worker}/deployments`);
  const errs = (dep.body.errors ?? []) as { code?: number }[];
  if (!dep.ok && errs.some((e) => e.code === 10007)) return undefined;
  if (!dep.ok) throw new Error(`${worker}: can't read its deployments`);
  const list = ((dep.body.result as { deployments?: unknown[] })?.deployments ??
    []) as {
    created_on: string;
    versions: { version_id: string; percentage: number }[];
  }[];
  const newest = [...list]
    .sort((a, b) => (a.created_on < b.created_on ? -1 : 1))
    .at(-1);
  if (!newest) throw new Error(`${worker}: has no deployment`);
  if (newest.versions.length !== 1 || newest.versions[0]?.percentage !== 100)
    throw new Error(
      `${worker}: runs a split deployment, not one version at 100%; can't tell its migration tag`,
    );
  const id = newest.versions[0].version_id;
  if (!UUID.test(id)) throw new Error(`${worker}: unexpected version id`);
  const ver = await get(`/workers/scripts/${worker}/versions/${id}`);
  if (!ver.ok)
    throw new Error(`${worker}: can't read version ${id.slice(0, 8)}`);
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const result = ver.body.result;
  if (
    !isObj(result) ||
    !isObj(result.resources) ||
    !isObj(result.resources.script_runtime)
  ) {
    throw new Error(
      `${worker}: version ${id.slice(0, 8)} response is malformed (missing resources.script_runtime)`,
    );
  }
  if (result.id !== id)
    throw new Error(
      `${worker}: migration metadata is not for the active version`,
    );
  const tag = result.resources.script_runtime.migration_tag;
  if (tag === undefined || tag === null || tag === "") return null;
  if (typeof tag !== "string") {
    throw new Error(
      `${worker}: version ${id.slice(0, 8)} has non-string migration_tag`,
    );
  }
  return tag;
}

/** The problems, one message per Worker with a class change; throws on any read it cannot make. */
export async function doClassCheck(
  i: CheckInput,
): Promise<{ problems: string[] }> {
  const p = i.env === "prod" ? "p" : "s";
  const f: FetchFn = i.fetchFn ?? ((url, init) => fetch(url, init));
  const get = async (path: string) => {
    const r = await f(
      `https://api.cloudflare.com/client/v4/accounts/${i.account}${path}`,
      { method: "GET", headers: { authorization: `Bearer ${i.token}` } },
    );
    let body: Record<string, unknown> = {};
    try {
      body = (await r.json()) as Record<string, unknown>;
    } catch {
      // An unparsable answer is not ok.
    }
    return { ok: r.ok && body.success === true, body };
  };
  const problems: string[] = [];
  for (const app of WORKERS) {
    if (!i.targets.includes(app)) continue;
    const worker = `oa-${p}-${app}`;
    const shared = app === "shared-app";
    const tags = committedMigrationTags(
      readFileSync(
        join(
          i.root,
          "apps",
          shared ? "provisioner/shared" : app,
          "wrangler.jsonc",
        ),
        "utf8",
      ),
      i.env,
    );
    const live = await liveTag(get, worker);
    if (shared && live == null)
      throw new Error(`${worker}: missing App or migration after bootstrap`);
    if (live === undefined) continue;
    if (i.env === "prod" && live !== null && !tags.includes(live))
      throw new Error(
        `${worker}: current DO migration is absent from the candidate. Repair forward.`,
      );
    // The App always uses wrangler deploy after platform promotion. Its
    // own additive migration does not change the platform upload order.
    if (shared) continue;
    const want = tags.at(-1) ?? null;
    if (live !== want)
      problems.push(
        `DO class change in ${worker}: this release deploys in order (no prepare) (live migration tag ${live ?? "none"}, this release ${want ?? "none"})`,
      );
  }
  return { problems };
}

if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const env = process.argv[2];
  if ((env !== "staging" && env !== "prod") || process.argv.length !== 3) {
    console.error("usage: do-class-check.ts staging|prod");
    process.exit(2);
  }
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } =
    process.env;
  if (!token || !account || !/^[0-9a-f]{32}$/.test(account)) {
    console.error(
      "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (32 hex) are required",
    );
    process.exit(1);
  }
  const root = join(import.meta.dirname, "../..");
  try {
    const { problems } = await doClassCheck({
      env,
      targets: [
        ...(process.env.TARGETS ?? "").split(",").filter(Boolean),
        "shared-app",
      ],
      root,
      account,
      token,
    });
    if (problems.length) {
      for (const m of problems) console.log(m);
      process.exit(4);
    }
    console.log(`no Durable Object class change in ${env}`);
  } catch (e) {
    console.error(`do-class-check: ${(e as Error).message}`);
    process.exit(1);
  }
}
