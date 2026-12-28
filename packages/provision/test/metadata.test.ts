import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pinnedContract } from "../contract/read.ts";
import {
  applyBrokerAuthProviders,
  assertNoHookBindings,
  type Binding,
  BROKER_APPLE_CLIENT_ID,
  BROKER_GITHUB_CLIENT_ID,
  BROKER_MICROSOFT_CLIENT_ID,
  BROKER_SIGNIN_PROVIDERS,
  buildBundle,
  epochBumpSql,
  googleNewlyEnabled,
  HOSTED_ADDED,
  type InstallMetaInput,
  KNOWN_SECRETS,
  names,
  parseBrokerAuthProviders,
  parseTemplate,
  type ResourceMetaInput,
  resolveBrokerSignInProviders,
  scriptSubdomainSettings,
  TEMPLATE_BINDINGS_EXCLUDED,
  type Template,
  userWorkerMetadata,
} from "../src/index.js";
import { loadTemplate } from "../src/internal/template.js";
import {
  durableObjectIntroductions,
  newlyBoundDoClasses,
} from "../src/metadata.js";
import {
  type BindingsManifest,
  expectReleaseBindings,
  HOSTED_RELEASE_BINDING_TYPES,
  manifest,
  testOnlyNames,
} from "./binding-manifest.js";
import { scheduleFields } from "./schedule-fields.js";

const TEMPLATE_PATH = new URL(
  "../../../apps/server/wrangler.template.jsonc",
  import.meta.url,
);
const tpl = parseTemplate(await readFile(TEMPLATE_PATH, "utf8"));

// Explicit binding-name allowlist for section-level exclusions (e.g. cloud#744).
// A brand-new binding in `ai` or `vectorize` must NEVER silently inherit an
// existing section exclusion; it fails the audit until explicitly reviewed here.
const EXCLUDED_SECTION_BINDINGS: Readonly<Record<string, ReadonlySet<string>>> =
  {
    ai: new Set(["AI"]),
    vectorize: new Set(["RECALL_INDEX"]),
  };

function auditTemplateBindings(opts: {
  have: ReadonlySet<string>;
  want: readonly string[];
  manifest: BindingsManifest;
  excluded: Readonly<Record<string, string>>;
  excludedSectionBindings?: Readonly<Record<string, ReadonlySet<string>>>;
}): { unmapped: string[]; unclassified: string[]; missingIssue: string[] } {
  const unmapped: string[] = [];
  const unclassified: string[] = [];
  const missingIssue: string[] = [];
  for (const name of opts.want) {
    const entry = opts.manifest.bindings[name];
    if (!entry) {
      unclassified.push(name);
      continue;
    }
    if (
      entry.category === "optional_zero_cost" ||
      entry.category === "test_only"
    )
      continue;
    if (opts.have.has(name)) continue;
    if (entry.category === "required") {
      unmapped.push(`${name} (required)`);
      continue;
    }
    // optional_provisioned: must be explicitly excluded by binding name, or by
    // an allowlisted section+binding pair, with a tracking issue (#745).
    const sectionAllowed =
      opts.excludedSectionBindings?.[entry.section]?.has(name) ?? false;
    const reason =
      opts.excluded[name] ??
      (sectionAllowed ? opts.excluded[entry.section] : undefined);
    if (!reason) {
      unmapped.push(
        `${name} (optional_provisioned, section: ${entry.section})`,
      );
    } else if (!/#\d+/.test(reason)) {
      missingIssue.push(`${name}: ${reason}`);
    }
  }
  return { unmapped, unclassified, missingIssue };
}

const inst = (o: Partial<InstallMetaInput> = {}): InstallMetaInput => ({
  id: "iabcdefghjk2",
  appHost: "a.app.test",
  contentHost: "a.content.test",
  ownerEmail: "o@x.test",
  vars: {},
  testHooks: false,
  ...o,
});
const res = (o: Partial<ResourceMetaInput> = {}): ResourceMetaInput => ({
  d1Id: "11111111-2222-4333-8444-555555555555",
  kvId: "0123456789abcdef0123456789abcdef",
  version: "1.2.3",
  rlNs: 2_000_000,
  doMigrationTag: null,
  env: "staging",
  target: "account",
  mode: "create",
  assetsJwt: "jwt",
  mainModule: "index.js",
  secrets: { SESSION_SECRET: "s", CONTENT_SIGNING_KEY: "c" },
  template: tpl,
  ...o,
});
const text = (b: Binding[], name: string) =>
  b.find((x) => x.name === name && x.type === "plain_text")?.text;

// Recall by meaning (public #3857): the template's optional Workers AI and
// Vectorize bindings. Hosted excludes both (cloud #744, Leo's later call).
const RECALL = ["ai", "vectorize"];

describe("recall by meaning stays off on hosted (cloud #744)", () => {
  it("ai and vectorize are explicitly excluded, with the issue in the reason", () => {
    for (const k of RECALL) {
      expect(TEMPLATE_BINDINGS_EXCLUDED[k], k).toContain("cloud#744");
      expect(TEMPLATE_BINDINGS_EXCLUDED[k], k).toContain("keyword search");
    }
  });

  it("a template with the recall bindings uploads neither, and no ai or vectorize binding type", () => {
    const withRecall = {
      ...tpl,
      ai: { binding: "AI" },
      vectorize: [{ binding: "RECALL_INDEX", index_name: "{{RECALL_INDEX}}" }],
    };
    const m = userWorkerMetadata(inst(), res({ template: withRecall }));
    const names = m.bindings.map((b) => b.name);
    expect(names).not.toContain("AI");
    expect(names).not.toContain("RECALL_INDEX");
    for (const b of m.bindings)
      expect(["ai", "vectorize"], b.name).not.toContain(b.type);
  });
  it("the public contract allows hosted releases to omit both recall bindings", () => {
    for (const [name, section] of [
      ["AI", "ai"],
      ["RECALL_INDEX", "vectorize"],
    ] as const) {
      expect(manifest.bindings[name]).toMatchObject({
        category: "optional_provisioned",
        section,
      });
      expect(pinnedContract().data.bindings[name]).toEqual({ type: section });
    }
  });
});

describe("release binding expectations", () => {
  // Exercise the new limiter even when testing an older public pin.
  const declared = { RL_GITHUB_WEBHOOK: { type: "ratelimit" } };
  const secrets = [
    "SESSION_SECRET",
    "CONTENT_SIGNING_KEY",
    "DIRECTORY_TOKEN_KEY",
    "BYOK_ENCRYPTION_KEY",
    "INSTALL_OPTOUT_KEY",
  ];

  it("accepts a declared webhook limiter and correctly typed hosted bindings", () => {
    expectReleaseBindings(
      [
        { name: "RL_GITHUB_WEBHOOK", type: "ratelimit" },
        { name: "HOSTED", type: "plain_text" },
        ...secrets.map((name) => ({ name, type: "secret_text" })),
      ],
      declared,
    );
  });

  it("rejects empty uploads and inherited property names", () => {
    expect(() => expectReleaseBindings([], declared)).toThrow();
    expect(() =>
      expectReleaseBindings(
        [{ name: "constructor", type: "plain_text" }],
        declared,
      ),
    ).toThrow();
  });

  it.each([
    "plain_text",
    "secret_text",
    "kv_namespace",
    "d1",
    "r2_bucket",
    "service",
  ])("rejects mismatched %s bindings", (type) => {
    const wrong = ["RL_GITHUB_WEBHOOK"];
    if (type !== "plain_text") wrong.push("HOSTED");
    if (type !== "secret_text") wrong.push(...secrets);
    for (const name of wrong) {
      expect(
        () => expectReleaseBindings([{ name, type }], declared),
        name,
      ).toThrow();
    }
  });

  it("refuses a public declaration that reclassifies a hosted secret", () => {
    expect(() =>
      expectReleaseBindings([{ name: "SESSION_SECRET", type: "plain_text" }], {
        SESSION_SECRET: { type: "plain_text" },
      }),
    ).toThrow();
  });

  it.each([
    ["RL_HOOKS", "ratelimit"],
    ["TEST_HOOKS", "plain_text"],
    ["TEST_HOOK_KEY", "secret_text"],
    ["TEST_DOMAIN", "plain_text"],
  ])("rejects %s even if the template declares it", (name, type) => {
    expect(() =>
      expectReleaseBindings([{ name, type }], { [name]: { type } }),
    ).toThrow();
  });

  it.each([
    ["NEW_HOOK", "plain_text"],
    ["UNDECLARED_KEY", "secret_text"],
    ["RL_GITHUB_WEBHOOK", "ratelimit"],
  ])("rejects undeclared %s", (name, type) => {
    expect(() => expectReleaseBindings([{ name, type }], {})).toThrow();
  });
});

describe("userWorkerMetadata", () => {
  it("every required or optional_provisioned manifest binding is mapped or explicitly excluded; optional_zero_cost and test_only pass unmapped", () => {
    const m = userWorkerMetadata(inst(), res({ template: tpl }));
    const have = new Set(m.bindings.map((b) => b.name));
    const rawTpl = tpl as Template & {
      ai?: { binding: string };
      vectorize?: { binding: string }[];
    };
    const want = [
      ...(tpl.browser ? [tpl.browser.binding] : []),
      ...tpl.send_email.map((e: { name: string }) => e.name),
      ...(rawTpl.ai ? [rawTpl.ai.binding] : []),
      ...(rawTpl.vectorize?.map((e) => e.binding) ?? []),
      tpl.assets.binding,
      ...tpl.d1_databases.map((e: { binding: string }) => e.binding),
      ...tpl.r2_buckets.map((e: { binding: string }) => e.binding),
      ...tpl.kv_namespaces.map((e: { binding: string }) => e.binding),
      ...tpl.durable_objects.bindings.map((e: { name: string }) => e.name),
      ...tpl.ratelimits.map((e: { name: string }) => e.name),
      ...Object.keys(tpl.vars),
    ];
    const contract = pinnedContract().data;
    expect(want.sort()).toEqual(Object.keys(contract.bindings).sort());
    expect(manifest.version).toBe(1);
    for (const excludedBinding of [
      "CF_ACCOUNT_ID",
      "OAUTH_KV_ID",
      "ACCESS_TEAM_DOMAIN",
      "ACCESS_CLIENT_ID",
      "AI",
      "RECALL_INDEX",
    ]) {
      expect(
        manifest.bindings[excludedBinding],
        `${excludedBinding} must be classified in bindings.manifest.json`,
      ).toBeDefined();
    }
    const audit = auditTemplateBindings({
      have,
      want: Object.keys(contract.bindings),
      manifest,
      excluded: TEMPLATE_BINDINGS_EXCLUDED,
      excludedSectionBindings: EXCLUDED_SECTION_BINDINGS,
    });
    expect(
      audit.unmapped,
      "unmapped required/optional_provisioned bindings",
    ).toEqual([]);
    expect(
      audit.unclassified,
      "template bindings missing from bindings.manifest.json",
    ).toEqual([]);
    expect(
      audit.missingIssue,
      "excluded optional_provisioned bindings must cite a tracking issue",
    ).toEqual([]);

    expectReleaseBindings(m.bindings);
    for (const n of Object.keys(TEMPLATE_BINDINGS_EXCLUDED)) {
      expect(have.has(n), `${n} must not be uploaded`).toBe(false);
      // ai and vectorize (public #3857) are in templates from v0.334.0 on;
      // an older pin's template has neither.
      if (!["ANALYTICS_TOKEN", "ACCESS_CLIENT_SECRET", ...RECALL].includes(n))
        expect(Object.keys(tpl).includes(n) || n in tpl.vars, n).toBe(true);
    }
    // top-level template keys are all known, excluded, or exclusively optional_zero_cost/test_only in the manifest
    const known = new Set([
      "name",
      "main",
      "compatibility_date",
      "compatibility_flags",
      "browser",
      "send_email",
      "assets",
      "routes",
      "d1_databases",
      "r2_buckets",
      "kv_namespaces",
      "durable_objects",
      "migrations",
      "ratelimits",
      "triggers",
      "vars",
      "observability",
    ]);
    const zeroCostOnlySections = new Set(
      Object.values(manifest.bindings)
        .map((e) => e.section)
        .filter((sec) =>
          Object.values(manifest.bindings)
            .filter((e) => e.section === sec)
            .every(
              (e) =>
                e.category === "optional_zero_cost" ||
                e.category === "test_only",
            ),
        ),
    );
    for (const k of Object.keys(tpl))
      expect(
        known.has(k) ||
          k in TEMPLATE_BINDINGS_EXCLUDED ||
          zeroCostOnlySections.has(k),
        k,
      ).toBe(true);
    // every uploaded name is a template binding/var or a hosted addition
    const allowed = new Set<string>([...want, ...HOSTED_ADDED]);
    const full = userWorkerMetadata(
      inst({ testHooks: true }),
      res({
        template: tpl,
        secrets: {
          SESSION_SECRET: "s",
          CONTENT_SIGNING_KEY: "c",
          TEST_HOOK_KEY: "k".repeat(32),
        },
      }),
    );
    for (const b of full.bindings)
      expect(allowed.has(b.name), b.name).toBe(true);
    for (const binding of full.bindings) {
      const expected = contract.bindings[binding.name];
      if (!expected) continue; // Hosted-only names have a separate allowlist below.
      expect(binding.type, binding.name).toBe(expected.type);
      if (expected.type === "durable_object_namespace")
        expect(binding.class_name, binding.name).toBe(expected.className);
    }
    const fullNames = new Set(full.bindings.map((b) => b.name));
    for (const n of want.filter((x) => testOnlyNames.has(x)))
      expect(fullNames.has(n), n).toBe(true);
    for (const name of HOSTED_ADDED) {
      expect(
        Object.hasOwn(HOSTED_RELEASE_BINDING_TYPES, name) ||
          testOnlyNames.has(name),
        name,
      ).toBe(true);
    }
    expect(HOSTED_ADDED).toContain("TEST_HOOKS");
    expect(HOSTED_ADDED).toContain("TEST_HOOK_KEY");
    for (const [, why] of Object.entries(TEMPLATE_BINDINGS_EXCLUDED))
      expect(why.length).toBeGreaterThan(5);
  });

  it("manifest gate fails on unmapped required or optional_provisioned bindings, and allows unmapped optional_zero_cost or test_only", () => {
    const syntheticManifest: BindingsManifest = {
      version: 1,
      bindings: {
        NEW_REQUIRED_DB: {
          category: "required",
          section: "d1_databases",
          reason: "Hypothetical required D1 database.",
        },
        NEW_PAID_INDEX: {
          category: "optional_provisioned",
          section: "vectorize_v2",
          reason: "Hypothetical paid Vectorize index.",
        },
        EXCLUDED_PAID_NO_ISSUE: {
          category: "optional_provisioned",
          section: "queues",
          reason: "Hypothetical paid queue.",
        },
        EXCLUDED_PAID_WITH_ISSUE: {
          category: "optional_provisioned",
          section: "hyperdrive",
          reason: "Hypothetical paid hyperdrive.",
        },
        NEW_ZERO_COST_FLAG: {
          category: "optional_zero_cost",
          section: "vars",
          reason: "Optional feature flag; defaults off when unset.",
        },
        NEW_TEST_LIMITER: {
          category: "test_only",
          section: "ratelimits",
          reason: "Test-only rate limiter.",
        },
        RECALL_INDEX: {
          category: "optional_provisioned",
          section: "vectorize",
          reason: "Recall Vectorize index.",
        },
        NEW_VECTORIZE_INDEX: {
          category: "optional_provisioned",
          section: "vectorize",
          reason: "Hypothetical brand-new Vectorize index.",
        },
      },
    };
    const excluded = {
      EXCLUDED_PAID_NO_ISSUE: "not enabled on hosted yet",
      hyperdrive: "not enabled on hosted yet (cloud#999)",
      vectorize: "recall stays off on hosted (cloud#744)",
      MISSING_FROM_MANIFEST_BUT_EXCLUDED:
        "excluded locally but never classified in manifest (cloud#999)",
    };
    const excludedSectionBindings = {
      hyperdrive: new Set(["EXCLUDED_PAID_WITH_ISSUE"]),
      vectorize: new Set(["RECALL_INDEX"]),
    };

    // Unmapped required fails loudly
    expect(
      auditTemplateBindings({
        have: new Set(),
        want: ["NEW_REQUIRED_DB"],
        manifest: syntheticManifest,
        excluded,
        excludedSectionBindings,
      }).unmapped,
    ).toEqual(["NEW_REQUIRED_DB (required)"]);

    // Unmapped optional_provisioned fails loudly
    expect(
      auditTemplateBindings({
        have: new Set(),
        want: ["NEW_PAID_INDEX"],
        manifest: syntheticManifest,
        excluded,
        excludedSectionBindings,
      }).unmapped,
    ).toEqual(["NEW_PAID_INDEX (optional_provisioned, section: vectorize_v2)"]);

    // Binding missing from manifest fails in unclassified even if present in excluded
    expect(
      auditTemplateBindings({
        have: new Set(),
        want: ["MISSING_FROM_MANIFEST_BUT_EXCLUDED"],
        manifest: syntheticManifest,
        excluded,
        excludedSectionBindings,
      }).unclassified,
    ).toEqual(["MISSING_FROM_MANIFEST_BUT_EXCLUDED"]);

    // Arbitrary new Vectorize binding must NOT silently inherit vectorize's cloud#744 exclusion
    expect(
      auditTemplateBindings({
        have: new Set(),
        want: ["NEW_VECTORIZE_INDEX"],
        manifest: syntheticManifest,
        excluded,
        excludedSectionBindings,
      }).unmapped,
    ).toEqual([
      "NEW_VECTORIZE_INDEX (optional_provisioned, section: vectorize)",
    ]);

    // Explicitly allowlisted RECALL_INDEX in section vectorize passes
    expect(
      auditTemplateBindings({
        have: new Set(),
        want: ["RECALL_INDEX"],
        manifest: syntheticManifest,
        excluded,
        excludedSectionBindings,
      }),
    ).toEqual({ unmapped: [], unclassified: [], missingIssue: [] });

    // Excluded optional_provisioned without a tracking issue fails
    expect(
      auditTemplateBindings({
        have: new Set(),
        want: ["EXCLUDED_PAID_NO_ISSUE"],
        manifest: syntheticManifest,
        excluded,
        excludedSectionBindings,
      }).missingIssue,
    ).toEqual(["EXCLUDED_PAID_NO_ISSUE: not enabled on hosted yet"]);

    // Excluded optional_provisioned with a tracking issue (matched by allowlisted section) passes
    expect(
      auditTemplateBindings({
        have: new Set(),
        want: ["EXCLUDED_PAID_WITH_ISSUE"],
        manifest: syntheticManifest,
        excluded,
        excludedSectionBindings,
      }),
    ).toEqual({ unmapped: [], unclassified: [], missingIssue: [] });

    // Unmapped optional_zero_cost and test_only pass without cloud port PR
    expect(
      auditTemplateBindings({
        have: new Set(),
        want: ["NEW_ZERO_COST_FLAG", "NEW_TEST_LIMITER"],
        manifest: syntheticManifest,
        excluded,
        excludedSectionBindings,
      }),
    ).toEqual({ unmapped: [], unclassified: [], missingIssue: [] });
  });

  it("maps binding types exactly", () => {
    const m = userWorkerMetadata(inst(), res());
    const by = (n: string) => m.bindings.find((b) => b.name === n);
    expect(by("DB")).toMatchObject({
      type: "d1",
      id: "11111111-2222-4333-8444-555555555555",
    });
    expect(by("FILES")).toMatchObject({
      type: "r2_bucket",
      bucket_name: names("iabcdefghjk2", "staging").r2,
    });
    expect(by("OAUTH_KV")).toMatchObject({
      type: "kv_namespace",
      namespace_id: "0123456789abcdef0123456789abcdef",
    });
    expect(by("ARTIFACT_RUNTIME")).toMatchObject({
      type: "durable_object_namespace",
      class_name: "ArtifactRuntime",
    });
    expect(by("RL_ANON")).toMatchObject({
      type: "ratelimit",
      namespace_id: "2000000",
      simple: { limit: 30, period: 60 },
    });
    expect(by("EMAIL")?.type).toBe("send_email");
    expect(by("BROWSER")?.type).toBe("browser");
    expect(by("ASSETS")?.type).toBe("assets");
    expect(m.assets).toEqual({
      jwt: "jwt",
      config: {
        not_found_handling: "single-page-application",
        run_worker_first: true,
      },
    });
    expect(m.main_module).toBe("index.js");
    expect(m.compatibility_date).toBe(tpl.compatibility_date);
    expect(m.compatibility_flags).toEqual(tpl.compatibility_flags);
    expect(m.tags).toEqual(["iabcdefghjk2", "v1.2.3"]);
    expect("routes" in m || "triggers" in m).toBe(false);
  });

  it("hosted vars", () => {
    const m = userWorkerMetadata(
      inst({
        vars: {
          EMAIL_FROM: "noreply@mail.app.test",
          FEATURES: "spaces,directory_sync",
          EMAIL_DAILY_CAP: "50",
          CODE_EMAILS_PER_DAY: "200",
          AUTH_PROVIDERS: "google,email",
          AUTH_DOMAINS: "finqore.com",
          AUTH_BROKER_URL: "https://auth.example.com/x",
          INSTALL_ID: "iabcdefghjk2",
        },
      }),
      res(),
    );
    expect(text(m.bindings, "HOSTED")).toBe("1");
    expect(text(m.bindings, "INSTALL_ID")).toBe("iabcdefghjk2");
    expect(text(m.bindings, "FEATURES")).toBe(
      "spaces,directory_sync,usage_off,page_chat",
    );
    expect(text(m.bindings, "EMAIL_DAILY_CAP")).toBe("50");
    expect(text(m.bindings, "AUTH_BROKER_URL")).toBe(
      "https://auth.example.com/x",
    );
  });

  // Manager ruling 2026-10-26: hosted M1 is the spaces product, so every
  // hosted install gets spaces, whatever the caller passes.
  it("FEATURES always gets spaces and usage_off", () => {
    expect(text(userWorkerMetadata(inst(), res()).bindings, "FEATURES")).toBe(
      "spaces,usage_off,page_chat",
    );
    for (const f of ["x", "directory_sync", "usage_off"])
      expect(
        String(
          text(
            userWorkerMetadata(inst({ vars: { FEATURES: f } }), res()).bindings,
            "FEATURES",
          ),
        ).split(","),
      ).toEqual(expect.arrayContaining(["spaces", "usage_off", f]));
    const m = userWorkerMetadata(
      inst({
        vars: {
          EMAIL_FROM: "noreply@mail.app.test",
          FEATURES: "usage_off,x",
        },
      }),
      res(),
    );
    expect(text(m.bindings, "FEATURES")).toBe("usage_off,x,spaces,page_chat");
  });

  // TIER is the single source of an install's features: FEATURES is derived
  // (plus spaces and usage_off), the tier is passed through for Me, and the
  // two are never passed together, on any install (Manager ruling).
  it("TIER derives FEATURES; TIER with FEATURES, or an unknown tier, is refused", () => {
    const expected = {
      trial: "spaces,sync_frozen,content_revocation,usage_off,page_chat",
      team: "spaces,sync_frozen,content_revocation,usage_off,page_chat",
      business: "spaces,sync_google,content_revocation,usage_off,page_chat",
    };
    for (const [tier, f] of Object.entries(expected)) {
      const m = userWorkerMetadata(inst({ vars: { TIER: tier } }), res());
      expect(text(m.bindings, "FEATURES"), tier).toBe(f);
      expect(text(m.bindings, "TIER"), tier).toBe(tier);
    }
    expect(() =>
      userWorkerMetadata(
        inst({ vars: { TIER: "team", FEATURES: "sync_google" } }),
        res(),
      ),
    ).toThrow(/derived from TIER/);
    for (const bad of ["Team", "enterprise", " team", ""])
      expect(() =>
        userWorkerMetadata(inst({ vars: { TIER: bad } }), res()),
      ).toThrow(/invalid var TIER/);
    // No TIER: no TIER binding, and today's explicit FEATURES.
    const none = userWorkerMetadata(inst(), res());
    expect(text(none.bindings, "TIER")).toBeUndefined();
  });

  it("unknown or invalid var throws", () => {
    expect(() =>
      userWorkerMetadata(
        inst({ vars: { EMAIL_FROM: "noreply@mail.app.test", NOPE: "1" } }),
        res(),
      ),
    ).toThrow(/unknown var/);
    expect(() =>
      userWorkerMetadata(
        inst({ vars: { EMAIL_FROM: "noreply@mail.app.test", HOSTED: "0" } }),
        res(),
      ),
    ).toThrow(/unknown var/);
    expect(() =>
      userWorkerMetadata(
        inst({
          vars: { EMAIL_FROM: "noreply@mail.app.test", EMAIL_DAILY_CAP: "x" },
        }),
        res(),
      ),
    ).toThrow(/invalid var/);
    expect(() =>
      userWorkerMetadata(
        inst({
          vars: {
            EMAIL_FROM: "noreply@mail.app.test",
            INSTALL_ID: "iaaaaaaaaaaa",
          },
        }),
        res(),
      ),
    ).toThrow(/INSTALL_ID/);
  });

  it("unfilled placeholder throws", () => {
    const bad = { ...tpl, vars: { ...tpl.vars, EXTRA: "{{NOPE}}" } };
    expect(() => userWorkerMetadata(inst(), res({ template: bad }))).toThrow(
      /unfilled/,
    );
  });

  it("vars carry the install's own hosts", () => {
    const m = userWorkerMetadata(inst(), res());
    expect(text(m.bindings, "APP_HOST")).toBe("a.app.test");
    expect(text(m.bindings, "CONTENT_HOST")).toBe("a.content.test");
    expect(text(m.bindings, "OWNER_EMAIL")).toBe("o@x.test");
    expect(text(m.bindings, "WORKER_NAME")).toBe(
      names("iabcdefghjk2", "staging").script,
    );
    expect(text(m.bindings, "PLAN")).toBe("paid");
    expect(text(m.bindings, "ENVIRONMENT")).toBe("production");
  });

  describe("Durable Object migrations", () => {
    it("matches every class step and the reviewed StreamHub upgrade floor", () => {
      const contract = pinnedContract().data;
      expect(durableObjectIntroductions(tpl)).toEqual(contract.durableObjects);
      expect(contract.durableObjects.StreamHub).toEqual({
        tag: "v6",
        storage: "sqlite",
      });
      expect(contract.upgrade.minimumFrom).toBe("0.372.3");
    });

    it("rejects empty or ambiguous introductions", () => {
      const one = { tag: "v6", new_sqlite_classes: ["StreamHub"] };
      for (const migrations of [
        [{ tag: "v6" }],
        [{ tag: "v6", new_classes: [] }],
        [{ ...one, new_classes: [] }],
        [one, { tag: "v6", new_classes: ["Other"] }],
        [one, { tag: "v7", new_classes: ["StreamHub"] }],
      ])
        expect(() =>
          durableObjectIntroductions({ ...tpl, migrations }),
        ).toThrow(/Durable Object/);
    });
    const t2 = {
      ...tpl,
      migrations: [
        { tag: "v1", new_sqlite_classes: ["ArtifactRuntime"] },
        { tag: "v2", new_sqlite_classes: ["DirectorySync"] },
        { tag: "v3", new_sqlite_classes: ["UserPresence"] },
      ],
    };
    it("null sends every tag", () => {
      const m = userWorkerMetadata(inst(), res({ template: t2 }));
      expect(m.migrations).toEqual({
        new_tag: "v3",
        steps: [
          { new_sqlite_classes: ["ArtifactRuntime"] },
          { new_sqlite_classes: ["DirectorySync"] },
          { new_sqlite_classes: ["UserPresence"] },
        ],
      });
    });
    it("a known tag sends only later ones", () => {
      const m = userWorkerMetadata(
        inst(),
        res({ template: t2, doMigrationTag: "v1" }),
      );
      expect(m.migrations).toEqual({
        old_tag: "v1",
        new_tag: "v3",
        steps: [
          { new_sqlite_classes: ["DirectorySync"] },
          { new_sqlite_classes: ["UserPresence"] },
        ],
      });
    });
    it("the latest tag sends none; unknown throws", () => {
      expect(
        userWorkerMetadata(inst(), res({ template: t2, doMigrationTag: "v3" }))
          .migrations,
      ).toBeUndefined();
      expect(() =>
        userWorkerMetadata(inst(), res({ template: t2, doMigrationTag: "v9" })),
      ).toThrow(/unknown/);
    });
  });

  it("each install gets its own ratelimit namespace_id", () => {
    const ids = (rlNs: number) =>
      userWorkerMetadata(inst(), res({ rlNs }))
        .bindings.filter((b) => b.type === "ratelimit")
        .map((b) => b.namespace_id);
    const a = ids(1_000_000);
    const b = ids(1_000_008);
    expect(a.some((x) => b.includes(x))).toBe(false);
    expect(tpl.ratelimits.length).toBeLessThanOrEqual(8);
    for (const e of tpl.ratelimits)
      expect(Number(e.namespace_id)).toBeLessThan(1_000_000);
    const nine = {
      ...tpl,
      ratelimits: Array.from({ length: 9 }, (_, k) => ({
        name: `R${k}`,
        namespace_id: "1",
        simple: { limit: 1, period: 60 },
      })),
    };
    expect(() => userWorkerMetadata(inst(), res({ template: nine }))).toThrow(
      /8/,
    );
    const big = {
      ...tpl,
      ratelimits: [
        {
          name: "R",
          namespace_id: "1000000",
          simple: { limit: 1, period: 60 },
        },
      ],
    };
    expect(() => userWorkerMetadata(inst(), res({ template: big }))).toThrow(
      /1000000/,
    );
  });

  describe("hook bindings (public #3200)", () => {
    const HOOKS = {
      name: "RL_HOOKS",
      namespace_id: "1005",
      simple: { limit: 600, period: 60 },
    };
    const rest = (tpl.ratelimits as { name: string }[]).filter(
      (e) => !testOnlyNames.has(e.name),
    );
    // RL_HOOKS first, so a drop that renumbered would shift every other id.
    const first = { ...tpl, ratelimits: [HOOKS, ...rest] };
    const rl = (m: { bindings: Binding[] }) =>
      Object.fromEntries(
        m.bindings
          .filter((b) => b.type === "ratelimit")
          .map((b) => [b.name, b.namespace_id]),
      );
    const hookSecrets = {
      SESSION_SECRET: "s",
      CONTENT_SIGNING_KEY: "c",
      TEST_HOOK_KEY: "k".repeat(32),
    };

    it.each(["staging", "prod"] as const)(
      "a %s release render binds no hook, and the other ratelimits keep their slots",
      (env) => {
        const m = userWorkerMetadata(inst(), res({ env, template: first }));
        expect(m.bindings.map((b) => b.name)).not.toContain("RL_HOOKS");
        expectReleaseBindings(m.bindings);
        expect(rl(m)).toEqual(
          Object.fromEntries(
            rest.map((e, k) => [e.name, String(2_000_001 + k)]),
          ),
        );
      },
    );

    it("permits webhook text in a release hostname", () => {
      const m = userWorkerMetadata(
        inst({ appHost: "webhook.app.test" }),
        res(),
      );
      expect(text(m.bindings, "APP_HOST")).toBe("webhook.app.test");
      expectReleaseBindings(m.bindings);
    });

    it("a test-hook render binds RL_HOOKS in its own slot", () => {
      const m = userWorkerMetadata(
        inst({ testHooks: true }),
        res({ template: first, secrets: hookSecrets }),
      );
      expect(rl(m)).toEqual(
        Object.fromEntries(
          [HOOKS, ...rest].map((e, k) => [e.name, String(2_000_000 + k)]),
        ),
      );
    });

    it("any template binding named like a hook is the test variant's only", () => {
      const t = { ...tpl, vars: { ...tpl.vars, HOOK_LEDGER: "on" } };
      expect(
        userWorkerMetadata(inst(), res({ template: t })).bindings.map(
          (b) => b.name,
        ),
      ).not.toContain("HOOK_LEDGER");
      expect(
        userWorkerMetadata(
          inst({ testHooks: true }),
          res({ template: t, secrets: hookSecrets }),
        ).bindings.map((b) => b.name),
      ).toContain("HOOK_LEDGER");
    });

    it("assertNoHookBindings refuses a hook name on a non-test install only", () => {
      for (const name of ["RL_HOOKS", "TEST_HOOKS", "TEST_HOOK_KEY", "x_hook"])
        expect(() => assertNoHookBindings([{ name }], false)).toThrow(
          /non-test install/,
        );
      expect(() =>
        assertNoHookBindings([{ name: "TEST_DOMAIN" }], false),
      ).toThrow(/non-test install/);
      // #1048: RL_GITHUB_WEBHOOK is allowed only as an exact ratelimit binding.
      expect(() =>
        assertNoHookBindings(
          [{ name: "RL_GITHUB_WEBHOOK", type: "ratelimit" }],
          false,
        ),
      ).not.toThrow();
      for (const bad of [
        { name: "RL_GITHUB_WEBHOOK" },
        { name: "RL_GITHUB_WEBHOOK", type: "plain_text" },
        { name: "RL_GITHUB_WEBHOOK", type: "secret_text" },
        { name: "RL_GITHUB_WEBHOOK", type: "kv_namespace" },
        { name: "RL_GITHUB_WEBHOOK", type: "d1" },
        { name: "RL_GITHUB_WEBHOOK", type: "r2_bucket" },
        { name: "RL_GITHUB_WEBHOOK", type: "service" },
        { name: "RL_HOOKS", type: "ratelimit" },
      ])
        expect(() => assertNoHookBindings([bad], false)).toThrow(
          /non-test install/,
        );
      expect(() =>
        assertNoHookBindings([{ name: "RL_HOOKS" }], true),
      ).not.toThrow();
      expect(() =>
        assertNoHookBindings([{ name: "RL_ANON" }], false),
      ).not.toThrow();
    });

    it("keeps RL_GITHUB_WEBHOOK ratelimit on release installs while dropping same-name non-ratelimit bindings (#1048)", () => {
      const withWebhook = {
        ...tpl,
        ratelimits: [
          HOOKS,
          { name: "RL_ANON", simple: { limit: 100, period: 60 } },
          { name: "RL_GITHUB_WEBHOOK", simple: { limit: 60, period: 60 } },
        ],
        vars: { ...tpl.vars, RL_GITHUB_WEBHOOK_TEXT: "nope" },
      };
      const m = userWorkerMetadata(inst(), res({ template: withWebhook }));
      expect(rl(m)).toEqual({
        RL_ANON: "2000001",
        RL_GITHUB_WEBHOOK: "2000002",
      });
      expect(m.bindings.map((b) => b.name)).not.toContain(
        "RL_GITHUB_WEBHOOK_TEXT",
      );
      expect(m.bindings.map((b) => b.name)).not.toContain("RL_HOOKS");
    });
  });

  it("test hooks", () => {
    const m = userWorkerMetadata(
      inst({ testHooks: true }),
      res({
        secrets: {
          SESSION_SECRET: "s",
          CONTENT_SIGNING_KEY: "c",
          TEST_HOOK_KEY: "k".repeat(32),
        },
      }),
    );
    expect(text(m.bindings, "TEST_HOOKS")).toBe("1");
    expect(m.bindings.find((b) => b.name === "TEST_HOOK_KEY")).toMatchObject({
      type: "secret_text",
      text: "k".repeat(32),
    });
    expect(m.keep_bindings).toBeUndefined();
    expect(() =>
      userWorkerMetadata(
        inst({ testHooks: true }),
        res({ env: "prod", target: "account" }),
      ),
    ).toThrow(/prod/);
    expect(() =>
      userWorkerMetadata(
        inst({ testHooks: true }),
        res({ env: "prod", target: "namespace" }),
      ),
    ).toThrow(/prod/);
    expect(() =>
      userWorkerMetadata(
        inst({ testHooks: true }),
        res({
          secrets: {
            SESSION_SECRET: "s",
            CONTENT_SIGNING_KEY: "c",
            TEST_HOOK_KEY: "short",
          },
        }),
      ),
    ).toThrow(/32/);
    expect(() => userWorkerMetadata(inst({ testHooks: true }), res())).toThrow(
      /create needs every secret/,
    );
    expect(() =>
      userWorkerMetadata(
        inst(),
        res({ secrets: { TEST_HOOK_KEY: "k".repeat(32) } }),
      ),
    ).toThrow(/unknown secret/);
  });

  it("later uploads send only missing secrets, with keep_bindings", () => {
    const full = userWorkerMetadata(inst(), res());
    expect(full.keep_bindings).toBeUndefined();
    expect(
      full.bindings
        .filter((b) => b.type === "secret_text")
        .map((b) => b.name)
        .sort(),
    ).toEqual(["CONTENT_SIGNING_KEY", "SESSION_SECRET"]);
    const part = userWorkerMetadata(
      inst(),
      res({ mode: "update", secrets: { CONTENT_SIGNING_KEY: "c" } }),
    );
    expect(
      part.bindings.filter((b) => b.type === "secret_text").map((b) => b.name),
    ).toEqual(["CONTENT_SIGNING_KEY"]);
    expect(part.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(
      userWorkerMetadata(inst(), res({ mode: "update", secrets: {} }))
        .keep_bindings,
    ).toEqual(["secret_text", "secret_key"]);
  });

  it("observability", () => {
    expect(userWorkerMetadata(inst(), res()).observability).toEqual({
      enabled: true,
      logs: { enabled: true, invocation_logs: false, head_sampling_rate: 1 },
    });
  });

  it("#903 leaves create and update metadata unchanged across self-hosted schedule changes", () => {
    for (const mode of ["create", "update"] as const) {
      const render = (template: Template) =>
        userWorkerMetadata(
          inst(),
          res({
            template,
            mode,
            ...(mode === "update" ? { secrets: {} } : {}),
          }),
        );
      const expected = render(tpl);
      expect(scheduleFields(expected)).toEqual([]);
      for (const crons of [
        [],
        ["17 3 * * *"],
        ["*/2 * * * *"],
        ["0 4 * * 1", "5 12 * * *"],
      ])
        expect(render({ ...tpl, triggers: { crons } })).toEqual(expected);
    }
    expect(
      scheduleFields({ bindings: [{ name: "SCHEDULE", text: "cron" }] }),
    ).toEqual([]);
    expect(
      scheduleFields({ config: [{ cron_triggers: [] }, { schedules: [] }] }),
    ).toEqual(["cron_triggers", "schedules"]);
  });

  it("no secret names appear as plain bindings", () => {
    const m = userWorkerMetadata(inst(), res());
    for (const n of [
      "SESSION_SECRET",
      "CONTENT_SIGNING_KEY",
      "ACCESS_CLIENT_SECRET",
      "ANALYTICS_TOKEN",
    ])
      expect(
        m.bindings.some((b) => b.name === n && b.type !== "secret_text"),
        n,
      ).toBe(false);
    expect(
      m.bindings.some(
        (b) =>
          b.name === "ACCESS_CLIENT_SECRET" || b.name === "ANALYTICS_TOKEN",
      ),
    ).toBe(false);
  });
});

describe("round 1", () => {
  it("create requires every secret", () => {
    expect(() =>
      userWorkerMetadata(inst(), res({ secrets: { SESSION_SECRET: "s" } })),
    ).toThrow(/create needs every secret/);
  });

  it("rlNs is validated", () => {
    for (const rlNs of [0, 1001, -8, 1_000_001, 1_000_000.5, 3_000_000])
      expect(
        () => userWorkerMetadata(inst(), res({ rlNs })),
        String(rlNs),
      ).toThrow(/rlNs/);
  });

  it("a second D1, R2 or KV entry throws", () => {
    for (const k of ["d1_databases", "r2_buckets", "kv_namespaces"]) {
      const t = { ...tpl, [k]: [...tpl[k], ...tpl[k]] };
      expect(() => userWorkerMetadata(inst(), res({ template: t }))).toThrow(
        /more than one/,
      );
    }
  });

  it("setup tunables and NIGHTLY_PUBKEY are allowed and validated", () => {
    const key = Buffer.alloc(32, 7).toString("base64url");
    const m = userWorkerMetadata(
      inst({
        vars: {
          EMBED_ORIGINS: "https://Foo.test:443",
          DATA_DOC_BYTES: "1000",
          NIGHTLY_PUBKEY: key,
        },
      }),
      res(),
    );
    expect(text(m.bindings, "EMBED_ORIGINS")).toBe("https://foo.test");
    expect(text(m.bindings, "DATA_DOC_BYTES")).toBe("1000");
    expect(text(m.bindings, "NIGHTLY_PUBKEY")).toBe(key);
    const badVars: Record<string, string>[] = [
      { DATA_DOC_BYTES: "abc" },
      { EMBED_ORIGINS: "http://x.test" },
      { NIGHTLY_PUBKEY: "short" },
      { NIGHTLY_PUBKEY: Buffer.alloc(31).toString("base64url") },
    ];
    for (const vars of badVars)
      expect(() => userWorkerMetadata(inst({ vars }), res())).toThrow(
        /invalid var/,
      );
  });

  it("assets: exactly one of jwt and keepAssets; config from the template", () => {
    expect(() =>
      userWorkerMetadata(inst(), res({ assetsJwt: undefined })),
    ).toThrow(/exactly one/);
    expect(() => userWorkerMetadata(inst(), res({ keepAssets: true }))).toThrow(
      /exactly one/,
    );
    const k = userWorkerMetadata(
      inst(),
      res({ assetsJwt: undefined, keepAssets: true }),
    );
    expect(k.keep_assets).toBe(true);
    expect(k.assets.jwt).toBeUndefined();
    expect(userWorkerMetadata(inst(), res()).assets.jwt).toBe("jwt");
    const t = { ...tpl, assets: { ...tpl.assets, html_handling: "none" } };
    expect(
      userWorkerMetadata(inst(), res({ template: t })).assets.config,
    ).toMatchObject({ html_handling: "none" });
    const bad = { ...tpl, assets: { ...tpl.assets, surprise: 1 } };
    expect(() => userWorkerMetadata(inst(), res({ template: bad }))).toThrow(
      /unknown assets config key/,
    );
  });

  it("validates inputs", () => {
    const bad: Partial<InstallMetaInput>[] = [
      { id: "nope" },
      { appHost: "A.app.test" },
      { contentHost: "x" },
      { ownerEmail: "nope" },
    ];
    for (const b of bad)
      expect(() => userWorkerMetadata(inst(b), res())).toThrow();
    expect(() => userWorkerMetadata(inst(), res({ d1Id: "x" }))).toThrow(
      /UUID/,
    );
    expect(() => userWorkerMetadata(inst(), res({ kvId: "x" }))).toThrow(
      /32 hex/,
    );
  });

  it("EMAIL_FROM is the env's one sender, noreply@mail.<app-zone>, for every install", () => {
    // Cloudflare Email Sending onboards each (sub)domain separately and allows
    // 30 per zone, so a per-install sender subdomain can't scale.
    const a = userWorkerMetadata(inst(), res());
    expect(text(a.bindings, "EMAIL_FROM")).toBe("noreply@mail.app.test");
    const b = userWorkerMetadata(
      inst({ appHost: "b.app.test", contentHost: "b.page.test" }),
      res(),
    );
    expect(text(b.bindings, "EMAIL_FROM")).toBe("noreply@mail.app.test");
    for (const other of [
      "noreply@a.mail.app.test",
      "noreply@b.mail.app.test",
      "owner@mail.app.test",
    ])
      expect(() =>
        userWorkerMetadata(inst({ vars: { EMAIL_FROM: other } }), res()),
      ).toThrow(/EMAIL_FROM/);
  });

  it("asserts values for AUTH_* and CODE_EMAILS_PER_DAY", () => {
    const m = userWorkerMetadata(
      inst({
        vars: {
          CODE_EMAILS_PER_DAY: "250",
          AUTH_PROVIDERS: "google,email",
          AUTH_DOMAINS: "finqore.com",
        },
      }),
      res(),
    );
    expect(text(m.bindings, "CODE_EMAILS_PER_DAY")).toBe("250");
    expect(text(m.bindings, "AUTH_PROVIDERS")).toBe("google,email");
    expect(text(m.bindings, "AUTH_DOMAINS")).toBe("finqore.com");
  });

  // Manager ruling 2026-10-24 (#572): hosted AUTH_DOMAINS isn't verified as
  // owned, so a hosted install admits by domain only when its owner proved the
  // domain (#2520): `member` needs the platform's marker and one domain.
  it("renders AUTH_DOMAIN_JOIN=invite unless the owner's change says member", () => {
    const cases: Record<string, string>[] = [
      {},
      { AUTH_DOMAIN_JOIN: "invite" },
      { AUTH_DOMAINS: "a.test,b.test" },
    ];
    for (const vars of cases) {
      const m = userWorkerMetadata(inst({ vars }), res());
      expect(text(m.bindings, "AUTH_DOMAIN_JOIN")).toBe("invite");
      expect(
        m.bindings.find(
          (b: { name: string }) => b.name === "AUTH_DOMAIN_JOIN_SOURCE",
        ),
      ).toBeUndefined();
    }
  });

  it("renders member with the owner marker and exactly one domain", () => {
    const m = userWorkerMetadata(
      inst({
        vars: {
          AUTH_DOMAINS: "acme.test",
          AUTH_DOMAIN_JOIN: "member",
          AUTH_DOMAIN_JOIN_SOURCE: "owner",
        },
      }),
      res(),
    );
    expect(text(m.bindings, "AUTH_DOMAIN_JOIN")).toBe("member");
    expect(text(m.bindings, "AUTH_DOMAIN_JOIN_SOURCE")).toBe("owner");
  });

  it.each([
    [
      "member without the marker",
      { AUTH_DOMAINS: "a.test", AUTH_DOMAIN_JOIN: "member" },
    ],
    [
      "the marker without member",
      { AUTH_DOMAINS: "a.test", AUTH_DOMAIN_JOIN_SOURCE: "owner" },
    ],
    [
      "member over two domains",
      {
        AUTH_DOMAINS: "a.test,b.test",
        AUTH_DOMAIN_JOIN: "member",
        AUTH_DOMAIN_JOIN_SOURCE: "owner",
      },
    ],
    [
      "member over no domain",
      { AUTH_DOMAIN_JOIN: "member", AUTH_DOMAIN_JOIN_SOURCE: "owner" },
    ],
    ["a marker that is not owner", { AUTH_DOMAIN_JOIN_SOURCE: "operator" }],
  ])("refuses %s", (_n, vars) => {
    expect(() => userWorkerMetadata(inst({ vars }), res())).toThrow(
      /AUTH_DOMAIN_JOIN/,
    );
  });

  it.each(["Member", "", " invite", "everyone"])(
    "refuses AUTH_DOMAIN_JOIN=%j",
    (v) => {
      expect(() =>
        userWorkerMetadata(inst({ vars: { AUTH_DOMAIN_JOIN: v } }), res()),
      ).toThrow(/AUTH_DOMAIN_JOIN/);
    },
  );

  it("two installs share no resource, host or ratelimit id", () => {
    const a = userWorkerMetadata(inst(), res({ rlNs: 2_000_000 }));
    const b = userWorkerMetadata(
      inst({
        id: "ibcdefghjk2a",
        appHost: "b.app.test",
        contentHost: "b.content.test",
      }),
      res({
        rlNs: 2_000_008,
        d1Id: "aaaaaaaa-2222-4333-8444-555555555555",
        kvId: "fedcba9876543210fedcba9876543210",
      }),
    );
    const pick = (m: typeof a, type: string, key: string) =>
      m.bindings.filter((x) => x.type === type).map((x) => x[key]);
    expect(pick(a, "d1", "id")).not.toEqual(pick(b, "d1", "id"));
    expect(pick(a, "kv_namespace", "namespace_id")).not.toEqual(
      pick(b, "kv_namespace", "namespace_id"),
    );
    expect(pick(a, "r2_bucket", "bucket_name")).not.toEqual(
      pick(b, "r2_bucket", "bucket_name"),
    );
    for (const k of ["APP_HOST", "CONTENT_HOST", "WORKER_NAME"])
      expect(text(a.bindings, k)).not.toBe(text(b.bindings, k));
    const ra = pick(a, "ratelimit", "namespace_id");
    const rb = pick(b, "ratelimit", "namespace_id");
    expect(ra.some((x) => rb.includes(x))).toBe(false);
  });

  it("no plain_text value equals a secret value", () => {
    const secrets = {
      SESSION_SECRET: "sess-secret-value-1234567890abcdef",
      CONTENT_SIGNING_KEY: "sign-secret-value-1234567890abcdef",
    };
    const m = userWorkerMetadata(inst(), res({ secrets }));
    for (const b of m.bindings.filter((x) => x.type === "plain_text"))
      expect(Object.values(secrets)).not.toContain(b.text);
    expect(
      JSON.stringify(m.bindings.filter((x) => x.type !== "secret_text")),
    ).not.toContain("secret-value");
  });

  it("scriptSubdomainSettings disables workers.dev and previews", () => {
    expect(scriptSubdomainSettings()).toEqual({
      enabled: false,
      previews_enabled: false,
    });
  });

  it("every server secret in env.ts is known or excluded", async () => {
    const { requiredSecrets } = await import(
      "../../../scripts/ops/check-staging-secrets.ts"
    );
    const root = new URL("../../../", import.meta.url);
    const needed: string[] = requiredSecrets(
      await readFile(new URL("apps/server/src/env.ts", root), "utf8"),
      await readFile(
        new URL("apps/server/wrangler.staging.jsonc", root),
        "utf8",
      ),
    );
    const ok = new Set<string>([
      ...KNOWN_SECRETS,
      ...Object.keys(TEMPLATE_BINDINGS_EXCLUDED),
    ]);
    for (const n of needed) expect(ok.has(n), `server secret ${n}`).toBe(true);
  });
});

describe("buildBundle", () => {
  it("renders a dummy config, runs wrangler through exec and reads modules", async () => {
    const root = await mkdtemp(join(tmpdir(), "oa-root-"));
    await mkdir(join(root, "apps/server"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ version: "9.8.7" }),
    );
    await writeFile(
      join(root, "apps/server/wrangler.template.jsonc"),
      await readFile(TEMPLATE_PATH),
    );
    const calls: {
      cmd: string;
      args: string[];
      cwd: string;
      config: Record<string, unknown>;
    }[] = [];
    const b = await buildBundle(root, {
      exec: async (cmd, args, o) => {
        const outdir = args[args.indexOf("--outdir") + 1] as string;
        const cfg = args[args.indexOf("-c") + 1] as string;
        calls.push({
          cmd,
          args,
          cwd: o.cwd,
          config: JSON.parse(await readFile(cfg, "utf8")),
        });
        await mkdir(join(outdir, "chunks"), { recursive: true });
        await writeFile(join(outdir, "index.js"), "export default {}");
        await writeFile(join(outdir, "chunks/a.mjs"), "export {}");
        await writeFile(
          join(outdir, "x.wasm"),
          new Uint8Array([0, 97, 115, 109]),
        );
        await writeFile(join(outdir, "README.md"), "no");
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe("pnpm");
    expect(calls[0]?.args.slice(0, 6)).toEqual([
      "--dir",
      "apps/server",
      "exec",
      "wrangler",
      "deploy",
      "--dry-run",
    ]);
    expect(JSON.stringify(calls[0]?.config)).not.toContain("{{");
    expect(calls[0]?.config.routes).toBeUndefined();
    // dummy values must pass wrangler's validation (found by a real dry run)
    const cfg = calls[0]?.config as {
      r2_buckets: { bucket_name: string }[];
      d1_databases: { database_id: string }[];
    };
    expect(cfg.r2_buckets[0]?.bucket_name).toMatch(
      /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/,
    );
    expect(cfg.d1_databases[0]?.database_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.mainModule).toBe("index.js");
    expect(b.version).toBe("9.8.7");
    expect(b.assetsDir).toBe("apps/server/dist-assets");
    expect(b.modules.map((m) => [m.name, m.type]).sort()).toEqual([
      ["chunks/a.mjs", "esm"],
      ["index.js", "esm"],
      ["x.wasm", "wasm"],
    ]);
    expect(b.modules.find((m) => m.name === "x.wasm")?.bytes).toEqual(
      new Uint8Array([0, 97, 115, 109]),
    );
  });

  it("skips .map and README.md, throws on other unexpected modules", async () => {
    const root = await mkdtemp(join(tmpdir(), "oa-root-"));
    await mkdir(join(root, "apps/server"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ version: "1.0.0" }),
    );
    await writeFile(
      join(root, "apps/server/wrangler.template.jsonc"),
      await readFile(TEMPLATE_PATH),
    );
    const run = (extra: string) =>
      buildBundle(root, {
        exec: async (_c, args) => {
          const outdir = args[args.indexOf("--outdir") + 1] as string;
          await writeFile(join(outdir, "index.js"), "export default {}");
          await writeFile(join(outdir, "index.js.map"), "{}");
          await writeFile(join(outdir, "README.md"), "x");
          await writeFile(join(outdir, extra), "x");
        },
      });
    await expect(run("data.bin")).rejects.toThrow(/unexpected wrangler output/);
    await expect(run("a.txt")).rejects.toThrow(/unexpected/);
  });

  it("throws when wrangler produced no main module", async () => {
    const root = await mkdtemp(join(tmpdir(), "oa-root-"));
    await mkdir(join(root, "apps/server"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ version: "1.0.0" }),
    );
    await writeFile(
      join(root, "apps/server/wrangler.template.jsonc"),
      await readFile(TEMPLATE_PATH),
    );
    await expect(buildBundle(root, { exec: async () => {} })).rejects.toThrow(
      /no index.js/,
    );
  });
});

describe("env-prefixed names in metadata", () => {
  it("staging and prod emit their own prefixes", () => {
    const st = userWorkerMetadata(inst(), res({ env: "staging" }));
    const pr = userWorkerMetadata(inst(), res({ env: "prod" }));
    expect(text(st.bindings, "WORKER_NAME")).toBe("oa-s-iabcdefghjk2");
    expect(text(pr.bindings, "WORKER_NAME")).toBe("oa-p-iabcdefghjk2");
    const bucket = (m: typeof st) =>
      (m.bindings.find((b) => b.type === "r2_bucket") as Binding).bucket_name;
    expect(bucket(st)).toBe("oa-s-iabcdefghjk2");
    expect(bucket(pr)).toBe("oa-p-iabcdefghjk2");
  });
  it("a forged env cannot produce a foreign name", () => {
    for (const env of ["dev", "", "oa-s-", undefined, "Prod"])
      expect(() =>
        userWorkerMetadata(inst(), res({ env: env as never })),
      ).toThrow();
  });
  it("a foreign name from the template is refused", () => {
    const base = loadTemplate();
    const forge = (mut: (t: Template) => void) => {
      const tpl = structuredClone(base);
      mut(tpl);
      return () => userWorkerMetadata(inst(), res({ template: tpl }));
    };
    expect(forge((t) => (t.vars.WORKER_NAME = "open-artifacts"))).toThrow(
      /ForeignResource|refusing/,
    );
    expect(
      forge((t) => (t.d1_databases[0].database_name = "open-artifacts")),
    ).toThrow(/refusing/);
    expect(
      forge((t) => (t.r2_buckets[0].bucket_name = "terrazul-api")),
    ).toThrow(/refusing/);
    expect(forge(() => {})).not.toThrow();
  });
});

describe("EMAIL_CODE_DOMAIN var (H-ECD)", () => {
  const val = (v: string) => () =>
    userWorkerMetadata(inst({ vars: { EMAIL_CODE_DOMAIN: v } }), res());
  it("accepts on and off only", () => {
    expect(val("on")).not.toThrow();
    expect(val("off")).not.toThrow();
    for (const v of ["ON", "true", "1", "", " on", "yes"])
      expect(val(v)).toThrow(/EMAIL_CODE_DOMAIN/);
  });
  it("on is a plain_text binding; off and absent are not bound", () => {
    const text = (vars: Record<string, string>) =>
      userWorkerMetadata(inst({ vars }), res()).bindings.find(
        (b) => b.name === "EMAIL_CODE_DOMAIN",
      );
    expect(text({ EMAIL_CODE_DOMAIN: "on" })).toEqual({
      type: "plain_text",
      name: "EMAIL_CODE_DOMAIN",
      text: "on",
    });
    expect(text({ EMAIL_CODE_DOMAIN: "off" })).toBeUndefined();
    expect(text({})).toBeUndefined();
  });
});

describe("googleNewlyEnabled and epochBumpSql (H-ECD)", () => {
  it.each([
    [{}, { AUTH_PROVIDERS: "google" }, true],
    [{ AUTH_PROVIDERS: "email" }, { AUTH_PROVIDERS: "email, google" }, true],
    [{ AUTH_PROVIDERS: "google" }, { AUTH_PROVIDERS: "google,email" }, false],
    [{ AUTH_PROVIDERS: "google" }, { AUTH_PROVIDERS: "google" }, false],
    [{ AUTH_PROVIDERS: "google" }, { AUTH_PROVIDERS: "email" }, false],
    [{ AUTH_PROVIDERS: "email" }, { AUTH_PROVIDERS: "email" }, false],
    [{}, {}, false],
    [{ AUTH_PROVIDERS: "email" }, {}, false],
    [{}, { AUTH_PROVIDERS: "googler" }, false],
  ])("%j -> %j is %s", (prev, next, want) => {
    expect(googleNewlyEnabled(prev, next)).toBe(want);
  });
  it("epochBumpSql is the exact statement", () => {
    expect(epochBumpSql()).toBe(
      "UPDATE users SET session_epoch = session_epoch + 1",
    );
  });
});

describe("BROKER_AUTH_PROVIDERS parsing and fail-closed merging (open-artifacts#3087)", () => {
  it("parseBrokerAuthProviders fails closed on unset, empty, unknown, uppercase, or padded tokens", () => {
    expect(BROKER_SIGNIN_PROVIDERS).toEqual(["github", "microsoft", "apple"]);
    expect(parseBrokerAuthProviders(undefined)).toEqual([]);
    expect(parseBrokerAuthProviders("")).toEqual([]);
    expect(
      parseBrokerAuthProviders(
        "github,GITHUB, microsoft ,apple,google,email,access,unknown,github",
      ),
    ).toEqual(["github", "apple"]);
    expect(parseBrokerAuthProviders("github,microsoft,apple")).toEqual([
      "github",
      "microsoft",
      "apple",
    ]);
  });

  it("applyBrokerAuthProviders strips unconfigured link-only providers and appends only enabled ones", () => {
    expect(applyBrokerAuthProviders("google,email", [])).toBe("google,email");
    expect(
      applyBrokerAuthProviders("google,email,github,microsoft,apple", []),
    ).toBe("google,email");
    expect(
      applyBrokerAuthProviders("google,email,apple", ["github", "microsoft"]),
    ).toBe("google,email,github,microsoft");
    expect(
      applyBrokerAuthProviders("google", ["github", "microsoft", "apple"]),
    ).toBe("google,github,microsoft,apple");
    expect(applyBrokerAuthProviders(undefined, ["github"])).toBeUndefined();
    expect(applyBrokerAuthProviders("", ["github"])).toBe("");
  });

  it("resolveBrokerSignInProviders fails closed for github and apple while their pins are null, and enables github when given a non-null pin", () => {
    expect(BROKER_MICROSOFT_CLIENT_ID).toEqual({
      staging: "78b66828-72ef-4d3d-ba00-49a7c33f1bac",
      prod: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
    });
    expect(BROKER_GITHUB_CLIENT_ID).toEqual({ staging: null, prod: null });
    expect(BROKER_APPLE_CLIENT_ID).toEqual({ staging: null, prod: null });
    expect(
      resolveBrokerSignInProviders("staging", ["microsoft", "github", "apple"]),
    ).toEqual({
      enabled: ["microsoft"],
      clientIds: {
        MICROSOFT_CLIENT_ID: "78b66828-72ef-4d3d-ba00-49a7c33f1bac",
      },
    });
    expect(
      resolveBrokerSignInProviders(
        "staging",
        ["microsoft", "github", "apple"],
        {
          microsoft: BROKER_MICROSOFT_CLIENT_ID,
          github: { staging: "Ov23liTestGithubStaging", prod: null },
          apple: { staging: "com.openartifacts.signin.staging", prod: null },
        },
      ),
    ).toEqual({
      enabled: ["microsoft", "github", "apple"],
      clientIds: {
        MICROSOFT_CLIENT_ID: "78b66828-72ef-4d3d-ba00-49a7c33f1bac",
        GITHUB_CLIENT_ID: "Ov23liTestGithubStaging",
        APPLE_CLIENT_ID: "com.openartifacts.signin.staging",
      },
    });
  });
});

// open-artifacts#2641: DOCS_PREVIEW opens doc creation and is staging only.
describe("DOCS_PREVIEW var (staging only)", () => {
  const meta = (v: string, env: "staging" | "prod") =>
    userWorkerMetadata(inst({ vars: { DOCS_PREVIEW: v } }), res({ env }));
  it("staging renders it as the plain var 1", () => {
    expect(
      meta("1", "staging").bindings.find((b) => b.name === "DOCS_PREVIEW"),
    ).toEqual({ type: "plain_text", name: "DOCS_PREVIEW", text: "1" });
  });
  it("prod refuses it, with any value, naming DOCS_PREVIEW and staging only", () => {
    for (const v of ["1", "0", ""])
      expect(() => meta(v, "prod")).toThrow(/DOCS_PREVIEW is staging only/);
  });
  it("staging takes only 1", () => {
    for (const v of ["0", "true", "", "11"])
      expect(() => meta(v, "staging")).toThrow(/invalid var DOCS_PREVIEW/);
  });
  it("prod refuses it from the release template's vars too", () => {
    const t = { ...tpl, vars: { ...tpl.vars, DOCS_PREVIEW: "1" } };
    expect(() =>
      userWorkerMetadata(inst(), res({ env: "prod", template: t })),
    ).toThrow(/DOCS_PREVIEW is staging only/);
  });
  it("an install without it has no DOCS_PREVIEW binding, on either env", () => {
    for (const env of ["staging", "prod"] as const)
      expect(
        userWorkerMetadata(inst(), res({ env })).bindings.some(
          (b) => b.name === "DOCS_PREVIEW",
        ),
      ).toBe(false);
  });
});

// open-artifacts#3910: page_chat is appended to FEATURES on staging and
// test-hook installs, omitted on prod non-test installs, and refused from
// prod callers.
it("grants bus to the exact registered generation only on staging", () => {
  const host = "rl-busa-g2.open-artifacts-staging.app";
  const fixtureBus = { installId: inst().id, appHost: host };
  const flags = (
    appHost = host,
    grant = fixtureBus,
    testHooks = true,
    env: "staging" | "prod" = "staging",
  ) =>
    String(
      text(
        userWorkerMetadata(
          inst({ appHost, testHooks }),
          res({ env, fixtureBus: grant, mode: "update" }),
        ).bindings,
        "FEATURES",
      ),
    ).split(",");
  expect(flags()).toContain("bus");
  expect(
    flags(host, { ...fixtureBus, installId: "izzzzzzzzzzz" }),
  ).not.toContain("bus");
  expect(flags(host, fixtureBus, false)).not.toContain("bus");
  for (const name of [
    "rl-a-g2",
    "rl-busa-g02",
    "rl-busa-g2-other",
    "rl-busa2-g2",
  ]) {
    const h = name + ".open-artifacts-staging.app";
    expect(flags(h, { ...fixtureBus, appHost: h })).not.toContain("bus");
  }
  expect(
    flags(host.replace("-staging", ""), fixtureBus, false, "prod"),
  ).not.toContain("bus");
});

describe("page_chat feature flag (staging and test-hook installs only)", () => {
  const featuresOf = (
    i: Partial<InstallMetaInput> = {},
    r: Partial<ResourceMetaInput> = {},
  ) =>
    String(text(userWorkerMetadata(inst(i), res(r)).bindings, "FEATURES") ?? "")
      .split(",")
      .filter(Boolean);

  it("staging install gets page_chat in FEATURES on create and update", () => {
    for (const mode of ["create", "update"] as const) {
      const m = userWorkerMetadata(inst(), res({ env: "staging", mode }));
      const f = String(text(m.bindings, "FEATURES") ?? "").split(",");
      expect(f.filter((x) => x === "page_chat")).toHaveLength(1);
      expect(m.bindings.some((b) => b.name === "PAGE_CHAT")).toBe(false);
    }
  });

  it("staging test-hook install gets page_chat in FEATURES on create and update", () => {
    for (const mode of ["create", "update"] as const) {
      const f = featuresOf(
        { testHooks: true, appHost: "t-chat.app.test" },
        {
          env: "staging",
          mode,
          secrets:
            mode === "create"
              ? {
                  SESSION_SECRET: "s",
                  CONTENT_SIGNING_KEY: "c",
                  TEST_HOOK_KEY: "k".repeat(32),
                }
              : {},
        },
      );
      expect(f.filter((x) => x === "page_chat")).toHaveLength(1);
    }
  });

  it("prod non-test install omits page_chat from FEATURES on create and update", () => {
    for (const mode of ["create", "update"] as const) {
      expect(featuresOf({}, { env: "prod", mode })).not.toContain("page_chat");
      expect(
        featuresOf({ vars: { TIER: "team" } }, { env: "prod", mode }),
      ).not.toContain("page_chat");
    }
  });

  it("prod refuses caller-injected page_chat in FEATURES and refuses testHooks", () => {
    for (const raw of ["page_chat", "spaces,page_chat", "x, page_chat"])
      expect(() =>
        userWorkerMetadata(
          inst({ vars: { FEATURES: raw } }),
          res({ env: "prod" }),
        ),
      ).toThrow(/page_chat is staging only/);
    expect(() =>
      userWorkerMetadata(inst({ testHooks: true }), res({ env: "prod" })),
    ).toThrow(/test hooks are not allowed in prod/);
  });

  it("existing staging and t-* installs receive page_chat in FEATURES on update", () => {
    expect(
      featuresOf(
        { appHost: "existing.app.test", vars: { TIER: "team" } },
        { env: "staging", mode: "update", secrets: {} },
      ),
    ).toContain("page_chat");
    expect(
      featuresOf(
        {
          appHost: "t-existing.app.test",
          testHooks: true,
          vars: { TIER: "team" },
        },
        { env: "staging", mode: "update", secrets: {} },
      ),
    ).toContain("page_chat");
  });

  it("no standalone PAGE_CHAT var is in HOSTED_ADDED", () => {
    expect(HOSTED_ADDED).not.toContain("PAGE_CHAT");
  });
});

describe("Phase 2D: newlyBoundDoClasses and omitDoClasses", () => {
  const baseMigrations = [
    { tag: "v1", new_sqlite_classes: ["ArtifactRuntime"] },
    { tag: "v2", new_sqlite_classes: ["DirectorySync"] },
  ];
  const makeTpl = (
    extraMigrations: Record<string, unknown>[],
    extraBindings: { name: string; class_name: string }[],
  ): Template => ({
    ...tpl,
    migrations: [...baseMigrations, ...extraMigrations],
    durable_objects: {
      bindings: [
        { name: "ARTIFACT_RUNTIME", class_name: "ArtifactRuntime" },
        { name: "DIRECTORY_SYNC", class_name: "DirectorySync" },
        ...extraBindings,
      ],
    },
  });

  it("returns empty when live tag is already latest or new classes are unbound", () => {
    const unbound = makeTpl(
      [{ tag: "v3", new_sqlite_classes: ["StreamHub"] }],
      [],
    );
    expect(newlyBoundDoClasses(unbound, "v2")).toEqual([]);
    expect(newlyBoundDoClasses(unbound, "v3")).toEqual([]);
  });

  it("detects newly bound new_sqlite_classes and new_classes across multi-tag jumps", () => {
    const multi = makeTpl(
      [
        { tag: "v3", new_sqlite_classes: ["StreamHub"] },
        {
          tag: "v4",
          new_classes: ["LegacyRoom"],
          new_sqlite_classes: ["UnboundHelper"],
        },
      ],
      [
        { name: "STREAM_HUB", class_name: "StreamHub" },
        { name: "LEGACY_ROOM", class_name: "LegacyRoom" },
      ],
    );
    expect(newlyBoundDoClasses(multi, "v2")).toEqual([
      "StreamHub",
      "LegacyRoom",
    ]);
    expect(newlyBoundDoClasses(multi, "v3")).toEqual(["LegacyRoom"]);
    expect(newlyBoundDoClasses(multi, "v4")).toEqual([]);
  });

  it("refuses an unknown/foreign live migration tag", () => {
    const t = makeTpl([], []);
    expect(() => newlyBoundDoClasses(t, "v99")).toThrow(/forward-fix only/);
  });

  it("omitDoClasses strips only the target DO bindings while keeping live DOs and typed manifest invariants", () => {
    const stepA = userWorkerMetadata(
      inst(),
      res({
        template: tpl,
        doMigrationTag: "v5",
        mode: "update",
        secrets: {},
        omitDoClasses: ["StreamHub", "AssistantAgent"],
      }),
    );
    const stepB = userWorkerMetadata(
      inst(),
      res({
        template: tpl,
        doMigrationTag:
          (tpl.migrations as { tag: string }[]).at(-1)?.tag ?? null,
        mode: "update",
        secrets: {},
        assetsJwt: undefined,
        keepAssets: true,
      }),
    );
    const doClasses = (m: { bindings: Binding[] }) =>
      m.bindings
        .filter((b) => b.type === "durable_object_namespace")
        .map((b) => String(b.class_name));
    expect(doClasses(stepA)).not.toContain("StreamHub");
    expect(doClasses(stepA)).not.toContain("AssistantAgent");
    expect(doClasses(stepA)).toContain("ArtifactRuntime");
    expect(doClasses(stepA)).toContain("DocRoom");
    expect(stepA.migrations).toBeDefined();
    expect(stepA.assets.jwt).toBe("jwt");
    expect(stepA.keep_assets).toBeUndefined();

    expect(stepB.migrations).toBeUndefined();
    expect(stepB.assets.jwt).toBeUndefined();
    expect(stepB.keep_assets).toBe(true);
    expect(doClasses(stepB)).toEqual(
      expect.arrayContaining(["ArtifactRuntime", "DocRoom"]),
    );

    expectReleaseBindings(stepA.bindings);
    expectReleaseBindings(stepB.bindings);
  });
});
