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

# No log upload. A Tailscale node sends its own diagnostic logs to Tailscale's log server (log.tailscale.com)
# by default, and the app cannot turn that off at run time (the Go runtime reads TS_NO_LOGS_NO_SUPPORT before
# the app's code runs). The build tag `ts_omit_logtail` leaves the upload code out of the library. The Makefile
# of libtailscale has `-tags ios` fixed in its rules, so the tag goes in there. Check after a build:
#   strings -a Frameworks/TailscaleKit.xcframework/ios-arm64/TailscaleKit.framework/TailscaleKit | grep -c log.tailscale
# must print 0.
git -C "$SRC" checkout --quiet -- Makefile
sed -i '' 's/-tags ios /-tags ios,ts_omit_logtail /g' "$SRC/Makefile"
if ! grep -q 'ts_omit_logtail' "$SRC/Makefile"; then
  echo "The Makefile of libtailscale changed: the no-log-upload tag could not be set."
  exit 1
fi
# The Go archives are make targets with no dependency on the Makefile: remove them so that the tag takes effect.
rm -f "$SRC"/libtailscale_ios*.a "$SRC"/libtailscale_ios*.h

make -C "$SRC/swift" ios-fat

BUILT="$SRC/swift/build/Build/Products/Release-iphonefat/TailscaleKit.xcframework"
if [ ! -d "$BUILT" ]; then
  echo "The build did not make $BUILT"
  exit 1
fi
mkdir -p "$DEST"
rm -rf "$DEST/TailscaleKit.xcframework"
cp -R "$BUILT" "$DEST/"
# Count, not `grep -q`: under pipefail `grep -q` ends first, `strings` gets SIGPIPE, and the `if` was false even
# when the text was there.
count=$(strings -a "$DEST/TailscaleKit.xcframework/ios-arm64/TailscaleKit.framework/TailscaleKit" | grep -c 'log\.tailscale' || true)
if [ "$count" != "0" ]; then
  echo "The library still names Tailscale's log server ($count times): the no-log-upload tag did not take effect."
  exit 1
fi
echo "Built $DEST/TailscaleKit.xcframework"
ls "$DEST/TailscaleKit.xcframework"
