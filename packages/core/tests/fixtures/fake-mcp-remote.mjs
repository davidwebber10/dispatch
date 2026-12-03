#!/usr/bin/env node
// A stand-in for mcp-remote in the shared-proxy tests: a stdio MCP server that records how it was
// started (FAKE_RECORD: a JSON line per start with argv, PATH and the env names it was asked about).
// FAKE_MODE: "normal" (default), "auth" (prints the sign-in marker and never answers), "signin-flow",
// "exit" (exits at once with code 3), "listchange" (sends tools/list_changed after initialized).
// In every mode a tools/call of the tool "stall" is never answered.
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.FAKE_MODE || 'normal';
if (process.env.FAKE_RECORD) {
  fs.appendFileSync(process.env.FAKE_RECORD, JSON.stringify({
    argv: process.argv.slice(2), path: process.env.PATH, secret: process.env.FAKE_SECRET_NAME ? process.env[process.env.FAKE_SECRET_NAME] ?? null : null,
    leaked: ['DISPATCH_AUTH', 'CLAUDE_CODE_OAUTH_TOKEN', 'OS_BOX_TOKEN'].filter((n) => process.env[n] !== undefined),
  }) + '\n');
}
if (mode === 'exit') process.exit(3);
// "wrapper": like npx, a child in the same process group that ignores TERM; this process exits on TERM at once.
// "wrapper-exit": the same grandchild, and this process exits by itself shortly after it answered the tool list.
if (mode === 'wrapper' || mode === 'wrapper-exit') {
  const { spawn } = await import('node:child_process');
  // The grandchild records itself only after its TERM handler is in place, so a stop must use KILL.
  const kid = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); require('fs').appendFileSync(process.env.FAKE_RECORD, JSON.stringify({ grandchild: process.pid }) + '\\n'); setInterval(() => {}, 1000)"], { stdio: 'ignore', env: process.env });
  void kid;
  process.on('SIGTERM', () => process.exit(0));
}
// "init-error": initialize answers an error that echoes a header; "exit-on-list": exits at the first tools/list.
// "signin-flow": only the sign-in run (it has --auth-timeout) asks for the browser, then it answers.
if (mode === 'auth' || (mode === 'signin-flow' && process.argv.includes('--auth-timeout'))) {
  process.stderr.write('\nPlease authorize this client by visiting:\nhttps://auth.example.com/authorize?x=1\n\n');
}
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const tools = [
  { name: 'readThing', description: 'read', inputSchema: { type: 'object' } },
  { name: 'deleteThing', description: 'delete', inputSchema: { type: 'object' } },
];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (mode === 'auth') return;
  if (m.method === 'initialize' && mode === 'init-error') send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'upstream said Authorization: Bearer upstream-echo-secret' } });
  else if (m.method === 'tools/list' && mode === 'exit-on-list') process.exit(4);
  else if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '9' }, instructions: 'fake instructions' } });
  else if (m.method === 'notifications/initialized') { if (mode === 'listchange') setTimeout(() => send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }), 20); }
  else if (m.method === 'tools/list') { send({ jsonrpc: '2.0', id: m.id, result: { tools } }); if (mode === 'wrapper-exit') setTimeout(() => process.exit(5), 200); }
  else if (m.method === 'notifications/cancelled') process.stderr.write(`cancelled ${m.params?.requestId} (${m.params?.reason})\n`);
  else if (m.method === 'tools/call' && m.params?.name === 'stall') { /* never answered: the proxy's call time limit */ }
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `called ${m.params?.name} ${JSON.stringify(m.params?.arguments ?? {})}` }] } });
  else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
});
rl.on('close', () => process.exit(0));
