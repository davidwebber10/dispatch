import { useEffect, useState, useSyncExternalStore } from 'react';
import { acquireShareSocket, type ShareSocket } from '../api/share-socket';
import { useLiveShare } from '../stores/shares';
import { useViewing } from '../stores/viewing';
import { useFeature } from '../lib/profile';

function subscribeVisibility(fn: () => void) {
  document.addEventListener('visibilitychange', fn);
  return () => document.removeEventListener('visibilitychange', fn);
}
const pageVisible = () => document.visibilityState !== 'hidden';

/** Is the owner on this thread now: it is the thread they look at, and the page is not hidden. */
export function useOwnerHere(terminalId: string | null | undefined): boolean {
  const viewing = useViewing((s) => s.id);
  const visible = useSyncExternalStore(subscribeVisibility, pageVisible, () => true);
  return !!terminalId && viewing === terminalId && visible;
}

export type ShareSocketHandle = ShareSocket & {
  /** The owner is on this thread: `send` works. Off it, `send` drops every frame. */
  active: boolean;
};

/**
 * The share socket of a thread (api/share-socket.ts), open only while the thread has a live share.
 * Null otherwise. Every caller of the same thread shares one socket: the live drafts use it, and the
 * presence layer can take it too (`send` and `subscribe`).
 *
 * The owner's frames go out only while the owner is on this thread (useOwnerHere). On leaving it the
 * socket sends one clear (pointer, selection, draft) and then nothing until the owner returns. A
 * thread with no live share opens no socket and sends nothing.
 */
export function useShareSocket(terminalId: string | null | undefined): ShareSocketHandle | null {
  const allowed = useFeature('share');
  const share = useLiveShare(allowed ? terminalId : null);
  const live = !!share;
  const here = useOwnerHere(terminalId);
  const [held, setHeld] = useState<ReturnType<typeof acquireShareSocket> | null>(null);
  useEffect(() => {
    if (!terminalId || !live) { setHeld(null); return; }
    const s = acquireShareSocket(terminalId);
    setHeld(s);
    return () => { s.release(); setHeld(null); };
  }, [terminalId, live]);
  useEffect(() => { held?.setActive(here); }, [held, here]);
  const [handle, setHandle] = useState<ShareSocketHandle | null>(null);
  useEffect(() => { setHandle(held ? { send: held.send, subscribe: held.subscribe, active: here } : null); }, [held, here]);
  return handle;
}
