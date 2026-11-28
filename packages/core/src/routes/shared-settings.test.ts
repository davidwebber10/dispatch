import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { createDictationSettingsRouter, createCoordinatorSettingsRouter, createToolCallSettingsRouter } from './shared-settings.js';
import { fillerCleanupEnabled, MAX_TOOL_CALL_THREADS } from '../settings/shared-settings.js';
import { policyHandlerOf, policyKindOf } from '../auth/route-policy.js';
import * as appState from '../db/app-state.js';

function app() {
  const db = new Database(':memory:');
  initSchema(db);
  const a = express();
  a.use(express.json());
  a.use('/api/settings/dictation', createDictationSettingsRouter(db));
  a.use('/api/settings/coordinator', createCoordinatorSettingsRouter(db));
  a.use('/api/settings/tool-calls', createToolCallSettingsRouter(db));
  return { a, db };
}

describe('GET/PUT /api/settings/dictation', () => {
  it('reports saved: false before anything is stored', async () => {
    const res = await request(app().a).get('/api/settings/dictation');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ saved: false });
  });

  it('stores provider, model and secret name under stt_settings, and reads them back', async () => {
    const { a, db } = app();
    const put = await request(a).put('/api/settings/dictation').send({ provider: 'elevenlabs', model: 'scribe_v2', secretName: 'ELEVEN_KEY' });
    expect(put.body).toEqual({ provider: 'elevenlabs', model: 'scribe_v2', secretName: 'ELEVEN_KEY', saved: true });
    expect(JSON.parse(appState.get(db, 'stt_settings')!)).toEqual({ provider: 'elevenlabs', model: 'scribe_v2', secretName: 'ELEVEN_KEY' });
    const get = await request(a).get('/api/settings/dictation');
    expect(get.body).toEqual({ provider: 'elevenlabs', model: 'scribe_v2', secretName: 'ELEVEN_KEY', saved: true });
  });

  it('merges field-wise: an absent field is kept, null clears one, junk is dropped', async () => {
    const { a } = app();
    await request(a).put('/api/settings/dictation').send({ provider: 'groq', model: 'whisper-large-v3', secretName: 'GROQ_API_KEY' });
    await request(a).put('/api/settings/dictation').send({ model: 'whisper-large-v3-turbo' });
    let res = await request(a).get('/api/settings/dictation');
    expect(res.body).toMatchObject({ provider: 'groq', model: 'whisper-large-v3-turbo', secretName: 'GROQ_API_KEY' });
    await request(a).put('/api/settings/dictation').send({ secretName: null, provider: 'has spaces', bogus: 1 });
    res = await request(a).get('/api/settings/dictation');
    expect(res.body).toEqual({ provider: 'groq', model: 'whisper-large-v3-turbo', saved: true });
  });

  it('accepts an empty secret name (none chosen) but refuses a malformed one', async () => {
    const { a } = app();
    expect((await request(a).put('/api/settings/dictation').send({ secretName: '' })).body.secretName).toBe('');
    expect((await request(a).put('/api/settings/dictation').send({ secretName: 'rm -rf' })).body.secretName).toBe('');
  });
});

describe('dictation filler cleanup switch', () => {
  it('is on when nothing is stored, and when the blob has no cleanFillers value', async () => {
    const { a, db } = app();
    expect(fillerCleanupEnabled(db)).toBe(true);
    await request(a).put('/api/settings/dictation').send({ provider: 'groq' });
    expect(fillerCleanupEnabled(db)).toBe(true);
    expect((await request(a).get('/api/settings/dictation')).body).toEqual({ provider: 'groq', saved: true });
  });

  it('stores false with the other dictation settings, and reads it back', async () => {
    const { a, db } = app();
    await request(a).put('/api/settings/dictation').send({ provider: 'assemblyai', model: 'universal-3-pro', cleanFillers: false });
    expect(JSON.parse(appState.get(db, 'stt_settings')!)).toEqual({ provider: 'assemblyai', model: 'universal-3-pro', cleanFillers: false });
    expect(fillerCleanupEnabled(db)).toBe(false);
    expect((await request(a).get('/api/settings/dictation')).body).toMatchObject({ cleanFillers: false, saved: true });
  });

  it('turns back on with true, and a later PUT of other fields keeps the switch', async () => {
    const { a, db } = app();
    await request(a).put('/api/settings/dictation').send({ cleanFillers: false });
    await request(a).put('/api/settings/dictation').send({ model: 'universal-2' });
    expect(fillerCleanupEnabled(db)).toBe(false);
    await request(a).put('/api/settings/dictation').send({ cleanFillers: true });
    expect(fillerCleanupEnabled(db)).toBe(true);
  });

  it('null clears it (back to on), and a value that is not a boolean is ignored', async () => {
    const { a, db } = app();
    await request(a).put('/api/settings/dictation').send({ cleanFillers: false });
    await request(a).put('/api/settings/dictation').send({ cleanFillers: 'no' });
    expect(fillerCleanupEnabled(db)).toBe(false);
    await request(a).put('/api/settings/dictation').send({ cleanFillers: null });
    expect(fillerCleanupEnabled(db)).toBe(true);
    expect(JSON.parse(appState.get(db, 'stt_settings')!)).toEqual({});
  });

  it('an old blob with no cleanFillers key still means on', () => {
    const { db } = app();
    appState.set(db, 'stt_settings', JSON.stringify({ provider: 'assemblyai', model: 'universal-3-pro', secretName: 'ASSEMBLYAI_API_KEY' }));
    expect(fillerCleanupEnabled(db)).toBe(true);
  });
});

describe('GET/PUT /api/settings/coordinator', () => {
  it('reports saved: false before anything is stored, then the stored name', async () => {
    const { a, db } = app();
    expect((await request(a).get('/api/settings/coordinator')).body).toEqual({ saved: false });
    const put = await request(a).put('/api/settings/coordinator').send({ name: 'Mission Control ' });
    // Kept as typed: the field saves on every keystroke, so a trailing space mid-word must survive.
    expect(put.body).toEqual({ name: 'Mission Control ', saved: true });
    expect(JSON.parse(appState.get(db, 'coordinator_settings')!)).toEqual({ name: 'Mission Control ' });
  });

  it('caps the length and strips control characters', async () => {
    const { a } = app();
    const res = await request(a).put('/api/settings/coordinator').send({ name: `a\u0007b${'x'.repeat(100)}` });
    expect(res.body.name).toBe(`ab${'x'.repeat(58)}`);
  });
});

describe('GET/PUT /api/settings/tool-calls', () => {
  it('starts empty (Hidden by default), stores the default and one thread choice, and clears them with null', async () => {
    const { a, db } = app();
    expect((await request(a).get('/api/settings/tool-calls')).body).toEqual({ saved: false });
    await request(a).put('/api/settings/tool-calls').send({ default: 'shown' });
    const put = await request(a).put('/api/settings/tool-calls').send({ thread: { id: 't-1', mode: 'hidden' } });
    expect(put.body).toEqual({ default: 'shown', threads: { 't-1': 'hidden' }, saved: true });
    expect(JSON.parse(appState.get(db, 'tool_call_settings')!)).toEqual({ default: 'shown', threads: { 't-1': 'hidden' } });
    await request(a).put('/api/settings/tool-calls').send({ thread: { id: 't-1', mode: null } });
    const cleared = await request(a).put('/api/settings/tool-calls').send({ default: null });
    expect(cleared.body).toEqual({ saved: true });
  });

  it('ignores a bad mode or thread id, and keeps the newest choices when the map is full', async () => {
    const { a, db } = app();
    await request(a).put('/api/settings/tool-calls').send({ default: 'open', thread: { id: 'bad id!', mode: 'shown' } });
    expect((await request(a).get('/api/settings/tool-calls')).body).toEqual({ saved: true });
    const threads = Object.fromEntries(Array.from({ length: MAX_TOOL_CALL_THREADS }, (_, i) => [`t${i}`, 'shown']));
    appState.set(db, 'tool_call_settings', JSON.stringify({ threads }));
    const res = await request(a).put('/api/settings/tool-calls').send({ thread: { id: 'chat', mode: 'shown' } });
    const keys = Object.keys(res.body.threads);
    expect(keys).toHaveLength(MAX_TOOL_CALL_THREADS);
    expect(keys[keys.length - 1]).toBe('chat');
    expect(keys).not.toContain('t0');
  });
});

describe('policy', () => {
  it('the routers are owner only (no key may read or write them)', () => {
    for (const r of [createDictationSettingsRouter, createCoordinatorSettingsRouter, createToolCallSettingsRouter]) {
      const router = r(new Database(':memory:')) as unknown as { stack: { route?: { stack: { handle: unknown }[] } }[] };
      const routes = router.stack.filter((l) => l.route);
      expect(routes.length).toBe(2);
      for (const l of routes) expect(policyKindOf(policyHandlerOf(l.route!))).toBe('owner');
    }
  });
});
