#!/usr/bin/env node
// A fake of the Antigravity CLI (`agy`) for tests and for an isolated daemon. It writes the
// stream-json lines in the documented shapes (https://antigravity.google/docs/cli/headless/).
// It is NOT the real CLI: a pass against it does not prove that the real CLI behaves this way.
//
// Words in a user message select a behaviour: "hang" never ends the turn, "ask" ends with a
// question, "fail" gives an ERROR result, "die" ends the process, "denied" writes a notice to
// stderr. FAKE_AGY_AUTH=0 ends at start as a signed-out CLI. FAKE_AGY_LOG gets one JSON line
// per start with the arguments.
const fs = require('fs');
const readline = require('readline');

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };

if (argv[0] === '--version') { console.log('1.5.18'); process.exit(0); }
if (process.env.FAKE_AGY_AUTH === '0') {
  // As agy 1.5.18 does it signed out: an ERROR result, the reason on stderr, exit 1.
  process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'authentication failed or timed out', num_turns: 0, usage: {} } }) + '\n');
  process.stderr.write("Error: authentication required. Run 'agy' to log in, then retry.\n");
  process.exitCode = 1;
  return;
}
if (argv[0] === 'models') {
  console.log('gemini-4-neon-high             Gemini 4 Neon (High)');
  console.log('gemini-3.1-pro-high            Gemini 3.1 Pro (High)');
  process.exit(0);
}
if (flag('--input-format') !== 'stream-json') { console.log('This is a fake agy. Sign-in screen.'); process.exit(0); }

if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ argv, pid: process.pid }) + '\n');

const conversation = flag('--conversation') || 'conv-fake-1';
const model = flag('--model');
const write = (o) => process.stdout.write(JSON.stringify(o) + '\n');
write({ event: 'init', conversation_id: conversation, init: { cwd: process.cwd(), tools: ['run_command'], permission_mode: argv.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review', ...(model ? { model } : {}) } });

let step = 0;
let turns = 0;
const total = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
const update = (o) => write({ event: 'step_update', step_update: { conversation_id: conversation, step_index: step, ...o } });

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.event !== 'user') return;
  const text = String(msg.message && msg.message.content || '');
  if (process.env.FAKE_AGY_INPUTS) fs.appendFileSync(process.env.FAKE_AGY_INPUTS, JSON.stringify(text) + '\n');
  update({ state: 'DONE', step_type: 'user_input' }); step += 1;
  if (/\bdie\b/.test(text)) { process.stderr.write('agy: lost the connection\n'); process.exit(3); }
  if (/\bhang\b/.test(text)) { update({ state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Working on it' }); return; }
  if (/\bfail\b/.test(text)) {
    write({ event: 'result', result: { conversation_id: conversation, status: 'ERROR', response: '', error: 'invalid model selection', num_turns: turns, usage: total } });
    return;
  }
  if (/\bdenied\b/.test(text)) process.stderr.write('Tool run_command needs permission. Add command(ls) to permissions.allow.\n');
  update({ state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'git status --short' } } });
  update({ state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.07, tool_info: { name: 'run_command', parameters: { CommandLine: 'git status --short' }, output: ' M README.md\n' } }); step += 1;
  const answer = /\bask\b/.test(text) ? 'Which file do you want me to change?' : 'One file has changes: README.md.';
  update({ state: 'ACTIVE', step_type: 'agent_response', text_delta: answer.slice(0, 8) });
  update({ state: 'DONE', step_type: 'agent_response', text_delta: answer.slice(8), usage: { input_tokens: 1200, output_tokens: 40, thinking_tokens: 10, cache_read_tokens: 800, total_tokens: 1240 } }); step += 1;
  turns += 1;
  total.input_tokens += 1000; total.output_tokens += 50; total.cache_read_tokens += 600; total.total_tokens += 1050;
  write({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS', response: answer, duration_seconds: 1.2, num_turns: turns, usage: { ...total } } });
}).on('close', () => process.exit(0));
