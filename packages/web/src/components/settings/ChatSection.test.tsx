// Settings > Chat: the fast mode switch (owner, 2026-11-28). Off by default, a warning beside it and a confirm
// before it turns on, disabled with the reason on a model with no fast mode.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { ChatSection } from './ChatSection';
import { SETTINGS_SECTIONS } from './sections';
import { api } from '../../api/client';
import type { ChatSettings } from '../../api/types';
import { useEndless } from '../../stores/endless';
import { FAST_CLAUDE_WARNING, FAST_CODEX_WARNING, FAST_OLD_DAEMON, FAST_SCOPE } from '../endless/fastMode';

const base: ChatSettings = { harness: 'claude', harnesses: ['claude', 'codex'], model: null, effort: null, defaultModel: 'opus', accountId: null, fast: false, fastAvailable: true };
const NO_DASH = /[–—]/;

beforeEach(() => {
  vi.restoreAllMocks();
  useEndless.setState({ settings: null } as never);
});
const show = (s: ChatSettings) => {
  vi.spyOn(api, 'endlessSettings').mockResolvedValue(s);
  render(<ChatSection />);
  return screen.findByRole('switch', { name: 'Fast mode' });
};

describe('Settings > Chat: fast mode', () => {
  it('is a section in the AGENTS group, shown with Chat', () => {
    expect(SETTINGS_SECTIONS.find((s) => s.key === 'chat')).toMatchObject({ group: 'AGENTS', label: 'Chat', feature: 'endless' });
  });

  it('is off by default, with the Claude and Codex warnings and the scope beside it', async () => {
    const sw = await show(base);
    await waitFor(() => expect(sw).not.toBeDisabled());
    expect(sw).toHaveAttribute('aria-checked', 'false');
    const warn = screen.getByTestId('fast-warning');
    expect(warn).toHaveTextContent(FAST_CLAUDE_WARNING);
    expect(warn).toHaveTextContent(FAST_CODEX_WARNING);
    expect(screen.getByText(FAST_SCOPE)).toBeInTheDocument();
  });

  it('the warning words: 2x and extra usage credits for Claude, 2.5x and no extra charge for Codex, plain text with no dashes', () => {
    expect(FAST_CLAUDE_WARNING).toMatch(/2x/);
    expect(FAST_CLAUDE_WARNING).toMatch(/extra usage credits/);
    expect(FAST_CLAUDE_WARNING).toMatch(/real money even on a subscription plan/);
    expect(FAST_CODEX_WARNING).toMatch(/2\.5x/);
    expect(FAST_CODEX_WARNING).toMatch(/No extra charge/);
    expect(FAST_SCOPE).toMatch(/Only Chat replies/);
    for (const t of [FAST_CLAUDE_WARNING, FAST_CODEX_WARNING, FAST_SCOPE, FAST_OLD_DAEMON]) expect(t).not.toMatch(NO_DASH);
  });

  it('turning it on asks first; Cancel saves nothing', async () => {
    const put = vi.spyOn(api, 'setEndlessSettings').mockResolvedValue({ ...base, fast: true });
    const sw = await show(base);
    await waitFor(() => expect(sw).not.toBeDisabled());
    fireEvent.click(sw);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Turn on fast mode?');
    expect(dialog).toHaveTextContent(FAST_CLAUDE_WARNING);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(put).not.toHaveBeenCalled();
    expect(sw).toHaveAttribute('aria-checked', 'false');
  });

  it('Turn on saves fast: true; turning it off needs no confirm', async () => {
    const put = vi.spyOn(api, 'setEndlessSettings').mockResolvedValueOnce({ ...base, fast: true }).mockResolvedValueOnce({ ...base, fast: false });
    const sw = await show(base);
    await waitFor(() => expect(sw).not.toBeDisabled());
    fireEvent.click(sw);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith({ fast: true }));
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(sw);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(put).toHaveBeenLastCalledWith({ fast: false }));
  });

  it('on Codex the confirm leads with the Codex warning', async () => {
    const sw = await show({ ...base, harness: 'codex', model: 'gpt-6.1-sol', defaultModel: 'default' });
    await waitFor(() => expect(sw).not.toBeDisabled());
    fireEvent.click(sw);
    expect(screen.getByRole('alertdialog')).toHaveTextContent(new RegExp(`^Turn on fast mode\\?${FAST_CODEX_WARNING.replace(/[.()]/g, '\\$&')}`));
  });

  it('a Claude model with no fast mode: the switch is disabled and says why', async () => {
    const reason = 'Fast mode works only with Opus 5.5 and Fable 5.2. Pick one of them in the Chat model menu.';
    const sw = await show({ ...base, model: 'sonnet', fast: true, fastAvailable: false, fastReason: reason });
    await waitFor(() => expect(screen.getByText(reason)).toBeInTheDocument());
    expect(sw).toBeDisabled();
    expect(sw).toHaveAttribute('aria-checked', 'false');
  });

  it('a daemon from before the setting: disabled, with an update note', async () => {
    const { fast: _f, fastAvailable: _a, ...old } = base;
    const sw = await show(old as ChatSettings);
    await waitFor(() => expect(screen.getByText(FAST_OLD_DAEMON)).toBeInTheDocument());
    expect(sw).toBeDisabled();
  });
});
