#!/usr/bin/env bash
# Builds TailscaleKit.xcframework (device + simulator) from tailscale/libtailscale at a pinned
# commit and copies it to apps/ios/Frameworks/. Optional: without it the app builds with the
# direct address only.
#
# Exit 0: Frameworks/TailscaleKit.xcframework exists.
# Exit 3: Go is missing.
# Other: the build failed (see the output).
set -euo pipefail

LIBTAILSCALE_REPO="https://github.com/tailscale/libtailscale"
LIBTAILSCALE_COMMIT="6e39932dde8ba75d13a79281cb0792d78e74e79f"   # HEAD on 2026-12-08 (no release tags)

IOS="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$IOS/.build/libtailscale"
DEST="$IOS/Frameworks"

if ! command -v go >/dev/null 2>&1; then
  echo "Go is not installed. The app builds with the direct address only."
  exit 3
fi
echo "go: $(go version)"

if [ ! -d "$SRC/.git" ]; then
  mkdir -p "$IOS/.build"
  git clone "$LIBTAILSCALE_REPO" "$SRC"
fi
git -C "$SRC" fetch --quiet origin "$LIBTAILSCALE_COMMIT" 2>/dev/null || git -C "$SRC" fetch --quiet origin
git -C "$SRC" -c advice.detachedHead=false checkout --quiet "$LIBTAILSCALE_COMMIT"
echo "libtailscale at $(git -C "$SRC" rev-parse HEAD)"

# go.mod may need a newer Go than the installed one; let Go fetch the toolchain it needs.
export GOTOOLCHAIN="${GOTOOLCHAIN:-auto}"

make -C "$SRC/swift" ios-fat

BUILT="$SRC/swift/build/Build/Products/Release-iphonefat/TailscaleKit.xcframework"
if [ ! -d "$BUILT" ]; then
  echo "The build did not make $BUILT"
  exit 1
fi
mkdir -p "$DEST"
rm -rf "$DEST/TailscaleKit.xcframework"
cp -R "$BUILT" "$DEST/"
echo "Built $DEST/TailscaleKit.xcframework"
ls "$DEST/TailscaleKit.xcframework"
