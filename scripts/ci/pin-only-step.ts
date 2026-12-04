// The ci.yml step that only the pin-only short path runs. A run in which it ran
// (success or failed) is not the full CI; skipped means it did not; anything
// else is not known yet. pin-bump.ts (landing a staged pin) and
// ci-green-at-sha.ts (the release gate) both judge a run by this one name.
export const PIN_ONLY_STEP = "pin-only bot PR";
