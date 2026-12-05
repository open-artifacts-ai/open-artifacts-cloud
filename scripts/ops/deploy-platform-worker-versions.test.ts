import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox } from "../ci/stubs.ts";

// deploy-platform-worker.sh, the prepare-then-promote modes (cloud #732):
//   WRANGLER_MODE=upload    wrangler versions upload (no traffic), the version
//                           id written to VERSION_OUT from wrangler's output
//                           file; the filled config is kept for the promote
//   WRANGLER_MODE=promote   wrangler versions deploy <id>@100% --yes, then
//                           wrangler triggers deploy
//   WRANGLER_MODE=rollback  wrangler versions deploy <id>@100% --yes only
const REG = "0123456789abcdef0123456789abcdef";
const VID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TAG = "v1.2.3";
const NONCE = "run9.1.abc123";

const HERMETIC = Object.fromEntries(
  Object.keys(process.env)
    .filter((k) => k.startsWith("GITHUB_"))
    .map((k) => [k, ""]),
);
const mirror = () => {
  const t = mkdtempSync(join(tmpdir(), "oa-deploy-mirror-"));
  for (const f of [
    "deploy-platform-worker.sh",
    "wrangler-env.ts",
    "check-migration-lock.mjs",
  ])
    cpSync(join(root, "scripts/ops", f), join(t, "scripts/ops", f));
  cpSync(join(root, "apps/auth-broker"), join(t, "apps/auth-broker"), {
    recursive: true,
    filter: (src) => !src.includes("node_modules"),
  });
  return t;
};

// pnpm stub: logs argv (sandbox), the copy present in the cwd, and what wrangler
// would write to its output file. Never the secrets file's content.
const pnpm = `
for f in wrangler.deploy.jsonc wrangler.promote.jsonc; do test -f "$f" && echo "present $f" >> "$STUB_LOG"; done
case "$*" in
  *"versions upload"*)
    for ((i = 1; i <= $#; i++)); do
      [ "\${!i}" = --secrets-file ] && { j=$((i + 1)); echo "secrets-keys $(jq -r 'keys | join(",")' "\${!j}")" >> "$STUB_LOG"; }
    done
    [ -f "$STATE/no-output" ] || printf '%s\\n' '{"type":"wrangler-session","version":1}' '{"type":"version-upload","version":1,"worker_name":"w","version_id":"'"$VID"'"}' >> "$WRANGLER_OUTPUT_FILE_PATH"
    echo "Worker Version ID: ignored-stdout-id"
    ;;
esac
[ ! -f "$STATE/fail-$(echo "$*" | awk '{print $3 "-" $4}')" ] || exit 1
`;

const go = (
  mode: string,
  env: Record<string, string> = {},
  state: Record<string, string> = {},
) => {
  const sb = sandbox({ pnpm });
  for (const [f, v] of Object.entries(state)) writeFileSync(join(sb.dir, f), v);
  const mir = mirror();
  const script = join(mir, "scripts/ops/deploy-platform-worker.sh");
  const out = join(sb.dir, "version-out");
  const r = sb.run(["bash", script, "auth-broker", "staging"], {
    cwd: sb.dir,
    env: {
      ...HERMETIC,
      STATE: sb.dir,
      VID,
      WRANGLER_MODE: mode,
      BROKER_REGISTRY_ID: REG,
      DEPLOY_TAG: TAG,
      RELEASE_NONCE: NONCE,
      VERSION_OUT: out,
      WRANGLER_RETRY_SLEEP: "0",
      ...env,
    },
  });
  const log = sb.log().map((l) => l.split(mir).join(root));
  return {
    ...r,
    log,
    sb,
    mir,
    app: join(mir, "apps/auth-broker"),
    versionOut: existsSync(out) ? readFileSync(out, "utf8") : null,
  };
};
const wrangler = (log: string[]) =>
  log.filter((l) => l.startsWith("pnpm exec wrangler"));

describe("deploy-platform-worker.sh WRANGLER_MODE=upload", () => {
  it("runs versions upload with --tag and --message, never deploy, and writes the id from the output file", () => {
    const r = go("upload");
    expect(r.code, r.out + r.err).toBe(0);
    expect(wrangler(r.log)).toEqual([
      `pnpm exec wrangler versions upload -c wrangler.deploy.jsonc --env staging --tag ${TAG} --message ${TAG} ${NONCE}`,
    ]);
    // The id comes from the ND-JSON record, never from stdout (which says another).
    expect(r.versionOut).toBe(VID);
  });

  it("passes --secrets-file only when SECRETS_FILE exists, and never reads its values into argv or logs", () => {
    const sb = sandbox({});
    const f = join(sb.dir, "secrets.json");
    writeFileSync(
      f,
      JSON.stringify({ A_KEY: "marked-value-SHOULD-NEVER-APPEAR" }),
    );
    const r = go("upload", { SECRETS_FILE: f });
    expect(r.code, r.out + r.err).toBe(0);
    expect(wrangler(r.log)).toEqual([
      `pnpm exec wrangler versions upload -c wrangler.deploy.jsonc --env staging --tag ${TAG} --message ${TAG} ${NONCE} --secrets-file ${f}`,
    ]);
    expect(r.log).toContain("secrets-keys A_KEY");
    expect([r.out, r.err, ...r.log].join("\n")).not.toContain(
      "SHOULD-NEVER-APPEAR",
    );
  });

  it("an unset or missing SECRETS_FILE adds no flag", () => {
    const r = go("upload", { SECRETS_FILE: "/nonexistent/secrets.json" });
    expect(r.code, r.out + r.err).toBe(0);
    expect(wrangler(r.log).join("\n")).not.toContain("--secrets-file");
  });

  it("fails without a version-upload record, and leaves no id", () => {
    const r = go("upload", {}, { "no-output": "" });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("version id");
    expect(r.versionOut).toBeNull();
  });

  it("refuses without DEPLOY_TAG, RELEASE_NONCE or VERSION_OUT, before wrangler", () => {
    for (const k of ["DEPLOY_TAG", "RELEASE_NONCE", "VERSION_OUT"]) {
      const r = go("upload", { [k]: "" });
      expect(r.code, k).not.toBe(0);
      expect(r.err, k).toContain(k);
      expect(wrangler(r.log), k).toEqual([]);
    }
  });

  it("keeps the filled copy for the promote and removes the deploy copy", () => {
    const r = go("upload");
    expect(r.code, r.out + r.err).toBe(0);
    expect(existsSync(join(r.app, "wrangler.deploy.jsonc"))).toBe(false);
    const kept = readFileSync(join(r.app, "wrangler.promote.jsonc"), "utf8");
    expect(kept).toContain(`"id": "${REG}"`);
    expect(kept).not.toContain("{{BROKER_REGISTRY_ID_STAGING}}");
  });

  it("the kept copy holds ids only: no token, no secret value, nothing from SECRETS_FILE", () => {
    const sb = sandbox({});
    const f = join(sb.dir, "secrets.json");
    writeFileSync(f, JSON.stringify({ A_KEY: "marked-secret-VALUE-1" }));
    const r = go("upload", {
      SECRETS_FILE: f,
      CLOUDFLARE_API_TOKEN: "marked-token-VALUE-2",
      GOOGLE_CLIENT_SECRET: "marked-google-VALUE-3",
      STRIPE_SECRET_KEY: "marked-stripe-VALUE-4",
    });
    expect(r.code, r.out + r.err).toBe(0);
    const kept = readFileSync(join(r.app, "wrangler.promote.jsonc"), "utf8");
    for (const v of ["VALUE-1", "VALUE-2", "VALUE-3", "VALUE-4"])
      expect(kept).not.toContain(v);
    expect(kept).not.toContain("secrets.json");
  });

  it("a failed upload keeps no promote copy", () => {
    const r = go("upload", {}, { "fail-versions-upload": "" });
    expect(r.code).not.toBe(0);
    expect(existsSync(join(r.app, "wrangler.promote.jsonc"))).toBe(false);
  });

  it("fetch failed once is retried once", () => {
    const sb = sandbox({
      pnpm: `n=$(( $(cat "$STATE/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/n"
if [ "$n" = 1 ]; then echo "TypeError: fetch failed"; exit 1; fi
printf '%s\\n' '{"type":"version-upload","version_id":"${VID}"}' >> "$WRANGLER_OUTPUT_FILE_PATH"`,
    });
    const mir = mirror();
    const out = join(sb.dir, "v");
    const r = sb.run(
      [
        "bash",
        join(mir, "scripts/ops/deploy-platform-worker.sh"),
        "auth-broker",
        "staging",
      ],
      {
        cwd: sb.dir,
        env: {
          ...HERMETIC,
          STATE: sb.dir,
          WRANGLER_MODE: "upload",
          BROKER_REGISTRY_ID: REG,
          DEPLOY_TAG: TAG,
          RELEASE_NONCE: NONCE,
          VERSION_OUT: out,
          WRANGLER_RETRY_SLEEP: "0",
        },
      },
    );
    expect(r.code, r.out + r.err).toBe(0);
    expect(sb.log().filter((l) => l.startsWith("pnpm "))).toHaveLength(2);
    expect(readFileSync(out, "utf8")).toBe(VID);
  });
});

describe("deploy-platform-worker.sh WRANGLER_MODE=promote and rollback", () => {
  const prepared = () => {
    const first = go("upload");
    expect(first.code, first.out + first.err).toBe(0);
    return first;
  };
  // Runs the second mode in the same mirror (its kept copy).
  const second = (
    first: ReturnType<typeof go>,
    mode: string,
    env: Record<string, string> = {},
  ) => {
    const sb = sandbox({ pnpm });
    const r = sb.run(
      [
        "bash",
        join(first.mir, "scripts/ops/deploy-platform-worker.sh"),
        "auth-broker",
        "staging",
      ],
      {
        cwd: sb.dir,
        env: {
          ...HERMETIC,
          STATE: sb.dir,
          WRANGLER_MODE: mode,
          VERSION_ID: VID,
          DEPLOY_TAG: TAG,
          WRANGLER_RETRY_SLEEP: "0",
          ...env,
        },
      },
    );
    return { ...r, log: sb.log().map((l) => l.split(first.mir).join(root)) };
  };

  it("promote: versions deploy <id>@100% --yes, then triggers deploy, from the kept copy", () => {
    const f = prepared();
    const r = second(f, "promote");
    expect(r.code, r.out + r.err).toBe(0);
    expect(wrangler(r.log)).toEqual([
      `pnpm exec wrangler versions deploy ${VID}@100% -c wrangler.promote.jsonc --env staging --yes --message ${TAG} promote`,
      "pnpm exec wrangler triggers deploy -c wrangler.promote.jsonc --env staging",
    ]);
  });

  it("promote stops at a failed versions deploy and never runs triggers deploy", () => {
    const f = prepared();
    const sb = sandbox({
      pnpm: `case "$*" in *"versions deploy"*) exit 1 ;; esac`,
    });
    const r = sb.run(
      [
        "bash",
        join(f.mir, "scripts/ops/deploy-platform-worker.sh"),
        "auth-broker",
        "staging",
      ],
      {
        cwd: sb.dir,
        env: {
          ...HERMETIC,
          STATE: sb.dir,
          WRANGLER_MODE: "promote",
          VERSION_ID: VID,
          DEPLOY_TAG: TAG,
        },
      },
    );
    expect(r.code).not.toBe(0);
    expect(sb.log().filter((l) => l.includes("triggers deploy"))).toEqual([]);
  });

  it("rollback: versions deploy only, no triggers deploy", () => {
    const f = prepared();
    const r = second(f, "rollback");
    expect(r.code, r.out + r.err).toBe(0);
    expect(wrangler(r.log)).toEqual([
      `pnpm exec wrangler versions deploy ${VID}@100% -c wrangler.promote.jsonc --env staging --yes --message ${TAG} rollback`,
    ]);
  });

  it("attempt 1 promote -> cleanup -> attempt 2 upload failure -> rollback succeeds without wrangler.promote.jsonc", () => {
    // Attempt 1: upload and promote succeed, then deploy-env.sh EXIT cleanup removes wrangler.promote.jsonc.
    const f = prepared();
    const p1 = second(f, "promote");
    expect(p1.code, p1.out + p1.err).toBe(0);
    const promoteCfg = join(f.app, "wrangler.promote.jsonc");
    rmSync(promoteCfg, { force: true });
    expect(existsSync(promoteCfg)).toBe(false);

    // Attempt 2: upload fails before writing wrangler.promote.jsonc.
    const sb2 = sandbox({ pnpm });
    writeFileSync(join(sb2.dir, "fail-versions-upload"), "");
    const u2 = sb2.run(
      [
        "bash",
        join(f.mir, "scripts/ops/deploy-platform-worker.sh"),
        "auth-broker",
        "staging",
      ],
      {
        cwd: sb2.dir,
        env: {
          ...HERMETIC,
          STATE: sb2.dir,
          VID,
          WRANGLER_MODE: "upload",
          BROKER_REGISTRY_ID: REG,
          DEPLOY_TAG: TAG,
          RELEASE_NONCE: NONCE,
          VERSION_OUT: join(sb2.dir, "v2"),
          WRANGLER_RETRY_SLEEP: "0",
        },
      },
    );
    expect(u2.code).not.toBe(0);
    expect(existsSync(promoteCfg)).toBe(false);

    // Rollback on attempt 2 synthesizes a minimal rollback config on demand and succeeds.
    const sbRb = sandbox({
      pnpm: `${pnpm}
[ -f wrangler.deploy.jsonc ] && echo "rollback-cfg $(jq -c . wrangler.deploy.jsonc)" >> "$STUB_LOG"
`,
    });
    const rb = sbRb.run(
      [
        "bash",
        join(f.mir, "scripts/ops/deploy-platform-worker.sh"),
        "auth-broker",
        "staging",
      ],
      {
        cwd: sbRb.dir,
        env: {
          ...HERMETIC,
          STATE: sbRb.dir,
          WRANGLER_MODE: "rollback",
          VERSION_ID: VID,
          DEPLOY_TAG: TAG,
          WRANGLER_RETRY_SLEEP: "0",
        },
      },
    );
    const rbLog = sbRb.log().map((l) => l.split(f.mir).join(root));
    expect(rb.code, rb.out + rb.err).toBe(0);
    expect(wrangler(rbLog)).toEqual([
      `pnpm exec wrangler versions deploy ${VID}@100% -c wrangler.deploy.jsonc --env staging --yes --message ${TAG} rollback`,
    ]);
    expect(rbLog.find((l) => l.startsWith("rollback-cfg "))).toContain(
      '"name":"oa-s-auth-broker"',
    );
    // Temporary rollback config is cleaned up on exit.
    expect(existsSync(join(f.app, "wrangler.deploy.jsonc"))).toBe(false);
    expect(existsSync(promoteCfg)).toBe(false);
  });

  it("refuses a version id that is not a uuid, and a missing kept copy, before wrangler", () => {
    const f = prepared();
    const bad = second(f, "promote", { VERSION_ID: "latest; rm -rf /" });
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("VERSION_ID");
    expect(wrangler(bad.log)).toEqual([]);
    const none = go("promote", { VERSION_ID: VID });
    expect(none.code).not.toBe(0);
    expect(none.err).toContain("upload first");
    expect(wrangler(none.log)).toEqual([]);
  });

  it("refuses an app outside the allowlist, as the deploy does", () => {
    const sb = sandbox({ pnpm });
    const mir = mirror();
    const r = sb.run(
      [
        "bash",
        join(mir, "scripts/ops/deploy-platform-worker.sh"),
        "evil",
        "staging",
      ],
      {
        cwd: sb.dir,
        env: {
          ...HERMETIC,
          WRANGLER_MODE: "promote",
          VERSION_ID: VID,
          DEPLOY_TAG: TAG,
        },
      },
    );
    expect(r.code).toBe(2);
    expect(sb.log()).toEqual([]);
  });

  it("an unknown WRANGLER_MODE is refused", () => {
    const r = go("bogus");
    expect(r.code).toBe(2);
    expect(r.err).toContain("WRANGLER_MODE");
    expect(wrangler(r.log)).toEqual([]);
  });
});
