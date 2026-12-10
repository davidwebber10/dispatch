import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';
import { refreshTurn, type Tokens } from '../db/telemetry.js';

/**
 * The one-time repair of history that counted a resumed Claude thread more than one time.
 *
 * ## What was wrong
 *
 * Until this release a Claude Pretty thread took the first result of each CLI process as
 * a delta. After `claude --resume` (and after a fork) the result frame's `modelUsage` and
 * `total_cost_usd` hold the WHOLE SESSION LIFETIME, so each restart booked the lifetime
 * again (analytics/normalize.ts has the fix for new turns). One 21-second turn was booked
 * as 28,095,889 output tokens and $4,734.37.
 *
 * ## Which rows
 *
 * The bad rows are `usage_facts` of provider `claude-code` with the event id
 * `claude:<scope>:<model>:1` (kind `usage`) or `claude:<scope>:cost:1` (kind `cost`, the
 * dollars in `reported_cost_usd`). A scope is one CLI process; revision 1 is its first
 * observation, booked as the full cumulative total. Later revisions are true deltas. Each
 * scope also has a `usage_checkpoints` row per counter (`claude:<scope>:<model>`, or
 * `:cost` with the dollars in `input`) that holds the cumulative total at the END of the
 * scope.
 *
 * ## The rule
 *
 * Per terminal, with its scopes in the order of their first fact, and per counter:
 *
 *  - An earlier scope of the terminal has this counter. When the revision-1 fact is at or
 *    above that scope's final totals on every component, the process was a resume and the
 *    true figure is `fact - earlier totals`. Otherwise the counter started again at zero
 *    (a fresh process) and the fact is correct. Only an earlier scope of the SAME session
 *    counts: a resume keeps its session, and a new conversation starts from zero.
 *    A difference is this turn's work only when the thread did nothing else in between.
 *    When the thread had a turn that was not a Pretty turn between the two scopes (the
 *    terminal capture counted that work; this applies to the first turn of the process
 *    only), or the difference is not possible in the turn's time (the rate test below),
 *    the turn's revision-1 facts go to zero, the cost to NULL and the coverage to `partial`.
 *  - Earlier scopes exist, but none has this counter (a model first used later): correct,
 *    with the same two tests (a model that only the terminal turns used is not this turn's).
 *  - The first scope of the terminal. What it inherited cannot be known. It is inherited
 *    when the thread is a fork (`config.branchFrom`), or the thread had an earlier turn
 *    that was not a Pretty turn, or the rate is not possible: more than
 *    max(200,000, 2,000 x the turn's seconds) output tokens. Then the revision-1 facts of
 *    that turn go to zero, the cost to NULL, and the turn's coverage to `partial`.
 *    The fork and the earlier-turn tests apply to the first turn of the scope only: a model
 *    that the process first used in a later turn has a true first figure.
 *
 * ## Safety
 *
 * The repair runs one time, at the first daemon start with this code. Before any change
 * it writes the original rows to a JSON file. ONE transaction, which holds the write lock
 * from its start, tests the marker, makes the plan, copies the original rows to two backup
 * tables, changes the facts, refreshes the turn projections and sets the marker. An error rolls all of that back, is recorded, and never reaches the caller:
 * a later start tries again. `restoreResumeRepair` puts the original rows back.
 */
export const RESUME_REPAIR_KEY = 'analytics_repair_resume_v1';
export const RESUME_REPAIR_ERROR_KEY = 'analytics_repair_resume_v1_error';
const FACTS_BACKUP = 'usage_facts_repair_v1_backup';
const TURNS_BACKUP = 'usage_turns_repair_v1_backup';

export interface ResumeRepairDeps {
  /** Where the JSON backup file goes: `<data dir>/backups`. */
  backupDir: string;
  now?: () => Date;
  /** Test seam: runs inside the transaction, after every change and before the commit. */
  beforeCommit?: () => void;
}
export type ResumeRepairResult =
  | { state: 'skipped' }
  | { state: 'none' }
  | { state: 'failed'; error: string }
  | { state: 'done'; turns: number; facts: number; outputTokensRemoved: number; costUsdRemoved: number; backupFile: string };
/** What `GET /api/analytics/tracking` tells the owner. */
export interface ResumeRepairStatus {
  state: 'none' | 'done' | 'failed';
  ranAt?: string; turns?: number; outputTokensRemoved?: number; costUsdRemoved?: number; error?: string;
}

interface FactRow {
  id: string; turn_id: string; terminal_id: string; external_session_id: string; event_id: string; kind: 'usage' | 'cost'; observed_at: string;
  input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_create_tokens: number;
  reported_cost_usd: number | null;
}
interface Change { fact: FactRow; tokens: Tokens; cost: number | null }

const SCOPED = /^claude:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;
const KEYS = ['input', 'output', 'cacheRead', 'cacheCreate'] as const;
const ZERO: Tokens = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
const tokensOf = (f: FactRow): Tokens => ({ input: f.input_tokens, output: f.output_tokens, cacheRead: f.cache_read_tokens, cacheCreate: f.cache_create_tokens });
const hasTable = (db: Database.Database, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const hasRows = (db: Database.Database, name: string) => hasTable(db, name) && !!db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get();
function parseJson(raw: string | null): Record<string, any> | null {
  if (!raw) return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch { return null; }
}

/** Read only: the facts to change, and the turns that become partial. */
function plan(db: Database.Database): { changes: Change[]; partialTurns: Set<string> } {
  const facts = db.prepare(`SELECT id, turn_id, terminal_id, external_session_id, event_id, kind, observed_at, input_tokens, output_tokens,
      cache_read_tokens, cache_create_tokens, reported_cost_usd
    FROM usage_facts WHERE provider='claude-code' AND kind IN ('usage','cost') AND event_id LIKE 'claude:%'
    ORDER BY terminal_id, observed_at, rowid`).all() as FactRow[];
  // The final totals of each counter of each scope, per terminal. The revision breaks a tie between sessions.
  const finals = new Map<string, { totals: Tokens; revision: number; session: string }>();
  for (const row of db.prepare(`SELECT terminal_id, external_session_id, counter_key, totals, revision FROM usage_checkpoints
      WHERE provider='claude-code' AND counter_key LIKE 'claude:%'`).all() as { terminal_id: string; external_session_id: string; counter_key: string; totals: string; revision: number }[]) {
    const totals = parseJson(row.totals) as Tokens | null;
    if (!totals || KEYS.some((k) => typeof totals[k] !== 'number' || !Number.isFinite(totals[k]))) continue;
    const key = `${row.terminal_id}\u0000${row.counter_key}`;
    const known = finals.get(key);
    if (!known || row.revision > known.revision) finals.set(key, { totals, revision: row.revision, session: row.external_session_id });
  }

  // terminal -> its scopes in the order of their first fact -> the revision-1 facts of each scope
  const terminals = new Map<string, Map<string, { fact: FactRow; counter: string }[]>>();
  const lastSeen = new Map<string, string>(); // scope -> the time of its last fact
  const firstTurnOf = new Map<string, string>(); // scope -> the turn of its first fact
  for (const fact of facts) {
    const m = SCOPED.exec(fact.event_id);
    if (!m) continue;
    lastSeen.set(m[1], fact.observed_at); // the facts are in time order
    if (!firstTurnOf.has(m[1])) firstTurnOf.set(m[1], fact.turn_id);
    let scopes = terminals.get(fact.terminal_id);
    if (!scopes) terminals.set(fact.terminal_id, scopes = new Map());
    let first = scopes.get(m[1]);
    if (!first) scopes.set(m[1], first = []);
    if (!m[2].endsWith(':1')) continue; // a later revision, or a zero marker: a true delta already
    const counter = m[2].slice(0, -2);
    if ((fact.kind === 'cost') !== (counter === 'cost')) continue;
    first.push({ fact, counter });
  }

  const changes: Change[] = [];
  const partialTurns = new Set<string>();
  const turnOf = db.prepare('SELECT started_at, duration_ms FROM usage_turns WHERE id=?');
  const earlierOtherTurn = db.prepare("SELECT 1 FROM usage_turns WHERE terminal_id=? AND transport != 'structured' AND started_at < ? LIMIT 1");
  const otherTurnBetween = db.prepare("SELECT 1 FROM usage_turns WHERE terminal_id=? AND transport != 'structured' AND started_at > ? AND started_at < ? LIMIT 1");
  /**
   * The rate test. The time a turn had is its duration, or the time from its start to its
   * latest fact when that is longer: a turn that the start closed as interrupted has no
   * duration, and zero seconds would call every figure above 200,000 not possible.
   */
  const tooFastFor = (output: number, turn: { started_at: string; duration_ms: number | null }, group: FactRow[]) => {
    const start = Date.parse(turn.started_at);
    let seconds = (turn.duration_ms ?? 0) / 1000;
    for (const f of group) {
      const elapsed = (Date.parse(f.observed_at) - start) / 1000;
      if (Number.isFinite(elapsed) && elapsed > seconds) seconds = elapsed;
    }
    return output > Math.max(200_000, 2000 * seconds);
  };
  const configOf = db.prepare('SELECT config FROM terminals WHERE id=?');
  const change = (fact: FactRow, tokens: Tokens, cost: number | null): boolean => {
    const now = tokensOf(fact);
    if (KEYS.every((k) => now[k] === tokens[k]) && fact.reported_cost_usd === cost) return false;
    changes.push({ fact, tokens, cost });
    return true;
  };

  for (const [terminalId, scopes] of terminals) {
    const order = [...scopes.keys()];
    order.forEach((scope, index) => {
      const first = scopes.get(scope)!;
      if (!first.length) return;
      if (index === 0) {
        // The first scope of the terminal: per turn, was its first figure inherited?
        const fork = parseJson((configOf.get(terminalId) as { config: string | null } | undefined)?.config ?? null)?.branchFrom != null;
        const byTurn = new Map<string, FactRow[]>();
        for (const { fact } of first) byTurn.set(fact.turn_id, [...(byTurn.get(fact.turn_id) ?? []), fact]);
        const firstTurn = first[0].fact.turn_id; // the facts are in time order
        for (const [turnId, group] of byTurn) {
          const turn = turnOf.get(turnId) as { started_at: string; duration_ms: number | null } | undefined;
          if (!turn) continue;
          const output = group.reduce((n, f) => n + (f.kind === 'usage' ? f.output_tokens : 0), 0);
          const tooFast = tooFastFor(output, turn, group);
          const inherited = tooFast || (turnId === firstTurn && (fork || !!earlierOtherTurn.get(terminalId, turn.started_at)));
          if (!inherited) continue;
          let changed = false;
          for (const fact of group) changed = change(fact, ZERO, null) || changed;
          if (changed) partialTurns.add(turnId);
        }
        return;
      }
      // A later scope: the lifetime before this process is the final total of an earlier scope.
      // The difference is this turn's work ONLY when the thread did nothing else in between. A
      // thread that ran in terminal mode between two Pretty processes had that work counted by
      // the terminal capture, and a difference that is not possible in the turn's time holds work
      // from outside Dispatch. In both cases the true figure of the turn cannot be known.
      const byTurn = new Map<string, { fact: FactRow; tokens: Tokens; cost: number | null; since: string }[]>();
      for (const { fact, counter } of first) {
        // A resume keeps its session. An earlier process of ANOTHER session is not the lifetime
        // before this one: the thread started a new conversation (from zero), or moved to a
        // session with a history of its own.
        let earlier: Tokens | undefined;
        let since = '';
        for (let j = index - 1; j >= 0 && !earlier; j--) {
          const known = finals.get(`${terminalId}\u0000claude:${order[j]}:${counter}`);
          if (!known || known.session !== fact.external_session_id) continue;
          earlier = known.totals;
          since = lastSeen.get(order[j]) ?? '';
        }
        // The figure stays as it is when no earlier process of this session had this counter (a
        // model first used later, a new conversation), or when the counter is below the earlier
        // total (it started again). The two tests below still apply to it.
        let tokens: Tokens = tokensOf(fact);
        let cost: number | null = fact.reported_cost_usd;
        if (!earlier) since = lastSeen.get(order[index - 1]) ?? '';
        else if (fact.kind === 'cost') {
          if (cost != null && cost >= earlier.input) { tokens = ZERO; cost -= earlier.input; }
        } else {
          const before = earlier;
          if (KEYS.every((k) => tokens[k] >= before[k])) {
            tokens = { input: tokens.input - before.input, output: tokens.output - before.output,
              cacheRead: tokens.cacheRead - before.cacheRead, cacheCreate: tokens.cacheCreate - before.cacheCreate };
          }
        }
        byTurn.set(fact.turn_id, [...(byTurn.get(fact.turn_id) ?? []), { fact, tokens, cost, since }]);
      }
      for (const [turnId, group] of byTurn) {
        const turn = turnOf.get(turnId) as { started_at: string; duration_ms: number | null } | undefined;
        const output = group.reduce((n, g) => n + g.tokens.output, 0);
        const since = group.reduce((min, g) => (g.since && (!min || g.since < min) ? g.since : min), '');
        // Work from terminal mode can only be in the FIRST turn of the process: a model that the
        // process first used in a later turn has a true first figure.
        const terminalWork = turnId === firstTurnOf.get(scope) && !!since && !!turn && !!otherTurnBetween.get(terminalId, since, turn.started_at);
        const unknown = !!turn && (terminalWork || tooFastFor(output, turn, group.map((g) => g.fact)));
        let changed = false;
        for (const g of group) changed = (unknown ? change(g.fact, ZERO, null) : change(g.fact, g.tokens, g.cost)) || changed;
        if (unknown && changed) partialTurns.add(turnId);
      }
    });
  }
  return { changes, partialTurns };
}

/**
 * Run the repair. Safe to call at every start: it does nothing after the first success.
 * It never throws.
 */
export function repairResumedClaudeTurns(db: Database.Database, deps: ResumeRepairDeps): ResumeRepairResult {
  const at = (deps.now ?? (() => new Date()))();
  let written: string | null = null; // the backup file of this run, until its transaction commits
  try {
    /*
     * ONE transaction that takes the write lock at its start (IMMEDIATE). The tests, the plan,
     * the backup and the changes all see the same data, and a second daemon on this database
     * waits, then finds the marker. With the tests outside, two starts could both plan on the
     * original rows: the backup tables then held each row two times, or the second run
     * subtracted again.
     */
    const result = db.transaction((): ResumeRepairResult => {
      if (parseJson(appState.get(db, RESUME_REPAIR_KEY))?.state) return { state: 'skipped' };
      if (hasRows(db, FACTS_BACKUP) || hasRows(db, TURNS_BACKUP)) return { state: 'skipped' };

      const { changes, partialTurns } = plan(db);
      if (!changes.length) {
        appState.set(db, RESUME_REPAIR_KEY, JSON.stringify({ state: 'none', ranAt: at.toISOString() }));
        db.prepare('DELETE FROM app_state WHERE key=?').run(RESUME_REPAIR_ERROR_KEY);
        return { state: 'none' };
      }

      const factIds = [...new Set(changes.map((c) => c.fact.id))].sort();
      const turnIds = [...new Set(changes.map((c) => c.fact.turn_id))].sort();
      const fullFact = db.prepare('SELECT * FROM usage_facts WHERE id=?');
      const fullTurn = db.prepare('SELECT * FROM usage_turns WHERE id=?');
      // The backup file comes before any change: when it cannot be written, nothing changes.
      fs.mkdirSync(deps.backupDir, { recursive: true, mode: 0o700 });
      const backupFile = path.join(deps.backupDir, `analytics-repair-resume-v1-${at.toISOString().replace(/:/g, '-')}.json`);
      written = backupFile;
      fs.writeFileSync(backupFile, JSON.stringify({
        repair: RESUME_REPAIR_KEY, createdAt: at.toISOString(),
        note: 'The original usage_facts and usage_turns rows that the repair of resumed Claude turns changed.',
        facts: factIds.map((id) => fullFact.get(id)), turns: turnIds.map((id) => fullTurn.get(id)),
      }, null, 1), { mode: 0o600 });

      let outputTokensRemoved = 0;
      let costUsdRemoved = 0;
      for (const c of changes) {
        outputTokensRemoved += c.fact.output_tokens - c.tokens.output;
        costUsdRemoved += (c.fact.reported_cost_usd ?? 0) - (c.cost ?? 0);
      }
      const marker = { state: 'done', ranAt: at.toISOString(), turns: turnIds.length, facts: factIds.length, outputTokensRemoved, costUsdRemoved, backupFile };

      db.exec(`CREATE TABLE IF NOT EXISTS ${FACTS_BACKUP} AS SELECT * FROM usage_facts WHERE 0;
        CREATE TABLE IF NOT EXISTS ${TURNS_BACKUP} AS SELECT * FROM usage_turns WHERE 0;`);
      const keepFact = db.prepare(`INSERT INTO ${FACTS_BACKUP} SELECT * FROM usage_facts WHERE id=?`);
      const keepTurn = db.prepare(`INSERT INTO ${TURNS_BACKUP} SELECT * FROM usage_turns WHERE id=?`);
      for (const id of factIds) keepFact.run(id);
      for (const id of turnIds) keepTurn.run(id);
      const update = db.prepare(`UPDATE usage_facts SET input_tokens=?, output_tokens=?, cache_read_tokens=?, cache_create_tokens=?, reported_cost_usd=? WHERE id=?`);
      for (const c of changes) update.run(c.tokens.input, c.tokens.output, c.tokens.cacheRead, c.tokens.cacheCreate, c.cost, c.fact.id);
      const partial = db.prepare("UPDATE usage_turns SET coverage='partial' WHERE id=?");
      for (const id of partialTurns) partial.run(id);
      for (const id of turnIds) refreshTurn(db, id);
      appState.set(db, RESUME_REPAIR_KEY, JSON.stringify(marker));
      db.prepare('DELETE FROM app_state WHERE key=?').run(RESUME_REPAIR_ERROR_KEY);
      deps.beforeCommit?.();
      return { state: 'done', turns: turnIds.length, facts: factIds.length, outputTokensRemoved, costUsdRemoved, backupFile };
    }).immediate();
    written = null; // committed: the file is the backup of record
    if (result.state === 'done') {
      console.log(`Analytics repair: corrected ${result.turns} turns that counted a resumed Claude thread more than one time (${result.outputTokensRemoved.toLocaleString()} output tokens, $${result.costUsdRemoved.toFixed(2)}). Backup: ${result.backupFile}`);
    }
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn('Analytics repair failed; the data is not changed and the next start tries again:', message);
    // Nothing changed, so the file of this run backs up nothing: a start that fails every time must not leave one file each.
    if (written) { try { fs.rmSync(written, { force: true }); } catch { /* the folder is gone or read-only */ } }
    try { appState.set(db, RESUME_REPAIR_ERROR_KEY, JSON.stringify({ at: at.toISOString(), message })); } catch { /* the database itself is unavailable */ }
    return { state: 'failed', error: message };
  }
}

/** The state of the repair, for the owner's notice. */
export function resumeRepairStatus(db: Database.Database): ResumeRepairStatus {
  const marker = parseJson(appState.get(db, RESUME_REPAIR_KEY));
  if (marker?.state === 'done') {
    return { state: 'done', ranAt: marker.ranAt, turns: marker.turns, outputTokensRemoved: marker.outputTokensRemoved, costUsdRemoved: marker.costUsdRemoved };
  }
  const error = parseJson(appState.get(db, RESUME_REPAIR_ERROR_KEY));
  if (!marker?.state && error) return { state: 'failed', error: typeof error.message === 'string' ? error.message : 'unknown error' };
  return { state: 'none' };
}

/**
 * Put the rows back as they were before the repair. For support: no route calls this.
 * The backup tables stay, and the marker says `restored`, so the repair does not run again.
 */
export function restoreResumeRepair(db: Database.Database, now: () => Date = () => new Date()): { facts: number; turns: number } {
  const restore = (table: string, backup: string): number => {
    if (!hasTable(db, backup)) return 0;
    const current = new Set((db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name));
    const columns = (db.pragma(`table_info(${backup})`) as { name: string }[]).map((c) => c.name).filter((c) => c !== 'id' && current.has(c));
    const update = db.prepare(`UPDATE ${table} SET ${columns.map((c) => `${c}=@${c}`).join(', ')} WHERE id=@id`);
    let n = 0;
    for (const row of db.prepare(`SELECT * FROM ${backup}`).all() as Record<string, unknown>[]) n += update.run(row).changes;
    return n;
  };
  return db.transaction(() => {
    const result = { facts: restore('usage_facts', FACTS_BACKUP), turns: restore('usage_turns', TURNS_BACKUP) };
    if (result.facts || result.turns) {
      const marker = parseJson(appState.get(db, RESUME_REPAIR_KEY)) ?? {};
      appState.set(db, RESUME_REPAIR_KEY, JSON.stringify({ ...marker, state: 'restored', restoredAt: now().toISOString() }));
    }
    return result;
  })();
}
