// Share a thread live (docs/superpowers/specs/2026-12-01-share-thread-design.md): the daemon half.
//
// One ShareService per daemon. It owns the live shares of this computer: the row in `thread_shares`,
// the OUTBOUND host socket to the relay room (host.ts), the thread's live stream to the room
// (Pretty: journal items; CLI: PTY bytes), the viewer prompt pipeline (pipeline.ts) and its tool
// gate (tool-gate.ts), and the owner's presence sockets. The owner secret never leaves this module
// except in the Authorization header to the relay.
import type { EventEmitter } from 'node:events';
import type Database from 'better-sqlite3';
import type { WebSocket } from 'ws';
import type { AssistRunner } from '../assist/run.js';
import {
  LIMITS, isAnchor, isRange,
  type CreateShareBody, type HostFrame, type PromptState, type RoomToHostFrame, type ShareKind, type ShareMode, type Viewer, type Who,
} from './protocol.js';
import { ShareInputError, ShareServerConfigStore, testShareServer, validApproval, validMinutes, validTools, type ShareServerSettings, type ShareServerTest, type ShareServerUpdate } from './config.js';
import { HostConnection, hostSocketUrl, type HostConnectionOptions } from './host.js';
import { hashPin, newPin, newPinSalt, newShareId } from './ids.js';
import { PromptPipeline, type ApprovalMode, type PendingPrompt, type PipelineShare } from './pipeline.js';
import { screenPrompt, type Verdict } from './screen.js';
import { endShareRow, getShare, insertShare, listLiveShares, liveShareFor, updateShare, type ShareRow } from './store.js';
import { gateDecision, toolAllowed, denyReason, type DenyOutput } from './tool-gate.js';
import { capItems, shareItem, transcriptItems, type ShareItem } from './content.js';
import { viewerMessage } from './viewer-prefix.js';

export interface ShareInfo {
  id: string; terminalId: string; url: string; pin: string;
  kind: ShareKind; mode: ShareMode; tools: string[];
  /** How viewer prompts get in: ask (owner approves each) | filter (Haiku, then the owner for a flag) | allow. */
  approval: ApprovalMode;
  expiresAt: number | null; createdAt: number;
  hostOnline: boolean;
  viewers: { vid: string; name: string }[];
  pending: { pid: string; vid: string; name: string; text: string; reason: string; at: number }[];
  interactAllowed: boolean;
}

export class ShareError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); this.name = 'ShareError'; }
}

/** What the service needs to know about a thread. */
export interface ShareThread {
  id: string;
  sessionId: string;
  type: string;
  label: string;
  status: string;
  /** True for a Pretty (structured) thread. */
  structured: boolean;
}

/** The host socket, as the service uses it (HostConnection; a test passes a fake). */
export interface HostLike { start(): void; send(frame: HostFrame): boolean; close(): void; readonly online: boolean }

interface JournalLike {
  page(terminalId: string, opts?: { afterSeq?: number; beforeSeq?: number; limit?: number }): { items: { seq: number; kind: string; at: string; payload: unknown; truncated: boolean }[]; lastSeq: number };
  image(terminalId: string, id: string): { mediaType: string; data: Buffer } | null;
  onAppend?(listener: (terminalId: string, seq: number) => void): () => void;
}

interface PtyLike extends EventEmitter {
  getBuffer(id: string, maxBytes?: number): string;
  getSize?(id: string): { cols: number; rows: number } | null;
}

export interface ShareServiceDeps {
  db: Database.Database;
  config: ShareServerConfigStore;
  threads: {
    get(terminalId: string): ShareThread | null;
    /** Deliver a viewer's message (source `viewer`). Throws when it cannot. */
    send(terminalId: string, text: string): void;
    /** A Claude thread with no journal: its transcript events. */
    transcript?(terminalId: string): unknown[] | null;
  };
  journal?: JournalLike;
  pty?: PtyLike;
  /** The structured managers: `busy` and the turn ends. */
  managers?: Iterable<EventEmitter>;
  push?: { notifyThread(input: { terminalId: string; sessionId: string; title: string; body: string }): Promise<void> };
  broadcast(event: { type: 'share:changed'; terminalId: string }): void;
  assist?: AssistRunner | null;
  /** Test seams. */
  screen?: (text: string) => Promise<Verdict>;
  fetch?: typeof fetch;
  connect?: (o: HostConnectionOptions) => HostLike;
  now?: () => number;
  ptyBatchMs?: number;
  itemsBatchMs?: number;
}

/** The owner on the wire (presence and drafts). */
export const OWNER_WHO: Who = { id: 'owner', name: 'Owner', color: '#0090ff' };
const PTY_BATCH_MS = 50;
const ITEMS_BATCH_MS = 50;
const MAX_TIMER_MS = 2_000_000_000; // setTimeout's limit is 2^31-1

interface Live {
  row: ShareRow;
  conn: HostLike;
  viewers: Viewer[];
  expiry: ReturnType<typeof setTimeout> | null;
  ptyChunks: string[];
  ptyTimer: ReturnType<typeof setTimeout> | null;
  lastSeq: number;
  dirtySeqs: Set<number>;
  itemsTimer: ReturnType<typeof setTimeout> | null;
  /** Recent send times of owner drafts and presence (rate limits). */
  draftTimes: number[];
  presenceTimes: number[];
}

/** Keep the times of the last second; true when one more fits under `perSecond`. */
function underRate(times: number[], now: number, perSecond: number): boolean {
  while (times.length && now - times[0] >= 1000) times.shift();
  if (times.length >= perSecond) return false;
  times.push(now);
  return true;
}

const TURN_ENDS = ['idle', 'failed', 'needs-help', 'scheduled', 'exit'] as const;

export class ShareService {
  readonly pipeline: PromptPipeline;
  private readonly live = new Map<string, Live>(); // by share id
  private readonly byTerminal = new Map<string, string>(); // terminal id → share id
  private readonly owners = new Map<string, Set<WebSocket>>(); // terminal id → owner presence sockets
  private readonly busy = new Set<string>();
  private readonly unsubs: (() => void)[] = [];
  private stopped = false;

  constructor(private readonly d: ShareServiceDeps) {
    this.pipeline = new PromptPipeline({
      screen: d.screen ?? ((text) => screenPrompt(d.assist ?? null, text)),
      deliver: (tid, name, text) => d.threads.send(tid, viewerMessage(name, text)),
      isBusy: (tid) => this.busy.has(tid),
      share: (id) => this.pipelineShare(id),
      sendState: (id, pid, state, reason) => this.sendState(id, pid, state, reason),
      notifyFlagged: (share, p) => this.notifyFlagged(share, p),
      changed: (tid) => this.changed(tid),
      now: () => this.now(),
    });
    // The thread's live stream. One listener each, for every thread; a thread with no live share is skipped at once.
    if (d.journal?.onAppend) this.unsubs.push(d.journal.onAppend((tid, seq) => this.onJournalAppend(tid, seq)));
    if (d.pty) {
      const onData = (tid: string, data: string) => this.onPtyData(tid, data);
      const onResize = (tid: string, cols: number, rows: number) => this.withLive(tid, (l) => { if (l.row.kind === 'cli') l.conn.send({ t: 'resize', cols, rows }); });
      const onExit = (tid: string) => this.turnEnded(tid);
      d.pty.on('data', onData); d.pty.on('resize', onResize); d.pty.on('exit', onExit);
      this.unsubs.push(() => { d.pty?.off('data', onData); d.pty?.off('resize', onResize); d.pty?.off('exit', onExit); });
    }
    for (const m of d.managers ?? []) {
      const onBusy = (tid: string) => this.setBusy(tid, true);
      const onEnd = (tid: string) => this.turnEnded(tid);
      m.on('busy', onBusy);
      for (const e of TURN_ENDS) m.on(e, onEnd);
      this.unsubs.push(() => { m.off('busy', onBusy); for (const e of TURN_ENDS) m.off(e, onEnd); });
    }
  }

  private now(): number { return this.d.now?.() ?? Date.now(); }

  // ── settings ────────────────────────────────────────────────────────────────

  settings(): ShareServerSettings { return this.d.config.settings(); }
  updateSettings(body: ShareServerUpdate): ShareServerSettings { return this.d.config.update(body); }
  testServer(): Promise<ShareServerTest> { return testShareServer(this.d.config.read(), this.d.fetch ?? fetch); }

  // ── reads ───────────────────────────────────────────────────────────────────

  private interactAllowed(tid: string): boolean { return this.d.threads.get(tid)?.type === 'claude-code'; }

  private info(row: ShareRow): ShareInfo {
    const l = this.live.get(row.id);
    const url = this.d.config.read().url ?? '';
    return {
      id: row.id, terminalId: row.terminalId, url: url ? `${url}/${row.id}` : '', pin: row.pin,
      kind: row.kind, mode: row.mode, tools: [...row.tools], approval: row.approval, expiresAt: row.expiresAt, createdAt: row.createdAt,
      hostOnline: !!l?.conn.online,
      viewers: (l?.viewers ?? []).map((v) => ({ vid: v.vid, name: v.name })),
      pending: this.pipeline.pending(row.id).map(({ pid, vid, name, text, reason, at }) => ({ pid, vid, name, text, reason, at })),
      interactAllowed: this.interactAllowed(row.terminalId),
    };
  }

  /** The live shares (GET /api/shares). */
  list(): ShareInfo[] { return listLiveShares(this.d.db).map((r) => this.info(r)); }

  /** The live share of a thread, or null (GET /api/terminals/:tid/share). */
  forTerminal(terminalId: string): ShareInfo | null {
    const row = liveShareFor(this.d.db, terminalId);
    return row ? this.info(row) : null;
  }

  // ── create, change, stop ────────────────────────────────────────────────────

  private server(): { url: string; secret: string } {
    const c = this.d.config.read();
    if (!c.url || !c.secret) throw new ShareError(409, 'share_server_not_configured', 'Set up a share server first (Settings → Sharing).');
    return { url: c.url, secret: c.secret };
  }

  private async relay(method: 'POST' | 'PATCH' | 'DELETE', id: string, body?: unknown): Promise<void> {
    const { url, secret } = this.server();
    let res: Response;
    try {
      res = await (this.d.fetch ?? fetch)(`${url}/api/shares/${id}`, {
        method,
        headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new ShareError(502, 'share_server_unreachable', `Cannot reach the share server: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status === 401) throw new ShareError(502, 'share_server_refused', 'The share server refused the owner secret.');
    if (!res.ok) throw new ShareError(502, 'share_server_error', `The share server answered ${res.status}.`);
  }

  private parseBody(body: unknown, partial: boolean): { mode?: ShareMode; tools?: string[]; minutes?: number | null; approval?: ApprovalMode } {
    const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const out: { mode?: ShareMode; tools?: string[]; minutes?: number | null; approval?: ApprovalMode } = {};
    if (b.approval !== undefined) {
      if (!validApproval(b.approval)) throw new ShareError(400, 'bad_approval', 'approval must be "ask", "filter" or "allow".');
      out.approval = b.approval;
    }
    if (b.mode !== undefined || !partial) {
      if (b.mode !== 'view' && b.mode !== 'interact') throw new ShareError(400, 'bad_mode', 'mode must be "view" or "interact".');
      out.mode = b.mode;
    }
    if (b.tools !== undefined || !partial) {
      if (!validTools(b.tools ?? [])) throw new ShareError(400, 'bad_tools', 'tools must be a list of at most 64 tool names.');
      out.tools = [...((b.tools as string[] | undefined) ?? [])];
    }
    if (b.minutes !== undefined || !partial) {
      const m = b.minutes === undefined ? null : b.minutes;
      if (!validMinutes(m)) throw new ShareError(400, 'bad_minutes', 'minutes must be a positive whole number, or null for no end.');
      out.minutes = m;
    }
    return out;
  }

  private title(tid: string): string { return (this.d.threads.get(tid)?.label ?? 'Thread').slice(0, LIMITS.titleMaxChars); }

  /** Start sharing a thread. A thread with a live share keeps it: the answer is that share. */
  async create(terminalId: string, body: unknown): Promise<ShareInfo> {
    const thread = this.d.threads.get(terminalId);
    if (!thread) throw new ShareError(404, 'not_found', 'Thread not found.');
    const existing = liveShareFor(this.d.db, terminalId);
    if (existing) return this.info(existing);
    const p = this.parseBody(body, false);
    this.server();
    const interact = thread.type === 'claude-code';
    const now = this.now();
    const row: Omit<ShareRow, 'endedAt'> = {
      id: newShareId(), terminalId, kind: thread.structured ? 'pretty' : 'cli',
      mode: interact ? p.mode! : 'view', tools: p.tools!, approval: p.approval ?? this.d.config.read().defaults.approval, pin: newPin(),
      expiresAt: p.minutes == null ? null : now + p.minutes * 60_000, createdAt: now,
    };
    const pinSalt = newPinSalt();
    const create: CreateShareBody = {
      id: row.id, kind: row.kind, mode: row.mode, tools: row.tools, expiresAt: row.expiresAt, title: this.title(terminalId),
      pinSalt, pinHash: hashPin(pinSalt, row.pin),
    };
    await this.relay('POST', row.id, create);
    // A second create raced this one while the relay answered: keep the first, drop ours.
    const raced = liveShareFor(this.d.db, terminalId);
    if (raced) { void this.relay('DELETE', row.id).catch(() => {}); return this.info(raced); }
    insertShare(this.d.db, row);
    if (thread.status === 'working') this.busy.add(terminalId);
    this.goLive(getShare(this.d.db, row.id)!);
    this.changed(terminalId);
    return this.info(getShare(this.d.db, row.id)!);
  }

  /** Change mode, tools or the end time (minutes from now; null = no end). */
  async patch(terminalId: string, body: unknown): Promise<ShareInfo> {
    const row = liveShareFor(this.d.db, terminalId);
    if (!row) throw new ShareError(404, 'no_share', 'This thread is not shared.');
    const p = this.parseBody(body, true);
    const mode: ShareMode = this.interactAllowed(terminalId) ? (p.mode ?? row.mode) : 'view';
    const tools = p.tools ?? row.tools;
    const expiresAt = p.minutes === undefined ? row.expiresAt : p.minutes === null ? null : this.now() + p.minutes * 60_000;
    const approval = p.approval ?? row.approval;
    // The relay keeps mode, tools and the end time; the approval policy is this computer's alone.
    await this.relay('PATCH', row.id, { mode, tools, expiresAt, title: this.title(terminalId) });
    updateShare(this.d.db, row.id, { mode, tools, approval, expiresAt });
    const next = getShare(this.d.db, row.id)!;
    const l = this.live.get(row.id);
    if (l) { l.row = next; this.armExpiry(l); }
    this.changed(terminalId);
    return this.info(next);
  }

  /** Stop sharing (the owner): the relay ends the room, then this side. */
  async stop(terminalId: string): Promise<void> {
    const row = liveShareFor(this.d.db, terminalId);
    if (!row) return;
    let err: unknown = null;
    try { await this.relay('DELETE', row.id); } catch (e) { err = e; }
    this.endLocal(row.id);
    if (err && !(err instanceof ShareError && err.code === 'share_server_not_configured')) console.warn('[share] the relay did not confirm the end:', err instanceof Error ? err.message : err);
  }

  approve(shareId: string, pid: string): boolean { return this.pipeline.approve(shareId, pid); }
  decline(shareId: string, pid: string): boolean { return this.pipeline.decline(shareId, pid); }

  /** Mark a share ended here: its socket closes, its prompts are dropped. */
  private endLocal(shareId: string): void {
    const row = getShare(this.d.db, shareId);
    endShareRow(this.d.db, shareId, this.now());
    const l = this.live.get(shareId);
    if (l) {
      this.live.delete(shareId);
      if (this.byTerminal.get(l.row.terminalId) === shareId) this.byTerminal.delete(l.row.terminalId);
      for (const t of [l.expiry, l.ptyTimer, l.itemsTimer]) if (t) clearTimeout(t);
      l.conn.close();
    }
    this.pipeline.dropShare(shareId);
    if (row) {
      // A viewer turn of this share that still runs keeps its gate until the turn ends.
      this.sendOwners(row.terminalId, { t: 'viewers', list: [] });
      this.changed(row.terminalId);
    }
  }

  // ── the live side ───────────────────────────────────────────────────────────

  /** Restore the live shares at daemon start: reconnect each, end the ones that expired. */
  restore(): void {
    for (const row of listLiveShares(this.d.db)) {
      if (row.expiresAt !== null && row.expiresAt <= this.now()) {
        void this.relay('DELETE', row.id).catch(() => {});
        this.endLocal(row.id);
        continue;
      }
      const thread = this.d.threads.get(row.terminalId);
      if (!thread) { void this.relay('DELETE', row.id).catch(() => {}); this.endLocal(row.id); continue; }
      if (thread.status === 'working') this.busy.add(row.terminalId);
      try { this.goLive(row); } catch (err) { console.warn('[share] cannot restore share', row.id, err instanceof Error ? err.message : err); }
    }
  }

  private goLive(row: ShareRow): void {
    if (this.stopped || this.live.has(row.id)) return;
    const { url, secret } = this.server();
    const opts: HostConnectionOptions = {
      url: hostSocketUrl(url, row.id), secret,
      onOpen: () => this.sendSnapshot(row.id),
      onFrame: (f) => this.onRoomFrame(row.id, f),
      onStatus: () => this.changed(row.terminalId),
      onGone: () => this.endLocal(row.id),
    };
    const conn = (this.d.connect ?? ((o) => new HostConnection(o)))(opts);
    const l: Live = {
      row, conn, viewers: [], expiry: null, ptyChunks: [], ptyTimer: null, lastSeq: 0, dirtySeqs: new Set(), itemsTimer: null,
      draftTimes: [], presenceTimes: [],
    };
    this.live.set(row.id, l);
    this.byTerminal.set(row.terminalId, row.id);
    this.armExpiry(l);
    conn.start();
  }

  private armExpiry(l: Live): void {
    if (l.expiry) clearTimeout(l.expiry);
    l.expiry = null;
    if (l.row.expiresAt === null) return;
    const wait = l.row.expiresAt - this.now();
    const fire = () => {
      const cur = this.live.get(l.row.id);
      if (cur !== l) return;
      if (l.row.expiresAt !== null && l.row.expiresAt - this.now() > 1000) { this.armExpiry(l); return; }
      void this.relay('DELETE', l.row.id).catch(() => {});
      this.endLocal(l.row.id);
    };
    l.expiry = setTimeout(fire, Math.max(0, Math.min(wait, MAX_TIMER_MS)));
    l.expiry.unref?.();
  }

  private withLive(terminalId: string, f: (l: Live) => void): void {
    const id = this.byTerminal.get(terminalId);
    const l = id ? this.live.get(id) : undefined;
    if (l) f(l);
  }

  /** The thread as it is now: one snapshot frame, sent at every (re)connect. */
  snapshotOf(row: ShareRow): HostFrame {
    const tid = row.terminalId;
    const title = this.title(tid);
    const busy = this.busy.has(tid);
    if (row.kind === 'cli') {
      let bytes = Buffer.from(this.d.pty?.getBuffer(tid) ?? '', 'utf8');
      if (bytes.length > LIMITS.ptyScrollbackMaxBytes) bytes = bytes.subarray(bytes.length - LIMITS.ptyScrollbackMaxBytes);
      const size = this.d.pty?.getSize?.(tid) ?? { cols: 120, rows: 40 };
      return { t: 'snapshot', kind: 'cli', title, busy, data: bytes.toString('base64'), cols: size.cols, rows: size.rows };
    }
    const images = (id: string) => this.d.journal?.image(tid, id) ?? null;
    let items: ShareItem[] = [];
    const page = this.d.journal?.page(tid, { limit: 400 });
    if (page && page.items.some((i) => ['user', 'assistant', 'tool', 'result'].includes(i.kind))) {
      items = page.items.map((i) => shareItem({ seq: i.seq, kind: i.kind, at: i.at, payload: i.payload, ...(i.truncated ? { truncated: true as const } : {}) }, images));
    } else {
      items = transcriptItems(this.d.threads.transcript?.(tid) ?? [], images);
    }
    const l = this.live.get(row.id);
    if (l) { l.lastSeq = page?.lastSeq ?? 0; l.dirtySeqs.clear(); }
    return { t: 'snapshot', kind: 'pretty', title, busy, items: capItems(items) };
  }

  private sendSnapshot(shareId: string): void {
    const l = this.live.get(shareId);
    if (!l) return;
    l.ptyChunks = [];
    l.conn.send(this.snapshotOf(l.row));
  }

  private onJournalAppend(tid: string, seq: number): void {
    this.withLive(tid, (l) => {
      if (l.row.kind !== 'pretty') return;
      l.dirtySeqs.add(seq);
      l.itemsTimer ??= setTimeout(() => { l.itemsTimer = null; this.flushItems(l); }, this.d.itemsBatchMs ?? ITEMS_BATCH_MS);
    });
  }

  private flushItems(l: Live): void {
    const j = this.d.journal;
    if (!j || this.live.get(l.row.id) !== l || !l.conn.online) { l.dirtySeqs.clear(); return; }
    const tid = l.row.terminalId;
    const images = (id: string) => j.image(tid, id) ?? null;
    const out: ShareItem[] = [];
    // Rows that an update changed (same native id): read each again.
    for (const seq of [...l.dirtySeqs].filter((s) => s <= l.lastSeq).sort((a, b) => a - b)) {
      const it = j.page(tid, { afterSeq: seq - 1, limit: 1 }).items[0];
      if (it && it.seq === seq) out.push(shareItem({ seq: it.seq, kind: it.kind, at: it.at, payload: it.payload, ...(it.truncated ? { truncated: true as const } : {}) }, images));
    }
    l.dirtySeqs.clear();
    const fresh = j.page(tid, { afterSeq: l.lastSeq, limit: 500 });
    for (const it of fresh.items) out.push(shareItem({ seq: it.seq, kind: it.kind, at: it.at, payload: it.payload, ...(it.truncated ? { truncated: true as const } : {}) }, images));
    if (fresh.items.length) l.lastSeq = fresh.items[fresh.items.length - 1].seq;
    if (out.length) l.conn.send({ t: 'items', items: capItems(out) });
  }

  private onPtyData(tid: string, data: string): void {
    this.withLive(tid, (l) => {
      if (l.row.kind !== 'cli' || !l.conn.online) return;
      l.ptyChunks.push(data);
      l.ptyTimer ??= setTimeout(() => {
        l.ptyTimer = null;
        if (this.live.get(l.row.id) !== l) return;
        const chunk = l.ptyChunks.join('');
        l.ptyChunks = [];
        if (chunk) l.conn.send({ t: 'pty', data: Buffer.from(chunk, 'utf8').toString('base64') });
      }, this.d.ptyBatchMs ?? PTY_BATCH_MS);
    });
  }

  private setBusy(tid: string, busy: boolean): void {
    const was = this.busy.has(tid);
    if (busy) this.busy.add(tid); else this.busy.delete(tid);
    if (was !== busy) this.withLive(tid, (l) => { l.conn.send({ t: 'busy', busy }); });
  }

  /** A turn of the thread ended: the viewer turn (and its gate) ends, and the next prompt may go. */
  private turnEnded(tid: string): void {
    this.setBusy(tid, false);
    this.pipeline.onTurnEnd(tid);
  }

  private onRoomFrame(shareId: string, f: RoomToHostFrame): void {
    const l = this.live.get(shareId);
    if (!l) return;
    const tid = l.row.terminalId;
    switch (f.t) {
      case 'viewers':
        l.viewers = Array.isArray(f.list) ? f.list.filter((v) => v && typeof v.vid === 'string' && typeof v.name === 'string') : [];
        this.sendOwners(tid, { t: 'viewers', list: l.viewers });
        this.changed(tid);
        return;
      case 'prompt':
        if (typeof f.pid !== 'string' || typeof f.text !== 'string' || typeof f.name !== 'string') return;
        void this.pipeline.onPrompt(shareId, { pid: f.pid, vid: String(f.vid ?? ''), name: f.name, text: f.text });
        return;
      case 'presence':
      case 'draft':
        // Passed to the owner's open pages only: never stored, logged or put in the thread.
        this.sendOwners(tid, f);
        return;
      case 'ended':
        this.endLocal(shareId);
        return;
    }
  }

  private sendState(shareId: string, pid: string, state: PromptState, reason?: string): void {
    this.live.get(shareId)?.conn.send({ t: 'prompt-state', pid, state, ...(reason ? { reason } : {}) });
  }

  private pipelineShare(shareId: string): PipelineShare | null {
    const l = this.live.get(shareId);
    if (!l) return null;
    return { id: l.row.id, approval: l.row.approval, terminalId: l.row.terminalId, mode: l.row.mode, tools: l.row.tools, interactAllowed: this.interactAllowed(l.row.terminalId) };
  }

  private notifyFlagged(share: PipelineShare, p: PendingPrompt): void {
    const thread = this.d.threads.get(share.terminalId);
    if (!thread || !this.d.push) return;
    const text = p.text.length > 140 ? `${p.text.slice(0, 139)}…` : p.text;
    void this.d.push.notifyThread({ terminalId: thread.id, sessionId: thread.sessionId, title: thread.label || 'Shared thread', body: `${p.name} wants to send: ${text}` }).catch(() => {});
  }

  private changed(terminalId: string): void {
    try { this.d.broadcast({ type: 'share:changed', terminalId }); } catch { /* a missed event is caught by the next refetch */ }
  }

  // ── the tool gate ───────────────────────────────────────────────────────────

  /**
   * A Claude hook payload for a thread (POST /api/events/claude/:terminalId). The answer is the deny
   * JSON, or null for the usual 204. `gateOnly`: a Pretty thread's own PreToolUse hook (`?gate=1`).
   * A CLI thread's hooks also drive its busy state and its turn end.
   */
  hookEvent(terminalId: string, payload: unknown, gateOnly = false): DenyOutput | null {
    const ev = (payload && typeof payload === 'object' ? (payload as { hook_event_name?: unknown }).hook_event_name : undefined);
    const decision = gateDecision(this.pipeline.turns, terminalId, payload);
    if (!gateOnly) {
      if (ev === 'UserPromptSubmit') this.setBusy(terminalId, true);
      else if (ev === 'Stop' || ev === 'StopFailure' || ev === 'SessionEnd') this.turnEnded(terminalId);
    }
    return decision;
  }

  /** The Pretty `can_use_tool` check: a deny message when a viewer turn may not use the tool. */
  canUseTool(terminalId: string, toolName: string): string | null {
    const turn = this.pipeline.turns.get(terminalId);
    if (!turn || (toolName && toolAllowed(turn.tools, toolName))) return null;
    return denyReason(turn.name, turn.tools);
  }

  // ── the owner's presence socket ─────────────────────────────────────────────

  private sendOwners(terminalId: string, frame: unknown): void {
    const set = this.owners.get(terminalId);
    if (!set?.size) return;
    const text = JSON.stringify(frame);
    for (const ws of set) { try { ws.send(text); } catch { /* closing */ } }
  }

  /** WS /api/terminals/:tid/share/ws: the owner's pointer, selection and draft out; viewers' in. */
  ownerSocket(ws: WebSocket, terminalId: string): void {
    let set = this.owners.get(terminalId);
    if (!set) this.owners.set(terminalId, set = new Set());
    set.add(ws);
    const l0 = this.liveOf(terminalId);
    try { ws.send(JSON.stringify({ t: 'viewers', list: l0?.viewers ?? [] })); } catch { /* closing */ }
    ws.on('message', (data) => this.onOwnerFrame(terminalId, String(data)));
    ws.on('close', () => {
      set!.delete(ws);
      if (!set!.size) this.owners.delete(terminalId);
      // The owner left: clear their pointer and draft on the viewers' pages.
      const l = this.liveOf(terminalId);
      if (l && !this.owners.has(terminalId)) {
        l.conn.send({ t: 'presence', who: OWNER_WHO, cursor: null, sel: null });
        l.conn.send({ t: 'draft', who: OWNER_WHO, text: '' });
      }
    });
  }

  private liveOf(terminalId: string): Live | null {
    const id = this.byTerminal.get(terminalId);
    return (id && this.live.get(id)) || null;
  }

  /** One frame from the owner's browser. Exported for tests through `ownerFrame`. */
  ownerFrame(terminalId: string, raw: string): void { this.onOwnerFrame(terminalId, raw); }

  private onOwnerFrame(terminalId: string, raw: string): void {
    const l = this.liveOf(terminalId);
    if (!l || raw.length > LIMITS.promptMaxBytes * 2) return;
    let v: Record<string, unknown>;
    try { v = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    if (!v || typeof v !== 'object') return;
    if (v.t === 'presence') {
      const cursor = v.cursor == null ? null : isAnchor(v.cursor) ? v.cursor : undefined;
      const sel = v.sel == null ? null : isRange(v.sel) ? v.sel : undefined;
      if (cursor === undefined || sel === undefined) return;
      if (!underRate(l.presenceTimes, this.now(), LIMITS.presencePerSecond)) return;
      l.conn.send({ t: 'presence', who: OWNER_WHO, cursor, sel });
    } else if (v.t === 'draft') {
      if (typeof v.text !== 'string' || Buffer.byteLength(v.text, 'utf8') > LIMITS.promptMaxBytes) return;
      if (!underRate(l.draftTimes, this.now(), LIMITS.draftPerSecond)) return;
      l.conn.send({ t: 'draft', who: OWNER_WHO, text: v.text });
    }
  }

  // ── life ────────────────────────────────────────────────────────────────────

  /** The daemon stops: close the sockets, keep the shares (the next start restores them). */
  shutdown(): void {
    this.stopped = true;
    for (const l of this.live.values()) {
      for (const t of [l.expiry, l.ptyTimer, l.itemsTimer]) if (t) clearTimeout(t);
      l.conn.close();
    }
    this.live.clear();
    this.byTerminal.clear();
    for (const u of this.unsubs.splice(0)) { try { u(); } catch { /* gone */ } }
  }
}

export { ShareInputError };
