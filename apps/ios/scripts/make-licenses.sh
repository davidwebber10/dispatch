#!/usr/bin/env bash
# Writes the open-source licences that the app shows (Settings › Licences) as plain text files in App/Resources,
# from the LICENSE files of the packages. The app reads them from its bundle: no network.
#
#   App/Resources/Licenses.txt              Phosphor Icons, WebRTC, swift-markdown (and swift-cmark, which it builds)
#   App/Resources/Licenses-libtailscale.txt libtailscale, the Go standard library and each Go module that the
#                                           library builds in (the app shows it only in a build with TailscaleKit)
#
# The package checkouts come from a build (Xcode's SourcePackages); give the folder as $1, or the script takes
# .build/*/SourcePackages/checkouts. libtailscale's LICENSE comes from .build/libtailscale (scripts/build-tailscale.sh);
# with no clone, from GitHub at the pinned commit of build-tailscale.sh. The Go modules come from the clone, offline:
# `go list -deps` for the build of build-tailscale.sh (GOOS=ios GOARCH=arm64, tags ios,ts_omit_logtail), with
# GOPROXY=off, so each module must be in the module cache already (build-tailscale.sh put it there). The clone's
# folder can be given as LIBTAILSCALE_DIR.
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
TS_DIR="${LIBTAILSCALE_DIR:-$IOS/.build/libtailscale}"
if [ ! -f "$TS_DIR/go.mod" ]; then
  echo "No libtailscale clone at $TS_DIR. Run scripts/build-tailscale.sh one time, or give LIBTAILSCALE_DIR."
  exit 2
fi
MODULES="$(cd "$TS_DIR" && GOFLAGS=-mod=mod GOPROXY=off GOOS=ios GOARCH=arm64 CGO_ENABLED=1 \
  go list -tags ios,ts_omit_logtail -deps -f '{{with .Module}}{{.Path}} {{.Version}} {{.Dir}}{{end}}' . | sort -u)"
GOROOT_DIR="$(go env GOROOT)"
GO_LICENSE="$GOROOT_DIR/LICENSE"
[ -f "$GO_LICENSE" ] || GO_LICENSE="$GOROOT_DIR/../LICENSE"     # Homebrew keeps it one folder up
TS_LICENSE="$TS_DIR/LICENSE"
TMP=""
if [ ! -f "$TS_LICENSE" ]; then
  TMP="$(mktemp)"
  curl -fsSL "https://raw.githubusercontent.com/tailscale/libtailscale/$COMMIT/LICENSE" -o "$TMP"
  TS_LICENSE="$TMP"
fi
{
  section "libtailscale" "https://github.com/tailscale/libtailscale, commit $COMMIT, BSD 3-Clause." "$TS_LICENSE"
  section "The Go standard library" "https://go.dev, $(go env GOVERSION)." "$GO_LICENSE"
  while read -r path version dir; do
    [ -n "$dir" ] || continue                                # libtailscale itself (no version: two fields; above)
    found=0
    for f in "$dir"/LICENSE* "$dir"/LICENCE* "$dir"/COPYING* "$dir"/PATENTS; do
      [ -f "$f" ] || continue
      section "$path" "$path $version ($(basename "$f"))." "$f"
      found=1
    done
    if [ "$found" = 0 ]; then echo "No licence file in the module $path $version." >&2; exit 1; fi
  done <<< "$MODULES"
} > "$OUT/Licenses-libtailscale.txt"
[ -n "$TMP" ] && rm -f "$TMP"
echo "Wrote $OUT/Licenses.txt and $OUT/Licenses-libtailscale.txt"
