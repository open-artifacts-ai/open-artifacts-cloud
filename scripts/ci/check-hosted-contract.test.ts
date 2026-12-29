import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  bootstrap,
  CONTRACT_PATH,
  LEGACY_SHA,
  ROOT,
  readPin,
} from "../../packages/provision/contract/read.ts";
import {
  type HostedContract,
  HOSTED_CONTRACT_MAX_BYTES as LIMIT,
  parseHostedContract,
} from "../../packages/provision/contract/schema.ts";
import { POLICY_FILES } from "../../packages/provision/contract/verdict.ts";
import {
  candidateHeads,
  check,
  fetchContract,
  report,
} from "./check-hosted-contract.ts";
import { DIRECT_FILES } from "./pin-bump.ts";
import { PIN_FILES } from "./release-gate.ts";

const sha = "464703b1527901c7310c82b5bf837b879a64ab06";
const other = "b".repeat(40);
const api = "https://api.github.com";
const raw = readFileSync(
  join(ROOT, "packages/provision/contract/hosted.v1.json"),
);
const fresh = () => parseHostedContract(raw.toString("utf8"));
const oid = (body: Buffer) =>
  createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
const result = (repository: unknown) => Response.json({ data: { repository } });
const page = (nodes: unknown[], endCursor: string | null = null) => ({
  nodes,
  pageInfo: { hasNextPage: !!endCursor, endCursor },
});
const temp: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cloud-contract-"));
  temp.push(dir);
  const root = join(dir, "private");
  mkdirSync(root);
  writeFileSync(join(root, "PUBLIC_PIN"), `sha=${LEGACY_SHA}\n`);
  return root;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of temp.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function mockGit(
  body = raw,
  overrides = {},
  commit = sha,
  response?: Response,
) {
  const file = {
    path: CONTRACT_PATH,
    type: "blob",
    mode: 0o100644,
    size: body.length,
    oid: oid(body),
    ...overrides,
  };
  return vi.fn<typeof fetch>(async (url) => {
    if (url === api + "/graphql")
      return result({ object: { oid: commit, file } });
    return response ?? new Response(new Uint8Array(body));
  });
}

describe("candidate data boundary", () => {
  it("requests only the regular file at the exact SHA and its verified raw blob", async () => {
    const get = mockGit();
    expect(oid(raw)).toBe("ffd6c0cd1bc9d6da2a2f6d573315a33c311339ec");
    expect(await fetchContract(sha, get)).toEqual(bootstrap);
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      api + "/graphql",
      api + "/repos/open-artifacts-ai/open-artifacts/git/blobs/" + oid(raw),
    ]);
    const { query, variables } = JSON.parse(String(get.mock.calls[0][1]?.body));
    expect(variables).toEqual({ sha });
    expect(query).toContain(
      'repository(owner:"open-artifacts-ai", name:"open-artifacts")',
    );
    expect(query).toContain('file(path:"contracts/hosted.v1.json")');
    expect(query).not.toMatch(/text|patch|tree\s*\{|url/i);
    for (const [, cfg] of get.mock.calls) expect(cfg?.redirect).toBe("error");
  });

  it("rejects refs and shell input before requesting anything", async () => {
    const get = mockGit();
    for (const ref of [
      "main",
      sha.slice(0, 10),
      sha + "\n",
      sha + "; echo leaked",
      "$(id)",
      "https://attacker.test/",
    ])
      await expect(fetchContract(ref, get)).rejects.toThrow("exact public SHA");
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses symlinks, submodules, executables, other paths, moved commits and oversized entries before reading a blob", async () => {
    for (const change of [
      { mode: 0o120000 },
      { mode: 0o160000 },
      { mode: 0o100755 },
      { type: "tree" },
      { path: "package.json" },
      { oid: "../contents/package.json" },
      { size: 0 },
      { size: LIMIT + 1 },
      { size: null },
    ]) {
      const get = mockGit(raw, change);
      await expect(fetchContract(sha, get)).rejects.toThrow("unsafe");
      expect(get).toHaveBeenCalledOnce();
    }
    await expect(fetchContract(sha, mockGit(raw, {}, other))).rejects.toThrow(
      "unsafe",
    );
    await expect(
      fetchContract(sha, async () =>
        result({ object: { oid: sha, file: null } }),
      ),
    ).rejects.toThrow("unsafe");
  });

  it("bounds the stream and checks status, byte count, object ID and UTF-8 before parsing", async () => {
    for (const response of [
      new Response("", {
        status: 302,
        headers: { location: "https://attacker.test" },
      }),
      new Response("", { status: 404 }),
      new Response("", { headers: { "content-length": String(LIMIT + 1) } }),
      new Response(raw.toString() + " ", {
        headers: { "content-length": "1" },
      }),
      new Response(raw.toString().slice(1)),
      new Response(" ".repeat(raw.length)),
    ])
      await expect(
        fetchContract(sha, mockGit(raw, {}, sha, response)),
      ).rejects.toThrow();
    await expect(
      fetchContract(sha, mockGit(Buffer.from([0xff]))),
    ).rejects.toThrow();
    await expect(
      fetchContract(sha, async () => new Response(" ".repeat(4097))),
    ).rejects.toThrow("Oversized");
    expect(() => parseHostedContract(" ".repeat(LIMIT) + raw)).toThrow(
      "size limit",
    );
  });

  it("accepts only the legacy pin without an export and never follows a local link", () => {
    const root = fixture();
    expect(readPin(root, LEGACY_SHA).legacy).toBe(true);
    expect(() => readPin(root, sha)).toThrow("Missing");
    symlinkSync(root, join(root, "contracts"));
    expect(() => readPin(root, LEGACY_SHA)).toThrow("directory");
    const dir = fixture();
    mkdirSync(join(dir, "contracts"));
    symlinkSync(join(dir, "PUBLIC_PIN"), join(dir, CONTRACT_PATH));
    expect(() => readPin(dir, LEGACY_SHA)).toThrow("regular");
  });

  it("rejects executable content, unexpected fields, new behavior, duplicate prefixes and dangling references", () => {
    const sentinel = join(fixture(), "executed");
    const script = `require("node:fs").writeFileSync("${sentinel}", "ran")`;
    const changes: ((data: HostedContract) => unknown)[] = [
      (c) => Object.assign(c, { scripts: { postinstall: script } }),
      (c) => Object.assign(c, { schemaVersion: 2 }),
      (c) => Object.assign(c.rateLimits.busSend, { paced: false }),
      (c) => Object.assign(c.rateLimits.busSend, { scope: "anything" }),
      (c) => Object.assign(c.rateLimits.busSend, { when: "maybe" }),
      (c) => Object.assign(c.rateLimits.busSend, { binding: "RL_UNKNOWN" }),
      (c) => Object.assign(c.rateLimits.busSend, { prefix: "$(id):" }),
      (c) => Object.assign(c.rateLimits.busSend, { routes: ["GET /missing"] }),
      (c) => Object.assign(c.rateLimits, { another: c.rateLimits.busSend }),
      (c) => Object.assign(c.bindings.DB, { id: script }),
      (c) => Object.assign(c.routes["POST /api/v1/design"], { exempt: true }),
      (c) => Object.assign(c.durableObjects.StreamHub, { postinstall: script }),
      (c) => Object.assign(c.upgrade, { run: script }),
      (c) => {
        delete c.durableObjects.StreamHub;
      },
      (c) => {
        c.hookRefusals.push("::error::oops");
      },
      (c) => {
        c.rateLimits.busSend.routes = ["POST /bus/:id{.+}"];
        c.routes["POST /bus/:id{.+}"] = { auth: "user" };
      },
    ];
    for (const change of changes) {
      const c = fresh();
      change(c);
      expect(
        () => parseHostedContract(JSON.stringify(c)),
        String(change),
      ).toThrow();
    }
    expect(() => parseHostedContract(script)).toThrow();
    expect(() =>
      parseHostedContract('{"__proto__":{},' + raw.toString().slice(1)),
    ).toThrow();
    expect(existsSync(sentinel)).toBe(false);
  });
});

type Rule = HostedContract["routes"][string];
const disabled = { defaultEnabled: false, tier: "beta" } as const;
const enabled = { defaultEnabled: true, tier: "ga" } as const;
const initialDefaults = [
  "folders.enabled",
  "comments.ask_cards_v2",
  "asks.phase2",
  "library.header_v2",
  "inbox.search_v2",
  "docs.suggesting_and_ask_bar",
  "artifacts.pdf_export",
  "library.dnd_context_menu",
];

function exportedFlags(data: HostedContract) {
  const flags: NonNullable<HostedContract["runtimeFlags"]> = {};
  for (const table of [data.routes, data.contentRoutes, data.tools])
    for (const rule of Object.values(table))
      for (const flag of rule.runtimeFlags ?? []) flags[flag] = disabled;
  for (const flag of initialDefaults) flags[flag] = enabled;
  return flags;
}

// Isolate each precedent so a more permissive bootstrap rule can't mask a failure.
function contract(overrides: Partial<HostedContract> = {}) {
  return parseHostedContract(
    JSON.stringify({
      ...bootstrap,
      rateLimits: {},
      routes: {},
      contentRoutes: {},
      tools: {},
      migrations: {},
      ...overrides,
    }),
  );
}

describe("workspace model key route review (#1095)", () => {
  it.each([
    ["GET /api/v1/ai/byok", "byok.remove"],
    ["DELETE /api/v1/ai/byok", "byok.remove"],
    ["POST /api/v1/ai/byok/challenge", "byok.remove"],
    ["PUT /api/v1/ai/byok", "settings.manage"],
    ["POST /api/v1/ai/byok/test", "settings.manage"],
  ])("accepts only the reviewed interactive, admin-only %s", (key, action) => {
    const rule: Extract<Rule, { auth: "org" }> = {
      auth: "org",
      action,
      interactive: true,
      refuse: "admins_only",
      runtimeFlags: ["ai.byok"],
    };
    const flags = { "ai.byok": disabled, "ai.other": disabled };
    const base = contract({ runtimeFlags: flags });
    function accepts(route: string, changes: Partial<typeof rule> = {}) {
      const next = contract({
        runtimeFlags: flags,
        routes: { [route]: { ...rule, ...changes } },
      });
      return report(base, next).ok;
    }
    expect(accepts(key)).toBe(true);
    expect(accepts(`${key}/extra`)).toBe(false);
    expect(accepts(key, { interactive: undefined })).toBe(false);
    expect(accepts(key, { refuse: undefined })).toBe(false);
    expect(accepts(key, { readOnlyToken: true })).toBe(false);
    expect(accepts(key, { runtimeFlags: ["ai.other"] })).toBe(false);
    expect(accepts(key, { runtimeFlags: undefined })).toBe(false);
    const other = action === "byok.remove" ? "settings.manage" : "byok.remove";
    expect(accepts(key, { action: other })).toBe(false);

    // Keep the flag on in both snapshots to isolate the route verdict.
    const live = { "ai.byok": enabled };
    const before = contract({ runtimeFlags: live });
    const after = contract({
      runtimeFlags: live,
      routes: { [key]: rule },
    });
    expect(report(before, after).ok).toBe(false);
  });
});

describe("reviewer sandbox login route review (#1127)", () => {
  const publicRule: Rule = { auth: "public" };
  const flags = { preview: disabled };
  const base = contract({ runtimeFlags: flags });

  function accepts(route: string, rule: Rule = publicRule) {
    const next = contract({
      runtimeFlags: flags,
      routes: { [route]: rule },
    });
    return report(base, next).ok;
  }

  it.each(["GET /auth/reviewer", "POST /auth/reviewer"])(
    "accepts only the exact reviewed public rule for %s",
    (key) => {
      expect(accepts(key)).toBe(true);
      expect(accepts(`${key}/extra`)).toBe(false);
      for (const altered of [
        { auth: "public", interactive: true },
        { auth: "public", readOnlyToken: true },
        { auth: "public", team: true },
        { auth: "public", runtimeFlags: ["preview"] },
        { auth: "user" },
        { auth: "signed" },
        { auth: "oauth-provider" },
        { auth: "org", action: "settings.manage" },
        { auth: "artifact", action: "view" },
      ] satisfies Rule[]) {
        expect(accepts(key, altered), JSON.stringify(altered)).toBe(false);
      }
    },
  );

  it("rejects other methods and paths", () => {
    for (const route of [
      "PUT /auth/reviewer",
      "DELETE /auth/reviewer",
      "PATCH /auth/reviewer",
      "HEAD /auth/reviewer",
      "GET /auth/reviewer/extra",
      "POST /auth/reviewer/extra",
      "GET /auth/other",
      "POST /auth/other",
    ]) {
      expect(accepts(route), route).toBe(false);
    }
  });
});

describe("support-access & admin telemetry route review (#1132 / #1137)", () => {
  const flags = { "admin.support_access": disabled };
  const base = contract({ runtimeFlags: flags });

  function accepts(
    route: string,
    rule: Rule,
    runtimeFlags: HostedContract["runtimeFlags"] = flags,
  ) {
    const next = contract({
      runtimeFlags,
      routes: { [route]: rule },
    });
    return report(base, next).ok;
  }

  it.each([
    "GET /__oa/admin/telemetry",
    "POST /__oa/admin/support-access/redeem",
  ])("accepts only the exact reviewed public rule for %s", (key) => {
    expect(accepts(key, { auth: "public" })).toBe(true);
    expect(accepts(`${key}/extra`, { auth: "public" })).toBe(false);
    for (const altered of [
      { auth: "public", interactive: true },
      { auth: "public", readOnlyToken: true },
      { auth: "public", team: true },
      { auth: "public", runtimeFlags: ["admin.support_access"] },
      { auth: "user" },
      { auth: "signed" },
      { auth: "oauth-provider" },
      { auth: "org", action: "settings.manage" },
    ] satisfies Rule[]) {
      expect(accepts(key, altered), JSON.stringify(altered)).toBe(false);
    }
  });

  it("accepts only the exact reviewed default-off flagged public rule for GET /auth/support-access/redeem", () => {
    const key = "GET /auth/support-access/redeem";
    const exact: Rule = {
      auth: "public",
      runtimeFlags: ["admin.support_access"],
    };
    const allFlags = {
      "admin.support_access": disabled,
      "other.flag": disabled,
    };
    expect(accepts(key, exact, allFlags)).toBe(true);
    // Rejects when admin.support_access is default-on or undeclared.
    expect(accepts(key, exact, { "admin.support_access": enabled })).toBe(
      false,
    );
    expect(() => accepts(key, exact, {})).toThrow(/Unknown runtime flag/);
    for (const altered of [
      { auth: "public" },
      { auth: "public", runtimeFlags: ["other.flag"] },
      {
        auth: "public",
        interactive: true,
        runtimeFlags: ["admin.support_access"],
      },
      { auth: "user", runtimeFlags: ["admin.support_access"] },
      { auth: "signed", runtimeFlags: ["admin.support_access"] },
    ] satisfies Rule[]) {
      expect(accepts(key, altered, allFlags), JSON.stringify(altered)).toBe(
        false,
      );
    }
  });

  it("rejects other methods and sibling paths", () => {
    for (const route of [
      "POST /__oa/admin/telemetry",
      "DELETE /__oa/admin/telemetry",
      "GET /__oa/admin/support-access/redeem",
      "POST /auth/support-access/redeem",
      "GET /__oa/admin/other",
      "POST /__oa/admin/other",
    ]) {
      expect(accepts(route, { auth: "public" }), route).toBe(false);
    }
  });
});

describe("v10 auth screens route review (#1144)", () => {
  const internalOff = { defaultEnabled: false, tier: "internal" } as const;
  const flags = { "auth.v10_screens": internalOff };
  const baseWithFlag = contract({ runtimeFlags: flags });
  const baseWithoutFlag = contract({ runtimeFlags: {} });

  function accepts(
    route: string,
    rule: Rule = { auth: "public" },
    runtimeFlags: HostedContract["runtimeFlags"] = flags,
    base: HostedContract = baseWithFlag,
  ) {
    const next = contract({
      runtimeFlags,
      routes: { [route]: rule },
    });
    return report(base, next).ok;
  }

  it.each(["GET /auth/invite", "GET /auth/refused"])(
    "accepts only the exact reviewed public rule for %s while auth.v10_screens is default-off",
    (key) => {
      // Compatible when auth.v10_screens is already declared default-off or added default-off alongside the route.
      expect(accepts(key)).toBe(true);
      expect(accepts(key, { auth: "public" }, flags, baseWithoutFlag)).toBe(
        true,
      );

      // Rejects when auth.v10_screens is missing or default-on.
      expect(accepts(key, { auth: "public" }, {}, baseWithoutFlag)).toBe(false);
      expect(
        accepts(
          key,
          { auth: "public" },
          { "auth.v10_screens": enabled },
          contract({ runtimeFlags: { "auth.v10_screens": enabled } }),
        ),
      ).toBe(false);

      // Rejects any altered rule shape.
      const allFlags = {
        "auth.v10_screens": internalOff,
        "other.flag": disabled,
      };
      for (const altered of [
        { auth: "public", interactive: true },
        { auth: "public", readOnlyToken: true },
        { auth: "public", team: true },
        { auth: "public", runtimeFlags: ["auth.v10_screens"] },
        { auth: "public", runtimeFlags: ["other.flag"] },
        { auth: "user" },
        { auth: "signed" },
        { auth: "oauth-provider" },
        { auth: "org", action: "settings.manage" },
        { auth: "artifact", action: "view" },
      ] satisfies Rule[]) {
        expect(accepts(key, altered, allFlags), JSON.stringify(altered)).toBe(
          false,
        );
      }
    },
  );

  it("rejects other methods and sibling paths", () => {
    for (const route of [
      "POST /auth/invite",
      "PUT /auth/invite",
      "DELETE /auth/invite",
      "GET /auth/invite/extra",
      "POST /auth/refused",
      "PUT /auth/refused",
      "DELETE /auth/refused",
      "GET /auth/refused/extra",
      "GET /auth/other",
    ]) {
      expect(accepts(route), route).toBe(false);
    }
  });

  it("rejects unreviewed methods on /auth/invite and /auth/refused even with an authenticated user rule", () => {
    const userRule: Rule = { auth: "user" };
    const gatedUserRule: Rule = {
      auth: "user",
      runtimeFlags: ["auth.v10_screens"],
    };
    const baseWithUserPrecedent = contract({
      runtimeFlags: flags,
      routes: { "GET /api/v1/prior": userRule },
    });
    // Control: a non-reserved path passes via the compatibleRule user precedent.
    expect(
      report(
        baseWithUserPrecedent,
        contract({
          ...baseWithUserPrecedent,
          routes: {
            ...baseWithUserPrecedent.routes,
            "POST /api/v1/other": userRule,
          },
        }),
      ).ok,
    ).toBe(true);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "ALL"]) {
      for (const path of ["/auth/invite", "/auth/refused"]) {
        const route = `${method} ${path}`;
        for (const rule of [userRule, gatedUserRule]) {
          const next = contract({
            ...baseWithUserPrecedent,
            routes: { ...baseWithUserPrecedent.routes, [route]: rule },
          });
          expect(report(baseWithUserPrecedent, next).ok, route).toBe(false);
        }
      }
    }
  });
});

describe("Apple auth-broker callback route review (#1165)", () => {
  const publicRule: Rule = { auth: "public" };
  const flags = { preview: disabled };
  const base = contract({ runtimeFlags: flags });

  function accepts(route: string, rule: Rule = publicRule) {
    const next = contract({
      runtimeFlags: flags,
      routes: { [route]: rule },
    });
    return report(base, next).ok;
  }

  it("accepts only the exact reviewed public rule for GET /auth/callback/apple", () => {
    const key = "GET /auth/callback/apple";
    expect(accepts(key)).toBe(true);
    expect(accepts(`${key}/extra`)).toBe(false);
    for (const altered of [
      { auth: "public", interactive: true },
      { auth: "public", readOnlyToken: true },
      { auth: "public", team: true },
      { auth: "public", runtimeFlags: ["preview"] },
      { auth: "user" },
      { auth: "signed" },
      { auth: "oauth-provider" },
      { auth: "org", action: "settings.manage" },
      { auth: "artifact", action: "view" },
    ] satisfies Rule[]) {
      expect(accepts(key, altered), JSON.stringify(altered)).toBe(false);
    }
  });

  it("rejects other methods and sibling paths", () => {
    for (const route of [
      "POST /auth/callback/apple",
      "PUT /auth/callback/apple",
      "DELETE /auth/callback/apple",
      "PATCH /auth/callback/apple",
      "HEAD /auth/callback/apple",
      "GET /auth/callback/apple/extra",
      "GET /auth/callback/other",
      "GET /auth/login/apple",
    ]) {
      expect(accepts(route), route).toBe(false);
    }
  });

  it("rejects unreviewed methods on /auth/callback/apple even with an authenticated user rule", () => {
    const userRule: Rule = { auth: "user" };
    const baseWithUserPrecedent = contract({
      runtimeFlags: flags,
      routes: { "GET /api/v1/prior": userRule },
    });
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "ALL"]) {
      const route = `${method} /auth/callback/apple`;
      const next = contract({
        ...baseWithUserPrecedent,
        routes: { ...baseWithUserPrecedent.routes, [route]: userRule },
      });
      expect(report(baseWithUserPrecedent, next).ok, route).toBe(false);
    }
  });
});

describe("v0.677.0 flag retirements and removals (#1137)", () => {
  it("accepts retiring memory.enabled (beta, default-off) and stripping only it from memory routes and tools", () => {
    const proposalRoutes: Record<string, Rule> = {
      "GET /api/v1/memory/proposals": {
        auth: "org",
        action: "mcp.connect",
        interactive: true,
        runtimeFlags: ["memory.enabled", "onboarding.context_bootstrap"],
      },
      "GET /api/v1/memory/proposals/distill/:receiptId": {
        auth: "org",
        action: "mcp.connect",
        runtimeFlags: [
          "agents.hosted_ai",
          "memory.enabled",
          "onboarding.context_bootstrap",
        ],
      },
      "PATCH /api/v1/memory/proposals/:id": {
        auth: "org",
        action: "mcp.connect",
        interactive: true,
        runtimeFlags: ["memory.enabled", "onboarding.context_bootstrap"],
      },
      "POST /api/v1/memory/proposals": {
        auth: "org",
        action: "mcp.connect",
        runtimeFlags: ["memory.enabled", "onboarding.context_bootstrap"],
      },
      "POST /api/v1/memory/proposals/distill": {
        auth: "org",
        action: "mcp.connect",
        runtimeFlags: [
          "agents.hosted_ai",
          "memory.enabled",
          "onboarding.context_bootstrap",
        ],
      },
      "POST /api/v1/memory/proposals/review": {
        auth: "org",
        action: "mcp.connect",
        interactive: true,
        runtimeFlags: ["memory.enabled", "onboarding.context_bootstrap"],
      },
    };
    const nextProposalRoutes = Object.fromEntries(
      Object.entries(proposalRoutes).map(([k, r]) => [
        k,
        {
          ...r,
          runtimeFlags: r.runtimeFlags?.filter((f) => f !== "memory.enabled"),
        },
      ]),
    );
    const baseFlags = {
      "agents.hosted_ai": disabled,
      "memory.enabled": { defaultEnabled: false, tier: "beta" as const },
      "onboarding.context_bootstrap": disabled,
    };
    const nextFlags = {
      "agents.hosted_ai": disabled,
      "onboarding.context_bootstrap": disabled,
    };
    const base = contract({
      runtimeFlags: baseFlags,
      routes: proposalRoutes,
      tools: {
        memory_read: { auth: "user", runtimeFlags: ["memory.enabled"] },
        memory_search: { auth: "user", runtimeFlags: ["memory.enabled"] },
      },
    });
    const next = contract({
      runtimeFlags: nextFlags,
      routes: nextProposalRoutes,
      tools: {
        memory_read: { auth: "user" },
        memory_search: { auth: "user" },
      },
    });
    expect(report(base, next).ok).toBe(true);

    // Negative: wrong tier or defaultEnabled fails closed.
    for (const badMeta of [
      { defaultEnabled: true, tier: "beta" as const },
      { defaultEnabled: false, tier: "internal" as const },
      { defaultEnabled: false, tier: "ga" as const },
    ]) {
      const badBase = contract({
        ...base,
        runtimeFlags: { ...baseFlags, "memory.enabled": badMeta },
      });
      expect(report(badBase, next).ok, JSON.stringify(badMeta)).toBe(false);
    }

    // Negative: stripping another flag alongside memory.enabled fails closed.
    const alsoStripped = structuredClone(next);
    delete alsoStripped.routes["POST /api/v1/memory/proposals"].runtimeFlags;
    expect(report(base, alsoStripped).ok).toBe(false);
  });

  it.each(["asks.human_create", "comments.reaction_cards"])(
    "accepts exact flag-only removal of %s and rejects route/tool relaxation",
    (key) => {
      const meta = { defaultEnabled: false, tier: "internal" } as const;
      const sibling = {
        "comments.other": { defaultEnabled: false, tier: "internal" },
      } as const;
      const base = contract({ runtimeFlags: { ...sibling, [key]: meta } });
      const next = contract({ runtimeFlags: { ...sibling } });
      expect(report(base, next).ok).toBe(true);

      // Negative: removing sibling fails closed.
      expect(report(base, contract({ runtimeFlags: {} })).ok).toBe(false);

      // Negative: mismatched defaultEnabled or tier fails closed.
      for (const badMeta of [
        { defaultEnabled: true, tier: "internal" },
        { defaultEnabled: false, tier: "beta" },
        { defaultEnabled: false, tier: "ga" },
      ] as const) {
        const wrongBase = contract({
          runtimeFlags: { ...sibling, [key]: badMeta },
        });
        expect(report(wrongBase, next).ok, JSON.stringify(badMeta)).toBe(false);
      }

      // Negative: never allows stripping the flag from a route or tool.
      const rule = { auth: "artifact", action: "edit" } as const;
      const gated = { ...rule, runtimeFlags: [key] };
      const route = "POST /api/v1/artifacts/:id";
      const before = contract({
        ...base,
        routes: { [route]: gated },
        tools: { update_artifact: gated },
      });
      const after = contract({
        ...next,
        routes: { [route]: rule },
        tools: { update_artifact: rule },
      });
      const outcome = report(before, after);
      expect(outcome.ok).toBe(false);
      expect(outcome.text).toContain(`review change routes ${route}`);
      expect(outcome.text).toContain("review change tools update_artifact");
    },
  );
});

describe("v0.684.2 flag retirements and removals (#1152)", () => {
  it("accepts retiring slides.live_present (internal, default-off) and stripping only it from POST /api/v1/artifacts/:id/presentation", () => {
    const route = "POST /api/v1/artifacts/:id/presentation";
    const baseFlags = {
      "slides.live_present": {
        defaultEnabled: false,
        tier: "internal" as const,
      },
      "slides.manual_edit": { defaultEnabled: false, tier: "beta" as const },
    };
    const nextFlags = {
      "slides.manual_edit": { defaultEnabled: false, tier: "beta" as const },
    };
    const base = contract({
      runtimeFlags: baseFlags,
      routes: {
        [route]: {
          auth: "artifact",
          action: "view",
          signedIn: true,
          runtimeFlags: ["slides.live_present"],
        },
      },
    });
    const next = contract({
      runtimeFlags: nextFlags,
      routes: {
        [route]: {
          auth: "artifact",
          action: "view",
          signedIn: true,
        },
      },
    });
    expect(report(base, next).ok).toBe(true);

    // Negative: wrong defaultEnabled or tier fails closed.
    for (const badMeta of [
      { defaultEnabled: true, tier: "internal" as const },
      { defaultEnabled: false, tier: "beta" as const },
      { defaultEnabled: false, tier: "ga" as const },
    ]) {
      const badBase = contract({
        ...base,
        runtimeFlags: { ...baseFlags, "slides.live_present": badMeta },
      });
      expect(report(badBase, next).ok, JSON.stringify(badMeta)).toBe(false);
    }

    // Negative: weakening signedIn or stripping another flag fails closed.
    const weakened = contract({
      runtimeFlags: nextFlags,
      routes: {
        [route]: {
          auth: "artifact",
          action: "view",
        },
      },
    });
    expect(report(base, weakened).ok).toBe(false);

    const multiFlagBase = contract({
      runtimeFlags: baseFlags,
      routes: {
        [route]: {
          auth: "artifact",
          action: "view",
          signedIn: true,
          runtimeFlags: ["slides.live_present", "slides.manual_edit"],
        },
      },
    });
    expect(report(multiFlagBase, next).ok).toBe(false);
  });

  it("accepts exact flag-only removal of mobile.native_actions and rejects route/tool relaxation", () => {
    const key = "mobile.native_actions";
    const meta = { defaultEnabled: false, tier: "internal" } as const;
    const sibling = {
      "mobile.native_comments": { defaultEnabled: false, tier: "internal" },
    } as const;
    const base = contract({ runtimeFlags: { ...sibling, [key]: meta } });
    const next = contract({ runtimeFlags: { ...sibling } });
    expect(report(base, next).ok).toBe(true);

    // Negative: removing sibling fails closed.
    expect(report(base, contract({ runtimeFlags: {} })).ok).toBe(false);

    // Negative: mismatched defaultEnabled or tier fails closed.
    for (const badMeta of [
      { defaultEnabled: true, tier: "internal" },
      { defaultEnabled: false, tier: "beta" },
      { defaultEnabled: false, tier: "ga" },
    ] as const) {
      const wrongBase = contract({
        ...base,
        runtimeFlags: { ...sibling, [key]: badMeta },
      });
      expect(report(wrongBase, next).ok, JSON.stringify(badMeta)).toBe(false);
    }

    // Negative: never allows stripping mobile.native_actions from a route or tool.
    const rule = { auth: "artifact", action: "edit" } as const;
    const gated = { ...rule, runtimeFlags: [key] };
    const route = "POST /api/v1/artifacts/:id";
    const before = contract({
      ...base,
      routes: { [route]: gated },
      tools: { update_artifact: gated },
    });
    const after = contract({
      ...next,
      routes: { [route]: rule },
      tools: { update_artifact: rule },
    });
    const outcome = report(before, after);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain(`review change routes ${route}`);
    expect(outcome.text).toContain("review change tools update_artifact");
  });
});

describe("authenticated rule additions", () => {
  const view = { auth: "artifact", action: "view" } as const;
  const org = { auth: "org", action: "billing.manage" } as const;
  const user = { auth: "user" } as const;
  const gated = { interactive: true as const, runtimeFlags: ["preview"] };
  const flags = { preview: disabled, live: enabled };

  for (const table of ["routes", "contentRoutes", "tools"] as const) {
    const key = table === "tools" ? "candidate" : "GET /candidate";
    const prior = table === "tools" ? "prior" : "GET /prior";
    function addition(
      existing: Rule,
      rule: Rule,
      runtimeFlags?: HostedContract["runtimeFlags"],
    ) {
      const base = contract({ [table]: { [prior]: existing }, runtimeFlags });
      const next = contract({
        ...base,
        [table]: { ...base[table], [key]: rule },
      });
      return report(base, next).ok;
    }

    it(`${table} accepts equal or narrower gates before flag export`, () => {
      for (const [existing, rule] of [
        [user, user],
        [user, { ...user, team: true, interactive: true }],
        [view, { ...view, signedIn: true }],
        [org, { ...org, offWhen: "usage_off" }],
        [
          { ...org, runtimeFlags: ["one"] },
          { ...org, runtimeFlags: ["two", "one"] },
        ],
      ] satisfies [Rule, Rule][])
        expect(addition(existing, rule), JSON.stringify(rule)).toBe(true);
    });

    it(`${table} preserves structural gates even behind a disabled flag`, () => {
      for (const [existing, rule] of [
        [{ ...user, team: true }, user],
        [{ ...user, interactive: true }, user],
        [{ ...view, signedIn: true }, view],
        [{ ...org, offWhen: "usage_off" }, org],
        [
          { ...org, offWhen: "usage_off" },
          { ...org, offWhen: "other" },
        ],
      ] satisfies [Rule, Rule][]) {
        expect(addition(existing, rule), JSON.stringify(existing)).toBe(false);
        expect(
          addition(existing, { ...rule, runtimeFlags: ["preview"] }, flags),
          JSON.stringify(existing),
        ).toBe(false);
      }
    });

    it(`${table} only relaxes runtime flag coverage for a disabled flag`, () => {
      const existing = {
        ...org,
        interactive: true,
        runtimeFlags: ["other"],
      } satisfies Rule;
      const exported = { ...flags, other: enabled };
      expect(
        addition(
          { ...org, runtimeFlags: ["one", "two"] },
          { ...org, runtimeFlags: ["two"] },
        ),
      ).toBe(false);
      expect(
        addition(
          existing,
          { ...org, interactive: true, runtimeFlags: ["live"] },
          exported,
        ),
      ).toBe(false);
      expect(addition(existing, { ...org, ...gated }, exported)).toBe(true);
    });

    it(`${table} requires review for admins_only disclosure and a clean precedent for stealth`, () => {
      const disclosure = { ...org, refuse: "admins_only" } as const;
      expect(addition(org, disclosure)).toBe(false);
      expect(addition(org, { ...disclosure, ...gated }, flags)).toBe(false);
      expect(addition(disclosure, { ...org, ...gated }, flags)).toBe(false);
      expect(addition(org, org)).toBe(true);
    });

    it(`${table} rejects unsafe auth, unknown scopes and exceptions even behind a disabled flag`, () => {
      for (const auth of ["public", "signed", "oauth-provider"] as const)
        expect(addition({ auth }, { auth, ...gated }, flags), auth).toBe(false);

      for (const [existing, rule] of [
        [org, { ...org, action: "admin.superuser" }],
        [view, { ...view, action: "export.all" }],
        [org, { ...view, action: org.action }],
        [org, user],
      ] satisfies [Rule, Rule][])
        expect(
          addition(existing, { ...rule, ...gated }, flags),
          JSON.stringify(rule),
        ).toBe(false);

      for (const exception of [
        { allowDeleted: true },
        { planSharing: true },
        { anon401: true },
        { guestAction: "view" },
        { firstThumbnail: true },
      ] as const) {
        expect(
          addition(view, { ...view, ...exception, ...gated }, flags),
          JSON.stringify(exception),
        ).toBe(false);
        expect(addition({ ...view, ...exception }, view)).toBe(false);
        expect(
          addition({ ...view, ...exception }, { ...view, ...gated }, flags),
          JSON.stringify(exception),
        ).toBe(false);
      }
    });

    it(`${table} never auto-approves edits or removals`, () => {
      const existing = { ...view, ...gated, signedIn: true } satisfies Rule;
      const base = contract({
        [table]: { [key]: existing },
        runtimeFlags: flags,
      });
      for (const rule of [
        { ...view, signedIn: true, runtimeFlags: ["preview"] },
        { ...view, ...gated },
        { ...view, interactive: true, signedIn: true },
        { ...existing, readOnlyToken: true },
        { ...existing, action: "comments.write" },
        { ...existing, team: true },
      ] satisfies Rule[]) {
        const next = contract({ ...base, [table]: { [key]: rule } });
        expect(report(base, next).ok, JSON.stringify(rule)).toBe(false);
      }
      expect(report(base, contract({ ...base, [table]: {} })).ok).toBe(false);
    });

    it(`${table} checks token access against the same scope`, () => {
      const token = { ...view, readOnlyToken: true } as const;
      expect(addition(token, view)).toBe(true);
      expect(addition(token, token)).toBe(table !== "tools");
      expect(addition(view, { ...token, ...gated }, flags)).toBe(false);
    });

    it(`${table} rejects undeclared flags including inherited names`, () => {
      for (const flag of ["missing", "toString"])
        expect(() =>
          contract({
            [table]: { [key]: { ...user, runtimeFlags: ["preview", flag] } },
            runtimeFlags: flags,
          }),
        ).toThrow("Unknown runtime flag");
    });
  }

  it("does not borrow a scope from another table or another candidate", () => {
    const base = contract({
      routes: { "GET /prior": view },
      runtimeFlags: flags,
    });
    const next = contract({
      ...base,
      tools: { first: { ...view, ...gated }, second: view },
    });
    expect(report(base, next).text).toContain("2 need cloud review");
  });

  it("limits read-only tokens to GET and HEAD with a matching precedent", () => {
    const token = { ...view, readOnlyToken: true } as const;
    const base = contract({
      routes: { "GET /prior": token },
      runtimeFlags: flags,
    });
    for (const method of [
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "ALL",
    ]) {
      const next = contract({
        ...base,
        routes: {
          ...base.routes,
          [`${method} /new`]: { ...token, ...gated },
        },
      });
      expect(report(base, next).ok, method).toBe(
        ["GET", "HEAD"].includes(method),
      );
    }
  });

  it("cannot combine a token precedent and a less restricted gate", () => {
    const token = { ...view, readOnlyToken: true } as const;
    const routes = {
      "GET /plain": view,
      "GET /other": { ...token, action: "edit" },
      "GET /restricted": { ...token, team: true },
    } satisfies HostedContract["routes"];
    const base = contract({ routes, runtimeFlags: flags });
    for (const candidate of [token, { ...token, ...gated }]) {
      const next = contract({
        ...base,
        routes: { ...routes, "GET /new": candidate },
      });
      expect(report(base, next).ok).toBe(false);
    }
  });

  it("cannot borrow read-only access from another action behind a disabled flag", () => {
    const base = contract({
      routes: {
        "GET /plain": view,
        "GET /other": { ...view, action: "edit", readOnlyToken: true },
      },
      runtimeFlags: flags,
    });
    const next = contract({
      ...base,
      routes: {
        ...base.routes,
        "GET /new": { ...view, ...gated, readOnlyToken: true },
      },
    });
    expect(report(base, next).ok).toBe(false);
  });
});

describe("contract rollout", () => {
  it("diffs both new tables on first export and accepts existing GA defaults and verified SQL", () => {
    const next = fresh();
    next.runtimeFlags = exportedFlags(next);
    next.provenInvariants = ["routes.authenticated", "billing.usage_off"];
    for (const [file, marker] of Object.entries(next.migrations))
      if (marker === "unmarked") next.migrations[file] = "additive-verified";
    const parsed = parseHostedContract(JSON.stringify(next));
    const outcome = report(bootstrap, parsed);
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain("compatible change migrations");
    expect(parsed.provenInvariants).toEqual([
      "billing.usage_off",
      "routes.authenticated",
    ]);
    expect(
      report(
        parsed,
        parseHostedContract(
          JSON.stringify({
            ...next,
            provenInvariants: next.provenInvariants.reverse(),
          }),
        ),
      ).text,
    ).toContain("0 changes");
  });

  it("limits default-on flags to the initial export and reviews every change or removal", () => {
    const first = contract({ runtimeFlags: { preview: disabled } });
    const extra = contract({
      runtimeFlags: { preview: disabled, new: disabled },
    });
    expect(report(contract(), first).text).toContain(
      "compatible add runtimeFlags preview",
    );
    expect(report(first, extra).ok).toBe(true);
    expect(report(extra, first).ok).toBe(false);
    expect(report(first, contract()).ok).toBe(false);
    const on = contract({ runtimeFlags: { preview: enabled } });
    expect(report(contract(), on).ok).toBe(false);
    for (const name of [...initialDefaults, "unrecognized"]) {
      const ga = contract({ runtimeFlags: { [name]: enabled } });
      expect(report(contract({ runtimeFlags: {} }), ga).ok, name).toBe(false);
    }
    const flipped = contract({
      runtimeFlags: { preview: { ...disabled, defaultEnabled: true } },
    });
    expect(report(first, flipped).ok).toBe(false);
    expect(report(flipped, first).ok).toBe(false);
    expect(report(flipped, on).ok).toBe(false);
  });

  it("accepts new proofs and reviews losses, including omission of the table", () => {
    const one = contract({ provenInvariants: ["routes.authenticated"] });
    const two = contract({
      provenInvariants: ["routes.authenticated", "billing.usage_off"],
    });
    expect(report(contract(), one).text).toContain(
      "compatible add provenInvariants routes.authenticated",
    );
    expect(report(one, two).ok).toBe(true);
    expect(report(two, one).ok).toBe(false);
    expect(report(one, contract()).ok).toBe(false);
  });

  it("requires strict flag metadata and unique, bounded, dotted proof IDs", () => {
    for (const value of [
      { tier: "beta" },
      { ...enabled, tier: "preview" },
      { ...enabled, defaultEnabled: "false" },
      { ...enabled, extra: true },
    ])
      expect(() =>
        parseHostedContract(
          JSON.stringify({ ...contract(), runtimeFlags: { preview: value } }),
        ),
      ).toThrow();
    for (const ids of [
      [],
      ["one"],
      ["a.B"],
      ["a..b"],
      ["a.b", "a.b"],
      [`a.${"b".repeat(127)}`],
    ])
      expect(() => contract({ provenInvariants: ids })).toThrow();
  });

  it("only accepts additive SQL additions and upgrades from unmarked", () => {
    const markers = [
      "unmarked",
      "non-additive",
      "additive-reviewed",
      "additive-verified",
    ] as const;
    const sql = (marker: (typeof markers)[number]) =>
      contract({ migrations: { "1000_new.sql": marker } });
    for (const to of markers) {
      const additive = to === "additive-verified" || to === "additive-reviewed";
      expect(report(contract(), sql(to)).ok, to).toBe(additive);
      expect(report(sql(to), contract()).ok, to).toBe(false);
      for (const from of markers)
        expect(report(sql(from), sql(to)).ok, `${from} -> ${to}`).toBe(
          from === to || (from === "unmarked" && additive),
        );
    }
  });
});

describe("semantic compatibility", () => {
  it("ignores map order and the order of every set", () => {
    const c = fresh();
    c.rateLimits = Object.fromEntries(Object.entries(c.rateLimits).reverse());
    c.rateLimits.busStreamApprove.routes.reverse();
    c.hookRefusals.reverse();
    c.routes["POST /api/v1/artifacts/:id/slides/edit"].runtimeFlags?.reverse();
    expect(
      report(bootstrap, parseHostedContract(JSON.stringify(c))).text,
    ).toContain("0 changes");
  });

  it("#937 accepts the added bus send key with existing scope, bindings and policy", () => {
    const before = fresh();
    delete before.rateLimits.busSend;
    const outcome = report(before, bootstrap);
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toContain("compatible add rateLimits busSend");
  });

  it("accepts a known scoped gate and reviewed SQL without adding private rows", () => {
    const next = fresh();
    next.routes["POST /api/v1/project"] = next.routes["POST /api/v1/design"];
    next.migrations["1000_later.sql"] = "additive-reviewed";
    expect(report(bootstrap, next).ok).toBe(true);
  });

  const billing = {
    auth: "org",
    action: "billing.manage",
    interactive: true,
    runtimeFlags: ["agents.hosted_ai"],
  } satisfies Rule;
  const connector = {
    auth: "org",
    action: "mcp.connect",
    interactive: true,
    runtimeFlags: ["ai.connectors"],
  } satisfies Rule;
  const historicalRoutes: HostedContract["routes"] = {
    "GET /api/v1/artifacts/:id/agent-profile": {
      auth: "artifact",
      action: "view",
      interactive: true,
      runtimeFlags: ["artifacts.viewer_presence"],
    },
    "GET /api/v1/bus/agent-profile": {
      ...connector,
      runtimeFlags: ["agents.consolidated_view"],
    },
    "GET /api/v1/billing/ai-credits": billing,
    "POST /api/v1/billing/ai-credits/checkout": billing,
    "POST /api/v1/billing/ai-credits/sync": billing,
    "PATCH /api/v1/billing/ai-credits/auto-reload": billing,
    "POST /api/v1/ai/draft": {
      auth: "org",
      action: "artifact.create",
      runtimeFlags: ["agents.hosted_ai"],
    },
    "POST /api/v1/artifacts/:id/ai/ask": {
      auth: "artifact",
      action: "comments.write",
      signedIn: true,
      runtimeFlags: ["agents.hosted_ai"],
    },
    "DELETE /api/v1/ai/connectors/:id": connector,
    "GET /api/v1/ai/connectors": connector,
    "GET /api/v1/ai/connectors/oauth/callback": connector,
    "PATCH /api/v1/ai/connectors/:id": connector,
    "POST /api/v1/ai/connectors": connector,
    "POST /api/v1/ai/connectors/:id/refresh": connector,
    "POST /api/v1/ai/connectors/oauth/start": connector,
    "POST /api/v1/ai/connectors/test": connector,
    "PUT /api/v1/ai/connectors/:id/assistants/:assistantKey": connector,
    "POST /api/v1/artifacts/:id/presentation": {
      auth: "artifact",
      action: "view",
      signedIn: true,
      runtimeFlags: ["slides.live_present"],
    },
  };

  it("accepts all 18 historical additions with and without a flag export", () => {
    expect(bootstrap).toStrictEqual(JSON.parse(raw.toString()));
    const next = fresh();
    Object.assign(next.routes, historicalRoutes);
    const legacy = report(bootstrap, parseHostedContract(JSON.stringify(next)));
    expect(legacy.ok, legacy.text).toBe(true);
    expect(legacy.text).toContain("18 changes");
    next.runtimeFlags = exportedFlags(next);
    const exported = report(
      bootstrap,
      parseHostedContract(JSON.stringify(next)),
    );
    expect(exported.ok, exported.text).toBe(true);
  });

  it("allows historical routes with a monotonic v7 AssistantAgent both unbound and bound in the same release (Phase 2D)", () => {
    const next = fresh();
    Object.assign(next.routes, historicalRoutes);
    next.durableObjects.AssistantAgent = { tag: "v7", storage: "sqlite" };
    expect(report(bootstrap, next).ok).toBe(true);
    next.bindings.ASSISTANT_AGENT = {
      type: "durable_object_namespace",
      className: "AssistantAgent",
    };
    const bound = report(bootstrap, next);
    expect(bound.ok, bound.text).toBe(true);
    expect(bound.text).toContain("compatible add bindings ASSISTANT_AGENT");
    expect(bound.text).toContain(
      "compatible add durableObjects AssistantAgent",
    );
  });

  it("auto-approves monotonic DO bindings (same-release or after unbound intro) while blocking duplicates, mutations, tag reuse, and non-DO bindings", () => {
    const base = fresh();
    base.durableObjects.AssistantAgent = { tag: "v7", storage: "sqlite" };
    const next = structuredClone(base);
    next.bindings.ASSISTANT_AGENT = {
      type: "durable_object_namespace",
      className: "AssistantAgent",
    };
    // Activating an unbound DO class from base is compatible.
    expect(report(base, next).ok).toBe(true);
    // Removing a DO binding is strictly blocked.
    expect(report(next, base).ok).toBe(false);
    // Adding a new DO class AND binding it in the same release (bootstrap -> next) is compatible.
    expect(report(bootstrap, next).ok).toBe(true);
    const review = (before: HostedContract, after: HostedContract) =>
      expect(report(before, after).text).toContain(
        "review add bindings ASSISTANT_AGENT",
      );
    // Adding a second/alias binding to an already-bound class (BusHub) is blocked.
    const wrong = structuredClone(next);
    wrong.bindings.ASSISTANT_AGENT = {
      type: "durable_object_namespace",
      className: "BusHub",
    };
    review(base, wrong);
    // Adding an unreviewed non-DO binding is blocked.
    wrong.bindings.ASSISTANT_AGENT = { type: "service" };
    review(base, wrong);
    // Adding two bindings for the same new class in one release is blocked.
    const doubleBind = structuredClone(next);
    doubleBind.bindings.OTHER_AGENT = next.bindings.ASSISTANT_AGENT;
    expect(report(bootstrap, doubleBind).ok).toBe(false);
    expect(report(base, doubleBind).ok).toBe(false);
    // Adding a duplicate binding to a class already bound in base is blocked.
    const alias = structuredClone(base);
    alias.bindings.OTHER_AGENT = next.bindings.ASSISTANT_AGENT;
    const duplicate = structuredClone(alias);
    duplicate.bindings.ASSISTANT_AGENT = next.bindings.ASSISTANT_AGENT;
    review(alias, duplicate);
    // Hook-like DO binding names are blocked.
    const hookDo = fresh();
    hookDo.durableObjects.HookRunner = { tag: "v7", storage: "sqlite" };
    hookDo.bindings.MY_HOOK_DO = {
      type: "durable_object_namespace",
      className: "HookRunner",
    };
    expect(report(bootstrap, hookDo).ok).toBe(false);
    expect(report(bootstrap, hookDo).text).toContain(
      "review add bindings MY_HOOK_DO",
    );
    // Altering an existing DO class's tag or storage is strictly blocked.
    for (const step of [
      { tag: "v8", storage: "sqlite" },
      { tag: "v7", storage: "kv" },
    ] as const) {
      const earlier = structuredClone(base);
      earlier.durableObjects.AssistantAgent = step;
      const later = structuredClone(next);
      later.durableObjects.AssistantAgent = step;
      review(earlier, next);
      review(base, later);
      // Unchanged monotonic v8/sqlite or v7/kv in both base and next activates cleanly.
      expect(report(earlier, later).ok).toBe(true);
    }
  });

  it("limits the non-additive 0125 review to a verified addition at the exact marker", () => {
    const file = "0125_offer_v2_ai_credit_packs.sql";
    const next = fresh();
    next.migrations[file] = "non-additive";
    const verified = new Set([file]);
    expect(report(bootstrap, next).ok).toBe(false);
    expect(report(bootstrap, next, verified).ok).toBe(true);
    expect(report(next, bootstrap, verified).ok).toBe(false);
    const changed = structuredClone(next);
    for (const marker of [
      "additive-reviewed",
      "additive-verified",
      "unmarked",
    ] as const) {
      changed.migrations[file] = marker;
      expect(report(bootstrap, changed, verified).ok).toBe(false);
      expect(report(changed, next, verified).ok).toBe(false);
    }
    const other = "0126_offer_v2_ai_credit_packs.sql";
    next.migrations[other] = "non-additive";
    expect(report(bootstrap, next, new Set([file, other])).ok).toBe(false);
  });

  it("limits the non-additive 0129 review to a verified addition at the exact marker", () => {
    const file = "0129_drop_assistant_watches.sql";
    const next = fresh();
    next.migrations[file] = "non-additive";
    const verified = new Set([file]);
    expect(report(bootstrap, next).ok).toBe(false);
    expect(report(bootstrap, next, verified).ok).toBe(true);
    expect(report(next, bootstrap, verified).ok).toBe(false);
    const changed = structuredClone(next);
    for (const marker of [
      "additive-reviewed",
      "additive-verified",
      "unmarked",
    ] as const) {
      changed.migrations[file] = marker;
      expect(report(bootstrap, changed, verified).ok).toBe(false);
      expect(report(changed, next, verified).ok).toBe(false);
    }
    const other = "0130_drop_assistant_watches.sql";
    next.migrations[other] = "non-additive";
    expect(report(bootstrap, next, new Set([file, other])).ok).toBe(false);
  });

  it("limits the non-additive 0132 review to a verified addition at the exact marker", () => {
    const file = "0132_drop_page_chat.sql";
    const next = fresh();
    next.migrations[file] = "non-additive";
    const verified = new Set([file]);
    expect(report(bootstrap, next).ok).toBe(false);
    expect(report(bootstrap, next, verified).ok).toBe(true);
    expect(report(next, bootstrap, verified).ok).toBe(false);
    const changed = structuredClone(next);
    for (const marker of [
      "additive-reviewed",
      "additive-verified",
      "unmarked",
    ] as const) {
      changed.migrations[file] = marker;
      expect(report(bootstrap, changed, verified).ok).toBe(false);
      expect(report(changed, next, verified).ok).toBe(false);
    }
    const other = "0133_drop_page_chat.sql";
    next.migrations[other] = "non-additive";
    expect(report(bootstrap, next, new Set([file, other])).ok).toBe(false);
  });

  it("limits the non-additive 0138 review to a verified addition at the exact marker", () => {
    const file = "0138_drop_bus_send_keys.sql";
    const next = fresh();
    next.migrations[file] = "non-additive";
    const verified = new Set([file]);
    expect(report(bootstrap, next).ok).toBe(false);
    expect(report(bootstrap, next, verified).ok).toBe(true);
    expect(report(next, bootstrap, verified).ok).toBe(false);
    const changed = structuredClone(next);
    for (const marker of [
      "additive-reviewed",
      "additive-verified",
      "unmarked",
    ] as const) {
      changed.migrations[file] = marker;
      expect(report(bootstrap, changed, verified).ok).toBe(false);
      expect(report(changed, next, verified).ok).toBe(false);
    }
    const other = "0139_drop_bus_send_keys.sql";
    next.migrations[other] = "non-additive";
    expect(report(bootstrap, next, new Set([file, other])).ok).toBe(false);
  });

  it("limits the non-additive 0140 review to a verified addition at the exact marker", () => {
    const file = "0140_drop_artifacts_chat_columns.sql";
    const next = fresh();
    next.migrations[file] = "non-additive";
    const verified = new Set([file]);
    expect(report(bootstrap, next).ok).toBe(false);
    expect(report(bootstrap, next, verified).ok).toBe(true);
    expect(report(next, bootstrap, verified).ok).toBe(false);
    const changed = structuredClone(next);
    for (const marker of [
      "additive-reviewed",
      "additive-verified",
      "unmarked",
    ] as const) {
      changed.migrations[file] = marker;
      expect(report(bootstrap, changed, verified).ok).toBe(false);
      expect(report(changed, next, verified).ok).toBe(false);
    }
    const other = "0141_drop_artifacts_chat_columns.sql";
    next.migrations[other] = "non-additive";
    expect(report(bootstrap, next, new Set([file, other])).ok).toBe(false);
  });

  it("allows only the exact analytics.onboarding flag removal (open-artifacts#5083 / #5877) without relaxing route or tool gates", () => {
    const key = "analytics.onboarding";
    const meta = { defaultEnabled: false, tier: "internal" } as const;
    const sibling = {
      "analytics.mcp_tracking": { defaultEnabled: false, tier: "internal" },
    } as const;
    const base = contract({ runtimeFlags: { ...sibling, [key]: meta } });
    const next = contract({ runtimeFlags: { ...sibling } });

    expect(report(base, next).ok).toBe(true);

    // Negative: removing a sibling flag fails closed.
    expect(report(base, contract({ runtimeFlags: {} })).ok).toBe(false);

    // Negative: mismatched defaultEnabled or tier fails closed.
    for (const badMeta of [
      { defaultEnabled: true, tier: "internal" },
      { defaultEnabled: false, tier: "beta" },
      { defaultEnabled: false, tier: "ga" },
    ] as const) {
      const wrongBase = contract({
        runtimeFlags: { ...sibling, [key]: badMeta },
      });
      expect(report(wrongBase, next).ok, JSON.stringify(badMeta)).toBe(false);
    }

    // Negative: removing analytics.onboarding never allows relaxing a route or tool gate.
    const rule = { auth: "artifact", action: "edit" } as const;
    const gated = { ...rule, runtimeFlags: [key] };
    const route = "POST /api/v1/artifacts/:id";
    const before = contract({
      ...base,
      routes: { [route]: gated },
      tools: { update_artifact: gated },
    });
    const after = contract({
      ...next,
      routes: { [route]: rule },
      tools: { update_artifact: rule },
    });
    const outcome = report(before, after);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain(`review change routes ${route}`);
    expect(outcome.text).toContain("review change tools update_artifact");
  });

  it("limits #1048 reviewed binding additions, challenge route narrowing, allocation routes, and retired flag removals to exact entries", () => {
    const base = contract({
      routes: {
        "POST /api/v1/me/system-asks/:id/challenge": {
          auth: "org",
          action: "mcp.connect",
          interactive: true,
          runtimeFlags: ["asks.system", "mcp.instance_config"],
        },
        "GET /api/v1/inbox/search": {
          auth: "user",
          runtimeFlags: ["inbox.search_v2"],
        },
        "GET /api/v1/ai/watches": {
          auth: "org",
          action: "mcp.connect",
          interactive: true,
          runtimeFlags: ["agents.hosted_ai", "ai.assistant_watches"],
        },
        "POST /api/v1/ai/watches": {
          auth: "org",
          action: "mcp.connect",
          interactive: true,
          runtimeFlags: ["agents.hosted_ai", "ai.assistant_watches"],
        },
        "POST /api/v1/ai/watches/:id/stop": {
          auth: "org",
          action: "mcp.connect",
          interactive: true,
          runtimeFlags: ["agents.hosted_ai", "ai.assistant_watches"],
        },
      },
      runtimeFlags: {
        "agents.hosted_ai": { defaultEnabled: false, tier: "internal" },
        "ai.assistant_watches": { defaultEnabled: false, tier: "internal" },
        "asks.system": { defaultEnabled: false, tier: "internal" },
        "mcp.instance_config": { defaultEnabled: false, tier: "internal" },
        "custom.unreviewed_ga": { defaultEnabled: true, tier: "ga" },
        "artifacts.pdf_export": { defaultEnabled: true, tier: "ga" },
        "asks.phase2": { defaultEnabled: true, tier: "internal" },
        "comments.ask_cards_v2": { defaultEnabled: true, tier: "internal" },
        "docs.suggesting_and_ask_bar": { defaultEnabled: true, tier: "ga" },
        "folders.enabled": { defaultEnabled: true, tier: "ga" },
        "inbox.search_v2": { defaultEnabled: true, tier: "ga" },
        "library.dnd_context_menu": { defaultEnabled: true, tier: "internal" },
        "library.header_v2": { defaultEnabled: true, tier: "internal" },
      },
    });

    const next = structuredClone(base);
    next.bindings.AI_GATEWAY_ID = { type: "plain_text" };
    next.bindings.RL_GITHUB_READ = { type: "ratelimit" };
    next.bindings.RL_GITHUB_WEBHOOK = { type: "ratelimit" };
    next.routes["POST /api/v1/me/system-asks/:id/challenge"] = {
      auth: "org",
      action: "mcp.connect",
      interactive: true,
      runtimeFlags: ["asks.system"],
    };
    next.routes["GET /api/v1/inbox/search"] = { auth: "user" };
    if (next.runtimeFlags) {
      next.runtimeFlags["ai.member_credits"] = {
        defaultEnabled: false,
        tier: "internal",
      };
    }
    next.routes["GET /api/v1/billing/ai-credits/allocations"] = {
      auth: "org",
      action: "billing.allocate",
      interactive: true,
      runtimeFlags: ["agents.hosted_ai", "ai.member_credits"],
    };
    next.routes["POST /api/v1/billing/ai-credits/allocations"] = {
      auth: "org",
      action: "billing.allocate",
      interactive: true,
      runtimeFlags: ["agents.hosted_ai", "ai.member_credits"],
    };
    for (const route of [
      "GET /api/v1/ai/watches",
      "POST /api/v1/ai/watches",
      "POST /api/v1/ai/watches/:id/stop",
    ]) {
      delete next.routes[route];
    }
    for (const flag of [
      "ai.assistant_watches",
      "artifacts.pdf_export",
      "asks.phase2",
      "comments.ask_cards_v2",
      "docs.suggesting_and_ask_bar",
      "folders.enabled",
      "inbox.search_v2",
      "library.dnd_context_menu",
      "library.header_v2",
    ]) {
      delete next.runtimeFlags?.[flag];
    }
    const ok = report(base, parseHostedContract(JSON.stringify(next)));
    expect(ok.ok, ok.text).toBe(true);
    expect(ok.text).toContain("20 changes");

    // Wrong binding type or unreviewed binding still fails closed.
    const badBinding = structuredClone(base);
    badBinding.bindings.RL_GITHUB_WEBHOOK = { type: "plain_text" };
    expect(report(base, badBinding).ok).toBe(false);
    const badGateway = structuredClone(base);
    badGateway.bindings.AI_GATEWAY_ID = { type: "service" };
    expect(report(base, badGateway).ok).toBe(false);

    // Weakening the challenge route or allocation routes fails closed.
    const noInteractive = structuredClone(next);
    noInteractive.routes["POST /api/v1/me/system-asks/:id/challenge"] = {
      auth: "org",
      action: "mcp.connect",
      runtimeFlags: ["asks.system"],
    };
    expect(report(base, noInteractive).ok).toBe(false);
    const allocNoInteractive = structuredClone(next);
    allocNoInteractive.routes["POST /api/v1/billing/ai-credits/allocations"] = {
      auth: "org",
      action: "billing.allocate",
      runtimeFlags: ["agents.hosted_ai", "ai.member_credits"],
    };
    expect(report(base, allocNoInteractive).ok).toBe(false);
    const enabledAskFlag = structuredClone(next);
    if (enabledAskFlag.runtimeFlags) {
      enabledAskFlag.runtimeFlags["asks.system"] = {
        defaultEnabled: true,
        tier: "internal",
      };
    }
    expect(report(base, enabledAskFlag).ok).toBe(false);

    // Stripping a retired flag while also mutating auth/interactive fails closed.
    const mutatedInbox = structuredClone(next);
    mutatedInbox.routes["GET /api/v1/inbox/search"] = { auth: "public" };
    expect(report(base, mutatedInbox).ok).toBe(false);

    // Removing an unreviewed GA flag or a default-off retired flag fails closed.
    const unreviewedFlag = structuredClone(base);
    delete unreviewedFlag.runtimeFlags?.["custom.unreviewed_ga"];
    expect(report(base, unreviewedFlag).ok).toBe(false);
    const defaultOffBase = structuredClone(base);
    if (defaultOffBase.runtimeFlags) {
      defaultOffBase.runtimeFlags["artifacts.pdf_export"] = {
        defaultEnabled: false,
        tier: "ga",
      };
    }
    const defaultOffNext = structuredClone(defaultOffBase);
    delete defaultOffNext.runtimeFlags?.["artifacts.pdf_export"];
    expect(report(defaultOffBase, defaultOffNext).ok).toBe(false);
  });

  it("allows only the exact stale-tab flag removal without relaxing route or tool gates (#1116)", () => {
    const key = "app.stale_tab_reload";
    const flag = { defaultEnabled: false, tier: "internal" } as const;
    const keep = { "dashboard.auto_reload": flag };
    const base = contract({ runtimeFlags: { ...keep, [key]: flag } });
    const next = contract({ runtimeFlags: keep });
    expect(report(base, next).ok).toBe(true);
    expect(report(base, contract({ runtimeFlags: {} })).ok).toBe(false);
    for (const other of [{ ...flag, defaultEnabled: true }, disabled]) {
      const wrong = contract({ runtimeFlags: { ...keep, [key]: other } });
      expect(report(wrong, next).ok).toBe(false);
    }
    const rule = { auth: "artifact", action: "edit" } as const;
    const gated = { ...rule, runtimeFlags: [key] };
    const route = "POST /api/v1/artifacts/:id";
    const before = contract({
      ...base,
      routes: { [route]: gated },
      tools: { update_artifact: gated },
    });
    const after = contract({
      ...next,
      routes: { [route]: rule },
      tools: { update_artifact: rule },
    });
    const result = report(before, after);
    expect(result.text).toContain(`review change routes ${route}`);
    expect(result.text).toContain("review change tools update_artifact");
  });

  it("limits #1102 Dec 21 retired runtime flags (Batch 1 #5740 and Batch 2 #5755) and route/tool stripping to exact entries", () => {
    const retiredFlags = [
      ["artifacts.attachments", { defaultEnabled: false, tier: "internal" }],
      ["artifacts.inline_edit", { defaultEnabled: false, tier: "beta" }],
      ["asks.undo_send", { defaultEnabled: false, tier: "internal" }],
      ["labs.early_access", { defaultEnabled: false, tier: "internal" }],
      ["settings.theme_picker", { defaultEnabled: false, tier: "internal" }],
      ["slides.enabled", { defaultEnabled: false, tier: "beta" }],
      ["viewer.top_nav_v2", { defaultEnabled: false, tier: "internal" }],
      ["share.panel_v2", { defaultEnabled: false, tier: "internal" }],
    ] as const;

    const base = contract({
      routes: {
        "POST /api/v1/artifacts/:id/attachments": {
          auth: "artifact",
          action: "edit",
          interactive: true,
          runtimeFlags: ["artifacts.attachments"],
        },
        "POST /api/v1/artifacts/:id/slides/edit": {
          auth: "artifact",
          action: "edit",
          runtimeFlags: ["agents.hosted_ai", "slides.enabled"],
        },
      },
      tools: {
        attach_artifact: {
          auth: "artifact",
          action: "edit",
          runtimeFlags: ["artifacts.attachments"],
        },
        detach_artifact: {
          auth: "artifact",
          action: "edit",
          runtimeFlags: ["agents.hosted_ai", "artifacts.attachments"],
        },
      },
      runtimeFlags: {
        ...Object.fromEntries(retiredFlags),
        "agents.hosted_ai": { defaultEnabled: false, tier: "internal" },
        "custom.unreviewed_off": { defaultEnabled: false, tier: "internal" },
      },
    });

    // Positive: removing all 8 reviewed retired flags with exact metadata and
    // stripping them from routes and tools (both emptying runtimeFlags and
    // preserving remaining unretired flags) passes cleanly.
    const next = structuredClone(base);
    next.routes["POST /api/v1/artifacts/:id/attachments"] = {
      auth: "artifact",
      action: "edit",
      interactive: true,
    };
    next.routes["POST /api/v1/artifacts/:id/slides/edit"] = {
      auth: "artifact",
      action: "edit",
      runtimeFlags: ["agents.hosted_ai"],
    };
    next.tools.attach_artifact = {
      auth: "artifact",
      action: "edit",
    };
    next.tools.detach_artifact = {
      auth: "artifact",
      action: "edit",
      runtimeFlags: ["agents.hosted_ai"],
    };
    for (const [flag] of retiredFlags) {
      delete next.runtimeFlags?.[flag];
    }
    const ok = report(base, parseHostedContract(JSON.stringify(next)));
    expect(ok.ok, ok.text).toBe(true);
    expect(ok.text).toContain("12 changes");

    // Positive: each of the 8 flags can be removed individually when its exact
    // { defaultEnabled, tier } matches.
    for (const [flag, meta] of retiredFlags) {
      const singleBase = contract({ runtimeFlags: { [flag]: meta } });
      const singleNext = contract({ runtimeFlags: {} });
      expect(report(singleBase, singleNext).ok, flag).toBe(true);

      // Negative: mismatched defaultEnabled: true fails closed.
      const wrongDefaultBase = contract({
        runtimeFlags: { [flag]: { ...meta, defaultEnabled: true } },
      });
      expect(
        report(wrongDefaultBase, singleNext).ok,
        `${flag} defaultEnabled=true`,
      ).toBe(false);

      // Negative: wrong tier fails closed.
      const wrongTier = meta.tier === "beta" ? "internal" : "beta";
      const wrongTierBase = contract({
        runtimeFlags: { [flag]: { ...meta, tier: wrongTier } },
      });
      expect(
        report(wrongTierBase, singleNext).ok,
        `${flag} tier=${wrongTier}`,
      ).toBe(false);
    }

    // Negative: removing an unreviewed defaultEnabled: false flag still fails.
    const unreviewedRemoved = structuredClone(base);
    delete unreviewedRemoved.runtimeFlags?.["custom.unreviewed_off"];
    expect(report(base, unreviewedRemoved).ok).toBe(false);

    // Negative: stripping a retired flag from a route or tool while keeping the
    // flag in next.runtimeFlags fails closed.
    const keptFlagRoute = structuredClone(base);
    keptFlagRoute.routes["POST /api/v1/artifacts/:id/attachments"] = {
      auth: "artifact",
      action: "edit",
      interactive: true,
    };
    expect(report(base, keptFlagRoute).ok).toBe(false);

    const keptFlagTool = structuredClone(base);
    keptFlagTool.tools.attach_artifact = {
      auth: "artifact",
      action: "edit",
    };
    expect(report(base, keptFlagTool).ok).toBe(false);

    // Negative: stripping a retired flag from a route while also mutating
    // action, auth, or interactive fails closed.
    for (const mutatedRule of [
      { auth: "artifact", action: "view", interactive: true },
      { auth: "user", interactive: true },
      { auth: "artifact", action: "edit" },
      {
        auth: "artifact",
        action: "edit",
        interactive: true,
        readOnlyToken: true,
      },
    ] as Rule[]) {
      const mutatedRoute = structuredClone(next);
      mutatedRoute.routes["POST /api/v1/artifacts/:id/attachments"] =
        mutatedRule;
      expect(
        report(base, parseHostedContract(JSON.stringify(mutatedRoute))).ok,
        `route ${JSON.stringify(mutatedRule)}`,
      ).toBe(false);
    }

    // Negative: stripping a retired flag from a tool while also mutating
    // action, auth, interactive, or another field fails closed.
    for (const mutatedRule of [
      { auth: "artifact", action: "view" },
      { auth: "user" },
      { auth: "artifact", action: "edit", interactive: true },
      { auth: "artifact", action: "edit", signedIn: true },
    ] as Rule[]) {
      const mutatedTool = structuredClone(next);
      mutatedTool.tools.attach_artifact = mutatedRule;
      expect(
        report(base, parseHostedContract(JSON.stringify(mutatedTool))).ok,
        `tool ${JSON.stringify(mutatedRule)}`,
      ).toBe(false);
    }

    // Negative: stripping an unretired flag from a tool fails closed.
    const strippedUnretiredTool = structuredClone(next);
    strippedUnretiredTool.tools.detach_artifact = {
      auth: "artifact",
      action: "edit",
    };
    expect(
      report(base, parseHostedContract(JSON.stringify(strippedUnretiredTool)))
        .ok,
    ).toBe(false);
  });

  it("requires #4984 (open-artifacts#5787) bus.send_only removal to land atomically with exact entries", () => {
    const busWriteAfterRoutes = [
      "DELETE /api/v1/bus/links/:id",
      "DELETE /api/v1/bus/reach/:id",
      "DELETE /api/v1/bus/roles/:id",
      "DELETE /api/v1/bus/roles/cleared/:id",
      "POST /api/v1/bus/machines/:id/install-now",
      "POST /api/v1/bus/roles",
      "POST /api/v1/bus/roles/cleared/:id",
      "POST /api/v1/bus/roles/cleared/acknowledge",
      "POST /api/v1/bus/roles/proposals/:id",
      "POST /api/v1/me/system-asks/:id/answer",
      "PUT /api/v1/bus/links",
      "PUT /api/v1/bus/reach",
      "PUT /api/v1/bus/roles",
      "PUT /api/v1/bus/run-version",
      "PUT /api/v1/bus/updates-paused",
    ];
    const busWriteBeforeRoutes = [
      ...busWriteAfterRoutes.slice(0, 14),
      "PUT /api/v1/bus/send-keys/:name",
      "PUT /api/v1/bus/updates-paused",
    ];

    const keptBusRoutes: HostedContract["routes"] = Object.fromEntries(
      busWriteAfterRoutes.map((route) => [route, { auth: "user" } as Rule]),
    );
    const removedSendOnlyRoutes: HostedContract["routes"] = {
      "POST /bus/send": {
        auth: "signed",
        runtimeFlags: ["bus.send_only"],
      },
      "PUT /api/v1/bus/send-keys/:name": {
        auth: "org",
        action: "mcp.connect",
        interactive: true,
        runtimeFlags: ["bus.send_only"],
      },
      "DELETE /api/v1/bus/send-keys/:name": {
        auth: "user",
        interactive: true,
        runtimeFlags: ["bus.send_only"],
      },
    };

    const base = contract({
      routes: {
        ...keptBusRoutes,
        ...removedSendOnlyRoutes,
        "GET /api/v1/bus/unreviewed": { auth: "user" },
      },
      rateLimits: {
        busSend: {
          binding: "RL_ANON",
          prefix: "bus-send:ip:",
          routes: ["POST /bus/send"],
          scope: "ip",
        },
        busWrite: {
          binding: "RL_ANON",
          prefix: "bus-write:u:",
          routes: busWriteBeforeRoutes,
          scope: "user",
        },
        busOther: {
          binding: "RL_ANON",
          prefix: "bus-other:u:",
          routes: ["GET /api/v1/bus/unreviewed"],
          scope: "user",
        },
      },
      runtimeFlags: {
        "bus.send_only": { defaultEnabled: false, tier: "internal" },
      },
    });

    const sixChanges: readonly {
      name: string;
      apply: (c: HostedContract) => void;
    }[] = [
      {
        name: "remove runtimeFlags bus.send_only",
        apply: (c) => {
          delete c.runtimeFlags?.["bus.send_only"];
        },
      },
      {
        name: "remove routes POST /bus/send",
        apply: (c) => {
          delete c.routes["POST /bus/send"];
        },
      },
      {
        name: "remove routes PUT /api/v1/bus/send-keys/:name",
        apply: (c) => {
          delete c.routes["PUT /api/v1/bus/send-keys/:name"];
        },
      },
      {
        name: "remove routes DELETE /api/v1/bus/send-keys/:name",
        apply: (c) => {
          delete c.routes["DELETE /api/v1/bus/send-keys/:name"];
        },
      },
      {
        name: "remove rateLimits busSend",
        apply: (c) => {
          delete c.rateLimits.busSend;
        },
      },
      {
        name: "change rateLimits busWrite",
        apply: (c) => {
          c.rateLimits.busWrite = {
            binding: "RL_ANON",
            prefix: "bus-write:u:",
            routes: [...busWriteAfterRoutes],
            scope: "user",
          };
        },
      },
    ];

    const applyMask = (
      source: HostedContract,
      mask: number,
    ): HostedContract => {
      const candidate = structuredClone(source);
      for (let i = 0; i < sixChanges.length; i++) {
        if ((mask & (1 << i)) !== 0) sixChanges[i].apply(candidate);
      }
      return candidate;
    };

    const fullMask = (1 << sixChanges.length) - 1;

    // Positive: complete 6-change removal passes cleanly.
    const next = parseHostedContract(JSON.stringify(applyMask(base, fullMask)));
    const ok = report(base, next);
    expect(ok.ok, ok.text).toBe(true);
    expect(ok.text).toContain("6 changes");

    // Positive: complete 6-change removal alongside unrelated compatible
    // additions (a new default-off flag and an additive migration) passes.
    const nextWithCompatibleAdditions = structuredClone(next);
    if (nextWithCompatibleAdditions.runtimeFlags) {
      nextWithCompatibleAdditions.runtimeFlags["other.new_flag"] = {
        defaultEnabled: false,
        tier: "internal",
      };
    }
    nextWithCompatibleAdditions.migrations["0199_unrelated_additive.sql"] =
      "additive-verified";
    const okWithAdditions = report(
      base,
      parseHostedContract(JSON.stringify(nextWithCompatibleAdditions)),
    );
    expect(okWithAdditions.ok, okWithAdditions.text).toBe(true);
    expect(okWithAdditions.text).toContain("8 changes");

    // Negative (exhaustive): every one of the 62 nonempty proper subsets
    // (mask = 1..62) of the 6 changes must require review.
    for (let mask = 1; mask < fullMask; mask++) {
      const label = sixChanges
        .filter((_, i) => (mask & (1 << i)) !== 0)
        .map((c) => c.name)
        .join(" + ");
      const candidate = applyMask(base, mask);
      expect(report(base, candidate).ok, `partial mask ${mask}: ${label}`).toBe(
        false,
      );
    }

    // Explicit schema-valid single-change regressions:
    // 1) Dropping ONLY rateLimits.busSend while POST /bus/send stays live.
    const busSendOnlyNext = parseHostedContract(
      JSON.stringify(applyMask(base, 1 << 4)),
    );
    const busSendOnlyReport = report(base, busSendOnlyNext);
    expect(busSendOnlyReport.ok, busSendOnlyReport.text).toBe(false);
    expect(busSendOnlyReport.text).toContain(
      "review remove rateLimits busSend",
    );

    // 2) Dropping ONLY DELETE /api/v1/bus/send-keys/:name while PUT + POST stay live.
    const deleteRouteOnlyNext = parseHostedContract(
      JSON.stringify(applyMask(base, 1 << 3)),
    );
    const deleteRouteOnlyReport = report(base, deleteRouteOnlyNext);
    expect(deleteRouteOnlyReport.ok, deleteRouteOnlyReport.text).toBe(false);
    expect(deleteRouteOnlyReport.text).toContain(
      "review remove routes DELETE /api/v1/bus/send-keys/:name",
    );

    // Negative: removing bus.send_only with defaultEnabled: true or wrong tier fails
    // even when all 6 changes land together.
    for (const badMeta of [
      { defaultEnabled: true, tier: "internal" },
      { defaultEnabled: false, tier: "beta" },
      { defaultEnabled: false, tier: "ga" },
    ] as const) {
      const badFlagBase = structuredClone(base);
      if (badFlagBase.runtimeFlags) {
        badFlagBase.runtimeFlags["bus.send_only"] = badMeta;
      }
      const parsedBadBase = parseHostedContract(JSON.stringify(badFlagBase));
      const parsedBadNext = parseHostedContract(
        JSON.stringify(applyMask(parsedBadBase, fullMask)),
      );
      expect(
        report(parsedBadBase, parsedBadNext).ok,
        JSON.stringify(badMeta),
      ).toBe(false);
    }

    // Negative: removing any of the 3 routes with a mutated rule fails even
    // when all 6 changes land together, and removing an unreviewed route fails.
    for (const [route, mutatedRule] of [
      ["POST /bus/send", { auth: "public", runtimeFlags: ["bus.send_only"] }],
      ["POST /bus/send", { auth: "signed" }],
      [
        "PUT /api/v1/bus/send-keys/:name",
        {
          auth: "org",
          action: "settings.manage",
          interactive: true,
          runtimeFlags: ["bus.send_only"],
        },
      ],
      [
        "PUT /api/v1/bus/send-keys/:name",
        {
          auth: "org",
          action: "mcp.connect",
          runtimeFlags: ["bus.send_only"],
        },
      ],
      [
        "DELETE /api/v1/bus/send-keys/:name",
        {
          auth: "user",
          runtimeFlags: ["bus.send_only"],
        },
      ],
    ] as [string, Rule][]) {
      const badRouteBase = structuredClone(base);
      badRouteBase.routes[route] = mutatedRule;
      const parsedBadBase = parseHostedContract(JSON.stringify(badRouteBase));
      const parsedBadNext = parseHostedContract(
        JSON.stringify(applyMask(parsedBadBase, fullMask)),
      );
      expect(report(parsedBadBase, parsedBadNext).ok, `mutated ${route}`).toBe(
        false,
      );
    }
    const unreviewedRouteRemoved = structuredClone(next);
    delete unreviewedRouteRemoved.rateLimits.busOther;
    delete unreviewedRouteRemoved.routes["GET /api/v1/bus/unreviewed"];
    expect(
      report(base, parseHostedContract(JSON.stringify(unreviewedRouteRemoved)))
        .ok,
    ).toBe(false);

    // Negative: removing rateLimits.busSend with a mutated rule fails even when
    // all 6 changes land together, and removing an unreviewed rate limit fails.
    for (const mutate of [
      (c: HostedContract) => {
        c.rateLimits.busSend.scope = "user";
      },
      (c: HostedContract) => {
        c.rateLimits.busSend.binding = "RL_AUTH";
      },
      (c: HostedContract) => {
        c.rateLimits.busSend.prefix = "bus-send:u:";
      },
      (c: HostedContract) => {
        c.rateLimits.busSend.routes = [
          "POST /bus/send",
          "GET /api/v1/bus/unreviewed",
        ];
      },
    ]) {
      const badSendBase = structuredClone(base);
      mutate(badSendBase);
      const parsedBadBase = parseHostedContract(JSON.stringify(badSendBase));
      const parsedBadNext = parseHostedContract(
        JSON.stringify(applyMask(parsedBadBase, fullMask)),
      );
      expect(report(parsedBadBase, parsedBadNext).ok, String(mutate)).toBe(
        false,
      );
    }
    const unreviewedRateLimitRemoved = structuredClone(next);
    delete unreviewedRateLimitRemoved.rateLimits.busOther;
    expect(
      report(
        base,
        parseHostedContract(JSON.stringify(unreviewedRateLimitRemoved)),
      ).ok,
    ).toBe(false);

    // Negative: changing rateLimits.busWrite with a different route list,
    // binding, prefix, or scope fails even when all other 5 changes land.
    for (const mutate of [
      (c: HostedContract) => {
        c.rateLimits.busWrite.routes = busWriteAfterRoutes.slice(1);
      },
      (c: HostedContract) => {
        c.rateLimits.busWrite.routes = [
          ...busWriteAfterRoutes,
          "GET /api/v1/bus/unreviewed",
        ];
      },
      (c: HostedContract) => {
        c.rateLimits.busWrite.binding = "RL_AUTH";
      },
      (c: HostedContract) => {
        c.rateLimits.busWrite.prefix = "bus-write:other:";
      },
      (c: HostedContract) => {
        c.rateLimits.busWrite.scope = "ip";
      },
    ]) {
      const badWriteNext = structuredClone(next);
      mutate(badWriteNext);
      expect(
        report(base, parseHostedContract(JSON.stringify(badWriteNext))).ok,
        String(mutate),
      ).toBe(false);
    }
  });

  it("limits the cloud review of ask_follows to that one addition", () => {
    const file = "0119_ask_follows.sql";
    const next = fresh();
    next.migrations[file] = "unmarked";
    expect(report(bootstrap, next).ok).toBe(true);
    expect(report(next, bootstrap).ok).toBe(false);
    const changed = structuredClone(next);
    changed.migrations[file] = "additive-reviewed";
    expect(report(next, changed).ok).toBe(true);
    changed.migrations[file] = "non-additive";
    expect(report(bootstrap, changed).ok).toBe(false);
    next.migrations["0119_other.sql"] = "unmarked";
    expect(report(bootstrap, next).ok).toBe(false);
  });

  it("requires cloud review of omissions, new exclusions, binding policy and migration changes", () => {
    const changes: ((c: HostedContract) => unknown)[] = [
      (c) => {
        delete c.routes["POST /api/v1/design"];
      },
      (c) => {
        delete c.bindings.AI;
      },
      (c) => {
        c.bindings.NEW_AI = { type: "ai" };
      },
      (c) => {
        c.hookRefusals.pop();
      },
      (c) => {
        c.routes["POST /new"] = { auth: "public" };
      },
      (c) => {
        c.routes["POST /new"] = { auth: "org", action: "newPermission" };
      },
      (c) => {
        c.rateLimits.newKey = {
          ...c.rateLimits.busSend,
          scope: "install",
          prefix: "shared:",
        };
      },
      (c) => {
        c.migrations["1000_later.sql"] = "unmarked";
      },
      (c) => {
        c.migrations["0058_library_archive.sql"] = "unmarked";
      },
      (c) => {
        c.upgrade.minimumFrom = "0.0.0";
      },
      (c) => {
        c.durableObjects.StreamHub.tag = "v5";
      },
      (c) => {
        c.rateLimits.testHook.prefix = "another:";
      },
      (c) => {
        c.rateLimits.newKey = {
          ...c.rateLimits.busSend,
          prefix: "token:",
          binding: "RL_GITHUB_READ",
        };
      },
    ];
    for (const change of changes) {
      const next = fresh();
      change(next);
      const outcome = report(
        bootstrap,
        parseHostedContract(JSON.stringify(next)),
      );
      expect(outcome.ok, String(change)).toBe(false);
      expect(outcome.text).toContain("separate reviewed cloud PR");
    }
  });

  it("allows adding and binding StreamHub in the same release or across a bridge, while blocking removals", () => {
    const bridge = fresh();
    delete bridge.bindings.STREAM_HUB;
    const before = parseHostedContract(JSON.stringify(bridge));
    delete before.durableObjects.StreamHub;
    expect(report(before, bridge).ok).toBe(true);
    expect(report(before, bootstrap).ok).toBe(true);
    expect(report(bridge, bootstrap).ok).toBe(true);
    // Destructive removals remain strictly blocked.
    expect(report(bootstrap, before).ok).toBe(false);
    expect(report(bootstrap, bridge).ok).toBe(false);
  });

  it("requires a fresh monotonic migration tag for new classes (unbound or bound) and blocks reuse, non-monotonic tags, or concurrent deletions", () => {
    const added = fresh();
    added.durableObjects.Next = { tag: "v6", storage: "sqlite" };
    const reused = report(bootstrap, added);
    expect(reused.ok).toBe(false);
    expect(reused.text).toContain("fresh migration tag");
    // Reusing an existing tag while also binding is blocked on both tables.
    const reusedBound = structuredClone(added);
    reusedBound.bindings.NEXT = {
      type: "durable_object_namespace",
      className: "Next",
    };
    expect(report(bootstrap, reusedBound).ok).toBe(false);
    expect(report(bootstrap, reusedBound).text).toContain(
      "review add bindings NEXT",
    );
    expect(report(bootstrap, reusedBound).text).toContain(
      "review add durableObjects Next",
    );
    // Non-monotonic or non-canonical tags are strictly blocked.
    for (const badTag of ["v0", "v07", "v7-kv", "custom"]) {
      const bad = fresh();
      bad.durableObjects.Next = { tag: badTag, storage: "sqlite" };
      bad.bindings.NEXT = {
        type: "durable_object_namespace",
        className: "Next",
      };
      expect(report(bootstrap, bad).ok, badTag).toBe(false);
    }
    const gappedBase = fresh();
    delete gappedBase.bindings.DIRECTORY_SYNC;
    delete gappedBase.durableObjects.DirectorySync;
    const backward = structuredClone(gappedBase);
    backward.durableObjects.Backfill = { tag: "v3", storage: "sqlite" };
    backward.bindings.BACKFILL = {
      type: "durable_object_namespace",
      className: "Backfill",
    };
    expect(report(gappedBase, backward).ok).toBe(false);
    // Fresh monotonic tag v7 with multiple classes (both sqlite & kv), unbound, passes.
    added.durableObjects.Next.tag = "v7";
    added.durableObjects.Other = { tag: "v7", storage: "kv" };
    expect(report(bootstrap, added).ok).toBe(true);
    // Unwired DO binding pairs stay review-required (same release AND later activation).
    const unwiredSameRelease = structuredClone(added);
    unwiredSameRelease.bindings.NEXT = {
      type: "durable_object_namespace",
      className: "Next",
    };
    unwiredSameRelease.bindings.OTHER = {
      type: "durable_object_namespace",
      className: "Other",
    };
    const unwiredSameReport = report(bootstrap, unwiredSameRelease);
    expect(unwiredSameReport.ok).toBe(false);
    expect(unwiredSameReport.text).toContain("review add bindings NEXT");
    expect(unwiredSameReport.text).toContain("review add bindings OTHER");
    expect(unwiredSameReport.text).toContain(
      "verified shared and redline Worker coverage",
    );
    const unwiredLaterReport = report(added, unwiredSameRelease);
    expect(unwiredLaterReport.ok).toBe(false);
    expect(unwiredLaterReport.text).toContain("review add bindings NEXT");
    // Mismatched class name for a verified binding or unwired binding for a verified class is blocked.
    const mismatchedClass = fresh();
    mismatchedClass.durableObjects.Future = { tag: "v7", storage: "sqlite" };
    mismatchedClass.bindings.ASSISTANT_AGENT = {
      type: "durable_object_namespace",
      className: "Future",
    };
    expect(report(bootstrap, mismatchedClass).ok).toBe(false);
    expect(report(bootstrap, mismatchedClass).text).toContain(
      "review add bindings ASSISTANT_AGENT",
    );
    const mismatchedBinding = fresh();
    mismatchedBinding.durableObjects.AssistantAgent = {
      tag: "v7",
      storage: "sqlite",
    };
    mismatchedBinding.bindings.FUTURE_NS = {
      type: "durable_object_namespace",
      className: "AssistantAgent",
    };
    expect(report(bootstrap, mismatchedBinding).ok).toBe(false);
    expect(report(bootstrap, mismatchedBinding).text).toContain(
      "review add bindings FUTURE_NS",
    );
    // Deleting an existing DO class while adding a new one is strictly blocked.
    const replaced = structuredClone(added);
    delete replaced.bindings.STREAM_HUB;
    delete replaced.durableObjects.StreamHub;
    expect(report(bootstrap, replaced).ok).toBe(false);
  });

  it("rejects hosted-only, reserved, and production-forbidden DO binding names", () => {
    for (const name of [
      "INSTALL_ID",
      "SESSION_SECRET",
      "DOCS_PREVIEW",
      "HOSTED",
      "FEATURES",
      "TEST_DOMAIN",
      "TEST_HOOKS",
      "DIRECTORY_TOKEN_KEY",
      "BYOK_ENCRYPTION_KEY",
      "BYOK_ENCRYPTION_KEY_VERSION",
      "BYOK_ENCRYPTION_KEY_PREVIOUS",
      "BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION",
      "OPTOUT_HASH_KEY",
      "QUONFIG_SDK_KEY",
      "WORKSPACE_DB",
      "TENANT_CONFIG",
    ]) {
      const next = fresh();
      next.durableObjects.Future = { tag: "v7", storage: "sqlite" };
      next.bindings[name] = {
        type: "durable_object_namespace",
        className: "Future",
      };
      const outcome = report(bootstrap, next);
      expect(outcome.ok, name).toBe(false);
      expect(outcome.text, name).toContain(`review add bindings ${name}`);
      expect(outcome.text, name).toContain(
        "hosted-only, reserved, or production-forbidden names",
      );
      expect(outcome.text, name).toContain(
        "compatible add durableObjects Future",
      );
    }
  });

  it("caps output and prints only sanitized keys, never values or annotations", () => {
    const next = fresh();
    for (let i = 0; i < 60; i++)
      next.routes["POST /@team/::error::/" + i] = {
        auth: "org",
        action: "privateValue",
      };
    const { text } = report(
      bootstrap,
      parseHostedContract(JSON.stringify(next)),
    );
    expect(text).toContain("Additional changes omitted");
    expect(text).not.toMatch(/@team|::|privateValue/);
    expect(text.split("\n").length).toBeLessThan(45);
  });
});

describe("reconciliation", () => {
  const pr = { number: 937, headRefOid: sha, changedFiles: 2 };
  const files = (
    nodes: unknown[],
    after: string | null = null,
    headRefOid = sha,
  ) => result({ pullRequest: { headRefOid, files: page(nodes, after) } });
  const first = { path: "apps/server/src/route.ts", changeType: "MODIFIED" };
  const changed = { path: CONTRACT_PATH, changeType: "MODIFIED" };

  it("finds changed exports through both cursors, without requesting patches or unrelated blobs", async () => {
    const get = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        result({
          pullRequests: page([{ ...pr, number: 1, changedFiles: 1 }], "pr2"),
        }),
      )
      .mockResolvedValueOnce(files([first]))
      .mockResolvedValueOnce(result({ pullRequests: page([pr]) }))
      .mockResolvedValueOnce(files([first], "file2"))
      .mockResolvedValueOnce(files([changed]));
    expect(await candidateHeads(get)).toEqual([pr]);
    expect(
      get.mock.calls.map(([url, options]) => {
        expect(url).toBe(api + "/graphql");
        const { query, variables } = JSON.parse(String(options?.body));
        expect(query).not.toMatch(/patch|diff|content|text|url/i);
        return variables.after;
      }),
    ).toEqual([null, null, "pr2", null, "file2"]);
  });

  it("refuses partial, inconsistent or moving results and checks renames", async () => {
    const listing = () =>
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(result({ pullRequests: page([pr]) }));
    for (const bad of [
      files([first]),
      files([changed], null, other),
      files([], "next"),
      Response.json({ errors: [{}] }),
    ])
      await expect(
        candidateHeads(listing().mockResolvedValueOnce(bad)),
      ).rejects.toThrow();
    expect(
      await candidateHeads(
        listing().mockResolvedValueOnce(
          files([{ path: "gone", changeType: "RENAMED" }]),
        ),
      ),
    ).toEqual([pr]);
  });

  it("compares the head with cloud main's exact pin and fails closed on a missing route", async () => {
    const root = fixture();
    writeFileSync(join(root, "PUBLIC_PIN"), `sha=${other}\n`);
    const changedData = fresh();
    delete changedData.routes["POST /api/v1/design"];
    const base = mockGit(raw, {}, other);
    const head = mockGit(Buffer.from(JSON.stringify(changedData)));
    const get = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(result({ pullRequests: page([pr]) }))
      .mockResolvedValueOnce(files([first, changed]))
      .mockImplementationOnce(base)
      .mockImplementationOnce(base)
      .mockImplementation(head);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await check("--reconcile", get, root)).toBe(false);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("review remove routes POST /api/v1/design"),
    );
    expect(base).toHaveBeenCalledTimes(2);
    expect(head).toHaveBeenCalledTimes(2);
  });

  it("keeps script payloads and API errors out of logs and workflow commands", async () => {
    const root = fixture();
    const marker = "::error::DO_NOT_PRINT";
    const file = join(root, "postinstall");
    const attack = `require("fs").writeFileSync("${file}", "ran")`;
    const body = Buffer.from(
      JSON.stringify({ ...bootstrap, [marker]: attack }),
    );
    vi.stubEnv("PUBLIC_SHA", sha);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await check("--sha", mockGit(body), root)).toBe(false);
    expect(
      await check(
        "--sha",
        async () => {
          throw new Error(marker);
        },
        root,
      ),
    ).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(
      JSON.stringify([...log.mock.calls, ...error.mock.calls]),
    ).not.toMatch(/DO_NOT_PRINT|postinstall/);
    vi.stubEnv("PUBLIC_SHA", "main");
    await expect(check("--sha", mockGit(), root)).rejects.toThrow("full SHA");
  });

  it("checks a release against its previous pin even when preflight never ran", async () => {
    const root = fixture();
    const dir = join(root, "../public");
    mkdirSync(join(dir, "contracts"), { recursive: true });
    writeFileSync(join(root, "PUBLIC_PIN"), `sha=${sha}\n`);
    vi.stubEnv("BASE_PIN", LEGACY_SHA);
    const changedData = fresh();
    changedData.hookRefusals.pop();
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changedData));
    const get = vi.fn<typeof fetch>();
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(join(dir, CONTRACT_PATH), raw);
    expect(await check("--pin", get, root)).toBe(true);
    vi.stubEnv("BASE_PIN", "");
    await expect(check("--pin", get, root)).rejects.toThrow(
      "previous PUBLIC_PIN",
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("requires the reviewed 0125 SQL on every pin, even after the initial addition", async () => {
    const root = fixture();
    const dir = join(root, "../public");
    const file = "0125_offer_v2_ai_credit_packs.sql";
    const sql = join(dir, "apps/server/migrations", file);
    mkdirSync(join(dir, "contracts"), { recursive: true });
    mkdirSync(join(dir, "apps/server/migrations"), { recursive: true });
    writeFileSync(join(root, "PUBLIC_PIN"), `sha=${sha}\n`);
    const changed = fresh();
    changed.migrations[file] = "non-additive";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    vi.stubEnv("BASE_PIN", sha);
    const get = vi.fn<typeof fetch>();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, "-- oa:non-additive\n-- oa:verify altered\nSELECT 1;");
    expect(await check("--pin", get, root)).toBe(false);
    changed.migrations[file] = "additive-verified";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(join(dir, CONTRACT_PATH), raw);
    expect(await check("--pin", get, root)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it("requires the reviewed 0129 SQL on every pin, even after the initial addition", async () => {
    const root = fixture();
    const dir = join(root, "../public");
    const file = "0129_drop_assistant_watches.sql";
    const sql = join(dir, "apps/server/migrations", file);
    const exactSql = [
      "-- oa:non-additive",
      "-- oa:verify Drops retired assistant_watch_events and assistant_watches tables (unreferenced since v0.615.0 / #5622) and deletes historical assistant_watch rows from ask_effects while preserving all other ask_effects kinds, foreign keys, and database integrity (#5625).",
      "DROP TABLE IF EXISTS assistant_watch_events;",
      "--> statement-breakpoint",
      "DROP TABLE IF EXISTS assistant_watches;",
      "--> statement-breakpoint",
      "DELETE FROM ask_effects WHERE kind = 'assistant_watch';",
      "",
    ].join("\n");
    mkdirSync(join(dir, "contracts"), { recursive: true });
    mkdirSync(join(dir, "apps/server/migrations"), { recursive: true });
    writeFileSync(join(root, "PUBLIC_PIN"), `sha=${sha}\n`);
    const changed = fresh();
    changed.migrations[file] = "non-additive";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    vi.stubEnv("BASE_PIN", sha);
    const get = vi.fn<typeof fetch>();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, "-- oa:non-additive\n-- oa:verify altered\nSELECT 1;");
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, exactSql);
    expect(await check("--pin", get, root)).toBe(true);
    vi.stubEnv("BASE_PIN", LEGACY_SHA);
    expect(await check("--pin", get, root)).toBe(true);
    changed.migrations[file] = "additive-verified";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(join(dir, CONTRACT_PATH), raw);
    expect(await check("--pin", get, root)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it("requires the reviewed 0132 SQL on every pin, even after the initial addition", async () => {
    const root = fixture();
    const dir = join(root, "../public");
    const file = "0132_drop_page_chat.sql";
    const sql = join(dir, "apps/server/migrations", file);
    const exactSql = [
      "-- oa:non-additive",
      "-- oa:verify On empty and populated upgrades, compare artifact rows, indexes and FTS matches, check foreign keys and confirm only the retired Page Chat tables disappear (#4651).",
      "DROP TABLE IF EXISTS chat_pictures;",
      "--> statement-breakpoint",
      "DROP TABLE IF EXISTS chat_messages;",
      "",
    ].join("\n");
    mkdirSync(join(dir, "contracts"), { recursive: true });
    mkdirSync(join(dir, "apps/server/migrations"), { recursive: true });
    writeFileSync(join(root, "PUBLIC_PIN"), `sha=${sha}\n`);
    const changed = fresh();
    changed.migrations[file] = "non-additive";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    vi.stubEnv("BASE_PIN", sha);
    const get = vi.fn<typeof fetch>();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, "-- oa:non-additive\n-- oa:verify altered\nSELECT 1;");
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, exactSql);
    expect(await check("--pin", get, root)).toBe(true);
    vi.stubEnv("BASE_PIN", LEGACY_SHA);
    expect(await check("--pin", get, root)).toBe(true);
    changed.migrations[file] = "additive-verified";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(join(dir, CONTRACT_PATH), raw);
    expect(await check("--pin", get, root)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it("requires the reviewed 0138 SQL on every pin, even after the initial addition", async () => {
    const root = fixture();
    const dir = join(root, "../public");
    const file = "0138_drop_bus_send_keys.sql";
    const sql = join(dir, "apps/server/migrations", file);
    const exactSql = [
      "-- oa:non-additive",
      "-- oa:verify Drops retired bus_send_keys table and its unique index (unreferenced since v0.645.4 / #5787) on empty and populated upgrades while preserving users, bus_machines, all other tables, foreign keys, and database integrity (#5795).",
      "DROP TABLE IF EXISTS bus_send_keys;",
      "",
    ].join("\n");
    mkdirSync(join(dir, "contracts"), { recursive: true });
    mkdirSync(join(dir, "apps/server/migrations"), { recursive: true });
    writeFileSync(join(root, "PUBLIC_PIN"), `sha=${sha}\n`);
    const changed = fresh();
    changed.migrations[file] = "non-additive";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    vi.stubEnv("BASE_PIN", sha);
    const get = vi.fn<typeof fetch>();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, "-- oa:non-additive\n-- oa:verify altered\nSELECT 1;");
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, exactSql);
    expect(await check("--pin", get, root)).toBe(true);
    vi.stubEnv("BASE_PIN", LEGACY_SHA);
    expect(await check("--pin", get, root)).toBe(true);
    changed.migrations[file] = "additive-verified";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    expect(await check("--pin", get, root)).toBe(false);
    changed.migrations[file] = "unmarked";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(join(dir, CONTRACT_PATH), raw);
    expect(await check("--pin", get, root)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it("requires the reviewed 0140 SQL on every pin, even after the initial addition", async () => {
    const root = fixture();
    const dir = join(root, "../public");
    const file = "0140_drop_artifacts_chat_columns.sql";
    const sql = join(dir, "apps/server/migrations", file);
    const exactSql = [
      "-- oa:non-additive",
      "-- oa:verify On empty, populated and fresh databases, compare artifact rows, rowids, indexes and FTS matches, check foreign keys and integrity, and confirm only the retired chat, chat_agent and chat_agent_name columns disappear from artifacts (#4651, #5679).",
      "ALTER TABLE artifacts DROP COLUMN chat;",
      "--> statement-breakpoint",
      "ALTER TABLE artifacts DROP COLUMN chat_agent;",
      "--> statement-breakpoint",
      "ALTER TABLE artifacts DROP COLUMN chat_agent_name;",
      "",
    ].join("\n");
    mkdirSync(join(dir, "contracts"), { recursive: true });
    mkdirSync(join(dir, "apps/server/migrations"), { recursive: true });
    writeFileSync(join(root, "PUBLIC_PIN"), `sha=${sha}\n`);
    const changed = fresh();
    changed.migrations[file] = "non-additive";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    vi.stubEnv("BASE_PIN", sha);
    const get = vi.fn<typeof fetch>();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, "-- oa:non-additive\n-- oa:verify altered\nSELECT 1;");
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, exactSql);
    expect(await check("--pin", get, root)).toBe(true);
    vi.stubEnv("BASE_PIN", LEGACY_SHA);
    expect(await check("--pin", get, root)).toBe(true);
    changed.migrations[file] = "additive-verified";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    expect(await check("--pin", get, root)).toBe(false);
    changed.migrations[file] = "unmarked";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(join(dir, CONTRACT_PATH), raw);
    expect(await check("--pin", get, root)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it("requires the reviewed 0144 SQL on every pin, even after the initial addition", async () => {
    const root = fixture();
    const dir = join(root, "../public");
    const file = "0144_backfill_notification_interrupt.sql";
    const sql = join(dir, "apps/server/migrations", file);
    const exactSql = [
      "-- oa:non-additive",
      "-- oa:verify Fills only notification_prefs.interrupt where it is null, with the value every release since 0065 already reads for that row, so the previous release behaves the same. No schema change; no other column or row changes.",
      "-- #3687 step 1: give every row a level, so no code needs the old browser switch.",
      "-- Rows from before 0065 keep their choice: off is 'none', else 'mentions'.",
      "-- needs_you_browser stays until a later release drops it.",
      "UPDATE notification_prefs",
      "SET interrupt = CASE WHEN needs_you_browser = 0 THEN 'none' ELSE 'mentions' END",
      "WHERE interrupt IS NULL;",
      "",
    ].join("\n");
    mkdirSync(join(dir, "contracts"), { recursive: true });
    mkdirSync(join(dir, "apps/server/migrations"), { recursive: true });
    writeFileSync(join(root, "PUBLIC_PIN"), `sha=${sha}\n`);
    const changed = fresh();
    changed.migrations[file] = "non-additive";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    vi.stubEnv("BASE_PIN", sha);
    const get = vi.fn<typeof fetch>();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, "-- oa:non-additive\n-- oa:verify altered\nSELECT 1;");
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(sql, exactSql);
    expect(await check("--pin", get, root)).toBe(true);
    vi.stubEnv("BASE_PIN", LEGACY_SHA);
    expect(await check("--pin", get, root)).toBe(true);
    changed.migrations[file] = "additive-verified";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    expect(await check("--pin", get, root)).toBe(false);
    changed.migrations[file] = "unmarked";
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(changed));
    expect(await check("--pin", get, root)).toBe(false);
    writeFileSync(join(dir, CONTRACT_PATH), raw);
    expect(await check("--pin", get, root)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses missing or replaced ask_follows SQL even if its marker stays unmarked", async () => {
    const root = fixture();
    const dir = join(root, "../public");
    const file = "0119_ask_follows.sql";
    const sql = join(dir, "apps/server/migrations", file);
    const next = fresh();
    next.migrations[file] = "unmarked";
    mkdirSync(join(dir, "contracts"), { recursive: true });
    writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(next));
    writeFileSync(join(root, "PUBLIC_PIN"), `sha=${sha}\n`);
    vi.stubEnv("BASE_PIN", LEGACY_SHA);
    const get = vi.fn<typeof fetch>();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await check("--pin", get, root)).toBe(false);
    mkdirSync(join(dir, "apps/server/migrations"), { recursive: true });
    writeFileSync(sql, "CREATE TABLE another (id TEXT);");
    expect(await check("--pin", get, root)).toBe(false);
    vi.stubEnv("BASE_PIN", sha);
    expect(await check("--pin", get, root)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("trusted workflow", () => {
  const privateRoot = existsSync(join(ROOT, "../private/PUBLIC_PIN"))
    ? join(ROOT, "../private")
    : ROOT;
  const workflow = (name: string) =>
    readFileSync(join(privateRoot, ".github/workflows", name + ".yml"), "utf8");

  it("runs a locked reader from cloud main with no public checkout or executable input", () => {
    const source = workflow("check-hosted-contract");
    const doc = parse(source);
    expect(Object.keys(doc.on).sort()).toEqual([
      "schedule",
      "workflow_dispatch",
    ]);
    expect(doc.on.workflow_dispatch.inputs.public_sha.required).toBe(true);
    expect(doc.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });
    expect(Object.keys(doc.jobs)).toEqual(["compare"]);
    const job = doc.jobs.compare;
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job.if).toContain(
      "github.repository == 'open-artifacts-ai/open-artifacts-cloud'",
    );
    expect(job.steps).toHaveLength(5);
    const [checkout, node, install, reader, verdict] = job.steps;
    expect(checkout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    expect(checkout.with.ref).toBe("refs/heads/main");
    expect(checkout.with.repository).toBeUndefined();
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(node.uses).toMatch(/^actions\/setup-node@[a-f0-9]{40}$/);
    expect(install.run).toBe(
      "npm ci --prefix packages/provision/contract --ignore-scripts --no-audit --no-fund",
    );
    expect(reader.env.PUBLIC_SHA).toBe("${{ inputs.public_sha }}");
    expect(reader.run).toContain(
      "node --experimental-strip-types scripts/ci/check-hosted-contract.ts",
    );
    expect(reader.run).not.toMatch(/\$\{\{|PUBLIC_SHA|eval|git |curl |source /);
    // Manual runs only. The scheduled reconciliation stays as it was.
    expect(verdict.if).toBe(
      "${{ !cancelled() && github.event_name == 'workflow_dispatch' }}",
    );
    expect(verdict.env).toEqual(reader.env);
    expect(verdict.run).toBe(
      "node --experimental-strip-types scripts/ci/check-hosted-contract.ts --verdict",
    );
    const checkedOut = checkout.with["sparse-checkout"].trim().split("\n");
    for (const file of POLICY_FILES)
      expect(
        checkedOut.some((path: string) => `/${file}`.startsWith(path)),
        file,
      ).toBe(true);
    expect(source).not.toMatch(/pull_request_target|secrets\.|write-all/);
    const script = readFileSync(
      join(ROOT, "scripts/ci/check-hosted-contract.ts"),
      "utf8",
    );
    expect(script).not.toMatch(
      /node:(child_process|vm|worker_threads)|\b(?:exec|eval|import|Function)\s*\(/,
    );
  });

  it("keeps full release pin CI and its three-file landing boundary", () => {
    const job = parse(workflow("ci")).jobs["overlay-pin"];
    const step = job.steps.find((s: { run?: string }) =>
      s.run?.endsWith("check-hosted-contract.ts --pin"),
    );
    expect(step.if).toBe("${{ steps.ro.outputs.pin_only != 'true' }}");
    expect(step.env.BASE_PIN).toBe("${{ steps.synced.outputs.base_pin }}");
    expect(step["working-directory"]).toBe("private");
    const expected = ["PUBLIC_PIN", "SYNCED_FROM", "pnpm-lock.yaml"];
    expect(DIRECT_FILES).toEqual(expected);
    expect(PIN_FILES).toEqual(expected);
    const stageSteps = parse(workflow("pin-bump")).jobs.stage.steps;
    const commitIdx = stageSteps.findIndex(
      (s: { id?: string }) => s.id === "commit",
    );
    expect(commitIdx).toBeGreaterThan(-1);
    const commitStep = stageSteps[commitIdx];
    expect(commitStep.run).toBe(
      'node --experimental-strip-types scripts/ci/pin-bump.ts commit --repo "$REPO" --base "$BASE" --tag "$TAG" >> "$GITHUB_OUTPUT"',
    );
    expect(commitStep.env).toMatchObject({
      REPO: "${{ github.repository }}",
      BASE: "${{ steps.base.outputs.commit }}",
      TAG: "${{ steps.plan.outputs.tag }}",
    });
    const stageIdx = stageSteps.findIndex(
      (s: { name?: string }) => s.name === "Stage the pin for CI",
    );
    expect(stageIdx).toBeGreaterThan(commitIdx);
    expect(stageSteps[stageIdx].env.COMMIT).toBe(
      "${{ steps.commit.outputs.commit }}",
    );
  });
});
