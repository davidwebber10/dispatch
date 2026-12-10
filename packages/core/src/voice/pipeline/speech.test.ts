import { describe, it, expect, vi } from 'vitest';
import { createTts, listVoices, previewWav, CURATED, DEFAULT_VOICE_OF } from './speech.js';

function streamOf(parts: Buffer[]) {
  return { async *[Symbol.asyncIterator]() { for (const p of parts) yield new Uint8Array(p); } };
}
function fakeFetch(handler: (url: string, init: any) => { status?: number; body?: Buffer[]; json?: unknown }) {
  const calls: { url: string; init: any }[] = [];
  const f = vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    const r = handler(url, init);
    const status = r.status ?? 200;
    return {
      ok: status < 300, status,
      body: streamOf(r.body ?? []),
      json: async () => r.json,
      text: async () => JSON.stringify(r.json ?? {}),
    } as any;
  });
  return { f, calls };
}
async function all(it: AsyncIterable<Buffer>) { const out: Buffer[] = []; for await (const b of it) out.push(b); return Buffer.concat(out); }

describe('createTts: streamed speech, PCM16 24 kHz', () => {
  it('Cartesia: the bytes endpoint, raw pcm_s16le, the key in a header only', async () => {
    const { f, calls } = fakeFetch(() => ({ body: [Buffer.from([1, 2, 3]), Buffer.from([4])] }));
    const pcm = await all(createTts('cartesia', 'ck-1', { fetch: f as any }).speak('Hello.', 'v-1'));
    expect([...pcm]).toEqual([1, 2, 3, 4]);
    expect(calls[0].url).toBe('https://api.cartesia.ai/tts/bytes');
    expect(calls[0].init.headers['X-API-Key']).toBe('ck-1');
    const body = JSON.parse(calls[0].init.body);
    expect(body).toMatchObject({ transcript: 'Hello.', voice: { mode: 'id', id: 'v-1' }, output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: 24000 } });
    expect(calls[0].url).not.toContain('ck-1');
  });
  it('an odd byte is carried to the next chunk, so every chunk is whole samples', async () => {
    const { f } = fakeFetch(() => ({ body: [Buffer.from([1, 2, 3]), Buffer.from([4, 5, 6])] }));
    const chunks: number[] = [];
    for await (const b of createTts('cartesia', 'k', { fetch: f as any }).speak('x', 'v')) chunks.push(b.length);
    expect(chunks.every((n) => n % 2 === 0)).toBe(true);
    expect(chunks.reduce((a, b) => a + b, 0)).toBe(6);
  });
  it('ElevenLabs Flash: the stream endpoint of the voice, pcm_24000', async () => {
    const { f, calls } = fakeFetch(() => ({ body: [Buffer.alloc(4)] }));
    await all(createTts('elevenlabs', 'ek', { fetch: f as any }).speak('Hi.', 'voice9'));
    expect(calls[0].url).toBe('https://api.elevenlabs.io/v1/text-to-speech/voice9/stream?output_format=pcm_24000');
    expect(calls[0].init.headers['xi-api-key']).toBe('ek');
    expect(JSON.parse(calls[0].init.body)).toMatchObject({ text: 'Hi.', model_id: 'eleven_flash_v2_5' });
  });
  it('Deepgram Aura: speak with the voice as the model, linear16 24 kHz', async () => {
    const { f, calls } = fakeFetch(() => ({ body: [Buffer.alloc(2)] }));
    await all(createTts('deepgram', 'dk', { fetch: f as any }).speak('Hi.', 'aura-2-thalia-en'));
    expect(calls[0].url).toBe('https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000&container=none');
    expect(calls[0].init.headers.Authorization).toBe('Token dk');
  });
  it('a refused request throws a message with no key in it', async () => {
    const { f } = fakeFetch(() => ({ status: 401, json: { error: 'bad key ck-secret' } }));
    await expect(all(createTts('cartesia', 'ck-secret', { fetch: f as any }).speak('x', 'v'))).rejects.toThrow(/401/);
    await all(createTts('cartesia', 'ck-secret', { fetch: f as any }).speak('x', 'v')).catch((e) => expect(String(e.message)).not.toContain('ck-secret'));
  });
  it('an abort stops the stream', async () => {
    const ctl = new AbortController();
    const { f, calls } = fakeFetch(() => ({ body: [Buffer.alloc(2), Buffer.alloc(2)] }));
    const got: Buffer[] = [];
    for await (const b of createTts('deepgram', 'k', { fetch: f as any }).speak('x', 'v', ctl.signal)) { got.push(b); ctl.abort(); }
    expect(got.length).toBe(1);
    expect(calls[0].init.signal).toBe(ctl.signal);
  });
});

describe('voices', () => {
  it('Cartesia and ElevenLabs come from their APIs', async () => {
    const { f } = fakeFetch((url) => (url.includes('cartesia')
      ? { json: { data: [{ id: 'c1', name: 'Katie', description: 'Calm', language: 'en', gender: 'feminine' }] } }
      : { json: { voices: [{ voice_id: 'e1', name: 'Rachel', labels: { gender: 'female', description: 'calm' } }] } }));
    expect(await listVoices('cartesia', 'k', { fetch: f as any })).toEqual({ source: 'api', voices: [{ id: 'c1', name: 'Katie', description: 'Calm', language: 'en', gender: 'feminine' }] });
    expect((await listVoices('elevenlabs', 'k', { fetch: f as any })).voices[0]).toMatchObject({ id: 'e1', name: 'Rachel', gender: 'female' });
  });
  it('Deepgram and OpenAI are curated lists: no request', async () => {
    const { f } = fakeFetch(() => ({}));
    expect((await listVoices('deepgram', '', { fetch: f as any })).source).toBe('curated');
    expect((await listVoices('realtime', '', { fetch: f as any })).voices.map((v) => v.id)).toContain('marin');
    expect(f).not.toHaveBeenCalled();
    expect(CURATED.deepgram.some((v) => v.id === DEFAULT_VOICE_OF.deepgram)).toBe(true);
  });
  it('an API that fails falls back to the curated list when there is one', async () => {
    const { f } = fakeFetch(() => ({ status: 500 }));
    const r = await listVoices('elevenlabs', 'k', { fetch: f as any });
    expect(r.source).toBe('curated');
    expect(r.voices.length).toBeGreaterThan(2);
  });
});

describe('previewWav: a short sample as a WAV file', () => {
  it('wraps the PCM in a 24 kHz mono 16-bit WAV header', async () => {
    const { f } = fakeFetch(() => ({ body: [Buffer.alloc(480)] }));
    const wav = await previewWav('deepgram', 'k', 'aura-2-thalia-en', { fetch: f as any });
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.length).toBe(44 + 480);
  });
  it('OpenAI voices preview with the speech API in pcm', async () => {
    const { f, calls } = fakeFetch(() => ({ body: [Buffer.alloc(4)] }));
    await previewWav('realtime', 'ok', 'marin', { fetch: f as any });
    expect(calls[0].url).toBe('https://api.openai.com/v1/audio/speech');
    expect(JSON.parse(calls[0].init.body)).toMatchObject({ voice: 'marin', response_format: 'pcm' });
  });
});
