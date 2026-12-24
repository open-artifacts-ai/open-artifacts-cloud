import { configOf } from "@oa/provision/shared";
import { describe, expect, it } from "vitest";
import {
  byokStorageReady,
  openByokKey,
  sealByokKey,
} from "../../server/src/ai/byok-crypto.js";
import { withTenantEnv } from "../../server/src/multitenant/env.js";

// Verifies in workerd that the shared-app runtime forwards BYOK_ENCRYPTION_KEY
// (and optional rotation vars) from TenantConfig into per-tenant env and can
// seal/open workspace BYOK credentials under both current and previous versions.
describe("shared-app BYOK env forwarding", () => {
  it("exposes BYOK_ENCRYPTION_KEY and rotation vars through configOf + withTenantEnv", async () => {
    const id = "i123456abcde";
    const keyV1 = "a".repeat(64);
    const keyV2 = "b".repeat(64);
    const base = {
      WORKSPACE_DB: {
        getByName: () => ({}),
      } as unknown as Parameters<typeof withTenantEnv>[0]["WORKSPACE_DB"],
      TENANT_CONFIG: {} as Fetcher,
      ASSETS: {} as Fetcher,
      FILES: {} as R2Bucket,
      EMAIL: {} as SendEmail,
    } as Parameters<typeof withTenantEnv>[0];

    const v1Tenant = configOf(
      {
        installId: id,
        vars: {
          APP_HOST: "byok.open-artifacts-staging.app",
          CONTENT_HOST: "byok.open-artifacts-staging.page",
          OWNER_EMAIL: "owner@example.test",
          SESSION_SECRET: "s".repeat(64),
          CONTENT_SIGNING_KEY: "c".repeat(64),
          BYOK_ENCRYPTION_KEY: keyV1,
        },
      },
      id,
    );
    const envV1 = withTenantEnv(base, {
      installId: v1Tenant.installId,
      vars: v1Tenant.vars as Parameters<typeof withTenantEnv>[1]["vars"],
    });
    expect(byokStorageReady(envV1)).toBe(true);
    expect(envV1.BYOK_ENCRYPTION_KEY).toBe(keyV1);

    const ctx = {
      scopeOwner: "org",
      provider: "openai" as const,
      endpoint: "https://api.openai.com/v1",
    };
    const sealedV1 = await sealByokKey(envV1, ctx, "sk-test-v1");
    expect(sealedV1.version).toBe("1");
    expect(await openByokKey(envV1, ctx, sealedV1.ciphertext)).toBe(
      "sk-test-v1",
    );

    // Rotation vars in TenantConfig are forwarded so v1 ciphertext still opens under v2.
    const v2Tenant = configOf(
      {
        installId: id,
        vars: {
          ...v1Tenant.vars,
          BYOK_ENCRYPTION_KEY: keyV2,
          BYOK_ENCRYPTION_KEY_VERSION: "2",
          BYOK_ENCRYPTION_KEY_PREVIOUS: keyV1,
          BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION: "1",
        },
      },
      id,
    );
    const envV2 = withTenantEnv(base, {
      installId: v2Tenant.installId,
      vars: v2Tenant.vars as Parameters<typeof withTenantEnv>[1]["vars"],
    });
    expect(envV2.BYOK_ENCRYPTION_KEY).toBe(keyV2);
    expect(envV2.BYOK_ENCRYPTION_KEY_VERSION).toBe("2");
    expect(envV2.BYOK_ENCRYPTION_KEY_PREVIOUS).toBe(keyV1);
    expect(envV2.BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION).toBe("1");
    expect(await openByokKey(envV2, ctx, sealedV1.ciphertext)).toBe(
      "sk-test-v1",
    );
    const sealedV2 = await sealByokKey(envV2, ctx, "sk-test-v2");
    expect(sealedV2.version).toBe("2");
    expect(await openByokKey(envV2, ctx, sealedV2.ciphertext)).toBe(
      "sk-test-v2",
    );
  });
});
