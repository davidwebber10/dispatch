import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as pluginData from '../db/plugin-data.js';
import { createVoiceHub, firstCloudId, INBOX_PLUGIN } from './hub.js';
import { joinCatalog } from './catalog.js';
import { checkSend } from './tools.js';

function setup() {
  const db = new Database(':memory:');
  initSchema(db);
  const calls: any[] = [];
  const runner: any = {
    servers: [{ name: 'google', tools: [{ name: 'gmail_search', annotations: {} }, { name: 'gmail_create_draft', annotations: {} }] }],
    call: vi.fn(async (name: string, args: any) => {
      calls.push({ name, args });
      if (name === 'mcp__Atlassian__getAccessibleAtlassianResources') return { ok: true, text: JSON.stringify([{ id: 'site-1', name: 'polywood' }]) };
      return { ok: true, text: 'result' };
    }),
    stop: vi.fn(),
  };
  const events: any[] = [];
  let catalog: any = null;
  const hub = createVoiceHub({ db, runner, catalog: () => catalog, files: { roots: [], secretRoots: { home: '/x', dataDir: '/x/.dispatch' } }, sessionId: 'vs1', project: null, broadcast: (e) => events.push(e), now: () => 1_800_000_000_000 });
  return { db, hub, calls, events, setCatalog: (c: any) => { catalog = c; } };
}

describe('the voice tool hub', () => {
  it('runs a read tool, and refuses a write before the runner sees it', async () => {
    const { hub, calls } = setup();
    expect(await hub.mcp('mcp__google__gmail_search', { query: 'x' })).toEqual({ ok: true, text: 'result' });
    const w = await hub.mcp('mcp__google__gmail_create_draft', { to: 'a' });
    expect(w).toMatchObject({ ok: false, refused: expect.stringMatching(/needs Chat/) });
    expect(calls.map((c) => c.name)).toEqual(['mcp__google__gmail_search']);
  });

  it('uses the catalog hints when it has them', async () => {
    const { hub, calls, setCatalog } = setup();
    setCatalog(joinCatalog([{ name: 'mcp__Mossad__commitments', description: 'd', input_schema: {} }], [{ name: 'Mossad', tools: [{ name: 'commitments', annotations: { readOnly: true } }] }]));
    expect((await hub.mcp('mcp__Mossad__commitments', {})).ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('adds the Atlassian site id once', async () => {
    const { hub, calls } = setup();
    await hub.mcp('mcp__Atlassian__getJiraIssue', { issueIdOrKey: 'PW-1' });
    await hub.mcp('mcp__Atlassian__getJiraIssue', { issueIdOrKey: 'PW-2' });
    expect(calls.filter((c) => c.name.endsWith('getAccessibleAtlassianResources'))).toHaveLength(1);
    expect(calls.filter((c) => c.name.endsWith('getJiraIssue')).map((c) => c.args.cloudId)).toEqual(['site-1', 'site-1']);
    expect(firstCloudId('site 0b4e6a1c-1111-2222-3333-444455556666 ok')).toBe('0b4e6a1c-1111-2222-3333-444455556666');
  });

  it('says that the catalog is not ready, then finds tools', () => {
    const { hub, setCatalog } = setup();
    expect(hub.find('email')).toBeNull();
    setCatalog(joinCatalog([{ name: 'mcp__google__gmail_search', description: 'Search emails', input_schema: { type: 'object', properties: { query: { type: 'string' } } } }], []));
    expect(hub.find('email')![0]).toMatchObject({ name: 'mcp__google__gmail_search' });
  });

  it('a send is one Inbox item with the voice source, and two events', () => {
    const { db, hub, events } = setup();
    const r = hub.send({ kind: 'card', title: 'Jeff email', body: 'Up 6%', url: 'https://mail.example.com/1', fields: [{ label: 'From', value: 'Jeff' }] });
    expect(r.ok).toBe(true);
    const id = (r as { id: string }).id;
    const doc = pluginData.getDoc(db, INBOX_PLUGIN, `preview:${id}`)!.value as any;
    expect(doc).toMatchObject({ id, source: 'voice', voiceSessionId: 'vs1', kind: 'card', title: 'Jeff email', text: 'Up 6%', url: 'https://mail.example.com/1', seenAt: null, files: [] });
    expect(events.map((e) => e.type)).toEqual(['plugin:data', 'voice:send']);
    expect(events[1]).toMatchObject({ sessionId: 'vs1', item: { id, kind: 'card', title: 'Jeff email' } });
  });

  it('checks a send: an http address only, the fields each kind needs', () => {
    expect(checkSend({ kind: 'url', title: 'x', url: 'javascript:alert(1)' })).toMatch(/http/);
    expect(checkSend({ kind: 'image', title: 'x' })).toMatch(/needs its http address/);
    expect(checkSend({ kind: 'markdown', title: 'x' })).toMatch(/body/);
    expect(checkSend({ kind: 'video', title: 'x' })).toMatch(/kind/);
    expect(checkSend({ kind: 'url', title: ' T ', url: 'https://a.example.com/x' })).toEqual({ kind: 'url', title: 'T', url: 'https://a.example.com/x' });
  });
});
