import { describe, expect, it } from "vitest";
import {
  CI_WORKFLOW,
  collectPinLandTriage,
  compareTags,
  DEFAULT_MAX_COMMITS,
  extractFailedCiJobs,
  extractPublicCommits,
  formatPinLandTriageBody,
  formatReproCommand,
  MAX_BODY_LENGTH,
  MAX_COMMITS,
  MAX_INLINE_TEXT_LENGTH,
  PUBLIC_REPO,
  parsePinLandTriageContext,
  parsePinRef,
  pickNewestStagedBranch,
  sanitizeCodeSpan,
  sanitizeInlineText,
} from "./cloud-pin-land-triage.ts";
import type { Exec } from "./gh-retry.ts";

const OLD_SHA = "1111111111111111111111111111111111111111";
const NEW_SHA = "2222222222222222222222222222222222222222";
const MAIN_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BRANCH_HEAD_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const RUN_URL =
  "https://github.com/open-artifacts-ai/open-artifacts-cloud/actions/runs/9001";
const CI_RUN_URL =
  "https://github.com/open-artifacts-ai/open-artifacts-cloud/actions/runs/9000";
const COMPARE_URL = `https://github.com/${PUBLIC_REPO}/compare/${OLD_SHA}...${NEW_SHA}`;

describe("parsePinRef", () => {
  it("parses tag and sha from PUBLIC_PIN text", () => {
    expect(parsePinRef(`# comment\ntag=v0.350.2\nsha=${OLD_SHA}\n`)).toEqual({
      tag: "v0.350.2",
      sha: OLD_SHA,
    });
  });

  it("returns partial refs when only tag or only sha is valid", () => {
    expect(parsePinRef("tag=v0.350.2\nsha=not-a-sha\n")).toEqual({
      tag: "v0.350.2",
    });
    expect(parsePinRef(`tag=bad\nsha=${OLD_SHA}\n`)).toEqual({
      sha: OLD_SHA,
    });
  });

  it("returns undefined for unreadable pin text", () => {
    expect(parsePinRef("junk")).toBeUndefined();
    expect(parsePinRef("")).toBeUndefined();
  });
});

describe("compareTags", () => {
  it("compares semver tags numerically", () => {
    expect(compareTags("v0.9.0", "v0.10.0")).toBeLessThan(0);
    expect(compareTags("v0.350.2", "v0.350.10")).toBeLessThan(0);
    expect(compareTags("v1.0.0", "v0.999.999")).toBeGreaterThan(0);
    expect(compareTags("v0.350.2", "v0.350.2")).toBe(0);
  });
});

describe("pickNewestStagedBranch", () => {
  it("picks the highest semver pin-land branch and ignores malformed refs", () => {
    const picked = pickNewestStagedBranch([
      { ref: "refs/heads/pin-land/nope", object: { sha: MAIN_SHA } },
      { ref: "refs/heads/pin-land/v0.350.9", object: { sha: MAIN_SHA } },
      {
        ref: "refs/heads/pin-land/v0.350.10",
        object: { sha: BRANCH_HEAD_SHA },
      },
      { ref: "refs/heads/pin-land/v0.350.2", object: { sha: MAIN_SHA } },
    ]);
    expect(picked).toEqual({
      branch: "pin-land/v0.350.10",
      tag: "v0.350.10",
      headSha: BRANCH_HEAD_SHA,
    });
  });

  it("omits headSha when the object sha is missing or invalid", () => {
    expect(
      pickNewestStagedBranch([
        { ref: "refs/heads/pin-land/v0.351.0", object: { sha: "short" } },
      ]),
    ).toEqual({ branch: "pin-land/v0.351.0", tag: "v0.351.0" });
  });

  it("returns undefined for empty or non-array input", () => {
    expect(pickNewestStagedBranch([])).toBeUndefined();
    expect(pickNewestStagedBranch(null)).toBeUndefined();
  });
});

describe("extractPublicCommits", () => {
  it("extracts short SHAs, first-line PR titles, totalCommits, and compareUrl", () => {
    const out = extractPublicCommits({
      html_url: COMPARE_URL,
      total_commits: 42,
      commits: [
        {
          sha: "abcdef1234567890abcdef1234567890abcdef12",
          commit: {
            message: "feat(server): add widget endpoint (#1234)\n\nBody text.",
          },
        },
        {
          sha: "9876543210fedcba9876543210fedcba98765432",
          commit: { message: "\n  fix(web): trim leading blank line (#1235)" },
        },
        {
          sha: "",
          commit: { message: "" },
        },
      ],
    });
    expect(out).toEqual({
      compareUrl: COMPARE_URL,
      totalCommits: 42,
      commits: [
        { sha: "abcdef1", title: "feat(server): add widget endpoint (#1234)" },
        { sha: "9876543", title: "fix(web): trim leading blank line (#1235)" },
        { sha: "unknown", title: "(no commit message)" },
      ],
    });
  });

  it("returns empty results for malformed input", () => {
    expect(extractPublicCommits(null)).toEqual({
      commits: [],
      totalCommits: 0,
    });
  });
});

describe("extractFailedCiJobs", () => {
  it("keeps only failed jobs and extracts their first failed step when available", () => {
    const out = extractFailedCiJobs([
      {
        name: "lint",
        status: "completed",
        conclusion: "success",
        steps: [{ name: "Biome", status: "completed", conclusion: "success" }],
      },
      {
        name: "typecheck",
        status: "completed",
        conclusion: "failure",
        steps: [
          { name: "Checkout", status: "completed", conclusion: "success" },
          {
            name: "Run tsc",
            status: "completed",
            conclusion: "failure",
          },
          {
            name: "Upload logs",
            status: "completed",
            conclusion: "failure",
          },
        ],
      },
      {
        name: "e2e",
        status: "completed",
        conclusion: "timed_out",
        steps: [{ name: "Setup", status: "completed", conclusion: "success" }],
      },
      {
        name: "pending-job",
        status: "in_progress",
        conclusion: null,
      },
    ]);
    expect(out).toEqual([
      { name: "typecheck", failedStep: "Run tsc" },
      { name: "e2e" },
    ]);
  });
});

describe("parsePinLandTriageContext", () => {
  it("parses valid triage context JSON and drops invalid fields", () => {
    expect(
      parsePinLandTriageContext(
        JSON.stringify({
          branch: "pin-land/v0.351.0",
          branchHeadSha: BRANCH_HEAD_SHA,
          ciRunId: 9000,
          ciRunAttempt: 1,
          ciRunUrl: CI_RUN_URL,
        }),
      ),
    ).toEqual({
      branch: "pin-land/v0.351.0",
      branchHeadSha: BRANCH_HEAD_SHA,
      ciRunId: 9000,
      ciRunAttempt: 1,
      ciRunUrl: CI_RUN_URL,
    });
    expect(parsePinLandTriageContext("not json")).toBeUndefined();
    expect(
      parsePinLandTriageContext(
        JSON.stringify({ branch: "main", ciRunId: 0, ciRunAttempt: -1 }),
      ),
    ).toBeUndefined();
  });
});

describe("sanitizeInlineText and sanitizeCodeSpan", () => {
  it("collapses whitespace/newlines, escapes markdown, neutralizes mentions, and bounds length", () => {
    const malicious =
      "line1\n# heading\r\n[link](http://evil)\t`code` @user <tag>";
    const clean = sanitizeInlineText(malicious);
    expect(clean).not.toMatch(/[\r\n\t]/);
    expect(clean).toContain("\\# heading");
    expect(clean).toContain("\\[link\\](http://evil)");
    expect(clean).toContain("\\`code\\`");
    expect(clean).toContain("@\u200buser");
    expect(clean).not.toContain("@user");
    expect(clean).toContain("\\<tag\\>");

    const long = "a".repeat(300);
    expect(sanitizeInlineText(long).length).toBeLessThanOrEqual(
      MAX_INLINE_TEXT_LENGTH,
    );
    expect(sanitizeInlineText(long).endsWith("...")).toBe(true);

    const span = sanitizeCodeSpan("step\n`rm -rf`\t@admin");
    expect(span).not.toMatch(/[\r\n\t`]/);
    expect(span).toContain("@\u200badmin");
    expect(span).not.toContain("@admin");
  });
});

describe("formatReproCommand", () => {
  it("checks out exact failing SHA in detached HEAD mode when sha is provided", () => {
    const cmd = formatReproCommand(
      "pin-land/v0.351.0",
      "v0.351.0",
      BRANCH_HEAD_SHA,
    );
    expect(cmd).toContain("git fetch origin pin-land/v0.351.0");
    expect(cmd).toContain(`git checkout --detach ${BRANCH_HEAD_SHA}`);
    expect(cmd).not.toContain("git checkout pin-land/");
    expect(cmd).toContain("fetch origin tag v0.351.0");
    expect(cmd).toContain("scripts/dev-overlay.sh /tmp/oa-overlay-v0.351.0");
  });

  it("checks out FETCH_HEAD in detached HEAD mode when sha is missing or invalid", () => {
    const cmd = formatReproCommand("pin-land/v0.351.0", "v0.351.0", "not-sha");
    expect(cmd).toContain("git fetch origin pin-land/v0.351.0");
    expect(cmd).toContain("git checkout --detach FETCH_HEAD");
    expect(cmd).not.toContain("git checkout pin-land/");
  });

  it("falls back cleanly when branch or tag is missing or invalid", () => {
    const branchOnly = formatReproCommand("pin-land/v0.351.0", undefined);
    expect(branchOnly).toContain("git checkout --detach FETCH_HEAD");
    expect(branchOnly).toContain("scripts/dev-overlay.sh /tmp/oa-overlay");
    expect(formatReproCommand("bad; rm -rf /", "bad")).toBe(
      "git fetch origin\nscripts/dev-overlay.sh /tmp/oa-overlay",
    );
  });
});

describe("formatPinLandTriageBody", () => {
  it("formats a complete structured triage report", () => {
    const body = formatPinLandTriageBody({
      attempt: 1,
      runUrl: RUN_URL,
      pinLandFailedJobs: [
        {
          name: "land",
          failedStep: "Land the newest staged pin that CI passed",
        },
      ],
      triage: {
        branch: "pin-land/v0.351.0",
        branchHeadSha: BRANCH_HEAD_SHA,
        oldPin: { tag: "v0.350.2", sha: OLD_SHA },
        newPin: { tag: "v0.351.0", sha: NEW_SHA },
        compareUrl: COMPARE_URL,
        commits: [
          { sha: "abc1234", title: "feat: public change (#4001)" },
          { sha: "def5678", title: "fix: another change (#4002)" },
        ],
        totalCommits: 2,
        ciRunUrl: CI_RUN_URL,
        failedCiJobs: [
          { name: "overlay-tests", failedStep: "Run vitest" },
          { name: "e2e" },
        ],
      },
    });

    expect(body).toContain("pin-land failed (attempt 1)");
    expect(body).toContain(RUN_URL);
    expect(body).toContain("`v0.350.2` (`1111111`) -> `v0.351.0` (`2222222`)");
    expect(body).toContain("`v0.350.2..v0.351.0`");
    expect(body).toContain(COMPARE_URL);
    expect(body).toContain("Staged branch: `pin-land/v0.351.0`");
    expect(body).toContain("- `abc1234` feat: public change (\\#4001)");
    expect(body).toContain("- `def5678` fix: another change (\\#4002)");
    expect(body).toContain(`CI run: ${CI_RUN_URL}`);
    expect(body).toContain("- **overlay-tests** (failed step: `Run vitest`)");
    expect(body).toContain("- **e2e**");
    expect(body).toContain(`git checkout --detach ${BRANCH_HEAD_SHA}`);
    expect(body).toContain("scripts/dev-overlay.sh /tmp/oa-overlay-v0.351.0");
  });

  it("caps public commits at 25 by default, clamps maxCommits <= 25, and appends +N more", () => {
    const commits = Array.from({ length: 30 }, (_, idx) => ({
      sha: String(idx).padStart(7, "0"),
      title: `commit #${idx + 1}`,
    }));
    const body = formatPinLandTriageBody({
      attempt: 1,
      runUrl: RUN_URL,
      pinLandFailedJobs: [{ name: "land", failedStep: "Land" }],
      maxCommits: 100,
      triage: {
        oldPin: { tag: "v0.350.2", sha: OLD_SHA },
        newPin: { tag: "v0.351.0", sha: NEW_SHA },
        compareUrl: COMPARE_URL,
        commits,
        totalCommits: 40,
      },
    });

    expect(DEFAULT_MAX_COMMITS).toBe(25);
    expect(MAX_COMMITS).toBe(25);
    expect(body).toContain("commit \\#25");
    expect(body).not.toContain("commit \\#26");
    expect(body).toContain(`_+15 more_ ([full diff](${COMPARE_URL}))`);
  });

  it("sanitizes malicious commit titles, job names, and step names", () => {
    const body = formatPinLandTriageBody({
      attempt: 1,
      runUrl: RUN_URL,
      pinLandFailedJobs: [
        {
          name: "land\n# evil-job @ops",
          failedStep: "step [click](http://evil) `cmd` @team",
        },
      ],
      triage: {
        oldPin: { tag: "v0.350.2", sha: OLD_SHA },
        newPin: { tag: "v0.351.0", sha: NEW_SHA },
        commits: [
          {
            sha: "abc1234",
            title: "feat: bad\n# heading\n[link](http://evil) `code` @user",
          },
        ],
        totalCommits: 1,
        ciRunUrl: CI_RUN_URL,
        failedCiJobs: [
          {
            name: "ci\n[evil](http://evil) @sec",
            failedStep: "Run\n`bad` @bot",
          },
        ],
      },
    });

    expect(body).not.toContain("\n# heading");
    expect(body).not.toContain("\n# evil-job");
    expect(body).not.toContain("[link](http://evil)");
    expect(body).not.toContain("[click](http://evil)");
    expect(body).not.toContain("[evil](http://evil)");
    expect(body).not.toContain("@user");
    expect(body).not.toContain("@ops");
    expect(body).not.toContain("@team");
    expect(body).not.toContain("@sec");
    expect(body).not.toContain("@bot");
    expect(body).toContain("@\u200buser");
    expect(body).toContain("\\[link\\](http://evil)");
    expect(body).toContain("\\# heading");
    expect(body).toContain("\\`code\\`");
  });

  it("enforces body length <= 60_000 for 25 titles of 3,000 chars each and for oversized job lists", () => {
    const hugeCommits = Array.from({ length: 25 }, (_, idx) => ({
      sha: String(idx).padStart(7, "0"),
      title: `title-${idx}-${"x".repeat(3000)}`,
    }));
    const bodyFromCommits = formatPinLandTriageBody({
      attempt: 1,
      runUrl: RUN_URL,
      pinLandFailedJobs: [{ name: "land", failedStep: "Land" }],
      triage: {
        oldPin: { tag: "v0.350.2", sha: OLD_SHA },
        newPin: { tag: "v0.351.0", sha: NEW_SHA },
        commits: hugeCommits,
        totalCommits: 25,
      },
    });
    expect(bodyFromCommits.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);

    const manyJobs = Array.from({ length: 700 }, (_, idx) => ({
      name: `job-${idx}-${"j".repeat(120)}`,
      failedStep: `step-${idx}-${"s".repeat(120)}`,
    }));
    const bodyFromJobs = formatPinLandTriageBody({
      attempt: 1,
      runUrl: RUN_URL,
      pinLandFailedJobs: [{ name: "land", failedStep: "Land" }],
      triage: {
        oldPin: { tag: "v0.350.2", sha: OLD_SHA },
        newPin: { tag: "v0.351.0", sha: NEW_SHA },
        ciRunUrl: CI_RUN_URL,
        failedCiJobs: manyJobs,
      },
    });
    expect(bodyFromJobs.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
    expect(bodyFromJobs).toContain(
      "Report truncated to fit GitHub issue body limit.",
    );
  });

  it("renders gracefully when optional enrichment is missing or errored", () => {
    const body = formatPinLandTriageBody({
      attempt: 2,
      runUrl: RUN_URL,
      pinLandFailedJobs: [{ name: "land", failedStep: "Land" }],
      triage: {
        commitsError: "gh api: HTTP 502",
        ciJobsError: "gh api: HTTP 403",
      },
    });

    expect(body).toContain(RUN_URL);
    expect(body).toContain("_Unavailable (could not read old/new pin refs)._");
    expect(body).toContain("_Unavailable (gh api: HTTP 502)._");
    expect(body).toContain("_Unavailable (gh api: HTTP 403)._");
    expect(body).toContain("scripts/dev-overlay.sh /tmp/oa-overlay");
  });
});

describe("collectPinLandTriage", () => {
  const repo = "open-artifacts-ai/open-artifacts-cloud";

  const makeExec = (
    overrides: Partial<
      Record<string, () => { code: number; stdout: string; stderr: string }>
    > = {},
  ): Exec => {
    return (_cmd, args) => {
      const joined = args.join(" ");
      for (const [pattern, handler] of Object.entries(overrides)) {
        if (handler && joined.includes(pattern)) return handler();
      }
      if (joined.includes(`contents/PUBLIC_PIN?ref=${MAIN_SHA}`)) {
        return {
          code: 0,
          stdout: `tag=v0.350.2\nsha=${OLD_SHA}\n`,
          stderr: "",
        };
      }
      if (joined.includes("git/matching-refs/heads/pin-land/")) {
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              ref: "refs/heads/pin-land/v0.351.0",
              object: { sha: BRANCH_HEAD_SHA },
            },
          ]),
          stderr: "",
        };
      }
      if (joined.includes(`contents/PUBLIC_PIN?ref=${BRANCH_HEAD_SHA}`)) {
        return {
          code: 0,
          stdout: `tag=v0.351.0\nsha=${NEW_SHA}\n`,
          stderr: "",
        };
      }
      if (
        joined.includes(`repos/${PUBLIC_REPO}/compare/${OLD_SHA}...${NEW_SHA}`)
      ) {
        return {
          code: 0,
          stdout: JSON.stringify({
            html_url: COMPARE_URL,
            total_commits: 1,
            commits: [
              {
                sha: NEW_SHA,
                commit: {
                  message: "feat(server): breaking change (#5001)\n\ndetails",
                },
              },
            ],
          }),
          stderr: "",
        };
      }
      if (joined.includes("actions/workflows/ci.yml/runs")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            workflow_runs: [
              {
                id: 8999,
                path: CI_WORKFLOW,
                event: "push",
                head_branch: "pin-land/v0.351.0",
                head_sha: BRANCH_HEAD_SHA,
                status: "completed",
                conclusion: "failure",
                run_attempt: 1,
                html_url: "https://github.com/o/r/actions/runs/8999",
              },
              {
                id: 9000,
                path: CI_WORKFLOW,
                event: "push",
                head_branch: "pin-land/v0.351.0",
                head_sha: BRANCH_HEAD_SHA,
                status: "completed",
                conclusion: "failure",
                run_attempt: 1,
                html_url: CI_RUN_URL,
              },
            ],
          }),
          stderr: "",
        };
      }
      if (joined.includes("actions/runs/9000/attempts/1/jobs")) {
        const page1 = JSON.stringify({
          jobs: [{ name: "lint", status: "completed", conclusion: "success" }],
        });
        const page2 = JSON.stringify({
          jobs: [
            {
              name: "typecheck",
              status: "completed",
              conclusion: "failure",
              steps: [
                {
                  name: "Typecheck cloud",
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            },
          ],
        });
        return { code: 0, stdout: `${page1}\n${page2}`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected call: ${joined}` };
    };
  };

  it("collects old/new pins, public commits, and paginated failed CI jobs", () => {
    const out = collectPinLandTriage({ repo, headSha: MAIN_SHA }, makeExec());
    expect(out).toEqual({
      branch: "pin-land/v0.351.0",
      branchHeadSha: BRANCH_HEAD_SHA,
      oldPin: { tag: "v0.350.2", sha: OLD_SHA },
      newPin: { tag: "v0.351.0", sha: NEW_SHA },
      compareUrl: COMPARE_URL,
      commits: [
        { sha: "2222222", title: "feat(server): breaking change (#5001)" },
      ],
      totalCommits: 1,
      ciRunUrl: CI_RUN_URL,
      failedCiJobs: [{ name: "typecheck", failedStep: "Typecheck cloud" }],
    });
  });

  it("fails open when compare API fails, preserving pin range and CI jobs", () => {
    const out = collectPinLandTriage(
      { repo, headSha: MAIN_SHA },
      makeExec({
        "/compare/": () => ({
          code: 1,
          stdout: "",
          stderr: "HTTP 404 Not Found",
        }),
      }),
    );
    expect(out.oldPin).toEqual({ tag: "v0.350.2", sha: OLD_SHA });
    expect(out.newPin).toEqual({ tag: "v0.351.0", sha: NEW_SHA });
    expect(out.commits).toBeUndefined();
    expect(out.commitsError).toContain("HTTP 404");
    expect(out.failedCiJobs).toEqual([
      { name: "typecheck", failedStep: "Typecheck cloud" },
    ]);
  });

  it("fails open when CI jobs API fails, preserving pin range and commits", () => {
    const out = collectPinLandTriage(
      { repo, headSha: MAIN_SHA },
      makeExec({
        "actions/runs/9000/attempts/1/jobs": () => ({
          code: 1,
          stdout: "",
          stderr: "HTTP 403 Forbidden",
        }),
      }),
    );
    expect(out.commits).toHaveLength(1);
    expect(out.ciRunUrl).toBe(CI_RUN_URL);
    expect(out.failedCiJobs).toBeUndefined();
    expect(out.ciJobsError).toContain("HTTP 403");
  });

  it("preserves failed attempt evidence when a later green rerun completes on the same CI run", () => {
    const out = collectPinLandTriage(
      { repo, headSha: MAIN_SHA },
      makeExec({
        "actions/workflows/ci.yml/runs": () => ({
          code: 0,
          stdout: JSON.stringify({
            workflow_runs: [
              {
                id: 9000,
                path: CI_WORKFLOW,
                event: "push",
                head_branch: "pin-land/v0.351.0",
                head_sha: BRANCH_HEAD_SHA,
                status: "completed",
                conclusion: "success",
                run_attempt: 2,
                html_url: CI_RUN_URL,
              },
            ],
          }),
          stderr: "",
        }),
        "actions/runs/9000/attempts/2/jobs": () => ({
          code: 0,
          stdout: JSON.stringify({
            jobs: [
              { name: "typecheck", status: "completed", conclusion: "success" },
            ],
          }),
          stderr: "",
        }),
      }),
    );
    expect(out.ciRunUrl).toBe(CI_RUN_URL);
    expect(out.failedCiJobs).toEqual([
      { name: "typecheck", failedStep: "Typecheck cloud" },
    ]);
  });

  it("selects the failing CI run rather than a later green CI run on the same SHA", () => {
    const out = collectPinLandTriage(
      { repo, headSha: MAIN_SHA },
      makeExec({
        "actions/workflows/ci.yml/runs": () => ({
          code: 0,
          stdout: JSON.stringify({
            workflow_runs: [
              {
                id: 9000,
                path: CI_WORKFLOW,
                event: "push",
                head_branch: "pin-land/v0.351.0",
                head_sha: BRANCH_HEAD_SHA,
                status: "completed",
                conclusion: "failure",
                run_attempt: 1,
                html_url: CI_RUN_URL,
              },
              {
                id: 9005,
                path: CI_WORKFLOW,
                event: "push",
                head_branch: "pin-land/v0.351.0",
                head_sha: BRANCH_HEAD_SHA,
                status: "completed",
                conclusion: "success",
                run_attempt: 1,
                html_url: "https://github.com/o/r/actions/runs/9005",
              },
            ],
          }),
          stderr: "",
        }),
      }),
    );
    expect(out.ciRunUrl).toBe(CI_RUN_URL);
    expect(out.failedCiJobs).toEqual([
      { name: "typecheck", failedStep: "Typecheck cloud" },
    ]);
  });

  it("does not let a newer green staged pin overwrite the failing pin (with or without explicit context)", () => {
    const NEWER_BRANCH_SHA = "cccccccccccccccccccccccccccccccccccccccc";
    const NEWER_PIN_SHA = "3333333333333333333333333333333333333333";
    const execWithNewerPin: Exec = (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes(`contents/PUBLIC_PIN?ref=${MAIN_SHA}`)) {
        return {
          code: 0,
          stdout: `tag=v0.350.2\nsha=${OLD_SHA}\n`,
          stderr: "",
        };
      }
      if (joined.includes("git/matching-refs/heads/pin-land/")) {
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              ref: "refs/heads/pin-land/v0.351.0",
              object: { sha: BRANCH_HEAD_SHA },
            },
            {
              ref: "refs/heads/pin-land/v0.352.0",
              object: { sha: NEWER_BRANCH_SHA },
            },
          ]),
          stderr: "",
        };
      }
      if (joined.includes(`contents/PUBLIC_PIN?ref=${BRANCH_HEAD_SHA}`)) {
        return {
          code: 0,
          stdout: `tag=v0.351.0\nsha=${NEW_SHA}\n`,
          stderr: "",
        };
      }
      if (joined.includes(`contents/PUBLIC_PIN?ref=${NEWER_BRANCH_SHA}`)) {
        return {
          code: 0,
          stdout: `tag=v0.352.0\nsha=${NEWER_PIN_SHA}\n`,
          stderr: "",
        };
      }
      if (
        joined.includes(`repos/${PUBLIC_REPO}/compare/${OLD_SHA}...${NEW_SHA}`)
      ) {
        return {
          code: 0,
          stdout: JSON.stringify({
            html_url: COMPARE_URL,
            total_commits: 1,
            commits: [
              {
                sha: NEW_SHA,
                commit: { message: "feat: breaking v0.351.0" },
              },
            ],
          }),
          stderr: "",
        };
      }
      if (
        joined.includes("actions/workflows/ci.yml/runs") &&
        joined.includes(NEWER_BRANCH_SHA)
      ) {
        return {
          code: 0,
          stdout: JSON.stringify({
            workflow_runs: [
              {
                id: 9100,
                path: CI_WORKFLOW,
                event: "push",
                head_branch: "pin-land/v0.352.0",
                head_sha: NEWER_BRANCH_SHA,
                status: "completed",
                conclusion: "success",
                run_attempt: 1,
                html_url: "https://github.com/o/r/actions/runs/9100",
              },
            ],
          }),
          stderr: "",
        };
      }
      if (
        joined.includes("actions/workflows/ci.yml/runs") &&
        joined.includes(BRANCH_HEAD_SHA)
      ) {
        return {
          code: 0,
          stdout: JSON.stringify({
            workflow_runs: [
              {
                id: 9000,
                path: CI_WORKFLOW,
                event: "push",
                head_branch: "pin-land/v0.351.0",
                head_sha: BRANCH_HEAD_SHA,
                status: "completed",
                conclusion: "failure",
                run_attempt: 1,
                html_url: CI_RUN_URL,
              },
            ],
          }),
          stderr: "",
        };
      }
      if (joined.includes("actions/runs/9000/attempts/1/jobs")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            jobs: [
              {
                name: "typecheck",
                status: "completed",
                conclusion: "failure",
                steps: [
                  {
                    name: "Typecheck cloud",
                    status: "completed",
                    conclusion: "failure",
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected call: ${joined}` };
    };

    // 1. With explicit context from the failed pin-land run (exact run & attempt)
    const withCtx = collectPinLandTriage(
      {
        repo,
        headSha: MAIN_SHA,
        context: {
          branch: "pin-land/v0.351.0",
          branchHeadSha: BRANCH_HEAD_SHA,
          ciRunId: 9000,
          ciRunAttempt: 1,
          ciRunUrl: CI_RUN_URL,
        },
      },
      execWithNewerPin,
    );
    expect(withCtx.branch).toBe("pin-land/v0.351.0");
    expect(withCtx.branchHeadSha).toBe(BRANCH_HEAD_SHA);
    expect(withCtx.newPin).toEqual({ tag: "v0.351.0", sha: NEW_SHA });
    expect(withCtx.ciRunUrl).toBe(CI_RUN_URL);
    expect(withCtx.failedCiJobs).toEqual([
      { name: "typecheck", failedStep: "Typecheck cloud" },
    ]);

    // 2. Without explicit context: probes staged branches and picks the failing pin
    const withoutCtx = collectPinLandTriage(
      { repo, headSha: MAIN_SHA },
      execWithNewerPin,
    );
    expect(withoutCtx.branch).toBe("pin-land/v0.351.0");
    expect(withoutCtx.branchHeadSha).toBe(BRANCH_HEAD_SHA);
    expect(withoutCtx.newPin).toEqual({ tag: "v0.351.0", sha: NEW_SHA });
    expect(withoutCtx.ciRunUrl).toBe(CI_RUN_URL);
    expect(withoutCtx.failedCiJobs).toEqual([
      { name: "typecheck", failedStep: "Typecheck cloud" },
    ]);
  });

  it("never throws when every enrichment API call fails", () => {
    const broken: Exec = () => ({ code: 1, stdout: "", stderr: "boom" });
    expect(collectPinLandTriage({ repo, headSha: MAIN_SHA }, broken)).toEqual(
      {},
    );
  });
});
