import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Stop, Warning } from '@phosphor-icons/react';
import { approvePrompt, shareApi, shareErrorText, sharePromptImageUrl, turnRuns, type SharePendingPrompt, type SharePromptImage, type ShareQueuedPrompt, type ThreadShares } from '../../api/share';
import { queuedPrompts, useLiveShares, useShares } from '../../stores/shares';
import { useFeature } from '../../lib/profile';
import { fontVar } from '../../lib/fontSize';
import { revealText } from '../../lib/revealText';

/**
 * A viewer's message on its way to the agent, staged as the next chat message (owner decision 2026-12-01, option C
 * of share-staged-messages.html: "they are just text"). Faint dashed bubbles at the very bottom of the chat, right
 * above the composer, right-aligned like the owner's own messages (a Pretty thread), or the same bubbles in a stack
 * right above the terminal (a CLI thread, which has no timeline). No colors, no badges: the text, then one quiet
 * meta line, "Jo · waits for you", with plain text actions.
 *
 * The states, oldest first: running ("Jo · running" and a small stop square; the viewer's message is in the chat
 * now), waiting ("waits for you"; Approve / Edit / Decline), queued (dimmed, no actions). A message you approve goes in
 * at once, like your own, so it shows as queued only while another viewer's gated turn runs ("next, after the viewer's
 * turn"), or while a CLI thread shows a dialog ("next, after the open question": Enter would answer it); a message the
 * AI check passed or the share allows waits for the thread ("next, after this turn").
 * When the message goes in, its bubble goes and the normal message takes its place. A draft never shows here.
 *
 * The safety content stays, quietly (security review M5): each hidden character as a ⟨U+…⟩ marker in the text,
 * each run of empty lines as one marker, and one tertiary line under the text with the filter reason, the
 * full-control tools ("Can run commands on this Mac"), the count of hidden characters, and the size of a long text.
 * A long text shows 3 lines and "More".
 *
 * A viewer's image (spec 2026-12-01-share-viewer-images-design.md) sits above the text: a thumbnail of the ONE
 * canonical copy the daemon made (the bytes the thread will get), which opens at full size, and the quiet line
 * "All viewers see this image" (Fable review M3). Under Edit, "Remove image" sends it without the image; the owner
 * never swaps it for another.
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
const marker: React.CSSProperties = {
  font: `500 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-secondary)', background: 'var(--color-hover)',
  borderRadius: 'var(--radius-xs)', padding: '0 3px', margin: '0 1px', whiteSpace: 'nowrap',
};
const CLAMP_LINES = 3;
/** A text this long (or with more lines than the clamp) says its size in the quiet line. */
const LONG_CHARS = 280;

/**
 * The one quiet safety line of every waiting bubble (Fable H2): an approved message goes in like the owner's own, so
 * the share's tool list does not limit it.
 */
export const APPROVE_NOTE = 'If you approve, it runs like your own message, with all the tools of this thread.';

/** The pipeline's reasons under Ask me: "waits for you" already says them, so the bubble does not repeat them. */
const ASK_REASON = 'The owner approves every message.';
const IMAGE_REASON = 'Images always wait for you.';

const linkBtn = (strong = false): React.CSSProperties => ({
  padding: '2px 6px', margin: '0 -2px', border: 0, borderRadius: 'var(--radius-sm)', background: 'none', cursor: 'pointer',
  font: `${strong ? 500 : 400} ${fontVar(12)} var(--font-sans)`, color: strong ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
});
const metaText: React.CSSProperties = { fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)' };

/** The text with its markers, 3 lines until "More"; and the quiet line under it. */
function PromptText({ text, length, name, notes, onOver, onOpened }: {
  text: string; length?: number; name: string; notes: (string | null)[];
  /** Fable M2: whether the text is clamped (part of it hidden), and that the owner opened all of it. */
  onOver?: (over: boolean) => void; onOpened?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  const shown = revealText(text);
  const empty = text === '';
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const o = el.scrollHeight - el.clientHeight > 1;
    setOver(o);
    onOver?.(o);
  }, [text, open, onOver]);
  const n = length ?? text.length;
  const long = n > LONG_CHARS || shown.lines > CLAMP_LINES;
  const quiet = notes.filter((x): x is string => !!x);
  const hasDanger = quiet.includes(APPROVE_NOTE);
  return (
    <>
      {!empty && <div ref={box} data-testid="share-prompt-text" aria-label={`Message from ${name}`}
        style={{
          fontSize: fontVar(13.5), lineHeight: 1.5, color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere',
          maxHeight: open ? 'none' : `calc(1.5em * ${CLAMP_LINES})`, overflow: 'hidden',
        }}>
        {shown.parts.map((part, i) => part.kind === 'text' ? part.text
          : part.kind === 'hidden' ? <span key={i} data-testid="share-hidden-char" title="Hidden character" style={marker}>⟨{part.code}⟩</span>
            : <span key={i} data-testid="share-blank-run" style={marker}>⟨{plural(part.count, 'empty line')}⟩</span>)}
      </div>}
      {!empty && over && (
        <button type="button" onClick={() => { if (!open) onOpened?.(); setOpen((o) => !o); }} style={{ ...linkBtn(), alignSelf: 'flex-start', margin: '0 -6px' }}>
          {open ? 'Less' : 'More'}
        </button>
      )}
      {(quiet.length > 0 || shown.hidden > 0 || (long && !empty)) && (
        <span data-testid="share-prompt-notes" style={{ ...metaText, display: 'flex', alignItems: 'flex-start', gap: 5 }}>
          {(hasDanger || shown.hidden > 0) && <Warning size={12} weight="bold" color="var(--color-status-amber)" style={{ flexShrink: 0, marginTop: 2 }} />}
          <span>
            {quiet.map((q, i) => <span key={i} data-testid={q === APPROVE_NOTE ? 'share-prompt-danger' : 'share-prompt-reason'}>{i > 0 ? ' · ' : ''}{q}</span>)}
            {shown.hidden > 0 && <span data-testid="share-prompt-hidden">{quiet.length ? ' · ' : ''}{`${plural(shown.hidden, 'hidden character')}, shown as ⟨U+…⟩`}</span>}
            {long && !empty && <span data-testid="share-prompt-count">{quiet.length || shown.hidden ? ' · ' : ''}{plural(n, 'character')}, {plural(shown.lines, 'line')}</span>}
          </span>
        </span>
      )}
    </>
  );
}

/** The thumbnail box: the image's own shape, at most 240 × 180, so the bubble does not jump when it loads. */
const THUMB_W = 240;
const THUMB_H = 180;
function thumbSize(img: SharePromptImage): { width: number; height: number } {
  const k = Math.min(1, THUMB_W / Math.max(1, img.width), THUMB_H / Math.max(1, img.height));
  return { width: Math.max(1, Math.round(img.width * k)), height: Math.max(1, Math.round(img.height * k)) };
}

/** The viewer's image above the text: the canonical bytes from the owner route; a click opens it at full size. */
function PromptImage({ src, img, name }: { src: string; img: SharePromptImage; name: string }) {
  const size = thumbSize(img);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2, alignSelf: 'flex-end', maxWidth: '100%' }}>
      <a href={src} target="_blank" rel="noopener noreferrer" title={`Open the image at full size (${img.width} × ${img.height})`}
        style={{ display: 'block', maxWidth: '100%', lineHeight: 0 }}>
        <img data-testid="share-prompt-image" src={src} alt={`Image from ${name}`} width={size.width} height={size.height}
          style={{ display: 'block', maxWidth: '100%', height: 'auto', objectFit: 'contain', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)', background: 'var(--color-hover)' }} />
      </a>
      <span data-testid="share-prompt-image-note" style={metaText}>All viewers see this image</span>
    </div>
  );
}

const bubble: React.CSSProperties = {
  maxWidth: '78%', minWidth: 0, boxSizing: 'border-box', border: '1px dashed var(--color-border-strong)', borderRadius: 'var(--radius-lg)',
  padding: '7px 11px', display: 'flex', flexDirection: 'column', gap: 3,
};
const metaRow: React.CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '2px 8px' };

export function SharePromptCards({ terminalId, stack = false }: { terminalId: string; /** A CLI thread: a stack above the terminal, not a timeline row. */ stack?: boolean }) {
  const allowed = useFeature('share');
  const shares = useLiveShares(allowed ? terminalId : null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ pid: string; text: string; dropImage?: boolean } | null>(null);
  // Fable M2: by `${pid}:${rev}`, a text that is clamped, and one the owner opened in full. Approve and Edit wait for
  // a clamped text to be opened: the owner approves only text they could read. A new revision must be opened again.
  // An image hides no text: it shows in full above the words (a message with only an image is never clamped).
  const [clamped, setClamped] = useState<Record<string, boolean>>({});
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const onOver = useCallback((key: string, over: boolean) => setClamped((m) => (m[key] === over ? m : { ...m, [key]: over })), []);
  const share = shares.interact;
  const list = allowed ? cardsOf(shares) : [];
  if (!share || list.length === 0) return null;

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
  // The revision of the text on this card (Fable H1): a viewer edit since then is 409, and run() reads the share again.
  // `dropImage`: the owner removes the viewer's image (never swaps it); the revision goes with it too.
  const approve = (p: SharePendingPrompt, text?: string, dropImage = false) =>
    run(p.pid, () => (dropImage ? approvePrompt(share.id, p.pid, p.rev, text, { dropImage }) : approvePrompt(share.id, p.pid, p.rev, text)), () => { dropPending(p.pid); setEditing(null); });
  const decline = (p: SharePendingPrompt) => run(p.pid, () => shareApi.declineSharePrompt(share.id, p.pid), () => dropPending(p.pid));
  const stopTurn = () => run('running', () => shareApi.stopViewerTurn(terminalId), () => void useShares.getState().loadThread(terminalId));

  const reasonOf = (r: string | undefined) => (r && !(share.approval === 'ask' && (r === ASK_REASON || r === IMAGE_REASON)) ? r : null);

  return (
    <div data-testid="share-prompt-cards" data-place={stack ? 'stack' : 'timeline'}
      style={stack
        ? { flexShrink: 0, maxHeight: '45vh', overflowY: 'auto', overscrollBehavior: 'contain', padding: '8px 14px', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, width: '100%', boxSizing: 'border-box', borderBottom: '1px solid var(--color-border)' }
        : { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
      {list.map((c) => {
        const wrap: React.CSSProperties = stack ? { width: '100%', maxWidth: 768, margin: '0 auto', display: 'flex', justifyContent: 'flex-end' } : { display: 'contents' };
        if (c.kind === 'running') {
          return (
            <div key={c.key} style={wrap}>
              <div role="group" aria-label={`${c.name}'s message is running`} data-testid="share-prompt-card" data-state="running" style={metaRow}>
                <span data-testid="share-prompt-meta" style={metaText}>{c.name} · running</span>
                <button type="button" aria-label="Stop the viewer's turn" title="Stop" disabled={busy !== null} onClick={() => void stopTurn()}
                  style={{ display: 'inline-flex', padding: 3, border: 0, borderRadius: 'var(--radius-sm)', background: 'none', color: 'var(--color-text-secondary)', cursor: 'pointer' }}>
                  <Stop size={13} weight="fill" />
                </button>
              </div>
            </div>
          );
        }
        const p = c.p;
        const isEditing = c.kind === 'waiting' && editing?.pid === p.pid;
        const revKey = c.kind === 'waiting' ? `${p.pid}:${c.p.rev}` : p.pid;
        const unread = c.kind === 'waiting' && !!clamped[revKey] && !opened[revKey];
        const unreadTitle = unread ? 'Open the full message to approve' : undefined;
        const state = c.kind === 'queued'
          ? (c.p.by !== 'owner' ? 'next, after this turn' : c.p.after === 'question' ? 'next, after the open question' : 'next, after the viewer\'s turn')
          : 'waits for you';
        const edited = c.kind === 'queued' ? (c.p.edited ? 'you edited' : null) : (c.p.viewerEdited ? 'edited' : null);
        const image = p.image && !(isEditing && editing.dropImage) ? p.image : null;
        const canApproveEdit = isEditing && (!!editing.text.trim() || !!image);
        return (
          <div key={c.key} style={wrap}>
            <div role="group" aria-label={`Message from ${p.name}`} data-testid="share-prompt-card" data-state={c.kind} data-pid={p.pid}
              style={{ ...bubble, opacity: c.kind === 'queued' ? 0.6 : 1, width: isEditing ? '78%' : undefined }}>
              {image && <PromptImage src={sharePromptImageUrl(share.id, p.pid)} img={image} name={p.name} />}
              {isEditing ? (
                <textarea aria-label={`Edit the message from ${p.name}`} value={editing.text} autoFocus rows={Math.min(10, Math.max(2, editing.text.split('\n').length + 1))}
                  onChange={(e) => setEditing({ ...editing, pid: p.pid, text: e.target.value })}
                  style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', padding: '6px 8px', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-sm)', background: 'var(--color-base)', color: 'var(--color-text-primary)', font: `400 ${fontVar(13.5)}/1.5 var(--font-sans)`, outline: 'none' }} />
              ) : (
                <PromptText key={revKey} text={p.text} length={'length' in p ? p.length : undefined} name={p.name}
                  notes={c.kind === 'waiting' ? [reasonOf(c.p.reason), APPROVE_NOTE] : []}
                  onOver={c.kind === 'waiting' ? (o) => onOver(revKey, o) : undefined}
                  onOpened={() => setOpened((m) => ({ ...m, [revKey]: true }))} />
              )}
              <div style={metaRow}>
                <span data-testid="share-prompt-meta" style={metaText}>
                  {p.name} · <span data-testid="share-prompt-state">{state}</span>
                  {edited && <> · <span data-testid="share-prompt-edited">{edited}</span></>}
                </span>
                {c.kind === 'waiting' && (isEditing ? (
                  <>
                    <button type="button" style={linkBtn(true)} disabled={busy !== null || unread || !canApproveEdit} title={unreadTitle} onClick={() => void approve(c.p, editing.text, !!editing.dropImage)}>Approve</button>
                    {p.image && (
                      <button type="button" style={linkBtn()} disabled={busy !== null} onClick={() => setEditing({ ...editing, dropImage: !editing.dropImage })}>
                        {editing.dropImage ? 'Keep image' : 'Remove image'}
                      </button>
                    )}
                    <button type="button" style={linkBtn()} disabled={busy !== null} onClick={() => setEditing(null)}>Cancel</button>
                  </>
                ) : (
                  <>
                    <button type="button" style={linkBtn(true)} disabled={busy !== null || unread} title={unreadTitle} onClick={() => void approve(c.p)}>Approve</button>
                    <button type="button" style={linkBtn()} disabled={busy !== null || unread} title={unreadTitle} onClick={() => setEditing({ pid: p.pid, text: p.text })}>Edit</button>
                    <button type="button" style={linkBtn()} disabled={busy !== null} onClick={() => void decline(c.p)}>Decline</button>
                  </>
                ))}
              </div>
            </div>
          </div>
        );
      })}
      {error && <span role="alert" style={{ ...metaText, color: 'var(--color-status-red)', maxWidth: stack ? 768 : undefined, margin: stack ? '0 auto' : undefined }}>{error}</span>}
    </div>
  );
}
