import { spawnSync } from "node:child_process";
import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  ADMIN_EMAIL,
  APP_HOST,
  COOKIE,
  type Deps,
  EMAIL,
  HELP,
  MCP_BASE,
  MCP_URL,
  main,
  parseArgs,
  parseMintLog,
  parseRevokeLog,
  SEAL_INFO,
  SESSION_MAX_AGE_MS,
  storageState,
  WORKFLOW,
  writeMcpConfig,
} from "./staging-test-member.ts";

// The agent's side of the rl-agents member sign-in, and the workflow that
// takes its credentials. gh and fetch are mocked; nothing leaves the machine.

const root = join(import.meta.dirname, "../..");
const wfText = readFileSync(join(root, ".github/workflows", WORKFLOW), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: untyped workflow YAML
const w: any = parse(wfText);
const job = w.jobs.creds;
const step = job.steps[0];
const run = step.run as string;

describe("staging-test-member.yml", () => {
  it("is dispatch only, in the redline-staging Environment, with id-token on the job only", () => {
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(w.on.workflow_dispatch.inputs)).toEqual([
      "recipient_key",
      "revoke",
      "upgrade_tag",
    ]);
    // The credentials job runs only without upgrade_tag (cloud #264).
    expect(job.if).toBe("inputs.upgrade_tag == ''");
    expect(w.permissions).toEqual({ contents: "read" });
    expect(job.environment).toBe("redline-staging");
    expect(job.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(job.steps).toHaveLength(1);
  });

  it("reads no secret, checks out nothing, and takes inputs through env only", () => {
    expect(wfText).not.toMatch(/\$\{\{\s*secrets\./);
    expect(wfText).not.toContain("actions/checkout");
    expect(run).not.toContain("${{");
    expect(step.env.RECIPIENT_KEY).toBe("${{ inputs.recipient_key }}");
    expect(step.env.REVOKE).toBe("${{ inputs.revoke }}");
  });

  it("targets the staging API, rl-agents and its app host only", () => {
    expect(step.env.AUDIENCE).toBe("https://api.open-artifacts-staging.app");
    expect(step.env.SLUG).toBe("rl-agents");
    expect(step.env.APP_HOST).toBe(APP_HOST);
  });

  it("calls exactly R2, R3, R26 and R15, the JWT on stdin", () => {
    const calls = [...run.matchAll(/\bapi (GET|POST) "([^"]+)"/g)].map(
      (m) => `${m[1]} ${m[2]}`,
    );
    expect(calls).toEqual([
      "GET /v1/installs?q=$SLUG",
      "GET /v1/installs/$id",
      "POST /v1/installs/$id/redline-creds",
      "GET /v1/jobs/$job?wait=10000",
    ]);
    expect(run.match(/curl -fsS -K -/g)).toHaveLength(2);
    expect(run).not.toMatch(/Authorization: Bearer \$jwt/);
  });

  it("prints only the job id, the app host, the sealed value or the revoke line", () => {
    const echoes = run
      .split("\n")
      .filter((l) => /^\s*echo /.test(l) && !l.includes("exit 1"));
    expect(echoes.map((l) => l.trim())).toEqual([
      'echo "test-member-job: $job"',
      'echo "test-member-revoked: $SLUG"',
      'echo "test-member-install-id: $id"',
      'echo "test-member-version: $version"',
      'echo "test-member-app-host: $host"',
      'echo "test-member-sealed: $sealed"',
    ]);
  });

  describe("the guards run before any network call", () => {
    let bin: string;
    beforeEach(() => {
      bin = mkdtempSync(join(tmpdir(), "oa-tm-wf-"));
      // A curl that records it was reached and fails.
      writeFileSync(
        join(bin, "curl"),
        `#!/bin/sh\ntouch "${bin}/reached"\nexit 99\n`,
      );
      chmodSync(join(bin, "curl"), 0o755);
    });
    afterEach(() => rmSync(bin, { recursive: true, force: true }));
    const sh = (env: Record<string, string>) =>
      spawnSync("bash", ["-c", run], {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://fake.invalid/?x=1",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fake-request-token",
          ...step.env,
          RECIPIENT_KEY: `${"A".repeat(42)}A`,
          REVOKE: "false",
          RUN_ID: "1",
          RUN_ATTEMPT: "1",
          ...env,
        },
        encoding: "utf8",
      });

    it("any ref but main fails", () => {
      for (const ref of [
        "refs/heads/feature",
        "refs/heads/main2",
        "refs/tags/v1",
        "refs/pull/1/merge",
        "",
      ]) {
        const r = sh({ REF: ref });
        expect(r.status, ref).toBe(1);
        expect(r.stdout, ref).toContain("dispatch staging-test-member on main");
        expect(existsSync(join(bin, "reached")), ref).toBe(false);
      }
    });

    it("a bad key on a mint, or a revoke that is not a boolean, fails", () => {
      for (const k of ["", "short", `${"A".repeat(42)}B`, "x y"]) {
        const r = sh({ REF: "refs/heads/main", RECIPIENT_KEY: k });
        expect(r.status, k).toBe(1);
        expect(r.stdout).toContain("recipient_key is not");
      }
      const r = sh({ REF: "refs/heads/main", REVOKE: "yes" });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("revoke is true or false");
      expect(existsSync(join(bin, "reached"))).toBe(false);
    });

    it("on main with a good key it goes on to the network (the guard is not always failing)", () => {
      const r = sh({ REF: "refs/heads/main" });
      expect(r.status).not.toBe(0);
      expect(existsSync(join(bin, "reached"))).toBe(true);
    });
  });
});

describe("parseArgs", () => {
  it("member by default; --role member|admin, --mcp, --revoke and --help, nothing else", () => {
    expect(parseArgs([])).toEqual({
      revoke: false,
      help: false,
      role: "member",
      mcp: false,
    });
    expect(parseArgs(["--revoke"])).toMatchObject({ revoke: true });
    expect(parseArgs(["--help"])).toMatchObject({ help: true });
    expect(parseArgs(["--role", "admin"])).toMatchObject({ role: "admin" });
    expect(parseArgs(["--role=admin"])).toMatchObject({ role: "admin" });
    expect(parseArgs(["--role", "member"])).toMatchObject({ role: "member" });
    expect(parseArgs(["--mcp", "--role", "admin"])).toMatchObject({
      role: "admin",
      mcp: true,
    });
    for (const a of [
      ["--role", "owner"],
      ["--role=owner"],
      ["--role", "Owner"],
      ["--role", "ADMIN"],
      ["--role", "viewer"],
      ["--role", ""],
      ["--role=", "admin"],
      ["--role"],
      ["--role", "admin", "--role", "member"],
      ["--revoke", "--mcp"],
      ["--mcp"],
      ["--mcp", "--role", "member"],
      ["--role=member", "--mcp"],
      ["--revoke", "--role", "member"],
      ["--slug", "rl-a"],
      ["extra"],
    ])
      expect(parseArgs(a), a.join(" ")).toBeInstanceOf(Error);
  });

  it("the help says a mint cuts off earlier credentials and MCP agents, how to revoke, and to delete the files", () => {
    expect(HELP).toContain("cuts off");
    expect(HELP).toContain("--revoke");
    expect(HELP).toContain("--role member|admin");
    expect(HELP).toContain("--role admin --mcp");
    expect(HELP).toContain("--git-dir ~/.dotfiles) is not detected");
    expect(HELP).toContain("disconnects an MCP agent");
    expect(HELP).toContain("is not cut off");
    expect(HELP).toContain("Delete the storage-state files and\nMCP configs");
    expect(HELP).not.toContain("—");
  });
});

describe("writeMcpConfig", () => {
  const repoTmp = () => mkdtempSync(join(root, "scripts/ops/.oa-tm-mcp-"));
  it("refuses a base inside this repo, writing nothing", () => {
    const inRepo = repoTmp();
    try {
      for (const base of [inRepo, join(inRepo, "a/b")]) {
        expect(() => writeMcpConfig({ x: 1 }, base, "m.json")).toThrow(
          /inside the git work tree/,
        );
      }
      expect(readdirSync(inRepo)).toEqual([]);
    } finally {
      rmSync(inRepo, { recursive: true, force: true });
    }
  });

  it("refuses a symlink outside that points into the repo", () => {
    const out = mkdtempSync(join(tmpdir(), "oa-tm-link-"));
    const inRepo = repoTmp();
    try {
      symlinkSync(inRepo, join(out, "link"));
      expect(() =>
        writeMcpConfig({ x: 1 }, join(out, "link", "rl"), "m.json"),
      ).toThrow(/inside the git work tree/);
      expect(readdirSync(inRepo)).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
      rmSync(inRepo, { recursive: true, force: true });
    }
  });

  it("refuses inside any work tree, a worktree's .git file included", () => {
    const out = mkdtempSync(join(tmpdir(), "oa-tm-wt-"));
    try {
      writeFileSync(join(out, ".git"), "gitdir: /elsewhere\n");
      expect(() =>
        writeMcpConfig({ x: 1 }, join(out, "deep"), "m.json"),
      ).toThrow(/inside the git work tree/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("never overwrites", () => {
    const out = mkdtempSync(join(tmpdir(), "oa-tm-ow-"));
    try {
      writeMcpConfig({ x: 1 }, join(out, "rl"), "m.json");
      expect(() => writeMcpConfig({ x: 2 }, join(out, "rl"), "m.json")).toThrow(
        /EEXIST/,
      );
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("the default base is under the home directory, outside this repo", () => {
    expect(MCP_BASE).toBe(join(homedir(), ".oa-redline", "rl-agents"));
    expect(MCP_BASE.startsWith(root)).toBe(false);
  });
});

const identity = {
  host: APP_HOST,
  installId: "izyonrguz25h",
  version: "0.519.0",
};
describe("logs", () => {
  const line = (s: string) => `creds\tTake\t2026-11-03T06:00:00Z ${s}\n`;
  it("a mint log needs the sealed value, the job and rl-agents' host", () => {
    const ok =
      line("test-member-job: 01JOB") +
      line("test-member-install-id: izyonrguz25h") +
      line("test-member-version: 0.519.0") +
      line(`test-member-app-host: ${APP_HOST}`) +
      line("test-member-sealed: oa-seal-v1.a.b.c");
    expect(parseMintLog(ok.replace("0.519.0", ""))).toBeNull();
    expect(parseMintLog(ok.replace("izyonrguz25h", ""))).toBeNull();
    expect(parseMintLog(ok.replace("rl-agents.", "rl-busa-g2."))).toBeNull();
    expect(parseMintLog(ok)).toEqual({
      ...identity,
      sealed: "oa-seal-v1.a.b.c",
      job: "01JOB",
    });
    expect(parseMintLog(ok.replace(APP_HOST, "evil.example"))).toBeNull();
    expect(
      parseMintLog(ok.replace(APP_HOST, `${APP_HOST}.evil.example`)),
    ).toBeNull();
    expect(parseMintLog("nothing here")).toBeNull();
  });
  // gh run view --log prints the step's script (in ANSI color) before its
  // output, so every marker first appears with a shell variable after it.
  const script = (s: string) => line(`\x1b[36;1m${s}\x1b[0m`);
  const echoed =
    script('echo "test-member-job: $job"') +
    script('if [ "$REVOKE" = "true" ]; then') +
    script('  echo "test-member-revoked: $SLUG"') +
    script("fi") +
    script('echo "test-member-app-host: $host"') +
    script('echo "test-member-sealed: $sealed"');
  it("a real mint log: the echoed script comes first, the output wins", () => {
    const log =
      echoed +
      line("test-member-job: 01M6KQ1W6RZNKFJT1JTJFB9RWK") +
      line("test-member-install-id: izyonrguz25h") +
      line("test-member-version: 0.519.0") +
      line(`test-member-app-host: ${APP_HOST}`) +
      line("test-member-sealed: oa-seal-v1.aGVsbG8.d29ybGQ.c2VhbGVk");
    expect(parseMintLog(log)).toEqual({
      ...identity,
      sealed: "oa-seal-v1.aGVsbG8.d29ybGQ.c2VhbGVk",
      job: "01M6KQ1W6RZNKFJT1JTJFB9RWK",
    });
    expect(parseMintLog(echoed)).toBeNull();
    // Two different real values for one marker: trust neither.
    expect(
      parseMintLog(log + line("test-member-app-host: evil.example")),
    ).toBeNull();
    expect(parseMintLog(log + line("test-member-job: 01OTHER"))).toBeNull();
  });
  it("a real revoke log: the echoed script comes first, the output wins", () => {
    const log =
      echoed +
      line("test-member-job: 01M6KQ1W6RZNKFJT1JTJFB9RWK") +
      line("test-member-revoked: rl-agents");
    expect(parseRevokeLog(log)).toBe(true);
    expect(parseRevokeLog(echoed)).toBe(false);
    expect(
      parseRevokeLog(echoed + line("test-member-revoked: rl-agents")),
    ).toBe(false);
  });
  it("a marker must start a word and its value must end at whitespace", () => {
    const jobAndHost =
      line("test-member-job: 01JOB") +
      line("test-member-install-id: izyonrguz25h") +
      line("test-member-version: 0.519.0") +
      line(`test-member-app-host: ${APP_HOST}`);
    expect(
      parseMintLog(jobAndHost + line("xtest-member-sealed: oa-seal-v1.EVIL")),
    ).toBeNull();
    expect(
      parseRevokeLog(
        line("test-member-job: 01J") + line('test-member-revoked: rl-agents"'),
      ),
    ).toBe(false);
  });
  it("a CRLF log parses", () => {
    const crlf = (s: string) => line(s).replace("\n", "\r\n");
    expect(
      parseMintLog(
        crlf("test-member-job: 01JOB") +
          crlf("test-member-install-id: izyonrguz25h") +
          crlf("test-member-version: 0.519.0") +
          crlf(`test-member-app-host: ${APP_HOST}`) +
          crlf("test-member-sealed: oa-seal-v1.a.b.c"),
      ),
    ).toEqual({ ...identity, sealed: "oa-seal-v1.a.b.c", job: "01JOB" });
    expect(
      parseRevokeLog(
        crlf("test-member-job: 01JOB") + crlf("test-member-revoked: rl-agents"),
      ),
    ).toBe(true);
  });
  it("a revoke log names rl-agents and a job", () => {
    expect(
      parseRevokeLog(
        line("test-member-job: 01JOB") + line("test-member-revoked: rl-agents"),
      ),
    ).toBe(true);
    expect(parseRevokeLog(line("test-member-revoked: rl-agents"))).toBe(false);
    expect(
      parseRevokeLog(
        line("test-member-job: 01JOB") + line("test-member-revoked: rl-a"),
      ),
    ).toBe(false);
  });
});

it("the storage state holds one Secure, HttpOnly, Lax session cookie for rl-agents", () => {
  expect(storageState("fake-cookie", 1793600000000)).toEqual({
    cookies: [
      {
        name: COOKIE,
        value: "fake-cookie",
        domain: APP_HOST,
        path: "/",
        expires: 1793600000,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ],
    origins: [],
  });
});

/** R26's sealer, re-done with node:crypto for the test (see seal.ts). */
function sealTo(recipientX: string, plain: string): string {
  const eph = generateKeyPairSync("x25519");
  const epk = Buffer.from(
    eph.publicKey.export({ format: "jwk" }).x as string,
    "base64url",
  );
  const shared = diffieHellman({
    privateKey: eph.privateKey,
    publicKey: createPublicKey({
      key: { kty: "OKP", crv: "X25519", x: recipientX },
      format: "jwk",
    }),
  });
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      Buffer.concat([epk, Buffer.from(recipientX, "base64url")]),
      SEAL_INFO,
      32,
    ),
  );
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([
    c.update(plain, "utf8"),
    c.final(),
    c.getAuthTag(),
  ]);
  return ["oa-seal-v1", epk, iv, ct]
    .map((x) => (typeof x === "string" ? x : x.toString("base64url")))
    .join(".");
}

describe("main, with gh and fetch mocked", () => {
  const FAKE_PAT = "oa_pat_FAKE_NOT_A_REAL_TOKEN";
  const FAKE_HOOK = "fake-hook-key-not-real";
  const NOW = 1_793_600_000_000;
  let tmp: string;
  let home: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "oa-tm-main-"));
    home = mkdtempSync(join(tmpdir(), "oa-tm-home-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  function deps(o: { host?: string; revoke?: boolean; noPat?: boolean } = {}) {
    const lines: string[] = [];
    const ghCalls: string[][] = [];
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    let key = "";
    const gh = vi.fn(async (...a: string[]) => {
      ghCalls.push(a);
      if (a[0] === "api") {
        const f = a.find((x) => x.startsWith("inputs[recipient_key]="));
        key = f ? f.slice("inputs[recipient_key]=".length) : "";
        return "4242\n";
      }
      // An upgrade dispatched immediately afterwards is now the newest run.
      if (a[0] === "run" && a[1] === "list") return "4243\n";
      if (a[0] === "run" && a[1] === "watch") return "";
      if (a[0] === "run" && a[1] === "view") {
        expect(a[2]).toBe("4242");
        if (o.revoke)
          return "x test-member-job: 01JOB\nx test-member-revoked: rl-agents\n";
        const sealed = sealTo(
          key,
          JSON.stringify(
            o.noPat
              ? { hookKey: FAKE_HOOK }
              : { pat: FAKE_PAT, hookKey: FAKE_HOOK },
          ),
        );
        return `x test-member-job: 01JOB\nx test-member-install-id: izyonrguz25h\nx test-member-version: 0.519.0\nx test-member-app-host: ${o.host ?? APP_HOST}\nx test-member-sealed: ${sealed}\n`;
      }
      throw new Error(`unexpected gh ${a.join(" ")}`);
    });
    const fetchMock = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        fetchCalls.push({ url: String(url), init: init ?? {} });
        if (String(url).endsWith("/healthz"))
          return Response.json({ ...identity, ok: true, testHooks: true });
        if (init?.body === "{}")
          return Response.json(
            { error: { code: "not_found", details: { reason: "bad_input" } } },
            { status: 404 },
          );
        return new Response(JSON.stringify({ cookie: "fake-session-cookie" }), {
          status: 200,
        });
      },
    ) as unknown as typeof fetch;
    const d: Deps = {
      gh,
      fetch: fetchMock,
      now: () => NOW,
      tmp,
      mcpBase: join(home, ".oa-redline", "rl-agents"),
      log: (l) => lines.push(l),
    };
    return { d, lines, ghCalls, fetchCalls };
  }

  it("keeps the active generated host for probe, session, storage and MCP", async () => {
    const host = "rl-agents-g12.open-artifacts-staging.app";
    const { d, lines, fetchCalls } = deps({ host });
    expect(await main(["--role", "admin", "--mcp"], d)).toBe(0);
    expect(fetchCalls.every((c) => new URL(c.url).hostname === host)).toBe(
      true,
    );
    const out = JSON.parse(lines[0]);
    expect(
      JSON.parse(readFileSync(out.storageState, "utf8")).cookies[0].domain,
    ).toBe(host);
    expect(
      JSON.parse(readFileSync(out.mcpConfig, "utf8")).mcpServers["oa-rl-agents"]
        .url,
    ).toBe("https://" + host + "/mcp");
  });

  it("mints: dispatches on main with the public key, opens the seal, asks rl-agents for a member session, writes one 0600 file and prints only its path", async () => {
    const { d, lines, ghCalls, fetchCalls } = deps();
    expect(await main([], d)).toBe(0);
    const dispatch = ghCalls[0] as string[];
    expect(dispatch).toContain(
      `repos/open-artifacts-ai/open-artifacts-cloud/actions/workflows/${WORKFLOW}/dispatches`,
    );
    expect(dispatch).toContain("ref=main");
    expect(dispatch).toContain("inputs[revoke]=false");
    expect(fetchCalls).toHaveLength(3);
    expect(fetchCalls[0].init.headers).toBeUndefined();
    expect(fetchCalls[1].init.body).toBe("{}");
    expect(fetchCalls[2]?.url).toBe(`https://${APP_HOST}/__test/session`);
    expect(
      (fetchCalls[2]?.init.headers as Record<string, string> | undefined)
        ?.authorization,
    ).toBe(`Bearer ${FAKE_HOOK}`);
    expect(JSON.parse(String(fetchCalls[2]?.init.body))).toEqual({
      email: EMAIL,
      role: "member",
    });

    expect(lines).toHaveLength(1);
    const out = JSON.parse(lines[0] as string);
    expect(out).toEqual({
      storageState: expect.any(String),
      expiresAt: NOW + SESSION_MAX_AGE_MS,
      run: "4242",
    });
    expect(statSync(out.storageState).mode & 0o777).toBe(0o600);
    expect(statSync(join(out.storageState, "..")).mode & 0o777).toBe(0o700);
    const state = readFileSync(out.storageState, "utf8");
    expect(JSON.parse(state).cookies[0].value).toBe("fake-session-cookie");
    // Neither the PAT nor the hook key is printed or written anywhere.
    for (const secret of [FAKE_PAT, FAKE_HOOK]) {
      expect(lines.join("\n")).not.toContain(secret);
      expect(state).not.toContain(secret);
    }
    const written = readdirSync(tmp, { recursive: true }) as string[];
    expect(written.sort()).toEqual(
      [
        out.storageState.slice(tmp.length + 1).split("/")[0],
        out.storageState.slice(tmp.length + 1),
      ].sort(),
    );
  });

  it("a log naming another host: no fetch, no file", async () => {
    const { d, fetchCalls } = deps({ host: "evil.example" });
    await expect(main([], d)).rejects.toThrow(/no sealed credentials/);
    expect(fetchCalls).toHaveLength(0);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("a refused session hook: no file", async () => {
    const { d } = deps();
    const original = d.fetch;
    d.fetch = async (url, init) =>
      init?.body && init.body !== "{}"
        ? new Response("{}", { status: 404 })
        : original(url, init);
    await expect(main([], d)).rejects.toThrow(/HTTP 404/);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("--revoke dispatches revoke=true with no key, calls no install, writes nothing", async () => {
    const { d, lines, ghCalls, fetchCalls } = deps({ revoke: true });
    expect(await main(["--revoke"], d)).toBe(0);
    const dispatch = ghCalls[0] as string[];
    expect(dispatch).toContain("inputs[revoke]=true");
    expect(dispatch.some((a) => a.startsWith("inputs[recipient_key]="))).toBe(
      false,
    );
    expect(fetchCalls).toHaveLength(0);
    expect(readdirSync(tmp)).toEqual([]);
    expect(JSON.parse(lines[0] as string)).toEqual({
      revoked: "rl-agents",
      run: "4242",
    });
  });

  it("bad arguments: exit 2, the help, no dispatch", async () => {
    for (const a of [
      ["--role", "owner"],
      ["--role=superadmin"],
      ["--x"],
      ["--mcp"],
      ["--mcp", "--role", "member"],
    ]) {
      const { d, lines, ghCalls } = deps();
      expect(await main(a, d), a.join(" ")).toBe(2);
      expect(lines[0]).toContain("Usage:");
      expect(ghCalls).toHaveLength(0);
    }
  });

  it("--role admin asks rl-agents for an admin session as the admin address, not the member's", async () => {
    const { d, lines, fetchCalls } = deps();
    expect(await main(["--role", "admin"], d)).toBe(0);
    expect(JSON.parse(String(fetchCalls[2]?.init.body))).toEqual({
      email: ADMIN_EMAIL,
      role: "admin",
    });
    expect(ADMIN_EMAIL).not.toBe(EMAIL);
    const out = JSON.parse(lines[0] as string);
    expect(statSync(out.storageState).mode & 0o777).toBe(0o600);
    expect(out.mcpConfig).toBeUndefined();
    expect(existsSync(join(home, ".oa-redline"))).toBe(false);
  });

  it("--mcp writes the PAT to a 0600 config in a 0700 directory outside the repo; stdout and stderr never hold it", async () => {
    const { d, lines } = deps();
    const out$ = vi.spyOn(process.stdout, "write");
    const err$ = vi.spyOn(process.stderr, "write");
    const con = (["log", "error", "warn", "info", "debug"] as const).map((m) =>
      vi.spyOn(console, m),
    );
    try {
      expect(await main(["--mcp", "--role", "admin"], d)).toBe(0);
      const printed = [
        ...lines,
        ...out$.mock.calls.map((c) => String(c[0])),
        ...err$.mock.calls.map((c) => String(c[0])),
        ...con.flatMap((s) => s.mock.calls.map((c) => c.join(" "))),
      ].join("\n");
      expect(printed).not.toContain(FAKE_PAT);
      expect(printed).not.toContain(FAKE_HOOK);
    } finally {
      for (const s of [out$, err$, ...con]) s.mockRestore();
    }
    expect(lines).toHaveLength(1);
    const out = JSON.parse(lines[0] as string);
    expect(Object.keys(out).sort()).toEqual(
      ["expiresAt", "mcpConfig", "run", "storageState"].sort(),
    );
    const base = realpathSync(join(home, ".oa-redline", "rl-agents"));
    expect(dirname(out.mcpConfig)).toBe(base);
    expect(out.mcpConfig.startsWith(realpathSync(root))).toBe(false);
    expect(statSync(out.mcpConfig).mode & 0o777).toBe(0o600);
    expect(statSync(base).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(base)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(out.mcpConfig, "utf8"))).toEqual({
      mcpServers: {
        "oa-rl-agents": {
          type: "http",
          url: MCP_URL,
          headers: { Authorization: `Bearer ${FAKE_PAT}` },
        },
      },
    });
    expect(MCP_URL).toBe("https://rl-agents.open-artifacts-staging.app/mcp");
    // The storage state still holds neither secret.
    const state = readFileSync(out.storageState, "utf8");
    expect(state).not.toContain(FAKE_PAT);
    expect(state).not.toContain(FAKE_HOOK);
  });

  it("--mcp with a base inside the repo: refused before any dispatch, nothing written", async () => {
    const { d, ghCalls, fetchCalls } = deps();
    const inRepo = mkdtempSync(join(root, "scripts/ops/.oa-tm-mcp-"));
    try {
      d.mcpBase = join(inRepo, "rl-agents");
      await expect(main(["--mcp", "--role", "admin"], d)).rejects.toThrow(
        /inside the git work tree/,
      );
      expect(ghCalls).toHaveLength(0);
      expect(fetchCalls).toHaveLength(0);
      expect(readdirSync(inRepo)).toEqual([]);
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      rmSync(inRepo, { recursive: true, force: true });
    }
  });

  const ADMIN_MCP = ["--role", "admin", "--mcp"];
  const oaRedline = () => join(home, ".oa-redline");

  it("--mcp with ~/.oa-redline a dangling symlink: refused before any gh call", async () => {
    const { d, ghCalls, fetchCalls } = deps();
    symlinkSync(join(home, "nowhere"), oaRedline());
    await expect(main(ADMIN_MCP, d)).rejects.toThrow(/--mcp cannot use/);
    expect(ghCalls).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
    expect(existsSync(join(home, "nowhere"))).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("--mcp with ~/.oa-redline a regular file: refused before any gh call", async () => {
    const { d, ghCalls } = deps();
    writeFileSync(oaRedline(), "not a directory");
    await expect(main(ADMIN_MCP, d)).rejects.toThrow(/--mcp cannot use/);
    expect(ghCalls).toHaveLength(0);
    expect(readFileSync(oaRedline(), "utf8")).toBe("not a directory");
  });

  it("--mcp with the base a regular file: refused before any gh call", async () => {
    const { d, ghCalls } = deps();
    mkdirSync(oaRedline(), { mode: 0o700 });
    writeFileSync(d.mcpBase, "x");
    await expect(main(ADMIN_MCP, d)).rejects.toThrow(/--mcp cannot use/);
    expect(ghCalls).toHaveLength(0);
  });

  it("--mcp with the base already there as 0755: it ends up 0700", async () => {
    const { d, lines } = deps();
    mkdirSync(d.mcpBase, { recursive: true });
    chmodSync(d.mcpBase, 0o755);
    expect(await main(ADMIN_MCP, d)).toBe(0);
    expect(statSync(d.mcpBase).mode & 0o777).toBe(0o700);
    const out = JSON.parse(lines[0] as string);
    expect(statSync(out.mcpConfig).mode & 0o777).toBe(0o600);
  });

  it("a run id that is not a number: no watch, no fetch, no file", async () => {
    const { d, ghCalls, fetchCalls } = deps();
    const gh = d.gh;
    d.gh = async (...a: string[]) => (a[0] === "api" ? "../evil\n" : gh(...a));
    await expect(main(ADMIN_MCP, d)).rejects.toThrow(/not a number/);
    expect(ghCalls.some((a) => a[1] === "watch" || a[1] === "view")).toBe(
      false,
    );
    expect(fetchCalls).toHaveLength(0);
    expect(readdirSync(tmp)).toEqual([]);
    expect(readdirSync(d.mcpBase)).toEqual([]);
  });

  it("a config write that fails after the mint deletes the storage state and names no secret", async () => {
    const { d } = deps();
    mkdirSync(d.mcpBase, { recursive: true, mode: 0o700 });
    // The name this mint will use, already taken: the wx write fails.
    writeFileSync(join(d.mcpBase, `mcp-4242-${NOW}.json`), "taken");
    const err = await main(ADMIN_MCP, d).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/EEXIST.*storage state was deleted/);
    expect(err?.message).not.toContain(FAKE_PAT);
    expect(err?.message).not.toContain(FAKE_HOOK);
    expect(readdirSync(tmp)).toEqual([]);
    expect(readFileSync(join(d.mcpBase, `mcp-4242-${NOW}.json`), "utf8")).toBe(
      "taken",
    );
  });

  it("--mcp with no PAT in the seal: an error naming no secret, no file", async () => {
    const { d, fetchCalls } = deps({ noPat: true });
    await expect(main(["--mcp", "--role", "admin"], d)).rejects.toThrow(
      /^the sealed credentials have no PAT$/,
    );
    expect(fetchCalls).toHaveLength(0);
    expect(readdirSync(tmp)).toEqual([]);
    // The directory was set up before the mint; no config went in it.
    expect(readdirSync(d.mcpBase)).toEqual([]);
  });

  it("retries transient GitHub run-lookup 404s on gh run watch after dispatch", async () => {
    const { d, lines } = deps();
    const baseGh = d.gh;
    const waited: number[] = [];
    let watchAttempts = 0;
    d.wait = async (ms) => {
      waited.push(ms);
    };
    d.gh = async (...a: string[]) => {
      if (a[0] === "run" && a[1] === "watch") {
        watchAttempts++;
        if (watchAttempts <= 2) {
          throw new Error(
            "Command failed: gh run watch 4242 -R open-artifacts-ai/open-artifacts-cloud --exit-status\nfailed to get run: HTTP 404: Not Found (https://api.github.com/repos/open-artifacts-ai/open-artifacts-cloud/actions/runs/4242?exclude_pull_requests=true)\n",
          );
        }
      }
      return baseGh(...a);
    };

    expect(await main([], d)).toBe(0);
    expect(watchAttempts).toBe(3);
    expect(waited).toEqual([500, 1000]);
    expect(JSON.parse(lines[0] as string).run).toBe("4242");
  });
});

// Cloud #264: the upgrade mode. rl-agents follows staging's release; the
// staging release chain dispatches it with upgrade_tag once staging's deploy
// is done. One deadline of 30 s, one R5 that waits only for the 202, every
// problem a warning, and a 403 (the scope not live yet) a warning too.
describe("staging-test-member.yml upgrade mode (cloud #264)", () => {
  const up = w.jobs.upgrade;
  const ustep = up.steps[0];
  const urun = ustep.run as string;

  it("its own job, only with upgrade_tag, in the redline-staging Environment, bounded, in its own concurrency group", () => {
    expect(up.if).toBe("inputs.upgrade_tag != ''");
    expect(up.environment).toBe("redline-staging");
    expect(up.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(up["timeout-minutes"]).toBe(1);
    expect(up.steps).toHaveLength(1);
    expect(urun).not.toContain("${{");
    expect(urun).not.toMatch(/\b(sleep|while|until)\b/);
    expect(urun).toContain("?wait=20000");
    expect(urun).not.toContain("nonAdditive");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression
    expect(ustep.env.TAG).toBe("${{ inputs.upgrade_tag }}");
    expect(ustep.env.AUDIENCE).toBe("https://api.open-artifacts-staging.app");
    expect(ustep.env.SLUG).toBe("rl-agents");
    expect(ustep.env.APP_HOST).toBe(APP_HOST);
    expect(w.concurrency.group).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression
      "staging-test-member${{ inputs.upgrade_tag != '' && '-upgrade' || '' }}",
    );
    // Every token reaches curl on stdin, never argv.
    expect(urun).not.toMatch(/-H "Authorization/);
  });

  /**
   * The step's bash with a fake curl and a fake clock: `clock` is what each
   * `date +%s` reads in order (the last repeats), so a slow request is a
   * clock jump, never a wait.
   */
  function sandbox(o: {
    tag?: string;
    ref?: string;
    version?: string | null;
    activeJobId?: string | null;
    statuses?: Partial<Record<"r2" | "r3" | "r5", number>>;
    clock?: number[];
  }) {
    const d = mkdtempSync(join(tmpdir(), "oa-tm-up-"));
    const bin = join(d, "bin");
    mkdirSync(bin);
    const r3 = {
      id: "izyonrguz25h",
      slug: "rl-agents",
      appHost: APP_HOST,
      state: "active",
      version: o.version === undefined ? "0.145.0" : o.version,
      testHooks: true,
      activeJobId: o.activeJobId ?? null,
    };
    const st = { r2: 200, r3: 200, r5: 202, ...o.statuses };
    const answers: Record<string, [number, unknown]> = {
      mint: [200, { value: "minted.oidc.jwt" }],
      r2: [
        st.r2,
        st.r2 === 200 ? { items: [r3] } : { error: { code: "forbidden" } },
      ],
      r3: [st.r3, st.r3 === 200 ? r3 : { error: { code: "forbidden" } }],
      r15: [200, { status: "done", installId: r3.id }],
      checked: [200, { ...r3, version: "0.250.0" }],
      health: [
        200,
        { ok: true, installId: r3.id, testHooks: true, version: "0.250.0" },
      ],
      r5: [
        st.r5,
        st.r5 === 202
          ? { job: { id: "j01ABCDEF" } }
          : {
              error: { code: st.r5 === 403 ? "forbidden" : "job_in_progress" },
            },
      ],
    };
    for (const [k, [code, body]] of Object.entries(answers)) {
      writeFileSync(join(d, `${k}.json`), JSON.stringify(body));
      writeFileSync(join(d, `${k}.status`), String(code));
    }
    writeFileSync(join(d, "clock"), (o.clock ?? [1000]).join("\n"));
    writeFileSync(
      join(bin, "date"),
      `#!/usr/bin/env bash
n=$(cat "$D/clock.n" 2> /dev/null || echo 1)
v=$(sed -n "\${n}p" "$D/clock"); [ -n "$v" ] || v=$(tail -n 1 "$D/clock")
echo $((n + 1)) > "$D/clock.n"
echo "$v"
`,
      { mode: 0o755 },
    );
    // Reads the bearer from its -K - config on stdin; records the call.
    writeFileSync(
      join(bin, "curl"),
      `#!/usr/bin/env bash
out=""; method=GET; data=""; max=""; url=""; auth=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -X) method="$2"; shift 2 ;;
    --data) data="$2"; shift 2 ;;
    --max-time) max="$2"; shift 2 ;;
    -K) auth=$(cat | sed -n 's/.*Bearer \\([^"]*\\)".*/\\1/p'); shift 2 ;;
    -H|-w) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  https://fake.invalid/*) k=mint ;;
  */v1/installs\\?q=rl-agents) k=r2 ;;
  */v1/installs/izyonrguz25h) k=r3; if [[ "$out" == */checked ]]; then k=checked;fi ;;
  */v1/jobs/j01ABCDEF*) k=r15 ;;
  */healthz) k=health ;;
  */v1/installs/izyonrguz25h/upgrade) k=r5 ;;
  *) exit 7 ;;
esac
printf '%s %s max=%s auth=%s data=%s\\n' "$method" "$url" "$max" "$auth" "$data" >> "$D/calls"
if [ -n "$out" ]; then cp "$D/$k.json" "$out"; printf '%s' "$(cat "$D/$k.status")"; else cat "$D/$k.json"; fi
`,
      { mode: 0o755 },
    );
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      D: d,
      ...ustep.env,
      REF: o.ref ?? "refs/heads/main",
      TAG: o.tag ?? "v0.250.0",
      RUN_ID: "77",
      RUN_ATTEMPT: "1",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://fake.invalid/?x=1",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fake-request-token",
      GITHUB_STEP_SUMMARY: join(d, "summary"),
    };
    const r = spawnSync("bash", ["-c", urun], {
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
    const out = {
      ...r,
      summary: read(env.GITHUB_STEP_SUMMARY),
      calls: read(join(d, "calls")).trim().split("\n").filter(Boolean),
    };
    rmSync(d, { recursive: true, force: true });
    return out;
  }
  const posts = (calls: string[]) => calls.filter((c) => c.startsWith("POST "));

  it("an older rl-agents: one R5 to the tag, with the minted JWT, and the summary records the accepted job id", () => {
    const r = sandbox({});
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual([
      "GET https://fake.invalid/?x=1&audience=https://api.open-artifacts-staging.app",
      "GET https://api.open-artifacts-staging.app/v1/installs?q=rl-agents",
      "GET https://api.open-artifacts-staging.app/v1/installs/izyonrguz25h",
      "POST https://api.open-artifacts-staging.app/v1/installs/izyonrguz25h/upgrade",
      "GET https://api.open-artifacts-staging.app/v1/jobs/j01ABCDEF?wait=20000",
      "GET https://api.open-artifacts-staging.app/v1/installs/izyonrguz25h",
      "GET https://rl-agents.open-artifacts-staging.app/healthz",
    ]);
    expect(r.calls[0]).toContain("auth=fake-request-token");
    const post = posts(r.calls)[0] ?? "";
    expect(post).toContain("auth=minted.oidc.jwt");
    expect(post).toContain(
      'data={"requestId":"test-member-up-77-1","version":"0.250.0"}',
    );
    expect(r.summary).toContain(
      "rl-agents (https://rl-agents.open-artifacts-staging.app): upgrade from 0.145.0 to 0.250.0 verified, job j01ABCDEF.",
    );
    expect(r.stdout).not.toContain("::warning");
    for (const l of r.stdout.split("\n"))
      if (l.includes("minted.oidc.jwt"))
        expect(l).toBe("::add-mask::minted.oidc.jwt");
    expect(r.summary).not.toContain("minted.oidc.jwt");
    expect(r.stdout + r.stderr + r.summary).not.toContain("fake-request-token");
  });

  it("before the scope is live, a 403 on R3 or R5 warns and exits 0", () => {
    for (const statuses of [{ r3: 403 }, { r5: 403 }]) {
      const r = sandbox({ statuses });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(
        "::warning title=rl-agents upgrade::rl-agents: not upgraded,",
      );
      expect(r.stdout).toContain(
        "answered 403: the test member's R3 and R5 are not live on staging yet",
      );
    }
    expect(posts(sandbox({ statuses: { r3: 403 } }).calls)).toEqual([]);
  });

  it("warns without requesting an upgrade when R3 has no installed version", () => {
    const r = sandbox({ version: null });
    expect(r.status, r.stderr).toBe(0);
    expect(posts(r.calls)).toEqual([]);
    expect(r.stdout).toContain("the installed version is unknown");
  });

  it("not newer, busy, a refused R5, a bad tag or another ref: no upgrade, or a warning, and always exit 0", () => {
    for (const o of [
      { version: "0.250.0" },
      { version: "0.260.0" },
      { activeJobId: "jbusy" },
      { tag: "main" },
      { ref: "refs/heads/feature" },
    ]) {
      const r = sandbox(o);
      expect(r.status, `${JSON.stringify(o)} ${r.stderr}`).toBe(0);
      expect(posts(r.calls), JSON.stringify(o)).toEqual([]);
    }
    const refused = sandbox({ statuses: { r5: 409 } });
    expect(refused.status).toBe(0);
    expect(refused.stdout).toContain(
      "the upgrade to 0.250.0 was not accepted, R5 answered 409, code job_in_progress.",
    );
  });

  it("one 30 s deadline: a slow lookup leaves less time for the upgrade, and none left sends nothing", () => {
    // Start at 1000 (deadline 1030). The mint and R2 are quick; R3 takes 25 s.
    const slow = sandbox({ clock: [1000, 1001, 1002, 1003, 1028] });
    expect(slow.status, slow.stderr).toBe(0);
    const max = slow.calls.map((c) => Number(/max=(\d+)/.exec(c)?.[1]));
    expect(max).toEqual([29, 28, 27, 2, 2, 2, 2]);
    for (const [i, s] of [1001, 1002, 1003, 1028].entries())
      expect(s + (max[i] ?? 0)).toBe(1030);
    const late = sandbox({ clock: [1000, 1001, 1002, 1003, 1031] });
    expect(late.status, late.stderr).toBe(0);
    expect(posts(late.calls)).toEqual([]);
    expect(late.stdout).toContain(
      "::warning title=rl-agents upgrade::rl-agents: not upgraded, the 30 s deadline passed.",
    );
  });
});
