import { useEffect } from 'react';
import type { ShareSocket } from '../../api/share-socket';
import { useShareSocket } from '../../hooks/useShareSocket';
import { useFeature } from '../../lib/profile';
import { useThreadToolCallsShown } from '../../lib/toolCallsMode';

/** A frame the socket could not send (not open yet, or reconnecting): tried again after this. */
const RETRY_MS = 500;

/**
 * Viewers follow the owner's "show or hide tool calls" choice (owner 2026-12-02), the owner's side: while the
 * owner is on the thread and it has a live link, its choice goes to the daemon on the share socket
 * (`{ t: 'tool-calls', shown }`), at once, on each change, and again each time the daemon's socket (re)connects
 * (the daemon sends `viewers` on each connect). The daemon keeps it per share and sends it in the state frame.
 */
export function useOwnerToolCallsSender(socket: (Pick<ShareSocket, 'send' | 'subscribe'> & { active: boolean }) | null, shown: boolean): void {
  const send = socket?.send;
  const subscribe = socket?.subscribe;
  const active = !!socket?.active;
  useEffect(() => {
    if (!send || !subscribe || !active) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const push = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (send({ t: 'tool-calls', shown }) === false) timer = setTimeout(push, RETRY_MS);
    };
    push();
    const off = subscribe((f) => { if (f.t === 'viewers') push(); });
    return () => { off(); if (timer) clearTimeout(timer); };
  }, [send, subscribe, active, shown]);
}

/** Mounted in the owner's Pretty chat: sends the thread's tool-calls choice to its live links. Draws nothing. */
export function OwnerToolCalls({ terminalId }: { terminalId: string }) {
  const allowed = useFeature('share');
  const socket = useShareSocket(allowed ? terminalId : null);
  const shown = useThreadToolCallsShown(terminalId);
  useOwnerToolCallsSender(socket, shown);
  return null;
}
