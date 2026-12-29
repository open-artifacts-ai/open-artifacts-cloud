import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STAGING_TEST_DOMAIN } from "@oa/provision/names";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InfraError } from "../src/fetch-timeout.ts";
import {
  BREACH_MARK,
  BreachFail,
  BUS_LANE_WORST_MS,
  BUS_PAIR_ERROR_FILE,
  BUS_PAIR_LOG_FILE,
  BUS_PAIR_STARTED_FILE,
  BUS_PAIR_WAIT_MS,
  BUS_PING_DEADLINE_MS,
  BUS_PING_MIN_WAIT_MS,
  BUS_PING_PER_TRY_MS,
  type BusPair,
  busPairEnded,
  busPairSides,
  busPairTargets,
  CLOSE_WITHIN_MS,
  type CrossIo,
  crossInstallCase,
  hubView,
  listsName,
  RECONNECT_AT_MS,
  readBusPair,
  requireBusOn,
  type Signed,
  type SuspendIo,
  suspendCase,
  waitBusPair,
  writeBusPair,
} from "../src/hosted-bus.ts";
import { takeFileNotes } from "../src/notes.ts";
import { ProbeFail, Run } from "../src/provisioning.ts";
import {
  awaitPairEnd,
  bringUp,
  bringUpBusPair,
  jobDeadline,
  type RawTargets,
  revokeAll,
  runBusPair,
} from "../src/provisioning-live.ts";
import { newRecipient, openSealed, parseCreds } from "../src/seal.ts";
import { secretFileName } from "../src/targets.ts";
import {
  CONFIG,
  type FakeApi,
  fakeApi,
  setVersion,
} from "./provisioning-fake.ts";

// Cloud #202: the hosted bus cases of open-artifacts#1954 on rl-busa and
// rl-busb. The case logic runs on fake seams and a pinned clock; the pair's
// bring-up runs on the fake Provisioning API.

const PAIR: BusPair = {
  busa: {
    name: "rl-busa",
    installId: "ibusaaaaaaaa",
    app: "https://rl-busa.open-artifacts-staging.app",
    content: "https://rl-busa.open-artifacts-staging.page",
    version: "0.82.0",
  },
  busb: {
    name: "rl-busb",
    installId: "ibusbbbbbbbb",
    app: "https://rl-busb.open-artifacts-staging.app",
    content: "https://rl-busb.open-artifacts-staging.page",
    version: "0.82.0",
  },
};
const TOKEN = "oa_machine_secretsecretsecret";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "oa-hosted-bus-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  takeFileNotes();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const unauthorized = JSON.stringify({ error: { code: "unauthorized" } });

/** Case 1's seam: B refuses, A upgrades, the content host refuses, nothing changes. */
function crossIo(
  o: {
    atB?: { status: number; body: string };
    atA?: number;
    atContent?: number;
    changes?: boolean;
  } = {},
): CrossIo & { calls: string[] } {
  const calls: string[] = [];
  let snaps = 0;
  return {
    calls,
    mintA: async () => {
      calls.push("mint");
      return TOKEN;
    },
    connect: async (origin, token) => {
      expect(token).toBe(TOKEN);
      calls.push(`connect ${origin}`);
      if (origin === PAIR.busb.app)
        return o.atB ?? { status: 401, body: unauthorized };
      if (origin === PAIR.busa.app) return { status: o.atA ?? 101, body: "" };
      return { status: o.atContent ?? 404, body: "" };
    },
    snapshotB: async () => {
      calls.push("snapshot");
      return o.changes && snaps++ > 0 ? "after" : "before";
    },
  };
}

describe("case 1: rl-busa's machine token at rl-busb", () => {
  it("passes in OA Bus's order: mint on A, snapshot B, B is 401 unauthorized, A is 101, B's content host refuses, B unchanged", async () => {
    const io = crossIo();
    await crossInstallCase(io, PAIR);
    expect(io.calls).toEqual([
      "mint",
      "snapshot",
      `connect ${PAIR.busb.app}`,
      `connect ${PAIR.busa.app}`,
      `connect ${PAIR.busb.content}`,
      "snapshot",
    ]);
  });

  it.each<[string, Parameters<typeof crossIo>[0], RegExp]>([
    [
      "B upgrades it",
      { atB: { status: 101, body: "" } },
      /upgraded rl-busa's machine token \(101\)/,
    ],
    [
      "B is off (404)",
      { atB: { status: 404, body: "" } },
      /answered 404 no code, want 401 unauthorized/,
    ],
    [
      "B is 401 with another code",
      {
        atB: {
          status: 401,
          body: JSON.stringify({ error: { code: "forbidden" } }),
        },
      },
      /401 forbidden, want 401 unauthorized/,
    ],
    [
      "the control is not 101",
      { atA: 401 },
      /control: rl-busa answered its own machine token with 401/,
    ],
    [
      "B's content host upgrades it",
      { atContent: 101 },
      /content host upgraded/,
    ],
    [
      "B's machines or roster change",
      { changes: true },
      /machines or roster changed/,
    ],
  ])("fails when %s, and never names the token", async (_, o, re) => {
    // OA Bus M1: a 101 at B's app or content host is a breach.
    const breach = o?.atB?.status === 101 || o?.atContent === 101;
    const e = await crossInstallCase(crossIo(o), PAIR).catch((x) => x);
    expect(e).toBeInstanceOf(ProbeFail);
    expect((e as Error).message).toMatch(re);
    expect((e as Error).message).not.toContain(TOKEN);
    expect(e instanceof BreachFail, "breach").toBe(breach);
  });

  it("compares B's machines and roster by ids and labels or names, not raw JSON", () => {
    const m = (t: number) =>
      JSON.stringify({
        machines: [{ id: "m1", label: "x", revokedAt: null, lastUsedAt: t }],
      });
    const a = (state: string) =>
      JSON.stringify({ agents: [{ id: "a1", name: "redline-recv", state }] });
    expect(hubView(m(1), a("live")).view).toBe(hubView(m(2), a("away")).view);
    expect(hubView(m(1), a("live"), "x", "redline-recv").ours).toBe(true);
    expect(
      hubView(
        JSON.stringify({ machines: [{ id: "m1", label: "x", revokedAt: 5 }] }),
        a("live"),
        "x",
        "redline-recv",
      ).ours,
    ).toBe(false);
    expect(
      hubView(m(1), JSON.stringify({ agents: [{ id: "a2", name: "y" }] })).view,
    ).not.toBe(hubView(m(1), a("live")).view);
  });
});

/** Case 2's seam on a pinned clock (ms since the suspend job's done); `o` breaks one step. */
function suspendIo(
  o: {
    closeAtMs?: number | null;
    closeCode?: number | null;
    pausedFromMs?: number;
    upgradeAtMs?: number;
    bystanderClosesAtMs?: number;
    bystanderClose?: { code: number | null; reason: string; errored?: boolean };
    suspendFails?: boolean;
    resumeFails?: boolean;
    reopenStatus?: number;
    /** The reopen answers 503 until this many ms after the resume (then reopenStatus or 101). */
    reopen503UntilMs?: number;
    reopenBody?: string;
    reopenRetryAfter?: string;
    redelivered?: boolean;
    /** The hub after the resume: "same" (default), "changed" or "gone" (ours missing). */
    hubAfter?: "same" | "changed" | "gone";
    daemonClosedEarly?: boolean;
  } = {},
): SuspendIo & { log: string[]; reconnectsAt: number[] } {
  const t = { now: 0 };
  const log: string[] = [];
  const reconnectsAt: number[] = [];
  let doneAt: number | null = null;
  let resumedAt: number | null = null;
  let closedAt: number | null = null;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => {
    resolveClosed = r;
  });
  const closeAt = o.closeAtMs === undefined ? 5_000 : o.closeAtMs;
  const since = () => (doneAt === null ? -1 : t.now - doneAt);
  const tick = () => {
    if (doneAt !== null && closeAt !== null && closedAt === null)
      if (since() >= closeAt) {
        closedAt = t.now;
        resolveClosed();
      }
  };
  return {
    log,
    reconnectsAt,
    now: () => t.now,
    wait: async (ms) => {
      // One second at a time, so a close lands when it is due.
      for (let left = ms; left > 0; left -= 1_000) {
        t.now += Math.min(1_000, left);
        tick();
        await Promise.resolve();
      }
    },
    openBystander: async () => {
      log.push("bystander");
      return {
        closed: new Promise(() => {}),
        isOpen: () =>
          o.bystanderClosesAtMs === undefined ||
          since() < o.bystanderClosesAtMs,
        closeCode: () => o.bystanderClose?.code ?? null,
        closeReason: () => o.bystanderClose?.reason ?? "",
        erroredFirst: () => o.bystanderClose?.errored ?? false,
      };
    },
    openDaemon: async () => {
      log.push("daemon");
      return {
        closed,
        isOpen: () => closedAt === null && !o.daemonClosedEarly,
        closeCode: () => (o.closeCode === undefined ? 4403 : o.closeCode),
        msgId: "Msg1111111111111",
      };
    },
    suspend: async () => {
      log.push("suspend");
      if (o.suspendFails) throw new ProbeFail("rl-busb suspend: job failed");
      t.now += 20_000;
      doneAt = t.now;
    },
    resume: async () => {
      log.push("resume");
      if (o.resumeFails) throw new ProbeFail("rl-busb resume: job failed");
      resumedAt = t.now;
    },
    reconnect: async () => {
      reconnectsAt.push(since());
      if (o.upgradeAtMs !== undefined && since() >= o.upgradeAtMs)
        return { status: 101, paused: false };
      const paused = since() >= (o.pausedFromMs ?? 0);
      return { status: paused ? 503 : 401, paused };
    },
    reopen: async (id) => {
      log.push(`reopen ${id}`);
      if (
        o.reopen503UntilMs !== undefined &&
        resumedAt !== null &&
        t.now - resumedAt < o.reopen503UntilMs
      )
        return {
          status: 503,
          redelivered: false,
          body: o.reopenBody ?? '{"error":"unavailable"}',
          retryAfter: o.reopenRetryAfter ?? null,
        };
      return {
        status: o.reopenStatus ?? 101,
        redelivered: o.redelivered ?? true,
        body: o.reopenBody,
      };
    },
    hub: async () => {
      // Before the suspend (doneAt null) the daemon's hub; after the resume,
      // whatever the test asks for.
      const after = doneAt !== null;
      log.push(after ? "hub after" : "hub before");
      const how = after ? (o.hubAfter ?? "same") : "same";
      return {
        view: how === "changed" ? "other" : "same",
        ours: how !== "gone",
      };
    },
  };
}

describe("case 2: suspend rl-busb", () => {
  it("passes: closes within 30 s with 4403, reconnects at 10, 60 and 125 s are dispatch's paused answer, resumes, reopens with the pending mail, hub intact", async () => {
    const io = suspendIo();
    const r = await suspendCase(io, PAIR);
    // The hub is compared after the resume and BEFORE the reopen (OA Bus M2).
    expect(io.log).toEqual([
      "bystander",
      "daemon",
      "hub before",
      "suspend",
      "resume",
      "hub after",
      "reopen Msg1111111111111",
    ]);
    expect(r.closeMs).toBe(5_000);
    expect(io.reconnectsAt).toEqual([...RECONNECT_AT_MS]);
    expect(RECONNECT_AT_MS).toEqual([10_000, 60_000, 125_000]);
    expect(r.reconnects).toBe(3);
  });

  it("the bystander failure names the close code and reason", async () => {
    const io = suspendIo({
      bystanderClosesAtMs: 50_000,
      bystanderClose: { code: 1006, reason: "gone", errored: true },
    });
    await expect(suspendCase(io, PAIR)).rejects.toThrow(
      /bus socket closed while the other install was suspended \(code 1006, reason 'gone', errored first\)/,
    );
  });

  it("a close at 30 s passes; at 31 s it fails, though the 120 s pass would come later", async () => {
    await expect(
      suspendCase(suspendIo({ closeAtMs: CLOSE_WITHIN_MS }), PAIR),
    ).resolves.toMatchObject({ closeMs: CLOSE_WITHIN_MS });
    await expect(
      suspendCase(suspendIo({ closeAtMs: CLOSE_WITHIN_MS + 1_000 }), PAIR),
    ).rejects.toThrow(/still open 30 s after the suspend job was done/);
  });

  it.each<[string, Parameters<typeof suspendIo>[0], RegExp]>([
    [
      "the socket never closes",
      { closeAtMs: null },
      /still open 30 s after the suspend job was done/,
    ],
    [
      "it closes with another code",
      { closeCode: 1006 },
      /closed with 1006, want 4403/,
    ],
    [
      "it closes with no code",
      { closeCode: null },
      /closed with no code, want 4403/,
    ],
    [
      "the 10 s reconnect is not yet paused",
      { pausedFromMs: 20_000 },
      /reconnect 10 s after the suspend with 401, want dispatch's paused 503/,
    ],
    [
      "the 125 s reconnect upgrades",
      { upgradeAtMs: 100_000 },
      /upgraded the daemon's token 125 s after the suspend/,
    ],
    [
      "rl-busa's socket closes in the window",
      { bystanderClosesAtMs: 50_000 },
      /rl-busa's bus socket closed while the other install was suspended/,
    ],
  ])("fails when %s, and still resumes", async (_, o, re) => {
    const io = suspendIo(o);
    await expect(suspendCase(io, PAIR)).rejects.toThrow(re);
    expect(io.log).toContain("resume");
    expect(io.log.some((l) => l.startsWith("reopen"))).toBe(false);
  });

  it("OA Bus M1: a 101 for a suspended install is a breach, never a plain failure", async () => {
    const e = await suspendCase(suspendIo({ upgradeAtMs: 0 }), PAIR).catch(
      (x) => x,
    );
    expect(e).toBeInstanceOf(BreachFail);
    expect((e as Error).message.startsWith(BREACH_MARK)).toBe(true);
  });

  it("the daemon socket must be open just before the suspend; nothing is suspended then", async () => {
    const io = suspendIo({ daemonClosedEarly: true });
    await expect(suspendCase(io, PAIR)).rejects.toThrow(
      /daemon socket closed before the suspend/,
    );
    expect(io.log).not.toContain("suspend");
  });

  it("a failed suspend request is still followed by a resume (its answer may be lost)", async () => {
    const io = suspendIo({ suspendFails: true });
    await expect(suspendCase(io, PAIR)).rejects.toThrow(/suspend: job failed/);
    expect(io.log).toEqual([
      "bystander",
      "daemon",
      "hub before",
      "suspend",
      "resume",
    ]);
  });

  it("the first failure wins over a failed resume; a failed resume alone fails", async () => {
    await expect(
      suspendCase(suspendIo({ closeCode: 1000, resumeFails: true }), PAIR),
    ).rejects.toThrow(/want 4403/);
    await expect(
      suspendCase(suspendIo({ resumeFails: true }), PAIR),
    ).rejects.toThrow(/resume: job failed/);
  });

  it("retries a 503 after the resume and passes on the 101, noting each answer", async () => {
    const io = suspendIo({
      reopen503UntilMs: 2_500,
      reopenBody: "x".repeat(300),
      reopenRetryAfter: "2",
    });
    const r = await suspendCase(io, PAIR);
    expect(io.log.filter((l) => l.startsWith("reopen"))).toHaveLength(3);
    expect(r.resumeNotes).toEqual([
      `503 0 ms after the resume, Retry-After 2, body '${"x".repeat(200)}'`,
      `503 2000 ms after the resume, Retry-After 2, body '${"x".repeat(200)}'`,
      "101 4000 ms after the resume",
    ]);
  });

  it("caps one wait at 10 s and waits 1 s without Retry-After", async () => {
    const io = suspendIo({ reopen503UntilMs: 3_000, reopenRetryAfter: "99" });
    expect((await suspendCase(io, PAIR)).resumeNotes).toEqual([
      '503 0 ms after the resume, Retry-After 99, body \'{"error":"unavailable"}\'',
      "101 10000 ms after the resume",
    ]);
    const r = await suspendCase(suspendIo({ reopen503UntilMs: 2_500 }), PAIR);
    expect(r.resumeNotes.at(-1)).toBe("101 3000 ms after the resume");
  });

  it("fails when the 503 lasts 61 s, naming the body", async () => {
    const io = suspendIo({
      reopen503UntilMs: 61_000,
      reopenBody: '{"error":"workspace_waking"}',
    });
    await expect(suspendCase(io, PAIR)).rejects.toThrow(
      /503 for 60 s, want 101.*body '\{"error":"workspace_waking"\}'/,
    );
  });

  it("fails at once on a 500 after the resume", async () => {
    const io = suspendIo({ reopenStatus: 500, reopenBody: "boom" });
    await expect(suspendCase(io, PAIR)).rejects.toThrow(
      /with 500, want 101.*body 'boom'/,
    );
    expect(io.log.filter((l) => l.startsWith("reopen"))).toHaveLength(1);
  });

  it.each<[string, Parameters<typeof suspendIo>[0], RegExp]>([
    [
      "the same token is refused after the resume",
      { reopenStatus: 401 },
      /answered the same machine token with 401, want 101/,
    ],
    [
      "the pending mail is gone",
      { redelivered: false },
      /the pending mail did not come again/,
    ],
    [
      "the hub's machines or roster changed",
      { hubAfter: "changed" },
      /hub is not the one before the suspend \(machines or roster changed\)/,
    ],
    [
      "the hub lost the case's machine or receiver",
      { hubAfter: "gone" },
      /the case's machine or receiver is gone/,
    ],
  ])("fails after the resume when %s", async (_, o, re) => {
    await expect(suspendCase(suspendIo(o), PAIR)).rejects.toThrow(re);
  });
});

describe("the pair file", () => {
  it("round-trips, and gives the guard both installs as targets", () => {
    const d = scratch();
    writeBusPair(d, PAIR);
    expect(readBusPair(d)).toEqual(PAIR);
    expect(
      busPairTargets({
        REDLINE_TARGETS: JSON.stringify({ secretsDir: d }),
      }).map((x) => x.name),
    ).toEqual(["rl-busa", "rl-busb"]);
  });

  it("is infra when bring-up wrote an error or nothing; no targets then", () => {
    const d = scratch();
    expect(() => readBusPair(d)).toThrow(InfraError);
    expect(
      busPairTargets({ REDLINE_TARGETS: JSON.stringify({ secretsDir: d }) }),
    ).toEqual([]);
    expect(busPairTargets({})).toEqual([]);
    writeBusPair(d, PAIR);
    rmSync(join(d, "REDLINE_BUS_PAIR"));
    writeFileSync(
      join(d, BUS_PAIR_ERROR_FILE),
      "rl-busb: R26 rl-busb: job failed\n",
    );
    expect(() => readBusPair(d)).toThrow(
      "infra: bus pair bring-up: rl-busb: R26 rl-busb: job failed",
    );
  });

  it("listsName finds a name at any depth, and only that name", () => {
    expect(
      listsName({ agents: [{ name: "redline-recv" }] }, "redline-recv"),
    ).toBe(true);
    expect(
      listsName({ agents: [{ name: "redline-recv-2" }] }, "redline-recv"),
    ).toBe(false);
  });
});

// --- Bring-up on the fake Provisioning API ---------------------------------

/** rl-busa and rl-busb in the fake, each absent, older or left suspended. */
function withPair(
  f: FakeApi,
  o: Partial<Record<"busa" | "busb", "absent" | "old" | "suspended">> = {},
) {
  const rla = f.installs.get(CONFIG.rlA.id);
  if (!rla) throw new Error("no rl-a in the fake");
  for (const [k, id] of [
    ["busa", "ibusaaaaaaaa"],
    ["busb", "ibusbbbbbbbb"],
  ] as const) {
    const how = o[k] ?? "absent";
    if (how === "absent") continue;
    const slug = `rl-${k}`;
    f.installs.set(id, {
      ...rla,
      id,
      slug,
      appHost: `${slug}.open-artifacts-staging.app`,
      contentHost: `${slug}.open-artifacts-staging.page`,
      version: "0.81.0",
      ...(how === "suspended" ? { state: "suspended", mode: "paused" } : {}),
    });
  }
}

const quiet = () => vi.spyOn(process.stdout, "write").mockReturnValue(true);
const noPace = async () => {};
async function recipient() {
  const r = await newRecipient();
  return {
    publicKey: r.publicKey,
    open: async (s: string) => parseCreds(await openSealed(r, s)),
  };
}

describe("bringUpBusPair", () => {
  it("creates rl-busa and rl-busb over OIDC at the release under test (rl- slug, testHooks, the test domain's owner) and writes both installs' creds and the pair; no other install is touched", async () => {
    const f = fakeApi();
    const d = scratch();
    quiet();
    const p = await bringUpBusPair(
      new Run(CONFIG, f.io),
      d,
      await recipient(),
      noPace,
    );
    for (const slug of ["rl-busa", "rl-busb"]) {
      const create = f.creates.find((c) => c.slug === slug);
      expect(create, slug).toMatchObject({
        testHooks: true,
        version: CONFIG.version,
      });
      expect(String(create?.ownerEmail)).toMatch(
        new RegExp(`@${STAGING_TEST_DOMAIN.replace(".", "\\.")}$`),
      );
    }
    // Only the pair's own installs: no request names another install's id.
    const ours = new Set([p.busa.installId, p.busb.installId]);
    const touched = f.log.flatMap(
      (l) => /\/installs\/([^/?\s]+)/.exec(l)?.[1] ?? [],
    );
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.filter((id) => !ours.has(id))).toEqual([]);
    expect(p.busa.version).toBe(CONFIG.version);
    expect(p.busb.version).toBe(CONFIG.version);
    expect(readBusPair(d)).toEqual(p);
    for (const n of ["rl-busa", "rl-busb"])
      for (const k of ["PAT", "HOOK_KEY"] as const)
        expect(
          readFileSync(join(d, secretFileName(n, k)), "utf8").length,
        ).toBeGreaterThan(10);
    expect(
      busPairSides(d)
        .map((s) => s.name)
        .sort(),
    ).toEqual(["rl-busa", "rl-busb"]);
  });

  it("upgrades an older install, and resumes one a cut-off run left suspended first, each the same way", async () => {
    for (const [busa, busb] of [
      ["old", "suspended"],
      ["suspended", "old"],
    ] as const) {
      const f = fakeApi();
      withPair(f, { busa, busb });
      quiet();
      await bringUpBusPair(
        new Run(CONFIG, f.io),
        scratch(),
        await recipient(),
        noPace,
      );
      for (const [id, how] of [
        ["ibusaaaaaaaa", busa],
        ["ibusbbbbbbbb", busb],
      ] as const) {
        const resume = f.log.findIndex((l) => l.endsWith(`${id}/resume`));
        const up = f.log.findIndex((l) => l.endsWith(`${id}/upgrade`));
        expect(up, `${id} ${how}`).toBeGreaterThan(-1);
        if (how === "suspended") {
          expect(resume).toBeGreaterThan(-1);
          expect(resume).toBeLessThan(up);
        } else expect(resume).toBe(-1);
      }
      expect(f.creates).toEqual([]);
    }
  });
});

describe("bringUp and the pair (its own process)", () => {
  const targets = (d: string): RawTargets => ({
    secretsDir: d,
    a: { name: "rl-a", installId: CONFIG.rlA.id, app: CONFIG.rlA.app },
    b: { name: "rl-b", installId: CONFIG.rlB.id, app: CONFIG.rlB.app },
  });

  it("starts the pair before rl-a's and rl-b's chains and returns without waiting for it", async () => {
    const f = fakeApi();
    setVersion(f, CONFIG.rlA.id, "0.80.0");
    const d = scratch();
    quiet();
    let startedAt = -1;
    await bringUp({}, targets(d), new Run(CONFIG, f.io), noPace, () => {
      startedAt = f.log.length;
    });
    // Before any request of the a/b chains; nothing of the pair was awaited.
    expect(startedAt).toBe(0);
    expect(f.log.some((l) => /redline-creds$/.test(l))).toBe(true);
    expect(existsSync(join(d, "REDLINE_BUS_PAIR"))).toBe(false);
    expect(existsSync(join(d, BUS_PAIR_ERROR_FILE))).toBe(false);
  });

  it("runBusPair writes the pair, or the reason it failed, so its end is always marked", async () => {
    const f = fakeApi();
    const d = scratch();
    quiet();
    await runBusPair({}, targets(d), new Run(CONFIG, f.io), noPace);
    expect(readBusPair(d).busb.name).toBe("rl-busb");
    const g = fakeApi();
    g.faults.add("signups_closed");
    const e = scratch();
    const broken = new Run(CONFIG, {
      ...g.io,
      fetch: (async () => new Response("no", { status: 500 })) as typeof fetch,
    });
    await runBusPair({}, targets(e), broken, noPace);
    expect(busPairEnded(e)).toBe(true);
    expect(() => readBusPair(e)).toThrow(
      /bus pair bring-up: rl-busa: R2 q=rl-busa/,
    );
  });

  it("the bus lane waits for the pair with its own deadline; not ended by then is infra", async () => {
    const d = scratch();
    const t = { now: 0 };
    const clock = {
      now: () => t.now,
      wait: async (ms: number) => {
        t.now += ms;
        if (t.now >= 60_000) writeBusPair(d, PAIR);
      },
    };
    await expect(waitBusPair(d, 120_000, clock)).resolves.toEqual(PAIR);
    const e = scratch();
    t.now = 0;
    await expect(
      waitBusPair(e, 30_000, {
        now: () => t.now,
        wait: async (ms) => {
          t.now += ms;
        },
      }),
    ).rejects.toThrow("infra: bus pair bring-up not done within 1 min");
  });

  it("the revoke waits for a started pair, bounded; one still going is stopped by its own pid; its log prints without workflow commands", async () => {
    const d = scratch();
    // Not started: nothing to wait for.
    await awaitPairEnd(d, 1_000, { wait: async () => {}, now: () => 0 });
    writeFileSync(join(d, BUS_PAIR_STARTED_FILE), "424242\n");
    writeFileSync(
      join(d, BUS_PAIR_LOG_FILE),
      "rl-busa: created (0.82.0)\n::add-mask::secret\n",
    );
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const out = quiet();
    const t = { now: 0 };
    await awaitPairEnd(d, 30_000, {
      now: () => t.now,
      wait: async (ms) => {
        t.now += ms;
      },
    });
    expect(t.now).toBeGreaterThanOrEqual(30_000);
    expect(kill).toHaveBeenCalledWith(424242, "SIGTERM");
    const text = out.mock.calls.map((c) => String(c[0])).join("");
    expect(text).toContain("bus pair log: rl-busa: created (0.82.0)");
    expect(text).not.toContain("secret");
    // Ended already: no wait, no kill.
    kill.mockClear();
    writeBusPair(d, PAIR);
    t.now = 0;
    await awaitPairEnd(d, 30_000, {
      now: () => t.now,
      wait: async (ms) => {
        t.now += ms;
      },
    });
    expect(t.now).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });
});

describe("the revoke inside the job's deadline (cloud #202)", () => {
  const targets = (d: string): RawTargets => ({
    secretsDir: d,
    a: { name: "rl-a", installId: CONFIG.rlA.id, app: CONFIG.rlA.app },
    b: { name: "rl-b", installId: CONFIG.rlB.id, app: CONFIG.rlB.app },
  });
  /** A pair brought up on the fake, so its sides file lists both installs. */
  async function upPair() {
    const f = fakeApi();
    const d = scratch();
    quiet();
    await bringUpBusPair(new Run(CONFIG, f.io), d, await recipient(), noPace);
    writeFileSync(join(d, BUS_PAIR_STARTED_FILE), "1\n");
    // The fake serves /api/v1/me for rl-a and rl-b only: no PAT check here.
    for (const n of ["rl-busa", "rl-busb"])
      rmSync(join(d, secretFileName(n, "PAT")));
    vi.restoreAllMocks();
    return { f, d };
  }
  const revokes = (f: FakeApi) =>
    f.log.filter((l) => /redline-creds$/.test(l)).length;

  it("the bus lane's worst case fits between the suite's latest start (75 min) and the revoke's cap (110 min)", () => {
    expect(BUS_PAIR_WAIT_MS).toBe(10 * 60_000);
    expect(BUS_LANE_WORST_MS).toBeLessThanOrEqual(35 * 60_000);
    expect(Math.round(BUS_LANE_WORST_MS / 60_000)).toBe(31);
  });

  it("the deadline is the job's start + 150 min - 5 min: REDLINE_JOB_STARTED_AT, else the VM's boot", () => {
    expect(jobDeadline({ REDLINE_JOB_STARTED_AT: "1000" }, 0, 0)).toBe(
      1000 + 145 * 60_000,
    );
    expect(jobDeadline({}, 10 * 60_000, 120)).toBe(8 * 60_000 + 145 * 60_000);
  });

  it("with time left: rl-a and rl-b first, then both pair installs", async () => {
    const { f, d } = await upPair();
    const before = revokes(f);
    const out = quiet();
    const code = await revokeAll({}, targets(d), {
      run: new Run(CONFIG, f.io),
      deadline: f.io.now() + 60 * 60_000,
      now: f.io.now,
    });
    expect(code).toBe(0);
    expect(revokes(f) - before).toBe(4);
    const text = out.mock.calls.map((c) => String(c[0])).join("");
    expect(text.indexOf("rl-b: R26 revoked")).toBeLessThan(
      text.indexOf("rl-busa: R26 revoked"),
    );
    expect(text).toContain("rl-busb: R26 revoked");
  });

  it("with no time left: rl-a and rl-b only, and a loud warning for the pair; the step doesn't fail on it", async () => {
    const { f, d } = await upPair();
    const before = revokes(f);
    const out = quiet();
    const code = await revokeAll({}, targets(d), {
      run: new Run(CONFIG, f.io),
      deadline: f.io.now() + 60_000,
      now: f.io.now,
    });
    expect(code).toBe(0);
    expect(revokes(f) - before).toBe(2);
    expect(out.mock.calls.map((c) => String(c[0])).join("")).toContain(
      "::warning::rl-busa/rl-busb R26 not revoked: no time left; the next run's mint revokes them",
    );
  });

  it("OA Bus M3: rl-busb left suspended is resumed before its revoke", async () => {
    const { f, d } = await upPair();
    const busb = [...f.installs.values()].find((i) => i.slug === "rl-busb");
    if (!busb) throw new Error("no rl-busb");
    busb.state = "suspended";
    const out = quiet();
    await revokeAll({}, targets(d), {
      run: new Run(CONFIG, f.io),
      deadline: f.io.now() + 60 * 60_000,
      now: f.io.now,
    });
    expect(f.log.some((l) => l.endsWith(`${busb.id}/resume`))).toBe(true);
    expect(busb.state).toBe("active");
    expect(out.mock.calls.map((c) => String(c[0])).join("")).toContain(
      "rl-busb: suspended at cleanup, resuming",
    );
  });
});

describe("requireBusOn", () => {
  const SIGNED_A: Signed = {
    side: PAIR.busa,
    pat: "oa_pat_secretpatvalue1234567890",
    cookie: "__Host-oa_session=secretcookievalue1234567890",
  };
  const storageUnavailableBody = JSON.stringify({
    error: {
      code: "storage_unavailable",
      message: "Temporarily unavailable. Try again shortly.",
    },
  });
  const okRes = () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const storage503 = (retryAfter?: string) =>
    new Response(storageUnavailableBody, {
      status: 503,
      headers: {
        "content-type": "application/json",
        ...(retryAfter !== undefined ? { "retry-after": retryAfter } : {}),
      },
    });

  function makeClock(start = 1_700_000_000_000) {
    let t = start;
    const waits: number[] = [];
    return {
      now: () => t,
      advance: (ms: number) => {
        t += ms;
      },
      elapsed: () => t - start,
      waits,
      wait: async (ms: number) => {
        waits.push(ms);
        t += ms;
      },
    };
  }

  it("passes immediately on a single 200 and emits no recovery note", async () => {
    const clock = makeClock();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(okRes());
    await requireBusOn(SIGNED_A, {
      fetch: fetchMock,
      now: clock.now,
      wait: clock.wait,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(clock.waits).toEqual([]);
    expect(takeFileNotes()).toEqual([]);
  });

  it("retries transient 503 storage_unavailable with Retry-After: 5, passes on 200, and records a redacted note", async () => {
    const clock = makeClock();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(storage503("5"))
      .mockResolvedValueOnce(okRes());
    await requireBusOn(SIGNED_A, {
      fetch: fetchMock,
      now: clock.now,
      wait: clock.wait,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(clock.waits).toEqual([5_000]);
    const notes = takeFileNotes();
    expect(notes).toHaveLength(1);
    const n = notes[0] ?? "";
    expect(n).toContain("rl-busa");
    expect(n).toContain("1 retry");
    expect(n).toContain("storage_unavailable");
    expect(n).not.toContain(SIGNED_A.side.installId);
    expect(n).not.toContain("open-artifacts-staging.app");
    expect(n).not.toContain(SIGNED_A.pat);
    expect(n).not.toContain(SIGNED_A.cookie);
  });

  it("honours valid IMF-fixdate Retry-After and applies minimum wait floor on Retry-After: 0", async () => {
    const start = Date.UTC(2026, 11, 29, 14, 33, 0);
    const clock = makeClock(start);
    const targetDate = new Date(start + 4_000).toUTCString();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(storage503(targetDate))
      .mockResolvedValueOnce(storage503("0"))
      .mockResolvedValueOnce(okRes());
    await requireBusOn(SIGNED_A, {
      fetch: fetchMock,
      now: clock.now,
      wait: clock.wait,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(clock.waits).toEqual([4_000, BUS_PING_MIN_WAIT_MS]);
    const notes = takeFileNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("2 retries");
  });

  it("honours the 20 s deadline on persistent 503 storage_unavailable without sleeping past it or retrying at/after 20 s", async () => {
    const clock = makeClock();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => storage503("5"));
    const err = await requireBusOn(SIGNED_A, {
      fetch: fetchMock,
      now: clock.now,
      wait: clock.wait,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ProbeFail);
    expect((err as Error).message).toMatch(/rl-busa bus ping answered 503/);
    // t=0 (try 1) -> wait 5s -> t=5 (try 2) -> wait 5s -> t=10 (try 3) -> wait 5s -> t=15 (try 4) -> 5s >= 5s remaining -> stop!
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(clock.waits).toEqual([5_000, 5_000, 5_000]);
    expect(clock.elapsed()).toBeLessThan(BUS_PING_DEADLINE_MS);
    expect(takeFileNotes()).toEqual([]);
  });

  it("stops without sending a retry if clock reaches the deadline during wait", async () => {
    const clock = makeClock();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(storage503("5"));
    const err = await requireBusOn(SIGNED_A, {
      fetch: fetchMock,
      now: clock.now,
      wait: async () => {
        clock.advance(BUS_PING_DEADLINE_MS);
      },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ProbeFail);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a late 200 arriving past the 20 s deadline with ProbeFail", async () => {
    const clock = makeClock();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(storage503("5"))
      .mockImplementationOnce(async () => {
        clock.advance(16_000); // 5s wait + 16s in-flight = 21s > 20s deadline
        return okRes();
      });
    const err = await requireBusOn(SIGNED_A, {
      fetch: fetchMock,
      now: clock.now,
      wait: clock.wait,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ProbeFail);
    expect((err as Error).message).toMatch(/200 after 20 s deadline/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(takeFileNotes()).toEqual([]);
  });

  it("bounds both fetch and body read to Math.min(perTryMs, remainingMs) via AbortSignal.timeout", async () => {
    const clock = makeClock();
    const timeouts: number[] = [];
    const controllers: AbortController[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      timeouts.push(ms);
      const ac = new AbortController();
      controllers.push(ac);
      return ac.signal;
    });

    // 1. Clamping check: attempt 1 gets 10_000, attempt 2 (after 15s) gets 5_000.
    const clampFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(storage503("15"))
      .mockResolvedValueOnce(okRes());
    await requireBusOn(SIGNED_A, {
      fetch: clampFetch,
      now: clock.now,
      wait: clock.wait,
    });
    expect(timeouts).toEqual([BUS_PING_PER_TRY_MS, 5_000]);

    // 2. Stalled fetch aborts cleanly with ProbeFail.
    timeouts.length = 0;
    controllers.length = 0;
    const stalledFetch = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          const sig = init?.signal;
          expect(sig).toBe(controllers[0]?.signal);
          sig?.addEventListener("abort", () =>
            reject(new DOMException("Timed out", "TimeoutError")),
          );
          controllers[0]?.abort(new DOMException("Timed out", "TimeoutError"));
        }),
    );
    await expect(
      requireBusOn(SIGNED_A, {
        fetch: stalledFetch,
        now: clock.now,
        wait: clock.wait,
      }),
    ).rejects.toThrow(ProbeFail);

    // 3. Stalled body read aborts cleanly with ProbeFail (headers arrived, body hangs).
    timeouts.length = 0;
    controllers.length = 0;
    const stalledBodyFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => {
        const res = new Response(null, { status: 200 });
        vi.spyOn(res, "text").mockImplementation(
          () =>
            new Promise(() => {
              queueMicrotask(() =>
                controllers[0]?.abort(
                  new DOMException("Body timed out", "TimeoutError"),
                ),
              );
            }),
        );
        return res;
      });
    await expect(
      requireBusOn(SIGNED_A, {
        fetch: stalledBodyFetch,
        now: clock.now,
        wait: clock.wait,
      }),
    ).rejects.toThrow(ProbeFail);
  });

  it.each<[string, () => Response, RegExp]>([
    [
      "404 bus off",
      () => new Response("not found", { status: 404 }),
      /^rl-busa's bus is off \(404\): STAGING_BUS_SLUGS must list it and it must have been rendered since$/,
    ],
    [
      "401 unauthorized",
      () => new Response("unauthorized", { status: 401 }),
      /^rl-busa bus ping answered 401$/,
    ],
    [
      "500 internal",
      () => new Response("boom", { status: 500 }),
      /^rl-busa bus ping answered 500$/,
    ],
    [
      "502 bad gateway",
      () => new Response("bad gateway", { status: 502 }),
      /^rl-busa bus ping answered 502$/,
    ],
    [
      "503 plain text",
      () =>
        new Response("This workspace is paused", {
          status: 503,
          headers: { "retry-after": "5" },
        }),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 malformed JSON",
      () =>
        new Response("{not-json", {
          status: 503,
          headers: { "retry-after": "5" },
        }),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 wrong error code (internal)",
      () =>
        new Response(JSON.stringify({ error: { code: "internal" } }), {
          status: 503,
          headers: { "retry-after": "5" },
        }),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 wrong error code (mode_lag)",
      () =>
        new Response(JSON.stringify({ error: { code: "mode_lag" } }), {
          status: 503,
          headers: { "retry-after": "5" },
        }),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 storage_unavailable missing Retry-After",
      () => storage503(undefined),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 storage_unavailable empty Retry-After",
      () => storage503(""),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 storage_unavailable negative Retry-After",
      () => storage503("-5"),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 storage_unavailable fractional Retry-After",
      () => storage503("1.5"),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 storage_unavailable garbage Retry-After",
      () => storage503("not-a-date"),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 storage_unavailable impossible calendar date Retry-After (Sat 31 Feb)",
      () => storage503("Sat, 31 Feb 2026 15:00:05 GMT"),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 storage_unavailable impossible calendar date Retry-After (Tue 31 Feb)",
      () => storage503("Tue, 31 Feb 2026 15:00:05 GMT"),
      /^rl-busa bus ping answered 503$/,
    ],
    [
      "503 storage_unavailable wrong weekday Retry-After (Mon 29 Dec 2026 is Tue)",
      () => storage503("Mon, 29 Dec 2026 15:00:05 GMT"),
      /^rl-busa bus ping answered 503$/,
    ],
  ])("performs zero retries on %s", async (_, makeRes, re) => {
    const clock = makeClock(Date.UTC(2026, 11, 29, 15, 0, 0));
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeRes())
      .mockResolvedValueOnce(okRes());
    const err = await requireBusOn(SIGNED_A, {
      fetch: fetchMock,
      now: clock.now,
      wait: clock.wait,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ProbeFail);
    expect((err as Error).message).toMatch(re);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(clock.waits).toEqual([]);
    expect(takeFileNotes()).toEqual([]);
  });
});
