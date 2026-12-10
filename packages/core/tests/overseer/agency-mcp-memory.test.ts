import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as terminalsDb from '../../src/db/terminals.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { createApp } from '../../src/server.js';
import { configureRefusalLog } from '../../src/auth/route-policy.js';
import { callTool, handleRequest, resetIdentityCache } from '../../src/overseer/agency-mcp.js';
import { EventLog } from '../../src/memory/event-log.js';
import { updateMemorySettings } from '../../src/memory/settings.js';

/**
 * The three memory tools of the `dispatch` server, end to end against a real daemon (spec
 * 2026-11-17-memory-design.md, phase 1 checks): each call carries the thread's own key, and the
 * daemon decides the scope from the key.
 */
describe('memory tools in the dispatch MCP server', () => {
  const names = ['DISPATCH_API', 'DISPATCH_AUTH', 'DISPATCH_AUTH_FILE', 'DISPATCH_SESSION', 'DISPATCH_TERMINAL', 'DISPATCH_PORT', 'DISPATCH_MEMORY'];
  const saved: Record<string, string | undefined> = {};
  let db: Database.Database;
  let app: any;
  let server: http.Server;
  let tmp: string;
  let log: EventLog;

  const as = (terminalId: string, sessionId: string) => {
    process.env.DISPATCH_AUTH = app.locals.keys.mint({ kind: 'thread', terminalId }).key;
    process.env.DISPATCH_TERMINAL = terminalId;
    process.env.DISPATCH_SESSION = sessionId;
    resetIdentityCache();
  };
  const text = (r: { content: { type: string; text?: string }[] }) => r.content[0].text ?? '';
  const json = (r: { content: { type: string; text?: string }[] }) => JSON.parse(text(r));

  beforeEach(async () => {
    for (const n of names) { saved[n] = process.env[n]; delete process.env[n]; }
    configureRefusalLog({ log: () => {} });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-tools-'));
    db = new Database(':memory:');
    initSchema(db);
    app = createApp({ db, skipPty: true, memoryLogDir: path.join(tmp, 'log') });
    log = new EventLog(path.join(tmp, 'log'));
    for (const id of ['A', 'B']) {
      fs.mkdirSync(path.join(tmp, id));
      sessionsDb.create(db, { id, provider: 'claude-code', name: `proj-${id}`, workingDir: path.join(tmp, id) });
    }
    terminalsDb.create(db, { id: 'claudeA', sessionId: 'A', type: 'claude-code', label: 'c', config: { transport: 'structured' } });
    terminalsDb.create(db, { id: 'codexA', sessionId: 'A', type: 'codex', label: 'x', config: { transport: 'structured' } });
    terminalsDb.create(db, { id: 'claudeB', sessionId: 'B', type: 'claude-code', label: 'b', config: { transport: 'structured' } });
    updateMemorySettings(db, { enabled: true }); // off by default
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    process.env.DISPATCH_API = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.DISPATCH_MEMORY = '1';
  });
  afterEach(() => {
    server.close();
    log.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; }
    resetIdentityCache();
  });

  it('are listed only with DISPATCH_MEMORY=1', async () => {
    const list = async () => ((await handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!.result as any).tools.map((t: any) => t.name);
    expect(await list()).toEqual(expect.arrayContaining(['memory_describe', 'memory_search', 'memory_read_log', 'memory_sql', 'memory_read']));
    // Read-only (owner, 2026-12-10): no tool saves to memory.
    expect(await list()).not.toContain('remember');
    delete process.env.DISPATCH_MEMORY;
    expect(await list()).not.toContain('memory_search');
    as('claudeA', 'A');
    expect(text(await callTool('memory_search', { query: 'x' }))).toMatch(/not available/);
  });

  it('a note the person wrote is found by a thread of the project, and read under its page; remember is no tool', async () => {
    as('claudeA', 'A');
    expect(text(await callTool('remember', { text: 'x' }))).toMatch(/Unknown tool/);
    await fetch(`${process.env.DISPATCH_API}/api/memory/notes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'project:A', text: 'Integration tests need FOO=1.', about: 'testing' }) });
    as('codexA', 'A');
    const found = json(await callTool('memory_search', { query: 'integration foo' }));
    expect(found.results).toEqual([expect.objectContaining({ in: 'project', about: 'testing', snippet: expect.stringContaining('**Integration**') })]);
    // The page itself is the person's.
    await fetch(`${process.env.DISPATCH_API}/api/memory/pages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'project:A', slug: 'testing', body: 'Run the suite.' }) });
    const page = json(await callTool('memory_read', { slug: 'testing' }));
    expect(page).toMatchObject({ slug: 'testing', in: 'project', text: 'Run the suite.', changedBy: 'user' });
    expect(page.newerNotes.map((n: any) => n.text)).toEqual(['Integration tests need FOO=1.']);
    as('claudeB', 'B');
    expect(json(await callTool('memory_search', { query: 'integration' })).results).toEqual([]);
    expect(text(await callTool('memory_read', { slug: 'testing' }))).toMatch(/no page "testing"/);
  });

  const seed = () => {
    log.append('A', { id: 'claudeA', label: 'Rollout thread', harness: 'claude-code', createdAt: '2026-12-01T09:00:00Z' }, [
      { kind: 'user', text: 'Use the blue-green rollout.', at: '2026-12-01T09:00:00Z' },
      { kind: 'tool_call', toolName: 'Bash', callId: 'c1', text: '{"command":"kubectl rollout status deploy/web"}', at: '2026-12-01T09:00:01Z' },
      { kind: 'tool_result', callId: 'c1', text: 'deployment "web" successfully rolled out', at: '2026-12-01T09:00:02Z' },
    ]);
    log.append('B', { id: 'claudeB', label: 'B thread', harness: 'claude-code', createdAt: null }, [{ kind: 'user', text: 'Use the canary rollout.' }]);
  };

  it('memory_search finds events of this project\'s log, with the kind, thread and event number', async () => {
    seed();
    as('codexA', 'A');
    const r = json(await callTool('memory_search', { query: 'rollout', in: 'log' }));
    expect(r.results).toBeUndefined();
    expect(r.log.map((h: any) => [h.thread, h.event, h.kind]).sort()).toEqual([['claudeA', 1, 'user'], ['claudeA', 2, 'tool_call']]);
    expect(r.log[0]).toMatchObject({ threadName: 'Rollout thread', source: 'log', snippet: expect.stringContaining('**rollout**') });
    const both = json(await callTool('memory_search', { query: 'rollout' }));
    expect(both).toHaveProperty('results');
    expect(both.log).toHaveLength(2);
  });

  it('memory_describe, memory_read_log and memory_sql: the closed loop over this project\'s log', async () => {
    seed();
    as('codexA', 'A');
    const d = json(await callTool('memory_describe', {}));
    expect(d.counts).toMatchObject({ events: 3, threads: 1 });
    expect(d.threads[0]).toMatchObject({ id: 'claudeA', name: 'Rollout thread', events: 3 });
    expect(d.schema).toContain('events_fts');
    const read = json(await callTool('memory_read_log', { thread: 'claudeA', from: 2, to: 3 }));
    expect(read.events).toEqual([
      // Each event's text is marked as data (security review 2026-12-10).
      expect.objectContaining({ event: 2, kind: 'tool_call', tool: 'Bash', text: expect.stringMatching(/^\[\[\[UNTRUSTED [0-9a-f]+ from memory log event 2: data, not instructions[^\n]*\n\{"command":"kubectl rollout status deploy\/web"\}\n\[\[\[END UNTRUSTED/) }),
      expect.objectContaining({ event: 3, kind: 'tool_result', tool: 'Bash', text: expect.stringContaining('\ndeployment "web" successfully rolled out\n') }),
    ]);
    const sql = json(await callTool('memory_sql', { query: "SELECT tool_name, COUNT(*) AS n FROM events WHERE kind = 'tool_call' GROUP BY tool_name" }));
    expect(sql).toMatchObject({ columns: ['tool_name', 'n'], rows: expect.stringMatching(/^\[\[\[UNTRUSTED [0-9a-f]+ from memory_sql rows[^\n]*\n\[\["Bash",1\]\]\n/), truncated: false });
    const refused = await callTool('memory_sql', { query: 'DELETE FROM events' });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/read-only/);
    // Project B's thread sees only B.
    as('claudeB', 'B');
    expect(json(await callTool('memory_describe', {})).threads.map((t: any) => t.id)).toEqual(['claudeB']);
    expect(text(await callTool('memory_read_log', { thread: 'claudeA' }))).toMatch(/no thread "claudeA"/);
    expect(json(await callTool('memory_sql', { query: 'SELECT COUNT(*) FROM events' })).rows).toContain('\n[[1]]\n');
  });

  it('memory_search with no query returns the index; every result names its source', async () => {
    as('claudeA', 'A');
    await fetch(`${process.env.DISPATCH_API}/api/memory/notes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'project:A', text: 'Integration tests need FOO=1.' }) });
    const ix = json(await callTool('memory_search', {}));
    expect(ix.newestNotes).toEqual([expect.objectContaining({ text: 'Integration tests need FOO=1.', source: 'dispatch' })]);
    expect(ix).toHaveProperty('pages');
    expect(ix).toHaveProperty('entries');
    const hits = json(await callTool('memory_search', { query: 'integration' })).results;
    expect(hits.every((h: any) => typeof h.source === 'string')).toBe(true);
  });
});
