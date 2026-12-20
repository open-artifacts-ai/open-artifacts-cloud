import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inspectStaging, monitorDiagnostic } from "./staging-install-ttl.ts";

const env = {
  GITHUB_REPOSITORY: "open-artifacts-ai/open-artifacts-cloud",
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "schedule",
  ACTIONS_ID_TOKEN_REQUEST_URL:
    "https://job.actions.githubusercontent.com/oidc?job=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request",
};
const api = "https://api.open-artifacts-staging.app";
const now = 1_800_000_000_000;
const healthy = {
  mode: "observe",
  now,
  lastPass: now - 120_000,
  missed: false,
  wakeRequested: false,
  unclassified: 0,
  backfill: 3,
  exhausted: 0,
  eligible: 12,
  legacyDue: 1,
  due: 6,
  deferred: 3,
  retired: 4,
  verifiedPurged: 4,
  oldestOverdueMs: 3000,
  unverifiedPurges: 0,
  failedHops: 0,
  versionLagMs: { "rl-a": 1000 },
  phases: { delete: 3, discard: 1, purge: 2 },
};

function preview(
  over: Record<string, unknown> = {},
  vars: NodeJS.ProcessEnv = env,
) {
  const calls: Request[] = [];
  const request: typeof fetch = async (url, init) => {
    calls.push(new Request(url, init));
    return Response.json(
      calls.length === 1
        ? { value: "jwt" }
        : { ...healthy, secret: "redacted", ...over },
    );
  };
  return { calls, result: inspectStaging(vars, request, () => now) };
}
describe("staging-install-ttl", () => {
  it("uses only the fixed monitor with an empty body and a short-lived JWT", async () => {
    const { calls, result } = preview();
    const report = await result;
    expect(report.ok).toBe(true);
    expect(JSON.stringify(report)).not.toContain("redacted");
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0].url).searchParams.get("audience")).toBe(api);
    expect(calls[0].headers.get("authorization")).toBe("Bearer oidc-request");
    expect(calls[1].url).toBe(api + "/v1/staging-install-ttl");
    expect(calls[1].headers.get("authorization")).toBe("Bearer jwt");
    expect(calls[1].method).toBe("POST");
    expect(calls[1].body).toBeNull();
    expect(calls.map((r) => r.redirect)).toEqual(["error", "error"]);
  });
  it("prints only known counts and keeps unknown provenance red during rollout", async () => {
    const counts = {
      unprovenLegacy: 1,
      missingLifecycle: 0,
      mismatchedRegistration: 1,
      invalidPageRows: 0,
    };
    const report = await preview({
      unclassified: 2,
      unclassifiedByReason: { ...counts, workspace: "redacted" },
    }).result;
    expect(report.ok).toBe(false);
    expect(report.unclassifiedByReason).toEqual(counts);
    expect(JSON.stringify(report)).not.toContain("redacted");
    for (const reasons of [
      null,
      [],
      {},
      counts,
      { ...counts, missingLifecycle: -2 },
      { ...counts, unprovenLegacy: "redacted" },
    ]) {
      expect(
        await preview({ unclassifiedByReason: reasons }).result.catch(
          monitorDiagnostic,
        ),
      ).toBe("Invalid staging classification counts");
    }
  });
  it("reports the failing stage without logging response bodies, signed URLs or transport errors", async () => {
    const refused = () => new Response("sensitive body", { status: 400 });
    expect(
      await inspectStaging(env, async () => refused()).catch(monitorDiagnostic),
    ).toBe("Actions OIDC failed (HTTP 400)");
    expect(
      await inspectStaging(env, async (url) =>
        String(url).startsWith(api)
          ? refused()
          : Response.json({ value: "jwt" }),
      ).catch(monitorDiagnostic),
    ).toBe("Staging policy check refused (HTTP 400)");
    expect(
      await inspectStaging(env, async (url) => {
        throw new Error("sensitive transport error " + url);
      }).catch(monitorDiagnostic),
    ).toBe("Could not verify the staging scheduler pass.");
  });
  it("fails on a missed pass even after requesting recovery, unknown ownership, or a terminal failure", async () => {
    for (const over of [
      { lastPass: null, missed: true, wakeRequested: true },
      { lastPass: now - 360000, missed: true, wakeRequested: true },
      { lastPass: now - 600000, missed: true, wakeRequested: true },
      { lastPass: now + 1, missed: true, wakeRequested: true },
      { unclassified: 1 },
      { exhausted: 1 },
      { mode: "active", oldestOverdueMs: 600001 },
      { unverifiedPurges: 1 },
      { verifiedPurged: 3 },
    ])
      expect((await preview(over).result).ok).toBe(false);
  });
  it("refuses a dishonest clock, bad response, dispatch, foreign branch or OIDC redirect", async () => {
    for (const over of [
      { now: 0 },
      { versionLagMs: { "user-controlled": 5 } },
      { eligible: -1 },
      { lastPass: now - 600000 },
      { mode: "prod" },
      { phases: { delete: -1 } },
      { wakeRequested: true },
    ])
      await expect(preview(over).result).rejects.toThrow();
    for (const over of [
      { GITHUB_EVENT_NAME: "workflow_dispatch" },
      { GITHUB_REF: "refs/heads/topic" },
      {
        ACTIONS_ID_TOKEN_REQUEST_URL:
          "https://actions.githubusercontent.com.invalid/token",
      },
    ]) {
      const { calls, result } = preview({}, { ...env, ...over });
      await expect(result).rejects.toThrow();
      expect(calls).toEqual([]);
    }
  });
  it("is a separate scheduled job with read-only checkout, no secrets and no manual target", () => {
    const yml = readFileSync(
      new URL(
        "../../.github/workflows/cloud-staging-install-ttl.yml",
        import.meta.url,
      ),
      "utf8",
    );
    expect(yml).toContain("name: staging-install-ttl");
    expect(yml).toContain("schedule:");
    expect(yml).toContain("environment: redline-staging");
    expect(yml).toContain("persist-credentials: false");
    expect(yml.match(/\S+: write/g)).toEqual(["id-token: write"]);
    expect(yml).not.toMatch(
      /workflow_dispatch|secrets\.|wrangler|owner_key|purge|delete/,
    );
    expect(yml).toContain("scripts/ops/staging-install-ttl.ts");
  });
});
