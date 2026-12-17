import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { SignedOutCard } from './SignedOutCard';
import { api } from '../../../api/client';
import { useAccounts } from '../../../stores/accounts';
import { useTabs } from '../../../stores/tabs';
import { useUI } from '../../../stores/ui';
import { useThreadStatus } from '../../../stores/threadStatus';
import { useSignInRecovered } from '../../../stores/signInRecovered';
import { setHostContextForTest } from '../../../lib/hostContext';
import type { Terminal } from '../../../api/types';

vi.mock('../../../api/client', () => ({
  api: {
    getAccounts: vi.fn(),
    claudeLoginStart: vi.fn(),
    claudeLoginCode: vi.fn(),
    accountsClaudeLogin: vi.fn(),
    accountsCodexLogin: vi.fn(),
    accountsCodexLoginStatus: vi.fn(),
    accountsCodexLoginCancel: vi.fn(),
    createTerminal: vi.fn(),
    switchAccount: vi.fn(),
    accountsSetDefault: vi.fn(),
    claudeAuthStatus: vi.fn().mockResolvedValue({ session: null }),
    cliSignInStart: vi.fn(),
    cliSignInStatus: vi.fn(),
    cliSignInCode: vi.fn(),
    cliSignInCancel: vi.fn(),
    accountsAgyLogin: vi.fn(),
    accountsAgyLoginStatus: vi.fn(),
    accountsAgyLoginCode: vi.fn(),
    accountsAgyLoginCancel: vi.fn(),
    listTerminals: vi.fn().mockResolvedValue([]),
  },
}));

const view = {
  claude: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'work', label: 'Work', isCli: false, addedAt: '2026-11-06' }],
  codex: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'cx2', label: 'Team', isCli: false, addedAt: '2026-11-06' }],
  defaults: { claude: 'cli', codex: 'cli' },
};
const tab = (over: Partial<Terminal> = {}): Terminal => ({ id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', pid: 1, externalId: 'e1', workingDir: null, status: 'waiting', createdAt: '', config: { transport: 'structured', accountId: 'work' }, archivedAt: null, sortOrder: 0, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  (api.getAccounts as any).mockResolvedValue(view);
  useAccounts.setState({ view, loading: false } as any);
  useThreadStatus.setState({ byTerminal: {} } as any);
  useSignInRecovered.setState({ at: {} });
  useTabs.setState({ byProject: { s1: [tab()] } } as any);
  vi.spyOn(useTabs.getState(), 'loadTabs').mockResolvedValue(undefined as any);
});

describe('SignedOutCard', () => {
  it('names the signed-out account, with Sign in first and Switch account second', () => {
    render(<SignedOutCard tab={tab()} auth={{ provider: 'claude', accountId: 'work', reason: 'The login expired' }} onRetry={() => {}} />);
    expect(screen.getByText('Work is signed out')).toBeInTheDocument();
    expect(screen.getByText('The login expired')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button').map((b) => b.textContent);
    expect(buttons.slice(0, 2)).toEqual(['Sign in', 'Switch account']);
  });

  const W = { provider: 'claude' as const, accountId: 'work', reason: 'The login expired' };

  it('a sign-in of the same account finished after the failure: the card says Signed in and offers Retry', async () => {
    const onRetry = vi.fn();
    render(<SignedOutCard tab={tab()} auth={{ ...W, at: Date.now() - 60_000 }} onRetry={onRetry} />);
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    act(() => useSignInRecovered.getState().mark('claude', 'work'));
    expect(await screen.findByText(/Signed in\. Retry sends your last message again/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('a sign-in made while the card was NOT on screen (Settings) still answers it when it comes back', () => {
    const failedAt = Date.now() - 60_000;
    useSignInRecovered.getState().mark('claude', 'work'); // after the failure, before the card mounts
    render(<SignedOutCard tab={tab()} auth={{ ...W, at: failedAt }} onRetry={() => {}} />);
    expect(screen.getByText(/Signed in\. Retry sends your last message again/)).toBeInTheDocument();
  });

  it('a sign-in older than the failure does not hide the card', () => {
    useSignInRecovered.setState({ at: { 'claude:work': 1000 } });
    render(<SignedOutCard tab={tab()} auth={{ ...W, at: 2000 }} onRetry={() => {}} />);
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('a sign-in of ANOTHER account does not change the card', () => {
    render(<SignedOutCard tab={tab()} auth={{ ...W, at: Date.now() - 60_000 }} onRetry={() => {}} />);
    act(() => useSignInRecovered.getState().mark('claude', 'other'));
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('Claude added account: Sign in runs the headless setup-token flow for that account, then offers Retry', async () => {
    (api.accountsClaudeLogin as any).mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null });
    (api.claudeLoginCode as any).mockResolvedValue({ status: 'complete', url: null, error: null });
    const onRetry = vi.fn();
    render(<SignedOutCard tab={tab()} auth={{ provider: 'claude', accountId: 'work', reason: 'The login expired' }} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.accountsClaudeLogin).toHaveBeenCalledWith('Work', 'work'));
    fireEvent.change(await screen.findByLabelText('Login code'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalled();
  });

  it('Claude CLI login: Sign in runs the daemon login (claude-auth)', async () => {
    (api.claudeLoginStart as any).mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null });
    render(<SignedOutCard tab={tab({ config: { transport: 'structured' } })} auth={{ provider: 'claude', accountId: 'cli', reason: 'Not signed in' }} onRetry={() => {}} />);
    expect(screen.getByText('CLI login (this computer) is signed out')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.claudeLoginStart).toHaveBeenCalled());
    expect(api.accountsClaudeLogin).not.toHaveBeenCalled();
  });

  // PR 236: a thread saves its account, so a sign-in that lands in another account does not repair it.
  describe('the sign-in lands in another account than the thread\'s own', () => {
    const made = { id: 'new1', label: 'Dispatch login, Dec 16' };
    const withNew = (def: string) => ({ ...view, claude: [...view.claude, { ...made, isCli: false, addedAt: '2026-12-16' }], defaults: { ...view.defaults, claude: def } });
    const onCli = (config: Record<string, unknown> = { transport: 'structured', accountId: 'cli' }) => tab({ config });
    const CLI = { provider: 'claude' as const, accountId: 'cli', reason: 'Not signed in', at: Date.now() - 60_000 };

    async function signInWith(account: { id: string; label: string; isDefault: boolean }) {
      (api.claudeLoginStart as any).mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null });
      (api.claudeLoginCode as any).mockResolvedValue({ status: 'complete', url: null, error: null, account });
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      fireEvent.change(await screen.findByLabelText('Login code'), { target: { value: 'abc' } });
      fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
    }

    it.each([['Make default', 'new1'], ['Not now', 'cli']])('%s: no Retry yet; one button moves this thread, then Retry', async (choice, def) => {
      (api.accountsSetDefault as any).mockResolvedValue({});
      const onRetry = vi.fn();
      const { rerender } = render(<SignedOutCard tab={onCli()} auth={CLI} onRetry={onRetry} />);
      await signInWith({ ...made, isDefault: false });
      (api.getAccounts as any).mockResolvedValue(withNew(def));
      fireEvent.click(await screen.findByRole('button', { name: choice }));
      const move = await screen.findByRole('button', { name: 'Move this thread to “Dispatch login, Dec 16”' });
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(screen.queryByText(/Retry sends your last message again/)).toBeNull();
      expect(screen.getByText(/This thread still runs on “CLI login \(this computer\)”/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Switch account' })).toBeInTheDocument();
      expect(api.switchAccount).not.toHaveBeenCalled(); // never moved silently
      expect(Object.keys(useSignInRecovered.getState().at)).toEqual(['claude:new1']); // the cards of the CLI login stay signed out

      (api.switchAccount as any).mockResolvedValue({});
      fireEvent.click(move);
      await waitFor(() => expect(api.switchAccount).toHaveBeenCalledWith('t1', 'new1'));
      expect(api.switchAccount).toHaveBeenCalledTimes(1);
      rerender(<SignedOutCard tab={onCli({ transport: 'structured', accountId: 'new1' })} auth={CLI} onRetry={onRetry} />);
      expect(await screen.findByText(/This thread now runs on Dispatch login, Dec 16\. Retry/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it('the default account got the new token (it exists already): the same offer', async () => {
      render(<SignedOutCard tab={onCli()} auth={CLI} onRetry={() => {}} />);
      await signInWith({ id: 'work', label: 'Work', isDefault: true });
      expect(await screen.findByRole('button', { name: 'Move this thread to “Work”' })).toBeInTheDocument();
    });

    it('a move that fails says why and can be tried again', async () => {
      render(<SignedOutCard tab={onCli()} auth={CLI} onRetry={() => {}} />);
      await signInWith({ id: 'work', label: 'Work', isDefault: true });
      (api.switchAccount as any).mockRejectedValueOnce(new Error('This thread is busy'));
      fireEvent.click(await screen.findByRole('button', { name: 'Move this thread to “Work”' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('This thread is busy');
      expect(screen.getByRole('button', { name: 'Move this thread to “Work”' })).toBeEnabled();
    });

    it('a thread with no saved account that follows the new default needs no move', async () => {
      (api.accountsSetDefault as any).mockResolvedValue({});
      render(<SignedOutCard tab={onCli({ transport: 'structured' })} auth={CLI} onRetry={() => {}} />);
      await signInWith({ ...made, isDefault: false });
      (api.getAccounts as any).mockResolvedValue(withNew('new1'));
      fireEvent.click(await screen.findByRole('button', { name: 'Make default' }));
      expect(await screen.findByText(/This thread now runs on Dispatch login, Dec 16\. Retry/)).toBeInTheDocument();
    });

    it('the sign-in repaired the account of the thread: Retry, as before', async () => {
      render(<SignedOutCard tab={onCli()} auth={CLI} onRetry={() => {}} />);
      await signInWith({ id: 'cli', label: 'CLI login (this computer)', isDefault: true });
      expect(await screen.findByText(/Signed in\. Retry sends your last message again/)).toBeInTheDocument();
    });
  });

  // No auth_required event (after a daemon restart): the card knows that the last turn failed on a login, not which one.
  describe('the account that failed is not known', () => {
    const UNKNOWN = { provider: 'claude' as const, reason: 'Failed to authenticate: OAuth session expired', accountUnknown: true as const };
    const buttons = () => screen.getAllByRole('button').map((b) => b.textContent);

    it('it blames no account, shows the error, and offers Retry, Sign in and Switch account', () => {
      const onRetry = vi.fn();
      render(<SignedOutCard tab={tab()} auth={UNKNOWN} onRetry={onRetry} />);
      expect(screen.getByText('The last turn failed on the login')).toBeInTheDocument();
      expect(screen.getByText(UNKNOWN.reason)).toBeInTheDocument();
      expect(screen.queryByText(/is signed out/)).toBeNull();
      expect(buttons()).toEqual(['Retry', 'Sign in', 'Switch account']);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(onRetry).toHaveBeenCalled();
    });

    it('after Switch account to an account that works: it is not called signed out, and Retry is there', () => {
      const { rerender } = render(<SignedOutCard tab={tab({ config: { transport: 'structured', accountId: 'cli' } })} auth={UNKNOWN} onRetry={() => {}} />);
      rerender(<SignedOutCard tab={tab()} auth={UNKNOWN} onRetry={() => {}} />);
      expect(screen.queryByText(/signed out/)).toBeNull();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    it('a sign-in that lands in another account: the offer does not call the account of the thread signed out', async () => {
      (api.claudeLoginStart as any).mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null });
      (api.claudeLoginCode as any).mockResolvedValue({ status: 'complete', url: null, error: null, account: { id: 'work', label: 'Work', isDefault: true } });
      render(<SignedOutCard tab={tab({ config: { transport: 'structured', accountId: 'cli' } })} auth={UNKNOWN} onRetry={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      fireEvent.change(await screen.findByLabelText('Login code'), { target: { value: 'abc' } });
      fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
      expect(await screen.findByRole('button', { name: 'Move this thread to “Work”' })).toBeInTheDocument();
      expect(screen.getByText(/still runs on “CLI login \(this computer\)”/)).toBeInTheDocument();
      expect(screen.queryByText(/signed out/)).toBeNull();
    });

    it('it hears the sign-in of the thread\'s own account, and not the one of the CLI login', async () => {
      render(<SignedOutCard tab={tab()} auth={UNKNOWN} onRetry={() => {}} />);
      await new Promise((r) => setTimeout(r, 5));
      act(() => useSignInRecovered.getState().mark('claude', 'cli'));
      expect(screen.queryByText(/Signed in\./)).toBeNull();
      act(() => useSignInRecovered.getState().mark('claude', 'work'));
      expect(await screen.findByText(/Signed in\. Retry sends your last message again/)).toBeInTheDocument();
    });

    it('its own sign-in marks the account that signed in, never the CLI login', async () => {
      (api.accountsClaudeLogin as any).mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth', error: null });
      (api.claudeLoginCode as any).mockResolvedValue({ status: 'complete', url: null, error: null });
      render(<SignedOutCard tab={tab()} auth={UNKNOWN} onRetry={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      await waitFor(() => expect(api.accountsClaudeLogin).toHaveBeenCalledWith('Work', 'work'));
      fireEvent.change(await screen.findByLabelText('Login code'), { target: { value: 'abc' } });
      fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
      expect(await screen.findByText(/Signed in\. Retry/)).toBeInTheDocument();
      expect(Object.keys(useSignInRecovered.getState().at)).toEqual(['claude:work']);
    });

    it('hosted, with plain wording: the real error stays readable', () => {
      setHostContextForTest({ hosted: true, profile: 'business' });
      try {
        render(<SignedOutCard tab={tab()} auth={UNKNOWN} onRetry={() => {}} />);
        expect(screen.getByText(UNKNOWN.reason)).toBeInTheDocument();
        expect(screen.queryByText(/is not connected/)).toBeNull();
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      } finally { setHostContextForTest(); }
    });
  });

  it('Codex added account: Sign in runs the device-code flow for it', async () => {
    (api.accountsCodexLogin as any).mockResolvedValue({ status: 'pending', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', error: null });
    (api.accountsCodexLoginStatus as any).mockResolvedValue({ status: 'pending', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', error: null });
    const t = tab({ type: 'codex', config: { accountId: 'cx2' } });
    render(<SignedOutCard tab={t} auth={{ provider: 'codex', accountId: 'cx2', reason: 'The login was refused' }} onRetry={() => {}} />);
    expect(screen.getByText('Team is signed out')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.accountsCodexLogin).toHaveBeenCalledWith('cx2'));
    expect(await screen.findByText('ABCD-1234')).toBeInTheDocument();
  });

  // Codex Pretty runs on the CLI login only, so that login is the one that failed, whatever account the row names.
  it('a Codex Pretty thread saved with an added account asks for the CLI login', async () => {
    (api.createTerminal as any).mockResolvedValue({ id: 'signin-1' });
    vi.spyOn(useUI.getState(), 'requestOpenTab').mockImplementation(() => {});
    const t = tab({ type: 'codex', config: { transport: 'structured', accountId: 'cx2' } });
    render(<SignedOutCard tab={t} auth={{ provider: 'codex', accountId: 'cli', reason: 'Not signed in' }} onRetry={() => {}} />);
    expect(screen.getByText(/CLI login.* is signed out/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalledWith('s1', { type: 'shell', label: 'Sign in — Codex', config: { signIn: 'codex' } }));
    expect(api.accountsCodexLogin).not.toHaveBeenCalled();
  });

  it('Codex CLI login: Sign in opens the CLI sign-in thread (the existing path) and keeps Retry at hand', async () => {
    (api.createTerminal as any).mockResolvedValue({ id: 'signin-1' });
    const openTab = vi.spyOn(useUI.getState(), 'requestOpenTab').mockImplementation(() => {});
    const t = tab({ type: 'codex', config: { transport: 'structured' } });
    render(<SignedOutCard tab={t} auth={{ provider: 'codex', accountId: 'cli', reason: 'Not signed in' }} onRetry={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalledWith('s1', { type: 'shell', label: 'Sign in — Codex', config: { signIn: 'codex' } }));
    await waitFor(() => expect(openTab).toHaveBeenCalledWith('signin-1'));
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('Grok: no accounts, so no Switch account; Sign in opens the CLI sign-in thread', async () => {
    (api.createTerminal as any).mockResolvedValue({ id: 'signin-2' });
    render(<SignedOutCard tab={tab({ type: 'grok', config: {} })} auth={{ provider: 'grok', reason: 'Not signed in' }} onRetry={() => {}} />);
    expect(screen.getByText('Grok is signed out')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Switch account' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalledWith('s1', { type: 'shell', label: 'Sign in — Grok', config: { signIn: 'grok' } }));
  });

  it('Grok on an added account: the card names it and offers Switch account', () => {
    useAccounts.setState({ view: { ...view, grok: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'g2', label: 'Second', isCli: false, addedAt: '2026-12-08' }], defaults: { ...view.defaults, grok: 'cli' } }, loading: false } as any);
    render(<SignedOutCard tab={tab({ type: 'grok', config: { transport: 'structured', accountId: 'g2' } })} auth={{ provider: 'grok', accountId: 'g2', reason: 'Not signed in' }} onRetry={() => {}} />);
    expect(screen.getByText('Second is signed out')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Switch account' })).toBeInTheDocument();
  });

  // Plan 2026-12-08 Task 10: the sign-in thread of a Grok account runs `grok login` on that account.
  const grokView = { ...view, grok: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'g2', label: 'Second', isCli: false, addedAt: '2026-12-08' }], defaults: { ...view.defaults, grok: 'cli' } };

  it('Grok on an added account: Sign in opens the sign-in thread of that account', async () => {
    useAccounts.setState({ view: grokView, loading: false } as any);
    (api.createTerminal as any).mockResolvedValue({ id: 'signin-3' });
    const openTab = vi.spyOn(useUI.getState(), 'requestOpenTab').mockImplementation(() => {});
    render(<SignedOutCard tab={tab({ type: 'grok', config: { transport: 'structured', accountId: 'g2' } })} auth={{ provider: 'grok', accountId: 'g2', reason: 'Not signed in' }} onRetry={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalledWith('s1', { type: 'shell', label: 'Sign in — Grok (Second)', config: { signIn: 'grok', accountId: 'g2' } }));
    await waitFor(() => expect(openTab).toHaveBeenCalledWith('signin-3'));
  });

  it('Grok on the CLI login: Sign in opens the plain sign-in thread, as before', async () => {
    useAccounts.setState({ view: grokView, loading: false } as any);
    (api.createTerminal as any).mockResolvedValue({ id: 'signin-4' });
    render(<SignedOutCard tab={tab({ type: 'grok', config: { transport: 'structured', accountId: 'cli' } })} auth={{ provider: 'grok', accountId: 'cli', reason: 'Not signed in' }} onRetry={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalledWith('s1', { type: 'shell', label: 'Sign in — Grok', config: { signIn: 'grok' } }));
  });

  // Plan 2026-12-08 Task 14: an Antigravity account signs in with its own routes (its HOME).
  const agyView = { ...view, agy: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'a2', label: 'Google two', isCli: false, addedAt: '2026-12-08' }], defaults: { ...view.defaults, agy: 'cli' } };
  const waiting = { id: 'x1', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?x=1', error: null };

  it('Antigravity on an added account: Sign in starts that account’s sign-in', async () => {
    useAccounts.setState({ view: agyView, loading: false } as any);
    (api.accountsAgyLogin as any).mockResolvedValue(waiting);
    (api.accountsAgyLoginStatus as any).mockResolvedValue({ session: waiting });
    render(<SignedOutCard tab={tab({ type: 'antigravity', config: { transport: 'structured', accountId: 'a2' } })} auth={{ provider: 'antigravity', accountId: 'a2', reason: 'Not signed in' }} onRetry={() => {}} />);
    expect(screen.getByText('Google two is signed out')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Antigravity' }));
    await waitFor(() => expect(api.accountsAgyLogin).toHaveBeenCalledWith('a2'));
    expect(api.cliSignInStart).not.toHaveBeenCalled();
  });

  it('Antigravity on the CLI login: Sign in starts the CLI login’s sign-in, as before', async () => {
    useAccounts.setState({ view: agyView, loading: false } as any);
    (api.cliSignInStart as any).mockResolvedValue(waiting);
    (api.cliSignInStatus as any).mockResolvedValue({ session: waiting });
    render(<SignedOutCard tab={tab({ type: 'antigravity', config: { transport: 'structured', accountId: 'cli' } })} auth={{ provider: 'antigravity', accountId: 'cli', reason: 'Not signed in' }} onRetry={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Antigravity' }));
    await waitFor(() => expect(api.cliSignInStart).toHaveBeenCalledWith('agy'));
    expect(api.accountsAgyLogin).not.toHaveBeenCalled();
  });

  it('Switch account opens the existing AccountSwitchModal', async () => {
    render(<SignedOutCard tab={tab()} auth={{ provider: 'claude', accountId: 'work', reason: 'The login expired' }} onRetry={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch account' }));
    expect(await screen.findByRole('button', { name: 'Switch and restart' })).toBeInTheDocument();
  });

  it('after the thread moved to another account, it says so and offers Retry', () => {
    render(<SignedOutCard tab={tab({ config: { transport: 'structured', accountId: 'cli' } })} auth={{ provider: 'claude', accountId: 'work', reason: 'The login expired' }} onRetry={() => {}} />);
    expect(screen.getByText(/now runs on CLI login \(this computer\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

// Review A1 (4.22.0): the frame's account is the sign-in target, also before the account list loads.
// A sign-in for an added account must never start the CLI login's sign-in (that signs the second
// account in over the first).
describe('SignedOutCard: the account list is not loaded yet', () => {
  const never = () => new Promise(() => {});
  const b2Tab = (type: Terminal['type']) => tab({ type, config: { transport: 'structured', accountId: 'b2' } });

  it('Antigravity on added account b2: Sign in starts the sign-in of b2, never the CLI login', async () => {
    (api.getAccounts as any).mockReturnValue(never());
    useAccounts.setState({ view: null, loading: false } as any);
    (api.accountsAgyLogin as any).mockResolvedValue({ id: 'y', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/y', error: null });
    (api.accountsAgyLoginStatus as any).mockResolvedValue({ session: null });
    render(<SignedOutCard tab={b2Tab('antigravity')} auth={{ provider: 'antigravity', accountId: 'b2', reason: 'Not signed in' }} onRetry={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /sign in/i }));
    await waitFor(() => expect(api.accountsAgyLogin).toHaveBeenCalledWith('b2'));
    expect(api.cliSignInStart).not.toHaveBeenCalled();
  });

  it('Grok on added account b2: Sign in makes the sign-in thread of b2', async () => {
    (api.getAccounts as any).mockReturnValue(never());
    useAccounts.setState({ view: null, loading: false } as any);
    (api.createTerminal as any).mockResolvedValue({ id: 'signin-5' });
    vi.spyOn(useUI.getState(), 'requestOpenTab').mockImplementation(() => {});
    render(<SignedOutCard tab={b2Tab('grok')} auth={{ provider: 'grok', accountId: 'b2', reason: 'Not signed in' }} onRetry={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /sign in/i }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect((api.createTerminal as any).mock.calls[0][1].config).toEqual({ signIn: 'grok', accountId: 'b2' });
  });

  it('a frame with no account and no list: no sign-in control, a quiet loading line, and the list loads', async () => {
    (api.getAccounts as any).mockReturnValue(never());
    useAccounts.setState({ view: null, loading: false } as any);
    render(<SignedOutCard tab={b2Tab('antigravity')} auth={{ provider: 'antigravity', reason: 'Not signed in' }} onRetry={() => {}} />);
    expect(screen.getByText('Loading accounts…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sign in/i })).toBeNull();
    expect(api.cliSignInStart).not.toHaveBeenCalled();
    await waitFor(() => expect(api.getAccounts).toHaveBeenCalled());
  });

  it('a stale list that lacks the frame’s account loads again, and then names it', async () => {
    const fresh = { ...view, grok: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'b2', label: 'Second', isCli: false, addedAt: '2026-12-08' }], defaults: { ...view.defaults, grok: 'cli' } };
    (api.getAccounts as any).mockResolvedValue(fresh);
    useAccounts.setState({ view: { ...view, grok: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }], defaults: { ...view.defaults, grok: 'cli' } }, loading: false } as any);
    render(<SignedOutCard tab={b2Tab('grok')} auth={{ provider: 'grok', accountId: 'b2', reason: 'Not signed in' }} onRetry={() => {}} />);
    expect(screen.queryByText(/now runs on/)).toBeNull();
    expect(await screen.findByText('Second is signed out')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });
});
