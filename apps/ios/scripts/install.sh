#!/usr/bin/env bash
# Builds Dispatch for iPhone and installs it on the iPhone that is connected to this Mac.
#
#   scripts/install.sh                      a Release build (the one for daily use; no test scenes)
#   scripts/install.sh --debug              a Debug build (while you develop: the test scenes, the debug tools)
#   scripts/install.sh --device "<name or id>"   pick one iPhone when more than one is connected
#   scripts/install.sh --no-push            build without notifications (for this build only)
#   scripts/install.sh --no-tailscale       build without built-in Tailscale (for this build only)
#
# Run scripts/setup.sh one time first: it writes Config/Local.xcconfig (your team id and bundle id).
# This script never writes a team id to a file that git tracks. It writes its build to .build/install.
set -euo pipefail

IOS="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG=Release
DEVICE=""
PUSH=""
TAILSCALE=1

while [ $# -gt 0 ]; do
  case "$1" in
    --debug) CONFIG=Debug; shift ;;
    --release) CONFIG=Release; shift ;;      # the default; kept for older notes
    --device) DEVICE="${2:-}"; [ -n "$DEVICE" ] || { echo "--device needs the name or the id of the iPhone." >&2; exit 2; }; shift 2 ;;
    --no-push) PUSH=NO; shift ;;
    --no-tailscale) TAILSCALE=0; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (see scripts/install.sh --help)" >&2; exit 2 ;;
  esac
done

fail() { echo "$1" >&2; exit "${2:-1}"; }

# 1. The tools.
command -v xcodebuild >/dev/null 2>&1 || fail "Xcode is not installed. Install Xcode from the App Store, open it one time, then run this script again." 2
case "$(xcode-select -p 2>/dev/null || true)" in
  *CommandLineTools*|"") fail "The active developer folder is not Xcode. Run: sudo xcode-select -s /Applications/Xcode.app" 2 ;;
esac
command -v xcodegen >/dev/null 2>&1 || fail "XcodeGen is not installed. Install it (brew install xcodegen), then run this script again." 2
command -v python3 >/dev/null 2>&1 || fail "python3 is not installed. Run: xcode-select --install" 2
[ -f "$IOS/Config/Local.xcconfig" ] || fail "Run scripts/setup.sh first." 2
TEAM_LINES="$(grep -cE '^[[:space:]]*DEVELOPMENT_TEAM[[:space:]]*=[[:space:]]*[A-Z0-9]{10}[[:space:]]*$' "$IOS/Config/Local.xcconfig" || true)"
[ "$TEAM_LINES" != "0" ] || fail "Config/Local.xcconfig has no team id. Run scripts/setup.sh again." 2

# 2. The iPhone: connected, paired with this Mac, unlocked, Developer Mode on.
WORK="$IOS/.build/install"
mkdir -p "$WORK"
if ! xcrun devicectl list devices --json-output "$WORK/devices.json" > "$WORK/devices.txt" 2>&1; then
  fail "Xcode cannot list the devices (xcrun devicectl list devices). Read $WORK/devices.txt." 1
fi
# Each line: id <tab> name <tab> developer mode <tab> UDID. Only a real iPhone that this Mac can reach now.
PHONES="$(python3 -I - "$WORK/devices.json" <<'PY'
import json, sys
devices = json.load(open(sys.argv[1])).get("result", {}).get("devices", [])
for d in devices:
    hw, conn, props = d.get("hardwareProperties", {}), d.get("connectionProperties", {}), d.get("deviceProperties", {})
    if hw.get("deviceType") != "iPhone" or hw.get("reality") != "physical":
        continue
    reachable = conn.get("tunnelState") == "connected" or (props.get("bootState") == "booted" and conn.get("transportType") in ("wired", "localNetwork"))
    if conn.get("pairingState") != "paired" or not reachable:
        continue
    ident = d.get("identifier", "")
    print("\t".join([ident, props.get("name", "iPhone"), str(props.get("developerModeStatus", "")), hw.get("udid") or ident]))
PY
)"
if [ -n "$DEVICE" ]; then
  PHONES="$(printf '%s\n' "$PHONES" | awk -F '\t' -v want="$DEVICE" '$1 == want || $2 == want || $4 == want')"
  [ -n "$PHONES" ] || fail "No connected iPhone has the name or id \"$DEVICE\". Run this script with no --device to see the list." 1
fi
COUNT="$(printf '%s' "$PHONES" | grep -c . || true)"
if [ "$COUNT" = "0" ]; then
  fail "No iPhone is connected. Connect the iPhone with a cable, unlock it, and tap Trust on the iPhone when it asks. Then run this script again." 1
fi
if [ "$COUNT" != "1" ]; then
  echo "More than one iPhone is connected. Pick one with --device:" >&2
  printf '%s\n' "$PHONES" | awk -F '\t' '{ printf "  scripts/install.sh --device \"%s\"    (id %s)\n", $2, $1 }' >&2
  exit 1
fi
PHONE_ID="$(printf '%s' "$PHONES" | cut -f1)"
PHONE_NAME="$(printf '%s' "$PHONES" | cut -f2)"
PHONE_MODE="$(printf '%s' "$PHONES" | cut -f3)"
PHONE_UDID="$(printf '%s' "$PHONES" | cut -f4)"
if [ "$PHONE_MODE" = "disabled" ]; then
  fail "Developer Mode is off on \"$PHONE_NAME\". On the iPhone: Settings › Privacy & Security › Developer Mode, turn it on, and restart the iPhone. Then run this script again." 1
fi
# The lock state: a locked iPhone refuses the install. (No answer: the install says it.)
if xcrun devicectl device info lockState --device "$PHONE_ID" --json-output "$WORK/lock.json" > "$WORK/lock.txt" 2>&1; then
  LOCKED="$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])).get("result",{}); print("yes" if r.get("passcodeRequired") is True else "no")' "$WORK/lock.json" 2>/dev/null || echo no)"
  [ "$LOCKED" = "no" ] || fail "\"$PHONE_NAME\" is locked. Unlock the iPhone, then run this script again." 1
fi

# 3. The project and the build.
TS=false
if [ "$TAILSCALE" = 1 ] && [ -d "$IOS/Frameworks/TailscaleKit.xcframework" ] && [ -f "$IOS/Tailscale.yml" ]; then TS=true; fi
echo "Generate the project (built-in Tailscale: $TS)."
(cd "$IOS" && DISPATCH_TAILSCALE=$TS xcodegen generate) > "$WORK/gen.txt" 2>&1 || fail "XcodeGen failed. Read $WORK/gen.txt." 1
EXTRA=()
if [ -n "$PUSH" ]; then EXTRA+=("DISPATCH_PUSH=$PUSH"); fi
echo "Build Dispatch ($CONFIG) for \"$PHONE_NAME\". The first build takes some minutes. Output: $WORK/build.txt"
if ! (cd "$IOS" && xcodebuild -project Dispatch.xcodeproj -scheme Dispatch -configuration "$CONFIG" \
      -destination "id=$PHONE_UDID" -derivedDataPath "$WORK/dd" -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
      ${EXTRA[@]+"${EXTRA[@]}"} build) > "$WORK/build.txt" 2>&1; then
  echo "The build failed. The first lines with an error:" >&2
  grep -E "error:" "$WORK/build.txt" | sort -u | sed -n '1,8p' >&2 || true
  if [ "$(grep -c "aps-environment\|Push Notifications" "$WORK/build.txt" || true)" != "0" ]; then
    echo "A free Apple account cannot sign notifications. Run scripts/install.sh --no-push, or scripts/setup.sh --no-push." >&2
  fi
  # The build makes the provisioning profile for this iPhone (it registers a new iPhone with the Apple team). That needs
  # the Apple account in Xcode, and the iPhone connected and unlocked.
  if [ "$(grep -c "No Account\|No Accounts\|No signing certificate\|requires a development team\|sign in\|session has expired" "$WORK/build.txt" || true)" != "0" ]; then
    echo "Xcode is not signed in to the Apple account of this team, so it cannot make a provisioning profile. Open Xcode › Settings › Accounts and sign in. Then run this script again." >&2
  elif [ "$(grep -c "Unable to find a destination\|is not available\|is locked\|not connected\|No profiles for\|has no devices\|does not include\|doesn't include\|register" "$WORK/build.txt" || true)" != "0" ]; then
    echo "Xcode could not register \"$PHONE_NAME\" with your Apple team or make a provisioning profile for it. Connect the iPhone and unlock it. Then run this script again." >&2
  fi
  fail "Read $WORK/build.txt for all of it." 1
fi
APP="$WORK/dd/Build/Products/$CONFIG-iphoneos/Dispatch.app"
[ -d "$APP" ] || fail "The build made no app at $APP." 1
if [ "$TS" = true ]; then
  echo "Built with built-in Tailscale."
elif [ "$TAILSCALE" = 0 ]; then
  echo "Built without built-in Tailscale (--no-tailscale)."
else
  echo "Built without built-in Tailscale: run scripts/build-tailscale.sh to add it."
fi

# 4. The install.
echo "Install on \"$PHONE_NAME\"."
if ! xcrun devicectl device install app --device "$PHONE_ID" "$APP" > "$WORK/install.txt" 2>&1; then
  echo "The install failed:" >&2
  grep -iE "error|locked|developer mode|trust|profile|verif" "$WORK/install.txt" | sed -n '1,6p' >&2 || true
  if [ "$(grep -ciE "profile|verif|entitle" "$WORK/install.txt" || true)" != "0" ]; then
    fail "The provisioning profile of the build does not include \"$PHONE_NAME\". Open Xcode › Settings › Accounts and sign in, connect the iPhone and unlock it, then run this script again. All of it: $WORK/install.txt" 1
  fi
  fail "\"$PHONE_NAME\" refused the install. Connect the iPhone and unlock it, and tap Trust if it asks. Then run this script again. All of it: $WORK/install.txt" 1
fi
echo "Installed Dispatch on \"$PHONE_NAME\"."
echo "With a free Apple account: on the iPhone, open Settings › General › VPN & Device Management, tap your Apple ID, and tap Trust (one time)."
echo "Next: Open Dispatch on the iPhone. Type the address and the code."
