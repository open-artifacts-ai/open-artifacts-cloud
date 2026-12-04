// The ci.yml step that only the pin-only short path runs, and the one rule that
// judges a run by it (cloud #729). A job in which it ran (success or failed)
// took the short path, so the run is not the full CI; skipped means it did not;
// anything else is not known yet. pin-bump.ts (landing a staged pin) and
// ci-green-at-sha.ts (the release gate) both call pinOnlyReading().
import { reading } from "./gh-reading.ts";

export const PIN_ONLY_STEP = "pin-only bot PR";

export type PinOnlyJob = {
  name?: unknown;
  steps?: { name?: unknown; status?: unknown; conclusion?: unknown }[];
};
export type PinOnly =
  | { kind: "full" }
  | { kind: "short"; job: string }
  | { kind: "unknown"; job: string; status: string; conclusion: string };

/** The first job whose pin-only step is not skipped decides; none means full. */
export function pinOnlyReading(jobs: PinOnlyJob[]): PinOnly {
  for (const j of jobs)
    for (const st of j.steps ?? []) {
      if (st.name !== PIN_ONLY_STEP) continue;
      const r = reading(st.status, st.conclusion);
      if (r === "skipped") continue;
      const job = String(j.name);
      if (r === "unknown")
        return {
          kind: "unknown",
          job,
          status: String(st.status),
          conclusion: String(st.conclusion),
        };
      return { kind: "short", job };
    }
  return { kind: "full" };
}
