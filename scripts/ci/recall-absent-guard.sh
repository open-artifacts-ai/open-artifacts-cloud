#!/usr/bin/env bash
# recall-absent-guard.sh <overlay-dir>
#
# Hosted uploads neither recall binding (AI, RECALL_INDEX; cloud#744), so the
# pinned server must work without them and fall back to keyword search. This
# checks that by behaviour on every pin:
#   - the server reads neither binding (pins before public #3856): pass;
#   - it reads them: both are optional in apps/server/src/env.ts, and the
#     public suite's own no-bindings tests in
#     apps/server/test/user-words.recall.test.ts ("no bindings means keyword
#     mode", "never throws, without the bindings") run and both pass.
# Anything else fails. Needs the overlay installed and the server generated.
#
# Exit 0 on a pass, 1 on a failure, 2 on bad usage.
set -uo pipefail
[ "$#" -eq 1 ] || { echo "usage: recall-absent-guard.sh <overlay-dir>" >&2; exit 2; }
OVL=$(cd "$1" 2> /dev/null && pwd -P) || { echo "::error::overlay dir not found: $1"; exit 1; }
SRV="$OVL/apps/server"
[ -d "$SRV/src" ] || { echo "::error::no apps/server/src in $OVL"; exit 1; }

if ! grep -rqE '\benv\.(AI|RECALL_INDEX)\b|\bRECALL_INDEX\b' "$SRV/src"; then
  echo "recall guard: the pinned server reads neither AI nor RECALL_INDEX; nothing to run"
  exit 0
fi

fail() { echo "::error::recall guard: $*"; exit 1; }
for b in AI RECALL_INDEX; do
  grep -qE "^\s*${b}\?:" "$SRV/src/env.ts" \
    || fail "$b is not optional in apps/server/src/env.ts; hosted uploads no $b (cloud#744)"
done
T=test/user-words.recall.test.ts
NAMES=("no bindings means keyword mode" "never throws, without the bindings")
[ -f "$SRV/$T" ] || fail "the server reads the recall bindings but $T is missing: no no-bindings test to run"
for n in "${NAMES[@]}"; do
  grep -qF "$n" "$SRV/$T" || fail "$T has no test named \"$n\""
done

out=$(mktemp)
trap 'rm -f "$out"' EXIT
pat="${NAMES[0]}|${NAMES[1]}"
(cd "$SRV" && pnpm exec vitest run "$T" -t "$pat" --reporter=json --outputFile="$out") \
  || fail "the no-bindings tests failed"
passed=$(node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const names = process.argv.slice(2);
  const ok = r.testResults.flatMap((f) => f.assertionResults)
    .filter((a) => a.status === "passed");
  console.log(names.filter((n) => ok.some((a) => a.fullName.includes(n))).length);
' "$out" "${NAMES[@]}" 2> /dev/null) || passed=0
[ "$passed" = 2 ] || fail "expected both no-bindings tests to pass, saw $passed"
echo "recall guard: the pinned server works without AI and RECALL_INDEX (keyword fallback; both tests passed)"
