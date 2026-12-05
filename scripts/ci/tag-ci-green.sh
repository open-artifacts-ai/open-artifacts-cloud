#!/usr/bin/env bash
# The CI guard of deploy-hosted-platform.yml: the deploy no longer re-runs the
# Workers' package tests, so it refuses unless CI already ran them, green, on
# exactly the code being deployed. Read-only (`gh api`, GH_TOKEN with contents:
# read and actions: read). Fails closed: exit 1, naming the failed check, unless
# BOTH hold:
#   1. cloud CI (this repo, ci.yml) is green on the tag's commit, which is on
#      main: the private Workers (provisioner, provisioning, dispatch,
#      scheduler, inventory, billing, admin) and their scripts. Any completed
#      ci.yml run whose head sha is EXACTLY the tag's commit counts, on any
#      branch or event (the pin-land/* run that put the commit on main
#      included), if every required job reads success through gh-reading.ts and
#      ran in the run's latest attempt (scripts/ci/ci-green-at-sha.ts). Not a
#      tree-equal commit, not a subset of jobs, not a failed-only rerun. A
#      flake on main's push run can't strand a commit that already passed CI
#      in full; unknown or missing refuses, and red refuses unless another run
#      at the same sha is green;
#   2. public CI (PUBLIC_REPO, ci.yml) is green on the exact commit PUBLIC_PIN
#      names at the tag's commit (push or merge_group run, that head_sha): the
#      public Workers cloud CI never tests (auth-broker, directory-broker) and
#      the public packages the private ones build on.
# Public CI is judged by its PUBLIC_REQUIRED jobs only: the run's overall
# conclusion and non-required jobs (public-only) are ignored.
# "Green" is the latest attempt's: the run completed, and each required job
# (REQUIRED / PUBLIC_REQUIRED below) completed with success exactly once in it.
# A missing, red or unreadable run, or any API error, is a refusal, never a pass.
# The tag resolves through its ref (peeling an annotated tag), never through a
# commit lookup by name.
# No waiting (cloud #729): a run that is missing, queued or still running is a
# refusal at once; run the guard again when CI has finished.
# Usage: scripts/ci/tag-ci-green.sh vX.Y.Z
#        scripts/ci/tag-ci-green.sh --sha <cloud-sha> <public-sha>
set -euo pipefail

mode=""
tag=""
sha=""
psha=""
if [ "$#" -eq 1 ]; then
  mode=tag
  tag="$1"
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "tag must be a stable vX.Y.Z" >&2; exit 2; }
elif [ "$#" -eq 3 ] && [ "$1" = --sha ]; then
  mode=sha
  sha="$2"
  psha="$3"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "cloud sha must be a full 40-char hex sha" >&2; exit 2; }
  [[ "$psha" =~ ^[0-9a-f]{40}$ ]] || { echo "public sha must be a full 40-char hex sha" >&2; exit 2; }
else
  echo "usage: $0 vX.Y.Z | --sha <cloud-sha> <public-sha>" >&2
  exit 2
fi
: "${GH_TOKEN:?GH_TOKEN is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
PUBLIC_REPO="${PUBLIC_REPO:-open-artifacts-ai/open-artifacts}"
repo_re='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
[[ "$GITHUB_REPOSITORY" =~ $repo_re ]] || { echo "bad GITHUB_REPOSITORY" >&2; exit 2; }
[[ "$PUBLIC_REPO" =~ $repo_re ]] || { echo "bad PUBLIC_REPO" >&2; exit 2; }
C="repos/$GITHUB_REPOSITORY"
P="repos/$PUBLIC_REPO"

# This repo's ci.yml jobs (every one runs on a push to main; none is path-filtered).
REQUIRED=(scripts overlay overlay-action lint "e2e (provisioning)" "e2e (admin)")
# Public ci.yml's required checks (its test and e2e jobs aggregate the shards).
PUBLIC_REQUIRED=(lint typecheck test authz-matrix build no-test-hooks released-migrations-frozen e2e)

judge_run=1 # 1: the run's overall conclusion must be success; 0: only the required jobs

fail() { echo "CI guard failed: $1" >&2; exit 1; }
api() {
  local body
  body="$(gh api -X GET "$2" 2> /dev/null)" || fail "$1: GitHub API error"
  jq -e . > /dev/null 2>&1 <<< "$body" || fail "$1: unparsable response"
  printf '%s' "$body"
}

# jobs_state <repo-path> <run-id> <required-job>...: prints "ok" or the first
# problem; the latest attempt's jobs only. A job counts as finished when its
# status is completed, or when it carries a string conclusion and an ISO-8601 UTC completed_at:
# GitHub's jobs API can leave a stale status "in_progress" on a finished job
# inside a completed run (#702). Its conclusion must still be success.
jobs_state() {
  local r="$1" id="$2" jobs j got
  shift 2
  jobs="$(gh api -X GET "$r/actions/runs/$id/jobs?filter=latest&per_page=100" 2> /dev/null)" || { echo "jobs: GitHub API error"; return 0; }
  jq -e '(.total_count // -1) <= (.jobs | length)' > /dev/null 2>&1 <<< "$jobs" || { echo "jobs: more than one page, or unreadable"; return 0; }
  for j in "$@"; do
    got="$(jq -r --arg n "$j" '[.jobs[] | select(.name == $n)] | if length == 1 then (if (.[0].status == "completed" or ((.[0].conclusion | type == "string" and . != "") and (.[0].completed_at | type == "string" and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$")))) then (.[0].conclusion // "unknown") else "not completed" end) else "missing" end' <<< "$jobs" 2> /dev/null)" || got=unreadable
    [ "$got" = success ] || { echo "job $j: $got"; return 0; }
  done
  echo ok
}

# check_green <label> <repo-path> <sha> <runs-query> <events-json> <required-job>...:
# the latest ci.yml run at <sha> of one of the events must already be complete
# and green, with every required job green. One read, no waiting.
check_green() {
  local label="$1" r="$2" s="$3" q="$4" events="$5" run id status st
  shift 5
  run="$(api "$label run" "$r/actions/workflows/ci.yml/runs?$q&head_sha=$s&per_page=100" |
    jq -c --arg s "$s" --argjson ev "$events" '[.workflow_runs[] | select(.head_sha == $s and (.event as $e | $ev | index($e)))] | sort_by(.created_at) | last // empty')" ||
    fail "$label run: unreadable"
  [ -n "$run" ] || fail "no $label push/merge-queue run for $s"
  id="$(jq -r '.id' <<< "$run")"
  [[ "$id" =~ ^[0-9]+$ ]] || fail "$label run: bad id"
  status="$(jq -r '.status' <<< "$run")"
  [ "$status" = completed ] || fail "$label run $id for $s is $status, not finished"
  # Cloud: every job is required, so the run's overall result counts.
  # Public: only PUBLIC_REQUIRED jobs count (a non-required job such as
  # public-only may fail the run without blocking main).
  if [ "$judge_run" = 1 ]; then
    [ "$(jq -r '.conclusion' <<< "$run")" = success ] || fail "$label run $id for $s: $(jq -r '.conclusion' <<< "$run")"
  fi
  st="$(jobs_state "$r" "$id" "$@")"
  [ "$st" = ok ] || fail "$label run $id for $s: $st"
  echo "CI guard: $label run $id is green on $s"
}

if [ "$mode" = tag ]; then
  # The tag's commit, through the tag ref; an annotated tag is peeled to its commit.
  obj="$(api "ref of $tag" "$C/git/ref/tags/$tag" | jq -c '.object // empty')"
  for _ in 1 2 3; do
    [ "$(jq -r '.type // empty' <<< "$obj")" = tag ] || break
    obj="$(api "tag object of $tag" "$C/git/tags/$(jq -r '.sha // empty' <<< "$obj")" | jq -c '.object // empty')"
  done
  [ "$(jq -r '.type // empty' <<< "$obj")" = commit ] || fail "$tag: does not point at a commit"
  sha="$(jq -r '.sha // empty' <<< "$obj")"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || fail "commit of $tag: not found"
  label="$tag"
else
  label="$sha"
fi
cmp="$(api "$label on main" "$C/compare/main...$sha" | jq -r '.status // empty')"
case "$cmp" in identical | behind) ;; *) fail "$label on main: $sha is not on main ($cmp)" ;; esac

here="$(dirname "${BASH_SOURCE[0]}")"
# Exact sha only: not a tree-equal commit, not a subset of jobs, not a failed-only rerun.
cloud_out="$(node --experimental-strip-types --no-warnings "$here/ci-green-at-sha.ts" "$GITHUB_REPOSITORY" "$sha" "${REQUIRED[@]}" 2>&1)" ||
  fail "cloud CI: $cloud_out"
echo "CI guard: cloud CI: $cloud_out"

if [ "$mode" = tag ]; then
  # Public CI on the exact public commit this tag's code is built on (PUBLIC_PIN
  # at the tag's commit). Public has no push to main: its main commits are the
  # merge queue's commits, so a merge_group run (or a push run) at that sha counts.
  pin="$(gh api -X GET -H "Accept: application/vnd.github.raw+json" "$C/contents/PUBLIC_PIN?ref=$sha" 2> /dev/null)" || fail "PUBLIC_PIN at $sha: GitHub API error"
  psha="$(printf '%s\n' "$pin" | sed -n 's/^sha=//p')"
  [[ "$psha" =~ ^[0-9a-f]{40}$ ]] || fail "PUBLIC_PIN at $sha: no sha"
fi
judge_run=0
check_green "public CI" "$P" "$psha" "per_page=100" '["push","merge_group"]' "${PUBLIC_REQUIRED[@]}"

echo "CI guard: $label ($sha) passed cloud CI and public CI ($psha)"
