#!/usr/bin/env bash
# Promotes one platform Worker's prepared version to 100% of traffic (cloud
# #732, prepare every Worker, then promote). The version was uploaded earlier
# in the same run (WRANGLER_MODE=upload of deploy-platform-worker.sh) and
# verified; this is the Worker's one live step: wrangler versions deploy
# <id>@100% --yes, then wrangler triggers deploy (routes, cron triggers, queue
# consumers), both through the wrapper in WRANGLER_MODE=promote, from the
# config the upload filled. Then it reads back that the newest deployment is
# one version at 100%, and that it is <version id>.
# Usage: DEPLOY_TAG=vX.Y.Z CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=<32 hex> \
#          scripts/ops/promote-worker.sh staging|prod <app> <version id>
# PROMOTE_READBACK_ATTEMPTS (default 3) and PROMOTE_READBACK_SLEEP (default 2 s)
# bound the read-back's wait for the deployments list to show the new version.
set -euo pipefail

[ "$#" -eq 3 ] || { echo "usage: $0 staging|prod <app> <version id>" >&2; exit 2; }
case "$1" in
  staging) p=s ;;
  prod) p=p ;;
  *) echo "env must be staging or prod" >&2; exit 2 ;;
esac
env="$1"
app="$2"
vid="$3"
case "$app" in
  auth-broker | directory-broker | provisioner | dispatch | mcp-gateway | scheduler | inventory | provisioning | billing) ;;
  *) echo "app must be a platform Worker" >&2; exit 2 ;;
esac
if [ "$env" = prod ] && [ "$app" = mcp-gateway ] && [ "${PROD_MCP_GATEWAY_DEPLOY:-}" != on ]; then
  echo "oa-p-mcp-gateway: mcp_gateway_deploy is off in .github/hosted/prod.json; refusing prod promote" >&2
  exit 1
fi
uuid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
[[ "$vid" =~ $uuid ]] || { echo "the version id must be a uuid" >&2; exit 2; }
[[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "DEPLOY_TAG must be a stable vX.Y.Z release tag" >&2; exit 2; }
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
[[ "$CLOUDFLARE_ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]] || { echo "CLOUDFLARE_ACCOUNT_ID must be 32 hex" >&2; exit 2; }
attempts="${PROMOTE_READBACK_ATTEMPTS:-3}"
nap="${PROMOTE_READBACK_SLEEP:-2}"
[[ "$attempts" =~ ^[1-9][0-9]?$ ]] || { echo "PROMOTE_READBACK_ATTEMPTS must be 1 to 99" >&2; exit 2; }
[[ "$nap" =~ ^[0-9]{1,3}$ ]] || { echo "PROMOTE_READBACK_SLEEP must be 0 to 999 seconds" >&2; exit 2; }

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The allowlisted wrapper (tests swap in a stub).
wrapper="${DEPLOY_WRAPPER:-$here/deploy-platform-worker.sh}"
# shellcheck source=scripts/ci/hosted-cf.sh
. "$here/../ci/hosted-cf.sh"
w="oa-$p-$app"

WRANGLER_MODE=promote VERSION_ID="$vid" DEPLOY_TAG="$DEPLOY_TAG" bash "$wrapper" "$app" "$env"

# The read-back: the newest deployment, one version at 100%.
got=""
for ((a = 1; a <= attempts; a++)); do
  body="$(cf_ok "/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$w/deployments" "$w: list deployments")" || exit 1
  got="$(jq -r '
    (.result.deployments // []) | sort_by(.created_on) | last
    | if . == null then "none"
      elif (.versions | length) == 1 and .versions[0].percentage == 100 then .versions[0].version_id
      else "split" end' <<< "$body")" || { echo "$w: unparsable deployments" >&2; exit 1; }
  [ "$got" != "$vid" ] || break
  [ "$a" -ge "$attempts" ] || sleep "$nap"
done
[ "$got" = "$vid" ] || { echo "$w: after the promote the newest deployment is $got, not 100% on $vid" >&2; exit 1; }
echo "$w is on $vid"
