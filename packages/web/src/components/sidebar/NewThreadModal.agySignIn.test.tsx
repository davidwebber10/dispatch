// Antigravity from nothing to a thread, with no terminal (owner, 2026-11-28: "dispatch needs to be
// able to log in too"): install in the New Thread window, sign in there with Google's page and the
// code, and the window's options (Project, Model, Start) come back once agy says signed in.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { within } from '@testing-library/react';
import { NewThreadModal } from './NewThreadModal';
import { api } from '../../api/client';
import { useProjects } from '../../stores/projects';
import { useTabs } from '../../stores/tabs';
import { useAccounts } from '../../stores/accounts';

vi.mock('../../api/client', () => ({
  api: {
    createTerminal: vi.fn().mockResolvedValue({ id: 't-new' }),
    recentCcSessions: vi.fn().mockResolvedValue([]),
    recentCodexSessions: vi.fn().mockResolvedValue([]),
    recheckProviders: vi.fn(),
    installProvider: vi.fn(),
    installProgress: vi.fn().mockResolvedValue(null),
    cliSignInStart: vi.fn(),
    cliSignInStatus: vi.fn(),
    cliSignInCode: vi.fn(),
    cliSignInCancel: vi.fn().mockResolvedValue(undefined),
    getHarnessSettings: vi.fn().mockResolvedValue({ settings: {}, opencodeKey: { secret: 'K', present: true }, opencodeModels: [] }),
    getAccounts: vi.fn().mockRejectedValue(new Error('no accounts route')),
    getUsageSummary: vi.fn().mockRejectedValue(new Error('none')),
    refreshUsage: vi.fn().mockRejectedValue(new Error('none')),
    accountsAdd: vi.fn().mockResolvedValue({ id: 'a2', label: 'Second' }),
    accountsAgyLogin: vi.fn(),
    accountsAgyLoginCode: vi.fn(),
    accountsAgyLoginStatus: vi.fn(),
    accountsAgyLoginCancel: vi.fn().mockResolvedValue(undefined),
    getGitStatus: vi.fn().mockResolvedValue({ branch: null, files: [] }),
  },
}));

const others = ['claude', 'codex', 'grok', 'opencode'].map((name) => ({ name, installed: true, signedIn: true }));
const agy = (installed: boolean, signedIn: boolean | 'unknown') => ({ name: 'agy', installed, signedIn, ...(installed ? { version: '1.5.19' } : {}) });
const GOOGLE = 'https://accounts.google.com/o/oauth2/auth?client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback';
const waiting = { id: 's1', status: 'awaiting_code', url: GOOGLE, error: null, createdAt: 'x' };

beforeEach(() => {
  vi.clearAllMocks();
  useProjects.setState({ sessions: [{ id: 's1', name: 'Alpha' }] } as never);
  useTabs.setState({ byProject: {}, loading: {} } as never);
  vi.spyOn(useTabs.getState(), 'loadTabs').mockResolvedValue(undefined as never);
  (api.cliSignInStatus as any).mockResolvedValue({ session: waiting });
});

describe('NewThreadModal: Antigravity install and sign-in in the app', () => {
  it('installs, signs in with Google and the code, then shows the project, the model and Start', async () => {
    (api.recheckProviders as any).mockResolvedValueOnce([...others, agy(false, false)]);
    (api.installProvider as any).mockResolvedValue({ ok: true, output: '', status: agy(true, false), loginCommand: '' });
    (api.cliSignInStart as any).mockResolvedValue(waiting);
    (api.cliSignInCode as any).mockResolvedValue({ ...waiting, status: 'complete', url: null });
    render(<NewThreadModal sessionId="s1" pickProject onClose={() => {}} onCreated={() => {}} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity Install' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Antigravity' }));

    // Installed and signed out: the sign-in card, still no options.
    expect(await screen.findByText(/Antigravity isn't signed in/)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Model' })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Antigravity' }));

    // Google's page opens in a new tab from the link; the CLI's own callback page shows the code.
    const link = await screen.findByRole('link', { name: /Open Google sign-in/ });
    expect(link).toHaveAttribute('href', GOOGLE);
    expect(link).toHaveAttribute('target', '_blank');

    (api.recheckProviders as any).mockResolvedValue([...others, agy(true, true)]);
    fireEvent.change(screen.getByLabelText('Sign-in code'), { target: { value: '4/0abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));

    await waitFor(() => expect(api.cliSignInCode).toHaveBeenCalledWith('agy', '4/0abc', 's1'));
    // Dispatch reads the sign-in again (fresh), and the window's options come back.
    await waitFor(() => expect(api.recheckProviders).toHaveBeenLastCalledWith(true));
    expect(await screen.findByRole('combobox', { name: 'Model' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Project' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /start new thread/i })).toBeInTheDocument();
    expect(screen.queryByText(/Antigravity isn't signed in/)).not.toBeInTheDocument();
  });

  it('a signed-in agy opens straight to the options, with the real Gemini models', async () => {
    (api.recheckProviders as any).mockResolvedValue([...others, agy(true, true)]);
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    fireEvent.click(await screen.findByRole('combobox', { name: 'Model' }));
    expect(screen.getByRole('option', { name: /Gemini 4 Hydrogen \(High\)/ })).toBeInTheDocument();
    expect(screen.queryByText(/Antigravity isn't signed in/)).not.toBeInTheDocument();
  });
});

// Plan 2026-12-08 Task 14: an added Antigravity account signs in here, with Google's page and the code,
// through the account's own routes (its HOME), then it is picked for the thread.
describe('NewThreadModal: Antigravity accounts', () => {
  const cli = { id: 'cli', label: 'CLI login', isCli: true, addedAt: null };
  const view = (extra: object[] = []) => ({ claude: [cli], codex: [cli], agy: [cli, ...extra], defaults: { claude: 'cli', codex: 'cli', agy: 'cli' }, addable: ['claude', 'codex', 'agy'] });
  const pickAccount = (label: RegExp) => {
    fireEvent.click(screen.getByRole('combobox', { name: 'Account' }));
    fireEvent.click(screen.getByRole('option', { name: label }));
  };
  const accountWaiting = { ...waiting, id: 'as1', accountId: 'a2' };

  beforeEach(() => {
    (api.recheckProviders as any).mockResolvedValue([...others, agy(true, true)]);
    (api.accountsAgyLogin as any).mockResolvedValue(accountWaiting);
    (api.accountsAgyLoginStatus as any).mockResolvedValue({ session: accountWaiting });
    (api.accountsAgyLoginCode as any).mockResolvedValue({ ...accountWaiting, status: 'complete', url: null });
  });

  it('adds an Antigravity account and signs it in here, then picks it', async () => {
    (api.getAccounts as any).mockResolvedValueOnce(view()).mockResolvedValue(view([{ id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: true }]));
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/Add account/);
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(api.accountsAdd).toHaveBeenCalledWith('agy', 'Second'));
    await waitFor(() => expect(api.accountsAgyLogin).toHaveBeenCalledWith('a2'));
    expect(await screen.findByRole('link', { name: /Open Google sign-in/ })).toHaveAttribute('href', GOOGLE);
    fireEvent.change(screen.getByLabelText('Sign-in code'), { target: { value: 'CODE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    await waitFor(() => expect(api.accountsAgyLoginCode).toHaveBeenCalledWith('a2', 'CODE', 'as1'));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Account' })).toHaveTextContent('Second'));
    expect(api.cliSignInStart).not.toHaveBeenCalled(); // never the CLI login's sign-in
    expect(api.createTerminal).not.toHaveBeenCalled(); // no sign-in thread
    fireEvent.click(screen.getByRole('button', { name: /start new thread/i }));
    await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
    expect((api.createTerminal as any).mock.calls[0][1]).toMatchObject({ type: 'antigravity', config: { accountId: 'a2' } });
  });

  // Review A3 (4.22.0): the shared account list loads again after the add, also when the sign-in is left.
  it('adding an Antigravity account loads the shared account list again, before the sign-in ends', async () => {
    useAccounts.setState({ view: view() as any, loading: false });
    (api.getAccounts as any).mockResolvedValueOnce(view()).mockResolvedValue(view([{ id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: false }]));
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/Add account/);
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(useAccounts.getState().view?.agy?.map((a) => a.id)).toEqual(['cli', 'a2']));
  });

  it('a picked Antigravity account that is not signed in shows its sign-in in the "account-signin" panel', async () => {
    (api.getAccounts as any).mockResolvedValue(view([{ id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: false }]));
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    await screen.findByRole('combobox', { name: 'Account' });
    pickAccount(/^Second/);
    const panel = await screen.findByTestId('account-signin');
    fireEvent.click(await within(panel).findByRole('button', { name: 'Sign in to Second' }));
    await waitFor(() => expect(api.accountsAgyLogin).toHaveBeenCalledWith('a2'));
    expect(await within(panel).findByRole('link', { name: /Open Google sign-in/ })).toBeInTheDocument();
    expect(api.cliSignInStart).not.toHaveBeenCalled();
  });

  it('the CLI login shows no account sign-in panel', async () => {
    (api.getAccounts as any).mockResolvedValue(view());
    render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    await screen.findByRole('combobox', { name: 'Account' });
    expect(screen.queryByTestId('account-signin')).toBeNull();
  });
});
