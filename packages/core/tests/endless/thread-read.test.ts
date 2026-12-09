import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { parseClaudeTranscript } from '../../src/conversation/transcript.js';
import type { ConvPage, ConvPageOptions } from '../../src/conversation/reader.js';
import { resolveThreadRef, readThreadMessages, filterThreads, ThreadRefError } from '../../src/endless/thread-read.js';

/**
 * Lines in the shapes of a real Claude Code transcript (2026-12-08, the "Mossad General" thread,
 * 61,686 lines): a turn closes with an assistant text, then 7 lines that hold no message
 * (system stop_hook_summary / turn_duration / away_summary, data-flow-records, api-request,
 * artifact-autoreact-ledger, queue-operation). The texts here are neutral stand-ins.
 */
const L = {
  user: (text: string, ts = '2026-12-08T01:00:00.000Z') => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, uuid: `u-${text.length}-${ts}`, timestamp: ts }),
  text: (text: string, ts = '2026-12-08T01:06:53.644Z') => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, uuid: `a-${text.length}-${ts}`, timestamp: ts }),
  tool: (name: string, id: string) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { command: 'ls' } }] }, uuid: `t-${id}`, timestamp: '2026-12-08T01:05:00.000Z' }),
  result: (id: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, uuid: `r-${id}`, timestamp: '2026-12-08T01:05:01.000Z' }),
  noise: [
    JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', hookCount: 1, timestamp: '2026-12-08T01:06:54.000Z' }),
    JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1000, isMeta: true, timestamp: '2026-12-08T01:06:54.000Z' }),
    JSON.stringify({ type: 'data-flow-records', records: [], v: 1 }),
    JSON.stringify({ type: 'system', subtype: 'away_summary', content: 'summary', isMeta: true, timestamp: '2026-12-08T01:06:55.000Z' }),
    JSON.stringify({ type: 'artifact-autoreact-ledger', artifacts: [], v: 1 }),
    JSON.stringify({ type: 'data-flow-records', records: [], v: 1 }),
    JSON.stringify({ type: 'queue-operation', operation: 'dequeue', timestamp: '2026-12-08T01:06:56.000Z' }),
  ],
  attachment: JSON.stringify({ type: 'attachment', attachment: { type: 'x' } }),
  apiRequest: JSON.stringify({ type: 'api-request', id: 'r', params: {} }),
};

/** The windows of ConversationReader.page: the newest `limit` lines, or the `limit` lines before `before`. */
function pager(lines: string[], calls: ConvPageOptions[] = []): (id: string, o: ConvPageOptions) => Promise<ConvPage> {
  return async (_id, o) => {
    calls.push(o);
    const end = o.before ?? lines.length;
    const start = Math.max(0, end - (o.limit ?? 200));
    const items = lines.slice(start, end).flatMap((l) => parseClaudeTranscript(l));
    return { items, cursor: lines.length, startLine: start, hasMore: start > 0 };
  };
}

describe('resolveThreadRef', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'mossad', workingDir: '/w/mossad' });
    terminalsDb.create(db, { id: '7c3b9287-e839-48d2-9104-472400efedc0', sessionId: 's1', type: 'claude-code', label: 'Mossad General' });
    terminalsDb.create(db, { id: '6ec01988-4246-4056-b7da-0f02d2c62028', sessionId: 's1', type: 'claude-code', label: 'OS Workspace' });
    terminalsDb.create(db, { id: '6ec0aaaa-0000-4000-8000-000000000000', sessionId: 's1', type: 'codex', label: 'Twin' });
  });

  it('takes a full id as it is', () => {
    expect(resolveThreadRef(db, '7c3b9287-e839-48d2-9104-472400efedc0')).toBe('7c3b9287-e839-48d2-9104-472400efedc0');
  });

  it('resolves the 8-character prefix that list_threads and links show', () => {
    expect(resolveThreadRef(db, '7c3b9287')).toBe('7c3b9287-e839-48d2-9104-472400efedc0');
    expect(resolveThreadRef(db, ' 6EC01988 ')).toBe('6ec01988-4246-4056-b7da-0f02d2c62028');
  });

  it('refuses an unknown id with a clear error, never an empty thread', () => {
    expect(() => resolveThreadRef(db, 'e1082123')).toThrow(ThreadRefError);
    expect(() => resolveThreadRef(db, 'e1082123')).toThrow(/No thread has the id "e1082123"/);
    expect(() => resolveThreadRef(db, 'not an id')).toThrow(/No thread has the id/);
    expect(() => resolveThreadRef(db, '')).toThrow(/id is required/);
  });

  it('refuses an ambiguous prefix and names the threads it fits', () => {
    expect(() => resolveThreadRef(db, '6ec0')).toThrow(/fits 2 threads.*6ec01988-4246-4056-b7da-0f02d2c62028 \(OS Workspace\).*6ec0aaaa/s);
  });

  it('does not let a LIKE wildcard in the ref match a thread', () => {
    expect(() => resolveThreadRef(db, '7c3b%')).toThrow(/No thread has the id/);
    expect(() => resolveThreadRef(db, '____')).toThrow(/No thread has the id/);
  });
});

describe('readThreadMessages', () => {
  it('finds the last text when the newest lines hold no message (Chat passed tail 6)', async () => {
    const lines = [L.user('Release it.'), L.tool('Bash', 'b1'), L.result('b1'), L.attachment, L.apiRequest, L.text('I released 2.29.6.'), ...L.noise];
    const r = await readThreadMessages({ conversation: pager(lines) }, 't', 6);
    expect(r.messages.map((m) => [m.role, m.text])).toEqual([['user', 'Release it.'], ['assistant', 'I released 2.29.6.']]);
    expect(r.tools).toEqual(['Bash']);
  });

  it('reads older pages until it has enough messages, and stops at the start of the file', async () => {
    const turn = (n: number) => [L.user(`ask ${n}`), ...Array.from({ length: 40 }, (_, i) => [L.tool('Read', `r${n}-${i}`), L.result(`r${n}-${i}`)]).flat(), L.text(`answer ${n}`), ...L.noise];
    const lines = [1, 2, 3, 4, 5].flatMap(turn);
    const calls: ConvPageOptions[] = [];
    const r = await readThreadMessages({ conversation: pager(lines, calls) }, 't', 4);
    expect(r.messages.map((m) => m.text)).toEqual(['ask 4', 'answer 4', 'ask 5', 'answer 5']);
    expect(calls.length).toBeGreaterThan(0);
    const all = await readThreadMessages({ conversation: pager(lines) }, 't', 50);
    expect(all.messages).toHaveLength(10);
  });

  it('shows the partial progress of a turn in progress: its text so far and the tools it ran', async () => {
    const lines = [L.user('Fix the permission errors.'), L.text('I start with the job logs.'), L.tool('Bash', 'b1'), L.result('b1'), L.tool('Bash', 'b2')];
    const r = await readThreadMessages({ conversation: pager(lines) }, 't', 8);
    expect(r.messages.map((m) => m.text)).toEqual(['Fix the permission errors.', 'I start with the job logs.']);
    expect(r.tools).toEqual(['Bash', 'Bash']);
  });

  it('a thread with no transcript (Grok, OpenCode) gives the live turn text', async () => {
    const r = await readThreadMessages({
      conversation: async () => ({ items: [], cursor: 0, startLine: 0, hasMore: false, unsupported: true }),
      finalOutput: () => 'Done: the tests pass.',
    }, 't', 6);
    expect(r.messages).toEqual([{ role: 'assistant', text: 'Done: the tests pass.' }]);
  });

  it('cuts a long user message, never an assistant text', async () => {
    const long = 'x'.repeat(5000);
    const r = await readThreadMessages({ conversation: pager([L.user(long), L.text(long)]) }, 't', 6);
    expect(r.messages[0].text.length).toBeLessThan(2100);
    expect(r.messages[1].text).toBe(long);
  });
});

describe('filterThreads', () => {
  const now = Date.parse('2026-12-08T12:00:00.000Z');
  const t = (id: string, status: string, at: string | null, projectName = 'Dispatch', label = id) => ({ id, project: `p-${projectName}`, projectName, label, type: 'claude-code', status, lastActivityAt: at });
  const rows = [
    t('old', 'waiting', '2026-11-01T00:00:00.000Z'),
    t('recent', 'waiting', '2026-12-08T09:00:00.000Z', 'Mossad', 'Mossad General'),
    t('busy', 'working', '2026-11-20T00:00:00.000Z'),
    t('asks', 'needs_input', null),
    t('newest', 'waiting', '2026-12-08T11:00:00.000Z'),
  ];

  it('by default lists only live and recent threads, newest first', () => {
    const r = filterThreads(rows, {}, now);
    expect(r.threads.map((x) => x.id)).toEqual(['newest', 'recent', 'busy', 'asks']);
    expect(r.total).toBe(5);
    expect(r.note).toMatch(/all: true/);
  });

  it('filters by project (name or id), status, since, query and limit', () => {
    expect(filterThreads(rows, { project: 'mossad' }, now).threads.map((x) => x.id)).toEqual(['recent']);
    expect(filterThreads(rows, { project: 'p-Mossad' }, now).threads.map((x) => x.id)).toEqual(['recent']);
    expect(filterThreads(rows, { status: 'working' }, now).threads.map((x) => x.id)).toEqual(['busy']);
    expect(filterThreads(rows, { status: ['working', 'needs_input'] }, now).threads.map((x) => x.id)).toEqual(['busy', 'asks']);
    expect(filterThreads(rows, { since: '7d' }, now).threads.map((x) => x.id)).toEqual(['newest', 'recent']);
    expect(filterThreads(rows, { since: '2026-11-15' }, now).threads.map((x) => x.id)).toEqual(['newest', 'recent', 'busy']);
    expect(filterThreads(rows, { query: 'general' }, now).threads.map((x) => x.id)).toEqual(['recent']);
    expect(filterThreads(rows, { all: true, limit: 2 }, now).threads.map((x) => x.id)).toEqual(['newest', 'recent']);
    expect(filterThreads(rows, { all: true }, now).threads).toHaveLength(5);
  });

  it('refuses a since it cannot read', () => {
    expect(() => filterThreads(rows, { since: 'yesterday-ish' }, now)).toThrow(/since/);
  });
});
