import {
  type ControlStats,
  controlSummary,
  EDGE_PREFIX,
  nearSummary,
} from "./edge-probe.ts";
import { NET_CODES } from "./fetch-timeout.ts";
// Proof levels and the gate rule (the Manager's): every case reports exactly
// one level, and the gate passes only when EVERY case is "pass". staging-only,
// not-applicable, unproven-live and infra never count as a pass, and neither
// do a skipped test, an empty run or an error outside a test. "infra" is a
// case (or its setup) that failed only on "infra: " errors (a setup publish or
// a settle wait that ran out of time): no red-line verdict, never green.
// "blocked" is a case that didn't run because one it needs failed: its reason
// names that root, so one failure reads as one failure. Never green either.

export const LEVELS = [
  "pass",
  "fail",
  "staging-only",
  "not-applicable",
  "unproven-live",
  "infra",
  // Not run: a case it depends on didn't pass. Never a pass.
  "blocked",
] as const;
export type Level = (typeof LEVELS)[number];

export interface CaseResult {
  name: string;
  file?: string;
  level: Level;
  /** Why a case isn't a pass (never a secret or a response body). */
  reason?: string;
  /** What a pass rests on when it isn't the real thing, e.g. "Turnstile test key". */
  label?: string;
  /** What happened on the way, level unchanged, e.g. a retried setup GET (src/notes.ts). */
  notes?: string[];
  /** Where crossCheck/crossWrite failed, when they know (src/refused.ts LegInfo). */
  leg?: string;
  host?: string;
  expected?: string;
  actual?: string;
  /**
   * A setup hook's infra result (setupHookCase): the file and the cases its
   * refusal kept from running, which the manifest then counts as run.
   */
  blocked?: { file: string; cases: string[] };
  /**
   * A file's own error outside any test (src/reporter.ts "<file>: module
   * error"): not a case, so the manifest never lists it and keeps its level
   * (infra when every error is infra, else fail).
   */
  moduleError?: true;
  /**
   * Set only on an infra case whose every error got no answer at all: a
   * transport drop (a socket code in NET_CODES, no status line, no frame).
   * Read by src/rerun.ts, which reruns the whole gate once when every failed
   * case has it. Never set on a timeout, an abort or anything that got a reply.
   */
  noAnswer?: true;
}

/**
 * Why an inventory case is unproven. In a laptop capture run
 * (REDLINE_CAPTURE_RUN=1, scripts/signin-capture.ts) the inventory bearer is
 * a GitHub OIDC JWT the redline job mints, so the case is CI-only; never a pass either way.
 */
export function noInventoryReason(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.REDLINE_CAPTURE_RUN === "1"
    ? "CI-only (not-local): the inventory bearer is a GitHub OIDC JWT only the redline job mints, so a laptop capture run can't prove this case"
    : "no inventory configured (REDLINE_STG_INVENTORY_URL and its OIDC JWT)";
}

/** Longest reason kept in the report (redacted first, then cut). */
export const MAX_REASON = 600;

/**
 * An error message made safe for the report: OAuth codes, states, nonces,
 * cookies, bearer and ID tokens, emails and any long opaque value are
 * replaced; what's left names the leg, the install, statuses and paths.
 */
/** Secret-bearing parameter names, after `=` (and, for the OAuth ones, `:`). */
const EQ_KEYS =
  "code|state|bstate|nonce|login_hint|code_challenge|code_verifier|id_token|access_token|refresh_token|client_secret|token|key|sig|as";
const COLON_KEYS =
  "code|state|bstate|nonce|login_hint|code_challenge|code_verifier|id_token|access_token|refresh_token|client_secret";
const VALUE = `[^&\\s)"',;}\\]]+`;

export function redactReason(s: string, max = MAX_REASON): string {
  let out = s
    // Percent-encoded separators first, so encoded values match below.
    .replace(/%40/gi, "@")
    .replace(/%2F/gi, "/")
    .replace(/%3A/gi, ":")
    .replace(/%3D/gi, "=")
    .replace(/%22/gi, '"')
    .replace(/%2B/gi, "+")
    // Every Cookie / Set-Cookie value (names kept).
    .replace(
      /\b(set-cookie|cookie)(\s*:\s*)([^\n|]*)/gi,
      (_m, h, sep, v) =>
        `${h}${sep}${String(v).replace(/([^=;\s,]+)=([^;,]*)/g, "$1=[redacted]")}`,
    )
    .replace(
      /\b((?:__Host-|__Secure-)[A-Za-z0-9_.-]*|oa_[A-Za-z0-9_]*)=[^;\s,)"']*/g,
      "$1=[redacted]",
    )
    .replace(
      new RegExp(
        `((?:^|[?&;\\s(",{'\\[])"?(?:${EQ_KEYS})"?\\s*=\\s*"?)${VALUE}`,
        "gi",
      ),
      "$1[redacted]",
    )
    .replace(
      new RegExp(
        `((?:^|[?&;\\s(",{'\\[])"?(?:${COLON_KEYS})"?\\s*:\\s*"?)${VALUE}`,
        "gi",
      ),
      "$1[redacted]",
    )
    // "nonce 9fK2_aB3cD": a key, a space, then a token-like value (has a digit).
    .replace(
      /\b(nonce|state|bstate|code|login_hint)\s+(?=[A-Za-z0-9_./-]*\d)[A-Za-z0-9_./-]{8,}/gi,
      "$1 [redacted]",
    )
    .replace(/\b(Bearer|Basic)\s+[^\s,;)"']+/gi, "$1 [redacted]")
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g,
      "[token]",
    )
    // Google access and refresh tokens, at any length.
    .replace(/\bya29\.[A-Za-z0-9_.-]*/g, "[token]")
    .replace(/(^|[^A-Za-z0-9/])1\/\/[A-Za-z0-9_.-]*/g, "$1[token]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b4\/[A-Za-z0-9_-]{4,}/g, "[code]")
    .replace(/\br1\.[A-Za-z0-9_.-]+/g, "r1.[redacted]")
    .replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > max) out = `${out.slice(0, max - 1)}…`;
  return out;
}

/** What a failure records: its first error, redacted (plus how many more). */
export function failReason(errors: readonly { message?: unknown }[]): string {
  const msgs = errors
    .map((e) => String(e?.message ?? "").trim())
    .filter((m) => m !== "");
  if (msgs.length === 0) return "failed (no error message)";
  const more = msgs.length > 1 ? ` (+${msgs.length - 1} more errors)` : "";
  return `${redactReason(msgs[0] as string)}${more}`;
}

/** The leg fields src/refused.ts attaches to an error, redacted, if any. */
export function legOf(errors: readonly unknown[]): Partial<CaseResult> {
  const r = (errors[0] as { redline?: Record<string, unknown> } | undefined)
    ?.redline;
  if (!r || typeof r !== "object") return {};
  const out: Partial<CaseResult> = {};
  for (const k of ["leg", "host", "expected", "actual"] as const)
    if (typeof r[k] === "string" && r[k] !== "")
      out[k] = redactReason(r[k] as string, 300);
  return out;
}

/** Route coverage against public's route-policy-table.ts: reported, never fails the gate. */
export interface RouteCoverage {
  total: number;
  probed: number;
  denyOnly: number;
  dropped: number;
  uncovered: string[];
  byDropWhy: Partial<Record<string, string[]>>;
}

export interface Report {
  mode: string;
  finishedAt: string;
  total: number;
  counts: Record<Level, number>;
  /** Every case that isn't "pass", by name. */
  nonPass: CaseResult[];
  cases: CaseResult[];
  gate: { passed: boolean; reason: string };
  /** Route coverage against public's route-policy-table.ts (report only; never fails the gate). */
  coverage?: RouteCoverage;
  /** Accepted because this run was scheduled; never on a candidate. By name. */
  nightlyOnly?: string[];
  /** What this run ran against (the reporter): what combine() matches verdicts to. */
  binding?: RunBinding;
  /** Set by combine(): the capture run whose verdicts replaced the ID-token cases. */
  combined?: { runNonce: string; verdictsFinishedAt: number };
  /** Notes recorded outside any test (beforeAll), by file. */
  fileNotes?: { file: string; note: string }[];
  /** Evidence only, never a verdict: what the orchestrator's edge control probe saw (src/edge-probe.ts). */
  edge?: { control?: ControlStats };
  /** Set on the second run's report when the first one dropped connections only (src/rerun.ts). */
  rerun?: RerunNote;
}

/** What the second run's report says about the first (src/rerun.ts). */
export interface RerunNote {
  /** The first run's failed cases, each one a dropped connection. */
  dropped: string[];
  /** The first run's report file, kept beside this one. */
  firstReport: string;
}

export interface RunBinding {
  installs: { a: string; b: string };
  versions: { a: string; b: string };
  suiteSha: string;
}

/** What a live case attaches to its task meta to report a non-pass level. */
export interface ProofMeta {
  level: Exclude<Level, "pass" | "fail" | "infra">;
  reason: string;
}

/** The minimum of a vitest test context `proof` needs. */
export interface TaskLike {
  task: { meta: object };
}

/**
 * Marks a running case as staging-only, not-applicable or unproven-live. The
 * case then returns without asserting; vitest counts it passed, the report
 * (and the gate) don't.
 */
export function proof(
  ctx: TaskLike,
  level: ProofMeta["level"],
  reason: string,
): void {
  (ctx.task.meta as { redline?: ProofMeta }).redline = { level, reason };
}

/**
 * Labels a running case (its level is unchanged), so the report says what its
 * result rests on, e.g. "Turnstile test key" for code sign-in on installs
 * running Cloudflare's always-pass test secret.
 */
export function label(ctx: TaskLike, text: string): void {
  (ctx.task.meta as { redlineLabel?: string }).redlineLabel = text;
}

/** The run summary's line, from every note the run kept. */
export function resetSummary(notes: readonly string[]): string | undefined {
  const resets = notes.filter((n) => n.startsWith("reset: "));
  let requests = 0;
  let fresh = 0;
  for (const n of notes) {
    const m = /^connections: (\d+) requests, (\d+) on new sockets$/.exec(n);
    if (m) {
      requests += Number(m[1]);
      fresh += Number(m[2]);
    }
  }
  if (!resets.length && !requests) return undefined;
  const reused = resets.filter((n) => n.includes("reused socket")).length;
  // Request-level retries (src/transport.ts): counted, so a flaky link shows.
  const retried = notes.filter((n) => n.startsWith(RETRIED_REQUEST_PREFIX));
  const recovered = retried.filter((n) => n.endsWith(RECOVERED_SUFFIX)).length;
  return `Resets: ${resets.length} (${reused} on reused sockets), of ${requests} requests (${fresh} on new sockets); retried ${retried.length}, recovered ${recovered}`;
}

/** `Edge: IAD 2310, EWR 150`: the edge locations the responses came from, from every file's edge note. */
export function edgeSummary(notes: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const n of notes) {
    if (!n.startsWith(EDGE_PREFIX)) continue;
    for (const part of n.slice(EDGE_PREFIX.length).split(", ")) {
      const m = /^([A-Z]{3}) (\d+)$/.exec(part);
      if (m)
        counts.set(
          m[1] as string,
          (counts.get(m[1] as string) ?? 0) + Number(m[2]),
        );
    }
  }
  if (!counts.size) return undefined;
  return `Edge: ${[...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([c, k]) => `${c} ${k}`)
    .join(", ")}`;
}

/** A request retried once on a new socket (src/transport.ts). */
export const RETRIED_REQUEST_PREFIX = "request retried: ";
/** The end of that note when the retry got a response. */
export const RECOVERED_SUFFIX = "; recovered on a new socket";

/** The notes src/notes.ts put on a task's (or a file's) meta, redacted. */
export function notesOf(meta: object | undefined): string[] {
  const n = (meta as { redlineNotes?: unknown } | undefined)?.redlineNotes;
  return Array.isArray(n)
    ? n
        .filter((x): x is string => typeof x === "string" && x !== "")
        .map((x) => redactReason(x, 300))
    : [];
}

/** The label `label()` set on a task's meta, if any. */
export function labelOf(meta: object | undefined): string | undefined {
  const l = (meta as { redlineLabel?: unknown } | undefined)?.redlineLabel;
  return typeof l === "string" && l !== "" ? l : undefined;
}

/** The prefix of an error that is infra, not a red-line verdict (InfraError). */
export const INFRA_PREFIX = "infra: ";

/**
 * The start of a setup hook's InfraError (src/http.ts SetupHookError):
 * "infra: setup <hook> <reason>", the reason a fixed enum word.
 */
export const SETUP_HOOK_RE =
  /^infra: setup (\/__test\/[\w/-]+) ([a-z_]+)(?=\s|$)/;

/** "infra: setup <hook> <reason>" when `infra` is a setup hook's error, else undefined. */
export function setupHookName(infra: string | undefined): string | undefined {
  const m = infra ? SETUP_HOOK_RE.exec(infra) : null;
  return m ? `infra: setup ${m[1]} ${m[2]}` : undefined;
}

/**
 * The one infra result for every case of `file` a setup hook's refusal kept
 * from running (instead of one result per case).
 */
export function setupHookCase(
  name: string,
  infras: readonly string[],
  file: string,
  cases: string[],
): CaseResult {
  const drop = infras.length > 0 && infras.every(isNoAnswerMessage);
  // Every distinct infra message behind it, the hook's first.
  const all = [...new Set(infras)].join("; ");
  return {
    name,
    level: "infra",
    reason: `${redactReason(all)}; ${cases.length} case(s) in ${file} did not run`,
    blocked: { file, cases: [...cases] },
    ...(drop ? { noAnswer: true as const } : {}),
  };
}

/**
 * Where src/transport.ts puts its infra reason on a fetch error that got no
 * HTTP response (#1133). The error itself is unchanged (callers still read
 * its message and cause), and vitest keeps the property when it serializes
 * the error for the reporter.
 */
export const NO_RESPONSE_KEY = "redlineNoResponse";

/** An error's infra reason: its "infra: " message, or a no-response tag. */
function infraMessage(
  e: { message?: unknown } | undefined,
): string | undefined {
  const m = String(e?.message ?? "");
  if (m.startsWith(INFRA_PREFIX)) return m;
  const tag = (e as Record<string, unknown> | undefined)?.[NO_RESPONSE_KEY];
  return typeof tag === "string" && tag.startsWith(INFRA_PREFIX)
    ? tag
    : undefined;
}

// The infra messages that mean "no answer at all". Each ends in a socket code
// (NET_CODES), never an abort or timeout name, and none is a refusal: a setup
// hook's refusal names a status and a body hash where these name a code.
const NO_ANSWER_RES: readonly RegExp[] = [
  // src/transport.ts: the tag on a fetch error that got no HTTP response.
  /^infra: no_response ([A-Z][A-Z_]+) /,
  // src/http.ts: a setup hook call that got no answer.
  /^infra: setup \/__test\/[\w/-]+ no_response on [^\s()]+ \(([A-Z][A-Z_]+)\)$/,
  // src/fetch-timeout.ts setupNetwork, src/creds.ts, src/refused.ts, src/http.ts sendProbe.
  /^infra: .*got no response(?: twice| on [^\s()]+)? \(([A-Z][A-Z_]+)(?:; [^()]*)?\)$/,
];

/** True when `message` is an infra error that got no answer at all, by a socket code. */
export function isNoAnswerMessage(message: unknown): boolean {
  const m = String(message ?? "");
  return NO_ANSWER_RES.some((re) => {
    const code = re.exec(m)?.[1];
    return code !== undefined && NET_CODES.has(code);
  });
}

/** True when there is at least one error and every one is a no-answer infra error. */
export function noAnswerOf(errors: readonly { message?: unknown }[]): boolean {
  return (
    errors.length > 0 &&
    errors.every((e) => {
      const m = infraMessage(e);
      return m !== undefined && isNoAnswerMessage(m);
    })
  );
}

/**
 * The first message when there is at least one error and every one is infra
 * (it names a phase, a duration and an install, never a secret).
 */
export function infraOf(
  errors: readonly { message?: unknown }[],
): string | undefined {
  const msgs = errors.map(infraMessage);
  return msgs.length > 0 && msgs.every((m) => m !== undefined)
    ? msgs[0]
    : undefined;
}

/**
 * Maps a vitest outcome to a level. A failure always wins over a proof mark;
 * a failure whose errors are all infra is "infra" (still never a pass).
 */
export function levelOf(
  state: "passed" | "failed" | "skipped" | "pending",
  meta: object | undefined,
  errors: readonly { message?: unknown }[] = [],
): { level: Level; reason?: string } {
  if (state === "failed") {
    const infra = infraOf(errors);
    return infra
      ? { level: "infra", reason: redactReason(infra) }
      : { level: "fail", reason: failReason(errors) };
  }
  if (state === "skipped")
    return { level: "not-applicable", reason: "skipped" };
  if (state === "pending") return { level: "fail", reason: "did not finish" };
  const m = (
    meta as { redline?: { level?: unknown; reason?: unknown } } | undefined
  )?.redline;
  const marked = ["staging-only", "not-applicable", "unproven-live"] as const;
  const lv = marked.find((l) => l === m?.level);
  if (lv) return { level: lv, reason: String(m?.reason ?? "") };
  return { level: "pass" };
}

/**
 * The required-case manifest (live/manifest.json): every case the suite must
 * run, by file and full name. Adding a case is a manifest edit.
 */
export interface Manifest {
  cases: { file: string; name: string }[];
}

/** Parses a manifest; throws on any other shape. */
export function parseManifest(text: string): Manifest {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error("the required-case manifest is not JSON");
  }
  const cases = (v as { cases?: unknown } | null)?.cases;
  if (
    !Array.isArray(cases) ||
    cases.length === 0 ||
    !cases.every(
      (c) =>
        c &&
        typeof c.file === "string" &&
        c.file !== "" &&
        typeof c.name === "string" &&
        c.name !== "",
    )
  )
    throw new Error("the required-case manifest has no valid cases list");
  return { cases: cases as Manifest["cases"] };
}

/** A case's identity in the manifest and the report: its file and full name. */
export const caseKey = (file: string, name: string) => `${file}\u0000${name}`;

/**
 * A required case that didn't run (a missing or renamed file or test) is a
 * FAIL, and so is a case the manifest doesn't list. Cases without a file
 * (unhandled errors) and a file's module error pass through with their own
 * level: a module error whose cause is infra stays infra (#1133).
 */
export function applyManifest(
  cases: readonly CaseResult[],
  m: Manifest | null,
): CaseResult[] {
  if (!m)
    return [
      ...cases,
      {
        name: "required-case manifest",
        level: "fail",
        reason: "missing or invalid",
      },
    ];
  const required = new Set(m.cases.map((c) => caseKey(c.file, c.name)));
  const seen = new Set<string>();
  // A setup hook's infra result stands for the cases it kept from running.
  for (const c of cases)
    if (c.level === "infra" && c.blocked)
      for (const n of c.blocked.cases) seen.add(caseKey(c.blocked.file, n));
  const out: CaseResult[] = cases.map((c) => {
    if (!c.file || c.moduleError) return c;
    const k = caseKey(c.file, c.name);
    seen.add(k);
    return required.has(k)
      ? c
      : { ...c, level: "fail", reason: "not in the required-case manifest" };
  });
  for (const r of m.cases)
    if (!seen.has(caseKey(r.file, r.name)))
      out.push({
        name: r.name,
        file: r.file,
        level: "fail",
        reason: "required case did not run",
      });
  return out;
}

/**
 * #1012 (design 5.8): the prod-host provisioning probes, frozen. Before the
 * prod platform deploy they are not-applicable with PRE_PROD_REASON, which
 * prodLive gives only when the prod admin host does not resolve; the gate
 * counts exactly that as a pass. After the deploy they must pass (#1014).
 */
export const PRE_PROD_NA: readonly string[] = Object.freeze(["P7", "P46"]);
export const PRE_PROD_REASON = "prod admin host does not resolve yet";

/** A pre-prod not-applicable the gate accepts: listed probe, exact reason. */
export function preProdNa(c: CaseResult): boolean {
  return (
    c.level === "not-applicable" &&
    c.reason === PRE_PROD_REASON &&
    (c.file === undefined || c.file.endsWith("provisioning.test.ts")) &&
    PRE_PROD_NA.some((id) => c.name.startsWith(`provisioning > ${id}: `))
  );
}

/**
 * The red-line guard's prod-clean case, frozen the same way: not-applicable
 * with PRE_PROD_GUARD_REASON only when the prod inventory answers 503
 * schema_missing and the prod admin host does not resolve (guardProdClean).
 * Exact file, exact name, exact reason; after #1014 it must pass.
 */
export const PRE_PROD_GUARD = Object.freeze({
  file: "live/guard.test.ts",
  name: "guard > prod is clean (no test hooks on any prod install)",
});
export const PRE_PROD_GUARD_REASON =
  "pre-prod: prod admin host does not resolve yet and the prod inventory schema is missing";

/**
 * cloud #729: a release drill runs the suite with the prod probe off
 * (REDLINE_NO_PROD=1), so it has no production access and its prod-clean
 * cases can't run. On such a run only, the gate accepts exactly these two
 * cases as not-applicable with exactly NO_PROD_REASON. Every other run, a gate
 * dispatch included (it can't turn the probe off), still fails on them.
 */
export const NO_PROD_REASON =
  "prod probe off: a release drill (prod_inventory false) has no production access";
export const NO_PROD_CASES: readonly { file: string; name: string }[] =
  Object.freeze([
    PRE_PROD_GUARD,
    Object.freeze({
      file: "smoke/standing.test.ts",
      name: "rl-a > prod-clean: the prod release floor verifies and no prod install shows test hooks",
    }),
  ]);
const noProdNa = (c: CaseResult) =>
  c.level === "not-applicable" &&
  c.reason === NO_PROD_REASON &&
  NO_PROD_CASES.some((k) => k.file === c.file && k.name === c.name);

/** The guard's pre-prod not-applicable the gate accepts. */
export function preProdGuardNa(c: CaseResult): boolean {
  return (
    c.level === "not-applicable" &&
    c.reason === PRE_PROD_GUARD_REASON &&
    c.file === PRE_PROD_GUARD.file &&
    c.name === PRE_PROD_GUARD.name
  );
}

/**
 * #3847 (#1217): /mcp <-> /memory/mcp OAuth isolation is version-gated to
 * releases >= 0.400.0 (PR #3843). When both staging installs legitimately
 * predate 0.400.0, the case reports not-applicable with
 * MEMORY_MCP_PRE_MIN_REASON; the gate accepts that exact case, file and
 * reason, and nothing else.
 */
export const MEMORY_MCP_CASE = Object.freeze({
  file: "live/credentials.test.ts",
  name: "credentials > OAuth tokens do not cross between /mcp and /memory/mcp (401)",
});
export const MEMORY_MCP_PRE_MIN_REASON =
  "both targets run below 0.400.0 (before #3843 /memory/mcp)";
export const MEMORY_MCP_FLAG_OFF_REASON =
  "memory.enabled is off on every >= 0.400.0 target; /memory/mcp and oauth-client failed closed (404), cross-endpoint 401s unproven live (#3847)";

/** The pre-0.400.0 not-applicable for #3847 the gate accepts: exact file, name and reason. */
export function preMemoryMcpNa(c: CaseResult): boolean {
  return (
    c.level === "not-applicable" &&
    c.reason === MEMORY_MCP_PRE_MIN_REASON &&
    c.file === MEMORY_MCP_CASE.file &&
    c.name === MEMORY_MCP_CASE.name
  );
}

/**
 * The unproven-live cases the gate accepts, frozen: each by its exact full
 * name and exact reason, with the in-repo non-live test that covers what the
 * live run cannot. Any other unproven-live fails the gate, and so does a
 * listed case that fails. The report prints them in their own section.
 * P29 stays listed: purging a self-serve install frees its signup_accounts
 * claim (#1046, proven live on staging 2026-11-10 and by the provisioner's
 * manage.test.ts), but no principal can purge a self-serve install within a
 * run (the scheduler does at purge_at), so the live run can't re-prove it.
 */
export interface AcceptedUnproven {
  name: string;
  reason: string;
  /** The live file the case runs in (a case of that name elsewhere is not it). */
  file: string;
  evidence: string;
}
/**
 * The start of a hosted bus failure that is a breach (src/hosted-bus.ts
 * BreachFail): a 101 where none may be. It always gates.
 */
export const BREACH_MARK = "BREACH:";

export const ACCEPTED_UNPROVEN: readonly AcceptedUnproven[] = Object.freeze(
  [
    {
      name: "provisioning > P29: SIGNUPS_ENABLED=test-users: test user b self-serve create reaches done; delete leaves it deleting",
      reason:
        "a run can't purge a self-serve install, which is what frees its claim (#1046: freeing proven live on staging 2026-11-10)",
      file: "provisioning.test.ts",
      evidence:
        'apps/provisioner/test/node/manage.test.ts "purging a deleted self-serve install frees its account; the same account signs up again (#1046)"; proven live on staging 2026-11-10 (open-artifacts#1046: acme purged, claim freed, the same account signed up again as m2-walk)',
    },
    {
      name: "provisioning > P30: dispatch only: 5 callbacks with a forged flow cookie are refused; signin_refused_burst opens",
      reason:
        "5 forged callbacks refused; the alert is not readable by O (R27 and other actors' R17 rows are 403)",
      file: "provisioning.test.ts",
      evidence:
        'apps/scheduler/test/provapi-conditions.test.ts "alert conditions > signin_refused_burst: its fixture opens it, a change clears it"; apps/scheduler/test/provapi-alerts.test.ts "signin_refused_burst: at most one email per hour, count and window only"',
    },
    {
      name: "sign-in: ID tokens > an ID token with hd of A at B's callback: no session",
      reason: "unproven: needs capture",
      file: "signin.test.ts",
      evidence:
        'apps/server/test/xt-google.local.test.ts "sign-in ID-token cases across installs (fake Google) > an ID token with hd of A at B\'s callback: no session"; apps/server/test/google-broker.test.ts "Google through the broker > tenant B\'s token is refused at A even when the broker returns it"; the laptop capture run: docs/ops/redline-signin.md, tests/redline/test/rehearsal.test.ts; the capture duty: #1047',
    },
    {
      name: "sign-in: ID tokens > A's code and broker state at B: no session",
      reason: "unproven: needs capture",
      file: "signin.test.ts",
      evidence:
        'apps/server/test/xt-google.local.test.ts "sign-in ID-token cases across installs (fake Google) > an ID token minted for A\'s client (aud) replayed at B: no session"; apps/server/test/google-broker.test.ts "Google through the broker > a token minted through install A with B\'s client nonce is refused at B (accepted at A)"; the laptop capture run: docs/ops/redline-signin.md, tests/redline/test/rehearsal.test.ts; the capture duty: #1047',
    },
    // #34's provisioner probes: staging has no REDLINE_STG_PROVISIONER config,
    // so both report unproven-live. Accepted by the OA Manager while sign-ups
    // are off on prod; cloud #59 must close before they open, and removes
    // both entries (test/cases-added.ts ACCEPTED_UNPROVEN_ADDED_SINCE_1730).
    {
      name: "provisioner > a replayed signup creates nothing new",
      reason:
        "REDLINE_STG_PROVISIONER is not configured (the provisioner is not deployed)",
      file: "provisioner.test.ts",
      evidence:
        'apps/provisioner/test/consumer.test.ts "handleSignup > a settled row is acked and never restarted"; apps/provisioner/test/node/create.test.ts "sendWelcome: one email, and a replay of every step changes nothing"; before sign-ups open: https://github.com/open-artifacts-ai/open-artifacts-cloud/issues/59',
    },
    {
      name: "provisioner > a signup for a taken slug fails cleanly",
      reason:
        "REDLINE_STG_PROVISIONER is not configured (the provisioner is not deployed)",
      file: "provisioner.test.ts",
      evidence:
        'apps/provisioning/test/writes.test.ts "R4 create by an admin session > slug_taken by an installs row or a live signup; a failed signup frees it"; before sign-ups open: https://github.com/open-artifacts-ai/open-artifacts-cloud/issues/59',
    },
    // #3847 (#1217): while staging runs with Quonfig memory.enabled off on
    // every >= 0.400.0 target, /memory/mcp and oauth-client fail closed with
    // 404, so the live run cannot mint a /memory/mcp OAuth token to exercise
    // the two cross-endpoint 401s. Remove once at least one staging target
    // enables memory.enabled (test/cases-added.ts ACCEPTED_UNPROVEN_ADDED_SINCE_1730).
    {
      name: MEMORY_MCP_CASE.name,
      reason: MEMORY_MCP_FLAG_OFF_REASON,
      file: "credentials.test.ts",
      evidence:
        'apps/server/test/mcp.memory.1217.test.ts "a main token works at /mcp and is a 401 at /memory/mcp, naming the memory metadata"; apps/server/test/mcp.memory.1217.test.ts "a memory token works at /memory/mcp and is a 401 at /mcp, naming the main metadata" (#3847)',
    },
  ].map((e) => Object.freeze(e)),
);

/** The ACCEPTED_UNPROVEN entry an unproven-live case matches exactly, if any. */
export function acceptedUnproven(c: CaseResult): AcceptedUnproven | undefined {
  if (c.level !== "unproven-live") return undefined;
  return ACCEPTED_UNPROVEN.find(
    (e) =>
      e.name === c.name &&
      e.reason === c.reason &&
      (c.file === undefined || c.file.endsWith(e.file)),
  );
}

/**
 * P30 opens an alert that emails the owner, so the nightly (a scheduled run)
 * skips it. Only a scheduled run may: anything else, a dispatched candidate or
 * a report with no run named, fails the gate on that same result.
 */
export const NIGHTLY_NA_REASON = "dispatch runs only";
/** P30's file as the reporter records it: relative to tests/redline. */
export const NIGHTLY_NA_FILE = "live/provisioning.test.ts";

/** What the gate knows about the run itself. The default is a candidate's. */
export interface RunKind {
  scheduled?: boolean;
  /** The prod probe is off (REDLINE_NO_PROD=1, a release drill, #729). */
  noProd?: boolean;
}

/** Scheduled only when GitHub says so and the workflow didn't mark a dispatch. */
export function runKindOf(env: Record<string, string | undefined>): RunKind {
  return {
    scheduled:
      env.GITHUB_EVENT_NAME === "schedule" && env.REDLINE_DISPATCH !== "1",
    noProd: env.REDLINE_NO_PROD === "1",
  };
}

/** The nightly's not-applicable the gate accepts: P30, exact reason. */
export function nightlyNa(c: CaseResult): boolean {
  return (
    c.level === "not-applicable" &&
    c.reason === NIGHTLY_NA_REASON &&
    c.file === NIGHTLY_NA_FILE &&
    c.name.startsWith("provisioning > P30: ")
  );
}

/** On a scheduled run only: the nightly's accepted not-applicable. */
const nightlyOnly = (c: CaseResult, run: RunKind) =>
  run.scheduled === true && nightlyNa(c);

/** A non-pass the gate accepts: a pre-prod or pre-0.400.0 not-applicable, a listed unproven-live, nightly-only, or no-prod on a no-prod run. */
const accepted = (c: CaseResult, run: RunKind) =>
  preProdNa(c) ||
  preProdGuardNa(c) ||
  preMemoryMcpNa(c) ||
  acceptedUnproven(c) !== undefined ||
  nightlyOnly(c, run) ||
  (run.noProd === true && noProdNa(c));

/** The cases that keep the gate from passing: every non-pass the gate does not accept. */
export function gateFailures(
  cases: readonly CaseResult[],
  run: RunKind = {},
): CaseResult[] {
  return cases.filter((c) => c.level !== "pass" && !accepted(c, run));
}

export function gatePasses(
  cases: readonly CaseResult[],
  run: RunKind = {},
): boolean {
  return (
    cases.length > 0 &&
    cases.every((c) => c.level === "pass" || accepted(c, run))
  );
}

export function buildReport(
  raw: readonly CaseResult[],
  mode = "unknown",
  run: RunKind = {},
  coverage?: RouteCoverage,
): Report {
  const cases = raw;
  const counts = Object.fromEntries(LEVELS.map((l) => [l, 0])) as Record<
    Level,
    number
  >;
  for (const c of cases) counts[c.level]++;
  const nonPass = cases.filter((c) => c.level !== "pass");
  const passed = gatePasses(cases, run);
  const failing = nonPass.filter((c) => !accepted(c, run)).length;
  const nNightly = cases.filter((c) => nightlyOnly(c, run)).length;
  const nAccepted = cases.filter((c) => acceptedUnproven(c)).length;
  const nPreProd = cases.filter(
    (c) => preProdNa(c) || preProdGuardNa(c),
  ).length;
  const nPreVersion = cases.filter((c) => preMemoryMcpNa(c)).length;
  const acceptedText = [
    nAccepted ? `${nAccepted} accepted unproven-live` : "",
    nPreProd ? `${nPreProd} pre-prod not-applicable` : "",
    nPreVersion ? `${nPreVersion} pre-version not-applicable` : "",
    nNightly ? `${nNightly} nightly-only not-applicable` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return {
    mode,
    finishedAt: new Date().toISOString(),
    total: cases.length,
    counts,
    nonPass,
    cases: [...cases],
    ...(coverage ? { coverage } : {}),
    ...(nNightly
      ? {
          nightlyOnly: cases
            .filter((c) => nightlyOnly(c, run))
            .map((c) => c.name),
        }
      : {}),
    gate: {
      passed,
      reason: passed
        ? acceptedText
          ? `every case passed but ${acceptedText}`
          : "every case passed"
        : cases.length === 0
          ? "no cases ran"
          : `${failing} of ${cases.length} cases are not "pass"${counts.infra ? ` (${counts.infra} infra)` : ""}${acceptedText ? `; ${acceptedText}` : ""}`,
    },
  };
}

export function formatReport(r: Report): string {
  const lines = [
    `Red-line report (${r.mode}): ${r.total} cases`,
    `  ${LEVELS.map((l) => `${l} ${r.counts[l]}`).join(", ")}`,
  ];
  if (r.rerun)
    lines.push(
      `RERUN: the first run failed only on ${r.rerun.dropped.length} dropped connection(s) (no answer received): ${r.rerun.dropped.join("; ")}.`,
      `  The whole gate ran once more. The result shown here is the SECOND run's and is final. The first run's report is kept at ${r.rerun.firstReport}.`,
    );
  const nightly = r.nightlyOnly ?? [];
  const notPass = r.nonPass.filter(
    (c) => !acceptedUnproven(c) && !nightly.includes(c.name),
  );
  if (notPass.length) {
    lines.push("Not pass:");
    for (const c of notPass) {
      lines.push(`  [${c.level}] ${c.name}${c.reason ? ` (${c.reason})` : ""}`);
      if (c.leg || c.host || c.expected)
        lines.push(
          `      leg: ${c.leg ?? "?"} at ${c.host ?? "?"}; expected ${c.expected ?? "?"}${c.actual ? `; got ${c.actual}` : ""}`,
        );
    }
  }
  const acc = r.cases.flatMap((c) => {
    const e = acceptedUnproven(c);
    return e ? [e] : [];
  });
  if (acc.length) {
    lines.push("Accepted unproven-live:");
    for (const e of acc)
      lines.push(`  ${e.name} (${e.reason})`, `      evidence: ${e.evidence}`);
  }
  if (nightly.length) {
    lines.push("Accepted on this scheduled run only, never on a candidate:");
    for (const n of nightly) lines.push(`  ${n} (${NIGHTLY_NA_REASON})`);
  }
  const labeled = r.cases.filter((c) => c.label);
  if (labeled.length) {
    lines.push("Labeled:");
    for (const c of labeled) lines.push(`  [${c.label}] ${c.name}`);
  }
  const noted = r.cases.filter((c) => c.notes?.length);
  const resets = resetSummary([
    ...(r.fileNotes ?? []).map((n) => n.note),
    ...noted.flatMap((c) => c.notes ?? []),
  ]);
  if (resets) lines.push(resets);
  const allNotes = [
    ...(r.fileNotes ?? []).map((n) => n.note),
    ...noted.flatMap((c) => c.notes ?? []),
  ];
  // Evidence lines (src/resets.ts, src/edge-probe.ts): never part of a verdict.
  const edge = edgeSummary(allNotes);
  if (edge) lines.push(edge);
  const control = r.edge?.control;
  if (control && control.sent > 0) lines.push(controlSummary(control));
  const near = nearSummary(allNotes, control);
  if (near) lines.push(near);
  const retried = r.cases.filter((c) =>
    c.notes?.some((n) => n.startsWith("case retried")),
  ).length;
  if (retried) lines.push(`Cases retried: ${retried}`);
  if (noted.length || r.fileNotes?.length) {
    lines.push("Notes:");
    for (const n of r.fileNotes ?? []) lines.push(`  [${n.file}] ${n.note}`);
    for (const c of noted)
      for (const n of c.notes ?? []) lines.push(`  ${c.name}: ${n}`);
  }
  if (r.coverage) {
    const c = r.coverage;
    lines.push(
      `Route coverage: ${c.probed}/${c.total} probed, ${c.denyOnly} deny-only, ${c.dropped} dropped, ${c.uncovered.length} uncovered`,
    );
    const drops = Object.entries(c.byDropWhy)
      .filter(([, rs]) => (rs?.length ?? 0) > 0)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([why, rs]) => `${why} ${rs?.length ?? 0}`);
    if (drops.length) lines.push(`  dropped: ${drops.join(", ")}`);
    if (c.uncovered.length) {
      lines.push("Uncovered routes (report only):");
      for (const u of c.uncovered) lines.push(`  ${u}`);
    }
  }
  lines.push(`Gate: ${r.gate.passed ? "PASS" : "FAIL"} (${r.gate.reason})`);
  return `${lines.join("\n")}\n`;
}

/**
 * Exit code: a failed run is 1 whatever the mode, and so is an infra case
 * (it failed its test); with the gate, any non-pass is 1.
 */
export function exitCode(r: Report | null, gate: boolean, runExit = 0): number {
  if (!r) return 1;
  if (runExit !== 0 || r.counts.fail > 0 || r.counts.infra > 0)
    return runExit || 1;
  return gate && !r.gate.passed ? 1 : 0;
}

export const gateOn = (
  argv: readonly string[],
  env: Record<string, string | undefined>,
) => argv.includes("--gate") || env.REDLINE_GATE === "1";
