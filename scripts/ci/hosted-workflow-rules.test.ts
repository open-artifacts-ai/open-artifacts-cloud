// Hosted workflow rules. Split out of scripts/check-ci.test.ts (#1056): these
// read hosted workflows and files, so they live and run with the hosted paths.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const RESERVED_GITHUB_SECRET_REF =
  /\bsecrets\s*(?:\.\s*(GITHUB_[A-Z0-9_]*)|\[\s*['"](GITHUB_[^'"]*)['"]\s*\])/gi;

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      collectStrings(v, out);
    }
  }
}

function findReservedGithubSecretRefs(yamlText: string): string[] {
  const texts = [yamlText];
  const parsed = parse(yamlText);
  collectStrings(parsed, texts);
  const forbidden = new Set<string>();
  for (const text of texts) {
    for (const m of text.matchAll(RESERVED_GITHUB_SECRET_REF)) {
      const name = (m[1] ?? m[2] ?? "").toUpperCase();
      if (name !== "GITHUB_TOKEN") forbidden.add(m[0]);
    }
  }
  return [...forbidden];
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

// W9b (design 10.1): install writes are the Provisioning API's. The
// hosted-ops workflow, the CLI's write commands and the laptop red-line
// scripts stay gone, and no workflow names their secrets again.
describe("W9b: the retired hosted writes stay retired", () => {
  const RETIRED_FILES = [
    ".github/workflows/hosted-ops.yml",
    "scripts/ci/hosted-ops-workflow.test.ts",
    "scripts/ci/hosted-turnstile-keys.sh",
    "scripts/hosted/src/ci-args.ts",
    "scripts/hosted/src/redline-creds.ts",
    "scripts/ops/redline-deploy.sh",
    "tests/redline/src/prod-clean-cli.ts",
  ];
  const workflows = readdirSync(join(root, ".github/workflows")).filter((f) =>
    /\.ya?ml$/.test(f),
  );

  it("the retired files do not exist", () => {
    for (const f of RETIRED_FILES)
      expect(existsSync(join(root, f)), f).toBe(false);
  });

  it("no workflow names a retired file, target or secret", () => {
    const banned =
      /hosted-ops|ci-args|redline-creds|redline-deploy|hosted-turnstile-keys|prod-clean-cli|inventory-key|INVENTORY_KEY|secrets\.REDLINE_RL_|CREATE_OWNER_EMAIL|TURNSTILE_KEYS/;
    // The allowed matches: R26's own API path (ROUTES.R26), called by the
    // staging test workflows through the Provisioning API, not the retired
    // CLI command. Only that exact quoted path in those two files.
    const R26_PATH = '"/v1/installs/$id/redline-creds"';
    const R26_WORKFLOWS = new Set([
      "staging-test-member.yml",
      "staging-test-install.yml",
    ]);
    for (const f of workflows) {
      const text = read(`.github/workflows/${f}`);
      expect(
        R26_WORKFLOWS.has(f) ? text.split(R26_PATH).join('"R26"') : text,
        f,
      ).not.toMatch(banned);
    }
    for (const f of R26_WORKFLOWS)
      expect(read(`.github/workflows/${f}`), f).toContain(R26_PATH);
  });

  // The CLI's own command lists are checked in scripts/hosted/test/cli.test.ts,
  // which moves with the CLI to the hosted repo (#1056).

  // The root `oa:hosted` script lives in the public package.json, which the
  // split deletes (F1), and this repo ships no root package.json. The CLI is
  // run through its workspace package, which works before and after the split.
  it("every hosted CLI call in a workflow is a kept command, run through the workspace package", () => {
    for (const f of workflows) {
      const text = read(`.github/workflows/${f}`);
      expect(text, f).not.toMatch(/\bpnpm\b[^\n]*\boa:hosted\b/);
      for (const [, cmd] of text.matchAll(
        /--filter @oa\/hosted start\s+(?:"\$\{[^}]*\}"|([a-z-]+))/g,
      )) {
        expect(
          [
            "status",
            "publish-release",
            "publish-floor",
            "clean-partial",
            "backfill-optout-key",
            "backfill-byok-key",
          ],
          `${f}: ${cmd}`,
        ).toContain(cmd ?? "(argv)");
        if (cmd === "clean-partial")
          expect(f, `${f}: ${cmd}`).toBe("hosted-publish.yml");
        if (cmd === "publish-release")
          expect(
            ["hosted-publish.yml", "release.yml"],
            `${f}: ${cmd}`,
          ).toContain(f);
      }
    }
  });

  // GitHub Actions reserves the GITHUB_ prefix for built-in secrets and rejects
  // creating any repository or Environment secret whose name starts with it.
  it("no workflow references a reserved secrets.GITHUB_* name other than secrets.GITHUB_TOKEN", () => {
    for (const f of workflows) {
      expect(
        findReservedGithubSecretRefs(read(`.github/workflows/${f}`)),
        f,
      ).toEqual([]);
    }
  });

  it("reserved GITHUB_ secret guard catches dot, spaced-bracket, mixed-case, and YAML-escaped references while allowing GITHUB_TOKEN", () => {
    const sample = [
      "env:",
      `  OK_TOKEN: \${{ secrets.GITHUB_TOKEN }}`,
      `  OK_BRACKET_TOKEN: \${{ secrets[ 'GITHUB_TOKEN' ] }}`,
      `  OK_CONNECTOR: \${{ secrets.CONNECTOR_GITHUB_CLIENT_ID }}`,
      `  BAD_DOT: \${{ secrets.GITHUB_BAD }}`,
      `  BAD_BRACKET: \${{ secrets[ 'GiThUb_BAD' ] }}`,
      `  BAD_ESCAPED: '\${{ secrets[''GITHUB_BAD''] }}'`,
    ].join("\n");
    expect(findReservedGithubSecretRefs(sample)).toEqual([
      "secrets.GITHUB_BAD",
      "secrets[ 'GiThUb_BAD' ]",
      "secrets['GITHUB_BAD']",
    ]);
  });
});
