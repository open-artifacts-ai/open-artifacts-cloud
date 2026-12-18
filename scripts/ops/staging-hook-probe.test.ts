import { expect, it } from "vitest";
import { proveStagingHook } from "./staging-hook-probe.ts";

const app = "https://rl-b-g2.open-artifacts-staging.app";
const expected = {
  app,
  version: "0.519.0",
  installId: "iaaaaaaaaaaa",
  runId: "4242-1",
};
const raw = "sensitive-edge-id";
const good = () =>
  Response.json(
    { error: { code: "not_found", details: { reason: "bad_input" } } },
    { status: 404, headers: { "cf-ray": raw } },
  );
function runner(
  answers: (() => Response)[],
  health: Record<string, unknown> = {},
) {
  let time = 0,
    claims = 0;
  const sends: string[] = [],
    record: string[] = [];
  const io = {
    now: () => time,
    wait: async (ms: number) => {
      time += ms;
    },
    pace: async () => ++claims,
    record: (line: string) => record.push(line),
    fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      if (url === app + "/healthz") {
        expect(init?.headers).toBeUndefined();
        return Response.json({
          ...expected,
          ok: true,
          testHooks: true,
          ...health,
        });
      }
      sends.push(String(url));
      expect(init?.body).toBe("{}");
      expect(init?.method).toBe("POST");
      return answers.shift()?.() ?? new Response(null, { status: 404 });
    },
  };
  return { io, sends, record, claims: () => claims };
}
it("paces ambiguous 404s and records only a hashed edge, run, elapsed and budget", async () => {
  const r = runner([() => new Response(null, { status: 404 }), good]);
  await proveStagingHook(expected, "sensitive-token", r.io);
  expect(r.sends).toEqual([app + "/__test/session", app + "/__test/session"]);
  expect(r.claims()).toBe(2);
  expect(JSON.parse(r.record[0])).toMatchObject({
    run: "4242-1",
    edge: expect.stringMatching(/^[a-f0-9]{12}$/),
    elapsedMs: 3000,
    budgetMs: 90000,
  });
  expect(r.record.join("")).not.toMatch(/sensitive-|Bearer|https:/);
});
it("never sends a credential to an unexpected origin or mismatched identity", async () => {
  for (const field of [
    { ok: false },
    { installId: "wrong" },
    { version: "0.518.9" },
    { testHooks: false },
  ]) {
    const r = runner([good], field);
    await expect(proveStagingHook(expected, "key", r.io)).rejects.toThrow(
      "identity",
    );
    expect(r.sends).toHaveLength(0);
  }
  for (const origin of [
    app + ".invalid",
    app + "/",
    app.replace("staging.", "prod."),
    app.replace("https:", "http:"),
  ]) {
    const r = runner([good]);
    await expect(
      proveStagingHook({ ...expected, app: origin }, "key", r.io),
    ).rejects.toThrow("invalid staging");
    expect(r.claims()).toBe(0);
  }
});
it("never retries explicit refusals, successful writes, transport errors or redirects", async () => {
  for (const answer of [
    () => new Response(null, { status: 200 }),
    () => new Response(null, { status: 307 }),
    () => {
      throw new Error("sensitive-token");
    },
    ...["bad_route", "other", "user_refused"].map(
      (reason) => () =>
        Response.json(
          { error: { code: "not_found", details: { reason } } },
          { status: 404 },
        ),
    ),
  ]) {
    const r = runner([answer, good]);
    await expect(proveStagingHook(expected, "key", r.io)).rejects.toThrow(
      "not accepted",
    );
    expect(r.sends).toHaveLength(1);
    expect(r.io.now()).toBe(0);
    expect(r.record.join("")).not.toContain("sensitive-token");
  }
});
