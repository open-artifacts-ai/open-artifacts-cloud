#!/usr/bin/env bash
# Deploys one env of a platform Worker (docs/ops/hosted.md). The app must be in
# the allowlist below. Runs from the app's dir, fills this env's placeholders
# from environment variables into the gitignored wrangler.deploy.jsonc, refuses
# if any placeholder but the other env's is left, then runs `wrangler deploy --env <env>` with
# that copy: never a positional entry, never --name. The copy is removed on
# exit. Values are never echoed. DEPLOY_TAG (the release, vX.Y.Z) goes to
# wrangler as --tag, which Cloudflare keeps as the version's "workers/tag"
# annotation (scripts/ci/platform-tags.sh reads it back); in CI it is required.
# Usage: [DEPLOY_TAG=vX.Y.Z] <PLACEHOLDER VARS> scripts/ops/deploy-platform-worker.sh <app> staging|prod
#   auth-broker: BROKER_REGISTRY_ID=<32 hex> [GOOGLE_CLIENT_ID_PROD=<client id>, prod]
#   directory-broker: DIRECTORY_REGISTRY_ID=<32 hex> [GOOGLE_DIRECTORY_CLIENT_ID_PROD=<client id>, prod]
#   billing: BILLING_DB_ID=<D1 uuid> BROKER_REGISTRY_ID=<32 hex>
#            STRIPE_PRICE_TEAM=<price_...> STRIPE_PRICE_BUSINESS=<price_...>
#            STRIPE_PRICE_SOLO_MONTHLY=<price_...> STRIPE_PRICE_SOLO_YEARLY=<price_...>
#            [STRIPE_PRICE_TEAM_YEARLY=<price_...> STRIPE_PRICE_BUSINESS_YEARLY=<price_...>]
#   dispatch: HOSTS_KV_ID=<32 hex>
#   mcp-gateway: GATEWAY_DB_ID=<D1 uuid> PLATFORM_DB_ID=<D1 uuid> HOSTS_KV_ID=<32 hex> WELCOME_FROM=<address>
#   scheduler: PLATFORM_DB_ID=<uuid> EMAIL_ZONE_TAGS=<32 hex>[,...] (at most 10) EMAIL_DAILY_LIMIT=<1-9 digits>
#              ALERT_TO=<address> ALERT_FROM=<address> SIGNUP_DAILY_CAP=<1-9999>
#              SIGNUPS_ENABLED (as the provisioner's): filled where the config holds
#              them (#915), and then all of them plus ALERT_EMAIL's destination
#   inventory: PLATFORM_DB_ID=<uuid> HOSTS_KV_ID=<32 hex> GITHUB_REPOSITORY_ID=<digits>
#   provisioner: SIGNUP_DAILY_CAP=<1-9999> SIGNUPS_ENABLED=false (staging also test-users;
#   true only with ALLOW_SIGNUPS=1)
#                WELCOME_FROM=<address> CLOUDFLARE_ACCOUNT_ID=<32 hex> SECRETS_STORE_ID=<32 hex>
#                PLATFORM_DB_ID=<uuid>
#   provisioning: PLATFORM_DB_ID=<uuid> PROVISIONING_OAUTH_KV_ID=<32 hex> SIGNUP_DAILY_CAP=<1-9999>
#                 GITHUB_REPOSITORY_ID=<digits> (the OIDC principal; only staging's
#                 block has one), and the admin build's dist-assets/index.html
#                 (deploy-hosted-platform.sh builds it first)
# Only the provisioner may bind the provision token (oa-<p>-provision-token),
# and it binds no other secret.
#
# WRANGLER_MODE (cloud #732, prepare every Worker, then promote):
#   (unset)   wrangler deploy, as above
#   upload    wrangler versions upload: a version that serves no traffic.
#             Needs DEPLOY_TAG, RELEASE_NONCE (the version's message is
#             "<DEPLOY_TAG> <RELEASE_NONCE>") and VERSION_OUT (a file: the
#             version id, read from wrangler's output file, never from stdout).
#             SECRETS_FILE (optional, an existing JSON file of secret names and
#             values) goes to --secrets-file; its content is never read here.
#             The filled config is kept as wrangler.promote.jsonc for the promote.
#   promote   wrangler versions deploy $VERSION_ID@100% --yes, then wrangler
#             triggers deploy, both from the kept wrangler.promote.jsonc
#   rollback  wrangler versions deploy $VERSION_ID@100% --yes only
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <app> staging|prod" >&2
  exit 2
fi
app="$1"
env="$2"
case "$env" in
  staging) up=STAGING; other=PROD ;;
  prod) up=PROD; other=STAGING ;;
  *)
    echo "env must be staging or prod" >&2
    exit 2
    ;;
esac

mode="${WRANGLER_MODE:-}"
case "$mode" in
  "" | upload | promote | rollback) ;;
  *) echo "WRANGLER_MODE must be upload, promote or rollback" >&2; exit 2 ;;
esac

# Production mcp-gateway stays gated behind prod.json's mcp_gateway_deploy
# switch (exported as PROD_MCP_GATEWAY_DEPLOY=on). Rollback stays allowed so
# recovery never depends on the deploy switch.
if [ "$app" = mcp-gateway ] && [ "$env" = prod ] && [ "$mode" != rollback ] && [ "${PROD_MCP_GATEWAY_DEPLOY:-}" != on ]; then
  echo "oa-p-mcp-gateway: mcp_gateway_deploy is off in .github/hosted/prod.json; refusing prod ${mode:-deploy}" >&2
  exit 1
fi

# The release tag each deployed version carries. In CI it is required (fail
# closed); outside CI it is optional, and checked when given.
tag_args=()
if [ "${GITHUB_ACTIONS:-}" = true ] || [ -n "${DEPLOY_TAG:-}" ]; then
  [[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    { echo "DEPLOY_TAG must be a stable vX.Y.Z release tag" >&2; exit 2; }
  tag_args=(--tag "$DEPLOY_TAG")
fi

hex32='^[0-9a-f]{32}$'
google_id='^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$'
uuid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
zones='^[0-9a-f]{32}(,[0-9a-f]{32}){0,9}$'
limit='^[1-9][0-9]{0,8}$'
# The signups admitted per UTC day: 1 to 9999, no leading zero.
cap='^[1-9][0-9]{0,3}$'
# The signups gate: false; staging also test-users (design v7 7). true opens
# self-serve, which waits until after M1: it needs ALLOW_SIGNUPS=1 (a change the
# Manager approves), so a deploy can't admit real signups into stub Workflow steps.
# invite (#2096) opens self-serve to the allow list, so it needs it too, or
# ALLOW_INVITE=1 (the prod deploy's allowance), which admits invite and never true.
if [ "${ALLOW_SIGNUPS:-}" = 1 ]; then on='true|invite|'; elif [ "${ALLOW_INVITE:-}" = 1 ]; then on='invite|'; else on=''; fi
if [ "$env" = staging ]; then onoff="^(${on}false|test-users)\$"; else onoff="^(${on}false)\$"; fi
price='^price_[A-Za-z0-9]{1,255}$'
# One plain address: no slash, ampersand, backslash, quote, comma or space, so
# it can't carry sed syntax or read as a list or display name.
email='^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})+$'
# A GitHub repository id: digits, no leading zero.
repo_id='^[1-9][0-9]{0,19}$'

# The allowlist: app -> dir, plus the placeholders filled below.
case "$app" in
  auth-broker) dir=apps/auth-broker ;;
  directory-broker) dir=apps/directory-broker ;;
  dispatch) dir=apps/dispatch ;;
  mcp-gateway) dir=apps/mcp-gateway ;;
  scheduler) dir=apps/scheduler ;;
  inventory) dir=apps/inventory ;;
  provisioner) dir=apps/provisioner ;;
  provisioning) dir=apps/provisioning ;;
  billing) dir=apps/billing ;;
  *)
    echo "unknown app: not in the allowlist" >&2
    exit 2
    ;;
esac

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here/../../$dir"

# A transient "fetch failed" from wrangler is retried once, after
# WRANGLER_RETRY_SLEEP seconds (default 5); any other failure fails at once.
# The output still reaches the log (tee) and stays on its own stream.
nap="${WRANGLER_RETRY_SLEEP:-5}"
[[ "$nap" =~ ^[0-9]{1,2}$ ]] || { echo "WRANGLER_RETRY_SLEEP must be 0-99 seconds" >&2; exit 2; }
outf="$(mktemp)"
promote_copy=wrangler.promote.jsonc
copy=wrangler.deploy.jsonc
trap 'command rm -f "$copy" "$copy.bak" "$outf"' EXIT
# run_wrangler <wrangler args...>: one wrangler call, retried once on "fetch failed".
run_wrangler() {
  local rc=0
  pnpm exec wrangler "$@" 2>&1 | tee "$outf" || rc=$?
  [ "$rc" -ne 0 ] || return 0
  grep -q "fetch failed" "$outf" || return 1
  echo "wrangler printed \"fetch failed\"; retrying once in ${nap}s" >&2
  sleep "$nap"
  rc=0
  pnpm exec wrangler "$@" 2>&1 | tee "$outf" || rc=$?
  return "$rc"
}

# promote and rollback: no fill, no bundle. Promote uses the config the upload
# filled and kept, so the version that is promoted is the one that was verified.
# Rollback uses the kept config when present, or synthesizes a minimal rollback
# config with only the Worker's name for this env so rollback never depends on
# a prior upload artifact surviving across retry attempts.
if [ "$mode" = promote ] || [ "$mode" = rollback ]; then
  [[ "${VERSION_ID:-}" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
    { echo "VERSION_ID must be a version uuid" >&2; exit 2; }
  [[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    { echo "DEPLOY_TAG must be a stable vX.Y.Z release tag" >&2; exit 2; }
  if [ "$mode" = promote ]; then
    [ -f "$promote_copy" ] ||
      { echo "$dir has no prepared config ($promote_copy): upload first" >&2; exit 1; }
    cfg="$promote_copy"
  elif [ -f "$promote_copy" ]; then
    cfg="$promote_copy"
  else
    p="${env:0:1}"
    printf '{"compatibility_date":"2026-10-01","env":{"%s":{"name":"oa-%s-%s"}}}\n' "$env" "$p" "$app" > "$copy"
    cfg="$copy"
  fi
  run_wrangler versions deploy "$VERSION_ID@100%" -c "$cfg" --env "$env" --yes --message "$DEPLOY_TAG $mode" || exit 1
  if [ "$mode" = promote ]; then
    run_wrangler triggers deploy -c "$cfg" --env "$env" || exit 1
  fi
  exit 0
fi
if [ "$mode" = upload ]; then
  [ -n "${DEPLOY_TAG:-}" ] || { echo "DEPLOY_TAG is required for an upload" >&2; exit 2; }
  [ -n "${RELEASE_NONCE:-}" ] || { echo "RELEASE_NONCE is required for an upload" >&2; exit 2; }
  [[ "$RELEASE_NONCE" =~ ^[A-Za-z0-9._-]{1,60}$ ]] || { echo "RELEASE_NONCE is malformed" >&2; exit 2; }
  [ -n "${VERSION_OUT:-}" ] || { echo "VERSION_OUT is required for an upload" >&2; exit 2; }
  # A kept config from an earlier run must never stand in for this upload's.
  command rm -f "$promote_copy"
fi

# fill <placeholder> <value> <regex>: the value must match, so it can't carry sed syntax.
fill() {
  if ! [[ "$2" =~ $3 ]]; then
    echo "value for {{$1}} is missing or malformed" >&2
    exit 1
  fi
  sed -i.bak "s/{{$1}}/$2/g" "$copy"
  command rm -f "$copy.bak"
}

# fill_opt <placeholder> <value>: like fill for a price id, but unset means empty.
fill_opt() {
  if [ -z "$2" ]; then
    sed -i.bak "s/{{$1}}//g" "$copy"
    command rm -f "$copy.bak"
  else
    fill "$1" "$2" "$price"
  fi
}

# The App is a separate target. Before its first bootstrap
# the platform deploy still publishes the new private entrypoints.
if [ "${SHARED_RUNTIME_STAGE:-0}" != 1 ] && grep -q '"SHARED_' wrangler.jsonc; then
  node --experimental-strip-types --no-warnings "$here/wrangler-env.ts" wrangler.jsonc "$env" dedicated > "$copy"
else
  cp wrangler.jsonc "$copy"
fi
# open-artifacts#2641: DOCS_PREVIEW opens doc creation and is staging only. A
# prod deploy refuses a config (or the prod constants file) that mentions it,
# and one it cannot parse, before anything is filled.
if [ "$env" = prod ]; then
  node --experimental-strip-types --no-warnings "$here/wrangler-env.ts" wrangler.jsonc prod docs-preview > /dev/null ||
    { echo "$dir/wrangler.jsonc: DOCS_PREVIEW is staging only; refusing a prod deploy" >&2; exit 1; }
  if grep -qs DOCS_PREVIEW "$here/../../.github/hosted/prod.json"; then
    echo ".github/hosted/prod.json: DOCS_PREVIEW is staging only; refusing a prod deploy" >&2
    exit 1
  fi
fi
case "$app" in
  auth-broker)
    fill "BROKER_REGISTRY_ID_${up}" "${BROKER_REGISTRY_ID:-}" "$hex32"
    # Prod's client id is a placeholder until a prod client exists: left
    # unset, the check below refuses.
    if [ "$env" = prod ] && [ -n "${GOOGLE_CLIENT_ID_PROD:-}" ]; then
      fill GOOGLE_CLIENT_ID_PROD "$GOOGLE_CLIENT_ID_PROD" "$google_id"
    fi
    ;;
  directory-broker)
    fill "DIRECTORY_REGISTRY_ID_${up}" "${DIRECTORY_REGISTRY_ID:-}" "$hex32"
    # Same as the auth broker: no prod Directory client yet, so unset refuses.
    if [ "$env" = prod ] && [ -n "${GOOGLE_DIRECTORY_CLIENT_ID_PROD:-}" ]; then
      fill GOOGLE_DIRECTORY_CLIENT_ID_PROD "$GOOGLE_DIRECTORY_CLIENT_ID_PROD" "$google_id"
    fi
    ;;
  billing)
    # The id of this env's D1 oa-<p>-billing.
    fill "BILLING_DB_ID_${up}" "${BILLING_DB_ID:-}" "$uuid"
    # The auth broker's registry namespace (read-only here): same variable,
    # same id as the auth-broker deploy.
    fill "BROKER_REGISTRY_ID_${up}" "${BROKER_REGISTRY_ID:-}" "$hex32"
    # This env's Stripe test-mode price per paid plan (/checkout).
    fill "STRIPE_PRICE_TEAM_${up}" "${STRIPE_PRICE_TEAM:-}" "$price"
    fill "STRIPE_PRICE_BUSINESS_${up}" "${STRIPE_PRICE_BUSINESS:-}" "$price"
    # Solo's two prices (#1568 / Offer v2 #1014), one per billing interval.
    fill "STRIPE_PRICE_SOLO_MONTHLY_${up}" "${STRIPE_PRICE_SOLO_MONTHLY:-}" "$price"
    fill "STRIPE_PRICE_SOLO_YEARLY_${up}" "${STRIPE_PRICE_SOLO_YEARLY:-}" "$price"
    # Optional grandfathered legacy $1/mo and $10/yr Solo price IDs for Offer v2 rollout (#1014).
    fill_opt "STRIPE_PRICE_SOLO_MONTHLY_LEGACY_${up}" "${STRIPE_PRICE_SOLO_MONTHLY_LEGACY:-}"
    fill_opt "STRIPE_PRICE_SOLO_YEARLY_LEGACY_${up}" "${STRIPE_PRICE_SOLO_YEARLY_LEGACY:-}"
    # The per-creator yearly Team and Business prices: optional until made
    # (scripts/ops/stripe-prices.ts); unset deploys them empty.
    fill_opt "STRIPE_PRICE_TEAM_YEARLY_${up}" "${STRIPE_PRICE_TEAM_YEARLY:-}"
    fill_opt "STRIPE_PRICE_BUSINESS_YEARLY_${up}" "${STRIPE_PRICE_BUSINESS_YEARLY:-}"
    # Legacy hosted AI prepaid credit top-up packs ($5 / $20, open-artifacts#5212): optional.
    fill_opt "STRIPE_PRICE_AI_TOPUP_5_${up}" "${STRIPE_PRICE_AI_TOPUP_5:-}"
    fill_opt "STRIPE_PRICE_AI_TOPUP_20_${up}" "${STRIPE_PRICE_AI_TOPUP_20:-}"
    # Offer v2 hosted AI prepaid rollover credit packs ($10 / $24, #1014): optional until made.
    fill_opt "STRIPE_PRICE_AI_TOPUP_10_${up}" "${STRIPE_PRICE_AI_TOPUP_10:-}"
    fill_opt "STRIPE_PRICE_AI_TOPUP_24_${up}" "${STRIPE_PRICE_AI_TOPUP_24:-}"
    # The Customer Portal configuration (bpc_...): optional; unset deploys it
    # empty and billing uses Stripe's default portal.
    if [ -z "${STRIPE_PORTAL_CONFIG:-}" ]; then
      sed -i.bak "s/{{STRIPE_PORTAL_CONFIG_${up}}}//g" "$copy"
      command rm -f "$copy.bak"
    else
      fill "STRIPE_PORTAL_CONFIG_${up}" "$STRIPE_PORTAL_CONFIG" '^bpc_[A-Za-z0-9]{1,255}$'
    fi
    # Its D1 migrations are pinned once deployed: the lock must be frozen and
    # match every file (MIGRATION_LOCK overrides the lock path, tests only).
    node ../../scripts/ops/check-migration-lock.mjs migrations "${MIGRATION_LOCK:-migration-lock.json}"
    ;;
  dispatch)
    fill "HOSTS_KV_ID_${up}" "${HOSTS_KV_ID:-}" "$hex32"
    ;;
  mcp-gateway)
    fill "GATEWAY_DB_ID_${up}" "${GATEWAY_DB_ID:-}" "$uuid"
    fill "PLATFORM_DB_ID_${up}" "${PLATFORM_DB_ID:-}" "$uuid"
    fill "HOSTS_KV_ID_${up}" "${HOSTS_KV_ID:-}" "$hex32"
    fill "WELCOME_FROM_${up}" "${WELCOME_FROM:-}" "$email"
    # Its D1 migrations are pinned once deployed: the lock must be frozen and
    # match every file (MIGRATION_LOCK overrides the lock path, tests only).
    node ../../scripts/ops/check-migration-lock.mjs migrations "${MIGRATION_LOCK:-migration-lock.json}"
    ;;
  scheduler)
    fill "PLATFORM_DB_ID_${up}" "${PLATFORM_DB_ID:-}" "$uuid"
    fill "EMAIL_ZONE_TAG_${up}" "${EMAIL_ZONE_TAGS:-}" "$zones"
    fill "EMAIL_DAILY_LIMIT_${up}" "${EMAIL_DAILY_LIMIT:-}" "$limit"
    # The alerts (design v7 4.8): the vars and ALERT_EMAIL's pinned
    # destination share {{ALERT_TO_<ENV>}}. Before #915 the config holds none
    # of them and these fills only check the values; a config that holds some
    # but not all of this env's placeholders is refused here, before wrangler,
    # so no scheduler deploys half pinned.
    node --experimental-strip-types --no-warnings "$here/wrangler-env.ts" wrangler.jsonc "$env" alert-pins > /dev/null ||
      { echo "apps/scheduler/wrangler.jsonc doesn't pin the $env alerts; refusing" >&2; exit 1; }
    fill "ALERT_TO_${up}" "${ALERT_TO:-}" "$email"
    fill "ALERT_FROM_${up}" "${ALERT_FROM:-}" "$email"
    fill "SIGNUP_DAILY_CAP_${up}" "${SIGNUP_DAILY_CAP:-}" "$cap"
    fill "SIGNUPS_ENABLED_${up}" "${SIGNUPS_ENABLED:-}" "$onoff"
    ;;
  inventory)
    fill "PLATFORM_DB_ID_${up}" "${PLATFORM_DB_ID:-}" "$uuid"
    fill "HOSTS_KV_ID_${up}" "${HOSTS_KV_ID:-}" "$hex32"
    # The OIDC principal's repository (design v7 6.3).
    fill "GITHUB_REPOSITORY_ID_${up}" "${GITHUB_REPOSITORY_ID:-}" "$repo_id"
    ;;
  provisioner)
    if [ "${SHARED_RUNTIME_STAGE:-0}" = 1 ]; then
      fill "HOSTS_KV_ID_${up}" "${HOSTS_KV_ID:-}" "$hex32"
      fill "BROKER_REGISTRY_ID_${up}" "${BROKER_REGISTRY_ID:-}" "$hex32"
      fill "DIRECTORY_REGISTRY_ID_${up}" "${DIRECTORY_REGISTRY_ID:-}" "$hex32"
    fi
    fill "SIGNUP_DAILY_CAP_${up}" "${SIGNUP_DAILY_CAP:-}" "$cap"
    # Closed: each signup is acked and its row stays pending.
    fill "SIGNUPS_ENABLED_${up}" "${SIGNUPS_ENABLED:-}" "$onoff"
    # Only when this tag's config declares it (an older tag has no approval email).
    if grep -q -E 'WELCOME_FROM|WELCOME_EMAIL' wrangler.jsonc; then
      fill "WELCOME_FROM_${up}" "${WELCOME_FROM:-}" "$email"
    fi
    # The account wrangler deploys to is the one the Workflows provision in.
    fill "ACCOUNT_ID_${up}" "${CLOUDFLARE_ACCOUNT_ID:-}" "$hex32"
    fill "SECRETS_STORE_ID_${up}" "${SECRETS_STORE_ID:-}" "$hex32"
    fill "PLATFORM_DB_ID_${up}" "${PLATFORM_DB_ID:-}" "$uuid"
    # Optional custom subdomains rollout switch (cloud #1090): "on", "off", or unset/empty (off).
    if grep -q "{{CUSTOM_DOMAINS_DEPLOY_${up}}}" wrangler.jsonc; then
      if [ -z "${CUSTOM_DOMAINS_DEPLOY:-}" ]; then
        sed -i.bak "s/{{CUSTOM_DOMAINS_DEPLOY_${up}}}//g" "$copy"
        command rm -f "$copy.bak"
      else
        fill "CUSTOM_DOMAINS_DEPLOY_${up}" "$CUSTOM_DOMAINS_DEPLOY" '^(on|off)$'
      fi
    fi
    ;;
  provisioning)
    fill "PLATFORM_DB_ID_${up}" "${PLATFORM_DB_ID:-}" "$uuid"
    fill "PROVISIONING_OAUTH_KV_ID_${up}" "${PROVISIONING_OAUTH_KV_ID:-}" "$hex32"
    # The API's per-day signup cap, the provisioner's value (#893).
    fill "SIGNUP_DAILY_CAP_${up}" "${SIGNUP_DAILY_CAP:-}" "$cap"
    # Both envs' gate is the env's committed constant (prod.json, staging.json).
    fill "SIGNUPS_ENABLED_${up}" "${SIGNUPS_ENABLED:-}" "$onoff"
    # The approval email's sender (#2096), the provisioner's value.
    # Only when this tag's config declares it (an older tag has no approval email).
    if grep -q -E 'WELCOME_FROM|WELCOME_EMAIL' wrangler.jsonc; then
      fill "WELCOME_FROM_${up}" "${WELCOME_FROM:-}" "$email"
    fi
    # Only staging has the OIDC principal (4.4); prod's block names no
    # repository, but the value is checked either way.
    fill "GITHUB_REPOSITORY_ID_${up}" "${GITHUB_REPOSITORY_ID:-}" "$repo_id"
    # The install registry, read-only (#2520): only when this env's block
    # declares it (staging first; an older tag has none).
    if grep -q "{{BROKER_REGISTRY_ID_${up}}}" wrangler.jsonc; then
      fill "BROKER_REGISTRY_ID_${up}" "${BROKER_REGISTRY_ID:-}" "$hex32"
    fi
    # Optional custom subdomains rollout switch (cloud #1090): "on", "off", or unset/empty (off).
    if grep -q "{{CUSTOM_DOMAINS_DEPLOY_${up}}}" wrangler.jsonc; then
      if [ -z "${CUSTOM_DOMAINS_DEPLOY:-}" ]; then
        sed -i.bak "s/{{CUSTOM_DOMAINS_DEPLOY_${up}}}//g" "$copy"
        command rm -f "$copy.bak"
      else
        fill "CUSTOM_DOMAINS_DEPLOY_${up}" "$CUSTOM_DOMAINS_DEPLOY" '^(on|off)$'
      fi
    fi
    ;;
esac

# The provision token: bound by the provisioner and no other Worker. The
# provisioner binds exactly its two (one per env) and no other secret.
if [ "$app" = provisioner ]; then
  names=$(grep -Eo '"secret_name"[[:space:]]*:[[:space:]]*"[^"]*"' "$copy" | sed -E 's/.*"([^"]*)"$/\1/' | LC_ALL=C sort)
  if [ "$names" != "$(printf 'oa-p-provision-token\noa-s-provision-token')" ] ||
    [ "$(grep -c 'secret_name' "$copy")" -ne 2 ]; then
    echo "the provisioner may bind only oa-s-provision-token and oa-p-provision-token, once each, and no other secret" >&2
    exit 1
  fi
  # Each env block binds its own env's token, so a swapped pair is refused. A
  # line opening "staging": { or "prod": { starts that block.
  p=${env:0:1}
  bound=$(awk '
    match($0, /"(staging|prod)"[[:space:]]*:[[:space:]]*[{]/) {
      cur = substr($0, RSTART + 1, RLENGTH); sub(/".*/, "", cur)
    }
    {
      s = $0
      while (match(s, /"secret_name"[[:space:]]*:[[:space:]]*"[^"]*"/)) {
        n = substr(s, RSTART, RLENGTH); sub(/"$/, "", n); sub(/.*"/, "", n)
        print cur ":" n
        s = substr(s, RSTART + RLENGTH)
      }
    }' "$copy")
  if ! grep -qx "${env}:oa-${p}-provision-token" <<< "$bound"; then
    echo "the provisioner's ${env} block must bind oa-${p}-provision-token" >&2
    exit 1
  fi
elif grep -q 'provision-token' "$copy"; then
  echo "only the provisioner may bind the provision token (oa-<p>-provision-token)" >&2
  exit 1
fi

# Fail closed: no placeholder may remain but the other env's (comments
# included, so the check needs no JSONC parser).
left=$(grep -Eo '\{\{[A-Z][A-Z0-9_]*\}\}' "$copy" | grep -Ev "_${other}\}\}$" | sort -u || true)
if [ -n "$left" ]; then
  echo "a placeholder is still unfilled in $copy:" >&2
  printf '%s\n' "$left" >&2
  exit 1
fi

# The provisioning Worker serves the admin build as ASSETS: never deploy
# without it (deploy-hosted-platform.sh runs the build first).
if [ "$app" = provisioning ] && [ ! -f dist-assets/index.html ]; then
  echo "$dir/dist-assets/index.html is missing: build @oa/admin... and @oa/provisioning... first" >&2
  exit 1
fi

if [ "$mode" = upload ]; then
  wout="$(mktemp)"
  trap 'command rm -f "$copy" "$copy.bak" "$outf" "$wout"' EXIT
  secrets_args=()
  if [ -n "${SECRETS_FILE:-}" ] && [ -f "$SECRETS_FILE" ]; then secrets_args=(--secrets-file "$SECRETS_FILE"); fi
  upload() {
    : > "$wout"
    WRANGLER_OUTPUT_FILE_PATH="$wout" run_wrangler versions upload -c "$copy" --env "$env" --tag "$DEPLOY_TAG" \
      --message "$DEPLOY_TAG $RELEASE_NONCE" ${secrets_args[@]+"${secrets_args[@]}"}
  }
  upload
  # The id is wrangler's own record, not its stdout.
  vid="$(jq -rs '[.[] | select(.type == "version-upload") | .version_id] | last // ""' "$wout" 2> /dev/null || true)"
  [[ "$vid" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
    { echo "wrangler wrote no version id (a version-upload record) to its output file" >&2; exit 1; }
  # Kept for the promote: this exact filled config (ids, no secrets).
  cp "$copy" "$promote_copy"
  printf '%s' "$vid" > "$VERSION_OUT"
  exit 0
fi

deploy() {
  # bash 3.2 (macOS) treats an empty "${a[@]}" as unset under set -u.
  run_wrangler deploy -c "$copy" --env "$env" ${tag_args[@]+"${tag_args[@]}"}
}
deploy
