// A release list says where to look. Only the signed templates say which
// classes exist. The journal's tag identifies a prefix of that history.
// The provisioner probes the actual script again before every upload.
import { assertSafeMigrations, type Template } from "./metadata.js";
import { compareVersions } from "./versions.js";

export interface ClassStepIndex {
  find(name: string): Promise<string[]>;
  remember(name: string, version: string, tag: string): Promise<void>;
}

type Introduction = { tag: string; classes: string[]; sqlite: string[] };
function history(t: Template): Introduction[] {
  assertSafeMigrations(t);
  const seen = new Set<string>();
  const tags = new Set<string>();
  const names = (input: unknown): string[] => {
    if (input === undefined) return [];
    if (!Array.isArray(input)) throw new Error("invalid class list");
    for (const name of input) {
      if (typeof name !== "string" || !name || seen.has(name))
        throw new Error("invalid class introduction");
      seen.add(name);
    }
    return input.slice().sort();
  };
  return (t.migrations ?? []).map((m: Record<string, unknown>) => {
    const tag = m.tag as string;
    if (tags.has(tag)) throw new Error("ambiguous migration tag");
    tags.add(tag);
    return {
      tag,
      classes: names(m.new_classes),
      sqlite: names(m.new_sqlite_classes),
    };
  });
}
const classes = (m: Introduction) => [...m.classes, ...m.sqlite];
const bindings = (t: Template): string[] =>
  (t.durable_objects?.bindings ?? []).map(
    (b: { class_name: string }) => b.class_name,
  );

/**
 * A missing class may have shipped unbound for just one release hundreds
 * of tags ago. Bisect the additive history by introduction, indexing only
 * verified unbound bridges. Stop on a gap or inconsistent history. A hint
 * from another run is always read and verified again. No unbounded R2 scan.
 */
export async function fixtureStep(o: {
  versions: string[];
  target: Template;
  live: string | null;
  read: (version: string) => Promise<Template>;
  index?: ClassStepIndex;
}): Promise<string | null> {
  const full = history(o.target);
  const at = o.live === null ? -1 : full.findIndex((m) => m.tag === o.live);
  if (o.live !== null && at < 0) return null;
  const have = new Set(full.slice(0, at + 1).flatMap(classes));
  const bound = new Set(bindings(o.target));
  const missing = full
    .slice(at + 1)
    .flatMap(classes)
    .filter((c) => bound.has(c));
  if (!missing.length || missing.length > 16) return null;
  const versions = [...new Set(o.versions)].sort(compareVersions);
  const cache = new Map<string, { steps: Introduction[]; allowed: boolean }>();
  const read = async (version: string) => {
    const prior = cache.get(version);
    if (prior) return prior;
    if (cache.size >= 48) throw new Error("class lookup budget exhausted");
    const t = await o.read(version);
    const steps = history(t);
    if (steps.some((m, i) => JSON.stringify(m) !== JSON.stringify(full[i])))
      throw new Error("inconsistent signed class history");
    // All bindings must be in the live prefix, including classes that a
    // malformed candidate forgot to declare in its migrations.
    const value = {
      steps,
      allowed: steps.length > at + 1 && bindings(t).every((c) => have.has(c)),
    };
    cache.set(version, value);
    return value;
  };
  // Prefer one hop covering every missing binding. If several classes require
  // separate introductions, advance to the furthest reachable one first.
  for (const name of missing.reverse()) {
    const i = full.findIndex((m) => classes(m).includes(name));
    const hints = (await o.index?.find(name)) ?? [];
    for (const v of hints.slice(0, 4)) {
      if (!versions.includes(v)) continue;
      const item = await read(v);
      if (item.allowed && item.steps.length > i) return v;
    }
    let lo = 0;
    let hi = versions.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((await read(versions[mid])).steps.length > i) hi = mid;
      else lo = mid + 1;
    }
    const v = versions[lo];
    if (!v || !(await read(v)).allowed) continue;
    await o.index?.remember(name, v, full[i].tag);
    return v;
  }
  return null;
}
