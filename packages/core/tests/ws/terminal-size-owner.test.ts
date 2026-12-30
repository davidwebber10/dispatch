import { describe, it, expect, afterEach } from 'vitest';
import os from 'os';
import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import type { WebSocket } from 'ws';
import { handleTerminalConnection } from '../../src/ws/terminal.js';
import { PTYManager } from '../../src/pty/manager.js';

/**
 * "The active device owns the size" (2026-12-01). A phone that opens a CLI thread already open on the
 * desktop must not shrink the desktop: only the client that was active most recently sets the pty size,
 * and every client with `sizeMeta=1` learns the size and its owner from `dispatch:size` frames.
 * A real PTYManager (a real pty) so the size the test reads is the size the process has.
 */

type FakeWs = EventEmitter & { sent: string[]; readyState: number; send(d: string): void; close(): void; bufferedAmount: number };

function fakeWs(): FakeWs {
  const ws = new EventEmitter() as FakeWs;
  ws.sent = [];
  ws.readyState = 1;
  ws.bufferedAmount = 0;
  ws.send = (d: string) => { ws.sent.push(typeof d === 'string' ? d : String(d)); };
  ws.close = () => { ws.readyState = 3; ws.emit('close'); };
  return ws;
}

let manager: PTYManager;
let n = 0;
let id = '';
function freshPty(): void {
  manager = new PTYManager();
  id = `size-${process.pid}-${++n}`;
  manager.spawn(id, '/bin/sh', ['-c', 'sleep 30'], os.tmpdir());
}
afterEach(() => { manager?.killAll(); });

function attach(query: string, allowInput = true): FakeWs {
  const ws = fakeWs();
  handleTerminalConnection(ws as unknown as WebSocket, { url: `/api/terminals/${id}/ws?${query}` } as IncomingMessage,
    manager, undefined, undefined, undefined, allowInput);
  return ws;
}

function send(ws: FakeWs, msg: unknown): void {
  ws.emit('message', Buffer.from(typeof msg === 'string' ? msg : JSON.stringify(msg)), false);
}

/** The dispatch:size frames a socket received, parsed. */
function sizeFrames(ws: FakeWs): Array<{ type: string; cols: number; rows: number; owner: string | null; self?: string }> {
  return ws.sent.flatMap((f) => {
    if (!f.startsWith('{"type":"dispatch:size"')) return [];
    return [JSON.parse(f)];
  });
}
const last = <T>(xs: T[]): T => xs[xs.length - 1];

describe('pty size: the active device owns it', () => {
  it('the first viewer with no live owner takes the size at attach and is told it owns it', () => {
    freshPty();
    const a = attach('sizeMeta=1&client=A&cols=200&rows=50');
    expect(manager.getSize(id)).toEqual({ cols: 200, rows: 50 });
    expect(last(sizeFrames(a))).toEqual({ type: 'dispatch:size', cols: 200, rows: 50, owner: 'A', self: 'A' });
  });

  it('a second viewer attaching passively does not resize the pty, and learns the owner and size', () => {
    freshPty();
    const a = attach('sizeMeta=1&client=A&cols=200&rows=50');
    const b = attach('sizeMeta=1&client=B&cols=40&rows=30');
    expect(manager.getSize(id)).toEqual({ cols: 200, rows: 50 });
    expect(last(sizeFrames(b))).toEqual({ type: 'dispatch:size', cols: 200, rows: 50, owner: 'A', self: 'B' });
    // Nothing changed for A.
    expect(sizeFrames(a)).toHaveLength(1);
  });

  it('the size frame comes after the replay-meta frame and before the replay bytes', () => {
    freshPty();
    const a = attach('sizeMeta=1&meta=1&client=A&cols=100&rows=30');
    expect(a.sent[0].startsWith('{"type":"dispatch:replay-meta"')).toBe(true);
    expect(a.sent[1].startsWith('{"type":"dispatch:size"')).toBe(true);
  });

  it('a passive (non-claim) resize from a non-owner is ignored', () => {
    freshPty();
    attach('sizeMeta=1&client=A&cols=200&rows=50');
    const b = attach('sizeMeta=1&client=B&cols=40&rows=30');
    send(b, { type: 'resize', cols: 40, rows: 30 });
    expect(manager.getSize(id)).toEqual({ cols: 200, rows: 50 });
  });

  it('a claim applies the claimant size and broadcasts the new size and owner to every sizeMeta viewer', () => {
    freshPty();
    const a = attach('sizeMeta=1&client=A&cols=200&rows=50');
    const b = attach('sizeMeta=1&client=B&cols=40&rows=30');
    send(b, { type: 'resize', cols: 40, rows: 30, claim: true, repaint: true });
    expect(manager.getSize(id)).toEqual({ cols: 40, rows: 30 });
    expect(last(sizeFrames(a))).toEqual({ type: 'dispatch:size', cols: 40, rows: 30, owner: 'B', self: 'A' });
    expect(last(sizeFrames(b))).toEqual({ type: 'dispatch:size', cols: 40, rows: 30, owner: 'B', self: 'B' });
    // And back: the desktop's claim takes it again.
    send(a, { type: 'resize', cols: 200, rows: 50, claim: true, repaint: true });
    expect(manager.getSize(id)).toEqual({ cols: 200, rows: 50 });
    expect(last(sizeFrames(b)).owner).toBe('A');
  });

  it('a claim at the size the pty already has still moves the owner and tells everyone', () => {
    freshPty();
    const a = attach('sizeMeta=1&client=A&cols=100&rows=30');
    const b = attach('sizeMeta=1&client=B&cols=100&rows=30');
    send(b, { type: 'resize', cols: 100, rows: 30, claim: true, repaint: true });
    expect(last(sizeFrames(a)).owner).toBe('B');
  });

  it('the owner\'s own refit (a window resize) applies without a claim', () => {
    freshPty();
    attach('sizeMeta=1&client=A&cols=200&rows=50');
    const a2 = attach('sizeMeta=1&client=A&cols=200&rows=50'); // a second socket of the same client (a rebuild)
    send(a2, { type: 'resize', cols: 180, rows: 45 });
    expect(manager.getSize(id)).toEqual({ cols: 180, rows: 45 });
  });

  it('when the owner has gone, the next attach takes the size (nobody to defer to)', () => {
    freshPty();
    const a = attach('sizeMeta=1&client=A&cols=200&rows=50');
    a.close();
    const b = attach('sizeMeta=1&client=B&cols=40&rows=30');
    expect(manager.getSize(id)).toEqual({ cols: 40, rows: 30 });
    expect(last(sizeFrames(b)).owner).toBe('B');
  });

  it('the owner reconnecting (same client id) keeps its size', () => {
    freshPty();
    const a = attach('sizeMeta=1&client=A&cols=200&rows=50');
    attach('sizeMeta=1&client=B&cols=40&rows=30');
    a.close();
    attach('sizeMeta=1&client=A&cols=190&rows=50');
    expect(manager.getSize(id)).toEqual({ cols: 190, rows: 50 });
  });

  it('a read-only attach never resizes the pty: not at attach, not by resize, not by claim', () => {
    freshPty();
    manager.resize(id, 100, 30);
    const ro = attach('sizeMeta=1&client=R&cols=40&rows=20', false);
    expect(manager.getSize(id)).toEqual({ cols: 100, rows: 30 });
    send(ro, { type: 'resize', cols: 41, rows: 21 });
    send(ro, { type: 'resize', cols: 42, rows: 22, claim: true, repaint: true });
    expect(manager.getSize(id)).toEqual({ cols: 100, rows: 30 });
    // An old (no sizeMeta) read-only client neither.
    const roOld = attach('cols=43&rows=23', false);
    send(roOld, { type: 'resize', cols: 44, rows: 24 });
    expect(manager.getSize(id)).toEqual({ cols: 100, rows: 30 });
    // It still sees the size.
    expect(last(sizeFrames(ro))).toMatchObject({ cols: 100, rows: 30 });
  });

  it('a client without sizeMeta gets no size frames, even when another client claims (byte-identical stream)', () => {
    freshPty();
    const old = attach('replayBytes=1000');
    const b = attach('sizeMeta=1&client=B&cols=40&rows=30');
    send(b, { type: 'resize', cols: 50, rows: 20, claim: true });
    expect(old.sent.filter((f) => f.startsWith('{"type":"dispatch:'))).toEqual([]);
  });

  it('a legacy client still resizes as before, and the sizeMeta viewers hear of it with no owner', () => {
    freshPty();
    const b = attach('sizeMeta=1&client=B&cols=40&rows=30');
    const old = attach('replayBytes=1000');
    send(old, { type: 'resize', cols: 90, rows: 25 });
    expect(manager.getSize(id)).toEqual({ cols: 90, rows: 25 });
    expect(last(sizeFrames(b))).toEqual({ type: 'dispatch:size', cols: 90, rows: 25, owner: null, self: 'B' });
  });

  it('a nudgeRepaint wiggle is not announced as a size change', async () => {
    freshPty();
    const a = attach('sizeMeta=1&client=A&cols=100&rows=30');
    const before = sizeFrames(a).length;
    manager.nudgeRepaint(id);
    await new Promise((r) => setTimeout(r, 200));
    expect(sizeFrames(a)).toHaveLength(before);
  });

  // 2026-12-30 (the phone's ghost lines): a grid=1 viewer hears every size the output is drawn for.
  it('grid=1: the replay lists its sizes, and a nudge sends both of its sizes; without it nothing is added', async () => {
    freshPty();
    const plain = attach('meta=1&cols=100&rows=30');
    const g = attach('meta=1&grid=1&cols=100&rows=30');
    expect(JSON.parse(g.sent[0]).sizes.at(-1)).toMatchObject({ cols: 100, rows: 30 });
    expect(JSON.parse(plain.sent[0])).not.toHaveProperty('sizes');
    await new Promise((r) => setTimeout(r, 200)); // the attach resized, and a nudge waits for that repaint
    g.sent.length = 0;
    manager.nudgeRepaint(id);
    await new Promise((r) => setTimeout(r, 250));
    const grids = g.sent.filter((f) => f.startsWith('{"type":"dispatch:grid"')).map((f) => JSON.parse(f).rows);
    expect(grids).toEqual([29, 30]);
    expect(plain.sent.some((f) => f.includes('dispatch:grid'))).toBe(false);
  });
});
