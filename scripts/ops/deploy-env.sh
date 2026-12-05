#!/usr/bin/env bash
# One env's whole platform deploy, from one commit (cloud #729). It replaces
# the three inline copies of one loop (cloud-release-stage.yml's deploy-staging,
# cloud-release-prod.yml's publish-and-deploy-prod, deploy-hosted-platform.yml).
# Every script it runs is this commit's own: the constants, the migration locks
# (MAIN_MIGRATION_LOCK, MAIN_BILLING_MIGRATION_LOCK) and the broker pin
# (BROKER_PIN_FILE, packages/provision/src/wfp.ts) are the files beside this
# script, because what is deployed and the logic that deploys it are one tree,
# so there is no other main to compare a pin with.
#
#   prepare  builds the Workers, loads the constants, checks the deploy token,
#            resolves the resource ids and checks the senders' domain. Every
#            check in it only reads.
#   promote  the live writes: the wave deploy (each target as soon as what it
#            needs has succeeded), zones, the scheduler last, then the final
#            check: every Worker reports the tag, the platform is marked
#            verified, the fleet is woken. A run that ends green ran all of it.
#
# --preflight (prod, beside the red-line, before any write): prepare, then the
# database trackers (platform_migrations and billing_migrations must be a
# prefix of this commit's pinned files; pending additive files pass) and, on
# prod with billing, the Stripe prices' livemode. Nothing else runs, on any exit
# path: no deploy, no mark, no wake, no token-expiry issue. D1 reads are SQL
# SELECTs sent as HTTP POST to /query, so "read-only" means read-only SQL plus
# GETs; the tests count any non-SELECT SQL and any other non-GET call as a write.
#
# Inputs (the secrets are marked; a missing one is refused by name, never value):
#   TARGETS                         the whole release, with or without billing
#   DEPLOY_TAG                      vX.Y.Z
#   CLOUDFLARE_API_TOKEN            secret
#   OA_OWNER_EMAIL                  secret, trimmed and lowercase
#   GOOGLE_CLIENT_SECRET            secret (auth-broker; optional when the live Worker already has it)
#   GOOGLE_DIRECTORY_CLIENT_SECRET  secret (directory-broker; optional when the live Worker already has it)
#   ADMIN_IDENTITIES                secret (provisioning)
#   STRIPE_SECRET_KEY               secret, when billing is a target: prod a
#                                   restricted live key (rk_live_), staging a
#                                   test key
#   STRIPE_WEBHOOK_SECRET           secret, when billing is a target
#   FLEET_SMOKE_TOKEN, FLEET_SMOKE_SHARE_TO   secrets, optional; the scheduler
#                                   alone sees them
#   GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID   the runner's own
#   GH_TOKEN                        for the token-expiry issue
#   WORKER_VERSIONS_FILE            optional: one line per target, "<target>:
#                                   <tag|failed|not started>", kept current and
#                                   written on any exit. A Worker that failed or
#                                   did not start also gets "; live <tag>" (read
#                                   with scripts/ci/worker-tag.sh) or "; live
#                                   unreadable"; a failed read never changes the
#                                   exit code
#   DRILL_FAULT                     staging only (refused elsewhere): "start"
#                                   fails before any call. "deploy:N" (1 to 8)
#                                   counts Workers only (auth-broker,
#                                   directory-broker, billing, provisioner,
#                                   provisioning, dispatch, inventory, then the
#                                   scheduler as the 8th): no Worker starts once
#                                   N have started, and the run fails once
#                                   exactly N have finished. Only on
#                                   GITHUB_RUN_ATTEMPT 1 or 2.
#   DEPLOY_ENV_OVERRIDE             tests only: a tree whose files stand in, one
#                                   by one, for this one's (same relative path)
# Waits are the called scripts' own (PLATFORM_TAGS_*, WAKE_*, CF_RETRY_SLEEP).
# Usage: scripts/ops/deploy-env.sh staging|prod [--preflight]
set -euo pipefail

ENV_NAME="${1:-}"
case "$ENV_NAME" in
  staging) P=s ;;
  prod) P=p ;;
  *) echo "usage: $0 staging|prod [--preflight]" >&2; exit 2 ;;
esac
PREFLIGHT=0
case "${2:-}" in
  "") ;;
  --preflight) PREFLIGHT=1 ;;
  *) echo "usage: $0 staging|prod [--preflight]" >&2; exit 2 ;;
esac
[ "$#" -le 2 ] || { echo "usage: $0 staging|prod [--preflight]" >&2; exit 2; }

# The drill fault: refused before anything when the env is not staging.
DRILL=""
if [ -n "${DRILL_FAULT:-}" ]; then
  [ "$ENV_NAME" = staging ] || { echo "DRILL_FAULT is set and the env is $ENV_NAME; a drill runs on staging only; refusing" >&2; exit 2; }
  [[ "$DRILL_FAULT" =~ ^(start|deploy:[1-8])$ ]] || { echo "DRILL_FAULT must be start or deploy:N; refusing" >&2; exit 2; }
  case "${GITHUB_RUN_ATTEMPT:-}" in 1 | 2) DRILL="$DRILL_FAULT" ;; esac
  # deploy:N counts the Workers in this target list; the last is the
  # scheduler. An N past it would never fire, so it is refused.
  if [[ "$DRILL_FAULT" =~ ^deploy:([1-8])$ ]]; then
    want="${BASH_REMATCH[1]}"
    n_workers=0
    all_workers=" auth-broker directory-broker billing provisioner provisioning dispatch inventory scheduler "
    IFS=, read -ra _t <<< "${TARGETS:-}"
    for _x in ${_t[@]+"${_t[@]}"}; do
      case "$all_workers" in *" $_x "*) n_workers=$((n_workers + 1)) ;; esac
    done
    [ "$want" -le "$n_workers" ] || { echo "DRILL_FAULT $DRILL_FAULT is past the $n_workers Workers of TARGETS; refusing" >&2; exit 2; }
    DRILL_LAST_WORKER="$n_workers"
  fi
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
# path <relative file>: this tree's, or the override tree's when it has one.
path() {
  if [ -n "${DEPLOY_ENV_OVERRIDE:-}" ] && [ -e "$DEPLOY_ENV_OVERRIDE/$1" ]; then
    echo "$DEPLOY_ENV_OVERRIDE/$1"
  else
    echo "$ROOT/$1"
  fi
}
# The Workers the drill counts (deploy-waves.sh's targets that deploy a Worker).
WORKERS=" auth-broker directory-broker billing provisioner provisioning dispatch inventory scheduler "
is_worker() { case "$WORKERS" in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
# live_of <target>: "; live vX.Y.Z" or "; live unreadable" for a Worker, else
# nothing. Read-only, and never fails.
live_of() {
  local v
  is_worker "$1" || return 0
  if v="$(timeout 60 bash "$(path scripts/ci/worker-tag.sh)" "$ENV_NAME" "$1" 2> /dev/null)" && [[ "$v" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "; live $v"
  else
    echo "; live unreadable"
  fi
  return 0
}
NODE_TS=(node --experimental-strip-types --no-warnings)

FULL="platform-db,auth-broker,directory-broker,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler"
FULL_BILLING="platform-db,auth-broker,directory-broker,billing,provision-token,provisioner,provisioning,dispatch,inventory,zones,scheduler"
TARGETS="${TARGETS:-}"
BILLING=""
case ",$TARGETS," in *,billing,*) BILLING=1 ;; esac

# One more place to say what ran: the per-target results.
declare -A RES=()
IFS=, read -ra ALL <<< "$TARGETS"
for t in ${ALL[@]+"${ALL[@]}"}; do RES[$t]="not started"; done
write_results() {
  [ "$PREFLIGHT" = 0 ] && [ -n "${WORKER_VERSIONS_FILE:-}" ] || return 0
  local t v
  {
    for t in ${ALL[@]+"${ALL[@]}"}; do
      v="${RES[$t]}"
      # A target still running when the script ends did not finish.
      [ "${1:-}" != final ] || [ "$v" != running ] || v=failed
      if [ "${1:-}" = final ] && { [ "$v" = failed ] || [ "$v" = "not started" ]; }; then
        v="$v$(live_of "$t" || true)"
      fi
      echo "$t: $v"
    done
  } > "$WORKER_VERSIONS_FILE.tmp" && mv "$WORKER_VERSIONS_FILE.tmp" "$WORKER_VERSIONS_FILE"
}

WORK="$(mktemp -d)"
export GITHUB_ENV="$WORK/env"
: > "$GITHUB_ENV"
LOGS="$WORK/logs"
mkdir "$LOGS"
IDENTITY_OK=""
DONE=""
dump_logs() {
  local f t
  for f in "$LOGS"/*.log; do
    [ -e "$f" ] || continue
    t="$(basename "$f" .log)"
    [ -e "$LOGS/$t.shown" ] && continue
    touch "$LOGS/$t.shown"
    echo "::group::$ENV_NAME $t (unfinished)"
    cat "$f"
    echo "::endgroup::"
  done
}
on_exit() {
  local rc=$?
  trap - EXIT
  dump_logs || true
  write_results final || true
  # The token's end date, also after a failed run (not a cancelled or killed one).
  # Never in a preflight: the helper can open an issue.
  if [ "$PREFLIGHT" = 0 ] && [ "$rc" -ne 0 ] && [ "$rc" -lt 128 ] && [ -n "$IDENTITY_OK" ] && [ -z "$DONE" ]; then
    bash "$(path scripts/ci/deploy-token-expiry.sh)" "$ENV_NAME" || true
  fi
  rm -rf "$WORK"
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 143' TERM INT

# load_env: the NAME=value lines the CI scripts write to $GITHUB_ENV, now ours.
load_env() {
  local l
  while IFS= read -r l; do
    [[ "$l" =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]] || continue
    export "${BASH_REMATCH[1]}=${BASH_REMATCH[2]}"
  done < "$GITHUB_ENV"
  : > "$GITHUB_ENV"
}

# Refuses, naming every missing input and never a value.
check_inputs() {
  local bad="" n t found
  for n in TARGETS DEPLOY_TAG CLOUDFLARE_API_TOKEN OA_OWNER_EMAIL; do
    [ -n "${!n:-}" ] || { echo "$n is not set" >&2; bad=1; }
  done
  [ -z "$TARGETS" ] || [ "$TARGETS" = "$FULL" ] || [ "$TARGETS" = "$FULL_BILLING" ] ||
    { echo "TARGETS must be the whole release, in order (with or without billing)" >&2; bad=1; }
  # Each secret a target unconditionally needs in the Environment: the target
  # refuses without it, so refuse here, before any target runs. The two Google
  # broker secrets are checked in check_broker_secrets once CLOUDFLARE_ACCOUNT_ID
  # is loaded (they survive `wrangler deploy` and are optional when already on
  # the live Worker).
  for t in provisioning:ADMIN_IDENTITIES billing:STRIPE_SECRET_KEY billing:STRIPE_WEBHOOK_SECRET; do
    n="${t#*:}"
    found=""
    case ",$TARGETS," in *",${t%%:*},"*) found=1 ;; esac
    [ -z "$found" ] || [ -n "${!n:-}" ] || { echo "$n is not set; the ${t%%:*} target needs it" >&2; bad=1; }
  done
  [ -z "${DEPLOY_TAG:-}" ] || [[ "$DEPLOY_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    { echo "DEPLOY_TAG must be a stable vX.Y.Z" >&2; bad=1; }
  [[ ! "${OA_OWNER_EMAIL:-}" =~ [[:upper:][:space:]] ]] ||
    { echo "OA_OWNER_EMAIL must be trimmed and lowercase" >&2; bad=1; }
  if [ -n "$BILLING" ]; then
    if [ "$ENV_NAME" = prod ]; then
      [ -z "${STRIPE_SECRET_KEY:-}" ] || [[ "$STRIPE_SECRET_KEY" =~ ^rk_live_[A-Za-z0-9]{8,255}$ ]] ||
        { echo "STRIPE_SECRET_KEY must be a restricted live key (rk_live_) on prod; a test key or sk_live_ is refused" >&2; bad=1; }
    else
      [ -z "${STRIPE_SECRET_KEY:-}" ] || [[ "$STRIPE_SECRET_KEY" =~ ^(sk|rk)_test_[A-Za-z0-9]{8,255}$ ]] ||
        { echo "STRIPE_SECRET_KEY must be a Stripe test-mode key (sk_test_ or rk_test_) on staging; a live key is refused" >&2; bad=1; }
    fi
    [ -z "${STRIPE_WEBHOOK_SECRET:-}" ] || [[ "$STRIPE_WEBHOOK_SECRET" =~ ^whsec_[A-Za-z0-9+/=_-]{8,255}$ ]] ||
      { echo "STRIPE_WEBHOOK_SECRET must be a Stripe signing secret (whsec_...)" >&2; bad=1; }
  fi
  [ -z "$bad" ] || { echo "refusing: the inputs above are missing or malformed" >&2; exit 1; }
}

# The two Google broker secrets survive `wrangler deploy`, so CI only needs
# them in the Environment on first bring-up or rotation; otherwise the live
# Worker must already hold them (same rule as deploy-hosted-platform.sh).
# Read-only GET /workers/scripts/<w>/secrets/<name>: returns 200 if present
# (name and type only, never the value), 404 if absent.
check_broker_secrets() {
  local bad="" pair target worker name out code
  for pair in auth-broker:oa-$P-auth-broker:GOOGLE_CLIENT_SECRET directory-broker:oa-$P-directory-broker:GOOGLE_DIRECTORY_CLIENT_SECRET; do
    IFS=: read -r target worker name <<< "$pair"
    case ",$TARGETS," in *",$target,"*) ;; *) continue ;; esac
    [ -z "${!name:-}" ] || continue
    out="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
      curl -sS -K - -w '\n%{http_code}' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$worker/secrets/$name")" || {
      echo "read secret $name of $worker failed: network error" >&2
      bad=1
      continue
    }
    code="${out##*$'\n'}"
    if [ "$code" != 200 ]; then
      echo "$name is not set and $worker does not have it (HTTP $code); set it in the Environment and rerun" >&2
      bad=1
    fi
  done
  [ -z "$bad" ] || { echo "refusing: the broker secrets above are missing" >&2; exit 1; }
}

prepare() {
  check_inputs
  # What each env's job set at job level: staging opens sign-ups for the M2
  # walk, prod admits invite only.
  if [ "$ENV_NAME" = staging ]; then export ALLOW_SIGNUPS=1 ALLOW_INVITE=""; else export ALLOW_SIGNUPS="" ALLOW_INVITE=1; fi
  export DEPLOY_ENV="$ENV_NAME" DEPLOY_ENVIRONMENT="hosted-$ENV_NAME-deploy" VERIFY_ONLY=""
  export MAIN_MIGRATION_LOCK="$ROOT/apps/platform-db/migration-lock.json"
  export MAIN_BILLING_MIGRATION_LOCK="$ROOT/apps/billing/migration-lock.json"
  export BROKER_PIN_FILE="$ROOT/packages/provision/src/wfp.ts"
  export TARGETS DEPLOY_TAG
  # The canary smoke's two secrets reach the scheduler alone.
  FLEET_TOKEN="${FLEET_SMOKE_TOKEN:-}"
  FLEET_SHARE="${FLEET_SMOKE_SHARE_TO:-}"
  unset FLEET_SMOKE_TOKEN FLEET_SMOKE_SHARE_TO
  # Build only: the package tests are CI's.
  pnpm --filter @oa/provision build
  bash "$(path scripts/ci/hosted-constants.sh)" "$ENV_NAME" "$ROOT/.github/hosted"
  load_env
  bash "$(path scripts/ci/deploy-token-identity.sh)" "$ENV_NAME" "$ROOT/.github/hosted"
  IDENTITY_OK=1
  bash "$(path scripts/ci/hosted-resource-ids.sh)" "$ENV_NAME"
  load_env
  HOSTED_DIR="$ROOT/.github/hosted" bash "$(path scripts/ci/provapi-token-verify.sh)" "$ENV_NAME" sending
  check_broker_secrets
  PLAN="$(bash "$(path scripts/ops/deploy-waves.sh)" "$TARGETS" build)"
}

# --preflight's reads: every check runs, then the run fails if any did.
preflight_checks() {
  local rc=0
  "${NODE_TS[@]}" "$(path scripts/ops/platform-db.ts)" preflight "$ENV_NAME" || rc=1
  if [ -n "$BILLING" ]; then
    "${NODE_TS[@]}" "$(path scripts/ops/billing-db.ts)" preflight "$ENV_NAME" || rc=1
    if [ "$ENV_NAME" = prod ]; then
      "${NODE_TS[@]}" "$(path scripts/ops/stripe-price-livemode.ts)" prod || rc=1
    fi
  fi
  return "$rc"
}

# step <target> <command...>: one named step of the release, its result kept.
step() {
  local t="$1"
  shift
  RES[$t]=running
  write_results
  if "$@"; then
    RES[$t]="$DEPLOY_TAG"
    write_results
  else
    RES[$t]=failed
    write_results
    return 1
  fi
}

# wave_deploy: each target starts as soon as every target it needs has
# succeeded (deploy-waves.sh holds the needs), with its own log, shown under
# its own group when it finishes. On the first failure nothing new starts; the
# targets already deploying finish, and the run fails. provisioning's build
# runs first, beside platform-db and provision-token: every target that
# bundles workspace code waits for it.
wave_deploy() {
  local T=() N=() S=() B=() t rest i go ns n running=0 failed="" left="" rc finished=0 drilled="" started=0 cap=""
  # The drill: no Worker starts once N have started, so exactly N finish.
  case "$DRILL" in deploy:*) cap="${DRILL#deploy:}" ;; esac
  # A finished target writes "<target> <exit code>" to this fifo; the loop
  # below blocks on it (no polling).
  mkfifo "$LOGS/done"
  exec 3<> "$LOGS/done"
  while read -r t rest; do
    # Zones and the scheduler have steps of their own, after this one.
    case "$t" in zones | scheduler) continue ;; esac
    T+=("$t")
    N+=("$rest")
    S+=("")
    B+=(0)
  done <<< "$PLAN"
  state_of() {
    local j
    for j in "${!T[@]}"; do
      [ "${T[$j]}" = "$1" ] && { echo "${S[$j]}"; return 0; }
    done
    echo unknown
  }
  start() {
    local tt="${T[$1]}"
    S[$1]=running
    B[$1]=$SECONDS
    [ "$tt" = provisioning-build ] || RES[$tt]=running
    {
      local r=0
      if [ "$tt" = provisioning-build ]; then
        pnpm --filter "@oa/provisioning..." build > "$LOGS/$tt.log" 2>&1 3>&- || r=$?
      else
        bash "$(path scripts/ops/deploy-hosted-platform.sh)" "$ENV_NAME" "$tt" > "$LOGS/$tt.log" 2>&1 3>&- || r=$?
      fi
      echo "$tt $r" >&3
    } &
  }
  while :; do
    if [ -z "$failed" ]; then
      for i in "${!T[@]}"; do
        [ -z "${S[$i]}" ] || continue
        if [ -n "$cap" ] && is_worker "${T[$i]}" && [ "$started" -ge "$cap" ]; then continue; fi
        go=1
        read -ra ns <<< "${N[$i]}"
        for n in ${ns[@]+"${ns[@]}"}; do
          [ "$(state_of "$n")" = ok ] || go=""
        done
        [ -n "$go" ] || continue
        start "$i"
        running=$((running + 1))
        ! is_worker "${T[$i]}" || started=$((started + 1))
      done
      write_results
    fi
    [ "$running" -gt 0 ] || break
    read -r t rc <&3
    running=$((running - 1))
    for i in "${!T[@]}"; do [ "${T[$i]}" = "$t" ] && break; done
    touch "$LOGS/$t.shown"
    echo "::group::$ENV_NAME $t ($((SECONDS - B[i])) s)"
    cat "$LOGS/$t.log"
    echo "::endgroup::"
    if [ "$rc" -eq 0 ]; then
      S[i]=ok
      # provisioning skips its own build (deploy-hosted-platform.sh).
      if [ "$t" = provisioning-build ]; then
        export PROVISIONING_BUILT=1
      else
        RES[$t]="$DEPLOY_TAG"
        ! is_worker "$t" || finished=$((finished + 1))
        # The drill: fail once exactly N Workers have finished.
        if is_worker "$t" && [ -z "$drilled" ] && [ "$DRILL" = "deploy:$finished" ]; then
          echo "::error::drill fault: $DRILL_FAULT fired after $t (Worker $finished finished); nothing new starts"
          drilled=1
          failed="$failed drill-fault"
        fi
      fi
    else
      S[i]=failed
      [ "$t" = provisioning-build ] || RES[$t]=failed
      echo "::error::$ENV_NAME $t failed (exit $rc)"
      failed="$failed $t"
    fi
    write_results
  done
  for i in "${!T[@]}"; do [ -n "${S[$i]}" ] || left="$left ${T[$i]}"; done
  [ -z "$failed" ] || { echo "failed:$failed; not started:${left:- none}"; return 1; }
  [ -z "$left" ] || { echo "never started (a need is missing):$left"; return 1; }
}

# The final check, last, and not skippable: every Worker reports the tag, the
# platform is marked verified (and read back), the fleet is woken.
final_check() {
  PLATFORM_TAGS_BILLING="$BILLING" bash "$(path scripts/ci/platform-tags.sh)" "$ENV_NAME" "$DEPLOY_TAG"
  "${NODE_TS[@]}" "$(path scripts/ops/platform-db.ts)" mark-verified "$ENV_NAME" "$DEPLOY_TAG"
  # This commit's scheduler must take the wake; one that does not is a
  # misconfigured release, not one to skip the wake for.
  local out="$WORK/capable"
  : > "$out"
  GITHUB_OUTPUT="$out" bash "$(path scripts/ci/fleet-wake-capable.sh)" "$ENV_NAME" apps/scheduler/wrangler.jsonc scripts/ops/wrangler-env.ts
  grep -qx 'capable=true' "$out" ||
    { echo "this commit's scheduler does not consume oa-$P-fleet-wake; the wake cannot be skipped; refusing" >&2; return 1; }
  bash "$(path scripts/ci/fleet-wake.sh)" "$ENV_NAME" "$DEPLOY_TAG"
}

promote() {
  wave_deploy
  # After every target above passed, so a route never sends traffic to a
  # Worker before its new release is ready.
  step zones bash "$(path scripts/ops/hosted-zones.sh)" "$ENV_NAME" apply
  # The scheduler, last: its tag is the fleet's target, so it moves only once
  # every other target, the zones included, has succeeded.
  step scheduler env FLEET_SMOKE_TOKEN="$FLEET_TOKEN" FLEET_SMOKE_SHARE_TO="$FLEET_SHARE" \
    bash "$(path scripts/ops/deploy-hosted-platform.sh)" "$ENV_NAME" scheduler
  # The drill's last Worker is the scheduler (8 with billing, 7 without):
  # fail before the final check.
  if [ -n "${DRILL_LAST_WORKER:-}" ] && [ "$DRILL" = "deploy:$DRILL_LAST_WORKER" ]; then
    echo "::error::drill fault: $DRILL_FAULT fired after scheduler (Worker $DRILL_LAST_WORKER finished)"
    return 1
  fi
  final_check
}

main() {
  if [ "$DRILL" = start ]; then
    echo "::error::drill fault: start; failing before any call"
    exit 1
  fi
  prepare
  if [ "$PREFLIGHT" = 1 ]; then
    preflight_checks
    echo "preflight ok: $ENV_NAME $DEPLOY_TAG"
    return
  fi
  promote
  DONE=1
  bash "$(path scripts/ci/deploy-token-expiry.sh)" "$ENV_NAME"
  echo "$ENV_NAME $DEPLOY_TAG: every Worker runs the tag, marked verified, fleet woken"
}
main
