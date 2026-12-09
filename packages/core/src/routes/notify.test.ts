// 4.22.0 plan, task 8: POST /api/terminals/:terminalId/notify (the `notify` thread tool).
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createNotifyRouter } from './notify.js';
import type { NotifyOutcome } from '../push/thread-notify.js';
import { closeKits, kit } from '../../tests/daemon/kit.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';

afterEach(() => closeKits());

describe('POST /api/terminals/:terminalId/notify', () => {
  it('answers 200 ok, and the outcome of a refusal with its status', async () => {
    const calls: [string, unknown][] = [];
    let outcome: NotifyOutcome = { ok: true };
    const app = express();
    app.use(express.json());
    app.use('/api', createNotifyRouter({ notify: (id, text) => { calls.push([id, text]); return outcome; } }));
    const ok = await request(app).post('/api/terminals/t1/notify').send({ text: 'Build is done' });
    expect(ok.status).toBe(200); expect(ok.body).toEqual({ ok: true });
    expect(calls).toEqual([['t1', 'Build is done']]);
    const message = 'This thread sent 6 notices in the last hour. That is the limit. Try again later.';
    outcome = { ok: false, status: 429, error: 'rate_limited', message };
    const limited = await request(app).post('/api/terminals/t1/notify').send({ text: 'again' });
    expect(limited.status).toBe(429); expect(limited.body).toEqual({ error: 'rate_limited', message });
    outcome = { ok: false, status: 400, error: 'bad_text', message: 'text must be 1 to 500 characters.' };
    const bad = await request(app).post('/api/terminals/t1/notify').send({});
    expect(bad.status).toBe(400); expect(bad.body.error).toBe('bad_text');
    expect(calls[2][1]).toBeUndefined();
  });

  it('a thread key may notify for its own thread only', async () => {
    const k = kit({ auth: 'gate' });
    const server = await k.server();
    sessionsDb.create(k.db, { id: 'P1', provider: 'claude-code', name: 'Reports', workingDir: k.dir });
    terminalsDb.create(k.db, { id: 'T1', sessionId: 'P1', type: 'claude-code', label: 'One' });
    terminalsDb.create(k.db, { id: 'T2', sessionId: 'P1', type: 'claude-code', label: 'Two' });
    const key = k.daemon.app.locals.keys.mint({ kind: 'thread', terminalId: 'T1' }).key as string;
    const post = (p: string, auth: string | null, body: unknown) => {
      const r = request(server).post(p);
      return (auth ? r.set('Authorization', `Bearer ${auth}`) : r).send(body as object);
    };
    expect((await post('/api/terminals/T1/notify', key, { text: 'x' })).status).toBe(200);
    expect((await post('/api/terminals/T2/notify', key, { text: 'x' })).status).toBe(403);
    // A local process with no credential and no sign of the web page is refused (D11).
    const keyless = await post('/api/terminals/T1/notify', null, { text: 'x' });
    expect(keyless.status).toBe(401);
    expect(keyless.body.error).toBe('auth_required');
  });
});
