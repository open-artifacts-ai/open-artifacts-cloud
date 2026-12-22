// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  assertStagingSpikeArgs,
  PROBE_TAG,
  readStagingAccountId,
  readTokenFile,
  runTwoStepDoSpike,
  type SpikeAssetFile,
  type SpikeCf,
  type SpikeModule,
  type SpikeSettingsBinding,
  type SpikeTarget,
  type SpikeUploadMetadata,
  STAGING_NAMESPACE,
} from "./cloud-wfp-two-step-do-spike.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const privateRoot = existsSync(join(root, "../private/PUBLIC_PIN"))
  ? join(root, "../private")
  : root;

const ACCT = "26ac346086d4405f7a976d48747a2a75";
const SCRIPT = "oa-s-spike-2step-12345";

function makeFakeCf(opts: { failStepB?: boolean; acceptProbe?: boolean } = {}) {
  let exists = false;
  let liveTag: string | null = null;
  let migrated = new Set<string>();
  let bindings: SpikeSettingsBinding[] = [];
  let assetsUploads = 0;
  let uploads = 0;
  let deletes = 0;

  const cf: SpikeCf = {
    async assetsUpload(
      _t: SpikeTarget,
      _s: string,
      files: readonly SpikeAssetFile[],
    ) {
      assetsUploads++;
      expect(files).toHaveLength(1);
      return { jwt: `jwt-${assetsUploads}` };
    },
    async scriptUpload(
      t: SpikeTarget,
      script: string,
      meta: SpikeUploadMetadata,
      modules: SpikeModule[],
    ) {
      expect(t).toEqual({ kind: "namespace", ns: STAGING_NAMESPACE });
      expect(script).toBe(SCRIPT);
      expect(modules[0]?.name).toBe("index.js");
      uploads++;

      if (meta.migrations) {
        if (meta.migrations.old_tag === PROBE_TAG) {
          if (opts.acceptProbe) return;
          const err = Object.assign(
            new Error(`HTTP 412: expected tag is '${liveTag ?? ""}'`),
            {
              status: 412,
              cfMessage: `Actor migration tag precondition failed, expected tag is '${liveTag ?? ""}'`,
            },
          );
          throw err;
        }
        if (liveTag !== null && meta.migrations.old_tag !== liveTag) {
          throw new Error(`wrong old_tag ${meta.migrations.old_tag}`);
        }
        for (const step of meta.migrations.steps) {
          for (const cls of step.new_sqlite_classes ?? []) migrated.add(cls);
        }
        liveTag = meta.migrations.new_tag;
      }

      // Enforce Cloudflare #1315: every bound DO class must already exist before this upload
      // (unless this is the initial create).
      if (exists && meta.migrations) {
        const newlyAdded = new Set(
          meta.migrations.steps.flatMap((s) => s.new_sqlite_classes ?? []),
        );
        for (const b of meta.bindings) {
          if (
            b.type === "durable_object_namespace" &&
            newlyAdded.has(b.class_name)
          ) {
            throw new Error(
              `10061: cannot bind new DO class ${b.class_name} in migration upload`,
            );
          }
        }
      }

      if (
        opts.failStepB &&
        meta.keep_assets === true &&
        meta.migrations === undefined
      ) {
        throw new Error("simulated Step B failure");
      }

      exists = true;
      bindings = meta.bindings.map((b) =>
        b.type === "durable_object_namespace"
          ? { name: b.name, type: b.type, class_name: b.class_name }
          : { name: b.name, type: b.type },
      );
    },
    async scriptSettings() {
      return { bindings };
    },
    async scriptDelete() {
      deletes++;
      exists = false;
      liveTag = null;
      migrated = new Set();
      bindings = [];
    },
    async scriptExists() {
      return exists;
    },
  };
  return {
    cf,
    counts: () => ({ assetsUploads, uploads, deletes }),
  };
}

describe("cloud-wfp-two-step-do-spike guards", () => {
  const tmp = mkdtempSync(join(tmpdir(), "two-step-do-spike-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("refuses prod namespaces, invalid account IDs, and non-spike script names", () => {
    expect(() =>
      assertStagingSpikeArgs({
        accountId: ACCT,
        namespace: "oa-prod",
        script: SCRIPT,
      }),
    ).toThrow(/oa-staging/);
    expect(() =>
      assertStagingSpikeArgs({
        accountId: "not-hex",
        namespace: STAGING_NAMESPACE,
        script: SCRIPT,
      }),
    ).toThrow(/accountId/);
    for (const bad of ["oa-p-spike-2step-1", "i2ab26lvciok", "oa-s-rl-a"]) {
      expect(
        () =>
          assertStagingSpikeArgs({
            accountId: ACCT,
            namespace: STAGING_NAMESPACE,
            script: bad,
          }),
        bad,
      ).toThrow(/must match/);
    }
  });

  it("reads only a staging.json zone and requires a 0600 TOKEN_FILE", () => {
    const prodJson = join(tmp, "prod.json");
    writeFileSync(
      prodJson,
      JSON.stringify({ account_id: ACCT, app_zone: "open-artifacts.app" }),
    );
    expect(() => readStagingAccountId(prodJson)).toThrow(/not a staging zone/);

    const stageJson = join(tmp, "staging.json");
    writeFileSync(
      stageJson,
      JSON.stringify({
        account_id: ACCT,
        app_zone: "open-artifacts-staging.app",
      }),
    );
    expect(readStagingAccountId(stageJson)).toBe(ACCT);

    const tok = join(tmp, "cf-token");
    writeFileSync(tok, "cfut_test_token_123");
    chmodSync(tok, 0o644);
    expect(() => readTokenFile(tok)).toThrow(/0600/);
    chmodSync(tok, 0o600);
    expect(readTokenFile(tok)).toBe("cfut_test_token_123");
  });
});

describe("runTwoStepDoSpike", () => {
  it("runs Seed -> Step A (unbound) -> 412 probe ('v2') -> Step B (keep_assets) -> read-back -> delete", async () => {
    const fake = makeFakeCf();
    const res = await runTwoStepDoSpike({
      cf: fake.cf,
      assetHash: () => "deadbeefdeadbeefdeadbeefdeadbeef",
      accountId: ACCT,
      script: SCRIPT,
    });
    expect(res.pass).toBe(true);
    expect(res.deleted).toBe(true);
    expect(res.checks.map((c) => [c.check, c.pass])).toEqual([
      ["seed_v1", true],
      ["step_a_unbound_migration", true],
      ["probe_412_v2", true],
      ["step_b_keep_assets_bind", true],
      ["live_settings_readback", true],
      ["cleanup_delete", true],
    ]);
    // Exactly 2 asset uploads (seed v1 + Step A); Step B reused assets via keep_assets: true!
    expect(fake.counts()).toEqual({ assetsUploads: 2, uploads: 4, deletes: 1 });
  });

  it("still deletes the throwaway script when Step B fails or probe unexpectedly returns 200", async () => {
    const failB = makeFakeCf({ failStepB: true });
    const r1 = await runTwoStepDoSpike({
      cf: failB.cf,
      assetHash: () => "deadbeefdeadbeefdeadbeefdeadbeef",
      accountId: ACCT,
      script: SCRIPT,
    });
    expect(r1.pass).toBe(false);
    expect(r1.deleted).toBe(true);
    expect(failB.counts().deletes).toBe(1);

    const badProbe = makeFakeCf({ acceptProbe: true });
    const r2 = await runTwoStepDoSpike({
      cf: badProbe.cf,
      assetHash: () => "deadbeefdeadbeefdeadbeefdeadbeef",
      accountId: ACCT,
      script: SCRIPT,
    });
    expect(r2.pass).toBe(false);
    expect(r2.deleted).toBe(true);
    expect(badProbe.counts().deletes).toBe(1);
  });
});

describe("cloud-wfp-two-step-do-spike.yml workflow invariants", () => {
  const wfPath = join(
    privateRoot,
    ".github/workflows/cloud-wfp-two-step-do-spike.yml",
  );
  const src = readFileSync(wfPath, "utf8");
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
  const doc: any = parse(src);

  it("is dispatch-only, main-only, staging-only, SHA-pinned, and always removes the token file", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(doc.permissions).toEqual({ contents: "read" });
    expect(Object.keys(doc.jobs)).toEqual(["spike"]);
    const job = doc.jobs.spike;
    expect(job.environment).toBe("hosted-staging-deploy");
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job.if).toContain(
      "github.repository == 'open-artifacts-ai/open-artifacts-cloud'",
    );
    expect(src).not.toMatch(
      /hosted-prod|prod-deploy|oa-prod|pull_request_target/,
    );
    for (const step of job.steps) {
      if (typeof step.uses === "string" && !step.uses.startsWith("./")) {
        expect(step.uses, step.uses).toMatch(/@[a-f0-9]{40}$/);
        if (step.uses.startsWith("actions/checkout@")) {
          expect(step.with?.["persist-credentials"]).toBe(false);
        }
      }
      if (typeof step.run === "string") {
        expect(step.run, step.name ?? "run").not.toContain("${{");
      }
    }
    const rmTok = job.steps.find(
      (s: { run?: string }) => s.run === 'rm -f "$TOKEN_FILE"',
    );
    expect(rmTok?.if).toBe("${{ always() }}");
  });
});
