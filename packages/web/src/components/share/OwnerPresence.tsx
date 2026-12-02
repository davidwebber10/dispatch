import { useCallback, useEffect, useMemo, useState } from 'react';
import { frameMode, type ShareFrame, type ShareSocket } from '../../api/share-socket';
import type { ShareMode } from '../../api/share';
import { useShareSocket } from '../../hooks/useShareSocket';
import { useIsMobile } from '../../hooks/useIsMobile';
import { viewerColorOf } from '../../share/colors';
import { cleanAnchor, cleanRange, cleanWho } from '../../share/state';
import { PresenceLayer, usePresenceSender, finePointer, type CellGrid, type PresenceKind, type PresencePeer, type PresenceUpdate } from '../../share/presence';

/**
 * The owner's side of presence (share a thread live, spec 2026-12-01, "Presence"): on a desktop, while
 * the thread has a live link, the owner sees each viewer's pointer (the arrow in the viewer's colour,
 * the name under it) and highlight, from both links at once, and sends their own pointer and
 * selection to every room. Same layer and same look as the viewer page (share/presence).
 *
 * Off on a phone or a touch screen, and on a thread with no live link (no socket is opened). The
 * owner's frames go out only while the owner is on this thread (useShareSocket: `active`) and the
 * window has the focus; on blur, on leaving the thread and when the share ends, one clear
 * (`{ cursor: null, sel: null }`) goes out and then nothing.
 *
 * Place it INSIDE the positioned container that holds the content (the chat's scrolling viewport,
 * the terminal's frame): the layer draws at the container's content origin.
 */
export interface OwnerPresenceProps {
  terminalId: string;
  kind: PresenceKind;
  container: HTMLElement | null;
  /** The xterm Terminal, for kind 'cli'. */
  term?: (CellGrid & { onSelectionChange?: (cb: () => void) => { dispose(): void } }) | null;
}

/** One viewer on the owner's screen, and the link (room) they came from. */
export type OwnerPeer = PresencePeer & { mode: ShareMode | null };
export type OwnerPeers = Record<string, OwnerPeer>;
export const NO_PEERS: OwnerPeers = Object.freeze({}) as OwnerPeers;

/**
 * The viewers' presence from the owner socket's frames. A viewer's colour is the one viewer colour
 * (share/colors.ts viewerColorOf), never a colour a frame makes up. Cursor null and selection null
 * removes the viewer; a `viewers` frame of a link removes that link's people who left.
 */
export function peersReducer(s: OwnerPeers, f: ShareFrame, now: number): OwnerPeers {
  if (f.t === 'presence') {
    const who = cleanWho(f.who);
    if (!who || who.id === 'owner') return s;
    const cursor = cleanAnchor(f.cursor);
    const sel = cleanRange(f.sel);
    if (!cursor && !sel) {
      if (!(who.id in s)) return s;
      const next = { ...s };
      delete next[who.id];
      return next;
    }
    return { ...s, [who.id]: { who: { ...who, color: viewerColorOf(who.id, who.color) }, cursor, sel, at: now, mode: frameMode(f) } };
  }
  if (f.t === 'viewers') {
    const mode = frameMode(f);
    if (!mode || !Array.isArray(f.list)) return s;
    const ids = new Set((f.list as unknown[]).map((v) => (v && typeof v === 'object' ? (v as { vid?: unknown }).vid : null)));
    let changed = false;
    const next: OwnerPeers = {};
    for (const [id, p] of Object.entries(s)) {
      if (p.mode === mode && !ids.has(id)) changed = true;
      else next[id] = p;
    }
    return changed ? next : s;
  }
  return s;
}

/** The viewers' presence on a share socket (none while it is null). */
export function useOwnerPeers(socket: Pick<ShareSocket, 'subscribe'> | null): OwnerPeers {
  const [peers, setPeers] = useState<OwnerPeers>(NO_PEERS);
  const subscribe = socket?.subscribe;
  useEffect(() => {
    setPeers(NO_PEERS);
    if (!subscribe) return;
    return subscribe((f) => setPeers((s) => peersReducer(s, f, Date.now())));
  }, [subscribe]);
  return peers;
}

/** Does this window have the focus now. */
export function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(() => { try { return document.hasFocus(); } catch { return true; } });
  useEffect(() => {
    const on = () => setFocused(true);
    const off = () => setFocused(false);
    window.addEventListener('focus', on);
    window.addEventListener('blur', off);
    return () => { window.removeEventListener('focus', on); window.removeEventListener('blur', off); };
  }, []);
  return focused;
}

/** A desktop with a mouse: the app's desktop layout and `(pointer: fine)`. */
export function useDesktopPointer(): boolean {
  const mobile = useIsMobile();
  const [fine, setFine] = useState(finePointer);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(pointer: fine)');
    const on = () => setFine(!!mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return !mobile && fine;
}

export function OwnerPresence({ terminalId, kind, container, term = null }: OwnerPresenceProps) {
  const desktop = useDesktopPointer();
  // No socket on a phone: the owner neither sees nor sends pointers there.
  const socket = useShareSocket(desktop ? terminalId : null);
  const focused = useWindowFocused();
  const peers = useOwnerPeers(socket);
  const list = useMemo(() => Object.values(peers).map(({ who, cursor, sel, at }) => ({ who, cursor, sel, at })), [peers]);
  const send = useCallback((u: PresenceUpdate) => { socket?.send({ t: 'presence', cursor: u.cursor, sel: u.sel }); }, [socket]);
  usePresenceSender(socket ? container : null, send, { kind, term, enabled: !!socket?.active && focused });
  if (!socket || !container) return null;
  return <PresenceLayer peers={list} container={container} kind={kind} term={term} />;
}

/**
 * OwnerPresence with the element it is rendered in as its container. For a container that takes no
 * ref: MessageScroller.Viewport is a function component without forwardRef, and on React 18 a `ref`
 * on it is dropped. A hidden marker finds its parent element.
 */
export function OwnerPresenceInParent(props: Omit<OwnerPresenceProps, 'container'>) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  return (<>
    <span hidden data-presence-marker="" ref={(el) => setContainer(el?.parentElement ?? null)} />
    <OwnerPresence {...props} container={container} />
  </>);
}
