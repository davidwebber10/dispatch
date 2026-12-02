import { useEffect, useState } from 'react';
import { acquireShareSocket, type ShareSocket } from '../api/share-socket';
import { useLiveShare } from '../stores/shares';
import { useFeature } from '../lib/profile';

/**
 * The share socket of a thread (api/share-socket.ts), open only while the thread has a live share.
 * Null otherwise. Every caller of the same thread shares one socket: the live drafts use it, and the
 * presence layer can take it too (`send` and `subscribe`).
 */
export function useShareSocket(terminalId: string | null | undefined): ShareSocket | null {
  const allowed = useFeature('share');
  const share = useLiveShare(allowed ? terminalId : null);
  const live = !!share;
  const [socket, setSocket] = useState<ShareSocket | null>(null);
  useEffect(() => {
    if (!terminalId || !live) { setSocket(null); return; }
    const s = acquireShareSocket(terminalId);
    setSocket({ send: s.send, subscribe: s.subscribe });
    return () => { s.release(); setSocket(null); };
  }, [terminalId, live]);
  return socket;
}
