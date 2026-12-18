// Shared by Actions, the smoke runner and staging-test-member. No token,
// body, origin or raw edge id reaches a log or an exception.
import { createHash } from "node:crypto";

export const HOOK_BUDGET = 90_000;
const delays = [3000, 6000, 12000, 24000, 30000];
export type ExpectedHook = {
  app: string;
  installId: string;
  version: string;
  runId: string;
};
type Io = {
  fetch: typeof fetch;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  pace?: (app: string, deadline: number) => Promise<unknown>;
  record?: (line: string) => void;
};

export async function proveStagingHook(
  expected: ExpectedHook,
  key: string,
  io: Io,
  within = HOOK_BUDGET,
) {
  const { app, installId, version, runId } = expected;
  if (
    !/^https:\/\/rl-[a-z0-9-]+\.open-artifacts-staging\.app$/.test(app) ||
    !/^i[a-z0-9]{11}$/.test(installId) ||
    !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version) ||
    !key
  )
    throw new Error("invalid staging hook target");
  const start = io.now(),
    deadline = start + within;
  let sends = 0,
    edge = "unknown",
    result = "unverified";
  const request = async (path: string, init: RequestInit = {}) => {
    const left = deadline - io.now();
    if (left <= 0) throw new Error("deadline exhausted");
    const res = await io.fetch(app + path, {
      ...init,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(Math.ceil(left)),
    });
    if (res.redirected || (res.url && res.url !== app + path))
      throw new Error("unexpected origin");
    const ray = res.headers.get("cf-ray");
    if (ray) edge = createHash("sha256").update(ray).digest("hex").slice(0, 12);
    return res;
  };
  try {
    for (;;) {
      // Verify again after each wait. Never send a bearer when the route has moved.
      result = "hook budget exhausted";
      await io.pace?.(app, deadline);
      result = "identity or health check failed";
      const health = await request("/healthz");
      const h = (await health.json()) as {
        ok?: unknown;
        testHooks?: unknown;
        version?: unknown;
        installId?: unknown;
      };
      if (
        health.status !== 200 ||
        h?.ok !== true ||
        h.testHooks !== true ||
        h.installId !== installId ||
        h.version !== version
      )
        throw new Error(result);
      result = "probe transport failed";
      sends++;
      const res = await request("/__test/session", {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: "{}",
      });
      const text = await res.text();
      result = "unexpected hook response";
      if (res.status !== 404 || io.now() >= deadline) throw new Error(result);
      const body = text ? JSON.parse(text) : null;
      const err = body?.error;
      if (err?.details?.reason === "bad_input" && err.code === "not_found") {
        result = "bad_input";
        return;
      }
      result = "explicit hook refusal";
      if (text && (err?.code !== "not_found" || err.details !== undefined))
        throw new Error(result);
      result = "ambiguous 404 persisted";
      const delay = delays[sends - 1];
      if (delay === undefined || io.now() + delay >= deadline)
        throw new Error(result);
      await io.wait(delay);
    }
  } catch {
    throw new Error(
      `the new hook key was not accepted within ${Math.round(within / 1000)} s of R26 (${result}, waited ${((io.now() - start) / 1000).toFixed(1)} s, ${sends} key check${sends === 1 ? "" : "s"} sent)`,
    );
  } finally {
    io.record?.(
      JSON.stringify({
        event: "fixture_hook",
        run: /^[a-zA-Z0-9_-]{1,64}$/.test(runId) ? runId : "unknown",
        edge,
        result,
        attempts: sends,
        elapsedMs: io.now() - start,
        budgetMs: within,
      }),
    );
  }
}
