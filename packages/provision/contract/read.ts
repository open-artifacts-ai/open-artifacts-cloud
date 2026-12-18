// Node-only. Neither the preflight nor the suites load the proposed reader.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HOSTED_CONTRACT_MAX_BYTES,
  type HostedContract,
  parseHostedContract,
} from "./schema.ts";

export const CONTRACT_PATH = "contracts/hosted.v1.json";
export const LEGACY_SHA = "ddd0e598298396b7895ac1a9f568af0300334052";
export const ROOT = join(import.meta.dirname, "../../..");

// The last pre-contract release (v0.530.0) is the direct parent of the
// additive export in open-artifacts@464703b1527901c7310c82b5bf837b879a64ab06.
// Keep that exact, generated file as the bootstrap and exemption reference.
export const bootstrap = parseHostedContract(
  readFileSync(join(import.meta.dirname, "hosted.v1.json"), "utf8"),
);

export function readPin(
  root: string,
  sha?: string,
): {
  data: HostedContract;
  legacy: boolean;
} {
  const dir = lstatSync(join(root, "contracts"), { throwIfNoEntry: false });
  if (!dir) {
    const legacy =
      sha === undefined
        ? JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
            .version === "0.530.0"
        : sha === LEGACY_SHA;
    if (legacy) return { data: bootstrap, legacy: true };
    throw new Error("Missing required hosted contract");
  }
  if (!dir.isDirectory()) throw new Error("Expected a contracts directory");
  const path = join(root, CONTRACT_PATH);
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    (info.mode & 0o111) !== 0 ||
    info.size > HOSTED_CONTRACT_MAX_BYTES
  )
    throw new Error(
      "Expected a bounded, non-executable regular hosted contract",
    );
  return {
    data: parseHostedContract(
      new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)),
    ),
    legacy: false,
  };
}

let pinned: ReturnType<typeof readPin> | undefined;
export const pinnedContract = () => (pinned ??= readPin(ROOT));
