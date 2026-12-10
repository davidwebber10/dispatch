import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Eye, EyeSlash, X } from '@phosphor-icons/react';
import type { ShareMode } from '../../api/share';
import { fontVar } from '../../lib/fontSize';
import { viewerInitials } from '../../lib/shareViewers';
import { activityLabel } from './peopleActivity';

/**
 * The people of a shared thread as a row of circles at the right of the share bar (owner decision 2026-12-01,
 * mockup share-typing-click.html): viewers in join order, You last. A person whose draft is not empty has three
 * dots above their circle, in their color. A click on a circle opens one panel above it: their name, "is typing",
 * their live text, whether they are viewing now or when they were last active, and their link. A click on your own
 * circle opens your "Viewers see me type" switch. On a phone the panel is a sheet over the composer.
 */

export interface PersonView {
  id: string;
  name: string;
  color: string;
  mode: ShareMode | null;
  /** Their live draft; null when they are not typing. */
  draft: string | null;
  visible: boolean | null;
  lastActiveAt: number;
  /** They left the room at this time (still shown, dimmed). */
  leftAt: number | null;
  /** The reader's own circle (the viewer page): "You" on the circle and the panel, no live text. */
  self?: boolean;
  /** The panel's status line in place of "Viewing now" / "Last active …" (the viewer page: the owner's Online / Offline). */
  status?: string;
  /** The panel's last line in place of the owner's link line (the viewer page). */
  note?: string;
}

/** Circles shown before "+N" (desktop, phone). A typist always stays visible. */
export const MAX_CIRCLES = 5;
export const PHONE_MAX_CIRCLES = 3;
/** The relative times in an open panel update this often. */
export const PANEL_TICK_MS = 15_000;

const OWNER_COLOR = 'var(--color-status-blue)';
const SIZE = 26;

/** The circles to show (in row order) and the rest for "+N": typists first, then people here, then people who left. */
export function pickVisible(people: PersonView[], max: number): { shown: PersonView[]; rest: PersonView[] } {
  // The reader's own circle (the viewer page) always shows and does not count, as the owner's You circle.
  const others = people.filter((p) => !p.self);
  const rank = (p: PersonView) => (p.draft ? 0 : p.leftAt === null ? 1 : 2);
  const order = others.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i);
  const typists = others.filter((p) => p.draft).length;
  const keep = new Set([...order.slice(0, Math.max(max, typists)).map((x) => x.p.id), ...people.filter((p) => p.self).map((p) => p.id)]);
  return { shown: people.filter((p) => keep.has(p.id)), rest: people.filter((p) => !keep.has(p.id)) };
}

function statusOf(p: PersonView, now: number): string {
  return p.status ?? activityLabel(p, now);
}

function personLabel(p: PersonView, now: number): string {
  const name = p.self ? 'You' : p.name;
  if (p.draft) return `${name}, typing`;
  const s = statusOf(p, now);
  return `${name}, ${s.charAt(0).toLowerCase()}${s.slice(1)}`;
}

function linkLine(mode: ShareMode | null): string {
  if (mode === 'interact') return 'Interact link · Only you see this.';
  if (mode === 'view') return 'View only link: cannot send messages.';
  return 'Only you see this.';
}

function Dots({ color, size = 5 }: { color: string; size?: number }) {
  return (
    <>
      {[0, 1, 2].map((i) => <span key={i} className="share-typing-dot" style={{ width: size, height: size, background: color }} />)}
    </>
  );
}

function Avatar({ label, color, selected, dim, small }: { label: string; color: string; selected: boolean; dim?: boolean; small?: boolean }) {
  return (
    <span aria-hidden data-testid="share-bar-avatar" style={{
      width: SIZE, height: SIZE, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      background: color, color: 'var(--color-on-accent)', font: `600 ${fontVar(small ? 9 : 10)} var(--font-sans)`, opacity: dim ? 0.4 : 1,
      boxShadow: selected ? `0 0 0 2px var(--color-pane), 0 0 0 4px ${color}` : 'none', transition: 'box-shadow .15s',
    }}>{label}</span>
  );
}

const circleBtn: CSSProperties = { position: 'relative', display: 'inline-flex', padding: 0, border: 'none', background: 'transparent', borderRadius: '50%', cursor: 'pointer', flexShrink: 0 };

const panelBase: CSSProperties = {
  position: 'absolute', zIndex: 30, background: 'var(--color-modal)', border: '1px solid var(--color-border-strong)',
  boxShadow: '0 12px 36px var(--color-shadow-strong)', display: 'flex', flexDirection: 'column', gap: 6, cursor: 'default', textAlign: 'left',
};

function Panel({ sheet, label, children, testId }: { sheet: boolean; label: string; children: ReactNode; testId: string }) {
  const style: CSSProperties = sheet
    ? { ...panelBase, left: 0, right: 0, bottom: '100%', borderRadius: 'var(--radius-lg) var(--radius-lg) 0 0', borderBottom: 'none', padding: '10px 14px 14px' }
    : { ...panelBase, right: 8, bottom: 'calc(100% + 10px)', width: 340, maxWidth: 'calc(100vw - 32px)', borderRadius: 'var(--radius-lg)', padding: '12px 14px' };
  return (
    <div role="dialog" aria-label={label} data-testid={testId} data-sheet={sheet ? '1' : undefined} style={style}>
      {sheet && <span aria-hidden style={{ width: 36, height: 4, borderRadius: 'var(--radius-xs)', background: 'var(--color-border-strong)', alignSelf: 'center', marginBottom: 4 }} />}
      {children}
    </div>
  );
}

function CloseX({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" aria-label="Close" onClick={onClose}
      style={{ marginLeft: 'auto', display: 'inline-flex', padding: 2, border: 'none', background: 'transparent', color: 'var(--color-text-tertiary)', cursor: 'pointer', borderRadius: 'var(--radius-xs)' }}>
      <X size={14} />
    </button>
  );
}

function PersonPanel({ p, text, now, sheet, onClose }: { p: PersonView; text: string | null; now: number; sheet: boolean; onClose: () => void }) {
  const txtRef = useRef<HTMLDivElement>(null);
  useEffect(() => { const el = txtRef.current; if (el) el.scrollTop = el.scrollHeight; }, [text]);
  const typing = !!p.draft;
  const status = statusOf(p, now);
  const name = p.self ? 'You' : p.name;
  // A green dot while they are here and looking (or, for the owner on the viewer page, online).
  const live = p.leftAt === null && p.visible === true;
  return (
    <Panel sheet={sheet} label={name} testId="share-person-panel">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: fontVar(12), fontWeight: 600, color: p.color, minWidth: 0 }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
        {typing && (
          <span data-testid="share-person-typing" style={{ fontWeight: 400, color: 'var(--color-text-tertiary)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            is typing <Dots color="var(--color-text-tertiary)" size={4} />
          </span>
        )}
        <CloseX onClose={onClose} />
      </div>
      {p.self ? null : text
        ? (
          <div ref={txtRef} data-testid="share-person-text" style={{ fontSize: fontVar(13.5), color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 180, overflow: 'auto', lineHeight: 1.5 }}>
            {text}
            {typing && <span aria-hidden style={{ display: 'inline-block', width: 1.5, height: '1em', marginLeft: 1, verticalAlign: '-0.15em', background: 'var(--color-text-primary)', animation: 'dispatchBlink 1s step-end infinite' }} />}
          </div>
        )
        : <div data-testid="share-person-text" style={{ fontSize: fontVar(13), color: 'var(--color-text-tertiary)', fontStyle: 'italic' }}>Not typing.</div>}
      <div data-testid="share-person-activity" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: fontVar(11.5), color: live ? 'var(--color-text-secondary)' : 'var(--color-text-tertiary)' }}>
        {live && <span aria-hidden style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--color-status-green)' }} />}
        {status}
      </div>
      <div data-testid="share-person-meta" style={{ fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)' }}>{p.note ?? linkLine(p.mode)}</div>
    </Panel>
  );
}

function OwnerMenu({ on, onToggle, sheet, onClose }: { on: boolean; onToggle: () => void; sheet: boolean; onClose: () => void }) {
  return (
    <Panel sheet={sheet} label="Your typing" testId="share-owner-menu">
      {sheet && <div style={{ display: 'flex', alignItems: 'center' }}><span style={{ fontSize: fontVar(12), fontWeight: 600, color: OWNER_COLOR }}>You</span><CloseX onClose={onClose} /></div>}
      <button type="button" role="switch" aria-checked={on} data-testid="share-typing-toggle" onClick={onToggle}
        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 8, margin: -4, border: 'none', borderRadius: 'var(--radius-md)', background: 'transparent', color: 'var(--color-text-primary)', font: `400 ${fontVar(13)} var(--font-sans)`, cursor: 'pointer', textAlign: 'left' }}>
        {on ? <Eye size={15} color="var(--color-accent)" style={{ flexShrink: 0 }} /> : <EyeSlash size={15} color="var(--color-text-tertiary)" style={{ flexShrink: 0 }} />}
        <span style={{ minWidth: 0 }}>
          Viewers see me type
          <span style={{ display: 'block', fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)' }}>
            {on ? 'On. Viewers see your text as you type.' : 'Off. They see your message after you send it.'}
          </span>
        </span>
        <span aria-hidden style={{ marginLeft: 'auto', flexShrink: 0, width: 30, height: 17, borderRadius: 'var(--radius-pill)', background: on ? 'var(--color-accent)' : 'var(--color-hover)', position: 'relative', transition: 'background .15s' }}>
          <span style={{ position: 'absolute', top: 2, left: on ? 15 : 2, width: 13, height: 13, borderRadius: '50%', background: on ? 'var(--color-on-accent)' : 'var(--color-text-secondary)', transition: 'left .15s' }} />
        </span>
      </button>
    </Panel>
  );
}

function OverflowList({ people, now, sheet, onPick }: { people: PersonView[]; now: number; sheet: boolean; onPick: (id: string) => void }) {
  return (
    <Panel sheet={sheet} label="More people" testId="share-people-more">
      {people.map((p) => (
        <button key={p.id} type="button" data-testid="share-people-more-row" onClick={() => onPick(p.id)}
          style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px', margin: '0 -6px', border: 'none', borderRadius: 'var(--radius-md)', background: 'transparent', cursor: 'pointer', textAlign: 'left', opacity: p.leftAt !== null ? 0.6 : 1 }}>
          <Avatar label={p.self ? 'You' : viewerInitials(p.name)} color={p.color} selected={false} small={p.self} />
          <span style={{ fontSize: fontVar(12.5), fontWeight: 600, color: p.color }}>{p.self ? 'You' : p.name}</span>
          <span style={{ fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)', marginLeft: 'auto', whiteSpace: 'nowrap' }}>{p.draft ? 'typing' : statusOf(p, now)}</span>
        </button>
      ))}
    </Panel>
  );
}

const MORE = '+more';
const ME = 'me';

export function SharePeople({ people, owner, me = true, sheet = false, clearSignal, now: nowFn = Date.now }: {
  people: PersonView[];
  /** The owner's own "You" circle at the end (the owner's page). The viewer page passes false and lists its reader as a `self` person. */
  me?: boolean;
  /** The owner's typing switch; absent when the view has no composer (a CLI thread). */
  owner?: { on: boolean; onToggle: () => void };
  /** Phone: panels open as a sheet over the composer, and fewer circles show. */
  sheet?: boolean;
  /** A person emptied their draft (sent it): their open panel closes. `n` counts the signals. */
  clearSignal?: { id: string; n: number };
  now?: () => number;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [now, setNow] = useState(nowFn);
  const rootRef = useRef<HTMLDivElement>(null);
  const btns = useRef(new Map<string, HTMLButtonElement>());
  // The last text each person typed: the panel keeps it after a pause (a stale draft), until they send or clear.
  const lastText = useRef(new Map<string, string>());
  for (const p of people) if (p.draft) lastText.current.set(p.id, p.draft);

  const close = (focus = false) => {
    const id = open;
    setOpen(null);
    if (focus && id) btns.current.get(id === MORE ? MORE : id)?.focus();
  };

  useEffect(() => {
    if (!clearSignal) return;
    lastText.current.delete(clearSignal.id);
    setOpen((o) => (o === clearSignal.id ? null : o));
  }, [clearSignal]);

  // A person who is gone from the list (the share ended for them) closes their panel.
  useEffect(() => {
    if (open && open !== ME && open !== MORE && !people.some((p) => p.id === open)) setOpen(null);
  }, [people, open]);

  useEffect(() => {
    if (!open) return;
    setNow(nowFn());
    const tick = setInterval(() => setNow(nowFn()), PANEL_TICK_MS);
    const onDown = (e: PointerEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(true); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { clearInterval(tick); document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const { shown, rest } = pickVisible(people, sheet ? PHONE_MAX_CIRCLES : MAX_CIRCLES);
  const toggle = (id: string) => setOpen((o) => (o === id ? null : id));
  const t = open ? now : nowFn();
  const openPerson = open && open !== ME && open !== MORE ? people.find((p) => p.id === open) ?? null : null;
  const setBtn = (id: string) => (el: HTMLButtonElement | null) => { if (el) btns.current.set(id, el); else btns.current.delete(id); };

  return (
    <div ref={rootRef} data-testid="share-bar-people" style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto', flexShrink: 0 }}>
      {shown.map((p) => {
        const sel = open === p.id;
        // While any panel is open the dots hide (the panel would cover them; it says "is typing" itself).
        return (
          <button key={p.id} ref={setBtn(p.id)} type="button" data-testid="share-bar-person" data-person={p.id} data-mode={p.mode ?? undefined}
            data-left={p.leftAt !== null ? '1' : undefined} aria-label={personLabel(p, t)} aria-expanded={sel} title={p.self ? 'You' : p.name}
            onClick={() => toggle(p.id)} style={circleBtn}>
            <Avatar label={p.self ? 'You' : viewerInitials(p.name)} color={p.color} selected={sel} dim={p.leftAt !== null} small={p.self} />
            {p.draft && !open && (
              <span data-testid="share-typing-dots" aria-hidden style={{
                position: 'absolute', bottom: 'calc(100% + 5px)', left: '50%', transform: 'translateX(-50%)', display: 'flex', gap: 3, padding: '4px 7px',
                background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-lg)', boxShadow: '0 4px 14px var(--color-shadow)', pointerEvents: 'none',
              }}>
                <Dots color={p.color} />
              </span>
            )}
          </button>
        );
      })}
      {rest.length > 0 && (
        <button ref={setBtn(MORE)} type="button" data-testid="share-people-more-button" aria-label={`${rest.length} more ${rest.length === 1 ? 'person' : 'people'}`} aria-expanded={open === MORE}
          onClick={() => toggle(MORE)}
          style={{ ...circleBtn, width: SIZE, height: SIZE, alignItems: 'center', justifyContent: 'center', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', color: 'var(--color-text-secondary)', font: `600 ${fontVar(10)} var(--font-sans)` }}>
          +{rest.length}
        </button>
      )}
      {me && <button ref={setBtn(ME)} type="button" data-testid="share-bar-person" data-person="owner" aria-expanded={owner ? open === ME : undefined}
        aria-label={owner ? `You, viewers ${owner.on ? 'see' : 'do not see'} you type` : 'You'} title="You"
        onClick={owner ? () => toggle(ME) : undefined} style={{ ...circleBtn, cursor: owner ? 'pointer' : 'default' }}>
        <Avatar label="You" color={OWNER_COLOR} selected={open === ME} small />
        {owner && (
          <span data-testid="share-owner-eye" data-on={owner.on ? '1' : '0'} aria-hidden style={{
            position: 'absolute', right: -4, bottom: -4, width: 15, height: 15, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: 'var(--color-pane)', border: `1px solid ${owner.on ? 'color-mix(in srgb, var(--color-accent) 60%, transparent)' : 'var(--color-border-strong)'}`,
            color: owner.on ? 'var(--color-accent)' : 'var(--color-text-tertiary)',
          }}>
            {owner.on ? <Eye size={9} weight="bold" /> : <EyeSlash size={9} weight="bold" />}
          </span>
        )}
      </button>}
      {openPerson && <PersonPanel p={openPerson} text={openPerson.leftAt === null ? openPerson.draft ?? lastText.current.get(openPerson.id) ?? null : null} now={t} sheet={sheet} onClose={() => close(true)} />}
      {open === ME && owner && <OwnerMenu on={owner.on} onToggle={owner.onToggle} sheet={sheet} onClose={() => close(true)} />}
      {open === MORE && <OverflowList people={rest} now={t} sheet={sheet} onPick={(id) => setOpen(id)} />}
    </div>
  );
}
