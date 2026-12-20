import { describe, expect, it } from "vitest";
import { deriveOptoutHashKey } from "../src/optout-key.js";
import { provisionerOptions, Transient } from "../src/provisioner.js";

const ROOT = "r".repeat(44);
const io = {
  fetch: (async () => new Response("{}")) as typeof fetch,
  now: () => 0,
  sleep: async () => {},
};
// A reference HKDF-SHA-256 (RFC 5869), independent of the module under test.
async function ref(root: string): Promise<string> {
  const { createHmac } = await import("node:crypto");
  const prk = createHmac("sha256", Buffer.alloc(32)).update(root).digest();
  const okm = createHmac("sha256", prk)
    .update(Buffer.concat([Buffer.from("oa-optout-v1"), Buffer.from([1])]))
    .digest();
  return okm.toString("base64url");
}
const env = (o: Record<string, string | undefined>) =>
  ({
    PROVISION_TOKEN: { get: async () => "tok" },
    DISPATCHER: {},
    RELEASES: {},
    ACCOUNT_ID: "a".repeat(32),
    OA_ENV: "staging",
    ...o,
  }) as never;

describe("OPTOUT_HASH_KEY derivation", () => {
  it("is HKDF-SHA-256 of the root, info oa-optout-v1, and deterministic", async () => {
    const k = await deriveOptoutHashKey(ROOT);
    expect(k).toBe(await ref(ROOT));
    expect(await deriveOptoutHashKey(ROOT)).toBe(k);
    expect(await deriveOptoutHashKey("s".repeat(44))).not.toBe(k);
  });
  it("is in every install's options when OPTOUT_LIST is 1, identical across calls, absent when 0", async () => {
    const on = { OPTOUT_LIST: "1", OPTOUT_ROOT_KEY: ROOT };
    const a = await provisionerOptions(env(on), "l", io, "j1");
    const b = await provisionerOptions(env(on), "l", io, "j2");
    expect(a.optoutHashKey).toBe(await ref(ROOT));
    expect(b.optoutHashKey).toBe(a.optoutHashKey);
    for (const off of [{ OPTOUT_LIST: "0", OPTOUT_ROOT_KEY: ROOT }, {}]) {
      const o = await provisionerOptions(env(off), "l", io, "j3");
      expect(o.optoutHashKey).toBeUndefined();
    }
  });
  it("on without the root is a retryable failure (Transient), so a late secret still lets the job run", async () => {
    await expect(
      provisionerOptions(env({ OPTOUT_LIST: "1" }), "l", io, "j4"),
    ).rejects.toBeInstanceOf(Transient);
  });
});

describe("the platform PostHog key (open-artifacts#2479)", () => {
  it("passes POSTHOG_KEY and POSTHOG_HOST from the Worker's own env", async () => {
    const o = await provisionerOptions(
      env({ POSTHOG_KEY: "phc_x", POSTHOG_HOST: "https://eu.i.posthog.com" }),
      "l",
      io,
      "p1",
    );
    expect(o.posthogKey).toBe("phc_x");
    expect(o.posthogHost).toBe("https://eu.i.posthog.com");
  });
  it("absent or empty is absent, and a host without a key is dropped", async () => {
    for (const e of [
      {},
      { POSTHOG_KEY: "" },
      { POSTHOG_HOST: "https://eu.i.posthog.com" },
    ]) {
      const o = await provisionerOptions(env(e), "l", io, "p2");
      expect(o.posthogKey).toBeUndefined();
      expect(o.posthogHost).toBeUndefined();
    }
  });
});

describe("the platform Quonfig SDK key (open-artifacts#3947)", () => {
  it("passes QUONFIG_SDK_KEY from the Worker's own env (trimmed)", async () => {
    const o = await provisionerOptions(
      env({ QUONFIG_SDK_KEY: "  qf_sk_test_1234567890  " }),
      "l",
      io,
      "q1",
    );
    expect(o.quonfigSdkKey).toBe("qf_sk_test_1234567890");
  });
  it("absent, empty, or whitespace-only is omitted cleanly with zero error", async () => {
    for (const e of [{}, { QUONFIG_SDK_KEY: "" }, { QUONFIG_SDK_KEY: "   " }]) {
      const o = await provisionerOptions(env(e), "l", io, "q2");
      expect(o.quonfigSdkKey).toBeUndefined();
    }
  });
});

describe("MEMBER_HASH_KEY derivation (cloud #849)", () => {
  const refMember = async (root: string) => {
    const { createHmac } = await import("node:crypto");
    const prk = createHmac("sha256", Buffer.alloc(32)).update(root).digest();
    return createHmac("sha256", prk)
      .update(Buffer.concat([Buffer.from("oa-member-v1"), Buffer.from([1])]))
      .digest()
      .toString("base64url");
  };
  it("is in the options only when MEMBER_INDEX is 1, from OPTOUT_ROOT_KEY, and differs from the opt-out key", async () => {
    const on = { MEMBER_INDEX: "1", OPTOUT_ROOT_KEY: ROOT };
    const a = await provisionerOptions(env(on), "l", io, "j1");
    expect(a.memberHashKey).toBe(await refMember(ROOT));
    expect(a.memberHashKey).not.toBe(await ref(ROOT));
    expect(a.optoutHashKey).toBeUndefined();
    for (const off of [{ MEMBER_INDEX: "0", OPTOUT_ROOT_KEY: ROOT }, {}]) {
      const o = await provisionerOptions(env(off), "l", io, "j3");
      expect(o.memberHashKey).toBeUndefined();
    }
  });
  it("on without the root is a retryable failure", async () => {
    await expect(
      provisionerOptions(env({ MEMBER_INDEX: "1" }), "l", io, "j4"),
    ).rejects.toBeInstanceOf(Transient);
  });
});
