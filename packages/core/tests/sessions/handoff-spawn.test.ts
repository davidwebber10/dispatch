// "Hand off to" (owner, 2026-11-28): after the history replay the new harness WAITS for the user's
// first message. The replay is in its system prompt (Codex developerInstructions, Claude
// --append-system-prompt[-file]), never sent as a message, so no turn starts. The link to the source
// stays, and the replay text never reaches a client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { createDatabase } from '../../src/db/connection.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { MessageJournal } from '../../src/journal/journal.js';
import { SessionService } from '../../src/sessions/service.js';
import type { IStructuredManager, StructuredSpawnOpts } from '../../src/structured/manager.js';

class FakePty extends EventEmitter {
  isAlive() { return false; }
  kill() {}
  spawn() { return 1234; }
  setDefaultEnv() {}
}

class FakeStructured extends EventEmitter implements IStructuredManager {
  live = new Set<string>();
  spawnOpts: Record<string, StructuredSpawnOpts> = {};
  sent: unknown[] = [];
  setDefaultEnv() {}
  spawn(id: string, opts: StructuredSpawnOpts) { this.live.add(id); this.spawnOpts[id] = opts; return 4321; }
  sendMessage(...a: unknown[]) { this.sent.push(a); }
  answerPermission() { return false; }
  setEscalate() { return false; }
  interrupt() { return true; }
  compact() {}
  noteDeclaredStatus() {}
  getPending() { return null; }
  getSessionId() { return undefined; }
  getEvents() { return []; }
  getEventsTail() { return []; }
  getTurnTexts(): string[] | null { return null; }
  isAlive(id: string) { return this.live.has(id); }
  kill(id: string) { this.live.delete(id); this.emit('exit', id, 0); }
  killAll() { this.live.clear(); }
}

let dir: string;
let db: Database.Database;
let svc: SessionService;
let claude: FakeStructured;
let codex: FakeStructured;

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-spawn-')));
  const home = path.join(dir, 'home');
  const project = path.join(dir, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  db = createDatabase(path.join(dir, 'test.db'));
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'proj', workingDir: project });
  svc = new SessionService(db, new FakePty() as any, path.join(dir, 'mcp.json'));
  claude = new FakeStructured();
  codex = new FakeStructured();
  svc.setStructuredManager(claude);
  svc.setCodexStructuredManager(codex);
  for (const [id, type] of [['srcA', 'claude-code'], ['srcB', 'codex']] as const) {
    terminalsDb.create(db, { id, sessionId: 's1', type, label: `Source ${type}`, workingDir: project, config: { transport: 'structured' } });
    const j = new MessageJournal(db);
    j.append(id, { kind: 'user', payload: { type: 'user', message: { role: 'user', content: `REPLAY-USER-${type}` } } });
    j.append(id, { kind: 'assistant', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `REPLAY-ANSWER-${type}` }] } } });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** All the text a Claude spawn appends to its system prompt (inline, or in a prompt file). */
function claudeAppended(opts: StructuredSpawnOpts): string {
  const out: string[] = [];
  opts.args.forEach((a, i) => {
    if (a === '--append-system-prompt') out.push(opts.args[i + 1]);
    if (a === '--append-system-prompt-file') out.push(fs.readFileSync(opts.args[i + 1], 'utf-8'));
  });
  return out.join('\n');
}

describe('a handoff thread waits for the first message', () => {
  it('Codex target: the replay is in developerInstructions, and nothing is sent', async () => {
    const send = vi.spyOn(svc, 'sendThreadMessage');
    const { terminal } = await svc.handoffTerminal('srcA', 'codex');
    const opts = codex.spawnOpts[terminal.id];
    expect(opts.systemPrompt).toContain('REPLAY-ANSWER-claude-code');
    expect(opts.systemPrompt).toContain('Do not start work and do not write a reply until the user sends you a message');
    expect(codex.sent).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('Claude Code target: the replay is in the appended system prompt, and nothing is sent', async () => {
    const send = vi.spyOn(svc, 'sendThreadMessage');
    const { terminal } = await svc.handoffTerminal('srcB', 'claude-code');
    expect(claudeAppended(claude.spawnOpts[terminal.id])).toContain('REPLAY-ANSWER-codex');
    expect(claude.sent).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  // Owner, 2026-11-28: "just show link back". No "(→ Codex)" or any other harness label: the thread
  // gets the title any new thread of its harness gets, and auto-naming may rename it as usual.
  it('keeps the normal title of a new thread: no handoff or harness label, no source name', async () => {
    const { terminal } = await svc.handoffTerminal('srcA', 'codex');
    const row = terminalsDb.getById(db, terminal.id)!;
    // What a plain new Codex thread is called here: the project has one Codex thread (srcB) already.
    expect(terminal.label).toBe('Codex #2');
    expect(row.label_source).toBe('default');
    expect(terminal.label).not.toMatch(/→|->|handoff|hand off|\(/i);
    expect(terminal.label).not.toContain('Source claude-code');
  });

  it('keeps the link to the source, and never gives a client the replay text', async () => {
    const { terminal } = await svc.handoffTerminal('srcA', 'codex');
    expect(terminal.config).toMatchObject({ handoffFrom: { terminalId: 'srcA', type: 'claude-code', label: 'Source claude-code' } });
    expect(JSON.stringify(terminal)).not.toContain('REPLAY-');
    expect(JSON.stringify(svc.listTerminals('s1'))).not.toContain('REPLAY-');
    // The daemon keeps it, so a restart of the thread gets it again.
    expect(terminalsDb.getById(db, terminal.id)!.config).toContain('REPLAY-ANSWER-claude-code');
  });
});
