import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { parseModelAccess, setCompanyModelSource } from '../../src/os/company-model.js';
import { createApp } from '../../src/server.js';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { ConversationReader } from '../../src/conversation/reader.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/** `toolsAvailable` is recorded at spawn (plugins slice 3); these tests are about the keys they set. */
const withoutTools = (c: Record<string, unknown>) => { const { toolsAvailable: _t, ...rest } = c ?? {}; return rest; };

describe('terminal routes', () => {
  let app: any;
  let db: Database.Database;
  let sessionId: string;
  let tmpDir: string;

  beforeEach(async () => {
    db = new Database(':memory:');
    initSchema(db);
    app = createApp({ db, skipPty: true });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commandcenter-terminal-test-'));
    fs.writeFileSync(path.join(tmpDir, 'context.txt'), 'use me');

    // Create a session (no auto-terminal now)
    const res = await request(app)
      .post('/api/sessions')
      .send({ provider: 'claude-code', workingDir: tmpDir, name: 'test' });
    sessionId = res.body.id;
  });

  it('accepts only the broker pair for a picked thread and rejects a stale grant before creation', async () => {
    const { FakeManager } = await import('../endless/fake-manager.js');
    app = createApp({ db, skipPty: true, managers: new Map([
      ['claude-code', new FakeManager().asManager()], ['codex', new FakeManager().asManager()],
    ]) });
    app._sessionService.setDaemonApi('http://127.0.0.1:1');
    const model = 'glm-5-4';
    const config = { modelSource: 'company', askPicker: 'v1', model, transport: 'structured', approvals: 'smart' };
    const create = (type: string, extra = {}) => request(app).post('/api/sessions/' + sessionId + '/terminals')
      .send({ type, config: { ...config, ...extra } });
    const access = parseModelAccess({ subscriptionsAllowed: false, threadPicker: [{ harness: 'codex', model, wire: 'responses' }] })!;
    setCompanyModelSource({ access: () => access, proxy: () => null, personalClaudeSignedIn: async () => false });
    try {
      expect((await create('claude-code')).status).toBe(403);
      expect((await create('opencode')).status).toBe(403);
      expect((await create('codex', { transport: 'pty' })).status).toBe(403);
      expect((await create('codex', { model: 'gpt-6.1-sol' })).status).toBe(403);
      const result = await create('codex');
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      expect(result.body.config).toMatchObject(config);
      access.threadPicker = [];
      expect((await create('codex')).status).toBe(403);
      expect((await request(app).get('/api/sessions/' + sessionId + '/terminals')).body).toHaveLength(1);
    } finally { setCompanyModelSource(null); }
  });

  it('GET /api/sessions/:id/terminals lists terminals (empty initially)', async () => {
    const res = await request(app).get(`/api/sessions/${sessionId}/terminals`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(0);
  });

  it('GET /api/sessions/:id/terminals excludes agent runner terminals (config.runner)', async () => {
    terminalsDb.create(db, { id: 'normal-1', sessionId, type: 'claude-code', label: 'thread', skipPermissions: false });
    terminalsDb.create(db, { id: 'runner-1', sessionId, type: 'claude-code', label: 'agent run', skipPermissions: true, config: { runner: true, runnerPrompt: 'go' } });

    const list = await request(app).get(`/api/sessions/${sessionId}/terminals`);
    expect(list.status).toBe(200);
    const ids = list.body.map((t: any) => t.id);
    expect(ids).toContain('normal-1');
    expect(ids).not.toContain('runner-1');
  });

  it('GET /terminals/:id/conversation parses the claude transcript (incremental + missing-file)', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-conv-home-'));
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const wd = '/tmp/proj-x';
      const sid = 'sess-123';
      terminalsDb.create(db, { id: 'cc-1', sessionId, type: 'claude-code', label: 'thread', skipPermissions: true, workingDir: wd, externalId: sid });

      let r = await request(app).get('/api/terminals/cc-1/conversation').expect(200);
      expect(r.body).toMatchObject({ items: [], cursor: 0 }); // missing file

      const dir = path.join(home, '.claude', 'projects', wd.replace(/\//g, '-'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${sid}.jsonl`),
        '{"type":"user","message":{"role":"user","content":"hi"},"uuid":"u1"}\n' +
        '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]},"uuid":"a1"}\n');

      r = await request(app).get('/api/terminals/cc-1/conversation').expect(200);
      expect(r.body.items.map((i: any) => i.kind)).toEqual(['user', 'assistant']);
      expect(r.body.cursor).toBe(2);

      const r2 = await request(app).get(`/api/terminals/cc-1/conversation?since=${r.body.cursor}`).expect(200);
      expect(r2.body.items).toEqual([]);
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('GET /terminals/:id/conversation?beforeUuid=X anchors precisely on a transcript-line uuid (avoids overlapping the newest window)', async () => {
    // Regression for the tool-ordering bug (a6ff2ef follow-up): loadOlder's FIRST call used
    // to always fetch the newest REST window (`before` unset), which could overlap a ws-
    // replayed tail already rendered client-side. `beforeUuid` lets the client anchor on the
    // real identity of the oldest item it already has, so this call reaches genuinely older
    // content directly instead of relying on dedup to paper over the overlap.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-conv-anchor-'));
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const wd = '/tmp/proj-anchor';
      const sid = 'sess-anchor';
      terminalsDb.create(db, { id: 'cc-anchor', sessionId, type: 'claude-code', label: 'thread', skipPermissions: true, workingDir: wd, externalId: sid });
      const dir = path.join(home, '.claude', 'projects', wd.replace(/\//g, '-'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${sid}.jsonl`),
        '{"type":"user","message":{"role":"user","content":"first"},"uuid":"u1"}\n' +
        '{"type":"assistant","message":{"content":[{"type":"text","text":"second"}]},"uuid":"u2"}\n' +
        '{"type":"user","message":{"role":"user","content":"third"},"uuid":"u3"}\n');

      // "third" (u3) is the oldest item already rendered from the ws tail — anchoring on it
      // must return strictly what precedes it (first, second), never third itself.
      const r = await request(app).get('/api/terminals/cc-anchor/conversation?beforeUuid=u3').expect(200);
      expect(r.body.items.map((i: any) => i.text)).toEqual(['first', 'second']);
      expect(r.body.hasMore).toBe(false);

      // An unresolvable anchor (not yet on disk, or from a different thread) falls back to
      // the newest-window default rather than returning nothing.
      const r2 = await request(app).get('/api/terminals/cc-anchor/conversation?beforeUuid=does-not-exist').expect(200);
      expect(r2.body.items.map((i: any) => i.text)).toEqual(['first', 'second', 'third']);
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('GET /conversation recovers a missing session id from the transcript dir + persists it', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-conv-rec-'));
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const wd = '/tmp/proj-rec';
      terminalsDb.create(db, { id: 'cc-rec', sessionId, type: 'claude-code', label: 't', skipPermissions: true, workingDir: wd }); // no externalId
      const dir = path.join(home, '.claude', 'projects', wd.replace(/\//g, '-'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'rec-uuid-1.jsonl'), '{"type":"user","message":{"role":"user","content":"hey"},"uuid":"u1"}\n');

      const r = await request(app).get('/api/terminals/cc-rec/conversation').expect(200);
      expect(r.body.items.map((i: any) => i.kind)).toEqual(['user']);
      // single transcript in the dir => external_id is linked for next time
      expect(terminalsDb.getById(db, 'cc-rec')?.external_id).toBe('rec-uuid-1');
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('conversation is marked unsupported for non-claude terminals', async () => {
    terminalsDb.create(db, { id: 'sh-c', sessionId, type: 'shell', label: 's', skipPermissions: false });
    const r = await request(app).get('/api/terminals/sh-c/conversation').expect(200);
    expect(r.body.unsupported).toBe(true);
  });

  it('a reader error answers 500 with a client message, not a hung request', async () => {
    terminalsDb.create(db, { id: 'cc-err', sessionId, type: 'claude-code', label: 't', skipPermissions: true, workingDir: '/tmp/proj-err', externalId: 'sess-err' });
    const boom = Object.assign(new Error("EIO: i/o error, read '/Users/someone/.claude/projects/x/sess-err.jsonl'"), { code: 'EIO' });
    const page = vi.spyOn(ConversationReader.prototype, 'page').mockRejectedValue(boom);
    const search = vi.spyOn(ConversationReader.prototype, 'search').mockRejectedValue(boom);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = await request(app).get('/api/terminals/cc-err/conversation?limit=5').timeout(5000);
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ error: 'Could not read the conversation' }); // no path, no system text
      expect(page).toHaveBeenCalledWith('cc-err', { since: undefined, before: undefined, beforeUuid: undefined, limit: 5 });

      const s = await request(app).get('/api/terminals/cc-err/conversation/search?q=x').timeout(5000);
      expect(s.status).toBe(500);
      expect(s.body).toEqual({ error: 'Could not search the conversation' });
      expect(log).toHaveBeenCalledTimes(2); // the detail stays in the daemon log
    } finally {
      page.mockRestore(); search.mockRestore(); log.mockRestore();
    }
  });

  it('GET /conversation/search finds text in a Claude transcript, newest first; a Codex thread gives no match', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-conv-search-'));
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const wd = '/tmp/proj-search';
      terminalsDb.create(db, { id: 'cc-s', sessionId, type: 'claude-code', label: 't', skipPermissions: true, workingDir: wd, externalId: 'sess-s' });
      terminalsDb.create(db, { id: 'cx-s', sessionId, type: 'codex', label: 't', skipPermissions: true, workingDir: wd, externalId: 'sess-s' });
      const dir = path.join(home, '.claude', 'projects', wd.replace(/\//g, '-'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'sess-s.jsonl'),
        '{"type":"user","message":{"role":"user","content":"find the Marker here"},"uuid":"u1"}\n' +
        '{"type":"assistant","message":{"content":[{"type":"text","text":"nothing"}]},"uuid":"u2"}\n' +
        '{"type":"user","message":{"role":"user","content":"a second marker"},"uuid":"u3"}\n');
      const r = await request(app).get('/api/terminals/cc-s/conversation/search?q=MARKER').expect(200);
      expect(r.body.matches).toEqual([
        { line: 2, kind: 'user', snippet: 'a second marker' },
        { line: 0, kind: 'user', snippet: 'find the Marker here' },
      ]);
      expect((await request(app).get('/api/terminals/cc-s/conversation/search?q=').expect(200)).body).toEqual({ matches: [] });
      expect((await request(app).get('/api/terminals/cx-s/conversation/search?q=marker').expect(200)).body).toEqual({ matches: [] });
      expect((await request(app).get('/api/terminals/nope/conversation/search?q=marker').expect(200)).body).toEqual({ matches: [] });
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  describe('GET /api/terminals/:terminalId/scrollback', () => {
    it('returns the manager\'s byte count as { totalBytes } plus the ring\'s offsets', async () => {
      const create = await request(app)
        .post(`/api/sessions/${sessionId}/terminals`)
        .send({ type: 'shell', workingDir: '/tmp' });
      const id = create.body.id;

      const ptyManager = (app as any)._ptyManager;
      const spy = vi.spyOn(ptyManager, 'getBufferSize').mockReturnValue(12345);
      const offsets = vi.spyOn(ptyManager, 'getBufferOffsets')
        .mockReturnValue({ startOffset: 4321, totalWritten: 999999 });

      const res = await request(app).get(`/api/terminals/${id}/scrollback`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ totalBytes: 12345, startOffset: 4321, totalWritten: 999999 });
      expect(spy).toHaveBeenCalledWith(id);
      expect(offsets).toHaveBeenCalledWith(id);
    });

    it('reports zeroed offsets for a terminal with no live PTY', async () => {
      const create = await request(app)
        .post(`/api/sessions/${sessionId}/terminals`)
        .send({ type: 'shell', workingDir: '/tmp' });
      const res = await request(app).get(`/api/terminals/${create.body.id}/scrollback`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ totalBytes: 0, startOffset: 0, totalWritten: 0 });
    });

    it('404s for an unknown terminal', async () => {
      const res = await request(app).get('/api/terminals/does-not-exist/scrollback');
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Terminal not found');
    });
  });

  it('POST /terminals/:id/input writes to the PTY (204) and validates data', async () => {
    terminalsDb.create(db, { id: 'cc-2', sessionId, type: 'claude-code', label: 't', skipPermissions: true });
    await request(app).post('/api/terminals/cc-2/input').send({ data: 'hello\r' }).expect(204);
    await request(app).post('/api/terminals/cc-2/input').send({}).expect(400);
  });

  it('POST /api/sessions/:id/terminals creates a shell terminal', async () => {
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', label: 'My Shell', workingDir: '/tmp' });
    expect(res.status).toBe(201);
    expect(res.body.type).toBe('shell');
    expect(res.body.label).toBe('My Shell');
    expect(res.body.sessionId).toBe(sessionId);

    const list = await request(app).get(`/api/sessions/${sessionId}/terminals`);
    expect(list.body).toHaveLength(1);
  });

  it('POST /api/sessions/:id/terminals ignores a skipPermissions field (SEC-06): it is accepted, not stored', async () => {
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', skipPermissions: true, workingDir: '/tmp' });
    expect(res.status).toBe(201);
    expect(res.body.skipPermissions).toBe(false);
  });

  it('POST /api/sessions/:id/terminals without a label stamps label_source=default', async () => {
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: '/tmp' });
    expect(res.status).toBe(201);

    const get = await request(app).get(`/api/terminals/${res.body.id}`);
    expect(get.body.labelSource).toBe('default');
  });

  it('POST /api/sessions/:id/terminals with a label stamps label_source=user', async () => {
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', label: 'Mine', workingDir: '/tmp' });
    expect(res.status).toBe(201);

    const get = await request(app).get(`/api/terminals/${res.body.id}`);
    expect(get.body.labelSource).toBe('user');
  });

  it('POST /api/sessions/:id/terminals for a non-PTY tab without a label stamps label_source=default', async () => {
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'notes' });
    expect(res.status).toBe(201);
    expect(res.body.label).toBe('notes');

    const get = await request(app).get(`/api/terminals/${res.body.id}`);
    expect(get.body.labelSource).toBe('default');
  });

  it('POST /api/sessions/:id/terminals for a non-PTY tab with a label stamps label_source=user', async () => {
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'notes', label: 'My Notes' });
    expect(res.status).toBe(201);

    const get = await request(app).get(`/api/terminals/${res.body.id}`);
    expect(get.body.labelSource).toBe('user');
  });

  it('POST /api/sessions/:id/terminals?queued without a label stamps label_source=default', async () => {
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'claude-code', queued: true, task: 'do it' });
    expect(res.status).toBe(201);

    const get = await request(app).get(`/api/terminals/${res.body.id}`);
    expect(get.body.labelSource).toBe('default');
  });

  it('POST /api/sessions/:id/terminals?queued with a label stamps label_source=user', async () => {
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'claude-code', queued: true, task: 'do it', label: 'Queued One' });
    expect(res.status).toBe(201);

    const get = await request(app).get(`/api/terminals/${res.body.id}`);
    expect(get.body.labelSource).toBe('user');
  });

  it('POST /api/sessions/:id/terminals rejects invalid type', async () => {
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'invalid' });
    expect(res.status).toBe(400);
  });

  it('POST /api/terminals/:terminalId/stop stops a terminal', async () => {
    const create = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: '/tmp' });
    const terminalId = create.body.id;

    const res = await request(app).post(`/api/terminals/${terminalId}/stop`);
    expect(res.status).toBe(204);
  });

  it('DELETE /api/terminals/:terminalId removes a terminal', async () => {
    const c1 = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: '/tmp' });
    const c2 = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: '/tmp' });

    const res = await request(app).delete(`/api/terminals/${c1.body.id}`);
    expect(res.status).toBe(204);

    const list = await request(app).get(`/api/sessions/${sessionId}/terminals`);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].id).toBe(c2.body.id);
  });

  it('POST /api/terminals/:terminalId/send-file-reference sends context for an alive terminal', async () => {
    const create = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: tmpDir });

    const res = await request(app)
      .post(`/api/terminals/${create.body.id}/send-file-reference`)
      .send({ path: 'context.txt', mode: 'agent-context' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      sentText: `Use this file as context: ${path.join(tmpDir, 'context.txt')}\r`,
    });
  });

  it('POST /api/terminals/:terminalId/send-file-reference resolves inbox paths from the session root', async () => {
    const terminalDir = path.join(tmpDir, 'subdir');
    fs.mkdirSync(terminalDir);
    const inboxDir = path.join(tmpDir, '.dispatch', 'inbox');
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.writeFileSync(path.join(inboxDir, 'foo.txt'), 'uploaded');

    const create = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: terminalDir });

    const res = await request(app)
      .post(`/api/terminals/${create.body.id}/send-file-reference`)
      .send({ path: '.dispatch/inbox/foo.txt', mode: 'agent-context' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      sentText: `Use this file as context: ${path.join(tmpDir, '.dispatch', 'inbox', 'foo.txt')}\r`,
    });
  });

  it('POST /api/terminals/:terminalId/send-file-reference shell-escapes paths and appends a trailing space', async () => {
    const filename = "weird file 'quote' $(touch nope);.txt";
    const absolutePath = path.join(tmpDir, filename);
    fs.writeFileSync(absolutePath, 'shell path');
    const create = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: tmpDir });

    const res = await request(app)
      .post(`/api/terminals/${create.body.id}/send-file-reference`)
      .send({ path: filename, mode: 'shell-path' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      sentText: `'${absolutePath.replace(/'/g, `'\\''`)}' `,
    });
    expect(res.body.sentText.endsWith(' ')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('send-file-reference refuses a path with a control character, in both modes', async () => {
    const filename = 'ctl\rname.txt';
    fs.writeFileSync(path.join(tmpDir, filename), 'x');
    const create = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: tmpDir });
    for (const mode of ['shell-path', 'agent-context']) {
      const res = await request(app)
        .post(`/api/terminals/${create.body.id}/send-file-reference`)
        .send({ path: filename, mode });
      expect(res.status).toBe(404);
    }
  });

  it('POST /api/terminals/:terminalId/send-file-reference returns 404 for missing terminals', async () => {
    const res = await request(app)
      .post('/api/terminals/missing-terminal/send-file-reference')
      .send({ path: 'context.txt', mode: 'agent-context' });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Terminal not found');
  });

  it('POST /api/terminals/:terminalId/send-file-reference returns 409 for stopped terminals', async () => {
    const create = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: tmpDir });
    await request(app).post(`/api/terminals/${create.body.id}/stop`);

    const res = await request(app)
      .post(`/api/terminals/${create.body.id}/send-file-reference`)
      .send({ path: 'context.txt', mode: 'agent-context' });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Terminal process is not running');
  });

  it('POST /api/terminals/:terminalId/send-file-reference returns 409 for non-PTY tabs', async () => {
    const create = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'notes', label: 'Notes' });

    const res = await request(app)
      .post(`/api/terminals/${create.body.id}/send-file-reference`)
      .send({ path: 'context.txt', mode: 'agent-context' });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Terminal process is not running');
  });

  it('POST /api/terminals/:terminalId/send-file-reference rejects path traversal', async () => {
    const create = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'shell', workingDir: tmpDir });

    const res = await request(app)
      .post(`/api/terminals/${create.body.id}/send-file-reference`)
      .send({ path: '../../etc/passwd', mode: 'agent-context' });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Path traversal not allowed');
  });

  it('POST terminals preserves config.origin "endless" in the stored config', async () => {
    const created = await request(app)
      .post(`/api/sessions/${sessionId}/terminals`)
      .send({ type: 'claude-code', label: 'chat thread', config: { transport: 'structured', role: 'agent', origin: 'endless' } })
      .expect(201);
    expect(created.body.config.origin).toBe('endless');
    const stored = terminalsDb.getById(db, created.body.id);
    expect(JSON.parse(stored!.config!).origin).toBe('endless');
  });

  describe('PATCH /api/terminals/:terminalId/auto-archive', () => {
    it('enables auto-archive without clobbering the rest of the config', async () => {
      const created = await request(app)
        .post(`/api/sessions/${sessionId}/terminals`)
        .send({ type: 'claude-code', label: 'quick q', config: { transport: 'structured', role: 'agent' } })
        .expect(201);

      const res = await request(app)
        .patch(`/api/terminals/${created.body.id}/auto-archive`)
        .send({ enabled: true, ms: 60_000 })
        .expect(200);

      expect(withoutTools(res.body.config)).toEqual({
        transport: 'structured',
        role: 'agent',
        spawnDepth: 0,
        accountId: 'cli', // saved when the thread started
        autoArchive: true,
        autoArchiveMs: 60_000,
      });
    });

    it('defaults to 12 hours when no duration is given', async () => {
      const created = await request(app)
        .post(`/api/sessions/${sessionId}/terminals`)
        .send({ type: 'shell', label: 'sh' })
        .expect(201);

      const res = await request(app)
        .patch(`/api/terminals/${created.body.id}/auto-archive`)
        .send({ enabled: true })
        .expect(200);

      expect(res.body.config.autoArchiveMs).toBe(43_200_000);
    });

    it('disabling strips both policy keys and keeps the rest', async () => {
      const created = await request(app)
        .post(`/api/sessions/${sessionId}/terminals`)
        .send({ type: 'claude-code', config: { transport: 'structured', autoArchive: true, autoArchiveMs: 60_000 } })
        .expect(201);

      const res = await request(app)
        .patch(`/api/terminals/${created.body.id}/auto-archive`)
        .send({ enabled: false })
        .expect(200);

      expect(withoutTools(res.body.config)).toEqual({ transport: 'structured', spawnDepth: 0, accountId: 'cli' });
    });

    it('404s for an unknown terminal', async () => {
      await request(app)
        .patch('/api/terminals/nope/auto-archive')
        .send({ enabled: true })
        .expect(404);
    });
  });

  /** Multi-account (2026-11-06): move a thread to another signed-in account. */
  describe('PATCH /api/terminals/:terminalId/account', () => {
    const directory = { has: (_type: string, id: string) => ['cli', 'work'].includes(id), removed: () => false, defaultId: () => 'cli', holders: () => ({ holding: [], unread: [], listUncertain: false }) };

    it('pins config.accountId without clobbering the rest of the config', async () => {
      (app as any)._sessionService.setAccountDirectory(directory);
      const created = await request(app)
        .post(`/api/sessions/${sessionId}/terminals`)
        .send({ type: 'claude-code', label: 'q', config: { transport: 'structured', model: 'opus' } })
        .expect(201);
      const res = await request(app).patch(`/api/terminals/${created.body.id}/account`).send({ accountId: 'work' }).expect(200);
      expect(withoutTools(res.body.config)).toEqual({ transport: 'structured', model: 'opus', spawnDepth: 0, accountId: 'work' });
    });

    it('refuses an unknown account, a thread with no account, and a Codex Pretty thread off cli', async () => {
      (app as any)._sessionService.setAccountDirectory(directory);
      const cc = await request(app).post(`/api/sessions/${sessionId}/terminals`).send({ type: 'claude-code' }).expect(201);
      await request(app).patch(`/api/terminals/${cc.body.id}/account`).send({ accountId: 'nope' }).expect(404);
      await request(app).patch(`/api/terminals/${cc.body.id}/account`).send({}).expect(400);
      const sh = await request(app).post(`/api/sessions/${sessionId}/terminals`).send({ type: 'shell' }).expect(201);
      await request(app).patch(`/api/terminals/${sh.body.id}/account`).send({ accountId: 'work' }).expect(409);
      const cx = await request(app).post(`/api/sessions/${sessionId}/terminals`).send({ type: 'codex', config: { transport: 'structured' } }).expect(201);
      await request(app).patch(`/api/terminals/${cx.body.id}/account`).send({ accountId: 'work' }).expect(409);
      await request(app).patch('/api/terminals/nope/account').send({ accountId: 'work' }).expect(404);
    });

    it('a Codex thread that changes account drops its resume handle (the session lives in the old login)', async () => {
      (app as any)._sessionService.setAccountDirectory(directory);
      terminalsDb.create(db, { id: 'cx-acc', sessionId, type: 'codex', label: 'c', skipPermissions: true, externalId: 'old-session', config: { accountId: 'cli' } });
      const res = await request(app).patch('/api/terminals/cx-acc/account').send({ accountId: 'work' }).expect(200);
      expect(res.body.externalId).toBeNull();
      expect(res.body.config.accountId).toBe('work');
      // Claude Code keeps its session: the CLI stores it by folder, not by login.
      terminalsDb.create(db, { id: 'cc-acc', sessionId, type: 'claude-code', label: 'c', skipPermissions: true, externalId: 'keep-me' });
      const r2 = await request(app).patch('/api/terminals/cc-acc/account').send({ accountId: 'work' }).expect(200);
      expect(r2.body.externalId).toBe('keep-me');
    });
  });
});
