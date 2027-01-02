#!/usr/bin/env bash
# Read-only staging rehearsal. The first bootstrap can be untagged. After
# rollover the isolated Worker must serve the same release as the platform.
set -euo pipefail
fail() { echo "$1" >&2; exit 1; }
[[ $# == 1 && ( "$1" == --before || "$1" == --after ) ]] ||
  fail "usage: $0 --before|--after"
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
[[ "${DEPLOY_ENVIRONMENT:-}" == hosted-staging-deploy ]] || fail "Expected staging"
[[ "${DEPLOY_TAG:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Expected a release tag"
grep -Fqx "export const VERSION = \"${DEPLOY_TAG#v}\";" apps/server/src/version.gen.ts ||
  fail "Build the matching pinned server first"
[[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ ]] || fail "Missing account"
jq -e --arg id "$CLOUDFLARE_ACCOUNT_ID" '.account_id == $id' .github/hosted/staging.json >/dev/null ||
  fail "Unexpected staging account"
# shellcheck source=scripts/ci/hosted-cf.sh
. scripts/ci/hosted-cf.sh
check_tag() {
  local tag
  tag="$(bash scripts/ci/worker-tag.sh staging "$1")" || fail "Cannot verify staging $1"
  [[ "$tag" == "$DEPLOY_TAG" ]] || fail "Staging $1 is on $tag, expected $DEPLOY_TAG"
}
for worker in scheduler provisioner provisioning dispatch shared-app; do check_tag "$worker"; done
if [[ "$1" == --after ]]; then check_tag redline-app; fi

app=oa-s-redline-app
cfg=apps/provisioner/shared/wrangler.redline.jsonc
endpoint="/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$app"
subdomain="$(cf_ok "$endpoint/subdomain" "$app subdomain")" || exit 1
jq -e '.result.enabled == false and .result.previews_enabled == false' <<< "$subdomain" >/dev/null ||
  fail "Check isolated staging Worker subdomain and preview URLs"
settings="$(cf_ok "$endpoint/settings" "$app settings")" || exit 1
# Check each isolated binding set against its staging target. A correct binding
# alongside an unexpected second bucket, index or remote DO must fail.
jq -e --arg app "$app" --arg mode "$1" --slurpfile config "$cfg" '
  $config[0].env.staging as $s |
  .result.bindings as $b |
  def oftype($type): [$b[] | select(.type == $type)];
  ([
    ["service","TENANT_CONFIG"], ["ai","AI"],
    ["vectorize","RECALL_INDEX"], ["vectorize","LIBRARY_BENCH_INDEX"],
    ["r2_bucket","FILES"], ["assets","ASSETS"], ["browser","BROWSER"],
    ["images","IMAGES"], ["send_email","EMAIL"],
    ($s.ratelimits[] | ["ratelimit",.name]),
    ($s.durable_objects.bindings[] | ["durable_object_namespace",.name])
  ]) as $base |
  ($base + [["plain_text","AI_GATEWAY_ID"]]) as $with_gateway |
  ($base + [["service","BROKER"]]) as $with_broker |
  ($with_gateway + [["service","BROKER"]]) as $full |
  ($b | map([.type,.name]) | sort) as $actual |
  ($config[0] | .workers_dev == false and .preview_urls == false
    and .route == null and (.routes // []) == []
    and (.services // []) == []
    and (.vars // {}) == {} and (.env | keys) == ["staging"]) and
  ($s.name == $app and $s.workers_dev == false and $s.preview_urls == false
    and $s.main == "redline.mjs" and $s.define.__OA_TEST_HOOKS_ALLOWED__ == "true"
    and $s.route == null and ($s.routes // []) == []
    and $s.vars == {AI_GATEWAY_ID:"oa-staging"}) and
  (($s.services | type == "array" and (sort_by(.binding) == [
      {binding:"BROKER",service:"oa-s-auth-broker"},
      {binding:"TENANT_CONFIG",service:"oa-s-provisioner",entrypoint:"RedlineWakeConfig"}
    ]))
    and $s.ai.binding == "AI"
    and $s.vectorize == [
      {binding:"RECALL_INDEX",index_name:"oa-s-redline-recall"},
      {binding:"LIBRARY_BENCH_INDEX",index_name:"oa-s-library-bench-bge-384"}
    ]
    and $s.r2_buckets == [{binding:"FILES",bucket_name:"oa-s-redline-files"}]) and
  ($s.durable_objects.bindings | any(.name == "ASSISTANT_AGENT" and .class_name == "AssistantAgent")
    and any(.name == "WORKSPACE_DB" and .class_name == "WorkspaceDbDO")) and
  ($s.assets.binding == "ASSETS" and $s.browser.binding == "BROWSER" and
    $s.images.binding == "IMAGES" and $s.send_email == [{name:"EMAIL"}]) and
  ($s.ratelimits | map(.namespace_id) | sort) == [range(900301;900308) | tostring] and
  ($b | length == (map(.name) | unique | length)) and
  # The complete inventory rejects any extra type, including a secret,
  # unexpected text override, KV namespace, alternate database or dispatch namespace.
  # --before allows pre-rollout omission of AI_GATEWAY_ID and/or BROKER; --after requires both.
  (if $mode == "--after" then
    $actual == ($full | sort)
  else
    ($actual == ($base | sort) or $actual == ($with_gateway | sort) or
      $actual == ($with_broker | sort) or $actual == ($full | sort))
  end) and
  (if $mode == "--after" then
    (oftype("plain_text") | map({name,text})) == [{name:"AI_GATEWAY_ID",text:"oa-staging"}]
  else
    (oftype("plain_text") |
      length <= 1 and
      all(.name == "AI_GATEWAY_ID" and .text == "oa-staging"))
  end) and
  (oftype("ratelimit") | map({name,namespace_id:(.namespace_id|tostring),simple}) | sort_by(.name)) ==
    ($s.ratelimits | sort_by(.name)) and
  # "production" is the default environment of the exact staging services below.
  (oftype("service") | all(.environment == null or .environment == "production")) and
  (oftype("r2_bucket") | all(.jurisdiction == null)) and
  (if $mode == "--after" then
    (oftype("service") | map({name, service, entrypoint}) | sort_by(.name)) == [
      {name:"BROKER",service:"oa-s-auth-broker",entrypoint:null},
      {name:"TENANT_CONFIG",service:"oa-s-provisioner",entrypoint:"RedlineWakeConfig"}
    ]
  else
    (oftype("service") | map({name, service, entrypoint}) | sort_by(.name)) |
      . == [{name:"TENANT_CONFIG",service:"oa-s-provisioner",entrypoint:"RedlineWakeConfig"}] or
      . == [
        {name:"BROKER",service:"oa-s-auth-broker",entrypoint:null},
        {name:"TENANT_CONFIG",service:"oa-s-provisioner",entrypoint:"RedlineWakeConfig"}
      ]
  end) and
  (oftype("vectorize") | map({name,index_name}) | sort_by(.name)) ==
    [
      {name:"LIBRARY_BENCH_INDEX",index_name:"oa-s-library-bench-bge-384"},
      {name:"RECALL_INDEX",index_name:"oa-s-redline-recall"}
    ] and
  (oftype("r2_bucket") | map({name,bucket_name})) ==
    [{name:"FILES",bucket_name:"oa-s-redline-files"}] and
  (oftype("durable_object_namespace") |
    all((.script_name == null or .script_name == $app) and .dispatch_namespace == null and .environment == null) and
    (map({name,class_name}) | sort_by(.name)) ==
      ($s.durable_objects.bindings | sort_by(.name)))
' <<< "$settings" >/dev/null || fail "Check isolated staging Worker bindings"
echo "$app $1 checks passed for $DEPLOY_TAG"
