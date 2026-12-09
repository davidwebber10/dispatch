import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { VoiceSection } from './VoiceSection';
import { useUI } from '../../stores/ui';
import { pickOption, selectedText } from '../../test/select';
import { SETTINGS_SECTIONS, settingsSection } from './sections';
import type { VoiceStatus } from '../../api/voice';

const status = (over: Partial<VoiceStatus> = {}): VoiceStatus => ({
  keyState: 'ok',
  keySet: true,
  settings: { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: 'OPENAI_API_KEY' },
  providers: [
    { id: 'realtime', label: 'OpenAI Realtime', models: ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'] },
    { id: 'live', label: 'GPT-Live', models: ['gpt-live-1.1'] },
  ],
  idleEndSeconds: 180,
  session: null,
  usage: { monthUsd: 1.239, monthSeconds: 725, monthSessions: 3, last: { usd: 0.42, seconds: 240, model: 'gpt-realtime-2.1', endedAt: Date.now() - 2 * 3600_000 } },
  ...over,
});
/** No secret is picked. */
const noPick = (): VoiceStatus => status({ keyState: 'none', keySet: false, settings: { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: '' } });

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
let current: VoiceStatus;
/** The names that Doppler has. Null: Doppler is not connected (the route fails). */
let secrets: string[] | null;
let putAnswer: (body: Record<string, unknown>) => { status: number; body: unknown };

beforeEach(() => {
  calls = [];
  current = status();
  secrets = ['GROQ_API_KEY', 'OPENAI_API_KEY', 'OPENAI_TEAM_KEY'];
  putAnswer = (body) => { current = { ...current, settings: { ...current.settings, ...body } as VoiceStatus['settings'] }; return { status: 200, body: { settings: current.settings } }; };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), method, body });
    const a = url === '/api/voice/status' && method === 'GET' ? { status: 200, body: current }
      : url === '/api/voice/settings' && method === 'PUT' ? putAnswer(body)
      // The list has names only, as the daemon's has.
      : url === '/api/secrets' && method === 'GET' ? (secrets ? { status: 200, body: secrets.map((name) => ({ name })) } : { status: 400, body: { error: 'Doppler is not connected' } })
      : { status: 404, body: { error: 'not found' } };
    return { ok: a.status < 300, status: a.status, redirected: false, headers: { get: () => 'application/json' }, json: async () => a.body } as unknown as Response;
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const puts = () => calls.filter((c) => c.method === 'PUT');
const statusReads = () => calls.filter((c) => c.url === '/api/voice/status');
const keyGroup = () => screen.findByRole('group', { name: 'Keys' });
const stateLine = (scope: HTMLElement) => within(scope).getByTestId('voice-key-state');
/** The names in the open picker. */
function pickerNames(): string[] {
  const combo = screen.getByRole('combobox', { name: 'OpenAI key' });
  if (combo.getAttribute('aria-expanded') !== 'true') fireEvent.click(combo);
  return within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent ?? '');
}

describe('Settings > Voice', () => {
  it('is a section of Settings, after Dictation', () => {
    const keys = SETTINGS_SECTIONS.map((s) => s.key);
    expect(keys.indexOf('voice')).toBe(keys.indexOf('dictation') + 1);
    expect(settingsSection('voice')?.label).toBe('Voice');
  });

  it('shows the model, the key picker, the key state, the usage and the idle note', async () => {
    render(<VoiceSection />);
    const voice = await screen.findByRole('group', { name: 'Voice' });
    expect(selectedText('Voice model', voice)).toBe('gpt-realtime-2.1');
    expect(within(voice).getByRole('radio', { name: 'OpenAI Realtime' })).toHaveAttribute('aria-checked', 'true');
    expect(within(voice).getByText('A silent session ends after 3 minutes.')).toBeInTheDocument();
    const key = await keyGroup();
    expect(selectedText('OpenAI key', key)).toBe('OPENAI_API_KEY');
    expect(within(key).getByText('The secret that holds the OpenAI API key. Dispatch saves its name, not its value.')).toBeInTheDocument();
    expect(stateLine(key)).toHaveTextContent('OpenAI key is set');
    const usage = screen.getByRole('group', { name: 'Usage' });
    expect(usage).toHaveTextContent('$1.24');
    expect(usage).toHaveTextContent('12 min in 3 sessions');
    expect(usage).toHaveTextContent('$0.42');
    expect(usage).toHaveTextContent('gpt-realtime-2.1, 4 min, 2h ago');
    // Every request went to the daemon: the status and the list of secret names.
    await waitFor(() => expect(calls.map((c) => c.url).sort()).toEqual(['/api/secrets', '/api/voice/status']));
  });

  it('has no confirm switch: a plain row says that work starts after a yes', async () => {
    render(<VoiceSection />);
    const voice = await screen.findByRole('group', { name: 'Voice' });
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByText(/Confirm before work starts/)).toBeNull();
    const label = within(voice).getByText('Work starts after your yes');
    expect(within(voice).getByText('The voice talks the plan through with you. It starts work only after you say yes.')).toBeInTheDocument();
    // The row is text only: it is not a control and holds none.
    const row = label.closest('[data-testid="settings-row"]') as HTMLElement;
    expect(label.closest('button')).toBeNull();
    expect(row.querySelector('button, [role="switch"], [role="combobox"], input')).toBeNull();
    expect(within(row).queryByTestId('row-chevron')).toBeNull();
  });

  describe('the key picker', () => {
    it('lists the names of the secrets, as Settings > Dictation does', async () => {
      current = noPick();
      render(<VoiceSection />);
      await keyGroup();
      await waitFor(() => expect(pickerNames()).toEqual(['GROQ_API_KEY', 'OPENAI_API_KEY', 'OPENAI_TEAM_KEY']));
      expect(calls.filter((c) => c.url.startsWith('/api/secrets')).map((c) => `${c.method} ${c.url}`)).toEqual(['GET /api/secrets']);
    });

    it('with no pick: the picker asks for a choice', async () => {
      current = noPick();
      render(<VoiceSection />);
      expect(selectedText('OpenAI key', await keyGroup())).toBe('Choose a secret');
    });

    it('a pick saves { secretName }, then reads the status again so the state line is true', async () => {
      current = noPick();
      // The daemon finds a value for the picked secret.
      putAnswer = (body) => {
        current = { ...current, keyState: 'ok', keySet: true, settings: { ...current.settings, ...body } as VoiceStatus['settings'] };
        return { status: 200, body: { settings: current.settings } };
      };
      render(<VoiceSection />);
      const key = await keyGroup();
      expect(stateLine(key)).toHaveTextContent('No key picked.');
      await waitFor(() => expect(pickerNames()).toContain('OPENAI_TEAM_KEY'));
      pickOption('OpenAI key', 'OPENAI_TEAM_KEY');
      await waitFor(() => expect(puts()).toHaveLength(1));
      expect(puts()[0]).toEqual({ url: '/api/voice/settings', method: 'PUT', body: { secretName: 'OPENAI_TEAM_KEY' } });
      await waitFor(() => expect(stateLine(key)).toHaveTextContent('OpenAI key is set'));
      expect(selectedText('OpenAI key', key)).toBe('OPENAI_TEAM_KEY');
      expect(statusReads()).toHaveLength(2);
      // The status was read after the save.
      expect(calls.map((c) => `${c.method} ${c.url}`).slice(-2)).toEqual(['PUT /api/voice/settings', 'GET /api/voice/status']);
    });

    it('a pick of a secret with no value: the state line says so after the save', async () => {
      current = noPick();
      putAnswer = (body) => {
        current = { ...current, keyState: 'missing', keySet: false, settings: { ...current.settings, ...body } as VoiceStatus['settings'] };
        return { status: 200, body: { settings: current.settings } };
      };
      render(<VoiceSection />);
      const key = await keyGroup();
      await waitFor(() => expect(pickerNames()).toContain('GROQ_API_KEY'));
      pickOption('OpenAI key', 'GROQ_API_KEY');
      await waitFor(() => expect(stateLine(key)).toHaveTextContent('The secret GROQ_API_KEY has no value. Pick another secret, or add it in Secrets.'));
    });

    it('while the new pick is read again, the state line does not show the state of the old pick', async () => {
      let answerStatus: (() => void) | null = null;
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      const real = fetchMock.getMockImplementation()!;
      render(<VoiceSection />);
      const key = await keyGroup();
      expect(stateLine(key)).toHaveTextContent('OpenAI key is set');
      await waitFor(() => expect(pickerNames()).toContain('GROQ_API_KEY'));
      // The next status answer waits.
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/voice/status') await new Promise<void>((r) => { answerStatus = r; });
        return real(url, init);
      });
      putAnswer = (body) => {
        current = { ...current, keyState: 'missing', keySet: false, settings: { ...current.settings, ...body } as VoiceStatus['settings'] };
        return { status: 200, body: { settings: current.settings } };
      };
      pickOption('OpenAI key', 'GROQ_API_KEY');
      // The save is done, and the second status request is open.
      await waitFor(() => expect(answerStatus).not.toBeNull());
      expect(puts()).toHaveLength(1);
      expect(stateLine(key)).toHaveTextContent('Checking the key.');
      expect(key).not.toHaveTextContent('OpenAI key is set');
      expect(key).not.toHaveTextContent('has no value');
      answerStatus!();
      await waitFor(() => expect(stateLine(key)).toHaveTextContent('The secret GROQ_API_KEY has no value.'));
    });

    it('the saved name stays in the list when Doppler no longer has it', async () => {
      current = status({ keyState: 'missing', keySet: false, settings: { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: 'OLD_VOICE_KEY' } });
      render(<VoiceSection />);
      const key = await keyGroup();
      expect(selectedText('OpenAI key', key)).toBe('OLD_VOICE_KEY');
      await waitFor(() => expect(pickerNames()).toEqual(['OLD_VOICE_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY', 'OPENAI_TEAM_KEY']));
    });

    it('a pick of the name that is already saved sends nothing', async () => {
      render(<VoiceSection />);
      await keyGroup();
      await waitFor(() => expect(pickerNames()).toContain('OPENAI_API_KEY'));
      pickOption('OpenAI key', 'OPENAI_API_KEY');
      await new Promise((r) => setTimeout(r, 0));
      expect(puts()).toHaveLength(0);
    });

    it('a refused pick goes back, with the reason of the daemon', async () => {
      putAnswer = () => ({ status: 400, body: { error: 'That secret name is not valid.' } });
      render(<VoiceSection />);
      const key = await keyGroup();
      await waitFor(() => expect(pickerNames()).toContain('GROQ_API_KEY'));
      pickOption('OpenAI key', 'GROQ_API_KEY');
      expect(await screen.findByRole('alert')).toHaveTextContent('The change was not saved. That secret name is not valid.');
      expect(selectedText('OpenAI key', key)).toBe('OPENAI_API_KEY');
      expect(stateLine(key)).toHaveTextContent('OpenAI key is set');
    });

    it('no secret in Doppler yet: the hint says where to add one', async () => {
      current = noPick();
      secrets = [];
      render(<VoiceSection />);
      const key = await keyGroup();
      expect(await within(key).findByText('No secrets in Doppler yet. Add one in Secrets.')).toBeInTheDocument();
    });

    it('Doppler is not connected: the row says so, keeps the saved name and opens Secrets', async () => {
      secrets = null;
      const requestSettings = vi.spyOn(useUI.getState(), 'requestSettings').mockImplementation(() => {});
      render(<VoiceSection />);
      const key = await keyGroup();
      expect(await within(key).findByTestId('status-mark')).toHaveTextContent('Doppler is not connected');
      expect(within(key).queryByRole('combobox', { name: 'OpenAI key' })).toBeNull();
      expect(within(key).getByText('OPENAI_API_KEY')).toBeInTheDocument();
      fireEvent.click(within(key).getByRole('button', { name: /OpenAI key/ }));
      expect(requestSettings).toHaveBeenCalledWith('secrets');
    });
  });

  describe('the three key states', () => {
    it('ok: Voice key is set', async () => {
      render(<VoiceSection />);
      const line = stateLine(await keyGroup());
      expect(line).toHaveAttribute('data-state', 'ok');
      expect(line.textContent).toBe('OpenAI key is set');
    });

    it('none: no key picked', async () => {
      current = noPick();
      render(<VoiceSection />);
      const line = stateLine(await keyGroup());
      expect(line).toHaveAttribute('data-state', 'none');
      expect(line.textContent).toBe('No key picked. Pick the secret that holds your OpenAI key.');
    });

    it('missing: names the secret, and the row opens Secrets', async () => {
      current = status({ keyState: 'missing', keySet: false, settings: { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: 'OPENAI_TEAM_KEY' } });
      const requestSettings = vi.spyOn(useUI.getState(), 'requestSettings').mockImplementation(() => {});
      render(<VoiceSection />);
      const key = await keyGroup();
      const line = stateLine(key);
      expect(line).toHaveAttribute('data-state', 'missing');
      expect(line.textContent).toBe('The secret OPENAI_TEAM_KEY has no value. Pick another secret, or add it in Secrets.');
      fireEvent.click(within(key).getByRole('button', { name: 'The secret OPENAI_TEAM_KEY has no value. Open Secrets.' }));
      expect(requestSettings).toHaveBeenCalledWith('secrets');
    });

    it('none and ok are plain lines: they open nothing', async () => {
      current = noPick();
      render(<VoiceSection />);
      const line = stateLine(await keyGroup());
      expect(line.closest('button')).toBeNull();
    });
  });

  it('names no secret of its own: with another secret picked there is no OPENAI_VOICE_API_KEY on the page', async () => {
    for (const s of [status({ settings: { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: 'OPENAI_TEAM_KEY' } }), noPick(),
      status({ keyState: 'missing', keySet: false, settings: { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: 'OPENAI_TEAM_KEY' } })]) {
      current = s;
      const { unmount } = render(<VoiceSection />);
      await keyGroup();
      await waitFor(() => expect(pickerNames()).toContain('OPENAI_TEAM_KEY'));
      expect(document.body.textContent).not.toMatch(/OPENAI_VOICE_API_KEY/);
      unmount();
    }
  });

  it('asks for names only: it calls no route that gives the value of a secret', async () => {
    current = noPick();
    render(<VoiceSection />);
    await keyGroup();
    await waitFor(() => expect(pickerNames()).toContain('OPENAI_API_KEY'));
    pickOption('OpenAI key', 'OPENAI_API_KEY');
    await waitFor(() => expect(statusReads()).toHaveLength(2));
    for (const c of calls) expect(['/api/voice/status', '/api/voice/settings', '/api/secrets']).toContain(c.url);
    // What it sends is the name.
    expect(puts().map((c) => c.body)).toEqual([{ secretName: 'OPENAI_API_KEY' }]);
  });

  it('saving a model writes the provider and the model, and not the key', async () => {
    render(<VoiceSection />);
    await screen.findByRole('group', { name: 'Voice' });
    pickOption('Voice model', 'gpt-realtime-2.1-mini');
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]).toEqual({ url: '/api/voice/settings', method: 'PUT', body: { provider: 'realtime', model: 'gpt-realtime-2.1-mini' } });
    await waitFor(() => expect(selectedText('Voice model')).toBe('gpt-realtime-2.1-mini'));
    expect(statusReads()).toHaveLength(1);
  });

  it('a daemon before 4.18 (no key states): both providers can be picked; a pick saves the provider and its model', async () => {
    render(<VoiceSection />);
    await screen.findByRole('group', { name: 'Voice' });
    fireEvent.click(screen.getByRole('radio', { name: 'GPT-Live' }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]).toEqual({ url: '/api/voice/settings', method: 'PUT', body: { provider: 'live', model: 'gpt-live-1.1' } });
    await waitFor(() => expect(selectedText('Voice model')).toBe('gpt-live-1.1'));
    // Only the OpenAI key, no speech to text, no voice picker.
    expect(screen.queryByRole('combobox', { name: 'Cartesia key' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Speech to text' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Speaking voice' })).toBeNull();
  });

  it('a refused change goes back, with the reason of the daemon', async () => {
    putAnswer = () => ({ status: 400, body: { error: 'That voice model is not known for this voice API.' } });
    render(<VoiceSection />);
    await screen.findByRole('group', { name: 'Voice' });
    pickOption('Voice model', 'gpt-realtime-2.1-mini');
    expect(await screen.findByRole('alert')).toHaveTextContent('The change was not saved. That voice model is not known for this voice API.');
    expect(selectedText('Voice model')).toBe('gpt-realtime-2.1');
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
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/voice/status') throw new TypeError('Failed to fetch');
      return real(url, init);
    });
    render(<VoiceSection />);
    expect(await screen.findByText('Could not load the voice settings.')).toBeInTheDocument();
    current = good;
    fetchMock.mockImplementation(real);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('group', { name: 'Voice' })).toBeInTheDocument();
  });
});
