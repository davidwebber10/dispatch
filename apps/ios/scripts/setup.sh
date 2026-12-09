#!/usr/bin/env bash
# Writes Config/Local.xcconfig (your Apple team id and your bundle id) and generates
# Dispatch.xcodeproj with XcodeGen. Config/Local.xcconfig is ignored by git.
#
#   scripts/setup.sh                          asks for the two values
#   scripts/setup.sh --team ABCDE12345 --bundle com.yourname.dispatch
#   scripts/setup.sh ... --no-generate        writes the file only
#
# The script prints no value back.
set -euo pipefail

IOS="$(cd "$(dirname "$0")/.." && pwd)"
TEAM=""; BUNDLE=""; GENERATE=1

while [ $# -gt 0 ]; do
  case "$1" in
    --team) TEAM="${2:-}"; shift 2 ;;
    --bundle) BUNDLE="${2:-}"; shift 2 ;;
    --no-generate) GENERATE=0; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$TEAM" ]; then
  read -r -p "Apple team id (10 characters, from developer.apple.com > Membership): " TEAM
fi
if [ -z "$BUNDLE" ]; then
  read -r -p "Bundle id (for example com.yourname.dispatch): " BUNDLE
fi

if ! [[ "$TEAM" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "The team id must be 10 characters: A to Z and 0 to 9." >&2; exit 2
fi
if ! [[ "$BUNDLE" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]]; then
  echo "The bundle id must have the form com.yourname.dispatch." >&2; exit 2
fi

umask 077
cat > "$IOS/Config/Local.xcconfig" <<CONF
// Written by scripts/setup.sh. Ignored by git.
DEVELOPMENT_TEAM = $TEAM
PRODUCT_BUNDLE_IDENTIFIER = $BUNDLE
CONF
echo "Wrote Config/Local.xcconfig."

if [ "$GENERATE" = 1 ]; then
  if ! command -v xcodegen >/dev/null 2>&1; then
    echo "XcodeGen is not installed. Install it (brew install xcodegen), then run this script again." >&2
    exit 3
  fi
  TS=false
  if [ -d "$IOS/Frameworks/TailscaleKit.xcframework" ] && [ -f "$IOS/Tailscale.yml" ]; then TS=true; fi
  (cd "$IOS" && DISPATCH_TAILSCALE=$TS xcodegen generate)
  echo "Generated Dispatch.xcodeproj (built-in Tailscale: $TS)."
fi
