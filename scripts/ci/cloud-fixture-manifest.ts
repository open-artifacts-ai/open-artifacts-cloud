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
export const FRESH_RUN_ROLE = "rl-n" as const;
export type RunWorkspaceRole = RunRole | typeof FRESH_RUN_ROLE;
const ATTEMPT_RE = /^[1-9]\d{0,31}-[1-9]\d{0,7}$/;
export function runSlug(role: RunRole, attempt: string) {
  if (
    (role !== "rl-a" && role !== "rl-b") ||
    typeof attempt !== "string" ||
    !ATTEMPT_RE.test(attempt)
  )
    throw new Error("invalid signed red-line attempt");
  const slug = `rl-n-${role.slice(-1)}-${attempt}`;
  if (slug.length > 32) throw new Error("red-line attempt exceeds slug limit");
  return slug;
}
export function freshRunSlug(attempt: string) {
  if (typeof attempt !== "string" || !ATTEMPT_RE.test(attempt))
    throw new Error("invalid signed red-line attempt");
  const slug = `rl-n-${attempt}`;
  if (slug.length > 32) throw new Error("red-line attempt exceeds slug limit");
  return slug;
}
export function runWorkspaceSlug(role: RunWorkspaceRole, attempt: string) {
  return role === FRESH_RUN_ROLE
    ? freshRunSlug(attempt)
    : runSlug(role, attempt);
}
export function runWorkspaceSpec(role: RunWorkspaceRole): {
  tier: string;
  testDomain: string;
  tenant: string;
} {
  if (role === FRESH_RUN_ROLE) {
    return {
      tier: "team",
      testDomain: spec("rl-busa").testDomain,
      tenant: "",
    };
  }
  return spec(role);
}

// Retained roles follow the staging Worker. Interactive installs are
// version-pinned. Neither may borrow an ephemeral attempt's identity.
export type RetainedRole = Exclude<Role, RunRole>;
export function isRetainedRole(role: string): role is RetainedRole {
  return role === "rl-busa" || role === "rl-busb" || role === "rl-agents";
}
export function registeredSlug(v: Record<string, string>) {
  const role = v.REDLINE_ROLE;
  const slug = v.APP_HOST?.split(".")[0];
  const generation = Number(v.REDLINE_GENERATION);
  if (
    v.REDLINE_ATTEMPT !== undefined ||
    !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(v.REDLINE_SIGNUP ?? "") ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    String(generation) !== v.REDLINE_GENERATION ||
    !slug ||
    slug.length > 32 ||
    v.APP_HOST !== slug + ".open-artifacts-staging.app" ||
    v.CONTENT_HOST !== slug + ".open-artifacts-staging.page" ||
    v.TEST_HOOKS !== "1" ||
    !v.TEST_HOOK_KEY ||
    v.TEST_HOOK_KEY.length < 32 ||
    v.SITE_HOSTS ||
    v.TEST_DOMAIN !== spec("rl-busa").testDomain ||
    (role === undefined
      ? !/^t-[a-z0-9-]*[a-z0-9]$/.test(slug) || !v.REDLINE_VERSION
      : !isRetainedRole(role) ||
        slugFor(role, generation) !== slug ||
        !v.FEATURES?.split(",").includes("bus") ||
        v.REDLINE_VERSION !== undefined ||
        (spec(role).tier !== "inherit" && v.TIER !== spec(role).tier))
  )
    throw new Error("invalid registered fixture");
  return slug;
}
