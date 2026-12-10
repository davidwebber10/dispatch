/**
 * Voice pipeline (4.18.0): the speech engines. Streamed text-to-speech for Cartesia Sonic,
 * ElevenLabs Flash and Deepgram Aura, their voice lists, and a short preview for Settings > Voice.
 *
 * Every engine gives PCM16, little-endian, mono, 24 kHz: the browser plays that format as it comes.
 * The key goes in a request header only. It is in no URL, no answer, no event and no log line; an
 * error message is the vendor's HTTP status, never its body (a body can echo a key).
 */

export type TtsVendor = 'cartesia' | 'elevenlabs' | 'deepgram';
/** The providers whose voices can be listed: the three vendors and OpenAI's Realtime voices. */
export type VoiceListProvider = TtsVendor | 'realtime' | 'live';

export const SAMPLE_RATE = 24_000;
const PREVIEW_TEXT = 'Hi, this is how I sound. I can read your threads and pass on what you say.';

export const CARTESIA_MODEL = 'sonic-2';
export const ELEVEN_MODEL = 'eleven_flash_v2_5';
const CARTESIA_VERSION = '2025-04-16';

export interface VoiceInfo { id: string; name: string; description?: string; gender?: string; language?: string }

/** Lists that need no request: Deepgram's Aura-2 English voices and OpenAI's Realtime voices. */
export const CURATED: Record<VoiceListProvider, VoiceInfo[]> = {
  deepgram: [
    ['thalia', 'Thalia', 'feminine', 'Clear, confident, energetic'], ['andromeda', 'Andromeda', 'feminine', 'Casual, expressive'],
    ['helena', 'Helena', 'feminine', 'Caring, natural'], ['luna', 'Luna', 'feminine', 'Friendly, natural'],
    ['athena', 'Athena', 'feminine', 'Calm, smooth'], ['iris', 'Iris', 'feminine', 'Cheerful'],
    ['apollo', 'Apollo', 'masculine', 'Confident, casual'], ['arcas', 'Arcas', 'masculine', 'Natural, smooth'],
    ['orion', 'Orion', 'masculine', 'Approachable, calm'], ['zeus', 'Zeus', 'masculine', 'Deep, trustworthy'],
    ['hermes', 'Hermes', 'masculine', 'Expressive, engaging'], ['atlas', 'Atlas', 'masculine', 'Enthusiastic, friendly'],
  ].map(([id, name, gender, description]) => ({ id: `aura-2-${id}-en`, name, gender, description, language: 'en' })),
  realtime: ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })),
  live: [{ id: 'marin', name: 'Marin' }],
  // A fallback only: the real lists come from the vendors' APIs.
  elevenlabs: [
    { id: '21m00Tcm4TlvDq8ikWAM', name: 'Rachel', gender: 'female', description: 'Calm' },
    { id: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah', gender: 'female', description: 'Soft' },
    { id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George', gender: 'male', description: 'Warm' },
    { id: 'pNInz6obpgDQGcFmaJgB', name: 'Adam', gender: 'male', description: 'Deep' },
  ],
  cartesia: [],
};

/** The voice a provider uses when none is picked. Cartesia's comes from its list at the start. */
export const DEFAULT_VOICE_OF: Record<VoiceListProvider, string> = {
  realtime: 'marin', live: 'marin', deepgram: 'aura-2-thalia-en', elevenlabs: '21m00Tcm4TlvDq8ikWAM', cartesia: '',
};

export interface SpeechDeps { fetch?: typeof fetch }

export interface Tts {
  readonly vendor: TtsVendor;
  /** PCM16 24 kHz in chunks of whole samples. An abort ends the stream quietly. */
  speak(text: string, voice: string, signal?: AbortSignal): AsyncIterable<Buffer>;
}

function request(vendor: TtsVendor, key: string, text: string, voice: string): { url: string; init: RequestInit & { headers: Record<string, string> } } {
  const json = { 'content-type': 'application/json' };
  if (vendor === 'cartesia') {
    return {
      url: 'https://api.cartesia.ai/tts/bytes',
      init: { method: 'POST', headers: { ...json, 'X-API-Key': key, 'Cartesia-Version': CARTESIA_VERSION }, body: JSON.stringify({ model_id: CARTESIA_MODEL, transcript: text, voice: { mode: 'id', id: voice }, output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: SAMPLE_RATE }, language: 'en' }) },
    };
  }
  if (vendor === 'elevenlabs') {
    return {
      url: `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}/stream?output_format=pcm_24000`,
      init: { method: 'POST', headers: { ...json, 'xi-api-key': key }, body: JSON.stringify({ text, model_id: ELEVEN_MODEL }) },
    };
  }
  return {
    url: `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(voice)}&encoding=linear16&sample_rate=${SAMPLE_RATE}&container=none`,
    init: { method: 'POST', headers: { ...json, Authorization: `Token ${key}` }, body: JSON.stringify({ text }) },
  };
}

const NAMES: Record<TtsVendor, string> = { cartesia: 'Cartesia', elevenlabs: 'ElevenLabs', deepgram: 'Deepgram' };

/** Whole samples only: an odd byte waits for the next chunk. */
async function* pcmStream(body: AsyncIterable<Uint8Array> | null | undefined, signal?: AbortSignal): AsyncIterable<Buffer> {
  if (!body) return;
  let carry: Buffer | null = null;
  for await (const part of body) {
    if (signal?.aborted) return;
    let b = Buffer.from(part);
    if (carry) { b = Buffer.concat([carry, b]); carry = null; }
    if (b.length % 2) { carry = b.subarray(b.length - 1); b = b.subarray(0, b.length - 1); }
    if (b.length) yield b;
    if (signal?.aborted) return;
  }
}

export function createTts(vendor: TtsVendor, key: string, deps: SpeechDeps = {}): Tts {
  const doFetch = deps.fetch ?? fetch;
  return {
    vendor,
    async *speak(text, voice, signal) {
      const { url, init } = request(vendor, key, text, voice);
      let r: Response;
      try { r = await doFetch(url, { ...init, ...(signal ? { signal } : {}) }); }
      catch (err) { if (signal?.aborted) return; throw new Error(`${NAMES[vendor]} could not be reached.`); }
      if (!r.ok) throw new Error(`${NAMES[vendor]} refused the speech request (${r.status}).`);
      yield* pcmStream(r.body as unknown as AsyncIterable<Uint8Array>, signal);
    },
  };
}

/** The voices of a provider: from its API (Cartesia, ElevenLabs) or a curated list. */
export async function listVoices(provider: VoiceListProvider, key: string, deps: SpeechDeps = {}): Promise<{ source: 'api' | 'curated'; voices: VoiceInfo[] }> {
  const doFetch = deps.fetch ?? fetch;
  const curated = { source: 'curated' as const, voices: CURATED[provider] };
  try {
    if (provider === 'cartesia') {
      const r = await doFetch('https://api.cartesia.ai/voices?limit=100', { headers: { 'X-API-Key': key, 'Cartesia-Version': CARTESIA_VERSION } });
      if (!r.ok) return curated;
      const j: any = await r.json();
      const list: any[] = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : [];
      return { source: 'api', voices: list.filter((v) => v?.id && v?.name).map((v) => clean({ id: v.id, name: v.name, description: v.description, language: v.language, gender: v.gender })) };
    }
    if (provider === 'elevenlabs') {
      const r = await doFetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': key } });
      if (!r.ok) return curated;
      const j: any = await r.json();
      const list: any[] = Array.isArray(j?.voices) ? j.voices : [];
      return { source: 'api', voices: list.filter((v) => v?.voice_id && v?.name).map((v) => clean({ id: v.voice_id, name: v.name, description: v.labels?.description ?? v.description, gender: v.labels?.gender, language: v.labels?.language })) };
    }
  } catch { return curated; }
  return curated;
}

function clean(v: Record<string, unknown>): VoiceInfo {
  return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string' && x)) as unknown as VoiceInfo;
}

/** A WAV header around PCM16 mono 24 kHz. */
export function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SAMPLE_RATE, 24); h.writeUInt32LE(SAMPLE_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** A short sample of a voice, as a WAV file for the browser. OpenAI voices use OpenAI's speech API. */
export async function previewWav(provider: VoiceListProvider, key: string, voice: string, deps: SpeechDeps = {}): Promise<Buffer> {
  const doFetch = deps.fetch ?? fetch;
  const parts: Buffer[] = [];
  if (provider === 'realtime' || provider === 'live') {
    const r = await doFetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice, input: PREVIEW_TEXT, response_format: 'pcm' }),
    });
    if (!r.ok) throw new Error(`OpenAI refused the preview (${r.status}).`);
    for await (const b of pcmStream(r.body as unknown as AsyncIterable<Uint8Array>)) parts.push(b);
  } else {
    for await (const b of createTts(provider, key, deps).speak(PREVIEW_TEXT, voice)) parts.push(b);
  }
  return wav(Buffer.concat(parts));
}
