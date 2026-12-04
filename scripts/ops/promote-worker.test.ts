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
        result: { annotations: t === null ? {} : { "workers/tag": t } },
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
});

describe("rollback-worker.sh", () => {
  // Newest last in time: the old release, then this release's versions.
  const DEPS: Dep[] = [
    { at: "2026-01-01T00:00:00Z", versions: [[OLDER, 100]] },
    { at: "2026-02-01T00:00:00Z", versions: [[OLD, 100]] },
    { at: "2026-03-01T00:00:00Z", versions: [[NEW1, 100]] },
    { at: "2026-03-02T00:00:00Z", versions: [[NEW, 100]] },
  ];
  const TAGS = { [OLDER]: "v1.2.0", [OLD]: "v1.2.2", [NEW1]: TAG, [NEW]: TAG };

  it("rolls back to the most recent deployment whose version is not the release's own tag", () => {
    const s = setup(DEPS, TAGS);
    s.after([...DEPS, { at: "2026-03-03T00:00:00Z", versions: [[OLD, 100]] }]);
    const r = s.run(ROLLBACK, ["prod", "provisioner"]);
    expect(r.log).toContain(
      `wrapper provisioner prod mode=rollback version=${OLD} tag=${TAG}`,
    );
    expect(r.log.filter((l) => l.startsWith("wrapper"))).toHaveLength(1);
  });

  it("never picks a version with the release's own tag, an earlier attempt's included", () => {
    const s = setup(DEPS, { ...TAGS, [OLD]: TAG });
    const r = s.run(ROLLBACK, ["prod", "provisioner"]);
    expect(r.log).toContain(
      `wrapper provisioner prod mode=rollback version=${OLDER} tag=${TAG}`,
    );
    for (const l of r.log.filter((x) => x.startsWith("wrapper")))
      expect(l).not.toContain(`version=${NEW}`);
  });

  it("skips split deployments", () => {
    const s = setup(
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
    const r = s.run(ROLLBACK, ["prod", "provisioner"]);
    expect(r.log).toContain(
      `wrapper provisioner prod mode=rollback version=${OLD} tag=${TAG}`,
    );
  });

  it("fails when no earlier deployment carries another tag", () => {
    const s = setup([DEPS[2] as Dep, DEPS[3] as Dep], {
      [NEW1]: TAG,
      [NEW]: TAG,
    });
    const r = s.run(ROLLBACK, ["prod", "provisioner"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("no earlier version");
    expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
  });

  it("a Worker not on the release's tag is already on the previous release: no wrapper call", () => {
    const s = setup([DEPS[0] as Dep, DEPS[1] as Dep], TAGS);
    const r = s.run(ROLLBACK, ["prod", "provisioner"]);
    expect(r.code, r.all).toBe(0);
    expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
    expect(r.out).toContain(`ROLLED_BACK_TO v1.2.2 ${OLD}`);
  });

  it("on success prints ROLLED_BACK_TO <tag> <id> after reading back 100% on it", () => {
    const s = setup(DEPS, TAGS);
    s.after([...DEPS, { at: "2026-03-03T00:00:00Z", versions: [[OLD, 100]] }]);
    const r = s.run(ROLLBACK, ["prod", "provisioner"]);
    expect(r.code, r.all).toBe(0);
    expect(r.out).toContain(`ROLLED_BACK_TO v1.2.2 ${OLD}`);
  });

  it("a failing wrapper fails the rollback", () => {
    const s = setup(DEPS, TAGS);
    writeFileSync(join(s.state, "fail-wrapper"), "");
    const r = s.run(ROLLBACK, ["staging", "dispatch"]);
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain("ROLLED_BACK_TO");
  });
});
