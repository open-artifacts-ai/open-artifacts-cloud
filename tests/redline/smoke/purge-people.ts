import {
  TEST_HOOKS,
  TEST_RUN_HEADER,
  type TestPeoplePurgeResult,
} from "@oa/shared";
import { hookCall, smokePeoplePrefix } from "../src/smoke.ts";

// Only the standing smoke's cleanup carries this tag. Public #5074 requires
// the exact run prefix (minus its trailing delimiter) on every purge batch.
export async function purgeSmokePeople(
  app: string,
  key: string,
  runId: string,
) {
  const prefix = smokePeoplePrefix(runId);
  const headers = { [TEST_RUN_HEADER]: prefix.slice(0, -1) };
  const body = { prefix, before: Date.now(), limit: 10 };
  for (let i = 0; i < 4; i++) {
    const r = (await hookCall(
      app,
      key,
      TEST_HOOKS.peoplePurge,
      body,
      headers,
    )) as TestPeoplePurgeResult | undefined;
    // A bounded batch may make progress within a person before erasing them.
    if (!r?.left || r.failed || (!r.erased && !("cursor" in r))) break;
  }
}
