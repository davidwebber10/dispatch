import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { test, expect, describe, it, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { MessageScroller } from '@shadcn/react/message-scroller';
import type { ConvItem } from '../../../api/types';
import { UserBubble, renderTimeline, LoadEarlierButton, ChatView, relayNameFor, loginItemFor, authProseToHide } from './ChatView';
import { api } from '../../../api/client';
import * as sock from '../../../api/structured-socket';
import { useTabs } from '../../../stores/tabs';
import { setFoldsOpenForTest } from './timeline/activityFold';
import { setToolLookForTest as pinToolLook } from './timeline/toolLook';
import { beforeAll as pinBeforeAll, afterAll as pinAfterAll } from 'vitest';
// These tests read the markup of the look shipped before G (raw tool names, "Read ×2"). G is the
// default now (toolLook.ts); toolLook.test.tsx tests the same behaviors on G's rows.
pinBeforeAll(() => pinToolLook('current'));
pinAfterAll(() => pinToolLook(null));

// Counts every walk of the timeline (W1-F); the real walk still runs. A plain counter, not
// vi.fn, so the vi.restoreAllMocks() below cannot strip the pass-through.
const walks = vi.hoisted(() => ({ n: 0 }));
// Renders of the assistant prose, by its text (W1-F): the real InsightText still renders.
const prose = vi.hoisted(() => ({} as Record<string, number>));
vi.mock('../../InsightText', async (orig) => {
  const actual = await orig<typeof import('../../InsightText')>();
  return { ...actual, InsightText: (props: any) => { prose[props.source] = (prose[props.source] ?? 0) + 1; return <actual.InsightText {...props} />; } };
});
vi.mock('./timeline', async (orig) => {
  const actual = await orig<typeof import('./timeline')>();
  return { ...actual, renderTimeline: (...args: Parameters<typeof actual.renderTimeline>) => { walks.n++; return actual.renderTimeline(...args); } };
});

test('a human-sent turn (untagged/legacy or explicit "user") renders as a plain bubble with no "via" label', () => {
  render(<UserBubble text="hi claude" />);
  expect(screen.getByText('hi claude')).toBeInTheDocument();
  expect(screen.queryByText(/^via /)).not.toBeInTheDocument();
});

test('an explicit source="user" turn also renders with no "via" label', () => {
  render(<UserBubble text="hi claude" source="user" />);
  expect(screen.getByText('hi claude')).toBeInTheDocument();
  expect(screen.queryByText(/^via /)).not.toBeInTheDocument();
});

test('a coordinator-relayed turn (source="coordinator") gets a "via {coordinator name}" label', () => {
  render(<UserBubble text="do the thing" source="coordinator" />);
  expect(screen.getByText('do the thing')).toBeInTheDocument();
  // Default coordinatorName is '' → useDispatchName falls back to "Control Plane".
  expect(screen.getByText(/VIA CONTROL PLANE/)).toBeInTheDocument();
});

test('a turn Chat sent to its own thread reads "VIA CHAT", not the Control Plane name', () => {
  render(<UserBubble text="Fix the login" source="coordinator" relayName="Chat" />);
  expect(screen.getByText(/VIA CHAT/)).toBeInTheDocument();
  expect(screen.queryByText(/VIA CONTROL PLANE/)).not.toBeInTheDocument();
});

test('relayNameFor names Chat only for a thread Chat started', () => {
  expect(relayNameFor({ config: { origin: 'endless' } })).toBe('Chat');
  expect(relayNameFor({ config: { role: 'agent' } })).toBeUndefined();
  expect(relayNameFor({ config: {} })).toBeUndefined();
  expect(relayNameFor(undefined)).toBeUndefined();
});

// jsdom lacks the observers the MessageScroller primitive touches (mirrors Stream.test.tsx).
beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
});

// A full <ChatView> render (below) opens a live ws on mount via useStructuredChat — stub it
// out (mirrors MobileApp.test.tsx's own ChatView-mounting setup) so tests don't depend on a
// real socket. restoreAllMocks first so a spy from one test never leaks into the next.
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(sock, 'openStructuredSocket').mockImplementation(() => ({ close: () => {} }) as any);
  // A tool strip folds under one row (activityFold.tsx). These tests are about the rows inside it,
  // so each untouched fold starts open; the scroll block below opens its folds with a real tap.
  setFoldsOpenForTest(true);
});

/** Tap open every closed activity fold, as the reader does before opening a call inside one. */
function openFolds() {
  for (const row of screen.queryAllByTestId('activity-fold-row')) {
    if (row.getAttribute('aria-expanded') === 'false') fireEvent.click(row);
  }
}

function renderTimelineItems(items: ConvItem[], pageBoundaries: Set<ConvItem> = new Set()) {
  return render(
    <MessageScroller.Provider>
      <MessageScroller.Root>
        <MessageScroller.Viewport>
          <MessageScroller.Content>
            {renderTimeline(items, () => {}, pageBoundaries)}
          </MessageScroller.Content>
        </MessageScroller.Viewport>
      </MessageScroller.Root>
    </MessageScroller.Provider>,
  );
}

// Regression coverage for the reported bug: a subagent's answered AskUserQuestion used to
// vanish from the chat entirely once answered — renderTimeline unconditionally `continue`d
// past ANY item named 'AskUserQuestion' (live or answered alike), relying solely on the
// interactive <AskQuestionCard> overlay (ChatView's `pending` prop) to ever show it, which
// unmounts the instant it's answered. Now an answered pair renders a durable, collapsed record.
test('renderTimeline passes the relay name to each coordinator-sent turn', () => {
  render(
    <MessageScroller.Provider>
      <MessageScroller.Root>
        <MessageScroller.Viewport>
          <MessageScroller.Content>
            {renderTimeline([{ kind: 'user', text: 'Fix the login', source: 'coordinator' } as ConvItem], () => {}, new Set(), 'Chat')}
          </MessageScroller.Content>
        </MessageScroller.Viewport>
      </MessageScroller.Root>
    </MessageScroller.Provider>,
  );
  expect(screen.getByText(/VIA CHAT/)).toBeInTheDocument();
});

describe('renderTimeline — answered AskUserQuestion stays in history (regression)', () => {
  const items: ConvItem[] = [
    { kind: 'tool', toolId: 'tu-1', toolName: 'AskUserQuestion', toolInput: JSON.stringify({ questions: [{ question: 'Ready to ship?', header: 'Release', options: ['Yes', 'No'] }] }) },
    { kind: 'tool-result', toolId: 'tu-1', text: 'Your questions have been answered: "Ready to ship?"="Yes". You can now continue with these answers in mind.' },
  ];

  it('shows a collapsed "Q → A" summary instead of nothing', () => {
    renderTimelineItems(items);
    expect(screen.getByText(/Ready to ship\?/)).toBeInTheDocument();
    expect(screen.getByText(/Yes/)).toBeInTheDocument();
    expect(screen.queryByText('No')).not.toBeInTheDocument(); // collapsed: options aren't shown yet
  });

  it('expanding it reveals the full question, every option, and which one was picked', () => {
    renderTimelineItems(items);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('Release')).toBeInTheDocument();
    expect(screen.getByText('No')).toBeInTheDocument(); // the unpicked option, now visible
  });

  it('renders nothing while genuinely still pending (no tool_result yet) — the live overlay covers it', () => {
    const pendingOnly: ConvItem[] = [
      { kind: 'tool', toolId: 'tu-2', toolName: 'AskUserQuestion', toolInput: JSON.stringify({ questions: [{ question: 'Which env?', options: ['staging', 'prod'] }] }) },
    ];
    renderTimelineItems(pendingOnly);
    expect(screen.queryByText('Which env?')).not.toBeInTheDocument();
  });

  it('pairs tool_use ↔ tool_result via array adjacency too (older REST-paged history has no toolId)', () => {
    const noToolId: ConvItem[] = [
      { kind: 'tool', toolName: 'AskUserQuestion', toolInput: JSON.stringify({ questions: [{ question: 'Cut the release?', options: ['Yes', 'No'] }] }) },
      { kind: 'tool-result', text: 'Your questions have been answered: "Cut the release?"="Yes". You can now continue with these answers in mind.' },
    ];
    renderTimelineItems(noToolId);
    expect(screen.getByText(/Cut the release\?/)).toBeInTheDocument();
  });
});

// Regression coverage for the reported bug: expanding a tool call while its subagent is
// still actively streaming used to auto-collapse ~a second later. Root cause — a live
// content_block_start appends a NEW item to `items` for every block within the SAME
// still-open assistant turn (see useStructuredChat's stream_event handler), and
// renderTimeline re-anchors the enclosing turn's MessageScroller.Item `key` to whichever
// item is now LAST in the group on every such append. A changed `key` forces React to
// unmount + remount the whole turn subtree, wiping ToolCall's local `useState` expand flag.
// This simulates exactly that: expand a tool call, then rerender with a new tool item
// appended to the same (still-open) turn, and assert the expansion survives.
describe('renderTimeline — an expanded tool call survives a live streaming re-render (regression)', () => {
  it('stays expanded when a new item is appended to the same turn', () => {
    const toolA: ConvItem = { kind: 'tool', toolId: 'tu-a', toolName: 'Bash', toolTitle: 'Bash', toolInput: 'ls -la' };
    const resultA: ConvItem = { kind: 'tool-result', toolId: 'tu-a', text: 'file1\nfile2' };
    const { rerender } = render(
      <MessageScroller.Provider>
        <MessageScroller.Root>
          <MessageScroller.Viewport>
            <MessageScroller.Content>
              {renderTimeline([toolA, resultA], () => {}, new Set())}
            </MessageScroller.Content>
          </MessageScroller.Viewport>
        </MessageScroller.Root>
      </MessageScroller.Provider>,
    );

    fireEvent.click(screen.getByText('Bash'));
    expect(screen.getByText('Output')).toBeInTheDocument(); // expanded: tab strip visible

    // A new content block starts elsewhere in the SAME (still-open) assistant turn —
    // e.g. the subagent kicks off a second tool call before finishing its reply.
    const toolB: ConvItem = { kind: 'tool', toolId: 'tu-b', toolName: 'Read', toolTitle: 'Read', toolInput: 'file.txt' };
    rerender(
      <MessageScroller.Provider>
        <MessageScroller.Root>
          <MessageScroller.Viewport>
            <MessageScroller.Content>
              {renderTimeline([toolA, resultA, toolB], () => {}, new Set())}
            </MessageScroller.Content>
          </MessageScroller.Viewport>
        </MessageScroller.Root>
      </MessageScroller.Provider>,
    );

    expect(screen.getByText('Output')).toBeInTheDocument(); // still expanded, not auto-collapsed
  });
});

// Owner 2026-11-27: "it doesn't hide, but it resets the scroll". The open state came back from
// useToolUIState, but each new line still built the whole turn again (the turn, its tool strip
// and a same-tool group were keyed by their NEWEST item), so the open output box was a new DOM
// node scrolled back to its top. These tests hold the DOM node itself: the same node means the
// reader's scroll position inside it is kept.
describe('renderTimeline: an open tool call keeps its scroll position when new lines arrive', () => {
  const wrap = (items: ConvItem[]) => (
    <MessageScroller.Provider>
      <MessageScroller.Root>
        <MessageScroller.Viewport>
          <MessageScroller.Content>
            {renderTimeline(items, () => {}, new Set())}
          </MessageScroller.Content>
        </MessageScroller.Viewport>
      </MessageScroller.Root>
    </MessageScroller.Provider>
  );
  const bash = (id: string, cmd: string): ConvItem[] => [
    { kind: 'tool', toolId: id, toolName: 'Bash', toolTitle: `Bash ${id}`, toolInput: cmd },
    { kind: 'tool-result', toolId: id, text: Array.from({ length: 80 }, (_, n) => `line ${n}`).join('\n') },
  ];
  // The open state lives in a store keyed by tool id for the whole file: these ids are used by no other test.
  const openBox = (container: HTMLElement) => container.querySelector('pre.hljs') as HTMLElement;
  // With the fold in place: each strip starts folded, and the reader taps it open first.
  beforeEach(() => setFoldsOpenForTest(false));

  it('the same output box stays through a new tool call, new prose and a new result', () => {
    const base: ConvItem[] = [{ kind: 'user', text: 'go', uuid: 'u1' }, { kind: 'assistant', text: 'Looking.', uuid: 'a1' }, ...bash('keep-a', 'ls')];
    const { container, rerender } = render(wrap(base));
    openFolds();
    fireEvent.click(screen.getByText('Bash keep-a'));
    const box = openBox(container);
    expect(box).not.toBeNull();
    box.scrollTop = 240;
    const turn = container.querySelector('[data-message-id="a1"]');
    expect(turn).not.toBeNull();

    // A different tool starts in the same strip.
    const read1: ConvItem = { kind: 'tool', toolId: 'keep-r', toolName: 'Read', toolTitle: 'Read', toolInput: 'a.txt' };
    rerender(wrap([...base, read1]));
    expect(openBox(container)).toBe(box);
    // Its result lands, then prose closes the strip, then one more call opens a second strip.
    const more: ConvItem[] = [...base, read1, { kind: 'tool-result', toolId: 'keep-r', text: 'x' }, { kind: 'assistant', text: 'Next.', uuid: 'a2' }];
    rerender(wrap(more));
    expect(openBox(container)).toBe(box);
    rerender(wrap([...more, ...bash('keep-b', 'pwd')]));
    expect(openBox(container)).toBe(box);
    expect(box.scrollTop).toBe(240);
    // The turn is one row, and it is still the same row.
    expect(container.querySelector('[data-message-id="a1"]')).toBe(turn);
  });

  it('the same output box stays when a same-tool group grows by one call', () => {
    const base: ConvItem[] = [{ kind: 'user', text: 'go', uuid: 'u1' }, ...bash('keep-1', 'one'), ...bash('keep-2', 'two')];
    const { container, rerender } = render(wrap(base));
    openFolds();
    // Open the group, then the first call inside it. (A group is open by itself only while a call runs.)
    if (!screen.queryByText('Bash keep-1')) fireEvent.click(screen.getByRole('button', { name: /×2/ }));
    fireEvent.click(screen.getByText('Bash keep-1'));
    const box = openBox(container);
    expect(box).not.toBeNull();
    box.scrollTop = 120;

    rerender(wrap([...base, ...bash('keep-3', 'three')]));
    expect(screen.getByRole('button', { name: /×3/ })).toBeInTheDocument();
    expect(openBox(container)).toBe(box);
    expect(box.scrollTop).toBe(120);
  });

  // The two phone failures of the 2026-11-27 browser check: a lone call became a group when a
  // second call of the same tool came, the open box went to its top, then closed on the result.
  it('the same output box stays when a second call of the same tool makes a lone call a group', () => {
    const base: ConvItem[] = [{ kind: 'user', text: 'go', uuid: 'u1' }, ...bash('keep-g1', 'one')];
    const { container, rerender } = render(wrap(base));
    openFolds();
    // One call has no group header.
    expect(screen.queryByRole('button', { name: /×1/ })).toBeNull();
    fireEvent.click(screen.getByText('Bash keep-g1'));
    const box = openBox(container);
    expect(box).not.toBeNull();
    box.scrollTop = 180;

    // The second Bash call starts (no result yet): the row is now a group of two.
    const second: ConvItem = { kind: 'tool', toolId: 'keep-g2', toolName: 'Bash', toolTitle: 'Bash keep-g2', toolInput: 'two' };
    rerender(wrap([...base, second]));
    expect(screen.getByRole('button', { name: /×2/ })).toBeInTheDocument();
    expect(openBox(container)).toBe(box);
    expect(box.scrollTop).toBe(180);

    // Its result lands: the run is settled, and the call the reader opened is still open.
    rerender(wrap([...base, second, { kind: 'tool-result', toolId: 'keep-g2', text: 'done' }]));
    expect(openBox(container)).toBe(box);
    expect(box.scrollTop).toBe(180);
    expect(screen.getByRole('button', { name: /×2/ })).toHaveAttribute('aria-expanded', 'true');
    // A third call and its result change nothing for the open call.
    rerender(wrap([...base, second, { kind: 'tool-result', toolId: 'keep-g2', text: 'done' }, ...bash('keep-g3', 'three')]));
    expect(openBox(container)).toBe(box);
    expect(box.scrollTop).toBe(180);
  });

  it('a call opened while it runs stays open, in the same row, when a second call and the results come', () => {
    const first: ConvItem = { kind: 'tool', toolId: 'keep-h1', toolName: 'Read', toolTitle: 'Read keep-h1', toolInput: 'a.txt' };
    const base: ConvItem[] = [{ kind: 'user', text: 'go', uuid: 'u1' }, first];
    const { rerender } = render(wrap(base));
    openFolds();
    fireEvent.click(screen.getByText('Read keep-h1'));
    const row = screen.getByText('Read keep-h1').closest('button');
    expect(row).not.toBeNull();

    const second: ConvItem = { kind: 'tool', toolId: 'keep-h2', toolName: 'Read', toolTitle: 'Read keep-h2', toolInput: 'b.txt' };
    rerender(wrap([...base, second]));
    expect(screen.getByText('Read keep-h1').closest('button')).toBe(row);
    rerender(wrap([...base, second, { kind: 'tool-result', toolId: 'keep-h1', text: 'A' }, { kind: 'tool-result', toolId: 'keep-h2', text: 'B' }]));
    // Settled and never touched at the header, but a call inside is open: the group stays open.
    expect(screen.getByText('Read keep-h1').closest('button')).toBe(row);
    expect(screen.getByRole('button', { name: /×2/ })).toHaveAttribute('aria-expanded', 'true');
  });

  it('a group the reader never opened anything in still collapses when the run settles', () => {
    const first: ConvItem = { kind: 'tool', toolId: 'keep-i1', toolName: 'Read', toolTitle: 'Read keep-i1', toolInput: 'a.txt' };
    const second: ConvItem = { kind: 'tool', toolId: 'keep-i2', toolName: 'Read', toolTitle: 'Read keep-i2', toolInput: 'b.txt' };
    const base: ConvItem[] = [{ kind: 'user', text: 'go', uuid: 'u1' }, first, second];
    const { rerender } = render(wrap(base));
    openFolds();
    expect(screen.getByRole('button', { name: /×2/ })).toHaveAttribute('aria-expanded', 'true');
    rerender(wrap([...base, { kind: 'tool-result', toolId: 'keep-i1', text: 'A' }, { kind: 'tool-result', toolId: 'keep-i2', text: 'B' }]));
    expect(screen.getByRole('button', { name: /×2/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Read keep-i1')).toBeNull();
  });

  it('the same output box stays when the streamed message gets its uuid, and two calls of one message get different keys', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    // While it streams, each block has its own synthetic key as `uuid`.
    const streaming: ConvItem[] = [
      { kind: 'user', text: 'go', uuid: 'u1' },
      { kind: 'tool', toolId: 'keep-c', toolName: 'Bash', toolTitle: 'Bash keep-c', toolInput: 'ls', uuid: 's-1-0' },
      { kind: 'tool', toolId: 'keep-d', toolName: 'Read', toolTitle: 'Read keep-d', toolInput: 'a.txt', uuid: 's-1-1' },
    ];
    const { container, rerender } = render(wrap(streaming));
    openFolds();
    fireEvent.click(screen.getByText('Bash keep-c'));
    const box = openBox(container);
    expect(box).not.toBeNull();
    // The whole message lands: both blocks get the message's one uuid and keep their first key.
    const settled: ConvItem[] = [
      streaming[0],
      { ...streaming[1], uuid: 'msg-1', blockKey: 's-1-0' },
      { ...streaming[2], uuid: 'msg-1', blockKey: 's-1-1' },
      { kind: 'tool-result', toolId: 'keep-c', text: 'out' },
    ];
    rerender(wrap(settled));
    expect(openBox(container)).toBe(box);
    expect(errors.mock.calls.some((c) => String(c[0]).includes('same key'))).toBe(false);
    errors.mockRestore();
  });
});

// ---- Grouping a run of consecutive same-tool calls into one collapsible row ----------
// Six Reads in a turn would otherwise be six separate rows that bury the assistant's
// prose (see ChatView's ToolGroup doc comment). A run of 2+ same-tool calls collapses;
// a lone call or a run broken by a different tool / a page boundary does not.
describe('renderTimeline — groups a run of consecutive same-tool calls', () => {
  const read = (id: string, file: string, lines: number) => [
    { kind: 'tool', toolId: id, toolName: 'Read', toolTitle: `Read ${file}`, toolDetail: file, toolInput: '{}' },
    { kind: 'tool-result', toolId: id, text: Array(lines).fill('x').join('\n') },
  ] as ConvItem[];

  it('collapses a run of same-tool calls into one row', () => {
    const items = [...read('a', 'one.ts', 3), ...read('b', 'two.ts', 3), ...read('c', 'three.ts', 3)];
    renderTimelineItems(items);
    expect(screen.getByRole('button', { name: /Read ×3/ })).toBeTruthy();
    expect(screen.queryByText('one.ts')).toBeNull();
  });

  it('expands the group to the individual calls', () => {
    const items = [...read('a', 'one.ts', 3), ...read('b', 'two.ts', 3), ...read('c', 'three.ts', 3)];
    renderTimelineItems(items);
    fireEvent.click(screen.getByRole('button', { name: /Read ×3/ }));
    expect(screen.getByText('one.ts')).toBeTruthy();
    expect(screen.getByText('three.ts')).toBeTruthy();
  });

  it('does not group different tools, and lets a later run of the original tool start fresh', () => {
    // Read,Read,Bash,Read,Read — a different tool in the middle must both break the first
    // run AND not prevent a second run from forming afterward.
    const bash = [
      { kind: 'tool', toolId: 'x', toolName: 'Bash', toolTitle: 'Bash', toolDetail: 'ls' },
      { kind: 'tool-result', toolId: 'x', text: 'file1\nfile2' },
    ] as ConvItem[];
    const items = [...read('a', 'one.ts', 3), ...read('b', 'two.ts', 3), ...bash, ...read('c', 'three.ts', 3), ...read('d', 'four.ts', 3)];
    renderTimelineItems(items);
    expect(screen.getAllByRole('button', { name: /Read ×2/ })).toHaveLength(2); // two separate groups, not one run of 4
    expect(screen.queryByText(/Bash \d (files|calls)/)).toBeNull(); // the lone Bash never groups
  });

  it('does not group a lone tool call', () => {
    renderTimelineItems(read('a', 'one.ts', 3));
    expect(screen.queryByText(/Read \d files/)).toBeNull();
    expect(screen.getByText('one.ts')).toBeTruthy();
  });

  it('breaks a group at a page boundary so prepends cannot merge into it', () => {
    const items = [...read('a', 'one.ts', 3), ...read('b', 'two.ts', 3)];
    renderTimelineItems(items, new Set([items[2]]));
    expect(screen.queryByText(/Read \d files/)).toBeNull();
  });

  // The case above lands the boundary on a `tool` item — the one case that cannot fail,
  // since the look-ahead's tool-result handling only ever runs for a `tool-result` item.
  // Pages are cut at arbitrary JSONL offsets, so the oldest rendered item is frequently an
  // ORPHAN tool-result instead (its own tool_use fell outside the replay window) — that
  // must break the run too, not be silently swallowed by the paired-result skip.
  it('breaks a group at a page boundary that lands on a tool-result, not just a tool', () => {
    const items = [...read('a', 'one.ts', 3), ...read('b', 'two.ts', 3)];
    renderTimelineItems(items, new Set([items[1]])); // boundary is the tool-result of run 'a'
    expect(screen.queryByText(/Read \d files/)).toBeNull();
  });

  it('renders a group expanded while a member is still running', () => {
    const items = [...read('a', 'one.ts', 3), { kind: 'tool', toolId: 'b', toolName: 'Read', toolTitle: 'Read two.ts', toolDetail: 'two.ts' } as ConvItem];
    renderTimelineItems(items);
    expect(screen.getByText('one.ts')).toBeTruthy();
    expect(screen.getByText('two.ts')).toBeTruthy();
  });

  // Invariant 3: AskUserQuestion always has its own live-overlay special-casing and must
  // never collapse into a group, even when several answered ones sit back to back.
  it('never groups AskUserQuestion, even when several appear consecutively', () => {
    const q = (id: string, question: string, answer: string) => [
      { kind: 'tool', toolId: id, toolName: 'AskUserQuestion', toolInput: JSON.stringify({ questions: [{ question, options: ['Yes', 'No'] }] }) },
      { kind: 'tool-result', toolId: id, text: `Your questions have been answered: "${question}"="${answer}". You can now continue with these answers in mind.` },
    ] as ConvItem[];
    const items = [...q('q1', 'Ship it?', 'Yes'), ...q('q2', 'Deploy now?', 'No')];
    renderTimelineItems(items);
    expect(screen.queryByText(/AskUserQuestion \d (files|calls)/)).toBeNull();
    expect(screen.getByText(/Ship it\?/)).toBeInTheDocument();
    expect(screen.getByText(/Deploy now\?/)).toBeInTheDocument();
  });

  // The toolId-less shape older REST-paged history produces (see the adjacency test in the
  // AskUserQuestion describe block above) must ALSO group correctly: each run member is
  // paired with its result by array-adjacency (there's no toolId to match by), so the group
  // must settle (show a real line count) instead of rendering permanently "running…".
  it('groups toolId-less tools, pairing each with its result by array-adjacency', () => {
    const items: ConvItem[] = [
      { kind: 'tool', toolName: 'Read', toolTitle: 'Read one.ts', toolDetail: 'one.ts' },
      { kind: 'tool-result', text: 'x\nx\nx' },
      { kind: 'tool', toolName: 'Read', toolTitle: 'Read two.ts', toolDetail: 'two.ts' },
      { kind: 'tool-result', text: 'x\nx\nx' },
    ];
    renderTimelineItems(items);
    expect(screen.getByRole('button', { name: /Read ×2/ })).toBeTruthy();
    expect(screen.getByText('6 lines')).toBeTruthy(); // a real, adjacency-derived line count
    expect(screen.queryByText('running…')).toBeNull(); // not permanently force-expanded
  });

  // THE key-stability test: grouping and scroll preservation are otherwise never exercised
  // together. MessageScroller's preserveScrollOnPrepend tracks the reader's scroll anchor
  // by DOM NODE IDENTITY, so a loadOlder() prepend must not unmount/remount an
  // already-rendered group — it must land as a new SIBLING before it instead.
  it('does not remount an already-expanded group when loadOlder() prepends an older page', () => {
    // The "currently loaded" page: one run of two Reads.
    const items = [...read('c', 'three.ts', 3), ...read('d', 'four.ts', 3)];
    const { container, rerender } = renderTimelineItems(items);

    fireEvent.click(screen.getByRole('button', { name: /Read ×2/ }));
    expect(screen.getByText('three.ts')).toBeTruthy(); // expanded

    const groupNodeBefore = container.querySelector('[data-message-id="c"]');
    expect(groupNodeBefore).not.toBeNull();

    // loadOlder() prepends an older page — its own run of two Reads — in front. ChatView's
    // real pageBoundariesRef records the PREVIOUS first item (`items[0]`, the 'c' tool) as
    // a permanent boundary at exactly this point.
    const olderPage = [...read('a', 'one.ts', 3), ...read('b', 'two.ts', 3)];
    const prepended = [...olderPage, ...items];
    rerender(
      <MessageScroller.Provider>
        <MessageScroller.Root>
          <MessageScroller.Viewport>
            <MessageScroller.Content>
              {renderTimeline(prepended, () => {}, new Set([items[0]]))}
            </MessageScroller.Content>
          </MessageScroller.Viewport>
        </MessageScroller.Root>
      </MessageScroller.Provider>,
    );

    expect(screen.getByText('three.ts')).toBeTruthy(); // still expanded
    // Same DOM node — not unmounted/remounted. This is the actual scroll-preservation
    // contract MessageScroller relies on; toBe (not toEqual) checks object identity.
    expect(container.querySelector('[data-message-id="c"]')).toBe(groupNodeBefore);
    // Two SEPARATE groups now render — the prepended page's own run, plus the pre-existing
    // group — rather than one run of 4 merged across the boundary.
    expect(screen.getAllByRole('button', { name: /Read ×2/ })).toHaveLength(2);
  });
});

// ---- ToolGroup tri-state expansion + the batched (parallel tool-call) pairing shape ---
// Pre-merge review fixes: (1) expansion must be TRI-STATE — `undefined` (untouched) is the
// only state that follows the running/settled auto rule; once the reader manually toggles
// it, that choice wins permanently, including across a running→settled transition. The old
// `open || running` logic instead forced the group back open on every re-render while any
// member was running, making a manual collapse a no-op. (2) Claude Code emits parallel
// same-tool calls as tool_use blocks in ONE assistant message with ALL their tool_results in
// the NEXT user message — items flatten to [T,T,R,R], NOT the interleaved [T,R,T,R] shape
// every toolId-less test above covers. Plain `items[idx+1]` adjacency mispairs that shape
// (the first tool's "result" is the SECOND TOOL, i.e. none at all), which combined with (1)
// left the group stuck expanded forever with a dead collapse button.
describe('renderTimeline — ToolGroup tri-state expansion', () => {
  // THE IMPORTANT ONE.
  it('settles (a real line count, not stuck "running…") and can be expanded/collapsed for the BATCHED [T,T,R,R] shape, with no toolIds', () => {
    const items: ConvItem[] = [
      { kind: 'tool', toolName: 'Read', toolTitle: 'Read one.ts', toolDetail: 'one.ts' },
      { kind: 'tool', toolName: 'Read', toolTitle: 'Read two.ts', toolDetail: 'two.ts' },
      { kind: 'tool-result', text: 'x\nx\nx' },
      { kind: 'tool-result', text: 'x\nx\nx' },
    ];
    renderTimelineItems(items);
    expect(screen.getByText('6 lines')).toBeTruthy(); // en-bloc pairing: 3 + 3, not stuck on one orphaned member
    expect(screen.queryByText('running…')).toBeNull();

    const header = screen.getByRole('button', { name: /Read ×2/ });
    expect(header).toHaveAttribute('aria-expanded', 'false'); // untouched + settled -> auto-collapsed

    fireEvent.click(header); // manual expand
    expect(screen.getByText('one.ts')).toBeTruthy();
    expect(screen.getByText('two.ts')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Read ×2/ })); // manual collapse
    expect(screen.queryByText('one.ts')).toBeNull();
    expect(screen.queryByText('two.ts')).toBeNull();
    expect(screen.getByRole('button', { name: /Read ×2/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('a manual collapse survives a member still running', () => {
    const items: ConvItem[] = [
      { kind: 'tool', toolId: 'grp-b1', toolName: 'Read', toolTitle: 'Read one.ts', toolDetail: 'one.ts' },
      { kind: 'tool-result', toolId: 'grp-b1', text: 'x\nx\nx' },
      { kind: 'tool', toolId: 'grp-b2', toolName: 'Read', toolTitle: 'Read two.ts', toolDetail: 'two.ts' }, // still running — no result at all
    ];
    renderTimelineItems(items);
    expect(screen.getByText('one.ts')).toBeTruthy(); // untouched + a member running -> auto-expanded

    fireEvent.click(screen.getByRole('button', { name: /Read ×2/ }));

    // Still running (no rerender) — the OLD `open || running` logic would force this back
    // open, making the collapse click a no-op. The manual collapse must stick regardless.
    expect(screen.getByText('running…')).toBeTruthy(); // genuinely still running
    expect(screen.queryByText('one.ts')).toBeNull();
    expect(screen.getByRole('button', { name: /Read ×2/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('a manual expand survives the run settling', () => {
    const running: ConvItem[] = [
      { kind: 'tool', toolId: 'grp-c1', toolName: 'Read', toolTitle: 'Read one.ts', toolDetail: 'one.ts' },
      { kind: 'tool-result', toolId: 'grp-c1', text: 'x\nx\nx' },
      { kind: 'tool', toolId: 'grp-c2', toolName: 'Read', toolTitle: 'Read two.ts', toolDetail: 'two.ts' }, // still running
    ];
    const { rerender } = renderTimelineItems(running);
    expect(screen.getByText('one.ts')).toBeTruthy(); // auto-expanded while running

    // Collapse, then explicitly re-expand — an unambiguous MANUAL `true`, not merely the
    // still-running auto default.
    fireEvent.click(screen.getByRole('button', { name: /Read ×2/ }));
    expect(screen.queryByText('one.ts')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Read ×2/ }));
    expect(screen.getByText('one.ts')).toBeTruthy();

    // The run settles — 'grp-c2' now has its result too.
    const settled: ConvItem[] = [running[0], running[1], running[2], { kind: 'tool-result', toolId: 'grp-c2', text: 'x\nx\nx' }];
    rerender(
      <MessageScroller.Provider>
        <MessageScroller.Root>
          <MessageScroller.Viewport>
            <MessageScroller.Content>
              {renderTimeline(settled, () => {}, new Set())}
            </MessageScroller.Content>
          </MessageScroller.Viewport>
        </MessageScroller.Root>
      </MessageScroller.Provider>,
    );

    // Still expanded — the manual choice wins over the now-settled auto-collapse rule.
    expect(screen.getByText('one.ts')).toBeTruthy();
    expect(screen.getByText('two.ts')).toBeTruthy();
    expect(screen.queryByText('running…')).toBeNull(); // genuinely settled now
    expect(screen.getByRole('button', { name: /Read ×2/ })).toHaveAttribute('aria-expanded', 'true');
  });
});

// ---- "Load earlier messages" escape hatch -------------------------------------------
// Paging older history used to depend ENTIRELY on the reader being able to scroll (the
// near-top viewport trigger, or useBootstrapOlderPages' overflow check). A window short
// enough not to overflow — in the limit, an empty one — left `hasMore: true` history with
// no way to reach it. This control makes it reachable unconditionally.
describe('LoadEarlierButton', () => {
  it('renders when there is more history to load and calls loadOlder when clicked', () => {
    const loadOlder = vi.fn();
    render(<LoadEarlierButton show onClick={loadOlder} />);
    const btn = screen.getByRole('button', { name: 'Load earlier messages' });
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(loadOlder).toHaveBeenCalledTimes(1);
  });

  it('renders nothing while a fetch is in flight (the floating pill owns that state)', () => {
    const { container } = render(<LoadEarlierButton show={false} onClick={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});

// ---- Resume-from-summary advice (Pretty threads spawn with -p, so Claude Code's own
// interactive "resume from summary?" dialog never renders — this is that choice's web
// equivalent). ------------------------------------------------------------------------
describe('ChatView — resume-from-summary advice', () => {
  it('offers the resume choice for an old, large thread and compacts on accept', async () => {
    vi.spyOn(api, 'getResumeAdvice').mockResolvedValue({ shouldPrompt: true, ageMinutes: 4560, contextTokens: 134_000 });
    const compactTerminal = vi.spyOn(api, 'compactTerminal').mockResolvedValue(undefined as never);
    render(<ChatView terminalId="t1" />);
    fireEvent.click(await screen.findByRole('button', { name: /resume from summary/i }));
    expect(compactTerminal).toHaveBeenCalledWith('t1');
    await waitFor(() => expect(screen.queryByRole('button', { name: /resume from summary/i })).toBeNull());
  });

  it('hides the resume choice once a message is sent without a button: the decision is made (2026-11-06)', async () => {
    vi.spyOn(api, 'getResumeAdvice').mockResolvedValue({ shouldPrompt: true, ageMinutes: 4560, contextTokens: 134_000 });
    const spy = vi.spyOn(api, 'sendStructuredMessage').mockResolvedValue(undefined as never);
    render(<ChatView terminalId="t1" />);
    await screen.findByRole('button', { name: /resume from summary/i });
    const ta = screen.getByPlaceholderText('Message…');
    fireEvent.change(ta, { target: { value: 'carry on' } });
    fireEvent.keyDown(ta, { key: 'Enter' });
    expect(spy).toHaveBeenCalledWith('t1', 'carry on');
    await waitFor(() => expect(screen.queryByRole('button', { name: /resume from summary/i })).toBeNull());
  });

  it('does not offer the resume choice when the daemon says not to', async () => {
    vi.spyOn(api, 'getResumeAdvice').mockResolvedValue({ shouldPrompt: false, ageMinutes: 0, contextTokens: 0 });
    render(<ChatView terminalId="t1" />);
    await waitFor(() => expect(screen.queryByRole('button', { name: /resume from summary/i })).toBeNull());
  });

  // Regression guard: onSummarize must call api.compactTerminal DIRECTLY, not
  // useStructuredChat's compact() (which is fire-and-forget — `.catch(() => {})` — and would
  // silently swallow the 409 the endpoint returns when no live structured session backs the
  // thread). On the RESOLVE path the two are indistinguishable, so this only has teeth on
  // the reject path: a failed summarization must surface a visible error line, not look
  // like it quietly succeeded.
  it('surfaces a visible error when compactTerminal rejects (no live structured session)', async () => {
    vi.spyOn(api, 'getResumeAdvice').mockResolvedValue({ shouldPrompt: true, ageMinutes: 4560, contextTokens: 134_000 });
    vi.spyOn(api, 'compactTerminal').mockRejectedValue(new Error('No live structured session to compact'));
    render(<ChatView terminalId="t1" />);
    fireEvent.click(await screen.findByRole('button', { name: /resume from summary/i }));
    expect(await screen.findByText(/No live structured session to compact/)).toBeInTheDocument();
  });

  // Regression guard: PaneTree/PaneFrame render <TabHost terminalId={tabId}/> with no `key`,
  // so reassigning a pane's tab updates terminalId on the SAME ChatView instance rather than
  // remounting it. The advice effect's `cancelled` closure flag correctly guards against an
  // in-flight response from the OLD terminalId landing late, but it never cleared previously
  // -resolved state — so switching in place from a thread that showed the card to one that
  // shouldn't left the old thread's stale card (its age/token numbers) rendering under the
  // new thread's identity. Uses `rerender` (not a fresh render) so the same component
  // instance is reused, actually exercising the in-place-switch path.
  it('clears a stale card from the previous thread when switching terminalId in place', async () => {
    vi.spyOn(api, 'getResumeAdvice').mockImplementation(async (id: string) =>
      id === 't1'
        ? { shouldPrompt: true, ageMinutes: 4560, contextTokens: 134_000 }
        : { shouldPrompt: false, ageMinutes: 0, contextTokens: 0 },
    );
    const { rerender } = render(<ChatView terminalId="t1" />);
    expect(await screen.findByRole('button', { name: /resume from summary/i })).toBeInTheDocument();

    rerender(<ChatView terminalId="t2" />);
    await waitFor(() => expect(screen.queryByRole('button', { name: /resume from summary/i })).toBeNull());
  });
});

// Regression coverage for the two reported Pretty-mode bugs, both visible in one screenshot:
// a background-task notification rendered as a green user bubble full of raw XML, and the
// tool call directly beneath it rendered wrong.
describe('system-injected task notifications', () => {
  const NOTICE: ConvItem = {
    kind: 'notice',
    uuid: 'n1',
    text: 'Background command "Wait for the deploy to finish" completed (exit code 0)',
  };

  it('renders the summary as a muted notice, not a user bubble', () => {
    // Claude Code writes these as `role: 'user'` lines with no isMeta flag, so before the
    // fix they took the `kind: 'user'` path and got the human's right-aligned accent bubble.
    renderTimelineItems([NOTICE]);
    expect(screen.getByText(/Wait for the deploy to finish/)).toBeInTheDocument();
    // The bookkeeping XML the bubble used to display verbatim is gone.
    expect(screen.queryByText(/task-notification|tool-use-id|output-file/)).toBeNull();
  });

  it('does not break the assistant turn it interrupts', () => {
    // A real `user` turn flushes the group so it can render its own bubble. A notice must
    // NOT: the assistant acts on the notification in its very next block, and splitting the
    // column there would present one continuous turn as two.
    const before: ConvItem = { kind: 'assistant', uuid: 'a1', text: 'starting the deploy' };
    const after: ConvItem = { kind: 'assistant', uuid: 'a2', text: 'deploy is done' };
    const { container } = renderTimelineItems([before, NOTICE, after]);
    // One assistant column, not two — MessageScroller.Item is the per-group wrapper.
    expect(container.querySelectorAll('[data-message-id]').length).toBe(1);
  });

  it('still gives a genuine human turn its own bubble', () => {
    const human: ConvItem = { kind: 'user', uuid: 'u1', text: 'ship it' };
    const assistant: ConvItem = { kind: 'assistant', uuid: 'a1', text: 'on it' };
    const { container } = renderTimelineItems([human, assistant]);
    expect(container.querySelectorAll('[data-message-id]').length).toBe(2);
  });
});

describe('tool rows with no tool ids (REST-paged history)', () => {
  // conversation/transcript.ts emits no toolId on either side, so the tool pairs with its
  // result by array adjacency. The `toolIds.has(...)` guard can only recognize an ID-based
  // pairing, so the same output used to render twice: folded into the tool row's "N lines",
  // then again as a stray "Output · N lines" row directly beneath it.
  it('renders an adjacency-paired result once, not twice', () => {
    const tool: ConvItem = { kind: 'tool', uuid: 't1', toolName: 'Bash', toolDetail: 'cat /tmp/out' };
    const result: ConvItem = { kind: 'tool-result', uuid: 'r1', text: 'line one\nline two' };
    renderTimelineItems([tool, result]);
    expect(screen.getByText('Bash')).toBeInTheDocument();
    expect(screen.getByText('2 lines')).toBeInTheDocument();
    // The duplicate standalone row is gone.
    expect(screen.queryByText(/^Output$/)).toBeNull();
  });

  it('still renders an ORPHAN result standalone', () => {
    // No preceding tool to claim it — dropping it would lose output entirely.
    const orphan: ConvItem = { kind: 'tool-result', uuid: 'r1', text: 'stray output' };
    renderTimelineItems([orphan]);
    expect(screen.getByText('Output')).toBeInTheDocument();
  });

  it('keeps the tool NAME intact when the detail is long', () => {
    // The name span used to be `flex: 0 1 auto`; CSS apportions shrinkage by flex-basis, so
    // a long command clipped "Bash" to "B…". It is now flexShrink: 0.
    const tool: ConvItem = {
      kind: 'tool', uuid: 't1', toolName: 'Bash',
      toolDetail: 'cat /private/tmp/claude-501/-Users-someone-Sites-explorer/7ff14008-0121-41f7-9dff-e6f82f1eace2/tasks/bdjq1tq9y.output',
    };
    renderTimelineItems([tool, { kind: 'tool-result', uuid: 'r1', text: 'ok' }]);
    const name = screen.getByText('Bash');
    expect(name).toBeInTheDocument();
    expect(name.style.flexShrink).toBe('0');
  });
});

// The Pretty composer takes prose only — no shell input ever reaches it, so spelling help
// is unconditional here and has no toggle (unlike the CLI/PTY composer, whose "Aa" key
// turns it off for a run of shell commands). autoCapitalize stays off in both, so a path
// or command name pasted mid-message is not altered.
test('the Pretty composer always spell-checks and autocorrects, and never auto-capitalises', async () => {
  render(<ChatView terminalId="t1" />);
  const ta = await screen.findByPlaceholderText('Message…');
  expect(ta.getAttribute('spellcheck')).toBe('true');
  expect(ta.getAttribute('autocorrect')).toBe('on');
  expect(ta.getAttribute('autocapitalize')).toBe('off');
});

test('the Pretty composer is the shared ChatGPT-style composer: + | text | mic | round up-arrow send', async () => {
  // 2026-11-05: David asked for every composer to look like ChatGPT's (it replaced the
  // 2026-08 single-row layout he had kept until then).
  render(<ChatView terminalId="t1" />);
  const ta = await screen.findByPlaceholderText('Message…');
  expect(screen.getByTestId('pill-composer')).toContainElement(ta);
  expect(screen.getByRole('button', { name: 'More input options' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Dictate' })).toBeInTheDocument();
  const send = screen.getByTitle('Send');
  expect(send.style.borderRadius).toBe('50%');
  expect(ta.style.minHeight).toBe(send.style.height); // one line is exactly one key tall
});

// The composer key is dual-purpose: it offers Stop only in the one state where there is
// nothing to send and something to stop. Typing must always win, so a mid-turn follow-up
// (which the CLI queues) is never blocked by the key having become a Stop.
describe('ChatView — composer stop key', () => {
  async function sendATurn() {
    vi.spyOn(api, 'sendStructuredMessage').mockResolvedValue(undefined as never);
    const utils = render(<ChatView terminalId="t1" />);
    const ta = await screen.findByPlaceholderText('Message…');
    fireEvent.change(ta, { target: { value: 'hello' } });
    fireEvent.click(screen.getByTitle('Send'));
    return { ...utils, ta };
  }

  it('offers Stop once a turn is in flight and the composer has emptied', async () => {
    await sendATurn();
    expect(await screen.findByTitle('Stop')).toBeInTheDocument();
    expect(screen.queryByTitle('Send')).toBeNull();
  });

  it('interrupts the turn — it must NOT kill the thread', async () => {
    const interrupt = vi.spyOn(api, 'interrupt').mockResolvedValue(undefined as never);
    const stopTerminal = vi.spyOn(api, 'stopTerminal').mockResolvedValue(undefined as never);
    await sendATurn();
    fireEvent.click(await screen.findByTitle('Stop'));
    expect(interrupt).toHaveBeenCalledWith('t1');
    expect(stopTerminal).not.toHaveBeenCalled();
  });

  it('reverts to Send the moment you type, so a mid-turn message can still go out', async () => {
    const { ta } = await sendATurn();
    await screen.findByTitle('Stop');
    fireEvent.change(ta, { target: { value: 'follow-up' } });
    expect(screen.getByTitle('Send')).toBeInTheDocument();
    expect(screen.queryByTitle('Stop')).toBeNull();
  });

  it('never offers Stop on an idle thread', async () => {
    render(<ChatView terminalId="t1" />);
    await screen.findByPlaceholderText('Message…');
    expect(screen.getByTitle('Send')).toBeInTheDocument();
    expect(screen.queryByTitle('Stop')).toBeNull();
  });
});

// An empty item list means "no messages yet" ONLY when the socket is open. While the app
// is (re)connecting the history simply hasn't replayed — the old render said "Send a
// message to start the conversation" over threads that were full of messages.
describe('ChatView — mid-compaction timeline split', () => {
  // A message sent DURING a native compaction is echoed into the item list immediately,
  // but the CLI holds it on stdin until the compaction ends. Plain arrival order rendered
  // it ABOVE the bottom-left "Compacting context…" row, which read as "sent". The fix
  // pins a full-width CompactingBar at the point the compaction began and renders the
  // queued turns BELOW it.
  function mountWithEvents() {
    let onEvent: (e: unknown) => void = () => {};
    vi.spyOn(sock, 'openStructuredSocket').mockImplementation((opts: any) => {
      onEvent = opts.onEvent;
      return { close: () => {} } as any;
    });
    const utils = render(<ChatView terminalId="t1" />);
    return { ...utils, emit: (e: unknown) => onEvent(e) };
  }
  const user = (text: string, uuid: string) => ({ type: 'user', uuid, message: { content: [{ type: 'text', text }] } });

  test('queued turns render below the bar; the bar clears when compaction ends', async () => {
    const { emit } = mountWithEvents();
    const { act } = await import('@testing-library/react');
    act(() => { emit(user('before compaction', 'u1')); });
    act(() => { emit({ type: 'system', subtype: 'status', status: 'compacting' }); });
    act(() => { emit(user('queued hello', 'u2')); });

    const bar = await screen.findByText('Compacting context…');
    expect(screen.getByText(/The message below sends when compacting finishes/)).toBeInTheDocument();
    // DOM order is the contract: before-turn → bar → queued turn.
    const before = screen.getByText('before compaction');
    const queued = screen.getByText('queued hello');
    expect(before.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar.compareDocumentPosition(queued) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Compaction ends → the bar goes away and the timeline re-merges in order.
    act(() => { emit({ type: 'system', subtype: 'status', status: null, compact_result: 'success' }); });
    expect(screen.queryByText('Compacting context…')).toBeNull();
    expect(screen.getByText('queued hello')).toBeInTheDocument();
  });

  test('a compaction with nothing queued shows the bar without the queue caption', async () => {
    const { emit } = mountWithEvents();
    const { act } = await import('@testing-library/react');
    act(() => { emit({ type: 'system', subtype: 'status', status: 'compacting' }); });
    expect(await screen.findByText('Compacting context…')).toBeInTheDocument();
    expect(screen.queryByText(/sends when compacting finishes/)).toBeNull();
  });
});

describe('ChatView — empty list vs reconnecting', () => {
  test('while the socket is (re)connecting, an empty chat shows a centered Reconnecting state', async () => {
    const { useConnection } = await import('../../../stores/connection');
    useConnection.setState({ status: 'connecting' });
    render(<ChatView terminalId="t1" />);
    expect(await screen.findByText('Reconnecting…')).toBeInTheDocument();
    expect(screen.queryByText(/start the conversation/i)).toBeNull();
  });

  test('with the socket open, an empty chat is genuinely empty and says so', async () => {
    const { useConnection } = await import('../../../stores/connection');
    useConnection.setState({ status: 'open' });
    render(<ChatView terminalId="t1" />);
    expect(await screen.findByText(/start the conversation/i)).toBeInTheDocument();
    expect(screen.queryByText('Reconnecting…')).toBeNull();
  });
});

// ---- Back-ports from the Control Plane composer/stream (parity in the other direction) ----
describe('ChatView — composer back-ports', () => {
  it('does not send mid-IME-composition: Enter there commits the CJK candidate, not the turn', () => {
    const spy = vi.spyOn(api, 'sendStructuredMessage').mockResolvedValue(undefined as never);
    render(<ChatView terminalId="t1" />);
    const ta = screen.getByPlaceholderText('Message…');
    fireEvent.change(ta, { target: { value: '日本語' } });
    fireEvent.keyDown(ta, { key: 'Enter', isComposing: true });
    expect(spy).not.toHaveBeenCalled();
    fireEvent.keyDown(ta, { key: 'Enter' });
    expect(spy).toHaveBeenCalledWith('t1', '日本語');
  });

  it('shows the OS-aware send hint on the status row', () => {
    render(<ChatView terminalId="t1" />);
    expect(screen.getByText(/(⌘|Ctrl\+)↵ send/)).toBeInTheDocument();
  });
});

describe('ChatView — paint-settle gate (back-port of the Stream reveal latch)', () => {
  it('hides the scroller until the open burst settles, then reveals it', () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<ChatView terminalId="t1" />);
      // Hidden through the replay burst — the reader must never watch the catch-up jumps.
      expect(container.querySelector('[style*="visibility: hidden"]')).not.toBeNull();
      act(() => { vi.advanceTimersByTime(250); }); // quiet window (180ms) elapses
      expect(container.querySelector('[style*="visibility: hidden"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ChatView — the active model in Pretty', () => {
  it('the status row shows the model chip for an agent thread, with the saved model before any frame', async () => {
    const { useTabs } = await import('../../../stores/tabs');
    useTabs.setState({ byProject: { s1: [{ id: 'tm', sessionId: 's1', type: 'claude-code', label: 'T', pid: 1, externalId: 'e', workingDir: null, status: 'waiting', createdAt: '', config: { transport: 'structured', model: 'sonnet' }, archivedAt: null, sortOrder: 0 }] } } as any);
    render(<ChatView terminalId="tm" />);
    expect(screen.getByRole('button', { name: 'Model: Sonnet' })).toBeInTheDocument();
  });

  it('a "Model switched" line renders in the timeline', () => {
    renderTimelineItems([{ kind: 'user', text: 'hi' }, { kind: 'system', systemKind: 'model', text: 'claude-haiku-5-5' }]);
    expect(screen.getByText('Model switched to Haiku 5.5')).toBeInTheDocument();
  });
});

describe('a signed-out Claude thread in Pretty', () => {
  const failed: ConvItem = { kind: 'result', isError: true, text: 'Failed to authenticate: OAuth session expired and could not be refreshed' };
  const renderWith = (items: ConvItem[], loginItem: ConvItem | null) => render(
    <MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
      {renderTimeline(items, () => {}, new Set(), undefined, loginItem, undefined, { authCard: <div>CARD</div> })}
    </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>,
  );

  it('the card stands only at the latest failed result; an older one keeps its error line', () => {
    const older: ConvItem = { ...failed };
    renderWith([older, { kind: 'user', text: 'again' }, failed], failed);
    expect(screen.getAllByText('CARD')).toHaveLength(1);
    expect(screen.getAllByText(/OAuth session expired/)).toHaveLength(1);
  });

  it('with a signed-out card, the card replaces the raw error line', () => {
    render(
      <MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
        {renderTimeline([{ kind: 'user', text: 'hi' }, failed], () => {}, new Set(), undefined, failed, undefined, { authCard: <div>CARD</div> })}
      </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>,
    );
    expect(screen.getByText('CARD')).toBeInTheDocument();
    expect(screen.queryByText(/OAuth session expired/)).toBeNull();
  });

  it('a daemon auth_required marks the last error of ANY harness; nothing once a turn succeeded', () => {
    const codexErr: ConvItem = { kind: 'result', isError: true, text: 'unexpected status 401 Unauthorized' };
    expect(loginItemFor('codex', [codexErr], true)).toBe(codexErr);
    expect(loginItemFor('grok', [codexErr, { kind: 'result', isError: false }], true)).toBeNull();
  });

  // After a daemon restart the page has the failed turn and no auth_required event. The same card stands there, so
  // a sign-in that lands in another account than the thread's offers the move and never promises a send that fails.
  it.each(['Make default', 'Not now'])('with no auth_required event, sign-in to another account, %s: the card offers the move, not "send again"', async (choice) => {
    let cbs: any;
    vi.spyOn(sock, 'openStructuredSocket').mockImplementation((o: any) => { cbs = o; return { close: () => {} } as any; });
    const { api } = await import('../../../api/client');
    const { useTabs } = await import('../../../stores/tabs');
    const { useAccounts } = await import('../../../stores/accounts');
    const cli = { id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null };
    const made = { id: 'new1', label: 'Dispatch login' };
    const view = { claude: [cli], codex: [], defaults: { claude: 'cli', codex: 'cli' } };
    useAccounts.setState({ view } as any);
    vi.spyOn(api, 'getAccounts').mockResolvedValue({ ...view, claude: [cli, { ...made, isCli: false, addedAt: '2026-12-16' }], defaults: { claude: choice === 'Make default' ? 'new1' : 'cli', codex: 'cli' } } as any);
    vi.spyOn(api, 'claudeLoginStart').mockResolvedValue({ id: 'a1', status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null } as any);
    vi.spyOn(api, 'claudeLoginCode').mockResolvedValue({ id: 'a1', status: 'complete', url: null, error: null, account: { ...made, isDefault: false } } as any);
    vi.spyOn(api, 'accountsSetDefault').mockResolvedValue({} as any);
    useTabs.setState({ byProject: { s1: [{ id: 'tb', sessionId: 's1', type: 'claude-code', label: 'T', pid: 1, externalId: 'e', workingDir: null, status: 'waiting', createdAt: '', config: { transport: 'structured', accountId: 'cli' }, archivedAt: null, sortOrder: 0 }] } } as any);
    render(<ChatView terminalId="tb" />);
    act(() => cbs.onEvent({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }));
    const say = (id: string, text: string) => act(() => cbs.onEvent({ type: 'assistant', parent_tool_use_id: null, message: { id, role: 'assistant', content: [{ type: 'text', text }] } }));
    say('m1', 'The jira server answered 401.');
    say('m2', 'Not logged in · Please run /login');
    act(() => cbs.onEvent({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }));
    expect(await screen.findByText('The last turn failed on the login')).toBeInTheDocument(); // no account is blamed
    expect(screen.getByText('Not logged in · Please run /login')).toBeInTheDocument(); // once: on the card
    expect(screen.getByText('The jira server answered 401.')).toBeInTheDocument(); // the agent's own words stay
    const button = async (name: string) => (await screen.findByText(name)).closest('button')!; // the paint-settle gate keeps the scroller hidden at first
    fireEvent.click(await button('Sign in'));
    fireEvent.change(await screen.findByLabelText('Login code'), { target: { value: 'abc' } });
    fireEvent.click(await button('Submit code'));
    fireEvent.click(await button(choice));
    expect(await screen.findByText('Move this thread to “Dispatch login”')).toBeInTheDocument();
    expect(screen.queryByText(/Send your message again|Retry sends/)).toBeNull();
  });

  it('ChatView draws the signed-out card from a live system/auth_required event', async () => {
    let cbs: any;
    vi.spyOn(sock, 'openStructuredSocket').mockImplementation((o: any) => { cbs = o; return { close: () => {} } as any; });
    const { useTabs } = await import('../../../stores/tabs');
    const { useAccounts } = await import('../../../stores/accounts');
    useAccounts.setState({ view: { claude: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }], codex: [], defaults: { claude: 'cli', codex: 'cli' } } } as any);
    useTabs.setState({ byProject: { s1: [{ id: 'ta', sessionId: 's1', type: 'claude-code', label: 'T', pid: 1, externalId: 'e', workingDir: null, status: 'waiting', createdAt: '', config: { transport: 'structured' }, archivedAt: null, sortOrder: 0 }] } } as any);
    render(<ChatView terminalId="ta" />);
    act(() => cbs.onEvent({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }));
    act(() => cbs.onEvent({ type: 'assistant', parent_tool_use_id: null, error: 'authentication_failed', message: { id: 'm-syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } }));
    act(() => cbs.onEvent({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }));
    act(() => cbs.onEvent({ type: 'system', subtype: 'auth_required', provider: 'claude', accountId: 'cli', reason: 'The login is not valid' }));
    expect(await screen.findByText('CLI login (this computer) is signed out')).toBeInTheDocument();
    // hidden: the paint-settle gate keeps the scroller visibility:hidden for its first moments.
    expect(screen.getByText('Sign in').closest('button')).not.toBeNull();
    expect(screen.queryByText('Not logged in · Please run /login')).toBeNull();
  });

  it('authProseToHide: the login-error prose of the CLI in the failed turn goes with the card', () => {
    const u: ConvItem = { kind: 'user', text: 'hi' };
    const prose: ConvItem = { kind: 'assistant', text: 'Not logged in · Please run /login' };
    const real: ConvItem = { kind: 'assistant', text: 'Here is the plan.' };
    expect([...authProseToHide([u, real, prose, failed], failed)]).toEqual([prose]);
    expect(authProseToHide([u, prose, failed], null).size).toBe(0);
    // A turn that worked ends the search: its prose is never touched.
    expect([...authProseToHide([prose, { kind: 'result', isError: false }, u, failed], failed)]).toEqual([]);
    // A second copy of the user message between prose and result (REST page + ws replay) does not stop it.
    expect([...authProseToHide([u, prose, u, failed], failed)]).toEqual([prose]);
  });

  it('loginItemFor picks the last result only for a Claude thread and only for a login error', () => {
    const ok: ConvItem = { kind: 'result', isError: false, text: '' };
    expect(loginItemFor('claude-code', [failed])).toBe(failed);
    expect(loginItemFor('codex', [failed])).toBeNull();
    expect(loginItemFor('claude-code', [failed, ok])).toBeNull();
    expect(loginItemFor('claude-code', [{ kind: 'result', isError: true, text: 'the process exited (1)' }])).toBeNull();
    // A 401 or an OAuth word of something else is not the Claude login: the error line stays.
    expect(loginItemFor('claude-code', [{ kind: 'result', isError: true, text: 'Error: MCP server jira returned 401' }])).toBeNull();
    expect(loginItemFor('claude-code', [{ kind: 'result', isError: true, text: 'The oauth callback at /login timed out' }])).toBeNull();
  });
});

describe('renderTimeline — ext.frame and ext.prose (the hooks Chat uses)', () => {
  const draw = (items: ConvItem[], ext: Parameters<typeof renderTimeline>[6]) => render(
    <MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
      {renderTimeline(items, () => {}, new Set(), undefined, null, undefined, ext)}
    </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>,
  );
  it('frames each drawn unit with the items it draws: a call with its result, a run with its results', () => {
    const items: ConvItem[] = [
      { kind: 'user', text: 'go', uuid: 'u1' },
      { kind: 'user', text: 'pic', uuid: 'u2' },
      { kind: 'image', imageUrl: 'data:image/png;base64,AAAA', imageFromUser: true, uuid: 'img' },
      { kind: 'assistant', text: 'ok', uuid: 'a1' },
      { kind: 'tool', toolName: 'Bash', toolId: 'b1', toolInput: '{"command":"ls"}', uuid: 'tb' },
      { kind: 'tool-result', toolId: 'b1', text: 'x', uuid: 'rb' },
      { kind: 'tool', toolName: 'Read', toolId: 'r1', toolInput: '{}', uuid: 'tr1' },
      { kind: 'tool', toolName: 'Read', toolId: 'r2', toolInput: '{}', uuid: 'tr2' },
      { kind: 'tool-result', toolId: 'r1', text: 'one', uuid: 'rr1' },
      { kind: 'tool-result', toolId: 'gone', text: 'orphan', uuid: 'ro' },
    ];
    const seen: string[][] = [];
    draw(items, { frame: (covered, node) => { seen.push(covered.map((c) => c.uuid!)); return <div data-framed={covered.map((c) => c.uuid).join(',')}>{node}</div>; } });
    expect(seen).toEqual([['u1'], ['u2'], ['img'], ['a1'], ['tb', 'rb'], ['tr1', 'rr1', 'tr2'], ['ro']]);
    expect(document.querySelector('[data-framed="u1"]')?.textContent).toContain('go');
    expect(document.querySelector('[data-framed="a1"]')?.textContent).toContain('ok');
  });
  it('frame changes nothing else: same rows, same order, same grouping', () => {
    const items: ConvItem[] = [{ kind: 'user', text: 'a', uuid: 'u' }, { kind: 'assistant', text: 'b', uuid: 'x' }, { kind: 'assistant', text: 'c', uuid: 'y' }];
    const plain = draw(items, undefined);
    const ids = [...plain.container.querySelectorAll('[data-message-id]')].map((e) => e.getAttribute('data-message-id'));
    plain.unmount();
    const framed = draw(items, { frame: (_c, node) => <span>{node}</span> });
    expect([...framed.container.querySelectorAll('[data-message-id]')].map((e) => e.getAttribute('data-message-id'))).toEqual(ids);
    // A turn's row has the id of its FIRST item (it kept changing to the newest one before 2026-11-27).
    expect(ids).toEqual(['u', 'x']);
  });
  it('prose is given the item its text came from', () => {
    draw([{ kind: 'assistant', text: 'hello', uuid: 'a7' }], { prose: (text, item) => <p>{`${item.uuid}: ${text}`}</p> });
    expect(screen.getByText('a7: hello')).toBeInTheDocument();
  });
});

// An open thought or stray tool result used to snap shut while the turn streamed (2026-11-06):
// every appended block re-anchors the turn's MessageScroller.Item key, and the whole-message
// event upgrades every block's uuid from its `s-` key to the message uuid. Both remount the row,
// and a plain useState inside it forgot the reader's click. The open state now lives under the
// block's stable key (toolId, else the first streamed key kept as `blockKey`, else uuid).
describe('an open thought and tool result stay open while the turn streams (2026-11-06)', () => {
  const thought = (over: Partial<ConvItem>): ConvItem => ({ kind: 'thinking', text: 'Let me think about the plan here', ...over });

  it('a thought stays open after its uuid is upgraded and another block is appended', () => {
    const { rerender } = renderTimelineItems([{ kind: 'user', text: 'q', uuid: 'u0' }, thought({ uuid: 's-1-0' })]);
    fireEvent.click(screen.getByRole('button', { name: /Let me think/ }));
    expect(screen.getByText('Thinking')).toBeInTheDocument(); // the header shows only while open
    const open = (items: ConvItem[]) => rerender(
      <MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
        {renderTimeline(items, () => {}, new Set())}
      </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>,
    );
    // The model keeps writing: a text block lands after the thought (the group key moves to it).
    open([{ kind: 'user', text: 'q', uuid: 'u0' }, thought({ uuid: 's-1-0' }), { kind: 'assistant', text: 'Here is the plan', uuid: 's-1-1' }]);
    expect(screen.getByText('Thinking')).toBeInTheDocument();
    // The whole-message event upgrades both blocks to the message uuid; the first key is kept.
    open([{ kind: 'user', text: 'q', uuid: 'u0' }, thought({ uuid: 'm1', blockKey: 's-1-0' }), { kind: 'assistant', text: 'Here is the plan', uuid: 'm1', blockKey: 's-1-1' }]);
    expect(screen.getByText('Thinking')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Thinking/ }));
    expect(screen.queryByText('Thinking')).toBeNull();
  });

  it('two thoughts of one message open and close on their own', () => {
    renderTimelineItems([
      { kind: 'user', text: 'q', uuid: 'u0' },
      thought({ uuid: 'm1', blockKey: 's-2-0', text: 'First thought about apples' }),
      { kind: 'assistant', text: 'between', uuid: 'm1', blockKey: 's-2-1' },
      thought({ uuid: 'm1', blockKey: 's-2-2', text: 'Second thought about pears' }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: /First thought/ }));
    expect(screen.getAllByText('Thinking')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Second thought/ })).toBeInTheDocument(); // still folded
  });
});


// W1-F: ChatView renders for many reasons that do not touch the transcript (busy, the context
// meter, the reveal latch, a parent render). None of them may walk the items again.
describe('ChatView memoizes the timeline (W1-F)', () => {
  let onEvent: ((e: any) => void) | undefined;
  beforeEach(() => {
    onEvent = undefined;
    vi.spyOn(sock, 'openStructuredSocket').mockImplementation((h: any) => { onEvent = h.onEvent; return { close: () => {} } as any; });
    vi.spyOn(api, 'getResumeAdvice').mockResolvedValue({ shouldPrompt: false, ageMinutes: 0, contextTokens: 0 });
    useTabs.setState({ byProject: { s1: [{ id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', status: 'waiting', config: { transport: 'structured' } } as any] } } as never);
  });
  const say = (uuid: string, text: string) => act(() => { onEvent!({ type: 'assistant', uuid, message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } }); });

  it('the timeline node is reused between two renders with equal items', async () => {
    const { rerender } = render(<ChatView terminalId="t1" />);
    await screen.findByPlaceholderText('Message…');
    say('a1', 'first answer');
    const node = screen.getByText('first answer');
    const before = walks.n;

    rerender(<ChatView terminalId="t1" />);                                              // a parent render
    act(() => { useTabs.getState().applyEvent({ type: 'terminal:status', terminalId: 't1', status: 'working' }); });   // the thread's own status

    expect(walks.n).toBe(before);                        // no new walk
    expect(screen.getByText('first answer')).toBe(node); // and the same DOM node
  });

  it('a new turn walks the timeline again and keeps the row of the earlier turn', async () => {
    render(<ChatView terminalId="t1" />);
    await screen.findByPlaceholderText('Message…');
    say('a1', 'first answer');
    // A user turn closes the first assistant group. (Inside ONE turn the group is keyed by its
    // last item, on purpose, so an appended block remounts that group: see renderTimeline.)
    act(() => { onEvent!({ type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'next question' }] } }); });
    const node = screen.getByText('first answer');
    const before = walks.n;
    say('a2', 'second answer');
    expect(walks.n).toBeGreaterThan(before);
    expect(screen.getByText('second answer')).toBeInTheDocument();
    expect(screen.getByText('first answer')).toBe(node);
  });

  it('a new turn does not render the prose of an earlier turn again (memoized leaf rows)', async () => {
    render(<ChatView terminalId="t1" />);
    await screen.findByPlaceholderText('Message…');
    say('a1', 'first answer');
    act(() => { onEvent!({ type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'next question' }] } }); });
    const before = prose['first answer'];
    say('a2', 'second answer');
    say('a3', 'third answer');
    expect(prose['third answer']).toBeGreaterThan(0);
    expect(prose['first answer']).toBe(before);
  });
});

// W2-I: the paint-settle gate hid every open for 180 ms. A thread with cached items shows them at once.
describe('ChatView opens from the view cache (W2-I)', () => {
  beforeEach(() => {
    vi.spyOn(sock, 'openStructuredSocket').mockImplementation(() => ({ close: () => {} }) as any);
    vi.spyOn(api, 'getResumeAdvice').mockResolvedValue({ shouldPrompt: false, ageMinutes: 0, contextTokens: 0 });
    useTabs.setState({ byProject: { s1: [{ id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', status: 'waiting', config: { transport: 'structured' } } as any] } } as never);
  });
  const hiddenAncestor = (el: HTMLElement) => { for (let n: HTMLElement | null = el; n; n = n.parentElement) if (n.style.visibility === 'hidden') return true; return false; };

  it('cached items are visible on the first render, before any socket event', async () => {
    const { threadViewCache } = await import('../../../lib/threadViewCache');
    threadViewCache.put('t1', [{ kind: 'assistant', text: 'cached answer', uuid: 'a1' }]);
    render(<ChatView terminalId="t1" />);
    const node = screen.getByText('cached answer'); // synchronous: the first render
    expect(hiddenAncestor(node)).toBe(false);
  });

  it('a thread with no cached items keeps the gate closed until the replay settles (unchanged)', async () => {
    const { container } = render(<ChatView terminalId="t1" />);
    await screen.findByPlaceholderText('Message…');
    expect([...container.querySelectorAll<HTMLElement>('*')].some((n) => n.style.visibility === 'hidden')).toBe(true);
  });
});

// Newest first (2026-11-12): the newest window paints at once, and the top of the view says where it is.
describe('ChatView — newest first', () => {
  let opts: any;
  beforeEach(() => {
    vi.spyOn(sock, 'openStructuredSocket').mockImplementation((o: any) => { opts = o; return { close: () => {} } as any; });
    vi.spyOn(api, 'getResumeAdvice').mockResolvedValue({ shouldPrompt: false, ageMinutes: 0, contextTokens: 0 });
    useTabs.setState({ byProject: { s1: [{ id: 'tn', sessionId: 's1', type: 'grok', label: 'T', status: 'waiting', config: { transport: 'structured' } } as any] } } as never);
  });
  const hidden = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('*')].some((n) => n.style.visibility === 'hidden');
  const user = (seq: number, text: string) => ({ seq, kind: 'user', at: '', payload: { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } } });

  it('content opens the gate on the next tick, not after a quiet window', () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<ChatView terminalId="tn" />);
      act(() => { opts.onJournal({ type: 'journal', reset: true, after: null, items: [user(1, 'newest question')], firstSeq: 1, lastSeq: 1, hasMore: false }); });
      act(() => { vi.advanceTimersByTime(1); });
      expect(hidden(container)).toBe(false);
      expect(screen.getByText('newest question')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the top says "Start of the thread" when nothing older is left, and offers "Load earlier messages" when there is', () => {
    vi.spyOn(api, 'getJournal').mockReturnValue(new Promise(() => {}) as any);
    const { unmount } = render(<ChatView terminalId="tn" />);
    act(() => { opts.onJournal({ type: 'journal', reset: true, after: null, items: [user(1, 'only one')], firstSeq: 1, lastSeq: 1, hasMore: false }); });
    expect(screen.getByTestId('thread-start')).toBeInTheDocument();
    expect(screen.queryByText('Load earlier messages')).toBeNull();
    unmount();
    render(<ChatView terminalId="tn" />);
    act(() => { opts.onJournal({ type: 'journal', reset: true, after: null, items: [user(250, 'newest')], firstSeq: 1, lastSeq: 250, hasMore: true }); });
    expect(screen.queryByTestId('thread-start')).toBeNull();
  });
});

// Owner, 2026-11-20: "when I enlarge a photo in Pretty mode, a new line closes the modal". The viewer
// lives above the rows (ImageViewerHost, as in Chat), so a new line that redraws the rows keeps it open.
describe('ChatView — an enlarged photo stays open while new lines arrive', () => {
  test('a photo opened in the chat stays open when the assistant writes a new line', async () => {
    let onEvent: (e: unknown) => void = () => {};
    vi.spyOn(sock, 'openStructuredSocket').mockImplementation((opts: any) => { onEvent = opts.onEvent; return { close: () => {} } as any; });
    render(<ChatView terminalId="t1" />);
    // A screenshot a tool returned sits in the assistant's turn; new lines of the same turn redraw that turn.
    act(() => { onEvent({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'take a screenshot' }] } }); });
    act(() => { onEvent({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'tool_use', id: 'shot', name: 'Screenshot', input: {} }] } }); });
    act(() => { onEvent({ type: 'user', uuid: 'r1', message: { content: [{ type: 'tool_result', tool_use_id: 'shot', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] } }); });
    fireEvent.click(await screen.findByRole('button', { name: /^Open image/ }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => { onEvent({ type: 'assistant', uuid: 'a2', message: { content: [{ type: 'text', text: 'A new line.' }] } }); });
    await screen.findByText('A new line.');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

// Viewer messages (owner decision 2026-12-01, "the look of A but B"): the share cards sit in the
// transcript at the bottom of the timeline, where the message will land, not in a tray above the composer.
describe('ChatView — share cards at the bottom of the timeline', () => {
  let onEvent: ((e: any) => void) | undefined;
  beforeEach(async () => {
    onEvent = undefined;
    vi.spyOn(sock, 'openStructuredSocket').mockImplementation((h: any) => { onEvent = h.onEvent; return { close: () => {} } as any; });
    vi.spyOn(api, 'getResumeAdvice').mockResolvedValue({ shouldPrompt: false, ageMinutes: 0, contextTokens: 0 });
    useTabs.setState({ byProject: { s1: [{ id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', status: 'working', config: { transport: 'structured' } } as any] } } as never);
    const { useShares } = await import('../../../stores/shares');
    const { sharesFixture } = await import('../../../test/shareFixture');
    useShares.setState({ live: { t1: sharesFixture({ interact: { viewers: [{ vid: 'v1', name: 'Ann' }], pending: [{ pid: 'p1', vid: 'v1', name: 'Ann', text: 'Run the share tests', reason: '', at: 1, rev: 1 }] } }) }, started: true });
  });
  afterEach(async () => {
    const { useShares } = await import('../../../stores/shares');
    useShares.setState({ live: {}, started: false });
  });

  it('the card is a timeline row after the last message and the Working row, and before the composer', async () => {
    render(<ChatView terminalId="t1" />);
    const box = await screen.findByPlaceholderText('Message…');
    act(() => { onEvent!({ type: 'assistant', uuid: 'a1', message: { id: 'm-a1', role: 'assistant', content: [{ type: 'text', text: 'the last answer' }] } }); });
    const card = await screen.findByTestId('share-prompt-card');
    expect(card.closest('[data-message-id="__share-prompts"]')).toBeTruthy();
    const last = screen.getByText('the last answer');
    expect(last.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const working = document.querySelector('[data-message-id="__working"]');
    if (working) expect(working.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The row is the last one in the transcript.
    const rows = Array.from(document.querySelectorAll('[data-message-id]'));
    expect(rows[rows.length - 1].getAttribute('data-message-id')).toBe('__share-prompts');
  });

  it('no message on its way: no share row in the timeline', async () => {
    const { useShares } = await import('../../../stores/shares');
    useShares.setState({ live: {}, started: true });
    render(<ChatView terminalId="t1" />);
    await screen.findByPlaceholderText('Message…');
    expect(document.querySelector('[data-message-id="__share-prompts"]')).toBeNull();
    expect(screen.queryByTestId('share-approval-cards')).toBeNull();
  });
});
