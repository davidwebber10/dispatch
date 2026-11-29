import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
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
