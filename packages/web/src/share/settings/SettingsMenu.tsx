import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { GearSix } from '@phosphor-icons/react';
import { firstName } from '../follow/FollowToggle';
import './settings.css';

export interface SettingsMenuProps {
  ownerName: string | null | undefined;
  /** Follow the owner's scroll works on a chat (Pretty) share only; a CLI share shows the switch disabled. */
  followAvailable: boolean;
  follow: boolean;
  onFollow: (on: boolean) => void;
  hideOthers: boolean;
  onHideOthers: (on: boolean) => void;
  hideMine: boolean;
  onHideMine: (on: boolean) => void;
}

/**
 * The viewer's settings (owner 2026-12-02): a gear right of the people circles in the share bar. A click opens
 * a small menu above the bar with three switches, all off by default: follow the owner's scroll, hide other
 * cursors, don't show my cursor. It closes on a click outside or Escape (focus goes back to the gear). Up and
 * Down move between the switches; Space or Enter presses one.
 */
export function SettingsMenu({ ownerName, followAvailable, follow, onFollow, hideOthers, onHideOthers, hideMine, onHideMine }: SettingsMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const gearRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="switch"]:not(:disabled)')?.focus();
    const onDown = (e: PointerEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); gearRef.current?.focus(); } };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const onArrow = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const all = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="switch"]:not(:disabled)') ?? []);
    if (all.length === 0) return;
    e.preventDefault();
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? (i + 1) % all.length : (i - 1 + all.length) % all.length;
    all[next].focus();
  };

  const first = firstName(ownerName);
  return (
    <div ref={rootRef} className="share-settings">
      <button ref={gearRef} type="button" className="share-settings__gear" aria-label="Settings" title="Settings"
        aria-haspopup="true" aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={() => setOpen((o) => !o)}>
        <GearSix size={17} />
      </button>
      {open && (
        <div ref={menuRef} id={menuId} role="group" aria-label="Settings" className="share-settings__menu" onKeyDown={onArrow}>
          <Switch label={first ? `Follow ${first}'s scroll` : "Follow the owner's scroll"} on={followAvailable && follow}
            onChange={onFollow} disabled={!followAvailable} hint={followAvailable ? undefined : 'Chat threads only.'} />
          <Switch label="Hide other cursors" on={hideOthers} onChange={onHideOthers} />
          <Switch label="Don't show my cursor" on={hideMine} onChange={onHideMine} />
        </div>
      )}
    </div>
  );
}

function Switch({ label, on, onChange, disabled = false, hint }: { label: string; on: boolean; onChange: (on: boolean) => void; disabled?: boolean; hint?: string }) {
  const hintId = useId();
  return (
    <div className="share-settings__row">
      <button type="button" role="switch" aria-checked={on} disabled={disabled} aria-describedby={hint ? hintId : undefined}
        className="share-settings__switch" onClick={() => onChange(!on)}>
        <span className="share-settings__label">{label}</span>
        <span aria-hidden className={`share-settings__track${on ? ' share-settings__track--on' : ''}`}><span className="share-settings__knob" /></span>
      </button>
      {hint && <span id={hintId} className="share-settings__hint">{hint}</span>}
    </div>
  );
}
