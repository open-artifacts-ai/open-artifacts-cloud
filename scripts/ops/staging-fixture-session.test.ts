import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  approveFixtureBusInBrowser,
  FIXTURE_ADMIN_EMAIL,
  FIXTURE_OWNER_EMAIL,
  FIXTURE_SECOND_MEMBER_EMAIL,
  fetchLatestOtp,
  fixtureHost,
  fixtureMcpConfig,
  fixtureMemberSession,
  fixtureMemberState,
  fixturePeoplePlan,
  parseBusPinFromLlms,
  waitForTestHooksReady,
} from "./staging-fixture-session.ts";
import { COOKIE, EMAIL } from "./staging-test-member.ts";

it.each(["rl-agents", "rl-a", "t-a.example", "t-X", "t-a/b", "t-"])(
  "rejects non-fixture slug %s before a request",
  (slug) => {
    expect(() => fixtureHost(slug)).toThrow();
  },
);

it.each([
  { testHooks: false, installId: "mine" },
  { testHooks: true, installId: "another" },
])(
  "checks the provisioned identity before sending credentials",
  async (target) => {
    const fetcher = vi.fn(async () => Response.json({ ok: true, ...target }));
    await expect(
      fixtureMemberState("t-new", "mine", "key", "unused", fetcher),
    ).rejects.toThrow("fixture identity mismatch");
    expect(fetcher.mock.calls).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledWith(
      "https://t-new.open-artifacts-staging.app/healthz",
      { redirect: "error" },
    );
  },
);

it.each([
  ["user_refused", " (user_refused)"],
  ["private fixture detail", ""],
  [null, ""],
])(
  "reports only a documented session refusal and never repeats the write",
  async (reason, suffix) => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ ok: true, installId: "mine", testHooks: true }),
      )
      .mockResolvedValueOnce(
        Response.json({ error: { details: { reason } } }, { status: 404 }),
      );
    await expect(
      fixtureMemberState("t-new", "mine", "key", "unused", fetcher),
    ).rejects.toEqual(new Error(`/__test/session: HTTP 404${suffix}`));
    expect(fetcher).toHaveBeenCalledTimes(2);
  },
);

it("parses the exact bus release version and integrity from /llms.txt", () => {
  const llms = [
    "```sh",
    'tmp=$(mktemp -d) && cd "$tmp" &&',
    "npm install --ignore-scripts --registry https://registry.npmjs.org @open-artifacts/bus@0.12.3 &&",
    'node -e \'const l=require("./package-lock.json").packages||{};const k=Object.keys(l).filter(x=>x!=="");const p=l["node_modules/@open-artifacts/bus"];const ok=k.length===1&&p&&p.version==="0.12.3"&&p.integrity==="sha512-abcDEF123+/==";process.exit(ok?0:1)\'',
    "```",
  ].join("\n");
  expect(parseBusPinFromLlms(llms)).toEqual({
    version: "0.12.3",
    integrity: "sha512-abcDEF123+/==",
  });
  expect(() => parseBusPinFromLlms("no verified release")).toThrow(
    "no verified @open-artifacts/bus pin",
  );
});

it("refuses malformed bus approval codes before any network call", async () => {
  const fetcher = vi.fn();
  for (const bad of ["", "abcd-1234", "ABCD1234", "ABCD-12345"])
    await expect(
      approveFixtureBusInBrowser("t-new", "mine", "key", bad, fetcher),
    ).rejects.toThrow("XXXX-XXXX");
  expect(fetcher).not.toHaveBeenCalled();
});

it("builds MCP configs in staging-test-member mcpServers shape for t-* slugs only", () => {
  expect(fixtureMcpConfig("t-push", "oa_pat_secret")).toEqual({
    mcpServers: {
      "oa-t-push": {
        type: "http",
        url: "https://t-push.open-artifacts-staging.app/mcp",
        headers: { Authorization: "Bearer oa_pat_secret" },
      },
    },
  });
  expect(() => fixtureMcpConfig("rl-agents", "oa_pat_secret")).toThrow();
});

it("validates --mcp count and runId before any network call", async () => {
  const fetcher = vi.fn();
  await expect(
    fixtureMemberSession("t-new", "mine", "key", "unused", {
      fetcher,
      mcp: { count: 3 as 1, mcpDir: "unused", runId: "123" },
    }),
  ).rejects.toThrow("--mcp expects 1 or 2");
  await expect(
    fixtureMemberSession("t-new", "mine", "key", "unused", {
      fetcher,
      mcp: { count: 1, mcpDir: "unused", runId: "not-a-run" },
    }),
  ).rejects.toThrow("not a number");
  expect(fetcher).not.toHaveBeenCalled();
});

it("validates --people count before any network call", async () => {
  const fetcher = vi.fn();
  for (const bad of [0, 3] as unknown as (1 | 2)[]) {
    await expect(
      fixtureMemberSession("t-new", "mine", "key", "unused", {
        fetcher,
        people: bad,
      }),
    ).rejects.toThrow("--people expects 1 or 2");
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("signs in 2 real members through separate browser contexts and writes two distinct 0600 storageState files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-fix-p2-"));
  const seededEmails: string[] = [];
  const otpEmails: string[] = [];
  const host = "t-two.open-artifacts-staging.app";
  const origin = `https://${host}`;
  const codes = new Map<string, string>([
    [EMAIL, "11112222"],
    [FIXTURE_SECOND_MEMBER_EMAIL, "33334444"],
  ]);
  const cookiesByEmail = new Map<string, string>([
    [EMAIL, "sess-member-1"],
    [FIXTURE_SECOND_MEMBER_EMAIL, "sess-member-2"],
  ]);
  const emailByCookie = new Map<string, string>([
    ["sess-member-1", EMAIL],
    ["sess-member-2", FIXTURE_SECOND_MEMBER_EMAIL],
  ]);

  const fetcher = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${origin}/healthz`) {
        return Response.json({
          ok: true,
          testHooks: true,
          installId: "itwo00001234",
        });
      }
      if (url === `${origin}/__test/session`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email: string;
          role: string;
        };
        expect(body.role).toBe("member");
        seededEmails.push(body.email);
        return Response.json({ cookie: "discard-hook-cookie" });
      }
      if (url === `${origin}/__test/otp/latest`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email: string;
        };
        otpEmails.push(body.email);
        return Response.json({ code: codes.get(body.email) });
      }
      if (url === `${origin}/api/v1/me`) {
        const cookieHdr = new Headers(init?.headers).get("cookie") ?? "";
        const val = cookieHdr.replace(`${COOKIE}=`, "");
        const email = emailByCookie.get(val);
        return Response.json({
          user: { email, role: "member" },
          auth: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  );

  const contextsCreated: number[] = [];
  const contextsClosed: number[] = [];
  const browserClose = vi.fn(async () => {});
  const launch = vi.fn(async () => ({
    close: browserClose,
    newContext: vi.fn(async () => {
      const idx = contextsCreated.length + 1;
      contextsCreated.push(idx);
      let typedEmail = "";
      let typedCode = "";
      return {
        close: vi.fn(async () => {
          contextsClosed.push(idx);
        }),
        storageState: vi.fn(async () => ({
          cookies: [
            {
              name: COOKIE,
              value: cookiesByEmail.get(typedEmail) ?? "",
              domain: host,
              path: "/",
              expires: Math.floor(Date.now() / 1000) + 3600,
              httpOnly: true,
              secure: true,
              sameSite: "Lax" as const,
            },
          ],
          origins: [],
        })),
        newPage: vi.fn(async () => ({
          mainFrame: () => ({}),
          route: vi.fn(async () => {}),
          goto: vi.fn(async () => {}),
          locator: (sel: string) => ({
            count: async () => 0,
            fill: async (val: string) => {
              if (sel.includes("email")) typedEmail = val;
              if (sel.includes("one-time-code")) typedCode = val;
            },
          }),
          waitForFunction: vi.fn(async () => {}),
          waitForResponse: vi.fn(
            async (
              pred: (r: {
                url: () => string;
                request: () => { method: () => string };
              }) => boolean,
            ) => {
              const isReq = pred({
                url: () => `${origin}/auth/code/request`,
                request: () => ({ method: () => "POST" }),
              });
              if (isReq) return { status: () => 202, ok: () => true };
              expect(typedCode).toBe(codes.get(typedEmail));
              return { status: () => 200, ok: () => true };
            },
          ),
          getByRole: (role: string, { name }: { name: RegExp }) => ({
            click: vi.fn(async () => {
              if (!typedCode) return;
              expect(role).toBe("button");
              // The helper runs against both pinned and current releases.
              expect(idx === 1 ? "Verify" : "Log in").toMatch(name);
              expect("Log in with Google").not.toMatch(name);
              expect("Log in with GitHub").not.toMatch(name);
            }),
          }),
        })),
      };
    }),
  }));

  try {
    const res = await fixtureMemberSession(
      "t-two",
      "itwo00001234",
      "hk-two",
      dir,
      { fetcher, launch: launch as never, people: 2 },
    );
    expect(seededEmails).toEqual([EMAIL, FIXTURE_SECOND_MEMBER_EMAIL]);
    expect(otpEmails).toEqual([EMAIL, FIXTURE_SECOND_MEMBER_EMAIL]);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(contextsCreated).toEqual([1, 2]);
    expect(contextsClosed).toEqual([1, 2]);
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(res.people).toHaveLength(2);
    expect(res.people?.[0]).toMatchObject({ email: EMAIL, role: "member" });
    expect(res.people?.[1]).toMatchObject({
      email: FIXTURE_SECOND_MEMBER_EMAIL,
      role: "member",
    });
    expect(res.personCookies).toEqual(["sess-member-1", "sess-member-2"]);
    expect(res.storageState).toBe(res.people?.[0]?.storageState);
    expect(res.people?.[0]?.storageState).not.toBe(
      res.people?.[1]?.storageState,
    );
    for (const [idx, p] of (res.people ?? []).entries()) {
      expect(existsSync(p.storageState)).toBe(true);
      expect(statSync(p.storageState).mode & 0o777).toBe(0o600);
      const state = JSON.parse(readFileSync(p.storageState, "utf8")) as {
        cookies: { value: string }[];
      };
      expect(state.cookies[0]?.value).toBe(`sess-member-${idx + 1}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("validates --role before any network call and plans real fixture accounts", async () => {
  const fetcher = vi.fn();
  for (const bad of ["owner", "guest", ""] as unknown as (
    | "member"
    | "admin"
  )[]) {
    await expect(
      fixtureMemberSession("t-new", "mine", "key", "unused", {
        fetcher,
        role: bad,
      }),
    ).rejects.toThrow("--role expects member or admin");
  }
  expect(fetcher).not.toHaveBeenCalled();

  expect(fixturePeoplePlan("member", 1)).toEqual([
    { email: EMAIL, role: "member" },
  ]);
  expect(fixturePeoplePlan("member", 2)).toEqual([
    { email: EMAIL, role: "member" },
    { email: FIXTURE_SECOND_MEMBER_EMAIL, role: "member" },
  ]);
  expect(fixturePeoplePlan("admin", 1)).toEqual([
    { email: FIXTURE_ADMIN_EMAIL, role: "admin" },
  ]);
  expect(fixturePeoplePlan("admin", 2)).toEqual([
    { email: FIXTURE_ADMIN_EMAIL, role: "admin" },
    { email: EMAIL, role: "member" },
  ]);
});

it("invites admin (+ optional member) via real owner email-code login and POST /api/v1/members without /__test/session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-fix-adm-"));
  const mcpDir = mkdtempSync(join(tmpdir(), "oa-fix-adm-mcp-"));
  const invites: { email: string; role: string }[] = [];
  const otpEmails: string[] = [];
  const host = "t-adm.open-artifacts-staging.app";
  const origin = `https://${host}`;
  const codes = new Map<string, string>([
    [FIXTURE_OWNER_EMAIL, "00001111"],
    [FIXTURE_ADMIN_EMAIL, "22223333"],
    [EMAIL, "44445555"],
  ]);
  const cookiesByEmail = new Map<string, string>([
    [FIXTURE_OWNER_EMAIL, "sess-owner"],
    [FIXTURE_ADMIN_EMAIL, "sess-admin"],
    [EMAIL, "sess-member"],
  ]);
  const identityByCookie = new Map<string, { email: string; role: string }>([
    ["sess-owner", { email: FIXTURE_OWNER_EMAIL, role: "owner" }],
    ["sess-admin", { email: FIXTURE_ADMIN_EMAIL, role: "admin" }],
    ["sess-member", { email: EMAIL, role: "member" }],
  ]);

  const fetcher = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === `${origin}/healthz`) {
        return Response.json({
          ok: true,
          testHooks: true,
          installId: "iadm00001234",
        });
      }
      if (url === `${origin}/__test/session`) {
        throw new Error(
          "/__test/session must not be called for owner-invited sessions",
        );
      }
      if (url === `${origin}/__test/otp/latest`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email: string;
        };
        otpEmails.push(body.email);
        return Response.json({ code: codes.get(body.email) });
      }
      if (url === `${origin}/api/v1/members`) {
        expect(init?.method).toBe("POST");
        expect(headers.get("cookie")).toBe(`${COOKIE}=sess-owner`);
        expect(headers.get("x-oa-request")).toBe("1");
        expect(headers.get("origin")).toBe(origin);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email: string;
          role: string;
        };
        invites.push(body);
        return Response.json(
          { id: `u_${invites.length}`, email: body.email, role: body.role },
          { status: 201 },
        );
      }
      if (url === `${origin}/api/v1/tokens`) {
        expect(headers.get("cookie")).toBe(`${COOKIE}=sess-admin`);
        expect(headers.get("x-oa-request")).toBe("1");
        return Response.json(
          { id: "tok_adm_1", token: "oa_pat_admin_1" },
          { status: 201 },
        );
      }
      if (url === `${origin}/api/v1/me`) {
        const auth = headers.get("authorization");
        if (auth === "Bearer oa_pat_admin_1") {
          return Response.json({
            user: { email: FIXTURE_ADMIN_EMAIL, role: "admin" },
            auth: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
          });
        }
        const cookieVal = (headers.get("cookie") ?? "").replace(
          `${COOKIE}=`,
          "",
        );
        const ident = identityByCookie.get(cookieVal);
        return Response.json({
          user: ident,
          auth: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  );

  const contextsCreated: number[] = [];
  const contextsClosed: number[] = [];
  const browserClose = vi.fn(async () => {});
  const launch = vi.fn(async () => ({
    close: browserClose,
    newContext: vi.fn(async () => {
      const idx = contextsCreated.length + 1;
      contextsCreated.push(idx);
      let typedEmail = "";
      let typedCode = "";
      return {
        close: vi.fn(async () => {
          contextsClosed.push(idx);
        }),
        storageState: vi.fn(async () => ({
          cookies: [
            {
              name: COOKIE,
              value: cookiesByEmail.get(typedEmail) ?? "",
              domain: host,
              path: "/",
              expires: Math.floor(Date.now() / 1000) + 3600,
              httpOnly: true,
              secure: true,
              sameSite: "Lax" as const,
            },
          ],
          origins: [],
        })),
        newPage: vi.fn(async () => ({
          mainFrame: () => ({}),
          route: vi.fn(async () => {}),
          goto: vi.fn(async () => {}),
          locator: (sel: string) => ({
            count: async () => 0,
            fill: async (val: string) => {
              if (sel.includes("email")) typedEmail = val;
              if (sel.includes("one-time-code")) typedCode = val;
            },
          }),
          waitForFunction: vi.fn(async () => {}),
          waitForResponse: vi.fn(
            async (
              pred: (r: {
                url: () => string;
                request: () => { method: () => string };
              }) => boolean,
            ) => {
              const isReq = pred({
                url: () => `${origin}/auth/code/request`,
                request: () => ({ method: () => "POST" }),
              });
              if (isReq) return { status: () => 202, ok: () => true };
              expect(typedCode).toBe(codes.get(typedEmail));
              return { status: () => 200, ok: () => true };
            },
          ),
          getByRole: () => ({
            click: vi.fn(async () => {}),
          }),
        })),
      };
    }),
  }));

  try {
    const res = await fixtureMemberSession(
      "t-adm",
      "iadm00001234",
      "hk-adm",
      dir,
      {
        fetcher,
        launch: launch as never,
        role: "admin",
        people: 2,
        mcp: { count: 1, mcpDir, runId: "88001" },
      },
    );
    expect(invites).toEqual([
      { email: FIXTURE_ADMIN_EMAIL, role: "admin" },
      { email: EMAIL, role: "member" },
    ]);
    expect(otpEmails).toEqual([
      FIXTURE_OWNER_EMAIL,
      FIXTURE_ADMIN_EMAIL,
      EMAIL,
    ]);
    expect(contextsCreated).toEqual([1, 2, 3]);
    expect(contextsClosed).toEqual([1, 2, 3]);
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(res.ownerCookie).toBe("sess-owner");
    expect(res.personCookies).toEqual(["sess-admin", "sess-member"]);
    expect(res.people).toHaveLength(2);
    expect(res.people?.[0]).toMatchObject({
      email: FIXTURE_ADMIN_EMAIL,
      role: "admin",
    });
    expect(res.people?.[1]).toMatchObject({
      email: EMAIL,
      role: "member",
    });
    expect(res.storageState).toBe(res.people?.[0]?.storageState);
    expect(res.mcpConfigs).toHaveLength(1);
    expect(
      JSON.parse(readFileSync(res.mcpConfigs[0] as string, "utf8")),
    ).toEqual(fixtureMcpConfig("t-adm", "oa_pat_admin_1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(mcpDir, { recursive: true, force: true });
  }
});

it("invites member via owner when inviteViaOwner is true (--no-domains default member)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-fix-nd-"));
  const invites: { email: string; role: string }[] = [];
  const host = "t-nd.open-artifacts-staging.app";
  const origin = `https://${host}`;
  const fetcher = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === `${origin}/healthz`)
        return Response.json({
          ok: true,
          testHooks: true,
          installId: "ind000001234",
        });
      if (url === `${origin}/__test/session`)
        throw new Error("/__test/session must not be called");
      if (url === `${origin}/__test/otp/latest`)
        return Response.json({ code: "12341234" });
      if (url === `${origin}/api/v1/members`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email: string;
          role: string;
        };
        invites.push(body);
        return Response.json({ id: "u_1", ...body }, { status: 201 });
      }
      if (url === `${origin}/api/v1/me`) {
        const val = (headers.get("cookie") ?? "").replace(`${COOKIE}=`, "");
        return Response.json({
          user:
            val === "owner-c"
              ? { email: FIXTURE_OWNER_EMAIL, role: "owner" }
              : { email: EMAIL, role: "member" },
          auth: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  );
  const launch = vi.fn(async () => ({
    close: vi.fn(async () => {}),
    newContext: vi.fn(async () => {
      let typedEmail = "";
      return {
        close: vi.fn(async () => {}),
        storageState: vi.fn(async () => ({
          cookies: [
            {
              name: COOKIE,
              value:
                typedEmail === FIXTURE_OWNER_EMAIL ? "owner-c" : "member-c",
              domain: host,
              path: "/",
              expires: Math.floor(Date.now() / 1000) + 3600,
              httpOnly: true,
              secure: true,
              sameSite: "Lax" as const,
            },
          ],
          origins: [],
        })),
        newPage: vi.fn(async () => ({
          mainFrame: () => ({}),
          route: vi.fn(async () => {}),
          goto: vi.fn(async () => {}),
          locator: (sel: string) => ({
            count: async () => 0,
            fill: async (val: string) => {
              if (sel.includes("email")) typedEmail = val;
            },
          }),
          waitForFunction: vi.fn(async () => {}),
          waitForResponse: vi.fn(async () => ({
            status: () => 202,
            ok: () => true,
          })),
          getByRole: () => ({ click: vi.fn(async () => {}) }),
        })),
      };
    }),
  }));
  try {
    const res = await fixtureMemberSession(
      "t-nd",
      "ind000001234",
      "hk-nd",
      dir,
      {
        fetcher,
        launch: launch as never,
        role: "member",
        inviteViaOwner: true,
      },
    );
    expect(invites).toEqual([{ email: EMAIL, role: "member" }]);
    expect(res.ownerCookie).toBe("owner-c");
    expect(res.people).toEqual([
      { email: EMAIL, role: "member", storageState: res.storageState },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reuses ownerCookie in approveFixtureBusInBrowser without a second owner OTP, and refuses non-owner cookies", async () => {
  const host = "t-reuse.open-artifacts-staging.app";
  const origin = `https://${host}`;
  const visited: string[] = [];
  const addedCookies: unknown[] = [];
  const fetcher = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === `${origin}/healthz`)
        return Response.json({
          ok: true,
          testHooks: true,
          installId: "ireuse001234",
        });
      if (url === `${origin}/api/v1/me`) {
        const val = (headers.get("cookie") ?? "").replace(`${COOKIE}=`, "");
        return Response.json({
          user:
            val === "owner-sess"
              ? { email: FIXTURE_OWNER_EMAIL, role: "owner" }
              : { email: FIXTURE_ADMIN_EMAIL, role: "admin" },
          auth: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  );
  const launch = vi.fn(async () => ({
    close: vi.fn(async () => {}),
    newContext: vi.fn(async () => ({
      addCookies: vi.fn(async (cookies: unknown[]) => {
        addedCookies.push(...cookies);
      }),
      newPage: vi.fn(async () => ({
        mainFrame: () => ({}),
        route: vi.fn(async () => {}),
        goto: vi.fn(async (u: string) => {
          visited.push(u);
        }),
        locator: () => ({
          fill: vi.fn(async () => {}),
          waitFor: vi.fn(async () => {}),
          click: vi.fn(async () => {}),
        }),
        getByRole: () => ({
          click: vi.fn(async () => {}),
          waitFor: vi.fn(async () => {}),
        }),
      })),
    })),
  }));

  await approveFixtureBusInBrowser(
    "t-reuse",
    "ireuse001234",
    "hk",
    "AB12-CD34",
    fetcher,
    launch as never,
    { ownerCookie: "owner-sess" },
  );
  expect(visited).toEqual([`${origin}/bus/approve`]);
  expect(addedCookies).toEqual([
    expect.objectContaining({
      name: COOKIE,
      value: "owner-sess",
      domain: host,
      httpOnly: true,
      secure: true,
    }),
  ]);

  await expect(
    approveFixtureBusInBrowser(
      "t-reuse",
      "ireuse001234",
      "hk",
      "AB12-CD34",
      fetcher,
      launch as never,
      { ownerCookie: "admin-sess" },
    ),
  ).rejects.toThrow("staging owner identity mismatch");
});

it("approves bus as a signed-in member/admin via sessionCookie without a second OTP and validates approver identity", async () => {
  const host = "t-busas.open-artifacts-staging.app";
  const origin = `https://${host}`;
  const visited: string[] = [];
  const addedCookies: unknown[] = [];
  const fetcher = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === `${origin}/healthz`)
        return Response.json({
          ok: true,
          testHooks: true,
          installId: "ibusas001234",
        });
      if (url === `${origin}/api/v1/me`) {
        const val = (headers.get("cookie") ?? "").replace(`${COOKIE}=`, "");
        const ident =
          val === "p2-sess"
            ? { email: FIXTURE_SECOND_MEMBER_EMAIL, role: "member" }
            : val === "adm-sess"
              ? { email: FIXTURE_ADMIN_EMAIL, role: "admin" }
              : { email: EMAIL, role: "member" };
        return Response.json({
          user: ident,
          auth: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  );
  const launch = vi.fn(async () => ({
    close: vi.fn(async () => {}),
    newContext: vi.fn(async () => ({
      addCookies: vi.fn(async (cookies: unknown[]) => {
        addedCookies.push(...cookies);
      }),
      newPage: vi.fn(async () => ({
        mainFrame: () => ({}),
        route: vi.fn(async () => {}),
        goto: vi.fn(async (u: string) => {
          visited.push(u);
        }),
        locator: () => ({
          fill: vi.fn(async () => {}),
          waitFor: vi.fn(async () => {}),
          click: vi.fn(async () => {}),
        }),
        getByRole: () => ({
          click: vi.fn(async () => {}),
          waitFor: vi.fn(async () => {}),
        }),
      })),
    })),
  }));

  await approveFixtureBusInBrowser(
    "t-busas",
    "ibusas001234",
    "hk",
    "AB12-CD34",
    fetcher,
    launch as never,
    {
      sessionCookie: "p2-sess",
      expectedEmail: FIXTURE_SECOND_MEMBER_EMAIL,
      expectedRole: "member",
    },
  );
  expect(visited).toEqual([`${origin}/bus/approve`]);
  expect(addedCookies).toEqual([
    expect.objectContaining({
      name: COOKIE,
      value: "p2-sess",
      domain: host,
      httpOnly: true,
      secure: true,
    }),
  ]);

  await approveFixtureBusInBrowser(
    "t-busas",
    "ibusas001234",
    "hk",
    "CD34-EF56",
    fetcher,
    launch as never,
    {
      sessionCookie: "adm-sess",
      expectedEmail: FIXTURE_ADMIN_EMAIL,
      expectedRole: "admin",
    },
  );

  // Refuses mismatched member cookie on /api/v1/me readback.
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      fetcher,
      launch as never,
      {
        sessionCookie: "p1-sess",
        expectedEmail: FIXTURE_SECOND_MEMBER_EMAIL,
        expectedRole: "member",
      },
    ),
  ).rejects.toThrow("staging member identity mismatch");

  // Refuses invalid option combinations (including absent or empty member cookies)
  // before any network call or browser sign-in.
  const noFetch = vi.fn();
  const noLaunch = vi.fn();
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      noFetch,
      noLaunch as never,
      { ownerCookie: "a", sessionCookie: "b" },
    ),
  ).rejects.toThrow("not both");
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      noFetch,
      noLaunch as never,
      { ownerCookie: "" },
    ),
  ).rejects.toThrow("ownerCookie must be non-empty");
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      noFetch,
      noLaunch as never,
      { sessionCookie: "" },
    ),
  ).rejects.toThrow("sessionCookie must be non-empty");
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      noFetch,
      noLaunch as never,
      {
        expectedEmail: FIXTURE_SECOND_MEMBER_EMAIL,
        expectedRole: "member",
      },
    ),
  ).rejects.toThrow("non-empty sessionCookie is required");
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      noFetch,
      noLaunch as never,
      {
        sessionCookie: "",
        expectedEmail: FIXTURE_SECOND_MEMBER_EMAIL,
        expectedRole: "member",
      },
    ),
  ).rejects.toThrow("sessionCookie must be non-empty");
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      noFetch,
      noLaunch as never,
      {
        expectedEmail: FIXTURE_ADMIN_EMAIL,
        expectedRole: "admin",
      },
    ),
  ).rejects.toThrow("non-empty sessionCookie is required");
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      noFetch,
      noLaunch as never,
      {
        ownerCookie: "a",
        expectedEmail: FIXTURE_SECOND_MEMBER_EMAIL,
        expectedRole: "member",
      },
    ),
  ).rejects.toThrow("ownerCookie");
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      noFetch,
      noLaunch as never,
      {
        sessionCookie: "p2-sess",
        expectedEmail: "stranger@example.com",
        expectedRole: "member",
      },
    ),
  ).rejects.toThrow("fixture account email");
  await expect(
    approveFixtureBusInBrowser(
      "t-busas",
      "ibusas001234",
      "hk",
      "AB12-CD34",
      noFetch,
      noLaunch as never,
      {
        sessionCookie: "p2-sess",
        expectedEmail: FIXTURE_SECOND_MEMBER_EMAIL,
        expectedRole: "owner",
      },
    ),
  ).rejects.toThrow("email/role mismatch");
  expect(noFetch).not.toHaveBeenCalled();
  expect(noLaunch).not.toHaveBeenCalled();
});

it("fetchLatestOtp surfaces structured error.code, details.reason, and details.outcome without leaking secrets or OTP codes", async () => {
  const origin = "https://t-err.open-artifacts-staging.app";
  const email = "agent-member@oa-redline-a.fyi";
  const delay = vi.fn(async () => {});

  // Structured 404 with non-no_code reason fails immediately with code & reason.
  const badInputFetcher = vi.fn(async () =>
    Response.json(
      {
        error: {
          code: "not_found",
          message: "raw secret message Bearer oa_hk_supersecret 12345678",
          details: { reason: "bad_input", outcome: "ineligible" },
        },
        code: "87654321",
        token: "oa_pat_leaked_token",
        secret: "do-not-leak-me",
      },
      { status: 404 },
    ),
  );
  let thrown = "";
  try {
    await fetchLatestOtp(badInputFetcher, origin, email, "hk-secret", {
      delay,
    });
  } catch (e) {
    thrown = e instanceof Error ? e.message : String(e);
  }
  expect(thrown).toBe(
    "/__test/otp/latest: HTTP 404 (code=not_found, reason=bad_input, outcome=ineligible)",
  );
  expect(thrown).not.toContain("87654321");
  expect(thrown).not.toContain("12345678");
  expect(thrown).not.toContain("oa_pat_leaked_token");
  expect(thrown).not.toContain("oa_hk_supersecret");
  expect(thrown).not.toContain("do-not-leak-me");
  expect(badInputFetcher).toHaveBeenCalledTimes(1);
  expect(delay).not.toHaveBeenCalled();

  // Rejects unsafe/secret-looking values even if stuffed into error.code / reason / outcome.
  const poisonedFetcher = vi.fn(async () =>
    Response.json(
      {
        error: {
          code: "oa_pat_secret_in_code",
          details: {
            reason: "otp_12345678",
            outcome: "deadbeef01",
          },
        },
      },
      { status: 500 },
    ),
  );
  await expect(
    fetchLatestOtp(poisonedFetcher, origin, email, "hk-secret", { delay }),
  ).rejects.toThrow(/^\/__test\/otp\/latest: HTTP 500$/);

  // Non-2xx (e.g. 429) surfaces structured error.code and details.reason.
  const rateLimitedFetcher = vi.fn(async () =>
    Response.json(
      {
        error: {
          code: "rate_limited",
          details: { reason: "too_many_requests" },
        },
      },
      { status: 429 },
    ),
  );
  await expect(
    fetchLatestOtp(rateLimitedFetcher, origin, email, "hk-secret", { delay }),
  ).rejects.toThrow(
    "/__test/otp/latest: HTTP 429 (code=rate_limited, reason=too_many_requests)",
  );
  expect(rateLimitedFetcher).toHaveBeenCalledTimes(1);
});

it("fetchLatestOtp retries transient bare 404s and 503s with bounded backoff before failing with structured code", async () => {
  const origin = "https://t-cold.open-artifacts-staging.app";
  const email = "agent-member@oa-redline-a.fyi";
  const delays: number[] = [];
  const delay = vi.fn(async (ms: number) => {
    delays.push(ms);
  });

  // Cold deploy: bare 404 (no details.reason), then 503, then 200 with code.
  const recoveringFetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: "not_found", message: "Not found" } },
        { status: 404 },
      ),
    )
    .mockResolvedValueOnce(new Response("booting", { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ code: "12345678" }, { status: 200 }),
    );
  await expect(
    fetchLatestOtp(recoveringFetcher, origin, email, "hk-secret", {
      delay,
      baseDelayMs: 100,
    }),
  ).resolves.toBe("12345678");
  expect(recoveringFetcher).toHaveBeenCalledTimes(3);
  expect(delays).toEqual([100, 200]);

  // Persistent bare 404 exhausts bounded attempts and surfaces error.code.
  delays.length = 0;
  const persistent404 = vi.fn(async () =>
    Response.json(
      { error: { code: "not_found", message: "Not found" } },
      { status: 404 },
    ),
  );
  await expect(
    fetchLatestOtp(persistent404, origin, email, "hk-secret", {
      delay,
      maxAttempts: 3,
      baseDelayMs: 50,
    }),
  ).rejects.toThrow("/__test/otp/latest: HTTP 404 (code=not_found)");
  expect(persistent404).toHaveBeenCalledTimes(3);
  expect(delays).toEqual([50, 100]);
});

it("waitForTestHooksReady retries bare 404 until /__test/ accepts the hook key, and fails clearly when never ready", async () => {
  const origin = "https://t-ready.open-artifacts-staging.app";
  const delays: number[] = [];
  const delay = vi.fn(async (ms: number) => {
    delays.push(ms);
  });

  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: "not_found", message: "Not found" } },
        { status: 404 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: "not_found",
            details: { reason: "no_code", outcome: "none" },
          },
        },
        { status: 404 },
      ),
    );
  await expect(
    waitForTestHooksReady(fetcher, origin, "hk-secret", {
      delay,
      baseDelayMs: 100,
    }),
  ).resolves.toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(delays).toEqual([100]);

  // Non-no_code explicit 404 reasons (e.g. bad_route, bad_input) fail fast without retrying.
  delays.length = 0;
  for (const reason of ["bad_route", "bad_input"]) {
    const badReasonFetcher = vi.fn(async () =>
      Response.json(
        { error: { code: "not_found", details: { reason } } },
        { status: 404 },
      ),
    );
    await expect(
      waitForTestHooksReady(badReasonFetcher, origin, "hk-secret", {
        delay,
        maxAttempts: 3,
        baseDelayMs: 50,
      }),
    ).rejects.toThrow(
      `/__test/otp/latest: HTTP 404 (code=not_found, reason=${reason})`,
    );
    expect(badReasonFetcher).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  }

  // Never ready -> fails clearly with attempt count and error.code.
  delays.length = 0;
  const stuckFetcher = vi.fn(async () =>
    Response.json(
      { error: { code: "not_found", message: "raw hidden text" } },
      { status: 404 },
    ),
  );
  await expect(
    waitForTestHooksReady(stuckFetcher, origin, "hk-secret", {
      delay,
      maxAttempts: 3,
      baseDelayMs: 50,
    }),
  ).rejects.toThrow(
    "/__test/ routes not ready after 3 attempts: /__test/otp/latest: HTTP 404 (code=not_found)",
  );
  expect(stuckFetcher).toHaveBeenCalledTimes(3);
  expect(delays).toEqual([50, 100]);
});
