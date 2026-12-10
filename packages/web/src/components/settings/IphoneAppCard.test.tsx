import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { IphoneAppCard } from './IphoneAppCard';
import { api, ApiError } from '../../api/client';

const SAVED = { configured: true, keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch' };

beforeEach(() => { vi.restoreAllMocks(); });

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('IphoneAppCard (Settings > Notifications > iPhone app)', () => {
  it('shows the saved key ids and holds no key text', async () => {
    vi.spyOn(api, 'getApnsKey').mockResolvedValue(SAVED);
    render(<IphoneAppCard />);
    expect(await screen.findByText(/ABC1234DEF/)).toBeInTheDocument();
    expect(screen.getByText('Key ABC1234DEF · Team TEAM123456 · com.example.dispatch')).toBeInTheDocument();
    expect(screen.getByText('Saved')).toBeInTheDocument();
    expect(screen.getByLabelText('Key file text')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Remove key' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'iPhone app' })).toBeInTheDocument();
  });

  it('with no key: Not set, and no Remove key button', async () => {
    vi.spyOn(api, 'getApnsKey').mockResolvedValue({ configured: false });
    render(<IphoneAppCard />);
    expect(await screen.findByText('Not set')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove key' })).toBeNull();
  });

  it('Save key is disabled until the four fields have text; it sends them and then clears the key field', async () => {
    vi.spyOn(api, 'getApnsKey').mockResolvedValue({ configured: false });
    const setApnsKey = vi.spyOn(api, 'setApnsKey').mockResolvedValue(SAVED);
    render(<IphoneAppCard />);
    await screen.findByText('Not set');
    const save = screen.getByRole('button', { name: 'Save key' });
    expect(save).toBeDisabled();
    type('Key ID', 'ABC1234DEF');
    type('Team ID', 'TEAM123456');
    type('Bundle ID', 'com.example.dispatch');
    expect(save).toBeDisabled();
    type('Key file text', 'PEM-TEXT');
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(setApnsKey).toHaveBeenCalledWith({ keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: 'PEM-TEXT' });
    await waitFor(() => expect(screen.getByLabelText('Key file text')).toHaveValue(''));
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.getByText('Key ABC1234DEF · Team TEAM123456 · com.example.dispatch')).toBeInTheDocument();
  });

  it("a refused key shows the daemon's message and keeps the fields", async () => {
    vi.spyOn(api, 'getApnsKey').mockResolvedValue({ configured: false });
    vi.spyOn(api, 'setApnsKey').mockRejectedValue(new ApiError('PUT /api/push/apns failed: 400 — bad_apns_key', 400, undefined, 'The key is not a P-256 private key.'));
    render(<IphoneAppCard />);
    await screen.findByText('Not set');
    type('Key ID', 'ABC1234DEF'); type('Team ID', 'TEAM123456'); type('Bundle ID', 'com.example.dispatch'); type('Key file text', 'PEM-TEXT');
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    expect(await screen.findByText('The key is not a P-256 private key.')).toBeInTheDocument();
    expect(screen.getByLabelText('Key file text')).toHaveValue('PEM-TEXT');
  });

  it('Remove key asks first, then removes it and shows Not set', async () => {
    vi.spyOn(api, 'getApnsKey').mockResolvedValue(SAVED);
    const del = vi.spyOn(api, 'deleteApnsKey').mockResolvedValue(undefined);
    render(<IphoneAppCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove key' }));
    expect(del).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove key' }));
    await waitFor(() => expect(del).toHaveBeenCalled());
    expect(await screen.findByText('Not set')).toBeInTheDocument();
  });

  it('Send a test says how many devices got it and why one failed', async () => {
    vi.spyOn(api, 'getApnsKey').mockResolvedValue(SAVED);
    vi.spyOn(api, 'testApns').mockResolvedValue({ sent: 1, failed: [{ deviceId: 'd2', reason: 'BadDeviceToken' }] });
    render(<IphoneAppCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send a test' }));
    expect(await screen.findByText('Sent to 1 device. 1 failed: BadDeviceToken.')).toBeInTheDocument();
  });

  it('Send a test: more than one device, no device, and no key', async () => {
    vi.spyOn(api, 'getApnsKey').mockResolvedValue(SAVED);
    const test = vi.spyOn(api, 'testApns').mockResolvedValue({ sent: 2, failed: [] });
    render(<IphoneAppCard />);
    const btn = await screen.findByRole('button', { name: 'Send a test' });
    fireEvent.click(btn);
    expect(await screen.findByText('Sent to 2 devices.')).toBeInTheDocument();
    test.mockResolvedValue({ sent: 0, failed: [] });
    fireEvent.click(btn);
    expect(await screen.findByText('No iPhone is registered yet. Open the app one time.')).toBeInTheDocument();
    test.mockRejectedValue(new ApiError('POST /api/push/apns/test failed: 409 — apns_not_configured', 409));
    fireEvent.click(btn);
    expect(await screen.findByText('Save a key first.')).toBeInTheDocument();
  });

  it('shows nothing when the daemon refuses the route', async () => {
    const get = vi.spyOn(api, 'getApnsKey').mockRejectedValue(new ApiError('GET /api/push/apns failed: 404', 404));
    render(<IphoneAppCard />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole('group', { name: 'iPhone app' })).toBeNull();
  });
});
