import { useEffect, useMemo, useRef, useState } from 'react';
import { Broadcast, Hourglass } from '@phosphor-icons/react';
import { useTabs, findTerminal } from '../../stores/tabs';
import { liveLinks, useLiveShares } from '../../stores/shares';
import { useRoomViewers, useShareSocket } from '../../hooks/useShareSocket';
import { turnRuns, type ShareMode } from '../../api/share';
import { useFeature } from '../../lib/profile';
import { fontVar } from '../../lib/fontSize';
import { viewerColor } from '../../lib/shareViewers';
import { useIsMobile } from '../../hooks/useIsMobile';
import { IconButton } from '../ui';
import { ShareThreadModal } from './ShareThreadModal';
import { useViewerColors } from './useViewerColor';
import { viewerColorOf } from '../../share/colors';
import { createDraftThrottle, ownerDraftsOn, setOwnerDraftsOn, useViewerDrafts, type LiveDraft } from './liveDrafts';
import { usePeopleActivity, useRoster, type RosterInput } from './peopleActivity';
import { SharePeople, type PersonView } from './SharePeople';

/** Shown over the bar while a viewer's turn runs (security review): the owner's message queues behind it. */
export const VIEWER_TURN_NOTICE = "A viewer's message is running. Your message waits until it ends.";

/**
 * The share bar (owner, 2026-12-01): one section at the bottom of a shared thread, under the
 * composer (Pretty, and a CLI thread on a phone) or under the terminal (a CLI thread on the
 * desktop). It shows the status at the left (Live, the link tag, Always allow) and the people as circles
 * at the right (SharePeople, owner decision 2026-12-01): three dots over a person who types, a click
 * for their live text and whether they are viewing now, and your own circle for the "Viewers see me
 * type" switch. The share icon opens the Share dialog. Nothing shows while the thread has no live link.
 *
 * A thread can have two links (View only and Interact, 2026-12-01). The bar lists the viewers of
 * both, in join order; a person's panel names their link. The owner's typing goes to both rooms.
 *
 * `ownerDraft`: the owner's composer text, for a view with a composer of its own (Pretty). Without
 * it (a CLI thread, whose terminal echo shows the typing) there is no typing switch.
 */
/** Side padding: the bar's content lines up with the composer's 768 px column, the top line stays full width. */
export const BAR_SIDE = 'max(12px, calc((100% - 768px) / 2))';

export function ShareBar({ terminalId, ownerDraft, safeBottom = false }: { terminalId: string; ownerDraft?: string; /** The bar is the last thing on the screen: it takes the phone's safe-area inset. */ safeBottom?: boolean }) {
  const allowed = useFeature('share');
  const shares = useLiveShares(allowed ? terminalId : null);
  const links = liveLinks(shares);
  // The owner's typing switch and the viewer's turn belong to the Interact link when there is one.
  const share = shares.interact ?? shares.view;
  const tab = useTabs((s) => findTerminal(s.byProject, terminalId));
  const socket = useShareSocket(allowed ? terminalId : null);
  const [clearSignal, setClearSignal] = useState<{ id: string; n: number } | undefined>(undefined);
  const drafts = useViewerDrafts(socket, (id) => setClearSignal((c) => ({ id, n: (c?.n ?? 0) + 1 })));
  const activity = usePeopleActivity(socket);
  const phone = useIsMobile();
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

  const byId = new Map<string, LiveDraft>(drafts.map((d) => [d.who.id, d]));
  // Each link's viewers: the socket's latest list when it has one, else the share list's.
  const viewers = links.flatMap((l) => (rooms[l.mode] ?? l.viewers).map((v) => ({ ...v, mode: l.mode })));
  // A viewer who types but is not in the list yet (the list event is late) still shows.
  const current: RosterInput[] = [
    ...viewers.map((v) => ({ id: v.vid, name: v.name, mode: v.mode as ShareMode | null, color: colors[v.vid] ?? viewerColor(v) })),
    ...drafts.filter((d) => !viewers.some((v) => v.vid === d.who.id)).map((d) => ({ id: d.who.id, name: d.who.name, mode: d.mode, color: viewerColorOf(d.who.id, d.who.color) })),
  ];
  const roster = useRoster(current, links.map((l) => l.id).sort().join(','));

  if (!allowed || !share || !tab) return null;

  const toggleTyping = () => {
    const on = !showTyping;
    setShowTyping(on);
    setOwnerDraftsOn(share.id, on);
    if (on) { lastSent.current = ''; } else { throttle.push(''); lastSent.current = ''; }
  };
  const people: PersonView[] = roster.map((r) => {
    const a = activity[r.id];
    return {
      id: r.id, name: r.name, color: r.color, mode: r.mode, leftAt: r.leftAt,
      draft: r.leftAt === null ? byId.get(r.id)?.text ?? null : null,
      visible: r.leftAt === null ? a?.visible ?? null : false,
      // No report yet (an older viewer page): the time this page first saw them.
      lastActiveAt: a ? a.lastActiveAt : r.seenAt,
    };
  });
  const modeTag = shares.view && shares.interact ? 'View + Interact' : shares.interact ? 'Interact' : 'View only';
  const online = links.every((l) => l.hostOnline);
  const turn = turnRuns(shares.interact);
  const tagStyle = { flexShrink: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', font: `500 ${fontVar(9.5)} var(--font-mono)`, letterSpacing: '0.6px', textTransform: 'uppercase', borderRadius: 'var(--radius-xs)', padding: '1px 5px' } as const;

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
      style={{ position: 'relative', flexShrink: 0, borderTop: '1px solid var(--color-border)', background: 'var(--color-pane)', padding: safeBottom ? `6px ${BAR_SIDE} max(6px, var(--composer-safe-bottom, env(safe-area-inset-bottom)))` : `6px ${BAR_SIDE}`, display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexWrap: 'nowrap' }}>
      <IconButton size="sm" label="Share settings" icon={<Broadcast size={15} weight="bold" color="var(--color-accent)" />} onClick={() => setOpen(true)} />
      <span data-testid="share-bar-status" title={online ? 'Connected to the share server' : 'Not connected to the share server'}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)', flexShrink: 0 }}>
        <span aria-hidden style={{ width: 6, height: 6, borderRadius: '50%', background: online ? 'var(--color-status-green)' : 'var(--color-status-red)' }} />
        {online ? 'Live' : 'Offline'}
      </span>
      <span data-testid="share-bar-mode" title={modeTag} style={{ ...tagStyle, color: 'var(--color-text-tertiary)', border: '1px solid var(--color-border-strong)' }}>{modeTag}</span>
      {shares.interact?.approval === 'allow' && (
        <span data-testid="share-bar-allow" title="Viewer messages go straight to the agent with no check"
          style={{ ...tagStyle, fontWeight: 600, color: 'var(--color-status-red)', border: '1px solid color-mix(in srgb, var(--color-status-red) 60%, transparent)', background: 'color-mix(in srgb, var(--color-status-red) 10%, transparent)' }}>
          Always allow
        </span>
      )}
      {people.length === 0 && <span data-testid="share-bar-empty" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: fontVar(12), color: 'var(--color-text-tertiary)' }}>No one has joined yet</span>}
      <SharePeople people={people} sheet={phone} clearSignal={clearSignal}
        owner={ownerDraft !== undefined ? { on: showTyping, onToggle: toggleTyping } : undefined} />
      {open && <ShareThreadModal tab={tab} onClose={() => setOpen(false)} />}
    </section>
    </>
  );
}
