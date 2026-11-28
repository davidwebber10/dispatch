import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { InboxAutoDelete } from './InboxAutoDelete';
import { SETTINGS_SECTIONS } from './sections';
import { api } from '../../api/client';

beforeEach(() => { vi.restoreAllMocks(); });
const off = { autoDelete: { enabled: false, days: 30, includeUnread: false }, periods: [7, 14, 30, 60, 90] };

describe('InboxAutoDelete (Settings > Plugins > Inbox)', () => {
  it('Settings has no top-level Inbox section', () => {
    expect(SETTINGS_SECTIONS.map((x) => x.key)).not.toContain('inbox');
  });

  it('starts off with 30 days, and the period picker is off until the switch is on', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    render(<InboxAutoDelete />);
    const sw = await screen.findByRole('switch', { name: 'Auto-delete Inbox items' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('30 days')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Auto-delete' })).toHaveTextContent(/Unread items stay/);
  });

  it('turns it on through the API', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    const put = vi.spyOn(api, 'putInboxSettings').mockResolvedValue({ ...off, autoDelete: { enabled: true, days: 30, includeUnread: false } });
    render(<InboxAutoDelete />);
    const sw = await screen.findByRole('switch', { name: 'Auto-delete Inbox items' });
    fireEvent.click(sw);
    await waitFor(() => expect(put).toHaveBeenCalledWith({ enabled: true }));
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByText('Read items older than 30 days go.')).toBeInTheDocument();
  });

  it('has a separate "Also delete unread items" switch: off by default, and off-limits while auto-delete is off', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    render(<InboxAutoDelete />);
    const unread = await screen.findByRole('switch', { name: 'Also delete unread items' });
    expect(unread).toHaveAttribute('aria-checked', 'false');
    expect(unread).toBeDisabled();
  });

  it('turns "Also delete unread items" on through the API when auto-delete is on', async () => {
    const on = { ...off, autoDelete: { enabled: true, days: 30, includeUnread: false } };
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(on);
    const put = vi.spyOn(api, 'putInboxSettings').mockResolvedValue({ ...on, autoDelete: { ...on.autoDelete, includeUnread: true } });
    render(<InboxAutoDelete />);
    const unread = await screen.findByRole('switch', { name: 'Also delete unread items' });
    expect(unread).not.toBeDisabled();
    fireEvent.click(unread);
    await waitFor(() => expect(put).toHaveBeenCalledWith({ includeUnread: true }));
    await waitFor(() => expect(unread).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByText('Items older than 30 days go.')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Auto-delete' })).toHaveTextContent(/Unread items go too/);
  });

  it('goes back when the save fails', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    vi.spyOn(api, 'putInboxSettings').mockRejectedValue(new Error('down'));
    render(<InboxAutoDelete />);
    const sw = await screen.findByRole('switch', { name: 'Auto-delete Inbox items' });
    fireEvent.click(sw);
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'false'));
  });
});
