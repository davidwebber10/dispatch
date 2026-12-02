// Shared open state (owner 2026-12-01: "if someone opens a tool call it should open it for everyone right?").
// A tool call, a same-tool group or a step fold that one person opens or closes opens or closes on every
// page: the owner's chat and each viewer page. These tests drive the viewer page (scope '') and the
// owner's walk (scope = the thread id) through the module the socket hooks use.
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { MessageScroller } from '@shadcn/react/message-scroller';
import type { ConvItem } from '../api/types';
import { renderTimeline } from '../components/tabs/chat/timeline';
import { ToolCallsScope } from '../lib/toolCallsMode';
import { PrettyView } from './PrettyView';
import { timelineOf } from './items';
import { startOpenSync, receiveOpen, receiveOpens, userToggled, seedFor, keepScroll, OPEN_KEY_ATTR } from './openSync';

vi.mock('../stores/settings', () => import('./viewerShims/settings'));
vi.mock('../stores/navigation', () => import('./viewerShims/navigation'));
vi.mock('../stores/osConnections', () => import('./viewerShims/osConnections'));
vi.mock('../stores/spinnerWords', () => import('./viewerShims/spinnerWords'));
vi.mock('../components/endless/ClaudeLogin', () => import('./viewerShims/ClaudeLogin'));
vi.mock('../components/share/useViewerColor', () => import('./viewerShims/useViewerColor'));
vi.mock('../components/tabs/chat/timeline/InboxSentCard', () => import('./viewerShims/InboxSentCard'));

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
  Element.prototype.scrollTo = Element.prototype.scrollTo || (() => {});
});
const stops: (() => void)[] = [];
afterEach(() => { cleanup(); for (const s of stops.splice(0)) s(); vi.restoreAllMocks(); });

let seq = 0;
const at = (payload: unknown) => { seq += 1; return { id: String(seq), seq, kind: 'event', at: '2026-12-01T00:00:00Z', payload }; };
const user = (text: string) => at({ type: 'user', message: { role: 'user', content: text } });
const assistant = (content: unknown[]) => at({ type: 'assistant', uuid: `os-${seq + 1}`, message: { role: 'assistant', content } });
const results = (rs: { id: string; text: string }[]) => at({ type: 'user', message: { role: 'user', content: rs.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: [{ type: 'text', text: r.text }] })) } });

function transcript(tag: string) {
  return [
    user('Please look at the build'),
    assistant([
      { type: 'text', text: 'Looking now.' },
      { type: 'tool_use', id: `${tag}-b1`, name: 'Bash', input: { command: 'npm run build', description: 'Build the web app' } },
      { type: 'tool_use', id: `${tag}-r1`, name: 'Read', input: { file_path: 'src/a.ts' } },
      { type: 'tool_use', id: `${tag}-r2`, name: 'Read', input: { file_path: 'src/b.ts' } },
    ]),
    results([{ id: `${tag}-b1`, text: 'built\nok' }, { id: `${tag}-r1`, text: 'a' }, { id: `${tag}-r2`, text: 'b' }]),
    assistant([{ type: 'text', text: 'Done.' }]),
  ];
}

function start(scope: string) {
  const sent: unknown[] = [];
  stops.push(startOpenSync(scope, (f) => { sent.push(f); }));
  return sent;
}

const foldOpen = () => screen.getByTestId('activity-fold').dataset.open === 'true' || screen.getByTestId('activity-fold-row').getAttribute('aria-expanded') === 'true';
const bashRow = () => within(screen.getByTestId('activity-fold')).getAllByTestId('tool-row').find((r) => r.textContent?.includes('npm run build'))!;

describe('the viewer page', () => {
  it('a toggle of the fold, a tool call and a group goes out as { t: open, key, open }', () => {
    const sent = start('');
    render(<PrettyView items={transcript('v1')} busy={false} />);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    expect(sent).toEqual([{ t: 'open', key: 'fold:v1-b1', open: true }]);
    fireEvent.click(bashRow());
    expect(sent.at(-1)).toEqual({ t: 'open', key: 'tool:v1-b1', open: true });
    fireEvent.click(screen.getByTestId('tool-group-row'));
    expect((sent.at(-1) as { key: string }).key).toBe('group:v1-r1');
  });

  it('a remote toggle opens and closes the fold and the tool call; a set applies too', () => {
    start('');
    render(<PrettyView items={transcript('v2')} busy={false} />);
    expect(foldOpen()).toBe(false);
    receiveOpen('', 'fold:v2-b1', true);
    expect(foldOpen()).toBe(true);
    receiveOpen('', 'tool:v2-b1', true);
    expect(bashRow().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('built', { exact: false })).toBeTruthy();
    receiveOpens('', { 'fold:v2-b1': false });
    expect(foldOpen()).toBe(false);
  });

  it('a remote toggle for a call not drawn yet applies when it is drawn', () => {
    start('');
    receiveOpen('', 'tool:v3-b1', true);
    receiveOpen('', 'fold:v3-b1', true);
    render(<PrettyView items={transcript('v3')} busy={false} />);
    expect(foldOpen()).toBe(true);
    expect(bashRow().getAttribute('aria-expanded')).toBe('true');
  });

  it('with no live sync: a toggle sends nothing and a remote frame changes nothing', () => {
    const sent: unknown[] = [];
    const stop = startOpenSync('', (f) => { sent.push(f); });
    stop();
    render(<PrettyView items={transcript('v4')} busy={false} />);
    receiveOpen('', 'fold:v4-b1', true);
    expect(foldOpen()).toBe(false);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    expect(foldOpen()).toBe(true); // the reader's own toggle applies at once, as today
    expect(sent).toEqual([]);
  });

  it('a malformed key is ignored', () => {
    const sent = start('');
    userToggled('', 'tool:has space', true);
    receiveOpen('', 'bad key', true);
    expect(sent).toEqual([]);
  });
});

function OwnerView({ thread, items }: { thread: string; items: ConvItem[] }) {
  return (
    <MessageScroller.Provider>
      <MessageScroller.Root>
        <MessageScroller.Viewport>
          <MessageScroller.Content><ToolCallsScope threadId={thread}>{renderTimeline(items, () => {}, new Set())}</ToolCallsScope></MessageScroller.Content>
        </MessageScroller.Viewport>
      </MessageScroller.Root>
    </MessageScroller.Provider>
  );
}

describe("the owner's chat", () => {
  it('a live share: the owner toggle goes out, a viewer toggle applies; the thread scope only', () => {
    const sent = start('t-owner');
    render(<OwnerView thread="t-owner" items={timelineOf(transcript('o1')).items} />);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    expect(sent).toEqual([{ t: 'open', key: 'fold:o1-b1', open: true }]);
    receiveOpen('t-owner', 'tool:o1-b1', true);
    expect(bashRow().getAttribute('aria-expanded')).toBe('true');
    receiveOpen('another-thread', 'fold:o1-b1', false); // another thread's socket: not this view
    expect(foldOpen()).toBe(true);
  });

  it('no share: exactly as today (the toggle is local, nothing goes out, nothing comes in)', () => {
    render(<OwnerView thread="t-none" items={timelineOf(transcript('o2')).items} />);
    receiveOpen('t-none', 'fold:o2-b1', true);
    expect(foldOpen()).toBe(false);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    expect(foldOpen()).toBe(true);
  });

  it('the seed: what the owner opened in the thread before the share', () => {
    render(<OwnerView thread="t-seed" items={timelineOf(transcript('o3')).items} />);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    fireEvent.click(bashRow());
    expect(seedFor('t-seed')).toEqual({ 'fold:o3-b1': true, 'tool:o3-b1': true });
    expect(seedFor('t-other')).toEqual({});
  });
});

describe('scroll anchoring', () => {
  function rect(top: number, height: number): DOMRect {
    return { top, bottom: top + height, height, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  }
  /** A scroller (top 0, 500 high) with three items; the first holds the toggle. `grow`: the toggle's height change. */
  function page(toggleTop: number, grow: number) {
    const box = document.createElement('div');
    box.style.overflowY = 'auto';
    const a = document.createElement('div'); a.setAttribute('data-share-item', '1');
    const t = document.createElement('div'); t.setAttribute(OPEN_KEY_ATTR, 'tool:x'); a.appendChild(t);
    const b = document.createElement('div'); b.setAttribute('data-share-item', '2');
    box.append(a, b);
    document.body.appendChild(box);
    let grown = 0;
    box.getBoundingClientRect = () => rect(0, 500);
    t.getBoundingClientRect = () => rect(toggleTop, 30 + grown);
    a.getBoundingClientRect = () => rect(toggleTop, 30 + grown);
    // The first item in view: 50 px under the viewport top, pushed down by the growth, pulled up by scrolling.
    b.getBoundingClientRect = () => rect(50 + grown - (box.scrollTop - 1000), 200);
    Object.defineProperty(box, 'scrollTop', { value: 1000, writable: true });
    return { box, b, run: () => { grown = grow; } };
  }

  it('a remote open ABOVE the viewport keeps the visible content still', () => {
    const p = page(-400, 300);
    p.box.scrollTop = 1000;
    keepScroll('tool:x', p.run);
    expect(p.box.scrollTop).toBe(1300);
    p.box.remove();
  });

  it('a toggle inside the viewport just happens', () => {
    const p = page(100, 300);
    keepScroll('tool:x', p.run);
    expect(p.box.scrollTop).toBe(1000);
    p.box.remove();
  });
});
