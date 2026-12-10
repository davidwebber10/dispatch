import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { VoiceSection } from './VoiceSection';
import { pickOption, selectedText } from '../../test/select';
import type { VoiceStatus } from '../../api/voice';

// Settings > Voice with the 4.18 daemon: five providers, four keys, speech to text, and the voice picker.

const PROVIDERS: VoiceStatus['providers'] = [
  { id: 'realtime', label: 'OpenAI Realtime', kind: 'webrtc', models: ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'], keyState: 'ok', needsKey: 'openai', defaultVoice: 'marin' },
  { id: 'live', label: 'GPT-Live', kind: 'webrtc', models: ['gpt-live-1.1'], keyState: 'ok', needsKey: 'openai', defaultVoice: 'marin' },
  { id: 'cartesia', label: 'Cartesia Sonic', kind: 'pipeline', models: ['sonic-3'], keyState: 'ok', needsKey: 'cartesia', defaultVoice: 'katie' },
  { id: 'elevenlabs', label: 'ElevenLabs Flash', kind: 'pipeline', models: ['eleven_flash_v2_5'], keyState: 'none', needsKey: 'elevenlabs', defaultVoice: 'rachel' },
  { id: 'deepgram', label: 'Deepgram Aura', kind: 'pipeline', models: ['aura-2'], keyState: 'missing', needsKey: 'deepgram', defaultVoice: 'thalia' },
];

const status = (over: Partial<VoiceStatus> = {}): VoiceStatus => ({
  keyState: 'ok',
  keySet: true,
  settings: {
    provider: 'realtime', model: 'gpt-realtime-2.1', secretName: 'OPENAI_API_KEY',
    keys: { openai: 'OPENAI_API_KEY', cartesia: 'CARTESIA_KEY', elevenlabs: '', deepgram: 'DG_KEY' },
    voices: { cartesia: 'blake' },
    stt: 'openai',
  },
  providers: PROVIDERS,
  keyStates: { openai: 'ok', cartesia: 'ok', elevenlabs: 'none', deepgram: 'missing' },
  idleEndSeconds: 180,
  session: null,
  usage: { monthUsd: 0, monthSeconds: 0, monthSessions: 0, last: null },
  ...over,
});

const VOICES: Record<string, { id: string; name: string; description?: string }[]> = {
  realtime: [{ id: 'marin', name: 'Marin', description: 'Warm and clear' }, { id: 'cedar', name: 'Cedar', description: 'Calm and low' }],
  live: [{ id: 'marin', name: 'Marin' }],
  cartesia: [{ id: 'katie', name: 'Katie' }, { id: 'blake', name: 'Blake', description: 'Energetic' }],
};

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
let current: VoiceStatus;
let putAnswer: (body: Record<string, unknown>) => { status: number; body: unknown };
let voicesAnswer: (provider: string) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
let previewAnswer: () => { status: number; body: unknown };
let play: ReturnType<typeof vi.fn>;
let pause: ReturnType<typeof vi.fn>;

function merge(body: Record<string, unknown>) {
  const s = current.settings;
  const voice = body.voice as { provider: string; id: string } | undefined;
  current = {
    ...current,
    settings: {
      ...s,
      ...(body.provider ? { provider: body.provider as string } : {}),
      ...(body.model ? { model: body.model as string } : {}),
      ...(typeof body.secretName === 'string' ? { secretName: body.secretName } : {}),
      ...(body.stt ? { stt: body.stt as 'openai' | 'deepgram' } : {}),
      keys: { ...s.keys, ...(body.keys as object | undefined) },
      voices: { ...s.voices, ...(voice ? { [voice.provider]: voice.id } : {}) },
    },
  };
}

beforeEach(() => {
  calls = [];
  current = status();
  putAnswer = (body) => { merge(body); return { status: 200, body: { settings: current.settings } }; };
  voicesAnswer = (p) => ({ status: 200, body: { voices: VOICES[p] ?? [], source: 'curated' } });
  previewAnswer = () => ({ status: 200, body: null });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), method, body });
    const u = new URL(String(url), 'http://x');
    const a = u.pathname === '/api/voice/status' ? { status: 200, body: current }
      : u.pathname === '/api/voice/settings' && method === 'PUT' ? putAnswer(body)
      : u.pathname === '/api/voice/voices' ? await voicesAnswer(u.searchParams.get('provider') ?? '')
      : u.pathname === '/api/voice/preview' && method === 'POST' ? previewAnswer()
      : u.pathname === '/api/secrets' ? { status: 200, body: ['CARTESIA_KEY', 'DG_KEY', 'ELEVEN_KEY', 'OPENAI_API_KEY'].map((name) => ({ name })) }
      : { status: 404, body: { error: 'not found' } };
    const isAudio = u.pathname === '/api/voice/preview' && a.status === 200;
    return {
      ok: a.status < 300, status: a.status, redirected: false,
      headers: { get: () => (isAudio ? 'audio/wav' : 'application/json') },
      json: async () => a.body,
      blob: async () => new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' }),
    } as unknown as Response;
  }));
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview-1'), revokeObjectURL: vi.fn() }));
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pause);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const puts = () => calls.filter((c) => c.method === 'PUT').map((c) => c.body);
const statusReads = () => calls.filter((c) => c.url === '/api/voice/status');
const radio = (name: string) => screen.getByRole('radio', { name: new RegExp(`^${name}`) });

describe('Settings > Voice: the provider', () => {
  it('lists the five providers; the picked one is checked', async () => {
    render(<VoiceSection />);
    const group = await screen.findByRole('radiogroup', { name: 'Voice provider' });
    const names = within(group).getAllByRole('radio').map((r) => r.getAttribute('aria-label'));
    expect(names).toEqual(['OpenAI Realtime', 'GPT-Live', 'Cartesia Sonic', 'ElevenLabs Flash', 'Deepgram Aura']);
    expect(radio('OpenAI Realtime')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Cartesia Sonic')).toHaveAttribute('aria-checked', 'false');
  });

  it('a provider with no usable key says "Add a key" with the reason, and can still be picked', async () => {
    render(<VoiceSection />);
    await screen.findByRole('radiogroup', { name: 'Voice provider' });
    const eleven = radio('ElevenLabs Flash');
    expect(eleven).not.toBeDisabled();
    expect(eleven).toHaveTextContent('Add a key');
    expect(eleven).toHaveTextContent('Pick the ElevenLabs key below.');
    expect(radio('Deepgram Aura')).toHaveTextContent('The secret DG_KEY has no value.');
    fireEvent.click(eleven);
    await waitFor(() => expect(puts()).toEqual([{ provider: 'elevenlabs', model: 'eleven_flash_v2_5' }]));
    // Its key row stays open to a pick.
    expect(screen.getByRole('combobox', { name: 'ElevenLabs key' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('the picked provider with no key: one clear line says that Talk needs its key first', async () => {
    current = status({ settings: { ...current.settings, provider: 'elevenlabs', model: 'eleven_flash_v2_5' } });
    render(<VoiceSection />);
    const line = await screen.findByTestId('voice-provider-key');
    expect(line).toHaveTextContent('ElevenLabs Flash needs a key before Talk works. Pick the ElevenLabs key below.');
  });

  it('a pipeline provider whose own key is set but the speech-to-text key is not: the reason names that key', async () => {
    current = status({
      providers: PROVIDERS.map((p) => (p.id === 'cartesia' ? { ...p, keyState: 'none' } : p)),
      keyStates: { openai: 'none', cartesia: 'ok', elevenlabs: 'none', deepgram: 'missing' },
    });
    render(<VoiceSection />);
    await screen.findByRole('radiogroup', { name: 'Voice provider' });
    expect(radio('Cartesia Sonic')).toHaveTextContent('Pick the OpenAI key below for speech to text.');
  });

  it('a pick saves the provider with its first model, then reads the status again', async () => {
    render(<VoiceSection />);
    await screen.findByRole('radiogroup', { name: 'Voice provider' });
    fireEvent.click(radio('Cartesia Sonic'));
    await waitFor(() => expect(puts()).toEqual([{ provider: 'cartesia', model: 'sonic-3' }]));
    await waitFor(() => expect(radio('Cartesia Sonic')).toHaveAttribute('aria-checked', 'true'));
    await waitFor(() => expect(statusReads()).toHaveLength(2));
  });

  it('a 409 no_key from the daemon: the pick goes back, with the reason', async () => {
    putAnswer = () => ({ status: 409, body: { code: 'no_key', provider: 'cartesia', error: 'Cartesia needs a key.' } });
    render(<VoiceSection />);
    await screen.findByRole('radiogroup', { name: 'Voice provider' });
    fireEvent.click(radio('Cartesia Sonic'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The change was not saved. Cartesia needs a key.');
    expect(radio('OpenAI Realtime')).toHaveAttribute('aria-checked', 'true');
  });

  it('the model list has the models of the picked provider only', async () => {
    render(<VoiceSection />);
    await screen.findByRole('radiogroup', { name: 'Voice provider' });
    expect(selectedText('Voice model')).toBe('gpt-realtime-2.1');
    pickOption('Voice model', 'gpt-realtime-2.1-mini');
    await waitFor(() => expect(puts()).toEqual([{ provider: 'realtime', model: 'gpt-realtime-2.1-mini' }]));
  });
});

describe('Settings > Voice: the keys', () => {
  it('one secret picker per key, with names only', async () => {
    render(<VoiceSection />);
    const keys = await screen.findByRole('group', { name: 'Keys' });
    expect(selectedText('OpenAI key', keys)).toBe('OPENAI_API_KEY');
    expect(selectedText('Cartesia key', keys)).toBe('CARTESIA_KEY');
    expect(selectedText('ElevenLabs key', keys)).toBe('Choose a secret');
    expect(selectedText('Deepgram key', keys)).toBe('DG_KEY');
    const lines = within(keys).getAllByTestId('voice-key-state').map((l) => l.getAttribute('data-state'));
    expect(lines).toEqual(['ok', 'ok', 'none', 'missing']);
  });

  it('a Cartesia pick saves { keys: { cartesia } } and reads the status again', async () => {
    render(<VoiceSection />);
    const keys = await screen.findByRole('group', { name: 'Keys' });
    await waitFor(() => expect(within(keys).getByRole('combobox', { name: 'ElevenLabs key' })).toBeInTheDocument());
    // The list of names is there.
    await waitFor(() => { fireEvent.click(within(keys).getByRole('combobox', { name: 'ElevenLabs key' })); expect(screen.getByRole('listbox')).toHaveTextContent('ELEVEN_KEY'); });
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'ELEVEN_KEY' }));
    await waitFor(() => expect(puts()).toEqual([{ keys: { elevenlabs: 'ELEVEN_KEY' } }]));
    await waitFor(() => expect(statusReads()).toHaveLength(2));
  });

  it('the OpenAI key still saves { secretName }', async () => {
    render(<VoiceSection />);
    await screen.findByRole('group', { name: 'Keys' });
    await waitFor(() => { fireEvent.click(screen.getByRole('combobox', { name: 'OpenAI key' })); expect(screen.getByRole('listbox')).toHaveTextContent('DG_KEY'); });
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'DG_KEY' }));
    await waitFor(() => expect(puts()).toEqual([{ secretName: 'DG_KEY' }]));
  });

  it('speech to text: OpenAI or Deepgram, saved as { stt }', async () => {
    render(<VoiceSection />);
    await screen.findByRole('group', { name: 'Keys' });
    expect(selectedText('Speech to text')).toBe('OpenAI');
    pickOption('Speech to text', 'Deepgram');
    await waitFor(() => expect(puts()).toEqual([{ stt: 'deepgram' }]));
    await waitFor(() => expect(statusReads()).toHaveLength(2));
  });
});

describe('Settings > Voice: the voice picker', () => {
  it('loads the voices of the picked provider; the default voice shows when none is picked', async () => {
    render(<VoiceSection />);
    await waitFor(() => expect(selectedText('Speaking voice')).toBe('Marin'));
    expect(calls.some((c) => c.url === '/api/voice/voices?provider=realtime')).toBe(true);
    expect(screen.getByText('Warm and clear')).toBeInTheDocument();
  });

  it('a pick saves { voice: { provider, id } }', async () => {
    render(<VoiceSection />);
    await waitFor(() => expect(selectedText('Speaking voice')).toBe('Marin'));
    pickOption('Speaking voice', /Cedar/);
    await waitFor(() => expect(puts()).toEqual([{ voice: { provider: 'realtime', id: 'cedar' } }]));
    expect(selectedText('Speaking voice')).toBe('Cedar');
  });

  it('a new provider loads its own voices, with its picked voice', async () => {
    render(<VoiceSection />);
    await screen.findByRole('radiogroup', { name: 'Voice provider' });
    fireEvent.click(radio('Cartesia Sonic'));
    await waitFor(() => expect(selectedText('Speaking voice')).toBe('Blake'));
    expect(calls.some((c) => c.url === '/api/voice/voices?provider=cartesia')).toBe(true);
  });

  it('shows a loading line, then an error with Try again', async () => {
    let fail = true;
    let asked = 0;
    let release!: () => void;
    voicesAnswer = () => new Promise((r) => { asked += 1; release = () => r(fail ? { status: 502, body: { error: 'The provider did not answer.' } } : { status: 200, body: { voices: VOICES.realtime, source: 'api' } }); });
    render(<VoiceSection />);
    expect(await screen.findByText('Loading the voices.')).toBeInTheDocument();
    release();
    expect(await screen.findByText(/Could not load the voices\. The provider did not answer\./)).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(asked).toBe(2));
    release();
    await waitFor(() => expect(selectedText('Speaking voice')).toBe('Marin'));
  });

  it('a provider with no key and no list (409): says to pick the key', async () => {
    voicesAnswer = () => ({ status: 409, body: { code: 'no_key', error: 'No key.' } });
    render(<VoiceSection />);
    expect(await screen.findByText('Pick the key of this provider to see its voices.')).toBeInTheDocument();
  });

  it('Preview plays the sample of the shown voice from a blob URL, and Stop stops it', async () => {
    render(<VoiceSection />);
    await waitFor(() => expect(selectedText('Speaking voice')).toBe('Marin'));
    fireEvent.click(screen.getByRole('button', { name: 'Preview Marin' }));
    await waitFor(() => expect(play).toHaveBeenCalled());
    const post = calls.find((c) => c.url === '/api/voice/preview');
    expect(post).toEqual({ url: '/api/voice/preview', method: 'POST', body: { provider: 'realtime', voice: 'marin' } });
    expect(URL.createObjectURL).toHaveBeenCalled();
    const stop = await screen.findByRole('button', { name: 'Stop the preview' });
    fireEvent.click(stop);
    expect(pause).toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview-1');
    expect(screen.getByRole('button', { name: 'Preview Marin' })).toBeInTheDocument();
  });

  it('a preview that fails says why', async () => {
    previewAnswer = () => ({ status: 409, body: { code: 'no_key', error: 'Pick the OpenAI key.' } });
    render(<VoiceSection />);
    await waitFor(() => expect(selectedText('Speaking voice')).toBe('Marin'));
    fireEvent.click(screen.getByRole('button', { name: 'Preview Marin' }));
    expect(await screen.findByText('The preview did not play. Pick the OpenAI key.')).toBeInTheDocument();
    expect(play).not.toHaveBeenCalled();
  });
});
