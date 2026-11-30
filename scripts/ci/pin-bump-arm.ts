// Self-arm for a pin-only bump (cloud #264): the release bot's pin-bump PR is armed
// once it is provably nothing but a pin move and every required check on its current
// head is green. Anything else is left for a person.
// Usage: node --experimental-strip-types scripts/ci/pin-bump-arm.ts <plan|arm> --repo owner/name [--public owner/name]
// `plan` is read-only and prints `write=true|false` for $GITHUB_OUTPUT; `arm` re-decides
// on a fresh snapshot and enables auto-merge pinned to that head sha (a push in between
// makes GitHub refuse). Needs GH_TOKEN; `arm` runs with the release App's token.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { type Exec, type ExecResult, gh } from "./gh-retry.ts";
import {
  BRANCH_PREFIX,
  compareTags,
  newestRelease,
  PUBLIC_REPO,
  pinField,
  rewritePin,
} from "./pin-bump.ts";

export const BOT = "open-artifacts-release[bot]";
/** Files a pin-only bump may touch, each as a plain modification. */
export const PIN_FILES = ["PUBLIC_PIN", "SYNCED_FROM", "pnpm-lock.yaml"];
/** Required check names from GET /repos/{repo}/rules/branches/main; [] when unreadable (fails closed). */
export function requiredChecks(json: string): string[] {
  try {
    const rules = JSON.parse(json) as {
      type?: string;
      parameters?: { required_status_checks?: { context?: string }[] };
    }[];
    const names = rules
      .filter((r) => r.type === "required_status_checks")
      .flatMap((r) => r.parameters?.required_status_checks ?? [])
      .map((c) => String(c.context ?? ""))
      .filter(Boolean);
    return [...new Set(names)];
  } catch {
    return [];
  }
}
/** A bump branch: pin-bump/vX.Y.Z. */
export const BRANCH = /^pin-bump\/(v\d{1,6}\.\d{1,6}\.\d{1,6})$/;
const SHA = /^[0-9a-f]{40}$/;

export type PrFile = {
  filename: string;
  /** GitHub's status: added, removed, modified, renamed, copied, changed (mode), unchanged. */
  status: string;
  previous_filename?: string;
};
/** The committer GitHub records for a commit made through the API with an App token. */
export const WEB_FLOW = "web-flow";
/**
 * Pure: a commit the bot made and GitHub verified. The committer is the bot, or
 * web-flow (what GitHub records for an API-made App commit), but web-flow is
 * accepted only for a verified commit authored by exactly the bot.
 */
export const commitOk = (c: Commit) =>
  c.verified &&
  c.author === BOT &&
  (c.committer === BOT || c.committer === WEB_FLOW);
export type Commit = { author: string; committer: string; verified: boolean };
/** A root tree entry at the PR head. */
export type TreeEntry = { path: string; mode: string; type: string };
/** `app` is the slug of the app that ran the check; only github-actions counts. */
export type Check = {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  app?: string;
  headSha?: string;
  workflowId?: number | string;
};
/** A merge-queue (merge_group) CI run for one PR: when it was created and how it ended. */
export type QueueRun = {
  /** The run's page, https://github.com/<repo>/actions/runs/<id>; "" if unknown. */
  url?: string;
  createdAt: string;
  status: string;
  conclusion: string | null;
};
export type Input = {
  author: string;
  headRef: string;
  /** The head repo's full name; a fork never qualifies. */
  headRepo: string;
  repo: string;
  /** The PR's head sha now. */
  headOid: string;
  /** The sha the checks below were read for. */
  checksOid: string;
  files: PrFile[];
  /** PUBLIC_PIN and SYNCED_FROM at the head sha; PUBLIC_PIN on main. */
  pin: string;
  synced: string;
  mainPin: string;
  mainSynced: string;
  /** The commit the public repo's tag in PUBLIC_PIN points to, annotated tags peeled ("" if unresolved). */
  tagSha: string;
  /** The public repo has a published, non-prerelease release for that tag. */
  released: boolean;
  /** Root tree entries at the head sha. */
  tree: TreeEntry[];
  checks: Check[];
  /** Every commit on the PR, with the logins GitHub resolved for author and committer. */
  commits: Commit[];
  /** The required check names; none means unreadable, which fails closed. */
  required: string[];
  /** Auto-merge is enabled or the PR is queued. */
  armed: boolean;
  /** When the PR's head commit was made (ISO 8601); a queue run older than that is another head's. */
  headAt: string;
  /** The merge-queue CI runs for this PR, any head. */
  queueRuns: QueueRun[];
  /** Auto-merge was enabled (not queued), and by whom. */
  autoMergeBy?: string;
};
export type Decision = { arm: boolean; why: string };

const no = (why: string): Decision => ({ arm: false, why });
const field = (text: string, key: "tag" | "sha") => {
  try {
    return pinField(text, key);
  } catch {
    return "";
  }
};

/** Conclusions that hold a PR: the run itself failed. cancelled, skipped and neutral are no verdict. */
export const HOLDING = ["failure", "timed_out", "startup_failure"];
/** This many newest queue runs in a row, all cancelled, hold the PR (a cancel loop). */
export const CANCEL_LIMIT = 3;
export type QueueVerdict = {
  why: string;
  /** The run that decided, for the comment; absent for an unreadable date. */
  run?: QueueRun;
  /** Held by a run of cancelled queue runs, not by a failure. */
  cancels?: boolean;
};

/**
 * Pure: whether a PR's merge-queue history after its head commit holds it, or
 * undefined. Pin bumps run the whole suite only in the merge queue, so a failure
 * there drops the PR from the queue with every required check still green on the PR
 * head; arming it again would loop on the same head. Looking at the runs made after
 * the head commit, newest first: a newest run still going lets the PR through (a PR
 * in the queue reads armed first). Otherwise the newest run that ended failure,
 * timed_out or startup_failure holds it, unless a success is newer. cancelled,
 * skipped and neutral give no verdict: GitHub cancels a queued PR's run when a PR
 * ahead fails or the group is rebuilt, which is not this PR's fault. The one
 * exception is a loop: the newest CANCEL_LIMIT runs all cancelled also hold it. An
 * unreadable date fails closed.
 */
export function queueVerdict(
  headAt: string,
  runs: QueueRun[],
): QueueVerdict | undefined {
  const t = Date.parse(headAt);
  if (Number.isNaN(t)) return { why: "the head commit's date is unreadable" };
  const after: { r: QueueRun; at: number }[] = [];
  for (const r of runs) {
    const at = Date.parse(r.createdAt);
    if (Number.isNaN(at))
      return { why: "a merge queue run has no readable date" };
    if (at >= t) after.push({ r, at });
  }
  const newest = after.sort((a, b) => b.at - a.at).map((x) => x.r);
  const first = newest[0];
  if (!first || first.status !== "completed") return undefined;
  const top = newest.slice(0, CANCEL_LIMIT);
  if (
    top.length === CANCEL_LIMIT &&
    top.every((r) => r.status === "completed" && r.conclusion === "cancelled")
  )
    return {
      why: `its last ${CANCEL_LIMIT} merge queue runs on this head were all cancelled; a new commit or a person must act`,
      run: first,
      cancels: true,
    };
  const decisive = newest.find(
    (r) =>
      r.status === "completed" &&
      (r.conclusion === "success" || HOLDING.includes(r.conclusion ?? "")),
  );
  if (!decisive || decisive.conclusion === "success") return undefined;
  return {
    why: `its merge queue run on this head ended ${decisive.conclusion}; a new commit or a person must act`,
    run: decisive,
  };
}
/** Pure: the reason a queue run holds the PR, or undefined. */
export const queueFailure = (headAt: string, runs: QueueRun[]) =>
  queueVerdict(headAt, runs)?.why;

/** The hidden marker of the one comment per head sha that says a queue run failed. */
export const queueMarker = (head: string) =>
  `<!-- pin-bump-arm: merge queue failed head=${head} -->`;
/** Pure: the PR comment for a failed queue run. Only a github.com run page is linked. */
export function queueNotice(i: Input, repo: string): string {
  const v = queueVerdict(i.headAt, i.queueRuns);
  const run = v?.run;
  const url =
    run?.url && run.url.startsWith(`https://github.com/${repo}/actions/runs/`)
      ? run.url
      : "";
  const what = v?.cancels
    ? `was cancelled ${CANCEL_LIMIT} times in a row (GitHub cancels a run when a PR ahead fails or the group is rebuilt, so a loop of them needs a person)`
    : `ended ${run?.conclusion ?? "unknown"}`;
  return [
    queueMarker(i.headOid),
    `The merge queue run for this pin bump (head ${i.headOid.slice(0, 12)}) ${what}${url ? `: ${url}` : "."}`,
    "",
    "The checks on this PR were skipped on purpose (the suite runs once, in the merge queue), so it still looks green. The dequeue workflow retries this head once. A second failed ejection opens a blocker issue with the failing job.",
  ].join("\n");
}

/** Pure: should this PR be armed? Every rule must hold; the first that fails is the reason. */
export function decide(i: Input): Decision {
  if (i.author !== BOT) return no(`author is ${i.author}, not ${BOT}`);
  const m = BRANCH.exec(i.headRef);
  if (!m) return no(`branch ${i.headRef} is not ${BRANCH_PREFIX}vX.Y.Z`);
  if (i.headRepo !== i.repo)
    return no(`head is in ${i.headRepo}, not ${i.repo}`);
  if (i.armed) return no("already armed or queued");
  const failed = queueFailure(i.headAt, i.queueRuns);
  if (failed) return no(failed);

  if (i.commits.length === 0) return no("the PR has no commits to check");
  const human = i.commits.find((c) => !commitOk(c));
  if (human)
    return no(
      `not pin-only: a commit is by ${human.author || "unknown"}, committed by ${human.committer || "unknown"}${human.verified ? "" : ", unverified"}`,
    );
  if (i.required.length === 0)
    return no("the required checks could not be read");

  const names = i.files.map((f) => f.filename);
  const bad = i.files.filter(
    (f) =>
      f.status !== "modified" ||
      f.previous_filename !== undefined ||
      !PIN_FILES.includes(f.filename),
  );
  if (i.files.length === 0) return no("the PR changes no files");
  if (bad.length > 0)
    return no(
      `not pin-only: ${bad.map((f) => `${f.filename} (${f.status})`).join(", ")}`,
    );
  if (new Set(names).size !== names.length) return no("a file is listed twice");
  for (const f of ["PUBLIC_PIN", "SYNCED_FROM"])
    if (!names.includes(f)) return no(`${f} is not changed`);
  for (const f of names) {
    const e = i.tree.find((t) => t.path === f);
    if (!e || e.mode !== "100644" || e.type !== "blob")
      return no(`${f} is not a regular file (mode ${e?.mode ?? "missing"})`);
  }

  const tag = field(i.pin, "tag");
  const sha = field(i.pin, "sha");
  if (!/^v\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(tag) || !SHA.test(sha))
    return no("PUBLIC_PIN has no valid tag= and sha=");
  if (tag !== m[1])
    return no(`PUBLIC_PIN tag ${tag} is not the branch's ${m[1]}`);
  if (!SHA.test(i.tagSha) || i.tagSha !== sha)
    return no(
      `PUBLIC_PIN sha ${sha} is not what ${tag} points to (${i.tagSha || "unresolved"})`,
    );
  if (field(i.synced, "tag") !== tag || field(i.synced, "sha") !== sha)
    return no("SYNCED_FROM does not name the same tag and sha");
  const current = field(i.mainPin, "tag");
  if (!current) return no("main's PUBLIC_PIN has no tag=");
  if (compareTags(tag, current) <= 0)
    return no(`${tag} is not newer than main's ${current}`);
  if (!i.released)
    return no(`${tag} has no published, non-prerelease public release`);
  // Byte for byte what the pin-bump job writes: main's file with only tag= and sha= moved.
  for (const [name, head, main] of [
    ["PUBLIC_PIN", i.pin, i.mainPin],
    ["SYNCED_FROM", i.synced, i.mainSynced],
  ] as const) {
    let want: string;
    try {
      want = rewritePin(main, tag, sha);
    } catch {
      return no(`main's ${name} cannot be rewritten`);
    }
    if (head !== want)
      return no(`${name} is not main's content with only tag and sha moved`);
  }

  if (!SHA.test(i.headOid) || i.checksOid !== i.headOid)
    return no("the checks are not for the PR's current head");
  for (const name of i.required) {
    const runs = i.checks.filter(
      (c) =>
        c.name === name &&
        c.app === "github-actions" &&
        (c.headSha === undefined || c.headSha === i.headOid),
    );
    if (runs.length === 0)
      return no(`required check ${name} has not run on this head`);
    if (runs.some((c) => c.status !== "completed"))
      return no(`required check ${name} is not green`);
    // check-runs?filter=latest only deduplicates within a check suite; an edit
    // or rerun creates a second suite on the same SHA. Group runs by workflowId
    // so a passing run only supersedes a non-success run from the same workflow,
    // requiring finite check-run ids and an exact headSha match on the winning
    // run (failing closed whenever workflowId, id, or headSha is unavailable).
    if (runs.some((c) => c.conclusion !== "success")) {
      const byWorkflow = new Map<string, Check[]>();
      for (const [idx, c] of runs.entries()) {
        const wf =
          (typeof c.workflowId === "number" && Number.isFinite(c.workflowId)) ||
          (typeof c.workflowId === "string" && c.workflowId.length > 0)
            ? `wf:${c.workflowId}`
            : `unknown:${idx}`;
        const group = byWorkflow.get(wf) ?? [];
        group.push(c);
        byWorkflow.set(wf, group);
      }
      for (const group of byWorkflow.values()) {
        if (!group.some((c) => c.conclusion !== "success")) continue;
        if (
          !group.every((c) => typeof c.id === "number" && Number.isFinite(c.id))
        )
          return no(`required check ${name} is not green`);
        const maxId = group.reduce(
          (m, c) => Math.max(m, c.id as number),
          Number.NEGATIVE_INFINITY,
        );
        if (
          group.some(
            (c) =>
              c.id === maxId &&
              (c.conclusion !== "success" || c.headSha !== i.headOid),
          )
        )
          return no(`required check ${name} is not green`);
      }
    }
  }
  return {
    arm: true,
    why: `pin-only ${tag}, ${i.required.length} required checks green on ${i.headOid}`,
  };
}

/** Workflows that must be idle before a bump is armed (#309, #642). */
export const GATE_WORKFLOWS = [
  "hosted-publish.yml",
  "staging-release-chain.yml",
  "deploy-hosted-platform.yml",
  "redline-staging.yml",
  "prod-release-chain.yml",
  "cloud-release-stage.yml",
  "cloud-release-prod.yml",
];
export const PROD_DEPLOY_WORKFLOW = "deploy-hosted-platform.yml";
export const PROD_TITLE = "deploy-hosted-platform prod ";
export const CLOUD_PROD_WORKFLOW = "cloud-release-prod.yml";
export const CLOUD_PROD_TITLE = "cloud-release-prod redline-staging ";
/** Pages of 100 successful dispatched deploy runs to look through for the pin's prod deploy. */
export const DEPLOY_PAGES = 5;
export const GATE_WORKFLOW = "redline-staging.yml";
/** The newest completed gate runs to look through for main's pin. */
export const GATE_RUNS = 20;
type GateRun = { t: string; c: string | null; a: number };
/**
 * Pure: main's pin `tag` was rejected by the gate. The newest completed run titled
 * `redline-staging <tag>` (the API lists newest first) failed on attempt 2 or later:
 * redline-retry has already rerun it once, so nothing will deploy it. A first-attempt
 * failure is not a rejection: the retry may still pass.
 */
export function gateRejected(runs: GateRun[], tag: string): boolean {
  const run = runs.find((r) => r.t === `redline-staging ${tag}`);
  return run !== undefined && run.c === "failure" && run.a >= 2;
}
/**
 * A full prod deploy of `tag`: the chain's run (prod-release-chain dispatches the
 * full target list, verify_only false, and puts its id in the run-name):
 * `deploy-hosted-platform prod vX.Y.Z [c<digits>-<n>]`. A title without the chain id
 * (a manual or partial run) never counts, and the tag must match whole: v0.18.0 is
 * not v0.18.0x, and a prefix of a longer tag never matches.
 */
export function isChainProdDeploy(title: string, tag: string): boolean {
  const head = `${PROD_TITLE}${tag} [`;
  return (
    title.startsWith(head) && /^c\d+-\d+\]$/.test(title.slice(head.length))
  );
}
/**
 * A full prod deploy of `tag` via cloud-release-prod.yml (#642): its run-name
 * on a green redline-staging workflow_run is `cloud-release-prod redline-staging vX.Y.Z`.
 */
export function isCloudProdDeploy(title: string, tag: string): boolean {
  return title === `${CLOUD_PROD_TITLE}${tag}`;
}
export type Gate = {
  /** Gate workflows with a queued or in_progress run. */
  busy: string[];
  /** A successful full prod deploy (the chain's run) exists for main's current pin tag. */
  prodDeployed: boolean;
  /** main's current PUBLIC_PIN tag. */
  mainTag: string;
  /**
   * main's pin was rejected: its latest redline-staging run failed on a rerun (the
   * retry is spent), so it never reaches prod and must not hold the next bump (#448).
   */
  rejected?: boolean;
};
/** Pure: why a qualifying bump must wait (candidate open), or undefined. */
export function gateRefusal(g: Gate): string | undefined {
  if (g.busy.length > 0)
    return `candidate open: ${g.busy.join(", ")} queued or in progress`;
  if (!g.prodDeployed && !g.rejected)
    return `candidate open: main's pin ${g.mainTag} has no successful prod deploy yet`;
  return undefined;
}

export type { Exec, ExecResult };

const raw = (exec: Exec, repo: string, path: string, ref: string) =>
  gh(exec, [
    "api",
    "-H",
    "Accept: application/vnd.github.raw",
    `repos/${repo}/contents/${path}?ref=${ref}`,
  ]);

/** The commit a public tag points to: git/ref/tags, peeling annotated tags. "" if unresolved. */
export function peelTag(exec: Exec, publicRepo: string, tag: string): string {
  let obj = JSON.parse(
    gh(exec, ["api", `repos/${publicRepo}/git/ref/tags/${tag}`]),
  ).object as {
    type: string;
    sha: string;
  };
  for (let n = 0; obj.type === "tag" && n < 5; n++)
    obj = JSON.parse(
      gh(exec, ["api", `repos/${publicRepo}/git/tags/${obj.sha}`]),
    ).object;
  return obj.type === "commit" ? obj.sha : "";
}

type Listed = {
  number: number;
  user: { login: string };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
};
type View = { oid: string; armed: boolean; autoMergeBy?: string };

/** Open PRs from the bot on a bump branch. Throws on an API error. */
function listBumpPrs(exec: Exec, repo: string): Listed[] {
  return (
    JSON.parse(
      gh(exec, [
        "api",
        "--paginate",
        "--slurp",
        `repos/${repo}/pulls?state=open&base=main&per_page=100`,
      ]),
    ).flat() as Listed[]
  ).filter((p) => p.user.login === BOT && p.head.ref.startsWith(BRANCH_PREFIX));
}

const VIEW_QUERY = `query($owner: String!, $name: String!, $n: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $n) {
      headRefOid
      isInMergeQueue
      autoMergeRequest { enabledBy { __typename login } }
    }
  }
}`;

/**
 * Pure: the PR state from the GraphQL answer. Throws on anything unexpected, so the
 * caller fails closed. GraphQL names a bot without "[bot]", so a Bot actor's login
 * gets it back and compares equal to BOT.
 */
export function parseView(json: string): View {
  const pr = JSON.parse(json)?.data?.repository?.pullRequest;
  if (!pr || !SHA.test(String(pr.headRefOid ?? "")))
    throw new Error("unreadable pull request state");
  const queued = pr.isInMergeQueue === true;
  const auto = pr.autoMergeRequest;
  const by = auto?.enabledBy;
  const login = String(by?.login ?? "");
  return {
    oid: pr.headRefOid,
    armed: queued || Boolean(auto),
    autoMergeBy:
      auto && !queued
        ? by?.__typename === "Bot" && !login.endsWith("[bot]")
          ? `${login}[bot]`
          : login
        : undefined,
  };
}

// `gh pr view --json` lacks some fields on older gh (isInMergeQueue), so the
// state is read through GraphQL, which the runner's gh always has.
function readView(exec: Exec, repo: string, n: number): View {
  const [owner, name] = repo.split("/");
  return parseView(
    gh(exec, [
      "api",
      "graphql",
      "-f",
      `query=${VIEW_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `n=${n}`,
    ]),
  );
}

function readCommits(exec: Exec, repo: string, n: number): Commit[] {
  return (
    JSON.parse(
      gh(exec, [
        "api",
        "--paginate",
        "--slurp",
        `repos/${repo}/pulls/${n}/commits?per_page=100`,
      ]),
    ).flat() as {
      author: { login: string } | null;
      committer: { login: string } | null;
      commit?: { verification?: { verified?: boolean } };
    }[]
  ).map((c) => ({
    author: c.author?.login ?? "",
    committer: c.committer?.login ?? "",
    verified: c.commit?.verification?.verified === true,
  }));
}
const botOnly = (cs: Commit[]) => cs.length > 0 && cs.every(commitOk);

/** Everything else decide needs. Throws on any API error (the caller treats that as "does not qualify"). */
function gather(
  exec: Exec,
  repo: string,
  publicRepo: string,
  p: Listed,
  view: View,
  commits: Commit[],
): Input {
  const oid = p.head.sha;
  const files = JSON.parse(
    gh(exec, [
      "api",
      "--paginate",
      "--slurp",
      `repos/${repo}/pulls/${p.number}/files?per_page=100`,
    ]),
  ).flat() as PrFile[];
  // A bump with more than 3 files is not pin-only; its contents are not read.
  const pinOnly = files.length <= PIN_FILES.length;
  const text = (f: string, ref: string) =>
    pinOnly ? raw(exec, repo, f, ref) : "";
  const pin = text("PUBLIC_PIN", oid);
  const synced = text("SYNCED_FROM", oid);
  const tag = field(pin, "tag");
  let tagSha = "";
  let released = false;
  if (/^v\d+\.\d+\.\d+$/.test(tag)) {
    tagSha = peelTag(exec, publicRepo, tag);
    const rel = JSON.parse(
      gh(exec, ["api", `repos/${publicRepo}/releases/tags/${tag}`]),
    );
    released = rel.draft === false && rel.prerelease === false;
  }
  const tree = (
    JSON.parse(gh(exec, ["api", `repos/${repo}/git/trees/${oid}`]))
      .tree as TreeEntry[]
  ).map((t) => ({ path: t.path, mode: t.mode, type: t.type }));
  type RawCheck = Check & {
    app?: { slug?: string } | null;
    head_sha?: string;
    check_suite?: { id?: number } | null;
  };
  const rawChecks = (
    JSON.parse(
      gh(exec, [
        "api",
        "--paginate",
        "--slurp",
        `repos/${repo}/commits/${oid}/check-runs?filter=latest&per_page=100`,
      ]),
    ) as { check_runs: RawCheck[] }[]
  ).flatMap((pg) => pg.check_runs);
  const nonSuccessNames = new Set<string>();
  const nameCounts = new Map<string, number>();
  for (const c of rawChecks) {
    if (c.app?.slug !== "github-actions") continue;
    nameCounts.set(c.name, (nameCounts.get(c.name) ?? 0) + 1);
    if (c.conclusion !== "success") nonSuccessNames.add(c.name);
  }
  const suiteWorkflow = new Map<number, number>();
  if ([...nonSuccessNames].some((n) => (nameCounts.get(n) ?? 0) > 1)) {
    const wfOut = gh(exec, [
      "api",
      "--paginate",
      `repos/${repo}/actions/runs?head_sha=${oid}&per_page=100`,
      "--jq",
      ".workflow_runs[] | {check_suite_id, workflow_id, head_sha} | @json",
    ]);
    for (const line of wfOut.split("\n")) {
      if (!line.trim()) continue;
      const r = JSON.parse(line) as {
        check_suite_id?: number;
        workflow_id?: number;
        head_sha?: string;
      };
      if (
        r.head_sha === oid &&
        typeof r.check_suite_id === "number" &&
        Number.isFinite(r.check_suite_id) &&
        typeof r.workflow_id === "number" &&
        Number.isFinite(r.workflow_id)
      ) {
        const prev = suiteWorkflow.get(r.check_suite_id);
        suiteWorkflow.set(
          r.check_suite_id,
          prev !== undefined && prev !== r.workflow_id
            ? Number.NaN
            : r.workflow_id,
        );
      }
    }
  }
  const checks: Check[] = rawChecks.map((c) => {
    const suiteId = c.check_suite?.id;
    const wfId =
      typeof suiteId === "number" ? suiteWorkflow.get(suiteId) : undefined;
    return {
      ...(typeof c.id === "number" ? { id: c.id } : {}),
      name: c.name,
      status: c.status,
      conclusion: c.conclusion,
      app: String(c.app?.slug ?? ""),
      headSha: String(c.head_sha ?? ""),
      ...(typeof wfId === "number" && Number.isFinite(wfId)
        ? { workflowId: wfId }
        : {}),
    };
  });
  const headAt = String(
    JSON.parse(gh(exec, ["api", `repos/${repo}/git/commits/${oid}`])).committer
      ?.date ?? "",
  );
  // Merge-queue runs are named gh-readonly-queue/<base>/pr-<n>-<base sha>; --jq keeps
  // the page small. The newest 100 are enough: arming makes a new run every time.
  const queueRuns = JSON.parse(
    gh(exec, [
      "api",
      `repos/${repo}/actions/workflows/ci.yml/runs?event=merge_group&per_page=100`,
      "--jq",
      `[.workflow_runs[] | select(.head_branch | startswith("gh-readonly-queue/main/pr-${p.number}-")) | {url: .html_url, createdAt: .created_at, status: .status, conclusion: .conclusion}]`,
    ]),
  ) as QueueRun[];
  let required: string[] = [];
  try {
    required = requiredChecks(
      gh(exec, ["api", `repos/${repo}/rules/branches/main`]),
    );
  } catch {}
  return {
    author: p.user.login,
    headRef: p.head.ref,
    headRepo: p.head.repo?.full_name ?? "",
    repo,
    headOid: view.oid,
    checksOid: oid,
    files,
    pin,
    synced,
    mainPin: raw(exec, repo, "PUBLIC_PIN", "main"),
    mainSynced: raw(exec, repo, "SYNCED_FROM", "main"),
    tagSha,
    released,
    tree,
    checks,
    commits,
    required,
    armed: view.armed,
    headAt,
    queueRuns,
    autoMergeBy: view.autoMergeBy,
  };
}

/** True when the bot already left the failed-queue comment for this head. Throws on an API error. */
function hasQueueNotice(
  exec: Exec,
  repo: string,
  n: number,
  head: string,
): boolean {
  const marker = queueMarker(head);
  return (
    JSON.parse(
      gh(exec, [
        "api",
        "--paginate",
        "--slurp",
        `repos/${repo}/issues/${n}/comments?per_page=100`,
      ]),
    ).flat() as { user?: { login?: string } | null; body?: string }[]
  ).some((c) => c.user?.login === BOT && (c.body ?? "").includes(marker));
}

/** Small reads only: one count per workflow and status, one short title list. Throws on any error. */
export function readGate(exec: Exec, repo: string, mainPin: string): Gate {
  const mainTag = field(mainPin, "tag");
  if (!/^v\d+\.\d+\.\d+$/.test(mainTag))
    throw new Error("main's PUBLIC_PIN has no valid tag=");
  const busy: string[] = [];
  for (const wf of GATE_WORKFLOWS)
    for (const status of ["queued", "in_progress"]) {
      const n = Number(
        gh(exec, [
          "api",
          `repos/${repo}/actions/workflows/${wf}/runs?status=${status}&per_page=1`,
          "--jq",
          ".total_count",
        ]).trim(),
      );
      if (!Number.isInteger(n)) throw new Error(`no count for ${wf} ${status}`);
      if (n > 0 && !busy.includes(wf)) busy.push(wf);
    }
  // The API cannot filter by title, so page through successful runs
  // (--jq keeps each page small) until main's pin tag shows up, up to a cap.
  // Check cloud-release-prod.yml first (verifying publish-and-deploy-prod
  // succeeded so a skipped run when PROD_RELEASE_CHAIN != 'on' never counts),
  // then fall back to legacy deploy-hosted-platform.yml chain runs.
  let prodDeployed = false;
  for (let page = 1; page <= DEPLOY_PAGES && !prodDeployed; page++) {
    const r = JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${CLOUD_PROD_WORKFLOW}/runs?status=success&event=workflow_run&per_page=100&page=${page}`,
        "--jq",
        `{n: (.workflow_runs | length), r: [.workflow_runs[] | select(.display_title | startswith("${CLOUD_PROD_TITLE}")) | {id, t: .display_title}]}`,
      ]),
    ) as { n: number; r: { id: number; t: string }[] };
    if (!Array.isArray(r.r) || !Number.isInteger(r.n))
      throw new Error("unreadable cloud prod deploy runs");
    for (const run of r.r) {
      if (!isCloudProdDeploy(run.t, mainTag)) continue;
      if (!Number.isSafeInteger(run.id) || run.id <= 0)
        throw new Error("unreadable cloud prod deploy run id");
      const ok = Number(
        gh(exec, [
          "api",
          `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
          "--jq",
          '[.jobs[] | select(.name == "publish-and-deploy-prod" and .conclusion == "success")] | length',
        ]).trim(),
      );
      if (!Number.isInteger(ok))
        throw new Error("unreadable cloud prod deploy jobs");
      if (ok > 0) {
        prodDeployed = true;
        break;
      }
    }
    if (r.n < 100) break;
  }
  for (let page = 1; page <= DEPLOY_PAGES && !prodDeployed; page++) {
    const r = JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${PROD_DEPLOY_WORKFLOW}/runs?status=success&event=workflow_dispatch&per_page=100&page=${page}`,
        "--jq",
        `{n: (.workflow_runs | length), t: [.workflow_runs[].display_title | select(startswith("${PROD_TITLE}"))]}`,
      ]),
    ) as { n: number; t: string[] };
    if (!Array.isArray(r.t) || !Number.isInteger(r.n))
      throw new Error("unreadable deploy runs");
    prodDeployed = r.t.some((t) => isChainProdDeploy(t, mainTag));
    if (r.n < 100) break;
  }
  let rejected = false;
  if (!prodDeployed) {
    const runs = JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${GATE_WORKFLOW}/runs?status=completed&event=workflow_dispatch&per_page=${GATE_RUNS}`,
        "--jq",
        "[.workflow_runs[] | {t: .display_title, c: .conclusion, a: .run_attempt}]",
      ]),
    ) as GateRun[];
    if (!Array.isArray(runs)) throw new Error("unreadable gate runs");
    rejected = gateRejected(runs, mainTag);
  }
  return {
    busy,
    mainTag,
    prodDeployed,
    rejected,
  };
}

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

/**
 * Fail-safe per PR: any read error means "does not qualify". A PR this bot armed
 * then gets its auto-merge disabled; an unarmed one is left. A person's own arming
 * is never touched. The commits are read first for an armed PR, so the cheapest
 * fact disarms before anything else is read.
 */
export function run(o: {
  mode: "plan" | "arm";
  exec: Exec;
  repo: string;
  publicRepo: string;
  log: (line: string) => void;
}): {
  write: boolean;
  armed: number[];
  disarmed: number[];
  noticed: number[];
  blockers: { tag: string; evidence: string }[];
} {
  const armed: number[] = [];
  const disarmed: number[] = [];
  const noticed: number[] = [];
  let noticeError: unknown;
  let write = false;
  const blockers: { tag: string; evidence: string }[] = [];
  const pins = listBumpPrs(o.exec, o.repo);
  const latest = pins.length ? newestRelease(o.exec, o.publicRepo) : undefined;
  let current: string | undefined;
  if (pins.length) {
    try {
      current = pinField(raw(o.exec, o.repo, "PUBLIC_PIN", "main"), "tag");
    } catch (error) {
      // Leave stale-PR cleanup for the next event. The armer still rechecks
      // bot-owned auto-merge requests and disables any it cannot validate.
      o.log(`cannot read main's pin: ${msg(error)}`);
    }
  }
  for (const p of pins) {
    const tag = BRANCH.exec(p.head.ref)?.[1];
    if (!tag || p.head.repo?.full_name !== o.repo) continue;
    if (current && compareTags(tag, current) <= 0) {
      write = true;
      if (o.mode === "arm") {
        const fresh = listBumpPrs(o.exec, o.repo).find(
          (pr) => pr.number === p.number,
        );
        if (
          fresh?.head.sha === p.head.sha &&
          fresh.head.ref === p.head.ref &&
          fresh.head.repo?.full_name === o.repo &&
          compareTags(
            tag,
            pinField(raw(o.exec, o.repo, "PUBLIC_PIN", "main"), "tag"),
          ) <= 0
        )
          gh(o.exec, ["pr", "close", String(p.number), "--repo", o.repo], {
            write: true,
          });
      }
      continue;
    }
    let view: View;
    try {
      view = readView(o.exec, o.repo, p.number);
    } catch (e) {
      o.log(`#${p.number}: leave: cannot read its state: ${msg(e)}`);
      continue;
    }
    const ejections =
      !view.armed && view.oid === p.head.sha
        ? pinEjections(o.exec, o.repo, p.number, view.oid)
        : undefined;
    if (ejections && ejections.length >= 2) {
      blockers.push({
        tag,
        evidence: blockedEvidence(
          o.exec,
          o.repo,
          p.number,
          ejections.at(-1) ?? "",
        ),
      });
      continue;
    }
    if (tag !== latest) continue;
    const ours = view.armed && view.autoMergeBy === BOT;
    let input: Input | undefined;
    let d: Decision;
    let retry = false;
    try {
      const commits = readCommits(o.exec, o.repo, p.number);
      if (ours && !botOnly(commits))
        d = no("a commit is not by the bot and verified");
      else {
        input = gather(o.exec, o.repo, o.publicRepo, p, view, commits);
        d = decide(input);
        if (!view.armed) {
          const candidate = decide({ ...input, queueRuns: [] });
          if (candidate.arm) {
            if (ejections?.length === 1) {
              retry = true;
              d = candidate;
            } else if (!ejections || ejections.length > 1) {
              d = no("pin head changed, is queued, or exhausted its retry");
            }
          }
        }
      }
    } catch (e) {
      d = no(`could not read what it needs: ${msg(e)}`);
    }
    o.log(`#${p.number}: ${d.arm ? "arm" : "leave"}: ${d.why}`);
    // One visible trace per head when a failed queue run is the only thing holding
    // the PR back (a PR the bump otherwise qualifies for): a comment, once per head
    // sha. The App token (pull-requests: write) posts it, so plan reports write.
    if (
      input &&
      (!input.armed || ours) &&
      queueFailure(input.headAt, input.queueRuns) &&
      decide({ ...input, armed: false, queueRuns: [] }).arm
    ) {
      try {
        if (!hasQueueNotice(o.exec, o.repo, p.number, input.headOid)) {
          write = true;
          if (o.mode === "arm") {
            gh(
              o.exec,
              [
                "api",
                "-X",
                "POST",
                `repos/${o.repo}/issues/${p.number}/comments`,
                "-f",
                `body=${queueNotice(input, o.repo)}`,
              ],
              { write: true },
            );
            noticed.push(p.number);
            o.log(`#${p.number}: commented that its merge queue run failed`);
          }
        }
      } catch (e) {
        // Logged now, thrown after the other PRs are judged: a notice that cannot
        // be left turns the run red, so it is not lost quietly.
        o.log(
          `#${p.number}: could not leave the queue failure notice: ${msg(e)}`,
        );
        noticeError ??= e;
      }
    }
    if (d.arm && input) {
      let wait: string | undefined;
      try {
        wait = gateRefusal(readGate(o.exec, o.repo, input.mainPin));
      } catch (e) {
        wait = `cannot read the release pipeline, not arming: ${msg(e)}`;
      }
      if (wait) {
        o.log(`#${p.number}: leave: ${wait}`);
        continue;
      }
      // The queue may have changed while the release gates were read.
      if (
        retry &&
        o.mode === "arm" &&
        pinEjections(o.exec, o.repo, p.number, input.headOid)?.length !== 1
      )
        continue;
      write = true;
      if (o.mode === "arm") {
        gh(
          o.exec,
          [
            "pr",
            "merge",
            String(p.number),
            "--auto",
            "--squash",
            "--match-head-commit",
            input.headOid,
            "--repo",
            o.repo,
          ],
          // Pinned to the head sha: a repeat after a 5xx enables the same
          // auto-merge again, or is refused if the head moved.
          { write: true, idempotent: true },
        );
        armed.push(p.number);
      }
      continue;
    }
    if (!ours) continue;
    // A busy pipeline never lands here: an already-armed bump is not disarmed
    // when the pipeline turns busy (arming queues it at once; the gate only
    // holds back arming).
    // Armed by this bot but not provably pin-only and green (an armed PR reads
    // "already armed" in decide, so judge it as if unarmed).
    const again = input ? decide({ ...input, armed: false }) : d;
    if (again.arm) continue;
    write = true;
    if (o.mode === "arm") {
      gh(
        o.exec,
        ["pr", "merge", String(p.number), "--disable-auto", "--repo", o.repo],
        { write: true, idempotent: true },
      );
      disarmed.push(p.number);
      o.log(`#${p.number}: disabled auto-merge: ${again.why}`);
    }
  }
  if (noticeError) throw noticeError;
  return { write, armed, disarmed, noticed, blockers };
}

type QueueEvent = {
  __typename: string;
  commit?: { oid: string };
  beforeCommit?: { oid: string };
  actor?: { __typename: string; login: string } | null;
};

/** Queue entries following this head only. A later enqueue, manual removal,
 * or truncated history cannot authorize another retry. */
export function failedEjections(
  events: QueueEvent[],
  head: string,
): string[] | undefined {
  const start = events
    .map((e) => e.__typename)
    .lastIndexOf("PullRequestCommit");
  if (start < 0 || events[start]?.commit?.oid !== head) return undefined;
  const changes = events.slice(start + 1);
  if (changes.some((e) => e.__typename === "HeadRefForcePushedEvent"))
    return undefined;
  const automatic = (event: QueueEvent | undefined) =>
    event?.__typename === "RemovedFromMergeQueueEvent" &&
    event.actor?.__typename === "Bot" &&
    event.actor.login === "github-merge-queue";
  if (changes.length && !automatic(changes.at(-1))) return undefined;
  return changes.filter(automatic).map((e) => e.beforeCommit?.oid ?? "");
}

export function pinEjections(
  exec: Exec,
  repo: string,
  number: number,
  head: string,
): string[] | undefined {
  const [owner, name] = repo.split("/");
  const query = `query($owner:String!,$name:String!,$n:Int!) {
    repository(owner:$owner,name:$name){pullRequest(number:$n){headRefOid isInMergeQueue autoMergeRequest { enabledAt }
      timelineItems(last:100,itemTypes:[PULL_REQUEST_COMMIT,ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT,HEAD_REF_FORCE_PUSHED_EVENT]){
        nodes{__typename ... on PullRequestCommit{commit{oid}} ... on RemovedFromMergeQueueEvent{actor{__typename login} beforeCommit{oid}}}
      }
    }}
  }`;
  const history = JSON.parse(
    gh(exec, [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `n=${number}`,
    ]),
  );
  const pr = history.data.repository.pullRequest;
  if (
    pr.headRefOid !== head ||
    pr.isInMergeQueue !== false ||
    pr.autoMergeRequest !== null
  )
    return undefined;
  return failedEjections(pr.timelineItems.nodes, head);
}

function blockedEvidence(
  exec: Exec,
  repo: string,
  number: number,
  group: string,
): string {
  const groupKnown = SHA.test(group);
  const checksUrl = groupKnown
    ? `https://github.com/${repo}/commit/${group}/checks`
    : `https://github.com/${repo}/pull/${number}/checks`;
  let evidence = `No failing job was reported. Checks: ${checksUrl}`;
  if (groupKnown) {
    try {
      const pages: { check_runs: CheckRun[] }[] = JSON.parse(
        gh(exec, [
          "api",
          "--paginate",
          "--slurp",
          `repos/${repo}/commits/${group}/check-runs?per_page=100`,
        ]),
      );
      const prefix = `https://github.com/${repo}/actions/runs/`;
      const failed = pages
        .flatMap((page) => page.check_runs)
        .filter(
          (check) =>
            check.app?.slug === "github-actions" &&
            check.head_sha === group &&
            HOLDING.includes(check.conclusion) &&
            check.details_url?.startsWith(prefix) &&
            /^\d+\/job\/\d+$/.test(check.details_url.slice(prefix.length)),
        );
      // CI's overlay job summarizes the matrix. Link the failed shard itself.
      const job =
        failed.find((check) => /^overlay \(.+\)$/.test(check.name)) ??
        failed[0];
      if (job) evidence = `Failing job: ${job.details_url}`;
    } catch {
      evidence = `Could not read the failing job. Checks: ${checksUrl}`;
    }
  }
  return evidence;
}
type CheckRun = {
  name: string;
  app?: { slug: string };
  head_sha: string;
  conclusion: string;
  details_url: string;
};

const realExec: Exec = (cmd, args) => {
  const r = spawnSync(cmd, args, {
    env:
      ((args[0] === "pr" && ["merge", "close"].includes(args[1] ?? "")) ||
        args.includes("POST")) &&
      process.env.QUEUE_TOKEN
        ? { ...process.env, GH_TOKEN: process.env.QUEUE_TOKEN }
        : process.env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
};

function main(argv: string[]) {
  const [mode] = argv;
  const i = argv.indexOf("--repo");
  const repo = i >= 0 ? argv[i + 1] : "";
  const j = argv.indexOf("--public");
  const publicRepo = (j >= 0 && argv[j + 1]) || PUBLIC_REPO;
  if ((mode !== "plan" && mode !== "arm") || !repo) {
    console.error(
      "usage: pin-bump-arm.ts <plan|arm> --repo owner/name [--public owner/name]",
    );
    return 2;
  }
  const r = run({
    mode,
    exec: realExec,
    repo,
    publicRepo,
    log: (s) => console.error(`pin-bump-arm: ${s}`),
  });
  console.log(`write=${r.write}`);
  console.log(`blockers=${JSON.stringify(r.blockers)}`);
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e));
    process.exit(1);
  }
}
