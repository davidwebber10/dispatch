import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from '@phosphor-icons/react';
import { api } from '../../api/client';
import type { AgentOverview, AgentOverviewAgent, AgentRunStatus, TerminalType } from '../../api/types';
import { useProjects } from '../../stores/projects';
import { useAgents } from '../../stores/agents';
import { useAgentUI } from '../../stores/agentUI';
import { providerColor } from '../common/typeIcons';
import { FilterBar, type FilterFacet } from '../common/FilterBar';
import { PHONE_HEADER_BTN_SIZE, PhoneHeaderPlus } from '../mobile/PhoneHeaderButtons';
import { defaultNewThreadProject } from '../mobile/AllThreadsView';
import { AUTOMATIONS_ICON } from '../common/viewIcons';
import { Spinner } from '../common/Spinner';
import { useIsMobile } from '../../hooks/useIsMobile';
import { HARNESSES } from '../../lib/harnesses';
import { timeAgo } from '../../lib/time';
import { fontVar } from '../../lib/fontSize';

/** One automation of the list: the overview's row with its project. */
export interface AutomationItem extends AgentOverviewAgent { projectId: string; projectName: string }

const money = (n: number) => '$' + (n > 0 && n < 1 ? n.toFixed(3) : n.toFixed(2));

/** The time to a moment ahead: "in 5m", "in 3h", "in 2d"; a moment past is "due". */
export function timeUntil(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const m = Math.round((t - now) / 60_000);
  if (m <= 0) return 'due';
  if (m < 60) return `in ${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `in ${h}h`;
  return `in ${Math.round(h / 24)}d`;
}

// ── The values the filters read ────────────────────────────────────────────────────────────────

/** Status: one automation can be several at once (an enabled automation whose last run failed). */
type Status = 'running' | 'enabled' | 'paused' | 'failing';
const STATUS_LABEL: Record<Status, string> = { running: 'Running', enabled: 'Enabled', paused: 'Paused', failing: 'Failing' };
export const isFailing = (a: AutomationItem) => a.lastRunStatus === 'failed' || (a.consecutiveFailures ?? 0) > 0;
export function statusesOf(a: AutomationItem): Status[] {
  const out: Status[] = [];
  if (a.running) out.push('running');
  out.push(a.enabled ? 'enabled' : 'paused');
  if (isFailing(a)) out.push('failing');
  return out;
}

/** The trigger: the schedule's kind and, for a recurring one, its rule's type. Null from a daemon before 2026-11-28. */
type Trigger = 'manual' | 'interval' | 'daily' | 'weekly' | 'cron' | 'recurring';
const TRIGGER_LABEL: Record<Trigger, string> = { manual: 'Manual', interval: 'Interval', daily: 'Daily', weekly: 'Weekly', cron: 'Cron', recurring: 'Recurring' };
const parseRule = (rule: string | null | undefined): Record<string, unknown> | null => { try { return rule ? JSON.parse(rule) : null; } catch { return null; } };
export function triggerOf(a: Pick<AgentOverviewAgent, 'scheduleKind' | 'recurrenceRule'>): Trigger | null {
  if (!a.scheduleKind) return null;
  if (a.scheduleKind === 'one-shot') return 'manual';
  const type = parseRule(a.recurrenceRule)?.type;
  if (type === 'manual') return 'manual';
  if (type === 'interval' || type === 'interval-minutes' || type === 'interval-hours') return 'interval';
  if (type === 'daily' || type === 'weekly' || type === 'cron') return type;
  return 'recurring';
}
/** The schedule in a few words, as the automation's own page says it: "Daily · 09:00". */
export function triggerText(a: Pick<AgentOverviewAgent, 'scheduleKind' | 'recurrenceRule'>): string {
  const kind = triggerOf(a);
  const r = parseRule(a.recurrenceRule) as { time?: string; everyMinutes?: number; hours?: number; days?: number[]; expr?: string } | null;
  if (kind === 'daily') return `Daily ${r?.time ?? ''}`.trim();
  if (kind === 'weekly') { const n = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']; return `Weekly ${(r?.days ?? []).map((d) => n[d]).join(' ')} ${r?.time ?? ''}`.trim(); }
  if (kind === 'interval') { const m = r?.everyMinutes ?? (r?.hours ?? 0) * 60; return m && m % 60 === 0 ? `Every ${m / 60}h` : `Every ${m}m`; }
  if (kind === 'cron') return `Cron ${r?.expr ?? ''}`.trim();
  return kind ? TRIGGER_LABEL[kind] : '';
}

/** The newest run's result. Null from a daemon before 2026-11-28. */
type LastRun = 'succeeded' | 'failed' | 'cancelled' | 'active' | 'idle' | 'never';
const LAST_RUN_LABEL: Record<LastRun, string> = { succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Cancelled', active: 'In progress', idle: 'Waiting', never: 'Never ran' };
const ACTIVE_RUN: AgentRunStatus[] = ['queued', 'starting', 'working', 'needs_input'];
export function lastRunOf(a: AutomationItem): LastRun | null {
  if (a.lastRunStatus === undefined) return null;
  if (a.lastRunStatus === null) return 'never';
  if (ACTIVE_RUN.includes(a.lastRunStatus)) return 'active';
  return a.lastRunStatus as LastRun;
}

const NO_MODEL = '__none__';
const MODEL_LABEL = new Map<string, { label: string; harness: string }>();
for (const h of HARNESSES) for (const m of h.models) if (m.model) MODEL_LABEL.set(m.model, { label: m.label, harness: h.label });
const modelOf = (a: AutomationItem) => (a.lastRunStatus === undefined ? null : a.lastRunModel || NO_MODEL);
const harnessLabel = (p: string) => HARNESSES.find((h) => h.type === p)?.label ?? p;

type Sort = 'next' | 'last' | 'name' | 'created';
const SORT_LABEL: Record<Sort, string> = { next: 'Next run', last: 'Last run', name: 'Name', created: 'Newest' };
const ms = (iso: string | null | undefined, fallback: number) => { const t = iso ? Date.parse(iso) : NaN; return Number.isNaN(t) ? fallback : t; };
export function sortAutomations(items: AutomationItem[], sort: Sort): AutomationItem[] {
  const byName = (a: AutomationItem, b: AutomationItem) => a.name.localeCompare(b.name) || a.scheduleId.localeCompare(b.scheduleId);
  const out = [...items];
  if (sort === 'name') return out.sort(byName);
  if (sort === 'last') return out.sort((a, b) => ms(b.lastRunAt, -Infinity) - ms(a.lastRunAt, -Infinity) || byName(a, b));
  if (sort === 'created') return out.sort((a, b) => ms(b.createdAt, -Infinity) - ms(a.createdAt, -Infinity) || byName(a, b));
  // Next run: running first, then the soonest; a paused or manual automation has no next run and goes last.
  return out.sort((a, b) => Number(b.running) - Number(a.running) || ms(a.nextRunAt, Infinity) - ms(b.nextRunAt, Infinity) || byName(a, b));
}

/** The facets other than Project and Status: one value per automation each. */
type FacetId = 'trigger' | 'harness' | 'model' | 'lastRun';
const FACET_IDS: FacetId[] = ['trigger', 'harness', 'model', 'lastRun'];
const FACET_TITLE: Record<FacetId, string> = { trigger: 'Trigger', harness: 'Harness', model: 'Model', lastRun: 'Last run' };
const FACET_ALL: Record<FacetId, string> = { trigger: 'Any trigger', harness: 'All harnesses', model: 'All models', lastRun: 'Any result' };
const valueOf: Record<FacetId, (a: AutomationItem) => string | null> = { trigger: triggerOf, harness: (a) => a.provider, model: modelOf, lastRun: lastRunOf };
const describe = (id: FacetId, key: string): { label: string; note?: string } => {
  if (id === 'trigger') return { label: TRIGGER_LABEL[key as Trigger] ?? key };
  if (id === 'harness') return { label: harnessLabel(key) };
  if (id === 'lastRun') return { label: LAST_RUN_LABEL[key as LastRun] ?? key };
  if (key === NO_MODEL) return { label: 'Not known yet' };
  const m = MODEL_LABEL.get(key);
  return m ? { label: m.label, note: m.harness } : { label: key };
};

// The picks a device keeps. Status is not kept, as on Threads: a list that opens on "Failing"
// tomorrow hides most rows for no reason the reader can see.
const STORE_KEY = 'dispatch:automationsFilters';
interface Saved { projects: string[]; sort: Sort; facets: Record<FacetId, string | null> }
const NO_FACETS: Record<FacetId, string | null> = { trigger: null, harness: null, model: null, lastRun: null };
function readSaved(): Saved {
  const out: Saved = { projects: [], sort: 'next', facets: { ...NO_FACETS } };
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Partial<Saved>;
    if (Array.isArray(s.projects)) out.projects = s.projects.filter((p): p is string => typeof p === 'string');
    if (s.sort && s.sort in SORT_LABEL) out.sort = s.sort;
    for (const id of FACET_IDS) if (typeof s.facets?.[id] === 'string') out.facets[id] = s.facets[id] as string;
  } catch { /* private mode or a bad value: the defaults */ }
  return out;
}

/**
 * Every automation of every project (owner, 2026-11-28: the third choice of the Projects switch,
 * beside Threads). The header is the Threads list's: search, Filters, and the green + for a new
 * automation, whose dialog picks the project. The filters are faceted as on Threads: a choice
 * counts the automations that match the search and every OTHER filter.
 *
 * Where it renders:
 *   - the desktop's left panel: `onQueryChange` given; the row is search, icon-only Filters and +.
 *   - the phone's Projects tab: `headerActionsHost` given; the app header holds the search, and
 *     Filters and + render into the header beside it.
 *   - alone (the rail's Automations screen, the phone's /automations): neither; the view owns the search.
 *
 * The data is GET /api/agents/overview, reloaded on every schedule or run event.
 */
export function AllAutomationsView({ onOpenAgent, query: queryProp, onQueryChange, headerActionsHost }: {
  onOpenAgent: (projectId: string, scheduleId: string) => void;
  query?: string;
  onQueryChange?: (query: string) => void;
  headerActionsHost?: HTMLElement | null;
}) {
  const isMobile = useIsMobile();
  const inHeader = headerActionsHost !== undefined;
  const [ownQuery, setOwnQuery] = useState('');
  const query = queryProp ?? ownQuery;
  const setQuery = onQueryChange ?? (queryProp === undefined && !inHeader ? setOwnQuery : undefined);
  const sessions = useProjects((s) => s.sessions);
  const rev = useAgents((s) => s.rev);
  const selectedId = useAgents((s) => s.selectedId);
  const focused = useAgentUI((s) => s.focused);

  const [data, setData] = useState<AgentOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const load = useCallback(() => {
    setError(false);
    api.agentsOverview().then((d) => { setData(d); setLoading(false); }).catch(() => { setError(true); setLoading(false); });
  }, []);
  // Once on mount, then a quarter second after a burst of schedule or run events.
  useEffect(() => { load(); }, [load]);
  const firstRev = useRef(rev);
  useEffect(() => {
    if (rev === firstRev.current) return;
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [rev, load]);

  const [saved, setSaved] = useState<Saved>(readSaved);
  useEffect(() => { try { localStorage.setItem(STORE_KEY, JSON.stringify(saved)); } catch { /* private mode */ } }, [saved]);
  const [statusPick, setStatusPick] = useState<Status | null>(null);

  const nameOf = useMemo(() => new Map(sessions.map((p) => [p.id, p.name])), [sessions]);
  const items: AutomationItem[] = useMemo(() => (data?.projects ?? []).flatMap((p) =>
    p.agents.map((a) => ({ ...a, projectId: p.projectId, projectName: p.projectName ?? nameOf.get(p.projectId) ?? 'Unknown project' }))), [data, nameOf]);
  // A saved project that has no automation now (or is gone) does not filter: it would hide everything.
  const projectIds = useMemo(() => new Set(items.map((a) => a.projectId)), [items]);
  const projects = saved.projects.filter((p) => projectIds.has(p));
  const facets = saved.facets;

  const q = query.trim().toLowerCase();
  const searched = useMemo(() => (q ? items.filter((a) => a.name.toLowerCase().includes(q) || a.projectName.toLowerCase().includes(q)) : items), [items, q]);
  const passes = (a: AutomationItem, skip?: FacetId | 'project' | 'status') =>
    (skip === 'project' || !projects.length || projects.includes(a.projectId))
    && (skip === 'status' || !statusPick || statusesOf(a).includes(statusPick))
    && FACET_IDS.every((id) => id === skip || !facets[id] || valueOf[id](a) === facets[id]);
  const shown = sortAutomations(searched.filter((a) => passes(a)), saved.sort);

  const tally = (get: (a: AutomationItem) => string[], skip: FacetId | 'project' | 'status') => {
    const m = new Map<string, number>();
    for (const a of searched) if (passes(a, skip)) for (const k of get(a)) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  };
  const projectTally = tally((a) => [a.projectId], 'project');
  const projectOptions = [...new Map(items.map((a) => [a.projectId, a.projectName]))]
    .map(([value, label]) => ({ value, label, count: projectTally.get(value) ?? 0 }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  const statusTally = tally(statusesOf, 'status');
  const toggleProject = (v: string | null) => setSaved((s) => ({ ...s, projects: v === null ? [] : s.projects.includes(v) ? s.projects.filter((p) => p !== v) : [...s.projects.filter((p) => projectIds.has(p)), v] }));
  const setFacet = (id: FacetId, v: string | null) => setSaved((s) => ({ ...s, facets: { ...s.facets, [id]: v } }));
  const filterFacets: FilterFacet[] = [
    { id: 'project', title: 'Project', allLabel: 'All projects', value: null, values: projects, defaultOpen: projects.length > 0, options: projectOptions, onChange: toggleProject },
    { id: 'status', title: 'Status', allLabel: 'Any status', defaultOpen: true, value: statusPick,
      options: (['running', 'enabled', 'paused', 'failing'] as Status[]).map((s) => ({ value: s, label: STATUS_LABEL[s], count: statusTally.get(s) ?? 0 })),
      onChange: (v) => setStatusPick(v as Status | null) },
    // A facet shows once it has a value to pick (an older daemon sends no trigger, model or last run).
    ...FACET_IDS.filter((id) => facets[id] || items.some((a) => valueOf[id](a) !== null)).map((id): FilterFacet => {
      const t = tally((a) => { const k = valueOf[id](a); return k ? [k] : []; }, id);
      if (facets[id] && !t.has(facets[id] as string)) t.set(facets[id] as string, 0); // the pressed one always stays
      return {
        id, title: FACET_TITLE[id], allLabel: FACET_ALL[id], value: facets[id], defaultOpen: !!facets[id],
        options: [...t].map(([value, count]) => ({ value, count, ...describe(id, value) })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
        onChange: (v) => setFacet(id, v),
      };
    }),
    // Sort, last: its All row is the default order, so a sort other than Next run shows as a pill and Clear resets it.
    { id: 'sort', title: 'Sort', allLabel: SORT_LABEL.next, value: saved.sort === 'next' ? null : saved.sort, defaultOpen: saved.sort !== 'next',
      options: (['last', 'name', 'created'] as Sort[]).map((s) => ({ value: s, label: SORT_LABEL[s] })),
      onChange: (v) => setSaved((s) => ({ ...s, sort: (v as Sort | null) ?? 'next' })) },
  ];
  const clearAll = () => { setStatusPick(null); setSaved((s) => ({ ...s, projects: [], facets: { ...NO_FACETS } })); };

  // A new automation: the dialog picks the project, starting on the filtered project when there is one.
  const newAutomation = () => {
    const pid = projects[0] ?? defaultNewThreadProject() ?? sessions.find((p) => !p.archivedAt)?.id ?? null;
    if (pid) useAgentUI.getState().openNew(pid);
  };
  const plus = inHeader ? <PhoneHeaderPlus label="New automation" onClick={newAutomation} /> : (
    <button type="button" aria-label="New automation" title="New automation" onClick={newAutomation}
      style={{ width: isMobile ? 36 : 32, height: isMobile ? 36 : 32, padding: 0, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--color-accent)', border: 'none', borderRadius: isMobile ? 'var(--radius-md)' : 'var(--radius-sm)', color: 'var(--color-on-accent)', cursor: 'pointer' }}>
      <Plus size={16} weight="bold" />
    </button>
  );
  const doneLabel = `Show ${shown.length} automation${shown.length === 1 ? '' : 's'}`;
  const running = items.filter((a) => a.running).length;
  const summary = data ? [`${items.length} automation${items.length === 1 ? '' : 's'}`, running ? `${running} running` : null, money(data.totalSpendUsd)].filter(Boolean).join(' · ') : '';
  const summaryEl = (
    <div data-testid="automations-summary" style={{ flex: 1, minWidth: 0, font: `600 ${fontVar(11.5)} var(--font-mono)`, letterSpacing: '0.6px', color: 'var(--color-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{summary.toUpperCase()}</div>
  );
  const desktop = !isMobile;
  // The desktop panel is narrow: "Search automations" did not fit beside Filters and +.
  const filterBar = desktop ? (
    <FilterBar variant="popover" size="md" iconOnly facets={filterFacets} doneLabel={doneLabel} onClear={clearAll} query={query} onQueryChange={setQuery} placeholder="Search" rowTestId="sidebar-search-row" trailing={plus}
      leading={setQuery ? undefined : summaryEl}
      style={{ padding: '8px 8px 10px', gap: 8, background: 'color-mix(in srgb, var(--color-pane) 62%, transparent)', backdropFilter: 'blur(10px)', WebkitBackdropFilter: 'blur(10px)', borderBottom: '1px solid color-mix(in srgb, var(--color-text-emphasis) 6%, transparent)' }} />
  ) : (
    <FilterBar variant="sheet" size="lg" facets={filterFacets} doneLabel={doneLabel} onClear={clearAll} style={{ gap: 0 }} trailing={plus}
      query={query} onQueryChange={setQuery} placeholder="Search automations" leading={summaryEl}
      {...(inHeader ? { buttonHost: headerActionsHost, compact: true, buttonHeight: PHONE_HEADER_BTN_SIZE } : {})}
      rowStyle={{ padding: inHeader ? '8px 12px 8px' : '6px 10px 8px', borderBottom: '1px solid var(--color-border)' }} pillsStyle={{ padding: '8px 10px 2px' }} />
  );

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {filterBar}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain', touchAction: 'pan-y', padding: desktop ? '0 8px 12px' : '0 4px 12px' }}>
        {loading && <div style={{ display: 'flex', justifyContent: 'center', padding: 40 }}><Spinner size={24} /></div>}
        {error && !loading && !data && <Empty text="Couldn't load the automations. The server may need an update." action={{ label: 'Retry', onClick: load }} />}
        {data && !loading && !items.length && <Empty text="No automations yet." action={{ label: 'New automation', onClick: newAutomation }} />}
        {data && !loading && items.length > 0 && !shown.length && <Empty text="No automations match." action={projects.length || statusPick || FACET_IDS.some((id) => facets[id]) ? { label: 'Clear the filters', onClick: clearAll } : undefined} />}
        {shown.map((a) => (
          <AutomationRow key={a.scheduleId} a={a} showProject={projects.length !== 1} dense={desktop}
            active={desktop && focused && selectedId === a.scheduleId} onOpen={() => onOpenAgent(a.projectId, a.scheduleId)} />
        ))}
      </div>
    </div>
  );
}

function AutomationRow({ a, showProject, dense, active, onOpen }: { a: AutomationItem; showProject: boolean; dense: boolean; active: boolean; onOpen: () => void }) {
  const failing = isFailing(a);
  const needsYou = a.running && a.lastRunStatus === 'needs_input'; // The run waits for an approval or an answer.
  const tone = needsYou ? 'var(--color-status-yellow)' : a.running ? 'var(--color-accent)' : failing ? 'var(--color-status-red)' : !a.enabled ? 'var(--color-text-tertiary)' : providerColor(a.provider as TerminalType);
  const state = needsYou ? 'Needs you' : a.running ? 'Running' : failing ? 'Failing' : !a.enabled ? 'Paused' : null;
  const when = a.running ? null : a.enabled && a.nextRunAt ? `next ${timeUntil(a.nextRunAt)}` : a.lastRunAt ? `ran ${timeAgo(a.lastRunAt)} ago` : null;
  const meta = [showProject ? a.projectName : null, state, triggerText(a) || null, when].filter(Boolean).join(' · ');
  return (
    <button type="button" data-automation-id={a.scheduleId} aria-current={active || undefined} onClick={onOpen}
      style={{ display: 'flex', alignItems: 'center', gap: dense ? 10 : 12, width: '100%', textAlign: 'left', padding: dense ? '8px 8px' : '12px 12px', margin: dense ? '2px 0' : 0,
        background: active ? 'var(--color-hover)' : 'transparent', border: 'none', borderBottom: dense ? 'none' : '1px solid var(--color-border)', borderRadius: dense ? 'var(--radius-sm)' : 0, cursor: 'pointer' }}>
      <span aria-hidden style={{ width: dense ? 8 : 10, height: dense ? 8 : 10, borderRadius: '50%', flexShrink: 0, background: tone, animation: a.running ? 'dispatchPulse 1.6s ease-in-out infinite' : undefined }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: fontVar(dense ? 13.5 : 15.5), fontWeight: 500, color: a.enabled ? 'var(--color-text-primary)' : 'var(--color-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</div>
        {meta && <div style={{ marginTop: 2, fontSize: fontVar(dense ? 11.5 : 12.5), color: needsYou ? 'var(--color-status-yellow)' : failing && !a.running ? 'var(--color-status-red)' : 'var(--color-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{meta}</div>}
      </div>
      {a.spendUsd > 0 && <span style={{ flexShrink: 0, font: `500 ${fontVar(dense ? 11.5 : 13)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>{money(a.spendUsd)}</span>}
    </button>
  );
}

function Empty({ text, action }: { text: string; action?: { label: string; onClick: () => void } }) {
  const Icon = AUTOMATIONS_ICON;
  return (
    <div style={{ padding: '48px 28px', textAlign: 'center', color: 'var(--color-text-tertiary)', fontSize: fontVar(13.5), lineHeight: 1.6 }}>
      <Icon size={30} style={{ opacity: 0.5 }} />
      <div style={{ marginTop: 10 }}>{text}</div>
      {action && (
        <button type="button" onClick={action.onClick} style={{ marginTop: 12, height: 34, padding: '0 14px', borderRadius: 'var(--radius-pill)', border: '1px solid var(--color-border)', background: 'var(--color-elevated)', color: 'var(--color-text-secondary)', fontSize: fontVar(13), fontWeight: 500, cursor: 'pointer' }}>
          {action.label}
        </button>
      )}
    </div>
  );
}
