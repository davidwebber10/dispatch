import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { StatusService } from '../../src/status/service.js';
import { ThreadConfigStore } from '../../src/sessions/thread-config.js';

// Ghost heal: the live process's self-reported session id is authoritative when the STORED
// id has no transcript anywhere (a captured id from a boot that never ran a turn — the
// Dispatch coordinator was locked onto such a ghost and Control Plane served 0 items
// forever). A stored id whose transcript EXISTS is still never overwritten.
vi.mock('../../src/sessions/transcript-path.js', () => ({
  resolveTranscriptPath: vi.fn((workDir: string, sessionId: string) =>
    sessionId.startsWith('ghost') ? undefined : `/fake/${sessionId}.jsonl`),
}));

let db: Database.Database;
let broadcaster: { broadcast: ReturnType<typeof vi.fn> };

beforeEach(() => {
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 'proj', provider: 'claude-code', name: 'p', workingDir: '/x' });
  terminalsDb.create(db, { id: 'term', sessionId: 'proj', type: 'claude-code', label: 't', skipPermissions: true });
  broadcaster = { broadcast: vi.fn() };
});

const statusEvents = () => broadcaster.broadcast.mock.calls.map((c) => c[0]).filter((e: any) => e.type === 'terminal:status');

describe('StatusService', () => {
  it('opening a CLI without a prompt is waiting, not working', () => {
    new StatusService(db, broadcaster).ingest('claude', 'term', { hook_event_name: 'SessionStart' });
    expect(terminalsDb.getById(db, 'term')?.status).toBe('waiting');
  });

  it('ignores unknown hook providers and hooks for another harness', () => {
    const service = new StatusService(db, broadcaster);
    for (const provider of ['unknown', 'toString', 'grok', 'codex']) {
      service.ingest(provider, 'term', { hook_event_name: 'UserPromptSubmit', type: 'agent-turn-complete', session_id: 'foreign' });
    }
    expect(terminalsDb.getById(db, 'term')?.external_id).toBeNull();
    expect(broadcaster.broadcast).not.toHaveBeenCalled();
  });

  it('settles Grok standalone Idle and consumes Codex declarations at its boundary', () => {
    const service = new StatusService(db, broadcaster);
    terminalsDb.create(db, { id: 'g', sessionId: 'proj', type: 'grok', label: 'G' });
    service.markWorking('g');
    service.ingest('grok', 'g', { hook_event_name: 'Idle' });
    expect(terminalsDb.getById(db, 'g')?.status).toBe('waiting');
    terminalsDb.create(db, { id: 'c', sessionId: 'proj', type: 'codex', label: 'C', config: { pendingDeclaration: { state: 'needs_you', summary: 'Need an answer' } } });
    service.ingest('codex', 'c', { type: 'agent-turn-complete' });
    expect(terminalsDb.getById(db, 'c')?.status).toBe('needs_input');
  });

  it.each(['claude-code', 'codex', 'grok', 'opencode'] as const)('reconciles %s process exit and project status', (type) => {
    terminalsDb.create(db, { id: 'exit', sessionId: 'proj', type, label: type });
    const service = new StatusService(db, broadcaster);
    service.markWorking('exit');
    service.markExited('exit', 0);
    expect(terminalsDb.getById(db, 'exit')?.status).toBe('waiting');
    expect(sessionsDb.getById(db, 'proj')?.status).toBe('waiting');
    service.markWorking('exit');
    service.markExited('exit', 1);
    expect(terminalsDb.getById(db, 'exit')?.status).toBe('error');
  });

  it('captures session_id from the first claude event (fixes unlinked threads)', () => {
    new StatusService(db, broadcaster).ingest('claude', 'term', { hook_event_name: 'SessionStart', session_id: 'sid-1' });
    expect(terminalsDb.getById(db, 'term')?.external_id).toBe('sid-1');
  });

  it('does not clobber an existing external_id whose transcript exists', () => {
    terminalsDb.create(db, { id: 't2', sessionId: 'proj', type: 'claude-code', label: 't2', skipPermissions: true, externalId: 'orig' });
    new StatusService(db, broadcaster).ingest('claude', 't2', { hook_event_name: 'SessionStart', session_id: 'new' });
    expect(terminalsDb.getById(db, 't2')?.external_id).toBe('orig');
  });

  it('HEALS a ghost external_id (stored id has no transcript anywhere)', () => {
    terminalsDb.create(db, { id: 't3', sessionId: 'proj', type: 'claude-code', label: 't3', skipPermissions: true, externalId: 'ghost-1' });
    new StatusService(db, broadcaster).ingest('claude', 't3', { hook_event_name: 'SessionStart', session_id: 'real-1' });
    expect(terminalsDb.getById(db, 't3')?.external_id).toBe('real-1');
  });

  it('a ghost stored id is left alone when the reported id is the SAME id (no pointless write)', () => {
    terminalsDb.create(db, { id: 't4', sessionId: 'proj', type: 'claude-code', label: 't4', skipPermissions: true, externalId: 'ghost-2' });
    new StatusService(db, broadcaster).ingest('claude', 't4', { hook_event_name: 'SessionStart', session_id: 'ghost-2' });
    expect(terminalsDb.getById(db, 't4')?.external_id).toBe('ghost-2');
  });

  it('maps events to terminal status + broadcasts rich threadStatus + activity', () => {
    const s = new StatusService(db, broadcaster);
    s.ingest('claude', 'term', { hook_event_name: 'PreToolUse', session_id: 'sid-1', tool_name: 'Bash', tool_input: { command: 'npm test' } });
    expect(terminalsDb.getById(db, 'term')?.status).toBe('working');
    expect(statusEvents().at(-1)).toMatchObject({ terminalId: 'term', status: 'working', threadStatus: 'working', activity: 'Running: npm test' });

    s.ingest('claude', 'term', { hook_event_name: 'Notification', session_id: 'sid-1', notification_type: 'permission_prompt' });
    expect(terminalsDb.getById(db, 'term')?.status).toBe('needs_input');
    expect(statusEvents().at(-1)).toMatchObject({ threadStatus: 'needs_input', activity: 'Waiting for approval' });

    s.ingest('claude', 'term', { hook_event_name: 'Stop', session_id: 'sid-1' });
    expect(terminalsDb.getById(db, 'term')?.status).toBe('waiting');
  });

  it('codex turn-complete -> idle (waiting) + captures thread-id', () => {
    terminalsDb.create(db, { id: 'cx', sessionId: 'proj', type: 'codex', label: 'c', skipPermissions: true });
    new StatusService(db, broadcaster).ingest('codex', 'cx', { type: 'agent-turn-complete', 'thread-id': 'th-7' });
    expect(terminalsDb.getById(db, 'cx')?.external_id).toBe('th-7');
    expect(terminalsDb.getById(db, 'cx')?.status).toBe('waiting');
  });

  it('markWorking sets working', () => {
    const s = new StatusService(db, broadcaster);
    s.ingest('claude', 'term', { hook_event_name: 'Stop', session_id: 'sid-1' });
    s.markWorking('term', 'Thinking…');
    expect(terminalsDb.getById(db, 'term')?.status).toBe('working');
  });

  it('ignores events for unknown terminals', () => {
    expect(() => new StatusService(db, broadcaster).ingest('claude', 'nope', { hook_event_name: 'Stop', session_id: 'x' })).not.toThrow();
  });

  it('markScheduled persists status="scheduled" (free-form, not "waiting"/"idle") and broadcasts it', () => {
    const s = new StatusService(db, broadcaster);
    s.markWorking('term');
    s.markScheduled('term', 'Scheduled — watching CI run');
    expect(terminalsDb.getById(db, 'term')?.status).toBe('scheduled');
    expect(statusEvents().at(-1)).toMatchObject({ terminalId: 'term', status: 'scheduled', threadStatus: 'scheduled', activity: 'Scheduled — watching CI run' });
  });

  it('markScheduled stamps config.scheduledWake (best effort, for a future "resumes when…" tooltip) without clobbering existing config', () => {
    terminalsDb.writeConfigRaw(db, 'term', { transport: 'structured', agentType: 'implementer' });
    new StatusService(db, broadcaster).markScheduled('term', 'Scheduled — watching CI run');
    const config = terminalsDb.getById(db, 'term')?.config;
    expect(JSON.parse(config || '{}')).toMatchObject({ transport: 'structured', agentType: 'implementer', scheduledWake: 'Scheduled — watching CI run' });
  });
});

// Task 8: a PTY/CLI thread has no live structured session, so report_status's declaration
// (SessionService.reportStatus's fallback) is persisted onto terminal.config.pendingDeclaration
// instead of an in-memory session. The `Stop` hook is that thread's only turn boundary — it
// runs in a separate request from wherever the declaration was written, so THIS is where it
// must be consulted and cleared, mirroring how the structured path reads+clears
// `session.declared` at its `result` boundary (see structured/manager.ts).
describe('StatusService Stop-hook pendingDeclaration fallback (PTY report_status)', () => {
  const stop = { hook_event_name: 'Stop', session_id: 'sid-1' };

  it("a Stop with pendingDeclaration.state==='needs_you' settles to needs_input, not waiting", () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'needs_you', summary: 'blocked', ask: 'pick one' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    expect(terminalsDb.getById(db, 'term')?.status).toBe('needs_input');
  });

  it("a Stop with pendingDeclaration.state==='done' settles to waiting", () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'done', summary: 'shipped it' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    expect(terminalsDb.getById(db, 'term')?.status).toBe('waiting');
  });

  it("a Stop with pendingDeclaration.state==='blocked' falls through to waiting — parity with the structured path", () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'blocked', summary: 'waiting on another agent', blocker: 'agent X' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    expect(terminalsDb.getById(db, 'term')?.status).toBe('waiting');
  });

  it('a Stop with no pendingDeclaration behaves exactly as before (waiting) — no regression', () => {
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    expect(terminalsDb.getById(db, 'term')?.status).toBe('waiting');
  });

  it('the declaration is CLEARED after the Stop: a second Stop with no new declaration settles to waiting (does not leak into the next turn)', () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'needs_you', summary: 'blocked', ask: 'pick one' } });
    const s = new StatusService(db, broadcaster);

    s.ingest('claude', 'term', stop);
    expect(terminalsDb.getById(db, 'term')?.status).toBe('needs_input');

    s.ingest('claude', 'term', stop); // turn N+1: nothing new declared
    expect(terminalsDb.getById(db, 'term')?.status).toBe('waiting');
  });

  it('persists config.lastOutcome the same shape the structured path writes (declared ⇒ inferred:false)', () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'done', summary: 'shipped the thing' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.pendingDeclaration).toBeUndefined();
    expect(cfg.lastOutcome).toMatchObject({ summary: 'shipped the thing', needsHelp: false, inferred: false });
    expect(typeof cfg.lastOutcome.at).toBe('string');
  });

  it('lastOutcome.needsHelp is true for a needs_you declaration', () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'needs_you', summary: 'need input', ask: 'which?' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.lastOutcome).toMatchObject({ needsHelp: true, inferred: false });
  });

  // Parity with SessionService.noteTurnOutcome (structured path): a declared blocked/done PTY
  // turn must persist the same `declaredState`/`blocker` keys, with the same semantics, so a
  // board reading `declaredState` off `lastOutcome` doesn't have to care which transport wrote
  // the row.
  it("a declared 'blocked' outcome persists declaredState:'blocked' and the blocker text", () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'blocked', summary: 'waiting on another agent', blocker: 'agent X' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.lastOutcome).toMatchObject({ declaredState: 'blocked', blocker: 'agent X', inferred: false });
  });

  it("a declared 'done' outcome persists declaredState:'done' and no blocker key", () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'done', summary: 'shipped it' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.lastOutcome).toMatchObject({ declaredState: 'done', inferred: false });
    expect(cfg.lastOutcome.blocker).toBeUndefined();
  });

  it("a declared 'needs_you' outcome persists NO declaredState (still settles needs_input, unchanged)", () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'needs_you', summary: 'need input', ask: 'which?' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    expect(terminalsDb.getById(db, 'term')?.status).toBe('needs_input');
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.lastOutcome.declaredState).toBeUndefined();
  });

  it('a Stop with no pendingDeclaration at all persists no declaredState (undeclared/inferred outcome unaffected)', () => {
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    expect(terminalsDb.getById(db, 'term')?.status).toBe('waiting');
    // No pendingDeclaration means consumePendingDeclaration returns null and lastOutcome is
    // never written from this path at all — nothing here regresses the pre-existing behaviour.
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.lastOutcome).toBeUndefined();
  });

  it("an empty or whitespace-only blocker string omits the key rather than persisting ''", () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'blocked', summary: 'waiting', blocker: '   ' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', stop);
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.lastOutcome.declaredState).toBe('blocked');
    expect(cfg.lastOutcome.blocker).toBeUndefined();
    expect('blocker' in cfg.lastOutcome).toBe(false);
  });

  it('does not consult pendingDeclaration on a non-Stop event', () => {
    terminalsDb.writeConfigRaw(db, 'term', { pendingDeclaration: { state: 'needs_you', summary: 'x' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', { hook_event_name: 'PreToolUse', session_id: 'sid-1', tool_name: 'Bash' });
    expect(terminalsDb.getById(db, 'term')?.status).toBe('working');
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.pendingDeclaration).toEqual({ state: 'needs_you', summary: 'x' }); // untouched, still pending for the eventual Stop
  });
});

describe('StatusService activity stamping', () => {
  const OLD = '2020-01-01T00:00:00.000Z';
  const seedOldActivity = () => {
    db.prepare('UPDATE sessions SET last_activity_at = ?').run(OLD);
    db.prepare('UPDATE terminals SET last_activity_at = ?').run(OLD);
  };
  const sessionActivity = () => (db.prepare("SELECT last_activity_at FROM sessions WHERE id = 'proj'").get() as any).last_activity_at;
  const terminalActivity = () => (db.prepare("SELECT last_activity_at FROM terminals WHERE id = 'term'").get() as any).last_activity_at;

  it('SessionStart (open/revive) does NOT stamp activity', () => {
    seedOldActivity();
    new StatusService(db, broadcaster).ingest('claude', 'term', { hook_event_name: 'SessionStart', session_id: 'sid-1' });
    expect(sessionActivity()).toBe(OLD);
    expect(terminalActivity()).toBe(OLD);
  });

  it('UserPromptSubmit (turn start) stamps activity on session and terminal', () => {
    seedOldActivity();
    new StatusService(db, broadcaster).ingest('claude', 'term', { hook_event_name: 'UserPromptSubmit', session_id: 'sid-1' });
    expect(sessionActivity()).not.toBe(OLD);
    expect(terminalActivity()).not.toBe(OLD);
  });

  it('Stop (turn completed) stamps activity', () => {
    seedOldActivity();
    new StatusService(db, broadcaster).ingest('claude', 'term', { hook_event_name: 'Stop', session_id: 'sid-1' });
    expect(sessionActivity()).not.toBe(OLD);
    expect(terminalActivity()).not.toBe(OLD);
  });

  it('markNeedsInput stamps activity', () => {
    seedOldActivity();
    new StatusService(db, broadcaster).markNeedsInput('term', 'Needs approval: Bash');
    expect(sessionActivity()).not.toBe(OLD);
  });
});

describe('StatusService onActivity callback (feeds ThreadAutoNamer)', () => {
  it('UserPromptSubmit (turn start) fires the onActivity callback', () => {
    const onActivity = vi.fn();
    new StatusService(db, broadcaster, onActivity).ingest('claude', 'term', { hook_event_name: 'UserPromptSubmit', session_id: 'sid-1' });
    expect(onActivity).toHaveBeenCalledWith('term');
  });

  it('SessionStart (open/revive) does NOT fire the onActivity callback', () => {
    const onActivity = vi.fn();
    new StatusService(db, broadcaster, onActivity).ingest('claude', 'term', { hook_event_name: 'SessionStart', session_id: 'sid-1' });
    expect(onActivity).not.toHaveBeenCalled();
  });
});

describe('StatusService onWatchStatus callback (feeds WatchDispatcher)', () => {
  it('a status edge fires the onWatchStatus callback with the terminal id and normalized status', () => {
    const onWatchStatus = vi.fn();
    const s = new StatusService(db, broadcaster, undefined, onWatchStatus);
    // W1-D: the callback fires on a status CHANGE, so the turn starts first (a new row is already 'waiting').
    s.ingest('claude', 'term', { hook_event_name: 'UserPromptSubmit', session_id: 'sid-1' });
    s.ingest('claude', 'term', { hook_event_name: 'Stop', session_id: 'sid-1' });
    expect(onWatchStatus).toHaveBeenCalledWith('term', 'idle');
  });

  it('SessionStart (open/revive) does NOT fire the onWatchStatus callback', () => {
    const onWatchStatus = vi.fn();
    new StatusService(db, broadcaster, undefined, onWatchStatus).ingest('claude', 'term', { hook_event_name: 'SessionStart', session_id: 'sid-1' });
    expect(onWatchStatus).not.toHaveBeenCalled();
  });

  it('a throwing onWatchStatus callback does not break status recording', () => {
    const onWatchStatus = vi.fn(() => { throw new Error('boom'); });
    const s = new StatusService(db, broadcaster, undefined, onWatchStatus);
    expect(() => s.ingest('claude', 'term', { hook_event_name: 'Stop', session_id: 'sid-1' })).not.toThrow();
    expect(terminalsDb.getById(db, 'term')?.status).toBe('waiting');
  });
});

describe('StatusService manual-override clearing (board state)', () => {
  it('clears a manual override when the thread shows real activity', () => {
    terminalsDb.writeConfigRaw(db, 'term', { boardState: { override: 'complete' } });
    const s = new StatusService(db, broadcaster);
    s.markWorking('term');
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.boardState?.override ?? null).toBeNull();
  });

  it('clears a manual override on the needs_input edge too', () => {
    terminalsDb.writeConfigRaw(db, 'term', { boardState: { override: 'resting' } });
    const s = new StatusService(db, broadcaster);
    s.markNeedsInput('term');
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.boardState?.override ?? null).toBeNull();
  });

  // Finding 1 (Critical): the old condition only cleared the override on working/needs_input
  // (resume/escalate) and missed the settle edge (markIdle) — a thread that finished a turn
  // normally kept a stale override forever, frozen on the board despite a fresh lastOutcome.
  // `apply()` clears on every call now; this proves the settle edge specifically.
  it('clears a manual override on the settle edge too (markIdle) — a thread that finishes normally must not stay frozen', () => {
    terminalsDb.writeConfigRaw(db, 'term', { boardState: { override: 'complete' } });
    const s = new StatusService(db, broadcaster);
    s.markIdle('term');
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.boardState?.override ?? null).toBeNull();
  });

  it('preserves acknowledgedAt while clearing the override', () => {
    terminalsDb.writeConfigRaw(db, 'term', { boardState: { acknowledgedAt: '2020-01-01T00:00:00.000Z', override: 'needs_help' } });
    const s = new StatusService(db, broadcaster);
    s.markWorking('term');
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.boardState).toMatchObject({ acknowledgedAt: '2020-01-01T00:00:00.000Z', override: null });
  });

  it('is a no-op when there is no override set', () => {
    const s = new StatusService(db, broadcaster);
    s.markWorking('term');
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.boardState).toBeUndefined();
  });
});

describe('StatusService thread-settled hook', () => {
  function setup() {
    const db2 = new Database(':memory:');
    initSchema(db2);
    sessionsDb.create(db2, { id: 's1', provider: 'claude-code', name: 'P', workingDir: '/tmp' });
    terminalsDb.create(db2, { id: 't1', sessionId: 's1', type: 'claude-code', label: 'CC' });
    const broadcaster2 = { broadcast: () => {} } as any;
    const fired: any[] = [];
    const svc = new StatusService(db2, broadcaster2);
    svc.addThreadSettledListener((info) => fired.push(info));
    return { db: db2, svc, fired };
  }

  it('fires when a thread goes working → idle', () => {
    const { svc, fired } = setup();
    svc.markWorking('t1');                  // → working
    svc.ingest('claude-code', 't1', { hook_event_name: 'Stop' }); // → idle (waiting)
    expect(fired.length).toBe(1);
    expect(fired[0]).toMatchObject({ terminalId: 't1', sessionId: 's1', threadStatus: 'idle' });
  });

  it('fires on working → needs_input', () => {
    const { svc, fired } = setup();
    svc.markWorking('t1');
    svc.ingest('claude-code', 't1', { hook_event_name: 'Notification', message: 'permission needed' });
    expect(fired.some((f) => f.threadStatus === 'needs_input')).toBe(true);
  });

  it('does NOT fire when already idle (no working→ transition)', () => {
    const { svc, fired } = setup();
    svc.ingest('claude-code', 't1', { hook_event_name: 'Stop' }); // starts non-working → idle
    expect(fired.length).toBe(0);
  });

  it('does NOT fire on working → scheduled — a dormant agent has not finished, so no completion/push notice', () => {
    const { svc, fired } = setup();
    svc.markWorking('t1');
    svc.markScheduled('t1', 'Scheduled — watching CI run');
    expect(fired.length).toBe(0);
  });
});

describe('StatusService.resetStatus', () => {
  it.each(['working', 'needs_input', 'error'] as const)('clears a stuck %s thread to idle without counting as activity', (stuck) => {
    const svc = new StatusService(db, broadcaster);
    const settled: unknown[] = [];
    svc.addThreadSettledListener((info) => settled.push(info));
    if (stuck === 'working') svc.markWorking('term');
    else if (stuck === 'needs_input') svc.markNeedsInput('term');
    else svc.setTerminalState('term', 'error');
    const before = terminalsDb.getById(db, 'term')!.last_activity_at;
    broadcaster.broadcast.mockClear();

    expect(svc.resetStatus('term')).toBe(true);

    expect(terminalsDb.getById(db, 'term')!.status).toBe('waiting');
    expect(terminalsDb.getById(db, 'term')!.last_activity_at).toBe(before);
    expect(settled).toEqual([]);
    expect(statusEvents()).toEqual([expect.objectContaining({ terminalId: 'term', status: 'waiting', threadStatus: 'idle' })]);
    expect(sessionsDb.getById(db, 'proj')!.status).not.toBe(stuck === 'needs_input' ? 'needs_input' : 'working');
  });

  it('returns false for an unknown thread', () => {
    expect(new StatusService(db, broadcaster).resetStatus('nope')).toBe(false);
  });
});

describe('StatusService process exit and activity', () => {
  it('an idle process ending (a daemon restart) does not bump last activity; one ending mid-turn does', () => {
    const svc = new StatusService(db, broadcaster);
    db.prepare("UPDATE terminals SET last_activity_at='2026-01-01T00:00:00.000Z', status='waiting' WHERE id='term'").run();
    svc.markExited('term', 0);
    expect(terminalsDb.getById(db, 'term')!.last_activity_at).toBe('2026-01-01T00:00:00.000Z');

    svc.markWorking('term');
    db.prepare("UPDATE terminals SET last_activity_at='2026-01-01T00:00:00.000Z' WHERE id='term'").run();
    svc.markExited('term', 1);
    expect(terminalsDb.getById(db, 'term')!.last_activity_at).not.toBe('2026-01-01T00:00:00.000Z');
  });
});

// W1-D item 4: a watch fires on a status CHANGE. Claude sends a second idle notification about
// 60 s after Stop; before the fix that second idle burned a one-shot watch and woke a watcher twice.
describe('StatusService watch hook fires on a change only', () => {
  const setup = () => {
    const onWatchStatus = vi.fn();
    const service = new StatusService(db, broadcaster, undefined, onWatchStatus);
    return { service, onWatchStatus, calls: () => onWatchStatus.mock.calls.map((c) => c[1]) };
  };

  it('a repeated idle status does not call onWatchStatus again', () => {
    const { service, calls } = setup();
    service.markWorking('term');
    service.markIdle('term');
    service.markIdle('term'); // the late second idle notification
    service.ingest('claude', 'term', { hook_event_name: 'Notification', notification_type: 'idle_prompt' });
    expect(calls().filter((s) => s === 'idle')).toEqual(['idle']);
  });

  it('working then idle calls it once', () => {
    const { service, onWatchStatus, calls } = setup();
    service.markWorking('term');
    service.markIdle('term');
    expect(calls()).toEqual(['working', 'idle']);
    expect(onWatchStatus).toHaveBeenLastCalledWith('term', 'idle');
  });

  it('each new turn fires again: idle, working, idle is two idle calls', () => {
    const { service, calls } = setup();
    service.markWorking('term');
    service.markIdle('term');
    service.markWorking('term');
    service.markIdle('term');
    expect(calls()).toEqual(['working', 'idle', 'working', 'idle']);
  });

  it('a repeated needs_input or error does not call it again, a change between them does', () => {
    const { service, calls } = setup();
    service.markWorking('term');
    service.markNeedsInput('term');
    service.markNeedsInput('term');
    service.markFailed('term');
    service.markFailed('term');
    expect(calls()).toEqual(['working', 'needs_input', 'error']);
  });

  it('a repeated idle still records the status and its broadcast (only the watch hook is skipped)', () => {
    const { service } = setup();
    service.markWorking('term');
    service.markIdle('term');
    const before = statusEvents().length;
    service.markIdle('term');
    expect(statusEvents().length).toBe(before + 1);
    expect(terminalsDb.getById(db, 'term')?.status).toBe('waiting');
  });
});

// W2-A: the status service's config writes go through ThreadConfigStore.
describe('StatusService config writes (W2-A)', () => {
  it('clearing the board override keeps a key written between the read and the write', () => {
    terminalsDb.writeConfigRaw(db, 'term', { model: 'opus', boardState: { override: 'complete' } });
    // A listener that writes at the last moment before the status service's own write: after any
    // read the service made, before its write. A write built from a copy would drop these keys.
    const side = new ThreadConfigStore(db);
    let fired = 0;
    const listener = (id: string) => {
      if (fired++) return;
      side.patch(id, (c) => ({ alertsEnabled: true, boardState: { ...(c.boardState ?? {}), acknowledgedAt: '2026-11-09T00:00:00.000Z' } }));
    };
    class ListeningStore extends ThreadConfigStore {
      override patch(id: string, p: Parameters<ThreadConfigStore['patch']>[1]) { listener(id); return super.patch(id, p); }
    }
    const s = new StatusService(db, broadcaster, undefined, undefined, undefined, undefined, { configStore: new ListeningStore(db) });
    s.markWorking('term');
    expect(fired).toBeGreaterThan(0);
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg).toEqual({ model: 'opus', alertsEnabled: true, boardState: { override: null, acknowledgedAt: '2026-11-09T00:00:00.000Z' } });
  });

  it('clearing the board override keeps a key that a status listener wrote in the same event', () => {
    terminalsDb.writeConfigRaw(db, 'term', { model: 'opus', boardState: { acknowledgedAt: 'a', override: 'complete' } });
    const store = new ThreadConfigStore(db);
    // The watch listener runs after the status write; it patches, then a second status event follows.
    const s = new StatusService(db, broadcaster, undefined, () => { store.patch('term', { alertsEnabled: true }); });
    s.markWorking('term');
    store.patch('term', (c) => ({ boardState: { ...(c.boardState ?? {}), override: 'resting' } }));
    s.markIdle('term');
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg).toEqual({ model: 'opus', alertsEnabled: true, boardState: { acknowledgedAt: 'a', override: null } });
  });

  it('markScheduled stamps the wake and keeps the override clear made by the same status write', () => {
    terminalsDb.writeConfigRaw(db, 'term', { model: 'opus', boardState: { override: 'complete' } });
    new StatusService(db, broadcaster).markScheduled('term', 'Wakes at 09:00');
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg).toEqual({ model: 'opus', boardState: { override: null }, scheduledWake: 'Wakes at 09:00' });
  });

  it('a consumed declaration removes only pendingDeclaration and writes only lastOutcome', () => {
    terminalsDb.writeConfigRaw(db, 'term', { model: 'opus', scheduledWake: 'kept', pendingDeclaration: { state: 'done', summary: 'shipped it' } });
    new StatusService(db, broadcaster).ingest('claude', 'term', { hook_event_name: 'Stop', session_id: 'sid-1' });
    const cfg = JSON.parse(terminalsDb.getById(db, 'term')?.config || '{}');
    expect(cfg.pendingDeclaration).toBeUndefined();
    expect(cfg.lastOutcome).toMatchObject({ summary: 'shipped it', needsHelp: false, declaredState: 'done' });
    expect(cfg).toMatchObject({ model: 'opus', scheduledWake: 'kept' });
  });
});

// The Threads view sorts and filters by the row's activity stamp: the status event must carry the stamp
// that the transition wrote, or a thread that worked keeps its old place until a refresh.
describe('terminal:status carries the activity stamp', () => {
  const OLD = '2020-01-01T00:00:00.000Z';
  const stamp = () => (db.prepare("SELECT last_activity_at FROM terminals WHERE id = 'term'").get() as { last_activity_at: string }).last_activity_at;

  it('apply() broadcasts terminal:status with the row\'s last_activity_at', () => {
    db.prepare('UPDATE terminals SET last_activity_at = ?').run(OLD);
    const service = new StatusService(db, broadcaster);
    service.markWorking('term');
    expect(stamp()).not.toBe(OLD);
    expect(statusEvents().at(-1)).toMatchObject({ terminalId: 'term', status: 'working', lastActivityAt: stamp() });
    service.markIdle('term');
    expect(statusEvents().at(-1)).toMatchObject({ terminalId: 'term', status: 'waiting', lastActivityAt: stamp() });
  });

  it('a reset (not activity) does not move the stamp, and sends no new one', () => {
    db.prepare('UPDATE terminals SET last_activity_at = ?').run(OLD);
    const service = new StatusService(db, broadcaster);
    service.resetStatus('term');
    expect(stamp()).toBe(OLD);
    expect(statusEvents().at(-1)?.lastActivityAt).toBeUndefined();
  });
});
