// Only run the smoke. The server already recorded this attempt's installs.
// The signed finish releases them, or the staging scheduler expires the lease.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { smokeDir } from "../src/smoke.ts";

const [cmd] = process.argv.slice(2);
const env = process.env;
const pkg = join(import.meta.dirname, "..");

async function main(): Promise<number> {
  if (cmd !== undefined) {
    console.error(`smoke: unknown command ${cmd}`);
    return 2;
  }
  // One private directory for this run.
  env.REDLINE_SMOKE_DIR = smokeDir(env);
  const code = await new Promise<number>((resolve) => {
    const child = spawn(
      join(pkg, "node_modules", ".bin", "vitest"),
      ["run", "-c", "vitest.smoke.config.ts"],
      { cwd: pkg, stdio: "inherit", env },
    );
    child.on("error", () => resolve(1));
    child.on("exit", (c, sig) => resolve(sig ? 1 : (c ?? 1)));
  });
  return code;
}

main().then(
  (c) => {
    process.exitCode = c;
  },
  (e) => {
    console.error(`smoke: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);
