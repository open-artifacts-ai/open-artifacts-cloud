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
#     as its last line. A Worker already running the recorded target is already
#     rolled back: no wrangler call, same line.
# Nothing is written on an unknown state: before any wrapper call the live
# deployment must be positively identified (the newest one is exactly one
# version at 100% with a valid id), and it must be the release's own version
# (tagged DEPLOY_TAG) or already the recorded target. An empty, missing,
# malformed or split newest deployment, or a live version that is another
# release's or untagged, stops with a non-zero exit and a clear line.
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
  auth-broker | directory-broker | provisioner | dispatch | mcp-gateway | scheduler | inventory | provisioning | billing) ;;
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
  # Newest first, each deployment judged: "ok <version id>" when it is exactly one
  # version at 100% with a valid id, "bad" otherwise. The walk goes through
  # positively identified deployments only: a bad one stops it (it never falls
  # through to an older 100% deployment).
  ids="$(jq -r --arg re "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" '(.result.deployments // []) | sort_by(.created_on) | reverse
    | .[] | if (.versions | length) == 1 and .versions[0].percentage == 100 and (.versions[0].version_id | type == "string" and test($re))
        then "ok \(.versions[0].version_id)" else "bad" end' <<< "$body")" ||
    unknown "deployments unparsable"
  n=0
  while read -r st v; do
    [ -n "$st" ] || continue
    n=$((n + 1))
    [ "$n" -le 25 ] || break
    [ "$st" = ok ] || unknown "deployment $n back is not one version at 100%; the walk stops there"
    ver="$(cf_ok "$acct/$w/versions/$v" "$w: read version ${v:0:8}")" || unknown "version ${v:0:8} read failed"
    t="$(jq -r '.result.annotations["workers/tag"] // "" | tostring' <<< "$ver")" || unknown "version ${v:0:8} unparsable"
    [ "$t" != "$DEPLOY_TAG" ] || continue
    [[ "$t" =~ $V_RE ]] || unknown "version ${v:0:8} tag '${t:-missing}' is not a release tag"
    echo "$w $v $t"
    exit 0
  done <<< "$ids"
  unknown "no earlier release version found"
fi

target="$3"
target_tag="$4"
[[ "$target" =~ ^[0-9a-f-]{36}$ ]] || { echo "version id must be a Cloudflare version id" >&2; exit 2; }
{ [[ "$target_tag" =~ $V_RE ]] && [ "$target_tag" != "$DEPLOY_TAG" ]; } ||
  { echo "target tag must be a vX.Y.Z release other than $DEPLOY_TAG" >&2; exit 2; }

body="$(cf_ok "$acct/$w/deployments" "$w: list deployments")" || exit 1
# The live deployment, positively identified: the newest, exactly one version at
# 100% with a valid id. Anything else (none, split, malformed) stops before any write.
newest="$(jq -r --arg re "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" '(.result.deployments // []) | sort_by(.created_on) | last
  | if . == null then "none"
    elif (.versions | length) == 1 and .versions[0].percentage == 100 and (.versions[0].version_id | type == "string" and test($re))
      then .versions[0].version_id
    else "unidentified" end' <<< "$body")" || { echo "$w: unparsable deployments; nothing changed" >&2; exit 1; }
[[ "$newest" =~ ^[0-9a-f-]{36}$ ]] ||
  { echo "$w: the live deployment can't be identified ($newest: not exactly one version at 100%); nothing changed" >&2; exit 1; }

# Already the recorded target: nothing to do. Only that counts as restored.
if [ "$newest" = "$target" ]; then
  echo "$w already runs the recorded target $target_tag (${target:0:8}): nothing to roll back"
  echo "ROLLED_BACK_TO $target_tag $target"
  exit 0
fi
# Otherwise the live version must be this release's own: another version, an
# untagged one or another release's is a state this script does not know.
ver="$(cf_ok "$acct/$w/versions/$newest" "$w: read version ${newest:0:8}")" || exit 1
cur_tag="$(jq -r '.result.annotations["workers/tag"] // "" | tostring' <<< "$ver")" || { echo "$w: unparsable version; nothing changed" >&2; exit 1; }
if [ "$cur_tag" != "$DEPLOY_TAG" ]; then
  echo "$w: live version ${newest:0:8} is tagged '${cur_tag:-none}', not the release being rolled back ($DEPLOY_TAG), and is not the recorded target; nothing changed" >&2
  exit 1
fi

# An earlier attempt may already have applied a class migration. The
# current deploy plan alone cannot prove that the older code is compatible.
# Production rollback is code only, with the same DO migration on both sides.
if [ "$env" = prod ]; then
  prev="$(cf_ok "$acct/$w/versions/$target" "$w: verify rollback version ${target:0:8}")" || exit 1
  if ! printf '%s\n' "$ver" "$prev" | jq -se --arg live "$newest" --arg target "$target" --arg tag "$target_tag" '
    length == 2 and .[0].result.id == $live and .[1].result.id == $target and
    .[1].result.annotations["workers/tag"] == $tag and
    (map(.result.resources.script_runtime) |
      all(type == "object" and (.migration_tag == null or (.migration_tag | type == "string"))) and
      (.[0].migration_tag // "") == (.[1].migration_tag // ""))
  ' > /dev/null; then
    echo "$w: production rollback cannot prove the same DO migration. Repair forward." >&2
    exit 1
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
