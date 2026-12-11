// A message that reaches Codex just after the running turn ended. Dispatch still thinks the turn runs, so it sends
// `turn/steer`, and Codex refuses it ("no active turn to steer"). The message must then start a turn, once.
// The fake gives the answers that codex-cli 0.174.0 gave in a live probe (see its header).
import { it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexStructuredSessionManager } from '../../src/structured/codex-manager.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-codex-steer-app-server.mjs');
let m: CodexStructuredSessionManager;
let dir: string;
let logPath: string;
let edges: string[];
beforeEach(() => {
  m = new CodexStructuredSessionManager();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-steer-'));
  logPath = path.join(dir, 'requests.jsonl');
  edges = [];
  for (const e of ['idle', 'failed', 'usage-limit'] as const) m.on(e, (id: string) => { if (id === 't1') edges.push(e); });
});
afterEach(() => { m.killAll(); fs.rmSync(dir, { recursive: true, force: true }); });

const rows = (): any[] => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const turnRequests = () => rows().filter((r) => r.method?.startsWith('turn/')).map((r) => r.method);
const reached = () => rows().filter((r) => r.reached !== undefined).map((r) => r.reached);
const starts = () => rows().filter((r) => r.method === 'turn/start');
const errors = () => m.getEvents('t1').filter((e: any) => e.type === 'result' && e.is_error).map((e: any) => e.result);
const session = (id = 't1'): any => (m as any).sessions.get(id);

/** Wait for a real condition, checked on each manager event and on a short poll (the log is another process's file). */
async function until(pred: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${what}; edges ${edges.join(',')}; log ${JSON.stringify(rows().slice(-6))}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const spawn = async (env: Record<string, string>, id = 't1') => {
  m.spawn(id, { command: process.execPath, args: [fake], workDir: process.cwd(), env: { CODEX_FAKE_LOG: logPath, ...env } });
  await until(() => m.getEvents(id).some((e: any) => e.type === 'system' && e.subtype === 'init'), 'init');
};
/** A thread whose first turn runs, as Dispatch sees it. */
const running = async (env: Record<string, string>) => {
  await spawn(env);
  m.sendMessage('t1', 'first, hold', 'user');
  await until(() => session().turnActive, 'the first turn');
};
/** Dispatch saw the end of the turn that took the last text. */
const settled = () => until(() => session().currentTurnId === rows().filter((r) => r.reached !== undefined).at(-1).turn && !session().turnActive, 'the end of the last turn');

it.each(['over', 'over-told'])('a message that meets an ended turn starts the next turn, once (%s)', async (mode) => {
  await running({ CODEX_FAKE_STEER: mode });
  m.sendMessage('t1', [{ type: 'text', text: 'second' }, { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } }] as any, 'user');
  await until(() => reached().includes('second'), 'the second message at the model');
  await settled();
  expect(reached()).toEqual(['first, hold', 'second']);
  expect(turnRequests()).toEqual(['turn/start', 'turn/steer', 'turn/start']);
  const steer = rows().find((r) => r.method === 'turn/steer');
  expect(starts()[1].params.input).toEqual(steer.params.input); // the same content, the image too
  expect(errors()).toEqual([]);
  expect(edges).not.toContain('failed');
  expect(edges.at(-1)).toBe('idle');
  // One bubble per message.
  expect(m.getEvents('t1').filter((e: any) => e.type === 'user')).toHaveLength(2);
});

it('a message that names an old turn while another one runs joins the running turn, once', async () => {
  await running({ CODEX_FAKE_STEER: 'replaced' });
  m.sendMessage('t1', 'second', 'user');
  await until(() => reached().includes('second'), 'the second message at the model');
  await settled();
  expect(rows().filter((r) => r.reached !== undefined)).toEqual([{ reached: 'first, hold', turn: 'turn-1' }, { reached: 'second', turn: 'turn-2' }]);
  expect(errors()).toEqual([]);
});

it('two messages sent together at the end of a turn both arrive, once each and in order', async () => {
  await running({ CODEX_FAKE_STEER: 'over' });
  m.sendMessage('t1', 'second, hold', 'user');
  m.sendMessage('t1', 'third'); // no source: another thread's message, or a notice of the daemon
  await until(() => reached().includes('third'), 'the third message at the model');
  await settled();
  expect(reached()).toEqual(['first, hold', 'second, hold', 'third']);
  expect(errors()).toEqual([]);
});

it('a message after a Stop, before Dispatch saw the turn end, starts a turn', async () => {
  await running({ CODEX_FAKE_LATE_STOP: '1' });
  expect(m.interrupt('t1')).toBe(true);
  m.sendMessage('t1', 'second', 'user');
  await until(() => reached().includes('second'), 'the second message at the model');
  await settled();
  expect(reached()).toEqual(['first, hold', 'second']);
  expect(errors()).toEqual([]);
});

it('a message that meets a turn that ended on a usage limit starts a turn, and the limit is still reported', async () => {
  await running({ CODEX_FAKE_STEER: 'over', CODEX_FAKE_END: 'usage-limit' });
  m.sendMessage('t1', 'second', 'user');
  await until(() => reached().includes('second'), 'the second message at the model');
  await settled();
  expect(reached()).toEqual(['first, hold', 'second']);
  expect(edges).toEqual(['usage-limit', 'idle']);
});

it('the turn that takes the message carries a waiting model switch and the picked effort, as any new turn does', async () => {
  await running({ CODEX_FAKE_STEER: 'over' });
  await m.setModel('t1', 'gpt-next');
  await m.setEffort('t1', 'high');
  m.sendMessage('t1', 'second', 'user');
  await until(() => reached().includes('second'), 'the second message at the model');
  await settled();
  expect(starts()[1].params).toMatchObject({ model: 'gpt-next', effort: 'high' });
  expect(session().nextTurnModel).toBeUndefined(); // sent once
});

it('a model that Codex refuses on that turn goes back, and the thread is told', async () => {
  await running({ CODEX_FAKE_STEER: 'over', CODEX_FAKE_REFUSE_MODEL: 'bad-model' });
  const before = m.getModel('t1');
  await m.setModel('t1', 'bad-model');
  const refused: any[] = [];
  m.on('settings-refused', (_id: string, info: any) => refused.push(info));
  m.sendMessage('t1', 'second', 'user');
  await until(() => edges.includes('failed'), 'the refusal');
  expect(refused).toEqual([{ model: 'bad-model', restoredModel: before }]);
  expect(m.getModel('t1')).toBe(before);
  expect(errors()).toEqual(['Codex refused this request: unknown model: bad-model']);
});

it('a message that meets a compaction shows the error, and keeps the waiting model switch and the effort', async () => {
  await running({ CODEX_FAKE_STEER: 'compacting' });
  await m.setModel('t1', 'gpt-next');
  await m.setEffort('t1', 'high');
  const refused: any[] = [];
  m.on('settings-refused', (_id: string, info: any) => refused.push(info));
  m.sendMessage('t1', 'second', 'user');
  await until(() => edges.includes('failed'), 'the error');
  expect(errors()).toEqual(['Codex refused this request: failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }']);
  expect(refused).toEqual([]);
  expect(session()).toMatchObject({ nextTurnModel: 'gpt-next', pickedEffort: 'high' });
});

it('a subagent result that is handed over at the same turn end arrives too, once, after the message', async () => {
  await running({ CODEX_FAKE_STEER: 'over-told' });
  session().agentResults.push({ id: 'a1', title: 'Review', state: 'done', text: 'RESULT-A1' });
  m.sendMessage('t1', 'second', 'user');
  await until(() => reached().some((t) => t.includes('RESULT-A1')), 'the subagent result at the model');
  await settled();
  expect(reached()).toHaveLength(3);
  expect(reached()[1]).toBe('second');
  expect(reached()[2]).toContain('RESULT-A1');
  expect(errors()).toEqual([]);
});

it('a refusal of another kind is not sent again: the thread shows it', async () => {
  await running({ CODEX_FAKE_STEER: 'other' });
  m.sendMessage('t1', 'second', 'user');
  await until(() => edges.includes('failed'), 'the error');
  expect(turnRequests()).toEqual(['turn/start', 'turn/steer']);
  expect(errors()).toEqual(['Error: cannot steer a compact turn']);
});

it('no answer is not a refusal: after an app-server that dies on the steer, the message is not sent again', async () => {
  await running({ CODEX_FAKE_STEER: 'exit' });
  m.sendMessage('t1', 'second', 'user');
  await until(() => errors().length > 0, 'the error');
  await until(() => rows().some((r) => r.method === 'thread/resume'), 'the recovery');
  await session().ready;
  expect(turnRequests()).toEqual(['turn/start', 'turn/steer']); // Codex may have taken it: never twice
  expect(errors()).toEqual(['Error: app-server exited']);
});

it('a thread that closes before the refusal is handled starts no turn, also not for a second message that waited', async () => {
  await running({ CODEX_FAKE_STEER: 'over-told' });
  await spawn({}, 't2'); // the shared app-server stays up
  m.on('idle', (id: string) => { if (id === 't1') m.kill('t1'); }); // as a finished role run does
  m.sendMessage('t1', 'second', 'user');
  m.sendMessage('t1', 'third', 'user');
  await until(() => !m.isAlive('t1'), 'the close');
  m.sendMessage('t2', 'other thread', 'user'); // a full round trip on the same connection, after the refusal
  await until(() => reached().includes('other thread'), 'the other thread');
  expect(reached()).toEqual(['first, hold', 'other thread']);
});
