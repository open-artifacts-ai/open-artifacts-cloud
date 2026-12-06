// Real email-code sign-in and /bus/approve browser flows for disposable t-*
// staging test installs.
import { launchFixtureBrowser } from "../../apps/provisioning/scripts/staging-fixture-browser.ts";
import {
  COOKIE,
  EMAIL,
  writeMcpFile,
  writeState,
} from "./staging-test-member.ts";

export const FIXTURE_TEST_DOMAIN = "oa-redline-a.fyi";
export const FIXTURE_OWNER_EMAIL = `fixture-owner@${FIXTURE_TEST_DOMAIN}`;
export const FIXTURE_ADMIN_EMAIL = `agent-member+admin@${FIXTURE_TEST_DOMAIN}`;
export const FIXTURE_SECOND_MEMBER_EMAIL = `agent-member+2@${FIXTURE_TEST_DOMAIN}`;
/** The guest the owner shares a page with (a share that makes a guest at first sign-in). */
export const FIXTURE_GUEST_EMAIL = `agent-member+guest@${FIXTURE_TEST_DOMAIN}`;
export const FIXTURE_SHARE_ROLES = ["viewer", "commenter", "editor"] as const;
export type FixtureShareRole = (typeof FIXTURE_SHARE_ROLES)[number];
export const FIXTURE_MEMBER_EMAILS = [
  EMAIL,
  FIXTURE_SECOND_MEMBER_EMAIL,
] as const;
export const FIXTURE_ROLES = ["member", "admin"] as const;
export type FixtureRole = (typeof FIXTURE_ROLES)[number];
export const FIXTURE_BUS_ACTORS = ["owner", "person1", "person2"] as const;
export type FixtureBusActor = (typeof FIXTURE_BUS_ACTORS)[number];
const FIXTURE_APPROVER_EMAILS: readonly string[] = [
  FIXTURE_OWNER_EMAIL,
  EMAIL,
  FIXTURE_ADMIN_EMAIL,
  FIXTURE_SECOND_MEMBER_EMAIL,
];

export function fixturePeoplePlan(
  role: FixtureRole,
  people: 1 | 2,
): { email: string; role: FixtureRole }[] {
  if (role === "admin") {
    return people === 2
      ? [
          { email: FIXTURE_ADMIN_EMAIL, role: "admin" },
          { email: EMAIL, role: "member" },
        ]
      : [{ email: FIXTURE_ADMIN_EMAIL, role: "admin" }];
  }
  return FIXTURE_MEMBER_EMAILS.slice(0, people).map((email) => ({
    email,
    role: "member" as const,
  }));
}
const FIXTURE_SLUG_RE = /^t-[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
const USER_CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const BUS_PIN_RE =
  /p\.version==="((?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}(?:-[A-Za-z0-9.-]+)?)"&&p\.integrity==="(sha512-[A-Za-z0-9+/=]+)"/;
const SEND_CODE_BUTTON_RE = /^(Send code|Email me a code)$/;
const OTP_HOLD_MS = 8_000;
const OTP_MAX_ATTEMPTS = 4;
const TEST_HOOKS_READY_MAX_ATTEMPTS = 5;
const TRANSIENT_RETRY_BASE_MS = 500;
const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);
// Safe identifier token for structured API error fields (error.code,
// details.reason, details.outcome). Rejects digits (blocking 8-digit OTPs,
// otp_12345678, and hex strings), whitespace, base64url secrets, and oa_*
// prefixes while keeping symbolic snake_case/kebab-case codes.
const SAFE_OTP_ERROR_TOKEN_RE = /^(?!oa_)[a-z][a-z_-]{0,31}$/;
// /__test/otp/latest's no_code 404 carries error.details.outcome (the last
// code-send outcome, from @oa/shared's TEST_OTP_OUTCOMES). Only "pending"
// means "no code yet, ask again"; every other value is final for that request.
const OTP_OUTCOME_PENDING = "pending";
const OTP_OUTCOME_CAPPED = "capped";

const defaultDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

type ParsedOtpError = {
  errorCode?: string;
  reason?: string;
  outcome?: string;
};

function safeOtpErrorToken(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_OTP_ERROR_TOKEN_RE.test(value)
    ? value
    : undefined;
}

function parseOtpErrorBody(body: unknown): ParsedOtpError {
  if (!body || typeof body !== "object") return {};
  const err = (body as { error?: unknown }).error;
  if (!err || typeof err !== "object") return {};
  const errObj = err as { code?: unknown; details?: unknown };
  const details =
    errObj.details && typeof errObj.details === "object"
      ? (errObj.details as { reason?: unknown; outcome?: unknown })
      : undefined;
  const errorCode = safeOtpErrorToken(errObj.code);
  const reason = safeOtpErrorToken(details?.reason);
  const outcome = safeOtpErrorToken(details?.outcome);
  return {
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(reason === undefined ? {} : { reason }),
    ...(outcome === undefined ? {} : { outcome }),
  };
}

function formatOtpError(status: number, parsed: ParsedOtpError): string {
  const parts: string[] = [];
  if (parsed.errorCode) parts.push(`code=${parsed.errorCode}`);
  if (parsed.reason) parts.push(`reason=${parsed.reason}`);
  if (parsed.outcome) parts.push(`outcome=${parsed.outcome}`);
  const suffix = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `/__test/otp/latest: HTTP ${status}${suffix}`;
}

export type TestHooksWaitOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  delay?: (ms: number) => Promise<void>;
};

export type FixtureBrowser = Pick<
  Awaited<ReturnType<typeof launchFixtureBrowser>>,
  "close" | "newContext"
>;

export type FixtureBrowserPage = Awaited<
  ReturnType<Awaited<ReturnType<FixtureBrowser["newContext"]>>["newPage"]>
>;

export function fixtureHost(slug: string): string {
  if (!FIXTURE_SLUG_RE.test(slug))
    throw new Error("expected a t- staging fixture slug");
  return `${slug}.open-artifacts-staging.app`;
}

/** An MCP client config (staging-test-member's mcpServers shape) for a fixture PAT. */
export function fixtureMcpConfig(slug: string, pat: string) {
  const host = fixtureHost(slug);
  return {
    mcpServers: {
      [`oa-${slug}`]: {
        type: "http",
        url: `https://${host}/mcp`,
        headers: { Authorization: `Bearer ${pat}` },
      },
    },
  };
}

export function parseBusPinFromLlms(llmsText: string): {
  version: string;
  integrity: string;
} {
  const m = BUS_PIN_RE.exec(llmsText);
  if (!m?.[1] || !m[2])
    throw new Error(
      "fixture /llms.txt has no verified @open-artifacts/bus pin",
    );
  return { version: m[1], integrity: m[2] };
}

export async function verifyFixtureHealth(
  host: string,
  installId: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const health = await fetcher(`https://${host}/healthz`, {
    redirect: "error",
  });
  if (!health.ok) throw new Error("fixture health check failed");
  const target = (await health.json()) as {
    ok?: unknown;
    testHooks?: unknown;
    installId?: unknown;
  } | null;
  if (
    !installId ||
    target?.ok !== true ||
    target.testHooks !== true ||
    target.installId !== installId
  )
    throw new Error("fixture identity mismatch");
}

async function postJson(
  fetcher: typeof fetch,
  origin: string,
  path: string,
  body: object,
  headers: Record<string, string>,
): Promise<Response> {
  return fetcher(origin + path, {
    method: "POST",
    redirect: "error",
    headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/**
 * Probes `/__test/otp/latest` (with `wait: 0`) to confirm a freshly deployed
 * install's `/__test/*` routes and `TEST_HOOK_KEY` have propagated before the
 * first email-code sign-in. A 200 or an authenticated 404 carrying
 * `error.details.reason === "no_code"` proves the hook key was verified; other
 * explicit 404 reasons (e.g. `bad_route`, `bad_input`) fail fast; a bare 404
 * (no `details.reason`) or 502/503/504 is retried with bounded exponential
 * backoff.
 */
export async function waitForTestHooksReady(
  fetcher: typeof fetch,
  origin: string,
  hookKey: string,
  opts: TestHooksWaitOptions = {},
): Promise<void> {
  const maxAttempts = opts.maxAttempts ?? TEST_HOOKS_READY_MAX_ATTEMPTS;
  const baseDelayMs = opts.baseDelayMs ?? TRANSIENT_RETRY_BASE_MS;
  const delay = opts.delay ?? defaultDelay;
  const hook = { authorization: `Bearer ${hookKey}` };
  let lastError = "/__test/otp/latest: HTTP 404";
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await postJson(
      fetcher,
      origin,
      "/__test/otp/latest",
      { email: FIXTURE_OWNER_EMAIL, wait: 0 },
      hook,
    );
    if (res.status === 200) {
      await res.body?.cancel();
      return;
    }
    const body = await res.json().catch(() => null);
    const parsed = parseOtpErrorBody(body);
    if (res.status === 404 && parsed.reason === "no_code") {
      return;
    }
    lastError = formatOtpError(res.status, parsed);
    const retryable =
      (res.status === 404 && parsed.reason === undefined) ||
      TRANSIENT_HTTP_STATUSES.has(res.status);
    if (!retryable) throw new Error(lastError);
    if (attempt + 1 < maxAttempts) await delay(baseDelayMs * 2 ** attempt);
  }
  throw new Error(
    `/__test/ routes not ready after ${maxAttempts} attempts: ${lastError}`,
  );
}

/**
 * Reads the latest 8-digit OTP for `email` from /__test/otp/latest, holding
 * up to OTP_HOLD_MS per attempt while the send is pending. A final no_code
 * outcome fails at once ("capped" names the 3-codes/10-min rate cap); only
 * "pending", bare 404s (pre-key/cold-deploy propagation), and 502/503/504
 * retry, at most OTP_MAX_ATTEMPTS times. Structured error.code, details.reason,
 * and details.outcome are surfaced without ever echoing OTP codes or secrets.
 */
export async function fetchLatestOtp(
  fetcher: typeof fetch,
  origin: string,
  email: string,
  hookKey: string,
  opts: TestHooksWaitOptions = {},
): Promise<string> {
  const maxAttempts = opts.maxAttempts ?? OTP_MAX_ATTEMPTS;
  const baseDelayMs = opts.baseDelayMs ?? TRANSIENT_RETRY_BASE_MS;
  const delay = opts.delay ?? defaultDelay;
  const hook = { authorization: `Bearer ${hookKey}` };
  let lastTransientError: string | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await postJson(
      fetcher,
      origin,
      "/__test/otp/latest",
      { email, wait: OTP_HOLD_MS },
      hook,
    );
    if (res.status === 200) {
      const { code } = (await res.json()) as { code?: unknown };
      if (typeof code === "string" && /^\d{8}$/.test(code)) return code;
      throw new Error("staging fixture code unavailable");
    }
    const body = await res.json().catch(() => null);
    const parsed = parseOtpErrorBody(body);
    if (res.status === 404) {
      if (
        parsed.reason === "no_code" &&
        parsed.outcome === OTP_OUTCOME_PENDING
      ) {
        lastTransientError = undefined;
        continue;
      }
      if (parsed.reason === "no_code" && parsed.outcome === OTP_OUTCOME_CAPPED)
        throw new Error(
          `fixture code-request cap: 3 codes per email+IP per 10 minutes (the request answered 202 but no new OTP was issued); wait, or reset the cap, and retry [${formatOtpError(res.status, parsed)}]`,
        );
      if (parsed.reason === "no_code" && parsed.outcome !== undefined)
        throw new Error(
          `fixture code request produced no OTP (${parsed.outcome}) [${formatOtpError(res.status, parsed)}]`,
        );
      if (parsed.reason === undefined) {
        lastTransientError = formatOtpError(res.status, parsed);
        if (attempt + 1 < maxAttempts) {
          await delay(baseDelayMs * 2 ** attempt);
          continue;
        }
        throw new Error(lastTransientError);
      }
      throw new Error(formatOtpError(res.status, parsed));
    }
    if (TRANSIENT_HTTP_STATUSES.has(res.status)) {
      lastTransientError = formatOtpError(res.status, parsed);
      if (attempt + 1 < maxAttempts) {
        await delay(baseDelayMs * 2 ** attempt);
        continue;
      }
      throw new Error(lastTransientError);
    }
    throw new Error(formatOtpError(res.status, parsed));
  }
  if (lastTransientError) throw new Error(lastTransientError);
  throw new Error(
    "staging fixture code remained pending: no fresh OTP arrived (possibly the 3-codes/10-minute code-request cap)",
  );
}

async function signInWithEmailCode(
  page: FixtureBrowserPage,
  context: Awaited<ReturnType<FixtureBrowser["newContext"]>>,
  opts: {
    host: string;
    origin: string;
    email: string;
    expectedRole: "member" | "admin" | "owner" | "guest";
    hookKey: string;
    fetcher: typeof fetch;
  },
) {
  const { host, origin, email, expectedRole, hookKey, fetcher } = opts;
  // Keep top-level form submissions and navigations on the bound fixture.
  await page.route("**/*", (route) => {
    const req = route.request();
    if (
      req.isNavigationRequest() &&
      req.frame() === page.mainFrame() &&
      new URL(req.url()).origin !== origin
    )
      return route.abort();
    return route.fallback();
  });
  await page.goto(`${origin}/sign-in?method=code`);
  await page.locator('input[autocomplete="email"]').fill(email);
  // Hosted test-hooks installs render Cloudflare's always-pass Turnstile test
  // widget; wait for its hidden token input before submitting when present.
  const turnstileSlot = page.locator('[data-testid="turnstile"]');
  if ((await turnstileSlot.count()) > 0) {
    await page.waitForFunction(
      () => {
        const input = document.querySelector<HTMLInputElement>(
          '[data-testid="turnstile"] input[name="cf-turnstile-response"]',
        );
        return typeof input?.value === "string" && input.value.length > 0;
      },
      undefined,
      { timeout: 15_000 },
    );
  }
  const [sent] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.url() === `${origin}/auth/code/request` &&
        r.request().method() === "POST",
    ),
    page.getByRole("button", { name: SEND_CODE_BUTTON_RE }).click(),
  ]);
  if (sent.status() !== 202)
    throw new Error(`fixture code request: HTTP ${sent.status()}`);
  const code = await fetchLatestOtp(fetcher, origin, email, hookKey);
  await page.locator('input[autocomplete="one-time-code"]').fill(code);
  const [verified] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.url() === `${origin}/auth/code/verify` &&
        r.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Verify", exact: true }).click(),
  ]);
  if (!verified.ok())
    throw new Error(`fixture verification: HTTP ${verified.status()}`);
  const { cookies } = await context.storageState();
  const session = cookies.find(
    (c) =>
      c.name === COOKIE &&
      c.domain === host &&
      c.path === "/" &&
      c.secure &&
      c.httpOnly,
  );
  if (!session) throw new Error("fixture session cookie missing");
  const me = await fetcher(`${origin}/api/v1/me`, {
    redirect: "error",
    headers: { cookie: `${COOKIE}=${session.value}` },
  });
  if (!me.ok) throw new Error(`fixture readback: HTTP ${me.status}`);
  const { user, auth } = (await me.json()) as {
    user?: { email?: unknown; role?: unknown };
    auth?: { expiresAt?: unknown };
  };
  if (user?.email !== email || user.role !== expectedRole)
    throw new Error(`staging ${expectedRole} identity mismatch`);
  if (
    typeof auth?.expiresAt !== "string" ||
    !(Date.parse(auth.expiresAt) > Date.now())
  )
    throw new Error("fixture session expired");
  return session;
}

export type FixtureMemberMcpOptions = {
  count: 1 | 2;
  mcpDir: string;
  runId: string;
  onWritten?: (fileName: string) => void;
};

export type FixturePersonSession = {
  email: string;
  role: FixtureRole;
  storageState: string;
};

export type FixtureMemberSessionResult = {
  storageState: string;
  people?: FixturePersonSession[];
  mcpConfigs: string[];
  ownerCookie?: string;
  /** Session cookie values parallel to `people`; never written to stdout or receipts. */
  personCookies?: string[];
};

async function inviteFixturePerson(
  fetcher: typeof fetch,
  origin: string,
  ownerCookie: string,
  email: string,
  role: FixtureRole,
): Promise<void> {
  const res = await postJson(
    fetcher,
    origin,
    "/api/v1/members",
    { email, role },
    {
      cookie: `${COOKIE}=${ownerCookie}`,
      "x-oa-request": "1",
    },
  );
  if (res.status !== 201 && res.status !== 200)
    throw new Error(`fixture invite (${role}): HTTP ${res.status}`);
  const invited = (await res.json().catch(() => null)) as {
    email?: unknown;
    role?: unknown;
  } | null;
  if (invited?.email !== email || invited.role !== role)
    throw new Error(`fixture invite (${role}): identity mismatch`);
}

async function mintFixtureMemberPat(
  fetcher: typeof fetch,
  origin: string,
  sessionCookie: string,
  label: string,
  expectedEmail: string,
  expectedRole: FixtureRole,
): Promise<string> {
  const res = await postJson(
    fetcher,
    origin,
    "/api/v1/tokens",
    { label },
    {
      cookie: `${COOKIE}=${sessionCookie}`,
      "x-oa-request": "1",
    },
  );
  if (res.status !== 201)
    throw new Error(`fixture token mint: HTTP ${res.status}`);
  const minted = (await res.json().catch(() => null)) as {
    id?: unknown;
    token?: unknown;
  } | null;
  const pat = minted?.token;
  if (
    typeof minted?.id !== "string" ||
    minted.id === "" ||
    typeof pat !== "string" ||
    !pat.startsWith("oa_pat_")
  )
    throw new Error("fixture token mint: invalid response");
  const me = await fetcher(`${origin}/api/v1/me`, {
    redirect: "error",
    headers: { authorization: `Bearer ${pat}` },
  });
  if (!me.ok) throw new Error(`fixture token verify: HTTP ${me.status}`);
  const { user } = (await me.json().catch(() => ({}))) as {
    user?: { email?: unknown; role?: unknown };
  };
  if (user?.email !== expectedEmail || user.role !== expectedRole)
    throw new Error("fixture token identity mismatch");
  return pat;
}

/**
 * Prepares 1 or 2 fixture sessions (either via /__test/session for default
 * members, or via real owner email-code login + POST /api/v1/members invites
 * when `role === "admin"` or `inviteViaOwner: true`), signs each person in
 * through the real email-code browser UI in its own browser context (reading
 * each 8-digit code from /__test/otp/latest), verifies /api/v1/me, writes a
 * 0600 Playwright storage state file per person, and optionally mints 1-2 PATs
 * for person 1 into distinct 0600 MCP client configs.
 */
export async function fixtureMemberSession(
  slug: string,
  installId: string,
  hookKey: string,
  dir: string,
  opts: {
    fetcher?: typeof fetch;
    launch?: () => Promise<FixtureBrowser>;
    people?: 1 | 2;
    role?: FixtureRole;
    inviteViaOwner?: boolean;
    mcp?: FixtureMemberMcpOptions;
    waitForTestHooks?: boolean;
    testHooksWait?: TestHooksWaitOptions;
  } = {},
): Promise<FixtureMemberSessionResult> {
  const fetcher = opts.fetcher ?? fetch;
  const launch = opts.launch ?? launchFixtureBrowser;
  const host = fixtureHost(slug);
  const origin = `https://${host}`;
  const peopleCount = opts.people ?? 1;
  const role: FixtureRole = opts.role ?? "member";
  if (role !== "member" && role !== "admin")
    throw new Error("--role expects member or admin");
  if (peopleCount !== 1 && peopleCount !== 2)
    throw new Error("--people expects 1 or 2");
  if (opts.mcp) {
    if (opts.mcp.count !== 1 && opts.mcp.count !== 2)
      throw new Error("--mcp expects 1 or 2");
    if (!/^\d+$/.test(opts.mcp.runId))
      throw new Error("the dispatched run's id is not a number");
  }
  const inviteViaOwner = opts.inviteViaOwner ?? role === "admin";
  await verifyFixtureHealth(host, installId, fetcher);
  if (opts.waitForTestHooks) {
    await waitForTestHooksReady(fetcher, origin, hookKey, opts.testHooksWait);
  }
  const plan = fixturePeoplePlan(role, peopleCount);
  if (!inviteViaOwner) {
    for (const person of plan) {
      const seed = await postJson(
        fetcher,
        origin,
        "/__test/session",
        { email: person.email, role: person.role },
        { authorization: `Bearer ${hookKey}` },
      );
      if (seed.status !== 200) {
        const body =
          seed.status === 404 ? await seed.json().catch(() => null) : null;
        const reason = (
          body as { error?: { details?: { reason?: unknown } } } | null
        )?.error?.details?.reason;
        // Only report the session endpoint's documented refusal codes. Bodies can
        // contain private fixture data, and a bare 404 has no single known cause.
        const refusal =
          typeof reason === "string" &&
          [
            "bad_route",
            "bad_input",
            "spaces_blocked",
            "user_refused",
            "grant_refused",
          ].includes(reason)
            ? ` (${reason})`
            : "";
        throw new Error(`/__test/session: HTTP ${seed.status}${refusal}`);
      }
      await seed.body?.cancel();
    }
  }
  const browser = await launch();
  let ownerCookie: string | undefined;
  const signedIn: {
    email: string;
    role: FixtureRole;
    session: Awaited<ReturnType<typeof signInWithEmailCode>>;
  }[] = [];
  try {
    if (inviteViaOwner) {
      const ownerCtx = await browser.newContext({ serviceWorkers: "block" });
      try {
        const ownerPage = await ownerCtx.newPage();
        const ownerSession = await signInWithEmailCode(ownerPage, ownerCtx, {
          host,
          origin,
          email: FIXTURE_OWNER_EMAIL,
          expectedRole: "owner",
          hookKey,
          fetcher,
        });
        ownerCookie = ownerSession.value;
      } finally {
        await ownerCtx.close?.();
      }
      for (const person of plan) {
        await inviteFixturePerson(
          fetcher,
          origin,
          ownerCookie,
          person.email,
          person.role,
        );
      }
    }
    for (const person of plan) {
      const context = await browser.newContext({ serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        const session = await signInWithEmailCode(page, context, {
          host,
          origin,
          email: person.email,
          expectedRole: person.role,
          hookKey,
          fetcher,
        });
        signedIn.push({ email: person.email, role: person.role, session });
      } finally {
        await context.close?.();
      }
    }
  } finally {
    await browser.close();
  }
  const people: FixturePersonSession[] = signedIn.map(
    ({ email, role: r, session }) => ({
      email,
      role: r,
      storageState: writeState({ cookies: [session], origins: [] }, dir),
    }),
  );
  const firstPerson = people[0];
  const firstSignedIn = signedIn[0];
  if (!firstPerson || !firstSignedIn)
    throw new Error("no fixture sessions created");
  const storageState = firstPerson.storageState;
  const primaryCookie = firstSignedIn.session.value;
  const mcpConfigs: string[] = [];
  if (opts.mcp) {
    for (let i = 1; i <= opts.mcp.count; i++) {
      const pat = await mintFixtureMemberPat(
        fetcher,
        origin,
        primaryCookie,
        `fixture-${slug}-agent-${i}`,
        firstSignedIn.email,
        firstSignedIn.role,
      );
      const fileName = `${slug}-${opts.mcp.runId}-agent-${i}.json`;
      const filePath = writeMcpFile(
        opts.mcp.mcpDir,
        fileName,
        fixtureMcpConfig(slug, pat),
      );
      opts.mcp.onWritten?.(fileName);
      mcpConfigs.push(filePath);
    }
  }
  return {
    storageState,
    people,
    mcpConfigs,
    personCookies: signedIn.map((s) => s.session.value),
    ...(ownerCookie === undefined ? {} : { ownerCookie }),
  };
}

/**
 * Seeds the fixture member via /__test/session, discards that hook cookie,
 * signs in through the real email-code browser UI (reading the 8-digit code
 * from /__test/otp/latest), verifies /api/v1/me, and writes a 0600 Playwright
 * storage state file.
 */
export async function fixtureMemberState(
  slug: string,
  installId: string,
  hookKey: string,
  dir: string,
  fetcher: typeof fetch = fetch,
  launch: () => Promise<FixtureBrowser> = launchFixtureBrowser,
): Promise<string> {
  const { storageState } = await fixtureMemberSession(
    slug,
    installId,
    hookKey,
    dir,
    { fetcher, launch },
  );
  return storageState;
}

/** Shares an artifact with one address as the owner's signed-in session. */
async function shareFixtureArtifact(opts: {
  fetcher: typeof fetch;
  origin: string;
  ownerCookie: string;
  artifactId: string;
  email: string;
  role: FixtureShareRole;
}): Promise<void> {
  const res = await opts.fetcher(
    `${opts.origin}/api/v1/artifacts/${encodeURIComponent(opts.artifactId)}/shares`,
    {
      method: "PUT",
      redirect: "error",
      headers: {
        origin: opts.origin,
        "content-type": "application/json",
        cookie: `${COOKIE}=${opts.ownerCookie}`,
        "x-oa-request": "1",
      },
      body: JSON.stringify({ email: opts.email, role: opts.role }),
    },
  );
  if (res.status !== 200 && res.status !== 201)
    throw new Error(`fixture share (${opts.role}): HTTP ${res.status}`);
  const shared = (await res.json().catch(() => null)) as {
    email?: unknown;
    role?: unknown;
  } | null;
  if (shared?.email !== opts.email || shared.role !== opts.role)
    throw new Error(`fixture share (${opts.role}): identity mismatch`);
}

export type FixtureGuestSessionResult = {
  email: string;
  role: "guest";
  storageState: string;
  shareRole: FixtureShareRole;
  artifactId: string;
};

/**
 * Signs the fixture owner in, shares `artifactId` with the guest address at
 * `shareRole` (PUT /api/v1/artifacts/:id/shares), signs the guest in through
 * the real email-code browser UI (reading the 8-digit code from
 * /__test/otp/latest), verifies /api/v1/me reports the guest role, and writes
 * a 0600 Playwright storage state file. The hook key stays in memory.
 */
export async function fixtureGuestSession(
  slug: string,
  installId: string,
  hookKey: string,
  dir: string,
  opts: {
    artifactId: string;
    shareRole?: FixtureShareRole;
    fetcher?: typeof fetch;
    launch?: () => Promise<FixtureBrowser>;
  },
): Promise<FixtureGuestSessionResult> {
  const fetcher = opts.fetcher ?? fetch;
  const launch = opts.launch ?? launchFixtureBrowser;
  const host = fixtureHost(slug);
  const origin = `https://${host}`;
  const artifactId = opts.artifactId;
  if (typeof artifactId !== "string" || artifactId === "")
    throw new Error("--artifact expects a non-empty artifact id");
  const shareRole: FixtureShareRole = opts.shareRole ?? "viewer";
  if (!(FIXTURE_SHARE_ROLES as readonly string[]).includes(shareRole))
    throw new Error("--share-role expects viewer, commenter, or editor");
  await verifyFixtureHealth(host, installId, fetcher);
  const browser = await launch();
  try {
    // The owner has no persisted session cookie: sign in to share.
    const ownerCtx = await browser.newContext({ serviceWorkers: "block" });
    let ownerCookie: string;
    try {
      const ownerPage = await ownerCtx.newPage();
      const ownerSession = await signInWithEmailCode(ownerPage, ownerCtx, {
        host,
        origin,
        email: FIXTURE_OWNER_EMAIL,
        expectedRole: "owner",
        hookKey,
        fetcher,
      });
      ownerCookie = ownerSession.value;
    } finally {
      await ownerCtx.close?.();
    }
    await shareFixtureArtifact({
      fetcher,
      origin,
      ownerCookie,
      artifactId,
      email: FIXTURE_GUEST_EMAIL,
      role: shareRole,
    });
    const guestCtx = await browser.newContext({ serviceWorkers: "block" });
    let guestSession: Awaited<ReturnType<typeof signInWithEmailCode>>;
    try {
      const guestPage = await guestCtx.newPage();
      guestSession = await signInWithEmailCode(guestPage, guestCtx, {
        host,
        origin,
        email: FIXTURE_GUEST_EMAIL,
        expectedRole: "guest",
        hookKey,
        fetcher,
      });
    } finally {
      await guestCtx.close?.();
    }
    const storageState = writeState(
      { cookies: [guestSession], origins: [] },
      dir,
    );
    return {
      email: FIXTURE_GUEST_EMAIL,
      role: "guest",
      storageState,
      shareRole,
      artifactId,
    };
  } finally {
    await browser.close();
  }
}

export type ApproveFixtureBusOptions = {
  /** Reuse an already-verified owner session cookie (legacy shorthand). */
  ownerCookie?: string;
  /** Reuse an already-verified fixture session cookie (owner, person1, or person2). */
  sessionCookie?: string;
  /** Expected approver email (default FIXTURE_OWNER_EMAIL). */
  expectedEmail?: string;
  /** Expected approver role (default "owner"). */
  expectedRole?: "owner" | FixtureRole;
};

/**
 * Signs in as a fixture account (default: test owner; or person1/person2 via
 * `opts`) — reusing an already-verified session cookie when supplied — and
 * approves a pending `oa-bus login` device code at `/bus/approve`.
 */
export async function approveFixtureBusInBrowser(
  slug: string,
  installId: string,
  hookKey: string,
  userCode: string,
  fetcher: typeof fetch = fetch,
  launch: () => Promise<FixtureBrowser> = launchFixtureBrowser,
  opts: ApproveFixtureBusOptions = {},
): Promise<void> {
  if (!USER_CODE_RE.test(userCode))
    throw new Error("expected an XXXX-XXXX bus approval code");
  if (opts.ownerCookie !== undefined && opts.sessionCookie !== undefined)
    throw new Error("pass either ownerCookie or sessionCookie, not both");
  if (opts.ownerCookie !== undefined && opts.ownerCookie === "")
    throw new Error("ownerCookie must be non-empty");
  if (opts.sessionCookie !== undefined && opts.sessionCookie === "")
    throw new Error("sessionCookie must be non-empty");
  const expectedEmail = opts.expectedEmail ?? FIXTURE_OWNER_EMAIL;
  const expectedRole = opts.expectedRole ?? "owner";
  if (
    opts.ownerCookie !== undefined &&
    (expectedEmail !== FIXTURE_OWNER_EMAIL || expectedRole !== "owner")
  )
    throw new Error("ownerCookie is only valid for the fixture owner");
  if (!FIXTURE_APPROVER_EMAILS.includes(expectedEmail))
    throw new Error(
      `expected a fixture account email on ${FIXTURE_TEST_DOMAIN}`,
    );
  if (
    expectedRole !== "owner" &&
    expectedRole !== "admin" &&
    expectedRole !== "member"
  )
    throw new Error("expected owner, admin, or member role for bus approval");
  if ((expectedEmail === FIXTURE_OWNER_EMAIL) !== (expectedRole === "owner"))
    throw new Error("fixture bus approver email/role mismatch");
  if (expectedRole !== "owner" && !opts.sessionCookie)
    throw new Error(
      `non-empty sessionCookie is required to approve bus as ${expectedRole}`,
    );
  const cookie = opts.sessionCookie ?? opts.ownerCookie;
  const host = fixtureHost(slug);
  const origin = `https://${host}`;
  await verifyFixtureHealth(host, installId, fetcher);
  if (cookie) {
    const me = await fetcher(`${origin}/api/v1/me`, {
      redirect: "error",
      headers: { cookie: `${COOKIE}=${cookie}` },
    });
    if (!me.ok)
      throw new Error(`fixture ${expectedRole} readback: HTTP ${me.status}`);
    const { user, auth } = (await me.json()) as {
      user?: { email?: unknown; role?: unknown };
      auth?: { expiresAt?: unknown };
    };
    if (user?.email !== expectedEmail || user.role !== expectedRole)
      throw new Error(`staging ${expectedRole} identity mismatch`);
    if (
      typeof auth?.expiresAt !== "string" ||
      !(Date.parse(auth.expiresAt) > Date.now())
    )
      throw new Error("fixture session expired");
  }
  const browser = await launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    const page = await context.newPage();
    if (cookie) {
      await page.route("**/*", (route) => {
        const req = route.request();
        if (
          req.isNavigationRequest() &&
          req.frame() === page.mainFrame() &&
          new URL(req.url()).origin !== origin
        )
          return route.abort();
        return route.fallback();
      });
      await context.addCookies([
        {
          name: COOKIE,
          value: cookie,
          domain: host,
          path: "/",
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ]);
    } else {
      await signInWithEmailCode(page, context, {
        host,
        origin,
        email: expectedEmail,
        expectedRole,
        hookKey,
        fetcher,
      });
    }
    await page.goto(`${origin}/bus/approve`);
    await page.locator("#code").fill(userCode);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const approveBtn = page.locator(
      'button[type="submit"][name="decision"][value="approve"]',
    );
    await approveBtn.waitFor({ state: "visible", timeout: 15_000 });
    await approveBtn.click();
    await page
      .getByRole("heading", { level: 1, name: "Machine connected" })
      .waitFor({ state: "visible", timeout: 15_000 });
  } finally {
    await browser.close();
  }
}
