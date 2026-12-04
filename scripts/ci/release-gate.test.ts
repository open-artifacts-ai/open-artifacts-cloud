import { describe, expect, it } from "vitest";
import type { Exec } from "./gh-retry.ts";
import {
  commitOk,
  GATE_WORKFLOWS,
  gateRefusal,
  type ReleaseRun,
  readGate,
  requiredChecks,
  rerunComing,
} from "./release-gate.ts";

// The gate survives pin-bump-arm.ts (cloud #643, Slice 3B): `land` in
// pin-bump.ts is the only reader now, so these are the rules that keep main
// from moving onto a pin while the previous release is still deploying.

const RULES = JSON.stringify([
  { type: "deletion" },
  {
    type: "required_status_checks",
    parameters: {
      required_status_checks: [
        { context: "CI" },
        { context: "redline-staging" },
      ],
    },
  },
]);
const REQUIRED = ["CI", "redline-staging"];

describe("requiredChecks", () => {
  it("reads the contexts of the required_status_checks rule", () => {
    expect(requiredChecks(RULES)).toEqual(REQUIRED);
  });

  it("joins several rules without duplicates", () => {
    const two = JSON.stringify([
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [{ context: "a" }, { context: "b" }],
        },
      },
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [{ context: "b" }, { context: "c" }],
        },
      },
    ]);
    expect(requiredChecks(two)).toEqual(["a", "b", "c"]);
  });

  it("returns none for no rule, junk, or a non-list", () => {
    expect(requiredChecks("[]")).toEqual([]);
    expect(requiredChecks("not json")).toEqual([]);
    expect(requiredChecks('{"message":"Not Found"}')).toEqual([]);
    expect(requiredChecks('[{"type":"required_status_checks"}]')).toEqual([]);
  });
});

describe("commitOk", () => {
  const bot = "open-artifacts-release[bot]";
  it("accepts a verified commit the bot authored, whoever committed it for the API", () => {
    for (const committer of [bot, "web-flow"])
      expect(commitOk({ author: bot, committer, verified: true })).toBe(true);
  });

  it("refuses an unverified commit, another author, or another committer", () => {
    expect(commitOk({ author: bot, committer: bot, verified: false })).toBe(
      false,
    );
    expect(
      commitOk({ author: "someone", committer: bot, verified: true }),
    ).toBe(false);
    expect(
      commitOk({ author: bot, committer: "someone", verified: true }),
    ).toBe(false);
  });
});

// A failed release never parks the next one (cloud #727, PR 1 of #729): the
// gate shuts only while a release run is queued or in progress, or while the
// newest one failed and its automatic rerun is still to come.
const run = (o: Partial<ReleaseRun> = {}): ReleaseRun => ({
  workflow: "cloud-release-stage.yml",
  id: 7,
  conclusion: "success",
  attempt: 1,
  event: "push",
  title: "cloud-release-stage",
  branch: "main",
  at: "2026-12-04T00:00:00Z",
  ...o,
});
const PROD = {
  workflow: "cloud-release-prod.yml",
  event: "workflow_run",
  title: "cloud-release-prod redline-staging v0.327.0",
};
const REDLINE = {
  workflow: "redline-staging.yml",
  event: "workflow_dispatch",
  title: "redline-staging v0.327.0",
};

describe("gateRefusal", () => {
  const idle = { busy: [], mainTag: "v0.327.0", newest: run() };

  it("lets an idle pipeline through", () => {
    expect(gateRefusal(idle)).toBeUndefined();
    expect(gateRefusal({ ...idle, newest: null })).toBeUndefined();
  });

  it("refuses while a release workflow run is queued or in progress", () => {
    expect(gateRefusal({ ...idle, busy: ["redline-staging.yml"] })).toMatch(
      /candidate open: redline-staging.yml queued or in progress/,
    );
  });

  it("prod failed on its last attempt: the next pin may land", () => {
    expect(
      gateRefusal({
        ...idle,
        newest: run({ ...PROD, conclusion: "failure", attempt: 3 }),
      }),
    ).toBeUndefined();
  });

  it("stage failed on its last attempt: the next pin may land", () => {
    expect(
      gateRefusal({
        ...idle,
        newest: run({ conclusion: "failure", attempt: 3 }),
      }),
    ).toBeUndefined();
  });

  it("stage green with no red-line started: the next pin may land", () => {
    expect(
      gateRefusal({ busy: [], mainTag: "v0.327.0", newest: run() }),
    ).toBeUndefined();
  });

  it("an attempt-2 failure with nothing queued or running: the next pin may land", () => {
    for (const newest of [
      run({ conclusion: "failure", attempt: 2 }),
      run({ ...PROD, conclusion: "failure", attempt: 2 }),
      run({ ...REDLINE, conclusion: "failure", attempt: 2 }),
    ])
      expect(gateRefusal({ ...idle, newest })).toBeUndefined();
    // Once that run's retry is queued or running, the busy rule holds the pin.
    expect(
      gateRefusal({
        ...idle,
        busy: ["cloud-release-stage.yml"],
        newest: run({ conclusion: "failure", attempt: 2 }),
      }),
    ).toMatch(/queued or in progress/);
  });

  it("refuses while the newest release run failed and its rerun is still to come", () => {
    for (const newest of [
      run({ conclusion: "failure", attempt: 1 }),
      run({ ...PROD, conclusion: "failure", attempt: 1 }),
      run({ ...REDLINE, conclusion: "failure", attempt: 1 }),
    ])
      expect(gateRefusal({ ...idle, newest })).toMatch(
        new RegExp(
          `candidate open: ${newest.workflow} run 7 failed on attempt 1; its automatic rerun is still to come`,
        ),
      );
  });
});

describe("rerunComing (release-retry.yml and redline-retry.yml)", () => {
  it("only a failed attempt 1 holds the pin (the plan's line 4): an attempt 2 or 3 failure never does", () => {
    for (const w of [
      "cloud-release-stage.yml",
      "cloud-release-prod.yml",
      "deploy-hosted-platform.yml",
    ]) {
      expect(rerunComing(run({ workflow: w, conclusion: "failure" }))).toBe(
        true,
      );
      for (const attempt of [2, 3])
        expect(
          rerunComing(run({ workflow: w, conclusion: "failure", attempt })),
        ).toBe(false);
    }
  });

  it("a failed red-line run is rerun once, after attempt 1 of a dispatch", () => {
    expect(rerunComing(run({ ...REDLINE, conclusion: "failure" }))).toBe(true);
    expect(
      rerunComing(run({ ...REDLINE, conclusion: "failure", attempt: 2 })),
    ).toBe(false);
    expect(
      rerunComing(
        run({ ...REDLINE, conclusion: "failure", event: "workflow_call" }),
      ),
    ).toBe(false);
  });

  it("nothing reruns a success, a cancel, a run off main, a dry run or a hand dispatch", () => {
    expect(rerunComing(run())).toBe(false);
    expect(rerunComing(run({ conclusion: "cancelled" }))).toBe(false);
    const f = { conclusion: "failure" };
    expect(rerunComing(run({ ...f, branch: "x" }))).toBe(false);
    expect(
      rerunComing(
        run({
          ...f,
          event: "workflow_dispatch",
          title: "cloud-release-stage (dry run)",
        }),
      ),
    ).toBe(false);
    expect(
      rerunComing(
        run({
          ...f,
          workflow: "deploy-hosted-platform.yml",
          event: "workflow_dispatch",
          title: "deploy-hosted-platform prod v0.327.0",
        }),
      ),
    ).toBe(false);
    // A chain's own dispatch is retried.
    expect(
      rerunComing(
        run({
          ...f,
          workflow: "deploy-hosted-platform.yml",
          event: "workflow_dispatch",
          title: "deploy-hosted-platform prod v0.327.0 [c123]",
        }),
      ),
    ).toBe(true);
  });
});

describe("readGate", () => {
  const PIN = `tag=v0.181.0\nsha=${"a".repeat(40)}\n`;

  /** One fake exec: which workflow answers as busy, and each one's newest completed run on main. */
  function fake(
    o: {
      busy?: string;
      completed?: Record<string, Partial<ReleaseRun>>;
      junk?: boolean;
      notFound?: string;
    } = {},
  ) {
    const calls: string[] = [];
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    const exec: Exec = (_cmd, args) => {
      const a = args.join(" ");
      calls.push(a);
      if (o.notFound && a.includes(o.notFound))
        return { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
      if (o.junk) return a.includes("--jq") ? ok("oops") : ok("");
      const wr = /actions\/workflows\/([\w.-]+)\/runs\?status=(\w+)/.exec(a);
      if (!wr) return { code: 1, stdout: "", stderr: `unexpected ${a}` };
      const [, wf = "", status] = wr;
      if (status === "queued" || status === "in_progress")
        return ok(wf === o.busy ? "1\n" : "0\n");
      const c = o.completed?.[wf];
      if (!c) return ok("[]");
      const { workflow: _w, ...r } = run({ workflow: wf, ...c });
      return ok(JSON.stringify([r]));
    };
    return { exec, calls };
  }

  it("names the gate workflows, and counts each one queued and in progress", () => {
    expect(GATE_WORKFLOWS).toEqual([
      "deploy-hosted-platform.yml",
      "redline-staging.yml",
      "cloud-release-stage.yml",
      "cloud-release-prod.yml",
    ]);
    const { exec, calls } = fake();
    readGate(exec, "o/r", PIN);
    const counts = calls.filter((c) => c.includes("--jq .total_count"));
    expect(counts).toHaveLength(GATE_WORKFLOWS.length * 2);
    for (const c of counts) expect(c).not.toMatch(/[?&]branch=/);
  });

  it("reports a busy workflow, so land waits", () => {
    const gate = readGate(
      fake({ busy: "redline-staging.yml" }).exec,
      "o/r",
      PIN,
    );
    expect(gate.busy).toEqual(["redline-staging.yml"]);
    expect(gateRefusal(gate)).toMatch(/candidate open: redline-staging.yml/);
  });

  it("reads one newest completed run on main per workflow, and nothing else: no prod deploy search", () => {
    const { exec, calls } = fake();
    expect(readGate(exec, "o/r", PIN).newest).toBeNull();
    const done = calls.filter((c) => c.includes("status=completed"));
    expect(done).toHaveLength(GATE_WORKFLOWS.length);
    for (const c of done) expect(c).toMatch(/[?&]branch=main&per_page=1 /);
    expect(calls.some((c) => c.includes("/jobs"))).toBe(false);
    expect(calls.some((c) => c.includes("page=2"))).toBe(false);
  });

  it("the newest completed run across the workflows decides", () => {
    const failed = { conclusion: "failure", attempt: 1 };
    const older = readGate(
      fake({
        completed: {
          "cloud-release-stage.yml": { ...failed, at: "2026-12-04T00:00:00Z" },
          "cloud-release-prod.yml": { ...PROD, at: "2026-12-04T01:00:00Z" },
        },
      }).exec,
      "o/r",
      PIN,
    );
    expect(older.newest?.workflow).toBe("cloud-release-prod.yml");
    expect(gateRefusal(older)).toBeUndefined();
    const newer = readGate(
      fake({
        completed: {
          "cloud-release-stage.yml": { ...failed, at: "2026-12-04T02:00:00Z" },
          "cloud-release-prod.yml": { ...PROD, at: "2026-12-04T01:00:00Z" },
        },
      }).exec,
      "o/r",
      PIN,
    );
    expect(newer.newest?.workflow).toBe("cloud-release-stage.yml");
    expect(gateRefusal(newer)).toMatch(/rerun is still to come/);
  });

  it("fails closed on an unreadable pin, an unreadable answer, or a 404", () => {
    const { exec } = fake();
    expect(() => readGate(exec, "o/r", "# no tag\n")).toThrow(/no valid tag/);
    expect(() => readGate(fake({ junk: true }).exec, "o/r", PIN)).toThrow(
      /no count for/,
    );
    expect(() =>
      readGate(fake({ notFound: "cloud-release-prod.yml" }).exec, "o/r", PIN),
    ).toThrow(/404/);
  });
});
