import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox, write } from "../ci/stubs.ts";

// promote-worker.sh <env> <app> <version-id> and rollback-worker.sh <env> <app>
// (cloud #732): the one live step per Worker. The wrapper (deploy-platform-
// worker.sh in WRANGLER_MODE=promote or rollback) and Cloudflare's API are stubs.
const PROMOTE = join(root, "scripts/ops/promote-worker.sh");
const ROLLBACK = join(root, "scripts/ops/rollback-worker.sh");
const ACCT = "26ac346086d4405f7a976d48747a2a75";
const TOKEN = "cf-token-SHOULD-NEVER-APPEAR";
const TAG = "v1.2.3";
const NEW = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NEW1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"; // an earlier attempt's version of this release
const OLD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OLDER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

type Dep = { at: string; versions: [string, number][] };
const deployments = (d: Dep[]) =>
  JSON.stringify({
    success: true,
    result: {
      deployments: d.map((x, i) => ({
        id: `dep${i}`,
        created_on: x.at,
        versions: x.versions.map(([version_id, percentage]) => ({
          version_id,
          percentage,
        })),
      })),
    },
  });

// curl: deployments and versions from state files; a write is logged.
const curl = `cfg="$(cat)"
case "$cfg" in *"Bearer $CLOUDFLARE_API_TOKEN"*) ;; *) echo '{"success":false,"errors":[{"code":10000}]}'; exit 0 ;; esac
url="\${@: -1}"
path="\${url#*/client/v4}"
code=""; case "$cfg" in *write-out*) code=$'\\n200' ;; esac
case "$path" in
  */deployments) printf '%s%s' "$(cat "$STATE/deployments.json")" "$code" ;;
  */versions/*) v="\${path##*/}"; f="$STATE/version-$v.json"
    if [ -f "$f" ]; then printf '%s%s' "$(cat "$f")" "$code"; else printf '%s%s' '{"success":false,"errors":[{"code":100146}]}' "$code"; fi ;;
  *) echo "UNSTUBBED curl $path" >> "$STUB_LOG"; printf '%s%s' '{"success":false,"errors":[{"code":1}]}' "$code" ;;
esac`;

// The wrapper: logs its mode and version; on success it makes after.json (when
// the case wrote one) the deployments list, as the real promote would.
const wrapper = `#!/usr/bin/env bash
echo "wrapper $1 $2 mode=$WRANGLER_MODE version=$VERSION_ID tag=$DEPLOY_TAG" >> "$STUB_LOG"
[ ! -f "$STATE/fail-wrapper" ] || exit 1
[ ! -f "$STATE/after.json" ] || cp "$STATE/after.json" "$STATE/deployments.json"
exit 0
`;

const setup = (deps: Dep[], tags: Record<string, string | null>) => {
  const sb = sandbox({ curl });
  const state = join(sb.dir, "state");
  mkdirSync(state);
  writeFileSync(join(state, "deployments.json"), deployments(deps));
  for (const [v, t] of Object.entries(tags))
    writeFileSync(
      join(state, `version-${v}.json`),
      JSON.stringify({
        success: true,
        result: {
          id: v,
          resources: { script_runtime: { migration_tag: "v2" } },
          annotations: t === null ? {} : { "workers/tag": t },
        },
      }),
    );
  const w = join(sb.dir, "wrapper.sh");
  write(w, wrapper);
  chmodSync(w, 0o755);
  const run = (
    script: string,
    args: string[],
    env: Record<string, string> = {},
  ) => {
    const r = sb.run(["bash", script, ...args], {
      env: {
        CLOUDFLARE_API_TOKEN: TOKEN,
        CLOUDFLARE_ACCOUNT_ID: ACCT,
        DEPLOY_TAG: TAG,
        DEPLOY_WRAPPER: w,
        STATE: state,
        CF_RETRY_SLEEP: "0",
        PROMOTE_READBACK_SLEEP: "0",
        ...env,
      },
    });
    return { ...r, log: sb.log(), all: [r.out, r.err, ...sb.log()].join("\n") };
  };
  // What the deployments list reads once the wrapper has run.
  const after = (d: Dep[]) =>
    writeFileSync(join(state, "after.json"), deployments(d));
  return { sb, state, run, after };
};

describe("promote-worker.sh", () => {
  const OLDDEP: Dep = { at: "2026-01-01T00:00:00Z", versions: [[OLD, 100]] };

  it("runs the wrapper in promote mode with the id, then reads back that the newest deployment is 100% on it", () => {
    const s = setup([OLDDEP], { [OLD]: "v1.2.2", [NEW]: TAG });
    s.after([OLDDEP, { at: "2026-03-01T00:00:00Z", versions: [[NEW, 100]] }]);
    const r = s.run(PROMOTE, ["prod", "provisioner", NEW]);
    expect(r.code, r.all).toBe(0);
    expect(r.log).toContain(
      `wrapper provisioner prod mode=promote version=${NEW} tag=${TAG}`,
    );
    expect(r.out).toContain(`oa-p-provisioner is on ${NEW}`);
    expect(r.all).not.toContain(TOKEN);
  });

  it("fails when the newest deployment is not 100% on the id after the wrapper", () => {
    const s = setup([OLDDEP], { [OLD]: "v1.2.2" });
    const r = s.run(PROMOTE, ["prod", "provisioner", NEW]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("oa-p-provisioner");
    expect(r.err).toContain(NEW);
  });

  it("fails when the newest deployment is split", () => {
    const s = setup(
      [
        OLDDEP,
        {
          at: "2026-03-01T00:00:00Z",
          versions: [
            [NEW, 50],
            [OLD, 50],
          ],
        },
      ],
      {},
    );
    const r = s.run(PROMOTE, ["staging", "dispatch", NEW]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("split");
  });

  it("a failing wrapper fails the promote and reads nothing back", () => {
    const s = setup([OLDDEP], {});
    writeFileSync(join(s.state, "fail-wrapper"), "");
    const r = s.run(PROMOTE, ["prod", "provisioner", NEW]);
    expect(r.code).not.toBe(0);
    expect(r.log.some((l) => l.includes("/deployments"))).toBe(false);
  });

  it("refuses a bad env, app, version id or tag before the wrapper", () => {
    const s = setup([OLDDEP], {});
    for (const args of [
      ["dev", "provisioner", NEW],
      ["prod", "evil", NEW],
      ["prod", "provisioner", "latest"],
      ["prod", "provisioner"],
    ]) {
      const r = s.run(PROMOTE, args);
      expect(r.code, args.join(" ")).not.toBe(0);
      expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
    }
    const t = s.run(PROMOTE, ["prod", "provisioner", NEW], {
      DEPLOY_TAG: "v1",
    });
    expect(t.code).not.toBe(0);
    expect(t.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
  });

  it("refuses prod mcp-gateway promote while PROD_MCP_GATEWAY_DEPLOY is not on, and allows it when on", () => {
    for (const extra of [
      {},
      { PROD_MCP_GATEWAY_DEPLOY: "off" },
      { PROD_MCP_GATEWAY_DEPLOY: "" },
    ] as Record<string, string>[]) {
      const s = setup([OLDDEP], { [OLD]: "v1.2.2", [NEW]: TAG });
      s.after([OLDDEP, { at: "2026-03-01T00:00:00Z", versions: [[NEW, 100]] }]);
      const r = s.run(PROMOTE, ["prod", "mcp-gateway", NEW], extra);
      expect(r.code).toBe(1);
      expect(r.err).toContain("mcp_gateway_deploy is off");
      expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
    }

    const okSetup = setup([OLDDEP], { [OLD]: "v1.2.2", [NEW]: TAG });
    okSetup.after([
      OLDDEP,
      { at: "2026-03-01T00:00:00Z", versions: [[NEW, 100]] },
    ]);
    const ok = okSetup.run(PROMOTE, ["prod", "mcp-gateway", NEW], {
      PROD_MCP_GATEWAY_DEPLOY: "on",
    });
    expect(ok.code, ok.all).toBe(0);
    expect(ok.out).toContain(`oa-p-mcp-gateway is on ${NEW}`);
  });
});

describe("rollback-worker.sh", () => {
  // Oldest first: an old release, the previous one, then this release's versions.
  const DEPS: Dep[] = [
    { at: "2026-01-01T00:00:00Z", versions: [[OLDER, 100]] },
    { at: "2026-02-01T00:00:00Z", versions: [[OLD, 100]] },
    { at: "2026-03-01T00:00:00Z", versions: [[NEW1, 100]] },
    { at: "2026-03-02T00:00:00Z", versions: [[NEW, 100]] },
  ];
  const TAGS = { [OLDER]: "v1.2.0", [OLD]: "v1.2.2", [NEW1]: TAG, [NEW]: TAG };
  const read = (s: ReturnType<typeof setup>) =>
    s.run(ROLLBACK, ["prod", "provisioner", "--read"]);

  describe("--read: a positive read of the rollback target, taken before any promote", () => {
    it("prints '<worker> <version id> <tag>' for the newest 100% version tagged with another vX.Y.Z", () => {
      const r = read(setup(DEPS, TAGS));
      expect(r.code, r.all).toBe(0);
      expect(r.out.trim()).toBe(`oa-p-provisioner ${OLD} v1.2.2`);
      // A read: no wrapper, no write.
      expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
    });

    it("never picks a version with the release's own tag, an earlier attempt's included", () => {
      const r = read(setup(DEPS, { ...TAGS, [OLD]: TAG }));
      expect(r.out.trim()).toBe(`oa-p-provisioner ${OLDER} v1.2.0`);
    });

    it("a split deployment stops the walk: it never falls through to an older 100% one", () => {
      const mid = setup(
        [
          DEPS[1] as Dep,
          {
            at: "2026-02-15T00:00:00Z",
            versions: [
              [OLDER, 50],
              [NEW, 50],
            ],
          },
          DEPS[3] as Dep,
        ],
        TAGS,
      );
      const r = read(mid);
      expect(r.code).toBe(3);
      expect(r.err).toContain("previous release unknown (");
      expect(r.out.trim()).toBe("");
      // Newest 50/50, an older 100% on another release: still unknown.
      const newest = setup(
        [
          DEPS[1] as Dep,
          {
            at: "2026-04-01T00:00:00Z",
            versions: [
              [OLD, 50],
              [NEW, 50],
            ],
          },
        ],
        TAGS,
      );
      const n = read(newest);
      expect(n.code).toBe(3);
      expect(n.out.trim()).toBe("");
    });

    it("unknown: a failed deployments read says so and exits 3", () => {
      const s = setup(DEPS, TAGS);
      writeFileSync(
        join(s.state, "deployments.json"),
        '{"success":false,"errors":[{"code":1}]}',
      );
      const r = read(s);
      expect(r.code).toBe(3);
      expect(r.err).toContain("previous release unknown (");
      expect(r.out.trim()).toBe("");
    });

    it("unknown: a version that can't be read", () => {
      const r = read(setup(DEPS, { [NEW]: TAG }));
      expect(r.code).toBe(3);
      expect(r.err).toContain("previous release unknown (");
    });

    it("unknown: a missing tag, and a tag that is not vX.Y.Z", () => {
      for (const t of [null, "not-a-release", "v1.2"]) {
        const r = read(setup(DEPS, { ...TAGS, [OLD]: t }));
        expect(r.code, String(t)).toBe(3);
        expect(r.err, String(t)).toContain("previous release unknown (");
      }
    });

    it("unknown: nothing earlier than this release's own versions", () => {
      const r = read(
        setup([DEPS[2] as Dep, DEPS[3] as Dep], { [NEW1]: TAG, [NEW]: TAG }),
      );
      expect(r.code).toBe(3);
      expect(r.err).toContain("previous release unknown (");
    });
  });

  describe("with a recorded target: <id> <tag>", () => {
    it("deploys exactly that version through the wrapper and reads back 100% on it", () => {
      const s = setup(DEPS, TAGS);
      s.after([
        ...DEPS,
        { at: "2026-03-03T00:00:00Z", versions: [[OLD, 100]] },
      ]);
      const r = s.run(ROLLBACK, ["prod", "provisioner", OLD, "v1.2.2"]);
      expect(r.code, r.all).toBe(0);
      expect(r.log).toContain(
        `wrapper provisioner prod mode=rollback version=${OLD} tag=${TAG}`,
      );
      expect(r.log.filter((l) => l.startsWith("wrapper"))).toHaveLength(1);
      expect(r.out).toContain(`ROLLED_BACK_TO v1.2.2 ${OLD}`);
      // The caveat, before the last line.
      expect(r.out).toContain(
        "triggers (routes, crons) stay as the promote left them",
      );
      expect(r.out.trim().split("\n").at(-1)).toBe(
        `ROLLED_BACK_TO v1.2.2 ${OLD}`,
      );
    });

    // Before any wrapper call the live deployment must be positively identified.
    const noWrite = (r: {
      log: string[];
      code: number | null;
      out: string;
    }) => {
      expect(r.code).not.toBe(0);
      expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
      expect(r.out).not.toContain("ROLLED_BACK_TO");
    };
    const rb = (s: ReturnType<typeof setup>) =>
      s.run(ROLLBACK, ["prod", "provisioner", OLD, "v1.2.2"]);

    it.each([
      { script_runtime: { migration_tag: "v1" } },
      { script_runtime: {} },
      {},
    ])(
      "blocks a production DO downgrade or missing migration proof before the wrapper: %j",
      (resources) => {
        const s = setup(DEPS, TAGS);
        writeFileSync(
          join(s.state, `version-${OLD}.json`),
          JSON.stringify({
            success: true,
            result: {
              id: OLD,
              annotations: { "workers/tag": TAGS[OLD] },
              resources,
            },
          }),
        );
        const r = rb(s);
        noWrite(r);
        expect(r.err).toContain("Repair forward");
      },
    );

    it("an empty deployments list stops before the wrapper", () => {
      noWrite(rb(setup([], TAGS)));
    });

    it("malformed or unparsable deployments stop before the wrapper", () => {
      for (const body of [
        "not json",
        "{}",
        '{"success":true,"result":[]}',
        "",
      ]) {
        const s = setup(DEPS, TAGS);
        writeFileSync(join(s.state, "deployments.json"), body);
        noWrite(rb(s));
      }
    });

    it("a split newest deployment stops before the wrapper", () => {
      noWrite(
        rb(
          setup(
            [
              DEPS[1] as Dep,
              {
                at: "2026-04-01T00:00:00Z",
                versions: [
                  [OLD, 50],
                  [NEW, 50],
                ],
              },
            ],
            TAGS,
          ),
        ),
      );
    });

    it("a newest deployment whose version id is not a UUID stops before the wrapper", () => {
      noWrite(
        rb(
          setup(
            [{ at: "2026-04-01T00:00:00Z", versions: [["nope", 100]] }],
            TAGS,
          ),
        ),
      );
    });

    it("live on an unrelated version, an untagged one or another release's stops before the wrapper, with a clear line", () => {
      for (const tag of ["v9.9.9", null, "latest"]) {
        const s = setup(DEPS, { ...TAGS, [NEW]: tag });
        const r = rb(s);
        noWrite(r);
        expect(r.err, String(tag)).toContain(
          "not the release being rolled back",
        );
      }
      // Live on a third version that carries another release's tag.
      const THIRD = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      const t = setup(
        [...DEPS, { at: "2026-05-01T00:00:00Z", versions: [[THIRD, 100]] }],
        {
          ...TAGS,
          [THIRD]: "v1.2.9",
        },
      );
      noWrite(rb(t));
    });

    it("already restored only when the live version is the recorded target: exit 0, no wrapper", () => {
      const s = setup(
        [...DEPS, { at: "2026-05-01T00:00:00Z", versions: [[OLD, 100]] }],
        TAGS,
      );
      const r = rb(s);
      expect(r.code, r.all).toBe(0);
      expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
      expect(r.out.trim().split("\n").at(-1)).toBe(
        `ROLLED_BACK_TO v1.2.2 ${OLD}`,
      );
    });

    it("refuses a target whose tag is the release's own, or not vX.Y.Z, before the wrapper", () => {
      const s = setup(DEPS, TAGS);
      for (const t of [TAG, "latest", ""]) {
        const r = s.run(ROLLBACK, ["prod", "provisioner", OLD, t]);
        expect(r.code, t).not.toBe(0);
        expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
      }
      const bad = s.run(ROLLBACK, ["prod", "provisioner", "nope", "v1.2.2"]);
      expect(bad.code).not.toBe(0);
    });

    it("fails when the read-back is not 100% on it", () => {
      const s = setup(DEPS, TAGS);
      const r = s.run(ROLLBACK, ["prod", "provisioner", OLD, "v1.2.2"]);
      expect(r.code).toBe(1);
      expect(r.out).not.toContain("ROLLED_BACK_TO");
    });

    it("a failing wrapper fails the rollback", () => {
      const s = setup(DEPS, TAGS);
      writeFileSync(join(s.state, "fail-wrapper"), "");
      const r = s.run(ROLLBACK, ["staging", "dispatch", OLD, "v1.2.2"]);
      expect(r.code).not.toBe(0);
      expect(r.out).not.toContain("ROLLED_BACK_TO");
    });

    it("allows prod mcp-gateway rollback even when PROD_MCP_GATEWAY_DEPLOY is off", () => {
      const s = setup(DEPS, TAGS);
      s.after([
        ...DEPS,
        { at: "2026-04-01T00:00:00Z", versions: [[OLD, 100]] },
      ]);
      const r = s.run(ROLLBACK, ["prod", "mcp-gateway", OLD, "v1.2.2"], {
        PROD_MCP_GATEWAY_DEPLOY: "off",
      });
      expect(r.code, r.all).toBe(0);
      expect(r.log).toContain(
        `wrapper mcp-gateway prod mode=rollback version=${OLD} tag=${TAG}`,
      );
      expect(r.out.trim().split("\n").at(-1)).toBe(
        `ROLLED_BACK_TO v1.2.2 ${OLD}`,
      );
    });
  });
});
