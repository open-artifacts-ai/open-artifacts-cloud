import { isDeepStrictEqual } from "node:util";
import { bootstrap } from "./read.ts";
import type { HostedContract, RateLimit } from "./schema.ts";

// Cloud reviews for additions shipped without a public SQL marker. The
// JSON-only preview knows the name. Full pin CI verifies the SQL bytes.
export const reviewedAdditiveMigrations: ReadonlyMap<string, string> = new Map([
  // v0.532.1 creates an empty ask_follows table and four indexes on it.
  // The scope check and cascading foreign keys affect only the new rows.
  [
    "0119_ask_follows.sql",
    "737d9e5ac1cd1bef48fb4220454bdf4a4624f2e081788300a02fde919129d8a6",
  ],
]);

// Only full release CI can verify the exact SQL and header. Keep fleet
// restore-point and staging requirements for every reviewed non-additive step.
export const reviewedNonAdditiveMigrations: ReadonlyMap<string, string> =
  new Map([
    // #1021. Rebuilds ai_credit_packs to preserve existing accounts, widen the
    // pack CHECK, and change defaults for new rows.
    [
      "0125_offer_v2_ai_credit_packs.sql",
      "d86fe5c5908d6c8bc688a1d925b03e18f844cf4bdbce90dd54b0ca3b2a47d376",
    ],
    // Public v0.616.2 (#5634). Drops retired assistant_watch_events and
    // assistant_watches tables (unreferenced since v0.616.1 / #5622) and
    // deletes historical assistant_watch rows from ask_effects.
    [
      "0129_drop_assistant_watches.sql",
      "71134a786fe2543dbe08a687efcde77e430c1a929f521de24090d4e7d0ee5696",
    ],
    // Public PR #5342 (#4651). Drops retired chat_pictures and chat_messages
    // tables (unreferenced by runtime code since earlier releases) while
    // preserving artifact rows, indexes, FTS matches, and foreign keys.
    [
      "0132_drop_page_chat.sql",
      "1f6e14c9066cb0d848d72855f4890b983152ecc6b911bdaa1911f92e71188adf",
    ],
    // Public v0.650.1 (#5795 / #4984). Drops retired bus_send_keys table and
    // its unique index (unreferenced since v0.645.4 / #5787) while preserving
    // users, bus_machines, all other tables, foreign keys, and DB integrity.
    [
      "0138_drop_bus_send_keys.sql",
      "a167ca7d3a52c0e6741268e03335636067b2a1e831921b5d1bb6a5afeba687c2",
    ],
    // Public v0.654.1 (#5679 / #5865). Drops retired artifacts.chat,
    // chat_agent, and chat_agent_name columns (unreferenced by runtime code
    // since before v0.650.0) while preserving artifact rows, rowids, indexes,
    // FTS matches, foreign keys, and DB integrity.
    [
      "0140_drop_artifacts_chat_columns.sql",
      "0f61efd7283aa145328ce29096021ebaa7d6911bbdecc0bc4a47f3301795ad17",
    ],
    // Public v0.664.1 (#3687 step 1 / #5930). Backfills null
    // notification_prefs.interrupt rows from needs_you_browser without
    // changing schema or dropping columns, matching the fallback every release
    // since 0065 already reads.
    [
      "0144_backfill_notification_interrupt.sql",
      "af60b115ed98eb115a8356d12a9398fe86ffe2ebf954acc7a268e5093da00090",
    ],
  ]);

// These defaults were already on before the first flag export.
const INITIAL_GA_RUNTIME_FLAGS = new Set([
  "folders.enabled",
  "comments.ask_cards_v2",
  "asks.phase2",
  "library.header_v2",
  "inbox.search_v2",
  "docs.suggesting_and_ask_bar",
  "artifacts.pdf_export",
  "library.dnd_context_menu",
]);

// #1048: Reviewed GA/default-on runtime flag retirements (public #5471, #5510, #5525, #5548).
// #1102: Reviewed Dec 21 production-live runtime flag retirements:
//   - Batch 1 (open-artifacts#5740, live in v0.643.0): artifacts.attachments,
//     artifacts.inline_edit, asks.undo_send, labs.early_access,
//     settings.theme_picker, slides.enabled.
//   - Batch 2 (open-artifacts#5755): viewer.top_nav_v2, share.panel_v2.
// Only removing an exact reviewed entry (matching both defaultEnabled and tier)
// and stripping only those retired flags from otherwise-unchanged routes/tools
// is compatible; any other removal or edit needs review.
const REVIEWED_RETIRED_RUNTIME_FLAGS: ReadonlyMap<
  string,
  { defaultEnabled: boolean; tier: "ga" | "beta" | "internal" }
> = new Map([
  // #1048 (public #5471, #5510, #5525, #5548)
  ["artifacts.pdf_export", { defaultEnabled: true, tier: "ga" }],
  ["asks.phase2", { defaultEnabled: true, tier: "internal" }],
  ["comments.ask_cards_v2", { defaultEnabled: true, tier: "internal" }],
  ["docs.suggesting_and_ask_bar", { defaultEnabled: true, tier: "ga" }],
  ["folders.enabled", { defaultEnabled: true, tier: "ga" }],
  ["inbox.search_v2", { defaultEnabled: true, tier: "ga" }],
  ["library.dnd_context_menu", { defaultEnabled: true, tier: "internal" }],
  ["library.header_v2", { defaultEnabled: true, tier: "internal" }],
  // #1102 Batch 1 (open-artifacts#5740, v0.643.0)
  ["artifacts.attachments", { defaultEnabled: false, tier: "internal" }],
  ["artifacts.inline_edit", { defaultEnabled: false, tier: "beta" }],
  ["asks.undo_send", { defaultEnabled: false, tier: "internal" }],
  ["labs.early_access", { defaultEnabled: false, tier: "internal" }],
  ["settings.theme_picker", { defaultEnabled: false, tier: "internal" }],
  ["slides.enabled", { defaultEnabled: false, tier: "beta" }],
  // #1102 Batch 2 (open-artifacts#5755)
  ["viewer.top_nav_v2", { defaultEnabled: false, tier: "internal" }],
  ["share.panel_v2", { defaultEnabled: false, tier: "internal" }],
  // #1137 (open-artifacts#5103 / #5896, v0.661.1): 7d-soaked GA retirement of
  // memory.enabled; strips memory.enabled only from memory/proposals routes
  // and memory_read/memory_search tools while keeping remaining flags intact.
  ["memory.enabled", { defaultEnabled: false, tier: "beta" }],
  // #1152 (open-artifacts#5334 / #6036, v0.684.1 / v0.684.2): 7d-soaked GA
  // retirement of slides.live_present; strips slides.live_present only from
  // POST /api/v1/artifacts/:id/presentation while keeping auth/action/signedIn intact.
  ["slides.live_present", { defaultEnabled: false, tier: "internal" }],
]);

// #1048: @Assistant background watches (public #5620 / #5622).
// #1116: the superseded stale-tab banner (public #5834), flag removal only.
// #1123: Public v0.654.1 (#5083 / #5877), flag removal only.
// #1137: Public v0.661.1 (#5109 / #5908, comments.reaction_cards 7d-soaked GA
// retirement) and v0.662.1 (#2666 / #5925, asks.human_create revert), flag
// removal only.
// #1152: Public v0.684.1 / v0.684.2 (open-artifacts#5307 / #6036,
// mobile.native_actions 7d-soaked GA retirement), flag removal only.
// Exact flag and route matches only; never allows removing other default-off flags or routes.
const REVIEWED_REMOVED_RUNTIME_FLAGS: ReadonlyMap<
  string,
  { defaultEnabled: false; tier: "internal" }
> = new Map([
  ["ai.assistant_watches", { defaultEnabled: false, tier: "internal" }],
  ["app.stale_tab_reload", { defaultEnabled: false, tier: "internal" }],
  ["analytics.onboarding", { defaultEnabled: false, tier: "internal" }],
  ["asks.human_create", { defaultEnabled: false, tier: "internal" }],
  ["comments.reaction_cards", { defaultEnabled: false, tier: "internal" }],
  ["mobile.native_actions", { defaultEnabled: false, tier: "internal" }],
]);

const AI_WATCH_ROUTE_RULE: Rule = {
  auth: "org",
  action: "mcp.connect",
  interactive: true,
  runtimeFlags: ["agents.hosted_ai", "ai.assistant_watches"],
};
const REVIEWED_REMOVED_ROUTES: ReadonlyMap<string, Rule> = new Map([
  ["GET /api/v1/ai/watches", AI_WATCH_ROUTE_RULE],
  ["POST /api/v1/ai/watches", AI_WATCH_ROUTE_RULE],
  ["POST /api/v1/ai/watches/:id/stop", AI_WATCH_ROUTE_RULE],
]);

// #4984 (open-artifacts#5787; Leo's pick `disable_and_remove` on 9sjRjcLewkcsCsnD Ask qPqJd4CohnUNs5Sc):
// Atomic reviewed removal of the unused bus.send_only feature. All 6 contract
// changes (flag, 3 routes, busSend rate limit, and busWrite route-list update)
// must land together with exact before/after shapes; any partial subset requires
// cloud review.
const BUS_SEND_ONLY_FLAG_KEY = "bus.send_only";
const BUS_SEND_ONLY_FLAG_META = {
  defaultEnabled: false,
  tier: "internal",
} as const;
const BUS_SEND_ONLY_ROUTES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  [
    "POST /bus/send",
    {
      auth: "signed",
      runtimeFlags: ["bus.send_only"],
    },
  ],
  [
    "PUT /api/v1/bus/send-keys/:name",
    {
      auth: "org",
      action: "mcp.connect",
      interactive: true,
      runtimeFlags: ["bus.send_only"],
    },
  ],
  [
    "DELETE /api/v1/bus/send-keys/:name",
    {
      auth: "user",
      interactive: true,
      runtimeFlags: ["bus.send_only"],
    },
  ],
]);
const BUS_SEND_RATE_LIMIT_KEY = "busSend";
const BUS_SEND_RATE_LIMIT_BEFORE: RateLimit = {
  binding: "RL_ANON",
  prefix: "bus-send:ip:",
  routes: ["POST /bus/send"],
  scope: "ip",
};

const BUS_WRITE_RATE_LIMIT_KEY = "busWrite";
const BUS_WRITE_RATE_LIMIT_AFTER: RateLimit = {
  binding: "RL_ANON",
  prefix: "bus-write:u:",
  routes: [
    "DELETE /api/v1/bus/links/:id",
    "DELETE /api/v1/bus/reach/:id",
    "DELETE /api/v1/bus/roles/:id",
    "DELETE /api/v1/bus/roles/cleared/:id",
    "POST /api/v1/bus/machines/:id/install-now",
    "POST /api/v1/bus/roles",
    "POST /api/v1/bus/roles/cleared/:id",
    "POST /api/v1/bus/roles/cleared/acknowledge",
    "POST /api/v1/bus/roles/proposals/:id",
    "POST /api/v1/me/system-asks/:id/answer",
    "PUT /api/v1/bus/links",
    "PUT /api/v1/bus/reach",
    "PUT /api/v1/bus/roles",
    "PUT /api/v1/bus/run-version",
    "PUT /api/v1/bus/updates-paused",
  ],
  scope: "user",
};
const BUS_WRITE_RATE_LIMIT_BEFORE: RateLimit = {
  ...BUS_WRITE_RATE_LIMIT_AFTER,
  routes: [
    "DELETE /api/v1/bus/links/:id",
    "DELETE /api/v1/bus/reach/:id",
    "DELETE /api/v1/bus/roles/:id",
    "DELETE /api/v1/bus/roles/cleared/:id",
    "POST /api/v1/bus/machines/:id/install-now",
    "POST /api/v1/bus/roles",
    "POST /api/v1/bus/roles/cleared/:id",
    "POST /api/v1/bus/roles/cleared/acknowledge",
    "POST /api/v1/bus/roles/proposals/:id",
    "POST /api/v1/me/system-asks/:id/answer",
    "PUT /api/v1/bus/links",
    "PUT /api/v1/bus/reach",
    "PUT /api/v1/bus/roles",
    "PUT /api/v1/bus/run-version",
    "PUT /api/v1/bus/send-keys/:name",
    "PUT /api/v1/bus/updates-paused",
  ],
};

// #1048: Reviewed template binding additions (public #5463; AI_GATEWAY_ID wired by cloud #1045,
// RL_GITHUB_READ and RL_GITHUB_WEBHOOK bound in shared/redline configs and preserved on WfP).
const REVIEWED_BINDING_ADDITIONS: ReadonlyMap<
  string,
  HostedContract["bindings"][string]
> = new Map([
  ["AI_GATEWAY_ID", { type: "plain_text" }],
  ["RL_GITHUB_READ", { type: "ratelimit" }],
  ["RL_GITHUB_WEBHOOK", { type: "ratelimit" }],
]);

// #1048: Reviewed route transition (public #5469 / #5429). System ask challenge
// delegates domain-flag enforcement to each card's authorize() handler while keeping
// the outer asks.system gate fail-closed by default.
const SYSTEM_ASK_CHALLENGE_ROUTE = "POST /api/v1/me/system-asks/:id/challenge";
const SYSTEM_ASK_CHALLENGE_BEFORE: Rule = {
  auth: "org",
  action: "mcp.connect",
  interactive: true,
  runtimeFlags: ["asks.system", "mcp.instance_config"],
};
const SYSTEM_ASK_CHALLENGE_AFTER: Rule = {
  auth: "org",
  action: "mcp.connect",
  interactive: true,
  runtimeFlags: ["asks.system"],
};

// #1048: Reviewed owner-only interactive allocation routes (public v0.614.0,
// billing.allocate = uncapped owner only, gated behind two default-off flags).
const BILLING_ALLOCATE_RULE: Rule = {
  auth: "org",
  action: "billing.allocate",
  interactive: true,
  runtimeFlags: ["agents.hosted_ai", "ai.member_credits"],
};
// #1095: owners and admins can still inspect or remove a workspace key
// under the hosted plan cap. Saving and testing need settings.manage.
const BYOK_REMOVE_RULE: Rule = {
  auth: "org",
  action: "byok.remove",
  interactive: true,
  refuse: "admins_only",
  runtimeFlags: ["ai.byok"],
};
const BYOK_MANAGE_RULE: Rule = {
  ...BYOK_REMOVE_RULE,
  action: "settings.manage",
};
// #1127 (open-artifacts#5882 / #5661): opt-in review sandbox login routes.
// Strictly fail-closed 404 whenever REVIEWER_LOGIN_* is unset, partial,
// malformed, or matches OWNER_EMAIL; ordinary hosted installs never set them.
const REVIEWER_LOGIN_RULE: Rule = {
  auth: "public",
};
// #1132 / #1137 (open-artifacts#5910, v0.662.0): internal platform metadata
// telemetry and support-access redeem routes. /__oa/admin/* are mounted before
// session() and fail closed 404 unless HOSTED=1 and ctx.props.ADMIN_OBSERVABILITY
// or rate-limited constant-time ADMIN_TELEMETRY_KEY authenticates the caller;
// support-access redeem routes additionally require default-off admin.support_access.
const ADMIN_OBSERVABILITY_RULE: Rule = {
  auth: "public",
};
const SUPPORT_ACCESS_REDEEM_RULE: Rule = {
  auth: "public",
  runtimeFlags: ["admin.support_access"],
};
// #1144 (open-artifacts#5958 / #5992, v0.678.0): named invite and refused-account
// auth screens. Both routes check default-off `auth.v10_screens` in their
// handlers (not via ROUTE_POLICY runtimeFlag), fail closed with 404 when off,
// set Cache-Control: no-store, and expose only an HKDF-HMAC issuance-bound
// invite token lookup or this browser's AES-GCM sealed __Host-oa_refused cookie.
const AUTH_V10_SCREENS_RULE: Rule = {
  auth: "public",
};
// #1165 (open-artifacts#3087 / #6072, v0.692.0): Apple hosted auth-broker
// callback relay route. Active only in hosted broker mode (SameSite=Lax, 404 on
// POST); direct self-hosted mode keeps POST /auth/callback/apple (SameSite=None,
// 404 on GET). Fails closed when Apple broker credentials are unset; broker
// enforces domain-separated HMAC bstate (oa-signin-apple-v1) and Ed25519
// path-bound redeem.
const APPLE_BROKER_CALLBACK_RULE: Rule = {
  auth: "public",
};
const REVIEWED_ROUTE_ADDITIONS: ReadonlyMap<string, Rule> = new Map<
  string,
  Rule
>([
  ["GET /__oa/admin/telemetry", ADMIN_OBSERVABILITY_RULE],
  ["POST /__oa/admin/support-access/redeem", ADMIN_OBSERVABILITY_RULE],
  ["GET /auth/callback/apple", APPLE_BROKER_CALLBACK_RULE],
  ["GET /auth/support-access/redeem", SUPPORT_ACCESS_REDEEM_RULE],
  ["GET /auth/invite", AUTH_V10_SCREENS_RULE],
  ["GET /auth/refused", AUTH_V10_SCREENS_RULE],
  ["GET /auth/reviewer", REVIEWER_LOGIN_RULE],
  ["POST /auth/reviewer", REVIEWER_LOGIN_RULE],
  ["GET /api/v1/ai/byok", BYOK_REMOVE_RULE],
  ["DELETE /api/v1/ai/byok", BYOK_REMOVE_RULE],
  ["POST /api/v1/ai/byok/challenge", BYOK_REMOVE_RULE],
  ["PUT /api/v1/ai/byok", BYOK_MANAGE_RULE],
  ["POST /api/v1/ai/byok/test", BYOK_MANAGE_RULE],
  ["GET /api/v1/billing/ai-credits/allocations", BILLING_ALLOCATE_RULE],
  ["POST /api/v1/billing/ai-credits/allocations", BILLING_ALLOCATE_RULE],
]);
// Handler-checked runtime flags that must remain declared default-off when the
// corresponding reviewed public route is added (even when not on the route rule).
const REVIEWED_ROUTE_REQUIRED_DISABLED_FLAGS: ReadonlyMap<
  string,
  readonly string[]
> = new Map([
  ["GET /auth/invite", ["auth.v10_screens"]],
  ["GET /auth/refused", ["auth.v10_screens"]],
]);
// Auth paths reserved to their exact reviewed methods in REVIEWED_ROUTE_ADDITIONS:
// any unreviewed method on these paths (even with an authenticated rule that would
// otherwise pass compatibleRule) requires cloud review.
const RESERVED_REVIEWED_ROUTE_PATHS: ReadonlySet<string> = new Set([
  "/auth/callback/apple",
  "/auth/invite",
  "/auth/refused",
]);

// Only cloud can waive the conservative per-install ledger. A stable ID
// alone is insufficient: moving an exemption to a new route, binding,
// condition, prefix or scope needs another review.
const exemptions = new Map([
  ["testHook", "paced by paceHook in tests/redline/src/http.ts"],
  [
    "code",
    "one-time codes run in the front lane's codes bucket (src/lanes.ts)",
  ],
  [
    "oauthTokenClient",
    "a new client per case, with the per-IP ledger still charged",
  ],
  [
    "busTokenCode",
    "a separate device code per case, with the per-IP ledger still charged",
  ],
  ["busConnect", "raw socket connects in src/ws.ts are outside guardedFetch"],
  ["stream", "the stream probe does not upgrade the viewer socket"],
]);

export function pacingFor(id: string, rate: RateLimit) {
  const why = exemptions.get(id);
  if (!why)
    return { paced: true, why: `reserve the ${rate.scope} bucket per install` };
  if (!isDeepStrictEqual(rate, bootstrap.rateLimits[id]))
    throw new Error("Unapproved pacing exemption");
  return { paced: false, why };
}

export const tables = [
  "rateLimits",
  "routes",
  "contentRoutes",
  "tools",
  "hookRefusals",
  "bindings",
  "durableObjects",
  "upgrade",
  "migrations",
  "runtimeFlags",
  "provenInvariants",
] as const;
// Every contract field except the schema version must be compared.
type ListedTable<T extends (typeof tables)[number]> = T;
type Table = ListedTable<Exclude<keyof HostedContract, "schemaVersion">>;

function entries(data: HostedContract, table: Table): Record<string, unknown> {
  if (table === "hookRefusals" || table === "provenInvariants")
    return Object.fromEntries((data[table] ?? []).map((id) => [id, true]));
  return data[table] ?? {};
}

function additive(marker: HostedContract["migrations"][string]) {
  return marker === "additive-verified" || marker === "additive-reviewed";
}

// Hosted-only, platform-injected, tunable, excluded-template, and
// production-forbidden binding names that a public Durable Object binding must
// never collide with. Kept in sync with packages/provision/src/metadata.ts,
// packages/provision/src/wfp.ts, packages/provision/src/names.ts, @oa/shared
// TUNABLES, and apps/provisioner/shared/wrangler*.jsonc via parity tests
// (without loading runtime code in this standalone contract reader).
export const RESERVED_HOSTED_BINDING_NAMES: ReadonlySet<string> = new Set([
  // Hosted-added vars and secrets (metadata.ts HOSTED_ADDED / HOSTED_VARS / plain)
  "HOSTED",
  "INSTALL_ID",
  "FEATURES",
  "TIER",
  "PLAN",
  "ENVIRONMENT",
  "EMAIL_FROM",
  "EMAIL_DAILY_CAP",
  "CODE_EMAILS_PER_DAY",
  "EMAIL_CODE_DOMAIN",
  "AUTH_PROVIDERS",
  "AUTH_DOMAINS",
  "AUTH_DOMAIN_JOIN",
  "AUTH_DOMAIN_JOIN_SOURCE",
  "AUTH_BROKER_URL",
  "DIRECTORY_BROKER_URL",
  "GOOGLE_CLIENT_ID",
  "NIGHTLY_PUBKEY",
  "OAUTH_STORE",
  "SESSION_SECRET",
  "CONTENT_SIGNING_KEY",
  "INSTALL_OPTOUT_KEY",
  // Production-forbidden / staging-only / test-only names
  "DOCS_PREVIEW",
  "TEST_DOMAIN",
  "TEST_HOOKS",
  "TEST_HOOK_KEY",
  "RL_HOOKS",
  // WfP and shared platform-injected vars and secrets (wfp.ts / shared.ts)
  "DIRECTORY_TOKEN_KEY",
  "BYOK_ENCRYPTION_KEY",
  "BYOK_ENCRYPTION_KEY_VERSION",
  "BYOK_ENCRYPTION_KEY_PREVIOUS",
  "BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION",
  "BROKER_SIGNING_KEY",
  "TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET",
  "OPTOUT_HASH_KEY",
  "OPTOUT_UNSUBSCRIBE_URL",
  "OPTOUT_PLATFORM",
  "MEMBER_HASH_KEY",
  "POSTHOG_KEY",
  "POSTHOG_HOST",
  "QUONFIG_SDK_KEY",
  "QUONFIG_ENV",
  "OAUTH_COPY_KEY",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  // Setup tunables and hosted defaults (@oa/shared TUNABLES / HOSTED_DEFAULT_VARS)
  "PUBLIC_HOME",
  "EMBED_ORIGINS",
  "SITE_HOSTS",
  "EMBED_ALLOW_SAME_SITE",
  "ANON_WRITES_PER_MIN",
  "DATA_DOC_BYTES",
  "DATA_DAILY_WRITES",
  "FREE_STORAGE_BYTES",
  "FREE_DATA_DOCS",
  "FREE_DATA_DAILY_WRITES",
  "FREE_DATA_DAILY_WRITES_TOTAL",
  "AUDIT_TEAM_WINDOW_DAYS",
  "AI_GATEWAY_ID",
  "FLAG_OVERRIDES",
  // Template-excluded / forbidden-on-hosted vars (metadata.ts TEMPLATE_BINDINGS_EXCLUDED)
  "ANALYTICS_TOKEN",
  "ACCESS_TEAM_DOMAIN",
  "ACCESS_CLIENT_ID",
  "ACCESS_CLIENT_SECRET",
  "CF_ACCOUNT_ID",
  "OAUTH_KV_ID",
  // Core template identity vars and shared/redline Worker platform bindings
  "WORKER_NAME",
  "APP_HOST",
  "CONTENT_HOST",
  "OWNER_EMAIL",
  "WORKSPACE_DB",
  "TENANT_CONFIG",
  "IMAGES",
  "APNS_KEY_P8",
  "APNS_KEY_ID",
  "APNS_TEAM_ID",
  "APNS_BUNDLE_ID",
  "GITHUB_MCP_CLIENT_ID",
  "GITHUB_MCP_CLIENT_SECRET",
  "SLACK_MCP_CLIENT_ID",
  "SLACK_MCP_CLIENT_SECRET",
  "GOOGLE_MCP_CLIENT_ID",
  "GOOGLE_MCP_CLIENT_SECRET",
  "REDLINE_ATTEMPT",
  "REDLINE_ROLE",
  "REDLINE_SIGNUP",
  "REDLINE_GENERATION",
  "REDLINE_VERSION",
  // Hosted auth-broker sign-in provider credentials (open-artifacts#3087):
  // live only on oa-<p>-auth-broker as Worker secrets, never on tenant Workers.
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "MICROSOFT_CLIENT_ID",
  "MICROSOFT_CLIENT_SECRET",
  "APPLE_CLIENT_ID",
  "APPLE_TEAM_ID",
  "APPLE_KEY_ID",
  "APPLE_PRIVATE_KEY",
  "APPLE_CLIENT_SECRET",
]);

export function isReservedHostedBindingName(name: string): boolean {
  // Hook-like binding names are refused on production non-test installs.
  return /hook/i.test(name) || RESERVED_HOSTED_BINDING_NAMES.has(name);
}

// Verified tenant Durable Object (bindingName -> className) pairs wired across
// the shared staging/prod and redline Workers (apps/provisioner/shared/wrangler*.jsonc,
// tracked exports and erase registry in apps/provisioner/shared/index.mjs,
// re-exports in apps/provisioner/shared/redline.mjs, and the public multitenant
// adapter). Platform-only WORKSPACE_DB / WorkspaceDbDO is intentionally excluded.
//
// Fresh unbound DO classes stay compatible under `durableObjects`; binding a DO
// class in the public contract requires verified shared/redline coverage first.
export const VERIFIED_SHARED_DO_BINDINGS: ReadonlyMap<string, string> = new Map(
  [
    ["ARTIFACT_RUNTIME", "ArtifactRuntime"],
    ["ASSISTANT_AGENT", "AssistantAgent"],
    ["BUS_HUB", "BusHub"],
    ["DIRECTORY_SYNC", "DirectorySync"],
    ["DOC_ROOM", "DocRoom"],
    ["STREAM_HUB", "StreamHub"],
    ["USER_PRESENCE", "UserPresence"],
  ],
);

const CANONICAL_DO_TAG = /^v([1-9]\d*)$/;

function isMonotonicDurableObjects(
  base: HostedContract,
  next: HostedContract,
): boolean {
  for (const [cls, intro] of Object.entries(base.durableObjects)) {
    if (!isDeepStrictEqual(next.durableObjects[cls], intro)) return false;
  }
  return true;
}

function isFreshMonotonicDoTag(base: HostedContract, tag: string): boolean {
  const match = CANONICAL_DO_TAG.exec(tag);
  if (!match) return false;
  const num = Number(match[1]);
  for (const step of Object.values(base.durableObjects)) {
    if (step.tag === tag) return false;
    const baseMatch = CANONICAL_DO_TAG.exec(step.tag);
    if (baseMatch && num <= Number(baseMatch[1])) return false;
  }
  return true;
}

function compatibleDurableObjectAddition(
  className: string,
  base: HostedContract,
  next: HostedContract,
): boolean {
  if (!isMonotonicDurableObjects(base, next)) return false;
  const intro = next.durableObjects[className];
  if (!intro) return false;
  return isFreshMonotonicDoTag(base, intro.tag);
}

export interface Change {
  table: Table;
  key: string;
  kind: "add" | "remove" | "change";
  review: boolean;
}

// Both inputs have passed the trusted schema. The diff carries identifiers,
// never values, raw API errors or a patch a bot might apply to a pin.
export function compareContracts(
  base: HostedContract,
  next: HostedContract,
  verifiedSql: ReadonlySet<string> = new Set(),
): Change[] {
  const changes: Change[] = [];
  for (const table of tables) {
    const before = entries(base, table);
    const after = entries(next, table);
    for (const key of new Set([
      ...Object.keys(before),
      ...Object.keys(after),
    ])) {
      if (isDeepStrictEqual(before[key], after[key])) continue;
      const kind = !Object.hasOwn(after, key)
        ? "remove"
        : !Object.hasOwn(before, key)
          ? "add"
          : "change";
      // Only reviewed compatible additions, changes or removals pass without review.
      const compatible =
        kind === "add"
          ? compatibleAddition(table, key, base, next, verifiedSql)
          : kind === "remove"
            ? compatibleRemoval(table, key, base, next)
            : compatibleChange(table, key, base, next);
      changes.push({
        table,
        key,
        kind,
        review: !compatible,
      });
    }
  }
  return changes;
}

function compatibleAddition(
  table: Table,
  key: string,
  base: HostedContract,
  next: HostedContract,
  verifiedSql: ReadonlySet<string>,
): boolean {
  switch (table) {
    case "rateLimits": {
      const rate = next.rateLimits[key];
      // Shared install buckets need a T19 isolation proof. Optional,
      // unbound GitHub limiters need a hosted binding decision too.
      return (
        pacingFor(key, rate).paced &&
        rate.scope !== "install" &&
        rate.scope !== "install-github-installation" &&
        next.bindings[rate.binding]?.type === "ratelimit" &&
        (!rate.fallback || next.bindings[rate.fallback]?.type === "ratelimit")
      );
    }
    case "migrations":
      if (reviewedNonAdditiveMigrations.has(key))
        return next.migrations[key] === "non-additive" && verifiedSql.has(key);
      // SQL and oa:verify still have to pass the ordinary full pin checks.
      return (
        additive(next.migrations[key]) ||
        (next.migrations[key] === "unmarked" &&
          reviewedAdditiveMigrations.has(key))
      );
    case "runtimeFlags":
      return (
        next.runtimeFlags?.[key].defaultEnabled === false ||
        (base.runtimeFlags === undefined && INITIAL_GA_RUNTIME_FLAGS.has(key))
      );
    case "provenInvariants":
      return true;
    case "bindings": {
      const reviewed = REVIEWED_BINDING_ADDITIONS.get(key);
      if (reviewed) return isDeepStrictEqual(next.bindings[key], reviewed);
      const binding = next.bindings[key];
      if (binding.type !== "durable_object_namespace") return false;
      // Reject hosted-only, reserved, hook-like, and production-forbidden names
      // so a clean verdict can never admit an unusable production upload.
      if (isReservedHostedBindingName(key)) return false;
      const target = binding.className;
      // Gate DO binding additions on verified shared/redline Worker coverage
      // (staging/prod + redline Wrangler configs, tracked exports, erase
      // registry, and public multitenant adapter). Fresh unbound classes stay
      // compatible under `durableObjects`; unmatched binding pairs stay
      // review-required until shared/redline support lands in cloud.
      if (VERIFIED_SHARED_DO_BINDINGS.get(key) !== target) return false;
      if (!Object.hasOwn(next.durableObjects, target)) return false;
      if (!isMonotonicDurableObjects(base, next)) return false;
      // Refuse duplicate/alias bindings to a DO class that is already bound in
      // base or bound more than once in next.
      if (
        Object.values(base.bindings).some(
          (b) =>
            b.type === "durable_object_namespace" && b.className === target,
        )
      )
        return false;
      if (
        Object.values(next.bindings).filter(
          (b) =>
            b.type === "durable_object_namespace" && b.className === target,
        ).length !== 1
      )
        return false;
      // Phase 2D: WfpProvisioner executes automated two-step DO uploads by
      // default, so binding either a newly added DO class in the same release
      // (fresh monotonic tag) or an unchanged previously unbound DO class from
      // base is safe once shared/redline coverage is verified.
      return Object.hasOwn(base.durableObjects, target)
        ? isDeepStrictEqual(
            base.durableObjects[target],
            next.durableObjects[target],
          )
        : isFreshMonotonicDoTag(base, next.durableObjects[target].tag);
    }
    case "durableObjects":
      // Phase 2D: adding new DO classes (unbound or bound in the same release)
      // is safe when monotonic and non-destructive: existing classes stay
      // intact and the new tag is fresh and strictly greater than prior tags.
      return compatibleDurableObjectAddition(key, base, next);
    case "routes": {
      const reviewedRoute = REVIEWED_ROUTE_ADDITIONS.get(key);
      if (reviewedRoute) {
        const requiredDisabledFlags = [
          ...(reviewedRoute.runtimeFlags ?? []),
          ...(REVIEWED_ROUTE_REQUIRED_DISABLED_FLAGS.get(key) ?? []),
        ];
        return (
          isDeepStrictEqual(next.routes[key], reviewedRoute) &&
          requiredDisabledFlags.every(
            (flag) => next.runtimeFlags?.[flag]?.defaultEnabled === false,
          )
        );
      }
      const space = key.indexOf(" ");
      if (
        space !== -1 &&
        RESERVED_REVIEWED_ROUTE_PATHS.has(key.slice(space + 1))
      ) {
        return false;
      }
      return compatibleRule(table, key, base, next);
    }
    case "tools":
    case "contentRoutes":
      return compatibleRule(table, key, base, next);
    default:
      // Includes hook refusal and upgrade policy changes.
      return false;
  }
}

function isReviewedBusSendOnlyRemoval(
  base: HostedContract,
  next: HostedContract,
): boolean {
  if (
    !isDeepStrictEqual(
      base.runtimeFlags?.[BUS_SEND_ONLY_FLAG_KEY],
      BUS_SEND_ONLY_FLAG_META,
    ) ||
    Object.hasOwn(next.runtimeFlags ?? {}, BUS_SEND_ONLY_FLAG_KEY)
  ) {
    return false;
  }
  for (const [route, rule] of BUS_SEND_ONLY_ROUTES) {
    if (
      !isDeepStrictEqual(base.routes[route], rule) ||
      Object.hasOwn(next.routes, route)
    ) {
      return false;
    }
  }
  if (
    !isDeepStrictEqual(
      base.rateLimits[BUS_SEND_RATE_LIMIT_KEY],
      BUS_SEND_RATE_LIMIT_BEFORE,
    ) ||
    Object.hasOwn(next.rateLimits, BUS_SEND_RATE_LIMIT_KEY)
  ) {
    return false;
  }
  return (
    isDeepStrictEqual(
      base.rateLimits[BUS_WRITE_RATE_LIMIT_KEY],
      BUS_WRITE_RATE_LIMIT_BEFORE,
    ) &&
    isDeepStrictEqual(
      next.rateLimits[BUS_WRITE_RATE_LIMIT_KEY],
      BUS_WRITE_RATE_LIMIT_AFTER,
    )
  );
}

function compatibleRemoval(
  table: Table,
  key: string,
  base: HostedContract,
  next: HostedContract,
): boolean {
  if (table === "runtimeFlags") {
    const retired = REVIEWED_RETIRED_RUNTIME_FLAGS.get(key);
    if (retired !== undefined) {
      return isDeepStrictEqual(base.runtimeFlags?.[key], retired);
    }
    const removed = REVIEWED_REMOVED_RUNTIME_FLAGS.get(key);
    if (removed !== undefined) {
      return isDeepStrictEqual(base.runtimeFlags?.[key], removed);
    }
    return (
      key === BUS_SEND_ONLY_FLAG_KEY && isReviewedBusSendOnlyRemoval(base, next)
    );
  }
  if (table === "routes") {
    const removedRoute = REVIEWED_REMOVED_ROUTES.get(key);
    if (removedRoute !== undefined) {
      return isDeepStrictEqual(base.routes[key], removedRoute);
    }
    return (
      BUS_SEND_ONLY_ROUTES.has(key) && isReviewedBusSendOnlyRemoval(base, next)
    );
  }
  if (table === "rateLimits") {
    return (
      key === BUS_SEND_RATE_LIMIT_KEY &&
      isReviewedBusSendOnlyRemoval(base, next)
    );
  }
  return false;
}

function onlyStripsReviewedRetiredFlags(
  before: Rule,
  after: Rule,
  base: HostedContract,
  next: HostedContract,
): boolean {
  if (!before.runtimeFlags || before.runtimeFlags.length === 0) return false;
  const remaining = before.runtimeFlags.filter((flag) => {
    const retired = REVIEWED_RETIRED_RUNTIME_FLAGS.get(flag);
    return !(
      retired !== undefined &&
      isDeepStrictEqual(base.runtimeFlags?.[flag], retired) &&
      !Object.hasOwn(next.runtimeFlags ?? {}, flag)
    );
  });
  if (remaining.length >= before.runtimeFlags.length) return false;
  const expected = structuredClone(before);
  if (remaining.length === 0) delete expected.runtimeFlags;
  else expected.runtimeFlags = remaining;
  return isDeepStrictEqual(after, expected);
}

function compatibleChange(
  table: Table,
  key: string,
  base: HostedContract,
  next: HostedContract,
): boolean {
  if (table === "migrations") {
    return (
      base.migrations[key] === "unmarked" && additive(next.migrations[key])
    );
  }
  if (table === "routes") {
    if (
      key === SYSTEM_ASK_CHALLENGE_ROUTE &&
      isDeepStrictEqual(base.routes[key], SYSTEM_ASK_CHALLENGE_BEFORE) &&
      isDeepStrictEqual(next.routes[key], SYSTEM_ASK_CHALLENGE_AFTER) &&
      next.runtimeFlags?.["asks.system"]?.defaultEnabled === false
    ) {
      return true;
    }
    return onlyStripsReviewedRetiredFlags(
      base.routes[key],
      next.routes[key],
      base,
      next,
    );
  }
  if (table === "rateLimits") {
    return (
      key === BUS_WRITE_RATE_LIMIT_KEY &&
      isReviewedBusSendOnlyRemoval(base, next)
    );
  }
  if (table === "tools") {
    return onlyStripsReviewedRetiredFlags(
      base.tools[key],
      next.tools[key],
      base,
      next,
    );
  }
  return false;
}

type Rule = HostedContract["routes"][string];

function hasException(rule: Rule) {
  // admins_only reveals a resource with a 403 instead of hiding it with a 404.
  if (rule.auth === "org") return rule.refuse !== undefined;
  return (
    rule.auth === "artifact" &&
    (rule.allowDeleted !== undefined ||
      rule.planSharing !== undefined ||
      rule.anon401 !== undefined ||
      rule.guestAction !== undefined ||
      rule.firstThumbnail !== undefined)
  );
}

// Compare against a single rule of the same scope. Combining restrictions
// from different rules could admit a gate weaker than every precedent.
function dominates(
  rule: Rule,
  existing: Rule,
  hasDisabledFlag: boolean,
): boolean {
  if (hasException(existing)) return false;
  if (existing.interactive && !rule.interactive) return false;
  if (existing.team && !rule.team) return false;
  if (rule.readOnlyToken && !existing.readOnlyToken) return false;
  if (existing.auth === "org" && rule.auth === "org") {
    if (existing.offWhen && existing.offWhen !== rule.offWhen) return false;
  }
  if (
    existing.auth === "artifact" &&
    rule.auth === "artifact" &&
    existing.signedIn &&
    !rule.signedIn
  )
    return false;
  return (
    hasDisabledFlag ||
    (existing.runtimeFlags ?? []).every((flag) =>
      rule.runtimeFlags?.includes(flag),
    )
  );
}

function compatibleRule(
  table: "routes" | "contentRoutes" | "tools",
  key: string,
  base: HostedContract,
  next: HostedContract,
): boolean {
  const rule = next[table][key];
  if (rule.auth !== "user" && rule.auth !== "org" && rule.auth !== "artifact")
    return false;
  if (hasException(rule)) return false;

  const matches = Object.values(base[table]).filter((existing) => {
    if (rule.auth === "org" || rule.auth === "artifact")
      return existing.auth === rule.auth && existing.action === rule.action;
    return existing.auth === "user";
  });
  if (
    rule.readOnlyToken &&
    (table === "tools" || !(key.startsWith("GET ") || key.startsWith("HEAD ")))
  )
    return false;

  // A disabled default can replace flag gates only. Runtime overrides may enable it.
  const hasDisabledFlag =
    rule.runtimeFlags?.some(
      (flag) => next.runtimeFlags?.[flag]?.defaultEnabled === false,
    ) ?? false;
  return matches.some((existing) => dominates(rule, existing, hasDisabledFlag));
}
