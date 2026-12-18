import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  GITHUB_OIDC_ISSUER,
  GITHUB_OIDC_JWKS_URL,
  RELEASE_EVENTS_HEADER,
  releaseRefs,
} from "../../packages/gh-oidc/src/index.ts";
import { checkReleaseCaller } from "./cloud-release-caller.ts";

// The GitHub endpoint, JWKS and three deployed readers are all local.
// Sign every variant, so the real verifier handles the candidate claims.
const repo = "open-artifacts-ai/open-artifacts-cloud";
const sha = "a".repeat(40);
const api = "https://api.open-artifacts-staging.app";
const staging = "https://oa-s-inventory.test.workers.dev";
const prod = "https://oa-p-inventory.test.workers.dev";
const urls = [`${api}/v1/me`, `${staging}/health`, `${prod}/health`];
const audiences = [api, "https://oa-s-inventory", "https://oa-p-inventory"];
const endpoint = "https://pipelines.actions.githubusercontent.com/job/token";
const secret = "local-runner-credential";
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const key = { ...publicKey.export({ format: "jwk" }), kid: "fixture" };
const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
function token(aud: string, event: string, over: Record<string, unknown>) {
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    iss: GITHUB_OIDC_ISSUER,
    sub: "fixture",
    aud,
    iat,
    nbf: iat,
    exp: iat + 300,
    repository: repo,
    repository_id: "123",
    runner_environment: "github-hosted",
    ref: "refs/heads/main",
    environment: "redline-staging",
    run_id: "456",
    workflow_sha: sha,
    job_workflow_sha: sha,
    ...releaseRefs(repo),
    event_name: event,
    ...over,
  };
  const msg = `${b64({ alg: "RS256", kid: key.kid })}.${b64(claims)}`;
  return `${msg}.${sign("sha256", Buffer.from(msg), privateKey).toString("base64url")}`;
}
function world(
  o: {
    event?: string;
    planned?: string;
    prod?: boolean;
    env?: Record<string, string>;
    claims?: Record<string, unknown>;
    denied?: number;
    old?: number;
    manualOnly?: number;
    invalidBody?: number;
    offline?: boolean;
  } = {},
) {
  const event = o.event ?? "workflow_dispatch";
  const env = {
    GITHUB_EVENT_NAME: event,
    PLANNED_EVENT: o.planned ?? "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_RUN_ID: "456",
    GITHUB_SHA: sha,
    GITHUB_REPOSITORY: repo,
    GITHUB_REPOSITORY_ID: "123",
    GITHUB_WORKFLOW_REF: releaseRefs(repo).workflow_ref,
    PROD_INVENTORY: String(o.prod ?? true),
    REDLINE_STG_INVENTORY_URL: staging,
    REDLINE_PROD_INVENTORY_URL: prod,
    ACTIONS_ID_TOKEN_REQUEST_URL: endpoint,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: secret,
    ...o.env,
  };
  const reads: string[] = [];
  const calls: string[] = [];
  const minted = new Map<string, string>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization");
    calls.push(url.href);
    if (init?.method !== "GET" || init.redirect !== "manual")
      throw new Error("unsafe request");
    if (url.href === GITHUB_OIDC_JWKS_URL && !auth)
      return Response.json({ keys: [key] });
    if (url.href.startsWith(`${endpoint}?`) && auth === `Bearer ${secret}`) {
      const aud = url.searchParams.get("audience") ?? "";
      const value = token(aud, event, o.claims ?? {});
      minted.set(aud, value);
      return Response.json({ value });
    }
    const i = urls.indexOf(url.href);
    if (i === -1 || auth !== `Bearer ${minted.get(audiences[i])}`)
      throw new Error("wrong token destination");
    reads.push(url.href);
    if (o.offline) throw new Error(`${secret} ${auth}`);
    if (o.denied === i)
      return i === 0
        ? Response.json({ error: "unauthenticated" }, { status: 401 })
        : new Response("Not found", { status: 404 });
    const body =
      i === 0
        ? { env: "staging", principal: "oidc" }
        : { schedulerTickAt: null };
    const res = Response.json(o.invalidBody === i ? {} : body);
    if (o.old !== i)
      res.headers.set(
        RELEASE_EVENTS_HEADER,
        o.manualOnly === i ? "workflow_dispatch" : "workflow_dispatch,push",
      );
    return res;
  };
  return { calls, reads, minted, run: () => checkReleaseCaller(env, fetcher) };
}
describe("release caller cutover", () => {
  it("rehearses the new event via dispatch with only authenticated staging reads", async () => {
    const w = world({ prod: false, env: { REDLINE_PROD_INVENTORY_URL: "" } });
    expect(await w.run()).toContain("push accepted via workflow_dispatch");
    expect(w.reads).toEqual(urls.slice(0, 2));
    expect([...w.minted.keys()]).toEqual(audiences.slice(0, 2));
  });
  it("reads every deployed policy before confirming push and pins each distinct audience", async () => {
    for (const event of ["workflow_dispatch", "push"]) {
      const w = world({ event });
      expect(await w.run()).toContain("oa-p-inventory");
      expect(w.reads).toEqual(urls);
      expect([...w.minted.keys()]).toEqual(audiences);
    }
  });
  it.each([0, 1, 2])(
    "the previous trigger still works while reader %i is old, but no cutover",
    async (old) => {
      const accepted = world({ old, planned: "workflow_dispatch" });
      expect(await accepted.run()).toContain("workflow_dispatch accepted");
      await expect(world({ old }).run()).rejects.toThrow(
        "Keep workflow_dispatch",
      );
      await expect(world({ manualOnly: old }).run()).rejects.toThrow(
        "Keep workflow_dispatch",
      );
      await expect(world({ invalidBody: old }).run()).rejects.toThrow(
        "unexpected caller probe",
      );
    },
  );
  it.each([0, 1, 2])(
    "stops at the first refusal from reader %i (#789, #815)",
    async (denied) => {
      const w = world({ denied, event: "push" });
      await expect(w.run()).rejects.toThrow(
        denied === 0 ? "HTTP 401" : "HTTP 404",
      );
      expect(w.reads).toEqual(urls.slice(0, denied + 1));
    },
  );
  it.each([
    { iss: "https://other.invalid" },
    { aud: "https://oa-p-inventory" },
    { workflow_ref: releaseRefs(repo).job_workflow_ref },
    { job_workflow_ref: releaseRefs(repo).workflow_ref },
    { ref: "refs/tags/v1" },
    { repository_id: "234" },
    { run_id: "455" },
    { workflow_sha: "b".repeat(40) },
    { job_workflow_sha: "c".repeat(40) },
    { runner_environment: "self-hosted" },
    { environment: "production" },
    { event_name: "push" },
  ])(
    "rejects a signed mismatch before forwarding a token: %j",
    async (claims) => {
      const w = world({ claims });
      await expect(w.run()).rejects.toThrow();
      expect(w.reads).toEqual([]);
    },
  );
  it("never mints for an untrusted target, unknown event or staging-only push", async () => {
    for (const w of [
      world({ env: { REDLINE_PROD_INVENTORY_URL: staging } }),
      world({ event: "push", prod: false }),
      world({ planned: "pull_request" }),
      world({ env: { ACTIONS_ID_TOKEN_REQUEST_URL: "https://wrong.invalid" } }),
    ]) {
      await expect(w.run()).rejects.toThrow();
      expect(w.calls).toEqual([]);
    }
  });
  it("suppresses transport errors containing credentials", async () => {
    await expect(world({ offline: true }).run()).rejects.toThrow(
      /^staging provisioning: release identity or authenticated read failed$/,
    );
  });
});
