// The auth broker gates platform-principal sign-in on @oa/auth-core's
// PLATFORM_PRINCIPAL_IDS (apps/auth-broker/src); provision mints and registers
// those principals from its own list. The two must match.
//
// Moved from apps/auth-broker/test/platform-ticket.test.ts (#1056): the broker
// is public and must not depend on @oa/provision.
//
// #849 Slice 3: the public list gains "i0000gateway" (the MCP gateway's broker
// principal) before provision's names.ts does, so until the pin bump the
// public list may be provision's list or provision's list plus the gateway.
// Once names.ts carries the gateway id this goes back to strict equality.
import { PLATFORM_PRINCIPAL_IDS } from "@oa/auth-core";
import { describe, expect, it } from "vitest";
import { PLATFORM_PRINCIPAL_IDS as PROVISION_IDS } from "../src/names.js";

describe("platform-principal ticket", () => {
  it("the ids are provision's PLATFORM_PRINCIPAL_IDS, optionally plus the gateway", () => {
    const authCore = [...PLATFORM_PRINCIPAL_IDS];
    const provision = [...PROVISION_IDS];
    expect([provision, [...provision, "i0000gateway"]]).toContainEqual(
      authCore,
    );
  });
});
