import type {
  ApiErrorCode,
  OidcWorkflow,
  PrincipalKind,
  TokenKind,
  TokenScope,
} from "@oa/provisioning-contract";

/**
 * An authenticated caller (design v7 4.1). Both bearer kinds (`oat_` and
 * OAuth) are `kind: "token"`; the surface goes only into audit detail.
 * - actorKey: idempotency and audit (`admin:<email>`, `token:<tokenId>`,
 *   `oidc:<repository_id>`, `user:<sub>`, `system:<name>`).
 * - rateKey: the rate-limit key; a token shares its admin's (`admin:<email>`).
 * - hd: self-serve users only (the Google Workspace domain the sign-in
 *   recorded; absent for a personal Google account). Self-serve create
 *   with no hd accepts only gmail.com / googlemail.com emails; `test.invalid` marks an OIDC test user (4.4), refused outside staging.
 * - tokenKind, client, tokenExpiresAt: tokens only, from the row; audit
 *   `via` and `client` (9A.8), R1's token kind and expiry. `client` is the
 *   sanitized client name (oauth), null for `oat`.
 * - scopes: tokens only, always from the row, never the request.
 * - authAt: the session's sign-in time (R11 reauth); null for tokens. For a
 *   session it always equals `session.authAt` (kept top-level so authz and
 *   /me read one field for every kind).
 * - session: admin and user sessions only; W5a owns this shape and W5b
 *   adopts it. Absent for every bearer and OIDC principal.
 *   - hash: `sessions.id_hash` (sha256 of the sid, 4.5); mintAgentToken and
 *     the OAuth grant bind to it, logout revokes by it.
 *   - csrf: the session's CSRF token (HMAC of the sid, 4.5), the one /me
 *     returns and checkCsrf compares.
 *   - expiresAt: the session's end (ms; /me sessionExpiresAt, the OAuth
 *     refresh cap).
 *   - authAt: the last Google sign-in for this session (ms; a reauth moves
 *     it, the sid and expiry stay).
 */
export type Principal = {
  kind: PrincipalKind;
  actorKey: string;
  rateKey: string;
  label: string;
  scopes: readonly TokenScope[];
  email?: string;
  hd?: string;
  /** Sign-up session identity provider (open-artifacts#5958). */
  authProvider?: "google" | "microsoft" | "github" | "apple";
  /** True only when the signup callback verified mailbox ownership with the provider. */
  emailVerified?: boolean;
  tokenKind?: TokenKind;
  client?: string | null;
  tokenExpiresAt?: number;
  sub?: string;
  tokenId?: string;
  authAt?: number | null;
  session?: PrincipalSession;
  /** OIDC only: the pinned workflow behind the JWT (authorize, #1053). */
  oidcWorkflow?: OidcWorkflow;
  /** Accepted events for an authenticated release rehearsal (R1 only). */
  releaseEvents?: string;
  /** Disposable staging fixture mode: create run vs signed delete cleanup. */
  testInstallMode?: "create" | "delete";
  /** GitHub-signed run and attempt for fixture activity only. */
  fixtureRun?: string;
  fixtureAttempt?: string;
  /**
   * The test admin workflow's run, from its JWT (audit only, #1053): who
   * dispatched it, which run, which workflow ref.
   */
  oidcRun?: { actor: string | null; runId: string | null; workflowRef: string };
};

/** A browser session behind a principal (see Principal.session). */
export type PrincipalSession = {
  hash: string;
  csrf: string;
  expiresAt: number;
  authAt: number;
};

/** A refusal before a handler runs; answered with the 3.5 envelope. */
export type Refusal = { refusal: true; code: ApiErrorCode; details?: unknown };

export const refusal = (code: ApiErrorCode, details?: unknown): Refusal =>
  details === undefined
    ? { refusal: true, code }
    : { refusal: true, code, details };

export const isRefusal = (x: Principal | Refusal | null): x is Refusal =>
  x !== null && "refusal" in x;
