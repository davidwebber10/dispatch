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

  it('without a fetch seam it posts with node:http (no five-minute deadline) to the integration route', async () => {
    const http = await import('node:http');
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { seen.push(`${req.method} ${req.url} ${req.headers.authorization}`); const m = JSON.parse(body); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [] } })); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port;
    const out: string[] = [];
    const b = createBridge({ api: `http://127.0.0.1:${port}`, system: '', integration: { path: '/api/integrations/mcp/docs', name: 'docs' }, write: (l) => out.push(l), headers: () => ({ authorization: 'Bearer k' }) });
    await b.line(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }));
    server.close();
    expect(seen).toEqual(['POST /api/integrations/mcp/docs Bearer k']);
    expect(JSON.parse(out[0])).toEqual({ jsonrpc: '2.0', id: 5, result: { tools: [] } });
  });

  it('never sends the key over another scheme or to another host', async () => {
    const out: string[] = [];
    for (const api of ['https://127.0.0.1', 'http://example.com']) {
      const b = createBridge({ api, system: '', integration: { path: '/api/integrations/mcp/docs', name: 'docs' }, write: (l) => out.push(l), headers: () => ({ authorization: 'Bearer k' }) });
      await b.line(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } }));
      b.stop();
    }
    expect(out).toHaveLength(2);
    for (const l of out) {
      expect(JSON.parse(l).result.isError).toBe(true);
      expect(JSON.parse(JSON.parse(l).result.content[0].text).message).toMatch(/plain HTTP on this machine only/);
    }
  });

  it('with a non-local address, neither the POST nor the event stream sends a request', async () => {
    const out: string[] = [];
    const fetchImpl = vi.fn(async () => ({ status: 200, text: async () => '{}', body: null }));
    const b = createBridge({ api: 'https://127.0.0.1', system: '', integration: { path: '/api/integrations/mcp/docs', name: 'docs' }, write: (l) => out.push(l), fetchImpl: fetchImpl as any, headers: () => ({ authorization: 'Bearer k' }), stream: true, streamRetryMs: 5 });
    await b.line(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }));
    await new Promise((r) => setTimeout(r, 50));
    b.stop();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(JSON.parse(out[0]).result.serverInfo.name).toBe('docs');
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
