import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CONTACT_PAGE, contactsDue } from "../src/provapi/contacts.js";
import type { ProvapiEnv } from "../src/provapi/env.js";
import { DutyFailure } from "../src/provapi/env.js";
import {
  captureLogs,
  db,
  install,
  installId,
  migrate,
  reset,
  rows,
} from "./provapi/db.js";

// Cloud #721: the install record's owner of record follows the hosted
// billing contact (Product's call on open-artifacts#3118). Billing lists the
// contacts (GET /contacts); each tick the scheduler sets installs.owner_email
// to the contact where it differs, with a hosted_audit row, never on a
// deleted install.

beforeAll(migrate);
beforeEach(reset);
afterEach(() => vi.restoreAllMocks());

const NOW = Date.UTC(2026, 11, 3, 12, 0);

type C = { installId: string; email: string; fromEmail: string };

function billing(contacts: C[], o: { status?: number; bad?: boolean } = {}) {
  const asked: URLSearchParams[] = [];
  const BILLING = {
    fetch: async (input: string) => {
      const u = new URL(input);
      expect(u.pathname).toBe("/contacts");
      asked.push(u.searchParams);
      if (o.status) return new Response("x", { status: o.status });
      if (o.bad) return Response.json({ nope: true });
      const after = u.searchParams.get("after") ?? "";
      const limit = Number(u.searchParams.get("limit"));
      const page = contacts
        .filter((c) => c.installId > after)
        .sort((a, b) => (a.installId < b.installId ? -1 : 1))
        .slice(0, limit);
      return Response.json({
        contacts: page,
        next: page.length === limit ? (page.at(-1)?.installId ?? null) : null,
      });
    },
  } as unknown as Fetcher;
  const env = { PLATFORM_DB: db, OA_ENV: "staging", BILLING } as ProvapiEnv;
  return { env, asked };
}

const ownerOf = async (id: string) =>
  (await rows("SELECT owner_email FROM installs WHERE id = ?1", id))[0]
    ?.owner_email;
const audits = (id: string) =>
  rows(
    "SELECT actor, action, detail FROM hosted_audit WHERE install_id = ?1 AND action = 'install.contact'",
    id,
  );

describe("contactsDue (cloud #721)", () => {
  it("sets installs.owner_email to the billing contact, once, with an audit row and no address in it", async () => {
    const id = installId();
    await install(id, { owner_email: "founder@acme.test" });
    const { env } = billing([
      {
        installId: id,
        email: "second@acme.test",
        fromEmail: "founder@acme.test",
      },
    ]);
    await contactsDue(env, NOW);
    expect(await ownerOf(id)).toBe("second@acme.test");
    const a = await audits(id);
    expect(a).toEqual([
      {
        actor: "system:scheduler",
        action: "install.contact",
        detail: JSON.stringify({ matched: true }),
      },
    ]);
    expect(JSON.stringify(a)).not.toMatch(/@/);
    // The next tick finds nothing to change.
    await contactsDue(env, NOW + 120_000);
    expect(await audits(id)).toHaveLength(1);
  });

  it("compares the stored address case-insensitively", async () => {
    const id = installId();
    await install(id, { owner_email: "Second@ACME.test" });
    const { env } = billing([
      {
        installId: id,
        email: "second@acme.test",
        fromEmail: "founder@acme.test",
      },
    ]);
    await contactsDue(env, NOW);
    expect(await ownerOf(id)).toBe("Second@ACME.test");
    expect(await audits(id)).toEqual([]);
  });

  it("a record that was not the handover's fromEmail still follows the contact, audited matched:false and logged", async () => {
    const id = installId();
    await install(id, { owner_email: "someone-else@acme.test" });
    const { env } = billing([
      {
        installId: id,
        email: "second@acme.test",
        fromEmail: "founder@acme.test",
      },
    ]);
    const lines = captureLogs(vi.spyOn);
    await contactsDue(env, NOW);
    expect(await ownerOf(id)).toBe("second@acme.test");
    expect((await audits(id))[0]?.detail).toBe(
      JSON.stringify({ matched: false }),
    );
    expect(lines).toContain("provapi contacts synced 1 unmatched 1");
  });

  it("never touches a deleted install or one billing doesn't list", async () => {
    const gone = installId();
    const other = installId();
    await install(gone, { owner_email: "founder@acme.test", state: "deleted" });
    await install(other, { owner_email: "keep@beta.test" });
    const { env } = billing([
      {
        installId: gone,
        email: "second@acme.test",
        fromEmail: "founder@acme.test",
      },
    ]);
    await contactsDue(env, NOW);
    expect(await ownerOf(gone)).toBe("founder@acme.test");
    expect(await ownerOf(other)).toBe("keep@beta.test");
    expect(await audits(gone)).toEqual([]);
  });

  it("reads every page", async () => {
    const ids = Array.from({ length: CONTACT_PAGE + 3 }, () => installId());
    for (const id of ids) await install(id, { owner_email: "a@x.test" });
    const { env, asked } = billing(
      ids.map((id) => ({
        installId: id,
        email: "b@x.test",
        fromEmail: "a@x.test",
      })),
    );
    await contactsDue(env, NOW);
    expect(asked).toHaveLength(2);
    for (const id of ids) expect(await ownerOf(id)).toBe("b@x.test");
  });

  it("skips a malformed entry and keeps the rest", async () => {
    const id = installId();
    await install(id, { owner_email: "a@x.test" });
    const { env } = billing([
      { installId: "nope", email: "b@x.test", fromEmail: "a@x.test" },
      { installId: id, email: "not an address", fromEmail: "a@x.test" },
    ]);
    await contactsDue(env, NOW);
    expect(await ownerOf(id)).toBe("a@x.test");
  });

  it("skips with no BILLING binding; fails with a fixed category: rpc_error, parse_error", async () => {
    const cat = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e) => (e instanceof DutyFailure ? e.category : "other"),
      );
    expect(
      await cat(
        contactsDue({ PLATFORM_DB: db, OA_ENV: "staging" } as ProvapiEnv, NOW),
      ),
    ).toBe("ok");
    expect(await cat(contactsDue(billing([], { status: 503 }).env, NOW))).toBe(
      "rpc_error",
    );
    expect(await cat(contactsDue(billing([], { bad: true }).env, NOW))).toBe(
      "parse_error",
    );
  });
});
