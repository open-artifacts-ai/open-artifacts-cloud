import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

import {
  approveFixtureBusInBrowser,
  FIXTURE_ADMIN_EMAIL,
  FIXTURE_OWNER_EMAIL,
  fixtureHost,
  fixtureMemberSession,
  fixtureMemberState,
} from "../../../scripts/ops/staging-fixture-session.ts";
import { COOKIE, EMAIL } from "../../../scripts/ops/staging-test-member.ts";

test("writes the verified email-code cookie for only the requested fixture (trial Email me a code UI)", async ({
  browser,
}) => {
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const host = fixtureHost("t-new");
  const calls: string[] = [];
  const fetcher = async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    expect(u.host).toBe(host);
    expect(init?.redirect).toBe("error");
    calls.push(u.pathname);
    const headers = new Headers(init?.headers);
    expect(headers.has("authorization")).toBe(
      u.pathname.startsWith("/__test/"),
    );
    switch (u.pathname) {
      case "/healthz":
        return Response.json({
          ok: true,
          testHooks: true,
          installId: "fixture-id",
        });
      case "/__test/session":
        return Response.json({ cookie: "discard" });
      case "/__test/otp/latest":
        return Response.json({ code: "12345678" });
      case "/api/v1/me":
        expect(headers.get("cookie")).toBe(`${COOKIE}=verified`);
        return Response.json({
          user: { email: EMAIL, role: "member" },
          auth: { expiresAt },
        });
      default:
        throw new Error(u.pathname);
    }
  };
  const launch = async () => ({
    close: async () => {},
    newContext: async (options: Parameters<typeof browser.newContext>[0]) => {
      const ctx = await browser.newContext(options);
      await ctx.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        expect(url.host).toBe(host);
        if (url.pathname === "/sign-in") {
          return route.fulfill({
            contentType: "text/html",
            body: `
            <form><input autocomplete="email"><button>Email me a code</button></form>
            <form hidden><input autocomplete="one-time-code"><button>Verify</button></form>
            <script>
            document.forms[0].onsubmit=async e=>{
              e.preventDefault();
              await fetch('/auth/code/request',{method:'POST',body:document.forms[0].elements[0].value});
              document.forms[1].hidden=false;
            };
            document.forms[1].onsubmit=async e=>{
              e.preventDefault();
              await fetch('/auth/code/verify',{method:'POST',body:document.forms[1].elements[0].value});
            };
            </script>`,
          });
        }
        if (url.pathname === "/auth/code/request") {
          expect(req.postData()).toBe(EMAIL);
          return route.fulfill({ status: 202, body: "" });
        }
        if (url.pathname === "/auth/code/verify") {
          expect(req.postData()).toBe("12345678");
          return route.fulfill({
            status: 200,
            headers: {
              "set-cookie": `${COOKIE}=verified; Secure; HttpOnly; Path=/`,
            },
            body: "",
          });
        }
        return route.abort();
      });
      return ctx;
    },
  });
  const file = await fixtureMemberState(
    "t-new",
    "fixture-id",
    "key",
    mkdtempSync(join(tmpdir(), "fixture-test-")),
    fetcher,
    launch,
  );
  expect(calls).toEqual([
    "/healthz",
    "/__test/session",
    "/__test/otp/latest",
    "/api/v1/me",
  ]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(file, "utf8")).cookies).toEqual([
    expect.objectContaining({
      name: COOKIE,
      value: "verified",
      domain: host,
      httpOnly: true,
      secure: true,
    }),
  ]);
});

test("approves a bus device code in the browser as the fixture owner via real email-code sign-in", async ({
  browser,
}) => {
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const host = fixtureHost("t-bus");
  const calls: string[] = [];
  const submitted: string[] = [];
  const fetcher = async (url: RequestInfo | URL, _init?: RequestInit) => {
    const u = new URL(String(url));
    expect(u.host).toBe(host);
    calls.push(u.pathname);
    switch (u.pathname) {
      case "/healthz":
        return Response.json({
          ok: true,
          testHooks: true,
          installId: "fixture-bus",
        });
      case "/__test/otp/latest":
        return Response.json({ code: "87654321" });
      case "/api/v1/me":
        return Response.json({
          user: { email: FIXTURE_OWNER_EMAIL, role: "owner" },
          auth: { expiresAt },
        });
      default:
        throw new Error(u.pathname);
    }
  };
  const launch = async () => ({
    close: async () => {},
    newContext: async (options: Parameters<typeof browser.newContext>[0]) => {
      const ctx = await browser.newContext(options);
      await ctx.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        expect(url.host).toBe(host);
        if (url.pathname === "/sign-in") {
          return route.fulfill({
            contentType: "text/html",
            body: `
            <form><input autocomplete="email"><button>Send code</button></form>
            <form hidden><input autocomplete="one-time-code"><button>Verify</button></form>
            <script>
            document.forms[0].onsubmit=async e=>{
              e.preventDefault();
              await fetch('/auth/code/request',{method:'POST',body:document.forms[0].elements[0].value});
              document.forms[1].hidden=false;
            };
            document.forms[1].onsubmit=async e=>{
              e.preventDefault();
              await fetch('/auth/code/verify',{method:'POST',body:document.forms[1].elements[0].value});
            };
            </script>`,
          });
        }
        if (url.pathname === "/auth/code/request") {
          expect(req.postData()).toBe(FIXTURE_OWNER_EMAIL);
          return route.fulfill({ status: 202, body: "" });
        }
        if (url.pathname === "/auth/code/verify") {
          expect(req.postData()).toBe("87654321");
          return route.fulfill({
            status: 200,
            headers: {
              "set-cookie": `${COOKIE}=owner-sess; Secure; HttpOnly; Path=/`,
            },
            body: "",
          });
        }
        if (url.pathname === "/bus/approve" && req.method() === "GET") {
          return route.fulfill({
            contentType: "text/html",
            body: `<form method="post" action="/bus/approve">
              <input type="hidden" name="step" value="code">
              <input id="code" name="code" type="text">
              <button type="submit">Continue</button>
            </form>`,
          });
        }
        if (url.pathname === "/bus/approve" && req.method() === "POST") {
          const body = req.postData() ?? "";
          submitted.push(body);
          if (body.includes("step=code")) {
            expect(body).toContain("code=AB12-CD34");
            return route.fulfill({
              contentType: "text/html",
              body: `<form method="post" action="/bus/approve">
                <input type="hidden" name="step" value="decide">
                <button type="submit" name="decision" value="deny">Deny</button>
                <button type="submit" name="decision" value="approve">Approve</button>
              </form>`,
            });
          }
          expect(body).toContain("decision=approve");
          return route.fulfill({
            contentType: "text/html",
            body: "<h1>Machine connected</h1>",
          });
        }
        return route.abort();
      });
      return ctx;
    },
  });
  await approveFixtureBusInBrowser(
    "t-bus",
    "fixture-bus",
    "key",
    "AB12-CD34",
    fetcher,
    launch,
  );
  // Owner signs in directly without calling /__test/session.
  expect(calls).toEqual(["/healthz", "/__test/otp/latest", "/api/v1/me"]);
  expect(submitted).toHaveLength(2);
});

test("mints 2 member PATs from the real email-code session into distinct 0600 MCP configs", async ({
  browser,
}) => {
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const host = fixtureHost("t-mcp");
  const origin = `https://${host}`;
  const labels: string[] = [];
  const writtenNames: string[] = [];
  let tokenSeq = 0;
  const fetcher = async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    expect(u.host).toBe(host);
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    switch (u.pathname) {
      case "/healthz":
        return Response.json({
          ok: true,
          testHooks: true,
          installId: "fixture-mcp",
        });
      case "/__test/session":
        return Response.json({ cookie: "discard" });
      case "/__test/otp/latest":
        return Response.json({ code: "11223344" });
      case "/api/v1/tokens": {
        expect(init?.method).toBe("POST");
        expect(headers.get("cookie")).toBe(`${COOKIE}=verified-mcp`);
        expect(headers.get("x-oa-request")).toBe("1");
        expect(headers.get("origin")).toBe(origin);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          label?: string;
        };
        labels.push(body.label ?? "");
        tokenSeq++;
        return Response.json(
          {
            id: `tok_${tokenSeq}`,
            label: body.label,
            token: `oa_pat_fixture_${tokenSeq}`,
          },
          { status: 201 },
        );
      }
      case "/api/v1/me": {
        const auth = headers.get("authorization");
        if (auth) {
          expect(auth).toMatch(/^Bearer oa_pat_fixture_[12]$/);
          expect(headers.has("cookie")).toBe(false);
        } else {
          expect(headers.get("cookie")).toBe(`${COOKIE}=verified-mcp`);
        }
        return Response.json({
          user: { email: EMAIL, role: "member" },
          auth: { expiresAt },
        });
      }
      default:
        throw new Error(u.pathname);
    }
  };
  const launch = async () => ({
    close: async () => {},
    newContext: async (options: Parameters<typeof browser.newContext>[0]) => {
      const ctx = await browser.newContext(options);
      await ctx.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        expect(url.host).toBe(host);
        if (url.pathname === "/sign-in") {
          return route.fulfill({
            contentType: "text/html",
            body: `
            <form><input autocomplete="email"><button>Send code</button></form>
            <form hidden><input autocomplete="one-time-code"><button>Verify</button></form>
            <script>
            document.forms[0].onsubmit=async e=>{
              e.preventDefault();
              await fetch('/auth/code/request',{method:'POST',body:document.forms[0].elements[0].value});
              document.forms[1].hidden=false;
            };
            document.forms[1].onsubmit=async e=>{
              e.preventDefault();
              await fetch('/auth/code/verify',{method:'POST',body:document.forms[1].elements[0].value});
            };
            </script>`,
          });
        }
        if (url.pathname === "/auth/code/request")
          return route.fulfill({ status: 202, body: "" });
        if (url.pathname === "/auth/code/verify")
          return route.fulfill({
            status: 200,
            headers: {
              "set-cookie": `${COOKIE}=verified-mcp; Secure; HttpOnly; Path=/`,
            },
            body: "",
          });
        return route.abort();
      });
      return ctx;
    },
  });
  const mcpDir = mkdtempSync(join(tmpdir(), "fixture-mcp-"));
  const res = await fixtureMemberSession(
    "t-mcp",
    "fixture-mcp",
    "key",
    mkdtempSync(join(tmpdir(), "fixture-state-")),
    {
      fetcher,
      launch,
      mcp: {
        count: 2,
        mcpDir,
        runId: "99001",
        onWritten: (name) => writtenNames.push(name),
      },
    },
  );
  expect(labels).toEqual(["fixture-t-mcp-agent-1", "fixture-t-mcp-agent-2"]);
  expect(writtenNames).toEqual([
    "t-mcp-99001-agent-1.json",
    "t-mcp-99001-agent-2.json",
  ]);
  expect(res.mcpConfigs).toHaveLength(2);
  expect(res.mcpConfigs[0]).not.toBe(res.mcpConfigs[1]);
  for (const [idx, file] of res.mcpConfigs.entries()) {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      mcpServers: {
        "oa-t-mcp": {
          type: "http",
          url: `${origin}/mcp`,
          headers: { Authorization: `Bearer oa_pat_fixture_${idx + 1}` },
        },
      },
    });
  }
});

test("invites an admin via real owner email-code login, signs in the admin, and reuses the owner cookie for /bus/approve", async ({
  browser,
}) => {
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const host = fixtureHost("t-adm");
  const origin = `https://${host}`;
  const calls: string[] = [];
  const invited: { email: string; role: string }[] = [];
  const busSubmitted: string[] = [];
  const codes: Record<string, string> = {
    [FIXTURE_OWNER_EMAIL]: "11110000",
    [FIXTURE_ADMIN_EMAIL]: "22220000",
  };
  const cookieFor: Record<string, string> = {
    [FIXTURE_OWNER_EMAIL]: "owner-verified",
    [FIXTURE_ADMIN_EMAIL]: "admin-verified",
  };
  const identityFor: Record<string, { email: string; role: string }> = {
    "owner-verified": { email: FIXTURE_OWNER_EMAIL, role: "owner" },
    "admin-verified": { email: FIXTURE_ADMIN_EMAIL, role: "admin" },
  };

  const fetcher = async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    expect(u.host).toBe(host);
    expect(init?.redirect).toBe("error");
    calls.push(u.pathname);
    const headers = new Headers(init?.headers);
    switch (u.pathname) {
      case "/healthz":
        return Response.json({
          ok: true,
          testHooks: true,
          installId: "fixture-adm",
        });
      case "/__test/otp/latest": {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email: string;
        };
        return Response.json({ code: codes[body.email] });
      }
      case "/api/v1/members": {
        expect(init?.method).toBe("POST");
        expect(headers.get("cookie")).toBe(`${COOKIE}=owner-verified`);
        expect(headers.get("x-oa-request")).toBe("1");
        expect(headers.get("origin")).toBe(origin);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email: string;
          role: string;
        };
        invited.push(body);
        return Response.json(
          { id: "u_admin", email: body.email, role: body.role },
          { status: 201 },
        );
      }
      case "/api/v1/me": {
        const cookieVal = (headers.get("cookie") ?? "").replace(
          `${COOKIE}=`,
          "",
        );
        return Response.json({
          user: identityFor[cookieVal],
          auth: { expiresAt },
        });
      }
      default:
        throw new Error(u.pathname);
    }
  };

  const launch = async () => ({
    close: async () => {},
    newContext: async (options: Parameters<typeof browser.newContext>[0]) => {
      const ctx = await browser.newContext(options);
      let pendingEmail = "";
      await ctx.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        expect(url.host).toBe(host);
        if (url.pathname === "/sign-in") {
          return route.fulfill({
            contentType: "text/html",
            body: `
            <form><input autocomplete="email"><button>Email me a code</button></form>
            <form hidden><input autocomplete="one-time-code"><button>Verify</button></form>
            <script>
            document.forms[0].onsubmit=async e=>{
              e.preventDefault();
              await fetch('/auth/code/request',{method:'POST',body:document.forms[0].elements[0].value});
              document.forms[1].hidden=false;
            };
            document.forms[1].onsubmit=async e=>{
              e.preventDefault();
              await fetch('/auth/code/verify',{method:'POST',body:document.forms[1].elements[0].value});
            };
            </script>`,
          });
        }
        if (url.pathname === "/auth/code/request") {
          pendingEmail = req.postData() ?? "";
          return route.fulfill({ status: 202, body: "" });
        }
        if (url.pathname === "/auth/code/verify") {
          expect(req.postData()).toBe(codes[pendingEmail]);
          return route.fulfill({
            status: 200,
            headers: {
              "set-cookie": `${COOKIE}=${cookieFor[pendingEmail]}; Secure; HttpOnly; Path=/`,
            },
            body: "",
          });
        }
        if (url.pathname === "/bus/approve" && req.method() === "GET") {
          expect(req.headers().cookie).toContain(`${COOKIE}=owner-verified`);
          return route.fulfill({
            contentType: "text/html",
            body: `<form method="post" action="/bus/approve">
              <input type="hidden" name="step" value="code">
              <input id="code" name="code" type="text">
              <button type="submit">Continue</button>
            </form>`,
          });
        }
        if (url.pathname === "/bus/approve" && req.method() === "POST") {
          expect(req.headers().cookie).toContain(`${COOKIE}=owner-verified`);
          const body = req.postData() ?? "";
          busSubmitted.push(body);
          if (body.includes("step=code")) {
            expect(body).toContain("code=EF56-GH78");
            return route.fulfill({
              contentType: "text/html",
              body: `<form method="post" action="/bus/approve">
                <input type="hidden" name="step" value="decide">
                <button type="submit" name="decision" value="approve">Approve</button>
              </form>`,
            });
          }
          return route.fulfill({
            contentType: "text/html",
            body: "<h1>Machine connected</h1>",
          });
        }
        return route.abort();
      });
      return ctx;
    },
  });

  const res = await fixtureMemberSession(
    "t-adm",
    "fixture-adm",
    "key",
    mkdtempSync(join(tmpdir(), "fixture-adm-")),
    { fetcher, launch, role: "admin" },
  );
  expect(invited).toEqual([{ email: FIXTURE_ADMIN_EMAIL, role: "admin" }]);
  expect(res.ownerCookie).toBe("owner-verified");
  expect(res.people).toEqual([
    {
      email: FIXTURE_ADMIN_EMAIL,
      role: "admin",
      storageState: res.storageState,
    },
  ]);
  expect(statSync(res.storageState).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(res.storageState, "utf8")).cookies).toEqual([
    expect.objectContaining({
      name: COOKIE,
      value: "admin-verified",
      domain: host,
    }),
  ]);

  const callsBeforeBus = calls.length;
  await approveFixtureBusInBrowser(
    "t-adm",
    "fixture-adm",
    "key",
    "EF56-GH78",
    fetcher,
    launch,
    { ownerCookie: res.ownerCookie },
  );
  // Zero /__test/session calls across the entire flow, and zero second OTP for bus approval.
  expect(calls).not.toContain("/__test/session");
  expect(calls.slice(callsBeforeBus)).toEqual(["/healthz", "/api/v1/me"]);
  expect(busSubmitted).toHaveLength(2);
});
