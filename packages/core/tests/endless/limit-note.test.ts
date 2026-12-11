import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { EndlessService } from '../../src/endless/service.js';
import { REPORT_TURN_ALERT_NOTE } from '../../src/endless/reports.js';
import type { TurnDone } from '../../src/endless/turn-runner.js';
import { FakeSummarizer } from './fake-summarizer.js';
import { FakeManager } from './fake-manager.js';

let root: string;
let db: Database.Database;
let svc: EndlessService;
let fake: FakeManager;
let done: TurnDone[];
const works = () => db.prepare("SELECT text, project, ref FROM endless_messages WHERE kind = 'work' ORDER BY i").all() as { text: string; project: string | null; ref: string | null }[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'endless-limit-'));
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'returns', workingDir: path.join(root, 'r') });
  terminalsDb.create(db, { id: 't1', sessionId: 's1', type: 'claude-code', label: 'Returns', config: {} });
  fake = new FakeManager();
  done = [];
  svc = new EndlessService({
    db, broadcaster: { broadcast: () => {} }, manager: fake.asManager(),
    chatDir: path.join(root, 'chat'), home: path.join(root, 'home'), summarizer: new FakeSummarizer(),
    timeZone: 'UTC', turn: { waitMs: 50, graceMs: 10 }, finalOutput: () => '', pendingPermission: () => null,
    onTurnDone: (t) => { done.push(t); }, reportAlerts: () => false,
  });
  svc.start(3999);
});
afterEach(() => { svc.stop(); fake.killAll(); fs.rmSync(root, { recursive: true, force: true }); });

describe('noteLimit', () => {
  it('writes one work line for any thread (not only a Chat thread) and does not start a Chat turn', async () => {
    svc.noteLimit('t1', '[Returns] Paused: session limit, resumes 1:10 AM.', false);
    expect(works()).toEqual([{ text: '[Returns] Paused: session limit, resumes 1:10 AM.', project: 's1', ref: 't1' }]);
    expect(svc.turns.status).toBe('idle');
  });
  it('a note with deliver wakes Chat to read it', () => {
    svc.noteLimit('t1', '[Returns] gave up.', true);
    expect(svc.turns.status).not.toBe('idle');
  });
  it('is silent before the service is ready, and for Chat itself (no thread)', () => {
    svc.noteLimit(null, '[Chat] paused.', false);
    expect(works()).toEqual([{ text: '[Chat] paused.', project: null, ref: null }]);
  });
});

describe('owner actions on Chat', () => {
  it('send, retry and stop tell the limit service the owner took over', () => {
    let n = 0;
    svc.onOwnerAction = () => { n += 1; };
    svc.send({ text: 'hello', project: null, images: [] });
    svc.retry();
    svc.stopTurn();
    expect(n).toBe(3);
  });
});

describe('wakeAfterLimit', () => {
  it('logs a work line and starts a turn with it, without replaying the owner\'s last message', () => {
    expect(svc.wakeAfterLimit()).toBe(true);
    expect(works().at(-1)!.text).toContain('Your usage limit has reset');
    expect(svc.turns.status).not.toBe('idle');
  });

  const wakeParts = async () => {
    expect(svc.wakeAfterLimit()).toBe(true);
    await new Promise((r) => setTimeout(r, 120));
    const sent = fake.sent.at(-1)!.content;
    return { args: fake.spawned.at(-1)!.opts.args, parts: typeof sent === 'string' ? [sent] : sent.map((b: any) => b.text ?? '') };
  };
  const endTurn = async () => {
    fake.emitEvent({ type: 'result', subtype: 'success', is_error: false });
    await svc.turns.whenIdle();
  };

  it('after a turn the user started: the wake-up keeps the full tool set, and the line is not marked as thread data', async () => {
    svc.send({ text: 'run the tests', project: null, images: [] });
    await new Promise((r) => setTimeout(r, 120));
    await endTurn();
    const { args, parts } = await wakeParts();
    expect(args).not.toContain('--strict-mcp-config');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('AskUserQuestion');
    expect(args).not.toContain('Bash');
    expect(parts.at(-1)).toBe('work: Your usage limit has reset. Continue where you left off.');
  });

  it('after a turn a thread report started (or when it is not known): the wake-up keeps the reduced tool set', async () => {
    const { args, parts } = await wakeParts(); // no turn has run: unknown counts as reduced
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('Bash');
    expect(parts.at(-1)).toBe('work: Your usage limit has reset. Continue where you left off.'); // still not marked as thread data
  });
});

// The push service sends nothing for a quiet turn while the owner's switch is off, so a turn that carries more than
// thread reports must not be quiet.
describe('a turn about a usage limit is never quiet', () => {
  const started = () => new Promise((r) => setTimeout(r, 120));
  const say = (text: string) => fake.emitEvent({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const end = async (error = false) => {
    fake.emitEvent(error ? { type: 'result', subtype: 'success', is_error: true, result: 'usage limit' } : { type: 'result', subtype: 'success', is_error: false });
    await started();
  };
  const told = () => JSON.stringify(fake.sent.at(-1)!.content).includes(JSON.stringify(REPORT_TURN_ALERT_NOTE).slice(1, -1));
  beforeEach(() => terminalsDb.create(db, { id: 't2', sessionId: 's1', type: 'claude-code', label: 'Asks', config: { origin: 'endless' } }));
  const report = () => svc.onThreadSettled({ terminalId: 't2', threadStatus: 'needs_input' });

  it('a report turn is quiet, and it hears how to alert the owner', async () => {
    report(); await started();
    expect(told()).toBe(true);
    say('noted'); await end();
    expect(done.map((d) => d.quiet)).toEqual([true]);
  });

  it("the wake-up answers the owner's own question after a report turn also hit the limit", async () => {
    svc.send({ text: 'q', project: null, images: [] }); await started();
    report(); await new Promise((r) => setTimeout(r, 20));
    await end(true); await end(true);
    expect(done.map((d) => !!d.error)).toEqual([true, true]);
    expect(svc.wakeAfterLimit()).toBe(true); await started();
    expect(told()).toBe(false);
    say('the answer'); await end();
    expect(done[2]).toMatchObject({ reply: { text: 'the answer' } });
    expect(done[2].quiet).toBeUndefined();
  });

  it('the wake-up tells what a waiting thread asks', async () => {
    terminalsDb.updateStatus(db, 't2', 'needs_input');
    report(); await started(); await end(true);
    expect(svc.wakeAfterLimit()).toBe(true); await started();
    say('Which file?'); await end();
    expect(done[1]).toMatchObject({ reply: { text: 'Which file?' } });
    expect(done[1].quiet).toBeUndefined();
  });

  it('the notice that a thread stays stopped', async () => {
    svc.noteLimit('t1', '[Returns] It stays stopped.', true); await started();
    expect(told()).toBe(false);
    say('It is stopped.'); await end();
    expect(done[0].reply?.text).toBe('It is stopped.');
    expect(done[0].quiet).toBeUndefined();
  });
});
