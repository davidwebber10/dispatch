import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ConvItem } from '../../../../api/types';
import type { FoldStats } from './activityFold';
import type { ToolPair } from './leaves';
import { LookFold } from './toolLookViews';

/** The width the app sees: useIsMobile reads innerWidth first, then (max-width: 768px). */
function width(px: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px });
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: q.includes('max-width') && px <= 768, media: q, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })) as any;
}
const pair = (toolName: string, toolId: string): ToolPair => ({ tool: { kind: 'tool', toolId, toolName, toolInput: '{}' } as ConvItem, result: { kind: 'tool-result', toolId, text: 'ok' } as ConvItem });
const pairs = [pair('Read', 'p1'), pair('Edit', 'p2')];
const running: FoldStats = { steps: 52, running: true, filesRead: 3, filesEdited: 2, diff: null, errors: [pair('Bash', 'p3')] };
const done: FoldStats = { steps: 31, running: false, filesRead: 2, filesEdited: 6, diff: { add: 280, del: 8 }, errors: [] };
const row = (stats: FoldStats, secs: number) => render(
  <LookFold look="G" open={false} onToggle={() => {}} stats={stats} secs={secs} live="Running npx playwright test for the window measurements" summary="Worked 4m 24s · 31 steps · 2 read · 6 edited" pairs={pairs} body={null} />,
);

describe('the fold row on a phone (2026-12-04)', () => {
  afterEach(() => { cleanup(); });

  it('running: the live step has the first line; the failed badge and the time go to a second line under it', () => {
    width(400);
    row(running, 143);
    const btn = screen.getByTestId('activity-fold-row');
    expect(btn.dataset.layout).toBe('stacked');
    const meta = screen.getByTestId('fold-row-meta');
    expect(meta.textContent).toContain('1 failed');
    expect(meta.textContent).toContain('2m 23s · 52 steps');
    // The title is the first child of the column, the meta line the second.
    const title = btn.querySelector('[data-marquee="box"]') as HTMLElement;
    expect(title.parentElement).toBe(meta.parentElement);
    expect(title.nextElementSibling).toBe(meta);
    expect(meta.contains(title)).toBe(false);
  });

  it('finished: the whole summary has the first line; the diff and the kinds go to the second line', () => {
    width(400);
    row(done, 264);
    const meta = screen.getByTestId('fold-row-meta');
    expect(meta.textContent).toContain('+280 −8');
    expect(meta.textContent).not.toContain('6 edited');
    expect(screen.getByText('Worked 4m 24s · 31 steps · 2 read · 6 edited').closest('[data-testid="fold-row-meta"]')).toBeNull();
  });

  it('desktop keeps one line, as before', () => {
    width(1200);
    row(running, 143);
    expect(screen.getByTestId('activity-fold-row').dataset.layout).toBeUndefined();
    expect(screen.queryByTestId('fold-row-meta')).toBeNull();
    expect(screen.getByTestId('activity-fold-row').textContent).toContain('2m 23s · 52 steps');
  });
});
