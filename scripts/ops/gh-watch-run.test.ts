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

describe("isRunLookupNotFound", () => {
  it("matches genuine gh run-lookup 404 messages with or without explicit runId", () => {
    const err = new Error(
      `Command failed: gh run watch ${RUN_ID} -R ${REPO} --exit-status\n${REAL_404_STDERR}\n`,
    );
    expect(isRunLookupNotFound(err)).toBe(true);
    expect(isRunLookupNotFound(err, RUN_ID)).toBe(true);
  });

  it("matches HTTP 404 with /actions/runs/<id> URL even without failed-to-get-run prefix", () => {
    const err = new Error(
      `HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
    );
    expect(isRunLookupNotFound(err)).toBe(true);
    expect(isRunLookupNotFound(err, RUN_ID)).toBe(true);
  });

  it("matches URL-less failed to get run: HTTP 404", () => {
    const err = new Error("failed to get run: HTTP 404: Not Found");
    expect(isRunLookupNotFound(err)).toBe(true);
    expect(isRunLookupNotFound(err, RUN_ID)).toBe(true);
  });

  it("reads Buffer stderr on execFile errors", () => {
    const err = Object.assign(
      new Error(`Command failed: gh run watch ${RUN_ID}`),
      { stderr: Buffer.from(`${REAL_404_STDERR}\n`, "utf8") },
    );
    expect(isRunLookupNotFound(err, RUN_ID)).toBe(true);
  });

  it("ignores stdout so workflow logs cannot spoof a run-lookup 404", () => {
    const err = Object.assign(
      new Error(`Command failed: gh run watch ${RUN_ID}`),
      { stdout: REAL_404_STDERR, stderr: "" },
    );
    expect(isRunLookupNotFound(err, RUN_ID)).toBe(false);
  });

  it("rejects mismatched run IDs in /actions/runs/<other>", () => {
    const err = new Error(
      `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/99999999999?exclude_pull_requests=true)`,
    );
    expect(isRunLookupNotFound(err, RUN_ID)).toBe(false);
    expect(isRunLookupNotFound(err, "99999999999")).toBe(true);
  });

  it("rejects generic HTTP 404 workflow step failures and non-404 API errors", () => {
    expect(
      isRunLookupNotFound(
        new Error(
          `Command failed: gh run watch ${RUN_ID}\nStep failed: HTTP 404 from https://app.open-artifacts-staging.app/api/items`,
        ),
        RUN_ID,
      ),
    ).toBe(false);
    expect(
      isRunLookupNotFound(
        new Error(
          `Run https://github.com/${REPO}/actions/runs/${RUN_ID} failed: HTTP 404`,
        ),
        RUN_ID,
      ),
    ).toBe(false);
    expect(
      isRunLookupNotFound(
        new Error(
          `failed to get run: HTTP 403: Forbidden (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
        ),
        RUN_ID,
      ),
    ).toBe(false);
    expect(
      isRunLookupNotFound(
        new Error(
          `failed to get run: HTTP 500: Internal Server Error (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
        ),
        RUN_ID,
      ),
    ).toBe(false);
    expect(isRunLookupNotFound(null, RUN_ID)).toBe(false);
    expect(isRunLookupNotFound(undefined, RUN_ID)).toBe(false);
  });
});

describe("watchDispatchedRun", () => {
  it("retries transient run-lookup 404 twice with default delays and succeeds on the 3rd attempt", async () => {
    let attempts = 0;
    const gh = vi.fn(async () => {
      attempts++;
      if (attempts <= 2) throw new Error(REAL_404_STDERR);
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

  it("recognizes Buffer stderr on execFile errors and retries", async () => {
    let attempts = 0;
    const gh = vi.fn(async () => {
      attempts++;
      if (attempts === 1) {
        throw Object.assign(new Error("Command failed: gh run watch"), {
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
      throw new Error(`attempt ${attempts}: ${REAL_404_STDERR}`);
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

  it("does not retry a real workflow failure even when the error mentions HTTP 404", async () => {
    const gh = vi.fn(async () => {
      throw new Error(
        "Command failed: gh run watch 52958628932\nStep failed: HTTP 404 from /api/v1/health",
      );
    });
    const wait = vi.fn(async () => {});

    await expect(
      watchDispatchedRun(gh, RUN_ID, REPO, { wait }),
    ).rejects.toThrow("Step failed: HTTP 404");

    expect(gh).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it("does not retry when the 404 URL names a different run ID", async () => {
    const gh = vi.fn(async () => {
      throw new Error(
        `failed to get run: HTTP 404: Not Found (https://api.github.com/repos/${REPO}/actions/runs/11111111111?exclude_pull_requests=true)`,
      );
    });
    const wait = vi.fn(async () => {});

    await expect(
      watchDispatchedRun(gh, RUN_ID, REPO, { wait }),
    ).rejects.toThrow("11111111111");

    expect(gh).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([
    [
      "403 Forbidden",
      `failed to get run: HTTP 403: Forbidden (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
    ],
    [
      "500 Internal Server Error",
      `failed to get run: HTTP 500: Internal Server Error (https://api.github.com/repos/${REPO}/actions/runs/${RUN_ID})`,
    ],
  ])("does not retry %s errors", async (_label, message) => {
    const gh = vi.fn(async () => {
      throw new Error(message);
    });
    const wait = vi.fn(async () => {});

    await expect(
      watchDispatchedRun(gh, RUN_ID, REPO, { wait }),
    ).rejects.toThrow(message);

    expect(gh).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});

describe("viewDispatchedRunLog", () => {
  it("retries transient run-lookup 404 and returns log output once indexed", async () => {
    let attempts = 0;
    const gh = vi.fn(async () => {
      attempts++;
      if (attempts <= 2) throw new Error(REAL_404_STDERR);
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
