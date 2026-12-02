import { useLayoutEffect, useRef, useState } from 'react';
import { Check, Clock, PencilSimple, Play, Stop, Warning, X } from '@phosphor-icons/react';
import { approvePrompt, shareApi, shareErrorText, turnRuns, type SharePendingPrompt, type ShareQueuedPrompt, type ThreadShares } from '../../api/share';
import { queuedPrompts, useLiveShares, useShares } from '../../stores/shares';
import { useShareSocket } from '../../hooks/useShareSocket';
import { useFeature } from '../../lib/profile';
import { fontVar } from '../../lib/fontSize';
import { revealText } from '../../lib/revealText';
import { viewerColor, viewerInitials } from '../../lib/shareViewers';
import { DANGER_LABEL, toolsSummary, withoutDanger } from '../../lib/shareTools';
import { Button } from '../ui';
import { useViewerColors } from './useViewerColor';

/**
 * A viewer's message on its way to the agent (owner decision 2026-12-01, "the look of A but B"): one
 * card per message, in the owner's chat at the bottom of the timeline, where the message will land
 * (a Pretty thread), or in a stack right above the terminal (a CLI thread, which has no timeline).
 *
 * The states, oldest first: "Running" (the viewer's turn holds the thread now), "Waits for you" (the
 * owner must approve; Edit / Decline too), "Approved · waits for the thread" (let in, waits for the
 * thread to end its turn). When the message goes in, its card goes and the viewer's normal message in
 * the transcript takes its place. A draft that a viewer types never shows here.
 *
 * The text shows in full (security review M5): each hidden character as a ⟨U+…⟩ marker, each run of
 * empty lines as one marker, the count of characters and lines, and a warning when the link gives
 * the viewers a full-control tool. A long text is clamped to 6 lines with "More".
 */

type Card =
  | { kind: 'running'; key: string; name: string; vid: string | null }
  | { kind: 'waiting'; key: string; p: SharePendingPrompt }
  | { kind: 'queued'; key: string; p: ShareQueuedPrompt };

/** The cards of a thread, oldest first: the running turn, then the waiting and approved messages by time. */
function cardsOf(t: ThreadShares): Card[] {
  const s = t.interact;
  if (!s) return [];
  const out: Card[] = [];
  if (turnRuns(s) && s.viewerTurn) {
    const name = s.viewerTurn.name;
    out.push({ kind: 'running', key: 'running', name, vid: s.viewers.find((v) => v.name === name)?.vid ?? null });
  }
  const rest = [
    ...s.pending.map((p) => ({ kind: 'waiting' as const, key: p.pid, p })),
    ...queuedPrompts(t).map((p) => ({ kind: 'queued' as const, key: p.pid, p })),
  ].sort((a, b) => a.p.at - b.p.at);
  return [...out, ...rest];
}

/** A card shows for this thread now (the caller keeps a timeline row for them only then). */
export function useHasSharePrompts(terminalId: string): boolean {
  const allowed = useFeature('share');
  const shares = useLiveShares(allowed ? terminalId : null);
  return allowed && cardsOf(shares).length > 0;
}

const plural = (n: number, one: string) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;
const note: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: fontVar(12), lineHeight: 1.4, color: 'var(--color-text-secondary)' };
const marker: React.CSSProperties = {
  font: `500 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-status-red)', background: 'color-mix(in srgb, var(--color-status-red) 12%, transparent)',
  borderRadius: 'var(--radius-xs)', padding: '0 3px', margin: '0 1px', whiteSpace: 'nowrap',
};
const CLAMP_LINES = 6;
/** The body of the Running card. The share bar keeps VIEWER_TURN_NOTICE (your message waits) beside the composer. */
export const RUNNING_TEXT = 'Their message runs now, with the link\'s tools. Stop ends the turn.';

/** The text, all of it in the page, clamped to 6 lines until "More". */
function PromptText({ text, length, name }: { text: string; length?: number; name: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  const shown = revealText(text);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && !open) setOver(el.scrollHeight - el.clientHeight > 1);
  }, [text, open]);
  const clamped = over && !open;
  return (
    <>
      <div ref={box} data-testid="share-prompt-text" aria-label={`Message from ${name}`}
        style={{
          fontSize: fontVar(13.5), lineHeight: 1.5, color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere',
          maxHeight: open ? 'none' : `calc(1.5em * ${CLAMP_LINES})`, overflow: 'hidden',
          ...(clamped ? { WebkitMaskImage: 'linear-gradient(to bottom, black calc(100% - 1.5em), transparent)', maskImage: 'linear-gradient(to bottom, black calc(100% - 1.5em), transparent)' } : {}),
        }}>
        {shown.parts.map((part, i) => part.kind === 'text' ? part.text
          : part.kind === 'hidden' ? <span key={i} data-testid="share-hidden-char" title="Hidden character" style={marker}>⟨{part.code}⟩</span>
            : <span key={i} data-testid="share-blank-run" style={{ ...marker, color: 'var(--color-text-secondary)', background: 'var(--color-hover)' }}>⟨{plural(part.count, 'empty line')}⟩</span>)}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px' }}>
        {over && (
          <button type="button" onClick={() => setOpen((o) => !o)}
            style={{ padding: 0, border: 0, background: 'none', cursor: 'pointer', font: `500 ${fontVar(12)} var(--font-sans)`, color: 'var(--color-accent)' }}>
            {open ? 'Less' : 'More'}
          </button>
        )}
        <span data-testid="share-prompt-count" style={{ ...note, color: 'var(--color-text-tertiary)' }}>{plural(length ?? text.length, 'character')} · {plural(shown.lines, 'line')}</span>
      </div>
      {shown.hidden > 0 && (
        <span data-testid="share-prompt-hidden" style={{ ...note, alignItems: 'flex-start', color: 'var(--color-status-red)' }}>
          <Warning size={14} weight="bold" style={{ flexShrink: 0, marginTop: 1 }} />
          {`${plural(shown.hidden, 'hidden character')} shown as ⟨U+…⟩. The agent reads them.`}
        </span>
      )}
    </>
  );
}

const STATE: Record<Card['kind'], { color: string; icon: React.ReactNode }> = {
  running: { color: 'var(--color-status-green)', icon: <Play size={12} weight="fill" /> },
  waiting: { color: 'var(--color-status-yellow)', icon: <Clock size={12} weight="bold" /> },
  queued: { color: 'var(--color-status-blue)', icon: <Clock size={12} weight="bold" /> },
};

function Header({ name, color, kind, label }: { name: string; color: string; kind: Card['kind']; label: string }) {
  const st = STATE[kind];
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <span aria-hidden data-testid="share-prompt-avatar"
        style={{ width: 22, height: 22, flexShrink: 0, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: color, color: 'var(--color-on-accent)', font: `600 ${fontVar(9.5)} var(--font-sans)` }}>
        {viewerInitials(name)}
      </span>
      <span data-testid="share-prompt-name" style={{ color, fontWeight: 600, fontSize: fontVar(13), minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
      <span data-testid="share-prompt-state-label" style={{ marginLeft: 'auto', flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: fontVar(12), color: st.color }}>
        {st.icon}<span data-testid="share-prompt-state">{label}</span>
      </span>
    </div>
  );
}

const cardStyle: React.CSSProperties = {
  border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', background: 'var(--color-elevated)',
  padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0,
};

export function SharePromptCards({ terminalId, stack = false }: { terminalId: string; /** A CLI thread: a stack above the terminal, not a timeline row. */ stack?: boolean }) {
  const allowed = useFeature('share');
  const shares = useLiveShares(allowed ? terminalId : null);
  const socket = useShareSocket(allowed ? terminalId : null);
  const roomColors = useViewerColors(socket?.subscribe);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ pid: string; text: string } | null>(null);
  const share = shares.interact;
  const list = allowed ? cardsOf(shares) : [];
  if (!share || list.length === 0) return null;

  const colorOf = (vid: string | null, name: string) => (vid && roomColors[vid]) || viewerColor({ vid: vid ?? name, name });

  const run = async (key: string, work: () => Promise<unknown>, after?: () => void) => {
    setBusy(key); setError(null);
    try { await work(); after?.(); }
    catch (e) { setError(shareErrorText(e)); void useShares.getState().loadThread(terminalId); }
    finally { setBusy(null); }
  };
  const dropPending = (pid: string) => {
    const now = useShares.getState().live[terminalId]?.interact;
    if (now) useShares.getState().put(terminalId, 'interact', { ...now, pending: now.pending.filter((x) => x.pid !== pid) });
  };
  const approve = (p: SharePendingPrompt, text?: string) => run(p.pid, () => approvePrompt(share.id, p.pid, text), () => { dropPending(p.pid); setEditing(null); });
  const decline = (p: SharePendingPrompt) => run(p.pid, () => shareApi.declineSharePrompt(share.id, p.pid), () => dropPending(p.pid));
  const stopTurn = () => run('running', () => shareApi.stopViewerTurn(terminalId), () => void useShares.getState().loadThread(terminalId));

  const danger = share.tools.filter((t) => !withoutDanger([t]).length);

  return (
    <div data-testid="share-prompt-cards" data-place={stack ? 'stack' : 'timeline'}
      style={stack
        ? { flexShrink: 0, maxHeight: '45vh', overflowY: 'auto', overscrollBehavior: 'contain', padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 8, width: '100%', boxSizing: 'border-box', borderBottom: '1px solid var(--color-border)', background: 'var(--color-base)' }
        : { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {list.map((c) => {
        if (c.kind === 'running') {
          return (
            <div key={c.key} role="group" aria-label={`${c.name}'s message is running`} data-testid="share-prompt-card" data-state="running" style={{ ...cardStyle, maxWidth: stack ? 768 : undefined, margin: stack ? '0 auto' : undefined, width: '100%', boxSizing: 'border-box' }}>
              <Header name={c.name} color={colorOf(c.vid, c.name)} kind="running" label="Running" />
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span style={{ flex: '1 1 220px', fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>{RUNNING_TEXT}</span>
                <Button variant="danger" size="sm" icon={<Stop size={13} weight="fill" />} aria-label="Stop the viewer's turn" loading={busy === 'running'} disabled={busy !== null} onClick={() => void stopTurn()}>Stop</Button>
              </div>
            </div>
          );
        }
        const p = c.p;
        const isEditing = c.kind === 'waiting' && editing?.pid === p.pid;
        const label = c.kind === 'queued' ? 'Approved · waits for the thread' : isEditing ? 'Waits for you · editing' : 'Waits for you';
        const edited = c.kind === 'queued' ? (c.p.edited ? 'Edited by you' : null) : (c.p.viewerEdited ? `Edited by ${p.name}` : null);
        return (
          <div key={c.key} role="group" aria-label={`Message from ${p.name}`} data-testid="share-prompt-card" data-state={c.kind} data-pid={p.pid}
            style={{ ...cardStyle, maxWidth: stack ? 768 : undefined, margin: stack ? '0 auto' : undefined, width: '100%', boxSizing: 'border-box' }}>
            <Header name={p.name} color={colorOf(p.vid, p.name)} kind={c.kind} label={label} />
            {isEditing ? (
              <textarea aria-label={`Edit the message from ${p.name}`} value={editing.text} autoFocus rows={Math.min(10, Math.max(3, editing.text.split('\n').length + 1))}
                onChange={(e) => setEditing({ pid: p.pid, text: e.target.value })}
                style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', padding: '8px 10px', border: '1px solid var(--color-accent)', borderRadius: 'var(--radius-sm)', background: 'var(--color-base)', color: 'var(--color-text-primary)', font: `400 ${fontVar(13.5)}/1.5 var(--font-sans)`, outline: 'none' }} />
            ) : (
              <PromptText text={p.text} length={'length' in p ? p.length : undefined} name={p.name} />
            )}
            {edited && <span data-testid="share-prompt-edited" style={{ ...note, color: 'var(--color-text-tertiary)' }}><PencilSimple size={12} />{edited}</span>}
            {c.kind === 'waiting' && c.p.reason && <span style={{ ...note, color: 'var(--color-text-secondary)' }}>Reason: {c.p.reason}</span>}
            {c.kind === 'waiting' && danger.length > 0 && (
              <span data-testid="share-prompt-danger" style={{ ...note, alignItems: 'flex-start', color: 'var(--color-status-red)' }}>
                <Warning size={14} weight="bold" style={{ flexShrink: 0, marginTop: 1 }} />
                {`${DANGER_LABEL}: this message can use ${toolsSummary(danger)}.`}
              </span>
            )}
            {c.kind === 'waiting' && (isEditing ? (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Button variant="primary" size="sm" icon={<Check size={13} weight="bold" />} loading={busy === p.pid} disabled={busy !== null || !editing.text.trim()} onClick={() => void approve(c.p, editing.text)}>Approve edited</Button>
                <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setEditing(null)}>Cancel</Button>
              </div>
            ) : (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Button variant="primary" size="sm" icon={<Check size={13} weight="bold" />} loading={busy === p.pid} disabled={busy !== null} onClick={() => void approve(c.p)}>Approve</Button>
                <Button variant="ghost" size="sm" icon={<PencilSimple size={13} />} disabled={busy !== null} onClick={() => setEditing({ pid: p.pid, text: p.text })}>Edit</Button>
                <Button variant="ghost" size="sm" icon={<X size={13} />} disabled={busy !== null} onClick={() => void decline(c.p)}>Decline</Button>
              </div>
            ))}
          </div>
        );
      })}
      {error && <span role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)', maxWidth: stack ? 768 : undefined, margin: stack ? '0 auto' : undefined, width: '100%' }}>{error}</span>}
    </div>
  );
}
