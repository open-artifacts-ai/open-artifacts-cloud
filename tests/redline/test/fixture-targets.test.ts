import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type Role, spec } from "../../../scripts/ci/cloud-fixture-manifest.ts";
import {
  BUS_A,
  BUS_B,
  BUS_PAIR_SIDES_FILE,
  busPairSides,
  readBusPair,
  writeBusPair,
} from "../src/hosted-bus.ts";
import {
  addresses,
  fixtureTargets,
  resolveFixtureTargets,
} from "../src/targets.ts";

const base = JSON.stringify({
  mode: "staging",
  a: { name: "rl-a", installId: "old", app: "old" },
  b: { name: "rl-b" },
});
const make = (role: Role, suffix: string, generation: number) => ({
  generation,
  installId: "i" + suffix.repeat(11),
  testDomain: spec(role).testDomain,
  topology: "dedicated",
  slug: role + "-g" + generation,
});
const snapshot = () => ({
  revision: 17,
  bindings: {
    "rl-a": make("rl-a", "a", 2),
    "rl-b": make("rl-b", "b", 3),
    [BUS_A]: make(BUS_A, "c", 5),
    [BUS_B]: make(BUS_B, "d", 6),
  },
});
afterEach(() => vi.unstubAllEnvs());

it("hands a complete revision to the suite and T19 and keeps logical credential names", () => {
  const desired = snapshot();
  const raw = JSON.parse(
    resolveFixtureTargets(base, JSON.stringify(desired), false),
  );
  expect(raw.fixtureRevision).toBe(17);
  expect(raw.a).toMatchObject({
    name: "rl-a",
    installId: "iaaaaaaaaaaa",
    app: "https://rl-a-g2.open-artifacts-staging.app",
  });
  expect(raw.b).toMatchObject({
    name: "rl-b",
    installId: "ibbbbbbbbbbb",
    content: "https://rl-b-g3.open-artifacts-staging.page",
  });
  const one = JSON.stringify({
    revision: 17,
    bindings: { "rl-a": desired.bindings["rl-a"] },
  });
  expect(() => resolveFixtureTargets(base, one, false)).toThrow("missing rl-b");
  expect(JSON.parse(resolveFixtureTargets(base, one, true)).a).toEqual(raw.a);
});
it("fails on incomplete, duplicate, swapped, production or unregistered identities", () => {
  for (const override of [
    { installId: "i000000admin" },
    { installId: "ibbbbbbbbbbb" },
    { generation: 4 },
    { slug: "rl-a-g2.open-artifacts.app" },
    { slug: "rl-agents-g2" },
    { testDomain: "oa-redline-a.fyi" },
    { topology: "unknown" },
  ]) {
    const desired = snapshot();
    Object.assign(desired.bindings["rl-a"], override);
    expect(() => fixtureTargets(JSON.stringify(desired))).toThrow(
      "invalid physical",
    );
  }
  const bad = snapshot();
  Reflect.deleteProperty(bad.bindings, BUS_B);
  expect(() => resolveFixtureTargets(base, JSON.stringify(bad), false)).toThrow(
    "missing rl-busb",
  );
  expect(() =>
    resolveFixtureTargets(
      base.replace("staging", "prod"),
      JSON.stringify(snapshot()),
      false,
    ),
  ).toThrow("staging");
});
it("pins both generated bus sides for credential use and revocation", () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-fixture-pair-"));
  const desired = snapshot();
  vi.stubEnv("REDLINE_FIXTURES", JSON.stringify(desired));
  const side = (name: typeof BUS_A | typeof BUS_B) => ({
    name,
    ...addresses(desired.bindings[name]),
    version: "0.519.0",
  });
  const pair = { busa: side(BUS_A), busb: side(BUS_B) };
  writeBusPair(dir, pair);
  expect(readBusPair(dir).busa.app).toBe(
    "https://rl-busa-g5.open-artifacts-staging.app",
  );
  pair.busb.installId = pair.busa.installId;
  writeBusPair(dir, pair);
  expect(() => readBusPair(dir)).toThrow("leased generation");
  writeFileSync(join(dir, BUS_PAIR_SIDES_FILE), JSON.stringify([pair.busb]));
  expect(() => busPairSides(dir)).toThrow("leased generation");
});

it("binds the shared T19 handoff to the exact GitHub run and attempt", () => {
  vi.stubEnv("GITHUB_RUN_ID", "50626777808");
  vi.stubEnv("GITHUB_RUN_ATTEMPT", "2");
  const desired = { ...snapshot(), attempt: "50626777808-2" };
  for (const name of ["rl-a", "rl-b"] as const) {
    Object.assign(desired.bindings[name], {
      generation: 1,
      topology: "shared",
      slug: "rl-n-" + name.slice(-1) + "-" + desired.attempt,
    });
  }
  const resolve = () =>
    JSON.parse(resolveFixtureTargets(base, JSON.stringify(desired), false));
  expect(resolve().a.app).toBe(
    "https://rl-n-a-50626777808-2.open-artifacts-staging.app",
  );
  expect(resolve().b.content).toBe(
    "https://rl-n-b-50626777808-2.open-artifacts-staging.page",
  );
  vi.stubEnv("GITHUB_RUN_ATTEMPT", "3");
  expect(resolve).toThrow("attempt mismatch");
  vi.stubEnv("GITHUB_RUN_ATTEMPT", "2");
  desired.bindings["rl-a"].topology = "dedicated";
  expect(resolve).toThrow("invalid physical");
  desired.bindings["rl-a"].topology = "shared";
  desired.bindings["rl-a"].slug = "rl-a";
  expect(resolve).toThrow("invalid physical");
});

it("accepts an isolated smoke workspace before a retained set exists", () => {
  vi.stubEnv("GITHUB_RUN_ID", "123");
  vi.stubEnv("GITHUB_RUN_ATTEMPT", "2");
  const a = {
    ...snapshot().bindings["rl-a"],
    slug: "rl-n-a-123-2",
    generation: 1,
    topology: "shared",
  };
  const raw = { revision: 0, attempt: "123-2", bindings: { "rl-a": a } };
  expect(fixtureTargets(JSON.stringify(raw))).toEqual(raw);
  expect(() =>
    fixtureTargets(JSON.stringify({ ...raw, attempt: undefined })),
  ).toThrow("revision");
});
