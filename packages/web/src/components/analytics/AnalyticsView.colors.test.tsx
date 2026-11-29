import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { OTHER, SERIES } from './chartTheme';
import { EMPTY_USAGE } from './usageFixture';

/*
 * jsdom has no layout, so a ResponsiveContainer measures 0x0 and Recharts draws
 * nothing at all. Give the chart an explicit size instead, so this file can read
 * the fill Recharts actually painted — the only place a colour bug is visible.
 */
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ResponsiveContainer: ({ children, height }: { children: React.ReactElement; height?: number }) =>
      React.cloneElement(children, { width: 600, height: height ?? 240 } as never),
  };
});

const { AnalyticsView } = await import('./AnalyticsView');
const { resetUsageChartChoice } = await import('./UsageAnalytics');

const EMPTY = {
  turns: 6, threads: 2, inputTokens: 0, outputTokens: 400, cacheReadTokens: 0,
  cacheCreateTokens: 0, totalTokens: 9000, unreportedTurns: 0,
};

function localDay(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() - offsetDays);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const OPUS = 'claude-opus-5';
const CODEX = 'gpt-5-codex';

/**
 * Two harnesses and two models exist in the table. The daemon returns both until the reader
 * filters to the codex provider, after which the Claude rows are gone — exactly what
 * `provider=` does server-side. `models` replaces the list of models of the table.
 */
function mockFetch(models: string[] = [OPUS, CODEX]) {
  const json = (data: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => data } as unknown as Response);
  vi.stubGlobal('fetch', vi.fn((input: unknown) => {
    const url = String(input);
    const path = url.split('?')[0];
    const filteredToCodex = url.includes('provider=codex');
    if (path === '/api/analytics/summary') return json(EMPTY);
    if (path === '/api/analytics/series') {
      const keys = url.includes('groupBy=provider') ? (filteredToCodex ? ['codex'] : ['claude-code', 'codex'])
        : url.includes('groupBy=model') ? (filteredToCodex ? [CODEX] : models)
          : [];
      return json(keys.map((key) => ({ day: localDay(), key, value: 4500 })));
    }
    if (path === '/api/analytics/top') return json([]);
    if (path === '/api/analytics/usage') {
      return json({ ...EMPTY_USAGE, costByModel: (filteredToCodex ? [CODEX] : models).map((key) => ({ key, label: key, costUsd: 5, noPrice: false })) });
    }
    if (path === '/api/analytics/tracking') return json({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
    return json({});
  }));
}

/** The fill Recharts painted on each stacked Bar, in the order the Bars were declared. */
function barFills(container: HTMLElement): string[] {
  return [...container.querySelectorAll('.recharts-bar')]
    .map((g) => g.querySelector('path, rect')?.getAttribute('fill') ?? '');
}

/** A colour of the series scale as jsdom gives it back from a style: `rgb(r, g, b)`. */
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(', ')})`;
const pickCodex = async () => {
  // The Provider filter is in the shared FilterBar's panel (2026-11-07).
  fireEvent.click(await screen.findByRole('button', { name: 'Filters' }));
  fireEvent.click(await within(screen.getByRole('group', { name: 'Provider filter' })).findByRole('button', { name: 'Codex' }));
};

describe('AnalyticsView colour stability', () => {
  // The colours under test are those of the Usage view: it is the reader's stored choice here.
  beforeEach(() => { vi.restoreAllMocks(); resetUsageChartChoice(); localStorage.setItem('dispatch:analytics-view', 'usage'); });
  afterEach(() => { vi.unstubAllGlobals(); });

  /*
   * The hazard makeSeriesScale exists to prevent, one layer up. A colour domain
   * built from FILTERED data shrinks when a filter shrinks: pick one provider,
   * the domain becomes [codex], the scale rebuilds, and the surviving
   * series takes SERIES[0] — a repaint. The domain must come from the whole
   * table, so a survivor keeps the hue it had.
   */
  it('the main chart by harness: a surviving harness keeps its own colour when a filter hides another', async () => {
    mockFetch();
    const { container } = render(<AnalyticsView />);

    await waitFor(() => expect(barFills(container).length).toBe(2));
    const [claudeFill, codexFill] = barFills(container);
    // Sorted domain: claude-code then codex.
    expect(claudeFill).toBe(SERIES[0]);
    expect(codexFill).toBe(SERIES[1]);

    await pickCodex();
    await waitFor(() => expect(barFills(container).length).toBe(1));
    // The survivor keeps SERIES[1]. A domain rebuilt on the filtered data would
    // hand it SERIES[0] instead.
    expect(barFills(container)[0]).toBe(codexFill);
    expect(barFills(container)[0]).not.toBe(SERIES[0]);
  });

  it('the main chart by model: a surviving model keeps its own colour, and the ranked block has the same colour for it', async () => {
    mockFetch();
    const { container } = render(<AnalyticsView />);
    await waitFor(() => expect(barFills(container).length).toBe(2));
    fireEvent.click(screen.getByRole('radio', { name: 'By model' }));
    await waitFor(() => expect(container.querySelector('.recharts-legend-wrapper')?.textContent).toContain(OPUS));
    // Sorted domain: claude-opus-5 then gpt-5-codex.
    expect(barFills(container)).toEqual([SERIES[0], SERIES[1]]);
    const rowColor = (key: string) => (container.querySelector(`[data-rank-row="${key}"] [data-part="bar"]`) as HTMLElement).style.background;
    expect(rowColor(OPUS)).toBe(rgb(SERIES[0]));
    expect(rowColor(CODEX)).toBe(rgb(SERIES[1]));

    await pickCodex();
    await waitFor(() => expect(barFills(container).length).toBe(1));
    expect(barFills(container)[0]).toBe(SERIES[1]);
    await waitFor(() => expect(container.querySelector(`[data-rank-row="${OPUS}"]`)).toBeNull());
    expect(rowColor(CODEX)).toBe(rgb(SERIES[1]));
  });

  // The scale has five colours. A sixth series and each one after it have none: they are one
  // series, "other", in the neutral colour, and the five keep their colours.
  it('the main chart folds the series with no colour of their own into one series', async () => {
    const models = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    mockFetch(models);
    const { container } = render(<AnalyticsView />);
    await waitFor(() => expect(barFills(container).length).toBe(2));
    fireEvent.click(screen.getByRole('radio', { name: 'By model' }));
    await waitFor(() => expect(barFills(container).length).toBe(6));
    expect(barFills(container)).toEqual([...SERIES, OTHER]);
    const legend = container.querySelector('.recharts-legend-wrapper')!.textContent!;
    expect(legend).toContain('other');
    expect(legend).not.toContain('m6');
    expect(legend).not.toContain('__other__');
  });
});
