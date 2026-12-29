// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { cloudFiles } from "./cloud-owned.ts";

// cloud #729 PR 2: one release is one run of release.yml at one commit. Every
// job checks out github.sha (or the public repo at the pinned commit, through
// the overlay), never main's head and never a copy of it. No step asks the
// GitHub API what another job of this run did: needs: says it. In a drill
// (inputs.drill) no job runs in a production Environment.
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = join(root, ".github/workflows");
const FILE = join(DIR, "release.yml");
// biome-ignore lint/suspicious/noExplicitAny: parsed workflow YAML
type Any = any;
const wf = (): Any => parse(readFileSync(FILE, "utf8"));
const jobsOf = (w: Any): [string, Any][] => Object.entries(w.jobs ?? {});
const stepsOf = (job: Any): Any[] => job.steps ?? [];
const needsOf = (job: Any): string[] =>
  job.needs === undefined ? [] : [job.needs].flat();
const STATUS_CHECK_FN = /\b(success|failure|cancelled|always)\s*\(\s*\)/;

type JobResult = "success" | "failure" | "cancelled" | "skipped";
type EvalCtx = {
  cancelled?: boolean;
  inputs?: { drill?: boolean; fail_at?: string; rehearse_caller?: boolean };
  results: Record<string, JobResult>;
};

/** All transitive upstream jobs of `jobName` in `w`. */
function ancestorsOf(w: Any, jobName: string): string[] {
  const seen = new Set<string>();
  const stack = [...needsOf(w.jobs?.[jobName] ?? {})];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const n of needsOf(w.jobs?.[cur] ?? {})) stack.push(n);
  }
  return [...seen];
}

/**
 * Evaluates a job's `if:` under GitHub Actions semantics: when no status-check
 * function is present, GHA implicitly wraps the condition with `success() &&`,
 * where `success()` is false if any transitive ancestor failed, cancelled, or
 * was skipped.
 */
function evalJobIf(w: Any, jobName: string, ctx: EvalCtx): boolean {
  const job = w.jobs?.[jobName];
  if (!job) throw new Error(`unknown job: ${jobName}`);
  const cancelled = ctx.cancelled ?? false;
  const directNeeds = new Set(needsOf(job));
  const ancestors = ancestorsOf(w, jobName);
  const allAncestorsSucceeded =
    !cancelled && ancestors.every((a) => ctx.results[a] === "success");
  const raw =
    job.if === undefined
      ? "success()"
      : String(job.if)
          .trim()
          .replace(/^\$\{\{\s*/, "")
          .replace(/\s*\}\}$/, "");
  const expr = STATUS_CHECK_FN.test(raw) ? raw : `success() && (${raw})`;

  const tokens =
    expr.match(
      /&&|\|\||==|!=|[()!]|'[^']*'|[A-Za-z_][A-Za-z0-9_.-]*(?:\(\))?/g,
    ) ?? [];
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  const parseValue = (): boolean | string => {
    const t = next();
    if (t === undefined) throw new Error(`unexpected end in: ${expr}`);
    if (t === "success()") return allAncestorsSucceeded;
    if (t === "cancelled()") return cancelled;
    if (t === "always()") return true;
    if (t === "failure()")
      return !cancelled && ancestors.some((a) => ctx.results[a] === "failure");
    if (t === "true") return true;
    if (t === "false") return false;
    if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1);
    if (t === "inputs.rehearse_caller")
      return Boolean(ctx.inputs?.rehearse_caller);
    if (t === "inputs.drill") return Boolean(ctx.inputs?.drill);
    if (t === "inputs.fail_at") return ctx.inputs?.fail_at ?? "";
    const m = /^needs\.([A-Za-z0-9_-]+)\.result$/.exec(t);
    if (m) {
      const dep = m[1] as string;
      return directNeeds.has(dep) ? (ctx.results[dep] ?? "") : "";
    }
    throw new Error(`unsupported token '${t}' in: ${expr}`);
  };
  const parsePrimary = (): boolean | string => {
    if (peek() === "(") {
      next();
      const v = parseOr();
      if (next() !== ")") throw new Error(`missing ')' in: ${expr}`);
      return v;
    }
    if (peek() === "!") {
      next();
      return !parsePrimary();
    }
    return parseValue();
  };
  const parseEq = (): boolean | string => {
    let left = parsePrimary();
    while (peek() === "==" || peek() === "!=") {
      const op = next();
      const right = parsePrimary();
      left = op === "==" ? left === right : left !== right;
    }
    return left;
  };
  const parseAnd = (): boolean | string => {
    let left = parseEq();
    while (peek() === "&&") {
      next();
      const right = parseEq();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  };
  const parseOr = (): boolean | string => {
    let left = parseAnd();
    while (peek() === "||") {
      next();
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  };
  const result = Boolean(parseOr());
  if (pos !== tokens.length)
    throw new Error(
      `trailing tokens '${tokens.slice(pos).join(" ")}' in: ${expr}`,
    );
  return result;
}
const text = (s: Any) =>
  [s.run ?? "", JSON.stringify(s.with ?? {}), JSON.stringify(s.env ?? {})].join(
    "\n",
  );

/** Checkouts that are not this run's commit nor the public pin. */
function badCheckouts(w: Any): string[] {
  const out: string[] = [];
  for (const [name, job] of jobsOf(w))
    for (const s of stepsOf(job)) {
      if (!String(s.uses ?? "").startsWith("actions/checkout@")) continue;
      const ref = s.with?.ref;
      const repo = s.with?.repository;
      if (repo === undefined && ref === "${{ github.sha }}") continue;
      if (
        repo === "open-artifacts-ai/open-artifacts" &&
        ref === "${{ needs.build.outputs.public_sha }}"
      )
        continue;
      out.push(`${name}: ${repo ?? "this repo"} at ${ref ?? "(default ref)"}`);
    }
  return out;
}

/**
 * Real job-list reads of a run: an API path to this run's jobs (by
 * GITHUB_RUN_ID or github.run_id), any attempt's jobs, `gh run view` and
 * `gh run watch`. GITHUB_RUN_ID in an artifact name or a download is fine.
 */
const SELF_READS = [
  /actions\/runs\/(\$\{?GITHUB_RUN_ID\}?|\$\{\{\s*github\.run_id\s*\}\})[^\s"']*\/jobs\b/,
  /\/attempts\/[^\s"'/]+\/jobs\b/,
  /\bgh\s+run\s+(view|watch)\b/,
];
function selfReads(w: Any): string[] {
  const out: string[] = [];
  for (const [name, job] of jobsOf(w))
    for (const s of stepsOf(job))
      if (SELF_READS.some((re) => re.test(text(s))))
        out.push(`${name}: ${s.name ?? s.uses ?? s.run}`);
  return out;
}

/** The workflows a workflow calls through `uses: ./.github/workflows/<f>.yml`, recursively. */
function calledWorkflows(
  w: Any,
  read: (f: string) => Any = (f) => parse(readFileSync(join(DIR, f), "utf8")),
  seen: Set<string> = new Set(),
): [string, Any][] {
  const out: [string, Any][] = [];
  for (const [, job] of jobsOf(w)) {
    const m = /^\.\/\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)$/.exec(
      String(job.uses ?? ""),
    );
    if (!m || seen.has(m[1] as string)) continue;
    seen.add(m[1] as string);
    const sub = read(m[1] as string);
    out.push([m[1] as string, sub], ...calledWorkflows(sub, read, seen));
  }
  return out;
}
/** selfReads over a workflow and everything it calls. */
function allSelfReads(w: Any, read?: (f: string) => Any): string[] {
  return [
    ...selfReads(w),
    ...calledWorkflows(w, read).flatMap(([f, sub]) =>
      selfReads(sub).map((r) => `${f}: ${r}`),
    ),
  ];
}

/**
 * The Environment a job runs in when inputs.drill is true, or null when the
 * job does not run in a drill. A literal name, or exactly
 * `${{ inputs.drill && 'A' || 'B' }}` (A in a drill), nothing else.
 */
function drillEnvironment(job: Any): string | null {
  if (/!\s*inputs\.drill\b/.test(String(job.if ?? ""))) return null;
  const e = job.environment;
  if (e === undefined) return "";
  const name = typeof e === "string" ? e : e.name;
  const m =
    /^\$\{\{ inputs\.drill && '([A-Za-z0-9-]+)' \|\| '([A-Za-z0-9-]+)' \}\}$/.exec(
      name,
    );
  if (m) return m[1] as string;
  if (/\$\{\{/.test(name)) throw new Error(`unreadable environment: ${name}`);
  return name;
}
function drillProd(w: Any): string[] {
  return jobsOf(w)
    .map(([n, j]) => [n, drillEnvironment(j)] as const)
    .filter(([, e]) => e !== null && /prod/.test(e))
    .map(([n, e]) => `${n}: ${e}`);
}

/** Every `${{ … }}` expression anywhere in a value that reads a secret. */
function secretExprs(v: Any): string[] {
  if (typeof v === "string")
    return [...v.matchAll(/\$\{\{[^}]*\bsecrets\.[^}]*\}\}/g)].map((m) => m[0]);
  if (v && typeof v === "object") return Object.values(v).flatMap(secretExprs);
  return [];
}
/** A secret is a production credential when its name says PROD. */
const PROD_SECRET = /\bsecrets\.([A-Z0-9_]*PROD[A-Z0-9_]*)\b/;
const offInDrill = (x: Any) => /!\s*inputs\.drill\b/.test(String(x?.if ?? ""));
const CALL = /^\.\/\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)$/;

/**
 * What a drill hands production (cloud #729: the drill is staging only).
 * In release.yml, for every job and step that runs in a drill: no `secrets:
 * inherit`, and a PROD secret only as exactly `${{ !inputs.drill &&
 * secrets.X || '' }}` (empty in a drill). A called workflow gets every
 * `prod*` input as exactly `${{ !inputs.drill }}` (false in a drill); inside
 * it, a PROD secret only as `${{ toJSON(inputs.<one of those>) != 'false' &&
 * secrets.X || '' }}` (empty when the input is false; the callee's job Environment may hold the secret itself, so blanking it at
 * the call is not enough), no inherit, and no job in a prod Environment.
 */
function drillProdCreds(
  w: Any,
  read: (f: string) => Any = (f) => parse(readFileSync(join(DIR, f), "utf8")),
): string[] {
  const out: string[] = [];
  const check = (where: string, v: Any, ok: (name: string) => string[]) => {
    for (const e of secretExprs(v)) {
      const m = PROD_SECRET.exec(e);
      if (m && !ok(m[1] as string).includes(e)) out.push(`${where}: ${e}`);
    }
  };
  const offInputs = (job: Any, isOff: (v: unknown) => boolean, at: string) => {
    const off: string[] = [];
    for (const [k, v] of Object.entries(job.with ?? {})) {
      if (!/prod/i.test(k)) continue;
      if (isOff(v)) off.push(k);
      else
        out.push(
          `${at}: with ${k}: ${JSON.stringify(v)} is not off in a drill`,
        );
    }
    return off;
  };
  const callee = (f: string, off: string[], seen: Set<string>) => {
    if (seen.has(f)) return;
    seen.add(f);
    const ok = (n: string) =>
      off.map(
        (k) => `\${{ toJSON(inputs.${k}) != 'false' && secrets.${n} || '' }}`,
      );
    for (const [name, job] of jobsOf(read(f))) {
      const at = `${f}: ${name}`;
      if (job.secrets === "inherit") out.push(`${at}: secrets: inherit`);
      const env = job.environment;
      const envName = String((typeof env === "string" ? env : env?.name) ?? "");
      if (/prod/.test(envName)) out.push(`${at}: environment ${envName}`);
      check(at, job, ok);
      const m = CALL.exec(String(job.uses ?? ""));
      if (m) {
        const passOn = offInputs(
          job,
          (v) => v === false || off.some((o) => v === `\${{ inputs.${o} }}`),
          at,
        );
        callee(m[1] as string, passOn, seen);
      }
    }
  };
  const ok = (n: string) => [`\${{ !inputs.drill && secrets.${n} || '' }}`];
  for (const [name, job] of jobsOf(w)) {
    if (offInDrill(job)) continue;
    if (job.secrets === "inherit") out.push(`${name}: secrets: inherit`);
    const { steps, ...rest } = job;
    check(name, rest, ok);
    for (const s of steps ?? [])
      if (!offInDrill(s))
        check(`${name}: ${s.name ?? s.uses ?? "step"}`, s, ok);
    const m = CALL.exec(String(job.uses ?? ""));
    if (!m) continue;
    const off = offInputs(
      job,
      (v) => v === false || v === "${{ !inputs.drill }}",
      name,
    );
    callee(m[1] as string, off, new Set());
  }
  return out;
}

describe("release.yml: one run at one commit (cloud #729 PR 2)", () => {
  it("starts on a push to main that changes PUBLIC_PIN, or by dispatch; never on workflow_run", () => {
    const on = wf().on;
    expect(Object.keys(on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(on.push.branches).toEqual(["main"]);
    expect(on.push.paths).toEqual(["PUBLIC_PIN"]);
    expect(Object.keys(on.workflow_dispatch.inputs).sort()).toEqual([
      "drill",
      "fail_at",
      "rehearse_caller",
    ]);
  });

  it("gates the first write on the actual red-line job and keeps the previous trigger harmless for rehearsal", () => {
    const w = wf();
    const caller = w.jobs.caller;
    expect(caller.uses).toBe(w.jobs.redline.uses);
    expect(caller.secrets).toBeUndefined();
    expect(caller.with).toEqual({
      tag: "caller-check",
      caller_only: true,
      planned_event:
        "${{ inputs.rehearse_caller && 'push' || github.event_name }}",
      prod_inventory: "${{ !inputs.drill }}",
    });
    expect(w["run-name"]).toContain(
      "inputs.rehearse_caller && 'release (caller check)'",
    );
    expect(w.on.workflow_dispatch.inputs.rehearse_caller.default).toBe(false);
    expect(needsOf(w.jobs.build)).toEqual(["caller"]);
    for (const result of [
      "failure",
      "skipped",
      "cancelled",
      "success",
    ] as const) {
      const results = { caller: result };
      expect(evalJobIf(w, "build", { results })).toBe(result === "success");
      expect(
        evalJobIf(w, "build", { results, inputs: { rehearse_caller: true } }),
      ).toBe(false);
    }
    for (const [name] of jobsOf(w))
      if (name !== "caller" && name !== "build")
        expect(ancestorsOf(w, name), name).toContain("build");
  });

  it("has the five stages, and prod needs redline and prod-preflight", () => {
    const w = wf();
    for (const j of ["build", "staging", "redline", "prod-preflight", "prod"])
      expect(w.jobs[j], j).toBeDefined();
    expect(needsOf(w.jobs.prod)).toEqual(
      expect.arrayContaining(["redline", "prod-preflight"]),
    );
    expect(needsOf(w.jobs.redline)).toEqual(
      expect.arrayContaining(["staging", "prepare-fixtures"]),
    );
    expect(w.jobs["prepare-fixtures"].with.fixture_action).toBe("prepare");
    expect(w.jobs["prepare-fixtures"].with.prod_inventory).toBe(false);
    expect(w.jobs["prepare-fixtures"].secrets).toBeUndefined();
    for (const job of ["prepare-fixtures", "redline"])
      expect(w.jobs[job].with.fixture_practice).toBe(
        "${{ inputs.drill == true }}",
      );
    expect(w.jobs.redline.uses).toBe("./.github/workflows/redline-staging.yml");
    expect(w.jobs.redline.secrets).not.toBe("inherit");
  });

  it("checks out github.sha or the public repo at the pinned commit only", () => {
    expect(badCheckouts(wf())).toEqual([]);
  });

  it("no step lists its own run's jobs, in release.yml or any workflow it calls", () => {
    expect(allSelfReads(wf())).toEqual([]);
    // The called red-line workflow is really reached.
    expect(calledWorkflows(wf()).map(([f]) => f)).toContain(
      "redline-staging.yml",
    );
  });

  it("with drill set, no job resolves to an Environment naming prod", () => {
    const w = wf();
    expect(drillProd(w)).toEqual([]);
    // Without a drill, prod and its preflight do run in prod's Environment.
    const prodEnv = String(w.jobs.prod.environment);
    expect(prodEnv).toMatch(/\|\| 'hosted-prod-deploy' \}\}$/);
    expect(String(w.jobs["prod-preflight"].environment)).toMatch(
      /\|\| 'hosted-prod-deploy' \}\}$/,
    );
    // The called red-line workflow runs in no prod Environment either.
    const callee: Any = parse(
      readFileSync(join(DIR, "redline-staging.yml"), "utf8"),
    );
    for (const [n, j] of jobsOf(callee))
      expect(String(j.environment ?? ""), n).not.toMatch(/prod/);
  });

  it("with drill set, no job or called workflow gets a production credential", () => {
    expect(drillProdCreds(wf())).toEqual([]);
    // The red-line call turns the prod probe off in a drill, on otherwise.
    const r = wf().jobs.redline;
    expect(r.with.prod_inventory).toBe("${{ !inputs.drill }}");
    // A normal release still hands the suite its two read-only prod tokens.
    expect(r.secrets.REDLINE_PROD_R2_TOKEN).toBe(
      "${{ !inputs.drill && secrets.REDLINE_PROD_R2_TOKEN || '' }}",
    );
    expect(r.secrets.REDLINE_PROD_SCRIPTS_TOKEN).toBe(
      "${{ !inputs.drill && secrets.REDLINE_PROD_SCRIPTS_TOKEN || '' }}",
    );
  });

  it("a drill refuses, in build before any deploy, a tag whose red-line suite lacks no-prod (#741)", () => {
    const b = wf().jobs.build;
    const names = stepsOf(b).map((s: Any) => s.id ?? s.name);
    const i = stepsOf(b).findIndex(
      (s: Any) => s.name === "A drill's tag has the no-prod red-line suite",
    );
    expect(i, names.join(", ")).toBeGreaterThan(names.indexOf("resolve"));
    const st = stepsOf(b)[i];
    expect(st.if).toBe("${{ inputs.drill }}");
    expect(st.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      REPO: "${{ github.repository }}",
      TAG: "${{ steps.resolve.outputs.tag }}",
      TAG_SHA: "${{ steps.resolve.outputs.tag_sha }}",
    });
    expect(st.run).toBe(
      'bash private/scripts/ci/drill-suite-check.sh "$REPO" "$TAG" "$TAG_SHA"\n',
    );
    // resolve writes the tag's commit.
    const resolve = stepsOf(b).find((s: Any) => s.id === "resolve");
    expect(resolve.run).toContain('echo "tag_sha=$tsha"');
    // Nothing deploys before build: every deploying job needs it.
    for (const j of ["staging", "prod-preflight", "prod"])
      expect(needsOf(wf().jobs[j]), j).toContain("build");
  });

  it("gates non-drill runs on both cloud CI at github.sha and public CI at PUBLIC_PIN before tagging or deploying", () => {
    const b = wf().jobs.build;
    const steps = stepsOf(b);
    const ciGateIdx = steps.findIndex(
      (s: Any) => s.name === "Cloud CI and public CI are green at this commit",
    );
    const setupNodeIdx = steps.findIndex((s: Any) =>
      String(s.uses ?? "").startsWith("actions/setup-node@"),
    );
    const pinIdx = steps.findIndex((s: Any) => s.id === "pin");
    const appIdx = steps.findIndex((s: Any) => s.id === "app");
    const tagIdx = steps.findIndex((s: Any) =>
      String(s.name ?? "").includes("Create the tag"),
    );
    expect(ciGateIdx).toBeGreaterThan(pinIdx);
    expect(ciGateIdx).toBeGreaterThan(setupNodeIdx);
    expect(ciGateIdx).toBeLessThan(appIdx);
    expect(ciGateIdx).toBeLessThan(tagIdx);
    const gate = steps[ciGateIdx];
    expect(gate.if).toBe("${{ !inputs.drill }}");
    expect(gate.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      GITHUB_REPOSITORY: "${{ github.repository }}",
      PUBLIC_REPO: "${{ env.PUBLIC_REPO }}",
      SHA: "${{ github.sha }}",
      PUB_SHA: "${{ steps.pin.outputs.public_sha }}",
    });
    expect(gate.run).toBe(
      'bash private/scripts/ci/tag-ci-green.sh --sha "$SHA" "$PUB_SHA"',
    );
  });

  it("the prod deploy step always runs deploy-env.sh to its end", () => {
    const w = wf();
    const steps = stepsOf(w.jobs.prod).filter((s) =>
      /scripts\/ops\/deploy-env\.sh/.test(s.run ?? ""),
    );
    expect(steps).toHaveLength(1);
    const [s] = steps;
    expect(s.if).toBeUndefined();
    expect(s["continue-on-error"]).toBeUndefined();
    expect(s.run).not.toMatch(/--preflight|\|\|\s*true/);
    // No step after it may turn the job green on its own.
    for (const t of stepsOf(w.jobs.prod))
      expect(t["continue-on-error"], t.name).toBeUndefined();
    expect(w.jobs.prod["continue-on-error"]).toBeUndefined();
  });

  it("every deploy-env.sh step passes the connector presets' six optional Environment secrets, as deploy-hosted-platform.yml does (#1080, open-artifacts#6066)", () => {
    const PAIRS: [string, string][] = [
      ["GITHUB_MCP_CLIENT_ID", "CONNECTOR_GITHUB_CLIENT_ID"],
      ["GITHUB_MCP_CLIENT_SECRET", "CONNECTOR_GITHUB_CLIENT_SECRET"],
      ["SLACK_MCP_CLIENT_ID", "SLACK_MCP_CLIENT_ID"],
      ["SLACK_MCP_CLIENT_SECRET", "SLACK_MCP_CLIENT_SECRET"],
      ["GOOGLE_MCP_CLIENT_ID", "GOOGLE_MCP_CLIENT_ID"],
      ["GOOGLE_MCP_CLIENT_SECRET", "GOOGLE_MCP_CLIENT_SECRET"],
    ];
    const manual = parse(
      readFileSync(join(DIR, "deploy-hosted-platform.yml"), "utf8"),
    );
    const deploys: [string, Any][] = [];
    for (const [n, j] of jobsOf(wf()))
      for (const s of stepsOf(j))
        if (/scripts\/ops\/deploy-env\.sh/.test(s.run ?? ""))
          deploys.push([`${n}/${s.name}`, s]);
    // staging, the prod preflight and the prod deploy.
    expect(deploys).toHaveLength(3);
    const manualEnv = stepsOf(manual.jobs.deploy).find((s) =>
      /scripts\/ops\/deploy-env\.sh/.test(s.run ?? ""),
    ).env;
    for (const [n, s] of deploys)
      for (const [envName, secretName] of PAIRS) {
        expect(s.env[envName], `${n} ${envName}`).toBe(
          `\${{ secrets.${secretName} }}`,
        );
        expect(s.env[envName], `${n} ${envName}`).toBe(manualEnv[envName]);
      }
  });

  it("every deploy-env.sh step passes the optional sign-in provider Environment secrets, as deploy-hosted-platform.yml does (open-artifacts#3087)", () => {
    const PAIRS: [string, string][] = [
      ["GITHUB_CLIENT_ID", "SIGNIN_GITHUB_CLIENT_ID"],
      ["GITHUB_CLIENT_SECRET", "SIGNIN_GITHUB_CLIENT_SECRET"],
      ["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_ID"],
      ["MICROSOFT_CLIENT_SECRET", "MICROSOFT_CLIENT_SECRET"],
      ["APPLE_CLIENT_ID", "APPLE_CLIENT_ID"],
      ["APPLE_TEAM_ID", "APPLE_TEAM_ID"],
      ["APPLE_KEY_ID", "APPLE_KEY_ID"],
      ["APPLE_PRIVATE_KEY", "APPLE_PRIVATE_KEY"],
    ];
    const manual = parse(
      readFileSync(join(DIR, "deploy-hosted-platform.yml"), "utf8"),
    );
    const deploys: [string, Any][] = [];
    for (const [n, j] of jobsOf(wf()))
      for (const s of stepsOf(j))
        if (/scripts\/ops\/deploy-env\.sh/.test(s.run ?? ""))
          deploys.push([`${n}/${s.name}`, s]);
    expect(deploys).toHaveLength(3);
    const manualEnv = stepsOf(manual.jobs.deploy).find((s) =>
      /scripts\/ops\/deploy-env\.sh/.test(s.run ?? ""),
    ).env;
    for (const [n, s] of deploys)
      for (const [envName, secretName] of PAIRS) {
        expect(s.env[envName], `${n} ${envName}`).toBe(
          `\${{ secrets.${secretName} }}`,
        );
        expect(s.env[envName], `${n} ${envName}`).toBe(manualEnv[envName]);
      }
  });

  it("the preflight is read-only: deploy-env.sh --preflight, nothing else", () => {
    const steps = stepsOf(wf().jobs["prod-preflight"]).filter((s) =>
      /deploy-env\.sh/.test(s.run ?? ""),
    );
    expect(steps).toHaveLength(1);
    expect(steps[0].run).toMatch(/deploy-env\.sh "\$DEPLOY_ENV" --preflight/);
    expect(JSON.stringify(wf().jobs["prod-preflight"])).not.toMatch(
      /publish-release|attach-release/,
    );
  });

  it("the drill fault goes in only as DRILL_FAULT, never on a real run", () => {
    const w = wf();
    for (const [n, j] of jobsOf(w))
      for (const s of stepsOf(j)) {
        const t = text(s);
        if (!/DRILL_FAULT|FAIL_AT/.test(t)) continue;
        expect(`${n}: ${t}`).toMatch(/inputs\.(drill|fail_at)/);
      }
    // fail_at is checked once, up front, and refused without drill.
    const check = stepsOf(w.jobs.build).find((s) =>
      /drill input/i.test(s.name ?? ""),
    );
    expect(check?.run).toMatch(/promote:/);
    expect(check?.run).toMatch(/upload:last/);
    expect(check?.run).toMatch(/prod-deploy/);
  });

  // cloud #732: the prod job's faults are upload:last (every Worker uploaded and
  // verified, none promoted) and promote:N (right after the Nth promote).
  describe("fail_at for the prod job (cloud #732)", () => {
    const input = wf().on.workflow_dispatch.inputs.fail_at;
    const checkStep = stepsOf(wf().jobs.build).find((s) =>
      /drill input/i.test(s.name ?? ""),
    );
    const checks = (failAt: string, drill = "true") => {
      const r = spawnSync("bash", ["-c", checkStep.run], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          DRILL: drill,
          FAIL_AT: failAt,
          REF: "refs/heads/main",
        },
      });
      return r.status;
    };
    it("the input says so, and names prod-deploy:N as the alias of promote:N", () => {
      expect(input.description).toContain("upload:last");
      expect(input.description).toContain("promote:N");
      expect(input.description).toMatch(/prod-deploy:N[^.]*alias/i);
    });
    it("the up-front check accepts the old stages, upload:last, promote:1 to 8 and its alias prod-deploy:1 to 8, and nothing else", () => {
      for (const ok of [
        "",
        "build",
        "staging",
        "redline",
        "prod-preflight",
        "upload:last",
        "promote:1",
        "promote:8",
        "prod-deploy:1",
        "prod-deploy:3",
        "prod-deploy:8",
      ])
        expect(checks(ok), ok).toBe(0);
      for (const bad of [
        "prod-deploy:",
        "prod-deploy:0",
        "prod-deploy:9",
        "prod-deploy:10",
        "prod-deploy:x",
        "prod-deploy:3; echo hi",
        "deploy:3",
        "promote:",
        "promote:0",
        "promote:9",
        "promote:10",
        "promote:x",
        "upload",
        "upload:first",
        "promote:3; echo hi",
      ])
        expect(checks(bad), bad).not.toBe(0);
    });
    it("is refused without a drill", () => {
      expect(checks("upload:last", "false")).not.toBe(0);
    });
    it("the prod job maps them to DRILL_FAULT as they are, and the staging job never gets them", () => {
      const run = (failAt: string, job: "staging" | "prod") => {
        const step = stepsOf(wf().jobs[job]).find((x) =>
          /^Deploy (staging|prod)$/.test(x.name ?? ""),
        );
        const dir = mkdtempSync(join(tmpdir(), "oa-release-"));
        mkdirSync(join(dir, "scripts/ops"), { recursive: true });
        writeFileSync(
          join(dir, "scripts/ops/deploy-env.sh"),
          'echo "DRILL_FAULT=[$DRILL_FAULT]"\n',
        );
        const r = spawnSync("bash", ["-c", step.run], {
          cwd: dir,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            FAIL_AT: failAt,
            DEPLOY_ENV: "staging",
          },
        });
        return r.stdout.trim();
      };
      expect(run("upload:last", "prod")).toBe("DRILL_FAULT=[upload:last]");
      expect(run("promote:3", "prod")).toBe("DRILL_FAULT=[promote:3]");
      // The alias: prod-deploy:N is promote:N.
      expect(run("prod-deploy:3", "prod")).toBe("DRILL_FAULT=[promote:3]");
      expect(run("prod-deploy:8", "prod")).toBe("DRILL_FAULT=[promote:8]");
      expect(run("prod-deploy:3", "staging")).toBe("DRILL_FAULT=[]");
      expect(run("prod-preflight", "prod")).toBe("DRILL_FAULT=[]");
      expect(run("", "prod")).toBe("DRILL_FAULT=[]");
      // The staging job's only fault is start.
      expect(run("staging", "staging")).toBe("DRILL_FAULT=[start]");
      expect(run("upload:last", "staging")).toBe("DRILL_FAULT=[]");
      expect(run("promote:3", "staging")).toBe("DRILL_FAULT=[]");
    });
  });

  it("every action is pinned to a full commit", () => {
    for (const [n, j] of jobsOf(wf()))
      for (const s of stepsOf(j)) {
        const u = String(s.uses ?? "");
        if (!u || u.startsWith("./")) continue;
        expect(u, n).toMatch(/@[0-9a-f]{40}$/);
      }
  });

  it("event and input values reach run text only through env", () => {
    for (const [n, j] of jobsOf(wf()))
      for (const s of stepsOf(j))
        expect(String(s.run ?? ""), `${n}: ${s.name}`).not.toMatch(
          /\$\{\{\s*(inputs|github\.event)\./,
        );
  });

  it("redline, redline-fault, and prod do not silently skip when attach is skipped in a drill, and fail closed", () => {
    const w = wf();
    // Every drill-active job downstream of attach must carry an explicit
    // status-check function so GHA does not prepend implicit success().
    for (const name of [
      "staging",
      "prepare-fixtures",
      "redline",
      "redline-fault",
      "prod",
    ]) {
      expect(w.jobs[name].if, `${name} must have an explicit if`).toBeDefined();
      expect(
        String(w.jobs[name].if),
        `${name} must not rely on implicit success()`,
      ).toMatch(STATUS_CHECK_FN);
    }

    const drillBase: Record<string, JobResult> = {
      build: "success",
      "sign-staging": "success",
      "sign-prod": "skipped",
      attach: "skipped",
      staging: "success",
      "prepare-fixtures": "success",
      "prod-preflight": "success",
    };

    expect(
      evalJobIf(w, "prepare-fixtures", {
        inputs: { drill: true },
        results: drillBase,
      }),
    ).toBe(true);
    expect(
      evalJobIf(w, "redline", {
        inputs: { drill: true },
        results: { ...drillBase, "prepare-fixtures": "failure" },
      }),
    ).toBe(false);
    // Normal drill (e.g. fail_at=prod-deploy:3): attach is skipped, yet
    // staging, redline, and prod all run; redline-fault stays skipped.
    expect(
      evalJobIf(w, "staging", {
        inputs: { drill: true, fail_at: "prod-deploy:3" },
        results: drillBase,
      }),
    ).toBe(true);
    expect(
      evalJobIf(w, "redline", {
        inputs: { drill: true, fail_at: "prod-deploy:3" },
        results: drillBase,
      }),
    ).toBe(true);
    expect(
      evalJobIf(w, "redline-fault", {
        inputs: { drill: true, fail_at: "prod-deploy:3" },
        results: { ...drillBase, redline: "success" },
      }),
    ).toBe(false);
    expect(
      evalJobIf(w, "prod", {
        inputs: { drill: true, fail_at: "prod-deploy:3" },
        results: {
          ...drillBase,
          redline: "success",
          "redline-fault": "skipped",
        },
      }),
    ).toBe(true);

    // Drill with fail_at=redline: redline-fault runs when redline succeeds,
    // and prod is blocked if redline-fault fails.
    expect(
      evalJobIf(w, "redline-fault", {
        inputs: { drill: true, fail_at: "redline" },
        results: { ...drillBase, redline: "success" },
      }),
    ).toBe(true);
    expect(
      evalJobIf(w, "prod", {
        inputs: { drill: true, fail_at: "redline" },
        results: {
          ...drillBase,
          redline: "success",
          "redline-fault": "failure",
        },
      }),
    ).toBe(false);

    // staging must directly need sign-staging so a drill cannot advance when
    // sign-staging fails, cancels, or is skipped.
    expect(needsOf(w.jobs.staging)).toEqual(
      expect.arrayContaining(["build", "sign-staging", "attach"]),
    );

    // Fail-closed on cancellation or any non-success direct dependency.
    for (const bad of ["failure", "cancelled", "skipped"] as const) {
      expect(
        evalJobIf(w, "staging", {
          inputs: { drill: true },
          results: { ...drillBase, "sign-staging": bad },
        }),
        `staging with sign-staging=${bad}`,
      ).toBe(false);
      expect(
        evalJobIf(w, "staging", {
          inputs: { drill: true },
          results: { ...drillBase, build: bad },
        }),
        `staging with build=${bad}`,
      ).toBe(false);
      expect(
        evalJobIf(w, "redline", {
          inputs: { drill: true },
          results: { ...drillBase, build: bad },
        }),
        `redline with build=${bad}`,
      ).toBe(false);
      expect(
        evalJobIf(w, "redline", {
          inputs: { drill: true },
          results: { ...drillBase, staging: bad },
        }),
        `redline with staging=${bad}`,
      ).toBe(false);
      expect(
        evalJobIf(w, "redline-fault", {
          inputs: { drill: true, fail_at: "redline" },
          results: { ...drillBase, redline: bad },
        }),
        `redline-fault with redline=${bad}`,
      ).toBe(false);
      expect(
        evalJobIf(w, "prod", {
          inputs: { drill: true },
          results: { ...drillBase, redline: bad, "redline-fault": "skipped" },
        }),
        `prod with redline=${bad}`,
      ).toBe(false);
      expect(
        evalJobIf(w, "prod", {
          inputs: { drill: true },
          results: {
            ...drillBase,
            "prod-preflight": bad,
            redline: "success",
            "redline-fault": "skipped",
          },
        }),
        `prod with prod-preflight=${bad}`,
      ).toBe(false);
    }
    for (const name of [
      "staging",
      "prepare-fixtures",
      "redline",
      "redline-fault",
      "prod",
    ]) {
      expect(
        evalJobIf(w, name, {
          cancelled: true,
          inputs: { drill: true, fail_at: "redline" },
          results: {
            ...drillBase,
            redline: "success",
            "redline-fault": "success",
          },
        }),
        `${name} when cancelled`,
      ).toBe(false);
    }

    // Normal release (drill: false): successful attach permits staging,
    // redline, and prod; redline-fault stays skipped; failed/cancelled/skipped
    // attach blocks release.
    const releaseBase: Record<string, JobResult> = {
      build: "success",
      "sign-staging": "success",
      "sign-prod": "success",
      attach: "success",
      staging: "success",
      "prepare-fixtures": "success",
      "prod-preflight": "success",
    };
    expect(
      evalJobIf(w, "staging", {
        inputs: { drill: false },
        results: releaseBase,
      }),
    ).toBe(true);
    expect(
      evalJobIf(w, "redline", {
        inputs: { drill: false },
        results: releaseBase,
      }),
    ).toBe(true);
    expect(
      evalJobIf(w, "redline-fault", {
        inputs: { drill: false, fail_at: "redline" },
        results: { ...releaseBase, redline: "success" },
      }),
    ).toBe(false);
    expect(
      evalJobIf(w, "prod", {
        inputs: { drill: false },
        results: {
          ...releaseBase,
          redline: "success",
          "redline-fault": "skipped",
        },
      }),
    ).toBe(true);

    for (const bad of ["failure", "cancelled", "skipped"] as const) {
      expect(
        evalJobIf(w, "staging", {
          inputs: { drill: false },
          results: { ...releaseBase, attach: bad },
        }),
        `normal release staging with attach=${bad}`,
      ).toBe(false);
      expect(
        evalJobIf(w, "staging", {
          inputs: { drill: false },
          results: { ...releaseBase, "sign-staging": bad },
        }),
        `normal release staging with sign-staging=${bad}`,
      ).toBe(false);
      expect(
        evalJobIf(w, "redline", {
          inputs: { drill: false },
          results: { ...releaseBase, attach: bad, staging: "skipped" },
        }),
        `normal release redline blocked when attach=${bad}`,
      ).toBe(false);
      expect(
        evalJobIf(w, "prod", {
          inputs: { drill: false },
          results: {
            ...releaseBase,
            attach: bad,
            staging: "skipped",
            redline: "skipped",
            "redline-fault": "skipped",
          },
        }),
        `normal release prod blocked when attach=${bad}`,
      ).toBe(false);
    }
  });
});

// cloud #729 PR 3: the old chain is gone, and nothing else listens for it.

const DELETED = [
  ".github/workflows/cloud-release-stage.yml",
  ".github/workflows/cloud-release-prod.yml",
  ".github/workflows/hosted-release.yml",
  ".github/workflows/release-retry.yml",
  ".github/workflows/redline-retry.yml",
  ".github/workflows/hosted-release-alert.yml",
  "scripts/ci/hosted-release.test.ts",
  "scripts/ci/cloud-release-stage.test.ts",
  "scripts/ci/cloud-release-prod.test.ts",
  "scripts/ci/release-retry.test.ts",
  "scripts/ci/redline-retry.test.ts",
  "scripts/ci/hosted-release-alert.test.ts",
  "scripts/ci/staging-first-gate.sh",
  "scripts/ci/staging-first-gate.test.ts",
  "scripts/ci/tag-passed-checks.sh",
  "scripts/ci/tag-passed-checks.test.ts",
];
const WORKFLOW_RUN_OK = [
  "release-watch.yml",
  "pin-land.yml",
  "cloud-flaky-tracker.yml",
];
const FORBIDDEN_TEXT = [
  "waiting 60s",
  "STAGING_RELEASE_CHAIN",
  "PROD_RELEASE_CHAIN",
];
const filesIn = (prefix: string, re: RegExp) =>
  cloudFiles(root, prefix)
    .filter((f) => re.test(f))
    .map((f) => join(root, f));

describe("the old release chain is gone (cloud #729 PR 3)", () => {
  it("none of the deleted files exists", () => {
    expect(cloudFiles(root).filter((f) => DELETED.includes(f))).toEqual([]);
  });

  it("only release-watch, pin-land and the flaky tracker have an on.workflow_run trigger", () => {
    const withTrigger = filesIn(".github/workflows/", /\.ya?ml$/)
      .filter((f) => {
        const on = parse(readFileSync(f, "utf8"))?.on ?? {};
        return Object.keys(on).includes("workflow_run");
      })
      .map((f) => f.split("/").pop());
    expect(withTrigger.sort()).toEqual([...WORKFLOW_RUN_OK].sort());
  });

  it("no workflow or CI script waits 60s or reads a release chain variable", () => {
    const files = [
      ...filesIn(".github/workflows/", /\.ya?ml$/),
      ...filesIn("scripts/ci/", /\.(sh|ts|mjs)$/).filter(
        (f) => !f.endsWith("release-workflow.test.ts"),
      ),
    ];
    const hits = files.flatMap((f) => {
      const t = readFileSync(f, "utf8");
      return FORBIDDEN_TEXT.filter((x) => t.includes(x)).map(
        (x) => `${f}: ${x}`,
      );
    });
    expect(hits).toEqual([]);
  });

  it("the watcher covers release, pin-bump and pin-land; pin-bump and pin-land are not rerun", () => {
    const on = parse(readFileSync(join(DIR, "release-watch.yml"), "utf8")).on;
    expect(on.workflow_run.workflows).toEqual([
      "release",
      "pin-bump",
      "pin-land",
    ]);
  });

  it("prod's first step is the same red-line check the hand path runs, judging needs.redline", () => {
    const prod = wf().jobs.prod;
    const step = stepsOf(prod).find((s) =>
      String(s.run ?? "").includes("tag-redline-green.ts"),
    );
    expect(step).toBeDefined();
    // Before any deploy step; the run never reads its own jobs (--needs).
    const i = stepsOf(prod).indexOf(step);
    expect(
      stepsOf(prod).findIndex((s) =>
        String(s.run ?? "").includes("deploy-env.sh"),
      ),
    ).toBeGreaterThan(i);
    expect(step.run).toContain('--needs "$REDLINE"');
    expect(step.env.REDLINE).toBe("${{ needs.redline.result }}");
    expect(step.run).not.toMatch(/gh api|actions\/runs/);
  });

  it("one issue per failure: pin-bump and pin-land have no report job of their own", () => {
    for (const f of ["pin-bump.yml", "pin-land.yml"]) {
      const w = parse(readFileSync(join(DIR, f), "utf8"));
      expect(Object.keys(w.jobs)).not.toContain("report");
      expect(readFileSync(join(DIR, f), "utf8")).not.toMatch(
        /title="pin-(bump|land) failed"/,
      );
    }
  });

  it("pin-land lands when CI, a release or a manual deploy ends", () => {
    const on = parse(readFileSync(join(DIR, "pin-land.yml"), "utf8")).on;
    expect(on.workflow_run.workflows).toEqual([
      "CI",
      "release",
      "deploy-hosted-platform",
    ]);
  });
});

describe("the shape checks catch what they claim", () => {
  const base = () => ({
    on: { workflow_dispatch: {} },
    jobs: {
      build: {
        steps: [
          { uses: "actions/checkout@x", with: { ref: "${{ github.sha }}" } },
        ],
      },
    },
  });
  it("a checkout of main or a tag is caught", () => {
    for (const ref of ["main", "refs/tags/v1.2.3", "${{ github.ref }}"]) {
      const w: Any = base();
      w.jobs.build.steps.push({ uses: "actions/checkout@x", with: { ref } });
      expect(badCheckouts(w), ref).toHaveLength(1);
    }
    const w: Any = base();
    w.jobs.build.steps.push({ uses: "actions/checkout@x" });
    expect(badCheckouts(w)).toHaveLength(1);
  });
  it("a step reading this run's jobs is caught", () => {
    for (const run of [
      'gh api "repos/$R/actions/runs/$GITHUB_RUN_ID/jobs"',
      'gh api "repos/$R/actions/runs/${GITHUB_RUN_ID}/attempts/2/jobs?per_page=100"',
      'gh api "repos/$R/actions/runs/${{ github.run_id }}/jobs"',
      'gh api "repos/$R/actions/runs/9/attempts/$N/jobs"',
      "gh run view 1 --json jobs",
      "gh run watch 1",
    ]) {
      const w: Any = base();
      w.jobs.build.steps.push({ run });
      expect(selfReads(w), run).toHaveLength(1);
    }
  });
  it("this run's id in an artifact name or a download, or its start time, is not a job-list read", () => {
    for (const run of [
      'gh run download "$GITHUB_RUN_ID" -R "$R" -n "t19-up-${GITHUB_RUN_ID}-1" -D d',
      'gh api "repos/$R/actions/runs/$GITHUB_RUN_ID" --jq .run_started_at',
      "echo ${{ github.run_id }}",
    ]) {
      const w: Any = base();
      w.jobs.build.steps.push({ run });
      expect(selfReads(w), run).toEqual([]);
    }
  });
  it("a job-list read inside a called workflow is caught, however deep", () => {
    const read = (f: string): Any =>
      f === "mid.yml"
        ? {
            on: { workflow_call: {} },
            jobs: { m: { uses: "./.github/workflows/leaf.yml" } },
          }
        : {
            on: { workflow_call: {} },
            jobs: {
              l: {
                steps: [
                  {
                    name: "peek",
                    run: 'gh api "repos/$R/actions/runs/$GITHUB_RUN_ID/attempts/$A/jobs"',
                  },
                ],
              },
            },
          };
    const w: Any = {
      ...base(),
      jobs: { c: { uses: "./.github/workflows/mid.yml" } },
    };
    expect(calledWorkflows(w, read).map(([f]) => f)).toEqual([
      "mid.yml",
      "leaf.yml",
    ]);
    expect(allSelfReads(w, read)).toEqual(["leaf.yml: l: peek"]);
    // A clean called workflow adds nothing.
    expect(
      allSelfReads(w, (f) => ({
        jobs:
          f === "mid.yml"
            ? { m: { uses: "./.github/workflows/ok.yml" } }
            : { o: { steps: [{ run: "echo hi" }] } },
      })),
    ).toEqual([]);
  });
  it("a production credential reaching a drill is caught, in release.yml or a called workflow", () => {
    const G = "${{ !inputs.drill && secrets.REDLINE_PROD_R2_TOKEN || '' }}";
    const read =
      (callee: Any) =>
      (f: string): Any =>
        f === "c.yml" ? callee : { jobs: {} };
    const clean: Any = {
      jobs: {
        r: {
          steps: [
            {
              env: {
                T: "${{ toJSON(inputs.prod_inventory) != 'false' && secrets.REDLINE_PROD_R2_TOKEN || '' }}",
              },
            },
          ],
        },
      },
    };
    const call = (over: Any = {}) => ({
      jobs: {
        c: {
          uses: "./.github/workflows/c.yml",
          with: { prod_inventory: "${{ !inputs.drill }}" },
          secrets: { REDLINE_PROD_R2_TOKEN: G },
          ...over,
        },
      },
    });
    expect(drillProdCreds(call(), read(clean))).toEqual([]);
    // Passed ungated at the call.
    expect(
      drillProdCreds(
        call({
          secrets: {
            REDLINE_PROD_R2_TOKEN: "${{ secrets.REDLINE_PROD_R2_TOKEN }}",
          },
        }),
        read(clean),
      ),
    ).toHaveLength(1);
    // Inherited.
    expect(
      drillProdCreds(call({ secrets: "inherit" }), read(clean)),
    ).toHaveLength(1);
    // The prod input left on in a drill.
    // (and the callee's gated read is then not off either).
    expect(
      drillProdCreds(call({ with: { prod_inventory: true } }), read(clean)),
    ).toEqual([
      "c: with prod_inventory: true is not off in a drill",
      "c.yml: r: ${{ toJSON(inputs.prod_inventory) != 'false' && secrets.REDLINE_PROD_R2_TOKEN || '' }}",
    ]);
    // The callee reads its Environment's prod secret without the input.
    const ungated: Any = {
      jobs: {
        r: {
          environment: "redline-staging",
          steps: [{ env: { T: "${{ secrets.REDLINE_PROD_R2_TOKEN }}" } }],
        },
      },
    };
    expect(drillProdCreds(call(), read(ungated))).toEqual([
      "c.yml: r: ${{ secrets.REDLINE_PROD_R2_TOKEN }}",
    ]);
    // A callee job in a prod Environment.
    expect(
      drillProdCreds(
        call(),
        read({ jobs: { r: { environment: "hosted-prod-deploy" } } }),
      ),
    ).toEqual(["c.yml: r: environment hosted-prod-deploy"]);
    // In release.yml: a step that runs in a drill with a prod secret.
    const step = (s: Any): Any => ({ jobs: { j: { steps: [s] } } });
    expect(
      drillProdCreds(step({ env: { T: "${{ secrets.X_PROD_KEY }}" } })),
    ).toHaveLength(1);
    expect(
      drillProdCreds(
        step({
          if: "${{ !inputs.drill }}",
          env: { T: "${{ secrets.X_PROD_KEY }}" },
        }),
      ),
    ).toEqual([]);
    expect(
      drillProdCreds(
        step({
          env: { T: "${{ !inputs.drill && secrets.X_PROD_KEY || '' }}" },
        }),
      ),
    ).toEqual([]);
  });

  it("a prod Environment in a drill is caught", () => {
    const w: Any = base();
    w.jobs.p = { environment: "hosted-prod-deploy" };
    expect(drillProd(w)).toHaveLength(1);
    w.jobs.p = {
      environment: "${{ inputs.drill && 'hosted-prod' || 'hosted-staging' }}",
    };
    expect(drillProd(w)).toHaveLength(1);
    w.jobs.p = { if: "${{ !inputs.drill }}", environment: "hosted-prod" };
    expect(drillProd(w)).toEqual([]);
    w.jobs.p = { environment: "${{ vars.ENV }}" };
    expect(() => drillProd(w)).toThrow(/unreadable/);
  });

  it("implicit success() skips downstream jobs when a transitive ancestor is skipped", () => {
    const w: Any = {
      jobs: {
        attach: { if: "${{ !inputs.drill }}" },
        staging: {
          needs: ["attach"],
          if: "${{ !cancelled() && (needs.attach.result == 'success' || (inputs.drill && needs.attach.result == 'skipped')) }}",
        },
        redlineNoIf: { needs: ["staging"] },
        redlineFaultNoStatusFn: {
          needs: ["redlineNoIf"],
          if: "${{ inputs.drill && inputs.fail_at == 'redline' }}",
        },
      },
    };
    const results: Record<string, JobResult> = {
      attach: "skipped",
      staging: "success",
      redlineNoIf: "success",
    };
    expect(evalJobIf(w, "staging", { inputs: { drill: true }, results })).toBe(
      true,
    );
    expect(
      evalJobIf(w, "redlineNoIf", { inputs: { drill: true }, results }),
    ).toBe(false);
    expect(
      evalJobIf(w, "redlineFaultNoStatusFn", {
        inputs: { drill: true, fail_at: "redline" },
        results,
      }),
    ).toBe(false);
  });

  it("evalJobIf scopes needs.<job>.result strictly to declared direct needs", () => {
    const w: Any = {
      jobs: {
        a: {},
        b: { needs: ["a"] },
        // `a` is a transitive ancestor of `c`, not a direct `needs` of `c`.
        c: {
          needs: ["b"],
          if: "${{ !cancelled() && needs.a.result == 'success' && needs.b.result == 'success' }}",
        },
        // Undeclared `needs.a.result` evaluates to empty/falsy.
        d: {
          needs: ["b"],
          if: "${{ !cancelled() && needs.a.result }}",
        },
        e: {
          needs: ["b"],
          if: "${{ !cancelled() && needs.a.result == '' }}",
        },
      },
    };
    const results: Record<string, JobResult> = { a: "success", b: "success" };
    expect(evalJobIf(w, "c", { results })).toBe(false);
    expect(evalJobIf(w, "d", { results })).toBe(false);
    expect(evalJobIf(w, "e", { results })).toBe(true);
    // Declaring `a` in direct `needs` allows the lookup to succeed.
    w.jobs.c.needs = ["a", "b"];
    expect(evalJobIf(w, "c", { results })).toBe(true);
  });
});
