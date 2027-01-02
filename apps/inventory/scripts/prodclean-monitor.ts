import { pathToFileURL } from "node:url";
import { CfError } from "@oa/provision";
import {
  InventoryHealthSchema,
  type ProdcleanReport,
} from "@oa/provisioning-contract";
import { SCHEDULER_STALE_MS } from "@oa/provisioning-contract/state";
import { InfraError } from "../../../tests/redline/src/fetch-timeout.ts";
import {
  type ProdCleanOpts,
  ProdDirty,
  prodClean,
  prodCleanLine,
} from "../../../tests/redline/src/prod.ts";
import {
  type ProdProbe,
  parseProd,
  prodSecretsOf,
} from "../../../tests/redline/src/targets.ts";

// The hourly prod-clean monitor (design v7 6, 5.8), run by
// .github/workflows/prodclean-monitor.yml. The repo is public: stdout is one
// line, `prod-clean: pass` or `prod-clean: fail (<code>)`, after at most the
// one fixed NO_END_DATE_WARNING line, and nothing goes to stderr. The detail goes only to inventory's POST /prodclean, which the
// scheduler alerts and emails from.
//
// Checks: prodClean (the red-line probe) with a GitHub OIDC bearer for the
// prod inventory, the scheduler's dead-man tick, and the two red-line prod
// tokens' expiry.
//
// Env: INVENTORY_URL, INVENTORY_OIDC_AUDIENCE, REDLINE_PROD_ACCOUNT_ID,
// REDLINE_PROD_SECRETS_DIR (the 0600 REDLINE_PROD_R2_TOKEN and
// _SCRIPTS_TOKEN files) and the runner's ACTIONS_ID_TOKEN_REQUEST_URL and
// _TOKEN (id-token: write).

// The 10 min dead-man, shared with the scheduler and R27.
export { SCHEDULER_STALE_MS };
// TODO(contract): the design says "issue 10 days ahead" with no method; this
// reads expires_on from Cloudflare's token verify and fails 10 days ahead, so
// the warning reaches the scheduler's prod-clean email (no issue is opened:
// the workflow has no issues: write).
export const REDLINE_TOKEN_WARN_MS = 10 * 24 * 60 * 60_000;

/** The one public warning: a red-line prod token has no end date. Names no token. */
export const NO_END_DATE_WARNING =
  "prod-clean: warning: a red-line prod token has no end date";

const CF_API = "https://api.cloudflare.com/client/v4";

export interface Io {
  out: (line: string) => void;
}

export interface Deps {
  fetch: typeof fetch;
  now: () => number;
  /** The prod release public key (tests sign with their own). */
  pubkey?: string;
  /** The 429 and mode_lag waits (tests). */
  sleep?: (ms: number) => Promise<void>;
}

// Plain fields: node runs this file with type stripping only.
class Fail extends Error {
  readonly code: string;
  readonly installId?: string;
  constructor(code: string, detail: string, installId?: string) {
    super(detail.slice(0, 200));
    this.code = code;
    if (installId !== undefined) this.installId = installId;
  }
}

function bareOrigin(v: string | undefined): string | null {
  if (!v) return null;
  try {
    const u = new URL(v);
    if (
      u.protocol !== "https:" ||
      u.pathname !== "/" ||
      u.search ||
      u.hash ||
      u.username ||
      u.password
    )
      return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** A GitHub Actions OIDC JWT for `audience`; the request token goes in a header. */
async function mintJwt(
  env: Record<string, string | undefined>,
  audience: string,
  f: typeof fetch,
): Promise<string> {
  const base = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!base || !token)
    throw new Fail("oidc_unavailable", "no id-token request env");
  try {
    const u = new URL(base);
    u.searchParams.set("audience", audience);
    const res = await f(u, {
      redirect: "manual",
      headers: { authorization: `bearer ${token}` },
    });
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    const v = ((await res.json()) as { value?: unknown }).value;
    if (typeof v !== "string" || v.split(".").length !== 3)
      throw new Error("no JWT in the response");
    return v;
  } catch (e) {
    if (e instanceof Fail) throw e;
    throw new Fail("oidc_unavailable", "id-token request failed");
  }
}

async function checkScheduler(
  url: string,
  jwt: string,
  d: Deps,
): Promise<void> {
  let tick: number | null;
  try {
    const res = await d.fetch(`${url}/health`, {
      redirect: "manual",
      headers: { authorization: `Bearer ${jwt}` },
    });
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    tick = InventoryHealthSchema.parse(await res.json()).schedulerTickAt;
  } catch (e) {
    throw new Fail(
      "inventory_bad",
      `inventory /health: ${e instanceof Error ? e.message : "unreadable"}`,
    );
  }
  if (tick === null)
    throw new Fail("scheduler_absent", "the scheduler has never ticked");
  const age = d.now() - tick;
  if (age > SCHEDULER_STALE_MS)
    throw new Fail(
      "scheduler_stale",
      `scheduler tick ${Math.round(age / 1000)} s old`,
    );
}

interface TokenVerify {
  result?: { status?: unknown; expires_on?: unknown };
}

/** Cloudflare's token verify, account-scoped first (an account token), then user. */
async function verifyToken(
  token: string,
  accountId: string,
  f: typeof fetch,
): Promise<TokenVerify["result"] | null> {
  for (const path of [
    `/accounts/${accountId}/tokens/verify`,
    "/user/tokens/verify",
  ]) {
    try {
      const res = await f(`${CF_API}${path}`, {
        redirect: "manual",
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.status !== 200) continue;
      const v = (await res.json()) as TokenVerify;
      if (v.result) return v.result;
    } catch {}
  }
  return null;
}

/** `onNoEnd` runs for a token with no end date (a pass, with the warning). */
async function checkTokens(
  p: ProdProbe,
  d: Deps,
  onNoEnd: () => void,
): Promise<void> {
  const s = prodSecretsOf(p);
  for (const [name, token] of [
    ["REDLINE_PROD_R2_TOKEN", s.r2Token],
    ["REDLINE_PROD_SCRIPTS_TOKEN", s.scriptsToken],
  ] as const) {
    const r = await verifyToken(token, p.accountId, d.fetch);
    if (!r || r.status !== "active")
      throw new Fail("redline_token_invalid", `${name} is not active`);
    // No end date: it passes, and the public log warns (never naming it).
    if (r.expires_on === undefined || r.expires_on === null) {
      onNoEnd();
      continue;
    }
    if (typeof r.expires_on !== "string")
      throw new Fail("redline_token_invalid", `${name} expiry unreadable`);
    const exp = Date.parse(r.expires_on);
    if (!Number.isFinite(exp))
      throw new Fail("redline_token_invalid", `${name} expiry unreadable`);
    if (exp - d.now() < REDLINE_TOKEN_WARN_MS)
      throw new Fail(
        "redline_token_expiring",
        `${name} expires ${new Date(exp).toISOString()}`,
      );
  }
}

async function report(
  url: string,
  jwt: string,
  r: ProdcleanReport,
  f: typeof fetch,
): Promise<boolean> {
  try {
    const res = await f(`${url}/prodclean`, {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(r),
    });
    await res.body?.cancel();
    return res.status === 204;
  } catch {
    return false;
  }
}

const INSTALL_ID_RE = /^i[a-z0-9]{11}$/;
const VERSION_UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

const INFRA_REASON_MAP: ReadonlyMap<string, string> = new Map([
  ["timeout", "timeout"],
  ["ETIMEDOUT", "timeout"],
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["UND_ERR_HEADERS_TIMEOUT", "timeout"],
  ["UND_ERR_BODY_TIMEOUT", "timeout"],
  ["TimeoutError", "timeout"],
  ["aborted", "aborted"],
  ["AbortError", "aborted"],
  ["ECONNRESET", "reset"],
  ["reset", "reset"],
  ["ECONNREFUSED", "refused"],
  ["refused", "refused"],
  ["ENOTFOUND", "dns"],
  ["EAI_AGAIN", "dns"],
  ["dns", "dns"],
  ["EPIPE", "closed"],
  ["UND_ERR_CLOSED", "closed"],
  ["closed", "closed"],
  ["UND_ERR_SOCKET", "network"],
  ["UND_ERR_CONNECT", "network"],
  ["EHOSTUNREACH", "network"],
  ["ENETUNREACH", "network"],
  ["TypeError", "network"],
  ["network", "network"],
  ["tls", "tls"],
]);

const INFRA_429_RETRIES_RE =
  /^prodClean Cloudflare API answered 429 \(rate limited\) after (\d{1,2}) retr(?:y|ies)$/;
const INFRA_429_TIMEOUT_RE =
  /^prodClean Cloudflare API answered 429 \(rate limited\) and the read's time ran out while waiting$/;
const INFRA_NO_RESPONSE_RE =
  /^prodClean ([A-Za-z0-9_./ -]{1,80}) got no response \(([A-Za-z0-9_]{1,40})\)$/;
const INFRA_NO_RESPONSE_TWICE_RE =
  /^prodClean ([A-Za-z0-9_./ -]{1,80}) got no response twice \(([A-Za-z0-9_]{1,40}), then ([A-Za-z0-9_]{1,40})\)$/;
const INFRA_CF_NO_RESPONSE_RE =
  /^prodClean Cloudflare (?:GET|HEAD|POST|PUT|DELETE|PATCH) got no response after its tries \(([^()]{1,60})\)$/;

function mapInfraStep(rawStep: string): string | undefined {
  const step = rawStep.trim();
  const lower = step.toLowerCase();
  if (lower === "inventory") return "inventory";
  if (lower === "healthz" || lower === "/healthz") return "healthz";
  if (lower === "settings") return "settings";
  if (lower === "r2") return "r2";
  if (lower === "cloudflare api") return "Cloudflare API";
  if (step.endsWith(" /healthz")) {
    const id = step.slice(0, -" /healthz".length);
    if (INSTALL_ID_RE.test(id)) return "healthz";
  }
  if (step.endsWith(" settings")) {
    const target = step.slice(0, -" settings".length);
    if (
      target === "oa-p-shared-app" ||
      target === "oa-p-dispatch" ||
      INSTALL_ID_RE.test(target)
    )
      return "settings";
  }
  if (
    step === "oa-p-shared-app deployments" ||
    step === "oa-p-scheduler deployments"
  )
    return "deployments";
  for (const prefix of [
    "oa-p-shared-app versions/",
    "oa-p-scheduler versions/",
  ]) {
    if (
      step.startsWith(prefix) &&
      VERSION_UUID_RE.test(step.slice(prefix.length))
    )
      return "versions";
  }
  return undefined;
}

/**
 * Maps known `prodClean` `InfraError` shapes onto fixed, allowlisted static
 * templates for private `prodclean_reports.detail`. Any unrecognized message
 * falls back to opaque `"InfraError"` so arbitrary fragments can never leak.
 */
export function formatInfraDetail(e: InfraError): string {
  const msg = e.message.replace(/^infra:\s*/i, "");
  const m429 = INFRA_429_RETRIES_RE.exec(msg);
  if (m429) {
    const n = m429[1] as string;
    return `InfraError: Cloudflare API 429 rate limited after ${n} ${n === "1" ? "retry" : "retries"}`;
  }
  if (INFRA_429_TIMEOUT_RE.test(msg)) {
    return "InfraError: Cloudflare API 429 wait timed out";
  }
  const mOnce = INFRA_NO_RESPONSE_RE.exec(msg);
  if (mOnce) {
    const step = mapInfraStep(mOnce[1] as string);
    const why = INFRA_REASON_MAP.get(mOnce[2] as string);
    if (step && why) return `InfraError: ${step} no response (${why})`;
    return "InfraError";
  }
  const mTwice = INFRA_NO_RESPONSE_TWICE_RE.exec(msg);
  if (mTwice) {
    const step = mapInfraStep(mTwice[1] as string);
    const first = INFRA_REASON_MAP.get(mTwice[2] as string);
    const second = INFRA_REASON_MAP.get(mTwice[3] as string);
    if (step && first && second) {
      return `InfraError: ${step} no response twice (${first}, then ${second})`;
    }
    return "InfraError";
  }
  const mCf = INFRA_CF_NO_RESPONSE_RE.exec(msg);
  if (mCf) {
    const rawWhy = (mCf[1] as string).replace(/^network:\s*/i, "").trim();
    const why = INFRA_REASON_MAP.get(rawWhy);
    if (why) return `InfraError: Cloudflare API no response (${why})`;
    return "InfraError";
  }
  return "InfraError";
}

const CF_TIMEOUT_TOKENS = new Set([
  "TimeoutError",
  "AbortError",
  "ETIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const CF_NETWORK_TOKENS = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT",
  "UND_ERR_CLOSED",
  "TypeError",
]);

const CF_TIMEOUT_RE =
  /\b(?:TimeoutError|AbortError|ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CONNECT_TIMEOUT)\b|timed?\s*out/i;
const CF_NETWORK_RE =
  /\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT|UND_ERR_CLOSED|TypeError)\b|\bfetch failed\b/i;

/**
 * Formats a `CfError` for private `prodclean_reports.detail`: preserves real
 * HTTP statuses without raw Cloudflare messages/paths, and classifies status-0
 * transport failures into fixed allowlisted categories.
 */
export function formatCfDetail(e: CfError): string {
  if (Number.isInteger(e.status) && e.status > 0) {
    return `CfError: HTTP ${e.status}`;
  }
  let isTimeout = false;
  let isNetwork = false;
  const checkText = (s: unknown) => {
    if (typeof s !== "string" || s === "") return;
    if (CF_TIMEOUT_TOKENS.has(s) || CF_TIMEOUT_RE.test(s)) isTimeout = true;
    else if (CF_NETWORK_TOKENS.has(s) || CF_NETWORK_RE.test(s))
      isNetwork = true;
  };
  checkText(e.cfMessage);
  const seen = new Set<unknown>();
  let cur: unknown = e.cause;
  for (let depth = 0; cur && typeof cur === "object" && depth < 5; depth++) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const rec = cur as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    checkText(rec.name);
    checkText(rec.code);
    checkText(rec.message);
    cur = rec.cause;
  }
  if (isTimeout) return "CfError: timeout";
  if (isNetwork) return "CfError: network error";
  return "CfError: transport error";
}

export function asFail(e: unknown): Fail {
  if (e instanceof Fail) return e;
  if (e instanceof ProdDirty) return new Fail(e.code, e.message, e.installId);
  if (e instanceof InfraError) return new Fail("error", formatInfraDetail(e));
  if (e instanceof CfError) return new Fail("error", formatCfDetail(e));
  return new Fail("error", e instanceof Error ? e.name : "unknown");
}

/** Runs every check and reports; returns the exit code after the one line. */
export async function run(
  env: Record<string, string | undefined>,
  io: Io,
  d: Deps,
): Promise<0 | 1> {
  const url = bareOrigin(env.INVENTORY_URL);
  const audience = env.INVENTORY_OIDC_AUDIENCE;
  let p: ProdProbe | undefined;
  try {
    p = env.REDLINE_PROD_SECRETS_DIR
      ? parseProd(undefined, env.REDLINE_PROD_SECRETS_DIR, env)
      : undefined;
  } catch {
    p = undefined;
  }
  if (!url || !audience || !p) {
    // Nothing to report to: the failed run is the alert.
    io.out(prodCleanLine("not_configured"));
    return 1;
  }
  p.inventoryUrl = url;

  // A JWT lives 5 minutes: mint one per inventory call, right before it, not
  // one for the whole run (prodClean's release scan can take longer).
  const jwt = () => mintJwt(env, audience, d.fetch);
  try {
    await jwt();
  } catch (e) {
    io.out(prodCleanLine(asFail(e).code));
    return 1;
  }

  // Every check runs; the first failure in this order is the one reported.
  const opts: ProdCleanOpts = {
    fetch: d.fetch,
    inventoryBearer: jwt,
    releaseCheck: "sampled",
    now: d.now,
    ...(d.pubkey ? { pubkey: d.pubkey } : {}),
    ...(d.sleep ? { sleep: d.sleep } : {}),
  };
  const probe = p;
  let noEnd = false;
  const results = await Promise.all(
    [
      () => prodClean(probe, opts),
      async () => checkScheduler(url, await jwt(), d),
      () =>
        checkTokens(probe, d, () => {
          noEnd = true;
        }),
    ].map((c) =>
      c().then(
        () => null,
        (e: unknown) => asFail(e),
      ),
    ),
  );
  const fail = results.find((r) => r !== null) ?? null;
  const body: ProdcleanReport = fail
    ? {
        ok: false,
        code: fail.code,
        ...(fail.installId ? { installId: fail.installId } : {}),
        detail: fail.message,
      }
    : { ok: true, code: "pass" };
  const sent = await jwt().then(
    (t) => report(url, t, body, d.fetch),
    () => false,
  );
  const code = fail ? fail.code : sent ? undefined : "report_failed";
  if (noEnd) io.out(NO_END_DATE_WARNING);
  io.out(prodCleanLine(code));
  return code === undefined ? 0 : 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const io: Io = { out: (l) => process.stdout.write(`${l}\n`) };
  try {
    process.exitCode = await run(process.env, io, {
      fetch: globalThis.fetch,
      now: Date.now,
    });
  } catch {
    io.out(prodCleanLine("error"));
    process.exitCode = 1;
  }
}
