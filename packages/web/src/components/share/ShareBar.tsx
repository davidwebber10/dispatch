import { useEffect, useMemo, useRef, useState } from 'react';
import { Broadcast, ChatCircleText, Eye, EyeSlash, Hourglass } from '@phosphor-icons/react';
import { useTabs, findTerminal } from '../../stores/tabs';
import { liveLinks, useLiveShares } from '../../stores/shares';
import { useRoomViewers, useShareSocket } from '../../hooks/useShareSocket';
import { turnRuns, type ShareMode } from '../../api/share';
import { useFeature } from '../../lib/profile';
import { fontVar } from '../../lib/fontSize';
import { viewerColor, viewerInitials } from '../../lib/shareViewers';
import { viewerColorOf } from '../../share/colors';
import type { ShareFrame } from '../../api/share-socket';
import { IconButton } from '../ui';
import { ShareThreadModal } from './ShareThreadModal';
import { createDraftThrottle, ownerDraftsOn, setOwnerDraftsOn, useViewerDrafts, type LiveDraft } from './liveDrafts';

/** Shown over the bar while a viewer's turn runs (security review): the owner's message queues behind it. */
export const VIEWER_TURN_NOTICE = "A viewer's message is running. Your message waits until it ends.";

/** The owner's color in the bar. The daemon sends the owner's pointer as #0090ff (spec); this is the theme's blue. */
const OWNER_COLOR = 'var(--color-status-blue)';

/**
 * The colors the room gave each viewer, learned from their presence and draft frames (the viewers
 * list has none), through viewerColorOf: a frame's colour counts only when it is a room colour.
 */
function useViewerColors(subscribe: ((fn: (f: ShareFrame) => void) => () => void) | undefined): Record<string, string> {
  const [colors, setColors] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!subscribe) return;
    return subscribe((f) => {
      const who = f.who as { id?: unknown; color?: unknown } | undefined;
      if ((f.t !== 'presence' && f.t !== 'draft') || !who || typeof who.id !== 'string' || typeof who.color !== 'string') return;
      const id = who.id, color = viewerColorOf(who.id, who.color);
      setColors((c) => (c[id] === color ? c : { ...c, [id]: color }));
    });
  }, [subscribe]);
  return colors;
}

function Initials({ name, color }: { name: string; color: string }) {
  return (
    <span aria-hidden data-testid="share-bar-avatar"
      style={{ width: 20, height: 20, flexShrink: 0, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: color, color: 'var(--color-on-accent)', font: `600 ${fontVar(9)} var(--font-sans)` }}>
      {viewerInitials(name)}
    </span>
  );
}

/**
 * One person in the bar: their circle and name, and while they type, their draft on the same line.
 * `mode`: the link they joined by. A viewer on the Interact link gets a small "can send" mark.
 */
function Person({ id, name, color, draft, mode }: { id: string; name: string; color: string; draft?: string; mode?: ShareMode | null }) {
  return (
    <span data-testid="share-bar-person" data-person={id} data-mode={mode ?? undefined}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: draft ? 'min(100%, 420px)' : 180, flex: draft ? '1 1 220px' : '0 1 auto' }}>
      <Initials name={name} color={color} />
      <span style={{ fontSize: fontVar(12.5), fontWeight: 600, color, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 120, flexShrink: 0 }}>{name}</span>
      {mode === 'interact' && (
        <span data-testid="share-bar-can-send" role="img" aria-label="Can send" title="Can send messages (Interact link)"
          style={{ display: 'inline-flex', flexShrink: 0, color: 'var(--color-text-tertiary)' }}>
          <ChatCircleText size={13} weight="bold" />
        </span>
      )}
      {draft && (
        <span data-testid="share-bar-draft"
          style={{
            minWidth: 0, flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', fontSize: fontVar(12.5), color: 'var(--color-text-tertiary)',
            WebkitMaskImage: 'linear-gradient(to right, black calc(100% - 24px), transparent)', maskImage: 'linear-gradient(to right, black calc(100% - 24px), transparent)',
          }}>
          {draft}
          <span aria-hidden style={{ display: 'inline-block', width: 1.5, height: '1em', marginLeft: 1, verticalAlign: '-0.15em', background: 'var(--color-text-secondary)', animation: 'dispatchBlink 1s step-end infinite' }} />
        </span>
      )}
    </span>
  );
}

/**
 * The share bar (owner, 2026-12-01): one section at the bottom of a shared thread, under the
 * composer (Pretty, and a CLI thread on a phone) or under the terminal (a CLI thread on the
 * desktop). It shows who is here (the owner and each viewer, in their pointer color), which links
 * are live and whether the Mac is connected to their rooms, each person's live draft as they type,
 * and the owner's own "show my typing" switch. The share icon opens the Share dialog. Nothing shows
 * while the thread has no live link.
 *
 * A thread can have two links (View only and Interact, 2026-12-01). The bar lists the viewers of
 * both; a viewer on the Interact link has a "can send" mark. The owner's typing goes to both rooms.
 *
 * `ownerDraft`: the owner's composer text, for a view with a composer of its own (Pretty). Without
 * it (a CLI thread, whose terminal echo shows the typing) there is no typing switch.
 */
export function ShareBar({ terminalId, ownerDraft, safeBottom = false }: { terminalId: string; ownerDraft?: string; /** The bar is the last thing on the screen: it takes the phone's safe-area inset. */ safeBottom?: boolean }) {
  const allowed = useFeature('share');
  const shares = useLiveShares(allowed ? terminalId : null);
  const links = liveLinks(shares);
  // The owner's typing switch and the viewer's turn belong to the Interact link when there is one.
  const share = shares.interact ?? shares.view;
  const tab = useTabs((s) => findTerminal(s.byProject, terminalId));
  const socket = useShareSocket(allowed ? terminalId : null);
  const drafts = useViewerDrafts(socket);
  const colors = useViewerColors(socket?.subscribe);
  const rooms = useRoomViewers(socket);
  const [open, setOpen] = useState(false);
  const shareId = share?.id ?? null;
  const [showTyping, setShowTyping] = useState(false);
  useEffect(() => { setShowTyping(shareId ? ownerDraftsOn(shareId) : false); }, [shareId]);

  // The owner's typing goes out only while the switch is on: throttled, and empty on send or clear.
  const sendRef = useRef(socket); sendRef.current = socket;
  const throttle = useMemo(() => createDraftThrottle((text) => { sendRef.current?.send({ t: 'draft', text }); }), []);
  // Only while the owner is on this thread (useShareSocket): off it, nothing goes out.
  const broadcasting = showTyping && ownerDraft !== undefined && !!socket?.active;
  const lastSent = useRef('');
  // Back on the thread (or the switch turned on): the draft goes out again from scratch.
  useEffect(() => { if (!broadcasting) { throttle.cancel(); lastSent.current = ''; } }, [broadcasting, throttle]);
  useEffect(() => {
    if (!broadcasting) return;
    if (ownerDraft === lastSent.current) return;
    lastSent.current = ownerDraft ?? '';
    throttle.push(ownerDraft ?? '');
  }, [broadcasting, ownerDraft, throttle]);
  useEffect(() => () => throttle.cancel(), [throttle]);

  if (!allowed || !share || !tab) return null;

  const toggleTyping = () => {
    const on = !showTyping;
    setShowTyping(on);
    setOwnerDraftsOn(share.id, on);
    if (on) { lastSent.current = ''; } else { throttle.push(''); lastSent.current = ''; }
  };
  const byId = new Map<string, LiveDraft>(drafts.map((d) => [d.who.id, d]));
  // Each link's viewers: the socket's latest list when it has one, else the share list's.
  const viewers = links.flatMap((l) => (rooms[l.mode] ?? l.viewers).map((v) => ({ ...v, mode: l.mode })));
  // A viewer who types but is not in the list yet (the list event is late) still shows.
  const people = [
    ...viewers.map((v) => ({ id: v.vid, name: v.name, mode: v.mode as ShareMode | null, color: colors[v.vid] ?? viewerColor(v) })),
    ...drafts.filter((d) => !viewers.some((v) => v.vid === d.who.id)).map((d) => ({ id: d.who.id, name: d.who.name, mode: d.mode, color: viewerColorOf(d.who.id, d.who.color) })),
  ];
  const n = viewers.length;
  const modeTag = shares.view && shares.interact ? 'View + Interact' : shares.interact ? 'Interact' : 'View only';
  const online = links.every((l) => l.hostOnline);
  const turn = turnRuns(shares.interact);

  return (
    <>
    {turn && (
      <div role="status" data-testid="share-viewer-turn-notice"
        style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, padding: '6px 14px', borderTop: '1px solid var(--color-border)', background: 'color-mix(in srgb, var(--color-status-yellow) 10%, var(--color-pane))', fontSize: fontVar(12.5), color: 'var(--color-text-primary)' }}>
        <Hourglass size={14} weight="bold" color="var(--color-status-yellow)" style={{ flexShrink: 0 }} />
        {VIEWER_TURN_NOTICE}
      </div>
    )}
    <section aria-label="Share" data-testid="share-bar"
      style={{ flexShrink: 0, borderTop: '1px solid var(--color-border)', background: 'var(--color-pane)', padding: safeBottom ? '6px 12px max(6px, var(--composer-safe-bottom, env(safe-area-inset-bottom)))' : '6px 12px', display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexWrap: 'wrap' }}>
      <IconButton size="sm" label="Share settings" icon={<Broadcast size={15} weight="bold" color="var(--color-accent)" />} onClick={() => setOpen(true)} />
      <span data-testid="share-bar-status" title={online ? 'Connected to the share server' : 'Not connected to the share server'}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)', flexShrink: 0 }}>
        <span aria-hidden style={{ width: 6, height: 6, borderRadius: '50%', background: online ? 'var(--color-status-green)' : 'var(--color-status-red)' }} />
        {online ? 'Live' : 'Offline'}
      </span>
      {shares.interact?.approval === 'allow' && (
        <span data-testid="share-bar-allow" title="Viewer messages go straight to the agent with no check"
          style={{ flexShrink: 0, font: `600 ${fontVar(9.5)} var(--font-mono)`, letterSpacing: '0.6px', textTransform: 'uppercase', color: 'var(--color-status-red)', border: '1px solid color-mix(in srgb, var(--color-status-red) 60%, transparent)', background: 'color-mix(in srgb, var(--color-status-red) 10%, transparent)', borderRadius: 'var(--radius-xs)', padding: '1px 5px' }}>
          Always allow
        </span>
      )}
      <span data-testid="share-bar-mode" style={{ flexShrink: 0, font: `500 ${fontVar(9.5)} var(--font-mono)`, letterSpacing: '0.6px', textTransform: 'uppercase', color: 'var(--color-text-tertiary)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-xs)', padding: '1px 5px' }}>{modeTag}</span>
      <div data-testid="share-bar-people" style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 1, minWidth: 0, flexWrap: 'wrap' }}>
        <Person id="owner" name="You" color={OWNER_COLOR} />
        {people.map((p) => <Person key={`${p.mode ?? ''}:${p.id}`} id={p.id} name={p.name} color={p.color} mode={p.mode} draft={byId.get(p.id)?.text} />)}
        {n === 0 && drafts.length === 0 && <span style={{ fontSize: fontVar(12), color: 'var(--color-text-tertiary)' }}>No one has joined yet</span>}
      </div>
      {ownerDraft !== undefined && (
        <button type="button" role="switch" aria-checked={showTyping} data-testid="share-typing-toggle" onClick={toggleTyping}
          title={showTyping ? 'Viewers see what you type before you send it' : 'Viewers see your message only after you send it'}
          style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 6, height: 26, padding: '0 8px', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-sm)', background: showTyping ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : 'transparent', color: showTyping ? 'var(--color-accent)' : 'var(--color-text-secondary)', font: `500 ${fontVar(12)} var(--font-sans)`, cursor: 'pointer', whiteSpace: 'nowrap' }}>
          {showTyping ? <Eye size={14} /> : <EyeSlash size={14} />}
          {showTyping ? `Visible to ${n} ${n === 1 ? 'person' : 'people'}` : 'Your typing is private'}
        </button>
      )}
      {open && <ShareThreadModal tab={tab} onClose={() => setOpen(false)} />}
    </section>
    </>
  );
}
