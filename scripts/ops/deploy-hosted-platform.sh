#!/usr/bin/env bash
# Deploys one hosted platform Worker of one env (staging or prod) from CI
# (deploy-hosted-platform.yml),
# with the same fill-and-verify rules as the runbook (docs/ops/hosted.md):
#   1. deploy through deploy-platform-worker.sh (allowlist, placeholders filled
#      and checked, `--env <env>`, never an entry point or --name);
#   2. secrets only after the Worker exists: Google client secrets from the
#      environment (the auth broker's only when given or absent: rotation is a
#      re-run with it); generated keys on the first run only, never stored
#      anywhere else;
#   3. read the deployed settings back and refuse on any mismatch.
# Secrets go to wrangler on stdin and the API token to curl on stdin (-K -):
# none is ever in argv or printed.
# VERIFY_ONLY=1 deploys and sets nothing: it only reads the live Worker back and
# runs every check (a read-only rehearsal against what is deployed).
# Usage (env as below): scripts/ops/deploy-hosted-platform.sh staging|prod <target>
#   platform-db      PLATFORM_DB_ID MAIN_MIGRATION_LOCK (main's migration-lock.json;
#                    migrations, scripts/ops/platform-db.ts)
#   auth-broker      BROKER_REGISTRY_ID GOOGLE_CLIENT_ID [GOOGLE_CLIENT_SECRET]
#                    BROKER_PIN_FILE (main's packages/provision/src/wfp.ts: the
#                    client must equal its BROKER_GOOGLE_CLIENT_ID[<env>])
#                    [GITHUB_MCP_CLIENT_ID GITHUB_MCP_CLIENT_SECRET]
#                    [SLACK_MCP_CLIENT_ID SLACK_MCP_CLIENT_SECRET]
#                    [GOOGLE_MCP_CLIENT_ID GOOGLE_MCP_CLIENT_SECRET] (#1080,
#                    open-artifacts#6066, the connector presets' OAuth apps:
#                    each preset's pair is given whole or not at all, both put
#                    as Worker secrets; a half pair is refused before anything
#                    changes; neither given leaves the preset not_configured)
#                    [GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET]
#                    [MICROSOFT_CLIENT_ID MICROSOFT_CLIENT_SECRET]
#                    [APPLE_CLIENT_ID APPLE_TEAM_ID APPLE_KEY_ID APPLE_PRIVATE_KEY]
#                    (open-artifacts#3087, optional brokered sign-in providers:
#                    each group is given whole or not at all unless the missing
#                    secret already lives on oa-<p>-auth-broker; existing Worker
#                    secrets are preserved untouched; BROKER_MICROSOFT_CLIENT_ID
#                    auto-supplies MICROSOFT_CLIENT_ID when MICROSOFT_CLIENT_SECRET
#                    is present or given; APPLE_PRIVATE_KEY preserves multi-line PEM)
#   directory-broker DIRECTORY_REGISTRY_ID GOOGLE_DIRECTORY_CLIENT_ID GOOGLE_DIRECTORY_CLIENT_SECRET
#   provision-token  SECRETS_STORE_ID (reads only: the user pastes the secret)
#   provisioner      PLATFORM_DB_ID SECRETS_STORE_ID SIGNUP_DAILY_CAP SIGNUPS_ENABLED WELCOME_FROM
#   billing          BILLING_DB_ID (D1 oa-<p>-billing, which must exist)
#                    BROKER_REGISTRY_ID MAIN_BILLING_MIGRATION_LOCK (main's
#                    apps/billing/migration-lock.json; migrations,
#                    scripts/ops/billing-db.ts) the four Stripe price ids
#                    (STRIPE_PRICE_TEAM, _BUSINESS, _SOLO_MONTHLY, _SOLO_YEARLY; optional
#                    _TEAM_YEARLY, _BUSINESS_YEARLY until made)
#                    and, unless VERIFY_ONLY, STRIPE_SECRET_KEY and
#                    STRIPE_WEBHOOK_SECRET (the Environment's; a test-mode key
#                    on staging, a restricted rk_live_ key on prod, never
#                    sk_live_; both put on the Worker, a run without them
#                    fails before anything changes)
#   dispatch         HOSTS_KV_ID (both brokers must exist; on staging, when the
#                    tag declares a BILLING binding, oa-<p>-billing too, #1568)
#   mcp-gateway      GATEWAY_DB_ID PLATFORM_DB_ID HOSTS_KV_ID BROKER_REGISTRY_ID WELCOME_FROM
#                    MAIN_GATEWAY_MIGRATION_LOCK (main's
#                    apps/mcp-gateway/migration-lock.json; migrations,
#                    scripts/ops/mcp-gateway-db.ts; provisioner, provisioning,
#                    both brokers, billing and shared-app must exist; prod also
#                    needs PROD_MCP_GATEWAY_DEPLOY=on)
#   scheduler        PLATFORM_DB_ID EMAIL_ZONE_TAGS EMAIL_DAILY_LIMIT ALERT_TO ALERT_FROM
#                    SIGNUP_DAILY_CAP SIGNUPS_ENABLED (both brokers,
#                    oa-<p>-provisioner and the oa-<p>-signups queue must exist;
#                    the oa-<p>-fleet-wake queue it consumes is created when
#                    absent, cloud #264)
#                    [FLEET_SMOKE_TOKEN FLEET_SMOKE_SHARE_TO] (#1343, the canary
#                    smoke's secrets: put on this Worker only, when given)
#   inventory        PLATFORM_DB_ID HOSTS_KV_ID GITHUB_REPOSITORY_ID GITHUB_REPOSITORY
#                    (owner/repo: the OIDC principal, design v7 6.3)
#   provisioning     PLATFORM_DB_ID BROKER_REGISTRY_ID DIRECTORY_REGISTRY_ID SIGNUPS_ENABLED
#                    GITHUB_REPOSITORY_ID SIGNUP_DAILY_CAP ADMIN_IDENTITIES (the
#                    Environment secret `email:sub,...`, #1007; the provisioner
#                    and auth broker must exist)
# Always: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID. DEPLOY_TAG (vX.Y.Z) goes to the
# wrapper, which tags each version with it; CI deploys require it.
#
# DEPLOY_MODE (cloud #732, prepare every Worker, then promote):
#   (unset)       as above: deploy, secret puts, read-back of what is live
#   upload        every check and additive step as above, then a version that
#                 serves no traffic (the wrapper in WRANGLER_MODE=upload) in
#                 place of the deploy, and no live write: a secret is added to
#                 a JSON file shipped with the version (--secrets-file), not
#                 put; the read-back reads THAT version (GET versions/<id>), and
#                 its tag and message ("<DEPLOY_TAG> <RELEASE_NONCE>") must be
#                 this run's. A Worker that does not exist is refused: a first
#                 deploy is a bootstrap, not a release. The version id is left in
#                 $VERSIONS_DIR/<target>. Needs VERSIONS_DIR, RELEASE_NONCE and
#                 DEPLOY_TAG; refuses VERIFY_ONLY.
#   post-promote  after the Worker was promoted: the live-state checks and
#                 cleanups an upload can't make (inventory's retired
#                 INVENTORY_KEY, provisioning's bundle, billing's and the
#                 scheduler's cron triggers, and the Workers Logs setting of
#                 the provisioner, provisioning and dispatch: an upload can only
#                 read the live Worker's, so that check moved here). Refuses
#                 VERIFY_ONLY. Nothing else.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 staging|prod platform-db|auth-broker|directory-broker|billing|provision-token|provisioner|dispatch|mcp-gateway|scheduler|inventory|provisioning" >&2
  exit 2
fi
env="$1"
target="$2"
case "$env" in
  staging) P=s; ZONE=open-artifacts-staging.app ;;
  prod) P=p; ZONE=open-artifacts.app ;;
  *) echo "env must be staging or prod" >&2; exit 2 ;;
esac
SHARED=""
if [ "${SHARED_RUNTIME_STAGE:-0}" = 1 ]; then SHARED=1; fi
export SHARED_RUNTIME_STAGE="${SHARED:-0}"
# In CI, prod runs only from main, in the prod deploy Environment.
if [ "${GITHUB_ACTIONS:-}" = true ] && [ "$env" = prod ]; then
  [ "${GITHUB_REF:-}" = refs/heads/main ] || { echo "prod deploys run only from main (GITHUB_REF is ${GITHUB_REF:-unset})" >&2; exit 2; }
  [ "${DEPLOY_ENVIRONMENT:-}" = hosted-prod-deploy ] || { echo "prod deploys run only in hosted-prod-deploy" >&2; exit 2; }
fi
VERIFY_ONLY="${VERIFY_ONLY:-}"
DEPLOY_MODE="${DEPLOY_MODE:-}"
UPLOAD=""
case "$DEPLOY_MODE" in
  "") ;;
  post-promote)
    [ -z "$VERIFY_ONLY" ] || { echo "DEPLOY_MODE=post-promote and VERIFY_ONLY are exclusive" >&2; exit 2; }
    ;;
  upload)
    UPLOAD=1
    [ -z "$VERIFY_ONLY" ] || { echo "DEPLOY_MODE=upload and VERIFY_ONLY are exclusive" >&2; exit 2; }
    [ -n "${VERSIONS_DIR:-}" ] && [ -d "$VERSIONS_DIR" ] || { echo "VERSIONS_DIR must be a directory in DEPLOY_MODE=upload" >&2; exit 2; }
    [ -n "${RELEASE_NONCE:-}" ] || { echo "RELEASE_NONCE is required in DEPLOY_MODE=upload" >&2; exit 2; }
    [[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "DEPLOY_TAG must be a stable vX.Y.Z release tag in DEPLOY_MODE=upload" >&2; exit 2; }
    ;;
  *) echo "DEPLOY_MODE must be upload or post-promote" >&2; exit 2 ;;
esac
# Production mcp-gateway stays gated behind prod.json's mcp_gateway_deploy
# switch (exported as PROD_MCP_GATEWAY_DEPLOY=on) before any mode dispatch
# (deploy, upload, post-promote, verify-only).
if [ "$target" = mcp-gateway ] && [ "$env" = prod ] && [ "${PROD_MCP_GATEWAY_DEPLOY:-}" != on ]; then
  echo "oa-p-mcp-gateway: mcp_gateway_deploy is off in .github/hosted/prod.json; refusing prod deploy" >&2
  exit 1
fi
# The release tag every deployed Worker version carries (the wrapper passes it
# to wrangler as --tag, #1040). In CI a deploy needs it, checked before
# anything changes; verify_only deploys nothing.
if [ "${GITHUB_ACTIONS:-}" = true ] && [ -z "$VERIFY_ONLY" ]; then
  [[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "DEPLOY_TAG must be a stable vX.Y.Z release tag in CI" >&2; exit 2; }
fi
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# The allowlisted deploy wrapper (tests swap in a stub).
wrapper="${DEPLOY_WRAPPER:-$root/scripts/ops/deploy-platform-worker.sh}"
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
[[ "$CLOUDFLARE_ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]] || { echo "CLOUDFLARE_ACCOUNT_ID must be 32 hex" >&2; exit 2; }
ACCT="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
# Upload mode: the secrets this target adds to its version, as one JSON object
# (name -> value) in a private file, deleted on exit, never printed, never in
# argv (put_secret reads each value from stdin). Made now, not on the first
# secret, because put_secret often runs as the last stage of a pipeline: a
# subshell, which could not hand a new path back. The wrapper passes it as
# --secrets-file only when it holds a name.
SECRETS_FILE=""
# The candidate version this run uploaded (upload mode): what settings and
# secret_names read, in place of the live Worker.
CANDIDATE_ID=""
CANDIDATE_WORKER=""
WRAPPER_PID=""
VF_TMP=""
cleanup() {
  if [ -n "$WRAPPER_PID" ]; then
    kill -TERM "$WRAPPER_PID" 2> /dev/null || true
    wait "$WRAPPER_PID" 2> /dev/null || true
    WRAPPER_PID=""
  fi
  [ -z "$VF_TMP" ] || command rm -f "$VF_TMP"
  [ -z "$SECRETS_FILE" ] || command rm -f "$SECRETS_FILE" "$SECRETS_FILE.new"
}
trap cleanup EXIT
trap 'cleanup; exit 143' TERM INT
if [ -n "$UPLOAD" ]; then
  umask 077
  SECRETS_FILE="$(mktemp)"
  printf '{}' > "$SECRETS_FILE"
fi

# A Cloudflare API GET; the token reaches curl on stdin, never argv.
cf_get() {
  printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - "$ACCT$1"
}
# cf_send <method> <path> <body>: a write; the body is never a secret.
cf_send() {
  printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -X "$1" -H 'content-type: application/json' --data-binary "$3" "$ACCT$2"
}
# The body, only when .success is true; else the errors (never a token) and exit 1.
must() {
  local body
  body="$(cat)"
  if [ "$(jq -r '.success' <<< "$body" 2> /dev/null)" != true ]; then
    echo "$1 failed: $(jq -c '.errors' <<< "$body" 2> /dev/null || echo 'unparsable response')" >&2
    exit 1
  fi
  printf '%s' "$body"
}
# worker_exists <name>: returns 0 when Cloudflare confirms the Worker exists
# (HTTP 200 and .success == true), returns 1 ONLY on confirmed absence (HTTP
# 404 with Cloudflare error code 10007, script not found), and exits 1 on any
# transport, parse, auth, or other API error so callers fail closed instead of
# mistaking an outage or auth failure for a brand-new Worker.
worker_exists() {
  local out code body
  out="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -w '\n%{http_code}' "$ACCT/workers/scripts/$1/settings")" || {
    echo "read $1 settings failed: network error" >&2
    exit 1
  }
  code="${out##*$'\n'}"
  body="${out%$'\n'*}"
  if [ "$code" = 200 ] && jq -se 'length == 1 and (.[0] | type == "object" and .success == true)' <<< "$body" > /dev/null 2>&1; then
    return 0
  fi
  if [ "$code" = 404 ] && jq -se 'length == 1 and (.[0] | type == "object" and .success == false and ((.errors // []) | type == "array" and any(type == "object" and .code == 10007)))' <<< "$body" > /dev/null 2>&1; then
    return 1
  fi
  echo "read $1 settings failed (HTTP $code): $(jq -sce 'if length == 1 and (.[0] | type == "object") and (.[0].errors != null) then .[0].errors else error end' <<< "$body" 2> /dev/null || echo 'unparsable response')" >&2
  exit 1
}
need_workers() {
  for w in "$@"; do worker_exists "$w" || { echo "$w does not exist: deploy it first" >&2; exit 1; }; done
}
# need_queue <name>: exactly one queue of that name in the account's listing,
# read whole on one page (a listing that pages refuses rather than guess).
need_queue() {
  local body
  body="$(cf_get "/queues?per_page=100" | must "list queues")"
  jq -e '(.result_info.total_count | type) == "number" and .result_info.total_count <= 100
    and (.result_info.total_pages // 1) <= 1 and .result_info.total_count == (.result | length)' \
    <<< "$body" > /dev/null || { echo "more than one page of queues; refusing" >&2; exit 1; }
  local n
  n="$(jq --arg q "$1" '[.result[] | select(.queue_name == $q)] | length' <<< "$body")"
  [ "$n" = 1 ] || { echo "$1 queue does not exist: create it first ($n listed)" >&2; exit 1; }
}
need() { # name: a required, non-empty env var
  [ -n "${!1:-}" ] || { echo "$1 is required for $target" >&2; exit 2; }
}
# secret_names <worker>: the names of its secrets, one per line. Cloudflare
# sometimes answers a success with an empty list for a Worker that has secrets
# (#227), so an EMPTY list is read again, up to PUT_ATTEMPTS times in all,
# PUT_RETRY_SLEEP seconds (default 5) after the first and three times that
# after the second. The first non-empty read is returned; after the last
# attempt the empty list is, so a caller's exact comparison still fails
# closed. A failed read still fails (no retry, as before). Defined before
# PUT_ATTEMPTS is set but only called after.
secret_names() {
  local pause="${PUT_RETRY_SLEEP:-5}" a out
  [[ "$pause" =~ ^[0-9]{1,3}$ ]] || { echo "PUT_RETRY_SLEEP must be 0 to 999 seconds" >&2; return 1; }
  # Upload mode, after the upload: the candidate's secret bindings (the ones it
  # keeps from the live Worker and the ones its secrets file adds).
  if [ -n "$CANDIDATE_ID" ] && [ "$1" = "$CANDIDATE_WORKER" ]; then
    out="$(read_version "$1" "$CANDIDATE_ID" |
      jq -r '[.result.resources.bindings // [] | .[] | select(.type == "secret_text" or .type == "secret_key") | .name] | sort | .[]')" || return 1
    [ -z "$out" ] || printf '%s\n' "$out"
    return 0
  fi
  for ((a = 1; a <= PUT_ATTEMPTS; a++)); do
    out="$(cf_get "/workers/scripts/$1/secrets" | must "list $1 secrets" | jq -r '.result[].name')" || return 1
    if [ -n "$out" ]; then
      printf '%s\n' "$out"
      return 0
    fi
    if [ "$a" -lt "$PUT_ATTEMPTS" ]; then
      sleep "$pause"
      pause=$((pause * 3))
    fi
  done
}
# secret_absent <worker> <name>: a generate-if-missing path asks this after the
# list says the secret is missing (#231). The list can be read wrongly empty
# (#227), and generating over a live key rotates it, so the one secret is read
# directly (GET /workers/scripts/<w>/secrets/<name>, which answers the name and
# type, never the value). Returns 0 only on HTTP 404 (Cloudflare's 10056, the
# code the delete path also meets); 1 on 200 (it is there: do not generate);
# any other answer or a network error fails the run. The body is never printed.
secret_absent() {
  local out code
  out="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -w '\n%{http_code}' "$ACCT/workers/scripts/$1/secrets/$2")" ||
    { echo "read secret $2 of $1 failed: network error" >&2; exit 1; }
  code="${out##*$'\n'}"
  case "$code" in
    404) return 0 ;;
    200) return 1 ;;
    *) echo "read secret $2 of $1 failed: HTTP $code; not generating it" >&2; exit 1 ;;
  esac
}
# put_secret <worker> <app dir> <name>: the value comes on stdin. A failed put
# is tried PUT_ATTEMPTS (3) times in all, PUT_RETRY_SLEEP seconds (default 5)
# after the first failure and three times that after the second: Cloudflare
# answers an unknown 10013 now and then (run 42647320740, #55). The value is
# held in a shell variable and fed to each attempt by the printf builtin, so it
# is never in argv, the log or a file.
PUT_ATTEMPTS=3
put_secret() {
  if [ -n "$VERIFY_ONLY" ]; then
    cat > /dev/null
    echo "$1: verify only, not setting $3"
    return
  fi
  # Upload mode: no put (a put is a live write: it deploys a version at once).
  # The value joins the file that ships inside the uploaded version. It
  # reaches jq on stdin, and the file on its --slurpfile: never in argv.
  if [ -n "$UPLOAD" ]; then
    [[ "$3" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "$1: not adding a secret with an unexpected name" >&2; return 1; }
    cat | jq -Rs --slurpfile f "$SECRETS_FILE" --arg n "$3" '$f[0] + {($n): .}' > "$SECRETS_FILE.new" || return 1
    command mv "$SECRETS_FILE.new" "$SECRETS_FILE"
    echo "$1: $3 added to the version's secrets"
    return 0
  fi
  local pause="${PUT_RETRY_SLEEP:-5}" v a
  [[ "$pause" =~ ^[0-9]{1,3}$ ]] || { echo "PUT_RETRY_SLEEP must be 0 to 999 seconds" >&2; return 1; }
  # The whole stdin, trailing newlines kept (as the one-shot put read it).
  v="$(cat; printf x)"
  v="${v%x}"
  for ((a = 1; a <= PUT_ATTEMPTS; a++)); do
    # A failure returns 1 (an `if` caller turns set -e off).
    # Multi-line values (such as APPLE_PRIVATE_KEY PKCS#8 PEM): `wrangler secret
    # put` trims trailing whitespace on stdin, so use `wrangler secret bulk`
    # with a single-line JSON object on stdin to preserve every byte verbatim.
    if [[ "${v%$'\n'}" == *$'\n'* ]] || [ "$3" = APPLE_PRIVATE_KEY ]; then
      if printf '%s' "$v" | jq -Rsc --arg n "$3" '{($n): .}' | (cd "$root/apps/$2" && env -u QUONFIG_SDK_KEY pnpm exec wrangler secret bulk --env "$env" > /dev/null); then
        v=""
        echo "$1: $3 set"
        return 0
      fi
    elif printf '%s' "$v" | (cd "$root/apps/$2" && env -u QUONFIG_SDK_KEY pnpm exec wrangler secret put "$3" --env "$env" > /dev/null); then
      v=""
      echo "$1: $3 set"
      return 0
    fi
    if [ "$a" -lt "$PUT_ATTEMPTS" ]; then
      echo "$1: putting $3 failed (attempt $a of $PUT_ATTEMPTS); trying again" >&2
      sleep "$pause"
      pause=$((pause * 3))
    fi
  done
  v=""
  echo "$1: putting $3 failed" >&2
  return 1
}
# delete_secret <worker> <app dir> <name>: removes a secret via the Cloudflare
# API with retries (matching put_secret and inventory's retired-key delete).
# No-op in VERIFY_ONLY or UPLOAD mode (a delete is a live write).
delete_secret() {
  if [ -n "$VERIFY_ONLY" ]; then
    echo "$1: verify only, not deleting $3"
    return
  fi
  if [ -n "$UPLOAD" ]; then
    echo "$1: upload mode, not deleting $3"
    return
  fi
  local pause="${PUT_RETRY_SLEEP:-5}" a
  [[ "$pause" =~ ^[0-9]{1,3}$ ]] || { echo "PUT_RETRY_SLEEP must be 0 to 999 seconds" >&2; return 1; }
  for ((a = 1; a <= PUT_ATTEMPTS; a++)); do
    if (cf_send DELETE "/workers/scripts/$1/secrets/$3" "" | must "delete $1 $3" > /dev/null); then
      echo "$1: $3 deleted"
      return 0
    fi
    if [ "$a" -lt "$PUT_ATTEMPTS" ]; then
      echo "$1: deleting $3 failed (attempt $a of $PUT_ATTEMPTS); trying again" >&2
      sleep "$pause"
      pause=$((pause * 3))
    fi
  done
  echo "$1: deleting $3 failed" >&2
  return 1
}
# A secret put deploys a new, untagged Worker version, and the release tag
# (#1040) must be on the version that serves. A Worker that takes secrets
# deploys again once they are set (deploys keep secrets).
# deploy <app>: through the wrapper, unless VERIFY_ONLY.
deploy() {
  if [ -n "$VERIFY_ONLY" ]; then echo "$target: verify only, not deploying"; return; fi
  if [ -n "$UPLOAD" ]; then upload_candidate "$1"; return; fi
  local rc=0
  env -u QUONFIG_SDK_KEY DEPLOY_TAG="${DEPLOY_TAG:-}" bash "$wrapper" "$1" "$env" &
  WRAPPER_PID=$!
  wait "$WRAPPER_PID" || rc=$?
  WRAPPER_PID=""
  return "$rc"
}
# read_version <worker> <id>: GET versions/<id>, the body when .success is true.
# A version just uploaded can read as not found for a moment (100146), so a
# failed read is repeated up to PUT_ATTEMPTS times in all, PUT_RETRY_SLEEP
# seconds (default 5) after the first and three times that after the second.
read_version() {
  local pause="${PUT_RETRY_SLEEP:-5}" a body
  [[ "$pause" =~ ^[0-9]{1,3}$ ]] || { echo "PUT_RETRY_SLEEP must be 0 to 999 seconds" >&2; return 1; }
  for ((a = 1; a <= PUT_ATTEMPTS; a++)); do
    body="$(cf_get "/workers/scripts/$1/versions/$2")"
    if [ "$(jq -r '.success' <<< "$body" 2> /dev/null)" = true ]; then
      printf '%s' "$body"
      return 0
    fi
    if [ "$a" -lt "$PUT_ATTEMPTS" ]; then
      sleep "$pause"
      pause=$((pause * 3))
    fi
  done
  echo "read $1 version ${2:0:8} failed: $(jq -c '.errors' <<< "$body" 2> /dev/null || echo 'unparsable response')" >&2
  return 1
}
# upload_candidate <app>: upload mode's deploy (the Worker exists: the check
# before the target's arm refused a bootstrap). The wrapper uploads
# a version that serves no traffic (tag DEPLOY_TAG, message "<tag> <nonce>")
# with the secrets file when it holds a name, and writes its id. The version
# is then read back: the tag and the message must be this run's, so a version
# from another run or tag can't pass for the tag's code.
upload_candidate() {
  local w="oa-$P-$1" id ver got msg rc=0
  VF_TMP="$(mktemp)"
  local sf=""
  if jq -e 'length > 0' "$SECRETS_FILE" > /dev/null 2>&1; then sf="$SECRETS_FILE"; fi
  env -u QUONFIG_SDK_KEY WRANGLER_MODE=upload DEPLOY_TAG="$DEPLOY_TAG" RELEASE_NONCE="$RELEASE_NONCE" VERSION_OUT="$VF_TMP" SECRETS_FILE="$sf" \
    bash "$wrapper" "$1" "$env" &
  WRAPPER_PID=$!
  wait "$WRAPPER_PID" || rc=$?
  WRAPPER_PID=""
  if [ "$rc" -ne 0 ]; then
    command rm -f "$VF_TMP"
    VF_TMP=""
    exit 1
  fi
  id="$(cat "$VF_TMP")"
  command rm -f "$VF_TMP"
  VF_TMP=""
  [[ "$id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "$w: the upload left no version id" >&2; exit 1; }
  ver="$(read_version "$w" "$id")" || exit 1
  got="$(jq -r '.result.annotations["workers/tag"] // ""' <<< "$ver")"
  [ "$got" = "$DEPLOY_TAG" ] || { echo "$w: the uploaded version ${id:0:8} is tagged '$got', want $DEPLOY_TAG" >&2; exit 1; }
  msg="$(jq -r '.result.annotations["workers/message"] // ""' <<< "$ver")"
  [ "$msg" = "$DEPLOY_TAG $RELEASE_NONCE" ] || { echo "$w: the uploaded version ${id:0:8} has message '$msg', want '$DEPLOY_TAG $RELEASE_NONCE': not this run's upload" >&2; exit 1; }
  CANDIDATE_ID="$id"
  CANDIDATE_WORKER="$w"
  echo "$w: version ${id:0:8} uploaded, tagged $DEPLOY_TAG, this run's"
}
# settings <worker>: the settings body the read-back's expects and jq checks run
# on. Cloudflare sometimes answers a success with no .result.bindings, or an
# empty list, for a Worker that has bindings (#238, as #227's empty secret
# list), so that result is read again, up to PUT_ATTEMPTS times in all,
# PUT_RETRY_SLEEP seconds (default 5) after the first and three times that
# after the second. The first read with bindings is returned; after the last
# attempt the last read is, so the expects still fail closed. A failed read
# still fails at once.
settings() {
  local pause="${PUT_RETRY_SLEEP:-5}" a body live ver
  [[ "$pause" =~ ^[0-9]{1,3}$ ]] || { echo "PUT_RETRY_SLEEP must be 0 to 999 seconds" >&2; return 1; }
  # Upload mode, after the upload: the candidate version, shaped as the
  # settings body so every expect below runs unchanged against it. The
  # version GET has no observability field (it is a script setting), so that
  # one field is the live Worker's: observability_is checks the version in
  # use, not the candidate's.
  if [ -n "$CANDIDATE_ID" ] && [ "$1" = "$CANDIDATE_WORKER" ]; then
    ver="$(read_version "$1" "$CANDIDATE_ID")" || return 1
    live="$(cf_get "/workers/scripts/$1/settings" | must "read $1 settings")" || return 1
    jq -c --argjson live "$live" '{success: true, result: {bindings: (.result.resources.bindings // []), observability: $live.result.observability}}' <<< "$ver"
    return 0
  fi
  for ((a = 1; a <= PUT_ATTEMPTS; a++)); do
    body="$(cf_get "/workers/scripts/$1/settings" | must "read $1 settings")" || return 1
    if jq -e '(.result.bindings | type) == "array" and (.result.bindings | length) > 0' <<< "$body" > /dev/null 2>&1; then
      break
    fi
    if [ "$a" -lt "$PUT_ATTEMPTS" ]; then
      sleep "$pause"
      pause=$((pause * 3))
    fi
  done
  printf '%s' "$body"
}
# list_all <path ending in ? or &> <what>: every page's .result as one array; a
# failed page stops the run (never reads as "absent").
list_all() {
  local page body all='[]' pages
  for ((page = 1; page <= 100; page++)); do
    body="$(cf_get "${1}per_page=100&page=$page" | must "$2")" || exit 1
    all="$(jq -c --argjson a "$all" '$a + (.result // [])' <<< "$body")"
    pages="$(jq -r '.result_info.total_pages // 1' <<< "$body")"
    [ "$page" -lt "$pages" ] || { printf '%s' "$all"; return 0; }
  done
  echo "$2: did not end after 100 pages" >&2
  exit 1
}
# cf_raw <path>: a GET whose body is not the API's JSON envelope: the body on
# stdout and "\n<HTTP status>" last.
cf_raw() {
  printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -w '\n%{http_code}' "$ACCT$1"
}
# kv_get <namespace id> <key>: the value on stdout, exit 0; 3 when the key is
# absent; 1 on any other answer.
kv_get() {
  local out code
  out="$(cf_raw "/storage/kv/namespaces/$1/values/$2")" || return 1
  code="${out##*$'\n'}"
  case "$code" in
    200) printf '%s' "${out%$'\n'*}" ;;
    404) return 3 ;;
    *) echo "read $2 from KV $1 failed (HTTP $code)" >&2; return 1 ;;
  esac
}
# write_broker_key_pair <worker> <rkey> <skey> <installId> <origin> [<app dir>] [<public entry out file>]:
# Creates or repairs a matched Ed25519 broker key pair (private secret + public
# KV registry entry). Deletes any stale registry entry first, then puts the
# private secret BEFORE writing the public entry, so an interrupted repair
# always leaves the registry entry absent and retry never skips repair with a
# mismatched pair. When <public entry out file> is given, atomically persists
# ONLY the public registry entry JSON (never pkcs8) right after the KV PUT.
write_broker_key_pair() {
  local w="$1" rkey="$2" skey="$3" rid="$4" rorig="$5" app="${6:-provisioning}" out_file="${7:-}"
  local rc=0 key entry
  kv_get "$BROKER_REGISTRY_ID" "$rkey" > /dev/null || rc=$?
  [ "$rc" -eq 0 ] || [ "$rc" -eq 3 ] || exit 1
  if [ "$rc" -eq 0 ]; then
    cf_send DELETE "/storage/kv/namespaces/$BROKER_REGISTRY_ID/values/$rkey" "" | must "delete stale $rkey" > /dev/null
  fi
  key="$(node --experimental-strip-types --no-warnings "$root/scripts/ops/broker-key.ts")"
  entry="$(jq -c --arg id "$rid" --arg o "$rorig" '{installId: $id, origin: $o, keys: [{kid, x}], domains: []}' <<< "$key")"
  if ! jq -r '.pkcs8' <<< "$key" | put_secret "$w" "$app" "$skey"; then
    key=""
    echo "$w: $skey was not set; $rkey left absent, rerun to make both" >&2
    exit 1
  fi
  key=""
  cf_send PUT "/storage/kv/namespaces/$BROKER_REGISTRY_ID/values/$rkey" "$entry" | must "write $rkey" > /dev/null
  if [ -n "$out_file" ]; then
    printf '%s\n' "$entry" > "${out_file}.tmp"
    mv "${out_file}.tmp" "$out_file"
  fi
  echo "$w: registry entry $rkey written"
}
# bundle_get <worker>: the deployed script content on stdout; exit 1 on any
# answer but a 200 with a body that is not JSON (an error envelope is JSON;
# a bundle never is).
bundle_get() {
  local out code body
  out="$(cf_raw "/workers/scripts/$1/content/v2")" || { echo "read $1 content failed" >&2; return 1; }
  code="${out##*$'\n'}"
  body="${out%$'\n'*}"
  [ "$code" = 200 ] || { echo "read $1 content failed (HTTP $code)" >&2; return 1; }
  [ -n "$body" ] || { echo "read $1 content failed: empty" >&2; return 1; }
  if jq -e . > /dev/null 2>&1 <<< "$body"; then echo "read $1 content failed: a JSON answer, not a bundle" >&2; return 1; fi
  printf '%s' "$body"
}
# committed <app> <vars|ratelimits>: the tag's committed values for this env
# (scripts/ops/wrangler-env.ts), placeholders filled from the environment.
committed() { node --experimental-strip-types --no-warnings "$root/scripts/ops/wrangler-env.ts" "$root/apps/$1/wrangler.jsonc" "$env" "$2"; }
# Derive the exact read-back from the release tag. Losing a binding by
# accident must never authorize a deployment without dedicated routing.
dispatcher_pre() {
  DISPATCH_BINDING=""
  local declared prov_settings live_shared_only
  declared="$(committed "$1" dispatcher)" || exit 1
  case "$declared" in
    true) DISPATCH_BINDING=DISPATCHER ;;
    false)
      [ -n "$SHARED" ] && [ "$(committed provisioning shared-only)" = true ] ||
        { echo "$1 without DISPATCHER requires shared runtime and SHARED_ONLY=1" >&2; exit 1; }
      # deploy-env.sh promotes provisioner before provisioning (and rolls back
      # provisioning before provisioner). Require live oa-$P-provisioning to
      # already serve SHARED_ONLY=1 before any Worker drops DISPATCHER so
      # dedicated admissions can never race a missing dispatch namespace.
      worker_exists "oa-$P-provisioning" ||
        { echo "$1 without DISPATCHER requires live oa-$P-provisioning with SHARED_ONLY=1" >&2; exit 1; }
      prov_settings="$(settings "oa-$P-provisioning")" || exit 1
      jq -se 'length == 1 and (.[0].result.bindings | type == "array") and ([.[0].result.bindings[] | select(.name == "SHARED_ONLY")] | length == 1 and (.[0].type == "plain_text" and .[0].text == "1"))' <<< "$prov_settings" > /dev/null 2>&1 ||
        {
          live_shared_only="$(jq -c '[.result.bindings[] | select(.name == "SHARED_ONLY") | {type, text}]' <<< "$prov_settings" 2> /dev/null || echo 'unreadable')"
          echo "$1 without DISPATCHER requires live oa-$P-provisioning with SHARED_ONLY=1 (got $live_shared_only)" >&2
          exit 1
        }
      ;;
    *) echo "can't read $1 DISPATCHER declaration" >&2; exit 1 ;;
  esac
}
dispatcher_bound() {
  # Reject renamed namespaces and unrelated bindings using the reserved name.
  expect "$1" '[.result.bindings[] | select(.type == "dispatch_namespace" or .name == "DISPATCHER") | [.type, .name, .namespace] | join(" ")] | join(",")' \
    "${DISPATCH_BINDING:+dispatch_namespace DISPATCHER oa-$env}" "DISPATCHER"
}
# redact_vars <json object>: replaces values of known secret-shaped var names
# with "<redacted>" so a misconfigured plain_text binding never prints a secret
# to stderr on drift.
redact_vars() {
  jq -S -c 'with_entries(if (.key | test("(^|_)(SECRET|TOKEN|KEY|SITEKEY|PASSWORD|IDENTITIES)$|^FLEET_SMOKE_SHARE_TO$"; "i")) then .value = "<redacted>" else . end)' <<< "$1"
}
# vars_are <settings json> <app>: the deployed plain-text vars equal the
# committed ones exactly (names and values).
vars_are() {
  local want got
  want="$(ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" committed "$2" vars | jq -S -c .)" || want=""
  [ -n "$want" ] || { echo "can't read $2's committed vars" >&2; exit 1; }
  got="$(jq -S -c '[.result.bindings[] | select(.type == "plain_text") | {(.name): .text}] | add // {}' <<< "$1")"
  if [ "$got" != "$want" ]; then
    echo "$2 vars: got $(redact_vars "$got"), want $(redact_vars "$want")" >&2
    exit 1
  fi
}
# The signups gate (design v7 7), on every Worker that reads it (provisioner,
# provisioning, scheduler): false; staging also test-users. true opens
# self-serve, which waits until after M1: it needs ALLOW_SIGNUPS=1 (a change
# the Manager approves), whatever the tag commits or the env asks for.
# signups_ok <value> <what>: refuses (exit 1) any other value.
signups_ok() {
  case "$1" in
    false) return 0 ;;
    test-users) [ "$env" = staging ] || { echo "$2: SIGNUPS_ENABLED=test-users is staging only; refusing" >&2; exit 1; } ;;
    invite) [ "${ALLOW_SIGNUPS:-}" = 1 ] || [ "${ALLOW_INVITE:-}" = 1 ] || { echo "$2: SIGNUPS_ENABLED=invite admits the allow list and needs ALLOW_SIGNUPS=1 or ALLOW_INVITE=1; refusing" >&2; exit 1; } ;;
    true) [ "${ALLOW_SIGNUPS:-}" = 1 ] || { echo "$2: SIGNUPS_ENABLED=true opens self-serve signups and needs ALLOW_SIGNUPS=1; refusing" >&2; exit 1; } ;;
    *) echo "$2: SIGNUPS_ENABLED is '$1', want false or invite (staging also test-users, true); refusing" >&2; exit 1 ;;
  esac
}
# signups_committed <app>: before deploying, the tag's committed value for
# this env (a literal, or the placeholder as SIGNUPS_ENABLED fills it).
signups_committed() {
  local v
  v="$(node --experimental-strip-types --no-warnings "$root/scripts/ops/wrangler-env.ts" "$root/apps/$1/wrangler.jsonc" "$env" signups)" ||
    { echo "can't read $1's committed SIGNUPS_ENABLED" >&2; exit 1; }
  signups_ok "$(jq -r '. // ""' <<< "$v")" "the tag's $env $1 config"
}
# signups_deployed <settings json> <worker>: after deploying (or verify only),
# the live value; exactly one binding.
signups_deployed() {
  signups_ok "$(jq -r '[.result.bindings[] | select(.name == "SIGNUPS_ENABLED") | .text // ""] | join(",")' <<< "$1")" "deployed $2"
}
# optout_declared <app>: 0 when the tag's committed config for this env turns
# the hosted opt-out list on (OPTOUT_LIST "1", open-artifacts#2652). Only then
# are the opt-out keys generated and read back; a tag without the var, or with
# "0", wants none of them.
optout_declared() {
  local v
  v="$(ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" committed "$1" vars)" ||
    { echo "can't read $1's committed vars" >&2; exit 1; }
  [ "$(jq -r '.OPTOUT_LIST // ""' <<< "$v")" = 1 ]
}
# member_declared <app>: 0 when the tag's committed config for this env turns
# the member index on (MEMBER_INDEX "1", cloud #849 Slice 3). Only then is
# MEMBER_STORE_KEY generated and read back on provisioning; a tag without the
# var, or with "0", wants none.
member_declared() {
  local v
  v="$(ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" committed "$1" vars)" ||
    { echo "can't read $1's committed vars" >&2; exit 1; }
  [ "$(jq -r '.MEMBER_INDEX // ""' <<< "$v")" = 1 ]
}
# service_bound <settings json> <binding> <service> [entrypoint]: verifies that
# <binding> is a single service binding targeting <service> with the exact
# <entrypoint> ("" for the default entrypoint) and absent or default
# "production" environment.
service_bound() {
  local ok got
  ok="$(jq -r --arg name "$2" --arg svc "$3" --arg ep "${4:-}" '
    [.result.bindings[] | select(.name == $name)]
    | length == 1
      and .[0].type == "service"
      and .[0].service == $svc
      and ((.[0].entrypoint == null) or (.[0].entrypoint | type == "string"))
      and ((.[0].entrypoint // "") == $ep)
      and (.[0].environment == null or .[0].environment == "production")
  ' <<< "$1")"
  if [ "$ok" != true ]; then
    got="$(jq -c --arg name "$2" '[.result.bindings[] | select(.name == $name)]' <<< "$1")"
    echo "wrong $env $2 binding: got $got, want service $3${4:+ $4} (environment absent or production)" >&2
    exit 1
  fi
}
# A private service must retain its exact named entrypoint on read-back.
shared_service() {
  [ -n "$SHARED" ] || return 0
  service_bound "$1" "$2" "oa-$P-$3" "$4"
}
# redline_bound <settings json> <app>: the live bindings to the red-line
# fixtures' isolated Worker are exactly the tag's (none on prod). Leaves their
# names in REDLINE_NAMES for names_are. Only staging readback accepts the
# default "production" environment on the exact committed service targets.
redline_bound() {
  local want
  want="$(committed "$2" redline)" || { echo "can't read $2's committed REDLINE_ bindings" >&2; exit 1; }
  if [ "$env" = prod ]; then
    expect "$1" '[.result.bindings[] | select(.name | startswith("REDLINE_")) | "\(.name) \(.type)"] | sort | join(",")' \
      "" "$2 REDLINE_ bindings"
  else
    expect "$1" '[.result.bindings[] | select(.type != "plain_text" and (.name | startswith("REDLINE_"))) | if .type == "service" and (.environment == null or .environment == "production") then "\(.name) \(.service) \(.entrypoint)" else "\(.name) \(.type)" end] | sort | join(",")' \
      "$(jq -r 'join(",")' <<< "$want")" "$2 REDLINE_ bindings"
  fi
  REDLINE_NAMES="$(jq -r 'map(split(" ")[0]) | join(",")' <<< "$want")"
}

# names_are <settings json> <want>: the non-var, non-secret binding names, sorted, comma-joined.
names_are() {
  local got
  got="$(jq -r '[.result.bindings[] | select(.type != "plain_text" and .type != "secret_text") | .name] | sort | join(",")' <<< "$1")"
  [ "$got" = "$2" ] || { echo "bindings: got '$got', want '$2'" >&2; exit 1; }
}
no_secret_bindings() {
  local got
  got="$(jq -r '[.result.bindings[] | select(.type == "secret_text") | .name] | join(",")' <<< "$1")"
  [ -z "$got" ] || { echo "$2 has secret bindings ($got); want none" >&2; exit 1; }
}
# expect <settings json> <jq filter> <want> <what>
expect() {
  local got
  got="$(jq -r "$2" <<< "$1")"
  [ "$got" = "$3" ] || { echo "$4: got '$got', want '$3'" >&2; exit 1; }
}
# expect_private: expect, for the owner's address (#1084). A verify_only run can
# hold the old one, which isn't masked: it names the field, never a value.
expect_private() {
  local got
  got="$(jq -r "$2" <<< "$1")"
  [ "$got" = "$3" ] || { echo "$4: not the expected value" >&2; exit 1; }
}

# The BILLING service binding (#1568) is required only when
# the tag being deployed declares it: main's scripts run against the tag's
# Workers, so a staging run of an older tag (whose wrangler has none) must not
# fail for lack of it, and a tag that declares it must not deploy without it.
# billing_pre <app> <entrypoint>, before deploying: reads the tag's committed
# env block (wrangler-env.ts billing). A declared binding must be exactly
# oa-<p>-billing (staging or prod) with this app's
# entrypoint ("" for the default one, BillingProvisionerRpc for the
# provisioner), and the Worker must exist (a binding needs its service
# deployed first); sets BILLING_DECLARED=1. Not declared: BILLING_DECLARED="" and
# nothing is required.
BILLING_DECLARED=""
billing_pre() {
  local c service entry
  BILLING_DECLARED=""
  c="$(node --experimental-strip-types --no-warnings "$root/scripts/ops/wrangler-env.ts" "$root/apps/$1/wrangler.jsonc" "$env" billing)" ||
    { echo "can't read $1's committed BILLING binding" >&2; exit 1; }
  [ "$c" != null ] || return 0
  service="$(jq -r '.service' <<< "$c")"
  entry="$(jq -r '.entrypoint // ""' <<< "$c")"
  [ "$service" = "oa-$P-billing" ] || { echo "the tag's $1 BILLING binding is '$service', want oa-$P-billing; refusing" >&2; exit 1; }
  [ "$entry" = "$2" ] || { echo "the tag's $1 BILLING binding has entrypoint '$entry', want '$2'; refusing" >&2; exit 1; }
  need_workers "oa-$P-billing"
  # Prod only, before anything is bound or deployed: every active install's
  # rendered vars must carry a TIER, or the billing gate would read it as Solo
  # (fail closed; scripts/ops/billing-tier-check.ts prints only a count; the list is read with oa-admin-prod). A verify
  # only run binds nothing.
  if [ "$env" = prod ] && [ -z "$VERIFY_ONLY" ]; then
    need PLATFORM_DB_ID
    PLATFORM_DB_ID="$PLATFORM_DB_ID" node --experimental-strip-types --no-warnings "$root/scripts/ops/billing-tier-check.ts" prod ||
      { echo "refusing to bind BILLING on prod to $1; read the list with oa-admin-prod" >&2; exit 1; }
  fi
  BILLING_DECLARED=1
}
# billing_bound <settings json> <app> <entrypoint>, after deploying (or verify
# only): when the tag declared it, the live binding is a service oa-<p>-billing
# with the entrypoint; otherwise (an older tag) there is none.
billing_bound() {
  local want=""
  [ -z "$BILLING_DECLARED" ] || want="service oa-$P-billing $3"
  expect "$1" '[.result.bindings[] | select(.name == "BILLING") | "\(.type) \(.service) \(.entrypoint // "")"] | join(",")' \
    "$want" "$2 BILLING binding"
}

# The approval email (#2096: WELCOME_FROM, the send_email WELCOME_EMAIL binding)
# is required only when the tag being deployed declares it: main's scripts run
# against the tag's Workers, so an older tag (whose wrangler has neither) must
# not fail for lack of it. Either one in the tag's config counts as declared,
# so a half-declared config is never loosened.
# welcome_declared <app>: in the main shell (no subshell to swallow the exit),
# sets WELCOME_DECLARED=1 when the tag's apps/<app>/wrangler.jsonc names
# WELCOME_FROM or WELCOME_EMAIL, else "". Unreadable: exit 1.
WELCOME_DECLARED=""
welcome_declared() {
  local rc=0
  WELCOME_DECLARED=""
  grep -q -E 'WELCOME_FROM|WELCOME_EMAIL' "$root/apps/$1/wrangler.jsonc" || rc=$?
  [ "$rc" -le 1 ] || { echo "can't read $1's committed wrangler.jsonc" >&2; exit 1; }
  [ "$rc" -ne 0 ] || WELCOME_DECLARED=1
}
# jobwait_declared <app> (cloud #264): in the main shell, sets
# JOBWAIT_DECLARED=1 when the tag's apps/<app>/wrangler.jsonc names the
# JOB_WAIT Durable Object binding (R15's held read), else "" (an older tag,
# which must have none live). Unreadable: exit 1.
JOBWAIT_DECLARED=""
jobwait_declared() {
  local declared rc=0
  JOBWAIT_DECLARED=""
  grep -q '"JOB_WAIT"' "$root/apps/$1/wrangler.jsonc" || rc=$?
  [ "$rc" -ne 1 ] || return 0  # older tag, predating the job-wait section
  [ "$rc" -eq 0 ] || exit 1
  declared="$(committed "$1" job-wait)" || exit 1
  if [ "$declared" = true ]; then JOBWAIT_DECLARED=1; fi
}
# jobwait_bound <settings json>, after jobwait_declared: when declared, the
# live binding is the JobWait Durable Object namespace; otherwise none. The
# read-back's script field is not documented, so only the type and class are
# checked.
jobwait_bound() {
  local want=""
  [ -z "$JOBWAIT_DECLARED" ] || want="durable_object_namespace JobWait"
  expect "$1" '[.result.bindings[] | select(.name == "JOB_WAIT") | "\(.type) \(.class_name)"] | join(",")' \
    "$want" "JOB_WAIT"
}
# welcome_bound <settings json>, after welcome_declared: when declared, the live binding is send_email; otherwise none.
welcome_bound() {
  local want=""
  [ -z "$WELCOME_DECLARED" ] || want=send_email
  expect "$1" '[.result.bindings[] | select(.name == "WELCOME_EMAIL") | .type] | join(",")' "$want" "WELCOME_EMAIL"
}

# Workers Logs (#164) is checked strictly only when the tag being deployed
# turns observability on; an older tag (observability off or unstated) must
# read back off, and nothing is loosened for a tag that declares it.
# observability_is <settings json> <app>
observability_is() {
  local c
  # Upload mode reads the candidate version, which has no observability field
  # (it is a script setting): the only value to read is the live Worker's,
  # which is still the old release's, so on the first release that turns Workers
  # Logs on it would fail a good upload. It is checked after the promote
  # (DEPLOY_MODE=post-promote), against the live settings.
  [ "$DEPLOY_MODE" != upload ] || return 0
  c="$(node --experimental-strip-types --no-warnings "$root/scripts/ops/wrangler-env.ts" "$root/apps/$2/wrangler.jsonc" "$env" observability)" ||
    { echo "can't read $2's committed observability" >&2; exit 1; }
  if [ "$c" = true ]; then
    expect "$1" '.result.observability.enabled // false' true "observability"
    # An explicit false is required (a missing field is "null" and fails;
    # Cloudflare defaults it to on).
    expect "$1" '.result.observability.logs.invocation_logs | tostring' false "observability invocation_logs"
  else
    expect "$1" '.result.observability.enabled // false' false "observability"
  fi
}

# broker_pin: provision's BROKER_GOOGLE_CLIENT_ID[$env] from $BROKER_PIN_FILE
# (main's wfp.ts), or "null". Exit 1 when the pin can't be read.
# shellcheck disable=SC2016 # the JS template literal is single-quoted on purpose
broker_pin() {
  node -e '
    const src = require("node:fs").readFileSync(process.argv[1], "utf8");
    const m = /export const BROKER_GOOGLE_CLIENT_ID\b[^=]*=\s*Object\.freeze\(\{([^}]*)\}\)/.exec(src);
    const v = m && new RegExp(`(?:^|[\\s,])${process.argv[2]}:\\s*("[^"\\n]*"|null)\\s*,?`).exec(m[1]);
    if (!v) process.exit(1);
    console.log(v[1] === "null" ? "null" : JSON.parse(v[1]));
  ' "$BROKER_PIN_FILE" "$env"
}

# Upload mode: a Worker that is not there yet is a bootstrap, not a release.
# Refused before anything is checked or created.
if [ -n "$UPLOAD" ]; then
  case "$target" in
    platform-db | provision-token) ;;
    *) worker_exists "oa-$P-$target" || { echo "oa-$P-$target does not exist; a first deploy is a bootstrap, not a release" >&2; exit 1; } ;;
  esac
fi

# post-promote: what needs the live Worker, after its promote.
if [ "$DEPLOY_MODE" = post-promote ]; then
  case "$target" in
    inventory)
      # W8 retired INVENTORY_KEY (OIDC replaced it), but a deploy keeps a Worker's
      # secrets: staging deletes it, once. Prod's is the user's to delete (#968).
      if [ "$env" = staging ]; then
        names="$(secret_names oa-$P-inventory)" || exit 1
        if grep -qx INVENTORY_KEY <<< "$names"; then
          cf_send DELETE "/workers/scripts/oa-$P-inventory/secrets/INVENTORY_KEY" "" |
            must "delete oa-$P-inventory INVENTORY_KEY" > /dev/null || exit 1
          echo "oa-$P-inventory: retired INVENTORY_KEY deleted"
        fi
      fi
      ;;
    provisioning)
      # Deferred admin/signup broker key creation/repair flagged by
      # DEPLOY_MODE=upload: both the public registry entry AND the private
      # secret are committed together here (never baked into the upload
      # candidate), so if attempt 1 fails after provisioning goes live and
      # before post-promote runs, attempt 2 still sees the missing key/entry
      # and repairs both to a matched pair.
      W="oa-$P-provisioning"
      broker_key_put=""
      if [ -n "${VERSIONS_DIR:-}" ]; then
        for pair in "admin install:i000000admin ADMIN_BROKER_KEY i000000admin https://admin.$ZONE" "signup install:i00000signup SIGNUP_BROKER_KEY i00000signup https://signup.$ZONE"; do
          read -r kind rkey skey rid rorig <<< "$pair"
          pending="$VERSIONS_DIR/provisioning.broker-key.$kind.pending"
          if [ -f "$pending" ]; then
            need BROKER_REGISTRY_ID
            write_broker_key_pair "$W" "$rkey" "$skey" "$rid" "$rorig"
            broker_key_put=1
            rc=0
            entry="$(kv_get "$BROKER_REGISTRY_ID" "$rkey")" || rc=$?
            [ "$rc" -eq 0 ] || { [ "$rc" -eq 3 ] && echo "$rkey is not in oa-$P-broker-registry" >&2; exit 1; }
            ok="$(jq -r --arg id "$rid" --arg o "$rorig" '.installId == $id and .origin == $o and .domains == [] and (.keys | length) >= 1
              and all(.keys[]; (.kid | type) == "string" and (.x | type) == "string") and (.disabled // false) == false' <<< "$entry" 2> /dev/null)" || ok=""
            [ "$ok" = true ] || { echo "$rkey in oa-$P-broker-registry is not the $kind entry" >&2; exit 1; }
            command rm -f "$pending"
          fi
        done
      fi
      S="$(cf_get "/workers/scripts/$W/settings" | must "read $W settings")" || exit 1
      # A secret put deploys an untagged Worker version; re-deploy through the
      # allowlisted wrapper so the serving version carries DEPLOY_TAG (#1040).
      if [ -n "$broker_key_put" ]; then
        OAUTH_KV_ID="$(jq -r '.result.bindings[] | select(.name == "OAUTH_KV") | .namespace_id' <<< "$S" | head -n 1)"
        if [ -z "$OAUTH_KV_ID" ]; then
          ns="oa-$P-provisioning-oauth"
          kvs="$(list_all "/storage/kv/namespaces?" "list KV namespaces")"
          OAUTH_KV_ID="$(jq -r --arg t "$ns" '[.[] | select(.title == $t) | .id] | join(" ")' <<< "$kvs")"
        fi
        PLATFORM_DB_ID="${PLATFORM_DB_ID:-}" PROVISIONING_OAUTH_KV_ID="$OAUTH_KV_ID" GITHUB_REPOSITORY_ID="${GITHUB_REPOSITORY_ID:-}" \
          SIGNUP_DAILY_CAP="${SIGNUP_DAILY_CAP:-}" SIGNUPS_ENABLED="${SIGNUPS_ENABLED:-}" WELCOME_FROM="${WELCOME_FROM:-}" \
          CUSTOM_DOMAINS_DEPLOY="${CUSTOM_DOMAINS_DEPLOY:-}" deploy provisioning
        S="$(cf_get "/workers/scripts/$W/settings" | must "read $W settings")" || exit 1
      fi
      # The sign-in stub never reaches a deployed bundle (12.1).
      bundle="$(bundle_get "$W")" || exit 1
      if grep -q 'test-signin' <<< "$bundle"; then echo "$W's bundle contains test-signin" >&2; exit 1; fi
      observability_is "$S" provisioning
      ;;
    provisioner)
      W="oa-$P-provisioner"
      if [ -n "${VERSIONS_DIR:-}" ]; then
        pending="$VERSIONS_DIR/provisioner.quonfig-delete.pending"
        if [ -f "$pending" ]; then
          if ! secret_absent "$W" QUONFIG_SDK_KEY; then
            delete_secret "$W" provisioner QUONFIG_SDK_KEY || exit 1
          fi
          secret_absent "$W" QUONFIG_SDK_KEY || { echo "$W: QUONFIG_SDK_KEY still present after delete" >&2; exit 1; }
          # Deleting a secret creates an untagged Worker version; re-deploy
          # through the allowlisted wrapper so the serving version carries
          # DEPLOY_TAG (#1040).
          PLATFORM_DB_ID="${PLATFORM_DB_ID:-}" SECRETS_STORE_ID="${SECRETS_STORE_ID:-}" SIGNUP_DAILY_CAP="${SIGNUP_DAILY_CAP:-}" \
            SIGNUPS_ENABLED="${SIGNUPS_ENABLED:-}" WELCOME_FROM="${WELCOME_FROM:-}" \
            CUSTOM_DOMAINS_DEPLOY="${CUSTOM_DOMAINS_DEPLOY:-}" deploy provisioner
          command rm -f "$pending"
        fi
      fi
      # Workers Logs: the committed setting must be the live one (upload can't read it).
      S="$(cf_get "/workers/scripts/$W/settings" | must "read $W settings")" || exit 1
      observability_is "$S" provisioner
      ;;
    dispatch)
      # Workers Logs: the committed setting must be the live one (upload can't read it).
      S="$(cf_get "/workers/scripts/oa-$P-$target/settings" | must "read oa-$P-$target settings")" || exit 1
      observability_is "$S" "$target"
      ;;
    mcp-gateway)
      W="oa-$P-mcp-gateway"
      need VERSIONS_DIR
      [ -d "$VERSIONS_DIR" ] || { echo "VERSIONS_DIR '$VERSIONS_DIR' is not a directory" >&2; exit 2; }
      pending="$VERSIONS_DIR/mcp-gateway.broker-key.gateway.pending"
      redeploy_pending="$VERSIONS_DIR/mcp-gateway.broker-key.gateway.redeploy"
      if [ ! -f "$redeploy_pending" ] && [ -f "$pending" ]; then
        need BROKER_REGISTRY_ID
        need HOSTS_KV_ID
        need GATEWAY_DB_ID
        need PLATFORM_DB_ID
        need WELCOME_FROM
        write_broker_key_pair "$W" "install:i0000gateway" GATEWAY_BROKER_KEY i0000gateway "https://mcp.$ZONE" mcp-gateway "$redeploy_pending"
        command rm -f "$pending"
      fi
      if [ -f "$redeploy_pending" ]; then
        need BROKER_REGISTRY_ID
        need HOSTS_KV_ID
        need GATEWAY_DB_ID
        need PLATFORM_DB_ID
        need WELCOME_FROM
        want_entry="$(cat "$redeploy_pending")"
        want_kid="$(jq -r 'if (.installId == "i0000gateway" and (.keys | length) == 1 and (.keys[0].kid | type) == "string" and (.keys[0].kid | length) > 0) then .keys[0].kid else "" end' <<< "$want_entry" 2> /dev/null)" || want_kid=""
        want_x="$(jq -r 'if (.installId == "i0000gateway" and (.keys | length) == 1 and (.keys[0].x | type) == "string" and (.keys[0].x | length) > 0) then .keys[0].x else "" end' <<< "$want_entry" 2> /dev/null)" || want_x=""
        [ -n "$want_kid" ] && [ -n "$want_x" ] || { echo "malformed redeploy marker $redeploy_pending" >&2; exit 1; }
        rc=0
        entry="$(kv_get "$BROKER_REGISTRY_ID" "install:i0000gateway")" || rc=$?
        [ "$rc" -eq 0 ] || { [ "$rc" -eq 3 ] && echo "install:i0000gateway is not in oa-$P-broker-registry" >&2; exit 1; }
        ok="$(jq -r --arg o "https://mcp.$ZONE" --arg kid "$want_kid" --arg x "$want_x" \
          '.installId == "i0000gateway" and .origin == $o and .domains == [] and (.keys | length) == 1
            and .keys[0].kid == $kid and .keys[0].x == $x and (.disabled // false) == false' <<< "$entry" 2> /dev/null)" || ok=""
        [ "$ok" = true ] || { echo "install:i0000gateway in oa-$P-broker-registry does not match expected gateway key" >&2; exit 1; }
        GATEWAY_DB_ID="$GATEWAY_DB_ID" PLATFORM_DB_ID="$PLATFORM_DB_ID" HOSTS_KV_ID="$HOSTS_KV_ID" WELCOME_FROM="$WELCOME_FROM" deploy mcp-gateway
        S="$(cf_get "/workers/scripts/$W/settings" | must "read $W settings")" || exit 1
        expect "$S" '.result.bindings[] | select(.name == "HOSTS") | .namespace_id' "$HOSTS_KV_ID" "HOSTS"
        service_bound "$S" LOGIN "oa-$P-provisioning" LoginChangeGate
        observability_is "$S" mcp-gateway
        command rm -f "$redeploy_pending" "$pending"
      else
        S="$(cf_get "/workers/scripts/$W/settings" | must "read $W settings")" || exit 1
        observability_is "$S" mcp-gateway
      fi
      ;;
    billing | scheduler)
      want_crons="17 3 * * *"
      [ "$target" = scheduler ] && want_crons="*/2 * * * *,17 3 * * *"
      crons="$(cf_get "/workers/scripts/oa-$P-$target/schedules" | must "read oa-$P-$target schedules" | jq -r '[.result.schedules[].cron] | sort | join(",")')"
      [ "$crons" = "$want_crons" ] || { echo "oa-$P-$target schedules are '$crons'" >&2; exit 1; }
      ;;
    auth-broker | directory-broker) ;;
    *) echo "post-promote: $target is no Worker" >&2; exit 2 ;;
  esac
  echo "$env $target: post-promote checks passed"
  exit 0
fi

case "$target" in
  platform-db)
    # MAIN_MIGRATION_LOCK: main's migration-lock.json; a pin the tag shares with
    # it must match (platform-db.ts refuses an edited, re-pinned migration), and
    # a pin only on main is skipped when newer than the tag's newest.
    need PLATFORM_DB_ID; need MAIN_MIGRATION_LOCK
    node --experimental-strip-types --no-warnings "$root/scripts/ops/platform-db.ts" "$env"
    ;;
  provision-token)
    need SECRETS_STORE_ID
    # Read only: the user pastes the token into Secrets Store (H2b, H4b).
    name="oa-$P-provision-token"
    found="$(list_all "/secrets_store/stores/$SECRETS_STORE_ID/secrets?search=$name&" "list Secrets Store secrets" |
      jq -c --arg n "$name" '[.[] | select(.name == $n)]')"
    case "$(jq length <<< "$found")" in
      1) ;;
      0)
        echo "$name is not in Secrets Store: create the token and paste it there (https://dash.cloudflare.com/?to=/:account/secrets-store), then rerun" >&2
        exit 1 ;;
      *) echo "$name: more than one secret of that name" >&2; exit 1 ;;
    esac
    modified="$(jq -r '.[0].modified // ""' <<< "$found")"
    [ -n "$modified" ] || { echo "$name has no modified time" >&2; exit 1; }
    echo "$name: present in Secrets Store, modified $modified"
    ;;
  provisioner)
    dispatcher_pre provisioner
    need PLATFORM_DB_ID; need SECRETS_STORE_ID; need SIGNUP_DAILY_CAP; need SIGNUPS_ENABLED
    welcome_declared provisioner
    if [ -n "$SHARED" ]; then
      need HOSTS_KV_ID; need BROKER_REGISTRY_ID; need DIRECTORY_REGISTRY_ID
    fi
    [ -z "$WELCOME_DECLARED" ] || need WELCOME_FROM
    signups_committed provisioner
    # BILLING (#1568, when the tag declares it): the provisioner
    # starts an install's Solo trial through billing's BillingProvisionerRpc.
    # Unbound it would silently skip the free month, so a tag that declares the
    # binding must not deploy without it (read back below).
    billing_pre provisioner BillingProvisionerRpc
    # FLEET_WAKE (cloud #264, when the tag declares it): every ManageInstall
    # job's end posts to the scheduler's oa-<p>-fleet-wake, so that queue
    # must exist before this deploy binds it. A tag that produces nothing
    # (from before it) wants nothing; any other producer refuses.
    produces="$(committed provisioner producers | jq -r 'join(",")')" ||
      { echo "can't read the provisioner's committed queue producers" >&2; exit 1; }
    case "$produces" in
      "") WAKE_DECLARED="" ;;
      "FLEET_WAKE oa-$P-fleet-wake") WAKE_DECLARED=1 ;;
      *) echo "the tag's $env provisioner produces to '$produces'; want none or FLEET_WAKE oa-$P-fleet-wake; refusing" >&2; exit 1 ;;
    esac
    # Check first, create only when absent; a failed listing stops the run.
    queues="$(list_all "/queues?" "list queues" | jq -r '.[].queue_name')"
    for q in "oa-$P-signups" "oa-$P-signups-dlq" ${WAKE_DECLARED:+"oa-$P-fleet-wake"}; do
      grep -qx "$q" <<< "$queues" && continue
      [ -z "$VERIFY_ONLY" ] || { echo "queue $q does not exist" >&2; exit 1; }
      cf_send POST /queues "$(jq -nc --arg n "$q" '{queue_name: $n}')" | must "create queue $q" > /dev/null
      echo "queue $q created"
    done
    bucket="oa-$P-releases"
    b="$(cf_get "/r2/buckets/$bucket")"
    if [ "$(jq -r '.success' <<< "$b" 2> /dev/null)" != true ]; then
      [ "$(jq -r '[.errors[]?.code] | index(10006) != null' <<< "$b" 2> /dev/null)" = true ] ||
        { echo "read R2 bucket $bucket failed: $(jq -c '.errors' <<< "$b" 2> /dev/null || echo 'unparsable response')" >&2; exit 1; }
      [ -z "$VERIFY_ONLY" ] || { echo "R2 bucket $bucket does not exist" >&2; exit 1; }
      cf_send POST /r2/buckets "$(jq -nc --arg n "$bucket" '{name: $n}')" | must "create R2 bucket $bucket" > /dev/null
      echo "R2 bucket $bucket created"
    fi
    # The opt-out root key (open-artifacts#2652), when the tag turns the list
    # on: the one platform secret the provisioner derives every hosted
    # install's OPTOUT_HASH_KEY from (HKDF, info oa-optout-v1). Put BEFORE the
    # deploy, so the one deploy carries the tag and the Worker never serves
    # without it. Made only when truly absent (a direct read, the Worker may
    # not exist yet), never overwritten, never printed. Without it the tag
    # wants no secret at all.
    PROVISIONER_SECRET=""
    # The member index (cloud #849) derives its MEMBER_HASH_KEY from the same root.
    # Shared configs also need this root, even where both features are off.
    if [ -n "$SHARED" ] || optout_declared provisioner || member_declared provisioner; then
      PROVISIONER_SECRET="OPTOUT_ROOT_KEY"
      if secret_absent "oa-$P-provisioner" OPTOUT_ROOT_KEY; then
        openssl rand -base64 32 | put_secret "oa-$P-provisioner" provisioner OPTOUT_ROOT_KEY
      fi
    fi
    # QUONFIG_SDK_KEY (open-artifacts#3947) is optional: trim whitespace so
    # whitespace-only is treated identically to unset. When non-empty, put it
    # before the deploy so the version carries it. When empty/unset and
    # QUONFIG_SDK_KEY currently exists on oa-<p>-provisioner, delete it before
    # the deploy so unsetting the GitHub deploy secret cleanly deactivates
    # Quonfig.
    quonfig_key="${QUONFIG_SDK_KEY:-}"
    quonfig_key="${quonfig_key#"${quonfig_key%%[![:space:]]*}"}"
    quonfig_key="${quonfig_key%"${quonfig_key##*[![:space:]]}"}"
    QUONFIG_WANT=""
    QUONFIG_DELETE_STAGED=""
    if [ -n "$quonfig_key" ]; then
      QUONFIG_WANT=1
      printf '%s' "$quonfig_key" | put_secret "oa-$P-provisioner" provisioner QUONFIG_SDK_KEY || exit 1
    elif ! secret_absent "oa-$P-provisioner" QUONFIG_SDK_KEY; then
      if [ -n "$UPLOAD" ]; then
        # Prepare never mutates live state (a secret delete is a live write),
        # and `wrangler versions upload` inherits live secrets onto the
        # candidate. Defer deletion to post-promote via a pending marker.
        : > "$VERSIONS_DIR/provisioner.quonfig-delete.pending"
        QUONFIG_DELETE_STAGED=1
        echo "oa-$P-provisioner: stale QUONFIG_SDK_KEY deletion deferred to post-promote"
      else
        delete_secret "oa-$P-provisioner" provisioner QUONFIG_SDK_KEY || exit 1
      fi
    fi
    quonfig_key=""
    PLATFORM_DB_ID="$PLATFORM_DB_ID" SECRETS_STORE_ID="$SECRETS_STORE_ID" SIGNUP_DAILY_CAP="$SIGNUP_DAILY_CAP" \
      SIGNUPS_ENABLED="$SIGNUPS_ENABLED" WELCOME_FROM="${WELCOME_FROM:-}" \
      CUSTOM_DOMAINS_DEPLOY="${CUSTOM_DOMAINS_DEPLOY:-}" deploy provisioner
    S="$(settings oa-$P-provisioner)"
    expect "$S" '.result.bindings[] | select(.name == "PLATFORM_DB") | .id' "$PLATFORM_DB_ID" "PLATFORM_DB"
    dispatcher_bound "$S"
    expect "$S" '.result.bindings[] | select(.name == "RELEASES") | .bucket_name' "$bucket" "RELEASES"
    welcome_bound "$S"
    expect "$S" '.result.bindings[] | select(.name == "PROVISION_TOKEN") | "\(.type) \(.store_id) \(.secret_name)"' \
      "secrets_store_secret $SECRETS_STORE_ID oa-$P-provision-token" "PROVISION_TOKEN"
    expect "$S" '.result.bindings[] | select(.name == "PROVISION_INSTALL") | "\(.workflow_name) \(.class_name)"' \
      "oa-$P-provision-install ProvisionInstall" "PROVISION_INSTALL"
    expect "$S" '.result.bindings[] | select(.name == "MANAGE_INSTALL") | "\(.workflow_name) \(.class_name)"' \
      "oa-$P-manage-install ManageInstall" "MANAGE_INSTALL"
    billing_bound "$S" provisioner BillingProvisionerRpc
    jobwait_declared provisioner
    jobwait_bound "$S"
    if [ -n "$WAKE_DECLARED" ]; then
      expect "$S" '.result.bindings[] | select(.name == "FLEET_WAKE") | "\(.type) \(.queue_name)"' "queue oa-$P-fleet-wake" "FLEET_WAKE"
    fi
    shared_service "$S" SHARED_CONTROL scheduler SharedControl
    redline_bound "$S" provisioner
    if [ -n "$SHARED" ]; then
      expect "$S" '.result.bindings[] | select(.name == "HOSTS") | .namespace_id' "$HOSTS_KV_ID" "HOSTS"
      expect "$S" '.result.bindings[] | select(.name == "BROKER_REGISTRY") | .namespace_id' "$BROKER_REGISTRY_ID" "BROKER_REGISTRY"
      expect "$S" '.result.bindings[] | select(.name == "DIRECTORY_REGISTRY") | .namespace_id' "$DIRECTORY_REGISTRY_ID" "DIRECTORY_REGISTRY"
    fi
    names_are "$S" "${BILLING_DECLARED:+BILLING,}${SHARED:+BROKER_REGISTRY,DIRECTORY_REGISTRY,}${DISPATCH_BINDING:+DISPATCHER,}${WAKE_DECLARED:+FLEET_WAKE,}${SHARED:+HOSTS,}${JOBWAIT_DECLARED:+JOB_WAIT,}MANAGE_INSTALL,PLATFORM_DB,PROVISION_INSTALL,PROVISION_TOKEN,${REDLINE_NAMES:+$REDLINE_NAMES,}RELEASES${SHARED:+,SHARED_CONTROL}${WELCOME_DECLARED:+,WELCOME_EMAIL}"
    signups_deployed "$S" oa-$P-provisioner
    vars_are "$S" provisioner
    # The settings API's key for query-string redaction is not recorded, so it is not read.
    observability_is "$S" provisioner
    want_secrets=()
    [ -z "$PROVISIONER_SECRET" ] || want_secrets+=("$PROVISIONER_SECRET")
    [ -z "$QUONFIG_WANT" ] || want_secrets+=("QUONFIG_SDK_KEY")
    want_csv=""
    want_sp=""
    if [ "${#want_secrets[@]}" -gt 0 ]; then
      want_csv="$(IFS=,; printf '%s' "${want_secrets[*]}")"
      want_sp="${want_secrets[*]} "
    fi
    # POSTHOG_KEY (open-artifacts#2479) is set by hand: present or absent is
    # clean. QUONFIG_SDK_KEY (open-artifacts#3947) must be present iff the
    # trimmed input was non-empty, except in upload mode when a stale live key
    # is deferred to post-promote (the uploaded version inherits live secrets).
    got="$(jq -r --arg staged "$QUONFIG_DELETE_STAGED" '[.result.bindings[] | select(.type == "secret_text" and .name != "POSTHOG_KEY" and ($staged == "" or .name != "QUONFIG_SDK_KEY")) | .name] | sort | join(",")' <<< "$S")"
    [ "$got" = "$want_csv" ] || { echo "oa-$P-provisioner has secret bindings ($got); want '${want_csv:-none}'" >&2; exit 1; }
    raw="$(secret_names oa-$P-provisioner)"
    [ -z "$QUONFIG_DELETE_STAGED" ] || raw="$(grep -vx QUONFIG_SDK_KEY <<< "$raw" || true)"
    names="$(grep -vxe POSTHOG_KEY -e '' <<< "$raw" | LC_ALL=C sort | tr '\n' ' ' || true)"
    [ "$names" = "$want_sp" ] || { echo "oa-$P-provisioner has secrets '$names'; want '${want_csv:-none}'" >&2; exit 1; }
    ;;
  provisioning)
    need PLATFORM_DB_ID; need BROKER_REGISTRY_ID; need DIRECTORY_REGISTRY_ID; need GITHUB_REPOSITORY_ID; need SIGNUP_DAILY_CAP; need SIGNUPS_ENABLED
    welcome_declared provisioning
    [ -z "$WELCOME_DECLARED" ] || need WELCOME_FROM
    # ADMIN_IDENTITIES (#1007): the `email:sub` list is the Environment's
    # secret, never committed. Fail closed: no list, no deploy; each entry is
    # checked here and the value is never printed.
    need ADMIN_IDENTITIES
    # One line only: `read` stops at a newline, so a second line would go
    # unchecked yet be put.
    [[ "$ADMIN_IDENTITIES" != *[$'\n\r']* ]] || { echo "ADMIN_IDENTITIES has a line break; refusing" >&2; exit 2; }
    IFS=, read -ra ids <<< "$ADMIN_IDENTITIES"
    [ "${#ids[@]}" -gt 0 ] || { echo "ADMIN_IDENTITIES has no entries; refusing" >&2; exit 2; }
    for id in "${ids[@]}"; do
      [[ "$id" =~ ^[^:,[:space:]@]+@[^:,[:space:]@]+:[^:,[:space:]]+$ ]] ||
        { echo "ADMIN_IDENTITIES: an entry is not email:sub; refusing" >&2; exit 2; }
    done
    ids=()
    # A tag from before #1007 commits ADMIN_IDENTITIES as a var, which would go
    # live and then clash with the secret: deploy a tag with #1007.
    committed_ids="$(ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" committed provisioning vars | jq -r 'has("ADMIN_IDENTITIES")')" ||
      { echo "can't read provisioning's committed vars" >&2; exit 1; }
    [ "$committed_ids" = false ] || { echo "this tag commits ADMIN_IDENTITIES as a var; it is a secret since #1007: deploy a later tag" >&2; exit 1; }
    need_workers oa-$P-provisioner oa-$P-auth-broker
    # The sign-up steps (#40): staging always; prod only when main's
    # .github/hosted/prod.json says signup_deploy "on" (hosted-constants.sh
    # loads it as PROD_SIGNUP_DEPLOY, exactly on or off; unset means off).
    SKEY="install:i00000signup"
    SIGNUP_DEPLOY=""
    if [ "$env" = staging ] || { [ "$env" = prod ] && [ "${PROD_SIGNUP_DEPLOY:-}" = on ]; }; then SIGNUP_DEPLOY=1; fi
    # Off after on fails closed, before anything changes (verify_only too):
    # nothing is deleted here. Each leftover is named with its removal.
    if [ -z "$SIGNUP_DEPLOY" ]; then
      PW="oa-$P-provisioning"
      left=""
      if worker_exists "$PW" && grep -qx SIGNUP_BROKER_KEY <<< "$(secret_names "$PW")"; then
        left+="  - the secret SIGNUP_BROKER_KEY on $PW: delete it with: wrangler secret delete SIGNUP_BROKER_KEY --name $PW"$'\n'
      fi
      rc=0
      kv_get "$BROKER_REGISTRY_ID" "$SKEY" > /dev/null || rc=$?
      [ "$rc" -eq 0 ] || [ "$rc" -eq 3 ] || exit 1
      if [ "$rc" -eq 0 ]; then
        left+="  - the registry entry $SKEY in oa-$P-broker-registry: delete it with: wrangler kv key delete $SKEY --namespace-id $BROKER_REGISTRY_ID --remote"$'\n'
      fi
      if [ -n "$left" ]; then
        printf '%s: signup_deploy is off in .github/hosted/%s.json, but sign-up leftovers exist; refusing. Remove them by hand (and the route signup.%s/* if hosted-zones.sh names it), or set signup_deploy to on:\n%s' "$PW" "$env" "$ZONE" "$left" >&2
        exit 1
      fi
    fi
    # BILLING (#66, when the tag declares it): an operator sets
    # an install's tier through billing's BillingOperatorRpc. Unbound, the tool
    # answers unavailable, so a tag that declares it must not deploy without it.
    billing_pre provisioning BillingOperatorRpc
    # Prod, before anything is deployed: the tag's committed vars carry no OIDC
    # principal and no test-users gate (4.4); the read-back checks them again.
    if [ "$env" = prod ]; then
      pre="$(ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" committed provisioning vars)" || pre=""
      [ -n "$pre" ] || { echo "can't read provisioning's committed vars" >&2; exit 1; }
      oidc="$(jq -r '[keys[] | select(startswith("OIDC_"))] | join(",")' <<< "$pre")"
      [ -z "$oidc" ] || { echo "prod provisioning commits $oidc; prod has no OIDC principal; refusing" >&2; exit 1; }
      [ "$(jq -r '.SIGNUPS_ENABLED // ""' <<< "$pre")" != test-users ] ||
        { echo "prod provisioning commits SIGNUPS_ENABLED=test-users (staging only); refusing" >&2; exit 1; }
      [ "$(jq -r 'has("STAGING_MULTI_WORKSPACE")' <<< "$pre")" = false ] ||
        { echo "prod provisioning commits STAGING_MULTI_WORKSPACE (staging only); refusing" >&2; exit 1; }
    fi
    signups_committed provisioning
    # The monitor only wakes the staging scheduler. Old tags declare no wake.
    ttl_binding=""
    producers="$(committed provisioning producers | jq -r 'join(",")')" || exit 1
    case "$env:$producers" in
      "$env:SIGNUPS oa-$P-signups") ;;
      "staging:SIGNUPS oa-s-signups,STAGING_TTL_WAKE oa-s-fleet-wake") ttl_binding=STAGING_TTL_WAKE ;;
      *) echo "Unexpected provisioning queues on $env" >&2; exit 1 ;;
    esac
    # The Worker and what it depends on, the admin SPA among them (@oa/admin
    # is a devDependency). Its vite build writes apps/provisioning/dist-assets
    # (ASSETS) itself, nothing is copied, and the wrapper refuses a deploy
    # without its index.html. PROVISIONING_BUILT=1: deploy-hosted-platform.yml
    # already ran this exact build, beside the migrations (#264 step 6), and
    # every other bundling target waited for it.
    if [ -z "$VERIFY_ONLY" ]; then
      if [ "${PROVISIONING_BUILT:-}" = 1 ]; then
        echo "provisioning: built earlier in this run (PROVISIONING_BUILT)"
      else
        (cd "$root" && pnpm --filter "@oa/provisioning..." build)
      fi
    fi
    # The OAuth KV namespace: check first, create only when absent.
    ns="oa-$P-provisioning-oauth"
    kvs="$(list_all "/storage/kv/namespaces?" "list KV namespaces")"
    found="$(jq -r --arg t "$ns" '[.[] | select(.title == $t) | .id] | join(" ")' <<< "$kvs")"
    if [ -z "$found" ]; then
      [ -z "$VERIFY_ONLY" ] || { echo "KV namespace $ns does not exist" >&2; exit 1; }
      found="$(cf_send POST /storage/kv/namespaces "$(jq -nc --arg t "$ns" '{title: $t}')" | must "create KV namespace $ns" | jq -r '.result.id')"
      echo "KV namespace $ns created"
    fi
    [[ "$found" =~ ^[0-9a-f]{32}$ ]] || { echo "KV namespace $ns: want exactly one, with a 32 hex id" >&2; exit 1; }
    OAUTH_KV_ID="$found"
    W="oa-$P-provisioning"
    # First-time bootstrap only: create the Worker before secret puts; when it
    # already exists, put secrets first and deploy once with the release tag (#644).
    if [ -z "$VERIFY_ONLY" ] && ! worker_exists "$W"; then
      PLATFORM_DB_ID="$PLATFORM_DB_ID" PROVISIONING_OAUTH_KV_ID="$OAUTH_KV_ID" GITHUB_REPOSITORY_ID="$GITHUB_REPOSITORY_ID" \
        SIGNUP_DAILY_CAP="$SIGNUP_DAILY_CAP" SIGNUPS_ENABLED="$SIGNUPS_ENABLED" WELCOME_FROM="${WELCOME_FROM:-}" \
        CUSTOM_DOMAINS_DEPLOY="${CUSTOM_DOMAINS_DEPLOY:-}" deploy provisioning
    fi
    have="$(secret_names "$W")"
    if ! grep -qx ADMIN_SESSION_KEY <<< "$have" && secret_absent "$W" ADMIN_SESSION_KEY; then
      openssl rand -base64 32 | put_secret "$W" provisioning ADMIN_SESSION_KEY
    fi
    # The hosted opt-out list's two keys (open-artifacts#2652), when the tag
    # turns it on: made like ADMIN_SESSION_KEY (only when truly absent, never
    # overwritten, never printed).
    OPTOUT_KEYS_WANTED=""
    if optout_declared provisioning; then
      OPTOUT_KEYS_WANTED="OPTOUT_STORE_KEY OPTOUT_TOKEN_KEY"
      for k in $OPTOUT_KEYS_WANTED; do
        if ! grep -qx "$k" <<< "$have" && secret_absent "$W" "$k"; then
          openssl rand -base64 32 | put_secret "$W" provisioning "$k"
        fi
      done
    fi
    # The member index's store key (cloud #849 Slice 3), when the tag turns it
    # on: provisioning only, made like the opt-out keys (only when truly
    # absent, never overwritten, never printed). It is made here and
    # is never on the gateway or on an install.
    MEMBER_KEYS_WANTED=""
    if member_declared provisioning; then
      MEMBER_KEYS_WANTED="MEMBER_STORE_KEY"
      if ! grep -qx MEMBER_STORE_KEY <<< "$have" && secret_absent "$W" MEMBER_STORE_KEY; then
        openssl rand -base64 32 | put_secret "$W" provisioning MEMBER_STORE_KEY
      fi
    fi
    # The admin's registry entry (4.3) carries the public half of
    # ADMIN_BROKER_KEY: a new key when either is missing, secret first (deleting
    # any stale entry beforehand so an interrupted repair always leaves the
    # entry absent and retry never skips repair with a mismatched pair).
    # In DEPLOY_MODE=upload (prepare), never write to the live broker registry:
    # defer both halves to post-promote via a pending marker in $VERSIONS_DIR.
    KEY="install:i000000admin"
    ADMIN_REGISTRY_STAGED=""
    entry=""
    rc=0
    entry="$(kv_get "$BROKER_REGISTRY_ID" "$KEY")" || rc=$?
    [ "$rc" -eq 0 ] || [ "$rc" -eq 3 ] || exit 1
    if [ -z "$VERIFY_ONLY" ] && { [ "$rc" -eq 3 ] || { ! grep -qx ADMIN_BROKER_KEY <<< "$have" && secret_absent "$W" ADMIN_BROKER_KEY; }; }; then
      if [ -n "$UPLOAD" ]; then
        # Defer both the public registry entry and the private secret to
        # post-promote so a failed attempt after provisioning goes live cannot
        # strand a new live private secret against an old registry entry.
        : > "$VERSIONS_DIR/provisioning.broker-key.admin.pending"
        ADMIN_REGISTRY_STAGED=1
        echo "$W: broker key pair ($KEY / ADMIN_BROKER_KEY) deferred to post-promote"
      else
        write_broker_key_pair "$W" "$KEY" ADMIN_BROKER_KEY i000000admin "https://admin.$ZONE"
      fi
    fi
    # Every deploy: the list can change, and the deployed value can't be read.
    printf '%s' "$ADMIN_IDENTITIES" | put_secret "$W" provisioning ADMIN_IDENTITIES
    # The sign-up host's broker key (signup.<app>, cloud #35, #40): staging,
    # and prod only with signup_deploy "on" (SIGNUP_DEPLOY, set above). Made like
    # the admin's (secret first after deleting any stale entry; deferred in
    # upload mode). Without it prod gets none: its sign-in stays unavailable
    # (503) and its sign-ups stay closed.
    SIGNUP_KEY_WANTED=""
    SIGNUP_REGISTRY_STAGED=""
    if [ -n "$SIGNUP_DEPLOY" ]; then
      SIGNUP_KEY_WANTED=1
      rc=0
      entry="$(kv_get "$BROKER_REGISTRY_ID" "$SKEY")" || rc=$?
      [ "$rc" -eq 0 ] || [ "$rc" -eq 3 ] || exit 1
      if [ -z "$VERIFY_ONLY" ] && { [ "$rc" -eq 3 ] || { ! grep -qx SIGNUP_BROKER_KEY <<< "$have" && secret_absent "$W" SIGNUP_BROKER_KEY; }; }; then
        if [ -n "$UPLOAD" ]; then
          : > "$VERSIONS_DIR/provisioning.broker-key.signup.pending"
          SIGNUP_REGISTRY_STAGED=1
          echo "$W: broker key pair ($SKEY / SIGNUP_BROKER_KEY) deferred to post-promote"
        else
          write_broker_key_pair "$W" "$SKEY" SIGNUP_BROKER_KEY i00000signup "https://signup.$ZONE"
        fi
      fi
    else
      echo "$W: no SIGNUP_BROKER_KEY on $env: signup.<app> sign-in stays unavailable (503)"
    fi
    # The Turnstile site key (public): the env's one widget oa-<p>-turnstile
    # (its domain [<app>] covers signup.<app>), found by exact name; under the
    # same switch as the broker key. The widget's secret is never read here. Zero or
    # several widgets, or a failed listing: say so and leave it unset (the page
    # then says sign-ups are unavailable); never fails the deploy.
    if [ -n "$SIGNUP_DEPLOY" ]; then
      widgets="$(list_all "/challenges/widgets?" "list Turnstile widgets")" || widgets=""
      sitekeys="$(jq -r --arg n "oa-$P-turnstile" '[.[]? | select(.name == $n) | .sitekey] | join(" ")' <<< "$widgets" 2> /dev/null)" || sitekeys=""
      if [[ "$sitekeys" =~ ^[0-9A-Za-z_-]{1,64}$ ]]; then
        printf '%s' "$sitekeys" | put_secret "$W" provisioning TURNSTILE_SITEKEY
      else
        echo "$W: TURNSTILE_SITEKEY not set: want exactly one Turnstile widget named oa-$P-turnstile (found: '${sitekeys:-none}', or the listing failed); the sign-up page says sign-ups are unavailable until it is" >&2
      fi
    else
      echo "$W: no TURNSTILE_SITEKEY on $env: the sign-up page says sign-ups are unavailable"
    fi
    # Again after the secrets: the serving version carries the tag.
    PLATFORM_DB_ID="$PLATFORM_DB_ID" PROVISIONING_OAUTH_KV_ID="$OAUTH_KV_ID" GITHUB_REPOSITORY_ID="$GITHUB_REPOSITORY_ID" \
      SIGNUP_DAILY_CAP="$SIGNUP_DAILY_CAP" SIGNUPS_ENABLED="$SIGNUPS_ENABLED" WELCOME_FROM="${WELCOME_FROM:-}" \
      CUSTOM_DOMAINS_DEPLOY="${CUSTOM_DOMAINS_DEPLOY:-}" deploy provisioning
    S="$(settings "$W")"
    expect "$S" '.result.bindings[] | select(.name == "PLATFORM_DB") | .id' "$PLATFORM_DB_ID" "PLATFORM_DB"
    expect "$S" '.result.bindings[] | select(.name == "OAUTH_KV") | .namespace_id' "$OAUTH_KV_ID" "OAUTH_KV"
    expect "$S" '.result.bindings[] | select(.name == "PROVISIONER") | "\(.service) \(.entrypoint)"' "oa-$P-provisioner ProvisionerRpc" "PROVISIONER"
    expect "$S" '.result.bindings[] | select(.name == "AUTH_BROKER") | .service' "oa-$P-auth-broker" "AUTH_BROKER"
    expect "$S" '.result.bindings[] | select(.name == "SIGNUPS") | .queue_name' "oa-$P-signups" "SIGNUPS"
    if [ -n "$ttl_binding" ]; then
      expect "$S" '.result.bindings[] | select(.name == "STAGING_TTL_WAKE") | "\(.type) \(.queue_name)"' "queue oa-s-fleet-wake" "STAGING_TTL_WAKE"
    fi
    expect "$S" '.result.bindings[] | select(.name == "ASSETS") | .type' assets "ASSETS"
    welcome_bound "$S"
    for wf in "PROVISION_INSTALL oa-$P-provision-install ProvisionInstall" "MANAGE_INSTALL oa-$P-manage-install ManageInstall"; do
      read -r b n c <<< "$wf"
      expect "$S" ".result.bindings[] | select(.name == \"$b\") | \"\\(.workflow_name) \\(.class_name) \\(.script_name)\"" "$n $c oa-$P-provisioner" "$b"
    done
    want="$(committed provisioning ratelimits | jq -c .)" || want=""
    [ -n "$want" ] || { echo "can't read provisioning's committed rate limits" >&2; exit 1; }
    got="$(jq -c '[.result.bindings[] | select(.type == "ratelimit") | {name, namespace_id: (.namespace_id | tostring), limit: .simple.limit, period: .simple.period}] | sort_by(.name)' <<< "$S")"
    [ "$got" = "$want" ] || { echo "rate limits: got $got, want $want" >&2; exit 1; }
    billing_bound "$S" provisioning BillingOperatorRpc
    # The install registry (#2520), read-only: required only when the tag's
    # env block declares it (an older tag has none).
    REG_DECLARED=""
    if grep -q "{{BROKER_REGISTRY_ID_$(tr a-z A-Z <<< "$env")}}" "$root/apps/provisioning/wrangler.jsonc"; then
      REG_DECLARED=1
      expect "$S" '.result.bindings[] | select(.name == "BROKER_REGISTRY") | .namespace_id' "$BROKER_REGISTRY_ID" "BROKER_REGISTRY"
    fi
    jobwait_declared provisioning
    jobwait_bound "$S"
    SHARING_DECLARED=""
    sharing_ev="$(committed provisioning sharing-evidence)" ||
      { echo "can't read provisioning's committed SHARING_EVIDENCE binding" >&2; exit 1; }
    if [ -n "$sharing_ev" ] && [ "$sharing_ev" != null ]; then
      [ "$(jq -r '.service' <<< "$sharing_ev")" = "oa-$P-provisioner" ] ||
        { echo "the tag's provisioning SHARING_EVIDENCE binding is not oa-$P-provisioner; refusing" >&2; exit 1; }
      SHARING_DECLARED=1
      expect "$S" '[.result.bindings[] | select(.name == "SHARING_EVIDENCE") | "\(.type) \(.service) \(.entrypoint)"] | join(",")' "service oa-$P-provisioner SharingEvidence" "SHARING_EVIDENCE"
    fi
    PLATFORM_FLAGS_DECLARED=""
    platform_flags="$(committed provisioning platform-flags)" ||
      { echo "can't read provisioning's committed PLATFORM_FLAGS binding" >&2; exit 1; }
    if [ -n "$platform_flags" ] && [ "$platform_flags" != null ]; then
      [ "$(jq -r '.service' <<< "$platform_flags")" = "oa-$P-provisioner" ] ||
        { echo "the tag's provisioning PLATFORM_FLAGS binding is not oa-$P-provisioner; refusing" >&2; exit 1; }
      PLATFORM_FLAGS_DECLARED=1
      expect "$S" '[.result.bindings[] | select(.name == "PLATFORM_FLAGS") | "\(.type) \(.service) \(.entrypoint)"] | join(",")' "service oa-$P-provisioner PlatformFlags" "PLATFORM_FLAGS"
    fi
    ADMIN_OBS_DECLARED=""
    admin_obs="$(committed provisioning admin-observability)" ||
      { echo "can't read provisioning's committed ADMIN_OBSERVABILITY binding" >&2; exit 1; }
    if [ -n "$admin_obs" ] && [ "$admin_obs" != null ]; then
      [ "$(jq -r '.service' <<< "$admin_obs")" = "oa-$P-provisioner" ] ||
        { echo "the tag's provisioning ADMIN_OBSERVABILITY binding is not oa-$P-provisioner; refusing" >&2; exit 1; }
      ADMIN_OBS_DECLARED=1
      expect "$S" '[.result.bindings[] | select(.name == "ADMIN_OBSERVABILITY") | "\(.type) \(.service) \(.entrypoint)"] | join(",")' "service oa-$P-provisioner AdminObservability" "ADMIN_OBSERVABILITY"
    fi
    shared_service "$S" SHARED_SIGNUPS provisioner SharedSignups
    redline_bound "$S" provisioning
    names_are "$S" "$(jq -r --arg ttl "$ttl_binding" --arg shared "${SHARED:+SHARED_SIGNUPS}" --arg s "${SHARING_DECLARED:+SHARING_EVIDENCE}" --arg pf "${PLATFORM_FLAGS_DECLARED:+PLATFORM_FLAGS}" --arg ao "${ADMIN_OBS_DECLARED:+ADMIN_OBSERVABILITY}" --arg b "${BILLING_DECLARED:+BILLING}" --arg w "${WELCOME_DECLARED:+WELCOME_EMAIL}" --arg r "${REG_DECLARED:+BROKER_REGISTRY}" --arg j "${JOBWAIT_DECLARED:+JOB_WAIT}" --arg rl "$REDLINE_NAMES" '([.[].name, "ASSETS", "AUTH_BROKER", "CF_VERSION_METADATA", "MANAGE_INSTALL", "OAUTH_KV", "PLATFORM_DB", "PROVISIONER", "PROVISION_INSTALL", "SIGNUPS"] + (if $ttl == "" then [] else [$ttl] end) + (if $shared == "" then [] else [$shared] end) + (if $s == "" then [] else [$s] end) + (if $pf == "" then [] else [$pf] end) + (if $ao == "" then [] else [$ao] end) + (if $b == "" then [] else [$b] end) + (if $w == "" then [] else [$w] end) + (if $r == "" then [] else [$r] end) + (if $j == "" then [] else [$j] end) + ($rl | split(","))) | sort | join(",")' <<< "$want")"
    if [ "$env" = prod ]; then
      oidc="$(jq -r '[.result.bindings[] | select(.name | startswith("OIDC_")) | .name] | join(",")' <<< "$S")"
      [ -z "$oidc" ] || { echo "prod $W binds $oidc; prod has no OIDC principal" >&2; exit 1; }
      expect "$S" '.result.bindings[] | select(.name == "SIGNUPS_ENABLED") | .text | . == "test-users"' false "SIGNUPS_ENABLED (test-users is staging only)"
      expect "$S" '[.result.bindings[] | select(.name == "STAGING_MULTI_WORKSPACE") | .name] | join(",")' "" "STAGING_MULTI_WORKSPACE (staging only)"
    fi
    signups_deployed "$S" "$W"
    # The env's committed value (prod.json, staging.json), as the provisioner and
    # the scheduler get it: never a literal in the config.
    expect "$S" '[.result.bindings[] | select(.name == "SIGNUPS_ENABLED") | .text] | join(",")' "$SIGNUPS_ENABLED" "SIGNUPS_ENABLED"
    # MCP_REDIRECT_URIS among them; ADMIN_IDENTITIES is a secret, by name only.
    vars_are "$S" provisioning
    # The settings API's key for query-string redaction is not recorded, so it is not read.
    observability_is "$S" provisioning
    names="$(secret_names "$W" | sort | tr '\n' ' ')"
    # TURNSTILE_SITEKEY may be there or not (set once, kept while empty).
    names="${names/TURNSTILE_SITEKEY /}"
    # POSTHOG_KEY (open-artifacts#2479, signed_up): optional, set by hand.
    names="${names/POSTHOG_KEY /}"
    want_names="ADMIN_BROKER_KEY ADMIN_IDENTITIES ADMIN_SESSION_KEY ${MEMBER_KEYS_WANTED:+$MEMBER_KEYS_WANTED }${OPTOUT_KEYS_WANTED:+$OPTOUT_KEYS_WANTED }${SIGNUP_KEY_WANTED:+SIGNUP_BROKER_KEY }"
    if [ -n "$ADMIN_REGISTRY_STAGED" ]; then
      names="${names/ADMIN_BROKER_KEY /}"
      want_names="${want_names/ADMIN_BROKER_KEY /}"
    fi
    if [ -n "$SIGNUP_REGISTRY_STAGED" ]; then
      names="${names/SIGNUP_BROKER_KEY /}"
      want_names="${want_names/SIGNUP_BROKER_KEY /}"
    fi
    [ "$names" = "$want_names" ] || { echo "$W secrets are '$names'" >&2; exit 1; }
    if [ -n "$SIGNUP_KEY_WANTED" ] && [ -z "$SIGNUP_REGISTRY_STAGED" ]; then
      rc=0
      entry="$(kv_get "$BROKER_REGISTRY_ID" "$SKEY")" || rc=$?
      [ "$rc" -eq 0 ] || { [ "$rc" -eq 3 ] && echo "$SKEY is not in oa-$P-broker-registry" >&2; exit 1; }
      ok="$(jq -r --arg o "https://signup.$ZONE" '.installId == "i00000signup" and .origin == $o and .domains == [] and (.keys | length) >= 1
        and all(.keys[]; (.kid | type) == "string" and (.x | type) == "string") and (.disabled // false) == false' <<< "$entry" 2> /dev/null)" || ok=""
      [ "$ok" = true ] || { echo "$SKEY in oa-$P-broker-registry is not the sign-up entry" >&2; exit 1; }
    fi
    if [ -z "$ADMIN_REGISTRY_STAGED" ]; then
      rc=0
      entry="$(kv_get "$BROKER_REGISTRY_ID" "$KEY")" || rc=$?
      [ "$rc" -eq 0 ] || { [ "$rc" -eq 3 ] && echo "$KEY is not in oa-$P-broker-registry" >&2; exit 1; }
      ok="$(jq -r --arg o "https://admin.$ZONE" '.installId == "i000000admin" and .origin == $o and .domains == [] and (.keys | length) >= 1
        and all(.keys[]; (.kid | type) == "string" and (.x | type) == "string") and (.disabled // false) == false' <<< "$entry" 2> /dev/null)" || ok=""
      [ "$ok" = true ] || { echo "$KEY in oa-$P-broker-registry is not the admin entry" >&2; exit 1; }
    fi
    rc=0
    kv_get "$DIRECTORY_REGISTRY_ID" "$KEY" > /dev/null || rc=$?
    [ "$rc" -eq 3 ] || { [ "$rc" -eq 0 ] && echo "$KEY is in oa-$P-directory-registry; it must never be" >&2; exit 1; }
    # The sign-in stub never reaches a deployed bundle (12.1). The bundle
    # read is the live Worker's, so an upload checks it after the promote
    # (DEPLOY_MODE=post-promote).
    if [ -z "$UPLOAD" ]; then
      bundle="$(bundle_get "$W")" || exit 1
      if grep -q 'test-signin' <<< "$bundle"; then echo "$W's bundle contains test-signin" >&2; exit 1; fi
    fi
    ;;
  auth-broker)
    need BROKER_REGISTRY_ID; need GOOGLE_CLIENT_ID; need BROKER_PIN_FILE
    # Before anything is deployed: the client must be provision's pin.
    pin="$(broker_pin)" || { echo "can't read BROKER_GOOGLE_CLIENT_ID[$env] from $BROKER_PIN_FILE; refusing" >&2; exit 1; }
    [ "$pin" != null ] || { echo "BROKER_GOOGLE_CLIENT_ID[$env] is null in provision: pin the client first; refusing" >&2; exit 1; }
    [ "$pin" = "$GOOGLE_CLIENT_ID" ] || { echo "GOOGLE_CLIENT_ID differs from provision's BROKER_GOOGLE_CLIENT_ID[$env] ($pin); refusing" >&2; exit 1; }
    # The connector presets' OAuth apps (#1080, open-artifacts#6066), before
    # anything is deployed: a preset's id and secret are set together or not at
    # all. Both are Worker secrets (the public wrangler.jsonc declares no var
    # for either, so a var would not survive a deploy). CONNECTOR_SECRETS is the
    # exact set of extra secret names the read-back below expects.
    CONNECTOR_SECRETS=""
    for preset in GITHUB SLACK GOOGLE; do
      cid="${preset}_MCP_CLIENT_ID"
      csec="${preset}_MCP_CLIENT_SECRET"
      if [ -n "${!cid:-}" ] && [ -n "${!csec:-}" ]; then
        CONNECTOR_SECRETS="$CONNECTOR_SECRETS $cid $csec"
      elif [ -n "${!cid:-}" ] || [ -n "${!csec:-}" ]; then
        echo "$cid and $csec must be set together: only one is set; refusing" >&2
        exit 1
      fi
    done
    # Read existing secrets once before any write so we can validate both
    # GOOGLE_CLIENT_SECRET and the full union of optional sign-in provider
    # credentials before bootstrapping, putting secrets, or uploading.
    auth_bootstrap=""
    have=""
    if [ -n "$VERIFY_ONLY" ] || [ -n "$UPLOAD" ]; then
      have="$(secret_names oa-$P-auth-broker)"
    elif worker_exists oa-$P-auth-broker; then
      have="$(secret_names oa-$P-auth-broker)"
    else
      auth_bootstrap=1
    fi
    # Optional brokered sign-in providers (open-artifacts#3087), checked before
    # anything is deployed: validate the UNION of (supplied env + derived
    # BROKER_MICROSOFT_CLIENT_ID + live Worker secrets $have) for every group.
    # A complete live-only group is preserved untouched; any non-empty
    # incomplete group (env-only, live-only, or combined) is refused before any
    # deploy, upload, or secret put.
    SIGNIN_KNOWN="GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET MICROSOFT_CLIENT_ID MICROSOFT_CLIENT_SECRET APPLE_CLIENT_ID APPLE_TEAM_ID APPLE_KEY_ID APPLE_PRIVATE_KEY"
    MS_EFFECTIVE_ID="${MICROSOFT_CLIENT_ID:-}"
    if [ -z "$MS_EFFECTIVE_ID" ] && ! grep -qx MICROSOFT_CLIENT_ID <<< "$have" &&
      [ -n "${BROKER_MICROSOFT_CLIENT_ID:-}" ] &&
      { [ -n "${MICROSOFT_CLIENT_SECRET:-}" ] || grep -qx MICROSOFT_CLIENT_SECRET <<< "$have"; }; then
      MS_EFFECTIVE_ID="$BROKER_MICROSOFT_CLIENT_ID"
    fi
    for group in \
      "GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET" \
      "MICROSOFT_CLIENT_ID MICROSOFT_CLIENT_SECRET" \
      "APPLE_CLIENT_ID APPLE_TEAM_ID APPLE_KEY_ID APPLE_PRIVATE_KEY"; do
      g_any=0
      g_miss=""
      for n in $group; do
        val="${!n:-}"
        if [ "$n" = MICROSOFT_CLIENT_ID ] && [ -z "$val" ]; then val="$MS_EFFECTIVE_ID"; fi
        if [ -n "$val" ] || grep -qx "$n" <<< "$have"; then
          g_any=1
        else
          g_miss="$g_miss $n"
        fi
      done
      if [ "$g_any" -eq 1 ] && [ -n "$g_miss" ]; then
        echo "incomplete sign-in provider credentials on oa-$P-auth-broker (missing:${g_miss}): sign-in provider credentials must be set together; refusing" >&2
        exit 1
      fi
    done
    # No secret given and none there (a new Worker has none): refuse before
    # deploying, so no broker runs without its client secret.
    if [ -z "${GOOGLE_CLIENT_SECRET:-}" ] && [ -z "$VERIFY_ONLY" ]; then
      if [ -n "$auth_bootstrap" ] || ! grep -qx GOOGLE_CLIENT_SECRET <<< "$have"; then
        echo "oa-$P-auth-broker has no GOOGLE_CLIENT_SECRET: set it in the Environment and rerun" >&2; exit 1
      fi
    fi
    # First-time bootstrap only: create the Worker before secret puts; when it
    # already exists, put secrets first and deploy once with the release tag (#644).
    if [ -n "$auth_bootstrap" ]; then
      BROKER_REGISTRY_ID="$BROKER_REGISTRY_ID" GOOGLE_CLIENT_ID_PROD="$GOOGLE_CLIENT_ID" \
        deploy auth-broker
      have="$(secret_names oa-$P-auth-broker)"
    fi
    if [ -n "${GOOGLE_CLIENT_SECRET:-}" ]; then
      printf '%s' "$GOOGLE_CLIENT_SECRET" | put_secret oa-$P-auth-broker auth-broker GOOGLE_CLIENT_SECRET
    elif ! grep -qx GOOGLE_CLIENT_SECRET <<< "$have" && [ -z "$VERIFY_ONLY" ]; then
      echo "oa-$P-auth-broker has no GOOGLE_CLIENT_SECRET: set it in the Environment and rerun" >&2
      exit 1
    fi
    if ! grep -qx BROKER_STATE_KEY <<< "$have" && secret_absent oa-$P-auth-broker BROKER_STATE_KEY; then
      openssl rand -base64 32 | put_secret oa-$P-auth-broker auth-broker BROKER_STATE_KEY
    fi
    # Given presets only: put (rotation is a re-run), ids and secrets alike.
    for n in $CONNECTOR_SECRETS; do
      printf '%s' "${!n}" | put_secret oa-$P-auth-broker auth-broker "$n"
    done
    # Given sign-in provider credentials only: put via stdin (JSON bulk for
    # multi-line PEM APPLE_PRIVATE_KEY so trailing newlines are preserved;
    # never in argv or logs). Unset secrets from complete live groups are
    # preserved untouched and kept in SIGNIN_WANT.
    SIGNIN_WANT=""
    for n in $SIGNIN_KNOWN; do
      val="${!n:-}"
      if [ "$n" = MICROSOFT_CLIENT_ID ] && [ -z "$val" ]; then val="$MS_EFFECTIVE_ID"; fi
      if [ -n "$val" ]; then
        printf '%s' "$val" | put_secret oa-$P-auth-broker auth-broker "$n"
        SIGNIN_WANT="$SIGNIN_WANT $n"
      elif grep -qx "$n" <<< "$have"; then
        SIGNIN_WANT="$SIGNIN_WANT $n"
      fi
    done
    # Single tagged deploy (or final tagged deploy after bootstrap secrets).
    BROKER_REGISTRY_ID="$BROKER_REGISTRY_ID" GOOGLE_CLIENT_ID_PROD="$GOOGLE_CLIENT_ID" \
      deploy auth-broker
    S="$(settings oa-$P-auth-broker)"
    expect "$S" '.result.bindings[] | select(.name == "BROKER_REGISTRY") | .namespace_id' "$BROKER_REGISTRY_ID" "BROKER_REGISTRY"
    expect "$S" '.result.bindings[] | select(.name == "GOOGLE_CLIENT_ID") | .text' "$GOOGLE_CLIENT_ID" "GOOGLE_CLIENT_ID"
    expect "$S" '.result.bindings[] | select(.name == "BROKER_ORIGIN") | .text' "https://auth.$ZONE" "BROKER_ORIGIN"
    expect "$S" '.result.observability.enabled // false' false "observability"
    names="$(secret_names oa-$P-auth-broker | sort | tr '\n' ' ')"
    # Exactly the base two plus each given preset's pair and any configured or
    # already-present known sign-in provider secrets: no unexpected name, none
    # missing (an unset preset's secrets on the Worker are still refused).
    # shellcheck disable=SC2086
    want_names="$(printf '%s\n' BROKER_STATE_KEY GOOGLE_CLIENT_SECRET $CONNECTOR_SECRETS $SIGNIN_WANT | sort -u | tr '\n' ' ')"
    [ "$names" = "$want_names" ] || { echo "oa-$P-auth-broker secrets are '${names% }'; want '${want_names% }'" >&2; exit 1; }
    ;;
  directory-broker)
    need DIRECTORY_REGISTRY_ID; need GOOGLE_DIRECTORY_CLIENT_ID
    # As auth-broker: no secret given and none there (a new Worker has none):
    # refuse before deploying, so no broker runs without its client secret.
    if [ -z "${GOOGLE_DIRECTORY_CLIENT_SECRET:-}" ] && [ -z "$VERIFY_ONLY" ]; then
      if ! { worker_exists oa-$P-directory-broker && grep -qx GOOGLE_DIRECTORY_CLIENT_SECRET <<< "$(secret_names oa-$P-directory-broker)"; }; then
        echo "oa-$P-directory-broker has no GOOGLE_DIRECTORY_CLIENT_SECRET: set it in the Environment and rerun" >&2; exit 1
      fi
    fi
    # First-time bootstrap only: create the Worker before secret puts; when it
    # already exists, put secrets first and deploy once with the release tag (#644).
    if [ -z "$VERIFY_ONLY" ] && ! worker_exists oa-$P-directory-broker; then
      DIRECTORY_REGISTRY_ID="$DIRECTORY_REGISTRY_ID" GOOGLE_DIRECTORY_CLIENT_ID_PROD="$GOOGLE_DIRECTORY_CLIENT_ID" \
        deploy directory-broker
    fi
    # Read first: a failed listing stops here, never reads as "absent" (which
    # would replace a live key). Secrets survive `wrangler deploy`, so the
    # Google secret is put only when given (rotation) or absent.
    have="$(secret_names oa-$P-directory-broker)"
    if [ -n "${GOOGLE_DIRECTORY_CLIENT_SECRET:-}" ]; then
      printf '%s' "$GOOGLE_DIRECTORY_CLIENT_SECRET" | put_secret oa-$P-directory-broker directory-broker GOOGLE_DIRECTORY_CLIENT_SECRET
    elif ! grep -qx GOOGLE_DIRECTORY_CLIENT_SECRET <<< "$have" && [ -z "$VERIFY_ONLY" ]; then
      echo "oa-$P-directory-broker has no GOOGLE_DIRECTORY_CLIENT_SECRET: set it in the Environment and rerun" >&2
      exit 1
    fi
    if ! grep -qx DIRECTORY_STATE_KEY <<< "$have" && secret_absent oa-$P-directory-broker DIRECTORY_STATE_KEY; then
      openssl rand -base64 32 | put_secret oa-$P-directory-broker directory-broker DIRECTORY_STATE_KEY
    fi
    # Single tagged deploy (or final tagged deploy after bootstrap secrets).
    DIRECTORY_REGISTRY_ID="$DIRECTORY_REGISTRY_ID" GOOGLE_DIRECTORY_CLIENT_ID_PROD="$GOOGLE_DIRECTORY_CLIENT_ID" \
      deploy directory-broker
    S="$(settings oa-$P-directory-broker)"
    expect "$S" '.result.bindings[] | select(.name == "DIRECTORY_REGISTRY") | .namespace_id' "$DIRECTORY_REGISTRY_ID" "DIRECTORY_REGISTRY"
    expect "$S" '.result.bindings[] | select(.name == "GOOGLE_DIRECTORY_CLIENT_ID") | .text' "$GOOGLE_DIRECTORY_CLIENT_ID" "GOOGLE_DIRECTORY_CLIENT_ID"
    expect "$S" '.result.bindings[] | select(.name == "DIRECTORY_ORIGIN") | .text' "https://directory.$ZONE" "DIRECTORY_ORIGIN"
    expect "$S" '.result.observability.enabled // false' false "observability"
    names="$(secret_names oa-$P-directory-broker | sort | tr '\n' ' ')"
    [ "$names" = "DIRECTORY_STATE_KEY GOOGLE_DIRECTORY_CLIENT_SECRET " ] || { echo "oa-$P-directory-broker secrets are '$names'" >&2; exit 1; }
    ;;
  billing)
    # Staging and prod. Everything is checked before anything
    # changes, so a Worker is never left half configured.
    need BILLING_DB_ID; need BROKER_REGISTRY_ID; need MAIN_BILLING_MIGRATION_LOCK
    for k in STRIPE_PRICE_TEAM STRIPE_PRICE_BUSINESS STRIPE_PRICE_SOLO_MONTHLY STRIPE_PRICE_SOLO_YEARLY; do
      need "$k"
      [[ "${!k}" =~ ^price_[A-Za-z0-9]{1,255}$ ]] || { echo "$k is not a Stripe price id" >&2; exit 2; }
    done
    # The yearly Team/Business, legacy Solo, and hosted AI top-up prices are optional until made.
    for k in STRIPE_PRICE_TEAM_YEARLY STRIPE_PRICE_BUSINESS_YEARLY STRIPE_PRICE_SOLO_MONTHLY_LEGACY STRIPE_PRICE_SOLO_YEARLY_LEGACY STRIPE_PRICE_AI_TOPUP_5 STRIPE_PRICE_AI_TOPUP_20 STRIPE_PRICE_AI_TOPUP_10 STRIPE_PRICE_AI_TOPUP_24; do
      [ -z "${!k:-}" ] || [[ "${!k}" =~ ^price_[A-Za-z0-9]{1,255}$ ]] || { echo "$k is not a Stripe price id" >&2; exit 2; }
    done
    # The portal configuration is optional (unset: Stripe's default portal).
    [ -z "${STRIPE_PORTAL_CONFIG:-}" ] || [[ "$STRIPE_PORTAL_CONFIG" =~ ^bpc_[A-Za-z0-9]{1,255}$ ]] ||
      { echo "STRIPE_PORTAL_CONFIG is not a Stripe portal configuration id" >&2; exit 2; }
    if [ -z "$VERIFY_ONLY" ]; then
      need STRIPE_SECRET_KEY; need STRIPE_WEBHOOK_SECRET
      # Test mode on staging, a restricted live key on prod (billing-core
      # refuses the other mode's key and sk_live_ too); never printed.
      if [ "$env" = prod ]; then
        [[ "$STRIPE_SECRET_KEY" =~ ^rk_live_[A-Za-z0-9]{8,255}$ ]] ||
          { echo "STRIPE_SECRET_KEY must be a restricted live key (rk_live_) on prod; a test key or sk_live_ is refused" >&2; exit 2; }
      else
        [[ "$STRIPE_SECRET_KEY" =~ ^(sk|rk)_test_[A-Za-z0-9]{8,255}$ ]] ||
          { echo "STRIPE_SECRET_KEY must be a Stripe test-mode key (sk_test_ or rk_test_) on staging; a live key is refused" >&2; exit 2; }
      fi
      [[ "$STRIPE_WEBHOOK_SECRET" =~ ^whsec_[A-Za-z0-9+/=_-]{8,255}$ ]] ||
        { echo "STRIPE_WEBHOOK_SECRET must be a Stripe signing secret (whsec_...)" >&2; exit 2; }
      # Prod: every configured price must resolve under the live key with
      # livemode true (a test key under the live name, or a test-mode price, stops
      # the deploy here, before anything changes). Fail closed; never prints the key.
      if [ "$env" = prod ]; then
        node --experimental-strip-types --no-warnings "$root/scripts/ops/stripe-price-livemode.ts" prod ||
          { echo "refusing to deploy billing on prod: the Stripe prices are not live mode" >&2; exit 2; }
      fi
    fi
    # The schema first: the Worker never runs on a stale one. billing-db.ts
    # applies each pinned file once (a frozen lock, main's pins kept) and reads
    # it back; VERIFY_ONLY passes through and fails while one is pending.
    BILLING_DB_ID="$BILLING_DB_ID" MAIN_BILLING_MIGRATION_LOCK="$MAIN_BILLING_MIGRATION_LOCK" \
      node --experimental-strip-types --no-warnings "$root/scripts/ops/billing-db.ts" "$env"
    billing_deploy() {
      BILLING_DB_ID="$BILLING_DB_ID" BROKER_REGISTRY_ID="$BROKER_REGISTRY_ID" \
        STRIPE_PRICE_TEAM="$STRIPE_PRICE_TEAM" STRIPE_PRICE_BUSINESS="$STRIPE_PRICE_BUSINESS" \
        STRIPE_PRICE_SOLO_MONTHLY="$STRIPE_PRICE_SOLO_MONTHLY" STRIPE_PRICE_SOLO_YEARLY="$STRIPE_PRICE_SOLO_YEARLY" \
        STRIPE_PRICE_SOLO_MONTHLY_LEGACY="${STRIPE_PRICE_SOLO_MONTHLY_LEGACY:-}" STRIPE_PRICE_SOLO_YEARLY_LEGACY="${STRIPE_PRICE_SOLO_YEARLY_LEGACY:-}" \
        STRIPE_PRICE_TEAM_YEARLY="${STRIPE_PRICE_TEAM_YEARLY:-}" STRIPE_PRICE_BUSINESS_YEARLY="${STRIPE_PRICE_BUSINESS_YEARLY:-}" \
        STRIPE_PRICE_AI_TOPUP_5="${STRIPE_PRICE_AI_TOPUP_5:-}" STRIPE_PRICE_AI_TOPUP_20="${STRIPE_PRICE_AI_TOPUP_20:-}" \
        STRIPE_PRICE_AI_TOPUP_10="${STRIPE_PRICE_AI_TOPUP_10:-}" STRIPE_PRICE_AI_TOPUP_24="${STRIPE_PRICE_AI_TOPUP_24:-}" \
        STRIPE_PORTAL_CONFIG="${STRIPE_PORTAL_CONFIG:-}" \
        deploy billing
    }
    if [ -n "$UPLOAD" ]; then
      # Both secrets every run, in the one version (its secrets file): no
      # second deploy is needed for the tag, and nothing is put.
      printf '%s' "$STRIPE_SECRET_KEY" | put_secret oa-$P-billing billing STRIPE_SECRET_KEY || exit 1
      printf '%s' "$STRIPE_WEBHOOK_SECRET" | put_secret oa-$P-billing billing STRIPE_WEBHOOK_SECRET || exit 1
      billing_deploy
    else
      billing_deploy
      # Both secrets every run (a rotation is a re-run), then deploy again so the
      # serving version carries the tag (#1040). Never in argv or the log.
      if [ -z "$VERIFY_ONLY" ]; then
        printf '%s' "$STRIPE_SECRET_KEY" | put_secret oa-$P-billing billing STRIPE_SECRET_KEY || exit 1
        printf '%s' "$STRIPE_WEBHOOK_SECRET" | put_secret oa-$P-billing billing STRIPE_WEBHOOK_SECRET || exit 1
        billing_deploy
      fi
    fi
    S="$(settings oa-$P-billing)"
    expect "$S" '.result.bindings[] | select(.name == "BILLING_DB") | .id' "$BILLING_DB_ID" "BILLING_DB"
    expect "$S" '.result.bindings[] | select(.name == "BROKER_REGISTRY") | .namespace_id' "$BROKER_REGISTRY_ID" "BROKER_REGISTRY"
    names_are "$S" "BILLING_DB,BROKER_REGISTRY"
    # OA_ENV and the four price ids, as the tag commits them (filled from env).
    vars_are "$S" billing
    expect "$S" '.result.observability.enabled // false' false "observability"
    names="$(secret_names oa-$P-billing | sort | tr '\n' ' ')"
    [ "$names" = "STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET " ] || { echo "oa-$P-billing secrets are '$names'" >&2; exit 1; }
    # The cron triggers are applied by the promote: an upload reads them after it.
    if [ -z "$UPLOAD" ]; then
      crons="$(cf_get /workers/scripts/oa-$P-billing/schedules | must "read oa-$P-billing schedules" | jq -r '[.result.schedules[].cron] | sort | join(",")')"
      [ "$crons" = "17 3 * * *" ] || { echo "oa-$P-billing schedules are '$crons'" >&2; exit 1; }
    fi
    ;;
  dispatch)
    dispatcher_pre dispatch
    need HOSTS_KV_ID
    need_workers oa-$P-auth-broker oa-$P-directory-broker
    # BILLING (#1568, when the tag declares it).
    billing_pre dispatch ""
    # LOGIN (#2520, when the tag declares it for this env): provisioning's
    # LoginChangeGate entrypoint, so provisioning deploys before dispatch in
    # the target order and must exist before dispatch is bound to it.
    login="$(node --experimental-strip-types --no-warnings "$root/scripts/ops/wrangler-env.ts" "$root/apps/dispatch/wrangler.jsonc" "$env" login)" ||
      { echo "can't read dispatch's committed LOGIN binding" >&2; exit 1; }
    if [ -n "$login" ] && [ "$login" != null ]; then
      [ "$(jq -r '.service' <<< "$login")" = "oa-$P-provisioning" ] ||
        { echo "the tag's dispatch LOGIN binding is not oa-$P-provisioning; refusing" >&2; exit 1; }
      need_workers oa-$P-provisioning
    fi
    HOSTS_KV_ID="$HOSTS_KV_ID" deploy dispatch
    S="$(settings oa-$P-dispatch)"
    expect "$S" '.result.bindings[] | select(.name == "HOSTS") | .namespace_id' "$HOSTS_KV_ID" "HOSTS"
    dispatcher_bound "$S"
    expect "$S" '.result.bindings[] | select(.name == "AUTH_BROKER") | .service' oa-$P-auth-broker "AUTH_BROKER"
    expect "$S" '.result.bindings[] | select(.name == "DIRECTORY_BROKER") | .service' oa-$P-directory-broker "DIRECTORY_BROKER"
    shared_service "$S" SHARED_APP shared-app SharedGateway
    redline_bound "$S" dispatch
    shared_service "$S" TENANT_CONFIG provisioner TenantConfigService
    billing_bound "$S" dispatch ""
    if [ -n "$login" ] && [ "$login" != null ]; then
      expect "$S" '[.result.bindings[] | select(.name == "LOGIN") | "\(.type) \(.service) \(.entrypoint // "")"] | join(",")' "service oa-$P-provisioning LoginChangeGate" "dispatch LOGIN binding"
    fi
    expect "$S" '.result.bindings[] | select(.name == "OA_ENV") | .text' "$env" "OA_ENV"
    observability_is "$S" dispatch
    no_secret_bindings "$S" oa-$P-dispatch
    names="$(secret_names oa-$P-dispatch)" || exit 1
    names="$(tr '\n' ' ' <<< "$names")"
    [ -z "${names// /}" ] || { echo "oa-$P-dispatch has secrets '$names'; want none" >&2; exit 1; }
    ;;
  scheduler)
    dispatcher_pre scheduler
    need PLATFORM_DB_ID; need EMAIL_ZONE_TAGS; need EMAIL_DAILY_LIMIT
    # An empty ALERT_TO fails the run (4.8): no alert is ever "sent" nowhere.
    need ALERT_TO; need ALERT_FROM; need SIGNUP_DAILY_CAP; need SIGNUPS_ENABLED
    # Its Workflows, RPC and producer bindings point at these: deploying first
    # would ship a scheduler bound to nothing.
    need_workers oa-$P-auth-broker oa-$P-directory-broker oa-$P-provisioner
    # BILLING (#1568, when the tag declares it).
    billing_pre scheduler ""
    # LOGIN (cloud #849 Slice 3, when the tag declares it for this env):
    # provisioning's LoginChangeGate, which deploys before the scheduler.
    sched_login="$(committed scheduler login)" ||
      { echo "can't read the scheduler's committed LOGIN binding" >&2; exit 1; }
    if [ -n "$sched_login" ] && [ "$sched_login" != null ]; then
      [ "$(jq -r '.service' <<< "$sched_login")" = "oa-$P-provisioning" ] ||
        { echo "the tag's scheduler LOGIN binding is not oa-$P-provisioning; refusing" >&2; exit 1; }
      need_workers oa-$P-provisioning
    fi
    need_queue oa-$P-signups
    # The tag's alert wiring (#915) must be "pinned": every alert var and
    # ALERT_EMAIL's destination is this env's placeholder. "absent" (none of
    # them, a tag before #915) refuses: an alert must have somewhere to go
    # (4.8). A half-pinned config refuses too.
    alerts="$(committed scheduler alert-pins | jq -r .)" || alerts=""
    case "$alerts" in
      pinned) ;;
      absent) echo "the tag's scheduler config doesn't pin the $env alerts (ALERT_TO, ALERT_EMAIL's destination_address: #915); alerts need a destination (4.8); refusing" >&2; exit 1 ;;
      *) echo "the tag's scheduler config half pins the $env alerts; refusing" >&2; exit 1 ;;
    esac
    signups_committed scheduler
    # The canary smoke's secrets (#1343): smoke's PAT and the share target's
    # address, from the Environment, for this Worker only. Checked before any
    # deploy; never echoed (put_secret reads stdin).
    smoke_puts=""
    for k in FLEET_SMOKE_TOKEN FLEET_SMOKE_SHARE_TO; do
      if [ -n "${!k:-}" ]; then smoke_puts="$smoke_puts $k"; fi
    done
    if [ -n "${FLEET_SMOKE_TOKEN:-}" ] && ! [[ "$FLEET_SMOKE_TOKEN" =~ ^[A-Za-z0-9._~+/=-]{16,512}$ ]]; then
      echo "FLEET_SMOKE_TOKEN is malformed; refusing" >&2; exit 1
    fi
    if [ -n "${FLEET_SMOKE_SHARE_TO:-}" ] && ! [[ "$FLEET_SMOKE_SHARE_TO" =~ ^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$ ]]; then
      echo "FLEET_SMOKE_SHARE_TO must be one lowercase address; refusing" >&2; exit 1
    fi
    # The retry wait is checked before any deploy: a bad value must not leave
    # the run half done.
    [[ "${PUT_RETRY_SLEEP:-5}" =~ ^[0-9]{1,3}$ ]] || { echo "PUT_RETRY_SLEEP must be 0 to 999 seconds" >&2; exit 1; }
    # The fleet wake (cloud #264): a tag whose scheduler consumes
    # oa-<p>-fleet-wake needs that queue before the deploy attaches to it.
    # Checked first, created only when absent (verify only refuses a missing
    # one); a failed listing stops the run. A tag that consumes nothing (from
    # before the wake) wants nothing; any other queue refuses.
    wake_q="oa-$P-fleet-wake"
    consumes="$(committed scheduler consumers | jq -r 'join(",")')" ||
      { echo "can't read the scheduler's committed queue consumers" >&2; exit 1; }
    case "$consumes" in
      "") ;;
      "$wake_q")
        queues="$(list_all "/queues?" "list queues" | jq -r '.[].queue_name')"
        if ! grep -qx "$wake_q" <<< "$queues"; then
          [ -z "$VERIFY_ONLY" ] || { echo "queue $wake_q does not exist" >&2; exit 1; }
          cf_send POST /queues "$(jq -nc --arg n "$wake_q" '{queue_name: $n}')" | must "create queue $wake_q" > /dev/null
          echo "queue $wake_q created"
        fi
        ;;
      *) echo "the tag's $env scheduler consumes '$consumes'; want none or $wake_q; refusing" >&2; exit 1 ;;
    esac
    sched_deploy() {
      PLATFORM_DB_ID="$PLATFORM_DB_ID" EMAIL_ZONE_TAGS="$EMAIL_ZONE_TAGS" EMAIL_DAILY_LIMIT="$EMAIL_DAILY_LIMIT" \
        ALERT_TO="$ALERT_TO" ALERT_FROM="$ALERT_FROM" SIGNUP_DAILY_CAP="$SIGNUP_DAILY_CAP" SIGNUPS_ENABLED="$SIGNUPS_ENABLED" \
        deploy scheduler
    }
    # The tag order (#1040, #644): a secret put makes an untagged version, so a
    # tagged deploy follows the puts (deploys keep secrets). When the scheduler
    # already exists, skip the pre-secret deploy and deploy once after the puts
    # (only bootstrap when absent). The scheduler's tag is read by the chain
    # (worker-tag.sh exits on an untagged scheduler), so it must never be left
    # untagged: if a put still fails after its retries, the final tagged deploy
    # runs anyway (an earlier put may already have made an untagged version),
    # and then the run is red (#55). That deploy is retried the same bounded way.
    if [ -n "$smoke_puts" ] && [ -n "$UPLOAD" ]; then
      # One version carries them, so there is no untagged version between a put
      # and a tagged deploy to guard against: the smoke's secrets join the file.
      for k in $smoke_puts; do
        printf '%s' "${!k}" | put_secret oa-$P-scheduler scheduler "$k" || exit 1
      done
      sched_deploy
    elif [ -n "$smoke_puts" ]; then
      if [ -z "$VERIFY_ONLY" ] && ! worker_exists oa-$P-scheduler; then
        sched_deploy
      fi
      put_failed=""
      for k in $smoke_puts; do
        if ! printf '%s' "${!k}" | put_secret oa-$P-scheduler scheduler "$k"; then
          put_failed="$k"
          break
        fi
      done
      final_pause="${PUT_RETRY_SLEEP:-5}"
      final_ok=""
      for ((a = 1; a <= PUT_ATTEMPTS; a++)); do
        if sched_deploy; then final_ok=1; break; fi
        if [ "$a" -lt "$PUT_ATTEMPTS" ]; then
          echo "oa-$P-scheduler: the tagged deploy after the secrets failed (attempt $a of $PUT_ATTEMPTS); trying again" >&2
          sleep "$final_pause"
          final_pause=$((final_pause * 3))
        fi
      done
      if [ -n "$put_failed" ] && [ -z "$final_ok" ]; then
        echo "oa-$P-scheduler: putting $put_failed failed, and the tagged deploy after it failed too: the scheduler may serve an untagged version" >&2
        exit 1
      elif [ -n "$put_failed" ]; then
        echo "oa-$P-scheduler: putting $put_failed failed; the tagged deploy ran again, so the scheduler serves the tag, and the run stays red" >&2
        exit 1
      elif [ -z "$final_ok" ]; then
        echo "oa-$P-scheduler: the tagged deploy after the secrets failed: the scheduler may serve an untagged version" >&2
        exit 1
      fi
    else
      sched_deploy
    fi
    S="$(settings oa-$P-scheduler)"
    billing_bound "$S" scheduler ""
    # The member index sync rides LOGIN, so it must be exactly provisioning's
    # LoginChangeGate, as dispatch's is.
    if [ -n "$sched_login" ] && [ "$sched_login" != null ]; then
      expect "$S" '[.result.bindings[] | select(.name == "LOGIN") | "\(.type) \(.service) \(.entrypoint // "")"] | join(",")' "service oa-$P-provisioning LoginChangeGate" "scheduler LOGIN binding"
    fi
    expect "$S" '.result.bindings[] | select(.name == "PROVISIONER") | .type' service "PROVISIONER type"
    expect "$S" '.result.bindings[] | select(.name == "PROVISIONER") | .service' oa-$P-provisioner "PROVISIONER"
    expect "$S" '.result.bindings[] | select(.name == "PROVISIONER") | .entrypoint' ProvisionerRpc "PROVISIONER entrypoint"
    sched_admin_obs="$(committed scheduler admin-observability)" ||
      { echo "can't read scheduler's committed ADMIN_OBSERVABILITY binding" >&2; exit 1; }
    if [ -n "$sched_admin_obs" ] && [ "$sched_admin_obs" != null ]; then
      [ "$(jq -r '.service' <<< "$sched_admin_obs")" = "oa-$P-provisioner" ] ||
        { echo "the tag's scheduler ADMIN_OBSERVABILITY binding is not oa-$P-provisioner; refusing" >&2; exit 1; }
      expect "$S" '[.result.bindings[] | select(.name == "ADMIN_OBSERVABILITY") | "\(.type) \(.service) \(.entrypoint)"] | join(",")' "service oa-$P-provisioner AdminObservability" "ADMIN_OBSERVABILITY"
    fi
    expect "$S" '.result.bindings[] | select(.name == "SIGNUPS") | .type' queue "SIGNUPS type"
    expect "$S" '.result.bindings[] | select(.name == "SIGNUPS") | .queue_name' oa-$P-signups "SIGNUPS"
    sched_producers="$(committed scheduler producers)" || exit 1
    if jq -e 'any(.[]; startswith("FLEET_WAKE "))' <<< "$sched_producers" >/dev/null; then
      expect "$S" '.result.bindings[] | select(.name == "FLEET_WAKE") | "\(.type) \(.queue_name)"' "queue $wake_q" "FLEET_WAKE"
    fi
    # Workflow bindings: the read-back field names for the workflow's name and
    # script are not documented, so only the type is checked.
    expect "$S" '.result.bindings[] | select(.name == "PROVISION_INSTALL") | .type' workflow "PROVISION_INSTALL"
    expect "$S" '.result.bindings[] | select(.name == "MANAGE_INSTALL") | .type' workflow "MANAGE_INSTALL"
    # JobWait on the provisioner (cloud #264), when the tag declares it.
    shared_service "$S" SHARED_TASKS shared-app SharedTasks
    redline_bound "$S" scheduler
    shared_service "$S" TENANT_CONFIG provisioner TenantConfigService
    jobwait_declared scheduler
    jobwait_bound "$S"
    expect "$S" '.result.bindings[] | select(.name == "ALERT_EMAIL") | .type' send_email "ALERT_EMAIL"
    expect "$S" '.result.bindings[] | select(.name == "PLATFORM_DB") | .id' "$PLATFORM_DB_ID" "PLATFORM_DB"
    dispatcher_bound "$S"
    expect "$S" '.result.bindings[] | select(.name == "OA_ENV") | .text' "$env" "OA_ENV"
    expect "$S" '.result.bindings[] | select(.name == "EMAIL_QUOTA_ZONES") | .text' "$EMAIL_ZONE_TAGS" "EMAIL_QUOTA_ZONES"
    expect "$S" '.result.bindings[] | select(.name == "EMAIL_DAILY_LIMIT") | .text' "$EMAIL_DAILY_LIMIT" "EMAIL_DAILY_LIMIT"
    signups_deployed "$S" oa-$P-scheduler
    expect_private "$S" '[.result.bindings[] | select(.name == "ALERT_TO") | .text] | join(",")' "$ALERT_TO" "ALERT_TO"
    expect "$S" '[.result.bindings[] | select(.name == "ALERT_FROM") | .text] | join(",")' "$ALERT_FROM" "ALERT_FROM"
    expect "$S" '[.result.bindings[] | select(.name == "SIGNUP_DAILY_CAP") | .text] | join(",")' "$SIGNUP_DAILY_CAP" "SIGNUP_DAILY_CAP"
    expect "$S" '[.result.bindings[] | select(.name == "SIGNUPS_ENABLED") | .text] | join(",")' "$SIGNUPS_ENABLED" "SIGNUPS_ENABLED"
    # The alert mail goes to ALERT_TO and nowhere else: never empty (4.8).
    expect_private "$S" '[.result.bindings[] | select(.name == "ALERT_EMAIL") | .destination_address // ""] | join(",")' \
      "$ALERT_TO" "ALERT_EMAIL destination"
    # The cron triggers are applied by the promote: an upload reads them after it.
    if [ -z "$UPLOAD" ]; then
      crons="$(cf_get /workers/scripts/oa-$P-scheduler/schedules | must "read oa-$P-scheduler schedules" | jq -r '[.result.schedules[].cron] | sort | join(",")')"
      [ "$crons" = "*/2 * * * *,17 3 * * *" ] || { echo "oa-$P-scheduler schedules are '$crons'" >&2; exit 1; }
    fi
    # Only the secrets it may hold: the email-quota token and the smoke's two.
    # Read first: a failed listing fails the run, never reads as "none".
    names="$(secret_names oa-$P-scheduler)" || exit 1
    for n in $names; do
      case "$n" in
        EMAIL_QUOTA_TOKEN | FLEET_SMOKE_TOKEN | FLEET_SMOKE_SHARE_TO) ;;
        *) echo "oa-$P-scheduler has a secret it shouldn't: $n" >&2; exit 1 ;;
      esac
    done
    # When this run supplied smoke credentials, require every supplied name on
    # the uploaded/deployed Worker (an empty secret list must not pass).
    if [ -z "$VERIFY_ONLY" ]; then
      for k in $smoke_puts; do
        grep -qx "$k" <<< "$names" || { echo "oa-$P-scheduler is missing supplied secret $k" >&2; exit 1; }
      done
    fi
    ;;
  inventory)
    need PLATFORM_DB_ID; need HOSTS_KV_ID; need GITHUB_REPOSITORY_ID; need GITHUB_REPOSITORY
    [[ "$GITHUB_REPOSITORY_ID" =~ ^[1-9][0-9]{0,19}$ ]] || { echo "GITHUB_REPOSITORY_ID must be digits" >&2; exit 2; }
    [[ "$GITHUB_REPOSITORY" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "GITHUB_REPOSITORY must be owner/repo" >&2; exit 2; }
    # The refs (design v7 6.3, amended): full refs on main, exactly W8's
    # committed list. Prod's adds the monitor's (POST /prodclean). The tag's
    # committed list must equal it before deploying; the deployed one after.
    base="open-artifacts-ai/open-artifacts-cloud/.github/workflows"
    refs_want="$base/redline-staging.yml@refs/heads/main"
    [ "$env" = staging ] || refs_want="$refs_want,$base/prodclean-monitor.yml@refs/heads/main"
    refs_committed="$(ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" committed inventory vars | jq -r '.OIDC_JOB_WORKFLOW_REFS // empty')" || refs_committed=""
    [ -n "$refs_committed" ] || { echo "the tag commits no OIDC_JOB_WORKFLOW_REFS for $env inventory" >&2; exit 1; }
    [ "$refs_committed" = "$refs_want" ] ||
      { echo "committed OIDC_JOB_WORKFLOW_REFS is '$refs_committed', want '$refs_want'" >&2; exit 1; }
    PLATFORM_DB_ID="$PLATFORM_DB_ID" HOSTS_KV_ID="$HOSTS_KV_ID" GITHUB_REPOSITORY_ID="$GITHUB_REPOSITORY_ID" deploy inventory
    # W8 retired INVENTORY_KEY (OIDC replaced it), but a deploy keeps a Worker's
    # secrets: a staging deploy deletes it, once. Prod's is the user's to delete
    # (#968); prod and verify only still refuse it below.
    if [ -z "$VERIFY_ONLY" ] && [ -z "$UPLOAD" ] && [ "$env" = staging ]; then
      names="$(secret_names oa-$P-inventory)" || exit 1
      if grep -qx INVENTORY_KEY <<< "$names"; then
        cf_send DELETE "/workers/scripts/oa-$P-inventory/secrets/INVENTORY_KEY" "" |
          must "delete oa-$P-inventory INVENTORY_KEY" > /dev/null || exit 1
        echo "oa-$P-inventory: retired INVENTORY_KEY deleted"
      fi
    fi
    S="$(settings oa-$P-inventory)"
    # An upload keeps staging's retired INVENTORY_KEY on the candidate (a
    # version keeps the Worker's secrets); the promote's post-promote step
    # deletes it, so it is not read here. Prod's still stops the run (#968).
    RETIRED_OK=""
    if [ -n "$UPLOAD" ] && [ "$env" = staging ]; then
      RETIRED_OK=1
      S="$(jq -c 'del(.result.bindings[] | select(.name == "INVENTORY_KEY" and .type == "secret_text"))' <<< "$S")"
    fi
    expect "$S" '.result.bindings[] | select(.name == "PLATFORM_DB") | .id' "$PLATFORM_DB_ID" "PLATFORM_DB"
    expect "$S" '.result.bindings[] | select(.name == "HOSTS") | .namespace_id' "$HOSTS_KV_ID" "HOSTS"
    # 6.3: exactly these non-secret bindings, each OIDC value pinned, no secret.
    got="$(jq -r '[.result.bindings[] | select(.type != "secret_text") | .name] | sort | join(",")' <<< "$S")"
    want="HOSTS,OIDC_AUDIENCE,OIDC_ENVIRONMENT,OIDC_JOB_WORKFLOW_REFS,OIDC_REPOSITORY,OIDC_REPOSITORY_ID,PLATFORM_DB"
    [ "$got" = "$want" ] || { echo "bindings: got '$got', want '$want'" >&2; exit 1; }
    oidc() { jq -r --arg n "$1" '[.result.bindings[] | select(.name == $n and .type == "plain_text") | .text] | join(",")' <<< "$S"; }
    [ "$(oidc OIDC_AUDIENCE)" = "https://oa-$P-inventory" ] || { echo "OIDC_AUDIENCE: got '$(oidc OIDC_AUDIENCE)', want 'https://oa-$P-inventory'" >&2; exit 1; }
    [ "$(oidc OIDC_REPOSITORY)" = "$GITHUB_REPOSITORY" ] || { echo "OIDC_REPOSITORY: got '$(oidc OIDC_REPOSITORY)', want '$GITHUB_REPOSITORY'" >&2; exit 1; }
    [ "$(oidc OIDC_REPOSITORY_ID)" = "$GITHUB_REPOSITORY_ID" ] || { echo "OIDC_REPOSITORY_ID: got '$(oidc OIDC_REPOSITORY_ID)', want '$GITHUB_REPOSITORY_ID'" >&2; exit 1; }
    [ "$(oidc OIDC_ENVIRONMENT)" = redline-staging ] || { echo "OIDC_ENVIRONMENT: got '$(oidc OIDC_ENVIRONMENT)', want 'redline-staging'" >&2; exit 1; }
    [ "$(oidc OIDC_JOB_WORKFLOW_REFS)" = "$refs_want" ] ||
      { echo "OIDC_JOB_WORKFLOW_REFS: got '$(oidc OIDC_JOB_WORKFLOW_REFS)', want '$refs_want'" >&2; exit 1; }
    vars_are "$S" inventory
    no_secret_bindings "$S" oa-$P-inventory
    names="$(secret_names oa-$P-inventory)" || exit 1
    [ -z "$RETIRED_OK" ] || names="$(grep -vx INVENTORY_KEY <<< "$names" || true)"
    names="$(tr '\n' ' ' <<< "$names")"
    [ -z "${names// /}" ] || { echo "oa-$P-inventory has secrets '$names'; want none" >&2; exit 1; }
    ;;
  mcp-gateway)
    need GATEWAY_DB_ID; need PLATFORM_DB_ID; need HOSTS_KV_ID; need BROKER_REGISTRY_ID; need WELCOME_FROM; need MAIN_GATEWAY_MIGRATION_LOCK
    dispatcher_pre mcp-gateway
    need_workers oa-$P-provisioner oa-$P-provisioning oa-$P-auth-broker oa-$P-directory-broker oa-$P-billing oa-$P-shared-app
    # The schema first: the gateway never runs on a stale one. mcp-gateway-db.ts
    # applies each pinned file once (a frozen lock, main's pins kept) and reads
    # it back; VERIFY_ONLY passes through and fails while one is pending.
    GATEWAY_DB_ID="$GATEWAY_DB_ID" MAIN_GATEWAY_MIGRATION_LOCK="$MAIN_GATEWAY_MIGRATION_LOCK" \
      node --experimental-strip-types --no-warnings "$root/scripts/ops/mcp-gateway-db.ts" "$env"
    gateway_deploy() {
      GATEWAY_DB_ID="$GATEWAY_DB_ID" PLATFORM_DB_ID="$PLATFORM_DB_ID" HOSTS_KV_ID="$HOSTS_KV_ID" WELCOME_FROM="$WELCOME_FROM" \
        deploy mcp-gateway
    }
    W="oa-$P-mcp-gateway"
    # First-time bootstrap only: create the Worker before secret puts; when it
    # already exists, put secrets first and deploy once with the release tag (#644).
    if [ -z "$VERIFY_ONLY" ] && ! worker_exists "$W"; then
      gateway_deploy
    fi
    have="$(secret_names "$W")"
    # AES-256-GCM token sealing key: generated once when truly absent, never
    # overwritten, never printed.
    if ! grep -qx GATEWAY_TOKEN_KEY <<< "$have" && secret_absent "$W" GATEWAY_TOKEN_KEY; then
      openssl rand -base64 32 | put_secret "$W" mcp-gateway GATEWAY_TOKEN_KEY
    fi
    # The gateway's Ed25519 broker key pair (principal i0000gateway,
    # https://mcp.<zone>). Deferred to post-promote in DEPLOY_MODE=upload so
    # prepare never mutates live broker-registry KV.
    GKEY="install:i0000gateway"
    GATEWAY_REGISTRY_STAGED=""
    rc=0
    kv_get "$BROKER_REGISTRY_ID" "$GKEY" > /dev/null || rc=$?
    [ "$rc" -eq 0 ] || [ "$rc" -eq 3 ] || exit 1
    if [ -z "$VERIFY_ONLY" ] && { [ "$rc" -eq 3 ] || { ! grep -qx GATEWAY_BROKER_KEY <<< "$have" && secret_absent "$W" GATEWAY_BROKER_KEY; }; }; then
      if [ -n "$UPLOAD" ]; then
        : > "$VERSIONS_DIR/mcp-gateway.broker-key.gateway.pending"
        GATEWAY_REGISTRY_STAGED=1
        echo "$W: broker key pair ($GKEY / GATEWAY_BROKER_KEY) deferred to post-promote"
      else
        write_broker_key_pair "$W" "$GKEY" GATEWAY_BROKER_KEY i0000gateway "https://mcp.$ZONE" mcp-gateway
      fi
    fi
    gateway_deploy
    S="$(settings "$W")"
    expect "$S" '.result.bindings[] | select(.name == "GATEWAY_DB") | .id' "$GATEWAY_DB_ID" "GATEWAY_DB"
    expect "$S" '.result.bindings[] | select(.name == "PLATFORM_DB") | .id' "$PLATFORM_DB_ID" "PLATFORM_DB"
    expect "$S" '.result.bindings[] | select(.name == "HOSTS") | .namespace_id' "$HOSTS_KV_ID" "HOSTS"
    dispatcher_bound "$S"
    expect "$S" '.result.bindings[] | select(.name == "WELCOME_EMAIL") | .type' send_email "WELCOME_EMAIL"
    shared_service "$S" SHARED_APP shared-app SharedGateway
    service_bound "$S" TENANT_CONFIG "oa-$P-provisioner" TenantConfigService
    service_bound "$S" MEMBER_HASH "oa-$P-provisioner" GatewayMemberHash
    service_bound "$S" AUTH_BROKER "oa-$P-auth-broker"
    service_bound "$S" DIRECTORY_BROKER "oa-$P-directory-broker"
    service_bound "$S" BILLING "oa-$P-billing"
    service_bound "$S" LOGIN "oa-$P-provisioning" LoginChangeGate
    service_bound "$S" MEMBERS "oa-$P-provisioning" MemberLookup
    want="$(committed mcp-gateway ratelimits | jq -c .)" || want=""
    [ -n "$want" ] || { echo "can't read mcp-gateway's committed rate limits" >&2; exit 1; }
    got="$(jq -c '[.result.bindings[] | select(.type == "ratelimit") | {name, namespace_id: (.namespace_id | tostring), limit: .simple.limit, period: .simple.period}] | sort_by(.name)' <<< "$S")"
    [ "$got" = "$want" ] || { echo "rate limits: got $got, want $want" >&2; exit 1; }
    names_are "$S" "$(jq -r --arg d "${DISPATCH_BINDING:+DISPATCHER}" --arg sh "${SHARED:+SHARED_APP}" '([.[].name, "AUTH_BROKER", "BILLING", "DIRECTORY_BROKER", "GATEWAY_DB", "HOSTS", "LOGIN", "MEMBERS", "MEMBER_HASH", "PLATFORM_DB", "TENANT_CONFIG", "WELCOME_EMAIL"] + (if $d == "" then [] else [$d] end) + (if $sh == "" then [] else [$sh] end)) | sort | join(",")' <<< "$want")"
    vars_are "$S" mcp-gateway
    observability_is "$S" mcp-gateway
    raw="$(secret_names "$W")"
    # Optional directory verification secrets (set out-of-band when verifying
    # OpenAI / Google connector domains) are permitted without being required.
    names="$(grep -vxe GOOGLE_CONNECTED_APPS_CHALLENGE -e OPENAI_APPS_CHALLENGE -e '' <<< "$raw" | LC_ALL=C sort | tr '\n' ' ' || true)"
    want_names="GATEWAY_BROKER_KEY GATEWAY_TOKEN_KEY "
    if [ -n "$GATEWAY_REGISTRY_STAGED" ]; then
      names="${names/GATEWAY_BROKER_KEY /}"
      want_names="${want_names/GATEWAY_BROKER_KEY /}"
    fi
    [ "$names" = "$want_names" ] || { echo "$W secrets are '$names'; want '${want_names% }'" >&2; exit 1; }
    if [ -z "$GATEWAY_REGISTRY_STAGED" ]; then
      rc=0
      entry="$(kv_get "$BROKER_REGISTRY_ID" "$GKEY")" || rc=$?
      [ "$rc" -eq 0 ] || { [ "$rc" -eq 3 ] && echo "$GKEY is not in oa-$P-broker-registry" >&2; exit 1; }
      ok="$(jq -r --arg o "https://mcp.$ZONE" '.installId == "i0000gateway" and .origin == $o and .domains == [] and (.keys | length) >= 1
        and all(.keys[]; (.kid | type) == "string" and (.x | type) == "string") and (.disabled // false) == false' <<< "$entry" 2> /dev/null)" || ok=""
      [ "$ok" = true ] || { echo "$GKEY in oa-$P-broker-registry is not the gateway entry" >&2; exit 1; }
    fi
    ;;
  *)
    echo "unknown target: $target" >&2
    exit 2
    ;;
esac
if [ -n "$VERIFY_ONLY" ]; then
  echo "$env $target: verified (verify only)"
elif [ -n "$UPLOAD" ]; then
  # The target's one result for the promote: the id of the version it verified.
  if [ -n "$CANDIDATE_ID" ]; then printf '%s' "$CANDIDATE_ID" > "$VERSIONS_DIR/$target"; fi
  echo "$env $target: uploaded and verified"
else
  echo "$env $target: deployed and verified"
fi
