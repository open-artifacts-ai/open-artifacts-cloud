import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clean,
  DB,
  ENV,
  HOSTS,
  NEXT,
  NONCE,
  REG,
  REPO_ID,
  root,
  SCHED_DEPS,
  settings,
  setup,
  UPLOAD_TAG,
  wrapperStub,
  write,
} from "./deploy-hosted-platform-harness.ts";
import { committedVars } from "./wrangler-env.ts";

// deploy-hosted-platform.sh with DEPLOY_MODE=upload (cloud #732, prepare every
// Worker, then promote): every check and additive step as before, then a
// version that serves no traffic (wrapper in WRANGLER_MODE=upload) with the
// secrets in a --secrets-file, read back and verified, its id left in
// VERSIONS_DIR/<target>. No secret put, no deploy, no live write.
const MARK = "SHOULD-NEVER-APPEAR";
const none = (r: { pnpm: string[] }) =>
  r.pnpm.filter((l) => !l.startsWith("pnpm --filter"));

describe("deploy-hosted-platform.sh DEPLOY_MODE=upload", () => {
  describe("auth-broker", () => {
    const exists = ["oa-p-auth-broker"];
    it("uploads once with the secrets in a file: no secret put, no deploy, no live write", () => {
      const r = setup({ exists }).upload("auth-broker");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0]).toContain(`nonce=${NONCE}`);
      expect(r.uploads[0]).toContain(`tag=${UPLOAD_TAG}`);
      expect(r.uploads[0]).toContain(
        "secrets=BROKER_STATE_KEY,GOOGLE_CLIENT_SECRET",
      );
      expect(r.uploads[0]).toContain("file=yes");
      // The wrapper in deploy mode never ran; pnpm never ran a secret put.
      expect(r.log.filter((l) => l.startsWith("wrapper "))).toEqual([]);
      expect(none(r)).toEqual([]);
      expect(r.log.filter((l) => l.startsWith("stdin-len"))).toEqual([]);
      expect(r.writes).toEqual([]);
      expect(r.out).toContain("prod auth-broker: uploaded and verified");
      expect(r.id).toMatch(/^ffffffff-ffff-4fff-8fff-0{11}1$/);
      clean(r);
    });

    it("keeps every rule about when a secret is set: a present state key and no given secret add nothing", () => {
      const r = setup({
        exists,
        secrets: {
          "oa-p-auth-broker": ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"],
        },
      }).upload("auth-broker", { GOOGLE_CLIENT_SECRET: "" });
      expect(r.code, r.err).toBe(0);
      expect(r.uploads[0]).toContain("secrets= file= ");
    });

    it("a re-run with the Google secret given adds only it", () => {
      const r = setup({
        exists,
        secrets: {
          "oa-p-auth-broker": ["BROKER_STATE_KEY", "GOOGLE_CLIENT_SECRET"],
        },
      }).upload("auth-broker");
      expect(r.code, r.err).toBe(0);
      expect(r.uploads[0]).toContain("secrets=GOOGLE_CLIENT_SECRET ");
    });

    it("refuses a Worker that does not exist: a first deploy is a bootstrap, not a release", () => {
      const r = setup().upload("auth-broker");
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        "oa-p-auth-broker does not exist; a first deploy is a bootstrap, not a release",
      );
      expect(r.uploads).toEqual([]);
      expect(r.id).toBeNull();
    });

    it("verifies the version's tag: a wrong one fails, and no id is left", () => {
      const r = setup({ exists, files: { "bad-tag-auth-broker": "" } }).upload(
        "auth-broker",
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain("tagged 'v9.9.9', want v1.2.3");
      expect(r.id).toBeNull();
    });

    it("verifies the version's message: another run's nonce fails", () => {
      const r = setup({
        exists,
        files: { "bad-message-auth-broker": "" },
      }).upload("auth-broker");
      expect(r.code).toBe(1);
      expect(r.err).toContain(`want 'v1.2.3 ${NONCE}'`);
      expect(r.id).toBeNull();
    });

    it("a version the API can't read fails after the bounded retries", () => {
      const r = setup({
        exists,
        files: { "fail-upload-auth-broker": "" },
      }).upload("auth-broker");
      expect(r.code).not.toBe(0);
      expect(r.id).toBeNull();
    });

    it("does not check Workers Logs in an upload: the version has none, and the live setting is the old release's", () => {
      // The provisioner's committed setting is on; the live Worker has it off.
      const r = setup({
        exists: ["oa-p-provisioner"],
        files: { "oa-p-provisioner.settings.json": settings([], false) },
      }).upload("provisioner");
      expect(r.code, r.err).toBe(0);
      expect(r.err).not.toContain("observability");
    });

    it("reads the CANDIDATE: a good candidate passes though the live settings are wrong, a bad one fails", () => {
      const wrongLive = NEXT["oa-p-auth-broker"]?.replace(
        REG,
        "f".repeat(32),
      ) as string;
      const ok = setup({
        exists,
        files: { "oa-p-auth-broker.settings.json": wrongLive },
      }).upload("auth-broker");
      expect(ok.code, ok.err).toBe(0);
      const bad = setup({
        exists,
        next: { "oa-p-auth-broker": wrongLive },
      }).upload("auth-broker");
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("BROKER_REGISTRY: got");
      expect(bad.id).toBeNull();
    });

    it("the secret read-back is the candidate's bindings", () => {
      const r = setup({
        exists,
        files: { "no-secret-bindings-auth-broker": "" },
      }).upload("auth-broker");
      expect(r.code).toBe(1);
      expect(r.err).toContain("oa-p-auth-broker secrets are ''");
    });

    it("refuses VERIFY_ONLY, a missing VERSIONS_DIR and a missing nonce, before any call", () => {
      const cases: Record<string, string>[] = [
        { VERIFY_ONLY: "1" },
        { VERSIONS_DIR: "" },
        { RELEASE_NONCE: "" },
        { DEPLOY_TAG: "" },
        { DEPLOY_MODE: "bogus" },
      ];
      for (const env of cases) {
        const r = setup({ exists }).upload("auth-broker", env);
        expect(r.code, JSON.stringify(env)).not.toBe(0);
        expect(r.uploads, JSON.stringify(env)).toEqual([]);
      }
    });

    it("stages GOOGLE_MCP_CLIENT_ID and GOOGLE_MCP_CLIENT_SECRET in a 0600 temp secrets file without leaking to stdout/stderr/argv, and removes it on success and failure (open-artifacts#6066)", () => {
      const idSentinel = `google-client-id-${MARK}`;
      const secretSentinel = `google-client-secret-${MARK}`;

      for (const mode of ["success", "failure"] as const) {
        const s = setup({
          exists,
          files:
            mode === "failure" ? { "fail-upload-auth-broker": "" } : undefined,
        });
        const secretsTmp = mkdtempSync(join(s.sb.dir, "secrets-tmp-"));
        const realWrapper = wrapperStub(s.sb.dir);
        const spyWrapper = join(s.sb.dir, `spy-wrapper-${mode}.sh`);
        write(
          spyWrapper,
          `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$STATE/captured-argv"
printf '%s' "\${SECRETS_FILE:-}" > "$STATE/captured-secrets-path"
if [ -n "\${SECRETS_FILE:-}" ] && [ -f "$SECRETS_FILE" ]; then
  (stat -c '%a' "$SECRETS_FILE" 2>/dev/null || stat -f '%Lp' "$SECRETS_FILE") > "$STATE/captured-secrets-mode"
  cp "$SECRETS_FILE" "$STATE/captured-secrets.json"
fi
exec bash "${realWrapper}" "$@"
`,
        );

        const r = s.upload("auth-broker", {
          DEPLOY_WRAPPER: spyWrapper,
          TMPDIR: secretsTmp,
          GOOGLE_MCP_CLIENT_ID: idSentinel,
          GOOGLE_MCP_CLIENT_SECRET: secretSentinel,
        });

        const capturedPath = readFileSync(
          join(s.state, "captured-secrets-path"),
          "utf8",
        );
        const capturedMode = readFileSync(
          join(s.state, "captured-secrets-mode"),
          "utf8",
        ).trim();
        const capturedPayload = JSON.parse(
          readFileSync(join(s.state, "captured-secrets.json"), "utf8"),
        ) as Record<string, string>;
        const capturedArgv = readFileSync(
          join(s.state, "captured-argv"),
          "utf8",
        );

        expect(capturedPath, mode).toBeTruthy();
        expect(capturedMode, mode).toBe("600");
        expect(capturedPayload.GOOGLE_MCP_CLIENT_ID, mode).toBe(idSentinel);
        expect(capturedPayload.GOOGLE_MCP_CLIENT_SECRET, mode).toBe(
          secretSentinel,
        );
        expect(r.uploads, mode).toHaveLength(1);
        expect(r.uploads[0], mode).toContain(
          "secrets=BROKER_STATE_KEY,GOOGLE_CLIENT_SECRET,GOOGLE_MCP_CLIENT_ID,GOOGLE_MCP_CLIENT_SECRET",
        );
        expect(r.uploads[0], mode).toContain("file=yes");

        const leakedSurface = [r.out, r.err, capturedArgv, ...r.log].join("\n");
        expect(leakedSurface, mode).not.toContain(idSentinel);
        expect(leakedSurface, mode).not.toContain(secretSentinel);
        expect(leakedSurface, mode).not.toContain(MARK);
        expect(existsSync(capturedPath), `${mode} temp file removed`).toBe(
          false,
        );
        expect(readdirSync(secretsTmp), `${mode} TMPDIR clean`).toEqual([]);

        if (mode === "success") {
          expect(r.code, r.err).toBe(0);
          expect(r.err).toBe("");
          expect(r.writes).toEqual([]);
          expect(r.id).toMatch(/^ffffffff-ffff-4fff-8fff-0{11}1$/);
          clean(r);
        } else {
          expect(r.code).not.toBe(0);
          expect(r.id).toBeNull();
        }
      }
    });

    it("stages optional GitHub, Microsoft, and Apple secrets (preserving multi-line PEM intact) in a 0600 temp file without leaks, and removes it on success and failure (open-artifacts#3087)", () => {
      const ghId = `gh-id-${MARK}`;
      const ghSecret = `gh-secret-${MARK}`;
      const msId = "4bfc38c5-8a0c-468f-b312-eff7ed71d5da";
      const msSecret = `ms-secret-${MARK}`;
      const appleId = "com.openartifacts.signin";
      const appleTeam = "TEAM123456";
      const appleKey = "KEY1234567";
      const applePem = `-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg${MARK}\nSECONDLINE_PEM_PAYLOAD\n-----END PRIVATE KEY-----\n`;

      for (const mode of ["success", "failure"] as const) {
        const s = setup({
          exists,
          files:
            mode === "failure" ? { "fail-upload-auth-broker": "" } : undefined,
        });
        const secretsTmp = mkdtempSync(join(s.sb.dir, "secrets-tmp-"));
        const realWrapper = wrapperStub(s.sb.dir);
        const spyWrapper = join(s.sb.dir, `spy-wrapper-3087-${mode}.sh`);
        write(
          spyWrapper,
          `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$STATE/captured-argv"
printf '%s' "\${SECRETS_FILE:-}" > "$STATE/captured-secrets-path"
if [ -n "\${SECRETS_FILE:-}" ] && [ -f "$SECRETS_FILE" ]; then
  (stat -c '%a' "$SECRETS_FILE" 2>/dev/null || stat -f '%Lp' "$SECRETS_FILE") > "$STATE/captured-secrets-mode"
  cp "$SECRETS_FILE" "$STATE/captured-secrets.json"
fi
exec bash "${realWrapper}" "$@"
`,
        );

        const r = s.upload("auth-broker", {
          DEPLOY_WRAPPER: spyWrapper,
          TMPDIR: secretsTmp,
          GITHUB_CLIENT_ID: ghId,
          GITHUB_CLIENT_SECRET: ghSecret,
          MICROSOFT_CLIENT_ID: msId,
          MICROSOFT_CLIENT_SECRET: msSecret,
          APPLE_CLIENT_ID: appleId,
          APPLE_TEAM_ID: appleTeam,
          APPLE_KEY_ID: appleKey,
          APPLE_PRIVATE_KEY: applePem,
        });

        const capturedPath = readFileSync(
          join(s.state, "captured-secrets-path"),
          "utf8",
        );
        const capturedMode = readFileSync(
          join(s.state, "captured-secrets-mode"),
          "utf8",
        ).trim();
        const capturedPayload = JSON.parse(
          readFileSync(join(s.state, "captured-secrets.json"), "utf8"),
        ) as Record<string, string>;
        const capturedArgv = readFileSync(
          join(s.state, "captured-argv"),
          "utf8",
        );

        expect(capturedPath, mode).toBeTruthy();
        expect(capturedMode, mode).toBe("600");
        expect(capturedPayload.GITHUB_CLIENT_ID, mode).toBe(ghId);
        expect(capturedPayload.GITHUB_CLIENT_SECRET, mode).toBe(ghSecret);
        expect(capturedPayload.MICROSOFT_CLIENT_ID, mode).toBe(msId);
        expect(capturedPayload.MICROSOFT_CLIENT_SECRET, mode).toBe(msSecret);
        expect(capturedPayload.APPLE_CLIENT_ID, mode).toBe(appleId);
        expect(capturedPayload.APPLE_TEAM_ID, mode).toBe(appleTeam);
        expect(capturedPayload.APPLE_KEY_ID, mode).toBe(appleKey);
        expect(capturedPayload.APPLE_PRIVATE_KEY, mode).toBe(applePem);
        expect(r.uploads, mode).toHaveLength(1);
        expect(r.uploads[0], mode).toContain(
          "secrets=APPLE_CLIENT_ID,APPLE_KEY_ID,APPLE_PRIVATE_KEY,APPLE_TEAM_ID,BROKER_STATE_KEY,GITHUB_CLIENT_ID,GITHUB_CLIENT_SECRET,GOOGLE_CLIENT_SECRET,MICROSOFT_CLIENT_ID,MICROSOFT_CLIENT_SECRET",
        );
        expect(r.uploads[0], mode).toContain("file=yes");

        const leakedSurface = [r.out, r.err, capturedArgv, ...r.log].join("\n");
        expect(leakedSurface, mode).not.toContain(ghId);
        expect(leakedSurface, mode).not.toContain(ghSecret);
        expect(leakedSurface, mode).not.toContain(msSecret);
        expect(leakedSurface, mode).not.toContain("BEGIN PRIVATE KEY");
        expect(leakedSurface, mode).not.toContain(MARK);
        expect(existsSync(capturedPath), `${mode} temp file removed`).toBe(
          false,
        );
        expect(readdirSync(secretsTmp), `${mode} TMPDIR clean`).toEqual([]);

        if (mode === "success") {
          expect(r.code, r.err).toBe(0);
          expect(r.err).toBe("");
          expect(r.writes).toEqual([]);
          expect(r.id).toMatch(/^ffffffff-ffff-4fff-8fff-0{11}1$/);
          clean(r);
        } else {
          expect(r.code).not.toBe(0);
          expect(r.id).toBeNull();
        }
      }
    });

    it("leaves a complete live-only Microsoft group untouched in upload mode with zero Microsoft keys in --secrets-file even when BROKER_MICROSOFT_CLIENT_ID is set (open-artifacts#3087)", () => {
      const r = setup({
        exists,
        secrets: {
          "oa-p-auth-broker": [
            "BROKER_STATE_KEY",
            "GOOGLE_CLIENT_SECRET",
            "MICROSOFT_CLIENT_ID",
            "MICROSOFT_CLIENT_SECRET",
          ],
        },
      }).upload("auth-broker", {
        GOOGLE_CLIENT_SECRET: "",
        BROKER_MICROSOFT_CLIENT_ID: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
      });
      expect(r.code, r.err).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0]).toContain("secrets= ");
      expect(r.uploads[0]).not.toContain("MICROSOFT_CLIENT_ID");
      expect(r.uploads[0]).not.toContain("MICROSOFT_CLIENT_SECRET");
      expect(r.writes).toEqual([]);
      clean(r);
    });

    it("preserves a directly-stored live MICROSOFT_CLIENT_SECRET in upload mode without putting it in --secrets-file and auto-wires BROKER_MICROSOFT_CLIENT_ID (open-artifacts#3087)", () => {
      const r = setup({
        exists,
        secrets: {
          "oa-p-auth-broker": [
            "BROKER_STATE_KEY",
            "GOOGLE_CLIENT_SECRET",
            "MICROSOFT_CLIENT_SECRET",
          ],
        },
      }).upload("auth-broker", {
        GOOGLE_CLIENT_SECRET: "",
        BROKER_MICROSOFT_CLIENT_ID: "4bfc38c5-8a0c-468f-b312-eff7ed71d5da",
      });
      expect(r.code, r.err).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0]).toContain("secrets=MICROSOFT_CLIENT_ID ");
      expect(r.uploads[0]).not.toContain("MICROSOFT_CLIENT_SECRET");
      expect(r.writes).toEqual([]);
      clean(r);
    });

    it("refuses a partial live-only sign-in credential group (e.g. only APPLE_KEY_ID live, zero Apple env vars) before any upload (open-artifacts#3087)", () => {
      const r = setup({
        exists,
        secrets: {
          "oa-p-auth-broker": [
            "BROKER_STATE_KEY",
            "GOOGLE_CLIENT_SECRET",
            "APPLE_KEY_ID",
          ],
        },
      }).upload("auth-broker", { GOOGLE_CLIENT_SECRET: "" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("incomplete sign-in provider credentials");
      expect(r.err).toContain("APPLE_CLIENT_ID");
      expect(r.err).toContain("APPLE_PRIVATE_KEY");
      expect(r.uploads).toEqual([]);
      expect(r.writes).toEqual([]);
    });
  });

  describe("directory-broker", () => {
    it("uploads with its secrets in a file", () => {
      const r = setup({ exists: ["oa-p-directory-broker"] }).upload(
        "directory-broker",
      );
      expect(r.code, r.err).toBe(0);
      expect(r.uploads[0]).toContain(
        "secrets=DIRECTORY_STATE_KEY,GOOGLE_DIRECTORY_CLIENT_SECRET",
      );
      expect(none(r)).toEqual([]);
      expect(r.writes).toEqual([]);
    });
  });

  describe("billing", () => {
    it("puts both Stripe secrets in the file and uploads once; no second deploy, no schedules read", () => {
      const r = setup({ exists: ["oa-p-billing"], node: "billing" }).upload(
        "billing",
        {
          STRIPE_SECRET_KEY: "rk_live_NEVERAPPEAR01234",
        },
      );
      expect(r.code, r.err).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0]).toContain(
        "secrets=STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET",
      );
      expect(none(r)).toEqual([]);
      // Live state is read only after the promote (post-promote mode).
      expect(r.log.filter((l) => l.includes("/schedules"))).toEqual([]);
      clean(r);
    });
  });

  describe("provisioning", () => {
    const brokers = [
      "oa-p-provisioner",
      "oa-p-auth-broker",
      "oa-p-provisioning",
    ];
    it("builds, defers missing broker key, uploads once; no bundle read, no secret put, zero broker registry writes", () => {
      const r = setup({ exists: brokers }).upload("provisioning");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0]).toContain(
        "secrets=ADMIN_IDENTITIES,ADMIN_SESSION_KEY,MEMBER_STORE_KEY",
      );
      expect(r.uploads[0]).not.toContain("ADMIN_BROKER_KEY");
      expect(r.log.filter((l) => l.startsWith("pnpm --filter"))).toEqual([
        "pnpm --filter @oa/provisioning... build",
      ]);
      expect(r.log.filter((l) => l.includes("content/v2"))).toEqual([]);
      expect(r.log.filter((l) => l.startsWith("stdin-len"))).toEqual([]);
      // Only the additive OAuth namespace creation: zero broker registry writes in upload mode.
      expect(r.writes.map((w) => w.split(" ").slice(0, 3).join(" "))).toEqual([
        "WRITE POST /storage/kv/namespaces",
      ]);
      expect(
        r.writes.filter((w) => w.includes(`/storage/kv/namespaces/${REG}/`)),
      ).toEqual([]);
      expect(r.out).toContain(
        "broker key pair (install:i000000admin / ADMIN_BROKER_KEY) deferred to post-promote",
      );
      expect(r.out).not.toContain(MARK);
      clean(r);
    });
    it("staging with signup enabled: DEPLOY_MODE=upload defers both broker keys and post-promote commits KV + secret + tagged deploy", () => {
      const s = setup({
        exists: [
          "oa-s-provisioner",
          "oa-s-auth-broker",
          "oa-s-billing",
          "oa-s-provisioning",
        ],
      });
      const r = s.upload("provisioning", {}, "staging");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0]).not.toContain("ADMIN_BROKER_KEY");
      expect(r.uploads[0]).not.toContain("SIGNUP_BROKER_KEY");
      expect(
        r.writes.filter((w) => w.includes(`/storage/kv/namespaces/${REG}/`)),
      ).toEqual([]);
      // post-promote writes both registry entries + private secrets together and re-deploys tagged.
      const post = s.run(
        "provisioning",
        {
          DEPLOY_MODE: "post-promote",
          VERSIONS_DIR: join(s.sb.dir, "versions"),
          DEPLOY_TAG: UPLOAD_TAG,
        },
        "staging",
      );
      expect(post.err).toBe("");
      expect(post.code).toBe(0);
      const regWrites = post.writes.filter((w) =>
        w.includes(`/storage/kv/namespaces/${REG}/values/`),
      );
      expect(regWrites.map((w) => w.split(" ").slice(0, 3).join(" "))).toEqual([
        `WRITE PUT /storage/kv/namespaces/${REG}/values/install:i000000admin`,
        `WRITE PUT /storage/kv/namespaces/${REG}/values/install:i00000signup`,
      ]);
      expect(
        post.log
          .filter((l) => l.startsWith("stdin-len "))
          .map((l) => l.split(" ")[1]),
      ).toEqual(["ADMIN_BROKER_KEY", "SIGNUP_BROKER_KEY"]);
      expect(
        post.log.filter((l) => l.startsWith("wrapper provisioning staging")),
      ).toHaveLength(1);
      clean(r);
    });
    it("retry recovery: registry entry exists without private secret; attempt 1 fails after provisioning live -> attempt 2 repairs both to a matched pair", () => {
      const oldEntry = JSON.stringify({
        installId: "i000000admin",
        origin: "https://admin.open-artifacts.app",
        keys: [{ kid: "old-orphaned-kid", x: "old-orphaned-x" }],
        domains: [],
      });
      const s = setup({
        exists: brokers,
        files: {
          [`kv-${REG}-install:i000000admin`]: oldEntry,
        },
      });
      const kvPath = join(s.state, `kv-${REG}-install:i000000admin`);
      const secretsPath = join(s.state, "oa-p-provisioning.secrets");

      // Attempt 1 prepare: sees registry entry without ADMIN_BROKER_KEY and
      // defers both halves (never bakes ADMIN_BROKER_KEY into the upload).
      const v1 = join(s.sb.dir, "versions-a1");
      write(join(v1, ".keep"), "");
      const a1 = s.upload("provisioning", { VERSIONS_DIR: v1 });
      expect(a1.err).toBe("");
      expect(a1.code).toBe(0);
      expect(a1.uploads[0]).not.toContain("ADMIN_BROKER_KEY");
      expect(readFileSync(kvPath, "utf8")).toBe(oldEntry);

      // Simulate attempt 1 promoting provisioning (live Worker still has no
      // ADMIN_BROKER_KEY), failing on dispatch before post-promote, and EXIT
      // cleanup discarding attempt 1's VERSIONS_DIR.
      rmSync(v1, { recursive: true, force: true });

      // Attempt 2 prepare: still sees old registry entry + missing private
      // secret, so repair is NOT skipped.
      const v2 = join(s.sb.dir, "versions-a2");
      write(join(v2, ".keep"), "");
      const a2 = s.upload("provisioning", { VERSIONS_DIR: v2 });
      expect(a2.err).toBe("");
      expect(a2.code).toBe(0);
      expect(a2.uploads[1]).not.toContain("ADMIN_BROKER_KEY");

      // Attempt 2 post-promote: commits fresh matched registry entry + private
      // secret together and re-deploys tagged.
      const post = s.run("provisioning", {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: v2,
        DEPLOY_TAG: UPLOAD_TAG,
      });
      expect(post.err).toBe("");
      expect(post.code).toBe(0);
      const updated = JSON.parse(readFileSync(kvPath, "utf8")) as {
        installId: string;
        keys: { kid: string; x: string }[];
      };
      expect(updated.installId).toBe("i000000admin");
      expect(updated.keys[0]?.kid).not.toBe("old-orphaned-kid");
      expect(readFileSync(secretsPath, "utf8")).toContain("ADMIN_BROKER_KEY");
      const pkcs8 = readFileSync(
        join(s.state, "oa-p-provisioning.secret-val-ADMIN_BROKER_KEY"),
        "utf8",
      );
      const pub = createPublicKey(
        createPrivateKey({
          key: Buffer.from(pkcs8, "base64url"),
          format: "der",
          type: "pkcs8",
        }),
      );
      const derivedX = pub.export({ format: "jwk" }).x as string;
      const derivedKid = createHash("sha256")
        .update(Buffer.from(derivedX, "base64url"))
        .digest("base64url")
        .slice(0, 16);
      expect(updated.keys[0]).toEqual({ kid: derivedKid, x: derivedX });
      expect(
        post.log.filter((l) => l.startsWith("stdin-len ADMIN_BROKER_KEY ")),
      ).toHaveLength(1);
      expect(
        post.log.filter((l) => l.startsWith("wrapper provisioning prod")),
      ).toHaveLength(1);
      clean(a2);
    });
    it("atomicity: missing registry entry with existing old secret puts secret before registry entry so failed secret put leaves entry absent and retry repairs to a matched pair", () => {
      const s = setup({
        exists: brokers,
        secrets: { "oa-p-provisioning": ["ADMIN_BROKER_KEY"] },
        files: { "fail-put-ADMIN_BROKER_KEY": "" },
      });
      const kvPath = join(s.state, `kv-${REG}-install:i000000admin`);
      const v1 = join(s.sb.dir, "versions-a1");
      write(join(v1, ".keep"), "");
      const a1 = s.upload("provisioning", { VERSIONS_DIR: v1 });
      expect(a1.code, a1.err).toBe(0);
      // Attempt 1 post-promote fails while putting the private secret: the
      // registry entry must NOT have been written beforehand.
      const post1 = s.run("provisioning", {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: v1,
        DEPLOY_TAG: UPLOAD_TAG,
      });
      expect(post1.code).toBe(1);
      expect(existsSync(kvPath)).toBe(false);

      // Attempt 2 (after transient failure clears): still sees missing registry
      // entry, does NOT skip repair, and commits a cryptographically matched pair.
      rmSync(join(s.state, "fail-put-ADMIN_BROKER_KEY"));
      const v2 = join(s.sb.dir, "versions-a2");
      write(join(v2, ".keep"), "");
      const a2 = s.upload("provisioning", { VERSIONS_DIR: v2 });
      expect(a2.code, a2.err).toBe(0);
      const post2 = s.run("provisioning", {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: v2,
        DEPLOY_TAG: UPLOAD_TAG,
      });
      expect(post2.code, post2.err).toBe(0);
      const updated = JSON.parse(readFileSync(kvPath, "utf8")) as {
        installId: string;
        keys: { kid: string; x: string }[];
      };
      const pkcs8 = readFileSync(
        join(s.state, "oa-p-provisioning.secret-val-ADMIN_BROKER_KEY"),
        "utf8",
      );
      const pub = createPublicKey(
        createPrivateKey({
          key: Buffer.from(pkcs8, "base64url"),
          format: "der",
          type: "pkcs8",
        }),
      );
      const derivedX = pub.export({ format: "jwk" }).x as string;
      const derivedKid = createHash("sha256")
        .update(Buffer.from(derivedX, "base64url"))
        .digest("base64url")
        .slice(0, 16);
      expect(updated.keys[0]).toEqual({ kid: derivedKid, x: derivedX });
      clean(a2);
    });
    it("refuses a Worker that does not exist before building or writing anything", () => {
      const r = setup({
        exists: ["oa-p-provisioner", "oa-p-auth-broker"],
      }).upload("provisioning");
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        "oa-p-provisioning does not exist; a first deploy is a bootstrap, not a release",
      );
      expect(r.writes).toEqual([]);
      expect(r.log.filter((l) => l.startsWith("pnpm"))).toEqual([]);
    });
  });

  describe("provisioner", () => {
    it("uploads with OPTOUT_ROOT_KEY already present and creates nothing it need not", () => {
      const r = setup({
        exists: ["oa-p-provisioner"],
        secrets: { "oa-p-provisioner": ["OPTOUT_ROOT_KEY"] },
      }).upload("provisioner");
      expect(r.code, r.err).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(none(r)).toEqual([]);
    });

    it("uploads with QUONFIG_SDK_KEY in the secrets file and strips it from the child wrapper environment", () => {
      const key = "qf_sk_UPLOAD_NEVER_LEAK_0123456789";
      const r = setup({
        exists: ["oa-s-billing", "oa-s-provisioner"],
        secrets: { "oa-s-provisioner": ["OPTOUT_ROOT_KEY"] },
      }).upload("provisioner", { QUONFIG_SDK_KEY: `  ${key}\n` }, "staging");
      expect(r.code, r.err).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0]).toContain("secrets=QUONFIG_SDK_KEY");
      expect(r.uploads[0]).toContain("file=yes");
      expect(none(r)).toEqual([]);
      expect(r.log.filter((l) => l.startsWith("leaked-env"))).toEqual([]);
      expect([r.out, r.err, ...r.log].join("\n")).not.toContain(key);
      expect(r.id).toMatch(/^ffffffff-ffff-4fff-8fff-0{11}1$/);
    });

    it("stale QUONFIG_SDK_KEY when unset or whitespace-only: upload defers deletion with zero live writes and passes read-back; post-promote deletes and re-deploys tagged", () => {
      const envs: Record<string, string>[] = [
        {},
        { QUONFIG_SDK_KEY: "  \t\n " },
      ];
      for (const env of envs) {
        const s = setup({
          exists: ["oa-s-billing", "oa-s-provisioner"],
          secrets: {
            "oa-s-provisioner": ["OPTOUT_ROOT_KEY", "QUONFIG_SDK_KEY"],
          },
        });
        const r = s.upload("provisioner", env, "staging");
        expect(r.code, r.err).toBe(0);
        expect(r.uploads).toHaveLength(1);
        expect(r.writes.filter((w) => w.includes("/secrets/"))).toEqual([]);
        expect(none(r)).toEqual([]);
        expect(r.log.filter((l) => l.startsWith("leaked-env"))).toEqual([]);
        expect(r.out).toContain(
          "oa-s-provisioner: stale QUONFIG_SDK_KEY deletion deferred to post-promote",
        );
        expect(r.id).toMatch(/^ffffffff-ffff-4fff-8fff-0{11}1$/);

        const versions = join(s.sb.dir, "versions");
        expect(
          existsSync(join(versions, "provisioner.quonfig-delete.pending")),
        ).toBe(true);

        const post = s.run(
          "provisioner",
          {
            DEPLOY_MODE: "post-promote",
            VERSIONS_DIR: versions,
            DEPLOY_TAG: UPLOAD_TAG,
          },
          "staging",
        );
        expect(post.code, post.err).toBe(0);
        expect(post.writes.filter((w) => w.includes("/secrets/"))).toEqual([
          "WRITE DELETE /workers/scripts/oa-s-provisioner/secrets/QUONFIG_SDK_KEY ",
        ]);
        expect(
          post.log.filter((l) => l.startsWith("wrapper provisioner staging")),
        ).toHaveLength(1);
        expect(
          existsSync(join(versions, "provisioner.quonfig-delete.pending")),
        ).toBe(false);
      }
    });

    it("stale QUONFIG_SDK_KEY deferred in upload still refuses any other unexpected secret on the candidate", () => {
      const r = setup({
        exists: ["oa-s-billing", "oa-s-provisioner"],
        secrets: {
          "oa-s-provisioner": ["OPTOUT_ROOT_KEY", "QUONFIG_SDK_KEY", "LEAK"],
        },
      }).upload("provisioner", {}, "staging");
      expect(r.code).toBe(1);
      expect(r.err).toContain("LEAK");
      expect(r.writes.filter((w) => w.includes("/secrets/"))).toEqual([]);
      expect(r.id).toBeNull();
    });

    it("post-promote fails if deleting the deferred stale QUONFIG_SDK_KEY fails", () => {
      const s = setup({
        exists: ["oa-s-billing", "oa-s-provisioner"],
        secrets: {
          "oa-s-provisioner": ["OPTOUT_ROOT_KEY", "QUONFIG_SDK_KEY"],
        },
        files: { "fail-delete": "" },
      });
      const r = s.upload("provisioner", {}, "staging");
      expect(r.code, r.err).toBe(0);
      const post = s.run(
        "provisioner",
        {
          DEPLOY_MODE: "post-promote",
          VERSIONS_DIR: join(s.sb.dir, "versions"),
          DEPLOY_TAG: UPLOAD_TAG,
        },
        "staging",
      );
      expect(post.code).not.toBe(0);
      expect(post.err).toContain(
        "oa-s-provisioner: deleting QUONFIG_SDK_KEY failed",
      );
    });
  });

  describe("scheduler", () => {
    const exists = [...SCHED_DEPS("p"), "oa-p-scheduler"];
    it("the canary smoke's secrets go in the file; one upload; no schedules read", () => {
      const r = setup({ exists }).upload("scheduler", {
        FLEET_SMOKE_TOKEN: `smoke-token-${MARK}`.slice(0, 40),
        FLEET_SMOKE_SHARE_TO: "a@b.co",
      });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0]).toContain(
        "secrets=FLEET_SMOKE_SHARE_TO,FLEET_SMOKE_TOKEN",
      );
      expect(none(r)).toEqual([]);
      expect(r.log.filter((l) => l.includes("/schedules"))).toEqual([]);
      expect([r.out, r.err, ...r.log].join("\n")).not.toContain("smoke-token-");
    });
    it("without them: one upload and no file", () => {
      const r = setup({ exists }).upload("scheduler");
      expect(r.code, r.err).toBe(0);
      expect(r.uploads[0]).toContain("file= ");
    });
    it("fails when smoke credentials are supplied but the uploaded candidate reports an empty secret list", () => {
      const r = setup({
        exists,
        files: { "no-secret-bindings-scheduler": "" },
      }).upload("scheduler", {
        FLEET_SMOKE_TOKEN: `smoke-token-${MARK}`.slice(0, 40),
        FLEET_SMOKE_SHARE_TO: "a@b.co",
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        "oa-p-scheduler is missing supplied secret FLEET_SMOKE_TOKEN",
      );
      expect(r.id).toBeNull();
    });
  });

  describe("dispatch", () => {
    it("uploads and reads the candidate's bindings", () => {
      const r = setup({
        exists: ["oa-p-auth-broker", "oa-p-directory-broker", "oa-p-dispatch"],
      }).upload("dispatch");
      expect(r.code, r.err).toBe(0);
      expect(r.uploads).toHaveLength(1);
    });
    it("fails when the uploaded candidate carries an unexpected secret binding", () => {
      const r = setup({
        exists: ["oa-p-auth-broker", "oa-p-directory-broker", "oa-p-dispatch"],
        secrets: { "oa-p-dispatch": ["LEAK"] },
      }).upload("dispatch");
      expect(r.code).toBe(1);
      expect(r.err).toContain("oa-p-dispatch");
      expect(r.err).toContain("LEAK");
      expect(r.id).toBeNull();
    });
  });

  describe("targets that are no Worker", () => {
    it("platform-db and provision-token upload nothing and leave no id", () => {
      for (const t of ["platform-db", "provision-token"]) {
        const r = setup({
          node: true,
          files: {
            "store-secrets.json": JSON.stringify([
              { name: "oa-p-provision-token", modified: "2026-01-01" },
            ]),
          },
        }).upload(t);
        expect(r.uploads, t).toEqual([]);
        expect(r.id, t).toBeNull();
      }
    });
  });
});

describe("deploy-hosted-platform.sh DEPLOY_MODE=upload: inventory", () => {
  type Env = "staging" | "prod";
  const W8 = readFileSync(
    join(root, "scripts/ops/testdata/inventory-w8.wrangler.jsonc"),
    "utf8",
  );
  const vars = (env: Env) =>
    committedVars(W8, env, { GITHUB_REPOSITORY_ID: REPO_ID });
  const tree = () => {
    const t = mkdtempSync(join(tmpdir(), "oa-hosted-tree-"));
    for (const f of ["deploy-hosted-platform.sh", "wrangler-env.ts"])
      write(
        join(t, "scripts/ops", f),
        readFileSync(join(root, "scripts/ops", f), "utf8"),
      );
    write(join(t, "apps/inventory/wrangler.jsonc"), W8);
    return join(t, "scripts/ops/deploy-hosted-platform.sh");
  };
  const deployed = (env: Env) =>
    settings([
      { type: "d1", name: "PLATFORM_DB", id: DB },
      { type: "kv_namespace", name: "HOSTS", namespace_id: HOSTS },
      ...Object.entries(vars(env)).map(([name, text]) => ({
        type: "plain_text",
        name,
        text,
      })),
    ]);
  const go = (env: Env, secrets: string[] = []) => {
    const w = `oa-${env[0]}-inventory`;
    const s = setup({
      exists: [w],
      next: { [w]: deployed(env) },
      secrets: secrets.length ? { [w]: secrets } : undefined,
    });
    const versions = join(s.sb.dir, "versions");
    write(join(versions, ".keep"), "");
    const r = s.sb.run(["bash", tree(), env, "inventory"], {
      env: {
        ...ENV,
        STATE: s.state,
        DEPLOY_WRAPPER: wrapperStub(s.sb.dir),
        BROKER_PIN_FILE: "/dev/null",
        GITHUB_REPOSITORY: vars(env).OIDC_REPOSITORY ?? "o/r",
        DEPLOY_MODE: "upload",
        VERSIONS_DIR: versions,
        RELEASE_NONCE: NONCE,
        DEPLOY_TAG: UPLOAD_TAG,
      },
    });
    const log = s.sb.log();
    return {
      ...r,
      log,
      writes: log.filter((l) => l.startsWith("WRITE ")),
      s,
      versions,
    };
  };

  it("staging: the retired INVENTORY_KEY is not deleted by the upload, and does not stop it", () => {
    const r = go("staging", ["INVENTORY_KEY"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("staging inventory: uploaded and verified");
  });

  it("staging: any other secret still stops it", () => {
    const r = go("staging", ["INVENTORY_KEY", "LEAK"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("LEAK");
    expect(r.writes).toEqual([]);
  });

  it("prod: INVENTORY_KEY still stops it, and nothing is deleted (#968)", () => {
    const r = go("prod", ["INVENTORY_KEY"]);
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain("INVENTORY_KEY");
  });

  it("a clean prod upload leaves its version id", () => {
    const r = go("prod");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(readFileSync(join(r.versions, "inventory"), "utf8")).toMatch(
      /^ffffffff-/,
    );
  });
});

describe("deploy-hosted-platform.sh DEPLOY_MODE=post-promote", () => {
  const post = (
    s: ReturnType<typeof setup>,
    target: string,
    env: Record<string, string> = {},
    envName = "prod",
  ) => s.run(target, { DEPLOY_MODE: "post-promote", ...env }, envName);

  it("inventory, staging: deletes the retired INVENTORY_KEY, once", () => {
    const s = setup({
      exists: ["oa-s-inventory"],
      secrets: { "oa-s-inventory": ["INVENTORY_KEY"] },
    });
    const r = post(s, "inventory", {}, "staging");
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([
      "WRITE DELETE /workers/scripts/oa-s-inventory/secrets/INVENTORY_KEY ",
    ]);
    expect(r.out).toContain("oa-s-inventory: retired INVENTORY_KEY deleted");
    const again = post(s, "inventory", {}, "staging");
    expect(again.code).toBe(0);
    expect(again.writes).toHaveLength(1);
  });

  it("inventory, prod: never deletes a secret", () => {
    const r = post(
      setup({
        exists: ["oa-p-inventory"],
        secrets: { "oa-p-inventory": ["INVENTORY_KEY"] },
      }),
      "inventory",
    );
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([]);
  });

  it("inventory: a refused delete fails", () => {
    const r = post(
      setup({
        exists: ["oa-s-inventory"],
        secrets: { "oa-s-inventory": ["INVENTORY_KEY"] },
        files: { "fail-delete": "" },
      }),
      "inventory",
      {},
      "staging",
    );
    expect(r.code).not.toBe(0);
  });

  it("provisioning: the live bundle must not contain test-signin", () => {
    const ok = post(setup({ exists: ["oa-p-provisioning"] }), "provisioning");
    expect(ok.code, ok.err).toBe(0);
    const bad = post(
      setup({
        exists: ["oa-p-provisioning"],
        files: { "oa-p-provisioning.content": "x test-signin y" },
      }),
      "provisioning",
    );
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("bundle contains test-signin");
  });

  it("billing and scheduler: the live cron triggers must be the committed ones", () => {
    for (const [t, exists] of [
      ["billing", ["oa-p-billing"]],
      ["scheduler", ["oa-p-scheduler"]],
    ] as const) {
      const ok = post(setup({ exists: [...exists] }), t);
      expect(ok.code, `${t}: ${ok.err}`).toBe(0);
      const bad = post(
        setup({
          exists: [...exists],
          files: {
            [`oa-p-${t}.schedules.json`]: JSON.stringify({
              success: true,
              result: { schedules: [{ cron: "1 1 * * *" }] },
            }),
          },
        }),
        t,
      );
      expect(bad.code, t).toBe(1);
      expect(bad.err, t).toContain(`oa-p-${t} schedules are '1 1 * * *'`);
    }
  });

  it("provisioner, provisioning and dispatch: the live Workers Logs setting must be the committed one", () => {
    // Committed in prod: on for all three.
    for (const [t, good, bad] of [
      ["provisioner", settings([], true), settings([], false)],
      ["provisioning", settings([], true), settings([], false)],
      ["dispatch", settings([], true), settings([], false)],
    ] as const) {
      const w = `oa-p-${t}`;
      const ok = post(
        setup({ exists: [w], files: { [`${w}.settings.json`]: good } }),
        t,
      );
      expect(ok.code, `${t}: ${ok.err}`).toBe(0);
      const no = post(
        setup({ exists: [w], files: { [`${w}.settings.json`]: bad } }),
        t,
      );
      expect(no.code, t).toBe(1);
      expect(no.err, t).toContain("observability");
    }
  });

  it("every other target has nothing to do after the promote", () => {
    for (const t of ["auth-broker", "directory-broker"]) {
      const r = post(setup({ exists: [`oa-p-${t}`] }), t);
      expect(r.code, `${t}: ${r.err}`).toBe(0);
      expect(r.writes).toEqual([]);
      expect(r.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
    }
  });

  it("mcp-gateway upload defers missing broker key pair with zero KV writes, and post-promote commits KV + secret + tagged deploy + observability=false check", () => {
    const deps = [
      "oa-s-provisioner",
      "oa-s-provisioning",
      "oa-s-auth-broker",
      "oa-s-directory-broker",
      "oa-s-billing",
      "oa-s-shared-app",
      "oa-s-mcp-gateway",
    ];
    const s = setup({ exists: deps, node: "billing" });
    const up = s.upload(
      "mcp-gateway",
      { SHARED_RUNTIME_STAGE: "1" },
      "staging",
    );
    expect(up.err).toBe("");
    expect(up.code).toBe(0);
    expect(up.uploads).toHaveLength(1);
    expect(up.uploads[0]).toContain("secrets=GATEWAY_TOKEN_KEY");
    expect(up.uploads[0]).not.toContain("GATEWAY_BROKER_KEY");
    expect(
      up.writes.filter((w) => w.includes(`/storage/kv/namespaces/${REG}/`)),
    ).toEqual([]);
    expect(up.out).toContain(
      "broker key pair (install:i0000gateway / GATEWAY_BROKER_KEY) deferred to post-promote",
    );

    const p = s.run(
      "mcp-gateway",
      {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: join(s.sb.dir, "versions"),
        DEPLOY_TAG: UPLOAD_TAG,
        SHARED_RUNTIME_STAGE: "1",
      },
      "staging",
    );
    expect(p.err).toBe("");
    expect(p.code).toBe(0);
    expect(
      p.writes.filter((w) =>
        w.includes(`/storage/kv/namespaces/${REG}/values/install:i0000gateway`),
      ),
    ).toHaveLength(1);
    expect(
      p.log
        .filter((l) => l.startsWith("stdin-len "))
        .map((l) => l.split(" ")[1]),
    ).toEqual(["GATEWAY_BROKER_KEY"]);
    expect(
      p.log.filter((l) => l.startsWith("wrapper mcp-gateway staging")),
    ).toHaveLength(1);
    expect(
      existsSync(
        join(s.sb.dir, "versions/mcp-gateway.broker-key.gateway.pending"),
      ),
    ).toBe(false);
    expect(
      existsSync(
        join(s.sb.dir, "versions/mcp-gateway.broker-key.gateway.redeploy"),
      ),
    ).toBe(false);
  });

  it("mcp-gateway post-promote validates HOSTS_KV_ID before rotating the broker key and retries a failed redeploy without re-rotating", () => {
    const deps = [
      "oa-s-provisioner",
      "oa-s-provisioning",
      "oa-s-auth-broker",
      "oa-s-directory-broker",
      "oa-s-billing",
      "oa-s-shared-app",
      "oa-s-mcp-gateway",
    ];
    const s = setup({
      exists: deps,
      node: "billing",
      files: { "fail-wrapper-at": "1" },
    });
    const versions = join(s.sb.dir, "versions");
    const pending = join(versions, "mcp-gateway.broker-key.gateway.pending");
    const redeploy = join(versions, "mcp-gateway.broker-key.gateway.redeploy");
    write(pending, "");

    // (a) Missing HOSTS_KV_ID fails BEFORE writing broker key or deleting $pending.
    const noHosts = s.run(
      "mcp-gateway",
      {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: versions,
        DEPLOY_TAG: UPLOAD_TAG,
        SHARED_RUNTIME_STAGE: "1",
        HOSTS_KV_ID: "",
      },
      "staging",
    );
    expect(noHosts.code).toBe(2);
    expect(noHosts.err).toContain("HOSTS_KV_ID");
    expect(noHosts.writes).toEqual([]);
    expect(noHosts.log.filter((l) => l.startsWith("stdin-len "))).toEqual([]);
    expect(noHosts.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
    expect(existsSync(pending)).toBe(true);
    expect(existsSync(redeploy)).toBe(false);

    // (b) With HOSTS_KV_ID present, key writes once, $pending moves to $redeploy,
    // and the first deploy fails (fail-wrapper-at=1) leaving $redeploy on disk.
    const failDeploy = s.run(
      "mcp-gateway",
      {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: versions,
        DEPLOY_TAG: UPLOAD_TAG,
        SHARED_RUNTIME_STAGE: "1",
      },
      "staging",
    );
    expect(failDeploy.code).toBe(1);
    expect(
      failDeploy.writes.filter((w) =>
        w.includes(`/storage/kv/namespaces/${REG}/values/install:i0000gateway`),
      ),
    ).toHaveLength(1);
    expect(
      failDeploy.log
        .filter((l) => l.startsWith("stdin-len "))
        .map((l) => l.split(" ")[1]),
    ).toEqual(["GATEWAY_BROKER_KEY"]);
    expect(existsSync(pending)).toBe(false);
    expect(existsSync(redeploy)).toBe(true);

    // (c) Retry redeploys WITHOUT rotating the broker key again, verifies live
    // HOSTS + LOGIN + observability, and removes $redeploy.
    const retry = s.run(
      "mcp-gateway",
      {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: versions,
        DEPLOY_TAG: UPLOAD_TAG,
        SHARED_RUNTIME_STAGE: "1",
      },
      "staging",
    );
    expect(retry.err).toBe("");
    expect(retry.code).toBe(0);
    // Still only the 1 KV write and 1 secret put from step (b) (cumulative stub log).
    expect(
      retry.writes.filter((w) =>
        w.includes(`/storage/kv/namespaces/${REG}/values/install:i0000gateway`),
      ),
    ).toHaveLength(1);
    expect(
      retry.log
        .filter((l) => l.startsWith("stdin-len "))
        .map((l) => l.split(" ")[1]),
    ).toEqual(["GATEWAY_BROKER_KEY"]);
    expect(
      retry.log.filter((l) => l.startsWith("wrapper mcp-gateway staging")),
    ).toHaveLength(2);
    expect(existsSync(pending)).toBe(false);
    expect(existsSync(redeploy)).toBe(false);
  });

  it("mcp-gateway post-promote survives transient 503 on post-write kv_get and interrupted dual-marker state without rotating the broker key twice", () => {
    const deps = [
      "oa-s-provisioner",
      "oa-s-provisioning",
      "oa-s-auth-broker",
      "oa-s-directory-broker",
      "oa-s-billing",
      "oa-s-shared-app",
      "oa-s-mcp-gateway",
    ];
    // (a) Post-write kv_get returns transient HTTP 503: key is written once,
    // .redeploy holds ONLY public fields (no pkcs8), .pending is removed, and
    // retry verifies exact kid/x, deploys, checks live HOSTS+LOGIN, and clears .redeploy.
    const s1 = setup({
      exists: deps,
      node: "billing",
      files: { "fail-kv-get-once": "1" },
    });
    const v1 = join(s1.sb.dir, "versions");
    const pending1 = join(v1, "mcp-gateway.broker-key.gateway.pending");
    const redeploy1 = join(v1, "mcp-gateway.broker-key.gateway.redeploy");
    write(pending1, "");

    const first = s1.run(
      "mcp-gateway",
      {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: v1,
        DEPLOY_TAG: UPLOAD_TAG,
        SHARED_RUNTIME_STAGE: "1",
      },
      "staging",
    );
    expect(first.code).toBe(1);
    expect(first.err).toContain("HTTP 503");
    expect(
      first.log
        .filter((l) => l.startsWith("stdin-len "))
        .map((l) => l.split(" ")[1]),
    ).toEqual(["GATEWAY_BROKER_KEY"]);
    expect(existsSync(pending1)).toBe(false);
    expect(existsSync(redeploy1)).toBe(true);
    const markerText = readFileSync(redeploy1, "utf8");
    expect(markerText).not.toContain("pkcs8");
    const markerJson = JSON.parse(markerText) as {
      installId: string;
      origin: string;
      keys: { kid: string; x: string }[];
      domains: string[];
    };
    expect(markerJson.installId).toBe("i0000gateway");
    expect(markerJson.keys).toHaveLength(1);
    expect(first.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);

    const retry1 = s1.run(
      "mcp-gateway",
      {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: v1,
        DEPLOY_TAG: UPLOAD_TAG,
        SHARED_RUNTIME_STAGE: "1",
      },
      "staging",
    );
    expect(retry1.err).toBe("");
    expect(retry1.code).toBe(0);
    // Still exactly 1 secret put and 1 KV write total (0 additional rotations!).
    expect(
      retry1.log
        .filter((l) => l.startsWith("stdin-len "))
        .map((l) => l.split(" ")[1]),
    ).toEqual(["GATEWAY_BROKER_KEY"]);
    expect(
      retry1.writes.filter((w) =>
        w.includes(`/storage/kv/namespaces/${REG}/values/install:i0000gateway`),
      ),
    ).toHaveLength(1);
    expect(
      retry1.log.filter((l) => l.startsWith("wrapper mcp-gateway staging")),
    ).toHaveLength(1);
    expect(existsSync(redeploy1)).toBe(false);

    // (b) Interrupted state where BOTH .pending and .redeploy exist:
    // retry takes .redeploy (0 secret puts!), verifies KV, deploys, and removes both.
    const s2 = setup({ exists: deps, node: "billing" });
    const v2 = join(s2.sb.dir, "versions");
    const pending2 = join(v2, "mcp-gateway.broker-key.gateway.pending");
    const redeploy2 = join(v2, "mcp-gateway.broker-key.gateway.redeploy");
    const pubEntry = JSON.stringify({
      installId: "i0000gateway",
      origin: "https://mcp.open-artifacts-staging.app",
      keys: [{ kid: "kid-existing-01", x: "x".repeat(43) }],
      domains: [],
    });
    write(join(s2.sb.dir, `state/kv-${REG}-install:i0000gateway`), pubEntry);
    write(pending2, "");
    write(redeploy2, `${pubEntry}\n`);

    const dual = s2.run(
      "mcp-gateway",
      {
        DEPLOY_MODE: "post-promote",
        VERSIONS_DIR: v2,
        DEPLOY_TAG: UPLOAD_TAG,
        SHARED_RUNTIME_STAGE: "1",
      },
      "staging",
    );
    expect(dual.err).toBe("");
    expect(dual.code).toBe(0);
    expect(dual.log.filter((l) => l.startsWith("stdin-len "))).toEqual([]);
    expect(dual.writes).toEqual([]);
    expect(
      dual.log.filter((l) => l.startsWith("wrapper mcp-gateway staging")),
    ).toHaveLength(1);
    expect(existsSync(pending2)).toBe(false);
    expect(existsSync(redeploy2)).toBe(false);
  });

  it("mcp-gateway post-promote fails closed when VERSIONS_DIR is missing or not a directory, leaving .redeploy untouched", () => {
    const deps = [
      "oa-s-provisioner",
      "oa-s-provisioning",
      "oa-s-auth-broker",
      "oa-s-directory-broker",
      "oa-s-billing",
      "oa-s-shared-app",
      "oa-s-mcp-gateway",
    ];
    const s = setup({ exists: deps, node: "billing" });
    const versions = join(s.sb.dir, "versions");
    const redeploy = join(versions, "mcp-gateway.broker-key.gateway.redeploy");
    write(redeploy, '{"installId":"i0000gateway"}\n');

    for (const badDir of ["", join(s.sb.dir, "does-not-exist")]) {
      const r = s.run(
        "mcp-gateway",
        {
          DEPLOY_MODE: "post-promote",
          VERSIONS_DIR: badDir,
          DEPLOY_TAG: UPLOAD_TAG,
          SHARED_RUNTIME_STAGE: "1",
        },
        "staging",
      );
      expect(r.code).toBe(2);
      expect(r.err).toContain("VERSIONS_DIR");
      expect(existsSync(redeploy)).toBe(true);
    }
  });

  it("mcp-gateway prod post-promote, upload and verify-only fail closed while PROD_MCP_GATEWAY_DEPLOY is off: zero writes, zero deploys, pending marker preserved", () => {
    const deps = [
      "oa-p-provisioner",
      "oa-p-provisioning",
      "oa-p-auth-broker",
      "oa-p-directory-broker",
      "oa-p-billing",
      "oa-p-shared-app",
      "oa-p-mcp-gateway",
    ];
    for (const extra of [
      {},
      { PROD_MCP_GATEWAY_DEPLOY: "off" },
      { PROD_MCP_GATEWAY_DEPLOY: "" },
    ] as Record<string, string>[]) {
      const s = setup({ exists: deps, node: "billing" });
      const versions = join(s.sb.dir, "versions");
      const pending = join(versions, "mcp-gateway.broker-key.gateway.pending");
      write(pending, "");

      const p = s.run(
        "mcp-gateway",
        {
          DEPLOY_MODE: "post-promote",
          VERSIONS_DIR: versions,
          DEPLOY_TAG: UPLOAD_TAG,
          SHARED_RUNTIME_STAGE: "1",
          ...extra,
        },
        "prod",
      );
      expect(p.code).toBe(1);
      expect(p.err).toContain("mcp_gateway_deploy is off");
      expect(p.writes).toEqual([]);
      expect(p.log.filter((l) => l.startsWith("stdin-len "))).toEqual([]);
      expect(p.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
      expect(existsSync(pending)).toBe(true);

      const up = s.upload(
        "mcp-gateway",
        { SHARED_RUNTIME_STAGE: "1", ...extra },
        "prod",
      );
      expect(up.code).toBe(1);
      expect(up.err).toContain("mcp_gateway_deploy is off");
      expect(up.writes).toEqual([]);
      expect(up.uploads).toEqual([]);
      expect(up.id).toBeNull();
      expect(existsSync(pending)).toBe(true);

      const vo = s.run(
        "mcp-gateway",
        { SHARED_RUNTIME_STAGE: "1", VERIFY_ONLY: "1", ...extra },
        "prod",
      );
      expect(vo.code).toBe(1);
      expect(vo.err).toContain("mcp_gateway_deploy is off");
      expect(vo.writes).toEqual([]);
      expect(vo.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
      expect(existsSync(pending)).toBe(true);
    }
  });

  it("mcp-gateway staging post-promote with VERIFY_ONLY=1 is rejected up front: zero writes, zero deploys, pending marker preserved", () => {
    const deps = [
      "oa-s-provisioner",
      "oa-s-provisioning",
      "oa-s-auth-broker",
      "oa-s-directory-broker",
      "oa-s-billing",
      "oa-s-shared-app",
      "oa-s-mcp-gateway",
    ];
    const s = setup({ exists: deps, node: "billing" });
    const versions = join(s.sb.dir, "versions");
    const pending = join(versions, "mcp-gateway.broker-key.gateway.pending");
    write(pending, "");

    const p = s.run(
      "mcp-gateway",
      {
        DEPLOY_MODE: "post-promote",
        VERIFY_ONLY: "1",
        VERSIONS_DIR: versions,
        DEPLOY_TAG: UPLOAD_TAG,
        SHARED_RUNTIME_STAGE: "1",
      },
      "staging",
    );
    expect(p.code).toBe(2);
    expect(p.err).toContain(
      "DEPLOY_MODE=post-promote and VERIFY_ONLY are exclusive",
    );
    expect(p.writes).toEqual([]);
    expect(p.log.filter((l) => l.startsWith("stdin-len "))).toEqual([]);
    expect(p.log.filter((l) => l.startsWith("wrapper"))).toEqual([]);
    expect(existsSync(pending)).toBe(true);
  });
});
