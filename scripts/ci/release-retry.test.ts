// cloud #264: a failed release-chain run has its failed jobs rerun, at most twice, one layer only.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const dir = dirname(fileURLToPath(import.meta.url));
const text = readFileSync(
  join(dir, "../../.github/workflows/release-retry.yml"),
  "utf8",
);
const wf = parse(text);
type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
};
const CHAIN = [
  "hosted-release",
  "hosted-publish",
  "staging-release-chain",
  "deploy-hosted-platform",
  "prod-release-chain",
  "cloud-release-stage",
  "cloud-release-prod",
];

describe("release-retry", () => {
  it("runs when any release-chain workflow completes", () => {
    expect(Object.keys(wf.on)).toEqual(["workflow_run"]);
    expect(wf.on.workflow_run).toEqual({
      workflows: CHAIN,
      types: ["completed"],
    });
    expect(wf.permissions).toEqual({});
  });

  it("each named workflow exists under that name, and redline-staging is left to redline-retry", () => {
    for (const name of CHAIN) {
      const own = parse(
        readFileSync(join(dir, `../../.github/workflows/${name}.yml`), "utf8"),
      );
      expect(own.name, name).toBe(name);
    }
    expect(wf.on.workflow_run.workflows).not.toContain("redline-staging");
  });

  it("retries only failed attempts 1 and 2 on main, never a dry run or a hand dispatch", () => {
    const cond = String(wf.jobs.retry.if);
    for (const c of [
      "github.event.workflow_run.conclusion == 'failure'",
      "github.event.workflow_run.run_attempt <= 2",
      "github.event.workflow_run.head_branch == 'main'",
      "!contains(github.event.workflow_run.display_title, '(dry run)')",
      "github.event.workflow_run.event != 'workflow_dispatch'",
      "contains(github.event.workflow_run.display_title, ' [sc')",
      "contains(github.event.workflow_run.display_title, ' [p')",
      "contains(github.event.workflow_run.display_title, ' [c')",
    ])
      expect(cond).toContain(c);
    // The three ||s only let a chain's own child through: the staging deploy
    // (" [sc..]"), the prod publish (" [p..]") and the prod deploy (" [c..]").
    expect(cond.match(/\|\|/g)?.length).toBe(3);
  });

  // Mirrors the job's condition for the cases that matter (GitHub's contains()
  // is a case-insensitive substring test).
  const retried = (r: {
    conclusion: string;
    attempt: number;
    event: string;
    title: string;
    branch?: string;
  }) =>
    r.conclusion === "failure" &&
    r.attempt <= 2 &&
    (r.branch ?? "main") === "main" &&
    !r.title.toLowerCase().includes("(dry run)") &&
    (r.event !== "workflow_dispatch" ||
      [" [sc", " [p", " [c"].some((m) => r.title.toLowerCase().includes(m)));
  const fail = { conclusion: "failure", attempt: 1 };

  it("the prod chain's own deploy and publish are retried on their own (cloud #264: the chain waits for nothing); so is a failed chain step", () => {
    expect(
      retried({
        ...fail,
        event: "workflow_dispatch",
        title: "deploy-hosted-platform prod v0.246.1 [c45669888802-1]",
      }),
    ).toBe(true);
    expect(
      retried({
        ...fail,
        event: "workflow_dispatch",
        title: "hosted-publish prod v0.246.1 [p45669888802-1]",
      }),
    ).toBe(true);
    // A hand prod deploy or publish (no chain id) waits for a person.
    for (const title of [
      "deploy-hosted-platform prod v0.246.1",
      "hosted-publish prod v0.246.1",
    ])
      expect(retried({ ...fail, event: "workflow_dispatch", title })).toBe(
        false,
      );
    expect(
      retried({ ...fail, event: "workflow_run", title: "prod-release-chain" }),
    ).toBe(true);
  });

  it("a staging-chain deploy is retried, since staging-release-chain waits for nothing", () => {
    expect(
      retried({
        ...fail,
        event: "workflow_dispatch",
        title: "deploy-hosted-platform staging v0.246.1 [sc45693158538-1]",
      }),
    ).toBe(true);
    expect(
      retried({
        ...fail,
        event: "workflow_dispatch",
        title: "deploy-hosted-platform staging v0.246.1",
      }),
    ).toBe(false);
    expect(
      retried({
        ...fail,
        event: "workflow_dispatch",
        title: "hosted-release (dry run)",
      }),
    ).toBe(false);
    expect(retried({ ...fail, event: "push", title: "hosted-release" })).toBe(
      true,
    );
    expect(
      retried({ ...fail, event: "push", title: "cloud-release-stage" }),
    ).toBe(true);
    expect(
      retried({
        ...fail,
        event: "workflow_dispatch",
        title: "cloud-release-stage (dry run)",
      }),
    ).toBe(false);
    expect(
      retried({
        ...fail,
        event: "workflow_run",
        title: "cloud-release-prod redline-staging v0.294.1",
      }),
    ).toBe(true);
    expect(
      retried({ ...fail, attempt: 3, event: "push", title: "hosted-release" }),
    ).toBe(false);
  });

  it("the prod chain waits on nothing, and a failed child's step reads the child again rather than dispatching it", () => {
    const chain = readFileSync(
      join(dir, "../../.github/workflows/prod-release-chain.yml"),
      "utf8",
    );
    expect(chain).not.toMatch(/and wait for its run/);
    expect(chain).toContain("prod-release-chain.ts child");
    expect(text).toContain(
      "A rerun of a\n# failed prod-release-chain job never dispatches a child again",
    );
  });

  it("backs off, then reruns only the failed jobs with an App token narrowed to actions, and never checks out code", () => {
    const job = wf.jobs.retry;
    expect(job.environment).toBe("release-app");
    expect(job.permissions).toEqual({ issues: "write" });
    const steps = job.steps as Step[];
    expect(steps.some((s) => s.uses?.startsWith("actions/checkout@"))).toBe(
      false,
    );
    const app = steps.find((s) => s.id === "app");
    expect(app?.uses).toMatch(/^actions\/create-github-app-token@[0-9a-f]{40}/);
    const perms = Object.keys(app?.with ?? {}).filter((k) =>
      k.startsWith("permission-"),
    );
    expect(perms).toEqual(["permission-actions"]);
    expect(app?.with?.["permission-actions"]).toBe("write");
    const rerun = steps.find((s) => s.run?.includes("gh run rerun"));
    expect(rerun?.env?.GH_TOKEN).toBe("${{ steps.app.outputs.token }}");
    expect(rerun?.run).toContain(
      'gh run rerun "$RUN_ID" --failed --repo "$REPO"',
    );
    expect(rerun?.run).toMatch(/sleep 30; else sleep 120/);
    for (const s of steps) expect(s.run ?? "").not.toMatch(/--job/);
    expect(job["timeout-minutes"]).toBeGreaterThanOrEqual(3);
  });

  // Leo, 2026-11-26 18:44:02Z: "Yes, keep only 'gave up'". When the last
  // allowed attempt fails, one comment on #428, on that event only.
  it("attempt 3 failed: one 'gave up' comment on #428 with the default token, for the same runs the retry covers", () => {
    const job = wf.jobs.gave_up;
    const cond = String(job.if);
    for (const c of [
      "github.event.workflow_run.conclusion == 'failure'",
      "github.event.workflow_run.run_attempt == 3",
      "github.event.workflow_run.head_branch == 'main'",
      "!contains(github.event.workflow_run.display_title, '(dry run)')",
      "github.event.workflow_run.event != 'workflow_dispatch'",
      "contains(github.event.workflow_run.display_title, ' [sc')",
      "contains(github.event.workflow_run.display_title, ' [p')",
      "contains(github.event.workflow_run.display_title, ' [c')",
    ])
      expect(cond).toContain(c);
    expect(cond).not.toContain("run_attempt <= 2");
    // The retry job never runs on attempt 3, so the two never both act.
    expect(String(wf.jobs.retry.if)).toContain("run_attempt <= 2");
    expect(job.permissions).toEqual({ issues: "write" });
    expect(job).not.toHaveProperty("environment");
    const steps = job.steps as Step[];
    expect(steps).toHaveLength(1);
    const s = steps[0] as Step;
    expect(s.env?.GH_TOKEN).toBe("${{ github.token }}");
    // No rerun, no wait, no checkout: it only says so.
    expect(s.run).not.toMatch(/gh run rerun|sleep/);
    expect(s.uses).toBeUndefined();
    // The event's own fields, through env, never interpolated into the script.
    expect(s.env).toMatchObject({
      RUN_ID: "${{ github.event.workflow_run.id }}",
      CREATED_AT: "${{ github.event.workflow_run.created_at }}",
      URL: "${{ github.event.workflow_run.html_url }}",
      NAME: "${{ github.event.workflow_run.name }}",
      TITLE: "${{ github.event.workflow_run.display_title }}",
    });
    expect(s.run).not.toContain("${{");
    // Which runs: the retry's own filter, at attempt 3.
    const gaveUp = (r: {
      conclusion: string;
      attempt: number;
      event: string;
      title: string;
      branch?: string;
    }) =>
      r.conclusion === "failure" &&
      r.attempt === 3 &&
      (r.branch ?? "main") === "main" &&
      !r.title.toLowerCase().includes("(dry run)") &&
      (r.event !== "workflow_dispatch" ||
        [" [sc", " [p", " [c"].some((m) => r.title.toLowerCase().includes(m)));
    const third = { conclusion: "failure", attempt: 3 };
    expect(gaveUp({ ...third, event: "push", title: "hosted-release" })).toBe(
      true,
    );
    expect(
      gaveUp({
        ...third,
        event: "workflow_dispatch",
        title: "deploy-hosted-platform prod v0.252.0 [c45839289083-1]",
      }),
    ).toBe(true);
    expect(
      gaveUp({ ...third, attempt: 2, event: "push", title: "hosted-release" }),
    ).toBe(false);
    expect(
      gaveUp({
        ...third,
        conclusion: "success",
        event: "push",
        title: "hosted-release",
      }),
    ).toBe(false);
    expect(
      gaveUp({
        ...third,
        event: "workflow_dispatch",
        title: "deploy-hosted-platform prod v0.252.0",
      }),
    ).toBe(false);
  });
  it("posts once per exhausted source run across redelivery and refuses to post after a failed lookup", () => {
    const step = wf.jobs.gave_up.steps[0];
    expect(wf.concurrency).toEqual({
      group: "release-retry-${{ github.event.workflow_run.id }}",
      "cancel-in-progress": false,
    });
    let comments: { id: number; body: string; user: { login: string } }[] = [];
    function deliver(id: string, lookupStatus = 0) {
      return spawnSync(
        "bash",
        [
          "-c",
          `
        gh() {
          case "$1" in
            api)
              [[ "$*" == *"repos/org/repo/issues/428/comments"* && "$*" == *"--paginate"* ]] || return 1
              printf '%s\\n' "$COMMENTS"
              return "$LOOKUP_STATUS" ;;
            issue)
              [[ "$1 $2 $3 $4 $5 $6" == "issue comment 428 --repo org/repo --body" ]] || return 1
              printf '%s' "$7" ;;
            *) return 1 ;;
          esac
        }
        ${step.run}`,
        ],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            COMMENTS: JSON.stringify(comments),
            LOOKUP_STATUS: String(lookupStatus),
            RUN_ID: id,
            CREATED_AT: "2026-11-26T18:00:00Z",
            URL: `https://github.com/org/repo/actions/runs/${id}`,
            REPO: "org/repo",
            NAME: "hosted-release",
            TITLE: "release v1.0.0",
          },
        },
      );
    }
    const first = deliver("123");
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(
      "Gave up: hosted-release (release v1.0.0) failed on attempt 3, https://github.com/org/repo/actions/runs/123.",
    );
    comments = [
      { id: 1, body: first.stdout, user: { login: "github-actions[bot]" } },
    ];
    expect(deliver("123")).toMatchObject({ status: 0, stdout: "" });
    expect(deliver("124").stdout).toContain("actions/runs/124");
    expect(deliver("125", 42)).toMatchObject({ status: 42, stdout: "" });
  });
});
