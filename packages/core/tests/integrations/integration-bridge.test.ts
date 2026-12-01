import { describe, it, expect, vi } from 'vitest';
import { createBridge } from '../../src/os/os-mcp-bridge.js';

// The stdio bridge in its integration mode (DISPATCH_MCP_PATH): the harnesses without loopback HTTP use it.
describe('the stdio bridge for a shared integration', () => {
  it('posts to the integration route and passes the answer through', async () => {
    const out: string[] = [];
    const fetchImpl = vi.fn(async (_u: string, init: any) => {
      const msg = JSON.parse(init.body);
      return { status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'read' }] } }) };
    });
    const b = createBridge({ api: 'http://127.0.0.1:1', system: '', integration: { path: '/api/integrations/mcp/docs', name: 'docs' }, write: (l) => out.push(l), fetchImpl: fetchImpl as any, headers: () => ({ Authorization: 'Bearer k' }) });
    await b.line(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    expect((fetchImpl.mock.calls[0] as any[])[0]).toBe('http://127.0.0.1:1/api/integrations/mcp/docs');
    expect(JSON.parse(out[0])).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'read' }] } });
  });

  it('daemon away: a local initialize named for the integration, and a plain error that names it', async () => {
    const out: string[] = [];
    const fetchImpl = vi.fn(async () => ({ status: 404, text: async () => '' }));
    const b = createBridge({ api: 'http://127.0.0.1:1', system: '', integration: { path: '/api/integrations/mcp/docs', name: 'docs' }, write: (l) => out.push(l), fetchImpl: fetchImpl as any, headers: () => ({}) });
    await b.line(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }));
    await b.line(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read' } }));
    const msgs = out.map((l) => JSON.parse(l));
    expect(msgs[0].result.serverInfo.name).toBe('docs');
    expect(JSON.parse(msgs[1].result.content[0].text).message).toMatch(/docs integration is turned off or removed/);
    expect(JSON.stringify(msgs)).not.toMatch(/Company tools/);
    b.stop();
  });
});
