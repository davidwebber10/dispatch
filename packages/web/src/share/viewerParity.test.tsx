// Viewer parity (owner 2026-12-01): "tool calls and display should look the same in the viewing portal
// as it does for me here … tool calls have a name, it scrolls if it's too wide, steps get consolidated".
// The viewer's PrettyView draws the owner's own timeline (renderTimeline). These tests render the same
// transcript through the owner's walk and through the viewer page, and check the viewer gets the same
// tool rows, the same consolidated step fold, the same wide-content scrolling, with no owner action and
// no daemon request.
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { MessageScroller } from '@shadcn/react/message-scroller';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ConvItem } from '../api/types';
import { renderTimeline } from '../components/tabs/chat/timeline';
import { PrettyView } from './PrettyView';
import { timelineOf } from './items';
import { itemsFromEvent } from '../lib/convFold';

// The share build swaps these owner modules for the read-only shims (vite.share.config.ts,
// src/share/viewerShims/map.ts). The tests render with the same swap, so they see what the bundle draws.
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
  // The app's own stylesheet, so computed styles (the code block's sideways scroll) are the real ones.
  const style = document.createElement('style');
  style.textContent = readFileSync(path.resolve(__dirname, '../theme.css'), 'utf8');
  document.head.appendChild(style);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

// A journal window as the share socket sends it: { id, seq, payload } per daemon journal item.
let seq = 0;
const at = (payload: unknown) => { seq += 1; return { id: String(seq), seq, kind: 'event', at: '2026-12-01T00:00:00Z', payload }; };
const user = (text: string) => at({ type: 'user', message: { role: 'user', content: text } });
const assistant = (content: unknown[]) => at({ type: 'assistant', uuid: `vp-${seq + 1}`, message: { role: 'assistant', content } });
const results = (rs: { id: string; text: string }[]) => at({ type: 'user', message: { role: 'user', content: rs.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: [{ type: 'text', text: r.text }] })) } });

const WIDE = `const veryLongLine = ${'"x".repeat(1) + '.repeat(40)}"end";`;

function transcript(tag: string) {
  return [
    user('Please look at the build'),
    assistant([
      { type: 'text', text: 'Looking now.' },
      { type: 'tool_use', id: `${tag}-b1`, name: 'Bash', input: { command: 'npm run build', description: 'Build the web app' } },
      { type: 'tool_use', id: `${tag}-r1`, name: 'Read', input: { file_path: 'src/a.ts' } },
      { type: 'tool_use', id: `${tag}-r2`, name: 'Read', input: { file_path: 'src/b.ts' } },
      { type: 'tool_use', id: `${tag}-r3`, name: 'Read', input: { file_path: 'src/c.ts' } },
    ]),
    results([{ id: `${tag}-b1`, text: 'built\nok' }, { id: `${tag}-r1`, text: 'a' }, { id: `${tag}-r2`, text: 'b' }, { id: `${tag}-r3`, text: 'c' }]),
    assistant([{ type: 'text', text: `Done. The wide line:\n\n\`\`\`ts\n${WIDE}\n\`\`\`\n` }]),
  ];
}

/** The owner's thread view: the same walk ChatView draws. */
function OwnerView({ items }: { items: ConvItem[] }) {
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

describe('the viewer draws the owner\'s transcript', () => {
  it('the steps of a turn fold into one row, the same row the owner sees, and open to the named tool calls', () => {
    const owner = render(<OwnerView items={timelineOf(transcript('vo')).items} />);
    const ownerFold = owner.getByTestId('activity-fold-row').textContent;
    owner.unmount();

    render(<PrettyView items={transcript('vv')} busy={false} />);
    const fold = screen.getByTestId('activity-fold-row');
    expect(fold.textContent).toBe(ownerFold);
    expect(fold.textContent).toMatch(/4 steps/);
    // Folded: the calls are not drawn yet.
    expect(screen.queryByText('npm run build')).toBeNull();

    fireEvent.click(fold);
    const strip = screen.getByTestId('activity-fold');
    // Each call is a row with its name and what it did; the three Reads are one same-tool group.
    expect(within(strip).getByTestId('tool-row').textContent).toContain('Build the web app');
    expect(within(strip).getByTestId('tool-row').textContent).toContain('npm run build');
    expect(within(strip).getByTestId('tool-group-row').textContent).toContain('Read 3 files');
    const viewerStrip = strip.textContent;
    cleanup();

    // The owner's strip, opened the same way, reads the same.
    const again = render(<OwnerView items={timelineOf(transcript('vo2')).items} />);
    fireEvent.click(again.getByTestId('activity-fold-row'));
    expect(again.getByTestId('activity-fold').textContent).toBe(viewerStrip);
  });

  it('a wide code block scrolls sideways in the owner\'s Markdown (.md-view pre code: overflow-x auto)', () => {
    const { container } = render(<PrettyView items={transcript('vw')} busy={false} />);
    const code = container.querySelector('.md-view pre code') as HTMLElement;
    expect(code).not.toBeNull();
    expect(code.textContent).toContain('veryLongLine');
    expect(getComputedStyle(code).overflowX).toBe('auto');
  });

  it('every drawn unit is a presence anchor (data-share-item = its journal item)', () => {
    const items = transcript('va');
    const { container } = render(<PrettyView items={items} busy={false} />);
    const ids = Array.from(container.querySelectorAll('[data-share-item]')).map((e) => e.getAttribute('data-share-item'));
    expect(ids).toContain(items[0].id); // the human message
    expect(ids).toContain(items[1].id); // the prose and the fold of the first assistant item
    expect(ids).toContain(items[3].id); // the closing prose
    expect(container.querySelector(`[data-share-item="${items[0].id}"]`)!.textContent).toContain('Please look at the build');
  });

  it('onContainer gets the scrolling element, which holds the items and the overlay', () => {
    const onContainer = vi.fn();
    render(<PrettyView items={transcript('vc')} busy={false} onContainer={onContainer} overlay={<div data-testid="overlay" />} />);
    const el = onContainer.mock.calls.at(-1)![0] as HTMLElement;
    expect(el).toBeInstanceOf(HTMLElement);
    expect(el.style.overflowY).toBe('auto');
    expect(el.querySelector('[data-share-item]')).not.toBeNull();
    expect(el.contains(screen.getByTestId('overlay'))).toBe(true);
  });

  it('busy: the owner\'s Working indicator', () => {
    render(<PrettyView items={transcript('vb')} busy />);
    expect(document.querySelector('.dispatch-wiggle')).not.toBeNull();
  });
});

describe('read-only and no daemon', () => {
  it('no View file, no Connect card, no login card, and no request at all', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const items = [
      assistant([{ type: 'tool_use', id: 'ro-1', name: 'Read', input: { file_path: '/Users/x/project/src/a.ts' } }]),
      results([{ id: 'ro-1', text: '{"error":"not_connected","system":"crm","label":"CRM"}' }]),
      at({ type: 'result', subtype: 'error', is_error: true, result: 'Invalid API key · Please run /login', total_cost_usd: 1.5, usage: { input_tokens: 10, output_tokens: 10 } }),
    ];
    const { container } = render(<PrettyView items={items} busy={false} />);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    for (const row of screen.getAllByTestId('tool-row')) fireEvent.click(row);
    expect(screen.queryByText('View file')).toBeNull();
    expect(screen.queryByText(/Connect/)).toBeNull();
    expect(screen.queryByText('Log in to Claude')).toBeNull();
    // A failed turn says so, without the owner's cost.
    expect(container.textContent).toContain('Invalid API key');
    expect(container.textContent).not.toContain('$1.50');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('images: a data: image draws; a remote or relay image never does (no "Load image" either)', () => {
    const items = [assistant([{ type: 'text', text: 'A ![remote](https://evil.example/p.png) B ![rel](/api/sessions/s/files/image?p=x) C ![ok](data:image/png;base64,AAAA)' }])];
    const { container } = render(<PrettyView items={items} busy={false} />);
    const srcs = Array.from(container.querySelectorAll('img')).map((i) => i.getAttribute('src'));
    expect(srcs).toEqual(['data:image/png;base64,AAAA']);
    expect(container.textContent).toContain('remote');
    expect(container.querySelector('.md-remote-image')).toBeNull();
  });

  it('human messages: mine is the owner\'s user bubble; the owner and other viewers get the person bubble with their name and colour', () => {
    const u = (text: string, viewerName?: string) => at({ type: 'user', ...(viewerName ? { meta: { source: 'viewer', viewerName } } : {}), message: { content: viewerName ? `[Shared viewer ${viewerName}] ${text}` : text } });
    const senderOf = (n: string | null) => (n === 'Ana' ? null : { name: n ?? 'David', color: n ? 'rgb(255, 136, 0)' : 'rgb(0, 144, 255)' });
    render(<PrettyView items={[u('from the owner'), u('from me', 'Ana'), u('from Bo', 'Bo')]} busy={false} senderOf={senderOf} />);
    expect(screen.getByTestId('user-bubble').textContent).toBe('from me');
    const senders = screen.getAllByTestId('viewer-sender');
    // A name row on every message (owner 2026-12-02): "You" above my own.
    expect(senders).toHaveLength(3);
    expect(senders[0].textContent).toMatch(/David$/);
    expect(senders[1].textContent).toMatch(/You$/);
    expect(senders[2].textContent).toMatch(/Bo$/);
    expect(senders[0].style.color).toBe('rgb(0, 144, 255)');
    expect(senders[2].style.color).toBe('rgb(255, 136, 0)');
    expect(screen.getAllByTestId('viewer-bubble').map((b) => b.textContent)).toEqual(['from the owner', 'from Bo']);
  });
});

// Helper agents (subagents-v1) and the turn footer (owner 2026-12-02, "missing some minor differences").
describe('a turn with a helper agent, and its footer', () => {
  const P = { parent_tool_use_id: 'toolu_ag' };
  function helperTurn(done: boolean) {
    const items = [
      assistant([{ type: 'text', text: 'I start a helper.' }, { type: 'tool_use', id: 'toolu_ag', name: 'Agent', input: { description: 'Probe storage', prompt: 'go', subagent_type: 'general-purpose' } }]),
      at({ type: 'system', subtype: 'subagent', id: 'toolu_ag', state: 'working', title: 'Probe storage' }),
      at({ type: 'assistant', ...P, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'helper thinks' }] } }),
      at({ type: 'assistant', ...P, message: { role: 'assistant', content: [{ type: 'text', text: 'Helper prose: now the configs.' }] } }),
      at({ type: 'assistant', ...P, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'hs1', name: 'Read', input: { file_path: '/w/a.ts' } }] } }),
      at({ type: 'user', ...P, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'hs1', content: 'a' }] } }),
      at({ type: 'assistant', ...P, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'hs2', name: 'Bash', input: { command: 'mkdir probe', description: 'Write the probe configs into the scratchpad' } }] } }),
    ];
    if (!done) return items;
    return items.concat([
      at({ type: 'user', ...P, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'hs2', content: 'ok' }] } }),
      at({ type: 'assistant', ...P, message: { role: 'assistant', content: [{ type: 'text', text: 'Helper report: all good.' }] } }),
      at({ type: 'result', subtype: 'success', is_error: false, ...P }),
      at({ type: 'system', subtype: 'subagent', id: 'toolu_ag', state: 'done', title: 'Probe storage' }),
      results([{ id: 'toolu_ag', text: 'all good' }]),
      assistant([{ type: 'text', text: 'Done.' }]),
      at({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5900, num_turns: 1, total_cost_usd: 1515.68, usage: { input_tokens: 500, output_tokens: 101 } }),
    ]);
  }
  /** The owner's rows: each journal item through the owner's fold (the journal frame of ChatView). */
  const ownerItems = (raw: ReturnType<typeof at>[]) => raw.flatMap((r) => itemsFromEvent(r.payload, undefined, r.seq));
  const strip = (t: string | null) => (t ?? '').replace(/\$[\d.]+ · /, '').replace(/[\d,]+ tok · /, '');

  it("the helper's steps are in the owner's step group; its prose is not main text, on either page", () => {
    const raw = helperTurn(true);
    const owner = render(<OwnerView items={ownerItems(raw)} />);
    const ownerFold = owner.getByTestId('activity-fold-row').textContent;
    const ownerText = owner.container.textContent;
    owner.unmount();
    expect(ownerFold).toMatch(/3 steps · 1 read/);
    expect(ownerText).not.toContain('Helper prose');

    const { container } = render(<PrettyView items={raw} busy={false} />);
    expect(screen.getByTestId('activity-fold-row').textContent).toBe(ownerFold);
    expect(container.textContent).not.toContain('Helper prose');
    expect(container.textContent).not.toContain('Helper report');
    expect(container.textContent).not.toContain('helper thinks');
    // The same visible text, but the footer's cost and tokens.
    expect(container.textContent).toBe(strip(ownerText));
  });

  it("the turn footer: the owner's row with the time and the turns, never the cost or the tokens", () => {
    const raw = helperTurn(true);
    const owner = render(<OwnerView items={ownerItems(raw)} />);
    expect(owner.container.textContent).toContain('$1515.68 · 601 tok · 5.9s · 1 turn');
    owner.unmount();
    const { container } = render(<PrettyView items={raw} busy={false} />);
    expect(container.textContent).toContain('5.9s · 1 turn');
    expect(container.textContent).not.toMatch(/\$|tok\b|1515/);
  });

  it("while the helper runs: the owner's live step row, not only Working", () => {
    const raw = helperTurn(false);
    render(<PrettyView items={raw} busy />);
    const row = screen.getByTestId('activity-fold-row');
    expect(row.textContent).toContain('Write the probe configs into the scratchpad');
    expect(row.textContent).toMatch(/3 steps/);
    expect(screen.getByTestId('activity-fold').getAttribute('data-running')).toBe('true');
  });
});

describe('live text renders like the owner\'s block in progress (2026-12-02)', () => {
  it('a streaming paragraph draws through the owner\'s timeline, and its item replaces it with no duplicate', async () => {
    const { liveItems } = await import('./liveItems');
    const { shareReducer, initialState } = await import('./state');
    const frame = (s: ReturnType<typeof shareReducer>, f: unknown) => shareReducer(s, { type: 'frame', frame: f as never, now: 0 });
    const first = user('Write a poem');
    let s = frame(initialState, { t: 'snapshot', kind: 'pretty', title: 'T', busy: true, items: [first] });
    s = frame(s, { t: 'live', seq: first.seq, blocks: [{ key: 'b1', kind: 'text', at: 0, text: 'Roses are **red** ' }] });
    const live = liveItems(s);
    // The owner's view of the same block in progress: the same item shape through the same walk.
    const owner = render(<MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
      {renderTimeline([...timelineOf(s.items).items, { kind: 'assistant', text: 'Roses are **red** ', uuid: 's-1-0' }], undefined, new Set(), undefined, null, undefined, { turnRunning: true })}
    </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>);
    const ownerHtml = owner.container.querySelector('strong')?.outerHTML;
    owner.unmount();
    const view = render(<PrettyView items={s.items} live={live} busy />);
    expect(view.container.querySelector('strong')?.outerHTML).toBe(ownerHtml);
    expect(screen.getAllByText(/Roses are/)).toHaveLength(1);
    // The live row has no presence anchor (it is not in the journal yet).
    expect(screen.getByText(/Roses are/).closest('[data-share-item]')?.getAttribute('data-share-item') ?? '').not.toContain(String(first.seq + 1));
    // The block ends: its journal item lands; the live row goes in the same render.
    const done = assistant([{ type: 'text', text: 'Roses are **red** and violets blue.' }]);
    s = frame(s, { t: 'items', items: [done] });
    view.rerender(<PrettyView items={s.items} live={liveItems(s)} busy />);
    expect(screen.getAllByText(/Roses are/)).toHaveLength(1);
    expect(screen.getByText(/violets blue/).closest('[data-share-item]')?.getAttribute('data-share-item')).toContain(String(done.seq));
  });
});
