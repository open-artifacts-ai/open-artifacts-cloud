// P1 Task 8: the oa:hosted CLI against provision's in-memory Cloudflare.
// No live call: the keychain, git and gh are stubs (world.ts). Since W9b the
// CLI is status plus the two publishes; installs are seeded by world.seed.
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReleaseRecord,
  cfClient,
  FLOOR_KEY,
  NAMESPACES,
  names,
  platformNames,
} from "@oa/provision";
import { describe, expect, it, vi } from "vitest";
import {
  COMMANDS,
  DOMAINS,
  HELP,
  HOSTED_PUBLISH_CI_ENVIRONMENT,
  HOSTED_PUBLISH_WORKFLOW_REF,
  main,
  maxTokenDays,
  openNoFollow,
  RETIRED_COMMANDS,
} from "../src/cli.ts";
import { ACTOR, NOW, PUB, SECURITY, signed, world } from "./world.ts";

const G = vi.hoisted(() => ({
  RELEASE_PUBKEY: { staging: "", prod: "" } as Record<string, string>,
}));
vi.mock("../../../packages/provision/src/internal/gates.ts", async (orig) => {
  const m = (await orig()) as Record<string, unknown>;
  return {
    ...m,
    PROD_UNLOCKED: true,
    FLOOR_MIN_SEQ: { staging: 1, prod: 1 },
    get RELEASE_PUBKEY() {
      return G.RELEASE_PUBKEY;
    },
  };
});
G.RELEASE_PUBKEY = { staging: PUB, prod: PUB };

type W = ReturnType<typeof world>;
const STATUS = (id: string, env = "staging") => [
  "status",
  "--env",
  env,
  "--install",
  id,
];
/** A command that refuses a near-expiry token (status only warns). */
const FLOOR_CMD = (env = "staging") => [
  "publish-floor",
  "--env",
  env,
  "--floor",
  "/f/none.sig.json",
];

const noCalls = (w: W) => {
  expect(w.cfCalls).toEqual([]);
  expect(w.execs).toEqual([]);
  expect(w.fake.log).toEqual([]);
};
const lastLine = (w: W) => w.parsed().at(-1);

const CI_ACTOR =
  "https://github.com/open-artifacts-ai/open-artifacts-cloud/actions/runs/42";

/** A hosted-publish.yml CI world (main, matching deploy Environment, 0600 files). */
function publishCiWorld(env: "staging" | "prod") {
  const enc = (s: string) => new TextEncoder().encode(s);
  const w = world({ env, ci: true });
  const r2 = w.keychain.get(`oa-hosted-${env}-r2`) as string;
  w.keychain.clear();
  w.files.set("/ci/token", {
    bytes: enc(`${w.fake.token}\n`),
    info: { mode: 0o100600, uid: 501, isFile: true },
  });
  w.files.set("/ci/r2", {
    bytes: enc(`${r2}\n`),
    info: { mode: 0o100600, uid: 501, isFile: true },
  });
  Object.assign(w.deps.env, {
    GITHUB_ACTIONS: "true",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: HOSTED_PUBLISH_WORKFLOW_REF,
    OA_HOSTED_ENVIRONMENT: HOSTED_PUBLISH_CI_ENVIRONMENT[env],
    OA_HOSTED_TOKEN_FILE: "/ci/token",
    OA_HOSTED_R2_FILE: "/ci/r2",
  });
  return w;
}

async function created(w: W) {
  const id = await w.seed();
  expect(id).toMatch(/^i[a-z0-9]{11}$/);
  return id;
}

describe("domains", () => {
  it("DOMAINS[env] equals the decided suffixes", () => {
    expect(DOMAINS).toEqual({
      staging: {
        app: "open-artifacts-staging.app",
        content: "open-artifacts-staging.page",
      },
      prod: { app: "open-artifacts.app", content: "open-artifacts.page" },
    });
  });
});

describe("refusals before any call", () => {
  it("every retired write command is refused before any call (design 10.1)", async () => {
    for (const cmd of RETIRED_COMMANDS) {
      const w = world();
      expect(
        await main(
          [cmd, "--env", "staging", "--install", "iaaaaaaaaaaa"],
          w.deps,
        ),
        cmd,
      ).toBe(1);
      expect(lastLine(w)).toMatchObject({ step: "args", status: "error" });
      expect(lastLine(w).message).toBe(
        `${cmd} is retired: use the Provisioning API`,
      );
      noCalls(w);
    }
  });

  it.each([
    [["status"]],
    [["status", "--env", "dev", "--install", "iaaaaaaaaaaa"]],
    [["nope", "--env", "staging"]],
    [[...STATUS("iaaaaaaaaaaa"), "--tag", "v1.0.0"]],
    [[...STATUS("iaaaaaaaaaaa"), "--force"]],
    [[...STATUS("iaaaaaaaaaaa"), "--ci-owner-token"]],
    [[...STATUS("iaaaaaaaaaaa"), "--skip-directory-revoke", "x"]],
    [["publish-floor", "--env", "staging"]],
    [["publish-release", "--env", "staging", "--tag", "main"]],
    [["clean-partial", "--env", "staging"]],
    [["clean-partial", "--env", "staging", "--tag", "main"]],
    [
      [
        "clean-partial",
        "--env",
        "staging",
        "--tag",
        "v0.34.0",
        "--install",
        "iaaaaaaaaaaa",
      ],
    ],
    [
      [
        "clean-partial",
        "--env",
        "staging",
        "--tag",
        "v0.34.0",
        "--floor",
        "/f",
      ],
    ],
    [["status", "--env", "staging", "--install", "../etc"]],
    [[...STATUS("iaaaaaaaaaaa"), "--stage-only"]],
    [["publish-floor", "--env", "staging", "--floor", "f", "--stage-only"]],
    [
      [
        "publish-release",
        "--env",
        "staging",
        "--tag",
        "v0.30.0",
        "--stage-only",
      ],
    ],
  ])("bad flags exit 1 before any call: %j", async (argv) => {
    const w = world();
    expect(await main(argv, w.deps)).toBe(1);
    expect(lastLine(w)).toMatchObject({ step: "args", status: "error" });
    noCalls(w);
  });

  it("publish-release and clean-partial are refused off allowed workflows before any call", async () => {
    for (const cmd of ["publish-release", "clean-partial"] as const)
      for (const env of ["staging", "prod"] as const) {
        const w = world({ env });
        expect(
          await main([cmd, "--env", env, "--tag", "v0.34.0"], w.deps),
          `${cmd} ${env}`,
        ).toBe(1);
        expect(lastLine(w)).toMatchObject({ step: "args", status: "error" });
        expect(lastLine(w).message).toContain(
          cmd === "clean-partial"
            ? "hosted-publish.yml"
            : "release publish workflow",
        );
        expect(lastLine(w).message).toContain(`hosted-${env}-deploy`);
        noCalls(w);
      }
  });

  it("every documented command is accepted", () => {
    expect(COMMANDS).toEqual([
      "status",
      "publish-release",
      "publish-floor",
      "clean-partial",
      "backfill-optout-key",
      "backfill-byok-key",
    ]);
  });

  // W9b (design 10.1): install writes are the Provisioning API's. Moved here
  // from scripts/check-ci.test.ts, which can't read this CLI once the hosted
  // paths leave the public repo (#1056).
  it("the retired write commands stay retired", () => {
    expect(RETIRED_COMMANDS).toEqual([
      "create",
      "upgrade",
      "rollback",
      "update-vars",
      "delete",
      "release-lease",
      "owner-token",
      "turnstile-init",
      "ci-token-sweep",
      "signup-redrive",
      "redline-creds",
      "billing-backfill",
    ]);
  });
});

describe("token source", () => {
  it("the CLI refuses prod with the staging token file", async () => {
    const w = world({ env: "prod" });
    w.files.set("/ci/token", {
      bytes: new TextEncoder().encode(w.fake.token),
      info: { mode: 0o100600, uid: 501, isFile: true },
    });
    w.deps.env.OA_HOSTED_TOKEN_FILE = "/ci/token";
    expect(
      await main(
        ["status", "--env", "prod", "--install", "iaaaaaaaaaaa"],
        w.deps,
      ),
    ).toBe(1);
    expect(lastLine(w)).toMatchObject({ step: "token", status: "error" });
    expect(lastLine(w).message).toMatch(/only from the keychain/);
    expect(w.cfCalls).toEqual([]);
    expect(w.fake.log).toEqual([]);
  });

  it("prod reads only from the keychain, never a file", async () => {
    const w = world({ env: "prod" });
    const id = await created(w);
    expect(await main(STATUS(id, "prod"), w.deps)).toBe(0);
    const sec = w.execs.filter((e) => e.file === SECURITY);
    expect(sec.length).toBeGreaterThan(0);
    expect(sec[0]?.args).toEqual([
      "find-generic-password",
      "-a",
      "open-artifacts",
      "-s",
      "oa-hosted-prod",
      "-w",
    ]);
    // CI is staging only: prod in CI is refused even with a keychain.
    const c = world({ env: "prod", ci: true });
    expect(
      await main(["status", "--env", "prod", "--install", id], c.deps),
    ).toBe(1);
    expect(lastLine(c).message).toMatch(/staging only/);
    expect(c.fake.log).toEqual([]);
  });

  it("staging in CI reads a 0600 file it owns, and refuses any other", async () => {
    const w = world({ ci: true });
    const id = await created(w);
    w.keychain.clear();
    const set = (mode: number, uid = 501, isFile = true) =>
      w.files.set("/ci/token", {
        bytes: new TextEncoder().encode(`${w.fake.token}\n`),
        info: { mode, uid, isFile },
      });
    w.deps.env.OA_HOSTED_TOKEN_FILE = "/ci/token";
    for (const [mode, uid, isFile] of [
      [0o100644, 501, true],
      [0o100600, 0, true],
      [0o120600, 501, false],
    ] as const) {
      set(mode, uid, isFile);
      expect(await main(STATUS(id), w.deps)).toBe(1);
      expect(lastLine(w).step).toBe("token");
    }
    expect(w.fake.log).toEqual([]);
    set(0o100600);
    expect(await main(STATUS(id), w.deps)).toBe(0);
    expect(w.execs.filter((e) => /security/.test(e.file))).toEqual([]);
    expect(w.audit()[0]?.actor).toBe(
      "https://github.com/open-artifacts-ai/open-artifacts-cloud/actions/runs/42",
    );
  });

  it("an inactive or long-lived token is refused by the provisioner's checks before any write", async () => {
    for (const bad of [
      { status: "disabled" },
      {
        expires_on: new Date(Date.parse("2026-12-30T00:00:00Z")).toISOString(),
      },
    ]) {
      const w = world();
      Object.assign(w.fake.tokenInfo, bad);
      expect(await main(FLOOR_CMD(), w.deps)).toBe(1);
      expect(lastLine(w)).toMatchObject({ step: "token", status: "error" });
      expect(w.fake.writes()).toEqual([]);
      expect(w.audit()).toEqual([]);
    }
  });
});

describe("token end date cap", () => {
  const DAY = 86_400_000;
  it.each([
    [{ GITHUB_ACTIONS: "true", OA_HOSTED_ENVIRONMENT: "hosted-staging" }, 400],
    [{}, 30],
    [{ GITHUB_ACTIONS: "true" }, 30],
    [{ GITHUB_ACTIONS: "true", OA_HOSTED_ENVIRONMENT: "" }, 30],
    [{ OA_HOSTED_ENVIRONMENT: "hosted-staging" }, 30],
  ])("%j gives %i days", (env, days) => {
    expect(maxTokenDays(env)).toBe(days);
  });

  /** A staging CLI run, in the hosted-publish job or on a laptop. */
  const run = async (inCi: boolean, expiresIn: number) => {
    const w = world({ ci: inCi });
    // Seeded before the token's end date moves (the seed checks it too).
    const id = await w.seed();
    if (inCi) {
      const r2 = w.keychain.get("oa-hosted-staging-r2") as string;
      w.keychain.clear();
      w.files.set("/ci/token", {
        bytes: new TextEncoder().encode(`${w.fake.token}\n`),
        info: { mode: 0o100600, uid: 501, isFile: true },
      });
      w.files.set("/ci/r2", {
        bytes: new TextEncoder().encode(`${r2}\n`),
        info: { mode: 0o100600, uid: 501, isFile: true },
      });
      Object.assign(w.deps.env, {
        GITHUB_ACTIONS: "true",
        OA_HOSTED_ENVIRONMENT: "hosted-staging",
        OA_HOSTED_TOKEN_FILE: "/ci/token",
        OA_HOSTED_R2_FILE: "/ci/r2",
      });
    }
    w.fake.tokenInfo.expires_on = new Date(NOW + expiresIn * DAY).toISOString();
    return { w, id };
  };

  it("a 365-day token is accepted in CI and refused on a laptop", async () => {
    const ops = await run(true, 365);
    expect(await main(STATUS(ops.id), ops.w.deps)).toBe(0);
    const { w: laptop, id } = await run(false, 365);
    expect(await main(STATUS(id), laptop.deps)).toBe(1);
    expect(lastLine(laptop)).toMatchObject({ step: "token", status: "error" });
    expect(lastLine(laptop).message).toMatch(/more than 30 days out/);
    expect(laptop.fake.writes()).toEqual([]);
  });

  it.each([true, false])(
    "inCi=%s: a token within 5 days of expiry is still refused",
    async (inCi) => {
      const { w } = await run(inCi, 3);
      expect(await main(FLOOR_CMD(), w.deps)).toBe(1);
      expect(lastLine(w)).toMatchObject({ step: "token", status: "error" });
      expect(lastLine(w).message).toMatch(/within 5 days/);
      expect(w.fake.writes()).toEqual([]);
    },
  );
});

describe("audit", () => {
  it("every command writes a before and after hosted_audit row, and the table refuses UPDATE and DELETE", async () => {
    const w = world();
    const id = await created(w);
    expect(await main(STATUS(id), w.deps)).toBe(0);
    expect(await main(FLOOR_CMD(), w.deps)).toBe(1);
    expect(w.audit()).toEqual([
      { actor: ACTOR, install_id: id, action: "cli.status.start" },
      { actor: ACTOR, install_id: id, action: "cli.status.done" },
      { actor: ACTOR, install_id: "-", action: "cli.publish-floor.start" },
      { actor: ACTOR, install_id: "-", action: "cli.publish-floor.failed" },
    ]);
    expect(() =>
      w.db().prepare("UPDATE hosted_audit SET actor = 'x'").run(),
    ).toThrow(/append-only/);
    expect(() => w.db().prepare("DELETE FROM hosted_audit").run()).toThrow(
      /append-only/,
    );
  });

  it("no git email: refused before any Cloudflare call", async () => {
    const w = world();
    const exec = w.deps.execFile;
    w.deps.execFile = async (f, a) => (f === "git" ? "" : exec(f, a));
    expect(await main(STATUS("iaaaaaaaaaaa"), w.deps)).toBe(1);
    expect(lastLine(w).message).toMatch(/user\.email/);
    expect(w.fake.log).toEqual([]);
  });
});

describe("output", () => {
  it("no secret or PAT value appears in stdout", async () => {
    const w = world();
    const id = await created(w);
    expect(await main(STATUS(id), w.deps)).toBe(0);
    const out = w.lines.join("\n");
    for (const l of w.lines) expect(() => JSON.parse(l)).not.toThrow();
    const generated = new Set<string>([w.fake.token]);
    for (const sc of w.fake.scripts.values())
      for (const v of sc.secrets.values()) generated.add(v);
    const patDir = join(w.home, ".open-artifacts", "hosted-staging");
    for (const f of readdirSync(patDir))
      generated.add(readFileSync(join(patDir, f), "utf8").trim());
    expect(generated.size).toBeGreaterThan(3);
    for (const v of generated) {
      expect(v.length).toBeGreaterThan(8);
      expect(out).not.toContain(v);
    }
    expect(out).not.toMatch(/oa_pat_[1-9A-HJ-NP-Za-km-z]{8}/);
    expect(w.parsed().find((l) => l.step === "status")?.data).toMatchObject({
      id,
      state: "active",
      version: "0.23.0",
    });
  });

  it("a token Cloudflare echoes in an error is redacted", async () => {
    const w = world();
    w.fake.inject((_m, p) => p === "/user/tokens/verify", {
      status: 400,
      message: `bad token ${w.fake.token}`,
      times: 1,
    });
    expect(await main(STATUS("iaaaaaaaaaaa"), w.deps)).toBe(1);
    expect(lastLine(w)).toMatchObject({ step: "token", status: "error" });
    expect(lastLine(w).message).toContain("bad token [redacted]");
    expect(w.lines.join("\n")).not.toContain(w.fake.token);
  });
});

describe("commands", () => {
  it("status reports sessionCut.armed as well as pending", async () => {
    const w = world();
    const id = await created(w);
    w.db()
      .prepare(
        "UPDATE installs SET session_cut = ?, session_cut_base = '{}', session_cut_armed = 1 WHERE id = ?",
      )
      .run("ab".repeat(16), id);
    expect(
      await main(["status", "--env", "staging", "--install", id], w.deps),
    ).toBe(0);
    expect(
      w.parsed().find((l) => l.step === "status")?.data.sessionCut,
    ).toEqual({
      pending: true,
      armed: true,
      owedRelativeToRecordedVars: false,
    });
  });

  it("publish-release downloads the env's tar and .sig.json with gh, then hands them to publishRelease", async () => {
    const w = publishCiWorld("staging");
    const exec = w.deps.execFile;
    let dir = "";
    w.deps.execFile = async (f, a) => {
      if (f !== "gh") return exec(f, a);
      w.execs.push({ file: f, args: a });
      dir = a[a.indexOf("--dir") + 1] as string;
      writeFileSync(
        join(dir, "oa-release-staging-release-0.30.0.tar"),
        "not a tar",
      );
      writeFileSync(
        join(dir, "oa-release-staging-release-0.30.0.sig.json"),
        "{}",
      );
      return "";
    };
    w.deps.readFile = (p) => new Uint8Array(readFileSync(p));
    let removed = "";
    w.deps.removeTree = (d) => {
      removed = d;
    };
    expect(
      await main(
        ["publish-release", "--env", "staging", "--tag", "v0.30.0"],
        w.deps,
      ),
    ).toBe(1);
    const gh = w.execs.find((e) => e.file === "gh");
    expect(gh?.args).toEqual([
      "release",
      "download",
      "v0.30.0",
      "--repo",
      "open-artifacts-ai/open-artifacts-cloud",
      "--pattern",
      "oa-release-staging-*",
      "--dir",
      dir,
    ]);
    // The bytes are verified before any upload: a bad .sig.json is refused.
    const msg = w.parsed().find((l) => l.step === "publish-release")?.message;
    expect(msg).toMatch(/\.sig\.json/);
    expect(
      w.fake.r2Log.filter(
        (e) => e.method === "PUT" && !e.key.startsWith("probe/"),
      ),
    ).toEqual([]);
    expect(removed).toBe(dir);
  });

  it("publish-release writes only the release objects without listing releases/ to prune staged versions", async () => {
    const packTar = (entries: { path: string; bytes: Uint8Array }[]) => {
      const enc = new TextEncoder();
      const blocks: Uint8Array[] = [];
      for (const e of entries) {
        const h = new Uint8Array(512);
        h.set(enc.encode(e.path), 0);
        h.set(enc.encode("0000644\0"), 100);
        h.set(enc.encode("0000000\0"), 108);
        h.set(enc.encode("0000000\0"), 116);
        h.set(
          enc.encode(`${e.bytes.length.toString(8).padStart(11, "0")}\0`),
          124,
        );
        h.set(enc.encode("00000000000\0"), 136);
        h.fill(32, 148, 156);
        h[156] = "0".charCodeAt(0);
        h.set(enc.encode("ustar\0"), 257);
        h.set(enc.encode("00"), 263);
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += h[i] as number;
        h.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
        blocks.push(h);
        const pad = Math.ceil(e.bytes.length / 512) * 512;
        const body = new Uint8Array(pad);
        body.set(e.bytes);
        blocks.push(body);
      }
      blocks.push(new Uint8Array(1024));
      const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
      let off = 0;
      for (const b of blocks) {
        out.set(b, off);
        off += b.length;
      }
      return out;
    };
    const w = publishCiWorld("staging");
    const bucket = platformNames("staging").releases;
    const enc = (s: string) => new TextEncoder().encode(s);
    w.fake.r2Seed(
      bucket,
      FLOOR_KEY,
      enc(
        JSON.stringify(
          signed("oa-release-floor-v1", "staging", {
            env: "staging",
            seq: 1,
            minVersion: "0.1.0",
            revoked: [],
          }),
        ),
      ),
    );
    const template = new Uint8Array(
      readFileSync(
        new URL(
          "../../../apps/server/wrangler.template.jsonc",
          import.meta.url,
        ),
      ),
    );
    const welcome = enc("# Welcome\n");
    const mod = enc(
      "export default { fetch() { return new Response('ok'); } };",
    );
    const asset = enc("<!doctype html><p>hi</p>");
    const rec = buildReleaseRecord({
      env: "staging",
      version: "0.30.0",
      variant: "release",
      mainModule: "index.js",
      modules: [{ name: "index.js", type: "esm", bytes: mod }],
      assets: [{ path: "index.html", bytes: asset }],
      template,
      migrations: [],
      welcome,
    });
    const tar = packTar([
      { path: "modules/index.js", bytes: mod },
      { path: "assets/index.html", bytes: asset },
      { path: "template/wrangler.template.jsonc", bytes: template },
      { path: "welcome/welcome.md", bytes: welcome },
    ]);
    const sig = enc(JSON.stringify(signed("oa-release-v1", "staging", rec)));
    const exec = w.deps.execFile;
    w.deps.execFile = async (f, a) => {
      if (f !== "gh") return exec(f, a);
      const dir = a[a.indexOf("--dir") + 1] as string;
      writeFileSync(join(dir, "oa-release-staging-release-0.30.0.tar"), tar);
      writeFileSync(
        join(dir, "oa-release-staging-release-0.30.0.sig.json"),
        sig,
      );
      return "";
    };
    w.deps.readFile = (p) => new Uint8Array(readFileSync(p));
    expect(
      await main(
        ["publish-release", "--env", "staging", "--tag", "v0.30.0"],
        w.deps,
      ),
    ).toBe(0);
    expect(w.parsed().some((l) => l.step === "prune")).toBe(false);
    expect(w.parsed().find((l) => l.step === "publish-release")?.data).toEqual({
      version: "0.30.0",
      published: [{ variant: "release", objects: 5, status: "published" }],
    });
    const lists = w.fake.log.filter(
      (e) => e.method === "GET" && e.path.includes("/objects?"),
    );
    expect(lists.every((e) => !e.path.includes("prefix=releases%2F&"))).toBe(
      true,
    );
    expect(
      w.fake.r2Objects
        .get(bucket)
        ?.has("releases/0.30.0/release/record.sig.json"),
    ).toBe(true);
    expect(w.fake.r2Objects.get(bucket)?.has("catalog/index.json")).toBe(true);
  });

  it("clean-partial removes only an interrupted tag's record-less files after a newer release ships", async () => {
    const w = publishCiWorld("prod");
    const bucket = platformNames("prod").releases;
    const enc = (s: string) => new TextEncoder().encode(s);
    const paths = [
      "modules/index.js",
      "assets/index.html",
      "template/wrangler.template.jsonc",
      "welcome/welcome.md",
    ];
    for (const p of paths) {
      w.fake.r2Seed(bucket, `releases/0.34.0/release/${p}`, enc(p));
      w.fake.r2Seed(bucket, `releases/0.34.1/release/${p}`, enc(p));
    }
    w.fake.r2Seed(bucket, "releases/0.34.1/release/record.sig.json", enc("r"));
    w.fake.r2Seed(bucket, FLOOR_KEY, enc("f"));

    // Recorded 0.34.1 is refused with zero deletes.
    expect(
      await main(
        ["clean-partial", "--env", "prod", "--tag", "v0.34.1"],
        w.deps,
      ),
    ).toBe(1);
    expect(w.parsed().find((l) => l.step === "clean-partial")?.message).toMatch(
      /already has a record/,
    );
    expect(
      w.fake.r2Log.filter(
        (e) => e.method === "DELETE" && !e.key.startsWith("probe/"),
      ),
    ).toEqual([]);

    // Interrupted 0.34.0 is cleaned with only a releases/0.34.0/ listing.
    w.lines.length = 0;
    const beforeLog = w.fake.log.length;
    expect(
      await main(
        ["clean-partial", "--env", "prod", "--tag", "v0.34.0"],
        w.deps,
      ),
    ).toBe(0);
    expect(w.parsed().find((l) => l.step === "clean-partial")?.data).toEqual({
      version: "0.34.0",
      deleted: paths.length,
    });
    const listPrefixes = w.fake.log
      .slice(beforeLog)
      .filter((e) => e.method === "GET" && e.path.includes("/objects?"))
      .map((e) => new URL(`https://x${e.path}`).searchParams.get("prefix"));
    expect(listPrefixes).toEqual(["releases/0.34.0/"]);
    const objs = w.fake.r2Objects.get(bucket);
    for (const p of paths) {
      expect(objs?.has(`releases/0.34.0/release/${p}`)).toBe(false);
      expect(objs?.has(`releases/0.34.1/release/${p}`)).toBe(true);
    }
    expect(objs?.has("releases/0.34.1/release/record.sig.json")).toBe(true);
    expect(objs?.has(FLOOR_KEY)).toBe(true);
    expect(w.audit().slice(-2)).toEqual([
      { actor: CI_ACTOR, install_id: "-", action: "cli.clean-partial.start" },
      { actor: CI_ACTOR, install_id: "-", action: "cli.clean-partial.done" },
    ]);
  });

  it("publish-floor reads the floor file and hands it to publishFloor", async () => {
    const w = world();
    w.files.set("/f/floor.sig.json", {
      bytes: new TextEncoder().encode("{}"),
      info: { mode: 0o100644, uid: 501, isFile: true },
    });
    expect(
      await main(
        ["publish-floor", "--env", "staging", "--floor", "/f/floor.sig.json"],
        w.deps,
      ),
    ).toBe(1);
    expect(w.parsed().find((l) => l.step === "publish-floor")?.message).toMatch(
      /^the new staging floor: /,
    );
    expect(
      w.fake.r2Objects.get("oa-s-releases")?.has("releases/floor.json"),
    ).not.toBe(true);
  });

  it("publish-floor publishes a signed floor through publishFloor", async () => {
    const w = world();
    const floor = { env: "staging", seq: 2, minVersion: "0.20.0", revoked: [] };
    w.files.set("/f/floor.sig.json", {
      bytes: new TextEncoder().encode(
        JSON.stringify(signed("oa-release-floor-v1", "staging", floor)),
      ),
      info: { mode: 0o100644, uid: 501, isFile: true },
    });
    expect(
      await main(
        ["publish-floor", "--env", "staging", "--floor", "/f/floor.sig.json"],
        w.deps,
      ),
    ).toBe(0);
    expect(w.parsed().find((l) => l.step === "publish-floor")?.data).toEqual(
      floor,
    );
    expect(
      w.fake.r2Objects.get("oa-s-releases")?.has("releases/floor.json"),
    ).toBe(true);
  });

  it("keychain calls use /usr/bin/security, never a PATH lookup", async () => {
    const w = world();
    const id = await created(w);
    expect(await main(STATUS(id), w.deps)).toBe(0);
    expect(await main(FLOOR_CMD(), w.deps)).toBe(1);
    const sec = w.execs.filter((e) => /security/.test(e.file));
    expect(sec.length).toBeGreaterThan(2);
    for (const e of sec) expect(e.file).toBe("/usr/bin/security");
  });

  it.each([
    [
      [
        "publish-release",
        "--env",
        "staging",
        "--tag",
        "v1.0.0",
        "--install",
        "iaaaaaaaaaaa",
      ],
    ],
    [
      [
        "publish-floor",
        "--env",
        "staging",
        "--floor",
        "/f",
        "--install",
        "iaaaaaaaaaaa",
      ],
    ],
    [["publish-floor", "--env", "staging", "--floor", "/f", "--tag", "v1.0.0"]],
  ])("refused at parse, before any call: %j", async (argv) => {
    const w = world();
    expect(await main(argv, w.deps)).toBe(1);
    expect(lastLine(w)).toMatchObject({ step: "args", status: "error" });
    noCalls(w);
  });
});

describe("broker: status checks the registry when the vars turn google on", () => {
  it("status of a google install reads with the broker on: a missing entry is drift", async () => {
    const w = world();
    const id = await w.seed({
      AUTH_PROVIDERS: "google",
      AUTH_DOMAINS: "finqore.test",
    });
    w.fake.kvValues(w.dirId).delete(`install:${id}`);
    expect(await main(STATUS(id), w.deps)).toBe(0);
    expect(
      w.parsed().find((l) => l.step === "status")?.data.registryDrift,
    ).toEqual({
      id,
      kind: "missing_directory",
    });
  });

  it("status of a non-google install: no registry, no drift", async () => {
    const w = world();
    const id = await w.seed({ FEATURES: "spaces" });
    expect(await main(STATUS(id), w.deps)).toBe(0);
    expect(
      w.parsed().find((l) => l.step === "status")?.data.registryDrift,
    ).toBeNull();
  });
});

describe("--help", () => {
  it("prints the usage, every command and the extra flags, and makes no call", async () => {
    const w = world();
    expect(await main(["--help"], w.deps)).toBe(0);
    const out = w.lines.join("\n");
    expect(out).toBe(HELP);
    for (const c of COMMANDS) expect(out).toContain(c);
    for (const f of ["--tag", "--floor", "--install"]) expect(out).toContain(f);
    expect(out).toContain("Provisioning API");
    expect(out).toContain("CLOUDFLARE_ACCOUNT_ID");
    noCalls(w);
  });
});

describe("final round: token file, audit gap, keychain account", () => {
  it("openNoFollow refuses a symlink and reads the opened file even after a swap", () => {
    const d = mkdtempSync(join(tmpdir(), "oa-nofollow-"));
    const real = join(d, "token");
    writeFileSync(real, "first-token\n", { mode: 0o600 });
    const link = join(d, "link");
    symlinkSync(real, link);
    expect(() => openNoFollow(link)).toThrow(/ELOOP|symbolic link/i);
    const o = openNoFollow(real);
    expect(o.info.isFile).toBe(true);
    expect(o.info.mode & 0o777).toBe(0o600);
    // Swapped after the open: the fd still reads the file that was opened.
    writeFileSync(join(d, "other"), "swapped-in\n", { mode: 0o600 });
    renameSync(join(d, "other"), real);
    expect(new TextDecoder().decode(o.read())).toBe("first-token\n");
    o.close();
  });

  it("a symlinked or 0644 token file is refused before any call", async () => {
    for (const f of [
      { symlink: true, info: { mode: 0o100600, uid: 501, isFile: true } },
      { info: { mode: 0o100644, uid: 501, isFile: true } },
    ]) {
      const w = world({ ci: true });
      w.files.set("/ci/token", {
        bytes: new TextEncoder().encode(w.fake.token),
        ...f,
      });
      w.deps.env.OA_HOSTED_TOKEN_FILE = "/ci/token";
      expect(await main(STATUS("iaaaaaaaaaaa"), w.deps)).toBe(1);
      expect(lastLine(w)).toMatchObject({ step: "token", status: "error" });
      expect(w.fake.log).toEqual([]);
    }
  });

  /** Fails the next `n` D1 writes whose body holds `marker`. */
  const failAudit = (w: W, marker: string, n: number) => {
    let left = n;
    w.deps.cf = (c) =>
      cfClient({
        ...c,
        sleep: async () => {},
        fetch: (async (u: RequestInfo | URL, init?: RequestInit) => {
          const body = typeof init?.body === "string" ? init.body : "";
          if (left > 0 && body.includes(marker)) {
            left--;
            return Response.json(
              { success: false, errors: [{ code: 7500, message: "d1 down" }] },
              { status: 400 },
            );
          }
          return w.fake.fetch(u, init);
        }) as typeof fetch,
      });
  };
  const pendingDir = (w: W) =>
    join(w.home, ".config", "oa-hosted", "pending-audit");

  it("a failed after-row is retried once", async () => {
    const w = world();
    const id = await created(w);
    failAudit(w, "cli.status.done", 1);
    expect(
      await main(["status", "--env", "staging", "--install", id], w.deps),
    ).toBe(0);
    expect(
      w.audit().filter((r) => r.action === "cli.status.done"),
    ).toHaveLength(1);
    expect(w.errLines).toEqual([]);
  });

  it("an after-row that fails twice is an AUDIT GAP on stderr, recorded locally, and the next command for that install writes it first", async () => {
    const w = world();
    const id = await created(w);
    failAudit(w, "cli.status.done", 2);
    const code = await main(
      ["status", "--env", "staging", "--install", id],
      w.deps,
    );
    expect(code).not.toBe(0);
    expect(w.errLines).toEqual([
      `AUDIT GAP: status ${id} took effect, after-row not written`,
    ]);
    const files = readdirSync(pendingDir(w));
    expect(files).toHaveLength(1);
    const f = join(pendingDir(w), files[0] as string);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(pendingDir(w)).mode & 0o777).toBe(0o700);
    const text = readFileSync(f, "utf8");
    expect(text).not.toContain(w.fake.token);
    expect(JSON.parse(text)).toMatchObject({
      env: "staging",
      install: id,
      action: "cli.status.done",
      exit: 0,
    });
    // The next command for that install writes the recovery row first.
    w.deps.cf = (c) =>
      cfClient({ ...c, fetch: w.fake.fetch, sleep: async () => {} });
    expect(
      await main(["status", "--env", "staging", "--install", id], w.deps),
    ).toBe(0);
    // The gap run's start, its recovered after-row, then this run's pair.
    expect(
      w
        .audit()
        .slice(-4)
        .map((r) => r.action),
    ).toEqual([
      "cli.status.start",
      "cli.status.done",
      "cli.status.start",
      "cli.status.done",
    ]);
    const rec = w
      .db()
      .prepare(
        "SELECT detail FROM hosted_audit WHERE install_id = ? AND action = 'cli.status.done' ORDER BY id",
      )
      .all(id) as { detail: string }[];
    expect(JSON.parse(rec[0]?.detail as string)).toMatchObject({
      recovered: 1,
    });
    expect(readdirSync(pendingDir(w))).toEqual([]);
  });

  it("another install's gap is left for that install", async () => {
    const w = world();
    const id = await created(w);
    failAudit(w, "cli.status.done", 2);
    await main(["status", "--env", "staging", "--install", id], w.deps);
    w.deps.cf = (c) =>
      cfClient({ ...c, fetch: w.fake.fetch, sleep: async () => {} });
    const other = await w.seed({}, "acme");
    expect(await main(STATUS(other), w.deps)).toBe(0);
    expect(readdirSync(pendingDir(w))).toHaveLength(1);
  });

  it("every keychain read uses the account open-artifacts", async () => {
    const w = world();
    const id = await created(w);
    expect(await main(STATUS(id), w.deps)).toBe(0);
    expect(await main(FLOOR_CMD(), w.deps)).toBe(1);
    const sec = w.execs.filter((e) => e.file === SECURITY);
    expect(sec.length).toBeGreaterThan(1);
    for (const e of sec) {
      expect(e.args[0]).toBe("find-generic-password");
      expect(e.args.slice(1, 3)).toEqual(["-a", "open-artifacts"]);
    }
  });
});

describe("H-DV: status shows the directory revoke", () => {
  it("status shows directory_revoke", async () => {
    const w = world();
    const id = await created(w);
    w.db()
      .prepare(
        "UPDATE installs SET state = 'deleting', directory_revoke = 'pending', directory_revoke_attempts = 2 WHERE id = ?",
      )
      .run(id);
    expect(await main(STATUS(id), w.deps)).toBe(0);
    expect(
      w.parsed().find((l) => l.step === "status")?.data.directoryRevoke,
    ).toEqual({
      state: "pending",
      attempts: 2,
      revokedAt: null,
    });
  });
});

describe("H-DV: a purged owner email", () => {
  it("status prints owner (purged), never an address", async () => {
    const w = world();
    const id = await created(w);
    expect(
      await main(["status", "--env", "staging", "--install", id], w.deps),
    ).toBe(0);
    expect(w.parsed().find((l) => l.step === "status")?.data.owner).toBe(
      "(set)",
    );
    expect(w.lines.join("\n")).not.toContain("owner@finqore.test");
    w.db().prepare("UPDATE installs SET owner_email = '' WHERE id = ?").run(id);
    w.lines.length = 0;
    expect(
      await main(["status", "--env", "staging", "--install", id], w.deps),
    ).toBe(0);
    expect(w.parsed().find((l) => l.step === "status")?.data.owner).toBe(
      "(purged)",
    );
  });
});

describe("H-S3: R2 credentials for publish", () => {
  const FLOOR = { env: "staging", seq: 2, minVersion: "0.20.0", revoked: [] };
  const floorFile = (w: W, env = "staging") =>
    w.files.set("/f/floor.sig.json", {
      bytes: new TextEncoder().encode(
        JSON.stringify(signed("oa-release-floor-v1", env, { ...FLOOR, env })),
      ),
      info: { mode: 0o100644, uid: 501, isFile: true },
    });
  const PUBLISH = (env = "staging") => [
    "publish-floor",
    "--env",
    env,
    "--floor",
    "/f/floor.sig.json",
  ];
  const halves = (w: W) => [w.r2Creds.accessKeyId, w.r2Creds.secretAccessKey];
  const r2Reads = (w: W) =>
    w.execs.filter(
      (e) =>
        e.file === SECURITY &&
        e.args[0] === "find-generic-password" &&
        /-r2$/.test(e.args[e.args.indexOf("-s") + 1] as string),
    );

  it("publish reads oa-hosted-<env>-r2 from the keychain and writes through S3 only", async () => {
    for (const env of ["staging", "prod"] as const) {
      const w = world({ env });
      floorFile(w, env);
      expect(await main(PUBLISH(env), w.deps), env).toBe(0);
      expect(r2Reads(w).map((e) => e.args)).toEqual([
        [
          "find-generic-password",
          "-a",
          "open-artifacts",
          "-s",
          `oa-hosted-${env}-r2`,
          "-w",
        ],
      ]);
      const puts = w.fake.r2Log.filter((e) => e.method === "PUT");
      expect(puts.length).toBeGreaterThan(0);
      expect(puts.every((e) => e.api === "s3")).toBe(true);
      expect(
        w.fake.log.filter(
          (e) => e.method === "PUT" && e.path.includes("/r2/buckets/"),
        ),
      ).toEqual([]);
      expect(w.fake.s3SignatureChecks).toBeGreaterThan(0);
    }
  });

  it("only publish commands read the R2 item", async () => {
    const w = world();
    expect(await main(STATUS(await created(w)), w.deps)).toBe(0);
    expect(r2Reads(w)).toEqual([]);
  });

  it("refuses the other env's R2 item: the service name is env-specific", async () => {
    for (const [env, other] of [
      ["staging", "prod"],
      ["prod", "staging"],
    ] as const) {
      const w = world({ env });
      floorFile(w, env);
      const v = w.keychain.get(`oa-hosted-${env}-r2`) as string;
      w.keychain.delete(`oa-hosted-${env}-r2`);
      w.keychain.set(`oa-hosted-${other}-r2`, v);
      expect(await main(PUBLISH(env), w.deps)).toBe(1);
      expect(lastLine(w)).toMatchObject({ step: "token", status: "error" });
      expect(lastLine(w).message).toBe(
        `keychain item oa-hosted-${env}-r2 not found`,
      );
      expect(r2Reads(w).map((e) => e.args[e.args.indexOf("-s") + 1])).toEqual([
        `oa-hosted-${env}-r2`,
      ]);
      expect(w.fake.r2Log).toEqual([]);
      expect(w.fake.writes()).toEqual([]);
    }
  });

  it("a staging client holding the prod R2 token is denied by R2's bucket scope", async () => {
    const w = world();
    floorFile(w);
    const prod = w.fake.r2Token("oa-p-releases");
    w.keychain.set(
      "oa-hosted-staging-r2",
      `${prod.accessKeyId}:${prod.secretAccessKey}`,
    );
    expect(await main(PUBLISH(), w.deps)).toBe(1);
    expect(lastLine(w).step).toBe("audit");
    const line = w.parsed().find((l) => l.step === "publish-floor");
    expect(line?.message).toMatch(/AccessDenied/);
    expect(w.fake.r2Objects.get("oa-s-releases")?.size ?? 0).toBe(0);
    expect(w.lines.join("\n")).not.toContain(prod.secretAccessKey);
    expect(w.lines.join("\n")).not.toContain(prod.accessKeyId);
  });

  it("a malformed R2 item is refused before any call", async () => {
    for (const bad of ["nocolon", ":secret", "key:", "a b:c", "k:s"]) {
      const w = world();
      floorFile(w);
      w.keychain.set("oa-hosted-staging-r2", bad);
      expect(await main(PUBLISH(), w.deps), bad).toBe(1);
      expect(lastLine(w).message).toMatch(
        /oa-hosted-staging-r2\) are not <accessKeyId>:<secretAccessKey>/,
      );
      expect(w.fake.r2Log).toEqual([]);
    }
  });

  it("prod reads R2 only from the keychain; staging CI reads a 0600 file it owns via OA_HOSTED_R2_FILE", async () => {
    const p = world({ env: "prod" });
    floorFile(p, "prod");
    p.files.set("/ci/r2", {
      bytes: new TextEncoder().encode(
        p.keychain.get("oa-hosted-prod-r2") as string,
      ),
      info: { mode: 0o100600, uid: 501, isFile: true },
    });
    p.deps.env.OA_HOSTED_R2_FILE = "/ci/r2";
    expect(await main(PUBLISH("prod"), p.deps)).toBe(1);
    expect(lastLine(p).message).toMatch(
      /prod reads its R2 credentials only from the keychain; unset OA_HOSTED_R2_FILE/,
    );
    expect(p.fake.r2Log).toEqual([]);

    const w = world({ ci: true });
    floorFile(w);
    const r2 = w.keychain.get("oa-hosted-staging-r2") as string;
    w.keychain.clear();
    w.files.set("/ci/token", {
      bytes: new TextEncoder().encode(w.fake.token),
      info: { mode: 0o100600, uid: 501, isFile: true },
    });
    w.deps.env.OA_HOSTED_TOKEN_FILE = "/ci/token";
    // CI without the R2 file: no keychain to fall back to.
    expect(await main(PUBLISH(), w.deps)).toBe(1);
    expect(lastLine(w).message).toMatch(/set OA_HOSTED_R2_FILE/);
    w.deps.env.OA_HOSTED_R2_FILE = "/ci/r2";
    for (const f of [
      { info: { mode: 0o100644, uid: 501, isFile: true }, re: /0600/ },
      { info: { mode: 0o100600, uid: 0, isFile: true }, re: /owned/ },
      {
        info: { mode: 0o100600, uid: 501, isFile: true },
        symlink: true,
        re: /symlink/,
      },
    ]) {
      w.files.set("/ci/r2", {
        bytes: new TextEncoder().encode(r2),
        info: f.info,
        ...(f.symlink ? { symlink: true } : {}),
      });
      expect(await main(PUBLISH(), w.deps)).toBe(1);
      expect(lastLine(w).message).toMatch(f.re);
      expect(lastLine(w).message).toMatch(/OA_HOSTED_R2_FILE/);
    }
    expect(w.fake.r2Log).toEqual([]);
    w.files.set("/ci/r2", {
      bytes: new TextEncoder().encode(`${r2}\n`),
      info: { mode: 0o100600, uid: 501, isFile: true },
    });
    expect(await main(PUBLISH(), w.deps)).toBe(0);
    expect(w.execs.filter((e) => e.file === SECURITY)).toEqual([]);
  });

  it("neither half appears in stdout, stderr, argv, stdin or the audit, even when an error echoes them", async () => {
    const w = world();
    floorFile(w);
    expect(await main(PUBLISH(), w.deps)).toBe(0);
    const first = [...w.lines];
    w.lines.length = 0;
    // An R2 error that echoes both halves is redacted.
    const real = w.deps.r2;
    w.deps.r2 = (o) => {
      const c = real(o);
      return {
        ...c,
        put: async () => {
          throw new Error(
            `denied for ${o.credentials.accessKeyId} / ${o.credentials.secretAccessKey}`,
          );
        },
      };
    };
    expect(await main(PUBLISH(), w.deps)).toBe(1);
    const msg = w.parsed().find((l) => l.step === "publish-floor")?.message;
    expect(msg).toBe("denied for [redacted] / [redacted]");
    const seen = [
      ...first,
      ...w.lines,
      ...w.errLines,
      ...w.execs.flatMap((e) => e.args),
      JSON.stringify(w.db().prepare("SELECT * FROM hosted_audit").all()),
    ].join("\n");
    for (const v of halves(w)) {
      expect(v.length).toBeGreaterThan(8);
      expect(seen).not.toContain(v);
    }
  });
});

describe("backfills (open-artifacts#2820)", () => {
  const OPS = [
    {
      cmd: "backfill-optout-key",
      secrets: ["INSTALL_OPTOUT_KEY"],
      audit: "optout_key.backfill",
    },
  ] as const;
  const scriptOf = (w: W, id: string) =>
    w.fake.script(NAMESPACES[w.env], names(id, w.env).script);
  const argv = (cmd: string, ...more: string[]) => [
    cmd,
    "--env",
    "staging",
    ...more,
  ];
  const secretsOf = (w: W, id: string) =>
    new Map(scriptOf(w, id)?.secrets ?? []);
  const secretWrites = (w: W) =>
    w.fake.writes().filter((x) => /\/secrets/.test(x));

  for (const op of OPS) {
    describe(op.cmd, () => {
      it("a dry run counts what it would write and writes nothing", async () => {
        const w = world();
        const lacking = await w.seed({}, "alpha");
        const holding = await w.seed({}, "beta");
        for (const k of op.secrets) scriptOf(w, lacking)?.secrets.delete(k);
        const before = secretsOf(w, lacking);
        const keptBefore = secretsOf(w, holding);
        const secretsAt = secretWrites(w).length;
        expect(await main(argv(op.cmd, "--dry-run"), w.deps)).toBe(0);
        const data = w.parsed().find((l) => l.step === op.cmd)?.data;
        expect(data).toEqual({
          dryRun: true,
          installs: 2,
          would_write: 1,
          written: 0,
          present: 1,
          not_active: 0,
          half_pair: 0,
          failed: 0,
          failed_total: 0,
        });
        expect(secretsOf(w, lacking)).toEqual(before);
        expect(secretsOf(w, holding)).toEqual(keptBefore);
        expect(secretWrites(w).length).toBe(secretsAt);
        // No lease taken, no per-install audit row.
        expect(w.audit().map((a) => a.action)).toEqual([
          `cli.${op.cmd}.start`,
          `cli.${op.cmd}.done`,
        ]);
      });

      it("a real run writes where none is, never rotates, and a rerun changes nothing", async () => {
        const w = world();
        const lacking = await w.seed({}, "alpha");
        const holding = await w.seed({}, "beta");
        for (const k of op.secrets) scriptOf(w, lacking)?.secrets.delete(k);
        const keptBefore = secretsOf(w, holding);
        expect(await main(argv(op.cmd), w.deps)).toBe(0);
        expect(w.parsed().find((l) => l.step === op.cmd)?.data).toMatchObject({
          dryRun: false,
          installs: 2,
          written: 1,
          present: 1,
          failed_total: 0,
        });
        const put = secretsOf(w, lacking);
        for (const k of op.secrets) expect(put.has(k)).toBe(true);
        expect(secretsOf(w, holding)).toEqual(keptBefore);
        expect(w.audit().map((a) => a.action)).toContain(`cli.${op.cmd}.done`);
        // Rerun: nothing to write, nothing changes.
        w.lines.length = 0;
        const writesAt = secretWrites(w).length;
        expect(await main(argv(op.cmd), w.deps)).toBe(0);
        expect(w.parsed().find((l) => l.step === op.cmd)?.data).toMatchObject({
          written: 0,
          present: 2,
        });
        expect(secretWrites(w).length).toBe(writesAt);
        expect(secretsOf(w, lacking)).toEqual(put);
        // No key value reaches stdout.
        const out = w.lines.join("\n");
        for (const v of put.values()) expect(out).not.toContain(v);
      });

      it("an install that is not active is counted, with no id in the output", async () => {
        const w = world();
        const busy = await w.seed({}, "alpha");
        for (const k of op.secrets) scriptOf(w, busy)?.secrets.delete(k);
        w.db()
          .prepare("UPDATE installs SET state = 'upgrading' WHERE id = ?")
          .run(busy);
        expect(await main(argv(op.cmd, "--dry-run"), w.deps)).toBe(1);
        expect(w.parsed().find((l) => l.step === op.cmd)?.data).toMatchObject({
          installs: 1,
          not_active: 1,
          failed_total: 1,
        });
        const out = w.lines.join("\n");
        expect(out).not.toContain(busy);
        expect(out).not.toContain("alpha");
        expect(secretsOf(w, busy).has(op.secrets[0])).toBe(false);
      });

      it("--detail lists installs on a laptop and is refused in CI", async () => {
        const w = world();
        const id = await w.seed({}, "alpha");
        expect(await main(argv(op.cmd, "--dry-run", "--detail"), w.deps)).toBe(
          0,
        );
        expect(w.parsed().find((l) => l.step === op.cmd)?.data.detail).toEqual([
          { id, outcome: "present" },
        ]);
        const c = world({ ci: true });
        expect(await main(argv(op.cmd, "--detail"), c.deps)).toBe(1);
        expect(lastLine(c).message).toMatch(/refused in CI/);
        noCalls(c);
      });

      it("takes no --install, and prod is refused with a staging-only CI", async () => {
        const w = world();
        expect(
          await main(argv(op.cmd, "--install", "iaaaaaaaaaaa"), w.deps),
        ).toBe(1);
        noCalls(w);
        const c = world({ ci: true, env: "prod" });
        expect(await main([op.cmd, "--env", "prod", "--dry-run"], c.deps)).toBe(
          1,
        );
        expect(lastLine(c).message).toMatch(/prod refused/);
      });
    });
  }

  it("--dry-run and --detail belong to the backfills only", async () => {
    for (const flag of ["--dry-run", "--detail"]) {
      const w = world();
      expect(
        await main(STATUS("iaaaaaaaaaaa", "staging").concat(flag), w.deps),
      ).toBe(1);
      expect(lastLine(w)).toMatchObject({ step: "args", status: "error" });
      noCalls(w);
    }
  });
});

describe("backfill-byok-key (open-artifacts#5711)", () => {
  const K = "BYOK_ENCRYPTION_KEY";
  const scriptOf = (w: W, id: string) =>
    w.fake.script(NAMESPACES[w.env], names(id, w.env).script);

  let nextRlNs = 1_100_000;
  function seedSharedInstall(w: W, id: string, slug: string) {
    const rlNs = nextRlNs;
    nextRlNs += 8;
    w.db()
      .prepare(
        `INSERT INTO installs (id, slug, app_host, content_host, owner_email, inputs_hash, test_hooks, state, topology, rl_ns, created_at, updated_at)
VALUES (?, ?, ?, ?, 'owner@example.com', 'h', 0, 'active', 'shared', ?, ?, ?)`,
      )
      .run(
        id,
        slug,
        `${slug}.open-artifacts-staging.app`,
        `${slug}.open-artifacts-staging.page`,
        rlNs,
        NOW,
        NOW,
      );
    w.db()
      .prepare(
        "INSERT INTO install_lifecycle (install_id, source, serving_mode, created_at, updated_at) VALUES (?, 'admin', 'serving', ?, ?)",
      )
      .run(id, NOW, NOW);
    w.db()
      .prepare(
        "INSERT INTO shared_workspaces (install_id, sealed) VALUES (?, ?)",
      )
      .run(id, "v1.sealed-opaque-payload");
  }

  function wireManageInstallStub(
    w: W,
    presentIds: Set<string>,
    activeCredsIds: Set<string> = new Set(),
  ) {
    w.fake.onWorkflowCreate = (_workflow, body) => {
      const row = w
        .db()
        .prepare("SELECT install_id, args FROM jobs WHERE id = ?")
        .get(body.id) as { install_id: string; args: string };
      expect(JSON.parse(row.args)).toEqual({ action: "backfill_byok_key" });
      if (activeCredsIds.has(row.install_id)) {
        w.db()
          .prepare(
            "UPDATE jobs SET status='failed', error_code='invalid_state', error_message='The install is not in a state that allows this job. Reason: byok_key_missing_with_active_credentials', updated_at=? WHERE id=?",
          )
          .run(NOW, body.id);
        return;
      }
      const status = presentIds.has(row.install_id)
        ? "already_present"
        : "backfilled";
      if (status === "backfilled") presentIds.add(row.install_id);
      w.db()
        .prepare(
          "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?, ?, ?, 'vars.done', ?)",
        )
        .run(
          NOW,
          `job:${body.id}`,
          row.install_id,
          JSON.stringify({
            action: "backfill_byok_key",
            status,
          }),
        );
      w.db()
        .prepare(
          "UPDATE jobs SET status='done', finished_at=?, updated_at=? WHERE id=?",
        )
        .run(NOW, NOW, body.id);
    };
  }

  function ciWorld() {
    const c = world({ ci: true });
    c.files.set("/ci/token", {
      bytes: new TextEncoder().encode(`${c.fake.token}\n`),
      info: { mode: 0o100600, uid: 501, isFile: true },
    });
    c.deps.env.OA_HOSTED_TOKEN_FILE = "/ci/token";
    return c;
  }

  it("runs read-only dry-run, apply, post-apply dry-run, and idempotent rerun across both shared and dedicated installs", async () => {
    const w = world();
    const dedMissing = await w.seed({}, "ded-alpha");
    const dedHolding = await w.seed({}, "ded-beta");
    scriptOf(w, dedMissing)?.secrets.delete(K);
    const dedKeptBefore = scriptOf(w, dedHolding)?.secrets.get(K);

    const shMissing = "isharedcli01";
    const shHolding = "isharedcli02";
    seedSharedInstall(w, shMissing, "shared-alpha");
    seedSharedInstall(w, shHolding, "shared-beta");
    const presentShared = new Set<string>([shHolding]);
    wireManageInstallStub(w, presentShared);

    // Dry-run: strictly read-only on installs and control-plane jobs (shared installs without prior apply receipt report pending_check).
    expect(
      await main(
        ["backfill-byok-key", "--env", "staging", "--dry-run"],
        w.deps,
      ),
    ).toBe(0);
    expect(
      w.parsed().find((l) => l.step === "backfill-byok-key")?.data,
    ).toEqual({
      dry_run: true,
      scanned: 4,
      already_present: 1,
      would_backfill: 1,
      pending_check: 2,
      backfilled: 0,
      busy: 0,
      refused_active_credentials: 0,
      failed: 0,
      failed_total: 0,
    });
    expect(scriptOf(w, dedMissing)?.secrets.has(K)).toBe(false);
    expect(w.fake.workflowInstances.length).toBe(0);
    expect(
      (w.db().prepare("SELECT count(*) AS n FROM jobs").get() as { n: number })
        .n,
    ).toBe(0);
    expect(w.audit().filter((a) => !a.action.startsWith("cli."))).toEqual([]);

    // Apply: backfills both missing installs, leaves existing keys untouched.
    w.lines.length = 0;
    expect(await main(["backfill-byok-key", "--env", "staging"], w.deps)).toBe(
      0,
    );
    expect(
      w.parsed().find((l) => l.step === "backfill-byok-key")?.data,
    ).toEqual({
      dry_run: false,
      scanned: 4,
      already_present: 2,
      would_backfill: 0,
      pending_check: 0,
      backfilled: 2,
      busy: 0,
      refused_active_credentials: 0,
      failed: 0,
      failed_total: 0,
    });
    const mintedDed = scriptOf(w, dedMissing)?.secrets.get(K) as string;
    expect(mintedDed).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(scriptOf(w, dedHolding)?.secrets.get(K)).toBe(dedKeptBefore);
    expect(w.lines.join("\n")).not.toContain(mintedDed);

    // Post-apply dry-run: read-only, sees all 4 as already_present (pending_check: 0, would_backfill: 0).
    w.lines.length = 0;
    const wfCountAfterApply = w.fake.workflowInstances.length;
    expect(
      await main(
        ["backfill-byok-key", "--env", "staging", "--dry-run"],
        w.deps,
      ),
    ).toBe(0);
    expect(
      w.parsed().find((l) => l.step === "backfill-byok-key")?.data,
    ).toEqual({
      dry_run: true,
      scanned: 4,
      already_present: 4,
      would_backfill: 0,
      pending_check: 0,
      backfilled: 0,
      busy: 0,
      refused_active_credentials: 0,
      failed: 0,
      failed_total: 0,
    });
    expect(w.fake.workflowInstances.length).toBe(wfCountAfterApply);

    // Apply rerun: idempotent already_present across all 4.
    w.lines.length = 0;
    expect(await main(["backfill-byok-key", "--env", "staging"], w.deps)).toBe(
      0,
    );
    expect(
      w.parsed().find((l) => l.step === "backfill-byok-key")?.data,
    ).toEqual({
      dry_run: false,
      scanned: 4,
      already_present: 4,
      would_backfill: 0,
      pending_check: 0,
      backfilled: 0,
      busy: 0,
      refused_active_credentials: 0,
      failed: 0,
      failed_total: 0,
    });
    expect(scriptOf(w, dedMissing)?.secrets.get(K)).toBe(mintedDed);
  });

  it("enforces CI privacy: refuses --detail, exits non-zero on failures, and emits zero install IDs, slugs, secrets, or raw provider errors", async () => {
    const c = ciWorld();

    // --detail is refused in CI before any call with a fixed allowlisted error category.
    expect(
      await main(["backfill-byok-key", "--env", "staging", "--detail"], c.deps),
    ).toBe(1);
    expect(lastLine(c)).toMatchObject({
      step: "args",
      status: "error",
      error: "invalid_usage",
      message: "invalid_usage",
    });
    noCalls(c);

    // Seed mixed failure modes with sentinel strings that must NEVER appear in CI logs.
    c.lines.length = 0;
    const dedErr = await c.seed({}, "secret-customer-slug-ded");
    scriptOf(c, dedErr)?.secrets.delete(K);
    const shRefused = "isharedpriv1";
    const shBusy = "isharedpriv2";
    seedSharedInstall(c, shRefused, "secret-customer-slug-sh1");
    seedSharedInstall(c, shBusy, "secret-customer-slug-sh2");
    c.db()
      .prepare(
        `INSERT INTO jobs (id, kind, workflow, install_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at)
VALUES ('01JEBUSYJOB000000000000001', 'update', 'manage_install', ?, 'admin', 'admin:x', 'admin', 'r-busy', 'h', '{}', 'running', ?, ?)`,
      )
      .run(shBusy, NOW, NOW);
    wireManageInstallStub(c, new Set(), new Set([shRefused]));

    // Inject raw CF error with sentinel string for dedErr.
    c.fake.inject(
      (m, p) => m === "GET" && p.includes(names(dedErr, "staging").script),
      { status: 500, message: "SENTINEL_RAW_CF_PROVIDER_ERROR_TEXT", times: 5 },
    );

    expect(await main(["backfill-byok-key", "--env", "staging"], c.deps)).toBe(
      1,
    );
    const data = c.parsed().find((l) => l.step === "backfill-byok-key")?.data;
    expect(data).toEqual({
      dry_run: false,
      scanned: 3,
      already_present: 0,
      would_backfill: 0,
      pending_check: 0,
      backfilled: 0,
      busy: 1,
      refused_active_credentials: 1,
      failed: 1,
      failed_total: 3,
    });
    const output = `${c.lines.join("\n")}\n${c.errLines.join("\n")}`;
    for (const secret of [
      dedErr,
      shRefused,
      shBusy,
      "secret-customer-slug-ded",
      "secret-customer-slug-sh1",
      "secret-customer-slug-sh2",
      "SENTINEL_RAW_CF_PROVIDER_ERROR_TEXT",
      c.fake.token,
    ]) {
      expect(output).not.toContain(secret);
    }
  });

  it("emits ONLY fixed allowlisted error categories on pre-loop and stage failures in CI (ZERO sentinel on stdout AND stderr)", async () => {
    const SENTINEL = "synthetic-sentinel-d1-secret-id";
    const http400Sentinel = () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 7500, message: SENTINEL }],
          messages: [],
          result: null,
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );

    // 1. Inventory SELECT HTTP 400 with sentinel D1 error message.
    {
      const c = ciWorld();
      seedSharedInstall(c, "isharedinv01", "slug-inv-secret");
      c.deps.cf = (o) =>
        cfClient({
          ...o,
          sleep: async () => {},
          fetch: async (inputArg, init) => {
            const url =
              typeof inputArg === "string" ? inputArg : inputArg.toString();
            if (
              url.includes("/d1/database/") &&
              url.endsWith("/query") &&
              init?.body &&
              String(init.body).includes("FROM installs i")
            ) {
              return http400Sentinel();
            }
            return c.fake.fetch(inputArg, init);
          },
        });
      expect(
        await main(
          ["backfill-byok-key", "--env", "staging", "--dry-run"],
          c.deps,
        ),
      ).toBe(1);
      expect(
        c.parsed().find((l) => l.step === "backfill-byok-key"),
      ).toMatchObject({
        step: "backfill-byok-key",
        status: "error",
        error: "d1_request_failed",
        message: "d1_request_failed",
      });
      expect(c.lines.join("\n")).not.toContain(SENTINEL);
      expect(c.errLines.join("\n")).not.toContain(SENTINEL);
    }

    // 2. Audit SELECT HTTP 400 with sentinel D1 error message (during dry-run shared snapshot).
    {
      const c = ciWorld();
      seedSharedInstall(c, "isharedaud01", "slug-aud-secret");
      c.deps.cf = (o) =>
        cfClient({
          ...o,
          sleep: async () => {},
          fetch: async (inputArg, init) => {
            const url =
              typeof inputArg === "string" ? inputArg : inputArg.toString();
            if (
              url.includes("/d1/database/") &&
              url.endsWith("/query") &&
              init?.body &&
              String(init.body).includes("FROM hosted_audit a")
            ) {
              return http400Sentinel();
            }
            return c.fake.fetch(inputArg, init);
          },
        });
      expect(
        await main(
          ["backfill-byok-key", "--env", "staging", "--dry-run"],
          c.deps,
        ),
      ).toBe(1);
      expect(
        c.parsed().find((l) => l.step === "backfill-byok-key"),
      ).toMatchObject({
        step: "backfill-byok-key",
        status: "error",
        error: "audit_read_failed",
        message: "audit_read_failed",
      });
      expect(c.lines.join("\n")).not.toContain(SENTINEL);
      expect(c.errLines.join("\n")).not.toContain(SENTINEL);
    }

    // 3. Token read failure (both bad file open error carrying sentinel AND tokenVerify HTTP 400 with sentinel).
    {
      const c = ciWorld();
      c.deps.openNoFollow = () => {
        const err = new Error(SENTINEL) as Error & { code?: string };
        err.code = SENTINEL;
        throw err;
      };
      expect(
        await main(
          ["backfill-byok-key", "--env", "staging", "--dry-run"],
          c.deps,
        ),
      ).toBe(1);
      expect(lastLine(c)).toMatchObject({
        step: "token",
        status: "error",
        error: "token_read_failed",
        message: "token_read_failed",
      });
      expect(c.lines.join("\n")).not.toContain(SENTINEL);
      expect(c.errLines.join("\n")).not.toContain(SENTINEL);
    }
    {
      const c = ciWorld();
      c.deps.cf = (o) =>
        cfClient({
          ...o,
          sleep: async () => {},
          fetch: async (inputArg, init) => {
            const url =
              typeof inputArg === "string" ? inputArg : inputArg.toString();
            if (url.endsWith("/user/tokens/verify")) {
              return http400Sentinel();
            }
            return c.fake.fetch(inputArg, init);
          },
        });
      expect(
        await main(
          ["backfill-byok-key", "--env", "staging", "--dry-run"],
          c.deps,
        ),
      ).toBe(1);
      expect(lastLine(c)).toMatchObject({
        step: "token",
        status: "error",
        error: "token_read_failed",
        message: "token_read_failed",
      });
      expect(c.lines.join("\n")).not.toContain(SENTINEL);
      expect(c.errLines.join("\n")).not.toContain(SENTINEL);
    }

    // 4. Workflow create failure (HTTP 400 with sentinel).
    {
      const c = ciWorld();
      seedSharedInstall(c, "isharedwf001", "slug-wf-secret");
      c.deps.cf = (o) =>
        cfClient({
          ...o,
          sleep: async () => {},
          fetch: async (inputArg, init) => {
            const url =
              typeof inputArg === "string" ? inputArg : inputArg.toString();
            if (url.includes("/workflows/oa-s-manage-install/instances")) {
              return http400Sentinel();
            }
            return c.fake.fetch(inputArg, init);
          },
        });
      expect(
        await main(["backfill-byok-key", "--env", "staging"], c.deps),
      ).toBe(1);
      expect(
        c.parsed().find((l) => l.step === "backfill-byok-key")?.data,
      ).toMatchObject({
        scanned: 1,
        failed: 1,
        failed_total: 1,
      });
      expect(c.lines.join("\n")).not.toContain(SENTINEL);
      expect(c.errLines.join("\n")).not.toContain(SENTINEL);
    }
  });

  it("fails non-zero on malformed D1 HTTP 200 envelopes and rejects dryRun:true receipts on apply (keeps genuine empty SELECT exit 0)", async () => {
    for (const bad of [
      { success: true, result: [] },
      { success: true, result: [{ success: false, results: [] }] },
      { success: true, result: [{ success: true }] },
    ]) {
      const c = ciWorld();
      seedSharedInstall(c, "isharedmalf1", "slug-malf");
      c.deps.cf = (o) =>
        cfClient({
          ...o,
          sleep: async () => {},
          fetch: async (inputArg, init) => {
            const url =
              typeof inputArg === "string" ? inputArg : inputArg.toString();
            if (
              url.includes("/d1/database/") &&
              url.endsWith("/query") &&
              init?.body &&
              String(init.body).includes("FROM installs i")
            ) {
              return new Response(JSON.stringify(bad), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return c.fake.fetch(inputArg, init);
          },
        });
      expect(
        await main(
          ["backfill-byok-key", "--env", "staging", "--dry-run"],
          c.deps,
        ),
      ).toBe(1);
      expect(
        c.parsed().find((l) => l.step === "backfill-byok-key"),
      ).toMatchObject({
        step: "backfill-byok-key",
        status: "error",
        error: "d1_malformed_response",
        message: "d1_malformed_response",
      });
    }

    // Genuine empty SELECT exits 0 with scanned: 0.
    {
      const c = ciWorld();
      expect(
        await main(
          ["backfill-byok-key", "--env", "staging", "--dry-run"],
          c.deps,
        ),
      ).toBe(0);
      expect(
        c.parsed().find((l) => l.step === "backfill-byok-key")?.data,
      ).toMatchObject({ scanned: 0, failed_total: 0 });
    }

    // Feeding apply a dryRun:true receipt (would_backfill OR already_present) MUST fail non-zero!
    for (const badReceipt of [
      { action: "backfill_byok_key", status: "would_backfill", dryRun: true },
      { action: "backfill_byok_key", status: "already_present", dryRun: true },
    ]) {
      const c = ciWorld();
      const id = "isharedrcp01";
      seedSharedInstall(c, id, "slug-rcp");
      c.fake.onWorkflowCreate = (_wf, body) => {
        c.db()
          .prepare(
            "INSERT INTO hosted_audit (at, actor, install_id, action, detail) VALUES (?, ?, ?, 'vars.done', ?)",
          )
          .run(NOW, `job:${body.id}`, id, JSON.stringify(badReceipt));
        c.db()
          .prepare(
            "UPDATE jobs SET status='done', finished_at=?, updated_at=? WHERE id=?",
          )
          .run(NOW, NOW, body.id);
      };
      expect(
        await main(["backfill-byok-key", "--env", "staging"], c.deps),
      ).toBe(1);
      expect(
        c.parsed().find((l) => l.step === "backfill-byok-key")?.data,
      ).toMatchObject({
        scanned: 1,
        backfilled: 0,
        already_present: 0,
        failed: 1,
        failed_total: 1,
      });
    }
  });

  it("supports --detail on a laptop with topology and outcome", async () => {
    const w = world();
    const dedId = await w.seed({}, "lap-ded");
    const shId = "isharedlap01";
    seedSharedInstall(w, shId, "lap-shared");
    expect(
      await main(
        ["backfill-byok-key", "--env", "staging", "--dry-run", "--detail"],
        w.deps,
      ),
    ).toBe(0);
    const data = w.parsed().find((l) => l.step === "backfill-byok-key")?.data;
    expect(data.detail).toEqual(
      [
        { id: dedId, topology: "dedicated", outcome: "already_present" },
        { id: shId, topology: "shared", outcome: "pending_check" },
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    );
  });
});
