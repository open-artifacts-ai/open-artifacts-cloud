// platform-tags.sh (#1040): every platform Worker of an env runs exactly the
// release tag (the "workers/tag" annotation on the one version its newest
// deployment serves at 100%). Read-only; fails closed on any API error. curl
// is a stub; the token reaches it on stdin only.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sandbox, script } from "./stubs.ts";

const TOK = "cfut_TOKEN_never_printed_0123456789";
const ACCT = "26ac346086d4405f7a976d48747a2a75";
const TAG = "v0.90.3";
const APPS = [
  "auth-broker",
  "directory-broker",
  "provisioner",
  "dispatch",
  "scheduler",
  "inventory",
  "provisioning",
  "shared-app",
];
const vid = (i: number) =>
  `${String(i).repeat(8)}-0000-4000-8000-${String(i).repeat(12)}`;

// curl: answers GET .../workers/scripts/<w>/deployments and
// .../versions/<id> from $STATE/<w>/{deployments,version-<id>}; NETERR fails.
// The nth read of a file answers <file>.<n> when that exists (read lag).
const curl = `cfg="$(cat)"
case "$cfg" in *"Bearer $TOK_EXPECT"*) ;; *) echo '{"success":false,"errors":[{"message":"bad token"}]}'; exit 0 ;; esac
url="\${@: -1}"; path="\${url#https://api.cloudflare.com/client/v4}"
case "$path" in
  "/accounts/$STUB_ACCT/workers/scripts/"*/deployments) w="\${path#/accounts/$STUB_ACCT/workers/scripts/}"; f="$STATE/\${w%%/*}/deployments" ;;
  "/accounts/$STUB_ACCT/workers/scripts/"*/versions/*) w="\${path#/accounts/$STUB_ACCT/workers/scripts/}"; f="$STATE/\${w%%/*}/version-\${path##*/}" ;;
  *) echo "UNEXPECTED $path" >> "$STUB_LOG"; echo '{"success":false}'; exit 0 ;;
esac
n=$(( $(cat "$f.n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$f.n"
[ -f "$f.$n" ] && f="$f.$n"
[ -f "$f" ] || { echo '{"success":false,"errors":[{"code":10007,"message":"not found"}]}'; exit 0; }
[ "$(cat "$f")" = NETERR ] && { echo "curl: (6) Could not resolve host" >&2; exit 6; }
cat "$f"`;

const ok = (result: unknown) =>
  JSON.stringify({ success: true, errors: [], result });
const deployment = (versions: { version_id: string; percentage: number }[]) =>
  ok({
    deployments: [
      // An older deployment first: the newest by created_on counts.
      {
        id: "old",
        created_on: "2026-10-01T00:00:00.000000Z",
        strategy: "percentage",
        versions: [{ version_id: vid(9), percentage: 100 }],
      },
      {
        id: "new",
        created_on: "2026-11-01T00:00:00.000000Z",
        strategy: "percentage",
        versions,
      },
    ],
  });
const version = (id: string, tag?: string) =>
  ok({
    id,
    number: 7,
    annotations: tag === undefined ? {} : { "workers/tag": tag },
  });

// A list answers its entries in turn, then its last one for good.
type Body = string | string[];
type Fx = Record<string, { deployments?: Body; versions?: [string, Body][] }>;
const allTagged = (env = "s", tag = TAG): Fx =>
  Object.fromEntries(
    APPS.map((a, i) => [
      `oa-${env}-${a}`,
      {
        deployments: deployment([{ version_id: vid(i + 1), percentage: 100 }]),
        versions: [[vid(i + 1), version(vid(i + 1), tag)]],
      },
    ]),
  );

const run = (
  fx: Fx,
  args = ["staging", TAG],
  env: Record<string, string> = {},
) => {
  const sb = sandbox({ curl });
  const put = (file: string, body: Body) => {
    const seq = typeof body === "string" ? [body] : body;
    for (const [i, b] of seq.entries()) writeFileSync(`${file}.${i + 1}`, b);
    writeFileSync(file, seq[seq.length - 1] as string);
  };
  for (const [w, f] of Object.entries(fx)) {
    mkdirSync(join(sb.dir, w), { recursive: true });
    if (f.deployments) put(join(sb.dir, w, "deployments"), f.deployments);
    for (const [id, body] of f.versions ?? [])
      put(join(sb.dir, w, `version-${id}`), body);
  }
  const r = sb.run(["bash", script("platform-tags.sh"), ...args], {
    env: {
      STATE: sb.dir,
      CLOUDFLARE_API_TOKEN: TOK,
      TOK_EXPECT: TOK,
      CLOUDFLARE_ACCOUNT_ID: ACCT,
      STUB_ACCT: ACCT,
      PLATFORM_TAGS_SLEEP: "0",
      ...env,
    },
  });
  const log = sb.log();
  // The token is never in curl's argv, stdout or stderr.
  expect([r.out, r.err, ...log].join("\n")).not.toContain(TOK);
  expect(log.filter((l) => l.startsWith("UNEXPECTED"))).toEqual([]);
  return { ...r, log };
};

describe("platform-tags.sh", () => {
  it("checks the isolated red-line Worker when the run deployed it, on staging only", () => {
    const app = "oa-s-redline-app";
    const env = { PLATFORM_TAGS_REDLINE: "1", PLATFORM_TAGS_ATTEMPTS: "2" };
    const on = (tags: string[]): Fx => ({
      ...allTagged(),
      [app]: {
        deployments: deployment([{ version_id: vid(9), percentage: 100 }]),
        versions: [[vid(9), tags.map((t) => version(vid(9), t))]],
      },
    });
    expect(run(allTagged(), undefined, env).code).toBe(1);
    expect(run(on(["v0.1.0"]), undefined, env).code).toBe(1);
    // Read lag just after its deploy is waited out.
    const ok = run(on(["v0.1.0", TAG]), undefined, env);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain(`ok ${app} runs ${TAG}`);
    // Unset, a stale one is neither read nor required.
    expect(run(on(["v0.1.0"])).code).toBe(0);
    const prod = run(allTagged("p"), ["prod", TAG], env);
    expect(prod.code).toBe(2);
    expect(prod.log).toEqual([]);
  });
  it.each(["staging", "prod"])(
    "checks the active shared version when %s was bootstrapped",
    (target) => {
      const env = { SHARED_RUNTIME_STAGE: "1", PLATFORM_TAGS_ATTEMPTS: "1" };
      const prefix = target === "prod" ? "p" : "s";
      const fx = allTagged(prefix);
      const args = [target, TAG];
      const app = `oa-${prefix}-shared-app`;
      delete fx[app];
      expect(run(fx, args).code).toBe(1);
      const v = vid(9);
      fx[app] = {
        deployments: deployment([{ version_id: v, percentage: 100 }]),
        versions: [[v, version(v, TAG)]],
      };
      expect(run(fx, args, env).out).toContain(`ok ${app} runs ${TAG}`);
      fx[app].versions = [[v, version(v, "v9.9.9")]];
      expect(run(fx, args, env).code).toBe(1);
      expect(run(fx, args, { ...env, SHARED_RUNTIME_STAGE: "0" }).code).toBe(1);
      fx[app].versions = [[v, version(vid(8), TAG)]];
      expect(run(fx, args, env).code).toBe(1);
      fx[app].deployments = deployment([
        { version_id: v, percentage: 80 },
        { version_id: vid(8), percentage: 20 },
      ]);
      expect(run(fx, args, env).err).toContain("split deployment");
    },
  );

  it("all eight Workers on the tag: one ok line each, exit 0", () => {
    const r = run(allTagged());
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const lines = r.out.trim().split("\n");
    expect(lines).toHaveLength(APPS.length);
    for (const [i, a] of APPS.entries())
      expect(lines[i]).toBe(
        `ok oa-s-${a} runs ${TAG} (version ${vid(i + 1).slice(0, 8)})`,
      );
    // Two GETs per Worker, every one by curl -K - (the token on stdin).
    const calls = r.log.filter((l) => l.startsWith("curl "));
    expect(calls).toHaveLength(2 * APPS.length);
    for (const c of calls) expect(c).toMatch(/^curl -sS -K - https:\/\//);
  });

  it("billing (staging only) is read back too when the run deployed it, and never otherwise", () => {
    const fx = allTagged();
    fx["oa-s-billing"] = {
      deployments: deployment([{ version_id: vid(9), percentage: 100 }]),
      versions: [[vid(9), version(vid(9), TAG)]],
    };
    const r = run(fx, ["staging", TAG], { PLATFORM_TAGS_BILLING: "1" });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toHaveLength(APPS.length + 1);
    expect(r.out).toContain(`ok oa-s-billing runs ${TAG}`);
    // Billing on another tag fails the run, naming it.
    fx["oa-s-billing"] = {
      deployments: deployment([{ version_id: vid(9), percentage: 100 }]),
      versions: [[vid(9), version(vid(9), "v0.1.0")]],
    };
    const bad = run(fx, ["staging", TAG], {
      PLATFORM_TAGS_BILLING: "1",
      PLATFORM_TAGS_ATTEMPTS: "1",
    });
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("oa-s-billing runs v0.1.0");
    // Without the flag billing is not read at all.
    const plain = run(fx);
    expect(plain.code, plain.err).toBe(0);
    expect(plain.log.some((l) => l.includes("oa-s-billing"))).toBe(false);
  });

  it("prod reads oa-p-billing back too when the run deployed it, and not otherwise", () => {
    const fx = allTagged("p");
    fx["oa-p-billing"] = {
      deployments: deployment([{ version_id: vid(9), percentage: 100 }]),
      versions: [[vid(9), version(vid(9), TAG)]],
    };
    const r = run(fx, ["prod", TAG], { PLATFORM_TAGS_BILLING: "1" });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`ok oa-p-billing runs ${TAG}`);
    const plain = run(fx, ["prod", TAG]);
    expect(plain.code, plain.err).toBe(0);
    expect(plain.log.some((l) => l.includes("oa-p-billing"))).toBe(false);
  });

  it("mcp-gateway is read back when PLATFORM_TAGS_MCP_GATEWAY is set, on staging and prod, and omitted otherwise", () => {
    for (const [env, p] of [
      ["staging", "s"],
      ["prod", "p"],
    ] as const) {
      const fx = allTagged(p);
      fx[`oa-${p}-mcp-gateway`] = {
        deployments: deployment([{ version_id: vid(9), percentage: 100 }]),
        versions: [[vid(9), version(vid(9), TAG)]],
      };
      const okRes = run(fx, [env, TAG], { PLATFORM_TAGS_MCP_GATEWAY: "1" });
      expect(okRes.code, okRes.err).toBe(0);
      expect(okRes.out).toContain(`ok oa-${p}-mcp-gateway runs ${TAG}`);

      fx[`oa-${p}-mcp-gateway`] = {
        deployments: deployment([{ version_id: vid(9), percentage: 100 }]),
        versions: [[vid(9), version(vid(9), "v0.1.0")]],
      };
      const bad = run(fx, [env, TAG], {
        PLATFORM_TAGS_MCP_GATEWAY: "1",
        PLATFORM_TAGS_ATTEMPTS: "1",
      });
      expect(bad.code).toBe(1);
      expect(bad.err).toContain(`oa-${p}-mcp-gateway runs v0.1.0`);

      const plain = run(fx, [env, TAG]);
      expect(plain.code, plain.err).toBe(0);
      expect(plain.log.some((l) => l.includes(`oa-${p}-mcp-gateway`))).toBe(
        false,
      );
    }
  });

  it("prod reads the oa-p- Workers", () => {
    const r = run(allTagged("p"), ["prod", TAG]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("ok oa-p-provisioning runs v0.90.3");
  });

  it("an untagged Worker fails after its retries, naming it and its version; the others still report", () => {
    const fx = allTagged();
    fx["oa-s-auth-broker"] = {
      deployments: deployment([{ version_id: vid(1), percentage: 100 }]),
      versions: [[vid(1), version(vid(1))]],
    };
    const r = run(fx);
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      `oa-s-auth-broker runs untagged version ${vid(1).slice(0, 8)}`,
    );
    expect(r.out.trim().split("\n")).toHaveLength(APPS.length - 1);
    expect(r.out).not.toContain("ok oa-s-auth-broker");
  });

  it("a Worker on another tag fails, naming what it runs", () => {
    const fx = allTagged();
    fx["oa-s-scheduler"] = {
      deployments: deployment([{ version_id: vid(5), percentage: 100 }]),
      versions: [[vid(5), version(vid(5), "v0.90.2")]],
    };
    const r = run(fx);
    expect(r.code).toBe(1);
    expect(r.err).toContain("oa-s-scheduler runs v0.90.2");
    expect(r.err).toContain("not v0.90.3");
  });

  it("a non-release tag is named, not echoed", () => {
    const fx = allTagged();
    fx["oa-s-dispatch"] = {
      deployments: deployment([{ version_id: vid(4), percentage: 100 }]),
      versions: [[vid(4), version(vid(4), "$(rm -rf) hi")]],
    };
    const r = run(fx);
    expect(r.code).toBe(1);
    expect(r.err).toContain("oa-s-dispatch runs version");
    expect(r.err).not.toContain("rm -rf");
  });

  it("a split deployment fails, even when both versions carry the tag", () => {
    const fx = allTagged();
    fx["oa-s-provisioner"] = {
      deployments: deployment([
        { version_id: vid(3), percentage: 50 },
        { version_id: vid(7), percentage: 50 },
      ]),
      versions: [
        [vid(3), version(vid(3), TAG)],
        [vid(7), version(vid(7), TAG)],
      ],
    };
    const r = run(fx);
    expect(r.code).toBe(1);
    expect(r.err).toContain("oa-s-provisioner runs a split deployment");
  });

  it("any API error fails closed, naming the Worker", () => {
    const cases: [string, Fx[string]][] = [
      // A missing Worker (10007), a refused call, a network error, an
      // unreadable version, no deployment at all.
      ["oa-s-inventory", {}],
      [
        "oa-s-inventory",
        {
          deployments: JSON.stringify({
            success: false,
            errors: [{ code: 10000, message: "Authentication error" }],
          }),
        },
      ],
      ["oa-s-inventory", { deployments: "NETERR" }],
      [
        "oa-s-inventory",
        {
          deployments: deployment([{ version_id: vid(6), percentage: 100 }]),
          versions: [],
        },
      ],
      ["oa-s-inventory", { deployments: ok({ deployments: [] }) }],
      ["oa-s-inventory", { deployments: "not json" }],
    ];
    for (const [w, f] of cases) {
      const fx = allTagged();
      fx[w] = f;
      const r = run(fx);
      expect(r.code, JSON.stringify(f)).toBe(1);
      expect(r.err).toContain(w);
      expect(r.out).not.toContain(`ok ${w}`);
    }
  });

  // Read-after-write lag just after a deploy (#1327).
  const notFound = JSON.stringify({
    success: false,
    errors: [{ code: 100146, message: "This version could not be found." }],
  });
  const reads = (log: string[], w: string) =>
    log.filter((l) => l.startsWith("curl ") && l.includes(`/${w}/`)).length;
  const retries = (err: string) =>
    err.split("\n").filter((l) => l.startsWith("retry "));

  it("a version that reads 100146 and then appears passes, one retry line per retry", () => {
    const fx = allTagged();
    fx["oa-s-provisioning"] = {
      deployments: deployment([{ version_id: vid(7), percentage: 100 }]),
      versions: [[vid(7), [notFound, notFound, version(vid(7), TAG)]]],
    };
    const r = run(fx);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(
      `ok oa-s-provisioning runs ${TAG} (version ${vid(7).slice(0, 8)})`,
    );
    expect(retries(r.err)).toEqual([
      expect.stringMatching(
        /^retry oa-s-provisioning: attempt 1 of 6 .*100146/,
      ),
      expect.stringMatching(
        /^retry oa-s-provisioning: attempt 2 of 6 .*100146/,
      ),
    ]);
    expect(r.err.split("\n").filter(Boolean)).toHaveLength(2);
    expect(reads(r.log, "oa-s-provisioning")).toBe(6);
  });

  it("100146 on every attempt fails with today's message after the last attempt", () => {
    const fx = allTagged();
    fx["oa-s-scheduler"] = {
      deployments: deployment([{ version_id: vid(5), percentage: 100 }]),
      versions: [[vid(5), notFound]],
    };
    const r = run(fx, ["staging", TAG], { PLATFORM_TAGS_ATTEMPTS: "3" });
    expect(r.code).toBe(1);
    expect(retries(r.err)).toHaveLength(2);
    expect(r.err).toContain(
      `oa-s-scheduler: read version ${vid(5).slice(0, 8)} failed: [{"code":100146,`,
    );
    expect(r.err).toContain(
      "platform Workers in staging are not all on v0.90.3",
    );
    expect(r.out).not.toContain("ok oa-s-scheduler");
    expect(r.out.trim().split("\n")).toHaveLength(APPS.length - 1);
    expect(reads(r.log, "oa-s-scheduler")).toBe(6);
  });

  it("defaults to 6 attempts", () => {
    const fx = allTagged();
    fx["oa-s-scheduler"] = {
      deployments: deployment([{ version_id: vid(5), percentage: 100 }]),
      versions: [[vid(5), notFound]],
    };
    const r = run(fx);
    expect(r.code).toBe(1);
    expect(retries(r.err)).toHaveLength(5);
    expect(r.err).toContain("attempt 5 of 6");
    expect(reads(r.log, "oa-s-scheduler")).toBe(12);
  });

  it("an older release tag and then the new one passes", () => {
    const fx = allTagged();
    fx["oa-s-inventory"] = {
      deployments: [
        deployment([{ version_id: vid(9), percentage: 100 }]),
        deployment([{ version_id: vid(6), percentage: 100 }]),
      ],
      versions: [
        [vid(9), version(vid(9), "v0.90.2")],
        [vid(6), version(vid(6), TAG)],
      ],
    };
    const r = run(fx);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(
      `ok oa-s-inventory runs ${TAG} (version ${vid(6).slice(0, 8)})`,
    );
    expect(retries(r.err)).toEqual([
      expect.stringMatching(
        /^retry oa-s-inventory: attempt 1 of 6 .*runs v0\.90\.2/,
      ),
    ]);
  });

  it("an older release tag on every attempt fails with today's message", () => {
    const fx = allTagged();
    fx["oa-s-inventory"] = {
      deployments: deployment([{ version_id: vid(6), percentage: 100 }]),
      versions: [[vid(6), version(vid(6), "v0.90.2")]],
    };
    const r = run(fx, ["staging", TAG], { PLATFORM_TAGS_ATTEMPTS: "2" });
    expect(r.code).toBe(1);
    expect(retries(r.err)).toHaveLength(1);
    expect(r.err).toContain(
      `oa-s-inventory runs v0.90.2 (version ${vid(6).slice(0, 8)}), not ${TAG}`,
    );
  });

  // Provisioning's deploy: tagged deploy, secret put (untagged), tagged deploy.
  it("an untagged newest version and then the tagged one passes", () => {
    const fx = allTagged();
    fx["oa-s-provisioning"] = {
      deployments: [
        deployment([{ version_id: vid(8), percentage: 100 }]),
        deployment([{ version_id: vid(7), percentage: 100 }]),
      ],
      versions: [
        [vid(8), version(vid(8))],
        [vid(7), version(vid(7), TAG)],
      ],
    };
    const r = run(fx);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(
      `ok oa-s-provisioning runs ${TAG} (version ${vid(7).slice(0, 8)})`,
    );
    expect(retries(r.err)).toEqual([
      expect.stringMatching(
        /^retry oa-s-provisioning: attempt 1 of 6 .*runs untagged version/,
      ),
    ]);
  });

  it("an untagged newest version on every attempt fails with today's message", () => {
    const fx = allTagged();
    fx["oa-s-provisioning"] = {
      deployments: deployment([{ version_id: vid(8), percentage: 100 }]),
      versions: [[vid(8), version(vid(8))]],
    };
    const r = run(fx, ["staging", TAG], { PLATFORM_TAGS_ATTEMPTS: "3" });
    expect(r.code).toBe(1);
    expect(retries(r.err)).toHaveLength(2);
    expect(r.err).toContain(
      `oa-s-provisioning runs untagged version ${vid(8).slice(0, 8)}`,
    );
    expect(reads(r.log, "oa-s-provisioning")).toBe(6);
  });

  it("a split deployment, another API error, no deployment, an unexpected version id or a non-release tag fails with no retry", () => {
    const cases: [string, Fx[string]][] = [
      [
        "oa-s-provisioner",
        {
          deployments: deployment([
            { version_id: vid(3), percentage: 50 },
            { version_id: vid(7), percentage: 50 },
          ]),
        },
      ],
      [
        "oa-s-provisioner",
        {
          deployments: deployment([{ version_id: vid(3), percentage: 100 }]),
          versions: [
            [
              vid(3),
              JSON.stringify({
                success: false,
                errors: [{ code: 10000, message: "Authentication error" }],
              }),
            ],
          ],
        },
      ],
      [
        "oa-s-provisioner",
        {
          // 100146 next to another error is not lag.
          deployments: deployment([{ version_id: vid(3), percentage: 100 }]),
          versions: [
            [
              vid(3),
              JSON.stringify({
                success: false,
                errors: [
                  { code: 100146, message: "not found" },
                  { code: 10000, message: "Authentication error" },
                ],
              }),
            ],
          ],
        },
      ],
      [
        "oa-s-provisioner",
        {
          deployments: JSON.stringify({
            success: false,
            errors: [{ code: 100146, message: "not found" }],
          }),
        },
      ],
      ["oa-s-provisioner", { deployments: ok({ deployments: [] }) }],
      [
        "oa-s-provisioner",
        {
          deployments: deployment([
            { version_id: "not-a-version-id", percentage: 100 },
          ]),
        },
      ],
      [
        "oa-s-provisioner",
        {
          deployments: deployment([{ version_id: vid(3), percentage: 100 }]),
          versions: [[vid(3), version(vid(3), "v0.90.3-rc.1")]],
        },
      ],
      [
        "oa-s-provisioner",
        {
          deployments: deployment([{ version_id: vid(3), percentage: 100 }]),
          versions: [[vid(3), "not json"]],
        },
      ],
    ];
    for (const [w, f] of cases) {
      const fx = allTagged();
      fx[w] = f;
      const r = run(fx);
      expect(r.code, JSON.stringify(f)).toBe(1);
      expect(retries(r.err), JSON.stringify(f)).toEqual([]);
      expect(r.err).toContain(w);
      expect(r.out).not.toContain(`ok ${w}`);
      expect(reads(r.log, w), JSON.stringify(f)).toBeLessThanOrEqual(2);
    }
  });

  it("refuses bad retry settings before any call", () => {
    const bad: Record<string, string>[] = [
      { PLATFORM_TAGS_ATTEMPTS: "0" },
      { PLATFORM_TAGS_ATTEMPTS: "x" },
      { PLATFORM_TAGS_SLEEP: "-1" },
      { PLATFORM_TAGS_SLEEP: "1.5" },
    ];
    for (const env of bad) {
      const r = run(allTagged(), ["staging", TAG], env);
      expect(r.code, JSON.stringify(env)).toBe(2);
      expect(r.log).toEqual([]);
    }
  });

  it("refuses bad arguments and a missing token or account before any call", () => {
    for (const args of [
      ["staging"],
      ["dev", TAG],
      ["staging", "0.90.3"],
      ["staging", "v0.90.3-rc.1"],
    ]) {
      const r = run(allTagged(), args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.log).toEqual([]);
    }
    const noTok = run(allTagged(), ["staging", TAG], {
      CLOUDFLARE_API_TOKEN: "",
    });
    expect(noTok.code).not.toBe(0);
    expect(noTok.log).toEqual([]);
    const noAcct = run(allTagged(), ["staging", TAG], {
      CLOUDFLARE_ACCOUNT_ID: "",
    });
    expect(noAcct.code).not.toBe(0);
    expect(noAcct.log).toEqual([]);
  });
});
