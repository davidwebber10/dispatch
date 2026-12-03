/**
 * Voice mode: the one interface both voice APIs sit behind (owner decision V-2, 2026-11-28).
 *
 * The browser holds the audio: a WebRTC connection straight to the provider. The daemon holds the
 * key and the control: it makes the call (the SDP exchange) and attaches a second, server-side
 * connection to the same call. A provider module turns its own event names into `VoiceEvent`, so
 * the session logic (session.ts) is written once.
 */

export type VoiceProviderId = 'realtime' | 'live';

/** What the bar in the web client shows. */
export type VoiceState = 'connecting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'confirming' | 'ended';
export type VoiceEndReason = 'user' | 'idle' | 'lost' | 'error' | 'replaced' | 'max';

/** One function the voice model can call. The daemon runs it. */
export interface VoiceTool {
  type: 'function';
  name: string;
  description: string;
  parameters: { type: 'object'; properties: Record<string, unknown>; required: string[] };
}

/** Tokens and seconds of one session, as the provider reported them. Every figure is a running total. */
export interface VoiceUsage {
  /** Seconds the provider billed (GPT-Live), or the wall time of the session (Realtime, which bills tokens). */
  seconds: number;
  /** Realtime: tokens of all responses. */
  textIn: number; cachedTextIn: number; audioIn: number; cachedAudioIn: number; textOut: number; audioOut: number;
  /** Realtime: the separate speech-to-text pass that gives the daemon the owner's words. */
  transcribeIn: number; transcribeOut: number; transcribeSeconds: number;
  /** GPT-Live: tokens of the backend model that runs the tools. */
  backendIn: number; backendCachedIn: number; backendOut: number;
  responses: number;
}

export const emptyUsage = (): VoiceUsage => ({
  seconds: 0, textIn: 0, cachedTextIn: 0, audioIn: 0, cachedAudioIn: 0, textOut: 0, audioOut: 0,
  transcribeIn: 0, transcribeOut: 0, transcribeSeconds: 0, backendIn: 0, backendCachedIn: 0, backendOut: 0, responses: 0,
});

export type VoiceEvent =
  | { type: 'ready' }
  /** The owner started or stopped speaking. */
  | { type: 'user_speech'; speaking: boolean }
  /** A finished utterance of the owner, from the provider's transcript. */
  | { type: 'user_transcript'; text: string }
  /** The voice started or stopped speaking. */
  | { type: 'assistant_speech'; speaking: boolean }
  /** What the voice said, from the provider's transcript. For the record of the talk, never for a decision. */
  | { type: 'assistant_transcript'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'usage'; usage: VoiceUsage }
  | { type: 'error'; message: string }
  /** The provider ended the call, or the control connection is gone. */
  | { type: 'closed'; reason: string };

/** The daemon's side of one call. */
export interface VoiceControl {
  on(listener: (e: VoiceEvent) => void): void;
  /** Wait until every utterance the provider has heard so far has its transcript (at most `ms`). */
  settle(ms: number): Promise<void>;
  /** Answer a tool call. The voice then speaks from the result. */
  toolResult(id: string, output: unknown): void;
  /** The spoken channel: give the voice something to say now (it says it in its own short words). */
  say(text: string): void;
  /** Stop the voice mid-sentence. */
  interrupt(): void;
  /** End the call at the provider and close the control connection. Resolves with the final usage. */
  close(): Promise<VoiceUsage>;
}

export interface CreateCallInput {
  key: string;
  model: string;
  /** The browser's SDP offer. */
  offerSdp: string;
  instructions: string;
  tools: VoiceTool[];
}

export interface VoiceProvider {
  id: VoiceProviderId;
  label: string;
  models: string[];
  /** The prompt of the voice model for this provider. `context` is the scrubbed context block (voice/context.ts). */
  instructions(opts: { context: string }): string;
  /** Make the call with the browser's offer and attach the control connection. The key never leaves the daemon. */
  createCall(input: CreateCallInput): Promise<{ answerSdp: string; callId: string; control: VoiceControl }>;
}

/** A provider refused the call (a bad key, no access to the model, a bad offer). `status` is its HTTP status. */
export class VoiceProviderError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
