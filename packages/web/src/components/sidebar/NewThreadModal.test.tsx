import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { NewThreadModal } from './NewThreadModal';
import { api } from '../../api/client';
import { useTabs } from '../../stores/tabs';
import { codexLoginTiming } from '../settings/CodexLogin';
import { pickOption, selectedText } from '../../test/select';
import { useUsageLimits } from '../../stores/usageLimits';
import { useAccounts } from '../../stores/accounts';
import { act } from '@testing-library/react';
// The install and sign-in cards load lazily (LazyCliSetup). Loaded here first, so no test waits for a cold import.
import '../setup/CliInstall';
import '../setup/CliAppSignIn';

vi.mock('../../api/client', () => ({
  api: {
    createTerminal: vi.fn().mockResolvedValue({ id: 't-new' }),
    recentCcSessions: vi.fn().mockResolvedValue([]),
    recentCodexSessions: vi.fn().mockResolvedValue([]),
    recheckProviders: vi.fn().mockResolvedValue([
      { name: 'claude', installed: true, signedIn: true },
      { name: 'codex', installed: true, signedIn: true },
      { name: 'grok', installed: true, signedIn: true },
      { name: 'opencode', installed: true, signedIn: true },
    ]),
    installProvider: vi.fn(),
    installProgress: vi.fn(),
    cliSignInStart: vi.fn(),
    cliSignInStatus: vi.fn(),
    cliSignInCode: vi.fn(),
    cliSignInCancel: vi.fn(),
    getHarnessSettings: vi.fn().mockResolvedValue({
      settings: {},
      opencodeKey: { secret: 'OPENROUTER_API_KEY', present: true },
      opencodeModels: [
        { label: 'Claude Opus', model: 'openrouter/~anthropic/claude-opus-latest' },
        { label: 'Kimi', model: 'openrouter/~moonshotai/kimi-latest' },
      ],
    }),
    putHarnessSettings: vi.fn(),
    setSecret: vi.fn().mockResolvedValue({}),
    // Accounts (2026-11-06): most tests run against a daemon without the route, so no Account row.
    getAccounts: vi.fn().mockRejectedValue(new Error('no accounts route')),
    // Usage in the Account menu (2026-12-08): no daemon answers by default.
    getUsageSummary: vi.fn().mockRejectedValue(new Error('none')),
    refreshUsage: vi.fn().mockRejectedValue(new Error('none')),
    accountsClaudeLogin: vi.fn().mockResolvedValue({ url: 'https://claude.ai/login?x', error: null }),
    accountsAddCodex: vi.fn().mockResolvedValue({ id: 'cx-2', label: 'Work' }),
    accountsAdd: vi.fn().mockResolvedValue({ id: 'g2', label: 'Second' }),
    accountsCodexLogin: vi.fn().mockImplementation(async (id: string) => ({ accountId: id, status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345', error: null, createdAt: 'x' })),
    accountsCodexLoginStatus: vi.fn().mockImplementation(async (id: string) => ({ accountId: id, status: id === 'cx-2' ? 'complete' : 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345', error: null, createdAt: 'x' })),
    accountsCodexLoginCancel: vi.fn().mockResolvedValue(undefined),
    claudeLoginCode: vi.fn().mockResolvedValue({ status: 'complete' }),
    // W3-G: most tests run in a folder that is not a repository, so there is no worktree row.
    getGitStatus: vi.fn().mockResolvedValue({ branch: null, files: [] }),
    createWorktree: vi.fn().mockResolvedValue({ path: '/proj/.claude/worktrees/thread', branch: 'dispatch/thread' }),
    sendStructuredMessage: vi.fn().mockResolvedValue(undefined),
  },
}));

/** The model is a searchable select (combobox → listbox); this opens it and picks by label. */
const pickModel = (label: string) => {
  fireEvent.click(screen.getByRole('combobox', { name: 'Model' }));
  fireEvent.click(screen.getByRole('option', { name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }));
};

/** The resume list folds behind "Or resume a recent … session"; this opens it once it has loaded. */
const openResume = async () => fireEvent.click(await screen.findByRole('button', { name: /resume a recent/i }));

beforeEach(() => {
  vi.clearAllMocks();
  useTabs.setState({ byProject: {}, loading: {} } as any);
  vi.spyOn(useTabs.getState(), 'loadTabs').mockResolvedValue(undefined as any);
});

const pickAccount = (label: RegExp) => {
  fireEvent.click(screen.getByRole('combobox', { name: 'Account' }));
  fireEvent.click(screen.getByRole('option', { name: label }));
};
const start = () => fireEvent.click(screen.getByRole('button', { name: /start new thread/i }));
const lastInput = () => (api.createTerminal as any).mock.calls[0][1];

describe('NewThreadModal', () => {
  it('opens on Claude Code + Pretty by default and creates a structured thread', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    expect(screen.getByRole('button', { name: 'Claude Code' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Pretty mode' })).toHaveAttribute('aria-pressed', 'true');
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    const input = lastInput();
    expect(input.type).toBe('claude-code');
    expect(input.config).toEqual({ transport: 'structured' });
  });

  it('has no name field and no title: the thread is named later, the panel is the picker', () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    expect(screen.queryByLabelText('Thread name')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('a saved defaultMode of cli for claude still wins over the pretty fallback', async () => {
    (api.getHarnessSettings as any).mockResolvedValueOnce({
      settings: { 'claude-code': { defaultMode: 'cli' } },
      opencodeKey: { secret: 'OPENROUTER_API_KEY', present: true },
      opencodeModels: [],
    });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'CLI mode' })).toHaveAttribute('aria-pressed', 'true'));
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    // CLI + Default model + no auto-archive → no config at all.
    expect(lastInput().config).toBeUndefined();
  });

  it('opens with the harness\'s saved auto-archive default switched on at its deadline', async () => {
    (api.getHarnessSettings as any).mockResolvedValueOnce({
      settings: { 'claude-code': { autoArchiveMs: 86_400_000 } },
      opencodeKey: { secret: 'OPENROUTER_API_KEY', present: true },
      opencodeModels: [],
    });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Auto-archive when idle' })).toHaveAttribute('aria-checked', 'true'));
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config).toMatchObject({ autoArchive: true, autoArchiveMs: 86_400_000 });
  });

  it('carries transport:structured when Pretty mode is chosen for Claude', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pretty mode' }));
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    const input = lastInput();
    expect(input.type).toBe('claude-code');
    expect(input.config.transport).toBe('structured');
  });

  it('maps a Claude model option to config.model (Opus → "opus")', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    pickModel('Opus');
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config.model).toBe('opus');
  });

  it('omits config.model when the Default option stays selected (transport only)', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    pickModel('Opus');
    pickModel('Default');
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config).toEqual({ transport: 'structured' });
  });

  it('selecting Codex resets to its own default mode (cli), not claude\'s pretty', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    expect(screen.getByRole('button', { name: 'CLI mode' })).toHaveAttribute('aria-pressed', 'true');
    pickModel('GPT-6.1 Sol');
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    const input = lastInput();
    expect(input.type).toBe('codex');
    expect(input.config).toEqual({ model: 'gpt-6.1-sol' });
  });

  it('lists the models the installed Codex offers, and names the model Default runs', async () => {
    vi.mocked(api.getHarnessSettings).mockResolvedValueOnce({
      settings: {}, opencodeKey: { secret: 'K', present: true }, opencodeModels: [],
      codexModels: [{ label: 'GPT-9.2 Nova', model: 'gpt-9.2-nova' }, { label: 'GPT-9 Dust', model: 'gpt-9-dust' }],
      codexDefaultModel: { model: 'gpt-9.2-nova', label: 'GPT-9.2 Nova' },
    });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    const combo = await screen.findByRole('combobox', { name: 'Model' });
    await waitFor(() => expect(combo).toHaveTextContent('Default (GPT-9.2 Nova)'));
    fireEvent.click(combo);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^Default \(GPT-9\.2 Nova\)/), expect.stringMatching(/^GPT-9\.2 Nova/), expect.stringMatching(/^GPT-9 Dust/),
    ]);
    fireEvent.click(screen.getAllByRole('option')[2]);
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config).toEqual({ model: 'gpt-9-dust' });
  });

  describe('auto-archive row', () => {
    it('is always visible, reads Off, and hides the duration control until switched on', () => {
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      const sw = screen.getByRole('switch', { name: 'Auto-archive when idle' });
      expect(sw).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByText('Off')).toBeInTheDocument();
      expect(screen.queryByLabelText('Duration')).not.toBeInTheDocument();
    });

    it('posts the policy alongside the transport when the switch is flipped (12 hours by default)', async () => {
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      fireEvent.click(screen.getByRole('switch', { name: 'Auto-archive when idle' }));
      expect(screen.getByRole('switch', { name: 'Auto-archive when idle' })).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByText('Not while working, queued, or waiting on you')).toBeInTheDocument();
      expect((screen.getByLabelText('Duration') as HTMLInputElement).value).toBe('12');
      expect(selectedText('Unit')).toBe('hrs');
      start();
      await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
      expect(lastInput().config).toEqual({ transport: 'structured', autoArchive: true, autoArchiveMs: 43_200_000 });
    });

    it('the whole row toggles: clicking the title flips it too', () => {
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      fireEvent.click(screen.getByText('Auto-archive when idle'));
      expect(screen.getByRole('switch', { name: 'Auto-archive when idle' })).toHaveAttribute('aria-checked', 'true');
    });

    it('stores the edited duration in ms (3 days)', async () => {
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      fireEvent.click(screen.getByRole('switch', { name: 'Auto-archive when idle' }));
      fireEvent.change(screen.getByLabelText('Duration'), { target: { value: '3' } });
      pickOption('Unit', 'days');
      start();
      await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
      expect(lastInput().config.autoArchiveMs).toBe(3 * 86_400_000);
    });
  });

  it('creates a plain shell for Terminal with no mode/model/resume, and says so', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    // Terminal is a peer card with no mode toggle, no model picker, no resume.
    expect(screen.queryByRole('button', { name: 'CLI mode' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Model')).not.toBeInTheDocument();
    expect(screen.getByText('Plain shell. No mode or model to choose.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: /resume a recent/i })).not.toBeInTheDocument());
    // Auto-archive still applies to a shell.
    expect(screen.getByRole('switch', { name: 'Auto-archive when idle' })).toBeInTheDocument();
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    const input = lastInput();
    expect(input.type).toBe('shell');
    expect(input.config).toBeUndefined();
  });

  it('offers Codex Pretty (Phase C enabled) and carries transport:structured when chosen', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    const pretty = screen.getByRole('button', { name: 'Pretty mode' });
    expect(pretty).not.toBeDisabled();
    expect(screen.queryByText('Coming soon')).not.toBeInTheDocument();
    fireEvent.click(pretty);
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    const input = lastInput();
    expect(input.type).toBe('codex');
    expect(input.config.transport).toBe('structured');
  });

  describe('resume disclosure', () => {
    it('folds the Claude Code list behind a header that names the harness and counts the sessions', async () => {
      (api.recentCcSessions as any).mockResolvedValue([
        { id: 'x1', preview: 'earlier chat', mtime: Date.now(), messageCount: 3, truncated: false },
        { id: 'x2', preview: 'another chat', mtime: Date.now(), messageCount: 1, truncated: true },
      ]);
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      const header = await screen.findByRole('button', { name: /resume a recent Claude Code session/i });
      expect(header).toHaveAttribute('aria-expanded', 'false');
      expect(within(header).getByText('2')).toBeInTheDocument();
      // Collapsed by default: the rows are not in the document yet.
      expect(screen.queryByText('earlier chat')).not.toBeInTheDocument();
      fireEvent.click(header);
      expect(header).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText('earlier chat')).toBeInTheDocument();
      expect(screen.getByText('another chat')).toBeInTheDocument();
      expect(api.recentCodexSessions).not.toHaveBeenCalled();
    });

    it('hides the disclosure entirely when there is nothing to resume', async () => {
      // clearAllMocks keeps implementations, so an earlier test's list must be reset here.
      (api.recentCcSessions as any).mockResolvedValue([]);
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      await waitFor(() => expect(api.recentCcSessions).toHaveBeenCalled());
      await waitFor(() => expect(screen.queryByRole('button', { name: /resume a recent/i })).not.toBeInTheDocument());
    });

    it('offers Codex sessions, fetched from recentCodexSessions', async () => {
      (api.recentCodexSessions as any).mockResolvedValue([
        { id: 'codex-1', preview: 'earlier codex session', mtime: Date.now(), messageCount: 5, truncated: false },
      ]);
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
      await openResume();
      // The codex preview text can only come from the codex endpoint's mock.
      expect(screen.getByText('earlier codex session')).toBeInTheDocument();
      expect(api.recentCodexSessions).toHaveBeenCalledWith('s1');
    });

    it('creates a resumed codex thread with the chosen session id as externalId', async () => {
      (api.recentCodexSessions as any).mockResolvedValue([
        { id: 'codex-1', preview: 'earlier codex session', mtime: Date.now(), messageCount: 5, truncated: false },
      ]);
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
      await openResume();
      fireEvent.click(screen.getByText('earlier codex session'));
      await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
      const input = lastInput();
      expect(input.type).toBe('codex');
      expect(input.externalId).toBe('codex-1');
    });

    it('clears the stale list and re-folds when switching harness, then refetches from the new endpoint', async () => {
      (api.recentCcSessions as any).mockResolvedValue([
        { id: 'x1', preview: 'earlier chat', mtime: Date.now(), messageCount: 3, truncated: false },
      ]);
      (api.recentCodexSessions as any).mockResolvedValue([
        { id: 'codex-1', preview: 'earlier codex session', mtime: Date.now(), messageCount: 5, truncated: false },
      ]);
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      await openResume();
      expect(screen.getByText('earlier chat')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
      await waitFor(() => expect(screen.queryByText('earlier chat')).not.toBeInTheDocument());
      const header = await screen.findByRole('button', { name: /resume a recent Codex session/i });
      expect(header).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(header);
      expect(screen.getByText('earlier codex session')).toBeInTheDocument();
    });
  });

  it('resets the model to Default when the harness changes', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    pickModel('Opus');
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    // Codex's Default is selected; a stale 'opus' must not survive the switch.
    fireEvent.click(screen.getByRole('button', { name: 'Codex' })); // re-affirm codex
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config).toBeUndefined();
  });

  it('closes on Escape', () => {
    const onClose = vi.fn();
    render(<NewThreadModal sessionId="s1" onClose={onClose} onCreated={() => {}} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});

describe('NewThreadModal — mobile sheet', () => {
  const desktopWidth = window.innerWidth;
  beforeEach(() => { Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true, writable: true }); });
  afterEach(() => { Object.defineProperty(window, 'innerWidth', { value: desktopWidth, configurable: true, writable: true }); });

  it('renders as a bottom sheet with a drag handle and the same harness choices', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    expect(screen.getByTestId('sheet-handle')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Claude Code' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().type).toBe('grok');
  });

  it('puts the duration control on its own line under the switch', () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    expect(screen.queryByText('Archive after')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-archive when idle' }));
    expect(screen.getByText('Archive after')).toBeInTheDocument();
    expect((screen.getByLabelText('Duration') as HTMLInputElement).value).toBe('12');
  });
});

describe('NewThreadModal — OpenCode', () => {
  it('lists the models from the harness settings, preselects the first, and sends its id', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));
    const combo = await screen.findByRole('combobox', { name: 'Model' });
    await waitFor(() => expect(combo).toHaveTextContent('Claude Opus'));
    fireEvent.click(combo);
    const opts = screen.getAllByRole('option');
    expect(opts.map((o) => o.textContent)).toEqual(['Claude Opus~anthropic/claude-opus-latest', 'Kimi~moonshotai/kimi-latest']);
    fireEvent.click(opts[1]);
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().type).toBe('opencode');
    expect(lastInput().config).toEqual({ transport: 'structured', model: 'openrouter/~moonshotai/kimi-latest' });
  });

  it('the picker is searchable: typing narrows the list by label or id', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));
    const combo = await screen.findByRole('combobox', { name: 'Model' });
    await waitFor(() => expect(combo).not.toBeDisabled());
    fireEvent.click(combo);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search model' }), { target: { value: 'moonshot' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option', { name: /Kimi/ })).toBeInTheDocument();
  });

  it('honours a saved OpenCode default model when it is still in the list', async () => {
    (api.getHarnessSettings as any).mockResolvedValueOnce({
      settings: { opencode: { defaultModel: 'openrouter/~moonshotai/kimi-latest' } },
      opencodeKey: { secret: 'OPENROUTER_API_KEY', present: true },
      opencodeModels: [
        { label: 'Claude Opus', model: 'openrouter/~anthropic/claude-opus-latest' },
        { label: 'Kimi', model: 'openrouter/~moonshotai/kimi-latest' },
      ],
    });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await waitFor(() => expect(api.getHarnessSettings).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('Kimi'));
  });
});

describe('NewThreadModal — Grok', () => {
  it('offers Grok as a fourth harness and creates a grok thread', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().type).toBe('grok');
  });

  it('Grok is Pretty-only: CLI is disabled and Pretty reads as active without a pick', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    expect(screen.getByRole('button', { name: 'CLI mode' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Pretty mode' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Pretty mode' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('sends transport:structured for a Grok thread WITHOUT the user picking a mode', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config.transport).toBe('structured');
  });

  it('maps the Grok model option to its real id', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    pickModel('Grok 4.5');
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config.model).toBe('grok-4.5');
  });

  it('offers no resume list for Grok — no session id is captured yet', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /resume a recent/i })).not.toBeInTheDocument());
  });
});

describe('NewThreadModal — uninstalled CLIs', () => {
  const notInstalled = (name: string) => ({
    name, installed: false, signedIn: false,
  });

  it('marks a missing CLI Install on its card, but still lets you select it', async () => {
    (api.recheckProviders as any).mockResolvedValue([
      { name: 'claude', installed: true, signedIn: true },
      { name: 'codex', installed: true, signedIn: true },
      notInstalled('grok'),
    ]);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);

    const grok = await screen.findByRole('button', { name: 'Grok Install' });
    await waitFor(() => expect(grok).toHaveTextContent('Install'));
    expect(grok).not.toBeDisabled();
    fireEvent.click(grok);
    expect(grok).toHaveAttribute('aria-pressed', 'true');
  });

  it('replaces the options with the install prompt when you select a missing CLI', async () => {
    (api.recheckProviders as any).mockResolvedValue([
      { name: 'claude', installed: true, signedIn: true },
      { name: 'codex', installed: true, signedIn: true },
      notInstalled('grok'),
    ]);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Grok Install' }));

    expect(await screen.findByText(/Grok isn't installed/)).toBeInTheDocument();
    // No point offering any of these for something that cannot run.
    expect(screen.queryByRole('button', { name: /start new thread/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Model')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'CLI mode' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    // The command is shown so you can run it yourself instead. Its card loads lazily, so wait for it.
    expect(await screen.findByText('curl -fsSL https://x.ai/cli/install.sh | bash')).toBeInTheDocument();
  });

  it('shows the normal options again as soon as you pick an installed harness', async () => {
    (api.recheckProviders as any).mockResolvedValue([
      { name: 'claude', installed: true, signedIn: true },
      { name: 'codex', installed: true, signedIn: true },
      notInstalled('grok'),
    ]);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Grok Install' }));
    expect(await screen.findByText(/Grok isn't installed/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    expect(screen.queryByText(/isn't installed/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /start new thread/i })).toBeInTheDocument();
  });

  it('applies the same rule to Claude Code and Codex, not just Grok', async () => {
    (api.recheckProviders as any).mockResolvedValue([
      notInstalled('claude'), notInstalled('codex'),
      { name: 'grok', installed: true, signedIn: true },
    ]);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Claude Code Install' })).toHaveTextContent('Install'));
    expect(screen.getByRole('button', { name: 'Codex Install' })).toHaveTextContent('Install');
    // Terminal has no CLI behind it, so it is never marked.
    expect(screen.getByRole('button', { name: 'Terminal' })).not.toHaveTextContent('Install');
    // Claude is selected by default and missing, so the prompt names Claude Code.
    expect(await screen.findByText(/Claude Code isn't installed/)).toBeInTheDocument();
  });

  it('marks nothing while the probe is still in flight', () => {
    (api.recheckProviders as any).mockReturnValue(new Promise(() => {}));
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    expect(screen.getByRole('button', { name: 'Grok' })).not.toHaveTextContent('Install');
    expect(screen.getByRole('button', { name: /start new thread/i })).toBeInTheDocument();
  });

  it('installs a missing CLI in place, then restores the options', async () => {
    (api.recheckProviders as any).mockResolvedValue([
      { name: 'claude', installed: true, signedIn: true },
      { name: 'codex', installed: true, signedIn: true },
      notInstalled('grok'),
    ]);
    (api.installProvider as any).mockResolvedValue({
      ok: true, output: 'Grok 1.0.3 installed',
      status: { name: 'grok', installed: true, signedIn: false },
      loginCommand: 'grok login',
    });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Grok Install' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Grok' }));
    await waitFor(() => expect(api.installProvider).toHaveBeenCalledWith('grok'));
    // Installing never signs you in, so the install step hands straight over to sign-in
    // rather than to options for a thread that would stop at a login screen.
    await waitFor(() => expect(screen.getByText(/Grok isn't signed in/)).toBeInTheDocument());
    expect(screen.queryByText(/isn't installed/)).not.toBeInTheDocument();
  });

  it('surfaces an install failure instead of silently doing nothing', async () => {
    (api.recheckProviders as any).mockResolvedValue([
      { name: 'claude', installed: true, signedIn: true },
      { name: 'codex', installed: true, signedIn: true },
      notInstalled('grok'),
    ]);
    (api.installProvider as any).mockResolvedValue({
      ok: false, output: 'curl: (6) Could not resolve host: x.ai',
      status: { name: 'grok', installed: false, signedIn: false },
      loginCommand: 'grok login',
    });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Grok Install' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Grok' }));
    expect(await screen.findByText(/Could not resolve host/)).toBeInTheDocument();
    // Still not installed, so the prompt stays put.
    expect(screen.getByText(/Grok isn't installed/)).toBeInTheDocument();
  });

  it('offers to sign you in when the CLI is installed but signed out', async () => {
    (api.recheckProviders as any).mockResolvedValue([
      { name: 'claude', installed: true, signedIn: true },
      { name: 'codex', installed: true, signedIn: true },
      { name: 'grok', installed: true, signedIn: false },
    ]);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Grok' }));
    expect(await screen.findByText(/Grok isn't signed in/)).toBeInTheDocument();
    // The plain login command, not the bare TUI that dead-ends on a phone.
    expect(screen.getByText('grok login')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /start new thread/i })).not.toBeInTheDocument();
  });

  it('opens a sign-in thread that runs the login command', async () => {
    (api.recheckProviders as any).mockResolvedValue([
      { name: 'claude', installed: true, signedIn: true },
      { name: 'codex', installed: true, signedIn: true },
      { name: 'grok', installed: true, signedIn: false },
    ]);
    const onCreated = vi.fn();
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={onCreated} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Grok' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Grok' }));

    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    const input = lastInput();
    expect(input.type).toBe('shell');
    expect(input.label).toBe('Sign in — Grok');
    // config.signIn both makes the daemon run `grok login` directly and marks the one
    // thread whose output Dispatch reads for a sign-in URL.
    expect(input.config).toEqual({ signIn: 'grok' });
    expect(onCreated).toHaveBeenCalled();
  });

  it('treats an unknown sign-in state as fine, not as signed out', async () => {
    // 'unknown' means the credential may live somewhere we cannot see. Blocking on it would
    // wrongly stop Claude and Codex threads from starting at all.
    (api.recheckProviders as any).mockResolvedValue([
      { name: 'claude', installed: true, signedIn: 'unknown' },
      { name: 'codex', installed: true, signedIn: true },
      { name: 'grok', installed: true, signedIn: true },
    ]);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /start new thread/i })).toBeInTheDocument());
    expect(screen.queryByText(/isn't signed in/)).not.toBeInTheDocument();
  });
});

/**
 * Accounts (multi-account spec 2026-11-06): the Account row offers every signed-in account AND
 * "Add account…", so a second login is one pick away from the thread that needs it.
 */
describe('NewThreadModal accounts', () => {
  const cliOnly = { claude: [{ id: 'cli', label: 'CLI login', isCli: true, addedAt: null }], codex: [{ id: 'cli', label: 'CLI login', isCli: true, addedAt: null }], defaults: { claude: 'cli', codex: 'cli' } };

  // Review of #189: the machine's own Claude login gates a thread only when the thread will run on
  // it. An install whose default is a saved sign-in has a working account and no machine login.
  it('a thread on a saved sign-in is not gated by a signed-out machine login; a thread on the CLI login is', async () => {
    const withSaved = (def: string) => ({ ...cliOnly, claude: [...cliOnly.claude, { id: 'acc-2', label: 'Work', isCli: false, kind: 'saved', addedAt: '2026-11-06' }], defaults: { claude: def, codex: 'cli' } });
    const signedOut = [{ name: 'claude', installed: true, signedIn: false }, { name: 'codex', installed: true, signedIn: true }];
    const allSignedIn = [{ name: 'claude', installed: true, signedIn: true }, { name: 'codex', installed: true, signedIn: true }, { name: 'grok', installed: true, signedIn: true }, { name: 'opencode', installed: true, signedIn: true }];
    (api.recheckProviders as any).mockResolvedValue(signedOut);
    try {
    (api.getAccounts as any).mockResolvedValueOnce(withSaved('acc-2'));
    const first = render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByRole('combobox', { name: 'Account' })).toHaveTextContent('Work');
    expect(screen.queryByText(/isn't signed in/)).toBeNull();
    expect(screen.getByRole('button', { name: /start new thread/i })).toBeInTheDocument();
    first.unmount();
    // Review round 2: the daemon says the default account (the saved sign-in) is signed in, and the
    // machine login is not. A thread that the person puts on the CLI login must be gated: it does
    // not borrow the answer of the default account.
    (api.recheckProviders as any).mockResolvedValue([{ name: 'claude', installed: true, signedIn: true, machineSignedIn: false }, { name: 'codex', installed: true, signedIn: true }]);
    (api.getAccounts as any).mockResolvedValueOnce(withSaved('acc-2'));
    const second = render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByRole('combobox', { name: 'Account' })).toHaveTextContent('Work');
    expect(screen.getByRole('button', { name: /start new thread/i })).toBeInTheDocument();
    pickAccount(/CLI login/);
    expect(await screen.findByText(/isn't signed in/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /start new thread/i })).toBeNull();
    second.unmount();
    (api.recheckProviders as any).mockResolvedValue(signedOut);
    // The default is the CLI login and the machine login is signed out: the gate is right.
    (api.getAccounts as any).mockResolvedValueOnce(withSaved('cli'));
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByText(/isn't signed in/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /start new thread/i })).toBeNull();
    } finally { (api.recheckProviders as any).mockResolvedValue(allSignedIn); }
  });

  // The same rule for every harness with saved sign-ins (core `features.accounts`), not only Claude:
  // an added Codex account has its own login, so the machine's Codex login does not gate it.
  it('a Codex thread on a saved account is not gated by a signed-out machine Codex login', async () => {
    const work = { id: 'cx-2', label: 'Work', isCli: false, addedAt: '2026-11-07', signedIn: true };
    (api.recheckProviders as any).mockResolvedValue([{ name: 'claude', installed: true, signedIn: true }, { name: 'codex', installed: true, signedIn: false }]);
    try {
      (api.getAccounts as any).mockResolvedValue({ ...cliOnly, codex: [...cliOnly.codex, work], defaults: { claude: 'cli', codex: 'cx-2' } });
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
      expect(await screen.findByRole('combobox', { name: 'Account' })).toHaveTextContent('Work');
      expect(screen.queryByText(/isn't signed in/)).toBeNull();
      pickAccount(/CLI login/);
      expect(await screen.findByText(/isn't signed in/)).toBeInTheDocument();
    } finally {
      (api.recheckProviders as any).mockResolvedValue([{ name: 'claude', installed: true, signedIn: true }, { name: 'codex', installed: true, signedIn: true }, { name: 'grok', installed: true, signedIn: true }, { name: 'opencode', installed: true, signedIn: true }]);
    }
  });

  it('shows the Account row with only the CLI login, and offers Add account…', async () => {
    (api.getAccounts as any).mockResolvedValueOnce(cliOnly);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    const combo = await screen.findByRole('combobox', { name: 'Account' });
    expect(combo).toHaveTextContent('CLI login');
    fireEvent.click(combo);
    expect(screen.getByRole('option', { name: /Add account/ })).toBeInTheDocument();
  });

  it('adds a Claude account inline: the login finishes, the new account is picked, and the thread pins it', async () => {
    (api.getAccounts as any)
      .mockResolvedValueOnce(cliOnly)
      .mockResolvedValueOnce({ ...cliOnly, claude: [...cliOnly.claude, { id: 'acc-2', label: 'Work', email: 'w@x.y', isCli: false, addedAt: '2026-11-06' }] });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/Add account/);
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Work' } });
    fireEvent.click(screen.getByRole('button', { name: /Log in to the new Claude account/ }));
    await waitFor(() => expect(api.accountsClaudeLogin).toHaveBeenCalledWith('Work'));
    fireEvent.change(await screen.findByLabelText('Login code'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit code/ }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Account' })).toHaveTextContent('Work'));
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config.accountId).toBe('acc-2');
  });

  it('adds a Codex account inline with the device code: once signed in, the new account is picked and the thread pins it', async () => {
    codexLoginTiming.pollMs = 10;
    const work = { id: 'cx-2', label: 'Work', isCli: false, addedAt: '2026-11-07', signedIn: true };
    (api.getAccounts as any)
      .mockResolvedValueOnce(cliOnly)
      .mockResolvedValue({ ...cliOnly, codex: [...cliOnly.codex, work] });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/Add account/);
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Work' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(api.accountsAddCodex).toHaveBeenCalledWith('Work'));
    await waitFor(() => expect(api.accountsCodexLogin).toHaveBeenCalledWith('cx-2'));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Account' })).toHaveTextContent('Work'));
    expect(api.createTerminal).not.toHaveBeenCalled(); // no sign-in thread
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config.accountId).toBe('cx-2');
    codexLoginTiming.pollMs = 2000;
  });

  it('Grok on an older daemon (no grok list) has no Account row', async () => {
    (api.getAccounts as any).mockResolvedValue(cliOnly);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await screen.findByRole('combobox', { name: 'Account' });
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Account' })).toBeNull());
  });

  it('Grok with a list that is not addable shows the CLI login and no "Add account…"', async () => {
    (api.getAccounts as any).mockResolvedValue({ ...cliOnly, grok: [{ id: 'cli', label: 'CLI login', isCli: true, addedAt: null }], defaults: { ...cliOnly.defaults, grok: 'cli' }, addable: ['claude', 'codex'] });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await screen.findByRole('combobox', { name: 'Account' });
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    fireEvent.click(await screen.findByRole('combobox', { name: 'Account' }));
    expect(screen.getByRole('option', { name: /CLI login/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Add account/ })).toBeNull();
  });

  // Plan 2026-12-08 Task 10: a Grok account signs in with the "Sign in — Grok" thread of that account.
  const grokCli = { id: 'cli', label: 'CLI login', isCli: true, addedAt: null };
  const withGrok = (extra: object[] = []) => ({ ...cliOnly, grok: [grokCli, ...extra], defaults: { ...cliOnly.defaults, grok: 'cli' }, addable: ['claude', 'codex', 'grok'] });

  it('adds a Grok account: the row is made, then the sign-in thread of that account opens', async () => {
    (api.getAccounts as any).mockResolvedValueOnce(withGrok()).mockResolvedValue(withGrok([{ id: 'g2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: false }]));
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(<NewThreadModal sessionId="s1" onClose={onClose} onCreated={onCreated} />);
    await screen.findByRole('combobox', { name: 'Account' });
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/Add account/);
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(api.accountsAdd).toHaveBeenCalledWith('grok', 'Second'));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalledWith('s1', { type: 'shell', label: 'Sign in — Grok (Second)', config: { signIn: 'grok', accountId: 'g2' } }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('t-new', 's1'));
    expect(api.accountsAddCodex).not.toHaveBeenCalled();
  });

  // Review A3 (4.22.0): the shared account list (thread menu, signed-out card) loads again after an add.
  it('adding a Grok account loads the shared account list again', async () => {
    useAccounts.setState({ view: withGrok() as any, loading: false });
    (api.getAccounts as any).mockResolvedValueOnce(withGrok()).mockResolvedValue(withGrok([{ id: 'g2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: false }]));
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await screen.findByRole('combobox', { name: 'Account' });
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/Add account/);
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(useAccounts.getState().view?.grok?.map((a) => a.id)).toEqual(['cli', 'g2']));
  });

  it('a picked Grok account that is not signed in offers its sign-in thread', async () => {
    (api.getAccounts as any).mockResolvedValue(withGrok([{ id: 'g2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: false }]));
    const onCreated = vi.fn();
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={onCreated} />);
    await screen.findByRole('combobox', { name: 'Account' });
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/^Second/);
    const panel = await screen.findByTestId('account-signin');
    fireEvent.click(within(panel).getByRole('button', { name: 'Sign in to Second' }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalledWith('s1', { type: 'shell', label: 'Sign in — Grok (Second)', config: { signIn: 'grok', accountId: 'g2' } }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('t-new', 's1'));
  });

  it('a picked Grok account that is signed in shows no sign-in panel', async () => {
    (api.getAccounts as any).mockResolvedValue(withGrok([{ id: 'g2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: true }]));
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await screen.findByRole('combobox', { name: 'Account' });
    fireEvent.click(screen.getByRole('button', { name: 'Grok' }));
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/^Second/);
    expect(screen.queryByTestId('account-signin')).toBeNull();
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput()).toMatchObject({ type: 'grok', config: { accountId: 'g2' } });
  });

  it('a picked Codex account with no login offers Sign in again in place', async () => {
    const lost = { id: 'cx-3', label: 'Old', isCli: false, addedAt: '2026-11-07', signedIn: false };
    (api.getAccounts as any).mockResolvedValue({ ...cliOnly, codex: [...cliOnly.codex, lost] });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/^Old/);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again to Old' }));
    await waitFor(() => expect(api.accountsCodexLogin).toHaveBeenCalledWith('cx-3'));
    expect(await screen.findByText('ABCD-12345')).toBeInTheDocument();
  });
});

/** Usage in the Account menu (spec 2026-12-08, section 5.5). */
// Codex Pretty threads share one process, which runs on the CLI login (v3.21.0): an added account is for CLI mode only.
describe('NewThreadModal: a Codex account and Pretty', () => {
  const cli = { id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null };
  const work = { id: 'cx-2', label: 'Work', isCli: false, addedAt: '2026-11-07', signedIn: true };
  const accountsWith = (codexDefault: string) => ({ claude: [cli], codex: [cli, work], defaults: { claude: 'cli', codex: codexDefault } });
  const prettySaved = { settings: { codex: { defaultMode: 'pretty' } }, catalog: {}, opencodeKey: { secret: 'OPENROUTER_API_KEY', present: true } };
  let settingsBefore: any;
  const openCodex = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Codex' }));
    await screen.findByRole('combobox', { name: 'Account' });
  };
  beforeEach(() => {
    (api.getAccounts as any).mockResolvedValue(accountsWith('cli'));
    settingsBefore = (api.getHarnessSettings as any).getMockImplementation();
    (api.getHarnessSettings as any).mockResolvedValue(prettySaved);
  });
  afterEach(() => {
    (api.getHarnessSettings as any).mockImplementation(settingsBefore);
    (api.getAccounts as any).mockRejectedValue(new Error('no accounts route'));
  });

  it('saved default Pretty + an added account: the thread starts in CLI mode on that account, and the window says so', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await openCodex();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pretty mode' })).toHaveAttribute('aria-pressed', 'true'));
    pickAccount(/Work/);
    expect(screen.getByRole('button', { name: 'Pretty mode' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'CLI mode' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Codex Pretty runs on the CLI login only/)).toBeInTheDocument();
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config).toEqual({ accountId: 'cx-2' });
  });

  it('Pretty picked by hand, then an added account: the same; back on the CLI login it is Pretty again', async () => {
    (api.getHarnessSettings as any).mockResolvedValue({ ...prettySaved, settings: {} });
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await openCodex();
    fireEvent.click(screen.getByRole('button', { name: 'Pretty mode' }));
    pickAccount(/Work/);
    expect(screen.getByRole('button', { name: 'CLI mode' })).toHaveAttribute('aria-pressed', 'true');
    pickAccount(/CLI login/);
    expect(screen.getByRole('button', { name: 'Pretty mode' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText(/Codex Pretty runs on the CLI login only/)).toBeNull();
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config).toEqual({ transport: 'structured', accountId: 'cli' });
  });

  it('the resume list is the CLI login\'s, so an added account does not offer it', async () => {
    (api.recentCodexSessions as any).mockResolvedValue([{ id: 'x1', preview: 'earlier chat', mtime: Date.now(), messageCount: 3, truncated: false }]);
    try {
      render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
      await openCodex();
      expect(await screen.findByRole('button', { name: /resume a recent Codex session/i })).toBeInTheDocument();
      pickAccount(/Work/);
      expect(screen.queryByRole('button', { name: /resume a recent/i })).toBeNull();
    } finally { (api.recentCodexSessions as any).mockResolvedValue([]); }
  });

  it('an added account as the default: the thread starts in CLI mode on it', async () => {
    (api.getAccounts as any).mockResolvedValue(accountsWith('cx-2'));
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await openCodex();
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config).toEqual({ accountId: 'cx-2' });
  });

  it('a handoff runs Pretty, so it takes the CLI login and pins it, also when the default is an added account', async () => {
    (api.getAccounts as any).mockResolvedValue(accountsWith('cx-2'));
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} handoff={{ id: 'src', sessionId: 's1', type: 'claude-code', label: 'Source', config: {} } as any} />);
    await openCodex();
    expect(screen.getByRole('combobox', { name: 'Account' })).toHaveTextContent('CLI login');
    fireEvent.click(screen.getByRole('button', { name: 'Hand off to Codex' }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(lastInput().config).toMatchObject({ transport: 'structured', accountId: 'cli' });
  });
});

describe('NewThreadModal account usage', () => {
  const NOW = Date.now(), H = 3_600_000;
  const cli = { id: 'cli', label: 'CLI login', isCli: true, addedAt: null };
  const view = {
    claude: [cli, { id: 'acc-2', label: 'Work', isCli: false, kind: 'saved', addedAt: '2026-11-06' }],
    codex: [cli, { id: 'cx-1', label: 'Biz', isCli: false, kind: 'folder', addedAt: '2026-11-07', signedIn: false }],
    defaults: { claude: 'cli', codex: 'cli' },
  };
  const summary = {
    warnPercent: 80, paused: [],
    providers: [
      { provider: 'claude-code', accountId: 'cli', asOf: NOW, windows: { five_hour: { usedPercent: 41, resetsAt: NOW + 5 * H }, seven_day: { usedPercent: 59, resetsAt: NOW + 48 * H } } },
      { provider: 'claude-code', accountId: 'acc-2', asOf: NOW - 2 * H, windows: { seven_day: { usedPercent: 96, resetsAt: NOW + 48 * H } } },
    ],
  };
  const openAccounts = async () => fireEvent.click(await screen.findByRole('combobox', { name: 'Account' }));

  beforeEach(() => {
    useUsageLimits.setState({ summary: null, rev: 0, epoch: null, retired: [], refreshedAt: {} } as any);
    (api.getAccounts as any).mockResolvedValue(view);
    useUsageLimits.setState({ summary: summary as any });
  });
  afterEach(() => { (api.getAccounts as any).mockRejectedValue(new Error('no accounts route')); });

  // Final review W1 (4.22.0): the closed control shows the short form; the full text is its tooltip.
  it('the closed Account menu shows the short usage of the picked account, and the full text as its tooltip', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    const combo = await screen.findByRole('combobox', { name: 'Account' });
    expect(within(combo).getByTestId('trigger-meta')).toHaveTextContent(/^wk 59%$/);
    expect(combo).toHaveAttribute('title', '5h 41% · wk 59%');
    expect(combo).toHaveAccessibleDescription(/, 5h 41% · wk 59%$/);
    await openAccounts();
    expect(within(screen.getByRole('option', { name: /Work/ })).getByTestId('option-meta')).toHaveTextContent('wk 96% · 2 h ago');
  });

  it('an old figure ends with its age and a figure at 95% is red', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await openAccounts();
    const m = within(screen.getByRole('option', { name: /Work/ })).getByTestId('option-meta');
    expect(m).toHaveTextContent('wk 96% · 2 h ago');
    expect(m.style.color).toBe('var(--color-status-red)');
  });

  it('Codex: an account that is not signed in says "sign in"; an account with no figure has no text', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await screen.findByRole('combobox', { name: 'Account' });
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    await openAccounts();
    expect(within(screen.getByRole('option', { name: /Biz/ })).getByTestId('option-meta')).toHaveTextContent('sign in');
    expect(within(screen.getByRole('option', { name: /CLI login/ })).queryByTestId('option-meta')).toBeNull();
  });

  it('asks for a refresh of the picked harness, one time for each harness', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await waitFor(() => expect(api.refreshUsage).toHaveBeenCalledWith('claude-code'));
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    await waitFor(() => expect(api.refreshUsage).toHaveBeenCalledWith('codex'));
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code' }));
    await screen.findByRole('combobox', { name: 'Account' });
    expect(api.refreshUsage).toHaveBeenCalledTimes(2);
  });

  it('the text changes in place when a usage-limits event arrives', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    const combo = await screen.findByRole('combobox', { name: 'Account' });
    act(() => useUsageLimits.getState().applyEvent({ type: 'usage-limits', warnPercent: 80, paused: [],
      providers: [{ provider: 'claude-code', accountId: 'cli', asOf: NOW, windows: { five_hour: { usedPercent: 50, resetsAt: NOW + 5 * H } } }] } as any));
    expect(within(combo).getByTestId('trigger-meta')).toHaveTextContent('5h 50%');
  });
});

describe('NewThreadModal worktree option (W3-G)', () => {
  const inRepo = () => (api.getGitStatus as any).mockResolvedValue({ branch: 'main', files: [] });
  afterEach(() => { (api.getGitStatus as any).mockResolvedValue({ branch: null, files: [] }); (api.recentCcSessions as any).mockResolvedValue([]); });

  it('with the worktree option on, the create call carries the worktree path', async () => {
    inRepo();
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    const sw = await screen.findByRole('switch', { name: 'Run in a new worktree' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(sw);
    expect(sw).toHaveAttribute('aria-checked', 'true');
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(api.createWorktree).toHaveBeenCalledWith('s1', {});
    expect(lastInput().workingDir).toBe('/proj/.claude/worktrees/thread');
  });

  it('with the option off (the default), no worktree is made and no directory is sent', async () => {
    inRepo();
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await screen.findByRole('switch', { name: 'Run in a new worktree' });
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(api.createWorktree).not.toHaveBeenCalled();
    expect(lastInput().workingDir).toBeUndefined();
  });

  it('a project that is not a git repository has no worktree row', async () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    await waitFor(() => expect(api.getGitStatus).toHaveBeenCalledWith('s1'));
    expect(screen.queryByRole('switch', { name: 'Run in a new worktree' })).not.toBeInTheDocument();
  });

  it('when the worktree cannot be made, no thread starts and the reason shows', async () => {
    inRepo();
    (api.createWorktree as any).mockRejectedValueOnce(new Error('POST /api/sessions/s1/worktrees failed: 400 — This repository has no commit yet.'));
    const onClose = vi.fn();
    render(<NewThreadModal sessionId="s1" onClose={onClose} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Run in a new worktree' }));
    start();
    expect(await screen.findByText(/no commit yet/i)).toBeInTheDocument();
    expect(api.createTerminal).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a split into several threads gives each thread its own worktree', async () => {
    inRepo();
    (api.createWorktree as any)
      .mockResolvedValueOnce({ path: '/proj/.claude/worktrees/thread', branch: 'dispatch/thread' })
      .mockResolvedValueOnce({ path: '/proj/.claude/worktrees/thread-2', branch: 'dispatch/thread-2' });
    render(<NewThreadModal sessionId="s1" prompts={['one', 'two']} onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Run in a new worktree' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start 2 threads' }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalledTimes(2));
    expect((api.createTerminal as any).mock.calls.map((c: any) => c[1].workingDir)).toEqual(['/proj/.claude/worktrees/thread', '/proj/.claude/worktrees/thread-2']);
  });

  it('resuming a session does not use a worktree: the session belongs to its own directory', async () => {
    inRepo();
    (api.recentCcSessions as any).mockResolvedValue([{ id: 'cc-1', preview: 'Earlier work', mtime: Date.now(), messageCount: 3, truncated: false }]);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Run in a new worktree' }));
    await openResume();
    fireEvent.click(await screen.findByText(/Earlier work/));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect(api.createWorktree).not.toHaveBeenCalled();
    expect(lastInput().workingDir).toBeUndefined();
    expect(lastInput().externalId).toBe('cc-1');
  });
});

// Owner, 2026-11-20: "+ on the thread list ... the normal thread add modal but also pick project".
describe('NewThreadModal with a project picker', () => {
  beforeEach(async () => {
    const { useProjects } = await import('../../stores/projects');
    useProjects.setState({ sessions: [{ id: 's1', name: 'Alpha' }, { id: 's2', name: 'Beta' }] as never });
  });

  it('shows a Project picker on the chosen project, and creates the thread in the project picked', async () => {
    const created = vi.fn();
    render(<NewThreadModal sessionId="s1" pickProject onClose={() => {}} onCreated={created} />);
    expect(selectedText('Project')).toContain('Alpha');
    // A settings row like Mode, Account and Model (owner, 2026-11-20): the label left, the dropdown right.
    const label = screen.getByText('Project', { selector: 'span' });
    // Below the tool picker (owner, 2026-11-20: "maybe put project below the provider list").
    const tool = screen.getByRole('button', { name: 'Claude Code' });
    expect(tool.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(label.parentElement!.contains(screen.getByRole('combobox', { name: 'Project' }))).toBe(true);
    pickOption('Project', 'Beta');
    start();
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect((api.createTerminal as any).mock.calls.at(-1)[0]).toBe('s2');
    await waitFor(() => expect(created).toHaveBeenCalledWith('t-new', 's2'));
  });

  it('has no Project picker without the option', () => {
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull();
  });
});

describe('NewThreadModal: Antigravity installs and signs in like the other harnesses', () => {
  const idle = { state: 'idle', step: null, percent: null, version: null, error: null };
  const others = [{ name: 'claude', installed: true, signedIn: true }, { name: 'codex', installed: true, signedIn: true }, { name: 'grok', installed: false, signedIn: false }];
  const agy = (installed: boolean, signedIn: boolean) => ({ name: 'agy', installed, signedIn, ...(installed ? { version: '1.5.18' } : {}) });
  const open = async (status: ReturnType<typeof agy>) => {
    (api.recheckProviders as any).mockResolvedValue([...others, status]);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: status.installed ? 'Antigravity' : 'Antigravity Install' }));
  };
  const noStart = () => expect(screen.queryByRole('button', { name: /start new thread/i })).not.toBeInTheDocument();
  beforeEach(() => {
    (api.installProgress as any).mockResolvedValue(idle);
    (api.cliSignInStatus as any).mockResolvedValue({ session: null });
  });

  it('not installed: the same card and words as another harness, with an Install button', async () => {
    await open(agy(false, false));
    expect(screen.getByText(/Antigravity isn't installed/)).toBeInTheDocument();
    expect(screen.getByText(/Dispatch can install it here/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Install Antigravity' })).toBeEnabled();
    noStart();
    fireEvent.click(screen.getByRole('button', { name: 'Grok Install' }));
    expect(await screen.findByText(/Grok isn't installed/)).toBeInTheDocument();
    expect(screen.getByText(/Dispatch can install it here/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install Grok' })).toBeEnabled();
  });

  it('not installed: no project field; it comes back after the install', async () => {
    (api.installProvider as any).mockResolvedValue({ ok: true, output: '', status: agy(true, false), loginCommand: 'agy' });
    (api.recheckProviders as any).mockResolvedValue([...others, agy(false, false)]);
    render(<NewThreadModal sessionId="s1" pickProject onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity Install' }));
    expect(screen.queryByRole('combobox', { name: 'Project' })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Install Antigravity' }));
    expect(await screen.findByText(/Antigravity isn't signed in/)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Project' })).toBeInTheDocument();
  });

  it('installing: the button is busy and nothing can start', async () => {
    (api.installProvider as any).mockReturnValue(new Promise(() => {}));
    await open(agy(false, false));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Antigravity' }));
    expect(screen.getByRole('button', { name: /Installing Antigravity/ })).toBeDisabled();
    noStart();
  });

  it('failed: shows the reason, and Retry leads to the signed-out card', async () => {
    (api.installProvider as any)
      .mockResolvedValueOnce({ ok: false, output: 'The checksum does not match.', status: agy(false, false), loginCommand: 'agy' })
      .mockResolvedValueOnce({ ok: true, output: '', status: agy(true, false), loginCommand: 'agy' });
    await open(agy(false, false));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Antigravity' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The checksum does not match.');
    expect(screen.getByText(/Antigravity isn't installed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Antigravity isn't signed in/)).toBeInTheDocument();
    expect(screen.getByText(/Antigravity is installed \(version 1\.5\.18\)/)).toBeInTheDocument();
  });

  it('signed out: the same card and button as the others, and no command or sign-in thread', async () => {
    (api.cliSignInStart as any).mockResolvedValue({ id: 's', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/x', error: null });
    (api.cliSignInStatus as any).mockResolvedValue({ session: { id: 's', status: 'awaiting_code', url: 'x', error: null } });
    await open(agy(true, false));
    expect(screen.getByText(/Antigravity isn't signed in/)).toBeInTheDocument();
    expect(screen.getByText(/Dispatch can run the sign-in for you and hand you the link/)).toBeInTheDocument();
    expect(screen.queryByText('agy')).not.toBeInTheDocument();
    noStart();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Antigravity' }));
    expect(await screen.findByRole('link', { name: /Open Google sign-in/ })).toBeInTheDocument();
    expect(api.createTerminal).not.toHaveBeenCalled();
  });

  it('after the sign-in the options come back and the thread starts', async () => {
    (api.cliSignInStart as any).mockResolvedValue({ id: 's', status: 'complete', url: null, error: null });
    await open(agy(true, false));
    (api.recheckProviders as any).mockResolvedValue([...others, agy(true, true)]);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Antigravity' }));
    fireEvent.click(await screen.findByRole('button', { name: /start new thread/i }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect((api.createTerminal as any).mock.calls[0]).toEqual(['s1', expect.objectContaining({ type: 'antigravity' })]);
  });

  it('ready: installed and signed in shows the normal options', async () => {
    await open(agy(true, true));
    expect(screen.queryByText(/isn't (installed|signed in)/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /start new thread/i })).toBeInTheDocument();
  });
});
