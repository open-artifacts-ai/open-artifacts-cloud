// Structured triage report for pin-land failure issues (Phase 1 PR 5).
//
// Collects optional enrichment from GitHub (old/new PUBLIC_PIN, public commits
// in old_pin..new_pin via the compare API, and failed CI job/step names from
// the failing pin-land/<tag> ci.yml push run) and formats a markdown report
// including a copy-pasteable scripts/dev-overlay.sh reproduction command.
//
// Every enrichment call fails open: if any API call fails or returns unexpected
// data, collectPinLandTriage() still returns whatever fields succeeded and
// never throws, so the blocker issue is always opened or updated.
import { reading } from "./gh-reading.ts";
import { type Exec, gh } from "./gh-retry.ts";

export const PUBLIC_REPO = "open-artifacts-ai/open-artifacts";
export const CI_WORKFLOW = ".github/workflows/ci.yml";
export const LAND_PREFIX = "pin-land/";
export const DEFAULT_MAX_COMMITS = 25;
export const MAX_COMMITS = 25;
export const MAX_INLINE_TEXT_LENGTH = 120;
export const MAX_BODY_LENGTH = 60_000;
export const TRIAGE_CONTEXT_ARTIFACT = "pin-land-triage";
export const TRIAGE_CONTEXT_FILE = "pin-land-triage.json";

const TAG_RE = /^v(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;
const LAND_BRANCH_RE = /^pin-land\/(v\d{1,6}\.\d{1,6}\.\d{1,6})$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const HTTPS_URL_RE = /^https:\/\/[^\s]+$/;
const MAX_PRIOR_ATTEMPTS_TO_PROBE = 5;
const MAX_STAGED_BRANCHES_TO_PROBE = 5;

const TRUNCATION_NOTE =
  "\n\n_(Report truncated to fit GitHub issue body limit.)_";

export type PinRef = {
  tag?: string;
  sha?: string;
};

export type PublicCommit = {
  sha: string;
  title: string;
};

export type FailedCiJob = {
  name: string;
  failedStep?: string;
};

export type PinLandTriageContext = {
  branch?: string;
  branchHeadSha?: string;
  ciRunId?: number;
  ciRunAttempt?: number;
  ciRunUrl?: string;
};

export type PinLandTriage = {
  branch?: string;
  branchHeadSha?: string;
  oldPin?: PinRef;
  newPin?: PinRef;
  compareUrl?: string;
  commits?: PublicCommit[];
  totalCommits?: number;
  commitsError?: string;
  ciRunUrl?: string;
  failedCiJobs?: FailedCiJob[];
  ciJobsError?: string;
};

export type FormatTriageInput = {
  attempt: number;
  runUrl: string;
  pinLandFailedJobs: { name: string; failedStep: string }[];
  triage?: PinLandTriage;
  maxCommits?: number;
};

type RawRef = {
  ref?: unknown;
  object?: { sha?: unknown };
};

type RawCiRun = {
  id?: unknown;
  path?: unknown;
  event?: unknown;
  head_branch?: unknown;
  head_sha?: unknown;
  html_url?: unknown;
  status?: unknown;
  conclusion?: unknown;
  run_attempt?: unknown;
};

type RawJob = {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  steps?: { name?: unknown; status?: unknown; conclusion?: unknown }[];
};

type StagedBranch = {
  branch: string;
  tag: string;
  headSha?: string;
};

type CiLookupResult = {
  ciRunUrl?: string;
  failedCiJobs?: FailedCiJob[];
  ciJobsError?: string;
  foundFailing: boolean;
};

function tagParts(tag: string): readonly [number, number, number] | undefined {
  const m = TAG_RE.exec(tag);
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
}

/** Negative when a is older than b. */
export function compareTags(a: string, b: string): number {
  const pa = tagParts(a);
  const pb = tagParts(b);
  if (!pa || !pb) return a.localeCompare(b);
  return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
}

/** Parses tag= and sha= from PUBLIC_PIN text without throwing. */
export function parsePinRef(text: string): PinRef | undefined {
  const tagMatch = /^tag=(\S+)\s*$/m.exec(text);
  const shaMatch = /^sha=(\S+)\s*$/m.exec(text);
  const tag =
    tagMatch?.[1] && TAG_RE.test(tagMatch[1]) ? tagMatch[1] : undefined;
  const sha =
    shaMatch?.[1] && SHA_RE.test(shaMatch[1]) ? shaMatch[1] : undefined;
  if (!tag && !sha) return undefined;
  return { ...(tag ? { tag } : {}), ...(sha ? { sha } : {}) };
}

/** Parses optional JSON context recorded by the failed pin-land run. */
export function parsePinLandTriageContext(
  text: string,
): PinLandTriageContext | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const branch =
    typeof obj.branch === "string" && LAND_BRANCH_RE.test(obj.branch)
      ? obj.branch
      : undefined;
  const branchHeadSha =
    typeof obj.branchHeadSha === "string" && SHA_RE.test(obj.branchHeadSha)
      ? obj.branchHeadSha
      : undefined;
  const ciRunId =
    typeof obj.ciRunId === "number" &&
    Number.isInteger(obj.ciRunId) &&
    obj.ciRunId >= 1
      ? obj.ciRunId
      : undefined;
  const ciRunAttempt =
    typeof obj.ciRunAttempt === "number" &&
    Number.isInteger(obj.ciRunAttempt) &&
    obj.ciRunAttempt >= 1
      ? obj.ciRunAttempt
      : undefined;
  const ciRunUrl =
    typeof obj.ciRunUrl === "string" && HTTPS_URL_RE.test(obj.ciRunUrl.trim())
      ? obj.ciRunUrl.trim()
      : undefined;
  if (!branch && !branchHeadSha && !ciRunId && !ciRunAttempt && !ciRunUrl) {
    return undefined;
  }
  return {
    ...(branch ? { branch } : {}),
    ...(branchHeadSha ? { branchHeadSha } : {}),
    ...(ciRunId !== undefined ? { ciRunId } : {}),
    ...(ciRunAttempt !== undefined ? { ciRunAttempt } : {}),
    ...(ciRunUrl ? { ciRunUrl } : {}),
  };
}

/** Lists valid staged pin-land/vX.Y.Z branches sorted newest-first. */
function listStagedBranches(refs: unknown): StagedBranch[] {
  if (!Array.isArray(refs)) return [];
  const out: StagedBranch[] = [];
  for (const item of refs as RawRef[]) {
    if (typeof item?.ref !== "string") continue;
    const branch = item.ref.replace(/^refs\/heads\//, "");
    const m = LAND_BRANCH_RE.exec(branch);
    const tag = m?.[1];
    if (!tag) continue;
    const rawSha = item.object?.sha;
    const headSha =
      typeof rawSha === "string" && SHA_RE.test(rawSha) ? rawSha : undefined;
    out.push({ branch, tag, ...(headSha ? { headSha } : {}) });
  }
  out.sort((a, b) => compareTags(b.tag, a.tag));
  return out;
}

/** Picks the newest staged pin-land/vX.Y.Z branch from git/matching-refs output. */
export function pickNewestStagedBranch(
  refs: unknown,
): { branch: string; tag: string; headSha?: string } | undefined {
  return listStagedBranches(refs)[0];
}

/** Extracts commit short SHAs and first-line titles from a GitHub compare response. */
export function extractPublicCommits(data: unknown): {
  commits: PublicCommit[];
  totalCommits: number;
  compareUrl?: string;
} {
  if (!data || typeof data !== "object") {
    return { commits: [], totalCommits: 0 };
  }
  const obj = data as {
    commits?: unknown;
    total_commits?: unknown;
    html_url?: unknown;
  };
  const commits: PublicCommit[] = [];
  if (Array.isArray(obj.commits)) {
    for (const c of obj.commits) {
      if (!c || typeof c !== "object") continue;
      const entry = c as { sha?: unknown; commit?: { message?: unknown } };
      const rawSha = typeof entry.sha === "string" ? entry.sha.trim() : "";
      const sha = rawSha ? rawSha.slice(0, 7) : "unknown";
      const rawMsg =
        typeof entry.commit?.message === "string" ? entry.commit.message : "";
      const title =
        rawMsg
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0) ?? "(no commit message)";
      commits.push({ sha, title });
    }
  }
  const totalCommits =
    typeof obj.total_commits === "number" &&
    Number.isFinite(obj.total_commits) &&
    obj.total_commits >= commits.length
      ? obj.total_commits
      : commits.length;
  const compareUrl =
    typeof obj.html_url === "string" && obj.html_url.trim()
      ? obj.html_url.trim()
      : undefined;
  return {
    commits,
    totalCommits,
    ...(compareUrl ? { compareUrl } : {}),
  };
}

/** Extracts failed jobs and their first failed step (if available) from a jobs list. */
export function extractFailedCiJobs(jobs: unknown): FailedCiJob[] {
  if (!Array.isArray(jobs)) return [];
  const out: FailedCiJob[] = [];
  for (const raw of jobs as RawJob[]) {
    if (!raw || typeof raw !== "object") continue;
    if (reading(raw.status, raw.conclusion) !== "failed") continue;
    const name =
      typeof raw.name === "string" && raw.name ? raw.name : "unknown";
    const failedStepObj = Array.isArray(raw.steps)
      ? raw.steps.find((s) => reading(s?.status, s?.conclusion) === "failed")
      : undefined;
    const failedStep =
      typeof failedStepObj?.name === "string" && failedStepObj.name
        ? failedStepObj.name
        : undefined;
    out.push({ name, ...(failedStep ? { failedStep } : {}) });
  }
  return out;
}

function collapseSingleLine(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += " ";
    } else {
      out += raw[i];
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, Math.max(0, maxLen));
  return `${text.slice(0, maxLen - 3).trimEnd()}...`;
}

/**
 * Sanitizes untrusted strings into bounded, single-line literal Markdown text:
 * collapses newlines/tabs/control chars to spaces, caps length, neutralizes
 * @mentions with a zero-width space, and escapes Markdown syntax characters.
 */
export function sanitizeInlineText(
  raw: string,
  maxLen = MAX_INLINE_TEXT_LENGTH,
): string {
  const collapsed = collapseSingleLine(raw);
  if (!collapsed) return "unknown";
  const bounded = truncateText(collapsed, maxLen);
  return bounded.replace(/@/g, "@\u200b").replace(/([\\`*_[\]<>~|#])/g, "\\$1");
}

/**
 * Sanitizes untrusted strings for safe inclusion inside inline code spans
 * (where backslash escapes do not apply): collapses control chars, replaces
 * backticks, neutralizes @mentions, and bounds length.
 */
export function sanitizeCodeSpan(
  raw: string,
  maxLen = MAX_INLINE_TEXT_LENGTH,
): string {
  const collapsed = collapseSingleLine(raw);
  if (!collapsed) return "unknown";
  const cleaned = collapsed.replace(/`/g, "'").replace(/@/g, "@\u200b");
  return truncateText(cleaned, maxLen);
}

/** Builds a copy-pasteable scripts/dev-overlay.sh reproduction command. */
export function formatReproCommand(
  branch?: string,
  tag?: string,
  sha?: string,
): string {
  const safeBranch = branch && LAND_BRANCH_RE.test(branch) ? branch : undefined;
  const safeTag = tag && TAG_RE.test(tag) ? tag : undefined;
  const safeSha = sha && SHA_RE.test(sha) ? sha : undefined;
  const checkoutTarget = safeSha ?? "FETCH_HEAD";
  if (safeBranch && safeTag) {
    return [
      `git fetch origin ${safeBranch}`,
      `git checkout --detach ${checkoutTarget}`,
      `git -C "\${OA_PUBLIC_REPO:-$HOME/code/open-artifacts}" fetch origin tag ${safeTag}`,
      `scripts/dev-overlay.sh /tmp/oa-overlay-${safeTag}`,
    ].join("\n");
  }
  if (safeBranch) {
    return [
      `git fetch origin ${safeBranch}`,
      `git checkout --detach ${checkoutTarget}`,
      "scripts/dev-overlay.sh /tmp/oa-overlay",
    ].join("\n");
  }
  if (safeTag) {
    return [
      `git -C "\${OA_PUBLIC_REPO:-$HOME/code/open-artifacts}" fetch origin tag ${safeTag}`,
      `scripts/dev-overlay.sh /tmp/oa-overlay-${safeTag}`,
    ].join("\n");
  }
  return ["git fetch origin", "scripts/dev-overlay.sh /tmp/oa-overlay"].join(
    "\n",
  );
}

function formatPinEndpoint(pin?: PinRef): string {
  if (!pin || (!pin.tag && !pin.sha)) return "unknown";
  if (pin.tag && pin.sha) return `\`${pin.tag}\` (\`${pin.sha.slice(0, 7)}\`)`;
  if (pin.tag) return `\`${pin.tag}\``;
  return `\`${(pin.sha ?? "").slice(0, 7)}\``;
}

function shortPinRange(oldPin?: PinRef, newPin?: PinRef): string | undefined {
  const left = oldPin?.tag ?? oldPin?.sha?.slice(0, 7);
  const right = newPin?.tag ?? newPin?.sha?.slice(0, 7);
  if (!left || !right) return undefined;
  return `${left}..${right}`;
}

/** Pure formatter for the pin-land failure blocker issue body. */
export function formatPinLandTriageBody(input: FormatTriageInput): string {
  const maxCommits =
    input.maxCommits !== undefined &&
    Number.isFinite(input.maxCommits) &&
    input.maxCommits > 0
      ? Math.min(Math.floor(input.maxCommits), MAX_COMMITS)
      : DEFAULT_MAX_COMMITS;
  const jobs = input.pinLandFailedJobs.length
    ? input.pinLandFailedJobs
    : [{ name: "unknown", failedStep: "unknown" }];
  const stages = jobs
    .map(
      (j) =>
        `- job: ${sanitizeInlineText(j.name)}, failed step: ${sanitizeInlineText(j.failedStep)}`,
    )
    .join("\n");

  const t = input.triage;
  const sections: string[] = [
    `pin-land failed (attempt ${input.attempt}); nothing is rerun. A person picks it up.`,
    `${stages}\nrun: ${input.runUrl}`,
  ];

  // 1. Pin range
  const rangeLines: string[] = ["### Pin range"];
  if (t?.oldPin || t?.newPin) {
    const rangeStr = shortPinRange(t.oldPin, t.newPin);
    const compareLink = t.compareUrl ? ` ([compare](${t.compareUrl}))` : "";
    rangeLines.push(
      `- Pin: ${formatPinEndpoint(t.oldPin)} -> ${formatPinEndpoint(t.newPin)}`,
    );
    if (rangeStr) {
      rangeLines.push(`- Range: \`${rangeStr}\`${compareLink}`);
    } else if (t.compareUrl) {
      rangeLines.push(`- Compare: ${t.compareUrl}`);
    }
    if (t.branch) {
      rangeLines.push(`- Staged branch: \`${sanitizeCodeSpan(t.branch)}\``);
    }
  } else {
    rangeLines.push("_Unavailable (could not read old/new pin refs)._");
  }
  sections.push(rangeLines.join("\n"));

  // 2. Public commits / PR titles
  const commitLines: string[] = ["### Public commits in range"];
  if (t?.commits && t.commits.length > 0) {
    const shown = t.commits.slice(0, maxCommits);
    for (const c of shown) {
      commitLines.push(
        `- \`${sanitizeCodeSpan(c.sha, 40)}\` ${sanitizeInlineText(c.title)}`,
      );
    }
    const total = Math.max(
      t.totalCommits ?? t.commits.length,
      t.commits.length,
    );
    const remaining = total - shown.length;
    if (remaining > 0) {
      const moreLink = t.compareUrl ? ` ([full diff](${t.compareUrl}))` : "";
      commitLines.push(`- _+${remaining} more_${moreLink}`);
    }
  } else if (t?.commits && t.commits.length === 0) {
    commitLines.push("_No public commits in range._");
  } else {
    const reason = t?.commitsError
      ? ` (${sanitizeInlineText(t.commitsError)})`
      : "";
    commitLines.push(`_Unavailable${reason}._`);
  }
  sections.push(commitLines.join("\n"));

  // 3. Failed CI jobs from the failing pin-land CI run
  const ciLines: string[] = ["### Failed pin-land CI jobs"];
  if (t?.ciRunUrl) {
    ciLines.push(`CI run: ${t.ciRunUrl}`);
  }
  if (t?.failedCiJobs && t.failedCiJobs.length > 0) {
    for (const j of t.failedCiJobs) {
      const jobName = sanitizeInlineText(j.name);
      ciLines.push(
        j.failedStep
          ? `- **${jobName}** (failed step: \`${sanitizeCodeSpan(j.failedStep)}\`)`
          : `- **${jobName}**`,
      );
    }
  } else if (t?.ciJobsError) {
    ciLines.push(`_Unavailable (${sanitizeInlineText(t.ciJobsError)})._`);
  } else if (t?.failedCiJobs && t.failedCiJobs.length === 0) {
    ciLines.push("_No failed CI jobs recorded on the staged pin run._");
  } else {
    ciLines.push("_Unavailable (no matching ci.yml push run found)._");
  }
  sections.push(ciLines.join("\n"));

  // 4. Copy-pasteable reproduction command
  const repro = formatReproCommand(t?.branch, t?.newPin?.tag, t?.branchHeadSha);
  sections.push(`### Reproduce locally\n\`\`\`bash\n${repro}\n\`\`\``);

  let body = sections.join("\n\n");
  if (body.length > MAX_BODY_LENGTH) {
    const fenceClose = "\n```";
    const budget = MAX_BODY_LENGTH - TRUNCATION_NOTE.length - fenceClose.length;
    let prefix = body.slice(0, Math.max(0, budget)).trimEnd();
    const fenceCount = (prefix.match(/```/g) ?? []).length;
    if (fenceCount % 2 === 1) {
      prefix += fenceClose;
    }
    body = `${prefix}${TRUNCATION_NOTE}`;
  }
  return body;
}

function shortError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.split(/\r?\n/)[0]?.trim().slice(0, 160) || "unknown error";
}

function parsePaginatedJobs(text: string): RawJob[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const jobs: RawJob[] = [];
  for (const page of trimmed.split(/\n(?=\{)/)) {
    const parsed = JSON.parse(page) as { jobs?: unknown };
    if (Array.isArray(parsed?.jobs)) {
      jobs.push(...(parsed.jobs as RawJob[]));
    }
  }
  return jobs;
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined;
}

function fetchJobsForRunAttempt(
  repo: string,
  runId: number,
  attempt: number | undefined,
  exec: Exec,
): RawJob[] {
  const path =
    attempt !== undefined
      ? `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`
      : `repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`;
  const jobsText = gh(exec, [
    "api",
    path,
    "--paginate",
    "--jq",
    "{jobs: .jobs}",
  ]);
  return parsePaginatedJobs(jobsText);
}

/**
 * Looks up the failing ci.yml push run & attempt on a staged branch/SHA.
 * Prefers a currently failing run; if all runs on this SHA are now green,
 * probes prior attempts of rerun runs so a later green rerun does not erase
 * the failed attempt's evidence.
 */
function lookupFailingCiRun(
  repo: string,
  branch: string,
  headSha: string,
  exec: Exec,
): CiLookupResult {
  try {
    const wf = CI_WORKFLOW.split("/").pop() ?? "ci.yml";
    const runsResp = JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/actions/workflows/${wf}/runs?event=push&branch=${encodeURIComponent(branch)}&head_sha=${headSha}&per_page=20`,
      ]),
    ) as { workflow_runs?: unknown };
    const runs = Array.isArray(runsResp?.workflow_runs)
      ? (runsResp.workflow_runs as RawCiRun[])
          .filter(
            (r) =>
              r?.path === CI_WORKFLOW &&
              r?.event === "push" &&
              r?.head_branch === branch &&
              r?.head_sha === headSha &&
              typeof r?.id === "number",
          )
          .sort((a, b) => Number(b.id) - Number(a.id))
      : [];

    // 1. Prefer the newest run whose latest state is failed.
    const failedRun = runs.find(
      (r) => reading(r.status, r.conclusion) === "failed",
    );
    if (failedRun && typeof failedRun.id === "number") {
      const ciRunUrl =
        typeof failedRun.html_url === "string" && failedRun.html_url
          ? failedRun.html_url
          : undefined;
      const attempt = positiveInt(failedRun.run_attempt);
      try {
        const failedCiJobs = extractFailedCiJobs(
          fetchJobsForRunAttempt(repo, failedRun.id, attempt, exec),
        );
        return {
          ...(ciRunUrl ? { ciRunUrl } : {}),
          failedCiJobs,
          foundFailing: true,
        };
      } catch (e) {
        return {
          ...(ciRunUrl ? { ciRunUrl } : {}),
          ciJobsError: shortError(e),
          foundFailing: true,
        };
      }
    }

    // 2. A failing run may have been rerun to green: probe prior attempts.
    for (const r of runs) {
      if (typeof r.id !== "number") continue;
      const latestAttempt = positiveInt(r.run_attempt);
      if (!latestAttempt || latestAttempt <= 1) continue;
      const minAttempt = Math.max(
        1,
        latestAttempt - MAX_PRIOR_ATTEMPTS_TO_PROBE,
      );
      for (let attempt = latestAttempt - 1; attempt >= minAttempt; attempt--) {
        try {
          const failedCiJobs = extractFailedCiJobs(
            fetchJobsForRunAttempt(repo, r.id, attempt, exec),
          );
          if (failedCiJobs.length > 0) {
            const ciRunUrl =
              typeof r.html_url === "string" && r.html_url
                ? r.html_url
                : undefined;
            return {
              ...(ciRunUrl ? { ciRunUrl } : {}),
              failedCiJobs,
              foundFailing: true,
            };
          }
        } catch {
          // Keep probing older attempts.
        }
      }
    }

    return { foundFailing: false };
  } catch (e) {
    return { ciJobsError: shortError(e), foundFailing: false };
  }
}

/**
 * Best-effort enrichment for a failed pin-land run. Every GitHub API call is
 * isolated and fails open so this function never throws.
 */
export function collectPinLandTriage(
  opts: {
    repo: string;
    headSha: string;
    publicRepo?: string;
    context?: PinLandTriageContext;
  },
  exec: Exec,
): PinLandTriage {
  const publicRepo = opts.publicRepo ?? PUBLIC_REPO;
  const triage: PinLandTriage = {};

  // 1. Old pin on main (the commit pin-land ran at).
  try {
    const rawOld = gh(exec, [
      "api",
      "-H",
      "Accept: application/vnd.github.raw+json",
      `repos/${opts.repo}/contents/PUBLIC_PIN?ref=${opts.headSha}`,
    ]);
    const oldPin = parsePinRef(rawOld);
    if (oldPin) triage.oldPin = oldPin;
  } catch {
    // Fail open.
  }

  // 2. Target staged pin-land/<tag> branch and its PUBLIC_PIN.
  // Prefer the exact branch/SHA recorded by the failed pin-land run so a newer
  // pin staged later cannot overwrite this failure's evidence.
  let selected: StagedBranch | undefined;
  let cachedCi: CiLookupResult | undefined;

  const ctxBranch =
    opts.context?.branch && LAND_BRANCH_RE.test(opts.context.branch)
      ? opts.context.branch
      : undefined;
  const ctxHeadSha =
    opts.context?.branchHeadSha && SHA_RE.test(opts.context.branchHeadSha)
      ? opts.context.branchHeadSha
      : undefined;

  if (ctxBranch) {
    const tag = LAND_BRANCH_RE.exec(ctxBranch)?.[1];
    if (tag) {
      let headSha = ctxHeadSha;
      if (!headSha) {
        try {
          const refsJson = JSON.parse(
            gh(exec, [
              "api",
              `repos/${opts.repo}/git/matching-refs/heads/${ctxBranch}`,
            ]),
          ) as unknown;
          headSha = listStagedBranches(refsJson).find(
            (b) => b.branch === ctxBranch,
          )?.headSha;
        } catch {
          // Fail open.
        }
      }
      selected = {
        branch: ctxBranch,
        tag,
        ...(headSha ? { headSha } : {}),
      };
    }
  } else {
    try {
      const refsJson = JSON.parse(
        gh(exec, [
          "api",
          `repos/${opts.repo}/git/matching-refs/heads/${LAND_PREFIX}`,
        ]),
      ) as unknown;
      const staged = listStagedBranches(refsJson);
      if (staged.length === 1) {
        selected = staged[0];
      } else if (staged.length > 1) {
        // When multiple staged pins exist without explicit context, prefer the
        // newest staged branch that actually has a failing CI run/attempt.
        for (const candidate of staged.slice(0, MAX_STAGED_BRANCHES_TO_PROBE)) {
          if (!candidate.headSha) continue;
          const ci = lookupFailingCiRun(
            opts.repo,
            candidate.branch,
            candidate.headSha,
            exec,
          );
          if (ci.foundFailing) {
            selected = candidate;
            cachedCi = ci;
            break;
          }
        }
        if (!selected) {
          selected = staged[0];
        }
      }
    } catch {
      // Fail open.
    }
  }

  if (selected) {
    triage.branch = selected.branch;
    if (selected.headSha) triage.branchHeadSha = selected.headSha;
    triage.newPin = { tag: selected.tag };
    try {
      const ref = selected.headSha ?? selected.branch;
      const rawNew = gh(exec, [
        "api",
        "-H",
        "Accept: application/vnd.github.raw+json",
        `repos/${opts.repo}/contents/PUBLIC_PIN?ref=${encodeURIComponent(ref)}`,
      ]);
      const parsedNew = parsePinRef(rawNew);
      if (parsedNew) {
        triage.newPin = {
          tag: parsedNew.tag ?? selected.tag,
          ...(parsedNew.sha ? { sha: parsedNew.sha } : {}),
        };
      }
    } catch {
      // Keep tag from branch name.
    }
  }

  // 3. Public commits between oldPin and newPin via GitHub compare API.
  const baseRef = triage.oldPin?.sha ?? triage.oldPin?.tag;
  const headRef = triage.newPin?.sha ?? triage.newPin?.tag;
  if (baseRef && headRef) {
    try {
      const compareJson = JSON.parse(
        gh(exec, [
          "api",
          `repos/${publicRepo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headRef)}`,
        ]),
      ) as unknown;
      const extracted = extractPublicCommits(compareJson);
      triage.commits = extracted.commits;
      triage.totalCommits = extracted.totalCommits;
      if (extracted.compareUrl) triage.compareUrl = extracted.compareUrl;
    } catch (e) {
      triage.commitsError = shortError(e);
    }
  }

  // 4. Failed CI jobs from the failing ci.yml push run & attempt.
  const ctxRunId = positiveInt(opts.context?.ciRunId);
  const ctxRunAttempt = positiveInt(opts.context?.ciRunAttempt);
  if (ctxRunId !== undefined) {
    triage.ciRunUrl =
      opts.context?.ciRunUrl ??
      `https://github.com/${opts.repo}/actions/runs/${ctxRunId}`;
    try {
      triage.failedCiJobs = extractFailedCiJobs(
        fetchJobsForRunAttempt(opts.repo, ctxRunId, ctxRunAttempt, exec),
      );
    } catch (e) {
      triage.ciJobsError = shortError(e);
    }
  } else if (cachedCi) {
    if (cachedCi.ciRunUrl) triage.ciRunUrl = cachedCi.ciRunUrl;
    if (cachedCi.failedCiJobs) triage.failedCiJobs = cachedCi.failedCiJobs;
    if (cachedCi.ciJobsError) triage.ciJobsError = cachedCi.ciJobsError;
  } else if (triage.branch && triage.branchHeadSha) {
    const ci = lookupFailingCiRun(
      opts.repo,
      triage.branch,
      triage.branchHeadSha,
      exec,
    );
    if (ci.ciRunUrl) triage.ciRunUrl = ci.ciRunUrl;
    if (ci.failedCiJobs) triage.failedCiJobs = ci.failedCiJobs;
    if (ci.ciJobsError) triage.ciJobsError = ci.ciJobsError;
  }

  return triage;
}
