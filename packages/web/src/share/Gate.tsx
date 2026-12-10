import { useEffect, useRef, useState } from 'react';
import { CircleNotch, LockKey } from '@phosphor-icons/react';
import { LIMITS, PIN_ALPHABET, PIN_LENGTH, cleanName, formatPin, isValidPin, normalizePin } from './protocol';
import { join } from './api';

export const NAME_KEY = 'lookwith:name';

function loadName(): string {
  try { return localStorage.getItem(NAME_KEY) ?? ''; } catch { return ''; }
}
function saveName(n: string) {
  try { localStorage.setItem(NAME_KEY, n); } catch { /* private mode */ }
}

/** The relay's name rule (protocol cleanName: NFKC, 1 to 40 letters, digits, spaces and . - _, one script, not reserved). */
export function validName(raw: string): string | null { return cleanName(raw); }
export const NAME_RULE = 'Use 1 to 40 letters, digits, spaces and . - _ for your name, all from one alphabet. Some names, like "Owner", are taken.';
/** Another person in the room uses this name already (the relay compares names without case). */
export const nameTakenText = (name: string) => `Someone in this share already uses the name ${name}. Type another name.`;
export const PIN_RULE = 'The PIN has 8 letters and digits, like K7Q2-M4XP. It never uses 0, O, 1, I or L.';

/** What the PIN field holds: upper case, no spaces or dashes, letters and digits only, 8 at most. */
export const pinInput = (raw: string) => normalizePin(raw).replace(/[^A-Z0-9]/g, '').slice(0, PIN_LENGTH);
/** The PIN as shown while typing: XXXX-XXXX. */
export const pinDisplay = (pin: string) => (pin.length > 4 ? formatPin(pin) : pin);
/** A hint before submit: a character the PIN alphabet does not have. */
export const pinHint = (pin: string): string | null => ([...pin].some((c) => !PIN_ALPHABET.includes(c)) ? PIN_RULE : null);

export interface GateProps {
  id: string;
  locked?: boolean;
  /** The PIN from the link's `#pin=` (already gone from the address bar): the PIN step is skipped. */
  linkPin?: string | null;
  /** Called when the link PIN goes out in a join: it is used once, never again. */
  onLinkPinUsed?: () => void;
  /** Joined: the name the room took, and the PIN (it opens the thread with the link's key, e2e.ts). */
  onJoined: (name: string, pin: string) => void;
  onEnded: () => void;
}

/** The PIN gate: the viewer's name (required, remembered) and the 6-digit PIN the owner gave them. */
export function Gate({ id, locked = false, linkPin = null, onLinkPinUsed, onJoined, onEnded }: GateProps) {
  // A link PIN in the right shape skips the PIN step (not on a locked share: that gets the normal prompt).
  const linkOk = !!linkPin && isValidPin(linkPin) && !locked;
  const [fromLink, setFromLink] = useState(linkOk);
  const [name, setName] = useState(loadName);
  const [pin, setPin] = useState(linkOk ? linkPin! : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(
    locked ? 'Too many wrong PINs. Try again in a few minutes.' : linkPin && !linkOk ? PIN_RULE : null,
  );
  const [lockedFor, setLockedFor] = useState<number | null>(null);
  const pinRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const cleaned = validName(name);
  // With a link PIN and a remembered name: one button, "Join as <name>" (Fable review M1: never a join with no click).
  const [nameShown, setNameShown] = useState(() => !validName(loadName()));
  const joinAs = fromLink && !nameShown && cleaned ? cleaned : null;
  const joinAsRef = useRef<HTMLButtonElement>(null);

  // The first thing to use: the Join button or the name with a link PIN, else the PIN (also when a link PIN did not work).
  useEffect(() => { (fromLink ? (nameShown ? nameRef : joinAsRef) : pinRef).current?.focus(); }, [fromLink, nameShown]);

  const submit = async (p = pin) => {
    if (busy) return;
    if (!name.trim()) { setError('Type your name. The owner and the others see it.'); nameRef.current?.focus(); return; }
    if (!cleaned) { setError(NAME_RULE); nameRef.current?.focus(); return; }
    if (!isValidPin(p)) { setError(PIN_RULE); pinRef.current?.focus(); return; }
    setBusy(true);
    setError(null);
    if (fromLink) onLinkPinUsed?.();
    const r = await join(id, p, cleaned);
    setBusy(false);
    if (r.ok) { saveName(cleaned); onJoined(r.name, normalizePin(p)); return; }
    // The link PIN is used once: after any failed try it is the normal PIN prompt.
    if (fromLink) { setFromLink(false); setPin(''); }
    switch (r.error) {
      case 'wrong-pin': setError('Wrong PIN. Check it with the owner and try again.'); setPin(''); pinRef.current?.focus(); break;
      case 'locked': setLockedFor(r.minutes); setError(`Too many wrong PINs. Try again in ${r.minutes} ${r.minutes === 1 ? 'minute' : 'minutes'}.`); setPin(''); break;
      case 'bad-pin-format': setError(PIN_RULE); break;
      case 'bad-name': setError(NAME_RULE); nameRef.current?.focus(); break;
      case 'name-taken': setError(nameTakenText(cleaned)); nameRef.current?.focus(); break;
      case 'rate-limited': setError('Too many tries. Wait a minute.'); break;
      case 'full': setError('This share is full.'); break;
      case 'ended': onEnded(); break;
      case 'network': setError('Could not reach the server. Check your connection.'); break;
      default: setError('Check your name and the PIN.');
    }
  };

  const onPin = (v: string) => {
    const d = pinInput(v);
    setPin(d);
    setError(null);
    if (isValidPin(d) && cleaned && lockedFor === null) void submit(d);
  };
  const hint = pinHint(pin);

  return (
    <main className="share-center">
      <form className="share-card share-gate" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }} aria-describedby={error ? 'gate-error' : undefined}>
        <div className="share-gate__icon"><LockKey size={22} /></div>
        <h1 className="share-gate__title">A shared thread</h1>
        <p className="share-gate__lead">{joinAs
          ? 'Someone shared a live thread with you.'
          : fromLink
          ? 'Someone shared a live thread with you. Type your name to join.'
          : 'Someone shared a live thread with you. Type your name and the PIN they gave you.'}</p>
        {!joinAs && <label className="share-field">
          <span className="share-field__label">Your name</span>
          <input
            ref={nameRef}
            className="share-input"
            value={name}
            maxLength={LIMITS.nameMaxChars}
            autoComplete="name"
            required
            onChange={(e) => { setName(e.target.value); setError(null); }}
          />
        </label>}
        {!fromLink && <label className="share-field">
          <span className="share-field__label">PIN</span>
          <input
            ref={pinRef}
            className="share-input share-pin"
            value={pinDisplay(pin)}
            inputMode="text"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="one-time-code"
            maxLength={PIN_LENGTH + 4}
            placeholder="XXXX-XXXX"
            aria-invalid={error || hint ? true : undefined}
            aria-describedby={hint ? 'gate-pin-hint' : undefined}
            disabled={lockedFor !== null}
            onChange={(e) => onPin(e.target.value)}
            onPaste={(e) => { e.preventDefault(); onPin(e.clipboardData.getData('text')); }}
          />
        </label>}
        {hint && !error && <div id="gate-pin-hint" className="share-gate__hint">{hint}</div>}
        {error && <div id="gate-error" className="share-gate__error" role="alert">{error}</div>}
        <button ref={joinAsRef} type="submit" className="share-btn share-btn--primary" disabled={busy || lockedFor !== null}>
          {busy ? <CircleNotch size={16} className="share-spin" /> : joinAs ? `Join as ${joinAs}` : 'Join'}
        </button>
        {joinAs && !busy && (
          <button type="button" className="share-gate__other" onClick={() => setNameShown(true)}>Use another name</button>
        )}
      </form>
    </main>
  );
}
