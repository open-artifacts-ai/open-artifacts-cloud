import { deriveMemberHashKey, memberHash1 } from "@oa/provision/member-hash";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayMemberHash } from "../src/gateway-member-hash.js";

const ROOT = "m".repeat(44);
const hashEmail = (
  address: unknown,
  overrides: Record<string, string | undefined> = {},
) =>
  GatewayMemberHash.prototype.hashEmail.call(
    {
      env: {
        OA_ENV: "staging",
        MEMBER_INDEX: "1",
        OPTOUT_ROOT_KEY: ROOT,
        ...overrides,
      },
      ctx: { waitUntil: () => {} },
    } as unknown as GatewayMemberHash,
    address as string,
  );

afterEach(() => vi.unstubAllGlobals());

describe("GatewayMemberHash", () => {
  it("derives h1 in staging and prod without Quonfig or any network call", async () => {
    const request = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", request);
    const expected = await memberHash1(
      await deriveMemberHashKey(ROOT),
      "alice@example.net",
    );
    expect(await hashEmail("alice@example.net")).toBe(expected);
    expect(await hashEmail("alice@example.net", { OA_ENV: "prod" })).toBe(
      expected,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("returns null when preconditions fail or address is invalid", async () => {
    expect(await hashEmail("alice@example.net", { OA_ENV: "dev" })).toBeNull();
    expect(
      await hashEmail("alice@example.net", { OA_ENV: undefined }),
    ).toBeNull();
    expect(
      await hashEmail("alice@example.net", { MEMBER_INDEX: "0" }),
    ).toBeNull();
    expect(
      await hashEmail("alice@example.net", { MEMBER_INDEX: undefined }),
    ).toBeNull();
    expect(
      await hashEmail("alice@example.net", { OPTOUT_ROOT_KEY: "" }),
    ).toBeNull();
    expect(
      await hashEmail("alice@example.net", { OPTOUT_ROOT_KEY: undefined }),
    ).toBeNull();
    expect(await hashEmail("")).toBeNull();
    expect(await hashEmail("a".repeat(321))).toBeNull();
    expect(await hashEmail(null)).toBeNull();
    expect(await hashEmail(123)).toBeNull();
  });
});
