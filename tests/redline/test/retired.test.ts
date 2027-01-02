import { describe, expect, it } from "vitest";
import { loadManifest } from "../src/reporter.ts";
import { citedTestGaps, RETIRED, retiredGaps } from "../src/retired.ts";
import { SPLIT_RETIRED } from "../src/retired-split.ts";
import { RETIRED_SURFACE_NAMES } from "../src/retired-surface-names.ts";
import { probeCases, readRepoFile, resolveCitations } from "../src/surfaces.ts";

const manifest = () => {
  const loaded = loadManifest();
  if (!loaded) throw new Error("missing required manifest");
  return loaded.cases;
};

describe("retired live cases (#1235)", () => {
  it("none is in the manifest, and every replacement resolves", () => {
    expect(retiredGaps(manifest(), readRepoFile)).toEqual([]);
  });

  it("each names the failure it guarded (a failure-model id) or none", () => {
    // #1235's 17, plus cloud #264 step 2's (src/retired-split.ts).
    expect(RETIRED).toHaveLength(17 + SPLIT_RETIRED.length);
    for (const r of RETIRED) {
      expect(r.guards).toMatch(/^(none|[A-Z]+-\d+)$/);
      expect(r.coveredBy.length).toBeGreaterThan(0);
    }
  });

  it("flag a retired case put back in the manifest", () => {
    const [r] = RETIRED;
    if (!r) throw new Error("no retired case");
    expect(
      retiredGaps(
        [...manifest(), { file: r.file, name: r.name }],
        readRepoFile,
      ),
    ).toContain(`retired but still required: ${r.file} > ${r.name}`);
  });

  it("flag a replacement whose test was renamed", () => {
    const r = RETIRED.find((x) =>
      x.name.startsWith("credentials > A's admin PAT"),
    );
    const c = r?.coveredBy[0];
    if (!r || !c || !("file" in c) || !c.test) throw new Error("no cited test");
    const test = c.test;
    const gaps = retiredGaps(manifest(), (p) =>
      p === c.file
        ? (readRepoFile(p) ?? "").replaceAll(test, "renamed")
        : readRepoFile(p),
    );
    expect(gaps).toContain(
      `${r.file} > ${r.name}: no test "${test}" in ${c.file}`,
    );
  });

  it("cloud #264 step 2: every retired case is out of the manifest, and the nightly and smoke cases stay", () => {
    const m = manifest();
    const has = (file: string, name: string) =>
      m.some((c) => c.file === file && c.name === name);
    // Public pins can add surfaces. Only the reviewed cases retire.
    expect(m.filter((c) => c.file !== "live/surfaces.test.ts")).toHaveLength(
      30,
    );
    const retiredActive = probeCases().filter((p) =>
      RETIRED_SURFACE_NAMES.has(p.name),
    ).length;
    expect(RETIRED_SURFACE_NAMES.size).toBe(205);
    // 90 non-surface retired cases (79 from #264 + 11 dedicated-only probes retired
    // in cloud #990) plus every still-present retired surface probe
    // (dropping a retired route in public removes it from probeCases() cleanly).
    expect(SPLIT_RETIRED).toHaveLength(90 + retiredActive);
    for (const r of SPLIT_RETIRED)
      expect(has(r.file, r.name), r.name).toBe(false);
    for (const [file, name] of [
      [
        "live/guard.test.ts",
        "credentials (harness smoke) > A's admin PAT at B: /api/v1/me",
      ],
      [
        "live/guard.test.ts",
        "credentials (harness smoke) > A's session cookie at B: /api/v1/me",
      ],
      [
        "live/credentials.test.ts",
        "credentials > A's MCP OAuth access token at B: /mcp tools/list",
      ],
      [
        "live/credentials.test.ts",
        "credentials > OAuth tokens do not cross between /mcp and /memory/mcp (401)",
      ],
      [
        "live/credentials.test.ts",
        "credentials > A's signed content URL at B's content host",
      ],
      // No single named PR test yet: kept live.
      [
        "live/credentials.test.ts",
        "credentials > B's private artifact id fetched with A's credentials at A: 404",
      ],
      [
        "live/edge.test.ts",
        "unmapped host > unmapped names get the generic 404, never an install",
      ],
      [
        "live/edge.test.ts",
        "unmapped host > a deleted install's old host gets the generic 404",
      ],
      [
        "live/surfaces.test.ts",
        "surface probes (cross-install) > artifact mcp get_artifact [oauth]",
      ],
      [
        "live/surfaces.test.ts",
        "surface probes (cross-install) > org DELETE /api/v1/oauth-clients/:grantId [session]",
      ],
    ] as const)
      expect(has(file, name), name).toBe(true);
    // Kept live provisioning probes under SHARED_ONLY (cloud #990).
    for (const id of [
      "P4",
      "P6",
      "P12",
      "P24",
      "P25",
      "P27",
      "P28",
      "P29",
      "P34",
      "P36",
      "P38",
      "P54",
    ])
      expect(
        m.some((c) => c.name.startsWith(`provisioning > ${id}: `)),
        id,
      ).toBe(true);
    expect(m.filter((c) => c.file === "live/bus.test.ts")).toHaveLength(2);
  });

  it("every citation names its test: file, describe and test name", () => {
    for (const r of RETIRED)
      for (const c of r.coveredBy)
        if ("file" in c) expect(c.test, `${r.name}: ${c.file}`).toBeTruthy();
  });

  it("refuses a citation that names no test", () => {
    const r = SPLIT_RETIRED.find((r) => r.coveredBy.some((c) => "file" in c));
    if (!r) throw new Error("no retired case");
    const c = r.coveredBy.find((c) => "file" in c);
    if (!c) throw new Error("no citation");
    const saved = c.test;
    try {
      delete (c as { test?: string }).test;
      expect(retiredGaps(manifest(), readRepoFile)).toContain(
        `${r.file} > ${r.name}: a citation names no test (${c.file} "${c.describe}")`,
      );
    } finally {
      (c as { test?: string }).test = saved;
    }
  });

  it("P43 and P44 cite a named test for each of their legs", () => {
    const of = (id: string) =>
      SPLIT_RETIRED.find((r) =>
        r.name.startsWith(`provisioning > ${id}: `),
      )?.coveredBy.map((c) => ("file" in c ? c.test : undefined));
    expect(of("P43")).toEqual([
      "no session, cross-site: 200 bounce page to the same URL plus b=1",
      "no session with b=1, or same-origin: the sign-in page links /auth/start with the query, b dropped",
    ]);
    expect(of("P44")).toEqual([
      "loopback with a port and the exact MCP_REDIRECT_URIS entry are accepted",
      "refuses %s with invalid_redirect_uri, counted in oauth_register",
    ]);
  });
});

describe("a skipped test is no replacement (cloud #264 step 2)", () => {
  const file = "x.test.ts";
  const gaps = (text: string, describe = "outer", test = "the case") =>
    citedTestGaps("r", { file, describe, test }, text);

  it("an enabled test under its describe resolves", () => {
    expect(
      gaps('describe("outer", () => {\n  it("the case", () => {});\n});\n'),
    ).toEqual([]);
  });

  it("it.skip, it.todo, xit, skipIf and runIf on the test itself are no replacement", () => {
    for (const head of [
      'it.skip("the case"',
      'it.todo("the case"',
      'xit("the case"',
      'it.skipIf(x)("the case"',
      'it.runIf(CI)("the case"',
      'it.concurrent.skip("the case"',
    ])
      expect(
        gaps(`describe("outer", () => {\n  ${head}, () => {});\n});\n`),
        head,
      ).toEqual(['r: the cited test "the case" in x.test.ts is skipped']);
  });

  it("a skip anywhere up the describe chain is no replacement", () => {
    const text = [
      'describe.skip("outer", () => {',
      '  describe("middle", () => {',
      '    it("the case", () => {});',
      "  });",
      "});",
      "",
    ].join("\n");
    expect(gaps(text)).toEqual([
      'r: the cited test "the case" in x.test.ts is skipped',
    ]);
    expect(gaps(text.replace("describe.skip", "xdescribe"))).toHaveLength(1);
    expect(gaps(text.replace("describe.skip", "describe"))).toEqual([]);
  });

  it("generated rows count: describe.each and it.each keep their template titles", () => {
    const text = [
      'describe("outer", () => {',
      '  describe.each(ROWS.filter((s) => !off(s)).map((s) => ({ ...s })))("$name", (s) => {',
      "    it.concurrent.each(CALLERS.map((c) => [c]))(",
      '      "%s",',
      "      async () => {},",
      "    );",
      "  });",
      "});",
      "",
    ].join("\n");
    expect(gaps(text, "outer", "%s")).toEqual([]);
    expect(
      gaps(
        text.replace("describe.each(", "describe.skip.each("),
        "outer",
        "%s",
      ),
    ).toHaveLength(1);
  });

  it("a test under another describe, or none, is not the cited one", () => {
    const text =
      'describe("other", () => {\n  it("the case", () => {});\n});\nit("the case", () => {});\n';
    expect(gaps(text)).toEqual([
      'r: no test "the case" under "outer" in x.test.ts',
    ]);
  });

  it("testAliases accept an explicit transition title while keeping skips and renames strict", () => {
    const c = {
      file,
      describe: "outer",
      test: "new title",
      testAliases: ["old title"],
    };
    const withTitle = (head: string) =>
      `describe("outer", () => {\n  ${head}, () => {});\n});\n`;
    expect(citedTestGaps("r", c, withTitle('it("new title"'))).toEqual([]);
    expect(citedTestGaps("r", c, withTitle('it("old title"'))).toEqual([]);
    expect(
      resolveCitations([["r", [c]]], () => withTitle('it("old title"')),
    ).toEqual([]);
    expect(citedTestGaps("r", c, withTitle('it.skip("old title"'))).toEqual([
      'r: the cited test "new title" in x.test.ts is skipped',
    ]);
    expect(citedTestGaps("r", c, withTitle('it("unrelated"'))).toEqual([
      'r: no test "new title" under "outer" in x.test.ts',
    ]);
    expect(
      resolveCitations([["r", [c]]], () => withTitle('it("unrelated"')),
    ).toEqual(['r: no test "new title" in x.test.ts']);
  });

  it("on the real files: P44's cited test, or its whole suite, skipped is a gap", () => {
    const f = "apps/provisioning/test/oauth.test.ts";
    const skip = (fn: (t: string) => string) =>
      retiredGaps(manifest(), (p) =>
        p === f ? fn(readRepoFile(p) ?? "") : readRepoFile(p),
      );
    const p44 = (g: string[]) =>
      g.filter((x) => x.includes("P44") && x.includes("is skipped"));
    expect(p44(skip((t) => t))).toEqual([]);
    expect(
      p44(
        skip((t) => t.replace(/\bit(\(\s*"loopback with a port)/, "it.skip$1")),
      ),
    ).toHaveLength(1);
    expect(
      p44(
        skip((t) =>
          t.replace(
            'describe("DCR (/oauth/register)"',
            'describe.skip("DCR (/oauth/register)"',
          ),
        ),
      ),
    ).toHaveLength(2);
  });
});

describe("public contract proofs", () => {
  const provenInvariants = [
    "contract.pr_check_required",
    "authz.hosted_matrix_required",
    "authz.surface_matrix_coverage",
    "authz.foreign_pat_refused",
    "llms.app_host_only",
    "robots.app_guides_only",
    "robots.content_disallow_all",
    "routes.api_404_json",
  ];
  const read = (file: string) => {
    if (file.startsWith(".github/") || file.startsWith("apps/server/"))
      throw new Error(file);
    return readRepoFile(file);
  };
  it("reads only cloud citations before and after the export", () => {
    expect(retiredGaps(manifest(), read, {})).toEqual([]);
    expect(retiredGaps(manifest(), read, { provenInvariants })).toEqual([]);
  });
  it.each(provenInvariants)(
    "requires %s when proofs are exported",
    (missing) => {
      expect(
        retiredGaps(manifest(), read, {
          provenInvariants: provenInvariants.filter((id) => id !== missing),
        }),
      ).toContainEqual(
        expect.stringContaining(`missing provenInvariants entry ${missing}`),
      );
    },
  );
  it("rejects malformed or absent replacements even before the export", () => {
    for (const invariant of ["", "invalid", "bad.ID", "a..b"])
      expect(
        resolveCitations([["x", [{ invariant }]]], read, {}),
      ).toContainEqual(expect.stringContaining("invalid invariant"));
    expect(resolveCitations([["x", []]], read, {})).toContain(
      "x: no covering test",
    );
  });
});
