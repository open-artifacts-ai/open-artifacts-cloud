// The target lists of a release (cloud #642, #729): release.yml asks which
// Workers a commit's staging and prod deploys take. No timers, sleeps or
// polling loops.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const FULL =
  "platform-db,auth-broker,directory-broker,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler";
export const FULL_BILLING =
  "platform-db,auth-broker,directory-broker,billing,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler";
const PRICE_RE = /^price_[A-Za-z0-9]{1,255}$/;
const STRIPE_PRICE_KEYS = [
  "stripe_price_solo_monthly",
  "stripe_price_solo_yearly",
  "stripe_price_team",
  "stripe_price_team_yearly",
  "stripe_price_business",
  "stripe_price_business_yearly",
] as const;

export function oneLine(s: string, max = 300): string {
  return [...s]
    .map((c) => (c.charCodeAt(0) < 32 || c === "\x7f" ? " " : c))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Returns FULL_BILLING when all 6 Stripe prices are configured in hosted JSON, else FULL. */
export function resolveTargets(hostedJson: string): string {
  const j = JSON.parse(hostedJson) as Record<string, unknown>;
  let filled = 0;
  for (const k of STRIPE_PRICE_KEYS) {
    const v = j[k];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" || !PRICE_RE.test(v))
      throw new Error(`hosted config: ${k} is not a Stripe price id`);
    filled++;
  }
  if (filled !== 0 && filled !== STRIPE_PRICE_KEYS.length)
    throw new Error("hosted config: the billing prices are only partly filled");
  return filled === STRIPE_PRICE_KEYS.length ? FULL_BILLING : FULL;
}

const flag = (argv: string[], name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? "" : (argv[i + 1] ?? "");
};

function main(argv: string[]) {
  const out = process.env.GITHUB_OUTPUT;
  const emit = (k: string, v: string) => {
    const line = `${k}=${oneLine(v)}\n`;
    process.stdout.write(line);
    if (out) appendFileSync(out, line);
  };
  const cmd = argv[0];

  if (cmd === "targets") {
    const file = flag(argv, "hosted-file");
    if (!file) throw new Error("--hosted-file is required");
    const targets = resolveTargets(readFileSync(file, "utf8"));
    emit("targets", targets);
    return;
  }

  throw new Error("usage: cloud-release.ts targets --hosted-file <file>");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`cloud-release: ${(e as Error).message}`);
    process.exit(1);
  }
}
