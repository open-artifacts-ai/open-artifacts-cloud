import { deriveMemberHashKey, memberHash1 } from "@oa/provision/member-hash";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SharingEvidence } from "../src/sharing-evidence.js";

const ROOT = "m".repeat(44);
const hashes = (sdk: string, overrides: Record<string, string> = {}) =>
  SharingEvidence.prototype.hashes.call(
    {
      env: {
        OA_ENV: "staging",
        MEMBER_INDEX: "1",
        QUONFIG_SDK_KEY: sdk,
        OPTOUT_ROOT_KEY: ROOT,
        ...overrides,
      },
      ctx: { waitUntil: () => {} },
    } as unknown as SharingEvidence,
    ["alice@example.net"],
  );
const config = (key: string, value: boolean) => ({
  key,
  default: { rules: [{ criteria: [], value: { type: "bool", value } }] },
});
const flag = "sharing.cross_instance";
afterEach(() => vi.unstubAllGlobals());
describe("platform sharing rollout", () => {
  it("derives only h1 when Quonfig enables it in staging or prod, and honors kill", async () => {
    const expected = await memberHash1(
      await deriveMemberHashKey(ROOT),
      "alice@example.net",
    );
    vi.stubGlobal("fetch", async () =>
      Response.json({ configs: [config(flag, true)] }),
    );
    expect(await hashes("enabled")).toEqual([expected]);
    expect(await hashes("enabled-prod", { OA_ENV: "prod" })).toEqual([
      expected,
    ]);
    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [
          {
            key: flag,
            default: {
              rules: [
                {
                  criteria: [
                    {
                      propertyName: "install.host",
                      operator: "PROP_IS_ONE_OF",
                      valueToMatch: {
                        type: "stringList",
                        value: ["signup.open-artifacts.app"],
                      },
                    },
                    {
                      propertyName: "install.environment",
                      operator: "PROP_IS_ONE_OF",
                      valueToMatch: {
                        type: "stringList",
                        value: ["production"],
                      },
                    },
                  ],
                  value: { type: "bool", value: true },
                },
              ],
            },
          },
        ],
      }),
    );
    expect(await hashes("targeted-prod", { OA_ENV: "prod" })).toEqual([
      expected,
    ]);
    expect(await hashes("targeted-staging", { OA_ENV: "staging" })).toBeNull();
    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [config(flag, true), config(`kill.${flag}`, true)],
      }),
    );
    expect(await hashes("killed")).toBeNull();
    expect(await hashes("killed-prod", { OA_ENV: "prod" })).toBeNull();
  });
  it("refuses unknown env, missing keys, missing and unreachable flags", async () => {
    const request = vi.fn(async () => Response.json({ configs: [] }));
    vi.stubGlobal("fetch", request);
    expect(await hashes("")).toBeNull();
    expect(await hashes("bad-env", { OA_ENV: "dev" })).toBeNull();
    expect(await hashes("absent", { OPTOUT_ROOT_KEY: "" })).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(await hashes("missing-flag")).toBeNull();
    expect(await hashes("missing-flag-prod", { OA_ENV: "prod" })).toBeNull();
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    expect(await hashes("offline")).toBeNull();
  });
});
