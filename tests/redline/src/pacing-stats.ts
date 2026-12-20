// Shared with HTTP helpers bundled into the standalone prod-clean monitor.
// Keep this module independent of the checkout-only contract reader.
/**
 * What this process claimed, for the part's notes (#1730: the first real run
 * measures the pacing): each RL_ANON key's claims, the hook calls, and how
 * long the claims waited in all.
 */
const stats = {
  anon: new Map<string, number>(),
  hooks: 0,
  waitedMs: 0,
};
export function countAnon(key: string, waitedMs: number) {
  stats.waitedMs += waitedMs;
  stats.anon.set(key, (stats.anon.get(key) ?? 0) + 1);
}
export const countHook = (waitedMs: number): void => {
  stats.hooks++;
  stats.waitedMs += waitedMs;
};
export function pacingNote(
  file: string,
  lane = process.env.REDLINE_LANE ?? "run",
): string {
  const anon = [...stats.anon].sort(([a], [b]) => a.localeCompare(b));
  const total = anon.reduce((n, [, c]) => n + c, 0);
  return `pacing (lane ${lane}, ${file}): ${stats.hooks} hook claim(s), ${total} RL_ANON claim(s)${anon.length ? ` (${anon.map(([k, c]) => `${k} ${c}`).join(", ")})` : ""}, waited ${(stats.waitedMs / 1000).toFixed(1)} s in all`;
}
/** @internal Test seam. */
export const resetPacingStats = (): void => {
  stats.anon.clear();
  stats.hooks = 0;
  stats.waitedMs = 0;
};
