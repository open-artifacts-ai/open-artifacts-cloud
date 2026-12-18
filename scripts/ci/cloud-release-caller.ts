// Run inside redline-staging.yml, called by release.yml, before any write.
// Only GitHub can issue the actual event. A rehearsal uses the previous
// trigger and asks the authenticated receivers what else they would accept.
import { pathToFileURL } from "node:url";
import {
  GITHUB_OIDC_ENVIRONMENT,
  GITHUB_OIDC_REF,
  JwksCache,
  RELEASE_EVENTS_HEADER,
  releaseEvents,
  releaseRefs,
  verify,
} from "../../packages/gh-oidc/src/index.ts";

const REPO = "open-artifacts-ai/open-artifacts-cloud";
const API = "https://api.open-artifacts-staging.app";
type Env = Record<string, string | undefined>;
class Refused extends Error {}

function inventory(origin: string | undefined, prefix: "s" | "p") {
  const name = `oa-${prefix}-inventory`;
  if (
    !origin ||
    !new RegExp(`^https://${name}\\.[a-z0-9-]+\\.workers\\.dev/?$`).test(origin)
  )
    throw new Refused(`Invalid ${name} origin`);
  return {
    name,
    audience: `https://${name}`,
    url: new URL("/health", origin).href,
  };
}

export async function checkReleaseCaller(
  env: Env,
  request: typeof fetch = fetch,
) {
  const event = env.GITHUB_EVENT_NAME;
  const planned = env.PLANNED_EVENT;
  const id = env.GITHUB_REPOSITORY_ID;
  const refs = releaseRefs(REPO);
  if (
    env.GITHUB_REPOSITORY !== REPO ||
    !id ||
    !/^[1-9]\d*$/.test(id) ||
    env.GITHUB_REF !== GITHUB_OIDC_REF ||
    env.GITHUB_WORKFLOW_REF !== refs.workflow_ref ||
    !env.GITHUB_RUN_ID ||
    !env.GITHUB_SHA ||
    !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA) ||
    (event !== "push" && event !== "workflow_dispatch") ||
    (planned !== event &&
      !(event === "workflow_dispatch" && planned === "push")) ||
    (env.PROD_INVENTORY !== "true" && env.PROD_INVENTORY !== "false") ||
    (event === "push" && env.PROD_INVENTORY !== "true")
  )
    throw new Refused("Unrecognized release caller or rehearsal");
  const targets = [
    { name: "staging provisioning", audience: API, url: `${API}/v1/me` },
    inventory(env.REDLINE_STG_INVENTORY_URL, "s"),
  ];
  if (env.PROD_INVENTORY === "true")
    targets.push(inventory(env.REDLINE_PROD_INVENTORY_URL, "p"));
  const endpoint = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (
    !endpoint ||
    !token ||
    !/^https:\/\/[a-z0-9.-]+\.actions\.githubusercontent\.com\//.test(endpoint)
  )
    throw new Refused("Missing GitHub Actions OIDC endpoint");
  const jwks = new JwksCache();
  // Never follow a redirect with credentials. Don't write the JWT, request
  // URL, response body or transport error to the runner log or workspace.
  const get: typeof fetch = (url, init) =>
    request(url, {
      ...init,
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  for (const { name, audience, url } of targets) {
    try {
      const mint = new URL(endpoint);
      mint.searchParams.set("audience", audience);
      const response = await get(mint, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (response.status !== 200)
        throw new Refused(`${name}: cannot mint GitHub OIDC token`);
      const { value } = (await response.json()) as { value: string };
      const claims = await verify(
        value,
        {
          repository: REPO,
          repositoryId: id,
          audience,
          environment: GITHUB_OIDC_ENVIRONMENT,
          jobWorkflowRefs: [refs.job_workflow_ref],
        },
        { fetch: get, jwks, cache: null },
      );
      if (
        claims.event_name !== event ||
        claims.run_id !== env.GITHUB_RUN_ID ||
        // The relative reusable workflow and its parent share one commit.
        claims.workflow_sha !== env.GITHUB_SHA ||
        claims.job_workflow_sha !== env.GITHUB_SHA ||
        !releaseEvents(claims)?.split(",").includes(planned)
      )
        throw new Refused(`${name}: wrong release workflow, run or trigger`);
      const res = await get(url, {
        headers: { authorization: `Bearer ${value}` },
      });
      if (res.status !== 200)
        throw new Refused(
          `${name}: deployed reader returned HTTP ${res.status} for ${event}`,
        );
      const body = (await res.json()) as Record<string, unknown>;
      const ok =
        audience === API
          ? body.principal === "oidc" && body.env === "staging"
          : body.schedulerTickAt === null ||
            Number.isSafeInteger(body.schedulerTickAt);
      if (!ok) throw new Refused(`${name}: unexpected caller probe response`);
      // A legacy receiver's successful read proves the current identity
      // only. Never infer support for a different event from a 200.
      const advertised = res.headers.get(RELEASE_EVENTS_HEADER)?.split(",");
      if (
        advertised
          ? !advertised.includes(event) || !advertised.includes(planned)
          : planned !== event
      )
        throw new Refused(
          `${name}: ${planned} not confirmed. Keep workflow_dispatch until all readers accept it.`,
        );
    } catch (e) {
      if (e instanceof Refused) throw e;
      throw new Refused(
        `${name}: release identity or authenticated read failed`,
      );
    }
  }
  return `${planned} accepted via ${event} by ${targets.map((t) => t.name).join(", ")}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  checkReleaseCaller(process.env).then(console.log, (e) => {
    console.error(
      e instanceof Refused ? e.message : "Release caller check failed",
    );
    process.exitCode = 1;
  });
