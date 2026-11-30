import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  dispatchRedlineCheck,
  type Exec,
  FULL,
  FULL_BILLING,
  fresh,
  ISSUE_TITLE,
  isNewer,
  report,
  resolveTag,
  resolveTargets,
} from "./cloud-release.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const REPO = "open-artifacts-ai/open-artifacts-cloud";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

describe("cloud-release.ts", () => {
  describe("resolveTag", () => {
    it("accepts a valid redline-staging display title or direct tag", () => {
      expect(resolveTag({ title: "redline-staging v0.294.1" })).toBe(
        "v0.294.1",
      );
      expect(resolveTag({ tag: "v1.2.3" })).toBe("v1.2.3");
    });

    it("fails closed on malformed titles, tags, or passing both/neither", () => {
      for (const bad of [
        {},
        { title: "redline-staging v1.2.3", tag: "v1.2.3" },
        { title: "redline-nightly v1.2.3" },
        { title: "redline-staging v1.2.3-rc.1" },
        { title: "redline-staging v1.2.3\nredline-staging v9.9.9" },
        { tag: "v1.2" },
        { tag: "v1.2.3-rc.1" },
        { tag: "1.2.3" },
      ]) {
        expect(() => resolveTag(bad), JSON.stringify(bad)).toThrow();
      }
    });
  });

  describe("resolveTargets", () => {
    const allPrices = {
      stripe_price_solo_monthly: "price_1",
      stripe_price_solo_yearly: "price_2",
      stripe_price_team: "price_3",
      stripe_price_team_yearly: "price_4",
      stripe_price_business: "price_5",
      stripe_price_business_yearly: "price_6",
    };

    it("returns FULL_BILLING when all 6 prices are valid and FULL when all are empty", () => {
      expect(resolveTargets(JSON.stringify(allPrices))).toBe(FULL_BILLING);
      expect(resolveTargets(JSON.stringify({}))).toBe(FULL);
      expect(
        resolveTargets(
          JSON.stringify({
            ...allPrices,
            stripe_price_solo_monthly: "",
            stripe_price_solo_yearly: "",
            stripe_price_team: "",
            stripe_price_team_yearly: "",
            stripe_price_business: "",
            stripe_price_business_yearly: "",
          }),
        ),
      ).toBe(FULL);
    });

    it("works against committed staging.json and prod.json", () => {
      const staging = readFileSync(
        join(root, ".github/hosted/staging.json"),
        "utf8",
      );
      const prod = readFileSync(join(root, ".github/hosted/prod.json"), "utf8");
      expect(resolveTargets(staging)).toBe(FULL_BILLING);
      expect(resolveTargets(prod)).toBe(FULL_BILLING);
    });

    it("throws on partial or malformed Stripe price ids", () => {
      expect(() =>
        resolveTargets(
          JSON.stringify({ ...allPrices, stripe_price_team_yearly: "" }),
        ),
      ).toThrow(/partly filled/);
      expect(() =>
        resolveTargets(
          JSON.stringify({ ...allPrices, stripe_price_team: "bad_123" }),
        ),
      ).toThrow(/not a Stripe price id/);
    });
  });

  describe("dispatchRedlineCheck", () => {
    const mkExec = (o: {
      latest?: string;
      latestErr?: boolean;
      runs?: unknown[];
      runsErr?: boolean;
    }): Exec => {
      return (_c, args) => {
        const p = args.at(-1) ?? "";
        if (p.endsWith("/releases/latest")) {
          if (o.latestErr) return { code: 1, stdout: "", stderr: "HTTP 500" };
          return { code: 0, stdout: `${o.latest ?? "v0.294.1"}\n`, stderr: "" };
        }
        if (p.includes("/actions/workflows/redline-staging.yml/runs")) {
          if (o.runsErr) return { code: 1, stdout: "", stderr: "HTTP 500" };
          return {
            code: 0,
            stdout: JSON.stringify({ workflow_runs: o.runs ?? [] }),
            stderr: "",
          };
        }
        return { code: 1, stdout: "", stderr: `unexpected ${p}` };
      };
    };

    it("returns go=true when tag is latest and no redline-staging dispatch exists", () => {
      expect(
        dispatchRedlineCheck({
          exec: mkExec({
            latest: "v0.294.1",
            runs: [{ id: 1, display_title: "redline-staging v0.294.0" }],
          }),
          repo: REPO,
          tag: "v0.294.1",
        }),
      ).toEqual({ go: true });
    });

    it("returns go=false when superseded by a newer release", () => {
      expect(
        dispatchRedlineCheck({
          exec: mkExec({ latest: "v0.295.0" }),
          repo: REPO,
          tag: "v0.294.1",
        }),
      ).toEqual({ go: false, why: "superseded by v0.295.0" });
    });

    it("returns go=false when redline-staging already exists for the tag in any state", () => {
      expect(
        dispatchRedlineCheck({
          exec: mkExec({
            latest: "v0.294.1",
            runs: [{ id: 9, display_title: "redline-staging v0.294.1" }],
          }),
          repo: REPO,
          tag: "v0.294.1",
        }),
      ).toEqual({
        go: false,
        why: "redline-staging already exists for v0.294.1",
      });
    });

    it("fails closed on API errors or malformed output", () => {
      expect(() =>
        dispatchRedlineCheck({
          exec: mkExec({ latestErr: true }),
          repo: REPO,
          tag: "v0.294.1",
        }),
      ).toThrow();
      expect(() =>
        dispatchRedlineCheck({
          exec: mkExec({ runsErr: true }),
          repo: REPO,
          tag: "v0.294.1",
        }),
      ).toThrow();
      expect(() =>
        dispatchRedlineCheck({
          exec: mkExec({ latest: "not-a-tag" }),
          repo: REPO,
          tag: "v0.294.1",
        }),
      ).toThrow();
    });
  });

  describe("fresh", () => {
    const mkExec = (runs: unknown[]): Exec => {
      return () => ({
        code: 0,
        stdout: JSON.stringify({ workflow_runs: runs }),
        stderr: "",
      });
    };

    const run = (id: number, head_sha: string, created_at: string) => ({
      id,
      display_title: "redline-staging v0.294.1",
      status: "completed",
      conclusion: "success",
      event: "workflow_dispatch",
      head_branch: "main",
      head_sha,
      created_at,
      head_repository: { full_name: REPO },
    });

    it("returns go=true when this headSha matches the newest green dispatched run", () => {
      expect(
        fresh({
          exec: mkExec([
            run(1, SHA_A, "2026-11-30T01:00:00Z"),
            run(2, SHA_B, "2026-11-30T02:00:00Z"),
          ]),
          repo: REPO,
          tag: "v0.294.1",
          headSha: SHA_B,
        }),
      ).toEqual({ run: 2, go: true });
    });

    it("returns go=false when a newer green run exists for a different headSha", () => {
      expect(
        fresh({
          exec: mkExec([
            run(1, SHA_A, "2026-11-30T01:00:00Z"),
            run(2, SHA_B, "2026-11-30T02:00:00Z"),
          ]),
          repo: REPO,
          tag: "v0.294.1",
          headSha: SHA_A,
        }),
      ).toEqual({ run: 2, go: false });
    });

    it("throws when no matching run exists", () => {
      expect(() =>
        fresh({
          exec: mkExec([]),
          repo: REPO,
          tag: "v0.294.1",
          headSha: SHA_A,
        }),
      ).toThrow(/no green redline-staging run/);
    });
  });

  describe("isNewer", () => {
    it("compares semver correctly", () => {
      expect(isNewer("v0.295.0", "v0.294.1")).toBe(true);
      expect(isNewer("v0.294.2", "v0.294.1")).toBe(true);
      expect(isNewer("v1.0.0", "v0.999.999")).toBe(true);
      expect(isNewer("v0.294.1", "v0.294.1")).toBe(false);
      expect(isNewer("v0.294.0", "v0.294.1")).toBe(false);
    });
  });

  describe("report", () => {
    const mkExec = (issues: { number: number; title: string }[] = []) => {
      const calls: string[][] = [];
      const exec: Exec = (_c, args) => {
        calls.push(args);
        if (args[0] === "issue" && args[1] === "list")
          return { code: 0, stdout: JSON.stringify(issues), stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      };
      return { calls, exec };
    };

    it("ignores cancelled runs and neutral skips without calling gh", () => {
      for (const c of [
        { gateResult: "cancelled", deployResult: "skipped", deployed: "" },
        { gateResult: "success", deployResult: "cancelled", deployed: "" },
        { gateResult: "success", deployResult: "success", deployed: "false" },
        { gateResult: "skipped", deployResult: "skipped", deployed: "" },
      ]) {
        const { calls, exec } = mkExec();
        expect(
          report({
            exec,
            repo: REPO,
            tag: "v0.294.1",
            run: "https://github.com/o/r/actions/runs/1",
            ...c,
          }),
        ).toEqual({ action: "none" });
        expect(calls).toEqual([]);
      }
    });

    it("opens a blocker issue on failure when none is open, comments when one exists", () => {
      const first = mkExec([]);
      expect(
        report({
          exec: first.exec,
          repo: REPO,
          tag: "v0.294.1",
          gateResult: "failure",
          deployResult: "skipped",
          deployed: "",
          run: "https://github.com/o/r/actions/runs/1",
        }),
      ).toEqual({ action: "opened" });
      expect(first.calls[1]).toContain("create");
      expect(first.calls[1]).toContain(ISSUE_TITLE);

      const second = mkExec([{ number: 77, title: ISSUE_TITLE }]);
      expect(
        report({
          exec: second.exec,
          repo: REPO,
          tag: "v0.294.1",
          gateResult: "success",
          deployResult: "timed_out",
          deployed: "true",
          run: "https://github.com/o/r/actions/runs/2",
        }),
      ).toEqual({ action: "commented", issue: 77 });
      expect(second.calls[1]).toContain("comment");
      expect(second.calls[1]).toContain("77");
    });

    it("closes open blocker issues when deploy succeeded", () => {
      const { calls, exec } = mkExec([
        { number: 77, title: ISSUE_TITLE },
        { number: 78, title: "Prod release chain failed: v0.294.0" },
        { number: 79, title: "unrelated blocker" },
      ]);
      expect(
        report({
          exec,
          repo: REPO,
          tag: "v0.294.1",
          gateResult: "success",
          deployResult: "success",
          deployed: "true",
          run: "https://github.com/o/r/actions/runs/3",
        }),
      ).toEqual({ action: "closed", issues: [77, 78] });
      expect(calls.filter((c) => c[1] === "close")).toHaveLength(2);
    });
  });
});
