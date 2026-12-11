// The member index's keys (open-artifacts-cloud#849 Slice 3).
//
// Two layers, as the opt-out list: an install (and the MCP gateway) computes
// h1 = HMAC-SHA256(MEMBER_HASH_KEY, "oa-member-v1:" + normalized address);
// only provisioning computes h2 = HMAC-SHA256(MEMBER_STORE_KEY,
// "member-store:" + h1) and stores h2. The platform never receives an address.
// MEMBER_HASH_KEY is HKDF-derived from a platform root and never stored or
// logged; MEMBER_STORE_KEY is held by provisioning only.

export const MEMBER_HKDF_INFO = "oa-member-v1";
const H1_PREFIX = "oa-member-v1:";
const H2_PREFIX = "member-store:";

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) =>
  Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join(
    "",
  );

async function hmac(secret: string, value: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", key, enc.encode(value));
}

/** The root's HKDF output (salt empty, info oa-member-v1, 32 bytes) as base64url. */
export async function deriveMemberHashKey(root: string): Promise<string> {
  if (root.length < 32) throw new Error("member root key is too short");
  const ikm = await crypto.subtle.importKey(
    "raw",
    enc.encode(root),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: enc.encode(MEMBER_HKDF_INFO),
    },
    ikm,
    256,
  );
  let bin = "";
  for (const b of new Uint8Array(bits)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** h1: lowercase hex HMAC of the normalized address under MEMBER_HASH_KEY. */
export async function memberHash1(
  key: string,
  normalizedEmail: string,
): Promise<string> {
  return hex(await hmac(key, `${H1_PREFIX}${normalizedEmail}`));
}

/** h2: what the index stores for an h1, under MEMBER_STORE_KEY. */
export async function memberStoreHash(
  storeKey: string,
  h1: string,
): Promise<string> {
  return hex(await hmac(storeKey, `${H2_PREFIX}${h1}`));
}
