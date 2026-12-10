/**
 * Talk to a thread (4.18.0): the ONE engine with a thread target. The eval set's engine part (plan
 * section 8.1): a fake VoiceControl and a fake target drive the session through every row of the
 * confirm table, the question cards, the stop words, the spoken result, the Narrator and the retarget.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';
import express from 'express';
import { initSchema } from '../../src/db/schema.js';
import { VoiceSession } from '../../src/voice/session.js';
import { VoiceService } from '../../src/voice/service.js';
import { createVoiceRouter } from '../../src/routes/voice.js';
import { voiceInstructions } from '../../src/voice/prompt.js';
import { ECHO_FALLBACK_MS, ECHO_WINDOW_MS } from '../../src/voice/gate.js';
import { VOICE_SUFFIX } from '../../src/voice/speak-results.js';
import { emptyUsage, type VoiceControl, type VoiceEvent, type VoiceProvider, type VoiceUsage } from '../../src/voice/types.js';
import type { CardAnswer, TargetCaps, TargetCard, TargetEvent, VoiceTarget } from '../../src/voice/target.js';

class FakeControl implements VoiceControl {
  listener: (e: VoiceEvent) => void = () => {};
  results: { id: string; output: any }[] = [];
  said: string[] = [];
  updates: { instructions: string; tools: { name: string }[] }[] = [];
  interrupts = 0;
  on(l: (e: VoiceEvent) => void): void { this.listener = l; }
  emit(e: VoiceEvent): void { this.listener(e); }
  settle(): Promise<void> { return Promise.resolve(); }
  toolResult(id: string, output: unknown): void { this.results.push({ id, output }); }
  say(text: string): void { this.said.push(text); }
  interrupt(): void { this.interrupts += 1; }
  update(i: { instructions: string; tools: any[] }): void { this.updates.push(i); }
  close(): Promise<VoiceUsage> { return Promise.resolve(emptyUsage()); }
  last(): any { return this.results[this.results.length - 1]?.output; }
}

const FULL: TargetCaps = { send: 'turn', interrupt: true, questions: 'full', approvals: true, toolEvents: true, ask: false, search: false };

class FakeThread implements VoiceTarget {
  readonly kind = 'thread' as const;
  sent: { text: string; kind: string }[] = [];
  answered: { id: string; a: CardAnswer }[] = [];
  interrupted = 0;
  records: unknown[] = [];
  card: TargetCard | null = null;
  status_ = 'working';
  listener: ((e: TargetEvent) => void) | null = null;
  constructor(readonly id = 't1', readonly label = 'Upload retry', readonly caps: TargetCaps = FULL) {}
  info() { return { label: this.label, project: 'shop', status: this.status_, activity: null, task: 'Fix uploads', harness: 'claude' }; }
  context() { return `Thread ${this.label}`; }
  status() { return { thread: this.label, state: 'works now' }; }
  activity() { return []; }
  pending() { return this.card; }
  subscribe(l: (e: TargetEvent) => void) { this.listener = l; return () => { this.listener = null; }; }
  send(text: string, meta: { kind: string }) { this.sent.push({ text, kind: meta.kind }); return 'started' as const; }
  answer(id: string, a: CardAnswer) { this.answered.push({ id, a }); return true; }
  interrupt() { this.interrupted += 1; return true; }
  record(e: unknown) { this.records.push(e); }
  fire(e: TargetEvent) { this.listener?.(e); }
}

let clock: number;
let control: FakeControl;
let thread: FakeThread;
let session: VoiceSession;
let n = 0;

const hear = (text: string) => { clock += 1000; control.emit({ type: 'user_speech', speaking: true }); clock += 500; control.emit({ type: 'user_speech', speaking: false }); control.emit({ type: 'user_transcript', text }); };
const voiceSays = (ms = 1200) => { control.emit({ type: 'assistant_speech', speaking: true }); clock += ms; control.emit({ type: 'assistant_speech', speaking: false }); };
const call = async (name: string, args: Record<string, unknown> = {}) => {
  clock += 300;
  control.emit({ type: 'tool_call', id: `c${++n}`, name, args });
  await new Promise((r) => setTimeout(r, 0));
  return control.last();
};
const wait = (ms: number) => { clock += ms; session.tick(); };

function open(t = new FakeThread()) {
  thread = t;
  control = new FakeControl();
  session = new VoiceSession({ id: 'v', control, target: t, now: () => clock, onState: () => {}, onEnd: () => {} });
  control.emit({ type: 'ready' });
}

beforeEach(() => { clock = 1_000_000; n = 0; open(); });
afterEach(async () => { await session.end('user'); });

describe("the owner's own words: echo, then go (DV-1)", () => {
  it('a plain instruction: echo, and after the window the TRANSCRIPT words go with the voice suffix', async () => {
    hear('Add a retry to the upload, three tries.');
    const r = await call('send_to_thread', { text: 'add a retry to the upload with three tries' });
    expect(r.status).toBe('echo');
    expect(thread.sent).toEqual([]);
    voiceSays();
    wait(ECHO_WINDOW_MS - 10);
    expect(thread.sent).toEqual([]);
    wait(20);
    expect(thread.sent).toEqual([{ text: `Add a retry to the upload, three tries.${VOICE_SUFFIX}`, kind: 'words' }]);
  });

  it('with no speech of the voice, the window starts after the fallback', async () => {
    hear('Run the unit tests again.');
    await call('send_to_thread', { text: 'run the unit tests again' });
    wait(ECHO_FALLBACK_MS);
    expect(thread.sent).toEqual([]);
    wait(ECHO_WINDOW_MS);
    expect(thread.sent).toHaveLength(1);
  });

  it('"no" in the window: nothing goes, and the voice says so', async () => {
    hear('Rename the helper to upload with retry.');
    await call('send_to_thread', { text: 'rename the helper to upload with retry' });
    voiceSays();
    hear('No, wait.');
    wait(10_000);
    expect(thread.sent).toEqual([]);
    expect(control.said.join('\n')).toMatch(/nothing was sent/);
  });

  it('new words in the window drop the held message; the next echo joins both', async () => {
    hear('Add a retry to the upload.');
    await call('send_to_thread', { text: 'add a retry to the upload' });
    hear('And log each failed try.');
    wait(10_000);
    expect(thread.sent).toEqual([]);
    await call('send_to_thread', { text: 'and log each failed try' });
    voiceSays();
    wait(ECHO_WINDOW_MS);
    expect(thread.sent[0].text).toBe(`Add a retry to the upload. And log each failed try.${VOICE_SUFFIX}`);
  });

  it('a risky word: read-back and a spoken yes', async () => {
    hear('Push the branch when the tests pass.');
    expect((await call('send_to_thread', { text: 'push the branch when the tests pass' })).status).toBe('confirm_first');
    voiceSays();
    wait(10_000);
    expect(thread.sent).toEqual([]);
    hear('Yes.');
    expect(thread.sent).toHaveLength(1);
    expect(thread.sent[0].text.startsWith('Push the branch when the tests pass.')).toBe(true);
  });

  it('text that the model wrote is a brief: a yes, and the transcript goes with it', async () => {
    hear('The upload is flaky.');
    const r = await call('send_to_thread', { text: 'Implement exponential backoff in the uploader module' });
    expect(r.status).toBe('confirm_first');
    voiceSays();
    hear('Yes, go ahead.');
    expect(thread.sent[0].kind).toBe('brief');
    expect(thread.sent[0].text).toMatch(/Implement exponential backoff/);
    expect(thread.sent[0].text).toMatch(/Owner: The upload is flaky\./);
  });

  describe("the voice's own echo through the microphone", () => {
    // As the Realtime provider does it: the echo's speech start cuts the voice off (its server VAD).
    const echoWhileSpeaking = (voiceText: string, heardText: string) => {
      control.emit({ type: 'assistant_speech', speaking: true });
      control.emit({ type: 'assistant_text', delta: voiceText });
      clock += 400;
      control.emit({ type: 'assistant_speech', speaking: false });
      control.emit({ type: 'user_speech', speaking: true });
      clock += 600;
      control.emit({ type: 'user_speech', speaking: false });
      clock += 500;
      control.emit({ type: 'user_transcript', text: heardText });
    };

    it("the voice's own \"yes\" is not the owner's yes: the risky message waits", async () => {
      hear('Push the branch when the tests pass.');
      expect((await call('send_to_thread', { text: 'push the branch when the tests pass' })).status).toBe('confirm_first');
      echoWhileSpeaking('Push the branch now? Say yes to go.', 'yes');
      wait(10_000);
      expect(thread.sent).toEqual([]);
      hear('Yes.');
      expect(thread.sent).toHaveLength(1);
    });

    it('an echo is not an utterance of the owner: no owner line in the record', () => {
      echoWhileSpeaking('Adding the retry to the upload step.', 'adding the retry to the upload step');
      const owner = (thread.records as { type?: string; text?: string }[]).filter((r) => r.type === 'owner');
      expect(owner).toEqual([]);
    });

    it("the owner's real \"no\" over the voice still drops a held message", async () => {
      hear('Rename the helper to upload with retry.');
      await call('send_to_thread', { text: 'rename the helper to upload with retry' });
      echoWhileSpeaking('Renaming the helper. Say no to stop it.', 'No.');
      wait(10_000);
      expect(thread.sent).toEqual([]);
    });
  });

  it('a CLI thread in a turn: the words are typed only after a yes', async () => {
    open(new FakeThread('t1', 'CLI', { ...FULL, send: 'typed', interrupt: false, questions: 'none', approvals: false }));
    hear('Add a test for the retry.');
    const r = await call('send_to_thread', { text: 'add a test for the retry' });
    expect(r.status).toBe('confirm_first');
    expect(r.say).toMatch(/middle of a turn/);
    voiceSays();
    hear('Yes.');
    expect(thread.sent).toHaveLength(1);
  });
});

describe('questions about the thread send nothing', () => {
  it('"what are you doing" reads the status', async () => {
    hear('What are you doing?');
    expect(await call('thread_status')).toMatchObject({ thread: 'Upload retry' });
    wait(10_000);
    expect(thread.sent).toEqual([]);
  });
});

describe('question cards by voice', () => {
  const card: TargetCard = { kind: 'question', id: 'q1', questions: [{ question: 'Which retry?', multiSelect: false, options: [{ label: 'Fixed delay' }, { label: 'Exponential backoff' }, { label: 'Delete the queue' }] }] };

  it('the card is read aloud with its options when it opens', () => {
    thread.fire({ type: 'card', card });
    clock += 2000; session.tick();
    expect(control.said.join('\n')).toMatch(/Which retry\?.*1: Fixed delay.*2: Exponential backoff/);
  });

  it('"the second one": echo, then the answer goes after the window', async () => {
    thread.card = card;
    hear('The second one.');
    const r = await call('answer_card', { answer: 'the second one' });
    expect(r).toMatchObject({ status: 'echo', pick: 'Exponential backoff.' });
    voiceSays();
    wait(ECHO_WINDOW_MS);
    expect(thread.answered).toEqual([{ id: 'q1', a: { kind: 'question', answers: { 'Which retry?': 'Exponential backoff' } } }]);
  });

  it('"something blue": no match, the voice asks again', async () => {
    thread.card = card;
    hear('Something blue.');
    expect((await call('answer_card', { answer: 'something blue' })).status).toBe('no_match');
    wait(10_000);
    expect(thread.answered).toEqual([]);
  });

  it('an option with a risky word needs a yes', async () => {
    thread.card = card;
    hear('The third one.');
    expect((await call('answer_card', { answer: 'the third one' })).status).toBe('confirm_first');
    voiceSays();
    wait(10_000);
    expect(thread.answered).toEqual([]);
    hear('Yes.');
    expect(thread.answered[0].a).toEqual({ kind: 'question', answers: { 'Which retry?': 'Delete the queue' } });
  });
});

describe('approvals', () => {
  beforeEach(() => { thread.card = { kind: 'approval', id: 'p1', tool: 'Bash', summary: 'pnpm install' }; });
  it('allow needs a yes', async () => {
    hear('Allow it.');
    expect((await call('approve_tool', { allow: true })).status).toBe('confirm_first');
    voiceSays();
    hear('Yes.');
    expect(thread.answered).toEqual([{ id: 'p1', a: { kind: 'approval', allow: true } }]);
  });
  it('deny goes at once, and a no to the allow question denies', async () => {
    hear('No, deny it.');
    expect((await call('approve_tool', { allow: false })).status).toBe('denied');
    expect(thread.answered).toEqual([{ id: 'p1', a: { kind: 'approval', allow: false } }]);
    hear('Allow it.');
    await call('approve_tool', { allow: true });
    voiceSays();
    hear('No.');
    expect(thread.answered[1]).toEqual({ id: 'p1', a: { kind: 'approval', allow: false } });
  });
});

describe('stop', () => {
  it('"stop" alone stops the voice, and the thread still works', async () => {
    hear('Stop.');
    expect(control.interrupts).toBe(1);
    expect((await call('stop_thread')).stopped).toBe(false);
    expect(thread.interrupted).toBe(0);
  });
  it('"stop the thread" and a yes interrupt the turn', async () => {
    hear('Stop the thread.');
    expect((await call('stop_thread')).status).toBe('confirm_first');
    expect(thread.interrupted).toBe(0);
    voiceSays();
    hear('Yes.');
    expect(thread.interrupted).toBe(1);
  });
});

describe('the end of a turn and progress', () => {
  it("after a voice send, the turn end says the agent's Spoken: line", async () => {
    hear('Add a retry to the upload.');
    await call('send_to_thread', { text: 'add a retry to the upload' });
    voiceSays(); wait(ECHO_WINDOW_MS);
    thread.fire({ type: 'turn', edge: 'end', outcome: 'idle', text: 'Done.\nSpoken: The retry is in and the tests pass.', summary: 'x' });
    expect(control.said[control.said.length - 1]).toMatch(/The retry is in and the tests pass\./);
  });
  it('no progress line while the owner speaks', () => {
    control.emit({ type: 'user_speech', speaking: true });
    thread.fire({ type: 'turn', edge: 'end', outcome: 'failed' });
    expect(control.said).toEqual([]);
    control.emit({ type: 'user_speech', speaking: false });
    clock += 2000; session.tick();
    expect(control.said.join('\n')).toMatch(/error/);
  });
  it('the silence limit does not run while the thread works', () => {
    // The browser pings every 15 s; the silence limit is 3 minutes.
    for (let i = 0; i < 80; i++) { clock += 15_000; session.ping(); session.tick(); }
    expect(session.isEnded).toBe(false);
    thread.status_ = 'idle';
    for (let i = 0; i < 16; i++) { clock += 15_000; session.ping(); session.tick(); }
    expect(session.isEnded).toBe(true);
  });
  it('the voice lines go into the thread log as records', () => {
    hear('Hello there.');
    expect(thread.records).toContainEqual({ type: 'owner', text: 'Hello there.' });
  });
});

describe('retarget (DV-8)', () => {
  it('drops what waited, listens to the new target, and the first echo names it', async () => {
    hear('Push it.');
    await call('send_to_thread', { text: 'push it' });
    const next = new FakeThread('t2', 'Release notes');
    session.retarget(next);
    expect(control.said[control.said.length - 1]).toMatch(/Release notes/);
    hear('Yes.');
    expect(thread.sent).toEqual([]);
    expect(next.sent).toEqual([]);
    hear('Add the voice section.');
    const r = await call('send_to_thread', { text: 'add the voice section' });
    expect(r.say).toMatch(/Start with the name of the thread, "Release notes"/);
    next.fire({ type: 'turn', edge: 'end', outcome: 'failed' });
    clock += 2000; session.tick();
    expect(control.said.join('\n')).toMatch(/error/);
  });
});

describe('the service: a thread session needs no Chat, and retargets on the same call', () => {
  let db: Database.Database;
  let controls: FakeControl[];
  let events: any[];
  let calls: any[];
  const provider: VoiceProvider = {
    id: 'realtime', label: 'r', models: ['gpt-realtime-2.1'], instructions: voiceInstructions,
    async createCall(input) { calls.push(input); const c = new FakeControl(); controls.push(c); return { answerSdp: 'v=0\r\no=a', callId: 'x', control: c }; },
  };
  beforeEach(() => { db = new Database(':memory:'); initSchema(db); controls = []; events = []; calls = []; });

  const make = (threads: Record<string, VoiceTarget>) => new VoiceService({
    db, secrets: { getSecret: async () => 'sk-k' }, broadcaster: { broadcast: (e: any) => events.push(e) },
    chat: () => undefined, thread: (id) => threads[id] ?? null, hub: null, providers: [provider],
  });

  it('starts on a thread with Chat off, retargets by the route, and records the target', async () => {
    const a = new FakeThread('t1', 'Upload retry');
    const b = new FakeThread('t2', 'Release notes', { ...FULL, questions: 'none', approvals: false, interrupt: false });
    const svc = make({ t1: a, t2: b });
    svc.setSettings({ secretName: 'K' });
    const app = express(); app.use(express.json()); app.use('/api/voice', createVoiceRouter(svc));
    const started = await request(app).post('/api/voice/session').send({ sdp: 'v=0\r\n', target: { kind: 'thread', id: 't1' } });
    expect(started.status).toBe(201);
    expect(started.body.target).toEqual({ kind: 'thread', id: 't1', label: 'Upload retry' });
    expect(calls[0].instructions).toMatch(/voice of a Dispatch thread named "Upload retry"/);
    expect(calls[0].tools.map((t: any) => t.name)).toContain('send_to_thread');
    const moved = await request(app).post(`/api/voice/session/${started.body.id}/target`).send({ target: { kind: 'thread', id: 't2' } });
    expect(moved.body).toEqual({ ok: true, target: { kind: 'thread', id: 't2', label: 'Release notes' } });
    expect(controls).toHaveLength(1); // the same call
    expect(controls[0].updates[0].instructions).toMatch(/Release notes/);
    const names = controls[0].updates[0].tools.map((t) => t.name);
    expect(names).not.toContain('answer_card');
    expect(names).not.toContain('stop_thread');
    expect(events.filter((e) => e.type === 'voice:target').map((e) => e.target.id)).toEqual(['t1', 't2']);
    expect(db.prepare('SELECT target_kind, target_id FROM voice_sessions').get()).toEqual({ target_kind: 'thread', target_id: 't2' });
    expect((await request(app).post(`/api/voice/session/${started.body.id}/target`).send({ target: { kind: 'thread', id: 'nope' } })).body.code).toBe('bad_target');
    expect((await request(app).post('/api/voice/session').send({ sdp: 'v=0\r\n', target: { kind: 'chat', project: null } })).body.code).toBe('no_chat');
    await svc.shutdown();
  });
});
