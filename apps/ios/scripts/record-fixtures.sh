#!/usr/bin/env bash
# Records the wire fixtures of DispatchKit (Tests/DispatchKitTests/Fixtures) from an ISOLATED daemon:
# a fake HOME in a temp folder and a free port. It never touches ~/.dispatch or a daemon on 3456.
# No model is called: a stand-in `claude` (scripts/fake-claude-fixture.mjs) answers each turn.
#
#   apps/ios/scripts/record-fixtures.sh
#
# Needs the daemon built in this checkout (`pnpm build` at the repo root).
#
# What it does:
#   1. Starts the daemon with HOME=$D/home and $D/bin first on the PATH. The daemon replaces its PATH
#      with the PATH of a login shell (server.ts adoptLoginPath), and that shell reads the fake home,
#      so the fake home's start files put $D/bin first again. $D/bin/codex is a stub that fails.
#   2. Makes a pairing code, signs in with it (the cookie stays in $D/cookie, mode 0600), and opens
#      WS /api/events with the cookie and the app's User-Agent (no Origin). Each frame is kept.
#   3. Makes a project and a structured thread. The stand-in, run as that thread, writes the thread's
#      key to $D/keys (mode 0600). With that key it drives the real Inbox MCP server (one drop of
#      each of the 12 kinds) and the notify route (a real `[<label>] notice:` work row).
#   4. Sends two Chat messages (the second with a project, a PNG, a file and a clientId) and a
#      duplicate, and waits for `endless:turn` idle after each. Saves each answer the app reads.
#   5. Adds by hand what the run cannot make (a thread report row, a note row, voice and signed-out
#      frames, a terminal exit/removed), from the types in packages/core/src. MANIFEST.json says which.
#   6. Replaces the temp path, the home path, the user name, the host name and the tailnet facts, and
#      fails when a fixture still holds one of them or a cookie value.
set -euo pipefail

IOS="$(cd "$(dirname "$0")/.." && pwd)"
W="$(cd "$IOS/../.." && pwd)"
OUT="${TMPDIR:-/tmp}/dispatch-ios-plan"
D="$OUT/daemon"
FIX="$IOS/DispatchKit/Tests/DispatchKitTests/Fixtures"
NODE="$(command -v node)"

[ -f "$W/packages/core/dist/server.js" ] || { echo "Build the daemon first: (cd $W && pnpm build)" >&2; exit 1; }
if [ -f "$D/pid" ] && kill -0 "$(cat "$D/pid")" 2>/dev/null; then
  echo "A daemon that this script started is still running (pid $(cat "$D/pid")). Stop it first." >&2; exit 1
fi

rm -rf "$D"
mkdir -p "$D/home/work" "$D/bin" "$D/keys" "$D/raw"
chmod 700 "$D/keys" "$D/raw"

# The stand-in. A thread process (DISPATCH_TERMINAL_ID set) leaves its key for step 3.
cat > "$D/bin/claude" <<EOF
#!/bin/sh
echo \$\$ >> "$D/kids"
if [ -n "\$DISPATCH_TERMINAL_ID" ] && [ -n "\$DISPATCH_AUTH" ]; then (umask 077; printf '%s' "\$DISPATCH_AUTH" > "$D/keys/\$DISPATCH_TERMINAL_ID"); fi
exec "$NODE" "$IOS/scripts/fake-claude-fixture.mjs" "\$@"
EOF
printf '#!/bin/sh\nexit 1\n' > "$D/bin/codex"
chmod +x "$D/bin/claude" "$D/bin/codex"
for f in .zshrc .zprofile .bashrc .bash_profile; do printf 'export PATH="%s:$PATH"\n' "$D/bin" > "$D/home/$f"; done

# Files of the project, for the Inbox drops.
printf 'region,orders,revenue\nNorth,120,9800\nSouth,95,7600\nWest,143,11250\n' > "$D/home/work/sales.csv"
printf '<!doctype html><title>Report</title><h1>Weekly report</h1>\n' > "$D/home/work/page.html"
PNG_B64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
printf '%s' "$PNG_B64" | base64 -d > "$D/home/work/chart.png"

PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
echo "$PORT" > "$D/port"
# A simple command in the background, so that $! is the daemon itself (not a subshell).
cd "$W"
HOME="$D/home" SHELL=/bin/zsh PATH="$D/bin:$PATH" PORT="$PORT" DISPATCH_TELEMETRY=0 \
  DISPATCH_WEB_DIST="$W/packages/web/dist" nohup "$NODE" "$W/packages/core/dist/server.js" > "$D/log.txt" 2>&1 &
echo $! > "$D/pid"
# Stops the daemon, then each stand-in that it started and that is still alive (only those pids).
stop() {
  if [ -f "$D/pid" ] && kill -0 "$(cat "$D/pid")" 2>/dev/null; then
    kill "$(cat "$D/pid")"
    for _ in $(seq 1 50); do kill -0 "$(cat "$D/pid")" 2>/dev/null || break; sleep 0.2; done
  fi
  if [ -f "$D/kids" ]; then
    while read -r kid; do
      if ps -o command= -p "$kid" 2>/dev/null | grep -q fake-claude-fixture.mjs; then kill "$kid" 2>/dev/null || true; fi
    done < "$D/kids"
  fi
}
trap stop EXIT

for _ in $(seq 1 60); do grep -q 'Dispatch server listening on port' "$D/log.txt" && break; sleep 1; done
grep -q 'Dispatch server listening on port' "$D/log.txt" || { echo "The daemon did not start; see $D/log.txt" >&2; exit 1; }
(umask 077; printf 'Authorization: Bearer %s\n' "$(cat "$D/home/.dispatch/access-token")" > "$D/owner.hdr")   # never printed
echo "Isolated daemon on port $PORT (pid $(cat "$D/pid"))."

W="$W" D="$D" PORT="$PORT" PNG_B64="$PNG_B64" "$NODE" --input-type=module - <<'JS'
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';

const { W, D, PORT, PNG_B64 } = process.env;
const require = createRequire(path.join(W, 'packages/core/package.json'));
const WebSocket = require('ws');
const B = `http://127.0.0.1:${PORT}`;
const RAW = path.join(D, 'raw');
const UA = 'Dispatch-iOS/1.0 (iPhone)';
const ownerAuth = fs.readFileSync(path.join(D, 'owner.hdr'), 'utf8').trim().replace(/^Authorization:\s*/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = (name, body) => fs.writeFileSync(path.join(RAW, name), JSON.stringify(body, null, 1) + '\n');

async function http(method, p, { body, headers = {} } = {}) {
  const r = await fetch(B + p, { method, headers: { 'User-Agent': UA, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, headers: r.headers, json };
}

// 2. Pair and sign in, as the app does.
const code = (await http('POST', '/api/access/pair-code', { headers: { Authorization: ownerAuth } })).json.code;
const login = await http('POST', '/api/access/login', { body: { code } });
if (login.status !== 200) throw new Error(`login answered ${login.status}`);
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('dispatch_access='));
if (!cookie) throw new Error('login gave no dispatch_access cookie');
fs.writeFileSync(path.join(D, 'cookie'), cookie, { mode: 0o600 });
save('login.json', login.json);
const app = (method, p, body) => http(method, p, { body, headers: { Cookie: cookie } });
const get = async (p) => { const r = await app('GET', p); if (r.status !== 200) throw new Error(`GET ${p} answered ${r.status}`); return r.json; };

const frames = [];
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/events`, { headers: { Cookie: cookie, 'User-Agent': UA } });
ws.on('message', (m) => frames.push(String(m)));
await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
const waitFor = async (pred, what, ms = 60000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (frames.some(pred)) return; await sleep(100); }
  throw new Error(`no frame for ${what} in ${ms} ms`);
};
let mark = 0;
const turnEnd = async () => {
  const from = mark;
  await waitFor((f, i) => i >= from && /"type":"endless:turn","status":"(idle|failed)"/.test(f), 'the end of the turn');
  mark = frames.length;
};

// A settings change gives an `endless:settings` frame; it goes back after.
save('settings-put.json', (await app('PUT', '/api/endless/settings', { effort: 'high' })).json);
await app('PUT', '/api/endless/settings', { effort: null });

// 3. A project and a structured thread; the thread's process leaves its key.
const project = (await app('POST', '/api/sessions', { name: 'Reports', workingDir: path.join(D, 'home/work') })).json;
const thread = (await app('POST', `/api/sessions/${project.id}/terminals`, { type: 'claude-code', label: 'Fix login', config: { transport: 'structured' } })).json;
const keyFile = path.join(D, 'keys', thread.id);
for (let i = 0; i < 100 && !fs.existsSync(keyFile); i++) await sleep(100);
const threadKey = fs.readFileSync(keyFile, 'utf8').trim();

// 4. Two Chat messages, then the same clientId again.
const first = await app('POST', '/api/endless/send', { text: 'What is in /etc/hosts?', project: null, images: [], files: [], clientId: 'fixture-1' });
await turnEnd();
const body2 = { text: 'Look at this chart and the notes, then read /etc/hosts again.', project: project.id,
  images: [{ media_type: 'image/png', data: PNG_B64 }],
  files: [{ name: 'q4-notes.txt', media_type: 'text/plain', data: Buffer.from('Q4 notes: ship the iPhone app.\n').toString('base64') }],
  clientId: 'fixture-2' };
const second = await app('POST', '/api/endless/send', body2);
await turnEnd();
const dup = await app('POST', '/api/endless/send', body2);
save('send-accepted.json', { status: first.status, body: first.json });
save('send-duplicate.json', { status: dup.status, body: dup.json });
if (second.status !== 202 || dup.status !== 200) throw new Error(`send answered ${second.status}, duplicate ${dup.status}`);
const stop409 = await app('POST', '/api/endless/stop');
save('stop-409.json', { status: stop409.status, body: stop409.json });
const badId = await app('POST', '/api/endless/send', { text: 'x', project: null, images: [], files: [], clientId: 'not ok!' });
save('send-400.json', { status: badId.status, body: badId.json });

// The thread's notice (the notify tool, 4.22.0): a real `[Fix login] notice: ...` work row.
const notify = await http('POST', `/api/terminals/${thread.id}/notify`, { body: { text: 'The build is done.' }, headers: { Authorization: `Bearer ${threadKey}` } });
save('notify.json', { status: notify.status, body: notify.json });

// The Inbox: the real MCP server with the thread's key, one drop of each kind.
const server = spawn(process.execPath, [path.join(W, 'packages/plugins/previews/mcp/server.mjs')], {
  cwd: path.join(D, 'home/work'),
  env: { PATH: process.env.PATH ?? '', HOME: path.join(D, 'home'), DISPATCH_AUTH: threadKey, DISPATCH_API: B, DISPATCH_PLUGIN: 'previews' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const pending = new Map(); let next = 1;
readline.createInterface({ input: server.stdout }).on('line', (l) => { try { const m = JSON.parse(l); pending.get(m.id)?.(m); pending.delete(m.id); } catch { /* not JSON */ } });
const rpc = (method, params) => new Promise((r) => { const id = next++; pending.set(id, r); server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'record-fixtures', version: '0' } });
const drops = [
  { kind: 'command', commands: ['pnpm install', 'pnpm build'], cwd: '~/work', title: 'Build it', note: 'Run these on the Mac.' },
  { kind: 'link', url: 'https://example.com/report', note: 'The shared report.' },
  { kind: 'code', text: 'export const answer = 42;\n', language: 'ts', title: 'The constant' },
  { kind: 'secret', text: 'fixture-secret-value-0000', title: 'API token', note: 'For the import.' },
  { kind: 'steps', steps: [{ text: 'Open Settings' }, { text: 'Add a device', command: 'dispatch access' }], title: 'Pair the phone' },
  { kind: 'diff', text: '--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n const b = 3;\n', title: 'The fix' },
  { kind: 'table', paths: ['sales.csv'], title: 'Sales by region', note: 'This week, from the order system.' },
  { kind: 'doc', text: '# Release notes\n\n- The iPhone app\n- Notifications\n', title: 'Release notes' },
  { kind: 'text', text: 'The deploy finished at 10:42.', title: 'Deploy' },
  { kind: 'images', paths: ['chart.png'], title: 'The chart' },
  { kind: 'files', paths: ['chart.png', 'page.html', 'sales.csv'], title: 'Chart and page' },
  { kind: 'card', text: 'Three orders wait for review.', fields: [{ label: 'Orders', value: '3' }, { label: 'Oldest', value: '2 days' }], url: 'https://example.com/orders', title: 'Orders' },
];
const dropIds = {};
for (const d of drops) {
  const r = await rpc('tools/call', { name: 'preview', arguments: d });
  const parsed = JSON.parse(r.result?.content?.[0]?.text ?? '{}');
  if (!parsed.ok) throw new Error(`the ${d.kind} drop failed: ${JSON.stringify(r).slice(0, 300)}`);
  dropIds[d.kind] = parsed.id;
}
server.kill();
await app('POST', `/api/inbox/drops/${dropIds.text}/read`);
save('inbox-drop-table.json', await get(`/api/inbox/drops/${dropIds.table}`));

// A message to the thread: its status changes, which gives `terminal:status` frames.
const toThread = await app('POST', `/api/terminals/${thread.id}/message`, { text: 'Check the login form.' });
if (toThread.status >= 300) console.warn(`the thread message answered ${toThread.status}`);
try { await waitFor((f) => f.includes('"type":"terminal:status"'), 'terminal:status', 20000); } catch (e) { console.warn(String(e.message)); }

// The socket's ping.
ws.send('ping');
await waitFor((f) => f === '{"type":"pong"}', 'pong', 5000);
await sleep(500);

// The answers the app reads.
save('messages-tail.json', await get('/api/endless/messages?limit=60'));
save('messages-before.json', await get('/api/endless/messages?limit=2&before=3'));
save('messages-around.json', await get('/api/endless/messages?limit=4&around=2'));
save('state.json', await get('/api/endless/state'));
save('settings.json', await get('/api/endless/settings'));
save('search.json', await get('/api/endless/search?q=hosts'));
save('projects.json', await get('/api/endless/projects'));
save('whoami.json', await get('/api/whoami'));
save('host-context.json', await get('/api/host-context'));
save('update.json', await get('/api/state/update'));
save('tailscale.json', await get('/api/state/tailscale'));
save('voice-status.json', await get('/api/voice/status'));
save('usage-summary.json', await get('/api/usage-limits/summary'));
save('accounts.json', await get('/api/accounts'));
save('inbox.json', await get('/api/inbox'));
save('inbox-unread.json', await get('/api/inbox/unread'));
save('meta.json', { projectId: project.id, threadId: thread.id, dropIds });

ws.close();
fs.writeFileSync(path.join(RAW, 'events.jsonl'), frames.join('\n') + '\n');
console.log(`Recorded ${frames.length} frames and ${fs.readdirSync(RAW).length} files.`);
JS

stop; trap - EXIT
echo "Stopped the isolated daemon."

# 5 and 6: by-hand additions, cleaning, the check and the manifest.
D="$D" FIX="$FIX" REAL_HOME="$HOME" REAL_USER="$USER" "$NODE" --input-type=module - <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const { D, FIX, REAL_HOME, REAL_USER } = process.env;
const RAW = path.join(D, 'raw');
const read = (n) => JSON.parse(fs.readFileSync(path.join(RAW, n), 'utf8'));
const meta = read('meta.json');
const manifest = { recordedWith: 'scripts/record-fixtures.sh (an isolated daemon, a stand-in claude)', files: {}, rowKinds: {}, eventTypes: {}, inboxKinds: {}, ignoredEventTypes: {} };

// The decoded event types of ServerEvent (Wire/EventWire.swift). Other recorded types go to the manifest only.
const DECODED = new Set(['endless:message', 'endless:delta', 'endless:turn', 'endless:settings', 'endless:signed-out', 'plugin:data',
  'voice:state', 'voice:send', 'terminal:created', 'terminal:status', 'terminal:exit', 'terminal:removed', 'session:tabs-changed', 'usage-limits', 'pong']);

// Rows: the recorded tail, then by-hand rows of the kinds the run cannot make.
const tail = read('messages-tail.json');
let lastI = Math.max(...tail.messages.map((m) => m.i));
let lastAt = Math.max(...tail.messages.map((m) => m.createdAt));
for (const m of tail.messages) manifest.rowKinds[m.kind] = 'recorded';
const byHand = [];
// A thread report (endless/reports.ts reportText; service.ts report(): kind work, project = the thread's project, ref = the thread).
byHand.push({ i: ++lastI, kind: 'work', text: '[Fix login] report: Done. The login form keeps the session now; 3 files changed.', size: 0, project: meta.projectId, ref: meta.threadId, media: [], createdAt: lastAt += 4000, projectName: 'Reports' });
// A note (endless/import.ts: kind note, project = the project id, no ref).
byHand.push({ i: ++lastI, kind: 'note', text: 'Memories imported for Reports (/fixture/home/work):\n\nThe owner ships on Fridays.', size: 0, project: meta.projectId, ref: null, media: [], createdAt: lastAt += 1000, projectName: 'Reports' });
for (const r of byHand) { r.size = Buffer.byteLength(r.text); if (!manifest.rowKinds[r.kind]) manifest.rowKinds[r.kind] = 'by-hand (packages/core/src/endless/store.ts, service.ts, reports.ts, import.ts)'; }
manifest.rowKinds['work (report)'] = 'by-hand (packages/core/src/endless/reports.ts reportText)';
if (tail.messages.some((m) => m.kind === 'work')) manifest.rowKinds['work (notice)'] = 'recorded (POST /api/terminals/:id/notify)';
tail.messages.push(...byHand);
fs.writeFileSync(path.join(RAW, 'messages-tail.json'), JSON.stringify(tail, null, 1) + '\n');

// Frames: the recorded decoded ones, then by-hand frames (packages/core/src/ws/server-events.ts).
const lines = fs.readFileSync(path.join(RAW, 'events.jsonl'), 'utf8').split('\n').filter(Boolean);
const kept = [];
for (const l of lines) {
  const t = JSON.parse(l).type;
  if (DECODED.has(t)) { kept.push(l); manifest.eventTypes[t] = 'recorded'; }
  else manifest.ignoredEventTypes[t] = (manifest.ignoredEventTypes[t] ?? 0) + 1;
}
const at = lastAt + 1000;
const handFrames = [
  { type: 'endless:signed-out', entries: [{ provider: 'claude', accountId: 'cli', signedOut: true, at, reason: 'The login expired', chat: true, threads: [{ id: meta.threadId, label: 'Fix login', sessionId: meta.projectId }] }] },
  { type: 'voice:state', id: 'voice-fixture-1', state: 'listening' },
  { type: 'voice:state', id: 'voice-fixture-1', state: 'ended', reason: 'hangup' },
  { type: 'voice:send', sessionId: 'voice-fixture-1', item: { id: 'card-1', kind: 'card', title: 'Orders', body: 'Three orders wait for review.', url: 'https://example.com/orders', fields: [{ label: 'Orders', value: '3' }], at } },
  { type: 'terminal:exit', terminalId: meta.threadId, sessionId: meta.projectId },
  { type: 'terminal:removed', terminalId: meta.threadId, sessionId: meta.projectId },
  { type: 'session:tabs-changed', sessionId: meta.projectId },
  // usage-limits: the same body as GET /api/usage-limits/summary (limits/gauge.ts summary()), with its type.
  { ...read('usage-summary.json'), type: 'usage-limits' },
];
for (const f of handFrames) { kept.push(JSON.stringify(f)); if (!manifest.eventTypes[f.type]) manifest.eventTypes[f.type] = 'by-hand (packages/core/src/ws/server-events.ts)'; }
for (const t of DECODED) if (!manifest.eventTypes[t]) manifest.eventTypes[t] = 'missing';
fs.writeFileSync(path.join(RAW, 'events.jsonl'), kept.join('\n') + '\n');

for (const d of read('inbox.json').drops) manifest.inboxKinds[d.kind] = 'recorded (the real Inbox MCP server, POST via the thread key)';

// The update check of the daemon asks GitHub: the newer releases name their author (a person). The app reads
// currentVersion only, so the fixture keeps the shape with no newer release.
const update = read('update.json');
Object.assign(update, { available: false, version: null, url: null, publishedAt: null, notes: [] });
fs.writeFileSync(path.join(RAW, 'update.json'), JSON.stringify(update, null, 1) + '\n');

// Clean: the temp path, the home path, the user name, the host name, the tailnet facts.
const host = os.hostname().replace(/\.local$/, '');
let tsName = null, tsIp = null;
try { const ts = read('tailscale.json'); tsName = ts.hostname ?? null; tsIp = ts.ip ?? null; } catch { /* none */ }
const pairs = [[D, '/fixture'], [path.normalize(D), '/fixture'], [fs.realpathSync(D), '/fixture'], [REAL_HOME, '/Users/someone']];
// `hostname` is the node's HostName (platform/darwin.ts tailscaleStatus), a short name.
if (tsName) pairs.push([tsName, 'mini']);
if (tsIp) pairs.push([tsIp, '100.101.102.103']);
if (host) pairs.push([host, 'mini']);
if (REAL_USER) pairs.push([REAL_USER, 'someone']);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const clean = (text) => {
  for (const [from, to] of pairs) if (from && from.length > 2) text = text.replace(new RegExp(esc(from), 'g'), to).replace(new RegExp(esc(JSON.stringify(from).slice(1, -1)), 'g'), to);
  return text;
};
fs.mkdirSync(FIX, { recursive: true });
const wanted = ['messages-tail.json', 'messages-before.json', 'messages-around.json', 'state.json', 'settings.json', 'settings-put.json', 'search.json',
  'projects.json', 'whoami.json', 'host-context.json', 'update.json', 'tailscale.json', 'voice-status.json', 'usage-summary.json', 'accounts.json',
  'inbox.json', 'inbox-unread.json', 'inbox-drop-table.json', 'login.json', 'send-accepted.json', 'send-duplicate.json', 'send-400.json',
  'stop-409.json', 'notify.json', 'events.jsonl'];
for (const n of wanted) {
  fs.writeFileSync(path.join(FIX, n), clean(fs.readFileSync(path.join(RAW, n), 'utf8')));
  manifest.files[n] = n === 'messages-tail.json' ? 'recorded, plus by-hand rows (see rowKinds)' : n === 'events.jsonl' ? 'recorded, plus by-hand frames (see eventTypes)' : 'recorded';
}
fs.writeFileSync(path.join(FIX, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');

// The check: no temp path, home, user, host, cookie value, access token or secret value in a fixture.
const token = fs.readFileSync(path.join(D, 'home/.dispatch/access-token'), 'utf8').trim();
const cookieValue = fs.readFileSync(path.join(D, 'cookie'), 'utf8').trim().replace(/^dispatch_access=/, '');
const banned = [D, path.normalize(D), fs.realpathSync(D), '/var/folders/', '/private/var/', REAL_HOME, REAL_USER, token, cookieValue, 'dispatch_access=v2.', 'fixture-secret-value-0000', 'avatars.githubusercontent.com', host && host.length > 2 ? host : null].filter(Boolean);
let bad = false;
for (const n of fs.readdirSync(FIX, { recursive: true })) {
  if (!fs.statSync(path.join(FIX, n)).isFile()) continue;     // Provision/ is a folder of other fixtures
  const text = fs.readFileSync(path.join(FIX, n), 'utf8');
  for (const b of banned) if (text.includes(b)) { console.error(`FAIL: ${n} holds a value that must not be in a fixture`); bad = true; }
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) { console.error(`FAIL: ${n} holds an e-mail address`); bad = true; }
}
if (bad) process.exit(1);
console.log(`Wrote ${wanted.length} fixtures and MANIFEST.json to ${FIX}.`);
JS
