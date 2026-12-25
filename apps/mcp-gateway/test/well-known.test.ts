import { describe, expect, it, vi } from "vitest";
import { call, makeEnv, ORIGIN, RESOURCE } from "./helpers.js";

describe("directory verification .well-known routes", () => {
  describe("GET/HEAD /.well-known/openai-apps-challenge", () => {
    it("returns 404 when OPENAI_APPS_CHALLENGE is unset or whitespace-only", async () => {
      for (const value of [undefined, "", "   ", "\n\t  "]) {
        const env = makeEnv({ OPENAI_APPS_CHALLENGE: value });
        const getRes = await call(
          env,
          new Request(`${ORIGIN}/.well-known/openai-apps-challenge`),
        );
        expect(getRes.status).toBe(404);
        expect(getRes.headers.get("location")).toBeNull();

        const headRes = await call(
          env,
          new Request(`${ORIGIN}/.well-known/openai-apps-challenge`, {
            method: "HEAD",
          }),
        );
        expect(headRes.status).toBe(404);
        expect(await headRes.text()).toBe("");
      }
    });

    it("serves the exact trimmed plain-text token with security headers and no auth or redirects", async () => {
      const env = makeEnv({
        OPENAI_APPS_CHALLENGE: "  openai-verify-token-abc123 \n",
      });
      const res = await call(
        env,
        new Request(`${ORIGIN}/.well-known/openai-apps-challenge`),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await res.text()).toBe("openai-verify-token-abc123");
    });

    it("supports HEAD when configured", async () => {
      const env = makeEnv({
        OPENAI_APPS_CHALLENGE: "openai-verify-token-abc123",
      });
      const res = await call(
        env,
        new Request(`${ORIGIN}/.well-known/openai-apps-challenge`, {
          method: "HEAD",
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await res.text()).toBe("");
    });

    it.each(["POST", "PUT", "DELETE", "PATCH", "OPTIONS"])(
      "rejects %s with 405 and Allow: GET, HEAD",
      async (method) => {
        const env = makeEnv({
          OPENAI_APPS_CHALLENGE: "openai-verify-token-abc123",
        });
        const res = await call(
          env,
          new Request(`${ORIGIN}/.well-known/openai-apps-challenge`, {
            method,
          }),
        );
        expect(res.status).toBe(405);
        expect(res.headers.get("allow")).toBe("GET, HEAD");
      },
    );
  });

  describe("GET/HEAD /.well-known/google-connected-apps", () => {
    it("returns 404 when GOOGLE_CONNECTED_APPS_CHALLENGE is unset or whitespace-only", async () => {
      for (const value of [undefined, "", "   ", "\n\t  "]) {
        const env = makeEnv({ GOOGLE_CONNECTED_APPS_CHALLENGE: value });
        const getRes = await call(
          env,
          new Request(`${ORIGIN}/.well-known/google-connected-apps`),
        );
        expect(getRes.status).toBe(404);
        expect(getRes.headers.get("location")).toBeNull();

        const headRes = await call(
          env,
          new Request(`${ORIGIN}/.well-known/google-connected-apps`, {
            method: "HEAD",
          }),
        );
        expect(headRes.status).toBe(404);
        expect(await headRes.text()).toBe("");
      }
    });

    it("serves the exact trimmed valid JSON with security headers and no auth or redirects", async () => {
      const payload = '{"app_id":"oa-connector","verification":"g-token-987"}';
      const env = makeEnv({
        GOOGLE_CONNECTED_APPS_CHALLENGE: `  ${payload}\n`,
      });
      const res = await call(
        env,
        new Request(`${ORIGIN}/.well-known/google-connected-apps`),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("content-type")).toBe(
        "application/json; charset=utf-8",
      );
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await res.text()).toBe(payload);
    });

    it("supports HEAD when configured with valid JSON", async () => {
      const env = makeEnv({
        GOOGLE_CONNECTED_APPS_CHALLENGE: '{"verified":true}',
      });
      const res = await call(
        env,
        new Request(`${ORIGIN}/.well-known/google-connected-apps`, {
          method: "HEAD",
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(
        "application/json; charset=utf-8",
      );
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await res.text()).toBe("");
    });

    it("fails closed with 404 and logs a safe error without leaking the secret when JSON is invalid", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const secret = "{not-valid-json-super-secret-value";
        const env = makeEnv({ GOOGLE_CONNECTED_APPS_CHALLENGE: secret });
        const res = await call(
          env,
          new Request(`${ORIGIN}/.well-known/google-connected-apps`),
        );
        expect(res.status).toBe(404);
        expect(errSpy).toHaveBeenCalledTimes(1);
        const logged = errSpy.mock.calls.flat().join(" ");
        expect(logged).toContain("invalid_google_connected_apps_json");
        expect(logged).not.toContain(secret);
      } finally {
        errSpy.mockRestore();
      }
    });

    it.each(['"raw-token"', "12345", "true", "null", '["token"]'])(
      "fails closed with 404 on GET and HEAD for non-object JSON payload %s without leaking it",
      async (payload) => {
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const env = makeEnv({ GOOGLE_CONNECTED_APPS_CHALLENGE: payload });
          for (const method of ["GET", "HEAD"] as const) {
            errSpy.mockClear();
            const res = await call(
              env,
              new Request(`${ORIGIN}/.well-known/google-connected-apps`, {
                method,
              }),
            );
            expect(res.status).toBe(404);
            if (method === "HEAD") expect(await res.text()).toBe("");
            expect(errSpy).toHaveBeenCalledTimes(1);
            const logged = errSpy.mock.calls.flat().join(" ");
            expect(logged).toContain("invalid_google_connected_apps_json");
            expect(logged).not.toContain(payload);
          }
        } finally {
          errSpy.mockRestore();
        }
      },
    );

    it.each(["POST", "PUT", "DELETE", "PATCH", "OPTIONS"])(
      "rejects %s with 405 and Allow: GET, HEAD",
      async (method) => {
        const env = makeEnv({
          GOOGLE_CONNECTED_APPS_CHALLENGE: '{"verified":true}',
        });
        const res = await call(
          env,
          new Request(`${ORIGIN}/.well-known/google-connected-apps`, {
            method,
          }),
        );
        expect(res.status).toBe(405);
        expect(res.headers.get("allow")).toBe("GET, HEAD");
      },
    );
  });

  it("leaves existing OAuth /.well-known metadata routes unchanged", async () => {
    const env = makeEnv({
      OPENAI_APPS_CHALLENGE: "openai-token",
      GOOGLE_CONNECTED_APPS_CHALLENGE: '{"verified":true}',
    });
    const prm = await call(
      env,
      new Request(`${ORIGIN}/.well-known/oauth-protected-resource`),
    );
    expect(prm.status).toBe(200);
    expect(await prm.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: [ORIGIN],
      bearer_methods_supported: ["header"],
      resource_name: "Open Artifacts",
    });

    const asm = await call(
      env,
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
    );
    expect(asm.status).toBe(200);
    expect(await asm.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
    });
  });
});
