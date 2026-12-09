import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { AccountsSection, AGY_KEYCHAIN_NOTE, agyKeychainNote } from './AccountsSection';
import { codexLoginTiming } from './CodexLogin';
import { api } from '../../api/client';
import { useProjects } from '../../stores/projects';
import { useTabs } from '../../stores/tabs';
import { useAccounts } from '../../stores/accounts';
import { signInKey, useSignInRecovered } from '../../stores/signInRecovered';
import type { AccountsView } from '../../api/types';

const view = (): AccountsView => ({
  claude: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'w1', label: 'Work', email: 'me@work.com', plan: 'Max', isCli: false, addedAt: '2026-11-06T00:00:00Z' }],
  codex: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'p9', label: 'Personal', isCli: false, addedAt: '2026-11-06T00:00:00Z', signedIn: false }],
  defaults: { claude: 'w1', codex: 'cli' },
});

beforeEach(() => {
  vi.spyOn(api, 'getAccounts').mockResolvedValue(view());
  useProjects.setState({ sessions: [{ id: 'P', name: 'Proj', workingDir: '/p' }] as any, activeId: 'P' } as any);
  vi.spyOn(useTabs.getState(), 'loadTabs').mockResolvedValue(undefined as any);
});
afterEach(() => { vi.restoreAllMocks(); });

/** Opens an account's own page from its row (2026-11-07 redesign). */
const openAccount = async (name: string, provider: string, id: string) => {
  fireEvent.click(await screen.findByRole('button', { name }));
  return screen.findByTestId(`account-detail-${provider}-${id}`);
};

// Spec 2026-11-23 (one source for the Claude login), section 4: what the owner can tell apart.
describe('<AccountsSection> connectors and what the default covers', () => {
  it('says that a saved sign-in has no claude.ai connectors and that the CLI login has them', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue({
      ...view(),
      claude: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, kind: 'cli', addedAt: null }, { id: 'w1', label: 'Work', isCli: false, kind: 'saved', addedAt: '2026-11-06T00:00:00Z' }],
    });
    render(<AccountsSection />);
    const work = await openAccount('Claude: Work', 'claude', 'w1');
    expect(within(work).getByTestId('account-connectors')).toHaveTextContent('No claude.ai connectors. Threads on this login cannot use your mail, calendar or chat connectors.');
  });

  it('the CLI login says it has the connectors of this computer; an older daemon that sends no kind shows no line', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue({
      ...view(),
      claude: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, kind: 'cli', addedAt: null }, { id: 'w1', label: 'Work', isCli: false, addedAt: '2026-11-06T00:00:00Z' }],
    });
    const { unmount } = render(<AccountsSection />);
    const cli = await openAccount('Claude: CLI login (this computer)', 'claude', 'cli');
    expect(within(cli).getByTestId('account-connectors')).toHaveTextContent('Has the claude.ai connectors of this computer’s Claude login.');
    unmount();
    render(<AccountsSection />);
    const work = await openAccount('Claude: Work', 'claude', 'w1');
    expect(within(work).queryByTestId('account-connectors')).toBeNull();
  });

  it('the page says what follows the default account', async () => {
    render(<AccountsSection />);
    expect(await screen.findByText(/New threads, scheduled jobs, Chat and thread titles use the default account/)).toBeInTheDocument();
  });
});

describe('<AccountsSection>', () => {
  it('lists every account as a row under its harness: email and plan on one line, Default as the value, the sign-in state', async () => {
    render(<AccountsSection />);
    expect(await screen.findByText('Work')).toBeInTheDocument();
    expect(screen.getByText(/me@work.com · Max/)).toBeInTheDocument();
    expect(screen.getByTestId('account-claude-w1')).toHaveTextContent('Default');
    expect(screen.getByTestId('account-claude-cli')).not.toHaveTextContent('Default');
    expect(screen.getByTestId('account-codex-p9')).toHaveTextContent('Not signed in');
    // No per-row action buttons: they live on the account's page.
    expect(screen.queryByRole('button', { name: 'Remove Work' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rename Work' })).toBeNull();
  });

  it('lists Grok and Antigravity when the daemon sends them; no Add for a provider that is not addable', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue({
      ...view(),
      grok: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }],
      agy: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }],
      defaults: { claude: 'w1', codex: 'cli', grok: 'cli', agy: 'cli' },
      addable: ['claude', 'codex'],
    });
    render(<AccountsSection />);
    expect(await screen.findByRole('group', { name: 'Grok' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Antigravity' })).toBeInTheDocument();
    expect(screen.getByTestId('account-grok-cli')).toHaveTextContent('Default');
    expect(screen.queryByRole('button', { name: 'Add Grok account' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add Antigravity account' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add Codex account' })).toBeInTheDocument();
  });

  // Plan 2026-12-08 Task 10: a Grok account is a folder; its sign-in is the "Sign in — Grok" thread of that account.
  const withGrok = (extra: object[] = []): AccountsView => ({
    ...view(),
    grok: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, ...extra] as any,
    defaults: { claude: 'w1', codex: 'cli', grok: 'cli' },
    addable: ['claude', 'codex', 'grok'],
  });

  it('adding a Grok account makes its row, then opens its sign-in thread in the project', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withGrok());
    const add = vi.spyOn(api, 'accountsAdd').mockResolvedValue({ id: 'g2', label: 'Second' });
    const create = vi.spyOn(api, 'createTerminal').mockResolvedValue({ id: 'signin-g2' } as any);
    render(<AccountsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Grok account' }));
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(add).toHaveBeenCalledWith('grok', 'Second'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('P', { type: 'shell', label: 'Sign in — Grok (Second)', config: { signIn: 'grok', accountId: 'g2' } }));
    await waitFor(() => expect(screen.queryByLabelText('Account name')).toBeNull());
  });

  it('adding a Grok account with no project makes no thread and says what to do', async () => {
    useProjects.setState({ sessions: [], activeId: null } as any);
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withGrok());
    const add = vi.spyOn(api, 'accountsAdd').mockResolvedValue({ id: 'g2', label: 'Second' });
    const create = vi.spyOn(api, 'createTerminal');
    render(<AccountsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Grok account' }));
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(add).toHaveBeenCalledWith('grok', 'Second'));
    expect(await screen.findByText('Open a project, then use Sign in on this account.')).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it('the page of a Grok account with no login has the row Sign in to Grok, which opens its sign-in thread', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withGrok([{ id: 'g2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: false }]));
    const create = vi.spyOn(api, 'createTerminal').mockResolvedValue({ id: 'signin-g2' } as any);
    render(<AccountsSection />);
    expect(await screen.findByTestId('account-grok-g2')).toHaveTextContent('Not signed in');
    const page = await openAccount('Grok: Second', 'grok', 'g2');
    expect(within(page).getByText('Sign in to Grok')).toBeInTheDocument();
    fireEvent.click(within(page).getByRole('button', { name: 'Sign in again to Second' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('P', { type: 'shell', label: 'Sign in — Grok (Second)', config: { signIn: 'grok', accountId: 'g2' } }));
  });

  it('the Grok CLI login has no Sign in row', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withGrok());
    render(<AccountsSection />);
    const page = await openAccount('Grok: CLI login (this computer)', 'grok', 'cli');
    expect(within(page).queryByText('Sign in to Grok')).toBeNull();
  });

  // Plan 2026-12-08 Task 14: an Antigravity account signs in here with Google's page and the code.
  const withAgy = (extra: object[] = []): AccountsView => ({
    ...view(),
    agy: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, ...extra] as any,
    defaults: { claude: 'w1', codex: 'cli', agy: 'cli' },
    addable: ['claude', 'codex', 'agy'],
  });
  const waitingAgy = { id: 'as1', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?x=1', error: null } as any;

  it('the page of an Antigravity account with no login has the row Sign in to Antigravity, which signs that account in', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withAgy([{ id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: false }]));
    const login = vi.spyOn(api, 'accountsAgyLogin').mockResolvedValue(waitingAgy);
    vi.spyOn(api, 'accountsAgyLoginStatus').mockResolvedValue({ session: waitingAgy });
    const cliStart = vi.spyOn(api, 'cliSignInStart');
    render(<AccountsSection />);
    expect(await screen.findByTestId('account-agy-a2')).toHaveTextContent('Not signed in');
    const page = await openAccount('Antigravity: Second', 'agy', 'a2');
    expect(within(page).getByText('Sign in to Antigravity')).toBeInTheDocument();
    fireEvent.click(await within(page).findByRole('button', { name: 'Sign in to Second' }));
    await waitFor(() => expect(login).toHaveBeenCalledWith('a2'));
    expect(cliStart).not.toHaveBeenCalled();
  });

  it('outcome K: the page of an added Antigravity account says what its threads cannot read; the CLI login does not', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withAgy([{ id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: true }]));
    const { unmount } = render(<AccountsSection />);
    const page = await openAccount('Antigravity: Second', 'agy', 'a2');
    expect(within(page).getByText('Keychain')).toBeInTheDocument();
    expect(within(page).getByText(AGY_KEYCHAIN_NOTE)).toBeInTheDocument();
    unmount();
    render(<AccountsSection />);
    const cli = await openAccount('Antigravity: CLI login (this computer)', 'agy', 'cli');
    expect(within(cli).queryByText('Keychain')).toBeNull();
  });

  it('adding an Antigravity account: the sheet states the keychain cost, makes the account, then signs it in here', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withAgy());
    const add = vi.spyOn(api, 'accountsAdd').mockResolvedValue({ id: 'a2', label: 'Second' });
    const login = vi.spyOn(api, 'accountsAgyLogin').mockResolvedValue(waitingAgy);
    vi.spyOn(api, 'accountsAgyLoginStatus').mockResolvedValue({ session: waitingAgy });
    const code = vi.spyOn(api, 'accountsAgyLoginCode').mockResolvedValue({ ...waitingAgy, status: 'complete', url: null });
    render(<AccountsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Antigravity account' }));
    expect(screen.getByText(AGY_KEYCHAIN_NOTE)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(add).toHaveBeenCalledWith('agy', 'Second'));
    await waitFor(() => expect(login).toHaveBeenCalledWith('a2'));
    fireEvent.change(await screen.findByLabelText('Sign-in code'), { target: { value: 'CODE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    await waitFor(() => expect(code).toHaveBeenCalledWith('a2', 'CODE', 'as1'));
    await waitFor(() => expect(screen.queryByLabelText('Account name')).toBeNull());
  });

  it('outcome N gives no keychain sentence; outcome K gives it', () => {
    expect(agyKeychainNote(true)).toBeNull();
    expect(agyKeychainNote(false)).toBe(AGY_KEYCHAIN_NOTE);
    expect(AGY_KEYCHAIN_NOTE).toBe('Threads on this account cannot read your macOS keychain. A tool that keeps its login there (gh, git over HTTPS with the keychain helper) is signed out in them. SSH keys and files work.');
  });

  it('an older daemon with no grok list shows no Grok group', async () => {
    render(<AccountsSection />);
    await screen.findByText('Work');
    expect(screen.queryByRole('group', { name: 'Grok' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Antigravity' })).toBeNull();
  });

  it('the CLI login has no Remove on its page', async () => {
    render(<AccountsSection />);
    const page = await openAccount('Claude: CLI login (this computer)', 'claude', 'cli');
    expect(within(page).queryByRole('button', { name: 'Remove account' })).toBeNull();
    expect(page).toHaveTextContent(/signed in on the daemon's computer/);
  });

  it('makes another account the default from its page', async () => {
    const setDefault = vi.spyOn(api, 'accountsSetDefault').mockResolvedValue({ claude: 'cli', codex: 'cli' });
    render(<AccountsSection />);
    const page = await openAccount('Claude: CLI login (this computer)', 'claude', 'cli');
    fireEvent.click(within(page).getByRole('button', { name: 'Make CLI login (this computer) the default' }));
    await waitFor(() => expect(setDefault).toHaveBeenCalledWith('claude', 'cli'));
  });

  it('removing an account from its page names the threads that revert to the default, then returns to the list', async () => {
    const remove = vi.spyOn(api, 'accountsRemove').mockResolvedValue({ unpinned: 2 });
    vi.spyOn(api, 'accountsThreads').mockResolvedValue([{ id: 't1', label: 'Fix login', sessionId: 'P' }, { id: 't2', label: 'Docs', sessionId: 'P' }]);
    render(<AccountsSection />);
    const page = await openAccount('Claude: Work', 'claude', 'w1');
    fireEvent.click(within(page).getByRole('button', { name: 'Remove account' }));
    const notice = await screen.findByText(/2 threads run on "Work": "Fix login", "Docs"\. They will use "CLI login \(this computer\)" the next time they start\./);
    expect(notice).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('claude', 'w1'));
    await waitFor(() => expect(screen.queryByTestId('account-detail-claude-w1')).toBeNull());
  });

  it('renames an account on its page (2026-11-06)', async () => {
    const rename = vi.spyOn(api, 'accountsRename').mockResolvedValue(view());
    render(<AccountsSection />);
    const page = await openAccount('Claude: Work', 'claude', 'w1');
    const input = within(page).getByLabelText('New name') as HTMLInputElement;
    expect(input.value).toBe('Work');
    fireEvent.change(input, { target: { value: 'Side' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(rename).toHaveBeenCalledWith('claude', 'w1', 'Side'));
  });

  it('the CLI login renames from an empty field (empty restores the stock name)', async () => {
    const rename = vi.spyOn(api, 'accountsRename').mockResolvedValue(view());
    render(<AccountsSection />);
    const page = await openAccount('Claude: CLI login (this computer)', 'claude', 'cli');
    const input = within(page).getByLabelText('New name') as HTMLInputElement;
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: 'Laptop' } });
    fireEvent.click(within(page).getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(rename).toHaveBeenCalledWith('claude', 'cli', 'Laptop'));
  });

  it('shows the thread count under an account that threads are pinned to', async () => {
    const v = view();
    v.claude[1].threadCount = 3;
    vi.spyOn(api, 'getAccounts').mockResolvedValue(v);
    render(<AccountsSection />);
    expect(await screen.findByText(/me@work.com · Max · 3 threads/)).toBeInTheDocument();
  });

  it('adding a Codex account makes its folder and signs it in right here with the device code (no thread, nothing to paste)', async () => {
    codexLoginTiming.pollMs = 10;
    vi.spyOn(api, 'accountsAddCodex').mockResolvedValue({ id: 'n1', label: 'Second' });
    const login = vi.spyOn(api, 'accountsCodexLogin').mockResolvedValue({ accountId: 'n1', status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345', error: null, createdAt: 'x' });
    vi.spyOn(api, 'accountsCodexLoginStatus').mockResolvedValue({ accountId: 'n1', status: 'complete', url: null, code: null, error: null, createdAt: 'x' });
    const create = vi.spyOn(api, 'createTerminal');
    render(<AccountsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Codex account' }));
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(login).toHaveBeenCalledWith('n1'));
    // Complete: the panel closes and the list reloads.
    await waitFor(() => expect(screen.queryByLabelText('Account name')).toBeNull());
    expect(create).not.toHaveBeenCalled();
    codexLoginTiming.pollMs = 2000;
  });

  it('a Codex account with no login offers Sign in again on its page, which starts the device sign-in for it', async () => {
    const login = vi.spyOn(api, 'accountsCodexLogin').mockResolvedValue({ accountId: 'p9', status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345', error: null, createdAt: 'x' });
    vi.spyOn(api, 'accountsCodexLoginStatus').mockResolvedValue({ accountId: 'p9', status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345', error: null, createdAt: 'x' });
    render(<AccountsSection />);
    const page = await openAccount('Codex: Personal', 'codex', 'p9');
    fireEvent.click(within(page).getByRole('button', { name: 'Sign in again to Personal' }));
    await waitFor(() => expect(login).toHaveBeenCalledWith('p9'));
    expect(await screen.findByText('ABCD-12345')).toBeInTheDocument();
  });

  it('only an account with no login gets Sign in again: not the CLI login', async () => {
    render(<AccountsSection />);
    const page = await openAccount('Codex: CLI login (this computer)', 'codex', 'cli');
    expect(within(page).queryByRole('button', { name: /Sign in again/ })).toBeNull();
  });

  it('adding a Claude account starts the headless login for a new account', async () => {
    const start = vi.spyOn(api, 'accountsClaudeLogin').mockResolvedValue({ id: 'l1', status: 'awaiting_code', url: 'https://claude.ai/x', error: null, createdAt: 'x' });
    render(<AccountsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Claude account' }));
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Side' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log in to the new Claude account' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('Side'));
    expect(await screen.findByText(/Open the Claude login page/)).toBeInTheDocument();
  });
});

// W1-H (2026-11-09): what each Claude sign-in can do for the usage figures, and the next step.
describe('<AccountsSection> usage access (W1-H)', () => {
  const withAccess = (id: string, usageAccess: { state: 'ok' | 'sign-in-needed' | 'not-available' | 'rate-limited'; lastOkAt: number | null }): AccountsView => {
    const v = view();
    v.claude = v.claude.map((a) => (a.id === id ? { ...a, usageAccess } : a));
    return v;
  };

  it('an account with sign-in-needed shows the Sign in again button and it starts the login for that account id', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withAccess('w1', { state: 'sign-in-needed', lastOkAt: null }));
    const login = vi.spyOn(api, 'accountsClaudeLogin').mockResolvedValue({ status: 'awaiting_code', url: 'https://claude.ai/oauth/x', error: null } as never);
    render(<AccountsSection />);
    // The list says it on the row.
    expect(await screen.findByTestId('account-claude-w1')).toHaveTextContent('Sign in again');
    const page = await openAccount('Claude: Work', 'claude', 'w1');
    expect(page).toHaveTextContent('Sign in again to see usage for this account');
    fireEvent.click(within(page).getByRole('button', { name: 'Sign in again to Work' }));
    await waitFor(() => expect(login).toHaveBeenCalledWith('Work', 'w1'));
    // The existing Claude login flow: the link to open and the code to paste.
    expect(await within(page).findByText(/Open the Claude login page/)).toBeInTheDocument();
  });

  it('the CLI login with sign-in-needed names the computer to sign in on, and has no button', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withAccess('cli', { state: 'sign-in-needed', lastOkAt: null }));
    render(<AccountsSection />);
    const page = await openAccount('Claude: CLI login (this computer)', 'claude', 'cli');
    expect(page).toHaveTextContent(/Sign in again on the daemon's computer/);
    expect(within(page).queryByRole('button', { name: /^Sign in again/ })).toBeNull();
  });

  it('an account with not-available shows the note and no error style', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withAccess('w1', { state: 'not-available', lastOkAt: null }));
    render(<AccountsSection />);
    const row = await screen.findByTestId('account-claude-w1');
    expect(row).not.toHaveTextContent('Sign in again');
    expect(within(row).queryByTestId('status-mark')).toBeNull(); // no warning mark on the row
    const page = await openAccount('Claude: Work', 'claude', 'w1');
    const note = within(page).getByTestId('usage-access-note');
    expect(note).toHaveTextContent('This sign-in can run threads. It cannot read usage figures.');
    expect(note.outerHTML).not.toMatch(/status-red|status-yellow/);
    expect(within(page).queryByRole('alert')).toBeNull();
    expect(within(page).queryByRole('button', { name: /^Sign in again/ })).toBeNull();
  });

  it('a rate-limited account says when usage was last read, and Check again asks the daemon', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withAccess('w1', { state: 'rate-limited', lastOkAt: Date.now() - 12 * 60_000 }));
    const check = vi.spyOn(api, 'accountsCheckUsage').mockResolvedValue({ ok: true });
    render(<AccountsSection />);
    const page = await openAccount('Claude: Work', 'claude', 'w1');
    expect(within(page).getByTestId('usage-access-note')).toHaveTextContent('Updated 12 min ago');
    fireEvent.click(within(page).getByRole('button', { name: 'Check usage again for Work' }));
    await waitFor(() => expect(check).toHaveBeenCalledWith('w1'));
  });

  it('an account whose usage reads work shows no usage note', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withAccess('w1', { state: 'ok', lastOkAt: Date.now() }));
    render(<AccountsSection />);
    const page = await openAccount('Claude: Work', 'claude', 'w1');
    expect(within(page).queryByTestId('usage-access-note')).toBeNull();
  });
});

// Spec 2026-11-24 (a full sign-in for a Claude account): an account can keep its claude.ai connectors.
describe('<AccountsSection> a Claude account with a full sign-in', () => {
  const session = { id: 'l1', status: 'awaiting_code' as const, url: 'https://claude.com/x', error: null, createdAt: 'x' };
  const withFull = (claude: AccountsView['claude'] = view().claude): AccountsView => ({ ...view(), claude, claudeFullSignIn: true });

  it('the add sheet offers both kinds, the full sign-in first and selected, and starts that one', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withFull());
    const start = vi.spyOn(api, 'accountsClaudeLogin').mockResolvedValue(session);
    render(<AccountsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Claude account' }));
    const kinds = screen.getByRole('radiogroup', { name: 'Kind of sign-in' });
    const full = within(kinds).getByRole('radio', { name: /Full sign-in/ });
    expect(full).toBeChecked();
    expect(kinds).toHaveTextContent('Keeps the claude.ai connectors of this account');
    expect(kinds).toHaveTextContent('It runs the model and has no claude.ai connectors');
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Team' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log in to the new Claude account' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('Team', undefined, 'folder'));
  });

  it('"Model only" starts the sign-in that Dispatch keeps', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withFull());
    const start = vi.spyOn(api, 'accountsClaudeLogin').mockResolvedValue(session);
    render(<AccountsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Claude account' }));
    fireEvent.click(screen.getByRole('radio', { name: /Model only/ }));
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Side' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log in to the new Claude account' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('Side'));
  });

  it('a daemon that does not offer the full sign-in shows no choice', async () => {
    render(<AccountsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Claude account' }));
    expect(screen.queryByRole('radiogroup', { name: 'Kind of sign-in' })).toBeNull();
  });

  it('an account with a full sign-in says that it has the connectors of that account', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withFull([...view().claude, { id: 'f1', label: 'Team', isCli: false, kind: 'folder', addedAt: '2026-11-24T00:00:00Z', signedIn: true }]));
    render(<AccountsSection />);
    const page = await openAccount('Claude: Team', 'claude', 'f1');
    expect(within(page).getByTestId('account-connectors')).toHaveTextContent('Has the claude.ai connectors of this account.');
    expect(within(page).queryByRole('button', { name: 'Sign in again to Team' })).toBeNull();
  });

  it('a signed-out full sign-in says so in the list and offers the sign-in for that account', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(withFull([...view().claude, { id: 'f1', label: 'Team', isCli: false, kind: 'folder', addedAt: '2026-11-24T00:00:00Z', signedIn: false }]));
    const start = vi.spyOn(api, 'accountsClaudeLogin').mockResolvedValue(session);
    render(<AccountsSection />);
    expect(await screen.findByRole('button', { name: 'Claude: Team' })).toHaveTextContent('Not signed in');
    const page = await openAccount('Claude: Team', 'claude', 'f1');
    fireEvent.click(within(page).getByRole('button', { name: 'Sign in again to Team' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('Team', 'f1'));
  });
});

// Review A3 (4.22.0): the shared account list (the thread menu, the signed-out card) loads again after
// every change here, so a new account is known at once (its "Switch account…", its card).
describe('<AccountsSection> keeps the shared account list fresh', () => {
  const stale: AccountsView = { ...view(), grok: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }], defaults: { claude: 'w1', codex: 'cli', grok: 'cli' }, addable: ['claude', 'codex', 'grok', 'agy'] };
  const fresh: AccountsView = { ...stale, grok: [...stale.grok!, { id: 'g2', label: 'Second', isCli: false, addedAt: '2026-12-08', signedIn: false }] };
  const shared = () => useAccounts.getState().view?.grok?.map((a) => a.id);
  beforeEach(() => { useAccounts.setState({ view: stale, loading: false }); });

  it('after an add', async () => {
    const get = vi.spyOn(api, 'getAccounts').mockResolvedValue(stale);
    vi.spyOn(api, 'accountsAdd').mockImplementation(async () => { get.mockResolvedValue(fresh); return { id: 'g2', label: 'Second' }; });
    vi.spyOn(api, 'createTerminal').mockResolvedValue({ id: 'signin-g2' } as any);
    render(<AccountsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Grok account' }));
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and sign in' }));
    await waitFor(() => expect(shared()).toEqual(['cli', 'g2']));
  });

  it('after a remove, a rename and a set-default', async () => {
    const get = vi.spyOn(api, 'getAccounts').mockResolvedValue(fresh);
    vi.spyOn(api, 'accountsThreads').mockResolvedValue([]);
    vi.spyOn(api, 'accountsRemove').mockImplementation(async () => { get.mockResolvedValue(stale); return { unpinned: 0 }; });
    render(<AccountsSection />);
    let page = await openAccount('Grok: Second', 'grok', 'g2');
    // Set-default: the shared list hears it.
    vi.spyOn(api, 'accountsSetDefault').mockImplementation(async () => { get.mockResolvedValue({ ...fresh, defaults: { ...fresh.defaults, grok: 'g2' } }); return {} as any; });
    fireEvent.click(within(page).getByRole('button', { name: 'Make Second the default' }));
    await waitFor(() => expect(useAccounts.getState().view?.defaults.grok).toBe('g2'));
    // Rename.
    vi.spyOn(api, 'accountsRename').mockImplementation(async () => { get.mockResolvedValue({ ...fresh, grok: [fresh.grok![0], { ...fresh.grok![1], label: 'Side' }] }); return fresh; });
    page = await screen.findByTestId('account-detail-grok-g2');
    const input = within(page).getByLabelText('New name');
    fireEvent.change(input, { target: { value: 'Side' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(useAccounts.getState().view?.grok?.[1]?.label).toBe('Side'));
    // Remove.
    page = await screen.findByTestId('account-detail-grok-g2');
    fireEvent.click(within(page).getByRole('button', { name: 'Remove account' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(shared()).toEqual(['cli']));
  });

  it('after a finished Antigravity sign-in on the account page', async () => {
    const agy = (signedIn: boolean): AccountsView => ({ ...view(), agy: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn }], defaults: { claude: 'w1', codex: 'cli', agy: 'cli' } });
    const get = vi.spyOn(api, 'getAccounts').mockResolvedValue(agy(false));
    useAccounts.setState({ view: agy(false), loading: false });
    const waiting = { id: 'as1', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?x=1', error: null } as any;
    vi.spyOn(api, 'accountsAgyLogin').mockResolvedValue(waiting);
    vi.spyOn(api, 'accountsAgyLoginStatus').mockResolvedValue({ session: waiting });
    vi.spyOn(api, 'accountsAgyLoginCode').mockImplementation(async () => { get.mockResolvedValue(agy(true)); return { ...waiting, status: 'complete', url: null }; });
    render(<AccountsSection />);
    const page = await openAccount('Antigravity: Second', 'agy', 'a2');
    fireEvent.click(await within(page).findByRole('button', { name: 'Sign in to Second' }));
    fireEvent.change(await screen.findByLabelText('Sign-in code'), { target: { value: 'CODE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    await waitFor(() => expect(useAccounts.getState().view?.agy?.[1]?.signedIn).toBe(true));
  });
});

// Review A4 (4.22.0): Remove of an Antigravity account moves the files that threads wrote in its home
// folder out first. The confirm says so, and the result says where they went.
describe('<AccountsSection> removing an Antigravity account', () => {
  const agyView = (): AccountsView => ({ ...view(), agy: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: true }], defaults: { claude: 'w1', codex: 'cli', agy: 'cli' } });

  it('the confirm says the files are kept, and the result names the folder and the count', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue(agyView());
    vi.spyOn(api, 'accountsThreads').mockResolvedValue([]);
    vi.spyOn(api, 'accountsRemove').mockResolvedValue({ unpinned: 0, kept: { dir: '/d/removed-accounts/agy-a2-20261209-101500', count: 3 } });
    render(<AccountsSection />);
    const page = await openAccount('Antigravity: Second', 'agy', 'a2');
    fireEvent.click(within(page).getByRole('button', { name: 'Remove account' }));
    expect(await screen.findByText(/Files that threads wrote in this account's home folder are moved to the folder removed-accounts in the Dispatch data folder\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText("3 files that threads wrote in this account's home folder are moved to /d/removed-accounts/agy-a2-20261209-101500.")).toBeInTheDocument();
  });

  it('a Claude account: the confirm does not speak of kept files', async () => {
    vi.spyOn(api, 'accountsThreads').mockResolvedValue([]);
    render(<AccountsSection />);
    const page = await openAccount('Claude: Work', 'claude', 'w1');
    fireEvent.click(within(page).getByRole('button', { name: 'Remove account' }));
    await screen.findByText(/No thread is set to "Work"/);
    expect(screen.queryByText(/removed-accounts/)).toBeNull();
  });
});

// Review A8 (4.22.0): a sign-in in Settings reaches the signed-out card of that account. The card's
// frame names the thread type (`antigravity`); Settings names the account provider (`agy`).
describe('<AccountsSection> a finished Antigravity sign-in reaches the signed-out cards', () => {
  it('the card of an antigravity thread on that account hears it', async () => {
    useSignInRecovered.setState({ at: {} });
    const agy: AccountsView = { ...view(), agy: [{ id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null }, { id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: false }], defaults: { claude: 'w1', codex: 'cli', agy: 'cli' } };
    vi.spyOn(api, 'getAccounts').mockResolvedValue(agy);
    const waiting = { id: 'as1', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?x=1', error: null } as any;
    vi.spyOn(api, 'accountsAgyLogin').mockResolvedValue(waiting);
    vi.spyOn(api, 'accountsAgyLoginStatus').mockResolvedValue({ session: waiting });
    vi.spyOn(api, 'accountsAgyLoginCode').mockResolvedValue({ ...waiting, status: 'complete', url: null });
    render(<AccountsSection />);
    const page = await openAccount('Antigravity: Second', 'agy', 'a2');
    fireEvent.click(await within(page).findByRole('button', { name: 'Sign in to Second' }));
    fireEvent.change(await screen.findByLabelText('Sign-in code'), { target: { value: 'CODE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    // The key that SignedOutCard reads for a frame { provider: 'antigravity', accountId: 'a2' }.
    await waitFor(() => expect(useSignInRecovered.getState().at[signInKey('antigravity', 'a2')]).toBeGreaterThan(0));
  });
});

// Review A11c (4.22.0): a login that expired has a path in Settings. The page of an added Grok or
// Antigravity account that is signed in has a quiet "Sign in again", which starts the sign-in of THAT account.
describe('<AccountsSection> Sign in again for a signed-in Grok or Antigravity account', () => {
  const cli = { id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null };
  it('Grok: opens the sign-in thread of that account', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue({ ...view(), grok: [cli, { id: 'g2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: true }], defaults: { claude: 'w1', codex: 'cli', grok: 'cli' } });
    const create = vi.spyOn(api, 'createTerminal').mockResolvedValue({ id: 'signin-g2' } as any);
    render(<AccountsSection />);
    const page = await openAccount('Grok: Second', 'grok', 'g2');
    expect(within(page).queryByText('Sign in to Grok')).toBeNull(); // not the "no login yet" row
    fireEvent.click(within(page).getByRole('button', { name: 'Sign in again to Second' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('P', { type: 'shell', label: 'Sign in — Grok (Second)', config: { signIn: 'grok', accountId: 'g2' } }));
  });

  it('Antigravity: starts the sign-in of that account, never the CLI login', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue({ ...view(), agy: [cli, { id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: '2026-12-08', signedIn: true }], defaults: { claude: 'w1', codex: 'cli', agy: 'cli' } });
    const waiting = { id: 'as1', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?x=1', error: null } as any;
    const login = vi.spyOn(api, 'accountsAgyLogin').mockResolvedValue(waiting);
    vi.spyOn(api, 'accountsAgyLoginStatus').mockResolvedValue({ session: waiting });
    const cliStart = vi.spyOn(api, 'cliSignInStart');
    render(<AccountsSection />);
    const page = await openAccount('Antigravity: Second', 'agy', 'a2');
    fireEvent.click(within(page).getByRole('button', { name: 'Sign in again to Second' }));
    await waitFor(() => expect(login).toHaveBeenCalledWith('a2'));
    expect(cliStart).not.toHaveBeenCalled();
  });

  it('the CLI login has no Sign in again here', async () => {
    vi.spyOn(api, 'getAccounts').mockResolvedValue({ ...view(), grok: [cli], defaults: { claude: 'w1', codex: 'cli', grok: 'cli' } });
    render(<AccountsSection />);
    const page = await openAccount('Grok: CLI login (this computer)', 'grok', 'cli');
    expect(within(page).queryByRole('button', { name: /Sign in again/ })).toBeNull();
  });
});
