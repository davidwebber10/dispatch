import { afterEach, describe, expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { GATE_HOOK_SCRIPT, gateHookCommand, gateHookEntry, installGateHook } from './gate-hook.js';
import { markerPath } from './turns.js';

let dirs: string[] = [];
let servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  servers = [];
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-hook-')); dirs.push(d); return d; }

/** Run the hook as Claude Code does: the command through a shell, the payload on stdin. */
function runHook(command: string, env: Record<string, string> = {}): Promise<{ code: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve) => {
    const p = spawn('/bin/sh', ['-c', command], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } });
    let stderr = ''; let stdout = '';
    p.stderr.on('data', (d) => { stderr += d; });
    p.stdout.on('data', (d) => { stdout += d; });
    p.on('close', (code) => resolve({ code, stderr, stdout }));
    p.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat ~/.ssh/id_rsa' } }));
  });
}

async function server(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/api/events/claude/t1?gate=1`;
}

describe('the PreToolUse command hook (review item 1: fail closed)', () => {
  test('no marker: allow at once, no request', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    expect(fs.statSync(script).mode & 0o777).toBe(0o700);
    let hits = 0;
    const url = await server((_q, r) => { hits++; r.statusCode = 204; r.end(); });
    expect((await runHook(gateHookCommand(script, dir, 't1', url))).code).toBe(0);
    expect(hits).toBe(0);
  });

  test('marker + the daemon is down: exit 2 (deny)', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    fs.writeFileSync(markerPath(dir, 't1'), '{}');
    const r = await runHook(gateHookCommand(script, dir, 't1', 'http://127.0.0.1:9/api/events/claude/t1?gate=1'));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/denied/);
  });

  test('marker + 204: allow; the key goes as a header, the payload as the body', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    fs.writeFileSync(markerPath(dir, 't1'), '{}');
    let auth = ''; let body = '';
    const url = await server((q, r) => { auth = String(q.headers.authorization); q.on('data', (d) => { body += d; }); q.on('end', () => { r.statusCode = 204; r.end(); }); });
    const r = await runHook(gateHookCommand(script, dir, 't1', url), { DISPATCH_AUTH: 'key-123' });
    expect(r.code).toBe(0);
    expect(auth).toBe('Bearer key-123');
    expect(JSON.parse(body).tool_name).toBe('Bash');
  });

  test('marker + a deny answer: exit 2 with the reason on stderr', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    fs.writeFileSync(markerPath(dir, 't1'), '{}');
    const url = await server((_q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The owner allows only: Read.' } })); });
    const r = await runHook(gateHookCommand(script, dir, 't1', url));
    expect(r.code).toBe(2);
    expect(r.stderr.trim()).toBe('The owner allows only: Read.');
  });

  test('marker + a 500 or a 401: exit 2', async () => {
    for (const status of [500, 401]) {
      const dir = tmp();
      const script = installGateHook(dir);
      fs.writeFileSync(markerPath(dir, 't1'), '{}');
      const url = await server((_q, r) => { r.statusCode = status; r.end('{}'); });
      expect((await runHook(gateHookCommand(script, dir, 't1', url))).code).toBe(2);
    }
  });

  test('marker + a daemon that never answers: exit 2 after the timeout', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    fs.writeFileSync(markerPath(dir, 't1'), '{}');
    const url = await server(() => { /* never answers */ });
    expect((await runHook(gateHookCommand(script, dir, 't1', url))).code).toBe(2);
  }, 15_000);

  test('the key never reaches argv: only printf (a shell builtin) sees it; curl reads its config on stdin', () => {
    const uses = GATE_HOOK_SCRIPT.split('\n').filter((l) => l.includes('DISPATCH_AUTH'));
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatch(/printf 'header = "Authorization: Bearer %s"\\n' "\$DISPATCH_AUTH"/);
    expect(GATE_HOOK_SCRIPT).toContain('curl -sS -m 5 -K -');
  });

  test('the settings entry is a command hook for every tool; paths with spaces are quoted', () => {
    const cmd = gateHookCommand('/a b/gate-hook.sh', '/a b', 't1', 'http://127.0.0.1:3456/x?gate=1');
    expect(cmd).toBe("/bin/sh '/a b/gate-hook.sh' '/a b/t1.turn' 'http://127.0.0.1:3456/x?gate=1'");
    expect(gateHookEntry(cmd)).toEqual({ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 10 }] });
  });
});
