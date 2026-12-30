import { describe, expect, it } from "vitest";
import {
  BodySizeLimitError,
  CfError,
  cfClient,
  WorkflowStartError,
} from "../src/cf.js";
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

function midBodyErrorResponse(
  err: unknown = new DOMException(
    "The operation was aborted due to timeout",
    "TimeoutError",
  ),
  init: ResponseInit = { status: 200 },
): Response {
  let sentChunk = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sentChunk) {
        sentChunk = true;
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        return;
      }
      controller.error(err);
    },
  });
  return new Response(body, init);
}

describe("cfClient body-read error handling and retries", () => {
  it("retries GET JSON text when body read throws TimeoutError and succeeds on attempt 2", async () => {
    let calls = 0;
    const cf = mkClient(async () => {
      calls++;
      if (calls === 1) return midBodyErrorResponse();
      return new Response(
        JSON.stringify({
          success: true,
          result: { id: "tok-1", status: "active" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const info = await cf.tokenVerify();
    expect(info).toEqual({ id: "tok-1", status: "active" });
    expect(calls).toBe(2);
  });

  it("retries GET binary with maxBytes when readCapped throws TimeoutError and succeeds on attempt 2", async () => {
    let calls = 0;
    const cf = mkClient(async () => {
      calls++;
      if (calls === 1) return midBodyErrorResponse();
      return new Response(new TextEncoder().encode("ok-capped"), {
        status: 200,
        headers: { etag: '"etag-capped"' },
      });
    });

    const obj = await cf.r2ObjectGet("oa-p-releases", "releases/floor.json", {
      maxBytes: 1024,
    });
    expect(obj).not.toBeNull();
    expect(new TextDecoder().decode(obj?.bytes)).toBe("ok-capped");
    expect(obj?.etag).toBe("etag-capped");
    expect(calls).toBe(2);
  });

  it("retries GET binary without maxBytes when arrayBuffer throws TimeoutError and succeeds on attempt 2", async () => {
    let calls = 0;
    const cf = mkClient(async () => {
      calls++;
      if (calls === 1) return midBodyErrorResponse();
      return new Response(new TextEncoder().encode("ok-uncapped"), {
        status: 200,
        headers: { etag: '"etag-uncapped"' },
      });
    });

    const obj = await cf.r2ObjectGet("oa-p-releases", "releases/floor.json");
    expect(obj).not.toBeNull();
    expect(new TextDecoder().decode(obj?.bytes)).toBe("ok-uncapped");
    expect(obj?.etag).toBe("etag-uncapped");
    expect(calls).toBe(2);
  });

  it("wraps 3x GET body-read TimeoutError as CfError(status === 0), never raw TimeoutError", async () => {
    for (const run of [
      (cf: ReturnType<typeof cfClient>) => cf.tokenVerify(),
      (cf: ReturnType<typeof cfClient>) =>
        cf.r2ObjectGet("oa-p-releases", "releases/floor.json", {
          maxBytes: 1024,
        }),
      (cf: ReturnType<typeof cfClient>) =>
        cf.r2ObjectGet("oa-p-releases", "releases/floor.json"),
    ]) {
      let calls = 0;
      const cf = mkClient(async () => {
        calls++;
        return midBodyErrorResponse();
      });

      const err = await run(cf).then(
        () => null,
        (e: unknown) => e,
      );
      expect(calls).toBe(3);
      expect(err).toBeInstanceOf(CfError);
      expect((err as CfError).status).toBe(0);
      expect((err as CfError).method).toBe("GET");
      expect((err as CfError).cfMessage).toBe("network: TimeoutError");
    }
  });

  it("rethrows readCapped oversized error immediately on attempt 1 without retrying or masking as CfError", async () => {
    for (const mode of ["content-length", "streamed"] as const) {
      let calls = 0;
      let cancelled = false;
      const cf = mkClient(async () => {
        calls++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("0123456789"));
            controller.close();
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: mode === "content-length" ? { "content-length": "10" } : {},
        });
      });

      const err = await cf
        .r2ObjectGet("oa-p-releases", "releases/floor.json", { maxBytes: 4 })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(calls, mode).toBe(1);
      expect(err, mode).toBeInstanceOf(BodySizeLimitError);
      expect(err, mode).not.toBeInstanceOf(CfError);
      expect((err as Error).message, mode).toMatch(
        /over its size limit \(4 bytes\)/,
      );
      if (mode === "content-length") {
        expect(cancelled, mode).toBe(true);
      }
    }
  });

  it("rethrows a CfError raised during body read immediately without retrying", async () => {
    const original = new CfError("GET", "/custom", 413, "payload too large");
    let calls = 0;
    const cf = mkClient(async () => {
      calls++;
      return midBodyErrorResponse(original);
    });

    const err = await cf.tokenVerify().then(
      () => null,
      (e: unknown) => e,
    );
    expect(calls).toBe(1);
    expect(err).toBe(original);
  });

  it("rethrows caller init.signal.reason immediately on abort during body read without retrying", async () => {
    const ac = new AbortController();
    const reason = new Error("lease-expired");
    let calls = 0;
    const cf = mkClient(async () => {
      calls++;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          ac.abort(reason);
          controller.error(
            new DOMException("The operation was aborted", "AbortError"),
          );
        },
      });
      return new Response(body, { status: 200 });
    });

    const err = await cf
      .turnstileUpdateDomains(
        { sitekey: "sk-1", name: "w-1", domains: ["a.example"] },
        ["a.example", "b.example"],
        { signal: ac.signal },
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(calls).toBe(1);
    expect(err).toBe(reason);
  });

  it("does not retry a mutating POST with res.ok === true whose body read throws TimeoutError", async () => {
    let calls = 0;
    const cf = mkClient(async () => {
      calls++;
      return midBodyErrorResponse();
    });

    const err = await cf.d1Create("test-db").then(
      () => null,
      (e: unknown) => e,
    );
    expect(calls).toBe(1);
    expect(err).toBeInstanceOf(CfError);
    expect((err as CfError).status).toBe(0);
    expect((err as CfError).method).toBe("POST");
    expect((err as CfError).cfMessage).toBe("network: TimeoutError");
  });

  it("does not retry POST D1 create on 403 or 409 with a broken error body and preserves the HTTP status", async () => {
    for (const status of [403, 409] as const) {
      let calls = 0;
      const cf = mkClient(async () => {
        calls++;
        if (calls === 1) {
          return midBodyErrorResponse(
            new DOMException(
              "The operation was aborted due to timeout",
              "TimeoutError",
            ),
            { status },
          );
        }
        return new Response(
          JSON.stringify({ success: true, result: { uuid: "db-replayed" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const err = await cf.d1Create("test-db").then(
        () => null,
        (e: unknown) => e,
      );
      expect(calls, String(status)).toBe(1);
      expect(err, String(status)).toBeInstanceOf(CfError);
      expect((err as CfError).status, String(status)).toBe(status);
      expect((err as CfError).method, String(status)).toBe("POST");
      expect((err as CfError).cfMessage, String(status)).toBe(
        "network: TimeoutError",
      );
    }
  });

  it("accepts DELETE R2 object acknowledged 404 with a broken error body on attempt 1 without replaying", async () => {
    let calls = 0;
    const cf = mkClient(async () => {
      calls++;
      if (calls === 1) {
        return midBodyErrorResponse(
          new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          ),
          { status: 404 },
        );
      }
      throw new Error("must not replay acknowledged 404 DELETE");
    });

    await expect(
      cf.r2InstallDeleteObject("oa-p-iabcdefghijk", "uploads/a.bin"),
    ).resolves.toBeUndefined();
    expect(calls).toBe(1);
  });

  it("does not retry GET 404 (not in ok) with a broken error body and preserves status 404", async () => {
    for (const [label, run] of [
      [
        "secretList",
        (cf: ReturnType<typeof cfClient>) =>
          cf.secretList({ kind: "account" }, "oa-p-shared-app"),
      ],
      [
        "scriptSettings",
        (cf: ReturnType<typeof cfClient>) =>
          cf.scriptSettings({ kind: "account" }, "oa-p-shared-app"),
      ],
    ] as const) {
      let calls = 0;
      const cf = mkClient(async () => {
        calls++;
        if (calls === 1) {
          return midBodyErrorResponse(
            new DOMException(
              "The operation was aborted due to timeout",
              "TimeoutError",
            ),
            { status: 404 },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            result: label === "secretList" ? [] : { bindings: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const err = await run(cf).then(
        () => null,
        (e: unknown) => e,
      );
      expect(calls, label).toBe(1);
      expect(err, label).toBeInstanceOf(CfError);
      expect((err as CfError).status, label).toBe(404);
      expect((err as CfError).method, label).toBe("GET");
      expect((err as CfError).cfMessage, label).toBe("network: TimeoutError");
    }
  });

  it("retries GET and POST on 429 or 502 with a broken error body and succeeds on attempt 2", async () => {
    for (const status of [429, 502] as const) {
      let getCalls = 0;
      const getCf = mkClient(async () => {
        getCalls++;
        if (getCalls === 1) {
          return midBodyErrorResponse(
            new DOMException(
              "The operation was aborted due to timeout",
              "TimeoutError",
            ),
            { status },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            result: { id: "tok-retry", status: "active" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      await expect(getCf.tokenVerify()).resolves.toEqual({
        id: "tok-retry",
        status: "active",
      });
      expect(getCalls, `GET ${status}`).toBe(2);

      let postCalls = 0;
      const postCf = mkClient(async () => {
        postCalls++;
        if (postCalls === 1) {
          return midBodyErrorResponse(
            new DOMException(
              "The operation was aborted due to timeout",
              "TimeoutError",
            ),
            { status },
          );
        }
        return new Response(
          JSON.stringify({ success: true, result: { uuid: "db-uuid-1" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      await expect(postCf.d1Create("test-db")).resolves.toBe("db-uuid-1");
      expect(postCalls, `POST ${status}`).toBe(2);
    }
  });

  it("preserves 429 or 502 when all 3 attempts fail with a broken error body", async () => {
    for (const status of [429, 502] as const) {
      for (const [method, run] of [
        ["GET", (cf: ReturnType<typeof cfClient>) => cf.tokenVerify()],
        ["POST", (cf: ReturnType<typeof cfClient>) => cf.d1Create("test-db")],
      ] as const) {
        let calls = 0;
        const cf = mkClient(async () => {
          calls++;
          return midBodyErrorResponse(
            new DOMException(
              "The operation was aborted due to timeout",
              "TimeoutError",
            ),
            { status },
          );
        });

        const err = await run(cf).then(
          () => null,
          (e: unknown) => e,
        );
        expect(calls, `${method} ${status}`).toBe(3);
        expect(err, `${method} ${status}`).toBeInstanceOf(CfError);
        expect((err as CfError).status, `${method} ${status}`).toBe(status);
        expect((err as CfError).method, `${method} ${status}`).toBe(method);
        expect((err as CfError).cfMessage, `${method} ${status}`).toBe(
          "network: TimeoutError",
        );
      }
    }
  });
});
