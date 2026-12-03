import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { EventLog } from './event-log.js';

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
});
