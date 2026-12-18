// The nightly red-line run (#1137): the latest release's own suite, once per
// release, with no session watching. `plan` decides whether tonight runs;
// `report` keeps one `blocker` issue open while the last nightly is red.
// Usage: node --experimental-strip-types scripts/ci/redline-nightly.ts plan --repo owner/name
//        node --experimental-strip-types scripts/ci/redline-nightly.ts report --repo owner/name --tag vX.Y.Z --result success --run <url>
// `plan` prints `run=true|false` and `tag=vX.Y.Z`. Needs GH_TOKEN. An API error
// throws, and the workflow files that as a blocker: a nightly never fails quietly.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** Staging's fleet canary follows the deployed release, and /healthz is public. */
export const STAGING_HEALTHZ =
  "https://canary.open-artifacts-staging.app/healthz";
/** One per release tag: this release already had its nightly. */
export const ranArtifact = (tag: string) => `redline-nightly-${tag}`;
const TITLE = "Nightly red-line";
const WORKFLOWS = [
  "redline-staging.yml",
  "redline-nightly.yml",
  "release.yml",
] as const;
const BUSY = ["queued", "in_progress", "waiting", "requested", "pending"];

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (cmd: string, args: string[]) => ExecResult;
type Run = {
  id: number;
  status: string;
  conclusion: string | null;
  display_title: string;
  created_at?: string;
};

/** A nightly waits this long after any candidate run, so it never holds one. */
export const CANDIDATE_QUIET_MS = 3 * 60 * 60_000;
export type Plan = {
  run: boolean;
  tag: string;
  why: string;
  maintenance?: boolean;
};

function gh(exec: Exec, args: string[]): string {
  const r = exec("gh", args);
  if (r.code !== 0)
    throw new Error(
      `gh ${args.slice(0, 2).join(" ")}: ${r.stderr.trim() || `exit ${r.code}`}`,
    );
  return r.stdout;
}

const runsOf = (exec: Exec, repo: string, file: string): Run[] =>
  (
    JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${file}/runs?per_page=100`,
      ]),
    ) as { workflow_runs: Run[] }
  ).workflow_runs;

// Discovery names a release for preparation. Re-read it at selection to
// fence a newer release that arrived while fixtures were being checked.
export function latest(exec: Exec, repo: string): string {
  const { tag_name: tag } = JSON.parse(
    gh(exec, ["api", `repos/${repo}/releases/latest`]),
  );
  if (typeof tag !== "string" || !/^v\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(tag))
    throw new Error("the latest release isn't vX.Y.Z");
  return tag;
}
export async function plan(o: {
  exec: Exec;
  repo: string;
  ownRun: number;
  now: number;
  stagingVersion: () => Promise<string>;
  prepared?: {
    tag: string;
    status: string;
    maintenance: boolean;
    recovery: boolean;
  };
}): Promise<Plan> {
  const tag = latest(o.exec, o.repo);
  const skip = (why: string): Plan => ({ run: false, tag, why });

  if (o.prepared && o.prepared.tag !== tag) return skip("staging target moved");
  if (
    o.prepared &&
    !["observe", "ready"].includes(o.prepared.status) &&
    !o.prepared.maintenance
  )
    return skip("fixture state " + o.prepared.status);
  const [staging, nightly, release] = WORKFLOWS.map((f) =>
    runsOf(o.exec, o.repo, f),
  ) as [Run[], Run[], Run[]];
  const busy = [...staging, ...release, ...nightly].find(
    (r) => r.id !== o.ownRun && BUSY.includes(r.status),
  );
  if (busy) return skip(`run ${busy.id} is ${busy.status}`);
  const recent = [...staging, ...release].find(
    (r) => o.now - Date.parse(r.created_at ?? "") < CANDIDATE_QUIET_MS,
  );
  if (recent && !o.prepared?.recovery)
    return skip(`candidate run ${recent.id} started under 3 h ago`);

  // A candidate only exercises smoke and @gate. Only full nightly
  // admission consumes the nightly marker, whether the product passes or fails.
  if (o.prepared?.maintenance)
    return { ...skip("publish a prepared retirement"), maintenance: true };

  const ran = JSON.parse(
    gh(o.exec, [
      "api",
      `repos/${o.repo}/actions/artifacts?name=${ranArtifact(tag)}&per_page=1`,
    ]),
  ) as { total_count: number };
  if (ran.total_count > 0) return skip(`${tag} already had its nightly`);

  const version = await o.stagingVersion();
  if (`v${version}` !== tag) return skip(`staging runs ${version}, not ${tag}`);
  return { run: true, tag, why: `${tag} is new and on staging` };
}

export type Report =
  | { action: "none" }
  | { action: "closed"; issues: number[] }
  | { action: "refreshed"; issue: number }
  | { action: "opened" };

/** Red keeps one open issue, refreshed; green closes it. Never email: an issue only. */
export function report(o: {
  exec: Exec;
  repo: string;
  tag: string;
  result: string;
  run: string;
  provenRun?: string;
}): Report {
  type Issue = {
    number: number;
    title: string;
    state: string;
    pull_request?: unknown;
  };
  const pages = JSON.parse(
    gh(o.exec, [
      "api",
      `repos/${o.repo}/issues?state=all&labels=blocker&per_page=100`,
      "--paginate",
      "--slurp",
    ]),
  ) as Issue[][];
  const all = pages
    .flat()
    .filter((i) => !i.pull_request && i.title.startsWith(TITLE + " "));
  const open = all.filter((i) => i.state === "open");

  if (o.result === "success") {
    if (!o.provenRun || !/^\d{1,32}$/.test(o.provenRun))
      return { action: "none" };
    const proof = `https://github.com/${o.repo}/actions/runs/${o.provenRun}`;
    for (const i of open)
      gh(o.exec, [
        "issue",
        "close",
        String(i.number),
        "--repo",
        o.repo,
        "--comment",
        `Full nightly passed on ${o.tag} and fixture retirements are complete. ${proof}`,
      ]);
    return open.length
      ? { action: "closed", issues: open.map((i) => i.number) }
      : { action: "none" };
  }

  const waiting = o.result === "pending";
  const title = `${TITLE} ${waiting ? "pending" : "failed"}: ${o.tag || "no release picked"}`;
  const body = [
    `The nightly red-line run ended with \`${o.result}\`.`,
    "",
    `Run: ${o.run}`,
    "",
    waiting
      ? "Fixture coverage is incomplete after 20 minutes. The next readiness check will retry this tag once per repaired generation."
      : "Inspect the redline-report artifact for product failures. A failed product test stays red. Only a passing full nightly closes this issue.",
  ].join("\n");
  const existing = open[0] ?? all[0];
  if (existing) {
    if (existing.state === "closed")
      gh(o.exec, [
        "issue",
        "reopen",
        String(existing.number),
        "--repo",
        o.repo,
      ]);
    if (waiting && existing.state === "open" && existing.title === title)
      return { action: "none" };
    gh(o.exec, [
      "issue",
      "edit",
      String(existing.number),
      "--repo",
      o.repo,
      "--title",
      title,
      "--body",
      body,
    ]);
    return { action: "refreshed", issue: existing.number };
  }
  // The label is shared: create it if it's missing, never reset it.
  const labels = JSON.parse(
    gh(o.exec, [
      "label",
      "list",
      "--repo",
      o.repo,
      "--search",
      "blocker",
      "--json",
      "name",
    ]),
  ) as { name: string }[];
  if (!labels.some((l) => l.name === "blocker"))
    gh(o.exec, [
      "label",
      "create",
      "blocker",
      "--repo",
      o.repo,
      "--color",
      "B60205",
      "--description",
      "A release or deploy is stuck",
    ]);
  gh(o.exec, [
    "issue",
    "create",
    "--repo",
    o.repo,
    "--title",
    title,
    "--body",
    body,
    "--label",
    "blocker",
  ]);
  return { action: "opened" };
}

const realExec: Exec = (cmd, args) => {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
};

const flag = (argv: string[], name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? "" : (argv[i + 1] ?? "");
};

async function main(argv: string[]) {
  const [mode] = argv;
  const repo = flag(argv, "repo");
  if (mode === "target" && repo) {
    console.log("tag=" + latest(realExec, repo));
    return;
  }
  if ((mode !== "plan" && mode !== "report") || !repo)
    throw new Error(
      "usage: redline-nightly.ts <plan|report> --repo owner/name",
    );
  if (mode === "plan") {
    const p = await plan({
      exec: realExec,
      repo,
      ownRun: Number(process.env.GITHUB_RUN_ID),
      now: Date.now(),
      prepared: {
        tag: process.env.TAG ?? "",
        status: process.env.STATUS ?? "",
        maintenance: process.env.MAINTENANCE === "true",
        recovery: process.env.RECOVERY === "true",
      },
      stagingVersion: async () => {
        const r = await fetch(STAGING_HEALTHZ, {
          signal: AbortSignal.timeout(15_000),
        });
        if (!r.ok) throw new Error(`staging /healthz answered ${r.status}`);
        return String(((await r.json()) as { version?: unknown }).version);
      },
    });
    console.error(`redline-nightly: run=${p.run} ${p.why}`);
    console.log(`run=${p.run}\ntag=${p.tag}\nmaintenance=${!!p.maintenance}`);
    return;
  }
  const r = report({
    exec: realExec,
    repo,
    tag: flag(argv, "tag"),
    result: flag(argv, "result"),
    run: flag(argv, "run"),
    provenRun: process.env.PROVEN_RUN,
  });
  console.error(`redline-nightly: ${JSON.stringify(r)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  await main(process.argv.slice(2));
