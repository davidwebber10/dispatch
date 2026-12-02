// Live tests under protocol 2: a test socket plays the daemon (host) or the viewer page with the real seals
// (packages/core/src/share/e2e.ts and packages/web/src/share/e2e.ts). Frames are sealed on send and opened on
// receipt, in order; `wire` keeps every frame the relay sent and `sent` every frame the relay got, as text on the
// wire, so a test can look for plaintext there.
import { createHash } from 'node:crypto';
import type WebSocket from 'ws';
import { ShareSeal, newShareKey } from '../../../packages/core/src/share/e2e';
import { PageSeal } from '../../../packages/web/src/share/e2e';
import { nameKey } from '../src/protocol';

export const TEST_PIN = 'K7Q2M4XP';
const keys = new Map<string, string>();
const hostSeals = new Map<string, ShareSeal>();

/** A share whose key another party made (the real daemon, in live-service.test.ts). */
export function useKey(shareId: string, key: string): void { keys.set(shareId, key); }
export function keyOf(shareId: string): string {
  let k = keys.get(shareId);
  if (!k) keys.set(shareId, k = newShareKey());
  return k;
}
/** One daemon seal per share (its counter keeps rising across host sockets). */
export function hostSealOf(shareId: string, pin = TEST_PIN): ShareSeal {
  let s = hostSeals.get(shareId);
  if (!s) hostSeals.set(shareId, s = new ShareSeal({ shareId, key: keyOf(shareId), pin }));
  return s;
}
export async function pageSealOf(shareId: string, vid: string, pin = TEST_PIN): Promise<PageSeal> {
  const p = await PageSeal.create(shareId, keyOf(shareId), pin);
  p.vid = vid;
  return p;
}
export const ownerNameHash = (pinSalt: string, name: string) => createHash('sha256').update(`${pinSalt}|${nameKey(name)}`).digest('hex');

interface SockLike { ws: WebSocket; frames: any[]; send(f: unknown): void; waiters?: Array<() => void> }
export type Sealed<T> = T & { wire: string[]; sent: string[] };

/** Seal and open a test socket's frames as the daemon ('host') or a viewer page ('viewer') would. */
export function sealSock<T extends SockLike>(sock: T, side: 'host' | 'viewer', shareId: string, pin = TEST_PIN): Sealed<T> {
  const s = sock as Sealed<T>;
  s.wire = [];
  s.sent = [];
  const host = side === 'host' ? hostSealOf(shareId, pin) : null;
  const page = side === 'viewer' ? PageSeal.create(shareId, keyOf(shareId), pin) : null;
  let inChain: Promise<unknown> = Promise.resolve();
  let outChain: Promise<unknown> = Promise.resolve();
  sock.ws.removeAllListeners('message');
  sock.ws.on('message', (d) => {
    const text = String(d);
    s.wire.push(text);
    inChain = inChain.then(async () => {
      let f: any;
      try { f = JSON.parse(text); } catch { return; }
      let o: unknown;
      if (host) o = host.openRoom(f);
      else {
        const p = await page!;
        if (f && f.t === 'hello') p.vid = f.vid;
        o = await p.openRoom(f);
      }
      if (o) { s.frames.push(o); s.waiters?.splice(0).forEach((w) => w()); }
    });
  });
  const rawSend = (text: string) => { s.sent.push(text); sock.ws.send(text); };
  s.send = (f: unknown) => {
    if (typeof f === 'string') { outChain = outChain.then(() => rawSend(f)); return; }
    outChain = outChain.then(async () => {
      const w = host ? host.sealHost(f as never) : await (await page!).sealViewer(f as never);
      if (w) rawSend(JSON.stringify(w));
    });
  };
  return s;
}
