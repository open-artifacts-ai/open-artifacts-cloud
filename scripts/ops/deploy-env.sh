#!/usr/bin/env bash
# One env's whole platform deploy, from one commit (cloud #729). It replaces
# the three inline copies of one loop (the old stage and prod release
# workflows and deploy-hosted-platform.yml, which now call this one).
# Every script it runs is this commit's own: the constants, the migration locks
# (MAIN_MIGRATION_LOCK, MAIN_BILLING_MIGRATION_LOCK) and the broker pin
# (BROKER_PIN_FILE, packages/provision/src/wfp.ts) are the files beside this
# script, because what is deployed and the logic that deploys it are one tree,
# so there is no other main to compare a pin with.
#
#   prepare  everything that serves no traffic and changes nothing live. The
#            read-only checks (the constants, the deploy token, the resource ids,
#            the senders' domain, the Durable Object class check) and the
#            additive steps (the database migrations, the provision-token check,
#            the provisioning build, a resource made when absent), then every
#            Worker (the scheduler too) uploaded as a version that serves no
#            traffic and verified: its tag and this run's nonce, its bindings and
#            secret names, read back from the version itself (deploy-hosted-
#            platform.sh in DEPLOY_MODE=upload). Prepare runs no secret put, no
#            deploy, no route, consumer or cron change, no zones apply and no
#            secret delete: a failure anywhere in it leaves production wholly on
#            the old release.
#   promote  one live step per Worker, in dependency order (promote-worker.sh:
#            versions deploy at 100%, then triggers deploy, read back), the
#            retired inventory key's cleanup, the zones, the scheduler last, the
#            checks that need the live Worker (post-promote), then final_check:
#            promote the App, check every tag, mark the platform verified and
#            wake the fleet. A run that ends green ran all of it. A failure
#            between two promotes is recovered by the run: on attempt 1 nothing
#            is rolled back and the rerun finishes forward (it prepares again and
#            promotes every Worker); on attempt 2 or later every Worker promoted
#            in this attempt is rolled back, in reverse order, to the release it
#            ran before (rollback-worker.sh), subject to the production
#            migration guard. An attempt that found the production App or
#            scheduler on the tag only repairs forward. Inventory cleanup or
#            the zones, before the scheduler's promote, is recovered the same
#            way; one after the scheduler's promote (the post-promote checks,
#            the final check) always finishes forward. A rollback that is not
#            complete says "ROLLBACK INCOMPLETE" (log and step summary), names
#            every Worker left as is with its live state, and the run fails. The seconds
#            from the first promote to the last are printed as "promote window".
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
#   GITHUB_MCP_CLIENT_ID, GITHUB_MCP_CLIENT_SECRET   secrets, optional, as a pair (auth-broker's GitHub
#                                   connector preset; one without the other is refused)
#   SLACK_MCP_CLIENT_ID, SLACK_MCP_CLIENT_SECRET     secrets, optional, as a pair (the Slack preset)
#   GOOGLE_MCP_CLIENT_ID, GOOGLE_MCP_CLIENT_SECRET   secrets, optional, as a pair (the Google Workspace
#                                   presets: Google Drive, Gmail, Google Calendar)
#   GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET           secrets, optional, as a pair (auth-broker GitHub sign-in, open-artifacts#3087)
#   MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET     secrets, optional, as a pair (auth-broker Microsoft sign-in; MICROSOFT_CLIENT_ID may also come from .github/hosted/<env>.json BROKER_MICROSOFT_CLIENT_ID, and an existing Cloudflare Worker secret is preserved)
#   APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY  secrets, optional, as a 4-tuple (auth-broker Sign in with Apple; APPLE_PRIVATE_KEY is a multi-line PEM)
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
#                                   <status>", kept current and written on any
#                                   exit. Includes the separately promoted
#                                   shared-app and, on staging, the red-line
#                                   fixtures' redline-app. A Worker's status: "uploaded <version
#                                   id>" once uploaded and verified, the tag
#                                   once promoted, "rolled back to <tag>",
#                                   "failed" or "not started". A Worker that
#                                   failed or did not start also gets "; live
#                                   <tag>" (read with scripts/ci/worker-tag.sh)
#                                   or "; live unreadable"; a failed read never
#                                   changes the exit code
#   DRILL_FAULT                     staging only (refused elsewhere): "start"
#                                   fails before any call. "upload:last" fails
#                                   after the last Worker is uploaded and
#                                   verified, before any promote. "promote:N"
#                                   (1 to 8) counts the Workers in promote order
#                                   (auth-broker, directory-broker, billing,
#                                   inventory, provisioner, provisioning,
#                                   dispatch, then the scheduler as the 8th, 7
#                                   without billing) and fails right after the
#                                   Nth promote. Fires on GITHUB_RUN_ATTEMPT 1
#                                   or 2; attempt 3 ignores DRILL_FAULT so
#                                   rerun recovery completes.
#   GITHUB_RUN_ATTEMPT              1 (or unset): a failure between promotes
#                                   rolls nothing back; 2 or more: it rolls back
#                                   this attempt's promotes when compatible
#                                   and not already repairing forward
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
INORDER=""
if [ -n "${DRILL_FAULT:-}" ]; then
  [ "$ENV_NAME" = staging ] || { echo "DRILL_FAULT is set and the env is $ENV_NAME; a drill runs on staging only; refusing" >&2; exit 2; }
  [[ "$DRILL_FAULT" =~ ^(start|upload:last|promote:[1-9]|deploy:[1-9])$ ]] || { echo "DRILL_FAULT must be start, upload:last or promote:N (deploy:N is an alias of it); refusing" >&2; exit 2; }
  # deploy:N is the old name of promote:N.
  DRILL_FAULT_NAMED="$DRILL_FAULT"
  DRILL_FAULT="${DRILL_FAULT/#deploy:/promote:}"
  # Attempt 3 ignores DRILL_FAULT so rerun recovery completes.
  case "${GITHUB_RUN_ATTEMPT:-}" in
    1 | 2) DRILL="$DRILL_FAULT" ;;
    *)
      if [[ "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ ]] && [ "${GITHUB_RUN_ATTEMPT}" -ge 3 ]; then
        echo "attempt ${GITHUB_RUN_ATTEMPT} ignores DRILL_FAULT ($DRILL_FAULT_NAMED) so rerun recovery completes"
      fi
      ;;
  esac
  # promote:N counts the Workers in this target list; the last is the
  # scheduler. An N past it would never fire, so it is refused.
  if [[ "$DRILL_FAULT" =~ ^promote:([1-9])$ ]]; then
    want="${BASH_REMATCH[1]}"
    n_workers=0
    all_workers=" auth-broker directory-broker billing provisioner provisioning dispatch mcp-gateway inventory scheduler "
    IFS=, read -ra _t <<< "${TARGETS:-}"
    for _x in ${_t[@]+"${_t[@]}"}; do
      case "$all_workers" in *" $_x "*) n_workers=$((n_workers + 1)) ;; esac
    done
    [ "$want" -le "$n_workers" ] || { echo "DRILL_FAULT $DRILL_FAULT_NAMED is past the $n_workers Workers of TARGETS; refusing" >&2; exit 2; }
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
WORKERS=" auth-broker directory-broker billing provisioner provisioning dispatch mcp-gateway inventory scheduler "
is_worker() { case "$WORKERS" in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
# live_of <target>: "; live vX.Y.Z" or "; live unreadable" for a Worker, else
# nothing. Read-only, and never fails.
live_of() {
  local v
  is_worker "$1" || [ "$1" = shared-app ] || [ "$1" = redline-app ] || return 0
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
FULL_GATEWAY="platform-db,auth-broker,directory-broker,provision-token,provisioner,provisioning,dispatch,inventory,mcp-gateway,zones,scheduler"
FULL_BILLING_GATEWAY="platform-db,auth-broker,directory-broker,billing,provision-token,provisioner,provisioning,dispatch,inventory,mcp-gateway,zones,scheduler"
TARGETS="${TARGETS:-}"
BILLING=""
case ",$TARGETS," in *,billing,*) BILLING=1 ;; esac
MCP_GATEWAY=""
case ",$TARGETS," in *,mcp-gateway,*) MCP_GATEWAY=1 ;; esac

# One more place to say what ran: the per-target results.
declare -A RES=()
# The App is promoted separately, after the platform. Always include it in
# the attempt artifact, even if a platform step prevents its promotion.
IFS=, read -ra ALL <<< "$TARGETS"
ALL+=(shared-app)
# The red-line fixtures' isolated Worker follows every staging release: the
# release gates run in it, on workspaces of their own. Prod has none.
[ "$ENV_NAME" != staging ] || ALL+=(redline-app)
for t in ${ALL[@]+"${ALL[@]}"}; do RES[$t]="not started"; done
write_results() {
  [ "$PREFLIGHT" = 0 ] && [ -n "${WORKER_VERSIONS_FILE:-}" ] || return 0
  local t v live
  {
    for t in ${ALL[@]+"${ALL[@]}"}; do
      v="${RES[$t]}"
      # A target still running when the script ends did not finish.
      [ "${1:-}" != final ] || [ "$v" != running ] || v=failed
      if [ "${1:-}" = final ] && { [ "$v" = failed ] || [ "$v" = "not started" ]; }; then
        v="$v$(live_of "$t" || true)"
      elif [ "${1:-}" = final ] && [ -z "$DONE" ] && [ "$v" = "${DEPLOY_TAG:-}" ]; then
        # A deploy command can succeed before a failed read-back. Keep
        # the attempted version and flag what is actually serving.
        live="$(live_of "$t")"
        if [ -n "$live" ] && [ "$live" != "; live $v" ]; then v="attempted $v$live"; fi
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
# Where each target's upload leaves its version id (<target>), for the promote.
VERSIONS_DIR="$WORK/versions"
mkdir "$VERSIONS_DIR"
# This attempt's own mark on every version it uploads: a version's message is
# "<tag> <nonce>", and the read-back accepts no other, so a version from
# another run or attempt can't pass for this one.
RELEASE_NONCE="${GITHUB_RUN_ID:-local}.${GITHUB_RUN_ATTEMPT:-0}.$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
FORWARD_ONLY=""
IDENTITY_OK=""
DONE=""
BG_PIDS=()
reap_pgid() {
  local pgid="$1" i=0
  [ -n "$pgid" ] || return 0
  # Signal the whole process group (deploy-hosted-platform.sh and any nested
  # deploy-platform-worker.sh / wrangler children). Poll liveness with a
  # bounded deadline BEFORE calling wait so a SIGTERM-resistant grandchild
  # cannot hang cleanup; escalate to SIGKILL if the group is still alive, then
  # reap with wait.
  kill -TERM -- "-$pgid" 2> /dev/null || kill -TERM "$pgid" 2> /dev/null || true
  while { kill -0 -- "-$pgid" 2> /dev/null || kill -0 "$pgid" 2> /dev/null; } && [ "$i" -lt 40 ]; do
    sleep 0.05
    i=$((i + 1))
  done
  if kill -0 -- "-$pgid" 2> /dev/null || kill -0 "$pgid" 2> /dev/null; then
    kill -KILL -- "-$pgid" 2> /dev/null || kill -KILL "$pgid" 2> /dev/null || true
  fi
  wait "$pgid" 2> /dev/null || true
  i=0
  while kill -0 -- "-$pgid" 2> /dev/null && [ "$i" -lt 20 ]; do
    sleep 0.05
    i=$((i + 1))
  done
}
reap_bg() {
  local p
  [ "${#BG_PIDS[@]}" -gt 0 ] || return 0
  for p in "${BG_PIDS[@]}"; do
    kill -TERM "$p" 2> /dev/null || true
  done
  for p in "${BG_PIDS[@]}"; do
    wait "$p" 2> /dev/null || true
  done
  BG_PIDS=()
}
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
  # Terminate and reap any background upload/deploy jobs before removing
  # temporary files so a surviving child cannot recreate wrangler.promote.jsonc.
  reap_bg || true
  dump_logs || true
  write_results final || true
  # The token's end date, also after a failed run (not a cancelled or killed one).
  # Never in a preflight: the helper can open an issue.
  if [ "$PREFLIGHT" = 0 ] && [ "$rc" -ne 0 ] && [ "$rc" -lt 128 ] && [ -n "$IDENTITY_OK" ] && [ -z "$DONE" ]; then
    bash "$(path scripts/ci/deploy-token-expiry.sh)" "$ENV_NAME" || true
  fi
  # The configs the uploads kept for the promotes (ids, no secrets).
  command rm -f "$ROOT"/apps/*/wrangler.promote.jsonc || true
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
  [ -z "$TARGETS" ] || [ "$TARGETS" = "$FULL" ] || [ "$TARGETS" = "$FULL_BILLING" ] || [ "$TARGETS" = "$FULL_GATEWAY" ] || [ "$TARGETS" = "$FULL_BILLING_GATEWAY" ] ||
    { echo "TARGETS must be the whole release, in order (with or without billing/mcp-gateway)" >&2; bad=1; }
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
  # The auth broker's connector presets (#1080, open-artifacts#6066): a preset's
  # OAuth app id and secret come together or not at all (neither: the preset
  # stays not_configured). The target refuses a half pair too; refuse here
  # first, before any target runs.
  for t in GITHUB SLACK GOOGLE; do
    id="${t}_MCP_CLIENT_ID"
    sec="${t}_MCP_CLIENT_SECRET"
    if { [ -n "${!id:-}" ] && [ -z "${!sec:-}" ]; } || { [ -z "${!id:-}" ] && [ -n "${!sec:-}" ]; }; then
      echo "$id and $sec must be set together: only one is set" >&2
      bad=1
    fi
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
  # Optional brokered sign-in providers (open-artifacts#3087): always validate
  # the union of (supplied env + derived BROKER_MICROSOFT_CLIENT_ID + live
  # Worker secrets) for each provider group. A complete live-only group is
  # preserved untouched; any non-empty incomplete group (whether partial in env
  # or partial on the live Worker) is refused before any target runs.
  if [[ ",$TARGETS," == *",auth-broker,"* ]]; then
    local group group_any n val ms_id="${MICROSOFT_CLIENT_ID:-}" live_signin=""
    local -a missing_names=()
    for n in GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET MICROSOFT_CLIENT_ID MICROSOFT_CLIENT_SECRET APPLE_CLIENT_ID APPLE_TEAM_ID APPLE_KEY_ID APPLE_PRIVATE_KEY; do
      [ -z "${!n:-}" ] || continue
      out="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
        curl -sS -K - -w '\n%{http_code}' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/oa-$P-auth-broker/secrets/$n")" || {
        echo "read secret $n of oa-$P-auth-broker failed: network error" >&2
        bad=1
        continue
      }
      code="${out##*$'\n'}"
      case "$code" in
        200) live_signin+="$n"$'\n' ;;
        404) ;;
        *)
          echo "read secret $n of oa-$P-auth-broker failed (HTTP $code)" >&2
          bad=1
          ;;
      esac
    done
    if [ -z "$ms_id" ] && ! grep -qx MICROSOFT_CLIENT_ID <<< "$live_signin" &&
      [ -n "${BROKER_MICROSOFT_CLIENT_ID:-}" ] &&
      { [ -n "${MICROSOFT_CLIENT_SECRET:-}" ] || grep -qx MICROSOFT_CLIENT_SECRET <<< "$live_signin"; }; then
      ms_id="$BROKER_MICROSOFT_CLIENT_ID"
    fi
    for group in \
      "GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET" \
      "MICROSOFT_CLIENT_ID MICROSOFT_CLIENT_SECRET" \
      "APPLE_CLIENT_ID APPLE_TEAM_ID APPLE_KEY_ID APPLE_PRIVATE_KEY"; do
      group_any=0
      missing_names=()
      for n in $group; do
        val="${!n:-}"
        if [ "$n" = MICROSOFT_CLIENT_ID ] && [ -z "$val" ]; then val="$ms_id"; fi
        if [ -n "$val" ] || grep -qx "$n" <<< "$live_signin"; then
          group_any=1
        else
          missing_names+=("$n")
        fi
      done
      if [ "$group_any" -eq 1 ] && [ "${#missing_names[@]}" -gt 0 ]; then
        echo "incomplete sign-in provider credentials on oa-$P-auth-broker (missing: ${missing_names[*]}): provider credentials must be set together" >&2
        bad=1
      fi
    done
  fi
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
  export MAIN_GATEWAY_MIGRATION_LOCK="$ROOT/apps/mcp-gateway/migration-lock.json"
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
  # MCP gateway (cloud #849 / #867): never deployed on prod while
  # mcp_gateway_deploy is off; on staging (or prod with mcp_gateway_deploy on),
  # auto-include mcp-gateway whenever oa-<p>-mcp-gateway already exists.
  if [ "$ENV_NAME" = prod ] && [ "${PROD_MCP_GATEWAY_DEPLOY:-}" != on ]; then
    if [ -n "$MCP_GATEWAY" ]; then
      echo "oa-p-mcp-gateway: mcp_gateway_deploy is off in .github/hosted/prod.json; refusing mcp-gateway on prod" >&2
      exit 1
    fi
  elif [ -z "$MCP_GATEWAY" ]; then
    local gw_body
    gw_body="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
      curl -sS -K - "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/oa-$P-mcp-gateway/settings")" ||
      { echo "look up oa-$P-mcp-gateway failed: no answer; refusing" >&2; exit 1; }
    if [ "$(jq -r '.success' <<< "$gw_body" 2> /dev/null)" = true ]; then
      MCP_GATEWAY=1
      TARGETS="${TARGETS/,zones,/,mcp-gateway,zones,}"
      export TARGETS
      local next_all=() _a
      for _a in "${ALL[@]}"; do
        [ "$_a" != zones ] || next_all+=(mcp-gateway)
        next_all+=("$_a")
      done
      ALL=("${next_all[@]}")
      RES[mcp-gateway]="not started"
      [ -z "${DRILL_LAST_WORKER:-}" ] || DRILL_LAST_WORKER=$((DRILL_LAST_WORKER + 1))
      echo "oa-$P-mcp-gateway exists: including mcp-gateway in $ENV_NAME deploy"
    elif [ "$(jq -r '.success == false and ([.errors[]?.code] | index(10007) != null)' <<< "$gw_body" 2> /dev/null)" = true ]; then
      echo "oa-$P-mcp-gateway does not exist yet: left out until bootstrapped"
    else
      echo "look up oa-$P-mcp-gateway failed: $(jq -c '.errors' <<< "$gw_body" 2> /dev/null || echo 'unparsable response'); refusing" >&2
      exit 1
    fi
  fi
  bash "$(path scripts/ci/hosted-resource-ids.sh)" "$ENV_NAME"
  load_env
  HOSTED_DIR="$ROOT/.github/hosted" bash "$(path scripts/ci/provapi-token-verify.sh)" "$ENV_NAME" sending
  check_broker_secrets
  # Both environments have a shared App. Neither a missing runtime in
  # the pin nor a missing Worker can authorize stripping shared bindings.
  export SHARED_RUNTIME_STAGE=1
  bash "$(path scripts/ops/deploy-shared-app.sh)" "$ENV_NAME" --probe ||
    { echo "Cannot verify $ENV_NAME shared App" >&2; exit 1; }
  if [ "$ENV_NAME" = staging ]; then
    bash "$(path scripts/ops/deploy-redline-app.sh)" staging --probe ||
      { echo "Cannot verify the isolated red-line Worker" >&2; exit 1; }
  fi
  if [ "$ENV_NAME" = prod ]; then
    # A previous attempt can have promoted just one side. Refuse an older
    # target before any migration or upload. Same-tag repair stays possible.
    local worker current
    for worker in scheduler shared-app; do
      current="$(timeout 60 bash "$(path scripts/ci/worker-tag.sh)" "$ENV_NAME" "$worker")" ||
        { echo "Cannot verify $ENV_NAME $worker release" >&2; exit 1; }
      [[ "$current" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
      printf '%s\n' "$current" "$DEPLOY_TAG" | sort -V -C ||
        { echo "oa-$P-$worker runs $current, refusing downgrade to $DEPLOY_TAG" >&2; exit 1; }
      if [ "$current" = "$DEPLOY_TAG" ]; then FORWARD_ONLY=1; fi
    done
  fi
  PLAN="$(bash "$(path scripts/ops/deploy-waves.sh)" "$TARGETS" build)"
  # A Durable Object class change can't be uploaded as a version (Cloudflare
  # applies it only with wrangler deploy): that release deploys in order, as it
  # did before prepare and promote (no prepare). Read-only. Exit 0 no change,
  # 4 a change, anything else a read error: the run fails, it never picks a
  # path on a guess.
  local rc=0 out
  out="$("${NODE_TS[@]}" "$(path scripts/ops/do-class-check.ts)" "$ENV_NAME")" || rc=$?
  case "$rc" in
    0) ;;
    4)
      INORDER=1
      printf '%s\n' "$out"
      [ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf '%s\n' "$out" >> "$GITHUB_STEP_SUMMARY"
      ;;
    *)
      [ -z "$out" ] || printf '%s\n' "$out"
      echo "refusing: the Durable Object class check could not read what is live (exit $rc); neither path is picked on a guess" >&2
      exit 1
      ;;
  esac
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
  if [ -n "$MCP_GATEWAY" ]; then
    "${NODE_TS[@]}" "$(path scripts/ops/mcp-gateway-db.ts)" preflight "$ENV_NAME" || rc=1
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

# upload_wave: each target starts as soon as every target it needs has
# succeeded (deploy-waves.sh holds the needs), with its own log, shown under
# its own group when it finishes. It is the prepare step: a Worker's target
# uploads a version that serves no traffic (DEPLOY_MODE=upload) and leaves its
# id in $VERSIONS_DIR/<target>; platform-db's migrations and the provision-
# token check run as they did. The zones wait for the promote, and the
# scheduler uploads here too (the zones, which it would wait for, are not part
# of this step). On the first failure nothing new starts; the targets already
# running finish, and the run fails. provisioning's build runs first, beside
# platform-db and provision-token: every target that bundles workspace code
# waits for it.
upload_wave() {
  local T=() N=() S=() B=() t rest i go ns n running=0 failed="" left="" rc id extra
  # A finished target writes "<target> <exit code>" to this fifo; the loop
  # below blocks on it (no polling).
  mkfifo "$LOGS/done"
  exec 3<> "$LOGS/done"
  while read -r t rest; do
    # The zones are a step of their own, in the promote.
    [ "$t" != zones ] || continue
    T+=("$t")
    # What it needs, without the zones (the scheduler's list names them).
    N+=("$(tr ' ' '\n' <<< "$rest" | grep -vx zones | tr '\n' ' ' || true)")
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
    # The canary smoke's two secrets reach the scheduler alone.
    extra=()
    [ "$tt" != scheduler ] || extra=(FLEET_SMOKE_TOKEN="$FLEET_TOKEN" FLEET_SMOKE_SHARE_TO="$FLEET_SHARE")
    {
      set -m
      local r=0 child=""
      trap 'reap_pgid "$child"; exit 143' TERM INT
      if [ "$tt" = provisioning-build ]; then
        pnpm --filter "@oa/provisioning..." build > "$LOGS/$tt.log" 2>&1 3>&- &
      else
        env DEPLOY_MODE=upload VERSIONS_DIR="$VERSIONS_DIR" RELEASE_NONCE="$RELEASE_NONCE" ${extra[@]+"${extra[@]}"} \
          bash "$(path scripts/ops/deploy-hosted-platform.sh)" "$ENV_NAME" "$tt" > "$LOGS/$tt.log" 2>&1 3>&- &
      fi
      child=$!
      wait "$child" || r=$?
      echo "$tt $r" >&3
    } &
    BG_PIDS+=("$!")
  }
  while :; do
    if [ -z "$failed" ]; then
      for i in "${!T[@]}"; do
        [ -z "${S[$i]}" ] || continue
        go=1
        read -ra ns <<< "${N[$i]}"
        for n in ${ns[@]+"${ns[@]}"}; do
          [ "$(state_of "$n")" = ok ] || go=""
        done
        [ -n "$go" ] || continue
        start "$i"
        running=$((running + 1))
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
    if [ "$rc" -eq 0 ] && is_worker "$t"; then
      # A Worker that uploaded and verified left the id it will be promoted by.
      id="$(cat "$VERSIONS_DIR/$t" 2> /dev/null || true)"
      [[ "$id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "::error::$ENV_NAME $t left no version id"; rc=1; }
    fi
    if [ "$rc" -eq 0 ]; then
      S[i]=ok
      # provisioning skips its own build (deploy-hosted-platform.sh).
      if [ "$t" = provisioning-build ]; then
        export PROVISIONING_BUILT=1
      elif is_worker "$t"; then
        RES[$t]="uploaded $id"
      else
        RES[$t]="$DEPLOY_TAG"
      fi
    else
      S[i]=failed
      [ "$t" = provisioning-build ] || RES[$t]=failed
      echo "::error::$ENV_NAME $t failed (exit $rc)"
      failed="$failed $t"
    fi
    write_results
  done
  reap_bg
  for i in "${!T[@]}"; do [ -n "${S[$i]}" ] || left="$left ${T[$i]}"; done
  [ -z "$failed" ] || { echo "failed:$failed; not started:${left:- none}"; return 1; }
  [ -z "$left" ] || { echo "never started (a need is missing):$left"; return 1; }
}

# wave_deploy: today's in-order deploy, kept whole for a release with a Durable
# Object class change (no prepare, no promote: wrangler deploy and the secret
# puts, DEPLOY_MODE unset). Each target starts as soon as every target it needs has
# succeeded (deploy-waves.sh holds the needs), with its own log, shown under
# its own group when it finishes. On the first failure nothing new starts; the
# targets already deploying finish, and the run fails. provisioning's build
# runs first, beside platform-db and provision-token: every target that
# bundles workspace code waits for it.
wave_deploy() {
  local T=() N=() S=() B=() t rest i go ns n running=0 failed="" left="" rc finished=0 drilled="" started=0 cap=""
  # The drill: no Worker starts once N have started, so exactly N finish.
  case "$DRILL" in promote:*) cap="${DRILL#promote:}" ;; esac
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
      set -m
      local r=0 child=""
      trap 'reap_pgid "$child"; exit 143' TERM INT
      if [ "$tt" = provisioning-build ]; then
        pnpm --filter "@oa/provisioning..." build > "$LOGS/$tt.log" 2>&1 3>&- &
      else
        bash "$(path scripts/ops/deploy-hosted-platform.sh)" "$ENV_NAME" "$tt" > "$LOGS/$tt.log" 2>&1 3>&- &
      fi
      child=$!
      wait "$child" || r=$?
      echo "$tt $r" >&3
    } &
    BG_PIDS+=("$!")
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
        if is_worker "$t" && [ -z "$drilled" ] && [ "$DRILL" = "promote:$finished" ]; then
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
  reap_bg
  for i in "${!T[@]}"; do [ -n "${S[$i]}" ] || left="$left ${T[$i]}"; done
  [ -z "$failed" ] || { echo "failed:$failed; not started:${left:- none}"; return 1; }
  [ -z "$left" ] || { echo "never started (a need is missing):$left"; return 1; }
}

# The final check, last, and not skippable: every Worker reports the tag, the
# platform is marked verified (and read back), the fleet is woken.
final_check() {
  step shared-app bash "$(path scripts/ops/deploy-shared-app.sh)" "$ENV_NAME" --release
  local redline=""
  if [ "$ENV_NAME" = staging ]; then
    redline=1
    step redline-app bash "$(path scripts/ops/deploy-redline-app.sh)" staging --release
  fi
  # This waits out read lag, so the exact read-back after it can fail at once.
  PLATFORM_TAGS_BILLING="$BILLING" PLATFORM_TAGS_MCP_GATEWAY="$MCP_GATEWAY" PLATFORM_TAGS_REDLINE="$redline" bash "$(path scripts/ci/platform-tags.sh)" "$ENV_NAME" "$DEPLOY_TAG"
  [ -z "$redline" ] || bash "$(path apps/provisioner/shared/verify-redline.sh)" --after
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

# The Workers in promote order: each after what it needs (auth-broker and
# directory-broker, billing, the inventory, then provisioner, provisioning,
# dispatch, mcp-gateway), the scheduler after the zones.
PROMOTE_ORDER=(auth-broker directory-broker billing inventory provisioner provisioning dispatch mcp-gateway)
PROMOTED=()
FAILED_APP=""
PROMOTE_T0=""
PROMOTE_T1=""

in_targets() { case ",$TARGETS," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }

# promote_one <worker>: its one live step, the version its upload left. Returns
# 1 when it fails (FAILED_APP names it) or when the drill fires after it.
promote_one() {
  local app="$1" id
  FAILED_APP=""
  id="$(cat "$VERSIONS_DIR/$app" 2> /dev/null || true)"
  if ! [[ "$id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    echo "::error::$ENV_NAME $app has no verified version to promote"
    RES[$app]=failed
    write_results
    return 1
  fi
  RES[$app]=running
  write_results
  [ -n "$PROMOTE_T0" ] || PROMOTE_T0=$SECONDS
  if bash "$(path scripts/ops/promote-worker.sh)" "$ENV_NAME" "$app" "$id"; then
    PROMOTE_T1=$SECONDS
    RES[$app]="$DEPLOY_TAG"
    PROMOTED+=("$app")
    write_results
  else
    PROMOTE_T1=$SECONDS
    RES[$app]=failed
    FAILED_APP="$app"
    write_results
    echo "::error::$ENV_NAME $app: the promote failed"
    return 1
  fi
  # The drill: fail right after the Nth Worker's promote.
  if [ "$DRILL" = "promote:${#PROMOTED[@]}" ]; then
    echo "::error::drill fault: $DRILL_FAULT fired after $app (Worker ${#PROMOTED[@]} promoted)"
    return 1
  fi
}

# The rollback target of each Worker, read in this attempt's prepare (before any
# promote) as "<worker> <prev version id> <prev tag>": a positive read only (the
# deployments list read OK, and the chosen version's GET read OK with a
# workers/tag that is a vX.Y.Z other than DEPLOY_TAG). Anything else is unknown
# and its reason kept: a rollback changes nothing for that Worker.
declare -A ROLLBACK_TO=() ROLLBACK_WHY=()
read_rollback_targets() {
  local w line rc why
  : > "$VERSIONS_DIR/rollback-targets"
  for w in "${PROMOTE_ORDER[@]}" scheduler; do
    in_targets "$w" || continue
    rc=0
    line="$(bash "$(path scripts/ops/rollback-worker.sh)" "$ENV_NAME" "$w" --read 2> "$WORK/rollback-read.err")" || rc=$?
    if [ "$rc" -eq 0 ] && [[ "$line" =~ ^oa-[sp]-$w\ ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\ (v[0-9]+\.[0-9]+\.[0-9]+)$ ]] &&
      [ "${BASH_REMATCH[2]}" != "$DEPLOY_TAG" ]; then
      ROLLBACK_TO[$w]="${BASH_REMATCH[1]} ${BASH_REMATCH[2]}"
      echo "$w ${ROLLBACK_TO[$w]}" >> "$VERSIONS_DIR/rollback-targets"
      echo "${ROLLBACK_TO[$w]}" > "$VERSIONS_DIR/$w.prev"
      echo "rollback target of $w: ${BASH_REMATCH[2]} (${BASH_REMATCH[1]:0:8})"
    else
      why="$(sed -n 's/.*previous release unknown (\(.*\))[^)]*$/\1/p' "$WORK/rollback-read.err" | tail -1)"
      ROLLBACK_WHY[$w]="${why:-the read gave no usable answer (exit $rc)}"
      echo "rollback target of $w: unknown (${ROLLBACK_WHY[$w]})"
    fi
  done
}

# rollback_promoted: every Worker running this release's tag (this attempt's
# promotes, the failed one whose promote may have gone through before it failed,
# and any Worker already live on DEPLOY_TAG from an earlier attempt), strictly
# in reverse dependency order (scheduler -> dispatch -> provisioning ->
# provisioner -> inventory -> billing -> directory-broker -> auth-broker), back
# to the release it ran before, and only to the target read in prepare.
# A Worker without a positive read of it is skipped, said, and left as it is.
# Each rollback is read back by rollback-worker.sh. One that can't be is said
# loudly with every Worker's live release, and the rest are still rolled back.
rollback_promoted() {
  local list=() i w p found prev out rc tag bad=() skipped=() unreadable=() live
  # Every Worker that runs this release's tag, not only this attempt's
  # promotes: one promoted in attempt 1 is rolled back too. Strictly in reverse
  # dependency order; each still needs its own target read in this attempt's
  # prepare.
  for ((i = ${#PROMOTE_ORDER[@]}; i >= 0; i--)); do
    if [ "$i" -eq "${#PROMOTE_ORDER[@]}" ]; then w=scheduler; else w="${PROMOTE_ORDER[$i]}"; fi
    in_targets "$w" || continue
    # This attempt's own promotes (and the failed one) are known; the others are read.
    found=""
    for p in ${PROMOTED[@]+"${PROMOTED[@]}"}; do [ "$p" != "$w" ] || found=1; done
    if [ "$w" = "$FAILED_APP" ] || [ -n "$found" ]; then
      list+=("$w")
    elif live="$(timeout 60 bash "$(path scripts/ci/worker-tag.sh)" "$ENV_NAME" "$w" 2> /dev/null)" && [[ "$live" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      [ "$live" != "$DEPLOY_TAG" ] || list+=("$w")
    else
      echo "$w: live release unreadable; left as is"
      unreadable+=("$w")
    fi
  done
  echo "rolling back, in reverse order: ${list[*]:-nothing}"
  for w in ${list[@]+"${list[@]}"}; do
    # The target is the one recorded in this attempt's prepare, read back from its file.
    prev="$(cat "$VERSIONS_DIR/$w.prev" 2> /dev/null || true)"
    if ! [[ "$prev" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\ v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      echo "rollback skipped for $w: previous release unknown (${ROLLBACK_WHY[$w]:-no read was taken})"
      echo "$w: rollback target unknown; left as is"
      skipped+=("$w")
      continue
    fi
    rc=0
    # shellcheck disable=SC2086 # the recorded "<id> <tag>" is two words
    out="$(bash "$(path scripts/ops/rollback-worker.sh)" "$ENV_NAME" "$w" $prev 2>&1)" || rc=$?
    printf '%s\n' "$out"
    tag="$(grep '^ROLLED_BACK_TO ' <<< "$out" | tail -1 | cut -d' ' -f2 || true)"
    if [ "$rc" -eq 0 ] && [ -n "$tag" ]; then
      RES[$w]="rolled back to $tag"
    else
      RES[$w]=failed
      bad+=("$w")
    fi
    write_results
  done
  if [ "${#skipped[@]}" -gt 0 ] || [ "${#bad[@]}" -gt 0 ] || [ "${#unreadable[@]}" -gt 0 ]; then
    [ "${#bad[@]}" -eq 0 ] || echo "::error::ROLLBACK FAILED for: ${bad[*]}"
    local msg="ROLLBACK INCOMPLETE on $ENV_NAME $DEPLOY_TAG. Left as is (no rollback was made, or it failed):"
    for w in ${skipped[@]+"${skipped[@]}"} ${bad[@]+"${bad[@]}"}; do
      msg+=$'\n'"  $w: $(live_of "$w" | sed 's/^; //')"
    done
    for w in ${unreadable[@]+"${unreadable[@]}"}; do msg+=$'\n'"  $w: live release unreadable; left as is"; done
    msg+=$'\n'"What every other Worker of this attempt runs now:"
    for w in ${list[@]+"${list[@]}"}; do msg+=$'\n'"  $w: $(live_of "$w" | sed 's/^; //')"; done
    echo "::error::$msg"
    [ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf '%s\n' "$msg" >> "$GITHUB_STEP_SUMMARY"
    return 1
  fi
}

# recover: a promote failed (or the drill fired). Says who is promoted and who
# is not; attempt 1 stops there (the rerun finishes forward), attempt 2 or
# later rolls this attempt's promotes back.
recover() {
  local attempt="${GITHUB_RUN_ATTEMPT:-1}" left=() w p found
  for w in "${PROMOTE_ORDER[@]}" scheduler; do
    in_targets "$w" || continue
    found=""
    for p in ${PROMOTED[@]+"${PROMOTED[@]}"}; do [ "$p" != "$w" ] || found=1; done
    [ -n "$found" ] || left+=("$w")
  done
  echo "promoted: ${PROMOTED[*]:-none}"
  echo "not promoted: ${left[*]:-none}"
  if [ -n "$FORWARD_ONLY" ]; then
    echo "Production scheduler or App already on $DEPLOY_TAG. Repair forward with the same tag."
    return 0
  fi
  if [[ "$attempt" =~ ^[0-9]+$ ]] && [ "$attempt" -ge 2 ]; then
    if rollback_promoted; then
      echo "attempt $attempt: this attempt's promotes were rolled back (see above); the run fails"
    else
      echo "attempt $attempt: ROLLBACK INCOMPLETE (see above); the run fails"
    fi
  else
    echo "attempt ${attempt}: nothing is rolled back; the rerun finishes forward (it prepares again and promotes every Worker)"
  fi
}

# promote_window: from the first promote's start to the last one's end.
promote_window() {
  [ -n "$PROMOTE_T0" ] || return 0
  local line="promote window: $((PROMOTE_T1 - PROMOTE_T0)) s (first versions deploy to last promote end)"
  echo "$line"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$line" >> "$GITHUB_STEP_SUMMARY"
}

# post_promote <target>: what needs the live Worker, after its promote
# (deploy-hosted-platform.sh, DEPLOY_MODE=post-promote).
post_promote() {
  VERSIONS_DIR="$VERSIONS_DIR" DEPLOY_MODE=post-promote bash "$(path scripts/ops/deploy-hosted-platform.sh)" "$ENV_NAME" "$1"
}

# promote_workers: the live steps, up to and including the scheduler and the
# checks on the live Workers. A failure of a promote, of the inventory cleanup
# or of the zones (all before the scheduler's promote) is recovered here;
# a failure after the scheduler's promote finishes forward on the rerun.
promote_workers() {
  local w
  for w in "${PROMOTE_ORDER[@]}"; do
    in_targets "$w" || continue
    promote_one "$w" || { recover; return 1; }
  done
  # The retired inventory key goes once the inventory runs the new release.
  post_promote inventory || { recover; return 1; }
  # After every target above passed, so a route never sends traffic to a
  # Worker before its new release is ready.
  step zones bash "$(path scripts/ops/hosted-zones.sh)" "$ENV_NAME" apply || { recover; return 1; }
  # The scheduler, last: its tag is the fleet's target, so it moves only once
  # every other target, the zones included, has succeeded.
  promote_one scheduler || { recover; return 1; }
  # What an upload could not read: the live bundle, cron triggers and Workers Logs.
  for w in billing provisioner provisioning dispatch mcp-gateway scheduler; do
    in_targets "$w" || continue
    post_promote "$w" || return 1
  done
}

# deploy_in_order: today's path for a release with a Durable Object class
# change: every target deployed in order (wave_deploy), then the zones, the
# scheduler last, then the same final check. No upload phase, no promote phase.
deploy_in_order() {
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
  if [ -n "${DRILL_LAST_WORKER:-}" ] && [ "$DRILL" = "promote:$DRILL_LAST_WORKER" ]; then
    echo "::error::drill fault: $DRILL_FAULT fired after scheduler (Worker $DRILL_LAST_WORKER finished)"
    return 1
  fi
  final_check
}

promote() {
  local rc=0
  promote_workers || rc=$?
  promote_window
  [ "$rc" -eq 0 ] || return "$rc"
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
  bash "$(path scripts/ops/deploy-shared-app.sh)" "$ENV_NAME" --prepare
  [ "$ENV_NAME" != staging ] || bash "$(path scripts/ops/deploy-redline-app.sh)" staging --prepare
  if [ -n "$INORDER" ]; then
    # A release with a class change: no prepare, today's path.
    if [ "$DRILL" = upload:last ]; then
      echo "::error::drill fault: $DRILL_FAULT has no prepare to fire after in this release (a Durable Object class change deploys in order)"
      return 1
    fi
    deploy_in_order
    DONE=1
    bash "$(path scripts/ci/deploy-token-expiry.sh)" "$ENV_NAME"
    local summary="$ENV_NAME $DEPLOY_TAG: platform verified (every Worker runs the tag; fleet wake queued; fleet coverage is tracked separately via fleet_done:${DEPLOY_TAG#v})"
    echo "$summary"
    [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$summary" >> "$GITHUB_STEP_SUMMARY"
    return
  fi
  local upload_rc=0
  upload_wave || upload_rc=$?
  if [ "$upload_rc" -ne 0 ]; then
    # On attempt 2+, Workers promoted in attempt 1 may still be live on
    # DEPLOY_TAG; read rollback targets and run recovery rather than leaving
    # them stranded on DEPLOY_TAG.
    local attempt="${GITHUB_RUN_ATTEMPT:-1}"
    if [[ "$attempt" =~ ^[0-9]+$ ]] && [ "$attempt" -ge 2 ]; then
      read_rollback_targets
      recover
    fi
    return "$upload_rc"
  fi
  # The rollback targets, read now (read-only), before any promote.
  read_rollback_targets
  # The drill: every Worker is uploaded and verified, none is promoted.
  if [ "$DRILL" = upload:last ]; then
    echo "::error::drill fault: $DRILL_FAULT fired after the last upload; nothing is promoted"
    return 1
  fi
  promote
  DONE=1
  bash "$(path scripts/ci/deploy-token-expiry.sh)" "$ENV_NAME"
  local summary="$ENV_NAME $DEPLOY_TAG: platform verified (every Worker runs the tag; fleet wake queued; fleet coverage is tracked separately via fleet_done:${DEPLOY_TAG#v})"
  echo "$summary"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$summary" >> "$GITHUB_STEP_SUMMARY"
}
main
