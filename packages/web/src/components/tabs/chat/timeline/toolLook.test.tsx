// Tool-call look directions (toolLook.ts) and the Inbox card direction: the default look is the
// shipped one, each direction draws the same calls in its own rows, names read as words, and a call
// that posts an Inbox card draws the card it sent (a failed post stays a tool row).
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { MessageScroller } from '@shadcn/react/message-scroller';
import type { ConvItem } from '../../../../api/types';
import { renderTimeline } from './renderTimeline';
import { setFoldsOpenForTest } from './activityFold';
import { TOOL_LOOKS, argPairs, friendlyServer, isInboxSend, mcpParts, resultSize, setInboxCardForTest, setToolLookForTest, toolLook, type ToolLook } from './toolLook';
import { describeCall } from './toolLookViews';
import { inboxSendOf } from './InboxSentCard';
import { useUI } from '../../../../stores/ui';
import { ToolCall } from '../../ToolCall';
import { setHostContextForTest } from '../../../../lib/hostContext';
import { INBOX_VIEW } from '../../../../lib/profile';

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
  Element.prototype.scrollTo = Element.prototype.scrollTo || (() => {});
});
afterEach(() => { cleanup(); setToolLookForTest(null); setInboxCardForTest(null); setFoldsOpenForTest(false); });

let n = 0;
const call = (toolName: string, args: Record<string, unknown> = {}, toolId = `tl-${++n}`): ConvItem => ({ kind: 'tool', toolId, toolName, toolInput: JSON.stringify(args) });
const res = (toolId: string, text = 'ok', isError = false): ConvItem => ({ kind: 'tool-result', toolId, text, ...(isError ? { isError } : {}) });
const say = (text: string): ConvItem => ({ kind: 'assistant', text, uuid: `a-${text}-${++n}` });
function View({ items }: { items: ConvItem[] }) {
  return (
    <MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
      {renderTimeline(items, () => {}, new Set())}
    </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>
  );
}
const GA = 'mcp__GoogleAnalytics__ga_run_report';

describe('the switch', () => {
  it('is G when nothing picks one (owner 2026-11-28), and current stays one pick away', () => {
    setToolLookForTest(null);
    try { localStorage.removeItem('dispatch.toolLook'); } catch { /* none */ }
    expect(toolLook()).toBe('G');
    setToolLookForTest(null); localStorage.setItem('dispatch.toolLook', 'current');
    expect(toolLook()).toBe('current');
    localStorage.removeItem('dispatch.toolLook');
  });
  it('reads a stored pick, and ignores an unknown one', () => {
    setToolLookForTest(null); localStorage.setItem('dispatch.toolLook', 'rail');
    expect(toolLook()).toBe('rail');
    setToolLookForTest(null); localStorage.setItem('dispatch.toolLook', 'neon');
    expect(toolLook()).toBe('G');
    localStorage.removeItem('dispatch.toolLook');
  });
});

describe('names and summaries in words', () => {
  it('names an MCP call by its server and action, for Claude and Codex', () => {
    expect(mcpParts(GA)).toEqual({ server: 'Google Analytics', action: 'Run report' });
    expect(mcpParts('mcp:GoogleTagManager/gtm_list_tags')).toEqual({ server: 'Google Tag Manager', action: 'List tags' });
    expect(friendlyServer('claude_ai_Gmail')).toBe('Gmail');
    expect(mcpParts('mcp__plugin-previews__preview')).toEqual({ server: 'Inbox', action: 'Send a card' });
  });
  it('puts args as words, a date range as one', () => {
    expect(argPairs(JSON.stringify({ property: 'properties/1', dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }] }))).toEqual([
      { key: 'Property', value: 'properties/1' }, { key: 'Date ranges', value: '7daysAgo to today' },
    ]);
  });
  it('sizes a result in its own unit', () => {
    expect(resultSize('mcp', JSON.stringify({ rowCount: 7, rows: [] }))).toBe('7 rows');
    expect(resultSize('mcp', JSON.stringify({ threads: [1, 2, 3] }))).toBe('3 threads');
    expect(resultSize('search', 'a\nb')).toBe('2 matches');
    expect(resultSize('run', '')).toBe('No output');
  });
  it('describes a failed shell call with its error and exit code', () => {
    const t = call('Bash', { command: 'pnpm test', description: 'Run the tests' });
    const v = describeCall(t, res(t.toolId!, 'Exit code 2\nFAIL x', true));
    expect(v.title).toBe('Run the tests');
    expect(v.state).toBe('error');
    // One label (4.17.1): the exit code says it failed, so no "Failed" beside it.
    expect(v.chips.map((c) => c.text)).toEqual(['exit 2']);
    expect(v.error).toBe('FAIL x');
  });
});

describe('every direction draws the same calls', () => {
  for (const look of TOOL_LOOKS.filter((l) => l !== 'current') as ToolLook[]) {
    it(`${look}: one row per call, the fold opens, a failure stays in sight`, () => {
      setToolLookForTest(look);
      const a = call(GA, { property: 'p/1' }); const b = call('Bash', { command: 'ls' }); const c = call('Grep', { pattern: 'x' });
      render(<View items={[say('Start'), a, res(a.toolId!, '{"rowCount":3}'), b, res(b.toolId!, 'x'), c, res(c.toolId!, 'boom', true), say('End')]} />);
      const fold = screen.getByTestId('activity-fold');
      expect(fold.getAttribute('data-look')).toBe(look);
      // Closed: no call is drawn, not even the failed one (4.17.1); the fold row counts it.
      expect(screen.queryAllByTestId('tool-row')).toHaveLength(0);
      expect(screen.getByTestId('fold-failed-badge').textContent).toBe('1 failed');
      fireEvent.click(screen.getByTestId('activity-fold-row'));
      expect(screen.getAllByTestId('tool-row').length).toBe(3);
      expect(screen.getByText('Run report')).toBeTruthy();
    });
  }
  it('current: no direction markup at all', () => {
    setToolLookForTest('current'); setFoldsOpenForTest(true);
    const a = call(GA, { property: 'p/1' });
    render(<View items={[a, res(a.toolId!, 'ok')]} />);
    expect(screen.queryByTestId('tool-row')).toBeNull();
    expect(screen.getByText(GA)).toBeTruthy();
  });
});

describe('the Inbox card direction', () => {
  const post = (args: Record<string, unknown>) => call('mcp__plugin-previews__preview', args);
  it('knows the post tool under each harness name', () => {
    for (const nm of ['mcp__plugin-previews__preview', 'mcp:plugin-previews/preview', 'plugin-previews_preview', 'plugin-previews/preview']) expect(isInboxSend(nm)).toBe(true);
    expect(isInboxSend('x', 'Put in Inbox')).toBe(true);
    expect(isInboxSend('mcp__plugin-previews__inbox_secret')).toBe(false);
  });
  it('reads the card from the call: kind, title, note and body', () => {
    const t = post({ kind: 'command', commands: ['a', 'b'], title: 'Restart', note: 'Run it' });
    expect(inboxSendOf(t, res(t.toolId!, JSON.stringify({ ok: true, id: 'p1', title: 'Restart' })))).toMatchObject({ kind: 'command', title: 'Restart', note: 'Run it', body: 'a\nb', id: 'p1' });
    expect(inboxSendOf(post({ paths: ['s/a.png'] })).kind).toBe('images');
    expect(inboxSendOf(post({ kind: 'secret', text: 'sk-123' })).body).not.toContain('sk-123');
  });
  it('draws the card, off the strip, and a tap opens the Inbox', () => {
    setInboxCardForTest(true);
    const t = post({ kind: 'link', url: 'https://example.com', title: 'The page' });
    render(<View items={[say('Here'), t, res(t.toolId!, JSON.stringify({ ok: true, id: 'p2', title: 'The page' }))]} />);
    const card = screen.getByTestId('inbox-sent-card');
    expect(card.getAttribute('data-kind')).toBe('link');
    expect(screen.queryByTestId('activity-fold')).toBeNull();
    fireEvent.click(card);
    expect(useUI.getState().view).toBe(INBOX_VIEW);
  });
  it('keeps a failed post as a tool row, and is off by default', () => {
    setInboxCardForTest(true);
    const t = post({ title: 'X', text: 'y' });
    render(<View items={[t, res(t.toolId!, 'Error: disabled', true)]} />);
    expect(screen.queryByTestId('inbox-sent-card')).toBeNull();
    cleanup();
    setInboxCardForTest(false);
    const u = post({ title: 'X', text: 'y' });
    render(<View items={[u, res(u.toolId!, '{"ok":true,"id":"p3"}')]} />);
    expect(screen.queryByTestId('inbox-sent-card')).toBeNull();
  });
});

describe('G: compact rows on an icon rail', () => {
  const real = Element.prototype.getBoundingClientRect;
  afterEach(() => { Element.prototype.getBoundingClientRect = real; });
  // jsdom has no layout: each rail icon is 13px tall, one row (28px) under the one before.
  const fakeLayout = () => {
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this.hasAttribute('data-rail-icon')) {
        const i = [...document.querySelectorAll('[data-rail-icon]')].indexOf(this);
        const top = 8 + i * 28;
        return { top, bottom: top + 13, left: 20, right: 33, width: 13, height: 13, x: 20, y: top, toJSON() {} } as DOMRect;
      }
      return { top: 0, bottom: 400, left: 0, right: 390, width: 390, height: 400, x: 0, y: 0, toJSON() {} } as DOMRect;
    };
  };
  it('reads ?toolLook=g as G', () => {
    setToolLookForTest(null); localStorage.setItem('dispatch.toolLook', 'g');
    expect(toolLook()).toBe('G');
    localStorage.removeItem('dispatch.toolLook');
  });
  it('joins icon to icon with one segment per gap, centered on the icons, and no dots', () => {
    setToolLookForTest('G'); fakeLayout();
    const a = call(GA, { property: 'p/1' }); const b = call('Bash', { command: 'ls' }); const c = call('Grep', { pattern: 'x' });
    render(<View items={[say('Start'), a, res(a.toolId!, '{}'), b, res(b.toolId!, 'x'), c, res(c.toolId!, 'y'), say('End')]} />);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    const segs = document.querySelectorAll<HTMLElement>('[data-rail-seg]');
    expect(document.querySelectorAll('[data-rail-icon]')).toHaveLength(3);
    expect(segs).toHaveLength(2);
    // From 2px under one icon to 2px over the next: 8+13+2 = 23, to 36-2 = 34.
    expect(segs[0].style.top).toBe('23px');
    expect(segs[0].style.height).toBe('11px');
    expect(segs[0].style.left).toBe('25.75px');
  });
  it('draws no line for a strip of one row', () => {
    setToolLookForTest('G'); fakeLayout();
    const c = call('Grep', { pattern: 'x' });
    render(<View items={[say('Start'), c, res(c.toolId!, 'boom', true), say('End')]} />);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    expect(document.querySelectorAll('[data-rail-icon]').length).toBe(1);
    expect(document.querySelectorAll('[data-rail-seg]')).toHaveLength(0);
  });
});

// The behaviors ChatView.test.tsx, activityFold.test.tsx and askLook.test.tsx check on the look shipped
// before G (those files pin it), checked again on G's rows, the default now.
describe('G keeps the shipped behaviors', () => {
  const wrapItems = (items: ConvItem[]) => <View items={items} />;
  const bash = (id: string, desc: string): ConvItem[] => [
    { kind: 'tool', toolId: id, toolName: 'Bash', toolInput: JSON.stringify({ command: 'ls', description: desc }) },
    { kind: 'tool-result', toolId: id, text: Array.from({ length: 80 }, (_, k) => `line ${k}`).join('\n') },
  ];
  const read = (id: string, file: string, done = true): ConvItem[] => [
    { kind: 'tool', toolId: id, toolName: 'Read', toolInput: JSON.stringify({ file_path: `/r/${file}` }) },
    ...(done ? [{ kind: 'tool-result' as const, toolId: id, text: 'a\nb' }] : []),
  ];
  const openFold = () => { for (const r of screen.queryAllByTestId('activity-fold-row')) if (r.getAttribute('aria-expanded') !== 'true') fireEvent.click(r); };
  afterEach(() => setHostContextForTest({}));

  it('an open call keeps its output box and scroll through a new call, new prose and a new strip', () => {
    setToolLookForTest('G');
    const base: ConvItem[] = [{ kind: 'user', text: 'go', uuid: 'gu1' }, { kind: 'assistant', text: 'Looking.', uuid: 'ga1' }, ...bash('g-keep-a', 'List the files')];
    const { container, rerender } = render(wrapItems(base));
    openFold();
    fireEvent.click(screen.getByText('List the files'));
    const box = container.querySelector('pre.hljs') as HTMLElement;
    expect(box).not.toBeNull();
    box.scrollTop = 240;
    const more: ConvItem[] = [...base, ...read('g-keep-r', 'a.txt'), { kind: 'assistant', text: 'Next.', uuid: 'ga2' }];
    rerender(wrapItems(more));
    expect(container.querySelector('pre.hljs')).toBe(box);
    rerender(wrapItems([...more, ...bash('g-keep-b', 'Print the folder')]));
    expect(container.querySelector('pre.hljs')).toBe(box);
    expect(box.scrollTop).toBe(240);
  });

  it('a same-tool run is one row once settled, opens to its calls, and is open by itself while one runs', () => {
    setToolLookForTest('G');
    const settled = [...read('g-run-1', 'one.ts'), ...read('g-run-2', 'two.ts'), ...read('g-run-3', 'three.ts')];
    render(wrapItems([say('x'), ...settled]));
    openFold();
    const head = screen.getByTestId('tool-group-row');
    expect(head.textContent).toContain('Read 3 files');
    expect(screen.queryAllByTestId('tool-row')).toHaveLength(0);
    fireEvent.click(head);
    expect(screen.getAllByTestId('tool-row')).toHaveLength(3);
    cleanup();
    render(wrapItems([say('y'), ...read('g-run-4', 'four.ts'), ...read('g-run-5', 'five.ts', false)]));
    openFold();
    expect(screen.getAllByTestId('tool-row')).toHaveLength(2);
    // A manual collapse sticks while a call still runs.
    fireEvent.click(screen.getByTestId('tool-group-row'));
    expect(screen.queryAllByTestId('tool-row')).toHaveLength(0);
  });

  it('a result paired by adjacency (no ids) is drawn once, in its row', () => {
    setToolLookForTest('G'); setFoldsOpenForTest(true);
    render(wrapItems([{ kind: 'tool', toolName: 'Bash', toolInput: JSON.stringify({ command: 'tsc' }), uuid: 'g-adj-t' }, { kind: 'tool-result', text: 'ok', uuid: 'g-adj-r' }]));
    expect(screen.getAllByTestId('tool-row')).toHaveLength(1);
    expect(screen.queryByText(/^Output/)).toBeNull();
    expect(screen.getByText('1 line out')).toBeTruthy();
  });

  it('business preview: a readable name, no JSON expander', () => {
    setToolLookForTest('G'); setHostContextForTest({}, true);
    const t: ConvItem = { kind: 'tool', toolId: 'g-biz', toolName: 'mcp__shopify__get_order', toolInput: '{"order_id":"PW1"}' };
    render(<ToolCall tool={t} result={{ kind: 'tool-result', toolId: 'g-biz', text: 'a' }} />);
    expect(screen.getByText('Get order')).toBeTruthy();
    expect(screen.queryByText('mcp__shopify__get_order')).toBeNull();
    fireEvent.click(screen.getByTestId('tool-row'));
    expect(screen.queryByRole('button', { name: 'Input' })).toBeNull();
  });
});

// Release 4.16.0 (owner 2026-11-28): the fold row of G scrolls its text as the shipped look does
// (fe91b7ae), and a failed call reads "Failed" even where its result has lost the error flag (Chat
// keeps a result as text only), with the size of the output only on a call that worked.
describe('G: the fold row text and a failed call', () => {
  it('the live step and the settled line of the fold row scroll as a marquee, with no ellipsis', () => {
    setToolLookForTest('G');
    const long = 'Check the current date and the latest release tag on origin before the cut';
    const a = call('Bash', { command: 'date', description: long });
    const { rerender } = render(<View items={[say('Start'), a]} />);
    const live = screen.getByText(long);
    expect(live.dataset.marquee).toBe('text');
    const box = live.parentElement as HTMLElement;
    expect(box.dataset.marquee).toBe('box');
    expect(box.style.textOverflow).not.toBe('ellipsis');
    expect(box.style.flex).toBe('1 1 auto');
    rerender(<View items={[say('Start'), a, res(a.toolId!, 'x'), say('done')]} />);
    const row = screen.getByTestId('activity-fold-row');
    const settled = row.querySelector('[data-marquee="text"]') as HTMLElement;
    expect(settled.textContent).toMatch(/1 step/);
    expect((settled.parentElement as HTMLElement).style.textOverflow).not.toBe('ellipsis');
    fireEvent.click(settled);
    expect(screen.getByTestId('activity-fold').dataset.open).toBe('true');
  });

  it('a failed call with no error flag (a Chat result) shows Failed and its exit code, not its line count', () => {
    const t = call('Bash', { command: 'pnpm test', description: 'Run the tests' });
    const v = describeCall(t, res(t.toolId!, 'Exit code 1\nFAIL a\nFAIL b'));
    expect(v.state).toBe('error');
    expect(v.chips.map((c) => c.text)).toEqual(['exit 1']);
    const r = call('Read', { file_path: '/r/missing.ts' });
    const w = describeCall(r, res(r.toolId!, '<tool_use_error>File does not exist.</tool_use_error>'));
    expect(w.state).toBe('error');
    expect(w.chips.map((c) => c.text)).toEqual(['Failed']);
    expect(w.error).toBe('File does not exist.');
  });

  it('a call that worked keeps its line count, also when its output names an exit code later on', () => {
    const t = call('Bash', { command: 'cat log', description: 'Read the log' });
    const v = describeCall(t, res(t.toolId!, 'step one\nsaw Exit code 1 in the old run\nstep three'));
    expect(v.state).toBe('ok');
    expect(v.chips.map((c) => c.text)).toEqual(['3 lines out']);
    const z = describeCall(t, res(t.toolId!, 'Exit code 0\nall good'));
    expect(z.state).toBe('ok');
  });

  it('in the timeline, a failed Chat result counts on the fold row and reads exit 1 inside the fold', () => {
    setToolLookForTest('G');
    const a = call('Bash', { command: 'false', description: 'Fail on purpose' });
    const b = call('Read', { file_path: '/r/a.ts' });
    render(<View items={[say('Start'), a, res(a.toolId!, 'Exit code 1\nx\ny'), b, res(b.toolId!, 'a\nb'), say('End')]} />);
    const row = screen.getByTestId('activity-fold-row');
    expect(row.textContent).toMatch(/1 failed/);
    fireEvent.click(row);
    const failed = screen.getAllByTestId('tool-row')[0];
    expect(failed.textContent).toMatch(/exit 1/);
    expect(failed.textContent).not.toMatch(/lines out/);
  });
});

// Owner 2026-11-30 (4.17.1): "This makes it look like the activity majorly failed but it's one tool
// call that failed." One failed step stays inside its fold, the fold row counts it in a quiet amber
// badge, one label says what failed, and red is kept for a turn that ended in error.
describe('one failed step reads in proportion', () => {
  const RED = 'var(--color-status-red)';
  const AMBER = 'var(--color-status-amber)';
  const bash = (cmd: string, desc?: string) => call('Bash', { command: cmd, ...(desc ? { description: desc } : {}) });
  const steps = () => {
    const a = call('Read', { file_path: '/r/a.ts' });
    const f = bash('grep -rn family-doc tests/pdp', 'Find family-doc PDP tests');
    const c = call('Read', { file_path: '/r/c.ts' });
    return { a, f, c, items: [a, res(a.toolId!, 'a'), f, res(f.toolId!, 'Exit code 1\ngrep: tests/pdp: No such file or directory', true), c, res(c.toolId!, 'c')] };
  };
  for (const look of ['G', 'current'] as ToolLook[]) {
    it(`${look}: a settled fold draws no row of its own for the failed step, and its badge is amber, not red`, () => {
      setToolLookForTest(look);
      const { items } = steps();
      render(<View items={[say('Start'), ...items, say('End')]} />);
      expect(screen.queryByTestId('activity-fold-errors')).toBeNull();
      expect(screen.queryAllByTestId('tool-row')).toHaveLength(0);
      expect(screen.queryByText('Find family-doc PDP tests')).toBeNull();
      const row = screen.getByTestId('activity-fold-row');
      const badge = screen.getByTestId('fold-failed-badge');
      expect(badge.textContent).toBe('1 failed');
      expect(badge.style.color).toBe(AMBER);
      expect(row.innerHTML).not.toContain(RED);
    });
    it(`${look}: a running fold with one failed step shows the badge, and the failed step stays inside`, () => {
      setToolLookForTest(look);
      const { items } = steps();
      const live = bash("sed -i '' s/a/b/ x.ts");
      render(<View items={[say('Start'), ...items, live]} />);
      expect(screen.getByTestId('activity-fold').dataset.running).toBe('true');
      expect(screen.queryByTestId('activity-fold-errors')).toBeNull();
      expect(screen.queryByText('Find family-doc PDP tests')).toBeNull();
      expect(screen.getByTestId('fold-failed-badge').textContent).toBe('1 failed');
      expect(screen.getByTestId('activity-fold-row').innerHTML).not.toContain(RED);
    });
  }
  it('G: inside the open fold, the failed step has one chip and a title that is not red', () => {
    setToolLookForTest('G');
    const { items } = steps();
    render(<View items={[say('Start'), ...items, say('End')]} />);
    fireEvent.click(screen.getByTestId('activity-fold-row'));
    const row = screen.getAllByTestId('tool-row')[1];
    const chips = row.querySelectorAll('[data-testid="tool-chip"]');
    expect([...chips].map((c) => c.textContent)).toEqual(['exit 1']);
    expect(row.textContent).not.toMatch(/Exit code 1/);
    expect(row.textContent).not.toMatch(/Failed/);
    const title = screen.getByText('Find family-doc PDP tests');
    expect(title.closest('span')!.getAttribute('style') ?? '').not.toContain(RED);
  });
  it('a turn that ended in error is red on its fold row', () => {
    setToolLookForTest('G');
    const { items } = steps();
    render(<View items={[say('Start'), ...items, { kind: 'result', isError: true, text: 'Turn ended with an error' }]} />);
    const row = screen.getByTestId('activity-fold-row');
    expect(row.innerHTML).toContain(RED);
    expect(screen.getByTestId('fold-failed-badge').style.color).toBe(RED);
  });
  it('a search that found nothing reads "no match", not failed, and is not counted', () => {
    setToolLookForTest('G');
    for (const cmd of ['grep -rn needle src', 'rg needle', 'cd /repo && rg -l needle src', 'find . -name x | grep y', '[ -f x ]', 'test -d build']) {
      const t = bash(cmd);
      const v = describeCall(t, res(t.toolId!, 'Exit code 1', true));
      expect(v.state, cmd).toBe('ok');
      expect(v.chips.map((c) => c.text), cmd).toEqual(['no match']);
      expect(v.chips[0].tone).toBe('muted');
    }
    const d = bash('diff a.txt b.txt');
    expect(describeCall(d, res(d.toolId!, 'Exit code 1\n1c1\n< a\n---\n> b', true)).chips.map((c) => c.text)).toEqual(['differs']);
    // A message on stderr, or an exit code past 1, is a real failure.
    const e = bash('grep -rn needle missing/');
    expect(describeCall(e, res(e.toolId!, 'Exit code 2\ngrep: missing/: No such file or directory', true)).state).toBe('error');
    const s = bash('grep -rn needle missing/');
    expect(describeCall(s, res(s.toolId!, 'Exit code 1\ngrep: missing/: No such file or directory', true)).state).toBe('error');
    const o = bash('pnpm test');
    expect(describeCall(o, res(o.toolId!, 'Exit code 1', true)).state).toBe('error');
    // Not counted on the fold row.
    const g = bash('rg needle'); const r = call('Read', { file_path: '/r/z.ts' });
    render(<View items={[say('Start'), r, res(r.toolId!, 'z'), g, res(g.toolId!, 'Exit code 1', true), say('End')]} />);
    expect(screen.queryByTestId('fold-failed-badge')).toBeNull();
    expect(screen.getByTestId('activity-fold-row').innerHTML).not.toContain(RED);
  });
});
