// Every PR in open-artifacts-cloud must follow Conventional Commits with one of
// the repo's allowed types (amannn/action-semantic-pull-request, pinned by SHA),
// and any PR changing shipped cloud code (apps/**, packages/**, excluding
// tests/docs) must be titled fix:, feat: or a breaking change (type!:).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  changedFiles,
  check,
  type Exec,
  isShipped,
  message,
  RELEASING,
  SHIPPED_TREES,
} from "./cloud-release-title.ts";
import { PR_ONLY_REQUIRED_CHECKS } from "./pin-bump.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCHEDULER = "apps/scheduler/src/fleet.ts";
const PROVISION = "packages/provision/src/index.ts";

describe("cloud-release-title check", () => {
  it("fails non-conventional and non-releasing titles on shipped cloud files", () => {
    const files = [
      SCHEDULER,
      "apps/scheduler/test/fleet.test.ts",
      "apps/platform-db/migrations/0001_init.sql",
      PROVISION,
    ];
    expect(check("Update scheduler fleet", files)).toEqual({
      ok: false,
      type: "",
      shipped: [
        SCHEDULER,
        "apps/platform-db/migrations/0001_init.sql",
        PROVISION,
      ],
    });
    for (const t of [
      "docs: update scheduler notes",
      "chore(scheduler): tweak fleet",
      "ci: touch worker",
      "test: scheduler",
      "refactor: simplify provision",
      "perf: faster billing",
      "Fix: uppercase type",
      "Feat!: uppercase breaking",
      "fix:no-space",
      "fix:   ",
    ]) {
      const v = check(t, [SCHEDULER]);
      expect(v.ok, t).toBe(false);
    }
  });

  it("passes lowercase fix:, feat: and breaking titles on shipped cloud files", () => {
    for (const t of [
      "fix(scheduler): handle timeout",
      "feat(billing): add webhook",
      "fix: patch dispatch",
      "chore!: drop legacy endpoint",
      "refactor(provision)!: breaking contract",
    ])
      expect(check(t, [SCHEDULER, PROVISION]), t).toEqual({ ok: true });
  });

  it("passes pin-bump PRs and non-shipped changes with chore:, ci:, docs:, test:", () => {
    expect(
      check("chore(pin): bump PUBLIC_PIN to v0.278.0", [
        "PUBLIC_PIN",
        "SYNCED_FROM",
        "pnpm-lock.yaml",
      ]),
    ).toEqual({ ok: true });
    expect(
      check("ci: enforce Conventional Commits PR titles", [
        ".github/workflows/cloud-pr-title.yml",
        "scripts/ci/cloud-release-title.ts",
        "scripts/equivalence.sh",
      ]),
    ).toEqual({ ok: true });
    expect(
      check("test(redline): add route probe", [
        "tests/redline/src/surfaces.ts",
        "apps/provisioning/e2e/signup.spec.ts",
        "apps/scheduler/test/fleet.test.ts",
        "apps/scheduler/vitest.fleet.config.ts",
        "apps/billing/wrangler.test.jsonc",
      ]),
    ).toEqual({ ok: true });
  });

  it("classifies shipped cloud paths under apps/** and packages/** and excludes test/doc-only paths", () => {
    for (const f of [
      "apps/admin/index.html",
      "apps/billing/wrangler.jsonc",
      "apps/dispatch/wrangler.jsonc",
      "apps/inventory/wrangler.jsonc",
      "apps/platform-db/migration-lock.json",
      "apps/provisioner/wrangler.jsonc",
      "apps/provisioning/wrangler.jsonc",
      "apps/scheduler/wrangler.jsonc",
      "packages/billing-core/package.json",
      "packages/gh-oidc/package.json",
      "packages/provision/package.json",
    ]) {
      expect(isShipped(f), f).toBe(true);
      expect(readFileSync(join(root, f), "utf8").length, f).toBeGreaterThan(0);
    }
    for (const f of [
      "apps/admin/e2e/login.spec.ts",
      "apps/admin/playwright.config.ts",
      "apps/billing/vitest.node.config.ts",
      "apps/billing/wrangler.test.jsonc",
      "apps/scheduler/vitest.fleet.config.ts",
      "apps/scheduler/test/fleet.test.ts",
      "packages/provision/test/a.test.ts",
      "packages/provision/README.md",
      "PUBLIC_PIN",
      "SYNCED_FROM",
      "pnpm-lock.yaml",
      "tests/redline/src/surfaces.ts",
      "scripts/ci/pin-bump.ts",
      "docs/ops/hosted.md",
    ])
      expect(isShipped(f), f).toBe(false);
    expect([...RELEASING].sort()).toEqual(["feat", "fix"]);
    expect(SHIPPED_TREES).toHaveLength(2);
  });

  it("names the files and fix in its error message", () => {
    const v = check("docs: x", [SCHEDULER]);
    if (v.ok) throw new Error("expected a failure");
    const m = message(v);
    expect(m).toContain("titled `docs:`");
    expect(m).toContain(SCHEDULER);
    expect(m).toContain("fix:");
  });

  it("lists changed files via gh api and fails closed on API error", () => {
    const calls: string[][] = [];
    const exec: Exec = (_c, args) => {
      calls.push(args);
      return { code: 0, stdout: `${SCHEDULER}\nold.ts\n`, stderr: "" };
    };
    expect(changedFiles(exec, "o/n", 9)).toEqual([SCHEDULER, "old.ts"]);
    expect(calls[0]).toContain("repos/o/n/pulls/9/files?per_page=100");
    expect(() =>
      changedFiles(
        () => ({ code: 1, stdout: "", stderr: "HTTP 502" }),
        "o/n",
        9,
      ),
    ).toThrow(/HTTP 502/);
  });
});

describe("cloud-pr-title.yml", () => {
  const raw = readFileSync(
    join(root, ".github/workflows/cloud-pr-title.yml"),
    "utf8",
  );
  const wf = parse(raw);
  const job = wf.jobs["pr-title"];

  it("runs on every PR (no path filter), re-runs on title edit, and reports on merge_group", () => {
    expect(wf.name).toBe("pr-title");
    expect(Object.keys(wf.on)).toEqual(["pull_request", "merge_group"]);
    expect(wf.on.pull_request.types).toEqual([
      "opened",
      "edited",
      "synchronize",
      "reopened",
    ]);
    expect(wf.on.pull_request.paths).toBeUndefined();
    expect(wf.on.pull_request.branches).toBeUndefined();
    expect(wf.on.merge_group).toEqual({ types: ["checks_requested"] });
    expect(wf.concurrency.group).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "pr-title-${{ github.event.pull_request.number || github.ref }}",
    );
    expect(wf.concurrency["cancel-in-progress"]).toBe(false);
  });

  it("checks Conventional Commits (SHA-pinned, 10 types) and shipped release titles on pull_request, and passes on merge_group", () => {
    expect(job.steps).toHaveLength(5);
    const prStep = job.steps[0];
    expect(prStep.if).toBe("github.event_name == 'pull_request'");
    expect(prStep.uses).toMatch(
      /^amannn\/action-semantic-pull-request@[0-9a-f]{40}$/,
    );
    expect(raw).toMatch(
      /uses:\s+amannn\/action-semantic-pull-request@[0-9a-f]{40}\s+#\s+v\d/,
    );
    const types = String(prStep.with?.types ?? "")
      .trim()
      .split(/\s+/);
    expect(types).toEqual([
      "feat",
      "fix",
      "docs",
      "chore",
      "ci",
      "test",
      "refactor",
      "perf",
      "build",
      "revert",
    ]);

    const checkout = job.steps[1];
    expect(checkout.if).toBe("github.event_name == 'pull_request'");
    expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(checkout.with).toEqual({
      "sparse-checkout": "scripts/ci",
      "persist-credentials": false,
    });

    const node = job.steps[2];
    expect(node.if).toBe("github.event_name == 'pull_request'");
    expect(node.uses).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/);

    const shipped = job.steps[3];
    expect(shipped.if).toBe("github.event_name == 'pull_request'");
    expect(shipped.run).toContain("scripts/ci/cloud-release-title.ts");
    expect(shipped.run).not.toContain("${{");
    expect(shipped.env.PR_TITLE).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ github.event.pull_request.title }}",
    );
    expect(shipped.env.GH_TOKEN).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ github.token }}",
    );

    const mgStep = job.steps[4];
    expect(mgStep.if).toBe("github.event_name == 'merge_group'");
    expect(mgStep.run).toBeTruthy();
  });

  it("reads only, uses github.token (no secrets), and registers its job name in pin-bump", () => {
    expect(wf.permissions).toEqual({});
    expect(job.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });
    expect(job.steps[0].env.GITHUB_TOKEN).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ github.token }}",
    );
    expect(raw).not.toMatch(/secrets\./);
    expect(PR_ONLY_REQUIRED_CHECKS).toEqual(Object.keys(wf.jobs));
  });
});
