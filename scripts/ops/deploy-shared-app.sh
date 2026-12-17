#!/usr/bin/env bash
# Deploy the private App after platform promotion, before release verification.
set -euo pipefail
usage() { echo "usage: $0 staging|prod --probe|--prepare|--release|--dry-run|--bootstrap" >&2; exit 2; }
[ "$#" -eq 2 ] || usage
env="$1"
case "$env" in
  staging) P=s ;;
  prod) P=p ;;
  *) usage ;;
esac
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
cfg=apps/provisioner/shared/wrangler.jsonc
[ -f apps/server/src/multitenant/index.ts ] || { echo "The pinned public release lacks the shared runtime" >&2; exit 2; }
case "$2" in
  --probe|--release|--bootstrap)
    [ "${DEPLOY_ENVIRONMENT:-}" = "hosted-$env-deploy" ] || { echo "Requires hosted-$env-deploy" >&2; exit 2; }
    [[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ && "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && -n "${CLOUDFLARE_API_TOKEN:-}" ]] || exit 2
    ;;
  --prepare|--dry-run) ;;
  *) exit 2 ;;
esac
# A positive read is the bootstrap marker. Only a missing script is a clean
# pre-bootstrap result. Any other error must stop the release.
probe() {
  local mode="${1:-pre}" data code recall=""
  if [ "$mode" = post ] && [ "$env" = staging ]; then
    recall="oa-s-shared-recall"
  fi
  data="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -w '\n%{http_code}' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/oa-$P-shared-app/settings")" || return 1
  code="${data##*$'\n'}"
  if [ "$code" = 404 ]; then
    jq -e '.success == false and (.errors | any(.code == 10007))' <<< "${data%$'\n'*}" >/dev/null 2>&1 || return 1
    return 3
  fi
  [ "$code" = 200 ] || return 1
  jq -e --arg bucket "oa-$P-shared-files" --arg service "oa-$P-provisioner" --arg recall "$recall" '.success == true and
    (.result.bindings | any(.name=="FILES" and .bucket_name==$bucket)) and
    (.result.bindings | any(.name=="TENANT_CONFIG" and .service==$service and .entrypoint=="WorkspaceWakeConfig")) and
    (.result.bindings | any(.name=="WORKSPACE_DB" and .class_name=="WorkspaceDbDO")) and
    ($recall == "" or (
      (.result.bindings | any(.name=="AI" and .type=="ai")) and
      (.result.bindings | any(.name=="RECALL_INDEX" and .type=="vectorize" and .index_name==$recall))
    ))' <<< "${data%$'\n'*}" >/dev/null 2>&1 || return 1
}
if [ "$2" = --probe ]; then probe; exit; fi
if [ "$2" != --release ]; then
  pnpm run test:prep
  pnpm --filter @oa/server build
fi
if [ "$2" = --dry-run ]; then
  pnpm --filter @oa/server exec wrangler deploy --env "$env" -c "$root/$cfg" --dry-run
  exit
fi
# The public App's version rule is authoritative. Never present an untagged
# checkout as a released Worker.
[[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
grep -Fqx "export const VERSION = \"${DEPLOY_TAG#v}\";" apps/server/src/version.gen.ts ||
  { echo "App build does not match the release" >&2; exit 1; }
if [ "$2" = --prepare ]; then
  pnpm --filter @oa/server exec wrangler deploy --env "$env" -c "$root/$cfg" --dry-run
  exit
fi
pnpm --filter @oa/server exec wrangler deploy --env "$env" -c "$root/$cfg" --tag "$DEPLOY_TAG"
probe post
