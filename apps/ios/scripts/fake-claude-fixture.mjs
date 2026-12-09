// A stand-in `claude` for scripts/record-fixtures.sh: no model is called.
//
// The daemon starts Chat's turns (and its compactions) as `claude -p --input-format stream-json
// --output-format stream-json ...` (packages/core/src/endless/claude-args.ts) and writes one
// stream-json `user` line on stdin. A turn ends at a top-level `result` frame plus a grace window
// (turn-runner.ts, RESULT_GRACE_MS), then the daemon kills the process. So this file answers each
// user line with a whole turn that ends in `result`, and it exits when stdin closes.
//
// Line shapes: packages/core/tests/fixtures/claude-stream.jsonl and tests/endless/fake-claude-tool.mjs.
// For each user line of a Chat turn it writes: thinking and text deltas (stream_event), one
// assistant `tool_use` (Read /etc/hosts), one user `tool_result`, one assistant Markdown text, and
// one `result`. A compaction (`--model haiku`) gets one short text and a `result`.
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
// Any other call (`--version`, `auth status`, `mcp list`): answer at once and exit.
if (!args.includes('--input-format')) {
  if (args.includes('--version') || args.includes('-v')) process.stdout.write('2.1.0 (Claude Code)\n');
  process.exit(0);
}
const model = args[args.indexOf('--model') + 1] ?? 'opus';
const compaction = model === 'haiku';
const session = `sess-fixture-${process.pid}`;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usage = { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const modelId = compaction ? 'claude-haiku-fixture' : 'claude-opus-fixture';
let turn = 0;

const REPLY = [
  '## What I found',
  '',
  'The file `/etc/hosts` maps three names:',
  '',
  '1. `localhost` to the loopback address',
  '2. `broadcasthost` to the broadcast address',
  '3. the IPv6 loopback',
  '',
  '| Name | Address |',
  '|---|---|',
  '| localhost | 127.0.0.1 |',
  '| broadcasthost | 255.255.255.255 |',
  '',
  '```bash',
  'grep -v "^#" /etc/hosts',
  '```',
].join('\n');

const delta = (index, d) => send({ type: 'stream_event', session_id: session, parent_tool_use_id: null, event: { type: 'content_block_delta', index, delta: d } });

// A real tool-use id is unique in the whole log; each turn is a new process, so the id has a random part.
const toolId = () => `toolu_fixture_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

async function chatTurn(line) {
  turn += 1;
  const tu = toolId();
  for (const t of ['The owner asks ', 'about the hosts file.']) { delta(0, { type: 'thinking_delta', thinking: t }); await sleep(30); }
  for (const t of ['I will read ', 'the file.']) { delta(1, { type: 'text_delta', text: t }); await sleep(30); }
  send({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { model: modelId, id: `msg_a${turn}`, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: tu, name: 'Read', input: { file_path: '/etc/hosts' } }], usage } });
  await sleep(50);
  send({ type: 'user', session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ tool_use_id: tu, type: 'tool_result', content: '127.0.0.1\tlocalhost\n255.255.255.255\tbroadcasthost\n::1\tlocalhost' }] } });
  await sleep(50);
  // A message that says "again" also gets a call that fails: its echo row has isError.
  if (/again/.test(line)) {
    const bad = toolId();
    send({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { model: modelId, id: `msg_f${turn}`, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: bad, name: 'Bash', input: { command: 'cat /etc/hosts.bak', description: 'Read the old hosts file' } }], usage } });
    await sleep(50);
    send({ type: 'user', session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ tool_use_id: bad, type: 'tool_result', content: 'cat: /etc/hosts.bak: No such file or directory', is_error: true }] } });
    await sleep(50);
  }
  for (const t of ['## What I found\n\n', 'The file `/etc/hosts` maps ']) { delta(0, { type: 'text_delta', text: t }); await sleep(30); }
  send({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { model: modelId, id: `msg_b${turn}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: REPLY }], usage } });
  await sleep(30);
  send({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: REPLY, session_id: session, usage, total_cost_usd: 0 });
}

// scripts/e2e.sh: a message that starts with "Count slowly" gets a long turn (one text delta each 300 ms for 120 s), so
// that the test can tap Stop while the turn runs. Stop makes the daemon kill this process.
// The daemon's line holds the recent Chat rows first (a <chat> block): only the last text, the new message, counts.
const slow = (msg) => {
  const c = msg?.message?.content;
  const last = Array.isArray(c) ? c[c.length - 1]?.text : c;
  return typeof last === 'string' && /^user: Count slowly/.test(last);
};
async function slowTurn() {
  turn += 1;
  for (let k = 1; k <= 400; k++) { delta(0, { type: 'text_delta', text: `${k} ` }); await sleep(300); }
  send({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { model: modelId, id: `msg_s${turn}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Done counting.' }], usage } });
  send({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'Done counting.', session_id: session, usage, total_cost_usd: 0 });
}

async function compactionTurn() {
  send({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { model: modelId, id: 'msg_c', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'The owner asked about /etc/hosts; Chat read it and listed its names.' }], usage } });
  send({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'The owner asked about /etc/hosts; Chat read it and listed its names.', session_id: session, usage, total_cost_usd: 0 });
}

send({ type: 'system', subtype: 'init', session_id: session, model: modelId, tools: ['Read'], mcp_servers: [] });
let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg?.type !== 'user') return;  // control frames and the rest: nothing to answer
  queue = queue.then(() => (compaction ? compactionTurn() : slow(msg) ? slowTurn() : chatTurn(line)));
}).on('close', () => { queue.then(() => process.exit(0)); });
