import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createEndlessRouter } from './endless.js';

function app(doc: () => Promise<unknown>) {
  const svc = { available: true, docs: { doc } } as any;
  const a = express();
  a.use('/api/endless', createEndlessRouter(svc));
  return a;
}

describe('GET /api/endless/doc', () => {
  it('answers a doc that is too large with a plain sentence, the project-relative path and the size', async () => {
    const res = await request(app(async () => ({ kind: 'too_large', path: 'docs/plan.md', size: 3_000_000 })))
      .get('/api/endless/doc?project=p&path=plan.md');
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: 'This doc is too large to open here.', path: 'docs/plan.md', size: 3_000_000 });
  });
});

// ── 4.22.0 plan, task 7: clientId on a Chat send ────────────────────────────────────────────────
describe('POST /api/endless/send with a clientId', () => {
  const setup = () => {
    const send = vi.fn();
    const a = express();
    a.use(express.json());
    a.use('/api/endless', createEndlessRouter({ available: true, send } as any));
    return { app: a, send };
  };

  it('send passes clientId and answers 202; a duplicate answers 200 with duplicate true', async () => {
    const { app, send } = setup();
    send.mockReturnValueOnce('started').mockReturnValueOnce('duplicate');
    const a = await request(app).post('/api/endless/send').send({ text: 'hi', project: null, images: [], clientId: 'c-1' });
    expect(a.status).toBe(202); expect(a.body).toEqual({ ok: true });
    expect(send.mock.calls[0][0].clientId).toBe('c-1');
    const b = await request(app).post('/api/endless/send').send({ text: 'hi', project: null, images: [], clientId: 'c-1' });
    expect(b.status).toBe(200); expect(b.body).toEqual({ ok: true, duplicate: true });
  });

  it('a send with no clientId passes none and answers 202', async () => {
    const { app, send } = setup();
    send.mockReturnValueOnce('started');
    const a = await request(app).post('/api/endless/send').send({ text: 'hi', project: null, images: [] });
    expect(a.status).toBe(202);
    expect('clientId' in send.mock.calls[0][0]).toBe(false);
  });

  it.each(['', 'a'.repeat(65), 'has space', 'é', 7])('refuses the clientId %j with 400 and does not call send', async (clientId) => {
    const { app, send } = setup();
    const r = await request(app).post('/api/endless/send').send({ text: 'hi', project: null, images: [], clientId });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'clientId must be 1 to 64 characters: letters, digits, _ or -' });
    expect(send).not.toHaveBeenCalled();
  });
});
