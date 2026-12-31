import { spawnSync } from "node:child_process";
import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  verify as verifyBytes,
} from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  FIXTURE_GUEST_EMAIL,
  FIXTURE_OWNER_EMAIL,
  FIXTURE_SHARE_ROLES,
  fetchLatestOtp,
  fixtureGuestSession,
} from "./staging-fixture-session.ts";
import {
  busNames,
  cleanupFixture,
  type Deps,
  FIXTURE_HOOKS,
  fixtureRequest,
  fixtureTestEmail,
  HELP,
  hookKeyOnlyOf,
  main,
  parseBusLoginApproval,
  parseCreateLog,
  parseDeleteLog,
  parsePartialCreateLog,
  readFixtureCommentEmail,
  SEAL_INFO,
  startFixtureBus,
  stopFixtureBus,
  WORKFLOW,
} from "./staging-test-install.ts";
import { COOKIE } from "./staging-test-member.ts";

const root = join(import.meta.dirname, "../..");
const wfText = readFileSync(join(root, ".github/workflows", WORKFLOW), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: untyped workflow YAML
const w: any = parse(wfText);
const job = w.jobs.fixture;
const step = job.steps[0];
const run = step.run as string;

function sealFor(pubB64u: string, plaintext: string): string {
  const ep = generateKeyPairSync("x25519");
  const epkB64u = ep.publicKey.export({ format: "jwk" }).x as string;
  const shared = diffieHellman({
    privateKey: ep.privateKey,
    publicKey: createPublicKey({
      key: { kty: "OKP", crv: "X25519", x: pubB64u },
      format: "jwk",
    }),
  });
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      Buffer.concat([
        Buffer.from(epkB64u, "base64url"),
        Buffer.from(pubB64u, "base64url"),
      ]),
      SEAL_INFO,
      32,
    ),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return `oa-seal-v1.${epkB64u}.${iv.toString("base64url")}.${ct.toString("base64url")}`;
}

describe("staging-test-install.yml", () => {
  it("is dispatch only, in redline-staging, with id-token on the job only", () => {
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(w.on.workflow_dispatch.inputs)).toEqual([
      "action",
      "slug",
      "version",
      "owner_key",
      "recipient_key",
      "install_id",
      "delete_proof",
      "request_id",
      "no_domains",
    ]);
    expect(w.permissions).toEqual({ contents: "read" });
    expect(job.environment).toBe("redline-staging");
    expect(job.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(job.steps).toHaveLength(1);
    expect(w.concurrency).toEqual({
      group: `staging-test-install-${"$"}{{ inputs.slug }}`,
      "cancel-in-progress": false,
    });
  });

  it("reads no secrets, checks out nothing, passes inputs via env, and targets staging only", () => {
    expect(wfText).not.toMatch(/\$\{\{\s*secrets\./);
    expect(wfText).not.toContain("actions/checkout");
    expect(run).not.toContain("${{");
    expect(step.env.AUDIENCE).toBe("https://api.open-artifacts-staging.app");
    expect(step.env.TEST_DOMAIN).toBe("oa-redline-a.fyi");
    expect(run).not.toMatch(/Authorization: Bearer \$jwt/);
    expect(run).toContain("hookKeyOnly: true");
    expect(run).toContain("x-oa-fixture-owner-key");
    expect(run).toContain("x-oa-fixture-delete-proof");
    expect(run).not.toContain("x-oa-fixture-install-id");
    expect(run).toContain("#504");
    expect(run).toContain("?wait=");
    expect(run).not.toMatch(/\bsleep\b/);
  });

  it("probes R15 held reads (#504) before creating and uses ?wait=25000 with zero sleeps", () => {
    const bin = mkdtempSync(join(tmpdir(), "oa-ti-held-"));
    try {
      const pauseLog = join(bin, "pauses");
      const reqLog = join(bin, "reqs");
      const createBodyFile = join(bin, "create-body.json");
      const createPollCount = join(bin, "create-reads");
      const probeMode = join(bin, "probe-mode");
      writeFileSync(
        join(bin, "sleep"),
        `#!/bin/sh\necho "$1" >> "${pauseLog}"\nexit 0\n`,
      );
      chmodSync(join(bin, "sleep"), 0o755);
      writeFileSync(
        join(bin, "curl"),
        `#!/bin/bash
out=""
write_code=0
url=""
method="GET"
data=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -D) printf 'Oa-Fixture-Expires-At: 1800000000000\\r\\n' > "$2"; shift 2 ;;
    -w) write_code=1; shift 2 ;;
    -X) method="$2"; shift 2 ;;
    --data) data="$2"; shift 2 ;;
    -K) [ "$2" = "-" ] && cat >/dev/null; shift 2 ;;
    -H|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
if [[ "$url" == *"fake.invalid"* ]]; then
  printf '{"value":"fake-jwt"}'
  exit 0
fi
echo "$method $url" >> "${reqLog}"
case "$method $url" in
  "GET https://api.open-artifacts-staging.app/v1/jobs/01000000000000000000000000?wait=invalid")
    if [ "$(cat "${probeMode}")" = "unsupported" ]; then
      printf '{"error":{"code":"not_found"}}' > "$out"
      code=404
    else
      printf '{"error":{"code":"invalid_input","details":{"fields":["query.wait"]}}}' > "$out"
      code=400
    fi
    ;;
  "POST https://api.open-artifacts-staging.app/v1/installs")
    printf '%s' "$data" > "${createBodyFile}"
    if [ "$(cat "${probeMode}")" = "wrong-version" ]; then
      printf '{"error":{"code":"invalid_state","message":"private","details":{"reason":"current_release_only","currentVersion":"0.272.1"}}}' > "$out"
      printf '409'
      exit 0
    fi
    printf '{"job":{"id":"job-create-1","installId":"iabcdefgh234"}}' > "$out"
    code=202
    ;;
  "GET https://api.open-artifacts-staging.app/v1/jobs/job-create-1?wait="*)
    n=0
    [ -f "${createPollCount}" ] && n="$(cat "${createPollCount}")"
    n=$((n + 1))
    printf '%s' "$n" > "${createPollCount}"
    if [ "$n" -eq 1 ]; then
      printf '{"id":"job-create-1","status":"running"}' > "$out"
    else
      printf '{"id":"job-create-1","status":"done"}' > "$out"
    fi
    code=200
    ;;
  "GET https://api.open-artifacts-staging.app/v1/installs/iabcdefgh234")
    printf '{"id":"iabcdefgh234","slug":"t-abc","appHost":"t-abc.open-artifacts-staging.app","testHooks":true,"state":"active","version":"0.272.1"}' > "$out"
    code=200
    ;;
  "POST https://api.open-artifacts-staging.app/v1/installs/iabcdefgh234/redline-creds")
    printf '{"job":{"id":"job-creds-1"}}' > "$out"
    code=202
    ;;
  "GET https://api.open-artifacts-staging.app/v1/jobs/job-creds-1?wait="*)
    printf '{"id":"job-creds-1","status":"done","sealed":"oa-seal-v1.abc.def.ghi"}' > "$out"
    code=200
    ;;
  *)
    echo "unexpected $method $url" >&2
    exit 99
    ;;
esac
[ "$write_code" = 1 ] && printf '%s' "$code"
`,
      );
      chmodSync(join(bin, "curl"), 0o755);
      const baseEnv = {
        PATH: `${bin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://fake.invalid/?x=1",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fake-request-token",
        ...step.env,
        REF: "refs/heads/main",
        ACTION: "create",
        SLUG: "t-abc",
        VERSION: "",
        OWNER_KEY: `${"B".repeat(42)}A`,
        RECIPIENT_KEY: `${"A".repeat(42)}A`,
        INSTALL_ID: "",
        DELETE_PROOF: "",
        REQUEST_ID: "",
        NO_DOMAINS: "false",
        REPOSITORY_ID: "4242",
        RUN_ID: "1",
        RUN_ATTEMPT: "1",
      };

      // Refuses before R4 when staging provisioning lacks #504 held reads.
      writeFileSync(probeMode, "unsupported");
      const unsupported = spawnSync("bash", ["-c", run], {
        env: baseEnv,
        encoding: "utf8",
      });
      expect(unsupported.status).toBe(1);
      expect(unsupported.stdout).toContain("#504");
      expect(readFileSync(reqLog, "utf8")).not.toContain("/v1/installs");

      writeFileSync(probeMode, "wrong-version");
      const refused = spawnSync("bash", ["-c", run], {
        env: { ...baseEnv, VERSION: "0.271.1" },
        encoding: "utf8",
      });
      expect(refused.status).toBe(1);
      expect(refused.stdout).toContain(
        "test-install-current-release-only: 1/1/0.272.1",
      );
      expect(refused.stdout).not.toContain("private");
      expect(readFileSync(reqLog, "utf8")).not.toContain("job-create-1");

      // With #504 live: holds on ?wait=25000, re-sends on unfinished, zero sleeps.
      rmSync(reqLog, { force: true });
      writeFileSync(probeMode, "supported");
      const res = spawnSync("bash", ["-c", run], {
        env: baseEnv,
        encoding: "utf8",
      });
      expect(res.status, res.stderr || res.stdout).toBe(0);
      expect(existsSync(pauseLog)).toBe(false);
      expect(JSON.parse(readFileSync(createBodyFile, "utf8"))).toMatchObject({
        slug: "t-abc",
        ownerEmail: "fixture-owner@oa-redline-a.fyi",
        tier: "team",
        testHooks: true,
        auth: {
          providers: ["email"],
          domains: ["oa-redline-a.fyi"],
          domainCodes: true,
        },
      });
      const reqs = readFileSync(reqLog, "utf8");
      expect(reqs).toContain(
        "GET https://api.open-artifacts-staging.app/v1/jobs/job-create-1?wait=25000",
      );
      expect(reqs).toContain(
        "GET https://api.open-artifacts-staging.app/v1/jobs/job-creds-1?wait=25000",
      );
      expect(parseCreateLog(res.stdout, "t-abc")).toEqual({
        initialExpiresAt: 1800000000000,
        installId: "iabcdefgh234",
        repositoryId: "4242",
        slug: "t-abc",
        host: "t-abc.open-artifacts-staging.app",
        version: "0.272.1",
        createJob: "job-create-1",
        credsJob: "job-creds-1",
        sealed: "oa-seal-v1.abc.def.ghi",
      });

      // With NO_DOMAINS=true: sends invite-only email-code auth with empty domains and no domainCodes.
      rmSync(createPollCount, { force: true });
      const noDomainsRes = spawnSync("bash", ["-c", run], {
        env: { ...baseEnv, NO_DOMAINS: "true" },
        encoding: "utf8",
      });
      expect(
        noDomainsRes.status,
        noDomainsRes.stderr || noDomainsRes.stdout,
      ).toBe(0);
      expect(JSON.parse(readFileSync(createBodyFile, "utf8")).auth).toEqual({
        providers: ["email"],
        domains: [],
      });
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  describe("workflow guards refuse invalid inputs before any network call", () => {
    let bin: string;
    const validProof = `iabcdefgh234.1700000000000.${"A".repeat(85)}A`;
    beforeEach(() => {
      bin = mkdtempSync(join(tmpdir(), "oa-ti-wf-"));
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
          REF: "refs/heads/main",
          ACTION: "create",
          SLUG: "t-abc",
          VERSION: "",
          OWNER_KEY: `${"B".repeat(42)}A`,
          RECIPIENT_KEY: `${"A".repeat(42)}A`,
          INSTALL_ID: "",
          DELETE_PROOF: "",
          REQUEST_ID: "",
          NO_DOMAINS: "false",
          REPOSITORY_ID: "4242",
          RUN_ID: "1",
          RUN_ATTEMPT: "1",
          ...env,
        },
        encoding: "utf8",
      });

    it("refuses non-main refs, non-t- slugs, bad keys, bad versions, and missing/mismatched delete proof", () => {
      expect(sh({ REF: "refs/heads/feature" }).status).toBe(1);
      expect(sh({ SLUG: "rl-agents" }).status).toBe(1);
      expect(sh({ SLUG: "customer1" }).status).toBe(1);
      expect(sh({ OWNER_KEY: "bad" }).status).toBe(1);
      expect(sh({ RECIPIENT_KEY: "bad" }).status).toBe(1);
      expect(sh({ VERSION: "v0.1.2" }).status).toBe(1);
      expect(sh({ NO_DOMAINS: "maybe" }).status).toBe(1);
      expect(sh({ INSTALL_ID: "iabcdefgh234" }).status).toBe(1);
      expect(sh({ DELETE_PROOF: validProof }).status).toBe(1);
      expect(
        sh({
          ACTION: "delete",
          RECIPIENT_KEY: "",
          INSTALL_ID: "iabcdefgh234",
          DELETE_PROOF: validProof,
          NO_DOMAINS: "true",
        }).status,
      ).toBe(1);
      expect(
        sh({
          ACTION: "delete",
          RECIPIENT_KEY: "",
          INSTALL_ID: "",
          DELETE_PROOF: validProof,
        }).status,
      ).toBe(1);
      expect(
        sh({
          ACTION: "delete",
          RECIPIENT_KEY: "",
          INSTALL_ID: "iabcdefgh234",
          DELETE_PROOF: "",
        }).status,
      ).toBe(1);
      expect(
        sh({
          ACTION: "delete",
          RECIPIENT_KEY: "",
          INSTALL_ID: "iabcdefgh235",
          DELETE_PROOF: validProof,
        }).status,
      ).toBe(1);
      expect(existsSync(join(bin, "reached"))).toBe(false);
    });

    it("reaches the network on valid main create and delete inputs", () => {
      expect(sh({}).status).not.toBe(0);
      expect(existsSync(join(bin, "reached"))).toBe(true);
      rmSync(join(bin, "reached"), { force: true });
      expect(
        sh({
          ACTION: "delete",
          RECIPIENT_KEY: "",
          INSTALL_ID: "iabcdefgh234",
          DELETE_PROOF: validProof,
        }).status,
      ).not.toBe(0);
      expect(existsSync(join(bin, "reached"))).toBe(true);
    });
  });
});

describe("fixtureRequest", () => {
  it("passes the exact version to staging and enables Docker only when requested", () => {
    expect(
      fixtureRequest(
        ["--slug", "t-abc", "--version", "0.268.0", "--bus"],
        "id",
      ),
    ).toMatchObject({
      action: "create",
      host: "t-abc.open-artifacts-staging.app",
      bus: true,
      version: "0.268.0",
      body: {
        version: "0.268.0",
        testHooks: true,
        auth: {
          providers: ["email"],
          domains: ["oa-redline-a.fyi"],
          domainCodes: true,
        },
      },
    });
    const plain = fixtureRequest(["--slug", "t-abc"], "id");
    if (plain.action !== "create") throw new Error("expected create");
    expect(plain.body).not.toHaveProperty("version");
    expect(plain).toMatchObject({ bus: false });
  });

  it.each(["v0.1.2", "1.2", "latest", "1.2.3-rc.1", "01.2.3", "1.2.3+other"])(
    "refuses ambiguous release %s",
    (version) => {
      expect(() =>
        fixtureRequest(["--slug", "t-case", "--version", version], "id"),
      ).toThrow("--version");
    },
  );

  it("keeps delete specific to a single fixture", () => {
    const del = fixtureRequest(["--slug", "t-abc", "--delete"], "id");
    if (del.action !== "delete") throw new Error("expected delete");
    expect(del.body).toEqual({
      requestId: "id",
      confirmSlug: "t-abc",
    });
    expect(
      fixtureRequest(
        ["--slug", "t-abc", "--delete", "--install-id", "iabcdefgh234"],
        "id",
      ),
    ).toMatchObject({
      action: "delete",
      slug: "t-abc",
      installId: "iabcdefgh234",
    });
    expect(() =>
      fixtureRequest(["--slug", "t-abc", "--delete", "--bus"], "id"),
    ).toThrow();
    expect(() =>
      fixtureRequest(["--slug", "t-abc", "--install-id", "iabcdefgh234"], "id"),
    ).toThrow("--install-id");
    expect(() =>
      fixtureRequest(["--slug", "rl-agents", "--delete"], "id"),
    ).toThrow();
  });
});

describe("cleanupFixture", () => {
  const receipt = {
    slug: "t-abc",
    installId: "fixture-original",
    requestId: "fixture-create-123",
  };
  const target = {
    id: receipt.installId,
    slug: receipt.slug,
    appHost: "t-abc.open-artifacts-staging.app",
    testHooks: true,
    state: "active",
    activeJobId: null,
  };
  function cleanupClient() {
    const jobOf = (kind: string) => ({
      id: kind,
      installId: receipt.installId,
      kind,
      status: "done",
    });
    return {
      read: vi
        .fn()
        .mockResolvedValueOnce(target)
        .mockResolvedValue({ ...target, state: "deleting" }),
      start: vi.fn(
        async (
          _id: string,
          kind: string,
          _body: { requestId: string; confirmSlug: string },
        ) => jobOf(kind),
      ),
      jobEnd: vi.fn(async (id: string) => jobOf(id)),
    };
  }

  it("purges the original install after delete completes with a separate idempotency key", async () => {
    const c = cleanupClient();
    await cleanupFixture(receipt, c);
    expect(c.start.mock.calls).toEqual(
      ["delete", "purge"].map((kind) => [
        receipt.installId,
        kind,
        {
          confirmSlug: receipt.slug,
          requestId: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      ]),
    );
    expect(c.start.mock.calls[0]?.[2]).not.toEqual(c.start.mock.calls[1]?.[2]);
    expect(c.jobEnd.mock.calls).toEqual([["delete"], ["purge"]]);
  });

  it.each([
    { id: "replacement" },
    { slug: "rl-agents" },
    { appHost: "t-abc.open-artifacts.app" },
    { testHooks: false },
  ])("refuses mismatched fixture before cleanup", async (change) => {
    const c = cleanupClient();
    c.read.mockReset().mockResolvedValue({ ...target, ...change });
    await expect(cleanupFixture(receipt, c)).rejects.toThrow(
      "identity mismatch",
    );
    expect(c.start).not.toHaveBeenCalled();
  });

  it("stops after a failed delete and resumes a completed delete directly at purge", async () => {
    const c = cleanupClient();
    c.jobEnd.mockResolvedValueOnce({
      id: "delete",
      kind: "delete",
      installId: receipt.installId,
      status: "failed",
    });
    await expect(cleanupFixture(receipt, c)).rejects.toThrow(
      "delete did not complete",
    );
    expect(c.start).toHaveBeenCalledTimes(1);
    await cleanupFixture(receipt, c);
    expect(c.start.mock.calls.map((call) => call[1])).toEqual([
      "delete",
      "purge",
    ]);
  });
});

describe("log parsing and hookKeyOnlyOf", () => {
  it("parses create and delete markers and refuses PATs in hookKeyOnly payloads", () => {
    const createLog = [
      'echo "test-install-id: $id"',
      "2026-11-28T00:00:00Z test-install-id: iabcdefgh234",
      "2026-11-28T00:00:00Z test-install-repo-id: 4242",
      "2026-11-28T00:00:00Z test-install-slug: t-demo",
      "2026-11-28T00:00:00Z test-install-app-host: t-demo.open-artifacts-staging.app",
      "2026-11-28T00:00:00Z test-install-version: 0.271.1",
      "2026-11-28T00:00:00Z test-install-create-job: job-c1",
      "2026-11-28T00:00:00Z test-install-creds-job: job-k1",
      "2026-11-28T00:00:00Z test-install-sealed: oa-seal-v1.abc.def.ghi",
    ].join("\n");
    expect(parseCreateLog(createLog, "t-demo")).toEqual({
      installId: "iabcdefgh234",
      repositoryId: "4242",
      slug: "t-demo",
      host: "t-demo.open-artifacts-staging.app",
      version: "0.271.1",
      createJob: "job-c1",
      credsJob: "job-k1",
      sealed: "oa-seal-v1.abc.def.ghi",
    });
    expect(parseCreateLog(createLog, "t-other")).toBeNull();
    const deleteLog = [
      "test-install-id: iabcdefgh234",
      "test-install-slug: t-demo",
      "test-install-purged: true",
    ].join("\n");
    expect(parseDeleteLog(deleteLog, "t-demo", "iabcdefgh234")).toBe(true);
    expect(parseDeleteLog(deleteLog, "t-demo", "iabcdefgh235")).toBe(false);
    expect(hookKeyOnlyOf(JSON.stringify({ hookKey: "hk-1" }))).toBe("hk-1");
    expect(() =>
      hookKeyOnlyOf(JSON.stringify({ hookKey: "hk-1", pat: "oa_pat_x" })),
    ).toThrow("refuse sealed admin PATs");
  });
});

describe("parseBusLoginApproval and startFixtureBus", () => {
  const origin = "https://t-bus.open-artifacts-staging.app";
  const utf8Transcript = [
    "oa-bus 0.272.1",
    "",
    "→  Open this URL on any machine:",
    `   ${origin}/bus/approve`,
    "",
    "   ╭─────────────╮",
    "   │  AB12-CD34  │  Your code. Type it on the approval page.",
    "   ╰─────────────╯  Valid 10 minutes.",
    "",
    "Waiting for approval (up to 10 minutes)…",
    "",
  ].join("\n");
  const asciiTranscript = [
    "oa-bus 0.272.1",
    "",
    ">  Open this URL on any machine:",
    `   ${origin}/bus/approve`,
    "",
    "   +-------------+",
    "   |  ZX98-CV76  |  Your code. Type it on the approval page.",
    "   +-------------+  Valid 10 minutes.",
    "",
    "Waiting for approval (up to 10 minutes)...",
    "",
  ].join("\n");

  it("parses released multi-line UTF-8, ASCII, and ANSI transcripts and refuses wrong origins", () => {
    expect(parseBusLoginApproval(utf8Transcript, origin)).toBe("AB12-CD34");
    expect(parseBusLoginApproval(asciiTranscript, origin)).toBe("ZX98-CV76");
    const colored = utf8Transcript
      .replace(`${origin}/bus/approve`, `\x1b[36m${origin}/bus/approve\x1b[39m`)
      .replace("AB12-CD34", "\x1b[38;2;90;150;255mAB12-CD34\x1b[39m");
    expect(parseBusLoginApproval(colored, origin)).toBe("AB12-CD34");
    expect(
      parseBusLoginApproval(
        utf8Transcript.replace(origin, "https://evil.example"),
        origin,
      ),
    ).toBeNull();
  });

  it("pins @open-artifacts/bus from /llms.txt, approves released multi-line transcript in browser, starts daemon, and checks status", async () => {
    const dockerCalls: string[][] = [];
    const spawnCalls: string[][] = [];
    const approveCalls: string[] = [];
    const llms = 'p.version==="0.272.1"&&p.integrity==="sha512-XYZ=="';
    const fetcher = vi.fn(async () => new Response(llms, { status: 200 }));
    const bus = await startFixtureBus(
      {
        slug: "t-bus",
        installId: "inst-bus1",
        hookKey: "hk-secret",
        fetcher,
      },
      {
        docker: async (...args) => {
          dockerCalls.push(args);
          return "";
        },
        spawnDocker: (args) => {
          spawnCalls.push(args);
          const proc = new EventEmitter() as ReturnType<Deps["spawnDocker"]>;
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          Object.assign(proc, { stdout, stderr, kill: vi.fn() });
          queueMicrotask(() => {
            if (args.includes("login")) {
              // Emit URL and code box in separate chunks, as the released CLI does.
              const splitAt = utf8Transcript.indexOf("╭");
              stdout.write(utf8Transcript.slice(0, splitAt));
              stdout.write(utf8Transcript.slice(splitAt));
            }
            proc.emit("close", 0);
          });
          return proc;
        },
        approveBus: async (_slug, _id, _hk, code) => {
          approveCalls.push(code);
        },
      },
    );
    expect(bus).toEqual({
      ...busNames("t-bus"),
      image: "oa-staging-bus:0.272.1",
      version: "0.272.1",
    });
    expect(approveCalls).toEqual(["AB12-CD34"]);
    expect(spawnCalls[0]).toEqual(
      expect.arrayContaining(["login", "--no-color"]),
    );
    expect(dockerCalls[0]).toEqual(
      expect.arrayContaining([
        "build",
        "--build-arg",
        "BUS_VERSION=0.272.1",
        "--build-arg",
        "BUS_INTEGRITY=sha512-XYZ==",
        "-t",
        "oa-staging-bus:0.272.1",
      ]),
    );
    expect(dockerCalls.at(-1)).toEqual([
      "exec",
      "oa-bus-t-bus",
      "oa-bus",
      "status",
      "--home",
      "/home/node/.oa-bus",
    ]);
    expect(spawnCalls).toHaveLength(2);
  });

  it("refuses to approve when login prints a mismatched origin", async () => {
    const approveBus = vi.fn();
    const fetcher = vi.fn(
      async () =>
        new Response('p.version==="0.272.1"&&p.integrity==="sha512-XYZ=="', {
          status: 200,
        }),
    );
    await expect(
      startFixtureBus(
        {
          slug: "t-bus",
          installId: "inst-bus1",
          hookKey: "hk-secret",
          fetcher,
        },
        {
          docker: async () => "",
          spawnDocker: () => {
            const proc = new EventEmitter() as ReturnType<Deps["spawnDocker"]>;
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            Object.assign(proc, { stdout, stderr, kill: vi.fn() });
            queueMicrotask(() => {
              stdout.write(
                utf8Transcript.replace(origin, "https://other.example"),
              );
              proc.emit("close", 0);
            });
            return proc;
          },
          approveBus,
        },
      ),
    ).rejects.toThrow("before printing approval code");
    expect(approveBus).not.toHaveBeenCalled();
  });

  it("stopFixtureBus ignores already-absent resources and fails loudly on real Docker errors", async () => {
    const absent = vi.fn(async (...args: string[]) => {
      if (args[0] === "rm")
        throw Object.assign(new Error("exit 1"), {
          stderr: "Error response from daemon: No such container: oa-bus-t-a",
        });
      throw Object.assign(new Error("exit 1"), {
        stderr:
          "Error response from daemon: get oa-bus-home-t-a: no such volume",
      });
    });
    await expect(stopFixtureBus("t-a", absent)).resolves.toBeUndefined();

    const inUse = vi.fn(async (...args: string[]) => {
      if (args[0] === "volume")
        throw Object.assign(new Error("exit 1"), {
          stderr:
            "Error response from daemon: remove oa-bus-home-t-a: volume is in use",
        });
      return "";
    });
    await expect(stopFixtureBus("t-a", inUse)).rejects.toThrow(
      "volume is in use",
    );
  });
});

describe("main", () => {
  let tmp: string;
  let receiptBase: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "oa-ti-tmp-"));
    receiptBase = join(tmp, "receipts");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("prints help cleanly", async () => {
    const lines: string[] = [];
    const code = await main(["--help"], {
      gh: vi.fn(),
      docker: vi.fn(),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1000,
      requestId: () => "rid-1",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
    });
    expect(code).toBe(0);
    expect(lines[0]).toBe(HELP);
  });

  it("creates a fixture, writes a 0600 receipt with Ed25519 owner key, returns sealed hook key + storageState, then signs delete proof to delete+purge", async () => {
    const lines: string[] = [];
    let sealedOut = "";
    let createdOwnerPub = "";
    let deleteOwnerPub = "";
    let deleteProof = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const owner = args.find((a) => a.startsWith("inputs[owner_key]="));
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        const proof = args.find((a) => a.startsWith("inputs[delete_proof]="));
        if (rec) {
          createdOwnerPub = owner?.slice("inputs[owner_key]=".length) ?? "";
          const pub = rec.slice("inputs[recipient_key]=".length);
          sealedOut = sealFor(pub, JSON.stringify({ hookKey: "plain-hk-99" }));
        } else if (proof) {
          deleteOwnerPub = owner?.slice("inputs[owner_key]=".length) ?? "";
          deleteProof = proof.slice("inputs[delete_proof]=".length);
        }
        return "99001\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        if (sealedOut) {
          const log = [
            "test-install-id: iabcdefgh234",
            "test-install-repo-id: 4242",
            "test-install-slug: t-demo",
            "test-install-app-host: t-demo.open-artifacts-staging.app",
            "test-install-version: 0.271.1",
            "test-install-create-job: job-c1",
            "test-install-initial-expiry: 1700086400000",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
          sealedOut = "";
          return log;
        }
        return [
          "test-install-id: iabcdefgh234",
          "test-install-slug: t-demo",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const docker = vi.fn(async () => {
      throw Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" });
    });
    const memberState = vi.fn(async (_slug, _id, hk) => {
      expect(hk).toBe("plain-hk-99");
      return "/tmp/fake-storage-state.json";
    });
    const deps: Deps = {
      gh,
      docker,
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-test-1",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
      memberState,
    };

    expect(await main(["--slug", "t-demo"], deps)).toBe(0);
    const created = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(created).toEqual({
      slug: "t-demo",
      installId: "iabcdefgh234",
      host: "t-demo.open-artifacts-staging.app",
      version: "0.271.1",
      run: "99001",
      initialExpiresAt: 1700086400000,
      sealedHookKey: expect.stringMatching(/^oa-seal-v1\./),
      storageState: "/tmp/fake-storage-state.json",
    });
    // Plaintext hook key and owner private key are never printed.
    expect(lines[0]).not.toContain("plain-hk-99");
    expect(lines[0]).not.toContain("privateKeyPkcs8");
    const receiptFile = join(receiptBase, "t-demo.json");
    expect(statSync(receiptFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(receiptFile, "utf8")).not.toContain("plain-hk-99");
    expect(JSON.parse(readFileSync(receiptFile, "utf8")).initialExpiresAt).toBe(
      1700086400000,
    );

    // Delete signs a verifiable Ed25519 proof with the saved owner key, stops Docker bus,
    // dispatches delete+purge, and removes the receipt.
    expect(await main(["--slug", "t-demo", "--delete"], deps)).toBe(0);
    expect(deleteOwnerPub).toBe(createdOwnerPub);
    const [pId, pExp, pSig] = deleteProof.split(".");
    expect(pId).toBe("iabcdefgh234");
    expect(Number(pExp)).toBe(1_700_000_000_000 + 25 * 60_000);
    const edPub = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: createdOwnerPub },
      format: "jwk",
    });
    expect(
      verifyBytes(
        null,
        Buffer.from(`oa-fixture-delete-v1\n4242\niabcdefgh234\n${pExp}`),
        edPub,
        Buffer.from(pSig ?? "", "base64url"),
      ),
    ).toBe(true);
    expect(JSON.parse(lines[1] ?? "{}")).toEqual({
      deleted: "t-demo",
      purged: true,
      installId: "iabcdefgh234",
      run: "99001",
    });
    expect(existsSync(receiptFile)).toBe(false);
    // No-bus fixture cleanup never requires Docker.
    expect(docker).not.toHaveBeenCalled();
  });

  it("shows the required release and frees only a confirmed first-attempt refusal for retry", async () => {
    const file = join(receiptBase, "t-retry.json");
    // GitHub prints the shell source above the step's real output.
    let log = `${run}\nstep\t2026-12-20T08:00:00Z test-install-current-release-only: 77101/1/0.272.1`;
    const deps: Deps = {
      gh: async (...args) => {
        if (args[0] === "api") return "77101";
        if (args[1] === "view") return log;
        throw new Error("watch failed");
      },
      docker: vi.fn(),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-retry",
      tmp,
      receiptBase,
      log: vi.fn(),
    };
    const create = () =>
      main(["--slug", "t-retry", "--version", "0.271.1"], deps);
    await expect(create()).rejects.toThrow("0.272.1");
    expect(existsSync(file)).toBe(false);
    for (const ambiguous of [
      "77102/1/0.272.1",
      "77101/2/0.272.1",
      "77101/1/0.271.1",
      "77101/1/0.272.1\ntest-install-current-release-only: 77101/1/0.272.2",
      "77101/1/0.272.1\ntest-install-id: iabcdefgh234",
    ]) {
      log = `test-install-current-release-only: ${ambiguous}`;
      await expect(create()).rejects.toThrow("watch failed");
      expect(existsSync(file)).toBe(true);
      rmSync(file);
    }
  });

  it("persists ownership before dispatch and recovers immutable installId for --delete after watch and log-read failures", async () => {
    const lines: string[] = [];
    const receiptFile = join(receiptBase, "t-drop.json");
    let receiptSeenAtDispatch = false;
    let createOwnerPub = "";
    let deleteOwnerPub = "";
    let deleteProof = "";
    let logReadAttempts = 0;
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const action = args.find((a) => a.startsWith("inputs[action]="));
        const owner = args.find((a) => a.startsWith("inputs[owner_key]="));
        const proof = args.find((a) => a.startsWith("inputs[delete_proof]="));
        if (action === "inputs[action]=create") {
          receiptSeenAtDispatch = existsSync(receiptFile);
          createOwnerPub = owner?.slice("inputs[owner_key]=".length) ?? "";
          return "77101\n";
        }
        deleteOwnerPub = owner?.slice("inputs[owner_key]=".length) ?? "";
        deleteProof = proof?.slice("inputs[delete_proof]=".length) ?? "";
        return "77102\n";
      }
      if (args[0] === "run" && args[1] === "watch") {
        if (args[2] === "77101") throw new Error("watch interrupted");
        return "";
      }
      if (args[0] === "run" && args[1] === "view") {
        if (args[2] === "77101") {
          logReadAttempts++;
          if (logReadAttempts === 1) throw new Error("log not ready yet");
          return [
            "test-install-id: irecover1234",
            "test-install-repo-id: 4242",
          ].join("\n");
        }
        return [
          "test-install-id: irecover1234",
          "test-install-slug: t-drop",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const deps: Deps = {
      gh,
      docker: vi.fn(async () => ""),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-drop",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
      memberState: vi.fn(),
    };

    await expect(main(["--slug", "t-drop"], deps)).rejects.toThrow(
      "watch interrupted",
    );
    expect(receiptSeenAtDispatch).toBe(true);
    expect(existsSync(receiptFile)).toBe(true);
    expect(statSync(receiptFile).mode & 0o777).toBe(0o600);
    const partial = JSON.parse(readFileSync(receiptFile, "utf8")) as Record<
      string,
      unknown
    >;
    expect(partial.runId).toBe("77101");
    expect(partial.installId).toBeNull();
    expect(parsePartialCreateLog("test-install-id: irecover1234")).toEqual({
      installId: "irecover1234",
      repositoryId: null,
    });

    // A duplicate create must refuse instead of overwriting the saved owner key.
    await expect(main(["--slug", "t-drop"], deps)).rejects.toThrow(
      "receipt already exists",
    );

    // Later --delete recovers installId + repoId from run 77101's log and purges.
    expect(await main(["--slug", "t-drop", "--delete"], deps)).toBe(0);
    expect(deleteOwnerPub).toBe(createOwnerPub);
    expect(deleteProof.startsWith("irecover1234.")).toBe(true);
    expect(JSON.parse(lines[0] ?? "{}")).toEqual({
      deleted: "t-drop",
      purged: true,
      installId: "irecover1234",
      run: "77102",
    });
    expect(existsSync(receiptFile)).toBe(false);
  });

  it("retries transient GitHub run-lookup 404s on --delete watch before purging and removing the receipt", async () => {
    const lines: string[] = [];
    const waited: number[] = [];
    const receiptFile = join(receiptBase, "t-watch404.json");
    const runId = "52958628932";
    let sealedOut = "";
    let deleteWatchAttempts = 0;
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) {
          const pub = rec.slice("inputs[recipient_key]=".length);
          sealedOut = sealFor(pub, JSON.stringify({ hookKey: "plain-hk-404" }));
          return "52958628931\n";
        }
        return `${runId}\n`;
      }
      if (args[0] === "run" && args[1] === "watch") {
        if (args[2] === runId) {
          deleteWatchAttempts++;
          if (deleteWatchAttempts <= 2) {
            throw new Error(
              `Command failed: gh run watch ${runId} -R open-artifacts-ai/open-artifacts-cloud --exit-status\nfailed to get run: HTTP 404: Not Found (https://api.github.com/repos/open-artifacts-ai/open-artifacts-cloud/actions/runs/${runId}?exclude_pull_requests=true)\n`,
            );
          }
        }
        return "";
      }
      if (args[0] === "run" && args[1] === "view") {
        if (args[2] === "52958628931") {
          return [
            "test-install-id: iwatch404123",
            "test-install-repo-id: 4242",
            "test-install-slug: t-watch404",
            "test-install-app-host: t-watch404.open-artifacts-staging.app",
            "test-install-version: 0.271.1",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
        }
        return [
          "test-install-id: iwatch404123",
          "test-install-slug: t-watch404",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const deps: Deps = {
      gh,
      docker: vi.fn(async () => ""),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      wait: async (ms) => {
        waited.push(ms);
      },
      now: () => 1_700_000_000_000,
      requestId: () => "rid-watch404",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
      memberState: vi.fn(async () => "/tmp/fake-watch404-state.json"),
    };

    expect(await main(["--slug", "t-watch404"], deps)).toBe(0);
    expect(existsSync(receiptFile)).toBe(true);

    expect(await main(["--slug", "t-watch404", "--delete"], deps)).toBe(0);
    expect(deleteWatchAttempts).toBe(3);
    expect(waited).toEqual([500, 1000]);
    expect(JSON.parse(lines[1] ?? "{}")).toEqual({
      deleted: "t-watch404",
      purged: true,
      installId: "iwatch404123",
      run: runId,
    });
    expect(existsSync(receiptFile)).toBe(false);
  });

  it("retains purge state when Docker volume removal fails on a --bus fixture and finishes local cleanup on retry without re-purging", async () => {
    const lines: string[] = [];
    const receiptFile = join(receiptBase, "t-vol.json");
    let sealedOut = "";
    let deleteDispatches = 0;
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) {
          sealedOut = sealFor(
            rec.slice("inputs[recipient_key]=".length),
            JSON.stringify({ hookKey: "plain-hk-vol" }),
          );
          return "88001\n";
        }
        deleteDispatches++;
        return "88002\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        if (args[2] === "88001") {
          return [
            "test-install-id: ivolume12345",
            "test-install-repo-id: 4242",
            "test-install-slug: t-vol",
            "test-install-app-host: t-vol.open-artifacts-staging.app",
            "test-install-version: 0.272.1",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
        }
        return [
          "test-install-id: ivolume12345",
          "test-install-slug: t-vol",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    let volumeBusy = false;
    const docker = vi.fn(async (...args: string[]) => {
      if (args[0] === "volume" && args[1] === "rm" && volumeBusy)
        throw Object.assign(new Error("exit 1"), {
          stderr:
            "Error response from daemon: remove oa-bus-home-t-vol: volume is in use",
        });
      return "";
    });
    const spawnDocker = vi.fn((args: string[]) => {
      const proc = new EventEmitter() as ReturnType<Deps["spawnDocker"]>;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(proc, { stdout, stderr, kill: vi.fn() });
      queueMicrotask(() => {
        if (args.includes("login")) {
          stdout.write(
            [
              "oa-bus 0.272.1",
              "→  Open this URL on any machine:",
              "   https://t-vol.open-artifacts-staging.app/bus/approve",
              "   │  AB12-CD34  │  Your code. Type it on the approval page.",
            ].join("\n"),
          );
        }
        proc.emit("close", 0);
      });
      return proc;
    });
    const deps: Deps = {
      gh,
      docker,
      spawnDocker,
      fetch: vi.fn(
        async () =>
          new Response('p.version==="0.272.1"&&p.integrity==="sha512-XYZ=="', {
            status: 200,
          }),
      ),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-vol",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
      memberState: vi.fn(async () => "/tmp/state.json"),
      approveBus: vi.fn(async () => {}),
    };

    expect(await main(["--slug", "t-vol", "--bus"], deps)).toBe(0);
    volumeBusy = true;

    // First --delete: remote purge succeeds, volume removal fails loudly, receipt retained.
    await expect(main(["--slug", "t-vol", "--delete"], deps)).rejects.toThrow(
      "volume is in use",
    );
    expect(deleteDispatches).toBe(1);
    expect(existsSync(receiptFile)).toBe(true);
    expect(
      (JSON.parse(readFileSync(receiptFile, "utf8")) as Record<string, unknown>)
        .remotePurged,
    ).toBe(true);

    // Retry --delete once volume is free: skips remote purge, removes volume + receipt.
    volumeBusy = false;
    expect(await main(["--slug", "t-vol", "--delete"], deps)).toBe(0);
    expect(deleteDispatches).toBe(1);
    expect(existsSync(receiptFile)).toBe(false);
    expect(docker).toHaveBeenCalledWith("rm", "-f", "oa-bus-t-vol");
    expect(docker).toHaveBeenCalledWith(
      "volume",
      "rm",
      "-f",
      "oa-bus-home-t-vol",
    );
    expect(JSON.parse(lines[1] ?? "{}")).toEqual({
      deleted: "t-vol",
      purged: true,
      installId: "ivolume12345",
    });
  });

  it("exclusively reserves the receipt across 6 concurrent creates so only one dispatches", async () => {
    const receiptFile = join(receiptBase, "t-race.json");
    let dispatches = 0;
    let dispatchedOwner = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        dispatches++;
        const owner = args.find((a) => a.startsWith("inputs[owner_key]="));
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        dispatchedOwner = owner?.slice("inputs[owner_key]=".length) ?? "";
        const sealed = sealFor(
          rec?.slice("inputs[recipient_key]=".length) ?? "",
          JSON.stringify({ hookKey: "plain-hk-race" }),
        );
        // Stash sealed on closure by returning run id.
        sealedByRun.set(String(dispatches), sealed);
        return `${90000 + dispatches}\n`;
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        const idx = String(Number(args[2]) - 90000);
        return [
          "test-install-id: irace0001234",
          "test-install-repo-id: 4242",
          "test-install-slug: t-race",
          "test-install-app-host: t-race.open-artifacts-staging.app",
          "test-install-version: 0.272.1",
          "test-install-create-job: job-c1",
          "test-install-creds-job: job-k1",
          `test-install-sealed: ${sealedByRun.get(idx) ?? ""}`,
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const sealedByRun = new Map<string, string>();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        main(["--slug", "t-race"], {
          gh,
          docker: vi.fn(async () => ""),
          spawnDocker: vi.fn(),
          fetch: vi.fn(),
          now: () => 1_700_000_000_000,
          requestId: () => `rid-race-${i}`,
          tmp,
          receiptBase,
          log: () => {},
          memberState: vi.fn(async () => "/tmp/state.json"),
        }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(5);
    expect(dispatches).toBe(1);
    const saved = JSON.parse(readFileSync(receiptFile, "utf8")) as {
      ownerKey: { publicKey: string };
      runId: string;
    };
    expect(saved.ownerKey.publicKey).toBe(dispatchedOwner);
    expect(saved.runId).toBe("90001");
  });

  it("falls back to explicit --install-id and repo metadata when create logs are expired, while preserving mismatch checks", async () => {
    const receiptFile = join(receiptBase, "t-exp.json");
    const lines: string[] = [];
    let logReadable = false;
    let deleteDispatches = 0;
    let repoLookups = 0;
    const gh = vi.fn(async (...args: string[]) => {
      if (
        args[0] === "api" &&
        args[1] === "repos/open-artifacts-ai/open-artifacts-cloud"
      ) {
        repoLookups++;
        return "4242\n";
      }
      if (args[0] === "api") {
        const action = args.find((a) => a.startsWith("inputs[action]="));
        if (action === "inputs[action]=create") return "77501\n";
        deleteDispatches++;
        return "77502\n";
      }
      if (args[0] === "run" && args[1] === "watch") {
        if (args[2] === "77501") throw new Error("watch interrupted");
        return "";
      }
      if (args[0] === "run" && args[1] === "view") {
        if (args[2] === "77501") {
          if (!logReadable) throw new Error("HTTP 410: log expired");
          return [
            "test-install-id: ireal0001234",
            "test-install-repo-id: 4242",
          ].join("\n");
        }
        return [
          "test-install-id: iexp00001234",
          "test-install-slug: t-exp",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const deps: Deps = {
      gh,
      docker: vi.fn(async () => {
        throw Object.assign(new Error("spawn docker ENOENT"), {
          code: "ENOENT",
        });
      }),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-exp",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
      memberState: vi.fn(),
    };

    await expect(main(["--slug", "t-exp"], deps)).rejects.toThrow(
      "watch interrupted",
    );
    // When log is readable, a mismatched --install-id is refused before dispatch.
    logReadable = true;
    await expect(
      main(
        ["--slug", "t-exp", "--delete", "--install-id", "iwrong001234"],
        deps,
      ),
    ).rejects.toThrow("does not match saved receipt");
    expect(deleteDispatches).toBe(0);

    // When log is expired/unavailable, --delete --install-id uses repo metadata and purges.
    logReadable = false;
    expect(
      await main(
        ["--slug", "t-exp", "--delete", "--install-id", "iexp00001234"],
        deps,
      ),
    ).toBe(0);
    expect(repoLookups).toBe(1);
    expect(deleteDispatches).toBe(1);
    expect(existsSync(receiptFile)).toBe(false);
  });

  it("cleans up Docker on --delete when --bus failed partway through startup", async () => {
    const receiptFile = join(receiptBase, "t-busfail.json");
    let sealedOut = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) {
          sealedOut = sealFor(
            rec.slice("inputs[recipient_key]=".length),
            JSON.stringify({ hookKey: "plain-hk-bf" }),
          );
          return "88501\n";
        }
        return "88502\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        if (args[2] === "88501")
          return [
            "test-install-id: ibusf0001234",
            "test-install-repo-id: 4242",
            "test-install-slug: t-busfail",
            "test-install-app-host: t-busfail.open-artifacts-staging.app",
            "test-install-version: 0.272.1",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
        return [
          "test-install-id: ibusf0001234",
          "test-install-slug: t-busfail",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const docker = vi.fn(async () => "");
    const deps: Deps = {
      gh,
      docker,
      spawnDocker: vi.fn(),
      fetch: vi.fn(async () => new Response("down", { status: 503 })),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-bf",
      tmp,
      receiptBase,
      log: () => {},
      memberState: vi.fn(async () => "/tmp/state.json"),
    };

    await expect(main(["--slug", "t-busfail", "--bus"], deps)).rejects.toThrow(
      "/llms.txt failed",
    );
    expect(
      (JSON.parse(readFileSync(receiptFile, "utf8")) as Record<string, unknown>)
        .busRequested,
    ).toBe(true);
    expect(await main(["--slug", "t-busfail", "--delete"], deps)).toBe(0);
    expect(docker).toHaveBeenCalledWith("rm", "-f", "oa-bus-t-busfail");
    expect(docker).toHaveBeenCalledWith(
      "volume",
      "rm",
      "-f",
      "oa-bus-home-t-busfail",
    );
    expect(existsSync(receiptFile)).toBe(false);
  });

  it("saves installId before failing on incomplete R26 output and supports --delete --install-id after pre-runId dispatch failure", async () => {
    const receiptFile = join(receiptBase, "t-r26.json");
    const lines: string[] = [];
    let viewCount = 0;
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const action = args.find((a) => a.startsWith("inputs[action]="));
        return action === "inputs[action]=create" ? "66101\n" : "66102\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        viewCount++;
        if (args[2] === "66101")
          return [
            "test-install-id: ipartial1234",
            "test-install-repo-id: 4242",
          ].join("\n");
        return [
          "test-install-id: ipartial1234",
          "test-install-slug: t-r26",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const deps: Deps = {
      gh,
      docker: vi.fn(async () => ""),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-r26",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
      memberState: vi.fn(),
    };

    await expect(main(["--slug", "t-r26"], deps)).rejects.toThrow(
      "fixture create output missing from log",
    );
    const saved = JSON.parse(readFileSync(receiptFile, "utf8")) as Record<
      string,
      unknown
    >;
    expect(saved.installId).toBe("ipartial1234");
    expect(saved.repositoryId).toBe("4242");

    // --delete uses already-persisted installId without re-reading run 66101's log.
    expect(await main(["--slug", "t-r26", "--delete"], deps)).toBe(0);
    expect(viewCount).toBe(2);
    expect(existsSync(receiptFile)).toBe(false);

    // Pre-runId dispatch failure: owner key is preserved; --delete --install-id recovers repoId and purges.
    const gh2 = vi.fn(async (...args: string[]) => {
      if (
        args[0] === "api" &&
        args[1] === "repos/open-artifacts-ai/open-artifacts-cloud"
      )
        return "4242\n";
      if (args[0] === "api") {
        const action = args.find((a) => a.startsWith("inputs[action]="));
        if (action === "inputs[action]=create")
          throw new Error("dispatch response dropped");
        return "66202\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view")
        return [
          "test-install-id: idrop0001234",
          "test-install-slug: t-r26",
          "test-install-purged: true",
        ].join("\n");
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const deps2: Deps = { ...deps, gh: gh2 };
    await expect(main(["--slug", "t-r26"], deps2)).rejects.toThrow(
      "dispatch response dropped",
    );
    expect(existsSync(receiptFile)).toBe(true);
    expect(
      await main(
        ["--slug", "t-r26", "--delete", "--install-id", "idrop0001234"],
        deps2,
      ),
    ).toBe(0);
    expect(existsSync(receiptFile)).toBe(false);
  });

  it("parses --mcp[=1|2], rejects invalid counts or --delete --mcp, and refuses git work trees before dispatch", async () => {
    expect(fixtureRequest(["--slug", "t-m"], "r").action).toBe("create");
    expect(
      (
        fixtureRequest(["--slug", "t-m"], "r") as Extract<
          ReturnType<typeof fixtureRequest>,
          { action: "create" }
        >
      ).mcp,
    ).toBe(0);
    for (const [argv, want] of [
      [["--slug", "t-m", "--mcp"], 1],
      [["--slug", "t-m", "--mcp", "--bus"], 1],
      [["--slug", "t-m", "--mcp=1"], 1],
      [["--slug", "t-m", "--mcp", "1"], 1],
      [["--slug", "t-m", "--mcp=2"], 2],
      [["--slug", "t-m", "--mcp", "2"], 2],
      [["--bus", "--mcp=2", "--slug", "t-m"], 2],
    ] as const) {
      const req = fixtureRequest(argv, "r");
      expect(req.action).toBe("create");
      if (req.action === "create") expect(req.mcp).toBe(want);
    }
    for (const bad of [
      ["--slug", "t-m", "--mcp=0"],
      ["--slug", "t-m", "--mcp=3"],
      ["--slug", "t-m", "--mcp="],
      ["--slug", "t-m", "--mcp=abc"],
      ["--slug", "t-m", "--mcp", "3"],
      ["--slug", "t-m", "--mcp", "--mcp=2"],
      ["--slug", "t-m", "--delete", "--mcp"],
      ["--slug", "t-m", "--delete", "--mcp=2"],
    ])
      expect(() => fixtureRequest(bad, "r"), bad.join(" ")).toThrow();

    const gh = vi.fn();
    const deps: Deps = {
      gh,
      docker: vi.fn(),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-git",
      tmp,
      receiptBase,
      mcpBase: join(root, "tmp-inside-git"),
      log: () => {},
    };
    await expect(main(["--slug", "t-gitmcp", "--mcp"], deps)).rejects.toThrow(
      "inside the git work tree",
    );
    expect(gh).not.toHaveBeenCalled();
    expect(existsSync(join(receiptBase, "t-gitmcp.json"))).toBe(false);
  });

  it("writes distinct 0600 MCP configs for --mcp=2, never prints PATs, and deletes them on --delete (including partial failure)", async () => {
    const mcpBase = join(receiptBase, "mcp");
    const lines: string[] = [];
    let sealedOut = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) {
          sealedOut = sealFor(
            rec.slice("inputs[recipient_key]=".length),
            JSON.stringify({ hookKey: "plain-hk-mcp" }),
          );
          return "77101\n";
        }
        return "77102\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        if (args[2] === "77101")
          return [
            "test-install-id: imcp00001234",
            "test-install-repo-id: 4242",
            "test-install-slug: t-mcp2",
            "test-install-app-host: t-mcp2.open-artifacts-staging.app",
            "test-install-version: 0.277.0",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
        return [
          "test-install-id: imcp00001234",
          "test-install-slug: t-mcp2",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const memberSession = vi.fn(
      async (
        slug: string,
        _installId: string,
        _hookKey: string,
        _dir: string,
        opts?: {
          mcp?: {
            count: 1 | 2;
            mcpDir: string;
            runId: string;
            onWritten?: (fileName: string) => void;
          };
        },
      ) => {
        const configs: string[] = [];
        if (opts?.mcp) {
          for (let i = 1; i <= opts.mcp.count; i++) {
            const name = `${slug}-${opts.mcp.runId}-agent-${i}.json`;
            const file = join(opts.mcp.mcpDir, name);
            writeFileSync(
              file,
              JSON.stringify({
                mcpServers: {
                  [`oa-${slug}`]: {
                    type: "http",
                    url: `https://${slug}.open-artifacts-staging.app/mcp`,
                    headers: { Authorization: `Bearer oa_pat_secret_${i}` },
                  },
                },
              }),
              { mode: 0o600, flag: "wx" },
            );
            opts.mcp.onWritten?.(name);
            configs.push(file);
          }
        }
        return { storageState: "/tmp/t-mcp2-state.json", mcpConfigs: configs };
      },
    );
    const deps: Deps = {
      gh,
      docker: vi.fn(async () => ""),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-mcp2",
      tmp,
      receiptBase,
      mcpBase,
      log: (l) => lines.push(l),
      memberSession,
    };

    expect(await main(["--slug", "t-mcp2", "--mcp=2"], deps)).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("oa_pat_");
    const out = JSON.parse(lines[0] as string) as { mcpConfigs: string[] };
    expect(out.mcpConfigs).toEqual([
      join(mcpBase, "t-mcp2-77101-agent-1.json"),
      join(mcpBase, "t-mcp2-77101-agent-2.json"),
    ]);
    for (const file of out.mcpConfigs) {
      expect(existsSync(file)).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const saved = JSON.parse(
      readFileSync(join(receiptBase, "t-mcp2.json"), "utf8"),
    ) as { mcpConfigs?: string[] };
    expect(saved.mcpConfigs).toEqual([
      "t-mcp2-77101-agent-1.json",
      "t-mcp2-77101-agent-2.json",
    ]);

    expect(await main(["--slug", "t-mcp2", "--delete"], deps)).toBe(0);
    for (const file of out.mcpConfigs) expect(existsSync(file)).toBe(false);
    expect(existsSync(join(receiptBase, "t-mcp2.json"))).toBe(false);

    // Partial failure after agent-1 written: --delete still removes agent-1.
    const partialSession = vi.fn(
      async (
        slug: string,
        _installId: string,
        _hookKey: string,
        _dir: string,
        opts?: {
          mcp?: {
            count: 1 | 2;
            mcpDir: string;
            runId: string;
            onWritten?: (fileName: string) => void;
          };
        },
      ) => {
        const name = `${slug}-${opts?.mcp?.runId}-agent-1.json`;
        const file = join(opts?.mcp?.mcpDir ?? mcpBase, name);
        writeFileSync(file, "{}", { mode: 0o600, flag: "wx" });
        opts?.mcp?.onWritten?.(name);
        throw new Error("fixture token mint: HTTP 500");
      },
    );
    await expect(
      main(["--slug", "t-mcp2", "--mcp=2"], {
        ...deps,
        memberSession: partialSession,
      }),
    ).rejects.toThrow("fixture token mint: HTTP 500");
    const firstFile = join(mcpBase, "t-mcp2-77101-agent-1.json");
    expect(existsSync(firstFile)).toBe(true);
    expect(await main(["--slug", "t-mcp2", "--delete"], deps)).toBe(0);
    expect(existsSync(firstFile)).toBe(false);
  });

  it("parses --people=1|2, rejects invalid counts or --delete --people, and returns both member sessions in JSON output", async () => {
    const def = fixtureRequest(["--slug", "t-p"], "r");
    expect(def.action).toBe("create");
    if (def.action === "create") expect(def.people).toBe(1);

    for (const [argv, wantPeople, wantMcp] of [
      [["--slug", "t-p", "--people=1"], 1, 0],
      [["--slug", "t-p", "--people=2"], 2, 0],
      [["--slug", "t-p", "--people", "2"], 2, 0],
      [["--slug", "t-p", "--people=2", "--mcp"], 2, 1],
      [["--slug", "t-p", "--mcp", "--people", "2"], 2, 1],
      [["--people=2", "--mcp=2", "--bus", "--slug", "t-p"], 2, 2],
    ] as const) {
      const req = fixtureRequest(argv, "r");
      expect(req.action).toBe("create");
      if (req.action === "create") {
        expect(req.people).toBe(wantPeople);
        expect(req.mcp).toBe(wantMcp);
      }
    }

    for (const bad of [
      ["--slug", "t-p", "--people"],
      ["--slug", "t-p", "--people=0"],
      ["--slug", "t-p", "--people=3"],
      ["--slug", "t-p", "--people="],
      ["--slug", "t-p", "--people=abc"],
      ["--slug", "t-p", "--people", "3"],
      ["--slug", "t-p", "--people=1", "--people=2"],
      ["--slug", "t-p", "--delete", "--people=2"],
    ])
      expect(() => fixtureRequest(bad, "r"), bad.join(" ")).toThrow();

    const lines: string[] = [];
    let sealedOut = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) {
          sealedOut = sealFor(
            rec.slice("inputs[recipient_key]=".length),
            JSON.stringify({ hookKey: "plain-hk-p2" }),
          );
          return "78101\n";
        }
        return "78102\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        if (args[2] === "78101")
          return [
            "test-install-id: ippl00001234",
            "test-install-repo-id: 4242",
            "test-install-slug: t-ppl2",
            "test-install-app-host: t-ppl2.open-artifacts-staging.app",
            "test-install-version: 0.277.0",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
        return [
          "test-install-id: ippl00001234",
          "test-install-slug: t-ppl2",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const memberState = vi.fn();
    const memberSession = vi.fn(
      async (
        _slug: string,
        _installId: string,
        hookKey: string,
        _dir: string,
        opts?: { people?: 1 | 2 },
      ) => {
        expect(hookKey).toBe("plain-hk-p2");
        expect(opts?.people).toBe(2);
        return {
          storageState: "/tmp/p1-state.json",
          people: [
            {
              email: "agent-member@oa-redline-a.fyi",
              role: "member" as const,
              storageState: "/tmp/p1-state.json",
            },
            {
              email: "agent-member+2@oa-redline-a.fyi",
              role: "member" as const,
              storageState: "/tmp/p2-state.json",
            },
          ],
          mcpConfigs: [],
        };
      },
    );
    const deps: Deps = {
      gh,
      docker: vi.fn(async () => ""),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-p2",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
      memberState,
      memberSession,
    };

    expect(await main(["--slug", "t-ppl2", "--people=2"], deps)).toBe(0);
    expect(memberState).not.toHaveBeenCalled();
    expect(memberSession).toHaveBeenCalledTimes(1);
    expect(lines[0]).not.toContain("plain-hk-p2");
    expect(JSON.parse(lines[0] ?? "{}")).toEqual({
      slug: "t-ppl2",
      installId: "ippl00001234",
      host: "t-ppl2.open-artifacts-staging.app",
      version: "0.277.0",
      run: "78101",
      sealedHookKey: expect.stringMatching(/^oa-seal-v1\./),
      storageState: "/tmp/p1-state.json",
      people: [
        {
          email: "agent-member@oa-redline-a.fyi",
          role: "member",
          storageState: "/tmp/p1-state.json",
        },
        {
          email: "agent-member+2@oa-redline-a.fyi",
          role: "member",
          storageState: "/tmp/p2-state.json",
        },
      ],
    });
    expect(await main(["--slug", "t-ppl2", "--delete"], deps)).toBe(0);
  });

  it("parses --role member|admin and --no-domains, dispatches no_domains=true, passes inviteViaOwner and ownerCookie to --bus without leaking secrets", async () => {
    const def = fixtureRequest(["--slug", "t-r"], "r");
    expect(def.action).toBe("create");
    if (def.action === "create") {
      expect(def.role).toBe("member");
      expect(def.noDomains).toBe(false);
      expect(def.body.auth).toEqual({
        providers: ["email"],
        domains: ["oa-redline-a.fyi"],
        domainCodes: true,
      });
    }

    for (const [argv, wantRole, wantNoDomains] of [
      [["--slug", "t-r", "--role", "member"], "member", false],
      [["--slug", "t-r", "--role=member"], "member", false],
      [["--slug", "t-r", "--role", "admin"], "admin", false],
      [["--slug", "t-r", "--role=admin"], "admin", false],
      [["--slug", "t-r", "--no-domains"], "member", true],
      [
        [
          "--slug",
          "t-r",
          "--no-domains",
          "--role=admin",
          "--people=2",
          "--bus",
        ],
        "admin",
        true,
      ],
    ] as const) {
      const req = fixtureRequest(argv, "r");
      expect(req.action).toBe("create");
      if (req.action === "create") {
        expect(req.role).toBe(wantRole);
        expect(req.noDomains).toBe(wantNoDomains);
        expect(req.body.auth).toEqual(
          wantNoDomains
            ? { providers: ["email"], domains: [] }
            : {
                providers: ["email"],
                domains: ["oa-redline-a.fyi"],
                domainCodes: true,
              },
        );
      }
    }

    for (const bad of [
      ["--slug", "t-r", "--role"],
      ["--slug", "t-r", "--role="],
      ["--slug", "t-r", "--role=owner"],
      ["--slug", "t-r", "--role", "guest"],
      ["--slug", "t-r", "--role=admin", "--role=member"],
      ["--slug", "t-r", "--delete", "--role=admin"],
      ["--slug", "t-r", "--delete", "--role", "member"],
      ["--slug", "t-r", "--delete", "--no-domains"],
    ])
      expect(() => fixtureRequest(bad, "r"), bad.join(" ")).toThrow();

    const mcpBase = join(receiptBase, "mcp");
    const lines: string[] = [];
    const dispatches: string[][] = [];
    let sealedOut = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        dispatches.push(args);
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) {
          sealedOut = sealFor(
            rec.slice("inputs[recipient_key]=".length),
            JSON.stringify({ hookKey: "plain-hk-adm" }),
          );
          return "79101\n";
        }
        return "79102\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        const slugArg = dispatches
          .at(-1)
          ?.find((a) => a.startsWith("inputs[slug]="))
          ?.slice("inputs[slug]=".length);
        if (args[2] === "79101")
          return [
            "test-install-id: iadm00001234",
            "test-install-repo-id: 4242",
            `test-install-slug: ${slugArg}`,
            `test-install-app-host: ${slugArg}.open-artifacts-staging.app`,
            "test-install-version: 0.278.0",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
        return [
          "test-install-id: iadm00001234",
          `test-install-slug: ${slugArg}`,
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const memberState = vi.fn();
    const memberSession = vi.fn(
      async (
        slug: string,
        _installId: string,
        hookKey: string,
        _dir: string,
        opts?: {
          people?: 1 | 2;
          role?: "member" | "admin";
          inviteViaOwner?: boolean;
          mcp?: {
            count: 1 | 2;
            mcpDir: string;
            runId: string;
            onWritten?: (fileName: string) => void;
          };
        },
      ) => {
        expect(hookKey).toBe("plain-hk-adm");
        const mcpConfigs: string[] = [];
        if (opts?.mcp) {
          const name = `${slug}-${opts.mcp.runId}-agent-1.json`;
          const file = join(opts.mcp.mcpDir, name);
          writeFileSync(file, "{}", { mode: 0o600, flag: "wx" });
          opts.mcp.onWritten?.(name);
          mcpConfigs.push(file);
        }
        return {
          storageState: `/tmp/${slug}-p1.json`,
          people:
            opts?.people === 2
              ? [
                  {
                    email: "agent-member+admin@oa-redline-a.fyi",
                    role: "admin" as const,
                    storageState: `/tmp/${slug}-p1.json`,
                  },
                  {
                    email: "agent-member@oa-redline-a.fyi",
                    role: "member" as const,
                    storageState: `/tmp/${slug}-p2.json`,
                  },
                ]
              : [
                  {
                    email: "agent-member@oa-redline-a.fyi",
                    role: "member" as const,
                    storageState: `/tmp/${slug}-p1.json`,
                  },
                ],
          mcpConfigs,
          ownerCookie: "secret-owner-cookie",
        };
      },
    );
    const approveBus = vi.fn(async () => {});
    const spawnDocker = vi.fn((args: string[]) => {
      const proc = new EventEmitter() as ReturnType<Deps["spawnDocker"]>;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(proc, { stdout, stderr, kill: vi.fn() });
      queueMicrotask(() => {
        if (args.includes("login")) {
          stdout.write(
            [
              "oa-bus 0.278.0",
              "→  Open this URL on any machine:",
              "   https://t-adm.open-artifacts-staging.app/bus/approve",
              "   │  AB12-CD34  │  Your code. Type it on the approval page.",
            ].join("\n"),
          );
        }
        proc.emit("close", 0);
      });
      return proc;
    });
    const deps: Deps = {
      gh,
      docker: vi.fn(async () => ""),
      spawnDocker,
      fetch: vi.fn(
        async () =>
          new Response('p.version==="0.278.0"&&p.integrity==="sha512-XYZ=="', {
            status: 200,
          }),
      ),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-adm",
      tmp,
      receiptBase,
      mcpBase,
      log: (l) => lines.push(l),
      memberState,
      memberSession,
      approveBus,
    };

    expect(
      await main(
        [
          "--slug",
          "t-adm",
          "--no-domains",
          "--role",
          "admin",
          "--people=2",
          "--bus",
          "--mcp",
        ],
        deps,
      ),
    ).toBe(0);
    expect(dispatches[0]).toContain("inputs[no_domains]=true");
    expect(memberState).not.toHaveBeenCalled();
    expect(memberSession).toHaveBeenCalledWith(
      "t-adm",
      "iadm00001234",
      "plain-hk-adm",
      tmp,
      expect.objectContaining({
        people: 2,
        role: "admin",
        inviteViaOwner: true,
      }),
    );
    expect(approveBus).toHaveBeenCalledWith(
      "t-adm",
      "iadm00001234",
      "plain-hk-adm",
      "AB12-CD34",
      deps.fetch,
      undefined,
      { ownerCookie: "secret-owner-cookie" },
    );
    expect(lines[0]).not.toContain("secret-owner-cookie");
    expect(lines[0]).not.toContain("plain-hk-adm");
    expect(readFileSync(join(receiptBase, "t-adm.json"), "utf8")).not.toContain(
      "secret-owner-cookie",
    );
    expect(JSON.parse(lines[0] ?? "{}")).toEqual({
      slug: "t-adm",
      installId: "iadm00001234",
      host: "t-adm.open-artifacts-staging.app",
      version: "0.278.0",
      run: "79101",
      sealedHookKey: expect.stringMatching(/^oa-seal-v1\./),
      storageState: "/tmp/t-adm-p1.json",
      role: "admin",
      noDomains: true,
      people: [
        {
          email: "agent-member+admin@oa-redline-a.fyi",
          role: "admin",
          storageState: "/tmp/t-adm-p1.json",
        },
        {
          email: "agent-member@oa-redline-a.fyi",
          role: "member",
          storageState: "/tmp/t-adm-p2.json",
        },
      ],
      mcpConfigs: [join(mcpBase, "t-adm-79101-agent-1.json")],
      bus: {
        ...busNames("t-adm"),
        image: "oa-staging-bus:0.278.0",
        version: "0.278.0",
      },
    });
    expect(await main(["--slug", "t-adm", "--delete"], deps)).toBe(0);

    // --no-domains with default --role member still uses inviteViaOwner (never memberState / /__test/session).
    memberSession.mockClear();
    expect(await main(["--slug", "t-nd", "--no-domains"], deps)).toBe(0);
    expect(dispatches[2]).toContain("inputs[no_domains]=true");
    expect(memberState).not.toHaveBeenCalled();
    expect(memberSession).toHaveBeenCalledWith(
      "t-nd",
      "iadm00001234",
      "plain-hk-adm",
      tmp,
      expect.objectContaining({
        people: 1,
        role: "member",
        inviteViaOwner: true,
      }),
    );
    const ndOut = JSON.parse(lines[2] ?? "{}") as Record<string, unknown>;
    expect(ndOut).toEqual({
      slug: "t-nd",
      installId: "iadm00001234",
      host: "t-nd.open-artifacts-staging.app",
      version: "0.278.0",
      run: "79101",
      sealedHookKey: expect.stringMatching(/^oa-seal-v1\./),
      storageState: "/tmp/t-nd-p1.json",
      noDomains: true,
    });
    expect(await main(["--slug", "t-nd", "--delete"], deps)).toBe(0);
  });

  it("parses --bus-as=owner|person1|person2, enforces flag guards, approves bus under the chosen signed-in person without leaking cookies", async () => {
    const def = fixtureRequest(["--slug", "t-ba", "--bus"], "r");
    expect(def.action).toBe("create");
    if (def.action === "create") expect(def.busAs).toBe("owner");

    for (const [argv, wantBusAs, wantPeople] of [
      [["--slug", "t-ba", "--bus", "--bus-as=owner"], "owner", 1],
      [["--slug", "t-ba", "--bus", "--bus-as", "owner"], "owner", 1],
      [["--slug", "t-ba", "--bus", "--bus-as=person1"], "person1", 1],
      [["--slug", "t-ba", "--bus", "--bus-as", "person1"], "person1", 1],
      [
        ["--slug", "t-ba", "--people=2", "--bus", "--bus-as=person2"],
        "person2",
        2,
      ],
      [
        ["--slug", "t-ba", "--bus", "--bus-as", "person2", "--people", "2"],
        "person2",
        2,
      ],
      [
        [
          "--slug",
          "t-ba",
          "--role=admin",
          "--people=2",
          "--bus",
          "--bus-as=person2",
        ],
        "person2",
        2,
      ],
    ] as const) {
      const req = fixtureRequest(argv, "r");
      expect(req.action).toBe("create");
      if (req.action === "create") {
        expect(req.bus).toBe(true);
        expect(req.busAs).toBe(wantBusAs);
        expect(req.people).toBe(wantPeople);
      }
    }

    for (const [bad, err] of [
      [["--slug", "t-ba", "--bus", "--bus-as"], "--bus-as expects"],
      [["--slug", "t-ba", "--bus", "--bus-as="], "--bus-as expects"],
      [["--slug", "t-ba", "--bus", "--bus-as=person3"], "--bus-as expects"],
      [["--slug", "t-ba", "--bus", "--bus-as=admin"], "--bus-as expects"],
      [
        ["--slug", "t-ba", "--bus", "--bus-as=owner", "--bus-as=person1"],
        "--bus-as given twice",
      ],
      [["--slug", "t-ba", "--bus-as=owner"], "--bus-as requires --bus"],
      [
        ["--slug", "t-ba", "--people=2", "--bus-as=person2"],
        "--bus-as requires --bus",
      ],
      [
        ["--slug", "t-ba", "--bus", "--bus-as=person2"],
        "--bus-as=person2 requires --people=2",
      ],
      [
        ["--slug", "t-ba", "--people=1", "--bus", "--bus-as=person2"],
        "--bus-as=person2 requires --people=2",
      ],
      [
        ["--slug", "t-ba", "--delete", "--bus-as=person1"],
        "--delete takes only",
      ],
    ] as const) {
      expect(() => fixtureRequest(bad, "r"), bad.join(" ")).toThrow(err);
    }

    const lines: string[] = [];
    let currentSlug = "";
    let sealedOut = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const slugArg = args.find((a) => a.startsWith("inputs[slug]="));
        if (slugArg) currentSlug = slugArg.slice("inputs[slug]=".length);
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) {
          sealedOut = sealFor(
            rec.slice("inputs[recipient_key]=".length),
            JSON.stringify({ hookKey: "plain-hk-ba" }),
          );
          return "81101\n";
        }
        return "81102\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        if (args[2] === "81101")
          return [
            "test-install-id: ibas00001234",
            "test-install-repo-id: 4242",
            `test-install-slug: ${currentSlug}`,
            `test-install-app-host: ${currentSlug}.open-artifacts-staging.app`,
            "test-install-version: 0.291.0",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
        return [
          "test-install-id: ibas00001234",
          `test-install-slug: ${currentSlug}`,
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const memberState = vi.fn();
    const memberSession = vi.fn(
      async (
        slug: string,
        _installId: string,
        _hookKey: string,
        _dir: string,
        opts?: { people?: 1 | 2; role?: "member" | "admin" },
      ) => {
        if (opts?.role === "admin") {
          return {
            storageState: `/tmp/${slug}-p1.json`,
            people:
              opts.people === 2
                ? [
                    {
                      email: "agent-member+admin@oa-redline-a.fyi",
                      role: "admin" as const,
                      storageState: `/tmp/${slug}-p1.json`,
                    },
                    {
                      email: "agent-member@oa-redline-a.fyi",
                      role: "member" as const,
                      storageState: `/tmp/${slug}-p2.json`,
                    },
                  ]
                : [
                    {
                      email: "agent-member+admin@oa-redline-a.fyi",
                      role: "admin" as const,
                      storageState: `/tmp/${slug}-p1.json`,
                    },
                  ],
            personCookies:
              opts.people === 2
                ? ["secret-admin-cookie", "secret-member-cookie"]
                : ["secret-admin-cookie"],
            ownerCookie: "secret-owner-cookie",
            mcpConfigs: [],
          };
        }
        return {
          storageState: `/tmp/${slug}-p1.json`,
          people:
            opts?.people === 2
              ? [
                  {
                    email: "agent-member@oa-redline-a.fyi",
                    role: "member" as const,
                    storageState: `/tmp/${slug}-p1.json`,
                  },
                  {
                    email: "agent-member+2@oa-redline-a.fyi",
                    role: "member" as const,
                    storageState: `/tmp/${slug}-p2.json`,
                  },
                ]
              : [
                  {
                    email: "agent-member@oa-redline-a.fyi",
                    role: "member" as const,
                    storageState: `/tmp/${slug}-p1.json`,
                  },
                ],
          personCookies:
            opts?.people === 2
              ? ["secret-p1-cookie", "secret-p2-cookie"]
              : ["secret-p1-cookie"],
          mcpConfigs: [],
        };
      },
    );
    const approveBus = vi.fn(async () => {});
    const spawnDocker = vi.fn((args: string[]) => {
      const proc = new EventEmitter() as ReturnType<Deps["spawnDocker"]>;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(proc, { stdout, stderr, kill: vi.fn() });
      queueMicrotask(() => {
        if (args.includes("login")) {
          const idx = args.indexOf("--instance");
          const instOrigin = idx >= 0 ? args[idx + 1] : "";
          stdout.write(
            [
              "oa-bus 0.291.0",
              "→  Open this URL on any machine:",
              `   ${instOrigin}/bus/approve`,
              "   │  AB12-CD34  │  Your code. Type it on the approval page.",
            ].join("\n"),
          );
        }
        proc.emit("close", 0);
      });
      return proc;
    });
    const deps: Deps = {
      gh,
      docker: vi.fn(async () => ""),
      spawnDocker,
      fetch: vi.fn(
        async () =>
          new Response('p.version==="0.291.0"&&p.integrity==="sha512-XYZ=="', {
            status: 200,
          }),
      ),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-ba",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
      memberState,
      memberSession,
      approveBus,
    };

    // Case 1: --people=2 --bus --bus-as=person2 pairs under person2's signed-in session.
    expect(
      await main(
        ["--slug", "t-ba2", "--people=2", "--bus", "--bus-as=person2"],
        deps,
      ),
    ).toBe(0);
    expect(memberState).not.toHaveBeenCalled();
    expect(approveBus).toHaveBeenLastCalledWith(
      "t-ba2",
      "ibas00001234",
      "plain-hk-ba",
      "AB12-CD34",
      deps.fetch,
      undefined,
      {
        expectedEmail: "agent-member+2@oa-redline-a.fyi",
        expectedRole: "member",
        sessionCookie: "secret-p2-cookie",
      },
    );
    expect(lines[0]).not.toContain("secret-p1-cookie");
    expect(lines[0]).not.toContain("secret-p2-cookie");
    const receipt2 = readFileSync(join(receiptBase, "t-ba2.json"), "utf8");
    expect(receipt2).not.toContain("secret-p1-cookie");
    expect(receipt2).not.toContain("secret-p2-cookie");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      slug: "t-ba2",
      bus: {
        ...busNames("t-ba2"),
        image: "oa-staging-bus:0.291.0",
        version: "0.291.0",
        as: "person2",
        email: "agent-member+2@oa-redline-a.fyi",
      },
    });
    expect(await main(["--slug", "t-ba2", "--delete"], deps)).toBe(0);

    // Case 2: --bus --bus-as=person1 with default --people=1 uses memberSession (not memberState).
    expect(
      await main(["--slug", "t-ba1", "--bus", "--bus-as=person1"], deps),
    ).toBe(0);
    expect(memberState).not.toHaveBeenCalled();
    expect(approveBus).toHaveBeenLastCalledWith(
      "t-ba1",
      "ibas00001234",
      "plain-hk-ba",
      "AB12-CD34",
      deps.fetch,
      undefined,
      {
        expectedEmail: "agent-member@oa-redline-a.fyi",
        expectedRole: "member",
        sessionCookie: "secret-p1-cookie",
      },
    );
    expect(JSON.parse(lines[2] ?? "{}")).toMatchObject({
      slug: "t-ba1",
      bus: {
        ...busNames("t-ba1"),
        as: "person1",
        email: "agent-member@oa-redline-a.fyi",
      },
    });
    expect(await main(["--slug", "t-ba1", "--delete"], deps)).toBe(0);

    // Case 3: --role=admin --people=2 --bus --bus-as=person2 pairs under person2 (member), not ownerCookie!
    expect(
      await main(
        [
          "--slug",
          "t-ba3",
          "--role=admin",
          "--people=2",
          "--bus",
          "--bus-as=person2",
        ],
        deps,
      ),
    ).toBe(0);
    expect(approveBus).toHaveBeenLastCalledWith(
      "t-ba3",
      "ibas00001234",
      "plain-hk-ba",
      "AB12-CD34",
      deps.fetch,
      undefined,
      {
        expectedEmail: "agent-member@oa-redline-a.fyi",
        expectedRole: "member",
        sessionCookie: "secret-member-cookie",
      },
    );
    expect(lines[4]).not.toContain("secret-owner-cookie");
    expect(lines[4]).not.toContain("secret-member-cookie");
    expect(JSON.parse(lines[4] ?? "{}")).toMatchObject({
      slug: "t-ba3",
      role: "admin",
      bus: {
        ...busNames("t-ba3"),
        as: "person2",
        email: "agent-member@oa-redline-a.fyi",
      },
    });
    expect(await main(["--slug", "t-ba3", "--delete"], deps)).toBe(0);

    // Case 4: missing or empty selected member cookie fails BEFORE Docker or bus approval.
    for (const [slug, argv, cookies] of [
      [
        "t-bamiss",
        ["--slug", "t-bamiss", "--people=2", "--bus", "--bus-as=person2"],
        undefined,
      ],
      [
        "t-baemp",
        ["--slug", "t-baemp", "--people=2", "--bus", "--bus-as=person2"],
        ["secret-p1-cookie", ""],
      ],
      ["t-baemp1", ["--slug", "t-baemp1", "--bus", "--bus-as=person1"], [""]],
    ] as const) {
      const noDocker = vi.fn(async () => "");
      const noSpawn = vi.fn();
      const noApprove = vi.fn(async () => {});
      const noBusFetch = vi.fn();
      const badDeps: Deps = {
        ...deps,
        docker: noDocker,
        spawnDocker: noSpawn as never,
        fetch: noBusFetch,
        approveBus: noApprove,
        memberSession: vi.fn(async (s) => ({
          storageState: `/tmp/${s}-p1.json`,
          people: [
            {
              email: "agent-member@oa-redline-a.fyi",
              role: "member" as const,
              storageState: `/tmp/${s}-p1.json`,
            },
            {
              email: "agent-member+2@oa-redline-a.fyi",
              role: "member" as const,
              storageState: `/tmp/${s}-p2.json`,
            },
          ],
          ...(cookies === undefined ? {} : { personCookies: [...cookies] }),
          mcpConfigs: [],
        })),
      };
      await expect(main(argv, badDeps)).rejects.toThrow(
        "fixture session cookie missing for --bus-as=",
      );
      expect(noDocker).not.toHaveBeenCalled();
      expect(noSpawn).not.toHaveBeenCalled();
      expect(noApprove).not.toHaveBeenCalled();
      expect(noBusFetch).not.toHaveBeenCalled();
      expect(
        JSON.parse(readFileSync(join(receiptBase, `${slug}.json`), "utf8"))
          .busRequested,
      ).toBeUndefined();
      expect(await main(["--slug", slug, "--delete"], badDeps)).toBe(0);
    }

    // Direct startFixtureBus guard: refuses missing/empty selected member cookie before fetch/Docker.
    const directFetch = vi.fn();
    const directDocker = vi.fn();
    const directSpawn = vi.fn();
    const directApprove = vi.fn();
    await expect(
      startFixtureBus(
        {
          slug: "t-ba4",
          installId: "ibas00001234",
          hookKey: "hk",
          fetcher: directFetch,
          busAs: "person2",
          busAuth: {
            expectedEmail: "agent-member+2@oa-redline-a.fyi",
            expectedRole: "member",
          },
        },
        {
          docker: directDocker,
          spawnDocker: directSpawn as never,
          approveBus: directApprove,
        },
      ),
    ).rejects.toThrow("non-empty sessionCookie is required");
    await expect(
      startFixtureBus(
        {
          slug: "t-ba4",
          installId: "ibas00001234",
          hookKey: "hk",
          fetcher: directFetch,
          busAs: "person2",
          busAuth: {
            expectedEmail: "agent-member+2@oa-redline-a.fyi",
            expectedRole: "member",
            sessionCookie: "",
          },
        },
        {
          docker: directDocker,
          spawnDocker: directSpawn as never,
          approveBus: directApprove,
        },
      ),
    ).rejects.toThrow("must be non-empty");
    expect(directFetch).not.toHaveBeenCalled();
    expect(directDocker).not.toHaveBeenCalled();
    expect(directSpawn).not.toHaveBeenCalled();
    expect(directApprove).not.toHaveBeenCalled();
  });
});

describe("fixture --hook comment-email readback (#3564 / #3565)", () => {
  let tmp: string;
  let receiptBase: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "oa-ti-hook-"));
    receiptBase = join(tmp, "receipts");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("fixtureRequest accepts only comment-email on t-* fixtures with @oa-redline-a.fyi addresses and refuses secret hooks or mixed flags", () => {
    expect(FIXTURE_HOOKS).toEqual(["comment-email"]);
    expect(fixtureTestEmail(" Vic+1@OA-REDLINE-A.FYI ")).toBe(
      "vic+1@oa-redline-a.fyi",
    );
    expect(
      fixtureRequest(
        [
          "--slug",
          "t-mail",
          "--hook",
          "comment-email",
          "--email",
          "Vic@OA-REDLINE-A.FYI",
        ],
        "rid",
      ),
    ).toEqual({
      action: "hook",
      slug: "t-mail",
      host: "t-mail.open-artifacts-staging.app",
      hook: "comment-email",
      email: "vic@oa-redline-a.fyi",
      body: { email: "vic@oa-redline-a.fyi" },
    });
    expect(
      fixtureRequest(
        [
          "--slug",
          "t-mail",
          "--hook=comment-email",
          "--email=vic+2@oa-redline-a.fyi",
        ],
        "rid",
      ),
    ).toEqual({
      action: "hook",
      slug: "t-mail",
      host: "t-mail.open-artifacts-staging.app",
      hook: "comment-email",
      email: "vic+2@oa-redline-a.fyi",
      body: { email: "vic+2@oa-redline-a.fyi" },
    });

    // Non-t- slugs refused.
    for (const badSlug of ["rl-agents", "customer1", "prod"]) {
      expect(() =>
        fixtureRequest(
          [
            "--slug",
            badSlug,
            "--hook",
            "comment-email",
            "--email",
            "vic@oa-redline-a.fyi",
          ],
          "rid",
        ),
      ).toThrow("t- staging fixture slug");
    }

    // Secret-bearing or unknown hooks refused.
    for (const badHook of [
      "session",
      "otp",
      "otp-latest",
      "oauth-client",
      "audit",
      "../session",
      "",
    ]) {
      expect(() =>
        fixtureRequest(
          [
            "--slug",
            "t-mail",
            "--hook",
            badHook,
            "--email",
            "vic@oa-redline-a.fyi",
          ],
          "rid",
        ),
      ).toThrow("--hook");
    }

    // Missing or off-domain emails refused.
    expect(() =>
      fixtureRequest(["--slug", "t-mail", "--hook", "comment-email"], "rid"),
    ).toThrow("--email");
    for (const badEmail of [
      "vic@gmail.com",
      "vic@open-artifacts.app",
      "vic@oa-redline-a.fyi.evil.test",
      "a@b@oa-redline-a.fyi",
      "bad email@oa-redline-a.fyi",
      "@oa-redline-a.fyi",
      "",
    ]) {
      expect(() =>
        fixtureRequest(
          ["--slug", "t-mail", "--hook", "comment-email", "--email", badEmail],
          "rid",
        ),
      ).toThrow("--email");
    }

    // Duplicate flags and --email without --hook refused.
    expect(() =>
      fixtureRequest(
        [
          "--slug",
          "t-mail",
          "--hook",
          "comment-email",
          "--hook",
          "comment-email",
          "--email",
          "vic@oa-redline-a.fyi",
        ],
        "rid",
      ),
    ).toThrow("--hook given twice");
    expect(() =>
      fixtureRequest(
        [
          "--slug",
          "t-mail",
          "--hook",
          "comment-email",
          "--email",
          "a@oa-redline-a.fyi",
          "--email",
          "b@oa-redline-a.fyi",
        ],
        "rid",
      ),
    ).toThrow("--email given twice");
    expect(() =>
      fixtureRequest(
        ["--slug", "t-mail", "--email", "vic@oa-redline-a.fyi"],
        "rid",
      ),
    ).toThrow("--email is only valid with --hook");

    // Mixing --hook with create/delete flags refused.
    for (const extra of [
      ["--delete"],
      ["--install-id", "iabcdefgh234"],
      ["--version", "0.301.1"],
      ["--bus"],
      ["--bus-as", "person1"],
      ["--mcp"],
      ["--people=2"],
      ["--role", "admin"],
      ["--no-domains"],
    ]) {
      expect(() =>
        fixtureRequest(
          [
            "--slug",
            "t-mail",
            "--hook",
            "comment-email",
            "--email",
            "vic@oa-redline-a.fyi",
            ...extra,
          ],
          "rid",
        ),
      ).toThrow();
    }
  });

  it("readFixtureCommentEmail checks /healthz first, strips extra server fields, distinguishes no_email from rejected 404, and never sends hookKey on health mismatch", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const okHealth = () =>
      new Response(
        JSON.stringify({
          ok: true,
          testHooks: true,
          installId: "imail0000123",
        }),
        { status: 200 },
      );

    // 200: returns allowlisted fields only (drops unexpected extra/secret keys).
    const foundFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "https://t-mail.open-artifacts-staging.app/healthz")
        return okHealth();
      if (
        url ===
        "https://t-mail.open-artifacts-staging.app/__test/comment-email/latest"
      )
        return new Response(
          JSON.stringify({
            email: "vic@oa-redline-a.fyi",
            reason: "mention",
            artifactId: "art-1",
            threadId: "thr-1",
            at: 1_732_975_000_000,
            leakedSecret: "must-never-appear",
          }),
          { status: 200 },
        );
      throw new Error(`unexpected ${url}`);
    });
    const found = await readFixtureCommentEmail({
      slug: "t-mail",
      installId: "imail0000123",
      hookKey: "hk-secret-value",
      email: "Vic@OA-REDLINE-A.FYI",
      fetcher: foundFetch,
    });
    expect(found).toEqual({
      found: true,
      latest: {
        email: "vic@oa-redline-a.fyi",
        reason: "mention",
        artifactId: "art-1",
        threadId: "thr-1",
        at: 1_732_975_000_000,
      },
    });
    expect(JSON.stringify(found)).not.toContain("must-never-appear");
    expect(JSON.stringify(found)).not.toContain("hk-secret-value");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: {
        origin: "https://t-mail.open-artifacts-staging.app",
        "content-type": "application/json",
        authorization: "Bearer hk-secret-value",
      },
      body: JSON.stringify({ email: "vic@oa-redline-a.fyi" }),
    });

    // Authenticated 404 with reason: no_email -> found: false, latest: null.
    const noEmailFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith("/healthz")) return okHealth();
      return new Response(
        JSON.stringify({
          error: { code: "not_found", details: { reason: "no_email" } },
        }),
        { status: 404 },
      );
    });
    expect(
      await readFixtureCommentEmail({
        slug: "t-mail",
        installId: "imail0000123",
        hookKey: "hk-secret-value",
        email: "vic@oa-redline-a.fyi",
        fetcher: noEmailFetch,
      }),
    ).toEqual({ found: false, latest: null });

    // Uniform 404 (wrong hook key or hooks disabled) must fail, never report found: false.
    const uniform404Fetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith("/healthz")) return okHealth();
      return new Response(JSON.stringify({ error: { code: "not_found" } }), {
        status: 404,
      });
    });
    await expect(
      readFixtureCommentEmail({
        slug: "t-mail",
        installId: "imail0000123",
        hookKey: "hk-secret-value",
        email: "vic@oa-redline-a.fyi",
        fetcher: uniform404Fetch,
      }),
    ).rejects.toThrow("hook key rejected or test hooks disabled");

    // Authenticated refusal like bad_route fails loudly without leaking hookKey.
    const badRouteFetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith("/healthz")) return okHealth();
      return new Response(
        JSON.stringify({
          error: { code: "not_found", details: { reason: "bad_route" } },
        }),
        { status: 404 },
      );
    });
    await expect(
      readFixtureCommentEmail({
        slug: "t-mail",
        installId: "imail0000123",
        hookKey: "hk-secret-value",
        email: "vic@oa-redline-a.fyi",
        fetcher: badRouteFetch,
      }),
    ).rejects.toThrow("refused: bad_route");

    // Mismatched email or 500 fails cleanly without leaking hookKey.
    const wrongEmailFetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith("/healthz")) return okHealth();
      return new Response(
        JSON.stringify({
          email: "other@oa-redline-a.fyi",
          reason: "mention",
          artifactId: "art-1",
          threadId: "thr-1",
          at: 1_732_975_000_000,
        }),
        { status: 200 },
      );
    });
    await expect(
      readFixtureCommentEmail({
        slug: "t-mail",
        installId: "imail0000123",
        hookKey: "hk-secret-value",
        email: "vic@oa-redline-a.fyi",
        fetcher: wrongEmailFetch,
      }),
    ).rejects.toThrow("malformed response");

    const err500Fetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith("/healthz")) return okHealth();
      return new Response("boom", { status: 500 });
    });
    await expect(
      readFixtureCommentEmail({
        slug: "t-mail",
        installId: "imail0000123",
        hookKey: "hk-secret-value",
        email: "vic@oa-redline-a.fyi",
        fetcher: err500Fetch,
      }),
    ).rejects.toThrow("HTTP 500");

    // Health mismatch refuses BEFORE sending Authorization: Bearer <hookKey>.
    const mismatchCalls: string[] = [];
    const mismatchFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      mismatchCalls.push(url);
      return new Response(
        JSON.stringify({
          ok: true,
          testHooks: true,
          installId: "iother000999",
        }),
        { status: 200 },
      );
    });
    await expect(
      readFixtureCommentEmail({
        slug: "t-mail",
        installId: "imail0000123",
        hookKey: "hk-secret-value",
        email: "vic@oa-redline-a.fyi",
        fetcher: mismatchFetch,
      }),
    ).rejects.toThrow("fixture identity mismatch");
    expect(mismatchCalls).toEqual([
      "https://t-mail.open-artifacts-staging.app/healthz",
    ]);
  });

  it("main create -> --hook comment-email -> --delete purges hook key on teardown and prints zero secrets", async () => {
    const lines: string[] = [];
    let sealedOut = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) {
          const pub = rec.slice("inputs[recipient_key]=".length);
          sealedOut = sealFor(
            pub,
            JSON.stringify({ hookKey: "plain-hk-comment-42" }),
          );
        }
        return "99101\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        if (sealedOut) {
          const log = [
            "test-install-id: ihook0000123",
            "test-install-repo-id: 4242",
            "test-install-slug: t-hook",
            "test-install-app-host: t-hook.open-artifacts-staging.app",
            "test-install-version: 0.301.1",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
          sealedOut = "";
          return log;
        }
        return [
          "test-install-id: ihook0000123",
          "test-install-slug: t-hook",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const docker = vi.fn(async () => "");
    let commentEmailSent = true;
    const hookFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://t-hook.open-artifacts-staging.app/healthz") {
        return new Response(
          JSON.stringify({
            ok: true,
            testHooks: true,
            installId: "ihook0000123",
          }),
          { status: 200 },
        );
      }
      if (
        url ===
        "https://t-hook.open-artifacts-staging.app/__test/comment-email/latest"
      ) {
        expect((init?.headers as Record<string, string>)?.authorization).toBe(
          "Bearer plain-hk-comment-42",
        );
        if (!commentEmailSent) {
          return new Response(
            JSON.stringify({
              error: { code: "not_found", details: { reason: "no_email" } },
            }),
            { status: 404 },
          );
        }
        return new Response(
          JSON.stringify({
            email: "vic@oa-redline-a.fyi",
            reason: "mention",
            artifactId: "art-3564",
            threadId: "thr-3564",
            at: 1_732_975_123_000,
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const deps: Deps = {
      gh,
      docker,
      spawnDocker: vi.fn(),
      fetch: hookFetch,
      now: () => 1_700_000_000_000,
      requestId: () => "rid-hook-1",
      tmp,
      receiptBase,
      log: (l) => lines.push(l),
      memberState: vi.fn(async () => "/tmp/hook-state.json"),
    };

    expect(await main(["--slug", "t-hook"], deps)).toBe(0);
    const receiptFile = join(receiptBase, "t-hook.json");
    expect(statSync(receiptFile).mode & 0o777).toBe(0o600);
    const rawReceipt = readFileSync(receiptFile, "utf8");
    expect(rawReceipt).not.toContain("plain-hk-comment-42");
    const parsedReceipt = JSON.parse(rawReceipt) as {
      hook?: { sealed?: string; recipientPrivateKeyPkcs8?: string };
    };
    expect(parsedReceipt.hook?.sealed).toMatch(/^oa-seal-v1\./);
    expect(parsedReceipt.hook?.recipientPrivateKeyPkcs8).toMatch(
      /^[A-Za-z0-9_-]+$/,
    );
    expect(lines[0]).not.toContain("plain-hk-comment-42");
    expect(lines[0]).not.toContain(
      parsedReceipt.hook?.recipientPrivateKeyPkcs8 as string,
    );

    // --hook runs directly against the fixture with zero gh/docker calls.
    const ghCallsAfterCreate = gh.mock.calls.length;
    expect(
      await main(
        [
          "--slug",
          "t-hook",
          "--hook",
          "comment-email",
          "--email",
          "vic@oa-redline-a.fyi",
        ],
        deps,
      ),
    ).toBe(0);
    expect(gh.mock.calls.length).toBe(ghCallsAfterCreate);
    expect(docker).not.toHaveBeenCalled();
    expect(JSON.parse(lines[1] ?? "{}")).toEqual({
      slug: "t-hook",
      installId: "ihook0000123",
      host: "t-hook.open-artifacts-staging.app",
      hook: "comment-email",
      email: "vic@oa-redline-a.fyi",
      found: true,
      latest: {
        email: "vic@oa-redline-a.fyi",
        reason: "mention",
        artifactId: "art-3564",
        threadId: "thr-3564",
        at: 1_732_975_123_000,
      },
    });
    expect(lines[1]).not.toContain("plain-hk-comment-42");
    expect(lines[1]).not.toContain(
      parsedReceipt.hook?.recipientPrivateKeyPkcs8 as string,
    );
    expect(lines[1]).not.toContain(parsedReceipt.hook?.sealed as string);

    // Authenticated no_email returns exit 0 with found: false, latest: null.
    commentEmailSent = false;
    expect(
      await main(
        [
          "--slug",
          "t-hook",
          "--hook=comment-email",
          "--email=vic@oa-redline-a.fyi",
        ],
        deps,
      ),
    ).toBe(0);
    expect(JSON.parse(lines[2] ?? "{}")).toEqual({
      slug: "t-hook",
      installId: "ihook0000123",
      host: "t-hook.open-artifacts-staging.app",
      hook: "comment-email",
      email: "vic@oa-redline-a.fyi",
      found: false,
      latest: null,
    });

    // --delete purges both the remote install and local receipt; subsequent --hook fails.
    expect(await main(["--slug", "t-hook", "--delete"], deps)).toBe(0);
    expect(existsSync(receiptFile)).toBe(false);
    await expect(
      main(
        [
          "--slug",
          "t-hook",
          "--hook",
          "comment-email",
          "--email",
          "vic@oa-redline-a.fyi",
        ],
        deps,
      ),
    ).rejects.toThrow("no saved receipt for t-hook");
  });

  it("strips hook unseal material on remote purge even if local Docker cleanup fails, and refuses legacy, loose-mode, or symlinked receipts", async () => {
    const receiptFile = join(receiptBase, "t-purge.json");
    let sealedOut = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) {
          const pub = rec.slice("inputs[recipient_key]=".length);
          sealedOut = sealFor(pub, JSON.stringify({ hookKey: "plain-hk-p" }));
        }
        return "99102\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        if (sealedOut) {
          const log = [
            "test-install-id: ipurg0000123",
            "test-install-repo-id: 4242",
            "test-install-slug: t-purge",
            "test-install-app-host: t-purge.open-artifacts-staging.app",
            "test-install-version: 0.301.1",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
          sealedOut = "";
          return log;
        }
        return [
          "test-install-id: ipurg0000123",
          "test-install-slug: t-purge",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const noFetch = vi.fn();
    let failDockerRm = true;
    const deps: Deps = {
      gh,
      docker: vi.fn(async (...args: string[]) => {
        if (args[0] === "rm" && failDockerRm)
          throw Object.assign(new Error("exit 1"), {
            stderr: "daemon busy",
          });
        return "";
      }),
      spawnDocker: vi.fn(),
      fetch: noFetch,
      now: () => 1_700_000_000_000,
      requestId: () => "rid-purge-1",
      tmp,
      receiptBase,
      log: () => {},
      memberState: vi.fn(async () => "/tmp/p-state.json"),
    };

    expect(await main(["--slug", "t-purge"], deps)).toBe(0);
    // Simulate a fixture that requested Docker bus so --delete hits docker rm.
    const before = JSON.parse(readFileSync(receiptFile, "utf8")) as Record<
      string,
      unknown
    >;
    writeFileSync(
      receiptFile,
      `${JSON.stringify({ ...before, busRequested: true }, null, 2)}\n`,
    );
    chmodSync(receiptFile, 0o600);

    await expect(main(["--slug", "t-purge", "--delete"], deps)).rejects.toThrow(
      "daemon busy",
    );
    // Remote purge succeeded: hook material must already be stripped from the retained receipt.
    const retained = JSON.parse(readFileSync(receiptFile, "utf8")) as Record<
      string,
      unknown
    >;
    expect(retained.remotePurged).toBe(true);
    expect(retained.hook).toBeUndefined();
    await expect(
      main(
        [
          "--slug",
          "t-purge",
          "--hook",
          "comment-email",
          "--email",
          "vic@oa-redline-a.fyi",
        ],
        deps,
      ),
    ).rejects.toThrow("already been purged");
    expect(noFetch).not.toHaveBeenCalled();

    // Retry cleanup succeeds and deletes the receipt file.
    failDockerRm = false;
    expect(await main(["--slug", "t-purge", "--delete"], deps)).toBe(0);
    expect(existsSync(receiptFile)).toBe(false);

    // Legacy receipt without `hook` fails cleanly with zero fetch calls.
    const legacyFile = join(receiptBase, "t-legacy.json");
    const { hook: _drop, ...legacyObj } = before;
    writeFileSync(
      legacyFile,
      `${JSON.stringify({ ...legacyObj, slug: "t-legacy", host: "t-legacy.open-artifacts-staging.app" })}\n`,
      { mode: 0o600 },
    );
    chmodSync(legacyFile, 0o600);
    await expect(
      main(
        [
          "--slug",
          "t-legacy",
          "--hook",
          "comment-email",
          "--email",
          "vic@oa-redline-a.fyi",
        ],
        deps,
      ),
    ).rejects.toThrow("no saved hook key");
    expect(noFetch).not.toHaveBeenCalled();

    // Group/world-readable receipt (0644) is refused before any network call.
    chmodSync(legacyFile, 0o644);
    await expect(
      main(
        [
          "--slug",
          "t-legacy",
          "--hook",
          "comment-email",
          "--email",
          "vic@oa-redline-a.fyi",
        ],
        deps,
      ),
    ).rejects.toThrow("0600");
    expect(noFetch).not.toHaveBeenCalled();

    // Symlinked receipt is refused (O_NOFOLLOW) before any network call.
    const targetFile = join(tmp, "target.json");
    writeFileSync(targetFile, "{}\n", { mode: 0o600 });
    chmodSync(targetFile, 0o600);
    const linkFile = join(receiptBase, "t-link.json");
    symlinkSync(targetFile, linkFile);
    await expect(
      main(
        [
          "--slug",
          "t-link",
          "--hook",
          "comment-email",
          "--email",
          "vic@oa-redline-a.fyi",
        ],
        deps,
      ),
    ).rejects.toThrow();
    expect(noFetch).not.toHaveBeenCalled();
  });
});

describe("fixture --guest signed-in storageState (#751)", () => {
  describe("fixtureRequest --guest", () => {
    it("requires --slug and --artifact and defaults --share-role to viewer", () => {
      expect(
        fixtureRequest(
          ["--slug", "t-g", "--guest", "--artifact", "art-1"],
          "r",
        ),
      ).toEqual({
        action: "guest",
        slug: "t-g",
        host: "t-g.open-artifacts-staging.app",
        artifactId: "art-1",
        shareRole: "viewer",
      });
      expect(
        fixtureRequest(
          [
            "--slug",
            "t-g",
            "--guest",
            "--artifact=art-1",
            "--share-role=commenter",
          ],
          "r",
        ),
      ).toMatchObject({
        action: "guest",
        artifactId: "art-1",
        shareRole: "commenter",
      });
      expect(
        fixtureRequest(
          [
            "--guest",
            "--artifact",
            "art-1",
            "--share-role",
            "editor",
            "--slug",
            "t-g",
          ],
          "r",
        ),
      ).toMatchObject({ action: "guest", shareRole: "editor" });
      expect(FIXTURE_SHARE_ROLES).toEqual(["viewer", "commenter", "editor"]);
    });

    it("rejects a missing or empty --artifact and non-t- slugs", () => {
      expect(() => fixtureRequest(["--slug", "t-g", "--guest"], "r")).toThrow(
        "--guest requires --artifact",
      );
      expect(() =>
        fixtureRequest(["--slug", "t-g", "--guest", "--artifact", ""], "r"),
      ).toThrow("--guest requires --artifact");
      expect(() =>
        fixtureRequest(["--guest", "--artifact", "art-1"], "r"),
      ).toThrow("t- staging fixture slug");
      expect(() =>
        fixtureRequest(
          ["--slug", "rl-agents", "--guest", "--artifact", "art-1"],
          "r",
        ),
      ).toThrow("t- staging fixture slug");
    });

    it("validates --share-role and rejects unknown roles", () => {
      for (const bad of [
        [
          "--slug",
          "t-g",
          "--guest",
          "--artifact",
          "art-1",
          "--share-role",
          "owner",
        ],
        [
          "--slug",
          "t-g",
          "--guest",
          "--artifact",
          "art-1",
          "--share-role",
          "manager",
        ],
        ["--slug", "t-g", "--guest", "--artifact", "art-1", "--share-role="],
        ["--slug", "t-g", "--guest", "--artifact", "art-1", "--share-role", ""],
      ])
        expect(() => fixtureRequest(bad, "r"), bad.join(" ")).toThrow(
          "--share-role expects viewer, commenter, or editor",
        );
    });

    it("rejects --guest with any other action flag, duplicate flags, and stray --artifact/--share-role", () => {
      for (const extra of [
        ["--delete"],
        ["--install-id", "iabcdefgh234"],
        ["--version", "0.301.1"],
        ["--bus"],
        ["--bus-as", "person1"],
        ["--mcp"],
        ["--people=2"],
        ["--role", "admin"],
        ["--no-domains"],
        ["--hook", "comment-email", "--email", "a@oa-redline-a.fyi"],
        ["--email", "a@oa-redline-a.fyi"],
      ]) {
        expect(() =>
          fixtureRequest(
            ["--slug", "t-g", "--guest", "--artifact", "art-1", ...extra],
            "r",
          ),
        ).toThrow();
      }
      expect(() =>
        fixtureRequest(
          ["--slug", "t-g", "--guest", "--guest", "--artifact", "art-1"],
          "r",
        ),
      ).toThrow("--guest given twice");
      expect(() =>
        fixtureRequest(
          ["--slug", "t-g", "--guest", "--artifact", "a", "--artifact", "b"],
          "r",
        ),
      ).toThrow("--artifact given twice");
      expect(() =>
        fixtureRequest(
          [
            "--slug",
            "t-g",
            "--guest",
            "--artifact",
            "art-1",
            "--share-role",
            "viewer",
            "--share-role",
            "editor",
          ],
          "r",
        ),
      ).toThrow("--share-role given twice");
      expect(() =>
        fixtureRequest(["--slug", "t-g", "--artifact", "art-1"], "r"),
      ).toThrow("--artifact and --share-role are only valid with --guest");
      expect(() =>
        fixtureRequest(["--slug", "t-g", "--share-role", "viewer"], "r"),
      ).toThrow("--artifact and --share-role are only valid with --guest");
    });
  });

  describe("fetchLatestOtp code-request cap", () => {
    const origin = "https://t-cap.open-artifacts-staging.app";
    const email = "agent-member+guest@oa-redline-a.fyi";
    const noCode = (outcome: string) =>
      new Response(
        JSON.stringify({
          error: { code: "not_found", details: { reason: "no_code", outcome } },
        }),
        { status: 404 },
      );

    it("fails at once with a clear message naming the 3-codes/10m cap", async () => {
      const fetcher = vi.fn(async () => noCode("capped"));
      await expect(
        fetchLatestOtp(fetcher, origin, email, "hk-secret"),
      ).rejects.toThrow("3 codes per email+IP per 10 minutes");
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("fails at once on a final non-pending outcome without hanging", async () => {
      const fetcher = vi.fn(async () => noCode("expired"));
      await expect(
        fetchLatestOtp(fetcher, origin, email, "hk-secret"),
      ).rejects.toThrow("no OTP (expired)");
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("bounded-poll retries pending, then fails clearly when no fresh OTP arrives", async () => {
      const fetcher = vi.fn(async () => noCode("pending"));
      await expect(
        fetchLatestOtp(fetcher, origin, email, "hk-secret"),
      ).rejects.toThrow("remained pending");
      expect(fetcher).toHaveBeenCalledTimes(4);
    });

    it("returns a valid 8-digit code", async () => {
      const fetcher = vi.fn(
        async () =>
          new Response(JSON.stringify({ code: "12345678" }), { status: 200 }),
      );
      await expect(
        fetchLatestOtp(fetcher, origin, email, "hk-secret"),
      ).resolves.toBe("12345678");
    });
  });

  it("fixtureGuestSession shares as owner, signs the guest in, writes a 0600 state, and never writes the hook key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-ti-guest-"));
    const host = "t-guest.open-artifacts-staging.app";
    const origin = `https://${host}`;
    const codes = new Map<string, string>([
      [FIXTURE_OWNER_EMAIL, "11112222"],
      [FIXTURE_GUEST_EMAIL, "33334444"],
    ]);
    const cookiesByEmail = new Map<string, string>([
      [FIXTURE_OWNER_EMAIL, "sess-owner"],
      [FIXTURE_GUEST_EMAIL, "sess-guest"],
    ]);
    const identityByCookie = new Map<string, { email: string; role: string }>([
      ["sess-owner", { email: FIXTURE_OWNER_EMAIL, role: "owner" }],
      ["sess-guest", { email: FIXTURE_GUEST_EMAIL, role: "guest" }],
    ]);
    const shareCalls: { email: string; role: string; cookie: string }[] = [];
    const otpEmails: string[] = [];

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === `${origin}/healthz`)
          return Response.json({
            ok: true,
            testHooks: true,
            installId: "iguest000123",
          });
        if (url === `${origin}/__test/otp/latest`) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            email: string;
          };
          otpEmails.push(body.email);
          return Response.json({ code: codes.get(body.email) });
        }
        if (url === `${origin}/api/v1/artifacts/art-1/shares`) {
          expect(init?.method).toBe("PUT");
          expect(headers.get("cookie")).toBe(`${COOKIE}=sess-owner`);
          expect(headers.get("x-oa-request")).toBe("1");
          expect(headers.get("origin")).toBe(origin);
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            email: string;
            role: string;
          };
          shareCalls.push({
            email: body.email,
            role: body.role,
            cookie: headers.get("cookie") ?? "",
          });
          return Response.json({
            email: body.email,
            role: body.role,
            createdAt: new Date().toISOString(),
            emailed: false,
          });
        }
        if (url === `${origin}/api/v1/me`) {
          const cookieVal = (headers.get("cookie") ?? "").replace(
            `${COOKIE}=`,
            "",
          );
          return Response.json({
            user: identityByCookie.get(cookieVal),
            auth: {
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    );

    const contextsCreated: number[] = [];
    const contextsClosed: number[] = [];
    const browserClose = vi.fn(async () => {});
    const launch = vi.fn(async () => ({
      close: browserClose,
      newContext: vi.fn(async () => {
        const idx = contextsCreated.length + 1;
        contextsCreated.push(idx);
        let typedEmail = "";
        let typedCode = "";
        return {
          close: vi.fn(async () => {
            contextsClosed.push(idx);
          }),
          storageState: vi.fn(async () => ({
            cookies: [
              {
                name: COOKIE,
                value: cookiesByEmail.get(typedEmail) ?? "",
                domain: host,
                path: "/",
                expires: Math.floor(Date.now() / 1000) + 3600,
                httpOnly: true,
                secure: true,
                sameSite: "Lax" as const,
              },
            ],
            origins: [],
          })),
          newPage: vi.fn(async () => ({
            mainFrame: () => ({}),
            route: vi.fn(async () => {}),
            goto: vi.fn(async () => {}),
            locator: (sel: string) => ({
              count: async () => 0,
              fill: async (val: string) => {
                if (sel.includes("email")) typedEmail = val;
                if (sel.includes("one-time-code")) typedCode = val;
              },
            }),
            waitForFunction: vi.fn(async () => {}),
            waitForResponse: vi.fn(
              async (
                pred: (r: {
                  url: () => string;
                  request: () => { method: () => string };
                }) => boolean,
              ) => {
                const isReq = pred({
                  url: () => `${origin}/auth/code/request`,
                  request: () => ({ method: () => "POST" }),
                });
                if (isReq) return { status: () => 202, ok: () => true };
                expect(typedCode).toBe(codes.get(typedEmail));
                return { status: () => 200, ok: () => true };
              },
            ),
            getByRole: () => ({ click: vi.fn(async () => {}) }),
          })),
        };
      }),
    }));

    try {
      const res = await fixtureGuestSession(
        "t-guest",
        "iguest000123",
        "hk-guest-secret",
        dir,
        {
          artifactId: "art-1",
          fetcher,
          launch: launch as never,
        },
      );
      expect(shareCalls).toEqual([
        {
          email: FIXTURE_GUEST_EMAIL,
          role: "viewer",
          cookie: `${COOKIE}=sess-owner`,
        },
      ]);
      expect(otpEmails).toEqual([FIXTURE_OWNER_EMAIL, FIXTURE_GUEST_EMAIL]);
      expect(contextsCreated).toEqual([1, 2]);
      expect(contextsClosed).toEqual([1, 2]);
      expect(browserClose).toHaveBeenCalledTimes(1);
      expect(res).toEqual({
        email: FIXTURE_GUEST_EMAIL,
        role: "guest",
        storageState: expect.stringContaining("storage-state.json"),
        shareRole: "viewer",
        artifactId: "art-1",
      });
      expect(existsSync(res.storageState)).toBe(true);
      expect(statSync(res.storageState).mode & 0o777).toBe(0o600);
      const state = JSON.parse(readFileSync(res.storageState, "utf8")) as {
        cookies: { value: string }[];
      };
      expect(state.cookies[0]?.value).toBe("sess-guest");
      expect(readFileSync(res.storageState, "utf8")).not.toContain(
        "hk-guest-secret",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fixtureGuestSession validates its inputs before any network call", async () => {
    const fetcher = vi.fn();
    const launch = vi.fn();
    await expect(
      fixtureGuestSession("t-guest", "iguest000123", "hk", "unused", {
        artifactId: "",
        fetcher,
        launch: launch as never,
      }),
    ).rejects.toThrow("--artifact expects a non-empty artifact id");
    await expect(
      fixtureGuestSession("t-guest", "iguest000123", "hk", "unused", {
        artifactId: "art-1",
        shareRole: "manager" as never,
        fetcher,
        launch: launch as never,
      }),
    ).rejects.toThrow("--share-role expects viewer, commenter, or editor");
    expect(fetcher).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("main --guest signs in on an existing fixture, never leaks the hook key, and --delete removes the guest state", async () => {
    const lines: string[] = [];
    const receiptBase = join(tmpdir(), `oa-ti-guest-receipts-${Date.now()}`);
    let sealedOut = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api") {
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec)
          sealedOut = sealFor(
            rec.slice("inputs[recipient_key]=".length),
            JSON.stringify({ hookKey: "plain-hk-guest" }),
          );
        return "99101\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        if (sealedOut) {
          const log = [
            "test-install-id: iguest000123",
            "test-install-repo-id: 4242",
            "test-install-slug: t-guest",
            "test-install-app-host: t-guest.open-artifacts-staging.app",
            "test-install-version: 0.301.1",
            "test-install-create-job: job-c1",
            "test-install-creds-job: job-k1",
            `test-install-sealed: ${sealedOut}`,
          ].join("\n");
          sealedOut = "";
          return log;
        }
        return [
          "test-install-id: iguest000123",
          "test-install-slug: t-guest",
          "test-install-purged: true",
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });
    const guestDir = mkdtempSync(join(tmpdir(), "oa-test-member-"));
    const guestFile = join(guestDir, "storage-state.json");
    writeFileSync(guestFile, "{}", { mode: 0o600 });
    chmodSync(guestFile, 0o600);
    const guestSession = vi.fn(
      async (
        _slug: string,
        _installId: string,
        hk: string,
        _dir: string,
        opts?: { artifactId: string; shareRole?: string },
      ) => {
        expect(hk).toBe("plain-hk-guest");
        expect(opts).toMatchObject({
          artifactId: "art-1",
          shareRole: "viewer",
        });
        return {
          email: FIXTURE_GUEST_EMAIL,
          role: "guest" as const,
          storageState: guestFile,
          shareRole: "viewer" as const,
          artifactId: "art-1",
        };
      },
    );
    const deps: Deps = {
      gh,
      docker: vi.fn(async () => ""),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-guest",
      tmp: tmpdir(),
      receiptBase,
      log: (l) => lines.push(l),
      memberState: vi.fn(async () => "/tmp/fake-state.json"),
      guestSession,
    };

    try {
      expect(await main(["--slug", "t-guest"], deps)).toBe(0);
      expect(
        await main(
          ["--slug", "t-guest", "--guest", "--artifact", "art-1"],
          deps,
        ),
      ).toBe(0);
      expect(JSON.parse(lines[1] ?? "{}")).toEqual({
        email: FIXTURE_GUEST_EMAIL,
        role: "guest",
        storageState: guestFile,
      });
      expect(lines[1]).not.toContain("plain-hk-guest");
      const receiptFile = join(receiptBase, "t-guest.json");
      const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as {
        guest?: { storageState: string };
      };
      expect(receipt.guest?.storageState).toBe(guestFile);
      expect(readFileSync(receiptFile, "utf8")).not.toContain("plain-hk-guest");

      // Missing fixture refuses before any guest call.
      await expect(
        main(["--slug", "t-nope", "--guest", "--artifact", "art-1"], deps),
      ).rejects.toThrow("no saved receipt for t-nope");

      expect(await main(["--slug", "t-guest", "--delete"], deps)).toBe(0);
      expect(existsSync(guestFile)).toBe(false);
      expect(existsSync(guestDir)).toBe(false);
      expect(existsSync(receiptFile)).toBe(false);
    } finally {
      rmSync(receiptBase, { recursive: true, force: true });
      rmSync(guestDir, { recursive: true, force: true });
    }
  });

  describe("fixtureRequest --sessions", () => {
    it("parses --sessions with defaults and optional --no-domains, --role, --people, --mcp", () => {
      expect(fixtureRequest(["--slug", "t-s", "--sessions"], "r")).toEqual({
        action: "sessions",
        slug: "t-s",
        host: "t-s.open-artifacts-staging.app",
        mcp: 0,
        people: 1,
        role: "member",
        noDomains: false,
      });
      expect(
        fixtureRequest(
          [
            "--slug",
            "t-s",
            "--sessions",
            "--no-domains",
            "--role",
            "admin",
            "--people=2",
            "--mcp=2",
          ],
          "r",
        ),
      ).toEqual({
        action: "sessions",
        slug: "t-s",
        host: "t-s.open-artifacts-staging.app",
        mcp: 2,
        people: 2,
        role: "admin",
        noDomains: true,
      });
    });

    it("rejects incompatible flags, duplicate --sessions, and non-t- slugs", () => {
      for (const extra of [
        ["--delete"],
        ["--install-id", "iabcdefgh234"],
        ["--version", "0.338.3"],
        ["--bus"],
        ["--bus-as", "person1"],
        ["--hook", "comment-email", "--email", "a@oa-redline-a.fyi"],
        ["--email", "a@oa-redline-a.fyi"],
        ["--guest", "--artifact", "art-1"],
        ["--artifact", "art-1"],
        ["--share-role", "viewer"],
      ]) {
        expect(() =>
          fixtureRequest(["--slug", "t-s", "--sessions", ...extra], "r"),
        ).toThrow();
      }
      expect(() =>
        fixtureRequest(["--slug", "t-s", "--sessions", "--sessions"], "r"),
      ).toThrow("--sessions given twice");
      expect(() => fixtureRequest(["--sessions"], "r")).toThrow(
        "t- staging fixture slug",
      );
      expect(() =>
        fixtureRequest(["--slug", "rl-agents", "--sessions"], "r"),
      ).toThrow("t- staging fixture slug");
    });
  });

  it("main --sessions re-runs people sign-in, storageState export, and --mcp against an existing receipt without creating a new install", async () => {
    const receiptBase = mkdtempSync(join(tmpdir(), "oa-ti-sess-rcpt-"));
    const mcpBase = mkdtempSync(join(tmpdir(), "oa-ti-sess-mcp-"));
    const tmp = mkdtempSync(join(tmpdir(), "oa-ti-sess-tmp-"));
    const lines: string[] = [];
    const dispatches: string[][] = [];
    let lastRecipientPub = "";
    const gh = vi.fn(async (...args: string[]) => {
      if (args[0] === "api" && args[1] === "--method") {
        dispatches.push(args);
        const rec = args.find((a) => a.startsWith("inputs[recipient_key]="));
        if (rec) lastRecipientPub = rec.slice("inputs[recipient_key]=".length);
        return "88101\n";
      }
      if (args[0] === "run" && args[1] === "watch") return "";
      if (args[0] === "run" && args[1] === "view") {
        const isDelete = dispatches.at(-1)?.includes("inputs[action]=delete");
        if (isDelete) {
          return [
            "test-install-id: isess0001234",
            "test-install-slug: t-sess",
            "test-install-purged: true",
          ].join("\n");
        }
        const sealed = sealFor(
          lastRecipientPub,
          JSON.stringify({ hookKey: "plain-hk-sess" }),
        );
        return [
          "test-install-id: isess0001234",
          "test-install-repo-id: 999001",
          "test-install-slug: t-sess",
          "test-install-app-host: t-sess.open-artifacts-staging.app",
          "test-install-version: 0.338.3",
          "test-install-create-job: job-c1",
          "test-install-creds-job: job-k1",
          `test-install-sealed: ${sealed}`,
        ].join("\n");
      }
      throw new Error(`unexpected gh: ${args.join(" ")}`);
    });

    let failFirstCreateSignIn = true;
    const memberSession = vi.fn(
      async (
        slug: string,
        installId: string,
        hookKey: string,
        _dir: string,
        opts?: {
          people?: 1 | 2;
          role?: string;
          inviteViaOwner?: boolean;
          waitForTestHooks?: boolean;
          mcp?: {
            count: 1 | 2;
            mcpDir: string;
            runId: string;
            onWritten?: (fileName: string) => void;
          };
        },
      ) => {
        expect(slug).toBe("t-sess");
        expect(installId).toBe("isess0001234");
        expect(hookKey).toBe("plain-hk-sess");
        expect(opts?.waitForTestHooks).toBe(true);
        if (failFirstCreateSignIn) {
          failFirstCreateSignIn = false;
          throw new Error("/__test/otp/latest: HTTP 404 (code=not_found)");
        }
        const mcpConfigs: string[] = [];
        if (opts?.mcp) {
          for (let i = 1; i <= opts.mcp.count; i++) {
            const name = `${slug}-${opts.mcp.runId}-agent-${i}.json`;
            const fullPath = join(opts.mcp.mcpDir, name);
            writeFileSync(fullPath, "{}\n", { mode: 0o600, flag: "wx" });
            opts.mcp.onWritten?.(name);
            mcpConfigs.push(fullPath);
          }
        }
        return {
          storageState: "/tmp/t-sess-p1.json",
          people: [
            {
              email: "agent-member+admin@oa-redline-a.fyi",
              role: "admin" as const,
              storageState: "/tmp/t-sess-p1.json",
            },
            {
              email: "agent-member@oa-redline-a.fyi",
              role: "member" as const,
              storageState: "/tmp/t-sess-p2.json",
            },
          ],
          mcpConfigs,
          ownerCookie: "secret-owner-cookie",
          personCookies: ["secret-p1", "secret-p2"],
        };
      },
    );

    const deps: Deps = {
      gh,
      docker: vi.fn(async () => ""),
      spawnDocker: vi.fn(),
      fetch: vi.fn(),
      now: () => 1_700_000_000_000,
      requestId: () => "rid-sess",
      tmp,
      receiptBase,
      mcpBase,
      log: (l) => lines.push(l),
      memberSession,
    };

    try {
      // Missing receipt fails clearly before any network/gh call.
      await expect(
        main(["--slug", "t-missing", "--sessions"], deps),
      ).rejects.toThrow(
        "no saved receipt for t-missing; create the fixture first",
      );
      expect(gh).not.toHaveBeenCalled();

      // Initial create writes receipt, then fails during sign-in.
      await expect(
        main(
          [
            "--slug",
            "t-sess",
            "--no-domains",
            "--role",
            "admin",
            "--people=2",
            "--mcp",
          ],
          deps,
        ),
      ).rejects.toThrow("/__test/otp/latest: HTTP 404 (code=not_found)");
      expect(dispatches).toHaveLength(1);

      // Re-run sign-in + MCP via --sessions without dispatching gh or --delete.
      gh.mockClear();
      expect(
        await main(
          [
            "--slug",
            "t-sess",
            "--sessions",
            "--role",
            "admin",
            "--people=2",
            "--mcp",
          ],
          deps,
        ),
      ).toBe(0);
      expect(gh).not.toHaveBeenCalled();
      expect(memberSession).toHaveBeenLastCalledWith(
        "t-sess",
        "isess0001234",
        "plain-hk-sess",
        tmp,
        expect.objectContaining({
          people: 2,
          role: "admin",
          inviteViaOwner: true,
          waitForTestHooks: true,
        }),
      );
      const out = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
      expect(out).toEqual({
        slug: "t-sess",
        installId: "isess0001234",
        host: "t-sess.open-artifacts-staging.app",
        version: "0.338.3",
        run: "88101",
        storageState: "/tmp/t-sess-p1.json",
        role: "admin",
        noDomains: true,
        people: [
          {
            email: "agent-member+admin@oa-redline-a.fyi",
            role: "admin",
            storageState: "/tmp/t-sess-p1.json",
          },
          {
            email: "agent-member@oa-redline-a.fyi",
            role: "member",
            storageState: "/tmp/t-sess-p2.json",
          },
        ],
        mcpConfigs: [join(mcpBase, "t-sess-1700000000000-agent-1.json")],
      });
      expect(lines[0]).not.toContain("plain-hk-sess");
      expect(lines[0]).not.toContain("secret-owner-cookie");
      expect(lines[0]).not.toContain("secret-p1");

      // Re-running --sessions --mcp on the same slug (even with identical d.now())
      // allocates a fresh non-colliding numeric mcpRunId without EEXIST.
      expect(
        await main(
          [
            "--slug",
            "t-sess",
            "--sessions",
            "--role",
            "admin",
            "--people=2",
            "--mcp",
          ],
          deps,
        ),
      ).toBe(0);
      expect(gh).not.toHaveBeenCalled();
      const out2 = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;
      expect(out2.mcpConfigs).toEqual([
        join(mcpBase, "t-sess-1700000000001-agent-1.json"),
      ]);
      expect(
        existsSync(join(mcpBase, "t-sess-1700000000000-agent-1.json")),
      ).toBe(true);
      expect(
        existsSync(join(mcpBase, "t-sess-1700000000001-agent-1.json")),
      ).toBe(true);

      // --delete cleans up all MCP configs recorded by --sessions.
      expect(await main(["--slug", "t-sess", "--delete"], deps)).toBe(0);
      expect(
        existsSync(join(mcpBase, "t-sess-1700000000000-agent-1.json")),
      ).toBe(false);
      expect(
        existsSync(join(mcpBase, "t-sess-1700000000001-agent-1.json")),
      ).toBe(false);
    } finally {
      rmSync(receiptBase, { recursive: true, force: true });
      rmSync(mcpBase, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
