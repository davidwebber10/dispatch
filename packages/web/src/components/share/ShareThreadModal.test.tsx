import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '../../api/types';
import { shareApi, type ThreadShares } from '../../api/share';
import { useShares } from '../../stores/shares';
import { useNavigation } from '../../stores/navigation';
import { shareFixture, shareSettingsFixture, sharesFixture } from '../../test/shareFixture';
import { pickOption } from '../../test/select';
import { ShareThreadModal, SHARE_POLL_MS } from './ShareThreadModal';
import { HIDE_SECRETS_HINT } from '../../lib/shareTools';

vi.mock('../../lib/clipboard', () => ({ copyText: vi.fn(async () => {}) }));
import { copyText } from '../../lib/clipboard';

const claudeTab = { id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix the build', config: {} } as unknown as Terminal;
const codexTab = { ...claudeTab, type: 'codex' } as unknown as Terminal;

beforeEach(() => {
  vi.restoreAllMocks();
  useShares.setState({ live: {}, started: false });
});
afterEach(() => { vi.useRealTimers(); });

function setup({ settings = shareSettingsFixture(), shares = { view: null, interact: null } as ThreadShares } = {}) {
  vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(settings);
  vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue(shares);
}
const section = (mode: 'view' | 'interact') => screen.getByTestId(`share-section-${mode}`);
const inView = () => within(section('view'));
const inInteract = () => within(section('interact'));
/** Open the Interact form (it starts closed when View only is the default). */
const openInteract = () => fireEvent.click(inInteract().getByRole('button', { name: 'Create link' }));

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

  it('no link yet: two sections; the View only form is open, 2 hours, and Create link posts it', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture());
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    expect(section('interact')).toBeTruthy();
    expect(inView().getByRole('combobox', { name: 'Duration' }).textContent).toContain('2 hours');
    // The Interact form is closed: one Create link button, no tool boxes anywhere.
    expect(inInteract().queryByTestId('share-new')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(inView().getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', { mode: 'view', tools: [], minutes: 120, approval: 'filter', history: false, maskSecrets: true }));
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    expect(useShares.getState().live.t1.view?.id).toBe('abcdefghjkmn');
  });

  it('the Interact default opens the Interact form first', async () => {
    setup({ settings: shareSettingsFixture({ defaults: { mode: 'interact', minutes: 120, tools: [], approval: 'filter', maskSecrets: true } }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    expect(inInteract().getByTestId('share-new')).toBeTruthy();
    expect(inView().queryByTestId('share-new')).toBeNull();
  });

  it('Interact settings appear only in the Interact section', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    expect(inView().queryByRole('radiogroup', { name: 'Viewer messages' })).toBeNull();
    expect(inView().queryByRole('group', { name: 'Tools a viewer may use' })).toBeNull();
    openInteract();
    expect(inInteract().getByRole('radiogroup', { name: 'Viewer messages' })).toBeTruthy();
    expect(inInteract().getByRole('group', { name: 'Tools a viewer may use' })).toBeTruthy();
  });

  it('new Interact link: no tool is on by default; the checked groups become the tool names', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    const checks = inInteract().getByRole('group', { name: 'Tools a viewer may use' });
    for (const box of within(checks).getAllByRole('checkbox')) expect((box as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(checks).getByRole('checkbox', { name: /Read project files/ }));
    fireEvent.click(within(checks).getByRole('checkbox', { name: /Web search/ }));
    fireEvent.click(inInteract().getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', {
      mode: 'interact', tools: ['Read', 'Grep', 'Glob', 'LS', 'WebSearch'], minutes: 120, approval: 'filter', history: false, maskSecrets: true,
    }));
  });

  it('a full-control tool (Run, Edit, Fetch web pages, an MCP server) sets Ask me every time and locks the other choices', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    const tab = { ...claudeTab, config: { toolsAvailable: ['Atlassian'] } } as unknown as Terminal;
    render(<ShareThreadModal tab={tab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    const checks = inInteract().getByRole('group', { name: 'Tools a viewer may use' });
    fireEvent.click(within(checks).getByRole('button', { name: /MCP servers/ }));
    const radio = (n: RegExp) => inInteract().getByRole('radio', { name: n }) as HTMLInputElement;
    expect(radio(/AI filter/).checked).toBe(true);
    for (const name of [/Run commands/, /Edit project files/, /Fetch web pages/, /MCP: Atlassian/]) {
      const box = within(checks).getByRole('checkbox', { name }) as HTMLInputElement;
      expect(box.disabled).toBe(false);
      fireEvent.click(box);
      expect(radio(/Ask me every time/).checked).toBe(true);
      expect(radio(/AI filter/).disabled).toBe(true);
      expect(radio(/Always allow/).disabled).toBe(true);
      expect(inInteract().getByTestId('share-approval-locked').textContent).toBe('A full-control tool is on, so every message waits for you.');
      fireEvent.click(box); // off again: the other choices open again
      expect(radio(/AI filter/).disabled).toBe(false);
      expect(inInteract().queryByTestId('share-approval-locked')).toBeNull();
      fireEvent.click(radio(/AI filter/));
    }
    expect(within(checks).getByTestId('share-danger-run').textContent).toContain('Full control of this Mac');
    expect(within(checks).getByTestId('share-danger-mcp-Atlassian').textContent).toContain('Full control of this Mac');
    fireEvent.click(within(checks).getByRole('checkbox', { name: /Run commands/ }));
    fireEvent.click(inInteract().getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ approval: 'ask', tools: ['Bash', 'BashOutput', 'KillShell'] })));
  });

  it('the full-control warning shows ONCE above the list, not under every tool', async () => {
    setup();
    const tab = { ...claudeTab, config: { toolsAvailable: ['Atlassian', 'Mossad', 'Fivetran'] } } as unknown as Terminal;
    render(<ShareThreadModal tab={tab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    const checks = inInteract().getByRole('group', { name: 'Tools a viewer may use' });
    fireEvent.click(within(checks).getByRole('button', { name: /MCP servers/ }));
    expect(within(checks).getByTestId('share-full-control-note').textContent).toContain('Full control of this Mac');
    expect((checks.textContent ?? '').split('A tick sets Ask me every time').length - 1).toBeLessThanOrEqual(1);
    expect((checks.textContent ?? '').split('The tools of this one server').length - 1).toBe(0);
  });

  it('the Dispatch tools: each has a plain explanation, and Select all ticks and unticks all five', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    const g = inInteract().getByRole('group', { name: 'Dispatch tools' });
    for (const id of ['read', 'websearch', 'webfetch', 'edit', 'run']) expect(within(g).getByTestId(`share-tool-explain-${id}`).textContent!.length).toBeGreaterThan(10);
    const all = within(g).getByRole('checkbox', { name: 'Select all Dispatch tools' }) as HTMLInputElement;
    fireEvent.click(all);
    const boxes = within(g).getAllByRole('checkbox').filter((b) => b !== all) as HTMLInputElement[];
    expect(boxes).toHaveLength(5);
    expect(boxes.every((b) => b.checked)).toBe(true);
    fireEvent.click(all);
    expect(boxes.every((b) => !b.checked)).toBe(true);
  });

  it('Select all MCP servers ticks every offered server (never Dispatch, secrets or Inbox), and unticks them all', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    const tab = { ...claudeTab, config: { toolsAvailable: ['Atlassian', 'dispatch', 'doppler', 'Mossad'] } } as unknown as Terminal;
    render(<ShareThreadModal tab={tab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    const mcp = inInteract().getByRole('group', { name: 'MCP servers' });
    const all = within(mcp).getByRole('checkbox', { name: 'Select all MCP servers' }) as HTMLInputElement;
    expect(all.checked).toBe(false);
    fireEvent.click(all);
    expect(all.checked).toBe(true);
    expect(within(mcp).getByRole('button', { name: /MCP servers/ }).textContent).toContain('2 of 2');
    fireEvent.click(all);
    expect(within(mcp).getByRole('button', { name: /MCP servers/ }).textContent).toContain('0 of 2');
    fireEvent.click(all);
    expect((inInteract().getByRole('radio', { name: /Ask me every time/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(inInteract().getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ tools: ['mcp__Atlassian__*', 'mcp__Mossad__*'], approval: 'ask' })));
  });

  it('the Interact section warns that its viewers can ask about the whole history, and their words stay', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    expect(inInteract().getByTestId('share-interact-warning').textContent).toBe(
      'People with this link can ask the thread about anything in its history, also with earlier messages off. What they write stays in the thread\'s context after their turn.');
    expect(inView().queryByTestId('share-interact-warning')).toBeNull();
  });

  it('one box per MCP server of the thread, never Dispatch, secrets or Inbox', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    const tab = { ...claudeTab, config: { toolsAvailable: ['Atlassian', 'dispatch', 'doppler', 'plugin-previews', 'Mossad'] } } as unknown as Terminal;
    render(<ShareThreadModal tab={tab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    const checks = inInteract().getByRole('group', { name: 'Tools a viewer may use' });
    // Collapsed in ONE row with a count (a thread can have 17 servers: one row each made a wall).
    const toggle = within(checks).getByRole('button', { name: /MCP servers/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('0 of 2');
    expect(within(checks).queryByRole('checkbox', { name: /MCP: / })).toBeNull();
    fireEvent.click(toggle);
    const names = within(checks).getAllByRole('checkbox').map((c) => c.getAttribute('aria-label') ?? '').filter((t) => t.startsWith('MCP'));
    expect(names).toEqual(['MCP: Atlassian', 'MCP: Mossad']);
    fireEvent.click(within(checks).getByRole('checkbox', { name: /MCP: Atlassian/ }));
    expect(toggle.textContent).toContain('1 of 2');
    fireEvent.click(inInteract().getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ tools: ['mcp__Atlassian__*'], approval: 'ask' })));
  });

  it('Include earlier messages is off by default and goes in the POST body', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture());
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    const toggle = inView().getByRole('switch', { name: 'Include earlier messages' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(inView().getByTestId('share-new').textContent).toContain('Earlier messages can hold secrets or file contents.');
    expect(inView().getByTestId('share-new').textContent).toContain('A CLI thread can still draw earlier screen text again when its window changes size.');
    fireEvent.click(toggle);
    fireEvent.click(inView().getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ history: true })));
  });

  it('Forever is only in the View only section; the Interact section has no Forever and says why', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    openInteract();
    fireEvent.click(inInteract().getByRole('combobox', { name: 'Duration' }));
    expect(within(screen.getByRole('listbox')).queryByRole('option', { name: 'Forever' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    expect(inInteract().getByTestId('share-needs-end').textContent).toBe('Interact shares need an end time');
    fireEvent.click(inView().getByRole('combobox', { name: 'Duration' }));
    expect(within(screen.getByRole('listbox')).getByRole('option', { name: 'Forever' })).toBeTruthy();
  });

  it('a Forever default becomes 2 hours in the Interact form', async () => {
    setup({ settings: shareSettingsFixture({ defaults: { mode: 'interact', minutes: null, tools: [], approval: 'filter' } }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    expect(inInteract().getByRole('combobox', { name: 'Duration' }).textContent).toContain('2 hours');
  });

  it('Forever shows the warning and posts minutes null', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture());
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    expect(screen.queryByTestId('share-forever-warning')).toBeNull();
    pickOption('Duration', 'Forever');
    expect(inView().getByTestId('share-forever-warning').textContent).toBe('Anyone with the link and PIN can join until you stop sharing.');
    fireEvent.click(inView().getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', { mode: 'view', tools: [], minutes: null, approval: 'filter', history: false, maskSecrets: true }));
  });

  it('a thread that is not Claude: the Interact section says why and offers no form', async () => {
    setup({ settings: shareSettingsFixture({ defaults: { mode: 'interact', minutes: 120, tools: [], approval: 'filter', maskSecrets: true } }) });
    render(<ShareThreadModal tab={codexTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    expect(inInteract().getByTestId('share-interact-hint').textContent).toBe('Interact needs a Claude thread');
    expect(inInteract().queryByRole('button', { name: 'Create link' })).toBeNull();
    // The Interact default falls back to the View only form.
    expect(inView().getByTestId('share-new')).toBeTruthy();
  });

  it('two live links at once: each with its own link and PIN, viewers and time', async () => {
    setup({ shares: sharesFixture({
      view: { viewers: [{ vid: 'a', name: 'Ann' }, { vid: 'b', name: 'Bo' }] },
      interact: { tools: ['Read', 'Grep', 'Glob', 'LS'], viewers: [{ vid: 'c', name: 'Cy' }], hostOnline: false, expiresAt: Date.now() + 65 * 60_000 + 30_000 },
    }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    expect(inView().getByTestId('share-link').textContent).toBe('https://lookwith.me/abcdefghjkmn');
    expect(inInteract().getByTestId('share-link').textContent).toBe('https://lookwith.me/pqrstvwxyz23');
    // The raw 8 characters show as XXXX-XXXX.
    expect(inView().getByTestId('share-pin').textContent).toBe('K7PM-3QX9');
    expect(inInteract().getByTestId('share-pin').textContent).toBe('R4TW-8NHZ');
    expect(inView().getByTestId('share-viewers').textContent).toContain('Ann, Bo');
    expect(inInteract().getByTestId('share-viewers').textContent).toContain('Cy');
    expect(inView().getByTestId('share-time-left').textContent).toMatch(/No end time/);
    expect(inInteract().getByTestId('share-time-left').textContent).toMatch(/1 h 05 min left/);
    expect(inView().getByTestId('share-status').textContent).toMatch(/Connected/);
    expect(inInteract().getByTestId('share-status').textContent).toMatch(/Offline/);
    expect(inView().queryByTestId('share-summary')).toBeNull();
    expect(inInteract().getByTestId('share-summary').textContent).toContain('AI filter · Read project files');
    expect(inView().getByTestId('share-live-tag').textContent).toBe('Live · 2');
    expect(inInteract().getByTestId('share-live-tag').textContent).toBe('Live · 1');
    expect(screen.queryByTestId('share-new')).toBeNull();
  });

  it('copy buttons copy the link, the PIN and both', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    expect(inView().getByTestId('share-pin-hint').textContent).toBe('Send the PIN separately from the link for more safety.');
    fireEvent.click(inView().getByRole('button', { name: 'Copy link' }));
    fireEvent.click(inView().getByRole('button', { name: 'Copy PIN' }));
    fireEvent.click(inView().getByRole('button', { name: 'Copy link and PIN' }));
    expect(copyText).toHaveBeenCalledWith('https://lookwith.me/abcdefghjkmn');
    expect(copyText).toHaveBeenCalledWith('K7PM-3QX9');
    expect(copyText).toHaveBeenCalledWith('https://lookwith.me/abcdefghjkmn\nPIN: K7PM-3QX9');
  });

  it('a copy button shows a check mark for a moment, then the copy icon again', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    const btn = inView().getByRole('button', { name: 'Copy link' });
    expect(within(btn).queryByTestId('share-copied-check')).toBeNull();
    fireEvent.click(btn);
    await waitFor(() => expect(within(btn).getByTestId('share-copied-check')).toBeTruthy());
    expect(within(inView().getByRole('button', { name: 'Copy PIN' })).queryByTestId('share-copied-check')).toBeNull();
    await waitFor(() => expect(within(btn).queryByTestId('share-copied-check')).toBeNull(), { timeout: 2500 });
  });

  it('creating an Interact link while the View only link is live keeps the View only link', async () => {
    setup({ shares: sharesFixture({ view: { viewers: [{ vid: 'a', name: 'Ann' }] } }) });
    const made = sharesFixture({ interact: {} }).interact!;
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(made);
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    // With a live link, neither form opens by itself.
    expect(screen.queryByTestId('share-new')).toBeNull();
    openInteract();
    fireEvent.click(inInteract().getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ mode: 'interact' })));
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    expect(inView().getByTestId('share-link').textContent).toBe('https://lookwith.me/abcdefghjkmn');
    expect(useShares.getState().live.t1.view?.id).toBe('abcdefghjkmn');
    expect(useShares.getState().live.t1.interact?.id).toBe('pqrstvwxyz23');
  });

  it('Cancel closes a form that was opened by hand', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    openInteract();
    fireEvent.click(inInteract().getByRole('button', { name: 'Cancel' }));
    expect(inInteract().queryByTestId('share-new')).toBeNull();
  });

  it('a 409 (that mode is already live) says so and reads the links again', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    vi.spyOn(shareApi, 'startThreadShare').mockRejectedValue(new Error('POST /api/terminals/t1/share failed: 409 — exists'));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    const reads = (shareApi.getThreadShares as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    openInteract();
    fireEvent.click(inInteract().getByRole('button', { name: 'Create link' }));
    expect((await inInteract().findByRole('alert')).textContent).toBe('An Interact link is already live.');
    expect((shareApi.getThreadShares as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(reads);
  });

  it('ending one link asks first, deletes that mode only, and keeps the other', async () => {
    setup({ shares: sharesFixture({ view: {}, interact: {} }) });
    const stop = vi.spyOn(shareApi, 'stopThreadShare').mockResolvedValue({ ok: true });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    fireEvent.click(inView().getByRole('button', { name: 'End link' }));
    expect(stop).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain('End the View only link?');
    expect(dialog.textContent).toContain('The Interact link stays on.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'End link' }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith('t1', 'view'));
    expect(stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(useShares.getState().live.t1.view).toBeNull());
    expect(useShares.getState().live.t1.interact?.id).toBe('pqrstvwxyz23');
    // The View only section offers a new link; the Interact link is still shown.
    expect(inView().getByRole('button', { name: 'Create link' })).toBeTruthy();
    expect(inInteract().getByTestId('share-active')).toBeTruthy();
  });

  it('Hide secrets: on by default with its help line in each section; off goes in the POST body', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture());
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    openInteract();
    for (const s of [inView(), inInteract()]) {
      expect(s.getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('true');
      expect(s.getByText(HIDE_SECRETS_HINT)).toBeTruthy();
    }
    fireEvent.click(inView().getByRole('switch', { name: 'Hide secrets' }));
    expect(inView().getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(inView().getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', { mode: 'view', tools: [], minutes: 120, approval: 'filter', history: false, maskSecrets: false }));
  });

  it('Hide secrets: the default comes from Settings', async () => {
    setup({ settings: shareSettingsFixture({ defaults: { mode: 'view', minutes: 120, tools: [], approval: 'filter', maskSecrets: false } }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    expect(inView().getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('false');
  });

  it('Hide secrets on a live link shows its state and PATCHes a change at once (no mode)', async () => {
    setup({ shares: sharesFixture({ view: {}, interact: { maskSecrets: false } }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture({ maskSecrets: false }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    expect(inInteract().getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(inView().getByRole('switch', { name: 'Hide secrets' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'view', { maskSecrets: false }));
    await waitFor(() => expect(inView().getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('false'));
  });

  it('Extend patches minutes on that mode; the PATCH never has a mode', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture());
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    fireEvent.click(inView().getByRole('button', { name: 'Change' }));
    // A View only link has nothing to change but the time: no Save changes, no Interact fields.
    expect(inView().queryByRole('radiogroup', { name: 'Viewer messages' })).toBeNull();
    pickOption('New duration', '8 hours');
    fireEvent.click(inView().getByRole('button', { name: 'Extend' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'view', { minutes: 480 }));
    expect(inView().queryByRole('button', { name: 'Save changes' })).toBeNull();
    for (const call of change.mock.calls) expect('mode' in (call[2] as object)).toBe(false);
  });

  it('a running viewer turn shows Stop the viewer\'s turn, which POSTs stop-turn', async () => {
    setup({ shares: sharesFixture({ interact: { viewerTurn: { phase: 'open', name: 'Ann' } } }) });
    const stopTurn = vi.spyOn(shareApi, 'stopViewerTurn').mockResolvedValue({ ok: true });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    expect((await screen.findByTestId('share-viewer-turn')).textContent).toContain("Ann's message is running.");
    fireEvent.click(screen.getByRole('button', { name: "Stop the viewer's turn" }));
    await waitFor(() => expect(stopTurn).toHaveBeenCalledWith('t1'));
  });

  it('a closed viewer turn shows no Stop button', async () => {
    setup({ shares: sharesFixture({ interact: { viewerTurn: { phase: 'closed', name: 'Ann' } } }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    expect(screen.queryByTestId('share-viewer-turn')).toBeNull();
  });

  it('daemon error codes show as plain words; a gone link reads the links again', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    vi.spyOn(shareApi, 'changeThreadShare').mockRejectedValue(new Error('PATCH /api/terminals/t1/share/view failed: 410 — share_gone'));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    const reads = (shareApi.getThreadShares as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    fireEvent.click(inView().getByRole('button', { name: 'Change' }));
    fireEvent.click(inView().getByRole('button', { name: 'Extend' }));
    expect((await inView().findByRole('alert')).textContent).toBe('This link has ended on the share server.');
    expect((shareApi.getThreadShares as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(reads);
  });

  it('no Stop the viewer\'s turn while no viewer turn runs', async () => {
    setup({ shares: sharesFixture({ interact: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    expect(screen.queryByTestId('share-viewer-turn')).toBeNull();
    expect(inInteract().getByTestId('share-history').textContent).toBe('Viewers see only what happens after sharing started');
  });

  it('reads the links again every 5 s while open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    const calls = (shareApi.getThreadShares as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(SHARE_POLL_MS + 10); });
    expect((shareApi.getThreadShares as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(calls);
  });

  it('viewer messages: AI filter by default and marked Recommended', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    const group = screen.getByRole('radiogroup', { name: 'Viewer messages' });
    expect((within(group).getByRole('radio', { name: /AI filter/ }) as HTMLInputElement).checked).toBe(true);
    expect(within(group).getByRole('radio', { name: /AI filter/ }).closest('label')!.textContent).toContain('Recommended');
  });

  it('Always allow warns and keeps Create link off until "I understand"', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact', approval: 'allow' }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    fireEvent.click(screen.getByRole('radio', { name: /Always allow/ }));
    expect(screen.getByTestId('share-allow-warning').textContent).toContain('Messages go straight to the agent with no check. Use only with people you trust.');
    const btn = inInteract().getByRole('button', { name: 'Create link' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'I understand' }));
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ mode: 'interact', approval: 'allow' })));
  });

  it('a live Interact link: switching to Always allow needs the confirm, then PATCHes the approval (no mode)', async () => {
    setup({ shares: sharesFixture({ interact: { tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'filter' } }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    fireEvent.click(inInteract().getByRole('button', { name: 'Change' }));
    fireEvent.click(screen.getByRole('radio', { name: /Always allow/ }));
    const save = screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'I understand' }));
    fireEvent.click(save);
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'interact', { tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'allow' }));
  });

  it('a live Interact link: Ask me every time saves with no confirm', async () => {
    setup({ shares: sharesFixture({ interact: { tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'filter' } }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    fireEvent.click(inInteract().getByRole('button', { name: 'Change' }));
    fireEvent.click(screen.getByRole('radio', { name: /Ask me every time/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'interact', { tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'ask' }));
  });

  it('the Extend list of a live Interact link has no Forever', async () => {
    setup({ shares: sharesFixture({ interact: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    fireEvent.click(inInteract().getByRole('button', { name: 'Change' }));
    fireEvent.click(inInteract().getByRole('combobox', { name: 'New duration' }));
    expect(within(screen.getByRole('listbox')).queryByRole('option', { name: 'Forever' })).toBeNull();
  });
});
