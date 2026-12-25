#!/usr/bin/env bash
# One-time bootstrap for the central MCP gateway Worker
# (oa-s-mcp-gateway on staging, oa-p-mcp-gateway on prod; cloud #849 / #867 / #868).
#
# Steps (idempotent):
#   1. Verify env (staging|prod), matching DEPLOY_ENVIRONMENT
#      (hosted-staging-deploy or hosted-prod-deploy), PROD_MCP_GATEWAY_DEPLOY=on
#      for prod, DEPLOY_TAG=vX.Y.Z, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID,
#      EMAIL_ZONE, WELCOME_FROM, and the env's deploy token identity.
#   2. Build @oa/provision so workspace packages bundle cleanly.
#   3. Ensure the D1 database oa-<p>-mcp-gateway exists (create if absent;
#      refuse on duplicates or API errors).
#   4. Resolve platform + gateway resource IDs (hosted-resource-ids.sh <env>
#      with TARGETS=platform-db,mcp-gateway).
#   5. Deploy and verify oa-<p>-mcp-gateway via deploy-hosted-platform.sh <env>
#      mcp-gateway (applies D1 migrations, generates GATEWAY_TOKEN_KEY and
#      GATEWAY_BROKER_KEY + install:i0000gateway if absent, verifies bindings,
#      vars, observability=false, and exact secrets).
#   6. Verify oa-<p>-mcp-gateway reports 100% serving DEPLOY_TAG via
#      worker-tag.sh before exposing any route.
#   7. Apply ONLY the mcp.<app_zone>/* -> oa-<p>-mcp-gateway route via
#      hosted-zones.sh <env> apply-mcp-gateway (fails closed on 10007 or
#      missing/wrong route on positive readback, and leaves unrelated zone
#      settings, DNS, content zone, and routes untouched).
#
# Usage: scripts/ops/bootstrap-mcp-gateway.sh staging|prod
set -euo pipefail

[ "$#" -eq 1 ] || { echo "usage: $0 staging|prod" >&2; exit 2; }
ENV="$1"
case "$ENV" in
  staging)
    P=s
    WANT_DEPLOY_ENV=hosted-staging-deploy
    ;;
  prod)
    P=p
    WANT_DEPLOY_ENV=hosted-prod-deploy
    ;;
  *)
    echo "usage: $0 staging|prod" >&2
    exit 2
    ;;
esac
[ "${DEPLOY_ENVIRONMENT:-}" = "$WANT_DEPLOY_ENV" ] || { echo "requires DEPLOY_ENVIRONMENT=$WANT_DEPLOY_ENV" >&2; exit 2; }
if [ "$ENV" = prod ] && [ "${PROD_MCP_GATEWAY_DEPLOY:-}" != on ]; then
  echo "oa-p-mcp-gateway: mcp_gateway_deploy is off in .github/hosted/prod.json; refusing prod bootstrap" >&2
  exit 1
fi
[[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "DEPLOY_TAG must be a stable vX.Y.Z release tag" >&2; exit 2; }
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
[[ "$CLOUDFLARE_ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]] || { echo "CLOUDFLARE_ACCOUNT_ID must be 32 hex" >&2; exit 2; }
: "${EMAIL_ZONE:?EMAIL_ZONE is required}"
: "${WELCOME_FROM:?WELCOME_FROM is required}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# shellcheck source=scripts/ci/hosted-cf.sh
. "$ROOT/scripts/ci/hosted-cf.sh"
ACCT="/accounts/$CLOUDFLARE_ACCOUNT_ID"
DB_NAME="oa-$P-mcp-gateway"
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

bash "$ROOT/scripts/ci/deploy-token-identity.sh" "$ENV" "$ROOT/.github/hosted"
pnpm --filter @oa/provision build

# Ensure D1 oa-<p>-mcp-gateway exists (idempotent: reuse if exactly 1, create if 0).
d1="$(list_all "$ACCT/d1/database?" 100 "list D1 databases (for $DB_NAME)")" || exit 1
count="$(jq -r --arg n "$DB_NAME" '[.[] | select(.name == $n)] | length' <<< "$d1")"
if [ "$count" -eq 0 ]; then
  created="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -X POST -H 'content-type: application/json' \
      --data-binary "$(jq -nc --arg n "$DB_NAME" '{name: $n}')" \
      "https://api.cloudflare.com/client/v4$ACCT/d1/database")"
  if [ "$(jq -r '.success' <<< "$created" 2> /dev/null)" != true ]; then
    echo "create D1 database $DB_NAME failed: $(jq -c '.errors' <<< "$created" 2> /dev/null || echo 'unparsable response')" >&2
    exit 1
  fi
  new_id="$(jq -r '.result.uuid // ""' <<< "$created")"
  [[ "$new_id" =~ $UUID_RE ]] || { echo "create D1 database $DB_NAME returned invalid uuid" >&2; exit 1; }
  echo "D1 database $DB_NAME created: $new_id"
elif [ "$count" -eq 1 ]; then
  echo "D1 database $DB_NAME already exists"
else
  echo "D1 database $DB_NAME: $count found, want 0 or 1; refusing" >&2
  exit 1
fi

# Resolve all platform + gateway resource IDs from the account.
ENV_FILE="$WORK/env"
: > "$ENV_FILE"
TARGETS="platform-db,mcp-gateway" GITHUB_ENV="$ENV_FILE" bash "$ROOT/scripts/ci/hosted-resource-ids.sh" "$ENV"
while IFS= read -r line; do
  [[ "$line" =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]] || continue
  export "${BASH_REMATCH[1]}=${BASH_REMATCH[2]}"
done < "$ENV_FILE"

export SHARED_RUNTIME_STAGE=1
export MAIN_GATEWAY_MIGRATION_LOCK="$ROOT/apps/mcp-gateway/migration-lock.json"
bash "$ROOT/scripts/ops/deploy-hosted-platform.sh" "$ENV" mcp-gateway

live="$(bash "$ROOT/scripts/ci/worker-tag.sh" "$ENV" mcp-gateway)" || exit 1
[ "$live" = "$DEPLOY_TAG" ] || { echo "oa-$P-mcp-gateway runs '$live', want $DEPLOY_TAG" >&2; exit 1; }

bash "$ROOT/scripts/ops/hosted-zones.sh" "$ENV" apply-mcp-gateway
echo "$ENV mcp-gateway bootstrapped on $DEPLOY_TAG"
