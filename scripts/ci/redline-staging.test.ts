// redline-staging.yml: the red-line suite against rl-a and rl-b, on demand.
// Secrets live only in the redline-staging Environment and reach the suite as
// 0600 files by path; no other step sees them.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const text = readFileSync(
  join(root, ".github/workflows/redline-staging.yml"),
  "utf8",
);
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const w: any = parse(text);
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const job: any = w.jobs.redline;
// biome-ignore lint/suspicious/noExplicitAny: untyped YAML
const steps: Record<string, any>[] = job.steps;
/** The steps after the job's start stamp (cloud #202), the first one. */
const rest = steps.slice(1);
// The T19 job (#1730): beside the suite, no id-token.
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const t19Job: any = w.jobs.t19;
// biome-ignore lint/suspicious/noExplicitAny: untyped YAML
const t19Steps: Record<string, any>[] = t19Job.steps;
const SHA_PIN =
  /^(actions\/(checkout|upload-artifact|setup-node)|pnpm\/action-setup)@[0-9a-f]{40}$/;
const SECRETS = [
  "REDLINE_PROD_R2_TOKEN",
  "REDLINE_PROD_SCRIPTS_TOKEN",
  "REDLINE_STG_PROVISIONER_TOKEN",
];
// biome-ignore lint/suspicious/noExplicitAny: untyped YAML
const pick = (
  list: Record<string, any>[],
  n: string,
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
): Record<string, any> => {
  const s = list.find((x) => x.name === n || x.id === n);
  if (!s) throw new Error(`no step ${n}`);
  return s;
};
const named = (n: string) => pick(steps, n);
const t19Named = (n: string) => pick(t19Steps, n);
const runBash = (
  script: string,
  env: Record<string, string>,
  cwd?: string,
  timeout?: number,
) =>
  spawnSync("bash", ["-c", script], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
    cwd,
    timeout,
  });

describe("redline-staging.yml", () => {
  it("passes the REDLINE_PLAN repository variable to the suite, so serial is a settings flip", () => {
    expect(named("Run the suite").env.REDLINE_PLAN).toBe(
      "${{ vars.REDLINE_PLAN }}",
    );
  });

  it("runs only on demand for a tag, in the redline-staging Environment, bounded; id-token on the job only", () => {
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch", "workflow_call"]);
    expect(w.on.workflow_call.inputs.tag).toEqual({
      type: "string",
      required: true,
    });
    expect(w.on.workflow_dispatch.inputs.tag.required).toBe(true);
    expect(w.permissions).toEqual({ contents: "read" });
    expect(Object.keys(w.jobs)).toEqual([
      "caller",
      "platform-tags",
      "fixtures",
      "t19",
      "redline",
      "finish-fixtures",
    ]);
    expect(job.environment).toBe("redline-staging");
    // `actions: read` is for the t19 hand-off (this run's artifacts and jobs).
    expect(job.permissions).toEqual({
      contents: "read",
      "id-token": "write",
      actions: "read",
    });
    expect(job["timeout-minutes"]).toBe(150);
    expect(w.concurrency).toEqual({
      group:
        "${{ inputs.caller_only && format('redline-caller-{0}', github.run_id) || (inputs.fixture_action == 'prepare' || inputs.fixture_action == 'recovery') && (inputs.t19_full && 'fixture-nightly' || 'fixture-candidate') || 'redline' }}",
      "cancel-in-progress": false,
    });
  });

  it("caller mode cannot start any fixture, deployment or staging test", () => {
    const caller = w.jobs.caller;
    expect(caller.if).toBe("${{ inputs.caller_only }}");
    expect(w.jobs["platform-tags"].if).toBe(
      "${{ !inputs.caller_only && inputs.fixture_action == '' }}",
    );
    expect(w.jobs.fixtures.if).toContain("!inputs.caller_only");
    expect(caller.environment).toBe("redline-staging");
    expect(caller.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
    expect(JSON.stringify(caller)).not.toContain("secrets.");
    expect(caller.steps[0].env.CALLER).toBe("${{ github.workflow_ref }}");
    expect(caller.steps[0].run).toContain("release.yml@refs/heads/main");
    expect(caller.steps[1].with.ref).toBe("${{ github.sha }}");
    expect(caller.steps[1].with["persist-credentials"]).toBe(false);
    const step = caller.steps.at(-1);
    expect(step.env.REDLINE_PROD_INVENTORY_URL).toBe(
      "${{ inputs.prod_inventory && vars.REDLINE_PROD_INVENTORY_URL || '' }}",
    );
    expect(step.run).toBe(
      "node --experimental-strip-types scripts/ci/cloud-release-caller.ts",
    );
  });

  it("prepares outside the lock and fences both lanes until admission, with no tag code or deploy secrets", () => {
    const f = w.jobs.fixtures,
      end = w.jobs["finish-fixtures"];
    for (const j of [f, end]) {
      expect(j.environment).toBe("redline-staging");
      expect(j.permissions).toEqual({ contents: "read", "id-token": "write" });
      expect(JSON.stringify(j)).not.toMatch(
        /secrets\.|refs\/tags|actions:write/,
      );
      expect(j.steps[0].with["persist-credentials"]).toBe(false);
      expect(j.steps[0].with.ref).toBe("${{ github.sha }}");
    }
    expect(f.needs).toBe("platform-tags");
    expect(w.jobs["platform-tags"].if).toContain("fixture_action == ''");
    for (const j of [job, t19Job])
      expect(j.if).toContain("needs.fixtures.outputs.status == 'ready'");
    expect(end.needs).toEqual(["fixtures", "redline", "t19"]);
    expect(end.if).toContain("always()");
    expect(end.steps.at(-1).env.PASSED).toContain(
      "needs.t19.result == 'success'",
    );
    expect(w.on.workflow_dispatch.inputs.fixture_action).toBeUndefined();
  });

  it("a failed-jobs rerun leases its own workspace with main's script, before the suite's code or a secret file", () => {
    const lease = named("lease");
    const at = steps.indexOf(lease);
    const main = steps[at - 1] as Record<string, any>;
    // Only a release gate, and only when the snapshot is another attempt's.
    const other =
      '${{ !inputs.t19_full && !contains(needs.fixtures.outputs.snapshot, format(\'"attempt":"{0}-{1}"\', github.run_id, github.run_attempt)) }}';
    expect(main.if).toBe(other);
    expect(lease.if).toBe(other);
    expect(main.with).toEqual({
      ref: "${{ github.sha }}",
      path: "_main",
      "sparse-checkout": "scripts/ci",
      "persist-credentials": false,
    });
    expect(lease.run).toBe(
      "node --experimental-strip-types _main/scripts/ci/cloud-redline-fixtures.ts",
    );
    // No revision: the last attempt's may be old.
    expect(lease.env).toEqual({
      FIXTURE_ACTION: "acquire",
      TAG: "${{ inputs.tag }}",
      PRACTICE: "${{ inputs.fixture_practice }}",
    });
    expect(lease["continue-on-error"]).toBeUndefined();
    for (const later of [
      "prep",
      "Write the suite's secrets as 0600 files",
      "Set the targets",
    ])
      expect(steps.indexOf(named(later)), later).toBeGreaterThan(at);
    expect(named("Set the targets").env.REDLINE_FIXTURES).toBe(
      "${{ steps.lease.outputs.snapshot || needs.fixtures.outputs.snapshot }}",
    );
    // The condition matches the snapshot exactly as the script writes it.
    const script = readFileSync(
      join(import.meta.dirname, "cloud-redline-fixtures.ts"),
      "utf8",
    );
    expect(script).toMatch(/JSON\.stringify\(\{[^}]*attempt: r\.attempt/);
    expect(JSON.stringify({ attempt: "12-3" })).toContain('"attempt":"12-3"');
  });

  it("refuses to start on a stale Worker: platform-tags (main's script, the staging deploy token) runs first (#1040)", () => {
    const pt = w.jobs["platform-tags"];
    expect(job.needs).toEqual(["platform-tags", "fixtures"]);
    expect(t19Job.needs).toEqual(["platform-tags", "fixtures"]);
    expect(pt["runs-on"]).toBe("ubuntu-latest");
    expect(pt.environment).toBe("hosted-staging-deploy");
    expect(pt.permissions).toEqual({ contents: "read" });
    expect(pt.needs).toBeUndefined();
    expect(pt["timeout-minutes"]).toBeLessThanOrEqual(10);
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const all: Record<string, any>[] = pt.steps;
    // First: refuse anything but main, before any checkout.
    expect(all[0]).toMatchObject({
      name: "On main",
      env: { REF: "${{ github.ref }}" },
    });
    expect(all[0]?.run).toContain('[ "$REF" = refs/heads/main ]');
    const ps = all.slice(1);
    expect(ps[0]?.uses).toMatch(SHA_PIN);
    expect(ps[0]?.with).toEqual({
      ref: "${{ github.sha }}",
      "sparse-checkout": "scripts/ci\n.github/hosted\n",
      "persist-credentials": false,
    });
    expect(ps.map((s) => s.name ?? s.uses)).toEqual([
      ps[0]?.uses,
      "Load the hosted constants",
      "Every staging platform Worker runs the tag",
      "Durable Object namespaces without their install Worker",
    ]);
    expect(ps[1]?.run).toBe(
      "bash scripts/ci/hosted-constants.sh staging .github/hosted > /dev/null",
    );
    expect(ps[2]).toMatchObject({
      env: {
        TAG: "${{ inputs.tag }}",
        CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
      },
      run: 'bash scripts/ci/platform-tags.sh staging "$TAG"',
    });
    // The orphan read is unproven, so its step is continue-on-error: it never
    // blocks a release gate, whatever the script exits.
    expect(
      ps.find((s) => s.name?.startsWith("Durable Object namespaces"))?.[
        "continue-on-error"
      ],
    ).toBe(true);
    expect(ps.filter((s) => s["continue-on-error"] !== undefined).length).toBe(
      1,
    );
    // The tag check and the report-only orphan read (open-artifacts#2360) are
    // the only steps that see the token.
    expect(
      ps
        .filter((s) => JSON.stringify(s).includes("secrets."))
        .map((s) => s.run),
    ).toEqual([
      'bash scripts/ci/platform-tags.sh staging "$TAG"',
      expect.stringContaining(
        "DISPATCH_NAMESPACE=oa-staging bash scripts/ci/do-orphans.sh",
      ),
    ]);
    expect(JSON.stringify(job)).not.toContain("CLOUDFLARE_API_TOKEN");
    expect(JSON.stringify(t19Job)).not.toContain("CLOUDFLARE_API_TOKEN");
  });

  it("only runs the report for the active staging namespace", () => {
    const report = pick(
      w.jobs["platform-tags"].steps,
      "Durable Object namespaces without their install Worker",
    );
    const dir = mkdtempSync(join(tmpdir(), "oa-orphans-"));
    try {
      mkdirSync(join(dir, ".github/hosted"), { recursive: true });
      mkdirSync(join(dir, "scripts/ci"), { recursive: true });
      writeFileSync(
        join(dir, "scripts/ci/do-orphans.sh"),
        'echo "probe $DISPATCH_NAMESPACE"',
      );
      const run = (config: unknown) => {
        writeFileSync(
          join(dir, ".github/hosted/staging.json"),
          JSON.stringify(config),
        );
        return runBash(report.run, {}, dir);
      };
      const active = run({ dispatch_namespace: "oa-staging" });
      expect(active.status).toBe(0);
      expect(active.stdout.trim()).toBe("probe oa-staging");
      const retired = run({});
      expect(retired.status).toBe(0);
      expect(retired.stdout).toContain("Skipping");
      expect(retired.stdout).not.toContain("probe");
      for (const value of ["oa-prod", null, "", "oa-staging\nOTHER=value"]) {
        const refused = run({ dispatch_namespace: value });
        expect(refused.status).not.toBe(0);
        expect(refused.stdout).not.toContain("probe");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // P30 runs only with this set, and without it a dispatched or push-triggered
  // release run fails the gate: only a scheduled run may leave it out (report.test.ts).
  it("sets REDLINE_DISPATCH on workflow_dispatch and push, and only then (#1137, #789)", () => {
    expect(named("Run the suite").env.REDLINE_DISPATCH).toBe(
      "${{ (github.event_name == 'workflow_dispatch' || github.event_name == 'push') && '1' || '' }}",
    );
  });

  it("names each run after its tag", () => {
    expect(w["run-name"]).toBe("redline-staging ${{ inputs.tag }}");
  });

  it("pins every action by SHA and keeps no git credentials", () => {
    for (const list of [steps, t19Steps]) {
      for (const s of list)
        if (s.uses && s.uses !== "./_cloud/.github/actions/overlay")
          expect(s.uses).toMatch(SHA_PIN);
      const checkouts = list.filter((s) =>
        String(s.uses).startsWith("actions/checkout@"),
      );
      // The redline job's second is main's fixture script, on a rerun only.
      expect(checkouts).toHaveLength(list === steps ? 2 : 1);
      for (const c of checkouts)
        expect(c.with?.["persist-credentials"]).toBe(false);
      for (const s of list) expect(s.with?.cache).toBeUndefined();
    }
  });

  it("no stored red-line or inventory key: only the prod probe's two tokens and the provisioner probes' token are secrets", () => {
    expect(text).not.toMatch(/INVENTORY_KEY|REDLINE_RL_/);
    const withSecrets = steps.filter((s) =>
      JSON.stringify(s).includes("secrets."),
    );
    expect(withSecrets).toHaveLength(1);
    const st = withSecrets[0] as Record<string, any>;
    expect(st.run).not.toContain("secrets.");
    // The prod probe's two only when the caller left prod_inventory on (#729).
    expect(Object.values(st.env as object).sort()).toEqual(
      SECRETS.map((n) =>
        n.startsWith("REDLINE_PROD_")
          ? // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expressions
            "${{ toJSON(inputs.prod_inventory) != 'false' && secrets." +
            n +
            " || '' }}"
          : // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expressions
            "${{ secrets." + n + " }}",
      ).sort(),
    );
    expect(st.run).toMatch(/^set -euo pipefail\numask 077\n/);
    for (const n of SECRETS) expect(st.run).toContain(`> "$d/${n}"`);
    expect(job.env).toBeUndefined();
    expect(w.env).toBeUndefined();
    // The t19 job references no secret and no Environment (whose secrets it
    // would otherwise be able to reach).
    expect(JSON.stringify(t19Job)).not.toContain("secrets.");
    expect(t19Job.environment).toBeUndefined();
    expect(t19Job.env).toBeUndefined();
  });

  it("the prod probe's files: written only when its secrets are set, both or the job fails", () => {
    const st = named("Write the suite's secrets as 0600 files");
    const write = (prod: Record<string, string>) => {
      const tmp = mkdtempSync(join(tmpdir(), "rl-write-"));
      try {
        const r = runBash(String(st.run), {
          RUNNER_TEMP: tmp,
          // Actions passes a missing secret as an empty string.
          PROD_R2_TOKEN: "",
          PROD_SCRIPTS_TOKEN: "",
          ...prod,
        });
        const d = join(tmp, "redline-secrets");
        const files = r.status === 0 ? readdirSync(d).sort() : [];
        return { code: r.status, files, out: r.stdout };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };
    const none = write({});
    expect(none.code).toBe(0);
    expect(none.files).toEqual([]);
    const all = write({ PROD_R2_TOKEN: "r", PROD_SCRIPTS_TOKEN: "s" });
    expect(all.code).toBe(0);
    expect(all.files).toEqual([
      "REDLINE_PROD_R2_TOKEN",
      "REDLINE_PROD_SCRIPTS_TOKEN",
    ]);
    // A partial set is a misconfiguration: the empty-file check stops the job.
    const partial = write({ PROD_R2_TOKEN: "r" });
    expect(partial.code).toBe(1);
    expect(partial.out).toContain("empty secret file: REDLINE_PROD_");
  });

  it("the provisioner probes' token: a 0600 file built in the job, its path put into REDLINE_STG_PROVISIONER, nothing from a var", () => {
    const sec = named("Write the suite's secrets as 0600 files");
    const tg = named("Set the targets");
    const mk = () => mkdtempSync(join(tmpdir(), "rl-prov-"));
    const base = {
      PROD_R2_TOKEN: "",
      PROD_SCRIPTS_TOKEN: "",
    };
    // Token set: the file exists, mode 0600, and is not echoed.
    const tmp = mk();
    try {
      const r = runBash(String(sec.run), {
        RUNNER_TEMP: tmp,
        ...base,
        STG_PROVISIONER_TOKEN: "tok-123",
      });
      expect(r.status).toBe(0);
      const f = join(tmp, "redline-secrets", "REDLINE_STG_PROVISIONER_TOKEN");
      expect(readFileSync(f, "utf8")).toBe("tok-123");
      expect(statSync(f).mode & 0o777).toBe(0o600);
      expect(r.stdout).toContain("::add-mask::tok-123");
      expect(r.stdout.replace("::add-mask::tok-123", "")).not.toContain(
        "tok-123",
      );
      // The targets step adds tokenFile (built here) to the var's ids.
      const ghEnv = join(tmp, "env");
      writeFileSync(ghEnv, "");
      const t = runBash(String(tg.run), {
        RUNNER_TEMP: tmp,
        GITHUB_ENV: ghEnv,
        TAG: "v0.82.0",
        RUN_ID: "1-1",
        REDLINE_TARGETS_BASE: '{"mode":"staging","a":{},"b":{}}',
        REDLINE_STG_PROVISIONER_BASE: '{"accountId":"x","tokenFile":"/evil"}',
      });
      expect(t.status).toBe(0);
      const line = readFileSync(ghEnv, "utf8")
        .split("\n")
        .find((l) => l.startsWith("REDLINE_STG_PROVISIONER="));
      expect(
        JSON.parse(String(line).slice("REDLINE_STG_PROVISIONER=".length)),
      ).toEqual({ accountId: "x", tokenFile: f });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    // No token: no file, and the config is not exported (probes unproven-live).
    const t2 = mk();
    try {
      const r = runBash(String(sec.run), { RUNNER_TEMP: t2, ...base });
      expect(r.status).toBe(0);
      expect(
        existsSync(
          join(t2, "redline-secrets", "REDLINE_STG_PROVISIONER_TOKEN"),
        ),
      ).toBe(false);
      const ghEnv = join(t2, "env");
      writeFileSync(ghEnv, "");
      const t = runBash(String(tg.run), {
        RUNNER_TEMP: t2,
        GITHUB_ENV: ghEnv,
        TAG: "v0.82.0",
        RUN_ID: "1-1",
        REDLINE_TARGETS_BASE: '{"mode":"staging","a":{},"b":{}}',
        REDLINE_STG_PROVISIONER_BASE: '{"accountId":"x"}',
      });
      expect(t.status).toBe(0);
      expect(readFileSync(ghEnv, "utf8")).not.toContain(
        "REDLINE_STG_PROVISIONER=",
      );
    } finally {
      rmSync(t2, { recursive: true, force: true });
    }
    // The suite step takes the config from GITHUB_ENV, not from a var.
    expect(JSON.stringify(named("Run the suite").env)).not.toContain(
      "REDLINE_STG_PROVISIONER",
    );
  });

  it("records the job's start first: REDLINE_JOB_STARTED_AT in epoch ms, for every later step (cloud #202)", () => {
    expect(steps[0]).toEqual({
      name: "Record the job's start",
      run: 'echo "REDLINE_JOB_STARTED_AT=$(date +%s%3N)" >> "$GITHUB_ENV"',
    });
  });

  it("checks the input before anything else, then runs from exactly the tag's checkout (#1137)", () => {
    const guard = named("On main, for a release tag");
    // After the start stamp, which reads nothing of the input.
    expect(rest[0]).toBe(guard);
    expect(rest[1]?.uses).toMatch(/^actions\/checkout@/);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(rest[1]?.with?.ref).toBe("refs/tags/${{ inputs.tag }}");
    // The CLOUD tag goes to _cloud; the overlay action puts it on the public
    // tree at the tag's PUBLIC_PIN and refuses anything but exactly the tag.
    expect(rest[1]?.with?.path).toBe("_cloud");
    expect(rest[2]).toBe(
      named("Check tagged suite keeps credential tests off production"),
    );
    expect(rest[3]?.uses).toBe("./_cloud/.github/actions/overlay");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(rest[3]?.with).toEqual({ "exact-tag": "${{ inputs.tag }}" });
    // Nothing else may check out a different ref, and the deploy logic stays
    // main's: platform-tags keeps its own checkout of the workflow's commit.
    expect(text.match(/refs\/tags\//g)).toHaveLength(2);
    expect(guard.run).not.toContain("${{");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(guard.env).toEqual({
      TAG: "${{ inputs.tag }}",
      REF: "${{ github.ref }}",
    });
    const go = (TAG: string, REF: string) =>
      runBash(String(guard.run), { TAG, REF });
    expect(go("v0.82.0", "refs/heads/main").status).toBe(0);
    for (const bad of ["0.82.0", "v0.82", "v1.2.3; echo x", "main", "../x"]) {
      const r = go(bad, "refs/heads/main");
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("tag must be vX.Y.Z");
    }
    // The gate counts main's runs only, so a dispatch off main stops here.
    for (const ref of ["refs/heads/pl/x", "refs/tags/v0.82.0", ""]) {
      const r = go("v0.82.0", ref);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("dispatch redline-staging on main");
    }
  });

  it("refuses an older tag with any live production credential leg before overlay", () => {
    const root = mkdtempSync(join(tmpdir(), "rl-tagged-cases-"));
    const dir = join(root, "_cloud/tests/redline/live");
    mkdirSync(dir, { recursive: true });
    try {
      const step = named(
        "Check tagged suite keeps credential tests off production",
      );
      for (const [name, status] of [
        ["provisioning > P7: staging OIDC against prod", 1],
        ["provisioning > P46: staging OIDC on prod", 1],
        ["provisioning > P27: inventory: staging token on prod", 1],
        ["provisioning > P27: staging inventory", 0],
      ] as const) {
        writeFileSync(
          join(dir, "manifest.json"),
          JSON.stringify({ cases: [{ name }] }),
        );
        expect(runBash(String(step.run), {}, root).status, name).toBe(status);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A rename on main breaks every tag still in use: the workflow is main's and
  // these are the tag's. Change this list only with the tags in mind (#1137).
  it("keeps the commands main's workflow calls in a tag's checkout (#1137)", () => {
    const CLI = [
      "mint-oidc",
      "bringup",
      "staged-version",
      "revoke",
      "t19-recipient",
      "t19-seal",
      "t19-open",
    ];
    const called = [
      ...text.matchAll(/pnpm --filter @oa\/redline provisioning ([a-z0-9-]+)/g),
    ].map((m) => m[1]);
    expect([...new Set(called)].sort()).toEqual([...CLI].sort());
    const cli = readFileSync(
      join(root, "tests/redline/scripts/provisioning.ts"),
      "utf8",
    );
    for (const c of CLI) expect(cli).toContain(`cmd === "${c}"`);
    const scripts = JSON.parse(
      readFileSync(join(root, "tests/redline/package.json"), "utf8"),
    ).scripts;
    expect(Object.keys(scripts)).toEqual(
      expect.arrayContaining(["live", "provisioning", "smoke"]),
    );
    expect(text).toContain("playwright test -c playwright.staging.config.ts");
    expect(
      existsSync(join(root, "apps/dashboard/playwright.staging.config.ts")),
    ).toBe(true);
    // What the workflow hands the suite, by name.
    const read = ["REDLINE_RELEASE", "REDLINE_TARGETS", "REDLINE_REPORT"];
    const src = ["src/provisioning.ts", "src/targets.ts", "src/reporter.ts"]
      .map((f) => readFileSync(join(root, "tests/redline", f), "utf8"))
      .join("\n");
    for (const v of read) {
      expect(text).toContain(v);
      expect(src).toContain(v);
    }
  });

  it("the targets step sets REDLINE_TARGETS, REDLINE_RELEASE and REDLINE_RUN_ID", () => {
    const st = named("Set the targets");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(st.env.TAG).toBe("${{ inputs.tag }}");
    expect(st.run).not.toContain("${{");
    const go = (env: Record<string, string>, prodTokens = false) => {
      const tmp = mkdtempSync(join(tmpdir(), "rl-targets-"));
      const ghEnv = join(tmp, "env");
      writeFileSync(ghEnv, "");
      if (prodTokens) {
        mkdirSync(join(tmp, "redline-secrets"));
        writeFileSync(
          join(tmp, "redline-secrets", "REDLINE_PROD_R2_TOKEN"),
          "r",
        );
      }
      try {
        const r = runBash(String(st.run), {
          RUNNER_TEMP: tmp,
          GITHUB_ENV: ghEnv,
          REDLINE_TARGETS_BASE:
            '{"mode":"staging","a":{"name":"rl-a"},"b":{"name":"rl-b"}}',
          RUN_ID: "123-1",
          ...env,
        });
        return {
          code: r.status,
          out: r.stdout,
          env: readFileSync(ghEnv, "utf8"),
          tmp,
        };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };
    const ok = go(
      { TAG: "v0.82.0", REDLINE_PROD_INVENTORY_URL: "https://inv.p" },
      true,
    );
    expect(ok.code).toBe(0);
    const lines = Object.fromEntries(
      ok.env
        .trim()
        .split("\n")
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    expect(lines.REDLINE_RELEASE).toBe("0.82.0");
    expect(lines.REDLINE_RUN_ID).toBe("123-1");
    const t = JSON.parse(lines.REDLINE_TARGETS as string);
    expect(t.secretsDir).toBe(join(ok.tmp, "redline-secrets"));
    expect(t.a.turnstileFile).toBe(join(ok.tmp, "redline-turnstile-token"));
    expect(t.prod).toEqual({ inventoryUrl: "https://inv.p" });
    // No prod tokens: no .prod, so loadTargets reports prod not-applicable
    // instead of failing on the missing token files.
    const noTokens = go({
      TAG: "v0.82.0",
      REDLINE_PROD_INVENTORY_URL: "https://inv.p",
    });
    expect(noTokens.code).toBe(0);
    const t2 = JSON.parse(
      (
        noTokens.env.match(/^REDLINE_TARGETS=(.*)$/m) as RegExpMatchArray
      )[1] as string,
    );
    expect(t2.prod).toBeUndefined();
  });

  // cloud #729: a release drill is staging only. The caller turns the prod
  // probe off (prod_inventory false); then no prod token, prod inventory
  // origin, prod account id or prod inventory JWT reaches the suite, and the
  // target list has no prod entry. A gate dispatch can't turn it off.
  describe("prod_inventory: off means no production entry and no production credential", () => {
    const OFF =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ toJSON(inputs.prod_inventory) == 'false' && '1' || '' }}";
    it("a called run defaults it off; a dispatch has no such input, so the gate always probes prod", () => {
      expect(w.on.workflow_call.inputs.prod_inventory).toEqual({
        type: "boolean",
        required: false,
        default: false,
      });
      expect(w.on.workflow_dispatch.inputs.prod_inventory).toBeUndefined();
    });

    it("the targets, mint and suite steps read REDLINE_NO_PROD from the input", () => {
      for (const n of [
        "Set the targets",
        "Mint the prod inventory OIDC JWT",
        "Run the suite",
      ])
        expect(named(n).env?.REDLINE_NO_PROD, n).toBe(OFF);
      const suite = named("Run the suite").env;
      expect(suite.REDLINE_PROD_ACCOUNT_ID).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        "${{ toJSON(inputs.prod_inventory) != 'false' && vars.REDLINE_PROD_ACCOUNT_ID || '' }}",
      );
      expect(suite.REDLINE_PROD_INVENTORY_URL).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        "${{ toJSON(inputs.prod_inventory) != 'false' && vars.REDLINE_PROD_INVENTORY_URL || '' }}",
      );
    });

    const targets = (noProd: string) => {
      const tmp = mkdtempSync(join(tmpdir(), "rl-noprod-"));
      const ghEnv = join(tmp, "env");
      writeFileSync(ghEnv, "");
      // The worst case: prod token files on disk and the origin set.
      mkdirSync(join(tmp, "redline-secrets"));
      writeFileSync(join(tmp, "redline-secrets", "REDLINE_PROD_R2_TOKEN"), "r");
      try {
        const r = runBash(String(named("Set the targets").run), {
          RUNNER_TEMP: tmp,
          GITHUB_ENV: ghEnv,
          REDLINE_TARGETS_BASE:
            '{"mode":"staging","a":{"name":"rl-a"},"b":{"name":"rl-b"}}',
          RUN_ID: "123-1",
          TAG: "v0.82.0",
          REDLINE_PROD_INVENTORY_URL: "https://inv.p",
          REDLINE_NO_PROD: noProd,
        });
        expect(r.status, r.stdout + r.stderr).toBe(0);
        const line = readFileSync(ghEnv, "utf8").match(
          /^REDLINE_TARGETS=(.*)$/m,
        ) as RegExpMatchArray;
        return JSON.parse(line[1] as string);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };
    it("a drill's target list has no prod entry, even with prod token files present", () => {
      const t = targets("1");
      expect(t.prod).toBeUndefined();
      expect(JSON.stringify(t)).not.toContain("inv.p");
    });
    it("a normal release keeps today's prod entry", () => {
      expect(targets("").prod).toEqual({ inventoryUrl: "https://inv.p" });
    });

    it("off: the prod inventory JWT is not minted, even with a token file", () => {
      const run = String(named("Mint the prod inventory OIDC JWT").run);
      const mint = (noProd: string) => {
        const tmp = mkdtempSync(join(tmpdir(), "rl-mint-"));
        try {
          mkdirSync(join(tmp, "redline-secrets"));
          mkdirSync(join(tmp, "bin"));
          writeFileSync(
            join(tmp, "redline-secrets", "REDLINE_PROD_R2_TOKEN"),
            "r",
          );
          const log = join(tmp, "pnpm.log");
          writeFileSync(
            join(tmp, "bin", "pnpm"),
            `#!/bin/sh\necho "$*" >> "${log}"\n`,
            { mode: 0o755 },
          );
          const r = spawnSync("bash", ["-c", run], {
            env: {
              PATH: `${join(tmp, "bin")}:${process.env.PATH}`,
              RUNNER_TEMP: tmp,
              REDLINE_NO_PROD: noProd,
            },
            encoding: "utf8",
          });
          expect(r.status, r.stderr).toBe(0);
          return existsSync(log) ? readFileSync(log, "utf8") : "";
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      };
      expect(mint("1")).toBe("");
      expect(mint("")).toContain("mint-oidc prodInventory");
    });

    it("off: the tagged suite must claim noProd before any credential or bring-up (#741)", () => {
      const i = steps.findIndex(
        (s) => s.name === "Check the tagged suite supports the prod probe off",
      );
      const creds = steps.findIndex(
        (s) => s.name === "Write the suite's secrets as 0600 files",
      );
      expect(i).toBeGreaterThan(-1);
      expect(i).toBeLessThan(creds);
      const st = steps[i] as Record<string, any>;
      expect(st.env).toEqual({
        REDLINE_NO_PROD:
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
          "${{ toJSON(inputs.prod_inventory) == 'false' && '1' || '' }}",
      });
      const check = (noProd: string, caps?: string) => {
        const tmp = mkdtempSync(join(tmpdir(), "rl-caps-"));
        try {
          mkdirSync(join(tmp, "_cloud/tests/redline"), { recursive: true });
          if (caps !== undefined)
            writeFileSync(
              join(tmp, "_cloud/tests/redline/capabilities.json"),
              caps,
            );
          return runBash(String(st.run), { REDLINE_NO_PROD: noProd }, tmp)
            .status;
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      };
      // Mixed versions: an older tag has no capabilities file.
      expect(check("1")).toBe(1);
      expect(check("1", "{}")).toBe(1);
      expect(check("1", "nope")).toBe(1);
      expect(check("1", '{"noProd":true}')).toBe(0);
      // Prod probe on (today's runs): any tag, as before.
      expect(check("")).toBe(0);
    });

    it("only the nightly opts into the prod probe", () => {
      for (const f of ["redline-nightly.yml", "t19-dry-run.yml"]) {
        const c: any = parse(
          readFileSync(join(root, ".github/workflows", f), "utf8"),
        );
        const call = Object.values(c.jobs).find(
          (j: any) =>
            j.uses === "./.github/workflows/redline-staging.yml" &&
            !j.with.fixture_action &&
            !j.with.caller_only,
        ) as any;
        expect(call.with.prod_inventory, f).toBe(f === "redline-nightly.yml");
      }
    });
  });

  describe("the gate runs the smoke, the nightly the long suite (cloud #264 step 2)", () => {
    const suite = () => named("Run the suite");
    // Runs the step with a stub pnpm that prints its arguments, in a dir
    // holding the tag's tests/redline/package.json (with or without smoke).
    const go = (SUITE: string, scripts: Record<string, string>) => {
      const d = mkdtempSync(join(tmpdir(), "rl-suite-"));
      mkdirSync(join(d, "bin"));
      mkdirSync(join(d, "tests/redline"), { recursive: true });
      writeFileSync(
        join(d, "tests/redline/package.json"),
        JSON.stringify({ scripts }),
      );
      writeFileSync(join(d, "bin/pnpm"), '#!/bin/sh\necho "pnpm $*"\n', {
        mode: 0o755,
      });
      const r = spawnSync("bash", ["-c", String(suite().run)], {
        cwd: d,
        env: {
          PATH: `${join(d, "bin")}:${process.env.PATH}`,
          RUNNER_TEMP: d,
          SUITE,
        },
        encoding: "utf8",
      });
      rmSync(d, { recursive: true, force: true });
      return r;
    };
    const both = { live: "x", smoke: "y" };

    it("a gate run (no suite input) runs the smoke; the nightly's full runs the long suite", () => {
      expect(suite().env.SUITE).toBe(
        "${{ inputs.t19_full && 'full' || 'smoke' }}",
      );
      // A gate dispatch can't pick the suite.
      expect(w.on.workflow_dispatch.inputs.suite).toBeUndefined();
      expect(go("", both).stdout.trim()).toBe(
        "pnpm --filter @oa/redline smoke",
      );
      expect(go("smoke", both).stdout.trim()).toBe(
        "pnpm --filter @oa/redline smoke",
      );
      expect(go("full", both).stdout.trim()).toBe(
        "pnpm --filter @oa/redline live",
      );
    });

    it("a tag cut before the smoke runs its own long suite as the gate, with a warning", () => {
      const r = go("", { live: "x" });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("::warning title=red-line smoke::");
      expect(r.stdout.trim().split("\n").at(-1)).toBe(
        "pnpm --filter @oa/redline live",
      );
    });

    it("any other suite fails before anything runs", () => {
      const r = go("everything", both);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("suite must be smoke or full");
      expect(r.stdout).not.toContain("pnpm");
    });

    it("a gate brings up, checks and revokes rl-a only; the nightly both (REDLINE_SIDES)", () => {
      for (const id of ["bringup", "staged"])
        expect(named(id).env.REDLINE_SIDES, id).toBe(
          "${{ inputs.t19_full && 'ab' || 'a' }}",
        );
      expect(named("Revoke this run's R26 credentials").env.REDLINE_SIDES).toBe(
        "${{ inputs.t19_full && 'ab' || 'a' }}",
      );
      // The run commands stay the tag contract's: an older tag ignores the
      // variable and does both, as its long suite needs.
      expect(named("bringup").run).toBe(
        "pnpm --filter @oa/redline provisioning bringup",
      );
    });

    it("leaves expiry to the staging scheduler, with no slug sweep or detached purge", () => {
      expect(JSON.stringify(steps)).not.toMatch(
        /smoke-sweep|sweep-start|smoke-purge|purge-report/,
      );
      expect(named("Remove the secret files").run).toContain(
        '"$RUNNER_TEMP/redline-smoke"',
      );
    });
  });

  it("mints the staging audiences, brings rl-a and rl-b up, mints prod's after bring-up, then the suite", () => {
    expect(named("mint").run).toBe(
      "pnpm --filter @oa/redline provisioning mint-oidc provisioning stagingInventory",
    );
    const prodMint = named("Mint the prod inventory OIDC JWT");
    expect(prodMint.run).toContain(
      'if [ "${REDLINE_NO_PROD:-}" != 1 ] && [ -s "$RUNNER_TEMP/redline-secrets/REDLINE_PROD_R2_TOKEN" ]; then',
    );
    expect(prodMint.run).toContain("mint-oidc prodInventory");
    expect(steps.indexOf(prodMint)).toBeGreaterThan(
      steps.indexOf(named("bringup")),
    );
    expect(named("bringup").run).toBe(
      "pnpm --filter @oa/redline provisioning bringup",
    );
    expect(text).not.toContain("redline-deploy.sh");
    const suite = named("Run the suite");
    expect(suite.run).toContain("pnpm --filter @oa/redline live");
    // The gate is enforced through env, not a flag (#1137): the prod gate
    // reads only this run's conclusion.
    expect(suite.run).not.toContain("--gate");
    expect(suite.env.REDLINE_GATE).toBe("1");
    // T19 is not a step of this job any more (#1730).
    expect(JSON.stringify(job)).not.toContain("playwright test");
    expect(JSON.stringify(job)).not.toContain("T19_EXPECT");
  });

  it("uploads redline-staged-version (version.txt) after bring-up, only once rl-a and rl-b /healthz report the tag", () => {
    const staged = named("staged");
    expect(staged.run).toBe(
      'pnpm --filter @oa/redline provisioning staged-version "$RUNNER_TEMP/redline-staged/version.txt"',
    );
    expect(staged.if).toBeUndefined();
    expect(steps.indexOf(staged)).toBe(steps.indexOf(named("bringup")) + 1);
    const up = steps.filter((s) => s.with?.name === "redline-staged-version");
    expect(up).toHaveLength(1);
    expect(String(up[0]?.uses)).toMatch(SHA_PIN);
    expect(up[0]?.if).toBe("steps.staged.outcome == 'success'");
    expect(up[0]?.with).toEqual({
      name: "redline-staged-version",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      path: "${{ runner.temp }}/redline-staged/version.txt",
      "if-no-files-found": "error",
    });
    expect(steps.indexOf(up[0] ?? {})).toBe(steps.indexOf(staged) + 1);
  });

  describe("the t19 job (#1730): beside the suite, no id-token", () => {
    it("holds no id-token, no Environment and no secret, and runs beside the redline job, not after it", () => {
      expect(t19Job.permissions).toEqual({
        contents: "read",
        actions: "read",
      });
      expect(JSON.stringify(t19Job)).not.toMatch(
        /id-token|ACTIONS_ID_TOKEN|secrets\.|REDLINE_PROD|mint-oidc/,
      );
      // Neither job waits for the other through `needs`: they overlap.
      expect(t19Job.needs).toEqual(["platform-tags", "fixtures"]);
      expect(job.needs).toEqual(["platform-tags", "fixtures"]);
      // The workflow no longer records a deviation from 4.4, and T19's shell
      // has nothing to unset.
      expect(text).not.toContain("Deviation from 4.4");
      expect(text).toContain(
        'id-token on the redline job only, not t19" holds',
      );
      expect(
        steps.some((s) => /Delete the JWT and prod files/.test(s.name ?? "")),
      ).toBe(false);
    });

    it("a failed T19 fails the run: nothing in the job is allowed to fail softly", () => {
      expect(t19Job["continue-on-error"]).toBeUndefined();
      expect(t19Job.if).toBe(job.if);
      // Only the nightly may run on the retained installs.
      expect(t19Job.if).toBe(
        "inputs.fixture_action == '' && (needs.fixtures.outputs.status == 'ready' || (inputs.t19_full && needs.fixtures.outputs.status == 'observe'))",
      );
      for (const s of t19Steps) expect(s["continue-on-error"]).toBeUndefined();
      // The soft steps of the workflow are the redline job's seal and its two
      // uploads; a missing key fails the t19 job (its wait step) AND the redline
      // job's last step, so the run still fails.
      const soft = steps.filter((s) => s["continue-on-error"]);
      expect(soft.map((s) => s.id)).toEqual([
        "t19-key",
        "handoff-up",
        "marker-up",
      ]);
      const t19 = t19Named("t19");
      // T19 itself runs only after the key was opened: no key, no T19, and
      // the failed wait or open step already failed the job.
      expect(t19.if).toBeUndefined();
      expect(t19Steps.indexOf(t19)).toBeGreaterThan(
        t19Steps.indexOf(t19Named("open")),
      );
    });

    it("opens the same guard as the redline job before any checkout", () => {
      expect(t19Steps[0]).toMatchObject({
        name: "On main, for a release tag",
        env: { TAG: "${{ inputs.tag }}", REF: "${{ github.ref }}" },
      });
      expect(t19Steps[0]?.run).toBe(rest[0]?.run);
      expect(t19Steps[1]?.uses).toMatch(/^actions\/checkout@/);
      expect(t19Steps[1]?.with).toEqual(rest[1]?.with);
      expect(t19Steps[2]).toEqual(rest[3]);
    });

    it("keeps the pin: T19_EXPECT_VERSION is the staged version.txt handed over with the key, and no file or an empty one stops it (#1251)", () => {
      const t19 = t19Named("t19");
      expect(t19.env).toEqual({
        T19_EXPECT_TIER: "team",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        T19_FULL: "${{ inputs.t19_full }}",
      });
      const run = String(t19.run);
      const pin =
        'T19_EXPECT_VERSION="$(cat "$RUNNER_TEMP/t19-sealed/version.txt")"';
      expect(run).toContain(pin);
      expect(run).toContain(
        'if [ -z "$T19_EXPECT_VERSION" ]; then echo "T19: no staged version to pin"; exit 1; fi',
      );
      expect(run).toContain("export T19_EXPECT_VERSION");
      expect(run.indexOf(pin)).toBeLessThan(
        run.indexOf("playwright test -c playwright.staging.config.ts"),
      );
      // leo's pin stays unset in CI until #955 keeps leo current (#1251).
      expect(text).not.toContain("T19_EXPECT_LEO_VERSION");
      const pre = run.slice(0, run.indexOf("pw() {"));
      const temp = mkdtempSync(join(tmpdir(), "t19-pin-"));
      try {
        mkdirSync(join(temp, "t19-sealed"));
        writeFileSync(join(temp, "t19-sealed", "version.txt"), "0.97.0\n");
        const ok = runBash(`${pre}\nenv`, { RUNNER_TEMP: temp });
        expect(ok.status).toBe(0);
        expect(ok.stdout).toMatch(/^T19_EXPECT_VERSION=0\.97\.0$/m);
        // The OIDC request variables are not in this job at all.
        expect(ok.stdout).not.toContain("ACTIONS_ID_TOKEN_REQUEST_");
        rmSync(join(temp, "t19-sealed", "version.txt"));
        expect(runBash(pre, { RUNNER_TEMP: temp }).status).not.toBe(0);
        writeFileSync(join(temp, "t19-sealed", "version.txt"), "");
        const empty = runBash(pre, { RUNNER_TEMP: temp });
        expect(empty.status).toBe(1);
        expect(empty.stdout).toContain("T19: no staged version to pin");
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });

    it("the t19 job reads no variable: REDLINE_TARGETS is an Environment variable it can't see (#1730 review)", () => {
      expect(JSON.stringify(t19Job)).not.toMatch(/\bvars\./);
      expect(JSON.stringify(t19Job)).not.toContain("REDLINE_TARGETS_BASE");
      // The key pair needs no targets: it runs before any hand-off exists.
      const recipient = t19Named("Make this run's recipient key");
      expect(recipient.env).toBeUndefined();
      const cli = readFileSync(
        join(root, "tests/redline/scripts/provisioning.ts"),
        "utf8",
      );
      expect(cli.indexOf('cmd === "t19-recipient"')).toBeLessThan(
        cli.indexOf("rawTargets(env.REDLINE_TARGETS)"),
      );
    });

    it("the t19 job's targets come from the hand-off's targets.json plus its own secretsDir, and fail without a usable one", () => {
      const st = t19Named("Set the targets from the hand-off");
      expect(st.env).toBeUndefined();
      expect(st.run).not.toContain("${{");
      const good = {
        mode: "staging",
        a: { name: "rl-a", installId: "i1", app: "https://a", testDomain: "d" },
        b: { name: "rl-b", installId: "i2", app: "https://b" },
      };
      const go = (targets: unknown | null) => {
        const tmp = mkdtempSync(join(tmpdir(), "t19-targets-"));
        try {
          mkdirSync(join(tmp, "t19-sealed"));
          if (targets !== null)
            writeFileSync(
              join(tmp, "t19-sealed", "targets.json"),
              JSON.stringify(targets),
            );
          const ghEnv = join(tmp, "env");
          writeFileSync(ghEnv, "");
          const r = runBash(String(st.run), {
            RUNNER_TEMP: tmp,
            GITHUB_ENV: ghEnv,
          });
          return { r, env: readFileSync(ghEnv, "utf8").trim(), tmp };
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      };
      const ok = go(good);
      expect(ok.r.status, ok.r.stdout + ok.r.stderr).toBe(0);
      const t = JSON.parse(ok.env.slice("REDLINE_TARGETS=".length));
      expect(t).toEqual({
        ...good,
        secretsDir: join(ok.tmp, "redline-secrets"),
      });
      // What T19 reads (targets.ts): mode, secretsDir, a.name/installId/app/testDomain.
      for (const bad of [
        null,
        { ...good, mode: "local" },
        { ...good, a: { ...good.a, testDomain: undefined } },
        { ...good, a: { ...good.a, app: undefined } },
        { ...good, b: undefined },
      ]) {
        const r = go(bad);
        expect(r.r.status, JSON.stringify(bad)).not.toBe(0);
        expect(r.env).toBe("");
      }
    });

    it("the timeouts fit the real worst case, in order: chain < key wait < t19 job < revoke wait; the cap and the revoke fit the redline job", () => {
      const prov = readFileSync(
        join(root, "tests/redline/src/provisioning.ts"),
        "utf8",
      );
      const jobMin = Number(/JOB_WITHIN_MS = (\d+) \* 60_000/.exec(prov)?.[1]);
      expect(jobMin).toBe(20);
      // One bring-up chain: the upgrade (one window) then the R26 mint (two
      // windows: the wait for the sealed value, then the wait for done).
      const slice = (from: string, to: string) =>
        prov.slice(prov.indexOf(from), prov.indexOf(to));
      const windows = (src: string) =>
        (src.match(/\brun\.(waitJob|done)\(/g) ?? []).length;
      const upgradeWindows = windows(
        slice(
          "export async function bringUpgrade",
          "export async function stagedVersion",
        ),
      );
      const mintWindows = windows(
        slice("export async function mintCreds", "export function failText"),
      );
      expect([upgradeWindows, mintWindows]).toEqual([1, 2]);
      const chainMin = jobMin * (upgradeWindows + mintWindows);
      const sec = (list: Record<string, any>[], id: string, d: RegExp) =>
        Number(d.exec(String(pick(list, id).run))?.[1]);
      const sealMin = sec(steps, "t19-key", /WAIT_S:-(\d+)/) / 60;
      const keyMin = sec(t19Steps, "wait", /WAIT_S:-(\d+)/) / 60;
      expect(chainMin).toBe(60);
      // The key arrives after the chain, then the seal's wait (5 min margin).
      expect(keyMin).toBeGreaterThanOrEqual(chainMin + sealMin + 5);
      // The t19 job: setup before the wait, the wait, T19's own bound
      // (playwright globalTimeout 15 min) and its tail.
      expect(
        readFileSync(
          join(root, "apps/dashboard/playwright.staging.config.ts"),
          "utf8",
        ),
      ).toMatch(/globalTimeout: 15 \* 60_000/);
      const setupMin = 10;
      const t19Min = 15 + 5;
      expect(t19Job["timeout-minutes"]).toBeGreaterThanOrEqual(
        setupMin + keyMin + t19Min + 5,
      );
      // The revoke wait: from the t19 job's own start, longer than its timeout;
      // and capped from the run's start so the revoke (two windows of its own
      // at worst) ends inside the redline job.
      const done = String(named("t19-done").run);
      const waitMin = Number(/WAIT_S:-(\d+)/.exec(done)?.[1]) / 60;
      const capMin = Number(/CAP_S:-(\d+)/.exec(done)?.[1]) / 60;
      expect(waitMin).toBeGreaterThan(t19Job["timeout-minutes"]);
      expect(capMin + 2 * jobMin).toBeLessThanOrEqual(job["timeout-minutes"]);
      // T19 holds the key at the latest 5 + chain + seal wait + T19's bound
      // after the run's start; the cap is after that.
      expect(5 + chainMin + sealMin + t19Min).toBeLessThanOrEqual(capMin);
      expect(capMin).toBeLessThanOrEqual(waitMin);
      expect(done).toContain("run_started_at");
      expect(done).toContain("started_at");
    });
  });

  describe("the hook key hand-off: per run, sealed only, the private key stays", () => {
    const uploads = (list: Record<string, any>[]) =>
      list.filter((s) =>
        String(s.uses ?? "").startsWith("actions/upload-artifact"),
      );

    it("the artifacts are named per run and attempt, and carry only the public key, the sealed key and the version", () => {
      const names = (list: Record<string, any>[]) =>
        uploads(list).map((u) => String(u.with.name));
      const per = "${{ github.run_id }}-${{ github.run_attempt }}";
      expect(names(t19Steps)).toEqual([
        `t19-up-${per}`,
        `t19-recipient-${per}`,
        "t19-report",
        `t19-result-${per}`,
      ]);
      expect(names(steps)).toEqual([
        `redline-up-${per}`,
        "redline-staged-version",
        "redline-nightly-${{ inputs.tag }}",
        `t19-handoff-${per}`,
        `t19-handoff-${per}`,
        "redline-report",
      ]);
      const pub = uploads(t19Steps)[1];
      expect(pub?.with.path).toBe(
        "${{ runner.temp }}/t19-recipient/public-key",
      );
      // Never the private key, the recipient directory, or a secrets directory.
      const all = JSON.stringify([...uploads(steps), ...uploads(t19Steps)]);
      expect(all).not.toMatch(/private-key|redline-secrets|HOOK_KEY/);
      expect(all).not.toMatch(/t19-recipient"|t19-recipient\/?"/);
      const handoff = uploads(steps).filter((u) =>
        String(u.with.name).startsWith("t19-handoff-"),
      );
      expect(handoff.map((u) => u.with.path)).toEqual([
        "${{ runner.temp }}/t19-handoff",
        "${{ runner.temp }}/t19-nohandoff",
      ]);
      for (const u of [...handoff, pub])
        expect(u?.with["retention-days"]).toBe(1);
    });

    it("the redline job seals only after rl-a and rl-b report the tag, to the public key the t19 job uploaded", () => {
      const key = named("t19-key");
      expect(key.if).toBe(
        "steps.staged.outcome == 'success' && steps.t19-prior.outputs.alone != 'true'",
      );
      expect(steps.indexOf(key)).toBeGreaterThan(
        steps.indexOf(named("staged")),
      );
      expect(key.run).toContain(
        'pnpm --filter @oa/redline provisioning t19-seal "$pub/public-key" "$out/sealed"',
      );
      expect(key.run).toContain(
        "t19-recipient-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}",
      );
      expect(key.run).toContain(
        'cp "$RUNNER_TEMP/redline-staged/version.txt" "$out/version.txt"',
      );
      expect(key.env).toEqual({
        GH_TOKEN: "${{ github.token }}",
        T19_ABSENT: "${{ steps.t19-prior.outputs.absent }}",
      });
    });

    /** A fake `gh`: each `gh run download` and `gh api` answers from a script of files. */
    function sandbox() {
      const dir = mkdtempSync(join(tmpdir(), "t19-gh-"));
      const bin = join(dir, "bin");
      mkdirSync(bin);
      // download: fails until FAIL_N calls were made, then writes FILES into -D.
      // api: prints the n-th line of $STATUSES through the real jq filter.
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env bash
case "$*" in *run_started_at*)
  case "\${RUN_STARTED_MODE:-}" in fail) exit 1;; empty) echo ""; exit 0;; esac
  echo "\${RUN_STARTED:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"; exit 0;; esac
if [ "$1" = run ] && [ "$2" = download ]; then
  name=""; prev=""; d=""
  for a in "$@"; do [ "$prev" = -n ] && name="$a"; [ "$prev" = -D ] && d="$a"; prev="$a"; done
  case "$name" in *-up-*|*-result-*)
    echo "$*" >> "$GH_STATE/log.art"
    c=$(( $(cat "$GH_STATE/calls.art.$name" 2>/dev/null || echo 0) + 1 ))
    echo "$c" > "$GH_STATE/calls.art.$name"
    [ -d "$GH_STATE/store/$name" ] || exit 1
    [ "$c" -ge "$(cat "$GH_STATE/appear.$name" 2>/dev/null || echo 1)" ] || exit 1
    [ -z "$(ls "$GH_STATE/store/$name")" ] && exit 1
    [ "$(cat "$GH_STATE/unreadable.$name" 2>/dev/null)" != yes ] || exit 1
    mkdir -p "$d"; cp -r "$GH_STATE/store/$name/." "$d/"; exit 0;;
  esac
fi
kind=api; [ "$1" = run ] && kind=download
n=$(( $(cat "$GH_STATE/calls.$kind" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$GH_STATE/calls.$kind"
echo "$*" >> "$GH_STATE/log"
if [ "$1" = run ] && [ "$2" = download ]; then
  [ "$n" -gt "\${FAIL_N:-0}" ] || exit 1
  d=""; prev=""
  for a in "$@"; do [ "$prev" = -D ] && d="$a"; prev="$a"; done
  mkdir -p "$d"
  for f in $FILES; do echo "content-of-$f" > "$d/$f"; done
  exit 0
fi
if [ "$1" = api ]; then
  line=$(sed -n "\${n}p" "$GH_STATE/statuses"); [ -n "$line" ] || line=$(tail -n 1 "$GH_STATE/statuses")
  [ "$line" != ERROR ] || exit 1
  expr=""; prev=""
  for a in "$@"; do [ "$prev" = --jq ] && expr="$a"; prev="$a"; done
  jq -r "$expr" <<< "$line"
  exit 0
fi
exit 2
`,
        { mode: 0o755 },
      );
      // `date -d ""` is midnight today in GNU date, which is only "long ago"
      // after the first minutes of the day: a stand-in that answers 5 hours
      // ago keeps the empty-start test independent of the time it runs at.
      writeFileSync(
        join(bin, "date"),
        `#!/usr/bin/env bash
prev=""
for a in "$@"; do
  if [ "$prev" = -d ] && [ -z "$a" ]; then echo $(( $(/usr/bin/date +%s) - 18000 )); exit 0; fi
  prev="$a"
done
exec /usr/bin/date "$@"
`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(bin, "pnpm"),
        `#!/usr/bin/env bash
echo "$*" >> "$GH_STATE/pnpm"
for last; do :; done
case "$*" in *t19-seal*) echo "sealed-by-pnpm" > "$last";; esac
`,
        { mode: 0o755 },
      );
      const state = join(dir, "state");
      mkdirSync(state);
      const temp = join(dir, "temp");
      mkdirSync(temp);
      const env = (extra: Record<string, string> = {}) => ({
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: temp,
        GH_STATE: state,
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_REPOSITORY: "o/r",
        GITHUB_SHA: "a".repeat(40),
        TAG: "v0.911.0",
        POLL_S: "0",
        ...extra,
      });
      const read = (f: string) =>
        existsSync(join(state, f)) ? readFileSync(join(state, f), "utf8") : "";
      // Run artifacts the two jobs leave for each other (a presence marker or a
      // result), by name, in a store that persists across attempts.
      const put = (name: string, file = "up", body = "up") => {
        mkdirSync(join(state, "store", name), { recursive: true });
        writeFileSync(join(state, "store", name, file), body);
      };
      const putUp = (job: "redline" | "t19", attempt = 2) =>
        put(`${job}-up-42-${attempt}`);
      const putResult = (
        value: string,
        attempt = 2,
        meta: { tag?: string; sha?: string; version?: string } = {
          tag: "v0.911.0",
          sha: "a".repeat(40),
          version: "0.911.0",
        },
      ) => {
        put(`t19-result-42-${attempt}`, "result", value);
        if (meta.tag !== undefined)
          put(`t19-result-42-${attempt}`, "tag", meta.tag);
        if (meta.sha !== undefined)
          put(`t19-result-42-${attempt}`, "sha", meta.sha);
        if (meta.version !== undefined)
          put(`t19-result-42-${attempt}`, "version", meta.version);
      };
      // Nothing may list this run's jobs.
      const noJobReads = () => {
        const all = `${read("log")}\n${read("log.art")}`;
        expect(all).not.toMatch(/\/jobs|run view|run watch/);
      };
      // The artifact becomes visible only at its n-th download attempt.
      const appearAt = (name: string, n: number) =>
        writeFileSync(join(state, `appear.${name}`), String(n));
      // A normal attempt: both jobs have said they are up.
      put("redline-up-42-2");
      put("t19-up-42-2");
      return {
        dir,
        temp,
        state,
        env,
        read,
        put,
        putUp,
        putResult,
        noJobReads,
        appearAt,
      };
    }

    it("t19 waits for the sealed key, opens nothing until it has it, and fails for a marker or a timeout", () => {
      const wait = t19Named("wait");
      const sb = sandbox();
      try {
        // Available after two failed tries: the wait polls, then stops.
        const ok = runBash(
          String(wait.run),
          sb.env({ FAIL_N: "2", FILES: "sealed version.txt" }),
        );
        expect(ok.status, ok.stdout + ok.stderr).toBe(0);
        expect(
          sb
            .read("log")
            .split("\n")
            .filter((l) => l.startsWith("run download")),
        ).toHaveLength(3);
        expect(sb.read("log")).toContain(
          "run download 42 -R o/r -n t19-handoff-42-2 -D " +
            join(sb.temp, "t19-sealed"),
        );
        expect(existsSync(join(sb.temp, "t19-sealed", "sealed"))).toBe(true);
      } finally {
        rmSync(sb.dir, { recursive: true, force: true });
      }
      // The redline job's marker (no `sealed`): fails at once, says why.
      const sb2 = sandbox();
      try {
        const none = runBash(String(wait.run), sb2.env({ FILES: "none" }));
        expect(none.status).toBe(1);
        expect(none.stdout).toContain("handed over no key");
      } finally {
        rmSync(sb2.dir, { recursive: true, force: true });
      }
      // Nothing ever arrives: the deadline fails it.
      const sb3 = sandbox();
      try {
        const late = runBash(
          String(wait.run),
          sb3.env({ FAIL_N: "999", WAIT_S: "0" }),
        );
        expect(late.status).toBe(1);
        expect(late.stdout).toContain(
          "no hand-off from the redline job within 0 s",
        );
      } finally {
        rmSync(sb3.dir, { recursive: true, force: true });
      }
    });

    it("a partial re-run of the t19 job alone refuses fast once the redline job's presence artifact does not show", () => {
      const sb = sandbox();
      try {
        rmSync(join(sb.state, "store", "redline-up-42-2"), { recursive: true });
        const r = runBash(
          String(t19Named("wait").run),
          sb.env({ FAIL_N: "999", PRESENCE_WAIT_S: "0" }),
          undefined,
          8000,
        );
        expect(r.status).toBe(1);
        expect(r.stdout).toContain("re-run all jobs");
        expect(sb.read("log")).not.toContain("run download");
        sb.noJobReads();
      } finally {
        rmSync(sb.dir, { recursive: true, force: true });
      }
      // Both jobs present (a full run, or a nightly's names): it goes on to wait.
      const sb2 = sandbox();
      try {
        const w = runBash(
          String(t19Named("wait").run),
          sb2.env({ FILES: "sealed version.txt targets.json" }),
          undefined,
          8000,
        );
        expect(w.status, w.stdout + w.stderr).toBe(0);
        sb2.noJobReads();
      } finally {
        rmSync(sb2.dir, { recursive: true, force: true });
      }
      // The redline job's presence shows late: the t19 job waits for it.
      const sb3 = sandbox();
      try {
        sb3.appearAt("redline-up-42-2", 3);
        const w = runBash(
          String(t19Named("wait").run),
          sb3.env({ FILES: "sealed version.txt targets.json" }),
          undefined,
          8000,
        );
        expect(w.status, w.stdout + w.stderr).toBe(0);
        expect(sb3.read("calls.art.redline-up-42-2").trim()).toBe("3");
      } finally {
        rmSync(sb3.dir, { recursive: true, force: true });
      }
    });

    it("the redline job's last step fails the job when the hand-off did not happen, after the revoke and the file removal", () => {
      const last = steps.at(-1) ?? {};
      expect(last.name).toBe("Fail when the t19 hand-off did not happen");
      expect(last.if).toBe(
        "always() && steps.staged.outcome == 'success' && steps.handoff-up.outcome != 'success' && steps.t19-prior.outputs.alone != 'true'",
      );
      expect(steps.indexOf(last)).toBeGreaterThan(
        steps.indexOf(named("Revoke this run's R26 credentials")),
      );
      expect(steps.indexOf(last)).toBeGreaterThan(
        steps.indexOf(named("Remove the secret files")),
      );
      const r = runBash(String(last.run), {});
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("re-run all jobs");
      // The partial re-run shape: staged passed, the seal failed (no t19 job),
      // so handoff-up was skipped: the condition holds and the job fails.
      const holds = (staged: string, handoff: string) =>
        staged === "success" && handoff !== "success";
      expect(holds("success", "skipped")).toBe(true);
      expect(holds("success", "failure")).toBe(true);
      // Bring-up failed (job already red) or the hand-off worked: nothing to add.
      expect(holds("skipped", "skipped")).toBe(false);
      expect(holds("success", "success")).toBe(false);
    });

    describe("a failed-jobs-only re-run can always go green: every signal is a run artifact", () => {
      const keyEnv = {
        REDLINE_TARGETS: JSON.stringify({
          mode: "staging",
          a: { name: "a", installId: "i", app: "u", testDomain: "d" },
          b: { name: "b", installId: "j", app: "v" },
        }),
      };
      /** Runs one redline-job step in a sandbox the caller has set up. */
      const run = (
        sb: ReturnType<typeof sandbox>,
        step: Record<string, any>,
        env: Record<string, string> = {},
      ) => {
        mkdirSync(join(sb.temp, "redline-staged"), { recursive: true });
        writeFileSync(
          join(sb.temp, "redline-staged", "version.txt"),
          "0.911.0\n",
        );
        const out = join(sb.temp, "gh-output");
        writeFileSync(out, "");
        const r = runBash(
          String(step.run),
          sb.env({ GITHUB_OUTPUT: out, ...keyEnv, ...env }),
          undefined,
          8000,
        );
        return { r, output: readFileSync(out, "utf8") };
      };
      const withSandbox = (f: (sb: ReturnType<typeof sandbox>) => void) => {
        const sb = sandbox();
        try {
          f(sb);
        } finally {
          rmSync(sb.dir, { recursive: true, force: true });
        }
      };
      const dropArtifact = (sb: ReturnType<typeof sandbox>, name: string) =>
        rmSync(join(sb.state, "store", name), { recursive: true, force: true });

      it("no step of either job lists the run's jobs; presence and result are artifacts named per run and attempt", () => {
        const all = JSON.stringify([...steps, ...t19Steps]);
        expect(all).not.toMatch(/\/jobs\b|gh run view|gh run watch/);
        const per = "${{ github.run_id }}-${{ github.run_attempt }}";
        const up = (list: Record<string, any>[], job: string) =>
          list.filter((s) => s.with?.name === `${job}-up-${per}`);
        expect(up(steps, "redline")).toHaveLength(1);
        expect(up(t19Steps, "t19")).toHaveLength(1);
        // The result is the t19 job's last upload, always(), after the hook key is removed.
        const res = t19Steps.at(-1) ?? {};
        expect(res.with?.name).toBe(`t19-result-${per}`);
        expect(res.if).toBe("always()");
        const write = t19Steps.at(-2) ?? {};
        expect(write.if).toBe("always()");
        expect(write.env).toEqual({
          JOB_STATUS: "${{ job.status }}",
          TAG: "${{ inputs.tag }}",
        });
        const rm = t19Named("Remove the hook key and the private key");
        expect(t19Steps.indexOf(write)).toBeGreaterThan(t19Steps.indexOf(rm));
        // The write step makes exactly `success` or `failure` and records tag, sha, version.
        for (const [status, want] of [
          ["success", "success"],
          ["failure", "failure"],
          ["cancelled", "failure"],
          ["", "failure"],
        ] as const) {
          const sb = sandbox();
          try {
            const r = runBash(
              String(write.run),
              sb.env({
                JOB_STATUS: status,
                TAG: "v0.911.0",
                T19_TESTED_VERSION: "0.911.0",
              }),
            );
            expect(r.status).toBe(0);
            expect(
              readFileSync(join(sb.temp, "t19-result", "result"), "utf8"),
            ).toBe(want);
            expect(
              readFileSync(join(sb.temp, "t19-result", "tag"), "utf8"),
            ).toBe("v0.911.0");
            expect(
              readFileSync(join(sb.temp, "t19-result", "sha"), "utf8"),
            ).toBe("a".repeat(40));
            expect(
              readFileSync(join(sb.temp, "t19-result", "version"), "utf8"),
            ).toBe("0.911.0");
          } finally {
            rmSync(sb.dir, { recursive: true, force: true });
          }
        }
      });

      it("the normal pair in one attempt: t19 gets the key, redline seals it and passes once t19's result is success", () => {
        withSandbox((sb) => {
          const w = runBash(
            String(t19Named("wait").run),
            sb.env({ FILES: "sealed version.txt targets.json" }),
            undefined,
            8000,
          );
          expect(w.status, w.stdout + w.stderr).toBe(0);
          const prior = run(sb, named("t19-prior"));
          expect(prior.r.status).toBe(0);
          expect(prior.output).toBe("");
          const key = run(sb, named("t19-key"), { FILES: "public-key" });
          expect(key.r.status, key.r.stdout + key.r.stderr).toBe(0);
          expect(sb.read("pnpm")).toContain("t19-seal");
          sb.putResult("success");
          const done = run(sb, named("t19-done"));
          expect(done.r.status, done.r.stdout).toBe(0);
          expect(done.r.stdout).toContain("the t19 job has ended: success");
          sb.noJobReads();
        });
      });

      it("t19 fails: the redline job fails too (after the revoke and cleanup, which are always); both then rerun in attempt 2 and the hand-off works", () => {
        withSandbox((sb) => {
          // Attempt 1: the redline job got its key to t19, which then failed.
          sb.put("redline-up-42-1");
          sb.put("t19-up-42-1");
          sb.putResult("failure", 1);
          const bad = run(sb, named("t19-done"), {
            GITHUB_RUN_ATTEMPT: "1",
          });
          expect(bad.r.status).toBe(1);
          expect(bad.r.stdout).toContain(
            "t19 failed: this job fails too, so a failed-jobs rerun runs both",
          );
          const revoke = named("Revoke this run's R26 credentials");
          expect(revoke.if).toContain("always()");
          expect(named("Remove the secret files").if).toBe("always()");
          expect(steps.indexOf(revoke)).toBeGreaterThan(
            steps.indexOf(named("t19-done")),
          );
          // Attempt 2 (both jobs rerun): presence, key, seal, result success.
          const w = runBash(
            String(t19Named("wait").run),
            sb.env({ FILES: "sealed version.txt targets.json" }),
            undefined,
            8000,
          );
          expect(w.status, w.stdout + w.stderr).toBe(0);
          const prior = run(sb, named("t19-prior"));
          expect(prior.output).toBe("");
          const key = run(sb, named("t19-key"), { FILES: "public-key" });
          expect(key.r.status, key.r.stdout + key.r.stderr).toBe(0);
          sb.putResult("success");
          const done = run(sb, named("t19-done"));
          expect(done.r.status, done.r.stdout).toBe(0);
          sb.noJobReads();
        });
      });

      it("the redline job alone in attempt 2 after a t19 pass in attempt 1: runs the suite alone, no hand-off, no failure", () => {
        withSandbox((sb) => {
          sb.putResult("success", 1);
          dropArtifact(sb, "t19-up-42-2");
          const prior = run(sb, named("t19-prior"), { PRESENCE_WAIT_S: "0" });
          expect(prior.r.status, prior.r.stdout + prior.r.stderr).toBe(0);
          expect(prior.r.stdout).toContain(
            "t19 passed in attempt 1 for v0.911.0 (0.911.0 @",
          );
          expect(prior.output).toContain("alone=true");
          // The hand-off steps and the closing failure all key off it.
          const alone = "steps.t19-prior.outputs.alone != 'true'";
          for (const st of [
            named("t19-key"),
            named("Tell the t19 job no key is coming"),
            named("marker-up"),
            steps.at(-1) ?? {},
          ])
            expect(String(st.if)).toContain(alone);
          // The wait for t19's result needs a hand-off that did not happen.
          expect(named("t19-done").if).toBe(
            "always() && steps.handoff-up.outcome == 'success'",
          );
          expect(named("t19-key").if).toContain(
            "steps.staged.outcome == 'success'",
          );
          sb.noJobReads();
        });
      });

      it("the redline job alone without an earlier t19 pass refuses fast; an earlier failure, no result or an unreadable one is no pass", () => {
        const earlier: [string, (sb: ReturnType<typeof sandbox>) => void][] = [
          ["none", () => {}],
          ["failure", (sb) => sb.putResult("failure", 1)],
          ["junk", (sb) => sb.putResult("successful", 1)],
          ["empty", (sb) => sb.putResult("", 1)],
          [
            "unreadable",
            (sb) => {
              sb.putResult("success", 1);
              writeFileSync(
                join(sb.state, "unreadable.t19-result-42-1"),
                "yes",
              );
            },
          ],
          [
            "mismatched tag",
            (sb) =>
              sb.putResult("success", 1, {
                tag: "v0.910.0",
                sha: "a".repeat(40),
                version: "0.911.0",
              }),
          ],
          [
            "missing tag",
            (sb) =>
              sb.putResult("success", 1, {
                sha: "a".repeat(40),
                version: "0.911.0",
              }),
          ],
          [
            "mismatched sha",
            (sb) =>
              sb.putResult("success", 1, {
                tag: "v0.911.0",
                sha: "b".repeat(40),
                version: "0.911.0",
              }),
          ],
          [
            "missing sha",
            (sb) =>
              sb.putResult("success", 1, {
                tag: "v0.911.0",
                version: "0.911.0",
              }),
          ],
          [
            "mismatched oa-s-redline-app version",
            (sb) =>
              sb.putResult("success", 1, {
                tag: "v0.911.0",
                sha: "a".repeat(40),
                version: "0.910.0",
              }),
          ],
          [
            "missing version",
            (sb) =>
              sb.putResult("success", 1, {
                tag: "v0.911.0",
                sha: "a".repeat(40),
              }),
          ],
        ];
        for (const [label, setup] of earlier)
          withSandbox((sb) => {
            dropArtifact(sb, "t19-up-42-2");
            setup(sb);
            const prior = run(sb, named("t19-prior"), { PRESENCE_WAIT_S: "0" });
            expect(prior.r.status, label).toBe(0);
            expect(prior.output, label).toContain("absent=true");
            expect(prior.output, label).not.toContain("alone=true");
            const key = run(sb, named("t19-key"), {
              T19_ABSENT: "true",
              FAIL_N: "999",
            });
            expect(key.r.status, label).toBe(1);
            expect(key.r.stdout, label).toContain("re-run all jobs");
            expect(sb.read("log"), label).not.toContain("run download");
            expect(sb.read("pnpm"), label).toBe("");
            sb.noJobReads();
          });
        // Even with a matching prior artifact, if this attempt's staged version
        // differs from TAG, cross-workspace carry-forward is refused.
        withSandbox((sb) => {
          dropArtifact(sb, "t19-up-42-2");
          sb.putResult("success", 1);
          const prior = run(sb, named("t19-prior"), {
            PRESENCE_WAIT_S: "0",
            TAG: "v0.912.0",
          });
          expect(prior.r.status).toBe(0);
          expect(prior.output).toContain("absent=true");
          expect(prior.output).not.toContain("alone=true");
        });
      });

      it("a t19 job whose presence shows late is waited for, and its result alone also counts as present", () => {
        withSandbox((sb) => {
          sb.appearAt("t19-up-42-2", 3);
          const r = run(sb, named("t19-prior"), { PRESENCE_WAIT_S: "600" });
          expect(r.r.status).toBe(0);
          expect(r.output).toBe("");
          expect(sb.read("calls.art.t19-up-42-2").trim()).toBe("3");
        });
        withSandbox((sb) => {
          dropArtifact(sb, "t19-up-42-2");
          sb.putResult("failure");
          const r = run(sb, named("t19-prior"), { PRESENCE_WAIT_S: "0" });
          expect(r.output).toBe("");
        });
      });

      it("an unreadable or missing result never makes the redline job green", () => {
        for (const [label, setup] of [
          [
            "failure",
            (sb: ReturnType<typeof sandbox>) => sb.putResult("failure"),
          ],
          [
            "junk",
            (sb: ReturnType<typeof sandbox>) => sb.putResult("success!?"),
          ],
          ["empty", (sb: ReturnType<typeof sandbox>) => sb.putResult("")],
          [
            "cancelled",
            (sb: ReturnType<typeof sandbox>) => sb.putResult("cancelled"),
          ],
          [
            "download fails",
            (sb: ReturnType<typeof sandbox>) => {
              sb.putResult("success");
              writeFileSync(
                join(sb.state, "unreadable.t19-result-42-2"),
                "yes",
              );
            },
          ],
          ["missing", () => {}],
        ] as const)
          withSandbox((sb) => {
            setup(sb);
            const r = run(sb, named("t19-done"), { WAIT_S: "0" });
            expect(r.r.status, label).toBe(1);
            expect(r.r.stdout, label).not.toContain("has ended: success");
          });
      });

      it("the wait for the result polls until it shows, and stops at the deadline counted from the run's start", () => {
        withSandbox((sb) => {
          sb.putResult("success");
          sb.appearAt("t19-result-42-2", 3);
          const r = run(sb, named("t19-done"));
          expect(r.r.status, r.r.stdout).toBe(0);
          expect(sb.read("calls.art.t19-result-42-2").trim()).toBe("3");
        });
        // A failed or empty run_started_at is the step's own start, never midnight.
        for (const mode of ["fail", "empty"])
          withSandbox((sb) => {
            sb.putResult("success");
            sb.appearAt("t19-result-42-2", 3);
            const r = run(sb, named("t19-done"), { RUN_STARTED_MODE: mode });
            expect(r.r.status, mode).toBe(0);
          });
        // A run that started long ago has none of the wait left.
        withSandbox((sb) => {
          const r = run(sb, named("t19-done"), {
            RUN_STARTED: "2000-01-01T00:00:00Z",
          });
          expect(r.r.status).toBe(1);
          expect(r.r.stdout).toContain("no t19 result at its wait limit");
          expect(sb.read("calls.art.t19-result-42-2").trim()).toBe("1");
        });
        // The cap from the run's start: a run 120 min old goes ahead at once.
        withSandbox((sb) => {
          const r = run(sb, named("t19-done"), {
            RUN_STARTED: new Date(Date.now() - 120 * 60_000).toISOString(),
          });
          expect(r.r.status).toBe(1);
          expect(r.r.stdout).toContain("no t19 result at its wait limit");
        });
      });

      it("a stale signal never counts: only names carrying the current attempt, and for alone mode only an earlier explicit success", () => {
        // Earlier attempt's presence and result, none for attempt 2.
        withSandbox((sb) => {
          dropArtifact(sb, "t19-up-42-2");
          dropArtifact(sb, "redline-up-42-2");
          sb.put("t19-up-42-1");
          sb.put("redline-up-42-1");
          sb.putResult("failure", 1);
          const prior = run(sb, named("t19-prior"), { PRESENCE_WAIT_S: "0" });
          expect(prior.output).toContain("absent=true");
          // t19 does not take attempt 1's redline presence as this attempt's.
          const w = runBash(
            String(t19Named("wait").run),
            sb.env({ FAIL_N: "999", PRESENCE_WAIT_S: "0" }),
            undefined,
            8000,
          );
          expect(w.status).toBe(1);
          expect(w.stdout).toContain("re-run all jobs");
          expect(sb.read("log")).not.toContain("run download");
        });
        // An earlier success result is not this attempt's result: the wait fails.
        withSandbox((sb) => {
          sb.putResult("success", 1);
          const r = run(sb, named("t19-done"), { WAIT_S: "0" });
          expect(r.r.status).toBe(1);
          expect(r.r.stdout).not.toContain("has ended: success");
          // And it does not end the key wait either.
          const k = run(sb, named("t19-key"), { FAIL_N: "999", WAIT_S: "0" });
          expect(k.r.stdout).toContain(
            "no public key from the t19 job within 0 s",
          );
        });
        // Every hand-off download names the current attempt only.
        withSandbox((sb) => {
          sb.putResult("success", 1);
          sb.put("t19-up-42-1");
          const w = runBash(
            String(t19Named("wait").run),
            sb.env({ FILES: "sealed version.txt targets.json" }),
            undefined,
            8000,
          );
          expect(w.status).toBe(0);
          const k = run(sb, named("t19-key"), { FILES: "public-key" });
          expect(k.r.status).toBe(0);
          const log = `${sb.read("log")}\n${sb.read("log.art")}`;
          expect(log).toMatch(/-n t19-handoff-42-2\b/);
          expect(log).toMatch(/-n t19-recipient-42-2\b/);
          expect(log).not.toMatch(/-n \S+-42-1\b/);
        });
        // Only an earlier attempt below the current one counts, never a later one.
        withSandbox((sb) => {
          dropArtifact(sb, "t19-up-42-2");
          sb.putResult("success", 3);
          const prior = run(sb, named("t19-prior"), { PRESENCE_WAIT_S: "0" });
          expect(prior.output).not.toContain("alone=true");
        });
      });

      it("a delayed signal inside the bound is accepted: the result and the public key", () => {
        withSandbox((sb) => {
          sb.putResult("success");
          sb.appearAt("t19-result-42-2", 2);
          const r = run(sb, named("t19-done"));
          expect(r.r.status, r.r.stdout).toBe(0);
        });
        withSandbox((sb) => {
          const k = run(sb, named("t19-key"), {
            FAIL_N: "3",
            FILES: "public-key",
            WAIT_S: "600",
          });
          expect(k.r.status, k.r.stdout + k.r.stderr).toBe(0);
          expect(sb.read("pnpm")).toContain("t19-seal");
        });
      });

      it("the redline job stops waiting for the public key once t19's result is up, and otherwise keeps waiting", () => {
        const downloads = (sb: ReturnType<typeof sandbox>) =>
          sb
            .read("log")
            .split("\n")
            .filter((l) => l.startsWith("run download")).length;
        // t19 ended with no key: ends early, with a note.
        withSandbox((sb) => {
          sb.putResult("failure");
          const early = run(sb, named("t19-key"), {
            FAIL_N: "999",
            WAIT_S: "600",
          });
          expect(early.r.status).toBe(1);
          expect(early.r.stdout).toContain(
            "ended without sending a public key",
          );
          expect(early.r.stdout).not.toContain("within");
          expect(sb.read("pnpm")).toBe("");
        });
        // The key lands in the same poll the job ends: it is taken, not dropped.
        withSandbox((sb) => {
          sb.putResult("failure");
          const late = run(sb, named("t19-key"), {
            FAIL_N: "1",
            FILES: "public-key",
          });
          expect(late.r.status, late.r.stdout + late.r.stderr).toBe(0);
          expect(sb.read("pnpm")).toContain("t19-seal");
        });
        // No result yet: keeps waiting until the deadline.
        withSandbox((sb) => {
          const wait = run(sb, named("t19-key"), {
            FAIL_N: "999",
            WAIT_S: "0",
          });
          expect(wait.r.stdout).toContain(
            "no public key from the t19 job within 0 s",
          );
        });
        // The result shows up on the third poll: stops there.
        withSandbox((sb) => {
          sb.putResult("failure");
          sb.appearAt("t19-result-42-2", 3);
          const polls = run(sb, named("t19-key"), {
            FAIL_N: "999",
            WAIT_S: "600",
          });
          expect(polls.r.stdout).toContain("ended without sending");
          expect(downloads(sb)).toBeGreaterThan(3);
        });
        // An unreadable result is not an end: keeps waiting, then times out.
        withSandbox((sb) => {
          sb.putResult("failure");
          writeFileSync(join(sb.state, "unreadable.t19-result-42-2"), "yes");
          const err = run(sb, named("t19-key"), { FAIL_N: "999", WAIT_S: "0" });
          expect(err.r.stdout).toContain(
            "no public key from the t19 job within 0 s",
          );
        });
        // The key arrives: unchanged.
        withSandbox((sb) => {
          const ok = run(sb, named("t19-key"), {
            FAIL_N: "1",
            FILES: "public-key",
          });
          expect(ok.r.status, ok.r.stdout + ok.r.stderr).toBe(0);
          expect(sb.read("pnpm")).toContain("t19-seal");
        });
      });
    });

    it("the redline job seals to the downloaded public key and copies the staged version; no public key fails the step", () => {
      const key = named("t19-key");
      const sb = sandbox();
      try {
        mkdirSync(join(sb.temp, "redline-staged"));
        writeFileSync(
          join(sb.temp, "redline-staged", "version.txt"),
          "0.97.0\n",
        );
        const ok = runBash(
          String(key.run),
          sb.env({
            FAIL_N: "1",
            FILES: "public-key",
            REDLINE_TARGETS: JSON.stringify({
              mode: "staging",
              secretsDir: "/s",
              a: {
                name: "rl-a",
                installId: "i1",
                app: "https://a",
                content: "https://ac",
                testDomain: "d",
                turnstileFile: "/t",
              },
              b: {
                name: "rl-b",
                installId: "i2",
                app: "https://b",
                turnstileFile: "/t",
              },
              prod: { inventoryUrl: "https://p" },
            }),
          }),
        );
        expect(ok.status, ok.stdout + ok.stderr).toBe(0);
        const out = join(sb.temp, "t19-handoff");
        expect(readdirSync(out).sort()).toEqual([
          "sealed",
          "targets.json",
          "version.txt",
        ]);
        // Install data only: no secretsDir, prod, content or Turnstile field.
        expect(
          JSON.parse(readFileSync(join(out, "targets.json"), "utf8")),
        ).toEqual({
          mode: "staging",
          a: {
            name: "rl-a",
            installId: "i1",
            app: "https://a",
            testDomain: "d",
          },
          b: { name: "rl-b", installId: "i2", app: "https://b" },
        });
        expect(readFileSync(join(out, "version.txt"), "utf8")).toBe("0.97.0\n");
        expect(sb.read("pnpm")).toContain(
          `--filter @oa/redline provisioning t19-seal ${join(sb.temp, "t19-recipient-pub", "public-key")} ${join(out, "sealed")}`,
        );
      } finally {
        rmSync(sb.dir, { recursive: true, force: true });
      }
      const sb2 = sandbox();
      try {
        const late = runBash(
          String(key.run),
          sb2.env({ FAIL_N: "999", WAIT_S: "0" }),
        );
        expect(late.status).toBe(1);
        expect(late.stdout).toContain(
          "no public key from the t19 job within 0 s",
        );
        expect(sb2.read("pnpm")).toBe("");
      } finally {
        rmSync(sb2.dir, { recursive: true, force: true });
      }
    });

    it("when no key is handed over, the redline job uploads a marker with the same name, so t19 never waits for one", () => {
      const [real, marker] = steps.filter((s) =>
        String(s.with?.name ?? "").startsWith("t19-handoff-"),
      );
      expect(real?.id).toBe("handoff-up");
      expect(real?.if).toBe("steps.t19-key.outcome == 'success'");
      expect(marker?.if).toBe(
        "always() && steps.handoff-up.outcome != 'success' && steps.t19-prior.outputs.alone != 'true'",
      );
      expect(real?.with.name).toBe(marker?.with.name);
      const mk = named("Tell the t19 job no key is coming");
      expect(mk.if).toBe(marker?.if);
      expect(steps.indexOf(mk)).toBe(steps.indexOf(marker ?? {}) - 1);
      const tmp = mkdtempSync(join(tmpdir(), "t19-marker-"));
      try {
        expect(runBash(String(mk.run), { RUNNER_TEMP: tmp }).status).toBe(0);
        expect(readdirSync(join(tmp, "t19-nohandoff"))).toEqual(["none"]);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("the revoke can't cut T19 off: it comes right after the wait for the t19 result, which only a result or the deadline ends", () => {
      const done = named("t19-done");
      const revoke = named("Revoke this run's R26 credentials");
      expect(steps.indexOf(done)).toBe(steps.indexOf(revoke) - 1);
      expect(done.if).toBe("always() && steps.handoff-up.outcome == 'success'");
      expect(revoke.if).toBe("always() && steps.mint.outcome == 'success'");
      expect(String(done.run)).toContain("t19-result-${GITHUB_RUN_ID}");
    });

    it("the nightly's caller grants what the called jobs need: actions read beside id-token", () => {
      const nightly = readFileSync(
        join(root, ".github/workflows/redline-nightly.yml"),
        "utf8",
      );
      const nw = parse(nightly) as Record<string, any>;
      expect(nw.jobs.redline.permissions).toEqual({
        contents: "read",
        "id-token": "write",
        actions: "read",
      });
      // A called job's permissions can't exceed its caller's.
      for (const j of [job, t19Job])
        for (const [k, v] of Object.entries(j.permissions as object))
          expect(nw.jobs.redline.permissions[k], k).toBe(v);
    });
  });

  it("installs without lifecycle scripts: every step of the job can reach the OIDC request token", () => {
    expect(
      steps.some(
        (s) => s.run === "pnpm install --frozen-lockfile --ignore-scripts",
      ),
    ).toBe(true);
    expect(steps.some((s) => s.run === "pnpm install --frozen-lockfile")).toBe(
      false,
    );
  });

  it("order (redline job): install, builds, secrets, targets, mint, bring-up, staged, seal, hand-off upload, prod mint, suite, scan, report upload, wait for t19, revoke, remove", () => {
    const at = (pred: (s: Record<string, any>) => boolean) =>
      steps.findIndex(pred);
    const order = [
      at((s) => s.run === "pnpm install --frozen-lockfile --ignore-scripts"),
      at((s) => s.id === "prep"),
      at((s) => JSON.stringify(s).includes("secrets.")),
      at((s) => s.name === "Set the targets"),
      at((s) => s.id === "mint"),
      at((s) => s.id === "bringup"),
      at((s) => s.id === "staged"),
      at((s) => s.id === "t19-key"),
      at((s) => s.id === "handoff-up"),
      at((s) => s.name === "Mint the prod inventory OIDC JWT"),
      at((s) => (s.run ?? "").includes("@oa/redline live")),
      at((s) => s.id === "scan-suite"),
      at((s) => s.with?.name === "redline-report"),
      at((s) => s.id === "t19-done"),
      at((s) => s.name === "Revoke this run's R26 credentials"),
      at((s) => s.name === "Remove the secret files"),
    ];
    expect(order.every((i) => i > -1)).toBe(true);
    expect(order).toEqual(order.slice().sort((x, y) => x - y));
    // Revoke and remove credentials even on failure, then check the hand-off.
    expect(steps.slice(-3).map((s) => s.name)).toEqual([
      "Revoke this run's R26 credentials",
      "Remove the secret files",
      "Fail when the t19 hand-off did not happen",
    ]);
    expect(steps.at(-3)?.if).toBe(
      "always() && steps.mint.outcome == 'success'",
    );
    expect(steps.at(-2)?.if).toBe("always()");
    expect(steps.at(-2)?.run).toBe(
      'rm -rf "$RUNNER_TEMP/redline-secrets" "$RUNNER_TEMP/redline-smoke" "$RUNNER_TEMP/redline-turnstile-token" "$RUNNER_TEMP/t19-handoff" "$RUNNER_TEMP/t19-nohandoff" "$RUNNER_TEMP/t19-recipient-pub"',
    );
    expect(
      steps.filter((s) => (s.run ?? "").includes("@oa/provision build")),
    ).toHaveLength(1);
  });

  it("order (t19 job): install, prep, targets, key pair, public key up, wait for the sealed key, open, T19, scan, report, remove", () => {
    const at = (pred: (s: Record<string, any>) => boolean) =>
      t19Steps.findIndex(pred);
    const order = [
      at((s) => s.run === "pnpm install --frozen-lockfile --ignore-scripts"),
      at((s) => s.id === "prep"),
      at((s) => s.name === "Make this run's recipient key"),
      at((s) => String(s.with?.name ?? "").startsWith("t19-recipient-")),
      at((s) => s.id === "wait"),
      at((s) => s.name === "Set the targets from the hand-off"),
      at((s) => s.id === "open"),
      at((s) => s.id === "t19"),
      at((s) => s.id === "scan"),
      at((s) => s.with?.name === "t19-report"),
      at((s) => s.name === "Remove the hook key and the private key"),
    ];
    expect(order.every((i) => i > -1)).toBe(true);
    expect(order).toEqual(order.slice().sort((x, y) => x - y));
    expect(t19Named("Make this run's recipient key").run).toBe(
      "pnpm --filter @oa/redline provisioning t19-recipient",
    );
    expect(t19Named("open").run).toBe(
      "pnpm --filter @oa/redline provisioning t19-open",
    );
    // The hook key and the private key are removed at the end, whatever happened.
    expect(t19Named("Remove the hook key and the private key").if).toBe(
      "always()",
    );
    expect(t19Named("Remove the hook key and the private key").run).toBe(
      'rm -rf "$RUNNER_TEMP/redline-secrets" "$RUNNER_TEMP/t19-recipient" "$RUNNER_TEMP/t19-sealed"',
    );
    // The playwright command is main's contract with the tag's config.
    expect(String(t19Named("t19").run)).toContain(
      "pnpm --filter @oa/dashboard exec playwright test -c playwright.staging.config.ts",
    );
  });

  /** A fake pnpm: logs its args, fails when they contain $FAIL. */
  function fakePnpm(dir: string) {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "pnpm"),
      '#!/usr/bin/env bash\necho "$*" >> "$CALLS"\ncase "$*" in *"$FAIL"*) exit 3;; esac\n',
      { mode: 0o755 },
    );
    return bin;
  }

  it("prep (redline job): the two builds only, Chromium is the t19 job's", () => {
    const prep = named("prep");
    expect(prep.if).toBeUndefined();
    expect(prep["continue-on-error"]).toBeUndefined();
    expect(String(prep.run)).not.toContain("playwright");
    const dir = mkdtempSync(join(tmpdir(), "rl-prep-"));
    try {
      const bin = fakePnpm(dir);
      const run = (fail: string) => {
        const calls = join(dir, `calls-${fail || "none"}`);
        const r = runBash(prep.run, {
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: dir,
          CALLS: calls,
          FAIL: fail || "no-such-arg",
        });
        return {
          status: r.status,
          calls: existsSync(calls)
            ? readFileSync(calls, "utf8").trim().split("\n")
            : [],
        };
      };
      expect(run("")).toEqual({
        status: 0,
        calls: ["--filter @oa/provision build", "--filter @oa/shared build"],
      });
      expect(run("provision").status).toBe(3);
      expect(run("shared").status).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prep (t19 job): Chromium installs beside the builds, and either failing fails the step", () => {
    const prep = t19Named("prep");
    expect(prep.if).toBeUndefined();
    expect(prep["continue-on-error"]).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), "rl-prep-"));
    try {
      const bin = fakePnpm(dir);
      const run = (fail: string) => {
        const calls = join(dir, `calls-${fail || "none"}`);
        const r = runBash(prep.run, {
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: dir,
          CALLS: calls,
          FAIL: fail || "no-such-arg",
          PW_DEPS_S: "5",
        });
        return {
          status: r.status,
          calls: existsSync(calls)
            ? readFileSync(calls, "utf8").trim().split("\n").sort()
            : [],
        };
      };
      const all = [
        "--filter @oa/dashboard exec playwright install chromium",
        "--filter @oa/dashboard exec playwright install-deps chromium",
        "--filter @oa/provision build",
        "--filter @oa/shared build",
      ];
      expect(run("")).toEqual({ status: 0, calls: all });
      // Chromium's download fails in the background: the step fails, and
      // no deps install is tried.
      const pw = run("install chromium");
      expect(pw.status).toBe(1);
      expect(pw.calls).toEqual([all[0], all[2], all[3]]);
      // Only the apt deps fail: best effort, the step passes (T19's own
      // launch is the browser check).
      expect(run("install-deps")).toEqual({ status: 0, calls: all });
      // A build fails: the step fails, and the install was still waited on.
      const b = run("provision");
      expect(b.status).toBe(1);
      expect(b.calls).toEqual(all.filter((c) => !c.includes("shared")));
      expect(run("shared").status).toBe(1);
      // The install's log is printed and removed, never left in RUNNER_TEMP.
      expect(existsSync(join(dir, "playwright-install.log"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the suite's report is scanned for every secret file before upload, and a hit stops the upload", () => {
    const scan = named("scan-suite");
    expect(scan.if).toBe("always()");
    // -f: the key is read from its file, never put in argv.
    expect(scan.run).toContain(
      'if grep -rqF -f "$f" "$r"; then echo "secret in report: ${f##*/}"; exit 1; fi',
    );
    expect(scan.run).not.toContain("$(cat");
    const up = steps.filter((s) => s.with?.name === "redline-report");
    expect(up).toHaveLength(1);
    expect(up[0]?.if).toBe("always() && steps.scan-suite.outcome == 'success'");
    expect(steps.indexOf(up[0] ?? {})).toBeGreaterThan(steps.indexOf(scan));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(up[0]?.with.path).toBe("${{ runner.temp }}/redline-report");
  });

  it("the t19 report is scanned for the hook key it holds, and a hit stops its upload; the key is deleted whatever happened", () => {
    const scan = t19Named("scan");
    expect(scan.if).toBe("always()");
    expect(scan.run).toContain(
      'if grep -rqF -f "$f" "${dirs[@]}"; then echo "secret in report: ${f##*/}"; exit 1; fi',
    );
    expect(scan.run).not.toContain("$(cat");
    const up = t19Steps.filter((s) => s.with?.name === "t19-report");
    expect(up).toHaveLength(1);
    expect(up[0]?.if).toBe(
      "always() && steps.scan.outcome == 'success' && steps.deep.outcome == 'success' && steps.trace.outcome == 'success' && steps.t19.outcome != 'skipped'",
    );
    expect(t19Steps.indexOf(up[0] ?? {})).toBeGreaterThan(
      t19Steps.indexOf(scan),
    );
    // #281: the scrub step exists, runs after T19 and before the scan, and
    // T19 keeps a trace on failure for it to scrub.
    const trace = t19Named("trace");
    expect(trace.if).toBe("always() && steps.t19.outcome != 'skipped'");
    expect(trace.run).toContain("t19-trace scrub");
    expect(t19Steps.indexOf(trace)).toBeGreaterThan(
      t19Steps.indexOf(t19Named("t19")),
    );
    expect(t19Steps.indexOf(trace)).toBeLessThan(t19Steps.indexOf(scan));
    expect(t19Named("t19").run).toContain("--trace retain-on-failure");
    // #294: the deep scan runs after the text scan, before the upload.
    const deep = t19Named("deep");
    expect(deep.run).toContain("t19-trace scan");
    expect(t19Steps.indexOf(deep)).toBeGreaterThan(t19Steps.indexOf(scan));
    expect(t19Steps.indexOf(deep)).toBeLessThan(t19Steps.indexOf(up[0] ?? {}));
    expect(up[0]?.with.path).toBe("apps/dashboard/playwright-report");
    const tmp = mkdtempSync(join(tmpdir(), "t19-scan-"));
    try {
      mkdirSync(join(tmp, "redline-secrets"));
      mkdirSync(join(tmp, "work", "apps", "dashboard", "playwright-report"), {
        recursive: true,
      });
      writeFileSync(
        join(tmp, "redline-secrets", "REDLINE_RL_A_HOOK_KEY"),
        "hk_s3cret_value",
      );
      const report = join(
        tmp,
        "work",
        "apps",
        "dashboard",
        "playwright-report",
        "index.html",
      );
      const run = () =>
        runBash(String(scan.run), { RUNNER_TEMP: tmp }, join(tmp, "work"));
      writeFileSync(report, "all clear");
      expect(run().status).toBe(0);
      writeFileSync(report, "a hk_s3cret_value b");
      const leak = run();
      expect(leak.status).toBe(1);
      expect(leak.stdout).toContain("secret in report: REDLINE_RL_A_HOOK_KEY");
      expect(leak.stdout).not.toContain("hk_s3cret_value");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("the suite scan fails on a leaked key or JWT and passes a clean report", () => {
    const scan = named("scan-suite");
    const tmp = mkdtempSync(join(tmpdir(), "rl-scan-"));
    try {
      mkdirSync(join(tmp, "redline-secrets"));
      mkdirSync(join(tmp, "redline-report"));
      writeFileSync(
        join(tmp, "redline-secrets", "REDLINE_RL_A_PAT"),
        "oa_pat_s3cret",
      );
      writeFileSync(
        join(tmp, "redline-secrets", "REDLINE_PROVISIONING_OIDC"),
        "eyJ.eyJ.sig",
      );
      const run = () => runBash(String(scan.run), { RUNNER_TEMP: tmp });
      writeFileSync(join(tmp, "redline-report", "r.txt"), "all clear");
      expect(run().status).toBe(0);
      writeFileSync(join(tmp, "redline-report", "r.txt"), "x oa_pat_s3cret y");
      const leak = run();
      expect(leak.status).toBe(1);
      expect(leak.stdout).toContain("secret in report: REDLINE_RL_A_PAT");
      expect(leak.stdout).not.toContain("oa_pat_s3cret");
      writeFileSync(join(tmp, "redline-report", "r.txt"), "jwt eyJ.eyJ.sig");
      expect(run().stdout).toContain(
        "secret in report: REDLINE_PROVISIONING_OIDC",
      );
      // A JWT a re-mint replaced lives on only in the minted list.
      writeFileSync(
        join(tmp, "redline-secrets", "REDLINE_MINTED_OIDC"),
        "eyJ.old.sig\neyJ.eyJ.sig\n",
      );
      writeFileSync(join(tmp, "redline-report", "r.txt"), "jwt eyJ.old.sig");
      const old = run();
      expect(old.status).toBe(1);
      expect(old.stdout).toContain("secret in report: REDLINE_MINTED_OIDC");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("the live suite prints each case as it runs and still writes the report", () => {
    const cfg = readFileSync(
      join(root, "tests/redline/vitest.live.config.ts"),
      "utf8",
    );
    expect(cfg).toContain('reporters: ["verbose", "./src/reporter.ts"],');
  });

  it("both targets send Cloudflare's dummy Turnstile token from a 0600 file outside the secrets dir", () => {
    const st = named("Set the targets");
    expect(st.run).toContain('t="$RUNNER_TEMP/redline-turnstile-token"');
    expect(st.run).toContain(`printf '%s' 'XXXX.DUMMY.TOKEN.XXXX' > "$t"`);
    expect(st.run).toMatch(/umask 077[\s\S]*printf '%s' 'XXXX/);
    expect(st.run).not.toContain("redline-secrets/redline-turnstile");
  });

  it("the OIDC audiences the probes mint match the API's and the inventories' configs", () => {
    const strip = (f: string) =>
      readFileSync(join(root, f), "utf8").replace(/^\s*\/\/.*$/gm, "");
    const oidc = readFileSync(join(root, "tests/redline/src/oidc.ts"), "utf8");
    const api = strip("apps/provisioning/wrangler.jsonc").match(
      /"OIDC_AUDIENCE":\s*"([^"]+)"/,
    )?.[1];
    expect(api).toBeTruthy();
    expect(oidc).toContain(`provisioning: "${api}"`);
    expect(oidc).toContain('stagingInventory: "https://oa-s-inventory"');
    expect(oidc).toContain('prodInventory: "https://oa-p-inventory"');
    expect(strip("apps/provisioning/wrangler.jsonc")).toContain(
      "redline-staging.yml@refs/heads/main",
    );
  });
});

// t19-dry-run.yml (#166): T19 with a public branch's specs, never gate evidence.
describe("t19-dry-run: a non-gate T19 run with a public branch's specs", () => {
  const dryText = readFileSync(
    join(root, ".github/workflows/t19-dry-run.yml"),
    "utf8",
  );
  // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
  const dry: any = parse(dryText);
  const swap = pick(t19Steps, "Use a public branch's T19 specs");
  const URL = "https://github.com/open-artifacts-ai/open-artifacts";

  it("the dry run is workflow_dispatch only; its run name never starts with redline-staging; it calls the callee with the nightly's permissions", () => {
    expect(Object.keys(dry.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(dry.on.workflow_dispatch.inputs).sort()).toEqual([
      "gate_only",
      "public_branch",
      "public_sha",
      "tag",
    ]);
    expect(dry["run-name"]).toBe(
      "t19-dry-run ${{ inputs.public_branch }} ${{ inputs.public_sha }}",
    );
    expect(String(dry["run-name"]).startsWith("redline-staging")).toBe(false);
    expect(dry.name).toBe("t19-dry-run");
    expect(dry.permissions).toEqual({});
    expect(Object.keys(dry.jobs)).toEqual(["idle", "redline"]);
    // The idle check: read-only, and the callee waits for it.
    expect(dry.jobs.idle.permissions).toEqual({ actions: "read" });
    const idle = String(dry.jobs.idle.steps[0].run);
    for (const wf of [
      "redline-staging.yml",
      "redline-nightly.yml",
      "t19-dry-run.yml",
    ])
      expect(idle).toContain(wf);
    expect(idle).toMatch(/exit 1/);
    const j = dry.jobs.redline;
    expect(j.needs).toBe("idle");
    expect(j.uses).toBe("./.github/workflows/redline-staging.yml");
    for (const job of [dry.jobs.idle, j])
      expect(job.if).toBe("github.ref == 'refs/heads/main'");
    // Only the staging secrets, never inherit.
    expect(j.secrets).toEqual({
      CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
      REDLINE_STG_PROVISIONER_TOKEN:
        "${{ secrets.REDLINE_STG_PROVISIONER_TOKEN }}",
    });
    for (const key of Object.keys(j.secrets))
      expect(w.on.workflow_call.secrets).toHaveProperty(key);
    // Every secret the callee names is declared, and nothing more.
    const named = [
      ...new Set(
        [
          ...readFileSync(
            join(root, ".github/workflows/redline-staging.yml"),
            "utf8",
          ).matchAll(/secrets\.([A-Z0-9_]+)/g),
        ].map((m) => m[1]),
      ),
    ].sort();
    expect(Object.keys(w.on.workflow_call.secrets).sort()).toEqual(named);
    // The job that runs a branch's specs gets no secret at all.
    expect(JSON.stringify(w.jobs.t19)).not.toContain("secrets.");
    expect(j.permissions).toEqual({
      contents: "read",
      "id-token": "write",
      actions: "read",
    });
    expect(j.with).toEqual({
      prod_inventory: false,
      tag: "${{ inputs.tag }}",
      t19_public_branch: "${{ inputs.public_branch }}",
      t19_public_sha: "${{ inputs.public_sha }}",
      fixture_practice: true,
      t19_full: "${{ !inputs.gate_only }}",
    });
    const nightly = parse(
      readFileSync(join(root, ".github/workflows/redline-nightly.yml"), "utf8"),
    );
    expect(nightly.jobs.redline.permissions).toEqual(j.permissions);
  });

  it("a gate run can't set the t19_public inputs: only workflow_call has them, defaulting to empty", () => {
    expect(Object.keys(w.on.workflow_dispatch.inputs)).toEqual(["tag"]);
    for (const k of ["t19_public_branch", "t19_public_sha"]) {
      expect(w.on.workflow_call.inputs[k]).toEqual({
        type: "string",
        required: false,
        default: "",
      });
    }
    // Nothing but the swap step reads them.
    const users = [...text.matchAll(/inputs\.t19_public_\w+/g)].length;
    const inStep = JSON.stringify(swap).match(/inputs\.t19_public_\w+/g) ?? [];
    expect(users).toBe(inStep.length);
  });

  it("the swap step sits in the t19 job only, after the overlay and before install, and runs only when an input is set", () => {
    const i = t19Steps.indexOf(swap);
    const overlay = t19Steps.findIndex((s) =>
      String(s.uses ?? "").endsWith("/overlay"),
    );
    const install = t19Steps.findIndex(
      (s) => s.run === "pnpm install --frozen-lockfile --ignore-scripts",
    );
    expect(overlay).toBeGreaterThan(-1);
    expect(i).toBeGreaterThan(overlay);
    expect(i).toBeLessThan(install);
    expect(steps.some((s) => s.name === swap.name)).toBe(false);
    expect(swap.if).toBe(
      "inputs.t19_public_sha != '' || inputs.t19_public_branch != ''",
    );
    expect(swap.env).toEqual({
      BRANCH: "${{ inputs.t19_public_branch }}",
      SHA: "${{ inputs.t19_public_sha }}",
    });
  });

  it("the swap step validates, compares ls-remote refs/heads with the sha, fetches that sha without credentials and touches only apps/dashboard/e2e/staging", () => {
    const r = String(swap.run);
    expect(r).toContain("^[0-9a-f]{40}$");
    expect(r).toContain("^[A-Za-z0-9._/-]{1,200}$");
    expect(r).toContain(`git ls-remote "$url" "refs/heads/$BRANCH"`);
    expect(r).toContain(`[ "$head" = "$SHA" ]`);
    expect(r).toContain(`url=${URL}\n`);
    expect(r).not.toMatch(
      /refs\/pull|GH_TOKEN|GITHUB_TOKEN|secrets|extraheader/,
    );
    // Removes and writes exactly one directory of the workspace.
    expect(r.match(/rm -rf (?!"\$src")\S+/g)).toEqual([
      "rm -rf apps/dashboard/e2e/staging",
    ]);
    expect(r).toContain(
      `git -C "$src" archive "$SHA" apps/dashboard/e2e/staging | tar -x -C .`,
    );
    // Prints the sha and the file list, nothing else from the run.
    expect(r).not.toMatch(
      /handoff|hand-off|HOOK|targets\.json|echo "\$\{?(SECRET|KEY)/i,
    );
  });

  it("the swap step swaps only the staging specs, for a branch head, and refuses anything else", () => {
    const tmp = mkdtempSync(join(tmpdir(), "t19swap-"));
    try {
      const git = (cwd: string, ...a: string[]) =>
        spawnSync("git", a, { cwd, encoding: "utf8" });
      const pub = join(tmp, "pub");
      mkdirSync(join(pub, "apps/dashboard/e2e/staging"), { recursive: true });
      writeFileSync(join(pub, "apps/dashboard/e2e/staging/new.spec.ts"), "new");
      writeFileSync(
        join(pub, "apps/dashboard/playwright.staging.config.ts"),
        "PUB",
      );
      git(pub, "init", "-q", "-b", "feat/x");
      git(pub, "-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
      git(
        pub,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-qm",
        "c",
      );
      const sha = git(pub, "rev-parse", "HEAD").stdout.trim();
      const run = String(swap.run).replace(`url=${URL}`, `url=${pub}`);
      const work = () => {
        const d = mkdtempSync(join(tmp, "ws-"));
        mkdirSync(join(d, "apps/dashboard/e2e/staging"), { recursive: true });
        writeFileSync(join(d, "apps/dashboard/e2e/staging/old.spec.ts"), "old");
        writeFileSync(
          join(d, "apps/dashboard/playwright.staging.config.ts"),
          "TAG",
        );
        return d;
      };
      const go = (d: string, branch: string, s: string) =>
        runBash(run, { BRANCH: branch, SHA: s, RUNNER_TEMP: tmp }, d);
      const d = work();
      const ok = go(d, "feat/x", sha);
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toContain(sha);
      expect(ok.stdout).toContain("apps/dashboard/e2e/staging/new.spec.ts");
      expect(
        existsSync(join(d, "apps/dashboard/e2e/staging/old.spec.ts")),
      ).toBe(false);
      expect(
        readFileSync(join(d, "apps/dashboard/e2e/staging/new.spec.ts"), "utf8"),
      ).toBe("new");
      expect(
        readFileSync(
          join(d, "apps/dashboard/playwright.staging.config.ts"),
          "utf8",
        ),
      ).toBe("TAG");
      // Refused, and the workspace is left as it was.
      for (const [b, s] of [
        ["feat/x", "a".repeat(40)],
        ["feat/x", sha.toUpperCase()],
        ["feat/x", sha.slice(0, 39)],
        ["feat/y", sha],
        ["feat/x;id", sha],
        ["", sha],
        ["refs/pull/1/head", sha],
      ]) {
        const w2 = work();
        const r = go(w2, b, s);
        expect(r.status, `${b} ${s}`).not.toBe(0);
        expect(
          existsSync(join(w2, "apps/dashboard/e2e/staging/old.spec.ts")),
        ).toBe(true);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// The gate tier (the user's "trim", 2026-11-18): a gate run runs only the specs
// tagged @gate; the nightly and the dry run run every spec; nothing selected is
// a failure.
describe("t19 gate tier", () => {
  const step = t19Named("t19");
  const nightlyText = readFileSync(
    join(root, ".github/workflows/redline-nightly.yml"),
    "utf8",
  );
  const nightly = parse(nightlyText);

  it("t19_full is a workflow_call boolean defaulting to false; a gate dispatch has no such input", () => {
    expect(w.on.workflow_call.inputs.t19_full).toEqual({
      type: "boolean",
      required: false,
      default: false,
    });
    expect(Object.keys(w.on.workflow_dispatch.inputs)).toEqual(["tag"]);
    expect(step.env.T19_FULL).toBe("${{ inputs.t19_full }}");
    expect(String(step.run)).not.toContain("${{");
  });

  it("the nightly and default branch run stay full and practice cannot count toward release", () => {
    expect(nightly.jobs.redline.with.t19_full).toBe(true);
    const dry = parse(
      readFileSync(join(root, ".github/workflows/t19-dry-run.yml"), "utf8"),
    );
    expect(dry.on.workflow_dispatch.inputs.gate_only).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(dry.jobs.redline.with.t19_full).toBe("${{ !inputs.gate_only }}");
    expect(dry.jobs.redline.with.fixture_practice).toBe(true);
    for (const [job, step] of [
      ["fixtures", "fixture"],
      ["finish-fixtures", "finish"],
    ] as const) {
      expect(pick(w.jobs[job].steps, step).env.PRACTICE).toContain(
        "inputs.fixture_practice",
      );
    }
    // The release workflow calls redline-staging.yml and the release gate reads
    // release.yml's runs only; neither names the nightly or t19_full.
    for (const f of [
      "scripts/ci/cloud-release.ts",
      "scripts/ci/release-gate.ts",
      ".github/workflows/release.yml",
    ]) {
      const src = readFileSync(join(root, f), "utf8");
      expect(src, f).not.toContain("redline-nightly");
      expect(src, f).not.toContain("t19_full");
    }
    // It reports through its own blocker issue and shares the callee's
    // `redline` concurrency group with a gate run, so they never overlap.
    expect(nightly.jobs.report).toBeDefined();
    expect(w.concurrency).toEqual({
      group:
        "${{ inputs.caller_only && format('redline-caller-{0}', github.run_id) || (inputs.fixture_action == 'prepare' || inputs.fixture_action == 'recovery') && (inputs.t19_full && 'fixture-nightly' || 'fixture-candidate') || 'redline' }}",
      "cancel-in-progress": false,
    });
  });

  it("keeps the secret handling: the scrub, the scan and the deep scan still run on every selection", () => {
    for (const id of ["trace", "scan", "deep"]) {
      expect(String(t19Named(id).if)).toContain("always()");
    }
    expect(t19Named("Remove the hook key and the private key").run).toContain(
      "redline-secrets",
    );
  });

  /** A fake pnpm: lists `list` tests for a selection and logs real runs. */
  function sandbox(
    counts: { all: number; gate: number; guard: number },
    // Which listing breaks with a real error (exit 2, not "No tests found").
    broken: "all" | "gate" | "" = "",
  ) {
    const dir = mkdtempSync(join(tmpdir(), "t19-sel-"));
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "t19-sealed"));
    writeFileSync(join(dir, "t19-sealed", "version.txt"), "0.97.0\n");
    // Mirror real Playwright --list output: { tag: "@gate" } is NOT printed in
    // --list lines; only --grep "@gate(\s|$)" filters to tagged tests.
    writeFileSync(
      join(dir, "bin", "pnpm"),
      `#!/usr/bin/env bash
case "$*" in
  *--list*)
    echo "LIST $*" >> "$LIST_CALLS"
    if [[ "$*" == *"--grep @gate(\\s|$)"* ]]; then n=${counts.gate}; g=${counts.guard}; kind=gate
    else n=${counts.all}; g=${counts.guard}; kind=all; fi
    if [ "$kind" = "${broken}" ]; then echo "Error: browserType.launch crashed"; exit 2; fi
    if [ "$n" -eq 0 ]; then echo "Error: No tests found"; exit 1; fi
    echo "Listing tests:"
    for ((i = 0; i < g; i++)); do
      echo "  [rl-a guard] › rl-a/guard.setup.ts:$((i+1)):1 › guard $i"
    done
    for ((i = 0; i < $((n - g)); i++)); do
      echo "  [rl-a] › rl-a/spec.spec.ts:$((i+1)):1 › case $i"
    done
    echo "Total: $n tests in 3 files"; exit 0;;
esac
echo "RUN $*" >> "$CALLS"
`,
      { mode: 0o755 },
    );
    const run = (env: Record<string, string>) => {
      const calls = join(dir, "calls");
      const listCalls = join(dir, "list-calls");
      writeFileSync(calls, "");
      writeFileSync(listCalls, "");
      const r = runBash(String(step.run), {
        RUNNER_TEMP: dir,
        CALLS: calls,
        LIST_CALLS: listCalls,
        T19_EXPECT_TIER: "team",
        PATH: `${join(dir, "bin")}:${process.env.PATH}`,
        ...env,
      });
      return {
        r,
        calls: readFileSync(calls, "utf8"),
        listCalls: readFileSync(listCalls, "utf8").split("\n").filter(Boolean),
      };
    };
    return { dir, run };
  }

  it("a gate run (T19_FULL unset or false) runs only the @gate set", () => {
    const sb = sandbox({ all: 24, gate: 9, guard: 2 });
    try {
      const envs: Record<string, string>[] = [
        {},
        { T19_FULL: "false" },
        { T19_FULL: "" },
      ];
      for (const env of envs) {
        const { r, calls, listCalls } = sb.run(env);
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(listCalls).toHaveLength(1);
        expect(r.stdout).toContain("T19 set: gate, 9 tests");
        expect(calls).toBe(
          "RUN --filter @oa/dashboard exec playwright test -c playwright.staging.config.ts --trace retain-on-failure --grep @gate(\\s|$) --workers=4\n",
        );
      }
    } finally {
      rmSync(sb.dir, { recursive: true, force: true });
    }
  });

  it("the nightly (T19_FULL=true) runs every spec, with no grep", () => {
    const sb = sandbox({ all: 24, gate: 9, guard: 2 });
    try {
      const { r, calls } = sb.run({ T19_FULL: "true" });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain("T19 set: all, 24 tests");
      expect(calls).toBe(
        "RUN --filter @oa/dashboard exec playwright test -c playwright.staging.config.ts --trace retain-on-failure\n",
      );
      expect(calls).not.toContain("--workers");
    } finally {
      rmSync(sb.dir, { recursive: true, force: true });
    }
  });

  it("a public version with no @gate tag falls back to every spec, never to none", () => {
    const sb = sandbox({ all: 21, gate: 0, guard: 0 });
    try {
      const { r, calls } = sb.run({});
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain("no spec is tagged @gate");
      expect(r.stdout).toContain("T19 set: all, 21 tests");
      expect(calls).not.toContain("--grep");
      expect(calls).not.toContain("--workers");
      expect(calls).toContain("--trace retain-on-failure");
    } finally {
      rmSync(sb.dir, { recursive: true, force: true });
    }
  });

  it("a selection that matches no test fails and runs nothing", () => {
    const none = sandbox({ all: 0, gate: 0, guard: 0 });
    try {
      for (const env of [{}, { T19_FULL: "true" }] as Record<
        string,
        string
      >[]) {
        const { r, calls } = none.run(env);
        expect(r.status, JSON.stringify(env)).toBe(1);
        expect(r.stdout).toContain("matched no test");
        expect(calls).toBe("");
      }
    } finally {
      rmSync(none.dir, { recursive: true, force: true });
    }
  });

  it('a list that fails is an error, never zero: no fallback, nothing runs; only "No tests found" counts as zero', () => {
    for (const broken of ["all", "gate"] as const) {
      const sb = sandbox({ all: 24, gate: 9, guard: 2 }, broken);
      try {
        for (const env of [{}, { T19_FULL: "true" }] as Record<
          string,
          string
        >[]) {
          const { r, calls } = sb.run(env);
          if (broken === "gate" && env.T19_FULL) {
            expect(r.status).toBe(0);
            continue;
          }
          if (broken === "all" && !env.T19_FULL) {
            expect(r.status).toBe(0);
            continue;
          }
          expect(r.status, `${broken} ${JSON.stringify(env)}`).toBe(1);
          expect(r.stdout).toContain("T19: could not list the tests");
          expect(r.stdout).not.toContain("running every spec");
          expect(calls).toBe("");
        }
      } finally {
        rmSync(sb.dir, { recursive: true, force: true });
      }
    }
  });

  it("the @gate pattern has a boundary: @gated and @gateway never match, @gate does", () => {
    const m = /GATE_RE='([^']+)'/.exec(String(step.run));
    expect(m).not.toBeNull();
    // Playwright greps "<project> › <file> › <title> @tag1 @tag2".
    const re = new RegExp(String(m?.[1]));
    expect(re.test("rl-a › a.spec.ts › does a thing @gate")).toBe(true);
    expect(re.test("rl-a › a.spec.ts › does a thing @gate @other")).toBe(true);
    expect(re.test("rl-a › a.spec.ts › does a thing @gated")).toBe(false);
    expect(re.test("rl-a › a.spec.ts › does a thing @gateway")).toBe(false);
  });

  it("a gate set without the rl-a guard fails and runs nothing", () => {
    const sb = sandbox({ all: 24, gate: 7, guard: 0 });
    try {
      const { r, calls } = sb.run({});
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("no case of the rl-a guard project");
      expect(calls).toBe("");
    } finally {
      rmSync(sb.dir, { recursive: true, force: true });
    }
  });
});
