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

// #1021. This rebuild preserves existing accounts, widens the pack CHECK
// and changes defaults for new rows. Keep fleet restore-point and staging
// requirements. Only full release CI can verify the exact SQL and header.
export const reviewedNonAdditiveMigrations: ReadonlyMap<string, string> =
  new Map([
    [
      "0125_offer_v2_ai_credit_packs.sql",
      "d86fe5c5908d6c8bc688a1d925b03e18f844cf4bdbce90dd54b0ca3b2a47d376",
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

const tables = [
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
      // Only a newly proven or reviewed additive classification can
      // automatically change an existing entry. Removals always need review.
      const compatible =
        kind === "add"
          ? compatibleAddition(table, key, base, next, verifiedSql)
          : kind === "change" &&
            table === "migrations" &&
            base.migrations[key] === "unmarked" &&
            additive(next.migrations[key]);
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
      // #996 wired the cloud Workers. Public #5369 introduced v7 unbound,
      // then #5389 activated exactly this namespace in a later release.
      const step = { tag: "v7", storage: "sqlite" };
      return (
        key === "ASSISTANT_AGENT" &&
        isDeepStrictEqual(next.bindings[key], {
          type: "durable_object_namespace",
          className: "AssistantAgent",
        }) &&
        isDeepStrictEqual(base.durableObjects.AssistantAgent, step) &&
        isDeepStrictEqual(next.durableObjects.AssistantAgent, step) &&
        !Object.values(base.bindings).some(
          (b) =>
            b.type === "durable_object_namespace" &&
            b.className === "AssistantAgent",
        )
      );
    }
    case "durableObjects":
      // Installs that already applied a tag never run that step again.
      // A new step may introduce multiple classes, all still unbound.
      return (
        !Object.values(base.durableObjects).some(
          (step) => step.tag === next.durableObjects[key].tag,
        ) &&
        !Object.values(next.bindings).some(
          (b) => b.type === "durable_object_namespace" && b.className === key,
        )
      );
    case "routes":
    case "tools":
    case "contentRoutes":
      return compatibleRule(table, key, base, next);
    default:
      // Includes hook refusal and upgrade policy changes.
      return false;
  }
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
