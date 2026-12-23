// docker/hosted/memguard-proof/harness.mjs: a stand-in for an agent harness in stream-json mode, for the
// memory-guard proof only. A message `RUN <shell command>` starts that command as a child, the way a
// Bash tool does (its own shell, its own process group), and keeps the turn open until the command has
// ended and one more second has passed. Every other message is answered with `heard:<text>`: a message
// that arrives while the turn is open shows before the turn's result, as an agent would read it.
//
// After a restart the daemon resumes the thread (`-r`) with a "continue" message. An agent then often
// runs its last command again; so does this stand-in (the command is kept in a file in the home).
//
// `LOOP <shell command>`: an agent that does not listen. It runs the command, and runs it again each
// time it is told that the command was stopped, until its turn is interrupted.
// `EAT <MB>`: the harness itself takes that much memory (no command below it holds any).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const say = (text) => send({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const done = () => send({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-proof' });
const last = path.join(process.env.HOME ?? '/tmp', 'proof', `last-command-${path.basename(process.cwd())}`);
let running = 0;
let loop = null;
const eaten = [];

function run(command) {
  fs.mkdirSync(path.dirname(last), { recursive: true });
  fs.writeFileSync(last, command);
  running++;
  const started = Date.now();
  const child = spawn('/bin/bash', ['-c', command], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-400); });
  say(`tool-started pid=${child.pid}`);
  child.on('close', (code, signal) => {
    // What a harness gives the model: the end of the output, the exit code or the signal.
    say(`tool-ended exit=${code} signal=${signal} ms=${Date.now() - started} output=${JSON.stringify(out.trim().split('\n').slice(-2).join(' | '))}`);
    setTimeout(() => { running--; if (running === 0) { try { fs.unlinkSync(last); } catch { /* gone */ } done(); } }, 1000);
  });
}

send({ type: 'system', subtype: 'init', apiKeySource: 'none', model: 'claude', session_id: 'sess-proof' });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    // An interrupt ends the open turn (the commands keep their own life, as with a real harness's background work).
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } });
    if (msg.request?.subtype === 'interrupt') { loop = null; say('turn-interrupted'); send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sess-proof' }); }
    return;
  }
  if (msg.type !== 'user') return;
  const raw = msg.message?.content ?? '';
  const text = typeof raw === 'string' ? raw : raw.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
  if (text.startsWith('RUN ')) return run(text.slice(4));
  if (text.startsWith('LOOP ')) { loop = text.slice(5); return run(loop); }
  if (text.startsWith('EAT ')) {
    say('eating');
    const take = () => { eaten.push(Buffer.alloc(64 << 20, 1)); if (eaten.length * 64 < Number(text.slice(4))) setTimeout(take, 5); else { say('ate'); done(); } };
    return take();
  }
  say(`heard:${text}`);
  if (loop && /was stopped because it used too much/.test(text)) return run(loop);
  if (/restarted while you were working/.test(text) && fs.existsSync(last)) return run(fs.readFileSync(last, 'utf8'));
  if (running === 0) done();
});
