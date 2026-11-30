// Self-contained release helpers for cloud-release-stage.yml and
// cloud-release-prod.yml (cloud #642). Zero runtime dependency on the legacy
// staging-release-chain.ts, prod-release-chain.ts, or chain-dispatch.ts
// scripts, and zero timers, sleeps, or polling loops.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** redline-staging.yml's run-name for one tag: `redline-staging ${{ inputs.tag }}`. */
export const TITLE_RE = /^redline-staging (v\d{1,6}\.\d{1,6}\.\d{1,6})$/;
export const TAG_RE = /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

export const FULL =
  "platform-db,auth-broker,directory-broker,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler";
export const FULL_BILLING =
  "platform-db,auth-broker,directory-broker,billing,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler";
export const ISSUE_TITLE = "Prod release chain";

const PRICE_RE = /^price_[A-Za-z0-9]{1,255}$/;
const STRIPE_PRICE_KEYS = [
  "stripe_price_solo_monthly",
  "stripe_price_solo_yearly",
  "stripe_price_team",
  "stripe_price_team_yearly",
  "stripe_price_business",
  "stripe_price_business_yearly",
] as const;

const RED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (cmd: string, args: string[]) => ExecResult;

function gh(exec: Exec, args: string[]): string {
  const r = exec("gh", args);
  if (r.code !== 0)
    throw new Error(
      `gh ${args.slice(0, 2).join(" ")}: ${r.stderr.trim() || `exit ${r.code}`}`,
    );
  return r.stdout;
}

export function oneLine(s: string, max = 300): string {
  return [...s]
    .map((c) => (c.charCodeAt(0) < 32 || c === "\x7f" ? " " : c))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Validates a tag from either redline-staging's display title or a manual dispatch tag input. */
export function resolveTag(o: { title?: string; tag?: string }): string {
  const title = o.title ?? "";
  const tag = o.tag ?? "";
  if (title && tag) throw new Error("pass either --title or --tag, not both");
  if (title) {
    const m = TITLE_RE.exec(title);
    if (!m?.[1])
      throw new Error(`unexpected redline-staging display title: ${title}`);
    return m[1];
  }
  if (tag) {
    if (!TAG_RE.test(tag)) throw new Error(`not a release tag: ${tag}`);
    return tag;
  }
  throw new Error("one of --title or --tag is required");
}

/** Returns FULL_BILLING when all 6 Stripe prices are configured in hosted JSON, else FULL. */
export function resolveTargets(hostedJson: string): string {
  const j = JSON.parse(hostedJson) as Record<string, unknown>;
  let filled = 0;
  for (const k of STRIPE_PRICE_KEYS) {
    const v = j[k];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" || !PRICE_RE.test(v))
      throw new Error(`hosted config: ${k} is not a Stripe price id`);
    filled++;
  }
  if (filled !== 0 && filled !== STRIPE_PRICE_KEYS.length)
    throw new Error("hosted config: the billing prices are only partly filled");
  return filled === STRIPE_PRICE_KEYS.length ? FULL_BILLING : FULL;
}

export type DispatchRedlineCheck = { go: true } | { go: false; why: string };

/**
 * Checks whether `tag` is still the latest published release and has no
 * existing workflow_dispatch redline-staging run on main in any state.
 */
export function dispatchRedlineCheck(o: {
  exec: Exec;
  repo: string;
  tag: string;
}): DispatchRedlineCheck {
  if (!TAG_RE.test(o.tag)) throw new Error(`not a release tag: ${o.tag}`);
  const latestRaw = gh(o.exec, [
    "api",
    "-X",
    "GET",
    "--jq",
    ".tag_name // empty",
    `repos/${o.repo}/releases/latest`,
  ]).trim();
  if (!TAG_RE.test(latestRaw))
    throw new Error(`unparsable latest release: ${latestRaw}`);
  if (latestRaw !== o.tag)
    return { go: false, why: `superseded by ${latestRaw}` };

  const runsRaw = JSON.parse(
    gh(o.exec, [
      "api",
      "-X",
      "GET",
      "--jq",
      "{workflow_runs: [.workflow_runs[]? | {id, display_title, status, conclusion}]}",
      `repos/${o.repo}/actions/workflows/redline-staging.yml/runs?branch=main&event=workflow_dispatch&per_page=100`,
    ]),
  ) as { workflow_runs?: { id?: number; display_title?: string }[] };
  if (!Array.isArray(runsRaw.workflow_runs))
    throw new Error("unparsable redline-staging.yml runs");

  const wantTitle = `redline-staging ${o.tag}`;
  if (runsRaw.workflow_runs.some((r) => (r.display_title ?? "") === wantTitle))
    return { go: false, why: `redline-staging already exists for ${o.tag}` };

  return { go: true };
}

type GateRun = {
  id: number;
  display_title?: string;
  status?: string;
  conclusion?: string | null;
  event?: string;
  head_branch?: string;
  head_sha?: string;
  created_at?: string;
  head_repository?: { full_name?: string };
};

/**
 * Whether the newest green dispatched redline-staging run for `tag` on main
 * has `headSha`. Throws if none exists or on API/input errors.
 */
export function fresh(o: {
  exec: Exec;
  repo: string;
  tag: string;
  headSha: string;
}): { run: number; go: boolean } {
  if (!TAG_RE.test(o.tag)) throw new Error(`not a release tag: ${o.tag}`);
  if (!SHA_RE.test(o.headSha)) throw new Error("the event has no head sha");
  const body = JSON.parse(
    gh(o.exec, [
      "api",
      "-X",
      "GET",
      "--jq",
      "{workflow_runs: [.workflow_runs[]? | {id, display_title, status, conclusion, event, head_branch, head_sha, created_at, head_repository: {full_name: .head_repository.full_name}}]}",
      `repos/${o.repo}/actions/workflows/redline-staging.yml/runs?branch=main&status=success&event=workflow_dispatch&per_page=30`,
    ]),
  ) as { workflow_runs?: GateRun[] };
  if (!Array.isArray(body.workflow_runs))
    throw new Error("unparsable redline-staging.yml runs");
  const title = `redline-staging ${o.tag}`;
  const newest = body.workflow_runs
    .filter(
      (r) =>
        r.status === "completed" &&
        r.conclusion === "success" &&
        r.head_branch === "main" &&
        r.event === "workflow_dispatch" &&
        (r.head_repository?.full_name ?? "") === o.repo &&
        (r.display_title ?? "") === title,
    )
    .sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""))
    .at(-1);
  if (!newest) throw new Error(`no green redline-staging run for ${o.tag}`);
  return { run: newest.id, go: newest.head_sha === o.headSha };
}

/** True iff `tag` is strictly greater than `current` by vMAJOR.MINOR.PATCH. */
export function isNewer(tag: string, current: string): boolean {
  if (!TAG_RE.test(tag)) throw new Error(`not a release tag: ${tag}`);
  if (!TAG_RE.test(current)) throw new Error(`not a release tag: ${current}`);
  const t = tag.slice(1).split(".").map(Number);
  const c = current.slice(1).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((t[i] ?? 0) !== (c[i] ?? 0)) return (t[i] ?? 0) > (c[i] ?? 0);
  }
  return false;
}

export type ReportResult =
  | { action: "none" }
  | { action: "closed"; issues: number[] }
  | { action: "commented"; issue: number }
  | { action: "opened" };

/**
 * Keeps the `"Prod release chain"` blocker issue in sync with
 * cloud-release-prod outcomes. Ignores `cancelled` and neutral skips.
 */
export function report(o: {
  exec: Exec;
  repo: string;
  tag: string;
  gateResult: string;
  deployResult: string;
  deployed: string;
  run: string;
}): ReportResult {
  if (o.gateResult === "cancelled" || o.deployResult === "cancelled")
    return { action: "none" };

  const gateRed = RED_CONCLUSIONS.has(o.gateResult);
  const deployRed = RED_CONCLUSIONS.has(o.deployResult);
  const isGreen = o.deployResult === "success" && o.deployed === "true";

  if (!gateRed && !deployRed && !isGreen) return { action: "none" };

  const open = (
    JSON.parse(
      gh(o.exec, [
        "issue",
        "list",
        "--repo",
        o.repo,
        "--label",
        "blocker",
        "--state",
        "open",
        "--json",
        "number,title",
        "--limit",
        "50",
      ]),
    ) as { number: number; title: string }[]
  ).filter(
    (i) => i.title === ISSUE_TITLE || i.title.startsWith(`${ISSUE_TITLE} `),
  );

  if (isGreen) {
    for (const i of open) {
      gh(o.exec, [
        "issue",
        "close",
        String(i.number),
        "--repo",
        o.repo,
        "--comment",
        `Green again: ${o.run} (${o.tag})`,
      ]);
    }
    return open.length
      ? { action: "closed", issues: open.map((i) => i.number) }
      : { action: "none" };
  }

  const tagLabel = TAG_RE.test(o.tag) ? o.tag : "no release tag";
  const failedJob = gateRed
    ? `prod-gate (${o.gateResult})`
    : `publish-and-deploy-prod (${o.deployResult})`;
  const existing = open[0];
  if (existing) {
    gh(o.exec, [
      "issue",
      "comment",
      String(existing.number),
      "--repo",
      o.repo,
      "--body",
      `Failed again for ${tagLabel} at ${failedJob}: ${o.run}`,
    ]);
    return { action: "commented", issue: existing.number };
  }

  gh(o.exec, [
    "issue",
    "create",
    "--repo",
    o.repo,
    "--title",
    ISSUE_TITLE,
    "--label",
    "blocker",
    "--body",
    `cloud-release-prod failed for ${tagLabel} at ${failedJob}.\n\nRun: ${o.run}\n\nForward only: inspect the run, resolve the cause, and let the next green prod release close this issue.`,
  ]);
  return { action: "opened" };
}

const MAX_BUFFER = 16 * 1024 * 1024;
const realExec: Exec = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: MAX_BUFFER });
  const code = r.status ?? 1;
  return {
    code,
    stdout: r.stdout ?? "",
    stderr:
      (r.stderr ?? "") +
      (r.status === null
        ? ` [${(r.error as NodeJS.ErrnoException | undefined)?.code ?? "killed"}: gh output over ${MAX_BUFFER} bytes or killed]`
        : ""),
  };
};

const flag = (argv: string[], name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? "" : (argv[i + 1] ?? "");
};

function main(argv: string[]) {
  const out = process.env.GITHUB_OUTPUT;
  const emit = (k: string, v: string) => {
    const line = `${k}=${oneLine(v)}\n`;
    process.stdout.write(line);
    if (out) appendFileSync(out, line);
  };
  const cmd = argv[0];

  if (cmd === "tag") {
    const tag = resolveTag({
      title: flag(argv, "title"),
      tag: flag(argv, "tag"),
    });
    emit("tag", tag);
    return;
  }

  if (cmd === "targets") {
    const file = flag(argv, "hosted-file");
    if (!file) throw new Error("--hosted-file is required");
    const targets = resolveTargets(readFileSync(file, "utf8"));
    emit("targets", targets);
    return;
  }

  if (cmd === "newer" || cmd === "require-newer") {
    const tag = flag(argv, "tag");
    const current = flag(argv, "current");
    const go = isNewer(tag, current);
    if (!go && cmd === "require-newer")
      throw new Error(`${tag} is not newer than prod's ${current}: refusing`);
    console.error(
      `cloud-release: ${tag} is ${go ? "" : "not "}newer than prod's ${current}`,
    );
    if (!go && cmd === "newer")
      console.log(
        `::notice title=Prod release skipped::prod already runs ${oneLine(current)}; ${oneLine(tag)} is not newer`,
      );
    if (cmd === "newer") emit("go", String(go));
    return;
  }

  const repo = flag(argv, "repo");
  if (!repo) throw new Error("--repo owner/name is required");

  if (cmd === "dispatch-redline-check") {
    const r = dispatchRedlineCheck({
      exec: realExec,
      repo,
      tag: flag(argv, "tag"),
    });
    emit("go", String(r.go));
    if (!r.go) {
      emit("why", r.why);
      console.log(`::notice title=Redline dispatch skipped::${oneLine(r.why)}`);
    }
    return;
  }

  if (cmd === "fresh") {
    const tag = flag(argv, "tag");
    const r = fresh({
      exec: realExec,
      repo,
      tag,
      headSha: flag(argv, "head-sha"),
    });
    console.error(
      r.go
        ? `cloud-release: run ${r.run} is the newest for the tag`
        : `cloud-release: a newer green run (${r.run}) for the tag exists: this event is stale`,
    );
    if (!r.go)
      console.log(
        `::notice title=Prod release skipped::a newer green redline-staging run (${r.run}) for ${oneLine(tag)} exists; this event is stale`,
      );
    emit("go", String(r.go));
    return;
  }

  if (cmd === "report") {
    const r = report({
      exec: realExec,
      repo,
      tag: flag(argv, "tag"),
      gateResult: flag(argv, "gate-result"),
      deployResult: flag(argv, "deploy-result"),
      deployed: flag(argv, "deployed"),
      run: flag(argv, "run"),
    });
    console.error(`cloud-release: ${JSON.stringify(r)}`);
    return;
  }

  throw new Error(
    "usage: cloud-release.ts <tag|targets|dispatch-redline-check|fresh|newer|require-newer|report> ...",
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`cloud-release: ${(e as Error).message}`);
    process.exit(1);
  }
}
