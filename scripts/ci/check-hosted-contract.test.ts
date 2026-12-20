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

  it("accepts only the reviewed interactive agent profile GET and its exact gate", () => {
    const route = "GET /api/v1/artifacts/:id/agent-profile";
    const view = { auth: "artifact", action: "view" } as const;
    const rule = {
      ...view,
      interactive: true,
      runtimeFlags: ["artifacts.viewer_presence"],
    } satisfies HostedContract["routes"][string];
    const next = fresh();
    next.routes[route] = rule;
    expect(report(bootstrap, next).ok).toBe(true);
    expect(report(next, bootstrap).ok).toBe(false);

    for (const other of [
      view, // Even though plain view is already a known scoped gate.
      { ...view, interactive: true },
      { ...view, runtimeFlags: rule.runtimeFlags },
      { ...rule, runtimeFlags: ["artifacts.agent_actions"] },
      { ...rule, action: "publish" },
      { ...rule, guestAction: "view" },
      { ...rule, readOnlyToken: true },
      { auth: "public" },
    ] satisfies HostedContract["routes"][string][]) {
      const changed = fresh();
      changed.routes[route] = other;
      expect(report(bootstrap, changed).ok, JSON.stringify(other)).toBe(false);
      expect(report(next, changed).ok).toBe(false);
    }

    for (const key of [route.replace("GET", "POST"), `${route}s`]) {
      const other = fresh();
      other.routes[key] = rule;
      expect(report(bootstrap, other).ok, key).toBe(false);
    }
  });

  it("accepts only the reviewed interactive bus agent profile GET and its exact gate", () => {
    const route = "GET /api/v1/bus/agent-profile";
    const connect = { auth: "org", action: "mcp.connect" } as const;
    const rule = {
      ...connect,
      interactive: true,
      runtimeFlags: ["agents.consolidated_view"],
    } satisfies HostedContract["routes"][string];
    const next = fresh();
    next.routes[route] = rule;
    expect(report(bootstrap, next).ok).toBe(true);
    expect(report(next, bootstrap).ok).toBe(false);

    for (const other of [
      connect, // Even though plain mcp.connect is already a known scoped gate.
      { ...connect, interactive: true },
      // Unfixed v0.536.0 export omitted INTERACTIVE_ROUTES; must still require review.
      { ...connect, runtimeFlags: rule.runtimeFlags },
      { ...rule, runtimeFlags: ["artifacts.viewer_presence"] },
      { ...rule, action: "github.read" },
      { ...rule, readOnlyToken: true },
      { auth: "public" },
    ] satisfies HostedContract["routes"][string][]) {
      const changed = fresh();
      changed.routes[route] = other;
      expect(report(bootstrap, changed).ok, JSON.stringify(other)).toBe(false);
      expect(report(next, changed).ok).toBe(false);
    }

    for (const key of [route.replace("GET", "POST"), `${route}s`]) {
      const other = fresh();
      other.routes[key] = rule;
      expect(report(bootstrap, other).ok, key).toBe(false);
    }
  });

  it("accepts only the reviewed v0.544.0 hosted AI and AI-credit routes with their exact gates", () => {
    const cases = [
      [
        "GET /api/v1/billing/ai-credits",
        {
          auth: "org",
          action: "billing.manage",
          interactive: true,
          runtimeFlags: ["agents.hosted_ai"],
        },
        [
          { auth: "org", action: "billing.manage" },
          { auth: "org", action: "billing.manage", interactive: true },
          {
            auth: "org",
            action: "billing.manage",
            runtimeFlags: ["agents.hosted_ai"],
          },
          {
            auth: "org",
            action: "billing.manage",
            interactive: true,
            runtimeFlags: ["docs.enabled"],
          },
          {
            auth: "org",
            action: "billing.manage",
            interactive: true,
            runtimeFlags: ["agents.hosted_ai"],
            readOnlyToken: true,
          },
        ],
      ],
      [
        "POST /api/v1/billing/ai-credits/checkout",
        {
          auth: "org",
          action: "billing.manage",
          interactive: true,
          runtimeFlags: ["agents.hosted_ai"],
        },
        [
          { auth: "org", action: "billing.manage" },
          {
            auth: "org",
            action: "billing.manage",
            runtimeFlags: ["agents.hosted_ai"],
          },
          { auth: "org", action: "billing.manage", interactive: true },
        ],
      ],
      [
        "POST /api/v1/billing/ai-credits/sync",
        {
          auth: "org",
          action: "billing.manage",
          interactive: true,
          runtimeFlags: ["agents.hosted_ai"],
        },
        [
          { auth: "org", action: "billing.manage" },
          {
            auth: "org",
            action: "billing.manage",
            runtimeFlags: ["agents.hosted_ai"],
          },
        ],
      ],
      [
        "PATCH /api/v1/billing/ai-credits/auto-reload",
        {
          auth: "org",
          action: "billing.manage",
          interactive: true,
          runtimeFlags: ["agents.hosted_ai"],
        },
        [
          { auth: "org", action: "billing.manage" },
          {
            auth: "org",
            action: "billing.manage",
            runtimeFlags: ["agents.hosted_ai"],
          },
        ],
      ],
      [
        "POST /api/v1/ai/draft",
        {
          auth: "org",
          action: "artifact.create",
          runtimeFlags: ["agents.hosted_ai"],
        },
        [
          { auth: "org", action: "artifact.create" },
          {
            auth: "org",
            action: "artifact.create",
            runtimeFlags: ["docs.enabled"],
          },
          {
            auth: "org",
            action: "artifact.create",
            runtimeFlags: ["agents.hosted_ai"],
            readOnlyToken: true,
          },
          { auth: "public" },
        ],
      ],
      [
        "POST /api/v1/artifacts/:id/ai/ask",
        {
          auth: "artifact",
          action: "comments.write",
          signedIn: true,
          runtimeFlags: ["agents.hosted_ai"],
        },
        [
          { auth: "artifact", action: "comments.write", signedIn: true },
          {
            auth: "artifact",
            action: "comments.write",
            runtimeFlags: ["agents.hosted_ai"],
          },
          {
            auth: "artifact",
            action: "comments.write",
            signedIn: true,
            runtimeFlags: ["docs.enabled"],
          },
          {
            auth: "artifact",
            action: "comments.write",
            signedIn: true,
            runtimeFlags: ["agents.hosted_ai"],
            readOnlyToken: true,
          },
        ],
      ],
    ] as const satisfies readonly [
      string,
      HostedContract["routes"][string],
      readonly HostedContract["routes"][string][],
    ][];

    for (const [route, rule, rejected] of cases) {
      const next = fresh();
      next.routes[route] = rule;
      expect(report(bootstrap, next).ok, route).toBe(true);
      expect(report(next, bootstrap).ok, route).toBe(false);

      for (const other of rejected) {
        const changed = fresh();
        changed.routes[route] = other;
        expect(
          report(bootstrap, changed).ok,
          `${route}: ${JSON.stringify(other)}`,
        ).toBe(false);
        expect(report(next, changed).ok, route).toBe(false);
      }

      const typo = `${route}/extra`;
      const other = fresh();
      other.routes[typo] = rule;
      expect(report(bootstrap, other).ok, typo).toBe(false);
    }
  });

  const connector = {
    auth: "org",
    action: "mcp.connect",
    interactive: true,
    runtimeFlags: ["ai.connectors"],
  } satisfies HostedContract["routes"][string];
  const reviewedRoutes: HostedContract["routes"] = {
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

  for (const [route, rule] of Object.entries(reviewedRoutes)) {
    it(`requires the exact reviewed gate for ${route}`, () => {
      const next = fresh();
      next.routes[route] = rule;
      expect(report(bootstrap, next).ok).toBe(true);
      expect(report(next, bootstrap).ok).toBe(false);

      const moved = fresh();
      moved.routes[`${route}/extra`] = rule;
      expect(report(bootstrap, moved).ok).toBe(false);

      const unflagged = { ...rule };
      delete unflagged.runtimeFlags;
      const noSession = { ...rule };
      delete noSession.interactive;
      if (noSession.auth === "artifact") delete noSession.signedIn;
      const rejected: HostedContract["routes"][string][] = [
        unflagged,
        noSession,
        { ...rule, runtimeFlags: ["docs.enabled"] },
        { ...rule, readOnlyToken: true },
        Object.assign({}, rule, { action: "artifact.create" }),
        Object.assign({}, rule, {
          auth: rule.auth === "org" ? "artifact" : "org",
        }),
        rule.auth === "org"
          ? Object.assign({}, rule, { signedIn: true })
          : { ...rule, interactive: true },
        rule.auth === "org"
          ? { auth: "org", action: "mcp.connect" }
          : { auth: "artifact", action: "view" },
      ];
      for (const other of rejected) {
        const changed = fresh();
        changed.routes[route] = other;
        const label = JSON.stringify(changed.routes[route]);
        expect(report(bootstrap, changed).ok, label).toBe(false);
        expect(report(next, changed).ok, label).toBe(false);
      }
    });
  }

  it("allows the reviewed routes with an unbound v7 AssistantAgent only", () => {
    const next = fresh();
    Object.assign(next.routes, reviewedRoutes);
    next.durableObjects.AssistantAgent = { tag: "v7", storage: "sqlite" };
    expect(report(bootstrap, next).ok).toBe(true);
    next.bindings.ASSISTANT_AGENT = {
      type: "durable_object_namespace",
      className: "AssistantAgent",
    };
    const bound = report(bootstrap, next);
    expect(bound.ok).toBe(false);
    expect(bound.text).toContain("review add bindings ASSISTANT_AGENT");
    expect(bound.text).toContain("review add durableObjects AssistantAgent");
  });

  it("limits the cloud review of ask_follows to that one addition", () => {
    const file = "0119_ask_follows.sql";
    const next = fresh();
    next.migrations[file] = "unmarked";
    expect(report(bootstrap, next).ok).toBe(true);
    expect(report(next, bootstrap).ok).toBe(false);
    const changed = structuredClone(next);
    changed.migrations[file] = "additive-reviewed";
    expect(report(next, changed).ok).toBe(false);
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
        c.routes["POST /new"] = { auth: "user", interactive: true };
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

  it("allows the unbound StreamHub bridge and holds activation for review", () => {
    const bridge = fresh();
    delete bridge.bindings.STREAM_HUB;
    const before = parseHostedContract(JSON.stringify(bridge));
    delete before.durableObjects.StreamHub;
    expect(report(before, bridge).ok).toBe(true);
    expect(report(before, bootstrap).ok).toBe(false);
    expect(report(bridge, bootstrap).text).toContain(
      "review add bindings STREAM_HUB",
    );
  });

  it("requires a fresh step for new classes even while unbound", () => {
    const added = fresh();
    added.durableObjects.Next = { tag: "v6", storage: "sqlite" };
    const reused = report(bootstrap, added);
    expect(reused.ok).toBe(false);
    expect(reused.text).toContain("fresh migration tag");
    added.durableObjects.Next.tag = "v7";
    added.durableObjects.Other = { tag: "v7", storage: "kv" };
    expect(report(bootstrap, added).ok).toBe(true);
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
    expect(job.steps).toHaveLength(4);
    const [checkout, node, install, reader] = job.steps;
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
    expect(
      workflow("pin-bump")
        .match(/for f in (PUBLIC_PIN [^;]+); do/)?.[1]
        .split(/\s+/),
    ).toEqual(expected);
  });
});
