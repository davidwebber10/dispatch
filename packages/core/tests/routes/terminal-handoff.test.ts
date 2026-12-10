import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createApp } from '../../src/server.js';
import { initSchema } from '../../src/db/schema.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { MessageJournal } from '../../src/journal/journal.js';
import { threadCreate } from '../../src/profile/business-gate.js';

// "Hand off to" through the New Thread dialog (owner, 2026-11-28): POST /api/sessions/:id/terminals with
// `handoffFrom` makes a thread on the picked harness WITH the picked model, in the source's folder,
// linked to the source, with the budgeted replay as its first message.

describe('POST /api/sessions/:id/terminals with handoffFrom', () => {
  let app: any;
  let db: Database.Database;
  let sessionId: string;
  let create: ReturnType<typeof vi.spyOn>;
  let send: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    db = new Database(':memory:');
    initSchema(db);
    app = createApp({ db, skipPty: true });
    sessionId = (await request(app).post('/api/sessions').send({ provider: 'claude-code', workingDir: '/tmp', name: 'p' })).body.id;
    terminalsDb.create(db, { id: 'src', sessionId, type: 'claude-code', label: 'Fix the login bug', workingDir: '/tmp/wt' });
    const j = new MessageJournal(db);
    j.append('src', { kind: 'user', payload: { type: 'user', message: { role: 'user', content: 'fix the login bug' } } });
    j.append('src', { kind: 'assistant', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed in auth.ts.' }] } } });
    const svc = app._sessionService;
    vi.spyOn(svc, 'structuredManagerFor').mockReturnValue({} as any);
    create = vi.spyOn(svc, 'createTerminal').mockImplementation(((sid: string, type: string, label: string, _s: unknown, dir: string, _e: unknown, config: unknown) =>
      ({ id: 'new', sessionId: sid, type, label, workingDir: dir, config })) as any);
    send = vi.spyOn(svc, 'sendThreadMessage').mockReturnValue({ transport: 'structured', droppedNonText: false });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('makes the thread with the picked model, Pretty, in the source folder, linked, with the replay as context and no message', async () => {
    const res = await request(app).post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'codex', handoffFrom: 'src', config: { model: 'gpt-6-astra', transport: 'pty' } });
    expect(res.status).toBe(201);
    expect(res.body.handoff).toMatchObject({ included: 2, omitted: 0 });
    const [sid, type, label, , dir, , config] = create.mock.calls[0];
    // No label: the normal title of a new thread; the link back is the only marker.
    expect([sid, type, label, dir]).toEqual([sessionId, 'codex', undefined, '/tmp/wt']);
    expect(config).toMatchObject({ model: 'gpt-6-astra', transport: 'structured', handoffFrom: { terminalId: 'src', type: 'claude-code', label: 'Fix the login bug' } });
    // No message: the replay is the thread's context, and it waits for the user's first message.
    expect(send).not.toHaveBeenCalled();
    expect((config as any).handoffReplay).toContain('Fixed in auth.ts.');
  });

  it('refuses the source harness, the plain shell, another project, a queue, and a thread key', async () => {
    const post = (body: object) => request(app).post(`/api/sessions/${sessionId}/terminals`).send(body);
    expect((await post({ type: 'claude-code', handoffFrom: 'src' })).status).toBe(400);
    expect((await post({ type: 'shell', handoffFrom: 'src' })).status).toBe(400);
    expect((await post({ type: 'codex', handoffFrom: 'src', queued: true })).status).toBe(400);
    const other = (await request(app).post('/api/sessions').send({ provider: 'claude-code', workingDir: '/tmp', name: 'q' })).body.id;
    expect((await request(app).post(`/api/sessions/${other}/terminals`).send({ type: 'codex', handoffFrom: 'src' })).status).toBe(400);
    terminalsDb.create(db, { id: 'peer', sessionId, type: 'claude-code', label: 'peer' });
    const key = app.locals.keys.mint({ kind: 'thread', terminalId: 'peer' }).key as string;
    const keyed = await post({ type: 'codex', handoffFrom: 'src' }).set('Authorization', `Bearer ${key}`);
    expect(keyed.status).toBeGreaterThanOrEqual(400);
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('the business profile refuses a handoff', () => {
    const verdict = threadCreate({ body: { type: 'claude-code', handoffFrom: 'src', config: {} } } as any, {} as any);
    expect(verdict?.message).toMatch(/not available/);
  });
});
