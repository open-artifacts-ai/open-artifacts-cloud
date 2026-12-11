import { describe, expect, it } from "vitest";
import {
  deriveMemberHashKey,
  memberHash1,
  memberStoreHash,
} from "../src/member-hash.js";

// The contract's vectors (open-artifacts-cloud#849, D2).
const ROOT = "oa-test-optout-root-key-0000000000000000";
const KEY = "IRI5Pzvbop5idcv9rGoGKkGX0HlmE_XiMORK6dB0H74";
const H1 = "a8935d99a25cbada2840a8c37a90f8f2e2dee83635585f9f5ed582e587531299";
const STORE = "oa-test-member-store-key-00000000000";
const H2 = "07853db4372e2c915046e3ae97c83ce59352204451b6b86c97098f0e42b4fc2c";

describe("member hashes", () => {
  it("derives MEMBER_HASH_KEY from the root (HKDF, info oa-member-v1)", async () => {
    expect(await deriveMemberHashKey(ROOT)).toBe(KEY);
    await expect(deriveMemberHashKey("short")).rejects.toThrow();
  });
  it("h1 of ada@example.com is the vector", async () => {
    expect(await memberHash1(KEY, "ada@example.com")).toBe(H1);
  });
  it("h2 of that h1 is the vector", async () => {
    expect(await memberStoreHash(STORE, H1)).toBe(H2);
  });
});
