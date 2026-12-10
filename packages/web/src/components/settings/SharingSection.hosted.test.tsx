// Settings > Sharing with the free hosted relay (docs/superpowers/specs/2026-12-01-hosted-relay-design.md, Part A).
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shareApi } from '../../api/share';
import { shareSettingsFixture } from '../../test/shareFixture';
import { SharingSection } from './SharingSection';

beforeEach(() => { vi.restoreAllMocks(); });

const free = shareSettingsFixture({ configured: true, url: null, hosted: true, hostedUrl: 'https://lookwith.me' });

describe('Settings > Sharing on the free relay', () => {
  it('shows "Free relay: lookwith.me" and today\'s state; no owner secret field', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(free);
    const test = vi.spyOn(shareApi, 'testShareServer').mockResolvedValue({ ok: true, version: '1.0.0', relay: 'normal' });
    render(<SharingSection />);
    const row = await screen.findByTestId('share-free-relay');
    expect(row.textContent).toContain('Free relay');
    expect(row.textContent).toContain('lookwith.me');
    await waitFor(() => expect(test).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('share-relay-state').textContent).toBe('Open'));
    expect(screen.queryByLabelText('Owner secret')).toBeNull();
    // Built in: no deploy step on the free relay; self-hosting waits under "Advanced".
    expect(screen.queryByTestId('share-deploy-command')).toBeNull();
    expect(screen.getByText('Advanced')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use my own server' })).toBeTruthy();
  });

  it('degraded and full are said plainly', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(free);
    vi.spyOn(shareApi, 'testShareServer').mockResolvedValue({ ok: true, relay: 'degraded' });
    const { unmount } = render(<SharingSection />);
    await waitFor(() => expect(screen.getByTestId('share-relay-state').textContent).toBe('Busy: pointers and drafts are slower'));
    unmount();
    vi.spyOn(shareApi, 'testShareServer').mockResolvedValue({ ok: true, relay: 'full' });
    render(<SharingSection />);
    await waitFor(() => expect(screen.getByTestId('share-relay-state').textContent).toBe('Full today: no new shares until 00:00 UTC'));
  });

  it('a relay that does not answer says so', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(free);
    vi.spyOn(shareApi, 'testShareServer').mockResolvedValue({ ok: false, error: 'The free relay is not open right now. Try again later.' });
    render(<SharingSection />);
    await waitFor(() => expect(screen.getByTestId('share-relay-state').textContent).toBe('The free relay is not open right now. Try again later.'));
  });

  it('"Use my own server" opens today\'s form; Save sends the address and the secret', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(free);
    vi.spyOn(shareApi, 'testShareServer').mockResolvedValue({ ok: true, relay: 'normal' });
    const put = vi.spyOn(shareApi, 'putShareServerSettings').mockResolvedValue(shareSettingsFixture({ hosted: false, hostedUrl: 'https://lookwith.me' }));
    render(<SharingSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use my own server' }));
    expect(screen.getByTestId('share-deploy-command')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Server address'), { target: { value: 'https://share.example.com' } });
    fireEvent.change(screen.getByLabelText('Owner secret'), { target: { value: 's3cret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith({ url: 'https://share.example.com', secret: 's3cret' }));
    expect(await screen.findByTestId('share-secret-saved')).toBeTruthy();
  });

  it('my own server, with the free relay on offer: "Use the free relay" clears my server', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture({ hosted: false, hostedUrl: 'https://lookwith.me' }));
    const put = vi.spyOn(shareApi, 'putShareServerSettings').mockResolvedValue(free);
    vi.spyOn(shareApi, 'testShareServer').mockResolvedValue({ ok: true, relay: 'normal' });
    render(<SharingSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use the free relay' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith({ url: null, secret: null }));
    expect(await screen.findByTestId('share-free-relay')).toBeTruthy();
  });

  it('an older daemon (no hosted field): no free relay row', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture());
    render(<SharingSection />);
    await screen.findByTestId('share-secret-saved');
    expect(screen.queryByTestId('share-free-relay')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use the free relay' })).toBeNull();
  });
});
