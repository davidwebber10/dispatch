// Antigravity from nothing to a thread, with no terminal (owner, 2026-11-28: "dispatch needs to be
// able to log in too"): install in the New Thread window, sign in there with Google's page and the
// code, and the window's options (Project, Model, Start) come back once agy says signed in.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NewThreadModal } from './NewThreadModal';
import { api } from '../../api/client';
import { useProjects } from '../../stores/projects';
import { useTabs } from '../../stores/tabs';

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
