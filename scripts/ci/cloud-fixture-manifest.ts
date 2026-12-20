// One versioned source of logical fixture identities for staging Workers
// and the Node runner. No D1 bindings, secrets or Node APIs here.
import manifest from "../../tests/redline/fixture-roles.json" with {
  type: "json",
};

export { manifest };

export type Role = keyof typeof manifest.roles;
export const roles = Object.keys(manifest.roles) as Role[];
export const isRole = (r: string): r is Role =>
  Object.hasOwn(manifest.roles, r);
export const spec = (role: Role) => manifest.roles[role];
export const slugFor = (role: Role, generation: number) =>
  generation === 1 ? role : `${role}-g${generation}`;

export type Consumers = typeof manifest.consumers;
export const consumers = manifest.consumers;
export function requiredRoles(scan: unknown = manifest): Set<Role> {
  const m = scan as Partial<typeof manifest> | null;
  if (m?.version !== 1 || !m.consumers || !m.roles)
    throw new Error("incomplete fixture manifest");
  const required = new Set<Role>();
  if (Object.keys(m.consumers).length !== Object.keys(consumers).length)
    throw new Error("unknown fixture consumer");
  for (const key of [
    "redline-staging.yml",
    "redline-nightly.yml",
    "staging-test-member.yml",
  ] as const) {
    const list = m.consumers[key];
    if (!Array.isArray(list) || new Set(list).size !== list.length)
      throw new Error("missing fixture consumer");
    for (const role of list) {
      if (!isRole(role) || !m.roles[role]) throw new Error("unknown role");
      required.add(role);
    }
  }
  // An empty or partial suite cannot authorize retirement. Only agent
  // workflows can drop an optional consumer independently of both suites.
  if (
    !m.consumers["redline-staging.yml"].includes("rl-a") ||
    !["rl-a", "rl-b", "rl-busa", "rl-busb"].every((r) =>
      m.consumers!["redline-nightly.yml"].includes(r),
    )
  )
    throw new Error("incomplete redline suites");
  for (const role of roles) {
    const r = spec(role);
    if (
      !m.roles[role] ||
      (!("optional" in r && r.optional) && !required.has(role))
    )
      throw new Error("missing required fixture");
  }
  return required;
}

// Physical identities of ephemeral shared workspaces. Keep the logical
// names for secret files, billing expectations and the T19 handoff only.
export type RunRole = "rl-a" | "rl-b";
export function runSlug(role: RunRole, attempt: string) {
  if (
    (role !== "rl-a" && role !== "rl-b") ||
    typeof attempt !== "string" ||
    !/^[1-9]\d{0,31}-[1-9]\d{0,7}$/.test(attempt)
  )
    throw new Error("invalid signed red-line attempt");
  const slug = `rl-n-${role.slice(-1)}-${attempt}`;
  if (slug.length > 32) throw new Error("red-line attempt exceeds slug limit");
  return slug;
}
