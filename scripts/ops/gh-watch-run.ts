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
const CONFLICTING_ACTION_RE =
  /\bfailed to (?:get|fetch|list|download|delete|cancel|rerun)\s+(?!run(?:\s+\d+)?\s*:)/i;
const URL_CANDIDATE_RE = /https?:\/\/[^\s"'<>`]+/gi;
const TRAILING_URL_PUNCT_RE = /[)\],.;:]+$/;
const DOT_SEGMENT_RE = /\/\.{1,2}(?:\/|$)/;
const RUN_API_PATH_RE = /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)$/;
const HTTP_404_BEFORE_API_URL_RE =
  /\bHTTP 404\b[^\n]*https:\/\/api\.github\.com\/repos\//i;
const BARE_RUN_PATH_RE = /\/actions\/runs\/(\d+)([^\s)\],.;:?#]*)/g;
const BARE_WORKFLOW_PATH_RE = /\/actions\/workflows\//;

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

type ParsedRunApiUrl = {
  repo: string;
  runId: string;
};

function parseRunApiUrl(rawUrl: string): ParsedRunApiUrl | null {
  const cleaned = rawUrl.replace(TRAILING_URL_PUNCT_RE, "");
  if (cleaned.includes("#")) return null;
  const pathPart = cleaned.split("?", 1)[0] ?? "";
  if (DOT_SEGMENT_RE.test(pathPart)) return null;

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }

  if (
    parsed.origin !== "https://api.github.com" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }

  const match = RUN_API_PATH_RE.exec(parsed.pathname);
  if (!match) return null;

  return {
    repo: `${match[1]}/${match[2]}`,
    runId: match[3] as string,
  };
}

function hasConflictingBareRunPath(
  text: string,
  expectedRunId?: string,
): boolean {
  const seenIds = new Set<string>();
  for (const match of text.matchAll(BARE_RUN_PATH_RE)) {
    const id = match[1] as string;
    const suffix = match[2];
    if (suffix) return true;
    if (expectedRunId !== undefined && id !== expectedRunId) return true;
    seenIds.add(id);
  }
  return seenIds.size > 1;
}

/**
 * True only when `err` is a GitHub Actions run-lookup HTTP 404 from `gh`
 * (`message` and/or `stderr`, never `stdout` so workflow logs cannot spoof it).
 *
 * Fail-closed:
 * - When any `http(s)` URL is present in `message`/`stderr`, every URL must be
 *   the exact GitHub Actions API run resource
 *   (`https://api.github.com/repos/<owner>/<repo>/actions/runs/<runId>`, query
 *   string allowed, no subpath/hash) matching `runId` and `repo` when provided,
 *   with a single consistent run ID and repo across all URLs.
 * - Only when zero `http(s)` URLs appear in `message`/`stderr` does it fall
 *   back to matching a URL-less `failed to get run: ... HTTP 404` diagnostic.
 */
export function isRunLookupNotFound(
  err: unknown,
  runId?: string,
  repo?: string,
): boolean {
  if (runId !== undefined && !/^\d+$/.test(runId)) return false;

  const text = extractErrorText(err);
  if (!HTTP_404_RE.test(text)) return false;
  if (CONFLICTING_ACTION_RE.test(text)) return false;
  if (BARE_WORKFLOW_PATH_RE.test(text)) return false;

  const urlMatches = text.match(URL_CANDIDATE_RE);
  if (urlMatches && urlMatches.length > 0) {
    const seenRunIds = new Set<string>();
    const seenRepos = new Set<string>();

    for (const rawUrl of urlMatches) {
      const parsed = parseRunApiUrl(rawUrl);
      if (!parsed) return false;
      if (runId !== undefined && parsed.runId !== runId) return false;
      if (
        repo !== undefined &&
        parsed.repo.toLowerCase() !== repo.toLowerCase()
      ) {
        return false;
      }
      seenRunIds.add(parsed.runId);
      seenRepos.add(parsed.repo.toLowerCase());
    }

    if (seenRunIds.size !== 1 || seenRepos.size !== 1) return false;
    const expectedRunId = runId ?? [...seenRunIds][0];
    if (hasConflictingBareRunPath(text, expectedRunId)) return false;

    return HTTP_404_BEFORE_API_URL_RE.test(text);
  }

  if (hasConflictingBareRunPath(text, runId)) return false;
  return FAILED_TO_GET_RUN_404_RE.test(text);
}

async function retryOnRunLookupNotFound<T>(
  runId: string,
  repo: string,
  fn: () => Promise<T>,
  opts?: WatchDispatchedRunOptions,
): Promise<T> {
  const delays = opts?.delaysMs ?? DEFAULT_RUN_LOOKUP_DELAYS_MS;
  const wait = opts?.wait ?? delay;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= delays.length || !isRunLookupNotFound(err, runId, repo)) {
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
    repo,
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
    repo,
    () => gh("run", "view", runId, "-R", repo, "--log"),
    opts,
  );
}
