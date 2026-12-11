import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { EventLog, logQueries } from './event-log.js';

const T = { id: 't1', label: 'Thread one', harness: 'claude-code', createdAt: '2026-12-01T09:00:00Z' };

/** The event log file itself (memory/event-log.ts): what goes in, and what never does. */
describe('event log', () => {
  let tmp: string;
  let log: EventLog;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evlog-')); log = new EventLog(path.join(tmp, 'log')); });
  afterEach(() => { log.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('a Dispatch key in a tool result is redacted before it is stored: not in the file, not in the WAL, not in the index', () => {
    const key = `dtk_${'A1b2C3d4E5'.repeat(4)}xyz`;
    expect(key).toHaveLength(47);
    const env = `HOME=/Users/x\nDISPATCH_AUTH=${key}\nPATH=/bin`;
    log.append('A', T, [
      { kind: 'tool_call', toolName: 'Bash', callId: 'c1', text: '{"command":"env"}' },
      { kind: 'tool_result', callId: 'c1', text: env },
      // A key at the edge of a cut: the redaction comes before the cut, so no half key stays.
      { kind: 'tool_result', callId: 'c1', text: `${'x'.repeat(15_990)}${key}${'y'.repeat(20_000)}` },
    ]);
    const stored = log.read('A', 't1', 1, 3).events;
    expect(stored[1].text).toContain('DISPATCH_AUTH=dtk_[redacted]');
    expect(stored[2].text).not.toMatch(/dtk_[A-Za-z0-9]{8}/);
    expect(log.search('A', 'A1b2C3d4E5')).toEqual([]);
    log.close();
    const raw = new Database(log.pathOf('A'), { readonly: true });
    const hexKey = Buffer.from(key, 'utf8').toString('hex').toUpperCase();
    const hexes = raw.prepare('SELECT hex(text) AS h FROM events').pluck().all() as string[];
    expect(hexes.some((h) => h.includes(hexKey))).toBe(false);
    expect(raw.prepare('SELECT COUNT(*) FROM events WHERE instr(text, ?) > 0').pluck().get(key)).toBe(0);
    raw.close();
    for (const f of [log.pathOf('A'), `${log.pathOf('A')}-wal`]) {
      if (!fs.existsSync(f)) continue;
      const bytes = fs.readFileSync(f);
      expect(bytes.includes(Buffer.from(key)), f).toBe(false);
      expect(bytes.includes(Buffer.from(key.slice(4, 30))), f).toBe(false);
    }
  });

  it('a revealed Inbox secret (the inbox_secret tool result) is never stored: the call by id, by name, and in any MCP-prefixed form', () => {
    const value = 'sk-live-zorblaxquuxfrobnicate9182';
    log.append('A', T, [
      { kind: 'tool_call', toolName: 'mcp__plugin-previews__inbox_secret', callId: 'c1', text: '{"key":"k","reveal":true}' },
      { kind: 'tool_result', callId: 'c1', text: value },
      { kind: 'tool_result', toolName: 'inbox_secret', callId: 'c2', text: value },
      { kind: 'tool_result', toolName: 'plugin-previews.inbox_secret', text: value },
      { kind: 'tool_call', toolName: 'Bash', callId: 'c3', text: '{"command":"ls"}' },
      { kind: 'tool_result', callId: 'c3', text: 'kept as is' },
    ]);
    // The call lands in an earlier chunk: its result still finds the name by the id.
    log.append('A', T, [{ kind: 'tool_call', toolName: 'mcp__plugin-previews__inbox_secret', callId: 'c4', text: '{}' }]);
    log.append('A', T, [{ kind: 'tool_result', callId: 'c4', text: value }]);
    const stored = log.read('A', 't1', 1, 20).events;
    for (const i of [1, 2, 3, 7]) expect(stored[i].text).toBe('[the secret value is not kept in memory]');
    expect(stored[5].text).toBe('kept as is');
    expect(log.search('A', 'zorblaxquuxfrobnicate9182')).toEqual([]);
    log.close();
    for (const f of [log.pathOf('A'), `${log.pathOf('A')}-wal`]) {
      if (!fs.existsSync(f)) continue;
      expect(fs.readFileSync(f).includes(Buffer.from(value)), f).toBe(false);
    }
  });

  it('erasing a thread leaves none of its words in the file, the WAL or the full-text index', () => {
    const word = 'zanzibarquokka';
    log.append('A', T, [{ kind: 'user', text: `the ${word} plan` }, { kind: 'assistant', text: `noted: ${word} ${'pad '.repeat(500)}` }]);
    log.append('A', { ...T, id: 't2' }, [{ kind: 'user', text: 'another thread stays' }]);
    expect(log.threadEvents('t1')).toBe(2);
    expect(log.search('A', word)).toHaveLength(2);
    expect(log.eraseThread('A', 't1')).toBe(2);
    expect(log.threadEvents('t1')).toBe(0);
    expect(log.search('A', word)).toEqual([]);
    log.close();
    for (const f of [log.pathOf('A'), `${log.pathOf('A')}-wal`]) {
      if (!fs.existsSync(f)) continue;
      expect(fs.readFileSync(f).includes(Buffer.from(word)), f).toBe(false);
    }
    const raw = new Database(log.pathOf('A'), { readonly: true });
    expect(raw.pragma('secure_delete', { simple: true })).toBeDefined();
    expect(raw.prepare('SELECT COUNT(*) FROM events').pluck().get()).toBe(1);
    raw.close();
  });

  it('after a thread is erased its numbers go on from the highest it used: an old cite never points at a new event', () => {
    log.append('A', T, [{ kind: 'user', text: 'one' }, { kind: 'assistant', text: 'two' }, { kind: 'user', text: 'three' }]);
    expect(log.holds('A', 't1', 1, 3)).toBe(true);
    log.eraseThread('A', 't1');
    log.append('A', T, [{ kind: 'user', text: 'after the erase' }]);
    expect(log.read('A', 't1', 1, 100).events.map((e) => [e.ord, e.text])).toEqual([[4, 'after the erase']]);
    expect(log.holds('A', 't1', 1, 3)).toBe(false);
    expect(log.holds('A', 't1', 1, 1)).toBe(false);
    // And it keeps going after another erase, and after the file is reopened.
    log.eraseThread('A', 't1');
    log.close();
    log.append('A', T, [{ kind: 'user', text: 'again' }]);
    expect(log.read('A', 't1', 1, 100).events.map((e) => e.ord)).toEqual([5]);
  });
  it('a question in plain words finds an event that holds most of its words; events with every word come first', () => {
    log.append('A', T, [
      { kind: 'user', text: 'The isolated daemon listens on port 3997.', at: '2026-12-01T09:00:00Z' },
      { kind: 'assistant', text: 'We picked port 3997 for the isolated test daemon.', at: '2026-12-01T09:01:00Z' },
      { kind: 'assistant', text: 'Unrelated words.', at: '2026-12-01T09:02:00Z' },
    ]);
    // "which" and "did we" are not in any event: the strict query finds nothing, the wide one finds both.
    const hits = log.search('A', 'which port did we pick for the isolated test daemon?');
    expect(hits.map((h) => h.ord)).toEqual([2, 1]);
    expect(log.search('A', 'which did')).toEqual([]); // stop words alone: no wide query, the strict one finds nothing
  });

  it('a recent event ranks a little above an older one of the same match', () => {
    const old = { ...T, id: 'old' };
    const now = Date.parse('2026-12-10T00:00:00Z');
    log.append('A', old, [{ kind: 'user', text: 'the deploy key rotation plan', at: '2026-06-01T00:00:00Z' }]);
    log.append('A', T, [{ kind: 'user', text: 'the deploy key rotation plan', at: '2026-12-09T00:00:00Z' }]);
    expect(log.search('A', 'deploy key rotation', 20, { now }).map((h) => h.thread)).toEqual(['t1', 'old']);
  });

  it('size: the bytes on disk, the events, the oldest event and the characters of tool results', () => {
    log.append('A', T, [
      { kind: 'user', text: 'abcd', at: '2026-12-02T00:00:00Z' },
      { kind: 'tool_result', text: 'x'.repeat(96), at: '2026-12-01T00:00:00Z' },
    ]);
    const z = log.size('A')!;
    expect(z).toMatchObject({ events: 2, oldest: '2026-12-01T00:00:00Z', toolResultChars: 96, textChars: 100 });
    expect(z.bytes).toBeGreaterThan(0);
    expect(log.size('nope')).toBeNull();
    // Kept until the file changes: a new event is counted at once.
    expect(log.size('A')).toBe(z);
    log.append('A', T, [{ kind: 'tool_result', text: 'yy', at: '2026-12-03T00:00:00Z' }]);
    expect(log.size('A')).toMatchObject({ events: 3, toolResultChars: 98 });
  });

  it('search terms: 3 characters or more are prefixes, 2 are exact, 1 is left out; the wide query takes at most 8 words (security review: no search holds the daemon)', () => {
    expect(logQueries('al be ga de ep ze th ka la si om de st se er co')).toEqual({ all: '"al" "be" "ga" "de" "ep" "ze" "th" "ka" "la" "si" "om" "de" "st" "se" "er" "co"', any: null });
    expect(logQueries('a b c d')).toEqual({ all: '"a" "b" "c" "d"', any: null });
    expect(logQueries('a deploy of v2')?.all).toBe('"deploy"* "of" "v2"');
    expect(logQueries('one two three four five six seven eight nine ten eleven')!.any!.split(' OR ')).toHaveLength(8);
  });
});
