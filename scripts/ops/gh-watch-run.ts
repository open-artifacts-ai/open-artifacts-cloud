// Retry helper for `gh run watch` / `gh run view --log` right after
// `POST /actions/workflows/.../dispatches` returns `workflow_run_id`.
// GitHub Actions API 2026-03-10 can return `workflow_run_id` before read
// replicas index the run, causing an immediate transient run-lookup HTTP 404.
import { setTimeout as delay } from "node:timers/promises";

export type GhRunner = (...args: string[]) => Promise<string>;

export type WatchDispatchedRunOptions = {
  wait?: (ms: number) => Promise<void>;
  delaysMs?: readonly number[];
};

/** Default retry backoff for transient post-dispatch run-lookup 404s (15.5s total). */
export const DEFAULT_RUN_LOOKUP_DELAYS_MS: readonly number[] = [
  500, 1000, 2000, 4000, 8000,
];

const HTTP_404_RE = /\bHTTP 404\b/;
const FAILED_TO_GET_RUN_404_RE = /\bfailed to get run:[^\n]*\bHTTP 404\b/i;
const RUN_URL_404_RE = /\bHTTP 404\b[^\n]*\/actions\/runs\/(\d+)\b/g;
const ANY_RUN_URL_RE = /\/actions\/runs\/(\d+)\b/g;

function extractErrorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err === null || typeof err !== "object") return "";
  const parts: string[] = [];
  const rec = err as { message?: unknown; stderr?: unknown };
  if (typeof rec.message === "string" && rec.message.length > 0) {
    parts.push(rec.message);
  }
  if (typeof rec.stderr === "string" && rec.stderr.length > 0) {
    parts.push(rec.stderr);
  } else if (rec.stderr instanceof Uint8Array && rec.stderr.byteLength > 0) {
    parts.push(Buffer.from(rec.stderr).toString("utf8"));
  }
  return parts.join("\n");
}

/**
 * True only when `err` is a GitHub Actions run-lookup HTTP 404 from `gh`
 * (`message` and/or `stderr`, never `stdout` so workflow logs cannot spoof it).
 */
export function isRunLookupNotFound(err: unknown, runId?: string): boolean {
  const text = extractErrorText(err);
  if (!HTTP_404_RE.test(text)) return false;

  const urlIds = Array.from(text.matchAll(RUN_URL_404_RE), (m) => m[1]);
  if (urlIds.length > 0) {
    return runId === undefined ? true : urlIds.includes(runId);
  }

  // If a run URL is present with a different run ID, fail closed rather than
  // falling back to the URL-less `failed to get run:` check.
  if (runId !== undefined) {
    const anyUrlIds = Array.from(text.matchAll(ANY_RUN_URL_RE), (m) => m[1]);
    if (anyUrlIds.length > 0 && !anyUrlIds.includes(runId)) return false;
  }

  return FAILED_TO_GET_RUN_404_RE.test(text);
}

async function retryOnRunLookupNotFound<T>(
  runId: string,
  fn: () => Promise<T>,
  opts?: WatchDispatchedRunOptions,
): Promise<T> {
  const delays = opts?.delaysMs ?? DEFAULT_RUN_LOOKUP_DELAYS_MS;
  const wait = opts?.wait ?? delay;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= delays.length || !isRunLookupNotFound(err, runId)) {
        throw err;
      }
      await wait(delays[attempt] as number);
    }
  }
}

/**
 * Runs `gh run watch <runId> -R <repo> --exit-status`, retrying only transient
 * GitHub Actions run-lookup 404s for that run ID.
 */
export async function watchDispatchedRun(
  gh: GhRunner,
  runId: string,
  repo: string,
  opts?: WatchDispatchedRunOptions,
): Promise<void> {
  await retryOnRunLookupNotFound(
    runId,
    () => gh("run", "watch", runId, "-R", repo, "--exit-status"),
    opts,
  );
}

/**
 * Runs `gh run view <runId> -R <repo> --log`, retrying only transient GitHub
 * Actions run-lookup 404s for that run ID.
 */
export async function viewDispatchedRunLog(
  gh: GhRunner,
  runId: string,
  repo: string,
  opts?: WatchDispatchedRunOptions,
): Promise<string> {
  return retryOnRunLookupNotFound(
    runId,
    () => gh("run", "view", runId, "-R", repo, "--log"),
    opts,
  );
}
