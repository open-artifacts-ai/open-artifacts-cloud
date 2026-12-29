import { CALLERS } from "@oa/server/test/authz/expect.ts";
import {
  ORG_SURFACES,
  SPACE_SURFACES,
  SURFACES,
} from "@oa/server/test/authz/surfaces.ts";
import { PROBES, type ProbeId } from "./provisioning.ts";
import type { Retired } from "./retired.ts";
import { RETIRED_SURFACE_NAMES } from "./retired-surface-names.ts";
import { type Citation, probeCases, type Replacement } from "./surfaces.ts";

// Cloud #264 step 2 (red-line page vZ2GyzVGZ2DCB7oW v3, adopted by Leo
// 2026-11-26 03:38:28Z): the live cases the page moves to PR CI, each taken
// out only once its PR CI replacement is merged (the ports: public #3146,
// #3150, #3158, cloud #472), and the cases the page deletes. Each names a
// cloud test or public contract invariant checked by retiredGaps. The smoke
// cases and the nightly cases stay in the live suite, which runs nightly.

const PROV = "apps/provisioning/test";
/** A citation names its test: file, describe and test (retiredGaps refuses one without). */
const c = (file: string, describe: string, test: string): Citation => ({
  file,
  describe,
  test,
});

// Public owns these suites. Where the contract has no per-behavior ID,
// only the required public PR check is attested, not individual test titles.
const PUBLIC_CHECK = { invariant: "contract.pr_check_required" };
const FOREIGN = { invariant: "authz.surface_matrix_coverage" };
const PAT = { invariant: "authz.foreign_pat_refused" };

const PR_CI = "moved to PR CI (red-line page v3)";
const DELETED = "deleted (red-line page v3)";

const one = (
  file: string,
  name: string,
  why: string,
  coveredBy: Replacement[],
): Retired => ({ file: `live/${file}`, name, guards: "none", why, coveredBy });

const both = (
  file: string,
  name: (k: "a" | "b") => string,
  why: string,
  coveredBy: Replacement[],
): Retired[] =>
  (["a", "b"] as const).map((k) => one(file, name(k), why, coveredBy));

/** The page's rows for the non-surface, non-provisioning files. */
const CASES: Retired[] = [
  // guard.test.ts
  one(
    "guard.test.ts",
    "guard > both targets report ok, testHooks: true and their own installId",
    `${DELETED}: a check of the two-install setup; the smoke's shared health check reads each install's own id`,
    [PUBLIC_CHECK],
  ),
  ...both(
    "guard.test.ts",
    (k) => `hooks > ${k}: a wrong hook key gets the 404`,
    `${PR_CI}: test hooks exist only on staging, and prod-clean proves prod has none`,
    [PUBLIC_CHECK],
  ),
  ...both(
    "guard.test.ts",
    (k) => `hooks > ${k}: the content host has no hooks`,
    `${PR_CI}: the content app has no API or hook routes, a code fact`,
    [PUBLIC_CHECK],
  ),
  ...both(
    "guard.test.ts",
    (k) => `hooks > ${k}: a hook call is audited`,
    `${PR_CI}: the harness's own audit trail, no prod surface`,
    [PUBLIC_CHECK],
  ),
  one(
    "guard.test.ts",
    "credentials (harness smoke) > A's admin PAT at B: the host's own marker artifact",
    `${DELETED}: the same sign-in refusal (resolveSession) as A's PAT on /api/v1/me, which stays nightly`,
    [PAT],
  ),
  // credentials.test.ts
  one(
    "credentials.test.ts",
    "credentials > A's admin PAT at B: /mcp tools/list",
    `${DELETED}: the same sign-in refusal as A's PAT on /api/v1/me; the route can't change the answer`,
    [PAT],
  ),
  one(
    "credentials.test.ts",
    "credentials > A's session cookie at B: replayed under the alternate cookie name",
    `${PR_CI}: cookie names are code, and another install's key is refused by design`,
    [PUBLIC_CHECK, FOREIGN],
  ),
  one(
    "credentials.test.ts",
    "credentials > B's content host ignores cookies, A's included",
    `${PR_CI} (public #3146)`,
    [PUBLIC_CHECK],
  ),
  one(
    "credentials.test.ts",
    "credentials > OAuth endpoints > A's OAuth client_id in B's /authorize: no auto-grant",
    `${PR_CI} (public #3146)`,
    [PUBLIC_CHECK],
  ),
  ...(["A", "B"] as const).map((k) =>
    one(
      "credentials.test.ts",
      `credentials > OAuth endpoints > A's OAuth refresh token at B's /token (${k}'s client_id): no token`,
      `${PR_CI} (public #3146)`,
      [PUBLIC_CHECK],
    ),
  ),
  ...(["A", "B"] as const).map((k) =>
    one(
      "credentials.test.ts",
      `credentials > OAuth endpoints > An unredeemed A authorization code at B's /token (${k}'s client_id): no token`,
      `${PR_CI} (public #3146)`,
      [PUBLIC_CHECK],
    ),
  ),
  one(
    "credentials.test.ts",
    "credentials > OAuth endpoints > An OAuth refresh straight after the redeem: a new token, on A and on B (#769)",
    `${PR_CI}: the store logic is tested with a stale cache; the smoke's health check requires oauthStore d1 or dual`,
    [PUBLIC_CHECK],
  ),
  one(
    "credentials.test.ts",
    "credentials > OAuth endpoints > A revoked OAuth refresh token is refused within KV's cache window, on A and on B",
    `${PR_CI}: revocation per store mode is covered locally; the smoke's health check requires d1 or dual`,
    [PUBLIC_CHECK],
  ),
  one(
    "credentials.test.ts",
    "credentials > A's content signature with B's artifact id at B's content host",
    `${PR_CI}: a signature bound to one artifact id is code`,
    [FOREIGN],
  ),
  one(
    "credentials.test.ts",
    "credentials > A's signed upload URL at B",
    `${PR_CI}: the same per-install signing key as content links, whose reuse the nightly content-link check covers`,
    [FOREIGN],
  ),
  // Kept live: no single named PR test covers "another install's id is an
  // unknown id here" (credentials > B's private artifact id fetched with A's
  // credentials at A: 404).
  one(
    "credentials.test.ts",
    "credentials > links > A's invite link opened at B by a B member: no membership on B",
    `${DELETED}: re-proves isolation, and needed a lock on rl-b's member list`,
    [FOREIGN],
  ),
  one(
    "credentials.test.ts",
    "credentials > links > A's share email link opened at B by a B member: no share on B",
    `${DELETED}: re-proves isolation, and needed a lock on rl-b's member list`,
    [FOREIGN],
  ),
  // edge.test.ts
  ...both(
    "edge.test.ts",
    (k) =>
      `content host > ${k}: never serves app routes, with the install's own session or PAT`,
    `${PR_CI}: routing is server code (and dispatch's own test sends both hosts of an install to one script); the smoke's view reaches the content address through the real edge`,
    [PUBLIC_CHECK],
  ),
  ...both(
    "edge.test.ts",
    (k) => `content host > ${k}: ignores cookies`,
    `${PR_CI}: a server code property; the smoke's private view checks no cookie is set`,
    [PUBLIC_CHECK],
  ),
  one(
    "edge.test.ts",
    "mapping integrity > X-Forwarded-Host set to the other install is ignored",
    `${PR_CI}: the install is chosen from the real Host, in code`,
    [PUBLIC_CHECK],
  ),
  one(
    "edge.test.ts",
    "mapping integrity > a host that is neither APP_HOST nor CONTENT_HOST gets the server's own 404",
    `${PR_CI}: a foreign Host is refused before any sign-in check, in code`,
    [PUBLIC_CHECK],
  ),
  one(
    "edge.test.ts",
    "unmapped host > A's host spelled differently (case, trailing dot, :443) never reaches another install",
    `${PR_CI}: host normalizing is edge router and server code (dispatch's own test maps case, trailing dot and port to one install)`,
    [PUBLIC_CHECK],
  ),
  one(
    "edge.test.ts",
    "cross-site isolation > state-changing app requests without X-OA-Request are refused, and accepted with it",
    `${PR_CI}: pure server middleware`,
    [PUBLIC_CHECK],
  ),
  // signin.test.ts
  one(
    "signin.test.ts",
    "sign-in: OIDC state and nonce > A's OIDC state with B's own state cookie at B: no session",
    `${PR_CI}: tying the state to its cookie is code`,
    [PUBLIC_CHECK],
  ),
  one(
    "signin.test.ts",
    "sign-in: ID tokens > an ID token with hd of A at B's callback: no session",
    `${PR_CI}: it needed a human capture and was unproven live; the fake-Google PR test runs the real check`,
    [PUBLIC_CHECK],
  ),
  one(
    "signin.test.ts",
    "sign-in: ID tokens > A's code and broker state at B: no session",
    `${PR_CI}: it needed a human capture and was unproven live; the fake-Google PR test runs the real check`,
    [PUBLIC_CHECK],
  ),
  one(
    "signin.test.ts",
    "sign-in: broker > a tampered install id at the broker callback is refused",
    `${PR_CI}: the broker's signature check is code (the auth broker's own test: a broker state with the install swapped, or any tampering, is refused); a broken broker breaks the smoke's Google sign-in start`,
    [PUBLIC_CHECK],
  ),
  one(
    "signin.test.ts",
    "sign-in: one-time codes > a code requested at B for an address not invited to B: no code sent, generic response",
    `${PR_CI}: who can get a code, and the answer's shape, are server code`,
    [PUBLIC_CHECK],
  ),
  one(
    "signin.test.ts",
    "sign-in: guests > a guest of A invited to B reads on B but can't publish via MCP or the data API there",
    `${PR_CI}: the guest limit is login policy in code`,
    [PUBLIC_CHECK],
  ),
  one(
    "signin.test.ts",
    "sign-in: OIDC state and nonce > A's OIDC state and state cookie (with its nonce) replayed at B: no session",
    `${DELETED}: each install has its own keys; the nightly login-cookie check proves the secrets differ`,
    [PUBLIC_CHECK],
  ),
  ...(["B", "A"] as const).map((k) =>
    one(
      "signin.test.ts",
      `sign-in: one-time codes > a code issued by A, entered at B with ${k}'s pending cookie: refused`,
      `${DELETED}: each install keeps its codes in its own database`,
      [PUBLIC_CHECK],
    ),
  ),
  one(
    "signin.test.ts",
    "sign-in: guests > the guest's B session is refused at A",
    `${DELETED}: the same as another install's login cookie, refused by its own session secret`,
    [FOREIGN],
  ),
  // live.test.ts
  ...(["data-subscribe", "events"] as const).flatMap((s) =>
    (["app", "content"] as const).map((o) =>
      one(
        "live.test.ts",
        `WebSocket at B with B's own session and A's Origin: refused > ${s} with Origin = A's ${o} origin`,
        `${PR_CI} (public #3146)`,
        [PUBLIC_CHECK],
      ),
    ),
  ),
  one(
    "live.test.ts",
    "anonymous writes on a B public artifact > the fixture accepts an anonymous write",
    `${PR_CI}: plain app behaviour in the artifact's storage`,
    [PUBLIC_CHECK],
  ),
  one(
    "live.test.ts",
    "anonymous writes on a B public artifact > A's PAT sent along does not change the actor to A's user",
    `${PR_CI} (public #3146)`,
    [PUBLIC_CHECK],
  ),
  ...(["data-subscribe", "events"] as const).flatMap((s) =>
    (["PAT", "session"] as const).map((k) =>
      one(
        "live.test.ts",
        `WebSocket at B with A's credential: no 101 > ${s} with A's ${k}`,
        `${DELETED}: the same refusal as the login-session canary, which the smoke runs`,
        [FOREIGN],
      ),
    ),
  ),
  // provisioner.test.ts
  one(
    "provisioner.test.ts",
    "provisioner > a replayed signup creates nothing new",
    `${PR_CI}: a repeat message handled once is plain code; it was unproven live every run`,
    [
      c(
        "apps/provisioner/test/consumer.test.ts",
        "handleSignup",
        "a settled row is acked and never restarted",
      ),
    ],
  ),
  one(
    "provisioner.test.ts",
    "provisioner > a signup for a taken slug fails cleanly",
    `${DELETED}: duplicates the second-create refusal and a unit test; it was unproven live every run`,
    [
      c(
        `${PROV}/writes.test.ts`,
        "R4 create by an admin session",
        "slug_taken by an installs row or a live signup; a failed signup frees it",
      ),
    ],
  ),
];

/** The provisioning probes the page moves to PR CI or deletes, with their replacements. */
export const RETIRED_PROBES: Readonly<Partial<Record<ProbeId, Citation[]>>> =
  Object.freeze({
    P1: [
      c(
        `${PROV}/session.test.ts`,
        "authenticate on the admin host (4.5)",
        "no cookie, junk, unknown, expired, revoked or a removed identity: unauthenticated",
      ),
    ],
    P2: [
      c(
        `${PROV}/session.test.ts`,
        "authenticate on the admin host (4.5)",
        "no cookie, junk, unknown, expired, revoked or a removed identity: unauthenticated",
      ),
    ],
    P3: [
      c(
        `${PROV}/session.test.ts`,
        "authenticate on the admin host (4.5)",
        "the api host ignores the cookie",
      ),
    ],
    P5: [
      c(
        `${PROV}/session.test.ts`,
        "Origin and Sec-Fetch-Site (before authn)",
        "a write needs the exact admin origin; Sec-Fetch-Site, when sent, same-origin",
      ),
      c(
        `${PROV}/refuse.test.ts`,
        "refuse (4.9)",
        "answers the envelope with the code's one status, no-store",
      ),
    ],
    P8: [
      c(
        `${PROV}/reads.test.ts`,
        "R2 list and R3 detail",
        "R3: detail; ownerEmail for admin, owner and installs:pii only",
      ),
      c(
        `${PROV}/reads.test.ts`,
        "R2 list and R3 detail",
        "O sees rl- test installs only; U its own only",
      ),
    ],
    P9: [
      c(
        `${PROV}/writes.test.ts`,
        "R4 self-serve policy (4.2 order)",
        "forbidden fields first (403), before signups_closed",
      ),
    ],
    P10: [
      c(
        `${PROV}/reads.test.ts`,
        "R2 list and R3 detail",
        "O sees rl- test installs only; U its own only",
      ),
      c(
        `${PROV}/test-member.test.ts`,
        "authz: the test member's allowlist",
        "the other OIDC scopes are unchanged: red-line keeps rl- reach and no R28; the test admin only R28",
      ),
    ],
    P11: [
      c(
        "packages/provisioning-contract/test/authz.test.ts",
        "authz table",
        "self-serve user: own installs only, never operator routes",
      ),
    ],
    P14: [
      c(
        `${PROV}/writes.test.ts`,
        "R4 create by an admin session",
        "two concurrent creates of one slug: one 202, one slug_taken",
      ),
    ],
    P16: [
      c(
        `${PROV}/writes.test.ts`,
        "lifecycle writes (R5-R13)",
        "job_in_progress (with details.jobId) is checked before invalid_state",
      ),
    ],
    P17: [
      c(
        `${PROV}/writes.test.ts`,
        "R4 create by an admin session",
        "a version absent from GET /releases is 422 release_not_published",
      ),
    ],
    P18: [
      c(
        `${PROV}/writes.test.ts`,
        "lifecycle writes (R5-R13)",
        "R5 upgrade: default latest installable; at or below current is downgrade_refused",
      ),
    ],
    P19: [
      c(
        `${PROV}/writes.test.ts`,
        "lifecycle writes (R5-R13)",
        "R9 delete: confirmSlug must match (400 confirm_mismatch, no job)",
      ),
    ],
    P26: [
      c(
        `${PROV}/routes.test.ts`,
        "route table (3.4)",
        "the admin site has no test sign-in route: /auth/test-signin is 404",
      ),
    ],
    P30: [
      c(
        `${PROV}/signin.test.ts`,
        "R23 /auth/callback/google",
        "missing, tampered or expired flow cookie, or another state: 303 /sign-in?error=expired, no redeem",
      ),
    ],
    P33: [
      c(
        `${PROV}/audit.test.ts`,
        "audit()",
        "writes the principal's actor, the HMACs and the detail",
      ),
    ],
    P37: [
      c(
        `${PROV}/mcp.test.ts`,
        "transport (9A.2, 9A.6)",
        "no bearer, a forged oat_, an opaque bearer, a cookie: 401 with the challenge",
      ),
    ],
    P39: [
      c(
        `${PROV}/mcp.test.ts`,
        "transport (9A.2, 9A.6)",
        "no bearer, a forged oat_, an opaque bearer, a cookie: 401 with the challenge",
      ),
    ],
    P40: [
      c(
        `${PROV}/mcp.test.ts`,
        "transport (9A.2, 9A.6)",
        "/mcp on the admin host is 404",
      ),
      c(
        `${PROV}/app.test.ts`,
        "host policy (2.2)",
        "/mcp on the admin host and /oauth/authorize on the api host are 404",
      ),
    ],
    P41: [
      c(
        `${PROV}/mcp.test.ts`,
        "transport (9A.2, 9A.6)",
        "a foreign Origin is 403 with any bearer, before authn and the body cap",
      ),
    ],
    P42: [
      c(
        `${PROV}/mcp.test.ts`,
        "transport (9A.2, 9A.6)",
        "over 32 KiB: 413, JSON-RPC -32000, before authn",
      ),
    ],
    P43: [
      c(
        `${PROV}/oauth.test.ts`,
        "GET /oauth/authorize: cookie, bounce, session left",
        "no session, cross-site: 200 bounce page to the same URL plus b=1",
      ),
      c(
        `${PROV}/oauth.test.ts`,
        "GET /oauth/authorize: cookie, bounce, session left",
        "no session with b=1, or same-origin: the sign-in page links /auth/start with the query, b dropped",
      ),
    ],
    P44: [
      c(
        `${PROV}/oauth.test.ts`,
        "DCR (/oauth/register)",
        "loopback with a port and the exact MCP_REDIRECT_URIS entry are accepted",
      ),
      c(
        `${PROV}/oauth.test.ts`,
        "DCR (/oauth/register)",
        "refuses %s with invalid_redirect_uri, counted in oauth_register",
      ),
    ],
    P47: [
      c(
        `${PROV}/authenticate.test.ts`,
        "authenticate: oat_ bearer (api host)",
        "an OAuth access token on /v1 is 401 (9A.3)",
      ),
    ],
    P48: [
      c(
        `${PROV}/reads.test.ts`,
        "R2 list and R3 detail",
        "q matches the id and the stored hosts in any case; %, _ and quotes are literal",
      ),
    ],
    P49: [
      c(
        `${PROV}/reads.test.ts`,
        "R2 list and R3 detail",
        "q matches the owner email for admin and installs:pii only; anyone else gets the no-match answer",
      ),
    ],
    // Deleted: the bus file's own pair proves the suspend close (4403).
    P51: [
      c(
        "tests/redline/live/bus.test.ts",
        "bus",
        "suspend rl-busb: its daemon socket closes within 30 s with 4403, reconnects at 10, 60 and 125 s get dispatch's paused answer and never 101, rl-busa's socket stays open; after the resume the same token connects, the pending mail is there and the hub is intact",
      ),
    ],
    // Cloud #990: Workers for Platforms retired (SHARED_ONLY="1"). Dedicated-only
    // nightly probes retire to PR CI unit coverage; P54 proves live on staging
    // that SHARED_ONLY refuses dedicated creates and preserves OIDC /mcp checks.
    P13: [
      c(
        `${PROV}/writes.test.ts`,
        "R4 topology selection",
        "refuses a dedicated create and lifecycle write before admission on a shared-only platform",
      ),
      c(
        `${PROV}/writes.test.ts`,
        "R4 create by an admin session",
        "replays the same requestId and body: same job, one Workflow, oa-idempotent-replay",
      ),
    ],
    // Dedicated async pre-route creates are retired under SHARED_ONLY="1".
    // Unmapped hosts returning 404 before routing and inventory reporting
    // mode: null for unmapped hosts remain covered in dispatch and inventory tests.
    P15: [
      c(
        `${PROV}/writes.test.ts`,
        "R4 topology selection",
        "refuses a dedicated create and lifecycle write before admission on a shared-only platform",
      ),
      c(
        "apps/dispatch/test/dispatch.test.ts",
        "dispatch",
        "unmapped host → 404 with a generic body and nothing dispatched",
      ),
      c(
        "apps/inventory/test/hosts.test.ts",
        "GET /hosts?host=",
        "unparseable values, platform principals and a miss are null",
      ),
    ],
    P20: [
      c(
        "apps/provisioner/test/node/shared.test.ts",
        "shared installs",
        "runs the prod shared lifecycle and login changes through ManageInstall",
      ),
      c(
        "tests/redline/live/bus.test.ts",
        "bus",
        "suspend rl-busb: its daemon socket closes within 30 s with 4403, reconnects at 10, 60 and 125 s get dispatch's paused answer and never 101, rl-busa's socket stays open; after the resume the same token connects, the pending mail is there and the hub is intact",
      ),
    ],
    P21: [
      c(
        "apps/provisioner/test/node/shared.test.ts",
        "shared installs",
        "runs the prod shared lifecycle and login changes through ManageInstall",
      ),
      c(
        "tests/redline/live/bus.test.ts",
        "bus",
        "suspend rl-busb: its daemon socket closes within 30 s with 4403, reconnects at 10, 60 and 125 s get dispatch's paused answer and never 101, rl-busa's socket stays open; after the resume the same token connects, the pending mail is there and the hub is intact",
      ),
    ],
    P22: [
      c(
        "apps/provisioner/test/node/shared.test.ts",
        "shared installs",
        "runs the prod shared lifecycle and login changes through ManageInstall",
      ),
      c(
        "apps/provisioner/test/node/manage.test.ts",
        "suspend, resume, delete, restore (5.5, 5.6)",
        "delete closes and starts the grace; restore reopens (paused if it was suspended)",
      ),
    ],
    P23: [
      c(
        "apps/provisioner/test/node/shared.test.ts",
        "shared installs",
        "gates stale KV immediately, permits internal wakes, preserves siblings and purges only the target",
      ),
      c(
        "apps/provisioner/test/node/manage.test.ts",
        "purge and discard (5.6, 2.5 item 4)",
        "an admin purge of a deleting install tears it down; no HOSTS key is left",
      ),
    ],
    P31: [
      c(
        "apps/provisioner/test/node/manage.test.ts",
        "upgrade and rollback (5.4)",
        "rollback: back on previous_version; a replay changes nothing",
      ),
    ],
    P32: [
      c(
        `${PROV}/writes.test.ts`,
        "R4 topology selection",
        "refuses a dedicated create and lifecycle write before admission on a shared-only platform",
      ),
      c(
        "apps/provisioner/test/node/manage.test.ts",
        "purge and discard (5.6, 2.5 item 4)",
        "discard: a failed create with no installs row is freed in D1 only",
      ),
    ],
    P45: [
      c(
        `${PROV}/mcp.test.ts`,
        "server identity, tools, resources, prompts (9A.5)",
        "tools/list is ADMIN_TOOLS in order: derived input, output schema, annotations",
      ),
      c(
        `${PROV}/mcp.test.ts`,
        "parity with /v1 (12.1): reads",
        "every read tool equals its route's body for an oat_",
      ),
      c(
        `${PROV}/mcp.test.ts`,
        "parity with /v1 (12.1): writes",
        "confirm_mismatch, out of scope, and R11 on deleting with details",
      ),
    ],
    P52: [
      c(
        "apps/provisioner/test/node/manage.test.ts",
        "upgrade and rollback (5.4)",
        "an upgrade whose health fails stays on `to`: upgrade_incomplete, never reverted (#1106)",
      ),
    ],
    P53: [
      c(
        "apps/provisioner/test/node/manage.test.ts",
        "#1501: a row left upgrading on `to` by a killed attempt (it died after the version write)",
        "the same job's retry renders again and finishes active on `to`",
      ),
    ],
  });

/** The probe ids out of the live run. */
export const RETIRED_PROBE_IDS: ReadonlySet<ProbeId> = new Set(
  Object.keys(RETIRED_PROBES) as ProbeId[],
);

const PROBE_CASES: Retired[] = PROBES.filter((p) =>
  RETIRED_PROBE_IDS.has(p.id),
).map((p) =>
  one(
    "provisioning.test.ts",
    `provisioning > ${p.id}: ${p.title}`,
    p.id === "P51"
      ? `${DELETED}: repeats the bus file's suspend case; the bus is off on rl-l (HOSTED_BUS_LIFTED false)`
      : p.id === "P15"
        ? "retired under SHARED_ONLY (cloud #990): dedicated async pre-route creates are disabled; unmapped host 404 and inventory mode null remain covered in PR CI"
        : `${PR_CI}: a rule in code`,
    RETIRED_PROBES[p.id] ?? [],
  ),
);

/**
 * The matrix's own test for one surface probe case: the named test the
 * matrix generates for that surface, route or space write (its describe.each
 * parameter), with the caller that stands for the live case's B credential.
 * The matrix sends a REST, org or space probe with the caller's cookie, and
 * an MCP probe with its PAT (apps/server/test/authz/surfaces.ts), so only
 * those legs have a named test: a REST, org or space [pat] case has none, and
 * stays live. Every caller runs in the same test, the foreign ones (another
 * install's session and PAT) included, so the A-at-B leg is covered too.
 */
export interface SurfaceCite {
  invariant: "authz.surface_matrix_coverage";
  each: {
    table: "SURFACES" | "ORG_SURFACES" | "SPACE_SURFACES";
    value: string;
    caller: (typeof CALLERS)[number] | "every caller";
  };
}

const VARIANT = /^(.*) \[(session|pat|oauth)\]$/;

/** The named matrix test for a surface probe case, or null when it has none. */
export function surfaceCite(name: string): SurfaceCite | null {
  const m = VARIANT.exec(name);
  if (!m) return null;
  const base = m[1] as string;
  const v = m[2] as string;
  if (base.startsWith("artifact ")) {
    const s = SURFACES.find((x) => x.name === base.slice("artifact ".length));
    if (!s) return null;
    // The matrix's credential for this surface: the PAT on MCP, else the cookie.
    if ((s.via === "mcp") !== (v === "pat")) return null;
    return {
      invariant: "authz.surface_matrix_coverage",
      each: { table: "SURFACES", value: s.name, caller: "orgAdmin" },
    };
  }
  if (base.startsWith("org ") && v === "session") {
    const s = ORG_SURFACES.find((x) => x.route === base.slice("org ".length));
    if (!s || s.instance) return null;
    return {
      invariant: "authz.surface_matrix_coverage",
      each: { table: "ORG_SURFACES", value: s.route, caller: "every caller" },
    };
  }
  if (base.startsWith("space ") && v === "session") {
    const s = SPACE_SURFACES.find(
      (x) => x.name === base.slice("space ".length),
    );
    if (!s) return null;
    return {
      invariant: "authz.surface_matrix_coverage",
      each: { table: "SPACE_SURFACES", value: s.name, caller: "every caller" },
    };
  }
  return null;
}

/** What's wrong with a surface citation: its parameter must still be in the matrix's table. */
export function surfaceCiteGaps(name: string, c: SurfaceCite): string[] {
  const { table, value, caller } = c.each;
  const has =
    table === "SURFACES"
      ? SURFACES.some((x) => x.name === value)
      : table === "ORG_SURFACES"
        ? ORG_SURFACES.some((x) => x.route === value)
        : SPACE_SURFACES.some((x) => x.name === value);
  const out: string[] = [];
  if (!has) out.push(`${name}: the matrix's ${table} has no ${value}`);
  if (caller !== "every caller" && !CALLERS.includes(caller))
    out.push(`${name}: the matrix has no caller ${caller}`);
  return out;
}

export const KEPT_SURFACES: ReadonlySet<string> = new Set(
  probeCases()
    .map((p) => p.name)
    .filter((n) => !RETIRED_SURFACE_NAMES.has(n)),
);

const SURFACE = "surface probes (cross-install) > ";
// Main already removed the old static coverage case in #549.
const SURFACE_CASES: Retired[] = [
  ...probeCases()
    .filter((p) => !KEPT_SURFACES.has(p.name))
    .map((p) => {
      const cite = surfaceCite(p.name);
      if (!cite)
        throw new Error(`retired surface has no matrix citation: ${p.name}`);
      return one(
        "surfaces.test.ts",
        `${SURFACE}${p.name}`,
        p.denyOnly
          ? `${DELETED}: another install's login with no allowed leg; the matrix runs another install's session and PAT on ${cite.each.value} in the same test`
          : `${PR_CI} (public #3158): the matrix's test for ${cite.each.value}, as ${cite.each.caller}, runs on every PR, once with hosted settings`,
        [cite],
      );
    }),
];

export const SPLIT_RETIRED: readonly Retired[] = [
  ...CASES,
  ...PROBE_CASES,
  ...SURFACE_CASES,
];
