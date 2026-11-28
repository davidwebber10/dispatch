import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { VoiceSection } from './VoiceSection';
import { useUI } from '../../stores/ui';
import { pickOption, selectedText } from '../../test/select';
import { SETTINGS_SECTIONS, settingsSection } from './sections';
import type { VoiceStatus } from '../../api/voice';

const status = (over: Partial<VoiceStatus> = {}): VoiceStatus => ({
  keySet: true,
  keySecret: 'OPENAI_VOICE_API_KEY',
  settings: { provider: 'realtime', model: 'gpt-realtime-2.1', confirm: true },
  providers: [
    { id: 'realtime', label: 'OpenAI Realtime', models: ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'] },
    { id: 'live', label: 'GPT-Live', models: ['gpt-live-1.1'] },
  ],
  idleEndSeconds: 180,
  session: null,
  usage: { monthUsd: 1.239, monthSeconds: 725, monthSessions: 3, last: { usd: 0.42, seconds: 240, model: 'gpt-realtime-2.1', endedAt: Date.now() - 2 * 3600_000 } },
  ...over,
});

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
let current: VoiceStatus;
let putAnswer: (body: Record<string, unknown>) => { status: number; body: unknown };

beforeEach(() => {
  calls = [];
  current = status();
  putAnswer = (body) => { current = { ...current, settings: { ...current.settings, ...body } as VoiceStatus['settings'] }; return { status: 200, body: { settings: current.settings } }; };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), method, body });
    const a = url === '/api/voice/status' && method === 'GET' ? { status: 200, body: current }
      : url === '/api/voice/settings' && method === 'PUT' ? putAnswer(body)
      : { status: 404, body: { error: 'not found' } };
    return { ok: a.status < 300, status: a.status, redirected: false, headers: { get: () => 'application/json' }, json: async () => a.body } as unknown as Response;
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const puts = () => calls.filter((c) => c.method === 'PUT');

describe('Settings > Voice', () => {
  it('is a section of Settings, after Dictation', () => {
    const keys = SETTINGS_SECTIONS.map((s) => s.key);
    expect(keys.indexOf('voice')).toBe(keys.indexOf('dictation') + 1);
    expect(settingsSection('voice')?.label).toBe('Voice');
  });

  it('shows the model, the confirm switch, the key state, the usage and the idle note', async () => {
    render(<VoiceSection />);
    const voice = await screen.findByRole('group', { name: 'Voice' });
    expect(selectedText('Voice model', voice)).toBe('OpenAI Realtime · gpt-realtime-2.1');
    expect(within(voice).getByRole('switch', { name: 'Confirm before work starts' })).toHaveAttribute('aria-checked', 'true');
    expect(within(voice).getByText('The voice says one sentence and waits for your yes before it sends work to Chat.')).toBeInTheDocument();
    expect(within(voice).getByText('A silent session ends after 3 minutes.')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Key' })).getByTestId('status-mark')).toHaveTextContent('Voice key is set');
    const usage = screen.getByRole('group', { name: 'Usage' });
    expect(usage).toHaveTextContent('$1.24');
    expect(usage).toHaveTextContent('12 min in 3 sessions');
    expect(usage).toHaveTextContent('$0.42');
    expect(usage).toHaveTextContent('gpt-realtime-2.1, 4 min, 2h ago');
    // Every request went to the daemon.
    expect(calls.map((c) => c.url)).toEqual(['/api/voice/status']);
  });

  it('key not set: says which Doppler secret to add, and the row opens Secrets', async () => {
    current = status({ keySet: false });
    const requestSettings = vi.spyOn(useUI.getState(), 'requestSettings').mockImplementation(() => {});
    render(<VoiceSection />);
    const key = await screen.findByRole('group', { name: 'Key' });
    expect(within(key).getByTestId('status-mark')).toHaveTextContent('Voice key not set');
    expect(key).toHaveTextContent('Add the secret OPENAI_VOICE_API_KEY in Doppler.');
    fireEvent.click(within(key).getByRole('button', { name: /API key/ }));
    expect(requestSettings).toHaveBeenCalledWith('secrets');
  });

  it('saving a model writes the provider and the model', async () => {
    render(<VoiceSection />);
    await screen.findByRole('group', { name: 'Voice' });
    pickOption('Voice model', 'GPT-Live · gpt-live-1.1');
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]).toEqual({ url: '/api/voice/settings', method: 'PUT', body: { provider: 'live', model: 'gpt-live-1.1' } });
    await waitFor(() => expect(selectedText('Voice model')).toBe('GPT-Live · gpt-live-1.1'));
  });

  it('the confirm switch saves, and shows the new state', async () => {
    render(<VoiceSection />);
    const sw = await screen.findByRole('switch', { name: 'Confirm before work starts' });
    fireEvent.click(sw);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0].body).toEqual({ confirm: false });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Confirm before work starts' })).toHaveAttribute('aria-checked', 'false'));
  });

  it('a refused change goes back, with the reason of the daemon', async () => {
    putAnswer = () => ({ status: 400, body: { error: 'That voice model is not known for this voice API.' } });
    render(<VoiceSection />);
    await screen.findByRole('group', { name: 'Voice' });
    pickOption('Voice model', 'OpenAI Realtime · gpt-realtime-2.1-mini');
    expect(await screen.findByRole('alert')).toHaveTextContent('The change was not saved. That voice model is not known for this voice API.');
    expect(selectedText('Voice model')).toBe('OpenAI Realtime · gpt-realtime-2.1');
  });

  it('no session yet: the last session row says so', async () => {
    current = status({ usage: { monthUsd: 0, monthSeconds: 0, monthSessions: 0, last: null } });
    render(<VoiceSection />);
    const usage = await screen.findByRole('group', { name: 'Usage' });
    expect(usage).toHaveTextContent('$0.00');
    expect(usage).toHaveTextContent('0 min in 0 sessions');
    expect(usage).toHaveTextContent('None yet');
  });

  it('a daemon that does not answer: a plain line with Try again', async () => {
    const good = current;
    current = null as unknown as VoiceStatus;
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
    render(<VoiceSection />);
    expect(await screen.findByText('Could not load the voice settings.')).toBeInTheDocument();
    current = good;
    fetchMock.mockImplementation(real);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('group', { name: 'Voice' })).toBeInTheDocument();
  });
});
