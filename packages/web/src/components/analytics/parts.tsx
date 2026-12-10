import { useLayoutEffect, useRef } from 'react';
import { ArrowRight } from '@phosphor-icons/react';
import { Tooltip } from 'recharts';
import { fontVar } from '../../lib/fontSize';
import { HARNESSES } from '../../lib/harnesses';
import type { AnalyticsSummary, ThreadsSort } from '../../api/types';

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

/** A length of time in whole seconds: "42s", "1m 24s", "2h 10m". A fraction is rounded first, so it never reads "60s". */
export function fmtSeconds(s: number): string {
  const whole = Math.round(s);
  if (whole < 60) return `${whole}s`;
  const m = Math.floor(whole / 60);
  if (m < 60) return `${m}m ${whole % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtDay(iso: string): string {
  // 'YYYY-MM-DD' from the query layer, already bucketed in local time.
  return iso.length >= 10 ? iso.slice(5) : iso;
}

/*
 * THE CLOCK OF THE DAYS (4.17.0, the date bug of 4.16.1). The daemon puts each turn on a day of ITS
 * clock (SQLite `localtime`). A browser in another zone (a phone while travelling) must use that
 * clock too, or the range, today, the calendar and the day of the Threads view move by one day.
 * The daemon gives its zone in GET /api/analytics/tracking (`timeZone`). The helpers that turn an
 * instant into a day, or a day into an instant, take that zone; without it (a daemon before 4.17.0)
 * they use the browser's clock, as before. A day string itself ('YYYY-MM-DD') belongs to no clock:
 * `dayRange` and `fmtDayShort` only count and name days.
 */
const pad2 = (n: number) => String(n).padStart(2, '0');
const DAY_MS = 86_400_000;

/** The wall clock of `zone` at an instant, as the UTC ms of the same date and time. */
function wallMs(ms: number, zone: string): number {
  const parts: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms))) parts[p.type] = p.value;
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
}

/** The day ('YYYY-MM-DD') of an instant: on the clock of `zone`, or of this browser without one. */
export function localDayString(d: Date, zone?: string): string {
  if (zone) {
    const w = new Date(wallMs(d.getTime(), zone));
    return `${w.getUTCFullYear()}-${pad2(w.getUTCMonth() + 1)}-${pad2(w.getUTCDate())}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** The start of today, or of the day `daysAgo` days before it: on the clock of `zone`, or of this browser. */
export function startOfLocalDay(daysAgo: number, zone?: string): Date {
  if (zone) return localDayStart(localDayString(new Date(), zone), -daysAgo, zone);
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d;
}

/**
 * The midnight at the start of a day ('YYYY-MM-DD'), or of the day `add` days after it, as an
 * instant: on the clock of `zone`, or of this browser without one. A range of one day is from
 * `localDayStart(day)` to `localDayStart(day, 1)`, also on a day of 23 or of 25 hours.
 */
export function localDayStart(day: string, add = 0, zone?: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  if (!zone) return new Date(y, m - 1, d + add);
  // The UTC ms of that midnight on the wall clock, less the offset of the zone. The offset is read
  // two times: the second read is at the instant itself, so a change of the clock that day is right.
  const wall = Date.UTC(y, m - 1, d + add);
  const first = wall - (wallMs(wall, zone) - wall);
  return new Date(wall - (wallMs(first, zone) - first));
}

/** A day ('YYYY-MM-DD') for a chip or a button: "Nov 12". The same name on every clock. */
export const fmtDayShort = (day: string): string => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
};

/**
 * Every day from `first` through `last` ('YYYY-MM-DD', inclusive), in order. A chart draws only
 * the rows it is given, so without this a day with no turns simply vanished from the axis and the
 * days either side of it read as adjacent. Days are counted as dates: no clock and no zone.
 */
export function dayRange(first: string, last: string): string[] {
  const [y, m, d] = first.split('-').map(Number);
  const out: string[] = [];
  for (let ms = Date.UTC(y, m - 1, d); out.length < 5000; ms += DAY_MS) {
    const c = new Date(ms);
    const day = `${c.getUTCFullYear()}-${pad2(c.getUTCMonth() + 1)}-${pad2(c.getUTCDate())}`;
    if (day > last) break;
    out.push(day);
  }
  return out;
}

/** Empty model/outcome keys are real rows with an unknown key, not missing rows. */
export function normKey(k: string): string { return k === '' ? 'unknown' : k; }

/**
 * The name of a harness as the app shows it ("Claude Code", "Codex", "OpenCode", "Grok",
 * "Antigravity"), from the catalog of harnesses (lib/harnesses.ts). The ledger holds the id
 * (`claude-code`). A provider that the catalog does not know (the provider of a voice turn) keeps its id.
 */
export const harnessName = (provider: string): string => HARNESSES.find((h) => h.type === provider)?.label ?? normKey(provider);

/**
 * The name of a tool as a reader wants it. A tool of an MCP server has the raw name
 * `mcp__server__tool`: it reads "tool (server)", and the raw name is the `title`. Each other name
 * is shown as it is.
 */
export function toolName(raw: string): { text: string; title?: string } {
  const match = /^mcp__(.+?)__(.+)$/.exec(raw);
  return match ? { text: `${match[2]} (${match[1]})`, title: raw } : { text: raw };
}

/**
 * The title of the Cost tile. Cost means one thing on the screen: the tile of the Overview and
 * the tile of Usage hold the blended dollars of every surface, so the two have one explanation.
 */
export function costTitle(estimatedUsd: number, reportedUsd?: number | null): string {
  const surfaces = 'It holds every surface: threads, scheduled runs, Chat, memory questions, voice and plugin assist.';
  return estimatedUsd > 0
    ? `Dollars that the harnesses reported, plus an estimate at API list prices for usage with no reported dollars. ${surfaces} Includes ${fmtMoney(estimatedUsd)} estimated${reportedUsd == null ? '' : ` (${fmtMoney(reportedUsd)} reported)`}. Not an account invoice.`
    : `Dollars that the harnesses reported. ${surfaces} Not an account invoice.`;
}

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

export function Block({ title, note, children, style, anchor }: {
  title: string; note?: string; children: React.ReactNode; style?: React.CSSProperties;
  /** A stable name for a link from another view (`data-anchor`). */
  anchor?: string;
}) {
  return (
    <div data-anchor={anchor} style={{ ...panel, ...style }}>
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

/* ------------------------------------------------ counts, words and changes */

/*
 * The words and marks that the Overview, Usage and Threads views write. There is ONE copy, here:
 * the same number reads the same way in each view.
 */

/**
 * A count: a whole number with a thousands separator, "2,534". A count is never shown with a
 * fraction: the median of an even number of values can be one half (169.5 turns), and it rounds
 * up ("170"). Each view writes a count through this function or through `plural`. Agent work
 * (`fmtWork`) and dollars (`fmtMoney`) are not counts.
 */
export const fmtCount = (n: number): string => Math.round(n).toLocaleString();
/** "1 turn", "2,534 turns". The number is a count (`fmtCount`), and the singular follows the number that is shown. */
export const plural = (n: number, word: string): string => `${fmtCount(n)} ${word}${Math.round(n) === 1 ? '' : 's'}`;
/** A share as a whole percent: "14%". */
export const fmtPercent = (share: number): string => `${Math.round(share * 100)}%`;

/** Agent work for a tile or a row: "175 h", "4.5 h", "45 min". */
export function fmtWork(seconds: number): string {
  const hours = seconds / 3600;
  if (hours >= 10) return `${fmtCount(Math.round(hours))} h`;
  if (hours >= 1) return `${Number(hours.toFixed(1))} h`;
  return `${Math.round(seconds / 60)} min`;
}

/** A date for a row: "Nov 3". No instant: "—". */
export const fmtShortDate = (iso: string | null): string => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—');
/** A date and a time for a caption or a title: "Nov 3, 4:05 PM". */
export const fmtDateTime = (iso: string): string => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** The change of a value against the period before: a direction and a whole percent, `new` (the period before had nothing) or `same`. */
export function changeOf(value: number, previous: number): { up: boolean; percent: number } | 'new' | 'same' {
  if (previous === 0) return value > 0 ? 'new' : 'same';
  const percent = Math.round((Math.abs(value - previous) / previous) * 100);
  return percent === 0 ? 'same' : { up: value > previous, percent };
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
export function ChangeMark({ up, moreIsGood }: { up: boolean; moreIsGood?: boolean }) {
  return <span style={{ color: markColor(up, moreIsGood) }}>{up ? '▲' : '▼'}</span>;
}

/** The compare period in words, by the days of the range: "the 30 days before". null: all time has no compare period. */
export const periodBefore = (days: number | null | undefined): string | null => (
  days == null ? null : days === 1 ? 'the day before' : `the ${fmtCount(days)} days before`
);

/**
 * The change line of a tile against the compare period: the mark and the percent only ("▲ 17%"),
 * "new" when the period before had none, "no change" for the same value. Its title and its
 * accessible name say what it is against; the row of tiles has one caption for that (ChangeNote).
 * Nothing: no compare period (`previous` is null), or zero against zero.
 */
export function tileChange(value: number | null | undefined, previous: number | null | undefined, days: number | null | undefined, moreIsGood?: boolean): React.ReactNode {
  if (value == null || previous == null) return undefined;
  const period = periodBefore(days) ?? 'the period before';
  const delta = changeOf(value, previous);
  if (delta === 'new') return <span title={`None in ${period}.`}>new</span>;
  if (delta === 'same') return previous === 0 ? undefined : <span title={`No change against ${period}.`}>no change</span>;
  return (
    <span role="img" aria-label={`${delta.up ? 'Up' : 'Down'} ${delta.percent}% against ${period}`} title={`${delta.up ? '▲' : '▼'} ${delta.percent}% against ${period}`}>
      <ChangeMark up={delta.up} moreIsGood={moreIsGood} />{` ${delta.percent}%`}
    </span>
  );
}

/** The one caption under a row of tiles: what the change of each tile is against. All time has no compare period, and no caption. */
export function ChangeNote({ days, testId }: { days: number | null | undefined; testId?: string }) {
  const period = periodBefore(days);
  if (!period) return null;
  return <div data-testid={testId} style={{ ...muted, fontSize: fontVar(11.5), marginTop: 6 }}>{`Change is against ${period}.`}</div>;
}

/**
 * One fact: a label on the left, its value on the right, a rule under it. The records of the
 * Overview, the efficiency list of Usage, the facts of one thread.
 *
 * `name` is a name that the value is about, and it can be long (the label of a thread). The value
 * then has two lines: the name, and the figures (`value`) in the muted colour. The name has the
 * width that the row has left, so it is cut with an ellipsis only when it is longer than its line.
 * The label and the figures stay whole. The title of the row has the full text.
 */
export function FactRow({ label, value, title, name }: { label: string; value: string; title?: string; name?: string }) {
  const text: React.CSSProperties = { font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-secondary)', textAlign: 'right' };
  return (
    <div data-fact={label} title={title ?? (name === undefined ? undefined : `${name} · ${value}`)} style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, borderBottom: '1px solid var(--color-border)', padding: '6px 0' }}>
      <span style={name === undefined ? muted : { ...muted, flex: 'none', whiteSpace: 'nowrap' }}>{label}</span>
      {name === undefined ? <span style={text}>{value}</span> : (
        <span style={{ ...text, minWidth: 0 }}>
          <span data-part="name" style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
          <span data-part="figures" style={{ display: 'block', marginTop: 2, whiteSpace: 'nowrap', color: 'var(--color-text-tertiary)' }}>{value}</span>
        </span>
      )}
    </div>
  );
}

/* ------------------------------------------------- links between the views */

/*
 * The views are one design: an insight of the Overview goes to the place that explains it, and a
 * row of Usage opens Threads with that filter set. A view does not change the view or a filter
 * by itself: it calls `goTo`, and the shell (AnalyticsView), which owns the two, does the move.
 */

export type AnalyticsViewId = 'overview' | 'usage' | 'threads' | 'control-plane';
/** The blocks of the Usage view that a link can name: the `data-anchor` of each. */
export type UsageAnchor = 'coverage' | 'ends' | 'tools';

export interface AnalyticsTarget {
  view: AnalyticsViewId;
  /** A shared filter to set. Absent: the filter stays as it is. */
  projectId?: string;
  provider?: string;
  /** Threads: the order of the list. */
  threadSort?: ThreadsSort;
  /** Threads: the thread whose detail opens. */
  openThreadId?: string;
  /** Threads: the ONE local day ('YYYY-MM-DD') whose threads the view shows. The shell shows it as a chip in the filter row. */
  day?: string;
  /** Usage: the block to bring into view. */
  anchor?: UsageAnchor;
}
export type GoTo = (target: AnalyticsTarget) => void;
/** A target that the shell hands to the view it opened. `id` is new for each link, so the same link works two times. */
export type AnalyticsHandoff = AnalyticsTarget & { id: number };

/** A button with no box of its own: the reset under a link. The focus ring is the one of the app (ui.css). */
export const linkReset: React.CSSProperties = {
  padding: 0, border: 'none', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left',
};

/** A link to another view: a real button, so the keyboard reaches it. The text says where it goes. */
export function LinkButton({ children, onClick, title }: { children: string; onClick: () => void; title?: string }) {
  return (
    <button
      type="button" data-link onClick={onClick} title={title}
      style={{ ...linkReset, display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 0', fontSize: fontVar(11.5), color: 'var(--color-accent)' }}
    >
      {children}<ArrowRight size={12} aria-hidden />
    </button>
  );
}

/* ---------------------------------------------------------------- coverage */

/** Whole percents that add up to 100: each share rounded down, and the rest to the largest remainders. */
export function wholePercents(parts: number[]): number[] {
  const total = parts.reduce((n, x) => n + x, 0);
  if (total <= 0) return parts.map(() => 0);
  const exact = parts.map((x) => (x / total) * 100);
  const out = exact.map(Math.floor);
  const order = exact.map((x, i) => ({ i, rest: x - Math.floor(x) })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (let k = 0, left = 100 - out.reduce((n, x) => n + x, 0); k < left; k++) out[order[k % order.length].i] += 1;
  return out;
}

/** The thread turns of a range with their coverage: the summary of the range, or the same figures of the Overview payload. */
export type CoverageSource = Pick<AnalyticsSummary, 'turns'> & Partial<Pick<AnalyticsSummary, 'coverage' | 'unreportedTurns'>>;

/**
 * The usage coverage of the thread turns of a range: the turns that are measured, partial, and
 * with no usage, and the three as whole percents. The coverage strip of Usage reads it from the
 * summary, and the coverage chip of the header from the Overview payload (the daemon counts the
 * two by one rule), so the two show one number. A daemon from before the coverage sends only the
 * turns with no reported usage.
 */
export function coverageOf(summary: CoverageSource): { measured: number; partial: number; noUsage: number; percents: number[] } {
  const unreported = Number(summary.unreportedTurns ?? 0);
  const turns = summary.coverage
    ? { measured: summary.coverage.reported, partial: summary.coverage.partial, noUsage: summary.coverage.missing + summary.coverage.unsupported }
    : { measured: Math.max(0, summary.turns - unreported), partial: 0, noUsage: unreported };
  return { ...turns, percents: wholePercents([turns.measured, turns.partial, turns.noUsage]) };
}

/* ------------------------------------------------------------ ranked bars */

export interface RankRow {
  key: string;
  label: string;
  /** The length of the bar, against the largest value of the list. */
  value: number;
  /** The text at the end of the row. */
  text: string;
  color: string;
  title?: string;
  /** The name of the row is then a link: `label` is its accessible name, `title` says where it goes. */
  action?: { label: string; title: string; onClick: () => void };
}

const rankLabel: React.CSSProperties = { color: 'var(--color-text-secondary)', fontSize: fontVar(12), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };

/**
 * Ranked bars: one row for each entry, with its name, a bar and its value. Plain elements in one
 * grid, compared by length, never by angle. The rows keep the order that they come in.
 */
export function RankRows({ rows, empty = 'No turns in this range.' }: { rows: RankRow[]; empty?: string }) {
  if (rows.length === 0) return <div style={muted}>{empty}</div>;
  const largest = Math.max(0, ...rows.map((row) => row.value));
  // The name column has 40% of the row: at 390 px "Claude Code · terminal" then fits (it was cut at 36%).
  return (
    <div data-rank-rows style={{ display: 'grid', gridTemplateColumns: 'minmax(84px, 40%) minmax(0, 1fr) auto', gap: '8px 10px', alignItems: 'center' }}>
      {rows.map((row) => (
        <div key={row.key} data-rank-row={row.key} title={row.title} style={{ display: 'contents' }}>
          {row.action ? (
            <button
              type="button" data-part="label" aria-label={row.action.label} title={row.action.title} onClick={row.action.onClick}
              style={{ ...rankLabel, ...linkReset, textDecoration: 'underline', textDecorationColor: 'var(--color-text-tertiary)', textUnderlineOffset: 3 }}
            >{row.label}</button>
          ) : <span data-part="label" style={rankLabel}>{row.label}</span>}
          <div style={{ height: 10, borderRadius: 'var(--radius-xs)', background: 'var(--color-pane)', overflow: 'hidden' }}>
            <div data-part="bar" style={{ width: `${largest > 0 ? Math.round((row.value / largest) * 1000) / 10 : 0}%`, height: '100%', borderRadius: 'var(--radius-xs)', background: row.color }} />
          </div>
          <span data-part="value" style={{ font: `400 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>{row.text}</span>
        </div>
      ))}
    </div>
  );
}
