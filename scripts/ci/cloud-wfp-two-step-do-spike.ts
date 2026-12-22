// One-shot live staging WFP spike for Phase 2D (cloud#1057 autoTwoStepDoUpload).
//
// Proves against a throwaway script (`oa-s-spike-2step-<run>`) in Cloudflare's
// `oa-staging` dispatch namespace that:
//   1. Seed v1: uploads a Worker defining `BaseDO` + static asset `index.html`.
//   2. Step A: uploads v2 defining `BaseDO` + `NewDO` with `migrations`
//      (`old_tag: "v1"`, `new_tag: "v2"`, `new_sqlite_classes: ["NewDO"]`),
//      `BASE_DO` bound (`NEW_DO` omitted), and a fresh `assets.jwt` -> HTTP 200.
//   3. Crash/retry probe: uploads with `keep_assets: true` and
//      `old_tag: "__oa_probe__"` -> Cloudflare returns HTTP 412 with
//      `expected tag is 'v2'`.
//   4. Step B: uploads v2 with `keep_assets: true` (no second `assetsUpload`,
//      no `assets.jwt`), NO `migrations`, `keep_bindings: ["secret_text",
//      "secret_key"]`, and BOTH `BASE_DO` + `NEW_DO` + `ASSETS` bound -> HTTP 200.
//   5. Live read-back: `scriptSettings` confirms `BASE_DO`, `NEW_DO`, and
//      `ASSETS` are all present on the deployed script.
//   6. Cleanup (`finally`): deletes the throwaway script and verifies
//      `scriptExists === false`.
//
// Staging-only. Refuses any prod identifier, any namespace other than
// `oa-staging`, and any script name not matching `^oa-s-spike-2step-[a-z0-9-]+$`.
// Token is read from a 0600 file (`TOKEN_FILE`) and never printed.
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const STAGING_NAMESPACE = "oa-staging";
export const SPIKE_SCRIPT_RE = /^oa-s-spike-2step-[a-z0-9-]+$/;
export const PROBE_TAG = "__oa_probe__";
const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/;

export type SpikeTarget = { kind: "namespace"; ns: "oa-staging" };
export type SpikeModule = { name: string; type: "esm"; bytes: Uint8Array };
export type SpikeAssetFile = {
  path: string;
  size: number;
  hash: string;
  bytes: () => Promise<Uint8Array>;
};
export type SpikeBinding =
  | { type: "durable_object_namespace"; name: string; class_name: string }
  | { type: "assets"; name: string };
export type SpikeUploadMetadata = {
  main_module: string;
  compatibility_date: string;
  bindings: SpikeBinding[];
  assets: { jwt?: string; config: { run_worker_first: true } };
  keep_assets?: true;
  keep_bindings?: string[];
  migrations?: {
    old_tag?: string;
    new_tag: string;
    steps: { new_sqlite_classes?: string[] }[];
  };
};
export type SpikeSettingsBinding = {
  name: string;
  type: string;
  class_name?: string;
};
export type SpikeCf = {
  assetsUpload(
    t: SpikeTarget,
    script: string,
    files: readonly SpikeAssetFile[],
  ): Promise<{ jwt: string }>;
  scriptUpload(
    t: SpikeTarget,
    script: string,
    metadata: SpikeUploadMetadata,
    modules: SpikeModule[],
  ): Promise<void>;
  scriptSettings(
    t: SpikeTarget,
    script: string,
  ): Promise<{ bindings: SpikeSettingsBinding[] }>;
  scriptDelete(t: SpikeTarget, script: string): Promise<void>;
  scriptExists(t: SpikeTarget, script: string): Promise<boolean>;
};
export type SpikeCheck = {
  check: string;
  pass: boolean;
  observed: string;
};
export type SpikeResult = {
  script: string;
  namespace: typeof STAGING_NAMESPACE;
  pass: boolean;
  checks: SpikeCheck[];
  deleted: boolean;
};

const V1_CODE = [
  'export class BaseDO { fetch() { return new Response("base-v1"); } }',
  'export default { fetch() { return new Response("ok-v1"); } };',
].join("\n");

const V2_CODE = [
  'export class BaseDO { fetch() { return new Response("base-v2"); } }',
  'export class NewDO { fetch() { return new Response("new-v2"); } }',
  'export default { fetch(_r, env) { return env.NEW_DO.get(env.NEW_DO.idFromName("x")).fetch("https://do/"); } };',
].join("\n");

const BASE_DO_BINDING: SpikeBinding = {
  type: "durable_object_namespace",
  name: "BASE_DO",
  class_name: "BaseDO",
};
const NEW_DO_BINDING: SpikeBinding = {
  type: "durable_object_namespace",
  name: "NEW_DO",
  class_name: "NewDO",
};
const ASSETS_BINDING: SpikeBinding = { type: "assets", name: "ASSETS" };

export function assertStagingSpikeArgs(opts: {
  accountId: string;
  namespace: string;
  script: string;
}) {
  if (!ACCOUNT_ID_RE.test(opts.accountId)) {
    throw new Error(`refused: invalid accountId '${opts.accountId}'`);
  }
  if (opts.namespace !== STAGING_NAMESPACE) {
    throw new Error(
      `refused: namespace '${opts.namespace}' must be '${STAGING_NAMESPACE}'`,
    );
  }
  if (!SPIKE_SCRIPT_RE.test(opts.script)) {
    throw new Error(
      `refused: script '${opts.script}' must match ${SPIKE_SCRIPT_RE}`,
    );
  }
}

export function readStagingAccountId(stagingJsonPath: string): string {
  const data = JSON.parse(readFileSync(stagingJsonPath, "utf8")) as {
    account_id?: unknown;
    app_zone?: unknown;
  };
  if (
    typeof data.app_zone !== "string" ||
    !data.app_zone.endsWith("-staging.app")
  ) {
    throw new Error(
      `refused: ${stagingJsonPath} app_zone '${String(data.app_zone)}' is not a staging zone`,
    );
  }
  if (
    typeof data.account_id !== "string" ||
    !ACCOUNT_ID_RE.test(data.account_id)
  ) {
    throw new Error(
      `refused: ${stagingJsonPath} missing valid 32-hex account_id`,
    );
  }
  return data.account_id;
}

export function readTokenFile(tokenFile: string): string {
  const st = statSync(tokenFile);
  if (!st.isFile())
    throw new Error("refused: TOKEN_FILE is not a regular file");
  const mode = st.mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(
      `refused: TOKEN_FILE permissions must be 0600 (got 0${mode.toString(8)})`,
    );
  }
  const token = readFileSync(tokenFile, "utf8").trim();
  if (!token || !/^[A-Za-z0-9._~+/=-]+$/.test(token)) {
    throw new Error("refused: TOKEN_FILE is empty or has invalid characters");
  }
  return token;
}

function makeModule(code: string): SpikeModule[] {
  return [
    { name: "index.js", type: "esm", bytes: new TextEncoder().encode(code) },
  ];
}

function makeAsset(
  html: string,
  hashFn: (bytes: Uint8Array, path: string) => string,
): SpikeAssetFile {
  const bytes = new TextEncoder().encode(html);
  return {
    path: "index.html",
    size: bytes.byteLength,
    hash: hashFn(bytes, "index.html"),
    bytes: async () => bytes,
  };
}

function parseProbeExpectedTag(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const status = (err as { status?: unknown }).status;
  const cfMessage = (err as { cfMessage?: unknown }).cfMessage;
  if (status !== 412 || typeof cfMessage !== "string") return undefined;
  return /expected tag is '([^']*)'/.exec(cfMessage)?.[1];
}

export async function runTwoStepDoSpike(opts: {
  cf: SpikeCf;
  assetHash: (bytes: Uint8Array, path: string) => string;
  accountId: string;
  namespace?: string;
  script: string;
}): Promise<SpikeResult> {
  const namespace = opts.namespace ?? STAGING_NAMESPACE;
  assertStagingSpikeArgs({
    accountId: opts.accountId,
    namespace,
    script: opts.script,
  });
  const target: SpikeTarget = { kind: "namespace", ns: STAGING_NAMESPACE };
  const checks: SpikeCheck[] = [];
  let deleted = false;
  let failed = false;

  const record = (check: string, pass: boolean, observed: string) => {
    checks.push({ check, pass, observed });
    if (!pass) failed = true;
  };

  try {
    // 1. Seed v1 with BaseDO + static asset index.html
    const a1 = await opts.cf.assetsUpload(target, opts.script, [
      makeAsset("<html>v1</html>", opts.assetHash),
    ]);
    await opts.cf.scriptUpload(
      target,
      opts.script,
      {
        main_module: "index.js",
        compatibility_date: "2026-10-01",
        bindings: [BASE_DO_BINDING, ASSETS_BINDING],
        assets: { jwt: a1.jwt, config: { run_worker_first: true } },
        migrations: {
          new_tag: "v1",
          steps: [{ new_sqlite_classes: ["BaseDO"] }],
        },
      },
      makeModule(V1_CODE),
    );
    record("seed_v1", true, "HTTP 200 (BaseDO + ASSETS + v1 migration)");

    // 2. Step A: v1 -> v2 introduces NewDO unbound + fresh assets.jwt
    const a2 = await opts.cf.assetsUpload(target, opts.script, [
      makeAsset("<html>v2</html>", opts.assetHash),
    ]);
    await opts.cf.scriptUpload(
      target,
      opts.script,
      {
        main_module: "index.js",
        compatibility_date: "2026-10-01",
        bindings: [BASE_DO_BINDING, ASSETS_BINDING],
        assets: { jwt: a2.jwt, config: { run_worker_first: true } },
        keep_bindings: ["secret_text", "secret_key"],
        migrations: {
          old_tag: "v1",
          new_tag: "v2",
          steps: [{ new_sqlite_classes: ["NewDO"] }],
        },
      },
      makeModule(V2_CODE),
    );
    record(
      "step_a_unbound_migration",
      true,
      "HTTP 200 (v1->v2 NewDO migrated unbound, BASE_DO kept, assets.jwt sent)",
    );

    // 3. Crash/retry probe: old_tag="__oa_probe__" must return 412 expected tag 'v2'
    let probedTag: string | undefined;
    try {
      await opts.cf.scriptUpload(
        target,
        opts.script,
        {
          main_module: "index.js",
          compatibility_date: "2026-10-01",
          bindings: [BASE_DO_BINDING, ASSETS_BINDING],
          assets: { config: { run_worker_first: true } },
          keep_assets: true,
          migrations: {
            old_tag: PROBE_TAG,
            new_tag: "v2",
            steps: [{ new_sqlite_classes: ["NewDO"] }],
          },
        },
        makeModule(V2_CODE),
      );
      record(
        "probe_412_v2",
        false,
        "probe unexpectedly returned 200 instead of 412 expected tag 'v2'",
      );
    } catch (e) {
      probedTag = parseProbeExpectedTag(e);
      if (probedTag === "v2") {
        record(
          "probe_412_v2",
          true,
          "HTTP 412 precondition failed with expected tag 'v2'",
        );
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        record(
          "probe_412_v2",
          false,
          `unexpected probe error (tag=${String(probedTag)}): ${msg}`,
        );
      }
    }

    if (!failed) {
      // 4. Step B: keep_assets: true (no second assetsUpload, no migrations, full bindings)
      await opts.cf.scriptUpload(
        target,
        opts.script,
        {
          main_module: "index.js",
          compatibility_date: "2026-10-01",
          bindings: [BASE_DO_BINDING, NEW_DO_BINDING, ASSETS_BINDING],
          assets: { config: { run_worker_first: true } },
          keep_assets: true,
          keep_bindings: ["secret_text", "secret_key"],
        },
        makeModule(V2_CODE),
      );
      record(
        "step_b_keep_assets_bind",
        true,
        "HTTP 200 (keep_assets=true, no migrations, BASE_DO + NEW_DO + ASSETS bound)",
      );

      // 5. Live settings read-back
      const settings = await opts.cf.scriptSettings(target, opts.script);
      const hasBase = settings.bindings.some(
        (b) =>
          b.name === "BASE_DO" &&
          b.type === "durable_object_namespace" &&
          b.class_name === "BaseDO",
      );
      const hasNew = settings.bindings.some(
        (b) =>
          b.name === "NEW_DO" &&
          b.type === "durable_object_namespace" &&
          b.class_name === "NewDO",
      );
      const hasAssets = settings.bindings.some(
        (b) => b.name === "ASSETS" && b.type === "assets",
      );
      const readbackOk = hasBase && hasNew && hasAssets;
      record(
        "live_settings_readback",
        readbackOk,
        `BASE_DO=${hasBase} NEW_DO=${hasNew} ASSETS=${hasAssets} (bindings=${settings.bindings.map((b) => `${b.name}:${b.type}`).join(",")})`,
      );
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    record("unexpected_error", false, msg);
  } finally {
    try {
      await opts.cf.scriptDelete(target, opts.script);
      const stillThere = await opts.cf.scriptExists(target, opts.script);
      deleted = !stillThere;
      record(
        "cleanup_delete",
        deleted,
        deleted
          ? `deleted ${opts.script} from ${STAGING_NAMESPACE} (verified absent)`
          : `${opts.script} still exists after delete`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      record("cleanup_delete", false, `delete failed: ${msg}`);
    }
  }

  return {
    script: opts.script,
    namespace: STAGING_NAMESPACE,
    pass: !failed && deleted,
    checks,
    deleted,
  };
}

async function main() {
  const root = process.cwd();
  const hostedDir = process.env.HOSTED_DIR ?? join(root, ".github/hosted");
  const tokenFile = process.env.TOKEN_FILE;
  const runId = process.env.RUN_ID ?? "";
  const resultsOut = process.env.RESULTS_OUT ?? "";
  if (!tokenFile) throw new Error("TOKEN_FILE is required");
  if (!/^[0-9]+$/.test(runId)) throw new Error("RUN_ID must be digits");

  const accountId = readStagingAccountId(join(hostedDir, "staging.json"));
  const token = readTokenFile(tokenFile);
  const script = `oa-s-spike-2step-${runId}`;

  const provisionDist = pathToFileURL(
    join(root, "packages/provision/dist/index.js"),
  ).href;
  const provision = (await import(provisionDist)) as {
    cfClient: (o: { accountId: string; token: string }) => SpikeCf;
    assetHash: (bytes: Uint8Array, path: string) => string;
  };
  const cf = provision.cfClient({ accountId, token });
  const result = await runTwoStepDoSpike({
    cf,
    assetHash: provision.assetHash,
    accountId,
    namespace: STAGING_NAMESPACE,
    script,
  });

  const json = JSON.stringify(result, null, 2);
  if (json.includes(token)) {
    throw new Error("refused: spike result contained token");
  }
  if (resultsOut) writeFileSync(resultsOut, `${json}\n`);
  console.log(json);
  if (!result.pass) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  main().catch((e) => {
    console.error(
      `cloud-wfp-two-step-do-spike: ${e instanceof Error ? e.message : String(e)}`,
    );
    process.exitCode = 1;
  });
}
