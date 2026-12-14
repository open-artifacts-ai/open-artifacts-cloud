#!/usr/bin/env bash
# The App is a single private Worker. Deployed by the staging release owner
# after platform promotion, before marking the release verified. The first
# bootstrap needs the staging R2 bucket and the provisioner entrypoint.
set -euo pipefail
[ "$#" -eq 2 ] && [ "$1" = staging ] || { echo "usage: $0 staging --probe|--prepare|--release|--dry-run|--bootstrap" >&2; exit 2; }
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
cfg=apps/provisioner/shared/wrangler.jsonc
[ -f apps/server/src/multitenant/index.ts ] || { echo "The pinned public release lacks the shared runtime" >&2; exit 2; }
case "$2" in
  --probe|--release|--bootstrap)
    [ "${DEPLOY_ENVIRONMENT:-}" = hosted-staging-deploy ] || { echo "Requires hosted-staging-deploy" >&2; exit 2; }
    [[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ && "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && -n "${CLOUDFLARE_API_TOKEN:-}" ]] || exit 2
    ;;
  --prepare|--dry-run) ;;
  *) exit 2 ;;
esac
# A positive read is the bootstrap marker. Only a missing script is a clean
# pre-bootstrap result. Any other error must stop the release.
probe() {
  local data code
  data="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -w '\n%{http_code}' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/oa-s-shared-app/settings")" || return 1
  code="${data##*$'\n'}"
  if [ "$code" = 404 ]; then
    jq -e '.success == false and (.errors | any(.code == 10007))' <<< "${data%$'\n'*}" >/dev/null 2>&1 || return 1
    return 3
  fi
  [ "$code" = 200 ] || return 1
  jq -e '.success == true and
    (.result.bindings | any(.name=="FILES" and .bucket_name=="oa-s-shared-files")) and
    (.result.bindings | any(.name=="TENANT_CONFIG" and .service=="oa-s-provisioner" and .entrypoint=="WorkspaceWakeConfig")) and
    (.result.bindings | any(.name=="WORKSPACE_DB" and .class_name=="WorkspaceDbDO"))' <<< "${data%$'\n'*}" >/dev/null 2>&1 || return 1
}
if [ "$2" = --probe ]; then probe; exit; fi
if [ "$2" != --release ]; then
  pnpm run test:prep
  pnpm --filter @oa/server build
fi
if [ "$2" = --dry-run ]; then
  pnpm --filter @oa/server exec wrangler deploy --env staging -c "$root/$cfg" --dry-run
  exit
fi
# The public App's version rule is authoritative. Never present an untagged
# checkout as a released Worker.
[[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
grep -Fqx "export const VERSION = \"${DEPLOY_TAG#v}\";" apps/server/src/version.gen.ts ||
  { echo "App build does not match the release" >&2; exit 1; }
if [ "$2" = --prepare ]; then
  pnpm --filter @oa/server exec wrangler deploy --env staging -c "$root/$cfg" --dry-run
  exit
fi
pnpm --filter @oa/server exec wrangler deploy --env staging -c "$root/$cfg" --tag "$DEPLOY_TAG"
probe
