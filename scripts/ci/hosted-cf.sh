# shellcheck shell=bash
# Sourced by the hosted CI scripts (hosted-resource-ids.sh, hosted-r2-key.sh):
# Cloudflare API reads with the one Environment token, CLOUDFLARE_API_TOKEN.
# The token reaches curl on stdin (-K -), never argv, and is never printed. Every
# failure exits 1, except cf_ok's opt-in lag code (exit 3, below). Callers add
# `|| exit 1` to each $(...) of these: bash 3.2 has no inherit_errexit.

: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
# Also keeps the curl config line below well-formed (no quote, no newline).
[[ "$CLOUDFLARE_API_TOKEN" =~ ^[A-Za-z0-9._~+/=-]+$ ]] || { echo "CLOUDFLARE_API_TOKEN has unexpected characters" >&2; exit 1; }
CF=https://api.cloudflare.com/client/v4

# cf_ok <path> <what> [lag code]: the body of GET $CF<path> when .success is
# true; else names <what> with Cloudflare's errors (never a token) and exits 1.
# One transient failure (a network error, an HTTP 5xx or 429) is retried once
# after CF_RETRY_SLEEP seconds (default 2), one stderr line naming it.
# With [lag code] (a number), an answer whose errors all carry that code exits 3
# instead, after the same message: read-after-write lag a caller may retry.
cf_ok() {
  local body out code attempt why
  # Seconds between the one retry; tests set 0.
  local nap="${CF_RETRY_SLEEP:-2}"
  [[ "$nap" =~ ^[0-9]{1,2}$ ]] || { echo "CF_RETRY_SLEEP must be 0-99 seconds" >&2; exit 1; }
  for attempt in 1 2; do
    why=""
    # The status code rides on the last line (write-out, in the stdin config).
    if out="$(printf 'header = "Authorization: Bearer %s"\nwrite-out = "\\n%%{http_code}"\n' "$CLOUDFLARE_API_TOKEN" | curl -sS -K - "$CF$1")"; then
      code="${out##*$'\n'}"
      if [[ "$code" =~ ^[0-9]{3}$ ]]; then body="${out%$'\n'*}"; else code=""; body="$out"; fi
      # Only a 5xx or 429 is transient; any other answer is final.
      if [[ "$code" =~ ^5[0-9][0-9]$ || "$code" = 429 ]]; then why="HTTP $code"; else break; fi
    else
      why="network error"
    fi
    if [ "$attempt" = 1 ]; then
      echo "$2: $why, retrying once in ${nap}s" >&2
      sleep "$nap"
    else
      # Still failing: a 5xx/429 answer falls through to the answer check below.
      [ "$why" = "network error" ] && { echo "$2 failed: network error" >&2; exit 1; }
    fi
  done
  if [ "$(jq -r '.success' <<< "$body" 2> /dev/null)" != true ]; then
    echo "$2 failed: $(jq -c '.errors' <<< "$body" 2> /dev/null || echo 'unparsable response')" >&2
    if [[ "${3:-}" =~ ^[0-9]+$ ]] &&
      jq -e --argjson c "$3" '(.errors | type == "array" and length > 0) and all(.errors[]; .code == $c)' <<< "$body" > /dev/null 2>&1; then
      exit 3
    fi
    exit 1
  fi
  printf '%s' "$body"
}

# list_all <path, ending in ? or &> <per_page> <what>: every page's .result as
# one JSON array. total_pages is trusted when Cloudflare sends it; only without
# it does a short page end the list (as provision's cf.ts).
list_all() {
  local path="$1" per="$2" what="$3" page body all='[]' n pages
  for ((page = 1; page <= 100; page++)); do
    body="$(cf_ok "${path}per_page=$per&page=$page" "$what")" || exit 1
    jq -e '.result | type == "array"' <<< "$body" > /dev/null || { echo "$what failed: no result list" >&2; exit 1; }
    all="$(jq -c --argjson a "$all" '$a + .result' <<< "$body")" || exit 1
    n="$(jq '.result | length' <<< "$body")" || exit 1
    pages="$(jq -r '.result_info.total_pages | if type == "number" then . else "" end' <<< "$body")" || exit 1
    if [ -n "$pages" ]; then
      [ "$page" -lt "$pages" ] || { printf '%s' "$all"; return 0; }
    elif [ "$n" -lt "$per" ]; then
      printf '%s' "$all"
      return 0
    fi
  done
  echo "$what failed: the listing did not end after 100 pages" >&2
  exit 1
}

# one <list> <name field> <name> <id field> <what>: the id of the one entry
# whose name is exactly <name>; 0 or 2+ matches exit 1, naming it.
one() {
  local n
  n="$(jq --arg k "$2" --arg w "$3" '[.[] | select(.[$k] == $w)] | length' <<< "$1")" || exit 1
  [ "$n" = 1 ] || { echo "$5 $3: $n found, want exactly one" >&2; exit 1; }
  jq -r --arg k "$2" --arg w "$3" --arg i "$4" '.[] | select(.[$k] == $w) | .[$i] // ""' <<< "$1"
}
