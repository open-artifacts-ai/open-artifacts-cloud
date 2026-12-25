import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Exec, sleeper } from "./gh-retry.ts";
import {
  land,
  landBranchOf,
  PIN_ONLY_STEP,
  type Pin,
  PUBLIC_REPO,
} from "./pin-bump.ts";
import {
  inspect,
  issueKeys,
  repair,
  repairKey,
  report,
  type Watch,
} from "./reconcile-release.ts";
import { covers, readMain } from "./release-watch.ts";

const repo = "open-artifacts-ai/open-artifacts-cloud";
const sha = (c: string) => c.repeat(40);
const pinFile = (p: Pin) => `tag=${p.tag}\nsha=${p.sha}\n`;
const old = {
  tag: "v0.519.0",
  sha: "8cdc4e88a8e134f51a4639836e9cd6e051726ca6",
};
const first = {
  tag: "v0.520.0",
  sha: "8779b52f7f7e415ab117def778cd6bb1c4fd8b67",
};
const last = {
  tag: "v0.522.2",
  sha: "164c4bf73f1769a705796c02b5f76cd903421eac",
};
const at = "2026-12-17T02:46:38Z";
const iso = (ms: number) => new Date(ms).toISOString();
const ok = (value: unknown) => ({
  code: 0,
  stdout: typeof value === "string" ? value : JSON.stringify(value),
  stderr: "",
});
const fail = (stderr: string) => ({ code: 1, stderr, stdout: "" });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reconcile-test-"));
  vi.spyOn(sleeper, "sleep").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const run = (
  name: string,
  id: number,
  head_sha: string,
  conclusion: string | null,
  head_branch = "main",
) => ({
  id,
  head_sha,
  head_branch,
  path: `.github/workflows/${name}.yml`,
  event: name === "pin-land" ? "workflow_run" : "push",
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  run_attempt: 1,
  display_title: name,
  created_at: at,
  updated_at: at,
  html_url: `https://github.com/${repo}/actions/runs/${id}`,
});
type Run = ReturnType<typeof run>;
const job = (
  r: Run,
  name: string,
  step: string,
  conclusion = r.conclusion,
  id = 100,
) => ({
  id,
  name,
  head_sha: r.head_sha,
  run_id: r.id,
  run_attempt: r.run_attempt,
  status: "completed",
  conclusion,
  steps: [
    { name: step, status: "completed", conclusion },
    { name: PIN_ONLY_STEP, status: "completed", conclusion: "skipped" },
  ],
});
type Issue = {
  number: number;
  title: string;
  created_at: string;
  body: string;
  state: string;
  user: { login: string };
};

// Stateful GitHub facade. The observer sees only GETs. The action and
// notification writers have disjoint capabilities, just like the workflow.
function world() {
  const issues: Issue[] = [];
  const writes: string[][] = [];
  const reads: string[] = [];
  const receipts: Run[] = [];
  const tags = new Map([old, first, last].map((p) => [p.tag, p.sha]));
  const api = {
    main: sha("a"),
    pin: old,
    target: first,
    base: sha("a"),
    head: sha("b"),
    staged: true,
    lander: run("pin-land", 49962006987, sha("a"), "failure"),
    ci: run("ci", 49961457445, sha("b"), "failure", landBranchOf(first.tag)),
    release: undefined as Run | undefined,
    previousRelease: undefined as Run | undefined,
    previousPin: undefined as Pin | undefined,
    jobs: undefined as ReturnType<typeof job>[] | undefined,
    earlierCi: [] as Run[],
    prod: "success",
    verified: true,
    busy: false,
    compare: "ahead",
    missing: "",
    issueDown: false,
    artifact: "ok",
    action: "failed",
    annotations: [] as string[],
    failAnnotations: false,
    problem: "",
    issueDownOnWrite: false,
    gateAttempt: undefined as number | undefined,
    beforeRetry: undefined as (() => void) | undefined,
    beforeMainRead: undefined as (() => void) | undefined,
    extraPin: "",
    mainWrites: 0,
    moveOnPatch: false,
  };
  const branch = () => landBranchOf(api.target.tag);
  const event = (): Watch["event"] => ({
    workflow: "pin-land",
    id: api.lander.id,
    attempt: api.lander.run_attempt,
  });
  const read: Exec = (cmd, args) => {
    if (cmd !== "gh" || args[0] !== "api" || args.includes("-X"))
      throw new Error("observer wrote");
    const path = args.find((x) => x.startsWith("repos/")) ?? "";
    const route = path.replace(`repos/${repo}/`, "");
    reads.push(route);
    if (api.missing && route.includes(api.missing)) return fail("HTTP 403");
    if (path === `repos/${PUBLIC_REPO}/releases?per_page=30`)
      return ok([
        {
          draft: false,
          prerelease: false,
          tag_name: api.target.tag,
          published_at: at,
        },
      ]);
    if (path.startsWith(`repos/${PUBLIC_REPO}/commits/refs/tags/`))
      return ok(tags.get(path.split("/").at(-1) ?? "") ?? "missing");
    if (path.startsWith(`repos/${PUBLIC_REPO}/compare/`)) {
      const base = path.split("/").at(-1)?.split("...")[0];
      return ok({
        status: api.compare,
        ahead_by: 1,
        behind_by: 0,
        base,
        merge: base,
        total_commits: 1,
        commits: [
          { sha: api.target.sha, commit: { message: "Add new rate key" } },
        ],
      });
    }
    if (route === "git/ref/heads/main") {
      api.beforeMainRead?.();
      return ok(api.main);
    }
    if (route === `git/ref/heads/${branch()}`) return ok(api.head);
    if (route.startsWith("contents/")) {
      const ref = route.split("?ref=")[1];
      if (api.previousPin && ref === api.previousRelease?.head_sha)
        return ok(pinFile(api.previousPin));
      if (ref === api.head) return ok(pinFile(api.target));
      return ok(pinFile(api.pin) + api.extraPin);
    }
    if (route.startsWith("issues?")) {
      if (api.issueDown) return fail("HTTP 429");
      expect(args).toContain("--paginate");
      expect(args).toContain("--slurp");
      expect(args).not.toContain("--jq");
      return ok([
        [{ title: "pin failed: pin-land", number: 10, pull_request: {} }],
        issues.filter((i) => i.state === "open"),
      ]);
    }
    if (route === "git/matching-refs/heads/pin-land/")
      return ok(
        api.staged
          ? [{ ref: `refs/heads/${branch()}`, object: { sha: api.head } }]
          : [],
      );
    if (route === `commits/${api.head}`)
      return ok({
        author: { login: "open-artifacts-release[bot]" },
        committer: { login: "web-flow" },
        commit: { message: "bump", verification: { verified: api.verified } },
        parents: [{ sha: api.base }],
      });
    if (route.startsWith("compare/")) {
      const files = route.endsWith(api.head)
        ? ["PUBLIC_PIN", "SYNCED_FROM"]
        : ["apps/port.ts"];
      return ok({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        files: files.map((filename) => ({
          filename,
          status: "modified",
          sha: sha("1"),
        })),
      });
    }
    if (route === `git/commits/${api.main}`)
      return ok({ tree: { sha: sha("3") } });
    if (route === "rules/branches/main")
      return ok([
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "lint" }] },
        },
      ]);
    if (route.includes("/runs?status=completed")) {
      return ok(
        [api.release, api.previousRelease].flatMap((r) =>
          r
            ? [
                {
                  id: r.id,
                  status: r.status,
                  conclusion: r.conclusion,
                  event: r.event,
                  attempt: api.gateAttempt ?? r.run_attempt,
                  title: r.display_title,
                  branch: "main",
                  at: r.updated_at,
                },
              ]
            : [],
        ),
      );
    }
    if (route.includes("/runs?status=")) return ok(api.busy ? 1 : 0);
    if (route.startsWith("actions/workflows/ci.yml/")) {
      expect(route).toContain(
        `branch=${encodeURIComponent(branch())}&head_sha=${api.head}`,
      );
      return ok({ workflow_runs: [...api.earlierCi, api.ci] });
    }
    if (route.startsWith("actions/workflows/release.yml/"))
      return ok({
        workflow_runs: [api.release, api.previousRelease].filter(Boolean),
      });
    if (route.startsWith("actions/workflows/pin-"))
      return ok({
        workflow_runs: receipts
          .filter(
            (r) =>
              route.includes(r.path.split("/").at(-1) ?? "") &&
              (!route.includes("event=workflow_dispatch") ||
                r.event === "workflow_dispatch"),
          )
          .slice(0, 100),
      });
    if (route.startsWith("check-runs/")) {
      if (api.failAnnotations) return fail("HTTP 403");
      return ok([
        api.annotations.map((message) => ({
          message,
          path: ".github",
          annotation_level: "failure",
        })),
      ]);
    }
    if (route.endsWith("/artifacts?per_page=100")) {
      if (api.artifact === "upload") return ok({ artifacts: [] });
      return ok({
        artifacts: [
          {
            name: "pin-land-triage-1",
            id: 8,
            expired: api.artifact === "expired",
          },
        ],
      });
    }
    const match = /^actions\/runs\/(\d+)(.*)$/.exec(route);
    if (match) {
      const r = [
        api.lander,
        api.ci,
        api.release,
        api.previousRelease,
        ...receipts,
      ].find((r) => r?.id === Number(match[1]));
      if (!r) return fail("HTTP 404");
      if (!match[2]) {
        if (r !== api.lander && !args.includes("--jq")) api.beforeRetry?.();
        return ok(r);
      }
      if (match[2].includes("/jobs?")) {
        const jobs =
          r === api.ci
            ? (api.jobs ?? [
                job(r, "lint", api.problem || "test (private packages)"),
              ])
            : r === api.lander
              ? [job(r, "land", "Land")]
              : r.path.endsWith("pin-bump.yml")
                ? [job(r, "stage", "Take the lockfile as data")]
                : [
                    job(
                      r,
                      "prod",
                      "Deploy prod",
                      r.conclusion === "success" ? api.prod : r.conclusion,
                    ),
                  ];
        const page = { jobs, total_count: jobs.length };
        return ok(args.includes("--slurp") ? [page] : page);
      }
    }
    return fail(`unexpected GET ${args.join(" ")}`);
  };
  const watch: Watch = {
    read,
    repo,
    now: Date.parse(at) + 10 * 60_000,
    direct: true,
    event: event(),
    artifact: () => {
      if (api.artifact === "download") throw new Error("HTTP 429");
      if (api.artifact === "corrupt") return "bad zip";
      return JSON.stringify({
        action: api.action,
        branch: branch(),
        branchHeadSha: api.head,
        stagedSha: api.head,
        publicTag: api.target.tag,
        publicSha: api.target.sha,
        base: api.base,
        runAttempt: api.artifact === "stale" ? 7 : 1,
        ...(api.action === "failed"
          ? { ciRunId: api.ci.id, ciRunAttempt: api.ci.run_attempt }
          : {}),
      });
    },
  };
  const notify: Exec = (_, args) => {
    writes.push(args);
    if (api.issueDownOnWrite) return fail("HTTP 429");
    const data = JSON.parse(
      readFileSync(args[args.indexOf("--input") + 1], "utf8"),
    );
    if (args.includes("POST")) {
      expect(data.labels).toEqual(["blocker"]);
      issues.push({
        ...data,
        number: issues.length + 100,
        created_at: iso(watch.now),
        state: "open",
        user: { login: "github-actions[bot]" },
      });
    } else {
      const issue = issues.find((i) =>
        args.some((a) => a.endsWith(`/issues/${i.number}`)),
      );
      if (!issue) throw new Error("unknown issue");
      Object.assign(issue, data);
    }
    return ok("");
  };
  const write: Exec = (_, args) => {
    writes.push(args);
    if (args[0] === "workflow" && args[1] === "run") {
      const name = args[2].replace(".yml", "");
      receipts.push({
        ...run(name, 1000 + receipts.length, api.main, "success"),
        display_title: `${name} recovery ${args.at(-1)?.split("=")[1]}`,
        event: "workflow_dispatch",
      });
    } else if (args[0] === "run" && args[1] === "rerun") {
      const r = [api.ci, api.release, api.previousRelease].find(
        (run) => run?.id === Number(args[2]),
      );
      if (!r) throw new Error("unknown run");
      r.run_attempt++;
      r.status = "queued";
      r.conclusion = null;
    } else throw new Error("unexpected write");
    return ok("");
  };
  const landWriter: Exec = (_, args) => {
    writes.push(args);
    if (args.includes("DELETE")) {
      api.staged = false;
      return ok("");
    }
    if (args.includes(`repos/${repo}/git/refs/heads/main`)) {
      expect(args).toContain("force=false");
      expect(args).toContain(`sha=${api.head}`);
      if (api.moveOnPatch) {
        api.main = sha("e");
        api.moveOnPatch = false;
        return fail("Update is not a fast forward (HTTP 422)");
      }
      expect(api.base).toBe(api.main);
      expect(api.ci.conclusion).toBe("success");
      api.mainWrites++;
      api.main = api.head;
      api.pin = api.target;
      return ok("");
    }
    if (args[1]?.endsWith("/git/trees")) return ok(sha("8"));
    if (args[1]?.endsWith("/git/commits")) return ok(sha("9"));
    if (args.some((a) => a.endsWith("/git/refs")))
      return fail("Reference already exists");
    if (args.includes(`repos/${repo}/git/refs/heads/${branch()}`)) {
      api.head = sha("9");
      api.base = api.main;
      api.ci = run("ci", api.ci.id + 1, api.head, null, branch());
      return ok("");
    }
    throw new Error("unexpected land write");
  };
  const publish = (key: string) =>
    report(watch, key, notify, join(dir, "body.json"));
  const sync = () => issueKeys(inspect(watch)).map(publish);
  const apply = (key: string) => repair(watch, key, write);
  const doLand = () =>
    land({ read, exec: landWriter, repo, publicRepo: PUBLIC_REPO });
  return {
    api,
    issues,
    writes,
    reads,
    receipts,
    watch,
    sync,
    apply,
    publish,
    tags,
    doLand,
  };
}

describe("incident replays", () => {
  // The actual pin, staged commit and CI identities at the first failure,
  // superseding failure, premature close and successful fast-forward.
  it.each([
    {
      issue: 937,
      from: old,
      initial: first,
      target: last,
      since: at,
      base: "62819767ddae938f4dfd3fbc7fc593c688d9c4f4",
      staged: "403877c3632d53fff80ae2a99965bdae314e7490",
      red: 49961457445,
      failedLand: 49962006987,
      replacement: "90ceb1e1d3d914547ca8734ef2fd94fe61358c92",
      replacedCi: 50147291002,
      replacedLand: 50148171568,
      retest: 50150361383,
      retestAt: "2026-12-17T20:29:33Z",
      parent: "c2ce34e5e9fb5e8e5bae2a7d025212bb893c97c2",
      green: 50150440401,
      landed: "824f2b3c54e1fa16a0ade573c012f4a77c3d23cc",
    },
    {
      issue: 917,
      from: {
        tag: "v0.505.2",
        sha: "0a2607f873603250b8ffa65e8eea4a77a5cdb48e",
      },
      initial: {
        tag: "v0.506.0",
        sha: "a28d4d5e954d6fbe299b50cbed5ed9eab5de6ccb",
      },
      target: {
        tag: "v0.507.0",
        sha: "85914de2336001509555acbd06a7c1f0ba38c346",
      },
      since: "2026-12-14T21:31:51Z",
      base: "c72dffdc3dcc50ec1303058a739956c5ca3a2a43",
      staged: "d66ed43758a7e398f47e18de4babc2368e52febf",
      red: 49397148168,
      failedLand: 49397838145,
      replacement: "076947cc4bf7dec27e895add8cf9a94cbd2df0ba",
      replacedCi: 49418242447,
      replacedLand: 49418911249,
      retest: 49422034735,
      retestAt: "2026-12-14T23:43:20Z",
      parent: "394121d9b0fd1c972ea310edef10aa27ba3364f7",
      green: 49422097901,
      landed: "194a98b3ea4415654352bf458422921ea9f46d61",
    },
  ])(
    "#$issue retains the first block across supersession, retest and waiting",
    (x) => {
      const { api, tags, issues, watch, sync, doLand } = world();
      for (const p of [x.from, x.initial, x.target]) tags.set(p.tag, p.sha);
      api.main = api.base = x.base;
      api.pin = x.from;
      api.target = x.initial;
      api.head = x.staged;
      api.ci = run(
        "ci",
        x.red,
        x.staged,
        "failure",
        landBranchOf(x.initial.tag),
      );
      api.lander = {
        ...run("pin-land", x.failedLand, x.base, "failure"),
        updated_at: x.since,
      };
      watch.now = Date.parse(x.since);
      watch.event = { workflow: "pin-land", id: x.failedLand, attempt: 1 };
      expect(sync()).toEqual([true]);
      expect(issues[0].body).toContain(String(x.red));
      expect(issues[0].body).toContain(x.initial.sha);
      expect(sync()).toEqual([]);
      api.head = x.replacement;
      api.target = x.target;
      api.ci = run(
        "ci",
        x.replacedCi,
        api.head,
        "failure",
        landBranchOf(x.target.tag),
      );
      api.lander.id = x.replacedLand;
      watch.event.id = x.replacedLand;
      expect(sync()).toEqual([true]);
      expect(issues).toHaveLength(1);
      expect(issues[0].body).toContain(x.target.sha);
      expect(issues[0].body).toContain(String(x.replacedCi));
      expect(inspect(watch).repair).toBeUndefined();

      api.main = api.base = x.parent;
      api.head = x.landed;
      api.ci = run("ci", x.green, x.landed, null, landBranchOf(x.target.tag));
      api.lander = run("pin-land", x.retest, x.parent, "success");
      watch.event.id = x.retest;
      watch.now = Date.parse(x.retestAt);
      for (const action of ["retest", "waiting", "idle", "already", "landed"]) {
        api.action = action;
        const out = inspect(watch);
        expect(out.summary.join("\n")).toContain(`Lander · ${action}`);
        expect(out.notices.some((n) => n.close)).toBe(false);
        sync();
        expect(issues[0].state).toBe("open");
        expect(issues[0].body).toContain(x.since);
        expect(issues[0].body).toContain(String(x.replacedCi));
        expect(issues[0].body.match(/### Last failure evidence/g)).toHaveLength(
          1,
        );
      }
      api.ci.status = "completed";
      api.ci.conclusion = "success";
      expect(doLand()[0].result).toEqual({ action: "landed", sha: x.landed });
      // The successful land event is lost. No artifact or prod job is needed.
      watch.event = undefined;
      expect(sync()).toEqual([true]);
      expect(issues[0].state).toBe("closed");
      expect(issues[0].body).toContain(x.landed);
      expect(issues[0].body).toContain("tracked by release.yml separately");
      expect(sync()).toEqual([]);
      expect(api.mainWrites).toBe(1);
    },
  );

  it.each(["upload", "download", "expired", "corrupt", "stale"])(
    "survives %s loss (49186596026 upload and 48632842220 download)",
    (loss) => {
      const { api, issues, watch, sync } = world();
      api.artifact = loss;
      const out = inspect(watch);
      expect(out.repair).toBeUndefined();
      expect(sync()).toEqual([true]);
      expect(issues[0].body).toContain(api.target.sha);
      expect(issues[0].body).toContain("/49961457445/attempts/1");
      expect(issues[0].body).toContain("test (private packages)");
      expect(issues[0].body).toContain("scripts/dev-overlay.sh");
      expect(issues[0].body).toContain("Add new rate key");
      api.lander.conclusion = "success";
      api.action = "retest";
      api.staged = false;
      sync();
      expect(issues[0].state).toBe("open");
    },
  );

  it("writes durable evidence before notification and recovers on a later sweep", () => {
    const { api, issues, watch, sync } = world();
    api.issueDownOnWrite = true;
    api.artifact = "upload";
    const original = inspect(watch).summary.join("\n");
    expect(() => sync()).toThrow("429");
    for (const field of [
      "Owner",
      "age 10 min",
      "Failed step",
      "Root signature",
      "Diff",
      "CI",
      "Next action",
      "test (private packages)",
      "/49961457445/attempts/1",
      old.sha,
      first.sha,
    ])
      expect(original).toContain(field);
    api.issueDown = true;
    watch.event = undefined;
    const sweep = inspect(watch);
    expect(sweep.summary.join("\n")).toContain("/49961457445/attempts/1");
    expect(issueKeys(sweep)).toEqual([]);
    api.issueDown = api.issueDownOnWrite = false;
    expect(sync()).toEqual([true]);
    expect(issues[0].body).toContain(at);
  });

  it("reports failed push CI without inventing a failed lander when the event is missing", () => {
    const { api, issues, watch, sync } = world();
    watch.event = undefined;
    api.problem = "Upload issue body";
    api.failAnnotations = true;
    const out = inspect(watch);
    expect(out.repair).toBeUndefined();
    expect(sync()).toEqual([true]);
    const evidence = issues[0].body;
    for (const field of [
      "Inconclusive",
      "HTTP 403",
      "Upload issue body",
      "/49961457445/attempts/1",
      "Staged push CI",
      first.sha,
    ]) {
      expect(evidence).toContain(field);
    }
    expect(evidence).not.toContain("pin-land failed (attempt");
  });
});

describe("independent public evidence", () => {
  it("migrates the original #937 body using both full compare SHAs and the issue creation time", () => {
    const { api, issues, watch, sync } = world();
    watch.event = undefined;
    issues.push({
      number: 937,
      user: { login: "github-actions[bot]" },
      title: "pin failed: pin-land",
      state: "open",
      created_at: at,
      body: [
        "- Pin: `v0.519.0` (`8cdc4e8`) -> `v0.520.0` (`8779b52`)",
        `- Range: [compare](https://github.com/${PUBLIC_REPO}/compare/${old.sha}...${first.sha})`,
      ].join("\n"),
    });
    api.main = sha("f");
    api.pin = api.target = last;
    api.staged = false;
    api.compare = "diverged";
    sync();
    expect(issues[0].state).toBe("open");
    expect(issues[0].body).toContain(at);
    api.compare = "ahead";
    expect(sync()).toEqual([true]);
    expect(issues[0].state).toBe("closed");
    expect(issues[0].body).toContain(first.sha);
  });

  it("requires the full pair or a strict newer descendant with both tag resolutions", () => {
    const { api, watch, tags } = world();
    expect(covers(watch.read, first, first)).toBe(true);
    expect(covers(watch.read, { ...first, sha: old.sha }, first)).toBe(false);
    expect(covers(watch.read, old, first)).toBe(false);
    expect(covers(watch.read, last, first)).toBe(true);
    for (const result of ["identical", "behind", "diverged", "unknown"]) {
      api.compare = result;
      expect(covers(watch.read, last, first)).toBe(false);
    }
    api.compare = "ahead";
    tags.set(first.tag, sha("0"));
    expect(covers(watch.read, last, first)).toBe(false);
    expect(covers(watch.read, first, first)).toBe(false);
  });

  it("does not close when proof changes between observation and write", () => {
    const { api, sync, issues, publish, watch } = world();
    sync();
    api.staged = false;
    watch.event = undefined;
    api.main = sha("f");
    api.pin = api.target = last;
    const out = inspect(watch);
    expect(out.notices[0].close).toBe(true);
    api.compare = "diverged";
    expect(publish(issueKeys(out)[0])).toBe(false);
    expect(issues[0].state).toBe("open");
    api.compare = "ahead";
    api.extraPin = "sha=broken\n";
    expect(() => readMain(watch.read, repo)).toThrow("duplicate");
    expect(publish(issueKeys(out)[0])).toBe(false);
    api.extraPin = "";
    api.missing = "/compare/";
    expect(publish(issueKeys(out)[0])).toBe(false);
    api.missing = "";
    expect(sync()).toEqual([true]);
    expect(issues[0].state).toBe("closed");
  });

  it("a mismatched public SHA cannot advance the issue, even if the workflow claimed success", () => {
    const { api, sync, issues, watch } = world();
    sync();
    api.lander.conclusion = "success";
    api.action = "landed";
    api.pin = { tag: api.target.tag, sha: old.sha };
    const out = inspect(watch);
    expect(out.summary.join("\n")).toContain("disagrees");
    expect(out.repair).toBeUndefined();
    sync();
    expect(issues[0].state).toBe("open");
  });

  it("refuses a stale close when main moves after the reporter has read the pin", () => {
    const { api, sync, issues, publish, watch } = world();
    sync();
    api.staged = false;
    watch.event = undefined;
    api.main = api.head;
    api.pin = api.target;
    const [key] = issueKeys(inspect(watch));
    let reads = 0;
    api.beforeMainRead = () => {
      if (++reads === 2) api.main = sha("f");
    };
    expect(publish(key)).toBe(false);
    expect(issues[0].state).toBe("open");
  });

  it("keeps an open issue when an apparent replacement has unrelated ancestry", () => {
    const { api, sync, watch, issues } = world();
    sync();
    api.pin = api.target = last;
    api.main = sha("e");
    api.staged = false;
    api.compare = "diverged";
    const out = inspect(watch);
    expect(out.repair).toBeUndefined();
    expect(out.summary.join("\n")).toContain("does not cover");
    expect(sync()).toEqual([]);
    expect(issues[0].state).toBe("open");
    expect(issues[0].body).toContain(first.sha);
  });
});

describe("bounded repair", () => {
  it("requests a missed dispatch once on main and reconciles a lost response by the run receipt", () => {
    const { api, watch, writes, receipts, apply } = world();
    watch.event = undefined;
    api.staged = false;
    const proposal = inspect(watch);
    expect(proposal.repair?.kind).toBe("pin-bump");
    expect(writes).toEqual([]);
    const key = repairKey(proposal);
    expect(apply(key)).toBe(true);
    expect(receipts).toHaveLength(1);
    expect(writes[0]).toEqual([
      "workflow",
      "run",
      "pin-bump.yml",
      "--repo",
      repo,
      "--ref",
      "main",
      "-f",
      expect.stringMatching(/^recovery=[a-f0-9]+$/),
    ]);
    expect(apply(key)).toBe(false);
    expect(inspect(watch).repair).toBeUndefined();
    expect(writes).toHaveLength(1);
  });

  it("waits for normal dispatch, in-flight work and a failed plan", () => {
    const { api, watch, receipts, apply, writes } = world();
    watch.event = undefined;
    api.staged = false;
    const key = repairKey(inspect(watch));
    watch.now = Date.parse(at);
    expect(apply(key)).toBe(false);
    watch.now += 10 * 60_000;
    receipts.push(run("pin-bump", 22, api.main, null));
    expect(apply(key)).toBe(false);
    receipts[0] = run("pin-bump", 22, api.main, "failure");
    expect(apply(key)).toBe(false);
    const [notice] = inspect(watch).notices;
    expect(notice.title).toBe("pin failed: pin-bump");
    expect(notice.body).toContain("stage / Take the lockfile as data");
    expect(notice.body).toContain("/22/attempts/1");
    expect(writes).toEqual([]);
  });

  it("rechecks the staged state and the parent before dispatch", () => {
    const { api, watch, apply, writes } = world();
    watch.event = undefined;
    api.staged = false;
    const key = repairKey(inspect(watch));
    api.staged = true;
    expect(apply(key)).toBe(false);
    api.staged = false;
    api.main = sha("a").replace(/^a/, "9");
    expect(apply(key)).toBe(false);
    expect(writes).toEqual([]);
  });

  it("still finds the recovery receipt under a full page of skipped CI wakeups", () => {
    const { api, watch, receipts, writes, apply } = world();
    watch.event = undefined;
    api.ci.conclusion = "success";
    for (let n = 0; n < 100; n++)
      receipts.push(run("pin-land", n + 1, api.main, "skipped"));
    const key = repairKey(inspect(watch));
    expect(apply(key)).toBe(true);
    expect(apply(key)).toBe(false);
    expect(writes).toHaveLength(1);
  });

  it("recovers dropped CI completion, duplicate wakeups and parent movement with one verified fast-forward", () => {
    const { api, watch, apply, writes, doLand } = world();
    watch.event = undefined;
    api.ci.conclusion = "success";
    const key = repairKey(inspect(watch));
    expect(apply(key)).toBe(true);
    expect(writes[0]).toContain("pin-land.yml");
    expect(apply(key)).toBe(false);
    api.moveOnPatch = true;
    expect(doLand()[0].result).toMatchObject({
      action: "retest",
      sha: sha("9"),
    });
    expect(api.mainWrites).toBe(0);
    expect(api.main).toBe(sha("e"));
    expect(doLand()[0].result?.action).toBe("waiting");
    expect(apply(key)).toBe(false);
    api.ci.conclusion = "success";
    api.ci.status = "completed";
    const fresh = repairKey(inspect(watch));
    expect(fresh).not.toBe(key);
    expect(apply(fresh)).toBe(true);
    expect(doLand()[0].result).toEqual({ action: "landed", sha: sha("9") });
    expect(doLand()).toEqual([]);
    expect(apply(fresh)).toBe(false);
    expect(api.mainWrites).toBe(1);
    expect(api.main).toBe(sha("9"));
  });

  it("never dispatches the lander on a closed or unreadable gate, even days later", () => {
    const { api, watch, writes } = world();
    watch.event = undefined;
    watch.now += 10 * 86_400_000;
    api.ci.conclusion = "success";
    api.busy = true;
    expect(inspect(watch).repair).toBeUndefined();
    api.busy = false;
    api.missing = "deploy-hosted-platform.yml/runs";
    const unknown = inspect(watch);
    expect(unknown.repair).toBeUndefined();
    expect(unknown.summary.join("\n")).toContain("Inconclusive");
    expect(writes).toEqual([]);
  });

  it("blocks partial or untrusted evidence before requesting another workflow", () => {
    const { api, watch, writes } = world();
    watch.event = undefined;
    api.ci.conclusion = "success";
    api.jobs = [job(api.ci, "unexpected", "test")];
    expect(inspect(watch).repair).toBeUndefined();
    api.jobs = [job(api.ci, "lint", PIN_ONLY_STEP)];
    expect(inspect(watch).repair).toBeUndefined();
    api.verified = false;
    api.jobs = undefined;
    api.ci.conclusion = "cancelled";
    expect(inspect(watch).repair).toBeUndefined();
    api.verified = true;
    api.ci.event = "pull_request";
    expect(inspect(watch).repair).toBeUndefined();
    expect(writes).toEqual([]);
  });
});

const lostRunner = "The hosted runner lost communication with the server.";
const busyServer =
  "The server is busy.\nRequestId:4fe8da85-d01e-0037-2963-8b6572000000\nTime:2026-12-14T00:41:06.1768108Z";
// 48979659612 failed the job, cancelled the active step and left GitHub's
// final "Complete job" step permanently in progress after losing its runner.
function interruptedJob(ci: Run) {
  const interrupted = job(ci, "lint", "Set up Node");
  interrupted.steps[0].conclusion = "cancelled";
  interrupted.steps.push({
    name: "Complete job",
    status: "in_progress",
    conclusion: null,
  });
  return interrupted;
}

describe("exact push CI retry", () => {
  it.each([
    ["cancelled", []],
    ["failure", [lostRunner]],
    ["failure", [busyServer]],
  ] as [string, string[]][])(
    "reruns all jobs once for %s (%#)",
    (conclusion, messages) => {
      const { api, watch, writes, apply } = world();
      watch.event = undefined;
      api.ci.conclusion = conclusion;
      api.annotations = messages;
      if (messages[0] === lostRunner) {
        api.jobs = [interruptedJob(api.ci)];
      } else if (messages[0] === busyServer) {
        api.jobs = [job(api.ci, "archive", "Upload issue body")];
      }
      const out = inspect(watch);
      expect(out.repair?.kind).toBe("ci");
      const key = repairKey(out);
      expect(apply(key)).toBe(true);
      expect(writes).toEqual([
        ["run", "rerun", String(api.ci.id), "--repo", repo],
      ]);
      expect(apply(key)).toBe(false);
      api.ci.status = "completed";
      api.ci.conclusion = conclusion;
      expect(inspect(watch).repair).toBeUndefined();
      expect(writes).toHaveLength(1);
    },
  );

  it.each([
    ["rate-key contract", ["KEY_TABLE does not cover bus-send:ip:"]],
    ["contract with a separate service error", [busyServer]],
    ["authorization", ["Resource not accessible by integration (HTTP 403)"]],
    ["mixed causes", [lostRunner, "HTTP 401"]],
    [
      "network-like test output",
      ["test: The hosted runner lost communication with the server."],
    ],
    ["unknown", []],
    ["unclassified timeout", ["Request timeout (HTTP 504)"]],
  ] as [string, string[]][])("blocks %s", (problem, messages) => {
    const { api, watch, writes } = world();
    api.problem = problem;
    api.annotations = messages;
    expect(inspect(watch).repair).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it.each([
    [busyServer, "Resource not accessible by integration (HTTP 403)"],
    [busyServer.replace(/RequestId:.+/, "RequestId:bad")],
    [lostRunner],
  ])(
    "holds a transfer with conflicting or incomplete evidence (%#)",
    (...messages) => {
      const { api, watch } = world();
      api.jobs = [job(api.ci, "archive", "Upload issue body")];
      api.annotations = messages;
      expect(inspect(watch).repair).toBeUndefined();
    },
  );

  it("holds a cancellation with an unreadable step until the result is known", () => {
    const { api, watch } = world();
    api.ci.conclusion = "cancelled";
    const interrupted = job(api.ci, "lint", "Check");
    interrupted.steps[0].status = "pending";
    interrupted.steps[0].conclusion = null;
    api.jobs = [interrupted];
    expect(inspect(watch).repair).toBeUndefined();
  });

  it("only accepts GitHub's incomplete finalizer with a proven runner disconnect", () => {
    const { api, watch } = world();
    const interrupted = interruptedJob(api.ci);
    api.jobs = [interrupted];
    expect(inspect(watch).repair).toBeUndefined();
    api.annotations = [busyServer];
    expect(inspect(watch).repair).toBeUndefined();
    api.annotations = [lostRunner];
    interrupted.steps[2].name = "Check permissions";
    expect(inspect(watch).repair).toBeUndefined();
  });

  it.each([lostRunner, busyServer])(
    "never lets an infrastructure annotation hide a separate failed test (%#)",
    (message) => {
      const { api, watch } = world();
      const mixed = job(api.ci, "lint", "Check contract");
      mixed.steps.push({
        name: "Upload report",
        status: "completed",
        conclusion: message === lostRunner ? "cancelled" : "failure",
      });
      api.jobs = [mixed];
      api.annotations = [message];
      expect(inspect(watch).repair).toBeUndefined();
    },
  );

  it("does not mistake cancellation mixed with assertions, an older attempt or a different SHA for retryable CI", () => {
    const { api, watch, writes, apply } = world();
    watch.event = undefined;
    api.ci.conclusion = "cancelled";
    const key = repairKey(inspect(watch));
    api.jobs = [job(api.ci, "test", "assert", "failure")];
    expect(apply(key)).toBe(false);
    api.jobs[0].conclusion = "cancelled";
    expect(apply(key)).toBe(false);
    api.jobs = undefined;
    api.earlierCi = [{ ...api.ci }];
    api.ci = { ...api.ci, id: api.ci.id + 1, conclusion: "failure" };
    expect(inspect(watch).repair).toBeUndefined();
    api.ci.head_sha = sha("1");
    api.earlierCi = [];
    expect(inspect(watch).repair).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it("recovers #913's cancelled run only when no underlying job or step failed", () => {
    const { api, watch, apply, writes } = world();
    watch.event = undefined;
    api.ci.id = 49341163063;
    api.ci.conclusion = "cancelled";
    api.jobs = [
      job(api.ci, "scripts", "shellcheck", "success", 1),
      job(api.ci, "overlay", "every overlay check succeeded", "cancelled", 2),
    ];
    expect(apply(repairKey(inspect(watch)))).toBe(true);
    expect(writes).toEqual([["run", "rerun", "49341163063", "--repo", repo]]);
  });

  it("aborts if a human already started the retry by the final single-run read", () => {
    const { api, watch, writes, apply } = world();
    watch.event = undefined;
    api.ci.conclusion = "cancelled";
    const key = repairKey(inspect(watch));
    api.beforeRetry = () => {
      api.ci.run_attempt = 2;
    };
    expect(apply(key)).toBe(false);
    expect(writes).toEqual([]);
  });

  it("rejects a changed conclusion on the same run and attempt", () => {
    const { api, watch, writes, apply } = world();
    watch.event = undefined;
    api.ci.conclusion = "cancelled";
    const key = repairKey(inspect(watch));
    api.beforeRetry = () => {
      api.ci.conclusion = "failure";
    };
    expect(apply(key)).toBe(false);
    expect(writes).toEqual([]);
  });
});

describe("release retries are independent of pin delivery", () => {
  // #963. A human retried 50307273202 after 50312352353 had started.
  // The earlier completion must reconcile only its own open blocker.
  function overlappingReleases() {
    const w = world();
    const { api, watch, sync } = w;
    watch.event = undefined;
    api.staged = false;
    api.target = api.pin;
    const earlier = run("release", 50307273202, api.main, "failure");
    api.release = earlier;
    sync();
    api.previousRelease = earlier;
    api.previousPin = api.pin;
    earlier.run_attempt = 3;
    earlier.conclusion = "success";
    api.target = api.pin = first;
    api.main = api.head;
    api.release = run("release", 50312352353, api.main, "failure");
    return { ...w, earlier };
  }

  it.each(["event", "sweep"])(
    "#963: %s closes the older prod issue and leaves the newer retry intact",
    (wake) => {
      const { watch, earlier, api, issues, writes, sync, apply } =
        overlappingReleases();
      if (wake === "event")
        watch.event = { workflow: "release", id: earlier.id, attempt: 1 };
      const out = inspect(watch);
      expect(out.repair).toMatchObject({
        kind: "release",
        id: 50312352353,
        attempt: 1,
      });
      sync();
      expect(issues).toHaveLength(2);
      expect(issues[0].state).toBe("closed");
      expect(issues[0].body).toContain("/50307273202/attempts/3");
      expect(issues[0].body).toContain("/50307273202/job/100");
      expect(issues[0].body).toContain("/50307273202/attempts/1");
      expect(issues[1].state).toBe("open");
      expect(issues[1].body).toContain("/50312352353/attempts/1");
      expect(sync()).toEqual([]);
      expect(apply(repairKey(out))).toBe(true);
      expect(writes.filter((args) => args[0] === "run")).toEqual([
        ["run", "rerun", String(api.release?.id), "--failed", "--repo", repo],
      ]);
    },
  );

  it.each([
    "skipped prod",
    "jobs unavailable",
    "different tag",
    "moved tag",
    "different run",
    "newer attempt recorded",
    "no marker",
    "staging drill",
    "same tag in progress",
    "no existing issue",
  ])("does not close a past release with %s", (condition) => {
    const { api, earlier, issues, sync, writes, tags, watch } =
      overlappingReleases();
    if (!api.release) throw new Error("missing release");
    api.release.status = "in_progress";
    api.release.conclusion = null;
    switch (condition) {
      case "skipped prod":
        api.prod = "skipped";
        break;
      case "jobs unavailable":
        api.missing = "/50307273202/attempts/3/jobs";
        break;
      case "different tag":
        api.previousPin = last;
        break;
      case "moved tag":
        tags.set(old.tag, last.sha);
        break;
      case "different run":
        earlier.id++;
        break;
      case "newer attempt recorded":
        issues[0].body = issues[0].body.replaceAll(
          "/attempts/1",
          "/attempts/4",
        );
        break;
      case "no marker":
        issues[0].body = issues[0].body.slice(issues[0].body.indexOf("\n") + 1);
        break;
      case "staging drill":
        earlier.event = "workflow_dispatch";
        earlier.display_title = "release (drill)";
        break;
      case "same tag in progress":
        api.target = api.pin = old;
        break;
      case "no existing issue":
        issues.length = 0;
        break;
    }
    const before = writes.length;
    expect(sync()).toEqual([]);
    expect(writes).toHaveLength(before);
    expect(inspect(watch).repair).toBeUndefined();
  });

  it("checks the latest attempt again before writing a late closure", () => {
    const { watch, earlier, publish, issues, writes } = overlappingReleases();
    const closure = inspect(watch).notices.find((n) => n.close);
    expect(closure?.issue?.number).toBe(issues[0].number);
    earlier.run_attempt++;
    earlier.status = "in_progress";
    earlier.conclusion = null;
    expect(publish(closure?.key ?? "")).toBe(false);
    expect(issues[0].state).toBe("open");
    expect(writes).toHaveLength(1);
  });

  it("keeps a failed production attempt visible when a later staging drill passes", () => {
    const { api, watch, sync, issues } = world();
    watch.event = undefined;
    api.staged = false;
    api.target = api.pin;
    api.release = run("release", 313, api.main, "failure");
    sync();
    api.previousRelease = api.release;
    api.release = {
      ...run("release", 314, api.main, "success"),
      display_title: "release (drill)",
      event: "workflow_dispatch",
    };
    const out = inspect(watch);
    expect(out.summary.join("\n")).toContain("Staging drill");
    expect(out.summary.join("\n")).toContain("Production");
    expect(out.repair).toBeUndefined();
    sync();
    expect(issues).toHaveLength(1);
    expect(issues[0].state).toBe("open");
    expect(issues[0].body).toContain("/313/attempts/1");
  });

  it.each(["success", "failure"])(
    "a caller rehearsal (%s) cannot replace or consume a real retry",
    (result) => {
      const { api, watch, sync, issues, writes, apply } = world();
      watch.event = undefined;
      api.staged = false;
      api.target = api.pin;
      api.previousRelease = run("release", 313, api.main, "failure");
      api.release = {
        ...run("release", 314, api.main, result),
        display_title: "release (caller check)",
        event: "workflow_dispatch",
      };
      sync();
      expect(issues).toHaveLength(1);
      expect(issues[0].state).toBe("open");
      expect(issues[0].body).toContain("/313/attempts/1");
      expect(issues[0].body).not.toContain("/314/");
      expect(apply(repairKey(inspect(watch)))).toBe(true);
      expect(writes.at(-1)).toEqual([
        "run",
        "rerun",
        "313",
        "--failed",
        "--repo",
        repo,
      ]);
    },
  );

  it("recovers a missing release retry by run and attempt, once, even if issues are down", () => {
    const { api, watch, writes, apply } = world();
    watch.event = undefined;
    api.issueDown = true;
    api.staged = false;
    api.target = api.pin;
    api.release = run("release", 313, api.main, "failure");
    const key = repairKey(inspect(watch));
    expect(apply(key)).toBe(true);
    expect(writes).toEqual([
      ["run", "rerun", "313", "--failed", "--repo", repo],
    ]);
    watch.event = { workflow: "release", id: 313, attempt: 1 };
    expect(apply(key)).toBe(false);
    api.release.status = "completed";
    api.release.conclusion = "failure";
    const out = inspect(watch);
    expect(out.repair).toBeUndefined();
    expect(out.summary.join("\n")).toContain("gave up");
    expect(writes).toHaveLength(1);
  });

  it("never substitutes another run, a different gate attempt, an inconclusive job or an active release", () => {
    const { api, watch, writes, apply } = world();
    watch.event = undefined;
    api.release = run("release", 392, api.main, "failure");
    const key = repairKey(inspect(watch));
    api.release.id = 393;
    expect(apply(key)).toBe(false);
    api.release.id = 392;
    api.gateAttempt = 2;
    expect(apply(key)).toBe(false);
    api.gateAttempt = undefined;
    api.busy = true;
    expect(apply(key)).toBe(false);
    api.busy = false;
    api.missing = "/392/attempts/1/jobs";
    watch.now += 30 * 86_400_000;
    expect(apply(key)).toBe(false);
    expect(inspect(watch).summary.join("\n")).toContain("unreadable");
    api.missing = "";
    api.beforeRetry = () => {
      if (api.release) api.release.run_attempt = 2;
    };
    expect(apply(key)).toBe(false);
    expect(writes).toEqual([]);
  });

  it("a landed pin closes its own issue only, and a skipped prod job never proves production", () => {
    const { api, watch, issues, sync } = world();
    sync();
    api.main = api.head;
    api.pin = api.target;
    api.staged = false;
    api.release = run("release", 85, api.main, "failure");
    watch.event = undefined;
    sync();
    expect(issues[0].state).toBe("closed");
    expect(issues[1].title).toBe("release failed: v0.520.0");
    api.release.run_attempt = 2;
    api.release.conclusion = "success";
    api.prod = "skipped";
    sync();
    expect(issues[1].state).toBe("open");
    api.prod = "success";
    sync();
    expect(issues[1].state).toBe("closed");
    expect(issues[1].body).toContain("prod job passed");
  });
});
