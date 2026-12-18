import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as shared from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import { pinnedContract } from "../../../packages/provision/contract/read.ts";
import {
  SUITE_KEYED_LIMIT,
  T19_HOOK_GAP_MS,
} from "../src/hook-ledger-compat.ts";
import { KEY_TABLE, WAIT_BUDGET_MS } from "../src/rl-anon.ts";

// Exercise the T19 sender without loading the MCP client, installing a
// dispatcher, reading target secrets or reserving real ledger slots.
vi.mock("../../../apps/dashboard/e2e/real/mcp-client.ts", () => ({}));
vi.mock("../../../apps/dashboard/e2e/staging/targets.ts", () => ({
  FETCH_MS: 30_000,
  rlA: () => ({ app: "https://rl-a.invalid" }),
  hookKey: () => "fake-key",
}));
vi.mock("../../../apps/dashboard/e2e/staging/dispatcher.ts", () => ({}));
vi.mock("../../../apps/dashboard/e2e/staging/hook-pace.ts", () => ({
  paceT19Hook: async () => {},
}));

// credentials' link cases compare rl-b's whole member list (and the member
// user's shares and artifacts) before and after. The plan (#1730) runs T19 and
// surfaces beside it, so neither may read or write that state: T19 stays on
// rl-a, and surfaces' org-level read cases judge a status, never a list body.
const root = join(import.meta.dirname, "../../..");
// Allows only the error code public v0.197.0 added to the GET branch (its comment
// and r.code === "members_only"). Any other "members" is a list-body read.
const BODY_READ = /JSON\.parse|\.body\b|members(?!_only\b)/;
const read = (f: string) => readFileSync(join(root, f), "utf8");

describe("T19 targets only rl-a", () => {
  const files = [
    "apps/dashboard/playwright.staging.config.ts",
    "apps/dashboard/e2e/staging/targets.ts",
    "apps/dashboard/e2e/staging/gate.ts",
    "apps/dashboard/e2e/staging/hook-pace.ts",
  ];

  it("its config and targets name rl-a (and leo, anonymously), never rl-b", () => {
    const targets = read("apps/dashboard/e2e/staging/targets.ts");
    expect(targets).toMatch(/a\.name !== "rl-a"/);
    // Only REDLINE_TARGETS.a is read: no `.b` and no RL_B secret file.
    expect(targets).not.toMatch(/\bt\.b\b|raw\(\)\.b\b|REDLINE_RL_B|rl-b/i);
    for (const f of files)
      expect(read(f), f).not.toMatch(/rl-b|RL_B_|REDLINE_RL_B/i);
  });

  it("no T19 spec reaches rl-b or its members", () => {
    for (const dir of ["rl-a", "leo"])
      for (const f of readdirSync(
        join(root, "apps/dashboard/e2e/staging", dir),
      )) {
        const t = read(`apps/dashboard/e2e/staging/${dir}/${f}`);
        expect(t, `${dir}/${f}`).not.toMatch(/rl-b|RL_B_|REDLINE_RL_B/i);
      }
  });
});

describe("surfaces' org-level read cases check a status, never a list body", () => {
  it("the case builder hands every org read to the public probe and parses no body itself", () => {
    const s = read("tests/redline/src/surfaces.ts");
    const block = s.slice(
      s.indexOf("for (const s of ORG_SURFACES)"),
      s.indexOf("for (const s of SPACE_SURFACES)"),
    );
    expect(block.length).toBeGreaterThan(500);
    expect(block).toMatch(/s\.probe\(/);
    expect(block).not.toMatch(
      /JSON\.parse|\.json\(\)|\.text\(\)|readBody|getJson|toEqual/,
    );
  });

  it("the public probe's GET branch classifies by status and error code only", () => {
    const p = read("apps/server/test/authz/surfaces.ts");
    const start = p.indexOf("function orgProbe(");
    const get = p.slice(
      p.indexOf('if (method === "GET")', start),
      p.indexOf("if (!w) throw", start),
    );
    expect(get).toMatch(/classify\(route, r,/);
    expect(get).toMatch(/status\(\.\.\.okStatus\)/);
    expect(get).not.toMatch(BODY_READ);
  });

  it("the body-read guard still matches member reads, not the members_only code", () => {
    expect(BODY_READ.test("r.members")).toBe(true);
    expect(BODY_READ.test("body.members")).toBe(true);
    expect(BODY_READ.test('r.code === "members_only"')).toBe(false);
  });

  it("no live file compares a whole member list (credentials' link cases were deleted, cloud #264 step 2)", () => {
    const c = read("tests/redline/live/credentials.test.ts");
    expect(c).not.toMatch(/const memberList = async/);
    expect(c).not.toContain("withLock(");
    // No live file or surfaces helper compares rl-b's whole member list.
    for (const f of [
      "live/credentials.test.ts",
      "live/surfaces.test.ts",
      "live/edge.test.ts",
      "live/signin.test.ts",
      "src/surfaces.ts",
    ]) {
      const t = read(`tests/redline/${f}`);
      expect(t, f).not.toMatch(
        /memberList|"\/api\/v1\/members"\)[\s\S]{0,80}toEqual/,
      );
    }
  });
});

// #1730: T19 runs in its own job, beside the red-line suite. These pin what it
// writes on rl-a and what it shares with the suite's cases (the evidence is in
// the header of .github/workflows/redline-staging.yml). A change that breaks one
// of them has to re-answer "can T19 beside the suite change a verdict?".
describe("T19 beside the suite: what it writes on rl-a, what it shares", () => {
  const dir = "apps/dashboard/e2e/staging";
  const t19Files = (): string[] => {
    const out: string[] = [];
    for (const d of ["", "rl-a", "leo"])
      for (const f of readdirSync(join(root, dir, d)))
        if (f.endsWith(".ts")) out.push(join(dir, d, f));
    return out;
  };
  // Check the outgoing headers, independent of how the sender passes its
  // timeout. A run tag only counts if the hook key verifies too.
  const expectTaggedSender = async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal("fetch", send);
    vi.stubEnv("T19_RUN", undefined);
    try {
      const fx = await import(
        "../../../apps/dashboard/e2e/staging/rl-a/fixtures.ts"
      );
      const { session, oauthClient, codeCapsReset, otpLatest, peoplePurge } =
        shared.TEST_HOOKS;
      const paths = [session, oauthClient, codeCapsReset];
      for (const path of paths) await fx.hook(path);
      await fx.hookRes(otpLatest);
      const expected = [...paths, otpLatest, peoplePurge];
      expect(fx.RUN).toMatch(/^[a-f0-9]{6}$/);
      const tag = `t19-${fx.RUN}`;
      expect(tag).toMatch(shared.TEST_RUN_TAG);
      const input = { prefix: `${tag}-`, before: 1, limit: 1 };
      const teardown = read(`${dir}/rl-a/purge.teardown.ts`);
      if ("purgeHook" in fx && typeof fx.purgeHook === "function") {
        // Public #5074 uses this callback for both cleanup and progress reads.
        expect(teardown).toContain("drainPeople(RUN, purgeHook,");
        expect(read(`${dir}/rl-a/sweep.spec.ts`)).toContain(
          "drainPeople(null, purgeHook,",
        );
        await fx.purgeHook(input, 1000);
        await fx.purgeHook({ ...input, limit: 0 }, 500);
        expected.push(peoplePurge);
      } else {
        expect(teardown).toMatch(
          /hook(?:<[^>]+>)?\(\s*TEST_HOOKS\.peoplePurge,/,
        );
        await fx.hook(peoplePurge, input);
      }
      expect(send.mock.calls.map(([url]) => url)).toEqual(
        expected.map((path) => `https://rl-a.invalid${path}`),
      );
      for (const [, init] of send.mock.calls) {
        expect(init?.method).toBe("POST");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer fake-key");
        expect(headers.get(shared.TEST_RUN_HEADER)).toBe(tag);
      }
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  };

  it("calls five hooks only: session, oauthClient (the p5-oauth member's grant, #2285), codeCapsReset (its own IP's caps), otpLatest and peoplePurge (t19- people only, #2680)", () => {
    const used = new Set<string>();
    for (const f of t19Files())
      for (const m of read(f).matchAll(/TEST_HOOKS\.(\w+)/g))
        used.add(m[1] as string);
    // oauthClient signs in only the fixed member p5-oauth@TEST_DOMAIN and mints a
    // new OAuth client per call (no shared tok: bucket); the suite uses that
    // member only as a credential, never reading its artifacts or comments.
    // peoplePurge (public v0.199.3, #2680) erases only t19- people under
    // TEST_DOMAIN; the suite's people are redline-*, so it can't touch them.
    expect([...used].sort()).toEqual([
      "codeCapsReset",
      "oauthClient",
      "otpLatest",
      "peoplePurge",
      "session",
    ]);
  });

  it("the people purge matches t19- addresses only, enforced in its SQL", () => {
    const hooks = read("apps/server/src/test-hooks/index.ts");
    expect(hooks).toMatch(/substr\(email, 1, 4\) = 't19-'/);
  });

  it("the hook limit is per install and caller IP, with the anonymous fallback", () => {
    const { data, legacy } = pinnedContract();
    const { prefix, ...rule } = data.rateLimits.testHook;
    expect(rule).toEqual({
      binding: "RL_HOOKS",
      fallback: "RL_ANON",
      scope: "install-ip",
      routes: ["ALL /__test/*"],
    });
    expect(KEY_TABLE[prefix]).toMatchObject({
      scope: rule.scope,
      paced: false,
    });
    if (legacy) {
      // Only v0.530.0 lacks the shared registry. Check its inline key
      // against the frozen prefix until the first contract pin lands.
      const hooks = read("apps/server/src/test-hooks/index.ts");
      const inlineKey = prefix + "${authConfig(env).installKey}:${ip}";
      expect(hooks).toContain(`const key = \`${inlineKey}\`;`);
      expect(hooks).toMatch(
        /const limiter = keyed \? \(env\.RL_HOOKS \?\? anon\) : anon;\s*if \(!\(await limiter\.limit\(\{ key \}\)\)\.success\)/,
      );
    } else {
      // In v1 the server uses the shared registry. Its test-hooks.test.ts
      // exercises both limiters with valid, wrong and missing credentials.
      expect(shared).toHaveProperty("RATE_PREFIX.testHook", prefix);
      expect(shared).toHaveProperty("RATE_LIMITS.testHook", rule);
    }
  });

  it("the caps reset deletes only the caller's IP's rows", () => {
    const hooks = read("apps/server/src/test-hooks/index.ts");
    expect(hooks).toMatch(/const ik = await ipKey\(env, ip\);/);
    expect(hooks).toMatch(/code:ip:\$\{ik\}`, `code:fail:\$\{ik\}`/);
    expect(hooks).toMatch(/resetCodeCaps\(env, ip\)/);
    // The IP is the caller's: cf-connecting-ip, never a body field.
    expect(hooks).toMatch(/c\.req\.header\("cf-connecting-ip"\)/);
  });

  it("every known rate-limit bucket is isolated between T19 and the suite", () => {
    // Isolation is by scope. Prefix spelling does not identify a bucket.
    const isolation = {
      ip: "separate runner IPs",
      "install-ip": "separate runner IPs on rl-a",
      user: "T19 uses its own users",
      client: "OAuth clients are per case",
      "device-code": "per device grant",
      machine: "T19 does not enroll red-line machines",
      artifact: "separate artifacts",
      install: "only the admin broker check, which T19 never calls",
      "install-github-installation":
        "only webhooks, which neither runner sends",
    };
    for (const [prefix, row] of Object.entries(KEY_TABLE))
      expect(isolation[row.scope], prefix).toBeTruthy();
    const shared = Object.values(pinnedContract().data.rateLimits)
      .filter(
        ({ scope }) =>
          scope === "install" || scope === "install-github-installation",
      )
      .flatMap((rate) => rate.routes)
      .sort();
    expect(shared).toEqual([
      "POST /api/v1/admin/broker-check",
      "POST /webhooks/github",
    ]);
    for (const file of t19Files()) {
      expect(read(file), file).not.toMatch(
        /\/admin\/broker-check|\/webhooks\/github/,
      );
    }
  });

  it("T19's people and spaces are its own: t19-<run>-<tag> users and test-t19-* spaces; the suite makes none", () => {
    const fx = read(`${dir}/rl-a/fixtures.ts`);
    expect(fx).toMatch(
      /export const email = \(tag: string\) => `t19-\$\{RUN\}-\$\{tag\}@/,
    );
    expect(fx).toMatch(/id: "test-t19-eng"/);
    expect(fx).toMatch(/id: "test-t19-exec"/);
    // No T19 spec writes through a name outside that prefix on rl-a.
    for (const f of t19Files().filter((f) => f.includes("/rl-a/")))
      expect(read(f), f).not.toMatch(/redline-[a-z]+@|`redline-|"redline-/);
    // And the suite never uses a t19- identity (its own seal files aside).
    for (const d of ["src", "live"])
      for (const f of readdirSync(join(root, "tests/redline", d))) {
        if (!f.endsWith(".ts") || f === "t19-seal.ts") continue;
        expect(read(`tests/redline/${d}/${f}`), `${d}/${f}`).not.toMatch(
          /t19-\$\{|["'`]t19-[a-z0-9-]*@/,
        );
      }
  });

  it("the suite's whole member-list reads: surfaces' memberId, which .finds its own address on whichever side it is given (rl-a too)", () => {
    const hits: string[] = [];
    for (const d of ["src", "live"])
      for (const f of readdirSync(join(root, "tests/redline", d))) {
        if (!f.endsWith(".ts")) continue;
        const t = read(`tests/redline/${d}/${f}`);
        if (/["'`]\/api\/v1\/members["'`]/.test(t)) hits.push(`${d}/${f}`);
      }
    // credentials' whole-list compare on rl-b left with its link cases
    // (cloud #264 step 2).
    expect(hits.sort()).toEqual(["src/surfaces.ts"]);
    // surfaces reads the whole list of the side it is given (rl-a included),
    // but only to find its own redline-<who>@ address: members T19 adds
    // (t19-<run>-*) can't change what it finds.
    const sf = read("tests/redline/src/surfaces.ts");
    expect(sf).toMatch(
      /const email = `redline-\$\{who\}@\$\{t\.testDomain\}`;/,
    );
    expect(sf).toMatch(/api\(t, pat, "GET", "\/api\/v1\/members"\)/);
    expect(sf).toMatch(/members\.find\(\(x\) => x\.email === email\)/);
    // And it uses nothing of the list but that one row's id.
    expect(sf).not.toMatch(/members\.(length|map|filter|every|some)\b/);
  });

  it("the hook audit log: T19's rows can't push a red-line case's row out of the newest 200", async () => {
    const limit = Number(
      /TEST_AUDIT_LIMIT = (\d+)/.exec(
        read("packages/shared/src/hosted/test-hooks.ts"),
      )?.[1],
    );
    expect(limit).toBe(200);
    // The read is newest first and capped, for the caller's own unique user.
    expect(read("apps/server/src/test-hooks/index.ts")).toMatch(
      /order by at desc, id desc limit \?2/,
    );
    // Before public #3200, T19 paced every hook call to one per HOOK_GAP_MS
    // (hook-pace.ts): in the longest window a case can wait (the wait budget)
    // it adds at most this many rows. From #3200 T19 has no spread, but tags
    // every hook call (x-oa-test-run), and the suite's untagged read leaves
    // tagged rows out (the next case pins how), so T19 adds none. The suite's
    // own rl-a calls are capped at SUITE_KEYED_LIMIT a minute
    // (src/hook-ledger-compat.ts).
    // TODO(public #3200): drop the HOOK_GAP_MS branch with the compat module.
    const windowS = (WAIT_BUDGET_MS + 60_000) / 1000;
    if (T19_HOOK_GAP_MS !== undefined)
      expect(T19_HOOK_GAP_MS).toBeGreaterThanOrEqual(2400);
    else await expectTaggedSender();
    const t19Rows =
      T19_HOOK_GAP_MS !== undefined
        ? Math.ceil((windowS * 1000) / T19_HOOK_GAP_MS) + 1
        : 0;
    const suiteRows = Math.ceil(windowS / 60) * SUITE_KEYED_LIMIT;
    expect(
      t19Rows + suiteRows,
      `T19 (${t19Rows}) and the suite (${suiteRows}) can write more hook audit rows in a case's window than the newest ${limit} a case reads`,
    ).toBeLessThan(limit);
  });

  // From public #3200: T19's hook rows carry its run tag, and the suite's
  // audit read (no `run`) returns only untagged rows. Before #3200 there is no
  // tag and the spread above bounds T19's rows instead.
  it.runIf(T19_HOOK_GAP_MS === undefined)(
    "the hook audit log: T19 tags every hook call, and the suite's read leaves tagged rows out",
    async () => {
      const shared = read("packages/shared/src/hosted/test-hooks.ts");
      expect(shared).toMatch(/export const TEST_RUN_HEADER = "x-oa-test-run";/);
      expect(shared).toMatch(
        /export const TEST_RUN_TAG = \/\^\[A-Za-z0-9_-\]\{1,40\}\$\/;/,
      );
      // The server: a tag only from a call whose key verified, stored in the
      // row's detail, and the read filters on it (null: untagged rows only).
      const hooks = read("apps/server/src/test-hooks/index.ts");
      expect(hooks).toContain(
        'const tag = c.req.header(TEST_RUN_HEADER) ?? "";',
      );
      expect(hooks).toMatch(
        /const run = keyed && TEST_RUN_TAG\.test\(tag\) \? tag : undefined;/,
      );
      expect(hooks).toContain(
        "auditRow(e, h, from, outcome, run ? { ...o, run } : o)",
      );
      expect(hooks).toMatch(
        /if \(o\.run !== undefined\) detail\.run = o\.run;/,
      );
      expect(hooks).toMatch(/and json_extract\(detail, '\$\.run'\) is \?3/);
      expect(hooks).toMatch(/input\.data\.run \?\? null/);
      // T19: its one hook sender sets the tag; RUN is 6 hex (so t19-<RUN>
      // fits TEST_RUN_TAG); every hook it calls goes through that sender.
      await expectTaggedSender();
      const fx = read(`${dir}/rl-a/fixtures.ts`);
      expect(fx).toMatch(
        /process\.env\.T19_RUN \?\?= randomBytes\(3\)\.toString\("hex"\);/,
      );
      expect(read("apps/dashboard/playwright.staging.config.ts")).toMatch(
        /process\.env\.T19_RUN \?\?= randomBytes\(3\)\.toString\("hex"\);/,
      );
      for (const f of t19Files()) {
        const t = read(f);
        // A hook name is only ever handed to hook()/hookRes() (fixtures.ts).
        for (const m of t.matchAll(/(\w+)(?:<[^>]*>)?\(\s*TEST_HOOKS\.\w+/g))
          expect(["hook", "hookRes"], `${f}: ${m[0]}`).toContain(m[1]);
        // No T19 file but fixtures.ts sends a request to a /__test/ path.
        if (!f.endsWith("rl-a/fixtures.ts"))
          expect(t, f).not.toMatch(/fetch\([^)]*__test/);
      }
      // The suite reads untagged rows only (no `run`) and never tags its own.
      for (const f of ["src/audit.ts", "src/capture.ts"])
        expect(read(`tests/redline/${f}`), f).toMatch(
          /call\(t, AUDIT_HOOK, \{ since \}\)/,
        );
      for (const d of ["src", "live"])
        for (const f of readdirSync(join(root, "tests/redline", d)))
          if (f.endsWith(".ts"))
            expect(read(`tests/redline/${d}/${f}`), `${d}/${f}`).not.toMatch(
              /x-oa-test-run|TEST_RUN_HEADER/,
            );
    },
  );

  it("T19's own hook budget is its runner's: the ledger is per runner (tmpdir), so the suite's ledger never counts T19's calls (the two runners' IPs differing is an assumption: the guard's wrong-key case no longer relies on it)", () => {
    const ledger = read(`${dir}/hook-ledger.ts`);
    expect(ledger).toMatch(/import \{ tmpdir \} from "node:os"/);
    expect(ledger).toMatch(/root: string = tmpdir\(\)/);
    // And rl-a's bucket is the server's, per IP: another runner is another
    // bucket only if its IP differs (assumed, not verified here).
    // Before public #3200 its setup waits the suite's calls out of the window;
    // from #3200 it checks there is room in it. TODO(public #3200): keep the second.
    expect(read(`${dir}/rl-a/guard.setup.ts`)).toMatch(
      /clearT19HookWindow|hookWindowCount\(rlA\(\)\.app\)\)\.toBeLessThan\(HOOK_LIMIT\)/,
    );
  });
});
