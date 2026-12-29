import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformFlags } from "../src/platform-flags-rpc.js";

const paidMultiWorkspace = (
  sdk: string,
  overrides: Record<string, string> = {},
) =>
  PlatformFlags.prototype.paidMultiWorkspace.call({
    env: {
      OA_ENV: "staging",
      QUONFIG_SDK_KEY: sdk,
      ...overrides,
    },
    ctx: { waitUntil: () => {} },
  } as unknown as PlatformFlags);

const config = (key: string, value: boolean) => ({
  key,
  default: { rules: [{ criteria: [], value: { type: "bool", value } }] },
});

const FLAG = "signup.multi_workspace_paid";

afterEach(() => vi.unstubAllGlobals());

describe("PlatformFlags RPC (signup.multi_workspace_paid)", () => {
  it("evaluates signup.multi_workspace_paid in staging and prod, honors targeting and kill switch", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ configs: [config(FLAG, true)] }),
    );
    expect(await paidMultiWorkspace("pmw-enabled-staging")).toBe(true);
    expect(
      await paidMultiWorkspace("pmw-enabled-prod", { OA_ENV: "prod" }),
    ).toBe(true);

    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [
          {
            key: FLAG,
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
    expect(
      await paidMultiWorkspace("pmw-targeted-prod", { OA_ENV: "prod" }),
    ).toBe(true);
    expect(
      await paidMultiWorkspace("pmw-targeted-staging", { OA_ENV: "staging" }),
    ).toBe(false);

    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [config(FLAG, true), config(`kill.${FLAG}`, true)],
      }),
    );
    expect(await paidMultiWorkspace("pmw-killed-staging")).toBe(false);
    expect(
      await paidMultiWorkspace("pmw-killed-prod", { OA_ENV: "prod" }),
    ).toBe(false);
  });

  it("fails closed (false) for missing key, unknown env, false/missing flag, HTTP 503, and thrown fetch", async () => {
    const request = vi.fn(async () => Response.json({ configs: [] }));
    vi.stubGlobal("fetch", request);
    expect(await paidMultiWorkspace("")).toBe(false);
    expect(await paidMultiWorkspace("pmw-bad-env", { OA_ENV: "dev" })).toBe(
      false,
    );
    expect(request).not.toHaveBeenCalled();

    expect(await paidMultiWorkspace("pmw-missing-flag")).toBe(false);
    expect(
      await paidMultiWorkspace("pmw-missing-flag-prod", { OA_ENV: "prod" }),
    ).toBe(false);

    vi.stubGlobal("fetch", async () =>
      Response.json({ configs: [config(FLAG, false)] }),
    );
    expect(await paidMultiWorkspace("pmw-explicit-false")).toBe(false);

    // An unrelated enabled runtime flag (such as sharing.cross_instance) must
    // never bleed into signup.multi_workspace_paid.
    vi.stubGlobal("fetch", async () =>
      Response.json({ configs: [config("sharing.cross_instance", true)] }),
    );
    expect(await paidMultiWorkspace("pmw-no-cross-bleed")).toBe(false);

    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    expect(await paidMultiWorkspace("pmw-offline")).toBe(false);

    vi.stubGlobal("fetch", async () => {
      throw new Error("network down");
    });
    expect(await paidMultiWorkspace("pmw-throws")).toBe(false);
  });

  it("fails closed on weighted rules in either base flag or kill switch (no key-alias Murmur3 drift)", async () => {
    const fiftyFiftyTrueFirst = {
      type: "weighted_values",
      value: {
        weightedValues: [
          { weight: 50, value: { type: "bool", value: true } },
          { weight: 50, value: { type: "bool", value: false } },
        ],
      },
    };

    // 50/50 true-first weighted rule on base flag (no hash property) -> false.
    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [
          {
            key: FLAG,
            default: {
              rules: [{ criteria: [], value: fiftyFiftyTrueFirst }],
            },
          },
        ],
      }),
    );
    expect(await paidMultiWorkspace("pmw-weighted-base-staging")).toBe(false);
    expect(
      await paidMultiWorkspace("pmw-weighted-base-prod", { OA_ENV: "prod" }),
    ).toBe(false);

    // Always-on base flag + 50/50 true-first weighted rule on kill switch -> false.
    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [
          config(FLAG, true),
          {
            key: `kill.${FLAG}`,
            default: {
              rules: [{ criteria: [], value: fiftyFiftyTrueFirst }],
            },
          },
        ],
      }),
    );
    expect(await paidMultiWorkspace("pmw-weighted-kill-staging")).toBe(false);
    expect(
      await paidMultiWorkspace("pmw-weighted-kill-prod", { OA_ENV: "prod" }),
    ).toBe(false);

    // Environment-scoped weighted rules on either base flag or kill switch -> false.
    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [
          {
            key: FLAG,
            environment: {
              id: "staging",
              rules: [{ criteria: [], value: fiftyFiftyTrueFirst }],
            },
            default: {
              rules: [{ criteria: [], value: { type: "bool", value: true } }],
            },
          },
        ],
      }),
    );
    expect(await paidMultiWorkspace("pmw-env-weighted-base")).toBe(false);

    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [
          config(FLAG, true),
          {
            key: `kill.${FLAG}`,
            environment: {
              id: "production",
              rules: [{ criteria: [], value: fiftyFiftyTrueFirst }],
            },
            default: {
              rules: [{ criteria: [], value: { type: "bool", value: false } }],
            },
          },
        ],
      }),
    );
    expect(
      await paidMultiWorkspace("pmw-env-weighted-kill", { OA_ENV: "prod" }),
    ).toBe(false);
  });

  it("evaluates normal boolean rules with segments, criteria, and boolean kill switch accurately", async () => {
    const prodSegment = {
      key: "platform-prod-host",
      type: "segment",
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
            ],
            value: { type: "bool", value: true },
          },
        ],
      },
    };
    const flagWithSegment = {
      key: FLAG,
      default: {
        rules: [
          {
            criteria: [
              {
                operator: "IN_SEG",
                valueToMatch: { type: "string", value: "platform-prod-host" },
              },
            ],
            value: { type: "bool", value: true },
          },
        ],
      },
    };

    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [prodSegment, flagWithSegment, config(`kill.${FLAG}`, false)],
      }),
    );
    expect(await paidMultiWorkspace("pmw-seg-prod", { OA_ENV: "prod" })).toBe(
      true,
    );
    expect(
      await paidMultiWorkspace("pmw-seg-staging", { OA_ENV: "staging" }),
    ).toBe(false);

    vi.stubGlobal("fetch", async () =>
      Response.json({
        configs: [prodSegment, flagWithSegment, config(`kill.${FLAG}`, true)],
      }),
    );
    expect(
      await paidMultiWorkspace("pmw-seg-killed-prod", { OA_ENV: "prod" }),
    ).toBe(false);
  });
});
