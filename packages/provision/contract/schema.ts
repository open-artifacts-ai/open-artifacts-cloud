// Schema for a trusted reader of contracts/hosted.v1.json. A review of a
// candidate SHA must use the reader's own version of this schema and fetch
// only the JSON. Never load a candidate's implementation or dependencies.
import { z } from "zod";

// Frozen from open-artifacts@464703b152 with the matching v1 export.
// This module also runs standalone on cloud main, before the next public pin.
const RATE_SCOPES = [
  "ip",
  "user",
  "machine",
  "device-code",
  "client",
  "artifact",
  "install",
  "install-ip",
  "install-github-installation",
] as const;
const RATE_BINDINGS = [
  "RL_ANON",
  "RL_ANON_WRITES",
  "RL_AUTH",
  "RL_DIRECTORY",
  "RL_HOOKS",
  "RL_GITHUB_READ",
  "RL_GITHUB_WEBHOOK",
] as const;
const RATE_CONDITIONS = ["anonymous", "step=code", "step=decide"] as const;

export const HOSTED_CONTRACT_MAX_BYTES = 256 * 1024;
const name = z
  .string()
  .max(128)
  .regex(/^[A-Za-z][A-Za-z0-9_.-]*$/);
const route = z
  .string()
  .max(512)
  .regex(
    /^(?:ALL|GET|HEAD|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_.:/@*{}[\]^+-]*$/,
  );
const bindingName = z
  .string()
  .max(128)
  .regex(/^[A-Z_][A-Z0-9_]*$/);
const className = z
  .string()
  .max(128)
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/);
const version = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/);
const unique = (values: string[]) => new Set(values).size === values.length;

const rateLimit = z.strictObject({
  prefix: z
    .string()
    .max(100)
    .regex(/^(?:[a-z0-9-]+(?::[a-z0-9-]+)*|\$\{installKey\}):$/),
  scope: z.enum(RATE_SCOPES),
  // Only literal segments, whole :params and a final /* have pacing
  // semantics. Never turn a proposed route into a regular expression.
  routes: z
    .array(
      route.refine((value) => {
        const parts = value.split("/").slice(1);
        return parts.every(
          (part, i) =>
            /^[a-zA-Z0-9._@-]+$/.test(part) ||
            /^:[a-zA-Z][a-zA-Z0-9_]*$/.test(part) ||
            (part === "*" && i === parts.length - 1),
        );
      }),
    )
    .nonempty()
    .refine(unique),
  binding: z.enum(RATE_BINDINGS),
  fallback: z.enum(RATE_BINDINGS).optional(),
  when: z.enum(RATE_CONDITIONS).optional(),
});

const runtimeFlag = z.strictObject({
  defaultEnabled: z.boolean(),
  tier: z.enum(["internal", "beta", "ga"]),
});
const invariantId = z
  .string()
  .max(128)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);

const yes = z.literal(true).optional();
const common = {
  interactive: yes,
  readOnlyToken: yes,
  team: yes,
  runtimeFlags: z.array(name).nonempty().refine(unique).optional(),
};
const policy = z.discriminatedUnion("auth", [
  z.strictObject({
    ...common,
    auth: z.enum(["public", "signed", "user", "oauth-provider"]),
  }),
  z.strictObject({
    ...common,
    auth: z.literal("org"),
    action: name,
    offWhen: name.optional(),
    refuse: z.literal("admins_only").optional(),
  }),
  z.strictObject({
    ...common,
    auth: z.literal("artifact"),
    action: name,
    guestAction: name.optional(),
    signedIn: yes,
    allowDeleted: yes,
    anon401: yes,
    firstThumbnail: yes,
    planSharing: yes,
  }),
]);

// Only binding names, kinds, and the class targeted by a DO binding.
// In particular, vars, namespace IDs, secret values and SQL never cross.
const binding = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.enum([
      "ai",
      "assets",
      "browser",
      "d1",
      "kv_namespace",
      "r2_bucket",
      "ratelimit",
      "send_email",
      "vectorize",
      "plain_text",
      "json",
      "service",
    ]),
  }),
  z.strictObject({ type: z.literal("durable_object_namespace"), className }),
]);
const introduction = z.strictObject({
  tag: name,
  storage: z.enum(["sqlite", "kv"]),
});

export const HostedContractSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    rateLimits: z.record(name, rateLimit),
    routes: z.record(route, policy),
    contentRoutes: z.record(route, policy),
    tools: z.record(name, policy),
    hookRefusals: z
      .array(
        z
          .string()
          .max(64)
          .regex(/^[a-z][a-z0-9_]*$/),
      )
      .nonempty()
      .refine(unique),
    bindings: z.record(bindingName, binding),
    durableObjects: z.record(className, introduction),
    upgrade: z.strictObject({ minimumFrom: version }),
    migrations: z.record(
      z
        .string()
        .max(160)
        .regex(/^\d{4}_[a-z0-9_]+\.sql$/),
      z.enum([
        "unmarked",
        "additive-verified",
        "additive-reviewed",
        "non-additive",
      ]),
    ),
    runtimeFlags: z.record(name, runtimeFlag).optional(),
    provenInvariants: z.array(invariantId).nonempty().refine(unique).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.runtimeFlags) {
      for (const table of ["routes", "contentRoutes", "tools"] as const) {
        for (const [key, rule] of Object.entries(data[table])) {
          for (const flag of rule.runtimeFlags ?? []) {
            if (!Object.hasOwn(data.runtimeFlags, flag))
              ctx.addIssue({
                code: "custom",
                path: [table, key, "runtimeFlags"],
                message: `Unknown runtime flag ${flag}`,
              });
          }
        }
      }
    }
    const prefixes = new Set<string>();
    for (const [id, row] of Object.entries(data.rateLimits)) {
      if (prefixes.has(row.prefix))
        ctx.addIssue({
          code: "custom",
          path: ["rateLimits", id],
          message: "Duplicate prefix",
        });
      prefixes.add(row.prefix);
      if (
        (row.prefix === "${installKey}:" && row.scope !== "install-ip") ||
        (row.when === "anonymous" && row.scope !== "ip") ||
        (row.when?.startsWith("step=") &&
          (row.routes.length !== 1 || row.routes[0] !== "POST /bus/approve")) ||
        row.binding === row.fallback
      )
        ctx.addIssue({
          code: "custom",
          path: ["rateLimits", id],
          message: "Unsupported rate classification",
        });
      for (const key of row.routes) {
        if (!Object.hasOwn(data.routes, key))
          ctx.addIssue({
            code: "custom",
            path: ["rateLimits", id],
            message: `Missing route ${key}`,
          });
      }
    }
    for (const [id, row] of Object.entries(data.bindings)) {
      if (
        row.type === "durable_object_namespace" &&
        !Object.hasOwn(data.durableObjects, row.className)
      )
        ctx.addIssue({
          code: "custom",
          path: ["bindings", id],
          message: `Missing introduction for ${row.className}`,
        });
    }
  });
export type HostedContract = z.infer<typeof HostedContractSchema>;
export type RateLimit = HostedContract["rateLimits"][string];

export function parseHostedContract(json: string): HostedContract {
  if (Buffer.byteLength(json) > HOSTED_CONTRACT_MAX_BYTES)
    throw new Error("hosted.v1.json exceeds the size limit");
  const data = HostedContractSchema.parse(
    JSON.parse(json, (key, value) => {
      if (key === "__proto__" || key === "constructor" || key === "prototype")
        throw new Error("Invalid contract key");
      return value;
    }),
  );
  // v1's arrays are sets. Maps are compared by entry, never by serialization.
  data.hookRefusals.sort();
  data.provenInvariants?.sort();
  for (const row of Object.values(data.rateLimits)) row.routes.sort();
  for (const table of [data.routes, data.tools, data.contentRoutes])
    for (const row of Object.values(table)) row.runtimeFlags?.sort();
  return data;
}
