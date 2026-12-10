/**
 * Voice pipeline (4.18.0): the VoiceControl of a pipeline provider (Cartesia, ElevenLabs, Deepgram).
 *
 *   browser mic --PCM--> speech-to-text --final words--> the mind (Haiku 5.5) --text--> splitter
 *     --sentences--> speech engine --PCM--> browser speaker
 *
 * It gives the session (session.ts) the SAME events as the Realtime provider: ready, the owner's
 * speech edges and words, the voice's speech edges and words, tool calls, usage, closed. So the one
 * engine (the policy table, echo then go, the spoken yes, the lookups, the Narrator) works unchanged.
 *
 *  - Barge-in: the owner starts to speak while the mind answers and the voice is silent: the mind
 *    stops its turn. Over the voice, sound alone does not stop it (it can be the voice's own echo, a
 *    cough, an "uh-huh"): the browser ducks the voice at once ({type:'duck'}), and the words decide.
 *    The owner's real words stop the speech, drop the browser's queue ({type:'clear'}) and stop the
 *    mind. The voice's own echo or a filler brings the voice back ({type:'unduck'}) and starts nothing.
 *  - The end of the voice's speech is the browser's "played" note, or the length of the audio.
 *  - say(): a message of the engine (a lookup answer, a thread event) waits until the mind is free
 *    and the owner is quiet, and goes to the mind marked as a system message.
 */
import type { VoiceControl, VoiceEvent, VoiceTool, VoiceUsage } from '../types.js';
import { emptyUsage } from '../types.js';
import type { SttStream } from './stt.js';
import type { MindEvent } from './mind.js';
import type { Tts } from './speech.js';
import { SentenceSplitter, forSpeech } from './splitter.js';
import { EchoGuard, isFiller } from '../echo.js';

export interface MindLike {
  readonly busy: boolean;
  on(l: (e: MindEvent) => void): void;
  start(): void;
  send(text: string): void;
  answerTool(id: string, output: unknown): void;
  interrupt(): void;
  restart(instructions: string, tools: VoiceTool[]): void;
  stop(): void;
}

/** The browser's side of the audio socket. */
export interface AudioSink { send(data: Buffer | string): void }

/** PCM16 mono 24 kHz: 48 bytes per millisecond. */
const BYTES_PER_MS = 48;
const SYSTEM_MARK = '(A message of the Dispatch system, not the owner.)';

export interface PipelineControlOptions {
  stt: SttStream;
  mind: MindLike;
  tts: Tts;
  voice: string;
  /** Added to the audio length before the speech counts as over with no "played" note. */
  speakFallbackMs?: number;
  /** Sound over the voice that brings no words in this long after it ends: the voice comes back. */
  unduckMs?: number;
}

/** Owner sound over the voice with no words after it: the voice comes back after this long. */
const UNDUCK_MS = 2500;

export class PipelineControl implements VoiceControl {
  private readonly listeners: ((e: VoiceEvent) => void)[] = [];
  private readonly usage: VoiceUsage = { ...emptyUsage(), sttSeconds: 0, ttsChars: 0, mindIn: 0, mindCachedIn: 0, mindOut: 0 };
  private readonly startedAt = Date.now();
  private sink: AudioSink | null = null;
  private splitter = new SentenceSplitter();
  /** The speech of one reply: a chain of sentences, and the abort of all of it. */
  private speech: { chain: Promise<void>; abort: AbortController; audioMs: number; firstAt: number | null; done: boolean } | null = null;
  private speaking = false;
  private userSpeaking = false;
  private waitingWords: string[] = [];
  private waitingSays: string[] = [];
  private settleWaiters: (() => void)[] = [];
  private speakTimer: NodeJS.Timeout | null = null;
  private closed = false;
  /** The voice's own speech heard back through the microphone (echo.ts). */
  private readonly guard = new EchoGuard();
  /** Owner sound came over the voice: the browser plays it quietly until the words decide. */
  private ducked = false;
  private unduckTimer: NodeJS.Timeout | null = null;

  constructor(private readonly o: PipelineControlOptions) {
    o.stt.on((e) => {
      if (this.closed) return;
      if (e.type === 'speech') this.onSpeech(e.on);
      else if (e.type === 'final') this.onWords(e.text);
      else if (e.type === 'error') this.emit({ type: 'error', message: e.message });
      else if (e.type === 'closed') this.emit({ type: 'error', message: 'speech-to-text closed' });
    });
    o.mind.on((e) => { if (!this.closed) this.onMind(e); });
    o.mind.start();
  }

  on(listener: (e: VoiceEvent) => void): void { this.listeners.push(listener); }
  private emit(e: VoiceEvent): void { for (const l of this.listeners) l(e); }

  /** The browser's audio socket is open. */
  attach(sink: AudioSink): void {
    this.sink = sink;
    this.emit({ type: 'ready' });
  }

  /** The browser's audio socket closed: the call is over. */
  detach(): void {
    this.sink = null;
    if (!this.closed) this.emit({ type: 'closed', reason: 'the audio connection closed' });
  }

  /** Owner audio from the browser. */
  audioIn(pcm: Buffer): void {
    if (this.closed) return;
    this.usage.sttSeconds = (this.usage.sttSeconds ?? 0) + pcm.length / BYTES_PER_MS / 1000;
    this.o.stt.write(pcm);
  }

  /** The browser played all it had. */
  played(): void {
    if (this.speech && !this.speech.done) return;
    this.setSpeaking(false);
  }

  private send(d: Buffer | string): void { try { this.sink?.send(d); } catch { /* the socket is gone: detach reports it */ } }

  private setSpeaking(on: boolean): void {
    if (this.speakTimer) { clearTimeout(this.speakTimer); this.speakTimer = null; }
    if (this.speaking === on) return;
    this.speaking = on;
    this.guard.voice(on, Date.now());
    this.emit({ type: 'assistant_speech', speaking: on });
    if (!on) this.flush();
  }

  private onSpeech(on: boolean): void {
    this.guard.owner(on, Date.now());
    this.userSpeaking = on;
    this.emit({ type: 'user_speech', speaking: on });
    if (on) {
      this.clearUnduck();
      // Over the voice: duck, and let the words decide. The voice silent while the mind answers: stop it now.
      if (this.speaking) this.duck();
      else if (this.o.mind.busy || this.speech) this.interrupt();
    } else {
      if (this.ducked) this.unduckTimer = setTimeout(() => this.unduck(), this.o.unduckMs ?? UNDUCK_MS);
      this.flush();
    }
  }

  private duck(): void {
    if (!this.ducked) { this.ducked = true; this.send(JSON.stringify({ type: 'duck' })); }
  }

  private clearUnduck(): void {
    if (this.unduckTimer) { clearTimeout(this.unduckTimer); this.unduckTimer = null; }
  }

  private unduck(): void {
    this.clearUnduck();
    if (this.ducked) { this.ducked = false; this.send(JSON.stringify({ type: 'unduck' })); }
  }

  private onWords(text: string): void {
    // The voice's own speech, heard back: it is nobody's words. The voice goes on.
    if (this.guard.isEcho(text, Date.now())) { this.unduck(); for (const w of this.settleWaiters.splice(0)) w(); return; }
    // "Uh-huh" over the voice: heard (the engine may read it), but it stops nothing and starts no reply.
    if (this.guard.overVoice && isFiller(text)) {
      this.unduck();
      this.emit({ type: 'user_transcript', text });
      for (const w of this.settleWaiters.splice(0)) w();
      return;
    }
    // Real words over the voice: now it stops.
    const cut = this.ducked;
    if (cut) { this.ducked = false; this.clearUnduck(); this.interrupt(); }
    this.emit({ type: 'user_transcript', text });
    for (const w of this.settleWaiters.splice(0)) w();
    // New words while the mind still answers: that answer stops, the new words go next.
    if (!cut && this.o.mind.busy) { this.o.mind.interrupt(); this.stopSpeech(); }
    this.waitingWords.push(text);
    this.flush();
  }

  private onMind(e: MindEvent): void {
    switch (e.type) {
      case 'text':
        for (const s of this.splitter.push(e.delta)) this.speak(s);
        break;
      case 'tool':
        this.emit({ type: 'tool_call', id: e.id, name: e.name, args: e.args });
        break;
      case 'turn_end': {
        for (const s of this.splitter.end()) this.speak(s);
        this.usage.mindIn = (this.usage.mindIn ?? 0) + e.usage.input;
        this.usage.mindCachedIn = (this.usage.mindCachedIn ?? 0) + e.usage.cachedInput;
        this.usage.mindOut = (this.usage.mindOut ?? 0) + e.usage.output;
        this.usage.responses += 1;
        if (e.text.trim()) this.emit({ type: 'assistant_transcript', text: e.text.trim() });
        this.emit({ type: 'usage', usage: this.snapshot() });
        const sp = this.speech;
        if (sp) {
          void sp.chain.then(() => {
            if (this.speech !== sp) return;
            sp.done = true;
            this.speech = null;
            // No "played" note from the browser: the speech is over when its audio has played.
            const left = sp.firstAt == null ? 0 : Math.max(0, sp.firstAt + sp.audioMs - Date.now());
            this.speakTimer = setTimeout(() => this.setSpeaking(false), left + (this.o.speakFallbackMs ?? 400));
          });
        } else this.flush();
        break;
      }
      case 'error':
        this.emit({ type: 'error', message: e.message });
        break;
      default:
    }
  }

  /** One sentence to speech, after the sentences before it. */
  private speak(sentence: string): void {
    const text = forSpeech(sentence);
    if (!text) return;
    this.guard.heardVoice(`${text} `, Date.now());
    this.emit({ type: 'assistant_text', delta: text });
    if (!this.speech) this.speech = { chain: Promise.resolve(), abort: new AbortController(), audioMs: 0, firstAt: null, done: false };
    const sp = this.speech;
    this.usage.ttsChars = (this.usage.ttsChars ?? 0) + text.length;
    sp.chain = sp.chain.then(async () => {
      if (sp.abort.signal.aborted) return;
      try {
        for await (const pcm of this.o.tts.speak(text, this.o.voice, sp.abort.signal)) {
          if (sp.abort.signal.aborted || this.closed) return;
          if (sp.firstAt == null) { sp.firstAt = Date.now(); this.setSpeaking(true); }
          sp.audioMs += pcm.length / BYTES_PER_MS;
          this.send(pcm);
        }
      } catch (err) {
        if (!sp.abort.signal.aborted) this.emit({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  private stopSpeech(): void {
    const sp = this.speech;
    this.speech = null;
    this.splitter = new SentenceSplitter();
    if (sp) sp.abort.abort();
    // A clear also ends a duck in the browser: the next speech plays at full volume.
    this.ducked = false;
    this.clearUnduck();
    this.send(JSON.stringify({ type: 'clear' }));
    this.setSpeaking(false);
  }

  /** What waits goes when the mind is free, the owner is quiet and the voice does not speak. The owner's words first. */
  private flush(): void {
    if (this.closed || this.o.mind.busy || this.speech) return;
    const words = this.waitingWords.splice(0);
    if (words.length) { this.o.mind.send(words.join(' ')); return; }
    if (this.userSpeaking || this.speaking) return;
    const says = this.waitingSays.splice(0);
    if (says.length) this.o.mind.send(`${SYSTEM_MARK} ${says.join('\n\n')}`);
  }

  // --- VoiceControl -----------------------------------------------------------------------------

  settle(ms: number): Promise<void> {
    if (!this.o.stt.pending) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); resolve(); }
      this.settleWaiters.push(done);
    });
  }

  toolResult(id: string, output: unknown): void { this.o.mind.answerTool(id, output); }

  say(text: string): void {
    this.waitingSays.push(text);
    this.flush();
  }

  interrupt(): void {
    this.o.mind.interrupt();
    this.stopSpeech();
  }

  update(input: { instructions: string; tools: VoiceTool[] }): void {
    this.stopSpeech();
    this.waitingWords = [];
    this.waitingSays = [];
    this.o.mind.restart(input.instructions, input.tools);
  }

  private snapshot(): VoiceUsage { return { ...this.usage, seconds: Math.round((Date.now() - this.startedAt) / 1000) }; }

  async close(): Promise<VoiceUsage> {
    if (this.speakTimer) clearTimeout(this.speakTimer);
    this.clearUnduck();
    for (const w of this.settleWaiters.splice(0)) w();
    const usage = this.snapshot();
    if (this.closed) return usage;
    this.closed = true;
    this.speech?.abort.abort();
    this.speech = null;
    try { this.o.stt.close(); } catch { /* gone */ }
    try { this.o.mind.stop(); } catch { /* gone */ }
    return usage;
  }
}
