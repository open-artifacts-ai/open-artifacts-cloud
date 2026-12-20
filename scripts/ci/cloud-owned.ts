import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

// overlay.sh leaves PUBLIC_PIN behind and rejects collisions with tracked
// public files. Only the merged lockfile replaces a tracked file there.
export function cloudFiles(root: string, prefix = ""): string[] {
  const args = ["-C", root, "ls-files", "-z"];
  if (!existsSync(join(root, "PUBLIC_PIN")))
    args.push("--others", "--exclude-standard");
  return execFileSync("git", args, { encoding: "utf8" })
    .split("\0")
    .filter(
      (f) =>
        f.length > 0 &&
        f.startsWith(prefix) &&
        !/(^|\/)(node_modules|dist|\.turbo|\.wrangler|coverage)\//.test(f),
    );
}
