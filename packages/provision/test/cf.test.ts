import { describe, expect, it } from "vitest";
import { cfClient, WorkflowStartError } from "../src/cf.js";
import { FakeCf } from "./fake-cf.js";

const ACCT = "0123456789abcdef0123456789abcdef";

function mkClient(customFetch: typeof fetch) {
  return cfClient({
    accountId: ACCT,
    token: "test-token",
    fetch: customFetch,
    sleep: async () => {},
  });
}

describe("cfClient.workflowCreateInstance", () => {
  it("sends { instance_id, params } (never id) on the wire and parses { success: true, result: { id } }", async () => {
    let capturedUrl = "";
    let capturedMethod = "";
    let capturedBody: Record<string, unknown> | undefined;

    const cf = mkClient(async (input, init) => {
      capturedUrl = typeof input === "string" ? input : input.toString();
      capturedMethod = init?.method ?? "";
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          messages: [],
          result: { id: "job-abc-123", status: "queued" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await cf.workflowCreateInstance("oa-s-manage-install", {
      id: "job-abc-123",
      params: { jobId: "job-abc-123" },
    });

    expect(res).toEqual({ id: "job-abc-123", alreadyExists: false });
    expect(capturedMethod).toBe("POST");
    expect(capturedUrl).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCT}/workflows/oa-s-manage-install/instances`,
    );
    expect(capturedBody).toEqual({
      instance_id: "job-abc-123",
      params: { jobId: "job-abc-123" },
    });
    expect(capturedBody).not.toHaveProperty("id");
  });

  it("throws WorkflowStartError when server returns a mismatched auto-generated cf_<64-hex> ID", async () => {
    const cf = mkClient(async () => {
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          messages: [],
          result: {
            id: `cf_${"a".repeat(64)}`,
            status: "queued",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await expect(
      cf.workflowCreateInstance("oa-s-manage-install", {
        id: "job-expected-1",
        params: { jobId: "job-expected-1" },
      }),
    ).rejects.toBeInstanceOf(WorkflowStartError);
  });

  it("treats HTTP 409 as alreadyExists: true", async () => {
    const cf = mkClient(async () => {
      return new Response(
        JSON.stringify({
          success: false,
          errors: [
            {
              code: 10405,
              message: "workflows.api.error.instance.already_exists",
            },
          ],
          messages: [],
          result: null,
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    });

    const res = await cf.workflowCreateInstance("oa-s-manage-install", {
      id: "job-dup-409",
      params: { jobId: "job-dup-409" },
    });
    expect(res).toEqual({ id: "job-dup-409", alreadyExists: true });
  });

  it("treats HTTP 400 with Cloudflare error code 10405 as alreadyExists: true", async () => {
    const cf = mkClient(async () => {
      return new Response(
        JSON.stringify({
          success: false,
          errors: [
            {
              code: 10405,
              message: "workflows.api.error.instance.already_exists",
            },
          ],
          messages: [],
          result: null,
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    });

    const res = await cf.workflowCreateInstance("oa-s-manage-install", {
      id: "job-dup-400",
      params: { jobId: "job-dup-400" },
    });
    expect(res).toEqual({ id: "job-dup-400", alreadyExists: true });
  });

  it("throws WorkflowStartError on HTTP 400 with other error codes or empty errors", async () => {
    for (const errors of [
      [{ code: 10000, message: "bad request" }],
      [],
      undefined,
    ]) {
      const cf = mkClient(async () => {
        return new Response(
          JSON.stringify({
            success: false,
            ...(errors !== undefined ? { errors } : {}),
            messages: [],
            result: null,
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      });

      await expect(
        cf.workflowCreateInstance("oa-s-manage-install", {
          id: "job-bad-400",
          params: { jobId: "job-bad-400" },
        }),
      ).rejects.toBeInstanceOf(WorkflowStartError);
    }
  });

  it("FakeCf enforces instance_id, rejects legacy id key, and returns 409/10405 on duplicate", async () => {
    const fake = new FakeCf();
    const cf = cfClient({
      accountId: fake.accountId,
      token: fake.token,
      fetch: fake.fetch,
      sleep: async () => {},
    });

    const first = await cf.workflowCreateInstance("oa-s-manage-install", {
      id: "job-fake-1",
      params: { jobId: "job-fake-1" },
    });
    expect(first).toEqual({ id: "job-fake-1", alreadyExists: false });
    expect(fake.workflowInstances).toEqual([
      {
        workflow: "oa-s-manage-install",
        id: "job-fake-1",
        params: { jobId: "job-fake-1" },
      },
    ]);

    const dup = await cf.workflowCreateInstance("oa-s-manage-install", {
      id: "job-fake-1",
      params: { jobId: "job-fake-1" },
    });
    expect(dup).toEqual({ id: "job-fake-1", alreadyExists: true });

    const dupRaw = await fake.fetch(
      `https://api.cloudflare.com/client/v4/accounts/${fake.accountId}/workflows/oa-s-manage-install/instances`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${fake.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          instance_id: "job-fake-1",
          params: { jobId: "job-fake-1" },
        }),
      },
    );
    expect(dupRaw.status).toBe(409);
    const dupBody = (await dupRaw.json()) as {
      errors?: { code?: number }[];
    };
    expect(dupBody.errors?.[0]?.code).toBe(10405);

    const legacyRes = await fake.fetch(
      `https://api.cloudflare.com/client/v4/accounts/${fake.accountId}/workflows/oa-s-manage-install/instances`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${fake.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          id: "job-legacy-1",
          params: { jobId: "job-legacy-1" },
        }),
      },
    );
    expect(legacyRes.status).toBe(400);
  });
});
