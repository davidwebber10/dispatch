import { isHostedBox } from '../os/hosted-mode.js';
import type { StatusService } from '../status/service.js';
import type { IncomingMessage } from 'http';
import type { WebSocket } from 'ws';
import type { PTYManager, PtySizeState } from '../pty/manager.js';
import type { SessionService } from '../sessions/service.js';
import type { TerminalMonitor } from '../terminal-monitor.js';
import { isPtyType } from '../db/terminals.js';
import { sendOrDrop } from './backpressure.js';
import { sendCompressed } from './client-wss.js';

/** The largest terminal a resize message may ask for (the same bounds the declared size at connect time uses). */
const MAX_TERMINAL_COLS = 1000;
const MAX_TERMINAL_ROWS = 500;

function parseReplayBytes(url: string | undefined): number | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url, 'http://dispatch.local');
    const raw = parsed.searchParams.get('replayBytes');
    if (!raw) return undefined;
    const requested = Number(raw);
    if (!Number.isFinite(requested) || requested <= 0) return undefined;
    return Math.min(Math.floor(requested), 4_000_000);
  } catch {
    return undefined;
  }
}

/**
 * `cols`/`rows` declare the viewer's fitted size at connect time, so the pty can be
 * resized BEFORE the replay is read (see the declared-size block below). Both must
 * be sane positive integers or the declaration is ignored entirely.
 */
function parseDeclaredSize(url: string | undefined): { cols: number; rows: number } | null {
  if (!url) return null;
  try {
    const params = new URL(url, 'http://dispatch.local').searchParams;
    const cols = Number(params.get('cols'));
    const rows = Number(params.get('rows'));
    if (!Number.isInteger(cols) || !Number.isInteger(rows)) return null;
    if (cols < 2 || cols > 1000 || rows < 2 || rows > 500) return null;
    return { cols, rows };
  } catch {
    return null;
  }
}

/**
 * `meta=1` opts the client into the scrollback-offset protocol: one JSON control
 * frame before the replay bytes. Absent (an old browser tab against a new daemon)
 * the stream stays byte-for-byte what it has always been — that tab would print
 * the JSON straight into its terminal.
 */
function wantsReplayMeta(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const raw = new URL(url, 'http://dispatch.local').searchParams.get('meta');
    return raw === '1' || raw === 'true';
  } catch {
    return false;
  }
}

/**
 * `grid=1` (2026-12-30) opts the client into the size of the grid the output is drawn for: `sizes` in the
 * replay-meta frame says which rows each part of the replay had, and a `dispatch:grid` frame precedes the
 * output of every later size. A TUI redraws "the last N rows" after a resize, so a viewer with another
 * number of rows keeps extra copies of lines. Absent, the stream is what it has always been.
 */
function wantsGrid(url: string | undefined): boolean {
  if (!url) return false;
  try { return new URL(url, 'http://dispatch.local').searchParams.get('grid') === '1'; } catch { return false; }
}

/**
 * `sizeMeta=1` opts the client into "the active device owns the size" (2026-12-01): the pty size
 * follows the viewer that was active most recently, not the last one to attach or refit. Such a client
 * names itself with `client=<id>` (stable across its reconnects and its rebuild sockets) and receives a
 * `dispatch:size` frame on attach (after any replay-meta frame, before the replay) and on every size or
 * owner change. Absent, the stream stays byte-for-byte what it has always been.
 */
function parseSizeMeta(url: string | undefined): { clientId: string } | null {
  if (!url) return null;
  try {
    const params = new URL(url, 'http://dispatch.local').searchParams;
    const raw = params.get('sizeMeta');
    if (raw !== '1' && raw !== 'true') return null;
    const client = params.get('client') ?? '';
    return { clientId: /^[A-Za-z0-9_-]{1,64}$/.test(client) ? client : `anon-${++anonViewers}` };
  } catch {
    return null;
  }
}
let anonViewers = 0;

/** Open sizeMeta sockets per terminal, per client id: an owner with none left is gone, and the next viewer may take the size. */
const liveViewers = new Map<string, Map<string, number>>();
function viewerCount(terminalId: string, clientId: string): number {
  return liveViewers.get(terminalId)?.get(clientId) ?? 0;
}
function addViewer(terminalId: string, clientId: string, delta: 1 | -1): void {
  let byClient = liveViewers.get(terminalId);
  if (!byClient) { byClient = new Map(); liveViewers.set(terminalId, byClient); }
  const next = (byClient.get(clientId) ?? 0) + delta;
  if (next > 0) byClient.set(clientId, next);
  else byClient.delete(clientId);
  if (byClient.size === 0) liveViewers.delete(terminalId);
}

/** Whether `clientId` may set the size without a claim: it owns it, or the owner is gone. */
function mayTakeSize(ptyManager: PTYManager, terminalId: string, clientId: string): boolean {
  const owner = ptyManager.getSizeOwner(terminalId);
  return owner === null || owner === clientId || viewerCount(terminalId, owner) === 0;
}

function sizeFrame(state: PtySizeState, self: string): string {
  return JSON.stringify({ type: 'dispatch:size', cols: state.cols, rows: state.rows, owner: state.owner, self });
}

export function handleTerminalConnection(
  ws: WebSocket,
  req: IncomingMessage,
  ptyManager: PTYManager,
  sessionService?: SessionService,
  monitor?: TerminalMonitor,
  status?: StatusService,
  /**
   * False for a caller with no credential that does not look like the web page (SEC-05, the middle option):
   * it may watch the terminal, but the bytes it sends are dropped, not typed as the owner, and it never
   * resizes the pty (2026-12-01: a watcher must not change the layout of the person who types).
   */
  allowInput = true,
): void {
  // Support both new URL pattern /api/terminals/:terminalId/ws
  // and legacy /api/sessions/:id/terminal
  let targetId: string | undefined;
  let isTerminalRoute = false;

  const terminalMatch = req.url?.match(/\/api\/terminals\/([^/]+)\/ws/);
  if (terminalMatch) {
    targetId = terminalMatch[1];
    isTerminalRoute = true;
  } else {
    const sessionMatch = req.url?.match(/\/api\/sessions\/([^/]+)\/terminal/);
    if (sessionMatch) {
      targetId = sessionMatch[1];
    }
  }

  if (!targetId) { ws.close(4000, 'Invalid URL'); return; }

  // Attaching triggers a full-screen repaint (nudgeRepaint's SIGWINCH below, the
  // client's initial fit resize, or a revive spawn). That's passive output — arm
  // the monitor's grace window so it can't read as thread activity.
  monitor?.suppress(targetId);

  // Revive dead PTYs: after a reboot/server restart, the DB still has terminal
  // rows but the processes are gone. If this is a PTY-type terminal and its
  // process isn't alive, relaunch it (resumes via external_id when set).
  if (isTerminalRoute && sessionService && !ptyManager.isAlive(targetId)) {
    const terminal = sessionService.getTerminal(targetId);
    // A hosted box never restarts a sign-in by itself (box defect #7): a "Sign in — X" thread whose
    // login ended stays ended; the person starts a new sign-in when they want one.
    const isHostedSignIn = !!terminal && isHostedBox() && typeof (terminal.config as { signIn?: unknown } | undefined)?.signIn === 'string';
    // A finished agent run (config.runner) is looked at, never restarted: its relaunch re-runs the saved
    // runnerPrompt from the top (a second full run, and its cost, from nothing more than opening the run page).
    // Only an explicit action (the relaunch route) starts one again. The close below tells the viewer it ended.
    const isFinishedRun = !!terminal && (terminal.config as { runner?: unknown } | undefined)?.runner === true;
    if (terminal && isPtyType(terminal.type) && !isHostedSignIn && !isFinishedRun) {
      try { sessionService.relaunchTerminal(targetId); } catch {}
    }
  }

  if (isTerminalRoute && sessionService) {
    const terminal = sessionService.getTerminal(targetId);
    if (!terminal) {
      ws.close(4004, 'Terminal not found');
      return;
    }
    if (isPtyType(terminal.type) && !ptyManager.isAlive(targetId)) {
      ws.close(1011, 'Terminal process is not running');
      return;
    }
  }

  // A viewer that declared its fitted size gets the pty resized BEFORE the replay is
  // read. A width change evicts the ring (PTYManager.resize → trimToNow) — bytes
  // wrapped for another width would only replay as shredded columns — and the SIGWINCH
  // makes the TUI repaint at the new size, arriving as live data on this same socket.
  // A matching size is a no-op, and absent params (an older client) keep the
  // historical order: replay first, resize when the client's first message lands.
  //
  // A sizeMeta viewer takes the size at attach only when nobody else holds it (no owner, or the owner
  // has no open socket left) or it is the owner coming back: a phone that opens a thread already open
  // on the desktop is passive, and the desktop keeps its width. A read-only attach never resizes.
  const sizeMeta = parseSizeMeta(req.url);
  const declared = allowInput ? parseDeclaredSize(req.url) : null;
  if (declared) {
    const current = ptyManager.getSize(targetId);
    if (sizeMeta) {
      if (current && mayTakeSize(ptyManager, targetId, sizeMeta.clientId)) {
        if (current.cols !== declared.cols || current.rows !== declared.rows) ptyManager.resize(targetId, declared.cols, declared.rows, sizeMeta.clientId);
        else ptyManager.setSizeOwner(targetId, sizeMeta.clientId);
      }
    } else if (current && (current.cols !== declared.cols || current.rows !== declared.rows)) {
      ptyManager.resize(targetId, declared.cols, declared.rows);
    }
  }
  if (sizeMeta) addViewer(targetId, sizeMeta.clientId, 1);

  // Send scrollback buffer
  const replayBytes = parseReplayBytes(req.url);
  const grid = wantsGrid(req.url);
  let buffer: string;
  if (wantsReplayMeta(req.url)) {
    // Exactly one control frame, always first, on every (re)connect that asked for it.
    const slice = ptyManager.getBufferSlice(targetId, replayBytes);
    buffer = slice.data;
    sendOrDrop(ws, JSON.stringify({
      type: 'dispatch:replay-meta',
      startOffset: slice.startOffset,
      totalWritten: ptyManager.getBufferOffsets(targetId).totalWritten,
      complete: ptyManager.isReplayComplete(targetId, replayBytes),
      // Whether a replay frame follows. The client treats the first data frame as replay (and
      // does not answer the queries in it), so it must know when none is coming: an empty ring
      // sends nothing, and the first frame is then the CLI's live startup queries.
      hasReplay: buffer.length > 0,
      ...(grid ? { sizes: slice.sizes } : {}),
    }), 'terminal');
  } else {
    buffer = ptyManager.getBuffer(targetId, replayBytes);
  }
  // The size the replay was written at, and who owns it: a passive viewer lays its terminal out at
  // this size BEFORE it writes the replay, so the replay lands at the width it was drawn for.
  const onSize = (id: string, state: PtySizeState) => {
    if (id === targetId && sizeMeta) sendOrDrop(ws, sizeFrame(state, sizeMeta.clientId), 'terminal');
  };
  if (sizeMeta) {
    const now = ptyManager.getSize(targetId);
    if (now) sendOrDrop(ws, sizeFrame({ ...now, owner: ptyManager.getSizeOwner(targetId) }, sizeMeta.clientId), 'terminal');
    ptyManager.on('size', onSize);
  }
  // The replay is the one frame of this socket that is compressed (W2-I): megabytes of text and escape codes go down
  // to a fraction on a slow link. `ws` sends in order, so live output that arrives while zlib works waits behind it.
  if (buffer) sendCompressed(ws, () => sendOrDrop(ws, buffer, 'terminal')); // the scrollback ring is 4 MB, far under the hard ceiling
  // From here on (the nudge below included) each size change goes out before the output drawn for it.
  const onGrid = (id: string, g: { cols: number; rows: number }) => {
    if (id === targetId) sendOrDrop(ws, JSON.stringify({ type: 'dispatch:grid', cols: g.cols, rows: g.rows }), 'terminal');
  };
  if (grid) ptyManager.on('grid', onGrid);
  // A trimmed replay can't reconstruct a diff-painting TUI's screen (codex only
  // redraws changed cells, so the viewer would see just the actively-updating
  // rows on black). Deliver a SIGWINCH so the app repaints everything.
  if (buffer && !ptyManager.isReplayComplete(targetId, replayBytes)) {
    ptyManager.nudgeRepaint(targetId);
  }

  // Forward PTY output to WebSocket
  const onData = (id: string, data: string) => {
    if (id === targetId) sendOrDrop(ws, data, 'terminal');
  };
  ptyManager.on('data', onData);

  // Forward WebSocket input to PTY (handle resize messages too)
  ws.on('message', (msg, isBinary) => {
    const str = typeof msg === 'string' ? msg : Buffer.isBuffer(msg) ? msg.toString('utf-8') : String(msg);
    // Resize messages are JSON: {"type":"resize","cols":N,"rows":N}
    if (str.includes('"type":"resize"')) {
      try {
        const parsed = JSON.parse(str);
        if (parsed.type === 'resize' && typeof parsed.cols === 'number' && typeof parsed.rows === 'number') {
          // A size no terminal has (NaN, 0, negative, a million columns) is dropped, not passed to the pty.
          if (Number.isInteger(parsed.cols) && Number.isInteger(parsed.rows)
            && parsed.cols >= 1 && parsed.cols <= MAX_TERMINAL_COLS && parsed.rows >= 1 && parsed.rows <= MAX_TERMINAL_ROWS
            && allowInput) { // a read-only attach never resizes
            // A sizeMeta viewer sets the size only with a claim (it was active: typed, focused, came
            // back) or when it may take it anyway (it owns it, or the owner is gone). Anything else is
            // a passive viewer's refit, which it fits locally instead.
            const owner = sizeMeta?.clientId;
            if (owner !== undefined && parsed.claim !== true && !mayTakeSize(ptyManager, targetId!, owner)) return;
            monitor?.suppress(targetId!); // the repaint a resize causes is not activity
            const now = parsed.repaint === true || owner !== undefined ? ptyManager.getSize(targetId!) : null;
            const same = !!now && now.cols === parsed.cols && now.rows === parsed.rows;
            // `repaint` at the size the terminal already has: no SIGWINCH would follow, so nudge one
            // (2026-11-06) — a viewer coming back after another device resized it gets a clean screen.
            if (parsed.repaint === true && same) {
              if (owner !== undefined) ptyManager.setSizeOwner(targetId!, owner);
              ptyManager.nudgeRepaint(targetId!);
            } else if (owner !== undefined) {
              if (same) ptyManager.setSizeOwner(targetId!, owner);
              else ptyManager.resize(targetId!, parsed.cols, parsed.rows, owner);
            } else {
              ptyManager.resize(targetId!, parsed.cols, parsed.rows);
            }
          }
          return;
        }
      } catch {}
    }
    if (!allowInput) return; // a read-only attach: nothing it sends reaches the terminal
    if (str.includes('\r')) status?.markWorking(targetId!, 'Thinking…');
    ptyManager.write(targetId!, str);
    sessionService?.noteUserInput(targetId!, str);
  });

  ws.on('close', () => {
    ptyManager.off('data', onData);
    if (grid) ptyManager.off('grid', onGrid);
    if (sizeMeta) {
      ptyManager.off('size', onSize);
      addViewer(targetId!, sizeMeta.clientId, -1);
    }
  });
}
