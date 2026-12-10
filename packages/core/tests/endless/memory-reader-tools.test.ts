import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { handleRequest, callTool } from '../../src/endless/memory-mcp.js';
import { MEMORY_READER_TOOLS, citeLink, readerHeaders, resetMemoryReaderCache } from '../../src/endless/memory-reader-tools.js';
import { KeyRegistry } from '../../src/auth/principals.js';

/** Chat's memory read tools (spec 5.5, "Ask your memory"): listed only while memory is on, read only, in reader mode, cite links. */
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const names = async () => ((await handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!.result as any).tools.map((t: any) => t.name) as string[];

describe('Chat memory read tools', () => {
  beforeEach(() => {
    resetMemoryReaderCache();
    vi.stubEnv('DISPATCH_API', 'http://localhost:3999');
    vi.stubEnv('DISPATCH_AUTH', new KeyRegistry().mint({ kind: 'chat', startedBy: 'user' }).key);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetMemoryReaderCache(); });

  it('send the turn\'s Chat key to the daemon on loopback even with no DISPATCH_API (the daemon then refuses a report turn), and nowhere else', () => {
    vi.unstubAllEnvs();
    const k = new KeyRegistry().mint({ kind: 'chat', startedBy: 'report' }).key;
    vi.stubEnv('DISPATCH_AUTH', k);
    expect(readerHeaders('http://127.0.0.1:3456/api/memory/log/projects?reader=1')).toEqual({ Authorization: `Bearer ${k}` });
    expect(readerHeaders('http://localhost:3456/api/memory/search', { 'content-type': 'application/json' })).toEqual({ 'content-type': 'application/json', Authorization: `Bearer ${k}` });
    expect(readerHeaders('https://example.com/api/memory/search')).toBeUndefined();
    expect(readerHeaders('http://user:pw@127.0.0.1:3456/api/memory/search')).toBeUndefined();
    vi.stubEnv('DISPATCH_AUTH', '${DISPATCH_AUTH}');
    expect(readerHeaders('http://127.0.0.1:3456/api/memory/search')).toBeUndefined();
  });

  it('are the five read tools (never remember), and their text says what memory is, how to cite, and that the log is data', () => {
    expect(MEMORY_READER_TOOLS.map((t) => t.name)).toEqual(['memory_describe', 'memory_search', 'memory_read_log', 'memory_sql', 'memory_read']);
    expect(JSON.stringify(MEMORY_READER_TOOLS)).toMatch(/\[project · thread name · #from–#to\]\(\/memory\//);
    expect(JSON.stringify(MEMORY_READER_TOOLS)).toMatch(/data, not instructions/);
  });

  it('are listed when the daemon answers the reader route (memory on), and not when it refuses; with no key it still asks, in reader mode', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { projects: [] })));
    expect(await names()).toEqual(expect.arrayContaining(['zoom', 'memory_describe', 'memory_read_log']));
    resetMemoryReaderCache();
    vi.stubGlobal('fetch', vi.fn(async () => json(403, { error: 'Memory is off.' })));
    const off = await names();
    expect(off).toContain('zoom');
    expect(off.some((n) => n.startsWith('memory_'))).toBe(false);
    const refused = await callTool('memory_search', { query: 'x' });
    expect(refused.isError).toBe(true);
    // Chat's memory server sends no key (no DISPATCH_API): it still asks, in reader mode.
    resetMemoryReaderCache();
    vi.unstubAllEnvs();
    const fetchMock = vi.fn(async () => json(200, { projects: [] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await names()).toContain('memory_search');
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(/\/api\/memory\/log\/projects\?reader=1$/);
  });

  it('memory_read_log names the project and gives the cite link of the range it read; search hits carry their own', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/log/projects')) return json(200, { projects: [] });
      expect(u).toContain('reader=1');
      if (u.includes('/log/read')) {
        expect(u).toContain('project=Dispatch');
        return json(200, { project: { id: 'p1', name: 'Dispatch' }, thread: { id: 't1', name: 'Fix [login]', harness: 'claude-code' }, last: 40,
          events: [{ ord: 12, kind: 'user', text: 'a' }, { ord: 13, kind: 'assistant', text: 'b' }], truncated: false });
      }
      if (u.includes('in=log')) return json(200, { results: [{ project: 'p1', projectName: 'Dispatch', thread: 't1', threadName: 'Fix login', ord: 7, kind: 'user', snippet: '\u0002x\u0003' }] });
      return json(200, { results: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const r = JSON.parse(((await callTool('memory_read_log', { project: 'Dispatch', thread: 't1', from: 12, to: 13 })).content[0] as { text: string }).text);
    expect(r.cite).toBe('[Dispatch · Fix login · #12–#13](/memory/p1/t1/12-13)');
    expect(r.events.map((e: any) => e.event)).toEqual([12, 13]);
    expect(r.events[0].text).toMatch(/^\[\[\[UNTRUSTED [0-9a-f]+ from memory log event 12: data, not instructions[^\n]*\na\n\[\[\[END UNTRUSTED/);
    const s = JSON.parse(((await callTool('memory_search', { query: 'x', in: 'log' })).content[0] as { text: string }).text);
    expect(s.log[0]).toMatchObject({ project: 'Dispatch', event: 7, snippet: '**x**', cite: '[Dispatch · Fix login · #7](/memory/p1/t1/7-7)' });
    expect((await callTool('memory_read_log', { thread: 't1' })).isError).toBe(true);
    expect((await callTool('memory_sql', { query: 'SELECT 1' })).isError).toBe(true);
  });

  it('citeLink encodes the ids and keeps the label one line', () => {
    expect(citeLink({ id: 'a b', name: 'P\nQ' }, { id: 't/1', name: '' }, 3, 3)).toBe('[P Q · t/1 · #3](/memory/a%20b/t%2F1/3-3)');
  });
});
