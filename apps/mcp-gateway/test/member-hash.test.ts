import { describe, expect, it } from "vitest";
import { memberHash1 } from "../src/member-hash.js";

// The contract's D2 vector. PR-B's @oa/provision/member-hash and the install's
// copy pin the same value, so the three cannot drift apart unseen.
describe("memberHash1", () => {
  it("matches the contract's test vector", async () => {
    expect(
      await memberHash1(
        "IRI5Pzvbop5idcv9rGoGKkGX0HlmE_XiMORK6dB0H74",
        "ada@example.com",
      ),
    ).toBe("a8935d99a25cbada2840a8c37a90f8f2e2dee83635585f9f5ed582e587531299");
  });

  it("depends on both the key and the address, and is lowercase hex", async () => {
    const a = await memberHash1("key-one", "ada@example.com");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await memberHash1("key-two", "ada@example.com")).not.toBe(a);
    expect(await memberHash1("key-one", "bob@example.com")).not.toBe(a);
  });
});
