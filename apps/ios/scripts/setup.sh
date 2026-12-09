#!/usr/bin/env bash
# Writes Config/Local.xcconfig (your Apple team id, your bundle id and the push switch) and generates
# Dispatch.xcodeproj with XcodeGen. Config/Local.xcconfig is ignored by git.
#
#   scripts/setup.sh                          asks for the values
#   scripts/setup.sh --team ABCDE12345 --bundle com.yourname.dispatch [--push | --no-push]
#   scripts/setup.sh ... --no-generate        writes the file only
#
# Notifications need a paid Apple Developer Program team: Apple refuses to sign an app with the
# aps-environment entitlement for a free (Personal) team. --no-push writes DISPATCH_PUSH = NO: the app
# is signed without it and has no notifications; all else works. The default is --push.
#
# The script prints no value back.
set -euo pipefail

IOS="$(cd "$(dirname "$0")/.." && pwd)"
TEAM=""; BUNDLE=""; GENERATE=1; PUSH=""

while [ $# -gt 0 ]; do
  case "$1" in
    --team) TEAM="${2:-}"; shift 2 ;;
    --bundle) BUNDLE="${2:-}"; shift 2 ;;
    --no-generate) GENERATE=0; shift ;;
    --push) PUSH=YES; shift ;;
    --no-push) PUSH=NO; shift ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$TEAM" ]; then
  read -r -p "Apple team id (10 characters, from developer.apple.com > Membership): " TEAM
fi
if [ -z "$BUNDLE" ]; then
  read -r -p "Bundle id (for example com.yourname.dispatch): " BUNDLE
fi
if [ -z "$PUSH" ]; then
  read -r -p "Is your Apple team a paid Apple Developer Program team? [Y/n] " PAID
  case "$PAID" in [nN]*) PUSH=NO ;; *) PUSH=YES ;; esac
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
// NO: a free (Personal) Apple team. The app is signed without aps-environment and has no notifications.
DISPATCH_PUSH = $PUSH
CONF
echo "Wrote Config/Local.xcconfig (notifications: $PUSH)."

if [ "$GENERATE" = 1 ]; then
  if ! command -v xcodegen >/dev/null 2>&1; then
    echo "XcodeGen is not installed. Install it (brew install xcodegen), then run this script again." >&2
    exit 3
  fi
  TS=false
  if [ -d "$IOS/Frameworks/TailscaleKit.xcframework" ] && [ -f "$IOS/Tailscale.yml" ]; then TS=true; fi
  (cd "$IOS" && DISPATCH_TAILSCALE=$TS xcodegen generate)
  echo "Generated Dispatch.xcodeproj (built-in Tailscale: $TS)."
  if [ "$TS" = true ]; then
    echo "Built with built-in Tailscale."
  else
    echo "Built without built-in Tailscale: run scripts/build-tailscale.sh to add it."
  fi
fi
