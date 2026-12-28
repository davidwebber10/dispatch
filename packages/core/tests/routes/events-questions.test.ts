// The two hooks that ask the daemon a question (2026-12-28): Dispatch's own rules in auto mode, and a run's approval.
import { afterEach, describe, expect, test } from 'vitest';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createEventsRouter, type HookQuestions } from '../../src/routes/events.js';
import { HeldApprovals } from '../../src/sessions/held-approvals.js';

let servers: http.Server[] = [];
afterEach(() => { for (const s of servers) s.close(); servers = []; });
function app(q?: Partial<HookQuestions>) {
  const ingested: unknown[] = [];
  const a = express();
  a.use(express.json());
  a.use('/api/events', createEventsRouter({ ingest: (_p: string, _t: string, b: unknown) => { ingested.push(b); } } as never, undefined, q ? { policy: () => undefined, approve: () => null, ...q } : undefined));
  return { a, ingested };
}
const call = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push' } };

describe('?policy=1', () => {
  test('a deny carries its reason, with no quote that would end it early; no objection is a 204', async () => {
    const { a, ingested } = app({ policy: (_id, tool, input) => (tool === 'Bash' && /push/.test((input as any).command) ? 'Do not "push".\nSpawn an agent.' : null) });
    const r = await request(a).post('/api/events/claude/t1?policy=1').send(call);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: "Do not 'push'. Spawn an agent." } });
    expect((await request(a).post('/api/events/claude/t1?policy=1').send({ ...call, tool_input: { command: 'ls' } })).status).toBe(204);
    expect(ingested).toEqual([]); // not a status event
  });
  test('fails closed: no such thread, a throw, another provider, or no policy at all is an error, never a 204', async () => {
    for (const { a } of [app({ policy: () => undefined }), app({ policy: () => { throw new Error('boom'); } }), app()]) {
      expect((await request(a).post('/api/events/claude/t1?policy=1').send(call)).status).toBe(500);
    }
    expect((await request(app({ policy: () => null }).a).post('/api/events/codex/t1?policy=1').send(call)).status).toBe(500);
  });
});

describe('?approve=1', () => {
  test('the hook gets no answer until the person gives one', async () => {
    const held = new HeldApprovals();
    const { a } = app({ approve: (id, p) => held.hold(id, p) });
    let status = 0;
    const res = request(a).post('/api/events/claude/t1?approve=1').send(call).then((r) => { status = r.status; return r; });
    while (!held.front('t1')) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 50));
    expect(status).toBe(0);
    held.answer('t1', held.front('t1')!.requestId, true);
    expect((await res).body.hookSpecificOutput.decision).toEqual({ behavior: 'allow' });
  });
  test('a run that ends lets its request go: no card stays', async () => {
    const held = new HeldApprovals();
    const { a } = app({ approve: (id, p) => held.hold(id, p) });
    const s = http.createServer(a); servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const c = http.request({ port: (s.address() as AddressInfo).port, method: 'POST', path: '/api/events/claude/t1?approve=1', headers: { 'content-type': 'application/json' } });
    c.on('error', () => {});
    c.end(JSON.stringify(call));
    while (!held.front('t1')) await new Promise((r) => setTimeout(r, 5));
    c.destroy();
    const end = Date.now() + 2000;
    while (held.front('t1') && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    expect(held.front('t1')).toBeNull();
  });
  test('a thread that is no run is not held: its CLI asks by itself', async () => {
    expect((await request(app({ approve: () => null }).a).post('/api/events/claude/t1?approve=1').send(call)).status).toBe(204);
  });
});
