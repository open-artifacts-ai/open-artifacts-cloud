import { retryBackoff } from "@oa/provision";

/**
 * Narrow retry helper for GET /installs 503 {"error":"mode_lag"} responses.
 *
 * Only retries when the HTTP status is 503 and the JSON body is strictly
 * {"error":"mode_lag"} (matching apps/inventory's modeLag() response).
 * Never retries 500 internal, 503 schema_missing, 503 unavailable, non-JSON,
 * or any other status/body.
 */

export const MODE_LAG_DEADLINE_MS = 75_000;
export const MODE_LAG_POLL_MS = 3_000;

/** True only for 503 with a JSON body that is exactly {"error":"mode_lag"}. */
export function isModeLag(status: number, text: string): boolean {
  if (status !== 503) return false;
  try {
    const v = JSON.parse(text);
    return (
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      Object.keys(v).length === 1 &&
      v.error === "mode_lag"
    );
  } catch {
    return false;
  }
}

export interface RetryModeLagOpts {
  /** Maximum total elapsed time before returning the last 503 mode_lag response. */
  deadlineMs?: number;
  /** Delay between retries (clamped to remaining time before the deadline). */
  pollMs?: number;
  /** Injectable clock for unit tests. */
  now?: () => number;
  /** Injectable backoff waiter for unit tests. */
  wait?: (ms: number) => Promise<void>;
}

/** Internal sentinel thrown by `retryTimeoutMs` when retry budget expires before sending. */
export class ModeLagDeadlineError extends Error {
  override name = "ModeLagDeadlineError";
  constructor() {
    super("mode_lag retry deadline expired before request");
  }
}

/**
 * Computes the per-request timeout for an attempt inside `retryModeLag`.
 *
 * On attempt 0 (`remainingMs === undefined`), returns `defaultMs`.
 * On retry attempts, recalculates `remainingMs()` right before sending (after
 * any async setup such as OIDC bearer refresh). If no budget remains (`<= 0`),
 * throws `ModeLagDeadlineError` so the HTTP request is skipped completely.
 */
export function retryTimeoutMs(
  defaultMs: number,
  remainingMs?: () => number,
): number {
  if (!remainingMs) return defaultMs;
  const left = remainingMs();
  if (left <= 0) throw new ModeLagDeadlineError();
  return Math.min(defaultMs, left);
}

/**
 * Runs `attempt` and retries ONLY when `isModeLag(res.status, res.text)` is true,
 * stopping as soon as any other response arrives or `deadlineMs` elapses.
 *
 * Attempt 0 receives `remainingMs = undefined` so the caller uses its normal
 * per-request timeout. Every retry attempt (attempt >= 1) receives a
 * `remainingMs` getter returning `deadline - now()` so the caller can
 * recalculate the remaining budget right before sending (via `retryTimeoutMs`,
 * after awaiting any bearer token refresh) and skip sending if expired. No
 * retry sleeps past or starts at or after `deadline`, and any retry response
 * arriving after `deadline` is refused in favour of the last `503 mode_lag`
 * response.
 */
export async function retryModeLag<T extends { status: number; text: string }>(
  attempt: (remainingMs?: () => number) => Promise<T>,
  opts: RetryModeLagOpts = {},
): Promise<T> {
  const deadlineMs = opts.deadlineMs ?? MODE_LAG_DEADLINE_MS;
  const pollMs = opts.pollMs ?? MODE_LAG_POLL_MS;
  const now = opts.now ?? Date.now;
  const wait = opts.wait ?? retryBackoff;
  const deadline = now() + deadlineMs;

  let last = await attempt(undefined);
  if (!isModeLag(last.status, last.text)) return last;

  for (;;) {
    const beforeWait = deadline - now();
    if (beforeWait <= 0 || pollMs >= beforeWait) return last;
    await wait(pollMs);
    if (deadline - now() <= 0) return last;
    let res: T;
    try {
      res = await attempt(() => deadline - now());
    } catch (e) {
      if (e instanceof ModeLagDeadlineError || now() >= deadline) return last;
      throw e;
    }
    if (now() > deadline) return last;
    if (!isModeLag(res.status, res.text)) return res;
    last = res;
  }
}
