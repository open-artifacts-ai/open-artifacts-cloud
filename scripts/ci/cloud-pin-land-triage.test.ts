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
  PUBLIC_REPO,
  parsePinRef,
  pickNewestStagedBranch,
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

describe("formatReproCommand", () => {
  it("formats branch + tag commands targeting the failing pin", () => {
    const cmd = formatReproCommand("pin-land/v0.351.0", "v0.351.0");
    expect(cmd).toContain("git fetch origin pin-land/v0.351.0");
    expect(cmd).toContain("git checkout pin-land/v0.351.0");
    expect(cmd).toContain("fetch origin tag v0.351.0");
    expect(cmd).toContain("scripts/dev-overlay.sh /tmp/oa-overlay-v0.351.0");
  });

  it("falls back cleanly when branch or tag is missing or invalid", () => {
    expect(formatReproCommand("pin-land/v0.351.0", undefined)).toContain(
      "scripts/dev-overlay.sh /tmp/oa-overlay",
    );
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
    expect(body).toContain("- `abc1234` feat: public change (#4001)");
    expect(body).toContain("- `def5678` fix: another change (#4002)");
    expect(body).toContain(`CI run: ${CI_RUN_URL}`);
    expect(body).toContain("- **overlay-tests** (failed step: `Run vitest`)");
    expect(body).toContain("- **e2e**");
    expect(body).toContain("scripts/dev-overlay.sh /tmp/oa-overlay-v0.351.0");
  });

  it("caps public commits at 25 by default and appends +N more", () => {
    const commits = Array.from({ length: 30 }, (_, idx) => ({
      sha: String(idx).padStart(7, "0"),
      title: `commit #${idx + 1}`,
    }));
    const body = formatPinLandTriageBody({
      attempt: 1,
      runUrl: RUN_URL,
      pinLandFailedJobs: [{ name: "land", failedStep: "Land" }],
      triage: {
        oldPin: { tag: "v0.350.2", sha: OLD_SHA },
        newPin: { tag: "v0.351.0", sha: NEW_SHA },
        compareUrl: COMPARE_URL,
        commits,
        totalCommits: 40,
      },
    });

    expect(DEFAULT_MAX_COMMITS).toBe(25);
    expect(body).toContain("commit #25");
    expect(body).not.toContain("commit #26");
    expect(body).toContain(`_+15 more_ ([full diff](${COMPARE_URL}))`);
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
                html_url: "https://github.com/o/r/actions/runs/8999",
              },
              {
                id: 9000,
                path: CI_WORKFLOW,
                event: "push",
                head_branch: "pin-land/v0.351.0",
                head_sha: BRANCH_HEAD_SHA,
                html_url: CI_RUN_URL,
              },
            ],
          }),
          stderr: "",
        };
      }
      if (joined.includes("actions/runs/9000/jobs")) {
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
        "actions/runs/9000/jobs": () => ({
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

  it("never throws when every enrichment API call fails", () => {
    const broken: Exec = () => ({ code: 1, stdout: "", stderr: "boom" });
    expect(collectPinLandTriage({ repo, headSha: MAIN_SHA }, broken)).toEqual(
      {},
    );
  });
});
