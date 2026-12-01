/**
 * Tests that hold the line of ONE voice engine (plan section 8, acceptance tests 2, 3 and 17).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { VoiceSession, MAX_SESSION_MS } from './session.js';
import { sessionTools } from './prompt.js';
import { cardFor } from './prompt/cards.js';
import { emptyUsage, type VoiceControl, type VoiceEvent } from './types.js';
import { NO_CAPS, type VoiceTarget } from './target.js';

const here = path.dirname(new URL(import.meta.url).pathname);

describe('one engine', () => {
  it('session.ts imports nothing from endless/, structured/ or sessions/', () => {
    const src = fs.readFileSync(path.join(here, 'session.ts'), 'utf8');
    const imports = [...src.matchAll(/^import[^;]*from '([^']+)'/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(3);
    for (const i of imports) expect(i).not.toMatch(/endless\/|structured\/|sessions\//);
  });

  it('a target with every capability off gets no send, answer, approve, interrupt, ask or search tool', () => {
    const t: VoiceTarget = {
      kind: 'thread', id: 't', caps: NO_CAPS,
      info: () => ({ label: 'Bare', project: '', status: 'idle', activity: null, task: '', harness: 'x' }),
      context: () => '', status: () => ({}), activity: () => [], pending: () => null,
      subscribe: () => () => {}, send: () => 'started', answer: () => false, interrupt: () => false, record: () => {},
    };
    const names = sessionTools(cardFor(t), t.caps).map((x) => x.name);
    expect(names).toContain('thread_status');
    expect(names).toContain('read_thread');
    expect(names).toContain('send_to_user');
    for (const n of ['send_to_thread', 'answer_card', 'approve_tool', 'stop_thread', 'look_up', 'search_memory', 'start_work']) expect(names).not.toContain(n);
    let listener: (e: VoiceEvent) => void = () => {};
    const results: unknown[] = [];
    const control: VoiceControl = { on: (l) => { listener = l; }, settle: async () => {}, toolResult: (_id, o) => { results.push(o); }, say: () => {}, interrupt: () => {}, close: async () => emptyUsage(), update: () => {} };
    const s = new VoiceSession({ id: 's', control, target: t, onState: () => {}, onEnd: () => {} });
    listener({ type: 'tool_call', id: 'c', name: 'send_to_thread', args: { text: 'x' } });
    return new Promise<void>((r) => setTimeout(r, 10)).then(async () => {
      expect(results[0]).toEqual({ error: 'unknown tool' });
      await s.end('user');
    });
  });

  it('DV-7: a session may last 55 minutes', () => {
    expect(MAX_SESSION_MS).toBe(55 * 60_000);
  });
});
