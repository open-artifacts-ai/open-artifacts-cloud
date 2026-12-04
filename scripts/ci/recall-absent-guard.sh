#!/usr/bin/env bash
# recall-absent-guard.sh <overlay-dir>
#
# Hosted uploads neither recall binding (AI, RECALL_INDEX; cloud#744), so the
# pinned server must work without them and fall back to keyword search. This
# checks that by behaviour on every pin:
#   - absence shown (pins before public #3856): env.ts declares neither
#     binding and no source under apps/server/src names either one, through
#     any receiver; a read error is never taken for absence: pass;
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

fail() { echo "::error::recall guard: $*"; exit 1; }
[ -r "$SRV/src/env.ts" ] || fail "apps/server/src/env.ts is missing or unreadable"

# The shortcut needs absence shown, not assumed: env.ts declares neither
# binding AND no source names either one as a property or key, through any
# receiver (env.AI, bindings.AI, b["AI"], ...). grep: 0 found, 1 none, 2 a read
# error, which fails (never "none").
grep -qE '^[[:space:]]*(readonly[[:space:]]+)?(AI|RECALL_INDEX)[[:space:]]*\??[[:space:]]*:' "$SRV/src/env.ts"
decl=$?
[ "$decl" -le 1 ] || fail "could not read apps/server/src/env.ts"
grep -rqE "\.(AI|RECALL_INDEX)\b|\[[[:space:]]*[\"'\`](AI|RECALL_INDEX)[\"'\`][[:space:]]*\]|\bRECALL_INDEX\b" "$SRV/src"
reads=$?
[ "$reads" -le 1 ] || fail "could not read every file under apps/server/src"
if [ "$decl" = 1 ] && [ "$reads" = 1 ]; then
  echo "recall guard: the pinned server reads neither AI nor RECALL_INDEX (env.ts declares neither, no source names them); nothing to run"
  exit 0
fi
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
