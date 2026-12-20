import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ID_TOKEN_CASES,
  ID_TOKEN_DESCRIBE,
  NEEDS_CAPTURE,
  suiteSha,
} from "../src/capture.ts";
import {
  ACCEPTED_UNPROVEN,
  applyManifest,
  BREACH_MARK,
  buildReport,
  type CaseResult,
  exitCode,
  formatReport,
  gateOn,
  gatePasses,
  LEVELS,
  type Level,
  label,
  labelOf,
  levelOf,
  MEMORY_MCP_CASE,
  MEMORY_MCP_FLAG_OFF_REASON,
  MEMORY_MCP_PRE_MIN_REASON,
  NIGHTLY_NA_FILE,
  NIGHTLY_NA_REASON,
  NO_PROD_CASES,
  NO_PROD_REASON,
  PRE_PROD_GUARD,
  PRE_PROD_GUARD_REASON,
  PRE_PROD_NA,
  PRE_PROD_REASON,
  proof,
  type Report,
  redactReason,
  runKindOf,
} from "../src/report.ts";
import { bindingOf, loadManifest } from "../src/reporter.ts";
import { SMOKE_CASES } from "../src/smoke.ts";
import { SURFACES_FILE, surfaceManifestCases } from "../src/surfaces.ts";

const c = (name: string, level: Level, reason?: string): CaseResult => ({
  name,
  level,
  ...(reason ? { reason } : {}),
});

describe("redactReason", () => {
  // Every input the review found leaking, with the secret that must go and
  // what must stay readable.
  const cases: [input: string, secret: string, keeps: string][] = [
    ["code 4%2F0AeanS0aXyz at B", "0AeanS0aXyz", "at B"],
    ["code=4%2F0AeanS0aXyz&state=x refused", "0AeanS0aXyz", "refused"],
    ["signed in as alice%40tenant.com", "alice", "signed in as [email]"],
    ["?login_hint=alice%40tenant.com&hd=x", "alice", "login_hint=[redacted]"],
    ["(state=Zq3kL9aBxYzQ)", "Zq3kL9aBxYzQ", "(state=[redacted])"],
    ["state:Zq3kL9aBxYzQ wrong", "Zq3kL9aBxYzQ", "state:[redacted] wrong"],
    ['{"state":"Zq3kL9aBxYzQ"}', "Zq3kL9aBxYzQ", '"state":"[redacted]"'],
    [
      "Cookie: session=s3cr3tv4l; other=zz9q",
      "s3cr3tv4l",
      "Cookie: session=[redacted]; other=[redacted]",
    ],
    ["Set-Cookie: sid=s3cr3tv4l; Path=/", "s3cr3tv4l", "sid=[redacted]"],
    [
      "sent __Secure-x=s3cr3tv4l to B",
      "s3cr3tv4l",
      "__Secure-x=[redacted] to B",
    ],
    ["token ya29.short at B", "ya29.short", "token [token] at B"],
    ["refresh 1//0gshort at B", "0gshort", "refresh [token] at B"],
    ["nonce 9fK2_aB3cD mismatch", "9fK2_aB3cD", "nonce [redacted] mismatch"],
    ['"id_token": "abc.def.ghi"', "abc.def", '"id_token": "[redacted]"'],
  ];
  for (const [input, secret, keeps] of cases)
    it(`redacts ${JSON.stringify(input)}`, () => {
      const out = redactReason(input);
      expect(out).not.toContain(secret);
      expect(out).toContain(keeps);
    });

  it("leaves a plain leg reason readable", () => {
    const r =
      "A's credential at B (rl-b; expected refused at sign-in (error=tenant, no session)): rl-b did not refuse the sign-in (status 302, body sha256:0011223344556677 (0 bytes); to /sign-in?error=failed)";
    expect(redactReason(r)).toBe(r);
  });
});

describe("levelOf", () => {
  it("passed without a mark is pass; a mark sets the level", () => {
    expect(levelOf("passed", {}).level).toBe("pass");
    for (const l of [
      "staging-only",
      "not-applicable",
      "unproven-live",
    ] as const)
      expect(levelOf("passed", { redline: { level: l, reason: "r" } })).toEqual(
        { level: l, reason: "r" },
      );
  });

  it("a failure wins over a mark; skipped and pending are never pass", () => {
    expect(
      levelOf("failed", { redline: { level: "staging-only", reason: "r" } })
        .level,
    ).toBe("fail");
    expect(levelOf("skipped", {}).level).toBe("not-applicable");
    expect(levelOf("pending", {}).level).toBe("fail");
  });

  it("a failure on infra errors only is infra; any other error makes it fail", () => {
    const t = { message: "infra: setup publish timed out after 60s on rl-b" };
    expect(levelOf("failed", {}, [t])).toEqual({
      level: "infra",
      reason: t.message,
    });
    expect(levelOf("failed", {}, [t, { message: "boom" }]).level).toBe("fail");
    expect(levelOf("failed", {}, []).level).toBe("fail");
  });

  it("one infra case with every other case passing fails the gate", () => {
    const r = buildReport([
      c("a", "pass"),
      c("b", "pass"),
      c("c", "infra", "infra: setup publish timed out after 60s on rl-b"),
    ]);
    expect(r.gate.passed).toBe(false);
    expect(r.counts.infra).toBe(1);
    expect(r.gate.reason).toBe('1 of 3 cases are not "pass" (1 infra)');
    expect(formatReport(r)).toContain(
      "[infra] c (infra: setup publish timed out after 60s on rl-b)",
    );
    expect(exitCode(r, true)).toBe(1);
    expect(exitCode(r, false)).toBe(1);
  });

  it("a pacing wait that overran the case budget is infra, and every other case passing still fails the gate", async () => {
    const { guardedFetch } = await import("../src/rl-anon.ts");
    const f = guardedFetch((async () => new Response("ok")) as typeof fetch, {
      targets: [
        {
          name: "rl-a",
          installId: "iaaaaaaaaaaa",
          app: "https://rl-a.open-artifacts-staging.app",
          content: "https://rl-a.open-artifacts-staging.page",
        },
      ],
      claim: () => new Promise<void>(() => {}),
      waitBudgetMs: 20,
    });
    const err = await f("https://rl-a.open-artifacts-staging.app/oauth/token", {
      method: "POST",
    }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/^infra: pacing: this case has waited/);
    const { level, reason } = levelOf("failed", {}, [err as Error]);
    expect(level).toBe("infra");
    const cases = [c("a", "pass"), c("b", "pass"), c("w", level, reason)];
    expect(gatePasses(cases)).toBe(false);
    const r = buildReport(cases);
    expect(r.gate.passed).toBe(false);
    expect(r.counts.infra).toBe(1);
    expect(exitCode(r, true)).toBe(1);
    expect(exitCode(r, false)).toBe(1);
  });

  it("proof() writes the mark on the task meta", () => {
    const ctx = {
      task: {
        meta: {} as { redline?: { level: "unproven-live"; reason: string } },
      },
    };
    proof(ctx, "unproven-live", "needs a real tenant");
    expect(ctx.task.meta.redline).toEqual({
      level: "unproven-live",
      reason: "needs a real tenant",
    });
  });
});

describe("gate", () => {
  it("passes only when every case is pass", () => {
    expect(gatePasses([c("a", "pass"), c("b", "pass")])).toBe(true);
    for (const l of LEVELS.filter((x) => x !== "pass"))
      expect(gatePasses([c("a", "pass"), c("b", l)]), l).toBe(false);
  });

  // #1012 (design 5.8): only the frozen prod-host probes, only with the
  // not-resolved reason, count as a pass before the prod deploy.
  it("accepts a pre-prod not-applicable only for the frozen prod-host probes", () => {
    expect(PRE_PROD_NA).toEqual(["P7", "P46"]);
    expect(Object.isFrozen(PRE_PROD_NA)).toBe(true);
    const na = (
      name: string,
      reason = PRE_PROD_REASON,
      file = "live/provisioning.test.ts",
    ): CaseResult => ({
      name,
      file,
      level: "not-applicable",
      reason,
    });
    const ok = c("a", "pass");
    expect(
      gatePasses([
        ok,
        na("provisioning > P7: staging OIDC against prod /v1/me: 401"),
      ]),
    ).toBe(true);
    expect(
      gatePasses([
        ok,
        na("provisioning > P46: staging OIDC on prod /mcp: 401"),
      ]),
    ).toBe(true);
    for (const bad of [
      na("provisioning > P29: self-serve"),
      na("provisioning > P70: lookalike"),
      na("provisioning > P7: x", "dispatch runs only"),
      na("provisioning > P7: x", PRE_PROD_REASON, "live/live.test.ts"),
      { ...na("provisioning > P7: x"), level: "unproven-live" as const },
    ])
      expect(gatePasses([ok, bad]), JSON.stringify(bad)).toBe(false);
  });

  // The unproven-live cases a non-live in-repo test covers, frozen by exact
  // name and reason.
  describe("accepted unproven-live", () => {
    const NOT_CONFIGURED =
      "REDLINE_STG_PROVISIONER is not configured (the provisioner is not deployed)";
    const NAMES = [
      "provisioning > P29: SIGNUPS_ENABLED=test-users: test user b self-serve create reaches done; delete leaves it deleting",
      "provisioning > P30: dispatch only: 5 callbacks with a forged flow cookie are refused; signin_refused_burst opens",
      "sign-in: ID tokens > an ID token with hd of A at B's callback: no session",
      "sign-in: ID tokens > A's code and broker state at B: no session",
      "provisioner > a replayed signup creates nothing new",
      "provisioner > a signup for a taken slug fails cleanly",
      MEMORY_MCP_CASE.name,
    ];
    const REASONS = [
      "a run can't purge a self-serve install, which is what frees its claim (#1046: freeing proven live on staging 2026-11-10)",
      "5 forged callbacks refused; the alert is not readable by O (R27 and other actors' R17 rows are 403)",
      NEEDS_CAPTURE,
      NEEDS_CAPTURE,
      NOT_CONFIGURED,
      NOT_CONFIGURED,
      MEMORY_MCP_FLAG_OFF_REASON,
    ];
    const listed = () =>
      ACCEPTED_UNPROVEN.map((e) => c(e.name, "unproven-live", e.reason));
    const ok = c("a", "pass");

    it("is exactly the seven, frozen, each citing a test file", () => {
      expect(ACCEPTED_UNPROVEN).toHaveLength(7);
      expect(ACCEPTED_UNPROVEN.map((e) => e.name)).toEqual(NAMES);
      expect(ACCEPTED_UNPROVEN.map((e) => e.reason)).toEqual(REASONS);
      expect(Object.isFrozen(ACCEPTED_UNPROVEN)).toBe(true);
      for (const e of ACCEPTED_UNPROVEN) {
        expect(Object.isFrozen(e)).toBe(true);
        expect(e.evidence).toMatch(/test\.ts "[^"]+"/);
      }
    });

    it("the ID-token entries are the capture cases with the needs-capture reason", () => {
      expect(NAMES.slice(2, 4)).toEqual(
        Object.values(ID_TOKEN_CASES).map((n) => `${ID_TOKEN_DESCRIBE} > ${n}`),
      );
    });

    it("the gate passes with exactly these unproven, and says so", () => {
      const r = buildReport([ok, ...listed()]);
      expect(r.gate).toEqual({
        passed: true,
        reason: "every case passed but 7 accepted unproven-live",
      });
      expect(exitCode(r, true)).toBe(0);
    });

    it("a listed name and reason in another live file is not accepted", () => {
      for (const e of ACCEPTED_UNPROVEN) {
        const here = {
          ...c(e.name, "unproven-live", e.reason),
          file: `live/${e.file}`,
        };
        const elsewhere = { ...here, file: "live/copied.test.ts" };
        expect(gatePasses([ok, here])).toBe(true);
        expect(gatePasses([ok, elsewhere])).toBe(false);
      }
      expect(ACCEPTED_UNPROVEN.map((e) => e.file)).toEqual([
        "provisioning.test.ts",
        "provisioning.test.ts",
        "signin.test.ts",
        "signin.test.ts",
        "provisioner.test.ts",
        "provisioner.test.ts",
        "credentials.test.ts",
      ]);
    });

    it("any other unproven-live fails the gate", () => {
      for (const bad of [
        c(NAMES[0] as string, "unproven-live", "an older P29 reason"),
        c(NAMES[0] as string, "unproven-live", "something else"),
        c(`${NAMES[1]} `, "unproven-live", REASONS[1]),
        c(NAMES[2] as string, "unproven-live"),
        // P35 left red-line (#1260): its old unproven is no longer accepted.
        c(
          "provisioning > P35: reachable path: a Worker without a route fetches rl-a /healthz",
          "unproven-live",
          "needs a Worker with no route (spike S7); the runner cannot stand in for it",
        ),
      ]) {
        const r = buildReport([ok, ...listed(), bad]);
        expect(r.gate.passed, JSON.stringify(bad)).toBe(false);
        expect(r.gate.reason).toBe(
          '1 of 9 cases are not "pass"; 7 accepted unproven-live',
        );
      }
    });

    it("cloud #202: the hosted bus cases are not accepted: a fail or an infra on either gates, and a breach always does", () => {
      const BUS = [
        "bus > rl-busa's machine token at rl-busb: /bus/connect is 401 unauthorized, never 101; 101 at rl-busa; rl-busb's machines and roster unchanged; its content host never upgrades it",
        "bus > suspend rl-busb: its daemon socket closes within 30 s with 4403, reconnects at 10, 60 and 125 s get dispatch's paused answer and never 101, rl-busa's socket stays open; after the resume the same token connects, the pending mail is there and the hub is intact",
      ];
      for (const name of BUS) {
        expect(ACCEPTED_UNPROVEN.some((e) => e.name === name)).toBe(false);
        for (const level of ["fail", "infra", "unproven-live"] as const) {
          const red: CaseResult = {
            name,
            file: "live/bus.test.ts",
            level,
            reason: "infra: bus pair bring-up: rl-busb create: job failed",
          };
          const r = buildReport([ok, red]);
          expect(r.counts[level], level).toBe(1);
          expect(r.cases[1]?.level).toBe(level);
          expect(r.gate.passed, level).toBe(false);
          expect(gatePasses([ok, red]), level).toBe(false);
          expect(exitCode(r, true), level).not.toBe(0);
        }
        const breach: CaseResult = {
          name,
          file: "live/bus.test.ts",
          level: "fail",
          reason: `${BREACH_MARK} rl-busb upgraded rl-busa's machine token (101)`,
        };
        expect(gatePasses([ok, breach])).toBe(false);
        expect(
          gatePasses([ok, { ...breach, level: "pass", reason: undefined }]),
        ).toBe(true);
      }
    });

    it("a listed case at another level fails the gate", () => {
      for (const level of ["fail", "not-applicable", "staging-only"] as const)
        expect(
          gatePasses([ok, c(NAMES[1] as string, level, REASONS[1])]),
          level,
        ).toBe(false);
      const r = buildReport([ok, c(NAMES[1] as string, "fail", REASONS[1])]);
      expect(formatReport(r)).toContain(`Not pass:\n  [fail] ${NAMES[1]}`);
    });

    it("the text lists them under their own section with the evidence, not under Not pass", () => {
      const r = buildReport([
        ok,
        ...listed(),
        c("prodClean", "fail", "status 404"),
      ]);
      const t = formatReport(r);
      const [notPass, rest] = t.split("Accepted unproven-live:\n");
      expect(notPass).toContain("Not pass:\n  [fail] prodClean (status 404)\n");
      for (const e of ACCEPTED_UNPROVEN) {
        expect(notPass).not.toContain(e.name);
        expect(rest).toContain(
          `  ${e.name} (${e.reason})\n      evidence: ${e.evidence}\n`,
        );
      }
      expect(t).toContain(
        'Gate: FAIL (1 of 9 cases are not "pass"; 7 accepted unproven-live)',
      );
    });
  });

  // The guard's prod-clean case: exact file, exact name, exact reason.
  it("accepts the guard's pre-prod not-applicable only as frozen", () => {
    expect(PRE_PROD_GUARD).toEqual({
      file: "live/guard.test.ts",
      name: "guard > prod is clean (no test hooks on any prod install)",
    });
    expect(Object.isFrozen(PRE_PROD_GUARD)).toBe(true);
    const g: CaseResult = {
      ...PRE_PROD_GUARD,
      level: "not-applicable",
      reason: PRE_PROD_GUARD_REASON,
    };
    const ok = c("a", "pass");
    expect(gatePasses([ok, g])).toBe(true);
    const r = buildReport([ok, g]);
    expect(r.nonPass).toEqual([g]);
    expect(formatReport(r)).toContain(
      `[not-applicable] ${PRE_PROD_GUARD.name} (${PRE_PROD_GUARD_REASON})`,
    );
    const { file: _f, ...noFile } = g;
    for (const bad of [
      { ...g, file: "live/provisioning.test.ts" },
      { ...g, file: "live/live.test.ts" },
      { ...g, file: "x/live/guard.test.ts" },
      noFile,
      { ...g, name: `${g.name} ` },
      {
        ...g,
        name: "guard > both targets report ok, testHooks: true and their own installId",
      },
      { ...g, reason: PRE_PROD_REASON },
      { ...g, reason: "local mode" },
      { ...g, level: "unproven-live" as const },
      { ...g, level: "fail" as const },
      // The guard reason never widens the P7/P46 rule either.
      {
        name: "provisioning > P7: x",
        file: "live/provisioning.test.ts",
        level: "not-applicable" as const,
        reason: PRE_PROD_GUARD_REASON,
      },
    ])
      expect(gatePasses([ok, bad]), JSON.stringify(bad)).toBe(false);
  });

  // #3847: /mcp <-> /memory/mcp isolation pre-0.400.0 not-applicable: exact file, name and reason.
  it("accepts the #3847 pre-0.400.0 not-applicable only as frozen", () => {
    expect(MEMORY_MCP_CASE).toEqual({
      file: "live/credentials.test.ts",
      name: "credentials > OAuth tokens do not cross between /mcp and /memory/mcp (401)",
    });
    expect(Object.isFrozen(MEMORY_MCP_CASE)).toBe(true);
    const m: CaseResult = {
      ...MEMORY_MCP_CASE,
      level: "not-applicable",
      reason: MEMORY_MCP_PRE_MIN_REASON,
    };
    const ok = c("a", "pass");
    expect(gatePasses([ok, m])).toBe(true);
    const r = buildReport([ok, m]);
    expect(r.gate).toEqual({
      passed: true,
      reason: "every case passed but 1 pre-version not-applicable",
    });
    expect(r.nonPass).toEqual([m]);
    expect(formatReport(r)).toContain(
      `[not-applicable] ${MEMORY_MCP_CASE.name} (${MEMORY_MCP_PRE_MIN_REASON})`,
    );
    const { file: _f, ...noFile } = m;
    for (const bad of [
      { ...m, file: "live/guard.test.ts" },
      { ...m, file: "credentials.test.ts" },
      noFile,
      { ...m, name: `${m.name} ` },
      {
        ...m,
        name: "credentials > A's MCP OAuth access token at B: /mcp tools/list",
      },
      { ...m, reason: "rl-a runs 0.399.0 (< 0.400.0, before #3843)" },
      { ...m, reason: PRE_PROD_GUARD_REASON },
      { ...m, level: "unproven-live" as const },
      { ...m, level: "fail" as const },
    ])
      expect(gatePasses([ok, bad]), JSON.stringify(bad)).toBe(false);
  });

  it("an empty run never passes", () => {
    expect(gatePasses([])).toBe(false);
    expect(buildReport([]).gate.reason).toBe("no cases ran");
  });

  it("exit codes: fail is 1 always; non-pass is 1 only with the gate; no report is 1", () => {
    const ok = buildReport([c("a", "pass")]);
    const stg = buildReport([c("a", "pass"), c("b", "staging-only")]);
    const bad = buildReport([c("a", "fail")]);
    expect(exitCode(ok, true)).toBe(0);
    expect(exitCode(stg, false)).toBe(0);
    expect(exitCode(stg, true)).toBe(1);
    expect(exitCode(bad, false)).toBe(1);
    expect(exitCode(ok, false, 2)).toBe(2);
    expect(exitCode(null, false)).toBe(1);
  });

  it("--gate or REDLINE_GATE=1 turns the gate on", () => {
    expect(gateOn(["--gate"], {})).toBe(true);
    expect(gateOn([], { REDLINE_GATE: "1" })).toBe(true);
    expect(gateOn([], { REDLINE_GATE: "0" })).toBe(false);
  });
});

describe("report", () => {
  const r = buildReport(
    [
      c("A's PAT at B", "pass"),
      c("prodClean", "not-applicable", "inventory not configured"),
      c("cross-site cookies", "unproven-live", "PSL"),
      c("nightly replay", "staging-only", "stg only"),
      c("session at B", "fail"),
    ],
    "staging",
  );

  it("counts every level and lists every non-pass case by name", () => {
    expect(r.counts).toEqual({
      pass: 1,
      fail: 1,
      "staging-only": 1,
      "not-applicable": 1,
      "unproven-live": 1,
      infra: 0,
      blocked: 0,
    });
    expect(r.nonPass.map((x) => x.name)).toEqual([
      "prodClean",
      "cross-site cookies",
      "nightly replay",
      "session at B",
    ]);
    expect(r.gate.passed).toBe(false);
  });

  it("text names every non-pass case and the gate result", () => {
    const t = formatReport(r);
    for (const n of r.nonPass) expect(t).toContain(n.name);
    expect(t).not.toContain("A's PAT at B");
    expect(t).toContain('Gate: FAIL (4 of 5 cases are not "pass")');
  });

  it("route coverage gaps are reported in JSON and text and never fail the gate, while actual test failures still block", () => {
    const cov = {
      total: 10,
      probed: 6,
      denyOnly: 2,
      dropped: 1,
      uncovered: ["POST /api/v1/new-route", "tool:new_tool"],
      byDropWhy: {
        "interactive-only": ["PUT /api/v1/a", "PUT /api/v1/b"],
        "owner-only": ["PUT /api/v1/c"],
      },
    };
    const ok = buildReport([c("A's PAT at B", "pass")], "staging", {}, cov);
    expect(ok.gate.passed).toBe(true);
    expect(exitCode(ok, true)).toBe(0);
    expect(ok.coverage).toEqual(cov);
    const text = formatReport(ok);
    expect(text).toContain(
      "Route coverage: 6/10 probed, 2 deny-only, 1 dropped, 2 uncovered",
    );
    expect(text).toContain("Uncovered routes (report only):");
    expect(text).toContain("  POST /api/v1/new-route");
    expect(text).toContain("  tool:new_tool");
    expect(text).toContain("Gate: PASS");

    const bad = buildReport(
      [c("A's PAT at B", "pass"), c("probe leak", "fail", "status 200")],
      "staging",
      {},
      cov,
    );
    expect(bad.gate.passed).toBe(false);
    expect(exitCode(bad, true)).toBe(1);
    expect(exitCode(bad, false)).toBe(1);
  });

  it("loadManifest merges derived surfaces cases for default manifest only, and applyManifest fails closed if one is missing", () => {
    const custom = loadManifest(
      join(import.meta.dirname, "fixtures", "gate.manifest.json"),
    );
    expect(custom?.cases.some((x) => x.file === SURFACES_FILE)).toBe(false);
    const full = loadManifest();
    const derived = surfaceManifestCases();
    expect(derived.length).toBeGreaterThan(0);
    expect(full?.cases.filter((x) => x.file === SURFACES_FILE)).toEqual(
      derived,
    );
    const missingOne = (full?.cases ?? []).slice(0, -1).map((x) => ({
      file: x.file,
      name: x.name,
      level: "pass" as const,
    }));
    const applied = applyManifest(missingOne, full);
    expect(
      applied.find((x) => x.reason === "required case did not run"),
    ).toMatchObject({
      file: SURFACES_FILE,
      level: "fail",
    });
  });
});

describe("labels", () => {
  it("label() writes the label on the task meta; labelOf reads it", () => {
    const ctx = { task: { meta: {} as { redlineLabel?: string } } };
    expect(labelOf(ctx.task.meta)).toBeUndefined();
    label(ctx, "Turnstile test key");
    expect(ctx.task.meta.redlineLabel).toBe("Turnstile test key");
    expect(labelOf(ctx.task.meta)).toBe("Turnstile test key");
    expect(labelOf({ redlineLabel: 3 })).toBeUndefined();
    expect(labelOf(undefined)).toBeUndefined();
  });

  it("a labeled pass still passes, and the text names it under its label", () => {
    const r = buildReport([
      { ...c("code at B", "pass"), label: "Turnstile test key" },
      c("A's PAT at B", "pass"),
    ]);
    expect(r.gate.passed).toBe(true);
    const t = formatReport(r);
    expect(t).toContain("Labeled:\n  [Turnstile test key] code at B\n");
    expect(t).not.toContain("A's PAT at B");
  });
});

describe("reporter and gate end to end (vitest on a fixture)", () => {
  const vitest = join(
    import.meta.dirname,
    "..",
    "node_modules",
    ".bin",
    "vitest",
  );
  const fixtureManifest = join(
    import.meta.dirname,
    "fixtures",
    "gate.manifest.json",
  );
  const run = (level: string, gate: boolean, manifest = fixtureManifest) => {
    const dir = mkdtempSync(join(tmpdir(), "oa-redline-gate-"));
    try {
      const p = spawnSync(
        vitest,
        ["run", "-c", "test/fixtures/vitest.gate.config.ts"],
        {
          cwd: join(import.meta.dirname, ".."),
          encoding: "utf8",
          timeout: 60_000,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            FIXTURE_LEVEL: level,
            REDLINE_REPORT: join(dir, "report.json"),
            REDLINE_GATE: gate ? "1" : "0",
            REDLINE_MANIFEST: manifest,
          },
        },
      );
      if (p.error) throw p.error;
      if (!existsSync(join(dir, "report.json"))) {
        throw new Error(`Fixture reporter produced no output: ${p.stderr}`);
      }
      const report = JSON.parse(
        readFileSync(join(dir, "report.json"), "utf8"),
      ) as Report;
      return { status: p.status, report };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("all pass: exit 0 with and without the gate", () => {
    expect(run("pass", true).status).toBe(0);
    expect(run("pass", false).status).toBe(0);
  }, 60_000);

  for (const l of ["staging-only", "not-applicable", "unproven-live"]) {
    it(`${l}: vitest passes, the report lists it, the gate exits non-zero`, () => {
      const off = run(l, false);
      expect(off.status).toBe(0);
      expect(off.report.nonPass.map((x) => [x.name, x.level])).toEqual([
        ["fixture: the case under test", l],
      ]);
      const on = run(l, true);
      expect(on.status).not.toBe(0);
      expect(on.report.gate.passed).toBe(false);
    }, 60_000);
  }

  it("fail: the report records the error message as the reason", () => {
    const r = run("fail", false);
    expect(r.status).not.toBe(0);
    expect(r.report.nonPass).toEqual([
      {
        name: "fixture: the case under test",
        file: "test/fixtures/gate.fixture.ts",
        level: "fail",
        reason: "fixture failure",
      },
    ]);
  }, 60_000);

  it("no response (#1133): a case-body fetch that got none reports infra, not fail", () => {
    const r = run("no-response", false);
    expect(r.status).not.toBe(0);
    expect(r.report.nonPass).toHaveLength(1);
    expect(r.report.nonPass[0]).toMatchObject({
      name: "fixture: the case under test",
      level: "infra",
    });
    expect(r.report.nonPass[0]?.reason).toMatch(
      /^infra: no_response [A-Z_]+ GET \/x host [0-9a-f]{8}, new socket; not retried: not on a reused socket$/,
    );
    expect(r.report.counts.fail).toBe(0);
  }, 60_000);

  it("no response (#1133) judged by an assertion: still fail", () => {
    const r = run("no-response-asserted", false);
    expect(r.report.nonPass).toHaveLength(1);
    expect(r.report.nonPass[0]).toMatchObject({
      level: "fail",
      reason: "expected a response, got fetch failed",
    });
  }, 60_000);

  it("fail: codes, states, cookies, tokens and emails are redacted from the reason", () => {
    const r = run("secret-fail", false);
    const reason = r.report.nonPass[0]?.reason ?? "";
    expect(reason).toMatch(
      /^rl-b callback http:\/\/rl-b\.app\.localhost:8787\/auth\/callback\/google\?state=\[redacted\]&code=\[redacted\]&bstate=\[redacted\] for \[email\] with cookie oa_oidc_ab12=\[redacted\]; Bearer \[redacted\] token \[token\]$/,
    );
    for (const s of [
      "st0123456789",
      "4/0AeanS",
      "eyJ",
      "alice",
      "v4lu3s3cr3t",
      "oa_pat_0123",
    ])
      expect(JSON.stringify(r.report)).not.toContain(s);
  }, 60_000);

  it("leg-fail: the report records the leg, host, expected and actual", () => {
    const r = run("leg-fail", false);
    expect(r.report.nonPass).toHaveLength(1);
    expect(r.report.nonPass[0]).toMatchObject({
      level: "fail",
      leg: "A's credential at B",
      host: "rl-b",
      expected: "refused at sign-in (error=tenant, no session)",
      actual:
        "rl-b did not refuse the sign-in (status 302, body sha256:0011223344556677 (0 bytes); to /)",
    });
    expect(r.report.nonPass[0]?.reason).toMatch(
      /^A's credential at B \(rl-b; expected refused at sign-in \(error=tenant, no session\)\): rl-b did not refuse/,
    );
  }, 60_000);

  it("labeled: the report carries the case's label; it still passes the gate", () => {
    const r = run("labeled", true);
    expect(r.status).toBe(0);
    expect(
      r.report.cases.filter((c) => c.label).map((c) => [c.name, c.label]),
    ).toEqual([
      ["outer > inner > fixture: a nested case", "Turnstile test key"],
    ]);
  }, 60_000);

  it("setup failure: tests skipped by a failed beforeAll are fail, not not-applicable", () => {
    const r = run("setup-fail", false);
    expect(r.status).not.toBe(0);
    expect(r.report.counts["not-applicable"]).toBe(0);
    expect(r.report.counts.fail).toBeGreaterThanOrEqual(2);
    // A throw before any request (the beforeAll) is recorded with its reason.
    // (The file-level beforeAll also shows as a module error, which the
    // manifest doesn't list.)
    const skipped = r.report.nonPass.filter((c) =>
      c.name.startsWith("fixture: "),
    );
    expect(skipped.length).toBeGreaterThanOrEqual(2);
    for (const c of skipped)
      expect(c.reason).toBe("setup failed: fixture setup");
    // An assertion-style error outside a test stays a FAIL (#1133).
    expect(
      r.report.cases.find((c) => c.name.endsWith(": module error")),
    ).toMatchObject({
      file: "test/fixtures/gate.fixture.ts",
      level: "fail",
      reason: "error outside a test: fixture setup",
    });
  }, 60_000);

  it("nested setup failure: a test under a failed outer beforeAll is fail", () => {
    const r = run("nested-setup-fail", false);
    expect(r.status).not.toBe(0);
    const nested = r.report.cases.find(
      (c) => c.name === "outer > inner > fixture: a nested case",
    );
    expect(nested?.level).toBe("fail");
  }, 60_000);

  it("a required case that didn't run is fail (missing or renamed)", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-redline-manifest-"));
    try {
      const m = JSON.parse(readFileSync(fixtureManifest, "utf8"));
      m.cases.push({
        file: "test/fixtures/gone.fixture.ts",
        name: "a case from a deleted file",
      });
      const path = join(dir, "manifest.json");
      writeFileSync(path, JSON.stringify(m));
      const r = run("pass", true, path);
      expect(r.status).not.toBe(0);
      expect(r.report.nonPass).toEqual([
        {
          name: "a case from a deleted file",
          file: "test/fixtures/gone.fixture.ts",
          level: "fail",
          reason: "required case did not run",
        },
      ]);
      // Also non-zero without the gate: it is a FAIL, not a soft level.
      expect(run("pass", false, path).status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("a case missing from the manifest is fail; no manifest at all is fail", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-redline-manifest-"));
    try {
      const m = JSON.parse(readFileSync(fixtureManifest, "utf8"));
      m.cases = m.cases.filter(
        (c: { name: string }) => c.name !== "fixture: a passing case",
      );
      const path = join(dir, "manifest.json");
      writeFileSync(path, JSON.stringify(m));
      const r = run("pass", false, path);
      expect(r.status).not.toBe(0);
      expect(r.report.nonPass.map((c) => [c.name, c.reason])).toEqual([
        ["fixture: a passing case", "not in the required-case manifest"],
      ]);
      const none = run("pass", false, join(dir, "absent.json"));
      expect(none.status).not.toBe(0);
      expect(none.report.nonPass.map((c) => c.name)).toEqual([
        "required-case manifest",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("infra: one setup timeout, everything else passing, fails the gate and the run", () => {
    const msg = "infra: setup publish timed out after 60s on rl-b";
    for (const gate of [true, false]) {
      const r = run("infra", gate);
      expect(r.status).not.toBe(0);
      expect(r.report.gate.passed).toBe(false);
      expect(r.report.counts.infra).toBe(1);
      expect(r.report.counts.pass).toBe(r.report.total - 1);
      expect(r.report.nonPass).toEqual([
        {
          name: "fixture: the case under test",
          file: "test/fixtures/gate.fixture.ts",
          level: "infra",
          reason: msg,
        },
      ]);
    }
  }, 60_000);

  it("setup infra: tests skipped by a beforeAll setup timeout are infra, never pass or n/a", () => {
    const r = run("setup-infra", true);
    expect(r.status).not.toBe(0);
    expect(r.report.gate.passed).toBe(false);
    expect(r.report.counts["not-applicable"]).toBe(0);
    expect(r.report.counts.infra).toBeGreaterThanOrEqual(2);
    for (const c of r.report.cases.filter((x) => x.level === "infra"))
      expect(c.reason).toBe("infra: setup publish timed out after 60s on rl-b");
    // The file's module error is infra too, never a "not in the manifest"
    // FAIL: red means a product bug (#1133, run 41919316028).
    expect(r.report.counts.fail).toBe(0);
    expect(
      r.report.cases.find((c) => c.name.endsWith(": module error")),
    ).toMatchObject({
      file: "test/fixtures/gate.fixture.ts",
      level: "infra",
      reason: "infra: setup publish timed out after 60s on rl-b",
    });
  }, 60_000);

  it("setup no response (#1133): a tagged fetch error in the top beforeAll is infra, module error included", () => {
    const r = run("setup-no-response", true);
    expect(r.status).not.toBe(0);
    expect(r.report.gate.passed).toBe(false);
    expect(r.report.counts.fail).toBe(0);
    expect(r.report.counts["not-applicable"]).toBe(0);
    // The tag is a property on the error: it survived vitest's serialization.
    const tagged =
      /^infra: no_response [A-Z_]+ GET \/x host [0-9a-f]{8}, new socket; not retried: not on a reused socket$/;
    const mod = r.report.cases.find((c) => c.name.endsWith(": module error"));
    expect(mod).toMatchObject({ level: "infra" });
    expect(mod?.reason).toMatch(tagged);
    const skipped = r.report.cases.filter((c) => c.name.includes("fixture: "));
    expect(skipped).toHaveLength(3);
    for (const c of skipped) {
      expect(c.level).toBe("infra");
      expect(c.reason).toMatch(tagged);
    }
  }, 60_000);

  it("setup hook refused: one infra result for the whole file, not one per case", () => {
    const r = run("setup-hook", false);
    expect(r.status).not.toBe(0);
    expect(r.report.gate.passed).toBe(false);
    expect(r.report.counts).toMatchObject({ pass: 0, fail: 0, infra: 1 });
    expect(r.report.total).toBe(1);
    const [only] = r.report.cases;
    expect(only?.name).toBe("infra: setup /__test/session spaces_blocked");
    expect(only?.level).toBe("infra");
    expect(only?.reason).toMatch(
      /^infra: setup \/__test\/session spaces_blocked on rl-a \(status 404, body sha256:[0-9a-f]{16} \(\d+ bytes\), code not_found\); 3 case\(s\) in test\/fixtures\/gate\.fixture\.ts did not run$/,
    );
    // The manifest counts the blocked cases as run (no "did not run" fails).
    expect(only?.blocked).toEqual({
      file: "test/fixtures/gate.fixture.ts",
      cases: [
        "fixture: a passing case",
        "fixture: the case under test",
        "outer > inner > fixture: a nested case",
      ],
    });
    // Only the reason word leaves the body.
    expect(JSON.stringify(r.report)).not.toContain("leaked-body-text");
  }, 60_000);

  it("setup hook refused plus another infra error: the folded reason names both", () => {
    const r = run("setup-hook-more", false);
    expect(r.status).not.toBe(0);
    expect(r.report.counts).toMatchObject({ pass: 0, fail: 0, infra: 1 });
    const [only] = r.report.cases;
    expect(only?.name).toBe("infra: setup /__test/session spaces_blocked");
    expect(only?.reason).toMatch(
      /^infra: setup \/__test\/session spaces_blocked on rl-a \(status 404, [^)]+\), code not_found\); infra: setup publish timed out after 60s on rl-b; 3 case\(s\) in test\/fixtures\/gate\.fixture\.ts did not run$/,
    );
  }, 60_000);

  it("fail: non-zero without the gate", () => {
    const r = run("fail", false);
    expect(r.status).not.toBe(0);
    expect(r.report.counts.fail).toBe(1);
  }, 60_000);
});

describe("bindingOf: the suite's commit (#1137)", () => {
  it("is the checkout's HEAD, never the workflow's GITHUB_SHA", async () => {
    const head = suiteSha();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    const b = await bindingOf({
      GITHUB_SHA: "f".repeat(40),
      REDLINE_TARGETS: JSON.stringify({
        a: { installId: "ia", app: "http://127.0.0.1:9" },
        b: { installId: "ib", app: "http://127.0.0.1:9" },
      }),
    });
    expect(b?.suiteSha).toBe(head);
  });
});

describe("nightly-only: P30 is accepted on a scheduled run and never on a candidate (#1137)", () => {
  const P30 =
    "provisioning > P30: dispatch only: 5 callbacks with a forged flow cookie are refused; signin_refused_burst opens";
  const c = (over: Partial<CaseResult> = {}): CaseResult => ({
    name: P30,
    level: "not-applicable",
    reason: NIGHTLY_NA_REASON,
    file: NIGHTLY_NA_FILE,
    ...over,
  });
  const OK: CaseResult = { name: "x", level: "pass" };
  const SCHEDULED = { scheduled: true };

  it("a scheduled run accepts exactly that", () => {
    expect(gatePasses([OK, c()], SCHEDULED)).toBe(true);
  });

  it("fails closed: a dispatched run with P30 not-applicable fails the gate", () => {
    const dispatched = runKindOf({
      GITHUB_EVENT_NAME: "workflow_dispatch",
      REDLINE_DISPATCH: "1",
    });
    expect(gatePasses([OK, c()], dispatched)).toBe(false);
    const r = buildReport([OK, c()], "staging", dispatched);
    expect(r.gate.passed).toBe(false);
    expect(r.nightlyOnly).toBeUndefined();
    expect(formatReport(r)).toContain("[not-applicable] " + P30);
  });

  it("fails closed: a dispatch with REDLINE_DISPATCH lost, and no run named", () => {
    const lost = runKindOf({ GITHUB_EVENT_NAME: "workflow_dispatch" });
    expect(gatePasses([OK, c()], lost)).toBe(false);
    expect(gatePasses([OK, c()])).toBe(false);
    expect(gatePasses([OK, c()], {})).toBe(false);
    expect(buildReport([OK, c()], "staging").gate.passed).toBe(false);
  });

  it("is scheduled only on GitHub's schedule event, without the dispatch mark", () => {
    expect(runKindOf({ GITHUB_EVENT_NAME: "schedule" }).scheduled).toBe(true);
    for (const env of [
      {},
      { GITHUB_EVENT_NAME: "" },
      { GITHUB_EVENT_NAME: "workflow_dispatch" },
      { GITHUB_EVENT_NAME: "push" },
      { GITHUB_EVENT_NAME: "push", REDLINE_DISPATCH: "1" },
      { GITHUB_EVENT_NAME: "workflow_call" },
      { GITHUB_EVENT_NAME: "SCHEDULE" },
      { GITHUB_EVENT_NAME: "schedule", REDLINE_DISPATCH: "1" },
    ])
      expect(runKindOf(env).scheduled).toBe(false);
  });

  it("any other reason, level, case or file fails, scheduled or not", () => {
    for (const bad of [
      c({ reason: "skipped" }),
      c({ level: "fail" }),
      c({ level: "infra" }),
      c({ level: "blocked" }),
      c({ name: "provisioning > P31: x" }),
      c({ file: "live/surfaces.test.ts" }),
      c({ file: "live/xprovisioning.test.ts" }),
      c({ file: "provisioning.test.ts" }),
      c({ file: undefined }),
    ])
      expect(gatePasses([bad], SCHEDULED)).toBe(false);
  });

  it("the report shows it by name, as nightly-only", () => {
    const r = buildReport([OK, c()], "staging", SCHEDULED);
    expect(r.gate.passed).toBe(true);
    expect(r.nightlyOnly).toEqual([P30]);
    expect(r.gate.reason).toContain("1 nightly-only not-applicable");
    const text = formatReport(r);
    expect(text).toContain("never on a candidate");
    expect(text).toContain(P30);
    expect(text).not.toContain("Not pass:");
  });

  it("the live reporter passes the run's own kind", () => {
    const src = readFileSync(
      join(import.meta.dirname, "../src/reporter.ts"),
      "utf8",
    );
    expect(src).toContain("runKindOf(process.env)");
  });
});

describe("the reporter's file for P30 (#1137)", () => {
  it("is the nightly's exact path", () => {
    const root = join(import.meta.dirname, "..");
    expect(relative(root, join(root, "live", "provisioning.test.ts"))).toBe(
      NIGHTLY_NA_FILE,
    );
    expect(existsSync(join(root, NIGHTLY_NA_FILE))).toBe(true);
  });
});

// cloud #729: a release drill calls the suite with prod_inventory false, so
// it has no production access and the prod-clean case can't run. Only such a
// run (REDLINE_NO_PROD=1) accepts that case as not-applicable, with the exact
// reason; any other run, including every gate dispatch, still fails on it.
describe("no-prod: the prod-clean case is accepted only on a run with the prod probe off (#729)", () => {
  const OK: CaseResult = { name: "x", level: "pass" };
  const na = (k: { file: string; name: string }, reason = NO_PROD_REASON) =>
    ({ ...k, level: "not-applicable", reason }) as CaseResult;
  const NO_PROD = runKindOf({ REDLINE_NO_PROD: "1" });

  it("names exactly the guard's and the smoke's prod-clean cases", () => {
    expect(NO_PROD_CASES).toEqual([
      PRE_PROD_GUARD,
      {
        file: "smoke/standing.test.ts",
        name: SMOKE_CASES["smoke/standing.test.ts"][2],
      },
    ]);
    expect(SMOKE_CASES["smoke/standing.test.ts"][2]).toContain("prod-clean");
  });

  it("a no-prod run accepts each, with the exact reason", () => {
    expect(NO_PROD.noProd).toBe(true);
    for (const k of NO_PROD_CASES)
      expect(gatePasses([OK, na(k)], NO_PROD), k.name).toBe(true);
  });

  it("fails closed: any other run, reason, level, case or file", () => {
    for (const run of [
      {},
      runKindOf({}),
      runKindOf({ REDLINE_NO_PROD: "" }),
      runKindOf({ REDLINE_NO_PROD: "true" }),
      runKindOf({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        REDLINE_DISPATCH: "1",
      }),
    ])
      for (const k of NO_PROD_CASES)
        expect(gatePasses([OK, na(k)], run)).toBe(false);
    const k = NO_PROD_CASES[0] as { file: string; name: string };
    for (const bad of [
      na(k, "skipped"),
      { ...na(k), level: "fail" } as CaseResult,
      na({ ...k, name: "guard > something else" }),
      na({ ...k, file: "live/other.test.ts" }),
    ])
      expect(gatePasses([OK, bad], NO_PROD)).toBe(false);
  });
});
