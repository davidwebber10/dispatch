// One renderer, proved (owner 2026-12-02: "so there's just one source for it"). The same journal window goes
// through the owner's adapter (each journal item through the owner's fold, as ChatView's journal frame does,
// into ChatBody) and through the viewer page (PrettyView → useShareChatSource → ChatBody). The rows must be the
// same DOM, but for the documented differences:
//   P  the turn footer's cost and tokens (the daemon never sends them to a viewer);
//   C  the owner's controls: the interactive question card (the viewer's is read-only), the signed-out card
//      (the viewer's is a read-only notice), "View file", the older-pages controls ("Start of the thread");
//      the scroller's label and class (the viewer's is the presence container).
// ChatView.body.test.tsx proves ChatView draws exactly ChatBody's owner DOM; this file proves the viewer's.
import { render, cleanup } from '@testing-library/react';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import type { ConvItem } from '../api/types';
import { itemsFromEvent } from '../lib/convFold';
import { ChatBody, type ChatBodySource } from '../components/tabs/chat/ChatBody';
import { ShareNameRows } from './ViewerBubble';
import { PrettyView } from './PrettyView';
import type { ThreadState } from './state';

vi.mock('../stores/settings', () => import('./viewerShims/settings'));
vi.mock('../stores/navigation', () => import('./viewerShims/navigation'));
vi.mock('../stores/osConnections', () => import('./viewerShims/osConnections'));
vi.mock('../stores/spinnerWords', () => import('./viewerShims/spinnerWords'));
vi.mock('../components/endless/ClaudeLogin', () => import('./viewerShims/ClaudeLogin'));
vi.mock('../components/share/useViewerColor', () => import('./viewerShims/useViewerColor'));
vi.mock('../components/tabs/chat/timeline/InboxSentCard', () => import('./viewerShims/InboxSentCard'));
vi.mock('../lib/spinnerWords', async (orig) => ({ ...(await orig<object>()), pickWord: () => 'Working' }));

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
  Element.prototype.scrollTo = Element.prototype.scrollTo || (() => {});
});
afterEach(() => { cleanup(); });

let seq = 0;
const at = (payload: unknown) => { seq += 1; return { id: String(seq), seq, kind: 'event', at: '2026-12-02T00:00:00Z', payload }; };
const user = (text: string) => at({ type: 'user', uuid: `ou-${seq + 1}`, message: { role: 'user', content: text } });
const assistant = (content: unknown[]) => at({ type: 'assistant', uuid: `op-${seq + 1}`, message: { role: 'assistant', content } });
const results = (rs: { id: string; text: string }[]) => at({ type: 'user', message: { role: 'user', content: rs.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: [{ type: 'text', text: r.text }] })) } });

function fixture() {
  return [
    user('Please look at the build'),
    assistant([
      { type: 'thinking', thinking: 'Start with the build.' },
      { type: 'text', text: 'Looking now. **First** the build:' },
      { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm run build', description: 'Build the web app' } },
      { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'src/a.ts' } },
      { type: 'tool_use', id: 'r2', name: 'Read', input: { file_path: 'src/b.ts' } },
    ]),
    results([{ id: 'b1', text: 'built\nok' }, { id: 'r1', text: 'a' }, { id: 'r2', text: 'b' }]),
    assistant([{ type: 'text', text: 'Done.\n\n```ts\nconst x = 1;\n```' }]),
    at({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5900, num_turns: 1, total_cost_usd: 1.25, usage: { input_tokens: 500, output_tokens: 101 } }),
    user('and the tests'),
  ];
}

const IDLE: ThreadState = { compacting: false, retry: null, signedOut: false, question: false };

/** The owner's page: the owner's fold of each journal item, into ChatBody, with the name rows a shared thread has. */
function Owner({ raw, busy, thread }: { raw: ReturnType<typeof at>[]; busy: boolean; thread: ThreadState }) {
  const items: ConvItem[] = raw.flatMap((r) => itemsFromEvent(r.payload, undefined, r.seq));
  const source: ChatBodySource = {
    items, busy, compacting: thread.compacting, connected: true,
    apiRetry: thread.retry ? { attempt: thread.retry.attempt, maxRetries: thread.retry.max, errorStatus: thread.retry.status } : null,
  };
  return (
    <ShareNameRows.Provider value={{ youColor: 'var(--color-accent)' }}>
      <div className="chat-scope"><ChatBody scopeId="t" source={source} ext={{ turnRunning: busy }} /></div>
    </ShareNameRows.Provider>
  );
}

/** The rows of the body: each child of the scroller's Content, with the P differences taken out. */
function rows(container: HTMLElement): string[] {
  const content = container.querySelector('[role="log"]')!;
  return Array.from(content.children)
    .filter((c) => !c.hasAttribute('data-message-scroller-spacer'))
    .map((c) => c.outerHTML.replace(/\$[\d.]+ · /g, '').replace(/[\d,]+ tok · /g, '').replace(/:r[0-9a-z]+:/g, ':id:'));
}

function both(busy: boolean, thread: ThreadState) {
  const raw = fixture(); // one window for both pages (the same seqs, so the same anchors)
  const o = render(<Owner raw={raw} busy={busy} thread={thread} />);
  const owner = rows(o.container);
  o.unmount();
  const v = render(<PrettyView items={raw} busy={busy} thread={thread} />);
  const viewer = rows(v.container);
  v.unmount();
  return { owner, viewer };
}

describe('the owner and the viewer draw the same rows', () => {
  const cases: [string, boolean, ThreadState][] = [
    ['idle', false, IDLE],
    ['busy: the Working row', true, IDLE],
    ['compacting: the bar, no Working row', true, { ...IDLE, compacting: true }],
    ['an API retry: the retry row', true, { ...IDLE, retry: { attempt: 3, max: 10, status: 529 } }],
  ];
  for (const [name, busy, thread] of cases) {
    it(name, () => {
      const { owner, viewer } = both(busy, thread);
      expect(viewer.length).toBeGreaterThan(3);
      expect(viewer).toEqual(owner);
    });
  }

  it('the only text difference in a finished turn is the footer\'s cost and tokens (P)', () => {
    const raw = fixture();
    const o = render(<Owner raw={raw} busy={false} thread={IDLE} />);
    const ownerText = o.container.querySelector('[role="log"]')!.textContent!;
    o.unmount();
    const v = render(<PrettyView items={raw} busy={false} thread={IDLE} />);
    const viewerText = v.container.querySelector('[role="log"]')!.textContent!;
    expect(ownerText).toContain('$1.25 · 601 tok · ');
    expect(viewerText).toBe(ownerText.replace('$1.25 · 601 tok · ', ''));
  });

  it('the scroller differs only in its label and class (C: the viewer\'s is the presence container)', () => {
    const o = render(<Owner raw={fixture()} busy={false} thread={IDLE} />);
    const ownerRegion = o.container.querySelector('[role="region"]')!;
    const ownerAttrs = { label: ownerRegion.getAttribute('aria-label'), cls: ownerRegion.className, style: ownerRegion.getAttribute('style') };
    o.unmount();
    const v = render(<PrettyView items={fixture()} busy={false} thread={IDLE} />);
    const region = v.container.querySelector('[role="region"]')!;
    expect(ownerAttrs).toEqual({ label: 'Messages', cls: '', style: region.getAttribute('style') });
    expect(region.getAttribute('aria-label')).toBe('Shared thread');
    expect(region.className).toBe('share-scroll');
  });
});
