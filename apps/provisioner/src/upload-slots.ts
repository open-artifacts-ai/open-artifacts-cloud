// A release render (upgrade, rollback, create, login redeploy) holds the
// release's modules and asset files in memory (~18 MB, plus the private
// copies the checks make) until it returns. A Worker isolate has 128 MB, and
// a fleet rollout starts ~10 of these at once in one isolate (cloud#694), so
// each holder is counted and the rest wait their turn. FIFO; no timers.

/** How many renders one isolate holds at once: 2 x ~40 MB leaves headroom. */
export const UPLOAD_SLOTS = 2;

let active = 0;
const waiting: Array<() => void> = [];

/**
 * Runs `fn` once a slot is free and frees the slot when it settles (throw
 * included). Everything `fn` buffers must be unreachable when it returns.
 */
export async function withUploadSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= UPLOAD_SLOTS)
    // The releasing holder hands its slot over: `active` stays counted.
    await new Promise<void>((resolve) => waiting.push(resolve));
  else active++;
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

/**
 * Test seam: a test that kills a run mid-render (an isolate that died takes
 * its slot with it in production) must not leave its slot held for the next.
 */
export function resetUploadSlots(): void {
  active = 0;
  waiting.length = 0;
}
