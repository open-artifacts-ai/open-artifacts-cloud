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
jq -e --arg app "$app" '
  .env.staging as $s |
  (.env | keys) == ["staging"] and
  .workers_dev == false and .preview_urls == false and
  .route == null and (.routes // []) == [] and
  (.kv_namespaces // []) == [] and (.d1_databases // []) == [] and
  (.dispatch_namespaces // []) == [] and (.r2_buckets // []) == [] and
  (.vectorize // []) == [] and (.services // []) == [] and
  (.durable_objects.bindings // []) == [] and (.vars // {}) == {} and
  (.ratelimits // []) == [] and (.send_email // []) == [] and
  (.queues // null) == null and (.workflows // []) == [] and
  (.hyperdrive // []) == [] and (.analytics_engine_datasets // []) == [] and
  (.mtls_certificates // []) == [] and (.secrets_store_secrets // []) == [] and
  (.tail_consumers // []) == [] and
  $s.name == $app and $s.main == "redline.mjs" and
  $s.workers_dev == false and $s.preview_urls == false and
  $s.route == null and ($s.routes // []) == [] and
  $s.define.__OA_TEST_HOOKS_ALLOWED__ == "true" and
  ($s.services | type == "array" and (sort_by(.binding) == [
    {binding:"BROKER",service:"oa-s-auth-broker"},
    {binding:"TENANT_CONFIG",service:"oa-s-provisioner",entrypoint:"RedlineWakeConfig"}
  ])) and
  $s.r2_buckets == [{binding:"FILES",bucket_name:"oa-s-redline-files"}] and
  $s.vectorize == [
    {binding:"RECALL_INDEX",index_name:"oa-s-redline-recall"},
    {binding:"LIBRARY_BENCH_INDEX",index_name:"oa-s-library-bench-bge-384"}
  ] and
  $s.ai.binding == "AI" and
  $s.assets.binding == "ASSETS" and
  $s.browser.binding == "BROWSER" and
  $s.images.binding == "IMAGES" and
  $s.send_email == [{name:"EMAIL"}] and
  ($s.durable_objects.bindings | length > 0 and
    length == (map(.name) | unique | length) and
    any(.name == "ASSISTANT_AGENT" and .class_name == "AssistantAgent") and
    any(.name == "WORKSPACE_DB" and .class_name == "WorkspaceDbDO") and
    all((.script_name == null or .script_name == $app) and .environment == null and .dispatch_namespace == null)) and
  ($s.ratelimits | map(.namespace_id) | sort) == [range(900301;900308) | tostring] and
  ($s.kv_namespaces // []) == [] and ($s.d1_databases // []) == [] and
  ($s.dispatch_namespaces // []) == [] and
  $s.vars == {AI_GATEWAY_ID:"oa-staging"} and
  ($s.queues // null) == null and ($s.workflows // []) == [] and
  ($s.hyperdrive // []) == [] and ($s.analytics_engine_datasets // []) == [] and
  ($s.mtls_certificates // []) == [] and ($s.secrets_store_secrets // []) == [] and
  ($s.tail_consumers // []) == []
' "$cfg" >/dev/null ||
  { echo "Invalid isolated Worker config in $cfg" >&2; exit 2; }

probe() {
  [[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ && -n "${CLOUDFLARE_API_TOKEN:-}" ]] || { echo "Missing Cloudflare access" >&2; return 1; }
  jq -e --arg id "$CLOUDFLARE_ACCOUNT_ID" '.account_id == $id' .github/hosted/staging.json >/dev/null ||
    { echo "Unexpected staging account" >&2; return 1; }
  local at="/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$app" settings subdomain
  settings="$(cf_ok "$at/settings" "$app settings")" || return 1
  subdomain="$(cf_ok "$at/subdomain" "$app subdomain")" || return 1
  jq -e '.result.enabled == false and .result.previews_enabled == false' <<< "$subdomain" >/dev/null ||
    { echo "$app must have no public URL" >&2; return 1; }
  # Pre-deploy isolation check: allow only bindings declared by the isolated
  # staging config (the incoming tag may add isolated bindings, so an earlier
  # bootstrap may have a subset), while rejecting any extra/foreign binding,
  # wrong type, nondefault service environment, jurisdiction, or remote DO.
  # Cloudflare reports "production" for the default environment even on
  # oa-s-* Workers. The committed service must still omit environment.
  jq -e --arg app "$app" --slurpfile config "$cfg" '
    $config[0].env.staging as $s |
    .result.bindings as $b |
    def oftype($type): [$b[] | select(.type == $type)];
    ([
      ["service","TENANT_CONFIG"], ["service","BROKER"], ["ai","AI"],
      ["plain_text","AI_GATEWAY_ID"],
      ["vectorize","RECALL_INDEX"], ["vectorize","LIBRARY_BENCH_INDEX"],
      ["r2_bucket","FILES"], ["assets","ASSETS"], ["browser","BROWSER"],
      ["images","IMAGES"], ["send_email","EMAIL"],
      ($s.ratelimits[] | ["ratelimit",.name]),
      ($s.durable_objects.bindings[] | ["durable_object_namespace",.name])
    ]) as $allowed |
    ($b | length == (map(.name) | unique | length)) and
    ($b | all([.type, .name] as $pair | $allowed | any(. == $pair))) and
    (oftype("plain_text") |
      all(.name == "AI_GATEWAY_ID" and .text == "oa-staging")) and
    (oftype("r2_bucket") |
      length == 1 and
      all(.name == "FILES" and .bucket_name == "oa-s-redline-files" and .jurisdiction == null)) and
    (oftype("vectorize") |
      any(.name == "RECALL_INDEX" and .index_name == "oa-s-redline-recall") and
      all(
        (.name == "RECALL_INDEX" and .index_name == "oa-s-redline-recall") or
        (.name == "LIBRARY_BENCH_INDEX" and .index_name == "oa-s-library-bench-bge-384")
      )) and
    (oftype("service") |
      any(.name == "TENANT_CONFIG" and .service == "oa-s-provisioner" and .entrypoint == "RedlineWakeConfig"
          and (.environment == null or .environment == "production")) and
      all(
        (.environment == null or .environment == "production") and (
          (.name == "TENANT_CONFIG" and .service == "oa-s-provisioner" and .entrypoint == "RedlineWakeConfig") or
          (.name == "BROKER" and .service == "oa-s-auth-broker" and .entrypoint == null)
        )
      )) and
    (oftype("durable_object_namespace") |
      any(.name == "WORKSPACE_DB" and .class_name == "WorkspaceDbDO") and
      all((.script_name == null or .script_name == $app)
          and .dispatch_namespace == null
          and .environment == null
          and (. as $d | $s.durable_objects.bindings | any(.name == $d.name and .class_name == $d.class_name)))) and
    (oftype("ratelimit") |
      all(. as $r | $s.ratelimits | any(.name == $r.name and .namespace_id == ($r.namespace_id | tostring))))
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
