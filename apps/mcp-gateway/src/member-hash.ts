// h1 of the membership index (cloud #849 Slice 3, contract D2): the address
// the gateway looks a person up by, as the install computes it when it
// reports its members. The platform never sees an address, only this keyed
// hash of it.
//
//   h1 = lowercase_hex(HMAC-SHA256(key = UTF-8 bytes of MEMBER_HASH_KEY,
//                                  msg = "oa-member-v1:" + normalizedEmail))
//
// Vendored here until PR-B's @oa/provision/member-hash is on main; that
// package is the shared home of this function and of the install-side copy.
// test/member-hash.test.ts pins it to the contract's D2 vector, so the two
// copies cannot drift apart unseen.

const enc = new TextEncoder();

export async function memberHash1(
  memberHashKey: string,
  normalizedEmail: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(memberHashKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      enc.encode(`oa-member-v1:${normalizedEmail}`),
    ),
  );
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}
