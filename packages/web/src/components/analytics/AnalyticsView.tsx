import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
import { useAnalyticsFetch } from './useAnalyticsFetch';
import { useProjects } from '../../stores/projects';
import { useIsMobile } from '../../hooks/useIsMobile';
import { X } from '@phosphor-icons/react';
import { coverageOf, fmtDayShort, harnessName, linkReset, localDayStart, muted, normKey, startOfLocalDay, type AnalyticsHandoff, type AnalyticsViewId, type CoverageSource, type GoTo } from './parts';
import { OverviewAnalytics } from './OverviewAnalytics';
import { UsageAnalytics } from './UsageAnalytics';
import { ThreadsAnalytics } from './ThreadsAnalytics';
import { ControlPlaneAnalytics } from './ControlPlaneAnalytics';
import type { AnalyticsPoint } from '../../api/types';
import { FilterBar } from '../common/FilterBar';
import { Select } from '../common/Select';
import { useDispatchName } from '../../stores/settings';
import { fontVar } from '../../lib/fontSize';

type RangeId = '7' | '30' | '90' | 'all';
const RANGES: { id: RangeId; label: string; days: number | null }[] = [
  { id: '7', label: 'Last 7 days', days: 7 },
  { id: '30', label: 'Last 30 days', days: 30 },
  { id: '90', label: 'Last 90 days', days: 90 },
  { id: 'all', label: 'All time', days: null },
];

/**
 * The views of one screen, in the order of the switch (spec 2026-11-28-analytics-redesign-design.md,
 * section 1; the Control Plane view: spec 2026-09-29-control-plane-analytics-design.md, section 3).
 */
export type AnalyticsTab = AnalyticsViewId;
const TABS: readonly AnalyticsTab[] = ['overview', 'usage', 'threads', 'control-plane'];
export const ANALYTICS_TAB_KEY = 'dispatch:analytics-view';

/** The view the reader chose last. A first visit, or an unknown stored value, opens Overview. */
export function loadAnalyticsTab(): AnalyticsTab {
  try {
    const stored = localStorage.getItem(ANALYTICS_TAB_KEY);
    return TABS.find((tab) => tab === stored) ?? 'overview';
  } catch {
    return 'overview';
  }
}

function saveAnalyticsTab(tab: AnalyticsTab): void {
  try { localStorage.setItem(ANALYTICS_TAB_KEY, tab); } catch { /* ignore */ }
}

/**
 * The Analytics screen: the title, the view switch, and the filter row, which all the views share.
 * A change of view never moves or resets a filter, because the filters live here, above the views.
 *
 * The views link to each other through `goTo`, which lives here for the same reason: it changes
 * the view (and stores it), sets a shared filter when the link gives one, and hands the rest of
 * the link (an order, a thread to open, a block to bring into view) to the view that it opens.
 */
export function AnalyticsView() {
  const isMobile = useIsMobile();
  const sessions = useProjects((s) => s.sessions);
  const [tab, setTab] = useState<AnalyticsTab>(loadAnalyticsTab);
  const [rangeId, setRangeId] = useState<RangeId>('30');
  const [projectId, setProjectId] = useState('');
  const [provider, setProvider] = useState('');
  const [providerOptions, setProviderOptions] = useState<AnalyticsPoint[]>([]);

  // The clock of the days is the daemon's (4.17.0, the date bug of 4.16.1): its zone comes with
  // GET /api/analytics/tracking. The views wait for it, so the first request asks for the days of
  // the daemon. No zone (a daemon before 4.17.0, a failed request, a zone this browser does not
  // know): the browser's clock, as before.
  const [clock, setClock] = useState<{ zone?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const done = (zone?: string) => { if (live) setClock({ zone: zone && knownZone(zone) ? zone : undefined }); };
    try { api.analyticsTracking().then((t) => done(t?.timeZone), () => done()); } catch { done(); }
    return () => { live = false; };
  }, []);
  const zone = clock?.zone;

  const days = RANGES.find((r) => r.id === rangeId)?.days ?? null;
  const from = days == null ? undefined : startOfLocalDay(days - 1, zone).toISOString();

  // The provider list is fetched WITHOUT the provider filter, so the select always offers every
  // provider in the range — a filtered list would strand the reader on one. It follows the live
  // revision (by the fetch rule of the views) and re-runs after a pick, so the list stays current.
  useAnalyticsFetch(
    `${from ?? ''}|${projectId}|${provider}`,
    () => api.analyticsSeries({ ...(from ? { from } : {}), ...(projectId ? { projectId } : {}), metric: 'tokens', groupBy: 'provider' }),
    setProviderOptions,
    () => { /* keep the last list; each view reports its own errors */ },
  );

  const providerDomain = useMemo(
    () => [...new Set(providerOptions.map((p) => normKey(p.key)))].sort(),
    [providerOptions],
  );

  /*
   * ONE local day of the Threads view ('YYYY-MM-DD'): a day of the Usage chart opens the threads
   * of that day. It narrows the Threads view only. The Range select stays as it is, and the day
   * is a chip in the filter row. The day goes when the owner clears it, changes the Range select,
   * or leaves the Threads view (through the view switch, or through a link with no day), so no
   * other view receives it.
   */
  const [day, setDay] = useState<string | null>(null);
  const threadsDay = tab === 'threads' ? day : null;
  // The two local midnights of the day, by the convention of `from` above (startOfLocalDay).
  const dayRange = useMemo(
    () => (threadsDay === null ? null : { from: localDayStart(threadsDay, 0, zone).toISOString(), to: localDayStart(threadsDay, 1, zone).toISOString() }),
    [threadsDay, zone],
  );

  // The link that opened the view on screen. A choice in the view switch is not a link: the view then opens as it does by default.
  const [handoff, setHandoff] = useState<AnalyticsHandoff | null>(null);
  const links = useRef(0);
  const choose = (next: AnalyticsTab) => {
    saveAnalyticsTab(next);
    setTab(next);
    setHandoff(null);
    if (next !== 'threads') setDay(null);
  };
  const goTo = useCallback<GoTo>((target) => {
    saveAnalyticsTab(target.view);
    setTab(target.view);
    // A filter of a link is a filter of the row: the reader sees it there, and can change it or remove it.
    if (target.projectId !== undefined) setProjectId(target.projectId);
    if (target.provider !== undefined) setProvider(target.provider);
    // The day of a link to Threads. Each other link ends the day.
    setDay(target.view === 'threads' ? target.day ?? null : null);
    links.current += 1;
    setHandoff({ ...target, id: links.current });
  }, []);
  const filtered = Boolean(projectId) || Boolean(provider) || rangeId !== '30';
  // The coverage of the Overview payload on screen: the Overview view gives it (its payload holds it).
  const [coverage, setCoverage] = useState<CoverageSource | null>(null);

  return (
    <div data-analytics-page style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', padding: isMobile ? 14 : 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: fontVar(20), fontWeight: 600 }}>Analytics</span>
        {!isMobile && <ViewSwitch value={tab} onChange={choose} />}
        <span style={{ ...muted, font: `400 ${fontVar(11)} var(--font-mono)` }}>days are local time</span>
        {/* The coverage figure is in the header on a desktop (design, section 1). The Usage view has the strip, on each size. */}
        {!isMobile && tab === 'overview' && coverage && (
          <CoverageChip coverage={coverage} onOpen={() => goTo({ view: 'usage', anchor: 'coverage' })} />
        )}
      </div>
      {isMobile && (
        <div style={{ marginTop: 12 }}>
          <ViewSwitch value={tab} onChange={choose} fullWidth />
        </div>
      )}

      {/* The filter row: the same controls, in the same place, with the same values in each view.
          The range is a field (it always has a value); Project and Provider are the shared FilterBar. */}
      <FilterBar style={{ margin: '14px 0 16px' }}
        // The row wraps: on a phone the chip of the day goes under the two controls, and the page does not get wider.
        rowStyle={{ flexWrap: 'wrap' }}
        // A new range is a new question: it ends the day.
        leading={<Select ariaLabel="Range" value={rangeId} onChange={(v) => { setRangeId(v as RangeId); setDay(null); }} style={{ width: 160 }}
          options={RANGES.map((r) => ({ value: r.id, label: r.label }))} />}
        trailing={threadsDay !== null && <DayChip day={threadsDay} onClear={() => setDay(null)} />}
        facets={[
          { id: 'project', title: 'Project', allLabel: 'All projects', value: projectId || null, onChange: (v) => setProjectId(v ?? ''),
            options: sessions.map((s) => ({ value: s.id, label: s.name })) },
          { id: 'provider', title: 'Provider', allLabel: 'All providers', value: provider || null, onChange: (v) => setProvider(v ?? ''),
            options: providerDomain.map((p) => ({ value: p, label: harnessName(p) })) },
        ]} />

      {clock === null
        ? <div style={{ ...muted, padding: '12px 0' }}>Loading analytics…</div>
        : tab === 'overview'
        ? <OverviewAnalytics from={from} days={days} projectId={projectId} provider={provider} filtered={filtered} goTo={goTo} onCoverage={setCoverage} zone={zone} />
        : tab === 'usage'
          ? <UsageAnalytics from={from} days={days} projectId={projectId} provider={provider} filtered={filtered} goTo={goTo} handoff={handoff} zone={zone} />
          : tab === 'threads'
            ? (
              <ThreadsAnalytics
                from={dayRange ? dayRange.from : from} to={dayRange?.to} days={dayRange ? 1 : days}
                projectId={projectId} provider={provider} filtered={filtered || dayRange !== null} handoff={handoff}
              />
            )
            : <ControlPlaneAnalytics from={from} projectId={projectId} provider={provider} />}
    </div>
  );
}

/**
 * The day that narrows the Threads view, as a chip of the filter row: "Day: Nov 12", with a
 * control that clears it. It has the look of the pills of the applied filters (FilterBar).
 */
function DayChip({ day, onClear }: { day: string; onClear: () => void }) {
  return (
    <span
      data-testid="day-chip"
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 6, height: 28, padding: '0 4px 0 10px', flexShrink: 0, whiteSpace: 'nowrap',
        borderRadius: 'var(--radius-pill)', fontSize: fontVar(13), color: 'var(--color-text-primary)',
        background: 'color-mix(in srgb, var(--color-accent) 12%, var(--color-elevated))', border: '1px solid color-mix(in srgb, var(--color-accent) 35%, transparent)',
      }}
    >
      <span style={{ color: 'var(--color-text-secondary)' }}>Day:</span>
      {` ${fmtDayShort(day)}`}
      <button
        type="button" aria-label="Clear the day" title="Clear the day" onClick={onClear}
        style={{ display: 'inline-flex', width: 20, height: 20, flexShrink: 0, alignItems: 'center', justifyContent: 'center', background: 'none', border: 'none', color: 'var(--color-text-secondary)', cursor: 'pointer', padding: 0 }}
      >
        <X size={12} weight="bold" aria-hidden />
      </button>
    </span>
  );
}

/**
 * The share of the thread turns of the range that have measured usage, as a small control in the
 * header: it opens the coverage strip of the Usage view. It reads the coverage of the Overview
 * payload, which the daemon counts by the rule of the summary that the strip reads
 * (parts.tsx coverageOf), so the two show one number. It makes no request. No turn: no chip.
 */
function CoverageChip({ coverage, onOpen }: { coverage: CoverageSource; onOpen: () => void }) {
  if (coverage.turns === 0) return null;
  const [measured, partial] = coverageOf(coverage).percents;
  return (
    <button
      type="button" data-testid="coverage-chip" onClick={onOpen}
      aria-label={`${measured}% measured. See the coverage in Usage.`}
      title="The share of turns with measured usage. See the coverage in Usage."
      style={{
        ...linkReset, display: 'inline-flex', alignItems: 'center', gap: 8, padding: '3px 10px', whiteSpace: 'nowrap',
        font: `400 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-secondary)',
        border: '1px solid var(--color-border)', borderRadius: 'var(--radius-pill)', background: 'var(--color-pane)',
      }}
    >
      <span aria-hidden style={{ display: 'inline-flex', width: 54, height: 6, borderRadius: 'var(--radius-xs)', overflow: 'hidden', background: 'var(--color-elevated)' }}>
        <span style={{ width: `${measured}%`, background: 'var(--color-status-green)' }} />
        <span style={{ width: `${partial}%`, background: 'var(--color-status-yellow)' }} />
      </span>
      {`${measured}% measured`}
    </button>
  );
}

/**
 * A segmented control, not document tabs: one screen with four views. On a phone it has the full
 * width, and it scrolls sideways when the names do not fit (the coordinator name can be long).
 */
function ViewSwitch({ value, onChange, fullWidth }: {
  value: AnalyticsTab; onChange: (tab: AnalyticsTab) => void; fullWidth?: boolean;
}) {
  // The last view is the coordinator's: it carries the name from Settings.
  const dispatchName = useDispatchName();
  const options: { id: AnalyticsTab; label: string }[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'usage', label: 'Usage' },
    { id: 'threads', label: 'Threads' },
    { id: 'control-plane', label: dispatchName },
  ];
  return (
    <div
      role="group"
      aria-label="Analytics view"
      style={{
        display: fullWidth ? 'flex' : 'inline-flex', gap: 2, padding: 2, overflowX: fullWidth ? 'auto' : undefined,
        background: 'var(--color-base)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)',
      }}
    >
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(o.id)}
            style={{
              flex: fullWidth ? '1 0 auto' : undefined, whiteSpace: 'nowrap', height: 26, padding: '0 12px', border: 'none', borderRadius: 'var(--radius-sm)',
              cursor: 'pointer', fontSize: fontVar(12), fontWeight: active ? 600 : 400,
              background: active ? 'var(--color-hover)' : 'transparent',
              color: active ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** True for an IANA zone that this browser knows. */
function knownZone(zone: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}
