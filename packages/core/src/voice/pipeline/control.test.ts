import { describe, it, expect, beforeEach } from 'vitest';
import { PipelineControl, type MindLike } from './control.js';
import type { SttEvent, SttStream } from './stt.js';
import type { MindEvent } from './mind.js';
import type { Tts } from './speech.js';
import type { VoiceEvent } from '../types.js';

class FakeStt implements SttStream {
  l: (e: SttEvent) => void = () => {};
  written = 0; closed = 0; pending = false;
  on(l: (e: SttEvent) => void) { this.l = l; }
  write() { this.written += 1; }
  close() { this.closed += 1; }
  emit(e: SttEvent) { this.l(e); }
}
class FakeMind implements MindLike {
  l: (e: MindEvent) => void = () => {};
  sent: string[] = []; answers: { id: string; out: unknown }[] = []; interrupts = 0; restarts: string[] = []; stopped = 0; busy = false;
  on(l: (e: MindEvent) => void) { this.l = l; }
  start() {}
  send(t: string) { this.sent.push(t); this.busy = true; }
  answerTool(id: string, out: unknown) { this.answers.push({ id, out }); }
  interrupt() { this.interrupts += 1; }
  restart(i: string) { this.restarts.push(i); }
  stop() { this.stopped += 1; }
  emit(e: MindEvent) { if (e.type === 'turn_end') this.busy = false; this.l(e); }
}
const tts: Tts & { said: string[]; aborted: number } = {
  vendor: 'deepgram', said: [], aborted: 0,
  async *speak(text: string, _v: string, signal?: AbortSignal) {
    tts.said.push(text);
    for (let i = 0; i < 3; i++) { if (signal?.aborted) { tts.aborted += 1; return; } yield Buffer.alloc(4800); await new Promise((r) => setTimeout(r, 2)); }
  },
};
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

let stt: FakeStt; let mind: FakeMind; let c: PipelineControl; let got: VoiceEvent[]; let sent: (Buffer | string)[];
beforeEach(() => {
  stt = new FakeStt(); mind = new FakeMind(); tts.said = []; tts.aborted = 0;
  c = new PipelineControl({ stt, mind, tts, voice: 'aura-2-thalia-en', speakFallbackMs: 50, unduckMs: 50 });
  got = []; sent = [];
  c.on((e) => got.push(e));
  c.attach({ send: (d) => { sent.push(d); } });
});
const types = () => got.map((e) => e.type === 'user_speech' || e.type === 'assistant_speech' ? `${e.type}:${e.speaking}` : e.type);

describe('PipelineControl: speech-to-text, the mind and speech as one VoiceControl', () => {
  it('is ready when the browser socket is attached; mic audio goes to speech-to-text', () => {
    expect(types()).toEqual(['ready']);
    c.audioIn(Buffer.alloc(960));
    expect(stt.written).toBe(1);
  });

  it("the owner's final words go to the mind; its text is spoken sentence by sentence to the browser", async () => {
    stt.emit({ type: 'speech', on: true });
    stt.emit({ type: 'speech', on: false });
    stt.emit({ type: 'final', text: 'What are you doing?' });
    expect(mind.sent).toEqual(['What are you doing?']);
    mind.emit({ type: 'text', delta: 'Let me check. It ' });
    mind.emit({ type: 'text', delta: 'runs the tests.' });
    mind.emit({ type: 'turn_end', text: 'Let me check. It runs the tests.', usage: { input: 5, cachedInput: 50, output: 9 } });
    await tick(40);
    expect(tts.said).toEqual(['Let me check.', 'It runs the tests.']);
    expect(sent.filter((d) => Buffer.isBuffer(d)).length).toBe(6);
    // The mind can end its text before the first audio plays: the order of these two groups is free.
    expect(types().slice(0, 4)).toEqual(['ready', 'user_speech:true', 'user_speech:false', 'user_transcript']);
    expect(types().slice(4).sort()).toEqual(['assistant_speech:true', 'assistant_text', 'assistant_text', 'assistant_transcript', 'usage']);
    c.played();
    expect(types().slice(-1)).toEqual(['assistant_speech:false']);
  });

  it('with no played signal, the speech ends by the length of the audio', async () => {
    stt.emit({ type: 'final', text: 'hi' });
    mind.emit({ type: 'text', delta: 'Hello.' });
    mind.emit({ type: 'turn_end', text: 'Hello.', usage: { input: 0, cachedInput: 0, output: 0 } });
    await tick(30);
    expect(types()).toContain('assistant_speech:true');
    await tick(400);
    expect(types().slice(-1)).toEqual(['assistant_speech:false']);
  });

  it('barge-in while the mind thinks (no voice yet): the owner speaking interrupts the mind at once', async () => {
    stt.emit({ type: 'final', text: 'tell me a long story' });
    stt.emit({ type: 'speech', on: true });
    expect(mind.interrupts).toBe(1);
    expect(sent).toContainEqual(JSON.stringify({ type: 'clear' }));
  });

  describe('barge-in over the voice: duck at once, then decide on the words (no self-interrupt)', () => {
    const control = (d: Buffer | string) => typeof d === 'string' ? JSON.parse(d).type : 'pcm';
    async function voiceSpeaks(text = 'Once upon a time there was a thread. ') {
      stt.emit({ type: 'final', text: 'tell me a long story' });
      mind.emit({ type: 'text', delta: text });
      await tick(3);
      expect(types()).toContain('assistant_speech:true');
      sent.length = 0;
    }

    it('sound over the voice ducks it; nothing stops yet', async () => {
      await voiceSpeaks();
      stt.emit({ type: 'speech', on: true });
      expect(sent.map(control)).toEqual(['duck']);
      expect(mind.interrupts).toBe(0);
    });

    it("the owner's real words then stop the voice and go to the mind next", async () => {
      await voiceSpeaks();
      stt.emit({ type: 'speech', on: true });
      stt.emit({ type: 'speech', on: false });
      stt.emit({ type: 'final', text: 'actually check the build log instead' });
      expect(sent.map(control)).toContain('clear');
      expect(mind.interrupts).toBe(1);
      expect(got.filter((e) => e.type === 'user_transcript')).toHaveLength(2);
      mind.emit({ type: 'turn_end', text: '', usage: { input: 0, cachedInput: 0, output: 0 } });
      await tick();
      expect(mind.sent.slice(-1)).toEqual(['actually check the build log instead']);
    });

    it("the voice's own echo: the voice goes on at full volume, and the words reach nobody", async () => {
      await voiceSpeaks();
      stt.emit({ type: 'speech', on: true });
      stt.emit({ type: 'speech', on: false });
      stt.emit({ type: 'final', text: 'once upon a time there was a thread' });
      expect(sent.filter((d) => typeof d === 'string').map(control)).toEqual(['duck', 'unduck']);
      expect(mind.interrupts).toBe(0);
      expect(got.filter((e) => e.type === 'user_transcript')).toHaveLength(1);
      expect(mind.sent).toEqual(['tell me a long story']);
    });

    it('a filler ("uh-huh") over the voice: the voice goes on; the words are heard but start no reply', async () => {
      await voiceSpeaks();
      stt.emit({ type: 'speech', on: true });
      stt.emit({ type: 'speech', on: false });
      stt.emit({ type: 'final', text: 'Uh-huh.' });
      expect(sent.filter((d) => typeof d === 'string').map(control)).toEqual(['duck', 'unduck']);
      expect(mind.interrupts).toBe(0);
      expect(got.filter((e) => e.type === 'user_transcript').map((e) => (e as { text: string }).text)).toEqual(['tell me a long story', 'Uh-huh.']);
      mind.emit({ type: 'turn_end', text: '', usage: { input: 0, cachedInput: 0, output: 0 } });
      await tick();
      expect(mind.sent).toEqual(['tell me a long story']);
    });

    it('sound with no words (a cough, a door): the voice comes back after a moment', async () => {
      await voiceSpeaks();
      stt.emit({ type: 'speech', on: true });
      stt.emit({ type: 'speech', on: false });
      await tick(80);
      expect(sent.filter((d) => typeof d === 'string').map(control)).toEqual(['duck', 'unduck']);
      expect(mind.interrupts).toBe(0);
    });

    it('the words of each sentence are given to the engine as the voice speaks them', async () => {
      await voiceSpeaks('Hello there. ');
      expect(got).toContainEqual({ type: 'assistant_text', delta: 'Hello there.' });
    });
  });

  it('interrupt() does the same, for a tap', async () => {
    stt.emit({ type: 'final', text: 'x' });
    mind.emit({ type: 'text', delta: 'One. Two. ' });
    await tick(3);
    c.interrupt();
    expect(sent).toContainEqual(JSON.stringify({ type: 'clear' }));
    expect(mind.interrupts).toBe(1);
  });

  it('a tool call of the mind is a tool_call event; the result goes back to the mind', () => {
    stt.emit({ type: 'final', text: 'did tests pass' });
    mind.emit({ type: 'tool', id: 'm1', name: 'thread_status', args: {} });
    expect(got.slice(-1)).toEqual([{ type: 'tool_call', id: 'm1', name: 'thread_status', args: {} }]);
    c.toolResult('m1', { ok: true });
    expect(mind.answers).toEqual([{ id: 'm1', out: { ok: true } }]);
  });

  it('say() waits until the mind is free and the owner is quiet, and is marked as a system message', async () => {
    stt.emit({ type: 'final', text: 'go' });
    c.say('THREAD EVENT: tests pass.');
    expect(mind.sent).toEqual(['go']);
    mind.emit({ type: 'turn_end', text: '', usage: { input: 0, cachedInput: 0, output: 0 } });
    await tick();
    expect(mind.sent[1]).toMatch(/^\(A message of the Dispatch system, not the owner\.\) THREAD EVENT: tests pass\.$/);
  });

  it('words while the mind still answers: the mind stops, and the new words go next', async () => {
    stt.emit({ type: 'final', text: 'first' });
    stt.emit({ type: 'final', text: 'no wait, second' });
    expect(mind.interrupts).toBe(1);
    mind.emit({ type: 'turn_end', text: '', usage: { input: 0, cachedInput: 0, output: 0 } });
    await tick();
    expect(mind.sent).toEqual(['first', 'no wait, second']);
  });

  it('settle waits for a pending transcript', async () => {
    stt.pending = true;
    let done = false;
    void c.settle(1000).then(() => { done = true; });
    await tick();
    expect(done).toBe(false);
    stt.pending = false;
    stt.emit({ type: 'final', text: 'x' });
    await tick();
    expect(done).toBe(true);
  });

  it('update restarts the mind with the new prompt; close stops all and gives the usage', async () => {
    c.update({ instructions: 'new', tools: [] });
    expect(mind.restarts).toEqual(['new']);
    c.audioIn(Buffer.alloc(48_000)); // one second of audio
    stt.emit({ type: 'final', text: 'x' });
    mind.emit({ type: 'text', delta: 'Hi there.' });
    mind.emit({ type: 'turn_end', text: 'Hi there.', usage: { input: 3, cachedInput: 4, output: 5 } });
    await tick(30);
    const u = await c.close();
    expect(stt.closed).toBe(1);
    expect(mind.stopped).toBe(1);
    expect(u).toMatchObject({ sttSeconds: 1, ttsChars: 9, mindIn: 3, mindCachedIn: 4, mindOut: 5, responses: 1 });
  });

  it('the browser socket closing ends the call', () => {
    c.detach();
    expect(types().slice(-1)).toEqual(['closed']);
  });
});
