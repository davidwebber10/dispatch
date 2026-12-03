import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import * as ptyDb from '../db/usage-pty.js';
import * as usageDb from '../db/usage.js';
import { recordMeasurement } from '../db/telemetry.js';
import { readClaudeTail } from './pty-claude.js';
import { locateCodexTranscript } from './codex-locate.js';
import { readCodexTail } from './codex-frames.js';
import { resolveTranscriptPath } from '../sessions/transcript-path.js';
import type { TurnBoundary, TurnBoundaryListener } from '../status/service.js';
import { AGENT_TYPES, isAgentType } from '../providers/agent-types.js';
import { getProvider } from '../providers/registry.js';

export interface PtyCaptureDeps {
  db: Database.Database;
  isStructured: (terminalId: string) => boolean;
  now?: () => string;
  onTurnClosed?: () => void;
  /**
   * Runs the ONE late sweep that follows a turn end. The default is one unref'd timer of
   * LATE_SWEEP_MS; a test injects a manual one. There is no periodic timer.
   */
  defer?: (fn: () => void) => void;
}
/** Claude writes the last assistant line of a turn after the Stop hook; this is the wait before the late sweep. */
export const LATE_SWEEP_MS = 3000;
export const PTY_CAPTURE_STRATEGY = Object.fromEntries(AGENT_TYPES.map((type) => [type, getProvider(type).telemetry.ptyCapture]));

/**
 * The subagent transcripts of a Claude session. For the main transcript `<dir>/<session>.jsonl`
 * Claude Code writes the usage of each subagent to `<dir>/<session>/subagents/*.jsonl`: the same
 * line format, with message ids of their own. The main transcript does not repeat that usage.
 */
function subagentFiles(file: string): { name: string; path: string }[] {
  const dir = path.join(file.replace(/\.jsonl$/, ''), 'subagents');
  try { return fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort().map((name) => ({ name, path: path.join(dir, name) })); }
  catch { return []; }
}
/** The stored cursors, or null for a state row that was never seeded with them. */
function parseOffsets(raw: string | null | undefined): Record<string, number> | null {
  if (raw == null) return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; }
  catch { return null; }
}

/** Explicit turn boundaries, independent of display status and permission pauses. */
export function attachPtyCapture(deps: PtyCaptureDeps): TurnBoundaryListener {
  const { db } = deps;
  const now = deps.now ?? (() => new Date().toISOString());
  const defer = deps.defer ?? ((fn: () => void) => { setTimeout(fn, LATE_SWEEP_MS).unref?.(); });
  const boundary = ({ terminalId, phase, threadStatus, nativeTurnId }: Omit<TurnBoundary, 'phase' | 'sessionId'> & { phase: TurnBoundary['phase'] | 'late' }): void => {
    if (deps.isStructured(terminalId)) { ptyDb.deleteState(db, terminalId); return; }
    const terminal = terminalsDb.getById(db, terminalId);
    if (!terminal || !isAgentType(terminal.type)) return;
    let cfg: Record<string, any> = {};
    try { cfg = JSON.parse(terminal.config || '{}'); } catch { /* default */ }
    if (cfg.runner) return; // AgentService owns the runner's structured stream.
    const strategy = getProvider(terminal.type).telemetry.ptyCapture;
    const sessionId = terminal.external_id ?? '';
    const workDir = terminal.working_dir || sessionsDb.getById(db, terminal.session_id)?.working_dir || '';
    const file = strategy === 'claude-transcript' ? resolveTranscriptPath(workDir, sessionId)
      : strategy === 'codex-transcript' ? locateCodexTranscript(sessionId) : null;
    const at = now();
    const open = usageDb.findOpenTurn(db, terminalId);
    // History is never booked: a subagent file that exists now starts at its current size.
    const subagentSizes = (): Record<string, number> => {
      const sizes: Record<string, number> = {};
      for (const f of file ? subagentFiles(file) : []) { try { sizes[f.name] = fs.statSync(f.path).size; } catch { /* gone again */ } }
      return sizes;
    };
    const seed = () => {
      const totals = strategy === 'codex-transcript' && file ? readCodexTail(file)?.totals : null;
      let size = 0;
      if (strategy === 'claude-transcript' && file) { try { size = fs.statSync(file).size; } catch { /* unavailable */ } }
      const aux = strategy === 'claude-transcript' && file ? subagentSizes() : {};
      ptyDb.putState(db, { terminal_id: terminalId, transcript_path: file || '', byte_offset: size,
        last_total_input: totals?.input ?? 0, last_total_output: totals?.output ?? 0,
        last_total_cached: totals?.cached ?? 0, updated_at: at, aux_offsets: JSON.stringify(aux) });
    };
    /**
     * Read each subagent transcript from its stored offset (0 for a file that is new since the
     * seed) and book the lines on `turnId`. The caller stores the returned offsets in the same
     * transaction as the facts.
     *
     * The usage and the tool calls of a subagent are booked. A `compact_boundary` line of a
     * subagent file is NOT: a subagent has a context of its own, and a compaction of it is not a
     * compaction of the thread. A Pretty thread counts only the compactions of the thread itself
     * (analytics/normalize.ts claudeCompaction); a terminal thread counts the same thing, from
     * its main transcript only. The cursor still moves past the line.
     */
    const readSubagents = (turnId: string | null, context: Parameters<typeof recordMeasurement>[2], raw: string | null | undefined): { offsets: string; booked: boolean } => {
      const offsets = parseOffsets(raw);
      // A state row from before the cursors existed: what is in the files now is history.
      if (!offsets) return { offsets: JSON.stringify(subagentSizes()), booked: false };
      let booked = false;
      for (const f of file ? subagentFiles(file) : []) {
        const from = Number.isFinite(offsets[f.name]) && offsets[f.name] > 0 ? offsets[f.name] : 0;
        const tail = readClaudeTail(f.path, from);
        if (!tail) continue;
        if (tail.nextOffset < from) { // rewritten: never book it, start again at its end
          try { offsets[f.name] = fs.statSync(f.path).size; } catch { /* gone again */ }
          continue;
        }
        if (turnId) for (const measurement of tail.measurements) {
          if (measurement.kind === 'compaction') continue;
          booked = recordMeasurement(db, turnId, context, measurement) || booked;
        }
        offsets[f.name] = tail.nextOffset;
      }
      return { offsets: JSON.stringify(offsets), booked };
    };
    /*
     * The late sweep. Claude writes the final assistant line of a turn AFTER the Stop hook, so
     * the settle read misses it. A seed at the next turn start then moved the cursor past that
     * line and it was lost (165 of 168 lost messages in real data; 46 short turns lost all).
     * Read from the stored cursor and book the lines on the most recent closed turn: that is
     * the turn they belong to, because no turn is open. The fact and the cursor move in one
     * transaction (db/usage-pty.ts), and the event id is the message id, so a line can never
     * count twice. Returns false when the stored cursor does not apply; the caller then seeds.
     */
    const lateSweep = (): { booked: boolean } | false => {
      if (strategy !== 'claude-transcript' || !file) return false;
      const prior = ptyDb.getState(db, terminalId);
      if (!prior || prior.transcript_path !== file) return false; // first sighting, or the transcript moved
      const tail = readClaudeTail(file, prior.byte_offset);
      if (!tail || tail.nextOffset < prior.byte_offset) return false; // unreadable, or rewritten: never book it
      const turn = db.prepare(`SELECT id, transport, telemetry_version FROM usage_turns
        WHERE terminal_id=? AND ended_at IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1`)
        .get(terminalId) as { id: string; transport: string; telemetry_version: number } | undefined;
      let booked = false;
      const target = turn && turn.telemetry_version === 1 && turn.transport === 'pty' ? turn.id : null;
      const context = { terminalId, provider: terminal.type, sessionId, now: at, late: true };
      if (target) for (const measurement of tail.measurements) booked = recordMeasurement(db, target, context, measurement) || booked;
      const aux = readSubagents(target, context, prior.aux_offsets);
      if (tail.nextOffset !== prior.byte_offset || aux.offsets !== prior.aux_offsets)
        ptyDb.putState(db, { ...prior, byte_offset: tail.nextOffset, updated_at: at, aux_offsets: aux.offsets });
      return { booked: booked || aux.booked };
    };
    if (phase === 'late') {
      // A new turn is open: its start made the sweep, and the tail now belongs to that turn.
      if (open) return;
      const swept = db.transaction(() => lateSweep())();
      if (swept && swept.booked) deps.onTurnClosed?.();
      return;
    }
    if (phase === 'baseline') { if (!open) db.transaction(() => { if (!lateSweep()) seed(); })(); return; }
    if (phase === 'start') {
      if (open) return; // duplicate prompt/busy, or answering an in-turn permission
      db.transaction(() => {
        if (!lateSweep()) seed();
        usageDb.openTurn(db, { id: randomUUID(), terminalId, projectId: terminal.session_id,
          provider: terminal.type, model: cfg.model ?? '', role: cfg.role ?? '', startedAt: at,
          transport: 'pty', sessionId, coverage: strategy ? 'missing' : 'unsupported',
          surface: 'thread', ...usageDb.turnSettings(cfg) });
      })();
      return;
    }
    // No guessed turn from an idle display, duplicate completion, or missed start.
    if (!open || open.ended_at !== null) return;
    db.transaction(() => {
      const prior = ptyDb.getState(db, terminalId);
      const context = { terminalId, provider: terminal.type, sessionId, now: at };
      if (strategy && file && prior && (!prior.transcript_path || prior.transcript_path === file)) {
        if (strategy === 'claude-transcript') {
          const tail = readClaudeTail(file, prior.byte_offset);
          if (tail && tail.nextOffset >= prior.byte_offset) {
            if (tail.incomplete) db.prepare("UPDATE usage_turns SET coverage='partial' WHERE id=?").run(open.id);
            for (const measurement of tail.measurements) recordMeasurement(db, open.id, context, measurement);
            const aux = readSubagents(open.id, context, prior.aux_offsets);
            ptyDb.putState(db, { ...prior, transcript_path: file, byte_offset: tail.nextOffset, updated_at: at, aux_offsets: aux.offsets });
          } else { seed(); db.prepare("UPDATE usage_turns SET coverage='partial' WHERE id=?").run(open.id); }
        } else {
          const tail = readCodexTail(file);
          if (tail?.totals && (prior.transcript_path || !open.external_session_id)) {
            const input = tail.totals.input - prior.last_total_input;
            const cached = tail.totals.cached - prior.last_total_cached;
            const output = tail.totals.output - prior.last_total_output;
            if (input >= 0 && cached >= 0 && output >= 0 && (input || cached || output)) recordMeasurement(db, open.id, context, {
              input: Math.max(0, input-cached), output, cacheRead: cached, cacheCreate: 0,
              model: tail.model, source: 'pty', eventId: nativeTurnId || `turn:${open.id}`,
              coverage: 'partial', // transcript total has no per-response model breakdown
            });
            else if (input < 0 || cached < 0 || output < 0) db.prepare("UPDATE usage_turns SET coverage='partial' WHERE id=?").run(open.id);
          }
          seed();
        }
      } else if (strategy) { seed(); db.prepare("UPDATE usage_turns SET coverage='partial' WHERE id=?").run(open.id); }
      usageDb.closeTurn(db, open.id, at, threadStatus === 'error' ? 'error' : threadStatus === 'needs_input' ? 'needs_help' : 'idle');
      db.prepare('UPDATE usage_turns SET native_turn_id=? WHERE id=?').run(nativeTurnId ?? null, open.id);
    })();
    deps.onTurnClosed?.();
    if (strategy === 'claude-transcript') defer(() => {
      try { if (db.open) boundary({ terminalId, phase: 'late', threadStatus }); }
      catch (err) { console.warn('Late usage sweep failed:', err instanceof Error ? err.message : String(err)); }
    });
  };
  return boundary;
}
