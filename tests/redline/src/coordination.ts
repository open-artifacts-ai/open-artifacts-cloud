import { once } from "node:events";
import { mkdirSync, watch } from "node:fs";

// Cross-process notifications for lane marks, lock files and bus bring-up.
// The deadline also lets lock owners check for a dead process that exited
// without writing anything. Watch before checking for an existing mark.
export async function directoryChange(
  dir: string,
  within: number,
  ready?: () => boolean,
) {
  if (within <= 0) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const watcher = watch(dir);
  try {
    if (ready?.()) return;
    const signal = AbortSignal.timeout(Math.ceil(within));
    await once(watcher, "change", { signal }).catch((error: Error) => {
      if (!signal.aborted) throw error;
    });
  } finally {
    watcher.close();
  }
}

// A bound on an outstanding operation. Unregister the losing branch on
// success and preserve each probe's typed timeout and cancellation action.
export async function withinDeadline<T>(
  operation: Promise<T>,
  ms: number,
  expired: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cutoff = setTimeout(() => reject(expired()), ms);
    operation.then(resolve, reject).finally(() => clearTimeout(cutoff));
  });
}
