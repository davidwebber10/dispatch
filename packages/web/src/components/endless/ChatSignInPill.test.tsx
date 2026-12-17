// Chat's sign-in pill (owner, 2026-11-28: "when Chat gets logged out why can't it just show me a login pill
// and I click to log back in?"). It names the signed-out account, opens the EXISTING sign-in flow of that
// account, then offers to restart the threads Chat started that stopped on it.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { ChatSignInPill } from './ChatSignInPill';
import { api } from '../../api/client';
import { useEndless } from '../../stores/endless';
import { useAccounts } from '../../stores/accounts';
import { useUsageLimits } from '../../stores/usageLimits';
import { useSignInRecovered } from '../../stores/signInRecovered';
import type { EndlessSignedOutEntry } from '../../api/types';

const view = {
  claude: [{ id: 'cli', label: 'Ultra 1 (this computer)', isCli: true, addedAt: null }, { id: 'u2', label: 'Ultra 2', isCli: false, addedAt: '2026-11-06' }],
  codex: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'cx2', label: 'Team', isCli: false, addedAt: '2026-11-06' }],
  defaults: { claude: 'cli', codex: 'cli' },
};
const entry = (over: Partial<EndlessSignedOutEntry> = {}): EndlessSignedOutEntry => ({
  provider: 'claude', accountId: 'cli', signedOut: true, at: Date.now() - 60_000, reason: 'The login was refused', chat: false, threads: [], ...over,
});
const threads = [{ id: 't1', label: 'Fix the build', sessionId: 's1' }, { id: 't2', label: 'Review', sessionId: 's1' }, { id: 't3', label: 'Docs', sessionId: 's2' }];

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, 'getAccounts').mockResolvedValue(view as never);
  vi.spyOn(api, 'endlessSignedOutSignedIn').mockImplementation(async (provider, accountId) => {
    const next = useEndless.getState().signedOut.map((e) => (e.provider === provider && e.accountId === accountId ? { ...e, signedOut: false, chat: false } : e)).filter((e) => e.chat || e.threads.length);
    return { signedOut: next };
  });
  vi.spyOn(api, 'endlessSignedOutDismiss').mockResolvedValue({ signedOut: [] });
  vi.spyOn(api, 'relaunchTerminal').mockResolvedValue({} as never);
  useAccounts.setState({ view, loading: false } as never);
  useUsageLimits.setState({ summary: { warnPercent: 80, paused: [], providers: [] } } as never);
  useSignInRecovered.setState({ at: {} });
  useEndless.setState({ signedOut: [], settings: { model: null, effort: null, defaultModel: 'opus', accountId: null } } as never);
});

describe('the pill', () => {
  it('shows nothing while no account is signed out for Chat', () => {
    const { container } = render(<ChatSignInPill />);
    expect(container).toBeEmptyDOMElement();
  });

  it('Chat\'s own turn: "<account> is signed out" with Sign in, Switch account and Dismiss', () => {
    useEndless.setState({ signedOut: [entry({ chat: true })] } as never);
    render(<ChatSignInPill />);
    expect(screen.getByTestId('chat-signin-pill')).toHaveTextContent('Ultra 1 is signed out');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Switch account' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('a Chat thread\'s account: its label, even when it is not the account of Chat', () => {
    useEndless.setState({ signedOut: [entry({ accountId: 'u2', threads: threads.slice(0, 1) })] } as never);
    render(<ChatSignInPill />);
    expect(screen.getByTestId('chat-signin-pill')).toHaveTextContent('Ultra 2 is signed out');
  });

  it('a Codex login says Codex, and offers no Chat account switch (Chat\'s accounts are Claude ones)', () => {
    useEndless.setState({ signedOut: [entry({ provider: 'codex', accountId: 'cx2', threads: threads.slice(0, 1) })] } as never);
    render(<ChatSignInPill />);
    expect(screen.getByTestId('chat-signin-pill')).toHaveTextContent('Team (Codex) is signed out');
    expect(screen.queryByRole('button', { name: 'Switch account' })).toBeNull();
  });

  it('the newest entry shows first', () => {
    useEndless.setState({ signedOut: [entry({ accountId: 'u2', chat: true, at: 2000 }), entry({ accountId: 'cli', chat: true, at: 1000 })] } as never);
    render(<ChatSignInPill />);
    expect(screen.getByTestId('chat-signin-pill')).toHaveTextContent('Ultra 2 is signed out');
  });

  it('follows the live broadcast', () => {
    render(<ChatSignInPill />);
    act(() => useEndless.getState().applyEvent({ type: 'endless:signed-out', entries: [entry({ chat: true })] }));
    expect(screen.getByTestId('chat-signin-pill')).toHaveTextContent('Ultra 1 is signed out');
    act(() => useEndless.getState().applyEvent({ type: 'endless:signed-out', entries: [] }));
    expect(screen.queryByTestId('chat-signin-pill')).toBeNull();
  });
});

describe('Sign in opens the existing flow for that account', () => {
  it('the Claude CLI login: the daemon login (claude-auth), never the added-account flow', async () => {
    const start = vi.spyOn(api, 'claudeLoginStart').mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null } as never);
    const added = vi.spyOn(api, 'accountsClaudeLogin');
    useEndless.setState({ signedOut: [entry({ chat: true })] } as never);
    render(<ChatSignInPill />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(added).not.toHaveBeenCalled();
  });

  it('an added Claude account: setup-token for THAT account; once done the daemon hears it and the entry goes', async () => {
    const added = vi.spyOn(api, 'accountsClaudeLogin').mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null } as never);
    vi.spyOn(api, 'claudeLoginCode').mockResolvedValue({ status: 'complete', url: null, error: null } as never);
    const generic = vi.spyOn(api, 'claudeLoginStart');
    useEndless.setState({ signedOut: [entry({ accountId: 'u2', chat: true })] } as never);
    render(<ChatSignInPill />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(added).toHaveBeenCalledWith('Ultra 2', 'u2'));
    expect(generic).not.toHaveBeenCalled();
    fireEvent.change(await screen.findByLabelText('Login code'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
    await waitFor(() => expect(api.endlessSignedOutSignedIn).toHaveBeenCalledWith('claude', 'u2'));
    await waitFor(() => expect(screen.queryByTestId('chat-signin-pill')).toBeNull());
    expect(useSignInRecovered.getState().at['claude:u2']).toBeGreaterThan(0); // the signed-out cards of that account hear it too
  });

  describe('the sign-in of the CLI login lands in another account, so the CLI login stays signed out', () => {
    const signIn = async (choice: string) => {
      vi.spyOn(api, 'claudeLoginStart').mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null } as never);
      vi.spyOn(api, 'claudeLoginCode').mockResolvedValue({ status: 'complete', url: null, error: null, account: { id: 'new1', label: 'Dispatch login', isDefault: false } } as never);
      vi.spyOn(api, 'accountsSetDefault').mockResolvedValue({} as never);
      render(<ChatSignInPill />);
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      fireEvent.change(await screen.findByLabelText('Login code'), { target: { value: 'abc' } });
      fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
      fireEvent.click(await screen.findByRole('button', { name: choice }));
      await waitFor(() => expect(useSignInRecovered.getState().at['claude:new1']).toBeGreaterThan(0));
      expect(useSignInRecovered.getState().at['claude:cli']).toBeUndefined(); // no thread card of the CLI login may offer Retry
    };

    it.each(['Make default', 'Not now'])('%s, with stopped threads: no Restart on the login that is still signed out', async (choice) => {
      useEndless.setState({ signedOut: [entry({ threads })] } as never);
      await signIn(choice);
      expect(await screen.findByText(/Signed in to “Dispatch login”\..*stay on “Ultra 1”.*Switch account/)).toBeInTheDocument();
      expect(screen.getByTestId('chat-signin-pill')).toHaveTextContent('Ultra 1 is signed out');
      expect(screen.queryByRole('button', { name: /Restart/ })).toBeNull();
      expect(api.endlessSignedOutSignedIn).not.toHaveBeenCalled();
    });

    it('Chat\'s own turn, Make default: Chat follows the default, so the pill goes', async () => {
      useEndless.setState({ signedOut: [entry({ chat: true })] } as never);
      await signIn('Make default');
      await waitFor(() => expect(screen.queryByTestId('chat-signin-pill')).toBeNull());
    });

    it('Chat\'s own turn, Make default, but Chat is switched to the login that is signed out: the pill stays and says so', async () => {
      useEndless.setState({ signedOut: [entry({ chat: true })], settings: { model: null, effort: null, defaultModel: 'opus', accountId: 'cli' } } as never);
      await signIn('Make default');
      expect(await screen.findByText(/Chat still runs on “Ultra 1”\. Use “Switch account”/)).toBeInTheDocument();
      expect(screen.getByTestId('chat-signin-pill')).toHaveTextContent('Ultra 1 is signed out');
      expect(api.endlessSignedOutSignedIn).not.toHaveBeenCalled();
      expect(useEndless.getState().settings?.accountId).toBe('cli'); // Chat is never moved by itself
    });

    it('Chat\'s own turn, Not now: Chat is still signed out, and the pill says so', async () => {
      useEndless.setState({ signedOut: [entry({ chat: true })] } as never);
      await signIn('Not now');
      expect(screen.getByTestId('chat-signin-pill')).toHaveTextContent('Ultra 1 is signed out');
    });
  });

  it('an added Codex account: the device code for it', async () => {
    const codex = vi.spyOn(api, 'accountsCodexLogin').mockResolvedValue({ status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', error: null } as never);
    vi.spyOn(api, 'accountsCodexLoginStatus').mockResolvedValue({ status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', error: null } as never);
    useEndless.setState({ signedOut: [entry({ provider: 'codex', accountId: 'cx2', threads: threads.slice(0, 1) })] } as never);
    render(<ChatSignInPill />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(codex).toHaveBeenCalledWith('cx2'));
    expect(await screen.findByText('ABCD-1234')).toBeInTheDocument();
  });

  // Review A1 (4.22.0): before the account list loads, an added account is still the sign-in target.
  it('an added Codex account while the list is not loaded: the device code for THAT account, never the CLI sign-in thread', async () => {
    vi.spyOn(api, 'getAccounts').mockReturnValue(new Promise(() => {}) as never);
    useAccounts.setState({ view: null, loading: false } as never);
    const codex = vi.spyOn(api, 'accountsCodexLogin').mockResolvedValue({ status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', error: null } as never);
    vi.spyOn(api, 'accountsCodexLoginStatus').mockResolvedValue({ status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', error: null } as never);
    const thread = vi.spyOn(api, 'createTerminal').mockResolvedValue({ id: 'x' } as never);
    useEndless.setState({ signedOut: [entry({ provider: 'codex', accountId: 'cx2', threads: threads.slice(0, 1) })] } as never);
    render(<ChatSignInPill />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(codex).toHaveBeenCalledWith('cx2'));
    expect(thread).not.toHaveBeenCalled();
  });

  it('an added Claude account while the list is not loaded: setup-token for THAT account, never the daemon login', async () => {
    vi.spyOn(api, 'getAccounts').mockReturnValue(new Promise(() => {}) as never);
    useAccounts.setState({ view: null, loading: false } as never);
    const added = vi.spyOn(api, 'accountsClaudeLogin').mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null } as never);
    const daemon = vi.spyOn(api, 'claudeLoginStart').mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null } as never);
    useEndless.setState({ signedOut: [entry({ accountId: 'u2', threads: threads.slice(0, 1) })] } as never);
    render(<ChatSignInPill />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(added).toHaveBeenCalled());
    expect(added.mock.calls[0][1]).toBe('u2');
    expect(daemon).not.toHaveBeenCalled();
  });

  it('a sign-in of that account made elsewhere (a thread\'s card, Settings) answers the pill too', async () => {
    useEndless.setState({ signedOut: [entry({ accountId: 'u2', threads: threads.slice(0, 2) })] } as never);
    render(<ChatSignInPill />);
    act(() => useSignInRecovered.getState().mark('claude', 'u2'));
    await waitFor(() => expect(api.endlessSignedOutSignedIn).toHaveBeenCalledWith('claude', 'u2'));
    expect(await screen.findByRole('button', { name: 'Restart 2 stopped threads' })).toBeInTheDocument();
  });

  it('Switch account opens the Chat account picker', () => {
    useEndless.setState({ signedOut: [entry({ chat: true })] } as never);
    render(<ChatSignInPill />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch account' }));
    expect(screen.getByRole('radiogroup', { name: 'Chat account' })).toBeInTheDocument();
  });
});

describe('after the sign-in', () => {
  it('"Signed in · Restart N stopped threads" restarts exactly those threads, then the pill goes', async () => {
    useEndless.setState({ signedOut: [entry({ signedOut: false, threads }), entry({ accountId: 'u2', threads: [{ id: 'other', label: 'X', sessionId: 's1' }] , at: 1 })] } as never);
    render(<ChatSignInPill />);
    expect(screen.getByTestId('chat-signin-pill')).toHaveTextContent('Signed in');
    fireEvent.click(screen.getByRole('button', { name: 'Restart 3 stopped threads' }));
    await waitFor(() => expect(api.endlessSignedOutDismiss).toHaveBeenCalledWith('claude', 'cli'));
    expect((api.relaunchTerminal as unknown as { mock: { calls: string[][] } }).mock.calls.map((c) => c[0]).sort()).toEqual(['t1', 't2', 't3']);
  });

  it('one stopped thread: "Restart 1 stopped thread"', () => {
    useEndless.setState({ signedOut: [entry({ signedOut: false, threads: threads.slice(0, 1) })] } as never);
    render(<ChatSignInPill />);
    expect(screen.getByRole('button', { name: 'Restart 1 stopped thread' })).toBeInTheDocument();
  });

  it('a restart that fails says so and keeps the pill', async () => {
    (api.relaunchTerminal as unknown as { mockRejectedValueOnce: (e: Error) => void }).mockRejectedValueOnce(new Error('boom'));
    useEndless.setState({ signedOut: [entry({ signedOut: false, threads: threads.slice(0, 2) })] } as never);
    render(<ChatSignInPill />);
    fireEvent.click(screen.getByRole('button', { name: 'Restart 2 stopped threads' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('1 thread could not be restarted');
    expect(api.endlessSignedOutDismiss).not.toHaveBeenCalled();
  });
});

describe('Dismiss', () => {
  it('hides the pill (the daemon forgets it until the next failure)', async () => {
    useEndless.setState({ signedOut: [entry({ chat: true })] } as never);
    render(<ChatSignInPill />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('chat-signin-pill')).toBeNull();
    await waitFor(() => expect(api.endlessSignedOutDismiss).toHaveBeenCalledWith('claude', 'cli'));
  });
});
