import { wsUrl } from '../lib/basePath';
export interface TerminalWS {
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  send(data: string): void;
  close(): void;
}

/** The `dispatch:replay-meta` control frame (see the scrollback-offset contract).
 *  It describes WHERE in the PTY's lifetime output stream the replay that follows
 *  begins, which is the only way the client can tell whether a freshly replayed
 *  window is older, newer, or identical to what it already shows. */
export interface ReplayMeta {
  /** Absolute byte position, in the PTY's lifetime output, of the replay's first real byte. */
  startOffset: number;
  /** Total bytes the PTY has ever written (monotonic). */
  totalWritten: number;
  /** True when the replay reconstructs everything the PTY ever wrote. */
  complete: boolean;
  /** False when the server sends no replay frame at all (an empty ring), so the next data
   *  frame is live output. Absent from an older daemon. */
  hasReplay?: boolean;
}

const REPLAY_META_TYPE = 'dispatch:replay-meta';

/** The `dispatch:size` control frame (2026-12-01): the pty's size and the client that owns it.
 *  The active device owns the size; every other viewer lays the terminal out at this size and
 *  fits it into its own space instead of resizing the pty. */
export interface PtySize {
  cols: number;
  rows: number;
  /** The client id that set this size, or null when no viewer owns it. */
  owner: string | null;
}

const SIZE_FRAME_PREFIX = '{"type":"dispatch:size"';

interface Opts {
  terminalId: string;
  replayBytes?: number;
  onData: (chunk: string) => void;
  /** Supplying this opts INTO the meta protocol (adds `meta=1` to the URL). Without
   *  it the stream stays byte-for-byte what it has always been — no control frame —
   *  so an old client talking to a new daemon can never see JSON in its terminal. */
  onMeta?: (meta: ReplayMeta) => void;
  /** Fired when a *reconnection* opens, before the server replays its buffer —
   *  the consumer should clear its view (e.g. xterm.reset()) so the replayed
   *  scrollback lands on a clean screen instead of duplicating. */
  onReset?: () => void;
  /** The viewer's CURRENT fitted size, re-read on every (re)connect and sent as
   *  `cols`/`rows` URL params so the server can resize the pty BEFORE reading the
   *  replay (a width change evicts unreplayable bytes server-side — the
   *  width-scramble fix). Return null while no real fit has happened yet:
   *  declaring xterm's 80×24 default would resize the pty to a size nobody is
   *  rendering at. Absent, the URL stays byte-identical to the old client. */
  size?: () => { cols: number; rows: number } | null;
  /** Supplying this opts INTO size ownership (adds `sizeMeta=1&client=<clientId>`): the server then
   *  resizes the pty only for this client's claims (or while it owns the size) and sends a
   *  `dispatch:size` frame on attach and on every change. */
  onSize?: (size: PtySize) => void;
  /** This viewer's id for size ownership: the same for every socket of one terminal view. */
  clientId?: string;
  onClose?: () => void;
  wsFactory?: (url: string) => TerminalWS;
}

// Progressive scrollback (mobile): attach small, then step up on demand as the
// reader scrolls to the top. Desktop always passes MAX_REPLAY explicitly (or
// omits replayBytes, which defaults to the same value) so its replay is never
// trimmed and the rebuild path in TerminalTab never triggers there.
export const INITIAL_REPLAY_MOBILE = 256_000;
// Desktop (W2-I): the first replay is 1 MB, not the full 4 MB ring, and a scroll to the top steps it
// up through the same rebuild path the phone uses. On a remote link the open no longer waits on 4 MB.
export const INITIAL_REPLAY_DESKTOP = 1_000_000;
export const MAX_REPLAY = 4_000_000;

const REPLAY_STEPS = [INITIAL_REPLAY_MOBILE, 1_000_000, MAX_REPLAY];

/** Next replay size up from `current` (256K -> 1M -> 4M), saturating at MAX_REPLAY.
 *  Never returns a value smaller than `current`. */
export function nextReplayStep(current: number): number {
  for (const step of REPLAY_STEPS) {
    if (step > current) return step;
  }
  return Math.max(current, MAX_REPLAY);
}

function url(terminalId: string, replayBytes: number, meta: boolean, size?: { cols: number; rows: number } | null, clientId?: string | null): string {
  let base = wsUrl(`/api/terminals/${terminalId}/ws?replayBytes=${replayBytes}`);
  if (meta) base += '&meta=1';
  if (clientId) base += `&sizeMeta=1&client=${encodeURIComponent(clientId)}`;
  if (size) base += `&cols=${size.cols}&rows=${size.rows}`;
  return base;
}

/** Returns the parsed control frame, or null when the frame is ordinary terminal
 *  output. Deliberately conservative: anything that is not valid JSON carrying our
 *  exact `type` is data, because swallowing real PTY bytes is unrecoverable. */
function parseReplayMeta(data: unknown): ReplayMeta | null {
  if (typeof data !== 'string' || data.charCodeAt(0) !== 0x7b /* { */) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(data); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const m = parsed as Record<string, unknown>;
  if (m.type !== REPLAY_META_TYPE) return null;
  return {
    startOffset: typeof m.startOffset === 'number' ? m.startOffset : 0,
    totalWritten: typeof m.totalWritten === 'number' ? m.totalWritten : 0,
    complete: m.complete === true,
    ...(typeof m.hasReplay === 'boolean' ? { hasReplay: m.hasReplay } : {}),
  };
}

/** The parsed `dispatch:size` frame, or null for ordinary output. Only a frame that is exactly our JSON
 *  (the server writes `type` first) with numeric sizes counts: swallowing real PTY bytes is unrecoverable. */
function parseSizeFrame(data: unknown): PtySize | null {
  if (typeof data !== 'string' || !data.startsWith(SIZE_FRAME_PREFIX)) return null;
  let m: Record<string, unknown>;
  try { m = JSON.parse(data) as Record<string, unknown>; } catch { return null; }
  if (!m || typeof m !== 'object' || typeof m.cols !== 'number' || typeof m.rows !== 'number') return null;
  if (m.owner !== null && typeof m.owner !== 'string') return null;
  return { cols: m.cols, rows: m.rows, owner: m.owner };
}

/** A socket that has not opened after this long is closed and tried again. */
export const CONNECT_TIMEOUT_MS = 8000;

/** The live sockets of this page, so a resume can replace them without a remount of the terminals. */
const live = new Set<() => void>();

/** Replace every open or connecting terminal socket with a new connection, now (onReset fires when
 *  each opens, then the replay lands). Used after a resume whose liveness check failed. */
export function reconnectTerminalSockets(): void {
  for (const reconnect of [...live]) reconnect();
}

export function openTerminalSocket(opts: Opts) {
  // Mutable, NOT captured once: every reconnect must re-read it. Capturing the
  // construction-time value meant a mobile reconnect re-requested the initial
  // 256KB even after the reader had paged back to 4MB — the terminal silently
  // collapsed to the last 256KB of history on every network blip.
  let replay = opts.replayBytes ?? MAX_REPLAY;
  const wantMeta = !!opts.onMeta;
  const sizeClient = opts.onSize ? (opts.clientId ?? 'anon') : null;
  const factory = opts.wsFactory ?? ((u) => new WebSocket(u) as unknown as TerminalWS);

  let ws: TerminalWS | null = null;
  let open = false;
  let stopped = false;        // set by close() — a user-initiated teardown never reconnects
  let connectedOnce = false;  // distinguishes the first connect from a reconnect (for onReset)
  let backoff = 500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;

  /** Drop the current socket without its close handler: the caller decides what happens next. */
  function detach() {
    clearTimeout(connectTimer);
    const old = ws;
    ws = null;
    open = false;
    if (!old) return;
    old.onopen = null; old.onclose = null; old.onmessage = null;
    try { old.close(); } catch { /* ignore */ }
  }

  // Buffer sends until the socket is OPEN — otherwise resize/input thrown before
  // connect ("Still in CONNECTING state") are lost. The queue also survives a
  // reconnect so input typed during a blip is delivered once the pipe is back.
  const queue: string[] = [];
  const post = (data: string) => {
    if (open && ws) { try { ws.send(data); } catch { queue.push(data); } }
    else queue.push(data);
  };

  function connect() {
    if (stopped) return;
    const sock = factory(url(opts.terminalId, replay, wantMeta, opts.size?.() ?? null, sizeClient));
    ws = sock;
    // The server sends the control frame first on EVERY connect that asked for it,
    // so the window is exactly one frame wide, per connection.
    let expectMeta = wantMeta;
    clearTimeout(connectTimer);
    connectTimer = setTimeout(() => {
      if (stopped || ws !== sock || open) return;
      // Still CONNECTING: give up on this attempt and start another one at once. Queued input is kept.
      detach();
      opts.onClose?.();
      connect();
    }, CONNECT_TIMEOUT_MS);
    // Each handler acts only for the current socket (I3): a socket that close() or detach() dropped
    // says nothing more to the consumer, whenever its events arrive.
    sock.onopen = () => {
      if (ws !== sock) return;
      clearTimeout(connectTimer);
      open = true;
      backoff = 500;
      // On a reconnect the server replays the scrollback next; tell the consumer
      // to clear first so it isn't appended to the stale view.
      if (connectedOnce) opts.onReset?.();
      connectedOnce = true;
      while (queue.length) { try { sock.send(queue.shift()!); } catch { /* ignore */ } }
    };
    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      if (expectMeta) {
        expectMeta = false;
        const meta = parseReplayMeta(ev.data);
        if (meta) { opts.onMeta?.(meta); return; }
      }
      if (sizeClient) {
        const size = parseSizeFrame(ev.data);
        if (size) { opts.onSize?.(size); return; }
      }
      opts.onData(ev.data);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      clearTimeout(connectTimer);
      ws = null;
      open = false;
      opts.onClose?.();
      if (stopped) return;
      // The server reaps idle/frozen sockets (e.g. a backgrounded PWA that
      // stopped answering pings). Reconnect with backoff so the pane self-heals.
      timer = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 5000);
    };
  }

  const reconnect = () => {
    if (stopped) return;
    if (timer) { clearTimeout(timer); timer = undefined; }
    backoff = 500;
    detach();
    opts.onClose?.();
    connect();
  };
  live.add(reconnect);
  connect();

  return {
    send: (input: string) => post(input),
    // `repaint`: also redraw at an unchanged size (coming back to a thread another device resized).
    // `claim`: this viewer was active (typed, focused, came back) and takes the size (size ownership).
    resize: (cols: number, rows: number, opts?: { repaint?: boolean; claim?: boolean }) => post(JSON.stringify({ type: 'resize', cols, rows, ...(opts?.repaint ? { repaint: true } : {}), ...(opts?.claim ? { claim: true } : {}) })),
    /** Change the replay window used by FUTURE reconnects of this socket. Call it
     *  after the view has been rebuilt at a larger size so a later reconnect
     *  restores that size instead of shrinking the history back down. */
    setReplayBytes: (bytes: number) => { replay = bytes; },
    close: () => {
      stopped = true;
      live.delete(reconnect);
      if (timer) clearTimeout(timer);
      // I3: the handlers go with the socket, so a late close event of a dead link reaches nobody.
      detach();
    },
  };
}
