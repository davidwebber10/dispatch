import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const api = vi.hoisted(() => ({
  installProvider: vi.fn(), installProgress: vi.fn(), recheckProviders: vi.fn(),
  cliSignInStart: vi.fn(), cliSignInStatus: vi.fn(), cliSignInCode: vi.fn(), cliSignInCancel: vi.fn(),
}));
vi.mock('../../api/client', () => ({ api }));

import { CliInstall, installPoll } from './CliInstall';
import { CliAppSignIn } from './CliAppSignIn';

const idle = { state: 'idle', step: null, percent: null, version: null, error: null };
const installed = { name: 'agy', installed: true, signedIn: false, version: '1.5.18' };

beforeEach(() => {
  vi.resetAllMocks();
  installPoll.ms = 10;
  api.installProgress.mockResolvedValue(idle);
  api.cliSignInStatus.mockResolvedValue({ session: null });
  api.cliSignInCancel.mockResolvedValue(undefined);
});
const show = (onStatus = vi.fn()) => { render(<CliInstall provider="agy" label="Antigravity" onStatus={onStatus} />); return onStatus; };

describe('CliInstall', () => {
  it('missing: says what Install does, in place of a shell command', () => {
    show();
    expect(screen.getByRole('button', { name: 'Install Antigravity' })).toBeEnabled();
    expect(screen.getByText(/Downloads Antigravity from Google/)).toBeInTheDocument();
    expect(screen.queryByText(/curl/)).not.toBeInTheDocument();
  });

  it('installing: shows the step and the download percent, then installed with the version', async () => {
    let finish: (v: unknown) => void = () => {};
    api.installProvider.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    api.installProgress.mockResolvedValueOnce(idle).mockResolvedValue({ ...idle, state: 'installing', step: 'Downloading', percent: 42 });
    const onStatus = show();
    fireEvent.click(screen.getByRole('button', { name: 'Install Antigravity' }));
    expect(screen.getByRole('button', { name: /Installing Antigravity/ })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42'));
    expect(screen.getByText('Downloading 42%')).toBeInTheDocument();
    finish({ ok: true, output: '', status: installed, loginCommand: 'agy' });
    expect(await screen.findByText('Antigravity is installed (version 1.5.18).')).toBeInTheDocument();
    expect(onStatus).toHaveBeenCalledWith(installed);
  });

  it('failed: shows the error text and Retry, and Retry installs again', async () => {
    api.installProvider
      .mockResolvedValueOnce({ ok: false, output: 'The checksum does not match.', status: { name: 'agy', installed: false, signedIn: false }, loginCommand: 'agy' })
      .mockResolvedValueOnce({ ok: true, output: '', status: installed, loginCommand: 'agy' });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Install Antigravity' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The checksum does not match.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/version 1\.5\.18/)).toBeInTheDocument();
    expect(api.installProvider).toHaveBeenCalledTimes(2);
  });

  it('finds a running install again after a reload', async () => {
    api.installProgress.mockResolvedValueOnce({ ...idle, state: 'installing', step: 'Unpacking' }).mockResolvedValue({ ...idle, state: 'installed', version: '1.5.18' });
    api.recheckProviders.mockResolvedValue([installed]);
    const onStatus = show();
    expect(await screen.findByText(/version 1\.5\.18/)).toBeInTheDocument();
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith(installed));
    expect(api.installProvider).not.toHaveBeenCalled();
  });

  it('keeps following when the long request drops while the install goes on', async () => {
    api.installProvider.mockRejectedValue(new Error('network'));
    api.installProgress.mockResolvedValueOnce(idle).mockResolvedValue({ ...idle, state: 'installing', step: 'Downloading', percent: 5 });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Install Antigravity' }));
    expect(await screen.findByText('Downloading 5%')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('CliAppSignIn', () => {
  const waiting = { id: 's1', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/x', error: null };
  const open = async (onDone = vi.fn()) => {
    api.cliSignInStart.mockResolvedValue(waiting);
    api.cliSignInStatus.mockResolvedValue({ session: waiting });
    render(<CliAppSignIn provider="agy" label="Antigravity" onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Antigravity' }));
    await screen.findByLabelText('Sign-in code');
    return onDone;
  };

  it('shows the Google link and a paste box, and finishes with the code', async () => {
    api.cliSignInCode.mockResolvedValue({ ...waiting, status: 'complete', url: null });
    const onDone = await open();
    expect(screen.getByRole('link', { name: /Open Google sign-in/ })).toHaveAttribute('href', waiting.url);
    fireEvent.change(screen.getByLabelText('Sign-in code'), { target: { value: ' abc ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    expect(await screen.findByText('Signed in to Antigravity.')).toBeInTheDocument();
    expect(api.cliSignInCode).toHaveBeenCalledWith('agy', 'abc', 's1');
    expect(onDone).toHaveBeenCalled();
  });

  it('shows why a code was refused, and offers to start again', async () => {
    api.cliSignInCode.mockResolvedValue({ ...waiting, status: 'error', url: null, error: 'Antigravity said: invalid_grant' });
    await open();
    fireEvent.change(screen.getByLabelText('Sign-in code'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('invalid_grant');
    expect(screen.getByRole('button', { name: 'Sign in to Antigravity' })).toBeInTheDocument();
  });

  it('Cancel stops the attempt', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.cliSignInCancel).toHaveBeenCalledWith('agy');
    expect(screen.getByRole('button', { name: 'Sign in to Antigravity' })).toBeInTheDocument();
  });
});
