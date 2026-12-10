import { describe, expect, it } from 'vitest';
import { chatHarnessTag, CHAT_HARNESS_NOTE, CODEX_NOTE } from './chatHarness';
import { fastWarnings, FAST_CLAUDE_WARNING, FAST_CODEX_WARNING } from './fastMode';
import type { ChatSettings } from '../../api/types';

// Chat's harness adapter: the views ask these, never a harness name.
const s = (harness?: 'claude' | 'codex') => ({ harness, defaultModel: 'opus', model: null, effort: null } as unknown as ChatSettings);

describe('Chat harness adapter', () => {
  it('names a harness other than the default in the header line', () => {
    expect(chatHarnessTag(s())).toBeNull();
    expect(chatHarnessTag(s('claude'))).toBeNull();
    expect(chatHarnessTag(s('codex'))).toBe('Codex');
  });
  it('has a card note only for a harness that needs one', () => {
    expect(CHAT_HARNESS_NOTE.claude).toBeUndefined();
    expect(CHAT_HARNESS_NOTE.codex).toBe(CODEX_NOTE);
  });
  it('lists the fast-mode warning of the harness in use first', () => {
    expect(fastWarnings('claude')).toEqual([FAST_CLAUDE_WARNING, FAST_CODEX_WARNING]);
    expect(fastWarnings('codex')).toEqual([FAST_CODEX_WARNING, FAST_CLAUDE_WARNING]);
  });
});
