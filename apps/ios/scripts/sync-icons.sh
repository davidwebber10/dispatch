#!/usr/bin/env bash
# Downloads the Phosphor icons that the app uses (scripts/icons.txt) from phosphor-icons/core
# (MIT) at a fixed tag, and writes one template image set for each icon in
# App/Resources/Icons.xcassets. The files are in git, so a build needs no network.
# Run it again after a change to scripts/icons.txt, and add the case to IconName.
set -euo pipefail

TAG="v2.0.8"
BASE="https://raw.githubusercontent.com/phosphor-icons/core/$TAG"
IOS="$(cd "$(dirname "$0")/.." && pwd)"
LIST="$IOS/scripts/icons.txt"
CATALOG="$IOS/App/Resources/Icons.xcassets"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fetch() {  # fetch <url> <file>: stops on an answer that is not 200
  local code
  code=$(curl -sS -L -o "$2" -w '%{http_code}' "$1")
  if [ "$code" != "200" ]; then echo "HTTP $code for $1" >&2; exit 1; fi
}

rm -rf "$CATALOG"
mkdir -p "$CATALOG"
printf '{\n  "info" : { "author" : "xcode", "version" : 1 }\n}\n' > "$CATALOG/Contents.json"

count=0
while read -r name weight; do
  [ -z "${name:-}" ] && continue
  case "$weight" in
    regular) file="$name" ;;
    fill) file="$name-fill" ;;
    *) echo "Unknown weight '$weight' for $name" >&2; exit 1 ;;
  esac
  fetch "$BASE/assets/$weight/$file.svg" "$TMP/$file.svg"
  set="$CATALOG/ph-$file.imageset"
  mkdir -p "$set"
  sed 's/fill="currentColor"/fill="#000"/' "$TMP/$file.svg" > "$set/$file.svg"
  cat > "$set/Contents.json" <<JSON
{
  "images" : [ { "filename" : "$file.svg", "idiom" : "universal" } ],
  "info" : { "author" : "xcode", "version" : 1 },
  "properties" : {
    "preserves-vector-representation" : true,
    "template-rendering-intent" : "template"
  }
}
JSON
  count=$((count + 1))
done < "$LIST"

fetch "$BASE/LICENSE" "$TMP/LICENSE"
{ echo "Phosphor Icons, https://github.com/phosphor-icons/core, tag $TAG."; echo; cat "$TMP/LICENSE"; } > "$IOS/App/Resources/PHOSPHOR-LICENSE"
echo "Wrote $count image sets and PHOSPHOR-LICENSE."
