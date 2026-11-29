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

async function fetchLatestOtp(
  fetcher: typeof fetch,
  origin: string,
  email: string,
  hookKey: string,
): Promise<string> {
  const hook = { authorization: `Bearer ${hookKey}` };
  for (let attempt = 0; attempt < OTP_MAX_ATTEMPTS; attempt++) {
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
    if (res.status === 404) {
      const body = (await res.json().catch(() => null)) as {
        error?: { details?: { reason?: unknown; outcome?: unknown } };
      } | null;
      if (
        body?.error?.details?.reason === "no_code" &&
        body.error.details.outcome === "pending"
      )
        continue;
    }
    throw new Error(`/__test/otp/latest: HTTP ${res.status}`);
  }
  throw new Error("staging fixture code remained pending");
}

async function signInWithEmailCode(
  page: FixtureBrowserPage,
  context: Awaited<ReturnType<FixtureBrowser["newContext"]>>,
  opts: {
    host: string;
    origin: string;
    email: string;
    expectedRole: "member" | "admin" | "owner";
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
