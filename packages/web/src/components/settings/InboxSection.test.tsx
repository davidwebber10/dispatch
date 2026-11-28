import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { InboxSection } from './InboxSection';
import { SETTINGS_SECTIONS, visibleSettingsSections, settingsSection, useAllSettingsSections } from './sections';
import { usePluginRegistry } from '../../plugins/registry';
import { renderHook } from '@testing-library/react';
import { api } from '../../api/client';

beforeEach(() => { vi.restoreAllMocks(); });
const off = { autoDelete: { enabled: false, days: 30, includeUnread: false }, periods: [7, 14, 30, 60, 90] };

describe('InboxSection', () => {
  it('is a section in the YOU group', () => {
    expect(SETTINGS_SECTIONS.find((s) => s.key === 'inbox')).toMatchObject({ group: 'YOU', label: 'Inbox' });
  });

  it('belongs to the Inbox plugin: hidden while the plugin is off or not listed, shown when it is on', () => {
    const row = (enabled: boolean, error?: string) => ({ id: 'previews', name: 'Inbox', version: '1.3.0', enabled, stamp: 1, install: null, ...(error ? { error } : {}) }) as never;
    const keys = () => visibleSettingsSections().map((s) => s.key);
    usePluginRegistry.getState().setManifests([]);
    expect(keys()).not.toContain('inbox');
    usePluginRegistry.getState().setManifests([row(false)]);
    expect(keys()).not.toContain('inbox');
    expect(settingsSection('inbox')).toBeUndefined();
    usePluginRegistry.getState().setManifests([row(true, 'broken')]);
    expect(keys()).not.toContain('inbox');
    usePluginRegistry.getState().setManifests([row(true)]);
    expect(keys()).toContain('inbox');
    expect(settingsSection('inbox')?.label).toBe('Inbox');
  });

  it('the nav follows the plugin live: turning the plugin off drops the Inbox row', () => {
    const row = (enabled: boolean) => ({ id: 'previews', name: 'Inbox', version: '1.3.0', enabled, stamp: 1, install: null }) as never;
    usePluginRegistry.getState().setManifests([row(true)]);
    const { result, rerender } = renderHook(() => useAllSettingsSections().map((s) => s.key));
    expect(result.current).toContain('inbox');
    act(() => { usePluginRegistry.getState().setManifests([row(false)]); });
    rerender();
    expect(result.current).not.toContain('inbox');
  });

  it('starts off with 30 days, and the period picker is off until the switch is on', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    render(<InboxSection />);
    const sw = await screen.findByRole('switch', { name: 'Auto-delete Inbox items' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('30 days')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Auto-delete' })).toHaveTextContent(/Unread items stay/);
  });

  it('turns it on through the API', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    const put = vi.spyOn(api, 'putInboxSettings').mockResolvedValue({ ...off, autoDelete: { enabled: true, days: 30, includeUnread: false } });
    render(<InboxSection />);
    const sw = await screen.findByRole('switch', { name: 'Auto-delete Inbox items' });
    fireEvent.click(sw);
    await waitFor(() => expect(put).toHaveBeenCalledWith({ enabled: true }));
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByText('Read items older than 30 days go.')).toBeInTheDocument();
  });

  it('has a separate "Also delete unread items" switch: off by default, and off-limits while auto-delete is off', async () => {
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(off);
    render(<InboxSection />);
    const unread = await screen.findByRole('switch', { name: 'Also delete unread items' });
    expect(unread).toHaveAttribute('aria-checked', 'false');
    expect(unread).toBeDisabled();
  });

  it('turns "Also delete unread items" on through the API when auto-delete is on', async () => {
    const on = { ...off, autoDelete: { enabled: true, days: 30, includeUnread: false } };
    vi.spyOn(api, 'getInboxSettings').mockResolvedValue(on);
    const put = vi.spyOn(api, 'putInboxSettings').mockResolvedValue({ ...on, autoDelete: { ...on.autoDelete, includeUnread: true } });
    render(<InboxSection />);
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
    render(<InboxSection />);
    const sw = await screen.findByRole('switch', { name: 'Auto-delete Inbox items' });
    fireEvent.click(sw);
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'false'));
  });
});
