/**
 * Voice pipeline (4.18.0): Cartesia Sonic, ElevenLabs Flash and Deepgram Aura as VoiceProviders of the
 * one engine. Each call is: speech-to-text (OpenAI or Deepgram) -> the Haiku 5.5 mind -> streamed
 * speech of the vendor. The audio goes through the daemon (a WebSocket of the browser), not WebRTC.
 */
import { randomUUID } from 'node:crypto';
import { VoiceProviderError, type VoiceProvider } from '../types.js';
import { voiceInstructions } from '../prompt.js';
import { ClaudeMind, MIND_MODEL, type ChildLike } from './mind.js';
import { createStt, type SttDeps, type SttVendor } from './stt.js';
import { CARTESIA_MODEL, ELEVEN_MODEL, createTts, listVoices, DEFAULT_VOICE_OF, type SpeechDeps, type TtsVendor } from './speech.js';
import { PipelineControl } from './control.js';

export const PIPELINE_LABEL: Record<TtsVendor, string> = { cartesia: 'Cartesia Sonic', elevenlabs: 'ElevenLabs Flash', deepgram: 'Deepgram Aura' };
const MODEL_OF: Record<TtsVendor, string> = { cartesia: CARTESIA_MODEL, elevenlabs: ELEVEN_MODEL, deepgram: 'aura-2' };

export interface PipelineDeps extends SpeechDeps, SttDeps {
  /** Start `claude` on the owner's login with these arguments. Absent: no pipeline call can start. */
  spawnMind?: (args: string[]) => ChildLike;
}

export function createPipelineProvider(vendor: TtsVendor, deps: PipelineDeps = {}): VoiceProvider {
  return {
    id: vendor,
    label: PIPELINE_LABEL[vendor],
    kind: 'pipeline',
    keyName: vendor,
    models: [MODEL_OF[vendor]],
    // The mind reads the same prompt as the Realtime voice: one base and the card of the target.
    instructions: voiceInstructions,
    async createCall(input) {
      if (!deps.spawnMind) throw new VoiceProviderError('The voice mind (Claude Code) is not available on this daemon.', 503);
      const ttsKey = input.keys?.tts ?? input.key;
      const sttKey = input.keys?.stt ?? '';
      const sttVendor: SttVendor = input.stt ?? 'openai';
      if (!ttsKey || !sttKey) throw new VoiceProviderError('A key is missing.', 401);
      let voice = input.voice || DEFAULT_VOICE_OF[vendor];
      if (!voice) {
        // Cartesia has no fixed default: the first voice of its list.
        const list = await listVoices(vendor, ttsKey, deps);
        voice = list.voices[0]?.id ?? '';
        if (!voice) throw new VoiceProviderError(`${PIPELINE_LABEL[vendor]} gave no voice. Pick one in Settings > Voice.`, 502);
      }
      const control = new PipelineControl({
        stt: createStt(sttVendor, sttKey, deps),
        mind: new ClaudeMind({ spawn: deps.spawnMind, instructions: input.instructions, tools: input.tools }),
        tts: createTts(vendor, ttsKey, deps),
        voice,
      });
      return { answerSdp: '', callId: randomUUID(), control };
    },
  };
}

export { MIND_MODEL };
