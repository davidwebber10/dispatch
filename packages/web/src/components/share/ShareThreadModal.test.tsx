import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '../../api/types';
import { shareApi, type ThreadShares } from '../../api/share';
import { useShares } from '../../stores/shares';
import { useNavigation } from '../../stores/navigation';
import { shareFixture, shareSettingsFixture, sharesFixture } from '../../test/shareFixture';
import { pickOption } from '../../test/select';
import { ShareThreadModal, SHARE_POLL_MS } from './ShareThreadModal';
import { HIDE_SECRETS_HINT, IMAGES_HINT, IMAGES_NEED_REVIEW, INTERACT_WARNING } from '../../lib/shareTools';

vi.mock('../../lib/clipboard', () => ({ copyText: vi.fn(async () => {}) }));
import { copyText } from '../../lib/clipboard';

const claudeTab = { id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix the build', config: {} } as unknown as Terminal;
const codexTab = { ...claudeTab, type: 'codex' } as unknown as Terminal;
const prettyTab = { ...claudeTab, config: { transport: 'structured' } } as unknown as Terminal;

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
const tab = (name: 'View only' | 'Interact') => screen.getByRole('tab', { name: new RegExp(`^${name}`) });
/** Select the Interact tab (View only is the default tab with no live link). */
const openInteract = () => fireEvent.click(tab('Interact'));
const openViewOnly = () => fireEvent.click(tab('View only'));
const radio = (scope: ReturnType<typeof within>, name: RegExp) => scope.getByRole('radio', { name });
const checked = (el: HTMLElement) => el.getAttribute('aria-checked') === 'true';
const isDisabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;
/** Open the Tools sub-page of the Interact tab. */
const openTools = () => fireEvent.click(inInteract().getByRole('button', { name: /^Tools/ }));

describe('ShareThreadModal', () => {
  it('Fable H2: the words are true: Ask me says an approved message has all the thread\'s tools; the tool list is for messages that do not wait', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    fireEvent.click(radio(inInteract(), /^Ask me/));
    expect(inInteract().getByTestId('share-messages-hint').textContent).toBe('Every message waits for you. An approved message runs with all the tools of this thread, not only the tools below.');
    openTools();
    expect(inInteract().getByRole('group', { name: 'Tools for messages that do not wait for you' })).toBeTruthy();
    expect(inInteract().getByTestId('share-tools-scope').textContent).toBe('For messages that do not wait for you. A message you approve runs with all the tools of this thread.');
  });

  it('a click on Interact the moment the tabs appear is kept', async () => {
    setup();
    // The observer runs right after React puts the tabs on the page, before React runs the dialog's
    // effects. A native click, not fireEvent: act() would change when those effects run.
    const clicked = vi.fn();
    const observer = new MutationObserver(() => {
      const interact = screen.queryByRole('tab', { name: /^Interact/ });
      if (!interact) return;
      observer.disconnect();
      interact.click();
      clicked();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(clicked).toHaveBeenCalled());
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(tab('Interact').getAttribute('aria-selected')).toBe('true');
    expect(section('interact').hidden).toBe(false);
  });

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

  it('two big tabs, each with one badge: Inactive with no link, Active when live; no Done button', async () => {
    setup({ shares: sharesFixture({ interact: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByTestId('share-badge-view').textContent).toBe('Inactive');
    expect(screen.getByTestId('share-badge-interact').textContent).toBe('Active');
    // The only live link opens its own tab.
    expect(tab('Interact').getAttribute('aria-selected')).toBe('true');
    expect(tab('View only').getAttribute('aria-selected')).toBe('false');
    // No subtitles under the tab names.
    expect(screen.getByRole('tablist').textContent).not.toMatch(/Watch only|Can send messages/);
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change' })).toBeNull();
    // A click on a tab shows its panel only.
    openViewOnly();
    expect(tab('View only').getAttribute('aria-selected')).toBe('true');
    expect(section('interact').hidden).toBe(true);
    expect(section('view').hidden).toBe(false);
  });

  it('no link yet: View only tab shows the form, 2 hours, and Create View only link posts it', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture());
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    expect(tab('View only').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('share-badge-view').textContent).toBe('Inactive');
    expect(screen.getByTestId('share-badge-interact').textContent).toBe('Inactive');
    expect(inView().getByRole('combobox', { name: 'Duration' }).textContent).toContain('2 hours');
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(inView().getByRole('button', { name: 'Create View only link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', { mode: 'view', tools: [], minutes: 120, approval: 'filter', history: false, maskSecrets: true }));
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    expect(useShares.getState().live.t1.view?.id).toBe('abcdefghjkmn');
    // The badge turns green; the tab stays where it is.
    expect(screen.getByTestId('share-badge-view').textContent).toBe('Active');
    expect(tab('View only').getAttribute('aria-selected')).toBe('true');
  });

  it('the Interact default opens the Interact tab first', async () => {
    setup({ settings: shareSettingsFixture({ defaults: { mode: 'interact', minutes: 120, tools: [], approval: 'filter', maskSecrets: true } }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    expect(tab('Interact').getAttribute('aria-selected')).toBe('true');
    expect(inInteract().getByRole('button', { name: 'Create Interact link' })).toBeTruthy();
  });

  it('Interact settings appear only in the Interact tab', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    expect(inView().queryByRole('radiogroup', { name: 'Viewer messages' })).toBeNull();
    expect(inView().queryByRole('button', { name: /^Tools/ })).toBeNull();
    openInteract();
    expect(inInteract().getByRole('radiogroup', { name: 'Viewer messages' })).toBeTruthy();
    expect(inInteract().getByRole('button', { name: /^Tools/ }).textContent).toContain('No tools');
  });

  it('Tools sub-page: Back leaves it with no change; Save puts the ticked groups in the form', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    openTools();
    expect(inInteract().getByTestId('share-tools-page')).toBeTruthy();
    // The main rows are gone while the sub-page shows.
    expect(inInteract().queryByRole('radiogroup', { name: 'Viewer messages' })).toBeNull();
    const checks = inInteract().getByRole('group', { name: 'Tools for messages that do not wait for you' });
    for (const box of within(checks).getAllByRole('checkbox')) expect((box as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(checks).getByRole('checkbox', { name: /Read project files/ }));
    fireEvent.click(inInteract().getByRole('button', { name: 'Back' }));
    expect(inInteract().queryByTestId('share-tools-page')).toBeNull();
    expect(inInteract().getByRole('button', { name: /^Tools/ }).textContent).toContain('No tools');
    openTools();
    const again = inInteract().getByRole('group', { name: 'Tools for messages that do not wait for you' });
    expect((within(again).getByRole('checkbox', { name: /Read project files/ }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(again).getByRole('checkbox', { name: /Read project files/ }));
    fireEvent.click(within(again).getByRole('checkbox', { name: /Web search/ }));
    fireEvent.click(inInteract().getByRole('button', { name: 'Save' }));
    expect(inInteract().queryByTestId('share-tools-page')).toBeNull();
    expect(inInteract().getByRole('button', { name: /^Tools/ }).textContent).toContain('Read project files, Web search');
    fireEvent.click(inInteract().getByRole('button', { name: 'Create Interact link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', {
      mode: 'interact', tools: ['Read', 'Grep', 'Glob', 'LS', 'WebSearch'], minutes: 120, approval: 'filter', history: false, maskSecrets: true,
    }));
  });

  it('a full-control tool (Run, Edit, Fetch web pages, an MCP server) sets Ask me every time and locks the other choices', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    const t = { ...claudeTab, config: { toolsAvailable: ['Atlassian'] } } as unknown as Terminal;
    render(<ShareThreadModal tab={t} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    const r = (n: RegExp) => radio(inInteract(), n);
    expect(checked(r(/AI filter/))).toBe(true);
    for (const name of [/Run commands/, /Edit project files/, /Fetch web pages/, /MCP: Atlassian/]) {
      openTools();
      const checks = inInteract().getByRole('group', { name: 'Tools for messages that do not wait for you' });
      if (name.source.startsWith('MCP')) fireEvent.click(within(checks).getByRole('button', { name: /MCP servers/ }));
      const box = within(checks).getByRole('checkbox', { name }) as HTMLInputElement;
      expect(box.disabled).toBe(false);
      fireEvent.click(box);
      fireEvent.click(inInteract().getByRole('button', { name: 'Save' }));
      expect(checked(r(/Ask me/))).toBe(true);
      expect(isDisabled(r(/AI filter/))).toBe(true);
      expect(isDisabled(r(/Always allow/))).toBe(true);
      expect(inInteract().getByTestId('share-approval-locked').textContent).toBe('A full-control tool is on, so every message waits for you.');
      expect(inInteract().getByTestId('share-tools-danger')).toBeTruthy();
      // Off again: the other choices open again.
      openTools();
      const again = inInteract().getByRole('group', { name: 'Tools for messages that do not wait for you' });
      if (name.source.startsWith('MCP')) fireEvent.click(within(again).getByRole('button', { name: /MCP servers/ }));
      fireEvent.click(within(again).getByRole('checkbox', { name }));
      fireEvent.click(inInteract().getByRole('button', { name: 'Save' }));
      expect(isDisabled(r(/AI filter/))).toBe(false);
      expect(inInteract().queryByTestId('share-approval-locked')).toBeNull();
      fireEvent.click(r(/AI filter/));
    }
    openTools();
    const checks = inInteract().getByRole('group', { name: 'Tools for messages that do not wait for you' });
    expect(within(checks).getByTestId('share-danger-run').textContent).toContain('Full control of this Mac');
    fireEvent.click(within(checks).getByRole('button', { name: /MCP servers/ }));
    expect(within(checks).getByTestId('share-danger-mcp-Atlassian').textContent).toContain('Full control of this Mac');
    fireEvent.click(within(checks).getByRole('checkbox', { name: /Run commands/ }));
    fireEvent.click(inInteract().getByRole('button', { name: 'Save' }));
    fireEvent.click(inInteract().getByRole('button', { name: 'Create Interact link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ approval: 'ask', tools: ['Bash', 'BashOutput', 'KillShell'] })));
  });

  it('the full-control warning shows ONCE above the list, not under every tool', async () => {
    setup();
    const t = { ...claudeTab, config: { toolsAvailable: ['Atlassian', 'Mossad', 'Fivetran'] } } as unknown as Terminal;
    render(<ShareThreadModal tab={t} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    openTools();
    const checks = inInteract().getByRole('group', { name: 'Tools for messages that do not wait for you' });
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
    openTools();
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
    const t = { ...claudeTab, config: { toolsAvailable: ['Atlassian', 'dispatch', 'doppler', 'Mossad'] } } as unknown as Terminal;
    render(<ShareThreadModal tab={t} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    openTools();
    const mcp = inInteract().getByRole('group', { name: 'MCP servers' });
    const all = within(mcp).getByRole('checkbox', { name: 'Select all MCP servers' }) as HTMLInputElement;
    expect(all.checked).toBe(false);
    fireEvent.click(all);
    expect(all.checked).toBe(true);
    expect(within(mcp).getByRole('button', { name: /MCP servers/ }).textContent).toContain('2 of 2');
    fireEvent.click(all);
    expect(within(mcp).getByRole('button', { name: /MCP servers/ }).textContent).toContain('0 of 2');
    fireEvent.click(all);
    fireEvent.click(inInteract().getByRole('button', { name: 'Save' }));
    expect(checked(radio(inInteract(), /Ask me/))).toBe(true);
    fireEvent.click(inInteract().getByRole('button', { name: 'Create Interact link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ tools: ['mcp__Atlassian__*', 'mcp__Mossad__*'], approval: 'ask' })));
  });

  it('the Interact tab warns that its viewers can ask about the whole history, and their words stay', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    expect(inView().queryByTestId('share-interact-warning')).toBeNull();
    openInteract();
    expect(inInteract().getByTestId('share-interact-warning').textContent).toBe(INTERACT_WARNING);
    expect(INTERACT_WARNING).toMatch(/whole history/);
    expect(INTERACT_WARNING).toMatch(/earlier messages off/);
    expect(INTERACT_WARNING).toMatch(/stays in the thread/);
  });

  it('one box per MCP server of the thread, never Dispatch, secrets or Inbox', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    const t = { ...claudeTab, config: { toolsAvailable: ['Atlassian', 'dispatch', 'doppler', 'plugin-previews', 'Mossad'] } } as unknown as Terminal;
    render(<ShareThreadModal tab={t} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    openTools();
    const checks = inInteract().getByRole('group', { name: 'Tools for messages that do not wait for you' });
    // Collapsed in ONE row with a count (a thread can have 17 servers: one row each made a wall).
    const toggle = within(checks).getByRole('button', { name: /MCP servers/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('0 of 2');
    expect(within(checks).queryByRole('checkbox', { name: /MCP: / })).toBeNull();
    fireEvent.click(toggle);
    const names = within(checks).getAllByRole('checkbox').map((c) => c.getAttribute('aria-label') ?? '').filter((n) => n.startsWith('MCP'));
    expect(names).toEqual(['MCP: Atlassian', 'MCP: Mossad']);
    fireEvent.click(within(checks).getByRole('checkbox', { name: /MCP: Atlassian/ }));
    expect(toggle.textContent).toContain('1 of 2');
    fireEvent.click(inInteract().getByRole('button', { name: 'Save' }));
    fireEvent.click(inInteract().getByRole('button', { name: 'Create Interact link' }));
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
    fireEvent.click(inView().getByRole('button', { name: 'Create View only link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ history: true })));
  });

  it('Forever is only in the View only tab; the Interact tab has no Forever and says why', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    fireEvent.click(inView().getByRole('combobox', { name: 'Duration' }));
    expect(within(screen.getByRole('listbox')).getByRole('option', { name: 'Forever' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    openInteract();
    fireEvent.click(inInteract().getByRole('combobox', { name: 'Duration' }));
    expect(within(screen.getByRole('listbox')).queryByRole('option', { name: 'Forever' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    expect(inInteract().getByTestId('share-needs-end').textContent).toBe('Interact shares need an end time');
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
    expect(inView().getByTestId('share-forever-warning').textContent).toBe('Anyone with the link can watch until you end the link.');
    fireEvent.click(inView().getByRole('button', { name: 'Create View only link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', { mode: 'view', tools: [], minutes: null, approval: 'filter', history: false, maskSecrets: true }));
  });

  it('a thread that is not Claude: the Interact tab says why and offers no form', async () => {
    setup({ settings: shareSettingsFixture({ defaults: { mode: 'interact', minutes: 120, tools: [], approval: 'filter', maskSecrets: true } }) });
    render(<ShareThreadModal tab={codexTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    // The Interact default falls back to the View only tab.
    expect(tab('View only').getAttribute('aria-selected')).toBe('true');
    expect(inView().getByTestId('share-new')).toBeTruthy();
    openInteract();
    expect(inInteract().getByTestId('share-interact-hint').textContent).toBe('Interact needs a Claude thread');
    expect(inInteract().queryByRole('button', { name: 'Create Interact link' })).toBeNull();
  });

  it('two live links at once: each tab with its own link and PIN, viewers and time', async () => {
    setup({ shares: sharesFixture({
      view: { viewers: [{ vid: 'a', name: 'Ann' }, { vid: 'b', name: 'Bo' }] },
      interact: { tools: ['Read', 'Grep', 'Glob', 'LS'], viewers: [{ vid: 'c', name: 'Cy' }], hostOnline: false, expiresAt: Date.now() + 65 * 60_000 + 30_000 },
    }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(section('interact').querySelector('[data-testid="share-active"]')).toBeTruthy());
    expect(screen.getByTestId('share-badge-view').textContent).toBe('Active');
    expect(screen.getByTestId('share-badge-interact').textContent).toBe('Active');
    expect(tab('View only').getAttribute('aria-selected')).toBe('true');
    expect(inView().getByTestId('share-link').textContent).toBe('https://lookwith.me/abcdefghjkmn');
    // The raw 8 characters show as XXXX-XXXX.
    expect(inView().getByTestId('share-pin').textContent).toBe('K7PM-3QX9');
    expect(inView().getByTestId('share-viewers').textContent).toContain('2 watching');
    expect(inView().getByTestId('share-viewers').getAttribute('title')).toBe('Ann, Bo');
    expect(inView().getByTestId('share-time-left').textContent).toMatch(/No end time/);
    expect(inView().getByTestId('share-status').textContent).toMatch(/Live/);
    // "Connected" never shows; the offline line shows only when offline.
    expect(screen.queryByText(/Connected to the share server/)).toBeNull();
    expect(inView().queryByTestId('share-offline')).toBeNull();
    expect(inView().queryByRole('radiogroup', { name: 'Viewer messages' })).toBeNull();
    openInteract();
    expect(inInteract().getByTestId('share-link').textContent).toBe('https://lookwith.me/pqrstvwxyz23');
    expect(inInteract().getByTestId('share-pin').textContent).toBe('R4TW-8NHZ');
    expect(inInteract().getByTestId('share-viewers').textContent).toContain('1 watching');
    expect(inInteract().getByTestId('share-viewers').getAttribute('title')).toBe('Cy');
    expect(inInteract().getByTestId('share-time-left').textContent).toMatch(/1 h 05 min left/);
    expect(inInteract().getByTestId('share-offline').textContent).toBe('Not connected to the share server.');
    expect(checked(radio(inInteract(), /AI filter/))).toBe(true);
    expect(inInteract().getByRole('button', { name: /^Tools/ }).textContent).toContain('Read project files');
    expect(screen.queryByTestId('share-new')).toBeNull();
  });

  it('Copy link copies one URL with the PIN in the fragment; the bare link and the PIN stay available', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    expect(inView().getByTestId('share-pin-hint').textContent).toBe('Anyone with this link can watch the thread.');
    // The shown link is the bare one: the PIN is never on screen inside a URL.
    expect(inView().getByTestId('share-link').textContent).toBe('https://lookwith.me/abcdefghjkmn');
    expect(inView().queryByRole('button', { name: 'Copy link and PIN' })).toBeNull();
    expect(inView().queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(inView().getAllByRole('button', { name: 'Copy link with PIN' })).toHaveLength(1);

    fireEvent.click(inView().getByRole('button', { name: 'Copy link with PIN' }));
    expect(copyText).toHaveBeenLastCalledWith('https://lookwith.me/abcdefghjkmn#pin=K7PM3QX9');
    const copied = new URL(vi.mocked(copyText).mock.lastCall![0]);
    expect(copied.pathname + copied.search).not.toContain('K7PM');
    expect(copied.hash).toBe('#pin=K7PM3QX9');

    fireEvent.click(inView().getByRole('button', { name: 'Copy without PIN' }));
    expect(copyText).toHaveBeenLastCalledWith('https://lookwith.me/abcdefghjkmn');
    fireEvent.click(inView().getByRole('button', { name: 'Copy PIN' }));
    expect(copyText).toHaveBeenLastCalledWith('K7PM-3QX9');
  });

  it('Interact: the same one copy action, and the hint says a viewer can send messages', async () => {
    setup({ shares: sharesFixture({ interact: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    expect(inInteract().getByTestId('share-pin-hint').textContent).toBe('Anyone with this link can join and send messages to the thread.');
    fireEvent.click(inInteract().getByRole('button', { name: 'Copy link with PIN' }));
    expect(vi.mocked(copyText).mock.lastCall![0]).toMatch(/^https:\/\/lookwith\.me\/[a-z0-9]+#pin=[A-Z0-9]{8}$/);
  });

  it('a copy button shows a check mark for a moment, then the copy icon again', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    const btn = inView().getByRole('button', { name: 'Copy link with PIN' });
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
    openInteract();
    fireEvent.click(inInteract().getByRole('button', { name: 'Create Interact link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ mode: 'interact' })));
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    expect(tab('Interact').getAttribute('aria-selected')).toBe('true');
    openViewOnly();
    expect(inView().getByTestId('share-link').textContent).toBe('https://lookwith.me/abcdefghjkmn');
    expect(useShares.getState().live.t1.view?.id).toBe('abcdefghjkmn');
    expect(useShares.getState().live.t1.interact?.id).toBe('pqrstvwxyz23');
  });

  it('a 409 (that mode is already live) says so and reads the links again', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    vi.spyOn(shareApi, 'startThreadShare').mockRejectedValue(new Error('POST /api/terminals/t1/share failed: 409 — exists'));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    const reads = (shareApi.getThreadShares as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    openInteract();
    fireEvent.click(inInteract().getByRole('button', { name: 'Create Interact link' }));
    expect((await inInteract().findByRole('alert')).textContent).toBe('An Interact link is already live.');
    expect((shareApi.getThreadShares as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(reads);
  });

  it('ending one link asks first, deletes that mode only, and keeps the other', async () => {
    setup({ shares: sharesFixture({ view: {}, interact: {} }) });
    const stop = vi.spyOn(shareApi, 'stopThreadShare').mockResolvedValue({ ok: true });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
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
    // The View only tab offers a new link and goes grey; the Interact link is still live.
    expect(inView().getByRole('button', { name: 'Create View only link' })).toBeTruthy();
    expect(screen.getByTestId('share-badge-view').textContent).toBe('Inactive');
    expect(screen.getByTestId('share-badge-interact').textContent).toBe('Active');
    expect(section('interact').querySelector('[data-testid="share-active"]')).toBeTruthy();
  });

  it('Hide secrets: on by default with its help line in each tab; off goes in the POST body', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture());
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    openInteract();
    expect(inInteract().getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('true');
    expect(inInteract().getByText(HIDE_SECRETS_HINT)).toBeTruthy();
    openViewOnly();
    expect(inView().getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('true');
    expect(inView().getByText(HIDE_SECRETS_HINT)).toBeTruthy();
    fireEvent.click(inView().getByRole('switch', { name: 'Hide secrets' }));
    expect(inView().getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(inView().getByRole('button', { name: 'Create View only link' }));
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
    fireEvent.click(inView().getByRole('switch', { name: 'Hide secrets' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'view', { maskSecrets: false }));
    await waitFor(() => expect(inView().getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('false'));
    openInteract();
    expect(inInteract().getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('false');
  });

  it('Allow images: on an Interact link of a Pretty thread only, off by default, next to Hide secrets; on goes in the POST body', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    render(<ShareThreadModal tab={prettyTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    expect(inView().queryByRole('switch', { name: 'Allow images' })).toBeNull();
    openInteract();
    const sw = inInteract().getByRole('switch', { name: 'Allow images' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(inInteract().getByText(IMAGES_HINT)).toBeTruthy();
    // Right after Hide secrets, in the same card.
    const switches = inInteract().getAllByRole('switch').map((x) => x.getAttribute('aria-label'));
    expect(switches.indexOf('Allow images')).toBe(switches.indexOf('Hide secrets') + 1);
    fireEvent.click(sw);
    fireEvent.click(inInteract().getByRole('button', { name: 'Create Interact link' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ mode: 'interact', images: true })));
  });

  it('Allow images: not on a CLI thread', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    openInteract();
    expect(inInteract().queryByRole('switch', { name: 'Allow images' })).toBeNull();
  });

  it('Allow images: off and disabled under Always allow, with the reason; the POST sends images: false', async () => {
    setup({ settings: shareSettingsFixture({ defaults: { mode: 'interact', minutes: 120, tools: [], approval: 'allow', maskSecrets: true } }) });
    render(<ShareThreadModal tab={prettyTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-view');
    openInteract();
    const sw = inInteract().getByRole('switch', { name: 'Allow images' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(isDisabled(sw)).toBe(true);
    expect(inInteract().getByText(IMAGES_NEED_REVIEW)).toBeTruthy();
  });

  it('Allow images on a live link: its state, and a change PATCHes at once; disabled under Always allow', async () => {
    setup({ shares: sharesFixture({ interact: { images: false } }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture({ mode: 'interact', images: true }));
    render(<ShareThreadModal tab={prettyTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    openInteract();
    fireEvent.click(inInteract().getByRole('switch', { name: 'Allow images' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'interact', { images: true }));
    await waitFor(() => expect(inInteract().getByRole('switch', { name: 'Allow images' }).getAttribute('aria-checked')).toBe('true'));
  });

  it('Allow images on a live link under Always allow: off, disabled, with the reason', async () => {
    setup({ shares: sharesFixture({ interact: { approval: 'allow', images: false } }) });
    render(<ShareThreadModal tab={prettyTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    openInteract();
    expect(isDisabled(inInteract().getByRole('switch', { name: 'Allow images' }))).toBe(true);
    expect(inInteract().getByText(IMAGES_NEED_REVIEW)).toBeTruthy();
  });

  it('Allow images: a View only link and a CLI share never show it', async () => {
    setup({ shares: sharesFixture({ view: {}, interact: { kind: 'cli' } }) });
    render(<ShareThreadModal tab={prettyTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    expect(inView().queryByRole('switch', { name: 'Allow images' })).toBeNull();
    openInteract();
    expect(inInteract().queryByRole('switch', { name: 'Allow images' })).toBeNull();
  });

  describe('share tabs (Show Inbox, Show Files)', () => {
    const INBOX = { id: 'previews:inbox', label: 'Inbox', icon: 'tray' as const, count: 3 };
    const FILES = { id: 'files', label: 'Files', icon: 'folder' as const };
    const tabsWith = (files: typeof FILES & { unavailable?: string } = FILES) => vi.spyOn(shareApi, 'getShareTabs').mockResolvedValue([INBOX, files]);

    it('no link yet: both rows are off by default in each tab, with the Inbox count; on goes in the POST body', async () => {
      setup();
      tabsWith();
      const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture());
      render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
      const inbox = await waitFor(() => inView().getByRole('switch', { name: 'Show Inbox' }));
      expect(checked(inbox)).toBe(false);
      expect(checked(inView().getByRole('switch', { name: 'Show Files' }))).toBe(false);
      expect(inView().getByTestId('share-tab-hint-previews:inbox').textContent).toMatch(/Only new Inbox items/);
      // With earlier messages on, the hint gives the count of the earlier items.
      fireEvent.click(inView().getByRole('switch', { name: 'Include earlier messages' }));
      expect(inView().getByTestId('share-tab-hint-previews:inbox').textContent).toMatch(/3 items/);
      fireEvent.click(inbox);
      fireEvent.click(inView().getByRole('switch', { name: 'Show Files' }));
      openInteract();
      expect(checked(inInteract().getByRole('switch', { name: 'Show Inbox' }))).toBe(false);
      openViewOnly();
      fireEvent.click(inView().getByRole('button', { name: 'Create View only link' }));
      await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ mode: 'view', history: true, tabs: ['previews:inbox', 'files'] })));
    });

    it('Files that cannot show: the switch is off and disabled, with the reason', async () => {
      setup();
      tabsWith({ ...FILES, unavailable: 'Files needs a git work tree.' } as never);
      render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
      const files = await waitFor(() => inView().getByRole('switch', { name: 'Show Files' }));
      expect(isDisabled(files)).toBe(true);
      expect(inView().getByText('Files needs a git work tree.')).toBeTruthy();
    });

    it('a live link shows its tabs and PATCHes a change at once; off takes the tab away', async () => {
      setup({ shares: sharesFixture({ view: { tabs: ['previews:inbox'] } }) });
      tabsWith();
      const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture({ tabs: ['previews:inbox', 'files'] }));
      render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
      const inbox = await waitFor(() => inView().getByRole('switch', { name: 'Show Inbox' }));
      expect(checked(inbox)).toBe(true);
      fireEvent.click(inView().getByRole('switch', { name: 'Show Files' }));
      await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'view', { tabs: ['previews:inbox', 'files'] }));
      await waitFor(() => expect(checked(inView().getByRole('switch', { name: 'Show Files' }))).toBe(true));
      change.mockResolvedValue(shareFixture({ tabs: ['files'] }));
      fireEvent.click(inView().getByRole('switch', { name: 'Show Inbox' }));
      await waitFor(() => expect(change).toHaveBeenLastCalledWith('t1', 'view', { tabs: ['files'] }));
    });

    it('an older daemon with no tabs route: no rows, and the POST has no tabs', async () => {
      setup();
      vi.spyOn(shareApi, 'getShareTabs').mockRejectedValue(new Error('GET failed: 404'));
      const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture());
      render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
      await screen.findByTestId('share-section-view');
      expect(inView().queryByRole('switch', { name: 'Show Inbox' })).toBeNull();
      fireEvent.click(inView().getByRole('button', { name: 'Create View only link' }));
      await waitFor(() => expect(start).toHaveBeenCalled());
      expect(start.mock.calls[0][1]).not.toHaveProperty('tabs');
    });
  });

  it('Extend: the time left opens a menu; a pick PATCHes minutes on that mode; the PATCH never has a mode', async () => {
    setup({ shares: sharesFixture({ view: {} }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture());
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(inView().getByTestId('share-time-left'));
    const menu = screen.getByRole('menu');
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['1 hour from now', '2 hours from now', '8 hours from now', 'When I end it']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: '8 hours from now' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'view', { minutes: 480 }));
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(inView().getByTestId('share-time-left'));
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'When I end it' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'view', { minutes: null }));
    for (const call of change.mock.calls) expect('mode' in (call[2] as object)).toBe(false);
  });

  it('the Extend menu of a live Interact link has no "When I end it"', async () => {
    setup({ shares: sharesFixture({ interact: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    fireEvent.click(inInteract().getByTestId('share-time-left'));
    expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['1 hour from now', '2 hours from now', '8 hours from now']);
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
    fireEvent.click(inView().getByTestId('share-time-left'));
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '2 hours from now' }));
    expect((await inView().findByRole('alert')).textContent).toBe('This link has ended on the share server.');
    expect((shareApi.getThreadShares as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(reads);
  });

  it('a live link: the Interact warning stays, and no Stop the viewer\'s turn while no viewer turn runs', async () => {
    setup({ shares: sharesFixture({ interact: {} }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    expect(screen.queryByTestId('share-viewer-turn')).toBeNull();
    expect(inInteract().getByTestId('share-interact-warning').textContent).toBe(INTERACT_WARNING);
  });

  it('Show earlier messages: a live switch on both links (no fixed line); a click PATCHes { history } at once', async () => {
    setup({ shares: sharesFixture({ view: {}, interact: { history: true } }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare')
      .mockResolvedValueOnce(shareFixture({ mode: 'view', history: true }))
      .mockResolvedValueOnce(shareFixture({ mode: 'interact', history: false }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inView().getByTestId('share-active')).toBeTruthy());
    expect(screen.queryByTestId('share-history')).toBeNull();
    const viewSwitch = inView().getByRole('switch', { name: 'Show earlier messages' });
    expect(checked(viewSwitch)).toBe(false);
    fireEvent.click(viewSwitch);
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'view', { history: true }));
    await waitFor(() => expect(checked(inView().getByRole('switch', { name: 'Show earlier messages' }))).toBe(true));

    openInteract();
    const interactSwitch = inInteract().getByRole('switch', { name: 'Show earlier messages' });
    expect(checked(interactSwitch)).toBe(true);
    expect(inInteract().getByTestId('share-interact-warning').textContent).toBe(INTERACT_WARNING);
    fireEvent.click(interactSwitch);
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'interact', { history: false }));
    await waitFor(() => expect(checked(inInteract().getByRole('switch', { name: 'Show earlier messages' }))).toBe(false));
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

  it('Messages: a 3-way switch, AI filter by default and marked Recommended', async () => {
    setup();
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    const group = inInteract().getByRole('radiogroup', { name: 'Viewer messages' });
    expect(within(group).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Ask me', 'AI filter', 'Always allow']);
    expect(checked(within(group).getByRole('radio', { name: /AI filter/ }))).toBe(true);
    expect(inInteract().getByTestId('share-messages-hint').textContent).toContain('Recommended');
  });

  it('Always allow warns and keeps Create Interact link off until "I understand"', async () => {
    setup();
    const start = vi.spyOn(shareApi, 'startThreadShare').mockResolvedValue(shareFixture({ mode: 'interact', approval: 'allow' }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await screen.findByTestId('share-section-interact');
    openInteract();
    fireEvent.click(radio(inInteract(), /Always allow/));
    expect(inInteract().getByTestId('share-allow-warning').textContent).toContain('Messages go straight to the agent with no check. Use only with people you trust.');
    const btn = inInteract().getByRole('button', { name: 'Create Interact link' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(inInteract().getByRole('checkbox', { name: 'I understand' }));
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(start).toHaveBeenCalledWith('t1', expect.objectContaining({ mode: 'interact', approval: 'allow' })));
  });

  it('a live Interact link: switching to Always allow needs the confirm, then PATCHes the approval (no mode)', async () => {
    setup({ shares: sharesFixture({ interact: { tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'filter' } }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture({ mode: 'interact', approval: 'allow' }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    fireEvent.click(radio(inInteract(), /Always allow/));
    expect(change).not.toHaveBeenCalled();
    expect(inInteract().getByTestId('share-allow-warning')).toBeTruthy();
    const save = inInteract().getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(inInteract().getByRole('checkbox', { name: 'I understand' }));
    fireEvent.click(save);
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'interact', { tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'allow' }));
  });

  it('a live Interact link: Cancel on the Always allow confirm goes back with no PATCH', async () => {
    setup({ shares: sharesFixture({ interact: { approval: 'filter' } }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture({ mode: 'interact' }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    fireEvent.click(radio(inInteract(), /Always allow/));
    fireEvent.click(inInteract().getByRole('button', { name: 'Cancel' }));
    expect(checked(radio(inInteract(), /AI filter/))).toBe(true);
    expect(inInteract().queryByTestId('share-allow-warning')).toBeNull();
    expect(change).not.toHaveBeenCalled();
  });

  it('a live Interact link: Ask me saves at once with no confirm', async () => {
    setup({ shares: sharesFixture({ interact: { tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'filter' } }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture({ mode: 'interact', approval: 'ask' }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    fireEvent.click(radio(inInteract(), /Ask me/));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'interact', { tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'ask' }));
  });

  it('a live Interact link: Tools Save PATCHes the tools; a full-control tool PATCHes Ask me with them', async () => {
    setup({ shares: sharesFixture({ interact: { tools: ['Read', 'Grep', 'Glob', 'LS'], approval: 'filter' } }) });
    const change = vi.spyOn(shareApi, 'changeThreadShare').mockResolvedValue(shareFixture({ mode: 'interact', approval: 'ask', tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash', 'BashOutput', 'KillShell'] }));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    openTools();
    fireEvent.click(inInteract().getByRole('checkbox', { name: /Run commands/ }));
    fireEvent.click(inInteract().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(change).toHaveBeenCalledWith('t1', 'interact', { tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash', 'BashOutput', 'KillShell'], approval: 'ask' }));
    await waitFor(() => expect(inInteract().queryByTestId('share-tools-page')).toBeNull());
    for (const call of change.mock.calls) expect('mode' in (call[2] as object)).toBe(false);
  });

  it('a live Interact link: a failed Tools Save shows the error and stays on the sub-page', async () => {
    setup({ shares: sharesFixture({ interact: {} }) });
    vi.spyOn(shareApi, 'changeThreadShare').mockRejectedValue(new Error('PATCH failed: 400 — mode_fixed'));
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    openTools();
    fireEvent.click(inInteract().getByRole('checkbox', { name: /Web search/ }));
    fireEvent.click(inInteract().getByRole('button', { name: 'Save' }));
    expect((await inInteract().findByRole('alert')).textContent).toBe('A link keeps its mode. End it and make a new one.');
    expect(inInteract().getByTestId('share-tools-page')).toBeTruthy();
  });

  it('a live link with a full-control tool locks Messages to Ask me', async () => {
    setup({ shares: sharesFixture({ interact: { tools: ['Bash', 'BashOutput', 'KillShell'], approval: 'ask' } }) });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    await waitFor(() => expect(inInteract().getByTestId('share-active')).toBeTruthy());
    expect(checked(radio(inInteract(), /Ask me/))).toBe(true);
    expect(isDisabled(radio(inInteract(), /AI filter/))).toBe(true);
    expect(isDisabled(radio(inInteract(), /Always allow/))).toBe(true);
    expect(inInteract().getByTestId('share-approval-locked')).toBeTruthy();
  });
});
