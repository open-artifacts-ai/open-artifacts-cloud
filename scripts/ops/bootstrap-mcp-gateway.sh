#!/usr/bin/env bash
# One-time staging bootstrap for the central MCP gateway Worker
# (oa-s-mcp-gateway; cloud #849 / #867). Staging only: refuses prod or any
# non-staging Environment.
#
# Steps (idempotent):
#   1. Verify DEPLOY_ENVIRONMENT=hosted-staging-deploy, DEPLOY_TAG=vX.Y.Z,
#      CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, EMAIL_ZONE, WELCOME_FROM,
#      and the staging deploy token identity.
#   2. Build @oa/provision so workspace packages bundle cleanly.
#   3. Ensure the D1 database oa-s-mcp-gateway exists (create if absent; refuse
#      on duplicates or API errors).
#   4. Resolve platform + gateway resource IDs (hosted-resource-ids.sh staging
#      with TARGETS=platform-db,mcp-gateway).
#   5. Deploy and verify oa-s-mcp-gateway via deploy-hosted-platform.sh staging
#      mcp-gateway (applies D1 migrations, generates GATEWAY_TOKEN_KEY and
#      GATEWAY_BROKER_KEY + install:i0000gateway if absent, verifies bindings,
#      vars, observability=false, and exact secrets).
#   6. Apply staging routes via hosted-zones.sh staging apply so
#      mcp.open-artifacts-staging.app/* routes to oa-s-mcp-gateway.
#   7. Verify oa-s-mcp-gateway reports DEPLOY_TAG via worker-tag.sh.
#
# Usage: scripts/ops/bootstrap-mcp-gateway.sh staging
set -euo pipefail

[ "$#" -eq 1 ] && [ "$1" = staging ] || { echo "usage: $0 staging (staging only)" >&2; exit 2; }
[ "${DEPLOY_ENVIRONMENT:-}" = hosted-staging-deploy ] || { echo "requires DEPLOY_ENVIRONMENT=hosted-staging-deploy" >&2; exit 2; }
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
DB_NAME="oa-s-mcp-gateway"
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

bash "$ROOT/scripts/ci/deploy-token-identity.sh" staging "$ROOT/.github/hosted"
pnpm --filter @oa/provision build

# Ensure D1 oa-s-mcp-gateway exists (idempotent: reuse if exactly 1, create if 0).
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
TARGETS="platform-db,mcp-gateway" GITHUB_ENV="$ENV_FILE" bash "$ROOT/scripts/ci/hosted-resource-ids.sh" staging
while IFS= read -r line; do
  [[ "$line" =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]] || continue
  export "${BASH_REMATCH[1]}=${BASH_REMATCH[2]}"
done < "$ENV_FILE"

export SHARED_RUNTIME_STAGE=1
export MAIN_GATEWAY_MIGRATION_LOCK="$ROOT/apps/mcp-gateway/migration-lock.json"
bash "$ROOT/scripts/ops/deploy-hosted-platform.sh" staging mcp-gateway
bash "$ROOT/scripts/ops/hosted-zones.sh" staging apply

live="$(bash "$ROOT/scripts/ci/worker-tag.sh" staging mcp-gateway)"
[ "$live" = "$DEPLOY_TAG" ] || { echo "oa-s-mcp-gateway runs '$live', want $DEPLOY_TAG" >&2; exit 1; }
echo "staging mcp-gateway bootstrapped on $DEPLOY_TAG"
