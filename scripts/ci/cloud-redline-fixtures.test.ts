import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { admit, exchange } from "./cloud-redline-fixtures.ts";

const tag = "v0.519.0";
it("holds only on job progress outside the gate and makes one admission call", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce({ status: "waiting" })
    .mockResolvedValue({
      status: "ready",
      revision: 1,
      attempt: "123-1",
      bindings: {},
    });
  await exchange({ tag, action: "prepare", full: false }, call, () => 1);
  expect(call).toHaveBeenCalledTimes(2);
  expect(call.mock.calls[0][0]).toMatchObject({
    suite: "candidate",
    target: "0.519.0",
    wait: true,
  });
  await exchange(
    { tag, action: "acquire", full: false, revision: 1 },
    call,
    () => 1,
  );
  expect(call).toHaveBeenCalledTimes(3);
  expect(call.mock.calls[2][0]).toMatchObject({ revision: 1, wait: false });
  await expect(
    exchange({ tag, action: "acquire", full: true }, async () => ({
      status: "ready",
    })),
  ).rejects.toThrow("missing leased");
});
it("bounds preparation and refuses conflicting verdicts, unrecognized actions and injected tags", async () => {
  const call = vi.fn(async () => ({ status: "waiting" }));
  await expect(
    exchange({ tag, action: "prepare", full: false }, call, () => 0),
  ).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(49);
  for (const action of ["acquire", "recovery", "cutover", "other"] as const) {
    const once = vi.fn(async () => ({ status: "waiting" }));
    await expect(
      exchange({ tag, action: action as "acquire", full: true }, once),
    ).rejects.toThrow();
    expect(once.mock.calls.length).toBeLessThanOrEqual(1);
  }
  await expect(
    exchange(
      { tag, action: "finish", full: true, passed: false },
      async () => ({ status: "passed" }),
    ),
  ).rejects.toThrow("finalized");
  await expect(
    exchange({ tag: tag + "\nTAG=bad", action: "acquire", full: false }, call),
  ).rejects.toThrow("invalid fixture");
});

it("ties the versioned consumers to the gate, full suite, paired bus and agent workflow", () => {
  const root = resolve(import.meta.dirname, "../..");
  const read = (f: string) => readFileSync(resolve(root, f), "utf8");
  const m = JSON.parse(read("tests/redline/fixture-roles.json"));
  expect(m.version).toBe(1);
  expect(m.consumers["redline-staging.yml"]).toEqual(["rl-a"]);
  expect(m.consumers["redline-nightly.yml"]).toEqual([
    "rl-a",
    "rl-b",
    "rl-busa",
    "rl-busb",
  ]);
  expect(m.consumers["staging-test-member.yml"]).toEqual(["rl-agents"]);
  expect(read(".github/workflows/staging-test-member.yml")).toContain(
    "SLUG: rl-agents",
  );
  expect(read(".github/workflows/redline-nightly.yml")).toContain(
    "t19_full: true",
  );
  expect(read(".github/workflows/redline-staging.yml")).toContain(
    "inputs.t19_full && 'ab' || 'a'",
  );
  expect(read("tests/redline/smoke/manifest.json")).toContain("rl-a");
  expect(read("tests/redline/src/lanes.ts")).toContain("live/bus.test.ts");
});

it("a release gate never falls back to the retained installs: observation is refused, the nightly's accepted", async () => {
  const observe = async () => ({ status: "observe" });
  for (const action of ["prepare", "acquire"] as const) {
    await expect(admit({ tag, action, full: false }, observe)).rejects.toThrow(
      "workspace of this run's own",
    );
    await expect(admit({ tag, action, full: true }, observe)).resolves.toEqual({
      status: "observe",
    });
  }
  // A leased set without a signed attempt is the retained one.
  await expect(
    admit({ tag, action: "acquire", full: false }, async () => ({
      status: "ready",
      revision: 3,
      bindings: { "rl-a": {} },
    })),
  ).rejects.toThrow("missing leased");
});

it("a release gate's lease first waits for this attempt's own workspace, at the live revision", async () => {
  const ready = {
    status: "ready",
    revision: 4,
    attempt: "123-2",
    bindings: { "rl-a": {} },
  };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ status: "waiting" })
    .mockResolvedValue(ready);
  await expect(
    admit({ tag, action: "acquire", full: false, revision: 3 }, call),
  ).resolves.toEqual(ready);
  expect(call.mock.calls.map(([b]) => [b.action, b.revision, b.wait])).toEqual([
    ["prepare", undefined, true],
    ["prepare", undefined, true],
    ["acquire", 4, false],
  ]);
  // No workspace: nothing is leased.
  for (const status of ["blocked", "pending", "failed"]) {
    const no = vi.fn(async () => ({ status }));
    await expect(
      admit({ tag, action: "acquire", full: false }, no),
    ).resolves.toEqual({ status });
    expect(no).toHaveBeenCalledTimes(1);
  }
  // The nightly's lease is one call, on what its preparation published.
  const nightly = vi.fn(async () => ({ ...ready, attempt: undefined }));
  await admit({ tag, action: "acquire", full: true, revision: 4 }, nightly);
  expect(nightly).toHaveBeenCalledTimes(1);
});

it("accepts revision zero only for an isolated candidate before the first bus set", async () => {
  const reply = {
    status: "ready",
    revision: 0,
    attempt: "123-1",
    bindings: { "rl-a": {} },
  };
  await expect(
    exchange({ tag, action: "acquire", full: false }, async () => reply),
  ).resolves.toEqual(reply);
  await expect(
    exchange({ tag, action: "acquire", full: true }, async () => reply),
  ).rejects.toThrow("missing leased");
  await expect(
    exchange({ tag, action: "acquire", full: false }, async () => ({
      ...reply,
      attempt: undefined,
    })),
  ).rejects.toThrow("missing leased");
});

it("keeps a gate-only branch dry run in practice through preparation, acquisition and finish", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ status: "ready", revision: 0 })
    .mockResolvedValueOnce({
      status: "ready",
      revision: 0,
      attempt: "123-1",
      bindings: { "rl-a": {} },
    })
    .mockResolvedValueOnce({ status: "passed" });
  const practice = { tag, full: false, practice: true };
  await admit({ ...practice, action: "acquire" }, request);
  await admit({ ...practice, action: "finish", passed: true }, request);
  expect(
    request.mock.calls.map(([r]) => [r.action, r.suite, r.practice]),
  ).toEqual([
    ["prepare", "candidate", true],
    ["acquire", "candidate", true],
    ["finish", "candidate", true],
  ]);
  await expect(
    admit({ ...practice, action: "acquire" }, async () => ({
      status: "observe",
    })),
  ).rejects.toThrow("workspace of this run's own");
});
