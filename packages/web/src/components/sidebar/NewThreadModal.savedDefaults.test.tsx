// The saved defaults (Settings → Agents) arrive after the window opens, and again after a sign-in in
// the window. They fill only the fields the person has not set: a choice made first is kept.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Profiler } from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NewThreadModal } from './NewThreadModal';
import { api } from '../../api/client';
import { HARNESSES } from '../../lib/harnesses';
import { useTabs } from '../../stores/tabs';
import { pickOption, selectedText } from '../../test/select';
// The sign-in card loads lazily (LazyCliSetup). Loaded here first, so no test waits for a cold import.
import '../setup/CliAppSignIn';

vi.mock('../../api/client', () => ({
  api: {
    createTerminal: vi.fn().mockResolvedValue({ id: 't-new' }),
    recentCcSessions: vi.fn().mockResolvedValue([]),
    recentCodexSessions: vi.fn().mockResolvedValue([]),
    recheckProviders: vi.fn().mockResolvedValue(['claude', 'codex', 'grok', 'opencode', 'agy'].map((name) => ({ name, installed: true, signedIn: true }))),
    getHarnessSettings: vi.fn(),
    getAccounts: vi.fn(),
    getUsageSummary: vi.fn().mockRejectedValue(new Error('none')),
    refreshUsage: vi.fn().mockRejectedValue(new Error('none')),
    accountsAdd: vi.fn().mockResolvedValue({ id: 'a2', label: 'Second' }),
    accountsAgyLogin: vi.fn(),
    accountsAgyLoginCode: vi.fn(),
    accountsAgyLoginStatus: vi.fn(),
    accountsAgyLoginCancel: vi.fn().mockResolvedValue(undefined),
    getGitStatus: vi.fn().mockResolvedValue({ branch: null, files: [] }),
  },
}));

const HOUR = 3_600_000;
const saved = (settings: object) => ({ settings, opencodeKey: { secret: 'K', present: true }, opencodeModels: [] }) as never;
const CLAUDE = { defaultModel: 'sonnet', defaultMode: 'cli', autoArchiveMs: 2 * HOUR };
const CODEX = { defaultModel: 'gpt-6.1-sol', defaultMode: 'pretty', autoArchiveMs: 3 * HOUR };

let land: (settings: object) => Promise<void>;
beforeEach(() => {
  vi.clearAllMocks();
  let resolve!: (v: never) => void;
  vi.mocked(api.getHarnessSettings).mockReturnValue(new Promise((r) => { resolve = r; }));
  land = async (settings) => { await act(async () => { resolve(saved(settings)); }); };
  vi.mocked(api.getAccounts).mockRejectedValue(new Error('no accounts route'));
  useTabs.setState({ byProject: {}, loading: {} } as never);
  vi.spyOn(useTabs.getState(), 'loadTabs').mockResolvedValue(undefined as never);
});

const open = () => render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const mode = () => ['CLI', 'Pretty'].find((m) => screen.getByRole('button', { name: `${m} mode` }).getAttribute('aria-pressed') === 'true');
const archive = () => screen.getByRole('switch', { name: 'Auto-archive when idle' });
/** Start, then the type and config the thread was made with. */
async function started() {
  click('Start new thread');
  await waitFor(() => expect(api.createTerminal).toHaveBeenCalled());
  const { type, config } = vi.mocked(api.createTerminal).mock.calls[0][1];
  return { type, config };
}

describe('NewThreadModal: a choice made before the saved defaults arrive', () => {
  it('the mode is kept; the untouched model and auto-archive take their defaults', async () => {
    open();
    click('CLI mode');
    await land({ 'claude-code': { ...CLAUDE, defaultMode: 'pretty' } });
    expect(mode()).toBe('CLI');
    expect(await started()).toEqual({ type: 'claude-code', config: { model: 'sonnet', autoArchive: true, autoArchiveMs: 2 * HOUR } });
  });

  it('auto-archive switched on is kept, also with nothing saved for the harness', async () => {
    open();
    fireEvent.click(archive());
    await land({});
    expect(archive()).toHaveAttribute('aria-checked', 'true');
    expect((await started()).config).toMatchObject({ autoArchive: true });
  });

  it('an edited auto-archive time is kept', async () => {
    open();
    fireEvent.click(archive());
    fireEvent.change(screen.getByLabelText('Duration'), { target: { value: '5' } });
    await land({ 'claude-code': CLAUDE });
    expect((await started()).config).toMatchObject({ autoArchive: true, autoArchiveMs: 5 * HOUR });
  });

  it('auto-archive switched on and off again stays off', async () => {
    open();
    fireEvent.click(archive());
    fireEvent.click(archive());
    await land({ 'claude-code': CLAUDE });
    expect(archive()).toHaveAttribute('aria-checked', 'false');
  });

  it('the model is kept; the untouched mode and auto-archive take their defaults', async () => {
    open();
    pickOption('Model', /^Opus/);
    await land({ 'claude-code': CLAUDE });
    expect(await started()).toEqual({ type: 'claude-code', config: { model: 'opus', autoArchive: true, autoArchiveMs: 2 * HOUR } });
  });

  it('a picked "Default" model is kept', async () => {
    open();
    pickOption('Model', /^Opus/);
    pickOption('Model', /^Default/);
    await land({ 'claude-code': CLAUDE });
    expect(selectedText('Model')).toMatch(/^Default/);
    expect((await started()).config).not.toHaveProperty('model');
  });

  it('with nothing touched, every default applies', async () => {
    open();
    await land({ 'claude-code': CLAUDE });
    expect(await started()).toEqual({ type: 'claude-code', config: { model: 'sonnet', autoArchive: true, autoArchiveMs: 2 * HOUR } });
  });
});

describe('NewThreadModal: the harness and the saved defaults', () => {
  it('a harness picked before the defaults arrive is kept and takes its own defaults', async () => {
    open();
    click('Codex');
    await land({ 'claude-code': CLAUDE, codex: CODEX });
    expect(await started()).toEqual({ type: 'codex', config: { transport: 'structured', model: 'gpt-6.1-sol', autoArchive: true, autoArchiveMs: 3 * HOUR } });
  });

  it.each(['before', 'after'])('a harness switch %s the defaults arrive drops the choices made on the last harness', async (when) => {
    open();
    if (when === 'after') await land({ 'claude-code': CLAUDE, codex: CODEX });
    pickOption('Model', /^Opus/);
    click('Pretty mode');
    fireEvent.click(archive());
    click('Codex');
    if (when === 'before') await land({ 'claude-code': CLAUDE, codex: CODEX });
    expect(await started()).toEqual({ type: 'codex', config: { transport: 'structured', model: 'gpt-6.1-sol', autoArchive: true, autoArchiveMs: 3 * HOUR } });
  });

  it('a harness the daemon does not offer takes its choices with it', async () => {
    let answer!: (v: never) => void;
    (api as any).getHarnessCapabilities = vi.fn(() => new Promise((res) => { answer = res; }));
    try {
      open();
      pickOption('Model', /^Opus/);
      fireEvent.click(archive());
      click('CLI mode');
      await act(async () => { answer(HARNESSES.filter((h) => h.id !== 'claude') as never); });
      expect(screen.getByRole('button', { name: 'Codex' })).toHaveAttribute('aria-pressed', 'true');
      await land({ codex: CODEX });
      expect(await started()).toEqual({ type: 'codex', config: { transport: 'structured', model: 'gpt-6.1-sol', autoArchive: true, autoArchiveMs: 3 * HOUR } });
    } finally { delete (api as any).getHarnessCapabilities; }
  });

  it('a click the moment the defaults show is kept', async () => {
    // Profiler calls onRender inside React's commit: the defaults are on the page, and no effect of that
    // render has run yet.
    let armed = false;
    let clicks = 0;
    const clickOnce = () => { if (armed && clicks++ === 0) screen.getByRole('button', { name: 'Codex' }).click(); };
    render(<Profiler id="new" onRender={clickOnce}><NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} /></Profiler>);
    await act(async () => {});
    armed = true;
    await land({ 'claude-code': CLAUDE, codex: CODEX });
    expect(clicks).toBeGreaterThan(0);
    expect(await started()).toMatchObject({ type: 'codex', config: { transport: 'structured', model: 'gpt-6.1-sol' } });
  });
});

describe('NewThreadModal: the settings load again after a sign-in in the window', () => {
  it('auto-archive set before an Antigravity account is added stays on', async () => {
    const cli = { id: 'cli', label: 'CLI login', isCli: true, addedAt: null };
    const view = (extra: object[]) => ({ claude: [cli], codex: [cli], agy: [cli, ...extra], defaults: { claude: 'cli', codex: 'cli', agy: 'cli' }, addable: ['agy'] }) as never;
    const waiting = { id: 'as1', accountId: 'a2', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?client_id=x', error: null, createdAt: 'x' };
    vi.mocked(api.getHarnessSettings).mockImplementation(async () => saved({}));
    vi.mocked(api.getAccounts).mockResolvedValueOnce(view([])).mockResolvedValue(view([{ id: 'a2', label: 'Second', isCli: false, kind: 'folder', addedAt: 'x', signedIn: true }]));
    vi.mocked(api.accountsAgyLogin).mockResolvedValue(waiting as never);
    vi.mocked(api.accountsAgyLoginStatus).mockResolvedValue({ session: waiting } as never);
    vi.mocked(api.accountsAgyLoginCode).mockResolvedValue({ ...waiting, status: 'complete', url: null } as never);
    open();
    await act(async () => {});
    click('Antigravity');
    fireEvent.click(archive());
    pickOption('Account', /Add account/);
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Second' } });
    click('Add and sign in');
    fireEvent.change(await screen.findByLabelText('Sign-in code'), { target: { value: 'CODE' } });
    click('Finish sign-in');
    await waitFor(() => expect(selectedText('Account')).toContain('Second'));
    await waitFor(() => expect(api.getHarnessSettings).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(archive()).toHaveAttribute('aria-checked', 'true');
    expect((await started()).config).toMatchObject({ accountId: 'a2', autoArchive: true });
  });
});
