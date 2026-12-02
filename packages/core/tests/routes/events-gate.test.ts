// The events route with the share gate (security review 2026-12-01, item 1): it fails closed.
import { describe, expect, test } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createEventsRouter } from '../../src/routes/events.js';

function app(gate: Parameters<typeof createEventsRouter>[1]) {
  const ingested: unknown[] = [];
  const a = express();
  a.use(express.json());
  a.use('/api/events', createEventsRouter({ ingest: (_p: string, _t: string, b: unknown) => { ingested.push(b); } } as never, gate));
  return { a, ingested };
}

describe('events route + share gate', () => {
  test('an async deny is a 200 with the deny JSON; no decision is a 204', async () => {
    const deny = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } };
    const { a } = app(async (_t, p) => ((p as { tool_name?: string }).tool_name === 'Bash' ? deny : null));
    const r = await request(a).post('/api/events/claude/t1?gate=1').send({ hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(deny);
    expect((await request(a).post('/api/events/claude/t1?gate=1').send({ hook_event_name: 'PreToolUse', tool_name: 'Read' })).status).toBe(204);
  });
  test('a gate that throws is a 500 (the command hook denies on it), never a 204', async () => {
    const { a } = app(async () => { throw new Error('boom'); });
    const r = await request(a).post('/api/events/claude/t1?gate=1').send({ hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    expect(r.status).toBe(500);
    const s = await request(a).post('/api/events/claude/t1').send({ hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    expect(s.status).toBe(500);
  });
  test('gate=1 is not a status event; the status hook is', async () => {
    const { a, ingested } = app(async () => null);
    await request(a).post('/api/events/claude/t1?gate=1').send({ hook_event_name: 'PreToolUse' });
    expect(ingested).toHaveLength(0);
    await request(a).post('/api/events/claude/t1').send({ hook_event_name: 'Stop' });
    expect(ingested).toHaveLength(1);
  });
});
