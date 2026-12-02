import { useEffect, useRef, useState } from 'react';
import { CircleNotch, LockKey } from '@phosphor-icons/react';
import { LIMITS } from './protocol';
import { join } from './api';

export const NAME_KEY = 'lookwith:name';

function loadName(): string {
  try { return localStorage.getItem(NAME_KEY) ?? ''; } catch { return ''; }
}
function saveName(n: string) {
  try { localStorage.setItem(NAME_KEY, n); } catch { /* private mode */ }
}

/** The relay's name rule: after NFKC, 1 to 40 letters, digits, spaces and . - _ . Returns the clean name or null. */
export function validName(raw: string): string | null {
  const n = raw.normalize('NFKC').trim().replace(/\s+/g, ' ');
  return /^[\p{L}\p{N} ._-]{1,40}$/u.test(n) ? n : null;
}
export const NAME_RULE = 'Use 1 to 40 letters, digits, spaces and . - _ for your name.';

export const digitsOnly = (s: string) => s.replace(/\D/g, '').slice(0, 6);

export interface GateProps {
  id: string;
  locked?: boolean;
  onJoined: (name: string) => void;
  onEnded: () => void;
}

/** The PIN gate: the viewer's name (required, remembered) and the 6-digit PIN the owner gave them. */
export function Gate({ id, locked = false, onJoined, onEnded }: GateProps) {
  const [name, setName] = useState(loadName);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(locked ? 'Too many wrong PINs. Try again in a few minutes.' : null);
  const [lockedFor, setLockedFor] = useState<number | null>(null);
  const pinRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const cleaned = validName(name);

  useEffect(() => { pinRef.current?.focus(); }, []);

  const submit = async (p = pin) => {
    if (busy) return;
    if (!name.trim()) { setError('Type your name. The owner and the others see it.'); nameRef.current?.focus(); return; }
    if (!cleaned) { setError(NAME_RULE); nameRef.current?.focus(); return; }
    if (p.length !== 6) { setError('The PIN has 6 digits.'); pinRef.current?.focus(); return; }
    setBusy(true);
    setError(null);
    const r = await join(id, p, cleaned);
    setBusy(false);
    if (r.ok) { saveName(cleaned); onJoined(r.name); return; }
    switch (r.error) {
      case 'wrong-pin': setError('Wrong PIN. Check it with the owner and try again.'); setPin(''); pinRef.current?.focus(); break;
      case 'locked': setLockedFor(r.minutes); setError(`Too many wrong PINs. Try again in ${r.minutes} ${r.minutes === 1 ? 'minute' : 'minutes'}.`); setPin(''); break;
      case 'ended': onEnded(); break;
      case 'network': setError('Could not reach the server. Check your connection.'); break;
      default: setError('Check your name and the PIN.');
    }
  };

  const onPin = (v: string) => {
    const d = digitsOnly(v);
    setPin(d);
    setError(null);
    if (d.length === 6 && cleaned && lockedFor === null) void submit(d);
  };

  return (
    <main className="share-center">
      <form className="share-card share-gate" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }} aria-describedby={error ? 'gate-error' : undefined}>
        <div className="share-gate__icon"><LockKey size={22} weight="duotone" /></div>
        <h1 className="share-gate__title">A shared thread</h1>
        <p className="share-gate__lead">Someone shared a live thread with you. Type your name and the PIN they gave you.</p>
        <label className="share-field">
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
        </label>
        <label className="share-field">
          <span className="share-field__label">PIN</span>
          <input
            ref={pinRef}
            className="share-input share-pin"
            value={pin}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            placeholder="000000"
            aria-invalid={error ? true : undefined}
            disabled={lockedFor !== null}
            onChange={(e) => onPin(e.target.value)}
            onPaste={(e) => { e.preventDefault(); onPin(e.clipboardData.getData('text')); }}
          />
        </label>
        {error && <div id="gate-error" className="share-gate__error" role="alert">{error}</div>}
        <button type="submit" className="share-btn share-btn--primary" disabled={busy || lockedFor !== null}>
          {busy ? <CircleNotch size={16} className="share-spin" /> : 'Join'}
        </button>
      </form>
    </main>
  );
}
