// A bounded, versioned verdict on one public commit's hosted contract. It is
// bound to the exact public commit, contract blob, cloud policy and pin it
// was computed from. Any other combination is stale, never a pass.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { type Change, compareContracts, tables } from "./policy.ts";
import { ROOT } from "./read.ts";
import type { HostedContract } from "./schema.ts";

export const VERDICT_MAX_BYTES = 8 * 1024;
export const VERDICT_MAX_REASONS = 20;
const KEY_MAX = 128;

// Every file that can change a verdict. The digest covers the bytes that ran,
// so an unrelated cloud commit does not expire a verdict and a policy edit does.
export const POLICY_FILES = [
  "packages/provision/contract/hosted.v1.json",
  "packages/provision/contract/package-lock.json",
  "packages/provision/contract/policy.ts",
  "packages/provision/contract/read.ts",
  "packages/provision/contract/schema.ts",
  "packages/provision/contract/verdict.ts",
  "scripts/ci/check-hosted-contract.ts",
] as const;

export function policyRevision(root = ROOT): string {
  const hash = createHash("sha256");
  for (const file of POLICY_FILES) {
    const bytes = readFileSync(join(root, file));
    hash.update(`${file}\0${bytes.length}\0`).update(bytes);
  }
  return `sha256:${hash.digest("hex")}`;
}

const gitSha = z.string().regex(/^[a-f0-9]{40}$/);
const count = z.number().int().nonnegative();
const pinnedVersion = z.strictObject({
  tag: z.string().regex(/^v\d{1,6}\.\d{1,6}\.\d{1,6}$/),
  sha: gitSha,
});
export type PinnedVersion = z.infer<typeof pinnedVersion>;

export function parsePinnedVersion(text: string): PinnedVersion {
  const lines = text.split(/\r?\n/);
  const only = (name: string) => {
    const found = lines.filter((line) => line.startsWith(name));
    if (found.length !== 1) throw new Error("Invalid PUBLIC_PIN");
    return found[0].slice(name.length);
  };
  return pinnedVersion.parse({ tag: only("tag="), sha: only("sha=") });
}

const failure = z.enum([
  "baseline_unreadable",
  "contract_unreadable",
  "contract_invalid",
]);
export type Failure = z.infer<typeof failure>;

const reason = z.discriminatedUnion("code", [
  z.strictObject({
    code: z.enum(["change_needs_review", "change_needs_full_pin"]),
    table: z.enum(tables),
    kind: z.enum(["add", "remove", "change"]),
    key: z
      .string()
      .min(1)
      .max(KEY_MAX)
      .regex(/^(?!.*::)[A-Za-z0-9._:/ -]+$/),
  }),
  z.strictObject({
    code: z.enum(["sql_tree_changed", ...failure.options]),
  }),
]);
type Reason = z.infer<typeof reason>;

const ContractVerdictSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    publicCommitSha: gitSha,
    // Null only when an error left no verified blob to name.
    contractBlobSha: gitSha.nullable(),
    cloudPolicyRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    pinnedVersion,
    verdict: z.enum(["pass", "review_required", "error"]),
    needsFullPinEvidence: z.boolean(),
    changeCount: count,
    reviewCount: count,
    reasons: z.array(reason).max(VERDICT_MAX_REASONS),
    omittedReasons: count,
  })
  .refine((v) => {
    const has = (...codes: Reason["code"][]) =>
      v.reasons.some((r) => codes.includes(r.code));
    const failed = has(...failure.options);
    if (v.verdict === "error")
      return (
        failed &&
        v.reasons.length === 1 &&
        v.needsFullPinEvidence &&
        v.changeCount + v.reviewCount + v.omittedReasons === 0
      );
    const evidence = has("sql_tree_changed", "change_needs_full_pin");
    return (
      !failed &&
      v.contractBlobSha !== null &&
      v.reviewCount <= v.changeCount &&
      (v.verdict === "review_required") === v.reviewCount > 0 &&
      has("change_needs_review") === v.reviewCount > 0 &&
      (!evidence || v.needsFullPinEvidence) &&
      // Only review reasons can push the evidence reasons past the limit.
      (evidence || !v.needsFullPinEvidence || v.omittedReasons > 0)
    );
  }, "Inconsistent verdict");
export type ContractVerdict = z.infer<typeof ContractVerdictSchema>;
export type VerdictSubject = Pick<
  ContractVerdict,
  "publicCommitSha" | "cloudPolicyRevision" | "pinnedVersion"
> & { contractBlobSha: string };

// Identifiers only. No workflow commands or Markdown from a PR.
export const safeKey = (key: string) =>
  key
    .replace(/[^A-Za-z0-9._:/ -]/g, "_")
    .replaceAll("::", "__")
    .slice(0, KEY_MAX);

// The export carries a migration's class, never its SQL, and says nothing
// about data behind a dropped class or a lower upgrade floor.
const needsFullPin = ({ table, kind }: Change) =>
  table === "migrations" ||
  table === "upgrade" ||
  (table === "durableObjects" && kind !== "add");

export function evaluateVerdict(
  subject: VerdictSubject,
  base: HostedContract,
  next: HostedContract,
  sqlTreeChanged: boolean,
): ContractVerdict {
  const changes = compareContracts(base, next);
  const review = changes.filter((change) => change.review);
  const evidence = changes.filter(needsFullPin);
  const describe =
    (code: "change_needs_review" | "change_needs_full_pin") =>
    ({ table, kind, key }: Change): Reason => ({
      code,
      table,
      kind,
      key: safeKey(key),
    });
  const reasons: Reason[] = [
    ...(sqlTreeChanged ? [{ code: "sql_tree_changed" as const }] : []),
    ...review.map(describe("change_needs_review")),
    ...evidence.map(describe("change_needs_full_pin")),
  ];
  return ContractVerdictSchema.parse({
    schemaVersion: 1,
    ...subject,
    verdict: review.length ? "review_required" : "pass",
    needsFullPinEvidence: sqlTreeChanged || evidence.length > 0,
    changeCount: changes.length,
    reviewCount: review.length,
    reasons: reasons.slice(0, VERDICT_MAX_REASONS),
    omittedReasons: Math.max(0, reasons.length - VERDICT_MAX_REASONS),
  });
}

// Takes a code, not the caught error, which can hold PR input or API output.
export function errorVerdict(
  subject: Omit<VerdictSubject, "contractBlobSha">,
  code: Failure,
  contractBlobSha: string | null = null,
): ContractVerdict {
  return ContractVerdictSchema.parse({
    schemaVersion: 1,
    ...subject,
    contractBlobSha,
    verdict: "error",
    needsFullPinEvidence: true,
    changeCount: 0,
    reviewCount: 0,
    reasons: [{ code }],
    omittedReasons: 0,
  });
}

// Schema order, so equal verdicts are equal bytes.
export function serializeVerdict(verdict: ContractVerdict): string {
  const json = JSON.stringify(ContractVerdictSchema.parse(verdict));
  if (Buffer.byteLength(json) > VERDICT_MAX_BYTES)
    throw new Error("Oversized contract verdict");
  return json;
}

export function parseVerdict(json: string): ContractVerdict {
  if (Buffer.byteLength(json) > VERDICT_MAX_BYTES)
    throw new Error("Oversized contract verdict");
  const verdict = ContractVerdictSchema.parse(JSON.parse(json));
  // Rejects duplicate keys and anything else the serializer cannot write.
  if (serializeVerdict(verdict) !== json.trim())
    throw new Error("Expected a canonical contract verdict");
  return verdict;
}

export type Resolution = {
  status:
    | "clear"
    | "needs_full_pin_evidence"
    | "review_required"
    | "error"
    | "stale"
    | "malformed"
    | "missing";
  // The bound fields that no longer match. Empty unless stale.
  stale: (keyof VerdictSubject)[];
};

// Only "clear" means the contract alone settles the change. The caller must
// derive `expected` itself, never from the verdict it is checking.
export function resolveVerdict(
  json: string | null | undefined,
  expected: VerdictSubject,
): Resolution {
  if (!json?.trim()) return { status: "missing", stale: [] };
  let found: ContractVerdict;
  try {
    found = parseVerdict(json);
  } catch {
    return { status: "malformed", stale: [] };
  }
  const bound = [
    "publicCommitSha",
    "contractBlobSha",
    "cloudPolicyRevision",
    "pinnedVersion",
  ] as const;
  const stale = bound.filter(
    (field) =>
      // The schema allows a null blob only on an error, which never clears.
      !(field === "contractBlobSha" && found.contractBlobSha === null) &&
      !isDeepStrictEqual(found[field], expected[field]),
  );
  if (stale.length) return { status: "stale", stale };
  if (found.verdict !== "pass") return { status: found.verdict, stale };
  return {
    status: found.needsFullPinEvidence ? "needs_full_pin_evidence" : "clear",
    stale,
  };
}
