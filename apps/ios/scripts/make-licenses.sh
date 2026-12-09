#!/usr/bin/env bash
# Writes the open-source licences that the app shows (Settings › Licences) as plain text files in App/Resources,
# from the LICENSE files of the packages. The app reads them from its bundle: no network.
#
#   App/Resources/Licenses.txt              Phosphor Icons, WebRTC, swift-markdown (and swift-cmark, which it builds)
#   App/Resources/Licenses-libtailscale.txt libtailscale (the app shows it only in a build with TailscaleKit)
#
# The package checkouts come from a build (Xcode's SourcePackages); give the folder as $1, or the script takes
# .build/*/SourcePackages/checkouts. libtailscale's LICENSE comes from .build/libtailscale (scripts/build-tailscale.sh);
# with no clone, from GitHub at the pinned commit of build-tailscale.sh.
# Run it again after a package version changes, then commit the two files.
set -euo pipefail

IOS="$(cd "$(dirname "$0")/.." && pwd)"
CHECKOUTS="${1:-}"
if [ -z "$CHECKOUTS" ]; then
  CHECKOUTS="$(ls -d "$IOS"/.build/*/SourcePackages/checkouts 2>/dev/null | head -1 || true)"
fi
if [ -z "$CHECKOUTS" ] || [ ! -d "$CHECKOUTS/WebRTC" ] || [ ! -d "$CHECKOUTS/swift-markdown" ]; then
  echo "No package checkouts. Build the app one time (xcodebuild … -derivedDataPath .build/dd), or give the checkouts folder."
  exit 2
fi
OUT="$IOS/App/Resources"

section() {   # name, version line, licence file
  printf '%s\n%s\n\n' "$1" "$2"
  cat "$3"
  printf '\n\n%s\n\n' '----------------------------------------------------------------------'
}

{
  printf 'Dispatch for iPhone uses these open-source packages. Their licences follow.\n\n'
  printf '%s\n\n' '----------------------------------------------------------------------'
  # The Phosphor file starts with its own name line.
  cat "$IOS/App/Resources/PHOSPHOR-LICENSE"
  printf '\n\n%s\n\n' '----------------------------------------------------------------------'
  section "WebRTC" "https://github.com/stasel/WebRTC, version 158.0.0 (the WebRTC project's code, BSD 3-Clause)." "$CHECKOUTS/WebRTC/LICENSE.md"
  section "swift-markdown" "https://github.com/swiftlang/swift-markdown, version 0.9.0, Apache License 2.0." "$CHECKOUTS/swift-markdown/LICENSE.txt"
  section "swift-cmark (used by swift-markdown)" "https://github.com/swiftlang/swift-cmark." "$CHECKOUTS/swift-cmark/COPYING"
} > "$OUT/Licenses.txt"

COMMIT="$(sed -n 's/^LIBTAILSCALE_COMMIT="\([0-9a-f]*\)".*/\1/p' "$IOS/scripts/build-tailscale.sh")"
TS_LICENSE="$IOS/.build/libtailscale/LICENSE"
TMP=""
if [ ! -f "$TS_LICENSE" ]; then
  TMP="$(mktemp)"
  curl -fsSL "https://raw.githubusercontent.com/tailscale/libtailscale/$COMMIT/LICENSE" -o "$TMP"
  TS_LICENSE="$TMP"
fi
section "libtailscale" "https://github.com/tailscale/libtailscale, commit $COMMIT, BSD 3-Clause." "$TS_LICENSE" > "$OUT/Licenses-libtailscale.txt"
[ -n "$TMP" ] && rm -f "$TMP"
echo "Wrote $OUT/Licenses.txt and $OUT/Licenses-libtailscale.txt"
