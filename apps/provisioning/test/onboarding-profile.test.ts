import { keyId, publicFromPkcs8, signRequest } from "@oa/auth-core";
import { ASSERTION_SKEW_MS, clearRegistryCache } from "@oa/broker-core";
import {
  InstallDetailSchema,
  InstallSummarySchema,
} from "@oa/provisioning-contract";
import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src/app.js";
import type { Env } from "../src/env.js";
import {
  ONBOARDING_CALLS_PER_MIN,
  ONBOARDING_PROFILE_MAX_BYTES,
  ONBOARDING_PROFILE_PATH,
  onboardingProfileSync,
} from "../src/routes/onboarding-profile.js";
import { call } from "./call.js";
import {
  ADMIN,
  ADMIN_P,
  API,
  ctx,
  db,
  fakeEnv,
  OIDC_P,
  pkcs8,
  resetDb,
  SIGNUP,
  seedInstall,
  userP,
} from "./fakes.js";

// open-artifacts-cloud#1192 Slice 1: signed onboarding profile sync through
// dispatch's LoginGate -> LoginChangeGate, plus R2 fleet filtering and R3 read.

const KEY = pkcs8(71);
const OTHER_KEY = pkcs8(72);
const ORIGIN = "https://login.oa.internal";
const NOW = 1_800_000_000_000;

async function registry(keys: Record<string, string>) {
  const entries = new Map<string, unknown>();
  for (const [id, key] of Object.entries(keys)) {
    const x = await publicFromPkcs8(key);
    entries.set(`install:${id}`, {
      installId: id,
      origin: `https://${id}.example.test`,
      keys: [{ kid: await keyId(x), x }],
    });
  }
  return {
    get: async (k: string) => entries.get(k) ?? null,
  } as unknown as KVNamespace;
}

let seq = 0;
const nonce = () => `onboard-nonce-${String(++seq).padStart(12, "0")}`;

async function signedReq(
  payload: Record<string, unknown> | string,
  opts: {
    install: string;
    key?: string;
    path?: string;
    signPath?: string;
    method?: string;
    url?: string;
    headers?: Record<string, string>;
  },
): Promise<Request> {
  const path = opts.path ?? ONBOARDING_PROFILE_PATH;
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  const key = opts.key ?? KEY;
  const kid = await keyId(await publicFromPkcs8(key));
  return new Request(opts.url ?? `${ORIGIN}${path}`, {
    method: opts.method ?? "POST",
    headers: {
      "content-type": "application/json",
      "x-oa-gate-install": opts.install,
      "x-oa-kid": kid,
      "x-oa-sig": await signRequest(key, opts.signPath ?? path, kid, text),
      ...opts.headers,
    },
    body: opts.method === "GET" ? undefined : text,
  });
}

async function readProfileRow(installId: string) {
  return db
    .prepare(
      "SELECT install_id, use_case, primary_role, company_size, updated_at FROM install_onboarding_profile WHERE install_id = ?1",
    )
    .bind(installId)
    .first<{
      install_id: string;
      use_case: string | null;
      primary_role: string | null;
      company_size: string | null;
      updated_at: number;
    }>();
}

beforeEach(async () => {
  clearRegistryCache();
  await resetDb();
});

describe("POST /onboarding/profile gate ingest (cloud #1192)", () => {
  it("stores valid profile, supports partial updates and explicit null clears, and rejects all-3-omitted", async () => {
    const a = await seedInstall({ slug: "onboard-a" });
    const env = fakeEnv({
      BROKER_REGISTRY: await registry({ [a.id]: KEY }),
    }).env;

    // 1. Initial full save.
    const r1 = await onboardingProfileSync(
      await signedReq(
        {
          ts: NOW,
          nonce: nonce(),
          use_case: "team_docs",
          primary_role: "engineering",
          company_size: "11_50",
        },
        { install: a.id },
      ),
      env,
      NOW,
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("no-store");
    expect(await r1.json()).toEqual({ ok: true });
    expect(await readProfileRow(a.id)).toEqual({
      install_id: a.id,
      use_case: "team_docs",
      primary_role: "engineering",
      company_size: "11_50",
      updated_at: NOW,
    });

    // 2. Switching to personal_notes sends company_size: null explicitly and
    // omits primary_role -> clears company_size to NULL while preserving primary_role.
    const t2 = NOW + 5_000;
    const r2 = await onboardingProfileSync(
      await signedReq(
        {
          ts: t2,
          nonce: nonce(),
          use_case: "personal_notes",
          company_size: null,
        },
        { install: a.id },
      ),
      env,
      t2,
    );
    expect(r2.status).toBe(200);
    expect(await readProfileRow(a.id)).toEqual({
      install_id: a.id,
      use_case: "personal_notes",
      primary_role: "engineering",
      company_size: null,
      updated_at: t2,
    });

    // 3. Updating only primary_role preserves use_case and null company_size.
    const t3 = NOW + 10_000;
    const r3 = await onboardingProfileSync(
      await signedReq(
        {
          ts: t3,
          nonce: nonce(),
          primary_role: "founder_exec",
        },
        { install: a.id },
      ),
      env,
      t3,
    );
    expect(r3.status).toBe(200);
    expect(await readProfileRow(a.id)).toEqual({
      install_id: a.id,
      use_case: "personal_notes",
      primary_role: "founder_exec",
      company_size: null,
      updated_at: t3,
    });

    // 4. Omitting all 3 fields fails with 400 invalid_input.
    const r4 = await onboardingProfileSync(
      await signedReq({ ts: t3, nonce: nonce() }, { install: a.id }),
      env,
      t3,
    );
    expect(r4.status).toBe(400);
    expect(await r4.json()).toEqual({ error: "invalid_input" });
  });

  it("refuses invalid enums, unknown keys, bad signatures, skewed ts, and replayed nonces", async () => {
    const a = await seedInstall({ slug: "onboard-refuse" });
    const b = await seedInstall({ slug: "onboard-other" });
    const env = fakeEnv({
      BROKER_REGISTRY: await registry({ [a.id]: KEY, [b.id]: OTHER_KEY }),
    }).env;

    // Invalid enum values.
    for (const bad of [
      { use_case: "hacking" },
      { primary_role: "ceo" },
      { company_size: "1000_plus" },
      { use_case: "" },
      { use_case: "team_docs", extra_field: "nope" },
      { use_case: "team_docs", install_id: b.id },
    ]) {
      const r = await onboardingProfileSync(
        await signedReq({ ts: NOW, nonce: nonce(), ...bad }, { install: a.id }),
        env,
        NOW,
      );
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(await r.json()).toEqual({ error: "invalid_input" });
    }

    // Wrong install key / missing signature headers / wrong signed path.
    const wrongKey = await onboardingProfileSync(
      await signedReq(
        { ts: NOW, nonce: nonce(), use_case: "team_docs" },
        { install: a.id, key: OTHER_KEY },
      ),
      env,
      NOW,
    );
    expect(wrongKey.status).toBe(401);
    expect(await wrongKey.json()).toEqual({ error: "bad_signature" });

    const missingSig = await onboardingProfileSync(
      new Request(`${ORIGIN}${ONBOARDING_PROFILE_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-oa-gate-install": a.id,
        },
        body: JSON.stringify({
          ts: NOW,
          nonce: nonce(),
          use_case: "team_docs",
        }),
      }),
      env,
      NOW,
    );
    expect(missingSig.status).toBe(401);
    expect(await missingSig.json()).toEqual({ error: "bad_signature" });

    const wrongPathSig = await onboardingProfileSync(
      await signedReq(
        { ts: NOW, nonce: nonce(), use_case: "team_docs" },
        { install: a.id, signPath: "/login-domains" },
      ),
      env,
      NOW,
    );
    expect(wrongPathSig.status).toBe(401);

    // Skewed timestamps (past and future).
    for (const skewed of [
      NOW - ASSERTION_SKEW_MS - 1,
      NOW + ASSERTION_SKEW_MS + 1,
    ]) {
      const r = await onboardingProfileSync(
        await signedReq(
          { ts: skewed, nonce: nonce(), use_case: "team_docs" },
          { install: a.id },
        ),
        env,
        NOW,
      );
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: "bad_signature" });
    }

    // Replay protection: same nonce rejected on second call.
    const usedNonce = nonce();
    const first = await onboardingProfileSync(
      await signedReq(
        { ts: NOW, nonce: usedNonce, use_case: "team_docs" },
        { install: a.id },
      ),
      env,
      NOW,
    );
    expect(first.status).toBe(200);
    const replay = await onboardingProfileSync(
      await signedReq(
        { ts: NOW, nonce: usedNonce, use_case: "writing_kb" },
        { install: a.id },
      ),
      env,
      NOW,
    );
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ error: "replay" });
    expect((await readProfileRow(a.id))?.use_case).toBe("team_docs");
  });

  it("refuses cf-connecting-ip, bad method/path/query, missing/invalid gate install, wrong content-type, oversized body, deleted/missing install, and public HTTP", async () => {
    const live = await seedInstall({ slug: "onboard-live" });
    const deleted = await seedInstall({
      slug: "onboard-del",
      state: "deleting",
      lifecycle: { deleted_at: NOW - 1000, purge_at: NOW + 86_400_000 },
    });
    const missingId = "imissing1234";
    const env = fakeEnv({
      BROKER_REGISTRY: await registry({
        [live.id]: KEY,
        [deleted.id]: KEY,
        [missingId]: KEY,
      }),
    }).env;

    // cf-connecting-ip -> plain 404.
    const internet = await onboardingProfileSync(
      await signedReq(
        { ts: NOW, nonce: nonce(), use_case: "team_docs" },
        { install: live.id, headers: { "cf-connecting-ip": "203.0.113.10" } },
      ),
      env,
      NOW,
    );
    expect(internet.status).toBe(404);

    // Public HTTP router never exposes /onboarding/profile on any host.
    for (const target of [
      { url: `${API}${ONBOARDING_PROFILE_PATH}`, origin: API },
      { url: `${API}/v1${ONBOARDING_PROFILE_PATH}`, origin: API },
      { url: `${SIGNUP}${ONBOARDING_PROFILE_PATH}`, origin: SIGNUP },
      { url: `${ADMIN}/api/v1${ONBOARDING_PROFILE_PATH}`, origin: ADMIN },
    ]) {
      const pub = await handle(
        new Request(target.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.10",
            origin: target.origin,
          },
          body: JSON.stringify({
            ts: NOW,
            nonce: nonce(),
            use_case: "team_docs",
          }),
        }),
        env,
        ctx(),
      );
      expect(pub.status, target.url).toBe(404);
    }
    // On the admin host, non-/api paths fall through to SPA ASSETS and never
    // reach onboardingProfileSync, even with valid signed gate headers.
    const adminFallback = await handle(
      await signedReq(
        { ts: NOW, nonce: nonce(), use_case: "team_docs" },
        {
          install: live.id,
          url: `${ADMIN}${ONBOARDING_PROFILE_PATH}`,
          headers: {
            "cf-connecting-ip": "203.0.113.10",
            origin: ADMIN,
          },
        },
      ),
      env,
      ctx(),
    );
    expect(await adminFallback.text()).toBe("spa");
    expect(await readProfileRow(live.id)).toBeNull();

    // Wrong method, query string, or bad/missing x-oa-gate-install -> 404.
    expect(
      (
        await onboardingProfileSync(
          new Request(`${ORIGIN}${ONBOARDING_PROFILE_PATH}`, {
            method: "GET",
            headers: { "x-oa-gate-install": live.id },
          }),
          env,
          NOW,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await onboardingProfileSync(
          await signedReq(
            { ts: NOW, nonce: nonce(), use_case: "team_docs" },
            {
              install: live.id,
              url: `${ORIGIN}${ONBOARDING_PROFILE_PATH}?a=1`,
            },
          ),
          env,
          NOW,
        )
      ).status,
    ).toBe(404);
    for (const badInstall of ["", "not-an-id", "iUPPER123456"]) {
      expect(
        (
          await onboardingProfileSync(
            await signedReq(
              { ts: NOW, nonce: nonce(), use_case: "team_docs" },
              { install: badInstall },
            ),
            env,
            NOW,
          )
        ).status,
      ).toBe(404);
    }

    // Wrong content-type -> 415.
    const wrongCt = await onboardingProfileSync(
      new Request(`${ORIGIN}${ONBOARDING_PROFILE_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "x-oa-gate-install": live.id,
        },
        body: "{}",
      }),
      env,
      NOW,
    );
    expect(wrongCt.status).toBe(415);

    // Oversized body (> 1024 bytes) -> 413 (both with and without content-length).
    const bigPayload = JSON.stringify({
      ts: NOW,
      nonce: nonce(),
      use_case: "team_docs",
      pad: "x".repeat(ONBOARDING_PROFILE_MAX_BYTES),
    });
    expect(new TextEncoder().encode(bigPayload).byteLength).toBeGreaterThan(
      ONBOARDING_PROFILE_MAX_BYTES,
    );
    const big = await onboardingProfileSync(
      await signedReq(bigPayload, { install: live.id }),
      env,
      NOW,
    );
    expect(big.status).toBe(413);
    const bigWithHeader = await onboardingProfileSync(
      new Request(`${ORIGIN}${ONBOARDING_PROFILE_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(ONBOARDING_PROFILE_MAX_BYTES + 1),
          "x-oa-gate-install": live.id,
        },
        body: "{}",
      }),
      env,
      NOW,
    );
    expect(bigWithHeader.status).toBe(413);

    // Deleted or missing install -> 404 install_not_found, no orphan rows.
    for (const deadId of [deleted.id, missingId]) {
      const r = await onboardingProfileSync(
        await signedReq(
          { ts: NOW, nonce: nonce(), use_case: "team_docs" },
          { install: deadId },
        ),
        env,
        NOW,
      );
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: "install_not_found" });
      expect(await readProfileRow(deadId)).toBeNull();
    }

    // Missing BROKER_REGISTRY -> 503 unavailable.
    const noRegEnv: Env = { ...env, BROKER_REGISTRY: undefined };
    const unavail = await onboardingProfileSync(
      await signedReq(
        { ts: NOW, nonce: nonce(), use_case: "team_docs" },
        { install: live.id },
      ),
      noRegEnv,
      NOW,
    );
    expect(unavail.status).toBe(503);
  });

  it("rate limits per install after ONBOARDING_CALLS_PER_MIN calls", async () => {
    const a = await seedInstall({ slug: "onboard-rl" });
    const env = fakeEnv({
      BROKER_REGISTRY: await registry({ [a.id]: KEY }),
    }).env;

    for (let i = 0; i < ONBOARDING_CALLS_PER_MIN; i++) {
      const r = await onboardingProfileSync(
        await signedReq(
          { ts: NOW, nonce: nonce(), use_case: "team_docs" },
          { install: a.id },
        ),
        env,
        NOW,
      );
      expect(r.status).toBe(200);
    }
    const limited = await onboardingProfileSync(
      await signedReq(
        { ts: NOW, nonce: nonce(), use_case: "writing_kb" },
        { install: a.id },
      ),
      env,
      NOW,
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
  });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function pauseAfterNonceBatch(baseDb: D1Database) {
    const paused = deferred();
    const release = deferred();
    let intercepted = false;
    const wrappedDb = {
      prepare: (query: string) => baseDb.prepare(query),
      batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
        const res = await baseDb.batch<T>(statements);
        if (!intercepted) {
          intercepted = true;
          paused.resolve();
          await release.promise;
        }
        return res;
      },
    } as unknown as D1Database;
    return { db: wrappedDb, paused: paused.promise, release: release.resolve };
  }

  it("refuses commit with 404 and inserts no row if install is soft-deleted between pre-check and upsert (new row)", async () => {
    const a = await seedInstall({ slug: "onboard-race-new" });
    const env = fakeEnv({
      BROKER_REGISTRY: await registry({ [a.id]: KEY }),
    }).env;
    const triggerName = "test_onboarding_soft_delete_new";

    await db
      .prepare(
        `CREATE TRIGGER ${triggerName}
         AFTER INSERT ON rate_counters
         WHEN NEW.key = 'onboarding-profile:min:${a.id}'
         BEGIN
           UPDATE install_lifecycle
           SET deleted_at = ${NOW}, purge_at = ${NOW + 86_400_000}, serving_mode = 'closed'
           WHERE install_id = '${a.id}';
         END`,
      )
      .run();
    try {
      const res = await onboardingProfileSync(
        await signedReq(
          {
            ts: NOW,
            nonce: nonce(),
            use_case: "team_docs",
            primary_role: "engineering",
            company_size: "11_50",
          },
          { install: a.id },
        ),
        env,
        NOW,
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "install_not_found" });
      const lifecycle = await db
        .prepare(
          "SELECT deleted_at FROM install_lifecycle WHERE install_id = ?1",
        )
        .bind(a.id)
        .first<{ deleted_at: number | null }>();
      expect(lifecycle?.deleted_at).toBe(NOW);
      expect(await readProfileRow(a.id)).toBeNull();
    } finally {
      await db.prepare(`DROP TRIGGER IF EXISTS ${triggerName}`).run();
    }
  });

  it("refuses commit with 404 and leaves existing profile untouched if install is soft-deleted between pre-check and upsert (existing row)", async () => {
    const a = await seedInstall({ slug: "onboard-race-existing" });
    const env = fakeEnv({
      BROKER_REGISTRY: await registry({ [a.id]: KEY }),
    }).env;

    const initial = await onboardingProfileSync(
      await signedReq(
        {
          ts: NOW,
          nonce: nonce(),
          use_case: "team_docs",
          primary_role: "engineering",
          company_size: "11_50",
        },
        { install: a.id },
      ),
      env,
      NOW,
    );
    expect(initial.status).toBe(200);

    const t2 = NOW + 60_000;
    const triggerName = "test_onboarding_soft_delete_existing";
    await db
      .prepare(
        `CREATE TRIGGER ${triggerName}
         AFTER INSERT ON rate_counters
         WHEN NEW.key = 'onboarding-profile:min:${a.id}'
         BEGIN
           UPDATE install_lifecycle
           SET deleted_at = ${t2}, purge_at = ${t2 + 86_400_000}, serving_mode = 'closed'
           WHERE install_id = '${a.id}';
         END`,
      )
      .run();
    try {
      const res = await onboardingProfileSync(
        await signedReq(
          {
            ts: t2,
            nonce: nonce(),
            use_case: "personal_notes",
            company_size: null,
          },
          { install: a.id },
        ),
        env,
        t2,
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "install_not_found" });
      const lifecycle = await db
        .prepare(
          "SELECT deleted_at FROM install_lifecycle WHERE install_id = ?1",
        )
        .bind(a.id)
        .first<{ deleted_at: number | null }>();
      expect(lifecycle?.deleted_at).toBe(t2);
      expect(await readProfileRow(a.id)).toEqual({
        install_id: a.id,
        use_case: "team_docs",
        primary_role: "engineering",
        company_size: "11_50",
        updated_at: NOW,
      });
    } finally {
      await db.prepare(`DROP TRIGGER IF EXISTS ${triggerName}`).run();
    }
  });

  it("prevents a stale concurrent save from reverting a newer explicit clear or moving updated_at backward", async () => {
    const a = await seedInstall({ slug: "onboard-race-lww" });
    const reg = await registry({ [a.id]: KEY });
    const env = fakeEnv({ BROKER_REGISTRY: reg }).env;
    const gateA = pauseAfterNonceBatch(db);
    const envA: Env = { ...env, PLATFORM_DB: gateA.db };

    const reqA = await signedReq(
      {
        ts: NOW,
        nonce: nonce(),
        use_case: "team_docs",
        company_size: "11_50",
      },
      { install: a.id },
    );
    const reqB = await signedReq(
      {
        ts: NOW + 10,
        nonce: nonce(),
        use_case: "personal_notes",
        company_size: null,
      },
      { install: a.id },
    );

    const promiseA = onboardingProfileSync(reqA, envA, NOW + 10);
    await gateA.paused;

    const resB = await onboardingProfileSync(reqB, env, NOW + 10);
    expect(resB.status).toBe(200);
    expect(await readProfileRow(a.id)).toEqual({
      install_id: a.id,
      use_case: "personal_notes",
      primary_role: null,
      company_size: null,
      updated_at: NOW + 10,
    });

    gateA.release();
    const resA = await promiseA;
    expect(resA.status).toBe(200);
    expect(await readProfileRow(a.id)).toEqual({
      install_id: a.id,
      use_case: "personal_notes",
      primary_role: null,
      company_size: null,
      updated_at: NOW + 10,
    });
  });

  it("preserves both fields and monotonic updated_at across out-of-order disjoint concurrent patches", async () => {
    const a = await seedInstall({ slug: "onboard-race-disjoint" });
    const reg = await registry({ [a.id]: KEY });
    const env = fakeEnv({ BROKER_REGISTRY: reg }).env;
    const gateA = pauseAfterNonceBatch(db);
    const envA: Env = { ...env, PLATFORM_DB: gateA.db };

    const reqA = await signedReq(
      {
        ts: NOW,
        nonce: nonce(),
        use_case: "team_docs",
      },
      { install: a.id },
    );
    const reqB = await signedReq(
      {
        ts: NOW + 10,
        nonce: nonce(),
        primary_role: "engineering",
      },
      { install: a.id },
    );

    const promiseA = onboardingProfileSync(reqA, envA, NOW + 10);
    await gateA.paused;

    const resB = await onboardingProfileSync(reqB, env, NOW + 10);
    expect(resB.status).toBe(200);

    gateA.release();
    const resA = await promiseA;
    expect(resA.status).toBe(200);
    expect(await readProfileRow(a.id)).toEqual({
      install_id: a.id,
      use_case: "team_docs",
      primary_role: "engineering",
      company_size: null,
      updated_at: NOW + 10,
    });
  });

  it("preserves earlier fields on a later partial update that omits them", async () => {
    const a = await seedInstall({ slug: "onboard-partial-preserve" });
    const env = fakeEnv({
      BROKER_REGISTRY: await registry({ [a.id]: KEY }),
    }).env;

    const resA = await onboardingProfileSync(
      await signedReq(
        {
          ts: NOW,
          nonce: nonce(),
          use_case: "team_docs",
          primary_role: "design",
        },
        { install: a.id },
      ),
      env,
      NOW,
    );
    expect(resA.status).toBe(200);

    const resB = await onboardingProfileSync(
      await signedReq(
        {
          ts: NOW + 10,
          nonce: nonce(),
          company_size: "2_10",
        },
        { install: a.id },
      ),
      env,
      NOW + 10,
    );
    expect(resB.status).toBe(200);
    expect(await readProfileRow(a.id)).toEqual({
      install_id: a.id,
      use_case: "team_docs",
      primary_role: "design",
      company_size: "2_10",
      updated_at: NOW + 10,
    });
  });
});

describe("R2 listInstalls & R3 getInstall onboardingProfile reads and filters (cloud #1192)", () => {
  async function seedFleet() {
    const a = await seedInstall({
      slug: "seg-a",
      createdAt: 100,
      ownerSub: "u1",
      source: "self-serve",
    });
    const b = await seedInstall({
      slug: "seg-b",
      createdAt: 200,
      ownerSub: "u2",
      source: "self-serve",
    });
    const c = await seedInstall({
      slug: "seg-c",
      createdAt: 300,
      ownerSub: "u1",
      source: "self-serve",
    });
    const d = await seedInstall({
      slug: "seg-d",
      createdAt: 400,
      ownerSub: "u2",
      source: "self-serve",
    });
    const rl = await seedInstall({
      slug: "rl-seg",
      createdAt: 500,
      testHooks: true,
    });
    const reg = await registry({
      [a.id]: KEY,
      [b.id]: KEY,
      [c.id]: KEY,
      [rl.id]: KEY,
    });
    const w = fakeEnv({ BROKER_REGISTRY: reg });

    // a: team_docs / engineering / 11_50
    await onboardingProfileSync(
      await signedReq(
        {
          ts: NOW,
          nonce: nonce(),
          use_case: "team_docs",
          primary_role: "engineering",
          company_size: "11_50",
        },
        { install: a.id },
      ),
      w.env,
      NOW,
    );
    // b: personal_notes / founder_exec / null company_size
    await onboardingProfileSync(
      await signedReq(
        {
          ts: NOW,
          nonce: nonce(),
          use_case: "personal_notes",
          primary_role: "founder_exec",
          company_size: null,
        },
        { install: b.id },
      ),
      w.env,
      NOW + 1,
    );
    // c: team_docs / product / null company_size (partial: only 2 fields sent)
    await onboardingProfileSync(
      await signedReq(
        {
          ts: NOW,
          nonce: nonce(),
          use_case: "team_docs",
          primary_role: "product",
        },
        { install: c.id },
      ),
      w.env,
      NOW + 2,
    );
    // d: no row at all (all 3 unset)
    // rl: team_docs / engineering / 2_10 (for OIDC own-reach check)
    await onboardingProfileSync(
      await signedReq(
        {
          ts: NOW,
          nonce: nonce(),
          use_case: "team_docs",
          primary_role: "engineering",
          company_size: "2_10",
        },
        { install: rl.id },
      ),
      w.env,
      NOW + 3,
    );

    return { w, a, b, c, d, rl };
  }

  it("attaches onboardingProfile on R3 getInstall when set and omits when unset", async () => {
    const { w, a, d } = await seedFleet();

    const setRes = await call(w, ADMIN_P, "R3", { params: { id: a.id } });
    InstallDetailSchema.parse(setRes.body);
    expect(setRes.body.onboardingProfile).toEqual({
      useCase: "team_docs",
      primaryRole: "engineering",
      companySize: "11_50",
      updatedAt: NOW,
    });

    const unsetRes = await call(w, ADMIN_P, "R3", { params: { id: d.id } });
    InstallDetailSchema.parse(unsetRes.body);
    expect(unsetRes.body).not.toHaveProperty("onboardingProfile");
  });

  it("attaches onboardingProfile on R2 listInstalls, filters by enum + unset + combinations, binds cursors to filters, rejects invalid filters, and enforces reachSql", async () => {
    const { w, a, b, c, d, rl } = await seedFleet();
    const slugs = (r: { body: { items: { slug: string }[] } }) =>
      r.body.items.map((x) => x.slug);

    // Unfiltered list attaches onboardingProfile only to rows that have one.
    const all = await call(w, ADMIN_P, "R2");
    for (const item of all.body.items) InstallSummarySchema.parse(item);
    type ListItem = { slug: string; onboardingProfile?: unknown };
    const bySlug = new Map<string, ListItem>(
      (all.body.items as ListItem[]).map((i) => [i.slug, i]),
    );
    expect(bySlug.get("seg-a")?.onboardingProfile).toEqual({
      useCase: "team_docs",
      primaryRole: "engineering",
      companySize: "11_50",
      updatedAt: NOW,
    });
    expect(bySlug.get("seg-d")).not.toHaveProperty("onboardingProfile");

    // Filter by use_case.
    expect(
      slugs(await call(w, ADMIN_P, "R2", { query: { use_case: "team_docs" } })),
    ).toEqual(["rl-seg", "seg-c", "seg-a"]);
    expect(
      slugs(await call(w, ADMIN_P, "R2", { query: { use_case: "unset" } })),
    ).toEqual(["seg-d"]);

    // Filter by primary_role.
    expect(
      slugs(
        await call(w, ADMIN_P, "R2", {
          query: { primary_role: "engineering" },
        }),
      ),
    ).toEqual(["rl-seg", "seg-a"]);
    expect(
      slugs(await call(w, ADMIN_P, "R2", { query: { primary_role: "unset" } })),
    ).toEqual(["seg-d"]);

    // Filter by company_size (unset matches BOTH missing row d AND explicit-null rows b, c).
    expect(
      slugs(await call(w, ADMIN_P, "R2", { query: { company_size: "11_50" } })),
    ).toEqual(["seg-a"]);
    expect(
      slugs(await call(w, ADMIN_P, "R2", { query: { company_size: "unset" } })),
    ).toEqual(["seg-d", "seg-c", "seg-b"]);

    // Combined filters.
    expect(
      slugs(
        await call(w, ADMIN_P, "R2", {
          query: { use_case: "team_docs", company_size: "unset" },
        }),
      ),
    ).toEqual(["seg-c"]);
    expect(
      slugs(
        await call(w, ADMIN_P, "R2", {
          query: {
            use_case: "team_docs",
            primary_role: "engineering",
            company_size: "11_50",
          },
        }),
      ),
    ).toEqual(["seg-a"]);

    // Cursor pagination binds to active onboarding filters.
    const p1 = await call(w, ADMIN_P, "R2", {
      query: { use_case: "team_docs", limit: "2" },
    });
    expect(slugs(p1)).toEqual(["rl-seg", "seg-c"]);
    expect(p1.body.nextCursor).toBeTruthy();

    const p2 = await call(w, ADMIN_P, "R2", {
      query: {
        use_case: "team_docs",
        limit: "2",
        cursor: p1.body.nextCursor,
      },
    });
    expect(slugs(p2)).toEqual(["seg-a"]);
    expect(p2.body.nextCursor).toBeNull();

    // Reusing cursor with a different filter fails with 400 invalid_input.
    const mismatchedCursor = await call(w, ADMIN_P, "R2", {
      query: {
        use_case: "personal_notes",
        limit: "2",
        cursor: p1.body.nextCursor,
      },
    });
    expect(mismatchedCursor.status).toBe(400);
    expect(mismatchedCursor.code).toBe("invalid_input");

    // Invalid filter values fail with 400 invalid_input.
    const badQueries: Record<string, string>[] = [
      { use_case: "invalid" },
      { primary_role: "ceo" },
      { company_size: "huge" },
      { use_case: "" },
    ];
    for (const badQuery of badQueries) {
      const badRes = await call(w, ADMIN_P, "R2", { query: badQuery });
      expect(badRes.status, JSON.stringify(badQuery)).toBe(400);
      expect(badRes.code, JSON.stringify(badQuery)).toBe("invalid_input");
    }

    // reachSql isolation: u1 only sees its own installs (a, c), never b, d, or rl.
    expect(
      slugs(
        await call(w, userP("u1"), "R2", { query: { use_case: "team_docs" } }),
      ),
    ).toEqual(["seg-c", "seg-a"]);
    expect(
      slugs(
        await call(w, userP("u1"), "R2", { query: { company_size: "unset" } }),
      ),
    ).toEqual(["seg-c"]);
    expect(
      slugs(await call(w, userP("u1"), "R2", { query: { use_case: "unset" } })),
    ).toEqual([]);

    // OIDC own reach only sees rl-* test_hooks installs.
    expect(
      slugs(await call(w, OIDC_P, "R2", { query: { use_case: "team_docs" } })),
    ).toEqual([rl.slug]);
    expect(
      slugs(await call(w, OIDC_P, "R2", { query: { company_size: "unset" } })),
    ).toEqual([]);
    // Sanity check unused destructured ids in scope.
    expect(a.id).toBeTruthy();
    expect(b.id).toBeTruthy();
    expect(c.id).toBeTruthy();
    expect(d.id).toBeTruthy();
  });
});
