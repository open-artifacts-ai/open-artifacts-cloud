import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Claims,
  GITHUB_OIDC_ENVIRONMENT,
  GITHUB_OIDC_EVENT_NAMES,
  GITHUB_OIDC_ISSUER,
  GITHUB_OIDC_JWKS_URL,
  GITHUB_OIDC_REF,
  JWKS_CACHE_KEY,
  JwksCache,
  OidcError,
  type Pins,
  pinsFromEnv,
  releaseEvents,
  releaseRefs,
  verify,
} from "../src/index.js";

const pins: Pins = {
  audience: "https://api.open-artifacts-staging.app",
  repository: "open-artifacts-ai/open-artifacts-cloud",
  repositoryId: "1",
  jobWorkflowRefs: [
    "open-artifacts-ai/open-artifacts-cloud/.github/workflows/redline-staging.yml@refs/heads/main",
  ],
  environment: "redline-staging",
};

// Pinned clock: every case runs at T (ms); claims are in seconds.
const T = 1_800_000_000_000;
const S = T / 1000;

const b64u = (b: ArrayBuffer | Uint8Array | string) => {
  const bytes =
    typeof b === "string"
      ? new TextEncoder().encode(b)
      : b instanceof Uint8Array
        ? b
        : new Uint8Array(b);
  let s = "";
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

type Key = { priv: CryptoKey; jwk: JsonWebKey & { kid: string } };
const rsa = async (kid: string): Promise<Key> => {
  const k = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", k.publicKey);
  return {
    priv: k.privateKey,
    jwk: { kty: jwk.kty, n: jwk.n, e: jwk.e, kid, alg: "RS256", use: "sig" },
  };
};

let key: Key;
let other: Key;
beforeAll(async () => {
  key = await rsa("k1");
  other = await rsa("k2");
});

const good = (): Record<string, unknown> => ({
  iss: GITHUB_OIDC_ISSUER,
  aud: pins.audience,
  sub: `repo:${pins.repository}:environment:${pins.environment}`,
  iat: S - 10,
  nbf: S - 10,
  exp: S + 290,
  repository: pins.repository,
  repository_id: pins.repositoryId,
  ref: GITHUB_OIDC_REF,
  job_workflow_ref: pins.jobWorkflowRefs[0],
  environment: pins.environment,
  event_name: "schedule",
  runner_environment: "github-hosted",
});

async function sign(
  claims: Record<string, unknown>,
  k: Key = key,
  header: Record<string, unknown> = { alg: "RS256", kid: k.jwk.kid },
) {
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    k.priv,
    new TextEncoder().encode(input),
  );
  return `${input}.${b64u(sig)}`;
}

/** A JWKS endpoint that counts calls; `keys` can change between calls. */
function jwksServer(keys: () => JsonWebKey[], ok = true) {
  const s = {
    calls: 0,
    urls: [] as string[],
    fetch: (async (url: string | URL | Request) => {
      s.calls++;
      s.urls.push(String(url));
      if (!ok) throw new Error("network down");
      return new Response(JSON.stringify({ keys: keys() }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  };
  return s;
}

const opts = (srv: ReturnType<typeof jwksServer>, now = T) => ({
  fetch: srv.fetch,
  now: () => now,
  jwks: new JwksCache(),
  cache: null,
});

const codeOf = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(OidcError);
  return (e as OidcError).code;
};

describe("constants", () => {
  it("pins GitHub's issuer and JWKS", () => {
    expect(GITHUB_OIDC_ISSUER).toBe(
      "https://token.actions.githubusercontent.com",
    );
    expect(GITHUB_OIDC_JWKS_URL).toBe(
      "https://token.actions.githubusercontent.com/.well-known/jwks",
    );
  });

  it("fixes ref and event_name in the library, not the caller (4.4)", () => {
    expect(GITHUB_OIDC_REF).toBe("refs/heads/main");
    expect([...GITHUB_OIDC_EVENT_NAMES]).toEqual([
      "schedule",
      "workflow_dispatch",
      "push",
    ]);
    expect(Object.keys(pins).sort()).toEqual(
      [
        "audience",
        "environment",
        "jobWorkflowRefs",
        "repository",
        "repositoryId",
      ].sort(),
    );
  });
});

describe("verify (4.4)", () => {
  it("accepts a good token and returns its claims", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const c: Claims = await verify(await sign(good()), pins, opts(srv));
    expect(c.repository_id).toBe("1");
    expect(c.event_name).toBe("schedule");
    expect(srv.urls).toEqual([GITHUB_OIDC_JWKS_URL]);
  });

  it("accepts workflow_dispatch", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const c = await verify(
      await sign({ ...good(), event_name: "workflow_dispatch" }),
      pins,
      opts(srv),
    );
    expect(c.event_name).toBe("workflow_dispatch");
  });

  it("accepts push on refs/heads/main", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const c = await verify(
      await sign({
        ...good(),
        ...releaseRefs(pins.repository),
        event_name: "push",
      }),
      pins,
      opts(srv),
    );
    expect(c.event_name).toBe("push");
    expect(releaseEvents(c)).toBe("workflow_dispatch,push");
  });

  it("advertises the planned event only to the same parent and reusable job under the previous trigger", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const manual = { ...good(), event_name: "workflow_dispatch" };
    const caller = await verify(
      await sign({ ...manual, ...releaseRefs(pins.repository) }),
      pins,
      opts(srv),
    );
    expect(releaseEvents(caller)).toBe("workflow_dispatch,push");
    expect(
      releaseEvents(await verify(await sign(manual), pins, opts(srv))),
    ).toBeUndefined();
    const monitor = `${pins.repository}/.github/workflows/prodclean-monitor.yml@refs/heads/main`;
    const token = await sign({
      ...caller,
      job_workflow_ref: monitor,
      event_name: "push",
    });
    expect(
      await codeOf(
        verify(token, { ...pins, jobWorkflowRefs: [monitor] }, opts(srv)),
      ),
    ).toBe("job_workflow_ref");
  });

  it("refuses malformed input", async () => {
    const srv = jwksServer(() => [key.jwk]);
    for (const jwt of ["", "a.b.c", "not a jwt", "a.b", "....."])
      expect(await codeOf(verify(jwt, pins, opts(srv)))).toBe("malformed");
    expect(srv.calls).toBe(0);
  });

  it("RS256 only: none, HS256 and RS512 are refused before any key fetch", async () => {
    const srv = jwksServer(() => [key.jwk]);
    for (const alg of ["none", "HS256", "RS512", "ES256"])
      expect(
        await codeOf(
          verify(await sign(good(), key, { alg, kid: "k1" }), pins, opts(srv)),
        ),
      ).toBe("alg");
    expect(srv.calls).toBe(0);
  });

  it("refuses a missing kid", async () => {
    const srv = jwksServer(() => [key.jwk]);
    expect(
      await codeOf(
        verify(await sign(good(), key, { alg: "RS256" }), pins, opts(srv)),
      ),
    ).toBe("kid");
  });

  it("refuses a bad signature (right kid, other key)", async () => {
    const srv = jwksServer(() => [key.jwk]);
    expect(
      await codeOf(
        verify(
          await sign(good(), other, { alg: "RS256", kid: "k1" }),
          pins,
          opts(srv),
        ),
      ),
    ).toBe("signature");
  });

  it("refuses a tampered payload", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const [h, , s] = (await sign(good())).split(".");
    const forged = `${h}.${b64u(JSON.stringify({ ...good(), repository_id: "2" }))}.${s}`;
    expect(await codeOf(verify(forged, pins, opts(srv)))).toBe("signature");
  });

  const claimCases: [string, Record<string, unknown>, string][] = [
    ["iss", { iss: "https://evil.example" }, "iss"],
    ["aud", { aud: "https://api.open-artifacts.app" }, "aud"],
    ["aud array", { aud: [pins.audience] }, "aud"],
    ["repository_id", { repository_id: "2" }, "repository_id"],
    ["repository_id number", { repository_id: 1 }, "repository_id"],
    ["repository", { repository: "evil/open-artifacts" }, "repository"],
    ["ref", { ref: "refs/heads/feature" }, "ref"],
    [
      "job_workflow_ref",
      {
        job_workflow_ref:
          "open-artifacts-ai/open-artifacts-cloud/.github/workflows/other.yml@refs/heads/main",
      },
      "job_workflow_ref",
    ],
    ["push without a parent", { event_name: "push" }, "workflow_ref"],
    [
      "wrong parent",
      {
        event_name: "push",
        workflow_ref: `${pins.repository}/.github/workflows/unrelated.yml@refs/heads/main`,
      },
      "workflow_ref",
    ],
    [
      "wrong release ref",
      {
        event_name: "push",
        workflow_ref: `${pins.repository}/.github/workflows/release.yml@refs/heads/feature`,
      },
      "workflow_ref",
    ],
    ["environment", { environment: "production" }, "environment"],
    ["event_name", { event_name: "pull_request" }, "event_name"],
    [
      "event_name pull_request_target",
      { event_name: "pull_request_target" },
      "event_name",
    ],
    ["event_name release", { event_name: "release" }, "event_name"],
    [
      "runner_environment",
      { runner_environment: "self-hosted" },
      "runner_environment",
    ],
  ];
  for (const [name, patch, code] of claimCases)
    it(`refuses a wrong ${name}`, async () => {
      const srv = jwksServer(() => [key.jwk]);
      expect(
        await codeOf(
          verify(await sign({ ...good(), ...patch }), pins, opts(srv)),
        ),
      ).toBe(code);
    });

  it("accepts any sub (not a 4.4 pin: a custom OIDC sub template still verifies)", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const sub =
      "repo:open-artifacts-ai/open-artifacts-cloud:ref:refs/heads/main";
    await expect(
      verify(await sign({ ...good(), sub }), pins, opts(srv)),
    ).resolves.toMatchObject({ sub });
  });

  it("refuses a token missing any claim", async () => {
    for (const k of Object.keys(good())) {
      const srv = jwksServer(() => [key.jwk]);
      const c = good();
      delete c[k];
      await expect(
        verify(await sign(c), pins, opts(srv)),
        k,
      ).rejects.toBeInstanceOf(OidcError);
    }
  });

  it("exp with 60 s skew", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const c = { ...good(), iat: S - 200, nbf: S - 200, exp: S - 60 };
    await expect(verify(await sign(c), pins, opts(srv))).resolves.toBeTruthy();
    expect(
      await codeOf(verify(await sign({ ...c, exp: S - 61 }), pins, opts(srv))),
    ).toBe("exp");
  });

  it("nbf and iat with 60 s skew", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const c = { ...good(), iat: S + 60, nbf: S + 60, exp: S + 300 };
    await expect(verify(await sign(c), pins, opts(srv))).resolves.toBeTruthy();
    expect(
      await codeOf(verify(await sign({ ...c, nbf: S + 61 }), pins, opts(srv))),
    ).toBe("nbf");
    expect(
      await codeOf(verify(await sign({ ...c, iat: S + 61 }), pins, opts(srv))),
    ).toBe("iat");
  });

  it("exp - iat <= 600", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const c = { ...good(), iat: S - 10, exp: S + 590 };
    await expect(verify(await sign(c), pins, opts(srv))).resolves.toBeTruthy();
    expect(
      await codeOf(verify(await sign({ ...c, exp: S + 591 }), pins, opts(srv))),
    ).toBe("lifetime");
  });

  it("a fetch error fails closed", async () => {
    const srv = jwksServer(() => [key.jwk], false);
    expect(await codeOf(verify(await sign(good()), pins, opts(srv)))).toBe(
      "jwks",
    );
  });

  it("a non-200 or junk JWKS fails closed", async () => {
    for (const res of [
      () => new Response("no", { status: 500 }),
      () => new Response("not json"),
      () => new Response(JSON.stringify({ keys: "x" })),
    ]) {
      const o = {
        ...opts(jwksServer(() => [])),
        fetch: (async () => res()) as typeof fetch,
      };
      expect(await codeOf(verify(await sign(good()), pins, o))).toBe("jwks");
    }
  });
});

describe("JWKS cache (4.4: 10 min; unknown kid refetch once per 60 s)", () => {
  it("reuses the keys within 10 minutes, refetches after", async () => {
    const srv = jwksServer(() => [key.jwk]);
    const jwks = new JwksCache();
    const o = (now: number) => ({
      fetch: srv.fetch,
      now: () => now,
      jwks,
      cache: null,
    });
    const jwt = await sign(good());
    await verify(jwt, pins, o(T));
    await verify(jwt, pins, o(T + 59_999));
    expect(srv.calls).toBe(1);
    const late = await sign({
      ...good(),
      iat: S + 600,
      nbf: S + 600,
      exp: S + 700,
    });
    await verify(late, pins, o(T + 599_999));
    expect(srv.calls).toBe(1);
    await verify(late, pins, o(T + 600_000));
    expect(srv.calls).toBe(2);
  });

  it("an unknown kid refetches at most once per 60 s", async () => {
    let keys = [key.jwk];
    const srv = jwksServer(() => keys);
    const jwks = new JwksCache();
    const o = (now: number) => ({
      fetch: srv.fetch,
      now: () => now,
      jwks,
      cache: null,
    });
    await verify(await sign(good()), pins, o(T));
    expect(srv.calls).toBe(1);
    const rotated = await sign(good(), other);
    // k2 unknown: one refetch, still unknown (GitHub has not published it).
    expect(await codeOf(verify(rotated, pins, o(T + 1000)))).toBe("kid");
    expect(srv.calls).toBe(2);
    // Within 60 s of that refetch: no further fetch.
    expect(await codeOf(verify(rotated, pins, o(T + 60_999)))).toBe("kid");
    expect(srv.calls).toBe(2);
    // GitHub publishes k2; after 60 s the refetch finds it.
    keys = [key.jwk, other.jwk];
    await expect(verify(rotated, pins, o(T + 61_000))).resolves.toBeTruthy();
    expect(srv.calls).toBe(3);
  });

  it("uses the Cache API when given one, and fills it", async () => {
    const store = new Map<string, Response>();
    const url = (r: RequestInfo) => (r instanceof Request ? r.url : String(r));
    const cache = {
      match: async (r: RequestInfo) => store.get(url(r))?.clone(),
      put: async (r: RequestInfo, res: Response) => {
        store.set(url(r), res.clone());
      },
    } as unknown as Cache;
    const srv = jwksServer(() => [key.jwk]);
    const jwt = await sign(good());
    const o = () => ({
      fetch: srv.fetch,
      now: () => T,
      jwks: new JwksCache(),
      cache,
    });
    await verify(jwt, pins, o());
    expect(srv.calls).toBe(1);
    expect(store.has(GITHUB_OIDC_JWKS_URL)).toBe(false);
    const put = store.get(JWKS_CACHE_KEY);
    expect(put?.headers.get("cache-control")).toBe("max-age=600");
    expect(put?.headers.get("x-oa-fetched-at")).toBe(String(T));
    // A fresh isolate (new JwksCache) reads the cached copy, no fetch.
    await verify(jwt, pins, o());
    expect(srv.calls).toBe(1);
  });

  it("a cached copy keeps its fetch time: 10 min from the fetch, not the read", async () => {
    const store = new Map<string, Response>();
    const url = (r: RequestInfo) => (r instanceof Request ? r.url : String(r));
    const cache = {
      match: async (r: RequestInfo) => store.get(url(r))?.clone(),
      put: async (r: RequestInfo, res: Response) => {
        store.set(url(r), res.clone());
      },
    } as unknown as Cache;
    const srv = jwksServer(() => [key.jwk]);
    const jwt = await sign(good());
    await verify(jwt, pins, {
      fetch: srv.fetch,
      now: () => T,
      jwks: new JwksCache(),
      cache,
    });
    expect(srv.calls).toBe(1);
    // A fresh isolate at 9 min reads the copy; at 10 min from the original
    // fetch it refetches, though it read the copy only a minute earlier.
    const late = await sign({
      ...good(),
      iat: S + 540,
      nbf: S + 540,
      exp: S + 700,
    });
    const jwks = new JwksCache();
    const o = (now: number) => ({
      fetch: srv.fetch,
      now: () => now,
      jwks,
      cache,
    });
    await verify(late, pins, o(T + 540_000));
    expect(srv.calls).toBe(1);
    await verify(late, pins, o(T + 600_000));
    expect(srv.calls).toBe(2);
  });

  it("ignores a cached copy with no fetch time, a future one, or one past 10 min", async () => {
    const body = JSON.stringify({ keys: [key.jwk] });
    for (const at of [null, String(T + 1), String(T - 600_000)]) {
      const headers: Record<string, string> = {};
      if (at !== null) headers["x-oa-fetched-at"] = at;
      const cache = {
        match: async () => new Response(body, { headers }),
        put: async () => {},
      } as unknown as Cache;
      const srv = jwksServer(() => [key.jwk]);
      await verify(await sign(good()), pins, {
        fetch: srv.fetch,
        now: () => T,
        jwks: new JwksCache(),
        cache,
      });
      expect(srv.calls).toBe(1);
    }
  });

  it("a deferred pre-refresh importKey cannot overwrite a refreshed key with the same kid", async () => {
    const rotatedSameKid: Key = {
      priv: other.priv,
      jwk: { ...other.jwk, kid: key.jwk.kid },
    };
    let keys = [key.jwk];
    const srv = jwksServer(() => keys);
    const jwks = new JwksCache();
    const o = (now: number) => ({
      fetch: srv.fetch,
      now: () => now,
      jwks,
      cache: null,
    });

    const jwtOld = await sign(good(), key);
    const lateClaims = {
      ...good(),
      iat: S + 600,
      nbf: S + 600,
      exp: S + 700,
    };
    const jwtNew = await sign(lateClaims, rotatedSameKid);
    const jwtOldLate = await sign(lateClaims, key);

    let signalFirstImport!: () => void;
    const firstImportStarted = new Promise<void>((r) => {
      signalFirstImport = r;
    });
    let releaseFirstImport!: () => void;
    const firstImportGate = new Promise<void>((r) => {
      releaseFirstImport = r;
    });

    const origImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    let importCalls = 0;
    const spy = vi.spyOn(crypto.subtle, "importKey").mockImplementation(((
      ...args: Parameters<SubtleCrypto["importKey"]>
    ) => {
      importCalls++;
      const p = origImportKey(...args);
      if (importCalls === 1) {
        signalFirstImport();
        return firstImportGate.then(() => p);
      }
      return p;
    }) as SubtleCrypto["importKey"]);

    try {
      const req1 = verify(jwtOld, pins, o(T));
      await firstImportStarted;
      expect(jwks.generation).toBe(1);

      // Rotate the key material under the same kid and trigger a JWKS refresh.
      keys = [rotatedSameKid.jwk];
      await expect(verify(jwtNew, pins, o(T + 600_000))).resolves.toBeTruthy();
      expect(jwks.generation).toBe(2);
      expect(srv.calls).toBe(2);

      // Let the pre-refresh import finish; it must not reinsert the stale key.
      releaseFirstImport();
      await expect(req1).resolves.toBeTruthy();

      // Subsequent verifications must use the refreshed key, not the stale one.
      await expect(verify(jwtNew, pins, o(T + 600_001))).resolves.toBeTruthy();
      expect(await codeOf(verify(jwtOldLate, pins, o(T + 600_001)))).toBe(
        "signature",
      );
      expect(srv.calls).toBe(2);
    } finally {
      releaseFirstImport();
      spy.mockRestore();
    }
  });

  it("publishes refreshed keys, generation, and imported.clear() atomically across a deferred cache.put", async () => {
    const rotatedSameKid: Key = {
      priv: other.priv,
      jwk: { ...other.jwk, kid: key.jwk.kid },
    };
    let keys = [key.jwk];
    const srv = jwksServer(() => keys);
    const jwks = new JwksCache();

    const store = new Map<string, Response>();
    const url = (r: RequestInfo) => (r instanceof Request ? r.url : String(r));
    let putCalls = 0;
    let signalSecondPut!: () => void;
    const secondPutStarted = new Promise<void>((r) => {
      signalSecondPut = r;
    });
    let releaseSecondPut!: () => void;
    const secondPutGate = new Promise<void>((r) => {
      releaseSecondPut = r;
    });

    const cache = {
      match: async (r: RequestInfo) => store.get(url(r))?.clone(),
      put: async (r: RequestInfo, res: Response) => {
        putCalls++;
        if (putCalls === 2) {
          signalSecondPut();
          await secondPutGate;
        }
        store.set(url(r), res.clone());
      },
    } as unknown as Cache;

    const o = (now: number) => ({
      fetch: srv.fetch,
      now: () => now,
      jwks,
      cache,
    });

    const jwtOldK1 = await sign(good(), key);
    const jwtNewK1 = await sign(good(), rotatedSameKid);
    const jwtK2 = await sign(good(), other);

    try {
      // Prime isolate cache with k1 (old key material).
      await expect(verify(jwtOldK1, pins, o(T))).resolves.toBeTruthy();
      expect(jwks.generation).toBe(1);
      expect(jwks.imported.has(key.jwk.kid)).toBe(true);

      // Rotate k1's key material and add k2, then trigger a forced refresh via k2.
      keys = [rotatedSameKid.jwk, other.jwk];
      const refreshReq = verify(jwtK2, pins, o(T + 1_000));
      await secondPutStarted;

      // While cache.put is pending, the new JWKS must not be published alongside
      // the stale imported key: keys/generation/imported stay on the prior snapshot.
      expect(jwks.keys).toEqual([key.jwk]);
      expect(jwks.generation).toBe(1);
      expect(await codeOf(verify(jwtK2, pins, o(T + 1_001)))).toBe("kid");

      // Once cache.put finishes, keys, generation, and imported.clear() publish together.
      releaseSecondPut();
      await expect(refreshReq).resolves.toBeTruthy();
      expect(jwks.generation).toBe(2);
      await expect(verify(jwtNewK1, pins, o(T + 1_002))).resolves.toBeTruthy();
      expect(await codeOf(verify(jwtOldK1, pins, o(T + 1_002)))).toBe(
        "signature",
      );
    } finally {
      releaseSecondPut();
    }
  });

  it("an older overlapping refresh completing last cannot roll back a newer keyset", async () => {
    const rotatedSameKid: Key = {
      priv: other.priv,
      jwk: { ...other.jwk, kid: key.jwk.kid },
    };
    const jwks = new JwksCache();

    let fetchCalls = 0;
    let signalFirstFetch!: () => void;
    const firstFetchStarted = new Promise<void>((r) => {
      signalFirstFetch = r;
    });
    let releaseFirstFetch!: () => void;
    const firstFetchGate = new Promise<void>((r) => {
      releaseFirstFetch = r;
    });

    const mockFetch = (async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        signalFirstFetch();
        await firstFetchGate;
        return new Response(JSON.stringify({ keys: [key.jwk] }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ keys: [rotatedSameKid.jwk] }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const o = (now: number) => ({
      fetch: mockFetch,
      now: () => now,
      jwks,
      cache: null,
    });

    const jwtOldK1 = await sign(good(), key);
    const jwtNewK1 = await sign(good(), rotatedSameKid);

    try {
      // Refresh 1 (older, seq=1) starts first and pauses in fetch.
      const req1 = verify(jwtOldK1, pins, o(T));
      await firstFetchStarted;
      expect(jwks.refreshSeq).toBe(1);
      expect(jwks.appliedSeq).toBe(0);

      // Refresh 2 (newer, seq=2) overlaps and completes first with rotated key.
      await expect(verify(jwtNewK1, pins, o(T + 1_000))).resolves.toBeTruthy();
      expect(jwks.refreshSeq).toBe(2);
      expect(jwks.appliedSeq).toBe(2);
      expect(jwks.generation).toBe(1);
      expect(jwks.fetchedAt).toBe(T + 1_000);
      expect(jwks.keys).toEqual([rotatedSameKid.jwk]);

      // Refresh 1 completes last; it must not roll back the newer keyset.
      releaseFirstFetch();
      expect(await codeOf(req1)).toBe("signature");
      expect(jwks.appliedSeq).toBe(2);
      expect(jwks.generation).toBe(1);
      expect(jwks.fetchedAt).toBe(T + 1_000);
      expect(jwks.keys).toEqual([rotatedSameKid.jwk]);

      // Subsequent verifications still use the newer keyset without refetching.
      await expect(verify(jwtNewK1, pins, o(T + 1_001))).resolves.toBeTruthy();
      expect(await codeOf(verify(jwtOldK1, pins, o(T + 1_001)))).toBe(
        "signature",
      );
      expect(fetchCalls).toBe(2);
    } finally {
      releaseFirstFetch();
    }
  });
});

describe("pinsFromEnv (4.4, 6.3)", () => {
  const env = {
    OIDC_AUDIENCE: pins.audience,
    OIDC_REPOSITORY: pins.repository,
    OIDC_REPOSITORY_ID: pins.repositoryId,
    OIDC_JOB_WORKFLOW_REFS: ` ${pins.jobWorkflowRefs[0]} , other.yml@refs/heads/main,, `,
    OIDC_ENVIRONMENT: "redline-staging",
  };

  it("reads every OIDC_* var; refs are a trimmed comma list", () => {
    expect(GITHUB_OIDC_ENVIRONMENT).toBe("redline-staging");
    expect(pinsFromEnv(env)).toEqual({
      ...pins,
      jobWorkflowRefs: [pins.jobWorkflowRefs[0], "other.yml@refs/heads/main"],
    });
  });

  it("null when any var is missing or empty (fails closed)", () => {
    for (const k of Object.keys(env) as (keyof typeof env)[]) {
      expect(pinsFromEnv({ ...env, [k]: undefined }), k).toBeNull();
      expect(pinsFromEnv({ ...env, [k]: "" }), k).toBeNull();
    }
    expect(pinsFromEnv({ ...env, OIDC_JOB_WORKFLOW_REFS: " , ," })).toBeNull();
  });

  it("OIDC_ENVIRONMENT cannot widen the 4.4 environment pin", () => {
    expect(pinsFromEnv({ ...env, OIDC_ENVIRONMENT: "production" })).toBeNull();
  });
});

describe("JWKS fails closed (4.4)", () => {
  it("a stale key set is never reused when the refetch fails", async () => {
    let up = true;
    const srv = {
      fetch: (async () => {
        if (!up) throw new Error("network down");
        return new Response(JSON.stringify({ keys: [key.jwk] }));
      }) as typeof fetch,
    };
    const jwks = new JwksCache();
    const o = (now: number) => ({
      fetch: srv.fetch,
      now: () => now,
      jwks,
      cache: null,
    });
    await verify(await sign(good()), pins, o(T));
    up = false;
    const late = await sign({
      ...good(),
      iat: S + 600,
      nbf: S + 600,
      exp: S + 700,
    });
    expect(await codeOf(verify(late, pins, o(T + 600_000)))).toBe("jwks");
  });

  it("an RSA key in the JWKS does not admit a non-RS256 header", async () => {
    const srv = jwksServer(() => [key.jwk]);
    for (const alg of ["RS384", "PS256", "ES256", "HS256", "none"]) {
      const jwt = await sign(good(), key, { alg, kid: "k1" });
      expect(await codeOf(verify(jwt, pins, opts(srv))), alg).toBe("alg");
    }
    expect(srv.calls).toBe(0);
  });
});
