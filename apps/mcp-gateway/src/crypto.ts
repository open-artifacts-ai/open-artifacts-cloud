// Token, hash and encryption primitives for the gateway (cloud #849).
// Everything here is Web Crypto only, so it runs the same in workerd and Node.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("not base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** An opaque, high-entropy token: a fixed prefix and 256 random bits. */
export function randomToken(prefix: string): string {
  return `${prefix}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** A random id (128 bits), for grants and clients. */
export function randomId(prefix: string): string {
  return `${prefix}${base64url(crypto.getRandomValues(new Uint8Array(16)))}`;
}

/** Lowercase hex SHA-256: what the store keeps instead of a token. */
export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(
    await crypto.subtle.digest("SHA-256", enc.encode(s)),
  );
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Constant-time string equality: every byte is compared whatever differs
 * (only the length can leak, and callers compare fixed-length digests).
 */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.byteLength ^ y.byteLength;
  for (let i = 0; i < y.byteLength; i++) diff |= (x[i] ?? 0) ^ y[i];
  return diff === 0;
}

/** RFC 7636 code_verifier: 43-128 unreserved characters. */
export const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** An S256 code_challenge: base64url of a 32-byte digest, 43 characters. */
export const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** PKCE S256: base64url(SHA-256(verifier)) equals the challenge, in constant time. */
export async function verifyPkceS256(
  verifier: string,
  challenge: string,
): Promise<boolean> {
  if (!VERIFIER.test(verifier) || !S256_CHALLENGE.test(challenge)) return false;
  const d = new Uint8Array(
    await crypto.subtle.digest("SHA-256", enc.encode(verifier)),
  );
  return safeEqual(base64url(d), challenge);
}

// --- AES-256-GCM for custom-domain upstream tokens ---------------------------

const SEALED = /^v1\.[A-Za-z0-9_-]+$/;

/** GATEWAY_TOKEN_KEY's 32 bytes; it is base64 or base64url. */
function tokenKeyBytes(secret: string | undefined): Uint8Array<ArrayBuffer> {
  if (!secret) throw new Error("GATEWAY_TOKEN_KEY is not set");
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = fromBase64url(
      secret.trim().replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    );
  } catch {
    throw new Error("GATEWAY_TOKEN_KEY is not base64");
  }
  if (raw.byteLength !== 32)
    throw new Error("GATEWAY_TOKEN_KEY must be 32 bytes (AES-256)");
  return raw;
}

/** GATEWAY_TOKEN_KEY: base64 or base64url of exactly 32 bytes. */
export async function importTokenKey(secret: string | undefined) {
  return crypto.subtle.importKey(
    "raw",
    tokenKeyBytes(secret),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * An HMAC-SHA-256 key derived (HKDF) from GATEWAY_TOKEN_KEY for one purpose,
 * so a MAC for one use never verifies as another, nor as a sealed value.
 */
export async function deriveMacKey(
  secret: string | undefined,
  purpose: string,
): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey(
    "raw",
    tokenKeyBytes(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: enc.encode(`oagw:${purpose}`),
    },
    ikm,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

/** base64url(HMAC-SHA-256(key, message)). */
export async function mac(key: CryptoKey, message: string): Promise<string> {
  return base64url(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message))),
  );
}

/**
 * Seals a secret under the key, bound to `aad` (the grant and workspace it
 * belongs to), so a sealed value copied to another row does not open.
 * Format: "v1." + base64url(iv(12) || ciphertext+tag).
 */
export async function seal(
  key: CryptoKey,
  plaintext: string,
  aad: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(aad) },
      key,
      enc.encode(plaintext),
    ),
  );
  const out = new Uint8Array(iv.byteLength + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, iv.byteLength);
  return `v1.${base64url(out)}`;
}

/** Opens a sealed value; throws on a wrong key, a wrong `aad` or tampering. */
export async function open(
  key: CryptoKey,
  sealed: string,
  aad: string,
): Promise<string> {
  if (!SEALED.test(sealed)) throw new Error("not a sealed value");
  const buf = fromBase64url(sealed.slice(3));
  if (buf.byteLength < 12 + 16) throw new Error("sealed value too short");
  const pt = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: buf.subarray(0, 12),
      additionalData: enc.encode(aad),
    },
    key,
    buf.subarray(12),
  );
  return dec.decode(pt);
}
