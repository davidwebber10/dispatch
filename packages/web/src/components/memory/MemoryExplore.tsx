import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowBendDownLeft, ArrowBendUpLeft, ArrowSquareIn, ArrowSquareOut, CaretDown, CaretRight, ChatCircle, ChatCircleText,
  ClockCounterClockwise, Copy, MagnifyingGlass, Sparkle, Warning, Wrench, X,
} from '@phosphor-icons/react';
import type { MemoryAskSource, MemoryLogEvent, MemoryLogHit, MemoryRecentThread, MemoryRetrieval } from '../../api/types';
import type { TerminalType } from '../../api/types';
import { FilterBar, type FilterFacet } from '../common/FilterBar';
import { Spinner } from '../common/Spinner';
import { providerColor } from '../common/typeIcons';
import { Markdown } from '../Markdown';
import { Button } from '../ui/Button';
import { IconButton } from '../ui/IconButton';
import { DENSITY } from '../sidebar/ProjectCard';
import { DragHandle, useResizableWidth } from '../../hooks/useResizableWidth';
import { useMemory } from '../../stores/memory';
import { useMemoryBrowser, READER_STEP, KIND_LABEL } from '../../stores/memoryBrowser';
import { useMemoryExplore, groupHits, saidByMatches, withinWhen, threadTime, type SaidBy, type WhenRange } from '../../stores/memoryExplore';
import { useNavigation } from '../../stores/navigation';
import { useSettings } from '../../stores/settings';
import { useAccounts } from '../../stores/accounts';
import { fontVar } from '../../lib/fontSize';
import { routePath, type MemoryCite } from '../../lib/routes';
import { copyText } from '../../lib/clipboard';
import { friendlyModelName } from '../../lib/modelName';
import { sendToChat } from './MemoryBrowser';

/**
 * The desktop Memory tab (redesign 2026-12-10; boards "Results 2 riff B", "Ask riff A", "ModeUX A").
 *
 * Left: the same column as Projects and Threads (the pane colour, a 1px right border, a drag handle),
 * with the shared filter row on top. The Search | Ask segment sits INSIDE the field. With no query it
 * lists the stored threads by day; with a query, passages grouped under their threads; after an
 * answer, the answer's numbered sources.
 *
 * Right: the reader (a thread's events around a passage, the passage tinted), or, with nothing open,
 * "Recently retrieved" (what threads looked up in memory). In Ask the answer sits on top and the
 * reader opens under it, so a claim and its source show together (decision: the left column keeps
 * its one job, the list; the answer is content, so it goes where content goes).
 */

const LIST_KEY = 'dispatch:memory-list-width';
const L_MIN = 260, L_MAX = 560, L_DEF = 360;
const SEARCH_DEBOUNCE_MS = 250;

const mono = (size: number, weight = 400): React.CSSProperties => ({ font: `${weight} ${fontVar(size)} var(--font-mono)` });
const quiet: React.CSSProperties = { ...mono(11), color: 'var(--color-text-tertiary)' };
const shortDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');
const clock = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '');
const n = (v: number) => v.toLocaleString('en-US');

/** "Today", "Yesterday", else the weekday and date ("Mon, Dec 1"; another year adds the year). */
export function dayLabel(iso: string | null, now = Date.now()): string {
  if (!iso) return 'Undated';
  const d = new Date(iso);
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(new Date(now)) - start(d)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** The daemon marks matches with \u0002 … \u0003 (db/memory.ts). */
function Snippet({ text }: { text: string }) {
  const parts = text.split(/(\u0002[^\u0003]*\u0003)/g);
  return <>{parts.map((p, k) => (p.startsWith('\u0002') ? <mark key={k} style={markStyle}>{p.slice(1, -1)}</mark> : <span key={k}>{p}</span>))}</>;
}
const markStyle: React.CSSProperties = { background: 'color-mix(in srgb, var(--color-accent) 26%, transparent)', color: 'var(--color-text-emphasis)', borderRadius: 'var(--radius-xs)', padding: '0 2px' };

export function MemoryExplore() {
  const { width, startDrag } = useResizableWidth({ key: LIST_KEY, def: L_DEF, lo: L_MIN, hi: L_MAX, edge: 'left' });
  useEffect(() => {
    void useMemoryBrowser.getState().loadProjects();
    void useMemory.getState().loadRetrievals();
    void useMemoryExplore.getState().loadRecent();
    void useAccounts.getState().load();
  }, []);
  return (
    <div data-testid="memory-view" style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', background: 'var(--color-base)' }}>
      <aside aria-label="Memory" style={{ width, flexShrink: 0, background: 'var(--color-pane)', borderRight: '1px solid var(--color-border)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <ListColumn />
      </aside>
      <DragHandle onStart={startDrag} />
      <main style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <RightPane />
      </main>
    </div>
  );
}

// ---- the left column ----

function ModeSegment() {
  const mode = useMemoryExplore((s) => s.mode);
  const set = useMemoryExplore.getState().setMode;
  const seg = (m: 'search' | 'ask', label: string) => {
    const on = mode === m;
    return (
      <button type="button" role="radio" aria-checked={on} onClick={() => set(m)}
        style={{
          height: 24, padding: '0 10px', border: 'none', borderRadius: 'var(--radius-xs)', cursor: 'pointer', flexShrink: 0,
          font: `${on ? 600 : 500} ${fontVar(12)} var(--font-sans)`,
          background: on ? (m === 'ask' ? 'var(--color-accent)' : 'var(--color-hover)') : 'transparent',
          color: on ? (m === 'ask' ? 'var(--color-on-accent)' : 'var(--color-text-primary)') : 'var(--color-text-tertiary)',
        }}>{label}</button>
    );
  };
  return (
    <span role="radiogroup" aria-label="Mode" style={{ display: 'flex', gap: 2, padding: 2, borderRadius: 'var(--radius-sm)', background: 'var(--color-base)', flexShrink: 0 }}>
      {seg('search', 'Search')}{seg('ask', 'Ask')}
    </span>
  );
}

const SAID_BY: { value: SaidBy; label: string }[] = [{ value: 'you', label: 'You' }, { value: 'thread', label: 'Thread' }];
const WHEN: { value: WhenRange; label: string }[] = [{ value: '7d', label: '7 days' }, { value: '30d', label: '30 days' }];

function ListColumn() {
  const x = useMemoryExplore();
  const projects = useMemoryBrowser((s) => s.projects);
  const q = x.query.trim();
  const searching = x.mode === 'search' && q !== '';

  // Typing searches after a pause; an empty field goes back to the stored threads at once.
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (x.mode !== 'search') return;
    if (!q) { if (useMemoryExplore.getState().searched !== null) void useMemoryExplore.getState().search(''); return; }
    if (q === useMemoryExplore.getState().searched) return;
    const t = setTimeout(() => { pending.current = null; void useMemoryExplore.getState().search(q); }, SEARCH_DEBOUNCE_MS);
    pending.current = t;
    return () => { clearTimeout(t); if (pending.current === t) pending.current = null; };
  }, [q, x.mode]);

  const shownHits = useMemo(() => (x.hits ?? []).filter((h) => saidByMatches(h.kind, x.saidBy) && withinWhen(h.at, x.when)), [x.hits, x.saidBy, x.when]);
  const groups = useMemo(() => groupHits(shownHits), [shownHits]);
  // The passages in screen order: the keyboard walks this list.
  const flat = useMemo(() => groups.flatMap((g) => g.hits), [groups]);
  const showHits = searching && x.hits !== null;

  const openHit = (h: MemoryLogHit) => void useMemoryBrowser.getState().openPassage({ project: h.project, thread: h.thread, from: h.ord, to: h.ord });
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const s = useMemoryExplore.getState();
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (s.mode === 'ask') { void s.askNow(s.query); return; }
      // New text typed before the pause ended: search it now (the shown hits are of the old query).
      if (!showHits || s.query.trim() !== s.searched) {
        if (pending.current) { clearTimeout(pending.current); pending.current = null; }
        void s.search(s.query);
        return;
      }
      const h = flat[s.cursor >= 0 ? s.cursor : 0];
      if (h) { s.setCursor(flat.indexOf(h)); openHit(h); }
      return;
    }
    if (s.mode !== 'search' || !showHits || !flat.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); s.setCursor(Math.min(flat.length - 1, s.cursor + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); s.setCursor(Math.max(0, s.cursor - 1)); }
  };

  const facets: FilterFacet[] = [
    {
      id: 'project', title: 'Project', allLabel: 'All projects', value: x.project, defaultOpen: !!x.project,
      options: (projects ?? []).map((p) => ({ value: p.id, label: p.name, count: p.threads })),
      onChange: (v) => x.setProject(v),
    },
    ...(searching ? [{
      id: 'said', title: 'Said by', display: 'segmented' as const, defaultOpen: true, allLabel: 'All', value: x.saidBy,
      options: SAID_BY, onChange: (v: string | null) => x.setSaidBy(v as SaidBy | null),
    }] : []),
    {
      id: 'when', title: 'When', display: 'segmented', defaultOpen: true, allLabel: 'All', value: x.when,
      options: WHEN, onChange: (v) => x.setWhen(v as WhenRange | null),
    },
  ];

  const ask = x.mode === 'ask';
  let body: React.ReactNode;
  if (ask && (x.ask.busy || x.ask.result)) body = <SourcesList />;
  else if (showHits) body = <HitList groups={groups} flat={flat} cursor={x.cursor} empty={x.hits!.length === 0 ? 'Nothing found.' : 'Nothing found with these filters.'} onOpen={(h) => { x.setCursor(flat.indexOf(h)); openHit(h); }} />;
  else body = <RecentList />;

  return (
    <>
      <FilterBar variant="popover" size="md" iconOnly facets={facets} rowTestId="memory-search-row"
        query={x.query} onQueryChange={x.setQuery} onInputKeyDown={onKey}
        placeholder={ask ? 'Ask a question about your threads…' : 'Search every thread…'}
        inputLeading={<ModeSegment />} inputAccent={ask}
        style={{ padding: '8px 8px 10px', gap: 8, borderBottom: '1px solid var(--color-border)' }} />
      {x.error && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)', padding: '8px 14px' }}>{x.error}</div>}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', padding: '4px 4px 12px' }}>{body}</div>
      {showHits && flat.length > 0 && !ask && (
        <div aria-hidden style={{ flexShrink: 0, display: 'flex', gap: 14, padding: '9px 14px', borderTop: '1px solid var(--color-border)', ...quiet }}>
          <span>↑ ↓ passage</span><span>↵ open</span>
        </div>
      )}
    </>
  );
}

function RecentList() {
  const recent = useMemoryExplore((s) => s.recent);
  const more = useMemoryExplore((s) => s.recentMore);
  const loading = useMemoryExplore((s) => s.recentLoading);
  const when = useMemoryExplore((s) => s.when);
  const project = useMemoryExplore((s) => s.project);
  const open = useMemoryBrowser((s) => (s.selection.kind === 'log' && s.thread ? `${s.selection.project}\u0000${s.thread}` : null));
  if (recent === null) return <div style={{ display: 'flex', justifyContent: 'center', padding: 32 }}><Spinner size={18} /></div>;
  const shown = recent.filter((t) => withinWhen(threadTime(t), when));
  // Newest first: past the When cutoff, older pages hold nothing more to show.
  const canMore = more && shown.length === recent.length;
  if (!shown.length) {
    return <div style={emptyNote}>{recent.length ? 'No stored threads in this time.' : project ? 'This project has no stored threads.' : 'No stored threads yet. A thread goes into memory when it settles.'}</div>;
  }
  const now = Date.now();
  const days: { label: string; rows: MemoryRecentThread[] }[] = [];
  for (const t of shown) {
    const label = dayLabel(threadTime(t), now);
    if (days[days.length - 1]?.label !== label) days.push({ label, rows: [] });
    days[days.length - 1].rows.push(t);
  }
  return (
    <>
      {days.map((d) => (
        <section key={d.label}>
          <div data-testid="memory-day" style={dayHead}>{d.label}</div>
          {d.rows.map((t) => <RecentRow key={`${t.project.id}:${t.id}`} t={t} on={open === `${t.project.id}\u0000${t.id}`} />)}
        </section>
      ))}
      {canMore && (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '10px 0 4px' }}>
          <Button variant="ghost" size="sm" icon={<CaretDown size={12} />} loading={loading} disabled={loading} onClick={() => void useMemoryExplore.getState().loadMoreRecent()}>Load older threads</Button>
        </div>
      )}
    </>
  );
}

const dayHead: React.CSSProperties = { ...mono(10.5, 500), letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--color-text-tertiary)', padding: '12px 10px 4px' };
const emptyNote: React.CSSProperties = { padding: '28px 20px', textAlign: 'center', fontSize: fontVar(13), lineHeight: 1.6, color: 'var(--color-text-tertiary)' };

/** One stored thread: the Threads list's row (a harness glyph, the name, a quiet line under it). */
function RecentRow({ t, on }: { t: MemoryRecentThread; on: boolean }) {
  const fs = useSettings((s) => s.sidebarFontSize);
  const density = useSettings((s) => s.density);
  const padY = DENSITY[density]?.rowY ?? 6;
  return (
    <button type="button" data-testid={`memory-recent-${t.project.id}-${t.id}`} aria-current={on ? 'true' : undefined}
      onClick={() => void useMemoryBrowser.getState().openThreadStart(t.project.id, t.id)}
      className="memory-row"
      style={{
        display: 'flex', alignItems: 'center', gap: 9, width: '100%', padding: `${padY}px 9px`, border: 'none', cursor: 'pointer', textAlign: 'left',
        borderRadius: on ? 0 : 'var(--radius-sm)', background: on ? 'var(--color-selected)' : undefined,
        color: on ? 'var(--color-text-emphasis)' : 'var(--color-text-primary)', fontSize: fontVar(fs), fontWeight: on ? 600 : 400,
      }}>
      <span aria-hidden style={{ width: 15, height: 15, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <ChatCircle size={14} weight="fill" color={t.project.chat ? 'var(--color-accent)' : providerColor(t.harness as TerminalType)} />
      </span>
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.name || t.id}</span>
        <span style={{ ...mono(11.5), color: 'var(--color-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {[t.project.name, t.project.chat ? null : t.harness, clock(threadTime(t))].filter(Boolean).join(' · ')}
        </span>
      </span>
    </button>
  );
}

function HitList({ groups, flat, cursor, empty, onOpen }: { groups: ReturnType<typeof groupHits>; flat: MemoryLogHit[]; cursor: number; empty: string; onOpen: (h: MemoryLogHit) => void }) {
  const project = useMemoryExplore((s) => s.project);
  const open = useMemoryBrowser((s) => (s.selection.kind === 'log' && s.thread && s.highlight ? `${s.selection.project}\u0000${s.thread}\u0000${s.highlight.from}` : null));
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (cursor < 0) return;
    box.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [cursor]);
  if (!groups.length) return <div style={emptyNote}>{empty}</div>;
  return (
    <div ref={box} role="listbox" aria-label="Passages">
      {groups.map((g) => (
        <section key={g.key} data-testid="memory-hit-group" style={{ paddingBottom: 4 }}>
          {/* The name wraps rather than cut (a narrow column, a large text size); the facts go right, or under it. */}
          <div style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '2px 8px', padding: '10px 10px 3px', minWidth: 0 }}>
            <span style={{ flex: '1 1 150px', minWidth: 0, fontSize: fontVar(12.5), fontWeight: 600, lineHeight: 1.35, color: 'var(--color-text-primary)', overflowWrap: 'anywhere' }}>{g.threadName}</span>
            <span style={{ ...quiet, flexShrink: 0, marginLeft: 'auto' }}>{[project ? null : g.projectName, shortDate(g.at)].filter(Boolean).join(' · ')}</span>
          </div>
          {g.hits.map((h) => {
            const i = flat.indexOf(h);
            const selected = i === cursor;
            const isOpen = open === `${h.project}\u0000${h.thread}\u0000${h.ord}`;
            return (
              <button key={h.seq} type="button" role="option" aria-selected={selected} data-testid="memory-passage" onClick={() => onOpen(h)}
                className="memory-row"
                style={{
                  display: 'block', width: 'calc(100% - 8px)', margin: '1px 4px', padding: '7px 10px', border: 'none', borderRadius: 'var(--radius-sm)', cursor: 'pointer', textAlign: 'left',
                  fontSize: fontVar(12.5), lineHeight: 1.5, wordBreak: 'break-word',
                  background: isOpen ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : selected ? 'var(--color-hover)' : undefined,
                  color: isOpen || selected ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
                  outline: selected && !isOpen ? '1px solid var(--color-border-strong)' : 'none', outlineOffset: -1,
                }}>
                {h.kind !== 'user' && h.kind !== 'assistant' && <span style={{ ...mono(10.5), color: 'var(--color-text-tertiary)', marginRight: 6 }}>{h.tool ?? KIND_LABEL[h.kind]}</span>}
                <Snippet text={h.snippet} />
              </button>
            );
          })}
        </section>
      ))}
    </div>
  );
}

function SourcesList() {
  const ask = useMemoryExplore((s) => s.ask);
  const active = useMemoryExplore((s) => s.activeSource);
  if (ask.busy) return <div style={{ ...emptyNote, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}><Spinner size={16} />The sources show here.</div>;
  const sources = ask.result?.sources ?? [];
  return (
    <div>
      <div style={{ ...dayHead, paddingTop: 12 }}>Sources</div>
      {!sources.length && <div style={emptyNote}>The answer cites no thread.</div>}
      {sources.map((s) => {
        const on = active === s.n;
        return (
          <button key={s.n} type="button" data-testid={`memory-source-${s.n}`} aria-current={on ? 'true' : undefined} onClick={() => void useMemoryExplore.getState().openSource(s)}
            className="memory-row"
            style={{
              display: 'flex', alignItems: 'flex-start', gap: 10, width: 'calc(100% - 8px)', margin: '1px 4px', padding: '8px 10px', border: 'none', borderRadius: 'var(--radius-sm)', cursor: 'pointer', textAlign: 'left',
              background: on ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : undefined,
            }}>
            <CiteChip n={s.n} />
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
              <span style={{ fontSize: fontVar(12.5), fontWeight: on ? 600 : 500, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.threadName}</span>
              {s.quote && <span style={{ fontSize: fontVar(12), lineHeight: 1.45, color: 'var(--color-text-secondary)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{s.quote}</span>}
              <span style={quiet}>{s.projectName} · events {s.from === s.to ? n(s.from) : `${n(s.from)}–${n(s.to)}`}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function CiteChip({ n: num }: { n: number }) {
  return (
    <span aria-hidden style={{
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 18, height: 18, padding: '0 4px', flexShrink: 0, boxSizing: 'border-box',
      borderRadius: 'var(--radius-xs)', background: 'color-mix(in srgb, var(--color-accent) 14%, transparent)', color: 'var(--color-accent)', ...mono(11, 500),
    }}>{num}</span>
  );
}

// ---- the right side ----

function RightPane() {
  const mode = useMemoryExplore((s) => s.mode);
  const ask = useMemoryExplore((s) => s.ask);
  const thread = useMemoryBrowser((s) => s.thread);
  const showAnswer = mode === 'ask' && (ask.busy || !!ask.result || !!ask.error);
  if (showAnswer) {
    return (
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ flex: thread ? '0 1 auto' : 1, maxHeight: thread ? '46%' : undefined, minHeight: 0, overflowY: 'auto', borderBottom: thread ? '1px solid var(--color-border)' : undefined }}>
          <AnswerPane />
        </div>
        {thread ? <Reader /> : !ask.busy && ask.result && ask.result.sources.length > 0 && (
          <div style={{ flexShrink: 0, padding: '12px 40px', borderTop: '1px solid var(--color-border)', ...quiet, fontSize: fontVar(12) }}>Click a cite to read its source here, in context.</div>
        )}
      </div>
    );
  }
  return thread ? <Reader /> : <Retrievals />;
}

/** The centred text column of the right side. */
const column: React.CSSProperties = { width: '100%', maxWidth: 760, margin: '0 auto' };

function AnswerPane() {
  const ask = useMemoryExplore((s) => s.ask);
  const projects = useMemoryBrowser((s) => s.projects);
  const project = useMemoryExplore((s) => s.project);
  const accounts = useAccounts((s) => s.view);
  const [chatErr, setChatErr] = useState('');
  const r = ask.result;
  const source = (num: number) => r?.sources.find((s) => s.n === num);
  // Each [n] becomes a link to its source's cite address: a click opens it in the reader below.
  const md = useMemo(() => (r ? r.answer.replace(/\[(\d{1,3})\](?!\()/g, (m, d: string) => {
    const s = source(Number(d));
    return s ? `[${d}](${routePath({ view: 'memory', cite: citeOf(s) })})` : m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }) : ''), [r]);
  const onCite = (e: React.MouseEvent<HTMLDivElement>) => {
    const a = (e.target as HTMLElement).closest?.<HTMLElement>('a[data-md-href^="/memory/"]');
    if (!a) return;
    const s = source(Number(a.textContent));
    if (!s) return;
    e.preventDefault();
    e.stopPropagation();
    void useMemoryExplore.getState().openSource(s);
  };
  const account = r ? (r.accountId ? accounts?.claude?.find((a) => a.id === r.accountId)?.label ?? r.accountId : 'Default account') : null;
  const meta = r ? [
    'Answer', `${r.sources.length} ${r.sources.length === 1 ? 'source' : 'sources'}`, friendlyModelName(r.model) ?? r.model, account,
    `${Math.max(1, Math.round(r.ms / 1000))} s`,
  ] : [];
  const chatProject = ask.about ? projects?.find((p) => p.id === ask.about!.project) ?? null : project ? projects?.find((p) => p.id === project) ?? null : null;
  const toChat = async () => {
    setChatErr('');
    try { await sendToChat(ask.q, chatProject); } catch (e) { setChatErr(e instanceof Error ? e.message : String(e)); }
  };
  return (
    <section aria-label="Answer" style={{ padding: '22px 40px 20px' }}>
      <div style={{ ...column, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
          <Sparkle aria-hidden size={16} weight="fill" color="var(--color-accent)" style={{ flexShrink: 0, marginTop: 3 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: fontVar(15), fontWeight: 600, lineHeight: 1.4, color: 'var(--color-text-primary)', wordBreak: 'break-word' }}>{ask.q}</h2>
            {ask.about && <div style={{ ...quiet, marginTop: 3 }}>About {ask.about.name} only</div>}
          </div>
        </div>
        {ask.busy && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: fontVar(13), color: 'var(--color-text-secondary)', padding: '6px 0 4px 26px' }}>
            <Spinner size={14} />Reading your threads…
          </div>
        )}
        {ask.error && <div role="alert" style={{ fontSize: fontVar(13), lineHeight: 1.55, color: 'var(--color-status-red)', paddingLeft: 26 }}>{ask.error}</div>}
        {r && (
          <>
            <div data-testid="memory-answer-meta" style={{ ...mono(10.5, 500), letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--color-text-tertiary)', paddingLeft: 26 }}>
              {meta.filter(Boolean).join(' · ')}
            </div>
            <div data-testid="memory-answer" className="memory-answer" onClickCapture={onCite} style={{ fontSize: fontVar(14.5), lineHeight: 1.7, color: 'var(--color-text-body)', paddingLeft: 26 }}>
              <Markdown source={md} />
            </div>
          </>
        )}
        {!ask.busy && ask.q && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingLeft: 26 }}>
            <Button variant="secondary" size="sm" icon={<ChatCircleText size={13} />} onClick={() => void toChat()}>Continue in Chat</Button>
            {r && <Button variant="ghost" size="sm" icon={<Copy size={13} />} onClick={() => void copyText(r.answer)}>Copy</Button>}
          </div>
        )}
        {chatErr && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)', paddingLeft: 26 }}>{chatErr}</div>}
      </div>
    </section>
  );
}

const citeOf = (s: Pick<MemoryAskSource, 'project' | 'thread' | 'from' | 'to'>): MemoryCite => ({ project: s.project, thread: s.thread, from: s.from, to: s.to });

// ---- the reader ----

const WHO: Record<MemoryLogEvent['kind'], string> = { user: 'You', assistant: 'Thread', tool_call: 'Tool', tool_result: 'Result' };

function Reader() {
  const b = useMemoryBrowser();
  const active = useMemoryExplore((s) => (s.mode === 'ask' ? s.activeSource : null));
  const scroller = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const [question, setQuestion] = useState('');
  useEffect(() => {
    if (!b.highlight || !scroller.current) return;
    scroller.current.querySelector<HTMLElement>(`[data-ord="${b.highlight.from}"]`)?.scrollIntoView?.({ block: 'center' });
  }, [b.highlight, b.events.length]);
  if (b.selection.kind !== 'log' || !b.thread) return null;
  const project = b.selection.project;
  const info = b.threadInfo?.id === b.thread ? b.threadInfo : b.threads?.find((t) => t.id === b.thread);
  const name = info?.name || b.thread;
  const first = b.events[0]?.ord ?? 0;
  const last = b.events[b.events.length - 1]?.ord ?? 0;
  const projectName = b.projectName ?? project;
  const deleted = projectName.startsWith('Deleted project');
  const chat = !!b.projects?.find((p) => p.id === project)?.chat;
  const cite: MemoryCite = b.highlight ? { project, thread: b.thread, from: b.highlight.from, to: b.highlight.to } : { project, thread: b.thread, from: first || 1, to: last || 1 };
  const date = info ? shortDate(info.firstAt ?? info.createdAt ?? info.lastAt) : '';
  const meta = [projectName, info?.harness, date, b.events.length ? `events ${n(first)}–${n(last)}` : b.loading ? 'Loading…' : 'No events'].filter(Boolean).join(' · ');
  const parentName = b.back ? b.threads?.find((t) => t.id === b.back!.thread)?.name || b.back.thread : null;
  const copy = () => { void copyText(routePath({ view: 'memory', cite })); setCopied(true); setTimeout(() => setCopied(false), 1400); };
  const openThread = () => useNavigation.getState().navigate(chat ? { view: 'chat' } : { view: 'workspace', projectId: project, threadId: info?.parent?.thread ?? b.thread! });
  const askThread = () => {
    const q = question.trim();
    if (!q) return;
    setQuestion('');
    useMemoryExplore.getState().setQuery(q);
    void useMemoryExplore.getState().askNow(q, { project, thread: b.thread!, name });
  };
  return (
    <section data-testid="memory-reader" aria-label="Reader" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ flexShrink: 0, borderBottom: '1px solid var(--color-border)', padding: '14px 40px' }}>
        <div style={{ ...column, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {b.back && parentName && (
            <div style={{ flexBasis: '100%', minWidth: 0, display: 'flex' }}>
              <Button variant="ghost" size="sm" icon={<ArrowBendUpLeft size={13} />} onClick={() => void b.goBack()}>Back to {parentName}</Button>
            </div>
          )}
          {active !== null && <CiteChip n={active} />}
          <div style={{ flex: '1 1 240px', minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: fontVar(16), fontWeight: 600, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</h2>
            <div data-testid="memory-reader-meta" style={{ ...quiet, marginTop: 3 }}>{info?.parent ? 'subagent · ' : ''}{meta}</div>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
            <Button variant="secondary" size="sm" icon={<Copy size={13} />} aria-label="Copy cite" title={routePath({ view: 'memory', cite })} onClick={copy}>{copied ? 'Copied' : 'Copy cite'}</Button>
            {!deleted && <Button variant="secondary" size="sm" icon={<ArrowSquareOut size={13} />} onClick={openThread}>{chat ? 'Open Chat' : 'Open thread'}</Button>}
            <IconButton label="Close the reader" size="sm" icon={<X size={14} />} onClick={() => { useMemoryExplore.setState({ activeSource: null }); b.closeReader(); }} />
          </div>
        </div>
      </div>
      {b.error && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)', padding: '8px 40px' }}>{b.error}</div>}
      <div ref={scroller} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 40px 32px' }}>
        <div style={column}>
          {first > 1 && <MoreButton label={`Show ${READER_STEP} earlier events`} disabled={b.loading} onClick={() => void b.loadOlder(READER_STEP)} />}
          {b.loading && !b.events.length && <div style={{ display: 'flex', justifyContent: 'center', padding: 28 }}><Spinner size={16} /></div>}
          {b.events.map((e, i) => {
            const isLit = (x: MemoryLogEvent | undefined) => !!x && !!b.highlight && x.ord >= b.highlight.from && x.ord <= b.highlight.to;
            // A passage of several events is one tinted block: only its first and last events round and space it.
            return (
              <ReaderEvent key={e.ord} e={e} lit={isLit(e)} litTop={!isLit(b.events[i - 1])} litBottom={!isLit(b.events[i + 1])} dim={!!b.highlight}
                onSubagent={(t) => void b.openSubagent(t, e.ord)} />
            );
          })}
          {b.events.length > 0 && last < b.lastOrd && <MoreButton label={`Show ${READER_STEP} later events`} disabled={b.loading} onClick={() => void b.loadNewer(READER_STEP)} />}
          {b.events.length > 0 && (
            <div style={{ marginTop: 22, display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-lg)', background: 'var(--color-pane)' }}>
              <Sparkle aria-hidden size={14} color="var(--color-text-tertiary)" style={{ flexShrink: 0 }} />
              <input aria-label="Ask about this thread" placeholder="Ask about this thread…" value={question} onChange={(e) => setQuestion(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); askThread(); } }}
                style={{ flex: 1, minWidth: 0, background: 'transparent', border: 'none', outline: 'none', color: 'var(--color-text-primary)', fontSize: fontVar(13) }} />
              <span style={{ ...quiet, flexShrink: 0 }}>answers from this thread only</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function MoreButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="memory-more"
      style={{ display: 'block', width: '100%', height: 30, margin: '6px 0 8px', border: '1px dashed var(--color-border)', borderRadius: 'var(--radius-sm)', background: 'none', color: 'var(--color-text-tertiary)', fontSize: fontVar(12), cursor: disabled ? 'default' : 'pointer' }}>
      {label}
    </button>
  );
}

/** One line of JSON input, for the compact tool call. */
const oneLine = (text: string): string => {
  try { return JSON.stringify(JSON.parse(text)); } catch { return text.replace(/\s+/g, ' '); }
};
const prettyInput = (text: string): string => {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
};

/**
 * One event in the reader: who said it, then the words. The passage is tinted with the accent; the
 * context around it is dimmed. No rail and no inset shadow (lib/noLeftRails.test.ts). Tool calls and
 * results are one line each until opened.
 */
function ReaderEvent({ e, lit, litTop = true, litBottom = true, dim, onSubagent }: { e: MemoryLogEvent; lit: boolean; litTop?: boolean; litBottom?: boolean; dim: boolean; onSubagent: (thread: string) => void }) {
  const tool = e.kind === 'tool_call' || e.kind === 'tool_result';
  const [open, setOpen] = useState(false);
  let body: React.ReactNode;
  if (e.kind === 'assistant') body = <div style={{ fontSize: fontVar(13.5), lineHeight: 1.65, color: 'var(--color-text-body)' }}><Markdown source={e.text} /></div>;
  else if (e.kind === 'user') body = <div style={{ fontSize: fontVar(13.5), lineHeight: 1.65, color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{e.text}</div>;
  else {
    const Icon = e.error ? Warning : e.kind === 'tool_call' ? Wrench : ArrowBendDownLeft;
    const summary = e.kind === 'tool_call' ? oneLine(e.text) : e.text.split('\n').find((l) => l.trim()) ?? '';
    body = (
      <div style={{ minWidth: 0 }}>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="memory-row"
          style={{ display: 'flex', alignItems: 'center', gap: 7, width: '100%', minWidth: 0, padding: '3px 6px', margin: '-3px -6px', border: 'none', borderRadius: 'var(--radius-xs)', background: 'none', cursor: 'pointer', textAlign: 'left', color: e.error ? 'var(--color-status-red)' : 'var(--color-text-secondary)' }}>
          {open ? <CaretDown aria-hidden size={11} style={{ flexShrink: 0 }} /> : <CaretRight aria-hidden size={11} style={{ flexShrink: 0 }} />}
          <Icon aria-hidden size={12} style={{ flexShrink: 0 }} />
          <span style={{ ...mono(11.5, 500), flexShrink: 0 }}>{e.tool ?? KIND_LABEL[e.kind]}</span>
          {!open && <span style={{ ...mono(11.5), color: 'var(--color-text-tertiary)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{summary}</span>}
        </button>
        {open && <pre style={{ margin: '8px 0 0', ...mono(11.5), lineHeight: 1.55, color: e.error ? 'var(--color-status-red)' : 'var(--color-text-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 420, overflowY: 'auto' }}>{e.kind === 'tool_call' ? prettyInput(e.text) : e.text}</pre>}
        {e.subagent && (
          <div style={{ marginTop: 6 }}>
            <Button variant="ghost" size="sm" icon={<ArrowSquareIn size={13} />} onClick={() => onSubagent(e.subagent!)}>Open subagent</Button>
          </div>
        )}
      </div>
    );
  }
  return (
    <div data-testid="memory-event" data-ord={e.ord} data-kind={e.kind} data-lit={lit ? 'true' : undefined} title={`#${e.ord}${e.at ? ` · ${new Date(e.at).toLocaleString()}` : ''}`}
      style={{
        display: 'flex', gap: 14, padding: lit ? `${litTop ? 12 : 8}px 16px ${litBottom ? 12 : 8}px` : tool ? '5px 0' : '9px 0',
        margin: lit ? `${litTop ? 6 : 0}px -16px ${litBottom ? 6 : 0}px` : 0,
        borderTopLeftRadius: lit && litTop ? 'var(--radius-md)' : undefined, borderTopRightRadius: lit && litTop ? 'var(--radius-md)' : undefined,
        borderBottomLeftRadius: lit && litBottom ? 'var(--radius-md)' : undefined, borderBottomRightRadius: lit && litBottom ? 'var(--radius-md)' : undefined,
        background: lit ? 'color-mix(in srgb, var(--color-accent) 11%, transparent)' : undefined,
        opacity: dim && !lit ? 0.6 : 1,
      }}>
      <span style={{ flex: 'none', width: 54, paddingTop: tool ? 1 : 3, ...mono(10.5, 500), letterSpacing: '0.06em', textTransform: 'uppercase', color: lit ? 'var(--color-accent)' : 'var(--color-text-tertiary)' }}>{WHO[e.kind]}</span>
      <div style={{ flex: 1, minWidth: 0 }}>{body}</div>
    </div>
  );
}

// ---- Recently retrieved ----

function Retrievals() {
  const data = useMemory((s) => s.retrievals);
  const err = useMemory((s) => s.retrievalsError);
  return (
    <div data-testid="memory-retrievals" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '28px 40px 40px' }}>
      <div style={column}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <ClockCounterClockwise aria-hidden size={17} color="var(--color-text-tertiary)" />
          <h2 style={{ margin: 0, fontSize: fontVar(16), fontWeight: 600, color: 'var(--color-text-primary)' }}>Recently retrieved</h2>
        </div>
        <div style={{ fontSize: fontVar(13), lineHeight: 1.55, color: 'var(--color-text-secondary)', margin: '6px 0 0' }}>
          What your threads looked up in memory, and what they got. Search or pick a thread on the left to read it here.
        </div>
        {data && (
          <div data-testid="memory-retrievals-week" style={{ ...quiet, fontSize: fontVar(11.5), margin: '14px 0 6px' }}>
            {n(data.week.lookups)} {data.week.lookups === 1 ? 'lookup' : 'lookups'} by {n(data.week.threads)} {data.week.threads === 1 ? 'thread' : 'threads'} this week, {n(data.week.empty)} found nothing
          </div>
        )}
        {err && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)', marginTop: 12 }}>{err}</div>}
        {!data && !err && <div style={{ display: 'flex', justifyContent: 'center', padding: 32 }}><Spinner size={16} /></div>}
        {data && !data.items.length && (
          <div style={{ ...emptyNote, padding: '36px 12px' }}>
            <MagnifyingGlass aria-hidden size={26} style={{ opacity: 0.5 }} />
            <div style={{ marginTop: 8 }}>No lookups yet. When a thread searches or reads memory, it shows here.</div>
          </div>
        )}
        {data && data.items.length > 0 && (
          <div style={{ marginTop: 8, border: '1px solid var(--color-border)', borderRadius: 'var(--radius-lg)', background: 'var(--color-pane)', overflow: 'hidden' }}>
            {data.items.map((r, i) => <RetrievalRow key={r.id} r={r} first={i === 0} />)}
          </div>
        )}
      </div>
    </div>
  );
}

function RetrievalRow({ r, first }: { r: MemoryRetrieval; first: boolean }) {
  const who = r.thread.name ?? 'A thread';
  const empty = r.resultCount === 0;
  const what = r.query
    ? <> searched <span style={{ color: 'var(--color-text-primary)' }}>“{r.query}”</span></>
    : <> read <span style={{ color: 'var(--color-text-primary)' }}>{r.refs[0]?.threadName ?? r.refs[0]?.thread ?? 'memory'}</span></>;
  return (
    <div data-testid="memory-retrieval" style={{
      display: 'flex', flexDirection: 'column', gap: 7, padding: '11px 16px', borderTop: first ? undefined : '1px solid var(--color-border)',
      background: empty ? 'color-mix(in srgb, var(--color-status-red) 6%, transparent)' : undefined,
    }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, minWidth: 0 }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: fontVar(13), lineHeight: 1.5, color: 'var(--color-text-secondary)', wordBreak: 'break-word' }}>
          <span style={{ fontWeight: 600, color: 'var(--color-text-primary)' }}>{who}</span>{what}
          {r.thread.projectName && <span style={{ ...quiet, marginLeft: 8 }}>{r.thread.projectName}</span>}
        </span>
        <span style={{ ...quiet, flexShrink: 0 }} title={new Date(r.at).toLocaleString()}>{dayLabel(r.at) === 'Today' ? clock(r.at) : `${shortDate(r.at)} ${clock(r.at)}`}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {empty ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, height: 22, padding: '0 8px', borderRadius: 'var(--radius-xs)', background: 'color-mix(in srgb, var(--color-status-red) 14%, transparent)', color: 'var(--color-status-red)', fontSize: fontVar(12) }}>
            <Warning aria-hidden size={12} weight="bold" />Found nothing
          </span>
        ) : (
          <>
            {r.refs.map((ref, k) => (
              <button key={k} type="button" onClick={() => void useMemoryBrowser.getState().openPassage({ project: ref.project, thread: ref.thread, from: ref.from, to: ref.to })}
                className="memory-ref" title={`${ref.projectName ?? ref.project} · events ${ref.from}–${ref.to}`}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: 280, height: 24, padding: '0 9px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', background: 'var(--color-elevated)', color: 'var(--color-text-primary)', fontSize: fontVar(12), cursor: 'pointer' }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ref.threadName ?? ref.thread}</span>
                <span style={{ ...mono(10.5), color: 'var(--color-text-tertiary)', flexShrink: 0 }}>#{ref.from === ref.to ? ref.from : `${ref.from}–${ref.to}`}</span>
              </button>
            ))}
            {r.resultCount > r.refs.length && <span style={quiet}>+{n(r.resultCount - r.refs.length)} more</span>}
          </>
        )}
      </div>
    </div>
  );
}
