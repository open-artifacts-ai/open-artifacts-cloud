#!/usr/bin/env bash
# Deploy the red-line fixtures' isolated staging Worker (oa-s-redline-app) with
# its release, so a release gate's own workspaces run the exact tag under test.
# Staging only. A release never creates it: a missing or wrong Worker is refused
# (docs/ops/shared-runtime.md holds the one-time bootstrap).
#   --probe    read-only: it exists, holds only its own storage and is private
#   --prepare  bundle the release's build, deploy nothing
#   --release  probe, then deploy the tag; verify-redline.sh --after reads it back
# Run after deploy-shared-app.sh --prepare: both bundle the same server build.
set -euo pipefail
usage() { echo "usage: $0 staging --probe|--prepare|--release" >&2; exit 2; }
[ "$#" -eq 2 ] || usage
[ "$1" = staging ] || { echo "The red-line Worker is staging-only" >&2; exit 2; }
case "$2" in --probe | --prepare | --release) ;; *) usage ;; esac
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
app=oa-s-redline-app
cfg=apps/provisioner/shared/wrangler.redline.jsonc
[ "${DEPLOY_ENVIRONMENT:-}" = hosted-staging-deploy ] || { echo "Requires hosted-staging-deploy" >&2; exit 2; }
[[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Expected a release tag" >&2; exit 2; }
jq -e --arg app "$app" '(.env | keys) == ["staging"] and .env.staging.name == $app and .env.staging.main == "redline.mjs"' "$cfg" >/dev/null ||
  { echo "Invalid isolated Worker config in $cfg" >&2; exit 2; }

probe() {
  [[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ && -n "${CLOUDFLARE_API_TOKEN:-}" ]] || { echo "Missing Cloudflare access" >&2; return 1; }
  local at="/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$app" settings subdomain
  settings="$(cf_ok "$at/settings" "$app settings")" || return 1
  subdomain="$(cf_ok "$at/subdomain" "$app subdomain")" || return 1
  jq -e '.result.enabled == false and .result.previews_enabled == false' <<< "$subdomain" >/dev/null ||
    { echo "$app must have no public URL" >&2; return 1; }
  # Only its own bucket and index, and only the provisioner's red-line config.
  jq -e '.result.bindings as $b |
    def named($n; f): [$b[] | select(.name == $n)] | length == 1 and (.[0] | f);
    named("FILES"; .bucket_name == "oa-s-redline-files") and
    named("RECALL_INDEX"; .index_name == "oa-s-redline-recall") and
    named("TENANT_CONFIG"; .service == "oa-s-provisioner" and .entrypoint == "RedlineWakeConfig") and
    named("WORKSPACE_DB"; .class_name == "WorkspaceDbDO" and (.script_name == null or .script_name == "oa-s-redline-app"))
  ' <<< "$settings" >/dev/null || { echo "$app has the wrong bindings" >&2; return 1; }
}
deploy() { pnpm --filter @oa/server exec wrangler deploy --env staging -c "$root/$cfg" "$@"; }

if [ "$2" != --prepare ]; then
  # shellcheck source=scripts/ci/hosted-cf.sh
  . scripts/ci/hosted-cf.sh
  probe
  [ "$2" = --release ] || exit 0
fi
grep -Fqx "export const VERSION = \"${DEPLOY_TAG#v}\";" apps/server/src/version.gen.ts ||
  { echo "The server build does not match the release" >&2; exit 1; }
if [ "$2" = --prepare ]; then deploy --dry-run; else deploy --tag "$DEPLOY_TAG"; fi
