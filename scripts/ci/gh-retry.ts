// A gh call that survives a transient GitHub 5xx. Reads retry (3 attempts, 2 s
// then 5 s apart); writes run once, because a retried write may repeat itself,
// unless the caller marks the write idempotent (the same call twice ends in the
// same state, such as enabling auto-merge pinned to a head sha).
import { spawnSync } from "node:child_process";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (cmd: string, args: string[]) => ExecResult;

/** Keep the release App out of read calls and the job token out of repairs. */
export const execWithToken =
  (token?: string): Exec =>
  (cmd, args) => {
    const { REPAIR_TOKEN: _repair, ...env } = process.env;
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: token ? { ...env, GH_TOKEN: token } : env,
    });
    return {
      code: r.status ?? 1,
      stdout: r.stdout ?? "",
      stderr: r.stderr || r.error?.message || "",
    };
  };

// gh prints "HTTP 502" from its REST client, and "non-200 OK status code: 502
// Bad Gateway" from GraphQL (as `gh pr merge` did on 11-25, run 45648881455).
const TRANSIENT =
  /HTTP 50[0234]|status code: 50[0234]|Server Error|timed? ?out|timeout|connection reset|\bEOF\b/i;

export const BACKOFF_MS = [2000, 5000];

export const sleeper = {
  sleep(ms: number): void {
    if (ms > 0)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
};

export function gh(
  exec: Exec,
  args: string[],
  opts: {
    write?: boolean;
    idempotent?: boolean;
    retryable?: (stderr: string) => boolean;
    backoffMs?: readonly number[];
  } = {},
): string {
  const backoff = opts.backoffMs ?? BACKOFF_MS;
  const attempts = opts.write && !opts.idempotent ? 1 : backoff.length + 1;
  for (let i = 0; ; i++) {
    const r = exec("gh", args);
    if (r.code === 0) return r.stdout;
    const transient =
      (!/HTTP 4\d\d\b/i.test(r.stderr) && TRANSIENT.test(r.stderr)) ||
      Boolean(opts.retryable?.(r.stderr));
    if (i + 1 < attempts && transient) {
      sleeper.sleep(backoff[i] ?? 0);
      continue;
    }
    throw new Error(
      `gh ${args.slice(0, 2).join(" ")}: ${r.stderr.trim() || `exit ${r.code}`}`,
    );
  }
}
