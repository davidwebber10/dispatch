/**
 * The speech-to-text model ids that each provider offers, in menu order. registry.ts reads them,
 * and the web menu (packages/web/src/lib/transcription-providers.ts) keeps its own copy with
 * labels. A web test fails when the two lists differ, so change both together.
 *
 * This file has no imports, so the web test can load it.
 *
 * AssemblyAI has no API call that lists the models an account can use (checked 2026-12-08), so its
 * list is kept here by hand. assemblyai-stt-3-7 became the default for requests with no model on
 * 2026-12-08. universal-3-5-pro and universal-3-pro were deprecated on 2026-11-17, with no end
 * date yet. Dictation sends recorded audio (/v2/transcript), so the streaming models are not here.
 */
export const STT_MODELS = {
  groq: ['whisper-large-v3-turbo', 'whisper-large-v3', 'distil-whisper-large-v3-en'],
  openai: ['gpt-4o-mini-transcribe', 'gpt-4o-transcribe', 'whisper-1'],
  deepgram: ['nova-3', 'nova-2'],
  elevenlabs: ['scribe_v2', 'scribe_v1'],
  assemblyai: ['assemblyai-stt-3-7', 'universal-2', 'universal-3-5-pro', 'universal-3-pro'],
  google: [],
  azure: [],
} as const satisfies Record<string, readonly string[]>;
