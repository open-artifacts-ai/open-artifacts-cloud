import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  CONTACTS_SEED_KEY,
  CONTACTS_SYNC_KEY,
  contactsDue,
} from "../src/provapi/contacts.js";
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
// billing contact (Product's call on open-artifacts#3118). Each tick the
// scheduler (1) seeds billing with installs.owner_email for every install it
// has not sent yet (a rowid cursor), the baseline a first handover compares
// against, and (2) reads billing's change feed after its seq cursor and sets
// installs.owner_email to each changed contact, with a hosted_audit row,
// never on a deleted install. Both cursors are durable (platform_state), so
// nothing is skipped or starved however many there are.

beforeAll(migrate);
beforeEach(reset);
afterEach(() => vi.restoreAllMocks());

const NOW = Date.UTC(2026, 11, 3, 12, 0);

type Change = {
  installId: string;
  email: string;
  fromEmail: string;
  seq: number;
};

/** Billing's /contacts feed and /contacts/seed, as far as the duty uses them. */
function billing(
  o: {
    status?: number;
    bad?: boolean;
    seedStatus?: number;
    /** Awaited after a feed page is read, before it is returned. */
    holdRead?: () => Promise<void> | undefined;
  } = {},
) {
  const changes: Change[] = [];
  const seeded = new Map<string, string>();
  const reads: string[] = [];
  const seeds: number[] = [];
  let settles = 0;
  const BILLING = {
    fetch: async (input: string, init?: RequestInit) => {
      const u = new URL(input);
      if (u.pathname === "/contacts/seed") {
        expect(init?.method).toBe("POST");
        if (o.seedStatus) return new Response("x", { status: o.seedStatus });
        const body = JSON.parse(String(init?.body)) as {
          contacts: { installId: string; email: string }[];
        };
        seeds.push(body.contacts.length);
        for (const c of body.contacts)
          if (!seeded.has(c.installId)) seeded.set(c.installId, c.email);
        return Response.json({ seeded: body.contacts.length });
      }
      if (u.pathname === "/contacts/settle") {
        expect(init?.method).toBe("POST");
        settles++;
        return Response.json({ settled: 0, pending: 0 });
      }
      expect(u.pathname).toBe("/contacts");
      reads.push(u.search);
      if (o.status) return new Response("x", { status: o.status });
      if (o.bad) return Response.json({ nope: true });
      const after = Number(u.searchParams.get("after"));
      const limit = Number(u.searchParams.get("limit"));
      const page = changes.filter((c) => c.seq > after).slice(0, limit);
      await o.holdRead?.();
      return Response.json({
        contacts: page,
        next: page.length === limit ? (page.at(-1)?.seq ?? null) : null,
      });
    },
  } as unknown as Fetcher;
  let seq = 0;
  /** A handover in billing: the install's contact moves to a new seq. */
  const hand = (id: string, fromEmail: string, email: string) => {
    const i = changes.findIndex((c) => c.installId === id);
    if (i >= 0) changes.splice(i, 1);
    changes.push({ installId: id, email, fromEmail, seq: ++seq });
  };
  const env = { PLATFORM_DB: db, OA_ENV: "staging", BILLING } as ProvapiEnv;
  return { env, hand, seeded, reads, seeds, settles: () => settles };
}

const ownerOf = async (id: string) =>
  (await rows("SELECT owner_email FROM installs WHERE id = ?1", id))[0]
    ?.owner_email;
const audits = (id: string) =>
  rows(
    "SELECT actor, action, detail FROM hosted_audit WHERE install_id = ?1 AND action = 'install.contact'",
    id,
  );
/** A promise and its resolver: a signal, never a sleep. */
function signal() {
  let fire = () => {};
  const p = new Promise<void>((r) => {
    fire = r;
  });
  return { p, fire };
}

const cursor = async (key: string) =>
  (await rows("SELECT value FROM platform_state WHERE key = ?1", key))[0]
    ?.value;

describe("contactsDue: the seed (cloud #721)", () => {
  it("sends every install's owner_email once, lowercased, never a deleted one, and remembers where it got to", async () => {
    const a = installId();
    const gone = installId();
    await install(a, { owner_email: "Founder@Acme.test" });
    await install(gone, { owner_email: "x@gone.test", state: "deleted" });
    const b = billing();
    await contactsDue(b.env, NOW);
    expect([...b.seeded]).toEqual([[a, "founder@acme.test"]]);
    expect(await cursor(CONTACTS_SEED_KEY)).toBeGreaterThan(0);
    // A new install is sent on the next tick, and only it.
    const c = installId();
    await install(c, { owner_email: "new@c.test" });
    await contactsDue(b.env, NOW + 120_000);
    expect(b.seeds).toEqual([1, 1]);
    expect(b.seeded.get(c)).toBe("new@c.test");
  });

  it("pages through every install, however many, across ticks", async () => {
    const ids = Array.from({ length: 7 }, () => installId());
    for (const id of ids) await install(id, { owner_email: `${id}@x.test` });
    const b = billing();
    await contactsDue(b.env, NOW, { page: 2, maxPages: 2 });
    expect(b.seeded.size).toBe(4);
    await contactsDue(b.env, NOW + 120_000, { page: 2, maxPages: 2 });
    expect(b.seeded.size).toBe(7);
    expect(b.seeds).toEqual([2, 2, 2, 1]);
  });

  it("a failed seed keeps the cursor, so the next tick sends the same installs", async () => {
    const a = installId();
    await install(a, { owner_email: "a@x.test" });
    const down = billing({ seedStatus: 503 });
    const cat = await contactsDue(down.env, NOW).then(
      () => "ok",
      (e) => (e instanceof DutyFailure ? e.category : "other"),
    );
    expect(cat).toBe("rpc_error");
    expect(await cursor(CONTACTS_SEED_KEY)).toBeUndefined();
    const up = billing();
    await contactsDue(up.env, NOW + 120_000);
    expect(up.seeded.get(a)).toBe("a@x.test");
  });
});

describe("contactsDue: the sync (cloud #721)", () => {
  it("sets installs.owner_email to the changed contact, once, with an audit row and no address in it", async () => {
    const id = installId();
    await install(id, { owner_email: "founder@acme.test" });
    const b = billing();
    b.hand(id, "founder@acme.test", "second@acme.test");
    await contactsDue(b.env, NOW);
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
    expect(await cursor(CONTACTS_SYNC_KEY)).toBe(1);
    // The next tick reads after the cursor and changes nothing.
    await contactsDue(b.env, NOW + 120_000);
    expect(await audits(id)).toHaveLength(1);
    expect(b.reads.at(-1)).toContain("after=1");
  });

  it("an install changed again later is picked up from the feed on the next tick", async () => {
    const id = installId();
    await install(id, { owner_email: "a@x.test" });
    const b = billing();
    b.hand(id, "a@x.test", "b@x.test");
    await contactsDue(b.env, NOW);
    b.hand(id, "b@x.test", "c@x.test");
    await contactsDue(b.env, NOW + 120_000);
    expect(await ownerOf(id)).toBe("c@x.test");
    expect(await audits(id)).toHaveLength(2);
    expect(await cursor(CONTACTS_SYNC_KEY)).toBe(2);
  });

  it("drains every pending change in one tick, past one page", async () => {
    const ids = Array.from({ length: 5 }, () => installId());
    const b = billing();
    for (const id of ids) {
      await install(id, { owner_email: "a@x.test" });
      b.hand(id, "a@x.test", "b@x.test");
    }
    await contactsDue(b.env, NOW, { page: 2 });
    for (const id of ids) expect(await ownerOf(id)).toBe("b@x.test");
    expect(await cursor(CONTACTS_SYNC_KEY)).toBe(5);
  });

  it("more changes than one tick's pages: the cursor holds, the rest land next tick, none skipped", async () => {
    const ids = Array.from({ length: 5 }, () => installId());
    const b = billing();
    for (const id of ids) {
      await install(id, { owner_email: "a@x.test" });
      b.hand(id, "a@x.test", "b@x.test");
    }
    await contactsDue(b.env, NOW, { page: 2, maxPages: 1 });
    expect(await cursor(CONTACTS_SYNC_KEY)).toBe(2);
    await contactsDue(b.env, NOW + 120_000, { page: 2, maxPages: 1 });
    await contactsDue(b.env, NOW + 240_000, { page: 2, maxPages: 1 });
    for (const id of ids) expect(await ownerOf(id)).toBe("b@x.test");
    expect(await cursor(CONTACTS_SYNC_KEY)).toBe(5);
  });

  it("two overlapping ticks: the older tick's stale change never restores the old owner", async () => {
    const id = installId();
    await install(id, { owner_email: "a@x.test" });
    // The older tick reads change 1 (a -> b) and pauses; meanwhile change 2
    // (b -> c) lands and a newer tick applies it; then the older resumes.
    const read = signal();
    const release = signal();
    let first = true;
    const older = billing({
      holdRead: () => {
        if (!first) return undefined;
        first = false;
        read.fire();
        return release.p;
      },
    });
    older.hand(id, "a@x.test", "b@x.test");
    const tick1 = contactsDue(older.env, NOW);
    await read.p;
    older.hand(id, "b@x.test", "c@x.test");
    await contactsDue(older.env, NOW + 1);
    expect(await ownerOf(id)).toBe("c@x.test");
    release.fire();
    await tick1;
    expect(await ownerOf(id)).toBe("c@x.test");
    expect(await cursor(CONTACTS_SYNC_KEY)).toBe(2);
    // One audit row, the newer change's: none for the stale one.
    expect(await audits(id)).toHaveLength(1);
    // The next tick finds nothing to change.
    await contactsDue(older.env, NOW + 120_000);
    expect(await ownerOf(id)).toBe("c@x.test");
    expect(await audits(id)).toHaveLength(1);
  });

  it("asks billing to settle Stripe every tick", async () => {
    const b = billing();
    await contactsDue(b.env, NOW);
    await contactsDue(b.env, NOW + 120_000);
    expect(b.settles()).toBe(2);
  });

  it("compares the stored address case-insensitively", async () => {
    const id = installId();
    await install(id, { owner_email: "Second@ACME.test" });
    const b = billing();
    b.hand(id, "founder@acme.test", "second@acme.test");
    await contactsDue(b.env, NOW);
    expect(await ownerOf(id)).toBe("Second@ACME.test");
    expect(await audits(id)).toEqual([]);
  });

  it("a record that was not the handover's fromEmail still follows the contact, audited matched:false and logged", async () => {
    const id = installId();
    await install(id, { owner_email: "someone-else@acme.test" });
    const b = billing();
    b.hand(id, "founder@acme.test", "second@acme.test");
    const lines = captureLogs(vi.spyOn);
    await contactsDue(b.env, NOW);
    expect(await ownerOf(id)).toBe("second@acme.test");
    expect((await audits(id))[0]?.detail).toBe(
      JSON.stringify({ matched: false }),
    );
    expect(lines).toContain("provapi contacts synced 1 unmatched 1");
  });

  it("never touches a deleted install", async () => {
    const gone = installId();
    await install(gone, { owner_email: "founder@acme.test", state: "deleted" });
    const b = billing();
    b.hand(gone, "founder@acme.test", "second@acme.test");
    await contactsDue(b.env, NOW);
    expect(await ownerOf(gone)).toBe("founder@acme.test");
    expect(await audits(gone)).toEqual([]);
  });

  it("skips a malformed entry and keeps the rest", async () => {
    const id = installId();
    await install(id, { owner_email: "a@x.test" });
    const b = billing();
    b.hand("nope", "a@x.test", "b@x.test");
    b.hand(id, "a@x.test", "not an address");
    await contactsDue(b.env, NOW);
    expect(await ownerOf(id)).toBe("a@x.test");
    expect(await cursor(CONTACTS_SYNC_KEY)).toBe(2);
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
    expect(await cat(contactsDue(billing({ status: 503 }).env, NOW))).toBe(
      "rpc_error",
    );
    expect(await cat(contactsDue(billing({ bad: true }).env, NOW))).toBe(
      "parse_error",
    );
  });
});
