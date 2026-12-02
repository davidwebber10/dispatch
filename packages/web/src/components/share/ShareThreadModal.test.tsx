import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '../../api/types';
import { shareApi } from '../../api/share';
import { useShares } from '../../stores/shares';
import { useNavigation } from '../../stores/navigation';
import { shareFixture, shareSettingsFixture } from '../../test/shareFixture';
import { pickOption } from '../../test/select';
import { ShareThreadModal, SHARE_POLL_MS } from './ShareThreadModal';

vi.mock('../../lib/clipboard', () => ({ copyText: vi.fn(async () => {}) }));
import { copyText } from '../../lib/clipboard';

const claudeTab = { id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix the build', config: {} } as unknown as Terminal;
const codexTab = { ...claudeTab, type: 'codex' } as unknown as Terminal;

beforeEach(() => {
  vi.restoreAllMocks();
  useShares.setState({ live: {}, started: false });
});
afterEach(() => { vi.useRealTimers(); });

function setup({ settings = shareSettingsFixture(), share = null as ReturnType<typeof shareFixture> | null } = {}) {
  vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(settings);
  vi.spyOn(shareApi, 'getThreadShare').mockResolvedValue({ share });
}

describe('ShareThreadModal', () => {
  it('not configured: explains and opens Settings > Sharing', async () => {
    setup({ settings: shareSettingsFixture({ configured: false, url: null }) });
    const navigate = vi.fn();
    const prev = useNavigation.getState().navigate;
    useNavigation.setState({ navigate } as never);
    const onClose = vi.fn();
    render(<ShareThreadModal tab={claudeTab} onClose={onClose} />);
    await screen.findByTestId('share-not-configured');
    fireEvent.click(screen.getByRole('button', { name: 'Open Sharing settings' }));
    expect(onClose).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ view: 'settings', section: 'sharing' });
    useNavigation.setState({ navigate: prev } as never);
  });

  it('new share: View only by default, 2 hours, Start sharing posts it', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue({ share: shareFixture() });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-new');
    expect(screen.getByRole('radio', { name: 'View only' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('combobox', { name: 'Duration' }).textContent).toContain('2 hours');
    // No tool checkboxes in View only.
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start sharing' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', { mode: 'view', tools: [], minutes: 120, approval: 'filter' }));
    await screen.findByTestId('share-active');
  });

  it('new share in Interact: the checked groups become the tool names', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue({ share: shareFixture({ mode: 'interact' }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-new');
    fireEvent.click(screen.getByRole('radio', { name: 'Interact' }));
    const checks = screen.getByRole('group', { name: 'Tools a viewer may use' });
    expect((within(checks).getByRole('checkbox', { name: /Read files/ }) as HTMLInputElement).checked).toBe(true);
    expect((within(checks).getByRole('checkbox', { name: /Web/ }) as HTMLInputElement).checked).toBe(true);
    expect((within(checks).getByRole('checkbox', { name: /Run commands/ }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(checks).getByRole('checkbox', { name: /Web/ }));
    fireEvent.click(within(checks).getByRole('checkbox', { name: /Run commands/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start sharing' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', {
      mode: 'interact', tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash', 'BashOutput', 'KillShell'], minutes: 120, approval: 'filter',
    }));
  });

  it('Forever shows the warning and posts minutes null', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue({ share: shareFixture() });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-new');
    expect(screen.queryByTestId('share-forever-warning')).toBeNull();
    pickOption('Duration', 'Forever');
    expect(screen.getByTestId('share-forever-warning').textContent).toBe('Anyone with the link and PIN can join until you stop sharing.');
    fireEvent.click(screen.getByRole('button', { name: 'Start sharing' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', { mode: 'view', tools: [], minutes: null, approval: 'filter' }));
  });

  it('Interact is greyed out with a hint on a thread that is not Claude', async () => {
    setup({ settings: shareSettingsFixture({ defaults: { mode: 'interact', minutes: 120, tools: [], approval: 'filter' } }) });
    render(<ShareThreadModal tab={codexTab} onClose={() => {}} />);
    await screen.findByTestId('share-new');
    const interact = screen.getByRole('radio', { name: 'Interact' }) as HTMLButtonElement;
    expect(interact.disabled).toBe(true);
    // The default (Interact) falls back to View only here.
    expect(screen.getByRole('radio', { name: 'View only' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('share-interact-hint').textContent).toBe('Interact needs a Claude thread');
  });

  it('active share: link and PIN with Copy, mode, viewers, status and time left', async () => {
    const expiresAt = Date.now() + 65 * 60_000 + 30_000;
    setup({ share: shareFixture({ mode: 'interact', tools: ['Read', 'Grep', 'Glob', 'LS'], expiresAt, viewers: [{ vid: 'a', name: 'Ann' }, { vid: 'b', name: 'Bo' }], hostOnline: false }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-active');
    expect(screen.getByTestId('share-link').textContent).toBe('https://lookwith.me/abcdefghjkmn');
    expect(screen.getByTestId('share-pin').textContent).toBe('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy PIN' }));
    expect(copyText).toHaveBeenCalledWith('https://lookwith.me/abcdefghjkmn');
    expect(copyText).toHaveBeenCalledWith('123456');
    expect(screen.getByTestId('share-summary').textContent).toContain('Interact · Read files');
    expect(screen.getByTestId('share-viewers').textContent).toContain('Ann, Bo');
    expect(screen.getByTestId('share-status').textContent).toMatch(/Offline/);
    expect(screen.getByTestId('share-time-left').textContent).toMatch(/1 h 05 min left/);
  });

  it('a share with no end time says so', async () => {
    setup({ share: shareFixture({ expiresAt: null }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    expect((await screen.findByTestId('share-time-left')).textContent).toMatch(/No end time/);
    expect(screen.getByTestId('share-status').textContent).toMatch(/Connected/);
  });

  it('Extend patches minutes; a mode change patches mode and tools', async () => {
    setup({ share: shareFixture() });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue({ share: shareFixture() });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-active');
    pickOption('New duration', '8 hours');
    fireEvent.click(screen.getByRole('button', { name: 'Extend' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', { minutes: 480 }));
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Interact' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', { mode: 'interact', tools: ['Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch'], approval: 'filter' }));
  });

  it('Stop sharing asks first, then deletes the share', async () => {
    setup({ share: shareFixture() });
    const stop = vi.spyOn(shareApi, 'stopThreadShare').mockResolvedValue({ ok: true });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-active');
    fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }));
    expect(stop).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop sharing' }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith('t1'));
    await waitFor(() => expect(useShares.getState().live.t1).toBeUndefined());
  });

  it('reads the share again every 5 s while open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-new');
    const calls = (shareApi.getThreadShare as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(SHARE_POLL_MS + 10); });
    expect((shareApi.getThreadShare as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(calls);
  });

  it('viewer messages: hidden in View only; AI filter by default and marked Recommended', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-new');
    expect(screen.queryByRole('radiogroup', { name: 'Viewer messages' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Interact' }));
    const group = screen.getByRole('radiogroup', { name: 'Viewer messages' });
    expect((within(group).getByRole('radio', { name: /AI filter/ }) as HTMLInputElement).checked).toBe(true);
    expect(within(group).getByRole('radio', { name: /AI filter/ }).closest('label')!.textContent).toContain('Recommended');
  });

  it('Always allow warns and keeps Start sharing off until "I understand"', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue({ share: shareFixture({ mode: 'interact', approval: 'allow' }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-new');
    fireEvent.click(screen.getByRole('radio', { name: 'Interact' }));
    fireEvent.click(screen.getByRole('radio', { name: /Always allow/ }));
    expect(screen.getByTestId('share-allow-warning').textContent).toContain('Messages go straight to the agent with no check. Use only with people you trust.');
    const btn = screen.getByRole('button', { name: 'Start sharing' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'I understand' }));
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ mode: 'interact', approval: 'allow' })));
  });

  it('a live share: switching to Always allow needs the confirm, then PATCHes the approval', async () => {
    setup({ share: shareFixture({ mode: 'interact', tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'filter' }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue({ share: shareFixture() });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-active');
    fireEvent.click(screen.getByRole('radio', { name: /Always allow/ }));
    const save = screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'I understand' }));
    fireEvent.click(save);
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', { mode: 'interact', tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'allow' }));
  });

  it('a live share: Ask me every time saves with no confirm', async () => {
    setup({ share: shareFixture({ mode: 'interact', tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'filter' }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue({ share: shareFixture() });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-active');
    fireEvent.click(screen.getByRole('radio', { name: /Ask me every time/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', { mode: 'interact', tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'ask' }));
  });
});
