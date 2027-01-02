#!/usr/bin/env bash
# Deploy the private App after platform promotion, before release verification.
set -euo pipefail
usage() { echo "usage: $0 staging|prod --probe|--prepare|--release|--dry-run|--bootstrap|--verify-index" >&2; exit 2; }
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
cfg_has_ai="$(jq -r --arg env "$env" '(.env[$env].ai // null) != null' "$cfg")"
cfg_has_vectorize="$(jq -r --arg env "$env" '(.env[$env].vectorize // [] | length) > 0' "$cfg")"
cfg_recall_index=""
if [ "$cfg_has_ai" = true ] || [ "$cfg_has_vectorize" = true ]; then
  jq -e --arg env "$env" --arg idx "oa-$P-shared-recall" '
    .env[$env].ai.binding == "AI" and
    (.env[$env].vectorize | length == 1 and .[0].binding == "RECALL_INDEX" and .[0].index_name == $idx)
  ' "$cfg" >/dev/null 2>&1 || { echo "Invalid recall bindings in $cfg for $env" >&2; exit 2; }
  cfg_recall_index="oa-$P-shared-recall"
fi
cfg_ai_gateway_id="$(jq -r --arg env "$env" '.env[$env].vars.AI_GATEWAY_ID // ""' "$cfg")"
if [ -n "$cfg_ai_gateway_id" ] && [ "$cfg_ai_gateway_id" != "oa-$env" ]; then
  echo "Invalid AI_GATEWAY_ID in $cfg for $env" >&2
  exit 2
fi
jq -e --arg env "$env" --arg broker "oa-$P-auth-broker" '
  [(.env[$env].services // [])[] | select(.binding == "BROKER")] as $b |
  ((.services // []) == []) and
  ($b | length == 1) and
  ($b[0].service == $broker) and
  ($b[0].entrypoint == null) and
  ($b[0].environment == null)
' "$cfg" >/dev/null 2>&1 || { echo "Invalid BROKER binding in $cfg for $env" >&2; exit 2; }
case "$2" in
  --probe|--release|--bootstrap)
    [ "${DEPLOY_ENVIRONMENT:-}" = "hosted-$env-deploy" ] || { echo "Requires hosted-$env-deploy" >&2; exit 2; }
    [[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ && "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && -n "${CLOUDFLARE_API_TOKEN:-}" ]] || exit 2
    ;;
  --verify-index)
    [ "${DEPLOY_ENVIRONMENT:-}" = "hosted-$env-deploy" ] || { echo "Requires hosted-$env-deploy" >&2; exit 2; }
    [[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ && -n "${CLOUDFLARE_API_TOKEN:-}" ]] || exit 2
    ;;
  --prepare|--dry-run) ;;
  *) exit 2 ;;
esac
# Both hosted environments have been bootstrapped. Only the explicit
# --bootstrap workflow can create an App. A 404 during a release is loss of
# a required Worker, including when it vanishes after prepare.
probe() {
  local mode="${1:-pre}" data code
  data="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -w '\n%{http_code}' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/oa-$P-shared-app/settings")" || return 1
  code="${data##*$'\n'}"
  if [ "$code" = 404 ]; then
    echo "Missing oa-$P-shared-app (404) after bootstrap. Refusing release." >&2
    return 1
  fi
  [ "$code" = 200 ] || return 1
  jq -e --arg bucket "oa-$P-shared-files" --arg service "oa-$P-provisioner" --arg broker "oa-$P-auth-broker" --arg script "oa-$P-shared-app" --arg mode "$mode" --arg recall "$cfg_recall_index" --arg gateway "$cfg_ai_gateway_id" '
    ([(.result.bindings // [])[] | select(.name=="BROKER")]) as $broker_bindings |
    .success == true and
    (.result.bindings | any(.name=="FILES" and .bucket_name==$bucket)) and
    (.result.bindings | any(.name=="TENANT_CONFIG" and .service==$service and .entrypoint=="WorkspaceWakeConfig")) and
    (.result.bindings | any(.name=="WORKSPACE_DB" and .class_name=="WorkspaceDbDO")) and
    ($broker_bindings |
      (if $mode == "post" then length == 1 else length <= 1 end) and
      all(.type == "service" and .service == $broker and .entrypoint == null and (.environment == null or .environment == "production"))) and
    ($mode != "post" or (
      ([.result.bindings[] | select(.name=="ASSISTANT_AGENT")] |
        length == 1 and .[0].type == "durable_object_namespace" and
        .[0].class_name == "AssistantAgent" and
        (.[0].script_name == null or .[0].script_name == $script)) and
      (if $recall != "" then
        (.result.bindings | any(.name=="AI" and .type=="ai")) and
        ([.result.bindings[] | select(.type=="vectorize")] |
          length == 1 and .[0].name == "RECALL_INDEX" and .[0].index_name == $recall) and
        (.result.bindings | any(.name=="LIBRARY_BENCH_INDEX") | not)
      else
        (.result.bindings | any(.name=="AI" or .type=="ai" or .name=="RECALL_INDEX" or .name=="LIBRARY_BENCH_INDEX" or .type=="vectorize") | not)
      end) and
      (if $gateway != "" then
        (.result.bindings | any(.name=="AI_GATEWAY_ID" and .type=="plain_text" and .text==$gateway))
      else
        (.result.bindings | any(.name=="AI_GATEWAY_ID") | not)
      end)
    ))' <<< "${data%$'\n'*}" >/dev/null 2>&1 || return 1
}
verify_recall_index() {
  [ -n "$cfg_recall_index" ] || { echo "No recall index configured in $cfg for $env" >&2; exit 2; }
  local info_data info_code meta_data meta_code
  info_data="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -w '\n%{http_code}' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/vectorize/v2/indexes/$cfg_recall_index")" || return 1
  info_code="${info_data##*$'\n'}"
  [ "$info_code" = 200 ] || return 1
  jq -e --arg idx "$cfg_recall_index" '
    .success == true and
    .result.name == $idx and
    .result.config.dimensions == 256 and
    .result.config.metric == "cosine"
  ' <<< "${info_data%$'\n'*}" >/dev/null 2>&1 || return 1
  meta_data="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS -K - -w '\n%{http_code}' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/vectorize/v2/indexes/$cfg_recall_index/metadata_index/list")" || return 1
  meta_code="${meta_data##*$'\n'}"
  [ "$meta_code" = 200 ] || return 1
  jq -e '
    .success == true and
    (.result.metadataIndexes | type == "array") and
    (.result.metadataIndexes | any(.propertyName=="u" and (.indexType | ascii_downcase)=="string")) and
    (.result.metadataIndexes | any(.propertyName=="a" and (.indexType | ascii_downcase)=="string")) and
    (.result.metadataIndexes | any(.propertyName=="t" and (.indexType | ascii_downcase)=="number")) and
    (.result.metadataIndexes | any(.propertyName=="s" and (.indexType | ascii_downcase)=="string")) and
    (.result.metadataIndexes | any(.propertyName=="fa" and (.indexType | ascii_downcase)=="string")) and
    (.result.metadataIndexes | any(.propertyName=="ga" and (.indexType | ascii_downcase)=="string")) and
    (.result.metadataIndexes | any(.propertyName=="installId" and (.indexType | ascii_downcase)=="string"))
  ' <<< "${meta_data%$'\n'*}" >/dev/null 2>&1 || return 1
}
check_recall_pin() {
  [ -n "$cfg_recall_index" ] || return 0
  local recall_file=apps/server/src/services/user-word-recall.ts
  local mt_file=apps/server/src/multitenant/index.ts
  if [ ! -f "$recall_file" ] ||
    ! grep -Fq "SEMANTIC_RECALL_FLAG" "$recall_file" ||
    ! grep -Fq "export async function recallEnabled(" "$recall_file" ||
    ! grep -Fq "export const RECALL_DAILY_LIMIT" "$recall_file" ||
    ! grep -Fq "purgeTenantRecall" "$mt_file" ||
    ! grep -Fq "reconcileTenantRecall" "$mt_file"; then
    echo "The pinned public release lacks hosted semantic recall guards or purge support" >&2
    exit 2
  fi
}
if [ "$2" = --probe ]; then probe; exit; fi
if [ "$2" = --verify-index ]; then verify_recall_index; exit; fi
check_recall_pin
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
if [ "$2" = --release ]; then probe; fi
pnpm --filter @oa/server exec wrangler deploy --env "$env" -c "$root/$cfg" --tag "$DEPLOY_TAG"
probe post
