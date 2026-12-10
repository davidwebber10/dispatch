// Chat on Codex (2026-11-28): the card picks the harness (Claude is the default), each harness has its own models, and the
// Codex note says the claude.ai connectors are not there.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { ChatSettings } from '../../api/types';
import { ChatModelSwitcher } from './ChatModelSwitcher';
import { usePickerRequest } from '../../stores/pickerRequest';
import { chatModelName } from './chatHarness';

const CLAUDE: ChatSettings = { harness: 'claude', harnesses: ['claude', 'codex'], model: null, effort: null, defaultModel: 'opus' };
const CODEX: ChatSettings = { harness: 'codex', harnesses: ['claude', 'codex'], model: null, effort: null, defaultModel: 'default' };

let apply: ReturnType<typeof vi.fn>;
beforeEach(() => { apply = vi.fn().mockResolvedValue(undefined); usePickerRequest.getState().clear(); });
const open = (settings: ChatSettings) => {
  render(<ChatModelSwitcher settings={settings} apply={apply as never} />);
  act(() => usePickerRequest.getState().request('chat'));
};

describe('the Chat harness choice', () => {
  it('shows Claude picked by default, with no Codex note, and switches to Codex', async () => {
    open(CLAUDE);
    const group = await screen.findByRole('radiogroup', { name: 'Harness' });
    expect(screen.getByRole('radio', { name: 'Claude' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByTestId('chat-codex-note')).toBeNull();
    expect(group).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    await waitFor(() => expect(apply).toHaveBeenCalledWith({ harness: 'codex' }));
  });

  it('on Codex: says the claude.ai connectors are not available, lists Codex models, and its default is null', async () => {
    open(CODEX);
    const note = await screen.findByTestId('chat-codex-note');
    expect(note.textContent).toMatch(/claude\.ai connectors/);
    expect(note.textContent).toMatch(/Gmail, Google Drive and Google Calendar/);
    expect(screen.getByRole('radio', { name: 'GPT-6.1 Sol' })).toBeTruthy();
    expect(screen.queryByRole('radio', { name: 'Opus' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'GPT-6.1 Sol' }));
    await waitFor(() => expect(apply).toHaveBeenCalledWith({ model: 'gpt-6.1-sol' }));
    act(() => usePickerRequest.getState().request('chat')); // a model pick closes the card
    fireEvent.click(await screen.findByRole('radio', { name: 'Codex default' }));
    await waitFor(() => expect(apply).toHaveBeenCalledWith({ model: null }));
  });

  it('an older daemon (no harness in the settings) gets no harness row: Chat is Claude', async () => {
    open({ model: null, effort: null, defaultModel: 'opus' });
    await screen.findByRole('radiogroup', { name: 'Model' });
    expect(screen.queryByRole('radiogroup', { name: 'Harness' })).toBeNull();
  });

  it('names the model for the header and the menu', () => {
    expect(chatModelName(CLAUDE)).toBe('Opus');
    expect(chatModelName(CODEX)).toBe('Codex default');
    expect(chatModelName({ ...CODEX, model: 'gpt-6.1-sol' })).toBe('GPT-6.1 Sol');
  });
});
