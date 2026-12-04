#!/usr/bin/env bash
# Attach release files to a GitHub release, resuming after a partial upload.
#
# Usage: attach-release.sh <tag> <env> <dir>
#   <env> is staging or prod. Every file <dir>/oa-release-<env>-* is attached
#   to release <tag> of $REPO (required env var). GH_TOKEN comes from env.
#
# Cloud #729 PR 2: a rerun of build after a partial asset upload attaches the
# missing files and ends green. Different bytes under the same name still
# refuse. Nothing is ever overwritten.
#
# For each local file:
#   asset exists, same bytes      -> skip
#   asset exists, different bytes -> error, exit 1
#   asset missing                 -> upload that file
# A remote oa-release-<env>-* asset with no local file is an error.
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: attach-release.sh <tag> <env> <dir>" >&2
  exit 2
fi
TAG="$1"
ENVN="$2"
DIR="$3"

if ! [[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "attach-release: bad tag '$TAG'" >&2
  exit 2
fi
case "$ENVN" in
  staging | prod) ;;
  *)
    echo "attach-release: env must be staging or prod, got '$ENVN'" >&2
    exit 2
    ;;
esac
: "${REPO:?attach-release: REPO is required}"
[ -d "$DIR" ] || { echo "attach-release: no such directory $DIR" >&2; exit 1; }

PREFIX="oa-release-${ENVN}-"
shopt -s nullglob
files=("$DIR/${PREFIX}"*)
shopt -u nullglob
if [ "${#files[@]}" -eq 0 ]; then
  echo "attach-release: no ${PREFIX}* files in $DIR" >&2
  exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

remote="$(gh release view "$TAG" --repo "$REPO" --json assets -q '.assets[].name')"

# Remote assets for this env must all have a local file.
while IFS= read -r name; do
  case "$name" in
    "${PREFIX}"*)
      [ -f "$DIR/$name" ] || {
        echo "attach-release: unexpected asset $name on $TAG has no local file" >&2
        exit 1
      }
      ;;
  esac
done <<<"$remote"

# Check every existing asset before uploading anything.
missing=()
for f in "${files[@]}"; do
  name="$(basename "$f")"
  if grep -Fxq -- "$name" <<<"$remote"; then
    mkdir -p "$tmp/dl"
    gh release download "$TAG" --repo "$REPO" --pattern "$name" --dir "$tmp/dl"
    if [ "$(sha256sum <"$tmp/dl/$name")" != "$(sha256sum <"$f")" ]; then
      echo "attach-release: $name on $TAG has different bytes than the local file; refusing" >&2
      exit 1
    fi
    echo "attach-release: $name already attached, same bytes"
  else
    missing+=("$f")
  fi
done

for f in ${missing[@]+"${missing[@]}"}; do
  echo "attach-release: uploading $(basename "$f")"
  gh release upload "$TAG" --repo "$REPO" "$f"
done
