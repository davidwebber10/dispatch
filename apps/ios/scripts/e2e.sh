#!/usr/bin/env bash
# The end-to-end test of the app (Task 36): the real app on a simulator against a REAL but ISOLATED daemon.
#
#   apps/ios/scripts/e2e.sh [--simulator "iPhone 17 Pro"] [--derived-data <folder>] [--skip-daemon-build]
#
# What it does:
#   1. Builds the daemon of this checkout (pnpm install --frozen-lockfile, pnpm build), unless --skip-daemon-build.
#   2. Generates the Xcode project and builds the app and its UI tests for the simulator (build-for-testing).
#   3. Starts an isolated daemon: a fake HOME in a temp folder, a free port, and a stand-in `claude`
#      (scripts/fake-claude-fixture.mjs) first on the PATH. No model is called and no account is used.
#      It never touches ~/.dispatch or a daemon on port 3456.
#   4. Makes one project (a temp folder), one thread of that project with the bell on, and two Inbox items
#      (a `command` and a `secret`) with the thread's own key and the Inbox's MCP server, as a thread does.
#   5. Adds one PNG to the simulator's photos, makes a pairing code, and runs EndToEndUITests with
#      E2E_ADDRESS and E2E_CODE (the test types them on the pairing screen).
#   6. Checks that the daemon listed the iPhone while the test ran and that "Disconnect this iPhone" removed
#      it, then sends the eight notification payloads of Fixtures/Push to the app.
#   7. Stops the daemon (and only the processes that it started), also after a failure.
#
# It prints no pairing code, no cookie and no token. It exits 0 when each step passed.
# The output of each build and test goes to $OUT (default: $TMPDIR/dispatch-ios-e2e).
set -euo pipefail

IOS="$(cd "$(dirname "$0")/.." && pwd)"
W="$(cd "$IOS/../.." && pwd)"
OUT="${E2E_OUT:-${TMPDIR:-/tmp}/dispatch-ios-e2e}"
SIM_NAME="iPhone 17 Pro"
DD="$IOS/.build/dd-e2e"
BUILD_DAEMON=1

while [ $# -gt 0 ]; do
  case "$1" in
    --simulator) SIM_NAME="${2:-}"; shift 2 ;;
    --derived-data) DD="${2:-}"; shift 2 ;;
    --skip-daemon-build) BUILD_DAEMON=0; shift ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

D="$OUT/daemon"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "Node.js is not installed. Install it (brew install node), then run this script again." >&2; exit 2; }
command -v xcodegen >/dev/null 2>&1 || { echo "XcodeGen is not installed. Install it (brew install xcodegen), then run this script again." >&2; exit 2; }
command -v xcodebuild >/dev/null 2>&1 || { echo "Xcode is not installed." >&2; exit 2; }
mkdir -p "$OUT"
step() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$1"; }

if [ -f "$D/pid" ] && kill -0 "$(cat "$D/pid")" 2>/dev/null; then
  echo "A daemon that this script started is still running (pid $(cat "$D/pid")). Stop it first." >&2; exit 1
fi

# The simulator: its id from its exact name.
UDID="$(xcrun simctl list devices available -j | SIM_NAME="$SIM_NAME" "$NODE" -e '
  let s = ""; process.stdin.on("data", (c) => s += c).on("end", () => {
    const all = Object.values(JSON.parse(s).devices).flat().filter((d) => d.name === process.env.SIM_NAME);
    if (all.length) process.stdout.write(all[0].udid);
  });')"
[ -n "$UDID" ] || { echo "No simulator is named \"$SIM_NAME\". Use --simulator <name> (xcrun simctl list devices)." >&2; exit 2; }
STATE="$(xcrun simctl list devices | grep -c "$UDID) (Booted)" || true)"
if [ "$STATE" = "0" ]; then step "Boot the simulator \"$SIM_NAME\"."; xcrun simctl boot "$UDID"; fi
DEST="platform=iOS Simulator,id=$UDID"

# 1. The daemon of this checkout.
if [ "$BUILD_DAEMON" = 1 ]; then
  step "Build the daemon (output: $OUT/pnpm.txt)."
  if ! (cd "$W" && pnpm install --frozen-lockfile && pnpm build) > "$OUT/pnpm.txt" 2>&1; then
    echo "The daemon build failed. Read $OUT/pnpm.txt." >&2; exit 1
  fi
fi
[ -f "$W/packages/core/dist/server.js" ] || { echo "The daemon is not built. Run (cd $W && pnpm install && pnpm build)." >&2; exit 1; }

# 2. The app and its tests.
step "Generate the project and build the app for testing (output: $OUT/build.txt)."
TS=false
if [ -d "$IOS/Frameworks/TailscaleKit.xcframework" ] && [ -f "$IOS/Tailscale.yml" ]; then TS=true; fi
(cd "$IOS" && DISPATCH_TAILSCALE=$TS xcodegen generate) > "$OUT/gen.txt" 2>&1 || { echo "xcodegen failed. Read $OUT/gen.txt." >&2; exit 1; }
if ! (cd "$IOS" && xcodebuild -project Dispatch.xcodeproj -scheme Dispatch -destination "$DEST" -derivedDataPath "$DD" build-for-testing) > "$OUT/build.txt" 2>&1; then
  echo "The build failed. Read $OUT/build.txt." >&2; exit 1
fi
APP_PLIST="$(find "$DD/Build/Products" -path '*-iphonesimulator/Dispatch.app/Info.plist' -maxdepth 3 | head -n 1)"
BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$APP_PLIST")"

# 3. The isolated daemon.
rm -rf "$D"
mkdir -p "$D/home/work" "$D/bin" "$D/keys"
chmod 700 "$D/keys"
cat > "$D/bin/claude" <<EOF
#!/bin/sh
echo \$\$ >> "$D/kids"
if [ -n "\$DISPATCH_TERMINAL_ID" ] && [ -n "\$DISPATCH_AUTH" ]; then (umask 077; printf '%s' "\$DISPATCH_AUTH" > "$D/keys/\$DISPATCH_TERMINAL_ID"); fi
exec "$NODE" "$IOS/scripts/fake-claude-fixture.mjs" "\$@"
EOF
printf '#!/bin/sh\nexit 1\n' > "$D/bin/codex"
chmod +x "$D/bin/claude" "$D/bin/codex"
# The daemon takes the PATH of a login shell, which reads the fake home: the stand-in stays first.
for f in .zshrc .zprofile .bashrc .bash_profile; do printf 'export PATH="%s:$PATH"\n' "$D/bin" > "$D/home/$f"; done

PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
WATCH_PID=""
TEST_PID=""
stop() {
  if [ -n "$TEST_PID" ] && kill -0 "$TEST_PID" 2>/dev/null; then kill "$TEST_PID" 2>/dev/null || true; fi
  if [ -n "$WATCH_PID" ] && kill -0 "$WATCH_PID" 2>/dev/null; then kill "$WATCH_PID" 2>/dev/null || true; fi
  if [ -f "$D/pid" ] && kill -0 "$(cat "$D/pid")" 2>/dev/null; then
    kill "$(cat "$D/pid")"
    for _ in $(seq 1 50); do kill -0 "$(cat "$D/pid")" 2>/dev/null || break; sleep 0.2; done
  fi
  if [ -f "$D/kids" ]; then
    while read -r kid; do
      n="$(ps -o command= -p "$kid" 2>/dev/null | grep -c fake-claude-fixture.mjs || true)"
      if [ "$n" != "0" ]; then kill "$kid" 2>/dev/null || true; fi
    done < "$D/kids"
  fi
  rm -f "$D/owner.hdr" "$D/pair.env"
}
trap stop EXIT

step "Start the isolated daemon on port $PORT."
cd "$W"
env -u DISPATCH_API -u DISPATCH_AUTH -u DISPATCH_TOKEN -u DISPATCH_TERMINAL_ID \
  HOME="$D/home" SHELL=/bin/zsh PATH="$D/bin:$PATH" PORT="$PORT" DISPATCH_TELEMETRY=0 \
  DISPATCH_WEB_DIST="$W/packages/web/dist" nohup "$NODE" "$W/packages/core/dist/server.js" > "$D/log.txt" 2>&1 < /dev/null &
echo $! > "$D/pid"
for _ in $(seq 1 60); do
  n="$(grep -c 'Dispatch server listening on port' "$D/log.txt" || true)"
  [ "$n" != "0" ] && break
  sleep 1
done
n="$(grep -c 'Dispatch server listening on port' "$D/log.txt" || true)"
[ "$n" != "0" ] || { echo "The daemon did not start. Read $D/log.txt." >&2; exit 1; }
(umask 077; printf 'Bearer %s' "$(cat "$D/home/.dispatch/access-token")" > "$D/owner.hdr")   # never printed

# 4. A project, a thread with the bell on, and two Inbox items.
step "Make a project, a thread and two Inbox items."
W="$W" D="$D" PORT="$PORT" "$NODE" --input-type=module - <<'JS'
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';

const { W, D, PORT } = process.env;
const B = `http://127.0.0.1:${PORT}`;
const owner = fs.readFileSync(path.join(D, 'owner.hdr'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, p, body) {
  const r = await fetch(B + p, { method, headers: { Authorization: owner, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (r.status >= 300) throw new Error(`${method} ${p} answered ${r.status}: ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { return text; }
}
const project = await call('POST', '/api/sessions', { name: 'E2E Project', workingDir: path.join(D, 'home/work') });
const thread = await call('POST', `/api/sessions/${project.id}/terminals`, { type: 'claude-code', label: 'E2E thread', config: { transport: 'structured' } });
await call('PATCH', `/api/terminals/${thread.id}/alerts`, { enabled: true });
const keyFile = path.join(D, 'keys', thread.id);
for (let i = 0; i < 150 && !fs.existsSync(keyFile); i++) await sleep(100);
if (!fs.existsSync(keyFile)) throw new Error('the thread did not start (no key)');
const threadKey = fs.readFileSync(keyFile, 'utf8').trim();
// The Inbox's own MCP server, with the thread's key, as a thread calls it.
const server = spawn(process.execPath, [path.join(W, 'packages/plugins/previews/mcp/server.mjs')], {
  cwd: path.join(D, 'home/work'),
  env: { PATH: process.env.PATH ?? '', HOME: path.join(D, 'home'), DISPATCH_AUTH: threadKey, DISPATCH_API: B, DISPATCH_PLUGIN: 'previews' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const pending = new Map(); let next = 1;
readline.createInterface({ input: server.stdout }).on('line', (l) => { try { const m = JSON.parse(l); pending.get(m.id)?.(m); pending.delete(m.id); } catch { /* not JSON */ } });
const rpc = (method, params) => new Promise((r) => { const id = next++; pending.set(id, r); server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
for (const d of [
  { kind: 'command', commands: ['pnpm install', 'pnpm build'], cwd: '~/work', title: 'E2E build', note: 'Run these on the Mac.' },
  { kind: 'secret', text: 'e2e-secret-value-0000', title: 'E2E token', note: 'For the import.' },
]) {
  const r = await rpc('tools/call', { name: 'preview', arguments: d });
  const parsed = JSON.parse(r.result?.content?.[0]?.text ?? '{}');
  if (!parsed.ok) throw new Error(`the ${d.kind} item failed: ${JSON.stringify(r).slice(0, 300)}`);
}
server.kill();
// The Threads sheet lists a thread with activity today (endless/pane.ts): one message to the thread gives it.
await call('POST', `/api/terminals/${thread.id}/message`, { text: 'Check the build.' });
let listed = false;
for (let i = 0; i < 100 && !listed; i++) {
  listed = (await call('GET', '/api/endless/projects')).threads.some((t) => t.id === thread.id);
  if (!listed) await sleep(200);
}
if (!listed) throw new Error('GET /api/endless/projects does not list the thread');
JS

# 5. A photo, the pairing code, the test.
python3 - "$OUT/e2e-photo.png" <<'PY'
import struct, sys, zlib
w, h = 240, 160
raw = b''.join(b'\x00' + bytes([40, 120 + (y % 80), 200]) * w for y in range(h))
def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
open(sys.argv[1], 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))
PY
xcrun simctl addmedia "$UDID" "$OUT/e2e-photo.png"

# The device list while the test runs: did the daemon list the iPhone?
devices() { curl -fsS -H "Authorization: $(cat "$D/owner.hdr")" "http://127.0.0.1:$PORT/api/access/devices" | "$NODE" -e 'let s="";process.stdin.on("data",(c)=>s+=c).on("end",()=>process.stdout.write(String(JSON.parse(s).devices.length)))'; }
[ "$(devices)" = "0" ] || { echo "The new daemon already lists a device." >&2; exit 1; }
echo 0 > "$D/seen"
( while true; do n="$(devices 2>/dev/null || echo 0)"; [ "$n" != "0" ] && echo "$n" > "$D/seen"; sleep 1; done ) &
WATCH_PID=$!

(umask 077; curl -fsS -X POST -H "Authorization: $(cat "$D/owner.hdr")" "http://127.0.0.1:$PORT/api/access/pair-code" \
  | "$NODE" -e 'let s="";process.stdin.on("data",(c)=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).code))' > "$D/pair.code")
# A fresh install each run: the notification permission is asked again, as on a new phone.
xcrun simctl uninstall "$UDID" "$BUNDLE_ID" > /dev/null 2>&1 || true
step "Run EndToEndUITests on \"$SIM_NAME\" (output: $OUT/test.txt)."
rm -f "$OUT/failure.png" "$OUT/failure-tree.txt"
CODE="$(cat "$D/pair.code")"; rm -f "$D/pair.code"      # read before the test starts; never printed
TEST_RUNNER_E2E_ADDRESS="http://127.0.0.1:$PORT" TEST_RUNNER_E2E_CODE="$CODE" TEST_RUNNER_E2E_ARTIFACTS="$OUT" \
  xcodebuild -project "$IOS/Dispatch.xcodeproj" -scheme Dispatch -destination "$DEST" -derivedDataPath "$DD" \
  -only-testing:DispatchUITests/EndToEndUITests test-without-building > "$OUT/test.txt" 2>&1 < /dev/null &
TEST_PID=$!
CODE=""
# xcodebuild can stay alive after the tests end: the result line decides, then the script stops it.
RESULT=""
while kill -0 "$TEST_PID" 2>/dev/null; do
  if [ "$(grep -cE "\*\* TEST (EXECUTE )?SUCCEEDED \*\*|Test Suite '(Selected|All) tests' passed" "$OUT/test.txt" || true)" != "0" ]; then RESULT=pass; break; fi
  if [ "$(grep -cE "\*\* TEST (EXECUTE )?FAILED \*\*|Test Suite '(Selected|All) tests' failed" "$OUT/test.txt" || true)" != "0" ]; then RESULT=fail; break; fi
  sleep 2
done
if [ -z "$RESULT" ]; then
  if wait "$TEST_PID"; then RESULT=pass; else RESULT=fail; fi
else
  for _ in $(seq 1 30); do kill -0 "$TEST_PID" 2>/dev/null || break; sleep 1; done
  kill "$TEST_PID" 2>/dev/null || true
  wait "$TEST_PID" 2>/dev/null || true
fi
TEST_PID=""
grep -E "Test Case .*(passed|failed|skipped)|error: |XCTSkip|E2E step" "$OUT/test.txt" || true
if [ "$RESULT" != pass ]; then echo "EndToEndUITests failed. Read $OUT/test.txt, and $OUT/failure.png and failure-tree.txt (the screen at the failure)." >&2; exit 1; fi
if [ "$(grep -c "Test Case .*EndToEndUITests.*skipped" "$OUT/test.txt" || true)" != "0" ]; then echo "EndToEndUITests was skipped: the environment did not reach it." >&2; exit 1; fi

# 6. The daemon's side of the flow, and the notifications.
kill "$WATCH_PID" 2>/dev/null || true; wait "$WATCH_PID" 2>/dev/null || true; WATCH_PID=""
[ "$(cat "$D/seen")" != "0" ] || { echo "The daemon never listed the iPhone." >&2; exit 1; }
[ "$(devices)" = "0" ] || { echo "\"Disconnect this iPhone\" did not remove the device on the Mac." >&2; exit 1; }
step "The daemon listed the iPhone, and \"Disconnect this iPhone\" removed it."
SENT=0
for k in chat notify thread inbox account plugin share role; do
  line="$(xcrun simctl push "$UDID" "$BUNDLE_ID" "$IOS/Fixtures/Push/$k.apns" 2>&1 || true)"
  echo "$line"
  if [ "$(printf '%s' "$line" | grep -c "Notification sent to '$BUNDLE_ID'" || true)" != "0" ]; then SENT=$((SENT + 1)); fi
done
[ "$SENT" = 8 ] || { echo "$SENT of 8 notifications were sent." >&2; exit 1; }
step "The flow passed, and 8 of 8 notifications were sent."
