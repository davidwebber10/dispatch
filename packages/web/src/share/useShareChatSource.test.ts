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

  it('busy and connected pass through; no paging (the viewer gets a bounded snapshot)', () => {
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

describe('useShareChatSource', () => {
  it('keeps the same items array while only senderOf (a new function each render) changes', () => {
    const items = [user('hi'), assistant('Hello.')];
    const { result, rerender } = renderHook(({ s }) => useShareChatSource({ items, busy: false, connected: true }, s), { initialProps: { s: senderOf } });
    const first = result.current.source.items;
    rerender({ s: (n: string | null) => senderOf(n) });
    expect(result.current.source.items).toBe(first);
  });
});
