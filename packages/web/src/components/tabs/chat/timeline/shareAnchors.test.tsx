// Presence anchors on the owner's Pretty chat (share a thread live, 2026-12-01): every drawn unit
// carries `data-share-item`, the journal seqs it draws. A viewer's item id is String(seq) of the same
// journal item (packages/core/src/share/content.ts), so a viewer's pointer finds the same message here.
import { render, cleanup } from '@testing-library/react';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { MessageScroller } from '@shadcn/react/message-scroller';
import type { ConvItem } from '../../../../api/types';
import { renderTimeline } from './renderTimeline';
import { shareItemAttr } from './shareAnchor';

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
  Element.prototype.scrollTo = Element.prototype.scrollTo || (() => {});
});
afterEach(() => cleanup());

function View({ items }: { items: ConvItem[] }) {
  return (
    <MessageScroller.Provider>
      <MessageScroller.Root>
        <MessageScroller.Viewport>
          <MessageScroller.Content>{renderTimeline(items, () => {}, new Set())}</MessageScroller.Content>
        </MessageScroller.Viewport>
      </MessageScroller.Root>
    </MessageScroller.Provider>
  );
}

describe('shareItemAttr', () => {
  it('lists the distinct seqs of the items, in order; none without a seq', () => {
    expect(shareItemAttr([{ kind: 'tool', seq: 12 }, { kind: 'tool-result', seq: 13 }, { kind: 'tool', seq: 12 }])).toEqual({ 'data-share-item': '12 13' });
    expect(shareItemAttr([{ kind: 'user', text: 'local' }])).toEqual({});
  });
});

describe('the owner timeline carries the share item ids', () => {
  it('a user bubble, the prose and a tool call each map to their journal item', () => {
    const items: ConvItem[] = [
      { kind: 'user', text: 'please run the tests', seq: 4, uuid: 'u4' },
      { kind: 'assistant', text: 'Running them now.', seq: 5, uuid: 'a5' },
      { kind: 'tool', toolId: 'sa-1', toolName: 'Bash', toolInput: '{"command":"npm test"}', seq: 6 },
      { kind: 'tool-result', toolId: 'sa-1', text: 'ok', seq: 7 },
      { kind: 'user', text: 'local, not sent yet' },
    ];
    const { container } = render(<View items={items} />);
    const el = (id: string) => container.querySelector(`[data-share-item~="${id}"]`);
    expect(el('4')?.textContent).toContain('please run the tests');
    expect(el('5')?.textContent).toContain('Running them now.');
    // The tool call and its result: the strip that folds them, and the row itself when it is drawn.
    expect(el('6')?.getAttribute('data-share-item')).toBe('6 7');
    expect(el('7')).toBe(el('6'));
    // A bubble with no seq (not in the journal yet) is no anchor.
    const all = Array.from(container.querySelectorAll('[data-share-item]')).map((e) => e.textContent ?? '');
    expect(all.some((t) => t.includes('local, not sent yet'))).toBe(false);
  });
});
