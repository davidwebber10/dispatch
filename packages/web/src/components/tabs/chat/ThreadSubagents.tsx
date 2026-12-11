import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../../../api/client';
import type { ConvItem, ThreadSubagent, ThreadSubagentList } from '../../../api/types';
import { useIsMobile } from '../../../hooks/useIsMobile';
import { useDictation } from '../../../hooks/useDictation';
import { useSettings } from '../../../stores/settings';
import { itemsFromEvent } from '../../../lib/convFold';
import { fontVar } from '../../../lib/fontSize';
import { Modal } from '../../common/Modal';
import { PillComposer } from '../../composer/PillComposer';
import { RunningPill, ChatThreadsList, ranFor, type ChatThread, type ChatThreadGroups, type ThreadsListSource } from '../../endless/ChatThreads';
import { formatStart } from '../../endless/paneParts';
import { WorkerLightbox, type LightboxContent } from '../../overseer/components/WorkerLightbox';
import { AgentDetailBlock, fmtTokens, fmtModel } from '../../overseer/components/AgentDetailHeader';
import { StopButton } from '../../overseer/components/AutonomyControls';
import { ChatBody, type ChatBodySource } from './ChatBody';
import '../../overseer/tokens.css';

// The tool-call toggle's own chunk (ToolCallsToggleLazy.tsx says why), as the thread window has it.
const ToolCallsButton = lazy(() => import('./ToolCallsToggle').then((m) => ({ default: m.ToolCallsButton })));

/**
 * A thread's subagents in its Pretty view (owner, 2026-12-08: "displayed exactly the same as chat"): Chat's
 * running pill in the float dock, "N subagents" for the N that run now (none run: no pill); a tap opens Chat's list of threads with the subagents as
 * its rows; a row opens Chat's thread window with the subagent's steps and answer.
 *
 * Harness-neutral: everything here reads the one subagent interface of the daemon (GET …/agents: the agents,
 * `support`, and each agent's `can`). No harness name is tested; a harness with no subagents has no list,
 * so no pill.
 */

const RUNNING: ReadonlySet<ThreadSubagent['state']> = new Set(['starting', 'working', 'needs_input']);
export const subagentCount = (n: number) => `${n} subagent${n === 1 ? '' : 's'}`;

/** The list, read while the view is open: often while one runs, rarely when none does. */
export function useThreadSubagents(terminalId: string): ThreadSubagentList | null {
  const [list, setList] = useState<ThreadSubagentList | null>(null);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setList(null);
    const load = async () => {
      let next: ThreadSubagentList | null = null;
      try { next = await api.listSubagents(terminalId); } catch { /* an older daemon, a gone thread: no pill */ }
      if (cancelled) return;
      if (next) setList(next);
      timer = setTimeout(load, next && next.running > 0 ? 4_000 : 20_000);
    };
    void load();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [terminalId]);
  return list;
}

/** The agents a view shows: none when the harness reports no subagents. */
export function listedAgents(list: ThreadSubagentList | null): ThreadSubagent[] {
  return list?.support?.subagents === false ? [] : list?.agents ?? [];
}

/** The pill's count: the subagents that run now (finished, failed, stopped and lost ones do not count). */
export function runningSubagents(agents: ThreadSubagent[]): number {
  return agents.filter((a) => RUNNING.has(a.state)).length;
}

/** A subagent as a row of Chat's list (the same row, another source). */
export function subagentRow(a: ThreadSubagent): ChatThread {
  const live = a.state === 'needs_input' ? 'needs_you' : RUNNING.has(a.state) ? 'working' : a.state === 'failed' || a.state === 'lost' ? 'error' : 'done';
  const startedAt = new Date(a.startedAt ?? Date.now()).toISOString();
  return {
    id: a.id, project: '', label: a.title || 'Subagent', harness: a.harness, state: live, live, startedBy: 'thread', via: null,
    startedAt, lastActivityAt: a.endedAt ? new Date(a.endedAt).toISOString() : null, question: null, structured: true,
  };
}

/** Its groups, newest first inside each, like Chat's. */
export function subagentGroups(agents: ThreadSubagent[]): ChatThreadGroups {
  const g: ChatThreadGroups = { needs: [], running: [], queued: [], finished: [] };
  for (const a of [...agents].sort((x, y) => (y.startedAt ?? 0) - (x.startedAt ?? 0))) {
    const row = subagentRow(a);
    if (row.live === 'needs_you') g.needs.push(row);
    else if (row.live === 'working') g.running.push(row);
    else g.finished.push(row);
  }
  return g;
}

/** The row's second line: its kind and model, then what Chat's rows say of their state. */
export function subagentMeta(a: ThreadSubagent | undefined, now: number): { text: string; color?: string } {
  if (!a) return { text: '' };
  const state = a.state === 'needs_input' ? 'waiting on you'
    : RUNNING.has(a.state) ? (a.startedAt ? ranFor(new Date(a.startedAt).toISOString(), now) : 'working')
    : a.state === 'failed' ? 'stopped with an error'
    : a.state === 'lost' ? 'lost'
    : a.state === 'stopped' ? 'stopped'
    : a.endedAt ? `finished ${formatStart(new Date(a.endedAt).toISOString(), now)}` : 'finished';
  const color = a.state === 'needs_input' ? 'var(--color-status-yellow)' : a.state === 'failed' || a.state === 'lost' ? 'var(--color-status-red)' : undefined;
  return { text: [a.kind, a.model ? fmtModel(a.model) : null, state].filter(Boolean).join(' · '), color };
}

/**
 * The subagent's steps as timeline items. Its frames carry `parent_tool_use_id` (in the thread's own
 * timeline only its tool calls show); here they are its own conversation, so the tag goes and its words
 * show too. Its lifecycle frames are the header's, not rows. The task it was given opens the chat, as a
 * message the main agent sent; its answer closes it when no frame of its own carried it.
 */
export function subagentItems(agent: ThreadSubagent, events: unknown[], seqs?: number[]): ConvItem[] {
  const out: ConvItem[] = [];
  events.forEach((ev, i) => {
    const e = ev as Record<string, unknown> | null;
    if (!e || typeof e !== 'object') return;
    if (e.type === 'system' && e.subtype === 'subagent') return;
    const { parent_tool_use_id: _p, ...own } = e;
    out.push(...itemsFromEvent(own, undefined, seqs?.[i]));
  });
  if (agent.prompt && !out.some((it) => it.kind === 'user')) out.unshift({ kind: 'user', text: agent.prompt, source: 'coordinator' });
  const lastTool = out.map((it) => it.kind).lastIndexOf('tool');
  const answered = out.some((it, i) => it.kind === 'assistant' && i > lastTool && it.text?.trim());
  if (agent.result && !answered && !RUNNING.has(agent.state)) out.push({ kind: 'assistant', text: agent.result });
  if (agent.error && agent.state === 'failed') out.push({ kind: 'result', isError: true, text: agent.error });
  return out;
}

/** One subagent's steps, read while the window is open (often while it runs). */
function useSubagentItems(terminalId: string, agent: ThreadSubagent): { items: ConvItem[]; loaded: boolean } {
  const [state, setState] = useState<{ items: ConvItem[]; loaded: boolean }>({ items: [], loaded: false });
  const agentRef = useRef(agent); agentRef.current = agent;
  const running = RUNNING.has(agent.state);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const page = await api.getSubagentJournal(terminalId, agentRef.current.id);
        if (cancelled) return;
        const own = page.items.filter((it) => {
          const p = it.payload as { type?: string; subtype?: string } | null;
          return !(p?.type === 'system' && p.subtype === 'subagent');
        });
        const fromJournal = own.length > 0;
        const events = fromJournal ? own.map((it) => it.payload) : (page.history ?? []);
        setState({ items: subagentItems(page.agent ?? agentRef.current, events, fromJournal ? own.map((it) => it.seq) : undefined), loaded: true });
      } catch {
        if (!cancelled) setState((s) => ({ items: s.loaded ? s.items : subagentItems(agentRef.current, []), loaded: true }));
      }
      if (!cancelled && running) timer = setTimeout(load, 3_000);
    };
    void load();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [terminalId, agent.id, running, agent.state]);
  return state;
}

/** The message box of a subagent that can take one: the shared composer, text only. The main agent passes it on. */
function SubagentComposer({ terminalId, agent }: { terminalId: string; agent: ThreadSubagent }) {
  const mobile = useIsMobile();
  const [value, setValue] = useState('');
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const valueRef = useRef(value); valueRef.current = value;
  const sttConfigured = useSettings((s) => !!s.sttProvider && !!s.sttModel && !!s.sttSecretName);
  const dictation = useDictation((text) => setValue((v) => (v ? `${v} ${text}` : text)));
  const send = useCallback(async () => {
    const text = valueRef.current.trim();
    if (!text) return false;
    try {
      await api.messageSubagent(terminalId, agent.id, text);
      setValue('');
      setNote({ text: 'Sent to the main agent, which passes it on.' });
      return true;
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : 'The message was not sent.', error: true });
      return false;
    }
  }, [terminalId, agent.id]);
  return (
    <div style={{ flexShrink: 0, borderTop: '1px solid var(--color-border)', background: 'var(--color-pane)', padding: '10px 14px max(10px, env(safe-area-inset-bottom))' }}>
      <div style={{ maxWidth: 768, margin: '0 auto' }}>
        <PillComposer value={value} onChange={setValue} onSend={send} canSend={!!value.trim()} placeholder="Message…"
          dictation={dictation} sttConfigured={sttConfigured} mobile={mobile}
          textareaProps={{ 'aria-label': 'Message the subagent', autoCapitalize: 'off', autoCorrect: 'on', spellCheck: true }} />
        <div style={{ margin: '6px 2px 0', font: `400 ${fontVar(11)} var(--font-sans)`, color: note?.error ? 'var(--color-status-red)' : 'var(--color-text-tertiary)' }}>
          {note?.text ?? 'Goes to the main agent, which passes it on to this subagent.'}
        </div>
      </div>
    </div>
  );
}

/** The window's body: Chat's thread body (ChatBody) over the subagent's steps, and its message box when it can take one. */
function SubagentBody({ terminalId, agent, scope }: { terminalId: string; agent: ThreadSubagent; scope: string }) {
  const { items, loaded } = useSubagentItems(terminalId, agent);
  const source = useMemo<ChatBodySource>(() => ({
    items, busy: RUNNING.has(agent.state), compacting: false, apiRetry: null, connected: loaded, model: agent.model,
  }), [items, agent.state, agent.model, loaded]);
  return (
    <div className="chat-scope" style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, background: 'var(--color-base)' }}>
      <ChatBody scopeId={scope} source={source} relayName="main agent" emptyText="No steps yet." />
      {agent.can?.message && <SubagentComposer terminalId={terminalId} agent={agent} />}
    </div>
  );
}

function firstLine(text: string | undefined, max = 140): string | undefined {
  const line = text?.split('\n').map((l) => l.trim()).find(Boolean);
  if (!line) return undefined;
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** The thread window's content for one subagent: its title block, its controls (from its flags), its body. */
export function subagentWindow(terminalId: string, agent: ThreadSubagent, onClose: () => void, now = Date.now()): LightboxContent {
  const scope = `${terminalId}/agents/${agent.id}`;
  const meta: string[] = [];
  if (agent.tokens) meta.push(`${fmtTokens(agent.tokens)} tokens`);
  if (agent.startedAt) meta.push(ranFor(new Date(agent.startedAt).toISOString(), agent.endedAt ?? now));
  if (agent.model) meta.push(fmtModel(agent.model));
  if (agent.steps) meta.push(`${agent.steps} step${agent.steps === 1 ? '' : 's'}`);
  return {
    detail: (nameSize) => <AgentDetailBlock name={agent.title || 'Subagent'} summary={firstLine(agent.prompt)} meta={meta.map((m) => <span key={m}>{m}</span>)} nameSize={nameSize} />,
    actions: (
      <>
        <Suspense fallback={null}><ToolCallsButton threadId={scope} style={{ borderColor: 'var(--border)', color: 'var(--ts)' }} /></Suspense>
        {agent.can?.stop && <StopButton terminalId={terminalId} scheme="scoped" title="Stop this subagent" onStop={() => api.stopSubagent(terminalId, agent.id)} />}
      </>
    ),
    body: <SubagentBody key={agent.id} terminalId={terminalId} agent={agent} scope={scope} />,
    onClose,
  };
}

// The list's height limit. Desktop: the card (its padding and title row take about 80px) ends near 70% of
// the screen. Phone: the sheet's own limit, the screen less its dimmed strip (48px), its header and padding.
const LIST_MAX_DESKTOP = 'calc(70vh - 80px)';
const LIST_MAX_PHONE = 'calc(100dvh - 150px - env(safe-area-inset-top) - env(safe-area-inset-bottom))';

/**
 * The float dock's pill, the list it opens and the window a row opens, for one thread. The pill shows
 * only while a subagent runs; nothing at all when the thread has no subagents (or its harness reports none).
 */
export function ThreadSubagentsPill({ terminalId, list }: { terminalId: string; list: ThreadSubagentList | null }) {
  const [listOpen, setListOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const agents = useMemo(() => listedAgents(list), [list]);
  const byId = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const source = useMemo<ThreadsListSource>(() => ({
    groups: subagentGroups(agents),
    open: (t) => setOpenId(t.id),
    meta: (t, now) => subagentMeta(byId.get(t.id), now),
    finishedHeading: 'Finished',
    emptyText: 'This thread has no subagents.',
    activeFirst: { idleText: 'No subagents running' },
  }), [agents, byId]);
  const mobile = useIsMobile();
  const open = openId ? byId.get(openId) : undefined;
  if (agents.length === 0) return null;
  // Like Chat's "N threads": only the subagents that run now. RunningPill draws nothing at 0; an open list
  // or window stays (the last one can end while the person reads it).
  const running = runningSubagents(agents);
  return (
    <>
      <RunningPill testId="subagents-pill" count={running} label={subagentCount} onOpen={() => setListOpen(true)} />
      <Modal open={listOpen} onClose={() => setListOpen(false)} title="Subagents" sheet>
        {/* The body scrolls, the title stays: the list never grows past the screen (owner, 2026-12-10). */}
        <div data-testid="subagents-list-body" style={{ maxHeight: mobile ? LIST_MAX_PHONE : LIST_MAX_DESKTOP, overflowY: 'auto', overscrollBehavior: 'contain', margin: '0 -8px', padding: '0 8px' }}>
          <ChatThreadsList source={source} onNavigate={() => setListOpen(false)} />
        </div>
      </Modal>
      {/* Out of the float dock: its stacking order must not hold the window under the composer. */}
      {open && createPortal(
        <div className="overseer-root">
          <WorkerLightbox content={subagentWindow(terminalId, open, () => setOpenId(null))} />
        </div>,
        document.body,
      )}
    </>
  );
}
