import { useEffect, useMemo, useRef, useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { api, usageApi } from '../../api/client';
import { useAnalyticsFetch } from './useAnalyticsFetch';
import { useProjects } from '../../stores/projects';
import { useIsMobile } from '../../hooks/useIsMobile';
import { makeSeriesScale, OTHER, resolveChartTheme } from './chartTheme';
import { useActiveTheme } from '../../themes/apply';
import {
  Block, ChangeNote, FactRow, Kpi, NoData, RankRows, chartTooltip, costTitle, coverageOf, dayRange, fmtCount, fmtDay, fmtDayShort, fmtMoney, fmtPercent, fmtSeconds, fmtTokens, fmtWork,
  harnessName, labelStyle, localDayString, muted, normKey, panel, tileChange, toolName, type AnalyticsHandoff, type GoTo, type RankRow,
} from './parts';
import type {
  AnalyticsMetric, AnalyticsPoint, AnalyticsRange, AnalyticsSummary, AnalyticsSurface, AnalyticsTopRow, AnalyticsTracking,
  UsageCostRow, UsageView,
} from '../../api/types';
import { fontVar } from '../../lib/fontSize';
import { useSettings } from '../../stores/settings';
import { Segmented } from '../common/Segmented';
import { Button } from '../ui/Button';

/*
 * The Usage view of the Analytics screen (docs/superpowers/specs/2026-11-28-analytics-redesign-design.md,
 * section 3): what the work used. From the top: the coverage strip, six tiles with the change
 * against the compare period, ONE main chart with a metric switch and a split, the ranked blocks,
 * and the history panel. The shell (AnalyticsView) owns the filters.
 *
 * One word means one number. A COST figure always holds every surface (threads, runs of a
 * schedule, Chat, voice, plugin assist): the Cost tile, the three cost lists and the cost chart
 * with each split add up to one total. The COUNTS (turns, threads, agent work, tool calls, tokens)
 * are of THREAD turns, as the summary gives them with no surface; the chart of a count split by
 * surface is the one place that counts the other surfaces, and a line under it says so.
 */

/* ------------------------------------------------------------------- data */

/** Everything a filter changes, but for the chart. Asked for again when a filter moves. */
interface Loaded {
  summary: AnalyticsSummary;
  /** The summary of the compare period. null: all time, which has no compare period. */
  previous: AnalyticsSummary | null;
  /** null: the daemon gave no Usage payload (a daemon from before it answers 404). The blocks that need it then say so. */
  usage: UsageView | null;
  tools: AnalyticsTopRow[];
}

/** The text of a block whose figures the daemon did not give. */
const NOT_AVAILABLE = 'Not available. This daemon is from an older release.';
/** The Usage payload of no turn: the figures that the view reads when the daemon gave none. */
const NO_USAGE: UsageView = {
  coverage: [], outcomes: { finished: 0, asked: 0, error: 0, interrupted: 0, other: 0 },
  turnLength: { turns: 0, medianSeconds: null, buckets: [0, 0, 0, 0, 0] },
  toolCallsPerTurn: { turns: 0, median: null }, fast: { known: 0, fast: 0 }, costByModel: [], costByProject: [],
};

type MetricId = Extract<AnalyticsMetric, 'cost' | 'tokens' | 'workSeconds' | 'turns' | 'toolCalls'>;
type SplitId = 'provider' | 'model' | 'project' | 'surface';
const METRICS: { value: MetricId; label: string }[] = [
  { value: 'cost', label: 'Cost' }, { value: 'tokens', label: 'Tokens' }, { value: 'workSeconds', label: 'Work time' },
  { value: 'turns', label: 'Turns' }, { value: 'toolCalls', label: 'Tool calls' },
];
const SPLITS: { value: SplitId; label: string }[] = [
  { value: 'provider', label: 'By harness' }, { value: 'model', label: 'By model' },
  { value: 'project', label: 'By project' }, { value: 'surface', label: 'By surface' },
];

/** The series of the main chart, with the choice and the range that they are the answer to. */
interface Chart { metric: MetricId; split: SplitId; from?: string; points: AnalyticsPoint[] }

/*
 * The metric and the split that the reader chose last. They are kept for the session: the view
 * opens with them when the reader comes back from another view. A reload starts again.
 */
const FIRST_CHOICE: { metric: MetricId; split: SplitId } = { metric: 'turns', split: 'provider' };
let chosen = { ...FIRST_CHOICE };
/** For tests: the choice of a new session. */
export function resetUsageChartChoice(): void { chosen = { ...FIRST_CHOICE }; }

/**
 * The COLOUR DOMAINS: every key the table has ever held, fetched with no range,
 * no project and no provider.
 *
 * A domain built from filtered data would shrink when a filter shrinks, the scale
 * would rebuild over the survivors, and picking one provider would repaint the
 * models that remain. That is the exact defect `makeSeriesScale` exists to
 * prevent, one layer up: a stable function over a moving domain is still unstable.
 */
interface Domain {
  modelKeys: string[];
  projectKeys: string[];
  providerKeys: string[];
}

/** The surfaces are a fixed list: their colours need no query. */
const SURFACES: AnalyticsSurface[] = ['thread', 'scheduled', 'chat', 'memory', 'voice', 'assist'];
const SURFACE_LABEL: Record<string, string> = { thread: 'Threads', scheduled: 'Scheduled runs', chat: 'Chat', memory: 'Memory questions', voice: 'Voice', assist: 'Plugin assist' };
const TRANSPORT_LABEL: Record<string, string> = { structured: 'Pretty', pty: 'terminal', runner: 'scheduled run', legacy: 'old turns' };
const LENGTH_LABELS = ['under 1 min', '1 to 10 min', '10 to 60 min', '1 to 6 h', 'over 6 h'];
/** The key of the series that holds each series with no colour of its own, when there is more than one. */
const FOLDED = '__other__';
const NONE = '—';
/** The cost of Chat, voice and plugin calls belongs to no project: it is one row of the list by project, and one series of the chart. */
const NO_PROJECT = 'No project (Chat, voice, plugins)';

/**
 * Pivot the long series the daemon returns into the wide rows Recharts wants:
 * one row per day, one column per key. The key list comes back sorted, so the
 * caller can hand it straight to `makeSeriesScale` as a colour domain.
 *
 * Every day of the range gets a row, zero for every key on a quiet day: from the
 * range start (`from`, an ISO instant at local midnight), or from the first day
 * with data when the range is all time, through today.
 */
export function pivot(points: AnalyticsPoint[], keyOf: (p: AnalyticsPoint) => string, from?: string, today?: string, zone?: string): { rows: Record<string, string | number>[]; keys: string[] } {
  const byDay = new Map<string, Record<string, string | number>>();
  const keys = new Set<string>();
  for (const p of points) {
    const k = keyOf(p);
    keys.add(k);
    let row = byDay.get(p.day);
    if (!row) { row = { day: p.day }; byDay.set(p.day, row); }
    row[k] = (Number(row[k]) || 0) + p.value;
  }
  const sortedKeys = [...keys].sort();
  const dataDays = [...byDay.keys()].sort();
  // The days of the daemon (`zone`, from GET /api/analytics/tracking), as the points of the series are.
  const end = today ?? localDayString(new Date(), zone);
  const first = from ? localDayString(new Date(from), zone) : dataDays[0];
  if (!first || !sortedKeys.length) return { rows: [], keys: sortedKeys };
  const last = dataDays.length && dataDays[dataDays.length - 1] > end ? dataDays[dataDays.length - 1] : end;
  const rows = dayRange(first, last).map((day) => {
    const row: Record<string, string | number> = { day };
    for (const k of sortedKeys) row[k] = 0;
    return Object.assign(row, byDay.get(day));
  });
  return { rows, keys: sortedKeys };
}

/** The compare period: the period of the same length that ends at `from`. */
function compareRange(from: string, now = Date.now()): { from: string; to: string } {
  const start = Date.parse(from);
  return { from: new Date(start - (now - start)).toISOString(), to: from };
}

/* ------------------------------------------------------------- small parts */

const MAX_ROWS = 6;
/** The rows of a ranked list that has a limit: all of them when there are six or fewer, else the first five and one row for the rest. */
function withRest(rows: RankRow[], text: (value: number) => string): RankRow[] {
  if (rows.length <= MAX_ROWS) return rows;
  const rest = rows.slice(MAX_ROWS - 1);
  const value = rest.reduce((n, row) => n + row.value, 0);
  return [...rows.slice(0, MAX_ROWS - 1), { key: FOLDED, label: `${fmtCount(rest.length)} more`, value, text: text(value), color: OTHER }];
}
const NO_PRICE_TITLE = 'This usage has no reported dollars and no list price. Its cost is not known.';
const PART_NO_PRICE_TITLE = 'A part of this usage has no reported dollars and no list price. That part is not in this figure.';

/**
 * The rows of a cost list. The rows with a cost, the largest first: all of them when there are
 * six or fewer, else the first five and one row for the rest. A row with no price and no dollars
 * is always shown, and it says "no price": its cost is not known, which is not $0.
 */
function costRows(rows: UsageCostRow[], color: (key: string) => string, labelOf: (row: UsageCostRow) => string): RankRow[] {
  const unknown = rows.filter((row) => row.noPrice && row.costUsd === 0)
    .map((row): RankRow => ({ key: row.key, label: labelOf(row), value: 0, text: 'no price', color: color(row.key), title: NO_PRICE_TITLE }));
  const known = withRest(rows.filter((row) => !(row.noPrice && row.costUsd === 0))
    .map((row): RankRow => ({ key: row.key, label: labelOf(row), value: row.costUsd, text: fmtMoney(row.costUsd), color: color(row.key), title: row.noPrice ? PART_NO_PRICE_TITLE : undefined })), fmtMoney);
  // The rows with no price are before the row for the rest: that row is the end of the list.
  const rest = known.filter((row) => row.key === FOLDED);
  return [...known.filter((row) => row.key !== FOLDED), ...unknown, ...rest];
}

/** The axis and tooltip text of a value of each metric. */
const METRIC_TEXT: Record<MetricId, { axis: (v: number) => string; value: (v: number) => string; whole: boolean }> = {
  cost: { axis: (v) => `$${fmtTokens(Number(v.toFixed(2)))}`, value: fmtMoney, whole: false },
  tokens: { axis: (v) => fmtTokens(v), value: (v) => `${fmtTokens(v)} tokens`, whole: true },
  workSeconds: { axis: (v) => `${Number((v / 3600).toFixed(1))} h`, value: fmtWork, whole: false },
  turns: { axis: fmtCount, value: fmtCount, whole: true },
  toolCalls: { axis: fmtCount, value: fmtCount, whole: true },
};

/* ------------------------------------------------------ the days of the chart */

/**
 * No event of the chart waits for a frame. Recharts gives a click the day that its pointer state
 * holds, and by default it brings that state up to date one frame after a move of the pointer.
 * A tap on a phone is a move and a click in the same frame: in a browser, the click then got the
 * day of the tap before it, or no day (checked with Recharts 3.10.1). With this, the state is up
 * to date when the click comes.
 */
const NO_THROTTLE: readonly never[] = [];

/** Out of view, and there for a screen reader and for the keyboard. */
const OUT_OF_VIEW: React.CSSProperties = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' };

/**
 * The days of the chart as buttons: the keyboard path to the threads of a day, because a bar of
 * the chart cannot take the focus. One button for each day with data, the oldest first.
 *
 * The list is out of view until the keyboard reaches it; with the focus in it, it is one line
 * under the chart that scrolls inside its own box. It is ONE stop of the Tab key (the day that had
 * the focus last, at first the newest day): the arrow keys, Home and End move between the days,
 * so a range of 90 days does not put 90 stops before the blocks under the chart.
 */
function DayLinks({ days, onPick }: { days: string[]; onPick: (day: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [inside, setInside] = useState(false);
  const [last, setLast] = useState<string | null>(null);
  const stop = last !== null && days.includes(last) ? last : days[days.length - 1];
  const onKeyDown = (e: React.KeyboardEvent, i: number) => {
    const to = e.key === 'ArrowLeft' ? i - 1 : e.key === 'ArrowRight' ? i + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? days.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const day = days[Math.max(0, Math.min(days.length - 1, to))];
    setLast(day);
    box.current?.querySelector<HTMLElement>(`[data-day="${day}"]`)?.focus();
  };
  return (
    <div
      ref={box} role="group" aria-label="Days of the chart"
      onFocus={() => setInside(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setInside(false); }}
      style={inside ? { display: 'flex', gap: 6, overflowX: 'auto', marginTop: 8, padding: 3 } : OUT_OF_VIEW}
    >
      {days.map((day, i) => (
        <button
          key={day} type="button" data-day={day} tabIndex={day === stop ? 0 : -1}
          aria-label={`${fmtDayShort(day)}. See its threads.`} title={`See the threads of ${fmtDayShort(day)}`}
          onClick={() => onPick(day)} onFocus={() => setLast(day)} onKeyDown={(e) => onKeyDown(e, i)}
          style={{
            flex: 'none', fontFamily: 'inherit', fontSize: fontVar(11.5), padding: '3px 10px', cursor: 'pointer', whiteSpace: 'nowrap',
            borderRadius: 'var(--radius-pill)', border: '1px solid var(--color-border)', background: 'transparent', color: 'var(--color-text-secondary)',
          }}
        >
          {fmtDayShort(day)}
        </button>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------- the view */

export function UsageAnalytics({ from, days, projectId, provider, filtered, goTo, handoff, zone }: {
  from?: string; projectId: string; provider: string; filtered: boolean;
  /** The zone of the daemon (GET /api/analytics/tracking): its days are the days of this view. Absent: the browser's clock. */
  zone?: string;
  /** The days of the range, for the words of the compare period. null: all time. */
  days?: number | null;
  /** The move to another view (the shell does it). Absent: the rows and the days of the chart are not links. */
  goTo?: GoTo;
  /** The link that opened this view: its `anchor` names the block to bring into view. */
  handoff?: AnalyticsHandoff | null;
}) {
  const isMobile = useIsMobile();
  // Recharts cannot read `var(--color-*)`, so the theme resolves to literals once.
  // Recharts takes real colors, read from the theme tokens; read again when the theme changes.
  const themeId = useActiveTheme((s) => s.theme.id);
  const theme = useMemo(() => resolveChartTheme(), [themeId]);
  // Chart text is SVG that Recharts sizes and measures itself, so it gets a number: the pixel size times the text scale.
  const textScale = useSettings((s) => s.textScale);
  const sessions = useProjects((s) => s.sessions);

  const [data, setData] = useState<Loaded | null>(null);
  const [chart, setChart] = useState<Chart | null>(null);
  const [domain, setDomain] = useState<Domain | null>(null);
  const [tracking, setTracking] = useState<AnalyticsTracking | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [metric, setMetric] = useState<MetricId>(() => chosen.metric);
  const [split, setSplit] = useState<SplitId>(() => chosen.split);
  const [coverageOpen, setCoverageOpen] = useState(false);

  const chooseMetric = (next: string) => { chosen = { ...chosen, metric: next as MetricId }; setMetric(next as MetricId); };
  const chooseSplit = (next: string) => { chosen = { ...chosen, split: next as SplitId }; setSplit(next as SplitId); };

  // The colour domains. Fetched once per mount, and deliberately NOT on `rev`:
  // these are whole-table queries, and re-pulling them on every closed turn would
  // cost far more than it buys. A model first seen mid-session therefore wears
  // OTHER until the page is opened again — a stable grey, which is the property
  // that matters. Nothing here may ever shrink with a filter.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [modelPoints, projectPoints, providerPoints] = await Promise.all([
          api.analyticsSeries({ metric: 'tokens', groupBy: 'model' }),
          api.analyticsSeries({ metric: 'turns', groupBy: 'project' }),
          api.analyticsSeries({ metric: 'turns', groupBy: 'provider' }),
        ]);
        if (cancelled) return;
        setDomain({
          modelKeys: [...new Set(modelPoints.map((p) => normKey(p.key)))],
          projectKeys: [...new Set(projectPoints.map((p) => p.key))],
          providerKeys: [...new Set(providerPoints.map((p) => normKey(p.key)))],
        });
      } catch (e: unknown) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // When recording began, and the notice of the one-time repair: no filter and no turn changes them.
  useEffect(() => {
    let cancelled = false;
    api.analyticsTracking()
      .then((t) => { if (!cancelled) setTracking(t); })
      .catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, []);

  // Every filter is a server-side filter: the daemon binds each one as a SQL parameter, so no
  // block derives a filtered number for itself. The last data stays on screen during a refresh.
  // The daemon reports each closed turn through the single events socket, so an open page follows
  // the work, with no timer and no polling; useAnalyticsFetch holds the rule (a set of requests
  // that is in flight is not asked for again, and the answer for older filters is ignored).
  const filterKey = `${from ?? ''}|${projectId}|${provider}`;
  useAnalyticsFetch(
    filterKey,
    async (): Promise<Loaded> => {
      const range: AnalyticsRange = { ...(from ? { from } : {}), ...(projectId ? { projectId } : {}), ...(provider ? { provider } : {}) };
      const [summary, previous, usage, tools] = await Promise.all([
        api.analyticsSummary(range),
        from ? api.analyticsSummary({ ...range, ...compareRange(from) }) : null,
        // The Usage payload is newer than the summary: a daemon from before it answers 404. This request
        // fails on its own, so the tiles, the chart and the blocks of the summary still show.
        usageApi.analyticsUsage(range).catch(() => null),
        api.analyticsTop({ ...range, dimension: 'tool' }),
      ]);
      return { summary, previous, usage, tools };
    },
    (loaded) => { setData(loaded); setError(null); },
    (e) => setError(e instanceof Error ? e.message : String(e)),
  );

  // The series of the main chart: one request for the chosen metric and split. A change of the
  // metric or of the split asks for this and for nothing else. Cost is asked for with every surface
  // (a cost figure always holds them all), and so is each metric that is split by surface.
  useAnalyticsFetch(
    `${filterKey}|${metric}|${split}`,
    () => api.analyticsSeries({
      ...(from ? { from } : {}), ...(projectId ? { projectId } : {}), ...(provider ? { provider } : {}),
      metric, groupBy: split, ...(split === 'surface' || metric === 'cost' ? { surface: 'all' as const } : {}),
    }),
    // The answer is for the choice of this render: a new choice starts a new request, and the older answer is ignored.
    (points) => setChart({ metric, split, from, points }),
    (e) => setError(e instanceof Error ? e.message : String(e)),
  );

  /*
   * ONE scale per dimension, built from the UNFILTERED domain — every key the
   * table has ever held — and then reused by every block and every filtered view.
   *
   * Sourcing it from the filtered data instead would let a filter shrink the domain,
   * rebuild the scale over the survivors, and repaint them: pick one provider and the
   * models that remain would change colour.
   *
   * The price is that a wide domain pushes more keys past SERIES.length into
   * OTHER. That is the right trade: a stable grey beats a series that changes
   * colour when you touch a filter.
   */
  const modelScale = useMemo(() => makeSeriesScale(domain?.modelKeys ?? []), [domain?.modelKeys]);
  const projectScale = useMemo(() => makeSeriesScale(domain?.projectKeys ?? []), [domain?.projectKeys]);
  const providerScale = useMemo(() => makeSeriesScale(domain?.providerKeys ?? []), [domain?.providerKeys]);
  const surfaceScale = useMemo(() => makeSeriesScale(SURFACES), []);

  const projectName = useMemo(() => {
    const names = new Map(sessions.map((s) => [s.id, s.name]));
    return (id: string) => names.get(id) ?? id;
  }, [sessions]);

  // The main chart: one column for each series. The series with no colour of their own are one
  // series ("other") when there is more than one of them: a legend of many grey marks reads as nothing.
  const drawn = useMemo(() => {
    if (!chart) return null;
    const scale = { provider: providerScale, model: modelScale, project: projectScale, surface: surfaceScale }[chart.split];
    const grey = new Set(chart.points.map((p) => normKey(p.key)).filter((k) => scale(k) === OTHER));
    const fold = grey.size > 1;
    const { rows, keys } = pivot(chart.points, (p) => (fold && grey.has(normKey(p.key)) ? FOLDED : normKey(p.key)), chart.from, undefined, zone);
    const labelOf = (key: string): string => key === FOLDED ? 'other'
      : chart.split === 'provider' ? harnessName(key)
        // The key of a turn with no project is empty, and `normKey` names it "unknown".
        : chart.split === 'project' ? (key === 'unknown' ? NO_PROJECT : projectName(key))
          : chart.split === 'surface' ? SURFACE_LABEL[key] ?? key : key;
    // The series with a colour first, in the order of their keys; "other" is the last one.
    const series = [...keys.filter((k) => k !== FOLDED), ...keys.filter((k) => k === FOLDED)]
      .map((key) => ({ key, label: labelOf(key), color: key === FOLDED ? OTHER : scale(key) }));
    // The days that have a point, the oldest first. A day of the range with no point has a row of zeros, and it is not a link.
    const days = [...new Set(chart.points.map((p) => p.day))].sort();
    return { rows, series, days, text: METRIC_TEXT[chart.metric] };
  }, [chart, providerScale, modelScale, projectScale, surfaceScale, projectName, zone]);

  /*
   * A day of the chart opens the threads of that day: a click on its bar, or its button under the
   * chart (DayLinks). The shell does the move, and it shows the day as a chip in the filter row.
   */
  const openDay = goTo ? (day: string) => goTo({ view: 'threads', day }) : undefined;
  /** Recharts gives the day under the pointer as `activeLabel`. A click outside the days, or on a day with no data, does nothing. */
  const onChartClick = (state: { activeLabel?: string | number; isTooltipActive?: boolean } | null | undefined) => {
    const day = state?.isTooltipActive ? state.activeLabel : undefined;
    if (openDay && typeof day === 'string' && drawn?.days.includes(day)) openDay(day);
  };

  // A link from another view names a block: bring it into view when the blocks are on screen.
  // One time for each link: a refresh, or a filter change after it, does not move the page.
  const ready = Boolean(data && domain && tracking);
  const moved = useRef<number | null>(null);
  useEffect(() => {
    if (!ready || !handoff?.anchor || moved.current === handoff.id) return;
    moved.current = handoff.id;
    document.querySelector(`[data-anchor="${handoff.anchor}"]`)?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [ready, handoff]);

  if (error && (!data || !domain || !tracking)) {
    return <div style={{ padding: '12px 0', color: 'var(--color-status-red)' }}>Analytics unavailable: {error}</div>;
  }
  if (!data || !domain || !tracking) {
    return <div style={{ ...muted, padding: '12px 0' }}>Loading analytics…</div>;
  }

  const { summary, previous, tools } = data;
  const usage = data.usage ?? NO_USAGE;
  /** A block that needs the Usage payload: its content, or the text that says that the daemon did not give it. */
  const fromUsage = (content: React.ReactNode): React.ReactNode => (data.usage ? content : <div style={muted}>{NOT_AVAILABLE}</div>);
  const trackingDate = tracking.trackingStartedAt
    ? new Date(tracking.trackingStartedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    : 'recently';
  // The notice of the one-time correction of older numbers (core analytics/repair-resume.ts).
  const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const repair = tracking.repair;
  const repairNote = repair?.state === 'done' && repair.ranAt
    ? `On ${day(repair.ranAt)} Dispatch corrected ${repair.turns ?? 0} ${repair.turns === 1 ? 'turn' : 'turns'} that counted a resumed thread more than one time. Totals before that date are now lower.`
    : repair?.state === 'failed'
      ? 'Dispatch could not correct older numbers. Totals before this update can be too high.'
      : null;
  const surfaces = SURFACES.filter((name) => summary.bySurface?.[name]);
  // Nothing in the range: no thread turn, and no turn of Chat, voice or a plugin.
  const isEmpty = summary.turns === 0 && surfaces.length === 0;

  const unreported = Number(summary.unreportedTurns ?? 0);
  /*
   * Every turn in this range closed without a usage frame. The token totals are
   * then not a measurement of zero — they are the absence of one, and a "0" would
   * claim work that used nothing. Show '—' and let the coverage strip explain.
   * This is the shape a PTY-ish provider takes once the filter reaches the daemon.
   */
  const nothingReported = summary.turns > 0 && unreported >= summary.turns;
  // The blended dollars of the THREAD turns: the ratio with their agent work, and the blocks by
  // model and by project. A daemon from before this figure sends only the reported dollars.
  const threadCostUsd = summary.costUsd ?? summary.reportedCostUsd ?? null;
  /*
   * The Cost tile: the blended dollars of EVERY surface (threads, runs of a schedule, Chat, voice,
   * plugin assist). Cost means one thing on the screen: it is the figure of the Cost tile of the
   * Overview and the total of the block "By surface · cost". A daemon from before this figure
   * sends the cost of the thread turns only; the title of the tile then says so.
   */
  const every = summary.everySurface;
  const costUsd = every ? every.costUsd : threadCostUsd;
  const costEstimated = every ? every.costEstimatedUsd : summary.costEstimatedUsd ?? 0;
  const costReported = every ? every.reportedCostUsd : summary.reportedCostUsd ?? 0;
  const costKnown = costUsd != null && !(nothingReported && costUsd === 0);
  const costIsPartial = every ? costKnown && every.costIsPartial : !nothingReported && summary.valueIsPartial;
  const noUsageTitle = 'No usage was ever reported for these turns, so there is nothing to count. This is not a measured zero.';

  // The coverage of the thread turns. A daemon from before the coverage sends the turns with no reported usage only.
  const coverage = coverageOf(summary);
  const [measuredPct, partialPct, noUsagePct] = coverage.percents;
  // Some turns reported no usage, or a part of it: a figure that is made from usage does not hold them.
  const usageIsPartial = !nothingReported && coverage.partial + coverage.noUsage > 0;
  const partialTitle = 'Some turns reported no usage, or a part of it. This figure counts only the usage that was reported.';

  const before = (pick: (s: AnalyticsSummary) => number | null | undefined) => (previous ? pick(previous) : null);
  /** The change line of a tile against the compare period. All time has no compare period. */
  const changeLine = (value: number | null | undefined, was: number | null | undefined, moreIsGood?: boolean) => tileChange(value, was, days, moreIsGood);
  const costChange = costKnown ? changeLine(costUsd, before((s) => (every ? s.everySurface?.costUsd : s.costUsd ?? s.reportedCostUsd))) : undefined;

  const columns = (n: number) => (isMobile ? 'minmax(0, 1fr)' : `repeat(${n}, minmax(0, 1fr))`);
  const chartH = isMobile ? 200 : 240;
  const axisTick = { fill: theme.muted, fontSize: 11 * textScale };

  // A row of a harness or of a project is a link: it sets that filter and opens Threads.
  const threadsOf = (label: string, name: string, filter: { projectId: string } | { provider: string }): RankRow['action'] => (
    goTo ? { label: `${label}. See its threads.`, title: `See the threads of ${name}`, onClick: () => goTo({ view: 'threads', ...filter }) } : undefined
  );
  const harnessRows = withRest(usage.coverage.map((row): RankRow => {
    const turns = row.measured + row.partial + row.noUsage;
    const label = `${harnessName(row.provider)} · ${TRANSPORT_LABEL[row.transport] ?? row.transport}`;
    return {
      key: `${row.provider} ${row.transport}`, label, value: turns, text: fmtCount(turns), color: providerScale(normKey(row.provider)),
      action: row.provider ? threadsOf(label, harnessName(row.provider), { provider: row.provider }) : undefined,
    };
  }), fmtCount);
  // The row for the rest is more than one project, and a row with no project id names no filter: neither is a link.
  const projectRows = costRows(usage.costByProject, projectScale, (row) => (row.key ? row.label : NO_PROJECT))
    .map((row): RankRow => (row.key === FOLDED || !row.key ? row : { ...row, action: threadsOf(row.label, row.label, { projectId: row.key }) }));
  const ends = usage.outcomes;
  // The ends are the words of the daemon (core analytics/queries.ts turnEnd). `other` is absent from an older daemon.
  const endOther = ends.other ?? 0;
  const endTotal = ends.finished + ends.asked + ends.error + ends.interrupted + endOther;
  const endRow = (key: string, label: string, n: number, color: string): RankRow => ({
    key, label, value: n, color, text: endTotal > 0 ? `${fmtCount(n)} · ${((n / endTotal) * 100).toFixed(1)}%` : fmtCount(n),
  });
  const hours = (summary.workSeconds ?? 0) / 3600;
  const fast = usage.fast;

  return (
    <>
      {error && <div style={{ ...muted, color: 'var(--color-status-red)', marginBottom: 12 }}>{error}</div>}

      {isEmpty ? (
        <div style={{ ...panel, padding: 24 }}>
          <div style={{ fontSize: fontVar(15), color: 'var(--color-text-primary)' }}>
            {filtered
              ? `No turns match these filters — analytics started ${trackingDate}.`
              : `No turns recorded yet — analytics started ${trackingDate}.`}
          </div>
          <div style={{ ...muted, marginTop: 8, maxWidth: 620 }}>
            Dispatch records one row per turn as you work, from that moment on. Earlier work is
            not recorded.
          </div>
        </div>
      ) : (
        <>
          {/* 1. Coverage: how much of the turns has measured usage. Turns with no usage are NOT a measured zero. */}
          {summary.turns > 0 && (
            <div data-testid="usage-coverage" data-anchor="coverage" style={{ ...panel, marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px 14px', flexWrap: 'wrap' }}>
                <span style={labelStyle}>COVERAGE</span>
                <div
                  role="img" aria-label={`${measuredPct}% of turns measured, ${partialPct}% partial, ${noUsagePct}% no usage reported`}
                  style={{ flex: 1, minWidth: 160, height: 10, display: 'flex', overflow: 'hidden', borderRadius: 'var(--radius-xs)', background: 'var(--color-pane)' }}
                >
                  <div data-part="measured" style={{ width: `${measuredPct}%`, background: 'var(--color-status-green)' }} />
                  <div data-part="partial" style={{ width: `${partialPct}%`, background: 'var(--color-status-yellow)' }} />
                  <div data-part="noUsage" style={{ width: `${noUsagePct}%`, background: 'var(--color-text-tertiary)' }} />
                </div>
                <span data-testid="usage-coverage-text" style={{ ...muted, fontSize: fontVar(11.5) }}>
                  <b style={{ fontWeight: 600, color: 'var(--color-text-primary)' }}>{measuredPct}%</b>
                  {` of turns measured · ${partialPct}% partial · ${noUsagePct}% no usage reported`}
                </span>
                <Button variant="ghost" size="sm" aria-expanded={coverageOpen} onClick={() => setCoverageOpen((open) => !open)}>See what is missing</Button>
              </div>
              {coverageOpen && !data.usage && <div style={{ ...muted, marginTop: 12 }}>{NOT_AVAILABLE}</div>}
              {coverageOpen && data.usage && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ overflowX: 'auto' }}>
                    <table data-testid="usage-coverage-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: fontVar(12) }}>
                      <thead>
                        <tr>
                          {['Harness and transport', 'Measured', 'Partial', 'No usage'].map((name, i) => (
                            <th key={name} scope="col" style={{ ...labelStyle, textAlign: i === 0 ? 'left' : 'right', padding: '6px 8px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }}>{name}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {usage.coverage.map((row) => (
                          <tr key={`${row.provider} ${row.transport}`} data-row={`${row.provider} ${row.transport}`}>
                            <td style={{ padding: '6px 8px', borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-primary)', whiteSpace: 'nowrap' }}>
                              {`${harnessName(row.provider)} · ${TRANSPORT_LABEL[row.transport] ?? row.transport}`}
                            </td>
                            {[row.measured, row.partial, row.noUsage].map((n, i) => (
                              <td key={i} style={{ padding: '6px 8px', borderBottom: '1px solid var(--color-border)', textAlign: 'right', font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-secondary)' }}>{fmtCount(n)}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {coverage.noUsage > 0 && (
                    <div style={{ ...muted, marginTop: 10 }}>
                      {`${fmtCount(coverage.noUsage)} ${coverage.noUsage === 1 ? 'turn' : 'turns'} reported no usage. Their tokens and cost are not in the totals. They are not turns that used nothing.`}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 2. Six tiles, each with the change against the compare period. COST is the dollars the
              harnesses reported, plus a marked list-price estimate for usage with no reported dollars. */}
          <div data-testid="usage-tiles" style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2, 1fr)' : 'repeat(6, 1fr)', gap: 12 }}>
            <Kpi
              label="COST"
              value={costKnown ? fmtMoney(costUsd) : NONE}
              title={every
                ? `${costTitle(costEstimated, costReported)} The other tiles of this view count the turns of your threads.`
                : costEstimated > 0
                  ? `Dollars that the harnesses reported for the turns of your threads, plus an estimate at API list prices for usage with no reported dollars. Includes ${fmtMoney(costEstimated)} estimated (${fmtMoney(costReported)} reported). Not an account invoice.`
                  : 'Dollars that the harnesses reported for the turns of your threads. Not an account invoice.'}
              badge={costIsPartial ? 'partial' : undefined}
              badgeTitle="Some usage is missing, partial, or has no known list price. This figure covers only the usage we can value."
              caption={costChange || costEstimated > 0 ? (
                <>
                  {costChange && <div>{costChange}</div>}
                  {costEstimated > 0 && <div>{`includes ${fmtMoney(costEstimated)} estimated`}</div>}
                </>
              ) : undefined}
            />
            <Kpi
              label="OUTPUT TOKENS" value={nothingReported ? NONE : fmtTokens(summary.outputTokens)} title={nothingReported ? noUsageTitle : undefined}
              badge={usageIsPartial ? 'partial' : undefined} badgeTitle={partialTitle}
              caption={nothingReported ? undefined : changeLine(summary.outputTokens, before((s) => s.outputTokens))}
            />
            <Kpi
              label="AGENT WORK" value={summary.workSeconds == null ? NONE : fmtWork(summary.workSeconds)}
              title="The sum of the lengths of the turns of your threads. One turn counts 6 hours at most."
              caption={changeLine(summary.workSeconds, before((s) => s.workSeconds), true)}
            />
            <Kpi label="TURNS" value={fmtCount(summary.turns)} caption={changeLine(summary.turns, before((s) => s.turns), true)} />
            <Kpi
              label="TOOL CALLS" value={summary.toolCalls == null || (nothingReported && summary.toolCalls === 0) ? NONE : fmtCount(summary.toolCalls)}
              title={nothingReported ? noUsageTitle : undefined}
              badge={usageIsPartial ? 'partial' : undefined} badgeTitle={partialTitle}
              caption={nothingReported ? undefined : changeLine(summary.toolCalls, before((s) => s.toolCalls), true)}
            />
            <Kpi label="THREADS" value={fmtCount(summary.threads)} caption={changeLine(summary.threads, before((s) => s.threads), true)} />
          </div>
          {previous && <ChangeNote days={days} testId="usage-change-note" />}

          {/* 3. ONE main chart: one measure for each day, with a metric switch and a split. */}
          <div data-testid="usage-chart" style={{ ...panel, marginTop: 12 }}>
            <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', justifyContent: 'space-between', gap: 10, flexWrap: isMobile ? undefined : 'wrap' }}>
              <div data-testid="usage-metric-box" style={isMobile ? { overflowX: 'auto' } : undefined}>
                <Segmented ariaLabel="Metric" value={metric} options={METRICS} onChange={chooseMetric} style={{ minWidth: 420, width: isMobile ? undefined : 460 }} />
              </div>
              <div data-testid="usage-split-box" style={isMobile ? { overflowX: 'auto' } : undefined}>
                <Segmented ariaLabel="Split" value={split} options={SPLITS} onChange={chooseSplit} style={{ minWidth: 400, width: isMobile ? undefined : 420 }} />
              </div>
            </div>
            <div style={{ marginTop: 12 }}>
              {!drawn ? <div style={{ ...muted, height: chartH, display: 'flex', alignItems: 'center' }}>Loading analytics…</div>
                : drawn.rows.length === 0 ? <NoData height={chartH} /> : (
                  <ResponsiveContainer width="100%" height={chartH} minHeight={chartH}>
                    <BarChart
                      data={drawn.rows} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}
                      {...(openDay ? { onClick: onChartClick, throttledEvents: NO_THROTTLE, style: { cursor: 'pointer' } } : {})}
                    >
                      <CartesianGrid stroke={theme.grid} vertical={false} />
                      {/* On a phone a label for each seventh day: the days of a long range do not fit. */}
                      <XAxis dataKey="day" tickFormatter={fmtDay} tick={axisTick} tickLine={false} axisLine={{ stroke: theme.grid }} interval={isMobile && drawn.rows.length > 14 ? 6 : 'preserveEnd'} />
                      <YAxis tickFormatter={drawn.text.axis} allowDecimals={!drawn.text.whole} tick={axisTick} tickLine={false} axisLine={false} width={Math.round(48 * textScale)} />
                      {chartTooltip(theme, (v, name) => [drawn.text.value(Number(v)), String(name)])}
                      {drawn.series.length > 1 && (
                        <Legend
                          formatter={(v: string) => <span style={{ color: theme.muted, fontSize: fontVar(11) }}>{v}</span>}
                          wrapperStyle={{ paddingTop: 4 }}
                        />
                      )}
                      {drawn.series.map((s) => (
                        <Bar
                          key={s.key} dataKey={s.key} name={s.label} stackId="usage" fill={s.color}
                          stroke={theme.surface} strokeWidth={2} radius={[4, 4, 0, 0]}
                          isAnimationActive={false}
                        />
                      ))}
                    </BarChart>
                  </ResponsiveContainer>
                )}
            </div>
            {/* The line under the chart. One series has no legend: the line names it. With a place to go, it says that a bar is a link. */}
            {drawn && drawn.rows.length > 0 && (drawn.series.length === 1 || openDay) && (
              <div style={{ ...muted, fontSize: fontVar(11), marginTop: 6, display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '2px 12px' }}>
                {drawn.series.length === 1 && <span>{drawn.series[0].label}</span>}
                {openDay && <span>Select a bar to see the threads of that day.</span>}
              </div>
            )}
            {/* The counts are of thread turns. A count that is split by surface is the one chart that also counts the other surfaces. */}
            {drawn && drawn.rows.length > 0 && chart?.split === 'surface' && chart.metric !== 'cost' && (
              <div style={{ ...muted, fontSize: fontVar(11), marginTop: 4 }}>This split also counts Chat turns, memory questions, voice sessions and plugin calls.</div>
            )}
            {openDay && drawn && drawn.days.length > 0 && <DayLinks days={drawn.days} onPick={openDay} />}
          </div>

          {/* 4. Ranked bars — length, not angle. Never a pie. */}
          <div data-testid="usage-ranked" style={{ display: 'grid', gridTemplateColumns: columns(3), gap: 12, marginTop: 12 }}>
            <Block title="BY HARNESS · TURNS">{fromUsage(<RankRows rows={harnessRows} />)}</Block>
            <Block title="BY MODEL · COST">
              {fromUsage(<RankRows rows={costRows(usage.costByModel, (key) => modelScale(normKey(key)), (row) => normKey(row.label))} empty="No usage in this range." />)}
            </Block>
            <Block title="BY PROJECT · COST">
              {fromUsage(<RankRows rows={projectRows} empty="No usage in this range." />)}
            </Block>
          </div>

          {/* 5. Every surface, how the turns end, and how long a turn is. */}
          <div data-testid="usage-ends" style={{ display: 'grid', gridTemplateColumns: columns(3), gap: 12, marginTop: 12 }}>
            <Block title="BY SURFACE · COST">
              <RankRows
                rows={surfaces.map((name): RankRow => {
                  const usd = summary.bySurface![name]!.costUsd;
                  return { key: name, label: SURFACE_LABEL[name], value: usd, text: fmtMoney(usd), color: surfaceScale(name) };
                })}
                empty="No usage in this range."
              />
              {summary.bySurface?.voice && (
                <div style={{ ...muted, fontSize: fontVar(11.5), marginTop: 10 }}>Voice is real API spend. The other rows are plan usage at list price.</div>
              )}
            </Block>
            <Block title="HOW TURNS END" anchor="ends">
              {fromUsage(<RankRows rows={[
                endRow('finished', 'Finished', ends.finished, 'var(--color-status-green)'),
                endRow('asked', 'Asked you', ends.asked, 'var(--color-status-yellow)'),
                endRow('error', 'Error', ends.error, 'var(--color-status-red)'),
                endRow('interrupted', 'Interrupted', ends.interrupted, 'var(--color-text-tertiary)'),
                ...(endOther > 0 ? [endRow('other', 'Other', endOther, 'var(--color-chart-other)')] : []),
              ]} />)}
            </Block>
            {/* The MEDIAN: a turn left open for days does not move it. */}
            <Block title="TURN LENGTH" note={usage.turnLength.medianSeconds == null ? undefined : `median ${fmtSeconds(usage.turnLength.medianSeconds)}`}>
              {fromUsage(usage.turnLength.turns === 0 ? <div style={muted}>No turn in this range has a length.</div> : (
                <RankRows rows={LENGTH_LABELS.map((label, i): RankRow => {
                  const n = usage.turnLength.buckets[i] ?? 0;
                  return { key: label, label, value: n, text: fmtCount(n), color: 'var(--color-chart-1)' };
                })} />
              ))}
            </Block>
          </div>

          {/* 6. The tools, and the efficiency figures. */}
          <div data-testid="usage-tools" style={{ display: 'grid', gridTemplateColumns: columns(2), gap: 12, marginTop: 12 }}>
            <Block title="TOOLS YOUR AGENTS USE MOST" anchor="tools">
              <RankRows
                rows={tools.map((row): RankRow => {
                  const name = toolName(row.label);
                  return { key: row.key, label: name.text, title: name.title, value: row.value, text: fmtCount(row.value), color: 'var(--color-chart-1)' };
                })}
                empty="Dispatch records the names of tools from release 4.16.0 on."
              />
            </Block>
            <Block title="EFFICIENCY">
              <FactRow
                label="Cost for each hour of agent work" value={threadCostUsd != null && !(nothingReported && threadCostUsd === 0) && hours > 0 ? fmtMoney(threadCostUsd / hours) : NONE}
                title="The cost of the turns of your threads, for each hour of their agent work."
              />
              <FactRow
                label="Tokens read from cache" value={!nothingReported && summary.totalTokens > 0 ? fmtPercent(summary.cacheReadTokens / summary.totalTokens) : NONE}
                title="The tokens that the model read from its cache, as a share of all tokens."
              />
              <FactRow
                label="Tool calls for each turn (median)" value={usage.toolCallsPerTurn.median == null ? NONE : fmtCount(usage.toolCallsPerTurn.median)}
                title="The median over the turns that reported usage or a tool call."
              />
              <FactRow label="Compactions" value={summary.compactions == null ? NONE : fmtCount(summary.compactions)} />
              {fast.known > 0 && (
                <FactRow
                  label="Turns in fast mode" value={fmtPercent(fast.fast / fast.known)}
                  title={`${fmtCount(fast.fast)} of the ${fmtCount(fast.known)} turns whose speed is known.`}
                />
              )}
            </Block>
          </div>

          {/* 7. Recording floor — when measurement began. Live recording only;
              nothing can write turns for the time before this date. */}
          <div style={{ ...panel, marginTop: 12 }}>
            <div style={labelStyle}>HISTORY</div>
            <div style={{ ...muted, marginTop: 6 }}>
              Analytics started {trackingDate}. Dispatch records turns live from that moment on;
              earlier work is not recorded.
            </div>
            {repairNote && <div style={{ ...muted, marginTop: 6 }}>{repairNote}</div>}
          </div>
        </>
      )}
    </>
  );
}
