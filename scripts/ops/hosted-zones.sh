#!/usr/bin/env bash
# Wires one env's two tenant zones (docs/ops/hosted.md, Dispatch steps 4-8, plus
# the broker routes), from CI (deploy-hosted-platform.yml, target `zones`).
# Exactly these, nothing else:
#   both zones: ssl=strict, always_use_https=on, min_tls_version=1.2 (no HSTS)
#   DNS: AAAA * -> 100:: proxied, on the app zone and the page zone
#   routes: *.<app>/* and *.<page>/* -> oa-<p>-dispatch; auth.<app>/* ->
#           oa-<p>-auth-broker; directory.<app>/* -> oa-<p>-directory-broker;
#           admin.<app>/* and api.<app>/* -> oa-<p>-provisioning
#   signup.<app>/* -> oa-<p>-provisioning: staging, and prod only with
#           signup_deploy on (#40)
#   (#1568), while oa-<p>-billing EXISTS: the exact route
#           billing.<app>/stripe/webhook -> oa-<p>-billing (Stripe's webhook). It is
#           state-based, never keyed on a target list: with the Worker deployed
#           the route is in the expected set (a later run keeps it; otherwise
#           *.<app>/* would see it as a foreign route and refuse); without it the
#           route is left out, the plan says so, and the run does not refuse.
#           A lookup that fails (not a clear "not found") fails the run. Same
#           on staging and prod.
#   (cloud #849 / #867), while oa-<p>-mcp-gateway EXISTS (on staging, and on
#           prod only when mcp_gateway_deploy is "on" in prod.json): the route
#           mcp.<app>/* -> oa-<p>-mcp-gateway. Same state-based 10007 lookup as
#           billing; on prod while mcp_gateway_deploy is off, a leftover
#           mcp.<app>/* route is refused naming the switch.
# `plan` reads only and prints each change (and "ok" for what already matches),
# also to $GITHUB_STEP_SUMMARY. `apply` plans first, refuses unless every change
# is an addition or setting change from that fixed set, makes them, then reads
# everything back and fails unless it equals the set exactly. Both refuse when
# a `*` record or one of these routes exists but differs (nothing is replaced),
# or when a route that isn't ours matches one of our patterns.
# `apply-mcp-gateway` is a gateway-only route mode for bootstrap: it checks
# PROD_MCP_GATEWAY_DEPLOY=on (for prod), requires oa-<p>-mcp-gateway to exist
# (never tolerating 10007), resolves only the app zone (never touching the page
# zone, DNS, zone settings, or unrelated routes), adds mcp.<app>/* ->
# oa-<p>-mcp-gateway if absent (refusing conflicting routes with zero writes,
# and performing zero writes when the exact route already exists), and
# positively reads back the app zone's routes to confirm the exact mapping.
# Token: CLOUDFLARE_API_TOKEN, the env's one Cloudflare token (Zone Read, Zone
# Settings Edit, DNS Edit and Workers Routes Edit on these two zones, and
# Workers Scripts to check the target Workers exist). It reaches curl on stdin.
# Usage: scripts/ops/hosted-zones.sh staging|prod plan|apply|apply-mcp-gateway
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 staging|prod plan|apply|apply-mcp-gateway" >&2
  exit 2
fi
env="$1"
mode="$2"
case "$env" in
  staging) P=s; APP=open-artifacts-staging.app; PAGE=open-artifacts-staging.page ;;
  prod) P=p; APP=open-artifacts.app; PAGE=open-artifacts.page ;;
  *) echo "env must be staging or prod" >&2; exit 2 ;;
esac
case "$mode" in plan | apply | apply-mcp-gateway) ;; *) echo "mode must be plan, apply, or apply-mcp-gateway" >&2; exit 2 ;; esac
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
[[ "$CLOUDFLARE_ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]] || { echo "CLOUDFLARE_ACCOUNT_ID must be 32 hex" >&2; exit 2; }
CF=https://api.cloudflare.com/client/v4
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"

# cf <token> <method> <url> [curl args]: the token reaches curl on stdin.
cf() {
  local t="$1" m="$2" u="$3"
  shift 3
  printf 'header = "Authorization: Bearer %s"\n' "$t" |
    curl -sS -K - -X "$m" -H 'content-type: application/json' "$@" "$u"
}
# The body only if .success is true; else the errors (never a token) and exit 1.
must() {
  local body
  body="$(cat)"
  if [ "$(jq -r '.success' <<< "$body" 2> /dev/null)" != true ]; then
    echo "$1 failed: $(jq -c '.errors' <<< "$body" 2> /dev/null || echo 'unparsable response')" >&2
    exit 1
  fi
  printf '%s' "$body"
}
say() { echo "$1"; echo "- $1" >> "$SUMMARY"; }

# zone_id <name>: the id of the one zone of that name on the hosted account.
zone_id() {
  cf "$CLOUDFLARE_API_TOKEN" GET "$CF/zones?name=$1&account.id=$CLOUDFLARE_ACCOUNT_ID" | must "look up zone $1" |
    jq -r --arg n "$1" --arg a "$CLOUDFLARE_ACCOUNT_ID" \
      '[.result[] | select(.name == $n and .account.id == $a)] | if length == 1 then .[0].id else "" end'
}

echo "### Zones for $env ($mode)" >> "$SUMMARY"

if [ "$mode" = apply-mcp-gateway ]; then
  if [ "$env" = prod ] && [ "${PROD_MCP_GATEWAY_DEPLOY:-}" != on ]; then
    echo "oa-p-mcp-gateway: mcp_gateway_deploy is off in .github/hosted/prod.json; refusing mcp-gateway route apply" >&2
    exit 1
  fi
  gw="oa-$P-mcp-gateway"
  g="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$gw/settings")" ||
    { echo "look up $gw failed: no answer; refusing" >&2; exit 1; }
  if [ "$(jq -r '.success' <<< "$g" 2> /dev/null)" != true ]; then
    echo "$gw does not exist or lookup failed: $(jq -c '.errors' <<< "$g" 2> /dev/null || echo 'unparsable response'); refusing" >&2
    exit 1
  fi
  status="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/user/tokens/verify" | must "verify CLOUDFLARE_API_TOKEN" | jq -r '.result.status')"
  [ "$status" = active ] || { echo "CLOUDFLARE_API_TOKEN is $status, not active" >&2; exit 1; }

  APP_ZONE="$(zone_id "$APP")"
  [[ "$APP_ZONE" =~ ^[0-9a-f]{32}$ ]] || { echo "zone $APP not found (or not unique)" >&2; exit 1; }

  gw_pat="mcp.$APP/*"
  check_gateway_routes() {
    local routes="$1" foreign
    while IFS= read -r foreign; do
      [ -n "$foreign" ] || continue
      # shellcheck disable=SC2053 # $gw_pat is a glob on purpose
      if [[ "$foreign" == $gw_pat ]]; then
        echo "route $foreign is not ours but matches $gw_pat; refusing" >&2
        exit 1
      fi
    done < <(jq -r --arg p "$gw_pat" '.[] | select(.pattern != $p) | .pattern // ""' <<< "$routes")
  }

  routes="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/zones/$APP_ZONE/workers/routes" | must "list routes on $APP" | jq -c '[.result[] | {pattern, script}]')"
  check_gateway_routes "$routes"
  matches="$(jq -c --arg p "$gw_pat" '[.[] | select(.pattern == $p)]' <<< "$routes")"
  match_count="$(jq -r 'length' <<< "$matches")"
  if [ "$match_count" -eq 1 ]; then
    match_script="$(jq -r '.[0].script // ""' <<< "$matches")"
    if [ "$match_script" = "$gw" ]; then
      say "route $gw_pat -> $gw ok"
      exit 0
    fi
    echo "route $gw_pat points at ${match_script:-<none>}, not $gw; refusing" >&2
    exit 1
  elif [ "$match_count" -gt 1 ]; then
    scripts="$(jq -r '[.[].script // "<none>"] | join(",")' <<< "$matches")"
    echo "route $gw_pat has $match_count conflicting entries ($scripts), want 1 pointing at $gw; refusing" >&2
    exit 1
  fi

  say "route $gw_pat -> $gw: add"
  cf "$CLOUDFLARE_API_TOKEN" POST "$CF/zones/$APP_ZONE/workers/routes" \
    -d "$(jq -nc --arg p "$gw_pat" --arg s "$gw" '{pattern: $p, script: $s}')" |
    must "add route $gw_pat" > /dev/null

  routes_after="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/zones/$APP_ZONE/workers/routes" | must "read back routes on $APP" | jq -c '[.result[] | {pattern, script}]')"
  check_gateway_routes "$routes_after"
  after_matches="$(jq -c --arg p "$gw_pat" '[.[] | select(.pattern == $p)]' <<< "$routes_after")"
  after_count="$(jq -r 'length' <<< "$after_matches")"
  after_script="$(jq -r '.[0].script // ""' <<< "$after_matches")"
  if [ "$after_count" -ne 1 ] || [ "$after_script" != "$gw" ]; then
    after_scripts="$(jq -r '[.[].script // "<none>"] | join(",")' <<< "$after_matches")"
    echo "after apply-mcp-gateway, route $gw_pat readback failed (count=$after_count, scripts=${after_scripts:-<none>}, want $gw)" >&2
    exit 1
  fi
  say "applied and read back: route $gw_pat -> $gw ok"
  exit 0
fi

WORKERS=("oa-$P-dispatch" "oa-$P-auth-broker" "oa-$P-directory-broker" "oa-$P-provisioning")
for w in "${WORKERS[@]}"; do
  ok="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$w/settings" | jq -r '.success' 2> /dev/null)"
  [ "$ok" = true ] || { echo "$w does not exist: deploy it first" >&2; exit 1; }
done
# (#1568): does oa-<p>-billing exist? Only a clear "not found"
# (Cloudflare's code 10007) reads as absent; any other failure stops the run, so
# a lookup error never silently drops the route (and with it a live one would
# look foreign to the *.<app>/* pattern).
BILLING_UP=""
if [ "$env" = staging ] || [ "$env" = prod ]; then
  b="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/oa-$P-billing/settings")" ||
    { echo "look up oa-$P-billing failed: no answer; refusing" >&2; exit 1; }
  if [ "$(jq -r '.success' <<< "$b" 2> /dev/null)" = true ]; then
    BILLING_UP=1
  elif [ "$(jq -r '.success == false and ([.errors[]?.code] | index(10007) != null)' <<< "$b" 2> /dev/null)" = true ]; then
    BILLING_UP=""
  else
    echo "look up oa-$P-billing failed: $(jq -c '.errors' <<< "$b" 2> /dev/null || echo 'unparsable response'); refusing" >&2
    exit 1
  fi
fi
# (cloud #849 / #867): does oa-<p>-mcp-gateway exist? Same 10007 check as
# billing. On prod when mcp_gateway_deploy is off, skip adding the route (and
# refuse any foreign mcp.<app>/* route below).
GATEWAY_UP=""
if [ "$env" = staging ] || { [ "$env" = prod ] && [ "${PROD_MCP_GATEWAY_DEPLOY:-}" = on ]; }; then
  g="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/oa-$P-mcp-gateway/settings")" ||
    { echo "look up oa-$P-mcp-gateway failed: no answer; refusing" >&2; exit 1; }
  if [ "$(jq -r '.success' <<< "$g" 2> /dev/null)" = true ]; then
    GATEWAY_UP=1
  elif [ "$(jq -r '.success == false and ([.errors[]?.code] | index(10007) != null)' <<< "$g" 2> /dev/null)" = true ]; then
    GATEWAY_UP=""
  else
    echo "look up oa-$P-mcp-gateway failed: $(jq -c '.errors' <<< "$g" 2> /dev/null || echo 'unparsable response'); refusing" >&2
    exit 1
  fi
fi
status="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/user/tokens/verify" | must "verify CLOUDFLARE_API_TOKEN" | jq -r '.result.status')"
[ "$status" = active ] || { echo "CLOUDFLARE_API_TOKEN is $status, not active" >&2; exit 1; }

APP_ZONE="$(zone_id "$APP")"
PAGE_ZONE="$(zone_id "$PAGE")"
[[ "$APP_ZONE" =~ ^[0-9a-f]{32}$ && "$PAGE_ZONE" =~ ^[0-9a-f]{32}$ ]] || { echo "zones $APP / $PAGE not found (or not unique)" >&2; exit 1; }

# The fixed expected set. Nothing outside it is ever written.
WILD='[{"type":"AAAA","content":"100::","proxied":true}]'
SETTINGS=('ssl:"strict"' 'always_use_https:"on"' 'min_tls_version:"1.2"')
ROUTES=("$APP_ZONE auth.$APP/* oa-$P-auth-broker" "$APP_ZONE directory.$APP/* oa-$P-directory-broker"
  "$APP_ZONE *.$APP/* oa-$P-dispatch" "$PAGE_ZONE *.$PAGE/* oa-$P-dispatch"
  "$APP_ZONE admin.$APP/* oa-$P-provisioning" "$APP_ZONE api.$APP/* oa-$P-provisioning")
# The sign-up host, to the provisioning Worker (#40): staging, and prod only
# with signup_deploy "on" in prod.json (PROD_SIGNUP_DEPLOY=on, from
# hosted-constants.sh; off by default). Otherwise prod keeps signup.<app> on
# dispatch, and an existing signup route is refused below, naming the switch.
if [ "$env" = staging ] || { [ "$env" = prod ] && [ "${PROD_SIGNUP_DEPLOY:-}" = on ]; }; then
  ROUTES+=("$APP_ZONE signup.$APP/* oa-$P-provisioning")
fi
# (#1568), while oa-<p>-billing exists: Stripe's webhook, one exact
# path, to the billing Worker. The wildcard AAAA above already makes
# billing.<app> resolve, and an exact pattern beats *.<app>/* (dispatch) for it;
# every other path on that host still goes to dispatch, which has no such install.
[ -z "$BILLING_UP" ] || ROUTES+=("$APP_ZONE billing.$APP/stripe/webhook oa-$P-billing")
if [ -z "$BILLING_UP" ]; then
  say "oa-$P-billing does not exist yet: its webhook route (billing.$APP/stripe/webhook) is left out"
fi
if [ "$env" = staging ] || { [ "$env" = prod ] && [ "${PROD_MCP_GATEWAY_DEPLOY:-}" = on ]; }; then
  if [ -n "$GATEWAY_UP" ]; then
    ROUTES+=("$APP_ZONE mcp.$APP/* oa-$P-mcp-gateway")
  else
    say "oa-$P-mcp-gateway does not exist yet: its route (mcp.$APP/*) is left out"
  fi
fi
# (cloud #1090), gated behind CUSTOM_DOMAINS_DEPLOY=on (from optional
# custom_domains_deploy in .github/hosted/<env>.json; off/absent by default
# until Cloudflare for SaaS is enabled in the Dashboard): catch-all route to
# dispatch alongside higher-specificity auth/directory/admin/api/signup/billing/mcp
# routes, plus fallback.<app> DNS and SaaS fallback_origin.
if [ "${CUSTOM_DOMAINS_DEPLOY:-}" = on ]; then
  ROUTES+=("$APP_ZONE */* oa-$P-dispatch")
fi
EXPECTED=()
for pair in "$APP:$APP_ZONE" "$PAGE:$PAGE_ZONE"; do
  EXPECTED+=("dns ${pair#*:} ${pair%%:*}")
  for s in "${SETTINGS[@]}"; do EXPECTED+=("setting ${pair#*:} ${s%%:*} ${s#*:}"); done
done
if [ "${CUSTOM_DOMAINS_DEPLOY:-}" = on ]; then
  EXPECTED+=("dns_fallback $APP_ZONE $APP")
  EXPECTED+=("fallback_origin $APP_ZONE fallback.$APP")
fi
for r in "${ROUTES[@]}"; do EXPECTED+=("route $r"); done

# inspect <report>: reads only. Fills CHANGES with what differs from the
# expected set (one EXPECTED entry each); refuses a different `*` record, one of
# our patterns on another Worker, or another route our patterns match. With
# report, each line goes to the summary.
inspect() {
  local rep="$1" pair name zid base wild s k v cur r rz pat scr have routes foreign fb_dns fb_raw fb_cur
  CHANGES=()
  for pair in "$APP:$APP_ZONE" "$PAGE:$PAGE_ZONE"; do
    name="${pair%%:*}"
    zid="${pair#*:}"
    base="$CF/zones/$zid"
    wild="$(cf "$CLOUDFLARE_API_TOKEN" GET "$base/dns_records?name=*.$name" | must "read the * record on $name" |
      jq -c '[.result[] | {type, content, proxied}]')"
    case "$wild" in
      '[]') CHANGES+=("dns $zid $name"); [ -z "$rep" ] || say "$name: create AAAA * -> 100:: (proxied)" ;;
      "$WILD") [ -z "$rep" ] || say "$name: AAAA * -> 100:: ok" ;;
      *) echo "$name has a different * record: $wild; refusing" >&2; exit 1 ;;
    esac
    for s in "${SETTINGS[@]}"; do
      k="${s%%:*}"
      v="${s#*:}"
      cur="$(cf "$CLOUDFLARE_API_TOKEN" GET "$base/settings/$k" | must "read $k on $name" | jq -c '.result.value')"
      if [ "$cur" = "$v" ]; then
        [ -z "$rep" ] || say "$name: $k = $v ok"
      else
        CHANGES+=("setting $zid $k $v")
        [ -z "$rep" ] || say "$name: set $k $cur -> $v"
      fi
    done
  done
  if [ "${CUSTOM_DOMAINS_DEPLOY:-}" = on ]; then
    fb_dns="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/zones/$APP_ZONE/dns_records?name=fallback.$APP" | must "read the fallback record on $APP" |
      jq -c '[.result[] | {type, content, proxied}]')"
    case "$fb_dns" in
      '[]') CHANGES+=("dns_fallback $APP_ZONE $APP"); [ -z "$rep" ] || say "$APP: create AAAA fallback -> 100:: (proxied)" ;;
      "$WILD") [ -z "$rep" ] || say "$APP: AAAA fallback -> 100:: ok" ;;
      *) echo "$APP has a different fallback record: $fb_dns; refusing" >&2; exit 1 ;;
    esac
    fb_raw="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/zones/$APP_ZONE/custom_hostnames/fallback_origin")" ||
      { echo "read fallback_origin on $APP failed: no answer; refusing" >&2; exit 1; }
    if [ "$(jq -r '.success' <<< "$fb_raw" 2> /dev/null)" = true ]; then
      fb_cur="$(jq -r '.result.origin // ""' <<< "$fb_raw")"
      if [ "$fb_cur" = "fallback.$APP" ]; then
        [ -z "$rep" ] || say "$APP: fallback_origin = fallback.$APP ok"
      elif [ -z "$fb_cur" ]; then
        CHANGES+=("fallback_origin $APP_ZONE fallback.$APP")
        [ -z "$rep" ] || say "$APP: set fallback_origin -> fallback.$APP"
      else
        echo "$APP has a different fallback_origin: $fb_cur; refusing" >&2
        exit 1
      fi
    elif [ "$(jq -r '.success == false and ([.errors[]?.code] | index(1436) != null)' <<< "$fb_raw" 2> /dev/null)" = true ]; then
      CHANGES+=("fallback_origin $APP_ZONE fallback.$APP")
      [ -z "$rep" ] || say "$APP: set fallback_origin -> fallback.$APP"
    else
      echo "read fallback_origin on $APP failed: $(jq -c '.errors' <<< "$fb_raw" 2> /dev/null || echo 'unparsable response'); refusing" >&2
      exit 1
    fi
  fi
  for zid in "$APP_ZONE" "$PAGE_ZONE"; do
    routes="$(cf "$CLOUDFLARE_API_TOKEN" GET "$CF/zones/$zid/workers/routes" | must "list routes" | jq -c '[.result[] | {pattern, script}]')"
    for r in "${ROUTES[@]}"; do
      read -r rz pat scr <<< "$r"
      [ "$rz" = "$zid" ] || continue
      have="$(jq -r --arg p "$pat" '[.[] | select(.pattern == $p) | .script] | join(",")' <<< "$routes")"
      if [ -z "$have" ]; then
        CHANGES+=("route $r")
        [ -z "$rep" ] || say "route $pat -> $scr: add"
      elif [ "$have" = "$scr" ]; then
        [ -z "$rep" ] || say "route $pat -> $scr ok"
      else
        echo "route $pat points at $have, not $scr; refusing" >&2
        exit 1
      fi
    done
    # Routes that aren't ours stay, unless one of our patterns matches them:
    # a more specific route would take traffic from ours.
    while IFS= read -r foreign; do
      [ -n "$foreign" ] || continue
      if [ "$zid" = "$APP_ZONE" ] && [ "$foreign" = "*/*" ] && [ "${CUSTOM_DOMAINS_DEPLOY:-}" != on ]; then
        echo "route $foreign exists, but custom_domains_deploy is off in .github/hosted/$env.json (it was on): remove the route by hand (dashboard > $APP > Workers Routes), or set custom_domains_deploy to on; refusing" >&2
        exit 1
      fi
      for r in "${ROUTES[@]}"; do
        read -r rz pat scr <<< "$r"
        [ "$rz" = "$zid" ] || continue
        # shellcheck disable=SC2053 # $pat is a glob on purpose
        if [[ "$foreign" == $pat ]]; then
          if [ "$foreign" = "signup.$APP/*" ] && [ "$env" = prod ]; then
            echo "route $foreign exists, but signup_deploy is off in .github/hosted/prod.json (it was on): remove the route by hand (dashboard > $APP > Workers Routes), or set signup_deploy to on; refusing" >&2
          elif [ "$foreign" = "mcp.$APP/*" ] && [ "$env" = prod ] && [ "${PROD_MCP_GATEWAY_DEPLOY:-}" != on ]; then
            echo "route $foreign exists, but mcp_gateway_deploy is off in .github/hosted/prod.json (it was on): remove the route by hand (dashboard > $APP > Workers Routes), or set mcp_gateway_deploy to on; refusing" >&2
          else
            echo "route $foreign is not ours but matches $pat; refusing" >&2
          fi
          exit 1
        fi
      done
    done < <(jq -r --argjson ours "$(printf '%s\n' "${ROUTES[@]}" | jq -R 'split(" ")[1]' | jq -s .)" \
      '.[] | select(.pattern as $p | $ours | index($p) | not) | .pattern' <<< "$routes")
  done
}

inspect report
# Every planned change must be one of the expected set; else nothing is written.
for c in ${CHANGES[@]+"${CHANGES[@]}"}; do
  ok=""
  for e in "${EXPECTED[@]}"; do [ "$c" = "$e" ] && ok=1; done
  [ -n "$ok" ] || { echo "planned change outside the expected set: $c; refusing" >&2; exit 1; }
done
if [ "$mode" = plan ]; then
  say "plan only: nothing changed"
  exit 0
fi

for c in ${CHANGES[@]+"${CHANGES[@]}"}; do
  read -r kind zid a b <<< "$c"
  case "$kind" in
    dns)
      cf "$CLOUDFLARE_API_TOKEN" POST "$CF/zones/$zid/dns_records" -d '{"type":"AAAA","name":"*","content":"100::","proxied":true}' |
        must "create AAAA * on $a" > /dev/null ;;
    dns_fallback)
      cf "$CLOUDFLARE_API_TOKEN" POST "$CF/zones/$zid/dns_records" -d '{"type":"AAAA","name":"fallback","content":"100::","proxied":true}' |
        must "create AAAA fallback on $a" > /dev/null ;;
    fallback_origin)
      cf "$CLOUDFLARE_API_TOKEN" PUT "$CF/zones/$zid/custom_hostnames/fallback_origin" -d "{\"origin\":\"$a\"}" |
        must "set fallback_origin on $APP" > /dev/null ;;
    setting)
      got="$(cf "$CLOUDFLARE_API_TOKEN" PATCH "$CF/zones/$zid/settings/$a" -d "{\"value\":$b}" | must "set $a" | jq -c '.result.value')"
      [ "$got" = "$b" ] || { echo "$a is $got after the change, not $b" >&2; exit 1; } ;;
    route)
      cf "$CLOUDFLARE_API_TOKEN" POST "$CF/zones/$zid/workers/routes" -d "{\"pattern\":\"$a\",\"script\":\"$b\"}" |
        must "add route $a" > /dev/null ;;
  esac
done

# Read back: the live records, routes and settings must now equal the expected
# set exactly.
inspect ""
if [ "${#CHANGES[@]}" -ne 0 ]; then
  echo "after apply, still not as expected: ${CHANGES[*]}" >&2
  exit 1
fi
say "applied and read back: matches the expected set"
