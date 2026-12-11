export const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

export function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...NO_STORE,
      ...headers,
    },
  });
}

/** An RFC 6749 section 5.2 error. */
export function oauthError(
  error: string,
  description: string,
  status = 400,
  headers: Record<string, string> = {},
): Response {
  return json({ error, error_description: description }, status, headers);
}

/** The caller's IP, as Cloudflare saw it; "unknown" outside Cloudflare. */
export const clientIp = (req: Request) =>
  req.headers.get("cf-connecting-ip") ?? "unknown";

/** True when the limiter allows the call; a missing binding allows it. */
export async function allowed(
  rl: RateLimit | undefined,
  key: string,
): Promise<boolean> {
  if (!rl) return true;
  try {
    return (await rl.limit({ key })).success;
  } catch {
    // The limiter is a guard rail, not a dependency: never fail closed on it.
    return true;
  }
}

export const tooMany = () =>
  oauthError("slow_down", "too many requests", 429, { "retry-after": "60" });

/**
 * Reads a body of at most `max` bytes as text, or null past it. Refuses an
 * oversized Content-Length up front, and stops reading a body without one
 * (chunked) as soon as it passes `max`.
 */
export async function readBody(
  req: Pick<Request, "headers" | "body">,
  max: number,
): Promise<string | null> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}
