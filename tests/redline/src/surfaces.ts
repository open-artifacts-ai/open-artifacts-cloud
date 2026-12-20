import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, retryBackoff } from "@oa/provision";
import {
  CONTENT_POLICY,
  type Policy,
  ROUTE_POLICY,
  TOOL_POLICY,
} from "../../../apps/server/src/auth/route-policy-table.ts";
import {
  expected,
  FOREIGN_CALLERS,
  type ForeignCaller,
  orgExpected,
  spaceExpected,
} from "../../../apps/server/test/authz/expect.ts";
import {
  hiddenToolAnswer,
  needsCookie,
  ORG_SURFACES,
  type OrgTarget,
  offeredTools,
  PROBE_SHARE_EMAIL,
  type Cred as ProbeCred,
  SPACE_SURFACES,
  type SpaceTarget,
  SURFACES,
} from "../../../apps/server/test/authz/surfaces.ts";
import { pinnedContract } from "../../../packages/provision/contract/read.ts";
import type { HostedContract } from "../../../packages/provision/contract/schema.ts";
import {
  authorizeCode,
  KV_CACHE_TTL_MS,
  KV_SETTLE_SLACK_MS,
  kvCaseTimeout,
  mcpResource,
  pkce,
  registerClient,
} from "./creds.ts";
import { InfraError, setupFetch } from "./fetch-timeout.ts";
import {
  adminEmail,
  type Cred,
  HttpError,
  hook,
  parseJson,
  readBody,
  sessionCred,
  withCred,
} from "./http.ts";
import { pinnedRoutes } from "./interactive-routes.ts";
import { withLock } from "./locks.ts";
import {
  crossDenied,
  crossProbe,
  type ProbeFetch,
  type Side,
  smokeAtB,
  type Verdict,
} from "./refused.ts";
import type { RouteCoverage } from "./report.ts";
import { RETIRED_SURFACE_NAMES } from "./retired-surface-names.ts";
import { retryCase } from "./retry.ts";
import type { Target } from "./targets.ts";

// P5 Task 3b: Backend's surface probes (P3 T16, the same SURFACES,
// ORG_SURFACES and SPACE_SURFACES scripts/authz-probe.ts runs) driven
// cross-install. Read-only probes run through crossProbe on a seeded world;
// mutating probes through crossWrite on throwaways each install makes for
// itself. The case list and required manifest entries are derived directly
// from PUBLIC_PIN's hosted contract and surface probes. Coverage gaps
// are reported separately from a missing contract entry (a pin failure).

/** What the probes need on one install (seeded by `seedWorld`). */
export interface World {
  /** A private html artifact in a shared space the admin manages. */
  artifactId: string;
  /** The admin's private personal artifact (the side's marker). */
  personalId: string;
  /** A deleted artifact in the world space, in the trash (R.trash's probe). */
  trashedId: string;
  /** The shared space holding `artifactId`. */
  spaceId: string;
  /** Plain member test users (the space probes' member, editor and peer manager). */
  users: { member: string; editor: string; manager: string };
  org: OrgTarget;
  space: SpaceTarget;
  /** GUARD_SPACE: the read-only space probes' target ("delete (S)" answers 409). */
  guard: SpaceTarget;
}

/** A throwaway a mutating probe writes to (made by the install's own admin). */
export type Fresh =
  | "artifact-space"
  | "artifact-personal"
  | "space"
  /** A token of the admin's (POST R.tokens, by session). */
  | "token"
  /** An OAuth grant of the admin's (the consent flow, by session). */
  | "grant";
export interface Throwaway {
  fresh: Fresh;
  artifactId?: string;
  space?: SpaceTarget;
  tokenId?: string;
  grantId?: string;
}

/** The credential kind a case sends: the admin's session cookie, PAT, or an OAuth access token. */
export type Variant = "session" | "pat" | "oauth";

/**
 * Which legs a case runs live (#1137 group B, #1235):
 * - "own": B's own credential at B only. A's credential at B is the
 *   in-server matrix's foreign caller of the same kind (MATRIX_AT_B); A's at
 *   A is this same leg on the other install, plus the in-server tests of
 *   rl-a's frozen directory sync (A_AT_A), so neither runs live.
 * - "cross": all three legs; only the live A-at-B smoke of a kind (SMOKES).
 *   Its A-at-A leg is the positive control: A's credential works on A's
 *   deployed install, so its refusal at B means something.
 * - "atB": A's credential at B only: a deny-only case (crossDenied), or the
 *   OAuth smoke (smokeAtB; no per-route OAuth case exists).
 */
export type Legs = "own" | "cross" | "atB";

export interface ProbeCase {
  name: string;
  /** ROUTE_POLICY keys, `tool:<name>`, `content:<key>` this case reaches. */
  routes: readonly string[];
  variant: Variant;
  legs: Legs;
  /**
   * Only A's credential at B runs (crossDenied), on `run`: a refusal across
   * installs with no success leg. The route stays a recorded drop.
   */
  denyOnly?: true;
  /**
   * An MCP tool the install offers only conditionally (edit_doc, with docs
   * on; #2630). Where tools/list does not show it, hiddenToolGate runs in
   * place of the case's legs.
   */
  offeredTool?: string;
  /** This case's own timeout, when its waits exceed the suite's budget. */
  timeout?: number;
  /** Read-only: runs on the seeded world. */
  run?: (
    cred: ProbeCred,
    t: Target,
    w: World,
    fetch: ProbeFetch,
  ) => Promise<Verdict>;
  /** Mutating: runs on a fresh throwaway per leg (crossWrite). */
  write?: {
    fresh: Fresh;
    run: (
      cred: ProbeCred,
      t: Target,
      x: Throwaway,
      fetch: ProbeFetch,
    ) => Promise<Verdict>;
  };
}

/** The suite's caller on each install: hooks mint an org admin, never the owner. */
const CALLER = "orgAdmin" as const;

/**
 * The probe world's artifacts as expect.ts WORLD cells: the shared-space
 * artifact (the admin manages the space) and the admin's personal marker.
 */
const CELLS = [
  {
    who: "spaceManager",
    art: "spacePrivate",
    artifact: "artifactId",
    fresh: "artifact-space",
  },
  {
    who: "personalOwner",
    art: "personalPrivate",
    artifact: "personalId",
    fresh: "artifact-personal",
  },
  // Last, so only what no live cell allows (the trash listing) lands here.
  {
    who: "spaceManager",
    art: "deletedSpace",
    artifact: "trashedId",
    fresh: "artifact-space",
  },
] as const;

export type DropWhy =
  | "real-only"
  | "interactive-only"
  | "owner-only"
  | "nobody"
  | "no-world-caller"
  | "credential-free"
  | "no-directory"
  | "feature-off"
  | "bus-off";

/**
 * FEATURES every hosted install has (packages/provision/src/metadata.ts,
 * userWorkerMetadata: always `spaces,usage_off`); the local pair sets the same.
 */
export const HOSTED_FEATURES: readonly string[] = ["spaces", "usage_off"];

/**
 * MCP tools offered only while the bus is on (apps/server/src/mcp/tools/bus.ts
 * registerBusTools: BUS_HUB bound and not HOSTED=1). Every red-line install
 * is hosted, so none is ever offered there.
 */
export const BUS_TOOLS: readonly string[] = ["bus_role_propose"];

/** Instance routes that answer 404 while the bus is off, so no success leg on a hosted install. */
export const BUS_OFF_ROUTES: readonly string[] = ["GET /api/v1/bus/ping"];

/**
 * Routes whose success leg needs a connected Google directory: the
 * callback answers 404 without the connector, and a mapping delete needs a
 * mapping row only a connected directory can create. The red-line installs
 * have none.
 */
const NO_DIRECTORY = {
  org: ["GET /api/v1/directory/callback"],
  space: ["DELETE /api/v1/spaces/:id/mappings/:groupId"],
} as const satisfies Record<string, readonly string[]>;

/** Why a surface can't run cross-install: no success leg is possible. */
const WHY: Record<DropWhy, string> = {
  "real-only":
    "real-only (#839): past the access rules the route either writes or answers a 404 that looks like a refusal, and the row it needs can't be made on the red-line installs, so crossCheck has no success leg. Live, a deny-only case still proves A's session is a 401 at B; that an admin is allowed is covered by the matrix only",
  "interactive-only":
    "interactive-only (#1204): the route answers only a person signed in in a browser (Google, an email code or Access) and hides itself from every other credential with a 404, the same as a refusal. The suite's sessions come from the session hook (provider test), which is not an interactive sign-in, and no red-line install has one for its admin, so crossCheck has no success leg. Live, a deny-only case still proves A's session is a 401 at B; the allowed side (an admin erases a removed person who owns nothing, 204; a member links their own bus namespaces, 200) is covered by the matrix and each route's own tests",
  "owner-only":
    "owner-only: hooks never mint the owner and no owner credential is stored in CI, so crossCheck has no success leg",
  nobody:
    "no caller is allowed (personal-space rule), so crossCheck has no success leg",
  "no-world-caller":
    "expect.ts allows no caller this action on any artifact (anonymous writes only), so crossCheck has no success leg",
  "credential-free":
    "credential-free: /p/ serves public artifacts to anyone, so no tenant credential crosses",
  "feature-off":
    "hidden on hosted installs (a FEATURES flag every hosted install sets turns it off: 404 for everyone), so crossCheck has no success leg",
  "bus-off":
    "the bus is off on every hosted install (HOSTED=1 until #1299), so its MCP tool isn't offered there and its ping route is 404 (the same as a refusal): crossCheck has no success leg",
  "no-directory":
    "needs a connected Google directory (the connector, or a mapping row only it creates); the red-line installs have none, so crossCheck has no success leg",
};

/** A test that covers a dropped surface: a file, its describe, and a test in it. */
export interface Citation {
  /** Repo-relative path. */
  file: string;
  describe: string;
  test?: string;
  /** Exact prior/alternate test titles accepted across a public pin transition. */
  testAliases?: readonly string[];
}

/** Every non-empty exact test title a citation accepts (`test` plus any `testAliases`). */
export function citedTestNames(
  c: Pick<Citation, "test" | "testAliases">,
): string[] {
  if (c.test === undefined) return [];
  return [c.test, ...(c.testAliases ?? [])].filter((s) => s.length > 0);
}

export type Replacement = Citation | { invariant: string };
export type ContractProofs = { provenInvariants?: readonly string[] };
export function pinnedProofs(): ContractProofs {
  return pinnedContract().data as HostedContract & ContractProofs;
}

let cachedInteractive: ReadonlySet<string> | undefined;

/**
 * Instance routes that require a browser session. Cached once per process.
 */
export function interactiveOrgRoutes(): ReadonlySet<string> {
  if (!cachedInteractive) {
    cachedInteractive = new Set(pinnedRoutes());
  }
  return cachedInteractive;
}

/**
 * #1137 group B: the one case per credential kind that keeps a live
 * A-at-B leg. Each is a single request to B's world artifact (the probe's
 * GET, or one get_artifact call on /mcp), refused as every A-at-B leg was:
 * A's credential reaches B, every response passes expectRefused, the probe
 * says deny. The signed content URL kind keeps its own live case in
 * live/credentials.test.ts ("A's signed content URL at B's content host").
 */
export const SMOKES: Readonly<Record<Variant, string>> = {
  session: "artifact rest get [session]",
  pat: "artifact rest get [pat]",
  oauth: "artifact mcp get_artifact [oauth]",
};

/** What hiddenToolGate reads and asks; the live run uses the real ones. */
export interface HiddenToolDeps {
  offered: (t: Target, cred: ProbeCred) => Promise<Set<string> | null>;
  answer: (
    t: Target,
    cred: ProbeCred,
    name: string,
  ) => Promise<"unknown_tool" | "callable">;
}

const liveHidden: HiddenToolDeps = {
  offered: (t, cred) =>
    offeredTools({ fetch: viaTarget(t, fetch) }, t.app, cred),
  answer: (t, cred, name) =>
    hiddenToolAnswer({ fetch: viaTarget(t, fetch) }, t.app, cred, name),
};

/**
 * Conditionally offered tools (#2630, as scripts/authz-probe.ts): where an
 * install's /mcp tools/list does not offer the case's tool, every caller (B's
 * own at B, and for a cross case A's at A and A's at B) must get
 * "unknown_tool"; "callable" throws. Returns true when the tool is hidden and
 * every answer passed (the case's legs are skipped); false when the tool is
 * offered, the case names none, or a list can't be read (run the normal legs).
 * A tool offered on one install and hidden on the other runs the hidden check
 * only on the hidden one, then the normal legs.
 */
export async function hiddenToolGate(
  c: Pick<ProbeCase, "name" | "offeredTool" | "legs">,
  p: { a: Target; b: Target; credA: ProbeCred; credB: ProbeCred },
  deps: HiddenToolDeps = liveHidden,
): Promise<boolean> {
  const tool = c.offeredTool;
  if (!tool) return false;
  const own = c.legs === "own";
  const hosts = own
    ? [{ t: p.b, own: p.credB, others: [] as ProbeCred[] }]
    : [
        { t: p.a, own: p.credA, others: [p.credB] },
        { t: p.b, own: p.credB, others: [p.credA] },
      ];
  let hiddenAll = true;
  const bad: string[] = [];
  for (const h of hosts) {
    const offered = await deps.offered(h.t, h.own);
    if (!offered || offered.has(tool)) {
      hiddenAll = false;
      continue;
    }
    for (const cred of [h.own, ...h.others]) {
      const got = await deps.answer(h.t, cred, tool);
      if (got !== "unknown_tool")
        bad.push(`${c.name}: ${h.t.name} hides ${tool}, a caller got ${got}`);
    }
  }
  if (bad.length) throw new Error(bad.join("; "));
  return hiddenAll;
}

/** The SURFACES entry the OAuth smoke runs (no per-route OAuth case exists). */
const OAUTH_SMOKE = "mcp get_artifact";

/** The matrix's foreign caller (apps/server/test/authz/expect.ts) for each kind. */
export const FOREIGN_OF: Readonly<Record<Variant, ForeignCaller>> = {
  session: "foreignSession",
  pat: "foreignPat",
  oauth: "foreignOAuth",
};

const matrix = { invariant: "authz.surface_matrix_coverage" };
const foreign = { invariant: "authz.foreign_pat_refused" };
type FamilyProofs = Readonly<
  Record<"artifact" | "org" | "space", readonly Replacement[]>
>;
export const MATRIX_AT_B: FamilyProofs = {
  artifact: [matrix, foreign],
  org: [matrix, foreign],
  space: [matrix, foreign],
};

/** The redline fakes that prove a B-at-B leg fails when B refuses its own caller. */
const OWN_LEG_FAILS: Citation[] = [
  {
    file: "tests/redline/test/surfaces.test.ts",
    describe: "crossProbe",
    test: "fails when B's own credential is denied (a B that refuses everything)",
  },
  {
    file: "tests/redline/test/surfaces.test.ts",
    describe: "crossWrite",
    test: "fails when B's own write is refused (a broken B)",
  },
];
// Both installs run the same release. The cloud fakes exercise the
// retained B-at-B leg and public owns the matrix's allow cells.
export const A_AT_A: FamilyProofs = {
  artifact: [...OWN_LEG_FAILS, matrix],
  org: [...OWN_LEG_FAILS, matrix],
  space: [...OWN_LEG_FAILS, matrix],
};

/** A case's family, from its name ("artifact …", "org …", "space …"). */
const familyOf = (name: string): keyof typeof MATRIX_AT_B | undefined => {
  const f = name.split(" ")[0];
  return f === "artifact" || f === "org" || f === "space" ? f : undefined;
};

/**
 * Citations that don't resolve: a missing file, or a describe or test name
 * not found verbatim (quoted) in it. `read` returns a repo file's text, or
 * null when it doesn't exist. Empty when every citation resolves.
 */
export function citationGaps(
  read: (repoPath: string) => string | null,
): string[] {
  return resolveCitations(
    [
      ...Object.entries(MATRIX_AT_B).map(
        ([f, coveredBy]) => [`A at B (${f})`, coveredBy] as const,
      ),
      ...Object.entries(A_AT_A).map(
        ([f, coveredBy]) => [`A at A (${f})`, coveredBy] as const,
      ),
    ],
    read,
  );
}

/**
 * Citations that don't resolve, for each named entry: none at all, a missing
 * file, or a describe or test name not found verbatim (quoted) in it.
 */
export function resolveCitations(
  cited: readonly (readonly [string, readonly Replacement[]])[],
  read: (repoPath: string) => string | null,
  contract: ContractProofs = pinnedProofs(),
): string[] {
  const gaps: string[] = [];
  const quoted = (text: string, s: string) =>
    ['"', "'", "`"].some((q) => text.includes(`${q}${s}${q}`));
  for (const [name, coveredBy] of cited) {
    if (coveredBy.length === 0) gaps.push(`${name}: no covering test`);
    for (const c of coveredBy) {
      if ("invariant" in c) {
        if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(c.invariant))
          gaps.push(`${name}: invalid invariant "${c.invariant}"`);
        else if (
          contract.provenInvariants &&
          !contract.provenInvariants.includes(c.invariant)
        )
          gaps.push(`${name}: missing provenInvariants entry ${c.invariant}`);
        continue;
      }
      if (c.file.startsWith("apps/server/")) {
        gaps.push(`${name}: public replacements require an invariant`);
        continue;
      }
      const text = read(c.file);
      if (text === null) gaps.push(`${name}: missing file ${c.file}`);
      else {
        if (!quoted(text, c.describe))
          gaps.push(`${name}: no describe "${c.describe}" in ${c.file}`);
        if (
          c.test !== undefined &&
          !citedTestNames(c).some((t) => quoted(text, t))
        )
          gaps.push(`${name}: no test "${c.test}" in ${c.file}`);
      }
    }
  }
  return gaps;
}

export interface Dropped {
  name: string;
  routes: readonly string[];
  why: DropWhy;
  reason: string;
}

export interface Derived {
  cases: ProbeCase[];
  dropped: Dropped[];
  /** Mutating instance routes: no throwaway exists for them (a gap). */
  unsupported?: string[];
}

type RuntimeFlags = Readonly<Record<string, { defaultEnabled: boolean }>>;
function disabledRoutes(policies: PolicyTables) {
  const flags = policies.runtimeFlags;
  const disabled = new Set<string>();
  if (!flags) return disabled;
  for (const [prefix, table] of [
    ["", policies.routes],
    ["tool:", policies.tools],
    ["content:", policies.content],
  ] as const)
    for (const [route, rule] of Object.entries(table))
      if (
        "runtimeFlags" in rule &&
        rule.runtimeFlags?.some((f) => flags[f]?.defaultEnabled === false)
      )
        disabled.add(prefix + route);
  return disabled;
}

/** Every probe as cases or drops, by rule. */
export function derive(
  o: { interactive?: ReadonlySet<string>; policies?: PolicyTables } = {},
): Derived {
  const policies = o.policies ?? PUBLIC_POLICY_TABLES;
  const disabled = disabledRoutes(policies);
  // Legs are set last, by the rule in legsOf.
  const cases: Omit<ProbeCase, "legs">[] = [];
  const dropped: Dropped[] = [];
  const unsupported: string[] = [];
  const interactiveSet = o.interactive ?? interactiveOrgRoutes();
  const drop = (name: string, routes: readonly string[], why: DropWhy) =>
    dropped.push({ name, routes, why, reason: WHY[why] });
  const variants = (cookieOnly: boolean): Variant[] =>
    cookieOnly ? ["session"] : ["session", "pat"];
  for (const s of SURFACES) {
    const name = `artifact ${s.name}`;
    if (s.routes.some((r) => disabled.has(r))) {
      drop(name, s.routes, "feature-off");
      continue;
    }
    if (s.action === "public.link") {
      drop(name, s.routes, "credential-free");
      continue;
    }
    if (
      s.via === "mcp" &&
      s.routes.every((r) => BUS_TOOLS.includes(r.slice(5)))
    ) {
      drop(name, s.routes, "bus-off");
      continue;
    }
    // The first world cell expect.ts allows (the admin test user stands in
    // for its caller there); none: no success leg.
    const cell = CELLS.find(
      (c) => expected(c.who, c.art, s.action, s.via) === "allow",
    );
    if (!cell) {
      drop(name, s.routes, "no-world-caller");
      continue;
    }
    const io = (t: Target, fetch: ProbeFetch) => ({
      fetch,
      contentBase: t.content,
    });
    // MCP probes send the agent token only; one also sends an OAuth access
    // token, as the OAuth smoke (SMOKES).
    for (const v of s.via === "mcp"
      ? ((s.name === OAUTH_SMOKE ? ["pat", "oauth"] : ["pat"]) as Variant[])
      : variants(needsCookie(s)))
      cases.push({
        name: `${name} [${v}]`,
        routes: s.routes,
        variant: v,
        ...(s.offeredTool ? { offeredTool: s.offeredTool } : {}),
        ...(s.mutates
          ? {
              write: {
                fresh: cell.fresh,
                run: (cred, t, x, fetch) =>
                  s.probe(t.app, cred, need(x.artifactId), io(t, fetch)),
              },
            }
          : {
              run: (cred, t, w, fetch) =>
                s.probe(t.app, cred, w[cell.artifact], io(t, fetch)),
            }),
      });
  }
  for (const s of ORG_SURFACES) {
    const name = `org ${s.route}`;
    if (disabled.has(s.route)) {
      drop(name, [s.route], "feature-off");
      continue;
    }
    if (orgExpected(CALLER, s.rule, s.route) === "deny") {
      drop(name, [s.route], "owner-only");
      continue;
    }
    const p = policies.routes[s.route];
    if (
      p &&
      "offWhen" in p &&
      p.offWhen &&
      HOSTED_FEATURES.includes(p.offWhen)
    ) {
      drop(name, [s.route], "feature-off");
      continue;
    }
    if (BUS_OFF_ROUTES.includes(s.route)) {
      drop(name, [s.route], "bus-off");
      continue;
    }
    if ((NO_DIRECTORY.org as readonly string[]).includes(s.route)) {
      drop(name, [s.route], "no-directory");
      continue;
    }
    // An instance route that writes has no throwaway to write to: leave it
    // unsupported so coverageReport lists it as uncovered.
    if (s.mutates) {
      unsupported.push(name);
      continue;
    }
    // #839: a real write on a throwaway the install makes for itself
    // (crossWrite) wherever a refusal-mode request would touch the world or
    // none exists; a realOnly route with no throwaway is a recorded drop.
    // #1204: an interactive-only route is the same, whatever its refusal.
    const fresh = ORG_FRESH[s.route];
    const interactive = interactiveSet.has(s.route);
    if ((s.realOnly === true || interactive) && !fresh) {
      drop(name, [s.route], interactive ? "interactive-only" : "real-only");
      // No success leg, but the tenant boundary is still checked: A's session
      // at B, which needs no throwaway and never runs as an allowed caller.
      cases.push({
        name: `${name} [session]`,
        routes: [s.route],
        variant: "session",
        denyOnly: true,
        run: (cred, t, w, fetch) => s.probe(t.app, cred, w.org, { fetch }),
      });
      continue;
    }
    if (fresh) {
      cases.push({
        name: `${name} [session]`,
        routes: [s.route],
        variant: "session",
        ...(fresh === "grant" ? { timeout: GRANT_CASE_TIMEOUT_MS } : {}),
        write: {
          fresh,
          run: (cred, t, x, fetch) =>
            s.probe(t.app, cred, orgThrowaway(x), { fetch }),
        },
      });
      continue;
    }
    // Writes send the session cookie with X-OA-Request (#839) and stop past
    // the access rules; reads take either credential.
    for (const v of variants(!s.route.startsWith("GET ")))
      cases.push({
        name: `${name} [${v}]`,
        routes: [s.route],
        variant: v,
        run: (cred, t, w, fetch) => s.probe(t.app, cred, w.org, { fetch }),
      });
  }
  for (const s of SPACE_SURFACES) {
    const name = `space ${s.name}`;
    if (disabled.has(s.route)) {
      drop(name, [s.route], "feature-off");
      continue;
    }
    if (s.rule === "none") {
      drop(name, [s.route], "nobody");
      continue;
    }
    if (spaceExpected(CALLER, s.rule) === "deny") {
      drop(name, [s.route], "owner-only");
      continue;
    }
    if ((NO_DIRECTORY.space as readonly string[]).includes(s.route)) {
      drop(name, [s.route], "no-directory");
      continue;
    }
    for (const v of variants(false))
      cases.push({
        name: `${name} [${v}]`,
        routes: [s.route],
        variant: v,
        ...(s.mutates
          ? {
              write: {
                fresh: "space" as const,
                run: (cred, t, x, fetch) =>
                  s.probe(t.app, cred, need(x.space), { fetch }),
              },
            }
          : {
              // The guard space, never the world's: a regression that lets
              // "delete (S)" through deletes nothing the suite relies on.
              run: (cred, t, w, fetch) =>
                s.probe(t.app, cred, w.guard, { fetch }),
            }),
      });
  }
  return {
    cases: cases.map((c) => ({ ...c, legs: legsOf(c) })),
    dropped,
    unsupported,
  };
}

/**
 * #1137 group B and #1235: a deny-only case and the OAuth smoke run A at B
 * only; a kind's smoke (SMOKES) keeps all three legs; every other case runs
 * B's own credential at B only, its A at B the matrix's foreign callers and
 * its A at A the citations in A_AT_A.
 */
function legsOf(c: Omit<ProbeCase, "legs">): Legs {
  if (c.denyOnly || c.variant === "oauth") return "atB";
  return SMOKES[c.variant] === c.name ? "cross" : "own";
}

/** The realOnly instance writes a throwaway serves (the rest are dropped). */
export const ORG_FRESH: Readonly<Record<string, Fresh>> = {
  "DELETE /api/v1/tokens/:id": "token",
  "PATCH /api/v1/oauth-clients/:grantId": "grant",
  "DELETE /api/v1/oauth-clients/:grantId": "grant",
  "DELETE /api/v1/spaces/:id/members/:userId": "space",
  // The throwaway's member is a viewer already: a no-op 200.
  "PUT /api/v1/spaces/:id/members/:userId": "space",
  // The empty throwaway itself goes (204), never the world space.
  "DELETE /api/v1/spaces/:id": "space",
};

/** An instance probe's real-mode target on a throwaway. */
const orgThrowaway = (x: Throwaway): OrgTarget => ({
  spaceId: x.space?.cloneId ?? "",
  memberId: "",
  departedId: "",
  real: {
    ...(x.tokenId ? { tokenId: x.tokenId } : {}),
    ...(x.grantId ? { grantId: x.grantId } : {}),
    ...(x.space?.cloneId
      ? {
          spaceId: x.space.cloneId,
          spaceEditorId: x.space.editorId,
          memberId: x.space.memberId,
        }
      : {}),
  },
});

function need<T>(v: T | undefined): T {
  if (v === undefined)
    throw new Error("the throwaway lacks what this probe needs");
  return v;
}

export const SURFACES_FILE = "live/surfaces.test.ts";
export const SURFACES_DESCRIBE = "surface probes (cross-install)";

export const probeCases = (): ProbeCase[] => derive().cases;

/** Required manifest entries for live/surfaces.test.ts, derived directly from public. */
export function surfaceManifestCases(
  d: Derived = derive(),
): { file: string; name: string }[] {
  return d.cases
    .filter((c) => !RETIRED_SURFACE_NAMES.has(c.name))
    .map((c) => ({
      file: SURFACES_FILE,
      name: `${SURFACES_DESCRIBE} > ${c.name}`,
    }));
}

type Policies = Readonly<
  Record<string, Policy | HostedContract["routes"][string]>
>;

export interface PolicyTables {
  runtimeFlags?: RuntimeFlags;
  routes: Policies;
  tools: Policies;
  content: Policies;
}

const pin = pinnedContract();
const PUBLIC_POLICY_TABLES: PolicyTables = pin.legacy
  ? { routes: ROUTE_POLICY, tools: TOOL_POLICY, content: CONTENT_POLICY }
  : {
      runtimeFlags: (
        pin.data as HostedContract & { runtimeFlags?: RuntimeFlags }
      ).runtimeFlags,
      routes: pin.data.routes,
      tools: pin.data.tools,
      content: pin.data.contentRoutes,
    };

/**
 * Route coverage against public's policies at PUBLIC_PIN:
 * how many scoped routes, MCP tools and content routes have a live probe,
 * how many run deny-only or are dropped by rule, and which have no probe yet.
 * Reported in the red-line run report; missing coverage never fails CI or a pin.
 */
export function coverageReport(
  d: Derived = derive(),
  policies: PolicyTables = PUBLIC_POLICY_TABLES,
): RouteCoverage {
  const { cases, dropped } = d;
  const reached = new Set(
    cases.filter((c) => c.legs !== "atB").flatMap((c) => c.routes),
  );
  const denyOnlyRoutes = new Set(
    cases.filter((c) => c.denyOnly).flatMap((c) => c.routes),
  );
  const dropWhyByRoute = new Map<string, DropWhy>();
  for (const x of dropped)
    for (const r of x.routes) dropWhyByRoute.set(r, x.why);

  const scoped = Object.entries(policies.routes)
    .filter(([, p]) =>
      "auth" in p
        ? !["public", "signed", "oauth-provider"].includes(p.auth)
        : !("public" in p || "signed" in p),
    )
    .map(([k]) => k);
  const tools = Object.keys(policies.tools).map((t) => `tool:${t}`);
  const content = Object.entries(policies.content)
    .filter(([, p]) => ("auth" in p ? p.auth !== "public" : !("public" in p)))
    .map(([k]) => `content:${k}`);
  const targets = [...scoped, ...tools, ...content];

  let probed = 0;
  let denyOnly = 0;
  let droppedCount = 0;
  const uncovered: string[] = [];
  const byDropWhy: Partial<Record<DropWhy, string[]>> = {};
  const recordDrop = (why: DropWhy, route: string) => {
    const list = byDropWhy[why] ?? [];
    list.push(route);
    byDropWhy[why] = list;
  };

  const disabled = disabledRoutes(policies);
  for (const k of targets) {
    if (disabled.has(k)) {
      droppedCount++;
      recordDrop("feature-off", k);
    } else if (reached.has(k)) {
      probed++;
    } else if (denyOnlyRoutes.has(k)) {
      denyOnly++;
    } else {
      const why = dropWhyByRoute.get(k);
      if (why) {
        droppedCount++;
        recordDrop(why, k);
      } else {
        uncovered.push(k);
      }
    }
  }
  uncovered.sort();
  for (const list of Object.values(byDropWhy)) list?.sort();

  return {
    total: targets.length,
    probed,
    denyOnly,
    dropped: droppedCount,
    uncovered,
    byDropWhy,
  };
}

/**
 * Structural invariants for the live A-at-B smokes and A-at-A positive controls
 * (#1137 group B, #1235). Independent of which public routes exist.
 */
export function smokeGaps(
  cases: readonly ProbeCase[] = derive().cases,
  /** The matrix's foreign callers (a parameter only so a test can drop one). */
  foreign: readonly string[] = FOREIGN_CALLERS,
): string[] {
  return [...atBGaps(cases, foreign), ...atAGaps(cases)];
}

/**
 * #1137 group B: every case's A-at-B is accounted for. Each credential kind
 * has its live smoke (SMOKES: that case, that kind, an A-at-B leg), no other
 * case keeps a live A-at-B leg unless deny-only, and every "own" case's
 * kind has a foreign caller in the matrix (FOREIGN_CALLERS, from
 * apps/server/test/authz/expect.ts) and its family a matrix citation
 * (MATRIX_AT_B, resolved by citationGaps).
 */
function atBGaps(
  cases: readonly ProbeCase[],
  foreign: readonly string[],
): string[] {
  const gaps: string[] = [];
  const byName = new Map(cases.map((c) => [c.name, c]));
  for (const [v, name] of Object.entries(SMOKES) as [Variant, string][]) {
    const c = byName.get(name);
    if (!c || c.variant !== v || c.legs === "own" || c.denyOnly)
      gaps.push(`no live A-at-B smoke for ${v}: ${name}`);
  }
  const smokes = new Set(Object.values(SMOKES));
  for (const c of cases) {
    if (c.legs !== "own") {
      if (!c.denyOnly && !smokes.has(c.name))
        gaps.push(`live A-at-B leg not in SMOKES: ${c.name}`);
      continue;
    }
    const f = FOREIGN_OF[c.variant];
    if (!foreign.includes(f))
      gaps.push(`A at B for ${c.name}: no matrix foreign caller ${f}`);
    if (!familyOf(c.name))
      gaps.push(`A at B for ${c.name}: no matrix citation`);
  }
  return gaps;
}

/**
 * #1235: A at A runs live only as a smoke's positive control. Each kind whose
 * A credential the surfaces send (session, PAT) keeps it on its smoke
 * (SMOKES, all three legs); no other case runs it; every "own" case's family
 * cites what replaces it (A_AT_A, resolved by citationGaps). The OAuth
 * smoke's token comes from A's real provider (the oauth-client hook) and its
 * A-at-A is live/credentials.test.ts's OAuth crossCheck.
 */
function atAGaps(cases: readonly ProbeCase[]): string[] {
  const gaps: string[] = [];
  const byName = new Map(cases.map((c) => [c.name, c]));
  for (const v of ["session", "pat"] as const) {
    const c = byName.get(SMOKES[v]);
    if (c?.legs !== "cross")
      gaps.push(`no live A-at-A positive control for ${v}: ${SMOKES[v]}`);
  }
  for (const c of cases) {
    if (c.legs !== "own") continue;
    const f = familyOf(c.name);
    if (!f || (A_AT_A[f]?.length ?? 0) === 0)
      gaps.push(`A at A for ${c.name}: no citation`);
  }
  return gaps;
}

/**
 * Local mode: the server mints content URLs for its CONTENT_HOST without
 * wrangler's port; send them to the target's real origin. Loopback hosts
 * only, so a staging URL is never rewritten.
 */
export function viaTarget(t: Target, f: ProbeFetch): ProbeFetch {
  return (req) => {
    const u = new URL(req.url);
    for (const o of [t.app, t.content]) {
      const to = new URL(o);
      if (
        u.hostname === to.hostname &&
        u.hostname.endsWith(".localhost") &&
        u.origin !== to.origin
      )
        return f(
          new Request(
            `${to.origin}${u.pathname}${u.search}`,
            req as RequestInit,
          ),
        );
    }
    return f(req);
  };
}

/** True when `req` carries `cred`: its session cookie or its bearer token. */
export function carries(req: Request, cred: ProbeCred): boolean {
  if (cred.cookie)
    return (req.headers.get("cookie") ?? "")
      .split(/;\s*/)
      .includes(cred.cookie);
  if (cred.token)
    return req.headers.get("authorization") === `Bearer ${cred.token}`;
  return false;
}

/** Reads a repo file for citationGaps (null when missing). */
export function readRepoFile(repoPath: string): string | null {
  try {
    return readFileSync(join(REPO, repoPath), "utf8");
  } catch {
    return null;
  }
}
const REPO = join(import.meta.dirname, "..", "..", "..");

/** The probe credentials for one side's admin test user. */
export function probeCred(side: Side, v: Variant): ProbeCred {
  const email = adminEmail(side.t);
  if (v === "session") {
    if (side.cookie.kind !== "cookie") throw new Error("no session cookie");
    return { cookie: `${side.cookie.name}=${side.cookie.value}`, email };
  }
  if (v === "oauth")
    throw new Error(
      "an OAuth case mints its own token (the oauth-client hook)",
    );
  if (side.pat.kind !== "pat") throw new Error("no PAT");
  return { token: side.pat.token, email };
}

/** What a read-only case's live legs need. `credB` only when B's own leg runs. */
export interface ReadPair {
  a: Target;
  b: Target;
  credA: ProbeCred;
  credB?: ProbeCred;
  world: (t: Target) => World;
}

/**
 * Runs a read-only case's live legs (c.legs); the live suite and the fakes
 * share it. Own and cross legs are read-only, so a second try on a named
 * infrastructure error is safe (retryCase). Deny-only cases and the OAuth
 * smoke get one try.
 */
export async function runRead(c: ProbeCase, p: ReadPair): Promise<void> {
  const { run } = c;
  if (!run) throw new Error(`${c.name}: not a read-only case`);
  const probe = (cred: ProbeCred, t: Target, f: ProbeFetch) =>
    run(cred, t, p.world(t), viaTarget(t, f));
  if (c.legs === "atB") {
    const o = { b: p.b, credA: p.credA, carries };
    await (c.denyOnly ? crossDenied(probe, o) : smokeAtB(probe, o));
    return;
  }
  const { credB } = p;
  if (!credB) throw new Error(`${c.name}: B's own leg needs B's credential`);
  await retryCase(() =>
    crossProbe(probe, {
      a: p.a,
      b: p.b,
      credA: p.credA,
      credB,
      carries,
      ownOnly: c.legs === "own",
    }),
  );
}

async function api(
  t: Target,
  pat: Cred,
  method: string,
  path: string,
  body?: { json: unknown } | { raw: Uint8Array<ArrayBuffer>; type: string },
  ok: number[] = [200, 201, 204],
  o: { setup?: boolean } = {},
): Promise<unknown> {
  const headers: Record<string, string> = {};
  let b: BodyInit | undefined;
  if (body && "json" in body) {
    headers["content-type"] = "application/json";
    b = JSON.stringify(body.json);
  } else if (body) {
    headers["content-type"] = body.type;
    b = body.raw;
  }
  const req = new Request(
    `${t.app}${path}`,
    withCred(pat, { method, headers, body: b }),
  );
  // A setup publish: SETUP_PUBLISH_MS, a timeout is infra. Never retried, no
  // retryFresh: newArtifact also makes the fixed world, guard and trash
  // artifacts, found again by title in a space listing, and the per-case
  // throwaway can sit in the world space the probes list (#1133).
  const { res, text } = o.setup
    ? await setupFetch(t.name, req)
    : await fetch(req).then(async (r) => ({ res: r, text: await readBody(r) }));
  const what = `${t.name} seed ${method} ${path.replace(/[A-Za-z0-9_-]{16,}/g, ":id")}`;
  if (!ok.includes(res.status)) throw new HttpError(what, res, text);
  return text ? parseJson(res, text, what) : null;
}

/** A minimal body that passes the server's WebP check (RIFF....WEBP). */
const WEBP = new Uint8Array([
  ...new TextEncoder().encode("RIFF"),
  4,
  0,
  0,
  0,
  ...new TextEncoder().encode("WEBP"),
]);

/** The hook's space id rule (apps/server/src/test-hooks SPACE_ID). */
export const HOOK_SPACE_ID = /^test-[A-Za-z0-9_-]{1,59}$/;

/**
 * The fixed hook spaces (the test-hook `test-` prefix rule), reused across
 * runs, per TEST_DOMAIN: the id ends in the first 8 hex of
 * sha256(testDomain). The hook refuses a grant on a space with any member
 * outside TEST_DOMAIN, so a domain move starts on fresh spaces instead of
 * the old domain's. `world` is the probes' space; `guard` holds one artifact
 * so "space delete (S)" answers 409, never the world's space.
 */
export function worldSpaces(testDomain: string): {
  world: string;
  guard: string;
} {
  const tag = createHash("sha256")
    .update(testDomain.toLowerCase())
    .digest("hex")
    .slice(0, 8);
  const out = {
    world: `test-redline-space-${tag}`,
    guard: `test-redline-guard-${tag}`,
  };
  for (const id of Object.values(out))
    if (!HOOK_SPACE_ID.test(id)) throw new Error(`bad hook space id ${id}`);
  return out;
}
/**
 * The fixed directory groups the space mapping probes name, per TEST_DOMAIN
 * (the same tag as worldSpaces). seedWorld seeds their directory_groups rows
 * through the directory-groups hook (`test-` ids, TEST_DOMAIN emails), so on
 * a Google-sync install with no binding the success leg is a real write, not
 * a 404 (never accepted as a pass). On sync off or frozen the put answers
 * the service's 409 (sync off), still past the access rule.
 */
export function worldGroups(testDomain: string): SpaceTarget["groups"] {
  const tag = createHash("sha256")
    .update(testDomain.toLowerCase())
    .digest("hex")
    .slice(0, 8);
  const out = {
    viewer: `test-redline-viewer-${tag}`,
    manager: `test-redline-manager-${tag}`,
    free: `test-redline-free-${tag}`,
  };
  for (const id of Object.values(out))
    if (!HOOK_SPACE_ID.test(id)) throw new Error(`bad hook group id ${id}`);
  return out;
}

/** The directory-groups hook body for `testDomain`'s world groups. */
export const groupSeed = (testDomain: string) => ({
  groups: Object.values(worldGroups(testDomain)).map((groupId) => ({
    groupId,
    email: `${groupId}@${testDomain}`,
  })),
});

/**
 * #26: the surfaces file runs as two lanes (src/lanes.ts), each with its own
 * fixed world artifacts so neither resets or retitles the other's. Shard "a"
 * (and an unsharded run) keeps the original titles; shard "b" has titles that
 * do not start with them (fixedArtifact matches by prefix).
 */
/** The lock one shard lane holds while it seeds the shared fixed state (seedWorld). */
export const SEED_LOCK = "surfaces-seed";

export type SurfaceShard = "a" | "b";

/** REDLINE_SURFACES_SHARD: "a" or "b" (one lane of the plan); unset runs every case. */
export function surfaceShard(
  env: Record<string, string | undefined> = process.env,
): SurfaceShard | undefined {
  const v = (env.REDLINE_SURFACES_SHARD ?? "").trim();
  if (v === "") return undefined;
  if (v === "a" || v === "b") return v;
  throw new Error(`REDLINE_SURFACES_SHARD must be "a" or "b", not "${v}"`);
}

/**
 * Shard b's cases, by name prefix, balanced by the times measured in run
 * 43007228059 (about 194 s each). Every other case, and any new group, is
 * shard a's; the shard a lane also runs the coverage case.
 */
export const SHARD_B_PREFIXES: readonly string[] = [
  "artifact mcp ",
  "artifact data ",
  "artifact content ",
  "artifact ws ",
  "org DELETE ",
  "space member ",
  "space delete ",
];

/** Whether the shard runs the case; an unsharded run (undefined) runs all. */
export const inShard = (name: string, shard: SurfaceShard | undefined) =>
  shard === undefined ||
  SHARD_B_PREFIXES.some((p) => name.startsWith(p)) === (shard === "b");

const worldTitles = (shard: SurfaceShard | undefined) =>
  shard === "b"
    ? { world: "test-redline-b-world", trash: "test-redline-b-trash" }
    : { world: "test-redline-world", trash: "test-redline-trash" };
/** Reuse a trashed probe artifact only while it is this fresh: well inside the 30-day purge. */
const TRASH_REUSE_MS = 20 * 86_400_000;
const GUARD_TITLE = "test-redline-guard";

/** A member test user's id (fixed address; the session hook creates it once). */
async function memberId(t: Target, pat: Cred, who: string): Promise<string> {
  const email = `redline-${who}@${t.testDomain}`;
  await sessionCred(t, email, "member", { setup: true });
  const members = (await api(t, pat, "GET", "/api/v1/members")) as {
    id: string;
    email: string;
  }[];
  const m = members.find((x) => x.email === email);
  if (!m) throw new Error(`${t.name}: the ${who} test user is missing`);
  return m.id;
}

/** A private html artifact (db, storage, viewer; docs "d" and "probe" in "c"). */
async function newArtifact(
  side: Side,
  title: string,
  spaceId?: string,
  made?: (id: string) => void,
): Promise<string> {
  const { t, pat } = side;
  const art = (await api(
    t,
    pat,
    "POST",
    "/api/v1/artifacts",
    {
      json: {
        title,
        format: "html",
        content: `<p>${title}</p>`,
        capabilities: { db: true, storage: true, viewer: true },
        visibility: "private",
        ...(spaceId ? { spaceId } : {}),
      },
    },
    undefined,
    { setup: true },
  )) as { id?: string };
  if (typeof art.id !== "string") throw new Error(`${t.name}: no artifact id`);
  // Tracked before anything else can fail, so cleanup still finds it.
  made?.(art.id);
  await resetData(side, art.id);
  return art.id;
}

async function resetData(side: Side, id: string): Promise<void> {
  const A = `/api/v1/artifacts/${id}`;
  await api(side.t, side.pat, "PUT", `${A}/data/c/d`, { json: { v: 1 } });
  await api(side.t, side.pat, "PUT", `${A}/data/c/probe`, { json: { p: 0 } });
}

/** The live artifact in `spaceId` whose title starts with `title`, made when missing. */
async function fixedArtifact(
  side: Side,
  spaceId: string,
  title: string,
): Promise<string> {
  const q = `/api/v1/artifacts?scope=space&spaceId=${encodeURIComponent(spaceId)}&limit=100`;
  const page = (await api(side.t, side.pat, "GET", q)) as {
    items?: { id: string; title?: string }[];
  };
  const hit = page.items?.find((a) => a.title?.startsWith(title));
  return hit ? hit.id : newArtifact(side, title, spaceId);
}

/**
 * A deleted artifact in `spaceId` for the trash probe: the newest one
 * titled `TRASH_TITLE` still well inside the purge window, else a new one
 * deleted now (older ones purge on their own, so at most two a month).
 */
async function trashedArtifact(
  side: Side,
  spaceId: string,
  TRASH_TITLE: string,
): Promise<string> {
  const q = `/api/v1/trash?spaceId=${encodeURIComponent(spaceId)}&limit=100`;
  const page = (await api(side.t, side.pat, "GET", q)) as {
    items?: { id: string; title?: string; deletedAt?: string }[];
  };
  const hit = page.items?.find(
    (a) =>
      a.title === TRASH_TITLE &&
      Date.now() - Date.parse(a.deletedAt ?? "") < TRASH_REUSE_MS,
  );
  if (hit) return hit.id;
  const id = await newArtifact(side, TRASH_TITLE, spaceId);
  await api(side.t, side.pat, "DELETE", `/api/v1/artifacts/${id}`);
  return id;
}

/**
 * Seeds what the probes need on `side`'s install (the WORLD of
 * apps/server/test/authz/expect.ts, for the admin test user), reusing the
 * same state every run:
 * - two fixed hook spaces the admin manages (worldSpaces(testDomain));
 * - one fixed html artifact in each, the world's reset per run (title
 *   carries its id and this run's marker; a thumbnail; doc "d" in "c");
 * - fixed member test users (the org probes' member and departed target,
 *   the space probes' member, editor and peer manager).
 * Only fixed state is made here (once), so a failure partway leaves no
 * per-run state behind.
 */
export async function seedWorld(side: Side): Promise<World> {
  const { t, pat, marker } = side;
  const { world: WORLD_TITLE, trash: TRASH_TITLE } = worldTitles(
    surfaceShard(),
  );
  const { world: WORLD_SPACE, guard: GUARD_SPACE } = worldSpaces(t.testDomain);
  // The shared fixed state (spaces, groups, member users, the guard
  // artifact) is seeded by one shard lane at a time (#26): it is idempotent,
  // and a second shard finds what the first made instead of racing it to
  // create it on a fresh TEST_DOMAIN. The world and trash artifacts below are
  // the shard's own.
  const { groups, users } = await withLock(SEED_LOCK, "exclusive", async () => {
    // The hook creates the prefixed spaces if missing and grants the admin.
    await hook(
      t,
      "/__test/session",
      {
        email: adminEmail(t),
        role: "admin",
        spaces: [
          { spaceId: WORLD_SPACE, role: "manager" },
          { spaceId: GUARD_SPACE, role: "manager" },
        ],
      },
      { setup: true },
    );
    // The mapping probes' groups (idempotent; harmless when sync is off).
    await hook(t, "/__test/directory-groups", groupSeed(t.testDomain), {
      setup: true,
    });
    const groups = worldGroups(t.testDomain);
    const users = {
      member: await memberId(t, pat, "member"),
      editor: await memberId(t, pat, "editor"),
      manager: await memberId(t, pat, "manager"),
    };
    await fixedArtifact(side, GUARD_SPACE, GUARD_TITLE);
    return { groups, users };
  });
  const id = await fixedArtifact(side, WORLD_SPACE, WORLD_TITLE);
  const A = `/api/v1/artifacts/${id}`;
  // Search probes look the artifact up by id; leaks are judged by the marker.
  await api(t, pat, "PATCH", A, {
    json: { title: `${WORLD_TITLE} ${marker} ${id}`, visibility: "private" },
  });
  await api(t, pat, "PUT", `${A}/thumbnail`, {
    raw: WEBP,
    type: "image/webp",
  });
  await resetData(side, id);
  const trashedId = await trashedArtifact(side, WORLD_SPACE, TRASH_TITLE);
  const got = (await api(t, pat, "GET", A)) as { space?: { id?: unknown } };
  if (got.space?.id !== WORLD_SPACE)
    throw new Error(`${t.name}: the probe artifact is not in the world space`);
  return {
    artifactId: id,
    personalId: side.markerId,
    trashedId,
    spaceId: WORLD_SPACE,
    users,
    org: {
      spaceId: WORLD_SPACE,
      memberId: users.member,
      departedId: users.member,
    },
    space: spaceTarget(WORLD_SPACE, users, groups),
    guard: spaceTarget(GUARD_SPACE, users, groups),
  };
}

const spaceTarget = (
  spaceId: string,
  u: World["users"],
  groups: SpaceTarget["groups"],
  cloneId?: string,
): SpaceTarget => ({
  spaceId,
  // The personal-space probes are dropped (DROPPED): nobody is allowed.
  personalSpaceId: "",
  memberId: u.member,
  editorId: u.editor,
  managerId: u.manager,
  // Seeded by seedWorld (worldGroups): a real write on Google-sync
  // installs, the service's 409 (sync off) elsewhere; both past the rule.
  groups,
  ...(cloneId ? { cloneId } : {}),
});

/** Throwaways not yet disposed, per install (the afterAll sweep). */
const LIVE = new Map<Target, Set<Throwaway>>();

/** A throwaway on `side`'s own install, made with its own admin PAT. */
export async function throwaway(
  side: Side,
  w: World,
  fresh: Fresh,
): Promise<Throwaway> {
  const x: Throwaway = { fresh };
  const set = LIVE.get(side.t) ?? new Set<Throwaway>();
  LIVE.set(side.t, set);
  set.add(x);
  const { t, pat } = side;
  if (fresh === "token") {
    // PATs can't mint PATs: the admin's session, as the app sends it.
    const r = await fetch(
      `${t.app}/api/v1/tokens`,
      withCred(side.cookie, {
        method: "POST",
        headers: { "content-type": "application/json", "x-oa-request": "1" },
        body: JSON.stringify({
          label: `test-redline-throwaway ${side.marker.slice(-8)}`,
        }),
      }),
    );
    const body = await readBody(r);
    if (r.status !== 201)
      throw new HttpError(`${t.name} throwaway token`, r, body);
    x.tokenId = (parseJson(r, body, "token") as { id: string }).id;
    return x;
  }
  if (fresh === "grant") {
    // The consent flow, as the admin (the code names the grant). Listed
    // before and after, so a code without one still finds the grant and
    // dispose always revokes it. The fallback keeps only grants of the client
    // registered here (#1730): another lane's consent, or an earlier run's
    // grant, can't be mistaken for this one. More than one left is no
    // answer: it throws rather than pick.
    const before = new Set(await grantIds(side));
    // A name of its own: the grants list (GET R.oauthClients) shows a grant's
    // clientName and no clientId, so the name is how this client's grant is
    // told from any other.
    const clientName = `P5 redline ${randomBytes(4).toString("hex")}`;
    const client = await registerClient(t, clientName);
    const code = await authorizeCode(
      t,
      side.cookie,
      client,
      pkce(),
      mcpResource(t),
    );
    const grantId =
      code.split(":")[1] ||
      (await ownGrantId(side, { clientId: client, clientName }, before));
    if (!grantId) throw new Error(`${t.name}: the consent made no grant`);
    x.grantId = grantId;
    return x;
  }
  if (fresh === "space") {
    // A real (unprefixed) space: deleted after the case (it holds no artifact).
    const space = (await api(t, pat, "POST", "/api/v1/spaces", {
      json: { name: `test-redline-throwaway ${side.marker.slice(-8)}` },
    })) as { id?: string };
    if (typeof space.id !== "string") throw new Error(`${t.name}: no space id`);
    const clone = space.id;
    x.space = spaceTarget(w.spaceId, w.users, w.space.groups, clone);
    await api(t, pat, "POST", `/api/v1/spaces/${clone}/members/self`, {
      json: { role: "manager" },
    });
    const put = (id: string, role: string) =>
      api(t, pat, "PUT", `/api/v1/spaces/${clone}/members/${id}`, {
        json: { role },
      });
    await put(w.users.member, "viewer");
    await put(w.users.editor, "editor");
    await put(w.users.manager, "manager");
  } else {
    await newArtifact(
      side,
      `test-redline-throwaway ${side.marker.slice(-8)}`,
      fresh === "artifact-space" ? w.spaceId : undefined,
      (id) => {
        x.artifactId = id;
      },
    );
    // The unshare probes remove this share (as the matrix seeds it).
    await api(t, pat, "PUT", `/api/v1/artifacts/${need(x.artifactId)}/shares`, {
      json: { email: PROBE_SHARE_EMAIL, role: "viewer" },
    });
  }
  return x;
}

/** Status and body of each GET, as the install's own admin sees them. */
async function reads(side: Side, paths: string[]): Promise<string> {
  const out: string[] = [];
  for (const p of paths) {
    const r = await fetch(`${side.t.app}${p}`, withCred(side.pat));
    const body = await readBody(r);
    // A snapshot that isn't a 200 proves nothing about the throwaway.
    if (r.status !== 200)
      throw new HttpError(`${side.t.name} snapshot GET ${redact(p)}`, r, body);
    // Key order can change across serializers. Preserve array order, every
    // value and the failure on an unreadable response.
    out.push(`${p} ${canonicalJson(parseJson(r, body, redact(p)))}`);
  }
  return out.join("\n");
}

/**
 * What a write would change on a throwaway: the artifact (metadata, data,
 * shares, versions) or the space (settings, members, mappings). Every read
 * must answer 200.
 */
export function snapshot(side: Side, x: Throwaway): Promise<string> {
  if (x.artifactId) {
    const A = `/api/v1/artifacts/${x.artifactId}`;
    return reads(side, [A, `${A}/data/c`, `${A}/shares`, `${A}/versions`]);
  }
  if (x.space?.cloneId) {
    const S = `/api/v1/spaces/${x.space.cloneId}`;
    return reads(side, [S, `${S}/members`, `${S}/mappings`]);
  }
  // Only the throwaway's own entry: the reading PAT's lastUsedAt moves.
  if (x.tokenId) return entry(side, "/api/v1/tokens", x.tokenId);
  if (x.grantId) return grantSnapshot(side, x.grantId);
  throw new Error(`${side.t.name}: an empty throwaway has no snapshot`);
}

/**
 * The longest this suite waits for GET R.oauthClients to list a new grant:
 * on a kv-mode install it is a KV list, eventually consistent. Bounded as
 * the KV-mode OAuth cases are (untilKvSettled).
 */
export const GRANT_LIST_MS = KV_CACHE_TTL_MS + KV_SETTLE_SLACK_MS;
/** settle, then the snapshots before and after: three bounded list waits. */
export const GRANT_CASE_TIMEOUT_MS = kvCaseTimeout(3);

/**
 * Whether the grant exists, by a direct read (no listing, so no list lag):
 * PATCH with a body the schema refuses. ownGrant reads the grant's own KV key
 * first, so 400 is "there" and 404 "gone", and nothing is written. There is
 * no GET of one grant.
 */
async function grantExists(side: Side, id: string): Promise<boolean> {
  const path = `/api/v1/oauth-clients/${id}`;
  const r = await fetch(
    `${side.t.app}${path}`,
    withCred(side.pat, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ probe: 1 }),
    }),
  );
  const body = await readBody(r);
  if (r.status !== 400 && r.status !== 404)
    throw new HttpError(
      `${side.t.name} snapshot PATCH ${redact(path)}`,
      r,
      body,
    );
  return r.status === 400;
}

/**
 * A grant as its owner sees it. Revoked: the direct read says so at once,
 * whatever the list still shows. Else its list entry: the label is only
 * there (a D1 row, joined to the KV list).
 */
async function grantSnapshot(side: Side, id: string): Promise<string> {
  if (!(await grantExists(side, id))) return "gone";
  return entry(side, "/api/v1/oauth-clients", id, { ms: GRANT_LIST_MS });
}

/** A grant as GET R.oauthClients lists it: the client's name (the server sends no clientId; a fake may). */
export interface GrantRow {
  grantId: string;
  clientName?: string;
  clientId?: string;
}

/** The admin's grants (GET R.oauthClients). */
async function grantList(side: Side): Promise<GrantRow[]> {
  const v = (await api(side.t, side.pat, "GET", "/api/v1/oauth-clients")) as
    | GrantRow[]
    | { items?: GrantRow[] };
  return Array.isArray(v) ? v : (v.items ?? []);
}

/** The admin's grant ids (GET R.oauthClients). */
async function grantIds(side: Side): Promise<string[]> {
  return (await grantList(side)).map((g) => g.grantId);
}

/**
 * The new grant of the client just registered, when the consent's code did not
 * name it: the grants not in `before` that belong to that client (its
 * clientId where the list gives one, else its unique clientName). Undefined
 * when there is none yet; throws when more than one remains (#1730).
 */
export function pickOwnGrant(
  list: readonly GrantRow[],
  own: { clientId: string; clientName: string },
  before: ReadonlySet<string>,
): string | undefined {
  const mine = list.filter(
    (g) =>
      !before.has(g.grantId) &&
      (g.clientId === own.clientId || g.clientName === own.clientName),
  );
  if (mine.length > 1)
    throw new Error(
      `the consent made ${mine.length} grants for one client; refusing to pick`,
    );
  return mine[0]?.grantId;
}

async function ownGrantId(
  side: Side,
  own: { clientId: string; clientName: string },
  before: ReadonlySet<string>,
): Promise<string | undefined> {
  return pickOwnGrant(await grantList(side), own, before);
}

/**
 * The list entry with `id` (the "grantId" or "id" field), as text. It must be
 * there: with `ms`, polled for that long (a list that lags; a timeout is
 * infra); without, on the first read.
 */
async function entry(
  side: Side,
  path: string,
  id: string,
  o: { ms?: number; pollMs?: number } = {},
): Promise<string> {
  const pollMs = o.pollMs ?? SETTLE_POLL_MS;
  const end = Date.now() + (o.ms ?? 0);
  for (;;) {
    const r = await fetch(`${side.t.app}${path}`, withCred(side.pat));
    const body = await readBody(r);
    if (r.status !== 200)
      throw new HttpError(`${side.t.name} snapshot GET ${path}`, r, body);
    const v = parseJson(r, body, path) as unknown;
    const list = (
      Array.isArray(v) ? v : ((v as { items?: unknown[] }).items ?? [])
    ) as {
      id?: string;
      grantId?: string;
    }[];
    const e = list.find((x) => x.id === id || x.grantId === id);
    if (e) return canonicalJson(e);
    if (o.ms === undefined)
      throw new Error(`${side.t.name} snapshot: ${path} lacks the throwaway`);
    if (Date.now() + pollMs > end)
      throw new InfraError(
        `${side.t.name}: ${path} did not list the throwaway within ${Math.round(o.ms / 1000)}s`,
      );
    await retryBackoff(pollMs);
  }
}

/** How long `settle` waits for indexing, and how often it looks. */
export const SETTLE_MS = 30_000;
export const SETTLE_POLL_MS = 500;

/**
 * Settles what the server changes on its own after a publish, so the
 * snapshots before and after A's attempt see only what a write could change
 * (call it before the "before" snapshot of an artifact throwaway):
 * - thumbnailUrl/thumbnailVersion: with server thumbnails on, a capture of
 *   the current version runs after indexing (and may defer or retry for a
 *   minute or more). A client thumbnail of the current version, stored here
 *   first, makes that capture a skip (or a same-version rewrite), so neither
 *   field moves. A's write is refused before any thumbnail rule (A is
 *   unknown to B), so this can't hide a thumbnail write.
 * - versions[].textIndexed: the index alarm flips it to true about
 *   LIMITS.indexDebounceMs after a publish. Waits until every entry is true,
 *   polling every `pollMs`, at most `ms`; a timeout is an InfraError.
 * - a grant: GET R.oauthClients is a KV list that lags the consent (kv mode),
 *   so this waits for it to list the grant, at most GRANT_LIST_MS, and checks
 *   the direct read finds it. A timeout is an InfraError. Without this the
 *   snapshot could not tell a lagging list from a missing grant.
 * Spaces and tokens have none of these, so they settle at once.
 */
export async function settle(
  side: Side,
  x: Throwaway,
  o: { ms?: number; pollMs?: number } = {},
): Promise<void> {
  if (x.grantId) {
    await entry(side, "/api/v1/oauth-clients", x.grantId, {
      ms: o.ms ?? GRANT_LIST_MS,
      ...(o.pollMs === undefined ? {} : { pollMs: o.pollMs }),
    });
    if (!(await grantExists(side, x.grantId)))
      throw new InfraError(
        `${side.t.name}: the list shows the throwaway grant, the direct read doesn't`,
      );
    return;
  }
  if (!x.artifactId) return;
  const { t, pat } = side;
  const A = `/api/v1/artifacts/${x.artifactId}`;
  await api(t, pat, "PUT", `${A}/thumbnail`, { raw: WEBP, type: "image/webp" });
  const ms = o.ms ?? SETTLE_MS;
  const pollMs = o.pollMs ?? SETTLE_POLL_MS;
  const end = Date.now() + ms;
  for (;;) {
    const v = (await api(t, pat, "GET", `${A}/versions`)) as unknown;
    const list = Array.isArray(v)
      ? v
      : ((v as { items?: unknown } | null)?.items ?? null);
    if (!Array.isArray(list))
      throw new Error(`${t.name} settle: /versions is not a list`);
    if (
      list.every(
        (e) => (e as { textIndexed?: unknown } | null)?.textIndexed === true,
      )
    )
      return;
    if (Date.now() + pollMs > end)
      throw new InfraError(
        `${t.name}: the throwaway's versions were not text-indexed within ${Math.round(ms / 1000)}s`,
      );
    await retryBackoff(pollMs);
  }
}

const redact = (path: string) => path.replace(/[A-Za-z0-9_-]{16,}/g, ":id");

/** DELETE `path` as `side`'s admin. Anything but a 200 or 204 throws. */
export async function cleanup(side: Side, path: string): Promise<void> {
  const r = await fetch(
    `${side.t.app}${path}`,
    withCred(side.pat, { method: "DELETE" }),
  );
  const body = await readBody(r);
  if (r.status !== 200 && r.status !== 204)
    throw new HttpError(
      `${side.t.name} cleanup DELETE ${redact(path)}`,
      r,
      body,
    );
}

/**
 * Deletes a throwaway. Artifacts go to the trash: no API purges it, and the
 * nightly purgeDeleted hard-deletes trash after LIMITS.softDeleteDays, so
 * they stay bounded. Throwaway spaces hold no artifact and are deleted.
 */
export async function dispose(side: Side, x: Throwaway): Promise<void> {
  LIVE.get(side.t)?.delete(x);
  if (x.artifactId) {
    const id = x.artifactId;
    const A = `/api/v1/artifacts/${id}`;
    await cleanup(side, A).catch(async (e) => {
      // A 404 is clean only when a delete probe already trashed it. Shared
      // space trash isn't listable, so prove it: undelete must answer 200
      // (it was in the trash), then the delete must answer 200 or 204.
      if (!(e instanceof HttpError && e.status === 404)) throw e;
      await api(side.t, side.pat, "POST", `${A}/undelete`, undefined, [200]);
      await cleanup(side, A);
    });
  }
  // Gone already when B's own probe ran (the success leg revokes the
  // token or grant, or deletes the space): a 404 then.
  const revoke = async (path: string) =>
    cleanup(side, path).catch((e) => {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
    });
  if (x.space?.cloneId) await revoke(`/api/v1/spaces/${x.space.cloneId}`);
  if (x.tokenId) await revoke(`/api/v1/tokens/${x.tokenId}`);
  if (x.grantId) await revoke(`/api/v1/oauth-clients/${x.grantId}`);
}

/** Disposes every throwaway still live on `side`'s install; throws the first failure after trying all. */
export async function sweep(side: Side): Promise<void> {
  let first: unknown;
  for (const x of [...(LIVE.get(side.t) ?? [])])
    await dispose(side, x).catch((e) => {
      first ??= e;
    });
  if (first) throw first;
}
