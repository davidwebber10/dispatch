import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readClaudeTail } from './pty-claude.js';

function line(model: string, output: number) {
  return JSON.stringify({
    type: 'assistant',
    message: {
      model,
      content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name: 'Read' }],
      usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 },
    },
  });
}

describe('readClaudeTail', () => {
  let dir: string, file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-claude-'));
    file = path.join(dir, 's.jsonl');
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('sums only the bytes after the offset', () => {
    fs.writeFileSync(file, line('claude-opus-5', 20) + '\n');
    const first = readClaudeTail(file, 0)!;
    expect(first.output).toBe(20);
    expect(first.messages).toBe(1);
    expect(first.toolCalls).toBe(1);
    expect(first.model).toBe('claude-opus-5');

    fs.appendFileSync(file, line('claude-opus-5', 7) + '\n');
    const second = readClaudeTail(file, first.nextOffset)!;
    expect(second.output).toBe(7);      // NOT 27 — the first message is behind the offset
    expect(second.messages).toBe(1);
    expect(second.nextOffset).toBe(fs.statSync(file).size);
  });

  it('reports zero usage and an advanced offset when nothing new arrived', () => {
    fs.writeFileSync(file, line('claude-opus-5', 20) + '\n');
    const first = readClaudeTail(file, 0)!;
    const again = readClaudeTail(file, first.nextOffset)!;
    expect(again.output).toBe(0);
    expect(again.messages).toBe(0);
    expect(again.nextOffset).toBe(first.nextOffset);
  });

  // Compaction guard: a file shorter than the cursor means something rewrote it.
  // Reading from a stale offset would return garbage, so re-read from the start.
  it('re-reads from zero when the file is shorter than the offset', () => {
    fs.writeFileSync(file, line('claude-opus-5', 20) + '\n');
    const r = readClaudeTail(file, 999999)!;
    expect(r.output).toBe(20);
  });

  it('returns null for a missing file', () => {
    expect(readClaudeTail(path.join(dir, 'nope.jsonl'), 0)).toBeNull();
  });

  it('ignores malformed lines without throwing', () => {
    fs.writeFileSync(file, 'not json\n' + line('claude-opus-5', 5) + '\n\n');
    const r = readClaudeTail(file, 0)!;
    expect(r.output).toBe(5);
  });

  it('gives one named tool measurement for each tool_use block, and the usage measurement holds no tool count', () => {
    fs.writeFileSync(file, JSON.stringify({
      type: 'assistant', uuid: 'u1',
      message: {
        id: 'msg_1', model: 'claude-opus-5',
        content: [
          { type: 'text', text: 'private words' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/private/path' } },
          { type: 'tool_use', id: 'toolu_2', name: 'mcp__dispatch__report_status', input: { summary: 'private words' } },
        ],
        usage: { input_tokens: 10, output_tokens: 20 },
      },
    }) + '\n');
    const r = readClaudeTail(file, 0)!;
    expect(r.toolCalls).toBe(2);
    expect(r.messages).toBe(1);
    const usage = r.measurements.filter((m) => (m.kind ?? 'usage') === 'usage');
    expect(usage.map((m) => [m.eventId, m.toolCalls ?? 0, m.output])).toEqual([['msg_1', 0, 20]]);
    const tools = r.measurements.filter((m) => m.kind === 'tool');
    expect(tools.map((m) => [m.eventId, m.toolName, m.toolCalls, m.source, m.input + m.output])).toEqual([
      ['toolu_1', 'Read', 1, 'pty', 0], ['toolu_2', 'mcp__dispatch__report_status', 1, 'pty', 0],
    ]);
    expect(JSON.stringify(r.measurements)).not.toMatch(/private/);
  });

  /*
   * A terminal thread writes one line for each compaction of its context. The shape is from real
   * transcripts (121 lines seen; `trigger` is `auto` or `manual`).
   */
  const compactLine = (uuid: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({
    type: 'system', subtype: 'compact_boundary', ...(uuid === undefined ? {} : { uuid }), timestamp: '2026-11-28T10:00:00.000Z',
    isSidechain: false, sessionId: 'sess-1', content: 'private summary words',
    compactMetadata: { trigger: 'auto', preTokens: 230627, postTokens: 18715, durationMs: 57804 }, ...extra,
  });

  it('a tool_use block whose name is free text gives a tool measurement with no name: the call is still counted', () => {
    const content = [
      { type: 'tool_use', id: 'tu1', name: 'cat /Users/me/secret/.env', input: {} },
      { type: 'tool_use', id: 'tu2', name: 'Read /Users/me/private/notes.md', input: {} },
      { type: 'tool_use', id: 'tu3', name: `a${'b'.repeat(128)}`, input: {} },
      { type: 'tool_use', id: 'tu4', name: 'mcp__dispatch__report_status', input: {} },
    ];
    fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-opus-5', content, usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n');
    const tail = readClaudeTail(file, 0)!;
    expect(tail.toolCalls).toBe(4);
    expect(tail.measurements.filter((m) => m.kind === 'tool').map((m) => [m.eventId, m.toolCalls, m.toolName]))
      .toEqual([['tu1', 1, undefined], ['tu2', 1, undefined], ['tu3', 1, undefined], ['tu4', 1, 'mcp__dispatch__report_status']]);
    expect(JSON.stringify(tail.measurements)).not.toMatch(/Users|secret|private/);
  });

  it('gives one compaction measurement for a compact_boundary line: no tokens, the uuid as its id, nothing of its text', () => {
    fs.writeFileSync(file, compactLine('7d1c9a52-0000-4000-8000-00000000c0de') + '\n');
    const r = readClaudeTail(file, 0)!;
    expect(r.measurements).toEqual([{
      input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: '',
      eventId: 'compaction:7d1c9a52-0000-4000-8000-00000000c0de', source: 'pty', kind: 'compaction', coverage: 'reported',
    }]);
    // A compaction is not a message, not a tool call and not tokens.
    expect([r.messages, r.toolCalls, r.input + r.output + r.cacheRead + r.cacheCreate, r.model, r.incomplete]).toEqual([0, 0, 0, '', false]);
    expect(r.nextOffset).toBe(fs.statSync(file).size);
    expect(JSON.stringify(r)).not.toMatch(/private|230627|18715|57804|auto|sess-1/);
  });

  it('a manual compaction is a compaction too, and each line has its own id', () => {
    fs.writeFileSync(file, compactLine('u-1') + '\n' + line('claude-opus-5', 20) + '\n' + compactLine('u-2', { compactMetadata: { trigger: 'manual', preTokens: 9, postTokens: 1 } }) + '\n');
    const r = readClaudeTail(file, 0)!;
    expect(r.measurements.filter((m) => m.kind === 'compaction').map((m) => m.eventId)).toEqual(['compaction:u-1', 'compaction:u-2']);
    expect([r.messages, r.toolCalls, r.output]).toEqual([1, 1, 20]); // the assistant line between them, as before
  });

  it('the same compact_boundary line read again gives the same id', () => {
    fs.writeFileSync(file, compactLine('u-1') + '\n');
    expect(readClaudeTail(file, 0)!.measurements).toEqual(readClaudeTail(file, 0)!.measurements);
    expect(readClaudeTail(file, 0)!.measurements[0].eventId).toBe('compaction:u-1');
    // Behind the cursor it is not read again.
    expect(readClaudeTail(file, fs.statSync(file).size)!.measurements).toEqual([]);
  });

  it('skips a compact_boundary line that has no uuid: it cannot be known again on a second read', () => {
    fs.writeFileSync(file, [compactLine(undefined), compactLine(''), compactLine(42), compactLine(null)].join('\n') + '\n');
    const r = readClaudeTail(file, 0)!;
    expect(r.measurements).toEqual([]);
    expect(r.incomplete).toBe(false);
    expect(r.nextOffset).toBe(fs.statSync(file).size);
  });

  it('gives no compaction for another system line, or for a line of another type with that subtype', () => {
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'system', subtype: 'local_command', uuid: 'u-1', content: '/compact' }),
      JSON.stringify({ type: 'system', subtype: 'status', uuid: 'u-2', status: 'compacting' }),
      JSON.stringify({ type: 'user', subtype: 'compact_boundary', uuid: 'u-3', message: { role: 'user', content: 'x' } }),
      JSON.stringify({ type: 'summary', summary: 'private summary words', leafUuid: 'u-4' }),
    ].join('\n') + '\n');
    expect(readClaudeTail(file, 0)!.measurements).toEqual([]);
  });
});
