import { afterEach, describe, expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { GATE_HOOK_SCRIPT, gateHookCommand, gateHookEntry, installGateHook, policyHookCommand } from './gate-hook.js';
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
    // A hook that decides without its payload can exit before the write lands (EPIPE): the exit code and output are the result.
    p.stdin.on('error', () => {});
    p.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat ~/.ssh/id_rsa' } }));
  });
}

/**
 * A deny as Claude Code reads it without the command line (leak fix 2026-12-01): exit 0 and a PreToolUse deny on
 * stdout. With exit 2 Claude Code puts "[<the hook command>]: <stderr>" into the tool result, which a shared viewer
 * sees: the owner's home path, the terminal id and the daemon's port. With the JSON deny it puts only the reason.
 */
function denied(r: { code: number | null; stderr: string; stdout: string }): string {
  expect(r.code).toBe(0);
  expect(r.stderr).toBe('');
  const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
  expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
  expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  return out.hookSpecificOutput.permissionDecisionReason;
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

  test('marker + the daemon is down: a JSON deny', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    fs.writeFileSync(markerPath(dir, 't1'), '{}');
    const r = await runHook(gateHookCommand(script, dir, 't1', 'http://127.0.0.1:9/api/events/claude/t1?gate=1'));
    expect(denied(r)).toMatch(/denied/);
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

  test('marker + a deny answer: a JSON deny with the reason, no command line anywhere', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    fs.writeFileSync(markerPath(dir, 't1'), '{}');
    const url = await server((_q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The owner allows only: Read.' } })); });
    const r = await runHook(gateHookCommand(script, dir, 't1', url));
    expect(denied(r)).toBe('The owner allows only: Read.');
    expect(r.stdout).not.toContain(dir);
    expect(r.stdout).not.toContain('127.0.0.1');
  });

  test('a reason with a backslash or a control character still gives valid JSON (a broken JSON would allow)', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    fs.writeFileSync(markerPath(dir, 't1'), '{}');
    const url = await server((_q, r) => { r.end('{"hookSpecificOutput":{"permissionDecisionReason":"No \\ way \\u0041 \t here."}}'); });
    expect(denied(await runHook(gateHookCommand(script, dir, 't1', url)))).toMatch(/^No/);
  });

  test('marker + a 500 or a 401: a JSON deny', async () => {
    for (const status of [500, 401]) {
      const dir = tmp();
      const script = installGateHook(dir);
      fs.writeFileSync(markerPath(dir, 't1'), '{}');
      const url = await server((_q, r) => { r.statusCode = status; r.end('{}'); });
      expect(denied(await runHook(gateHookCommand(script, dir, 't1', url)))).toMatch(/denied/);
    }
  });

  test('marker + a daemon that never answers: a JSON deny after the timeout', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    fs.writeFileSync(markerPath(dir, 't1'), '{}');
    const url = await server(() => { /* never answers */ });
    expect(denied(await runHook(gateHookCommand(script, dir, 't1', url)))).toMatch(/denied/);
  }, 15_000);

  test('stdout cannot be written: still a deny (exit 2), never a silent allow', async () => {
    const dir = tmp();
    const script = installGateHook(dir);
    fs.writeFileSync(markerPath(dir, 't1'), '{}');
    const r = await runHook(`{ ${gateHookCommand(script, dir, 't1', 'http://127.0.0.1:9/x?gate=1')}; } >&-`);
    expect(r.code).toBe(2);
  });

  // Claude Code runs the tool when a hook exits with any code but 0 or 2 (a non-blocking error). A script that
  // crashes, is missing or is killed must still block: the command line turns every other exit into 2.
  test('a crashing or missing script blocks the tool (exit 2), never a non-blocking error', async () => {
    const dir = tmp();
    const crash = path.join(dir, 'crash.sh');
    fs.writeFileSync(crash, 'exit 1\n');
    expect((await runHook(gateHookCommand(crash, dir, 't1', 'http://127.0.0.1:9/x?gate=1'))).code).toBe(2);
    expect((await runHook(gateHookCommand(path.join(dir, 'gone.sh'), dir, 't1', 'http://127.0.0.1:9/x?gate=1'))).code).toBe(2);
    const killed = path.join(dir, 'killed.sh');
    fs.writeFileSync(killed, 'kill -9 $$\n');
    expect((await runHook(gateHookCommand(killed, dir, 't1', 'http://127.0.0.1:9/x?gate=1'))).code).toBe(2);
  });

  test('the key never reaches argv: only printf (a shell builtin) sees it; curl reads its config on stdin', () => {
    const uses = GATE_HOOK_SCRIPT.split('\n').filter((l) => l.includes('DISPATCH_AUTH'));
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatch(/printf 'header = "Authorization: Bearer %s"\\n' "\$DISPATCH_AUTH"/);
    expect(GATE_HOOK_SCRIPT).toContain('curl -sS -m 5 -K -');
  });

  test('the settings entry is a command hook for every tool; paths with spaces are quoted', () => {
    const cmd = gateHookCommand('/a b/gate-hook.sh', '/a b', 't1', 'http://127.0.0.1:3456/x?gate=1');
    expect(cmd).toBe("/bin/sh '/a b/gate-hook.sh' '/a b/t1.turn' 'http://127.0.0.1:3456/x?gate=1' || exit 2");
    expect(gateHookEntry(cmd)).toEqual({ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 10 }] });
  });
});

describe("the same hook for Dispatch's own rules (policyHookCommand)", () => {
  test('it always asks, with no marker of a viewer turn: 204 runs the tool, a deny gives its reason', async () => {
    const script = installGateHook(tmp());
    let deny = false;
    const url = await server((_q, r) => {
      if (!deny) { r.statusCode = 204; return void r.end(); }
      r.setHeader('content-type', 'application/json');
      r.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Do not push.' } }));
    });
    const ok = await runHook(policyHookCommand(script, url));
    expect(ok).toEqual({ code: 0, stdout: '', stderr: '' });
    deny = true;
    expect(denied(await runHook(policyHookCommand(script, url)))).toBe('Do not push.');
  });
  test('it fails closed, and its reason speaks of no viewer', async () => {
    const script = installGateHook(tmp());
    const reason = denied(await runHook(policyHookCommand(script, 'http://127.0.0.1:1/x')));
    expect(reason).toContain('Dispatch checks each tool of this thread');
    expect(reason).not.toContain('viewer');
    expect((await runHook(policyHookCommand('/no/such/script.sh', 'http://127.0.0.1:1/x'))).code).toBe(2);
  });
});
