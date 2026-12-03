import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as terminalsDb from '../../src/db/terminals.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { createApp } from '../../src/server.js';
import { configureRefusalLog } from '../../src/auth/route-policy.js';
import { makeMarket } from '../plugins/market-fixture.js';
import { KeysManager } from './keys-manager.js';
import { setPrivsepForTest } from '../../src/privsep/config.js';

/** The marketplace and install routes (plugins slice 6, Task 3): owner-only. */
describe('marketplace routes', () => {
  let app: any; let db: Database.Database; let tmp: string; let m: ReturnType<typeof makeMarket>;
  const O = { Origin: 'http://127.0.0.1:3456' };
  const post = (route: string, body: unknown = {}) => request(app).post(route).set(O).set('Content-Type', 'application/json').send(JSON.stringify(body));
  const asPlugin = (id: string) => ({ Authorization: `Bearer ${fs.readFileSync(path.join(tmp, 'keys', `plugin-${id}`), 'utf8').trim()}` });
  const asThread = () => ({ Authorization: `Bearer ${app.locals.keys.mint({ kind: 'thread', terminalId: 'tA' }).key}` });

  beforeEach(() => {
    configureRefusalLog({ log: () => {} });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mkt-routes-'));
    m = makeMarket();
    db = new Database(':memory:'); initSchema(db);
    fs.mkdirSync(path.join(tmp, 'plugins', 'local-one'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'plugins', 'local-one', 'plugin.json'), JSON.stringify({ id: 'local-one', name: 'Local', version: '1.0.0' }));
    fs.mkdirSync(path.join(tmp, 'plugins', 'reader'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'plugins', 'reader', 'plugin.json'), JSON.stringify({ id: 'reader', name: 'Reader', version: '1.0.0', permissions: ['read:projects'] }));
    const mgr = new KeysManager();
    app = createApp({ db, skipPty: true, pluginsDir: path.join(tmp, 'plugins'), secretsDir: tmp, managers: new Map([['claude-code', mgr.asManager()]]) });
    sessionsDb.create(db, { id: 'A', provider: 'claude-code', name: 'Alpha', workingDir: tmp });
    terminalsDb.create(db, { id: 'tA', sessionId: 'A', type: 'claude-code', label: 'Worker A', config: { transport: 'structured', role: 'agent' } });
  });
  afterEach(() => { m.rm(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('add, list, pull, trust and remove a marketplace; a bad URL is 400; a repository that is not there keeps git\'s line on the row', async () => {
    const added = await post('/api/plugins/marketplaces', { url: m.url });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ url: m.url, name: 'Test market', trusted: false, error: null });
    const slug = added.body.slug as string;
    expect((await request(app).get('/api/plugins/marketplaces')).body.marketplaces.map((x: any) => x.slug)).toEqual([slug]);
    expect((await post(`/api/plugins/marketplaces/${slug}/pull`)).body.error).toBeNull();
    expect((await post(`/api/plugins/marketplaces/${slug}/trusted`, { on: true })).body.trusted).toBe(true);
    const bad = await post('/api/plugins/marketplaces', { url: '--upload-pack=x' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/not a marketplace url/);
    const gone = await post('/api/plugins/marketplaces', { url: path.join(tmp, 'nowhere.git') });
    expect(gone.status).toBe(201);
    expect(gone.body.error).toMatch(/does not exist|not found|No such/i);
    expect((await request(app).delete(`/api/plugins/marketplaces/${slug}`).set(O)).status).toBe(204);
    expect((await request(app).delete(`/api/plugins/marketplaces/${slug}`).set(O)).status).toBe(404);
  });

  it('catalog, install, versions, updates, update, rollback, pin and auto-update through the routes', async () => {
    const slug = (await post('/api/plugins/marketplaces', { url: m.url })).body.slug as string;
    const cat = await request(app).get('/api/plugins/catalog');
    expect(cat.body.entries.map((e: any) => [e.kind, e.id, e.installed ?? null])).toEqual([['plugin', 'hello', null], ['skill', 'tidy', null]]);
    const inst = await post('/api/plugins/install', { marketplace: slug, id: 'hello' });
    expect(inst.status).toBe(201);
    expect(inst.body).toMatchObject({ id: 'hello', version: '1.0.0', enabled: true, install: { marketplace: m.url, version: '1.0.0' } });
    expect((await request(app).get('/api/plugins/catalog')).body.entries[0].installed).toEqual({ version: '1.0.0' });
    expect((await post('/api/plugins/install', { marketplace: slug, id: 'hello' })).status).toBe(409);
    expect((await post('/api/plugins/install', { marketplace: slug, id: 'local-one' })).status).toBe(409);
    expect((await post('/api/plugins/install', { marketplace: slug, id: 'nope' })).status).toBe(404);
    m.plugin('hello', '1.1.0'); m.commit('bump');
    expect((await request(app).get('/api/plugins/updates')).body.updates).toEqual([]);
    const checked = await post('/api/plugins/updates/check');
    expect(checked.body.updates).toEqual([expect.objectContaining({ id: 'hello', from: '1.0.0', to: '1.1.0' })]);
    expect((await request(app).get('/api/plugins')).body.plugins.find((p: any) => p.id === 'hello')).toMatchObject({ update: { to: '1.1.0' }, autoUpdate: false });
    expect((await request(app).get('/api/plugins/hello/versions')).body.versions.map((v: any) => v.version)).toEqual(['1.1.0', '1.0.0']);
    expect((await post('/api/plugins/hello/pin', { version: '1.0.0' })).body.pinned).toBe('1.0.0');
    expect((await request(app).get('/api/plugins/updates')).body.updates).toEqual([]);
    expect((await post('/api/plugins/hello/pin', { version: null })).body.pinned).toBeUndefined();
    const up = await post('/api/plugins/hello/update');
    expect(up.status).toBe(200);
    expect(up.body.version).toBe('1.1.0');
    const back = await post('/api/plugins/hello/rollback');
    expect(back.body.version).toBe('1.0.0');
    expect((await post('/api/plugins/hello/auto-update', { on: true })).body.autoUpdate).toBe(true);
    expect((await post('/api/plugins/local-one/update')).status).toBe(400);
    expect((await post('/api/plugins/local-one/rollback')).status).toBe(400);
  });

  it('a marketplace removed while a plugin installed from it stays: the row says marketplace gone and the plugin still serves', async () => {
    const slug = (await post('/api/plugins/marketplaces', { url: m.url })).body.slug as string;
    await post('/api/plugins/install', { marketplace: slug, id: 'hello' });
    await request(app).delete(`/api/plugins/marketplaces/${slug}`).set(O);
    const row = (await request(app).get('/api/plugins')).body.plugins.find((p: any) => p.id === 'hello');
    expect(row).toMatchObject({ enabled: true, marketplaceGone: true });
    expect((await request(app).get('/plugins/hello/web.js')).status).toBe(200);
    expect((await post('/api/plugins/hello/update')).status).toBe(409);
  });

  it('every marketplace and install route is owner-only', async () => {
    const slug = (await post('/api/plugins/marketplaces', { url: m.url })).body.slug as string;
    await post('/api/plugins/install', { marketplace: slug, id: 'hello' });
    for (const who of [asThread(), asPlugin('hello')]) {
      expect((await request(app).get('/api/plugins/marketplaces').set(who)).status).toBe(403);
      expect((await request(app).get('/api/plugins/catalog').set(who)).status).toBe(403);
      expect((await request(app).get('/api/plugins/updates').set(who)).status).toBe(403);
      expect((await request(app).post('/api/plugins/install').set(who).send({ marketplace: slug, id: 'hello' })).status).toBe(403);
      expect((await request(app).post('/api/plugins/hello/update').set(who)).status).toBe(403);
      expect((await request(app).post(`/api/plugins/marketplaces/${slug}/pull`).set(who)).status).toBe(403);
    }
  });

  it('skills: install from a marketplace, list per project, enable and disable, remove; the list is open to a thread key, the rest is the owner\'s', async () => {
    const slug = (await post('/api/plugins/marketplaces', { url: m.url })).body.slug as string;
    const inst = await post('/api/skills/install', { marketplace: slug, id: 'tidy' });
    expect(inst.status).toBe(201);
    expect(inst.body).toMatchObject({ id: 'tidy', name: 'The tidy skill', enabled: true });
    expect((await request(app).get('/api/plugins/catalog')).body.entries.find((e: any) => e.kind === 'skill').installed).toEqual({ version: '0.1.0' });
    expect((await request(app).get('/api/skills?project=A')).body.skills.map((s: any) => [s.id, s.enabledHere])).toEqual([['tidy', true]]);
    expect((await post('/api/skills/tidy/disable', { project: 'A' })).body.enabledHere).toBe(false);
    expect((await request(app).get('/api/skills?project=B')).body.skills[0].enabledHere).toBe(true);
    expect((await post('/api/skills/tidy/disable')).body.enabled).toBe(false);
    expect((await post('/api/skills/tidy/enable')).body.enabled).toBe(true);
    expect((await request(app).get('/api/skills').set(asThread())).status).toBe(200);
    expect((await post('/api/skills/install', { marketplace: slug, id: 'tidy' })).status).toBe(409);
    expect((await request(app).post('/api/skills/tidy/disable').set(asThread())).status).toBe(403);
    expect((await request(app).delete('/api/skills/tidy').set(O)).status).toBe(204);
    expect((await request(app).delete('/api/skills/tidy').set(O)).status).toBe(404);
  });

  it('a thread key sees only the skills its project gets, without folders or marketplace URLs', async () => {
    const slug = (await post('/api/plugins/marketplaces', { url: m.url })).body.slug as string;
    await post('/api/skills/install', { marketplace: slug, id: 'tidy' });
    fs.mkdirSync(path.join(tmp, 'skills', 'off'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'skills', 'off', 'skill.json'), JSON.stringify({ id: 'off', name: 'Off', version: '1' }));
    fs.writeFileSync(path.join(tmp, 'skills', 'off', 'SKILL.md'), 'off');
    await post('/api/skills/off/disable', { project: 'A' });
    const r = await request(app).get('/api/skills').set(asThread());
    expect(r.body.skills.map((s: any) => s.id)).toEqual(['tidy']);
    expect(r.body.skills[0].folder).toBeUndefined();
    expect(r.body.skills[0].install).toBeUndefined();
    expect((await request(app).get('/api/skills?project=A')).body.skills.map((s: any) => [s.id, s.enabledHere])).toEqual([['off', false], ['tidy', true]]);
  });

  it('GET /api/skills/:id (skill_read): a thread key reads the full SKILL.md of a skill its project gets, and a 404 for a disabled, other-project or unknown one', async () => {
    const mk = (id: string, text: string, extra: Record<string, unknown> = {}) => {
      fs.mkdirSync(path.join(tmp, 'skills', id), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'skills', id, 'skill.json'), JSON.stringify({ id, name: `Skill ${id}`, version: '1', description: `${id} helps`, ...extra }));
      fs.writeFileSync(path.join(tmp, 'skills', id, 'SKILL.md'), text);
    };
    mk('review', '# Review\n\nRead the diff twice.\n');
    mk('off-here', 'off here');
    mk('off-all', 'off all');
    mk('b-only', 'b only', { projects: ['B'] });
    mk('grok-only', 'grok only', { harnesses: ['grok'] });
    await post('/api/skills/off-here/disable', { project: 'A' });
    await post('/api/skills/off-all/disable');
    const r = await request(app).get('/api/skills/review').set(asThread());
    expect(r.status).toBe(200);
    expect(r.body.skill).toMatchObject({ id: 'review', name: 'Skill review', text: '# Review\n\nRead the diff twice.\n', truncated: false });
    expect(r.body.skill.path).toBe(path.join(fs.realpathSync(path.join(tmp, 'skills', 'review')), 'SKILL.md'));
    for (const id of ['off-here', 'off-all', 'b-only', 'grok-only', 'nope']) {
      const x = await request(app).get(`/api/skills/${id}`).set(asThread());
      expect([id, x.status]).toEqual([id, 404]);
      expect(x.body.skill).toBeUndefined();
    }
    // The owner names the project; another project's skill is readable there.
    expect((await request(app).get('/api/skills/b-only?project=B')).body.skill.text).toBe('b only');
    expect((await request(app).get('/api/skills/off-here?project=A')).status).toBe(404);
    expect((await request(app).get('/api/skills/off-here?project=B')).status).toBe(200);
  });

  const skill = (id: string, text: string, extra: Record<string, unknown> = {}) => {
    fs.mkdirSync(path.join(tmp, 'skills', id), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'skills', id, 'skill.json'), JSON.stringify({ id, name: `Skill ${id}`, version: '1', description: `${id} helps`, ...extra }));
    fs.writeFileSync(path.join(tmp, 'skills', id, 'SKILL.md'), text);
  };

  it('GET /api/skills with a plugin key (read:projects): only enabled skills, no folder, path, install or projects; ?project= filters to that project', async () => {
    const slug = (await post('/api/plugins/marketplaces', { url: m.url })).body.slug as string;
    await post('/api/skills/install', { marketplace: slug, id: 'tidy' });
    skill('b-only', 'b only', { projects: ['B'] });
    skill('off-all', 'off all');
    skill('off-here', 'off here');
    await post('/api/skills/off-all/disable');
    await post('/api/skills/off-here/disable', { project: 'A' });
    const all = await request(app).get('/api/skills').set(asPlugin('reader'));
    expect(all.status).toBe(200);
    expect(all.body.skills.map((s: any) => s.id)).toEqual(['b-only', 'off-here', 'tidy']);
    for (const s of all.body.skills) {
      expect(Object.keys(s).sort()).toEqual(['description', 'enabled', 'enabledHere', 'harnesses', 'id', 'name', 'text', 'version']);
    }
    expect(JSON.stringify(all.body)).not.toContain(tmp);
    expect(JSON.stringify(all.body)).not.toContain(m.url);
    const a = await request(app).get('/api/skills?project=A').set(asPlugin('reader'));
    expect(a.body.skills.map((s: any) => s.id)).toEqual(['tidy']);
    const b = await request(app).get('/api/skills?project=B').set(asPlugin('reader'));
    expect(b.body.skills.map((s: any) => s.id)).toEqual(['b-only', 'off-here', 'tidy']);
    // Without read:projects the list is refused.
    expect((await request(app).get('/api/skills').set(asPlugin('local-one'))).status).toBe(403);
  });

  it('GET /api/skills/:id with a plugin key: the text without the folder or path, only an enabled skill, ?project= filters', async () => {
    skill('review', '# Review\n');
    skill('b-only', 'b only', { projects: ['B'] });
    skill('off-all', 'off all');
    await post('/api/skills/off-all/disable');
    const r = await request(app).get('/api/skills/review').set(asPlugin('reader'));
    expect(r.status).toBe(200);
    expect(r.body.skill).toEqual({ id: 'review', name: 'Skill review', text: '# Review\n', truncated: false });
    expect((await request(app).get('/api/skills/off-all').set(asPlugin('reader'))).status).toBe(404);
    expect((await request(app).get('/api/skills/b-only?project=A').set(asPlugin('reader'))).status).toBe(404);
    const b = await request(app).get('/api/skills/b-only?project=B').set(asPlugin('reader'));
    expect(b.body.skill).toEqual({ id: 'b-only', name: 'Skill b-only', text: 'b only', truncated: false });
    expect((await request(app).get('/api/skills/review').set(asPlugin('local-one'))).status).toBe(403);
  });

  it('GET /api/skills/:id under privilege separation: a thread key gets the text without the folder or path; the owner still gets them', async () => {
    fs.mkdirSync(path.join(tmp, 'skills', 'review'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'skills', 'review', 'skill.json'), JSON.stringify({ id: 'review', name: 'Review', version: '1', description: 'Review a diff.' }));
    fs.writeFileSync(path.join(tmp, 'skills', 'review', 'SKILL.md'), '# Review\n');
    const key = asThread();
    // Without privilege separation a thread key gets the path (it can open the file).
    expect((await request(app).get('/api/skills/review').set(key)).body.skill.path).toBe(path.join(fs.realpathSync(path.join(tmp, 'skills', 'review')), 'SKILL.md'));
    setPrivsepForTest({ agentUid: 1001, agentGid: 1001, stateDir: path.join(tmp, 'state'), agentRunDir: path.join(tmp, 'run'), agentDataDir: path.join(tmp, 'home', '.dispatch'), agentHome: path.join(tmp, 'home') });
    try {
      const r = await request(app).get('/api/skills/review').set(key);
      expect(r.status).toBe(200);
      expect(r.body.skill).toEqual({ id: 'review', name: 'Review', text: '# Review\n', truncated: false });
      const owner = await request(app).get('/api/skills/review?project=A');
      expect(owner.body.skill.path).toBe(path.join(fs.realpathSync(path.join(tmp, 'skills', 'review')), 'SKILL.md'));
    } finally { setPrivsepForTest(undefined); }
  });

  it('the catalog marks a plugin installed only from its own marketplace', async () => {
    const slug = (await post('/api/plugins/marketplaces', { url: m.url })).body.slug as string;
    await post('/api/plugins/install', { marketplace: slug, id: 'hello' });
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'other-market-'));
    fs.cpSync(m.bare, path.join(other, 'm.git'), { recursive: true });
    const slug2 = (await post('/api/plugins/marketplaces', { url: path.join(other, 'm.git') })).body.slug as string;
    const entries = (await request(app).get('/api/plugins/catalog')).body.entries.filter((e: any) => e.kind === 'plugin');
    expect(entries.find((e: any) => e.marketplace === slug).installed).toEqual({ version: '1.0.0' });
    expect(entries.find((e: any) => e.marketplace === slug2).installed).toBeUndefined();
    fs.rmSync(other, { recursive: true, force: true });
  });
});
