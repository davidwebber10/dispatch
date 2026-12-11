import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { NotificationsSection } from './NotificationsSection';
import { AccessSection } from './AccessSection';
import { UsageLimitsSection } from './UsageLimitsSection';
import { api } from '../../api/client';
import { useUsageLimits } from '../../stores/usageLimits';

beforeEach(() => {
  vi.restoreAllMocks();
  useUsageLimits.setState({ summary: null });
  vi.spyOn(api, 'getUsageLimitSettings').mockResolvedValue({ warnPercent: 85, pushOnWarn: true, notificationText: true });
  vi.spyOn(api, 'getPushSubscriptions').mockResolvedValue({ subscriptions: [] });
  vi.spyOn(api, 'getApnsKey').mockResolvedValue({ configured: false });
});

describe('NotificationsSection', () => {
  it('gathers the three notification settings, labelled by scope', async () => {
    render(<NotificationsSection />);
    expect(screen.getByRole('group', { name: 'This device' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Usage alerts' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Push notifications on this device' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Push alert at the warning level' })).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByText(/reaches 85%/)).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Devices that get alerts' })).toBeInTheDocument();
  });

  it('uses grouped cards: switches sit in settings rows', async () => {
    render(<NotificationsSection />);
    const push = screen.getByRole('switch', { name: 'Push notifications on this device' });
    expect(push.closest('[data-testid="settings-row"]')).not.toBeNull();
    const warn = await screen.findByRole('switch', { name: 'Push alert at the warning level' });
    expect(warn.closest('[data-testid="settings-row"]')).not.toBeNull();
  });

  it('those settings left their old homes', async () => {
    vi.spyOn(api, 'getAccessAddresses').mockResolvedValue({ tailscale: [], lan: [] });
    vi.spyOn(api, 'getDevices').mockResolvedValue({ devices: [], currentDeviceId: null, legacyOpen: false } as never);
    const { unmount } = render(<AccessSection />);
    expect(screen.queryByRole('group', { name: 'Devices that get alerts' })).toBeNull();
    unmount();
    render(<UsageLimitsSection />);
    await waitFor(() => expect(screen.getByLabelText('Warning level percent')).toBeInTheDocument());
    expect(screen.queryByRole('switch', { name: 'Push alert at the warning level' })).toBeNull();
  });

  // 4.22.0 plan, task 10: the text switch and the iPhone app card.
  it('the text switch saves notificationText and keeps its value when a usage-limits broadcast arrives', async () => {
    const save = vi.spyOn(api, 'setUsageLimitSettings').mockResolvedValue({ warnPercent: 85, pushOnWarn: true, notificationText: false });
    render(<NotificationsSection />);
    const sw = () => screen.getByRole('switch', { name: 'Show message text in notifications' });
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(sw());
    expect(save).toHaveBeenCalledWith({ notificationText: false });
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'false'));
    act(() => { useUsageLimits.setState({ summary: { warnPercent: 85, pushOnWarn: true, providers: [], paused: [] } as never }); });
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'false'));
    expect(screen.getByRole('switch', { name: 'Push alert at the warning level' })).toHaveAttribute('aria-checked', 'true');
  });

  it('keeps the saved text switch when a broadcast comes before the first load answers', async () => {
    // Two readers load the settings (the text switch's hook and the browser switches): answer both.
    const answers: ((v: { warnPercent: number; pushOnWarn: boolean; notificationText: boolean }) => void)[] = [];
    vi.spyOn(api, 'getUsageLimitSettings').mockImplementation(() => new Promise((r) => { answers.push(r); }));
    render(<NotificationsSection />);
    act(() => { useUsageLimits.setState({ summary: { warnPercent: 85, pushOnWarn: true, providers: [], paused: [] } as never }); });
    await act(async () => { for (const answer of answers) answer({ warnPercent: 85, pushOnWarn: true, notificationText: false }); });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Show message text in notifications' })).toHaveAttribute('aria-checked', 'false'));
  });

  it('the order: usage alerts, message text, Chat replies, browsers, the iPhone app, then the devices', async () => {
    render(<NotificationsSection />);
    await screen.findByRole('group', { name: 'iPhone app' });
    const names = screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'));
    const order = ['Usage alerts', 'Message text', 'Chat replies', 'Browsers', 'iPhone app', 'Devices that get alerts'];
    expect(names.filter((n) => order.includes(n ?? ''))).toEqual(order);
    expect(screen.getByText(/Off: a notification says only that Chat replied or that a thread sent a notice\./)).toBeInTheDocument();
  });

  // Final review D1: the browser switches (Web Push only), on by default.
  it('the browser switches show the daemon values, save one field each, and roll back on a failed save', async () => {
    vi.spyOn(api, 'getUsageLimitSettings').mockResolvedValue({ warnPercent: 85, pushOnWarn: true, notificationText: true, browserChatReplies: true, browserInboxItems: false } as never);
    const save = vi.spyOn(api, 'setUsageLimitSettings').mockResolvedValue({ warnPercent: 85, pushOnWarn: true, notificationText: true, browserChatReplies: false, browserInboxItems: false } as never);
    render(<NotificationsSection />);
    const chat = () => screen.getByRole('switch', { name: 'Chat replies in browser notifications' });
    const inbox = () => screen.getByRole('switch', { name: 'Inbox items in browser notifications' });
    await waitFor(() => expect(chat()).toHaveAttribute('aria-checked', 'true'));
    expect(inbox()).toHaveAttribute('aria-checked', 'false');
    expect(screen.getAllByText(/Turn this off if the iPhone app also notifies you\.$/)).toHaveLength(2);
    expect(screen.getByText(/^Browsers only\. Off: no Chat alert at all in a browser or the installed web app\./)).toBeInTheDocument();
    fireEvent.click(chat());
    expect(save).toHaveBeenCalledWith({ browserChatReplies: false });
    await waitFor(() => expect(chat()).toHaveAttribute('aria-checked', 'false'));
    save.mockRejectedValueOnce(new Error('down'));
    fireEvent.click(inbox());
    expect(save).toHaveBeenLastCalledWith({ browserInboxItems: true });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not save'));
    expect(inbox()).toHaveAttribute('aria-checked', 'false');
  });

  it('the switch for Chat replies to thread reports: on by default, saves its own field, rolls back on a failed save', async () => {
    const save = vi.spyOn(api, 'setUsageLimitSettings').mockResolvedValue({ warnPercent: 85, pushOnWarn: true, notificationText: true, chatReportAlerts: false } as never);
    render(<NotificationsSection />); // the daemon's answer has no such field (an older daemon)
    const sw = () => screen.getByRole('switch', { name: 'Alert me when Chat replies to a thread report' });
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(sw());
    expect(save).toHaveBeenCalledWith({ chatReportAlerts: false });
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'false'));
    expect(screen.getByRole('switch', { name: 'Chat replies in browser notifications' })).toHaveAttribute('aria-checked', 'true');
    save.mockRejectedValueOnce(new Error('down'));
    fireEvent.click(sw());
    expect(save).toHaveBeenLastCalledWith({ chatReportAlerts: true });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not save'));
    expect(sw()).toHaveAttribute('aria-checked', 'false');
  });

  it('an older daemon with no browser switches shows them on', async () => {
    render(<NotificationsSection />);
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Chat replies in browser notifications' })).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByRole('switch', { name: 'Inbox items in browser notifications' })).toHaveAttribute('aria-checked', 'true');
  });
});
