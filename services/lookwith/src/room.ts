import { DurableObject } from 'cloudflare:workers';
import {
  LIMITS, PROTOCOL_VERSION, cleanName, colorFor, nameKey, isShareConfig, isValidPin, normalizePin,
  pickConfig, IMAGE_LIMITS, IMAGE_ENVELOPE_BYTES,
  type CreateShareBody, type HostPromptFrame, type ImageUploadError, type RoomToViewerImageFrame, type ShareImagesSetting, type EndReason, type PromptState, type RoomToHostFrame, type RoomToViewerFrame,
  type ShareConfig, type Viewer,
  FILES_TAB, TAB_LIMITS, cleanTabs, isTabId, type TabInfo,
  LIVE_LIMITS,
  type ScrollFrame,
  type StateFrame,
  OLDER_LIMITS, type ViewerOlderFrame,
  KEEPALIVE,
  ROOM_LOG, SEALED_VIEWER, parseHostWire, parseViewerWire, type ViewerWire,
} from './protocol';
import { hashPin, randomId, randomToken, safeEqual, sha256Hex } from './crypto';
import type { Env } from './env';
import { atLeast, budgetStub, withTimeout, type Level, type Usage } from './budget';
import { HostLimiter, RoomMeter } from './meter';
import { HOSTED_CAPS, isHosted } from './hosted';

/** The hosted relay ends a room for its budget (top level) or by the operator; the viewer page words them. */
type RoomEndReason = EndReason | 'budget' | 'banned';

export interface Meta extends CreateShareBody {
  createdAt: number;
  wrongTotal: number;
  /** Wrong PIN times per client IP (within the window). */
  ipWrong: Record<string, number[]>;
  ipLockedUntil: Record<string, number>;
  /** Wrong PIN times from every IP (within the window) — the global backstop. */
  globalWrong: number[];
  globalLockedUntil: number;
  /** IPs that were locked at least once: their wrong PINs no longer count toward the share-wide lock. Missing in older records. */
  lockedIps?: string[];
  tokens: number;
  /** Hosted relay: the install that made the room. PATCH, DELETE and the host socket need the same one. */
  installId?: string;
  /** hex SHA-256(pinSalt + '|' + nameKey(owner's name)) (protocol 2): the relay never gets the name itself. */
  ownerNameHash?: string;
  /** "Allow images" (an Interact Pretty link only). Missing in older records: off. */
  images?: boolean;
}

/** The snapshot (and its log) is written at most this often (one alarm; Fable review H4). */
const SNAPSHOT_FLUSH_MS = 2000;
/** The storage key prefix of the log's chunks (Fable L11): each flush adds one with the frames since the last. */
const LOG_CHUNK = 'log:';

/** An uploaded image, held in memory only (Fable review M4) until the host takes it, it expires, or the share ends. */
interface HeldImage { vid: string; bytes: Uint8Array; at: number; pid?: string }

/** At most this many IPs are kept in `lockedIps` (the oldest go first). */
const LOCKED_IPS_MAX = 500;

interface ViewerAttachment { role: 'viewer'; vid: string; name: string; color: string }
interface HostAttachment { role: 'host' }
type Attachment = ViewerAttachment | HostAttachment;

const FINAL_STATES: PromptState[] = ['sent', 'declined', 'blocked', 'cancelled'];

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function cookieValue(req: Request, name: string): string | null {
  const raw = req.headers.get('cookie') ?? '';
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

/** A token bucket kept in memory per viewer (resets on hibernation, which only makes it stricter-free briefly). */
class Bucket {
  private tokens: number;
  private at = Date.now();
  constructor(readonly perSecond: number) { this.tokens = perSecond; }
  take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.perSecond, this.tokens + ((now - this.at) / 1000) * this.perSecond);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/**
 * One share = one room. The owner's Mac is the only "host" socket; viewers join with the PIN.
 * Protocol 2: the room cannot read the thread. It keeps the last sealed snapshot and the sealed stream frames after
 * it (the log, protocol.ts ROOM_LOG), so a viewer who joins late gets both, even while the host is reconnecting.
 */
export class ShareRoom extends DurableObject<Env> {
  private meta: Meta | null | undefined; // undefined = not loaded yet
  /** The last sealed snapshot as JSON text, and the sealed stream frames after it (undefined = not loaded yet). */
  private snapshot: string | null | undefined;
  private log: string[] = [];
  private logBytes = 0;
  /** When the room last asked the host for a new snapshot (memory only). */
  private resyncAt = 0;
  /** Flush state (Fable L11): the snapshot is written only when it changed; the log goes in chunks of new frames. */
  private snapDirty = false;
  /** How many frames of this.log are in storage, under these chunk keys (in order); the old ones to delete. */
  private logFlushed = 0;
  private logKeys: string[] = [];
  private staleKeys: string[] = [];
  private chunkSeq = 0;
  /** When the armed snapshot flush runs (memory only: a wake arms a new one on the next frame). */
  private flushAt: number | null = null;
  /** Hosted relay only: the budget meter and the host socket's limits (meter.ts). */
  private meter: RoomMeter | null | undefined;
  private hostLimiter: HostLimiter | null = null;
  private viewerLimiters = new WeakMap<WebSocket, HostLimiter>();
  private presenceBuckets = new Map<string, Bucket>();
  private draftBuckets = new Map<string, Bucket>();
  private activityBuckets = new Map<string, Bucket>();
  /** Waiting images by imageId (memory only: a restart of the room drops them, and the viewer attaches again). */
  private heldImages = new Map<string, HeldImage>();
  private filesBuckets = new Map<string, Bucket>();
  /** Live text frames from the host (twice the host's own throttle; the rest are dropped). */
  private liveBucket = new Bucket(LIVE_LIMITS.perSecond * 2);
  private filesRoom: number[] = [];
  private olderBuckets = new Map<string, Bucket>();
  private olderRoom: number[] = [];
  /** The owner's last scroll frame, in memory only (never stored), for a viewer who joins late. */
  private lastScroll: ScrollFrame | null = null;
  /** The host's last state frame (busy, compaction, retry, sign-in, question): memory only, for a viewer who joins. */
  private lastState: StateFrame | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalive (protocol.ts KEEPALIVE): the runtime answers a ping at once, without waking the room. A page or a
    // daemon whose ping gets no answer knows its socket died with no close (a deploy), and reconnects.
    // (Guarded: the unit tests build a room on a stub state, outside the Workers runtime.)
    if (typeof WebSocketRequestResponsePair === 'function' && typeof ctx.setWebSocketAutoResponse === 'function') {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(KEEPALIVE.ping, KEEPALIVE.pong));
    }
  }

  // ---- storage ----------------------------------------------------------------------------------

  private async loadMeta(): Promise<Meta | null> {
    if (this.meta === undefined) {
      const m = (await this.ctx.storage.get<Meta>('meta')) ?? null;
      // Deploy hygiene: a record with no protocol 2 mark is from protocol 1 (a plain title, plain tools, a plain
      // snapshot). It is deleted whole on its first access, and the room answers as missing.
      if (m && (m as { v?: unknown }).v !== PROTOCOL_VERSION) {
        for (const ws of this.ctx.getWebSockets()) { try { ws.close(4001, 'revoked'); } catch { /* closed */ } }
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        this.snapshot = null; this.log = []; this.logBytes = 0;
        this.resetFlush();
        this.meta = null;
      } else this.meta = m;
    }
    return this.meta;
  }
  private async saveMeta(m: Meta) { this.meta = m; await this.ctx.storage.put('meta', m); }
  private async loadSnapshot(): Promise<string | null> {
    if (this.snapshot === undefined) {
      const s = await this.ctx.storage.get<unknown>('snapshot');
      this.snapshot = typeof s === 'string' ? s : null; // a protocol 1 record (an object) is never served
      // The log: an older record kept it whole under `log`; now it is in chunks (`log:<seq>`, Fable L11).
      this.log = []; this.logKeys = []; this.logFlushed = 0; this.staleKeys = [];
      if (this.snapshot) {
        const whole = await this.ctx.storage.get<unknown>('log');
        if (Array.isArray(whole)) { this.log.push(...whole.filter((x): x is string => typeof x === 'string')); this.logKeys.push('log'); }
        const chunks = await this.ctx.storage.list<unknown>({ prefix: LOG_CHUNK });
        for (const [k, v] of chunks) {
          if (Array.isArray(v)) this.log.push(...v.filter((x): x is string => typeof x === 'string'));
          this.logKeys.push(k);
          this.chunkSeq = Math.max(this.chunkSeq, Number(k.slice(LOG_CHUNK.length)) + 1 || 0);
        }
        this.logFlushed = this.log.length;
      }
      this.logBytes = this.log.reduce((n, x) => n + x.length, 0);
    }
    return this.snapshot;
  }
  /**
   * The snapshot is written by the room's one alarm, at most every 2 s (Fable reviews 1 and H4): a timer kept the
   * room from hibernating, and a write on every host frame was nearly all of the cost. The same alarm also ends
   * the room at its end time (armAlarm picks the earlier of the two).
   */
  private scheduleFlush() {
    if (this.flushAt !== null) return;
    this.flushAt = Date.now() + SNAPSHOT_FLUSH_MS;
    void this.armAlarm();
  }
  /** One alarm for both: the snapshot flush (when armed) and the end time. */
  private async armAlarm() {
    const at = Math.min(this.flushAt ?? Infinity, this.meta?.expiresAt ?? Infinity);
    if (at === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }
  /** The snapshot changed (or is gone): the stored log chunks go at the next flush, with the old snapshot. */
  private newSnapshot(text: string | null) {
    this.snapshot = text; this.log = []; this.logBytes = 0;
    this.staleKeys.push(...this.logKeys);
    this.logKeys = []; this.logFlushed = 0;
    this.snapDirty = true;
  }
  /** Forget the flush state (the room's storage was cleared). */
  private resetFlush() {
    this.snapDirty = false; this.logFlushed = 0; this.logKeys = []; this.staleKeys = []; this.chunkSeq = 0;
  }
  /**
   * Writes only what changed (Fable L11): the snapshot when it is new, the frames added to the log since the last
   * flush as one chunk, and deletes the chunks of an old snapshot. Old keys go first: a failure between the two
   * leaves a snapshot with a short log (the viewer's stream check asks again), never an old log after a new snapshot.
   */
  private async flush() {
    if (this.snapshot === undefined || !this.meta) return;
    const newFrames = this.snapshot !== null && this.log.length > this.logFlushed;
    if (!this.snapDirty && !newFrames && this.staleKeys.length === 0) return;
    try {
      const gone = [...this.staleKeys, ...(this.snapDirty && this.snapshot === null ? ['snapshot'] : [])];
      for (let i = 0; i < gone.length; i += 128) await this.ctx.storage.delete(gone.slice(i, i + 128));
      this.staleKeys = [];
      const put: Record<string, unknown> = {};
      if (this.snapDirty && this.snapshot !== null) put.snapshot = this.snapshot;
      let key: string | null = null;
      const upTo = this.log.length;
      if (newFrames) { key = `${LOG_CHUNK}${String(this.chunkSeq).padStart(9, '0')}`; put[key] = this.log.slice(this.logFlushed, upTo); }
      if (Object.keys(put).length) await this.ctx.storage.put(put);
      this.snapDirty = false;
      if (key) { this.chunkSeq++; this.logKeys.push(key); this.logFlushed = upTo; }
      this.meterOf()?.write();
    } catch { /* still dirty */ }
  }

  private config(m: Meta): ShareConfig {
    return { mode: m.mode, tools: m.tools, expiresAt: m.expiresAt, title: m.title, tabs: m.tabs ?? [] };
  }
  private expired(m: Meta): boolean { return m.expiresAt !== null && m.expiresAt <= Date.now(); }

  /** Load the share, ending it first if its time has passed (the alarm is only a backstop). */
  private async live(): Promise<Meta | null> {
    const m = await this.loadMeta();
    if (m && this.expired(m)) { await this.end('expired'); return null; }
    return m;
  }

  // ---- sockets ----------------------------------------------------------------------------------

  private host(): WebSocket | null { return this.ctx.getWebSockets('host')[0] ?? null; }
  private viewers(): WebSocket[] { return this.ctx.getWebSockets('viewer'); }
  private att(ws: WebSocket): Attachment | null { return (ws.deserializeAttachment() as Attachment | null) ?? null; }

  private send(ws: WebSocket, frame: RoomToViewerImageFrame | RoomToHostFrame | HostPromptFrame | Record<string, unknown>) {
    try { ws.send(JSON.stringify(frame)); } catch { /* socket closing */ }
  }
  private toViewers(frame: RoomToViewerImageFrame | Record<string, unknown>, except?: WebSocket) {
    this.toViewersRaw(JSON.stringify(frame), except);
  }
  private toViewersRaw(text: string, except?: WebSocket) {
    for (const ws of this.viewers()) if (ws !== except) { try { ws.send(text); } catch { /* closing */ } }
  }
  private toVid(vid: string, frame: RoomToViewerFrame | Record<string, unknown>) {
    for (const ws of this.viewers()) {
      const a = this.att(ws);
      if (a?.role === 'viewer' && a.vid === vid) this.send(ws, frame);
    }
  }
  private viewerList(except?: WebSocket): Viewer[] {
    const out: Viewer[] = [];
    for (const ws of this.viewers()) {
      if (ws === except) continue;
      const a = this.att(ws);
      if (a?.role === 'viewer' && !out.some((v) => v.vid === a.vid)) out.push({ vid: a.vid, name: a.name });
    }
    return out;
  }
  private announceViewers(except?: WebSocket) {
    const list = this.viewerList(except);
    this.toViewers({ t: 'viewers', list }, except);
    const h = this.host();
    if (h) this.send(h, { t: 'viewers', list });
  }

  private async end(why: RoomEndReason) {
    const reason = why as EndReason;
    const h = this.host();
    if (h) this.send(h, { t: 'ended', reason });
    this.toViewers({ t: 'ended', reason });
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(4001, reason); } catch { /* closed */ } }
    this.resetFlush();
    this.flushAt = null;
    // Hosted: the counts go to the budget while the record (and its install) is still here. meterOf(), not the field:
    // after a hibernation the meter is not in memory, and its stored counts would go with deleteAll (Fable H1).
    try { await this.meterOf()?.close(); } catch { /* the budget is down */ }
    this.meter = undefined;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.meta = null;
    this.snapshot = null;
    this.log = [];
    this.logBytes = 0;
    this.lastScroll = null;
    this.heldImages.clear();
  }

  // ---- HTTP entry (the Worker routes /api/shares/:id/* here) ------------------------------------

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const id = req.headers.get('x-lw-id') ?? ''; // set only by the Worker, after its id check
    const op = parts[3] ?? ''; // api/shares/:id/<op>
    if (!/^[a-z2-7]{12}$/.test(id)) return json({ error: 'not_found' }, 404);
    const owner = req.headers.get('x-lw-owner') === '1'; // set only by the Worker after the secret check
    const ip = req.headers.get('x-lw-ip') ?? 'unknown'; // set only by the Worker
    const install = req.headers.get('x-lw-install'); // hosted: set only by the Worker after the token check
    try { await this.meterOf()?.req(); } catch { /* the count is lost at most */ }

    if (op === '' && req.method === 'POST' && owner) return this.ctx.blockConcurrencyWhile(() => this.create(req, id, install));
    // One install can never change, end or host another install's room (a legacy room has no install: refused).
    if (owner && !(await this.sameInstall(install))) {
      await req.arrayBuffer().catch(() => null); // read the body first: workerd fails a response sent before it
      return json({ error: 'not_found' }, 404);
    }
    if (op === '' && req.method === 'PATCH' && owner) return this.patch(req);
    if (op === '' && req.method === 'DELETE' && owner) {
      if (await this.loadMeta()) await this.end('revoked');
      return json({ ok: true });
    }
    if (op === 'host' && owner) return this.acceptHost(req);
    if (op === 'info' && req.method === 'GET') return this.info(ip);
    if (op === 'join' && req.method === 'POST') return this.join(req, ip);
    if (op === 'me' && req.method === 'GET') return this.me(req);
    if (op === 'ws') return this.acceptViewer(req);
    if (op === 'images' && req.method === 'POST' && !owner && parts.length === 4) return this.uploadImage(req);
    if (op === 'images' && req.method === 'GET' && owner && parts.length === 5) return this.takeImage(parts[4]);
    return json({ error: 'not_found' }, 404);
  }

  private async create(req: Request, id: string, install: string | null = null): Promise<Response> {
    const body = (await req.json().catch(() => null)) as CreateShareBody | null;
    // Protocol 2 only: an older daemon would send its thread in plain (Fable 10).
    if (body && body.v !== PROTOCOL_VERSION) return json({ error: 'upgrade_required' }, 426, { 'x-lw-error': 'upgrade_required' });
    if (!body || !isShareConfig(body) || (body.kind !== 'pretty' && body.kind !== 'cli')
      || !/^[0-9a-f]{64}$/.test(body.pinHash ?? '') || !/^[0-9a-f]{32}$/.test(body.pinSalt ?? '')
      || (body.ownerNameHash !== undefined && !/^[0-9a-f]{64}$/.test(String(body.ownerNameHash)))
      || ((body as ShareImagesSetting).images !== undefined && typeof (body as ShareImagesSetting).images !== 'boolean')) {
      return json({ error: 'bad_request' }, 400);
    }
    if (await this.loadMeta()) return json({ error: 'exists' }, 409);
    // Nothing from an earlier share with this id may survive (late frames, old tokens).
    await this.ctx.storage.deleteAll();
    this.snapshot = null; this.log = []; this.logBytes = 0;
    this.resetFlush();
    const m: Meta = {
      // The title and the tools stay with the owner (Fable 7): the viewers get the title in the sealed meta frame.
      v: PROTOCOL_VERSION, id, kind: body.kind, mode: body.mode, tools: [], expiresAt: body.expiresAt,
      title: '', tabs: body.tabs ?? [], pinHash: body.pinHash, pinSalt: body.pinSalt,
      ...(body.ownerNameHash ? { ownerNameHash: body.ownerNameHash } : {}),
      createdAt: Date.now(), wrongTotal: 0, ipWrong: {}, ipLockedUntil: {}, globalWrong: [], globalLockedUntil: 0, lockedIps: [], tokens: 0,
      ...(install ? { installId: install } : {}),
      images: (body as ShareImagesSetting).images === true,
    };
    this.heldImages.clear();
    await this.saveMeta(m);
    if (m.expiresAt) await this.ctx.storage.setAlarm(m.expiresAt);
    // The daemon checks the version: an older relay (no `protocol`) cannot carry sealed frames, and it ends the room.
    return json({ ok: true, protocol: PROTOCOL_VERSION }, 201);
  }

  private async applyConfig(m: Meta, patch: Partial<ShareConfig>): Promise<ShareConfig | null> {
    const next = pickConfig(patch, this.config(m));
    if (!isShareConfig(next)) return null;
    next.title = ''; next.tools = []; // never kept in plain (Fable 7)
    const hosted = this.hostedCap(m, next);
    if (hosted) next.expiresAt = hosted;
    const moved = next.expiresAt !== m.expiresAt;
    const { removed } = tabsAfterConfig(m.tabs, next.tabs);
    m.mode = next.mode; m.tools = next.tools; m.expiresAt = next.expiresAt; m.title = next.title; m.tabs = next.tabs ?? [];
    // A tab turned off: its cached cards go in this same change, before the answer (Fable review, item 4).
    if (removed.length) await this.dropTabs(removed, m);
    await this.saveMeta(m);
    await this.armAlarm();
    if (hosted && moved) await this.syncLive(m);
    this.toViewers({ t: 'config', config: next });
    if (removed.length) this.toViewers({ t: 'tabs', tabs: await this.tabInfos(m) });
    return next;
  }

  private async patch(req: Request): Promise<Response> {
    const m = await this.live();
    if (!m) return json({ error: 'not_found' }, 404);
    const body = (await req.json().catch(() => null)) as (Partial<ShareConfig> & ShareImagesSetting) | null;
    if (body?.images !== undefined && typeof body.images !== 'boolean') return json({ error: 'bad_request' }, 400);
    if (!(await this.applyConfig(m, body ?? {}))) return json({ error: 'bad_request' }, 400);
    if (typeof body?.images === 'boolean') await this.setImages(m, body.images);
    return json({ ok: true });
  }

  private locked(m: Meta, ip: string, now = Date.now()): number {
    return Math.max(m.globalLockedUntil, m.ipLockedUntil[ip] ?? 0) - now;
  }

  /** No title here: a person with only the link learns nothing about the thread. */
  private async info(ip: string): Promise<Response> {
    const m = await this.live();
    if (!m) return json({ exists: false });
    return json({ exists: true, locked: this.locked(m, ip) > 0 });
  }

  private async viewerFromCookie(req: Request, m: Meta): Promise<{ vid: string; name: string } | null> {
    const tok = cookieValue(req, `lw_${m.id}`);
    if (!tok || tok.length > 100) return null;
    return (await this.ctx.storage.get<{ vid: string; name: string }>(`tok:${await sha256Hex(tok)}`)) ?? null;
  }

  private async me(req: Request): Promise<Response> {
    const m = await this.live();
    if (!m) return json({ error: 'not_found' }, 404);
    const v = await this.viewerFromCookie(req, m);
    return v ? json({ ok: true, name: v.name }) : json({ ok: false }, 401);
  }

  private async join(req: Request, ip: string): Promise<Response> {
    const body = (await req.json().catch(() => null)) as { pin?: unknown; name?: unknown } | null;
    // Every PIN check runs alone: concurrent guesses can never slip past the lock or the counters.
    return this.ctx.blockConcurrencyWhile(() => this.joinLocked(body, ip));
  }

  private async joinLocked(body: { pin?: unknown; name?: unknown } | null, ip: string): Promise<Response> {
    const m = await this.live();
    if (!m) return json({ error: 'not_found' }, 404);
    const now = Date.now();
    const wait = this.locked(m, ip, now);
    if (wait > 0) return json({ error: 'locked', retryAfterMs: wait }, 429);
    const pin = typeof body?.pin === 'string' ? normalizePin(body.pin) : '';
    if (!isValidPin(pin)) return json({ error: 'bad_pin_format' }, 400);
    const name = cleanName(body?.name);
    if (!name) return json({ error: 'bad_name' }, 400);
    if (m.ownerNameHash && (await sha256Hex(`${m.pinSalt}|${nameKey(name)}`)) === m.ownerNameHash) return json({ error: 'bad_name' }, 400);

    if (!(await safeEqual(await hashPin(m.pinSalt, pin), m.pinHash))) {
      if (recordWrongPin(m, ip, now) === 'ended') {
        await this.end('pin-abuse');
        return json({ error: 'ended' }, 410);
      }
      await this.saveMeta(m);
      return json({ error: 'wrong_pin' }, 401);
    }

    // Two people in the room with one name would read as one person (after the PIN, so a guesser learns no names).
    const key = nameKey(name);
    if (this.viewerList().some((v) => nameKey(v.name) === key)) return json({ error: 'name_taken' }, 409);

    if (m.tokens >= LIMITS.maxTokens) return json({ error: 'full' }, 429);
    m.tokens += 1;
    delete m.ipWrong[ip];
    await this.saveMeta(m);
    const token = randomToken();
    const vid = randomId(8);
    await this.ctx.storage.put(`tok:${await sha256Hex(token)}`, { vid, name });
    const maxAge = m.expiresAt ? Math.max(60, Math.floor((m.expiresAt - now) / 1000)) : 60 * 60 * 24 * 365;
    const cookie = `lw_${m.id}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/api/shares/${m.id}; Max-Age=${maxAge}`;
    return json({ ok: true, name }, 200, { 'set-cookie': cookie });
  }

  private upgrade(req: Request): [WebSocket, WebSocket] | null {
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return null;
    const pair = new WebSocketPair();
    return [pair[0], pair[1]];
  }

  private async acceptHost(req: Request): Promise<Response> {
    const m = await this.live();
    if (!m) return json({ error: 'not_found' }, 404);
    // Protocol 2 only (Fable 10): an older daemon would send its thread in plain.
    if (new URL(req.url).searchParams.get('v') !== String(PROTOCOL_VERSION)) return json({ error: 'upgrade_required' }, 426, { 'x-lw-error': 'upgrade_required' });
    const pair = this.upgrade(req);
    if (!pair) return json({ error: 'upgrade_required' }, 426);
    const [client, server] = pair;
    for (const old of this.ctx.getWebSockets('host')) { try { old.close(4000, 'replaced'); } catch { /* closed */ } }
    this.ctx.acceptWebSocket(server, ['host']);
    server.serializeAttachment({ role: 'host' } satisfies HostAttachment);
    this.toViewers({ t: 'host', online: true });
    this.send(server, { t: 'viewers', list: this.viewerList() });
    return new Response(null, { status: 101, webSocket: client });
  }

  private async acceptViewer(req: Request): Promise<Response> {
    const m = await this.live();
    if (!m) return json({ error: 'not_found' }, 404);
    const v = await this.viewerFromCookie(req, m);
    if (!v) return json({ error: 'unauthorized' }, 401);
    const pair = this.upgrade(req);
    if (!pair) return json({ error: 'upgrade_required' }, 426);
    // One socket per viewer: a new one replaces the old (no fan-out of one token into many sockets).
    for (const ws of this.viewers()) {
      const a = this.att(ws);
      if (a?.role === 'viewer' && a.vid === v.vid) { try { ws.close(4002, 'replaced'); } catch { /* closed */ } }
    }
    const others = this.viewerList().filter((x) => x.vid !== v.vid);
    if (others.length >= this.maxViewers()) return json({ error: 'full' }, 429);
    const [client, server] = pair;
    const color = colorFor(v.vid);
    this.ctx.acceptWebSocket(server, ['viewer']);
    server.serializeAttachment({ role: 'viewer', vid: v.vid, name: v.name, color } satisfies ViewerAttachment);
    this.send(server, {
      t: 'hello', vid: v.vid, name: v.name, color, kind: m.kind, config: this.config(m), hostOnline: this.host() !== null, now: Date.now(),
    });
    await this.sendJoinState(server, m);
    this.announceViewers();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A viewer who joins: images on or off, the sealed meta, the sealed snapshot and the log after it, the tabs. */
  async sendJoinState(ws: WebSocket, m: Meta): Promise<void> {
    this.send(ws, { t: 'images', on: this.imagesOn(m) });
    const meta = await this.ctx.storage.get<string>('metaFrame');
    if (typeof meta === 'string') this.sendRaw(ws, meta);
    const snap = await this.loadSnapshot();
    if (snap) { this.sendRaw(ws, snap); for (const f of this.log) this.sendRaw(ws, f); }
    if (this.lastScroll) this.send(ws, this.lastScroll);
    if (this.lastState && this.host()) this.send(ws, this.lastState);
    await this.sendTabsTo(ws, m);
  }

  private sendRaw(ws: WebSocket, text: string) { try { ws.send(text); } catch { /* closing */ } }

  /** A sealed stream frame after the snapshot: kept in the log for a late viewer, within ROOM_LOG. */
  private async appendLog(text: string): Promise<void> {
    const snap = await this.loadSnapshot();
    if (snap === null) { this.askResync(); return; } // nothing to add to: a new snapshot is needed
    this.log.push(text);
    this.logBytes += text.length;
    if (this.logBytes > ROOM_LOG.hardBytes || this.log.length > ROOM_LOG.hardFrames) {
      this.newSnapshot(null);
      this.scheduleFlush();
      this.askResync(true);
      return;
    }
    if (this.logBytes > ROOM_LOG.softBytes || this.log.length > ROOM_LOG.softFrames) this.askResync();
    this.scheduleFlush();
  }

  private askResync(force = false) {
    const now = Date.now();
    if (!force && now - this.resyncAt < ROOM_LOG.resyncEveryMs) return;
    const h = this.host();
    if (!h) return;
    this.resyncAt = now;
    this.send(h, { t: 'resync' });
  }

  // ---- share tabs -------------------------------------------------------------------------------

  /** The labels of the tabs that are on, as the owner last sent them. */
  private async tabInfos(m: Meta): Promise<TabInfo[]> {
    return cleanTabs((await this.ctx.storage.get<TabInfo[]>('tabs')) ?? [], m.tabs ?? []);
  }

  /** Forget the cached cards of tabs that went off. */
  private async dropTabs(ids: string[], m: Meta): Promise<void> {
    await this.ctx.storage.delete(ids.map((id) => `tab:${id}`));
    const infos = cleanTabs((await this.ctx.storage.get<TabInfo[]>('tabs')) ?? [], (m.tabs ?? []).filter((t) => !ids.includes(t)));
    await this.ctx.storage.put('tabs', infos);
  }

  /** A late viewer: the tabs that are on, and the last cards of each. */
  private async sendTabsTo(ws: WebSocket, m: Meta): Promise<void> {
    const on = m.tabs ?? [];
    if (!on.length) return;
    const infos = await this.tabInfos(m);
    if (infos.length) this.send(ws, { t: 'tabs', tabs: infos });
    for (const id of on) {
      if (id === FILES_TAB) continue;
      const sealed = await this.ctx.storage.get<unknown>(`tab:${id}`);
      if (typeof sealed === 'string') this.sendRaw(ws, sealed);
    }
  }

  /** A viewer asks for a folder level or a file of the thread (Files on only). The answer comes back to that viewer alone. */
  private onFilesRequest(ws: WebSocket, a: ViewerAttachment, m: Meta, f: ViewerWire) {
    // The path is sealed: a refusal names the rid only (the page puts its own path back).
    const refuse = (error: string) => this.send(ws, { t: 'files-res', rid: f.rid, ok: false, error } as never);
    if (!(m.tabs ?? []).includes(FILES_TAB)) return refuse('The owner turned Files off.');
    const now = Date.now();
    this.filesRoom = this.filesRoom.filter((t) => now - t < 60_000);
    if (!bucket(this.filesBuckets, a.vid, TAB_LIMITS.filesPerSecond).take() || this.filesRoom.length >= TAB_LIMITS.filesRoomPerMinute) {
      return refuse('Too many requests. Wait a moment.');
    }
    this.filesRoom.push(now);
    const h = this.host();
    if (!h) return refuse('The owner is offline. Try again later.');
    this.send(h, { t: 'files', rid: f.rid, vid: a.vid, e: f.e } as never);
  }

  /**
   * A viewer asks for older items of a Pretty thread. The host answers that viewer alone; the room never keeps the
   * page (its snapshot stays the live window).
   */
  private onOlderRequest(ws: WebSocket, a: ViewerAttachment, m: Meta, f: ViewerOlderFrame) {
    const refuse = (error: string) => this.send(ws, { t: 'older-res', rid: f.rid, ok: false, error });
    if (m.kind !== 'pretty') return refuse('A terminal share has no older messages.');
    const now = Date.now();
    this.olderRoom = this.olderRoom.filter((t) => now - t < 60_000);
    if (!bucket(this.olderBuckets, a.vid, OLDER_LIMITS.perSecond).take() || this.olderRoom.length >= OLDER_LIMITS.roomPerMinute) {
      return refuse('Too many requests. Wait a moment.');
    }
    this.olderRoom.push(now);
    const h = this.host();
    if (!h) return refuse('The owner is offline. Try again later.');
    this.send(h, { t: 'older', rid: f.rid, vid: a.vid, before: f.before, limit: f.limit });
  }

  // ---- hibernation handlers ---------------------------------------------------------------------

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const a = this.att(ws);
    if (!a) return;
    if (this.meterOf() && !(await this.metered(ws, a, message))) return;
    if (typeof message !== 'string') {
      if (a.role === 'viewer') { try { ws.close(1003, 'text only'); } catch { /* closed */ } }
      return;
    }
    if (a.role === 'host') await this.onHost(message);
    else await this.onViewer(ws, a, message);
  }

  async webSocketClose(ws: WebSocket) {
    try { await this.meter?.save(); } catch { /* the counts in memory are lost at most */ }
    const a = this.att(ws);
    if (a?.role === 'host') {
      const h = this.host();
      if (!h || h === ws) { this.lastState = null; this.toViewers({ t: 'host', online: false }); }
    } else if (a?.role === 'viewer') {
      // A replaced socket of the same viewer leaves the person in the room.
      const stillHere = this.viewers().some((o) => o !== ws && (this.att(o) as ViewerAttachment | null)?.vid === a.vid);
      if (stillHere) return;
      const who = { id: a.vid, name: a.name, color: a.color };
      this.toViewers({ t: 'presence', who, cursor: null, sel: null }, ws);
      // The room cannot seal: an empty draft goes as `clear` (no text, so nothing to hide).
      this.toViewers({ t: "draft", who, clear: true } as never, ws);
      const h = this.host();
      if (h) { this.send(h, { t: 'presence', who, cursor: null, sel: null }); this.send(h, { t: 'draft', who, clear: true } as never); }
      this.presenceBuckets.delete(a.vid);
      this.draftBuckets.delete(a.vid);
      this.activityBuckets.delete(a.vid);
      this.filesBuckets.delete(a.vid);
      this.olderBuckets.delete(a.vid);
      this.announceViewers(ws);
    }
  }

  async webSocketError(ws: WebSocket) { await this.webSocketClose(ws); }

  private async onHost(raw: string) {
    const m = await this.live();
    if (!m) return; // an ended share ignores late frames
    // Protocol 2: a content frame comes sealed; the room checks its routing fields and size and passes the sealed
    // part on as it came. A plain content frame is dropped here (parseHostWire), so it never reaches a viewer.
    const f = parseHostWire(raw);
    if (!f) return;
    const pretty = m.kind === 'pretty';
    switch (f.t) {
      case 'snapshot': {
        if (f.kind !== m.kind || raw.length > LIMITS.snapshotMaxBytes) return;
        const text = JSON.stringify(f);
        // Load first (Fable re-review M-3): a cold room must know the stored log chunks, so the new snapshot deletes them.
        const had = (await this.loadSnapshot()) !== null;
        this.newSnapshot(text); this.resyncAt = 0;
        this.scheduleFlush();
        // A snapshot the room asked for (`late`, Fable M5) is for viewers who join; the connected ones have the stream.
        // When the room had none, a viewer who joined meanwhile has nothing to stream onto: it goes to all (re-review L-1).
        if (f.late !== true || !had) this.toViewersRaw(text);
        return;
      }
      case 'items': case 'pty': case 'resize': case 'busy': {
        if ((f.t === 'items' && !pretty) || ((f.t === 'pty' || f.t === 'resize') && pretty)) return;
        const text = JSON.stringify(f);
        await this.appendLog(text);
        this.toViewersRaw(text);
        return;
      }
      case 'state':
        // The thread's state (booleans): kept in memory (the latest only), never stored.
        if (!pretty) return;
        this.lastState = f as unknown as StateFrame;
        this.toViewers(f);
        return;
      case 'live':
        // The text that still streams: to the viewers only, never stored (no snapshot, no late copy).
        if (!pretty || !this.liveBucket.take()) return;
        this.toViewers(f);
        return;
      case 'meta': {
        // The sealed title and owner name: one slot, for a viewer who joins.
        const text = JSON.stringify(f);
        await this.ctx.storage.put('metaFrame', text);
        this.toViewersRaw(text);
        return;
      }
      case 'config':
        await this.applyConfig(m, f.config as Partial<ShareConfig>);
        return;
      case 'prompt-state': {
        // Only the person who wrote the prompt learns its state (the reason and text are sealed).
        const pid = f.pid as string;
        const vid = await this.ctx.storage.get<string>(`pid:${pid}`);
        if (!vid) return;
        this.toVid(vid, f);
        if (FINAL_STATES.includes(f.state as PromptState)) {
          await this.ctx.storage.delete(`pid:${pid}`);
          for (const [k, im] of this.heldImages) if (im.pid === pid) this.heldImages.delete(k);
        }
        return;
      }
      case 'tabs': {
        // Only tabs that are on; the cards of a tab no longer listed go.
        const list = cleanTabs(f.tabs, m.tabs ?? []);
        const before = (await this.ctx.storage.get<TabInfo[]>('tabs')) ?? [];
        const gone = before.map((t) => t.id).filter((id) => !list.some((t) => t.id === id));
        if (gone.length) await this.ctx.storage.delete(gone.map((id) => `tab:${id}`));
        await this.ctx.storage.put('tabs', list);
        this.toViewers({ t: 'tabs', tabs: list });
        return;
      }
      case 'tab': {
        // A tab that is off is dropped here: the room never keeps or passes its (sealed) cards.
        const tab = f.tab as string;
        if (!isTabId(tab) || tab === FILES_TAB || !(m.tabs ?? []).includes(tab)) return;
        const text = JSON.stringify(f);
        await this.ctx.storage.put(`tab:${tab}`, text);
        this.toViewersRaw(text);
        return;
      }
      case 'files-res': case 'older-res': {
        // To the asking viewer only (the vid is the routing; the viewer binds its own), never stored.
        if (f.t === 'files-res' ? !(m.tabs ?? []).includes(FILES_TAB) : !pretty) return;
        const { vid, ...toViewer } = f;
        this.toVid(vid as string, toViewer);
        return;
      }
      case 'scroll':
        // Follow the owner's scroll: to every viewer, never stored (the latest stays in memory for a late joiner).
        this.lastScroll = f as unknown as ScrollFrame;
        this.toViewers(f);
        return;
      case 'end':
        await this.end('revoked');
        return;
      default:
        this.toViewers(f); // presence (plain anchors), the owner's sealed draft
    }
  }

  private async onViewer(ws: WebSocket, a: ViewerAttachment, raw: string) {
    if (raw.length > LIMITS.frameMaxBytes) { try { ws.close(1009, 'too big'); } catch { /* closed */ } return; }
    const f = parseViewerWire(raw);
    if (!f) {
      // A sealed message over its cap: say so (the room cannot measure the text, only the sealed size).
      if (/^\{"t":"(prompt|edit-prompt)"/.test(raw) && raw.length > SEALED_VIEWER.prompt.max) {
        this.send(ws, { t: 'error', code: 'too-long', message: 'The message is too long (8 KB at most).' });
      }
      return;
    }
    const who = { id: a.vid, name: a.name, color: a.color };
    if (f.t === 'presence') {
      if (!bucket(this.presenceBuckets, a.vid, this.rate(LIMITS.presencePerSecond, 5)).take()) return;
      const frame = { t: 'presence' as const, who, cursor: f.cursor as never, sel: f.sel as never };
      this.toViewers(frame, ws);
      const h = this.host();
      if (h) this.send(h, frame);
      return;
    }
    const m = await this.live();
    if (!m) return;
    if (f.t === 'files') return this.onFilesRequest(ws, a, m, f);
    if (f.t === 'older') return this.onOlderRequest(ws, a, m, f as unknown as ViewerOlderFrame);
    if (f.t === 'activity') {
      // Visible or not, to the host only (the owner's "Viewing now"); never to other viewers, never stored.
      if (!bucket(this.activityBuckets, a.vid, LIMITS.activityPerSecond).take()) return;
      const h = this.host();
      if (h) this.send(h, { t: 'activity', who, visible: f.visible as boolean });
      return;
    }
    if (f.t === 'draft') {
      // Drafts only from people who can send prompts; sealed, relayed live, never stored.
      if (m.mode !== 'interact') return;
      if (!bucket(this.draftBuckets, a.vid, this.rate(LIMITS.draftPerSecond, 2)).take()) return;
      const frame = { t: 'draft', who, e: f.e };
      this.toViewers(frame, ws);
      const h = this.host();
      if (h) this.send(h, frame as never);
      return;
    }
    if (m.mode !== 'interact') return this.send(ws, { t: 'error', code: 'view-only', message: 'This share is view only.' });
    if (f.t === 'cancel-prompt' || f.t === 'edit-prompt') return this.onChangePrompt(ws, a, f);
    if (f.t !== 'prompt') return;
    const imageId = typeof f.imageId === 'string' ? f.imageId : undefined;
    const h = this.host();
    if (!h) return this.send(ws, { t: 'error', code: 'host-offline', message: 'The owner is offline. Try again later.' });
    // Rate limits live in storage, keyed by the person (not the socket), plus a budget for the whole room.
    // An image: this viewer's own, unclaimed, not expired, and images still on (one use, M2).
    const held = imageId ? this.heldImage(imageId) : null;
    if (imageId && (!held || held.vid !== a.vid || held.pid || !this.imagesOn(m))) {
      return this.send(ws, { t: 'error', code: 'image', message: 'The image is no longer available. Attach it again.' });
    }
    if (!(await this.takePromptRate(ws, a))) return;
    const pid = randomId(10);
    await this.ctx.storage.put(`pid:${pid}`, a.vid);
    if (held) { held.pid = pid; held.at = Date.now(); }
    // The ack echoes the sealed text: the page opens its own message (the room never reads it).
    this.send(ws, { t: 'prompt-ack', pid, e: f.e, ...(imageId ? { imageId } : {}) } as never);
    this.send(h, { t: 'prompt', pid, vid: a.vid, name: a.name, ...(imageId ? { imageId } : {}), e: f.e } as never);
  }

  // ---- viewer images (spec 2026-12-01-share-viewer-images-design.md, Fable review M1, M2, M4) ---------------

  /** Images are on: the owner allowed them on an Interact Pretty link. */
  private imagesOn(m: Meta): boolean { return m.images === true && m.mode === 'interact' && m.kind === 'pretty'; }

  private async setImages(m: Meta, on: boolean) {
    m.images = on;
    await this.saveMeta(m);
    if (!this.imagesOn(m)) this.heldImages.clear();
    this.toViewers({ t: 'images', on: this.imagesOn(m) });
  }

  /** Lazy cleanup (the room's one alarm is the share's end): an image older than its life goes. */
  private sweepImages(now = Date.now()) {
    for (const [k, im] of this.heldImages) if (now - im.at > IMAGE_LIMITS.imageTtlMs) this.heldImages.delete(k);
  }
  private heldImage(imageId: string): HeldImage | null {
    this.sweepImages();
    return this.heldImages.get(imageId) ?? null;
  }

  /**
   * POST /api/shares/:id/images (a viewer). The Worker checked the Origin and the Content-Length. Here, in this
   * order: the cookie, Interact, images on, the host online, the waiting caps and the rates (counted now, at
   * upload), then the body: counted while it is read, png or jpeg by its first bytes, matching its type.
   */
  private async uploadImage(req: Request): Promise<Response> {
    const no = (error: ImageUploadError, status: number) => json({ error }, status);
    const m = await this.live();
    if (!m) return no('not_found', 404);
    const v = await this.viewerFromCookie(req, m);
    if (!v) return no('unauthorized', 401);
    if (m.mode !== 'interact') return no('view_only', 403);
    if (!this.imagesOn(m)) return no('images_off', 403);
    if (!this.host()) return no('host_offline', 409);
    const now = Date.now();
    this.sweepImages(now);
    const held = [...this.heldImages.values()];
    if (held.filter((x) => x.vid === v.vid).length >= IMAGE_LIMITS.waitingPerViewer || held.length >= IMAGE_LIMITS.waitingPerRoom) {
      await this.countImageRate(v.vid, now);
      return no('too_many_waiting', 429);
    }
    if (!(await this.countImageRate(v.vid, now))) return no('rate_limited', 429);
    // Protocol 2: the image is sealed (counter, IV, ciphertext); the daemon checks its type after it opens it.
    const type = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/octet-stream') return no('bad_type', 415);
    const bytes = await readCapped(req, IMAGE_LIMITS.uploadMaxBytes);
    if (!bytes) return no('too_large', 413);
    if (bytes.length <= IMAGE_ENVELOPE_BYTES) return no('bad_type', 415);
    const imageId = randomHex(16);
    this.heldImages.set(imageId, { vid: v.vid, bytes, at: now });
    return json({ ok: true, imageId }, 201);
  }

  /** Count one upload for the viewer and the room (in storage, so a reconnect or a new vid does not reset it). False: over a rate. */
  private async countImageRate(vid: string, now: number): Promise<boolean> {
    const mine = ((await this.ctx.storage.get<number[]>(`imgRate:${vid}`)) ?? []).filter((t) => now - t < IMAGE_LIMITS.perViewerWindowMs);
    const room = ((await this.ctx.storage.get<number[]>('imgRoom')) ?? []).filter((t) => now - t < IMAGE_LIMITS.perRoomWindowMs);
    const over = mine.length >= IMAGE_LIMITS.perViewerInWindow || room.length >= IMAGE_LIMITS.perRoomInWindow;
    await this.ctx.storage.put({ [`imgRate:${vid}`]: [...mine, now], imgRoom: [...room, now] });
    return !over;
  }

  /** GET /api/shares/:id/images/:imageId (the owner): the bytes of a claimed image, once; then the room forgets them. */
  private async takeImage(imageId: string | undefined): Promise<Response> {
    const m = await this.live();
    if (!m || !imageId) return json({ error: 'not_found' }, 404);
    const held = this.heldImage(imageId);
    if (!held || !held.pid) return json({ error: 'not_found' }, 404);
    this.heldImages.delete(imageId);
    return new Response(held.bytes, { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
  }

  /** The per-person interval and the room budget for prompts (and edits). False: refused, the viewer is told. */
  private async takePromptRate(ws: WebSocket, a: ViewerAttachment): Promise<boolean> {
    const now = Date.now();
    const last = (await this.ctx.storage.get<number>(`rate:${a.vid}`)) ?? 0;
    const room = ((await this.ctx.storage.get<number[]>('roomPrompts')) ?? []).filter((t) => now - t < 60_000);
    if (now - last < LIMITS.promptMinIntervalMs || room.length >= LIMITS.roomPromptsPerMinute) {
      this.send(ws, { t: 'error', code: 'rate-limited', message: 'Wait a few seconds before the next message.' });
      return false;
    }
    await this.ctx.storage.put({ [`rate:${a.vid}`]: now, roomPrompts: [...room, now] });
    return true;
  }

  /**
   * The viewer withdraws or edits a prompt that has not gone in. Only its writer may: the pid must map to this
   * socket's vid (a final state deletes the map, so a sent prompt is never changed). The host gets the room's vid,
   * never one from the frame; the daemon checks the prompt's state and its owner again.
   */
  private async onChangePrompt(ws: WebSocket, a: ViewerAttachment, f: ViewerWire) {
    const owner = await this.ctx.storage.get<string>(`pid:${f.pid as string}`);
    if (owner !== a.vid) return this.send(ws, { t: 'error', code: 'not-editable', message: 'That message can no longer change.' });
    const h = this.host();
    if (!h) return this.send(ws, { t: 'error', code: 'host-offline', message: 'The owner is offline. Try again later.' });
    if (f.t === 'cancel-prompt') return this.send(h, { t: 'cancel-prompt', pid: f.pid as string, vid: a.vid });
    // An edit is checked again like a new prompt: the same per-person and room limits. Its text is sealed.
    if (!(await this.takePromptRate(ws, a))) return;
    this.send(h, { t: 'edit-prompt', pid: f.pid, vid: a.vid, e: f.e } as never);
  }

  // ---- the hosted relay (budget meter, installs) -------------------------------------------------

  private meterOf(): RoomMeter | null {
    if (this.meter === undefined) {
      const every = (v: string | undefined) => (Number(v) >= 1 ? Math.floor(Number(v)) : undefined);
      this.meter = isHosted(this.env) && this.env.BUDGET
        ? new RoomMeter(this.ctx.storage, (d, final) => this.report(d, final), { persistEvery: every(this.env.METER_PERSIST_EVERY), flushEvery: every(this.env.METER_FLUSH_EVERY) })
        : null;
    }
    return this.meter;
  }

  private async report(delta: Usage, final: boolean): Promise<Level> {
    const m = await this.loadMeta();
    if (!m?.installId) return 'normal';
    return (await withTimeout(budgetStub(this.env).report(m.installId, m.id, delta, final))).level;
  }

  /** Count a message before it is parsed; hold the host to its rate; end the room at the top level. False: dropped. */
  private async metered(ws: WebSocket, a: Attachment, message: string | ArrayBuffer): Promise<boolean> {
    const size = typeof message === 'string' ? message.length : message.byteLength;
    let limiter: HostLimiter | undefined;
    if (a.role === 'host') {
      limiter = this.hostLimiter ??= new HostLimiter({ framesPerSecond: HOSTED_CAPS.hostFramesPerSecond, bytesPerSecond: HOSTED_CAPS.hostBytesPerSecond, frameMaxBytes: HOSTED_CAPS.hostFrameMaxBytes });
    } else {
      // One per viewer socket (Fable M4); in memory, so a wake starts full (never looser than one second).
      limiter = this.viewerLimiters.get(ws);
      if (!limiter) {
        limiter = new HostLimiter({ framesPerSecond: HOSTED_CAPS.viewerFramesPerSecond, bytesPerSecond: HOSTED_CAPS.viewerBytesPerSecond, frameMaxBytes: LIMITS.frameMaxBytes });
        this.viewerLimiters.set(ws, limiter);
      }
    }
    const r = limiter.take(size);
    if (r !== 'ok') { try { ws.close(r === 'too_big' ? 1009 : 1008, r); } catch { /* closed */ } return false; }
    const level = await this.meterOf()!.msg(a.role === 'host' ? size : 0);
    if (level === 'end' && await this.loadMeta()) { await this.end('budget'); return false; }
    return true;
  }

  /** The rate at the degraded level (presence ≤ 5/s, drafts ≤ 2/s) or the normal one. */
  private rate(normal: number, degraded: number): number {
    return this.meter && atLeast(this.meter.level, 'degraded') ? Math.min(normal, degraded) : normal;
  }

  private async sameInstall(install: string | null): Promise<boolean> {
    const m = await this.loadMeta();
    return !m || (m.installId ?? null) === (install ?? null);
  }

  /**
   * Hosted: the end time a change may set, never past the creation time + the mode's cap and never "no end" (Fable
   * H3: a PATCH lifted the cap, and the Budget forgot the room at its first end time). Null: not hosted.
   */
  private hostedCap(m: Meta, next: ShareConfig): number | null {
    if (!m.installId || !isHosted(this.env)) return null;
    const cap = m.createdAt + (next.mode === 'view' ? HOSTED_CAPS.viewMaxMs : HOSTED_CAPS.interactMaxMs);
    return next.expiresAt === null ? cap : Math.min(next.expiresAt, cap);
  }

  /** The Budget's live record follows the room's end time (its 3-slot count and the ban reach the room). */
  private async syncLive(m: Meta) {
    if (!m.installId || m.expiresAt === null || !this.env.BUDGET) return;
    try { await withTimeout(budgetStub(this.env).setLive(m.installId, m.id, m.expiresAt)); } catch { /* the budget is down: a report later */ }
  }

  private maxViewers(): number { return this.meterOf() ? HOSTED_CAPS.viewersPerShare : LIMITS.maxViewers; }

  /** Hosted relay: the budget meter (top level) or the operator ends this room. Returns the install that made it. */
  async endBy(reason: 'budget' | 'banned' | 'revoked'): Promise<string | null> {
    const m = await this.loadMeta();
    if (!m) return null;
    await this.end(reason);
    return m.installId ?? null;
  }

  async alarm() {
    const m = await this.loadMeta();
    if (!m) return;
    if (m.expiresAt && m.expiresAt <= Date.now() + 1000) { await this.end('expired'); return; }
    this.flushAt = null;
    await this.flush();
    await this.armAlarm();
  }
}

export { PROTOCOL_VERSION };

function bucket(map: Map<string, Bucket>, key: string, perSecond: number): Bucket {
  let b = map.get(key);
  if (!b || b.perSecond !== perSecond) { b = new Bucket(perSecond); map.set(key, b); }
  return b;
}

// ---- pure helpers (exported for tests) -----------------------------------------------------------

/**
 * Count one wrong PIN from `ip` (changes `m`). Five in the window lock that IP. Thirty in the window,
 * from IPs that were never locked, lock the share for everyone; an IP that was locked once no longer
 * counts there, so one IP cannot burn the share-wide lock alone. The total (100) ends the share.
 */
export function recordWrongPin(
  m: Pick<Meta, 'wrongTotal' | 'ipWrong' | 'ipLockedUntil' | 'globalWrong' | 'globalLockedUntil' | 'lockedIps'>,
  ip: string, now: number,
): 'wrong' | 'ended' {
  m.wrongTotal += 1;
  if (m.wrongTotal >= LIMITS.pinWrongTotal) return 'ended';
  const lockedIps = m.lockedIps ?? [];
  const mine = [...(m.ipWrong[ip] ?? []).filter((t) => now - t < LIMITS.pinWindowMs), now];
  m.ipWrong[ip] = mine;
  m.globalWrong = m.globalWrong.filter((t) => now - t < LIMITS.pinWindowMs);
  if (!lockedIps.includes(ip)) m.globalWrong.push(now);
  // Forget stale IPs so the record stays small.
  for (const [k, v] of Object.entries(m.ipWrong)) if (!v.some((t) => now - t < LIMITS.pinWindowMs)) delete m.ipWrong[k];
  for (const [k, v] of Object.entries(m.ipLockedUntil)) if (v <= now) delete m.ipLockedUntil[k];
  if (mine.length >= LIMITS.pinWrongPerWindow) {
    m.ipLockedUntil[ip] = now + LIMITS.pinLockMs;
    delete m.ipWrong[ip];
    if (!lockedIps.includes(ip)) lockedIps.push(ip);
  }
  m.lockedIps = lockedIps.slice(-LOCKED_IPS_MAX);
  if (m.globalWrong.length >= LIMITS.pinWrongGlobalPerWindow) { m.globalLockedUntil = now + LIMITS.pinLockMs; m.globalWrong = []; }
  return 'wrong';
}

/** 16 random bytes as hex (an image id: 128 bits, never guessed). */
function randomHex(n: number): string {
  const b = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

/** The request body, counted while it is read: null when it passes `max` bytes (the read stops there). */
async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { try { await reader.cancel(); } catch { /* gone */ } return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** What a config change does to the tabs: the ones it turned off (their cached cards must go at once). */
export function tabsAfterConfig(before: readonly string[] | undefined, after: readonly string[] | undefined): { removed: string[] } {
  return { removed: (before ?? []).filter((t) => !(after ?? []).includes(t)) };
}
