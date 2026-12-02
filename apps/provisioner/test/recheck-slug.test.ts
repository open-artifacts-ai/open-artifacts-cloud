import { describe, expect, it } from "vitest";
import { StepRefusal } from "../src/errors.js";
import { checkSlug } from "../src/recheck.js";

// Issue #1011: the provisioner recheck refuses a stored slug that is now
// reserved. Needs a public release carrying the names (PUBLIC_PIN bump).
describe("checkSlug reserved names", () => {
  it.each([
    "admins",
    "administrator",
    "root",
    "superuser",
    "sysadmin",
    "owner",
    "team",
    "staff",
    "official",
    "support",
    "help",
    "helpdesk",
    "contact",
    "security",
    "abuse",
    "trust",
    "safety",
    "legal",
    "privacy",
    "compliance",
    "postmaster",
    "hostmaster",
    "webmaster",
    "noreply",
    "no-reply",
    "info",
    "smtp",
    "imap",
    "pop",
    "mx",
    "account",
    "accounts",
    "signin",
    "sign-in",
    "register",
    "password",
    "verify",
    "oauth",
    "id",
    "identity",
    "open-artifacts",
    "openartifacts",
    "artifacts",
    "dashboard",
    "console",
    "cdn",
    "assets",
    "static",
    "files",
    "health",
    "test",
    "dev",
    "internal",
    "ns1",
    "ns2",
    "signup",
    "status",
    "admin",
  ])("%s is refused", (slug) => {
    expect(() => checkSlug(slug)).toThrow(StepRefusal);
  });

  it.each(["leo", "rl-a", "rl-b", "demo"])("%s stays valid", (slug) => {
    expect(checkSlug(slug)).toBe(slug);
  });

  // cloud#677: the brand and internal look-alikes are reserved for SIGNUP only,
  // so an admin-created install or a recheck of one keeps working.
  it.each(["hq", "oa", "oa-team", "blog", "cloud", "agents", "platform"])(
    "%s stays valid through recheck (#677)",
    (slug) => {
      expect(checkSlug(slug)).toBe(slug);
    },
  );
});
