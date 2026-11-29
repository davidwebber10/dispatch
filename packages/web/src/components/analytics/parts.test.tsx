import { describe, it, expect, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CalendarGrid, Kpi, fmtMoney, type CalendarCell } from './parts';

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
