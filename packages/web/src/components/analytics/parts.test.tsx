import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render, screen, within } from '@testing-library/react';
import * as parts from './parts';
import { CalendarGrid, Kpi, fmtMoney, type CalendarCell } from './parts';

/*
 * The Overview, Usage and Threads views write the same words and marks. There is one copy of each,
 * in parts.tsx: with a copy in a view, the same number can read in two ways on one screen.
 */
describe('one set of shared helpers', () => {
  const source = (name: string) => fs.readFileSync(path.resolve(__dirname, name), 'utf8');
  const VIEWS = ['OverviewAnalytics.tsx', 'UsageAnalytics.tsx', 'ThreadsAnalytics.tsx'];
  const SHARED = ['fmtCount', 'plural', 'fmtPercent', 'fmtWork', 'fmtShortDate', 'fmtDateTime', 'changeOf', 'ChangeMark', 'FactRow'];
  // The names that the views and the two branches had for the same rules.
  const OLD = ['count', 'percent', 'workShort', 'change', 'Mark', 'RecordRow', 'shortDate', 'dateAndTime'];

  it('parts.tsx has each helper one time, and no second name for a rule', () => {
    const text = source('parts.tsx');
    for (const name of SHARED) {
      expect(text.match(new RegExp(`^export (?:const|function) ${name}\\b`, 'gm')) ?? [], name).toHaveLength(1);
      expect(typeof (parts as Record<string, unknown>)[name], name).toBe('function');
    }
    for (const name of OLD) expect((parts as Record<string, unknown>)[name], name).toBeUndefined();
  });

  it('no view holds a private copy of a shared helper', () => {
    for (const view of VIEWS) {
      const text = source(view);
      for (const name of [...SHARED, ...OLD]) {
        expect(new RegExp(`^(?:export )?(?:const|function) ${name}\\b`, 'm').test(text), `${view} defines ${name}`).toBe(false);
      }
    }
  });

  it('writes a count, a share, agent work and a change in one way', () => {
    expect(parts.fmtCount(2534)).toBe((2534).toLocaleString());
    expect(parts.plural(1, 'turn')).toBe('1 turn');
    expect(parts.plural(3, 'turn')).toBe('3 turns');
    expect(parts.fmtPercent(0.136)).toBe('14%');
    expect(parts.fmtWork(175 * 3600)).toBe('175 h');
    expect(parts.fmtWork(4.5 * 3600)).toBe('4.5 h');
    expect(parts.fmtWork(45 * 60)).toBe('45 min');
    expect(parts.fmtShortDate(null)).toBe('—');
    expect(parts.changeOf(117, 100)).toEqual({ up: true, percent: 17 });
    expect(parts.changeOf(80, 100)).toEqual({ up: false, percent: 20 });
    expect(parts.changeOf(5, 0)).toBe('new');
    expect(parts.changeOf(0, 0)).toBe('same');
    expect(parts.changeOf(1001, 1000)).toBe('same');
  });
});

/*
 * A count is a whole number on each view. The daemon can send the exact median of an even number
 * of values (169.5 turns): the shared count formatter rounds it, one half up. Agent work and
 * dollars are not counts: they keep their own formatters.
 */
describe('a count is a whole number', () => {
  it('fmtCount rounds a fraction, one half up, and keeps the thousands separator', () => {
    expect(parts.fmtCount(169.5)).toBe('170');
    expect(parts.fmtCount(3.5)).toBe('4');
    expect(parts.fmtCount(2.5)).toBe('3');
    expect(parts.fmtCount(3.4)).toBe('3');
    expect(parts.fmtCount(2533.5)).toBe((2534).toLocaleString());
    expect(parts.fmtCount(0)).toBe('0');
  });

  it('plural writes the rounded number, and takes the singular from it', () => {
    expect(parts.plural(169.5, 'turn')).toBe('170 turns');
    expect(parts.plural(3.5, 'turn')).toBe('4 turns');
    expect(parts.plural(0.5, 'turn')).toBe('1 turn');
    expect(parts.plural(1, 'turn')).toBe('1 turn');
    expect(parts.plural(1.5, 'turn')).toBe('2 turns');
    expect(parts.plural(0, 'turn')).toBe('0 turns');
  });

  it('fmtSeconds shows whole seconds: a fraction never makes "60s" or "1m 60s"', () => {
    expect(parts.fmtSeconds(41.5)).toBe('42s');
    expect(parts.fmtSeconds(59.6)).toBe('1m 0s');
    expect(parts.fmtSeconds(119.7)).toBe('2m 0s');
    expect(parts.fmtSeconds(84)).toBe('1m 24s');
    expect(parts.fmtSeconds(3599.6)).toBe('1h 0m');
    expect(parts.fmtSeconds(7800)).toBe('2h 10m');
  });
});

describe('Kpi', () => {
  it('renders only the label and the value when no caption or info is given', () => {
    render(<Kpi label="TURNS" value="12" />);
    expect(screen.getByText('TURNS').parentElement!.textContent).toBe('TURNS12');
  });

  it('renders a caption under the value, and an info mark that carries its text', () => {
    render(<Kpi label="MISSIONS COMPLETED" value="11" caption="since Aug 15" info="No working or queued agent, and no activity for 7 days." />);
    expect(screen.getByText('since Aug 15')).toBeTruthy();
    expect(screen.getByLabelText('No working or queued agent, and no activity for 7 days.').getAttribute('title'))
      .toBe('No working or queued agent, and no activity for 7 days.');
    expect(screen.getByLabelText('No working or queued agent, and no activity for 7 days.').getAttribute('tabindex')).toBe('0');
  });
});

/*
 * The change of a tile against the period before (found at 1280 px: the words "against the period
 * before" took three lines in a row of six tiles). The tile shows the mark and the percent; its
 * title and its accessible name say what it is against; ONE caption under the row says it in words.
 */
describe('the change of a tile', () => {
  const show = (node: React.ReactNode) => render(<div data-testid="box">{node}</div>);
  const box = () => screen.getByTestId('box');

  it('names the compare period by the days of the range', () => {
    expect(parts.periodBefore(30)).toBe('the 30 days before');
    expect(parts.periodBefore(7)).toBe('the 7 days before');
    expect(parts.periodBefore(1)).toBe('the day before');
    // All time has no compare period.
    expect(parts.periodBefore(null)).toBeNull();
  });

  it('shows the mark and the percent only, with a title and an accessible name that say what it is against', () => {
    show(parts.tileChange(117, 100, 30, true));
    expect(box().textContent).toBe('▲ 17%');
    const mark = screen.getByRole('img', { name: 'Up 17% against the 30 days before' });
    expect(mark.getAttribute('title')).toBe('▲ 17% against the 30 days before');
    expect(within(mark).getByText('▲').style.color).toBe('var(--color-accent)');
  });

  it('a decrease reads "Down", and a change that is neither good nor bad has the colour of the text', () => {
    show(parts.tileChange(80, 100, 7));
    expect(box().textContent).toBe('▼ 20%');
    const mark = screen.getByRole('img', { name: 'Down 20% against the 7 days before' });
    expect(within(mark).getByText('▼').style.color).toBe('var(--color-text-tertiary)');
  });

  it('says "new" when the period before had none, and "no change" for the same value', () => {
    const first = show(parts.tileChange(5, 0, 30, true));
    expect(box().textContent).toBe('new');
    expect(screen.getByText('new').getAttribute('title')).toBe('None in the 30 days before.');
    first.unmount();
    show(parts.tileChange(79, 79, 30, true));
    expect(box().textContent).toBe('no change');
    expect(screen.getByText('no change').getAttribute('title')).toBe('No change against the 30 days before.');
  });

  it('is nothing with no compare period, and for zero against zero', () => {
    expect(parts.tileChange(5, null, 30)).toBeUndefined();
    expect(parts.tileChange(null, 5, 30)).toBeUndefined();
    expect(parts.tileChange(0, 0, 30)).toBeUndefined();
  });

  it('the caption under a row of tiles says what the change is against; all time has none', () => {
    const first = show(<parts.ChangeNote days={30} testId="note" />);
    expect(screen.getByTestId('note').textContent).toBe('Change is against the 30 days before.');
    first.unmount();
    const second = show(<parts.ChangeNote days={1} testId="note" />);
    expect(screen.getByTestId('note').textContent).toBe('Change is against the day before.');
    second.unmount();
    show(<parts.ChangeNote days={null} testId="note" />);
    expect(screen.queryByTestId('note')).toBeNull();
  });
});

describe('the name of a harness', () => {
  it('is the display name of the app, from the catalog of harnesses', () => {
    expect(parts.harnessName('claude-code')).toBe('Claude Code');
    expect(parts.harnessName('codex')).toBe('Codex');
    expect(parts.harnessName('opencode')).toBe('OpenCode');
    expect(parts.harnessName('grok')).toBe('Grok');
    expect(parts.harnessName('antigravity')).toBe('Antigravity');
  });

  it('keeps the id of a harness that the catalog does not know, and names an empty id', () => {
    expect(parts.harnessName('openai')).toBe('openai');
    expect(parts.harnessName('')).toBe('unknown');
  });

  it('has one copy: no view holds a table of names of its own', () => {
    const source = (name: string) => fs.readFileSync(path.resolve(__dirname, name), 'utf8');
    for (const view of ['AnalyticsView.tsx', 'OverviewAnalytics.tsx', 'UsageAnalytics.tsx', 'ThreadsAnalytics.tsx']) {
      expect(/^(?:export )?(?:const|function) harnessName\b/m.test(source(view)), view).toBe(false);
      expect(source(view).includes('HARNESSES'), view).toBe(false);
    }
  });
});

describe('the name of a tool', () => {
  it('writes a tool of an MCP server as "tool (server)", with the raw name for the title', () => {
    expect(parts.toolName('mcp__dispatch__report_status')).toEqual({ text: 'report_status (dispatch)', title: 'mcp__dispatch__report_status' });
    expect(parts.toolName('mcp__plugin_playwright_playwright__browser_click')).toEqual({ text: 'browser_click (plugin_playwright_playwright)', title: 'mcp__plugin_playwright_playwright__browser_click' });
    // The name of the tool can hold the separator.
    expect(parts.toolName('mcp__db__run__query').text).toBe('run__query (db)');
  });

  it('leaves each other name as it is, with no title', () => {
    expect(parts.toolName('Bash')).toEqual({ text: 'Bash' });
    expect(parts.toolName('Read')).toEqual({ text: 'Read' });
    expect(parts.toolName('mcp__dispatch')).toEqual({ text: 'mcp__dispatch' });
    expect(parts.toolName('mcp____x')).toEqual({ text: 'mcp____x' });
    expect(parts.toolName('')).toEqual({ text: '' });
  });
});

describe('FactRow', () => {
  it('is a label and a value', () => {
    render(<parts.FactRow label="Best streak" value="20 days" />);
    const row = document.querySelector('[data-fact="Best streak"]')!;
    expect([row.children[0].textContent, row.children[1].textContent]).toEqual(['Best streak', '20 days']);
  });

  /*
   * Found at 1280 px: the label of the longest thread and its figures were one line of a narrow
   * column, so a short label was cut ("Storefront r… · 1,510 turns · 76 days"). With a name, the
   * value has two lines: the name, then the figures. Only a name that is longer than its line is cut.
   */
  it('with a name, the name has its own line and the figures a second, muted line; the title has the full text', () => {
    const name = 'A thread with a very long label that does not fit the row of the records';
    render(<parts.FactRow label="Longest thread" name={name} value="1,474 turns · 18 days" />);
    const row = document.querySelector<HTMLElement>('[data-fact="Longest thread"]')!;
    expect(row.getAttribute('title')).toBe(`${name} · 1,474 turns · 18 days`);
    const lines = [...row.children[1].children] as HTMLElement[];
    expect(lines.map((line) => [line.getAttribute('data-part'), line.textContent, line.style.display])).toEqual([
      ['name', name, 'block'],
      ['figures', '1,474 turns · 18 days', 'block'],
    ]);
    // The name is cut only when it is longer than its line: the line has the width that the row has left.
    const [cut, figures] = lines;
    expect([cut.style.overflow, cut.style.textOverflow, cut.style.whiteSpace]).toEqual(['hidden', 'ellipsis', 'nowrap']);
    expect((row.children[1] as HTMLElement).style.minWidth).toMatch(/^0(px)?$/);
    // The label and the figures stay whole, and the figures are muted.
    expect((row.children[0] as HTMLElement).style.whiteSpace).toBe('nowrap');
    expect(figures.style.whiteSpace).toBe('nowrap');
    expect(figures.style.color).toBe('var(--color-text-tertiary)');
    expect(cut.style.color).not.toBe('var(--color-text-tertiary)');
  });

  it('with no name, the row is one line: the value has no line of its own', () => {
    render(<parts.FactRow label="Best streak" value="20 days" />);
    expect(document.querySelector('[data-fact="Best streak"]')!.children[1].children).toHaveLength(0);
  });
});

describe('fmtMoney', () => {
  it('shows whole dollars with a thousands separator for $100 and more', () => {
    expect(fmtMoney(100)).toBe('$100');
    expect(fmtMoney(2610)).toBe('$2,610');
    expect(fmtMoney(2610.49)).toBe('$2,610');
    expect(fmtMoney(1_234_567.8)).toBe('$1,234,568');
    // 99.996 reads as $100.00 in cents: it is "$100 and more".
    expect(fmtMoney(99.996)).toBe('$100');
  });

  it('shows cents below $100', () => {
    expect(fmtMoney(12.4)).toBe('$12.40');
    expect(fmtMoney(99.99)).toBe('$99.99');
    expect(fmtMoney(0.5)).toBe('$0.50');
    expect(fmtMoney(0)).toBe('$0.00');
  });

  it('does not show a small cost as zero', () => {
    expect(fmtMoney(0.0042)).toBe('$0.0042');
  });
});

describe('CalendarGrid', () => {
  const cells = (n: number): CalendarCell[] => Array.from({ length: n }, (_, i) => ({ day: `2026-01-${String(i + 1).padStart(2, '0')}`, value: i % 3 }));
  const scrollWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth');
  afterEach(() => { if (scrollWidth) Object.defineProperty(Element.prototype, 'scrollWidth', scrollWidth); });
  /** jsdom has no layout: give each element a width to scroll, as a box with weeks that do not fit has. */
  const withScrollWidth = (px: number) => Object.defineProperty(Element.prototype, 'scrollWidth', { configurable: true, get: () => px });
  const box = () => screen.getByTestId('grid').parentElement!;

  // The newest weeks are at the right end. On a phone the weeks do not fit, and the reader wants the newest.
  it('opens at the newest weeks: its own box is scrolled to the end', () => {
    withScrollWidth(640);
    render(<CalendarGrid cells={cells(28)} titleOf={(c) => `${c.day} · ${c.value}`} testId="grid" />);
    expect(box().style.overflowX).toBe('auto');
    expect(box().scrollLeft).toBe(640);
  });

  it('does not move the box again when the same days come with new values', () => {
    withScrollWidth(640);
    const view = render(<CalendarGrid cells={cells(28)} titleOf={(c) => c.day} testId="grid" />);
    box().scrollLeft = 120;   // the reader went back in time
    view.rerender(<CalendarGrid cells={cells(28).map((c) => ({ ...c, value: c.value + 1 }))} titleOf={(c) => c.day} testId="grid" />);
    expect(box().scrollLeft).toBe(120);
  });

  it('paints a day with no value in the surface colour, with no title', () => {
    render(<CalendarGrid cells={cells(6)} titleOf={(c) => `${c.day} · ${c.value}`} testId="grid" />);
    const grid = screen.getByTestId('grid');
    expect(grid.querySelectorAll('[data-day]')).toHaveLength(6);
    expect(grid.querySelector('[data-day="2026-01-01"]')!.getAttribute('title')).toBe('');
    expect(grid.querySelector('[data-day="2026-01-03"]')!.getAttribute('title')).toBe('2026-01-03 · 2');
  });
});
