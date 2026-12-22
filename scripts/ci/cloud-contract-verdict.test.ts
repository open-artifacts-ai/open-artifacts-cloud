import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bootstrap,
  CONTRACT_PATH,
  ROOT,
} from "../../packages/provision/contract/read.ts";
import {
  type HostedContract,
  parseHostedContract,
} from "../../packages/provision/contract/schema.ts";
import {
  type ContractVerdict,
  errorVerdict,
  evaluateVerdict,
  POLICY_FILES,
  parsePinnedVersion,
  parseVerdict,
  policyRevision,
  resolveVerdict,
  serializeVerdict,
  VERDICT_MAX_BYTES,
  VERDICT_MAX_REASONS,
  type VerdictSubject,
} from "../../packages/provision/contract/verdict.ts";
import { check, readVerdict } from "./check-hosted-contract.ts";

const subject: VerdictSubject = {
  publicCommitSha: "a".repeat(40),
  contractBlobSha: "b".repeat(40),
  cloudPolicyRevision: `sha256:${"c".repeat(64)}`,
  pinnedVersion: { tag: "v0.574.0", sha: "d".repeat(40) },
};
// The frozen first export predates the flag table. Declare every flag it uses.
const flags = [bootstrap.routes, bootstrap.contentRoutes, bootstrap.tools]
  .flatMap((table) => Object.values(table))
  .flatMap((rule) => rule.runtimeFlags ?? []);
const base = parseHostedContract(
  JSON.stringify({
    ...bootstrap,
    runtimeFlags: Object.fromEntries(
      ["demo.off", ...flags].map((flag) => [
        flag,
        { defaultEnabled: false, tier: "internal" },
      ]),
    ),
  }),
);
const ROUTE = "POST /api/v1/design";
// An edit goes back through the trusted schema, as a fetched blob does.
function edit(change: (c: HostedContract) => void): HostedContract {
  const next = structuredClone(base);
  change(next);
  return parseHostedContract(JSON.stringify(next));
}
const evaluate = (next: HostedContract, sqlTreeChanged = false) =>
  evaluateVerdict(subject, base, next, sqlTreeChanged);
const status = (verdict: ContractVerdict, expected = subject) =>
  resolveVerdict(serializeVerdict(verdict), expected);

const temp: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "cloud-verdict-"));
  temp.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of temp.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("verdict evaluation", () => {
  it("clears a compatible change bound to all four inputs, byte for byte", () => {
    const next = edit((c) => {
      c.routes["POST /api/v1/design/copy"] = structuredClone(c.routes[ROUTE]);
    });
    const verdict = evaluate(next);
    expect(verdict).toEqual({
      schemaVersion: 1,
      ...subject,
      verdict: "pass",
      needsFullPinEvidence: false,
      changeCount: 1,
      reviewCount: 0,
      reasons: [],
      omittedReasons: 0,
    });
    expect(status(verdict)).toEqual({ status: "clear", stale: [] });
    expect(serializeVerdict(evaluate(next))).toBe(serializeVerdict(verdict));
    expect(parseVerdict(serializeVerdict(verdict))).toEqual(verdict);
  });

  it.each<
    [string, (c: HostedContract) => void, "add" | "change", string, string]
  >([
    [
      "an edited route",
      (c) => {
        c.routes[ROUTE] = { auth: "public" };
      },
      "change",
      "routes",
      ROUTE,
    ],
    [
      "an unknown action",
      (c) => {
        c.routes["POST /api/v1/new"] = { auth: "org", action: "brand.new" };
      },
      "add",
      "routes",
      "POST /api/v1/new",
    ],
    [
      "a default-off flag turned on",
      (c) => {
        if (c.runtimeFlags) c.runtimeFlags["demo.off"].defaultEnabled = true;
      },
      "change",
      "runtimeFlags",
      "demo.off",
    ],
  ])("holds %s for review", (_name, change, kind, table, key) => {
    const verdict = evaluate(edit(change));
    expect(verdict).toMatchObject({
      verdict: "review_required",
      needsFullPinEvidence: false,
      reviewCount: 1,
      reasons: [{ code: "change_needs_review", table, kind, key }],
    });
    expect(status(verdict).status).toBe("review_required");
  });

  it("never clears SQL from its class in the contract alone", () => {
    const key = "1000_later.sql";
    const additive = evaluate(
      edit((c) => {
        c.migrations[key] = "additive-verified";
      }),
      true,
    );
    expect(additive).toMatchObject({
      verdict: "pass",
      needsFullPinEvidence: true,
      reasons: [
        { code: "sql_tree_changed" },
        { code: "change_needs_full_pin", table: "migrations", key },
      ],
    });
    expect(status(additive).status).toBe("needs_full_pin_evidence");

    const destructive = evaluate(
      edit((c) => {
        c.migrations[key] = "non-additive";
      }),
    );
    expect(destructive).toMatchObject({
      verdict: "review_required",
      needsFullPinEvidence: true,
    });
    expect(status(destructive).status).toBe("review_required");
  });

  it("asks for pin evidence when SQL bytes move under an unchanged contract", () => {
    const verdict = evaluate(base, true);
    expect(verdict).toMatchObject({
      verdict: "pass",
      needsFullPinEvidence: true,
      changeCount: 0,
      reasons: [{ code: "sql_tree_changed" }],
    });
    expect(status(verdict).status).toBe("needs_full_pin_evidence");
  });

  it("clears fresh unbound DO classes and wired DO binding pairs, while holding unwired or reserved binding names for review", () => {
    // Fresh unbound DO class stays compatible without shared/redline binding wiring.
    const unboundFuture = edit((c) => {
      c.durableObjects.Future = { tag: "v7", storage: "sqlite" };
    });
    const unboundVerdict = evaluate(unboundFuture);
    expect(unboundVerdict).toMatchObject({
      verdict: "pass",
      needsFullPinEvidence: false,
      changeCount: 1,
      reviewCount: 0,
    });
    expect(status(unboundVerdict).status).toBe("clear");

    // Wired pair added in the same release clears cleanly.
    const wiredSame = edit((c) => {
      c.durableObjects.AssistantAgent = { tag: "v7", storage: "sqlite" };
      c.bindings.ASSISTANT_AGENT = {
        type: "durable_object_namespace",
        className: "AssistantAgent",
      };
    });
    const wiredSameVerdict = evaluate(wiredSame);
    expect(wiredSameVerdict).toMatchObject({
      verdict: "pass",
      needsFullPinEvidence: false,
      changeCount: 2,
      reviewCount: 0,
    });
    expect(status(wiredSameVerdict).status).toBe("clear");

    // Wired pair activating a previously unbound class in a later release clears cleanly.
    const unboundWired = edit((c) => {
      c.durableObjects.AssistantAgent = { tag: "v7", storage: "sqlite" };
    });
    const wiredLaterVerdict = evaluateVerdict(
      subject,
      unboundWired,
      wiredSame,
      false,
    );
    expect(wiredLaterVerdict).toMatchObject({
      verdict: "pass",
      needsFullPinEvidence: false,
      changeCount: 1,
      reviewCount: 0,
    });
    expect(status(wiredLaterVerdict).status).toBe("clear");

    // Tag reuse stays blocked even for a wired pair.
    const reused = evaluate(
      edit((c) => {
        c.durableObjects.AssistantAgent = { tag: "v6", storage: "sqlite" };
        c.bindings.ASSISTANT_AGENT = {
          type: "durable_object_namespace",
          className: "AssistantAgent",
        };
      }),
    );
    expect(reused).toMatchObject({
      verdict: "review_required",
      reviewCount: 2,
    });
    expect(status(reused).status).toBe("review_required");

    // Missing/unwired pair stays review-required both on same-release intro and later activation.
    const unwiredBound = edit((c) => {
      c.durableObjects.Future = { tag: "v7", storage: "sqlite" };
      c.bindings.FUTURE_NS = {
        type: "durable_object_namespace",
        className: "Future",
      };
    });
    const unwiredSameVerdict = evaluate(unwiredBound);
    expect(unwiredSameVerdict).toMatchObject({
      verdict: "review_required",
      needsFullPinEvidence: false,
      changeCount: 2,
      reviewCount: 1,
      reasons: [
        {
          code: "change_needs_review",
          table: "bindings",
          kind: "add",
          key: "FUTURE_NS",
        },
      ],
    });
    expect(status(unwiredSameVerdict).status).toBe("review_required");

    const unwiredLaterVerdict = evaluateVerdict(
      subject,
      unboundFuture,
      unwiredBound,
      false,
    );
    expect(unwiredLaterVerdict).toMatchObject({
      verdict: "review_required",
      needsFullPinEvidence: false,
      changeCount: 1,
      reviewCount: 1,
      reasons: [
        {
          code: "change_needs_review",
          table: "bindings",
          kind: "add",
          key: "FUTURE_NS",
        },
      ],
    });
    expect(status(unwiredLaterVerdict).status).toBe("review_required");

    // Hosted-only, reserved, and production-forbidden binding names fail closed.
    for (const reserved of [
      "INSTALL_ID",
      "SESSION_SECRET",
      "DOCS_PREVIEW",
      "WORKSPACE_DB",
      "TENANT_CONFIG",
      "TEST_DOMAIN",
      "MY_HOOK_DO",
    ]) {
      const verdict = evaluate(
        edit((c) => {
          c.durableObjects.Future = { tag: "v7", storage: "sqlite" };
          c.bindings[reserved] = {
            type: "durable_object_namespace",
            className: "Future",
          };
        }),
      );
      expect(verdict, reserved).toMatchObject({
        verdict: "review_required",
        needsFullPinEvidence: false,
        changeCount: 2,
        reviewCount: 1,
        reasons: [
          {
            code: "change_needs_review",
            table: "bindings",
            kind: "add",
            key: reserved,
          },
        ],
      });
      expect(status(verdict).status, reserved).toBe("review_required");
    }
  });

  it("asks for pin evidence on a dropped class or a moved upgrade floor", () => {
    for (const change of [
      (c: HostedContract) => {
        delete c.bindings.STREAM_HUB;
        delete c.durableObjects.StreamHub;
      },
      (c: HostedContract) => {
        c.upgrade.minimumFrom = "0.0.0";
      },
    ])
      expect(evaluate(edit(change))).toMatchObject({
        verdict: "review_required",
        needsFullPinEvidence: true,
      });
  });
});

describe("verdict resolution", () => {
  const good = serializeVerdict(evaluate(base));

  it.each<[keyof VerdictSubject, Partial<VerdictSubject>]>([
    ["publicCommitSha", { publicCommitSha: "e".repeat(40) }],
    ["contractBlobSha", { contractBlobSha: "e".repeat(40) }],
    [
      "cloudPolicyRevision",
      { cloudPolicyRevision: `sha256:${"e".repeat(64)}` },
    ],
    [
      "pinnedVersion",
      { pinnedVersion: { ...subject.pinnedVersion, sha: "e".repeat(40) } },
    ],
    [
      "pinnedVersion",
      { pinnedVersion: { ...subject.pinnedVersion, tag: "v0.575.0" } },
    ],
  ])("treats a verdict with another %s as stale", (field, moved) => {
    expect(resolveVerdict(good, subject).status).toBe("clear");
    expect(resolveVerdict(good, { ...subject, ...moved })).toEqual({
      status: "stale",
      stale: [field],
    });
  });

  it("reports missing results apart from malformed ones", () => {
    for (const none of [undefined, null, "", " \n"])
      expect(resolveVerdict(none, subject).status).toBe("missing");
    const v = JSON.parse(good);
    const malformed = [
      "{",
      "null",
      "[]",
      good.slice(0, -1),
      ...[
        { ...v, schemaVersion: 2 },
        { ...v, extra: true },
        { ...v, verdict: "ok" },
        { ...v, publicCommitSha: "main" },
        { ...v, contractBlobSha: null },
        { ...v, cloudPolicyRevision: "a".repeat(40) },
        { ...v, needsFullPinEvidence: undefined },
        { ...v, changeCount: -1 },
        // A pass that contradicts its own counts or reasons.
        { ...v, changeCount: 1, reviewCount: 1 },
        { ...v, needsFullPinEvidence: true },
        { ...v, reasons: [{ code: "sql_tree_changed" }] },
        { ...v, reasons: [{ code: "contract_invalid" }] },
        {
          ...v,
          reasons: [
            {
              code: "change_needs_full_pin",
              table: "migrations",
              kind: "add",
              key: "::error::x",
            },
          ],
          needsFullPinEvidence: true,
        },
      ].map((value) => JSON.stringify(value)),
      // JSON.parse keeps the last duplicate. The canonical form has one.
      good.replace("{", '{"verdict":"error",'),
      `${good}${" ".repeat(VERDICT_MAX_BYTES)}`,
    ];
    for (const json of malformed)
      expect(resolveVerdict(json, subject), json.slice(0, 200)).toEqual({
        status: "malformed",
        stale: [],
      });
  });

  it("keeps an error an error, with or without a verified blob", () => {
    const { contractBlobSha, ...unread } = subject;
    const missing = errorVerdict(unread, "contract_unreadable");
    expect(missing).toMatchObject({
      contractBlobSha: null,
      needsFullPinEvidence: true,
    });
    expect(status(missing).status).toBe("error");
    const invalid = errorVerdict(unread, "contract_invalid", contractBlobSha);
    expect(status(invalid).status).toBe("error");
    expect(
      status(missing, { ...subject, publicCommitSha: "e".repeat(40) }),
    ).toEqual({ status: "stale", stale: ["publicCommitSha"] });
  });
});

describe("policy revision", () => {
  it("expires an older verdict when any policy file changes, and only then", () => {
    const root = tempDir();
    for (const file of POLICY_FILES) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      cpSync(join(ROOT, file), join(root, file));
    }
    const before = policyRevision(root);
    expect(before).toBe(policyRevision());
    const old = serializeVerdict(
      evaluateVerdict(
        { ...subject, cloudPolicyRevision: before },
        base,
        base,
        false,
      ),
    );
    writeFileSync(join(root, "README.md"), "unrelated");
    expect(policyRevision(root)).toBe(before);
    for (const file of POLICY_FILES) {
      const bytes = readFileSync(join(root, file));
      writeFileSync(join(root, file), Buffer.concat([bytes, Buffer.from(" ")]));
      const cloudPolicyRevision = policyRevision(root);
      expect(
        resolveVerdict(old, { ...subject, cloudPolicyRevision }),
        file,
      ).toEqual({ status: "stale", stale: ["cloudPolicyRevision"] });
      writeFileSync(join(root, file), bytes);
    }
    expect(policyRevision(root)).toBe(before);
  });

  it("covers every local file the reader loads", () => {
    const covered = new Set<string>(POLICY_FILES);
    const queue: string[] = ["scripts/ci/check-hosted-contract.ts"];
    const seen = new Set<string>();
    for (let file = queue.pop(); file; file = queue.pop()) {
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(join(ROOT, file), "utf8");
      for (const [, path] of source.matchAll(/from "(\.[^"]+)"/g))
        queue.push(relative(ROOT, join(ROOT, dirname(file), path)));
    }
    expect(seen.size).toBe(5);
    expect([...seen].filter((file) => !covered.has(file))).toEqual([]);
  });
});

describe("bounds and leakage", () => {
  it("caps reasons and bytes on the longest identifiers the schema allows", () => {
    const routes: HostedContract["routes"] = {};
    for (let i = 0; i < 300; i++)
      routes[`POST /@team/::error::/${i}/${"x".repeat(450)}`] = {
        auth: "org",
        action: "privateValue",
      };
    const verdict = evaluate(
      edit((c) => {
        Object.assign(c.routes, routes);
        c.migrations["1000_later.sql"] = "non-additive";
      }),
      true,
    );
    const json = serializeVerdict(verdict);
    expect(verdict.reasons).toHaveLength(VERDICT_MAX_REASONS);
    // 1 SQL tree, 301 reviews and 1 migration, less the 20 kept.
    expect(verdict.omittedReasons).toBe(283);
    expect(verdict.reviewCount).toBe(301);
    expect(Buffer.byteLength(json)).toBeLessThan(VERDICT_MAX_BYTES);
    expect(json).not.toMatch(/::|@team|privateValue|\n/);
    expect(resolveVerdict(json, subject).status).toBe("review_required");
  });
});

describe("trusted verdict reader", () => {
  const api = "https://api.github.com";
  const head = subject.publicCommitSha;
  const pin = subject.pinnedVersion;
  const oid = (body: Buffer) =>
    createHash("sha1")
      .update(`blob ${body.length}\0`)
      .update(body)
      .digest("hex");
  const blob = (contract: unknown) => Buffer.from(JSON.stringify(contract));
  type Commit = { body?: Buffer; sql?: string; type?: string };

  // Serves only tree entries and raw contract blobs. Anything else throws.
  function github(commits: Record<string, Commit>) {
    return vi.fn<typeof fetch>(async (url, init) => {
      if (url === `${api}/graphql`) {
        const { query, variables } = JSON.parse(String(init?.body));
        const {
          body,
          sql = "1".repeat(40),
          type = "tree",
        } = commits[variables.sha];
        const path = query.match(/file\(path:"([^"]+)"\)/)?.[1];
        const file =
          path === "apps/server/migrations"
            ? { path, type, mode: 0o040000, size: 0, oid: sql }
            : path === CONTRACT_PATH && body
              ? {
                  path,
                  type: "blob",
                  mode: 0o100644,
                  size: body.length,
                  oid: oid(body),
                }
              : null;
        return Response.json({
          data: { repository: { object: { oid: variables.sha, file } } },
        });
      }
      const found = Object.values(commits).find(
        ({ body }) =>
          body &&
          url ===
            `${api}/repos/open-artifacts-ai/open-artifacts/git/blobs/${oid(body)}`,
      );
      if (!found?.body) throw new Error(`Unexpected request ${url}`);
      return new Response(new Uint8Array(found.body));
    });
  }
  function pinned() {
    const root = tempDir();
    writeFileSync(
      join(root, "PUBLIC_PIN"),
      `# comment\ntag=${pin.tag}\nsha=${pin.sha}\n`,
    );
    return root;
  }
  const baseBody = blob(base);

  it("binds the exact commit, blob, running policy and pin", async () => {
    const get = github({
      [pin.sha]: { body: baseBody },
      [head]: { body: baseBody },
    });
    const verdict = await readVerdict(head, get, pinned());
    expect(verdict).toMatchObject({
      publicCommitSha: head,
      contractBlobSha: oid(baseBody),
      cloudPolicyRevision: policyRevision(),
      pinnedVersion: pin,
      verdict: "pass",
      needsFullPinEvidence: false,
    });
    for (const [, init] of get.mock.calls) {
      expect(init?.redirect).toBe("error");
      expect(String(init?.body)).not.toMatch(/mutation|text|patch/i);
    }
  });

  it("sees an edited migration that the contract does not mention", async () => {
    const get = github({
      [pin.sha]: { body: baseBody },
      [head]: { body: baseBody, sql: "2".repeat(40) },
    });
    expect(await readVerdict(head, get, pinned())).toMatchObject({
      verdict: "pass",
      needsFullPinEvidence: true,
      reasons: [{ code: "sql_tree_changed" }],
    });
  });

  it("returns a bound error for unreadable or invalid input", async () => {
    const pinCommit = { [pin.sha]: { body: baseBody } };
    const invalid = blob({ ...base, extra: 1 });
    const binary = Buffer.from([0xff, 0xfe]);
    for (const [commits, code, blobSha] of [
      [{ [pin.sha]: {}, [head]: { body: baseBody } }, "baseline_unreadable"],
      [{ ...pinCommit, [head]: {} }, "contract_unreadable"],
      [
        { ...pinCommit, [head]: { body: baseBody, type: "blob" } },
        "contract_unreadable",
      ],
      [
        { ...pinCommit, [head]: { body: invalid } },
        "contract_invalid",
        oid(invalid),
      ],
      [
        { ...pinCommit, [head]: { body: binary } },
        "contract_invalid",
        oid(binary),
      ],
    ] as [Record<string, Commit>, string, string?][])
      expect(await readVerdict(head, github(commits), pinned())).toMatchObject({
        publicCommitSha: head,
        contractBlobSha: blobSha ?? null,
        verdict: "error",
        needsFullPinEvidence: true,
        reasons: [{ code }],
      });
  });

  it("prints one JSON line without tokens, PR values or API errors", async () => {
    const token = "ghs_DO_NOT_PRINT";
    vi.stubEnv("GH_TOKEN", token);
    vi.stubEnv("PUBLIC_SHA", head);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const good = github({
      [pin.sha]: { body: baseBody },
      [head]: { body: baseBody },
    });
    const hostile = github({
      [pin.sha]: { body: baseBody },
      [head]: { body: blob({ ...base, "::error::DO_NOT_PRINT": "x" }) },
    });
    const failing = vi.fn<typeof fetch>(async () => {
      throw new Error("DO_NOT_PRINT");
    });
    const root = pinned();
    expect(await check("--verdict", good, root)).toBe(true);
    expect(good.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: `Bearer ${token}`,
    });
    expect(await check("--verdict", hostile, root)).toBe(false);
    expect(await check("--verdict", failing, root)).toBe(false);
    expect(error).not.toHaveBeenCalled();
    expect(log.mock.calls.map(([line]) => parseVerdict(line).verdict)).toEqual([
      "pass",
      "error",
      "error",
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("DO_NOT_PRINT");
  });

  it("refuses to run without an exact commit and one exact pin", async () => {
    const get = github({});
    for (const sha of [undefined, "", "main", `${head}\n`, head.slice(1)])
      await expect(readVerdict(sha, get, pinned())).rejects.toThrow();
    for (const text of [
      `sha=${pin.sha}\n`,
      `tag=${pin.tag}\n`,
      `tag=latest\nsha=${pin.sha}\n`,
      `tag=${pin.tag}\nsha=${pin.sha}\nsha=${pin.sha}\n`,
    ])
      expect(() => parsePinnedVersion(text)).toThrow();
    expect(get).not.toHaveBeenCalled();
  });
});
