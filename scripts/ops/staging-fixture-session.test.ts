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
  FIXTURE_SECOND_MEMBER_EMAIL,
  fixtureHost,
  fixtureMcpConfig,
  fixtureMemberSession,
  fixtureMemberState,
  parseBusPinFromLlms,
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
          getByRole: () => ({
            click: vi.fn(async () => {}),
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
