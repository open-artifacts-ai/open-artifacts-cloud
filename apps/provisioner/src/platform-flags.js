// The public Worker's flag evaluator references its own full Env, test globals
// and node compatibility types. Reuse its delivery snapshot parser, contexts,
// and evaluator unchanged; platform-only flags (such as
// `signup.multi_workspace_paid`) are not in public DEFAULT_RUNTIME_FLAGS, so we
// project them onto a scratch boolean key in the snapshot before calling
// `evaluateSnapshotDetailed`.
import { evaluateSnapshotDetailed } from "@oa/server/src/flags/evaluator.ts";
import {
  buildFlagContexts,
  cacheDigest,
  parseSnapshot,
  runtimeFlags,
} from "@oa/server/src/flags/index.ts";
import { DEFAULT_RUNTIME_FLAGS } from "@oa/shared";

const TTL_MS = 30_000;
const FETCH_TIMEOUT_MS = 3_000;
const MAX_MEMORY_ENTRIES = 64;
const PRIMARY = "https://primary.quonfig.com";
const SECONDARY = "https://secondary.quonfig.com";
const ALIAS_KEY = "sharing.cross_instance";
const GUEST_USER = { id: "", role: "guest", email: "" };

const memory = new Map();

function remember(digest, entry) {
  memory.delete(digest);
  memory.set(digest, entry);
  while (memory.size > MAX_MEMORY_ENTRIES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

const cacheUrl = (digest) =>
  `https://oa-platform-flags.invalid/v1/${digest}/snapshot`;

async function readEdgeCache(digest) {
  try {
    const res = await caches.default.match(cacheUrl(digest));
    if (!res) return undefined;
    const body = await res.json();
    if (body?.snapshot && typeof body.at === "number") return body;
  } catch {
    // Cache unavailable: fall through to fetch.
  }
  return undefined;
}

async function writeEdgeCache(digest, entry) {
  try {
    await caches.default.put(
      cacheUrl(digest),
      new Response(JSON.stringify(entry), {
        headers: {
          "content-type": "application/json",
          "cache-control": "public, max-age=86400",
        },
      }),
    );
  } catch {
    // In-isolate memory cache still holds the fresh snapshot.
  }
}

async function fetchOne(base, sdkKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/api/v2/configs`, {
      headers: {
        authorization: `Basic ${btoa(`1:${sdkKey}`)}`,
        "x-quonfig-sdk-version": "oa-workers",
      },
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    return parseSnapshot(await res.json());
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPlatformSnapshot(env, ctx) {
  const now = Date.now();
  const digest = await cacheDigest(env);
  const mem = memory.get(digest);
  if (mem && now - mem.at < TTL_MS) return mem.snapshot;

  const cached = await readEdgeCache(digest);
  if (cached && now - cached.at < TTL_MS) {
    remember(digest, cached);
    return cached.snapshot;
  }

  for (const base of [PRIMARY, SECONDARY]) {
    const snapshot = await fetchOne(base, env.QUONFIG_SDK_KEY);
    if (snapshot) {
      const entry = { snapshot, at: now };
      remember(digest, entry);
      const write = writeEdgeCache(digest, entry);
      if (ctx) ctx.waitUntil(write);
      else void write;
      return snapshot;
    }
  }
  return undefined;
}

function hasUnsupportedOrWeightedRule(config) {
  if (!config) return false;
  for (const rules of [config.default?.rules, config.environment?.rules]) {
    if (!Array.isArray(rules)) continue;
    for (const rule of rules) {
      const type = rule?.value?.type;
      if (
        type === "weighted_values" ||
        (type !== undefined && type !== "bool")
      ) {
        return true;
      }
    }
  }
  return false;
}

function projectSnapshotForKey(snapshot, flagKey) {
  const killKey = `kill.${flagKey}`;
  const configs = [];
  for (const c of snapshot.configs) {
    if (c.type === "segment") {
      configs.push(c);
    } else if (c.key === flagKey) {
      if (hasUnsupportedOrWeightedRule(c)) return null;
      configs.push({ ...c, key: ALIAS_KEY });
    } else if (c.key === killKey) {
      if (hasUnsupportedOrWeightedRule(c)) return null;
      configs.push({ ...c, key: `kill.${ALIAS_KEY}` });
    }
  }
  return { ...snapshot, configs };
}

function platformEnvOf(sdkKey, envName) {
  return {
    APP_HOST:
      envName === "prod"
        ? "signup.open-artifacts.app"
        : "signup.open-artifacts-staging.app",
    INSTALL_ID: "platform",
    HOSTED: "1",
    QUONFIG_ENV: envName === "prod" ? "production" : "staging",
    QUONFIG_SDK_KEY: sdkKey,
    ENVIRONMENT: "production",
  };
}

export async function platformFlag(sdkKey, envName, ctx, flagKey) {
  if ((envName !== "staging" && envName !== "prod") || !sdkKey || !flagKey)
    return false;
  const env = platformEnvOf(sdkKey, envName);
  if (Object.hasOwn(DEFAULT_RUNTIME_FLAGS, flagKey)) {
    const flags = await runtimeFlags(env, GUEST_USER, ctx, {
      allowStale: false,
    });
    return flags[flagKey] === true;
  }
  const snapshot = await fetchPlatformSnapshot(env, ctx);
  if (!snapshot) return false;
  const projected = projectSnapshotForKey(snapshot, flagKey);
  if (!projected) return false;
  const evaluated = evaluateSnapshotDetailed(
    projected,
    env.QUONFIG_ENV ?? snapshot.environment,
    buildFlagContexts(env, GUEST_USER),
  );
  return (
    !evaluated.killed.has(ALIAS_KEY) && evaluated.values[ALIAS_KEY] === true
  );
}

export function platformSharing(sdkKey, envName, ctx) {
  return platformFlag(sdkKey, envName, ctx, "sharing.cross_instance");
}

export function platformPaidMultiWorkspace(sdkKey, envName, ctx) {
  return platformFlag(sdkKey, envName, ctx, "signup.multi_workspace_paid");
}
