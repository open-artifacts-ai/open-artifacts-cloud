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

const connectorRule = {
  auth: "org",
  action: "mcp.connect",
  interactive: true,
  runtimeFlags: ["ai.connectors"],
} satisfies HostedContract["routes"][string];

const REVIEWED_ROUTES: ReadonlyMap<string, HostedContract["routes"][string]> =
  new Map<string, HostedContract["routes"][string]>([
    // Public #5313 (v0.550.0): personal MCP connectors.
    ["DELETE /api/v1/ai/connectors/:id", connectorRule],
    ["GET /api/v1/ai/connectors", connectorRule],
    ["GET /api/v1/ai/connectors/oauth/callback", connectorRule],
    ["PATCH /api/v1/ai/connectors/:id", connectorRule],
    ["POST /api/v1/ai/connectors", connectorRule],
    ["POST /api/v1/ai/connectors/:id/refresh", connectorRule],
    ["POST /api/v1/ai/connectors/oauth/start", connectorRule],
    ["POST /api/v1/ai/connectors/test", connectorRule],
    ["PUT /api/v1/ai/connectors/:id/assistants/:assistantKey", connectorRule],
    // Public #5261 (v0.551.0): live presentations.
    [
      "POST /api/v1/artifacts/:id/presentation",
      {
        auth: "artifact",
        action: "view",
        signedIn: true,
        runtimeFlags: ["slides.live_present"],
      },
    ],
    // Public #5211 / #5212 (v0.544.0): hosted AI and billing.
    [
      "GET /api/v1/billing/ai-credits",
      {
        auth: "org",
        action: "billing.manage",
        interactive: true,
        runtimeFlags: ["agents.hosted_ai"],
      },
    ],
    [
      "POST /api/v1/billing/ai-credits/checkout",
      {
        auth: "org",
        action: "billing.manage",
        interactive: true,
        runtimeFlags: ["agents.hosted_ai"],
      },
    ],
    [
      "POST /api/v1/billing/ai-credits/sync",
      {
        auth: "org",
        action: "billing.manage",
        interactive: true,
        runtimeFlags: ["agents.hosted_ai"],
      },
    ],
    [
      "PATCH /api/v1/billing/ai-credits/auto-reload",
      {
        auth: "org",
        action: "billing.manage",
        interactive: true,
        runtimeFlags: ["agents.hosted_ai"],
      },
    ],
    [
      "POST /api/v1/ai/draft",
      {
        auth: "org",
        action: "artifact.create",
        runtimeFlags: ["agents.hosted_ai"],
      },
    ],
    [
      "POST /api/v1/artifacts/:id/ai/ask",
      {
        auth: "artifact",
        action: "comments.write",
        signedIn: true,
        runtimeFlags: ["agents.hosted_ai"],
      },
    ],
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

type Table = Exclude<keyof HostedContract, "schemaVersion">;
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
): Change[] {
  const changes: Change[] = [];
  for (const table of Object.keys(base) as (keyof HostedContract)[]) {
    if (table === "schemaVersion") continue;
    const entries = (data: HostedContract): Record<string, unknown> =>
      table === "hookRefusals"
        ? Object.fromEntries(data.hookRefusals.map((code) => [code, true]))
        : data[table];
    const before = entries(base);
    const after = entries(next);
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
      changes.push({
        table,
        key,
        kind,
        review: kind !== "add" || !compatibleAddition(table, key, base, next),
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
      // SQL and oa:verify still have to pass the ordinary full pin checks.
      return (
        next.migrations[key] !== "unmarked" ||
        reviewedAdditiveMigrations.has(key)
      );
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
    case "contentRoutes": {
      const rule = next[table][key];
      // Public #5073. Check this before gate reuse so dropping both the
      // interactive session and the flag cannot pass as an ordinary view.
      if (
        table === "routes" &&
        key === "GET /api/v1/artifacts/:id/agent-profile"
      )
        return isDeepStrictEqual(rule, {
          auth: "artifact",
          action: "view",
          interactive: true,
          runtimeFlags: ["artifacts.viewer_presence"],
        } satisfies HostedContract["routes"][string]);
      // Public #5139. Check this before gate reuse so dropping the interactive
      // session or the flag cannot pass as an ordinary mcp.connect read.
      if (table === "routes" && key === "GET /api/v1/bus/agent-profile")
        return isDeepStrictEqual(rule, {
          auth: "org",
          action: "mcp.connect",
          interactive: true,
          runtimeFlags: ["agents.consolidated_view"],
        } satisfies HostedContract["routes"][string]);
      // Check exact gates before reuse so dropping a flag or session
      // requirement cannot pass as an ordinary scoped route.
      if (table === "routes") {
        const reviewed = REVIEWED_ROUTES.get(key);
        if (reviewed) return isDeepStrictEqual(rule, reviewed);
      }
      // Reusing a known scoped gate needs no duplicate cloud entry. A new
      // permission, security exemption or deny-only disposition needs review.
      return (
        !rule.interactive &&
        !rule.readOnlyToken &&
        (rule.auth === "user" ||
          rule.auth === "org" ||
          rule.auth === "artifact") &&
        Object.values(base[table]).some((existing) =>
          isDeepStrictEqual(existing, rule),
        )
      );
    }
    default:
      // Includes all binding, hook refusal and upgrade policy changes.
      return false;
  }
}
