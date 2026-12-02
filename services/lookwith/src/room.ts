import { DurableObject } from 'cloudflare:workers';
import {
  LIMITS, PROTOCOL_VERSION, cleanName, colorFor, isShareConfig, parseHostFrame, parseViewerFrame,
  type CreateShareBody, type EndReason, type HostFrame, type RoomToHostFrame, type RoomToViewerFrame,
  type ShareConfig, type SnapshotFrame, type Viewer,
} from './protocol';
import { hashPin, randomId, randomToken, safeEqual, sha256Hex } from './crypto';
import type { Env } from './env';

interface Meta extends CreateShareBody {
  createdAt: number;
  wrongTotal: number;
  wrongRecent: number[];
  lockedUntil: number;
}

interface ViewerAttachment { role: 'viewer'; vid: string; name: string; color: string; lastPromptAt: number }
interface HostAttachment { role: 'host' }
type Attachment = ViewerAttachment | HostAttachment;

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

/**
 * One share = one room. The owner's Mac is the only "host" socket; viewers join with the PIN.
 * The room keeps the latest thread state (snapshot + merged deltas) so a viewer who joins late
 * sees the thread at once, even while the host is reconnecting.
 */
export class ShareRoom extends DurableObject<Env> {
  private meta: Meta | null | undefined; // undefined = not loaded yet
  private snapshot: SnapshotFrame | null | undefined;
  private snapshotDirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  // ---- storage ----------------------------------------------------------------------------------

  private async loadMeta(): Promise<Meta | null> {
    if (this.meta === undefined) this.meta = (await this.ctx.storage.get<Meta>('meta')) ?? null;
    return this.meta;
  }
  private async saveMeta(m: Meta) { this.meta = m; await this.ctx.storage.put('meta', m); }
  private async loadSnapshot(): Promise<SnapshotFrame | null> {
    if (this.snapshot === undefined) this.snapshot = (await this.ctx.storage.get<SnapshotFrame>('snapshot')) ?? null;
    return this.snapshot;
  }
  private scheduleFlush() {
    this.snapshotDirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; void this.flush(); }, 2000);
  }
  private async flush() {
    if (!this.snapshotDirty || !this.snapshot) return;
    this.snapshotDirty = false;
    await this.ctx.storage.put('snapshot', this.snapshot);
  }

  private config(m: Meta): ShareConfig {
    return { mode: m.mode, tools: m.tools, expiresAt: m.expiresAt, title: m.title };
  }

  // ---- sockets ----------------------------------------------------------------------------------

  private host(): WebSocket | null { return this.ctx.getWebSockets('host')[0] ?? null; }
  private viewers(): WebSocket[] { return this.ctx.getWebSockets('viewer'); }
  private att(ws: WebSocket): Attachment | null { return (ws.deserializeAttachment() as Attachment | null) ?? null; }

  private send(ws: WebSocket, frame: RoomToViewerFrame | RoomToHostFrame) {
    try { ws.send(JSON.stringify(frame)); } catch { /* socket closing */ }
  }
  private toViewers(frame: RoomToViewerFrame, except?: WebSocket) {
    const text = JSON.stringify(frame);
    for (const ws of this.viewers()) if (ws !== except) { try { ws.send(text); } catch { /* closing */ } }
  }
  private viewerList(): Viewer[] {
    const out: Viewer[] = [];
    for (const ws of this.viewers()) {
      const a = this.att(ws);
      if (a?.role === 'viewer') out.push({ vid: a.vid, name: a.name });
    }
    return out;
  }
  private announceViewers() {
    const list = this.viewerList();
    this.toViewers({ t: 'viewers', list });
    const h = this.host();
    if (h) this.send(h, { t: 'viewers', list });
  }

  private async end(reason: EndReason) {
    const h = this.host();
    if (h) this.send(h, { t: 'ended', reason });
    this.toViewers({ t: 'ended', reason });
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(4001, reason); } catch { /* closed */ } }
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.meta = null;
    this.snapshot = null;
  }

  // ---- HTTP entry (the Worker routes /api/shares/:id/* here) ------------------------------------

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const op = url.pathname.split('/')[4] ?? ''; // /api/shares/:id/<op>
    const owner = req.headers.get('x-lw-owner') === '1'; // set only by the Worker after the secret check

    if (op === '' && req.method === 'POST' && owner) return this.create(req);
    if (op === '' && req.method === 'PATCH' && owner) return this.patch(req);
    if (op === '' && req.method === 'DELETE' && owner) {
      if (await this.loadMeta()) await this.end('revoked');
      return json({ ok: true });
    }
    if (op === 'host' && owner) return this.acceptHost(req);
    if (op === 'info' && req.method === 'GET') return this.info();
    if (op === 'join' && req.method === 'POST') return this.join(req);
    if (op === 'me' && req.method === 'GET') return this.me(req);
    if (op === 'ws') return this.acceptViewer(req);
    return json({ error: 'not_found' }, 404);
  }

  private async create(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as CreateShareBody | null;
    if (!body || !isShareConfig(body) || (body.kind !== 'pretty' && body.kind !== 'cli')
      || !/^[0-9a-f]{64}$/.test(body.pinHash ?? '') || !/^[0-9a-f]{32}$/.test(body.pinSalt ?? '')) {
      return json({ error: 'bad_request' }, 400);
    }
    if (await this.loadMeta()) return json({ error: 'exists' }, 409);
    const m: Meta = {
      id: body.id, kind: body.kind, mode: body.mode, tools: body.tools, expiresAt: body.expiresAt,
      title: body.title, pinHash: body.pinHash, pinSalt: body.pinSalt,
      createdAt: Date.now(), wrongTotal: 0, wrongRecent: [], lockedUntil: 0,
    };
    await this.saveMeta(m);
    if (m.expiresAt) await this.ctx.storage.setAlarm(m.expiresAt);
    return json({ ok: true }, 201);
  }

  private async patch(req: Request): Promise<Response> {
    const m = await this.loadMeta();
    if (!m) return json({ error: 'not_found' }, 404);
    const body = (await req.json().catch(() => null)) as Partial<ShareConfig> | null;
    const next: ShareConfig = { ...this.config(m), ...(body ?? {}) };
    if (!isShareConfig(next)) return json({ error: 'bad_request' }, 400);
    Object.assign(m, next);
    await this.saveMeta(m);
    if (m.expiresAt) await this.ctx.storage.setAlarm(m.expiresAt);
    else await this.ctx.storage.deleteAlarm();
    this.toViewers({ t: 'config', config: next });
    return json({ ok: true });
  }

  private async info(): Promise<Response> {
    const m = await this.loadMeta();
    if (!m) return json({ exists: false });
    return json({ exists: true, title: m.title, locked: m.lockedUntil > Date.now() });
  }

  private async viewerFromCookie(req: Request, m: Meta): Promise<{ vid: string; name: string } | null> {
    const tok = cookieValue(req, `lw_${m.id}`);
    if (!tok) return null;
    return (await this.ctx.storage.get<{ vid: string; name: string }>(`tok:${await sha256Hex(tok)}`)) ?? null;
  }

  private async me(req: Request): Promise<Response> {
    const m = await this.loadMeta();
    if (!m) return json({ error: 'not_found' }, 404);
    const v = await this.viewerFromCookie(req, m);
    return v ? json({ ok: true, name: v.name }) : json({ ok: false }, 401);
  }

  private async join(req: Request): Promise<Response> {
    const m = await this.loadMeta();
    if (!m) return json({ error: 'not_found' }, 404);
    const now = Date.now();
    if (m.lockedUntil > now) return json({ error: 'locked', retryAfterMs: m.lockedUntil - now }, 429);
    const body = (await req.json().catch(() => null)) as { pin?: unknown; name?: unknown } | null;
    const name = cleanName(body?.name);
    const pin = typeof body?.pin === 'string' ? body.pin.trim() : '';
    if (!name || !/^\d{6}$/.test(pin)) return json({ error: 'bad_request' }, 400);

    if (!(await safeEqual(await hashPin(m.pinSalt, pin), m.pinHash))) {
      m.wrongTotal += 1;
      m.wrongRecent = [...m.wrongRecent.filter((t) => now - t < LIMITS.pinWindowMs), now];
      if (m.wrongTotal >= LIMITS.pinWrongTotal) {
        await this.end('pin-abuse');
        return json({ error: 'ended' }, 410);
      }
      if (m.wrongRecent.length >= LIMITS.pinWrongPerWindow) {
        m.lockedUntil = now + LIMITS.pinLockMs;
        m.wrongRecent = [];
      }
      await this.saveMeta(m);
      return json({ error: 'wrong_pin' }, 401);
    }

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
    const m = await this.loadMeta();
    if (!m) return json({ error: 'not_found' }, 404);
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
    const m = await this.loadMeta();
    if (!m) return json({ error: 'not_found' }, 404);
    const v = await this.viewerFromCookie(req, m);
    if (!v) return json({ error: 'unauthorized' }, 401);
    const pair = this.upgrade(req);
    if (!pair) return json({ error: 'upgrade_required' }, 426);
    const [client, server] = pair;
    const color = colorFor(v.vid);
    this.ctx.acceptWebSocket(server, ['viewer']);
    server.serializeAttachment({ role: 'viewer', vid: v.vid, name: v.name, color, lastPromptAt: 0 } satisfies ViewerAttachment);
    this.send(server, {
      t: 'hello', vid: v.vid, name: v.name, color, kind: m.kind, config: this.config(m), hostOnline: this.host() !== null,
    });
    const snap = await this.loadSnapshot();
    if (snap) this.send(server, snap);
    this.announceViewers();
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- hibernation handlers ---------------------------------------------------------------------

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== 'string') return;
    const a = this.att(ws);
    if (!a) return;
    if (a.role === 'host') await this.onHost(message);
    else await this.onViewer(ws, a, message);
  }

  async webSocketClose(ws: WebSocket) {
    const a = this.att(ws);
    if (a?.role === 'host') {
      if (!this.host() || this.host() === ws) this.toViewers({ t: 'host', online: false });
    } else if (a?.role === 'viewer') {
      // Clear the pointer of a viewer who left, then refresh the list (getWebSockets may still list ws).
      const who = { id: a.vid, name: a.name, color: a.color };
      this.toViewers({ t: 'presence', who, cursor: null, sel: null }, ws);
      this.toViewers({ t: 'draft', who, text: '' }, ws);
      const h = this.host();
      if (h) { this.send(h, { t: 'presence', who, cursor: null, sel: null }); this.send(h, { t: 'draft', who, text: '' }); }
      const list = this.viewerList().filter((v) => v.vid !== a.vid);
      this.toViewers({ t: 'viewers', list }, ws);
      if (h) this.send(h, { t: 'viewers', list });
    }
  }

  async webSocketError(ws: WebSocket) { await this.webSocketClose(ws); }

  private async onHost(raw: string) {
    const f = parseHostFrame(raw);
    if (!f) return;
    switch (f.t) {
      case 'snapshot':
        this.snapshot = capSnapshot(f);
        this.scheduleFlush();
        this.toViewers(this.snapshot);
        return;
      case 'items': {
        const snap = await this.loadSnapshot();
        if (snap?.kind === 'pretty') { this.snapshot = capSnapshot({ ...snap, items: mergeItems(snap.items, f.items) }); this.scheduleFlush(); }
        this.toViewers(f);
        return;
      }
      case 'pty': {
        const snap = await this.loadSnapshot();
        if (snap?.kind === 'cli') { this.snapshot = { ...snap, data: appendB64(snap.data, f.data) }; this.scheduleFlush(); }
        this.toViewers(f);
        return;
      }
      case 'resize': {
        const snap = await this.loadSnapshot();
        if (snap?.kind === 'cli') { this.snapshot = { ...snap, cols: f.cols, rows: f.rows }; this.scheduleFlush(); }
        this.toViewers(f);
        return;
      }
      case 'busy': {
        const snap = await this.loadSnapshot();
        if (snap) { this.snapshot = { ...snap, busy: f.busy }; this.scheduleFlush(); }
        this.toViewers(f);
        return;
      }
      case 'config': {
        const m = await this.loadMeta();
        if (m && isShareConfig(f.config)) {
          Object.assign(m, f.config);
          await this.saveMeta(m);
          if (m.expiresAt) await this.ctx.storage.setAlarm(m.expiresAt);
          else await this.ctx.storage.deleteAlarm();
        }
        this.toViewers(f);
        return;
      }
      case 'end':
        await this.end('revoked');
        return;
      default:
        this.toViewers(f as RoomToViewerFrame); // prompt-state, presence, draft (the owner's)
    }
  }

  private async onViewer(ws: WebSocket, a: ViewerAttachment, raw: string) {
    const f = parseViewerFrame(raw);
    if (!f) return;
    const who = { id: a.vid, name: a.name, color: a.color };
    if (f.t === 'presence') {
      const frame = { t: 'presence' as const, who, cursor: f.cursor, sel: f.sel };
      this.toViewers(frame, ws);
      const h = this.host();
      if (h) this.send(h, frame);
      return;
    }
    const m = await this.loadMeta();
    if (!m) return;
    if (f.t === 'draft') {
      // Drafts only from people who can send prompts; relayed live, never stored.
      if (m.mode !== 'interact') return;
      const frame = { t: 'draft' as const, who, text: f.text };
      this.toViewers(frame, ws);
      const h = this.host();
      if (h) this.send(h, frame);
      return;
    }
    if (m.mode !== 'interact') return this.send(ws, { t: 'error', code: 'view-only', message: 'This share is view only.' });
    const text = f.text.trim();
    if (!text) return;
    if (new TextEncoder().encode(text).length > LIMITS.promptMaxBytes) {
      return this.send(ws, { t: 'error', code: 'too-long', message: 'The message is too long (8 KB at most).' });
    }
    const now = Date.now();
    if (now - a.lastPromptAt < LIMITS.promptMinIntervalMs) {
      return this.send(ws, { t: 'error', code: 'rate-limited', message: 'Wait a few seconds before the next message.' });
    }
    const h = this.host();
    if (!h) return this.send(ws, { t: 'error', code: 'host-offline', message: 'The owner is offline. Try again later.' });
    ws.serializeAttachment({ ...a, lastPromptAt: now } satisfies ViewerAttachment);
    const pid = randomId(10);
    this.send(ws, { t: 'prompt-ack', pid, text });
    this.send(h, { t: 'prompt', pid, vid: a.vid, name: a.name, text });
  }

  async alarm() {
    const m = await this.loadMeta();
    if (!m) return;
    if (m.expiresAt && m.expiresAt <= Date.now() + 1000) await this.end('expired');
    else if (m.expiresAt) await this.ctx.storage.setAlarm(m.expiresAt);
  }
}

export { PROTOCOL_VERSION };

// ---- pure helpers (exported for tests) -----------------------------------------------------------

/** Upsert items by their `id` field, keeping first-seen order; items without an id are appended. */
export function mergeItems(base: unknown[], incoming: unknown[]): unknown[] {
  const out = base.slice();
  const index = new Map<string, number>();
  out.forEach((it, i) => { const id = idOf(it); if (id) index.set(id, i); });
  for (const it of incoming) {
    const id = idOf(it);
    if (id && index.has(id)) out[index.get(id)!] = it;
    else { if (id) index.set(id, out.length); out.push(it); }
  }
  return out;
}

function idOf(it: unknown): string | null {
  return typeof it === 'object' && it !== null && typeof (it as { id?: unknown }).id === 'string' ? (it as { id: string }).id : null;
}

/** Keep a Pretty snapshot under the storage cap by dropping the oldest items. */
export function capSnapshot(s: SnapshotFrame): SnapshotFrame {
  if (s.kind === 'cli') return { ...s, data: tailB64(s.data, LIMITS.ptyScrollbackMaxBytes) };
  let items = s.items;
  let size = JSON.stringify(items).length;
  if (size <= LIMITS.snapshotMaxBytes) return s;
  let drop = 0;
  while (size > LIMITS.snapshotMaxBytes && drop < items.length - 1) {
    size -= JSON.stringify(items[drop]).length + 1;
    drop += 1;
  }
  items = items.slice(drop);
  return { ...s, items };
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
export function tailB64(b64: string, max: number): string {
  const bytes = b64ToBytes(b64);
  return bytes.length <= max ? b64 : bytesToB64(bytes.subarray(bytes.length - max));
}
export function appendB64(a: string, b: string): string {
  const x = b64ToBytes(a);
  const y = b64ToBytes(b);
  const out = new Uint8Array(x.length + y.length);
  out.set(x); out.set(y, x.length);
  return bytesToB64(out.length > LIMITS.ptyScrollbackMaxBytes ? out.subarray(out.length - LIMITS.ptyScrollbackMaxBytes) : out);
}
