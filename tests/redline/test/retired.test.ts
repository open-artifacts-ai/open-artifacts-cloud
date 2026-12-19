import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { pinnedContract } from "../../../packages/provision/contract/read.ts";
import { loadManifest } from "../src/reporter.ts";
import {
  citedTestGaps,
  HOSTED_MATRIX_CI,
  hostedContractCiGaps,
  hostedMatrixCiGaps,
  RETIRED,
  retiredGaps,
} from "../src/retired.ts";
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
    const r = RETIRED.find((x) => x.name.startsWith("scheduler"));
    const c = r?.coveredBy[0];
    if (!r || !c?.test) throw new Error("no cited test");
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
      40,
    );
    const retiredActive = probeCases().filter((p) =>
      RETIRED_SURFACE_NAMES.has(p.name),
    ).length;
    expect(RETIRED_SURFACE_NAMES.size).toBe(205);
    // 79 non-surface retired cases plus every still-present retired surface probe
    // (dropping a retired route in public removes it from probeCases() cleanly).
    expect(SPLIT_RETIRED).toHaveLength(79 + retiredActive);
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
    // P4 and P12 have no named PR test for every leg: kept live.
    for (const id of [
      "P4",
      "P12",
      "P15",
      "P20",
      "P21",
      "P22",
      "P23",
      "P25",
      "P29",
      "P31",
      "P32",
      "P34",
      "P45",
      "P52",
      "P53",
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
        expect(c.test, `${r.name}: ${c.file}`).toBeTruthy();
  });

  it("refuses a citation that names no test", () => {
    const [r] = SPLIT_RETIRED;
    if (!r) throw new Error("no retired case");
    const c = r.coveredBy[0];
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
      )?.coveredBy.map((c) => c.test);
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

  it("robots.txt citation resolves on both pre- and post-#5186 titles, and flags unlisted renames", () => {
    const f = "apps/server/test/skeleton.test.ts";
    const oldTitle =
      "robots.txt on the app host: only the agent guides are open";
    const newTitle =
      "robots.txt on the app host: only the agent guides are open, including /skill/*.md";
    const withSkeleton = (fn: (t: string) => string) =>
      retiredGaps(manifest(), (p) =>
        p === f ? fn(readRepoFile(p) ?? "") : readRepoFile(p),
      );
    expect(withSkeleton((t) => t)).toEqual([]);
    expect(
      withSkeleton((t) =>
        t.includes(newTitle)
          ? t.replaceAll(newTitle, oldTitle)
          : t.replaceAll(oldTitle, newTitle),
      ),
    ).toEqual([]);
    const unlisted = withSkeleton((t) =>
      t.replaceAll(newTitle, "renamed").replaceAll(oldTitle, "renamed"),
    );
    expect(unlisted).toContain(
      `live/guard.test.ts > agent guides > a: /llms.txt is on the app host only; robots.txt opens only the guides: no test "${newTitle}" under "skeleton" in ${f}`,
    );
    expect(unlisted).toContain(
      `live/guard.test.ts > agent guides > a: /llms.txt is on the app host only; robots.txt opens only the guides: no test "${newTitle}" in ${f}`,
    );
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

  it("checks the pinned PR and merge queue workflows for every hosted citation", () => {
    const real = readRepoFile(HOSTED_MATRIX_CI.file);
    expect(hostedMatrixCiGaps(real)).toEqual([]);
    if (!pinnedContract().legacy)
      expect(hostedContractCiGaps(real)).toEqual([]);
    expect(
      retiredGaps(manifest(), (path) =>
        path === HOSTED_MATRIX_CI.file ? null : readRepoFile(path),
      ),
    ).toContainEqual(expect.stringContaining("hosted matrix check"));
    expect(hostedMatrixCiGaps("jobs: [")).toHaveLength(1);
  });

  // #874. Change IDs, matrix axis, formatting and ordering independently
  // from the live workflow. Each negative removes an actual obligation.
  const matrix = () => ({
    on: ["merge_group", "pull_request"],
    jobs: {
      "renamed-suite": {
        "runs-on": "ubuntu-latest",
        strategy: { matrix: { variant: ["hosted", "default"] } },
        steps: [
          {
            run: "pnpm   --filter @oa/server run test:authz:hosted\n",
            if: "steps.release.outputs.release_only!='true' && matrix.variant=='hosted' && steps.docs.outputs.docs_only != 'true'",
            "continue-on-error": false,
          },
        ],
      },
      verify: {
        "runs-on": "ubuntu-latest",
        needs: "renamed-suite",
        if: "always()",
        steps: [
          {
            env: { OUTCOME: "${{needs.renamed-suite.result}}" },
            run: 'test "$OUTCOME" = success',
          },
        ],
      },
    },
  });
  it("accepts equivalent named, included and unsharded runs", () => {
    const config = matrix();
    expect(hostedMatrixCiGaps(stringify(config))).toEqual([]);
    expect(
      hostedMatrixCiGaps(
        stringify({
          ...config,
          on: {
            merge_group: { types: ["checks_requested"] },
            pull_request: { types: ["synchronize", "reopened", "opened"] },
          },
        }),
      ),
    ).toEqual([]);
    const run = config.jobs["renamed-suite"];
    Object.assign(run.strategy, {
      matrix: { include: [{ variant: "hosted" }, { variant: "default" }] },
    });
    expect(hostedMatrixCiGaps(stringify(config))).toEqual([]);
    Object.assign(run, { strategy: undefined });
    run.steps[0].if = "${{ steps.ro.outputs.release_only != 'true' }}";
    expect(
      hostedMatrixCiGaps(stringify({ on: config.on, jobs: { direct: run } })),
    ).toEqual([]);
  });

  it("rejects skipped, disguised, missing and non-blocking hosted runs", () => {
    type Config = ReturnType<typeof matrix>;
    const cases: ((
      config: Config,
      shard: Config["jobs"]["renamed-suite"],
      rollup: Config["jobs"]["verify"],
    ) => unknown)[] = [
      (c) => c.on.pop(),
      (c) => c.on.shift(),
      (c) =>
        Object.assign(c, {
          on: { pull_request: { paths: ["docs/**"] }, merge_group: null },
        }),
      (_, s) => s.strategy.matrix.variant.shift(),
      (_, s) =>
        Object.assign(s.strategy.matrix, { exclude: [{ variant: "hosted" }] }),
      (_, s) => Object.assign(s, { if: "github.event_name == 'push'" }),
      (_, s) => Object.assign(s, { "continue-on-error": "${{ true }}" }),
      (_, s) => {
        s.steps[0]["continue-on-error"] = true;
      },
      (_, s) => {
        s.steps[0].if = "matrix.other == 'hosted'";
      },
      (_, s) => {
        s.steps[0].if += " && github.event_name == 'push'";
      },
      (_, s) => {
        s.steps[0].if = "${{ false }}";
      },
      (_, s) => {
        s.steps[0].run = "echo " + s.steps[0].run;
      },
      (_, s) => {
        s.steps[0].run = "echo ignored # " + s.steps[0].run;
      },
      ...[" || true", "; true", " | tee log", " &", "\ntrue"].map(
        (tail) => (_: Config, s: Config["jobs"]["renamed-suite"]) => {
          s.steps[0].run = s.steps[0].run.trim() + tail;
        },
      ),
      (c) => Object.assign(c.jobs, { verify: undefined }),
      (_, __, v) => {
        v.needs = "unrelated";
      },
      (_, __, v) => {
        v.if = "success()";
      },
      (_, __, v) => Object.assign(v, { "continue-on-error": true }),
      (_, __, v) => Object.assign(v.steps[0], { "continue-on-error": true }),
      (_, __, v) => Object.assign(v.steps[0], { if: "false" }),
      (_, __, v) => {
        v.steps[0].env.OUTCOME = "${{ needs.unrelated.result }}";
      },
      (_, __, v) => {
        v.steps[0].run = 'echo "$OUTCOME"';
      },
      (_, __, v) => {
        v.steps[0].run += " || true";
      },
      (_, __, v) => {
        v.steps[0].run = '[ "$OTHER" = success ]';
      },
    ];
    for (const change of cases) {
      const c = matrix();
      change(c, c.jobs["renamed-suite"], c.jobs.verify);
      expect(hostedMatrixCiGaps(stringify(c)), String(change)).toHaveLength(1);
    }
  });

  it("requires the public drift and disposition check to use the PR or merge-group base", () => {
    const c = matrix();
    const step = {
      run: "pnpm check-hosted-contract",
      env: {
        BASE_SHA:
          "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}",
      },
    };
    Object.assign(c.jobs["renamed-suite"], {
      strategy: undefined,
      steps: [step],
    });
    expect(hostedContractCiGaps(stringify(c))).toEqual([]);
    step.env.BASE_SHA = "${{ github.event.pull_request.base.sha }}";
    expect(hostedContractCiGaps(stringify(c))).toHaveLength(1);
  });
});
