import {
  GITHUB_OIDC_ISSUER,
  GITHUB_OIDC_REF,
  JwksCache,
  RELEASE_EVENTS_HEADER,
  type VerifyOptions,
} from "@oa/gh-oidc";
import {
  fixtureOwnerKeyId,
  signFixtureDeleteProof,
  testInstallActorKey,
  testInstallDeleteActorKey,
} from "@oa/provisioning-contract";
import { beforeAll, describe, expect, it } from "vitest";
import { EXPIRY_PASS_KEY } from "../../scheduler/src/provapi/staging-fixtures.js";
import {
  FIXTURE_DELETE_PROOF_HEADER,
  FIXTURE_OWNER_KEY_HEADER,
  oidcPins,
  oidcPrincipal,
  REDLINE_WORKFLOW_REF,
  STAGING_API_HOST,
  TEST_ADMIN_WORKFLOW_REF,
  TEST_INSTALL_WORKFLOW_REF,
  TEST_MEMBER_WORKFLOW_REF,
  TEST_USER_HEADER,
} from "../src/auth/oidc.js";
import type { Env } from "../src/env.js";
import {
  monitorExpiry,
  TTL_WORKFLOW,
} from "../src/routes/staging-install-ttl.js";
import { call } from "./call.js";
import { db, fakeEnv, resetDb, seedInstall } from "./fakes.js";

// A real RS256 key and JWKS behind a fake fetch, so gh-oidc's verify runs
// end to end; the clock is pinned.
const T = 1_800_000_000_000;
const S = T / 1000;
const REPO = "open-artifacts-ai/open-artifacts-cloud";
const WF = `${REPO}/.github/workflows/redline-staging.yml@refs/heads/main`;
const AUD = `https://${STAGING_API_HOST}`;

const b64u = (b: ArrayBuffer | string) => {
  const bytes =
    typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};
let priv: CryptoKey;
let jwk: JsonWebKey;
beforeAll(async () => {
  const k = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  priv = k.privateKey;
  const pub = (await crypto.subtle.exportKey("jwk", k.publicKey)) as JsonWebKey;
  jwk = {
    kty: "RSA",
    n: pub.n,
    e: pub.e,
    kid: "k1",
    alg: "RS256",
  } as JsonWebKey;
});
async function jwt(over: Record<string, unknown> = {}) {
  const claims = {
    iss: GITHUB_OIDC_ISSUER,
    aud: AUD,
    sub: `repo:${REPO}:environment:redline-staging`,
    iat: S - 5,
    nbf: S - 5,
    exp: S + 295,
    repository: REPO,
    repository_id: "4242",
    ref: GITHUB_OIDC_REF,
    job_workflow_ref: WF,
    environment: "redline-staging",
    event_name: "workflow_dispatch",
    runner_environment: "github-hosted",
    ...over,
  };
  const input = `${b64u(JSON.stringify({ alg: "RS256", kid: "k1" }))}.${b64u(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    priv,
    new TextEncoder().encode(input),
  );
  return `${input}.${b64u(sig)}`;
}
const vopts = (): VerifyOptions => ({
  fetch: (async () =>
    new Response(JSON.stringify({ keys: [jwk] }))) as typeof fetch,
  now: () => T,
  jwks: new JwksCache(),
  cache: null,
});
const stagingEnv = (over: Partial<Env> = {}) =>
  fakeEnv({
    OA_ENV: "staging",
    APP_DOMAIN: "open-artifacts-staging.app",
    OIDC_AUDIENCE: AUD,
    OIDC_REPOSITORY: REPO,
    OIDC_REPOSITORY_ID: "4242",
    OIDC_JOB_WORKFLOW_REFS: `${WF}, ${REPO}/.github/workflows/other.yml@refs/heads/main`,
    OIDC_ENVIRONMENT: "redline-staging",
    ...over,
  }).env;
const req = (headers: Record<string, string> = {}, host = STAGING_API_HOST) =>
  new Request(`https://${host}/v1/me`, { headers });
const unauth = { refusal: true, code: "unauthenticated" };

describe("staging TTL monitor", () => {
  const signed = {
    repository_id: "1444667242",
    event_name: "schedule",
    workflow_ref: TTL_WORKFLOW,
    job_workflow_ref: TTL_WORKFLOW,
  };
  const request = async (over: Record<string, unknown> = {}, body?: string) =>
    new Request(AUD + "/v1/staging-install-ttl", {
      method: "POST",
      body,
      headers: {
        authorization: "Bearer " + (await jwt({ ...signed, ...over })),
      },
    });
  it("can preview and wake only missed staging passes, never act as a provisioning principal", async () => {
    await resetDb();
    const sent: unknown[] = [];
    const env = stagingEnv({
      OIDC_REPOSITORY_ID: signed.repository_id,
      STAGING_TTL_WAKE: {
        send: async (message) => {
          sent.push(message);
          return {
            metadata: {
              metrics: { backlogCount: sent.length, backlogBytes: 0 },
            },
          };
        },
      },
    });
    expect(await oidcPrincipal(req(), env, await jwt(signed), vopts())).toEqual(
      unauth,
    );
    await expect(
      monitorExpiry(await request(), env, vopts()),
    ).rejects.toMatchObject({ code: "forbidden" });
    const { id } = await seedInstall({ slug: "canary" });
    await db
      .prepare(
        "UPDATE installs SET app_host='canary.open-artifacts-staging.app',content_host='canary.open-artifacts-staging.page' WHERE id=?",
      )
      .bind(id)
      .run();
    await db
      .prepare(
        "INSERT INTO platform_state(key,value,updated_at) VALUES ('platform_verified:1.42.0',1,1)",
      )
      .run();
    for (const over of [
      { repository_id: "1" },
      { event_name: "push" },
      { job_workflow_ref: WF },
      { workflow_ref: WF },
    ])
      await expect(
        monitorExpiry(await request(over), env, vopts()),
      ).rejects.toMatchObject({ code: "unauthenticated" });
    await expect(
      monitorExpiry(await request({}, '{"id":"other"}'), env, vopts()),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      monitorExpiry(await request(), { ...env, OA_ENV: "prod" }, vopts()),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(sent).toEqual([]);
    expect(
      await (await monitorExpiry(await request(), env, vopts())).json(),
    ).toMatchObject({
      mode: "observe",
      lastPass: null,
      missed: true,
      wakeRequested: true,
    });
    await db
      .prepare(
        "INSERT INTO platform_state(key,value,updated_at) VALUES (?, ?, ?)",
      )
      .bind(EXPIRY_PASS_KEY, T - 1000, T)
      .run();
    expect(
      await (await monitorExpiry(await request(), env, vopts())).json(),
    ).toMatchObject({
      mode: "observe",
      lastPass: T - 1000,
      missed: false,
      wakeRequested: false,
    });
    // Node's empty POST reaches workerd over HTTP as a zero-length
    // stream. A locally constructed Request with no body misses this case.
    const wire = async (data?: string, length = "0") => {
      const r = await request();
      const headers = new Headers(r.headers);
      headers.set("content-length", length);
      return new Request(r.url, {
        method: "POST",
        headers,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            if (data) controller.enqueue(new TextEncoder().encode(data));
            controller.close();
          },
        }),
      });
    };
    const empty = await wire();
    expect(empty.body).not.toBeNull();
    expect(
      await (await monitorExpiry(empty, env, vopts())).json(),
    ).toMatchObject({
      mode: "observe",
      missed: false,
      wakeRequested: false,
    });
    const chunked = await wire();
    chunked.headers.set("transfer-encoding", "chunked");
    const unknownLength = await wire();
    unknownLength.headers.delete("content-length");
    for (const bad of [
      await wire("x"),
      await wire(undefined, "1"),
      chunked,
      unknownLength,
    ])
      await expect(monitorExpiry(bad, env, vopts())).rejects.toMatchObject({
        code: "invalid_input",
      });
    const unsigned = await wire();
    unsigned.headers.delete("authorization");
    await expect(monitorExpiry(unsigned, env, vopts())).rejects.toMatchObject({
      code: "unauthenticated",
    });
    expect(sent).toEqual([{ kind: "staging_install_ttl" }]);
    expect(await db.prepare("SELECT 1 FROM jobs").first()).toBeNull();
  });
});

describe("GitHub OIDC principal (4.4)", () => {
  it("is the staging api host only", () => {
    expect(STAGING_API_HOST).toBe("api.open-artifacts-staging.app");
  });

  it("pins come from every OIDC_* var; the workflow refs are a comma list", () => {
    expect(oidcPins(stagingEnv())).toEqual({
      audience: AUD,
      repository: REPO,
      repositoryId: "4242",
      jobWorkflowRefs: [
        WF,
        `${REPO}/.github/workflows/other.yml@refs/heads/main`,
      ],
      environment: "redline-staging",
    });
  });

  it("any OIDC_* var unset or empty: no pins", () => {
    for (const k of [
      "OIDC_AUDIENCE",
      "OIDC_REPOSITORY",
      "OIDC_REPOSITORY_ID",
      "OIDC_JOB_WORKFLOW_REFS",
      "OIDC_ENVIRONMENT",
    ] as const) {
      expect(oidcPins(stagingEnv({ [k]: undefined })), k).toBeNull();
      expect(oidcPins(stagingEnv({ [k]: "" })), k).toBeNull();
    }
    expect(oidcPins(stagingEnv({ OIDC_JOB_WORKFLOW_REFS: " , " }))).toBeNull();
  });

  it("environment is pinned to redline-staging; any other OIDC_ENVIRONMENT has no pins", () => {
    for (const v of ["production", "redline-staging ", "*"])
      expect(oidcPins(stagingEnv({ OIDC_ENVIRONMENT: v })), v).toBeNull();
    expect(oidcPins(stagingEnv())?.environment).toBe("redline-staging");
  });

  it("prod has no pins, whatever its vars say", () => {
    expect(oidcPins(stagingEnv({ OA_ENV: "prod" }))).toBeNull();
  });

  it("a good token is the oidc principal keyed by repository_id", async () => {
    const p = await oidcPrincipal(req(), stagingEnv(), await jwt(), vopts());
    expect(p).toEqual({
      kind: "oidc",
      actorKey: "oidc:4242",
      rateKey: "oidc:4242",
      label: REPO,
      scopes: [],
      sub: `repo:${REPO}:environment:redline-staging`,
      authAt: null,
      oidcWorkflow: "redline",
    });
  });

  it("prod refuses even a good token", async () => {
    expect(
      await oidcPrincipal(
        req(),
        stagingEnv({ OA_ENV: "prod" }),
        await jwt(),
        vopts(),
      ),
    ).toEqual(unauth);
  });

  it("prod refuses the oidc kind and an x-oa-test-user caller at authn, before any JWKS fetch", async () => {
    for (const OA_ENV of ["prod"] as const)
      for (const headers of [
        {} as Record<string, string>,
        { "x-oa-test-user": "a" },
      ]) {
        let calls = 0;
        const o: VerifyOptions = {
          ...vopts(),
          fetch: (async () => {
            calls++;
            return new Response(JSON.stringify({ keys: [jwk] }));
          }) as typeof fetch,
        };
        expect(
          await oidcPrincipal(
            req(headers),
            stagingEnv({ OA_ENV }),
            await jwt(),
            o,
          ),
        ).toEqual(unauth);
        expect(calls).toBe(0);
      }
  });

  it("another host refuses (the prod api host, a staging tenant)", async () => {
    for (const host of ["api.open-artifacts.app", "api.hosted.test"])
      expect(
        await oidcPrincipal(req({}, host), stagingEnv(), await jwt(), vopts()),
      ).toEqual(unauth);
  });

  it("missing pins refuse", async () => {
    expect(
      await oidcPrincipal(
        req(),
        stagingEnv({ OIDC_REPOSITORY_ID: undefined }),
        await jwt(),
        vopts(),
      ),
    ).toEqual(unauth);
  });

  it("any verify failure is 401, never the reason", async () => {
    for (const over of [
      { repository_id: "1" },
      { aud: "https://api.open-artifacts.app" },
      { exp: S - 61, iat: S - 300, nbf: S - 300 },
      { event_name: "pull_request" },
    ])
      expect(
        await oidcPrincipal(req(), stagingEnv(), await jwt(over), vopts()),
      ).toEqual(unauth);
  });

  it("returns release policy on the authenticated staging /me read under the previous trigger", async () => {
    const env = stagingEnv();
    const p = await oidcPrincipal(
      req(),
      env,
      await jwt({
        event_name: "workflow_dispatch",
        workflow_ref: `${REPO}/.github/workflows/release.yml@refs/heads/main`,
      }),
      vopts(),
    );
    if ("refusal" in p) throw new Error("release dispatch refused");
    const result = await call(fakeEnv(env), p, "R1");
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ principal: "oidc", env: "staging" });
    expect(result.headers[RELEASE_EVENTS_HEADER]).toBe(
      "workflow_dispatch,push",
    );
  });

  it("refuses a push from a different parent even with the pinned reusable job", async () => {
    const p = await oidcPrincipal(
      req(),
      stagingEnv(),
      await jwt({ event_name: "push", workflow_ref: WF }),
      vopts(),
    );
    expect(p).toEqual(unauth);
  });

  it("accepts push on redline-staging.yml@refs/heads/main, refuses pull_request and off-main push", async () => {
    const p = await oidcPrincipal(
      req(),
      stagingEnv(),
      await jwt({
        event_name: "push",
        workflow_ref: `${REPO}/.github/workflows/release.yml@refs/heads/main`,
      }),
      vopts(),
    );
    expect(p).toMatchObject({
      kind: "oidc",
      actorKey: "oidc:4242",
      releaseEvents: "workflow_dispatch,push",
      oidcWorkflow: "redline",
    });
    expect(
      await oidcPrincipal(
        req(),
        stagingEnv(),
        await jwt({ event_name: "pull_request" }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req(),
        stagingEnv(),
        await jwt({ event_name: "push", ref: "refs/heads/feature" }),
        vopts(),
      ),
    ).toEqual(unauth);
  });

  it("x-oa-test-user a|b|c: the self-serve test user (M4)", async () => {
    for (const l of ["a", "b", "c"]) {
      const p = await oidcPrincipal(
        req({ "x-oa-test-user": l }),
        stagingEnv(),
        await jwt(),
        vopts(),
      );
      expect(p).toEqual({
        kind: "user",
        actorKey: `user:rl-test-${l}`,
        rateKey: `user:rl-test-${l}`,
        label: `rl-test-${l}@test.invalid`,
        scopes: [],
        email: `rl-test-${l}@test.invalid`,
        sub: `rl-test-${l}`,
        hd: "test.invalid",
        authAt: null,
      });
    }
  });

  it("any other x-oa-test-user value refuses", async () => {
    for (const v of ["d", "A", "", "a,b", "admin"])
      expect(
        await oidcPrincipal(
          req({ "x-oa-test-user": v }),
          stagingEnv(),
          await jwt(),
          vopts(),
        ),
        v,
      ).toEqual(unauth);
  });
});

describe("the test admin's workflow (#1053)", () => {
  const TA = TEST_ADMIN_WORKFLOW_REF;
  const env = () => stagingEnv({ OIDC_JOB_WORKFLOW_REFS: `${WF},${TA}` });

  it("is pinned to staging-test-admin.yml on main", () => {
    expect(TA).toBe(
      `${REPO}/.github/workflows/staging-test-admin.yml@refs/heads/main`,
    );
  });

  it("its JWT is an oidc principal marked test-admin; red-line's is marked redline", async () => {
    const a = await oidcPrincipal(
      req(),
      env(),
      await jwt({ job_workflow_ref: TA }),
      vopts(),
    );
    expect(a).toMatchObject({ kind: "oidc", oidcWorkflow: "test-admin" });
    const r = await oidcPrincipal(req(), env(), await jwt(), vopts());
    expect(r).toMatchObject({ kind: "oidc", oidcWorkflow: "redline" });
  });

  it("its own rate bucket, and its run recorded for audit; red-line keeps the shared key and no run", async () => {
    const a = await oidcPrincipal(
      req(),
      env(),
      await jwt({ job_workflow_ref: TA, actor: "octocat", run_id: "99" }),
      vopts(),
    );
    expect(a).toMatchObject({
      actorKey: "oidc:4242",
      rateKey: "oidc:4242:test-admin",
      oidcRun: { actor: "octocat", runId: "99", workflowRef: TA },
    });
    const r = await oidcPrincipal(
      req(),
      env(),
      await jwt({ actor: "x" }),
      vopts(),
    );
    expect(r).toMatchObject({ rateKey: "oidc:4242" });
    expect(r).not.toHaveProperty("oidcRun");
  });

  it("its JWT is never a test user", async () => {
    for (const u of ["a", "b", "c"])
      expect(
        await oidcPrincipal(
          req({ [TEST_USER_HEADER]: u }),
          env(),
          await jwt({ job_workflow_ref: TA }),
          vopts(),
        ),
        u,
      ).toEqual(unauth);
  });

  it("refused unless the workflow is in OIDC_JOB_WORKFLOW_REFS, and off main", async () => {
    expect(
      await oidcPrincipal(
        req(),
        stagingEnv(),
        await jwt({ job_workflow_ref: TA }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req(),
        env(),
        await jwt({ job_workflow_ref: TA, ref: "refs/heads/feature" }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req(),
        env(),
        await jwt({
          job_workflow_ref: TA.replace("@refs/heads/main", "@refs/heads/x"),
        }),
        vopts(),
      ),
    ).toEqual(unauth);
  });
});

describe("the test member's workflow (staging-test-member.yml)", () => {
  const TM = TEST_MEMBER_WORKFLOW_REF;
  const env = () => stagingEnv({ OIDC_JOB_WORKFLOW_REFS: `${WF},${TM}` });

  it("is pinned to staging-test-member.yml on main", () => {
    expect(TM).toBe(
      `${REPO}/.github/workflows/staging-test-member.yml@refs/heads/main`,
    );
  });

  it("its JWT is an oidc principal marked test-member, with its own actor and rate keys", async () => {
    const m = await oidcPrincipal(
      req(),
      env(),
      await jwt({ job_workflow_ref: TM }),
      vopts(),
    );
    expect(m).toMatchObject({
      kind: "oidc",
      oidcWorkflow: "test-member",
      actorKey: "oidc:4242:test-member",
      rateKey: "oidc:4242:test-member",
    });
    expect(m).not.toHaveProperty("oidcRun");
    const r = await oidcPrincipal(req(), env(), await jwt(), vopts());
    expect(r).toMatchObject({
      oidcWorkflow: "redline",
      actorKey: "oidc:4242",
      rateKey: "oidc:4242",
    });
  });

  it("its JWT is never a test user", async () => {
    for (const u of ["a", "b", "c"])
      expect(
        await oidcPrincipal(
          req({ [TEST_USER_HEADER]: u }),
          env(),
          await jwt({ job_workflow_ref: TM }),
          vopts(),
        ),
        u,
      ).toEqual(unauth);
  });

  it("refused unless the workflow is in OIDC_JOB_WORKFLOW_REFS, off main, on prod, or off the staging host", async () => {
    expect(
      await oidcPrincipal(
        req(),
        stagingEnv(),
        await jwt({ job_workflow_ref: TM }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req(),
        env(),
        await jwt({ job_workflow_ref: TM, ref: "refs/heads/feature" }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req(),
        env(),
        await jwt({
          job_workflow_ref: TM.replace("@refs/heads/main", "@refs/heads/x"),
        }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req(),
        { ...env(), OA_ENV: "prod" } as Env,
        await jwt({ job_workflow_ref: TM }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req({}, "api.open-artifacts.app"),
        env(),
        await jwt({ job_workflow_ref: TM }),
        vopts(),
      ),
    ).toEqual(unauth);
  });
});

describe("each allowed workflow ref maps to its own scope; none falls back", () => {
  const OTHER = `${REPO}/.github/workflows/other.yml@refs/heads/main`;

  it("red-line's ref is pinned and maps to redline", async () => {
    expect(REDLINE_WORKFLOW_REF).toBe(WF);
    expect(
      await oidcPrincipal(req(), stagingEnv(), await jwt(), vopts()),
    ).toMatchObject({ kind: "oidc", oidcWorkflow: "redline" });
  });

  it("a ref in OIDC_JOB_WORKFLOW_REFS with no scope of its own is 401, as an oidc caller or a test user", async () => {
    // stagingEnv's OIDC_JOB_WORKFLOW_REFS lists other.yml, so verify passes.
    expect(oidcPins(stagingEnv())?.jobWorkflowRefs).toContain(OTHER);
    expect(
      await oidcPrincipal(
        req(),
        stagingEnv(),
        await jwt({ job_workflow_ref: OTHER }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req({ [TEST_USER_HEADER]: "a" }),
        stagingEnv(),
        await jwt({ job_workflow_ref: OTHER }),
        vopts(),
      ),
    ).toEqual(unauth);
  });
});

describe("the fixture workflow (staging-test-install.yml)", () => {
  const TI = TEST_INSTALL_WORKFLOW_REF;
  const env = () => stagingEnv({ OIDC_JOB_WORKFLOW_REFS: `${WF},${TI}` });
  const mkOwner = async () => {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const raw = (await crypto.subtle.exportKey(
      "raw",
      pair.publicKey,
    )) as ArrayBuffer;
    const pub = b64u(raw);
    return {
      pub,
      privateKey: pair.privateKey,
      keyId: await fixtureOwnerKeyId(pub),
    };
  };

  it("is pinned to staging-test-install.yml on main", () => {
    expect(TI).toBe(
      `${REPO}/.github/workflows/staging-test-install.yml@refs/heads/main`,
    );
  });

  it("maps create runs to run_id + ownerKeyId and verifies signed Ed25519 delete proofs", async () => {
    const ownerA = await mkOwner();
    const ownerB = await mkOwner();
    const createA = await oidcPrincipal(
      req({ [FIXTURE_OWNER_KEY_HEADER]: ownerA.pub }),
      env(),
      await jwt({ job_workflow_ref: TI, run_id: "1001" }),
      vopts(),
    );
    const createB = await oidcPrincipal(
      req({ [FIXTURE_OWNER_KEY_HEADER]: ownerB.pub }),
      env(),
      await jwt({ job_workflow_ref: TI, run_id: "1002" }),
      vopts(),
    );
    expect(createA).toMatchObject({
      kind: "oidc",
      oidcWorkflow: "test-install",
      testInstallMode: "create",
      actorKey: testInstallActorKey("4242", "1001", ownerA.keyId),
      rateKey: "oidc:4242:test-install",
    });
    expect(createB).toMatchObject({
      kind: "oidc",
      oidcWorkflow: "test-install",
      testInstallMode: "create",
      actorKey: testInstallActorKey("4242", "1002", ownerB.keyId),
      rateKey: "oidc:4242:test-install",
    });
    expect((createA as { actorKey: string }).actorKey).not.toBe(
      (createB as { actorKey: string }).actorKey,
    );

    const proofA = await signFixtureDeleteProof(ownerA.privateKey, {
      repositoryId: "4242",
      installId: "iabcdefgh234",
      expiresAt: T + 10 * 60_000,
    });
    const delA = await oidcPrincipal(
      req({
        [FIXTURE_OWNER_KEY_HEADER]: ownerA.pub,
        [FIXTURE_DELETE_PROOF_HEADER]: proofA,
      }),
      env(),
      await jwt({ job_workflow_ref: TI, run_id: "2001" }),
      vopts(),
    );
    expect(delA).toMatchObject({
      kind: "oidc",
      oidcWorkflow: "test-install",
      testInstallMode: "delete",
      actorKey: testInstallDeleteActorKey("4242", ownerA.keyId, "iabcdefgh234"),
      rateKey: "oidc:4242:test-install",
    });

    // Wrong owner key, expired proof, or tampered install ID all fail closed (401).
    expect(
      await oidcPrincipal(
        req({
          [FIXTURE_OWNER_KEY_HEADER]: ownerB.pub,
          [FIXTURE_DELETE_PROOF_HEADER]: proofA,
        }),
        env(),
        await jwt({ job_workflow_ref: TI, run_id: "2002" }),
        vopts(),
      ),
    ).toEqual(unauth);
    const expiredProof = await signFixtureDeleteProof(ownerA.privateKey, {
      repositoryId: "4242",
      installId: "iabcdefgh234",
      expiresAt: T - 1,
    });
    expect(
      await oidcPrincipal(
        req({
          [FIXTURE_OWNER_KEY_HEADER]: ownerA.pub,
          [FIXTURE_DELETE_PROOF_HEADER]: expiredProof,
        }),
        env(),
        await jwt({ job_workflow_ref: TI, run_id: "2003" }),
        vopts(),
      ),
    ).toEqual(unauth);
  });

  it("refuses missing run_id, missing/malformed owner key, bad delete proof, and x-oa-test-user", async () => {
    const owner = await mkOwner();
    // Missing run_id
    expect(
      await oidcPrincipal(
        req({ [FIXTURE_OWNER_KEY_HEADER]: owner.pub }),
        env(),
        await jwt({ job_workflow_ref: TI }),
        vopts(),
      ),
    ).toEqual(unauth);
    // Missing or malformed owner key
    const badOwnerHeaders: Record<string, string>[] = [
      {},
      { [FIXTURE_OWNER_KEY_HEADER]: "" },
      { [FIXTURE_OWNER_KEY_HEADER]: "bad-key" },
    ];
    for (const h of badOwnerHeaders)
      expect(
        await oidcPrincipal(
          req(h),
          env(),
          await jwt({ job_workflow_ref: TI, run_id: "1001" }),
          vopts(),
        ),
        JSON.stringify(h),
      ).toEqual(unauth);
    // Malformed delete proof
    expect(
      await oidcPrincipal(
        req({
          [FIXTURE_OWNER_KEY_HEADER]: owner.pub,
          [FIXTURE_DELETE_PROOF_HEADER]: "bad.proof",
        }),
        env(),
        await jwt({ job_workflow_ref: TI, run_id: "1001" }),
        vopts(),
      ),
    ).toEqual(unauth);
    for (const u of ["a", "b", "c"])
      expect(
        await oidcPrincipal(
          req({
            [FIXTURE_OWNER_KEY_HEADER]: owner.pub,
            [TEST_USER_HEADER]: u,
          }),
          env(),
          await jwt({ job_workflow_ref: TI, run_id: "1001" }),
          vopts(),
        ),
        u,
      ).toEqual(unauth);
  });

  it("refused unless listed in OIDC_JOB_WORKFLOW_REFS, off main, on prod, or off staging host", async () => {
    const owner = await mkOwner();
    const h = { [FIXTURE_OWNER_KEY_HEADER]: owner.pub };
    expect(
      await oidcPrincipal(
        req(h),
        stagingEnv(),
        await jwt({ job_workflow_ref: TI, run_id: "1001" }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req(h),
        env(),
        await jwt({
          job_workflow_ref: TI,
          run_id: "1001",
          ref: "refs/heads/feature",
        }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req(h),
        { ...env(), OA_ENV: "prod" } as Env,
        await jwt({ job_workflow_ref: TI, run_id: "1001" }),
        vopts(),
      ),
    ).toEqual(unauth);
    expect(
      await oidcPrincipal(
        req(h, "api.open-artifacts.app"),
        env(),
        await jwt({ job_workflow_ref: TI, run_id: "1001" }),
        vopts(),
      ),
    ).toEqual(unauth);
  });
});
