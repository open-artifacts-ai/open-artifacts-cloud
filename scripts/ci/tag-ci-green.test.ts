import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sandbox, script } from "./stubs.ts";

// tag-ci-green.sh: a deploy that does not re-run the package tests needs cloud
// CI and public CI to have run them, green, on exactly the code deployed.
// Anything missing, red, running or unreadable is a refusal; it never waits.
const SCRIPT = script("tag-ci-green.sh");
const TAG = "v0.200.0";
const SHA = "d".repeat(40);
const PSHA = "f".repeat(40);
const REPO = "open-artifacts-ai/open-artifacts-cloud";
const PUB = "open-artifacts-ai/open-artifacts";
const JOBS = [
  "scripts",
  "overlay",
  "overlay-action",
  "lint",
  "e2e (provisioning)",
  "e2e (admin)",
];
const PJOBS = [
  "lint",
  "typecheck",
  "test",
  "authz-matrix",
  "build",
  "no-test-hooks",
  "released-migrations-frozen",
  "e2e",
];

// A path under the public repo reads files prefixed "pub-", else the cloud's.
// --jq <expr> is applied like gh does.
const gh = `
full="\${@: -1}"
q=""; prev=""; for a in "$@"; do [ "$prev" = --jq ] && q="$a"; prev="$a"; done
pre=""
case "$full" in repos/${PUB}/*) pre="pub-"; p="\${full#repos/${PUB}/}" ;; *) p="\${full#repos/${REPO}/}" ;; esac
case "$p" in
  actions/workflows/ci.yml/runs\\?event=merge_group*) k=mgruns ;;
  actions/workflows/ci.yml/runs\\?*)
    n=$(( $(cat "$STATE/\${pre}n" 2>/dev/null || echo 0) + 1 )); echo $n > "$STATE/\${pre}n"
    k=runs; i=$n
    while [ $i -ge 1 ]; do [ -f "$STATE/\${pre}runs-$i.json" ] && { k="runs-$i"; break; }; i=$((i-1)); done ;;
  git/ref/tags/*) k=ref ;;
  git/tags/*) k=tagobj ;;
  git/commits/*) h="\${p#git/commits/}"; k=gitcommit; [ -f "$STATE/gitcommit-$h.json" ] && k="gitcommit-$h" ;;
  compare/*) k=compare ;;
  contents/PUBLIC_PIN*) printf 'tag=v0.187.0\\nsha=${PSHA}\\n'; exit 0 ;;
  actions/runs/*/jobs\\?*) id="\${p#actions/runs/}"; id="\${id%%/*}"; k=jobs; [ -f "$STATE/\${pre}jobs-$id.json" ] && k="jobs-$id" ;;
  *) exit 1 ;;
esac
f="$STATE/\${pre}$k.json"
[ -f "$f" ] || { echo "HTTP 404" >&2; exit 1; }
if [ -n "$q" ]; then jq -r "$q" "$f"; else cat "$f"; fi`;

type State = Record<string, unknown>;
type JobFixture = {
  name: string;
  status: string;
  conclusion: string;
  run_attempt: number;
  started_at: string;
  steps?: { name: string; status?: unknown; conclusion?: unknown }[];
};
type JobsFixture = { total_count: number; jobs: JobFixture[] };
type GoodState = State & { jobs: JobsFixture };
const jobsOf = (names: string[], conclusion = "success"): JobsFixture => ({
  total_count: names.length,
  jobs: names.map((name) => ({
    name,
    status: "completed",
    conclusion,
    run_attempt: 1,
    started_at: "2026-11-15T00:01:00Z",
    steps: [
      {
        name: "pin-only bot PR",
        status: "completed",
        conclusion: "skipped",
      },
    ],
  })),
});
const runOf = (id: number, sha: string, extra: object = {}) => ({
  workflow_runs: [
    {
      id,
      head_sha: sha,
      event: "push",
      status: "completed",
      conclusion: "success",
      created_at: "2026-11-15T00:00:00Z",
      run_attempt: 1,
      run_started_at: "2026-11-15T00:00:00Z",
      ...extra,
    },
  ],
});
const good = (): GoodState => ({
  ref: { object: { type: "commit", sha: SHA } },
  compare: { status: "identical" },
  runs: runOf(77, SHA),
  jobs: jobsOf(JOBS),
  "pub-runs": runOf(55, PSHA, { event: "merge_group" }),
  "pub-jobs": jobsOf(PJOBS),
});

const run = (state: State, tag = TAG) => {
  const sb = sandbox({ gh });
  const dir = join(sb.dir, "state");
  mkdirSync(dir);
  for (const [k, v] of Object.entries(state))
    if (v !== undefined)
      writeFileSync(
        join(dir, `${k}.json`),
        typeof v === "string" ? v : JSON.stringify(v),
      );
  const r = sb.run(["bash", SCRIPT, tag], {
    env: {
      STATE: dir,
      GH_TOKEN: "gh-token-SHOULD-NEVER-APPEAR",
      GITHUB_REPOSITORY: REPO,
    },
  });
  expect(r.out + r.err).not.toContain("SHOULD-NEVER-APPEAR");
  return { ...r, calls: sb.log() };
};
// biome-ignore lint/suspicious/noExplicitAny: test fixtures
const edit = (f: (s: any) => void) => {
  const s = good();
  f(s);
  return s;
};
// Anything but a gh read is a wait: the script has nothing else to run.
const waits = (r: { calls: string[] }) =>
  r.calls.filter((c) => !c.startsWith("gh ")).length;
const running = (
  sha: string,
  status: string,
  conclusion: string | null = null,
  extra = {},
) => runOf(77, sha, { status, conclusion, ...extra });

describe("tag-ci-green.sh", () => {
  it("proceeds when cloud CI and public CI are green, reading only", () => {
    const r = run(good());
    expect(r.code).toBe(0);
    expect(r.out).toContain("passed cloud CI and public CI");
    expect(r.calls.every((c) => c.startsWith("gh api -X GET"))).toBe(true);
  });

  it("L1: resolves the tag through its ref, never a commit lookup by name, and peels an annotated tag", () => {
    const r = run(good());
    expect(r.calls.some((c) => c.includes(`git/ref/tags/${TAG}`))).toBe(true);
    expect(r.calls.some((c) => c.includes(`commits/${TAG}`))).toBe(false);
    const annotated = edit((s) => {
      s.ref = { object: { type: "tag", sha: "9".repeat(40) } };
      s.tagobj = { object: { type: "commit", sha: SHA } };
    });
    expect(run(annotated).code).toBe(0);
    const calls = run(annotated).calls;
    expect(calls.some((c) => c.includes(`git/tags/${"9".repeat(40)}`))).toBe(
      true,
    );
    // A ref that is not a commit (a tag of a tree) or does not resolve: refuse.
    for (const bad of [
      { object: { type: "tree", sha: SHA } },
      { object: { type: "commit", sha: "short" } },
      "not json",
      undefined,
    ]) {
      const r2 = run(
        edit((s) => {
          s.ref = bad;
        }),
      );
      expect(r2.code, JSON.stringify(bad)).toBe(1);
    }
  });

  it("refuses at once a cloud run that completed red or cancelled, without waiting", () => {
    for (const conclusion of ["failure", "cancelled", "timed_out"]) {
      const r = run(
        edit((s) => {
          s.runs = running(SHA, "completed", conclusion);
        }),
      );
      expect(r.code, conclusion).toBe(1);
      expect(r.err).toContain(`run 77: conclusion ${conclusion}`);
      expect(waits(r)).toBe(0);
    }
  });

  it("never waits: a cloud run that is queued, in progress or missing is refused at once", () => {
    for (const status of ["queued", "in_progress"]) {
      const r = run(
        edit((s) => {
          s.runs = running(SHA, status);
        }),
      );
      expect(r.code, status).toBe(1);
      expect(r.err).toContain(`run 77 is ${status}, not finished`);
      expect(waits(r)).toBe(0);
      expect(r.out + r.err).not.toContain("waiting");
    }
    const never = edit((s) => {
      s.runs = { workflow_runs: [] };
    });
    const r = run(never);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`no ci.yml run at ${SHA}`);
    expect(waits(r)).toBe(0);
  });

  describe("a run at the same commit on any branch proves it (cloud #729)", () => {
    const PL = 88;
    const redMain = (): State =>
      edit((s) => {
        s.runs = {
          workflow_runs: [
            {
              id: 77,
              head_sha: SHA,
              head_branch: "main",
              event: "push",
              status: "completed",
              conclusion: "failure",
              created_at: "2026-11-15T01:00:00Z",
              run_attempt: 1,
              run_started_at: "2026-11-15T00:00:00Z",
            },
            {
              id: PL,
              head_sha: SHA,
              head_branch: "pin-land/v0.200.0",
              event: "push",
              status: "completed",
              conclusion: "success",
              created_at: "2026-11-15T00:00:00Z",
              run_attempt: 1,
              run_started_at: "2026-11-15T00:00:00Z",
            },
          ],
        };
        s["jobs-77"] = jobsOf(JOBS, "failure");
        s[`jobs-${PL}`] = jobsOf(JOBS);
      });
    it("a green pin-land run at the same SHA passes while main's push run is red", () => {
      const r = run(redMain());
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("passed cloud CI and public CI");
    });
    it("a red-only SHA refuses", () => {
      const s = redMain();
      s[`jobs-${PL}`] = jobsOf(JOBS, "failure");
      (
        s.runs as { workflow_runs: { id: number; conclusion: string }[] }
      ).workflow_runs[1].conclusion = "failure";
      expect(run(s).code).toBe(1);
    });
    it("an unknown required job refuses", () => {
      const s = redMain();
      s[`jobs-${PL}`] = {
        total_count: JOBS.length,
        jobs: JOBS.map((name, i) => ({
          name,
          status: i === 3 ? "in_progress" : "completed",
          conclusion: i === 3 ? null : "success",
          run_attempt: 1,
          started_at: "2026-11-15T00:01:00Z",
        })),
      };
      const r = run(s);
      expect(r.code).toBe(1);
      expect(r.err).toContain("reads unknown");
    });
    it("a green run at a different SHA refuses", () => {
      const s = redMain();
      (
        s.runs as { workflow_runs: { head_sha: string }[] }
      ).workflow_runs[1].head_sha = "e".repeat(40);
      expect(run(s).code).toBe(1);
    });
  });

  it("refuses a run in which the pin-only short path ran, and an unknown pin-only step", () => {
    const withStep = (st: object) => {
      const s = good();
      s.jobs.jobs[0].steps = [{ name: "pin-only bot PR", ...st }];
      return s;
    };
    expect(
      run(withStep({ status: "completed", conclusion: "skipped" })).code,
    ).toBe(0);
    const ran = run(withStep({ status: "completed", conclusion: "success" }));
    expect(ran.code).toBe(1);
    expect(ran.err).toContain("pin-only short path");
    const unknown = run(withStep({ status: "pending", conclusion: null }));
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("not known yet");
  });

  it("counts a whole-workflow rerun and refuses a failed-only one", () => {
    const rerun = { run_attempt: 2, run_started_at: "2026-11-15T02:00:00Z" };
    const whole = good();
    whole.runs = runOf(77, SHA, rerun);
    whole.jobs = {
      total_count: JOBS.length,
      jobs: JOBS.map((name) => ({
        name,
        status: "completed",
        conclusion: "success",
        run_attempt: 2,
        started_at: "2026-11-15T02:00:30Z",
        steps: [
          {
            name: "pin-only bot PR",
            status: "completed",
            conclusion: "skipped",
          },
        ],
      })),
    };
    expect(run(whole).code).toBe(0);
    const failedOnly = good();
    failedOnly.runs = runOf(77, SHA, rerun);
    failedOnly.jobs.jobs[0].run_attempt = 2;
    failedOnly.jobs.jobs[0].started_at = "2026-11-15T02:00:30Z";
    const r = run(failedOnly);
    expect(r.code).toBe(1);
    expect(r.err).toContain("failed-only rerun");
  });

  it("refuses when a required job is red, missing, skipped or duplicated", () => {
    for (const name of JOBS) {
      for (const conclusion of ["failure", "skipped"]) {
        const r = run(
          edit((s) => {
            s.jobs.jobs.find(
              (j: { name: string }) => j.name === name,
            ).conclusion = conclusion;
          }),
        );
        expect(r.code, `${name} ${conclusion}`).toBe(1);
        expect(r.err).toContain(
          `job ${name} reads ${conclusion === "failure" ? "failed" : "skipped"}`,
        );
      }
      const gone = run(
        edit((s) => {
          s.jobs.jobs = s.jobs.jobs.filter(
            (j: { name: string }) => j.name !== name,
          );
          s.jobs.total_count = JOBS.length - 1;
        }),
      );
      expect(gone.code, `${name} missing`).toBe(1);
      expect(gone.err).toContain(`job ${name}: missing`);
    }
    const dup = run(
      edit((s) => {
        s.jobs.jobs.push({
          name: "lint",
          status: "completed",
          conclusion: "success",
        });
        s.jobs.total_count = JOBS.length + 1;
      }),
    );
    expect(dup.code).toBe(1);
    expect(dup.err).toContain("job lint: more than one");
  });

  it("refuses a commit that is not on main", () => {
    const r = run(
      edit((s) => {
        s.compare.status = "diverged";
      }),
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not on main");
  });

  it("fails closed on an unreadable or unparsable answer, whichever call it is", () => {
    for (const k of [
      "ref",
      "compare",
      "runs",
      "jobs",
      "pub-runs",
      "pub-jobs",
    ]) {
      const gone = run(
        edit((s) => {
          s[k] = undefined;
        }),
      );
      expect(gone.code, `${k} missing`).toBe(1);
      expect(gone.err).toContain("CI guard failed");
      const junk = run(
        edit((s) => {
          s[k] = "not json";
        }),
      );
      expect(junk.code, `${k} junk`).toBe(1);
    }
    const paged = run(
      edit((s) => {
        s.jobs.total_count = 150;
      }),
    );
    expect(paged.code).toBe(1);
    expect(paged.err).toContain("more than one page");
  });

  it("refuses a bad tag before any call", () => {
    const r = run(good(), "main");
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
  });

  describe("a different commit never proves this one, tree-equal or not", () => {
    const MG_HEAD = "a".repeat(40);
    const TREE = "b".repeat(40);
    it("refuses when only a green merge-queue run at another commit with the same tree exists", () => {
      const s = good();
      s.runs = running(SHA, "in_progress"); // the push run is still going
      s.gitcommit = { tree: { sha: TREE } };
      s[`gitcommit-${MG_HEAD}`] = { tree: { sha: TREE } };
      s.mgruns = {
        workflow_runs: [
          {
            id: 88,
            head_sha: MG_HEAD,
            event: "merge_group",
            status: "completed",
            conclusion: "success",
          },
        ],
      };
      s["jobs-88"] = jobsOf(JOBS);
      const r = run(s);
      expect(r.code).toBe(1);
      expect(r.err).toContain("run 77 is in_progress, not finished");
      expect(r.calls.some((c) => c.includes("merge_group"))).toBe(false);
    });
    it("refuses a green run whose head sha is another commit", () => {
      const s = good();
      s.runs = runOf(77, MG_HEAD);
      expect(run(s).code).toBe(1);
    });
  });

  describe("M1: public CI on the exact PUBLIC_PIN sha", () => {
    it("reads the pin at the tag's commit and checks that sha in the public repo", () => {
      const r = run(good());
      expect(
        r.calls.some((c) => c.includes(`contents/PUBLIC_PIN?ref=${SHA}`)),
      ).toBe(true);
      expect(
        r.calls.some(
          (c) =>
            c.includes(`repos/${PUB}/actions/workflows/ci.yml/runs`) &&
            c.includes(`head_sha=${PSHA}`),
        ),
      ).toBe(true);
    });

    it("accepts a push or a merge_group run, refuses a run at another sha or another event", () => {
      expect(
        run(
          edit((s) => {
            s["pub-runs"] = runOf(55, PSHA, { event: "push" });
          }),
        ).code,
      ).toBe(0);
      for (const bad of [
        runOf(55, "e".repeat(40), { event: "merge_group" }),
        runOf(55, PSHA, { event: "pull_request" }),
      ]) {
        const r = run(
          edit((s) => {
            s["pub-runs"] = bad;
          }),
        );
        expect(r.code).toBe(1);
        expect(r.err).toContain("no public CI push/merge-queue run");
      }
    });

    it("passes when the public run failed only through a non-required job", () => {
      const r = run(
        edit((s) => {
          s["pub-runs"] = running(PSHA, "completed", "failure");
          s["pub-jobs"].jobs.push({
            name: "public-only",
            status: "completed",
            conclusion: "failure",
          });
          s["pub-jobs"].total_count = PJOBS.length + 1;
        }),
      );
      expect(r.code, r.err).toBe(0);
    });

    describe("a finished job GitHub still marks in_progress (#702)", () => {
      const stale = (over: object) =>
        edit((s) => {
          Object.assign(
            s["pub-jobs"].jobs.find(
              (j: { name: string }) => j.name === "no-test-hooks",
            ),
            { status: "in_progress", ...over },
          );
        });

      it("passes when it has a success conclusion and completed_at", () => {
        const r = run(
          stale({
            conclusion: "success",
            completed_at: "2026-11-15T00:05:00Z",
          }),
        );
        expect(r.code).toBe(0);
      });

      it("fails when it has no conclusion and no completed_at", () => {
        const r = run(stale({ conclusion: null, completed_at: null }));
        expect(r.code).toBe(1);
        expect(r.err).toContain("job no-test-hooks: not completed");
      });

      it("fails when it has a conclusion but no completed_at", () => {
        const r = run(stale({ conclusion: "success", completed_at: null }));
        expect(r.err).toContain("job no-test-hooks: not completed");
      });

      it.each(["", false, "garbage"])(
        "fails when completed_at is %j",
        (completed_at) => {
          const r = run(stale({ conclusion: "success", completed_at }));
          expect(r.code).toBe(1);
          expect(r.err).toContain("job no-test-hooks: not completed");
        },
      );

      it("fails naming the conclusion when it is not success", () => {
        const r = run(
          stale({
            conclusion: "failure",
            completed_at: "2026-11-15T00:05:00Z",
          }),
        );
        expect(r.code).toBe(1);
        expect(r.err).toContain("job no-test-hooks: failure");
      });
    });

    it("refuses a red or missing public job", () => {
      for (const name of PJOBS) {
        const red = run(
          edit((s) => {
            s["pub-jobs"].jobs.find(
              (j: { name: string }) => j.name === name,
            ).conclusion = "failure";
          }),
        );
        expect(red.code, name).toBe(1);
        expect(red.err).toContain(`job ${name}: failure`);
        const gone = run(
          edit((s) => {
            s["pub-jobs"].jobs = s["pub-jobs"].jobs.filter(
              (j: { name: string }) => j.name !== name,
            );
            s["pub-jobs"].total_count = PJOBS.length - 1;
          }),
        );
        expect(gone.err, `${name} missing`).toContain(`job ${name}: missing`);
      }
    });

    it("refuses a public run that is still running, without waiting", () => {
      const s = good();
      s["pub-runs"] = running(PSHA, "in_progress", null, {
        event: "merge_group",
      });
      const r = run(s);
      expect(r.code).toBe(1);
      expect(r.err).toContain("public CI run 77");
      expect(r.err).toContain("is in_progress, not finished");
      expect(waits(r)).toBe(0);
    });
  });

  describe("--sha mode (used by release.yml before tagging)", () => {
    const runSha = (state: State, args: string[]) => {
      const sb = sandbox({ gh });
      const dir = join(sb.dir, "state");
      mkdirSync(dir);
      for (const [k, v] of Object.entries(state))
        if (v !== undefined)
          writeFileSync(
            join(dir, `${k}.json`),
            typeof v === "string" ? v : JSON.stringify(v),
          );
      return sb.run(["bash", SCRIPT, ...args], {
        env: {
          STATE: dir,
          GH_TOKEN: "gh-token-SHOULD-NEVER-APPEAR",
          GITHUB_REPOSITORY: REPO,
        },
      });
    };

    it("passes without resolving a tag when both cloud CI and public CI are green", () => {
      const s = good();
      s.ref = undefined;
      const r = runSha(s, ["--sha", SHA, PSHA]);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("passed cloud CI and public CI");
    });

    it("refuses when cloud CI or public CI is red, and exits 2 on bad sha", () => {
      const noCloud = edit((s) => {
        s.ref = undefined;
        s.runs = { workflow_runs: [] };
      });
      expect(runSha(noCloud, ["--sha", SHA, PSHA]).code).toBe(1);
      const noPub = edit((s) => {
        s.ref = undefined;
        s["pub-runs"] = { workflow_runs: [] };
      });
      expect(runSha(noPub, ["--sha", SHA, PSHA]).code).toBe(1);
      expect(runSha(good(), ["--sha", "short", PSHA]).code).toBe(2);
    });
  });
});
