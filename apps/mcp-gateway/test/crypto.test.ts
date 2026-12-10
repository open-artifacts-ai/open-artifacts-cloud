import { describe, expect, it } from "vitest";
import {
  base64url,
  fromBase64url,
  importTokenKey,
  open,
  randomToken,
  safeEqual,
  seal,
  sha256Hex,
  verifyPkceS256,
} from "../src/crypto.js";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const OTHER_KEY = base64url(new Uint8Array(32).fill(7));

describe("PKCE S256", () => {
  it("accepts the RFC 7636 appendix B example", async () => {
    expect(
      await verifyPkceS256(
        "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      ),
    ).toBe(true);
  });
  it("refuses a wrong verifier, a short verifier and a malformed challenge", async () => {
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    expect(
      await verifyPkceS256(
        "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXX",
        challenge,
      ),
    ).toBe(false);
    expect(await verifyPkceS256("short", challenge)).toBe(false);
    // "plain" PKCE would pass the verifier itself as the challenge: never accepted.
    const v = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(await verifyPkceS256(v, v)).toBe(false);
    expect(await verifyPkceS256(v, `${challenge}=`)).toBe(false);
  });
});

describe("tokens and hashes", () => {
  it("makes distinct, prefixed, 256-bit tokens", () => {
    const a = randomToken("oagw_at_");
    const b = randomToken("oagw_at_");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^oagw_at_[A-Za-z0-9_-]{43}$/);
  });
  it("hashes to lowercase hex SHA-256", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
  it("compares in constant time, and different lengths are unequal", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });
});

describe("AES-256-GCM upstream token sealing", () => {
  it("round-trips, with a fresh IV each time", async () => {
    const key = await importTokenKey(KEY);
    const a = await seal(key, "upstream-secret", "oagw:g1:w1");
    const b = await seal(key, "upstream-secret", "oagw:g1:w1");
    expect(a).toMatch(/^v1\./);
    expect(a).not.toBe(b);
    expect(a).not.toContain("upstream-secret");
    expect(await open(key, a, "oagw:g1:w1")).toBe("upstream-secret");
  });
  it("does not open under another key, another row's AAD, or after tampering", async () => {
    const key = await importTokenKey(KEY);
    const sealed = await seal(key, "upstream-secret", "oagw:g1:w1");
    await expect(
      open(await importTokenKey(OTHER_KEY), sealed, "oagw:g1:w1"),
    ).rejects.toThrow();
    await expect(open(key, sealed, "oagw:g2:w1")).rejects.toThrow();
    // Flip one bit of a ciphertext byte (not a base64 padding bit).
    const bytes = fromBase64url(sealed.slice(3));
    bytes[14] ^= 1;
    await expect(
      open(key, `v1.${base64url(bytes)}`, "oagw:g1:w1"),
    ).rejects.toThrow();
    await expect(open(key, "v2.abc", "oagw:g1:w1")).rejects.toThrow();
  });
  it("refuses a missing, non-base64 or non-32-byte key", async () => {
    await expect(importTokenKey(undefined)).rejects.toThrow(/not set/);
    await expect(importTokenKey("!!!")).rejects.toThrow(/base64/);
    await expect(importTokenKey(base64url(new Uint8Array(16)))).rejects.toThrow(
      /32 bytes/,
    );
    // Standard base64 (with + / =) is accepted as well as base64url.
    const std = btoa(String.fromCharCode(...new Uint8Array(32).fill(251)));
    expect(std).toMatch(/[+/]/);
    await expect(importTokenKey(std)).resolves.toBeDefined();
  });
});
