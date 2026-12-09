import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { TokenScope } from "@oa/provisioning-contract";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import { handleMcp, type McpDeps } from "../src/mcp/index.js";
import { mintAgentToken, principalByTokenId } from "../src/services/tokens.js";
import { requestId, seedAdmin } from "./admin.js";
import { platformDb } from "./db.js";
import { API, db, resetDb, seedInstall, seedJob } from "./fakes.js";

// Non-structuredContent MCP client fallback (same convention as open-artifacts
// #3473): harnesses that only display MCP content text (like Antigravity CLI,
// or pre-2025-06-18 MCP clients) receive BOTH the human-readable 1-line summary
// AND compact JSON.stringify(structuredContent) in content[0].text, for both
// success results and error envelopes, while keeping structuredContent intact.
// structuredContent-capable clients (Claude Code, Codex, generic 2025-06-18+
// clients) keep the lean 1-line summary in content[0].text without duplication.

const ALL: TokenScope[] = [
  "installs:read",
  "installs:write",
  "installs:delete",
  "installs:pii",
  "audit:read",
];

const uuid = () => crypto.randomUUID();

type ToolResult = {
  isError?: boolean;
  content: { type: string; text?: string }[];
  // biome-ignore lint/suspicious/noExplicitAny: test inspects arbitrary JSON
  structuredContent?: any;
  _meta?: Record<string, unknown>;
};

function waits() {
  const ps: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil: (p: Promise<unknown>) => ps.push(p),
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext,
    flush: () => Promise.all(ps.splice(0)),
  };
}

const withIp = (r: Request) => {
  if (r.headers.has("cf-connecting-ip")) return r;
  const out = new Request(r);
  out.headers.set("cf-connecting-ip", "192.0.2.9");
  return out;
};

const fetchWorker = (r: Request, env: Env, ctx: ExecutionContext) =>
  worker.fetch(withIp(r) as Parameters<typeof worker.fetch>[0], env, ctx);

/** Exact agy 1.5.20 wire headers & _meta (same shape as open-artifacts #3473). */
const agyWire = (conv = uuid(), root = conv) => ({
  headers: {
    "user-agent": "Go-http-client/1.1",
    "mcp-protocol-version": "2025-11-25",
  },
  meta: {
    "antigravity.google/artifacts_dir": "/tmp/agy-artifacts",
    "antigravity.google/conversation_id": conv,
    "antigravity.google/root_conversation_id": root,
    progressToken: "1",
  },
});

const codexWire = (thread = uuid()) => ({
  headers: {
    "mcp-protocol-version": "2025-11-25",
  },
  meta: {
    threadId: thread,
    "x-codex-turn-metadata": {
      session_id: thread,
      thread_id: thread,
      turn_id: uuid(),
      thread_source: "user",
    },
  },
});

/** Raw Streamable HTTP POST /mcp `tools/call` matching real client wire shapes. */
async function rawToolCall(
  env: Env,
  ctx: ExecutionContext,
  bearer: string,
  name: string,
  args: Record<string, unknown>,
  opts: {
    headers?: Record<string, string>;
    meta?: Record<string, unknown>;
    deps?: McpDeps;
  } = {},
): Promise<ToolResult> {
  const params: Record<string, unknown> = { name, arguments: args };
  if (opts.meta !== undefined) params._meta = opts.meta;
  const req = new Request(`${API}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${bearer}`,
      ...opts.headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params,
    }),
  });
  const res = opts.deps
    ? await handleMcp(withIp(req), env, ctx, opts.deps)
    : await fetchWorker(req, env, ctx);
  expect(res.status, `POST /mcp ${name}`).toBe(200);
  const body = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  let line = body;
  if (ct.includes("text/event-stream")) {
    const found = body
      .split("\n")
      .find((l) => l.startsWith("data: ") && l.includes('"result"'));
    if (!found) throw new Error(`no SSE result in: ${body.slice(0, 400)}`);
    line = found.slice("data: ".length);
  }
  const rpc = JSON.parse(line) as {
    result?: ToolResult;
    error?: { message?: string };
  };
  if (rpc.error) throw new Error(`JSON-RPC error: ${rpc.error.message}`);
  return rpc.result as ToolResult;
}

/** Splits `content[0].text` into its summary line and parsed JSON payload. */
function parseContentPayload<T = Record<string, unknown>>(
  r: ToolResult,
  opts: { allowError?: boolean } = {},
): { summary: string; payload: T } {
  if (!opts.allowError) expect(r.isError, r.content[0]?.text).toBeFalsy();
  const text = r.content[0]?.text ?? "";
  const nl = text.indexOf("\n");
  expect(
    nl,
    `expected summary\\nJSON in content[0].text, got: ${text}`,
  ).toBeGreaterThan(0);
  const summary = text.slice(0, nl);
  const jsonText = text.slice(nl + 1);
  const payload = JSON.parse(jsonText) as T;
  return { summary, payload };
}

/** Asserts `content[0].text` is a single terse summary line (no JSON bloat). */
function expectLeanText(
  r: ToolResult,
  opts: { allowError?: boolean } = {},
): string {
  if (!opts.allowError) expect(r.isError, r.content[0]?.text).toBeFalsy();
  const text = r.content[0]?.text ?? "";
  expect(text).not.toContain("\n");
  expect(r.structuredContent).toBeDefined();
  return text;
}

async function oatCaller(scopes: TokenScope[] = ALL, label = "ci bot") {
  const a = await seedAdmin(db, Date.now());
  const m = await mintAgentToken(a.env, a.principal, {
    kind: "oat",
    scopes,
    label,
    ttlMinutes: 15,
    requestId: requestId(),
  });
  return { ...a, bearer: m.token as string, tokenId: m.tokenId, ...waits() };
}

async function oauthCaller(
  clientName: string,
  scopes: TokenScope[] = ALL,
  envOver: Record<string, unknown> = {},
) {
  const a = await seedAdmin(db, Date.now());
  const env = { ...a.env, ...envOver } as Env;
  const m = await mintAgentToken(env, a.principal, {
    kind: "oauth",
    scopes,
    clientId: `client-${uuid().slice(0, 8)}`,
    clientName,
  });
  const bearer = `grant-${uuid()}`;
  const deps: McpDeps = {
    oauthPrincipal: (_r, e, token) =>
      token === bearer
        ? principalByTokenId(e, m.tokenId, "oauth")
        : Promise.resolve({ refusal: true, code: "unauthenticated" }),
  };
  return { ...a, env, bearer, deps, tokenId: m.tokenId, ...waits() };
}

beforeEach(async () => {
  await resetDb();
  await platformDb();
});

describe("oa-admin MCP text payload fallback for non-structuredContent clients", () => {
  it("ADMIN_TOOLS: Antigravity receives summary + full JSON in content[0].text alongside structuredContent", async () => {
    const c = await oatCaller();
    const first = await seedInstall({ slug: "alpha-inst" });
    const second = await seedInstall({ slug: "beta-inst" });
    const jobId = await seedJob(first.id, { kind: "upgrade", status: "done" });
    const wire = agyWire();

    // list_installs: content[0].text has the 1-line summary AND install ids/slugs JSON
    const listed = await rawToolCall(
      c.env,
      c.ctx,
      c.bearer,
      "list_installs",
      {},
      wire,
    );
    const { summary: listSummary, payload: listPayload } = parseContentPayload<{
      items: { id: string; slug: string }[];
    }>(listed);
    expect(listSummary).toContain("2 installs");
    expect(listPayload).toEqual(listed.structuredContent);
    expect(listPayload.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([first.id, second.id]),
    );
    expect(listPayload.items.map((i) => i.slug)).toEqual(
      expect.arrayContaining(["alpha-inst", "beta-inst"]),
    );
    expect(listed.content[0]?.text).toContain(first.id);
    expect(listed.content[0]?.text).toContain("alpha-inst");
    expect(listed.content).toHaveLength(1);

    // Other contract tools: get_install, whoami, get_world, list_install_jobs, get_job, check_slug
    for (const [name, args] of [
      ["get_install", { id: first.id }],
      ["whoami", {}],
      ["get_world", {}],
      ["list_install_jobs", { id: first.id }],
      ["get_job", { jobId }],
      ["check_slug", { slug: "alpha-inst" }],
    ] as const) {
      const r = await rawToolCall(c.env, c.ctx, c.bearer, name, args, wire);
      const { summary, payload } = parseContentPayload(r);
      expect(summary.length, name).toBeGreaterThan(0);
      expect(payload, name).toEqual(r.structuredContent);
      expect(r.content, name).toHaveLength(1);
    }
    await c.flush();
  });

  it("error envelopes: Antigravity receives summary + JSON error envelope (including details) alongside structuredContent", async () => {
    const wire = agyWire();

    // 1. not_found on get_install
    const c = await oatCaller();
    const missing = await rawToolCall(
      c.env,
      c.ctx,
      c.bearer,
      "get_install",
      { id: "i00000000000" },
      wire,
    );
    expect(missing.isError).toBe(true);
    const { summary: nfSummary, payload: nfPayload } = parseContentPayload<{
      error: { code: string; message: string };
    }>(missing, { allowError: true });
    expect(nfSummary).toMatch(/^not_found: /);
    expect(nfPayload).toEqual(missing.structuredContent);
    expect(nfPayload.error.code).toBe("not_found");

    // 2. forbidden on missing scope
    const limited = await oatCaller(["installs:read"]);
    const denied = await rawToolCall(
      limited.env,
      limited.ctx,
      limited.bearer,
      "query_audit",
      {},
      wire,
    );
    expect(denied.isError).toBe(true);
    const { summary: fbSummary, payload: fbPayload } = parseContentPayload<{
      error: { code: string; message: string };
    }>(denied, { allowError: true });
    expect(fbSummary).toMatch(/^forbidden: /);
    expect(fbPayload).toEqual(denied.structuredContent);
    expect(fbPayload.error.code).toBe("forbidden");

    // 3. rate_limited includes details.retryAfter in both content text JSON and structuredContent
    c.limits.RL_PV_READ.allow = false;
    const rl = await rawToolCall(
      c.env,
      c.ctx,
      c.bearer,
      "list_installs",
      {},
      wire,
    );
    expect(rl.isError).toBe(true);
    const { summary: rlSummary, payload: rlPayload } = parseContentPayload<{
      error: {
        code: string;
        message: string;
        details?: { retryAfter: number };
      };
    }>(rl, { allowError: true });
    expect(rlSummary).toMatch(/^rate_limited: /);
    expect(rlPayload).toEqual(rl.structuredContent);
    expect(rlPayload.error.details?.retryAfter).toBe(60);

    // 4. failing dependency maps to unavailable envelope and never leaks private text
    const cDep = await oatCaller();
    const broken = {
      ...cDep.env,
      PROVISIONER: {
        releases: async () => {
          throw new Error("cloudflare said something private");
        },
      },
    } as unknown as Env;
    const unavail = await rawToolCall(
      broken,
      cDep.ctx,
      cDep.bearer,
      "list_releases",
      {},
      wire,
    );
    expect(unavail.isError).toBe(true);
    expect(unavail.content[0]?.text).not.toContain("private");
    const { summary: uSummary, payload: uPayload } = parseContentPayload<{
      error: { code: string; message: string };
    }>(unavail, { allowError: true });
    expect(uSummary).toMatch(/^unavailable: /);
    expect(uPayload).toEqual(unavail.structuredContent);
    expect(uPayload.error.code).toBe("unavailable");
  });

  it("HOSTED_TOOLS: appends JSON to summary-only tools, avoids duplicating JSON when already present, and formats errors", async () => {
    const wire = agyWire();
    const mailer = {
      async send() {
        return { messageId: "m1" };
      },
    } as unknown as SendEmail;
    const c = await oauthCaller("Google Antigravity", ALL, {
      SIGNUPS_ENABLED: "invite",
      WELCOME_EMAIL: mailer,
      WELCOME_FROM: "noreply@mail.hosted.test",
    });

    // Seed an allowed entry and a waitlist entry
    const allowRes = await rawToolCall(
      c.env,
      c.ctx,
      c.bearer,
      "allow_signup",
      { entries: ["rem@acme.test"] },
      { ...wire, deps: c.deps },
    );
    expect(allowRes.isError).toBeFalsy();
    // allow_signup's r.text is already JSON.stringify(body): must not duplicate
    expect(JSON.parse(allowRes.content[0]?.text ?? "")).toEqual(
      allowRes.structuredContent,
    );

    // remove_allowed has summary-only r.text ("removed rem@acme.test"): must append JSON
    const removed = await rawToolCall(
      c.env,
      c.ctx,
      c.bearer,
      "remove_allowed",
      { entry: "rem@acme.test" },
      { ...wire, deps: c.deps },
    );
    const { summary: remSummary, payload: remPayload } = parseContentPayload<{
      removed: string;
    }>(removed);
    expect(remSummary).toBe("removed rem@acme.test");
    expect(remPayload).toEqual({ removed: "rem@acme.test" });
    expect(remPayload).toEqual(removed.structuredContent);

    // Removing again errors with not_found: includes JSON error envelope in content text
    const missing = await rawToolCall(
      c.env,
      c.ctx,
      c.bearer,
      "remove_allowed",
      { entry: "rem@acme.test" },
      { ...wire, deps: c.deps },
    );
    expect(missing.isError).toBe(true);
    const { summary: errSummary, payload: errPayload } = parseContentPayload<{
      error: { code: string; message: string };
    }>(missing, { allowError: true });
    expect(errSummary).toMatch(/^not_found: /);
    expect(errPayload).toEqual(missing.structuredContent);

    // approve_waitlist already returns `summary\n${json}`: must not append JSON twice
    await db
      .prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status) VALUES (?1, ?2, NULL, 1000, 'waiting')",
      )
      .bind("sub-wl-1", "wl@acme.test")
      .run();
    const approved = await rawToolCall(
      c.env,
      c.ctx,
      c.bearer,
      "approve_waitlist",
      { subs: ["sub-wl-1"] },
      { ...wire, deps: c.deps },
    );
    const { summary: appSummary, payload: appPayload } =
      parseContentPayload(approved);
    expect(appSummary).toContain("approved 1");
    expect(appPayload).toEqual(approved.structuredContent);
    expect((approved.content[0]?.text ?? "").split("\n")).toHaveLength(2);
  });

  it("triggers fallback across all non-structuredContent client signals (OAuth clientName, subagent _meta, modern clientInfo, User-Agent, pre-2025-06-18 protocol)", async () => {
    const inst = await seedInstall({ slug: "sig-inst" });

    // 1. OAuth client_name "Google Antigravity" even without _meta
    const agyOAuth = await oauthCaller("Google Antigravity");
    const oauthOnly = await rawToolCall(
      agyOAuth.env,
      agyOAuth.ctx,
      agyOAuth.bearer,
      "list_installs",
      {},
      {
        headers: {
          "user-agent": "Go-http-client/1.1",
          "mcp-protocol-version": "2025-11-25",
        },
        deps: agyOAuth.deps,
      },
    );
    const { payload: oauthPayload } = parseContentPayload<{
      items: { id: string; slug: string }[];
    }>(oauthOnly);
    expect(oauthPayload.items.map((i) => i.id)).toContain(inst.id);

    // 2. Antigravity subagent (distinct conversation_id and root_conversation_id)
    const c = await oatCaller();
    const subagent = await rawToolCall(
      c.env,
      c.ctx,
      c.bearer,
      "list_installs",
      {},
      agyWire(uuid(), uuid()),
    );
    expect(
      parseContentPayload<{ items: { id: string }[] }>(
        subagent,
      ).payload.items.map((i) => i.id),
    ).toContain(inst.id);

    // 3. Modern 2026-07-28 clientInfo.name "antigravity-client"
    const modernClient = new Client(
      { name: "antigravity-client", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await modernClient.connect(
      new StreamableHTTPClientTransport(new URL(`${API}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${c.bearer}` } },
        fetch: (url, init) =>
          fetchWorker(
            new Request(String(url), init as RequestInit),
            c.env,
            c.ctx,
          ),
      }),
    );
    try {
      const r = (await modernClient.callTool({
        name: "list_installs",
        arguments: {},
      })) as unknown as ToolResult;
      const { payload } = parseContentPayload<{ items: { id: string }[] }>(r);
      expect(payload).toEqual(r.structuredContent);
      expect(payload.items.map((i) => i.id)).toContain(inst.id);
    } finally {
      await modernClient.close();
    }

    // 4. User-Agent naming Antigravity
    const uaAgy = await rawToolCall(
      c.env,
      c.ctx,
      c.bearer,
      "list_installs",
      {},
      {
        headers: {
          "user-agent": "Antigravity/1.5.20",
          "mcp-protocol-version": "2025-11-25",
        },
      },
    );
    expect(
      parseContentPayload<{ items: { id: string }[] }>(uaAgy).payload.items.map(
        (i) => i.id,
      ),
    ).toContain(inst.id);

    // 5. Pre-2025-06-18 MCP protocol revisions (before structuredContent existed)
    for (const ver of ["2025-03-26", "2024-11-05"]) {
      const oldProto = await rawToolCall(
        c.env,
        c.ctx,
        c.bearer,
        "list_installs",
        {},
        { headers: { "mcp-protocol-version": ver } },
      );
      expect(
        parseContentPayload<{ items: { id: string }[] }>(
          oldProto,
        ).payload.items.map((i) => i.id),
        `protocol ${ver}`,
      ).toContain(inst.id);
    }
    await c.flush();
    await agyOAuth.flush();
  });

  it("does NOT bloat replies (success or error) for structuredContent-capable clients on 2025-06-18+", async () => {
    const inst = await seedInstall({ slug: "lean-inst" });

    // 1. Claude Code OAuth (2025-11-25)
    const claude = await oauthCaller("Claude Code");
    const claudeOk = await rawToolCall(
      claude.env,
      claude.ctx,
      claude.bearer,
      "list_installs",
      {},
      {
        headers: { "mcp-protocol-version": "2025-11-25" },
        deps: claude.deps,
      },
    );
    const claudeText = expectLeanText(claudeOk);
    expect(claudeText).not.toContain(inst.id);
    expect(
      claudeOk.structuredContent.items.map((i: { id: string }) => i.id),
    ).toContain(inst.id);

    const claudeErr = await rawToolCall(
      claude.env,
      claude.ctx,
      claude.bearer,
      "get_install",
      { id: "i00000000000" },
      {
        headers: { "mcp-protocol-version": "2025-11-25" },
        deps: claude.deps,
      },
    );
    expect(claudeErr.isError).toBe(true);
    expect(expectLeanText(claudeErr, { allowError: true })).toMatch(
      /^not_found: /,
    );
    expect(claudeErr.structuredContent.error.code).toBe("not_found");

    // 2. Codex OAuth + Codex _meta (2025-11-25)
    const codex = await oauthCaller("Codex");
    const codexOk = await rawToolCall(
      codex.env,
      codex.ctx,
      codex.bearer,
      "list_installs",
      {},
      { ...codexWire(), deps: codex.deps },
    );
    expect(expectLeanText(codexOk)).not.toContain(inst.id);

    // 3. oat_ labeled "Google Antigravity" must NEVER trigger bloat on its own
    const labeledOat = await oatCaller(ALL, "Google Antigravity");
    const oatRes = await rawToolCall(
      labeledOat.env,
      labeledOat.ctx,
      labeledOat.bearer,
      "list_installs",
      {},
      { headers: { "mcp-protocol-version": "2025-06-18" } },
    );
    expect(expectLeanText(oatRes)).not.toContain(inst.id);

    // 4. Modern 2026-07-28 non-Antigravity client stays lean
    const modernClaude = new Client(
      { name: "claude-code", version: "2.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await modernClaude.connect(
      new StreamableHTTPClientTransport(new URL(`${API}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${claude.bearer}` } },
        fetch: (url, init) =>
          handleMcp(
            withIp(new Request(String(url), init as RequestInit)),
            claude.env,
            claude.ctx,
            claude.deps,
          ),
      }),
    );
    try {
      const r = (await modernClaude.callTool({
        name: "list_installs",
        arguments: {},
      })) as unknown as ToolResult;
      expect(expectLeanText(r)).not.toContain(inst.id);
    } finally {
      await modernClaude.close();
    }

    // 5. Oversized unrelated User-Agent (64 KB) stays lean and does not fail
    const hugeUa = await rawToolCall(
      labeledOat.env,
      labeledOat.ctx,
      labeledOat.bearer,
      "list_installs",
      {},
      {
        headers: {
          "user-agent": `CustomClient/1.0 ${"z".repeat(64 * 1024)}`,
          "mcp-protocol-version": "2025-11-25",
        },
      },
    );
    expect(expectLeanText(hugeUa)).not.toContain(inst.id);

    await claude.flush();
    await codex.flush();
    await labeledOat.flush();
  });
});
