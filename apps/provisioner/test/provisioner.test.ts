import { NonRetryableError } from "cloudflare:workflows";
import {
  HOSTED_DOMAINS,
  NAMESPACES,
  PROVISIONER_MAX_TOKEN_DAYS,
  WfpProvisioner,
} from "@oa/provision";
import { describe, expect, it } from "vitest";
import {
  deployEnv,
  type ProvisionerEnv,
  provisionerFor,
  provisionerOptions,
} from "../src/provisioner.js";

// The provisioner's WfpProvisioner (design v7 2.5): the token from Secrets
// Store, the env's namespace and domains, the R2 release reader, an
// ss-<signupId> owner token, and an end date up to 400 days out.

const TOKEN = "cf-test-token-value";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const LABEL = "ss-01JBQ4ZKXW5V9R3M2N8P6T7Y0A";

const mkEnv = (o: Partial<ProvisionerEnv> = {}, gets: string[] = []) =>
  ({
    OA_ENV: "staging",
    ACCOUNT_ID: ACCOUNT,
    DISPATCHER: {} as DispatchNamespace,
    RELEASES: {} as R2Bucket,
    PROVISION_TOKEN: {
      get: async () => {
        gets.push("get");
        return TOKEN;
      },
    } as SecretsStoreSecret,
    ...o,
  }) satisfies ProvisionerEnv;

const io = (calls: { url: string; auth: string | null }[] = []) => ({
  fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push({ url: req.url, auth: req.headers.get("authorization") });
    return Response.json({
      success: true,
      errors: [],
      messages: [],
      result: { id: "t", status: "active" },
    });
  }) as typeof fetch,
  now: () => 0,
  sleep: async () => {},
});

describe("deployEnv", () => {
  it("is staging or prod; anything else is a terminal internal error", () => {
    expect(deployEnv("staging")).toBe("staging");
    expect(deployEnv("prod")).toBe("prod");
    for (const v of ["", "Staging", "production", "{{OA_ENV}}", " prod"]) {
      const e = (() => {
        try {
          deployEnv(v);
        } catch (x) {
          return x;
        }
      })();
      expect(e, v).toBeInstanceOf(NonRetryableError);
      expect((e as Error).message).toBe("internal");
    }
  });
});

const JOB = "01JOB0000000000000000000AA";

describe("provisionerOptions", () => {
  it("for each env: namespace target, hosted domains, ss- owner token, install id required, maxTokenDays 400", async () => {
    for (const env of ["staging", "prod"] as const) {
      const o = await provisionerOptions(
        mkEnv({ OA_ENV: env }),
        LABEL,
        io(),
        JOB,
      );
      expect(o.env).toBe(env);
      expect(o.target).toEqual({ kind: "namespace", ns: NAMESPACES[env] });
      expect(o.domains).toEqual(HOSTED_DOMAINS[env]);
      expect(o.ciOwnerToken).toEqual({ label: LABEL });
      expect(o.requireInstallId).toBe(true);
      expect(o.maxTokenDays).toBe(PROVISIONER_MAX_TOKEN_DAYS);
      expect(PROVISIONER_MAX_TOKEN_DAYS).toBe(400);
      // No PAT file on a Worker; Turnstile and onStep are W3's.
      expect(o).not.toHaveProperty("patDir");
      expect(o.release).toBeDefined();
      // 4.9: provision's own hosted_audit rows are the job's.
      expect(o.auditActor).toBe(`job:${JOB}`);
    }
  });

  it("STAGING_BUS_SLUGS: staging parses it strictly, prod always gets an empty list (#1299)", async () => {
    const v = "rl-agents,bus1299-b, bad,X";
    const st = await provisionerOptions(
      mkEnv({ OA_ENV: "staging", STAGING_BUS_SLUGS: v }),
      LABEL,
      io(),
      JOB,
    );
    expect(st.stagingBusSlugs).toEqual(["rl-agents", "bus1299-b"]);
    const none = await provisionerOptions(mkEnv(), LABEL, io(), JOB);
    expect(none.stagingBusSlugs).toEqual([]);
    const prod = await provisionerOptions(
      mkEnv({ OA_ENV: "prod", STAGING_BUS_SLUGS: v }),
      LABEL,
      io(),
      JOB,
    );
    expect(prod.stagingBusSlugs).toEqual([]);
  });

  it('STAGING_BUS_ALL: only "1" on staging turns it on; prod and absent are off (#2325)', async () => {
    const o = (e: Record<string, string>) =>
      provisionerOptions(mkEnv(e), LABEL, io(), JOB);
    expect(
      (await o({ OA_ENV: "staging", STAGING_BUS_ALL: "1" })).stagingBusAll,
    ).toBe(true);
    for (const v of ["0", "true", "", " 1"])
      expect(
        (await o({ OA_ENV: "staging", STAGING_BUS_ALL: v })).stagingBusAll,
      ).toBe(false);
    expect((await o({ OA_ENV: "staging" })).stagingBusAll).toBe(false);
    expect(
      (await o({ OA_ENV: "prod", STAGING_BUS_ALL: "1" })).stagingBusAll,
    ).toBe(false);
  });

  it('PROD_BUS_ALL: only "1" on prod turns it on; staging flag never does (#2325)', async () => {
    const o = (e: Record<string, string>) =>
      provisionerOptions(mkEnv(e), LABEL, io(), JOB);
    expect((await o({ OA_ENV: "prod", PROD_BUS_ALL: "1" })).prodBusAll).toBe(
      true,
    );
    for (const v of ["0", "true", "", " 1", "1 "])
      expect((await o({ OA_ENV: "prod", PROD_BUS_ALL: v })).prodBusAll).toBe(
        false,
      );
    expect((await o({ OA_ENV: "prod" })).prodBusAll).toBe(false);
    // The staging var does nothing on prod; the prod var does nothing on staging.
    const p = await o({ OA_ENV: "prod", STAGING_BUS_ALL: "1" });
    expect(p.prodBusAll).toBe(false);
    expect(p.stagingBusAll).toBe(false);
    const s = await o({ OA_ENV: "staging", PROD_BUS_ALL: "1" });
    expect(s.prodBusAll).toBe(false);
    expect(s.stagingBusAll).toBe(false);
  });

  it('OAUTH_BORN_D1: only "1" turns it on, in either env; absent and anything else are off (#1008)', async () => {
    const o = (e: Record<string, string>) =>
      provisionerOptions(mkEnv(e), LABEL, io(), JOB);
    for (const env of ["staging", "prod"]) {
      expect((await o({ OA_ENV: env, OAUTH_BORN_D1: "1" })).oauthBornD1).toBe(
        true,
      );
      for (const v of ["0", "true", "", " 1", "1 "])
        expect((await o({ OA_ENV: env, OAUTH_BORN_D1: v })).oauthBornD1).toBe(
          false,
        );
      expect((await o({ OA_ENV: env })).oauthBornD1).toBe(false);
    }
  });

  it("BROKER_AUTH_PROVIDERS defaults empty (fail-closed) and parses only exact github/microsoft/apple tokens (open-artifacts#3087)", async () => {
    const o = (e: Record<string, string>) =>
      provisionerOptions(mkEnv(e), LABEL, io(), JOB);
    for (const env of ["staging", "prod"]) {
      expect((await o({ OA_ENV: env })).brokerAuthProviders).toEqual([]);
      expect(
        (
          await o({
            OA_ENV: env,
            BROKER_AUTH_PROVIDERS: "microsoft,github,GITHUB, apple ,bogus",
          })
        ).brokerAuthProviders,
      ).toEqual(["microsoft", "github"]);
    }
  });

  it("reads PROVISION_TOKEN once and calls Cloudflare with it on ACCOUNT_ID", async () => {
    const gets: string[] = [];
    const calls: { url: string; auth: string | null }[] = [];
    const o = await provisionerOptions(mkEnv({}, gets), LABEL, io(calls), JOB);
    expect(gets).toEqual(["get"]);
    await o.cf.tokenVerify();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toMatch(/\/user\/tokens\/verify$/);
    expect(calls[0]?.auth).toBe(`Bearer ${TOKEN}`);
  });

  it("a Secrets Store failure is retryable internal, never its text", async () => {
    const env = mkEnv({
      PROVISION_TOKEN: {
        get: async () => {
          throw new Error(`secrets store down ${TOKEN}`);
        },
      } as SecretsStoreSecret,
    });
    const e = await provisionerOptions(env, LABEL, io(), JOB).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(NonRetryableError);
    expect(e.message).toBe("internal");
  });

  it("a bad OA_ENV is refused before the token is read", async () => {
    const gets: string[] = [];
    const e = await provisionerOptions(
      mkEnv({ OA_ENV: "dev" }, gets),
      LABEL,
      io(),
      JOB,
    ).catch((x) => x);
    expect(e).toBeInstanceOf(NonRetryableError);
    expect(gets).toEqual([]);
  });

  it("refuses a dedicated client before reading the provisioning token without dispatch", async () => {
    const gets: string[] = [];
    const env = mkEnv({ DISPATCHER: undefined }, gets);
    await expect(provisionerFor(env, LABEL, io(), JOB)).rejects.toThrow(
      /^invalid_state:/,
    );
    expect(gets).toEqual([]);
  });

  it("provisionerFor builds a WfpProvisioner from those options", async () => {
    expect(await provisionerFor(mkEnv(), LABEL, io(), JOB)).toBeInstanceOf(
      WfpProvisioner,
    );
  });
});
