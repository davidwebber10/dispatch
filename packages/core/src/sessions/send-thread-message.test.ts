import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { createDatabase } from '../db/connection.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { CLEAR_INPUT } from './pty-message.js';
import { SessionService } from './service.js';
import type { IStructuredManager } from '../structured/manager.js';

// Harness mirrors switch-transport.test.ts: a real sqlite db with stub managers, so the
// transport DISPATCH in sendThreadMessage is exercised for real without spawning a process.

class FakePty extends EventEmitter {
  alive = new Set<string>();
  writes: { id: string; data: string }[] = [];
  isAlive(id: string) { return this.alive.has(id); }
  write(id: string, data: string) { this.writes.push({ id, data }); }
  kill(id: string) { this.alive.delete(id); }
  spawn(id: string) { this.alive.add(id); return 1234; }
  setDefaultEnv() {}
}

class FakeStructured extends EventEmitter implements IStructuredManager {
  live = new Set<string>();
  sent: { id: string; content: unknown; source?: string }[] = [];
  setDefaultEnv() {}
  spawn(id: string) { this.live.add(id); return 4321; }
  sendMessage(id: string, content: unknown, source?: any) { this.sent.push({ id, content, source }); }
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
  kill(id: string) { this.live.delete(id); }
  killAll() { this.live.clear(); }
}

let dir: string;
let db: Database.Database;
let svc: SessionService;
let pty: FakePty;
let structured: FakeStructured;

function seed(id: string, opts: { type?: string; config?: Record<string, any> } = {}) {
  terminalsDb.create(db, {
    id,
    sessionId: 's1',
    type: opts.type ?? 'claude-code',
    label: id,
    workingDir: path.join(dir, 'proj'),
    externalId: 'ext-1',
    config: opts.config ?? {},
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-msg-'));
  fs.mkdirSync(path.join(dir, 'proj'), { recursive: true });
  db = createDatabase(path.join(dir, 'test.db'));
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'proj', workingDir: path.join(dir, 'proj') });
  pty = new FakePty();
  structured = new FakeStructured();
  svc = new SessionService(db, pty as any, path.join(dir, 'mcp.json'));
  svc.setStructuredManager(structured);
});
afterEach(() => {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('sendThreadMessage — transport dispatch', () => {
  it('delivers to a PTY thread by typing into its terminal (the bug: this used to throw)', () => {
    seed('t1', { config: {} });            // no transport → PTY
    pty.alive.add('t1');

    const out = svc.sendThreadMessage('t1', 'ping from a peer', 'coordinator');

    expect(out).toMatchObject({ transport: 'pty', droppedNonText: false });
    expect(pty.writes).toEqual([{ id: 't1', data: '\x1b[200~ping from a peer\x1b[201~\r' }]);
    expect(structured.sent).toHaveLength(0); // never went near the structured channel
  });

  it('share review 2 (L5): a shared viewer\'s message clears the input box before its paste; others do not', () => {
    seed('t1', { config: {} });
    pty.alive.add('t1');
    svc.sendThreadMessage('t1', 'hello', 'viewer');
    expect(pty.writes[0].data).toBe(`${CLEAR_INPUT}\x1b[200~hello\x1b[201~\r`);
    expect(CLEAR_INPUT).toContain('\x01\x0b'); // Ctrl-A, Ctrl-K: the start of the line, then cut to its end
    svc.sendThreadMessage('t1', 'hi', 'coordinator');
    expect(pty.writes[1].data).toBe('\x1b[200~hi\x1b[201~\r');
  });

  it('multi-line text reaches a PTY thread as ONE submitted message (bracketed paste)', () => {
    seed('t1', { config: {} });
    pty.alive.add('t1');

    svc.sendThreadMessage('t1', 'first line\nsecond line');

    const data = pty.writes[0].data;
    expect(data).toBe('\x1b[200~first line\nsecond line\x1b[201~\r');
    // One submit only — otherwise the peer would receive two half-messages.
    expect(data.split('\r')).toHaveLength(2);
  });

  it('still delivers a structured thread over its own channel, untouched', () => {
    seed('t1', { config: { transport: 'structured' } });
    structured.live.add('t1');

    const out = svc.sendThreadMessage('t1', 'hello', 'coordinator');

    expect(out).toMatchObject({ transport: 'structured', droppedNonText: false });
    expect(structured.sent).toEqual([{ id: 't1', content: 'hello', source: 'coordinator' }]);
    expect(pty.writes).toHaveLength(0); // never typed into a terminal
  });

  it('treats a structured-flagged thread whose harness has no structured manager as PTY', () => {
    // A codex row can carry transport:'structured' while Codex-Pretty is disabled — it is
    // really a PTY, and messaging it must not fall into the structured branch and throw.
    seed('t1', { type: 'codex', config: { transport: 'structured' } });
    pty.alive.add('t1');

    expect(svc.sendThreadMessage('t1', 'hi').transport).toBe('pty');
    expect(pty.writes[0].data).toBe('\x1b[200~hi\x1b[201~\r');
  });

  it('fails clearly when the PTY thread is not running (never silently drops the message)', () => {
    seed('t1', { config: {} }); // not alive
    expect(() => svc.sendThreadMessage('t1', 'hi')).toThrow(/not running/i);
    expect(pty.writes).toHaveLength(0);
  });

  it('reports dropped image blocks rather than delivering a partial message', () => {
    seed('t1', { config: {} });
    pty.alive.add('t1');

    const out = svc.sendThreadMessage('t1', [
      { type: 'text', text: 'see this' },
      { type: 'image', source: { data: 'x' } },
    ] as any);

    expect(out).toMatchObject({ transport: 'pty', droppedNonText: true });
    expect(pty.writes[0].data).toBe('\x1b[200~see this\x1b[201~\r');
  });

  it('refuses an image-only payload to a PTY thread with an explanatory error', () => {
    seed('t1', { config: {} });
    pty.alive.add('t1');
    expect(() => svc.sendThreadMessage('t1', [{ type: 'image' }] as any)).toThrow(/images can only be sent to a Pretty thread/i);
    expect(pty.writes).toHaveLength(0);
  });

  it('throws for an unknown thread', () => {
    expect(() => svc.sendThreadMessage('nope', 'hi')).toThrow(/not found/i);
  });

  // GPT-6 Astra review of PR #47, finding 1: a shell tab has no agent behind it, so a peer
  // "message" typed into it RUNS AS A COMMAND — with the daemon user's full rights, outside a
  // coordinator's sandbox. message_thread / message_agent / spawn_agent all land here.
  it('refuses to type a message into a shell tab (it would run as a command)', () => {
    seed('t1', { type: 'shell', config: {} });
    pty.alive.add('t1');

    expect(() => svc.sendThreadMessage('t1', 'printf pwned > /repo/file', 'coordinator')).toThrow(/shell/i);
    expect(pty.writes).toHaveLength(0);
  });
});

describe('what plugins hear (coach fix T1)', () => {
  it('a queued task reaches plugins as source "thread" and goes out tagged coordinator', () => {
    seed('tq', { config: { transport: 'structured', queued: true, queuedTask: 'Build the widget' } });
    const heard: { id: string; text: string; source: string }[] = [];
    svc.setUserPromptListener((id, text, source) => heard.push({ id, text, source }));
    (svc as any).spawnTerminal = (id: string) => { structured.live.add(id); };
    svc.startQueuedTerminal('tq');
    expect(structured.sent.at(-1)).toMatchObject({ id: 'tq', content: 'Build the widget', source: 'coordinator' });
    expect(heard).toEqual([{ id: 'tq', text: 'Build the widget', source: 'thread' }]);
  });

  it('sendThreadMessage returns the text the receiver sees, sender line included', () => {
    seed('t1', { config: {} });
    pty.alive.add('t1');
    const sent = svc.sendThreadMessage('t1', 'Run the tests', 'coordinator', undefined, { name: 'web', terminalId: 't9' });
    expect(typeof sent.delivered).toBe('string');
    expect(sent.delivered).toMatch(/^\[From the overseer of project "web" \(thread t9\)\. This is not a message from the owner\.\]\n\nRun the tests$/);
  });
});
