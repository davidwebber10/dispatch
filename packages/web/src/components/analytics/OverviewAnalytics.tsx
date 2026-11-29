import { useEffect, useMemo, useState } from 'react';
import { Clock, Coins, HourglassMedium, Lightning, Question, Wrench, type Icon } from '@phosphor-icons/react';
import { api } from '../../api/client';
import { useAnalyticsFeed } from '../../stores/analytics';
import { useIsMobile } from '../../hooks/useIsMobile';
import { formatCost } from '../../lib/agentStats';
import { fontVar } from '../../lib/fontSize';
import {
  Block, CalendarGrid, HEAT, HEAT_EMPTY, Kpi, dayRange, fmtSeconds, heatStep, localDayString, muted, panel,
  type CalendarCell,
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

const count = (n: number): string => n.toLocaleString();
/** "1 turn", "2,534 turns". */
const plural = (n: number, word: string): string => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
const percent = (share: number): string => `${Math.round(share * 100)}%`;

/** Agent work for a tile or a row: "175 h", "4.5 h", "45 min". */
function workShort(seconds: number): string {
  const hours = seconds / 3600;
  if (hours >= 10) return `${count(Math.round(hours))} h`;
  if (hours >= 1) return `${Number(hours.toFixed(1))} h`;
  return `${Math.round(seconds / 60)} min`;
}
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
  const shown = value < 10 ? Number(value.toFixed(1)) : Math.round(value);
  return `${count(shown)} ${unit}${shown === 1 ? '' : 's'}`;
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
const shortDate = (iso: string): string => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const dateAndTime = (iso: string): string => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/* ----------------------------------------------------------- change marks */

/**
 * The colour of a change. More agent work, threads, tool calls or turns is good news: the accent.
 * More questions for the owner is not: the warning colour. A decrease of work is a plain fact,
 * not a failure, so it never takes the error colour.
 */
function markColor(up: boolean, moreIsGood: boolean): string {
  if (up) return moreIsGood ? 'var(--color-accent)' : 'var(--color-status-yellow)';
  return moreIsGood ? 'var(--color-text-tertiary)' : 'var(--color-accent)';
}
/** A text mark with a direction. It is text, so it also reads without the colour. */
function Mark({ up, moreIsGood }: { up: boolean; moreIsGood: boolean }) {
  return <span style={{ color: markColor(up, moreIsGood) }}>{up ? '▲' : '▼'}</span>;
}

/** The change of a value against the period before: null when the two cannot be compared. */
function change(value: number, previous: number): { up: boolean; percent: number } | 'new' | 'same' {
  if (previous === 0) return value > 0 ? 'new' : 'same';
  const percent = Math.round((Math.abs(value - previous) / previous) * 100);
  return percent === 0 ? 'same' : { up: value > previous, percent };
}

/* --------------------------------------------------------------- insights */

const INSIGHT_ICON: Record<OverviewInsight['id'], Icon> = {
  waits: HourglassMedium, asked: Question, longestRun: Lightning, costShare: Coins, busyHour: Clock, topTool: Wrench,
};

/** The sentence and the detail line of an insight. The numbers come from the daemon as they are. */
function insightText(i: OverviewInsight): [string, string] {
  switch (i.id) {
    case 'waits':
      return [
        `Agents waited for you ${plural(i.count, 'time')}. The median wait was ${spanWords(i.medianSeconds)}.`,
        `1 wait in 10 was longer than ${spanWords(i.p90Seconds)}.${i.topThread ? ` ${i.topThread.label} waited the most.` : ''}`,
      ];
    case 'asked':
      return [
        `Agents asked for help in ${percent(i.share)} of turns, ${i.share < i.previousShare ? 'down' : 'up'} from ${percent(i.previousShare)}.`,
        `${count(i.asked)} of ${plural(i.turns, 'turn')} ended with a question for you.`,
      ];
    case 'longestRun':
      return [
        `The longest run without you was ${fmtSeconds(i.seconds)}, with ${plural(i.toolCalls, 'tool call')}.`,
        `${i.label}, a ${i.provider} thread, on ${shortDate(i.startedAt)}.`,
      ];
    case 'costShare':
      return [
        `One thread used ${percent(i.share)} of the cost in this period.`,
        `${i.label}: ${formatCost(i.costUsd)} of ${formatCost(i.totalUsd)}.${i.nextShare === null ? '' : ` The next thread used ${percent(i.nextShare)}.`}`,
      ];
    case 'busyHour':
      return [
        `The busiest hour is ${hourWords(i.hour)}, with ${percent(i.share)} of turns.`,
        `${percent(i.outsideShare)} of turns start outside 8 AM to 6 PM.`,
      ];
    case 'topTool':
      return [
        `The most used tool is ${i.name}, with ${plural(i.calls, 'call')}.`,
        `${percent(i.share)} of the ${count(i.totalCalls)} tool calls that have a name.`,
      ];
  }
}

function InsightCard({ insight }: { insight: OverviewInsight }) {
  const Glyph = INSIGHT_ICON[insight.id];
  const [sentence, detail] = insightText(insight);
  return (
    <div data-testid={`insight-${insight.id}`} style={{ ...panel, display: 'flex', gap: 12, alignItems: 'flex-start' }}>
      <div style={{ flex: 'none', width: 30, height: 30, borderRadius: 'var(--radius-md)', background: 'var(--color-hover)', display: 'grid', placeItems: 'center', color: 'var(--color-accent)' }}>
        <Glyph size={16} aria-hidden />
      </div>
      <div style={{ minWidth: 0 }}>
        <div data-line style={{ fontSize: fontVar(13.5), color: 'var(--color-text-primary)' }}>{sentence}</div>
        <div data-line style={{ ...muted, fontSize: fontVar(11.5), marginTop: 3 }}>{detail}</div>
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
function Heatmap({ rows, compact }: { rows: number[][]; compact: boolean }) {
  const max = Math.max(0, ...rows.flat());
  let busiest: { weekday: number; hour: number } | null = null;
  rows.forEach((row, weekday) => row.forEach((value, hour) => {
    if (value > 0 && (!busiest || value > rows[busiest.weekday][busiest.hour])) busiest = { weekday, hour };
  }));
  const peak = busiest as { weekday: number; hour: number } | null;
  const label = `Turns by weekday and hour for the last 90 days. ${peak
    ? `The busiest hour is ${WEEKDAYS[peak.weekday]} ${pad(peak.hour)}:00, with ${plural(rows[peak.weekday][peak.hour], 'turn')}.`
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
  const delta = change(row.value, previous);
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
        <span data-part="value" style={{ color: 'var(--color-text-primary)' }}>{row.key === 'workSeconds' ? workShort(row.value) : count(row.value)}</span>
        {' '}
        <span data-part="change">
          {delta === 'new' ? 'new' : delta === 'same' ? 'no change' : <><Mark up={delta.up} moreIsGood={moreIsGood} />{` ${delta.percent}%`}</>}
        </span>
      </span>
    </div>
  );
}

/* ---------------------------------------------------------------- records */

function RecordRow({ label, value }: { label: string; value: string }) {
  return (
    <div data-record style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, borderBottom: '1px solid var(--color-border)', padding: '6px 0' }}>
      <span style={muted}>{label}</span>
      <span style={{ font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-secondary)', textAlign: 'right' }}>{value}</span>
    </div>
  );
}

function Records({ records }: { records: Payload['records'] }) {
  const none = '—';
  return (
    <Block title="RECORDS · ALL TIME" note="every project and provider">
      <RecordRow label="Busiest day" value={records.busiestDay ? `${dayWords(records.busiestDay.day)} · ${plural(records.busiestDay.turns, 'turn')}` : none} />
      <RecordRow label="Longest thread" value={records.longestThread ? `${records.longestThread.label} · ${plural(records.longestThread.turns, 'turn')} · ${plural(records.longestThread.days, 'day')}` : none} />
      <RecordRow label="Longest turn with work" value={records.longestTurnSeconds > 0 ? fmtSeconds(records.longestTurnSeconds) : none} />
      <RecordRow label="Most tools in one turn" value={count(records.mostToolsInTurn)} />
      <RecordRow label="Best streak" value={plural(records.bestStreak, 'day')} />
      <RecordRow label="Most agents at one time" value={count(records.peakConcurrency)} />
      <RecordRow label="Agent work, total" value={workShort(records.workSeconds)} />
      <RecordRow label="Tool calls, total" value={count(records.toolCalls)} />
    </Block>
  );
}

/* -------------------------------------------------------------- the view */

const accent: React.CSSProperties = { fontStyle: 'normal', color: 'var(--color-accent)' };

export function OverviewAnalytics({ from, projectId, provider, filtered }: {
  from?: string; projectId: string; provider: string; filtered: boolean;
}) {
  const isMobile = useIsMobile();
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [trackingStartedAt, setTrackingStartedAt] = useState<string | null>(null);
  // The daemon bumps this through the single events socket each time a turn closes, so an open
  // page follows the work. No timer, no polling.
  const rev = useAnalyticsFeed((s) => s.rev);

  // When recording began: only the empty state reads it, so it never holds the view back.
  useEffect(() => {
    let cancelled = false;
    api.analyticsTracking()
      .then((tracking) => { if (!cancelled) setTrackingStartedAt(tracking.trackingStartedAt); })
      .catch(() => { /* the empty state then gives no date */ });
    return () => { cancelled = true; };
  }, []);

  // One request for each refresh. The last payload stays on screen until the next one arrives.
  useEffect(() => {
    let cancelled = false;
    api.analyticsOverview({ ...(from ? { from } : {}), ...(projectId ? { projectId } : {}), ...(provider ? { provider } : {}) })
      .then((payload) => { if (!cancelled) { setData(payload); setError(null); } })
      .catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [from, projectId, provider, rev]);

  // The days of the calendar that have come: the daemon sends whole weeks, and the days after today hold nothing.
  const calendarCells = useMemo((): CalendarCell[] => {
    if (!data) return [];
    const { start, values } = data.calendar;
    return dayRange(start, localDayString(new Date())).slice(0, values.length).map((day, i) => ({ day, value: values[i] }));
  }, [data]);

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
    : headline.rangeDays === 1 ? 'in the last day' : `in the last ${count(headline.rangeDays)} days`;
  const activeOn = headline.rangeDays === null ? plural(headline.activeDays, 'day') : `${count(headline.activeDays)} of ${count(headline.rangeDays)}`;

  const work = tiles.work.previous === null ? null : change(tiles.work.value, tiles.work.previous);
  const workCaption = work === null || (work === 'same' && tiles.work.previous === 0) ? undefined
    : work === 'new' ? 'no work in the period before'
      : work === 'same' ? 'no change against the period before'
        : <><Mark up={work.up} moreIsGood />{` ${work.percent}% against the period before`}</>;

  const { share, previousShare } = tiles.asked;
  const askedCaption = share === null || previousShare === null ? undefined
    : percent(share) === percent(previousShare) ? 'the same as the period before'
      : <><Mark up={share > previousShare} moreIsGood={false} />{` from ${percent(previousShare)}`}</>;

  const busyHour = insights.find((i): i is Extract<OverviewInsight, { id: 'busyHour' }> => i.id === 'busyHour');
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
          {`Best streak: ${plural(headline.bestStreak, 'day')} · ${plural(headline.turns, 'turn')} · ${plural(headline.threads, 'thread')} · ${plural(headline.projects, 'project')}`}
        </div>
      </div>

      {/* 2. Four tiles. */}
      <div data-testid="overview-tiles" style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2, 1fr)' : 'repeat(4, 1fr)', gap: 12, marginTop: 12 }}>
        <Kpi label="AGENT WORK" value={workShort(tiles.work.value)} caption={workCaption}
          title="The sum of the lengths of the turns of your threads. One turn counts 6 hours at most." />
        <Kpi label="COST" value={formatCost(tiles.cost.value)}
          caption={tiles.cost.estimatedUsd > 0 ? `includes ${formatCost(tiles.cost.estimatedUsd)} estimated` : undefined}
          title="Dollars that the harnesses reported, plus an estimate at API list prices for usage with no reported dollars. Threads, Chat, voice and plugins. Not an account invoice." />
        <Kpi label="ASKED YOU" value={share === null ? '—' : percent(share)} caption={askedCaption}
          title={`${count(tiles.asked.asked)} of ${plural(tiles.asked.turns, 'turn')} ended with a question for you.`} />
        <Kpi label="MOST AGENTS AT ONE TIME" value={count(tiles.peak.value)} caption={tiles.peak.at ? dateAndTime(tiles.peak.at) : undefined}
          title="The largest number of turns that were open at the same instant." />
      </div>

      {/* 3. The insights the daemon selected. No insight: no grid. */}
      {insights.length > 0 && (
        <div data-testid="overview-insights" style={{ display: 'grid', gridTemplateColumns: isMobile ? one : '1fr 1fr', gap: 12, marginTop: 12 }}>
          {insights.map((insight) => <InsightCard key={insight.id} insight={insight} />)}
        </div>
      )}

      {/* 4. When the work happens, beside the records. */}
      <div data-testid="overview-heat-row" style={{ display: 'grid', gridTemplateColumns: isMobile ? one : '2fr 1fr', gap: 12, marginTop: 12 }}>
        <Block title="WHEN THE WORK HAPPENS" note="turns by hour and weekday · last 90 days">
          <Heatmap rows={data.heatmap} compact={isMobile} />
          {busyHour && (
            <div style={{ ...muted, fontSize: fontVar(11.5), marginTop: 10 }}>
              {`Busiest hour: ${hourWords(busyHour.hour)}. ${percent(busyHour.outsideShare)} of turns start outside 8 AM to 6 PM.`}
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
        <Block title="STREAK CALENDAR · LAST 26 WEEKS" note="turns per day">
          <CalendarGrid
            cells={calendarCells} testId="overview-calendar"
            titleOf={(c) => `${dayWords(c.day)} · ${plural(c.value, 'turn')}`}
            label={`Turns for each day of the last 26 weeks. ${plural(activeCalendarDays, 'day')} had a turn.`}
          />
        </Block>
      </div>
    </>
  );
}
