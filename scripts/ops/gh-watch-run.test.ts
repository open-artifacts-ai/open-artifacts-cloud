import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RUN_LOOKUP_DELAYS_MS,
  isRunLookupNotFound,
  viewDispatchedRunLog,
  watchDispatchedRun,
} from "./gh-watch-run.ts";

const REPO = "open-artifacts-ai/open-artifacts-cloud";
const RUN_ID = "52958628932";
const REAL_404_STDERR = `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID}?exclude_pull_requests=true)`;
const WATCH_CMD = `gh run watch ${RUN_ID} -R ${REPO} --exit-status`;
const VIEW_CMD = `gh run view ${RUN_ID} -R ${REPO} --log`;

/**
 * Mirrors the exact Error shape Node's `child_process.execFile` constructs:
 * `err.message = "Command failed: <cmd>\n" + stderr` alongside `err.stderr`.
 */
function makeExecFileError(
  cmd: string,
  stderr: string,
): Error & { code: number; stdout: string; stderr: string } {
  const fullStderr = stderr.endsWith("\n") ? stderr : `${stderr}\n`;
  return Object.assign(new Error(`Command failed: ${cmd}\n${fullStderr}`), {
    code: 1,
    stdout: "",
    stderr: fullStderr,
  });
}

const NON_RETRYABLE_404_CASES: readonly (readonly [string, string])[] = [
  [
    "jobs endpoint 404",
    `failed to get jobs: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID}/jobs?per_page=100)`,
  ],
  [
    "logs endpoint 404",
    `failed to fetch logs: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID}/logs)`,
  ],
  [
    "workflows endpoint 404 under failed to get run",
    `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/workflows/123)`,
  ],
  [
    "mixed run IDs (target + unrelated)",
    `${REAL_404_STDERR}\nrelated: https://api.github.com/repos/${REPO}/actions/runs/99999999999`,
  ],
  [
    "mismatched single run ID",
    `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/11111111111?exclude_pull_requests=true)`,
  ],
  [
    "mismatched repo",
    `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/other-org/other-repo/actions/runs/${RUN_ID}?exclude_pull_requests=true)`,
  ],
  [
    "generic step failure with GitHub run web link",
    `step failed with HTTP 404 — see https://github.com/${REPO}/actions/runs/${RUN_ID}`,
  ],
  [
    "failed to get run with GitHub run web link",
    `failed to get run: HTTP 404: Not Found (https://github.com/${REPO}/actions/runs/${RUN_ID})`,
  ],
  [
    "run URL with trailing slash",
    `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID}/)`,
  ],
  [
    "run URL with artifacts subpath",
    `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID}/artifacts)`,
  ],
  [
    "run URL with dot-segment traversal",
    `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID}/jobs/..)`,
  ],
  [
    "run URL with hash fragment",
    `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID}#logs)`,
  ],
  [
    "non-HTTPS api.github.com URL",
    `failed to get run: HTTP 404: Not Found (http://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
  ],
  [
    "generic step HTTP 404 to non-GitHub URL",
    "Step failed: HTTP 404 from https://app.open-artifacts-staging.app/api/items",
  ],
];

describe("isRunLookupNotFound", () => {
  it("matches real Node execFile duplicated message + stderr with or without runId/repo", () => {
    const err = makeExecFileError(WATCH_CMD, REAL_404_STDERR);
    expect(isRunLookupNotFound(err)).toBe(true);
    expect(isRunLookupNotFound(err, RUN_ID)).toBe(true);
    expect(isRunLookupNotFound(err, RUN_ID, REPO)).toBe(true);
    expect(isRunLookupNotFound(err, RUN_ID, REPO.toUpperCase())).toBe(true);
  });

  it("matches exact API run resource 404 without failed-to-get-run prefix", () => {
    const err = makeExecFileError(
      VIEW_CMD,
      `HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
    );
    expect(isRunLookupNotFound(err)).toBe(true);
    expect(isRunLookupNotFound(err, RUN_ID, REPO)).toBe(true);
  });

  it("matches genuinely URL-less failed to get run: HTTP 404 with duplicated message + stderr", () => {
    const err = makeExecFileError(
      WATCH_CMD,
      "failed to get run: HTTP 404: Not Found",
    );
    expect(isRunLookupNotFound(err)).toBe(true);
    expect(isRunLookupNotFound(err, RUN_ID)).toBe(true);
    expect(isRunLookupNotFound(err, RUN_ID, REPO)).toBe(true);
  });

  it("reads Buffer stderr on execFile errors", () => {
    const err = Object.assign(new Error(`Command failed: ${WATCH_CMD}`), {
      stderr: Buffer.from(`${REAL_404_STDERR}\n`, "utf8"),
    });
    expect(isRunLookupNotFound(err, RUN_ID, REPO)).toBe(true);
  });

  it("ignores stdout so workflow logs cannot spoof a run-lookup 404", () => {
    const err = Object.assign(new Error(`Command failed: ${WATCH_CMD}`), {
      stdout: REAL_404_STDERR,
      stderr: "",
    });
    expect(isRunLookupNotFound(err, RUN_ID, REPO)).toBe(false);
  });

  it.each(NON_RETRYABLE_404_CASES)(
    "rejects %s (with duplicated Node execFile message + stderr)",
    (_label, stderr) => {
      const err = makeExecFileError(WATCH_CMD, stderr);
      expect(isRunLookupNotFound(err, RUN_ID, REPO)).toBe(false);
    },
  );

  it("rejects mixed run IDs and mixed repos even when runId/repo args are omitted", () => {
    const mixedIds = makeExecFileError(
      WATCH_CMD,
      `${REAL_404_STDERR}\nsee https://api.github.com/repos/${REPO}/actions/runs/99999999999`,
    );
    expect(isRunLookupNotFound(mixedIds)).toBe(false);

    const mixedRepos = makeExecFileError(
      WATCH_CMD,
      `${REAL_404_STDERR}\nsee https://api.github.com/repos/other/repo/actions/runs/${RUN_ID}`,
    );
    expect(isRunLookupNotFound(mixedRepos)).toBe(false);
  });

  it("rejects conflicting action prefixes, separated 404 lines, and non-404 errors", () => {
    expect(
      isRunLookupNotFound(
        makeExecFileError(
          WATCH_CMD,
          `failed to get jobs: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
        ),
        RUN_ID,
        REPO,
      ),
    ).toBe(false);
    expect(
      isRunLookupNotFound(
        makeExecFileError(
          WATCH_CMD,
          `Run https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID}\nStep failed: HTTP 404`,
        ),
        RUN_ID,
        REPO,
      ),
    ).toBe(false);
    expect(
      isRunLookupNotFound(
        makeExecFileError(
          WATCH_CMD,
          `failed to get run: HTTP 404: Not Found (/repos/${REPO}/actions/runs/${RUN_ID}/jobs)`,
        ),
        RUN_ID,
        REPO,
      ),
    ).toBe(false);
    expect(
      isRunLookupNotFound(
        makeExecFileError(
          WATCH_CMD,
          `failed to get run: HTTP 403: Forbidden (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
        ),
        RUN_ID,
        REPO,
      ),
    ).toBe(false);
    expect(
      isRunLookupNotFound(
        makeExecFileError(
          WATCH_CMD,
          `failed to get run: HTTP 500: Internal Server Error (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
        ),
        RUN_ID,
        REPO,
      ),
    ).toBe(false);
    expect(isRunLookupNotFound(null, RUN_ID, REPO)).toBe(false);
    expect(isRunLookupNotFound(undefined, RUN_ID, REPO)).toBe(false);
    expect(
      isRunLookupNotFound(makeExecFileError(WATCH_CMD, REAL_404_STDERR), ""),
    ).toBe(false);
  });
});

describe("watchDispatchedRun", () => {
  it("retries real Node execFile run-lookup 404 twice with default delays and succeeds on the 3rd attempt", async () => {
    let attempts = 0;
    const gh = vi.fn(async () => {
      attempts++;
      if (attempts <= 2) throw makeExecFileError(WATCH_CMD, REAL_404_STDERR);
      return "";
    });
    const waited: number[] = [];
    const wait = vi.fn(async (ms: number) => {
      waited.push(ms);
    });

    await watchDispatchedRun(gh, RUN_ID, REPO, { wait });

    expect(gh).toHaveBeenCalledTimes(3);
    expect(gh).toHaveBeenNthCalledWith(
      1,
      "run",
      "watch",
      RUN_ID,
      "-R",
      REPO,
      "--exit-status",
    );
    expect(waited).toEqual([500, 1000]);
  });

  it("retries genuinely URL-less failed to get run: HTTP 404 with duplicated message + stderr", async () => {
    let attempts = 0;
    const gh = vi.fn(async () => {
      attempts++;
      if (attempts === 1) {
        throw makeExecFileError(
          WATCH_CMD,
          "failed to get run: HTTP 404: Not Found",
        );
      }
      return "";
    });
    const waited: number[] = [];

    await watchDispatchedRun(gh, RUN_ID, REPO, {
      wait: async (ms) => {
        waited.push(ms);
      },
    });

    expect(gh).toHaveBeenCalledTimes(2);
    expect(waited).toEqual([500]);
  });

  it("recognizes Buffer stderr on execFile errors and retries", async () => {
    let attempts = 0;
    const gh = vi.fn(async () => {
      attempts++;
      if (attempts === 1) {
        throw Object.assign(new Error(`Command failed: ${WATCH_CMD}`), {
          stderr: Buffer.from(`${REAL_404_STDERR}\n`, "utf8"),
        });
      }
      return "";
    });
    const waited: number[] = [];

    await watchDispatchedRun(gh, RUN_ID, REPO, {
      wait: async (ms) => {
        waited.push(ms);
      },
    });

    expect(gh).toHaveBeenCalledTimes(2);
    expect(waited).toEqual([500]);
  });

  it("rethrows the last 404 error after exhausting all retries", async () => {
    let attempts = 0;
    const gh = vi.fn(async () => {
      attempts++;
      throw makeExecFileError(
        WATCH_CMD,
        `attempt ${attempts}: ${REAL_404_STDERR}`,
      );
    });
    const waited: number[] = [];

    await expect(
      watchDispatchedRun(gh, RUN_ID, REPO, {
        wait: async (ms) => {
          waited.push(ms);
        },
      }),
    ).rejects.toThrow(
      `attempt ${DEFAULT_RUN_LOOKUP_DELAYS_MS.length + 1}: ${REAL_404_STDERR}`,
    );

    expect(gh).toHaveBeenCalledTimes(DEFAULT_RUN_LOOKUP_DELAYS_MS.length + 1);
    expect(waited).toEqual([...DEFAULT_RUN_LOOKUP_DELAYS_MS]);
  });

  it.each(NON_RETRYABLE_404_CASES)(
    "fails immediately (1 call, 0 waits) on %s",
    async (_label, stderr) => {
      const gh = vi.fn(async () => {
        throw makeExecFileError(WATCH_CMD, stderr);
      });
      const wait = vi.fn(async () => {});

      await expect(
        watchDispatchedRun(gh, RUN_ID, REPO, { wait }),
      ).rejects.toThrow(stderr);

      expect(gh).toHaveBeenCalledTimes(1);
      expect(wait).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "403 Forbidden",
      `failed to get run: HTTP 403: Forbidden (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
    ],
    [
      "500 Internal Server Error",
      `failed to get run: HTTP 500: Internal Server Error (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
    ],
  ])("does not retry %s errors", async (_label, stderr) => {
    const gh = vi.fn(async () => {
      throw makeExecFileError(WATCH_CMD, stderr);
    });
    const wait = vi.fn(async () => {});

    await expect(
      watchDispatchedRun(gh, RUN_ID, REPO, { wait }),
    ).rejects.toThrow(stderr);

    expect(gh).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});

describe("viewDispatchedRunLog", () => {
  it("retries real Node execFile run-lookup 404 and returns log output once indexed", async () => {
    let attempts = 0;
    const gh = vi.fn(async () => {
      attempts++;
      if (attempts <= 2) throw makeExecFileError(VIEW_CMD, REAL_404_STDERR);
      return "step\t2026-12-31T00:00:00Z test-install-purged: true\n";
    });
    const waited: number[] = [];

    const log = await viewDispatchedRunLog(gh, RUN_ID, REPO, {
      wait: async (ms) => {
        waited.push(ms);
      },
    });

    expect(log).toContain("test-install-purged: true");
    expect(gh).toHaveBeenCalledTimes(3);
    expect(gh).toHaveBeenNthCalledWith(
      1,
      "run",
      "view",
      RUN_ID,
      "-R",
      REPO,
      "--log",
    );
    expect(waited).toEqual([500, 1000]);
  });

  it("retries genuinely URL-less failed to get run: HTTP 404 with duplicated message + stderr", async () => {
    let attempts = 0;
    const gh = vi.fn(async () => {
      attempts++;
      if (attempts === 1) {
        throw makeExecFileError(
          VIEW_CMD,
          "failed to get run: HTTP 404: Not Found",
        );
      }
      return "log output\n";
    });
    const waited: number[] = [];

    const log = await viewDispatchedRunLog(gh, RUN_ID, REPO, {
      wait: async (ms) => {
        waited.push(ms);
      },
    });

    expect(log).toBe("log output\n");
    expect(gh).toHaveBeenCalledTimes(2);
    expect(waited).toEqual([500]);
  });

  it.each(NON_RETRYABLE_404_CASES)(
    "fails immediately (1 call, 0 waits) on %s",
    async (_label, stderr) => {
      const gh = vi.fn(async () => {
        throw makeExecFileError(VIEW_CMD, stderr);
      });
      const wait = vi.fn(async () => {});

      await expect(
        viewDispatchedRunLog(gh, RUN_ID, REPO, { wait }),
      ).rejects.toThrow(stderr);

      expect(gh).toHaveBeenCalledTimes(1);
      expect(wait).not.toHaveBeenCalled();
    },
  );

  it("rethrows non-404 errors immediately without retrying", async () => {
    const gh = vi.fn(async () => {
      throw new Error("log not ready yet");
    });
    const wait = vi.fn(async () => {});

    await expect(
      viewDispatchedRunLog(gh, RUN_ID, REPO, { wait }),
    ).rejects.toThrow("log not ready yet");

    expect(gh).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});
