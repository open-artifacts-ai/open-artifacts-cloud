// The same observation runs on completed workflows and on the five-minute
// sweep. The observer has read permissions only. A writer repeats the reads
// and may apply only the exact work the observer identified.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  collectPinLandTriage,
  extractFailedCiJobs,
  formatPinLandTriageBody,
  pickNewestStagedBranch,
  sanitizeInlineText,
} from "./cloud-pin-land-triage.ts";
import { reading } from "./gh-reading.ts";
import { type Exec, execWithToken, gh } from "./gh-retry.ts";
import {
  attemptJobs,
  type CiRun,
  compareTags,
  fullCiRun,
  type CiJob as Job,
  landBranchOf,
  latestPinCi,
  latestStable,
  type Pin,
  PUBLIC_REPO,
  pinPair,
  reader,
  requiredPinChecks,
  resolveSha,
  verifiedPinCommit,
} from "./pin-bump.ts";
import {
  ACTIVE_STATUSES,
  gateRefusal,
  RELEASE_WINDOW,
  readGate,
  releaseAttempts,
  rerunComing,
} from "./release-gate.ts";
import {
  collect,
  covers,
  decide,
  parseRunName,
  readArtifactReal,
  readMain,
  type Watched,
  workflowOf,
} from "./release-watch.ts";

type Main = ReturnType<typeof readMain>;
type Run = CiRun & {
  run_attempt: number;
  display_title: string;
  created_at: string;
  updated_at: string;
};
type Issue = {
  number: number;
  title: string;
  body: string;
  created_at: string;
  user: { login: string };
  pull_request?: unknown;
};
export type Watch = {
  repo: string;
  read: Exec;
  artifact: (id: number, file?: string) => string;
  now: number;
  direct: boolean;
  event?: { workflow: Watched; id: number; attempt: number };
};

type Repair =
  | { kind: "pin-bump" | "pin-land"; receipt: string; main: string }
  | {
      kind: "ci" | "release";
      id: number;
      attempt: number;
      head: string;
      branch: string;
      event: string;
      conclusion: string;
      main: string;
    };

type Notice = {
  title: string;
  issue?: Issue;
  body: string;
  close?: boolean;
  key: string;
  changed: boolean;
};
export type Observation = {
  summary: string[];
  notices: Notice[];
  main?: string;
  repair?: Repair;
};

const minute = 60_000;
// Age only escalates reporting. It never changes what may land or be retried.
const stuck = 30 * minute;
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
const runUrl = (repo: string, run: CiRun) =>
  `https://github.com/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`;
const timestamp = (at: string) => {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) throw new Error("unreadable timestamp");
  return ms;
};
const positive = (n: number | undefined): n is number =>
  Number.isSafeInteger(n) && Number(n) > 0;
const active = (r: CiRun) => ACTIVE_STATUSES.includes(r.status);

function validateRun(run: Run, workflow: Watched): Run {
  if (
    !positive(run?.id) ||
    !positive(run.run_attempt) ||
    run.path !== `.github/workflows/${workflow}.yml` ||
    run.head_branch !== "main" ||
    !/^[0-9a-f]{40}$/.test(run.head_sha) ||
    ![
      "workflow_dispatch",
      workflow === "pin-land" ? "workflow_run" : "push",
    ].includes(run.event)
  )
    throw new Error(`unreadable ${workflow} run on main`);
  timestamp(run.created_at);
  timestamp(run.updated_at);
  return run;
}

function mainRuns(o: Watch, workflow: Watched, query: string): Run[] {
  const { workflow_runs: runs } = reader(o.read, o.repo).json<{
    workflow_runs: Run[];
  }>(`actions/workflows/${workflow}.yml/runs?branch=main&${query}`);
  return runs.map((r) => validateRun(r, workflow));
}

function eventEvidence(o: Watch) {
  const e = o.event;
  if (!e || e.workflow === "release") return;
  const run = validateRun(
    reader(o.read, o.repo).json<Run>(`actions/runs/${e.id}`),
    e.workflow,
  );
  if (
    run.id !== e.id ||
    run.run_attempt !== e.attempt ||
    run.status !== "completed"
  )
    return;
  const input = collectRun(o, run);
  return { run, input, decision: decide(input) };
}

function collectRun(o: Watch, run: Run) {
  return collect(
    {
      repo: o.repo,
      workflow: workflowOf(run.path),
      runId: String(run.id),
      status: run.status,
      conclusion: run.conclusion,
      attempt: run.run_attempt,
      runName: run.display_title,
      runUrl: `https://github.com/${o.repo}/actions/runs/${run.id}`,
      headSha: run.head_sha,
    },
    o.read,
    o.artifact,
  );
}

// Only the runner's failure annotations are evidence. Never match arbitrary
// logs, assertion text, general 5xx strings or a step named 'infrastructure'.
// Runner loss: 48979659612. Artifact service busy: 49186596026.
export function retryableCi(o: Watch, run: CiRun, jobs: Job[]): boolean {
  if (run.run_attempt !== 1 || run.status !== "completed") return false;
  for (const j of jobs) {
    if (reading(j.status, j.conclusion) === "unknown") return false;
    const steps = j.steps ?? [];
    for (const s of steps) {
      const step = reading(s.status, s.conclusion);
      if (step === "unknown") {
        // Run 48979659612 lost the runner during a step. Only GitHub's
        // finalizer was left running. Still require the exact disconnect
        // annotation below, with no separate failed step.
        if (
          j.conclusion !== "failure" ||
          s !== steps.at(-1) ||
          s.name !== "Complete job" ||
          s.status !== "in_progress" ||
          s.conclusion !== null ||
          !steps.some((x) => x.conclusion === "cancelled") ||
          steps.some((x) => x.conclusion === "failure")
        )
          return false;
      }
      if (
        step === "failed" &&
        s.conclusion !== "cancelled" &&
        (s.conclusion !== "failure" || j.conclusion !== "failure")
      )
        return false;
    }
  }
  if (run.conclusion === "cancelled")
    return jobs.every(
      (j) =>
        j.conclusion === "cancelled" ||
        j.conclusion === "success" ||
        j.conclusion === "skipped",
    );
  if (run.conclusion !== "failure") return false;
  const failed = jobs.filter(
    (j) => reading(j.status, j.conclusion) === "failed",
  );
  const causes = failed.filter((j) => {
    const steps = j.steps?.filter(
      (s) => reading(s.status, s.conclusion) === "failed",
    );
    // This job deliberately mirrors a failed shard. Exclude only the
    // aggregate step itself, never a second failure in the same job.
    return !(
      j.name === "overlay" &&
      steps?.length === 1 &&
      steps[0].name === "every overlay check succeeded" &&
      steps[0].conclusion === "failure"
    );
  });
  return (
    causes.length > 0 &&
    causes.every((job) => {
      if (job.conclusion !== "failure") return false;
      // Check annotations describe a job, not necessarily every failed step.
      // A runner disconnect can interrupt work but never explains a prior
      // assertion. A busy artifact server can explain one transfer only.
      const failures =
        job.steps?.filter((s) => s.conclusion === "failure") ?? [];
      const transfer =
        failures.length === 1 &&
        /^(?:upload\b|download\b|run actions\/(?:upload|download)-artifact@)/i.test(
          failures[0].name,
        );
      if (failures.length && !transfer) return false;
      const annotations = JSON.parse(
        gh(o.read, [
          "api",
          `repos/${o.repo}/check-runs/${job.id}/annotations?per_page=100`,
          "--paginate",
          "--slurp",
        ]),
      ) as { path: string; annotation_level: string; message: string }[][];
      const errors = annotations
        .flat()
        .filter((a) => a.annotation_level === "failure");
      return (
        errors.length > 0 &&
        errors.every(
          (a) =>
            a.path === ".github" &&
            (failures.length === 0
              ? /^The hosted runner lost communication with the server\.(?: Anything in your workflow that terminates the runner process, starves it for CPU\/Memory, or blocks its network access can cause this error\.)?$/.test(
                  a.message.trim(),
                )
              : /^The server is busy\.\s+RequestId:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\s+Time:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/i.test(
                  a.message.trim(),
                )),
        )
      );
    })
  );
}

function retry(kind: "ci" | "release", run: CiRun, main: string): Repair {
  if (run.run_attempt !== 1 || !run.head_branch || !run.conclusion)
    throw new Error("invalid retry");
  return {
    kind,
    id: run.id,
    attempt: run.run_attempt,
    head: run.head_sha,
    branch: run.head_branch,
    event: run.event,
    conclusion: run.conclusion,
    main,
  };
}

// Dispatches are ordinary pin-bump / pin-land runs. Their run names record
// the request even if the dispatch response or completion event is lost.
// The workflow never consumes the receipt as an input to its plan or checks.
function dispatch(
  o: Watch,
  kind: "pin-bump" | "pin-land",
  main: string,
  after: number,
  identity: unknown,
): { repair?: Repair; reason: string; blocked?: boolean; ci?: string } {
  const receipt = hash([kind, main, identity]);
  const query = `head_sha=${main}&per_page=100`;
  const runs = mainRuns(o, kind, query);
  const pending = runs.find(active);
  if (pending)
    return { reason: `${kind} is running`, ci: runUrl(o.repo, pending) };
  // Idle workflow_run events on unrelated CI branches can fill a page.
  // Search the dispatches themselves before concluding a receipt is absent.
  const requests =
    runs.length < 100
      ? runs
      : mainRuns(o, kind, `${query}&event=workflow_dispatch`);
  const requested = requests.find(
    (r) =>
      r.event === "workflow_dispatch" &&
      r.display_title === `${kind} recovery ${receipt}`,
  );
  if (!requested && requests.length >= 100)
    throw new Error(`incomplete ${kind} history`);
  const last =
    requested ??
    runs.find(
      (r) => timestamp(r.created_at) >= after && r.conclusion !== "skipped",
    );
  if (
    last &&
    (requested || reading(last.status, last.conclusion) !== "success")
  ) {
    const input = collectRun(o, last);
    const failure = input.failedJobs[0];
    return {
      reason: failure
        ? `${kind} · ${failure.name} / ${failure.failedStep}`
        : (input.note ??
          (requested
            ? `${kind} already requested for this state`
            : `${kind} ${last.id} ended ${last.conclusion ?? "unknown"}`)),
      blocked: true,
      ci: runUrl(o.repo, last),
    };
  }
  return {
    reason: `request the normal ${kind} workflow`,
    repair: { kind, main, receipt },
  };
}

type Marker = { key: string; since: string; target?: Pin };

function openIssues(o: Watch): Issue[] {
  const pages = JSON.parse(
    gh(o.read, [
      "api",
      `repos/${o.repo}/issues?state=open&labels=blocker&per_page=100`,
      "--paginate",
      "--slurp",
    ]),
  ) as Issue[][];
  if (!pages.length || !pages.every(Array.isArray))
    throw new Error("unreadable blocker issues");
  return pages
    .flat()
    .filter(
      (i) =>
        !i.pull_request &&
        positive(i.number) &&
        i.user?.login === "github-actions[bot]",
    );
}

function marker(issue?: Issue): Marker | undefined {
  if (!issue) return;
  const line = /^<!-- release-watch (\{.*\}) -->\n/.exec(issue.body);
  if (!line) return;
  const { key, since, target } = JSON.parse(line[1]) as Marker;
  timestamp(since);
  return {
    key,
    since,
    ...(target
      ? { target: pinPair(`tag=${target.tag}\nsha=${target.sha}`) }
      : {}),
  };
}

function notice(
  out: Observation,
  issue: Issue | undefined,
  title: string,
  body: string,
  since: string,
  state: unknown,
  target?: Pin,
  close = false,
) {
  const key = hash([title, target, close, state]);
  const data: Marker = { key, since, target };
  const changed = marker(issue)?.key !== key;
  out.summary.push(body);
  out.notices.push({
    title,
    issue,
    key,
    changed,
    close,
    body: `<!-- release-watch ${JSON.stringify(data)} -->\n${body}`,
  });
}

function blocker(
  o: Watch,
  since: string,
  failed: string,
  diff: string,
  ci: string,
  next: string,
  progress: string,
): string {
  const minutes = Math.max(0, Math.floor((o.now - timestamp(since)) / minute));
  const signature = failed.replace(/\b[\da-f]{40}\b|\b\d{7,}\b/gi, "*");
  return [
    "### Hosted release blocker",
    "- **Owner** · Cloud release maintainers",
    `- **First blocked** · ${since} (age ${minutes} min at observation)`,
    `- **Failed step** · ${sanitizeInlineText(failed, 240)}`,
    `- **Root signature** · \`${hash(signature).slice(0, 12)}\``,
    `- **Diff** · ${diff}`,
    `- **CI** · ${ci}`,
    `- **Verified progress** · ${progress}`,
    `- **Next action** · ${next}`,
  ].join("\n");
}

function samePin(a: Pin, b: Pin) {
  return a.tag === b.tag && a.sha === b.sha;
}

const repoUrl = (o: Watch) => `https://github.com/${o.repo}`;
const publicUrl = `https://github.com/${PUBLIC_REPO}`;
const summaryPin = (p: Pin) => `[${p.tag}](${publicUrl}/commit/${p.sha})`;
const mainLink = (o: Watch, main: Main) =>
  `[main at ${main.head.slice(0, 7)}](${repoUrl(o)}/blob/${main.head}/PUBLIC_PIN) pins ${summaryPin(main.pin)}`;

function recentReleases(o: Watch) {
  return releaseAttempts(
    mainRuns(o, "release", `per_page=${RELEASE_WINDOW}`),
    (run) => run.display_title,
  );
}

// Only the watcher's own CI field connects an open issue to a past run.
// Select from GitHub's release history, never from a run ID in issue text.
function tracksRun(o: Watch, issue: Issue, run: Run) {
  if (!issue.body?.startsWith("<!-- release-watch ")) return false;
  const ci = /^- \*\*CI\*\* · (\S+)$/m.exec(issue.body)?.[1];
  const attempt = Number(ci?.split("/").at(-1));
  return (
    positive(attempt) &&
    attempt <= run.run_attempt &&
    ci === runUrl(o.repo, { ...run, run_attempt: attempt })
  );
}

function inspectRelease(
  o: Watch,
  main: Main,
  issues: Issue[],
  out: Observation,
) {
  // Always look up the current run. A delayed attempt-one event cannot
  // replay an old deployment or undo a newer retry's successful close.
  const [run, ...recent] = recentReleases(o);
  if (!run) {
    out.summary.push("Production · no release observed");
    return;
  }
  const currentTitles = new Set([
    inspectReleaseRun(o, main, issues, out, run, "latest"),
  ]);
  // A drill's prod job actually targets staging. Keep the last real
  // production result visible, without retrying an older deployment.
  if (parseRunName(run.display_title).drill) {
    const prod = recent.find((r) => r.display_title === "release");
    if (prod)
      currentTitles.add(
        inspectReleaseRun(o, main, issues, out, prod, "production"),
      );
    else
      out.summary.push("Production · no production run among recent attempts");
  }
  // A retry can finish after the next tag starts (#963). A sweep can
  // recover a lost completion from the same bounded history. Never retry
  // an older run or let it resolve a newer blocker for the same tag.
  for (const prior of recent) {
    if (reading(prior.status, prior.conclusion) !== "success") continue;
    const issue = issues.find(
      (i) => !currentTitles.has(i.title) && tracksRun(o, i, prior),
    );
    if (!issue) continue;
    try {
      inspectReleaseRun(o, main, [issue], out, prior, "previous");
    } catch (e) {
      inconclusive(o, out, `Verify release run ${prior.id}`, e);
    }
  }
}

function inspectReleaseRun(
  o: Watch,
  main: Main,
  issues: Issue[],
  out: Observation,
  run: Run,
  role: "latest" | "production" | "previous",
) {
  const { drill } = parseRunName(run.display_title);
  const target = pinPair(
    reader(o.read, o.repo).raw("PUBLIC_PIN", run.head_sha),
  );
  const destination = drill ? "Staging drill" : "Production";
  const link = runUrl(o.repo, run);
  const title = `${drill ? "release drill failed" : "release failed"}: ${target.tag}`;
  const issue = issues.find((i) => i.title === title);
  const recorded = marker(issue);
  if (role === "previous" && !recorded?.target) return title;
  if (
    (recorded?.target && !samePin(target, recorded.target)) ||
    (!samePin(target, main.pin) &&
      resolveSha(o.read, PUBLIC_REPO, target.tag) !== target.sha)
  )
    throw new Error("release pin does not match the recorded public tag");
  const since = recorded?.since ?? issue?.created_at ?? run.updated_at;
  const progress = `${destination} · [${target.tag}, attempt ${run.run_attempt}](${link})`;
  const pending = active(run);
  if (pending && o.now - timestamp(run.updated_at) < stuck) {
    out.summary.push(`${progress} · ${run.status}`);
    return title;
  }
  const input = collectRun(o, run);
  const d = decide(input);
  let failed =
    input.note ||
    input.failedJobs.map((j) => `${j.name} / ${j.failedStep}`).join(", ");
  if (d.action === "close") {
    const prod = attemptJobs(reader(o.read, o.repo), run).find(
      (j) => j.name === "prod",
    );
    if (prod && reading(prod.status, prod.conclusion) === "success") {
      const proof = `${progress} · [prod job passed](${repoUrl(o)}/actions/runs/${run.id}/job/${prod.id}) · platform verified (fleet coverage tracked separately via fleet_done)`;
      if (issue)
        notice(
          out,
          issue,
          title,
          proof,
          since,
          [run.id, run.run_attempt],
          target,
          true,
        );
      else out.summary.push(proof);
      return title;
    }
    failed = "no successful prod job for this attempt";
  }
  let next =
    "Investigate the failed release step. The gate cannot advance on an unknown result.";
  if (role === "latest" && d.action === "rerun" && samePin(main.pin, target)) {
    const gate = readGate(o.read, o.repo, main.text);
    const latest = gate.newest;
    if (
      !gate.busy.length &&
      latest &&
      latest.id === run.id &&
      latest.attempt === run.run_attempt &&
      rerunComing(latest)
    ) {
      out.repair = retry("release", run, main.head);
      next =
        "Request one failed-jobs-only retry for this run and verify the new attempt.";
    } else {
      next =
        "Reconcile the pending retry against the current release run and attempt.";
    }
  } else if (d.action === "gaveup") {
    next = "Repair the failed release step. The automatic retry is exhausted.";
  }
  const body = blocker(
    o,
    since,
    failed || `release · ${run.status}/${run.conclusion}`,
    `${repoUrl(o)}/commit/${run.head_sha}`,
    link,
    next,
    `${progress} · ${run.conclusion ?? run.status}, ${drill ? "drill" : "prod"} unverified`,
  );
  if (role === "previous") {
    out.summary.push(body);
    return title;
  }
  notice(
    out,
    issue,
    title,
    [body, d.body].filter(Boolean).join("\n\n"),
    since,
    [run.id, run.run_attempt, run.status, run.conclusion, failed, next],
    target,
  );
  return title;
}

type PinState = {
  workflow: "pin-bump" | "pin-land";
  target: Pin;
  since: string;
  failed: string;
  next: string;
  ci: string;
  blocked: boolean;
  repair?: Repair;
  context?: {
    branch: string;
    branchHeadSha: string;
    ciRunId: number;
    ciRunAttempt: number;
  };
};

function inspectCandidate(
  o: Watch,
  main: Main,
  target: Pin,
  published: string,
): PinState {
  const r = reader(o.read, o.repo);
  const branch = landBranchOf(target.tag);
  const state: PinState = {
    workflow: "pin-bump",
    target,
    since: published,
    failed: "waiting for a staged pin",
    next: "Verify the pin-bump plan and its lockfile.",
    ci: `${repoUrl(o)}/actions/workflows/ci.yml?query=branch%3A${encodeURIComponent(branch)}`,
    blocked: o.now - timestamp(published) >= stuck,
  };
  if (!o.direct)
    return { ...state, failed: "direct landing disabled", blocked: true };
  try {
    const refs = r.json<unknown[]>(`git/matching-refs/heads/pin-land/`);
    const staged = pickNewestStagedBranch(refs);
    if (
      !Array.isArray(refs) ||
      (refs.length && !staged) ||
      (staged && !staged.headSha)
    )
      throw new Error("unreadable staged pins");
    if (staged && compareTags(staged.tag, target.tag) > 0)
      throw new Error("staged tag ahead of latest stable release");
    if (!staged || staged.branch !== branch) {
      // Let the publish event start its normal plan before checking for a gap.
      if (o.now - timestamp(published) < 5 * minute) return state;
      const plan = dispatch(
        o,
        "pin-bump",
        main.head,
        timestamp(published),
        target,
      );
      return {
        ...state,
        failed: plan.reason,
        ci: plan.ci ?? state.ci,
        blocked: state.blocked || !!plan.blocked,
        repair: plan.repair,
      };
    }
    state.workflow = "pin-land";
    const head = r.sha(`git/ref/heads/${branch}`);
    if (head !== staged.headSha)
      throw new Error("staged pin moved while reading");
    const { parent } = verifiedPinCommit(
      r,
      branch,
      head,
      target,
      "open-artifacts-pin-land[bot]",
    );
    state.next =
      "Check the full push CI on the staged SHA and the release gate.";
    const run = latestPinCi(r, branch, head);
    if (!run || !positive(run.run_attempt)) {
      return {
        ...state,
        failed: "no readable push CI attempt for the staged SHA",
        blocked: !!run || state.blocked,
      };
    }
    state.ci = runUrl(o.repo, run);
    state.since =
      run.updated_at && Number.isFinite(Date.parse(run.updated_at))
        ? run.updated_at
        : published;
    const ci = fullCiRun(r, branch, head, requiredPinChecks(r), run);
    if (ci.kind === "unknown")
      return {
        ...state,
        failed: ci.why,
        blocked: !active(run) || state.blocked,
      };
    if (ci.kind === "red" && parent === main.head) {
      state.blocked = true;
      state.failed = ci.why;
      state.next =
        "Fix the failing check in a reviewed change. A new parent requires full CI.";
      state.context = {
        branch,
        branchHeadSha: head,
        ciRunId: run.id,
        ciRunAttempt: run.run_attempt,
      };
      const jobs = attemptJobs(r, run);
      const steps = extractFailedCiJobs(jobs);
      if (steps.length)
        state.failed = steps
          .map((j) => `${j.name} / ${j.failedStep ?? run.conclusion}`)
          .join(", ");
      if (retryableCi(o, run, jobs)) {
        state.repair = retry("ci", run, main.head);
        state.next =
          "Rerun the whole unchanged push CI once and verify every required job.";
      }
      return state;
    }
    const gate = readGate(o.read, o.repo, main.text);
    const hold = gateRefusal(gate);
    if (hold) return { ...state, failed: hold };
    const land = dispatch(o, "pin-land", main.head, timestamp(state.since), [
      head,
      run.id,
      run.run_attempt,
      gate.newest?.id,
      gate.newest?.attempt,
    ]);
    return {
      ...state,
      repair: land.repair,
      ci: land.ci ?? state.ci,
      blocked: state.blocked || !!land.blocked,
      failed: land.reason,
      next: "Recheck the newest staged pin in the normal lander. Only a verified fast-forward advances main.",
    };
  } catch (error) {
    // Keep what was already established, including the exact failed CI step
    // when an annotation or gate read is denied. Never infer an approval.
    return {
      ...state,
      failed: `Inconclusive · ${state.failed} · ${String(error)}`,
      blocked: true,
      repair: undefined,
      next: "Restore the missing evidence and repeat the read before changing the pin.",
    };
  }
}

// Older pin-land issues contain the full public SHAs in the compare URL.
// Never infer an unknown historical target from today's branch or a green job.
function recordedTarget(issue: Issue): Pin | undefined {
  const saved = marker(issue);
  if (saved) return saved.target;
  const tag = /^- Pin: .* -> `(v\d+\.\d+\.\d+)`/m.exec(issue.body)?.[1];
  const sha =
    /open-artifacts-ai\/open-artifacts\/compare\/[0-9a-f]{40}\.\.\.([0-9a-f]{40})\)/.exec(
      issue.body,
    )?.[1];
  return tag && sha ? pinPair(`tag=${tag}\nsha=${sha}`) : undefined;
}

function inspectPins(o: Watch, main: Main, issues: Issue[], out: Observation) {
  let event: ReturnType<typeof eventEvidence>;
  try {
    event = eventEvidence(o);
  } catch (e) {
    inconclusive(o, out, "Read pin completion", e);
  }
  const latest = latestStable(o.read, PUBLIC_REPO);
  const target = {
    tag: latest.tag_name,
    sha: resolveSha(o.read, PUBLIC_REPO, latest.tag_name),
  };
  const progress = mainLink(o, main);
  const behind = compareTags(target.tag, main.pin.tag) > 0;
  if (behind && !covers(o.read, target, main.pin))
    throw new Error(
      "latest public tag does not descend from main's public pin",
    );
  if (!behind && !covers(o.read, main.pin, target))
    throw new Error("main does not cover the published tag");
  const candidate = behind
    ? inspectCandidate(o, main, target, latest.published_at ?? "")
    : undefined;
  const action = event?.input.context?.action;
  out.summary.push(
    `${progress}. Latest stable ${summaryPin(target)}.${action ? ` Lander · ${action}.` : ""}`,
  );
  if (candidate)
    out.summary.push(`Pending · ${sanitizeInlineText(candidate.failed)}`);

  for (const workflow of ["pin-bump", "pin-land"] as const) {
    const title = `pin failed: ${workflow}`;
    const issue = issues.find((i) => i.title === title);
    const failure =
      event &&
      (event.decision.action === "pinfailed" || event.input.note) &&
      event.input.workflow === workflow
        ? event
        : undefined;
    const historical = issue && recordedTarget(issue);
    if (
      !issue &&
      !failure &&
      !(candidate?.blocked && candidate.workflow === workflow)
    )
      continue;
    const ctx = failure?.input.context;
    const observed =
      ctx?.publicTag &&
      ctx.publicSha &&
      ctx.branch === landBranchOf(ctx.publicTag)
        ? { tag: ctx.publicTag, sha: ctx.publicSha }
        : undefined;
    const since =
      marker(issue)?.since ??
      issue?.created_at ??
      failure?.run.updated_at ??
      candidate?.since ??
      new Date(o.now).toISOString();
    let wanted = historical;
    // A replacement may carry forward the age only if it includes the
    // earlier target. Never downgrade an issue on a delayed event.
    for (const replacement of [observed, candidate?.target]) {
      if (!replacement || (wanted && samePin(wanted, replacement))) continue;
      if (wanted && compareTags(replacement.tag, wanted.tag) < 0) continue;
      if (wanted && !covers(o.read, replacement, wanted))
        throw new Error("replacement does not cover the blocked public pin");
      wanted = replacement;
    }
    if (wanted && covers(o.read, main.pin, wanted)) {
      if (issue)
        notice(
          out,
          issue,
          title,
          `Verified ${progress}. It covers ${summaryPin(wanted)}. Production is tracked by release.yml separately.`,
          since,
          [main.head, wanted],
          wanted,
          true,
        );
      continue;
    }
    const current =
      !observed || (wanted && samePin(observed, wanted)) ? failure : undefined;
    const failed =
      current?.input.pinLandTriage?.failedCiJobs?.[0] ??
      current?.input.failedJobs[0];
    const reason = candidate?.context
      ? candidate.failed
      : failed
        ? `${failed.name} / ${failed.failedStep ?? "unknown"}`
        : (current?.input.note ??
          candidate?.failed ??
          "pin target or ancestry unverified");
    const diff = wanted
      ? `${publicUrl}/compare/${main.pin.sha}...${wanted.sha}`
      : `${repoUrl(o)}/commits/main/PUBLIC_PIN`;
    const ci =
      (candidate?.context && candidate.ci) ??
      current?.input.pinLandTriage?.ciRunUrl ??
      candidate?.ci ??
      current?.input.runUrl ??
      `${repoUrl(o)}/actions/workflows/ci.yml`;
    const next =
      candidate?.next ??
      "Recover the exact target and verify its public ancestry before closing.";
    const separator = "\n\n### Last failure evidence\n\n";
    let details = current?.decision.body;
    if (
      workflow === "pin-land" &&
      candidate?.context &&
      (!current?.input.context ||
        current.input.context.branchHeadSha !==
          candidate.context.branchHeadSha ||
        current.input.context.ciRunId !== candidate.context.ciRunId)
    ) {
      // Current evidence is explicitly scoped to the live branch, even
      // when the original triage upload or download was lost.
      const triage = collectPinLandTriage(
        {
          repo: o.repo,
          headSha: main.head,
          context: candidate.context,
        },
        o.read,
      );
      details = formatPinLandTriageBody({
        attempt: current?.run.run_attempt ?? candidate.context.ciRunAttempt,
        runUrl: current?.input.runUrl ?? candidate.ci,
        pinLandFailedJobs: current?.input.failedJobs ?? [],
        liveOnly: !current,
        triage,
      });
    }
    // A waiting run or retest must not erase the failing job, commit range
    // and repro command. Retain one section, never the entire issue history.
    details ||= issue?.body.split(separator)[1];
    const body = blocker(o, since, reason, diff, ci, next, progress);
    notice(
      out,
      issue,
      title,
      details ? body + separator + details : body,
      since,
      [main.pin, reason, ci, next],
      wanted,
    );
  }
  if (candidate?.repair && !out.repair) out.repair = candidate.repair;
}

function inconclusive(
  o: Watch,
  out: Observation,
  what: string,
  error: unknown,
) {
  const message = error instanceof Error ? error.message : String(error);
  out.summary.push(
    blocker(
      o,
      new Date(o.now).toISOString(),
      `${what} · ${message}`,
      `${repoUrl(o)}/commits/main/PUBLIC_PIN`,
      `${repoUrl(o)}/actions`,
      "Restore the missing evidence and repeat the read. No timeout approves a pin.",
      "Inconclusive",
    ),
  );
}

export function inspect(o: Watch): Observation {
  const out: Observation = { summary: [], notices: [] };
  let main: Main;
  try {
    main = readMain(o.read, o.repo);
    out.main = main.head;
  } catch (e) {
    inconclusive(o, out, "Read main's public pin", e);
    return out;
  }
  let issues: Issue[] | undefined;
  try {
    issues = openIssues(o);
  } catch (e) {
    inconclusive(o, out, "Read blocker issues", e);
  }
  // Release recovery does not depend on the notification channel or a
  // downloadable pin artifact. Likewise a bad release read cannot close a pin.
  try {
    inspectRelease(o, main, issues ?? [], out);
  } catch (e) {
    inconclusive(o, out, "Verify release", e);
  }
  try {
    inspectPins(o, main, issues ?? [], out);
  } catch (e) {
    inconclusive(o, out, "Verify pin", e);
  }
  if (!issues) out.notices = [];
  return out;
}

// No artifact crosses a trust boundary. Only hashes of proposed operations
// cross jobs. Neither a stale output nor an input string can select a run.
export const repairKey = (out: Observation) =>
  out.repair ? hash(out.repair) : "";
export const issueKeys = (out: Observation) =>
  out.notices.filter((n) => n.changed).map((n) => n.key);

export function repair(o: Watch, expected: string, write: Exec): boolean {
  const fresh = inspect(o);
  const a = fresh.repair;
  if (!a || repairKey(fresh) !== expected) return false;
  const r = reader(o.read, o.repo);
  if (r.sha("git/ref/heads/main") !== a.main) return false;
  if ("receipt" in a) {
    gh(
      write,
      [
        "workflow",
        "run",
        `${a.kind}.yml`,
        "--repo",
        o.repo,
        "--ref",
        "main",
        "-f",
        `recovery=${a.receipt}`,
      ],
      { write: true },
    );
    return true;
  }
  if (a.kind === "ci") {
    if (
      r.sha(`git/ref/heads/${a.branch}`) !== a.head ||
      latestPinCi(r, a.branch, a.head)?.id !== a.id
    )
      return false;
  } else if (recentReleases(o)[0]?.id !== a.id) return false;
  const run = r.json<Run>(`actions/runs/${a.id}`);
  if (
    run.id !== a.id ||
    run.run_attempt !== a.attempt ||
    run.run_attempt !== 1 ||
    run.head_sha !== a.head ||
    run.head_branch !== a.branch ||
    run.path !== `.github/workflows/${a.kind}.yml` ||
    reading(run.status, run.conclusion) !== "failed" ||
    run.event !== a.event ||
    run.conclusion !== a.conclusion ||
    r.sha("git/ref/heads/main") !== a.main
  )
    return false;
  gh(
    write,
    [
      "run",
      "rerun",
      String(a.id),
      ...(a.kind === "release" ? ["--failed"] : []),
      "--repo",
      o.repo,
    ],
    { write: true },
  );
  return true;
}

export function report(
  o: Watch,
  expected: string,
  write: Exec,
  file: string,
): boolean {
  const fresh = inspect(o);
  const n = fresh.notices.find((row) => row.changed && row.key === expected);
  if (!n || reader(o.read, o.repo).sha("git/ref/heads/main") !== fresh.main)
    return false;
  // One write, including the proof and the close, so a failed comment
  // cannot leave a closed issue without evidence. Avoid shell/argv bodies.
  const path = `repos/${o.repo}/issues`;
  const proof = n.close && n.issue ? `${n.body}\n\n${n.issue.body}` : n.body;
  writeFileSync(
    file,
    JSON.stringify({
      body: proof.slice(0, 65_000),
      ...(!n.issue ? { title: n.title, labels: ["blocker"] } : {}),
      ...(n.close ? { state: "closed" } : {}),
    }),
  );
  gh(
    write,
    [
      "api",
      "-X",
      n.issue ? "PATCH" : "POST",
      n.issue ? `${path}/${n.issue.number}` : path,
      "--input",
      file,
    ],
    { write: true },
  );
  return true;
}

function need(key: string) {
  const value = process.env[key];
  if (!value) throw new Error(`missing ${key}`);
  return value;
}

function main(mode: string) {
  const repo = need("GITHUB_REPOSITORY");
  // Artifact tooling and all observation subprocesses receive only GH_TOKEN.
  const writer =
    mode === "repair" ? execWithToken(need("REPAIR_TOKEN")) : undefined;
  delete process.env.REPAIR_TOKEN;
  const o: Watch = {
    repo,
    read: execWithToken(),
    now: Date.now(),
    direct: process.env.PIN_BUMP_DIRECT === "on",
    artifact: readArtifactReal(repo),
  };
  if (process.env.GITHUB_EVENT_NAME === "workflow_run") {
    const { workflow_run: run } = JSON.parse(
      readFileSync(need("GITHUB_EVENT_PATH"), "utf8"),
    );
    if (
      !positive(run.id) ||
      !positive(run.run_attempt) ||
      run.head_branch !== "main"
    )
      throw new Error("invalid workflow_run");
    o.event = {
      workflow: workflowOf(run.path),
      id: run.id,
      attempt: run.run_attempt,
    };
  }
  if (mode === "observe") {
    const out = inspect(o);
    const summary = [
      "## Release reconciliation",
      ...out.summary,
      `Proposed repair · ${out.repair?.kind ?? "none"}\n`,
    ].join("\n\n");
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    else console.log(summary);
    if (process.env.REPORT_FILE)
      writeFileSync(process.env.REPORT_FILE, summary);
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `repair=${repairKey(out)}\nissues=${issueKeys(out).join(",")}\n`,
      );
    return;
  }
  if (mode === "report") {
    for (const key of need("ISSUE_KEYS").split(","))
      console.log(
        report(o, key, o.read, need("REPORT_FILE"))
          ? "Blocker updated"
          : "State changed",
      );
    return;
  }
  if (writer) {
    const applied = repair(o, need("REPAIR_KEY"), writer);
    console.log(
      applied ? "Requested repair" : "State changed. No repair requested.",
    );
    return;
  }
  throw new Error("usage: reconcile-release.ts observe|report|repair");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main(process.argv[2]);
