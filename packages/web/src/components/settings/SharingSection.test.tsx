import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shareApi } from '../../api/share';
import { shareSettingsFixture } from '../../test/shareFixture';
import { pickOption } from '../../test/select';
import { DEPLOY_COMMAND, ROTATE_COMMAND, SHARING_DOCS_URL, SharingSection } from './SharingSection';
import { settingsSection } from './sections';
import { HIDE_SECRETS_HINT } from '../../lib/shareTools';

vi.mock('../../lib/clipboard', () => ({ copyText: vi.fn(async () => {}) }));
import { copyText } from '../../lib/clipboard';

beforeEach(() => { vi.restoreAllMocks(); });

const unconfigured = shareSettingsFixture({ configured: false, url: null });

describe('Settings > Sharing', () => {
  it('is a THIS MAC section with the share feature', () => {
    const s = settingsSection('sharing');
    expect(s?.group).toBe('THIS MAC');
    expect(s?.label).toBe('Sharing');
  });

  it('unconfigured: Not set up, Test is off, Save sends the address and the secret', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(unconfigured);
    const put = vi.spyOn(shareApi, 'putShareServerSettings').mockResolvedValue(shareSettingsFixture());
    render(<SharingSection />);
    expect(await screen.findByText('Not set up')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Test connection' }) as HTMLButtonElement).disabled).toBe(true);
    const secret = screen.getByLabelText('Owner secret') as HTMLInputElement;
    expect(secret.type).toBe('password');
    fireEvent.change(screen.getByLabelText('Server address'), { target: { value: ' https://lookwith.me ' } });
    fireEvent.change(secret, { target: { value: 's3cret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith({ url: 'https://lookwith.me', secret: 's3cret' }));
    // Saved: the field is empty again and says Saved; the secret never comes back.
    expect(await screen.findByTestId('share-secret-saved')).toBeTruthy();
    expect((screen.getByLabelText('Owner secret') as HTMLInputElement).value).toBe('');
  });

  it('configured: Saved, and Test connection shows ok with the version', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture());
    vi.spyOn(shareApi, 'testShareServer').mockResolvedValue({ ok: true, version: '1.2.0' });
    render(<SharingSection />);
    expect(await screen.findByTestId('share-secret-saved')).toBeTruthy();
    expect((screen.getByLabelText('Server address') as HTMLInputElement).value).toBe('https://lookwith.me');
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect((await screen.findByTestId('share-test-result')).textContent).toBe('Connected, version 1.2.0');
  });

  it('the server address says that a new address ends the live links', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(unconfigured);
    render(<SharingSection />);
    expect(await screen.findByText(/A new address ends the live links on the old server\./)).toBeInTheDocument();
  });

  it('a failed test shows the error', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture());
    vi.spyOn(shareApi, 'testShareServer').mockResolvedValue({ ok: false, error: 'Unauthorized: wrong owner secret' });
    render(<SharingSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test connection' }));
    expect((await screen.findByTestId('share-test-result')).textContent).toBe('Unauthorized: wrong owner secret');
  });

  it('the defaults save at once: mode, duration and tools', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture());
    const put = vi.spyOn(shareApi, 'putShareServerSettings').mockImplementation(async (p) => shareSettingsFixture({ defaults: { ...shareSettingsFixture().defaults, ...p.defaults } }));
    render(<SharingSection />);
    await screen.findByTestId('share-secret-saved');
    fireEvent.click(screen.getByRole('radio', { name: 'Interact' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith({ defaults: { mode: 'interact' } }));
    pickOption('Default duration', '8 hours');
    await waitFor(() => expect(put).toHaveBeenCalledWith({ defaults: { minutes: 480 } }));
    const checks = screen.getByRole('group', { name: 'Tools for messages that do not wait for you' });
    for (const box of within(checks).getAllByRole('checkbox')) expect((box as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(checks).getByRole('checkbox', { name: /Web search/ }));
    await waitFor(() => expect(put).toHaveBeenCalledWith({ defaults: { tools: ['WebSearch'] } }));
  });

  it('Hide secrets: a default switch, on, with its help line; a click saves it at once', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture());
    const put = vi.spyOn(shareApi, 'putShareServerSettings').mockImplementation(async (p) => shareSettingsFixture({ defaults: { ...shareSettingsFixture().defaults, ...p.defaults } }));
    render(<SharingSection />);
    await screen.findByTestId('share-secret-saved');
    const sw = screen.getByRole('switch', { name: 'Hide secrets' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(HIDE_SECRETS_HINT)).toBeTruthy();
    fireEvent.click(sw);
    await waitFor(() => expect(put).toHaveBeenCalledWith({ defaults: { maskSecrets: false } }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Hide secrets' }).getAttribute('aria-checked')).toBe('false'));
  });

  it('a full-control default tool sets the default to Ask me every time and locks the other choices', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture());
    const put = vi.spyOn(shareApi, 'putShareServerSettings').mockImplementation(async (p) => shareSettingsFixture({ defaults: { ...shareSettingsFixture().defaults, ...p.defaults } }));
    render(<SharingSection />);
    await screen.findByTestId('share-secret-saved');
    const checks = screen.getByRole('group', { name: 'Tools for messages that do not wait for you' });
    const edit = within(checks).getByRole('checkbox', { name: /Edit project files/ }) as HTMLInputElement;
    expect(edit.disabled).toBe(false);
    fireEvent.click(edit);
    await waitFor(() => expect(put).toHaveBeenCalledWith({ defaults: { tools: ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'], approval: 'ask' } }));
    await waitFor(() => expect((screen.getByRole('radio', { name: /AI filter/ }) as HTMLInputElement).disabled).toBe(true));
    expect(screen.getByTestId('share-approval-locked')).toBeTruthy();
  });

  it('Forever is off for an Interact default', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture({ defaults: { mode: 'interact', minutes: 120, tools: [], approval: 'filter' } }));
    render(<SharingSection />);
    fireEvent.click(await screen.findByRole('combobox', { name: 'Default duration' }));
    expect(within(screen.getByRole('listbox')).getByRole('option', { name: 'Forever' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText('Interact shares need an end time')).toBeTruthy();
  });

  it('a policy other than Ask me every time takes Edit and Run out of the default tools', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture({ defaults: { mode: 'interact', minutes: 120, tools: ['WebSearch', 'Bash', 'BashOutput', 'KillShell'], approval: 'ask' } }));
    const put = vi.spyOn(shareApi, 'putShareServerSettings').mockImplementation(async (p) => shareSettingsFixture({ defaults: { ...shareSettingsFixture().defaults, ...p.defaults } }));
    render(<SharingSection />);
    const group = await screen.findByRole('radiogroup', { name: 'Viewer messages' });
    fireEvent.click(within(group).getByRole('radio', { name: /AI filter/ }));
    await waitFor(() => expect(put).toHaveBeenCalledWith({ defaults: { approval: 'filter', tools: ['WebSearch'] } }));
  });

  it('Rotate secret shows the command with Copy', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture());
    render(<SharingSection />);
    expect((await screen.findByTestId('share-rotate-command')).textContent).toBe(ROTATE_COMMAND);
    fireEvent.click(screen.getByRole('button', { name: 'Copy rotate command' }));
    expect(copyText).toHaveBeenCalledWith(ROTATE_COMMAND);
  });

  it('shows the deploy command with Copy and a link to the guide', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(unconfigured);
    render(<SharingSection />);
    expect((await screen.findByTestId('share-deploy-command')).textContent).toBe(DEPLOY_COMMAND);
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    expect(copyText).toHaveBeenCalledWith(DEPLOY_COMMAND);
    expect(screen.getByRole('link', { name: /sharing guide/ }).getAttribute('href')).toBe(SHARING_DOCS_URL);
  });

  it('the default viewer-message policy: AI filter, Always allow warns, a pick saves', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture());
    const put = vi.spyOn(shareApi, 'putShareServerSettings').mockImplementation(async (p) => shareSettingsFixture({ defaults: { ...shareSettingsFixture().defaults, ...p.defaults } }));
    render(<SharingSection />);
    const group = await screen.findByRole('radiogroup', { name: 'Viewer messages' });
    expect((within(group).getByRole('radio', { name: /AI filter/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(group).getByRole('radio', { name: /Always allow/ }));
    await waitFor(() => expect(put).toHaveBeenCalledWith({ defaults: { approval: 'allow' } }));
    expect((await screen.findByTestId('share-allow-warning')).textContent).toContain('Use only with people you trust.');
    // A default needs no tick: the Share dialog asks for it when a share starts.
    expect(screen.queryByRole('checkbox', { name: 'I understand' })).toBeNull();
  });
});
