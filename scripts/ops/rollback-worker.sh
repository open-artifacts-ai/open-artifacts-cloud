#!/usr/bin/env bash
# Rolls one platform Worker back to the release it ran before this one (cloud
# #732), in two steps.
#   --read: a read only, taken in prepare before any promote. Prints
#     "<worker> <version id> <tag>" for the newest deployment that sends 100% to
#     one version whose workers/tag is a vX.Y.Z other than DEPLOY_TAG (so a rerun
#     never "rolls back" to an earlier attempt's new version). It is a positive
#     read only when the deployments list read OK and that version's GET read OK
#     with such a tag. Anything else (a failed read, nothing found, a missing or
#     unparsable tag) prints "previous release unknown (<why>)" on stderr and
#     exits 3: nothing is ever guessed.
#   <version id> <tag>: the recorded target. It deploys that version at 100%
#     through the wrapper in WRANGLER_MODE=rollback (versions deploy only: the
#     triggers stay as the promote left them), reads back that the newest
#     deployment is 100% on it, and prints "ROLLED_BACK_TO <tag> <version id>"
#     as its last line. A Worker whose newest deployment is already another
#     release's is already rolled back: no wrangler call, same line.
# Only the 100 newest versions of a Worker can be deployed (Cloudflare).
# Usage: DEPLOY_TAG=vX.Y.Z CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=<32 hex> \
#          scripts/ops/rollback-worker.sh staging|prod <app> --read
#        ... scripts/ops/rollback-worker.sh staging|prod <app> <version id> <tag>
set -euo pipefail

{ [ "$#" -eq 3 ] && [ "$3" = "--read" ]; } || [ "$#" -eq 4 ] ||
  { echo "usage: $0 staging|prod <app> --read | <version id> <tag>" >&2; exit 2; }
case "$1" in
  staging) p=s ;;
  prod) p=p ;;
  *) echo "env must be staging or prod" >&2; exit 2 ;;
esac
env="$1"
app="$2"
case "$app" in
  auth-broker | directory-broker | provisioner | dispatch | scheduler | inventory | provisioning | billing) ;;
  *) echo "app must be a platform Worker" >&2; exit 2 ;;
esac
[[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "DEPLOY_TAG must be a stable vX.Y.Z release tag" >&2; exit 2; }
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
[[ "$CLOUDFLARE_ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]] || { echo "CLOUDFLARE_ACCOUNT_ID must be 32 hex" >&2; exit 2; }
attempts="${PROMOTE_READBACK_ATTEMPTS:-3}"
nap="${PROMOTE_READBACK_SLEEP:-2}"
[[ "$attempts" =~ ^[1-9][0-9]?$ ]] || { echo "PROMOTE_READBACK_ATTEMPTS must be 1 to 99" >&2; exit 2; }
[[ "$nap" =~ ^[0-9]{1,3}$ ]] || { echo "PROMOTE_READBACK_SLEEP must be 0 to 999 seconds" >&2; exit 2; }

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
wrapper="${DEPLOY_WRAPPER:-$here/deploy-platform-worker.sh}"
# shellcheck source=scripts/ci/hosted-cf.sh
. "$here/../ci/hosted-cf.sh"
w="oa-$p-$app"
acct="/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts"

V_RE='^v[0-9]+\.[0-9]+\.[0-9]+$'

# unknown <why>: the read gave no positive answer.
unknown() { echo "$w: previous release unknown ($1)" >&2; exit 3; }

if [ "$3" = "--read" ]; then
  body="$(cf_ok "$acct/$w/deployments" "$w: list deployments")" || unknown "deployments read failed"
  # Newest first: each deployment that sends 100% to one version, that version.
  ids="$(jq -r '(.result.deployments // []) | sort_by(.created_on) | reverse
    | .[] | select((.versions | length) == 1 and .versions[0].percentage == 100) | .versions[0].version_id' <<< "$body")" ||
    unknown "deployments unparsable"
  n=0
  for v in $ids; do
    n=$((n + 1))
    [ "$n" -le 25 ] || break
    ver="$(cf_ok "$acct/$w/versions/$v" "$w: read version ${v:0:8}")" || unknown "version ${v:0:8} read failed"
    t="$(jq -r '.result.annotations["workers/tag"] // "" | tostring' <<< "$ver")" || unknown "version ${v:0:8} unparsable"
    [ "$t" != "$DEPLOY_TAG" ] || continue
    [[ "$t" =~ $V_RE ]] || unknown "version ${v:0:8} tag '${t:-missing}' is not a release tag"
    echo "$w $v $t"
    exit 0
  done
  unknown "no earlier release version found"
fi

target="$3"
target_tag="$4"
[[ "$target" =~ ^[0-9a-f-]{36}$ ]] || { echo "version id must be a Cloudflare version id" >&2; exit 2; }
{ [[ "$target_tag" =~ $V_RE ]] && [ "$target_tag" != "$DEPLOY_TAG" ]; } ||
  { echo "target tag must be a vX.Y.Z release other than $DEPLOY_TAG" >&2; exit 2; }

body="$(cf_ok "$acct/$w/deployments" "$w: list deployments")" || exit 1
newest="$(jq -r '(.result.deployments // []) | sort_by(.created_on) | last
  | if . == null then "none"
    elif (.versions | length) == 1 and .versions[0].percentage == 100 then .versions[0].version_id
    else "split" end' <<< "$body")" || { echo "$w: unparsable deployments" >&2; exit 1; }

# The newest deployment already on another release: nothing was promoted here.
if [[ "$newest" =~ ^[0-9a-f-]{36}$ ]]; then
  ver="$(cf_ok "$acct/$w/versions/$newest" "$w: read version ${newest:0:8}")" || exit 1
  cur_tag="$(jq -r '.result.annotations["workers/tag"] // "" | tostring' <<< "$ver")" || { echo "$w: unparsable version" >&2; exit 1; }
  if [ "$cur_tag" != "$DEPLOY_TAG" ]; then
    echo "$w already runs ${cur_tag:-an untagged version} (${newest:0:8}), not $DEPLOY_TAG: nothing to roll back"
    echo "ROLLED_BACK_TO ${cur_tag:-untagged} $newest"
    exit 0
  fi
fi

WRANGLER_MODE=rollback VERSION_ID="$target" DEPLOY_TAG="$DEPLOY_TAG" bash "$wrapper" "$app" "$env"

got=""
for ((a = 1; a <= attempts; a++)); do
  body="$(cf_ok "$acct/$w/deployments" "$w: list deployments")" || exit 1
  got="$(jq -r '
    (.result.deployments // []) | sort_by(.created_on) | last
    | if . == null then "none"
      elif (.versions | length) == 1 and .versions[0].percentage == 100 then .versions[0].version_id
      else "split" end' <<< "$body")" || { echo "$w: unparsable deployments" >&2; exit 1; }
  [ "$got" != "$target" ] || break
  [ "$a" -ge "$attempts" ] || sleep "$nap"
done
[ "$got" = "$target" ] || { echo "$w: after the rollback the newest deployment is $got, not 100% on $target" >&2; exit 1; }
echo "$w rolled back to $target_tag: triggers (routes, crons) stay as the promote left them"
echo "ROLLED_BACK_TO $target_tag $target"
