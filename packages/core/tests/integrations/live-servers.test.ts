import { describe, it, expect, vi } from 'vitest';
import { LiveIntegrations, type LiveThread } from '../../src/integrations/live-servers.js';
import { claudeLiveServers, dynamicEntry } from '../../src/structured/claude-live-servers.js';
import type { McpServerSpec } from '../../src/mcp/injection.js';

const SPEC: McpServerSpec = {
  name: 'zendesk', command: '/usr/bin/node', args: ['/dist/bridge.js'],
  env: { DISPATCH_API: 'http://127.0.0.1:3456', DISPATCH_MCP_PATH: '/api/integrations/mcp/zendesk', DISPATCH_MCP_NAME: 'zendesk' },
  authEnv: true, http: { url: 'http://127.0.0.1:3456/api/integrations/mcp/zendesk' }, integration: 'zendesk',
};
const thread = (id: string, type: string, structured: boolean, busy = false): LiveThread => ({ id, label: id, type, structured, busy });

describe('LiveIntegrations: a new integration and the threads that already run', () => {
  it('a harness that can add servers gets them now; every other running thread is reported for a restart', async () => {
    const control = vi.fn(async (_id: string, req: any) => (req.subtype === 'mcp_status' ? { mcpServers: [{ name: 'dispatch' }] } : { added: ['zendesk'], removed: [], errors: {} }));
    const claude = claudeLiveServers({ control, isAlive: () => true });
    const live = new LiveIntegrations({
      liveThreads: () => [thread('a', 'claude-code', true), thread('b', 'codex', true, true), thread('c', 'claude-code', false)],
      adapters: [claude],
      specsFor: () => [SPEC],
    });
    const r = await live.added(['zendesk']);
    expect(r.updated.map((t) => t.id)).toEqual(['a']);
    expect(r.needRestart.map((t) => t.id).sort()).toEqual(['b', 'c']);
    expect(r.needRestart.find((t) => t.id === 'b')?.busy).toBe(true);
    const set = control.mock.calls.find((c) => (c[1] as any).subtype === 'mcp_set_servers')![1] as any;
    expect(set.servers.zendesk).toEqual({ type: 'stdio', command: '/usr/bin/node', args: ['/dist/bridge.js'], env: SPEC.env });
  });

  it('a harness that refuses the server: the thread is reported for a restart, nothing throws', async () => {
    const control = vi.fn(async (_id: string, req: any) => (req.subtype === 'mcp_status' ? { mcpServers: [] } : { added: [], removed: [], errors: { zendesk: 'bad' } }));
    const live = new LiveIntegrations({ liveThreads: () => [thread('a', 'claude-code', true)], adapters: [claudeLiveServers({ control, isAlive: () => true })], specsFor: () => [SPEC] });
    const r = await live.added(['zendesk']);
    expect(r).toEqual({ updated: [], needRestart: [{ id: 'a', label: 'a', type: 'claude-code', busy: false }] });
  });
});

describe('the Claude Code adapter', () => {
  it('sends every server it added before too (mcp_set_servers replaces the set), and skips one the thread has', async () => {
    const sets: any[] = [];
    const control = vi.fn(async (_id: string, req: any) => {
      if (req.subtype === 'mcp_status') return { mcpServers: [{ name: 'linear' }] };
      sets.push(req.servers);
      return { added: Object.keys(req.servers), removed: [], errors: {} };
    });
    const a = claudeLiveServers({ control, isAlive: () => true });
    await a.addServers('t', [SPEC]);
    await a.addServers('t', [{ ...SPEC, name: 'docs' }, { ...SPEC, name: 'linear' }]);
    expect(Object.keys(sets[1]).sort()).toEqual(['docs', 'zendesk']);
    await a.addServers('t', [SPEC]); // already added: no new request
    expect(sets.length).toBe(2);
  });

  it('never puts a key value in the entry: the server inherits DISPATCH_AUTH from the CLI', () => {
    const e = dynamicEntry({ ...SPEC, env: { ...SPEC.env, DISPATCH_AUTH: '${DISPATCH_AUTH}' } });
    expect(JSON.stringify(e)).not.toContain('DISPATCH_AUTH');
  });

  it('only a Pretty Claude Code thread with a live session is its own', () => {
    const a = claudeLiveServers({ control: vi.fn(), isAlive: (id) => id === 'up' });
    expect(a.owns(thread('up', 'claude-code', true))).toBe(true);
    expect(a.owns(thread('up', 'claude-code', false))).toBe(false);
    expect(a.owns(thread('down', 'claude-code', true))).toBe(false);
    expect(a.owns(thread('up', 'codex', true))).toBe(false);
  });
});
