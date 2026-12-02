// The viewer's adapter for the one chat body (ChatBody): the share state becomes a ChatBodySource.
import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { ConvItem } from '../api/types';
import { shareChatSource, useShareChatSource } from './useShareChatSource';

let seq = 0;
const at = (payload: unknown) => { seq += 1; return { id: String(seq), seq, kind: 'event', at: '2026-12-02T00:00:00Z', payload }; };
const user = (text: string, viewerName?: string) => at({ type: 'user', ...(viewerName ? { meta: { source: 'viewer', viewerName } } : {}), message: { role: 'user', content: viewerName ? `[Shared viewer ${viewerName}] ${text}` : text } });
const assistant = (text: string) => at({ type: 'assistant', uuid: `s-${seq + 1}`, message: { role: 'assistant', content: [{ type: 'text', text }] } });

const senderOf = (n: string | null) => (n === 'Ana' ? null : { name: n ?? 'David', color: n ? 'rgb(255, 136, 0)' : 'rgb(0, 144, 255)' });

describe('shareChatSource', () => {
  it('folds the journal window with the owner fold, and names each human message', () => {
    const out = shareChatSource({ items: [user('hi'), user('from me', 'Ana'), user('from Bo', 'Bo'), assistant('Hello.')], busy: false, connected: true }, senderOf);
    const users = out.source.items.filter((i) => i.kind === 'user');
    expect(users.map((u) => [u.source, u.viewerName ?? null, u.text])).toEqual([
      ['viewer', 'David', 'hi'], ['user', null, 'from me'], ['viewer', 'Bo', 'from Bo'],
    ]);
    expect(out.colors.get('Bo')).toBe('rgb(255, 136, 0)');
    expect(out.source.items.at(-1)).toMatchObject({ kind: 'assistant', text: 'Hello.' });
  });

  it('busy and connected pass through; no paging unless the share gives it (share/older.ts)', () => {
    const out = shareChatSource({ items: [], busy: true, connected: false }, senderOf);
    expect(out.source).toMatchObject({ busy: true, connected: false, compacting: false, apiRetry: null });
    expect(out.source.paging).toBeUndefined();
  });

  it('the seam for live text: streaming items go after the finished ones', () => {
    const live: ConvItem = { kind: 'assistant', text: 'typing…', uuid: 'live-b1' };
    const out = shareChatSource({ items: [assistant('Done.')], busy: true, connected: true, streaming: [live] }, senderOf);
    expect(out.source.items.at(-1)).toBe(live);
  });
});

// The state frame on the viewer (one renderer, 2026-12-02): the owner's compaction bar, API-retry row, and
// read-only notices for a waiting question and a signed-out login.
describe('shareChatSource with the thread state', () => {
  const idle = { compacting: false, retry: null, signedOut: false, question: false };
  const ask = (id: string) => at({ type: 'assistant', uuid: `q-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [{ question: 'Ship it?', header: 'Release', options: [{ label: 'Yes' }, { label: 'No' }] }] } }] } });
  const answered = (id: string) => at({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Your questions have been answered: "Ship it?"="Yes". You can now continue with these answers in mind.' }] } });

  it('compaction and API retry come from the frame, in the owner\'s shapes', () => {
    const out = shareChatSource({ items: [], busy: true, connected: true, thread: { ...idle, compacting: true, retry: { attempt: 2, max: 10, status: 529 } } }, senderOf);
    expect(out.source.compacting).toBe(true);
    expect(out.source.apiRetry).toEqual({ attempt: 2, maxRetries: 10, errorStatus: 529 });
  });

  it('a waiting question: its questions from the last unanswered AskUserQuestion; the Working row gives way to it, the turn still runs', () => {
    const out = shareChatSource({ items: [ask('q1'), answered('q1'), ask('q2')], busy: true, connected: true, thread: { ...idle, question: true } }, senderOf);
    expect(out.question?.map((q) => q.question)).toEqual(['Ship it?']);
    expect(out.source.busy).toBe(false);
    expect(out.turnRunning).toBe(true);
    // Answered: no question, even with a stale flag.
    expect(shareChatSource({ items: [ask('q1'), answered('q1')], busy: true, connected: true, thread: { ...idle, question: true } }, senderOf).question).toEqual([]);
    // No flag: no question (a pending tool call is just a call that runs).
    expect(shareChatSource({ items: [ask('q2')], busy: true, connected: true, thread: idle }, senderOf).question).toBeNull();
  });

  it('signed out: the failed result is the login item, and the CLI\'s login-error prose is hidden', () => {
    const items = [
      user('hi'),
      at({ type: 'assistant', uuid: 'syn', message: { role: 'assistant', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } }),
      at({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }),
    ];
    const out = shareChatSource({ items, busy: false, connected: true, thread: { ...idle, signedOut: true } }, senderOf);
    expect(out.loginItem).toMatchObject({ kind: 'result', isError: true });
    expect([...out.hidden].map((i) => i.text)).toEqual(['Not logged in · Please run /login']);
    const before = shareChatSource({ items, busy: false, connected: true, thread: idle }, senderOf);
    expect(before.loginItem).toBeNull();
    expect(before.hidden.size).toBe(0);
  });
});

describe('useShareChatSource', () => {
  it('keeps the same items array while only senderOf (a new function each render) changes', () => {
    const items = [user('hi'), assistant('Hello.')];
    const { result, rerender } = renderHook(({ s }) => useShareChatSource({ items, busy: false, connected: true }, s), { initialProps: { s: senderOf } });
    const first = result.current.source.items;
    rerender({ s: (n: string | null) => senderOf(n) });
    expect(result.current.source.items).toBe(first);
  });
});
