import { useRef, useState, type KeyboardEvent } from 'react';
import { ArrowUUpLeft, CheckCircle, CircleNotch, Hourglass, PaperPlaneRight, ShieldWarning, WarningCircle, X, XCircle } from '@phosphor-icons/react';
import { LIMITS } from './protocol';
import { canChange, promptLabel, type MyPrompt } from './state';
import { useDraftSender } from './drafts';

function StateIcon({ p }: { p: MyPrompt }) {
  switch (p.state) {
    case 'sending':
    case 'checking': return <CircleNotch size={13} className="share-spin" />;
    case 'waiting':
    case 'queued': return <Hourglass size={13} />;
    case 'sent': return <CheckCircle size={14} weight="fill" />;
    case 'declined': return <XCircle size={14} weight="fill" />;
    case 'blocked': return <ShieldWarning size={14} weight="fill" />;
    case 'cancelled': return <ArrowUUpLeft size={14} />;
    case 'failed': return <WarningCircle size={14} weight="fill" />;
  }
}

/** The daemon's default sentences for waiting and queued: the state line already says them. */
const DEFAULT_NOTES = new Set(['The owner will review it.', 'It goes in when the thread finishes its turn.']);

const DONE = new Set(['declined', 'blocked', 'failed', 'sent', 'cancelled']);

const bytesOf = (s: string) => new TextEncoder().encode(s).length;

/** One of my messages. While it waits (for the owner or the thread) I can edit it or withdraw it. */
function PromptRow({ p, onDismiss, onCancel, onEdit }: { p: MyPrompt; onDismiss: (localId: string) => void; onCancel?: (pid: string) => void; onEdit?: (pid: string, text: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const changeable = canChange(p);
  const editing = draft !== null && changeable;
  const tooLong = editing && bytesOf(draft.trim()) > LIMITS.promptMaxBytes;
  const save = () => {
    const t = draft?.trim();
    if (!t || tooLong || !p.pid) return;
    onEdit?.(p.pid, t);
    setDraft(null);
  };
  // Waiting and queued states carry a short reason from the daemon (who or what it waits for, or why an edit was refused).
  const note = changeable && p.reason && !DEFAULT_NOTES.has(p.reason) ? p.reason : null;
  return (
    <li className={`share-prompt share-prompt--${p.state}`}>
      {editing ? (
        <div className="share-prompt__edit">
          <textarea className="share-prompt__editbox" aria-label="Edit your message" value={draft} rows={3} autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); } if (e.key === 'Escape') setDraft(null); }} />
          {tooLong && <div className="share-prompt__note share-prompt__note--error">The message is too long (8 KB at most).</div>}
          <div className="share-prompt__actions">
            <button type="button" className="share-chip-btn" onClick={() => setDraft(null)}>Cancel</button>
            <button type="button" className="share-chip-btn share-chip-btn--primary" disabled={!draft.trim() || tooLong} onClick={save}>Save</button>
          </div>
        </div>
      ) : (
        <div className="share-prompt__text">{p.text}</div>
      )}
      {changeable && !editing && p.pid ? (
        // While it can still change: one quiet line, the state, then Edit and Withdraw as plain words.
        <div className="share-prompt__line" data-testid="share-prompt-line" role="status">
          <span>{promptLabel(p)}</span>
          {onEdit && <><span aria-hidden className="share-prompt__dot">·</span><button type="button" className="share-link-btn" onClick={() => setDraft(p.text)}>Edit</button></>}
          {onCancel && <><span aria-hidden className="share-prompt__dot">·</span><button type="button" className="share-link-btn" onClick={() => onCancel(p.pid!)}>Withdraw</button></>}
        </div>
      ) : !editing && (
        <div className="share-prompt__state" role="status">
          <StateIcon p={p} />
          <span>{promptLabel(p)}</span>
          {DONE.has(p.state) && (
            <button type="button" className="share-icon-btn" aria-label="Dismiss" onClick={() => onDismiss(p.localId)}><X size={12} weight="bold" /></button>
          )}
        </div>
      )}
      {note && !editing && <div className="share-prompt__note">{note}</div>}
    </li>
  );
}

/** My messages on their way: the text and the state the room reports. */
export function PromptTray({ prompts, onDismiss, onCancel, onEdit, max = 3 }: {
  prompts: MyPrompt[]; onDismiss: (localId: string) => void; max?: number;
  /** Withdraw my message (it has not gone in yet). */
  onCancel?: (pid: string) => void;
  /** Change my message (it has not gone in yet); the daemon checks it again. */
  onEdit?: (pid: string, text: string) => void;
}) {
  if (!prompts.length) return null;
  return (
    <ul className="share-prompts" aria-label="Your messages">
      {prompts.slice(-max).map((p) => <PromptRow key={p.localId} p={p} onDismiss={onDismiss} onCancel={onCancel} onEdit={onEdit} />)}
    </ul>
  );
}

export interface ComposerProps {
  hostOnline: boolean;
  ownerName: string;
  onSend: (text: string) => string | null; // returns an error to show, or null when sent
  onDraft: (text: string) => void;
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** The viewer's composer (Interact mode). Enter sends, Shift+Enter is a new line. The text goes out as a live draft. */
export function Composer({ hostOnline, ownerName, onSend, onDraft }: ComposerProps) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const flushDraft = useDraftSender(text, onDraft, true);

  const submit = () => {
    const t = text.trim();
    if (!t) return;
    if (bytes(t) > LIMITS.promptMaxBytes) { setError('The message is too long (8 KB at most).'); return; }
    const err = onSend(t);
    if (err) { setError(err); return; }
    setError(null);
    setText('');
    flushDraft('');
    ref.current?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
  };

  return (
    <div className="share-composer">
      <form className="share-composer__box" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <label htmlFor="share-composer-input" className="sr-only">Message to {ownerName}'s thread</label>
        <textarea
          id="share-composer-input"
          ref={ref}
          className="share-composer__input"
          rows={1}
          value={text}
          placeholder={hostOnline ? `Message the thread. ${ownerName} sees it first.` : `${ownerName} is offline.`}
          onChange={(e) => { setText(e.target.value); setError(null); if (!e.target.value) flushDraft(''); }}
          onKeyDown={onKey}
        />
        <button type="submit" className="share-send" aria-label="Send" disabled={!text.trim()}>
          <PaperPlaneRight size={16} weight="fill" />
        </button>
      </form>
      {error && <div className="share-composer__error" role="alert"><WarningCircle size={14} weight="fill" />{error}</div>}
    </div>
  );
}
