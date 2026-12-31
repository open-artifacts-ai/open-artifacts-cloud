#!/usr/bin/env node
// Create, re-run sign-in sessions on, run a readback test hook against, sign a guest in for a shared page on, or delete+purge a disposable staging test install (t-*):
//   node scripts/ops/staging-test-install.ts --slug t-<name> [--version X.Y.Z] [--no-domains] [--role member|admin] [--people=1|2] [--bus [--bus-as=owner|person1|person2]] [--mcp[=1|2]] [--delete]
//   node scripts/ops/staging-test-install.ts --slug t-<name> --sessions [--no-domains] [--role member|admin] [--people=1|2] [--mcp[=1|2]]
//   node scripts/ops/staging-test-install.ts --slug t-<name> --hook comment-email --email <addr>
//   node scripts/ops/staging-test-install.ts --slug t-<name> --guest --artifact <id> [--share-role viewer|commenter|editor]
// Staging only. Uses .github/workflows/staging-test-install.yml (OIDC) so no
// person hands over credentials.
import {
  execFile as execFileCb,
  type SpawnOptionsWithoutStdio,
  spawn,
} from "node:child_process";
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomUUID,
  sign as signBytes,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { viewDispatchedRunLog, watchDispatchedRun } from "./gh-watch-run.ts";
import {
  type ApproveFixtureBusOptions,
  approveFixtureBusInBrowser,
  FIXTURE_ADMIN_EMAIL,
  FIXTURE_BUS_ACTORS,
  FIXTURE_OWNER_EMAIL,
  FIXTURE_ROLES,
  FIXTURE_SECOND_MEMBER_EMAIL,
  FIXTURE_SHARE_ROLES,
  FIXTURE_TEST_DOMAIN,
  type FixtureBrowser,
  type FixtureBusActor,
  type FixtureGuestSessionResult,
  type FixturePersonSession,
  type FixtureRole,
  type FixtureShareRole,
  fixtureGuestSession,
  fixtureHost,
  fixtureMemberSession,
  type fixtureMemberState,
  parseBusPinFromLlms,
  verifyFixtureHealth,
} from "./staging-fixture-session.ts";
import { openSealedNode } from "./staging-test-admin.ts";
import { prepareMcpDir } from "./staging-test-member.ts";

const execFile = promisify(execFileCb);
const REPO = "open-artifacts-ai/open-artifacts-cloud";
export const WORKFLOW = "staging-test-install.yml";
/** R26's HKDF info (apps/provisioner/src/seal.ts SEAL_INFO.redlineCreds). */
export const SEAL_INFO = "oa-redline-creds-v1";
/** Where fixture receipts live (0700, outside any git work tree). */
export const RECEIPT_BASE = join(homedir(), ".oa-redline", "fixtures");
/** Where --mcp writes 0600 MCP client configs (0700, outside any git work tree). */
export const MCP_BASE = join(RECEIPT_BASE, "mcp");
export const BUS_CONTAINER_PREFIX = "oa-bus-";
export const BUS_VOLUME_PREFIX = "oa-bus-home-";
export const BUS_IMAGE_PREFIX = "oa-staging-bus:";
const VERSION_RE = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/;
const INSTALL_ID_RE = /^i[a-z0-9]{11}$/;
const MCP_CONFIG_FILE_RE = /^t-[a-z0-9-]+-\d+-agent-[12]\.json$/;
const JOB_ID_RE = "[A-Za-z0-9_-]{1,64}";
const SEALED_RE = /^oa-seal-v1\.[A-Za-z0-9_.-]+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const FIXTURE_EMAIL_LOCAL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;
const COMMENT_EMAIL_REASON_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const HOOK_REFUSAL_REASON_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const FIXTURE_HOOKS = ["comment-email"] as const;
export type FixtureHookName = (typeof FIXTURE_HOOKS)[number];
const DELETE_PROOF_DOMAIN = "oa-fixture-delete-v1";
const DELETE_PROOF_TTL_MS = 25 * 60_000;
const OPS_DIR = dirname(fileURLToPath(import.meta.url));
const BUS_DOCKERFILE = join(OPS_DIR, "staging-test-bus.Dockerfile");
const BUS_HOME_IN_CONTAINER = "/home/node/.oa-bus";
const BUS_CONNECT_TIMEOUT_MS = 30_000;

export const HELP = `Usage: node scripts/ops/staging-test-install.ts --slug t-<name> [--version X.Y.Z] [--no-domains] [--role member|admin] [--people=1|2] [--bus [--bus-as=owner|person1|person2]] [--mcp[=1|2]]
       node scripts/ops/staging-test-install.ts --slug t-<name> --sessions [--no-domains] [--role member|admin] [--people=1|2] [--mcp[=1|2]]
       node scripts/ops/staging-test-install.ts --slug t-<name> --hook comment-email --email <addr>
       node scripts/ops/staging-test-install.ts --slug t-<name> --guest --artifact <id> [--share-role viewer|commenter|editor]
       node scripts/ops/staging-test-install.ts --slug t-<name> --delete [--install-id <id>]

Creates, queries a readback test hook on, or deletes+purges a disposable staging
test install (t-* with test hooks, ${FIXTURE_TEST_DOMAIN}, email codes) via ${WORKFLOW} on main.

  --slug t-<name>      disposable staging install slug (required)
  --version X.Y.Z      pin on create (shared fixtures accept only staging's current release)
  --no-domains         create an invite-only email-code install with no sign-in domains
                       (like mit-ai) and invite people via the install owner instead of
                       domain-code seeding
  --role member|admin  role for the primary session (default member); with admin, the
                       install owner invites ${FIXTURE_ADMIN_EMAIL} via POST /api/v1/members
                       and signs it in through real email-code browser login
  --people=1|2         interactive sessions to sign in via real email-code browser login
                       (default 1); with 2, signs in a second member (${FIXTURE_SECOND_MEMBER_EMAIL}
                       for --role member, or agent-member@${FIXTURE_TEST_DOMAIN} for --role admin)
                       and returns people: [{ email, role, storageState }, ...] alongside
                       storageState (person 1)
  --bus                also build & run the released @open-artifacts/bus in Docker
                       against the install and approve the machine in the browser
                       (default: as ${FIXTURE_OWNER_EMAIL})
  --bus-as=owner|person1|person2
                       which fixture account approves the Docker bus machine
                       (requires --bus; default owner); person1/person2 reuse that
                       member's signed-in session so bus agents belong to a member
                       with a returned browser storageState; person2 requires --people=2
  --mcp[=1|2]          also mint 1 or 2 PATs (default 1) for person 1's session
                       (same user as storageState) and write distinct 0600 MCP client
                       configs under ~/.oa-redline/fixtures/mcp/ (0700, outside git);
                       PATs are never printed and configs are removed by --delete
  --sessions           sign-in-only mode for an existing saved receipt: re-run people
                       sign-in, Playwright storageState export, and optional --mcp
                       config generation against the install named in the receipt,
                       without creating a new install or requiring --delete
  --hook comment-email call POST /__test/comment-email/latest on an existing t-* fixture
                       using the 0600 receipt's saved unseal key (never prints the hook
                       key; purged on --delete)
  --email <addr>       with --hook comment-email: @${FIXTURE_TEST_DOMAIN} recipient address
  --guest              on an existing t-* fixture: the owner shares --artifact with
                       agent-member+guest@${FIXTURE_TEST_DOMAIN} and signs that guest in
                       through the real email-code browser flow (the hook key is
                       unsealed in memory only, never printed); writes a 0600 guest
                       storageState and prints { email, role: "guest", storageState }
  --artifact <id>      with --guest: the artifact id the owner shares with the guest
  --share-role <role>  with --guest: viewer, commenter, or editor (default viewer)
  --delete             delete AND purge the original install (and stop/remove any
                       Docker bus container/volume, --mcp configs, and saved receipt
                       with its hook unseal key for this slug)
  --install-id <id>    with --delete only: override the saved fixture receipt's install ID
  --help               this text

Staging only. Needs gh (signed in); --bus also needs Docker.`;

export type FixtureCreateAuth =
  | { providers: ["email"]; domains: [string]; domainCodes: true }
  | { providers: ["email"]; domains: [] };

export type FixtureCreateRequest = {
  action: "create";
  slug: string;
  host: string;
  bus: boolean;
  busAs: FixtureBusActor;
  mcp: 0 | 1 | 2;
  people: 1 | 2;
  role: FixtureRole;
  noDomains: boolean;
  version?: string;
  body: {
    requestId: string;
    slug: string;
    ownerEmail: string;
    tier: "team";
    testHooks: true;
    auth: FixtureCreateAuth;
    version?: string;
  };
};

export type FixtureDeleteRequest = {
  action: "delete";
  slug: string;
  host: string;
  installId?: string;
  body: { requestId: string; confirmSlug: string };
};

export type FixtureHookRequest = {
  action: "hook";
  slug: string;
  host: string;
  hook: FixtureHookName;
  email: string;
  body: { email: string };
};

export type FixtureGuestRequest = {
  action: "guest";
  slug: string;
  host: string;
  artifactId: string;
  shareRole: FixtureShareRole;
};

export type FixtureSessionsRequest = {
  action: "sessions";
  slug: string;
  host: string;
  mcp: 0 | 1 | 2;
  people: 1 | 2;
  role: FixtureRole;
  noDomains: boolean;
};

export type FixtureHelpRequest = { action: "help" };

export type FixtureRequest =
  | FixtureCreateRequest
  | FixtureDeleteRequest
  | FixtureHookRequest
  | FixtureGuestRequest
  | FixtureSessionsRequest
  | FixtureHelpRequest;

export function fixtureTestEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  const parts = email.split("@");
  if (
    parts.length !== 2 ||
    !FIXTURE_EMAIL_LOCAL_RE.test(parts[0] ?? "") ||
    parts[1] !== FIXTURE_TEST_DOMAIN
  )
    throw new Error(`--email must be a valid @${FIXTURE_TEST_DOMAIN} address`);
  return email;
}

function parseMcpAndPeopleFlags(argv: readonly string[]): {
  mcp: 0 | 1 | 2;
  people: 1 | 2;
  peopleSet: boolean;
  role: FixtureRole;
  roleSet: boolean;
  busAs: FixtureBusActor;
  busAsSet: boolean;
  hook?: FixtureHookName;
  hookSet: boolean;
  email?: string;
  emailSet: boolean;
  guest: boolean;
  guestSet: boolean;
  sessions: boolean;
  sessionsSet: boolean;
  artifact?: string;
  artifactSet: boolean;
  shareRole: FixtureShareRole;
  shareRoleSet: boolean;
  rest: string[];
} {
  let mcp: 0 | 1 | 2 = 0;
  let mcpSeen = false;
  let people: 1 | 2 = 1;
  let peopleSeen = false;
  let role: FixtureRole = "member";
  let roleSeen = false;
  let busAs: FixtureBusActor = "owner";
  let busAsSeen = false;
  let hook: FixtureHookName | undefined;
  let hookSeen = false;
  let email: string | undefined;
  let emailSeen = false;
  let guest = false;
  let guestSeen = false;
  let sessions = false;
  let sessionsSeen = false;
  let artifact: string | undefined;
  let artifactSeen = false;
  let shareRole: FixtureShareRole = "viewer";
  let shareRoleSeen = false;
  const rest: string[] = [];
  const parseCount = (flag: string, raw: string | undefined): 1 | 2 => {
    if (raw === "1") return 1;
    if (raw === "2") return 2;
    throw new Error(`${flag} expects 1 or 2`);
  };
  const parseRole = (raw: string | undefined): FixtureRole => {
    if ((FIXTURE_ROLES as readonly string[]).includes(raw ?? ""))
      return raw as FixtureRole;
    throw new Error("--role expects member or admin");
  };
  const parseBusAs = (raw: string | undefined): FixtureBusActor => {
    if ((FIXTURE_BUS_ACTORS as readonly string[]).includes(raw ?? ""))
      return raw as FixtureBusActor;
    throw new Error("--bus-as expects owner, person1, or person2");
  };
  const parseHook = (raw: string | undefined): FixtureHookName => {
    if ((FIXTURE_HOOKS as readonly string[]).includes(raw ?? ""))
      return raw as FixtureHookName;
    throw new Error(`--hook expects ${FIXTURE_HOOKS.join(" or ")}`);
  };
  const parseShareRole = (raw: string | undefined): FixtureShareRole => {
    if ((FIXTURE_SHARE_ROLES as readonly string[]).includes(raw ?? ""))
      return raw as FixtureShareRole;
    throw new Error("--share-role expects viewer, commenter, or editor");
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (a === "--slug" || a === "--version" || a === "--install-id") {
      rest.push(a);
      if (i + 1 < argv.length) rest.push(argv[++i] as string);
      continue;
    }
    if (a === "--mcp" || a.startsWith("--mcp=")) {
      if (mcpSeen) throw new Error("--mcp given twice");
      mcpSeen = true;
      if (a.startsWith("--mcp=")) {
        mcp = parseCount("--mcp", a.slice("--mcp=".length));
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          mcp = parseCount("--mcp", next);
          i++;
        } else {
          mcp = 1;
        }
      }
      continue;
    }
    if (a === "--people" || a.startsWith("--people=")) {
      if (peopleSeen) throw new Error("--people given twice");
      peopleSeen = true;
      if (a.startsWith("--people=")) {
        people = parseCount("--people", a.slice("--people=".length));
      } else {
        const next = argv[i + 1];
        people = parseCount("--people", next);
        i++;
      }
      continue;
    }
    if (a === "--role" || a.startsWith("--role=")) {
      if (roleSeen) throw new Error("--role given twice");
      roleSeen = true;
      if (a.startsWith("--role=")) {
        role = parseRole(a.slice("--role=".length));
      } else {
        const next = argv[i + 1];
        role = parseRole(next);
        i++;
      }
      continue;
    }
    if (a === "--bus-as" || a.startsWith("--bus-as=")) {
      if (busAsSeen) throw new Error("--bus-as given twice");
      busAsSeen = true;
      if (a.startsWith("--bus-as=")) {
        busAs = parseBusAs(a.slice("--bus-as=".length));
      } else {
        const next = argv[i + 1];
        busAs = parseBusAs(next);
        i++;
      }
      continue;
    }
    if (a === "--hook" || a.startsWith("--hook=")) {
      if (hookSeen) throw new Error("--hook given twice");
      hookSeen = true;
      if (a.startsWith("--hook=")) {
        hook = parseHook(a.slice("--hook=".length));
      } else {
        const next = argv[i + 1];
        hook = parseHook(next);
        i++;
      }
      continue;
    }
    if (a === "--email" || a.startsWith("--email=")) {
      if (emailSeen) throw new Error("--email given twice");
      emailSeen = true;
      if (a.startsWith("--email=")) {
        email = a.slice("--email=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined)
          throw new Error(
            `--email must be a valid @${FIXTURE_TEST_DOMAIN} address`,
          );
        email = next;
        i++;
      }
      continue;
    }
    if (a === "--guest") {
      if (guestSeen) throw new Error("--guest given twice");
      guestSeen = true;
      guest = true;
      continue;
    }
    if (a === "--sessions") {
      if (sessionsSeen) throw new Error("--sessions given twice");
      sessionsSeen = true;
      sessions = true;
      continue;
    }
    if (a === "--artifact" || a.startsWith("--artifact=")) {
      if (artifactSeen) throw new Error("--artifact given twice");
      artifactSeen = true;
      if (a.startsWith("--artifact=")) {
        artifact = a.slice("--artifact=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-"))
          throw new Error("--artifact expects an artifact id");
        artifact = next;
        i++;
      }
      continue;
    }
    if (a === "--share-role" || a.startsWith("--share-role=")) {
      if (shareRoleSeen) throw new Error("--share-role given twice");
      shareRoleSeen = true;
      if (a.startsWith("--share-role=")) {
        shareRole = parseShareRole(a.slice("--share-role=".length));
      } else {
        const next = argv[i + 1];
        shareRole = parseShareRole(next);
        i++;
      }
      continue;
    }
    rest.push(a);
  }
  return {
    mcp,
    people,
    peopleSet: peopleSeen,
    role,
    roleSet: roleSeen,
    busAs,
    busAsSet: busAsSeen,
    ...(hook === undefined ? {} : { hook }),
    hookSet: hookSeen,
    ...(email === undefined ? {} : { email }),
    emailSet: emailSeen,
    guest,
    guestSet: guestSeen,
    sessions,
    sessionsSet: sessionsSeen,
    ...(artifact === undefined ? {} : { artifact }),
    artifactSet: artifactSeen,
    shareRole,
    shareRoleSet: shareRoleSeen,
    rest,
  };
}

export function fixtureRequest(
  argv: readonly string[],
  requestId: string,
):
  | FixtureCreateRequest
  | FixtureDeleteRequest
  | FixtureHookRequest
  | FixtureGuestRequest
  | FixtureSessionsRequest;
export function fixtureRequest(
  argv: readonly string[],
  requestId: string,
  allowHelp: true,
): FixtureRequest;
export function fixtureRequest(
  argv: readonly string[],
  requestId: string,
  allowHelp?: boolean,
): FixtureRequest {
  const {
    mcp,
    people,
    peopleSet,
    role,
    roleSet,
    busAs,
    busAsSet,
    hook,
    hookSet,
    email,
    emailSet,
    guestSet,
    sessionsSet,
    artifact,
    artifactSet,
    shareRole,
    shareRoleSet,
    rest,
  } = parseMcpAndPeopleFlags(argv);
  const { values } = parseArgs({
    args: rest,
    options: {
      slug: { type: "string" },
      version: { type: "string" },
      bus: { type: "boolean" },
      "no-domains": { type: "boolean" },
      delete: { type: "boolean" },
      "install-id": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help && allowHelp) return { action: "help" };
  const slug = values.slug ?? "";
  const host = fixtureHost(slug);
  const noDomains = values["no-domains"] === true;
  if (hookSet) {
    if (
      values.delete ||
      values["install-id"] !== undefined ||
      values.version !== undefined ||
      values.bus ||
      busAsSet ||
      mcp > 0 ||
      peopleSet ||
      roleSet ||
      noDomains ||
      guestSet ||
      sessionsSet ||
      artifactSet ||
      shareRoleSet
    )
      throw new Error("--hook takes only --slug and --email");
    if (!emailSet || email === undefined)
      throw new Error(
        `--hook ${hook} requires --email <addr>@${FIXTURE_TEST_DOMAIN}`,
      );
    const normalizedEmail = fixtureTestEmail(email);
    return {
      action: "hook",
      slug,
      host,
      hook: hook as FixtureHookName,
      email: normalizedEmail,
      body: { email: normalizedEmail },
    };
  }
  if (emailSet) throw new Error("--email is only valid with --hook");
  if (guestSet) {
    if (
      values.delete ||
      values["install-id"] !== undefined ||
      values.version !== undefined ||
      values.bus ||
      busAsSet ||
      mcp > 0 ||
      peopleSet ||
      roleSet ||
      noDomains ||
      hookSet ||
      emailSet ||
      sessionsSet
    )
      throw new Error(
        "--guest takes only --slug, --artifact, and optional --share-role",
      );
    if (!artifactSet || artifact === undefined || artifact === "")
      throw new Error("--guest requires --artifact <id>");
    return {
      action: "guest",
      slug,
      host,
      artifactId: artifact,
      shareRole,
    };
  }
  if (artifactSet || shareRoleSet)
    throw new Error("--artifact and --share-role are only valid with --guest");
  if (values.delete) {
    if (
      values.version !== undefined ||
      values.bus ||
      busAsSet ||
      mcp > 0 ||
      peopleSet ||
      roleSet ||
      noDomains ||
      sessionsSet
    )
      throw new Error("--delete takes only --slug and optional --install-id");
    const installId = values["install-id"];
    if (installId !== undefined && !INSTALL_ID_RE.test(installId))
      throw new Error("--install-id is not a valid install ID");
    return {
      action: "delete",
      slug,
      host,
      ...(installId === undefined ? {} : { installId }),
      body: { requestId, confirmSlug: slug },
    };
  }
  if (sessionsSet) {
    if (
      values["install-id"] !== undefined ||
      values.version !== undefined ||
      values.bus ||
      busAsSet
    )
      throw new Error(
        "--sessions takes only --slug and optional --no-domains, --role, --people, --mcp",
      );
    return {
      action: "sessions",
      slug,
      host,
      mcp,
      people,
      role,
      noDomains,
    };
  }
  if (values["install-id"] !== undefined)
    throw new Error("--install-id is only valid with --delete");
  if (busAsSet && !values.bus) throw new Error("--bus-as requires --bus");
  if (busAs === "person2" && people < 2)
    throw new Error("--bus-as=person2 requires --people=2");
  if (values.version !== undefined && !VERSION_RE.test(values.version))
    throw new Error("--version expects an exact X.Y.Z release");
  const auth: FixtureCreateAuth = noDomains
    ? { providers: ["email"], domains: [] }
    : {
        providers: ["email"],
        domains: [FIXTURE_TEST_DOMAIN],
        domainCodes: true,
      };
  return {
    action: "create",
    slug,
    host,
    bus: values.bus === true,
    busAs,
    mcp,
    people,
    role,
    noDomains,
    ...(values.version === undefined ? {} : { version: values.version }),
    body: {
      requestId,
      slug,
      ownerEmail: FIXTURE_OWNER_EMAIL,
      tier: "team",
      testHooks: true,
      auth,
      ...(values.version === undefined ? {} : { version: values.version }),
    },
  };
}

export type FixtureOwnerKey = {
  /** Raw 32-byte Ed25519 public key, base64url without padding. */
  publicKey: string;
  /** PKCS#8 DER Ed25519 private key, base64url; stored only in 0600 receipts. */
  privateKeyPkcs8: string;
};

export type FixtureHookReceipt = {
  /** R26 sealed hookKeyOnly envelope (`oa-seal-v1.<epk>.<iv>.<ct>`). */
  sealed: string;
  /** PKCS#8 DER X25519 private key, base64url; stored only in 0600 receipts, stripped on purge and deleted on teardown. */
  recipientPrivateKeyPkcs8: string;
};

// The receipt is written before dispatch and updated as IDs and purge state
// become known so interrupted create/mint/watch/log/cleanup steps remain recoverable.
export type FixtureReceipt = {
  slug: string;
  installId: string | null;
  repositoryId: string | null;
  runId?: string | null;
  requestId: string;
  ownerKey: FixtureOwnerKey;
  hook?: FixtureHookReceipt;
  host?: string;
  version?: string;
  noDomains?: boolean;
  createdAt?: number;
  /** Epoch ms at admission. Authenticated use can extend the 24h lease. */
  initialExpiresAt?: number;
  busRequested?: boolean;
  bus?: FixtureBusInfo;
  mcpConfigs?: string[];
  guest?: FixtureGuestSessionResult;
  remotePurged?: boolean;
};

export function generateOwnerKey(): FixtureOwnerKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ format: "jwk" }).x as string,
    privateKeyPkcs8: privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64url"),
  };
}

export function signOwnerDeleteProof(
  privateKeyPkcs8: string,
  input: { repositoryId: string; installId: string; expiresAt: number },
): string {
  const payload = `${DELETE_PROOF_DOMAIN}\n${input.repositoryId}\n${input.installId}\n${input.expiresAt}`;
  const key = createPrivateKey({
    key: Buffer.from(privateKeyPkcs8, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  const sig = signBytes(null, Buffer.from(payload, "utf8"), key).toString(
    "base64url",
  );
  return `${input.installId}.${input.expiresAt}.${sig}`;
}

export type FixtureBusInfo = {
  container: string;
  volume: string;
  image: string;
  version: string;
  as?: FixtureBusActor;
  email?: string;
};

type CleanupStep = "delete" | "purge";
type CleanupInstall = {
  id: string;
  slug: string;
  appHost: string;
  testHooks: boolean;
  state: string;
  activeJobId: string | null;
};
type CleanupJob = {
  id: string;
  installId: string;
  kind: string;
  status: string;
};
type CleanupClient = {
  read(id: string): Promise<CleanupInstall>;
  start(
    id: string,
    kind: CleanupStep,
    body: { requestId: string; confirmSlug: string },
  ): Promise<CleanupJob>;
  jobEnd(id: string): Promise<CleanupJob>;
};

export async function cleanupFixture(
  receipt: { slug: string; installId: string; requestId: string },
  client: CleanupClient,
): Promise<void> {
  const { slug, installId, requestId } = receipt;
  const host = fixtureHost(slug);
  const read = async () => {
    const target = await client.read(installId);
    if (
      target.id !== installId ||
      target.slug !== slug ||
      target.appHost !== host ||
      !target.testHooks
    )
      throw new Error("staging fixture cleanup identity mismatch");
    return target;
  };
  async function finish(kind: CleanupStep, target: CleanupInstall) {
    const jobId =
      target.activeJobId ??
      (
        await client.start(installId, kind, {
          confirmSlug: slug,
          requestId: createHash("sha256")
            .update(JSON.stringify([installId, requestId, kind]))
            .digest("hex"),
        })
      ).id;
    const job = await client.jobEnd(jobId);
    if (
      job.id !== jobId ||
      job.installId !== installId ||
      job.kind !== kind ||
      job.status !== "done"
    )
      throw new Error(`fixture ${kind} did not complete`);
    return job.id;
  }
  let target = await read();
  if (target.state === "deleted") return;
  if (target.state === "active" || target.state === "suspended") {
    await finish("delete", target);
    target = await read();
  }
  if (target.state !== "deleting")
    throw new Error("fixture is not ready for purge");
  await finish("purge", target);
}

const ANSI_CSI_RE = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`,
  "g",
);
const stripAnsi = (s: string) => s.replace(ANSI_CSI_RE, "");

function markerValue(
  log: string,
  marker: string,
  value: string,
): string | null {
  const clean = stripAnsi(log);
  const re = new RegExp(
    `(?:^|\\s)test-install-${marker}: (${value})(?=\\s|$)`,
    "gm",
  );
  const found = new Set(Array.from(clean.matchAll(re), (m) => m[1]));
  return found.size === 1 ? [...found][0] : null;
}

export type PartialCreateLog = {
  installId: string | null;
  repositoryId: string | null;
  initialExpiresAt?: number;
};

/** Early markers printed immediately after R4 202, before job waits or R26. */
export function parsePartialCreateLog(log: string): PartialCreateLog {
  return {
    ...initialExpiry(log),
    installId: markerValue(log, "id", "i[a-z0-9]{11}"),
    repositoryId: markerValue(log, "repo-id", "[0-9]{1,32}"),
  };
}

export type CreateLog = {
  installId: string;
  initialExpiresAt?: number;
  repositoryId: string;
  slug: string;
  host: string;
  version: string;
  createJob: string;
  credsJob: string;
  sealed: string;
};

/** Parsed markers from a create run's log, or null. */
export function parseCreateLog(
  log: string,
  expectedSlug: string,
): CreateLog | null {
  const expectedHost = fixtureHost(expectedSlug);
  const installId = markerValue(log, "id", "i[a-z0-9]{11}");
  const repositoryId = markerValue(log, "repo-id", "[0-9]{1,32}");
  const slug = markerValue(log, "slug", "[a-z0-9-]+");
  const host = markerValue(log, "app-host", "[a-z0-9.-]+");
  const version = markerValue(log, "version", "[0-9]+\\.[0-9]+\\.[0-9]+");
  const createJob = markerValue(log, "create-job", JOB_ID_RE);
  const credsJob = markerValue(log, "creds-job", JOB_ID_RE);
  const sealed = markerValue(log, "sealed", "oa-seal-v1\\.[A-Za-z0-9_.-]+");
  if (
    !installId ||
    !repositoryId ||
    slug !== expectedSlug ||
    host !== expectedHost ||
    !version ||
    !createJob ||
    !credsJob ||
    !sealed
  )
    return null;
  return {
    installId,
    repositoryId,
    slug,
    host,
    version,
    createJob,
    credsJob,
    sealed,
    ...initialExpiry(log),
  };
}

function initialExpiry(log: string) {
  const expiry = markerValue(log, "initial-expiry", "[0-9]{13}");
  return expiry ? { initialExpiresAt: Number(expiry) } : {};
}

/** True when a delete run's log confirms the exact install was purged. */
export function parseDeleteLog(
  log: string,
  expectedSlug: string,
  expectedInstallId: string,
): boolean {
  return (
    markerValue(log, "id", "i[a-z0-9]{11}") === expectedInstallId &&
    markerValue(log, "slug", "[a-z0-9-]+") === expectedSlug &&
    markerValue(log, "purged", "true") === "true"
  );
}

/** Opened R26 hookKeyOnly payload: hookKey required, admin PAT forbidden. */
export function hookKeyOnlyOf(plain: string): string {
  let v: unknown;
  try {
    v = JSON.parse(plain);
  } catch {
    throw new Error("the sealed credentials are not JSON");
  }
  const o = v as { hookKey?: unknown; pat?: unknown } | null;
  if (!o || typeof o !== "object")
    throw new Error("the sealed credentials are not an object");
  if ("pat" in o && o.pat !== undefined && o.pat !== null)
    throw new Error("disposable fixtures refuse sealed admin PATs");
  if (typeof o.hookKey !== "string" || o.hookKey === "")
    throw new Error("the sealed credentials have no hook key");
  return o.hookKey;
}

export const busNames = (slug: string) => ({
  container: `${BUS_CONTAINER_PREFIX}${fixtureHost(slug).split(".")[0]}`,
  volume: `${BUS_VOLUME_PREFIX}${fixtureHost(slug).split(".")[0]}`,
});

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Node script executed inside the bus container to watch `events.log` via
 * fs.watch until `hub_connect` is written (zero polling/sleeps).
 */
const WATCH_HUB_CONNECT_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const home = process.argv[1];
const logsDir = path.join(home, "logs");
const logFile = path.join(logsDir, "events.log");
const hasConnect = () => {
  try {
    return fs.readFileSync(logFile, "utf8").includes(" hub_connect");
  } catch {
    return false;
  }
};
if (hasConnect()) process.exit(0);
const watchers = [];
const done = (code) => {
  for (const w of watchers) w.close();
  process.exit(code);
};
let watchingLogs = false;
const watchLogs = () => {
  if (watchingLogs || !fs.existsSync(logsDir)) return;
  watchingLogs = true;
  watchers.push(fs.watch(logsDir, () => { if (hasConnect()) done(0); }));
  if (hasConnect()) done(0);
};
watchers.push(fs.watch(home, () => { watchLogs(); if (hasConnect()) done(0); }));
watchLogs();
`;

export type BusRunner = {
  docker: (...args: string[]) => Promise<string>;
  spawnDocker: (
    args: string[],
    options?: SpawnOptionsWithoutStdio,
  ) => ReturnType<typeof spawn>;
  approveBus: typeof approveFixtureBusInBrowser;
};

function dockerErrorText(error: unknown): string {
  if (error && typeof error === "object") {
    const e = error as { stderr?: unknown; message?: unknown };
    const parts = [
      typeof e.stderr === "string" ? e.stderr.trim() : "",
      typeof e.message === "string" ? e.message.trim() : "",
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(": ");
  }
  return String(error);
}

function isDockerNotFound(
  error: unknown,
  kind: "container" | "volume",
): boolean {
  const text = dockerErrorText(error);
  return kind === "container"
    ? /no such container/i.test(text)
    : /no such volume/i.test(text);
}

/**
 * Extracts the XXXX-XXXX approval code from `oa-bus login --no-open` stdout,
 * requiring the exact fixture approval URL `<origin>/bus/approve`. Supports
 * both the released multi-line boxed transcript (UTF-8 or ASCII, with or
 * without ANSI escapes) and the plain single-line login fallback.
 */
export function parseBusLoginApproval(
  output: string,
  origin: string,
): string | null {
  const clean = stripAnsi(output);
  const approveUrl = `${origin}/bus/approve`;
  const legacy = new RegExp(
    `Open ${escapeRegExp(approveUrl)} and type this code to approve this machine: ([A-Z0-9]{4}-[A-Z0-9]{4})(?=\\s|$)`,
  ).exec(clean);
  if (legacy?.[1]) return legacy[1];
  const urlMatch = new RegExp(
    `(?:^|\\s)${escapeRegExp(approveUrl)}(?=\\s|$)`,
    "m",
  ).exec(clean);
  if (!urlMatch) return null;
  const afterUrl = clean.slice(urlMatch.index + urlMatch[0].length);
  const boxMatch = /[|│]\s+([A-Z0-9]{4}-[A-Z0-9]{4})\s+[|│]/.exec(afterUrl);
  return boxMatch?.[1] ?? null;
}

export async function stopFixtureBus(
  slug: string,
  docker: (...args: string[]) => Promise<string>,
): Promise<void> {
  const { container, volume } = busNames(slug);
  try {
    await docker("rm", "-f", container);
  } catch (e) {
    if (!isDockerNotFound(e, "container"))
      throw new Error(
        `failed to remove Docker container ${container}: ${dockerErrorText(e)}`,
      );
  }
  try {
    await docker("volume", "rm", "-f", volume);
  } catch (e) {
    if (!isDockerNotFound(e, "volume"))
      throw new Error(
        `failed to remove Docker volume ${volume}: ${dockerErrorText(e)}`,
      );
  }
}

export async function startFixtureBus(
  opts: {
    slug: string;
    installId: string;
    hookKey: string;
    fetcher: typeof fetch;
    launch?: () => Promise<FixtureBrowser>;
    ownerCookie?: string;
    busAs?: FixtureBusActor;
    busAuth?: ApproveFixtureBusOptions;
  },
  runner: BusRunner,
): Promise<FixtureBusInfo> {
  const host = fixtureHost(opts.slug);
  const origin = `https://${host}`;
  const approveOpts: ApproveFixtureBusOptions | undefined =
    opts.busAuth ??
    (opts.ownerCookie !== undefined
      ? { ownerCookie: opts.ownerCookie }
      : undefined);
  if (
    (approveOpts?.sessionCookie !== undefined &&
      approveOpts.sessionCookie === "") ||
    (approveOpts?.ownerCookie !== undefined && approveOpts.ownerCookie === "")
  )
    throw new Error("bus approval session cookie must be non-empty");
  if (
    opts.busAs !== undefined &&
    opts.busAs !== "owner" &&
    (!approveOpts?.sessionCookie || !approveOpts.expectedEmail)
  )
    throw new Error(
      `non-empty sessionCookie is required for --bus-as=${opts.busAs}`,
    );
  const llmsRes = await opts.fetcher(`${origin}/llms.txt`, {
    redirect: "error",
  });
  if (!llmsRes.ok)
    throw new Error(`fixture /llms.txt failed: HTTP ${llmsRes.status}`);
  const pin = parseBusPinFromLlms(await llmsRes.text());
  const image = `${BUS_IMAGE_PREFIX}${pin.version}`;
  const { container, volume } = busNames(opts.slug);

  await runner.docker(
    "build",
    "-f",
    BUS_DOCKERFILE,
    "--build-arg",
    `BUS_VERSION=${pin.version}`,
    "--build-arg",
    `BUS_INTEGRITY=${pin.integrity}`,
    "-t",
    image,
    OPS_DIR,
  );

  await stopFixtureBus(opts.slug, runner.docker);
  await runner.docker("volume", "create", volume);

  try {
    await new Promise<void>((resolve, reject) => {
      const child = runner.spawnDocker([
        "run",
        "--rm",
        "-v",
        `${volume}:${BUS_HOME_IN_CONTAINER}`,
        image,
        "oa-bus",
        "login",
        "--no-color",
        "--instance",
        origin,
        "--no-open",
        "--home",
        BUS_HOME_IN_CONTAINER,
      ]);
      let out = "";
      let err = "";
      let approvalStarted = false;
      let approvalPromise: Promise<void> | null = null;
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        child.kill("SIGTERM");
        reject(e);
      };
      child.stdout?.on("data", (chunk: Buffer | string) => {
        out += chunk.toString();
        if (approvalStarted) return;
        const code = parseBusLoginApproval(out, origin);
        if (!code) return;
        approvalStarted = true;
        approvalPromise = runner
          .approveBus(
            opts.slug,
            opts.installId,
            opts.hookKey,
            code,
            opts.fetcher,
            opts.launch,
            approveOpts,
          )
          .catch((e: unknown) => {
            fail(e instanceof Error ? e : new Error(String(e)));
          });
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        err += chunk.toString();
      });
      child.once("error", (e) => fail(e));
      child.once("close", (code) => {
        if (settled) return;
        const finish = () => {
          if (settled) return;
          if (!approvalStarted) {
            settled = true;
            reject(
              new Error(
                `oa-bus login exited (${String(code)}) before printing approval code${err ? `: ${err.trim()}` : ""}`,
              ),
            );
            return;
          }
          if (code !== 0) {
            settled = true;
            reject(
              new Error(
                `oa-bus login failed with exit ${String(code)}${err ? `: ${err.trim()}` : ""}`,
              ),
            );
            return;
          }
          settled = true;
          resolve();
        };
        if (approvalPromise) void approvalPromise.then(finish);
        else finish();
      });
    });

    await runner.docker(
      "run",
      "-d",
      "--name",
      container,
      "-v",
      `${volume}:${BUS_HOME_IN_CONTAINER}`,
      image,
      "oa-bus",
      "daemon",
      "--home",
      BUS_HOME_IN_CONTAINER,
    );

    await new Promise<void>((resolve, reject) => {
      const watch = runner.spawnDocker(
        [
          "exec",
          container,
          "node",
          "-e",
          WATCH_HUB_CONNECT_SCRIPT,
          BUS_HOME_IN_CONTAINER,
        ],
        { signal: AbortSignal.timeout(BUS_CONNECT_TIMEOUT_MS) },
      );
      let err = "";
      watch.stderr?.on("data", (c: Buffer | string) => {
        err += c.toString();
      });
      watch.once("error", (e) => reject(e));
      watch.once("close", (code) => {
        if (code === 0) resolve();
        else
          reject(
            new Error(
              `oa-bus daemon did not connect in time (exit ${String(code)})${err ? `: ${err.trim()}` : ""}`,
            ),
          );
      });
    });

    await runner.docker(
      "exec",
      container,
      "oa-bus",
      "status",
      "--home",
      BUS_HOME_IN_CONTAINER,
    );

    return {
      container,
      volume,
      image,
      version: pin.version,
      ...(opts.busAs && opts.busAs !== "owner"
        ? {
            as: opts.busAs,
            ...(approveOpts?.expectedEmail
              ? { email: approveOpts.expectedEmail }
              : {}),
          }
        : {}),
    };
  } catch (e) {
    let cleanupErr: unknown;
    try {
      await stopFixtureBus(opts.slug, runner.docker);
    } catch (ce) {
      cleanupErr = ce;
    }
    if (cleanupErr) {
      const msg = e instanceof Error ? e.message : String(e);
      const cmsg =
        cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      throw new Error(`${msg} (bus cleanup also failed: ${cmsg})`);
    }
    throw e;
  }
}

export type FixtureCommentEmailRecord = {
  email: string;
  reason: string;
  artifactId: string;
  threadId: string;
  at: number;
};

export type FixtureCommentEmailResult =
  | { found: true; latest: FixtureCommentEmailRecord }
  | { found: false; latest: null };

/**
 * Verifies `/healthz` identity on a `t-*` staging fixture, then calls
 * `POST /__test/comment-email/latest` with the unsealed hook key.
 * Returns ONLY explicitly allowlisted non-secret fields; distinguishes
 * authenticated `no_email` 404 (`found: false`) from rejected/unknown 404s.
 */
export async function readFixtureCommentEmail(opts: {
  slug: string;
  installId: string;
  hookKey: string;
  email: string;
  fetcher?: typeof fetch;
}): Promise<FixtureCommentEmailResult> {
  const host = fixtureHost(opts.slug);
  const email = fixtureTestEmail(opts.email);
  if (typeof opts.hookKey !== "string" || opts.hookKey === "")
    throw new Error("fixture hook key is empty");
  const fetcher = opts.fetcher ?? fetch;
  await verifyFixtureHealth(host, opts.installId, fetcher);
  const origin = `https://${host}`;
  const res = await fetcher(`${origin}/__test/comment-email/latest`, {
    method: "POST",
    redirect: "error",
    headers: {
      origin,
      "content-type": "application/json",
      authorization: `Bearer ${opts.hookKey}`,
    },
    body: JSON.stringify({ email }),
  });
  if (res.status === 200) {
    const raw = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (
      !raw ||
      typeof raw !== "object" ||
      raw.email !== email ||
      typeof raw.reason !== "string" ||
      !COMMENT_EMAIL_REASON_RE.test(raw.reason) ||
      typeof raw.artifactId !== "string" ||
      raw.artifactId.length === 0 ||
      raw.artifactId.length > 128 ||
      typeof raw.threadId !== "string" ||
      raw.threadId.length === 0 ||
      raw.threadId.length > 128 ||
      typeof raw.at !== "number" ||
      !Number.isFinite(raw.at) ||
      raw.at <= 0
    )
      throw new Error("/__test/comment-email/latest: malformed response");
    return {
      found: true,
      latest: {
        email: raw.email,
        reason: raw.reason,
        artifactId: raw.artifactId,
        threadId: raw.threadId,
        at: raw.at,
      },
    };
  }
  if (res.status === 404) {
    const body = (await res.json().catch(() => null)) as {
      error?: { details?: { reason?: unknown } };
    } | null;
    const reason = body?.error?.details?.reason;
    if (reason === "no_email") return { found: false, latest: null };
    if (typeof reason === "string" && HOOK_REFUSAL_REASON_RE.test(reason))
      throw new Error(`/__test/comment-email/latest refused: ${reason}`);
    throw new Error(
      "/__test/comment-email/latest: HTTP 404 (hook key rejected or test hooks disabled)",
    );
  }
  throw new Error(`/__test/comment-email/latest: HTTP ${res.status}`);
}

function receiptPath(dir: string, slug: string): string {
  fixtureHost(slug);
  return join(dir, `${slug}.json`);
}

function readReceipt(dir: string, slug: string): FixtureReceipt | null {
  const file = receiptPath(dir, slug);
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === "ENOENT") return null;
    throw e;
  }
  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile())
      throw new Error(`fixture receipt for ${slug} is not a regular file`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid())
      throw new Error(`fixture receipt for ${slug} is not owned by this user`);
    if ((st.mode & 0o077) !== 0)
      throw new Error(`fixture receipt for ${slug} must be mode 0600`);
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const parsed = JSON.parse(raw) as Partial<FixtureReceipt>;
  const validInstallId =
    parsed.installId === null ||
    (typeof parsed.installId === "string" &&
      INSTALL_ID_RE.test(parsed.installId));
  const validRepoId =
    parsed.repositoryId === null ||
    (typeof parsed.repositoryId === "string" &&
      /^\d{1,32}$/.test(parsed.repositoryId));
  const validRunId =
    parsed.runId === undefined ||
    parsed.runId === null ||
    (typeof parsed.runId === "string" && /^\d+$/.test(parsed.runId));
  const validRemotePurged =
    parsed.remotePurged === undefined ||
    typeof parsed.remotePurged === "boolean";
  const validBusRequested =
    parsed.busRequested === undefined ||
    typeof parsed.busRequested === "boolean";
  const validNoDomains =
    parsed.noDomains === undefined || typeof parsed.noDomains === "boolean";
  const validHook =
    parsed.hook === undefined ||
    (typeof parsed.hook === "object" &&
      parsed.hook !== null &&
      typeof parsed.hook.sealed === "string" &&
      SEALED_RE.test(parsed.hook.sealed) &&
      typeof parsed.hook.recipientPrivateKeyPkcs8 === "string" &&
      BASE64URL_RE.test(parsed.hook.recipientPrivateKeyPkcs8));
  const validGuest =
    parsed.guest === undefined ||
    (typeof parsed.guest === "object" &&
      parsed.guest !== null &&
      typeof parsed.guest.email === "string" &&
      parsed.guest.email !== "" &&
      parsed.guest.role === "guest" &&
      (FIXTURE_SHARE_ROLES as readonly string[]).includes(
        parsed.guest.shareRole ?? "",
      ) &&
      typeof parsed.guest.artifactId === "string" &&
      parsed.guest.artifactId !== "" &&
      typeof parsed.guest.storageState === "string" &&
      parsed.guest.storageState !== "");
  if (
    parsed.slug !== slug ||
    !validInstallId ||
    !validRepoId ||
    !validRunId ||
    !validRemotePurged ||
    !validBusRequested ||
    !validNoDomains ||
    !validHook ||
    !validGuest ||
    typeof parsed.requestId !== "string" ||
    parsed.requestId === "" ||
    typeof parsed.ownerKey?.publicKey !== "string" ||
    typeof parsed.ownerKey?.privateKeyPkcs8 !== "string"
  )
    throw new Error(`corrupt fixture receipt for ${slug}`);
  return parsed as FixtureReceipt;
}

/** Exclusively reserves the slug's receipt path before dispatch (O_CREAT|O_EXCL). */
function createReceiptExclusive(dir: string, receipt: FixtureReceipt): string {
  const file = receiptPath(dir, receipt.slug);
  try {
    writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === "EEXIST")
      throw new Error(
        `fixture receipt already exists for ${receipt.slug}; run --slug ${receipt.slug} --delete first`,
      );
    throw e;
  }
  chmodSync(file, 0o600);
  return file;
}

/** Atomically replaces an existing receipt via a 0600 sibling temp file + rename. */
function writeReceipt(dir: string, receipt: FixtureReceipt): string {
  const file = receiptPath(dir, receipt.slug);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return file;
}

/** The mkdtemp prefix and file name `writeState` uses for a storage state. */
const STATE_DIR_PREFIX = "oa-test-member-";
const STATE_FILE_NAME = "storage-state.json";

/**
 * Removes a Playwright storageState file and its private mkdtemp directory
 * when it is one this script's `writeState` wrote (a `storage-state.json`
 * inside an `oa-test-member-*` directory); anything else is left untouched.
 */
function removeFixtureStateFile(storageState: string): void {
  if (basename(storageState) !== STATE_FILE_NAME) return;
  const dir = dirname(storageState);
  if (!basename(dir).startsWith(STATE_DIR_PREFIX)) return;
  rmSync(storageState, { force: true });
  rmSync(dir, { recursive: true, force: true });
}

export type Deps = {
  gh: (...args: string[]) => Promise<string>;
  docker: (...args: string[]) => Promise<string>;
  spawnDocker: (
    args: string[],
    options?: SpawnOptionsWithoutStdio,
  ) => ReturnType<typeof spawn>;
  fetch: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  now: () => number;
  requestId: () => string;
  tmp: string;
  receiptBase: string;
  mcpBase?: string;
  log: (line: string) => void;
  memberState?: typeof fixtureMemberState;
  memberSession?: typeof fixtureMemberSession;
  guestSession?: typeof fixtureGuestSession;
  approveBus?: typeof approveFixtureBusInBrowser;
  launch?: () => Promise<FixtureBrowser>;
};

async function dispatchWorkflow(
  d: Deps,
  fields: Record<string, string>,
): Promise<string> {
  const id = (
    await d.gh(
      "api",
      "--method",
      "POST",
      `repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`,
      "-H",
      "X-GitHub-Api-Version: 2026-03-10",
      "-f",
      "ref=main",
      ...Object.entries(fields).flatMap(([name, value]) => [
        "-f",
        `inputs[${name}]=${value}`,
      ]),
      "--jq",
      ".workflow_run_id // empty",
    )
  ).trim();
  if (!/^\d+$/.test(id))
    throw new Error("the dispatched run's id is not a number");
  return id;
}

async function dispatchAndWait(
  d: Deps,
  fields: Record<string, string>,
): Promise<{ id: string; log: string }> {
  const id = await dispatchWorkflow(d, fields);
  const watchOpts = d.wait ? { wait: d.wait } : undefined;
  await watchDispatchedRun(d.gh, id, REPO, watchOpts);
  return {
    id,
    log: await viewDispatchedRunLog(d.gh, id, REPO, watchOpts),
  };
}

export async function main(argv: readonly string[], d: Deps): Promise<number> {
  const rid = d.requestId();
  let req: FixtureRequest;
  try {
    req = fixtureRequest(argv, rid, true);
  } catch (e) {
    d.log(`${e instanceof Error ? e.message : String(e)}\n\n${HELP}`);
    return 2;
  }
  if (req.action === "help") {
    d.log(HELP);
    return 0;
  }
  const receiptDir = prepareMcpDir(d.receiptBase);
  if (req.action === "hook") {
    const saved = readReceipt(receiptDir, req.slug);
    if (!saved)
      throw new Error(
        `no saved receipt for ${req.slug}; create the fixture first`,
      );
    if (saved.remotePurged)
      throw new Error(`fixture ${req.slug} has already been purged`);
    if (!saved.installId)
      throw new Error(
        `fixture ${req.slug} has no install ID; create may not have completed`,
      );
    if (saved.host !== undefined && saved.host !== req.host)
      throw new Error(`fixture receipt host mismatch for ${req.slug}`);
    if (!saved.hook)
      throw new Error(
        `fixture receipt for ${req.slug} has no saved hook key; re-create the fixture with current staging-test-install.ts`,
      );
    const recipientPrivateKey = createPrivateKey({
      key: Buffer.from(saved.hook.recipientPrivateKeyPkcs8, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    const hookKey = hookKeyOnlyOf(
      openSealedNode(recipientPrivateKey, saved.hook.sealed, SEAL_INFO),
    );
    const result = await readFixtureCommentEmail({
      slug: req.slug,
      installId: saved.installId,
      hookKey,
      email: req.email,
      fetcher: d.fetch,
    });
    d.log(
      JSON.stringify({
        slug: req.slug,
        installId: saved.installId,
        host: req.host,
        hook: req.hook,
        email: req.email,
        found: result.found,
        latest: result.latest,
      }),
    );
    return 0;
  }
  if (req.action === "guest") {
    const saved = readReceipt(receiptDir, req.slug);
    if (!saved)
      throw new Error(
        `no saved receipt for ${req.slug}; create the fixture first`,
      );
    if (saved.remotePurged)
      throw new Error(`fixture ${req.slug} has already been purged`);
    if (!saved.installId)
      throw new Error(
        `fixture ${req.slug} has no install ID; create may not have completed`,
      );
    if (saved.host !== undefined && saved.host !== req.host)
      throw new Error(`fixture receipt host mismatch for ${req.slug}`);
    if (!saved.hook)
      throw new Error(
        `fixture receipt for ${req.slug} has no saved hook key; re-create the fixture with current staging-test-install.ts`,
      );
    const recipientPrivateKey = createPrivateKey({
      key: Buffer.from(saved.hook.recipientPrivateKeyPkcs8, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    const hookKey = hookKeyOnlyOf(
      openSealedNode(recipientPrivateKey, saved.hook.sealed, SEAL_INFO),
    );
    const guestSession = d.guestSession ?? fixtureGuestSession;
    const result = await guestSession(
      req.slug,
      saved.installId,
      hookKey,
      d.tmp,
      {
        artifactId: req.artifactId,
        shareRole: req.shareRole,
        fetcher: d.fetch,
        launch: d.launch,
      },
    );
    writeReceipt(receiptDir, { ...saved, guest: result });
    d.log(
      JSON.stringify({
        email: result.email,
        role: "guest",
        storageState: result.storageState,
      }),
    );
    return 0;
  }
  if (req.action === "sessions") {
    const saved = readReceipt(receiptDir, req.slug);
    if (!saved)
      throw new Error(
        `no saved receipt for ${req.slug}; create the fixture first`,
      );
    if (saved.remotePurged)
      throw new Error(`fixture ${req.slug} has already been purged`);
    if (!saved.installId)
      throw new Error(
        `fixture ${req.slug} has no install ID; create may not have completed`,
      );
    if (saved.host !== undefined && saved.host !== req.host)
      throw new Error(`fixture receipt host mismatch for ${req.slug}`);
    if (!saved.hook)
      throw new Error(
        `fixture receipt for ${req.slug} has no saved hook key; re-create the fixture with current staging-test-install.ts`,
      );
    const mcpDir =
      req.mcp > 0
        ? prepareMcpDir(d.mcpBase ?? join(d.receiptBase, "mcp"))
        : null;
    const recipientPrivateKey = createPrivateKey({
      key: Buffer.from(saved.hook.recipientPrivateKeyPkcs8, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    const hookKey = hookKeyOnlyOf(
      openSealedNode(recipientPrivateKey, saved.hook.sealed, SEAL_INFO),
    );
    let receipt: FixtureReceipt = saved;
    const noDomains = req.noDomains || saved.noDomains === true;
    const inviteViaOwner = req.role === "admin" || noDomains;
    const usedMcpRunIds = new Set<string>();
    if (typeof saved.runId === "string" && /^\d+$/.test(saved.runId)) {
      usedMcpRunIds.add(saved.runId);
    }
    const slugPrefix = `${req.slug}-`;
    for (const name of receipt.mcpConfigs ?? []) {
      if (!name.startsWith(slugPrefix)) continue;
      const m = /^(\d+)-agent-[12]\.json$/.exec(name.slice(slugPrefix.length));
      if (m?.[1]) usedMcpRunIds.add(m[1]);
    }
    let mcpRunNum = Math.max(0, Math.trunc(d.now()));
    while (
      usedMcpRunIds.has(String(mcpRunNum)) ||
      (mcpDir !== null &&
        (existsSync(join(mcpDir, `${req.slug}-${mcpRunNum}-agent-1.json`)) ||
          existsSync(join(mcpDir, `${req.slug}-${mcpRunNum}-agent-2.json`))))
    ) {
      mcpRunNum += 1;
    }
    const mcpRunId = String(mcpRunNum);
    const memberSessionFn = d.memberSession ?? fixtureMemberSession;
    const sessionRes = await memberSessionFn(
      req.slug,
      saved.installId,
      hookKey,
      d.tmp,
      {
        fetcher: d.fetch,
        launch: d.launch,
        people: req.people,
        role: req.role,
        inviteViaOwner,
        waitForTestHooks: true,
        ...(req.mcp !== 0 && mcpDir
          ? {
              mcp: {
                count: req.mcp,
                mcpDir,
                runId: mcpRunId,
                onWritten: (fileName) => {
                  const existing = receipt.mcpConfigs ?? [];
                  if (!existing.includes(fileName)) {
                    receipt = {
                      ...receipt,
                      mcpConfigs: [...existing, fileName],
                    };
                    writeReceipt(receiptDir, receipt);
                  }
                },
              },
            }
          : {}),
      },
    );
    const people = sessionRes.people ?? [];
    const mcpConfigs = sessionRes.mcpConfigs;
    d.log(
      JSON.stringify({
        slug: req.slug,
        installId: saved.installId,
        host: req.host,
        ...(saved.version === undefined ? {} : { version: saved.version }),
        ...(saved.runId ? { run: saved.runId } : {}),
        storageState: sessionRes.storageState,
        ...(req.role === "admin" ? { role: req.role } : {}),
        ...(noDomains ? { noDomains: true } : {}),
        ...(people.length > 1 ? { people } : {}),
        ...(mcpConfigs.length > 0 ? { mcpConfigs } : {}),
      }),
    );
    return 0;
  }
  if (req.action === "delete") {
    const saved = readReceipt(receiptDir, req.slug);
    if (!saved)
      throw new Error(
        `no saved receipt with owner key for ${req.slug}; cannot sign authenticated cleanup proof`,
      );
    let receipt: FixtureReceipt = saved;
    if (
      req.installId &&
      receipt.installId &&
      receipt.installId !== req.installId
    )
      throw new Error(
        `--install-id ${req.installId} does not match saved receipt ${receipt.installId} for ${req.slug}`,
      );
    let deleteRunId: string | undefined;
    if (!receipt.remotePurged) {
      let installId = receipt.installId;
      let repositoryId = receipt.repositoryId;
      if ((!installId || !repositoryId) && receipt.runId) {
        let createLog: string | null = null;
        try {
          createLog = await d.gh(
            "run",
            "view",
            receipt.runId,
            "-R",
            REPO,
            "--log",
          );
        } catch (logErr) {
          // If the caller supplied --install-id (or the receipt already has one),
          // an expired/unavailable create log must not block cleanup; fall back
          // to repository metadata below.
          if (!installId && !req.installId) throw logErr;
        }
        if (createLog !== null) {
          const recovered = parsePartialCreateLog(createLog);
          if (
            req.installId &&
            recovered.installId &&
            recovered.installId !== req.installId
          )
            throw new Error(
              `--install-id ${req.installId} does not match saved receipt ${recovered.installId} for ${req.slug}`,
            );
          installId = installId ?? recovered.installId;
          repositoryId = repositoryId ?? recovered.repositoryId;
        }
      }
      if (!installId && req.installId) installId = req.installId;
      if (installId && !repositoryId) {
        const fetchedRepoId = (
          await d.gh("api", `repos/${REPO}`, "--jq", ".id")
        ).trim();
        if (/^\d{1,32}$/.test(fetchedRepoId)) repositoryId = fetchedRepoId;
      }
      if (!installId || !repositoryId)
        throw new Error(
          `cannot recover install ID for ${req.slug} from create run ${receipt.runId ?? "unknown"}; wait for the run log or pass --install-id <id>`,
        );
      if (
        installId !== receipt.installId ||
        repositoryId !== receipt.repositoryId
      ) {
        receipt = { ...receipt, installId, repositoryId };
        writeReceipt(receiptDir, receipt);
      }
      if (req.installId && installId !== req.installId)
        throw new Error(
          `--install-id ${req.installId} does not match saved receipt ${installId} for ${req.slug}`,
        );
      const deleteProof = signOwnerDeleteProof(
        receipt.ownerKey.privateKeyPkcs8,
        {
          repositoryId,
          installId,
          expiresAt: d.now() + DELETE_PROOF_TTL_MS,
        },
      );
      const run = await dispatchAndWait(d, {
        action: "delete",
        slug: req.slug,
        owner_key: receipt.ownerKey.publicKey,
        install_id: installId,
        delete_proof: deleteProof,
        request_id: rid,
      });
      if (!parseDeleteLog(run.log, req.slug, installId))
        throw new Error(`run ${run.id}: purge confirmation missing from log`);
      deleteRunId = run.id;
      // Record remote purge and drop hook unseal material before local Docker
      // cleanup so a volume/container removal error retains cleanup state
      // without retaining hook credentials.
      const { hook: _droppedHook, ...withoutHook } = receipt;
      receipt = { ...withoutHook, remotePurged: true };
      writeReceipt(receiptDir, receipt);
    }
    if (receipt.busRequested || receipt.bus !== undefined)
      await stopFixtureBus(req.slug, d.docker);
    if (receipt.mcpConfigs && receipt.mcpConfigs.length > 0) {
      const mcpBase = d.mcpBase ?? join(d.receiptBase, "mcp");
      if (existsSync(mcpBase)) {
        const mcpDir = realpathSync(mcpBase);
        for (const name of receipt.mcpConfigs) {
          if (MCP_CONFIG_FILE_RE.test(name) && name.startsWith(`${req.slug}-`))
            rmSync(join(mcpDir, name), { force: true });
        }
      }
    }
    if (receipt.guest?.storageState)
      removeFixtureStateFile(receipt.guest.storageState);
    rmSync(receiptPath(receiptDir, req.slug), { force: true });
    d.log(
      JSON.stringify({
        deleted: req.slug,
        purged: true,
        installId: receipt.installId,
        ...(deleteRunId ? { run: deleteRunId } : {}),
      }),
    );
    return 0;
  }

  // Validate and prepare --mcp directory BEFORE reserving/dispatching so a bad
  // path (e.g. inside a git work tree) fails fast without creating a fixture.
  const mcpDir =
    req.mcp > 0 ? prepareMcpDir(d.mcpBase ?? join(d.receiptBase, "mcp")) : null;

  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const pub = publicKey.export({ format: "jwk" }).x as string;
  const ownerKey = generateOwnerKey();
  // Atomically reserve the slug's receipt BEFORE dispatch (O_CREAT|O_EXCL) so
  // concurrent creates cannot clobber the first owner and interrupted create,
  // watch, mint, or log reads never strand a staging fixture.
  let receipt: FixtureReceipt = {
    slug: req.slug,
    installId: null,
    repositoryId: null,
    runId: null,
    ownerKey,
    host: req.host,
    ...(req.version === undefined ? {} : { version: req.version }),
    ...(req.noDomains ? { noDomains: true } : {}),
    requestId: rid,
    createdAt: d.now(),
  };
  createReceiptExclusive(receiptDir, receipt);

  const runId = await dispatchWorkflow(d, {
    action: "create",
    slug: req.slug,
    owner_key: ownerKey.publicKey,
    recipient_key: pub,
    request_id: rid,
    ...(req.version === undefined ? {} : { version: req.version }),
    ...(req.noDomains ? { no_domains: "true" } : {}),
  });
  receipt = { ...receipt, runId };
  writeReceipt(receiptDir, receipt);

  const watchOpts = d.wait ? { wait: d.wait } : undefined;
  let watchErr: unknown;
  try {
    await watchDispatchedRun(d.gh, runId, REPO, watchOpts);
  } catch (e) {
    watchErr = e;
  }

  let log = "";
  try {
    log = await viewDispatchedRunLog(d.gh, runId, REPO, watchOpts);
  } catch (logErr) {
    if (watchErr) throw watchErr;
    throw logErr;
  }
  const partial = parsePartialCreateLog(log);
  if (partial.installId || partial.repositoryId) {
    receipt = {
      ...receipt,
      installId: partial.installId ?? receipt.installId,
      ...(partial.initialExpiresAt
        ? { initialExpiresAt: partial.initialExpiresAt }
        : {}),
      repositoryId: partial.repositoryId ?? receipt.repositoryId,
    };
    writeReceipt(receiptDir, receipt);
  }
  if (watchErr) {
    // Only a definitive R4 refusal on the original attempt leaves no
    // workspace to recover. Keep ownership for ambiguous or partial runs.
    const rejected = markerValue(log, "current-release-only", "[0-9./]+");
    const [run, attempt, current, extra] = rejected?.split("/") ?? [];
    if (
      req.version &&
      run === runId &&
      attempt === "1" &&
      current &&
      VERSION_RE.test(current) &&
      current !== req.version &&
      extra === undefined &&
      !/(?:^|\s)test-install-(?:id|repo-id|initial-expiry|create-job|sealed):/.test(
        stripAnsi(log),
      )
    ) {
      const saved = readReceipt(receiptDir, req.slug);
      if (
        saved?.runId === runId &&
        saved.ownerKey.publicKey === ownerKey.publicKey &&
        !saved.installId &&
        !saved.repositoryId
      )
        rmSync(receiptPath(receiptDir, req.slug));
      throw new Error(
        `Staging requires version ${current}. Omit --version or request that exact release.`,
      );
    }
    throw watchErr;
  }

  const got = parseCreateLog(log, req.slug);
  if (!got)
    throw new Error(`run ${runId}: fixture create output missing from log`);
  const hookKey = hookKeyOnlyOf(
    openSealedNode(privateKey, got.sealed, SEAL_INFO),
  );
  const recipientPrivateKeyPkcs8 = privateKey
    .export({ format: "der", type: "pkcs8" })
    .toString("base64url");
  receipt = {
    ...receipt,
    slug: got.slug,
    installId: got.installId,
    repositoryId: got.repositoryId,
    hook: {
      sealed: got.sealed,
      recipientPrivateKeyPkcs8,
    },
    host: got.host,
    version: got.version,
  };
  writeReceipt(receiptDir, receipt);

  let storageState: string;
  let people: FixturePersonSession[] = [];
  let personCookies: string[] = [];
  let mcpConfigs: string[] = [];
  let ownerCookie: string | undefined;
  const inviteViaOwner = req.role === "admin" || req.noDomains;
  if (
    req.mcp !== 0 ||
    req.people > 1 ||
    inviteViaOwner ||
    req.busAs !== "owner" ||
    !d.memberState
  ) {
    const memberSessionFn = d.memberSession ?? fixtureMemberSession;
    const sessionRes = await memberSessionFn(
      got.slug,
      got.installId,
      hookKey,
      d.tmp,
      {
        fetcher: d.fetch,
        launch: d.launch,
        people: req.people,
        role: req.role,
        inviteViaOwner,
        waitForTestHooks: true,
        ...(req.mcp !== 0 && mcpDir
          ? {
              mcp: {
                count: req.mcp,
                mcpDir,
                runId,
                onWritten: (fileName) => {
                  receipt = {
                    ...receipt,
                    mcpConfigs: [...(receipt.mcpConfigs ?? []), fileName],
                  };
                  writeReceipt(receiptDir, receipt);
                },
              },
            }
          : {}),
      },
    );
    storageState = sessionRes.storageState;
    people = sessionRes.people ?? [];
    personCookies = sessionRes.personCookies ?? [];
    mcpConfigs = sessionRes.mcpConfigs;
    ownerCookie = sessionRes.ownerCookie;
  } else {
    storageState = await d.memberState(
      got.slug,
      got.installId,
      hookKey,
      d.tmp,
      d.fetch,
      d.launch,
    );
  }
  let bus: FixtureBusInfo | undefined;
  if (req.bus) {
    let busAuth: ApproveFixtureBusOptions | undefined;
    if (req.busAs === "owner") {
      if (ownerCookie !== undefined) {
        if (ownerCookie === "")
          throw new Error("fixture owner session cookie is empty");
        busAuth = { ownerCookie };
      }
    } else {
      const idx = req.busAs === "person1" ? 0 : 1;
      const target = people[idx];
      if (!target)
        throw new Error(`fixture session missing for --bus-as=${req.busAs}`);
      const sessionCookie = personCookies[idx];
      if (typeof sessionCookie !== "string" || sessionCookie === "")
        throw new Error(
          `fixture session cookie missing for --bus-as=${req.busAs}`,
        );
      busAuth = {
        expectedEmail: target.email,
        expectedRole: target.role,
        sessionCookie,
      };
    }
    // Record bus setup before touching Docker so even a partial start is
    // cleaned up by --delete, while no-bus fixtures never require Docker.
    receipt = { ...receipt, busRequested: true };
    writeReceipt(receiptDir, receipt);
    bus = await startFixtureBus(
      {
        slug: got.slug,
        installId: got.installId,
        hookKey,
        fetcher: d.fetch,
        launch: d.launch,
        busAs: req.busAs,
        ...(busAuth === undefined ? {} : { busAuth }),
      },
      {
        docker: d.docker,
        spawnDocker: d.spawnDocker,
        approveBus: d.approveBus ?? approveFixtureBusInBrowser,
      },
    );
    receipt = { ...receipt, bus };
    writeReceipt(receiptDir, receipt);
  }
  d.log(
    JSON.stringify({
      slug: got.slug,
      installId: got.installId,
      host: got.host,
      version: got.version,
      run: runId,
      ...(got.initialExpiresAt
        ? { initialExpiresAt: got.initialExpiresAt }
        : {}),
      sealedHookKey: got.sealed,
      storageState,
      ...(req.role === "admin" ? { role: req.role } : {}),
      ...(req.noDomains ? { noDomains: true } : {}),
      ...(people.length > 1 ? { people } : {}),
      ...(mcpConfigs.length > 0 ? { mcpConfigs } : {}),
      ...(bus ? { bus } : {}),
    }),
  );
  return 0;
}

const execCmd =
  (bin: string) =>
  async (...args: string[]) =>
    (await execFile(bin, args, { maxBuffer: 16 << 20 })).stdout;

if (realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url))
  main(process.argv.slice(2), {
    gh: execCmd("gh"),
    docker: execCmd("docker"),
    spawnDocker: (args, options) => spawn("docker", args, options),
    fetch: globalThis.fetch,
    now: Date.now,
    requestId: () => `fixture-${randomUUID()}`,
    tmp: tmpdir(),
    receiptBase: RECEIPT_BASE,
    mcpBase: MCP_BASE,
    log: (l) => console.log(l),
  }).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
