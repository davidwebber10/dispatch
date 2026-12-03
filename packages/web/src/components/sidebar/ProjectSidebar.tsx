import { useCallback, useEffect, useRef, useState } from 'react';
import { useProjects } from '../../stores/projects';
import { useTabs } from '../../stores/tabs';
import { useTerminalProjectId } from '../../stores/tabsSelectors';
import { ProjectCard } from './ProjectCard';
import { NewProjectModal } from './NewProjectModal';
import { ArrowsDownUp, Plus } from '@phosphor-icons/react';
import { SortableList } from '../common/SortableList';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useStableOrder } from '../../hooks/useStableOrder';
import { revealIn } from '../../lib/reveal';
import { shownProjectsViews, useProjectsView, useShownProjectsView } from '../../stores/projectsView';
import { AllThreadsView } from '../mobile/AllThreadsView';
import { AllAutomationsView } from '../agents/LazyAllAutomationsView';
import { useAgentUI } from '../../stores/agentUI';
import { fontVar } from '../../lib/fontSize';

type Sort = 'recent' | 'alpha' | 'custom';

const SORTS: [Sort, string][] = [['recent', 'Most recent'], ['alpha', 'Alphabetical'], ['custom', 'Custom']];

/* ProjectCard collapses its thread list with a 120ms grid-template-rows transition. A card that
   just opened is still animating, so a row revealed immediately has not reached its final position. */
const EXPAND_SETTLE_MS = 140;

const icon: React.CSSProperties = { width: 32, height: 32, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 'var(--radius-sm)', cursor: 'pointer' };

export function ProjectSidebar({ onSelectTab, onSelectAgent, onNewAgent, onDispatch }: { onSelectTab: (terminalId: string) => void; onSelectAgent?: (id: string) => void; onNewAgent?: (projectId: string) => void; onDispatch?: (projectId: string) => void }) {
  const sessions = useProjects((s) => s.sessions);
  const activeId = useProjects((s) => s.activeId);
  const [query, setQuery] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [sort, setSort] = useState<Sort>(() => (localStorage.getItem('dispatch:sort') as Sort) || 'recent');
  const [sortOpen, setSortOpen] = useState(false);
  // Expansion is independent of the active highlight: opening a thread makes its
  // project active (and auto-expands it); clicking a project header just toggles
  // its expansion without stealing the highlight.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  useEffect(() => { try { localStorage.setItem('dispatch:sort', sort); } catch { /* ignore */ } }, [sort]);
  useEffect(() => { if (activeId) setExpanded((e) => (e.has(activeId) ? e : new Set(e).add(activeId))); }, [activeId]);
  // Stable, so a memoized ProjectCard does not render because this component did.
  const toggleExpand = useCallback((id: string) => setExpanded((e) => { const n = new Set(e); if (n.has(id)) n.delete(id); else n.add(id); return n; }), []);
  // The callbacks of the parent, behind stable functions: a new closure from the parent on each
  // of its renders must not render every ProjectCard (they are memoized, W1-F).
  const handlers = useRef({ onSelectTab, onSelectAgent, onNewAgent, onDispatch });
  handlers.current = { onSelectTab, onSelectAgent, onNewAgent, onDispatch };
  const selectTab = useCallback((terminalId: string) => handlers.current.onSelectTab(terminalId), []);
  const selectAgent = useCallback((id: string) => handlers.current.onSelectAgent?.(id), []);
  const newAgent = useCallback((projectId: string) => handlers.current.onNewAgent?.(projectId), []);
  const dispatch = useCallback((projectId: string) => handlers.current.onDispatch?.(projectId), []);
  const isMobile = useIsMobile();
  const view = useShownProjectsView();
  // Threads and Automations each own their search row (the shared FilterBar) and a column layout.
  const threads = view !== 'projects';
  // A thread from any project: make its project active, then select the thread.
  const openFromList = (projectId: string, tabId: string) => { useProjects.getState().setActive(projectId); useAgentUI.getState().blur(); onSelectTab(tabId); };
  // An automation from any project: make its project active, then show the automation in the main pane.
  const openAutomation = (projectId: string, scheduleId: string) => { useProjects.getState().setActive(projectId); onSelectAgent?.(scheduleId); };

  /* Keep the highlighted row visible.

     Selecting a tab in the top strip moves this sidebar's highlight to that tab's project — but
     with enough projects, the highlighted row sits outside the scroll and the left column looks
     like it simply didn't react.

     Aim at the thread row first: it is the precise thing that got highlighted, and revealing it
     brings its project card along with it. Fall back to the card when the row isn't in the DOM —
     a project fetches its threads asynchronously when it expands, so right after activation the
     row genuinely may not exist yet. `rowLanded` is in the deps so we re-run once it lands.

     But reveal each selection exactly ONCE. This component used to select all of `byProject`,
     which changes on every terminal:status event as agents flip working<->idle. Without the guard,
     a user who deliberately scrolled the sidebar elsewhere would get yanked back to the active row
     every few seconds. Scroll when the SELECTION moves; never merely because the store churned. */
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeTabId = useTabs((s) => s.activeTabId);
  // Narrow read (W1-F): only "the active thread is in the store now" matters here, not every
  // thread of every project. A status event does not change it, so this component (and with it
  // every ProjectCard) no longer renders on each one.
  const rowLanded = useTerminalProjectId(activeTabId);
  // What we last revealed, and whether it was the PRECISE target (the thread row) or merely the
  // project card. A card-only reveal is provisional: the row was not a valid target yet, so we
  // still want to upgrade to it. A precise reveal is final — after that, churn changes nothing.
  const shown = useRef<{ selection: string; precise: boolean } | null>(null);
  /* The settle timer deliberately lives in a ref, NOT in the effect's cleanup.
     Expanding a card makes ProjectCard call loadTabs(), which can land the active row within
     a few ms — well inside the settle window. `rowLanded` is in this effect's deps, so returning a
     clearTimeout cleanup would have React cancel the timer on that re-run, and the `precise` guard
     would then stop it being rescheduled. The corrective pass would silently never fire, leaving the
     row wherever the mid-animation scroll dropped it. (Measured in Chromium: scheduled at +22ms,
     cancelled at +28ms, row left 97px below the fold — permanently.) */
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (settle.current) clearTimeout(settle.current); }, []);   // unmount only

  useEffect(() => {
    const c = scrollRef.current;
    if (!c) return;
    const selection = `${activeId ?? ''}|${activeTabId ?? ''}`;
    const last = shown.current;
    if (last?.selection === selection && last.precise) return;     // nothing better left to show

    /* A COLLAPSED card still has all of its thread rows in the DOM — the collapse is
       `grid-template-rows: 0fr` + overflow:hidden, not a conditional render. So querySelector will
       happily find a row that is clipped to zero height and invisible, and scrolling to it lands
       nowhere useful. The row is only a valid target once its card is actually open. Until then,
       reveal the card; the auto-expand effect above will re-run us with `expanded` updated. */
    const cardOpen = !!activeId && expanded.has(activeId);

    if (cardOpen && activeTabId && revealIn(c, `[data-thread-id="${activeTabId}"]`)) {
      shown.current = { selection, precise: true };
      /* The card may have opened in THIS very commit, so its 120ms transition is still running and
         the row has not reached its final position. Correct it once the animation settles;
         'nearest' makes this a no-op whenever the first pass already landed right. */
      if (settle.current) clearTimeout(settle.current);
      settle.current = setTimeout(() => {
        /* A pending settle pass belongs to the selection that scheduled it. If the user has picked
           something else since, it is stale — firing it would scroll them BACK to a row they just
           navigated away from. (Measured in Chromium: activate A, activate B 50ms later, and A's
           timer dragged the sidebar back to A at +158ms. B can land on the card-only path below,
           which returns without ever reaching the clearTimeout above — so cancelling there is not
           enough; the timer has to check for itself at fire time.) */
        if (shown.current?.selection !== selection) return;
        const el = scrollRef.current;
        if (el) revealIn(el, `[data-thread-id="${activeTabId}"]`);
      }, EXPAND_SETTLE_MS);
      return;
    }

    if (last?.selection === selection) return;   // already showed the card for this selection
    if (activeId && revealIn(c, `[data-project-id="${activeId}"]`)) {
      shown.current = { selection, precise: false };
    }
  }, [activeTabId, activeId, rowLanded, expanded]);

  const ordered = useStableOrder(sessions, sort);
  const filtered = ordered.filter((s) => s.name.toLowerCase().includes(query.toLowerCase()));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Projects ⇄ Threads ⇄ Automations, above the search line (2026-11-07; Automations 2026-11-28). */}
      <div role="tablist" aria-label="Projects view" style={{ display: 'flex', margin: '8px 8px 0', padding: 3, background: 'var(--color-elevated)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', flexShrink: 0 }}>
        {shownProjectsViews().map(([key, label]) => {
          const on = view === key;
          return (
            <button key={key} type="button" role="tab" aria-selected={on} onClick={() => useProjectsView.getState().setView(key)}
              style={{ flex: 1, height: 28, border: 'none', borderRadius: 'var(--radius-sm)', cursor: 'pointer', fontSize: fontVar(12.5), fontWeight: on ? 600 : 500, background: on ? 'var(--color-pane)' : 'transparent', color: on ? 'var(--color-text-primary)' : 'var(--color-text-secondary)', boxShadow: on ? '0 1px 2px var(--color-shadow)' : 'none' }}>
              {label}
            </button>
          );
        })}
      </div>
      <div ref={scrollRef} className="sidebar-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain', touchAction: 'pan-y', display: threads ? 'flex' : undefined, flexDirection: threads ? 'column' : undefined }}>
      {/* The Threads view owns its search row: the shared FilterBar (search + Filters). */}
      {!threads && <div data-testid="sidebar-search-row" style={{ position: 'sticky', top: 0, zIndex: 2, display: 'flex', gap: 6, alignItems: 'center', padding: '8px 8px 10px', background: 'color-mix(in srgb, var(--color-pane) 62%, transparent)', backdropFilter: 'blur(10px)', WebkitBackdropFilter: 'blur(10px)', borderBottom: '1px solid color-mix(in srgb, var(--color-text-emphasis) 6%, transparent)' }}>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search projects"
          style={{ flex: 1, minWidth: 0, height: 32, padding: '0 10px', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-sm)', color: 'var(--color-text-primary)', fontSize: fontVar(13) }} />
        <div style={{ position: 'relative' }}>
          <button title="Sort" aria-label="Sort projects" onClick={() => setSortOpen((o) => !o)} style={{ ...icon, background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', color: 'var(--color-text-secondary)' }}><ArrowsDownUp size={16} weight="bold" /></button>
          {sortOpen && (
            <>
              <div onClick={() => setSortOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 90 }} />
              <div style={{ position: 'absolute', top: 36, right: 0, zIndex: 91, minWidth: 160, background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', padding: 4, boxShadow: '0 20px 50px -20px var(--color-shadow-strong)' }}>
                <div style={{ font: `500 ${fontVar(10)} var(--font-mono)`, letterSpacing: '1.2px', color: 'var(--color-text-tertiary)', padding: '4px 8px' }}>SORT BY</div>
                {SORTS.map(([v, label]) => (
                  <button key={v} onClick={() => { setSort(v); setSortOpen(false); }} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '6px 8px', background: sort === v ? 'var(--color-hover)' : 'transparent', border: 'none', borderRadius: 'var(--radius-sm)', color: 'var(--color-text-primary)', cursor: 'pointer', fontSize: fontVar(13) }}>
                    {label}{sort === v ? '  ·' : ''}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
        <button title="New project" onClick={() => setShowNew(true)} style={{ ...icon, background: 'var(--color-accent)', border: 'none', color: 'var(--color-on-accent)' }}><Plus size={16} weight="bold" /></button>
      </div>}
      {view === 'automations' ? <AllAutomationsView onOpenAgent={openAutomation} query={query} onQueryChange={setQuery} />
        : threads ? <AllThreadsView onOpenThread={openFromList} query={query} onQueryChange={setQuery} /> : (
      <div style={{ padding: '0 8px 8px' }}>
      {/* The attention queue across all projects (W2-F): a list in the navigation, hidden when empty. */}
      <SortableList
        items={filtered}
        // A row moves only under the Custom sort (owner 2026-11-28): the other sorts come from the data.
        disabled={!!query || isMobile || sort !== 'custom'}
        onReorder={(orderedIds) => { useProjects.getState().reorder(orderedIds); }}
        renderItem={(s) => (
          <ProjectCard session={s} active={s.id === activeId} open={expanded.has(s.id)} onToggle={toggleExpand} onSelectTab={selectTab} onSelectAgent={onSelectAgent ? selectAgent : undefined} onNewAgent={onNewAgent ? newAgent : undefined} onDispatch={onDispatch ? dispatch : undefined} />
        )}
      />
      {!filtered.length && <div style={{ color: 'var(--color-text-tertiary)', fontSize: fontVar(12.5), padding: '4px 6px' }}>No projects</div>}
      </div>
      )}
      </div>
      <NewProjectModal open={showNew} onClose={() => setShowNew(false)} />
    </div>
  );
}
