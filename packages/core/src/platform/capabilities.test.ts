import { describe, expect, test } from 'vitest';
import { BOX_CAPABILITIES } from './capabilities.js';
import { normalizeBasePath } from '../daemon/base-path.js';
import { createOsToolsRouter } from '../os/tools-proxy.js';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { EndlessStore } from '../endless/store.js';
import { BUSINESS_ROUTES } from '../profile/business-routes.js';
import { TOOLS } from '../overseer/agency-mcp.js';

describe('the advertised capabilities are true of this tree', () => {
  test('the list', () => {
    expect([...BOX_CAPABILITIES]).toEqual(['base-path', 'os-tools-proxy', 'profile', 'headless-v1', 'idle-info', 'gate-v2', 'inbox-v1', 'live-tools-v1', 'subagents-v1', 'codex-signout-v1', 'host-identity-v1', 'apns-v1', 'notify-v1', 'chat-client-id', 'chat-after-page', 'access-prove-v1', 'apns-from-v1', 'ask-picker-v1', 'ask-effort-v1']);
    // company-claude-v1 is a fact of the moment (os/login-policy.ts, login-policy.test.ts), like privsep-v1.
  });
  test('inbox-v1: the Inbox routes exist, each has a row in the business table, and the secret value is refused there', async () => {
    const { createInboxRouter } = await import('../routes/inbox.js');
    const { BUSINESS_ROUTES } = await import('../profile/business-routes.js');
    expect(typeof createInboxRouter).toBe('function');
    for (const id of [
      'GET /api/inbox', 'GET /api/inbox/unread', 'POST /api/inbox/read', 'GET /api/inbox/drops/:dropId',
      'POST /api/inbox/drops/:dropId/read', 'DELETE /api/inbox/drops/:dropId', 'GET /api/inbox/drops/:dropId/files/:fileId',
    ]) {
      expect(BUSINESS_ROUTES[id]?.business, id).toBe('allow');
      // No key kind is named: a thread's or a plugin's key is refused on these rows.
      expect(BUSINESS_ROUTES[id]?.keys, id).toBeUndefined();
    }
    expect(BUSINESS_ROUTES['GET /api/inbox/drops/:dropId/secret']?.business).toBe('refuse');
  });
  test('live-tools-v1: the event stream, the refresh signal and the refresh tool exist', async () => {
    const { REFRESH_TOOL_DEF, CONNECT_TOOL, OsToolCatalog } = await import('../os/tools-proxy.js');
    const { BUSINESS_ROUTES } = await import('../profile/business-routes.js');
    expect(REFRESH_TOOL_DEF.name).toBe('refresh');
    expect(CONNECT_TOOL).toBe('connect');
    expect(typeof OsToolCatalog.prototype.onToolsChanged).toBe('function');
    expect(BUSINESS_ROUTES['GET /api/os/mcp/:system']?.keys).toEqual(['thread']);
    expect(BUSINESS_ROUTES['POST /api/os/connections/refresh']?.keys).toBeUndefined();
  });
  test('subagents-v1: the subagent routes exist with rows in the business table, and both managers track subagents', async () => {
    const { createSubagentsRouter } = await import('../routes/subagents.js');
    const { BUSINESS_ROUTES } = await import('../profile/business-routes.js');
    const { ClaudeStructuredSessionManager } = await import('../structured/manager.js');
    const { CodexStructuredSessionManager } = await import('../structured/codex-manager.js');
    expect(typeof createSubagentsRouter).toBe('function');
    for (const id of [
      'GET /api/terminals/:terminalId/agents', 'GET /api/terminals/:terminalId/agents/:agentId/journal',
      'POST /api/terminals/:terminalId/agents/:agentId/stop', 'POST /api/terminals/:terminalId/agents/stop-all',
    ]) expect(BUSINESS_ROUTES[id]?.business, id).toBe('allow');
    for (const M of [ClaudeStructuredSessionManager, CodexStructuredSessionManager]) {
      expect(typeof M.prototype.listSubagents).toBe('function');
      expect(typeof M.prototype.stopSubagent).toBe('function');
      expect(typeof M.prototype.stopAllSubagents).toBe('function');
    }
  });
  test('company-claude-v1: the relay routes exist for thread keys only, and a company thread gets the relay env', async () => {
    const { createModelRelayRouter } = await import('../os/model-relay.js');
    const { companyClaudeEnv } = await import('../os/company-model.js');
    const { BUSINESS_ROUTES } = await import('../profile/business-routes.js');
    expect(typeof createModelRelayRouter).toBe('function');
    for (const id of ['POST /api/os-model/openai/v1/responses', 'POST /api/os-model/anthropic/v1/messages', 'POST /api/os-model/anthropic/v1/messages/count_tokens']) {
      expect(BUSINESS_ROUTES[id]?.keys, id).toEqual(['thread']);
    }
    expect(companyClaudeEnv('http://127.0.0.1:3456', 'dtk_x', 'claude-x').ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:3456/api/os-model/anthropic');
  });
  test('host-identity-v1: the create route takes a host origin and the spawner gives it its identity', async () => {
    const { parseThreadOrigin, hostIdentityPrompt } = await import('../sessions/thread-origin.js');
    const ok = parseThreadOrigin({ kind: 'host', hostName: 'Acme Hub', assistantName: 'Ask' });
    expect(ok.ok && ok.origin).toEqual({ kind: 'host', hostName: 'Acme Hub', assistantName: 'Ask' });
    expect(hostIdentityPrompt({ hostName: 'Acme Hub', assistantName: 'Ask' })).toMatch(/You are Ask, the assistant in Acme Hub/);
  });
  test('turn-source-v1: the company-tools and model-relay routes send the turn source the daemon recorded', async () => {
    const { TURN_SOURCE_HEADER, TurnSources } = await import('../sessions/turn-source.js');
    const toolsSrc = (await import('node:fs')).readFileSync(new URL('../os/tools-proxy.ts', import.meta.url), 'utf8');
    const relaySrc = (await import('node:fs')).readFileSync(new URL('../os/model-relay.ts', import.meta.url), 'utf8');
    expect(TURN_SOURCE_HEADER).toBe('x-dispatch-turn-source');
    expect(toolsSrc).toContain('[TURN_SOURCE_HEADER]: turn');
    expect(relaySrc).toContain('[TURN_SOURCE_HEADER]: turn');
    expect(new TurnSources().get('none')).toBe('system');
  });
  test('memory-guard-v1 is a fact of the moment: reported only while the memory guard runs', async () => {
    const { boxCapabilities, MEMORY_GUARD_CAPABILITY } = await import('./capabilities.js');
    const { createMemoryGuardHost, resetMemoryGuardForTest } = await import('../os/memory-guard-host.js');
    expect(MEMORY_GUARD_CAPABILITY).toBe('memory-guard-v1');
    expect(boxCapabilities({})).not.toContain(MEMORY_GUARD_CAPABILITY);
    let reading: (m: unknown) => void = () => {};
    const host = createMemoryGuardHost({
      settings: { limitMb: 4096, actPercent: 85 }, threads: () => [], tell: () => {}, notice: () => {}, interrupt: () => false, log: () => {},
      startHelper: () => ({ send: () => {}, onMessage: (cb) => { reading = cb; }, onExit: () => {}, kill: () => {} }),
    })!;
    try {
      host.start();
      expect(boxCapabilities({})).not.toContain(MEMORY_GUARD_CAPABILITY); // started, but no reading yet
      reading({ type: 'sample', usedMb: 500, limitMb: 4096, peakMb: 500 });
      expect(boxCapabilities({})).toContain(MEMORY_GUARD_CAPABILITY);
      host.stop();
      expect(boxCapabilities({})).not.toContain(MEMORY_GUARD_CAPABILITY);
    } finally { host.stop(); resetMemoryGuardForTest(); }
  });
  test('thread-keys-v1 is a fact of the start: reported only with privsep-v1 and an active binding', async () => {
    const { boxCapabilities, THREAD_KEYS_CAPABILITY } = await import('./capabilities.js');
    const { setKeyBindingActiveForTest } = await import('../privsep/key-binding.js');
    setKeyBindingActiveForTest(true);
    try { expect(boxCapabilities({})).not.toContain(THREAD_KEYS_CAPABILITY); } finally { setKeyBindingActiveForTest(false); }
  });
  test('turn-source-v1 and thread-keys-v1 follow the self-check of this start', async () => {
    const { boxCapabilities, THREAD_KEYS_CAPABILITY, TURN_SOURCE_CAPABILITY } = await import('./capabilities.js');
    const { setSelfCheckVerdict } = await import('../privsep/selfcheck.js');
    const { setKeyBindingActiveForTest } = await import('../privsep/key-binding.js');
    try {
      expect(boxCapabilities({})).not.toContain(TURN_SOURCE_CAPABILITY);
      setSelfCheckVerdict({ ok: true, failures: [], lines: [] });
      setKeyBindingActiveForTest(true);
      expect(boxCapabilities({})).toContain(TURN_SOURCE_CAPABILITY);
      expect(boxCapabilities({})).not.toContain(THREAD_KEYS_CAPABILITY); // no workload filter proven
      const noCodexPretty = {};
      setSelfCheckVerdict({ ok: true, failures: [], lines: ['PASS workload-filter'] });
      expect(boxCapabilities(noCodexPretty)).not.toContain(THREAD_KEYS_CAPABILITY); // workloads not proven non-dumpable
      setSelfCheckVerdict({ ok: true, failures: [], lines: ['PASS workload-filter', 'PASS workload-nodump'] });
      expect(boxCapabilities(noCodexPretty)).not.toContain(THREAD_KEYS_CAPABILITY); // an exec window: the loader is readable
      setSelfCheckVerdict({ ok: true, failures: [], lines: ['PASS workload-filter', 'PASS workload-nodump', 'FAIL exec-nodump loader readable'] });
      expect(boxCapabilities(noCodexPretty)).not.toContain(THREAD_KEYS_CAPABILITY);
      setSelfCheckVerdict({ ok: true, failures: [], lines: ['PASS workload-filter', 'PASS workload-nodump', 'PASS exec-nodump'] });
      expect(boxCapabilities(noCodexPretty)).toContain(THREAD_KEYS_CAPABILITY);
    } finally { setSelfCheckVerdict(null); setKeyBindingActiveForTest(false); }
  });
  test('thread-keys-v1 stays box-wide with Codex on: a Codex thread is marked per thread instead', async () => {
    const { boxCapabilities, THREAD_KEYS_CAPABILITY } = await import('./capabilities.js');
    const { keyBoundFor } = await import('../providers/capabilities.js');
    const { setSelfCheckVerdict } = await import('../privsep/selfcheck.js');
    const { setKeyBindingActiveForTest } = await import('../privsep/key-binding.js');
    try {
      setSelfCheckVerdict({ ok: true, failures: [], lines: ['PASS workload-filter', 'PASS workload-nodump', 'PASS exec-nodump'] });
      setKeyBindingActiveForTest(true);
      expect(boxCapabilities({})).toContain(THREAD_KEYS_CAPABILITY);
      expect(boxCapabilities({ DISPATCH_CODEX_PRETTY: '1' })).toContain(THREAD_KEYS_CAPABILITY);
      expect(keyBoundFor('codex')).toBe(false);
      for (const t of ['claude-code', 'shell', 'grok', 'opencode']) expect(keyBoundFor(t)).toBe(true);
      // Not shown to be bound: never trusted as the person's.
      for (const t of [undefined, '', 'no-such-harness']) expect(keyBoundFor(t)).toBe(false);
    } finally { setSelfCheckVerdict(null); setKeyBindingActiveForTest(false); }
  });
  // 4.22.0 plan, task 11: what a native app needs (docs/headless-api.md section 14).
  test('apns-v1: the key routes and the device routes exist', () => {
    for (const r of ['GET /api/push/apns', 'PUT /api/push/apns', 'DELETE /api/push/apns', 'POST /api/push/apns/test', 'POST /api/push/apns/devices', 'DELETE /api/push/apns/devices']) expect(BUSINESS_ROUTES[r], r).toBeDefined();
  });
  test('apns-v1 is not reported while the profile is business: that profile refuses the six APNs routes (review B8)', async () => {
    const { boxCapabilities } = await import('./capabilities.js');
    const { setProfileSource, fallbackProfile } = await import('../os/profile.js');
    try {
      setProfileSource(() => 'business');
      expect(boxCapabilities()).not.toContain('apns-v1');
      expect(boxCapabilities()).not.toContain('apns-from-v1');
      expect(boxCapabilities()).toContain('notify-v1');
      setProfileSource(() => 'developer');
      expect(boxCapabilities()).toContain('apns-v1');
      expect(boxCapabilities()).toContain('apns-from-v1');
    } finally { setProfileSource(() => fallbackProfile(process.env)); }
  });
  test('apns-from-v1: each APNs payload is made for its device and carries the tag of its pairing', async () => {
    const { apnsPayload } = await import('../push/note.js');
    const tag = 'ffeeddccbbaa99887766554433221100';
    expect(JSON.parse(apnsPayload({ kind: 'inbox', title: 't', body: 'b', group: 'inbox' }, 0, tag)).dispatch.from).toBe(tag);
    const fs = await import('node:fs');
    const service = fs.readFileSync(new URL('../push/service.ts', import.meta.url), 'utf8');
    expect(service).toContain('apnsPayload(note, badge, from)');
    expect(service).not.toContain('dispatch.device');
    expect(fs.readFileSync(new URL('../daemon/build.ts', import.meta.url), 'utf8')).toContain('fromTag: auth.pushFromTag');
  });
  test('access-prove-v1: the route has a row in the business table that every caller may use, and the gate mounts it', async () => {
    expect(BUSINESS_ROUTES['POST /api/access/prove']?.business).toBe('allow');
    const fs = await import('node:fs');
    expect(fs.readFileSync(new URL('../daemon/wire-auth.ts', import.meta.url), 'utf8')).toContain("login.post('/api/access/prove'");
  });
  test('notify-v1: the tool and its route exist', () => {
    expect(TOOLS.some((t) => t.name === 'notify')).toBe(true);
    expect(BUSINESS_ROUTES['POST /api/terminals/:terminalId/notify']).toBeDefined();
  });
  test('chat-client-id: a logged row keeps its client id', () => {
    const db = new Database(':memory:'); initSchema(db);
    expect(new EndlessStore(db).append({ kind: 'user', text: 'x', clientId: 'c-1' }).clientId).toBe('c-1');
    db.close();
  });
  test('chat-after-page: the store gives the rows after a row, oldest first', () => {
    const db = new Database(':memory:'); initSchema(db);
    const store = new EndlessStore(db);
    for (let k = 0; k < 4; k++) store.append({ kind: 'user', text: `m${k}` });
    const first = store.page({ limit: 4 }).messages[0].i;
    expect(store.after({ after: first, limit: 2 })).toMatchObject({ hasMoreAfter: true, hasMore: true });
    expect(store.after({ after: first, limit: 2 }).messages.map((m) => m.i)).toEqual([first + 1, first + 2]);
    db.close();
  });
  test('base-path', () => {
    expect(normalizeBasePath('/dispatch/')).toBe('/dispatch');
  });
  test('headless-v1: the one-call chat list exists', async () => {
    const { createChatsRouter } = await import('../routes/chats.js');
    expect(typeof createChatsRouter).toBe('function');
  });
  test('idle-info: the heartbeat carries automations', async () => {
    const { collectIdleInfo } = await import('../os/idle-info.js');
    expect(typeof collectIdleInfo).toBe('function');
  });
  test('os-tools-proxy', () => {
    expect(typeof createOsToolsRouter).toBe('function');
  });
  test('profile: the business guard refuses a terminal thread and follows the live profile', async () => {
    const { businessGuard, GATE_LOCAL } = await import('../profile/business-gate.js');
    const { BUSINESS_ROUTES } = await import('../profile/business-routes.js');
    let profile: 'business' | 'developer' = 'business';
    const route = {};
    const ids = new WeakMap<object, string>([[route, '/api/sessions/:id/terminals']]);
    const state = { profile: () => profile, table: BUSINESS_ROUTES, ids, facts: { thread: () => null, projectsRoot: () => '/nowhere' }, keyKind: () => null };
    const guard = businessGuard('POST');
    const run = () => {
      let status = 0;
      let passed = false;
      const res = { status: (c: number) => { status = c; return { json: () => undefined }; } };
      guard({ method: 'POST', route, params: { id: 's1' }, body: { type: 'shell' }, app: { locals: { [GATE_LOCAL]: state } } } as never, res as never, () => { passed = true; });
      return passed ? 'next' : status;
    };
    expect(run()).toBe(403);
    profile = 'developer';
    expect(run()).toBe('next');
  });
  test('gate-v2: a route with no row is refused for a business person, and a non-canonical path is refused for everyone', async () => {
    const { businessVerdict } = await import('../profile/business-gate.js');
    const { BUSINESS_ROUTES } = await import('../profile/business-routes.js');
    const { canonicalPathProblem } = await import('../http/canonical-path.js');
    const state = { profile: 'business' as const, table: BUSINESS_ROUTES, ids: new WeakMap<object, string>(), facts: { thread: () => null, projectsRoot: () => '/nowhere' }, keyKind: () => null };
    expect(businessVerdict(state, 'POST', '/api/a-route-nobody-classified', { params: {}, body: {} } as never)?.rule).toBe('unclassified');
    expect(businessVerdict(state, 'POST', undefined, { params: {}, body: {} } as never)?.rule).toBe('unclassified');
    expect(canonicalPathProblem('/api/sessions')).toBeNull();
    expect(canonicalPathProblem('/API/sessions')).toBe('prefix_case');
    expect(canonicalPathProblem('/api//sessions')).toBe('empty_segment');
  });
});
