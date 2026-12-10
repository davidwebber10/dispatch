import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowBendDownLeft, ArrowBendUpLeft, ArrowLeft, ArrowSquareIn, CaretDown, CaretUp, ChatCircleText, PaperPlaneRight, Robot, Scissors, Wrench, Warning, Brain, ArrowSquareOut } from '@phosphor-icons/react';
import type { MemoryLogEvent, MemoryLogThread, MemoryLogProject, MemoryLogKind } from '../../api/types';
import { useMemoryBrowser, KIND_LABEL, type KindFilter } from '../../stores/memoryBrowser';
import { useEndless } from '../../stores/endless';
import { useNavigation } from '../../stores/navigation';
import { Select } from '../common/Select';
import { Markdown } from '../Markdown';
import { SearchInput, FilterSegments, EmptyState, fieldInput, noteText } from '../settings/ui';
import { fontVar } from '../../lib/fontSize';
import { Button } from '../ui/Button';
import { IconButton } from '../ui/IconButton';

/**
 * The memory browser and "Ask your memory" (docs/superpowers/specs/2026-11-17-memory-design.md, 5.2
 * and 5.5). The browser reads the event log as it is: projects that have a log, a project's threads,
 * and a thread's events in order. "Ask your memory" sends the question to Chat, which answers with the
 * memory read tools and cites `[project · thread · #from–#to]`; a cite opens this browser at the range.
 */

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const whenTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const n = (v: number) => v.toLocaleString('en-US');
const plural = (v: number, one: string, many: string) => `${n(v)} ${v === 1 ? one : many}`;

/** Bytes in the human form: B under 1 KB, else KB, MB or GB with one decimal. */
export function formatBytes(bytes: number): string {
  if (!(bytes >= 1024)) return `${Math.max(0, Math.round(bytes || 0))} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return `${v.toFixed(1)} ${units[u]}`;
}

/**
 * A line of facts, joined by " · ". Each fact stays whole; the line wraps between facts, so it stays
 * clean in a narrow column, on a phone, and at the largest text size.
 */
function Facts({ items, testId, style }: { items: (string | false | null | undefined)[]; testId?: string; style?: React.CSSProperties }) {
  const shown = items.filter((x): x is string => !!x);
  return (
    <span data-testid={testId} style={{ display: 'block', font: `400 ${fontVar(10.5)}/1.5 var(--font-mono)`, color: 'var(--color-text-tertiary)', minWidth: 0, ...style }}>
      {shown.map((x, k) => (
        <span key={k}>{k > 0 ? ' · ' : ''}<span style={{ whiteSpace: 'nowrap' }}>{x}</span></span>
      ))}
    </span>
  );
}

/** Where a log is kept: its size on disk, or, for Chat's own conversation, Chat itself (memory keeps no copy). */
const sizeFact = (p: MemoryLogProject, long = false) => (p.chat ? (long ? 'in Chat, no extra file' : 'in Chat') : formatBytes(p.bytes ?? 0));
const sinceFact = (p: MemoryLogProject) => { const d = p.oldest ?? p.since; return d ? `since ${when(d)}` : null; };

/**
 * The size readout of one log (the open project's header, and the phone's past-threads box): where it
 * is kept and how big, its events, its oldest event, and the share of its text that is tool results.
 */
export function LogSizeLine({ project, style }: { project: MemoryLogProject; style?: React.CSSProperties }) {
  const share = Math.round(Math.max(0, Math.min(1, project.toolResultShare ?? 0)) * 100);
  return (
    <Facts testId="memory-log-size" style={style} items={[
      sizeFact(project, true), plural(project.events, 'event', 'events'), sinceFact(project), project.events > 0 && `${share}% tool results`,
    ]} />
  );
}

/** A tool result longer than this shows collapsed, with "Show all". */
export const COLLAPSE_CHARS = 1200;
const COLLAPSE_LINES = 14;

const KIND_ICON: Record<MemoryLogKind, typeof Robot> = { user: ChatCircleText, assistant: Robot, tool_call: Wrench, tool_result: ArrowBendDownLeft };
const KIND_FILTERS: { key: KindFilter; label: string }[] = [
  { key: 'all', label: 'All' }, { key: 'user', label: 'You' }, { key: 'assistant', label: 'Agent' },
  { key: 'tool_call', label: 'Tool calls' }, { key: 'tool_result', label: 'Tool results' },
];
const mono: React.CSSProperties = { margin: 0, font: `400 ${fontVar(11.5)}/1.55 var(--font-mono)`, color: 'var(--color-text-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' };

// ---- Ask your memory ----

/**
 * The question goes to Chat (owner, 2026-12-03: "chat with memory taking you to the chat tab"). The
 * message says that it asks memory and which projects, so Chat reaches for the memory tools; a project
 * filter also names the project for the turn, as Chat's own project picker does.
 */
export function askText(question: string, projectName: string | null, chat = false): string {
  return `Ask my memory (${chat ? 'Chat' : projectName ? `project ${projectName}` : 'all projects'}): ${question.trim()}`;
}

/**
 * Send a memory question to Chat and open Chat (MemoryAsk, and the Memory tab's "Continue in Chat").
 * Throws Chat's error in words: a 503 means Chat is not running.
 */
export async function sendToChat(question: string, project: MemoryLogProject | null): Promise<void> {
  // A deleted project, or Chat's own conversation, is not a Chat project: its name goes in the words only.
  const live = project && !project.chat && !project.name.startsWith('Deleted project') ? project.id : null;
  try {
    // `purpose: 'memory'`: the turn runs as any Chat turn, and Analytics names its usage "Memory questions".
    await useEndless.getState().send(askText(question, project?.name ?? null, !!project?.chat), live, [], [], { purpose: 'memory' });
  } catch (e) {
    throw new Error(e instanceof Error && /503/.test(e.message) ? 'Chat is not running, so it cannot answer. Turn Chat on, then ask again.' : e instanceof Error ? e.message : String(e));
  }
  useNavigation.getState().navigate({ view: 'chat' });
}

export function MemoryAsk({ compact = false }: { compact?: boolean }) {
  const projects = useMemoryBrowser((s) => s.projects);
  const [text, setText] = useState('');
  const [project, setProject] = useState('all');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const chosen = projects?.find((p) => p.id === project) ?? null;
  const send = async () => {
    const q = text.trim();
    if (!q || busy) return;
    setBusy(true);
    setErr('');
    try {
      await sendToChat(q, chosen);
      setText('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };
  return (
    <div data-testid="memory-ask" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: compact ? 'wrap' : 'nowrap' }}>
        {!compact && <Brain aria-hidden size={16} color="var(--color-accent)" style={{ flexShrink: 0 }} />}
        <input aria-label="Ask your memory" value={text} placeholder="Ask your memory…" onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
          style={{ ...fieldInput, flex: compact ? '1 1 100%' : 1, minWidth: 160, height: 34, fontSize: fontVar(13) }} />
        <Select ariaLabel="Projects to ask" value={project} onChange={setProject} style={compact ? { flex: 1, minWidth: 0 } : { width: 170 }}
          options={[{ value: 'all', label: 'All projects' }, ...(projects ?? []).map((p) => ({ value: p.id, label: p.name }))]} />
        <IconButton label="Ask in Chat" icon={<PaperPlaneRight size={15} />} disabled={!text.trim() || busy} onClick={() => void send()} />
      </div>
      <div style={{ ...noteText, paddingLeft: compact ? 0 : 24 }}>Opens Chat. Chat searches memory, reads only, and links each fact to the events below.</div>
      {err && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)', paddingLeft: compact ? 0 : 24 }}>{err}</div>}
    </div>
  );
}

// ---- projects (the left column) ----

export function LogProjectList({ selected, onSelect }: { selected: string | null; onSelect: (id: string) => void }) {
  const projects = useMemoryBrowser((s) => s.projects);
  if (!projects) return null;
  if (!projects.length) return <div style={{ ...noteText, padding: '0 8px 8px' }}>No log yet. Threads go into the log when they settle.</div>;
  return (
    <>
      {projects.map((p) => <LogProjectRow key={p.id} p={p} on={p.id === selected} onSelect={onSelect} />)}
    </>
  );
}

function LogProjectRow({ p, on, onSelect }: { p: MemoryLogProject; on: boolean; onSelect: (id: string) => void }) {
  return (
    <button type="button" data-testid={`log-project-${p.id}`} onClick={() => onSelect(p.id)} aria-current={on ? 'page' : undefined}
      style={{
        display: 'flex', flexDirection: 'column', gap: 1, width: '100%', padding: '6px 8px', marginBottom: 1, borderRadius: 'var(--radius-sm)',
        border: 'none', cursor: 'pointer', textAlign: 'left', opacity: p.remembered ? 1 : 0.6,
        background: on ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : 'transparent',
      }}>
      <span style={{ fontSize: fontVar(12.5), fontWeight: on ? 500 : 400, color: on ? 'var(--color-text-primary)' : 'var(--color-text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>{p.name}</span>
      <Facts items={[plural(p.threads, 'thread', 'threads'), `${n(p.events)} ev`, sizeFact(p), sinceFact(p)]} />
    </button>
  );
}

// ---- threads of one log ----

export function ThreadList() {
  const threads = useMemoryBrowser((s) => s.threads);
  const thread = useMemoryBrowser((s) => s.thread);
  const query = useMemoryBrowser((s) => s.query);
  const hits = useMemoryBrowser((s) => s.hits);
  const subagents = useMemoryBrowser((s) => s.subagentThreads);
  const [q, setQ] = useState(query);
  useEffect(() => { setQ(query); }, [query]);
  useEffect(() => {
    if (q === useMemoryBrowser.getState().query) return;
    const t = setTimeout(() => void useMemoryBrowser.getState().search(q), 250);
    return () => clearTimeout(t);
  }, [q]);
  const b = useMemoryBrowser.getState();
  return (
    <div data-testid="memory-threads" style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
      <div style={{ padding: '10px 10px 8px', borderBottom: '1px solid var(--color-border)' }}>
        <SearchInput value={q} onChange={setQ} placeholder="Search this project's log" />
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '6px 6px 12px' }}>
        {hits ? (
          hits.length === 0 ? <div style={{ ...noteText, padding: 8 }}>Nothing found.</div>
            : hits.map((h) => {
              const Icon = KIND_ICON[h.kind];
              return (
                <button key={h.seq} type="button" data-testid="memory-hit" onClick={() => void b.selectThread(h.thread, { from: h.ord, to: h.ord })}
                  style={{ display: 'flex', flexDirection: 'column', gap: 3, width: '100%', padding: '7px 8px', border: 'none', borderRadius: 'var(--radius-sm)', background: 'transparent', cursor: 'pointer', textAlign: 'left' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: fontVar(11.5), color: 'var(--color-text-muted)', minWidth: 0 }}>
                    <Icon aria-hidden size={12} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.threadName}</span>
                    <span style={{ font: `400 ${fontVar(10.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)', flexShrink: 0 }}>#{h.ord}</span>
                  </span>
                  <span style={{ fontSize: fontVar(12), lineHeight: 1.45, color: 'var(--color-text-body)' }}><Snippet text={h.snippet} /></span>
                </button>
              );
            })
        ) : threads === null ? <div style={{ ...noteText, padding: 8 }}>Loading…</div>
          : threads.length === 0 ? <div style={{ ...noteText, padding: 8 }}>This log has no threads.</div>
            : threads.map((t) => <ThreadRow key={t.id} t={t} on={t.id === thread} />)}
        {!hits && threads !== null && subagents > 0 && (
          <div data-testid="memory-subagent-count" style={{ ...noteText, padding: '8px 8px 0' }}>
            {plural(subagents, 'subagent thread', 'subagent threads')} not listed. Open one from the tool call that started it.
          </div>
        )}
      </div>
    </div>
  );
}

/** The daemon marks matches with \u0002 … \u0003 (db/memory.ts). */
function Snippet({ text }: { text: string }) {
  const parts = text.split(/(\u0002[^\u0003]*\u0003)/g);
  return <>{parts.map((p, k) => (p.startsWith('\u0002') ? <mark key={k}>{p.slice(1, -1)}</mark> : <span key={k}>{p}</span>))}</>;
}

function ThreadRow({ t, on }: { t: MemoryLogThread; on: boolean }) {
  const first = t.firstAt ?? t.createdAt;
  return (
    <button type="button" data-testid={`memory-thread-${t.id}`} aria-current={on ? 'true' : undefined} onClick={() => void useMemoryBrowser.getState().selectThread(t.id)}
      style={{
        display: 'flex', flexDirection: 'column', gap: 2, width: '100%', padding: '7px 8px', marginBottom: 1, border: 'none', borderRadius: 'var(--radius-sm)', cursor: 'pointer', textAlign: 'left',
        background: on ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : 'transparent',
      }}>
      <span style={{ fontSize: fontVar(12.5), fontWeight: on ? 500 : 400, color: on ? 'var(--color-text-primary)' : 'var(--color-text-body)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>{t.name || t.id}</span>
      <span style={{ font: `400 ${fontVar(10.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}>
        {t.harness} · {when(first)}{t.lastAt && when(t.lastAt) !== when(first) ? `–${when(t.lastAt)}` : ''} · {plural(t.events, 'event', 'events')}
      </span>
    </button>
  );
}

// ---- events of one thread ----

export function EventPane({ onBack }: { onBack?: () => void }) {
  const thread = useMemoryBrowser((s) => s.thread);
  const threads = useMemoryBrowser((s) => s.threads);
  const threadInfo = useMemoryBrowser((s) => s.threadInfo);
  const back = useMemoryBrowser((s) => s.back);
  const projects = useMemoryBrowser((s) => s.projects);
  const selection = useMemoryBrowser((s) => s.selection);
  const events = useMemoryBrowser((s) => s.events);
  const lastOrd = useMemoryBrowser((s) => s.lastOrd);
  const highlight = useMemoryBrowser((s) => s.highlight);
  const kinds = useMemoryBrowser((s) => s.kinds);
  const loading = useMemoryBrowser((s) => s.loading);
  const scroller = useRef<HTMLDivElement>(null);
  const info = threads?.find((t) => t.id === thread) ?? (threadInfo?.id === thread ? threadInfo : undefined);
  const parentName = back ? threads?.find((t) => t.id === back.thread)?.name || back.thread : null;
  const logProject = selection.kind === 'log' ? projects?.find((p) => p.id === selection.project) : undefined;
  const shown = useMemo(() => (kinds === 'all' ? events : events.filter((e) => e.kind === kinds)), [events, kinds]);
  // A cite: bring the first highlighted event into view once it is loaded.
  useEffect(() => {
    if (!highlight || !scroller.current) return;
    const el = scroller.current.querySelector<HTMLElement>(`[data-ord="${highlight.from}"]`);
    el?.scrollIntoView?.({ block: 'start' });
  }, [highlight, events.length]);
  if (!thread) return <div style={{ padding: 22 }}><EmptyState>Pick a thread to read its events, word for word.</EmptyState></div>;
  const b = useMemoryBrowser.getState();
  const first = events[0]?.ord ?? 1;
  const last = events[events.length - 1]?.ord ?? 0;
  return (
    <div data-testid="memory-events" style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', borderBottom: '1px solid var(--color-border)', flexWrap: 'wrap' }}>
        {back && parentName && (
          <div style={{ flexBasis: '100%', minWidth: 0, display: 'flex' }}>
            <Button variant="ghost" size="sm" icon={<ArrowBendUpLeft size={13} />} title={`Back to ${parentName}`} style={{ maxWidth: '100%' }}
              onClick={() => void b.goBack()}>
              <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Back to {parentName}</span>
            </Button>
          </div>
        )}
        {onBack && (
          <IconButton label="Back to the threads" icon={<ArrowLeft size={14} />} onClick={onBack} />
        )}
        <div style={{ flex: 1, minWidth: 140, display: 'flex', flexDirection: 'column' }}>
          <span style={{ fontSize: fontVar(13), fontWeight: 600, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{info?.name ?? thread}</span>
          <span style={{ font: `400 ${fontVar(10.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>
            {info?.parent ? 'subagent · ' : ''}{info ? `${info.harness} · ` : ''}{events.length ? `#${first}–#${last} of ${n(lastOrd)}` : loading ? 'Loading…' : 'No events'}
          </span>
        </div>
        <FilterSegments options={KIND_FILTERS} active={kinds} onSelect={(k) => b.setKinds(k as KindFilter)} />
        {selection.kind === 'log' && <OpenThreadLink project={selection.project} thread={info?.parent?.thread ?? thread} chat={!!logProject?.chat} />}
      </div>
      <div ref={scroller} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 14px 40px' }}>
        {first > 1 && events.length > 0 && (
          <PageButton label="Older events" icon="up" disabled={loading} onClick={() => void b.loadOlder()} />
        )}
        {shown.length === 0 && events.length > 0 && <div style={{ ...noteText, padding: 8 }}>No {KIND_FILTERS.find((k) => k.key === kinds)?.label.toLowerCase()} in the events shown.</div>}
        {shown.map((e) => <EventRow key={e.ord} e={e} lit={!!highlight && e.ord >= highlight.from && e.ord <= highlight.to} onSubagent={(t) => void b.openSubagent(t, e.ord)} />)}
        {last < lastOrd && events.length > 0 && (
          <PageButton label="Newer events" icon="down" disabled={loading} onClick={() => void b.loadNewer()} />
        )}
      </div>
    </div>
  );
}

function PageButton({ label, icon, disabled, onClick }: { label: string; icon: 'up' | 'down'; disabled: boolean; onClick: () => void }) {
  const Icon = icon === 'up' ? CaretUp : CaretDown;
  return (
    <div style={{ display: 'flex', justifyContent: 'center', padding: '6px 0' }}>
      <Button variant="ghost" size="sm" icon={<Icon size={12} />} onClick={onClick} disabled={disabled}>{label}</Button>
    </div>
  );
}

/** The input of a tool call, as indented JSON when it is JSON. */
const prettyInput = (text: string): string => {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
};

export function EventRow({ e, lit, onSubagent }: { e: MemoryLogEvent; lit: boolean; onSubagent?: (thread: string) => void }) {
  const Icon = KIND_ICON[e.kind];
  const long = e.kind === 'tool_result' && (e.text.length > COLLAPSE_CHARS || e.text.split('\n').length > COLLAPSE_LINES);
  const [open, setOpen] = useState(!long);
  const label = e.kind === 'tool_call' || e.kind === 'tool_result' ? `${KIND_LABEL[e.kind]}${e.tool ? ` · ${e.tool}` : ''}` : KIND_LABEL[e.kind];
  let body: React.ReactNode;
  if (e.kind === 'assistant') body = <div style={{ fontSize: fontVar(13), color: 'var(--color-text-body)' }}><Markdown source={e.text} /></div>;
  else if (e.kind === 'user') body = <div style={{ fontSize: fontVar(13), lineHeight: 1.55, color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{e.text}</div>;
  else if (e.kind === 'tool_call') {
    body = (
      <>
        <pre style={mono}>{prettyInput(e.text)}</pre>
        {/* This call started a subagent: its turns are a thread of their own, in the same project's log. */}
        {e.subagent && onSubagent && (
          <div style={{ marginTop: 6 }}>
            <Button variant="ghost" size="sm" icon={<ArrowSquareIn size={13} />} onClick={() => onSubagent(e.subagent!)}>Open subagent</Button>
          </div>
        )}
      </>
    );
  }
  else {
    const text = open ? e.text : e.text.split('\n').slice(0, COLLAPSE_LINES).join('\n').slice(0, COLLAPSE_CHARS);
    body = (
      <>
        <pre style={{ ...mono, color: e.error ? 'var(--color-status-red)' : mono.color }}>{text}{!open ? '…' : ''}</pre>
        {long && (
          <div style={{ marginTop: 4 }}>
            <Button variant="ghost" size="sm" onClick={() => setOpen(!open)}>{open ? 'Show less' : `Show all (${n(e.text.length)} characters)`}</Button>
          </div>
        )}
      </>
    );
  }
  return (
    <div data-testid="memory-event" data-ord={e.ord} data-kind={e.kind} data-lit={lit ? 'true' : undefined}
      style={{
        display: 'flex', flexWrap: 'wrap', gap: '4px 10px', padding: '8px 10px', marginBottom: 4, borderRadius: 'var(--radius-sm)',
        boxShadow: lit ? 'inset 0 0 0 1px color-mix(in srgb, var(--color-accent) 55%, transparent)' : undefined,
        background: lit ? 'color-mix(in srgb, var(--color-accent) 9%, transparent)' : e.kind === 'user' ? 'var(--color-pane)' : 'transparent',
      }}>
      {/* On a narrow pane (the phone) the label goes above the text. */}
      <div style={{ flex: '0 0 140px', display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: fontVar(11.5), fontWeight: 500, color: e.error ? 'var(--color-status-red)' : 'var(--color-text-muted)', minWidth: 0 }}>
          {e.error ? <Warning aria-hidden size={12} style={{ flexShrink: 0 }} /> : <Icon aria-hidden size={12} style={{ flexShrink: 0 }} />}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={label}>{label}</span>
        </span>
        <span style={{ font: `400 ${fontVar(10.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>#{e.ord}{e.at ? ` · ${whenTime(e.at)}` : ''}</span>
        {e.cut > 0 && (
          <span data-testid="memory-cut" title="The log keeps the start and the end of a very long event." style={{ display: 'inline-flex', alignItems: 'center', gap: 4, font: `400 ${fontVar(10)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>
            <Scissors aria-hidden size={11} />cut {n(e.cut)}
          </span>
        )}
      </div>
      <div style={{ flex: '1 1 260px', minWidth: 0 }}>{body}</div>
    </div>
  );
}

/**
 * Open the thread itself, when it still exists (a deleted thread keeps its log only): in the workspace,
 * or, for Chat's own conversation, Chat. A subagent's thread opens the thread that ran it.
 */
export function OpenThreadLink({ project, thread, chat = false }: { project: string; thread: string; chat?: boolean }) {
  return (
    <IconButton label={chat ? 'Open Chat' : 'Open the thread'} icon={<ArrowSquareOut size={14} />}
      onClick={() => useNavigation.getState().navigate(chat ? { view: 'chat' } : { view: 'workspace', projectId: project, threadId: thread })} />
  );
}
