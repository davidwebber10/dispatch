import { useCallback, useState } from 'react';
import type { ScrollFrame } from '../../share/protocol';
import { useRoomViewers, useShareSocket } from '../../hooks/useShareSocket';
import { liveLinks, useLiveShares } from '../../stores/shares';
import { useFeature } from '../../lib/profile';
import { roomHasViewers, useOwnerScrollSender } from '../../share/follow/useOwnerScrollSender';

/**
 * Follow the owner's scroll (owner 2026-12-02), the owner's side: while the thread has a live link with a
 * viewer in it and the owner is on the thread, where the chat is scrolled to goes out (by content, at most
 * 10 a second, only on a change). A viewer who ticks "Follow David's scroll" goes there. On a phone too:
 * unlike the pointer, scrolling is not a mouse thing.
 *
 * Rendered inside the chat's scrolling viewport (MessageScroller.Viewport takes no ref on React 18): a hidden
 * marker finds its parent element, as OwnerPresenceInParent does.
 */
export function OwnerScrollInParent({ terminalId }: { terminalId: string }) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const allowed = useFeature('share');
  const socket = useShareSocket(allowed ? terminalId : null);
  const shares = useLiveShares(allowed ? terminalId : null);
  const rooms = useRoomViewers(socket);
  const viewers = roomHasViewers(rooms, liveLinks(shares).map((l) => ({ mode: l.mode, viewers: l.viewers })));
  const send = useCallback((f: ScrollFrame) => socket?.send(f) ?? false, [socket]);
  useOwnerScrollSender(container, send, !!socket?.active && viewers);
  return <span hidden data-scroll-marker="" ref={(el) => setContainer(el?.parentElement ?? null)} />;
}
