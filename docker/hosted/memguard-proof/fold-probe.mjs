// docker/hosted/memguard-proof/fold-probe.mjs: does the REAL pinned Claude Code give the model a message
// that arrives while a Bash command runs, in the same turn? (run-proof.sh, section L.)
//
// It runs INSIDE a container of the image under test, with no network. This one file is the model
// stand-in (loopback), and the driver that does what the daemon does: it starts Claude Code in
// stream-json mode, sends one message, and when the Bash command the "model" asked for runs, it ends
// that command with SIGKILL (by its pid, which the command wrote to a file) and writes the memory
// guard's message on Claude Code's stdin. It prints one JSON line: what the model read next.
//
//   node fold-probe.mjs PORT "<the guard's message>"
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const port = Number(process.argv[2]);
const notice = process.argv[3];
const PID_FILE = '/tmp/fold/pid';
const sse = (res, model, block, stop) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const w = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  w('message_start', { message: { id: 'msg_proof', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  if (block.type === 'text') {
    w('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    w('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
  } else {
    w('content_block_start', { index: 0, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
    w('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  }
  w('content_block_stop', { index: 0 });
  w('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 1 } });
  w('message_stop', {});
  res.end();
};
const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((p) => (p.type === 'tool_result' ? textOf(p.content) : p.text ?? '')).join('\n'));

let calls = 0;      // model calls that carry the Bash tool (the turn's own calls, not side calls)
let report = null;
http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    if (req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"input_tokens":1}'); }
    if (req.method !== 'POST' || !req.url.includes('/v1/messages')) { res.writeHead(404); return res.end(); }
    let body = {};
    try { body = JSON.parse(raw); } catch { /* an empty answer below */ }
    if (!(body.tools ?? []).some((t) => t.name === 'Bash')) return sse(res, body.model, { type: 'text', text: 'ok' }, 'end_turn');
    calls++;
    const messages = body.messages ?? [];
    const result = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((p) => p.type === 'tool_result');
    if (!result) {
      return sse(res, body.model, { type: 'tool_use', id: 'toolu_proof', name: 'Bash', input: { command: `echo $$ > ${PID_FILE}; exec sleep 60`, description: 'Wait' } }, 'tool_use');
    }
    // The first model call after the command ended: does it carry the guard's message?
    if (!report) {
      const after = messages.slice(messages.findIndex((m) => Array.isArray(m.content) && m.content.includes(result)));
      report = {
        modelCall: calls,
        // What the harness alone tells the model about a command that got SIGKILL.
        toolResult: textOf(result.content).replace(/\s+/g, ' ').slice(0, 80), toolResultIsError: result.is_error === true,
        guardMessageInSameCall: after.some((m) => m.role === 'user' && textOf(m.content).includes(notice)),
      };
    }
    sse(res, body.model, { type: 'text', text: 'done' }, 'end_turn');
  });
}).listen(port, '127.0.0.1', () => {
  fs.mkdirSync('/tmp/fold', { recursive: true });
  const cli = spawn('/usr/local/libexec/dispatch-workload', ['claude', 'claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--allowedTools', 'Bash', '--strict-mcp-config'], {
    cwd: '/tmp/fold', stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, ANTHROPIC_AUTH_TOKEN: 'made-up', ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  });
  const user = (text) => cli.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
  let turns = 0;
  let buffer = '';
  cli.stdout.on('data', (d) => {
    buffer += d;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      let frame; try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type !== 'result') continue;
      turns++;
      // The first result ends the turn. A message that was NOT folded starts a second turn: give it two seconds to show.
      if (turns === 1) setTimeout(() => { console.log(JSON.stringify({ ...report, turnsUntilRead: turns })); cli.stdin.end(); process.exit(0); }, 2000);
    }
  });
  user('go');
  const wait = setInterval(() => {
    let pid = 0;
    try { pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim()); } catch { return; }
    if (!pid) return;
    clearInterval(wait);
    setTimeout(() => { process.kill(pid, 'SIGKILL'); user(notice); }, 1000);
  }, 100);
  setTimeout(() => { console.log(JSON.stringify({ error: 'no result in 80 s', report })); process.exit(1); }, 80_000);
});
