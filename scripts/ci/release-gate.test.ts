import { describe, expect, it } from "vitest";
import type { Exec } from "./gh-retry.ts";
import {
  commitOk,
  GATE_WORKFLOWS,
  gateRefusal,
  gateRejected,
  isChainProdDeploy,
  isCloudProdDeploy,
  readGate,
  requiredChecks,
} from "./release-gate.ts";

// The gate survives pin-bump-arm.ts (cloud #643, Slice 3B): `land` in
// pin-bump.ts is the only reader now, so these are the rules that keep main
// from moving onto a pin while the previous release is still deploying.

const RULES = JSON.stringify([
  { type: "deletion" },
  {
    type: "required_status_checks",
    parameters: {
      required_status_checks: [
        { context: "CI" },
        { context: "redline-staging" },
      ],
    },
  },
]);
const REQUIRED = ["CI", "redline-staging"];

describe("requiredChecks", () => {
  it("reads the contexts of the required_status_checks rule", () => {
    expect(requiredChecks(RULES)).toEqual(REQUIRED);
  });

  it("joins several rules without duplicates", () => {
    const two = JSON.stringify([
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [{ context: "a" }, { context: "b" }],
        },
      },
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [{ context: "b" }, { context: "c" }],
        },
      },
    ]);
    expect(requiredChecks(two)).toEqual(["a", "b", "c"]);
  });

  it("returns none for no rule, junk, or a non-list", () => {
    expect(requiredChecks("[]")).toEqual([]);
    expect(requiredChecks("not json")).toEqual([]);
    expect(requiredChecks('{"message":"Not Found"}')).toEqual([]);
    expect(requiredChecks('[{"type":"required_status_checks"}]')).toEqual([]);
  });
});

describe("commitOk", () => {
  const bot = "open-artifacts-release[bot]";
  it("accepts a verified commit the bot authored, whoever committed it for the API", () => {
    for (const committer of [bot, "web-flow"])
      expect(commitOk({ author: bot, committer, verified: true })).toBe(true);
  });

  it("refuses an unverified commit, another author, or another committer", () => {
    expect(commitOk({ author: bot, committer: bot, verified: false })).toBe(
      false,
    );
    expect(
      commitOk({ author: "someone", committer: bot, verified: true }),
    ).toBe(false);
    expect(
      commitOk({ author: bot, committer: "someone", verified: true }),
    ).toBe(false);
  });
});

describe("gateRefusal", () => {
  const idle = { busy: [], prodDeployed: true, mainTag: "v0.181.0" };

  it("lets an idle pipeline with main's pin deployed to prod through", () => {
    expect(gateRefusal(idle)).toBeUndefined();
  });

  it("refuses while a gate workflow runs", () => {
    expect(gateRefusal({ ...idle, busy: ["hosted-publish.yml"] })).toMatch(
      /candidate open: hosted-publish.yml/,
    );
  });

  it("lets the next bump through when main's pin was rejected", () => {
    expect(
      gateRefusal({ ...idle, prodDeployed: false, rejected: true }),
    ).toBeUndefined();
    expect(
      gateRefusal({
        ...idle,
        busy: ["redline-staging.yml"],
        prodDeployed: false,
        rejected: true,
      }),
    ).toMatch(/candidate open: redline-staging.yml/);
  });

  it("refuses while main's pin has no prod deploy", () => {
    expect(gateRefusal({ ...idle, prodDeployed: false })).toMatch(
      /v0.181.0 has no successful prod deploy/,
    );
  });
});

describe("gateRejected", () => {
  const T = "v0.246.0";
  const run = (t: string, c: string | null, a: number) => ({ t, c, a });

  it("is the newest run for the tag failing on a rerun", () => {
    expect(
      gateRejected(
        [
          run(`redline-staging ${T}`, "failure", 2),
          run(`redline-staging ${T}`, "success", 1),
        ],
        T,
      ),
    ).toBe(true);
  });

  it("a newer passing run for the tag wins over an older rejection", () => {
    expect(
      gateRejected(
        [
          run(`redline-staging ${T}`, "success", 1),
          run(`redline-staging ${T}`, "failure", 2),
        ],
        T,
      ),
    ).toBe(false);
  });

  it("a first-attempt failure, no run, or a longer tag is not a rejection", () => {
    expect(gateRejected([run(`redline-staging ${T}`, "failure", 1)], T)).toBe(
      false,
    );
    expect(gateRejected([], T)).toBe(false);
    expect(gateRejected([run(`redline-staging ${T}0`, "failure", 2)], T)).toBe(
      false,
    );
  });
});

describe("prod deploy titles", () => {
  it("counts the legacy chain's run of exactly that tag, never a prefix", () => {
    const t = (title: string, tag: string) => isChainProdDeploy(title, tag);
    expect(
      t("deploy-hosted-platform prod v0.183.0 [c43692402507-1]", "v0.183.0"),
    ).toBe(true);
    expect(
      t("deploy-hosted-platform prod v0.184.0 [c43692402507-1]", "v0.18.0"),
    ).toBe(false);
    expect(t("deploy-hosted-platform prod v0.18.0 [c1-1]", "v0.18.0")).toBe(
      true,
    );
    expect(t("deploy-hosted-platform prod v0.18.04 [c1-1]", "v0.18.0")).toBe(
      false,
    );
  });

  it("does not count a run without a chain id, another env, or trailing text", () => {
    const t = (title: string) => isChainProdDeploy(title, "v0.183.0");
    expect(t("deploy-hosted-platform prod v0.183.0")).toBe(false);
    expect(t("deploy-hosted-platform prod v0.183.0 [manual]")).toBe(false);
    expect(t("deploy-hosted-platform prod v0.183.0 [c1-1] extra")).toBe(false);
    expect(t("deploy-hosted-platform staging v0.183.0 [c1-1]")).toBe(false);
    expect(t("deploy-hosted-platform prod v0.183.0 [c1-1")).toBe(false);
  });

  it("recognizes cloud-release-prod.yml deploys by their whole title", () => {
    expect(
      isCloudProdDeploy(
        "cloud-release-prod redline-staging v0.181.0",
        "v0.181.0",
      ),
    ).toBe(true);
    expect(
      isCloudProdDeploy(
        "cloud-release-prod redline-staging v0.181.0 extra",
        "v0.181.0",
      ),
    ).toBe(false);
    expect(
      isCloudProdDeploy(
        "cloud-release-prod redline-staging v0.181.0",
        "v0.181",
      ),
    ).toBe(false);
  });
});

describe("readGate", () => {
  const PIN = `tag=v0.181.0\nsha=${"a".repeat(40)}\n`;

  /** One fake exec: which workflows answer as busy, and the run lists. */
  function fake(
    o: {
      busy?: string;
      prodDeploy?: boolean;
      gateRuns?: { t: string; c: string | null; a: number }[];
      junk?: boolean;
      notFound?: string;
      /** A finished cloud-release-prod run for v0.181.0, and its prod job's success count. */
      cloud?: { jobs: number };
    } = {},
  ) {
    const calls: string[] = [];
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    const exec: Exec = (_cmd, args) => {
      const a = args.join(" ");
      calls.push(a);
      if (o.notFound && a.includes(o.notFound))
        return { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
      if (a.includes("/jobs?filter=latest"))
        return ok(`${o.cloud?.jobs ?? 0}\n`);
      if (o.junk) return a.includes("--jq") ? ok("oops") : ok("");
      const wr = /actions\/workflows\/([\w.-]+)\/runs\?status=(\w+)/.exec(a);
      if (!wr) return { code: 1, stdout: "", stderr: `unexpected ${a}` };
      const [, wf, status] = wr;
      if (status === "queued" || status === "in_progress")
        return ok(wf === o.busy ? "1\n" : "0\n");
      if (wf === "redline-staging.yml")
        return ok(JSON.stringify(o.gateRuns ?? []));
      if (wf === "cloud-release-prod.yml")
        return ok(
          JSON.stringify(
            o.cloud
              ? {
                  n: 1,
                  r: [
                    {
                      id: 501,
                      t: "cloud-release-prod redline-staging v0.181.0",
                    },
                  ],
                }
              : { n: 0, r: [] },
          ),
        );
      // the legacy chain's deploy list
      return ok(
        JSON.stringify({
          n: 1,
          t:
            o.prodDeploy === false
              ? ["deploy-hosted-platform prod v0.180.0 [c1-1]"]
              : ["deploy-hosted-platform prod v0.181.0 [c1-1]"],
        }),
      );
    };
    return { exec, calls };
  }

  it("names the gate workflows, and counts each one queued and in progress", () => {
    expect(GATE_WORKFLOWS).toEqual([
      "hosted-publish.yml",
      "staging-release-chain.yml",
      "deploy-hosted-platform.yml",
      "redline-staging.yml",
      "prod-release-chain.yml",
      "cloud-release-stage.yml",
      "cloud-release-prod.yml",
    ]);
    const { exec, calls } = fake();
    readGate(exec, "o/r", PIN);
    const counts = calls.filter((c) => c.includes("--jq .total_count"));
    expect(counts).toHaveLength(GATE_WORKFLOWS.length * 2);
    for (const c of counts) expect(c).not.toMatch(/[?&]branch=/);
  });

  it("reports a busy workflow, so land waits", () => {
    const gate = readGate(
      fake({ busy: "redline-staging.yml" }).exec,
      "o/r",
      PIN,
    );
    expect(gate.busy).toEqual(["redline-staging.yml"]);
    expect(gateRefusal(gate)).toMatch(/candidate open: redline-staging.yml/);
  });

  it("finds main's pin on prod through the legacy chain's run", () => {
    const gate = readGate(fake().exec, "o/r", PIN);
    expect(gate).toMatchObject({ prodDeployed: true, rejected: false });
    expect(gateRefusal(gate)).toBeUndefined();
  });

  it("counts a cloud-release-prod deploy only when its prod job succeeded", () => {
    expect(
      readGate(fake({ cloud: { jobs: 1 } }).exec, "o/r", PIN).prodDeployed,
    ).toBe(true);
    // the job was skipped (PROD_RELEASE_CHAIN != 'on'): the run never counts,
    // so only the legacy chain's own deploy could still make it true
    expect(
      readGate(fake({ cloud: { jobs: 0 }, prodDeploy: false }).exec, "o/r", PIN)
        .prodDeployed,
    ).toBe(false);
  });

  it("does not read the gate runs when main's pin is on prod", () => {
    const { exec, calls } = fake();
    readGate(exec, "o/r", PIN);
    expect(
      calls.some((c) =>
        c.includes("redline-staging.yml/runs?status=completed"),
      ),
    ).toBe(false);
  });

  it("reads the completed gate runs only when prod lacks main's pin, and sees a spent retry", () => {
    const gate = readGate(
      fake({
        prodDeploy: false,
        gateRuns: [{ t: "redline-staging v0.181.0", c: "failure", a: 2 }],
      }).exec,
      "o/r",
      PIN,
    );
    expect(gate).toMatchObject({ prodDeployed: false, rejected: true });
    expect(gateRefusal(gate)).toBeUndefined();
  });

  it("still waits while the gate for main's pin failed only once", () => {
    const gate = readGate(
      fake({
        prodDeploy: false,
        gateRuns: [{ t: "redline-staging v0.181.0", c: "failure", a: 1 }],
      }).exec,
      "o/r",
      PIN,
    );
    expect(gateRefusal(gate)).toMatch(/no successful prod deploy/);
  });

  it("fails closed on an unreadable pin, an unreadable count, or a 404", () => {
    const { exec } = fake();
    expect(() => readGate(exec, "o/r", "# no tag\n")).toThrow(/no valid tag/);
    expect(() => readGate(fake({ junk: true }).exec, "o/r", PIN)).toThrow(
      /no count for/,
    );
    expect(() =>
      readGate(fake({ notFound: "cloud-release-prod.yml" }).exec, "o/r", PIN),
    ).toThrow(/404/);
  });
});
