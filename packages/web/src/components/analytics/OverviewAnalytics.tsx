import { useEffect, useMemo, useState } from 'react';
import { Clock, Coins, HourglassMedium, Lightning, Question, Wrench, type Icon } from '@phosphor-icons/react';
import { api } from '../../api/client';
import { useAnalyticsFetch } from './useAnalyticsFetch';
import { useIsMobile } from '../../hooks/useIsMobile';
import { fontVar } from '../../lib/fontSize';
import {
  Block, CalendarGrid, ChangeMark, ChangeNote, FactRow, HEAT, HEAT_EMPTY, Kpi, LinkButton, changeOf, costTitle, dayRange, fmtCount, fmtDateTime, fmtMoney, fmtPercent,
  fmtSeconds, fmtShortDate, fmtWork, harnessName, heatStep, localDayString, muted, panel, periodBefore, plural, tileChange, toolName,
  type AnalyticsTarget, type CalendarCell, type CoverageSource, type GoTo,
} from './parts';
import type {
  OverviewAnalytics as Payload, OverviewInsight, OverviewVersusKey, OverviewVersusRow,
} from '../../api/types';

/*
 * The Overview view of the Analytics screen (docs/superpowers/specs/2026-11-28-analytics-redesign-design.md,
 * sections 2 and 5): how the work goes. The daemon sends one payload (core analytics/overview.ts,
 * which states the rule behind each figure) and selects the insights; this view writes the
 * sentences and draws. The shell (AnalyticsView) owns the filters.
 */

/* ------------------------------------------------------------- formatting */

/** Agent work in a sentence: "175 hours", "4.5 hours", "45 minutes". */
function workWords(seconds: number): string {
  const hours = seconds / 3600;
  if (hours >= 10) return plural(Math.round(hours), 'hour');
  if (hours >= 1) { const h = Number(hours.toFixed(1)); return `${h} hour${h === 1 ? '' : 's'}`; }
  return plural(Math.round(seconds / 60), 'minute');
}
/** A wait in a sentence: "40 seconds", "1.7 minutes", "26 minutes", "4.5 hours". */
function spanWords(seconds: number): string {
  if (seconds < 90) return plural(Math.round(seconds), 'second');
  const unit = seconds < 5400 ? 'minute' : 'hour';
  const value = seconds / (unit === 'minute' ? 60 : 3600);
  // A length of time, not a count: under 10 it keeps one decimal ("1.7 minutes"), as agent work does.
  const shown = value < 10 ? Number(value.toFixed(1)) : Math.round(value);
  return `${shown.toLocaleString()} ${unit}${shown === 1 ? '' : 's'}`;
}
/** An hour of the day in words: "12 AM", "4 PM". */
const hourWords = (hour: number): string => `${hour % 12 === 0 ? 12 : hour % 12} ${hour < 12 ? 'AM' : 'PM'}`;
/** An hour of the day on an axis: "12a", "3p". */
const hourTick = (hour: number): string => `${hour % 12 === 0 ? 12 : hour % 12}${hour < 12 ? 'a' : 'p'}`;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = (n: number): string => String(n).padStart(2, '0');

/** A local day of the daemon ('YYYY-MM-DD') as a date in words. */
function dayWords(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/* --------------------------------------------------------------- insights */

const INSIGHT_ICON: Record<OverviewInsight['id'], Icon> = {
  waits: HourglassMedium, asked: Question, longestRun: Lightning, costShare: Coins, busyHour: Clock, topTool: Wrench,
};

/** The sentence and the detail line of an insight. The numbers come from the daemon as they are. */
function insightText(i: OverviewInsight): [React.ReactNode, string] {
  switch (i.id) {
    case 'waits':
      return [
        `Agents waited for you ${plural(i.count, 'time')}. The median wait was ${spanWords(i.medianSeconds)}.`,
        `1 wait in 10 was longer than ${spanWords(i.p90Seconds)}.${i.topThread ? ` ${i.topThread.label} waited the most.` : ''}`,
      ];
    case 'asked':
      return [
        `Agents asked for help in ${fmtPercent(i.share)} of turns, ${i.share < i.previousShare ? 'down' : 'up'} from ${fmtPercent(i.previousShare)}.`,
        `${fmtCount(i.asked)} of ${plural(i.turns, 'turn')} ended with a question for you.`,
      ];
    case 'longestRun':
      return [
        `The longest run without you was ${fmtSeconds(i.seconds)}, with ${plural(i.toolCalls, 'tool call')}.`,
        `${i.label}, with ${harnessName(i.provider)}, on ${fmtShortDate(i.startedAt)}.`,
      ];
    case 'costShare':
      return [
        `One thread used ${fmtPercent(i.share)} of the cost in this period.`,
        `${i.label}: ${fmtMoney(i.costUsd)} of ${fmtMoney(i.totalUsd)}.${i.nextShare === null ? '' : ` The next thread used ${fmtPercent(i.nextShare)}.`}`,
      ];
    case 'busyHour':
      return [
        `The busiest hour is ${hourWords(i.hour)}, with ${fmtPercent(i.share)} of turns.`,
        `${fmtPercent(i.outsideShare)} of turns start outside 8 AM to 6 PM.`,
      ];
    case 'topTool': {
      // A tool of an MCP server reads "tool (server)"; its raw name is the title.
      const tool = toolName(i.name);
      return [
        <>The most used tool is <span title={tool.title}>{tool.text}</span>{`, with ${plural(i.calls, 'call')}.`}</>,
        `${fmtPercent(i.share)} of the ${fmtCount(i.totalCalls)} tool calls that have a name.`,
      ];
    }
  }
}

/**
 * The place that explains an insight, and the words of its link (design, section 1): a sorted
 * list of Threads, one thread, or a block of Usage. The busy hour has no such place: the block
 * "When the work happens" of this view shows it.
 */
function insightLink(i: OverviewInsight): { label: string; target: AnalyticsTarget } | null {
  switch (i.id) {
    case 'waits': return { label: 'See the threads that waited', target: { view: 'threads', threadSort: 'waited' } };
    case 'asked': return { label: 'See how turns end', target: { view: 'usage', anchor: 'ends' } };
    case 'longestRun': return { label: 'Open this thread in Threads', target: { view: 'threads', openThreadId: i.terminalId } };
    case 'costShare': return { label: 'See where the cost went', target: { view: 'threads', threadSort: 'cost', openThreadId: i.terminalId } };
    case 'topTool': return { label: 'See the tools', target: { view: 'usage', anchor: 'tools' } };
    case 'busyHour': return null;
  }
}

function InsightCard({ insight, goTo }: { insight: OverviewInsight; goTo?: GoTo }) {
  const Glyph = INSIGHT_ICON[insight.id];
  const [sentence, detail] = insightText(insight);
  const link = goTo ? insightLink(insight) : null;
  return (
    <div data-testid={`insight-${insight.id}`} style={{ ...panel, display: 'flex', gap: 12, alignItems: 'flex-start' }}>
      <div style={{ flex: 'none', width: 30, height: 30, borderRadius: 'var(--radius-md)', background: 'var(--color-hover)', display: 'grid', placeItems: 'center', color: 'var(--color-accent)' }}>
        <Glyph size={16} aria-hidden />
      </div>
      <div style={{ minWidth: 0 }}>
        <div data-line style={{ fontSize: fontVar(13.5), color: 'var(--color-text-primary)' }}>{sentence}</div>
        <div data-line style={{ ...muted, fontSize: fontVar(11.5), marginTop: 3 }}>{detail}</div>
        {link && goTo && <div style={{ marginTop: 2 }}><LinkButton onClick={() => goTo(link.target)}>{link.label}</LinkButton></div>}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- heatmap */

/**
 * Turns by weekday and hour. Plain elements in one grid, not a chart library: the 24 columns
 * share the width that the block has, so it fits a phone with no sideways scroll. The colour is
 * the accent in steps (parts.tsx HEAT), on a square-root scale so that one busy hour does not
 * make each other hour look empty.
 */
/**
 * What the matrix of the grid says in words: its busiest hour (the first of two equal ones, in
 * the order of the grid), and the share of its turns that start outside 8 AM to 6 PM. The
 * accessible name of the grid and the line under it read this ONE place, so the two name one
 * hour, of the same 90 days as the cells. `peak` null: the grid has no turn.
 */
function heatFacts(rows: number[][]): { peak: { weekday: number; hour: number; turns: number } | null; outsideShare: number } {
  let peak: { weekday: number; hour: number; turns: number } | null = null;
  let total = 0;
  let outside = 0;
  rows.forEach((row, weekday) => row.forEach((value, hour) => {
    total += value;
    if (hour < 8 || hour >= 18) outside += value;
    if (value > 0 && (!peak || value > peak.turns)) peak = { weekday, hour, turns: value };
  }));
  return { peak, outsideShare: total > 0 ? outside / total : 0 };
}

function Heatmap({ rows, compact }: { rows: number[][]; compact: boolean }) {
  const max = Math.max(0, ...rows.flat());
  const { peak } = heatFacts(rows);
  const label = `Turns by weekday and hour for the last 90 days. ${peak
    ? `The busiest hour is ${WEEKDAYS[peak.weekday]} ${pad(peak.hour)}:00, with ${plural(peak.turns, 'turn')}.`
    : 'There are no turns.'}`;
  const axis: React.CSSProperties = { font: `400 ${fontVar(9.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)', whiteSpace: 'nowrap' };
  return (
    <div
      data-testid="overview-heatmap" role="img" aria-label={label}
      style={{ display: 'grid', gridTemplateColumns: 'auto repeat(24, minmax(0, 1fr))', gap: compact ? 2 : 3, alignItems: 'center' }}
    >
      <span />
      {Array.from({ length: 8 }, (_, i) => (
        <span key={i} data-hour style={{ ...axis, gridColumn: 'span 3' }}>{hourTick(i * 3)}</span>
      ))}
      {rows.map((row, weekday) => [
        <span key={`day-${weekday}`} data-weekday style={{ ...axis, paddingRight: 4 }}>{WEEKDAYS[weekday].slice(0, 3)}</span>,
        ...row.map((value, hour) => (
          <div
            key={`${weekday}-${hour}`}
            data-cell={`${weekday}-${hour}`}
            title={`${WEEKDAYS[weekday].slice(0, 3)} ${pad(hour)}:00 · ${plural(value, 'turn')}`}
            style={{
              height: compact ? 14 : 18, borderRadius: 'var(--radius-xs)',
              background: value > 0 ? HEAT[Math.max(1, heatStep(Math.sqrt(value), Math.sqrt(max)))] : HEAT_EMPTY,
            }}
          />
        )),
      ])}
    </div>
  );
}

/* ----------------------------------------------------------------- versus */

const VERSUS_LABEL: Record<OverviewVersusKey, string> = {
  workSeconds: 'Agent work', threads: 'Threads', toolCalls: 'Tool calls', turns: 'Turns', asked: 'Asked you',
};
const barWidth = (value: number, largest: number): string => `${largest > 0 ? Math.round((value / largest) * 1000) / 10 : 0}%`;

/** One row: the label, a bar for this period over a bar for the period before, the value and the change. */
function VersusRow({ row }: { row: OverviewVersusRow }) {
  const previous = row.previous ?? 0;
  const largest = Math.max(row.value, previous);
  const moreIsGood = row.key !== 'asked';
  const delta = changeOf(row.value, previous);
  // The upper bar is this period: the accent. It takes the warning colour only for more questions.
  const now = !moreIsGood && row.value > previous ? 'var(--color-status-yellow)' : 'var(--color-accent)';
  const track: React.CSSProperties = { background: 'var(--color-pane)', borderRadius: 'var(--radius-xs)', overflow: 'hidden' };
  return (
    <div data-versus={row.key} style={{ display: 'contents' }}>
      <span data-part="label" style={{ color: 'var(--color-text-secondary)', fontSize: fontVar(12), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{VERSUS_LABEL[row.key]}</span>
      <div style={{ display: 'grid', gap: 3, minWidth: 0 }}>
        <div style={track}><div data-bar="now" style={{ width: barWidth(row.value, largest), height: 7, borderRadius: 'var(--radius-xs)', background: now }} /></div>
        <div style={track}><div data-bar="before" style={{ width: barWidth(previous, largest), height: 4, borderRadius: 'var(--radius-xs)', background: 'var(--color-text-tertiary)' }} /></div>
      </div>
      <span style={{ font: `400 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
        <span data-part="value" style={{ color: 'var(--color-text-primary)' }}>{row.key === 'workSeconds' ? fmtWork(row.value) : fmtCount(row.value)}</span>
        {' '}
        <span data-part="change">
          {delta === 'new' ? 'new' : delta === 'same' ? 'no change' : <><ChangeMark up={delta.up} moreIsGood={moreIsGood} />{` ${delta.percent}%`}</>}
        </span>
      </span>
    </div>
  );
}

/* ---------------------------------------------------------------- records */

function Records({ records }: { records: Payload['records'] }) {
  const none = '—';
  return (
    <Block title="RECORDS · ALL TIME" note="every project and provider">
      <FactRow label="Busiest day" value={records.busiestDay ? `${dayWords(records.busiestDay.day)} · ${plural(records.busiestDay.turns, 'turn')}` : none} />
      {/* The label of a thread has its own line, and the figures a second line: a label that fits is whole. */}
      {records.longestThread
        ? <FactRow label="Longest thread" name={records.longestThread.label} value={`${plural(records.longestThread.turns, 'turn')} · ${plural(records.longestThread.days, 'day')}`} />
        : <FactRow label="Longest thread" value={none} />}
      <FactRow label="Longest turn with work" value={records.longestTurnSeconds > 0 ? fmtSeconds(records.longestTurnSeconds) : none} />
      <FactRow label="Most tools in one turn" value={fmtCount(records.mostToolsInTurn)} />
      <FactRow label="Best streak" value={plural(records.bestStreak, 'day')} />
      <FactRow label="Most agents at one time" value={fmtCount(records.peakConcurrency)} />
      <FactRow label="Agent work, total" value={fmtWork(records.workSeconds)} />
      <FactRow label="Tool calls, total" value={fmtCount(records.toolCalls)} />
    </Block>
  );
}

/* -------------------------------------------------------------- the view */

const accent: React.CSSProperties = { fontStyle: 'normal', color: 'var(--color-accent)' };

export function OverviewAnalytics({ from, days, projectId, provider, filtered, goTo, onCoverage, zone }: {
  from?: string; projectId: string; provider: string; filtered: boolean;
  /** The zone of the daemon (GET /api/analytics/tracking): its days are the days of this view. Absent: the browser's clock. */
  zone?: string;
  /** The days of the range, for the words of the compare period. null: all time. */
  days?: number | null;
  /** The move to another view (the shell does it). Absent: the insights have no link. */
  goTo?: GoTo;
  /**
   * The coverage of the payload on screen, for the chip in the header of the shell. null: there
   * is no payload (the first load, an answer with no coverage, or this view is gone). It must be
   * a stable function (the setter of a state).
   */
  onCoverage?: (coverage: CoverageSource | null) => void;
}) {
  const isMobile = useIsMobile();
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [trackingStartedAt, setTrackingStartedAt] = useState<string | null>(null);

  // When recording began: only the empty state reads it, so it never holds the view back.
  useEffect(() => {
    let cancelled = false;
    api.analyticsTracking()
      .then((tracking) => { if (!cancelled) setTrackingStartedAt(tracking.trackingStartedAt); })
      .catch(() => { /* the empty state then gives no date */ });
    return () => { cancelled = true; };
  }, []);

  // One request for each refresh. The last payload stays on screen until the next one arrives.
  // The daemon reports each closed turn through the single events socket, so an open page follows
  // the work, with no timer and no polling; useAnalyticsFetch holds the rule (a request that is in
  // flight is not asked for again, and the answer for older filters is ignored).
  useAnalyticsFetch(
    `${from ?? ''}|${projectId}|${provider}`,
    () => api.analyticsOverview({ ...(from ? { from } : {}), ...(projectId ? { projectId } : {}), ...(provider ? { provider } : {}) }),
    (payload) => { setData(payload); setError(null); },
    (e) => setError(e instanceof Error ? e.message : String(e)),
  );

  // The coverage of the range is in the payload: the header chip needs no request of its own. It is
  // the figure of the payload on screen, so it stays during a refresh, and it goes with this view.
  useEffect(() => {
    onCoverage?.(data?.coverage ? { turns: data.headline.turns, coverage: data.coverage } : null);
  }, [data, onCoverage]);
  useEffect(() => () => onCoverage?.(null), [onCoverage]);

  // The days of the calendar that have come: the daemon sends whole weeks, and the days after today hold nothing.
  const calendarCells = useMemo((): CalendarCell[] => {
    if (!data) return [];
    const { start, values } = data.calendar;
    // Today of the daemon: its calendar ends there, also when the browser is in another zone.
    return dayRange(start, localDayString(new Date(), zone)).slice(0, values.length).map((day, i) => ({ day, value: values[i] }));
  }, [data, zone]);

  if (error && !data) {
    return <div style={{ padding: '12px 0', color: 'var(--color-status-red)' }}>Analytics unavailable: {error}</div>;
  }
  if (!data) {
    return <div style={{ ...muted, padding: '12px 0' }}>Loading analytics…</div>;
  }

  const { headline, tiles, records, insights } = data;
  const failed = error && <div style={{ ...muted, color: 'var(--color-status-red)', marginBottom: 12 }}>{error}</div>;

  // Nothing in the range: no thread turn, and no dollar from Chat, voice or a plugin.
  if (headline.turns === 0 && tiles.cost.value === 0) {
    const started = trackingStartedAt
      ? ` — analytics started ${new Date(trackingStartedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`
      : '';
    return (
      <>
        {failed}
        <div style={{ ...panel, padding: 24 }}>
          <div style={{ fontSize: fontVar(15), color: 'var(--color-text-primary)' }}>
            {filtered ? `No turns match these filters${started}.` : `No turns recorded yet${started}.`}
          </div>
          <div style={{ ...muted, marginTop: 8, maxWidth: 620 }}>
            Dispatch records one row per turn as you work, from that moment on. Earlier work is not recorded.
          </div>
        </div>
        {/* The records take no filter: a quiet range must not hide them. */}
        {records.busiestDay && <div style={{ marginTop: 12 }}><Records records={records} /></div>}
      </>
    );
  }

  const period = headline.rangeDays === null
    ? 'from the start of tracking to now'
    : headline.rangeDays === 1 ? 'in the last day' : `in the last ${fmtCount(headline.rangeDays)} days`;
  const activeOn = headline.rangeDays === null ? plural(headline.activeDays, 'day') : `${fmtCount(headline.activeDays)} of ${fmtCount(headline.rangeDays)}`;

  const workCaption = tileChange(tiles.work.value, tiles.work.previous, days, true);

  // The share of turns that asked, against the share before: the two are percents, so the line gives the share before.
  const { share, previousShare } = tiles.asked;
  const before = periodBefore(days) ?? 'the period before';
  const askedUp = share !== null && previousShare !== null && share > previousShare;
  const askedCaption = share === null || previousShare === null ? undefined
    : fmtPercent(share) === fmtPercent(previousShare) ? <span title={`No change against ${before}.`}>no change</span>
      : (
        <span role="img" aria-label={`${askedUp ? 'Up' : 'Down'} from ${fmtPercent(previousShare)} in ${before}`} title={`${askedUp ? '▲' : '▼'} from ${fmtPercent(previousShare)} in ${before}`}>
          <ChangeMark up={askedUp} moreIsGood={false} />{` from ${fmtPercent(previousShare)}`}
        </span>
      );

  // The line under the grid is made from the matrix of the grid, not from the `busyHour` insight: that insight is of the
  // range, and the daemon leaves it out when four other insights are shown.
  const heat = heatFacts(data.heatmap);
  const activeCalendarDays = calendarCells.filter((c) => c.value > 0).length;
  const one = '1fr';

  return (
    <>
      {failed}

      {/* 1. The headline: one sentence, and one line of totals. */}
      <div style={panel}>
        <div data-testid="overview-headline" style={{ fontSize: fontVar(isMobile ? 19 : 22), fontWeight: 600, lineHeight: 1.3, color: 'var(--color-text-primary)' }}>
          Your agents worked <em style={accent}>{workWords(headline.workSeconds)}</em> {period}. You were active on <em style={accent}>{activeOn}</em>{headline.rangeDays === null ? '' : ' days'}
          {headline.currentStreak > 0
            ? <>, and the current streak is <em style={accent}>{plural(headline.currentStreak, 'day')}</em>.</>
            : '. There is no current streak.'}
        </div>
        <div style={{ ...muted, fontSize: fontVar(11.5), marginTop: 10 }}>
          {/* The turns here are THREAD turns; the active days, the streak and the calendar count every surface.
              Under a project or provider filter the streak follows the filter and the record does not: no best streak here then. */}
          {`${projectId || provider ? '' : `Best streak: ${plural(headline.bestStreak, 'day')} · `}${plural(headline.turns, 'thread turn')} · ${plural(headline.threads, 'thread')} · ${plural(headline.projects, 'project')}`}
        </div>
      </div>

      {/* 2. Four tiles. */}
      <div data-testid="overview-tiles" style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2, 1fr)' : 'repeat(4, 1fr)', gap: 12, marginTop: 12 }}>
        <Kpi label="AGENT WORK" value={fmtWork(tiles.work.value)} caption={workCaption}
          title="The sum of the lengths of the turns of your threads. One turn counts 6 hours at most." />
        <Kpi label="COST" value={fmtMoney(tiles.cost.value)}
          caption={tiles.cost.estimatedUsd > 0 ? `includes ${fmtMoney(tiles.cost.estimatedUsd)} estimated` : undefined}
          title={costTitle(tiles.cost.estimatedUsd)} />
        <Kpi label="ASKED YOU" value={share === null ? '—' : fmtPercent(share)} caption={askedCaption}
          title={`${fmtCount(tiles.asked.asked)} of ${plural(tiles.asked.turns, 'turn')} ended with a question for you.`} />
        <Kpi label="MOST AGENTS AT ONE TIME" value={fmtCount(tiles.peak.value)} caption={tiles.peak.at ? fmtDateTime(tiles.peak.at) : undefined}
          title="The largest number of turns that were open at the same instant." />
      </div>
      {data.compare && <ChangeNote days={days} testId="overview-change-note" />}

      {/* 3. The insights the daemon selected. No insight: no grid. */}
      {insights.length > 0 && (
        <div data-testid="overview-insights" style={{ display: 'grid', gridTemplateColumns: isMobile ? one : '1fr 1fr', gap: 12, marginTop: 12 }}>
          {insights.map((insight) => <InsightCard key={insight.id} insight={insight} goTo={goTo} />)}
        </div>
      )}

      {/* 4. When the work happens, beside the records. */}
      <div data-testid="overview-heat-row" style={{ display: 'grid', gridTemplateColumns: isMobile ? one : '2fr 1fr', gap: 12, marginTop: 12 }}>
        <Block title="WHEN THE WORK HAPPENS" note="turns by hour and weekday · last 90 days">
          <Heatmap rows={data.heatmap} compact={isMobile} />
          {heat.peak && (
            <div data-testid="overview-heat-line" style={{ ...muted, fontSize: fontVar(11.5), marginTop: 10 }}>
              {`Busiest hour: ${WEEKDAYS[heat.peak.weekday]}, ${hourWords(heat.peak.hour)}. ${fmtPercent(heat.outsideShare)} of turns start outside 8 AM to 6 PM.`}
            </div>
          )}
        </Block>
        <Records records={records} />
      </div>

      {/* 5. This period against the last (only with a compare period), and the streak calendar. */}
      <div data-testid="overview-compare-row" style={{ display: 'grid', gridTemplateColumns: isMobile || !data.compare ? one : '1fr 1fr', gap: 12, marginTop: 12 }}>
        {data.compare && (
          <Block title="THIS PERIOD AGAINST THE LAST" note="the upper bar is this period">
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(72px, 28%) minmax(0, 1fr) auto', gap: '10px 10px', alignItems: 'center' }}>
              {data.versus.map((row) => <VersusRow key={row.key} row={row} />)}
            </div>
          </Block>
        )}
        {/* The calendar counts every surface, with the filters: a day with a count is an active day of the headline and of the streak. */}
        <Block title="STREAK CALENDAR · LAST 26 WEEKS" note="activity per day">
          <CalendarGrid
            cells={calendarCells} testId="overview-calendar"
            titleOf={(c) => `${dayWords(c.day)} · ${plural(c.value, 'turn')} (threads, Chat, voice, plugins)`}
            label={`Activity for each day of the last 26 weeks. ${activeCalendarDays === 1 ? '1 day was' : `${fmtCount(activeCalendarDays)} days were`} active.`}
          />
        </Block>
      </div>
    </>
  );
}
