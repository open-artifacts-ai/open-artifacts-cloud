// ProvisionInstall paid multi-workspace signup wiring (#1175 Slice 3):
// - Verified paid solo & team self-serve jobs skip BILLING.soloStart and
//   transition paid_signup_intents -> 'ready' in done().
// - Unverified self-serve jobs attempting TIER: 'team' or 'solo' are refused
//   by strictVars (invalid_state).
// - Normal free-trial self-serve jobs still call BILLING.soloStart identically.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_PUBKEY } from "../../../../packages/provision/test/fixtures/release.js";
import type { ConsumerEnv } from "../../src/consumer.js";
import {
  type BillingProvisionerRpc,
  runCreate,
  type SoloStartResult,
  startShared,
} from "../../src/workflow.js";
import {
  event,
  NOW,
  seedCreate,
  seedJob,
  stepRunner,
  type World,
  world,
} from "./world.js";

vi.mock(
  "../../../../packages/provision/src/internal/gates.js",
  async (orig) => ({
    ...(await orig<
      typeof import("../../../../packages/provision/src/internal/gates.js")
    >()),
    get RELEASE_PUBKEY() {
      return { staging: TEST_PUBKEY, prod: TEST_PUBKEY };
    },
  }),
);

async function run(w: World, jobId: string) {
  const r = stepRunner(w.clock);
  const error = await runCreate(w.ctx, event(jobId), r.step).then(
    () => null,
    (e: unknown) => e as Error,
  );
  return { ...r, error };
}

const OK: SoloStartResult = {
  ok: true,
  tier: "solo",
  status: "active",
  trialEndsAt: null,
  graceUntil: null,
  soloTrialEndsAt: 1,
  version: 1,
  asOf: 1,
};

function insertPaidIntent(
  w: World,
  o: {
    intentId: string;
    ownerSub: string;
    slug: string;
    tier: "solo" | "team";
    billingRef: string | null;
    status: string;
    installId: string;
    jobId: string;
  },
) {
  w.db
    .prepare(
      `INSERT INTO paid_signup_intents (
        intent_id, owner_sub, checkout_email, owner_hd, slug, tier,
        billing_interval, seat_count, billing_ref, status,
        expires_at, install_id, job_id, card_fingerprint_hash,
        created_at, updated_at
      ) VALUES (?1, ?2, 'buyer@acme.test', 'acme.test', ?3, ?4, 'month', ?5, ?6, ?7, ?8, ?9, ?10, NULL, ?11, ?11)`,
    )
    .run(
      o.intentId,
      o.ownerSub,
      o.slug,
      o.tier,
      o.tier === "team" ? 3 : 1,
      o.billingRef,
      o.status,
      NOW + 35 * 60_000,
      o.installId,
      o.jobId,
      NOW,
    );
}

let w: World;
let soloStart: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  w = await world();
  soloStart = vi.fn(async (): Promise<SoloStartResult> => OK);
  w.ctx.env.BILLING = { soloStart } as unknown as BillingProvisionerRpc;
});

describe("ProvisionInstall: paid multi-workspace signup wiring", () => {
  it("verified paid Solo self-serve job succeeds, skips soloStart, and marks paid_signup_intents ready", async () => {
    const s = seedCreate(w, {
      slug: "paid-solo-ded",
      source: "self-serve",
      tier: "trial",
      sendWelcome: true,
    });
    insertPaidIntent(w, {
      intentId: "pi_000000000000000000000001",
      ownerSub: s.sub as string,
      slug: "paid-solo-ded",
      tier: "solo",
      billingRef: "bref_solo_ded",
      status: "provisioning",
      installId: s.installId,
      jobId: s.jobId,
    });

    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(soloStart).not.toHaveBeenCalled();
    expect(r.log.some((l) => l.name === "solo_start")).toBe(false);
    expect(w.signup(s.signupId)).toMatchObject({
      status: "ready",
      solo_started_at: null,
      solo_skipped_at: null,
    });
    expect(
      w.get(
        "SELECT status FROM paid_signup_intents WHERE intent_id = ?",
        "pi_000000000000000000000001",
      ),
    ).toEqual({ status: "ready" });
  });

  it("verified paid Team self-serve job succeeds with TIER=team, skips soloStart, and marks paid_signup_intents ready", async () => {
    const s = seedCreate(w, {
      slug: "paid-team-ded",
      source: "self-serve",
      tier: "team",
      sendWelcome: true,
    });
    insertPaidIntent(w, {
      intentId: "pi_000000000000000000000002",
      ownerSub: s.sub as string,
      slug: "paid-team-ded",
      tier: "team",
      billingRef: "bref_team_ded",
      status: "provisioning",
      installId: s.installId,
      jobId: s.jobId,
    });

    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(soloStart).not.toHaveBeenCalled();
    expect(r.log.some((l) => l.name === "solo_start")).toBe(false);
    expect(w.signup(s.signupId)).toMatchObject({
      status: "ready",
      solo_started_at: null,
      solo_skipped_at: null,
    });
    expect(
      w.get(
        "SELECT status FROM paid_signup_intents WHERE intent_id = ?",
        "pi_000000000000000000000002",
      ),
    ).toEqual({ status: "ready" });
  });

  it("refuses unverified self-serve job attempting TIER=team without a matching paid_signup_intents row", async () => {
    const s = seedCreate(w, {
      slug: "spoof-team-no-intent",
      source: "self-serve",
      tier: "team",
    });

    const r = await run(w, s.jobId);
    expect(r.error?.name).toBe("NonRetryableError");
    expect(w.job(s.jobId)).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
    expect(soloStart).not.toHaveBeenCalled();
  });

  it("refuses self-serve TIER=team when intent lacks billing_ref, has wrong status, or is only tier=solo", async () => {
    // Missing billing_ref
    const s1 = seedCreate(w, {
      slug: "spoof-no-ref",
      source: "self-serve",
      tier: "team",
    });
    insertPaidIntent(w, {
      intentId: "pi_000000000000000000000003",
      ownerSub: s1.sub as string,
      slug: "spoof-no-ref",
      tier: "team",
      billingRef: null,
      status: "provisioning",
      installId: s1.installId,
      jobId: s1.jobId,
    });
    const r1 = await run(w, s1.jobId);
    expect(r1.error?.name).toBe("NonRetryableError");
    expect(w.job(s1.jobId)).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });

    // Paid intent is 'solo', signup tries 'team'
    const s2 = seedCreate(w, {
      slug: "spoof-solo-as-team",
      source: "self-serve",
      tier: "team",
    });
    insertPaidIntent(w, {
      intentId: "pi_000000000000000000000004",
      ownerSub: s2.sub as string,
      slug: "spoof-solo-as-team",
      tier: "solo",
      billingRef: "bref_solo_only",
      status: "provisioning",
      installId: s2.installId,
      jobId: s2.jobId,
    });
    const r2 = await run(w, s2.jobId);
    expect(r2.error?.name).toBe("NonRetryableError");
    expect(w.job(s2.jobId)).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });

    // Unverified self-serve job attempting raw TIER='solo' in signups.vars is also refused
    const s3 = seedCreate(w, {
      slug: "spoof-raw-solo",
      source: "self-serve",
      tier: "trial",
    });
    w.db.prepare("UPDATE signups SET vars = ? WHERE signup_id = ?").run(
      JSON.stringify({
        AUTH_DOMAINS: "",
        AUTH_PROVIDERS: "google,email",
        TIER: "solo",
      }),
      s3.signupId,
    );
    const r3 = await run(w, s3.jobId);
    expect(r3.error?.name).toBe("NonRetryableError");
    expect(w.job(s3.jobId)).toMatchObject({
      status: "failed",
      error_code: "invalid_state",
    });
  });

  it("normal free-trial self-serve job STILL calls BILLING.soloStart identically", async () => {
    const s = seedCreate(w, {
      slug: "free-trial-ss",
      source: "self-serve",
      tier: "trial",
      sendWelcome: true,
    });

    const r = await run(w, s.jobId);
    expect(r.error).toBeNull();
    expect(soloStart).toHaveBeenCalledTimes(1);
    expect(soloStart.mock.calls[0]?.[0]).toBe(s.installId);
    expect(w.signup(s.signupId)).toMatchObject({
      status: "ready",
      solo_started_at: expect.any(Number),
    });
  });

  it("verified paid shared self-serve job skips soloStart and marks paid_signup_intents ready (both runCreate and startShared)", async () => {
    const kv = (id: string) => {
      const map = w.fake.kvValues(id);
      return {
        get: async (key: string) => map.get(key) ?? null,
        put: async (key: string, value: string) => {
          map.set(key, value);
        },
        delete: async (key: string) => {
          map.delete(key);
        },
      } as unknown as KVNamespace;
    };
    const control = {
      version: vi.fn(async () => "0.504.0"),
      run: vi.fn(async () => {}),
      purge: vi.fn(async () => true),
      cutSessions: vi.fn(async () => {}),
      hasActiveByokCredentials: vi.fn(async () => false),
    };
    const sharedEnv = Object.assign(w.ctx.env, {
      HOSTS: kv(w.hostsId),
      BROKER_REGISTRY: kv(w.regId),
      DIRECTORY_REGISTRY: kv(w.dirId),
      SHARED_CONTROL: control,
      OPTOUT_ROOT_KEY: "r".repeat(48),
      OPTOUT_LIST: "1",
      MEMBER_INDEX: "1",
      SIGNUPS_ENABLED: "false", // paid signup still completes even if signups closed
      SIGNUP_DAILY_CAP: "1",
      PROVISION_INSTALL: {} as ConsumerEnv["PROVISION_INSTALL"],
      BILLING: { soloStart },
    });

    // 1. Via runCreate (Workflow path for shared paid Team workspace)
    const s1 = seedCreate(w, {
      slug: "paid-shared-team",
      source: "self-serve",
      tier: "team",
      sendWelcome: true,
    });
    w.db
      .prepare("UPDATE signups SET topology = 'shared' WHERE signup_id = ?")
      .run(s1.signupId);
    insertPaidIntent(w, {
      intentId: "pi_000000000000000000000005",
      ownerSub: s1.sub as string,
      slug: "paid-shared-team",
      tier: "team",
      billingRef: "bref_shared_team",
      status: "provisioning",
      installId: s1.installId,
      jobId: s1.jobId,
    });

    const r1 = await run(w, s1.jobId);
    expect(r1.error).toBeNull();
    expect(soloStart).not.toHaveBeenCalled();
    expect(w.signup(s1.signupId)).toMatchObject({
      status: "ready",
      solo_started_at: null,
    });
    expect(
      w.get(
        "SELECT status FROM paid_signup_intents WHERE intent_id = ?",
        "pi_000000000000000000000005",
      ),
    ).toEqual({ status: "ready" });

    // 2. Via startShared (RPC fast-path for shared paid Solo workspace)
    const s2 = seedCreate(w, {
      slug: "paid-shared-solo",
      source: "self-serve",
      tier: "trial",
      sendWelcome: true,
    });
    w.db
      .prepare("UPDATE signups SET topology = 'shared' WHERE signup_id = ?")
      .run(s2.signupId);
    insertPaidIntent(w, {
      intentId: "pi_000000000000000000000006",
      ownerSub: s2.sub as string,
      slug: "paid-shared-solo",
      tier: "solo",
      billingRef: "bref_shared_solo",
      status: "provisioning",
      installId: s2.installId,
      jobId: s2.jobId,
    });

    const bg: Promise<unknown>[] = [];
    await startShared({ env: sharedEnv, io: w.ctx.io }, s2.jobId, (p) =>
      bg.push(p),
    );
    await Promise.all(bg);
    expect(soloStart).not.toHaveBeenCalled();
    expect(w.signup(s2.signupId)).toMatchObject({
      status: "ready",
      solo_started_at: null,
    });
    expect(
      w.get(
        "SELECT status FROM paid_signup_intents WHERE intent_id = ?",
        "pi_000000000000000000000006",
      ),
    ).toEqual({ status: "ready" });
  });

  it("Finding #3: Admin R12 retry of failed paid Solo & Team self-serve signups succeeds via stable signup_id, skips soloStart, leaves signup_accounts untouched, and marks paid_signup_intents ready", async () => {
    for (const cfg of [
      {
        slug: "paid-r12-solo-wf",
        signupTier: "trial" as const,
        intentTier: "solo" as const,
        intentId: "pi_000000000000000000000011",
        billingRef: "bref_r12_solo",
      },
      {
        slug: "paid-r12-team-wf",
        signupTier: "team" as const,
        intentTier: "team" as const,
        intentId: "pi_000000000000000000000012",
        billingRef: "bref_r12_team",
      },
    ]) {
      soloStart.mockClear();
      const s = seedCreate(w, {
        slug: cfg.slug,
        source: "self-serve",
        tier: cfg.signupTier,
        sendWelcome: true,
      });
      // Real paid fulfillment never inserts a signup_accounts row (remove the
      // free-trial row added by seedCreate's generic self-serve helper).
      w.db
        .prepare("DELETE FROM signup_accounts WHERE owner_sub = ?")
        .run(s.sub as string);
      insertPaidIntent(w, {
        intentId: cfg.intentId,
        ownerSub: s.sub as string,
        slug: cfg.slug,
        tier: cfg.intentTier,
        billingRef: cfg.billingRef,
        status: "provisioning",
        installId: s.installId,
        // paid_signup_intents.job_id stores the initial create job ID (= stable signup_id)
        jobId: s.signupId,
      });

      // Initial create fails transiently on health
      w.fake.health = () => new Response(null, { status: 503 });
      const firstRun = await run(w, s.jobId);
      w.fake.health = undefined;
      expect(firstRun.error).not.toBeNull();
      expect(w.job(s.jobId)?.status).toBe("failed");
      expect(w.signup(s.signupId)?.status).toBe("failed");
      expect(
        w.get(
          "SELECT status FROM paid_signup_intents WHERE intent_id = ?",
          cfg.intentId,
        ),
      ).toEqual({ status: "provisioning" });

      // Admin R12 creates a new retry job (retryJobId !== s.signupId) with actor_kind='admin'
      const retryJobId = seedJob(w, {
        kind: "retry",
        installId: s.installId,
        signupId: s.signupId,
      });
      expect(retryJobId).not.toBe(s.signupId);
      w.db
        .prepare("UPDATE jobs SET workflow = 'provision_install' WHERE id = ?")
        .run(retryJobId);
      w.db
        .prepare(
          "UPDATE signups SET job_id = ?, status = 'queued', error = NULL WHERE signup_id = ?",
        )
        .run(retryJobId, s.signupId);

      const retryRun = await run(w, retryJobId);
      expect(retryRun.error).toBeNull();
      expect(soloStart).not.toHaveBeenCalled();
      expect(retryRun.log.some((l) => l.name === "solo_start")).toBe(false);
      expect(w.job(retryJobId)?.status).toBe("done");
      expect(w.install(s.installId)?.state).toBe("active");
      expect(w.signup(s.signupId)).toMatchObject({
        status: "ready",
        solo_started_at: null,
        solo_skipped_at: null,
      });
      expect(
        w.get(
          "SELECT status FROM paid_signup_intents WHERE intent_id = ?",
          cfg.intentId,
        ),
      ).toEqual({ status: "ready" });
      expect(w.get("SELECT COUNT(*) AS n FROM signup_accounts")).toEqual({
        n: 0,
      });
    }
  });
});
