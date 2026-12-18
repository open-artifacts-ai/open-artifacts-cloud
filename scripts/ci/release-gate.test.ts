import { describe, expect, it } from "vitest";
import type { Exec } from "./gh-retry.ts";
import {
  commitOk,
  GATE_WORKFLOWS,
  gateRefusal,
  RELEASE_WINDOW,
  type ReleaseRun,
  readGate,
  releaseAttempts,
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
// newest one failed on attempt 1 and its automatic rerun is still to come.
const run = (o: Partial<ReleaseRun> = {}): ReleaseRun => ({
  workflow: "release.yml",
  id: 7,
  status: "completed",
  conclusion: "success",
  attempt: 1,
  event: "push",
  title: "release",
  branch: "main",
  at: "2026-12-04T00:00:00Z",
  ...o,
});

describe("gateRefusal", () => {
  const idle = { busy: [], mainTag: "v0.327.0", newest: run() };

  it("green with nothing in flight: the next pin may land", () => {
    expect(gateRefusal(idle)).toBeUndefined();
    expect(gateRefusal({ ...idle, newest: null })).toBeUndefined();
  });

  it("refuses while a release run is queued or in progress", () => {
    expect(gateRefusal({ ...idle, busy: ["release.yml"] })).toMatch(
      /candidate open: release.yml queued or in progress/,
    );
    expect(
      gateRefusal({ ...idle, busy: ["deploy-hosted-platform.yml"] }),
    ).toMatch(/candidate open: deploy-hosted-platform.yml/);
  });

  it("prod failed on its last attempt: the next pin may land", () => {
    expect(
      gateRefusal({
        ...idle,
        newest: run({ conclusion: "failure", attempt: 2 }),
      }),
    ).toBeUndefined();
  });

  it("staging failed on its last attempt: the next pin may land", () => {
    expect(
      gateRefusal({
        ...idle,
        newest: run({ conclusion: "failure", attempt: 3 }),
      }),
    ).toBeUndefined();
  });

  it("an attempt-2 failure with nothing queued or running: the next pin may land", () => {
    expect(
      gateRefusal({
        ...idle,
        newest: run({ conclusion: "failure", attempt: 2 }),
      }),
    ).toBeUndefined();
    // Once the rerun is queued or running, the busy rule holds the pin.
    expect(
      gateRefusal({
        ...idle,
        busy: ["release.yml"],
        newest: run({ conclusion: "failure", attempt: 2 }),
      }),
    ).toMatch(/queued or in progress/);
  });

  it("refuses while the newest release run failed on attempt 1 and its rerun is still to come", () => {
    expect(
      gateRefusal({
        ...idle,
        newest: run({ conclusion: "failure", attempt: 1 }),
      }),
    ).toMatch(
      /candidate open: release.yml run 7 failed on attempt 1; its automatic rerun is still to come/,
    );
  });
});

describe("rerunComing (release-watch.yml)", () => {
  it("only a failed attempt 1 of release.yml holds the pin", () => {
    expect(rerunComing(run({ conclusion: "failure" }))).toBe(true);
    for (const attempt of [2, 3])
      expect(rerunComing(run({ conclusion: "failure", attempt }))).toBe(false);
  });

  it("nothing reruns a success, a cancel, a run off main or a manual deploy", () => {
    expect(rerunComing(run())).toBe(false);
    expect(rerunComing(run({ conclusion: "cancelled" }))).toBe(false);
    const f = { conclusion: "failure" };
    expect(rerunComing(run({ ...f, branch: "x" }))).toBe(false);
    expect(
      rerunComing(
        run({
          ...f,
          workflow: "deploy-hosted-platform.yml",
          event: "workflow_dispatch",
        }),
      ),
    ).toBe(false);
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
      if (status !== "completed") return ok(wf === o.busy ? "1\n" : "0\n");
      const c = o.completed?.[wf];
      if (!c) return ok("[]");
      const { workflow: _w, ...r } = run({ workflow: wf, ...c });
      return ok(JSON.stringify([r]));
    };
    return { exec, calls };
  }

  it("counts every waiting, queued and running gate workflow across branches", () => {
    expect(GATE_WORKFLOWS).toEqual([
      "release.yml",
      "deploy-hosted-platform.yml",
    ]);
    const { exec, calls } = fake();
    readGate(exec, "o/r", PIN);
    const counts = calls.filter((c) => c.includes("--jq .total_count"));
    for (const status of [
      "queued",
      "in_progress",
      "waiting",
      "pending",
      "requested",
    ]) {
      expect(
        counts.filter((c) => c.includes(`status=${status}&`)),
      ).toHaveLength(GATE_WORKFLOWS.length);
    }
    for (const c of counts) expect(c).not.toMatch(/[?&]branch=/);
  });

  it("reports a busy workflow, so land waits", () => {
    const gate = readGate(fake({ busy: "release.yml" }).exec, "o/r", PIN);
    expect(gate.busy).toEqual(["release.yml"]);
    expect(gateRefusal(gate)).toMatch(/candidate open: release.yml/);
  });

  it("ignores a read-only caller rehearsal, including one that failed", () => {
    const { exec } = fake({
      completed: {
        "release.yml": {
          title: "release (caller check)",
          event: "workflow_dispatch",
          conclusion: "failure",
          attempt: 1,
        },
      },
    });
    expect(readGate(exec, "o/r", PIN).newest).toBeNull();
  });

  it("never infers an empty release history from a full page of caller checks", () => {
    const rehearsal = run({
      title: "release (caller check)",
      event: "workflow_dispatch",
    });
    const page = Array.from({ length: RELEASE_WINDOW }, () => rehearsal);
    expect(() => releaseAttempts(page, (r) => r.title)).toThrow(
      "cannot determine latest release",
    );
    const push = run({ title: rehearsal.title, event: "push" });
    page[page.length - 1] = push;
    expect(releaseAttempts(page, (r) => r.title)).toEqual([push]);
  });

  it("reads the newest completed release run on main, and nothing else: no job reads, no paging", () => {
    const { exec, calls } = fake();
    expect(readGate(exec, "o/r", PIN).newest).toBeNull();
    const done = calls.filter((c) => c.includes("status=completed"));
    expect(done).toHaveLength(1);
    expect(done[0]).toMatch(
      /workflows\/release\.yml\/runs\?status=completed&branch=main&per_page=30 /,
    );
    expect(calls.some((c) => c.includes("/jobs"))).toBe(false);
    expect(calls.some((c) => c.includes("page=2"))).toBe(false);
  });

  it("the newest release run decides: a failed attempt 1 holds, a later green lets through", () => {
    const held = readGate(
      fake({
        completed: { "release.yml": { conclusion: "failure", attempt: 1 } },
      }).exec,
      "o/r",
      PIN,
    );
    expect(held.newest?.workflow).toBe("release.yml");
    expect(gateRefusal(held)).toMatch(/rerun is still to come/);
    const open = readGate(
      fake({
        completed: { "release.yml": { conclusion: "failure", attempt: 2 } },
      }).exec,
      "o/r",
      PIN,
    );
    expect(gateRefusal(open)).toBeUndefined();
  });

  it("fails closed on an unreadable pin, an unreadable answer, or a 404", () => {
    const { exec } = fake();
    expect(() => readGate(exec, "o/r", "# no tag\n")).toThrow(/no valid tag/);
    expect(() => readGate(fake({ junk: true }).exec, "o/r", PIN)).toThrow(
      /no count for/,
    );
    expect(() =>
      readGate(
        fake({ notFound: "deploy-hosted-platform.yml" }).exec,
        "o/r",
        PIN,
      ),
    ).toThrow(/404/);
  });

  it.each(["", " ", "0.5", "-1", "1e2"])(
    "rejects a malformed run count %j",
    (stdout) => {
      const read: Exec = () => ({ code: 0, stdout, stderr: "" });
      expect(() => readGate(read, "o/r", PIN)).toThrow(/no count/);
    },
  );

  it.each([{ attempt: 0 }, { attempt: 1.5 }, { id: 0 }, { branch: "side" }])(
    "rejects mismatched or invalid release evidence %j",
    (row) => {
      const { exec } = fake({ completed: { "release.yml": row } });
      expect(() => readGate(exec, "o/r", PIN)).toThrow(/unreadable/);
    },
  );
});

describe("the gate reads through gh-reading.ts", () => {
  it("an unknown newest run refuses the gate and lets nothing land", () => {
    for (const newest of [
      run({ conclusion: null }),
      run({ conclusion: "neutral" }),
      run({ status: "in_progress", conclusion: null }),
      run({ status: null }),
    ])
      expect(
        gateRefusal({ busy: [], mainTag: "v0.327.0", newest }),
        JSON.stringify(newest),
      ).toMatch(/no readable result yet/);
  });
  it("a cancelled attempt 1 is failed but awaits no rerun", () => {
    expect(rerunComing(run({ conclusion: "cancelled" }))).toBe(false);
  });
});
