import type { Env as OaEnv } from "@oa/provision/names";
import type { SharedBindings } from "@oa/provision/shared";

/** One workspace the membership index lists for a person (provisioning's MemberLookup). */
export interface MemberHit {
  installId: string;
  role: string;
  slug: string;
  appHost: string;
  /** Sign-in methods the install offers: a subset of ["google", "email"]. */
  methods: string[];
}

/** The RPC surface of provisioning's MemberLookup entrypoint (read only). */
export interface MemberLookupRpc {
  lookup(h1: string): Promise<MemberHit[]>;
}

/** The RPC surface of provisioner's GatewayMemberHash entrypoint. */
export interface MemberHashRpc {
  hashEmail(address: string): Promise<string | null>;
}

export interface Env extends SharedBindings<Fetcher> {
  OA_ENV: OaEnv;
  /** This gateway's public origin, e.g. https://mcp.open-artifacts.app. */
  GATEWAY_ORIGIN: string;
  /** This env's dispatch namespace: hosted installs' user Workers. */
  DISPATCHER?: DispatchNamespace;
  /** The gateway's own D1: clients, grants, codes, tokens (migrations/). */
  GATEWAY_DB: D1Database;
  /** The platform D1, read only: install state, so a gone install stops at once. */
  PLATFORM_DB: D1Database;
  /** Worker secret: base64 of 32 bytes, the AES-256-GCM key for upstream tokens. */
  GATEWAY_TOKEN_KEY?: string;
  /** Per-IP limit on POST /oauth/register and on consent approvals. */
  RL_GW_REGISTER?: RateLimit;
  /** Per-client limit on POST /oauth/token and /oauth/revoke. */
  RL_GW_TOKEN?: RateLimit;
  /** Per-grant limit on /mcp. */
  RL_GW_MCP?: RateLimit;

  // --- Hosted sign-in (Slice 3). All optional: without them the gateway
  // serves only the custom-URL consent it had before. ---------------------
  /** The env's app domain; the broker is at auth.<APP_DOMAIN>. */
  APP_DOMAIN?: string;
  CONTENT_DOMAIN?: string;
  /** The sender of sign-in code emails (the WELCOME_FROM of provisioning). */
  WELCOME_FROM?: string;
  /** Worker secret: the gateway's Ed25519 PKCS#8 key at the auth broker (principal i0000gateway). */
  GATEWAY_BROKER_KEY?: string;
  /** Service binding: provisioner's GatewayMemberHash entrypoint. */
  MEMBER_HASH?: MemberHashRpc;
  /** Fallback/test-only key for hashing member addresses when MEMBER_HASH is unbound. */
  MEMBER_HASH_KEY?: string;
  /** Service binding: provisioning's MemberLookup entrypoint. */
  MEMBERS?: MemberLookupRpc;
  /** The auth broker, for the Google redeem. */
  AUTH_BROKER?: Fetcher;
  /** Only so BrokerGate can hand it to an install. */
  DIRECTORY_BROKER?: Fetcher;
  AUTH_BROKER_ORIGIN?: string;
  DIRECTORY_BROKER_ORIGIN?: string;
  /** Only so BillingGate can hand it to an install. */
  BILLING?: Fetcher;
  /**
   * Provisioning's LoginChangeGate entrypoint: ONLY for this Worker's narrow
   * OptoutGate (POST /optouts/check, /optouts/mint) and SharingGate (signed
   * cross-instance relay). Never forwarded to an install as ctx.props.LOGIN
   * or LOGIN_EDITABLE (cloud #869).
   */
  LOGIN?: Fetcher;
  /**
   * Read-only host -> install map (oa-<p>-hosts): ONLY so SharingGate can
   * verify custom-subdomain recipients (cloud #1090 / #869).
   */
  HOSTS?: KVNamespace;
  /** send_email binding (no fixed destination) for sign-in codes. */
  WELCOME_EMAIL?: SendEmail;
  /** Per-IP limit on starting a hosted sign-in. */
  RL_GW_SIGNIN?: RateLimit;

  // --- Connector directory domain verification (optional Worker secrets). ---
  /** Plain-text verification token served at /.well-known/openai-apps-challenge. */
  OPENAI_APPS_CHALLENGE?: string;
  /** JSON verification payload served at /.well-known/google-connected-apps. */
  GOOGLE_CONNECTED_APPS_CHALLENGE?: string;
}
