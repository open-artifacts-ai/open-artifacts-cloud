// The SSRF guard for custom / self-hosted workspace URLs (cloud #849). Every
// hop to a URL a user typed goes through guardedFetch: https only, the default
// port only, no userinfo, a public DNS name (never an IP literal or an internal
// name), every resolved address public, no redirects, and a timeout budget of
// at most 10 seconds (Anthropic's egress limit).

import { HOSTED_DOMAINS } from "@oa/provision/names";
import type { Env } from "./env.js";

// Block both environments, plus configured zones during a domain cutover.
// Hosted workspaces have a separate, authenticated dispatch path.
const hostedZones = Object.values(HOSTED_DOMAINS).flatMap(
  ({ app, content }) => [app, content],
);
type Platform = Pick<Env, "GATEWAY_ORIGIN" | "APP_DOMAIN" | "CONTENT_DOMAIN">;
function platformHost(host: string, platform?: Platform) {
  const within = (zone: string) => host === zone || host.endsWith(`.${zone}`);
  if (hostedZones.some(within)) return true;
  if (!platform) return false;
  return [
    new URL(platform.GATEWAY_ORIGIN).hostname,
    platform.APP_DOMAIN,
    platform.CONTENT_DOMAIN,
  ].some((zone) => zone && within(zone.toLowerCase().replace(/\.$/, "")));
}

export class SsrfError extends Error {
  constructor(
    readonly reason:
      | "bad_url"
      | "scheme"
      | "userinfo"
      | "port"
      | "ip_literal"
      | "internal_name"
      | "private_address"
      | "unresolved"
      | "redirect"
      | "timeout"
      | "too_large"
      | "upstream",
    message: string,
  ) {
    super(message);
    this.name = "SsrfError";
  }
}

/** The most any one upstream hop may take, in ms. */
export const MAX_TIMEOUT_MS = 10_000;

// --- IP classification -------------------------------------------------------

/** Parses a dotted-quad IPv4 into four octets, or null. */
export function parseIPv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

/** Non-public IPv4 ranges (RFC 6890 and friends) as [base, prefix]. */
const V4_BLOCKED: [number[], number][] = [
  [[0, 0, 0, 0], 8], // "this network"
  [[10, 0, 0, 0], 8], // private
  [[100, 64, 0, 0], 10], // CGNAT
  [[127, 0, 0, 0], 8], // loopback
  [[169, 254, 0, 0], 16], // link-local, cloud metadata (169.254.169.254)
  [[172, 16, 0, 0], 12], // private
  [[192, 0, 0, 0], 24], // IETF protocol assignments
  [[192, 0, 2, 0], 24], // TEST-NET-1
  [[192, 88, 99, 0], 24], // 6to4 relay anycast
  [[192, 168, 0, 0], 16], // private
  [[198, 18, 0, 0], 15], // benchmarking
  [[198, 51, 100, 0], 24], // TEST-NET-2
  [[203, 0, 113, 0], 24], // TEST-NET-3
  [[224, 0, 0, 0], 4], // multicast
  [[240, 0, 0, 0], 4], // reserved, broadcast
];

const v4num = (o: number[]) =>
  ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;

export function isBlockedIPv4(o: number[]): boolean {
  const n = v4num(o);
  return V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) >>> 0 === (v4num(base) & mask) >>> 0;
  });
}

/** Parses an IPv6 literal (no brackets, no zone) into eight 16-bit groups. */
export function parseIPv6(input: string): number[] | null {
  let s = input.toLowerCase();
  if (s.includes("%")) return null; // zone ids never name a public host
  // A trailing dotted quad (::ffff:1.2.3.4) becomes two groups.
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (tail) {
    const o = parseIPv4(tail[1]);
    if (!o) return null;
    s = `${s.slice(0, -tail[1].length)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (h: string) => (h === "" ? [] : h.split(":"));
  const head = part(halves[0]);
  const rest = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [
    ...head,
    ...Array(halves.length === 2 ? fill : 0).fill("0"),
    ...rest,
  ];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(Number.parseInt(g, 16));
  }
  return out;
}

const embeddedV4 = (g: number[], hi: number, lo: number) => [
  g[hi] >> 8,
  g[hi] & 0xff,
  g[lo] >> 8,
  g[lo] & 0xff,
];

export function isBlockedIPv6(g: number[]): boolean {
  const zeroUntil = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeroUntil(8)) return true; // ::
  if (zeroUntil(7) && g[7] === 1) return true; // ::1
  // IPv4-mapped ::ffff:a.b.c.d: blocked outright (a public v4 has a v4 name).
  if (zeroUntil(5) && g[5] === 0xffff) return true;
  // IPv4-compatible ::a.b.c.d (deprecated).
  if (zeroUntil(6)) return true;
  // IPv4-translated ::ffff:0:a.b.c.d (RFC 2765).
  if (zeroUntil(4) && g[4] === 0xffff && g[5] === 0) return true;
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48: judge the embedded v4.
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0)
      return isBlockedIPv4(embeddedV4(g, 6, 7));
    if (g[2] === 1) return true; // local-use NAT64
  }
  if (g[0] === 0x2002) return isBlockedIPv4(embeddedV4(g, 1, 2)); // 6to4
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2001 && g[1] < 0x0200) return true; // TEREDO, ORCHID, benchmarking
  if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // site-local fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** True when an address (v4 or v6, brackets allowed) is not a public unicast one. */
export function isBlockedAddress(addr: string): boolean {
  const a = addr.replace(/^\[|\]$/g, "");
  const v4 = parseIPv4(a);
  if (v4) return isBlockedIPv4(v4);
  const v6 = parseIPv6(a);
  if (v6) return isBlockedIPv6(v6);
  return true; // not an address we can judge: refuse
}

// --- URL validation ----------------------------------------------------------

const INTERNAL_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".corp",
  ".home",
  ".lan",
  ".home.arpa",
  ".arpa",
  ".onion",
  ".test",
  ".invalid",
  ".example",
];
const INTERNAL_NAMES = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
]);
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * Validates a custom workspace URL as typed by a user, without any network
 * access, and returns its normalized origin (https://host, lowercase, no
 * trailing dot). Throws SsrfError on anything that is not a public https host.
 */
export function validatePublicHttpsUrl(
  input: string,
  platform?: Platform,
): URL {
  if (typeof input !== "string" || input.length > 2048)
    throw new SsrfError("bad_url", "not a URL");
  // Backslashes and control characters parse inconsistently across stacks.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse them
  if (/[\\\u0000-\u001f\u007f\s]/.test(input))
    throw new SsrfError(
      "bad_url",
      "URL holds a backslash, space or control character",
    );
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    throw new SsrfError("bad_url", "not a URL");
  }
  if (u.protocol !== "https:")
    throw new SsrfError("scheme", "only https:// URLs");
  if (u.username || u.password || /@/.test(input.split("/")[2] ?? ""))
    throw new SsrfError("userinfo", "URL must not carry credentials");
  // URL drops :443 for https, so any port left is a non-default one.
  if (u.port !== "") throw new SsrfError("port", "only the default https port");
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  // WHATWG URL already canonicalizes hex, octal and short IPv4 forms
  // (0x7f000001, 0177.0.0.1, 127.1) to dotted quads, so parseIPv4 sees them.
  if (host.startsWith("[") || parseIPv4(host) || /^[0-9.]+$/.test(host))
    throw new SsrfError("ip_literal", "use a DNS name, not an IP address");
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)))
    throw new SsrfError("internal_name", "not a public DNS name");
  if (/^[0-9]+$/.test(labels[labels.length - 1]))
    throw new SsrfError("internal_name", "not a public DNS name");
  if (
    platformHost(host, platform) ||
    INTERNAL_NAMES.has(host) ||
    INTERNAL_SUFFIXES.some((s) => host.endsWith(s))
  )
    throw new SsrfError("internal_name", "an internal name");
  u.hostname = host;
  return u;
}

/** The normalized origin of a valid custom URL ("https://host"). */
export function customOrigin(input: string, platform?: Platform): string {
  return validatePublicHttpsUrl(input, platform).origin;
}

// --- DNS ---------------------------------------------------------------------

/** Resolves a host's A and AAAA answers; `signal` is the caller's whole budget. */
export type Resolver = (
  host: string,
  signal?: AbortSignal,
) => Promise<string[]>;

const isAbort = (e: unknown) => {
  const name = (e as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
};

/** Any failure as an SsrfError: an abort is a timeout, the rest `fallback`. */
function asSsrfError(
  e: unknown,
  fallback: "unresolved" | "upstream",
  message: string,
): SsrfError {
  if (e instanceof SsrfError) return e;
  if (isAbort(e)) return new SsrfError("timeout", "timed out");
  return new SsrfError(fallback, message);
}

/** Settles with `p`, or rejects with a timeout as soon as `signal` aborts. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted)
    return Promise.reject(new SsrfError("timeout", "timed out"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new SsrfError("timeout", "timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() =>
      signal.removeEventListener("abort", onAbort),
    );
  });
}

/**
 * Resolves A and AAAA over DNS-over-HTTPS (Cloudflare's resolver), both at
 * once, within the caller's budget. Workers cannot resolve before fetch, so
 * the guard checks the answers itself; a rebinding race is further limited by
 * Cloudflare's egress never reaching private networks. Every failure is an
 * SsrfError ("timeout" or "unresolved").
 */
export function dohResolver(fetcher: typeof fetch = fetch): Resolver {
  return async (host, signal = AbortSignal.timeout(MAX_TIMEOUT_MS)) => {
    const query = async (type: "A" | "AAAA") => {
      try {
        const r = await fetcher(
          `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
          { headers: { accept: "application/dns-json" }, signal },
        );
        if (!r.ok) {
          await r.body?.cancel();
          throw new SsrfError("unresolved", "DNS lookup failed");
        }
        const j = (await r.json()) as {
          Answer?: { type: number; data: string }[];
        };
        return (j.Answer ?? [])
          .filter((a) => a.type === 1 || a.type === 28)
          .map((a) => a.data);
      } catch (e) {
        throw asSsrfError(e, "unresolved", "DNS lookup failed");
      }
    };
    const [a, aaaa] = await Promise.all([query("A"), query("AAAA")]);
    return [...a, ...aaaa];
  };
}

/**
 * Throws unless the host resolves, and every address is public. With a
 * signal, gives up (SsrfError "timeout") the moment it aborts, even when the
 * resolver ignores it.
 */
export async function assertPublicResolution(
  host: string,
  resolve: Resolver,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new SsrfError("timeout", "timed out");
  let addrs: string[];
  try {
    const p = resolve(host, signal);
    addrs = await (signal ? untilAborted(p, signal) : p);
  } catch (e) {
    throw asSsrfError(e, "unresolved", "DNS lookup failed");
  }
  if (addrs.length === 0)
    throw new SsrfError("unresolved", "host does not resolve");
  for (const a of addrs)
    if (isBlockedAddress(a))
      throw new SsrfError(
        "private_address",
        "host resolves to a non-public address",
      );
}

// --- The guarded fetch -------------------------------------------------------

export interface GuardOptions {
  platform?: Platform;
  fetcher?: typeof fetch;
  resolve?: Resolver;
  /** Clamped to MAX_TIMEOUT_MS. */
  timeoutMs?: number;
  /** An outer budget (e.g. several hops sharing one deadline). */
  signal?: AbortSignal;
}

const budgetMs = (opts: GuardOptions) =>
  Math.min(Math.max(1, opts.timeoutMs ?? MAX_TIMEOUT_MS), MAX_TIMEOUT_MS);

/** One deadline for a whole operation: at most MAX_TIMEOUT_MS, within opts.signal. */
function budgetSignal(opts: GuardOptions): AbortSignal {
  const own = AbortSignal.timeout(budgetMs(opts));
  return opts.signal ? AbortSignal.any([opts.signal, own]) : own;
}

/**
 * fetch() for a user-supplied URL. Validates the URL, checks DNS, never
 * follows a redirect (a 3xx is an error, so a redirect cannot escape the
 * guard). DNS and the fetch share one deadline of at most MAX_TIMEOUT_MS: the
 * fetch gets only what DNS left of it.
 */
export async function guardedFetch(
  url: string,
  init: RequestInit,
  opts: GuardOptions = {},
): Promise<Response> {
  const u = validatePublicHttpsUrl(url, opts.platform);
  const fetcher = opts.fetcher ?? fetch;
  const signal = budgetSignal(opts);
  await assertPublicResolution(
    u.hostname,
    opts.resolve ?? dohResolver(fetcher),
    signal,
  );
  if (signal.aborted) throw new SsrfError("timeout", "upstream timed out");
  let res: Response;
  try {
    res = await fetcher(u.toString(), {
      ...init,
      // workerd supports "manual" (not "error"): any 3xx below is refused.
      redirect: "manual",
      signal,
    });
  } catch (e) {
    if (isAbort(e)) throw new SsrfError("timeout", "upstream timed out");
    throw new SsrfError("upstream", "upstream unreachable");
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new SsrfError(
      "redirect",
      "upstream redirected; redirects are refused",
    );
  }
  return res;
}

/** Reads at most `max` bytes of a body as text; throws past it. */
export async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel();
      throw new SsrfError("too_large", "upstream response too large");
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

// --- Upstream protected-resource verification --------------------------------

export interface UpstreamResource {
  origin: string;
  resource: string;
  authorizationServers: string[];
}

/**
 * Verifies a custom workspace is an MCP protected resource (RFC 9728): its
 * /.well-known/oauth-protected-resource/mcp (or the root form) names a
 * resource on the same origin and at least one public https authorization
 * server. Every hop goes through guardedFetch.
 */
export async function verifyUpstreamResource(
  input: string,
  opts: GuardOptions = {},
): Promise<UpstreamResource> {
  const origin = customOrigin(input, opts.platform);
  // Both metadata paths (and their DNS) share one MAX_TIMEOUT_MS budget.
  const hop: GuardOptions = { ...opts, signal: budgetSignal(opts) };
  let last: SsrfError | null = null;
  for (const path of [
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-protected-resource",
  ]) {
    const res = await guardedFetch(
      `${origin}${path}`,
      { headers: { accept: "application/json" } },
      hop,
    );
    if (res.status === 404) {
      await res.body?.cancel();
      last = new SsrfError("upstream", "no protected-resource metadata");
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new SsrfError(
        "upstream",
        `protected-resource metadata: HTTP ${res.status}`,
      );
    }
    let meta: { resource?: unknown; authorization_servers?: unknown };
    try {
      meta = JSON.parse(await readCapped(res, 64 * 1024));
    } catch (e) {
      throw asSsrfError(
        e,
        "upstream",
        "protected-resource metadata is not JSON",
      );
    }
    if (typeof meta.resource !== "string")
      throw new SsrfError("upstream", "metadata has no resource");
    let resourceOrigin: string;
    try {
      // The same rules as the workspace URL: https, public name, no userinfo.
      resourceOrigin = validatePublicHttpsUrl(
        meta.resource,
        opts.platform,
      ).origin;
    } catch {
      throw new SsrfError(
        "upstream",
        "metadata resource is not a public https URL",
      );
    }
    if (resourceOrigin !== origin)
      throw new SsrfError("upstream", "metadata resource is on another origin");
    const servers = Array.isArray(meta.authorization_servers)
      ? meta.authorization_servers
      : [];
    const valid = servers.filter((s): s is string => {
      if (typeof s !== "string") return false;
      try {
        validatePublicHttpsUrl(s, opts.platform);
        return true;
      } catch {
        return false;
      }
    });
    if (valid.length === 0 || valid.length !== servers.length)
      throw new SsrfError(
        "upstream",
        "metadata authorization servers are not public https URLs",
      );
    return { origin, resource: meta.resource, authorizationServers: valid };
  }
  throw last ?? new SsrfError("upstream", "no protected-resource metadata");
}
