// The viewer turns that hold the tool gate (security review 2026-12-01, item 1: FAIL CLOSED).
//
// A viewer turn lives in three places at once:
//  - in SQLite (`share_viewer_turns`), so a daemon restart during a turn finds it and keeps it CLOSED;
//  - in a marker file per thread (<dataDir>/share-gate/<terminal>.turn, mode 0600), so the PreToolUse
//    command hook (gate-hook.ts) knows that a viewer turn may be active WITHOUT asking the daemon. With
//    no marker the hook allows at once; with a marker it allows only when the daemon answers "allow";
//  - in memory here, as a cache of the row.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { TurnPhase, ViewerTurn } from './tool-gate.js';

interface Raw { terminal_id: string; share_id: string; nonce: string; name: string; tools: string; phase: string; cwd: string | null; started_at: number }

const PHASES: readonly TurnPhase[] = ['pending', 'open', 'done', 'closed'];

function toTurn(r: Raw): ViewerTurn {
  let tools: string[] = [];
  try { const t = JSON.parse(r.tools); if (Array.isArray(t)) tools = t.filter((x): x is string => typeof x === 'string'); } catch { /* none */ }
  return { shareId: r.share_id, nonce: r.nonce, name: r.name, tools, phase: (PHASES as readonly string[]).includes(r.phase) ? r.phase as TurnPhase : 'closed', cwd: r.cwd };
}

/** The marker folder of a data dir. */
export function markerDir(dataDir: string): string { return path.join(dataDir, 'share-gate'); }

/** The marker file of a thread. A terminal id that is not plain is hashed, so it can never leave the folder. */
export function markerPath(dir: string, terminalId: string): string {
  const safe = /^[A-Za-z0-9_-]{1,128}$/.test(terminalId) ? terminalId : crypto.createHash('sha256').update(terminalId).digest('hex');
  return path.join(dir, `${safe}.turn`);
}

export class TurnStore {
  private readonly cache = new Map<string, ViewerTurn>();

  constructor(private readonly db: Database.Database, readonly dir: string, private readonly now: () => number = Date.now) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
    for (const r of db.prepare('SELECT * FROM share_viewer_turns').all() as Raw[]) this.cache.set(r.terminal_id, toTurn(r));
  }

  get(terminalId: string): ViewerTurn | null { const t = this.cache.get(terminalId); return t ? { ...t, tools: [...t.tools] } : null; }
  has(terminalId: string): boolean { return this.cache.has(terminalId); }
  terminals(): string[] { return [...this.cache.keys()]; }

  private writeMarker(terminalId: string, shareId: string): void {
    const file = markerPath(this.dir, terminalId);
    fs.writeFileSync(file, JSON.stringify({ shareId, at: this.now() }), { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  }

  /** A viewer prompt goes in: the row and the marker are written BEFORE the text reaches the thread. */
  begin(terminalId: string, turn: Omit<ViewerTurn, 'phase'>, phase: 'pending' | 'open'): void {
    this.writeMarker(terminalId, turn.shareId);
    this.db.prepare(`INSERT OR REPLACE INTO share_viewer_turns (terminal_id, share_id, nonce, name, tools, phase, cwd, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(terminalId, turn.shareId, turn.nonce, turn.name, JSON.stringify(turn.tools), phase, turn.cwd, this.now());
    this.cache.set(terminalId, { ...turn, tools: [...turn.tools], phase });
  }

  setPhase(terminalId: string, phase: TurnPhase): void {
    const t = this.cache.get(terminalId);
    if (!t) return;
    this.db.prepare('UPDATE share_viewer_turns SET phase = ? WHERE terminal_id = ?').run(phase, terminalId);
    t.phase = phase;
  }

  /** The turn is over: the row, then the marker (a crash between the two leaves the gate closed, never open). */
  end(terminalId: string): void {
    this.db.prepare('DELETE FROM share_viewer_turns WHERE terminal_id = ?').run(terminalId);
    this.cache.delete(terminalId);
    try { fs.rmSync(markerPath(this.dir, terminalId), { force: true }); } catch { /* the next begin rewrites it */ }
  }

  /**
   * At daemon start: every turn left from the last run is closed (deny every tool until the owner's
   * next turn), its marker is written again, and a marker with no row gets a closed row.
   */
  closeAllOnBoot(): string[] {
    const closed: string[] = [];
    for (const [tid, t] of this.cache) {
      if (t.phase !== 'closed') this.setPhase(tid, 'closed');
      this.writeMarker(tid, t.shareId);
      closed.push(tid);
    }
    let files: string[] = [];
    try { files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.turn')); } catch { /* none */ }
    const known = new Set([...this.cache.keys()].map((tid) => path.basename(markerPath(this.dir, tid))));
    for (const f of files) {
      if (known.has(f)) continue;
      const tid = f.slice(0, -'.turn'.length);
      this.db.prepare(`INSERT OR REPLACE INTO share_viewer_turns (terminal_id, share_id, nonce, name, tools, phase, cwd, started_at) VALUES (?, '', '', 'a viewer', '[]', 'closed', NULL, ?)`).run(tid, this.now());
      this.cache.set(tid, { shareId: '', nonce: '', name: 'a viewer', tools: [], phase: 'closed', cwd: null });
      closed.push(tid);
    }
    return closed;
  }
}
