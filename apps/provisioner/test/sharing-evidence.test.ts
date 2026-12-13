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
  it("derives only h1 when Quonfig enables it, and honors kill", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ configs: [config(flag, true)] }),
    );
    expect(await hashes("enabled")).toEqual([
      await memberHash1(await deriveMemberHashKey(ROOT), "alice@example.net"),
    ]);
    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [config(flag, true), config(`kill.${flag}`, true)],
      }),
    );
    expect(await hashes("killed")).toBeNull();
  });
  it("refuses production, missing keys, missing and unreachable flags", async () => {
    const request = vi.fn(async () => Response.json({ configs: [] }));
    vi.stubGlobal("fetch", request);
    expect(await hashes("")).toBeNull();
    expect(await hashes("prod", { OA_ENV: "prod" })).toBeNull();
    expect(await hashes("absent", { OPTOUT_ROOT_KEY: "" })).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(await hashes("missing-flag")).toBeNull();
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    expect(await hashes("offline")).toBeNull();
  });
});
