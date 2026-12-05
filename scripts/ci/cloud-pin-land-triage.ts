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

const TAG_RE = /^v(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;
const LAND_BRANCH_RE = /^pin-land\/(v\d{1,6}\.\d{1,6}\.\d{1,6})$/;
const SHA_RE = /^[0-9a-f]{40}$/;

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
};

type RawJob = {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  steps?: { name?: unknown; status?: unknown; conclusion?: unknown }[];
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

/** Picks the newest staged pin-land/vX.Y.Z branch from git/matching-refs output. */
export function pickNewestStagedBranch(
  refs: unknown,
): { branch: string; tag: string; headSha?: string } | undefined {
  if (!Array.isArray(refs)) return undefined;
  let best: { branch: string; tag: string; headSha?: string } | undefined;
  for (const item of refs as RawRef[]) {
    if (typeof item?.ref !== "string") continue;
    const branch = item.ref.replace(/^refs\/heads\//, "");
    const m = LAND_BRANCH_RE.exec(branch);
    const tag = m?.[1];
    if (!tag) continue;
    const rawSha = item.object?.sha;
    const headSha =
      typeof rawSha === "string" && SHA_RE.test(rawSha) ? rawSha : undefined;
    if (!best || compareTags(tag, best.tag) > 0) {
      best = { branch, tag, ...(headSha ? { headSha } : {}) };
    }
  }
  return best;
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

/** Builds a copy-pasteable scripts/dev-overlay.sh reproduction command. */
export function formatReproCommand(branch?: string, tag?: string): string {
  const safeBranch = branch && LAND_BRANCH_RE.test(branch) ? branch : undefined;
  const safeTag = tag && TAG_RE.test(tag) ? tag : undefined;
  if (safeBranch && safeTag) {
    return [
      `git fetch origin ${safeBranch}`,
      `git checkout ${safeBranch}`,
      `git -C "\${OA_PUBLIC_REPO:-$HOME/code/open-artifacts}" fetch origin tag ${safeTag}`,
      `scripts/dev-overlay.sh /tmp/oa-overlay-${safeTag}`,
    ].join("\n");
  }
  if (safeBranch) {
    return [
      `git fetch origin ${safeBranch}`,
      `git checkout ${safeBranch}`,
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
    input.maxCommits !== undefined && input.maxCommits > 0
      ? Math.floor(input.maxCommits)
      : DEFAULT_MAX_COMMITS;
  const jobs = input.pinLandFailedJobs.length
    ? input.pinLandFailedJobs
    : [{ name: "unknown", failedStep: "unknown" }];
  const stages = jobs
    .map((j) => `- job: ${j.name}, failed step: ${j.failedStep}`)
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
      rangeLines.push(`- Staged branch: \`${t.branch}\``);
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
      commitLines.push(`- \`${c.sha}\` ${c.title}`);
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
    const reason = t?.commitsError ? ` (${t.commitsError})` : "";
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
      ciLines.push(
        j.failedStep
          ? `- **${j.name}** (failed step: \`${j.failedStep}\`)`
          : `- **${j.name}**`,
      );
    }
  } else if (t?.ciJobsError) {
    ciLines.push(`_Unavailable (${t.ciJobsError})._`);
  } else if (t?.failedCiJobs && t.failedCiJobs.length === 0) {
    ciLines.push("_No failed CI jobs recorded on the staged pin run._");
  } else {
    ciLines.push("_Unavailable (no matching ci.yml push run found)._");
  }
  sections.push(ciLines.join("\n"));

  // 4. Copy-pasteable reproduction command
  const repro = formatReproCommand(t?.branch, t?.newPin?.tag);
  sections.push(`### Reproduce locally\n\`\`\`bash\n${repro}\n\`\`\``);

  return sections.join("\n\n");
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

/**
 * Best-effort enrichment for a failed pin-land run. Every GitHub API call is
 * isolated and fails open so this function never throws.
 */
export function collectPinLandTriage(
  opts: { repo: string; headSha: string; publicRepo?: string },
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

  // 2. Newest staged pin-land/<tag> branch and its PUBLIC_PIN.
  try {
    const refsJson = JSON.parse(
      gh(exec, [
        "api",
        `repos/${opts.repo}/git/matching-refs/heads/${LAND_PREFIX}`,
      ]),
    ) as unknown;
    const newest = pickNewestStagedBranch(refsJson);
    if (newest) {
      triage.branch = newest.branch;
      if (newest.headSha) triage.branchHeadSha = newest.headSha;
      triage.newPin = { tag: newest.tag };
      try {
        const ref = newest.headSha ?? newest.branch;
        const rawNew = gh(exec, [
          "api",
          "-H",
          "Accept: application/vnd.github.raw+json",
          `repos/${opts.repo}/contents/PUBLIC_PIN?ref=${encodeURIComponent(ref)}`,
        ]);
        const parsedNew = parsePinRef(rawNew);
        if (parsedNew) {
          triage.newPin = {
            tag: parsedNew.tag ?? newest.tag,
            ...(parsedNew.sha ? { sha: parsedNew.sha } : {}),
          };
        }
      } catch {
        // Keep tag from branch name.
      }
    }
  } catch {
    // Fail open.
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

  // 4. Failed CI jobs from the failing ci.yml push run on pin-land/<tag>.
  if (triage.branch && triage.branchHeadSha) {
    try {
      const wf = CI_WORKFLOW.split("/").pop() ?? "ci.yml";
      const runsResp = JSON.parse(
        gh(exec, [
          "api",
          `repos/${opts.repo}/actions/workflows/${wf}/runs?event=push&branch=${encodeURIComponent(triage.branch)}&head_sha=${triage.branchHeadSha}&per_page=20`,
        ]),
      ) as { workflow_runs?: unknown };
      const runs = Array.isArray(runsResp?.workflow_runs)
        ? (runsResp.workflow_runs as RawCiRun[])
            .filter(
              (r) =>
                r?.path === CI_WORKFLOW &&
                r?.event === "push" &&
                r?.head_branch === triage.branch &&
                r?.head_sha === triage.branchHeadSha &&
                typeof r?.id === "number",
            )
            .sort((a, b) => Number(b.id) - Number(a.id))
        : [];
      const ciRun = runs[0];
      if (ciRun && typeof ciRun.id === "number") {
        if (typeof ciRun.html_url === "string" && ciRun.html_url) {
          triage.ciRunUrl = ciRun.html_url;
        }
        const jobsText = gh(exec, [
          "api",
          `repos/${opts.repo}/actions/runs/${ciRun.id}/jobs?filter=latest&per_page=100`,
          "--paginate",
          "--jq",
          "{jobs: .jobs}",
        ]);
        triage.failedCiJobs = extractFailedCiJobs(parsePaginatedJobs(jobsText));
      }
    } catch (e) {
      triage.ciJobsError = shortError(e);
    }
  }

  return triage;
}
