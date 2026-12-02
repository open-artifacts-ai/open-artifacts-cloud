// The manual deploy's re-check (design v7, cloud #642): after `deploy-hosted-platform.yml`
// joins the prod concurrency group, refuse a tag that is not strictly newer than
// prod's scheduler tag, so a queued manual deploy of the same or an older release
// never rolls prod backwards. This lived in prod-release-chain.ts, which the v2
// chain replaced; the deploy workflow still copies this one file to main-ci/ and runs it.
//
// Usage: node --experimental-strip-types scripts/ci/require-newer.ts --tag vX.Y.Z --current vX.Y.Z
// Exits 1 with the reason when the tag is not newer, or when either tag is malformed.
import { pathToFileURL } from "node:url";

const TAG_RE = /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/;

const parts = (tag: string): [number, number, number] => {
  if (!TAG_RE.test(tag)) throw new Error(`not a release tag: ${tag}`);
  const [a, b, c] = tag.slice(1).split(".").map(Number);
  return [a ?? 0, b ?? 0, c ?? 0];
};

/** True iff `tag` is a higher release than `current`; either malformed throws. */
export function isNewer(tag: string, current: string): boolean {
  const t = parts(tag);
  const c = parts(current);
  for (let i = 0; i < 3; i++)
    if ((t[i] ?? 0) !== (c[i] ?? 0)) return (t[i] ?? 0) > (c[i] ?? 0);
  return false;
}

const flag = (argv: string[], name: string) => {
  const i = argv.indexOf(`--${name}`);
  const v = i >= 0 ? argv[i + 1] : undefined;
  if (!v) throw new Error(`missing --${name}`);
  return v;
};

function main(argv: string[]) {
  const tag = flag(argv, "tag");
  const current = flag(argv, "current");
  if (!isNewer(tag, current))
    throw new Error(`${tag} is not newer than prod's ${current}: refusing`);
  console.error(`require-newer: ${tag} is newer than prod's ${current}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main(process.argv.slice(2));
