// Chat's list drawn through the thread view's renderTimeline (timeline.tsx): the Chat-only views
// that ride on its hooks, and the scroll ids search jumps use.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MessageScroller } from '@shadcn/react/message-scroller';
import { ChatTimeline } from './timeline';
import { useEndless } from '../../stores/endless';
import { useThreadStatus } from '../../stores/threadStatus';
import * as open from './openThread';
import type { EndlessMessage } from '../../api/types';
import { setFoldsOpenForTest } from '../tabs/chat/timeline/activityFold';
import { setToolLookForTest as pinToolLook } from '../tabs/chat/timeline/toolLook';
import { beforeAll as pinBeforeAll, afterAll as pinAfterAll } from 'vitest';
// These tests read the markup of the look shipped before G (raw tool names, "Read ×2"). G is the
// default now (toolLook.ts); toolLook.test.tsx tests the same behaviors on G's rows.
pinBeforeAll(() => pinToolLook('current'));
pinAfterAll(() => pinToolLook(null));

const m = (i: number, kind: EndlessMessage['kind'], text: string, over: Partial<EndlessMessage> = {}): EndlessMessage => ({ i, kind, text, size: text.length, project: null, projectName: null, ref: null, media: [], createdAt: 0, ...over });

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
});

beforeEach(() => {
  vi.restoreAllMocks();
  useEndless.setState({ threads: [], projects: [] });
  useThreadStatus.setState({ byTerminal: {} });
  // A tool strip folds under one row (activityFold.tsx). These tests are about the rows and ids
  // inside it, so each untouched fold starts open, except where a test says otherwise.
  setFoldsOpenForTest(true);
});

/** Tap open every closed activity fold, as the reader does before opening a call inside one. */
function openFolds() {
  for (const row of screen.queryAllByTestId('activity-fold-row')) {
    if (row.getAttribute('aria-expanded') === 'false') fireEvent.click(row);
  }
}

const draw = (messages: EndlessMessage[], focus: number | null = null) => render(
  <MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
    <ChatTimeline messages={messages} focus={focus} />
  </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>,
);
const anchor = (key: number) => document.querySelector(`[data-message-id="m${key}"]`);

describe('ChatTimeline voice mark', () => {
  it('a user message sent by voice has the mark, a typed one has none', () => {
    draw([m(0, 'user', 'spoken words', { ref: 'voice' }), m(1, 'unii', 'reply'), m(2, 'user', 'typed words')]);
    const marks = screen.getAllByRole('img', { name: 'Sent by voice' });
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveAttribute('title', 'Sent by voice');
    expect(document.querySelector('[data-endless-i="0"]')).toContainElement(marks[0]);
    expect(document.querySelector('[data-endless-i="2"]')?.querySelector('[data-testid="voice-mark"]')).toBeNull();
  });
  it('the mark shares a line with the project label', () => {
    draw([m(0, 'user', 'spoken words', { ref: 'voice', project: 'p1', projectName: 'Studio' })]);
    const mark = screen.getByRole('img', { name: 'Sent by voice' });
    expect(mark.parentElement).toContainElement(screen.getByText('Studio'));
  });
  it('a ref on another kind of row is not a voice mark', () => {
    draw([m(0, 'unii', 'reply', { ref: 'voice' }), m(1, 'user', 'typed', { ref: 'thread-1' })]);
    expect(screen.queryByRole('img', { name: 'Sent by voice' })).toBeNull();
  });
});

describe('ChatTimeline voice work request', () => {
  const HEAD = 'Voice request. The owner talked this through with the voice assistant and said yes to start.';
  const TALK = "What was said (the transcript of the talk. The owner's words are the authority: do nothing that this talk does not support, and ask the owner if the brief goes beyond it):";
  const request = [HEAD, '', 'Brief (written by the voice assistant):', 'Fix the login form in Studio.', 'Do not release.', '', TALK, 'Owner: the login form is broken', 'Voice: Shall I start?', 'Owner: yes'].join('\n');
  const row = () => document.querySelector('[data-endless-i="0"]') as HTMLElement;

  it('the bubble shows the brief, and not the head, the labels or the talk', () => {
    draw([m(0, 'user', request, { ref: 'voice' })]);
    const bubble = screen.getByTestId('user-bubble');
    expect(bubble.textContent).toBe('Fix the login form in Studio.\nDo not release.');
    expect(row()).not.toHaveTextContent('Voice request.');
    expect(row()).not.toHaveTextContent('written by the voice assistant');
    expect(row()).not.toHaveTextContent('the transcript of the talk');
    // The voice mark stays.
    expect(row()).toContainElement(screen.getByRole('img', { name: 'Sent by voice' }));
  });

  it('the talk is folded under "What was said", closed at first, and a tap opens and closes it', () => {
    draw([m(0, 'user', request, { ref: 'voice' })]);
    const toggle = screen.getByRole('button', { name: 'What was said' });
    expect(row()).toContainElement(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/the login form is broken/)).toBeNull();
    expect(screen.queryByText(/Shall I start/)).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const talk = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(Array.from(talk.children).map((line) => line.textContent)).toEqual(['Owner: the login form is broken', 'Voice: Shall I start?', 'Owner: yes']);
    // The label line in parentheses is never shown.
    expect(row()).not.toHaveTextContent('the transcript of the talk');
    // The talk is not in the bubble.
    expect(screen.getByTestId('user-bubble')).not.toHaveTextContent('Shall I start');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/Shall I start/)).toBeNull();
  });

  it('an old plain voice row renders whole, with the mark and no fold', () => {
    draw([m(0, 'user', 'fix the login form in Studio', { ref: 'voice' })]);
    expect(screen.getByTestId('user-bubble').textContent).toBe('fix the login form in Studio');
    expect(screen.getByRole('img', { name: 'Sent by voice' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'What was said' })).toBeNull();
  });

  it('a voice row with one marker only renders whole', () => {
    const half = [HEAD, '', 'Brief (written by the voice assistant):', 'Fix it.'].join('\n');
    draw([m(0, 'user', half, { ref: 'voice' })]);
    expect(screen.getByTestId('user-bubble').textContent).toBe(half);
    expect(screen.queryByRole('button', { name: 'What was said' })).toBeNull();
  });

  it('a typed message with the same text is not folded', () => {
    draw([m(0, 'user', request)]);
    expect(screen.getByTestId('user-bubble').textContent).toBe(request);
    expect(screen.queryByRole('button', { name: 'What was said' })).toBeNull();
  });
});

describe('ChatTimeline scroll ids (search jumps, MemorySearch)', () => {
  it('every message has its m<i> id, also inside a grouped turn; a folded result has none of its own', () => {
    draw([m(0, 'user', 'hi'), m(1, 'unii', 'one'), m(2, 'tool', 'Bash {"command":"ls"}'), m(3, 'echo', 'out'), m(4, 'unii', 'two')]);
    for (const k of [0, 1, 2, 4]) expect(anchor(k)).not.toBeNull();
    expect(anchor(3)).toBeNull();
  });
  it('each call of a same-tool run keeps its own id', () => {
    draw([m(0, 'tool', 'Read {"file_path":"/a"}'), m(1, 'tool', 'Read {"file_path":"/b"}'), m(2, 'echo', 'A'), m(3, 'echo', 'B')]);
    expect(anchor(0)).not.toBeNull();
    expect(anchor(1)).not.toBeNull();
    expect(screen.getByText('×2')).toBeInTheDocument(); // the thread view's ToolGroup
  });
  it('the focus outlines its row; a folded result outlines its call', () => {
    const msgs = [m(0, 'unii', 'one'), m(1, 'tool', 'Bash {}'), m(2, 'echo', 'out')];
    const { unmount } = draw(msgs, 0);
    const outlined = () => [...document.querySelectorAll<HTMLElement>('[data-endless-i]')].filter((e) => e.style.outline.includes('solid')).map((e) => e.dataset.endlessI);
    expect(outlined()).toEqual(['0']);
    unmount();
    draw(msgs, 2);
    expect(outlined()).toEqual(['1']);
  });
  it('a call inside a closed fold has no id until the fold opens, and a search focus on it opens the fold', () => {
    setFoldsOpenForTest(false);
    const msgs = [m(700, 'unii', 'one'), m(701, 'tool', 'Bash {"command":"ls"}'), m(702, 'echo', 'out'), m(703, 'unii', 'two')];
    const { unmount } = draw(msgs);
    expect(screen.getByTestId('activity-fold')).toBeInTheDocument();
    expect(anchor(700)).not.toBeNull();
    expect(anchor(701)).toBeNull();
    unmount();
    draw(msgs, 702);
    expect(screen.getByTestId('activity-fold').dataset.open).toBe('true');
    expect(anchor(701)).not.toBeNull();
  });
  it('a fold the search opened closes on a tap and opens on the next; the jump target and its outline come back with it', () => {
    setFoldsOpenForTest(false);
    const msgs = [m(710, 'unii', 'one'), m(711, 'tool', 'Bash {"command":"ls"}'), m(712, 'echo', 'out'), m(713, 'unii', 'two')];
    const wrapAt = (focus: number | null) => (
      <MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
        <ChatTimeline messages={msgs} focus={focus} />
      </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>
    );
    const outlined = () => [...document.querySelectorAll<HTMLElement>('[data-endless-i]')].filter((e) => e.style.outline.includes('solid')).map((e) => e.dataset.endlessI);
    const { rerender } = render(wrapAt(712));
    expect(anchor(711)).not.toBeNull();
    expect(outlined()).toEqual(['711']);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    expect(screen.getByTestId('activity-fold').dataset.open).toBeUndefined();
    expect(anchor(711)).toBeNull();
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    expect(anchor(711)).not.toBeNull();
    expect(outlined()).toEqual(['711']);
    // Closed again, then the search moves away and comes back: the fold opens for the new jump.
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    rerender(wrapAt(710));
    rerender(wrapAt(712));
    expect(anchor(711)).not.toBeNull();
  });
});

describe('ChatTimeline: an open tool call keeps its scroll position when the next call arrives', () => {
  const wrap = (messages: EndlessMessage[]) => (
    <MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
      <ChatTimeline messages={messages} focus={null} />
    </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>
  );
  const long = Array.from({ length: 80 }, (_, n) => `line ${n}`).join('\n');
  const openBox = (container: HTMLElement) => container.querySelector('pre.hljs') as HTMLElement;
  // With the fold in place: the strip starts folded, and the reader taps it open first.
  beforeEach(() => setFoldsOpenForTest(false));
  // The open state lives in a store keyed by tool id (chat:t<i>): these i values are used by no other test.
  for (const name of ['Bash', 'Read']) {
    const base = name === 'Bash' ? 900 : 950;
    it(`${name} then ${name}: the open box is the same node, with the same scrollTop, and both ids stay reachable`, () => {
      const first = [m(base, 'user', 'go'), m(base + 1, 'tool', `${name} {"command":"one","file_path":"/one"}`), m(base + 2, 'echo', long)];
      const { container, rerender } = render(wrap(first));
      openFolds();
      const row = container.querySelector(`[data-message-id="m${base + 1}"]`) as HTMLElement;
      fireEvent.click(row.querySelector('button') as HTMLElement);
      const box = openBox(container);
      expect(box).not.toBeNull();
      box.scrollTop = 240;

      // The second call of the same tool starts: the lone call becomes a run of two.
      const second = [...first, m(base + 3, 'tool', `${name} {"command":"two","file_path":"/two"}`)];
      rerender(wrap(second));
      expect(openBox(container)).toBe(box);
      expect(box.scrollTop).toBe(240);
      expect(container.querySelector(`[data-message-id="m${base + 1}"]`)).toBe(row);
      expect(anchor(base + 3)).not.toBeNull();

      // Its result lands, then a third call joins the run.
      const third = [...second, m(base + 4, 'echo', 'done'), m(base + 5, 'tool', `${name} {"command":"three","file_path":"/three"}`)];
      rerender(wrap(third));
      expect(openBox(container)).toBe(box);
      expect(box.scrollTop).toBe(240);
      expect(anchor(base + 5)).not.toBeNull();
      // The later ids are overlays inside the unit, not wrappers around it.
      expect(row.contains(anchor(base + 3))).toBe(true);
      expect(anchor(base + 3)?.contains(box)).toBe(false);
    });
  }
});

describe('ChatTimeline Chat-only views', () => {
  it('a user message shows its project, its images as user images and its other files as chips', () => {
    draw([m(0, 'user', 'see these', { project: 's1', projectName: 'salsify', media: ['1-0-abcdef12-shot.png', '1-1-abcdef12-notes.pdf'] })]);
    expect(screen.getByText('salsify')).toBeInTheDocument();
    expect(screen.getByText('see these')).toBeInTheDocument();
    expect(document.querySelector('img[src*="shot.png"]')).not.toBeNull();
    const chip = screen.getByRole('link', { name: /notes\.pdf/ });
    expect(chip.getAttribute('href')).toContain('1-1-abcdef12-notes.pdf');
    expect(screen.queryByText('1-1-abcdef12-notes.pdf')).toBeNull();
  });
  it('a spawn_agent call is the Started card and opens its thread in place', () => {
    const spy = vi.spyOn(open, 'openThreadInPlace').mockResolvedValue();
    draw([
      m(0, 'tool', `mcp__memory__spawn_agent ${JSON.stringify({ project: 'studio', name: 'Fix PR', task: 'Fix it' })}`),
      m(1, 'echo', JSON.stringify({ agentId: 't9', label: 'Fix PR', project: 'studio', projectId: 's1' })),
    ]);
    expect(screen.getByText('Started')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Fix PR/ }));
    expect(spy).toHaveBeenCalledWith('s1', 't9');
    expect(screen.queryByText(/agentId/)).toBeNull(); // the result is folded into the card
  });
  it('a zoom call is a recalled line and its result is not drawn', () => {
    draw([m(0, 'tool', 'mcp__memory__zoom {"id":4,"n":2}'), m(1, 'echo', '4+2|secret')]);
    expect(screen.getByText('recalled 4+2')).toBeInTheDocument();
    expect(screen.queryByText(/secret/)).toBeNull();
  });
  it('an imported-memories note folds to one line and opens', () => {
    draw([m(0, 'note', 'remember the **exporter**', { projectName: 'salsify' })]);
    const btn = screen.getByRole('button', { name: /Imported memories — salsify/ });
    expect(screen.queryByText('exporter')).toBeNull();
    fireEvent.click(btn);
    expect(screen.getByText('exporter')).toBeInTheDocument();
  });
  it('a lone result (its call not loaded) draws on its own', () => {
    draw([m(0, 'echo', 'stray output', { ref: 'gone' })]);
    expect(screen.getByRole('button', { name: /Output/ })).toBeInTheDocument();
    expect(anchor(0)).not.toBeNull();
  });
});
