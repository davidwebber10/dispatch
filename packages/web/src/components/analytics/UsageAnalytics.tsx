import { useEffect, useMemo, useState } from 'react';
import {
  Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart,
  ResponsiveContainer, XAxis, YAxis,
} from 'recharts';
import { api } from '../../api/client';
import { useAnalyticsFeed } from '../../stores/analytics';
import { useIsMobile } from '../../hooks/useIsMobile';
import { formatCost } from '../../lib/agentStats';
import { makeSeriesScale, OUTCOME_COLOR, OTHER, SERIES, resolveChartTheme } from './chartTheme';
import { useActiveTheme } from '../../themes/apply';
import {
  Block, Kpi, NoData, chartTooltip, fmtDay, fmtSeconds, fmtTokens, labelStyle,
  dayRange, localDayString, muted, normKey, panel, startOfLocalDay, type ChartTheme,
} from './parts';
import type {
  AnalyticsPoint, AnalyticsRecords, AnalyticsSummary, AnalyticsTopRow, AnalyticsTracking,
} from '../../api/types';
import { fontVar } from '../../lib/fontSize';
import { useSettings } from '../../stores/settings';

/* ------------------------------------------------------------------- data */

const CALENDAR_WEEKS = 26;
const CALENDAR_DAYS = CALENDAR_WEEKS * 7;

/** The heatmap ramp: one hue, monotonic lightness, near-surface to full accent. */
const HEAT = ['var(--color-elevated)', 'color-mix(in srgb, var(--color-accent) 20%, var(--color-elevated))', 'color-mix(in srgb, var(--color-accent) 45%, var(--color-elevated))', 'color-mix(in srgb, var(--color-accent) 72%, var(--color-elevated))', 'var(--color-accent)'];

/** Everything a filter changes. Re-fetched whenever a select moves. */
interface Loaded {
  summary: AnalyticsSummary;
  tokensByModel: AnalyticsPoint[];
  outputTotal: AnalyticsPoint[];
  turnsByOutcome: AnalyticsPoint[];
  duration: AnalyticsPoint[];
  calendar: AnalyticsPoint[];
  topModels: AnalyticsTopRow[];
  topProjects: AnalyticsTopRow[];
}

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
}

/** The two routes that take no range at all, so no filter can change them. */
interface Stats {
  records: AnalyticsRecords;
  tracking: AnalyticsTracking;
}

/**
 * Pivot the long series the daemon returns into the wide rows Recharts wants:
 * one row per day, one column per key. The key list comes back sorted, so the
 * caller can hand it straight to `makeSeriesScale` as a colour domain.
 *
 * Every day of the range gets a row, zero for every key on a quiet day: from the
 * range start (`from`, an ISO instant at local midnight), or from the first day
 * with data when the range is all time, through today.
 */
export function pivot(points: AnalyticsPoint[], keyOf: (p: AnalyticsPoint) => string, from?: string, today: string = localDayString(new Date())): { rows: Record<string, string | number>[]; keys: string[] } {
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
  const first = from ? localDayString(new Date(from)) : dataDays[0];
  if (!first || !sortedKeys.length) return { rows: [], keys: sortedKeys };
  const last = dataDays.length && dataDays[dataDays.length - 1] > today ? dataDays[dataDays.length - 1] : today;
  const rows = dayRange(first, last).map((day) => {
    const row: Record<string, string | number> = { day };
    for (const k of sortedKeys) row[k] = 0;
    return Object.assign(row, byDay.get(day));
  });
  return { rows, keys: sortedKeys };
}

/**
 * The first cell of the heatmap: the Sunday on or before the start of the
 * window, so every column is a whole week. The fetch starts here too — a cell
 * the grid draws must be a day the query covered, or a busy day outside the
 * window would read as a quiet one.
 */
function calendarStart(): Date {
  const d = startOfLocalDay(CALENDAR_DAYS - 1);
  d.setDate(d.getDate() - d.getDay());
  return d;
}

/* -------------------------------------------------------------- the view */

/**
 * The Usage view of the Analytics screen. Behavior is unchanged from the single-pane screen: the
 * shell (AnalyticsView) now owns the title, the view switch, the filters, and the provider list.
 */
export function UsageAnalytics({ from, projectId, provider, filtered }: {
  from?: string; projectId: string; provider: string; filtered: boolean;
}) {
  const isMobile = useIsMobile();
  // Recharts cannot read `var(--color-*)`, so the theme resolves to literals once.
  // Recharts takes real colors, read from the theme tokens; read again when the theme changes.
  const themeId = useActiveTheme((s) => s.theme.id);
  const theme = useMemo(() => resolveChartTheme(), [themeId]);
  // Chart text is SVG that Recharts sizes and measures itself, so it gets a number: the pixel size times the text scale.
  const textScale = useSettings((s) => s.textScale);

  const [data, setData] = useState<Loaded | null>(null);
  const [domain, setDomain] = useState<Domain | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload] = useState(0);
  // The daemon bumps this through the single events socket every time a turn
  // closes, so an open page follows the work. No timer, no polling.
  const rev = useAnalyticsFeed((s) => s.rev);

  // The colour domains. Fetched once per mount, and deliberately NOT on `rev`:
  // these are whole-table queries, and re-pulling them on every closed turn would
  // cost far more than it buys. A model first seen mid-session therefore wears
  // OTHER until the page is opened again — a stable grey, which is the property
  // that matters. Nothing here may ever shrink with a filter.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [modelPoints, projectPoints] = await Promise.all([
          api.analyticsSeries({ metric: 'tokens', groupBy: 'model' }),
          api.analyticsSeries({ metric: 'tokens', groupBy: 'project' }),
        ]);
        if (cancelled) return;
        setDomain({
          modelKeys: [...new Set(modelPoints.map((p) => normKey(p.key)))],
          projectKeys: [...new Set(projectPoints.map((p) => p.key))],
        });
      } catch (e: unknown) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [reload]);

  // The range-less routes. They follow the live revision — an all-time record can
  // fall at any moment — but no select can change them, so they sit outside the
  // filtered batch instead of re-requesting on every select change.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [records, tracking] = await Promise.all([api.analyticsRecords(), api.analyticsTracking()]);
        if (!cancelled) setStats({ records, tracking });
      } catch (e: unknown) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [reload, rev]);

  useEffect(() => {
    let cancelled = false;
    // Every filter is a server-side filter: the daemon binds `provider` as a SQL
    // parameter on summary, series and top alike, so no block derives a filtered
    // number for itself.
    const scope = { ...(from ? { from } : {}), ...(projectId ? { projectId } : {}) };
    const range = { ...scope, ...(provider ? { provider } : {}) };
    const calendarRange = { from: calendarStart().toISOString(), ...(projectId ? { projectId } : {}), ...(provider ? { provider } : {}) };
    (async () => {
      try {
        const [
          summary, tokensByModel, outputTotal, turnsByOutcome,
          duration, calendar, topModels, topProjects,
        ] = await Promise.all([
          api.analyticsSummary(range),
          api.analyticsSeries({ ...range, metric: 'tokens', groupBy: 'model' }),
          api.analyticsSeries({ ...range, metric: 'outputTokens', groupBy: 'none' }),
          api.analyticsSeries({ ...range, metric: 'turns', groupBy: 'outcome' }),
          api.analyticsSeries({ ...range, metric: 'duration', groupBy: 'none' }),
          api.analyticsSeries({ ...calendarRange, metric: 'tokens', groupBy: 'none' }),
          api.analyticsTop({ ...range, dimension: 'model' }),
          api.analyticsTop({ ...range, dimension: 'project' }),
        ]);
        if (cancelled) return;
        setData({
          summary, tokensByModel, outputTotal, turnsByOutcome,
          duration, calendar, topModels, topProjects,
        });
        setError(null);
      } catch (e: unknown) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [from, projectId, provider, reload, rev]);

  /*
   * ONE scale per dimension, built from the UNFILTERED domain — every key the
   * table has ever held — and then reused by every block and every filtered view.
   *
   * The domain comes from `base`, which no select can touch. Sourcing it from the
   * filtered data instead would let a filter shrink the domain, rebuild the scale
   * over the survivors, and repaint them: pick one provider and the models that
   * remain would change colour. A ranked table is worse still, because it is
   * truncated as well as filtered.
   *
   * The price is that a wide domain pushes more keys past SERIES.length into
   * OTHER. That is the right trade: a stable grey beats a series that changes
   * colour when you touch a filter.
   */
  const modelScale = useMemo(() => makeSeriesScale(domain?.modelKeys ?? []), [domain?.modelKeys]);
  const projectScale = useMemo(() => makeSeriesScale(domain?.projectKeys ?? []), [domain?.projectKeys]);

  const tokensChart = useMemo(
    () => (data ? pivot(data.tokensByModel, (p) => normKey(p.key), from) : { rows: [], keys: [] }),
    [data, from],
  );

  const outputChart = useMemo(
    () => (data ? pivot(data.outputTotal, () => 'output', from) : { rows: [], keys: [] }),
    [data, from],
  );

  const outcomeChart = useMemo(
    () => (data ? pivot(data.turnsByOutcome, (p) => normKey(p.key), from) : { rows: [], keys: [] }),
    [data, from],
  );

  const durationChart = useMemo(
    () => (data ? pivot(data.duration, () => 'seconds', from) : { rows: [], keys: [] }),
    [data, from],
  );

  const calendarCells = useMemo(() => {
    const byDay = new Map<string, number>();
    for (const p of data?.calendar ?? []) byDay.set(p.day, (byDay.get(p.day) ?? 0) + p.value);
    const max = Math.max(0, ...byDay.values());
    const cells: { day: string; value: number; color: string }[] = [];
    const cursor = calendarStart();
    const today = localDayString(new Date());
    for (let i = 0; ; i += 1) {
      const day = localDayString(cursor);
      if (day > today) break;
      const value = byDay.get(day) ?? 0;
      const t = max > 0 ? value / max : 0;
      const idx = t <= 0.05 ? 0 : t <= 0.25 ? 1 : t <= 0.5 ? 2 : t <= 0.75 ? 3 : 4;
      cells.push({ day, value, color: value > 0 ? HEAT[idx] : theme.surface });
      cursor.setDate(cursor.getDate() + 1);
      if (i > 400) break;
    }
    return cells;
  }, [data?.calendar, theme.surface]);

  if (error && (!data || !domain || !stats)) {
    return <div style={{ padding: '12px 0', color: 'var(--color-status-red)' }}>Analytics unavailable: {error}</div>;
  }
  if (!data || !domain || !stats) {
    return <div style={{ ...muted, padding: '12px 0' }}>Loading analytics…</div>;
  }

  const { summary } = data;
  const { records, tracking } = stats;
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
  const isEmpty = summary.turns === 0;

  const unreported = Number(summary.unreportedTurns ?? 0);
  /*
   * Every turn in this range closed without a usage frame. The token totals are
   * then not a measurement of zero — they are the absence of one, and a "0" would
   * claim work that used nothing. Show '—' and let the sentence below explain.
   * This is the shape a PTY-ish provider takes once the filter reaches the daemon.
   */
  const nothingReported = summary.turns > 0 && unreported >= summary.turns;
  // The blended dollars. A daemon from before this figure sends only the reported dollars.
  const costUsd = summary.costUsd ?? summary.reportedCostUsd ?? null;
  const costEstimated = summary.costEstimatedUsd ?? 0;
  const noUsageTitle = 'No usage was ever reported for these turns, so there is nothing to count. This is not a measured zero.';

  const chartH = isMobile ? 200 : 240;
  const axisTick = { fill: theme.muted, fontSize: 11 * textScale };
  const tokenTooltip = chartTooltip(theme, (v, name) => [fmtTokens(Number(v)), String(name)]);
  const legend = (
    <Legend
      formatter={(v: string) => <span style={{ color: theme.muted, fontSize: fontVar(11) }}>{v}</span>}
      wrapperStyle={{ paddingTop: 4 }}
    />
  );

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
          {/* 2. Headline totals. Tokens are the headline metric. COST is the dollars the
              harnesses reported, plus a marked list-price estimate for usage with no reported
              dollars. EQUIV API VALUE stays NOTIONAL: every token at list price. */}
          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2, 1fr)' : 'repeat(6, 1fr)', gap: 12 }}>
            <Kpi label="TOTAL TOKENS" value={nothingReported ? '—' : fmtTokens(summary.totalTokens)} title={nothingReported ? noUsageTitle : undefined} />
            <Kpi label="OUTPUT TOKENS" value={nothingReported ? '—' : fmtTokens(summary.outputTokens)} title={nothingReported ? noUsageTitle : undefined} />
            <Kpi
              label="COST"
              value={costUsd == null || (nothingReported && costUsd === 0) ? '—' : formatCost(costUsd)}
              title={costEstimated > 0
                ? `Dollars that the harnesses reported, plus an estimate at API list prices for usage with no reported dollars. Includes ${formatCost(costEstimated)} estimated (${formatCost(summary.reportedCostUsd ?? 0)} reported). Not an account invoice.`
                : 'Dollars that the harnesses reported for this usage. Not an account invoice.'}
              badge={costEstimated > 0 ? 'est.' : undefined}
              badgeTitle={`Includes ${formatCost(costEstimated)} estimated at API list prices, for usage that has no reported dollars.`}
            />
            <Kpi
              label="EQUIV API VALUE"
              value={nothingReported ? '—' : formatCost(Number(summary.apiValueUsd ?? 0))}
              title={nothingReported ? noUsageTitle : 'What these tokens would cost at API list rates — a notional figure, not a bill. Models with no list price are excluded.'}
              badge={!nothingReported && summary.valueIsPartial ? 'partial' : undefined}
              badgeTitle="Some usage is missing, partial, or has no known list price. This estimate covers only the usage we can value."
            />
            <Kpi label="TURNS" value={summary.turns.toLocaleString()} />
            <Kpi label="THREADS" value={summary.threads.toLocaleString()} />
          </div>

          {(summary.coverage?.partial ?? 0) > 0 && <div style={{ ...muted, marginTop: 10 }}>{summary.coverage!.partial} turns have partial usage coverage</div>}
          {(summary.coverage?.unsupported ?? 0) > 0 && <div style={{ ...muted, marginTop: 10 }}>{summary.coverage!.unsupported} turns used a transport that does not report usage</div>}

          {/* Turns whose usage was never reported. NOT a measured zero. */}
          {unreported > 0 && (
            <div style={{ ...muted, marginTop: 10, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ color: 'var(--color-text-secondary)' }}>{unreported} {unreported === 1 ? 'turn' : 'turns'} reported no usage</span>
              <span>
                — no usage frame ever arrived for them, so their tokens are missing from the totals
                above. They are not turns that used nothing.
              </span>
            </div>
          )}

          {/* 3. Tokens over time */}
          <div style={{ marginTop: 16 }}>
            {/* One series carries its identity in the title, which is the only
                reason the legend may be dropped — so the title names the model. */}
            <Block title={tokensChart.keys.length === 1 ? `TOKENS OVER TIME · ${tokensChart.keys[0].toUpperCase()}` : 'TOKENS OVER TIME · BY MODEL'}>
              {tokensChart.rows.length === 0 ? <NoData height={chartH} /> : (
                <ResponsiveContainer width="100%" height={chartH} minHeight={chartH}>
                  <BarChart data={tokensChart.rows} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={theme.grid} vertical={false} />
                    <XAxis dataKey="day" tickFormatter={fmtDay} tick={axisTick} tickLine={false} axisLine={{ stroke: theme.grid }} />
                    <YAxis tickFormatter={fmtTokens} tick={axisTick} tickLine={false} axisLine={false} width={Math.round(48 * textScale)} />
                    {tokenTooltip}
                    {tokensChart.keys.length > 1 && legend}
                    {tokensChart.keys.map((k) => (
                      <Bar
                        key={k} dataKey={k} stackId="tokens" fill={modelScale(k)}
                        stroke={theme.surface} strokeWidth={2} radius={[4, 4, 0, 0]}
                        isAnimationActive={false}
                      />
                    ))}
                  </BarChart>
                </ResponsiveContainer>
              )}
            </Block>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12, marginTop: 12 }}>
            {/* 4. Output tokens over time — its own chart, never a second axis on the one above.
                The single-series charts share one accent hue; their titles name the measure. */}
            <Block title="OUTPUT TOKENS OVER TIME">
              {outputChart.rows.length === 0 ? <NoData height={chartH} /> : (
                <ResponsiveContainer width="100%" height={chartH} minHeight={chartH}>
                  <LineChart data={outputChart.rows} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={theme.grid} vertical={false} />
                    <XAxis dataKey="day" tickFormatter={fmtDay} tick={axisTick} tickLine={false} axisLine={{ stroke: theme.grid }} />
                    <YAxis tickFormatter={fmtTokens} tick={axisTick} tickLine={false} axisLine={false} width={Math.round(48 * textScale)} />
                    {tokenTooltip}
                    {/* One series, so the title names it and no legend is needed. */}
                    <Line type="monotone" dataKey="output" name="output tokens" stroke={SERIES[0]} strokeWidth={2} dot={false} isAnimationActive={false} />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </Block>

            {/* 5. Turns per day by outcome — the one chart that wears status colours. */}
            <Block title="TURNS PER DAY · BY OUTCOME">
              {outcomeChart.rows.length === 0 ? <NoData height={chartH} /> : (
                <ResponsiveContainer width="100%" height={chartH} minHeight={chartH}>
                  <BarChart data={outcomeChart.rows} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={theme.grid} vertical={false} />
                    <XAxis dataKey="day" tickFormatter={fmtDay} tick={axisTick} tickLine={false} axisLine={{ stroke: theme.grid }} />
                    <YAxis allowDecimals={false} tick={axisTick} tickLine={false} axisLine={false} width={Math.round(36 * textScale)} />
                    {chartTooltip(theme)}
                    {outcomeChart.keys.length > 1 && legend}
                    {outcomeChart.keys.map((k) => (
                      <Bar
                        key={k} dataKey={k} stackId="turns" fill={OUTCOME_COLOR[k] ?? OTHER}
                        stroke={theme.surface} strokeWidth={2} radius={[4, 4, 0, 0]}
                        isAnimationActive={false}
                      />
                    ))}
                  </BarChart>
                </ResponsiveContainer>
              )}
            </Block>
          </div>

          {/*
            * 6. Turn duration. Seconds share no scale with tokens or with turn
            * counts, so this is a chart of its own and never a second axis on one
            * of the charts above. The value is the MEDIAN of the day: a turn left
            * open for days does not move it. The query layer also drops zero-length
            * rows (a restart-interrupted turn).
            */}
          <div style={{ marginTop: 12 }}>
            <Block title="MEDIAN TURN DURATION · SECONDS" note="median per day, interrupted turns excluded">
              {durationChart.rows.length === 0 ? <NoData height={chartH} message="No durations recorded in this range." /> : (
                <ResponsiveContainer width="100%" height={chartH} minHeight={chartH}>
                  <BarChart data={durationChart.rows} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={theme.grid} vertical={false} />
                    <XAxis dataKey="day" tickFormatter={fmtDay} tick={axisTick} tickLine={false} axisLine={{ stroke: theme.grid }} />
                    <YAxis tickFormatter={(v: number) => fmtSeconds(v)} tick={axisTick} tickLine={false} axisLine={false} width={Math.round(48 * textScale)} />
                    {chartTooltip(theme, (v) => [fmtSeconds(Number(v)), 'median turn'])}
                    {/* One series, so the title names it and no legend is needed. */}
                    <Bar dataKey="seconds" name="median turn duration" fill={SERIES[0]} radius={[4, 4, 0, 0]} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </Block>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12, marginTop: 12 }}>
            {/* 7. Ranked bars — length, not angle. Never a pie. */}
            <Block title="MODEL MIX · TOKENS">
              <RankedBars
                rows={data.topModels.map((r) => ({ ...r, key: normKey(r.key), label: normKey(r.label) }))}
                color={modelScale} theme={theme} height={chartH}
              />
            </Block>
            <Block title="TOP PROJECTS · TOKENS">
              <RankedBars rows={data.topProjects} color={projectScale} theme={theme} height={chartH} />
            </Block>
          </div>

          {/* 8. Activity calendar */}
          <div style={{ marginTop: 12 }}>
            <Block title={`ACTIVITY · LAST ${CALENDAR_WEEKS} WEEKS`} note="tokens per day">
              <div style={{ overflowX: 'auto', paddingBottom: 4 }}>
                <div style={{
                  display: 'grid', gridTemplateRows: 'repeat(7, 11px)', gridAutoFlow: 'column',
                  gridAutoColumns: '11px', gap: 3, width: 'max-content',
                }}>
                  {calendarCells.map((c) => (
                    <div
                      key={c.day}
                      data-day={c.day}
                      title={c.value > 0 ? `${c.day} · ${fmtTokens(c.value)} tokens` : ''}
                      style={{
                        width: 11, height: 11, borderRadius: 'var(--radius-xs)', background: c.color,
                        border: c.value > 0 ? 'none' : `1px solid ${theme.grid}`, boxSizing: 'border-box',
                      }}
                    />
                  ))}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, ...muted }}>
                <span style={{ font: `400 ${fontVar(10)} var(--font-mono)` }}>less</span>
                {HEAT.map((c) => <span key={c} style={{ width: 11, height: 11, borderRadius: 'var(--radius-xs)', background: c }} />)}
                <span style={{ font: `400 ${fontVar(10)} var(--font-mono)` }}>more</span>
              </div>
            </Block>
          </div>

          {/* 10. Recording floor — when measurement began. Live recording only;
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

      {/*
        * 9. Personal records — facts, not trends. Rendered OUTSIDE the empty
        * branch: /api/analytics/records takes no range, so a quiet 30 days would
        * otherwise hide a reader's all-time facts behind an empty state that is
        * only true of the filtered window. It is hidden only when there is
        * genuinely nothing recorded at all, where a list of zeroes would be the
        * same lie the empty state exists to avoid.
        */}
      {records.totalTurns > 0 && (
        <div style={{ marginTop: 12 }}>
          <Block title="PERSONAL RECORDS · ALL TIME" note="every project, every provider — the filters above do not apply">
            <div style={{
              display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'repeat(3, 1fr)',
              gap: '8px 24px',
            }}>
              <Record label="Tokens" value={`${fmtTokens(records.totalTokens)} tokens`} />
              <Record label="Turns" value={`${records.totalTurns.toLocaleString()} turns`} />
              <Record label="Active days" value={`${records.activeDays.toLocaleString()} days`} />
              <Record label="Busiest day" value={records.busiestDay ? `${records.busiestDay} · ${fmtTokens(records.busiestDayTokens)} tokens` : '—'} />
              <Record label="Most-used model" value={records.topModel ? normKey(records.topModel) : '—'} />
              <Record label="Longest turn" value={records.longestTurnSeconds > 0 ? fmtSeconds(records.longestTurnSeconds) : '—'} />
            </div>
          </Block>
        </div>
      )}
    </>
  );
}

function Record({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, borderBottom: '1px solid var(--color-border)', padding: '6px 0' }}>
      <span style={{ ...muted }}>{label}</span>
      <span style={{ font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-secondary)' }}>{value}</span>
    </div>
  );
}

/**
 * A ranked horizontal bar. Compared by length, never by angle — and each row
 * takes its colour from the shared scale, so a model keeps its hue here and in
 * the time series.
 */
function RankedBars({ rows, color, theme, height }: {
  rows: AnalyticsTopRow[];
  color: (key: string) => string;
  theme: ChartTheme;
  height: number;
}) {
  const textScale = useSettings((s) => s.textScale);
  if (rows.length === 0) return <NoData height={height} />;
  return (
    <ResponsiveContainer width="100%" height={Math.max(height, rows.length * 26)} minHeight={height}>
      <BarChart data={rows} layout="vertical" margin={{ top: 0, right: 12, left: 0, bottom: 0 }}>
        <CartesianGrid stroke={theme.grid} horizontal={false} />
        <XAxis type="number" tickFormatter={fmtTokens} tick={{ fill: theme.muted, fontSize: 11 * textScale }} tickLine={false} axisLine={false} />
        <YAxis type="category" dataKey="label" width={Math.round(116 * textScale)} tick={{ fill: theme.muted, fontSize: 11 * textScale }} tickLine={false} axisLine={false} />
        {chartTooltip(theme, (v) => [fmtTokens(Number(v)), 'tokens'])}
        <Bar dataKey="value" radius={[0, 4, 4, 0]} barSize={14} isAnimationActive={false}>
          {rows.map((r) => <Cell key={r.key} fill={color(r.key)} />)}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
