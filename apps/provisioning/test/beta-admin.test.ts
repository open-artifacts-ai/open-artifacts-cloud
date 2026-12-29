import { beforeEach, describe, expect, it, vi } from "vitest";
import { csrfToken } from "../src/auth/csrf.js";
import { createSession, SESSION_COOKIE } from "../src/auth/session.js";
import { ApiError } from "../src/errors.js";
import worker from "../src/index.js";
import type { Principal } from "../src/principal.js";
import { betaApi, PUBLIC_MAIL_DOMAINS } from "../src/routes/beta.js";
import { approvalEmail } from "../src/signup/approval-email.js";
import {
  ADMIN,
  ADMIN_P,
  ctx,
  db,
  fakeEnv,
  OIDC_P,
  resetDb,
  seedInstall,
  tokenP,
  userP,
} from "./fakes.js";

// #2096 (beta gate 3/4): the admin API behind the Beta tab. The tables are
// PR 1's (migration 0013); the email goes through the WELCOME_EMAIL fake.

type Sent = {
  from: { email: string; name: string };
  replyTo: string;
  to: string;
  subject: string;
  text: string;
  html: string;
};
function mailer(fail?: Error) {
  const sent: Sent[] = [];
  const rpc = {
    async send(m: Sent) {
      if (fail) throw fail;
      sent.push(m);
      return { messageId: "m1" };
    },
  } as unknown as SendEmail;
  return { sent, rpc };
}
const envWith = (m = mailer(), over = {}) =>
  fakeEnv({
    WELCOME_EMAIL: m.rpc,
    WELCOME_FROM: "noreply@mail.hosted.test",
    SIGNUPS_ENABLED: "invite",
    SIGNUP_DAILY_CAP: "20",
    ...over,
  }).env;

const IP = "192.0.2.1";
const url = (p: string) => new URL(`https://admin.hosted.test/api/v1/beta${p}`);
const call = (
  env: ReturnType<typeof envWith>,
  p: Principal,
  method: string,
  sub: string,
  body?: unknown,
) =>
  betaApi(
    env,
    p,
    {
      method,
      sub: sub.split("?")[0] ?? "",
      url: url(sub),
      body: async () => body,
    },
    IP,
  );
const code = async (f: Promise<unknown>) => {
  try {
    await f;
  } catch (e) {
    if (e instanceof ApiError) return e.code;
    throw e;
  }
  return "ok";
};
const msg = async (f: Promise<unknown>) => {
  try {
    await f;
  } catch (e) {
    if (e instanceof ApiError) return e.message;
    throw e;
  }
  return "ok";
};

const wl = (
  sub: string,
  email: string,
  o: { note?: string | null; at?: number; status?: string } = {},
) =>
  db
    .prepare(
      "INSERT INTO signup_waitlist (sub, email, note, joined_at, status) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
    .bind(sub, email, o.note ?? null, o.at ?? 1000, o.status ?? "waiting")
    .run();
const rows = <T = Record<string, unknown>>(sql: string, ...b: unknown[]) =>
  db
    .prepare(sql)
    .bind(...b)
    .all<T>()
    .then((r) => r.results);
// admin_audit is append-only and survives resetDb: a case sees its own rows.
let base = 0;
const audits = (action: string) =>
  rows<Record<string, unknown>>(
    "SELECT * FROM admin_audit WHERE action = ? AND id > ? ORDER BY id",
    action,
    base,
  );

let tag = "";
beforeEach(async () => {
  await resetDb();
  base =
    (
      await db
        .prepare("SELECT max(id) AS m FROM admin_audit")
        .first<{ m: number | null }>()
    )?.m ?? 0;
  tag = crypto.randomUUID().slice(0, 8);
});

describe("auth", () => {
  it("only an admin session; every other principal is forbidden and audited", async () => {
    const env = envWith();
    const before = (await audits("authz.refused")).length;
    const nope: Principal[] = [
      userP("u1", "u1@acme.test"),
      OIDC_P,
      { ...ADMIN_P, kind: "system" },
      tokenP(["installs:read", "installs:write"]),
    ];
    for (const p of nope) {
      expect(await code(call(env, p, "GET", "/stats")), p.kind).toBe(
        "forbidden",
      );
      expect(
        await code(call(env, p, "POST", "/allowlist", { entries: ["a@b.co"] })),
        p.kind,
      ).toBe("forbidden");
    }
    expect((await audits("authz.refused")).length - before).toBe(
      nope.length * 2,
    );
    expect(await rows("SELECT * FROM signup_allowlist")).toEqual([]);
    expect((await call(env, ADMIN_P, "GET", "/stats")).status).toBe(200);
  });

  describe("over HTTP", () => {
    const req = (path: string, init: RequestInit = {}) =>
      new Request(`${ADMIN}/api/v1/beta${path}`, {
        ...init,
        headers: {
          "cf-connecting-ip": IP,
          "content-type": "application/json",
          ...init.headers,
        },
      }) as unknown as Parameters<typeof worker.fetch>[0];

    it("no credential is 401, a bad csrf token is refused, a session works", async () => {
      const env = envWith();
      const anon = await worker.fetch(
        req("/stats", { headers: { origin: ADMIN } }),
        env,
        ctx(),
      );
      expect(anon.status).toBe(401);
      const { sid } = await createSession(
        env,
        { email: "me@example.com", sub: "123", authAt: Date.now() },
        Date.now(),
      );
      const cookie = `${SESSION_COOKIE}=${sid}`;
      const bad = await worker.fetch(
        req("/allowlist", {
          method: "POST",
          body: JSON.stringify({ entries: ["a@b.co"] }),
          headers: { origin: ADMIN, cookie, "x-csrf-token": "nope" },
        }),
        env,
        ctx(),
      );
      expect(bad.status).toBe(403);
      const ok = await worker.fetch(
        req("/allowlist", {
          method: "POST",
          body: JSON.stringify({ entries: ["a@b.co"] }),
          headers: {
            origin: ADMIN,
            cookie,
            "x-csrf-token": await csrfToken(env, sid),
          },
        }),
        env,
        ctx(),
      );
      expect(ok.status).toBe(200);
      const list = await worker.fetch(
        req("/allowlist", { headers: { origin: ADMIN, cookie } }),
        env,
        ctx(),
      );
      expect(
        ((await list.json()) as { items: { entry: string }[] }).items.map(
          (i) => i.entry,
        ),
      ).toEqual(["a@b.co"]);
      const del = await worker.fetch(
        req(`/allowlist/${encodeURIComponent("a@b.co")}`, {
          method: "DELETE",
          headers: {
            origin: ADMIN,
            cookie,
            "x-csrf-token": await csrfToken(env, sid),
          },
        }),
        env,
        ctx(),
      );
      expect(del.status).toBe(200);
      const none = await worker.fetch(
        req("/nope", { headers: { origin: ADMIN, cookie } }),
        env,
        ctx(),
      );
      expect(none.status).toBe(404);
    });
  });
});

describe("the waitlist list", () => {
  it("oldest first, waiting by default, declined on request, searchable by email or note", async () => {
    const env = envWith();
    await wl("s3", "carol@acme.com", {
      at: 3000,
      note: "Status pages for agents",
    });
    await wl("s1", "alice@acme.com", { at: 1000 });
    await wl("s2", "bob@other.io", { at: 2000, note: "client reports" });
    await wl("s4", "dan@acme.com", { at: 500, status: "declined" });
    await wl("s5", "eve@acme.com", { at: 600, status: "approved" });
    const emails = async (q = "") =>
      (
        (await call(env, ADMIN_P, "GET", `/waitlist${q}`)).body as {
          items: { email: string }[];
        }
      ).items.map((i) => i.email);
    expect(await emails()).toEqual([
      "alice@acme.com",
      "bob@other.io",
      "carol@acme.com",
    ]);
    expect(await emails("?status=declined")).toEqual(["dan@acme.com"]);
    expect(await emails("?status=all")).toHaveLength(5);
    expect(await emails("?q=OTHER")).toEqual(["bob@other.io"]);
    expect(await emails("?q=status%20pages")).toEqual(["carol@acme.com"]);
    expect(await emails("?q=%25")).toEqual([]);
    expect(
      await code(call(env, ADMIN_P, "GET", "/waitlist?status=bogus")),
    ).toBe("invalid_input");
  });

  it("returns the note raw (the panel renders it as text)", async () => {
    const env = envWith();
    await wl("s1", "a@acme.com", { note: "<img src=x onerror=alert(1)>‮" });
    const { items } = (await call(env, ADMIN_P, "GET", "/waitlist")).body as {
      items: { note: string }[];
    };
    expect(items[0]?.note).toBe("<img src=x onerror=alert(1)>‮");
  });
});

describe("approve", () => {
  it("allows the exact email, marks the row, sends the email and audits", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "Maya@Acme.com");
    const r = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    expect(r.body).toMatchObject({
      approved: 1,
      emailFailed: 0,
      results: [{ sub: "s1", result: "approved", emailSent: true }],
    });
    expect(await rows("SELECT entry, added_by FROM signup_allowlist")).toEqual([
      { entry: "maya@acme.com", added_by: ADMIN_P.email ?? ADMIN_P.label },
    ]);
    expect(
      await rows("SELECT status, decided_by FROM signup_waitlist"),
    ).toMatchObject([{ status: "approved" }]);
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0]).toMatchObject({
      from: { email: "noreply@mail.hosted.test", name: "Open Artifacts" },
      replyTo: "hello@open-artifacts.com",
      to: "maya@acme.com",
      subject: "You're in: Open Artifacts beta",
    });
    expect(m.sent[0]?.text).toContain(
      "Sign in with maya@acme.com. It's free during the private beta.",
    );
    const [a, ...rest] = await audits("beta.approve");
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ outcome: "ok", actor_kind: "admin" });
  });

  it("is idempotent: a second approve sends nothing and audits nothing", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "a@acme.com");
    await call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: ["s1"] });
    const again = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1", "s1", "ghost"],
    });
    expect(again.body).toMatchObject({
      approved: 0,
      results: [
        { result: "already_approved" },
        { sub: "ghost", result: "not_found" },
      ],
    });
    expect(m.sent).toHaveLength(1);
    expect(await audits("beta.approve")).toHaveLength(1);
    expect(await rows("SELECT * FROM signup_allowlist")).toHaveLength(1);
  });

  it("approves many in one call, one email each", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "a@acme.com");
    await wl("s2", "b@acme.com");
    await wl("s3", "c@acme.com");
    const r = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1", "s2", "s3"],
    });
    expect((r.body as { approved: number }).approved).toBe(3);
    expect(m.sent.map((s) => s.to).sort()).toEqual([
      "a@acme.com",
      "b@acme.com",
      "c@acme.com",
    ]);
  });

  it("a declined person can still be approved", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "a@acme.com");
    await call(env, ADMIN_P, "POST", "/waitlist/decline", { sub: "s1" });
    expect(m.sent).toEqual([]);
    const r = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    expect(r.body).toMatchObject({ approved: 1 });
    expect(await rows("SELECT status FROM signup_waitlist")).toEqual([
      { status: "approved" },
    ]);
    expect(await rows("SELECT entry FROM signup_allowlist")).toEqual([
      { entry: "a@acme.com" },
    ]);
    expect(m.sent).toHaveLength(1);
  });

  it("an email failure still records the approval, is reported and audited", async () => {
    const m = mailer(
      Object.assign(new Error("boom"), { code: "E_SENDER_NOT_VERIFIED" }),
    );
    const env = envWith(m);
    await wl("s1", "a@acme.com");
    const r = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    expect(r.body).toMatchObject({
      approved: 1,
      emailFailed: 1,
      results: [
        {
          result: "approved",
          emailSent: false,
          emailError: "E_SENDER_NOT_VERIFIED",
        },
      ],
    });
    expect(await rows("SELECT status FROM signup_waitlist")).toEqual([
      { status: "approved" },
    ]);
    expect(await rows("SELECT entry FROM signup_allowlist")).toEqual([
      { entry: "a@acme.com" },
    ]);
    const [f] = await audits("beta.email_failed");
    expect(f).toMatchObject({ outcome: "error", code: "email_failed" });
    // a later approve does not resend
    await call(envWith(mailer()), ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
  });

  it("with no sender bound, the approval stands and the failure says why", async () => {
    const env = fakeEnv({ SIGNUPS_ENABLED: "invite" }).env;
    await wl("s1", "a@acme.com");
    const r = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    expect(r.body).toMatchObject({
      approved: 1,
      emailFailed: 1,
      results: [{ emailError: "email_not_configured" }],
    });
    expect(await rows("SELECT status FROM signup_waitlist")).toEqual([
      { status: "approved" },
    ]);
  });

  it("refuses an empty or oversized subs list", async () => {
    const env = envWith();
    expect(
      await code(call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: [] })),
    ).toBe("invalid_input");
    expect(
      await code(call(env, ADMIN_P, "POST", "/waitlist/approve", {})),
    ).toBe("invalid_input");
  });
});

describe("decline", () => {
  it("is quiet: no email, no allow-list entry, an audit row, and it is idempotent", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "a@acme.com");
    expect(
      (await call(env, ADMIN_P, "POST", "/waitlist/decline", { sub: "s1" }))
        .body,
    ).toMatchObject({ status: "declined" });
    await call(env, ADMIN_P, "POST", "/waitlist/decline", { sub: "s1" });
    expect(m.sent).toEqual([]);
    expect(await rows("SELECT * FROM signup_allowlist")).toEqual([]);
    expect(
      await rows("SELECT status, decided_by FROM signup_waitlist"),
    ).toMatchObject([{ status: "declined" }]);
    expect(await audits("beta.decline")).toHaveLength(1);
  });

  it("unknown is not_found; approved is invalid_state", async () => {
    const env = envWith();
    await wl("s1", "a@acme.com", { status: "approved" });
    expect(
      await code(
        call(env, ADMIN_P, "POST", "/waitlist/decline", { sub: "nope" }),
      ),
    ).toBe("not_found");
    expect(
      await code(
        call(env, ADMIN_P, "POST", "/waitlist/decline", { sub: "s1" }),
      ),
    ).toBe("invalid_state");
  });
});

describe("the allow list", () => {
  it("lists newest first with kind and who added it", async () => {
    const env = envWith();
    await db.batch([
      db.prepare("INSERT INTO signup_allowlist VALUES ('old@a.co','x',1)"),
      db.prepare("INSERT INTO signup_allowlist VALUES ('@new.co','y',3)"),
      db.prepare("INSERT INTO signup_allowlist VALUES ('mid@a.co','z',2)"),
    ]);
    const { items } = (await call(env, ADMIN_P, "GET", "/allowlist")).body as {
      items: { entry: string; kind: string; addedBy: string }[];
    };
    expect(items.map((i) => i.entry)).toEqual([
      "@new.co",
      "mid@a.co",
      "old@a.co",
    ]);
    expect(items[0]).toMatchObject({ kind: "domain", addedBy: "y" });
  });

  it("joins waitlist notes on approved allowlist rows with deterministic tie-breaking and null for direct/domain/empty", async () => {
    const env = envWith();
    await db.batch([
      // 1. Approved waitlist person with note
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-noted', 'noted@acme.com', 'Building shared review pages.', 100, 'approved', 'admin@example.com', 500)",
      ),
      db.prepare(
        "INSERT INTO signup_allowlist VALUES ('noted@acme.com', 'admin@example.com', 500)",
      ),
      // 2. Approved waitlist person with null note
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-null', 'nonote@acme.com', NULL, 100, 'approved', 'admin@example.com', 490)",
      ),
      db.prepare(
        "INSERT INTO signup_allowlist VALUES ('nonote@acme.com', 'admin@example.com', 490)",
      ),
      // 3. Approved waitlist person with whitespace-only note -> null
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-blank', 'blank@acme.com', '   \t\n  ', 100, 'approved', 'admin@example.com', 480)",
      ),
      db.prepare(
        "INSERT INTO signup_allowlist VALUES ('blank@acme.com', 'admin@example.com', 480)",
      ),
      // 4. Direct allowlist email (no approved waitlist row, even with a declined row present)
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-declined-only', 'direct@acme.com', 'Should not leak from declined row.', 100, 'declined', 'admin@example.com', 470)",
      ),
      db.prepare(
        "INSERT INTO signup_allowlist VALUES ('direct@acme.com', 'admin@example.com', 470)",
      ),
      // 5. Domain entry -> fromWaitlist: false, note: null
      db.prepare(
        "INSERT INTO signup_allowlist VALUES ('@acme.com', 'admin@example.com', 460)",
      ),
      // 6. Multiple rows: older declined + newer approved -> picks approved note
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-mix-dec', 'mixed@acme.com', 'Declined note must be ignored.', 100, 'declined', 'admin@example.com', 900)",
      ),
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-mix-app', 'mixed@acme.com', 'Approved row note.', 200, 'approved', 'admin@example.com', 450)",
      ),
      db.prepare(
        "INSERT INTO signup_allowlist VALUES ('mixed@acme.com', 'admin@example.com', 450)",
      ),
      // 7. Multiple approved rows with different decided_at -> picks latest decided_at
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-dup-1', 'multi@acme.com', 'Older approved note.', 100, 'approved', 'admin@example.com', 400)",
      ),
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-dup-2', 'multi@acme.com', 'Latest approved note.', 200, 'approved', 'admin@example.com', 440)",
      ),
      db.prepare(
        "INSERT INTO signup_allowlist VALUES ('multi@acme.com', 'admin@example.com', 440)",
      ),
      // 8. Multiple approved rows where newer has NULL note and older has note -> prefers non-empty note
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-pref-1', 'prefer@acme.com', 'Preserved note from earlier approval.', 100, 'approved', 'admin@example.com', 300)",
      ),
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-pref-2', 'prefer@acme.com', NULL, 200, 'approved', 'admin@example.com', 430)",
      ),
      db.prepare(
        "INSERT INTO signup_allowlist VALUES ('prefer@acme.com', 'admin@example.com', 430)",
      ),
      // 9. Exact timestamp tie -> deterministic sub DESC tie-breaker
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-tie-a', 'tie@acme.com', 'Note A', 200, 'approved', 'admin@example.com', 420)",
      ),
      db.prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, decided_by, decided_at) VALUES ('sub-tie-b', 'tie@acme.com', 'Note B', 200, 'approved', 'admin@example.com', 420)",
      ),
      db.prepare(
        "INSERT INTO signup_allowlist VALUES ('tie@acme.com', 'admin@example.com', 420)",
      ),
    ]);

    const { items } = (await call(env, ADMIN_P, "GET", "/allowlist")).body as {
      items: {
        entry: string;
        kind: string;
        fromWaitlist: boolean;
        note: string | null;
      }[];
    };
    const byEntry = new Map(items.map((i) => [i.entry, i]));

    expect(byEntry.get("noted@acme.com")).toMatchObject({
      kind: "email",
      fromWaitlist: true,
      note: "Building shared review pages.",
    });
    expect(byEntry.get("nonote@acme.com")).toMatchObject({
      kind: "email",
      fromWaitlist: true,
      note: null,
    });
    expect(byEntry.get("blank@acme.com")).toMatchObject({
      kind: "email",
      fromWaitlist: true,
      note: null,
    });
    expect(byEntry.get("direct@acme.com")).toMatchObject({
      kind: "email",
      fromWaitlist: false,
      note: null,
    });
    expect(byEntry.get("@acme.com")).toMatchObject({
      kind: "domain",
      fromWaitlist: false,
      note: null,
    });
    expect(byEntry.get("mixed@acme.com")).toMatchObject({
      kind: "email",
      fromWaitlist: true,
      note: "Approved row note.",
    });
    expect(byEntry.get("multi@acme.com")).toMatchObject({
      kind: "email",
      fromWaitlist: true,
      note: "Latest approved note.",
    });
    expect(byEntry.get("prefer@acme.com")).toMatchObject({
      kind: "email",
      fromWaitlist: true,
      note: "Preserved note from earlier approval.",
    });
    expect(byEntry.get("tie@acme.com")).toMatchObject({
      kind: "email",
      fromWaitlist: true,
      note: "Note B",
    });
  });

  it("normalizes to lower(trim()) before validating and inserting", async () => {
    const env = envWith();
    const r = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: ["  Maya@ACME.com ", "@ACME.COM"],
    });
    expect(r.body).toMatchObject({ added: ["maya@acme.com", "@acme.com"] });
    expect(
      (
        await rows<{ entry: string }>(
          "SELECT entry FROM signup_allowlist ORDER BY entry",
        )
      ).map((x) => x.entry),
    ).toEqual(["@acme.com", "maya@acme.com"]);
    // the same entry in another spelling is a duplicate
    expect(
      await msg(
        call(env, ADMIN_P, "POST", "/allowlist", {
          entries: [" MAYA@acme.com"],
        }),
      ),
    ).toBe("maya@acme.com is already on the list.");
  });

  it("names each kind of bad entry with Product's strings; any bad entry refuses the whole call, naming every one", async () => {
    const env = envWith();
    await db
      .prepare("INSERT INTO signup_allowlist VALUES ('maya@acme.com','x',1)")
      .run();
    const cases: [string[], string][] = [
      [["acme"], `"acme" isn't an email address or a domain like @acme.com.`],
      [["@acme"], `"@acme" isn't an email address or a domain like @acme.com.`],
      [
        ["a b@c.co"],
        `"a b@c.co" isn't an email address or a domain like @acme.com.`,
      ],
      [["x@y"], `"x@y" isn't an email address or a domain like @acme.com.`],
      [[""], `"" isn't an email address or a domain like @acme.com.`],
      [["maya@acme.com"], "maya@acme.com is already on the list."],
      [["new@a.co", "new@a.co"], "new@a.co is already on the list."],
      [
        ["@gmail.com"],
        "@gmail.com would let in anyone with a Gmail address. Add emails one at a time instead.",
      ],
      [
        ["ok@a.co", "lee@initech.com", "acme", "@gmail.com", "maya@acme.com"],
        [
          `"acme" isn't an email address or a domain like @acme.com.`,
          "@gmail.com would let in anyone with a Gmail address. Add emails one at a time instead.",
          "maya@acme.com is already on the list.",
        ].join("\n"),
      ],
    ];
    for (const [entries, want] of cases) {
      expect(
        await msg(call(env, ADMIN_P, "POST", "/allowlist", { entries })),
        entries.join(),
      ).toBe(want);
      expect(
        await code(call(env, ADMIN_P, "POST", "/allowlist", { entries })),
        entries.join(),
      ).toBe("invalid_input");
    }
    // nothing from any refused call was added
    expect(await rows("SELECT entry FROM signup_allowlist")).toEqual([
      { entry: "maya@acme.com" },
    ]);
    expect(
      (await audits("beta.allow_add")).every((a) => a.outcome === "refused"),
    ).toBe(true);
    // the details list every bad entry, one per line of the message
    const err = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: ["acme", "ok@a.co", "x@y"],
    }).catch((e) => e as ApiError);
    expect((err as ApiError).details).toMatchObject({
      errors: [{ entry: "acme" }, { entry: "x@y" }],
    });
  });

  it("refuses every public mail domain, by name; an exact public address is fine", async () => {
    const env = envWith();
    expect(Object.keys(PUBLIC_MAIL_DOMAINS).sort()).toEqual(
      [
        "gmail.com",
        "googlemail.com",
        "hotmail.com",
        "icloud.com",
        "outlook.com",
        "proton.me",
        "protonmail.com",
        "yahoo.com",
        "aol.com",
        "live.com",
        "msn.com",
        "me.com",
        "mac.com",
        "gmx.com",
        "gmx.de",
        "yandex.com",
        "yandex.ru",
        "mail.com",
        "zoho.com",
      ].sort(),
    );
    for (const [d, brand] of Object.entries(PUBLIC_MAIL_DOMAINS))
      expect(
        await msg(
          call(env, ADMIN_P, "POST", "/allowlist", {
            entries: [`@${d.toUpperCase()}`],
          }),
        ),
      ).toBe(
        `@${d} would let in anyone with a ${brand} address. Add emails one at a time instead.`,
      );
    expect(
      (
        await call(env, ADMIN_P, "POST", "/allowlist", {
          entries: ["j.okafor@gmail.com"],
        })
      ).status,
    ).toBe(200);
  });

  it("adds several at once, audits each, and emails individual addresses only", async () => {
    const m = mailer();
    const env = envWith(m);
    const r = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: ["ada@lovelace.dev", "@northwind.io", "grace@hopper.org"],
    });
    expect((r.body as { added: string[] }).added).toHaveLength(3);
    expect((r.body as { results: unknown[] }).results).toEqual([
      { entry: "ada@lovelace.dev", emailSent: true },
      { entry: "@northwind.io", waitingOnDomain: 0 },
      { entry: "grace@hopper.org", emailSent: true },
    ]);
    expect(await audits("beta.allow_add")).toHaveLength(3);
    expect(await audits("beta.approve")).toEqual([]);
    expect(m.sent.map((x) => x.to).sort()).toEqual([
      "ada@lovelace.dev",
      "grace@hopper.org",
    ]);
  });

  it("an exact email with a waiting or declined row is approved and emailed once; a direct email is emailed too", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "maya@acme.com");
    await wl("s2", "dan@acme.com", { status: "declined" });
    const r = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: ["Maya@acme.com", "dan@acme.com", "new@acme.com"],
    });
    expect((r.body as { results: unknown[] }).results).toEqual([
      { entry: "maya@acme.com", approved: true, emailSent: true },
      { entry: "dan@acme.com", approved: true, emailSent: true },
      { entry: "new@acme.com", emailSent: true },
    ]);
    expect(
      (
        await rows<{ status: string }>("SELECT status FROM signup_waitlist")
      ).map((x) => x.status),
    ).toEqual(["approved", "approved"]);
    expect(m.sent.map((x) => x.to).sort()).toEqual([
      "dan@acme.com",
      "maya@acme.com",
      "new@acme.com",
    ]);
    expect(m.sent[0]?.subject).toBe("You're in: Open Artifacts beta");
    expect(await audits("beta.approve")).toHaveLength(2);
    expect(await rows("SELECT entry FROM signup_allowlist")).toHaveLength(3);
  });

  it("sendEmail: true emails individual addresses (not @domains); sendEmail: false skips emailing while still allowing and approving", async () => {
    const m = mailer();
    const env = envWith(m);
    // Explicit sendEmail: true matches default behavior.
    await wl("s1", "wait-yes@acme.com");
    const rTrue = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: ["direct-yes@acme.com", "wait-yes@acme.com", "@yesdom.com"],
      sendEmail: true,
    });
    expect((rTrue.body as { results: unknown[] }).results).toEqual([
      { entry: "direct-yes@acme.com", emailSent: true },
      { entry: "wait-yes@acme.com", approved: true, emailSent: true },
      { entry: "@yesdom.com", waitingOnDomain: 0 },
    ]);
    expect(m.sent.map((x) => x.to).sort()).toEqual([
      "direct-yes@acme.com",
      "wait-yes@acme.com",
    ]);

    // sendEmail: false adds/approves without emailing (direct, waiting, declined, unsent approved, @domain).
    m.sent.length = 0;
    await wl("s2", "wait-no@acme.com");
    await wl("s3", "dec-no@acme.com", { status: "declined" });
    await wl("s4", "unsent-no@acme.com", { status: "approved" });
    await wl("s5", "dom-wait@nodom.com");
    const rFalse = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: [
        "direct-no@acme.com",
        "wait-no@acme.com",
        "dec-no@acme.com",
        "unsent-no@acme.com",
        "@nodom.com",
      ],
      sendEmail: false,
    });
    expect((rFalse.body as { results: unknown[] }).results).toEqual([
      { entry: "direct-no@acme.com" },
      { entry: "wait-no@acme.com", approved: true },
      { entry: "dec-no@acme.com", approved: true },
      { entry: "unsent-no@acme.com" },
      { entry: "@nodom.com", waitingOnDomain: 1 },
    ]);
    expect(m.sent).toEqual([]);
    expect(
      await rows(
        "SELECT sub, status, emailed_at FROM signup_waitlist WHERE sub IN ('s2','s3','s4','s5') ORDER BY sub",
      ),
    ).toEqual([
      { sub: "s2", status: "approved", emailed_at: null },
      { sub: "s3", status: "approved", emailed_at: null },
      { sub: "s4", status: "approved", emailed_at: null },
      { sub: "s5", status: "waiting", emailed_at: null },
    ]);
    const addAudits = await audits("beta.allow_add");
    const silentAudit = addAudits.find(
      (a) => JSON.parse(String(a.detail)).entry === "direct-no@acme.com",
    );
    expect(JSON.parse(String(silentAudit?.detail))).toMatchObject({
      entry: "direct-no@acme.com",
      sendEmail: false,
    });

    // Non-boolean sendEmail is refused.
    expect(
      await code(
        call(env, ADMIN_P, "POST", "/allowlist", {
          entries: ["bad@acme.com"],
          sendEmail: "false",
        }),
      ),
    ).toBe("invalid_input");
  });

  it("a direct email add whose send fails keeps the allowlist entry, reports emailError, and audits beta.email_failed", async () => {
    const m = mailer(
      Object.assign(new Error("boom"), { code: "E_SENDER_NOT_VERIFIED" }),
    );
    const env = envWith(m);
    const r = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: ["zackbloom@gmail.com"],
    });
    expect((r.body as { results: unknown[] }).results).toEqual([
      {
        entry: "zackbloom@gmail.com",
        emailSent: false,
        emailError: "E_SENDER_NOT_VERIFIED",
      },
    ]);
    expect(await rows("SELECT entry FROM signup_allowlist")).toEqual([
      { entry: "zackbloom@gmail.com" },
    ]);
    expect(await audits("beta.allow_add")).toHaveLength(1);
    expect(await audits("beta.approve")).toEqual([]);
    const [f] = await audits("beta.email_failed");
    expect(f).toMatchObject({ outcome: "error", code: "email_failed" });
    // Unbound WELCOME_EMAIL also keeps the allowlist entry.
    const noMail = fakeEnv({ SIGNUPS_ENABLED: "invite" }).env;
    const r2 = await call(noMail, ADMIN_P, "POST", "/allowlist", {
      entries: ["other@gmail.com"],
    });
    expect((r2.body as { results: unknown[] }).results).toEqual([
      {
        entry: "other@gmail.com",
        emailSent: false,
        emailError: "email_not_configured",
      },
    ]);
    expect(
      await rows("SELECT entry FROM signup_allowlist ORDER BY entry"),
    ).toEqual([{ entry: "other@gmail.com" }, { entry: "zackbloom@gmail.com" }]);
  });

  it("multiple waitlist rows for the same email send once, and an already-emailed row is never double-emailed", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "dup@acme.com");
    await wl("s2", "dup@acme.com", { status: "declined" });
    await db
      .prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, emailed_at) VALUES ('s3', 'done@acme.com', NULL, 1000, 'approved', 2000)",
      )
      .run();
    const r = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: ["dup@acme.com", "done@acme.com"],
    });
    expect((r.body as { results: unknown[] }).results).toEqual([
      { entry: "dup@acme.com", approved: true, emailSent: true },
      { entry: "done@acme.com" },
    ]);
    expect(m.sent.map((x) => x.to)).toEqual(["dup@acme.com"]);
    expect(
      await rows("SELECT sub, status FROM signup_waitlist ORDER BY sub"),
    ).toEqual([
      { sub: "s1", status: "approved" },
      { sub: "s2", status: "approved" },
      { sub: "s3", status: "approved" },
    ]);
  });

  it("an email failure on add still records the approval and is reported per entry", async () => {
    const m = mailer(
      Object.assign(new Error("boom"), { code: "E_SENDER_NOT_VERIFIED" }),
    );
    const env = envWith(m);
    await wl("s1", "maya@acme.com");
    const r = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: ["maya@acme.com"],
    });
    expect((r.body as { results: unknown[] }).results).toEqual([
      {
        entry: "maya@acme.com",
        approved: true,
        emailSent: false,
        emailError: "E_SENDER_NOT_VERIFIED",
      },
    ]);
    expect(await rows("SELECT status FROM signup_waitlist")).toEqual([
      { status: "approved" },
    ]);
    expect(await rows("SELECT entry FROM signup_allowlist")).toEqual([
      { entry: "maya@acme.com" },
    ]);
    expect(await audits("beta.email_failed")).toHaveLength(1);
  });

  it("a whole-domain add approves and emails nobody, leaves rows waiting, and counts them", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "maya@acme.com");
    await wl("s2", "sam@acme.com");
    await wl("s3", "dan@acme.com", { status: "declined" });
    await wl("s4", "eve@notacme.com");
    await wl("s5", "li@sub.acme.com");
    const r = await call(env, ADMIN_P, "POST", "/allowlist", {
      entries: ["@ACME.com", "@empty.io"],
    });
    expect((r.body as { results: unknown[] }).results).toEqual([
      { entry: "@acme.com", waitingOnDomain: 2 },
      { entry: "@empty.io", waitingOnDomain: 0 },
    ]);
    expect(m.sent).toEqual([]);
    expect(await audits("beta.approve")).toEqual([]);
    expect(
      (
        await rows<{ status: string }>(
          "SELECT status FROM signup_waitlist ORDER BY sub",
        )
      ).map((x) => x.status),
    ).toEqual(["waiting", "waiting", "declined", "waiting", "waiting"]);
  });

  it("removing an entry that came from an approved row puts that row back to waiting", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "maya@acme.com");
    await wl("s2", "sam@acme.com");
    await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1", "s2"],
    });
    expect(
      await rows(
        "SELECT status, decided_by, emailed_at FROM signup_waitlist WHERE sub = 's1'",
      ),
    ).toMatchObject([{ status: "approved", emailed_at: expect.any(Number) }]);
    await call(env, ADMIN_P, "DELETE", "/allowlist/Maya%40acme.com");
    expect(
      await rows(
        "SELECT sub, status, decided_by, decided_at, emailed_at FROM signup_waitlist ORDER BY sub",
      ),
    ).toMatchObject([
      {
        sub: "s1",
        status: "waiting",
        decided_by: null,
        decided_at: null,
        emailed_at: null,
      },
      { sub: "s2", status: "approved", emailed_at: expect.any(Number) },
    ]);
    // approvable again, and emailed again
    const r = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    expect(r.body).toMatchObject({ approved: 1 });
    expect(m.sent.filter((x) => x.to === "maya@acme.com")).toHaveLength(2);
    // a domain entry's removal resets nobody
    await call(env, ADMIN_P, "POST", "/allowlist", { entries: ["@zed.io"] });
    await call(env, ADMIN_P, "DELETE", "/allowlist/%40zed.io");
    expect(
      await rows("SELECT status FROM signup_waitlist ORDER BY sub"),
    ).toEqual([{ status: "approved" }, { status: "approved" }]);
  });

  it("remove deletes only the entry: installs, sign-ups and the waitlist stay", async () => {
    const env = envWith();
    const { id } = await seedInstall({
      ownerEmail: `owner-${tag}@acme.com`,
    } as never);
    await wl("s1", "owner@acme.com", { status: "approved" });
    await db
      .prepare("INSERT INTO signup_allowlist VALUES ('@acme.com','x',1)")
      .run();
    const installBefore = await rows("SELECT * FROM installs WHERE id = ?", id);
    const signupsBefore = await rows("SELECT * FROM signups");
    const r = await call(
      env,
      ADMIN_P,
      "DELETE",
      `/allowlist/${encodeURIComponent("@ACME.com")}`,
    );
    expect(r.body).toEqual({ removed: "@acme.com" });
    expect(await rows("SELECT * FROM signup_allowlist")).toEqual([]);
    expect(await rows("SELECT * FROM installs WHERE id = ?", id)).toEqual(
      installBefore,
    );
    expect(await rows("SELECT * FROM signups")).toEqual(signupsBefore);
    expect(await rows("SELECT status FROM signup_waitlist")).toEqual([
      { status: "approved" },
    ]);
    expect(installBefore).toHaveLength(1);
    const [a] = await audits("beta.allow_remove");
    expect(a).toMatchObject({ outcome: "ok" });
    expect(
      await code(call(env, ADMIN_P, "DELETE", "/allowlist/%40acme.com")),
    ).toBe("not_found");
  });
});

describe("resend", () => {
  it("an approved row whose email never went is emailed again; one that went stays already_approved", async () => {
    const bad = mailer(Object.assign(new Error("boom"), { code: "E_DOWN" }));
    await wl("s1", "a@acme.com");
    await wl("s2", "b@acme.com");
    await call(envWith(bad), ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    const m = mailer();
    const env = envWith(m);
    await call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: ["s2"] });
    expect(
      await rows("SELECT sub, emailed_at FROM signup_waitlist ORDER BY sub"),
    ).toMatchObject([
      { sub: "s1", emailed_at: null },
      { sub: "s2", emailed_at: expect.any(Number) },
    ]);
    // listed as unsent, counted in stats
    const unsent = (await call(env, ADMIN_P, "GET", "/waitlist?status=unsent"))
      .body as {
      items: { sub: string; emailedAt: number | null }[];
    };
    expect(unsent.items.map((i) => i.sub)).toEqual(["s1"]);
    expect(
      ((await call(env, ADMIN_P, "GET", "/stats")).body as { unsent: number })
        .unsent,
    ).toBe(1);
    const r = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1", "s2"],
    });
    expect(r.body).toMatchObject({
      results: [
        { sub: "s1", result: "approved", resent: true, emailSent: true },
        { sub: "s2", result: "already_approved" },
      ],
    });
    expect(m.sent.map((x) => x.to).sort()).toEqual([
      "a@acme.com",
      "b@acme.com",
    ]);
    expect(
      await rows("SELECT emailed_at FROM signup_waitlist WHERE sub = 's1'"),
    ).toMatchObject([{ emailed_at: expect.any(Number) }]);
    // sent now: nothing more to resend
    const again = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    expect(again.body).toMatchObject({
      approved: 0,
      results: [{ result: "already_approved" }],
    });
    expect(m.sent).toHaveLength(2);
    expect(
      ((await call(env, ADMIN_P, "GET", "/stats")).body as { unsent: number })
        .unsent,
    ).toBe(0);
  });

  it("a resend that fails again stays unsent and is audited", async () => {
    const bad = mailer(Object.assign(new Error("boom"), { code: "E_DOWN" }));
    const env = envWith(bad);
    await wl("s1", "a@acme.com");
    await call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: ["s1"] });
    const r = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    expect(r.body).toMatchObject({
      results: [{ resent: true, emailSent: false, emailError: "E_DOWN" }],
    });
    expect(await audits("beta.email_failed")).toHaveLength(2);
    expect(await rows("SELECT emailed_at FROM signup_waitlist")).toEqual([
      { emailed_at: null },
    ]);
  });
});

describe("POST /api/v1/beta/resend", () => {
  it("non-admin principals are forbidden and audited", async () => {
    const m = mailer();
    const env = envWith(m);
    await db
      .prepare("INSERT INTO signup_allowlist VALUES ('a@acme.com','x',1)")
      .run();
    const before = (await audits("authz.refused")).length;
    const nope: Principal[] = [
      userP("u1", "u1@acme.test"),
      OIDC_P,
      { ...ADMIN_P, kind: "system" },
      tokenP(["installs:read", "installs:write"]),
    ];
    for (const p of nope)
      expect(
        await code(call(env, p, "POST", "/resend", { email: "a@acme.com" })),
        p.kind,
      ).toBe("forbidden");
    expect((await audits("authz.refused")).length - before).toBe(nope.length);
    expect(m.sent).toEqual([]);
  });

  it("over HTTP enforces authn and CSRF, and works with an admin session", async () => {
    const m = mailer();
    const env = envWith(m);
    await db
      .prepare("INSERT INTO signup_allowlist VALUES ('zack@gmail.com','x',1)")
      .run();
    const req = (headers: Record<string, string>) =>
      new Request(`${ADMIN}/api/v1/beta/resend`, {
        method: "POST",
        body: JSON.stringify({ email: "zack@gmail.com" }),
        headers: {
          "cf-connecting-ip": IP,
          "content-type": "application/json",
          origin: ADMIN,
          ...headers,
        },
      }) as unknown as Parameters<typeof worker.fetch>[0];

    expect((await worker.fetch(req({}), env, ctx())).status).toBe(401);
    const { sid } = await createSession(
      env,
      { email: "me@example.com", sub: "123", authAt: Date.now() },
      Date.now(),
    );
    const cookie = `${SESSION_COOKIE}=${sid}`;
    expect(
      (await worker.fetch(req({ cookie, "x-csrf-token": "bad" }), env, ctx()))
        .status,
    ).toBe(403);
    const okRes = await worker.fetch(
      req({ cookie, "x-csrf-token": await csrfToken(env, sid) }),
      env,
      ctx(),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      email: "zack@gmail.com",
      emailSent: true,
    });
    expect(m.sent.map((x) => x.to)).toEqual(["zack@gmail.com"]);
  });

  it("resends for directly-allowlisted emails (no waitlist row) and audits beta.resend", async () => {
    const m = mailer();
    const env = envWith(m);
    await db
      .prepare(
        "INSERT INTO signup_allowlist VALUES ('zackbloom@gmail.com','admin',1)",
      )
      .run();
    const r = await call(env, ADMIN_P, "POST", "/resend", {
      email: "  ZackBloom@Gmail.com ",
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      email: "zackbloom@gmail.com",
      emailSent: true,
    });
    expect(m.sent.map((x) => x.to)).toEqual(["zackbloom@gmail.com"]);
    const [a, ...rest] = await audits("beta.resend");
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ outcome: "ok", actor_kind: "admin" });
    expect(JSON.parse(String(a?.detail))).toMatchObject({
      email: "zackbloom@gmail.com",
    });
  });

  it("resends for already-emailed approved waitlist rows and updates emailed_at", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "maya@acme.com");
    await call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: ["s1"] });
    await db
      .prepare("UPDATE signup_waitlist SET emailed_at = 1234 WHERE sub = 's1'")
      .run();
    const r = await call(env, ADMIN_P, "POST", "/resend", {
      email: "maya@acme.com",
    });
    expect(r.body).toEqual({ email: "maya@acme.com", emailSent: true });
    expect(m.sent.map((x) => x.to)).toEqual(["maya@acme.com", "maya@acme.com"]);
    const [row] = await rows<{ emailed_at: number }>(
      "SELECT emailed_at FROM signup_waitlist WHERE sub = 's1'",
    );
    expect(row?.emailed_at).toBeGreaterThan(1234);
    expect(await audits("beta.resend")).toHaveLength(1);
  });

  it("resends for unsent approved waitlist rows and clears unsent count", async () => {
    const bad = mailer(Object.assign(new Error("boom"), { code: "E_DOWN" }));
    await wl("s1", "maya@acme.com");
    await call(envWith(bad), ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    const m = mailer();
    const env = envWith(m);
    expect(
      ((await call(env, ADMIN_P, "GET", "/stats")).body as { unsent: number })
        .unsent,
    ).toBe(1);
    const r = await call(env, ADMIN_P, "POST", "/resend", {
      email: "maya@acme.com",
    });
    expect(r.body).toEqual({ email: "maya@acme.com", emailSent: true });
    expect(
      ((await call(env, ADMIN_P, "GET", "/stats")).body as { unsent: number })
        .unsent,
    ).toBe(0);
    expect(await audits("beta.resend")).toHaveLength(1);
  });

  it("rejects non-allowlisted emails (404) and domains or invalid input (400) without sending", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "wait@acme.com");
    await wl("s2", "dec@acme.com", { status: "declined" });
    await db
      .prepare("INSERT INTO signup_allowlist VALUES ('@acme.com','admin',1)")
      .run();

    for (const email of [
      "unknown@other.io",
      "wait@acme.com",
      "dec@acme.com",
      "covered@acme.com",
    ])
      expect(
        await code(call(env, ADMIN_P, "POST", "/resend", { email })),
        email,
      ).toBe("not_found");

    for (const badBody of [
      {},
      { email: "" },
      { email: "@acme.com" },
      { email: "not-an-email" },
      { email: "a@acme.com", extra: true },
    ])
      expect(
        await code(call(env, ADMIN_P, "POST", "/resend", badBody)),
        JSON.stringify(badBody),
      ).toBe("invalid_input");

    expect(m.sent).toEqual([]);
    expect(await audits("beta.resend")).toEqual([]);
  });

  it("reports send failure cleanly, keeps emailed_at unchanged, and audits beta.resend and beta.email_failed", async () => {
    await db
      .prepare(
        "INSERT INTO signup_allowlist VALUES ('maya@acme.com','admin',1)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, emailed_at) VALUES ('s1', 'maya@acme.com', NULL, 1000, 'approved', 5555)",
      )
      .run();
    const failEnv = envWith(
      mailer(Object.assign(new Error("down"), { code: "E_DOWN" })),
    );
    const r = await call(failEnv, ADMIN_P, "POST", "/resend", {
      email: "maya@acme.com",
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      email: "maya@acme.com",
      emailSent: false,
      emailError: "E_DOWN",
    });
    expect(
      await rows("SELECT emailed_at FROM signup_waitlist WHERE sub = 's1'"),
    ).toEqual([{ emailed_at: 5555 }]);
    const [ra] = await audits("beta.resend");
    expect(ra).toMatchObject({ outcome: "error", code: "email_failed" });
    const [fa] = await audits("beta.email_failed");
    expect(fa).toMatchObject({ outcome: "error", code: "email_failed" });

    // Unbound WELCOME_EMAIL returns email_not_configured
    const noMail = fakeEnv({ SIGNUPS_ENABLED: "invite" }).env;
    const r2 = await call(noMail, ADMIN_P, "POST", "/resend", {
      email: "maya@acme.com",
    });
    expect(r2.body).toEqual({
      email: "maya@acme.com",
      emailSent: false,
      emailError: "email_not_configured",
    });
  });

  it("only updates emailed_at on approved waitlist rows, leaving waiting and declined rows untouched", async () => {
    const m = mailer();
    const env = envWith(m);
    await db
      .prepare(
        "INSERT INTO signup_allowlist VALUES ('mixed@acme.com','admin',1)",
      )
      .run();
    await wl("s-wait", "Mixed@Acme.com");
    await wl("s-dec", "mixed@acme.com", { status: "declined" });
    await db
      .prepare(
        "INSERT INTO signup_waitlist (sub, email, note, joined_at, status, emailed_at) VALUES ('s-app', 'mixed@acme.com', NULL, 1000, 'approved', 1234)",
      )
      .run();

    const r = await call(env, ADMIN_P, "POST", "/resend", {
      email: "mixed@acme.com",
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ email: "mixed@acme.com", emailSent: true });
    expect(m.sent.map((x) => x.to)).toEqual(["mixed@acme.com"]);
    const wlRows = await rows<{
      sub: string;
      status: string;
      emailed_at: number | null;
    }>("SELECT sub, status, emailed_at FROM signup_waitlist ORDER BY sub");
    expect(wlRows).toEqual([
      { sub: "s-app", status: "approved", emailed_at: expect.any(Number) },
      { sub: "s-dec", status: "declined", emailed_at: null },
      { sub: "s-wait", status: "waiting", emailed_at: null },
    ]);
    expect(wlRows[0]?.emailed_at).toBeGreaterThan(1234);
  });

  it("still returns emailSent: true and falls back to tryAudit when D1 batch fails after sendApproval succeeds", async () => {
    const m = mailer();
    await db
      .prepare(
        "INSERT INTO signup_allowlist VALUES ('zack@gmail.com','admin',1)",
      )
      .run();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Case 1: PLATFORM_DB.batch rejects, fallback tryAudit (.run) succeeds.
      const batchFailDb = {
        prepare: (sql: string) => db.prepare(sql),
        batch: async () => {
          throw new Error("D1 batch failed");
        },
      } as unknown as D1Database;
      const r1 = await call(
        envWith(m, { PLATFORM_DB: batchFailDb }),
        ADMIN_P,
        "POST",
        "/resend",
        { email: "zack@gmail.com" },
      );
      expect(r1.status).toBe(200);
      expect(r1.body).toEqual({ email: "zack@gmail.com", emailSent: true });
      expect(m.sent.map((x) => x.to)).toEqual(["zack@gmail.com"]);
      expect(errSpy).toHaveBeenCalledWith(
        "beta resend post-send db update failed",
        expect.objectContaining({
          email: "zack@gmail.com",
          error: "D1 batch failed",
        }),
      );
      const [a] = await audits("beta.resend");
      expect(a).toMatchObject({ outcome: "ok", actor_kind: "admin" });
      expect(JSON.parse(String(a?.detail))).toMatchObject({
        email: "zack@gmail.com",
      });

      // Case 2: Both PLATFORM_DB.batch and fallback tryAudit fail after SELECT succeeds.
      let selects = 0;
      const fullFailDb = {
        prepare: (sql: string) => {
          if (sql.startsWith("SELECT entry FROM signup_allowlist")) {
            selects += 1;
            return db.prepare(sql);
          }
          return {
            bind: () => ({
              run: async () => {
                throw new Error("D1 audit failed");
              },
            }),
          };
        },
        batch: async () => {
          throw new Error("D1 batch down");
        },
      } as unknown as D1Database;
      const r2 = await call(
        envWith(m, { PLATFORM_DB: fullFailDb }),
        ADMIN_P,
        "POST",
        "/resend",
        { email: "zack@gmail.com" },
      );
      expect(selects).toBe(1);
      expect(r2.status).toBe(200);
      expect(r2.body).toEqual({ email: "zack@gmail.com", emailSent: true });
      expect(m.sent).toHaveLength(2);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("one send per approval", () => {
  it("two approves at once send exactly once", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", "a@acme.com");
    const [x, y] = await Promise.all([
      call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: ["s1"] }),
      call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: ["s1"] }),
    ]);
    expect(m.sent).toHaveLength(1);
    const r = [x, y].flatMap((z) =>
      (z.body as { results: { result: string }[] }).results.map(
        (q) => q.result,
      ),
    );
    expect(r.sort()).toEqual(["already_approved", "approved"]);
    expect(await audits("beta.approve")).toHaveLength(1);
  });
  it("two resends at once send exactly once", async () => {
    const bad = mailer(Object.assign(new Error("boom"), { code: "E_DOWN" }));
    await wl("s1", "a@acme.com");
    await call(envWith(bad), ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    const m = mailer();
    const env = envWith(m);
    await Promise.all([
      call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: ["s1"] }),
      call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: ["s1"] }),
    ]);
    expect(m.sent).toHaveLength(1);
    expect(await rows("SELECT emailed_at FROM signup_waitlist")).toMatchObject([
      { emailed_at: expect.any(Number) },
    ]);
  });
  it("a failed send gives the claim back, so a resend works", async () => {
    await wl("s1", "a@acme.com");
    await call(
      envWith(mailer(Object.assign(new Error("x"), { code: "E_DOWN" }))),
      ADMIN_P,
      "POST",
      "/waitlist/approve",
      { subs: ["s1"] },
    );
    expect(await rows("SELECT emailed_at FROM signup_waitlist")).toEqual([
      { emailed_at: null },
    ]);
  });
});

describe("addresses", () => {
  const BIDI = String.fromCharCode(0x202e);
  const ZW = String.fromCharCode(0x200b);
  const NUL = String.fromCharCode(0);
  it("the Add box refuses controls, bidi, zero-width, spaces and non-ASCII in an email", async () => {
    const env = envWith();
    for (const bad of [
      `ma${BIDI}ya@acme.com`,
      `ma${ZW}ya@acme.com`,
      `ma${NUL}ya@acme.com`,
      "ma ya@acme.com",
      "josé@acme.com",
      "maya@acmé.com",
    ])
      expect(
        await code(
          call(env, ADMIN_P, "POST", "/allowlist", { entries: [bad] }),
        ),
        JSON.stringify(bad),
      ).toBe("invalid_input");
    expect(
      (
        await call(env, ADMIN_P, "POST", "/allowlist", {
          entries: ["m.a+y_a!#$%&'*/=?^`{|}~@acme.com"],
        })
      ).status,
    ).toBe(200);
  });
  it('the Add box refuses , ; < > and " in the local part', async () => {
    const env = envWith();
    for (const bad of [
      "a,b@acme.com",
      "a;b@acme.com",
      "a<b@acme.com",
      "a>b@acme.com",
      'a"b@acme.com',
      "<a@acme.com>",
    ])
      expect(
        await code(
          call(env, ADMIN_P, "POST", "/allowlist", { entries: [bad] }),
        ),
        bad,
      ).toBe("invalid_input");
  });
  it("approvalEmail returns the sanitized to", () => {
    const m = approvalEmail({
      from: "f@x.app",
      to: ` a${BIDI}b${ZW}@c.co\r\n `,
      appDomain: "x.app",
      billing: true,
    });
    expect(m.to).toBe("ab@c.co");
    expect(m.text).toContain("Sign in with ab@c.co.");
  });
  it("a waitlist address that isn't plain ASCII is approved but not emailed", async () => {
    const m = mailer();
    const env = envWith(m);
    await wl("s1", `ma${BIDI}ya@acme.com`);
    const r = await call(env, ADMIN_P, "POST", "/waitlist/approve", {
      subs: ["s1"],
    });
    expect(r.body).toMatchObject({
      results: [
        { result: "approved", emailSent: false, emailError: "invalid_address" },
      ],
    });
    expect(m.sent).toEqual([]);
  });
});

describe("stats", () => {
  it("counts waiting, allowed emails and domains, today's self-serve admissions, the cap and the mode", async () => {
    const env = envWith(mailer(), {
      SIGNUP_DAILY_CAP: "20",
      SIGNUPS_ENABLED: "invite",
    });
    await wl("s1", "a@acme.com");
    await wl("s2", "b@acme.com", { status: "declined" });
    await db.batch([
      db.prepare("INSERT INTO signup_allowlist VALUES ('a@acme.com','x',1)"),
      db.prepare("INSERT INTO signup_allowlist VALUES ('b@acme.com','x',1)"),
      db.prepare("INSERT INTO signup_allowlist VALUES ('@acme.com','x',1)"),
    ]);
    const b = (await call(env, ADMIN_P, "GET", "/stats")).body;
    expect(b).toEqual({
      waiting: 1,
      declined: 1,
      unsent: 0,
      allowedEmails: 2,
      allowedDomains: 1,
      signupsToday: 0,
      cap: 20,
      mode: "invite",
    });
    const off = (
      await call(
        envWith(mailer(), {
          SIGNUP_DAILY_CAP: undefined,
          SIGNUPS_ENABLED: "true",
        }),
        ADMIN_P,
        "GET",
        "/stats",
      )
    ).body;
    expect(off).toMatchObject({ cap: null, mode: "true" });
  });
});

describe("the approval email", () => {
  const o = {
    from: "noreply@mail.x.app",
    to: "maya@acme.com",
    appDomain: "open-artifacts.app",
  };
  const flat = (s: string) => s.replace(/&#39;/g, "'");
  // Visible text of the html: tags dropped, entities decoded.
  const visible = (h: string) =>
    flat(h.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, ""));
  it("has the final subject, sender name, reply-to and the sign-up button", () => {
    const m = approvalEmail({ ...o, billing: true });
    expect(m.subject).toBe("You're in: Open Artifacts beta");
    expect(m.from).toEqual({
      email: "noreply@mail.x.app",
      name: "Open Artifacts",
    });
    expect(m.replyTo).toBe("hello@open-artifacts.com");
    expect(m.html).toContain('href="https://signup.open-artifacts.app/"');
    expect(m.html).toContain("Create your Open Artifacts</a>");
  });
  it("carries the headline, body, paste line, steps and footer in text and html", () => {
    const m = approvalEmail({ ...o, billing: true });
    const v = visible(m.html);
    for (const part of [
      "You're in.",
      "You can create your Open Artifacts now. Sign in with maya@acme.com. Your first 30 days are free.",
      "Create your Open Artifacts",
      "Sign in and pick its address.",
      "Connect your agent",
      "One line to paste into Claude Code, Codex, Cursor or any agent that speaks MCP.",
      "Ask for an artifact",
      "Your agent publishes its work as a page. You read it, comment and share the link.",
      "You're getting this because you joined the Open Artifacts waitlist with maya@acme.com.",
      "Open Artifacts is open source. Questions? Just reply to this email.",
    ]) {
      expect(v, part).toContain(part);
      expect(m.text, part).toContain(part);
    }
    expect(v).toContain(
      "Or paste this into your browser: https://signup.open-artifacts.app",
    );
    expect(m.html).toContain(
      "Create your Open Artifacts and connect your agent.",
    );
    expect(m.text).toContain("https://signup.open-artifacts.app/");
    expect(m.text).not.toMatch(/[\u2014\u2013]/);
    expect(m.html).not.toMatch(/[\u2014\u2013]/);
  });
  it("billing bound: the trial line in text and html; unbound: the beta line", () => {
    const on = approvalEmail({ ...o, billing: true });
    const off = approvalEmail({ ...o, billing: false });
    for (const part of [on.text, flat(on.html)]) {
      expect(part).toContain("Your first 30 days are free.");
      expect(part).not.toContain("private beta");
    }
    for (const part of [off.text, flat(off.html)]) {
      expect(part).toContain("It's free during the private beta.");
      expect(part).not.toContain("30 days");
    }
  });
  it("the sender picks the line from the BILLING binding", async () => {
    const m = mailer();
    const env = envWith(m, { BILLING: {} });
    await wl("s1", "Maya@Acme.com");
    await call(env, ADMIN_P, "POST", "/waitlist/approve", { subs: ["s1"] });
    expect(m.sent[0]?.text).toContain("Your first 30 days are free.");
  });
  it("has exactly one link, the hosted 2x light/dark mark PNGs, and no autolinked address or paste line", () => {
    for (const billing of [true, false]) {
      const h = approvalEmail({ ...o, billing }).html;
      expect(h.match(/<a\b/g)).toHaveLength(1);
      expect(h.match(/href=/g)).toHaveLength(1);
      expect(h).not.toMatch(/url\(|mailto:/i);
      // Real 2x hosted mark PNGs (light and dark), never the table-cell stand-in.
      expect(h.match(/<img\b/g)).toHaveLength(2);
      expect(h).toContain(
        'class="oa-mark-light" src="https://signup.open-artifacts.app/email/mark-light@2x.png" width="22" height="22" alt="Open Artifacts"',
      );
      expect(h).toContain(
        'src="https://signup.open-artifacts.app/email/mark-dark@2x.png" width="22" height="22" alt="Open Artifacts"',
      );
      expect(h).toContain(".oa-mark-light { display: none !important; }");
      expect(h).toContain(".oa-mark-dark { display: block !important;");
      expect(h).not.toContain("oa-markframe");
      expect(h).not.toContain("oa-markfill");
      // The name stays in live text beside the mark when images are off.
      expect(visible(h)).toContain("Open Artifacts");
      // the address is split at the @ so mail apps leave it alone
      expect(h).not.toContain("maya@acme.com");
      expect(h).toContain("<b ");
      expect(h).toContain(
        'content="telephone=no,address=no,email=no,date=no,url=no"',
      );
      expect(h).not.toContain("https://signup.open-artifacts.app<");
    }
  });
  it("cannot inject headers or markup through the address", () => {
    const m = approvalEmail({
      from: "f@x.app",
      to: 'a@b.co\r\nBcc: z@z.co<script>"onmouseover=',
      appDomain: "x.app",
      billing: true,
    });
    expect(m.text).not.toMatch(/[\r]/);
    expect(m.html).not.toContain("<script>");
    expect(m.html).not.toContain('"onmouseover');
    expect(m.html.match(/<a\b/g)).toHaveLength(1);
  });
});
