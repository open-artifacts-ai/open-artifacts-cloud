// A personal Gmail sign-up end to end on fake-cf: the vars the sign-up page
// stores (create.ts signupVars, AUTH_DOMAINS empty), the provisioner's
// recheck and create, the config the install is uploaded with, then the
// server's own auth config and admission over its real schema. The owner
// must be able to sign in; nobody else may.
//
// Needs a public checkout that includes selfserve/google-no-domains (Google
// sign-in with no AUTH_DOMAINS): the server refuses an empty AUTH_DOMAINS
// before it.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { HOSTED_DOMAINS, NAMESPACES } from "@oa/provision";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_PUBKEY } from "../../../../packages/provision/test/fixtures/release.js";
import { signupVars } from "../../../provisioning/src/routes/create.js";
import { runCreate } from "../../src/workflow.js";
import {
  ENV,
  event,
  seedCreate,
  stepRunner,
  type World,
  world,
} from "./world.js";

vi.mock(
  "../../../../packages/provision/src/internal/gates.js",
  async (orig) => ({
    ...(await orig<
      typeof import("../../../../packages/provision/src/internal/gates.js")
    >()),
    get RELEASE_PUBKEY() {
      return { staging: TEST_PUBKEY, prod: TEST_PUBKEY };
    },
  }),
);

const OWNER = "someone.personal@gmail.com";
let w: World;
beforeEach(async () => {
  w = await world();
});

describe("Gmail sign-up: the owner can sign in", () => {
  it("create succeeds with no AUTH_DOMAINS and the uploaded config admits only the owner", async () => {
    // What create.ts stores for a personal Gmail account (ss.hd is null).
    const vars = JSON.parse(
      signupVars(
        { providers: ["google", "email"], domains: [] },
        "trial",
        false,
      ),
    ) as Record<string, string>;
    expect(vars).toMatchObject({
      AUTH_PROVIDERS: "google,email",
      AUTH_DOMAINS: "",
    });

    const s = seedCreate(w, {
      slug: "gmailowner",
      source: "self-serve",
      tier: "trial",
      vars,
      email: OWNER,
    });
    const r = stepRunner(w.clock);
    await runCreate(w.ctx, event(s.jobId), r.step);
    expect(w.job(s.jobId)).toMatchObject({ status: "done" });

    // The install as uploaded: its plain bindings are the server's env.
    const script = w.fake.script(NAMESPACES[ENV], `oa-s-${s.installId}`);
    const bindings = script?.metadata.bindings as {
      name: string;
      type: string;
      text?: string;
    }[];
    const plain = Object.fromEntries(
      bindings
        .filter((b) => b.type === "plain_text")
        .map((b) => [b.name, b.text as string]),
    );
    expect(plain).toMatchObject({
      AUTH_PROVIDERS: "google,email",
      AUTH_DOMAIN_JOIN: "invite",
      OWNER_EMAIL: OWNER,
      AUTH_BROKER_URL: `https://auth.${HOSTED_DOMAINS[ENV].app}`,
    });
    expect(plain.AUTH_DOMAINS ?? "").toBe("");

    // Hand the actual upload to an isolated Worker pool. Never load the
    // server, its Durable Objects, or an SDK shim in this Node process.
    const cli = fileURLToPath(
      new URL("vitest.mjs", import.meta.resolve("vitest/package.json")),
    );
    execFileSync(
      process.execPath,
      [cli, "run", "-c", "vitest.gmail.config.ts"],
      {
        stdio: "inherit",
        timeout: 55_000,
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env: {
          ...process.env,
          GMAIL_FIXTURE: JSON.stringify(plain),
          GMAIL_KEY: generateKeyPairSync("ed25519")
            .privateKey.export({ type: "pkcs8", format: "der" })
            .toString("base64url"),
        },
      },
    );
  });
});
