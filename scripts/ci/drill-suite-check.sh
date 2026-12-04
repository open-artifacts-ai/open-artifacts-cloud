#!/usr/bin/env bash
# drill-suite-check.sh <repo> <tag> <tag-sha>
#
# A release drill (release.yml, inputs.drill) calls the red-line suite with
# the prod probe off, and the suite that runs is the tag's: redline-staging
# checks out refs/tags/<tag>. A tag whose suite predates cloud #741 has no
# REDLINE_NO_PROD handling; its prod-clean case would throw "prod probe not
# configured" after staging was already deployed. The build job runs this
# before any deploy: it reads tests/redline/capabilities.json at the tag's
# commit (contents API, read-only) and refuses unless it says
# "noProd": true. A missing file, any other answer, or a read error refuses.
set -euo pipefail
[ $# -eq 3 ] || { echo "::error::usage: drill-suite-check.sh <repo> <tag> <tag-sha>"; exit 1; }
repo=$1 tag=$2 sha=$3
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::tag sha '$sha' is not a full sha"; exit 1; }
err=$(mktemp)
trap 'rm -f "$err"' EXIT
if ! caps=$(gh api -H "Accept: application/vnd.github.raw+json" "repos/$repo/contents/tests/redline/capabilities.json?ref=$sha" 2> "$err"); then
  if grep -q '(HTTP 404)' "$err"; then
    echo "::error::$tag ($sha) has the red-line suite from before no-prod support (cloud #741): a drill would deploy staging, then fail red-line. Drill a tag cut after #741 merged."
  else
    cat "$err" >&2
    echo "::error::could not read $tag's tests/redline/capabilities.json; refusing the drill"
  fi
  exit 1
fi
if jq -e '.noProd == true' <<< "$caps" > /dev/null 2>&1; then
  echo "$tag ($sha): the red-line suite supports the prod probe off (no-prod)"
  exit 0
fi
echo "::error::$tag ($sha): tests/redline/capabilities.json does not say \"noProd\": true; a drill needs the no-prod red-line suite (cloud #741)"
exit 1
