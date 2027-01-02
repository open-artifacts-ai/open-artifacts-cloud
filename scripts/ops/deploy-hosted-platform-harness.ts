import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { root, sandbox, write } from "../ci/stubs.ts";

export { root, write };

import {
  committedConsumers,
  committedRateLimits,
  committedVars,
} from "./wrangler-env.ts";

export { committedConsumers, committedVars };

// deploy-hosted-platform.sh: deploy through the allowlisted wrapper, secrets only
// after the Worker exists (Google secrets every run, state keys only when
// absent), then the deployed settings read back and checked. Secrets reach
// wrangler on stdin and the token reaches curl on stdin, never argv.
export const SCRIPT = join(root, "scripts/ops/deploy-hosted-platform.sh");
export const ACCT = "26ac346086d4405f7a976d48747a2a75";
export const TOKEN = "cf-token-SHOULD-NEVER-APPEAR";
export const REG = "126a6ed45b8842ccb42b8c55a9467760";
export const DIRREG = "55d5f7d77ef240e5a2255fe43f2c5170";
export const HOSTS = "32737a5cd6224418bf14e15fa2732bab";
export const DB = "6ca9103e-507e-4541-b3bb-2485e699512b";
export const BDB = "7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d";
export const GDB = "8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e";
// Billing's Stripe secrets, marked so a leak shows; test-mode shapes.
export const STRIPE_KEY = "rk_test_NEVERAPPEARstripekey0123456789";
export const STRIPE_WH = "whsec_NEVERAPPEARwebhooksecret0123456789";
// Prod's restricted live key shape, made up and marked: no real key exists here.
export const STRIPE_LIVE = "rk_live_NEVERAPPEAR01234";
export const PRICES = {
  STRIPE_PRICE_TEAM: "price_1TeamAbc",
  STRIPE_PRICE_BUSINESS: "price_1BizXyz",
  STRIPE_PRICE_SOLO_MONTHLY: "price_1SoloMo",
  STRIPE_PRICE_SOLO_YEARLY: "price_1SoloYr",
};
export const ZONE = "eb90975c0a329d0c743fa4f33f917934";
export const CLIENT =
  "206295999771-ntbp6nlf5ospa45ovc73aur4f05fpp5s.apps.googleusercontent.com";
export const DCLIENT =
  "206295999771-6cr3mbfc7g2ejnvdoqhlf2v8v6sdm023.apps.googleusercontent.com";
export const SECRET = "google-secret-SHOULD-NEVER-APPEAR";
export const DSECRET = "directory-secret-SHOULD-NEVER-APPEAR";
// The admin allowlist (#1007): two entries, marked so a leak shows.
export const IDS =
  "never-appear-a@example.com:111111,never-appear-b@example.com:222222";

// pnpm: `exec wrangler deploy` marks the app's Worker deployed (its next
// settings become live); `exec wrangler secret put NAME` records NAME and only
// the value's length (stdin).
const pnpm = `
p=p; case "$*" in *"--env staging"*) p=s ;; esac
w="oa-$p-$(basename "$PWD")"
for ((i = 1; i <= $#; i++)); do [ "\${!i}" = --name ] && { j=$((i + 1)); w="\${!j}"; }; done
[ "\${QUONFIG_SDK_KEY+set}" = set ] && echo "leaked-env pnpm QUONFIG_SDK_KEY" >> "$STUB_LOG"
case "$*" in
  "exec wrangler deploy"*)
    touch "$STATE/$w.exists"
    [ -f "$STATE/$w.next.json" ] && cp "$STATE/$w.next.json" "$STATE/$w.settings.json"
    ;;
  "exec wrangler secret put"*)
    v="$(cat; printf x)"
    v="\${v%x}"
    echo "stdin-len $5 \${#v}" >> "$STUB_LOG"
    [ -f "$STATE/fail-put-$5" ] && exit 1
    [ -f "$STATE/fail-put-once-$5" ] && { rm "$STATE/fail-put-once-$5"; exit 1; }
    printf %s "$v" > "$STATE/$w.secret-val-$5"
    touch "$STATE/$w.secrets"; grep -qx "$5" "$STATE/$w.secrets" || echo "$5" >> "$STATE/$w.secrets"
    ;;
  "exec wrangler secret bulk"*)
    raw="$(cat)"
    jq -e 'type == "object"' <<< "$raw" > /dev/null || exit 1
    for k in $(jq -r 'keys[]' <<< "$raw"); do
      len="$(jq -r --arg k "$k" '.[$k] | length' <<< "$raw")"
      echo "stdin-len $k $len" >> "$STUB_LOG"
      echo "secret-bulk $k" >> "$STUB_LOG"
      [ -f "$STATE/fail-put-$k" ] && exit 1
      [ -f "$STATE/fail-put-once-$k" ] && { rm "$STATE/fail-put-once-$k"; exit 1; }
      printf %s "$raw" > "$STATE/$w.secret-bulk-json-$k"
      jq -j --arg k "$k" '.[$k]' <<< "$raw" > "$STATE/$w.secret-val-$k"
      touch "$STATE/$w.secrets"; grep -qx "$k" "$STATE/$w.secrets" || echo "$k" >> "$STATE/$w.secrets"
    done
    ;;
  "exec wrangler secret delete"*)
    case "$*" in *--force*) echo "wrangler secret delete does not support --force" >&2; exit 1 ;; esac
    echo "secret-delete $5" >> "$STUB_LOG"
    [ -f "$STATE/fail-delete-$5" ] && exit 1
    if [ -f "$STATE/$w.secrets" ]; then
      grep -vx "$5" "$STATE/$w.secrets" > "$STATE/s.new" || true
      mv "$STATE/s.new" "$STATE/$w.secrets"
    fi
    if [ -f "$STATE/$w.next.json" ]; then
      jq --arg n "$5" '.result.bindings |= map(select(.name != $n))' "$STATE/$w.next.json" > "$STATE/b.new"
      mv "$STATE/b.new" "$STATE/$w.next.json"
    fi
    if [ -f "$STATE/$w.settings.json" ]; then
      jq --arg n "$5" '.result.bindings |= map(select(.name != $n))' "$STATE/$w.settings.json" > "$STATE/b.new"
      mv "$STATE/b.new" "$STATE/$w.settings.json"
    fi
    ;;
esac`;
// curl: the -K - config must carry the token; answers by path. Writes are
// logged as "WRITE <method> /<path> <body>".
const curl = `
cfg="$(cat)"
case "$cfg" in *"Bearer $EXPECT_TOKEN"*) ;; *) echo '{"success":false,"errors":[{"code":10000}]}'; exit 0 ;; esac
url="\${@: -1}"
m=GET; body=""; wcode=""
for ((i = 1; i <= $#; i++)); do
  case "\${!i}" in
    -X) j=$((i + 1)); m="\${!j}" ;;
    --data-binary) j=$((i + 1)); body="\${!j}" ;;
    -w) wcode=1 ;;
  esac
done
path="$(printf %s "$url" | sed -E 's#^.*/accounts/[0-9a-f]+/##')"
[ "$m" = GET ] || echo "WRITE $m /$path $body" >> "$STUB_LOG"
ok() { echo "{\\"success\\":true,\\"result\\":$1}"; }
bad() { echo '{"success":false,"errors":[{"code":1}]}'; }
case "$path" in
  # queues.json: a whole listing (an envelope) or just its result array; no
  # file is a failed listing.
  challenges/widgets\\?*) ok "$(cat "$STATE/widgets.json" 2>/dev/null || echo '[{"name":"oa-s-turnstile","sitekey":"0x4AAAAAAAdefault"}]')"; exit 0 ;;
  queues\\?*) [ -f "$STATE/fail-queues" ] && { bad; exit 0; }
    if [ ! -f "$STATE/queues.json" ]; then bad
    elif jq -e 'type == "object"' "$STATE/queues.json" > /dev/null 2>&1; then cat "$STATE/queues.json"
    else ok "$(cat "$STATE/queues.json")"; fi
    exit 0 ;;
  queues) [ -f "$STATE/fail-queue-create" ] && { bad; exit 0; }
    jq -c --argjson b "$body" 'if type == "object" then .result += [{queue_name: $b.queue_name}] else . + [{queue_name: $b.queue_name}] end' "$STATE/queues.json" 2>/dev/null > "$STATE/q.new" || jq -nc --argjson b "$body" '[{queue_name: $b.queue_name}]' > "$STATE/q.new"
    mv "$STATE/q.new" "$STATE/queues.json"; ok '{}'; exit 0 ;;
  r2/buckets/*) n="\${path#r2/buckets/}"
    if [ -f "$STATE/fail-r2" ]; then bad; elif [ -f "$STATE/r2-$n" ]; then ok '{}'; else echo '{"success":false,"errors":[{"code":10006}]}'; fi; exit 0 ;;
  r2/buckets) touch "$STATE/r2-$(jq -r .name <<< "$body")"; ok '{}'; exit 0 ;;
  storage/kv/namespaces\\?*) [ -f "$STATE/fail-kvns" ] && { bad; exit 0; }; ok "$(cat "$STATE/kvns.json" 2>/dev/null || echo '[]')"; exit 0 ;;
  storage/kv/namespaces)
    jq -c --argjson b "$body" --arg id "$NEW_KV" '. + [{id: $id, title: $b.title}]' "$STATE/kvns.json" 2>/dev/null > "$STATE/k.new" || jq -nc --argjson b "$body" --arg id "$NEW_KV" '[{id: $id, title: $b.title}]' > "$STATE/k.new"
    mv "$STATE/k.new" "$STATE/kvns.json"; ok "{\\"id\\":\\"$NEW_KV\\"}"; exit 0 ;;
  storage/kv/namespaces/*/values/*)
    ns="\${path#storage/kv/namespaces/}"; ns="\${ns%%/*}"; key="\${path##*/values/}"; f="$STATE/kv-$ns-$key"
    if [ "$m" = PUT ]; then printf %s "$body" > "$f"; ok '{}'
    elif [ "$m" = DELETE ]; then rm -f "$f"; ok '{}'
    elif [ -f "$f" ] && [ -f "$STATE/fail-kv-get-once" ]; then rm -f "$STATE/fail-kv-get-once"; echo '{"success":false,"errors":[{"code":10000}]}'; [ -z "$wcode" ] || printf '\\n503'
    elif [ -f "$f" ]; then cat "$f"; [ -z "$wcode" ] || printf '\\n200'
    else echo '{"success":false,"errors":[{"code":10009}]}'; [ -z "$wcode" ] || printf '\\n404'; fi
    exit 0 ;;
  secrets_store/stores/*/secrets\\?*) [ -f "$STATE/fail-store" ] && { bad; exit 0; }; ok "$(cat "$STATE/store-secrets.json" 2>/dev/null || echo '[]')"; exit 0 ;;
  workers/scripts/*/secrets/*) w="\${path#workers/scripts/}"; w="\${w%%/*}"; n="\${path##*/}"
    if [ "$m" = GET ]; then
      echo "secret-get $w $n" >> "$STUB_LOG"
      if [ -f "$STATE/fail-secret-get" ]; then echo '{"success":false,"errors":[{"code":10000}]}'; printf '\\n403'
      elif [ -f "$STATE/$w.secrets" ] && grep -qx "$n" "$STATE/$w.secrets"; then ok "{\\"name\\":\\"$n\\",\\"type\\":\\"secret_text\\"}"; printf '\\n200'
      else echo '{"success":false,"errors":[{"code":10056}]}'; printf '\\n404'; fi
      exit 0
    fi
    if [ "$m" = DELETE ] && [ ! -f "$STATE/fail-delete" ] && [ -f "$STATE/$w.secrets" ] && grep -qx "$n" "$STATE/$w.secrets"; then
      grep -vx "$n" "$STATE/$w.secrets" > "$STATE/s.new" || true; mv "$STATE/s.new" "$STATE/$w.secrets"
      [ ! -f "$STATE/$w.next.json" ] || { jq --arg n "$n" '.result.bindings |= map(select(.name != $n))' "$STATE/$w.next.json" > "$STATE/b.new"; mv "$STATE/b.new" "$STATE/$w.next.json"; }
      [ ! -f "$STATE/$w.settings.json" ] || { jq --arg n "$n" '.result.bindings |= map(select(.name != $n))' "$STATE/$w.settings.json" > "$STATE/b.new"; mv "$STATE/b.new" "$STATE/$w.settings.json"; }
      ok 'null'
    else echo '{"success":false,"errors":[{"code":10056}]}'; fi
    exit 0 ;;
  # A Worker version (cloud #732): written by the upload-mode wrapper stub.
  workers/scripts/*/versions/*) id="\${path##*/}"
    if [ -f "$STATE/version-$id.json" ]; then cat "$STATE/version-$id.json"
    else echo '{"success":false,"errors":[{"code":100146,"message":"version not found"}]}'; fi
    exit 0 ;;
  workers/scripts/*/content/v2) w="\${path#workers/scripts/}"; w="\${w%%/*}"
    if [ -f "$STATE/fail-content" ]; then echo '{"success":false,"errors":[{"code":10000}]}'; [ -z "$wcode" ] || printf '\\n403'
    else cat "$STATE/$w.content" 2>/dev/null || echo 'export default {};'; [ -z "$wcode" ] || printf '\\n200'; fi
    exit 0 ;;
esac
w="$(printf %s "$url" | sed -E 's#.*/workers/scripts/([^/]+)/.*#\\1#')"
kind="\${url##*/}"
case "$kind" in
  settings)
    echo "$w" >> "$STATE/settings-reads"
    if [ -f "$STATE/settings-raw" ]; then cat "$STATE/settings-raw"; [ -z "$wcode" ] || printf '\\n%s' "$(cat "$STATE/settings-code")"
    elif [ -f "$STATE/fail-settings" ]; then echo '{"success":false,"errors":[{"code":10000,"message":"auth error"}]}'; [ -z "$wcode" ] || printf '\\n403'
    elif [ -f "$STATE/empty-settings-reads" ] && [ "$(cat "$STATE/empty-settings-reads")" -gt 0 ] && [ -f "$STATE/$w.exists" ]; then
      echo $(( $(cat "$STATE/empty-settings-reads") - 1 )) > "$STATE/empty-settings-reads"; echo '{"success":true,"result":{"bindings":[]}}'; [ -z "$wcode" ] || printf '\\n200'
    elif [ -f "$STATE/$w.exists" ] && [ -f "$STATE/$w.settings.json" ]; then cat "$STATE/$w.settings.json"; [ -z "$wcode" ] || printf '\\n200'
    elif [ -f "$STATE/$w.exists" ]; then echo '{"success":true,"result":{"bindings":[]}}'; [ -z "$wcode" ] || printf '\\n200'
    else echo '{"success":false,"errors":[{"code":10007,"message":"not found"}]}'; [ -z "$wcode" ] || printf '\\n404'; fi ;;
  secrets)
    echo "$w" >> "$STATE/secret-reads"
    if [ -f "$STATE/fail-secrets" ]; then echo '{"success":false,"errors":[{"code":1}]}'
    elif [ -f "$STATE/empty-secret-reads" ] && [ "$(cat "$STATE/empty-secret-reads")" -gt 0 ]; then
      echo $(( $(cat "$STATE/empty-secret-reads") - 1 )) > "$STATE/empty-secret-reads"; echo '{"success":true,"result":[]}'
    else touch "$STATE/$w.secrets"; jq -nR '{success: true, result: [inputs | select(length > 0) | {name: .}]}' < "$STATE/$w.secrets"; fi ;;
  schedules) cat "$STATE/$w.schedules.json" ;;
esac`;
const openssl = `echo "c3RhdGVrZXlzdGF0ZWtleXN0YXRla2V5c3RhdGVrZXk="`;
// The deploy wrapper has its own tests; here a stub records its argv and the
// values it was given, then marks the app's Worker deployed.
export const wrapperStub = (dir: string) => {
  const p = join(dir, "wrapper.sh");
  writeFileSync(
    p,
    `#!/usr/bin/env bash
[ "\${QUONFIG_SDK_KEY+set}" = set ] && echo "leaked-env wrapper QUONFIG_SDK_KEY" >> "$STUB_LOG"
if [ "\${WRANGLER_MODE:-}" = upload ]; then
  # cloud #732: a version that serves no traffic. The live Worker is untouched.
  w="oa-$([ "$2" = staging ] && echo s || echo p)-$1"
  keys=""; [ -z "\${SECRETS_FILE:-}" ] || keys="$(jq -r 'keys | join(",")' "$SECRETS_FILE")"
  echo "wrapper-upload $1 $2 nonce=\${RELEASE_NONCE:-} tag=\${DEPLOY_TAG:-} secrets=$keys file=\${SECRETS_FILE:+yes} reg=\${BROKER_REGISTRY_ID:-}\${DIRECTORY_REGISTRY_ID:-} client=\${GOOGLE_CLIENT_ID_PROD:-}\${GOOGLE_DIRECTORY_CLIENT_ID_PROD:-} hosts=\${HOSTS_KV_ID:-}" >> "$STUB_LOG"
  [ ! -f "$STATE/fail-upload-$1" ] || exit 1
  n=$(( $(cat "$STATE/upload-count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/upload-count"
  id="$(printf 'ffffffff-ffff-4fff-8fff-%012d' "$n")"
  tag="\${DEPLOY_TAG:-}"; msg="$tag \${RELEASE_NONCE:-}"
  [ ! -f "$STATE/bad-tag-$1" ] || tag="v9.9.9"
  [ ! -f "$STATE/bad-message-$1" ] || msg="$tag another-run"
  base='{"success":true,"result":{"bindings":[]}}'
  [ ! -f "$STATE/$w.next.json" ] || base="$(cat "$STATE/$w.next.json")"
  # Secrets the Worker already has stay on the version (versions upload keeps them); the file adds its own.
  carried='[]'; [ ! -f "$STATE/$w.secrets" ] || carried="$(jq -R . "$STATE/$w.secrets" | jq -sc 'map({type: "secret_text", name: .})')"
  added='[]'; [ -z "\${SECRETS_FILE:-}" ] || added="$(jq -c 'keys | map({type: "secret_text", name: .})' "$SECRETS_FILE")"
  [ ! -f "$STATE/no-secret-bindings-$1" ] || { carried='[]'; added='[]'; }
  jq -c --arg tag "$tag" --arg msg "$msg" --argjson c "$carried" --argjson a "$added" \\
    '.result.bindings as $b | {success: true, result: {annotations: {"workers/tag": $tag, "workers/message": $msg},
      resources: {script_runtime: {}, bindings: (($b | map(select(.type != "secret_text"))) + ((($b | map(select(.type == "secret_text"))) + $c + $a) | unique_by(.name)))}}}' <<< "$base" > "$STATE/version-$id.json"
  printf '%s' "$id" > "$VERSION_OUT"
  exit 0
fi
echo "wrapper $* reg=\${BROKER_REGISTRY_ID:-}\${DIRECTORY_REGISTRY_ID:-} client=\${GOOGLE_CLIENT_ID_PROD:-}\${GOOGLE_DIRECTORY_CLIENT_ID_PROD:-} hosts=\${HOSTS_KV_ID:-} db=\${PLATFORM_DB_ID:-} bdb=\${BILLING_DB_ID:-} tag=\${DEPLOY_TAG:-}" >> "$STUB_LOG"
w="oa-$([ "$2" = staging ] && echo s || echo p)-$1"
n=$(( $(cat "$STATE/wrapper-count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/wrapper-count"
# fail-wrapper-from: every call from that number on fails; fail-wrapper-at: just that call.
[ -f "$STATE/fail-wrapper-from" ] && [ "$n" -ge "$(cat "$STATE/fail-wrapper-from")" ] && exit 1
[ -f "$STATE/fail-wrapper-at" ] && [ "$n" -eq "$(cat "$STATE/fail-wrapper-at")" ] && exit 1
touch "$STATE/$w.exists"
[ -f "$STATE/$w.next.json" ] && cp "$STATE/$w.next.json" "$STATE/$w.settings.json"
exit 0
`,
  );
  return p;
};

// The provisioner and provisioning have Workers Logs on (#164); the brokers,
// dispatch and billing stay off (Workers Logs would record their URLs).
export const settings = (
  bindings: Record<string, unknown>[],
  obs = true,
  invocation: boolean | null = false,
) =>
  JSON.stringify({
    success: true,
    result: {
      bindings,
      observability: {
        enabled: obs,
        logs: { invocation_logs: invocation ?? undefined },
      },
    },
  });
export const settingsOff = (bindings: Record<string, unknown>[]) =>
  settings(bindings, false);
// The scheduler's bindings as Cloudflare reads them back (apps/scheduler
// wrangler.jsonc, per env).
// The alert wiring the deploy fills by default (ENV below holds the same).
export const SCHED_ALERTS = {
  ALERT_TO: "ops@example.com",
  ALERT_FROM: "alerts@open-artifacts.app",
  SIGNUP_DAILY_CAP: "20",
  SIGNUPS_ENABLED: "false",
};
// alerts null: the bindings without any alert var or ALERT_EMAIL destination.
export function schedulerBindings(
  p: "s" | "p",
  alerts: Record<string, string> | null = SCHED_ALERTS,
): Record<string, unknown>[] {
  const wiring = alerts
    ? Object.entries(alerts).map(([name, text]) => ({
        type: "plain_text",
        name,
        text,
      }))
    : [];
  return [
    ...wiring,
    { type: "d1", name: "PLATFORM_DB", id: DB },
    {
      type: "dispatch_namespace",
      name: "DISPATCHER",
      namespace: p === "s" ? "oa-staging" : "oa-prod",
    },
    {
      type: "service",
      name: "SHARED_TASKS",
      service: `oa-${p}-shared-app`,
      entrypoint: "SharedTasks",
    },
    ...(p === "s"
      ? [
          {
            type: "service",
            name: "REDLINE_TASKS",
            service: "oa-s-redline-app",
            entrypoint: "SharedTasks",
          },
          { type: "plain_text", name: "REDLINE_SHARED_RUNS", text: "1" },
        ]
      : []),
    {
      type: "service",
      name: "TENANT_CONFIG",
      service: `oa-${p}-provisioner`,
      entrypoint: "TenantConfigService",
    },
    {
      type: "plain_text",
      name: "OA_ENV",
      text: p === "s" ? "staging" : "prod",
    },
    { type: "plain_text", name: "EMAIL_QUOTA_ZONES", text: ZONE },
    { type: "plain_text", name: "EMAIL_DAILY_LIMIT", text: "1000" },
    {
      type: "service",
      name: "PROVISIONER",
      service: `oa-${p}-provisioner`,
      entrypoint: "ProvisionerRpc",
    },
    {
      type: "service",
      name: "ADMIN_OBSERVABILITY",
      service: `oa-${p}-provisioner`,
      entrypoint: "AdminObservability",
    },
    { type: "service", name: "BILLING", service: `oa-${p}-billing` },
    // cloud #849 Slice 3: both envs' schedulers bind LOGIN (member index sync).
    {
      type: "service",
      name: "LOGIN",
      service: `oa-${p}-provisioning`,
      entrypoint: "LoginChangeGate",
    },
    { type: "queue", name: "SIGNUPS", queue_name: `oa-${p}-signups` },
    { type: "queue", name: "FLEET_WAKE", queue_name: `oa-${p}-fleet-wake` },
    { type: "workflow", name: "PROVISION_INSTALL" },
    { type: "workflow", name: "MANAGE_INSTALL" },
    // cloud #264: the provisioner's JobWait; the repo's config declares it.
    {
      type: "durable_object_namespace",
      name: "JOB_WAIT",
      class_name: "JobWait",
      script_name: `oa-${p}-provisioner`,
    },
    alerts
      ? {
          type: "send_email",
          name: "ALERT_EMAIL",
          destination_address: alerts.ALERT_TO,
        }
      : { type: "send_email", name: "ALERT_EMAIL" },
  ];
}
// A queue listing (GET /accounts/{id}/queues) of these names.
export const queueList = (names: string[], total = names.length, pages = 1) =>
  JSON.stringify({
    success: true,
    result: names.map((queue_name) => ({ queue_name })),
    result_info: {
      page: 1,
      per_page: 100,
      count: names.length,
      total_count: total,
      total_pages: pages,
    },
  });
export const NEXT: Record<string, string> = {
  "oa-p-auth-broker": settingsOff([
    { type: "kv_namespace", name: "BROKER_REGISTRY", namespace_id: REG },
    { type: "plain_text", name: "GOOGLE_CLIENT_ID", text: CLIENT },
    {
      type: "plain_text",
      name: "BROKER_ORIGIN",
      text: "https://auth.open-artifacts.app",
    },
  ]),
  "oa-p-directory-broker": settingsOff([
    { type: "kv_namespace", name: "DIRECTORY_REGISTRY", namespace_id: DIRREG },
    { type: "plain_text", name: "GOOGLE_DIRECTORY_CLIENT_ID", text: DCLIENT },
    {
      type: "plain_text",
      name: "DIRECTORY_ORIGIN",
      text: "https://directory.open-artifacts.app",
    },
  ]),
  "oa-p-dispatch": settings([
    { type: "kv_namespace", name: "HOSTS", namespace_id: HOSTS },
    { type: "dispatch_namespace", name: "DISPATCHER", namespace: "oa-prod" },
    {
      type: "service",
      name: "SHARED_APP",
      service: "oa-p-shared-app",
      entrypoint: "SharedGateway",
    },
    {
      type: "service",
      name: "TENANT_CONFIG",
      service: "oa-p-provisioner",
      entrypoint: "TenantConfigService",
    },
    { type: "service", name: "AUTH_BROKER", service: "oa-p-auth-broker" },
    {
      type: "service",
      name: "DIRECTORY_BROKER",
      service: "oa-p-directory-broker",
    },
    { type: "service", name: "BILLING", service: "oa-p-billing" },
    {
      type: "service",
      name: "LOGIN",
      service: "oa-p-provisioning",
      entrypoint: "LoginChangeGate",
    },
    { type: "plain_text", name: "OA_ENV", text: "prod" },
  ]),
  "oa-s-dispatch": settings([
    { type: "kv_namespace", name: "HOSTS", namespace_id: HOSTS },
    { type: "dispatch_namespace", name: "DISPATCHER", namespace: "oa-staging" },
    {
      type: "service",
      name: "SHARED_APP",
      service: "oa-s-shared-app",
      entrypoint: "SharedGateway",
    },
    {
      type: "service",
      name: "REDLINE_APP",
      service: "oa-s-redline-app",
      entrypoint: "RedlineGateway",
    },
    {
      type: "service",
      name: "TENANT_CONFIG",
      service: "oa-s-provisioner",
      entrypoint: "TenantConfigService",
    },
    { type: "service", name: "AUTH_BROKER", service: "oa-s-auth-broker" },
    {
      type: "service",
      name: "DIRECTORY_BROKER",
      service: "oa-s-directory-broker",
    },
    { type: "service", name: "BILLING", service: "oa-s-billing" },
    {
      type: "service",
      name: "LOGIN",
      service: "oa-s-provisioning",
      entrypoint: "LoginChangeGate",
    },
    { type: "plain_text", name: "OA_ENV", text: "staging" },
  ]),
  "oa-p-inventory": settings([
    { type: "d1", name: "PLATFORM_DB", id: DB },
    { type: "kv_namespace", name: "HOSTS", namespace_id: HOSTS },
  ]),
  "oa-p-scheduler": settings(schedulerBindings("p"), true),
  "oa-s-scheduler": settings(schedulerBindings("s"), true),
};

// The Provisioning API Workers (design v7 10.2): vars and rate limits as the
// tag commits them, placeholders filled as the deploy fills them.
export const STORE = "5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e";
export const OAUTH = "0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a";
export const REPO_ID = "1012345678";
export const FILLS = {
  SIGNUP_DAILY_CAP: "20",
  SIGNUPS_ENABLED: "false",
  WELCOME_FROM: "welcome@open-artifacts.app",
  ACCOUNT_ID: ACCT,
  GITHUB_REPOSITORY_ID: REPO_ID,
};
export const varsOf = (app: string, env: "staging" | "prod") =>
  Object.entries(
    committedVars(
      readFileSync(join(root, "apps", app, "wrangler.jsonc"), "utf8"),
      env,
      FILLS,
    ),
  ).map(([name, text]) => ({ type: "plain_text", name, text }));
export const ratelimits = (env: "staging" | "prod") =>
  committedRateLimits(
    readFileSync(join(root, "apps/provisioning/wrangler.jsonc"), "utf8"),
    env,
  ).map((r) => ({
    type: "ratelimit",
    name: r.name,
    namespace_id: r.namespace_id,
    simple: { limit: r.limit, period: r.period },
  }));
export const provisionerSettings = (
  p = "p",
  env: "staging" | "prod" = "prod",
) =>
  settings([
    { type: "d1", name: "PLATFORM_DB", id: DB },
    {
      type: "dispatch_namespace",
      name: "DISPATCHER",
      namespace: `oa-${env}`,
    },
    { type: "kv_namespace", name: "HOSTS", namespace_id: HOSTS },
    { type: "kv_namespace", name: "BROKER_REGISTRY", namespace_id: REG },
    { type: "kv_namespace", name: "DIRECTORY_REGISTRY", namespace_id: DIRREG },
    {
      type: "service",
      name: "SHARED_CONTROL",
      service: `oa-${p}-scheduler`,
      entrypoint: "SharedControl",
    },
    ...(env === "staging"
      ? [
          {
            type: "service",
            name: "REDLINE_APP",
            service: "oa-s-redline-app",
            entrypoint: "RedlineGateway",
          },
          {
            type: "service",
            name: "REDLINE_CONTROL",
            service: "oa-s-scheduler",
            entrypoint: "RedlineControl",
          },
        ]
      : []),
    { type: "r2_bucket", name: "RELEASES", bucket_name: `oa-${p}-releases` },
    { type: "send_email", name: "WELCOME_EMAIL" },
    {
      type: "secrets_store_secret",
      name: "PROVISION_TOKEN",
      store_id: STORE,
      secret_name: `oa-${p}-provision-token`,
    },
    {
      type: "workflow",
      name: "PROVISION_INSTALL",
      workflow_name: `oa-${p}-provision-install`,
      class_name: "ProvisionInstall",
    },
    {
      type: "workflow",
      name: "MANAGE_INSTALL",
      workflow_name: `oa-${p}-manage-install`,
      class_name: "ManageInstall",
    },
    // cloud #264: R15's held read; the tag declares it.
    {
      type: "durable_object_namespace",
      name: "JOB_WAIT",
      class_name: "JobWait",
    },
    // cloud #264: every ManageInstall job's end wakes the fleet.
    { type: "queue", name: "FLEET_WAKE", queue_name: `oa-${p}-fleet-wake` },
    ...varsOf("provisioner", env),
  ]);
export const provisioningBindings = (
  p = "p",
  env: "staging" | "prod" = "prod",
) => [
  { type: "d1", name: "PLATFORM_DB", id: DB },
  // #1176: the platform's own release tag (apps/provisioning/wrangler.jsonc).
  { type: "version_metadata", name: "CF_VERSION_METADATA" },
  { type: "kv_namespace", name: "OAUTH_KV", namespace_id: OAUTH },
  // The install registry, read-only (#2520 / cross-instance sharing): both envs.
  { type: "kv_namespace", name: "BROKER_REGISTRY", namespace_id: REG },
  {
    type: "service",
    name: "SHARED_SIGNUPS",
    service: `oa-${p}-provisioner`,
    entrypoint: "SharedSignups",
  },
  ...(env === "staging"
    ? [
        {
          type: "service",
          name: "REDLINE_TASKS",
          service: "oa-s-redline-app",
          entrypoint: "SharedTasks",
        },
      ]
    : []),
  {
    type: "service",
    name: "PROVISIONER",
    service: `oa-${p}-provisioner`,
    entrypoint: "ProvisionerRpc",
  },
  {
    type: "service",
    name: "SHARING_EVIDENCE",
    service: `oa-${p}-provisioner`,
    entrypoint: "SharingEvidence",
  },
  {
    type: "service",
    name: "PLATFORM_FLAGS",
    service: `oa-${p}-provisioner`,
    entrypoint: "PlatformFlags",
  },
  {
    type: "service",
    name: "ADMIN_OBSERVABILITY",
    service: `oa-${p}-provisioner`,
    entrypoint: "AdminObservability",
  },
  { type: "service", name: "AUTH_BROKER", service: `oa-${p}-auth-broker` },
  // The tag declares billing's operator entrypoint (#66), staging and prod.
  {
    type: "service",
    name: "BILLING",
    service: `oa-${p}-billing`,
    entrypoint: "BillingOperatorRpc",
  },
  { type: "queue", name: "SIGNUPS", queue_name: `oa-${p}-signups` },
  ...(env === "staging"
    ? [
        {
          type: "queue",
          name: "STAGING_TTL_WAKE",
          queue_name: "oa-s-fleet-wake",
        },
      ]
    : []),
  { type: "assets", name: "ASSETS" },
  // cloud #264: R15's held read waits on the provisioner's JobWait.
  {
    type: "durable_object_namespace",
    name: "JOB_WAIT",
    class_name: "JobWait",
    script_name: `oa-${p}-provisioner`,
  },
  // The approval email (#2096): the provisioner's sender.
  { type: "send_email", name: "WELCOME_EMAIL" },
  ...[
    "PROVISION_INSTALL:ProvisionInstall:provision",
    "MANAGE_INSTALL:ManageInstall:manage",
  ].map((w) => {
    const [name, cls, n] = w.split(":");
    return {
      type: "workflow",
      name,
      workflow_name: `oa-${p}-${n}-install`,
      class_name: cls,
      script_name: `oa-${p}-provisioner`,
    };
  }),
  ...ratelimits(env),
  ...varsOf("provisioning", env),
  { type: "secret_text", name: "ADMIN_SESSION_KEY" },
  { type: "secret_text", name: "ADMIN_BROKER_KEY" },
  { type: "secret_text", name: "ADMIN_IDENTITIES" },
  // The member index (cloud #849 Slice 3): its store key, both envs.
  { type: "secret_text", name: "MEMBER_STORE_KEY" },
  // The staging tag turns the opt-out list on (open-artifacts#2652).
  ...(env === "staging"
    ? [
        { type: "secret_text", name: "OPTOUT_STORE_KEY" },
        { type: "secret_text", name: "OPTOUT_TOKEN_KEY" },
      ]
    : []),
];
for (const [p, env] of [
  ["s", "staging"],
  ["p", "prod"],
] as const)
  NEXT[`oa-${p}-billing`] = settingsOff([
    { type: "d1", name: "BILLING_DB", id: BDB },
    { type: "kv_namespace", name: "BROKER_REGISTRY", namespace_id: REG },
    ...Object.entries(
      committedVars(
        readFileSync(join(root, "apps/billing/wrangler.jsonc"), "utf8"),
        env,
        PRICES,
      ),
    ).map(([name, text]) => ({ type: "plain_text", name, text })),
    { type: "secret_text", name: "STRIPE_SECRET_KEY" },
    { type: "secret_text", name: "STRIPE_WEBHOOK_SECRET" },
  ]);
// Each env's provisioner, with its BILLING binding to billing's RPC entrypoint
// (#1568; the tag declares it).
for (const [p, env] of [
  ["p", "prod"],
  ["s", "staging"],
] as const)
  NEXT[`oa-${p}-provisioner`] = (() => {
    const o = JSON.parse(provisionerSettings(p, env));
    o.result.bindings.push({
      type: "service",
      name: "BILLING",
      service: `oa-${p}-billing`,
      entrypoint: "BillingProvisionerRpc",
    });
    // Both envs' tags turn MEMBER_INDEX on (and staging turns OPTOUT_LIST on): root key.
    o.result.bindings.push({ type: "secret_text", name: "OPTOUT_ROOT_KEY" });
    return JSON.stringify(o);
  })();
for (const [p, env] of [
  ["s", "staging"],
  ["p", "prod"],
] as const)
  NEXT[`oa-${p}-mcp-gateway`] = settingsOff([
    { type: "d1", name: "GATEWAY_DB", id: GDB },
    { type: "d1", name: "PLATFORM_DB", id: DB },
    { type: "kv_namespace", name: "HOSTS", namespace_id: HOSTS },
    { type: "dispatch_namespace", name: "DISPATCHER", namespace: `oa-${env}` },
    { type: "send_email", name: "WELCOME_EMAIL" },
    {
      type: "service",
      name: "SHARED_APP",
      service: `oa-${p}-shared-app`,
      entrypoint: "SharedGateway",
    },
    {
      type: "service",
      name: "TENANT_CONFIG",
      service: `oa-${p}-provisioner`,
      entrypoint: "TenantConfigService",
    },
    {
      type: "service",
      name: "MEMBER_HASH",
      service: `oa-${p}-provisioner`,
      entrypoint: "GatewayMemberHash",
    },
    { type: "service", name: "AUTH_BROKER", service: `oa-${p}-auth-broker` },
    {
      type: "service",
      name: "DIRECTORY_BROKER",
      service: `oa-${p}-directory-broker`,
    },
    { type: "service", name: "BILLING", service: `oa-${p}-billing` },
    {
      type: "service",
      name: "LOGIN",
      service: `oa-${p}-provisioning`,
      entrypoint: "LoginChangeGate",
    },
    {
      type: "service",
      name: "MEMBERS",
      service: `oa-${p}-provisioning`,
      entrypoint: "MemberLookup",
    },
    ...committedRateLimits(
      readFileSync(join(root, "apps/mcp-gateway/wrangler.jsonc"), "utf8"),
      env,
    ).map((r) => ({
      type: "ratelimit",
      name: r.name,
      namespace_id: r.namespace_id,
      simple: { limit: r.limit, period: r.period },
    })),
    ...Object.entries(
      committedVars(
        readFileSync(join(root, "apps/mcp-gateway/wrangler.jsonc"), "utf8"),
        env,
        { WELCOME_FROM: FILLS.WELCOME_FROM },
      ),
    ).map(([name, text]) => ({ type: "plain_text", name, text })),
    { type: "secret_text", name: "GATEWAY_BROKER_KEY" },
    { type: "secret_text", name: "GATEWAY_TOKEN_KEY" },
  ]);
NEXT["oa-p-provisioning"] = settings(provisioningBindings());
NEXT["oa-s-provisioning"] = settings(provisioningBindings("s", "staging"));

export const ENV = {
  // Both hosted environments run the bootstrapped shared-only runtime (cloud #990).
  SHARED_RUNTIME_STAGE: "1",
  // The put's retry waits (#55) cost nothing here.
  PUT_RETRY_SLEEP: "0",
  // Not in CI by default (CI sets these, and prod there needs main).
  GITHUB_ACTIONS: "",
  GITHUB_REF: "",
  DEPLOY_ENVIRONMENT: "",
  CLOUDFLARE_API_TOKEN: TOKEN,
  EXPECT_TOKEN: TOKEN,
  CLOUDFLARE_ACCOUNT_ID: ACCT,
  BROKER_REGISTRY_ID: REG,
  GOOGLE_CLIENT_ID: CLIENT,
  GOOGLE_CLIENT_SECRET: SECRET,
  DIRECTORY_REGISTRY_ID: DIRREG,
  GOOGLE_DIRECTORY_CLIENT_ID: DCLIENT,
  GOOGLE_DIRECTORY_CLIENT_SECRET: DSECRET,
  ADMIN_IDENTITIES: IDS,
  HOSTS_KV_ID: HOSTS,
  PLATFORM_DB_ID: DB,
  MAIN_MIGRATION_LOCK: join(root, "apps/platform-db/migration-lock.json"),
  EMAIL_ZONE_TAGS: ZONE,
  EMAIL_DAILY_LIMIT: "1000",
  ALERT_TO: SCHED_ALERTS.ALERT_TO,
  ALERT_FROM: SCHED_ALERTS.ALERT_FROM,
  GITHUB_REPOSITORY: "o/r",
  SECRETS_STORE_ID: STORE,
  SIGNUP_DAILY_CAP: FILLS.SIGNUP_DAILY_CAP,
  SIGNUPS_ENABLED: FILLS.SIGNUPS_ENABLED,
  WELCOME_FROM: FILLS.WELCOME_FROM,
  GITHUB_REPOSITORY_ID: REPO_ID,
  NEW_KV: OAUTH,
  BILLING_DB_ID: BDB,
  MAIN_BILLING_MIGRATION_LOCK: join(root, "apps/billing/migration-lock.json"),
  GATEWAY_DB_ID: GDB,
  MAIN_GATEWAY_MIGRATION_LOCK: join(
    root,
    "apps/mcp-gateway/migration-lock.json",
  ),
  STRIPE_SECRET_KEY: STRIPE_KEY,
  STRIPE_WEBHOOK_SECRET: STRIPE_WH,
  ...PRICES,
};

// What the scheduler needs deployed first.
// Both envs also need oa-<p>-billing: the BILLING binding (#1568).
export const SCHED_DEPS = (p: "s" | "p") => [
  `oa-${p}-auth-broker`,
  `oa-${p}-directory-broker`,
  `oa-${p}-provisioner`,
  `oa-${p}-billing`,
];

// The scheduler's config: #915's placeholders (the repo's own once it carries
// them). A config without them refuses (4.8), so every scheduler run below
// uses the repo's deploy script beside this config.
export const F915 = readFileSync(
  join(root, "scripts/ops/testdata/scheduler-915.wrangler.jsonc"),
  "utf8",
);
export const REAL_SCHED = readFileSync(
  join(root, "apps/scheduler/wrangler.jsonc"),
  "utf8",
);
export const pinned = (src: string) => src.includes("{{ALERT_TO_PROD}}");
export const SCHED_CONFIG = pinned(REAL_SCHED) ? REAL_SCHED : F915;
/** The repo's deploy script and wrangler-env.ts beside these app configs (app -> wrangler.jsonc). */
export const tree = (configs: Record<string, string>) => {
  const t = mkdtempSync(join(tmpdir(), "oa-hosted-tree-"));
  for (const f of [
    "deploy-hosted-platform.sh",
    "wrangler-env.ts",
    // The provisioning target mints its admin broker key with it.
    "broker-key.ts",
  ])
    write(
      join(t, "scripts/ops", f),
      readFileSync(join(root, "scripts/ops", f), "utf8"),
    );
  write(
    join(t, "packages/bundle/src/template.ts"),
    readFileSync(join(root, "packages/bundle/src/template.ts"), "utf8"),
  );
  // Provide the repo's provisioning wrangler by default so dispatcher_pre can
  // read SHARED_ONLY even when a test overrides only another app's config.
  write(
    join(t, "apps/provisioning/wrangler.jsonc"),
    readFileSync(join(root, "apps/provisioning/wrangler.jsonc"), "utf8"),
  );
  for (const [app, config] of Object.entries(configs))
    write(join(t, "apps", app, "wrangler.jsonc"), config);
  return join(t, "scripts/ops/deploy-hosted-platform.sh");
};

export const setup = (
  opts: {
    /** App configs to deploy from instead of the repo's (app -> wrangler.jsonc). */
    configs?: Record<string, string>;
    exists?: readonly string[];
    /** Prod's oa-p-billing does not exist (it does by default: prod's tag declares BILLING). */
    noBilling?: boolean;
    /** Staging's oa-s-provisioning does not exist (it does by default: staging dispatch's LOGIN binds it, #2520). */
    noProvisioning?: boolean;
    secrets?: Record<string, string[]>;
    next?: Record<string, string>;
    failSecrets?: boolean;
    pins?: { staging?: string | null; prod?: string | null };
    /** Extra state files (name -> content). */
    files?: Record<string, string>;
    /** Stub node (logs its argv, exits $NODE_EXIT); "billing": only billing-db.ts / mcp-gateway-db.ts are stubbed. */
    node?: boolean | "billing";
    // The account's queue listing; null: the listing fails.
    queues?: string | null;
  } = {},
) => {
  const sb = sandbox({
    pnpm,
    curl,
    openssl,
    ...(opts.node === "billing"
      ? {
          node: `case "$*" in *billing-db.ts*|*mcp-gateway-db.ts*) exit "\${NODE_EXIT:-0}" ;; *billing-tier-check.ts*) exit "\${TIER_CHECK_EXIT:-0}" ;; *stripe-price-livemode.ts*) exit "\${PRICE_CHECK_EXIT:-0}" ;; esac\nexec "$REAL_NODE" "$@"`,
        }
      : opts.node
        ? { node: `exit "\${NODE_EXIT:-0}"` }
        : {
            // The prod TIER guard reads Cloudflare; stubbed (its own test runs it).
            node: `case "$*" in *billing-tier-check.ts*) exit "\${TIER_CHECK_EXIT:-0}" ;; esac\nexec "\${REAL_NODE:-${process.execPath}}" "$@"`,
          }),
  });
  const state = join(sb.dir, "state");
  mkdirSync(state);
  for (const [w, s] of Object.entries({ ...NEXT, ...opts.next }))
    writeFileSync(join(state, `${w}.next.json`), s);
  for (const p of ["s", "p"])
    writeFileSync(
      join(state, `oa-${p}-billing.schedules.json`),
      JSON.stringify({
        success: true,
        result: { schedules: [{ cron: "17 3 * * *" }] },
      }),
    );
  for (const p of ["s", "p"])
    writeFileSync(
      join(state, `oa-${p}-scheduler.schedules.json`),
      JSON.stringify({
        success: true,
        result: {
          schedules: [{ cron: "17 3 * * *" }, { cron: "*/2 * * * *" }],
        },
      }),
    );
  const queues =
    opts.queues === undefined
      ? queueList([
          "oa-p-signups",
          "oa-s-signups",
          "oa-p-fleet-wake",
          "oa-s-fleet-wake",
          "other",
        ])
      : opts.queues;
  if (queues !== null) writeFileSync(join(state, "queues.json"), queues);
  for (const w of [
    ...(opts.exists ?? []),
    ...(opts.noBilling || opts.exists?.includes("oa-p-billing")
      ? []
      : ["oa-p-billing"]),
    ...(opts.noProvisioning || opts.exists?.includes("oa-s-provisioning")
      ? []
      : ["oa-s-provisioning"]),
  ]) {
    writeFileSync(join(state, `${w}.exists`), "");
    if (NEXT[w])
      writeFileSync(join(state, `${w}.settings.json`), NEXT[w] as string);
  }
  for (const [w, names] of Object.entries(opts.secrets ?? {}))
    writeFileSync(join(state, `${w}.secrets`), `${names.join("\n")}\n`);
  if (opts.failSecrets) writeFileSync(join(state, "fail-secrets"), "");
  for (const [f, v] of Object.entries(opts.files ?? {}))
    writeFileSync(join(state, f), v);
  // Provision's pin, as main's wfp.ts states it (stubbed: prod's real pin is
  // PR #875's).
  const pinFile = join(sb.dir, "wfp.ts");
  writeFileSync(
    pinFile,
    `export const BROKER_GOOGLE_CLIENT_ID: Readonly<Record<Env, string | null>> =\n  Object.freeze({\n    staging:\n      ${JSON.stringify(opts.pins?.staging === undefined ? CLIENT : opts.pins.staging)},\n    prod: ${JSON.stringify(opts.pins?.prod === undefined ? CLIENT : opts.pins.prod)},\n  });\n`,
  );
  const run = (
    target: string,
    env: Record<string, string> = {},
    envName = "prod",
  ) => {
    const provWorker = `oa-${envName === "staging" ? "s" : "p"}-provisioning`;
    if (
      (target === "dispatch" || target === "scheduler") &&
      !opts.noProvisioning &&
      !existsSync(join(state, `${provWorker}.exists`))
    ) {
      writeFileSync(join(state, `${provWorker}.exists`), "");
      if (NEXT[provWorker])
        writeFileSync(
          join(state, `${provWorker}.settings.json`),
          NEXT[provWorker] as string,
        );
    }
    const script =
      target === "scheduler" || opts.configs
        ? tree({ scheduler: SCHED_CONFIG, ...opts.configs })
        : SCRIPT;
    const r = sb.run(["bash", script, envName, target], {
      env: {
        ...ENV,
        STATE: state,
        REAL_NODE: process.execPath,
        DEPLOY_WRAPPER: wrapperStub(sb.dir),
        BROKER_PIN_FILE: pinFile,
        ...env,
      },
    });
    const log = sb.log();
    return { ...r, log, writes: log.filter((l) => l.startsWith("WRITE")) };
  };
  // cloud #732: the same target in DEPLOY_MODE=upload (a version that serves no
  // traffic), its version id read back from VERSIONS_DIR/<target>.
  const upload = (
    target: string,
    env: Record<string, string> = {},
    envName = "prod",
  ) => {
    const versions = join(sb.dir, "versions");
    mkdirSync(versions, { recursive: true });
    const r = run(
      target,
      {
        DEPLOY_MODE: "upload",
        VERSIONS_DIR: versions,
        RELEASE_NONCE: NONCE,
        DEPLOY_TAG: UPLOAD_TAG,
        ...env,
      },
      envName,
    );
    const f = join(versions, target);
    return {
      ...r,
      id: existsSync(f) ? readFileSync(f, "utf8") : null,
      uploads: r.log.filter((l) => l.startsWith("wrapper-upload ")),
      pnpm: r.log.filter((l) => l.startsWith("pnpm exec")),
    };
  };
  return { run, upload, state, sb };
};
export const NONCE = "run1.1.abc123";
export const UPLOAD_TAG = "v1.2.3";
// Nothing secret in any argv, stdout or stderr.
export const clean = (r: { out: string; err: string; log: string[] }) => {
  const all = [r.out, r.err, ...r.log].join("\n");
  for (const s of [
    TOKEN,
    SECRET,
    DSECRET,
    STRIPE_KEY,
    STRIPE_LIVE,
    STRIPE_WH,
    "k".repeat(64),
    "c3RhdGVrZXlz",
  ])
    expect(all).not.toContain(s);
};
// Nothing deployed or set: no wrapper, pnpm or wrangler call.
export const noDeploy = (log: string[]) =>
  log.filter((l) => /^(pnpm|wrapper|wrangler) /.test(l));
export const puts = (log: string[]) =>
  log.filter((l) => l.startsWith("stdin-len")).map((l) => l.split(" ")[1]);
export const deletes = (log: string[]) =>
  log.filter((l) => l.startsWith("secret-delete")).map((l) => l.split(" ")[1]);
