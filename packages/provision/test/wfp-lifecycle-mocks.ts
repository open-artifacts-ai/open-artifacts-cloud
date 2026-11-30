// Pure hoisting-safe mock wrappers for the split wfp-lifecycle test files.
// Kept import-free so vi.mock() factories can dynamically import this module
// without triggering node:fs or wfp.js before mocks resolve.

export type GateState = {
  PROD_UNLOCKED: boolean;
  ALLOW_ACCOUNT_TARGET: boolean;
  RELEASE_PUBKEY: Record<string, string>;
  FLOOR_MIN_SEQ: Record<string, number>;
};

// biome-ignore lint/suspicious/noExplicitAny: wraps overloaded node:fs module
export function recordWrites(m: any, writes: string[]) {
  // biome-ignore lint/suspicious/noExplicitAny: overloaded fs functions
  const out: Record<string, any> = {};
  for (const f of [
    "mkdirSync",
    "openSync",
    "writeFileSync",
    "writeSync",
    "rmSync",
  ])
    out[f] = (p: unknown, ...a: unknown[]) => {
      writes.push(`${f} ${String(p)}`);
      return m[f](p, ...a);
    };
  return { ...m, ...out, default: { ...m, ...out } };
}

export function wrapGates<T extends Record<string, unknown>>(
  m: T,
  g: GateState,
): T {
  return {
    ...m,
    get PROD_UNLOCKED() {
      return g.PROD_UNLOCKED;
    },
    get ALLOW_ACCOUNT_TARGET() {
      return g.ALLOW_ACCOUNT_TARGET;
    },
    get RELEASE_PUBKEY() {
      return g.RELEASE_PUBKEY;
    },
    get FLOOR_MIN_SEQ() {
      return g.FLOOR_MIN_SEQ;
    },
  };
}

export function wrapShared<T extends { newPat: () => string }>(
  m: T,
  sensitive: Set<string>,
): T {
  return {
    ...m,
    newPat: () => {
      const v = m.newPat();
      sensitive.add(v);
      return v;
    },
  };
}
