import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { InboxSection } from './InboxSection';
import { SETTINGS_SECTIONS } from './sections';
import { api } from '../../api/client';

beforeEach(() => { vi.restoreAllMocks(); });
const off = { autoDelete: { enabled: false, days: 30 }, periods: [7, 14, 30, 60, 90] };

describe('InboxSection', () => {
  it('is a section in the YOU group', () => {
    expect(SETTINGS_SECTIONS.find((s) => s.key === 'inbox')).toMatchObject({ group: 'YOU', label: 'Inbox' });
  });

  it('starts off with 30 days, and the period picker is off until the switch is on', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    render(<InboxSection />);
    const sw = await screen.findByRole('switch', { name: 'Auto-delete Inbox items' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('30 days')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Auto-delete' })).toHaveTextContent(/Unread items always stay/);
  });

  it('turns it on through the API', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    const put = vi.spyOn(api, 'putInboxSettings').mockResolvedValue({ ...off, autoDelete: { enabled: true, days: 30 } });
    render(<InboxSection />);
    const sw = await screen.findByRole('switch', { name: 'Auto-delete Inbox items' });
    fireEvent.click(sw);
    await waitFor(() => expect(put).toHaveBeenCalledWith({ enabled: true }));
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByText('Read items older than 30 days go.')).toBeInTheDocument();
  });

  it('goes back when the save fails', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    vi.spyOn(api, 'putInboxSettings').mockRejectedValue(new Error('down'));
    render(<InboxSection />);
    const sw = await screen.findByRole('switch', { name: 'Auto-delete Inbox items' });
    fireEvent.click(sw);
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'false'));
  });
});
