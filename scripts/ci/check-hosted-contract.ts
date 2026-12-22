// Cloud main owns this reader and its locked Zod. A public PR contributes
// exactly one non-executable Git blob. No checkout, imports, PR patches,
// candidate URLs, shell commands, generated code or changes to the pin.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  compareContracts,
  isReservedHostedBindingName,
  reviewedAdditiveMigrations,
  reviewedNonAdditiveMigrations,
  VERIFIED_SHARED_DO_BINDINGS,
} from "../../packages/provision/contract/policy.ts";
import {
  bootstrap,
  CONTRACT_PATH,
  LEGACY_SHA,
  readPin,
} from "../../packages/provision/contract/read.ts";
import {
  type HostedContract,
  HOSTED_CONTRACT_MAX_BYTES as LIMIT,
  parseHostedContract,
} from "../../packages/provision/contract/schema.ts";
import {
  type ContractVerdict,
  errorVerdict,
  evaluateVerdict,
  parsePinnedVersion,
  policyRevision,
  safeKey,
  serializeVerdict,
} from "../../packages/provision/contract/verdict.ts";

const PUBLIC = "open-artifacts-ai/open-artifacts";
const API = "https://api.github.com";
const MIGRATIONS_PATH = "apps/server/migrations";
const SHA = /^[a-f0-9]{40}$/;
const exactSha = (value: unknown): value is string =>
  typeof value === "string" && SHA.test(value);
const repository =
  'repository(owner:"open-artifacts-ai", name:"open-artifacts")';
const pageInfo = "pageInfo { hasNextPage endCursor }";
type Fetch = typeof fetch;

// Enforce the limit on decoded bytes even if Content-Length is absent
// or misleading (including chunked and compressed responses).
async function bounded(response: Response, max: number): Promise<Buffer> {
  const size = Number(response.headers.get("content-length"));
  if (
    response.status !== 200 ||
    !response.body ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > max
  ) {
    await response.body?.cancel();
    throw new Error("Missing or oversized GitHub response");
  }
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(max);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      if (length + value.byteLength > max)
        throw new Error("Oversized GitHub response");
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    await reader.cancel();
  }
}

function request(accept: string): RequestInit {
  return {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: {
      Accept: accept,
      "Content-Type": "application/json",
      "User-Agent": "hosted-contract-reader",
      ...(process.env.GH_TOKEN
        ? { Authorization: `Bearer ${process.env.GH_TOKEN}` }
        : {}),
    },
  };
}

async function graphql<T>(
  fetcher: Fetch,
  query: string,
  variables: Record<string, unknown>,
  max = 4096,
): Promise<T> {
  const response = await fetcher(`${API}/graphql`, {
    ...request("application/json"),
    method: "POST",
    body: JSON.stringify({ query, variables }),
  });
  const result = JSON.parse((await bounded(response, max)).toString("utf8"));
  if (result.errors || !result.data?.repository)
    throw new Error("GitHub metadata unavailable");
  return result.data.repository;
}

type FileEntry = {
  path: string;
  mode: number;
  type: string;
  size: number;
  oid: string;
};

// The Contents API can follow symlinks. Commit.file returns the Git tree
// entry's mode (decimal 33188 for 100644) before any file body is fetched.
async function treeEntry(
  sha: string,
  path: typeof CONTRACT_PATH | typeof MIGRATIONS_PATH,
  fetcher: Fetch,
): Promise<FileEntry> {
  if (!exactSha(sha)) throw new Error("Expected an exact public SHA");
  const { object } = await graphql<{
    object: { oid: string; file: FileEntry };
  }>(
    fetcher,
    `query Entry($sha: GitObjectID!) {
      ${repository} {
        object(oid:$sha) { ... on Commit {
          oid file(path:"${path}") { path mode type size oid }
        } }
      }
    }`,
    { sha },
  );
  const file = object?.file;
  if (object?.oid !== sha || file?.path !== path || !exactSha(file.oid))
    throw new Error("Missing or unsafe contract tree entry");
  return file;
}

async function contractBlob(
  sha: string,
  fetcher: Fetch,
): Promise<{ oid: string; bytes: Buffer }> {
  const file = await treeEntry(sha, CONTRACT_PATH, fetcher);
  if (
    file.type !== "blob" ||
    file.mode !== 0o100644 ||
    !Number.isSafeInteger(file.size) ||
    file.size < 1 ||
    file.size > LIMIT
  )
    throw new Error("Missing or unsafe contract tree entry");
  const response = await fetcher(
    `${API}/repos/${PUBLIC}/git/blobs/${file.oid}`,
    request("application/vnd.github.raw+json"),
  );
  const bytes = await bounded(response, file.size);
  const oid = createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
  if (bytes.length !== file.size || oid !== file.oid)
    throw new Error("Contract blob mismatch");
  return { oid, bytes };
}

const parseBlob = (bytes: Buffer) =>
  parseHostedContract(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

export async function fetchContract(
  sha: string,
  fetcher: Fetch = fetch,
): Promise<HostedContract> {
  return parseBlob((await contractBlob(sha, fetcher)).bytes);
}

// Any edit under migrations changes this ID, including one to a file whose
// class in the contract stays the same. Reads the ID only, never the SQL.
async function sqlTree(sha: string, fetcher: Fetch): Promise<string> {
  const { type, oid } = await treeEntry(sha, MIGRATIONS_PATH, fetcher);
  if (type !== "tree") throw new Error("Expected a migrations directory");
  return oid;
}

interface Page<T> {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: T[];
}
type Pull = { number: number; headRefOid: string; changedFiles: number };
type FileChange = { path: string; changeType: string };

function nextPage<T>({ pageInfo }: Page<T>): string | null {
  if (pageInfo.hasNextPage === false) return null;
  if (pageInfo.hasNextPage !== true || !pageInfo.endCursor)
    throw new Error("Incomplete GitHub pagination");
  return pageInfo.endCursor;
}

// GraphQL selects paths, never patches. A rename reports only its new name,
// so inspect those heads too. A changed head or incomplete listing fails
// closed and the next reconciliation reads the new state from scratch.
async function touchesContract(pr: Pull, fetcher: Fetch): Promise<boolean> {
  let after: string | null = null;
  let count = 0;
  do {
    const {
      pullRequest,
    }: { pullRequest: { headRefOid: string; files: Page<FileChange> } } =
      await graphql(
        fetcher,
        `query Files($number:Int!,$after:String) {
        ${repository} { pullRequest(number:$number) {
          headRefOid files(first:100,after:$after) { nodes { path changeType } ${pageInfo} }
        } }
      }`,
        { number: pr.number, after },
        512 * 1024,
      );
    if (pullRequest.headRefOid !== pr.headRefOid) throw new Error("PR moved");
    const page: Page<FileChange> = pullRequest.files;
    for (const file of page.nodes) {
      if (typeof file.path !== "string" || !file.path || !file.changeType)
        throw new Error("Incomplete file metadata");
      if (file.path === CONTRACT_PATH || file.changeType === "RENAMED")
        return true;
    }
    count += page.nodes.length;
    after = nextPage(page);
    if (after && (!page.nodes.length || count >= pr.changedFiles))
      throw new Error("Inconsistent change count");
  } while (after);
  if (count !== pr.changedFiles) throw new Error("Incomplete change list");
  return false;
}

export async function candidateHeads(fetcher: Fetch = fetch): Promise<Pull[]> {
  const candidates: Pull[] = [];
  let after: string | null = null;
  const seen = new Set<number>();
  do {
    const { pullRequests: page }: { pullRequests: Page<Pull> } = await graphql(
      fetcher,
      `query Pulls($after:String) {
        ${repository} { pullRequests(states:OPEN,baseRefName:"main",first:100,after:$after) {
          nodes { number headRefOid changedFiles } ${pageInfo}
        } }
      }`,
      { after },
      64 * 1024,
    );
    for (const pr of page.nodes) {
      if (
        !Number.isSafeInteger(pr.number) ||
        pr.number <= 0 ||
        !exactSha(pr.headRefOid) ||
        !Number.isSafeInteger(pr.changedFiles) ||
        pr.changedFiles < 0 ||
        seen.has(pr.number)
      )
        throw new Error("Invalid PR metadata");
      seen.add(pr.number);
      if (await touchesContract(pr, fetcher)) candidates.push(pr);
    }
    after = nextPage(page);
    if (after && !page.nodes.length) throw new Error("Empty PR page");
  } while (after);
  return candidates;
}

export function report(
  base: HostedContract,
  next: HostedContract,
  verifiedSql?: ReadonlySet<string>,
) {
  const changes = compareContracts(base, next, verifiedSql);
  const blocked = changes.filter((c) => c.review);
  const lines = [
    `${changes.length} ${changes.length === 1 ? "change" : "changes"}. ${blocked.length} ${blocked.length === 1 ? "needs" : "need"} cloud review.`,
  ];
  // No values, unbounded logs, workflow commands or Markdown from a PR.
  for (const change of [...blocked, ...changes.filter((c) => !c.review)].slice(
    0,
    40,
  )) {
    lines.push(
      `  ${change.review ? "review" : "compatible"} ${change.kind} ${change.table} ${safeKey(change.key)}`,
    );
  }
  if (changes.length > 40) lines.push("  Additional changes omitted.");
  if (blocked.some((change) => change.table === "durableObjects"))
    lines.push(
      "Add Durable Object classes monotonically under a fresh migration tag; never reuse tags or remove or alter existing classes.",
    );
  const blockedDoBindingAdds = blocked.filter(
    (change) =>
      change.table === "bindings" &&
      change.kind === "add" &&
      next.bindings[change.key]?.type === "durable_object_namespace",
  );
  if (
    blockedDoBindingAdds.some((change) =>
      isReservedHostedBindingName(change.key),
    )
  )
    lines.push(
      "Durable Object binding names must not collide with hosted-only, reserved, or production-forbidden names.",
    );
  if (
    blockedDoBindingAdds.some((change) => {
      const binding = next.bindings[change.key];
      return (
        binding?.type === "durable_object_namespace" &&
        !isReservedHostedBindingName(change.key) &&
        VERIFIED_SHARED_DO_BINDINGS.get(change.key) !== binding.className
      );
    })
  )
    lines.push(
      "New Durable Object bindings require verified shared and redline Worker coverage in cloud before binding in public.",
    );
  if (blocked.some((change) => change.table === "migrations"))
    lines.push(
      "Check the SQL classification, oa:verify evidence and public migration checks. Only unmarked migrations can upgrade automatically to verified or reviewed additive SQL.",
    );
  if (blocked.length)
    lines.push(
      "Fix the export or land compatible support in a separate reviewed cloud PR before the public change.",
    );
  lines.push(
    "Keep generated files out of direct pins. Full release pin CI remains required.",
  );
  return { ok: !blocked.length, text: lines.join("\n") };
}

const baseAt = (sha: string, fetcher: Fetch) =>
  sha === LEGACY_SHA ? bootstrap : fetchContract(sha, fetcher);

// Throws only when there is no exact commit or pin to bind a verdict to.
export async function readVerdict(
  publicCommitSha: string | undefined,
  fetcher: Fetch = fetch,
  root = process.cwd(),
): Promise<ContractVerdict> {
  if (!exactSha(publicCommitSha))
    throw new Error("Expected an exact public SHA");
  const pinnedVersion = parsePinnedVersion(
    readFileSync(join(root, "PUBLIC_PIN"), "utf8"),
  );
  const subject = {
    publicCommitSha,
    cloudPolicyRevision: policyRevision(),
    pinnedVersion,
  };
  let base: HostedContract;
  let baseSql: string;
  try {
    base = await baseAt(pinnedVersion.sha, fetcher);
    baseSql = await sqlTree(pinnedVersion.sha, fetcher);
  } catch {
    return errorVerdict(subject, "baseline_unreadable");
  }
  let blob: { oid: string; bytes: Buffer };
  let nextSql: string;
  try {
    blob = await contractBlob(publicCommitSha, fetcher);
    nextSql = await sqlTree(publicCommitSha, fetcher);
  } catch {
    return errorVerdict(subject, "contract_unreadable");
  }
  let next: HostedContract;
  try {
    next = parseBlob(blob.bytes);
  } catch {
    return errorVerdict(subject, "contract_invalid", blob.oid);
  }
  return evaluateVerdict(
    { ...subject, contractBlobSha: blob.oid },
    base,
    next,
    baseSql !== nextSql,
  );
}

export async function check(
  mode: string,
  fetcher: Fetch = fetch,
  root = process.cwd(),
): Promise<boolean> {
  const pins = readFileSync(join(root, "PUBLIC_PIN"), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("sha="));
  const pin = pins[0]?.slice(4);
  if (pins.length !== 1 || !exactSha(pin))
    throw new Error("Invalid PUBLIC_PIN");
  if (mode === "--pin") {
    // Ordinary pin CI has already verified the released checkout's SHA.
    const publicRoot = join(root, "../public");
    const { data, legacy } = readPin(publicRoot, pin);
    // The v1 export carries only the classification. Check the reviewed file even
    // when the pin or the marker is unchanged, and only on a release checkout.
    const verifiedSql = new Set<string>();
    for (const [file, digest] of [
      ...reviewedAdditiveMigrations,
      ...reviewedNonAdditiveMigrations,
    ]) {
      const strict = reviewedNonAdditiveMigrations.has(file);
      if (!strict && data.migrations[file] !== "unmarked") continue;
      const path = join(publicRoot, "apps/server/migrations", file);
      const info = lstatSync(path, { throwIfNoEntry: false });
      // Releases before the reviewed migration contain neither record.
      if (strict && !info && !Object.hasOwn(data.migrations, file)) continue;
      if (
        (strict && data.migrations[file] !== "non-additive") ||
        !info?.isFile() ||
        info.size > LIMIT ||
        createHash("sha256").update(readFileSync(path)).digest("hex") !== digest
      ) {
        console.error(`Missing or changed cloud-reviewed migration: ${file}`);
        return false;
      }
      verifiedSql.add(file);
    }
    const previous = process.env.BASE_PIN;
    if (!exactSha(previous)) throw new Error("Missing previous PUBLIC_PIN");
    const outcome = report(
      previous === pin ? data : await baseAt(previous, fetcher),
      data,
      verifiedSql,
    );
    console.log(legacy ? "Pre-v1 pin. Legacy checks required." : outcome.text);
    return outcome.ok;
  }
  if (mode === "--verdict") {
    // Stdout is exactly one JSON line. The exit code also fails closed.
    const verdict = await readVerdict(process.env.PUBLIC_SHA, fetcher, root);
    console.log(serializeVerdict(verdict));
    return verdict.verdict === "pass";
  }
  const heads =
    mode === "--reconcile"
      ? await candidateHeads(fetcher)
      : mode === "--sha" && exactSha(process.env.PUBLIC_SHA)
        ? [{ number: 0, headRefOid: process.env.PUBLIC_SHA }]
        : null;
  if (!heads) throw new Error("Expected a mode and full SHA");
  if (!heads.length) {
    console.log("No public PRs with a changed hosted contract.");
    return true;
  }
  const base = await baseAt(pin, fetcher);
  let ok = true;
  for (const { number, headRefOid } of heads) {
    console.log(
      `Public ${number ? `PR ${number} ` : ""}${headRefOid} against cloud pin ${pin}`,
    );
    try {
      const outcome = report(base, await fetchContract(headRefOid, fetcher));
      console.log(outcome.text);
      if (!outcome.ok) ok = false;
    } catch {
      console.error(
        "Could not verify a bounded, regular, schema-valid hosted contract. Check public CI and the exact SHA.",
      );
      ok = false;
    }
  }
  return ok;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (!(await check(process.argv[2]))) process.exitCode = 1;
  } catch {
    // Error messages from JSON.parse, Zod and the API can contain PR input.
    console.error(
      "Hosted contract check failed. Verify the input, cloud pin and GitHub metadata.",
    );
    process.exitCode = 1;
  }
}
