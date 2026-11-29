import { useLayoutEffect, useRef } from 'react';
import { Tooltip } from 'recharts';
import { fontVar } from '../../lib/fontSize';

/*
 * The parts the Analytics views share: styles, number and day formatters, the KPI tile, the
 * block panel, the empty state, the day calendar and its heat ramp, and the one tooltip style.
 * Moved out of AnalyticsView.tsx so the views cannot drift apart.
 */

/* ------------------------------------------------------------------ styles */

export const panel: React.CSSProperties = {
  background: 'var(--color-elevated)', border: '1px solid var(--color-border)',
  borderRadius: 'var(--radius-lg)', padding: 14, minWidth: 0,
};
export const labelStyle: React.CSSProperties = {
  font: `500 ${fontVar(10)} var(--font-mono)`, letterSpacing: '1.2px', color: 'var(--color-text-tertiary)',
};
export const muted: React.CSSProperties = { color: 'var(--color-text-tertiary)', fontSize: fontVar(12.5) };

/* ------------------------------------------------------------- formatting */

const COMPACT = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

export function fmtTokens(n: number | null | undefined): string {
  if (n == null) return '—';
  return n < 1000 ? String(n) : COMPACT.format(n);
}

/**
 * Dollars for a tile, a row or a sentence of the Overview and Usage views: whole dollars with a thousands separator for
 * $100 and more (`$2,610`), cents below (`$12.40`). A cost under one cent is not shown as zero.
 */
export function fmtMoney(usd: number): string {
  if (Math.round(usd * 100) >= 10_000) return `$${Math.round(usd).toLocaleString()}`;
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function fmtSeconds(s: number): string {
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtDay(iso: string): string {
  // 'YYYY-MM-DD' from the query layer, already bucketed in local time.
  return iso.length >= 10 ? iso.slice(5) : iso;
}

export function localDayString(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function startOfLocalDay(daysAgo: number): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d;
}

/**
 * Every local day from `first` through `last` ('YYYY-MM-DD', inclusive), in order. A chart
 * draws only the rows it is given, so without this a day with no turns simply vanished from
 * the axis and the days either side of it read as adjacent.
 */
export function dayRange(first: string, last: string): string[] {
  const [y, m, d] = first.split('-').map(Number);
  const cur = new Date(y, m - 1, d);
  const out: string[] = [];
  for (let day = localDayString(cur); day <= last && out.length < 5000; day = localDayString(cur)) {
    out.push(day);
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

/** Empty model/outcome keys are real rows with an unknown key, not missing rows. */
export function normKey(k: string): string { return k === '' ? 'unknown' : k; }

/* ------------------------------------------------------------- small parts */

export type ChartTheme = { text: string; muted: string; grid: string; surface: string };

/**
 * A KPI tile. `caption` adds a line under the value (text, or text with a change mark); `info`
 * adds a mark in the label row whose title and accessible name carry the text. With neither, the
 * DOM is exactly the old tile.
 */
export function Kpi({ label, value, title, badge, badgeTitle, caption, info }: {
  label: string; value: string; title?: string; badge?: string; badgeTitle?: string; caption?: React.ReactNode; info?: string;
}) {
  return (
    <div style={panel} title={title}>
      <div style={labelStyle}>
        {label}
        {info && <span aria-label={info} title={info} tabIndex={0} style={{ float: 'right', cursor: 'help', letterSpacing: 0 }}>ⓘ</span>}
      </div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 6 }}>
        <span style={{ fontSize: fontVar(21), fontWeight: 600, color: 'var(--color-text-primary)' }}>{value}</span>
        {badge && (
          <span
            title={badgeTitle}
            style={{
              font: `500 ${fontVar(9.5)} var(--font-mono)`, letterSpacing: '.6px', color: 'var(--color-text-tertiary)',
              border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', padding: '1px 5px', cursor: 'help',
            }}
          >{badge}</span>
        )}
      </div>
      {caption && <div style={{ ...muted, fontSize: fontVar(11.5), marginTop: 4 }}>{caption}</div>}
    </div>
  );
}

export function Block({ title, note, children, style }: {
  title: string; note?: string; children: React.ReactNode; style?: React.CSSProperties;
}) {
  return (
    <div style={{ ...panel, ...style }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <div style={labelStyle}>{title}</div>
        {note && <div style={{ font: `400 ${fontVar(10)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>{note}</div>}
      </div>
      <div style={{ marginTop: 12 }}>{children}</div>
    </div>
  );
}

/* --------------------------------------------------------- the heat ramp */

/** One hue, monotonic lightness, near-surface to full accent. Step 0 is the lowest value, not "no value". */
export const HEAT = ['var(--color-elevated)', 'color-mix(in srgb, var(--color-accent) 20%, var(--color-elevated))', 'color-mix(in srgb, var(--color-accent) 45%, var(--color-elevated))', 'color-mix(in srgb, var(--color-accent) 72%, var(--color-elevated))', 'var(--color-accent)'];
/** The surface of a cell with no value: a day with no turns must look different from a quiet day. */
export const HEAT_EMPTY = 'var(--color-pane)';

/** The step of the ramp for a value against the largest value. */
export function heatStep(value: number, max: number): number {
  const t = max > 0 ? value / max : 0;
  return t <= 0.05 ? 0 : t <= 0.25 ? 1 : t <= 0.5 ? 2 : t <= 0.75 ? 3 : 4;
}

/* ------------------------------------------------------- the day calendar */

export interface CalendarCell { day: string; value: number }

/**
 * A grid of days: one column for each week, one row for each weekday, the first cell a Sunday.
 * It scrolls inside its own box when the weeks do not fit (a phone), and it opens at the newest
 * weeks: the box is scrolled to its end when the grid gets its days. A refresh with the same days
 * does not move it again. A day with no value is painted in the surface colour and has an empty
 * title. The Usage view (tokens for each day) and the Overview view (turns for each day) draw the
 * same grid.
 */
export function CalendarGrid({ cells, titleOf, label, testId }: {
  cells: CalendarCell[];
  /** The title of a cell that has a value. */
  titleOf: (cell: CalendarCell) => string;
  /** The accessible name of the grid. */
  label?: string;
  testId?: string;
}) {
  const max = Math.max(0, ...cells.map((c) => c.value));
  const quiet = { font: `400 ${fontVar(10)} var(--font-mono)` };
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (box.current) box.current.scrollLeft = box.current.scrollWidth;
  }, [cells.length]);
  return (
    <>
      <div ref={box} style={{ overflowX: 'auto', paddingBottom: 4 }}>
        <div
          role={label ? 'img' : undefined} aria-label={label} data-testid={testId}
          style={{ display: 'grid', gridTemplateRows: 'repeat(7, 11px)', gridAutoFlow: 'column', gridAutoColumns: '11px', gap: 3, width: 'max-content' }}
        >
          {cells.map((c) => (
            <div
              key={c.day}
              data-day={c.day}
              title={c.value > 0 ? titleOf(c) : ''}
              style={{
                width: 11, height: 11, borderRadius: 'var(--radius-xs)', boxSizing: 'border-box',
                background: c.value > 0 ? HEAT[heatStep(c.value, max)] : HEAT_EMPTY,
                border: c.value > 0 ? 'none' : '1px solid var(--color-border)',
              }}
            />
          ))}
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, ...muted }}>
        <span style={quiet}>less</span>
        {HEAT.map((c) => <span key={c} style={{ width: 11, height: 11, borderRadius: 'var(--radius-xs)', background: c }} />)}
        <span style={quiet}>more</span>
      </div>
    </>
  );
}

export function NoData({ height, message = 'No turns in this range.' }: { height: number; message?: string }) {
  return <div style={{ ...muted, height, display: 'flex', alignItems: 'center' }}>{message}</div>;
}

/**
 * One tooltip, styled once. Every chart gets a tooltip; only the value formatter differs. The
 * formatter's third argument is the hovered item, whose `payload` is the chart row.
 */
export function chartTooltip(
  theme: ChartTheme,
  formatter?: (v: unknown, name: unknown, item?: { payload?: Record<string, unknown> }) => [string, string],
) {
  return (
    <Tooltip
      cursor={{ fill: theme.text, fillOpacity: 0.04 }}
      contentStyle={{ background: theme.surface, border: `1px solid ${theme.grid}`, borderRadius: 'var(--radius-md)', fontSize: fontVar(12) }}
      labelStyle={{ color: theme.muted }}
      itemStyle={{ color: theme.text }}
      formatter={formatter as never}
    />
  );
}

/* ------------------------------------------- shared by Overview and Usage */

export const count = (n: number): string => n.toLocaleString();
/** "1 turn", "2,534 turns". */
export const plural = (n: number, word: string): string => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
export const percent = (share: number): string => `${Math.round(share * 100)}%`;

/** Agent work for a tile or a row: "175 h", "4.5 h", "45 min". */
export function workShort(seconds: number): string {
  const hours = seconds / 3600;
  if (hours >= 10) return `${count(Math.round(hours))} h`;
  if (hours >= 1) return `${Number(hours.toFixed(1))} h`;
  return `${Math.round(seconds / 60)} min`;
}

/**
 * The colour of a change. More agent work, threads, tool calls or turns is good news: the accent.
 * More questions for the owner is not: the warning colour. A decrease of work is a plain fact,
 * not a failure, so it never takes the error colour. With no `moreIsGood` the change is neither
 * good nor bad (dollars, tokens): it has the colour of the text beside it.
 */
function markColor(up: boolean, moreIsGood?: boolean): string {
  if (moreIsGood === undefined) return 'var(--color-text-tertiary)';
  if (up) return moreIsGood ? 'var(--color-accent)' : 'var(--color-status-yellow)';
  return moreIsGood ? 'var(--color-text-tertiary)' : 'var(--color-accent)';
}
/** A text mark with a direction. It is text, so it also reads without the colour. */
export function Mark({ up, moreIsGood }: { up: boolean; moreIsGood?: boolean }) {
  return <span style={{ color: markColor(up, moreIsGood) }}>{up ? '▲' : '▼'}</span>;
}

/** The change of a value against the period before. `new`: the period before had none. `same`: no change. */
export function change(value: number, previous: number): { up: boolean; percent: number } | 'new' | 'same' {
  if (previous === 0) return value > 0 ? 'new' : 'same';
  const percent = Math.round((Math.abs(value - previous) / previous) * 100);
  return percent === 0 ? 'same' : { up: value > previous, percent };
}

/** One label and its value on a line: the records of the Overview, the efficiency list of Usage. */
export function RecordRow({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div data-record title={title} style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, borderBottom: '1px solid var(--color-border)', padding: '6px 0' }}>
      <span style={muted}>{label}</span>
      <span style={{ font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-secondary)', textAlign: 'right' }}>{value}</span>
    </div>
  );
}

export interface RankRow {
  key: string;
  label: string;
  /** The length of the bar, against the largest value of the list. */
  value: number;
  /** The text at the end of the row. */
  text: string;
  color: string;
  title?: string;
}

/**
 * Ranked bars: one row for each entry, with its name, a bar and its value. Plain elements in one
 * grid, compared by length, never by angle. The rows keep the order that they come in.
 */
export function RankRows({ rows, empty = 'No turns in this range.' }: { rows: RankRow[]; empty?: string }) {
  if (rows.length === 0) return <div style={muted}>{empty}</div>;
  const largest = Math.max(0, ...rows.map((row) => row.value));
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(84px, 36%) minmax(0, 1fr) auto', gap: '8px 10px', alignItems: 'center' }}>
      {rows.map((row) => (
        <div key={row.key} data-rank-row={row.key} title={row.title} style={{ display: 'contents' }}>
          <span data-part="label" style={{ color: 'var(--color-text-secondary)', fontSize: fontVar(12), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.label}</span>
          <div style={{ height: 10, borderRadius: 'var(--radius-xs)', background: 'var(--color-pane)', overflow: 'hidden' }}>
            <div data-part="bar" style={{ width: `${largest > 0 ? Math.round((row.value / largest) * 1000) / 10 : 0}%`, height: '100%', borderRadius: 'var(--radius-xs)', background: row.color }} />
          </div>
          <span data-part="value" style={{ font: `400 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>{row.text}</span>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------ counts, words and changes */

/*
 * The names that the Threads view reads. They are the same rules as `count`, `percent`,
 * `workShort`, `change`, `Mark` and `RecordRow` above (the merge of the two branches keeps the
 * two sets; the next commit leaves one).
 */

/** A whole number with a thousands separator: "2,534". */
export const fmtCount = (n: number): string => n.toLocaleString();
/** A share as a whole percent: "14%". */
export const fmtPercent = (share: number): string => `${Math.round(share * 100)}%`;

/** Agent work for a tile or a row: "175 h", "4.5 h", "45 min". */
export function fmtWork(seconds: number): string {
  const hours = seconds / 3600;
  if (hours >= 10) return `${fmtCount(Math.round(hours))} h`;
  if (hours >= 1) return `${Number(hours.toFixed(1))} h`;
  return `${Math.round(seconds / 60)} min`;
}

/** The change of a value against the period before: a direction and a whole percent, `new` (the period before had nothing) or `same`. */
export function changeOf(value: number, previous: number): { up: boolean; percent: number } | 'new' | 'same' {
  if (previous === 0) return value > 0 ? 'new' : 'same';
  const percent = Math.round((Math.abs(value - previous) / previous) * 100);
  return percent === 0 ? 'same' : { up: value > previous, percent };
}

/**
 * A text mark with a direction. It is text, so it also reads without the colour. An increase of
 * a good thing wears the accent; an increase of a thing that costs the owner attention wears the
 * warning colour. A decrease is a plain fact, not a failure: it never takes the error colour.
 */
export function ChangeMark({ up, moreIsGood }: { up: boolean; moreIsGood: boolean }) {
  const color = up
    ? (moreIsGood ? 'var(--color-accent)' : 'var(--color-status-yellow)')
    : (moreIsGood ? 'var(--color-text-tertiary)' : 'var(--color-accent)');
  return <span style={{ color }}>{up ? '▲' : '▼'}</span>;
}

/** One fact: a label on the left, its value on the right, a rule under it. */
export function FactRow({ label, value }: { label: string; value: string }) {
  return (
    <div data-fact={label} style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, borderBottom: '1px solid var(--color-border)', padding: '6px 0' }}>
      <span style={muted}>{label}</span>
      <span style={{ font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-secondary)', textAlign: 'right' }}>{value}</span>
    </div>
  );
}
